# 对话内容搜索

Status: approved (2027-01-01 — owner 在 Lody Next 协调会话中批准；在 2026-12-05 已批准的[修订 `53ce15be1`](https://github.com/LodyAI/Lody/blob/53ce15be1af4f22b315d268b61ed8b6cc1d4e426/specs/conversation-search.zh.md) 基础上，扩展至普通云端、本地与加密工作区的 Roost 会话)
Translation: current

[English](conversation-search.md)

用户记得之前某次对话里说过的话，比如一个决定、一条报错或一句原话，但不记得在哪个会话里。
对话内容搜索在当前工作区的会话里找到它，并打开会话定位到那条消息。没有它时，侧边栏和命令面板只匹配
标题和元数据，会话内搜索一次只覆盖一个会话。

下面的产品决定由 owner 于 2026-12-05 在原生引擎接入的协调会话里确定。旧格式 `loro_doc` 会话的
引擎侧设计是 loro-repo 的
[`rust/docs/text-index.md`](https://github.com/loro-dev/loro-repo/pull/378)，capability 为
`text_index`。经 owner 于 2027-01-01 在 Lody Next 协调会话中批准，本 Spec 为普通云端、本地
与加密工作区的 Roost 会话新增 `lody-client` 本机可重建的 SQLite FTS5 索引，由已同步到本机的
Roost 历史增量喂入。

## 行为

**搜什么。** 用户消息、AI 回复正文和计划。思考过程和工具调用（标题、输入、输出）不搜（C1）。
owner 的理由是："带工具就太复杂了，经常不是想搜的东西。"会话标题沿用现有的内存搜索，
命令面板把标题匹配和内容匹配合并展示。

**范围。** 只搜当前工作区（A1），而且只有文档或 Roost 历史已在本机的会话才能被搜到；建索引
不会为了补齐覆盖率去下载全部远端 Roost 历史。搜索界面会显示还有多少个会话没有同步到本机。旧格式
`loro_doc` 与 Roost 的结果合并显示在同一个列表里。对于加密工作区，只在工作区已解锁且当前成员
有读权限时建索引和查询，并经由现有的验签与解密读取路径喂入，验证失败的内容不得进入索引。
加密工作区仅处于锁定状态（未登出）时，搜索拒绝返回结果但保留本机索引文件，与现有旧格式
`text_index` 的行为一致。

**结果。** 按会话分组（B1）。每组显示标题、最近一次命中的时间、命中数和最新的两条片段。
每条片段标明来自用户、AI 还是计划，命中处高亮。点击片段后打开该会话并定位到那条消息：
加载它前后约 30 条消息，并短暂高亮这条消息。搜索面板保持打开，用户可以跳到上一条或下一条命中，
包括跳进下一个会话。

**排序。** 默认按时间（O1）：会话按最近一次命中的时间排，会话内的命中也按时间排。另有
"最相关"切换，按文本相关度排序并对新内容加权；用户消息的权重高于计划，计划高于 AI 回复。

**匹配。** 只要文本包含查询内容就算命中，比较前会做 Unicode 规范化、大小写折叠和繁转简。
单个汉字、词的一部分和标识符（`whenVisible`、`room_expiry`）都能搜到。输入有去抖，新的查询会取消
上一个。

**覆盖范围。** 索引在后台建立，最新的会话优先。界面始终显示索引进度（"已索引 812 / 1000 个会话，
11 月 3 日之后的已全部覆盖"），也会提示还有新内容正在索引。新消息几秒内就能被搜到。

**可用范围。** 这个功能只在运行原生引擎的地方提供（桌面端和 daemon，受原生引擎开关控制），
Web 和手机 webview 上没有。设置里可以关闭；关闭时删除本机索引。

## 保证

**访问权限。** 搜索只能返回用户按 [会话访问规则](session-access.zh.md) 有权读取的会话。
主进程先 admit 工作区，再把可读会话作为允许名单传给引擎，并在回复前逐条复核。失去权限前已经发出
的请求，其回复会被丢弃。渲染端只能提交查询词和已 admit 的工作区，不能指定文档；结果里只有会话和
消息的标识，没有引擎的房间 id。

**设备上的明文（对原生引擎 Spec §6 的补充）。** 本 Spec 在
[原生引擎 Spec §6](native-engine-cloud-e2ee.zh.md#6-明文只在本地新增的泄露面) 之外新增一个本地泄露面：

- 设备会按工作区在引擎数据库旁边保存被搜索文本的明文索引（旧格式 `loro_doc` 走 `text_index`
  文件，Roost 会话走 `native-repo/v1/roost-search/` 下的可重建 SQLite FTS5 文件）。两者均不单独
  加密，本机保护强度与现有旧格式 `text_index` 及引擎本地 SQLite 快照（`schema_version = 1`）相同。
- 不改任何线上或云端数据格式：索引仅存在于本机，不上传、不同步，也不进入 Streams 流量。
- 查询词和片段不进日志、诊断和崩溃报告；诊断里只有计数。

**删除。**
- 会话被删除或过期时，删除它的索引。
- 以下情况删除整个索引文件：成员被移除、设备被撤销、离开或删除工作区、登出、用户关闭搜索。
- 每次删除都持久化记录，崩溃后接着做。
- 删除时把被删内容在文件里清零（FTS5 `secure-delete` 加 SQLite `secure_delete`，再做一次截断 WAL 的
  checkpoint）。owner 决定索引文件和引擎数据库都开启 SQLite `secure_delete`。

**系统备份。** 按[原生引擎 Spec §6](native-engine-cloud-e2ee.zh.md#6-明文只在本地新增的泄露面)
中 owner 于 2026-12-06 的决定，本地存储与搜索索引（包括加密工作区）均保留在操作系统备份（如
Time Machine）中，不做排除。

## 未决问题

- 标题的拼音匹配暂缓；做的话应放在内存中的标题搜索里，而不是内容索引。
- 时间衰减、字段权重以及跨格式相关度分值（旧格式 `text_index` 与 Roost SQLite FTS5）是否需要
  在实际使用后调整。

## 依据

- 预期行为：owner 2026-12-05 的决定（A1、B1、C1、O1，以及索引文件和引擎数据库都开启 SQLite
  `secure_delete`），在原生引擎协调会话中转达；以及 owner 2027-01-01 在 Lody Next 协调会话中的
  批准（"批准，给新格式会话建本机搜索索引，加密工作区也可以建"）。
- 引擎设计和实测：loro-repo [#378](https://github.com/loro-dev/loro-repo/pull/378)
  （`rust/docs/text-index.md`，路线图 M4.11）。实测由作者在本机完成，没有经过独立复跑。
- 实现：`packages/shared/src/node/native-conversation-search.ts`、
  `packages/components/src/lib/conversation-search-native.ts`、
  `packages/components/src/components/commands/command-palette.tsx`、
  `apps/cli-rs/crates/lody-client/src/desktop_workspace/search.rs`，以及本草稿新增的 Roost
  SQLite 索引 `apps/cli-rs/crates/lody-client/src/desktop_workspace/roost_search_index.rs`。
  会话内搜索：`packages/components/src/hooks/use-incremental-search-blocks.ts`。读权限：
  `apps/electron/src/main/services/native-session-read.ts` 与
  `apps/cli-rs/crates/lody-client/src/desktop_workspace/access.rs`。
