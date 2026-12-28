# 编辑重发支持 Mentions

Status: implemented
Translation: current

[English](2026-09-28-edit-resend-mentions.md)

## 摘要

编辑最后一条用户消息之前用的是裸 `Textarea`，所以 `@` 提及、`$` skill、`/` 命令——
这些 Composer 已经支持的能力——在编辑器里静默失效；而已发送消息里已有的提及
在重发时会丢失 chip 高亮和展开逻辑。现在内联编辑器内嵌与 Composer 相同的
`CombinedMentionTextarea`，并由同一个 `useSessionMentionSource` Hook 提供来源
解析（该 Hook 同时驱动 Composer）。保存路径走同一份发送前展开逻辑
（`useMentionPromptExpansion`），因此重发的消息带有与新发送一致的改写文本和
transcript span。

## 决策与证据

之所以要共享而非复制第二个 Composer，是因为两点：`mentionSource` 的优先级
（Code Collab provider → local project → GitHub repo）原本是在
`SessionChatInputArea` 里手工拼的；`mention-expansion.ts` 里的发送前改写列表
是 `$skill`、`@session`、`@role` token 变为机器可读文本的唯一入口。复用两者
保证编辑器里 `@` 可见的集合与 Composer 完全一致——一旦分叉，编辑器可能展示
出发送路径根本无法展开的文件。

`useSessionMentionSource`（新增于 `hooks/`）负责 provider-vs-local-vs-GitHub 的
推导；Composer 传 `value.includes('@')` 来懒加载文件索引，而编辑器传 `true`，
因为编辑器一打开就带着上一条消息的全文，必须在首次渲染时就解析其中已有的
token。

打开消息编辑器后，`UserMessageEditor` 通过 `useMentionPromptExpansion` 展开提及，
去掉首尾空白后重新定位 span，再通过消息行把 `{ text, mentions, spans }` 传给
`handleEditLastUser`。Prompt Shortcuts 与主输入框共用
`useWorkspaceFeature('shortcuts')`。

即使没有项目提及来源，编辑器仍要显示引用块，因此始终使用
[Lexical 编辑器](../architecture/2026-11-10-composer-lexical-editor.zh.md)。
CSS 让编辑框随内容增高，最高为 320px。临时取消高度上限来测量全文会在每次编辑时
重置滚动位置。

编辑器使用 `menuAnchor="caret"` 让菜单跟随光标。移动端保留
`menuMobileDocked={false}`，因为停靠面板假定输入框紧贴键盘上方，在会话中部
编辑时可能会跑到屏幕外。

测试新调用方暴露了一个共享 primitive 的 bug：`MentionInput` 的菜单导航 keydown
把任何 `Enter` 都当作选择——吞掉了 Cmd/Ctrl+Enter（宿主的发送/保存）和
Shift+Enter（换行）。两者现在在 `preventDefault` 之前放行，与 input 已有的其他
Enter 修饰键行为一致。

## 编辑入口条件修正（2026-10-06）

mention 展开包装函数曾在会话上层未传 `onEditLastUser` 时，仍向最后一条用户消息
传入可调用的 `onEdit`。因此不支持的 provider 及其他不满足编辑条件的会话也会
显示编辑器，但保存只返回 `false`。消息流现在仅在上层提供编辑动作时传递包装
函数，保留既有资格检查与 mention 展开逻辑。首条用户消息仍是 fork 要求的明确
例外：替换走 `session/new`；后续消息要求权威缓存中的 `sessionFork` 能力，且
前一条 assistant 消息已完成并带 ACP ID。此修复只纠正回调透传，不改变编辑重发意图。

## 验证

[编辑器测试](../../../../packages/components/tests/e2e/composer-submission-focus.spec.ts)
检查初始光标位置及插入、替换和粘贴时的滚动位置。
[菜单测试](../../../../packages/components/tests/e2e/composer-mention-placement.spec.ts)
在 `WithMentions` 示例中验证焦点与分类选择。
