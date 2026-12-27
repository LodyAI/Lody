# 后端指南

[English](backend-guide.md) · [导读](../README.zh.md) · [服务](services.zh.md)

你需要三种远端能力，任何技术栈都可以（HTTP、Convex、Durable Objects、Postgres 服务等）。库从不把密钥或权限托付给这些服务器：它们返回的一切都由客户端重新验证。以下规则的作用，是让服务器无法被用于刷量、重放或隐藏投递状态，并让诚实的服务器行为一致。

| 能力     | 客户端端口                      | 服务器需要账本视图吗？ | 合同辅助               |
| -------- | ------------------------------- | ---------------------- | ---------------------- |
| 账本日志 | `LedgerLog`、`LedgerFeedSource` | 不需要（与内容无关）   | —                      |
| 密钥邮箱 | `KeyMailbox`                    | **需要**，用于检查资格 | `@lody/e2ee-core/host` |
| 纪元暂存 | `EpochStagingStore`             | 不需要                 | `@lody/e2ee-core/host` |

`@lody/e2ee-core/host` 与平台无关（不依赖 Node API），可在后端内运行。邮箱规则的完整可运行参考实现是 `@lody/e2ee-core/adapters/node-sqlite` 中的 `makeSqliteKeyMailbox`（`src/adapters/node-sqlite/reference-mailbox-host.ts`）。

**认证。** 每个邮箱和暂存请求都由已认证的设备发起。服务器从会话，或设备入账时绑定的设备访问凭证中得出*主体*（设备的 deviceId），从不从请求体中读取。

**签名在哪里验证。** 检查分两层。必需层是每个宿主都必须执行的检查；可选层在此基础上，用 `@lody/e2ee-core/host` 的辅助函数在服务端验证签名。Lody 云端只实现必需层：接受账本记录时验证签名，对信箱和暂存请求只做下面列出的结构检查。接收端总会自己验证签名和密钥承诺，所以省略可选层时，一台设备最多只能在自己的槽位和自己发出的信封上作恶，并且受每个发送者的数量上限约束。

## 1. 账本日志

每个工作区一个只追加的不透明记录序列，服务器无需理解格式。

- **读取**：从创世开始按顺序返回记录，并给出可续读的 offset；可以分页。
- **条件追加**：仅当当前末尾等于期望位置（offset 或记录数）时追加一条记录，绝不无条件追加。完全相同的重复记录必须幂等或被拒绝，不能存两次。
- **持久性**：已确认的追加必须在重启后仍然存在。

Loro / Durable Streams 直接提供这些能力：`@lody/e2ee-core/adapters/loro-streams` 中的适配器使用带 offset CAS 的控制流和 u32be 分帧记录。

应用层账本宿主按以下顺序处理一次追加。(1) 用 `parseLedgerAppend` 解析请求体：`u32be` 长度加确切记录；仅准入记录（tag 1、4 或 14）随后再带 `u32be` 长度加确切持有证据（不超过 16 KiB）。(2) 按已验证历史验证签名、权限与父节点，并运行 `verifyAppendEvidence`：证据摘要必须等于记录的 `possessionDigest`，其签名必须覆盖记录自身的字段；其它记录不得携带证据。(3) 在同一个事务里持久保存确切证据（保留到工作区生命周期结束），并为 tag 4、5、12 预留自助字节配额（`selfServiceChargeBytes`、`selfServiceRetryAt`；默认每个成员身份每滚动小时 96 KiB、每 24 小时 256 KiB）；预留被拒时不保存证据，并在任何 CAS 之前返回 `self-service-rate-limited` 与绝对毫秒时间 `retryAt`。同一份原件只计一次是宿主的义务：按原件的确切字节去重，不能按记录哈希，因为同一正文可以有两份合法签名。结果未知时保留预留；检查点和其他所有操作都不计入，与签名者角色无关。(4) 尝试 CAS 追加。公开参考实现是 Lab `control-gateway.ts` 的 SQLite 存储；私有 Cloud 的实现与部署须独立验证。见[控制面可用性](../../../specs/e2ee/control-plane-availability.zh.md)。

### 检查点快照

接受位置 `p = 129 * k` 的 tag 13 检查点之前，先在长度为 `p` 的已验证视图上用 `buildSnapshotArchive(view)` 生成快照，并按 `(workspaceId, stateDigest)` 存下清单和分块；存档中的 `stateDigest` 就是该检查点必须携带的值。通过 `@lody/cloud-api` 定义的流式 HTTP 路由 `e2eeSnapshotManifestPath` 与 `e2eeSnapshotChunkPath` 以原始字节提供（准确的 `Content-Length`，不压缩），读取权限见[检查点加入 Spec](../../../specs/e2ee/snapshot-join.md#read-authorization)。客户端会按自己的预算与已验证的检查点检查每个字段。

## 2. 密钥邮箱

服务器按（工作区、纪元、接收者）保存：已存信封、**修复版本号**、安装报告、被拒帧摘要和修复请求 ID。判断资格需要该工作区当前的已验证账本视图，例如在服务器上运行 `LedgerFeed`。

**`put(id, frame)`**：保存主体撰写的信封。

1. `envelopeRouting(frame)` 必须得到 `sender = 主体` 且属于本工作区。
2. 在当前视图下：发送者是有资格的当前设备（恢复设备不能发送），接收者是当前设备，纪元是当前纪元。可选层：`authenticateEpochEnvelope(view, context, frame)` 另外验证信封签名。
3. `id` 是 16 字节投递 ID（十六进制）。已存在且摘要不同的 `(epoch, sender, id)` 拒绝（`replay`）；完全相同的字节为空操作。
4. 每个发送者、接收者、纪元的当前修复 revision 最多允许 16 个未被拒绝的信封，第 17 个不同的帧会被拒绝。新信封在检查配额的同一事务中记录槽位 revision。历史信封继续可读，保留投递 ID 和摘要黑名单，但不占新 revision 的配额；原件重试不改变其 revision。

**`read(id)`**：返回主体在当前纪元以 `id` 存入的帧，或空。

**`fetch(epoch, cursor, limit ≤ 100)`**：只针对当前纪元，只返回发给主体且未被拒绝的信封，按 `(sender, digest)` 排序。游标为最后一项的 `sender:digest`；只有还有更多行时才返回 `next`。整页必须来自一次一致的读取。

**`status(slot)`**：接收者不是当前设备时为 `Ineligible`；纪元不是当前纪元时为 `Obsolete`；当前版本已有报告时为 `InstallationReported`；存在有效信封时为 `EnvelopeStored`；否则为 `NeedsEnvelope`。同时返回修复版本号。

**`report(report, publication?)`**：解析出的报告在当前视图下以主体为接收者。可选层：`authenticateInstallationReport`，本地发布时再加 `checkLocalPublication`。报告中的版本必须等于槽位当前版本，信封来源必须仍然存在且未被拒绝。记录该版本已报告。

**`repair(slot, id, rejected?)`**：只针对主体自己在当前纪元的槽位。按 `id` 幂等（`rejected` 相同时），否则拒绝（`replay`）。`rejected` 摘要必须对应一个已存信封；将其标记为被拒绝（不再出现在 fetch 中，但保留）。版本号加一并清除其已报告标记。

拒绝映射为 `BackendError` 的 `unauthorized` 或 `conflict`；暂时性故障映射为 `unavailable`。

## 3. 纪元暂存

一次换代完整信封组的不可变存储，键为 `(genesis, epoch, commitment, recordHash)`。使用 DTO `EpochStagedGroupDto` / `EpochStagedGroupKeyDto` 及其 `decode…`/`encode…` 辅助函数。为什么在追加账本记录之前先存完整信封组，见[暂存适配器决定](../../../.agents/notes/implemented/architecture/2026-10-26-e2ee-epoch-staging-adapter.zh.md)。

- **暂存**：主体必须是该组声明的记录签名设备。可选层：用 `verifyEpochStagingRequest({ principal, request: { operation: 'stage', workspaceId, group }, proof })` 检查主体的 v2 设备签名（对 `epochStagingRequestSigningBytes` 的 P-384 签名，签名者以 deviceId 指代；`workspaceId` 为你自己的工作区标识，`principal` 为该设备的完整密钥组，必须取自已验证的账本状态），并执行 `checkEpochStageRequest({ genesis, principal, group })`。组不存在时保存；重试必须每个字节一致，否则拒绝。客户端使用暂存组之前，用 `authenticateEpochStagedGroup` 验证。
- **读取**：返回已存组或空。工作区内任何人都可以读取（组是密文）。
- **删除**：只能由记录的签名设备（即主体）发起，请求需注明 `occupied` 发布：纪元与该组相同，承诺不同。可选层：同时要求请求签名。所有权检查与删除必须原子完成；客户端已验证占用的承诺是真实的。

暂存服务器从不读取或解释账本；在账本包含确切记录之前，已存组没有任何效力。

## 4. 文档内容

存储文档帧的同步服务器应只接纳当前写入者封装的帧。它不解密这些帧（读取方仍会校验 AEAD）。

- 存储已封装帧之前执行 `admitDocument`：已认证的设备具有当前写权限，且帧的纪元已发布、不晚于当前纪元（活跃写入者在换代前封装的帧仍然有效）。
- `@loro-dev/streams-crdt` 更新批次（`loro`、`flock` 或 `roost` / `roost-update` 用途码 10）使用 `admitStreamsUpdateBatchEffect`：检查分帧、头部 3 以及每一帧的签名与权限。整批接受或整批拒绝，并原样转发原始字节。
- `loro` / `flock` 快照（头部 4，拒绝 `roost`）使用 `admitStreamsSnapshotEffect`。它不检查续读 offset 的位置：宿主还必须自行通过 `StreamsRecordBoundaryPort` 证明签名中的 offset 是不晚于 head 的记录边界（字符串顺序不能作为证明）。

“恰好一次”快照发布日志的单主机参考实现是 `@lody/e2ee-core/adapters/node-sqlite` 中的 `makeSqliteSnapshotPublication`。

## 5. 恢复 vault

对加密 vault 条目和每个 vault 一份索引的不透明存储，使用 `@lody/e2ee-core/host` 中的 `RecoveryVault…` DTO。

- `putImmutable`：条目只存一次；重试必须携带完全相同的字节。
- `readEntry` / `readIndex`：返回已存密文或空。
- `compareAndSwapIndex`：仅当索引仍为 `expected` 的版本与摘要（或不存在），且 `referencedEntryIds` 全部存在时，在同一事务内替换索引；返回 `Committed` 或 `Conflict`。
- `deleteUnreferenced`：仅当索引仍等于 `expectedIndex` 且不引用该条目时删除。

登录控制谁可以取回 vault；后端从不接收解锁秘密、主密钥或恢复私钥。

## 服务器能了解到什么

谁在何时与谁通信、工作区和设备标识符、纪元号、大小、时间，以及明文的签名账本（成员、角色、设备与公钥）。它永远看不到纪元密钥、文档密钥或明文，也无法生成有效的记录、信封或报告。见白皮书的威胁模型：[specs/e2ee/whitepaper.zh.md](../../../specs/e2ee/whitepaper.zh.md)。

## 测试你的后端

让库自己的流程跑在你的后端上：用你的适配器构建客户端 Layer（`E2eeWorkflows` 加你的端口），执行接收、分发、修复和发布。`test/keys/` 中的核心测试展示了值得复现的故障场景：确认丢失、重启后重试、被拒帧、请求过程中的吊销。

## 机器共享策略存储

所有 Scope 包含工作区／genesis、机器、所有者成员实例及 `generation`，后者为当前连续
替换链首次机器准入的 deviceId（小写 hex32）。`verifyMachineSharingGeneration` 从已验证的
账本状态读取它，快照与 retained 状态同样携带；若传入 `admissionChain`，还会逐条核验，并要求
视图验证过这些位置。其不透明 `machineGeneration` 必须传给所有 core 策略操作。绝不能
相信服务端选择的根或计数。

控制操作需设备凭据与当前账本资格；新提交仅限机器所有者有效 personal 设备，并通过
`admitMachineSharingFrame`。在同一个 internal mutation 中复查当前代次／资格，
比较完整 scope／status／版本／摘要，去重意图并插入原文／head；仅 Action 验证无法
阻止验签到提交之间发生移除。每个新代次从 1/null 父项开始，同代后续加一并引用完整
原始密文帧的 SHA-256 摘要，格式不设帧上限，由后端限制自己保存的大小。

移除永久关闭旧代次并保存清理 cutoff；即使成员／machineId 相同，重新准入也有新的初始
deviceId 和资源，需要新所有者意图、私有默认值及新的首版链，不读取旧策略正文或 pin。旧
pending 请求必须因当前账本代次不符而冲突，不能重新激活旧 head。同成员原子替换保留
代次／策略。清理和收据绑定旧代次，延迟删除不能碰新代。旧已提交精确重试可返回保留
收据或清理后的 removed，绝不能重新插入密文；保留最小原意图摘要，拒绝 requestId
变意图复用。版本清理后可返回 null；旧 readHead 保留 removed 高水位，仅作存储证据，
不能当客户端验证 pin。

共享密文没有账号认证的读取入口。机器和客户端都调用 credential 认证的最新 head action。

本地缓存年龄严格小于 15 分钟，从最新读取的网络请求前计时，与账本／请求期限取交集。
服务端持续隐瞒新版本仍可无限隐藏未知撤回；签名和本地链没有全局最新证明，信任
完整最新投递是 owner 已接受的前提，见
[Spec 增量](../../../specs/e2ee-foundations.zh.md#机器共享策略owner-于-2026-11-24-批准)。

限流宿主的 `self-service-rate-limited` 必须表示该尝试尚未进入 CAS，不能把上游结果未知的错误转为此码。客户端只在新建日志槽的首次尝试上使用此承诺释放槽位，旧 pending 仍按原件核实。参考宿主对时钟回拨以该成员最新持久时间夹紧；存储、关闭与传输失败分别返回 500、503、502。
