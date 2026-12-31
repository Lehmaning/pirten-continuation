// pirten-continuation 的纯函数部分：不依赖 OpenCode 运行时，方便用 node --test 单测。
// 目标：在 Pirten 的「100 轮上限」到来之前，让模型写出交接文档，然后用 OpenCode 原生压缩
// 把上下文换成这份交接文档。OpenCode 界面里仍是同一个会话，Pirten 看到的历史则从摘要重新开始。

export const DEFAULTS = {
  // OpenCode 里 magpie 提供方的 id，以及属于 Pirten 的模型 id 前缀
  providerID: "magpie",
  modelPrefixes: ["pirten-plugin/", "pirten/"],
  // 助手轮数达到 softLimit 后提醒模型调用 pirten_handoff；达到 hardLimit 仍没有交接文档时用自动摘录压缩
  softLimit: 65,
  hardLimit: 80,
  // 交接文档落盘路径（相对于项目目录，或绝对路径）
  handoffPath: ".pirten/HANDOFF.md",
  minHandoffChars: 120,
  maxHandoffChars: 20000,
  // 自动摘录的截取上限
  digest: {
    userMsgs: 12,
    userChars: 600,
    assistantMsgs: 6,
    assistantChars: 500,
    toolLines: 40,
    toolChars: 160,
  },
  // 撞限错误之后的压缩完成时，是否自动发一条合成消息让代理继续工作
  resumeAfterLimit: true,
}

export const LIMIT_RE =
  /Pirten:\s*(?:当前会话已达\s*\d+\s*轮上限|本会话累计调用已达\s*\d+\s*次上限)/

// 把 Pirten 返回的错误文案归类，决定要不要重试、要不要压缩
export function classifyError(message) {
  const text = String(message ?? "")
  if (/当前会话已达\s*\d+\s*轮上限/.test(text)) return "turn-limit"
  if (/本会话累计调用已达\s*\d+\s*次上限/.test(text)) return "call-limit"
  if (/历史上下文引用无效|invalid_vault_reference/.test(text)) return "vault"
  if (/脱敏代理|占位符替换/.test(text)) return "mask-placeholder"
  if (/疑似真实密钥|私钥|凭据/.test(text)) return "real-secret"
  if (/纯聊天|无工具调用/.test(text)) return "no-tools"
  if (/今日的免费额度已用完|北京时间零点恢复/.test(text)) return "daily-quota"
  if (/仅开放 OpenAI Responses 协议/.test(text)) return "protocol"
  return null
}

export function isPirtenModel(model, opts = DEFAULTS) {
  if (!model) return false
  if (opts.providerID && model.providerID !== opts.providerID) return false
  const id = String(model.id ?? "")
  return (opts.modelPrefixes ?? []).some((prefix) => id === prefix || id.startsWith(prefix))
}

// 兼容三种消息形状：OpenCode V2（type/content）、V1（role/parts）、AI SDK（role/content 字符串或数组）
function roleOf(message) {
  return message?.type ?? message?.role ?? ""
}

function partsOf(message) {
  if (Array.isArray(message?.content)) return message.content
  if (Array.isArray(message?.parts)) return message.parts
  if (typeof message?.content === "string") return [{ type: "text", text: message.content }]
  return []
}

export function isUserMessage(message) {
  if (roleOf(message) !== "user") return false
  // 工具结果在 AI SDK 里也放在 user 消息里，这里只认带文字的用户消息
  return userText(message).length > 0
}

export function userText(message) {
  if (typeof message?.text === "string") return message.text
  return partsOf(message)
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim()
}

export function isAssistantMessage(message) {
  return roleOf(message) === "assistant"
}

// Pirten 的「100 轮」按请求历史里的助手轮数计算，所以这里数的是助手消息条数
export function countAssistantTurns(messages) {
  return (messages ?? []).filter(isAssistantMessage).length
}

export function assistantText(message) {
  return partsOf(message)
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim()
}

export function assistantTools(message) {
  return partsOf(message).filter((part) => part?.type === "tool" || part?.type === "tool-call")
}

function clip(text, max) {
  const s = String(text ?? "").replace(/\s+\n/g, "\n").trim()
  if (s.length <= max) return s
  return s.slice(0, max) + "…"
}

function describeTool(part) {
  const name = part.name ?? part.toolName ?? part.tool_name ?? "tool"
  const input = part.state?.input ?? part.input ?? part.args ?? part.arguments ?? {}
  let detail = ""
  try {
    if (typeof input === "string") detail = input
    else {
      const keys = ["path", "filePath", "file_path", "command", "pattern", "query", "description"]
      const found = keys.filter((key) => typeof input[key] === "string" && input[key])
      detail = found.map((key) => `${key}=${input[key]}`).join(" ")
      if (!detail) detail = JSON.stringify(input)
    }
  } catch {
    detail = ""
  }
  return `- ${name} ${clip(detail, 160)}`.trim()
}

// 没有模型写的交接文档时，从消息里机械摘录出一份交接文档
export function buildDigest(messages, opts = DEFAULTS, meta = {}) {
  const d = { ...DEFAULTS.digest, ...(opts.digest ?? {}) }
  const list = messages ?? []
  const users = list.filter(isUserMessage).map(userText).filter(Boolean)
  const assistants = list.filter(isAssistantMessage)
  const assistantTexts = assistants.map(assistantText).filter(Boolean)
  const toolLines = []
  for (const m of assistants) {
    for (const part of assistantTools(m)) toolLines.push(describeTool(part))
  }
  const firstUser = users[0] ? clip(users[0], d.userChars) : "（无）"
  const recentUsers = users.slice(1).slice(-d.userMsgs).map((t) => clip(t, d.userChars))
  const recentAssistant = assistantTexts.slice(-d.assistantMsgs).map((t) => clip(t, d.assistantChars))
  const recentTools = toolLines.slice(-d.toolLines)

  const out = [
    "# 会话交接文档（自动摘录）",
    "",
    `- 生成时间：${meta.at ?? new Date().toISOString()}`,
    `- 会话：${meta.sessionID ?? "（未知）"}`,
    `- 压缩前助手轮数：${meta.turns ?? countAssistantTurns(list)}`,
    "",
    "## 最初的任务目标（用户第一条消息）",
    "",
    firstUser,
    "",
    "## 用户后来的指示（按时间顺序，最近在后）",
    "",
    ...(recentUsers.length ? recentUsers.map((t, i) => `${i + 1}. ${t}`) : ["（无）"]),
    "",
    "## 助手最近的输出（最近在后）",
    "",
    ...(recentAssistant.length ? recentAssistant.map((t, i) => `${i + 1}. ${t}`) : ["（无）"]),
    "",
    "## 最近的工具动作（最近在后）",
    "",
    ...(recentTools.length ? recentTools : ["（无）"]),
    "",
    "## 继续工作的要求",
    "",
    "- 先看项目里的进度文件与 git 状态，再接着做没完成的任务。",
    "- 用户已经做过的决定不要重复确认。",
    "- 这份摘录是机械截取的，细节以项目文件为准。",
  ]
  return out.join("\n")
}

// 压缩钩子交给 OpenCode 的摘要：交接文档 + 压缩前最后一条用户消息和最后一段助手输出
export function wrapSummary(summary, messages, opts = DEFAULTS) {
  const list = messages ?? []
  const users = list.filter(isUserMessage).map(userText).filter(Boolean)
  const assistantTexts = list.filter(isAssistantMessage).map(assistantText).filter(Boolean)
  const lastUser = users.length ? clip(users[users.length - 1], 1500) : ""
  const lastAssistant = assistantTexts.length ? clip(assistantTexts[assistantTexts.length - 1], 1500) : ""
  const out = [
    "# 会话交接摘要",
    "",
    "下面的交接文档是上一段对话的总结，后续工作以它和项目文件为依据。",
    "",
    String(summary ?? "").trim(),
    "",
  ]
  if (lastUser) out.push("## 压缩前最后一条用户消息", "", lastUser, "")
  if (lastAssistant) out.push("## 压缩前最后一段助手输出", "", lastAssistant, "")
  return out.join("\n")
}

export function reminderText(turns, opts = DEFAULTS) {
  return (
    `【pirten-continuation 提醒】当前 Pirten 会话的助手轮数已达 ${turns}，服务端上限是 100 轮（到达上限后请求会被拒绝）。` +
    `在继续任务之前，先调用 pirten_handoff 工具写交接文档：summary 参数用 Markdown 写清四项内容——` +
    `①任务目标和用户已经做过的决定；②已完成的工作和改动过的文件；③正在进行的步骤和下一步；④阻塞点和注意事项。` +
    `写完之后直接继续当前任务，不必向用户确认。若已经写过交接文档且任务没有新的进展，可以忽略本提醒。`
  )
}

export function resumeText(turns) {
  return (
    `【pirten-continuation】上一步因为 Pirten 会话轮数达到上限（压缩前助手轮数 ${turns}）被服务端拒绝，` +
    `上下文已按交接文档压缩完成。请根据交接摘要继续没完成的任务，不要向用户重复确认已经做过的决定。`
  )
}

export function renderHandoffDocument({ summary, sessionID, turns, source, at }) {
  return [
    "# HANDOFF",
    "",
    `> 由 pirten-continuation 插件自动写入：会话 ${sessionID ?? "（未知）"} 的助手轮数达到 ${turns ?? "?"}，来源：${source === "model" ? "模型通过 pirten_handoff 工具撰写" : "插件自动摘录"}，时间 ${at ?? new Date().toISOString()}。`,
    "> 新会话或者压缩后的上下文应先读这份文件，再继续任务。",
    "",
    String(summary ?? "").trim(),
    "",
  ].join("\n")
}

export function normalizeHandoff(summary, opts = DEFAULTS) {
  const text = String(summary ?? "").trim()
  if (text.length < (opts.minHandoffChars ?? DEFAULTS.minHandoffChars)) return null
  return text.slice(0, opts.maxHandoffChars ?? DEFAULTS.maxHandoffChars)
}
