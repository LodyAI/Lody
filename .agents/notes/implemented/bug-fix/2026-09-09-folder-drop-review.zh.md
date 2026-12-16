# 保留每一个拖入的目录 mention

Status: implemented
Translation: current

[English](2026-09-09-folder-drop-review.md)

## 摘要

一次拖入多个文件夹可能覆盖先前的插入，因为每次插入都在 React 重新渲染之前读取了同一个受控
textarea 的值。输入框现在提交单一批次，一次性产出完整文本与已提交的区间。路径归一化与插入也
会保留 POSIX 与 Windows 盘符根路径。preload 为拖入文件提供专用的 path 桥接。

## 证据与决策

[PR #312](https://github.com/LodyAI/Lody/pull/312) 有三条审阅结论：

- 多文件夹：在既有 mention 之后连续同步插入两次即可复现，文本中只保留了第二个新文件夹。落地页
  与会话内的拖放处理器现在都只调用一次 `insertPathMentions`；共享原语接受一个批次，并针对逐次
  产出的文本/区间结果依次应用其 splice。它只更新一次受控文本与最终光标位置，并保留既有区间。
  逐文件夹 flush 或安排重渲染都没有必要。
- 文件系统根：复现了 `/` 被拒绝、`C:/` 变成盘符相对路径 `C:` 的问题。共享归一化器会保留根路径，
  插入逻辑复用它，而不是再次剥离斜杠。当归一化后的根路径已以斜杠结尾时，目录区间负载不再追加
  一个斜杠。
- 缺少桥接：审阅时以 `window.electron` 暴露的 toolkit `electronAPI` 已带有
  `webUtils.getPathForFile`。更正：[PR #2630](https://github.com/LodyAI/Lody/pull/2630) 之后从
  preload 移除了这个原始 API，导致桌面端所有拖入路径都静默变为 null。
  `apps/electron/src/preload/index.ts` 现在在 context isolation 的两个分支中只暴露
  `__LODY_WEB_UTILS__.getPathForFile`，并由 preload 测试断言，渲染进程不再依赖 toolkit 的
  `window.electron`。

产品意图仍是绝对路径的目录 mention，普通文件继续作为附件，浏览器/移动端不可用的路径继续忽略。
本次不引入任何云端或 IPC 能力变更。

## 验证

回归测试复现了最初的多文件夹与根路径失败。输入框的覆盖检查了全部插入文本/区间、既有区间、含空格
的路径、聚焦与最终光标位置，以及空批次。归一化覆盖 POSIX 与 Windows 根路径。原生拖放尚未人工
验证。

path 桥接由 `apps/electron/src/main/ipc/ipc-channel-list.test.mjs` 中的 preload 断言，以及
`packages/components/tests/session-attachment-preparation.test.ts` 中的拖入文件发送用例固定。
