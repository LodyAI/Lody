# @lody/e2ee-core 导读

[English](README.md)

面向“经由不可信后端同步的协作文档”的端到端加密库。**签名成员账本**决定谁属于工作区、当前使用哪一个**纪元密钥**；设备之间通过不可信的邮箱互相投递这个密钥，文档用由它派生的密钥加密。后端只存储密文、转发消息，无法读取内容、伪造成员关系，也无法让设备回滚到旧账本。

这个库不绑定 Lody，也不绑定 Convex。所有远端系统、平台能力和本地存储都是由你提供的 service，因此适用于任何通过 Loro / Durable Streams 或类似追加日志同步的应用。

## 可用范围

服务架构已经支持复用，但当前仍是仓库内的私有包（`private: true`、版本 `0.0.0`），
尚未发布为独立 SDK。云组合把这些服务接入桌面、CLI 与移动端。公开的 OSS 桌面仍只在本地运行。新建加密工作区仍由开发者偏好控制。
[引导](../../.agents/docs/e2ee-workspace-bootstrap.zh.md)。已有 Node SQLite、Loro Streams 与可选的浏览器账本/原件 IndexedDB
适配器，以及可选的浏览器保管与密钥/快照 journal；平台资格核验仍由宿主负责。后端端口与 `/host` 规定其他
后端需要实现什么，并不负责部署服务器。

protocol 入口还提供机器所有者签名的完整共享策略 codec、资源绑定、版本验证与纯执行
判断。策略使用 current-only v4，包含独立的会话只读授权。客户端只验证最新原文和曾准入的
所有者个人设备签名；本地最高版本 pin 拒绝回滚及同版本不同摘要。缺少旧策略版本不阻塞
读取，父摘要仅用于服务端 CAS 写冲突检测。后端入口只准入不透明的所有者密文帧，配套的 CAS DTO 由
platform/cloud-api 定义。见[共享记录](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-machine-sharing.zh.md)。

Web/移动端保管已有 [已批准合同](../../specs/e2ee/client-custody.zh.md)及 services 入口的
可选客户端保护/安装端口。可选适配器实现浏览器保护；这些声明不启用产品宿主或原生实现。

### 私密对话（显式启用）

可信宿主可以为 Streams 文档指定已安装的 `PrivateSessions` 密钥环。绑定关闭前保留借用的阅读密钥，关闭后销毁。分享须经所有者明确批准，投递前保存密文原件。仅在验证并持久保存变更后安装新的分享代次。此前各端继续用本地已有密钥写入，离线端的新内容可能仍对原读者可见。现有客户端不会自动开启私聊，流外副本需要单独保护。[格式说明](src/internal/private-session/README.md)（英文）。

## 从这里开始

| 你想要… | 阅读 |
| --- | --- |
| 理解协议及其保证 | [白皮书](../../specs/e2ee/whitepaper.zh.md)（[English](../../specs/e2ee/whitepaper.md)） |
| 在应用中接入 E2EE | [服务](docs/services.zh.md) → [流程](docs/workflows.zh.md)（从 `E2eeWorkspace` 开始）→ [公开接口](docs/surface.zh.md) |
| 实现后端（邮箱、暂存、账本日志） | [后端指南](docs/backend-guide.zh.md) 与 `@lody/e2ee-core/host` |
| 在某个平台上实现密钥托管 | [`DeviceIdentity`、`KeyProtector`、`CandidateProtector`](docs/services.zh.md#平台端口) |
| 不用 SQLite，换别的存储 | [本地存储端口](docs/services.zh.md#本地存储端口) |
| 评审或修改本包 | [架构](docs/architecture.zh.md)，然后读 [AGENTS.md](AGENTS.md) |
| 看完整系统在真实故障下运行 | E2EE Lab，[`packages/e2ee-lab`](../e2ee-lab/README.zh.md) |

## 入口

协议入口提供 `sealPresenceContent` / `openPresenceContent`、
`sealRpcRequestContent` / `openRpcRequestContent` 和 `sealRpcResponseContent` /
`openRpcResponseContent`，仅将内容帧 v1 密码学按用途 7/8/9 组合到不透明正文。
调用方提供可信资源上下文、已安装 epoch 钥与预期签名者；辅助函数拥有并释放派生叶钥。
它们不验证 RPC 正文、请求／结果关联、presence TTL、机器绑定、账本权限或新鲜度。
开放通道前须在可信宿主落实这些门槛。重试保留返回的原帧；再次运行 seal 会重新加密。

共享策略只验证最新的服务端已接受原文及曾准入的所有者个人设备签名；签发设备撤销不清除
授权，只提示检查及保留完整清单重签。新签署／提交仍要求有效设备，依赖服务端 commit
准入可信。共享签名格式为 current-only v4；每份 scope 包含 generation，即连续原子替换链的
首次机器准入的 deviceId。`verifyMachineSharingGeneration` 从已验证的账本状态读取该代次；若另外传入
可选的 `admissionChain`，则在真实账本位置逐条核验准入原文。其不透明 `machineGeneration` 证据必须传给签发、打开、宿主准入和执行判断。
移除后重新准入使用新资源，从私有默认值和第 1 版开始；原子替换保留原代次。传入准入链时，视图必须
验证过这些位置，缺少它们的压缩视图会拒绝。服务端提示或旧策略高水位都不能代替。

| 导入路径 | 内容 | 稳定性 |
| --- | --- | --- |
| `@lody/e2ee-core` | 流程（`KeyReceiver`、`EpochPublisher` 等）、它们的错误与结果、`E2eeWorkflows` | 公开 |
| `@lody/e2ee-core/services` | 需要你实现或提供的端口、端口错误 | 公开 |
| `@lody/e2ee-core/protocol` | 纯协议：字节、CBOR、账本验证、信封、内容格式 | 公开 |
| `@lody/e2ee-core/host` | 后端必须执行的规则、暂存线上格式（不依赖 Node API） | 公开 |
| `@lody/e2ee-core/adapters/browser-crypto` | 由 Scope 持有的 Ed25519 传输公钥与不透明 X-Wing 句柄；不签名、不存储、不启用宿主 | 公开 |
| `@lody/e2ee-core/adapters/indexeddb` | 绑定作用域的账本/原件存储、安装与密钥/快照 journal | 公开 |
| `@lody/e2ee-core/adapters/browser-custody` | 单写者、不可导出的 AES-GCM KEK 与包装原件；不提供宿主批准 | 公开 |
| `@lody/e2ee-core/adapters/node-custody` | 在宿主提供的 KEK 包装器下保管 Node 设备密钥、访问凭证并保护密钥 | 公开 |
| `@lody/e2ee-core/adapters/node-sqlite` | 账本、密钥、提交与恢复本地存储的 SQLite 实现、参考邮箱后端与快照 journal | 公开 |
| `@lody/e2ee-core/adapters/loro-streams` | 基于 Loro / Durable Streams 控制流的 `LedgerLog` / `LedgerFeedSource` | 公开 |
| `@lody/e2ee-core/cloudflare` | 在 Cloudflare Worker 中导入一次，使 X-Wing HPKE 与后量子签名密钥模块在 WebAssembly 中运行（workerd 禁止运行时编译；两者都没有纯 JS 回退）；其他运行时无需导入（[X-Wing 决定](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-xwing-hpke.zh.md)） | 公开 |
| `@lody/e2ee-core/internal` | 供本仓库测试和 Lab 使用的内部实现 | **不稳定** |

## 一屏看懂组合方式

```ts
import { Effect, Layer } from 'effect';
import { E2eeWorkflows, KeyReceiver, LedgerFeed } from '@lody/e2ee-core';
import { DeviceIdentity, KeyProtector, CandidateProtector, WorkspaceScope } from '@lody/e2ee-core/services';
import { sqliteLocalStores } from '@lody/e2ee-core/adapters/node-sqlite';
import { streamsLedgerLog } from '@lody/e2ee-core/adapters/loro-streams';

const app = E2eeWorkflows.pipe(
  Layer.provideMerge(LedgerFeed.viewSource),
  Layer.provideMerge(LedgerFeed.layer({ origin: { kind: 'genesis', record }, expected, budget })),
  Layer.provideMerge(
    Layer.mergeAll(
      sqliteLocalStores({ directory, mode: 'create-or-open' }),
      streamsLedgerLog({ stream, checkpoint, budget }),
      myKeyMailbox,        // 你的 KeyMailbox 适配器
      myStagingStore,      // 你的 EpochStagingStore 适配器
      myPublicationSource, // EpochPublicationSource
      KeyProtector.layerFromPromises(nativeInstalledKeyProtection),
      CandidateProtector.layerFromPromises(nativeCandidateProtection),
    )
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      Layer.succeed(WorkspaceScope, { genesis }),
      Layer.succeed(DeviceIdentity, { signer, ledgerSigner, encryptionKeyPair }),
    )
  )
);

// 有限的步骤；何时执行由应用决定。
const onStartup = Effect.gen(function* () {
  const receiver = yield* KeyReceiver;
  yield* receiver.resume();
  yield* receiver.fetchAndInstall();
  yield* receiver.flushReports();
});
```

## 代码地图

```text
src/
  index.ts, workflows.ts   "."         流程与组合
  services/                "/services" 端口
  protocol/                "/protocol" 纯协议汇总
  host/                    "/host"     后端合同
  cloudflare/              "/cloudflare" 供 workerd 使用的构建期 WebAssembly
  adapters/browser-crypto/ 由原始种子得到传输公钥与 X-Wing 句柄
  adapters/indexeddb/      浏览器账本/原件、安装与密钥/快照 journal
  adapters/browser-custody/ 按作用域的 Web Locks 与持久 AES-GCM 保护
  adapters/node-custody/   Node 设备原件、访问凭证、KEK 保护
  adapters/node-sqlite/    SQLite 存储、参考邮箱后端、快照 journal
  adapters/loro-streams/   Streams 账本日志与 feed 源
  internal/                实现：foundation、crypto、ledger、keys、submission、
                           content、recovery、workspace、pairing、机器共享
test/                      行为测试（真实 SQLite、真实密码学、子进程）
scripts/check-public-docs.ts  JSDoc 与接口文档检查
docs/                      架构、服务、流程、公开接口、后端指南
```

协议内部的模块说明：[账本](src/internal/ledger/README.md)、[密钥](src/internal/keys/README.md)、[Streams 适配器](src/adapters/loro-streams/README.md)、[文档](src/internal/content/README.md)（英文）。

## 应该读的文档

- **协议**：[白皮书](../../specs/e2ee/whitepaper.zh.md)、[E2EE Spec 索引](../../specs/e2ee/README.md)、[基础 Spec](../../specs/e2ee-foundations.zh.md)、[原子移除](../../specs/e2ee/atomic-removal.zh.md)、[发布者密钥可恢复性](../../specs/e2ee/publisher-key-recoverability.zh.md)。
- **决策记录**：[当前决策](../../.agents/notes/implemented/architecture/2026-10-15-e2ee-current-decisions.zh.md)、[未定合同](../../.agents/notes/proposed/architecture/2026-10-15-e2ee-open-contracts.zh.md)、[服务架构](../../.agents/notes/implemented/architecture/2026-10-16-e2ee-core-service-architecture.zh.md)。
- **本包**：[架构](docs/architecture.zh.md)、[服务](docs/services.zh.md)、[流程](docs/workflows.zh.md)、[公开接口](docs/surface.zh.md)、[后端指南](docs/backend-guide.zh.md)。

## 常见问题

**需要 Convex 或 Lody Cloud 吗？** 不需要。你需要一个支持条件追加的账本日志（Loro / Durable Streams 开箱可用）、一个密钥邮箱和一个暂存存储，可以用任何技术栈实现：见[后端指南](docs/backend-guide.zh.md)。

**服务器能看到什么？** 只有元数据：标识符、纪元号、大小、时间，以及明文的签名账本（成员、角色、设备与公钥）。永远看不到密钥或文档明文。见[完整清单](../../specs/e2ee/whitepaper.zh.md#13-元数据服务端可见的内容)。

**新设备如何拿到密钥？** 新设备通过一条签名账本记录被接纳；已有设备在账本中看到它后，由 `KeyDistributor` 通过邮箱给它发送信封；新设备执行 `KeyReceiver.fetchAndInstall`。

**如何加密文档？** 通过 Streams 同步 Loro 时，把 `streamsDocumentBinding` 作为文档的载荷保护；其他情况使用 `sealDocument` / `openDocument`。见[流程](docs/workflows.zh.md#文档)。

**如何换代密钥或移除成员？** `EpochPublisher.publish()` / `publishRemoving(membershipId)`，撤销自己的另一台设备用 `publishRevokingDevice(deviceId)`。移除与换代在同一条签名记录中完成，新纪元密钥从不发给被移除的成员或设备，因此它们无法读取用新密钥封装的内容。写入者首次验证到新纪元后若尚未拿到新密钥，最多 15 分钟内仍可用自己持有的最新旧密钥封装；尚未看到该记录的写入者也仍使用旧密钥。旧密钥持有者若取得这些帧，仍能解密。CAS 结果未知时，会直接续用匹配的已保留提交，而不是重新 staging（[待发布恢复](../../.agents/notes/implemented/bug-fix/2026-10-28-e2ee-pending-publication-recovery.zh.md)）。

**设备在操作中途崩溃怎么办？** 每个持久化流程在发送之前保存要发送的原始字节。重启后调用 `resume` / `flush…`，会重试同样的字节，不会重新签名。

**如何防止回滚？** `VerifiedLedger` 持久地钉住最新验证过的检查点，并拒绝任何不包含它的视图。

**密钥存放在哪里？** 已安装的密钥材料由 `InstalledEpochKeys` 持有；未发布的换代密钥在 `EpochPublisher` 中由 `CandidateProtector` 保护；`EngineKeyringSync` 只把已安装密钥复制到本机原生引擎。已安装密钥块由你的 `KeyProtector` 保护、由 `InstalledKeyStore` 存储；调用方拿到的是必须释放的不透明密钥。

**所有设备都丢失了怎么办？** 密钥保存在加密 vault（恢复文件、passkey 或密码）中的恢复设备可以接纳新的个人设备：`E2eeWorkspace.restoreFromRecovery`。见[流程](docs/workflows.zh.md#恢复)。

**有后台循环吗？** 没有。每个操作都是有限的，分页操作会返回 `next` 提示，何时调用由应用安排。

**一次调用可能返回哪些错误？** 方法签名列出具体错误类型，JSDoc 说明行为和所有权；每个流程导出完整的失败联合类型（如 `ReceiveFailure`）。按文档中的 tag、`reason` 或协议 `code` 分支处理。部分错误保留适配器的原始 `cause` 供本地诊断，不能直接展示或导出。

**如何测试我的集成？** 使用 SQLite 适配器、参考邮箱（`makeSqliteKeyMailbox` + `referenceKeyMailbox`），并参考 `test/` 中的测试。Lab 会端到端复现协议攻击。

## 检查

```sh
pnpm --filter @lody/e2ee-core typecheck
pnpm --filter @lody/e2ee-core test        # 包含公开文档测试
pnpm --filter @lody/e2ee-core check:docs  # 公开导出、命名空间与 service 成员
```

测试使用固定的合成向量、真实 SQLite、真实 P-384、ML-DSA-65、X-Wing HPKE 和子进程。`test/generate-*.py` 用于重新生成合成向量，但[账本冻结](INVARIANTS.md)后绝不重新生成 `ledger-v2-vector.json`。`ledger-rejections-v1-vector.json` 在该链之后追加记录，每条只违反 formats-v1 §2–§4 的一条规则；新增账本规则时在此补用例，并把文件复制到 loro-repo，那边的 Rust 测试运行同一份字节。`pq-boundary-vector.json` 收录公开的 ML-DSA-65、ML-KEM-768 与 P-384 边界用例，由 `test/select-pq-boundary-vectors.py` 选取。


Streams 适配器与 Lab 使用当前 workspace catalog 版本。Node 宿主可共用
[node-custody](docs/surface.zh.md) 保管实现，并分别提供经过核对的系统包装器。


浏览器曲线能力由 `@lody/e2ee-core/adapters/browser-crypto` 提供：
`importBrowserDevice` 导入独立的原始 32 字节 Ed25519 与 X-Wing 种子，返回由 Scope 持有的
传输公钥、仅限原生传输使用的种子交接和不透明 X-Wing 句柄；它不签名。它不提供持久保护、设备批准或运行时启用。

IndexedDB 适配器保存账本起点/后缀、pin、提交结果及配对/审批/claim 原件；
独立客户端数据库保留安装与密钥/快照 journal，browser-custody 提供不可导出的 AES-GCM 保护。审批验证与网络编排仍归宿主。

`@lody/e2ee-core/adapters/browser-custody` 提供写者互斥、持久 KEK 与包装原件；不授予设备权限。详见[服务说明](docs/services.zh.md#浏览器保管与安装)。

```sh
pnpm --filter @lody/e2ee-core test:browser-custody
```

可选 [`@lody/e2ee-client`](../e2ee-client/README.zh.md) 通过这些端口组合个人设备审批、
打开、收钥、管理与 RPC；公开审批分页证据和加密 RPC 原件使用稳定客户端存储，
store 仍不授予权限。这不启用产品 runtime 装配或原生移动端保管。

Owner 个人设备可通过 `EpochPublisher.publishAbandoning(baseEpoch)` 从持有的旧代钥恢复不可用代次；须先声明能力 2。见[控制面可用性](../../specs/e2ee/control-plane-availability.zh.md)。
