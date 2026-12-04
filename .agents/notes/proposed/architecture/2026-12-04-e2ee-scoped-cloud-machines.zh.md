# E2EE 低权限托管云端机器（capability 3）

Status: proposed
Translation: current

[English](2026-12-04-e2ee-scoped-cloud-machines.md)

## 摘要

平台托管的云端机器运行在服务端管理的计算环境中，容器内没有 OS 钥匙串。若在 E2EE 工作区直接沿用现行普通机器（`kind = 1`），会把工作区组织密钥 `K_e` 与全部历史交给平台，使被攻破的云机能够反向签发执行意图控制用户本地设备，并把团队云机的生命周期与配额错误地绑定在单个成员身上。本提案首先核对白皮书 0.21、`formats-v1` 与现有代码，确认支持低权限云机无需修改任何 v1 字节布局（冻结前停止与高版本规范规则已通过 #3806 与 #3813 落入 `main`，对应运行时实现正由 3a-R 在 #3802 中推进并列为冻结前待验收项）；随后给出冻结后通过 `capability 3` 增量引入的设计方案，定义工作区归属的 `kind = 3`（`scoped_machine`）设备类型，实现零组织密钥、硬单向跨机控制、经不依赖 `K_e` 的密封授权信箱投递的按对话显式授钥、精确区分流 ID 与 HKDF 加密资源名的授钥表、复用内容帧 v1 `additionalData` 绑定 `grantId` 的防重放写入、面向 `kind = 3` 的 `tag 12` 原子撤机换代与原地换钥时由账本推导的通道 `docEpoch`、严格 15 分钟新鲜度以及设备绑定的工作区级凭证。capability 3 首版采用最简单稳妥的保证——沿用白皮书 0.21 既有的旧纪元历史重放规则（在保持跨换代共享 Loro 会话正常重放的同时，将写入严格限定于已授权纪元/资源/`grantId`），并推迟按会话的 `docEpoch` 撤权——同时把更强方案（隔离云机写入到独立子文档，或按授权异步关闭）及其取舍列为 owner 可选决策。本方案尚处于提案阶段，所有格式与运行时均未实现；在 capability 3 上线之前，E2EE 工作区不得接入平台托管云机。

## 背景

Lody 正在引入平台托管的云端机器，运行在平台托管的基础设施上，整盘持久化在云端，容器内没有硬件背书的 OS 钥匙串。若在加密工作区直接沿用[白皮书 0.21](../../../../specs/e2ee/whitepaper.zh.md)与 [formats-v1](../../../../specs/e2ee/formats-v1.zh.md) 的普通机器模型（`kind = 1`），会破坏三项核心安全与治理前提：

1. **组织密钥 `K_e` 暴露。** 在 v1 下，账本内所有活跃设备都会收到 `K_e` 与历史包（`historyPacket`）。一旦云机持有 `K_e`，平台基础设施在技术上就能解密整个工作区所有其他设备的对话与历史。
2. **反向控制风险。** `authorizeMachineExecution`（`packages/e2ee-core/src/internal/machine-sharing.ts`）允许非 Guest 的活跃设备（含 `kind = 1` 机器）作为发起方请求执行，同成员的机器甚至无需共享策略。云机一旦被攻破，就能反向控制用户本地电脑或团队机器。
3. **归属权与配额错配。** `kind = 1` 机器绑定单一 `membershipId`：开通者离职会连带撤销团队云机；其他管理员无法接手运维或更新共享策略；云机重建还会消耗个人在 capability 2 下的 `32 活跃 / 128 累计` 配额，满额后甚至会锁死个人恢复设备 `R`。

明文工作区不受上述 E2EE 约束限制。

## 第 1 部分：冻结前检查（v1 冻结就绪度）

逐条对照 `specs/e2ee/whitepaper.zh.md`（0.21）、`specs/e2ee/formats-v1.zh.md` 与 `packages/e2ee-core` 后，结论是：**任何 v1 字节布局均无需修改**。冻结前的规则文字澄清已通过 #3806 与 #3813 合入 `main` 的 `formats-v1`；高版本快照/清单/保留状态映射为 `upgrade-required`、宿主持久化停止及重启后的停止行为正由 3a-R 在 #3802 中实现，列为**冻结前待实现的验收项**，而非已完成前提。

### 1.1 能力门控与持久化停止状态阻止 `K_e` 泄露

- **单调声明与失败即停。** `packages/e2ee-core/src/internal/ledger/policy.ts` 的 `declareCapabilities` 仅允许 Owner/Admin 的活跃个人设备追加 `[9, [3]]`；任何 `SUPPORTED_CAPABILITIES` 不含 `3` 的验证器都会立即返回 `upgrade-required`，既不跳过记录，也不继续重放。
- **全入口一致门控。** `formats-v1` 要求全量重放、快照/检查点加入（§7.1、§7.2）与本地保留状态恢复（§8.2）在遇到更高的快照/清单/保留版本（`> 7`）或任何不支持的能力时，一律返回 `upgrade-required`（不得报 `unknown-version`），并在计算任何派生状态、`stateDigest` 或密钥收件集合之前进入 §4.5 的持久化停止状态。
- **杜绝向 `kind = 3` 误发 `K_e` 或在旧纪元继续加密。** 收件人公钥只来自已验证账本，停下的 v1 客户端根本不会获知 `kind = 3` 的加密公钥。由于补发信封不是账本 CAS 追加，真正的防线是 §4.5 的持久化停止状态（同时停下入站授权/发钥，以及出站内容加密、意图签发、RPC 请求、`rpc-secret` 信封、会话分享投递和进行中的轮次——防止旧视图看不见声明之后的“撤销 + 换代”而持续用旧纪元加密）和宿主基于已验证账本的收件集合检查（`formats-v1` §4.5、§4.6）。

### 1.2 内容帧 v1、精确资源映射与 `additionalData`

- **按资源派生子密钥已就绪。** 在 `formats-v1` §11.2（`packages/e2ee-core/src/internal/foundation/content-format.ts`）中，规范文档上下文为：
  ```text
  D = genesis(32) || orgEpoch(u32be) || docEpoch(u16be) || u16be(len(resource)) || resource
  ```
  文档类用途（`1=doc-update`、`2=doc-snapshot`、`3=flock-update`、`4=flock-snapshot`、`10=roost-update`）以 `K_e` 和 `info = "lody-document-key/v1\0" || D` 经 HKDF-SHA-256 派生 32 字节 `docKey`；非文档用途（`8=rpc-request`、`9=rpc-response`）以 `info = "lody-content-key/v1\0" || D || purposeCode` 分别派生独立的 32 字节子密钥。HKDF 单向不可逆，封装派生子密钥不会泄露 `K_e`。
- **流 ID 与 HKDF 加密资源名分离。** 现有代码（`packages/shared/src/workspace-streams-content.ts`、`packages/shared/src/loro-streams-routing.ts`、`packages/shared/src/preview-comment-types.ts`、`packages/loro-streams-rpc/src/e2ee-resource.ts`）中，每个逻辑房间的 HKDF 加密 `resource` 与 Loro Streams `streamId` 并不相同（例如会话文档 `{w}:s:{s}` 的加密资源名是 `doc:session-{s}`，预览评论 `{w}:pc:{s}` 是 `doc:preview-comment-{s}`，Roost 流 `{w}:sh:{s}` 是 `roost:{w}:sh:{s}`，Flock 带 `flock:` 前缀，RPC 回复流按请求设备命名为 `{w}:e2ee-rpc:res:<requesterDeviceIdHex>`）。授钥对象必须绑定精确的 HKDF `resource`（见 §2.3 表）才能与真实客户端互通。附件已由逐文件随机密钥保护（`packages/shared/src/encrypted-attachment.ts`）。
- **零字节改动绑定 `grantId`（不覆盖既有 SDK `additionalData`）。** `formats-v1` §11.2 已内置可选的外部绑定 `additionalData`（`0..1024 B`），同时进入 AEAD AAD（`lody-content-aad-bound/v1\0`）与设备签名（`lody-content-signature-bound/v1\0`）。由于 Roost 等传输层已用 `additionalData` 认证 51 字节的 `lsce::envelope_aad`，capability 3 定义一种同时承诺 `grantId(16)` 与原 SDK `baseAdditionalData` 的复合编码（见 §2.3），由外层流信封携带 `scopedGrantId` 供读端验签前重建——内层 `ContentFrameV1` 字节布局完全不变。
- **`docEpoch(u16be)` 支持原地换钥时的通道轮换。** `docEpoch` 已进入 `D`（HKDF）与 `HeaderPrefix`（AEAD AAD 和设备签名），v1 固定为 `0`（`unsupported-document-epoch`）。capability 3 在原地换钥时用账本推导的 `docEpoch` 自动轮换 `MachineFlock` 与 RPC 通道密钥，无需额外登记表。按会话的 `docEpoch` 撤权推迟至 capability 3 首版之后。

### 1.3 账本、状态摘要与快照演进

- **`kind = 3` 采用专用叶子形式（v1 无需任何预留）。** `formats-v1` §6.2 已按 `kind` 区分 `DeviceLeaf`。capability 3 在 `[9, [3]]` 声明位置之后启用不含 `membershipId` 的 `kind = 3` 专用叶子编码，并升级至 `stateDigestVersion = 2` 与 `SnapshotV8`，v1 无需预留任何哨兵或字段。
- **兼容启用前的 v1 合法历史。** v1 合法允许撤销本地 `kind = 1` 机器后以相同 `machineId` 重新准入（`formats-v1` §6.2）。capability 3 保留 `[9, [3]]` 之前的合法历史（不阻碍旧工作区升级），仅对 `[9, [3]]` 之后的新绑定强制跨种类 `machineId` 唯一性（见 §2.1 与待决项）。

### 1.4 配额与 4,096 活跃设备上限

- **capability 2 的 `32 / 128` 个人上限不改。** `kind = 3` 归属工作区，不消耗任何成员的个人配额，也不会锁死恢复设备 `R`。
- **4,096 上限约束持钥活跃设备。** `packages/e2ee-core/src/host/staging.ts` 将 `EpochStagedGroupDto.envelopes` 限制为 `4,096`，因为每台持钥活跃设备每次换代都需要一个 X-Wing 信封。`kind = 3` 不收 `K_e` 信封，不占暂存名额，在 capability 3 下使用独立的工作区级配额。

### 1.5 上线前的产品规则

在 capability 3 实现、审计并启用之前，**E2EE 工作区不得接入平台托管云机**（用 `kind = 1` 接入等价于把 `K_e` 交给平台）。明文工作区不受此限制。

---

## 第 2 部分：capability 3 设计

### 2.1 账本模型（`kind = 3`，`scoped_machine`）

**要保证什么：** 所有成员都能从已验证账本独立核验云机身份及其零 `K_e` 属性，云机治理归属工作区 Owner/Admin 而非单个成员，且撤销与换钥的读取截止边界如实、可证明。

- **启用：** Owner/Admin 的活跃个人设备（`kind = 0`）通过 `[9, [3]]` 单调声明，仅对声明位置之后生效。
- **准入与原地换钥（`tag 4`，`kind = 3`）：**
  - 布局：`[4, 3, keyBundle, possessionDigest(32), machineId(bstr 1..256), replaces(deviceId(32) | null)]`。
  - 签名者必须是 `owner` 或 `admin` 的活跃个人设备（`kind = 0`）。
  - **启用后的双向跨种类 `machineId` 唯一性（保留 v1 历史）：** `[9, [3]]` 之前已有的合法纯 `kind = 1` 历史原样保留；在 `[9, [3]]` 之后**双向**强制查重：
    - 任何新 `kind = 3` 准入（`replaces == null`）必须拒绝账本中曾用于（活跃或历史）任意 `kind = 1` 或 `kind = 3` 的 `machineId`；
    - 任何新 `kind = 1` 准入（`replaces == null`）也必须拒绝账本中曾用于（活跃或历史）任意 `kind = 3` 的 `machineId`（堵住反向漏洞：初代 `kind = 3` 经 `tag 5` 撤销、工作区尚未换代前，同 ID 的新 `kind = 1` 会复用相同 `(orgEpoch, 0)` 通道密钥，导致旧云机解开新本地机流量）。
    *（备选方案：为 `kind = 3` 通道资源单独设立命名空间，见待决项 9。）*
  - **原子原地换钥与 16 位 `channelDocEpoch` 上限：** `replaces != null` 时，被替换设备必须是同一 `machineId` 的活跃 `kind = 3` 设备；原子换钥保留 `generationId`、递增 `replacementCount` 且不增加活跃计数。因 `docEpoch` 为 `u16be`（`0..65,535`），`replacementCount` 绝不可回绕：当 `replacementCount == 65,535` 时，拒绝继续原地换钥（`invalid-operation` / `device-quota-exceeded`），管理员须撤机并建立新的 `machineId` 身份。
  - 严格 `KeyBundle` 校验（`formats-v1` §3.1，含 `transportPublicKey` 严格 Ed25519 校验）与全局分量公钥唯一性（§3.3）不变。
- **撤销、驱逐与如实的读取截止语义（`tag 12` 与 `tag 5`）：**
  - 因派生子密钥的 `D` 中不含 `deviceId`，被撤销或换钥云机手里的子密钥在 `K_e` 换代或 `docEpoch` 推进前仍能解密对应密文。
  - **默认原子撤机换代（`tag 12`）：** capability 3 允许任意 `owner`/`admin` 的活跃个人设备（`kind = 0`）对活跃 `kind = 3` 目标签发 `tag 12`（`revokeDeviceAndPublishEpoch`），在撤机的同时原子发布 `K_{e+1}`。
  - **软撤销（`tag 5`）：** 任意 `owner`/`admin` 的活跃个人设备可通过 `[5, targetDeviceId]` 撤销 `kind = 3` 目标；`tag 5` 保留 `epoch.rotationRequired = true`（与 v1 一致）。
  - **撤机后读取截止（明确由 owner 选择，待决项 1）：** 按[白皮书 0.21](../../../../specs/e2ee/whitepaper.zh.md)（138–140 行），已看见新代次但尚未装好 `K_{e+1}` 的个人设备仍可继续用旧代写最多 15 分钟（从首次核验换代起计）。因此给出两个明确选项：
    - **选项一（最简首版，保留 15 分钟旧代宽限）：** 将撤机保证如实收窄为“旧机读不到用新代次 `K_{e+1}` 封装的内容”；在写端 15 分钟旧代宽限内写出的内容，被复制的旧卷仍可能解密。
    - **选项二（更强隔离）：** 规定写端核验到 `kind = 3` 撤机后立即停用旧密钥，拿不到 `K_{e+1}` 时把草稿留在本地，以离线和弱网时的可用性换取已同步设备的即时读取截止（尚未同步撤机记录的离线设备仍受自身新鲜度窗口约束）。
  - **原地换钥的通道密钥与会话密钥：** 原子换钥（`replaces != null`）时，`MachineFlock` 与 `rpc:*` 的通道 `docEpoch` 由账本确定性推导为该 `generationId` 内的替换次数 `channelDocEpoch = replacementCount`（0、1、…），被复制的旧卷无法解密后续任务与注入的 Role/MCP 配置。已交付的会话密钥在下次 `K_e` 换代前仍在 `(orgEpoch, 0)` 下有效；原地换钥**不在本地迁移**会话密钥（换钥后须重新授予新 `deviceId`，怀疑卷泄露时应配合一次 `K_e` 换代；见待决项 1）。
- **排除出组织密钥收件集合：** `kind = 3` 永久排除在换代暂存（`tag 7 / 8 / 11 / 12`）与纪元密钥补发队列之外。
- **持有证据与 VM 加入锚点：**
  - 新增域 `lody-e2ee/possess-scoped/v1\0`，正文为 `[genesis, 3, keyBundle, machineId, provisioningId, expiresAt]`，由云机双签（`deviceSignature` + `controlSignature`）。`kind = 3` 本身即在批准界面上密码学地标识其为平台托管云机，`provisioningId` 与 `expiresAt` 将证据绑定到具体一次开通。
  - 将 VM 的加入锚点（Owner/Admin 签名的准入记录哈希 + 检查点锚点）定义为 0.21 第 5 阶段五条加入路径之外的第六条入口路径。
- **检查点（`tag 13`）：** 禁止 `kind = 3` 签名 `tag 13`，使云机对账本彻底零写权。
- **摘要与快照演进：** 在 `[9, [3]]` 之后的位置，检查点承诺 `stateDigestVersion = 2`（不含 `membershipId`、携带 `generationId` / `replacementCount` / `machineId` 的 `kind = 3` 专用叶子），快照升级为 `SnapshotV8`。

### 2.2 执行、分叉处理与写权

**要保证什么：** 被攻破的云机无法跨机控制任何其他设备、无法被 Guest 唤醒或触发、无法在过期账本上执行、截止后的实时新写入会被拒绝，且无法向白名单与 `grantId` 绑定之外的资源或用途写帧。

- **单向跨机控制硬约束（`authorizeMachineExecution`）：**
  - **跨机控制一律禁止：** 硬拒绝 `kind = 3` 作为任何跨机 `ExecutionIntent`、Machine RPC 请求（用途 `8`）或跨机定时任务的发起方。
  - **自指的 `kind = 2` 机器输入与定时任务：** 本地 CLI 的会话收件箱、声明式工作流、编辑重发与会话内自动化会签发目标为自身 `machineId` 的 `ExecutionIntent` `kind = 2`（`machineInput`）。由 owner 在待决项 7 二选一：仅允许目标为自身 `machineId` 且位于活跃 `read-write` 会话内的 `kind = 2`，或首版全面禁用。工作区级**定时任务**（`{workspaceId}:sr`、`ExecutionIntent` `kind = 3`）在 capability 3 首版**一律关闭**。
  - **允许的控制方：** 工作区内活跃 `owner`、`admin`、`member` 的活跃 `personal`（`kind = 0`）或本地 `machine`（`kind = 1`）设备；硬拒绝 `guest`、`recovery`（`kind = 2`）与其他 `kind = 3`。托管端唤醒入口与 `authorizeMachineExecution` 双重拒绝 `guest`。
- **发送任务与秘密前的调用端校验（P1-5）：**
  - 由于 `kind = 3` 在准入时即持有自身机器通道密钥，调用方客户端在经由 `MachineFlock` 或 RPC 封装发送任何会话任务载荷、Role 提示词或 MCP 配置**之前**，必须先核对当前活跃的 `(sessionId, granteeDeviceId, grantId, access)`。
  - **凭据限权：** `rpc-secret` 会在 VM 上解出明文；任何能够操作其他设备或管理工作区的长期 bearer 凭据（`packages/shared/src/mcp-authentication.ts`）均**不得**注入 `kind = 3`，注入云机的 MCP 凭据必须改为限权委托凭据或明确排除。
- **工作区级共享策略与历史管理员信任假设（P1-6）：**
  - `OrgMachineSharingPolicyV1` 由任意 `owner`/`admin` 的活跃个人设备（`kind = 0`）用**复合控制签名**签发，绑定 `(workspaceId, genesis, machineId, generationId)`，存放在 `MachineFlock` 或纳入默认通道密钥集的专用策略资源（待决项 6）。多名 Admin 并发修改采用单调 `revision` + `previousDigest` CAS 解决。
  - **历史管理员的信任假设：** 管理员降级后仍持有原私钥，单靠 `revision + previousDigest` 无法向新加入的机器证明策略是在降级前签发的。与[机器共享规范](../../../../specs/e2ee/machine-sharing.zh.md)（43–58 行）一致，capability 3 首版明确依赖托管端在 CAS 提交时核验当时签名者资格并提供最新已提交策略（更强选项为将策略摘要锚定进账本/检查点，见待决项 6）。
- **分叉声明冲突：** 工作区归属的 `kind = 3` 将分叉冲突暂停权从单一 `ownerMembershipId` 改为任意 `owner`/`admin` 成员实例，由 Owner/Admin 个人设备解决。
- **严格 15 分钟新鲜度：** 取消[后端故障期间执行新鲜度](../../../../specs/e2ee/execution-freshness-outage.zh.md)中的 4h/24h 离线宽限，云机已验证账本新鲜度超过 15 分钟即闭门拒绝。
- **禁止客户端代签绕过：** 客户端不得把 `kind = 3` 产生的内容重新签名写入 `kind = 3` 无权写入的资源（如 `{workspaceId}:meta` 或 `WorkspaceFlock`）。

### 2.3 资源映射、显式授钥协议、信箱、登记表与写权限截止

**要保证什么：** 授钥资源名与真实客户端加密资源完全一致；子会话授权不连带泄露父级文件索引；换代后续期不死锁；`read-only` 不能写入；实时写权限在截止时结束，历史重放沿用白皮书 0.21 既有让步（更强隔离方案见待决项 10）。

#### 逻辑房间、流 ID、HKDF 加密资源名、用途与令牌范围对照表（P1-1、P1-2）

令 `w = workspaceId`、`s = sessionId`、`m = machineId`、`m_b64 = unpadded-base64url(utf8(m))`：

| 逻辑房间 | Loro Streams `streamId` | HKDF 加密 `resource`（`formats-v1` §11.2） | 允许的 `kind = 3` 写用途 | `kind = 3` 令牌范围 |
| --- | --- | --- | --- | --- |
| MachineFlock | `{w}:mf:{m}` | `flock:{w}:mf:{m}` | `3`（`flock-update`）、`4`（`flock-snapshot`），匹配 `(orgEpoch, channelDocEpoch)` | 读写（仅自身机器） |
| 机器 RPC 请求 | `{w}:e2ee-rpc:req:{m_b64}` | `rpc:{m_b64}` | *（只读；禁止写用途 `8`）* | 只读（仅自身请求流） |
| 机器 RPC 回复 | `{w}:e2ee-rpc:res:{requesterDeviceIdHex}` | `rpc:{m_b64}` | `9`（`rpc-response`），匹配 `(orgEpoch, channelDocEpoch)` | **按已授权待处理请求绑定写权**（绝不给 `res:*` 通配写权） |
| 会话文档 | `{w}:s:{s}` | `doc:session-{s}` | `1`（`doc-update`）、`2`（`doc-snapshot`） | 按授权给只读或读写 |
| Roost 会话历史 | `{w}:sh:{s}` | `roost:{w}:sh:{s}` | 仅 `10`（`roost-update`，无快照） | 按授权给只读或读写 |
| 预览评论 | `{w}:pc:{s}` | `doc:preview-comment-{s}` | `1`（`doc-update`）、`2`（`doc-snapshot`） | 按授权给只读或读写 |
| Code Collab 文件索引*（独立共享资源）* | `{w}:fi:{ownerSessionId}`、`{w}:fis:{ownerSessionId}` | `flock:{w}:fi:{ownerSessionId}`、`{w}:fis:{ownerSessionId}`（均带 `flock:` 前缀） | `3`（`flock-update`）、`4`（`flock-snapshot`） | **子会话默认省略**；仅在用户显式单独批准共享父索引时授予 |

- **父级文件索引隔离规则（P1-2）：** 子会话的 `ownerSessionId` 解析为 `parentSessionId`（`apps/cli/src/lib/message-handler.ts`），若随子会话一起授出，云机会看到共享文件树甚至改写其他会话共用的索引。只批准子会话时必须默认省略 `fi:`/`fis:`，仅当用户显式单独批准父级共享索引（或改用真正按子会话隔离的索引）时才授予；签名授权明确列出用户批准的会话及额外共享资源。
- **硬排除的全局资源**（绝不授钥、绝不发令牌）：`{w}:meta`（`resource: "meta"`）、`WorkspaceFlock`（`{w}:wf` / `flock:{w}:wf`）、`{w}:shortcut-index`（`flock:{w}:shortcut-index`）、`{w}:sr`（`flock:{w}:sr`）及未授权会话。

#### 密封授钥对象（`ScopedKeyGrantV1`）、信箱与登记表先后关系（P1-3、P1-4）

- **授权方规则：** 只有活跃的**个人设备（`kind = 0`）**可以签发、续期或关闭授权（禁止 `kind = 1` 本地机器、`guest`、`recovery` 与 `kind = 3`）。原授权方或任意活跃 Owner/Admin 的 `kind = 0` 个人设备均可关闭授权。
- **授权正文**（规范 CBOR，拆分机器通道授权与会话授权，使 `sessionId` 显式进入签名）：
  ```text
  ScopedChannelGrantBodyV1 = [
    1,                // grantVersion = 1
    1,                // grantKind = 1（机器通道）
    genesis,          // bstr(32)
    grantId,          // bstr(16)
    grantorDeviceId,  // bstr(32)（须为活跃 kind = 0）
    granteeDeviceId,  // bstr(32)（须为活跃 kind = 3）
    granteeMachineId, // bstr(1..256)，严格 UTF-8
    orgEpoch,         // uint (u32)
    expiresAt,        // uint（Unix UTC 毫秒）
    ledgerPosition,   // uint (u64)
    ledgerHead,       // bstr(32)
    entries,          // array(1..N) of [hkdfResource(tstr), purposeScope(uint), docEpoch(u16), keyCheck(bstr(32))]
  ]

  ScopedSessionGrantBodyV1 = [
    1,                // grantVersion = 1
    2,                // grantKind = 2（会话）
    genesis,          // bstr(32)
    grantId,          // bstr(16)
    grantorDeviceId,  // bstr(32)（须为活跃 kind = 0）
    granteeDeviceId,  // bstr(32)（须为活跃 kind = 3）
    granteeMachineId, // bstr(1..256)，严格 UTF-8
    sessionId,        // tstr：显式绑定的已批准会话 ID
    orgEpoch,         // uint (u32)
    access,           // uint（0 = summary-only，1 = read-only，2 = read-write）
    expiresAt,        // uint（Unix UTC 毫秒）
    ledgerPosition,   // uint (u64)
    ledgerHead,       // bstr(32)
    entries,          // array(0..N) of [hkdfResource(tstr), purposeScope(uint), docEpoch(u16), keyCheck(bstr(32))]
                      // （access == 0 时必须为空；access in {1, 2} 时至少 1 条会话自身资源：
                      //  doc:session-{s}、roost:{w}:sh:{s}、doc:preview-comment-{s}）
    sharedEntries,    // array(0..M) of [hkdfResource(tstr), purposeScope(uint), docEpoch(u16), keyCheck(bstr(32))]
                      // （access == 0 时必须为空；单独批准的共享资源，如父级 fi:/fis:）
  ]
  ```
  其中 `entries` 与 `sharedEntries` 按 `(hkdfResource, purposeScope, docEpoch)` 严格升序，强制上述资源白名单，填入精确 HKDF `resource`（非原始流 ID），并绑定 32 字节校验值 `keyCheck = SHA-256("lody-e2ee/scoped-subkey-check/v1\0" || genesis || hkdfResource || purposeScope || orgEpoch || docEpoch || subkey)`。当 `access == 0`（`summary-only`）时，`entries` 与 `sharedEntries` 均为空、不密封任何子密钥，且该授权**换不到原会话（`s:`、`sh:`、`pc:`、`fi:`、`fis:`）的任何读写 Loro Streams 令牌**——它仅用于满足调用端发送交接摘要前的 `sessionId` 授权核验（§2.2）。接收方同时按新鲜度与分叉规则核验 `(ledgerPosition, ledgerHead)`。
- **密封载荷与信封签名：** 当 `entries` 或 `sharedEntries` 非空时，使用 `XWingSealedBox`（`formats-v1` §19.1，`info = "lody-e2ee/scoped-key-grant/v1\0"`，`aad = encodeCbor(grantBody)`）密封按 `entries` 继以 `sharedEntries` 顺序拼接的 32 字节子密钥（`access == 0` 时为空字节），由 `grantorDeviceId` 以 ECDSA-P384（`96 B`，low-S）对 `"lody-e2ee/scoped-key-grant/v1\0" || encodeCbor(grantBody) || sealedBox` 签名。
- **首次授予已有会话时的旧历史可见范围（P1-4，待决项 2）：** 授予跨越旧 `orgEpoch`（且 Roost 禁止快照）或在当前 `orgEpoch` 中已有授权前历史的会话时，由 owner 在三种可兑现做法中明确选择：（a）显式选择包含哪些历史 `orgEpoch`（每个所选代次签发一条 `ScopedKeyGrantV1`，并明确授予当前代次也会暴露同代授权前密文）；（b）**摘要模式**（签发 `access = 0`、不含任何密钥条目且换不到原会话读写令牌的 `ScopedSessionGrantBodyV1`，仅经机器通道发送交接摘要）；或（c）**需要连续读写时的独立交接后密钥**（为交接后的内容启用独立密钥边界或新会话流，并明确首份快照包含哪些用户选定历史，使原旧密钥下的交接前密文保持不可读）。
- **登记表与信箱的严格先后顺序（P1-3）：**
  - 授权经由不依赖 `K_e` 的后端密封信箱（按 `(genesis, granteeDeviceId)` 索引）投递，彻底消除换代续期死锁；准入与原地换钥时立即投递初始通道授权。
  - **先登记、再允许领取（按 `grantId` 幂等）：** `kind = 0` 授权方必须先在成员可读、云机不可读的授权登记表（如 `WorkspaceFlock`）持久化可核验的授权记录并提交签名公开元数据，信箱之后才允许云机领取密封的 `ScopedKeyGrantV1` 信封；审计记录区分“已授权”与“已领取”。
  - 续期必须重查会话、授权方与接收设备的当前资格。若 owner 决定首版允许 `read-only` 不进登记表，则审计与自动续期承诺同步收窄为仅覆盖 `read-write` 授权。

#### `grantId` 帧绑定、写入历史一致性与剩余风险（待决项 10）

- **同时承诺原 SDK 认证数据与 `grantId` 的复合 `additionalData`（保留 Roost、内层 `ContentFrameV1` 与无钥网关契约）：** `kind = 3` 写入已授权会话的每条内容帧必须向 `ContentFrameV1`（§11.2，内层字节布局不变）传入如下复合 `additionalData`：
  ```text
  ScopedFrameAdditionalData =
    "lody-e2ee/scoped-grant-aad/v1\0" (30 B)
    || grantId(16)
    || u16be(len(baseAdditionalData))
    || baseAdditionalData
  ```
  其中 `baseAdditionalData` 为房间既有的 SDK 认证数据（如 Roost 的 51 字节 `lsce::envelope_aad`，无则为空；总长 `48 + len(baseAdditionalData) <= 1,024 B`）。外层流信封在 `ContentFrameV1` 字节旁携带 `scopedGrantId`（`16 B` / 32 位 hex）。**网关与读端分工：**
  - **无密钥托管网关**（保留[白皮书](../../../../specs/e2ee/whitepaper.zh.md)第 279 行无钥契约，不持有任何内容或会话密钥）：根据 `scopedGrantId` 与 `baseAdditionalData` 重建 `ScopedFrameAdditionalData`，验证 `ContentFrameV1` 的 ECDSA-P384 设备签名，并核对后端可见写授权元数据与资源/用途白名单。
  - **持有会话子钥的客户端读端**：重建 `ScopedFrameAdditionalData`，验证 `ContentFrameV1` 设备签名与下文授权规则，再使用会话子钥验证 **AEAD 标签**并解密。
  篡改 `scopedGrantId` 会同时破坏签名与 AEAD 校验，且旧授权期间留下的帧无法在同代次重新授权后被重放。
- **复合签名读写通知（`ScopedWriteGrantNoticeV1`）：** 签发 `read-write` 会话授权（`access == 2`）时，授权方单独对 `encodeCbor(ScopedSessionGrantBodyV1)`（不含 X-Wing 密文）使用独立域 `"lody-e2ee/scoped-write-notice/v1\0"` 签发**复合控制签名**（`ML-DSA-65 + ECDSA-P384`），追加到只增、验签的集合中（忽略 CRDT 删除）。
- **为什么“换代记录带单个累积封口根”会破坏正常 Loro 重放：**
  - 执行换代或撤机（`tag 7 / 8 / 12`）的通常是 Owner/Admin 的某台设备，它多半**没有**打开或同步过云机写过的每个会话。若换代记录里的 `closedFramesRoot` 只覆盖这台设备自己接受过的帧，那么在**每次正常换代**时，未打开会话中的全部云机帧都会落出根外并被新设备判为 `unverified`。
  - 在 Lody 共享的 Loro 会话文档里，用户的新消息在因果关系上依赖此前的 agent 输出；经 `loro-crdt@1.19.1` 实测，跳过任意一条 `kind = 3` 帧会导致其后所有因果依赖的成员编辑在新设备上永远停在 `pending` 状态而无法重放（而从成员签名快照恢复时又会重新带回被跳过帧的效果，见[白皮书 §4.2](../../../../specs/e2ee/whitepaper.zh.md) 134–138 行）。
- **推荐的首版写入历史模型——方案 (a)（沿用[白皮书 0.21](../../../../specs/e2ee/whitepaper.zh.md) 约 138 行让步）：**
  - **实时接受：** 读端实时接受 `kind = 3` 会话帧的条件是：`scopedGrantId` 重建 `ScopedFrameAdditionalData` 且签名与 AEAD 校验通过；存在对应 `grantId` 的有效复合签名 `ScopedWriteGrantNoticeV1`（`access == 2`）；**强制 `frame.signerDeviceId == notice.granteeDeviceId`**；`(hkdfResource, purpose, docEpoch)` 逐项匹配 `notice.entries` 或 `notice.sharedEntries` 中的某一条，且 `frame.orgEpoch == notice.orgEpoch`；`frame.signerDeviceId` 在当前已验证账本中活跃、`frame.orgEpoch` 为当前代次、`notice.expiresAt` 未过期，且未收到该 `grantId` 的 `ScopedGrantCloseV1`。
  - **截止后历史重放（方案 (a)，推荐首版）：** 读端接受旧代次或截止后的 `kind = 3` 帧的条件是：`frame.signerDeviceId == notice.granteeDeviceId`，且签名者在该纪元、该资源上曾经存在一条有效的复合签名 `ScopedWriteGrantNoticeV1`（`access == 2`，匹配 `grantId`、`(hkdfResource, purpose, docEpoch)` 与 `orgEpoch`）——与 v1 对已撤销 `kind = 0/1` 设备旧纪元帧的规则完全一致（[白皮书](../../../../specs/e2ee/whitepaper.zh.md)约 138 行）。设备可以在本地把“核验到截止之后才首次收到的旧纪元 `kind = 3` 帧”标为 **`late`（迟到）** 仅作界面提示，但仍然并入 Loro 状态，确保依赖它的成员编辑始终可正常重放。
  - **方案 (a) 的显式剩余风险：** 由于 v1 不防托管端与被撤设备共谋补写（而在云机场景下运营方同时控制托管端与 VM），共谋的运营方可以往该 `kind = 3` **曾获 `read-write` 写权的资源、用途和纪元里补写 `kind = 3` 签名帧——包括显式关闭写授权、`tag 5` 撤机或原地换钥未推进组织纪元时，仍是当前纪元的情况**（并入当前纪元后还会改变用户当前看到的会话状态）。但它仍**无法**写入未授权会话、`read-only` 会话或新纪元（`K_{e+1}`），无法用旧帧冒用后续新授权（`grantId` 不匹配），无法伪造成员（`kind = 0/1`）签名，且**对组织密钥 `K_e`、会话密钥机密性与单向控制完全没有影响**。
  - 两种更强的方案——**(b) 隔离云机写入到独立子文档/流**与 **(c) 按授权异步关闭**——与方案 (a) 一并在待决项 10 中列出完整取舍。
- **按会话的 `docEpoch` 撤权（推迟）：** 推迟至 capability 3 首版之后；首版仅靠账本换代（`tag 12` / `tag 7`）撤销会话授权，靠账本推导的 `channelDocEpoch` 轮换原地换钥通道。

### 2.4 托管端与应用契约

- **设备绑定的工作区级凭证：** VM 访问托管后端只能使用绑定自身 `deviceId` 的工作区级凭证，绝不使用成员账号会话或旧 CLI token。
- **面向网关/令牌签发方的签名元数据：** 在登记表持久化之后随 `ScopedKeyGrantV1` 提交，供令牌签发方在不解密内容的前提下核验资格并精确签发只读/读写令牌。
- **`kind = 3` 的完整 Loro Streams 与传输范围：**
  - `{workspaceId}:ledger:{genesisHash}`（只读，用于 15 分钟新鲜度与意图校验）；
  - 自身 `granteeDeviceId` 的密封授权信箱（读/确认）；
  - 自身 `MachineFlock`（`{workspaceId}:mf:{machineId}`，读写）；
  - 自身 RPC 请求流（`{workspaceId}:e2ee-rpc:req:{m_b64}`，只读）、按已授权待处理请求绑定的 RPC 回复流写权（`{workspaceId}:e2ee-rpc:res:{requesterDeviceIdHex}`，绝不给 `res:*` 通配写权），以及基于已验证 `transportPublicKey` 的 iroh 直连；
  - 仅限自身的 presence 发布；
  - 按 §2.3 对照表授予的会话流（`s:`、`sh:`、`pc:`，以及仅在显式单独批准共享父索引时的 `fi:`/`fis:`）；
  - 仅限已授权会话的附件中继。
- **任务接收与持久化派发：** 只经由自身 `MachineFlock` 与 RPC/iroh 通道接收任务，不走 `{workspaceId}:meta`。
- **Role / MCP 按轮次注入：** 调用方客户端先核对当前会话授权（§2.2），在本地解析 Role 指令与限权 MCP 配置，按轮次装入加密执行载荷（限权秘密走 `rpc-secret` v2）注入云机。

---

## 备选方案

1. **沿用 `kind = 1` + 服务端流权限过滤。** 否决：`kind = 1` 仍收到 `K_e` 与 `historyPacket`，托管基础设施在密码学上仍可解密整个工作区全部历史。
2. **在 `DeviceLeafBase` 中用全零 `0x00 * 16` 作为 `membershipId` 哨兵。** 否决：v1 未预留全零 `membershipId`；`machine-sharing.ts:627-628` 会把任意两台 `kind = 3` 机器互认成彼此的主人；`policy.ts:247-252` 会把全部 `kind = 3` 塞进同一个 32/128 桶里。`stateDigestVersion = 2` / `SnapshotV8` 下的专用 `kind = 3` 叶子可彻底规避且 v1 零预留。
3. **撤销/换钥 `kind = 3` 时不换代也不递增通道 `docEpoch`。** 否决：派生子密钥不含 `deviceId`，被复制的 VM 卷仍可继续解密通道与已授权会话。
4. **只签 Loro peer 计数上限作为写入截止。** 否决：只签计数上限不绑定具体帧内容，快照不证明单次更新作者，Roost 也无 Loro peer 计数。
5. **在换代/撤机记录上附带单设备累积 `closedFramesRoot`。** 在共享 Loro 文档下否决：执行换代的 Owner/Admin 设备通常未同步过云机写过的每个会话，每次正常换代都会漏掉未打开会话的云机帧，进而导致其后所有因果依赖的成员编辑在新设备上永远停在 `pending` 状态（`loro-crdt@1.19.1`）。
6. **全局有序接受回执日志与暂收缓冲。** 推迟：引入新有序日志、客户端暂收态与额外协同延迟。
7. **首版同步上线按会话 `docEpoch` 撤权。** 推迟：引入额外的登记表与连续性复杂度；账本换代/撤机 + `grantId` 帧绑定是最简单稳妥的首版基线。

---

## 需要 owner 拍板的决定

每项均列出选项与取舍：

1. **撤机后读取截止与原地换钥会话处理（P0-1）：**
   - *选项一（最简首版）：* 保留白皮书 0.21 的 15 分钟旧代写宽限，将撤机保证收窄为“旧机读不到用新代 `K_{e+1}` 封装的内容”。*取舍：* 保留离线/弱网可用性；旧 VM 卷在写端 15 分钟宽限内仍可能读到旧代新消息。
   - *选项二（更强隔离）：* 写端核验到 `kind = 3` 撤机后立即停用旧密钥，拿不到 `K_{e+1}` 时草稿留本地。*取舍：* 已同步设备即时止损，但降低离线/弱网可用性（未同步设备仍受新鲜度约束）。
   - *原地换钥会话密钥：* 确认原地换钥仅自动轮换机器通道（`channelDocEpoch`），已交付会话密钥不本地迁移而须重新授钥；怀疑卷泄露时须配合一次 `K_e` 换代。
2. **首次授予已有会话时的旧历史可见范围（P1-4）：**
   - *选项 A（显式选择历史代次）：* 授钥时由用户勾选要开放的历史 `orgEpoch`（逐代签发授钥，并明确当前代次会包含同代授权前内容）。*取舍：* 无需新密码边界即可在 Roost/Loro 提供完整上下文，但暴露所选代次授权前历史。
   - *选项 B1（摘要模式）：* 签发 `access = 0`（`summary-only`，`entries`/`sharedEntries` 为空、零密钥、换不到原会话读写令牌）的 `ScopedSessionGrantBodyV1`，仅经机器通道发送交接摘要。*取舍：* 零原会话密文暴露且满足调用端发任务前的签名核验，但云机不能直接读写原会话流。
   - *选项 B2（连续读写 + 交接后独立密钥）：* 需要连续读写时，为交接后的内容启用独立密钥边界（或新会话流），并明确首份快照仅包含用户选定的交接状态/摘要。*取舍：* 既保持连续读写又不暴露原旧密钥下的历史帧，代价是新增交接密钥边界或流切换机制。
3. **子会话的父级文件索引（`fi:` / `fis:`）授权（P1-2）：**
   - *选项 A（推荐）：* 批准子会话时默认省略 `fi:`/`fis:`，共享父索引须由用户单独显式批准。*取舍：* 防止子会话连带泄露共享文件树；子会话使用 Code Collab 索引需额外批准或等待子会话独立索引。
4. **授权登记表位置与 `read-only` 可审计性（P1-3）：**
   - 先写式授权登记表放入 `WorkspaceFlock` 还是新建成员专用加密流？`read-only` 是否同样进登记表（全量可审计与自动续期 vs 更轻量的 `read-only` 但审计与续期承诺仅限 `read-write`）？
5. **授权方资格与生命周期：**
   - 在已定仅限 `kind = 0` 个人设备基础上：（a）任意有权非 Guest 成员还是仅限 Owner/Admin；（b）是否要求授权方是会话创建者或写者；（c）授权方被移除、降级为 Guest 或撤销后，既有授权是否关闭。
6. **工作区级共享策略位置与降级管理员证明（P1-6）：**
   - `OrgMachineSharingPolicyV1` 放进 `MachineFlock` 还是专用默认密钥策略资源？确认首版沿用 `machine-sharing.md` 的托管端 CAS 资格校验假设，还是要求把策略摘要锚定进账本/检查点。
7. **自指的 `kind = 2` 机器输入：**
   - 仅允许目标是自身 `machineId` 且位于活跃 `read-write` 会话内的 `kind = 2`（保留收件箱、工作流、编辑重发与会话内自动化），还是首版全面禁用？两种选择下定时任务在首版均关闭。
8. **工作区 `kind = 3` 配额与换钥计数（P1-7）：**
   - 建议起步值为单工作区 `<= 64` 活跃、`<= 512` 累计（独立于 4,096 持钥活跃上限）；决定原子原地换钥是否计入累计配额（无论如何 `channelDocEpoch` 硬上限为 `65,535` 次替换）。
9. **启用后双向 `machineId` 跨种类唯一性 vs `kind = 3` 独立通道命名空间（P1-7）：**
   - *推荐：* 保留 `[9, [3]]` 之前合法纯 `kind = 1` 历史，对启用后的新绑定**双向**强制跨种类历史查重（既禁止 `kind = 3` 复用任何 `kind = 1/3` ID，也禁止 `kind = 1` 复用曾用于 `kind = 3` 的 ID）。*取舍：* 保持统一的 `flock:{w}:mf:{m}` 与 `rpc:{m_b64}` 命名，准入 `kind = 1` 时须额外检查历史 `kind = 3` ID。
   - *备选：* 为 `kind = 3` 启用独立通道命名空间（`flock:{w}:smf:{m}`、`srpc:{m_b64}`）。*取舍：* 从结构上杜绝跨种类密钥碰撞且无需双向查重，代价是维护第二套通道命名约定。
10. **写入历史一致性（针对共享 Loro 会话重新评估），以及通道续期与 `tag 13`：**
    *（背景：若由换代设备签署单一累积封口根，由于做换代的 Owner/Admin 设备多半未同步过云机写过的每个会话，每次正常换代都会把未打开会话的云机帧判为未核验，导致因果依赖它的成员编辑在新设备上全部卡在 `pending` 无法重放，`loro-crdt@1.19.1`。）*
    - **方案 (a) — 沿用白皮书已有的让步（推荐作为 capability 3 首版）：** 读端接受历史 `kind = 3` 帧的条件是 `frame.signerDeviceId == notice.granteeDeviceId` 且签名者在该纪元、该资源上曾经存在有效复合签名的 `ScopedWriteGrantNoticeV1`（`access == 2`，匹配 `grantId`、`(hkdfResource, purpose, docEpoch)` 与 `orgEpoch`），规则与 v1 对已撤销 `kind = 0/1` 设备旧纪元帧完全一致（[白皮书](../../../../specs/e2ee/whitepaper.zh.md)约 138 行）。设备可以在本地把“核验到截止之后才首次收到的旧纪元 `kind = 3` 帧”标为 **`late`（迟到）** 仅作提示，仍然并入状态。
      - *能保证什么：* 零 `K_e` 暴露；严格的会话/资源/`grantId` 边界（绝不能写入未授权会话、`read-only` 会话或新纪元 `K_{e+1}`，旧帧不能冒用新 `grantId`，也不能伪造成员签名）；普通换代之后，只要所需的帧、写授权证明和密钥都拿得到，管理员没打开过某个会话，也不会妨碍这个会话重放。
      - *剩余风险：* 运营方可以往该云机**曾获 `read-write` 写权的资源、用途和纪元里补写 `kind = 3` 签名帧——包括显式关闭写授权、`tag 5` 撤机或原地换钥未推进组织纪元时，仍是当前纪元的情况**。
      - *可用性代价与实现复杂度：* 最低——换代时无需同步所有会话，不改 Loro 文档结构，无需账本级封口根机制。
    - **方案 (b) — 隔离云机写入：** 云机只写每个会话里它自己的独立子文档或流，成员文档不在因果上依赖它，界面层合并显示。
      - *能保证什么：* 任何截止遗漏或未核验帧的损害都严格限制在云机输出本身，成员编辑与成员快照完全不受牵连。
      - *可用性代价与实现复杂度：* 高——需要改动会话文档结构、CRDT 同步/投影与多端界面合并逻辑。
    - **方案 (c) — 按授权异步关闭：** 由原授权方或该会话的某个 `kind = 0` 写者设备在截止后异步签署该会话的 `closedFramesRoot`，不再要求做换代的设备覆盖全部会话；关闭前这些旧纪元帧处于 **`pending-verification`（待核验）** 状态。
      - *能保证什么：* 避免换代设备同步全部会话，并将遗漏范围收窄到单会话的签署者。
      - *可用性代价与实现复杂度：* 中高——若授权方/写者离线，会话会停在无期限的“待核验”窗口；异步关闭签发前仍存在补写窗口；且**逐会话签署只能固定签署者自己收录的那批帧**，签署者漏收的帧以及依赖这些帧的成员编辑，即使在签署完成后仍会卡在 `pending`。如果要承诺封口后能完整重放，还需另外定义如何核验集合完整或找回遗漏依赖，同时维护逐会话 Merkle 封口根与包含证明。
    - 同时确认：提交 `K_{e+1}` 的管理员客户端自动向信箱续期（推荐）还是按需续期，以及禁止 `kind = 3` 签名 `tag 13`。

---

## 拆分与排期

capability 3 排在本轮 0.21 迁移（第 1–7 阶段）之后，不阻塞 v1 冻结与开放。

### 冻结前待实现验收项与本轮低成本挂钩

- **0.21 第 3 阶段 / 3a-R（#3802，待实现验收）：** 实现 #3806 与 #3813 的规范规则——高版本快照/清单/保留状态映射为 `upgrade-required`、宿主持久化停止及重启后的入站/出站停止行为。
- **0.21 第 4 阶段：** 将 `contentPermissions`（`replay.ts`）与 `authorizeMachineExecution`（`machine-sharing.ts`）从设备种类黑名单改为显式白名单。
- **0.21 第 5 阶段：** 使分叉冲突暂停权与加入入口锚点可插拔。

### 需修订的 Spec 与新增格式

- **需修订的 Spec：** [白皮书](../../../../specs/e2ee/whitepaper.zh.md)（0.22+）、[基础边界](../../../../specs/e2ee-foundations.zh.md)、[机器共享](../../../../specs/e2ee/machine-sharing.zh.md)、[后端故障期间执行新鲜度](../../../../specs/e2ee/execution-freshness-outage.zh.md)、[控制面可用性](../../../../specs/e2ee/control-plane-availability.zh.md)、[权限账本](../../../../specs/e2ee/permission-ledger.zh.md)。
- **需新增的字节格式规范：** `kind = 3` 准入/原地换钥/撤销（`tag 4` 换钥 / `5` / `12`）、`possess-scoped/v1`、`stateDigestVersion = 2`、`SnapshotV8`、`ScopedChannelGrantBodyV1` / `ScopedSessionGrantBodyV1`（含 `access = 0` 摘要模式）、`ScopedWriteGrantNoticeV1`、`ScopedGrantCloseV1`（若待决项 10 选用方案 (c) 则补充逐授权 `closedFramesRoot`）、复合 `ScopedFrameAdditionalData`（`grantId` + `baseAdditionalData`）与外层 `scopedGrantId`，以及 `OrgMachineSharingPolicyV1`。

### 实施阶段与依赖

| capability 3 阶段 | 范围 | 依赖本轮 0.21 阶段 |
| --- | --- | --- |
| **C3-1：Spec 与测试向量** | 拍板上述 10 项待决问题；编写字节格式 Spec 与独立 Python 测试向量（`kind = 3` 账本、`SnapshotV8`、`channelDocEpoch` 及 `65,535` 上限、`ScopedChannelGrantBodyV1` / `ScopedSessionGrantBodyV1`、`ScopedWriteGrantNoticeV1`、`ScopedFrameAdditionalData`）。 | 0.21 第 1 阶段（已完成）与第 3 阶段 |
| **C3-2：账本、驱逐与快照** | 实现 `[9, [3]]`、`kind = 3` 准入/原地换钥/撤销，**同步落地**面向 `kind = 3` 的 `tag 12`、`tag 5` 保留 `rotationRequired`、账本推导 `channelDocEpoch`（硬上限 `65,535`）、零 `K_e` 收件集合排除、启用后双向跨种类 `machineId` 唯一性（保留 v1 历史）、`possess-scoped/v1`、VM 加入锚点、`stateDigestVersion = 2`、`SnapshotV8` 与独立 `kind = 3` 配额。 | 0.21 第 3 阶段与第 5 阶段 |
| **C3-3：密封信箱、登记表与授权通知** | 实现 `ScopedKeyGrantV1`（`XWingSealedBox` 与精确 HKDF 资源表）、先写式授权登记表 + 不依赖 `K_e` 的密封信箱、准入初始通道授权、换代续期、复合签名 `ScopedWriteGrantNoticeV1` / `ScopedGrantCloseV1`（若待决项 10 选用方案 (b) 或 (c) 则同步落地独立子文档或逐授权封口根），以及 `OrgMachineSharingPolicyV1`。 | 0.21 第 4 阶段、第 6 阶段与 C3-2 |
| **C3-4：执行鉴权、写白名单与托管端隔离** | 在 `authorizeMachineExecution` 落单向跨机控制硬约束、调用端发任务前授钥核验与限权 MCP 凭据、15 分钟无宽限新鲜度、Owner/Admin 分叉暂停权、网关与读端 `grantId` 绑定写白名单、实时新写拒收与历史重放校验、设备绑定 VM 工作区凭证、精确 Loro Streams 与按请求绑定的 RPC 回复令牌范围，以及 Role/MCP 按轮次注入。 | 0.21 第 4 阶段、第 5 阶段与 C3-3 |
| **C3-5：验证、外部审计与上线** | 跨实现向量测试与负向/重放测试（v1 客户端遇 `[9, [3]]` 与 `SnapshotV8` 报 `upgrade-required` 并停止、零 `K_e` 泄露、复制卷在换钥/撤机后驱逐、**截止后实时新写入被拒**、**原授权下的历史帧可重放**、**旧帧不能冒用新授权 `grantId`**、`read-only` 写拒绝、父级 `fi:`/`fis:` 隔离、反向控制与 Guest 唤醒拒绝），将外部密码学审计扩展至 capability 3，通过后在 E2EE 工作区开放云机接入。 | 0.21 第 7 阶段与 C3-4 |

## 证据

- `packages/e2ee-core/src/internal/ledger/policy.ts`：`SUPPORTED_CAPABILITIES = new Set([1, 2])`、`declareCapabilities`（`upgrade-required`）、capability 2 的 32/128 计数器、撤销/替换设置 `rotationRequired`、`canGovern`。
- `packages/e2ee-core/src/internal/foundation/content-format.ts`：`encodeDocumentContext`（`docEpoch` 已进入 `D`，v1 非 0 报 `unsupported-document-epoch`）、`contentKeyInfo`、可选 `additionalData` 外部绑定。
- `packages/shared/src/workspace-streams-content.ts`：精确房间到 HKDF 加密资源映射（`meta`、`doc:{docId}`、`flock:{flockDocId}`、`roost:{w}:sh:{s}`）。
- `packages/loro-streams-rpc/src/e2ee-resource.ts`：`e2eeRpcResource`、`e2eeRpcRequestStream`、`e2eeRpcResponseStream`（按请求设备命名的回复流）。
- `apps/cli/src/lib/message-handler.ts` 与 `apps/cli/src/lib/code-collab/AGENTS.md`：子会话 `fi:`/`fis:` 解析为 `parentSessionId`。
- `packages/shared/src/mcp-authentication.ts`：MCP 凭据字段（注入 `kind = 3` 时须限权或排除）。
- `packages/e2ee-core/src/internal/machine-sharing.ts` 与[机器共享规范](../../../../specs/e2ee/machine-sharing.zh.md)：`authorizeMachineExecution` 及托管端 CAS 新鲜度假设。
- `packages/e2ee-core/src/host/staging.ts`：`EpochStagedGroupDto` 的 4,096 信封上限与持钥收件集合挂钩。
- `packages/shared/src/encrypted-attachment.ts`：附件逐文件随机密钥。
- [Roost 流格式](../../../../specs/roost-streams-format.zh.md)：Roost 资源绑定与禁止快照规则。
- [白皮书 0.21](../../../../specs/e2ee/whitepaper.zh.md)、[formats-v1](../../../../specs/e2ee/formats-v1.zh.md)（含 #3806 与 #3813）与 [0.21 提案](2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md)。
- 验证状态：仅提案；capability 3 的格式、测试向量与运行时路径均尚未实现与验证；#3802 中的冻结前停止与高版本映射实现仍为待验收项。
