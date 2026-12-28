# 自动化策略严格绑定单个会话，包括子标签页

Status: implemented
Translation: current

[English](2026-12-05-automation-policies-per-tab-scope.md)

## 摘要

会话自动化设置（配额恢复、空闲压缩、合并后归档、自动交付）按会话存储，但执行时的
作用域前后不一致。在子标签页里开启对 PR 驱动的策略完全无效——PR 事件的 scope 只写
属主会话；而压缩和自动化归档要等整个 `archive-tree` 空闲，兄弟或父会话的活动会阻塞
标签页自己的独立工作。现在设置严格绑定配置它的会话：PR 事实按成员会话逐份发布，读取
方通过属主 meta 解析关联，归档和压缩只等待包含关系内的会话。

## 问题

1. **PR 驱动的策略在子标签页上从不触发。** PR 轮询器把子标签页折叠进属主条目，
   `observePullRequests` 把每个 checkpoint 和事件的 scope 都写成属主的 `meta.id`。
   `internalPolicy` 要求 `event.scope.sessionId === rule.scope.sessionId`，所以在子
   标签页开启的合并后归档和自动交付永远看不到事件。
2. **整树 settle 串扰了独立会话。** `session.group.settled`（自动交付除外）和
   `authority.archive` 扫描 `archive-tree`，它会沿 `openedBySessionId` 展开。一个仅
   被树打开的忙碌会话会阻塞合并后归档；忙碌的根会话或兄弟标签页会阻塞子标签页自己的
   压缩和归档——尽管归档动作实际只提交包含关系的目标（`collectSessionArchiveTargets`）。
3. **属主持有的关联在根以下不可见。** PR 关联、生命周期和
   `workspaceDirty`/`workspaceUnpushed` 都写在属主 meta 上
   （`turn-post-processing-service.ts`）；子标签页开启自动交付时找不到候选 PR，
   `github.pr.is_merged` 读取的子会话 meta 上也没有关联。

## 决定

- **严格的单会话绑定是策略契约。** 规则的 scope 和授权从不扩展到祖先或兄弟；在子标
  签页里开启就意味着只作用于那个标签页。恢复和压缩本来就已经按会话正确，因为它们的
  事件就是按会话产生的事实。
- **PR 事实是组级事实，按成员逐份发布。** 轮询器把属主及其包含的标签页传给
  `recordObservations`；`observePullRequests` 为每个成员会话写一份 checkpoint 和事
  件。复制是确定性的（`automationIdentity` id），checkpoint 的新鲜度规则对重复发布
  去重。需要关联或工作区发布状态的读取方（`advanceDelivery`、`observeCurrentPr`、
  `configureSessionPolicies` 的当前合并准入）在会话自身没有关联时通过属主 meta 解
  析，与 `resolveWorkspaceSessionContext` 的属主回退一致。
- **包含关系决定归档屏障。** `session.group.settled` 一律按
  `contained` 评估（目标会话加它自己的标签页），`authority.archive` 扫描的正是它要
  修改的那组会话：settle 扫描、重写屏障和归档目标是同一组。仅被树打开的会话是有自己
  生命周期的独立工作，从不阻塞也不加入邻居的自动化。
- **归档提交后再标记完成。** 开启者离开 Focus 后，空闲后代会重新显示为顶层行。
  [#5455](https://github.com/LodyAI/Lody/issues/5455) 在归档后用可逆的状态变更收起这些行。
  忙碌、有开放 PR 或稍后提醒的可见父行保护整条分支。只用本机信息，漏掉的行会留在
  Focus，归档无需等待。
- **交付需求折叠进属主轮询。** `deliveryObservationOwners` 返回原始的规则会话 id；
  轮询器在构造目标时把成员需求折叠进属主条目，因为轮询按属主枚举。

## 备选方案

- **把 PR 关联复制到子标签页 meta。** 否决：属主仍是关联和生命周期的唯一写者；复制
  会产生两份可写副本，二者之间没有任何所有者来调和。按成员发布事件保持了单一事实写
  者，只在读取侧复制 scope。
- **合并后归档保留整树 settle。** 否决：完成整组 PR 的标签页会等待它无法影响的无关
  已打开会话；而归档超出包含范围的任何内容都与归档操作本身的目标契约矛盾（自动化无
  法向用户征求选择）。

## 验证

- `session-authority.test.ts`：子标签页在合并后只归档它自己（根会话和兄弟不受影响），
  忙碌的根会话/已打开会话从不阻塞标签页的 settle 或归档；属主事实驱动在标签页上开启
  的自动交付，续作排入该标签页。
- `pr-poll-scheduler.test.ts`：观测以属主在前、成员在后的顺序发布；只有子标签页开启
  交付时，属主被提升到高速轮询通道。
- `automations`、`workspace` 和轮询器全部既有套件不修改通过；已有的「opened remote
  Session」自动交付测试本就编码了包含语义。
