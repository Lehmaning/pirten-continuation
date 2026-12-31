# opencode-pirten-continuation

OpenCode 插件：在 Pirten 的会话上限到来之前，让同一个 OpenCode 会话自动写交接文档并压缩上下文，然后继续工作。界面里始终是同一个会话，Pirten 看到的历史从交接摘要重新开始。

## 它做什么

1. `context` 钩子数每次请求里的助手轮数（Pirten 的「100 轮上限」按历史里的助手轮数计算，工具调用也增加轮数）。
2. 到 `softLimit`（默认 65）时往 system 里加一段提醒，让模型调用 `pirten_handoff` 工具写 Markdown 交接文档；到 `hardLimit`（默认 80）仍没有交接文档时，插件用本地自动摘录兜底。
3. `pirten_handoff` 把交接文档写到项目目录 `.pirten/HANDOFF.md`，然后调用 `ctx.session.compact()`。
4. `compaction` 钩子始终由插件给出摘要（优先交接文档）。Pirten 拒绝不带工具的请求，所以压缩不能让 OpenCode 默认流程去调模型。
5. 压缩完成后，OpenCode 在同一个会话里继续代理循环，助手轮数回到 0。
6. `retry` 钩子遇到 Pirten 的「当前会话已达 N 轮上限」「本会话累计调用已达 N 次上限」「历史上下文引用无效」时不重试，改为压缩，压缩完成后发一条合成消息让代理继续；429 每日额度、脱敏占位符、真实密钥、无工具调用这几类错误只阻止重试。
7. 非 Pirten 模型的请求里会隐藏 `pirten_handoff` 工具。

## 安装

把本目录放到 `~/.config/opencode/plugins/pirten-continuation/`（OpenCode 自动发现），或在 `opencode.json` 的 `plugins` 里加 `{ "package": "<目录>", "options": {...} }`。

可选项（默认值）：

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

- `node --test test/lib.test.mjs`：11 个单元测试全部通过。
- 端到端测试用隔离的 `opencode serve` + mock Pirten，覆盖三个场景：模型按提醒交接、上游撞 400 后压缩恢复、模型忽略提醒时硬阈值兜底，全部通过；三个场景里项目始终只有一个会话，上游收到 0 次不带工具的请求。

## 与 Pirten 规则的关系

- 不伪造会话标识，不轮换 key，不接其它供应商，不发脚本刷量请求，所有请求都是带工具的正常编程 Agent 请求。
- 只处理用户自己在 OpenCode 里产生的会话内容，不收集凭据，不修改模型回复的正文，不隐藏任何内容。
- Pirten 的 `/handoff` 页建议「保持完整上下文、关闭客户端自动压缩、避免手动 /compact」，并把第 78–80 回合写 `HANDOFF.md` 后开新会话作为拿到合格样本的推荐做法。本插件把这套交接自动化，并用会话压缩代替手工开新会话，因此与 `/handoff` 页关于「关闭客户端自动压缩」的质量建议不同；压缩后的会话可能拿不到合格记录。想要通过率的用户请按官方建议手工开新会话。
- 使用者应遵守《编程对话授权协议》v0.5 第 6 条：只跑个人非涉密小项目，不提交雇主/客户代码、个人信息或任何密钥。

## 许可

MIT
