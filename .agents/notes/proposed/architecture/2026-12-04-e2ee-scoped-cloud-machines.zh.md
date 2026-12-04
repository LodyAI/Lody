# E2EE 低权限托管云端机器（capability 3）

Status: proposed
Translation: current

[English](2026-12-04-e2ee-scoped-cloud-machines.md)

## 摘要

平台托管的云端机器运行在服务端管理的计算环境中，容器内没有 OS 钥匙串。若在 E2EE 工作区直接沿用现行普通机器（`kind = 1`），会把工作区组织密钥 `K_e` 与全部历史交给平台，使被攻破的云机能够反向签发执行意图控制用户本地设备，并把团队云机的生命周期与配额错误地绑定在单个成员身上。本提案首先核对白皮书 0.21、`formats-v1`（含 #3806 与 #3813 的冻结前停止与高版本规则澄清）及现有代码，确认支持低权限云机不阻塞当前 v1 格式冻结；随后给出冻结后通过 `capability 3` 增量引入的设计方案，定义工作区归属的 `kind = 3`（`scoped_machine`）设备类型，实现零组织密钥、硬单向跨机控制、经不依赖 `K_e` 的密封授权信箱投递的按对话显式授钥、复合签名的写授权通知与关闭截止记录（确保写权限真实到期）、面向 `kind = 3` 的 `tag 12` 原子撤机换代与原地换钥时由账本推导的通道 `docEpoch`、严格 15 分钟新鲜度，以及设备绑定的工作区级凭证与最小化 Streams 令牌范围。按会话的 `docEpoch` 撤权推迟至 capability 3 首版之后；所有格式与运行时均未实现，在 capability 3 落地前，E2EE 工作区不得接入平台托管云机。

## 背景

Lody 正在引入平台托管的云端机器，运行在平台托管的基础设施上，整盘持久化在云端，容器内没有硬件背书的 OS 钥匙串。若在加密工作区直接沿用[白皮书 0.21](../../../../specs/e2ee/whitepaper.zh.md)与 [formats-v1](../../../../specs/e2ee/formats-v1.zh.md) 的普通机器模型（`kind = 1`），会破坏三项核心安全与治理前提：

1. **组织密钥 `K_e` 暴露。** 在 v1 下，账本内所有活跃设备都会收到 `K_e` 与历史包（`historyPacket`）。一旦云机持有 `K_e`，平台基础设施在技术上就能解密整个工作区所有其他设备的对话与历史。
2. **反向控制风险。** `authorizeMachineExecution`（`packages/e2ee-core/src/internal/machine-sharing.ts`）允许非 Guest 的活跃设备（含 `kind = 1` 机器）作为发起方请求执行，同成员的机器甚至无需共享策略。云机一旦被攻破，就能反向控制用户本地电脑或团队机器。
3. **归属权与配额错配。** `kind = 1` 机器绑定单一 `membershipId`：开通者离职会连带撤销团队云机；其他管理员无法接手运维或更新共享策略；云机重建还会消耗个人在 capability 2 下的 `32 活跃 / 128 累计` 配额，满额后甚至会锁死个人恢复设备 `R`。

明文工作区不受上述 E2EE 约束限制。

## 第 1 部分：冻结前检查（v1 冻结就绪度）

逐条对照 `specs/e2ee/whitepaper.zh.md`（0.21）、`specs/e2ee/formats-v1.zh.md` 与 `packages/e2ee-core` 后，结论是：**该需求不阻塞当前 v1 格式冻结**。任何 v1 字节布局均无需修改，仅需在冻结前补全两处规则文字澄清（零字节改动，已分别在 #3806 与 #3813 提出，代码由 #3802 实现）。

### 1.1 能力门控与持久化停止状态阻止 `K_e` 泄露

- **单调声明与失败即停。** `packages/e2ee-core/src/internal/ledger/policy.ts` 的 `declareCapabilities` 仅允许 Owner/Admin 的活跃个人设备追加 `[9, [3]]`；任何 `SUPPORTED_CAPABILITIES` 不含 `3` 的验证器都会立即返回 `upgrade-required`，既不跳过记录，也不继续重放。
- **全入口一致门控。** `formats-v1` 要求全量重放、快照/检查点加入（§7.1、§7.2）与本地保留状态恢复（§8.2）在遇到更高的快照/清单/保留版本（`> 7`）或任何不支持的能力时，一律返回 `upgrade-required`（不得报 `unknown-version`），并在计算任何派生状态、`stateDigest` 或密钥收件集合之前进入 §4.5 的持久化停止状态。
- **杜绝向 `kind = 3` 误发 `K_e` 或在旧纪元继续加密。** 收件人公钥只来自已验证账本，停下的 v1 客户端根本不会获知 `kind = 3` 的加密公钥。由于补发信封不是账本 CAS 追加，真正的防线是 §4.5 的持久化停止状态（同时停下入站授权/发钥，以及出站内容加密、意图签发、RPC 请求、`rpc-secret` 信封、会话分享投递和进行中的轮次——防止旧视图看不见声明之后的“撤销 + 换代”而持续用旧纪元加密）和宿主基于已验证账本的收件集合检查（`formats-v1` §4.5、§4.6）。

### 1.2 内容帧 v1 与子密钥派生

- **按资源派生子密钥已就绪。** 在 `formats-v1` §11.2（`packages/e2ee-core/src/internal/foundation/content-format.ts`）中，规范文档上下文为：
  ```text
  D = genesis(32) || orgEpoch(u32be) || docEpoch(u16be) || u16be(len(resource)) || resource
  ```
  文档类用途（`1=doc-update`、`2=doc-snapshot`、`3=flock-update`、`4=flock-snapshot`、`10=roost-update`）以 `K_e` 和 `info = "lody-document-key/v1\0" || D` 经 HKDF-SHA-256 派生 32 字节 `docKey`；非文档用途（`8=rpc-request`、`9=rpc-response`）以 `info = "lody-content-key/v1\0" || D || purposeCode` 分别派生独立的 32 字节子密钥。HKDF 单向不可逆，封装派生子密钥不会泄露 `K_e`。
- **会话涉及的完整资源集合。** 一个对话不仅包含 `s:` 与 `sh:`，还涵盖：
  - `{workspaceId}:s:{sessionId}`（会话状态/历史，用途 `1`/`2`）；
  - `{workspaceId}:sh:{sessionId}`（Roost 会话历史，用途 `10`）；
  - `{workspaceId}:fi:{ownerSessionId}` 与 `{workspaceId}:fis:{ownerSessionId}`（Code Collab 文件索引 Flock，用途 `3`/`4`）；
  - `{workspaceId}:pc:{sessionId}`（预览评论，用途 `1`/`2`）。
  由于 `resource` 进入了 `D`，每个资源各自派生一把 32 字节密钥；会话授权须显式覆盖所需子集。附件已由逐文件随机密钥保护（`packages/shared/src/encrypted-attachment.ts`）。
- **`docEpoch(u16be)` 支持原地换钥时的通道轮换。** `docEpoch` 已进入 `D`（HKDF）与 `HeaderPrefix`（AEAD AAD 和设备签名），v1 固定为 `0`（`unsupported-document-epoch`）。capability 3 在原地换钥时用账本推导的 `docEpoch` 自动轮换 `MachineFlock` 与 RPC 通道密钥，无需额外登记表。按会话的 `docEpoch` 撤权推迟至专门的只增撤权登记表设计完成后再做。

### 1.3 账本、状态摘要与快照演进

- **`kind = 3` 采用专用叶子形式（v1 无需任何预留）。** `formats-v1` §6.2 已按 `kind` 区分 `DeviceLeaf`。本提案放弃“在 `DeviceLeafBase.membershipId(16)` 中塞入全零哨兵”的方案（见备选方案），改为在 capability 3 声明位置之后启用不含 `membershipId` 的 `kind = 3` 专用叶子编码，并升级至 `stateDigestVersion = 2` 与 `SnapshotV8`。v1 冻结前无需预留任何哨兵或字段。
- **绑定表与结构不变式。** capability 3 下，`machineId` 唯一性跨所有设备种类（`kind = 1` 与 `kind = 3`）且跨全部历史生效。`SnapshotV8` 用独立表保存 `kind = 3` 设备及绑定元数据（含 `generationId`、`machineId` 与 `replacementCount`），免除其成员归属检查，同时保持 `canGovern` 仅认 `kind in {0, 2}`。

### 1.4 配额与 4,096 活跃设备上限

- **capability 2 的 `32 / 128` 个人上限不改。** `kind = 3` 归属工作区，不消耗任何成员的个人配额，也不会锁死恢复设备 `R`。
- **4,096 上限约束持钥活跃设备。** `packages/e2ee-core/src/host/staging.ts` 将 `EpochStagedGroupDto.envelopes` 限制为 `4,096`，因为每台持钥活跃设备每次换代都需要一个 X-Wing 信封。`kind = 3` 不收 `K_e` 信封，不占暂存名额，在 capability 3 下使用独立的工作区级配额。

### 1.5 上线前的产品规则

在 capability 3 实现、审计并启用之前，**E2EE 工作区不得接入平台托管云机**（用 `kind = 1` 接入等价于把 `K_e` 交给平台）。明文工作区不受此限制。

---

## 第 2 部分：capability 3 设计

### 2.1 账本模型（`kind = 3`，`scoped_machine`）

**要保证什么：** 所有成员都能从已验证账本独立核验云机身份及其零 `K_e` 属性，云机治理归属工作区 Owner/Admin 而非单个成员，且撤销或原地换钥都能真实终结旧云机的读取权限。

- **启用：** Owner/Admin 的活跃个人设备（`kind = 0`）通过 `[9, [3]]` 单调声明，仅对声明位置之后生效。
- **准入与原地换钥（`tag 4`，`kind = 3`）：**
  - 布局：`[4, 3, keyBundle, possessionDigest(32), machineId(bstr 1..256), replaces(deviceId(32) | null)]`。
  - 签名者必须是 `owner` 或 `admin` 的活跃个人设备（`kind = 0`）。
  - **跨种类、跨历史的 `machineId` 唯一性：** `machineId` 在**全部设备种类（`kind = 1` 与 `kind = 3`）和全部历史记录**中必须唯一（不仅限活跃设备），防止运营方复用已撤销 `kind = 1` 机器的 `machineId` 来获取该旧机器的 `MachineFlock` 密钥。`replaces != null` 时，被替换设备必须是同一 `machineId` 的活跃 `kind = 3` 设备；原子换钥保留 `generationId`、递增 `replacementCount`（用于推导下一通道 `docEpoch`）且不增加活跃计数。
  - 严格 `KeyBundle` 校验（`formats-v1` §3.1，含 `transportPublicKey` 严格 Ed25519 校验）与全局分量公钥唯一性（§3.3）不变。
- **撤销与真实驱逐（`tag 12` 与 `tag 5`）：**
  - 因派生子密钥（`docKey`、`MachineFlock`、`rpc-*`）的 `D` 中不含 `deviceId`，被撤销或被替换云机手里的子密钥在 `K_e` 换代或 `docEpoch` 推进前仍能解密新密文。
  - **默认原子撤机换代（`tag 12`）：** capability 3 允许任意 `owner`/`admin` 的活跃个人设备对活跃 `kind = 3` 目标签发 `tag 12`（`revokeDeviceAndPublishEpoch`），在撤机的同时原子发布 `K_{e+1}`，立即令其所有会话与通道子密钥失效。
  - **软撤销（`tag 5`）：** 任意 `owner`/`admin` 的活跃个人设备可通过 `[5, targetDeviceId]` 撤销 `kind = 3` 目标；`tag 5` 保留 `epoch.rotationRequired = true`（与 v1 一致），提示仍需换代以驱逐其旧子密钥。
  - **原地换钥时的通道自动换钥：** 原子换钥（`tag 4`，`kind = 3`，`replaces != null`）时，`MachineFlock` 与 `rpc-request`/`rpc-response` 的通道 `docEpoch` 由账本确定性推导为该 `generationId` 内的替换次数 `channelDocEpoch = replacementCount`（首次准入为 `0`，第一次换钥为 `1`，以此类推）。诚实客户端立即切到 `(orgEpoch, channelDocEpoch)`，无需额外登记表，被复制的旧卷无法解密后续任务与注入的 Role/MCP 配置。旧会话授权**不在本地迁移**，换钥后须重新授予新 `deviceId`（若怀疑卷已泄露，管理员应同时换代 `K_e` 以驱逐旧会话密钥）。
- **排除出组织密钥收件集合：** `kind = 3` 永久排除在换代暂存（`tag 7 / 8 / 11 / 12`）与纪元密钥补发队列之外。
- **持有证据与 VM 加入锚点：**
  - 新增域 `lody-e2ee/possess-scoped/v1\0`，正文为 `[genesis, 3, keyBundle, machineId, provisioningId, expiresAt]`，由云机双签（`deviceSignature` + `controlSignature`）。以平台开通标识 `provisioningId` 与过期时间 `expiresAt` 替代自报标签，`kind = 3` 本身即在批准界面上密码学地标识其为平台托管云机。
  - 将 VM 的加入锚点（Owner/Admin 签名的准入记录哈希 + 检查点锚点）定义为 0.21 第 5 阶段五条加入路径之外的第六条入口路径。
- **检查点（`tag 13`）：** 禁止 `kind = 3` 签名 `tag 13`，使云机对账本彻底零写权。
- **摘要与快照演进：** 在 `[9, [3]]` 之后的位置，检查点承诺 `stateDigestVersion = 2`（不含 `membershipId`、携带 `generationId` / `replacementCount` / `machineId` 的 `kind = 3` 专用叶子），快照升级为 `SnapshotV8`；旧客户端遇到更高版本返回 `upgrade-required`（§1.1）。

### 2.2 执行、分叉处理与写权

**要保证什么：** 被攻破的云机无法跨机控制任何其他设备、无法被 Guest 唤醒或触发、无法在过期账本上执行、无法在授权关闭后继续伪造写入，且无法向白名单之外的资源或用途写帧。

- **单向跨机控制硬约束（`authorizeMachineExecution`）：**
  - **跨机控制一律禁止：** 硬拒绝 `kind = 3` 作为任何跨机 `ExecutionIntent`、Machine RPC 请求（用途 `8`）或跨机定时任务的发起方。
  - **自指的 `kind = 2` 机器输入与定时任务：** 本地 CLI 的会话收件箱（`session-inbox-deliver`）、声明式工作流（`declared-workflow`）、编辑重发（`session-edit-and-resend-service`）与会话内自动化会签发目标为自身 `machineId` 的 `ExecutionIntent` `kind = 2`（`machineInput`）。capability 3 给出两选一待 owner 拍板：（a）仅当目标为自身 `machineId` 且位于活跃 `read-write` 会话内时允许 `kind = 3` 签发 `kind = 2`（仍零跨机控制），或（b）首版在 `kind = 3` 上关闭上述功能。工作区级**定时任务**（`{workspaceId}:sr`、`ExecutionIntent` `kind = 3`）在 capability 3 首版**一律关闭**，因其依赖 `{workspaceId}:sr`、每轮新会话授钥及无人值守时的 Role/MCP 注入。
  - **允许的控制方：** 工作区内活跃 `owner`、`admin`、`member` 的活跃 `personal`（`kind = 0`）或本地 `machine`（`kind = 1`）设备；硬拒绝 `guest`、`recovery`（`kind = 2`）与其他 `kind = 3`。托管端唤醒入口与 `authorizeMachineExecution` 双重拒绝 `guest`。
- **工作区级共享策略：** 因 `kind = 3` 无单一 `ownerMembershipId` 且无法解密 v4 的 `machine-access:…:<ownerMembershipIdHex>:…` 帧，其共享策略（`OrgMachineSharingPolicyV1`）由任意 `owner`/`admin` 的活跃个人设备（`kind = 0`）用**复合控制签名**签发，绑定 `(workspaceId, genesis, machineId, generationId)`，存放在云机可读位置（放入 `MachineFlock` 或加入默认通道密钥集的专用策略资源，见待决项）。多名 Admin 并发修改采用单调 `revision` + `previousDigest` CAS 解决（同 v4）；签发该策略的 Admin 后续被降级或撤销后，策略仍保持有效直至被新版本覆盖。
- **分叉声明冲突：** 工作区归属的 `kind = 3` 将分叉冲突暂停权从单一 `ownerMembershipId` 改为任意 `owner`/`admin` 成员实例：任一 Owner/Admin 设备发出的冲突分叉声明即暂停云机工作区，由 Owner/Admin 个人设备解决。
- **严格 15 分钟新鲜度：** 取消[后端故障期间执行新鲜度](../../../../specs/e2ee/execution-freshness-outage.zh.md)中的 4h/24h 离线宽限，云机已验证账本新鲜度超过 15 分钟即闭门拒绝。
- **严格的资源 + 用途写入白名单**（网关与客户端读端对 `kind = 3` 签名帧双重校验）：
  - `{workspaceId}:mf:{machineId}`：仅用途 `3`（`flock-update`）、`4`（`flock-snapshot`），且匹配 `(orgEpoch, channelDocEpoch)`。
  - `rpc:<unpadded-base64url(machineIdUtf8)>`：仅用途 `9`（`rpc-response`，禁止 `8`），且匹配 `(orgEpoch, channelDocEpoch)`。
  - 已获 `read-write` 授权的会话资源（匹配有效写通知与当前 `(orgEpoch, docEpoch)`）：
    - `{workspaceId}:s:{sessionId}`：仅用途 `1`（`doc-update`）、`2`（`doc-snapshot`）；
    - `{workspaceId}:sh:{sessionId}`：仅用途 `10`（`roost-update`）；
    - `{workspaceId}:fi:{ownerSessionId}` 与 `{workspaceId}:fis:{ownerSessionId}`：仅用途 `3`（`flock-update`）、`4`（`flock-snapshot`）；
    - `{workspaceId}:pc:{sessionId}`：仅用途 `1`（`doc-update`）、`2`（`doc-snapshot`）。
  - 客户端不得把 `kind = 3` 产生的内容重新签名写入 `kind = 3` 无权写入的资源（如 `{workspaceId}:meta` 或 `WorkspaceFlock`）。

### 2.3 显式授钥协议、密封信箱、登记表与写权限截止

**要保证什么：** 换代后续期不会死锁；`read-only` 无法越权写入；写权限在换代、撤销或关闭时在读端真实截止；成员可审计并续期活跃授权。

- **授权方规则：** 只有活跃的**个人设备（`kind = 0`）**可以签发或续期授权（禁止 `kind = 1` 本地机器、`guest`、`recovery` 与 `kind = 3`）。
- **密封授钥对象（`ScopedKeyGrantV1`）：**
  - **授权正文**（规范 CBOR）：
    ```text
    ScopedKeyGrantBodyV1 = [
      1,                // grantVersion = 1
      genesis,          // bstr(32)
      grantId,          // bstr(16)
      grantorDeviceId,  // bstr(32)（须为活跃 kind = 0）
      granteeDeviceId,  // bstr(32)（须为活跃 kind = 3）
      granteeMachineId, // bstr(1..256)，严格 UTF-8
      orgEpoch,         // uint (u32)
      access,           // uint（1 = read-only，2 = read-write）
      expiresAt,        // uint（Unix UTC 毫秒）
      ledgerPosition,   // uint (u64)
      ledgerHead,       // bstr(32)
      entries,          // array(1..N) of [resource(tstr), purposeScope(uint), docEpoch(u16), keyCheck(bstr(32))]
    ]
    ```
    其中 `entries` 按 `(resource, purposeScope, docEpoch)` 严格升序，强制资源白名单（拒绝 `{workspaceId}:meta`、`WorkspaceFlock`、`{workspaceId}:shortcut-index`、`{workspaceId}:sr`），每条自带 `docEpoch` 与 32 字节校验值 `keyCheck = SHA-256("lody-e2ee/scoped-subkey-check/v1\0" || genesis || resource || purposeScope || orgEpoch || docEpoch || subkey)` 供接收方核对解封后的子密钥。接收方同时按新鲜度与分叉规则核验 `(ledgerPosition, ledgerHead)`。
  - **密封载荷：** 使用 `XWingSealedBox`（`formats-v1` §19.1）向 `granteeDeviceId` 已验证的 `encryptionPublicKey` 密封（`info = "lody-e2ee/scoped-key-grant/v1\0"`，`aad = encodeCbor(ScopedKeyGrantBodyV1)`），明文为按 `entries` 顺序拼接的 32 字节子密钥。
  - **信封签名：** 授权方 `kind = 0` 设备以 ECDSA-P384（`96 B`，low-S）对 `"lody-e2ee/scoped-key-grant/v1\0" || encodeCbor(ScopedKeyGrantBodyV1) || sealedBox` 签名。
- **不依赖 `K_e` 的密封授权信箱与准入初始化：**
  - 设立按 `(genesis, granteeDeviceId)` 索引的后端密封授权信箱，完全不依赖 `K_e`（每条都是直接向云机 X-Wing 公钥密封的 `ScopedKeyGrantV1`）。
  - **准入初始化：** 批准准入（或原地换钥）的 Owner/Admin 个人设备在入账后立即向信箱发送初始通道授权（当前 `(orgEpoch, channelDocEpoch)` 的 `MachineFlock`、`rpc-request`、`rpc-response`）。
  - **换代续期：** `K_e -> K_{e+1}` 提交后，诚实客户端直接向信箱投递 `e+1` 通道授权（以及授权登记表中登记的进行中会话续期），避免云机因解不开 `e+1` RPC 帧而死锁。未续期会话自然对 `e+1` 断权。
- **授权登记表（成员可读、云机不可读）：**
  - 在成员可读、云机不可读的位置（例如 `WorkspaceFlock`）维护只增、经复合签名校验的授权登记表，记录云机持有的活跃授权，便于审计、换代续期与在撤机/换代时签发关闭记录。
- **复合签名的读写通知与关闭截止记录（确保写权限到期）：**
  - **读写通知（`ScopedWriteGrantNoticeV1`）：** 签发 `read-write`（`access == 2`）时，授权方单独对 `encodeCbor(ScopedKeyGrantBodyV1)`（不含 X-Wing 密文）使用独立域 `"lody-e2ee/scoped-write-notice/v1\0"` 签发**复合控制签名**（`ML-DSA-65 + ECDSA-P384`），追加到**只增、验签的集合**中（忽略 CRDT 删除，防止 `read-write` 云机删掉通知或关闭记录）。
  - **关闭记录（`ScopedGrantCloseV1`）：** 授权因换代、撤机、换钥或显式关闭结束时，有权 `kind = 0` 个人设备使用独立域 `"lody-e2ee/scoped-grant-close/v1\0"` 签发一条**复合签名**关闭记录（绑定 `genesis`、`grantId`、`granteeDeviceId`、`orgEpoch`、`docEpoch`、`ledgerPosition`、`ledgerHead` 及**截止界限**——例如云机的 Loro peer 计数上限，或已接受帧摘要清单）。
  - **读端验收规则（修复 P0-2）：** 读端仅在以下两种情况之一接受 `kind = 3` 帧：
    1. 该帧的 `(orgEpoch, docEpoch)` 匹配一条有效的 `ScopedWriteGrantNoticeV1`（`access == 2`），且签名者为**当前活跃**的 `kind = 3` 设备、该授权对当前 `orgEpoch`/`docEpoch` 仍有效；**或**
    2. 该授权已关闭，且该帧落在有效复合签名 `ScopedGrantCloseV1` 固定的截止界限之内。
    `read-only` 授权（`access == 1`，无写通知）或超出关闭截止界限的任何帧一律拒绝，即使运营方与云机串谋也无法在事后补写旧纪元帧。
- **按会话的 `docEpoch` 撤权（推迟）：** 推迟到只增且不可隐瞒的 `docEpoch` 登记表与写端新鲜度规则设计完成后再做；capability 3 首版只靠换代（含面向 `kind = 3` 的 `tag 12`）撤销会话授权，靠账本推导的 `channelDocEpoch` 轮换原地换钥通道。

### 2.4 托管端与应用契约

**要保证什么：** 最小化元数据暴露面，VM 无法签发工作区级广域令牌，且运行期间不接触全局目录。

- **设备绑定的工作区级凭证：** VM 访问托管后端只能使用绑定自身 `deviceId` 的工作区级凭证，绝不使用成员账号会话或旧 CLI token。
- **面向网关/令牌签发方的签名元数据：** 个人设备向密封信箱投递 `ScopedKeyGrantV1` 时附带授权方签名的公开元数据，使令牌签发方在不解密会话正文的前提下核验资格并签发精确的只读/读写 Loro Streams 令牌。
- **`kind = 3` 的完整 Loro Streams 与传输范围：**
  - `{workspaceId}:ledger:{genesisHash}`（只读，用于 15 分钟新鲜度与意图校验）；
  - 自身 `granteeDeviceId` 的密封授权信箱（读/确认）；
  - `{workspaceId}:mf:{machineId}`（读写）；
  - 机器 RPC 传输通道与基于已验证 `transportPublicKey` 的 iroh 直连（注：`rpc:<base64url(machineId)>` 是**密钥派生资源名**，不是 Loro Streams `streamId`）；
  - 仅限自身的 presence 发布；
  - 已显式授权会话的流（`{workspaceId}:s:{sessionId}`、`{workspaceId}:sh:{sessionId}`、`{workspaceId}:fi:{ownerSessionId}`、`{workspaceId}:fis:{ownerSessionId}`、`{workspaceId}:pc:{sessionId}`），读写权限与授权一致；
  - 仅限已授权会话的附件中继。
- **硬排除：** 绝不授予 `{workspaceId}:meta`（`doc-metadata`）、`WorkspaceFlock`、`{workspaceId}:shortcut-index`、`{workspaceId}:sr` 或未授权会话的令牌与密钥。
- **任务接收与持久化派发：** 云机只经由自身 `MachineFlock` 与 RPC/iroh 通道接收任务，不走 `{workspaceId}:meta` 持久化派发回退。
- **Role / MCP 按轮次注入：** 因云机无法读取 `WorkspaceFlock` 与全局 Role / MCP 目录，发起方客户端在本地解析 Role 指令与 MCP 配置，按轮次装入加密执行载荷（敏感值走 `rpc-secret` v2）注入云机。

---

## 备选方案

1. **沿用 `kind = 1` + 服务端流权限过滤。** 否决：`kind = 1` 仍收到 `K_e` 与 `historyPacket`，托管基础设施在密码学上仍可解密整个工作区全部历史。
2. **在 `DeviceLeafBase` 中用全零 `0x00 * 16` 作为 `membershipId` 哨兵（原方案 A）。** 否决：v1 未预留全零 `membershipId`；`machine-sharing.ts:627-628` 的同成员快捷判断会把任意两台 `kind = 3` 机器互认成彼此的主人；`policy.ts:247-252` 的 capability 2 计数器会把全部 `kind = 3` 塞进同一个 32/128 桶里。采用 `stateDigestVersion = 2` / `SnapshotV8` 下的专用叶子编码可彻底规避，且 v1 无需任何预留。
3. **撤销/换钥 `kind = 3` 时不换代也不递增通道 `docEpoch`。** 否决（P0-1）：派生子密钥不含 `deviceId`，被复制的 VM 卷仍可继续解密 `MachineFlock`、RPC（含注入的 Role/MCP 凭据）与已授权会话。
4. **把授权通知放在可变会话 CRDT 里且不设关闭截止记录。** 否决（P0-2 / P1-3）：`read-write` 云机可删掉 CRDT 中的通知，且运营方与云机串谋时读端无法拦截授权关闭后伪造的旧纪元帧。
5. **在 capability 3 首版同步上线按会话的 `docEpoch` 撤权。** 推迟：需要额外设计不可隐瞒的登记表与写端新鲜度规则；首版先用“换代撤权 + 账本推导通道 `docEpoch`”走最简稳妥路径。

---

## 需要 owner 拍板的决定

1. **撤机与换钥策略：** 确认以 `tag 12` 作为默认硬撤机（`tag 5` 保留 `rotationRequired = true`）以及原地换钥采用账本推导 `channelDocEpoch`；并确认原地换钥后会话须重新授钥而非本地迁移（安全驱逐 vs 无感续接）。
2. **授权登记表位置与 `read-only` 可审计性：** 放进 `WorkspaceFlock`（复用现有成员专用流）还是新建成员专用加密登记流？`read-only` 授权是否同样记入登记表以便全工作区审计？
3. **授权方资格与生命周期：** 确认仅限 `kind = 0` 个人设备（已定）外，待定：（a）任意有权非 Guest 成员还是仅限 Owner/Admin；（b）是否要求授权方是会话创建者或写者；（c）授权方被移除、降级为 Guest 或设备被撤销后，既有授权是否随之关闭（建议：移除/降级时关闭）。
4. **工作区级共享策略存放位置：** 放入 `MachineFlock`（无需新增密钥资源）还是放入纳入默认通道密钥集的专用策略资源？确认多 Admin CAS 冲突解决与历史 Admin 签名续效规则。
5. **自指的 `kind = 2` 机器输入：** 允许 `kind = 3` 在活跃 `read-write` 会话内对自身 `machineId` 签发 `kind = 2`（保留收件箱、工作流、编辑重发与会话内自动化，同时零跨机控制），还是首版全面禁止 `kind = 3` 签发任何意图（实现更简，但上述功能在云机上关闭）？两种选择下定时任务在首版均关闭。
6. **工作区 `kind = 3` 配额与换钥计数：** 建议起步值为单工作区 `<= 64` 活跃、`<= 512` 累计（独立于 4,096 持钥活跃上限）；并决定考虑到云机重建与迁区频率，原子原地换钥是否消耗累计名额。
7. **关闭截止记录格式：** 采用 Loro peer 计数上限（紧凑，直接对齐 CRDT 历史）还是显式已接受帧摘要清单（对 `sh:` 等非 CRDT 流同样通用）？
8. **换代后通道子密钥续期时机：** 提交 `K_{e+1}` 的管理员客户端自动向信箱续期（保障无人值守任务不中断，推荐），还是等到下次用户交互时按需续期（期间通道不可读）？
9. **检查点（`tag 13`）签名权限：** 确认禁止 `kind = 3` 签名 `tag 13`（彻底零账本写权，无活性损失）。
10. **`machineId` 唯一性范围与 VM 工作区凭证：** 确认跨 `kind = 1` 与 `kind = 3`、跨全部历史的 `machineId` 唯一性（推荐，优于拆分通道命名空间），并确认设备绑定的工作区级凭证契约。

---

## 拆分与排期

capability 3 排在本轮 0.21 迁移（第 1–7 阶段）之后，不阻塞 v1 冻结与开放。

### 本轮 0.21 阶段可顺手加的低成本挂钩（零 v1 行为变化）

- **0.21 第 3 阶段 / 3a-R（#3802）：** 落地出站 `upgrade-required` 停止规则（#3813）。
- **0.21 第 4 阶段：** 将 `contentPermissions`（`replay.ts`）与 `authorizeMachineExecution`（`machine-sharing.ts`）从设备种类黑名单改为显式白名单。
- **0.21 第 5 阶段：** 更高快照/清单/保留版本返回 `upgrade-required`（#3813），并使分叉冲突暂停权与加入入口锚点可插拔。

### 需修订的 Spec 与新增格式

- **需修订的 Spec：** [白皮书](../../../../specs/e2ee/whitepaper.zh.md)（0.22+）、[基础边界](../../../../specs/e2ee-foundations.zh.md)、[机器共享](../../../../specs/e2ee/machine-sharing.zh.md)、[后端故障期间执行新鲜度](../../../../specs/e2ee/execution-freshness-outage.zh.md)、[控制面可用性](../../../../specs/e2ee/control-plane-availability.zh.md)、[权限账本](../../../../specs/e2ee/permission-ledger.zh.md)。
- **需新增的字节格式规范：** `kind = 3` 准入/原地换钥/撤销（`tag 4 / 5 / 12`）、`possess-scoped/v1`、`stateDigestVersion = 2`、`SnapshotV8`、`ScopedKeyGrantV1`、`ScopedWriteGrantNoticeV1`、`ScopedGrantCloseV1` 与 `OrgMachineSharingPolicyV1`。

### 实施阶段与依赖

| capability 3 阶段 | 范围 | 依赖本轮 0.21 阶段 |
| --- | --- | --- |
| **C3-1：Spec 与测试向量** | 拍板上述 10 项待决问题；编写字节格式 Spec 与独立 Python 测试向量（`kind = 3` 账本、`SnapshotV8`、`channelDocEpoch`、`ScopedKeyGrantV1`、`ScopedWriteGrantNoticeV1`、`ScopedGrantCloseV1`）。 | 0.21 第 1 阶段（已完成）与第 3 阶段 |
| **C3-2：账本、驱逐与快照** | 实现 `[9, [3]]`、`kind = 3` 准入/原地换钥/撤销，**同步落地**面向 `kind = 3` 的 `tag 12`、`tag 5` 保留 `rotationRequired`、账本推导 `channelDocEpoch`、零 `K_e` 收件集合排除、跨种类跨历史 `machineId` 唯一性、`possess-scoped/v1`、VM 加入锚点、`stateDigestVersion = 2`、`SnapshotV8` 与独立 `kind = 3` 配额。 | 0.21 第 3 阶段与第 5 阶段 |
| **C3-3：密封信箱、登记表、通知与关闭记录** | 实现 `ScopedKeyGrantV1`（`XWingSealedBox`）、不依赖 `K_e` 的密封授权信箱、准入初始通道授权、换代续期、成员可读授权登记表、只增集合中的复合签名 `ScopedWriteGrantNoticeV1` 与 `ScopedGrantCloseV1`，以及 `OrgMachineSharingPolicyV1`。 | 0.21 第 4 阶段、第 6 阶段与 C3-2 |
| **C3-4：执行鉴权、写白名单与托管端隔离** | 在 `authorizeMachineExecution` 落单向跨机控制硬约束、15 分钟无宽限新鲜度、Owner/Admin 分叉暂停权、网关与读端覆盖 `s:`/`sh:`/`fi:`/`fis:`/`pc:`/`mf:`/`rpc:` 的写白名单与关闭截止校验、设备绑定 VM 工作区凭证、Loro Streams 令牌范围收紧及 Role/MCP 按轮次注入。 | 0.21 第 4 阶段、第 5 阶段与 C3-3 |
| **C3-5：验证、外部审计与上线** | 跨实现向量测试与负向测试（v1 客户端遇 `[9, [3]]` 与 `SnapshotV8` 报 `upgrade-required` 并停止、零 `K_e` 泄露、复制卷在换钥/撤机后驱逐、关闭后补写拒绝、`read-only` 写拒绝、反向控制与 Guest 唤醒拒绝），将外部密码学审计扩展至 capability 3，通过后在 E2EE 工作区开放云机接入。 | 0.21 第 7 阶段与 C3-4 |

## 证据

- `packages/e2ee-core/src/internal/ledger/policy.ts`：`SUPPORTED_CAPABILITIES = new Set([1, 2])`、`declareCapabilities`（`upgrade-required`）、capability 2 的 32/128 计数器、撤销/替换设置 `rotationRequired`、`canGovern`。
- `packages/e2ee-core/src/internal/ledger/snapshot-codec.ts`：版本检查位于能力检查之前（由 #3813 修正）。
- `packages/e2ee-core/src/internal/foundation/content-format.ts`：`encodeDocumentContext`（`docEpoch` 已进入 `D`，v1 非 0 报 `unsupported-document-epoch`）、`contentKeyInfo`。
- `packages/e2ee-core/src/internal/machine-sharing.ts`：`authorizeMachineExecution`（同成员快捷路径及 `kind = 1` 发起方资格）。
- `packages/e2ee-core/src/host/staging.ts`：`EpochStagedGroupDto` 的 4,096 信封上限与持钥收件集合挂钩。
- `packages/shared/src/encrypted-attachment.ts`：附件逐文件随机密钥。
- [Loro Streams UserSpace](../../../docs/loro-streams-user-space.md)：`{workspaceId}:meta`、`{workspaceId}:s:{sessionId}`、`{workspaceId}:sh:{sessionId}`、`{workspaceId}:fi:{owner}`、`{workspaceId}:fis:{owner}`、`{workspaceId}:ledger:{genesisHash}`。
- [白皮书 0.21](../../../../specs/e2ee/whitepaper.zh.md)、[formats-v1](../../../../specs/e2ee/formats-v1.zh.md)（含 #3806 与 #3813）与 [0.21 提案](2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md)。
- 验证状态：仅提案；capability 3 的格式、测试向量与运行时路径均尚未实现与验证。
