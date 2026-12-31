# opencode-pirten-continuation

OpenCode 插件：在 Pirten 的会话上限到来之前，在同一个 OpenCode 会话里自动写交接文档并压缩上下文，然后继续工作。

## 功能

1. `context` 钩子数每次请求里的助手轮数（工具调用也计入轮数）。
2. 到 `softLimit`（默认 65）时往 system 加提醒，让模型调用 `pirten_handoff` 工具写 Markdown 交接文档；到 `hardLimit`（默认 80）仍没有交接文档时，插件用本地自动摘录兜底。
3. `pirten_handoff` 把交接文档写到 `.pirten/HANDOFF.md`，然后调用 `ctx.session.compact()`。
4. `compaction` 钩子始终由插件给出摘要，优先使用交接文档。
5. 压缩完成后，OpenCode 在同一会话里继续代理循环，助手轮数回到 0。
6. `retry` 钩子遇到 Pirten 的「当前会话已达 N 轮上限」「本会话累计调用已达 N 次上限」「历史上下文引用无效」时不重试，改为压缩，压缩完成后发一条合成消息继续；429 每日额度、脱敏占位符、真实密钥、无工具调用这几类错误只阻止重试。
7. 非 Pirten 模型的请求里隐藏 `pirten_handoff` 工具。

## 安装

把本目录软链接到 `~/.config/opencode/plugins/pirten-continuation/`，或在 `opencode.json` 的 `plugins` 里加 `{ "package": "<目录>", "options": {...} }`。

选项（默认值）：

| 选项 | 默认值 | 说明 |
|---|---|---|
| `providerID` | `magpie` | OpenCode 里 magpie 提供方的 id |
| `modelPrefixes` | `["pirten-plugin/", "pirten/"]` | 属于 Pirten 的模型 id 前缀 |
| `softLimit` | `65` | 提醒模型写交接文档的助手轮数 |
| `hardLimit` | `80` | 自动摘录兜底的助手轮数 |
| `handoffPath` | `.pirten/HANDOFF.md` | 交接文档路径（相对项目目录或绝对路径） |
| `minHandoffChars` | `120` | 交接文档最少字符数 |
| `debugLog` | 无 | 设置文件路径后把插件日志追加到该文件 |

## 验证

`node --test test/lib.test.mjs`：11 个测试通过。端到端测试用隔离的 `opencode serve` + mock Pirten，覆盖模型按提醒交接、上游撞 400 后压缩恢复、模型忽略提醒时上限阈值兜底三个场景，全部通过；三个场景里项目始终只有一个会话，上游收到 0 次不带工具的请求。

## 许可

MIT
