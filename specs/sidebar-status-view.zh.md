# 侧栏状态视图

Status: draft
Translation: current

[English](sidebar-status-view.md)

## 场景

当用户同时并行推进多个 Agent 对话时，按时间排序或按实时执行状态分桶（需要你 / 运行中 / 刚完成 / PR / 空闲）会导致侧栏条目频繁跳动，破坏空间记忆。用户需要稳定的手动顺序来管理当下工作，并清晰区分“进行中”与“稍后 / 已完成”的边界。

## 行为

### 侧栏「状态」视图

- 侧栏视图选项“按状态”统一更名为 **状态**（`Status`）。
- 顶部 **Pinned** 区保持独立，继续享受特殊待遇；Pinned 分组不混入下方的状态区。
- Pinned 区下方，状态视图将未归档、未固定的对话分为三层：
  1. **进行中（Focus）**：默认展开。按 `SessionMeta.orderKey`（与 Pinned 共用的 fractional index）手动固定排序，支持指针拖拽重排（复用 Pinned 的拖拽交互与落位动画）。新建的顶层对话会写入一个低于所有现有键的 `orderKey`，使其出现在「进行中」顶部；子对话（或子 Tab）创建时不写键，永远不会改变父对话行的位置。自己和父对话都没有 `orderKey` 的对话排在有键对话之后并按 `session.id` 稳定升序排列，普通新回复不会导致跳位。不做键盘移动。
  2. **稍后（Later）**：默认折叠（显示条目数）。包含 `snoozedUntil > now` 的对话。展开后按 `snoozedUntil` 升序排列（最快唤醒的在前）。每行展示紧凑的倒计时提示（倒计时图标 + `3d`、`2h`、`45m`、`<1m`）。一旦 `now >= snoozedUntil`（统一采用服务端同步时钟），唤醒完全由 `snoozedUntil` 纯导出、不产生后台 CRDT 写入：对话静默回到「进行中」（按自身 `orderKey` 排列，不浮到顶部）及其他组织方式里按真实 `lastMessageAt` 所在的位置，**不标未读**、**不修改真实活动时间**，仅在行尾显示一个低调的琥珀色小闹钟图标（无左侧边框，若同时出现更高优先级的运行中、等审批、失败或真未读状态则让位，且优先于 7 天空闲月亮）；桌面端悬停信息卡片会说明「延后已到期」及相对到期时间（右上角仍保留真实最后消息时间）。该闹钟标记会在打开对话（`lastReadAt >= snoozedUntil`）、手动拖拽/移回进行中/重新延后/标记为已完成时立即消失，否则在到期 24 小时后自动淡出。真实 `lastMessageAt` 与用户手动拖拽的 `orderKey` 不会被他端覆盖。
  3. **已完成（Settled）**：默认折叠（显示条目数）。只包含被明确标记为已完成（存在 `settledAt` 且之后无新消息）的对话；单纯时间流逝不会让对话进入已完成。展开后按 `settledAt` 降序排列（最近标记的在前）。收到更新消息（`lastMessageAt > settledAt`）时自动回到「进行中」。
- **空闲标记**：「进行中」或置顶的对话若已 7 天无动态（从活动时间、已到期的稍后时间与 `focusRestoredAt` 中最晚者算起）、不在运行、也不在等待审批，会显示一个低调的空闲标记（「空闲」「已 7 天无动态」）。它只用于显示：不改变分区、不写入任何数据，任何状态标记（等待授权、运行中、失败、未读）都会取代它。所有组织方式都显示它。

### 子对话

父对话和它下面的对话是同一件事，所以只由父对话决定它们列在哪里。位置在计算列表时推导，不写在子对话上；旧版本存在子对话上的稍后、置顶和分组值不再决定它的位置。

- 子对话始终缩进显示在父对话下面（最多一层缩进），父对话在哪里它就在哪里：进行中、稍后、置顶或自定义分组。
- **任意一方已完成时例外。** 子对话已完成时进入已完成区，父对话留在原处。桌面侧栏在已完成区里用一行变淡的父对话占位行把它们归在一起；占位行不是这个分组里的对话：不计数、不会被归档、键盘导航会跳过，悬停时显示真实对话的信息卡，并注明它还没有完成，点击打开真实的对话。手机只把同一父对话的子对话排在一起，不显示占位行。父对话已完成而子对话没完成时，子对话是「进行中」里的普通一行；在有自己的顺序之前，排在父对话原来的位置。
- **「稍后」不会藏住审批请求。** 父对话在稍后、子对话在等待审批时，这一行单独出现在「进行中」，处理完再回去。
- 由父对话决定位置的子对话只提供「标记为已完成」，不提供稍后、置顶、分组和排序。**脱离为独立对话** 之后才有自己的位置。已完成的子对话提供「移回进行中」，回到父对话下面。
- 所有界面和写入规划使用同一条父子规则：显式 `parentConversationId`；为 `null` 时是独立对话；未设置时沿用 `openedBySessionId`，只有在本地不认识该打开者时才用记录的 `openedByRootSessionId` 代替。Tab 代表拥有它的对话；已归档的祖先会被跳过，改用它自己的父对话。父对话不在列表里时，子对话按自己的状态放置。
- 根对话菜单提供「设为子对话 / 更改父对话…」与「脱离为独立对话」。折叠的父对话行，右侧状态标记聚合被隐藏子对话的最高优先级状态（等待授权 > 运行中 > 失败 > 未读），数量放在悬停提示与无障碍标签中。

### 每种组织方式都有「稍后」与「已完成」区

- 桌面侧栏的「工作区」与「最近更新」组织方式，以及手机的每种分组（按时间、按项目、项目自己的列表）里，已延后的对话离开原分组，统一出现在列表末尾、**已完成**区紧前面的一个 **稍后** 区（仅在非空时显示，默认折叠并显示条目数，按到期时间从早到晚排列，仅由自己决定位置的根行显示倒计时图标与剩余时间）；被明确标记为已完成的对话离开原分组，统一出现在最后的 **已完成** 区。整个列表各自只有这一个区，不按分组拆分；默认折叠并显示条目数，最近标记的在前。除单个项目列表外，每行标明所属项目或工作区。
- 这些行提供与状态视图「稍后」与「已完成」相同的操作：**移回进行中**、稍后、标记为已完成（稍后区）、置顶，以及 hover 或滑动槽位里的归档（仅已完成区提供归档快捷按钮）。
- 即使计数为零，也保留已完成标题。稍后或标记完成时退出之前的分组。
- 只是安静了一段时间的对话留在原分组里，并显示空闲标记。

### 入口与交互

- 侧栏右键菜单与对话页顶部「…」菜单（对有写权限且未归档的会话）均提供：
  - **稍后（Later）** 子菜单：快捷预设（1 小时后、3 小时后、明天上午 9:00、下周一 9:00、自定义时间）；已延后时提供 **移回进行中（Move to Focus）**。
  - **标记为已完成（Settle）**（尚未完成时）或 **移回进行中（Move to Focus）**（处于已完成时）。
- 所有列表视图中，桌面悬停和手机侧滑对可管理的未完成对话提供「标记为已完成」，包括默认置顶和自定义分组。只有已完成区的快捷操作为「归档」，菜单中保留归档入口。
- 标记为已完成时，若下面显示着子对话，会询问是否一并完成，因为每条对话各自完成。「稍后」和「移回进行中」只在有已完成的子对话时询问；其它子对话直接跟随，不询问也不写入。包含的 Tab 跟随其拥有者，不会被单独写入。拖入「进行中」只恢复被拖动的那一行和跟随它的子对话。
- 向「稍后」或「已完成」的对话发送消息时，自动清除 `snoozedUntil` / `settledAt` 并回到「进行中」。
- 在「进行中」拖拽重排时，不会改写未被拖动的已到期稍后条目；把「稍后」「已完成」或置顶区（会取消 pin）的行拖入「进行中」时，它被恢复并落在松手位置的 `orderKey` 处；「移回进行中」则原地恢复。拖动某条刚唤醒的行、执行「移回进行中」、打开对话、在其中发送消息或标记为已完成，都会清除它的 `snoozedUntil`（或推进 `lastReadAt`）并记录 `focusRestoredAt`，从而立即收起小闹钟标记并重新计算 7 天空闲时间。

### 手机端

手机 WebView 布局和原生 iOS、Android 客户端显示与桌面侧栏相同的 Pinned 区和相同的三个状态区，顺序也相同。三者都已实现；设计、限制和验证情况见[手机端笔记](../.agents/notes/implemented/architecture/2026-11-21-status-view-on-phones.zh.md)。

- 所有界面都用同一份共享实现来推导列表和规划写入。原生客户端只显示共享 runtime 算好的布局，自己不对这些列表做排序或分类。
- 长按弹出完整操作菜单，按住不放并移动就变成拖拽：在「进行中」排序，或把「稍后」「已完成」的行拖进「进行中」。每一种拖拽结果都有对应的菜单项和无障碍操作。
- 左滑时，「进行中」和「稍后」的行提供「标记为已完成」和「稍后」，「已完成」的行在手机 WebView、原生 iOS 和 Android 上均提供「归档」和「进行中」（「归档」不触发全滑）。「稍后」打开底部面板，包含预设和自定义日期时间。标记为已完成和稍后之后给出带「撤销」的提示；撤销是手机端的交互，桌面侧栏没有。对话页的「…」面板提供同样的状态操作。
- 全端（桌面、手机 WebView、iOS、Android）的置顶区（默认与自定义分组）、活跃时间分组和项目分组默认只展示前 5 个顶层对话，超出部分通过渐进式的「展开更多 / 收起」查看；桌面「最近更新」扁平列表和各端「已完成」分组默认展示前 20 个顶层对话；「进行中」「稍后」与搜索结果不截断。
- 手机三端每个活跃非搜索分组标题都有「…」操作菜单，包含按整个分组（含折叠/未展开条目）执行的「全部已读」、项目/对话分组的「新建对话」、「已完成」分组按 >30 天 / >7 天 / 全部批量归档及项目分组归档（执行前弹确认框），以及置顶分组管理。
- 父对话尚未完成时，已完成区里的子对话在全端（桌面、手机 WebView、iOS、Android）都会归到同一个变灰的父对话占位行下；占位行仅用于分组和点击跳转到真实父对话，不计入分组数量，也不参与批量归档、全部已读、滑动、菜单或拖拽。
- 手机 WebView 与桌面侧栏一致：菜单对任何置顶行提供「标记为已完成」（会取消置顶，撤销会恢复置顶）；左滑在所有未完成分组提供「标记为已完成」；菜单对根对话提供 **设为子对话 / 更改父对话…** 与 **脱离为独立对话**；折叠的父对话行聚合被隐藏子对话的状态（等待授权 > 运行中 > 失败 > 未读），数量放在悬停提示与无障碍标签中；嵌套的子对话行不能从父对话下拖走。在状态分组之外，除「已完成」区的行以外，其它行仍只有滑动操作。
- 原生客户端原有的状态分组（需要你、运行中、刚完成、PR、空闲）由这三个区取代。
- 原生客户端没有实时的会话在线状态，按已同步的状态判断对话是否在运行或等待审批。因此已稍后或已完成的对话正在等待审批时可能短暂落在不同的区，安静但正在运行的对话也可能短暂显示空闲标记。
- 原生端使用相同的分组及操作测试数据。

## 数据归属与排序

- 将尚未上线的 `SessionMeta.pinOrderKey` 重命名为 `SessionMeta.orderKey`（使用 `@loro-dev/fractional-index` 规范大写十六进制键）。Pinned 与进行中共用 `orderKey`；取消固定时清除 `pinSectionId`，但保留 `orderKey`。
- 在 Meta Flock 的 `SessionMeta` 上新增三个可选字段（在工作区成员间共享；修改共享状态与进行中顺序均需要编辑权；按用户私有的状态排序不在本期范围内）：
  - `snoozedUntil?: number`（毫秒时间戳）
  - `settledAt?: number`（毫秒时间戳；写入 `max(serverNow, lastMessageAt)` 避免时钟偏差）
  - `focusRestoredAt?: number`（毫秒时间戳；放置或恢复到「进行中」的时间，空闲标记的 7 天也从它重新算起）
  - `unreadMessageAt?: number | null`（毫秒时间戳；独立于 `lastMessageAt` 驱动人类未读点，`null` 表示仅 Agent 消费的静默状态，`undefined` 沿用 `lastMessageAt`）
  - `parentConversationId?: SessionId | null`（可变逻辑父对话；`null` 脱离为独立对话，`undefined` 沿用 `openedBySessionId`）
- 正在等待人类权限审批的对话无论是否处于暂缓或已完成，都会强制归入 **进行中（Focus）**。
- 空闲标记与稍后到期唤醒均由服务端同步时钟与元数据时间戳纯计算得出（derived state），避免后台 CRDT 写风暴与多端互相覆盖。
- 不新增 room，不新增文档类型。

## 兼容性

- 所有新增字段均为 `SessionMeta` 可选字段，旧客户端忽略后仍正常展示对话。
- `pinOrderKey` 尚未上线，重命名为 `orderKey` 无需数据迁移。

## 不在范围内

- 进行中列表的键盘排序移动。
- MCP 成员目录/Owner 指定工具（留待独立改动）。
- 侧栏拖拽挂载/脱离父节点（本期通过菜单与搜索选择器调整）。
- 个人私有的排序布局与基于 LoroDoc 的 Today 大纲编辑器（留待后续实验特性阶段）。
- 原生 iOS / Android 客户端上的加密工作区。手机 WebView 支持。
- 原生客户端上的实时会话在线状态。

## 证据

实现：

- 共享 schema、排序与未读汇总：`packages/shared/src/schema.ts`、`packages/shared/src/pinned-sections.ts`、`packages/shared/src/live-activity-summary.ts`
- 状态布局、写入规划、倒计时与测试样例：`packages/shared/src/status-view/`
- 已读回执：`packages/components/src/lib/session-read-receipt.ts`
- 父对话规则：`packages/shared/src/status-view/opened-by-tree.ts` 的 `resolveStatusViewParentRowId`，由 `packages/components/src/lib/session-opened-by-tree.ts` 使用
- 侧栏渲染、拖拽、菜单与写入：`packages/components/src/components/sidebar-updated-session-list.tsx`、`packages/components/src/components/sidebar-navigation-model.ts`、`packages/components/src/components/sidebar-row-shared.tsx`（空闲标记）、`packages/components/src/lib/sidebar-status-group.ts`、`packages/components/src/components/loro-sidebar.tsx`、`packages/components/src/components/loro-app-sidebar.tsx`、`packages/components/src/components/sessions/session-chat-interface.tsx`、`packages/components/src/hooks/use-session-actions.ts`、`packages/components/src/atoms/doc-meta.ts`、`packages/components/src/atoms/sidebar-state.ts`
- Storybook：`packages/components/src/stories/SidebarStatusView.stories.tsx`
- 手机：`packages/components/src/components/mobile/`（WebView）；原生共享 runtime 和列表在
  `apps/mobile/ios`、`apps/mobile/android` 子模块里。

已执行的验证：测试样例（16 个布局用例、49 个命令用例）在 `packages/shared/tests/status-view.test.ts`
和 `packages/components` 的桌面与手机适配层里运行（此前的 38 个命令用例也在已固定的 iOS 和 Android
runtime 测试里运行）；Storybook
端到端测试 `packages/components/tests/e2e/sidebar-status-focus-drop.spec.ts`（7 个用例；在已预热的 Storybook 上 6 个通过，悬停尾部区域的用例在基准提交上同样不稳定）；手机
WebView 在 iOS 模拟器和 Android 模拟器上的 Storybook，以及在 Chromium 里用真实触摸输入操作；原生列表
用离线测试数据，在 iOS 26.5 和 27.0 模拟器以及 Pixel 8 / Android 16 模拟器上验证。没有验证：真机、
iOS 16.4–17.3 运行环境、原生客户端登录后的云端工作区、Android 对 staging 的 `/api/time` 读取、桌面应用
写入真实副本、真实的加密 Guest 会话和托管网关接受加密写入、设备上的 VoiceOver、Capacitor 打包后的 App。
只认明确标记的「已完成」、空闲标记、每种组织方式里的「已完成」区以及手机端对齐的操作，只用单元测试和 Storybook
验证过，没有在模拟器或桌面应用里验证。已知缺口：在 iOS 和 Android 上，队友本地项目里的对话不提供状态操作，因为原生 runtime 读不到项目是否
共享；桌面在项目共享时提供。详见[手机端笔记](../.agents/notes/implemented/architecture/2026-11-21-status-view-on-phones.zh.md#验证)。
