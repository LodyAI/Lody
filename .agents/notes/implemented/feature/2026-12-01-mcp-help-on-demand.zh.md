# Lody MCP 按需帮助与精简的命令 schema

Status: implemented
Translation: current

[English](2026-12-01-mcp-help-on-demand.md)

## 摘要

此前 Agent 每执行一个 Lody 命令，都必须先读该命令完整的 `lody_help`，每次上下文压缩后还要重读，而且每条提示都会重复这条规则。`lody_session_create` 的完整帮助有 17 KB，足以被部分客户端截断。owner 批准了更窄的规则：在会话中首次使用 create、chat 或 automation 之前读帮助，其余命令按需读取；只有 ACP 会话的第一条提示携带这条规则。默认帮助现在返回语义说明和目录省略的嵌套字段说明，`detail: "full"` 返回精简签名，批量与 legacy 内容放在单独的小节中。目录从 28,379 字节降到 25,332 字节，create 的默认帮助从 17,057 字节降到 4,833 字节。Agent 是否遵循更窄的规则，以及是否会误读如今只以说明形式出现的字段，均未测量。

## 问题

两份来自长时间编排会话的使用反馈描述了同一种代价。其中一份统计中，`lody_help` 占 252 次 Lody 调用的 22%，`lody_session_create` 的帮助在 12 次压缩中被读了 12 次。维护者自身会话记录的聚合计数呈现同样的规律：在一个客户端中帮助占 Lody 调用的 35%，在另一个客户端中占 5.5%，且没有任何一次帮助调用传入 `action`。帮助中 schema 那一半大多是重复内容：`lody_session_create` 的单条模式字段出现三次（顶层、`defaults`、`items[]`），11.4 KB 的 schema 中有 6.4 KB 是重复的描述。在目录中，两份批量字段副本有 3.35 KB，占整个 `tools/list` 的 12%，而批量创建只占全部创建调用的约 5%。

## 决定

- **规则（owner 于 2026-12-01 批准，每个位置一句）。** `LODY_HELP_INSTRUCTIONS`：“Before first using lody_session_create or lody_automation in this conversation, read its lody_help({command}); for other Lody commands, read help when their rules are unclear or a call fails, and add detail:"full" for the complete signature.”（`lody_session_chat` 最初也在名单中，队列模式成为默认值后移出。）名单来自 `LODY_HELP_FIRST_COMMANDS`，测试要求其中每个名称都已发布。这些命令承载 schema 无法表达的语义：目录放置以及 automation 条件。
- **位置（owner 于 2026-12-01 批准）。** 这句话保留在 server instructions 中。携带它、GenUI 资源发现指引（[GenUI 首轮发现与行为契约](2027-01-01-genui-first-turn-discovery.zh.md)）和已批准 PR 关联句（[操作工具](2026-11-21-mcp-action-tools.zh.md)）的提示提醒，只附加在 ACP 会话的第一条提示中（`firstAcpTurn`，依据是尚未存储 ACP 会话 id）。在每条提示中重复“压缩后重新读取”正是重读的原因。
- **`lody_help` 描述（owner 于 2026-12-01 批准）。** “Command semantics on demand; detail:"full" adds the complete signature; section:"batch"/"legacy" read those parts.”
- **帮助形式。** 默认回复返回命令描述、目录剥离的嵌套字段说明（`fields`，按路径列出）和小节名称；对操作工具，则返回每个操作的描述和一行字段摘要。`detail: "full"` 另加 TypeScript 风格的签名。`section` 返回批量或 legacy 说明，以及带该标记字段的签名。批量说明和 legacy wait 说明已从 create/chat 的描述中移入这些小节。
- **单一来源。** Zod 仍是校验器，也是唯一的 schema。`tool-signature.ts` 根据 Zod 的 JSON 输出渲染帮助：带标题的 schema（`WorkContext`、`CreateItem`）只写一次，单独的 `>=1` 下界以及已由 `format` 表达的 pattern 会被省略。字段元数据 `HELP_SECTION_KEY` 和 `CATALOG_COLLAPSE_KEY` 标记 legacy、批量和折叠字段。覆盖测试要求每条字段描述都能通过目录、默认帮助或某个小节读到。
- **目录。** legacy 的 `wait`/`timeoutSeconds` 不再发布，但校验仍然接受。`lody_session_create` 的 `items`/`defaults` 只发布类型和一句说明；批量 chat 保留其较小的 item schema。操作说明列出 `session_manage.archive`、`catalog.machines` 和 `operation.get` 的字段名，这是按合并前调用次数排名前三的操作。操作调用失败时，末尾附上该操作的字段摘要，提醒中也写明该操作。
- **批量上限。** create 和 chat 批量在 schema 中最多接受 20 项（此前 schema 写 1,000，运行时执行 20）。超过 20 项现在是校验错误，而不是 `BATCH_TOO_LARGE`，这是 owner 的选择。

## 备选方案

- **默认返回精简后的完整帮助：** 未采用。大多数调用只传 `command`，默认档决定了几乎每次读取的代价。
- **默认只返回描述：** 未采用。这会丢掉嵌套说明，包括 `workContext.github.branch` 是基础分支而不是要检出的分支，有一份反馈正是误读了这一点。
- **按工具人工选择默认档：** 未采用。字段变化后判断会逐渐失准；覆盖测试以机械方式保证同一性质。
- **手写发布用的 schema：** 未采用。它会形成可能与校验脱节的第二个来源。
- **Zod `reused: "ref"` 或在目录中使用 `$ref`：** 未采用。`reused` 只能消除 `defaults`/`items` 之间的重复，而 MCP 到模型的转换器是否支持 `$ref` 尚未验证。
- **发布 20 但校验 1,000，以保留 `BATCH_TOO_LARGE`：** owner 选择统一为一个上限，未采用。

## 影响

- 压缩到连第一条提示都丢失的 Agent，只能通过 server instructions（部分客户端可能不展示）和每次失败附加的提醒保留这条规则。
- 已存储的 ACP 会话无法恢复而被重建时，由于已存储的 id 仍在，不会收到第一轮提醒。
- 按发布的 schema 在本地校验参数的客户端会拒绝 legacy `wait`；对仍然发送它的客户端，服务端兼容保持不变。

## 测量

在 Linux 上通过内存 MCP 客户端读取 `buildLodyMcpServer()`，比较本改动前后。字节数按紧凑 JSON 计。

| 内容 | 之前 | 之后 |
| --- | --- | --- |
| `tools/list` | 28,379 | 25,332 |
| `lody_session_create` 目录条目 | 7,463 | 4,506 |
| `lody_session_create` 帮助（默认 / 完整） | 17,057 | 4,833 / 9,657 |
| `lody_session_chat` 帮助 | 7,285 | 3,548 |
| `lody_schedule` 帮助 | 11,030 | 5,235 |
| 所有命令默认帮助之和 | 92,718 | 50,558 |

## 验证

- `apps/cli/src/mcp/tool-help.test.ts`：默认、完整和操作帮助形式；小节；未发布的 legacy 字段和折叠字段保持校验；操作字段摘要。
- `apps/cli/src/mcp/lody-mcp-server.test.ts`：instructions 中的规则原文、已发布的必读名单、目录形状、20 项上限以及描述覆盖测试。
- `apps/cli/tests/session-execution-helpers.test.ts`：提醒只出现在 ACP 会话的第一轮。
- 未验证：Agent 在真实提供方会话中对更窄规则的遵循情况，以及客户端在压缩后如何展示 server instructions。
