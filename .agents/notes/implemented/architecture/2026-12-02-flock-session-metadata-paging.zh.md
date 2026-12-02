# 分段让步的 Flock 元数据启动扫描、128 桶会话缓存与单快照操作目标发现

Status: implemented
Translation: current
PR: https://github.com/LodyAI/Lody/pull/3680
Language: [English](2026-12-02-flock-session-metadata-paging.md)

## 摘要

大工作区此前在启动时以单次不让步扫描读取全部 `m` 与 `e` 行，在 `docMetaCacheReadyAtom` 就绪前由
`createWorkspaceRuntime` 后台同步触发第二次全表扫描，每次实时 `doc-metadata` 补丁都整表拷贝
`sessionMetaCacheAtom`，且会话操作目标发现通过 `repo.listDoc` 触发 N+1 次 Flock 扫描。在 10×
合成快照（85,520 个存在会话、257 万条 Flock 记录、58.39 MiB）下，启动连续阻塞事件循环 8.88 秒，
单条标题更新中位数耗时 199.2 ms，`readSessionOperationTargets` 耗时 12.1 秒。现在启动按复合键区间
分段让步扫描，通过 `waitForDocMetaCache` 共享同一轮启动扫描，将全部活跃与归档会话存入 128 个哈希桶
（`session-meta-cache.ts`），并从单次同步 Flock 快照直接解析操作目标树——在不改变侧栏分组布局、归档
即时搜索/排序/全选、Home 周统计及共享管理标题等任何用户可感知行为的前提下，将单条实时更新中位数降至
3.2 ms，操作目标发现降至 1.30 秒。

## 问题

- **启动不让步扫描与重复全表读取**：`docMetaSubscriptionAtom` 在不让步的循环中扫描全部 `e` 与 `m`
  行；`createWorkspaceRuntime` 的后台同步协调器在启动期看到 `readReadyDocMetaCache` 返回 `null`
  时会再次独立跑一遍全量 `listDocMetaEntries`。
- **Jotai 整表拷贝与全量投影重算**：每次 `doc-metadata` 事件都会复制整张 `Record<string, SessionMeta>`
  并重算全表派生订阅（`home-now`、`home-week` 与 `useSessionSharing`）。
- **`repo.listDoc` N+1 目标发现**：`readSessionOperationTargets` 调用 `repo.listDoc({ prefix:
  'session-' })`，对每个会话单独发起 `metaFlock.scan` 并将全部解码对象留在 `loro-repo` 的
  `LazyMetadataCache` 中。

## 决策

- **复合键分段让步启动与扫描共享**：`doc-meta-batch.ts` 中的 `listDocMetaEntries` 使用
  `MessageChannel` 加每 32 ms 定时器让步器（`createScanYielder`）分段扫描 `e` 表并按 128 个有序
  `docId` 分片扫描 `m` 表，在保持 `flock-wasm` 32 MiB 解码块缓存局部性的同时避免长时间阻塞事件循环。
  `waitForDocMetaCache` 让 `createWorkspaceRuntime` 直接复用正在进行的 `docMetaSubscriptionAtom`
  扫描，`listMachineIds` 改为仅按 `MACHINE_DOC_PREFIX` 前缀查询。
- **保留活跃与归档完整一致性的 128 桶会话缓存**：`session-meta-cache.ts` 将全部活跃与归档会话按哈希
  拆入 128 个桶并独立维护插入序。`updateSessionMetasAtom` 仅拷贝发生变更的桶；`createSessionListAtom`
  按桶缓存局部投影（`sessionListAtom`、`archivedSessionListAtom`、`allActiveSessionsAtom`、
  `home-now`、`home-week`）；`sessionReadRootsAtom` 仅提取决定会话只读共享继承的四个持久字段供
  `useSessionSharing` 订阅。
- **基于单次 Flock 快照的操作目标发现**：`readSessionOperationTargets` 直接在同一份同步 Flock 快照上
  扫描 `['e', 'session-'..'session.']` 及关系标量（`parentSessionId`、`openedBySessionId`、
  `isArchived`，兼容旧版双键 `['m', docId]` 记录与 `getEntry` 字段墓碑），仅完整物化命中的目标会话树；
  缺失 `getMeta` 时回退至 `repo.listDoc`。

## 排除的替代方案

- **就绪前的扁平侧栏抢跑预览（`sessionListPreview`）**：在 `docMetaCacheReadyAtom` 就绪前先渲染最多
  20 条扁平 `Updated` 列表，会导致默认 `workspace` 分组模式下缺少项目目录、置顶分组、运行状态标识与子
  Tab 折算时间，并在完整投影就绪瞬间发生明显的侧栏布局跳变。
- **客户端侧延迟物化归档根会话（`unhydratedArchivedRoomsAtom` + JS 50 条/页归档分页）**：将归档根会话
  移出 `sessionMetaCacheAtom` 会导致近 15 天内归档的会话从 `home-week` 周统计中丢失、`/archive`
  的即时同步搜索/排序/分组退化为异步扫描、归档批量全选与移动端「显示归档」仅覆盖已加载页，且共享管理与
  机器/项目设置界面读不到已归档会话标题。真正的 O(page) 冷启动侧栏与归档查询应待 `@loro-dev/flock-wasm`
  与 `loro-repo` 发布文件级 `ordered_target_index`（`loro-dev/flock#158`）后由底层索引统一提供。
- **在共享 Workspace Meta KV 行内写入派生排序索引**：Workspace Meta 会同步至工作区所有设备，以普通 KV
  写入排序投影会放大 Streams 写入与出口流量。

## 实测数据与验证边界

在 Apple M5 Pro（64 GiB 内存）上基于 10× 合成 Flock V2 快照（85,520 个存在会话、257 万条记录、
58.39 MiB）实测：

- **单条标题实时更新延迟（Node `v26.14.0`）**：通过 128 桶写时复制更新，P50 / P95 从
  `199.2 / 219.2 ms` 降至 **`3.2 / 4.3 ms`**。
- **启动期事件循环响应性**：`MessageChannel` + 32 ms 定时器混合让步消除长达 `8.88 s` 的连续主线程
  冻结，`waitForDocMetaCache` 消除了 `createWorkspaceRuntime` 的第二次全表重复扫描。
- **会话操作目标发现（`readSessionOperationTargets('restore')`）**：在 10× 快照下从 `repo.listDoc`
  的 `12,102.6 ms` 降至 **`1,299.8 ms`**。
- **当前边界**：为保持所有界面的零行为退化，归档会话仍物化在 `session-meta-cache.ts` 桶内；O(page)
  冷启动延迟与归档内存消除将在升级含原生 `ordered_target_index` 的 `@loro-dev/flock-wasm` 后落地。
