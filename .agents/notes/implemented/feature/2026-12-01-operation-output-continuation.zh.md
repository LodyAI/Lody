# Operation 输出续读

Status: implemented
Translation: current

[English](2026-12-01-operation-output-continuation.md)

## 摘要

委派结果以 8 KiB 的首尾预览返回请求方。在此改动之前，中间部分被直接丢弃：`lody_operation` 只存了同一份预览，`lody_session_history` 对 assistant 记录只显示最后一个文本块，也无法在一条长记录内部继续读取。因此一份 8-12 KB 的 review 要读好几次，部分文字甚至完全读不到。现在被截断的预览会记录省略的字符范围和一个 `continue` 指针，二者写在正文之前；`lody_session_history({turnId, offset})` 分页读取的正是预览所截取的那段文字。历史中的作者信息默认改为精简形式。旧客户端读到的历史副本保持原有的预览结构；比 daemon 旧的 MCP 进程仍可能拒绝新的 store 记录。

## 问题

两份来自长时间编排会话的使用反馈描述了这一代价：完成结果的预览被截断，`lody_operation` 返回的是同样截断的文字；一次 100,000 字符的历史读取又被客户端截断并存成文件，Agent 只能按该文件的字节偏移把文字拼回来。代码证实了两处缺口：历史中的 assistant 文本取最后一个可见项，而预览拼接了所有文本项，因此偏移和内容都对不上；帮助文档也写明分页无法读回被截断记录内部缺失的文字。

## 决定

- **预览结构。** `output` 仍是 8 KiB 以内的首尾预览（没有改为只保留开头，因为结论常写在结尾）。被截断的预览依次增加 `totalChars`、`omitted {from, to}` 和 `continue {sessionId, turnId, offset}`，均写在 `text` 之前。偏移按 Unicode code point 计，与历史读取的 `maxChars` 一致。上限保持 8 KiB：有了精确的续读，截断的代价只是多读一次；而提高默认值会让每个并行批次中的每条结果都多占上下文。
- **续读。** `lody_session_history` 接受 `turnId` 和 `offset`，返回单条记录：`{id, role, author?, timestamp, totalChars, offset, nextOffset?, text}`。每次默认读取 8,000 个字符（受 `maxChars` 和 128 KiB 回复上限约束）。assistant 记录读取的是所有可见文本项拼接后的文字，与生成预览使用同一个函数（`assistantOutputText`）。续读沿用 history 工具的授权，不另设读取入口（因此没有扩展 `lody_operation`）。`turnId` 不能与分页参数同时使用。
- **完成结果上限。** store 把整个完成结果压到 64 KiB 以内时，会从每个结构化预览自身的首尾重新截取，并保持范围精确。在引入范围之前存储的预览，继续走只记录 `omittedBytes` 的旧逻辑。
- **兼容性。** 写入 Session 历史的完成结果副本（`operation_completion`）只保留 `text`、`truncated` 和 `omittedBytes`：较旧的桌面端和移动端会严格解析这个结构，而 Agent 本来就从 store 和内联批次预览中拿到续读信息。
- **精简作者。** 历史记录中的 `author` 只返回 kind、名称、Role 和模型名称；作者属于其他 Session 时（Agent 转发的输入），另外保留来源 Session 和 Turn。`verbose: true` 返回完整记录。CLI `lody session history` 的输出不变。

## 备选方案

- **只保留开头的预览：** 未采用，会丢掉写在结尾的结论。
- **默认 12 KiB，或由调用方设置内联上限：** 未采用。默认值更大会让每条结果都多占上下文，调用方设置则又多了一个需要猜测的值。
- **`lody_operation` 新增 `output` 操作：** 未采用，这会多出一条带独立授权的历史读取路径。
- **纯文本格式的历史读取：** 未采用，会丢掉结构化的 `isError`、`truncated` 和 `originalChars` 标记。

## 影响

- 升级前启动的 MCP 进程用旧的严格 schema 解析 Operation store，在该 Agent 重启之前会拒绝新 daemon 写入的记录。
- 客户端自行截断输入时仍可能隐藏这些文字，但指针位于每条结果的靠前位置。

## 验证

- `apps/cli/src/mcp/session-history-handler.test.ts`：基于真实的 Loro reader，按 `continue` 分块读取，可以精确还原一条多文本项、含非 ASCII 字符回复中被省略的文字；另覆盖字节上限、精简与完整作者以及 `TURN_NOT_FOUND`。
- `apps/cli/src/orchestration/operation-store.test.ts`：十二个 8 KiB 预览被重新截取以放入 64 KiB，范围和指针保持精确。
- `apps/cli/src/orchestration/inbox/inbox.test.ts`：Agent 预览携带 `continue`，历史副本保持原有字段。
- `apps/cli/src/mcp/lody-mcp-server.test.ts`：`turnId`/`offset` 的参数规则。
- 未验证：Agent 实际使用 `continue` 的频率，以及各客户端如何截断委派结果。
