# 服务：哪些由你实现，哪些由你选择

[English](services.md) · [导读](../README.zh.md)

库里的 service 分两类：

- **端口**：`@lody/e2ee-core/services` 中的 `Context.Service` 标签。库**需要**它们，由**你**提供：自己实现，或使用现成的适配器。
- **流程**：`@lody/e2ee-core` 中的 `Context.Service` 标签（如 `KeyReceiver`）。库以 Layer **实现**它们，你来调用。测试中可以替换，但生产环境不应自行重写，因为其中承载了协议的安全检查。

端口返回的一切都是**不可信**的：流程会依据签名账本重新验证。故障或恶意的后端端口可以拖慢进度、降低可用性，但无法授予访问权、注入密钥，也无法让设备回滚到持久 pin 之前。平台端口和本地存储端口处在宿主的信任边界之内：protector 会接触它所保护的明文密钥；pin 存储一旦丢失 pin，跨重启的回滚保护也随之丢失。

## 端口一览

| 端口                                                      | 类别         | 如何提供                                                                        | 使用者                                                          |
| --------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| [`LedgerLog`](#ledgerlog)                                 | 后端         | 你的账本服务，或 `streamsLedgerLog`（Loro Streams）                             | `LedgerSubmission`                                              |
| [`LedgerFeedSource`](#ledgerfeedsource)                   | 后端         | 你的账本服务，或 `streamsLedgerFeedSource`                                      | 你的同步循环 → `LedgerFeed.accept`；`LedgerFeed` 打开时可选使用 |
| `LedgerJoinSource`                                        | 后端         | 你的账本服务客户端：按位置读取记录，按 `stateDigest` 读取快照                   | `joinFromAnchor`、`rejoinFromAnchor`                            |
| [`KeyMailbox`](#keymailbox)                               | 后端         | 你的邮箱客户端（HTTP、Convex 等）；测试用 `referenceKeyMailbox`                 | `KeyReceiver`、`KeyRepair`、`KeyDistributor`                    |
| [`EpochStagingStore`](#epochstagingstore)                 | 后端         | 你的暂存服务客户端                                                              | `EpochPublisher`                                                |
| [`DeviceIdentity`](#deviceidentity)                       | 平台         | 你的设备密钥托管                                                                | 所有密钥流程                                                    |
| [`KeyProtector`](#keyprotector--candidateprotector)       | 平台         | 系统级密钥保护；`KeyProtector.fromPromises` 封装原生调用                        | `InstalledEpochKeys`                                            |
| [`CandidateProtector`](#keyprotector--candidateprotector) | 平台         | 未发布换代密钥的保护                                                            | `EpochPublisher`                                                |
| [`EngineKeyringSink`](#enginekeyringsink)                 | 平台         | 你与 native 引擎 keyring 的连接                                                 | `EngineKeyringSync`                                             |
| `LocalCryptoWork`（可选）                                 | 平台         | 轮次有远程截止时间的宿主：在本地密码运算期间暂停计时                            | `EpochPublisher`                                                |
| [`RecoveryVaultStore`](#recoveryvaultstore)               | 后端         | 你的 vault 存储客户端                                                           | `RecoveryVaults`                                                |
| [`WorkspaceScope`](#workspacescope)                       | 应用         | `Layer.succeed(WorkspaceScope, { genesis })`                                    | 大多数流程和本地存储                                            |
| [`LedgerViewSource`](#ledgerviewsource)                   | 应用         | `LedgerFeed.viewSource`，或你自己的已验证视图                                   | `VerifiedLedger`                                                |
| [`LedgerFeedInvalidation`](#ledgerfeedinvalidation)       | 应用（可选） | 工作区 RAM 缓存 owner                                                           | `LedgerFeed` 已验证视图发布                                     |
| [`EpochPublicationSource`](#epochpublicationsource)       | 应用         | 查找当前纪元的发布记录                                                          | `KeyDistributor`                                                |
| [`LedgerSync`](#ledgersync)                               | 应用         | 你的 feed 同步（`LedgerFeedSource` 分页 → `LedgerFeed.accept`，检查点独立选择） | `WorkspaceControl`、`E2eeWorkspace`                             |
| `RecoveryVaultLocalStore`                                 | 本地存储     | 支持比较并交换的本地键值存储，例如 `sqliteRecoveryVaultLocalStore` 返回的存储   | `RecoveryVaults`                                                |
| `LedgerPinStore`                                          | 本地存储     | `sqliteLedgerPinStore` 或 `indexedDbClientStores`                               | `VerifiedLedger`；`LedgerFeed` 可选使用                         |
| `LedgerFeedStore`                                         | 本地存储     | `sqliteLedgerFeedStore` 或 `indexedDbClientStores`                              | `LedgerFeed`；`LedgerSubmission` 可选使用                       |
| `InstalledKeyStore`                                       | 本地存储     | `sqliteInstalledKeyStore` 或 `indexedDbClientKeyStores`                         | `InstalledEpochKeys`                                            |
| `ReceiveJournal`                                          | 本地存储     | `sqliteReceiveJournal` 或 `indexedDbClientKeyStores`                            | `KeyReceiver`                                                   |
| `RepairJournal`                                           | 本地存储     | `sqliteRepairJournal` 或 `indexedDbClientKeyStores`                             | `KeyRepair`                                                     |
| `DistributionJournal`                                     | 本地存储     | `sqliteDistributionJournal` 或 `indexedDbClientKeyStores`                       | `KeyDistributor`                                                |
| `DeliveryOutbox`                                          | 本地存储     | `sqliteDeliveryOutbox` 或 `indexedDbClientKeyStores`                            | `KeyDistributor`                                                |
| `EpochCandidateStore`                                     | 本地存储     | `sqliteEpochCandidateStore` 或 `indexedDbClientKeyStores`                       | `EpochPublisher`                                                |
| `SubmissionJournal`                                       | 本地存储     | `sqliteSubmissionJournal` 或 `indexedDbClientStores`                            | `LedgerSubmission`                                              |
| `ClientPairingOriginalStore`                              | 本地存储     | `indexedDbClientStores`                                                         | 客户端宿主                                                      |

浏览器客户端端口（`ClientKeyCustody`、`ClientInstallationStore`、`ClientCustodyWriter`、`ClientIdentityOriginals`、`SnapshotPublicationJournal`、`ClientRpcOriginalStore`、`ClientApprovalEvidenceStore`）在下文的浏览器各节说明。

`sqliteLocalStores({ directory, mode })` 一次提供九个本地存储端口，每个存储一个文件：即表中除 `RecoveryVaultLocalStore` 和 `ClientPairingOriginalStore` 以外的全部本地存储端口。每个工作区加设备使用一个目录。`mode` 适用于提交日志以外的所有文件；提交日志缺失时总会创建。除非平台没有 Node SQLite，否则直接用它。

## 后端端口

后端规则（*服务器*必须执行的内容）和线上格式见[后端指南](backend-guide.zh.md)与 `@lody/e2ee-core/host`。本节说明*客户端*合同。

### LedgerLog

保存工作区签名记录的只追加日志，是协议在权限上唯一依赖的远端写入。

- `read(anchor)` 返回从创世开始的全部记录，以及日志自称的检查点。库会重新验证全部内容。
- 可选的 `readFrom(anchor, base)` 只返回已验证视图之后的未可信后缀。提交工作流
  验证后缀与检查点；适配器未实现、父记录不匹配或保留历史不覆盖旧 pin 时，
  使用 `read`。服务端状态不能证明提交成功。
- `appendCas(anchor, expected, record, evidence)` **仅当**日志仍以 `expected` 结尾时才追加，绝不能无条件追加。同样的字节追加两次必须是幂等的或被拒绝。`evidence` 是准入记录（tag 1、4 或 14）的确切持有证据，其它记录一律为 null（`checkAdmissionEvidence`）；`SubmissionJournal` 把它和原件一起保存，每次重试同时重发两者。Streams 适配器用 `frameLedgerAppend` 组帧。重启后，如果已验证视图已含该原件的哈希，提交流程直接与本地 feed 在该位置保存的帧逐字节比较（`LedgerFeedStore.recordAt`），不再重读历史。
- 失败为 `LedgerLogError`。库会回读以确认不确定的结果。只有明确证明未发送的首次自助操作限流拒绝可以释放原始记录；响应丢失始终保留原始记录以供重试。

### LedgerFeedSource

对同一日志的分页读取，用于保持本地 feed 最新：`readAfter(offset, options?)` 返回不可信的 `LedgerReadPage`。offset 是不透明标记，`'-1'` 表示从创世开始；可选的 `maxRecords` 请求更小的页。`LedgerFeed.accept(page, checkpoint)` 在存储任何内容之前验证每一页。

### KeyMailbox

在设备之间转发纪元密钥信封，以及安装报告和修复请求。适配器**把每次调用绑定到已认证的设备**；请求体永远不能选择发送者或接收者。

| 方法                           | 含义                                                                               |
| ------------------------------ | ---------------------------------------------------------------------------------- |
| `status(slot)`                 | 某个槽位的投递状态（`NeedsEnvelope`、`EnvelopeStored` 等）和修复版本；仅作调度提示 |
| `fetch(epoch, cursor, limit)`  | 发往本设备的一页信封                                                               |
| `put(id, frame)` / `read(id)`  | 存入 / 回读本设备撰写的信封                                                        |
| `report(report, publication?)` | 上传签名的安装报告                                                                 |
| `repair(slot, id, rejected?)`  | 请求发送者重新投递；可选地拒绝某个帧                                               |

失败为 `BackendError`，`reason` 为 `unavailable`（稍后重试）、`unauthorized`、`invalid-response` 或 `conflict`。投递只把 `unavailable` 视为暂时性故障，其他原因按失败报告。

### EpochStagingStore

在追加换代记录**之前**保存该次换代的完整信封组，这样即使发布者在提交后立刻消失，新密钥仍可获取。组在其键下不可变，只有记录的签名者可以暂存或删除；在账本包含其确切记录之前，组没有任何效力。

### RecoveryVaultStore

保存加密的恢复 vault：不可变条目，加上通过比较并交换替换的索引。它从不接收解锁秘密、vault 主密钥或恢复私钥。线上格式在 `@lody/e2ee-core/host`；见[后端指南](backend-guide.zh.md#5-恢复-vault)。

可选 `RecoveryVaultStore.readEntries` 按请求顺序读取 1–8 个不同 id，缺失为 null，
密文体总量最多 256 KiB。密码解锁用它读取固定八槽，核对数量与 id 后仍执行原候选选择、
Argon2id、当前索引认证和回滚检查。适配器只在旧部署明确缺少端点时，回退到四并发的原读取；
其他拒绝或错误响应仍是失败。

`RecoveryVault.readEntry` 在会话锁内取得本次读取独有的临时主密钥副本，
随后释放锁再获取不可变密文。单个工作区的包读取缓慢，不会挡住其他包读取
或索引访问。读取端在操作真正结束后清理副本（失败也清理）；关闭保险库
先停止新读取，再等待已接纳的读取结束。索引写入的串行顺序、本地和远端
CAS 保持不变。返回的包仍由调用方持有，使用后必须清理。

## 平台端口

### DeviceIdentity

本设备的 `{ signer, ledgerSigner, encryptionKeyPair }`。`signer` 提供 32 字节 Ed25519 传输公钥身份（iroh 端点身份），`ledgerSigner`（`DeviceKeySigner`）使用后量子 / P-384 密钥集签名账本记录、信封、回执与内容；私钥始终由你托管。

### KeyProtector / CandidateProtector

`protect(body)` 与 `unprotect(blob)` 对整个 body 做认证加密；库把用途、工作区、设备、纪元和承诺都绑定在 body _内部_，保护器无需理解格式。

- 原生工作结束前调用不能返回：调用返回后库就会擦除缓冲区。`KeyProtector.fromPromises(native)` 会让每个 Promise 调用不可中断。
- `KeyProtector` 保护**已安装**的密钥（账本已承诺）；`CandidateProtector` 保护**未发布**的换代密钥。二者刻意分开：用什么保护尚未发布的密钥是一项单独的决定。两者可以由同一种原生机制实现，但必须在组合中显式表明。
- 保护器总能读取它保护的内容：它是宿主平台的信任边界，而不是对被攻破宿主的隔离。
- 桌面端：`apps/electron/src/main/e2ee-custody.mts` 中的 `desktopE2eePorts(custody, device)` 基于操作系统包装的密钥（Electron `safeStorage`）提供两个保护器和 `DeviceIdentity`。

### ClientKeyCustody / ClientInstallationStore

这两个可选端口冻结 [已批准的 Web/移动端保管 Spec](../../../specs/e2ee/client-custody.zh.md)，
不启用产品 host。安装 store 先捕获 ClientCustodyScope（账号、工作区、独立钉住的
genesis），再读出保留的设备与安装 ID。custody 捕获完整 ClientCustodyBinding，
使用前必须认证该绑定。回执按一个 scope 只有一个位置，因此其他标签
持不同安装 ID 会冲突，不能生成第二个身份。store 原子推进 revision 并保存第一份
包装身份原件，不执行 crypto，也不授予批准。普通 compareAndSet 不能换身份。验证新桌面
批准并排空旧身份后，replace 核对完整退休绑定/revision，在一个事务归档旧回执并以
revision+1 选择 protected 新身份。readRetired 读取精确旧回执；不删除或重标旧 journal、
pin 或包装。prepareReplacement 只校验/复制纯写入计划，事务、读回、归档唯一性及
精确重试核对仍归适配器。切换当前指针前，待配对 journal 保留包装候选和精确审批请求。

ClientKeyCustody 仅提供 status/create/wrap/unwrap/delete。status 不创建密钥；create
在持久化准备和显式配对同意后执行，不替换未知的保留状态。本地认证包装绑定版本、
完整 scope 和封闭用途。Web 持久化不可导出 AES-GCM KEK；原生客户端将该能力放在
设备绑定保护器内。实际原生操作结束前，不释放借入缓冲或单写者所有权。缺保护拒开
加密空间；丢失或不确定保留原件，只能精确核对或桌面重新审批后显式替换，不能清空
位置或另开命名空间。scope 关闭、普通清
缓存与 logout 保留身份；仅显式限定 hard reset 或排空后的已认证终端移除可删除。

既有 identity、installed/candidate protector、账本/提交 store 及密钥/快照 journal
保留原责任。本合同不新增密钥导出、文件访问或验签钩子。可选浏览器 crypto/IDB 适配器不启用可移植 host/runtime；
消费者组合仍需实现及平台验收，既有桌面/CLI API 不变。

封闭用途集共六个：`signature-seed`（后量子签名种子）、`transport-private-key`
（Ed25519 传输种子，原名 `signing-private-key`）、`encryption-private-key`、
`device-credential`、`installed-epoch-key` 与 `rotation-candidate`。
CLIENT_IDENTITY_PURPOSES 列出安装进入 protected 或 ready 前必须持有的四个身份原件：
`signature-seed`、`transport-private-key`、`encryption-private-key` 与 `device-credential`。
`ClientCustodyBinding` 同时携带 v1 账本仍记录的 Ed25519 `device` 公钥，以及由三个种子
派生的 `deviceId`（formats-v1 §3.2）；包装 AAD 绑定 `deviceId`（formats-v1 §10.1），
重新打开时从解包后的种子重算它。

共享本地包装 v1 字节及全部 CLIENT_KEY_PURPOSES 由
[test/client-custody-vector.json](../test/client-custody-vector.json)固定，使用独立 CBOR
生成器、锁定的 DAG-CBOR 库、WebCrypto 与 noble 核对。它们是合成互通检查，不是原生
保管或 IDB 验收。

### EngineKeyringSink

本机 native 引擎的连接，用引擎内的 keyring 封装和解封本工作区内容。适配器把每次调用绑定到一个引擎命名空间和本进程自己的写入者，密钥只经引擎的二进制秘密帧发送，从不保存、记录或返回。`installEpoch` 借用密钥字节，调用结束后由工作流擦除。`installSigner` 由平台从托管处装入本进程自己的 P-384 设备签名密钥，`EngineKeyringSync` 从不接触这把私钥。每个请求都是幂等的；`EngineKeyringSinkError` 表示请求被拒或丢失，整次同步可以安全重试。

## 应用端口

### WorkspaceScope

`{ genesis }`：本次组合服务的工作区。流程和大多数本地存储都绑定到它；文件或数据库中记录的是其他工作区时会被拒绝。有两个 SQLite 文件不记录工作区，改由行键区分：`sqliteSubmissionJournal` 用 genesis 哈希，`sqliteDeliveryOutbox` 用由 genesis 哈希、epoch、发送者和接收者派生的投递 ID。`RecoveryVaultLocalStore` 按账号保存。

### LedgerFeedInvalidation

可选的工作区级 `invalidate(): void`。构建 `LedgerFeed` 时捕获该端口，在持久追加成功后，
与发布已变化的 verified head/count 同一个不让出执行的同步段里，使依赖的 RAM grant 失效。
该方法不得抛错或启动 I/O。head/count 未变、只有游标变化或页面被拒绝时都不调用。
它不授予权限，也不改变账本格式；没有依赖 RAM 缓存的宿主无需提供。

### LedgerViewSource

`current()` 返回应用持有的最新*真实*账本视图，通常是 `LedgerFeed.viewSource`。`VerifiedLedger` 会检查每个视图：由库验证、属于本工作区、延续本设备此前看到的内容，并包含持久化的钉。

预期的 feed、存储或传输失败必须包装成 `LedgerViewSourceError({ cause })`；
`LedgerFeed.viewSource` 已完成这一步。`VerifiedLedger` 返回 `reason: 'source'`，
不会推进持久化检查点。缺陷和中断仍保留在 Effect 的 Cause 通道中，不能转成可用性错误，也不要向用户显示原始 cause。

### EpochPublicationSource

`current(view)` 返回发布当前纪元的那条记录的原始字节（纪元 0 为创世记录），或 `null`。分发器只用它记录本设备自己的发布，并会先验证。通常是对本地 feed 的逆向扫描。

### LedgerSync

可选 `ingest(page, checkpoint)` 将内联原件交给普通读取所用的同一个 feed，验证后持久化。
调用方提供独立检查点及当前精确请求位置；此入口不授予权限，也不证明新鲜度。

`refresh()` 独立选择目标检查点，并把本地 feed 读到该检查点；`current()` 返回已存状态。`WorkspaceControl` 与 `E2eeWorkspace` 使用它，工作区由它派生 `LedgerViewSource`。

## 本地存储端口

每个本地存储的合同形状相同（完整方法列表见各端口的 JSDoc）：

- 每个方法是**一个原子步骤**。IndexedDB 适配器的每次写入都在同一事务内读回，并重新检查数据库绑定；不一致时回滚，并以 `corrupt` 失败。SQLite 适配器在打开文件时检查已记录的绑定，多数写入也会重复这两项检查。以下写入不会：`InstalledKeyStore` 的写入、`ReceiveJournal` 和 `RepairJournal` 的首次插入、`ReceiveJournal.acknowledge`，以及 `SubmissionJournal` 的多数写入。密钥写入和首次插入之后，由流程重新读出该行并检查。
- 错误为 `LocalStoreError`，`reason` 为：`storage`（I/O，重试可能有效）、`corrupt`、`closed`（所属 Scope 已关闭）、`conflict`（前置条件不再成立）、`capacity`（有界存储已满）、`missing`、`incompatible`（本地数据是不再支持的旧格式）。
- SQLite 初始化和 pin 读取把确定的文件损坏归为 `corrupt`，busy、locked、权限错误仍为 `storage`；读取失败不得重置 pin。
- 存储不做任何决定：读出的行由对应流程重新校验，任何已存字节都不授予权限。
- 日志会保留原始内容和结果，直到应用确认，但有两个例外：`SubmissionJournal.rejectUnsent` 释放已证明从未发出的原件；`EpochPublisher` 结束从未提交且已过期的换代候选，并丢弃其受保护的密钥。

其他存储需要以相同的原子性实现这些端口；`src/adapters/node-sqlite` 中的 SQLite 适配器是参考实现。

## 可以替换的内部部件

有些部件不是端口，但设计上允许在特定场景替换：

| 部件                  | 何时替换                   | 方式                                                       |
| --------------------- | -------------------------- | ---------------------------------------------------------- |
| `LedgerFeed`          | 你已维护一份经过验证的账本 | 用你自己的 `LedgerViewSource` 代替 `LedgerFeed.viewSource` |
| `E2eeWorkflows`       | 只需要部分流程             | 只组合需要的 `X.layer`                                     |
| 任意流程              | 对其使用方做单元测试       | `Layer.succeed(KeyReceiver, KeyReceiver.of({...}))`        |
| `referenceKeyMailbox` | 测试与 Lab                 | 在进程内把 `makeSqliteKeyMailbox` 宿主绑定到某个设备       |

`@lody/e2ee-core/internal` 下的一切（准入门、封装器、测试辅助）都**仅供内部使用**：不稳定，只服务本仓库测试与 Lab。

`LedgerFeedStore.rebase` 比对完整的预期末尾，在同一事务内替换起点和长度、删除
已覆盖记录，并写入和读回核对新末尾。末尾不符返回 conflict，不修改数据。
可选的 `rebuild` 在工作流独立重放并证明最高检查点后，以同样的原子方式替换
缓存；它不修改 pin 或其他日志。

## 浏览器曲线适配

`@lody/e2ee-core/adapters/browser-crypto` 的 `importBrowserDevice` 导入独立的
32 字节 Ed25519 种子和 X-Wing 种子。返回值可作为 `DeviceIdentity.signer`（只携带传输公钥，不能签名），
其 `encryption` 可作为 `encryptionKeyPair`，`enc` 是派生的加密公钥。
使用前须将派生公钥与保留且获批的身份绑定比对；调用方仍须清理输入缓冲区。
句柄仅在当前 isolate 内供 core HPKE 使用，不能导出、structured-clone 或交给原生
WebCrypto。close 立即拒绝新操作，等待已准入 HPKE 真正完成后清理私钥；Scope
释放会自动 close。此适配不提供持久保护、设备批准或主机准入。
`withTransportSeed(open)` 是唯一一个用途受限的种子交接：把 Ed25519 种子的副本交给
移动端原生 iroh 打开函数（其 EndpointId 就是这把传输公钥），`open` 结束后擦除副本，
close 之后拒绝，close 会等待已准入的交接完成。打开函数不可中断，调用方用
`acquireRelease` 获取其资源。宿主不得交给任何其他调用方。

## 浏览器账本与原件存储

`@lody/e2ee-core/adapters/indexeddb` 的 `indexedDbClientStores` 提供
`LedgerPinStore`、`LedgerFeedStore`、`SubmissionJournal` 与
`ClientPairingOriginalStore`。提供 `WorkspaceScope`、稳定的 `databaseName`、
`accountId`、`workspaceId` 和显式 mode。仅首次配置使用 `create-or-open`；
返回的安装使用 `open-existing`，存储不存在时阻塞。换设备、logout 或普通清缓存
都保留同一个数据库路由，避免丢弃回滚 pin。

本地 schema 为版本 1，与账本 v1 无关。每笔事务都校验捕获的账号、工作区与
独立钉住的 genesis。原生请求仅在短同步回调中串联，不跨 crypto/network await。
写入读回行与绑定，申请 strict durability（浏览器提示），仅在 `complete` 后报告成功。
abort/配额失败同时回滚记录与游标。rebase 删除已覆盖记录之前，在同一 readwrite
事务内遍历整个后缀，要求连续整数键、有界字节数组记录，以及准确的条数/字节总量；
额外、缺失或非法行均中止，不改变起点、游标或任何原件。Scope 关闭立即拒绝新操作，
并等待已进入的事务；
存储不可用、缺 sentinel、未知 schema 或损坏不能转用内存 fallback 或重置旧状态。
唯一例外是 feed 缓存：打开使用旧 feed 布局的数据库（没有 `feed-origin-external-v1`
标记）时，会在一次事务内清空缓存的 feed，且只清一次。pin、提交原件和配对位置都保留，
`LedgerFeed` 再从其起点或数据源重建。

pin 读取捕获该 owner 的 CAS revision；每个 Layer 只装配一个顺序执行的
`VerifiedLedger`，不同 tab 使用独立 token。冲突后重新读取并由流程检查续接关系。
feed 字节不可信：宿主重新验证后缀，或用独立保留的 endpoint/digest 限定自己的
retained export；存储行不能创建可信视图。

配对位置还绑定本地设备、安装、16 字节 session 与 request/approval/claim 用途，
保留首份原件与首份不可信回执。完全相同的重试不写新值，改变字节或 revision 则冲突。
宿主在入库前保护秘密材料，恢复时重新验签、检查当前准入并解释回执。
store 不授予审批权限，不提供网络或删除方法。分页最多 64 条、32 MiB；
logout 和安装替换保留旧交换。Receive/key/outbox、repair、snapshot journal
由独立的 custody 层提供。

`test:browser-idb` 无外部导入地打包，在 Chromium/WebKit 持久 profile 中覆盖重启、
双 tab 竞争、未知结果、原生事务故障及关闭。这是浏览器引擎证据；strict durability 仅为提示，
WebKit 测试不能替代 iOS 16.4 实机或断电验收，也不保证浏览器或用户不会清除存储；
持久身份保护丢失仍由宿主按已批准 custody 合同处理。

`LedgerPinStore.upgradeRequired` 持久记录验证以 `upgrade-required` 停止时那条记录（或快照头）的位置和哈希（formats-v1 §4.5 授权停止）。提供了 `LedgerPinStore` 时：`LedgerFeed.accept` 会记录它；打开 feed 时，如果传入的起点本身以 `upgrade-required` 失败，会记录它；`VerifiedLedger.current()` 在 source 报告它时也会记录。持久停止的保证只覆盖这三种情况。记录之后，`VerifiedLedger.current()` 一律以 `upgrade-required` 失败（旧的已验证视图也一样），直到某个连续视图验证了这条记录本身，或经背书的检查点加入使历史起点位于停止位置之后；两者都会清除它。所有停止记录都会保留，无论更早还是更晚：`read()` 返回最早的一条，`clear(halt)` 只删除完全相同的那一条，所以在清除较早记录期间新记下的停止不会丢失。只要还有任何停止记录，`ensureCurrent` 就拒绝。每次读取都返回持久化的值，同一存储上的多个实例结论一致；IndexedDB 在读取 pin 的同一事务里预取的值，会在 `record` 或 `clear` 开始和结束时作废。宿主在每次发送、每个分块和每次重试时只检查停止记录（平台的 `upgradeHalt`），不调用完整的 status。SQLite 和 IndexedDB 把它存在已绑定 pin 旁，从不依据远端输入重置。

`LedgerPinStore.writeGrace` 可选地存储有界、仅含计时信息的字节，使用原子 CAS 并持久读回。SQLite 和 IndexedDB 在已绑定 pin 旁实现，读取返回独立副本，冲突不修改行。缺失或损坏的观察记录、未知的时钟连续性不能在已有 pin 重开时授予新宽限。该日志不包含 key，也不是账本/写入权限；不提供时禁用旧 key 宽限。

## 浏览器保管与安装

`browserClientWriter({ accountId, workspaceId, queueTimeout? })` 在 `WorkspaceScope` 下提供
`ClientCustodyWriter`。宿主先进入 `writer.run` 再分配安装，持有到有限的本地保护/
存储工作真正结束，网络等待前释放。Web Lock 按 origin 内账号/工作区/genesis 跨
标签页和 Worker 互斥，不按数据库名或设备分锁。同一标签页的调用先按顺序排队再申请锁，
内容读取不会和同标签页的密钥轮撞上；等待上限为 `queueTimeout`（默认 15 秒，`0` 表示
不等待），超时以 conflict 失败；被中断或写者关闭也会结束等待，关闭时以 `closed` 失败。其他标签页遇到锁忙立即
conflict。任何情况下都不抢占持有者，也不对持有者计时。
仅持锁的同一 fiber 可重入；子 fiber 必须自己拿物理锁，父 fiber 持有期间立即返回 conflict。
关闭阻止新调用，等待实际原生调用结束。

`indexedDbClientInstallationStore(options)` 先捕获稳定作用域，再由宿主读取身份。
普通 CAS 保留首次安装与包装原件；只有显式 `replace` 能核对完整退休回执并原子归档、
切换到受保护的新身份，旧 journal 和回执始终保留。阶段标签不证明审批或密钥可用。

`browserClientCustody({ databaseName, binding, mode, candidateRequest? })` 消费
安装 store 与 writer，提供 `ClientKeyCustody` 和 `ClientIdentityOriginals`。
create 前必须持久化准备。候选创建还要求 `ClientPairingOriginalStore` 中存在精确绑定的
请求原件，保护候选不会切换当前身份。网络/审批前，宿主将完整的包装候选包保留在该
请求的本地完成回执；权限来自另外验真的审批原件，回执本身不是授权。
`ClientIdentityOriginals.read` 返回拥有所有权的首次身份包装原件，包含中断准备。
宿主必须齐备四份，实际解包并验证密钥对/credential 后才能 ready，另行核对当前账本准入。
返回明文通过 `Effect.acquireRelease`/`acquireUseRelease` 接管，原生完成到登记清零责任
之间不能被取消拆开。

KEK 是持久、不可导出的原生 AES-GCM-256 CryptoKey。先保存创建意图，再生成密钥；
marker/key/probe 读回与真实解密共同证明保护可用。status、create 和 wrap 的检查还在一个读写事务内
修改、读回并恢复探针，被忽略的写入或只读存储不能宣称可用；`unwrap` 跳过这项写探针。安装、marker、key 或
nonce 账本单边缺失均阻塞，不以内存或新身份降级。marker/key 均缺失时，该完整安装
绑定的原件、journal 或 nonce 残留仍阻止创建；空状态核对和创建意图在同一事务。
可能失败的可写/解密探针先于包装意图，已知加密前故障不留下未知占位。意图提交后，
持续持有写者和借入缓冲，实际加密/密文保留之间不留可中断空档。加密前持久保留随机 nonce 并递增
计数，原生加密在 IDB 事务外进行。首次密文获胜；未知意图不重新加密，同次调用保留
的密文只能重试提交。v1 前缀/AAD 与六种用途遵循既有共享固定向量。
`clientKeyProtectors` 分别适配 installed-epoch 与 rotation-candidate 用途。
Web 信任下发代码使用私钥；logout/关闭/清缓存保留身份，显式作用域删除须避开替换身份并保留证据。

`indexedDbClientKeyStores({ databaseName, binding, mode, maxTasks? })` 实现
`InstalledKeyStore`、`ReceiveJournal`、`RepairJournal`、`DistributionJournal`、
`DeliveryOutbox`、`EpochCandidateStore`。`DeviceIdentity.signer` 的公钥必须等于捕获绑定中的 device。
首次保护 blob、frame、报告及密文获胜；CAS 只负责本地并发。收取/报告完成与消费 ACK
分离；repair/distribution 结果保留到显式消费。候选 replace 不能产生两个未消费候选，
也不能重写不可变发布输入。替换身份不删除旧行。适配器不验证审批、不从网络收钥、
不发报告、不轮询邮箱，也不确认远端状态。

`SnapshotPublicationJournal` 是共享本地发布端口；`indexedDbSnapshotPublication`
按安装/resource/model 提供实现，设置明确的保留正文数量和字节预算。reserve 保留精确密文、
signer、不透明 offset、摘要和首次 credential 时间窗。Pending 阻塞新发布；宿主负责
串行原生 PUT 和精确读回后再 accept。accept 原子切换 current 并保留旧不可变回执，
历史重试不能回退 current。SQLite 参考实现保持原 API 与字节。

账本/原件库与客户端库采用两套固定布局，均跨身份替换保留。原生事务回调不等待密码
或网络；写入读回行与绑定，`complete` 后报告成功。`test:browser-custody` 面向
Safari 16.4 打包，在 Chromium/WebKit 持久 profile 中覆盖重启、固定向量、中断、
标签页/Worker 竞争、单边缺失、nonce 丢失、忽略写入与原子替换回滚。
strict durability 仍只是提示；这些测试不证明 iOS 16.4 真机、断电、profile 复制防护或生产验收。

## 个人客户端产品原件

`ClientRpcOriginalStore` 为完整账号/工作区/genesis/device/installation 绑定保存加密
请求和响应原件。`indexedDbClientRpcOriginals` 用 `WorkspaceScope` 核对绑定中的 genesis，用
`DeviceIdentity.signer` 的公钥核对 device，返回独立字节副本，发送原件首次写入者获胜，变更的
入站/响应字节冲突。可选的 `replaceSent(key, expectedFrame, record)` 仅当已发送原件仍等于
`expectedFrame` 时原子替换它，否则返回已保存的那份。打包请求上限 32 MiB，
响应单页 1 MiB，原子批量上限 128 页/32 MiB。`close` 停止接纳并排空本连接，保留
原件和身份；该端口结构兼容共享 RPC 实现的 `E2eeRpcStore`。

`ClientApprovalEvidenceStore` 与 `indexedDbClientApprovalEvidence` 按实际 16 字节
配对 session 保存一份不可变的公开证据，绑定同一完整身份。宿主存放三种之一：从创世开始的完整历史、
检查点加入的起点（快照及其后的记录），或恢复保险库时保留的状态。分页与元数据一次原子
提交，上限 1,024 页、每页 2 MiB、总量 1 GiB。缺页、额外页、
小数键、结构或摘要不匹配均失败，不修复、不删除。校验和用于发现存储损坏；信任只来自宿主
按证据种类、对照固定的 genesis 或锚点完成的验证。独立分页存储不改变既有单消息 16 MiB 的
`ClientPairingOriginalStore` 合同。

端口不包含私有 credential、授权判断、网络操作，也不在 IDB 事务内等待密码/网络。
可选 [`@lody/e2ee-client`](../../e2ee-client/README.zh.md) host 负责证明验证、实际
保管读回、审批、当前成员状态及确认/ACK。

`SubmissionJournal.prepare` 返回新槽位的唯一修订号；同一待定原件返回 null。`observe` 每次推进修订号（检查点不变也推进）；`rejectUnsent` 仅在原件、检查点、修订号全部匹配且未完成时清理槽位，保留 pin。只有 P09 已确认首次尝试在 CAS 前限流的流程使用它。
