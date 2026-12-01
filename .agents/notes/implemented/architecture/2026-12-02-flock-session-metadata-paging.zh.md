# 延迟物化归档根会话并基于 Flock 按页读取侧栏与归档元数据

Status: implemented
Translation: current
PR: https://github.com/LodyAI/Lody/pull/3680
Language: [English](2026-12-02-flock-session-metadata-paging.md)

## 摘要

大工作区此前在启动时一次性解码 Workspace Meta Flock 的全部 `m` 与 `e` 行，每次实时更新都拷贝整张
`sessionMetaCacheAtom` 表，且会话操作目标发现通过 `repo.listDoc` 对全量会话逐条扫描。在 10× 合成快照
（85,520 个存在会话、257 万条 Flock 记录、58.39 MiB、78.11% 已归档）下，启动阻塞事件循环达 8.88 秒，
JS 堆峰值达 1,607.9 MiB，单条标题更新中位数耗时 199 ms。现在启动按复合键分段让步扫描，在完整投影就绪前
提前展示有界侧栏候选（热启动读本地明文候选，冷启动与 E2EE 直接从内存 Flock 标量提取），仅将活跃会话与归档
子 Tab 物化进 128 个哈希桶，而把归档根会话保留在互斥的 `roomId -> userId | null` 映射中以维持精确配额计数
与 50 条/页的归档按需分页。同一 10× 快照下，启动 JS 堆峰值降至 185.1 MiB，事件循环最大阻塞间隙降至
36.8 ms，单条更新中位数降至 3.2 ms，操作目标发现从 12.1 秒降至 1.30 秒，且不向共享 Workspace Meta 写入任何派生索引。

## 问题

- **启动全表物化**：`docMetaSubscriptionAtom` 在渲染任何侧栏条目之前先解码全部 85,520 个会话的完整元数据，
  其中 65,850 个归档根会话（含 `steerOperationLedger`、`diffStats` 等字段，约 172 万条 `m` 行）在首屏与日常使用中并不需要。
- **Jotai 整表拷贝与全量订阅**：每次 `doc-metadata` 事件都会复制整张 `Record<string, SessionMeta>` 并触发全表派生计算，
  `useSessionSharing` 与 `ChatLanding` 的标量统计也依赖全量归档列表。
- **`repo.listDoc` N+1 目标发现**：`readSessionOperationTargets` 调用 `repo.listDoc({ prefix: 'session-' })`，
  触发 85,520 次独立 `metaFlock.scan` 并将全部解码对象常驻保存在 `loro-repo` 的 `LazyMetadataCache` 中。

## 决策

- **分段让步的活跃子集启动与 128 桶缓存**：`scanActiveDocMetaBootstrap` 使用 `MessageChannel` 加每 32 ms
  定时器让步器扫描 `e` 表，按 `docId` 字典序调用 `flock.get` 读取标量以复用 `flock-wasm` 的 32 MiB 解码块缓存，
  仅将机器、Agent 配置、活跃会话及归档子 Tab 物化进 `session-meta-cache.ts` 的 128 个桶，归档根会话只记录在
  `unhydratedArchivedRoomsAtom`。
- **互斥精确计数、深链按需补齐与实时状态迁移**：`unhydratedArchivedRoomsAtom` 在整表替换、局部补丁与删除时与已物化桶保持严格互斥；
  `visibleSessionCountAtom` 汇总桶内条目、未物化归档房间与待发送占位会话，确保配额计数 100% 精确。直接订阅某个未物化归档会话的
  `sessionMetaAtomFamily` 时自动通过 `repo.getDocMeta` 单条补齐，并在完成前使 `sessionMetaCacheSettledAtomFamily`
  保持 `false`；本地恢复（`isArchived: false`）同步补齐并迁入活跃列表。
- **冷启动、热启动与 E2EE 侧栏预览（无额外按钮）**：明文工作区在 `lody:sidebar-session-index:v1:` 保存最多 200 个候选 ID；
  无本地缓存的新设备冷启动、本地模式与已验证 E2EE 工作区通过 `readColdSidebarSessionCandidates` 复用启动第一阶段的内存标量扫描
  （含子 Tab 活动时间折算），绝不将 E2EE 会话 ID 写入 `localStorage`。预览通过 `repo.getDocMeta` 回表校验可见性，最多渲染 20 条，
  不增加额外的「显示更多」按钮，完整活跃投影就绪后切回原有侧栏分组截断逻辑。
- **回表验证计数的归档分页与标量落地页统计**：`ArchiveView` 改用 `usePagedArchivedSessions`（每页 50 条）与
  `archive-session-index.ts`（明文使用 `lody:archive-session-index:v1:`，E2EE 仅用内存 `WeakMap`），按页回表并过滤权限后计入页大小
  （`validate-then-count`），标题/项目标量仅在按标题排序、按项目分组或搜索时按需读取。`ChatLanding` 改用标量
  `useArchivedSessionSummaryCounts`，仅在移动端开启显示归档开关时才触发分页加载。
- **基于单次 Flock 快照的操作目标发现**：`readSessionOperationTargets` 直接在同一份 Flock 快照上扫描 `['e', 'session-'..'session.']`
  及关系标量（兼容旧版双键整对象 `['m', docId]` 与 `getEntry` 字段墓碑），仅物化命中的目标会话树；缺失 `getMeta` 时回退至 `repo.listDoc`。

## 排除的替代方案

- **在共享 Workspace Meta Flock 内维护派生二级索引或紧凑启动投影**：Workspace Meta 会同步到工作区所有设备，写入活动排序投影会放大
  Streams 写入与出口流量；且 `@loro-dev/flock-wasm@0.5.0` 与 `loro-repo@0.29.2` 尚未开放 JS 侧 `createIndex`/`query`
  与增量导出/压缩期间的二级索引自动维护。
- **按最近活动时间倒序随机扫描活跃会话元数据**：在 58.39 MiB 的 V2 文件上按随机 `docId` 顺序调用 `scanValues` 会反复击穿 32 MiB
  Wasm 块缓存（耗时约 9.0 秒，按 `docId` 字典序仅约 2.9 秒）。
- **将 E2EE 会话候选写入 `localStorage`**：违反加密工作区不在浏览器明文存储落盘会话标识的边界，故予以排除。

## 实测数据与验证边界

在 Apple M5 Pro（64 GiB 内存）上使用合成 V2 快照（`1×` = 8,552 会话 / 5.71 MiB，`5×` = 42,760 / 28.88 MiB，`10×` = 85,520 / 58.39 MiB）实测：

- **Node `v26.14.0` 同口径前后对照（`10×`，已打开 Flock 至投影就绪）**：就绪耗时 `8,878.5 ms → 6,474.1 ms`；Flock 扫描总耗时
  `8,150.4 ms → 3,644.4 ms`；事件循环最长阻塞 `8,878.5 ms → 36.8 ms`；启动峰值 JS 堆 `1,607.9 MiB → 185.1 MiB`；
  实时单条更新 P50/P95 `199.2/219.2 ms → 3.2/4.3 ms`；活跃根会话顺序摘要（`f36ddd18404c1f9c`）与精确配额计数（`85,520`）完全一致。
- **Electron `44.9.3`（Chromium 152 / V8 15.2 + IndexedDB + Wasm，`1× / 5× / 10×`）**：冷启动首屏 20 条（含打开 Repo）
  `328.1 / 1,807.9 / 4,892.9 ms`；热启动首屏（打开 Repo 后）`11.3 / 17.6 / 16.5 ms`；归档冷打开第 1 页 `331.1 / 2,423.7 / 5,393.2 ms`、
  冷翻第 2 页 `54.4 / 77.0 / 95.0 ms`、热打开第 1 页 `40.9 / 56.0 / 70.3 ms`；就绪 JS 堆 `150.3 / 193.9 / 241.1 MiB`；
  Wasm 线性内存 `35.6 / 76.4 / 112.3 MiB`。
- **iOS `26.5` Simulator（`iPhone 17 Pro` WKWebView / JSC + IndexedDB + Wasm，`1× / 5× / 10×`）**：冷启动首屏 20 条（含打开 Repo）
  `446 / 2,112 / 5,637 ms`；热启动（打开 Repo 后）`25 / 24 / 27 ms`；归档冷第 1 页 `361 / 2,893 / 7,975 ms`、第 2 页
  `49 / 69 / 112 ms`；Wasm 线性内存 `35.4 / 76.4 / 112.3 MiB`，全程无 WebContent 退出。模拟器使用宿主机 CPU 与虚拟内存，
  不等同于物理 iPhone 的 Jetsam 内存上限；10× 新设备首次冷打开仍受一次 `e` 表加活跃标量扫描（Repo 打开后约 3.2–3.6 秒）约束，
  待后续 `flock-wasm` 暴露文件内 `ordered_target_index` 查询 API 后可进一步压缩。
