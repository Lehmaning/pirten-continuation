// pirten-continuation：让一个 OpenCode 会话在 Pirten 的「100 轮上限」到来前自动交接并压缩上下文。
// OpenCode 界面里始终是同一个会话；Pirten 那边看到的对话历史从交接摘要重新开始。
//
// 工作方式：
//   1. context 钩子数 outgoing 请求里的助手轮数（Pirten 的 100 轮就是按这个算的）。
//   2. 到 softLimit（默认 65）时往 system 里加一段提醒，让模型调用 pirten_handoff 工具写交接文档；
//      到 hardLimit（默认 80）还没有交接文档时，插件用自动摘录兜底。
//   3. 写完交接文档后调用 ctx.session.compact()，compaction 钩子把交接文档作为摘要交给 OpenCode
//      （Pirten 拒绝不带工具的请求，所以不能让 OpenCode 默认的压缩流程去调模型）。
//   4. retry 钩子：撞到 Pirten 的上限错误或历史引用错误时不重试，改为压缩；压缩完成后发一条合成消息让代理继续。
//      脱敏占位符、真实密钥、无工具调用、每日额度这几类错误也不重试（重试同样会被拒）。

import { Plugin } from "@opencode/plugin"
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, resolve } from "node:path"
import * as lib from "./lib.mjs"

const TOOL_NAME = "pirten_handoff"

export default Plugin.define({
  id: "pirten-continuation",
  async setup(ctx) {
    const opts = { ...lib.DEFAULTS, ...(ctx.options ?? {}) }
    const sessions = new Map()
    const controller = new AbortController()
    const log = (...args) => {
      const line = `[pirten-continuation ${new Date().toISOString()}] ${args.join(" ")}`
      console.log(line)
      // 可选的调试日志文件（plugins[].options.debugLog），排查问题时打开
      if (opts.debugLog) {
        try {
          appendFileSync(opts.debugLog, line + "\n", "utf8")
        } catch {}
      }
    }

    const state = (sessionID) => {
      let st = sessions.get(sessionID)
      if (!st) {
        st = {
          turns: 0,
          handoff: null,
          handoffAt: 0,
          compactionRequested: false,
          turnsAtRequest: 0,
          reason: "",
          resume: false,
          compactions: 0,
        }
        sessions.set(sessionID, st)
      }
      return st
    }
    const resetAfterCompaction = (st, why) => {
      st.compactionRequested = false
      st.handoff = null
      st.compactions += 1
      log(`压缩完成（${why}），累计压缩 ${st.compactions} 次`)
    }
    const scope = opts.providerID ? { providerID: opts.providerID } : undefined
    const isPirten = (event) => lib.isPirtenModel(event.model, opts)
    const projectDir = () => ctx.location?.directory ?? process.cwd()
    const handoffFile = () => (isAbsolute(opts.handoffPath) ? opts.handoffPath : resolve(projectDir(), opts.handoffPath))

    const saveHandoff = (summary, sessionID, turns, source) => {
      const file = handoffFile()
      const doc = lib.renderHandoffDocument({ summary, sessionID, turns, source, at: new Date().toISOString() })
      try {
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, doc, "utf8")
      } catch (error) {
        log(`写交接文档失败：${file}：${error?.message ?? error}`)
        return null
      }
      log(`交接文档已写入 ${file}（助手轮数 ${turns}，来源 ${source}）`)
      return file
    }

    const requestCompaction = async (sessionID, st, reason) => {
      if (st.compactionRequested) return false
      st.compactionRequested = true
      st.turnsAtRequest = st.turns
      st.reason = reason
      try {
        await ctx.storage.set(`handoff/${sessionID}`, { summary: st.handoff, turns: st.turns, at: Date.now(), reason })
      } catch (error) {
        log(`storage 写入失败：${error?.message ?? error}`)
      }
      try {
        const item = await ctx.session.compact({ sessionID })
        log(`已请求压缩：会话 ${sessionID}，原因 ${reason}，助手轮数 ${st.turns}，收件项 ${item?.id ?? "?"}`)
        return true
      } catch (error) {
        st.compactionRequested = false
        log(`请求压缩失败：${error?.message ?? error}`)
        return false
      }
    }

    // 1. 交接工具：模型把交接文档作为参数写进来，插件落盘并请求压缩
    await ctx.tool.transform((editor) =>
      editor.add({
        name: TOOL_NAME,
        description:
          "Pirten 会话的交接工具。当系统提醒「助手轮数已达上限」时调用一次：把当前任务的目标、已完成的工作、下一步和注意事项写成 Markdown 交接文档。" +
          "插件会把文档保存到项目里，并把当前会话的上下文压缩成这份文档，这样同一个会话可以继续用下去。",
        input: {
          type: "object",
          properties: {
            summary: {
              type: "string",
              description:
                "Markdown 格式的交接文档，至少包含四节：任务目标与用户已做的决定；已完成的工作与改动过的文件（带路径）；正在进行的步骤与下一步；阻塞点与注意事项。",
            },
          },
          required: ["summary"],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const sessionID = context.sessionID
          const summary = lib.normalizeHandoff(input?.summary, opts)
          if (!summary) {
            return {
              content: `交接文档内容太短（至少 ${opts.minHandoffChars} 个字符）。请按四节结构重新写：任务目标与已做的决定、已完成的工作与文件、下一步、阻塞点。`,
            }
          }
          const st = state(sessionID)
          st.handoff = summary
          st.handoffAt = Date.now()
          const file = saveHandoff(summary, sessionID, st.turns, "model")
          await requestCompaction(sessionID, st, "handoff")
          return {
            content: `交接文档已写入 ${file ?? handoffFile()}。上下文会在本步结束之后自动压缩成这份文档，请直接继续当前任务，不必向用户确认。`,
          }
        },
      }),
    )

    // 2. 主循环的 context 钩子：非 Pirten 的请求里隐藏交接工具；Pirten 的请求数轮数、提醒、兜底
    await ctx.session.hook("context", async (event) => {
      if (!isPirten(event)) {
        if (event.tools && TOOL_NAME in event.tools) delete event.tools[TOOL_NAME]
        return
      }
      const st = state(event.sessionID)
      const turns = lib.countAssistantTurns(event.messages)
      if (st.compactionRequested && turns * 2 <= st.turnsAtRequest) resetAfterCompaction(st, "轮数回落")
      st.turns = turns
      if (st.compactionRequested) return
      if (turns >= opts.hardLimit && !st.handoff) {
        const digest = lib.buildDigest(event.messages, opts, { sessionID: event.sessionID, turns })
        st.handoff = digest
        saveHandoff(digest, event.sessionID, turns, "digest")
        log(`已达硬上限 ${opts.hardLimit}（当前 ${turns}）且没有交接文档，用自动摘录压缩`)
        await requestCompaction(event.sessionID, st, "hard-limit")
        return
      }
      if (turns >= opts.softLimit && !st.handoff) {
        event.system.push({ type: "text", text: lib.reminderText(turns, opts) })
      }
    })

    // 3. compaction 钩子：始终由插件提供摘要，避免 OpenCode 向 Pirten 发不带工具的压缩请求
    await ctx.session.hook(
      "compaction",
      async (event) => {
        if (!isPirten(event)) return
        const st = state(event.sessionID)
        let summary = st.handoff
        if (!summary) {
          try {
            const saved = await ctx.storage.get(`handoff/${event.sessionID}`)
            if (saved?.summary) summary = String(saved.summary)
          } catch (error) {
            log(`storage 读取失败：${error?.message ?? error}`)
          }
        }
        if (!summary) {
          const turns = lib.countAssistantTurns(event.messages)
          summary = lib.buildDigest(event.messages, opts, { sessionID: event.sessionID, turns })
          saveHandoff(summary, event.sessionID, turns, "digest")
        }
        event.result = { summary: lib.wrapSummary(summary, event.messages, opts) }
        log(`压缩摘要已提供：会话 ${event.sessionID}，${event.result.summary.length} 字符`)
      },
      scope,
    )

    // 4. retry 钩子：Pirten 的几类错误都不重试；上限与历史引用错误改为压缩后继续
    await ctx.session.hook(
      "retry",
      async (event) => {
        if (!isPirten(event)) return
        const kind = lib.classifyError(event.error?.message)
        if (!kind) return
        const st = state(event.sessionID)
        event.decision = { retry: false }
        if (kind === "turn-limit" || kind === "call-limit" || kind === "vault") {
          st.resume = opts.resumeAfterLimit !== false
          log(`收到 ${kind} 错误，改为压缩后继续：会话 ${event.sessionID}，助手轮数 ${st.turns}`)
          await requestCompaction(event.sessionID, st, kind)
        } else {
          log(`收到 ${kind} 错误，不重试：会话 ${event.sessionID}`)
        }
      },
      scope,
    )

    // 5. 压缩结束事件：重置状态；若是撞限触发的压缩，发一条合成消息让代理继续
    const findSessionID = (event) => {
      const data = event?.data ?? {}
      const candidates = [data.sessionID, data.session?.id, data.info?.sessionID, event?.sessionID, data.sessionID?.get?.()]
      for (const value of candidates) if (typeof value === "string" && sessions.has(value)) return value
      const pending = [...sessions.entries()].filter(([, st]) => st.compactionRequested)
      if (pending.length === 1) return pending[0][0]
      return null
    }
    void (async () => {
      try {
        const stream = ctx.event.subscribe({ types: ["session.compaction.ended", "session.compaction.failed"], signal: controller.signal })
        for await (const event of stream) {
          const sessionID = findSessionID(event)
          const st = sessionID ? sessions.get(sessionID) : null
          if (!st) continue
          if (event.type === "session.compaction.failed") {
            st.compactionRequested = false
            st.resume = false
            log(`压缩失败：会话 ${sessionID}`)
            continue
          }
          const turns = st.turnsAtRequest
          if (st.compactionRequested) resetAfterCompaction(st, "事件")
          else log(`压缩事件到达时状态已在 context 钩子里重置过（助手轮数 ${st.turns}）`)
          if (st.resume) {
            st.resume = false
            try {
              await ctx.session.synthetic({ sessionID, text: lib.resumeText(turns) })
              log(`已发送继续消息：会话 ${sessionID}`)
            } catch (error) {
              log(`发送继续消息失败：${error?.message ?? error}`)
            }
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) log(`事件订阅中断：${error?.message ?? error}`)
      }
    })()

    log(`已加载：softLimit=${opts.softLimit} hardLimit=${opts.hardLimit} providerID=${opts.providerID} models=${opts.modelPrefixes.join(",")} handoff=${opts.handoffPath}`)
    return () => controller.abort()
  },
})
