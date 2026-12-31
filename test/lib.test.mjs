import { test } from "node:test"
import assert from "node:assert/strict"
import {
  DEFAULTS,
  LIMIT_RE,
  classifyError,
  isPirtenModel,
  countAssistantTurns,
  buildDigest,
  wrapSummary,
  normalizeHandoff,
  userText,
  assistantText,
  reminderText,
  renderHandoffDocument,
} from "../lib.mjs"

const ERRORS = [
  ["Pirten: 当前会话已达 100 轮上限，请新开会话继续。上限按历史助手轮数计算，工具调用也可能增加轮数。本次请求不计分，已有记录仍按会话质量判定。", "turn-limit"],
  ["Pirten: 当前会话已达 100 轮上限，请新开会话继续（前面已完成对话不受影响）", "turn-limit"],
  ["Pirten: 本会话累计调用已达 100 次上限，跨日不清零，重发也可能计次。请新开会话继续，已有合格记录不受影响。", "call-limit"],
  ["Pirten: 本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）", "call-limit"],
  ["Pirten: 历史上下文引用无效", "vault"],
  ["Pirten: 历史上下文引用无效。若切换了账号或 API Key 请新开会话", "vault"],
  ["HTTP 400 invalid_vault_reference", "vault"],
  ["Pirten: 检测到 Magpie 等客户端脱敏代理用占位符替换真实内容，本会话已停止。请关闭脱敏代理后新开会话，切勿提交真实密钥或私密信息。", "mask-placeholder"],
  ["Pirten: 检测到请求包含疑似真实密钥/私钥/凭据，已拦截未转发，请移除或脱敏后重试或新开会话", "real-secret"],
  ["Pirten: 本站仅支持带工具调用的编程 Agent 客户端，不支持纯聊天/无工具调用，本次不扣额度", "no-tools"],
  ["Pirten: 你今日的免费额度已用完，北京时间零点恢复", "daily-quota"],
  ["Pirten: 本站当前仅开放 OpenAI Responses 协议（/v1/responses）", "protocol"],
  ["some random network error", null],
]

test("classifyError 覆盖 Pirten 全部已知文案", () => {
  for (const [message, expected] of ERRORS) assert.equal(classifyError(message), expected, message)
})

test("LIMIT_RE 兼容旧版检测正则", () => {
  assert.ok(LIMIT_RE.test("Pirten: 当前会话已达 100 轮上限，请新开会话继续"))
  assert.ok(LIMIT_RE.test("Pirten: 本会话累计调用已达 100 次上限，请新开会话继续"))
  assert.ok(!LIMIT_RE.test("Pirten: 历史上下文引用无效"))
})

test("isPirtenModel 只认 magpie 提供方下的 pirten 前缀模型", () => {
  assert.ok(isPirtenModel({ providerID: "magpie", id: "pirten-plugin/gpt-6.3-astra" }))
  assert.ok(isPirtenModel({ providerID: "magpie", id: "pirten/gpt-6.3-astra" }))
  assert.ok(!isPirtenModel({ providerID: "magpie", id: "zhipu/glm-5.4" }))
  assert.ok(!isPirtenModel({ providerID: "openai", id: "pirten-plugin/gpt-6.3-astra" }))
  assert.ok(!isPirtenModel(undefined))
})

const V2_MESSAGES = [
  { id: "msg_u1", type: "user", text: "把登录功能做完", time: {} },
  { id: "msg_a1", type: "assistant", model: {}, content: [{ type: "text", text: "我先看看现有代码。" }, { type: "tool", name: "read", state: { status: "completed", input: { path: "src/login.ts" } } }] },
  { id: "msg_u2", type: "user", text: "", parts: [] },
  { id: "msg_a2", type: "assistant", content: [{ type: "tool", name: "bash", state: { status: "completed", input: { command: "pnpm test" } } }] },
  { id: "msg_a3", type: "assistant", content: [{ type: "text", text: "测试通过，登录功能完成。" }] },
]

test("countAssistantTurns 按助手消息计数（V2 形状）", () => {
  assert.equal(countAssistantTurns(V2_MESSAGES), 3)
})

test("countAssistantTurns 兼容 V1 与 AI SDK 形状", () => {
  const v1 = [{ role: "user", parts: [{ type: "text", text: "hi" }] }, { role: "assistant", parts: [{ type: "text", text: "hello" }] }, { role: "assistant", parts: [{ type: "tool", name: "read" }] }]
  assert.equal(countAssistantTurns(v1), 2)
  const sdk = [{ role: "user", content: "hi" }, { role: "assistant", content: [{ type: "text", text: "hello" }] }]
  assert.equal(countAssistantTurns(sdk), 1)
  assert.equal(countAssistantTurns(undefined), 0)
})

test("userText / assistantText 取文字部分", () => {
  assert.equal(userText(V2_MESSAGES[0]), "把登录功能做完")
  assert.equal(userText(V2_MESSAGES[2]), "")
  assert.equal(assistantText(V2_MESSAGES[1]), "我先看看现有代码。")
  assert.equal(assistantText(V2_MESSAGES[3]), "")
})

test("buildDigest 含用户目标、助手输出与工具动作", () => {
  const digest = buildDigest(V2_MESSAGES, DEFAULTS, { sessionID: "ses_test", turns: 3 })
  assert.match(digest, /把登录功能做完/)
  assert.match(digest, /测试通过，登录功能完成。/)
  assert.match(digest, /- read path=src\/login.ts/)
  assert.match(digest, /- bash command=pnpm test/)
  assert.match(digest, /压缩前助手轮数：3/)
})

test("buildDigest 在没有用户消息时不抛错", () => {
  const digest = buildDigest([{ role: "assistant", content: [{ type: "text", text: "x" }] }])
  assert.match(digest, /（无）/)
})

test("wrapSummary 带上交接文档与压缩前最后的用户消息", () => {
  const text = wrapSummary("# 交接\n- 已完成 A", V2_MESSAGES)
  assert.match(text, /# 会话交接摘要/)
  assert.match(text, /- 已完成 A/)
  assert.match(text, /## 压缩前最后一条用户消息\n\n把登录功能做完/)
  assert.match(text, /## 压缩前最后一段助手输出\n\n测试通过，登录功能完成。/)
})

test("normalizeHandoff 拒绝太短的交接文档并截断过长的", () => {
  assert.equal(normalizeHandoff("太短"), null)
  const long = "x".repeat(DEFAULTS.maxHandoffChars + 50)
  assert.equal(normalizeHandoff(long).length, DEFAULTS.maxHandoffChars)
  assert.equal(normalizeHandoff("  " + "a".repeat(200) + "  ").startsWith("a"), true)
})

test("reminderText 与 renderHandoffDocument 包含轮数与会话信息", () => {
  assert.match(reminderText(66), /助手轮数已达 66/)
  assert.match(reminderText(66), /pirten_handoff/)
  const doc = renderHandoffDocument({ summary: "# 交接", sessionID: "ses_test", turns: 70, source: "model" })
  assert.match(doc, /ses_test/)
  assert.match(doc, /助手轮数达到 70/)
  assert.match(doc, /模型通过 pirten_handoff 工具撰写/)
})
