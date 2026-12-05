# E2EE 低权限托管云端机器（v1 基础账本登记表 + 委托授权）

Status: proposed
Translation: current

[English](2026-12-04-e2ee-scoped-cloud-machines.md)

## 摘要

平台托管的云端机器运行在服务端管理的计算环境中，容器内没有 OS 钥匙串。若在 E2EE 工作区直接沿用普通机器（`kind = 1`），会把工作区组织密钥 `K_e` 与全部历史交给平台，使被攻破的云机能够反向签发执行意图控制用户本地设备，并把团队云机的生命周期与配额错误地绑定在单个成员身上。2026-12-05，owner 最终拍板采用 **（i）-精化版，并随 v1 基础格式在 GA 前一次性发出**：在主权限账本中直接新增专用的 `cloudMachines` 登记表（**不需要 `capability 3`**、**不需要 `SnapshotV8`**、**不需要 `stateDigestVersion = 2`**）。因 E2EE 处于 GA 前白名单阶段（已发布的 `v0.119.0` 与 `nightly.3` 为 v5，18 项 `SnapshotV7` 仅存在于开发版），版本号保持不变：云机格式切换时，**重建切换前已有的全部 E2EE 工作区**（获得新 `genesis`，旧客户端缓存的旧工作区不再推进），同时托管后端启用**最低客户端版本门槛**拒绝所有旧构建（v5 及 `<= 8fe41cf1a` 的旧 v7）的在线请求，不依赖旧二进制在本地持续停机。云机**不算设备（`devices`）**、默认**零权限**、绝不持有 `K_e`、绝不能签检查点（`tag 13`）、绝不能发起跨机执行；其全部会话访问权均来自合格 `kind = 0` 会话写者签发的委托 X-Wing 子钥授权。主账本天然保证清单进入 CAS 与安全码、撤机与换代在单条原子操作（`tag 16`）中完成、配额由账本重放强制执行（每工作区最多 `64` 台活跃 / 建议 `512` 台累计，与 `4,096` 持钥活跃上限及能力 2 的 `32/128` 个人上限完全独立），以及 `devices`（`kind = 1`）与 `cloudMachines` 之间的双向 `machineId` 唯一性。

本提案**分为两段，分别定稿**：
- **第一段：v1 基础格式（状态：已定稿——3R 返工以此为准）：** `tag 14 / 15 / 16`、`cloudMachines` 登记表、配额、`possess-cloud/v1`、状态摘要（`cloudMachinesRoot`）、23 元 `SnapshotV7`、`§15` 纪元暂存（`tag 16`）及切换规则。可直接推进 `3R-1`–`3R-4` 返工与闸门 1（`7C-G1`）外部审计（首次开放 E2EE 的前置条件）。
- **第二段：运行时授权与 RPC（状态：迭代中——CM-3 / 4C–5C 实现前必须定稿）：** `CloudMachineBootstrapAnchorV1`、委托授权（`ScopedKeyGrantV1` / 回执 / 写通知 / 关闭 / `SessionWriterListSnippetV1`）、无钥网关、`kind = 5` 意图（`§14.1`）、`OrgMachineSharingPolicyV1` 及多帧云机 RPC。独立功能开关并在闸门 2（`7C-G2`）单独审计；下述第 4 轮 7 个 P1 均已给出解法并标为开放项，待 CM-3 实现前定稿，不阻塞第一段定稿。

### 两段切分与第二段开放项（第 4 轮 7 个 P1）

| 分段 | 范围 | 状态 |
| --- | --- | --- |
| **第一段：v1 基础格式** | `tag 14 / 15 / 16`、`cloudMachines` 表、`64/512` 配额、`possess-cloud/v1`、`cloudMachinesRoot`（`stateDigestInput[11]`）、23 元 `SnapshotV7`、`§15` `tag 16` 暂存、切换规则（`3R-1`–`3R-4`、`7C-G1`） | **已定稿***（3R 返工以此为准）* |
| **第二段：运行时授权与 RPC** | `CloudMachineBootstrapAnchorV1`、委托授钥与私密会话写者片段、无钥网关与持久关闭状态、`kind = 5` 意图、`OrgMachineSharingPolicyV1`、多帧云机 RPC（`4C-1`–`5C-2`、`7C-G2`） | **迭代中***（CM-3 实现前必须定稿）* |

Astra 第 4/5/6 轮提出的第二段开放项（第 4 项、检查点祖先校验与 RPC 收齐已关闭；其余解法已写入 §1.2–§1.3，具体线格式细节标为*待定，CM-3 前定稿*，不阻塞第一段）：
1. **绑定 `orgEpoch` 的私密会话访问名单（`SessionAccessListSnippetV1`）、实时撤权与读端/网关口径一致：** 签名 `SessionAccessListSnippetV1` 绑定 `(workspaceId, genesis, sessionIdUtf8, orgEpoch, revision, writerMembershipIds, readerMembershipIds)`（严格限定于该 `orgEpoch`），按 `(sessionId, orgEpoch, revision)` 经单胜出 CAS 提交至网关可读、可验签的会话元数据。`ScopedSessionGrantBodyV1`（及 `ScopedWriteGrantNoticeV1`）绑定已提交名单摘要 `accessListDigest = SHA-256(committedSnippetBytes)`（受限 `sharedEntries` 亦逐条绑定 `ownerAccessListDigest`）。新名单提交时受影响的已激活授权立即失效；**网关与实时读端均逐帧**对照当前已提交的 CAS 胜出名单复核（只能证明历史资格的帧不通过实时接受，改走历史方案 (a) 规则）。*（元数据 CAS 精确线格式待定，CM-3 前定稿。）*
2. **独立调用者权限、读写权限分列与分页即时停发：** 不照搬 CLI 的 `authorizeSessionExecution`/`authorizeHistoryRead`。云机对照 `currentOrgEpoch` 当前已提交的 `SessionAccessListSnippetV1` 独立核对调用者权限：**只读操作**需在 `writerMembershipIds ∪ readerMembershipIds` 中，**写/执行操作**（及签发授权）需在 `writerMembershipIds` 中；分页返回时每页复核，撤权后立即停止交付。
3. **父会话 `fi:` / `fis:` 权限核对（授权方 + 调用者）与父资源读端证明：** `sharedEntries` 中每个共享资源在授权时按实际 `ownerSessionId` 核对**授权方**资格，在**每次访问**时按 `ownerSessionId` 独立核对**调用者**的具体读写权限，同时在父资源 `P` 元数据流按 `(grantorDeviceId, grantId)` 发布仅含授权正文签名、不含子会话 `C` 内容的证明。
4. *（已关闭）* **发秘密前查询与信箱去重：** 两处统一改用 `(grantorDeviceId, grantId)`。
5. **通知原件与帧原子提交及持久关闭：** 存储层将**可独立验签的 `ScopedWriteGrantNoticeV1` 原件与对应流帧作为同一条记录原子提交**后才开放 `read-write` 写权*（原子记录精确线字段待定，CM-3 前定稿）*；网关按 `(grantorDeviceId, grantId)` 持久记录关闭状态，重启后恢复并重检实时写权。
6. *（祖先校验已关闭）* **补拉历史接回本地检查点与历史访问名单证据：** 不改 `SnapshotV7`；经分页 `history` 接口（[`snapshot-join.zh.md`](../../../../specs/e2ee/snapshot-join.zh.md)）补拉并先证明 `notice.ledgerHead` 是本地已认证检查点的祖先后再缓存；私密会话历史通知关联匹配 `accessListDigest` 且同 `orgEpoch` 的可验签 `SessionAccessListSnippetV1`（不改变已拍板的同一 `orgEpoch` 内排序让步）。
7. *（收齐判定已关闭）* **有界 RPC 组装缓存与回复绑定：** 每条 `purpose = 8` 请求帧外层 `additionalData` 绑定 `(partIndex, partCount)`；网关照搬 SDK 边界强制上限（**单请求最多 `128` 片**、**最多同时组装 `32` 个请求**、**累计字节上限**与 **`expiresAt` 截止淘汰**），收齐全部 `partCount` 帧且无冲突后才建立待回复状态并计算 `requestDigest = SHA-256(packFrames)`，绑定进 `purpose = 9` 外层 `additionalData`。

## 背景与 owner 拍板的决定

Lody 正在引入平台托管的云端机器，运行在服务端管理的计算环境中，整盘持久化在云端，容器内没有硬件背书的 OS 钥匙串。若在加密工作区直接沿用[白皮书 0.21](../../../../specs/e2ee/whitepaper.zh.md)与 [formats-v1](../../../../specs/e2ee/formats-v1.zh.md) 的 `kind = 1`（`machine`）模型，会破坏三项核心保证：

1. **组织密钥 `K_e` 暴露。** `devices` 中所有活跃设备都会收到 `K_e` 与 `historyPacket`，平台基础设施将有能力解密整个工作区的全部会话与历史。
2. **反向控制风险。** `authorizeMachineExecution`（`packages/e2ee-core/src/internal/machine-sharing.ts`）允许非 Guest 的活跃设备（含 `kind = 1` 机器）向其他机器发起执行请求。
3. **归属权与配额错配。** `kind = 1` 机器绑定单一 `membershipId`：开通者离职会连带撤销团队云机，其他管理员无法接手运维或共享策略，重建还会消耗个人 `32 活跃 / 128 累计` 配额。

明文工作区不受上述 E2EE 约束限制。

### 为什么选定 v1 基础格式下的“（i）-精化版”

此前我们对比过三种放置方式：**（i）主账本**、**（ii）独立云机账本**、**（iii）完全不进账本 + 每纪元清单**。链下方案（iii）仍无法提供安全码绑定的云机清单审计（相同安全码可能对应不同的云机视图），且为堵住扣留与复活漏洞不得不引入一整套清单持久化、连续性断档重开通与原子换钥状态机，与（i）的复杂度差距大幅缩小。鉴于 E2EE 尚未 GA 且无生产数据（18 项 `SnapshotV7` 仅在预发布开发版本中存在过，已发布的 `v0.119.0` 与 `nightly.3` 均为 v5），将专用 `cloudMachines` 登记表直接做进 **v1 基础格式**，可以在**不引入 `capability 3`、`SnapshotV8`、`stateDigestVersion = 2`** 的前提下，一步到位获得最强的账本级保证（安全码覆盖清单、原子撤机换代、账本强配额、双向 `machineId` 唯一、天然零 `tag 13` 权限）；客户端与后端同步切换，用旧格式签过检查点的预发布/开发工作区按第 7 阶段既定流程重建。

### 已全部拍板的 12 项决定

1. **撤机读取截止与原地换钥：** 保留白皮书 0.21 的 15 分钟旧代宽限（撤机保证如实收窄为“被撤销云机无法解密以 `K_{e+1}` 封装的内容”）；原地换钥时轮换通道密钥并重新授予会话；怀疑云盘泄露时同时换代组织密钥 `K_e`（`tag 16` 或 `tag 7`）。
2. **最小权限历史可见范围：** 默认采用**方案 A**（单会话授权，默认仅当前 `orgEpoch`，历史 `orgEpoch` 须显式勾选）；另外提供 **B1 摘要模式**（`access = 0`，不给原会话密钥，也不给原会话流令牌）；**B2**（交接后换用独立密钥实现连续读写）推迟。
3. **父会话文件索引（`fi:` / `fis:`）：** 授权子会话时默认不附带父会话的 `fi`/`fis`，须单独显式批准。
4. **授权登记表：** 放在 `WorkspaceFlock`，只读授权也必须登记。
5. **授权方资格与生命周期：** 任何有写权的非 Guest 成员（且为该会话写者）均可从 `kind = 0` 个人设备授权；授权方失去资格（移除、降级为 Guest 或设备撤销）后，其签发的授权对实时写入自动关闭。
6. **共享策略：** 归工作区所有，由 Admin 管理。
7. **自指机器输入与定时任务：** 首版禁用云机对自身的输入（定时任务亦关闭）；后续若要增加，先做成需要用户 `kind = 0` 设备批准的 `"propose"` 流程。
8. **配额（账本重放强执行）：** 每工作区最多 **64 台活跃云机**，建议累计上限 **512 次云机准入**（活跃上限的 8 倍，支持约 8 轮全量更替/换钥，同时将历史表体积控制在约 150 KB 以内；原子原地换钥消耗 `1` 个累计名额、`0` 个活跃名额）。与 `4,096` 活跃持钥设备上限及能力 2 的单成员 `32 活跃 / 128 累计` 上限完全独立。
9. **`machineId` 唯一性：** 主账本重放强制执行 `devices`（`kind = 1`）与 `cloudMachines` 之间的**双向活跃 `machineId` 唯一**；通道密钥另按 `cloudDeviceId` 独立命名（`cmf:{d}`、`crpc:{d}`），使原地换钥自动在 `docEpoch = 0` 切换全新通道密钥，无 `u16` 回绕上限。
10. **写入历史一致性：** 采用**方案 (a)**——沿用白皮书 0.21 既有让步（截止后实时新写被拒，原授权下的历史帧可重放，旧帧不能冒用新 `grantId`，显式剩余风险见 §1.3）。
11. **换代时云机通道续期：** 换代 Owner/Admin 直接从已验证**主账本**读取活跃 `cloudMachines`，向不依赖 `K_e` 的密封信箱投递 `e+1` 通道授权。
12. **检查点（`tag 13`）：** 云机不能签检查点（因云机不在 `devices` 中，结构上天然拒绝）。

---

## 第 1 部分：（i）-精化版（v1 基础格式）详细设计

### 1.1 主账本云机登记表、生命周期与配额*（第一段：已定稿；VM 首次启动锚点属第二段）*

**要保证什么：** 相同的主账本安全码保证相同的云机清单；云机不算 `devices`（结构上天然零 `K_e` 投递、零 `tag 13` 权限）；硬撤销与 `K_{e+1}` 换代原子完成（`tag 16`）；配额与双向 `machineId` 唯一性由账本重放密码学强执行；Admin 治理不依赖单个成员去留。

- **密钥组与 `cloudDeviceId`：** 每台云机生成标准 v1 `KeyBundle`（`formats-v1` §3.1：严格 P-384、规范 X-Wing、严格 Ed25519 `transportPublicKey`）并按 §3.2 派生 `cloudDeviceId(32)`。`cloudDeviceId` 及五个分量公钥必须在 **`devices` 与 `cloudMachines`**（含活跃与历史）全集内全局唯一。
- **开通持有证据（`possess-cloud/v1`）——逐字节双向绑定核验：** `tag 14` 准入前，VM 在域 `"lody-e2ee/possess-cloud/v1\0"` 下对规范 CBOR `[genesis(32), keyBundle, machineId(bstr 1..256)]` 双签（`deviceSignature` + `controlSignature`）。批准端（Owner/Admin `kind = 0`）与托管后端都必须验证双签名，并**逐字节核对**：本工作区的 `genesis(32)`、`tag 14` 中的 `keyBundle`、`tag 14` 中的 `machineId` 与 `possessionDigest == SHA-256("lody-e2ee/possess-evidence/v1\0" || evidence)`。托管后端在工作区整个生命周期内不可变保存该证据原始字节。
- **准入与原子原地换钥（`tag 14` — `admitCloudMachine`）：**
  - 由活跃 `owner` 或 `admin` 的 `kind = 0` 个人设备以复合控制签名（§2.3）签发。
  - **首次准入（`replaces == null`）：** 要求 `machineId` 在 `devices`（`kind = 1`）与 `cloudMachines` 中均未处于活跃状态；要求 `activeCloudMachines + 1 <= 64` 且 `lifetimeCloudMachines + 1 <= 512`；设置 `generationId = cloudDeviceId`。
  - **原子原地换钥（`replaces == oldCloudDeviceId`）：** 要求 `oldCloudDeviceId` 在 `cloudMachines` 中活跃且 `old.machineId == machineId`；原子地将 `oldCloudDeviceId` 标为非活跃并插入新 `cloudDeviceId`（继承 `generationId = old.generationId`）；消耗 `0` 个活跃名额（在 64 上限处仍可成功）与 `1` 个累计名额（`lifetimeCloudMachines + 1 <= 512`）。因通道资源按 `cloudDeviceId` 命名，`MachineFlock` 与 RPC 通道密钥在 `docEpoch = 0` 自动轮换。旧会话授权**不在本地迁移**，换钥后须重新授予新 `cloudDeviceId`（怀疑云盘泄露时按第 1 项决定配一次 `K_e` 换代）。
- **撤销（`tag 15` — `revokeCloudMachine`，及原子 `tag 16` — `revokeCloudMachineAndPublishEpoch`）：**
  - 由活跃 `owner` 或 `admin` 的 `kind = 0` 个人设备签发。`tag 15` 与 `tag 16` 对不存在或已撤销（`active == false`）的 `targetCloudDeviceId` 均必须明确以 `invalid-operation` **拒绝**。
  - **`tag 15`：** 将 `targetCloudDeviceId` 在 `cloudMachines` 中标为非活跃并置 `rotationRequired = true`（与 `tag 5` 对称）。
  - **`tag 16`（原子硬驱逐）：** 当且仅当 `tag 15` 紧接 `tag 7` 在此位置按序均有效时有效；原子地将 `targetCloudDeviceId` 标为非活跃、推进 `currentEpoch` 至 `epoch`、清除 `rotationRequired = false` 并记录 `(commitment, historyPacket)`。按第 1 项决定，保留白皮书 0.21 的 15 分钟旧代宽限，撤机保证如实限定为“被撤销云机无法解密以 `K_{e+1}` 封装的内容”。
- **VM 首次启动的经认证锚点交付（`CloudMachineBootstrapAnchorV1`）：**
  - *独立锚点交付渠道（选用：开通时用户侧带外交付，对比将工作区参数写进 VM 镜像）：* 批准的 Owner/Admin `kind = 0` 设备签发 `CloudMachineBootstrapAnchorV1`，并在用户侧一次性开通引导载荷中直接交付给 VM（类比 `RemoteMachineOffer` §16.1）。*理由：* 避免把工作区专属状态烤进共享 VM 镜像，同时使创世与检查点信任完全独立于不可信的运行时账本响应。
  - *格式*（账本规范 CBOR 子集，域 `"lody-e2ee/cloud-machine-anchor/v1\0"` 下的 ECDSA-P384 `96 B` 设备签名）：
    ```text
    CloudMachineBootstrapAnchorBodyV1 = [
      1,                        // version = 1
      workspaceIdUtf8,          // bstr(1..128)
      genesis,                  // bstr(32)
      approverDeviceId,         // bstr(32)
      approverSigningPublicKey, // bstr(97): SEC1 非压缩 P-384
      targetCloudDeviceId,      // bstr(32)
      provisioningId,           // bstr(16)
      checkpointPosition,       // uint (0 或 129 * k)
      checkpointHash,           // bstr(32)（checkpointPosition == 0 时等于 genesis）
      expiresAt,                // uint（Unix UTC 毫秒）
    ]
    ```
  - *VM 必做校验：* 在信任任何网络响应前，VM 必须：（1）核对 `targetCloudDeviceId == ownCloudDeviceId`、`provisioningId == ownProvisioningId` 且 `now < expiresAt`；（2）**一次性 `provisioningId` 与同原件续办：** 首次验签通过即持久化 `(provisioningId, anchorDigest = SHA-256(anchorBytes))`——同一份锚点原件可用于恢复未完成的开通直至 `tag 14` 加入完成，换一份不同原件复用同一 `provisioningId`（或开通完成后再次复用）一律拒绝；（3）用 `approverSigningPublicKey` 验签；（4）从 `(checkpointPosition, checkpointHash)` 拉取并确认 `approverDeviceId` 在该链上为活跃 Owner/Admin `kind = 0` 设备，**且逐字节校验 `approverSigningPublicKey == ledger.devices[approverDeviceId].signingPublicKey`**；（5）核验自身 `tag 14` 准入。VM 绝不接收 `K_e` 或 `historyPacket`。

### 1.2 执行鉴权、分叉处理与写权*（第二段：迭代中，CM-3 实现前必须定稿）*

**要保证什么：** 被攻破的云机无法跨机控制任何设备、首版不能给自己发任务、无法被 Guest 唤醒或触发、无法在过期账本上执行、无法执行缺少目标/策略/调用者/授权核验的任务、截止后实时新写被拒，且无法向白名单与 `(grantorDeviceId, grantId)` 绑定之外的资源或用途写帧。

- **硬单向控制（`authorizeCloudMachineExecution`）与 VM 逐任务核验：**
  - **零发起权：** 云机不在 `devices` 中，任何由 `cloudDeviceId` 签发的主账本 `ExecutionIntent`（`kind = 1, 2, 3`）、Machine RPC 请求（用途 `8`）或跨机定时任务均自动被拒绝。
  - **自指输入与定时任务（第 7 项决定）：** 首版一律禁用（定时任务亦关闭）；后续若需支持，采用用户 `kind = 0` 设备批准的 `"propose"` 流程。
  - **允许的控制方：** 主账本 `devices` 中活跃 `owner`、`admin`、`member` 的活跃 `personal`（`kind = 0`）或本地 `machine`（`kind = 1`）设备；硬拒绝 `guest`、`recovery`（`kind = 2`）与其他云机。托管端唤醒入口与 `authorizeCloudMachineExecution` 双重拒绝 `guest`。
  - **VM 执行前必查清单：** 执行任意任务前，VM 必须核对全部六项：（1）调用者在已验证主账本（`<= 15 分钟` 新鲜度）中为活跃非 Guest 的 `kind = 0/1` 设备；（2）当前已验证的 `OrgMachineSharingPolicyV1` 允许该调用者访问本 `(machineId, generationId)` 与项目/会话；（3）除授权方资格外，**独立核对调用者对私密/受限会话 `S` 的具体操作权**——**不得照搬** CLI 的 `authorizeSessionExecution`/`authorizeHistoryRead`（`feature-rpc.ts:268-278` 在调用者有项目执行权时会直接放行），而是直接对照 `currentOrgEpoch` 当前已提交的 CAS 胜出 `SessionAccessListSnippetV1` 核验：**只读操作**（如 `session-read` / 历史读取）要求调用者属于 `writerMembershipIds ∪ readerMembershipIds`，**写/执行操作**（发送提示词、变更类工具、写入会话/Roost/评论帧）要求调用者属于 `writerMembershipIds`；每次访问 **`sharedEntries`** 中的资源时，VM 还必须按该资源的 **`ownerSessionId`** 独立核对**调用者**的具体读写权限；**分页返回时，每页交付前重新核对调用者权限，撤权后的页面立即停止交付**；（4）云机执行意图（`kind = 5`，第 2 部分 §14.1）显式绑定本 VM **当前活跃的 `targetCloudDeviceId`** 与 **`(grantorDeviceId, grantId)`**，使原地 `tag 14` 换钥后旧意图立即失效；（5）对应会话存在活跃、未过期且匹配的 `ScopedKeyGrantV1`（`(grantorDeviceId, grantId)`、`sessionId`、`orgEpoch == currentOrgEpoch`、`access`）；（6）任务去重标识（`requestId` / `intentId`）未被执行过。
  - **支持多帧（`progress` + 最终帧）并绑定完整无冲突请求原件的 RPC 回复（有界组装缓存）：** 因 `requestId` 与载荷在加密 RPC 密文内，每条 `purpose = 8`（`rpc-request`）请求帧的外层认证（未加密）流信封携带 **`(rpcRequestId(16), requesterDeviceId(32), targetCloudDeviceId(32), expiresAt(uint), partIndex(u32), partCount(u32))`**，六者同步通过 `additionalData` 绑定到每条内层 `purpose = 8` `ContentFrameV1` 的 AEAD 与设备签名（防网关篡改或混拼分帧）。照搬 SDK 边界（`packages/loro-streams-rpc/src/e2ee-feature-client.ts`），无钥网关对组装缓存施加严格上限：**每个请求最多 `128` 片（`1 <= partCount <= 128`）**、**最多同时组装 `32` 个请求**、**全部在途组装缓存总字节上限**，以及 **`now >= expiresAt` 立即截止淘汰**。网关校验每个分帧，拒绝越界 `partIndex`、不一致的 `(partCount, requesterDeviceId, targetCloudDeviceId, expiresAt)` 或同一 `partIndex` 的冲突重复帧，**只在收齐全部 `partCount` 帧（`0..partCount-1`）且无冲突时，才建立待回复状态**。收齐后，网关与端侧统一按 `packages/loro-streams-rpc/src/e2ee-feature-client.ts:112-121, 193-245` 计算完整请求摘要：按顺序以 4 字节大端长度前缀拼接全部请求分帧 `packFrames = u32be(len(frame_0)) || frame_0 || ... || u32be(len(frame_{n-1})) || frame_{n-1}`，计算 **`requestDigest = SHA-256(packFrames)`**。每条 `purpose = 9`（`rpc-response`）外层信封携带 **`(rpcRequestId(16), requestDigest(32), responseSeq(u32 >= 0), isFinal(bool))`**，四者同样绑定进内层回复帧的 `additionalData`。对每个已授权待处理的 `(rpcRequestId, requestDigest)`，无钥网关按单调递增序号 `responseSeq = 0, 1, 2, ...` 放行 `isFinal = false` 的 `progress` 帧，直至唯一一条 `isFinal = true` 终态帧；**终态（`isFinal`）、取消与同原件重试均依据 `(rpcRequestId, requestDigest)` 判定**：一旦 `now >= expiresAt`、请求方取消 `(rpcRequestId, requestDigest)` 或已接收该请求对应的 `isFinal = true`，网关立即拒绝后续所有进度帧与终态帧。若 VM 因超时重试已接受的 `(rpcRequestId, requestDigest, responseSeq)`，仅当 `SHA-256(frame)` 与该序号原件完全一致时幂等放行，冲突载荷一律拒绝。
- **发送任务与秘密前的调用端校验：** 调用方客户端经云机通道发送任何会话任务载荷、Role 提示词或 MCP 配置**之前**，必须先按 `(sessionId, granteeDeviceId, grantorDeviceId, grantId, access)` 核对当前活跃授权。能操作其他设备或管理工作区的长期 bearer 凭据（`packages/shared/src/mcp-authentication.ts`）不得通过 `rpc-secret` 注入云机，注入的 MCP 凭据必须限权委托或明确排除。
- **工作区级共享策略（第 6 项决定）：** `OrgMachineSharingPolicyV1` 由活跃 `owner`/`admin` 的 `kind = 0` 设备在 `"lody-e2ee/org-machine-sharing/v1\0"` 下复合签名，绑定 `(workspaceId, genesis, machineId, generationId)`，存于该云机的 `MachineFlock`（云机可直接读取），以单调 `revision` + `previousDigest` CAS 处理并发编辑；与[机器共享规范](../../../../specs/e2ee/machine-sharing.zh.md)（43–58 行）一致，降级管理员的提交时资格由托管端 CAS 校验。
- **分叉声明冲突：** 主账本任意 `owner` 或 `admin` 成员发出的冲突分叉声明即暂停云机工作区，由 Owner/Admin 的 `kind = 0` 个人设备按 `lody-e2ee/fork-resolution/v1\0` 解决。
- **严格 15 分钟新鲜度：** 云机无 4h/24h 离线宽限（[故障新鲜度规范](../../../../specs/e2ee/execution-freshness-outage.zh.md)），主账本新鲜度超过 15 分钟即闭门拒绝。
- **禁止客户端代签绕过：** 客户端不得把云机输出重新签名写入云机无权写入的资源（如 `{workspaceId}:meta` 或 `WorkspaceFlock`）。

### 1.3 资源映射、委托授钥、信箱、登记表与写入历史*（第二段：迭代中，CM-3 实现前必须定稿）*

**要保证什么：** 授钥资源名与真实客户端加密资源完全一致；子会话默认不附带父级 `fi`/`fis`；全部授权（含只读）在 `WorkspaceFlock` 可审计；换代通道续期直接读取主账本 `cloudMachines` 不死锁；`read-only` 与 `access = 0` 不能写入；实时写权在截止时结束，历史重放按方案 (a) 落地。

#### 逻辑房间、流 ID、HKDF 加密资源名、用途与令牌范围对照表

令 `w = workspaceId`、`s = sessionId`、`d = cloudDeviceIdHex`（64 位小写 hex）：

| 逻辑房间 | Loro Streams `streamId` | HKDF 加密 `resource`（`formats-v1` §11.2） | 允许的云机写用途 | 云机令牌范围 |
| --- | --- | --- | --- | --- |
| 云机 `MachineFlock` | `{w}:cmf:{d}` | `flock:{w}:cmf:{d}` | `3`（`flock-update`）、`4`（`flock-snapshot`） | 读写（仅自身通道） |
| 云机 RPC 请求 | `{w}:e2ee-crpc:req:{d}` | `crpc:{d}` | *（只读；禁止写用途 `8`）* | 只读（仅自身请求流） |
| 云机 RPC 回复 | `{w}:e2ee-rpc:res:{requesterDeviceIdHex}` | `crpc:{d}` | `9`（`rpc-response`） | **按待处理请求单调 `responseSeq` 放行（`progress` + 唯一 `isFinal = true`）**（绝不给 `res:*`） |
| 会话文档 | `{w}:s:{s}` | `doc:session-{s}` | `1`（`doc-update`）、`2`（`doc-snapshot`） | 按授权给只读或读写 |
| Roost 会话历史 | `{w}:sh:{s}` | `roost:{w}:sh:{s}` | 仅 `10`（`roost-update`，无快照） | 按授权给只读或读写 |
| 预览评论 | `{w}:pc:{s}` | `doc:preview-comment-{s}` | `1`（`doc-update`）、`2`（`doc-snapshot`） | 按授权给只读或读写 |
| Code Collab 文件索引*（独立共享资源，第 3 项决定）* | `{w}:fi:{ownerSessionId}`、`{w}:fis:{ownerSessionId}` | `flock:{w}:fi:{ownerSessionId}`、`{w}:fis:{ownerSessionId}` | `3`（`flock-update`）、`4`（`flock-snapshot`） | **子会话默认省略**；仅在单独显式批准时授予 |

- **硬排除的全局资源**（绝不授钥、绝不发令牌）：`{w}:meta`（`resource: "meta"`）、`WorkspaceFlock`（`{w}:wf` / `flock:{w}:wf`）、`{w}:shortcut-index`（`flock:{w}:shortcut-index`）、`{w}:sr`（`flock:{w}:sr`）、任何 `kind = 1` 本地机通道（`mf:`/`rpc:`）及未授权会话。

#### 密封授钥对象（`ScopedKeyGrantV1`）、先写式登记表与最小权限可见范围

- **授权方资格、四类授权生效条件、关闭权限与 `(grantorDeviceId, grantId)` 归属（第 5 项决定）：**
  - 任何主账本中有写权的非 Guest 成员（且为**该会话写者**）均可从活跃 `kind = 0` 个人设备签发或续期会话授权（通道授权在 `tag 14` 准入/换钥或换代后由活跃 Owner/Admin `kind = 0` 设备签发/续期，或由看到 `K_{e+1}` 与主账本的在线成员设备幂等补发）。
  - **可验证访问来源、绑定 `orgEpoch` 的私密会话访问名单（`SessionAccessListSnippetV1`）与实时撤权：** 读端对照**主账本**确认 `grantorDeviceId` 为活跃非 Guest 成员（`owner`/`admin`/`member`）的活跃 `kind = 0` 个人设备。工作区可见会话授权全部活跃非 Guest 成员读写；对于**私密/受限会话**，访问名单的每次变更都发成签名 **`SessionAccessListSnippetV1`**（由会话创建者/授权 `kind = 0` 设备签署，绑定 `(workspaceId, genesis, sessionIdUtf8, orgEpoch, revision, writerMembershipIds, readerMembershipIds)`——严格限定于该 `orgEpoch` 且在同一 `(sessionId, orgEpoch)` 内 `revision` 严格单调递增），按 `(sessionId, orgEpoch, revision)` 经**单胜出 CAS** 提交进**网关可读、可验签的会话元数据**中*（元数据持久化/CAS 精确线格式待定，CM-3 前定稿）*——并发产生两个同 `(orgEpoch, revision)` 版本时，以 **CAS 成功**的那份为准，其余竞争版本一律拒绝。`ScopedSessionGrantBodyV1`（进而 `ScopedWriteGrantNoticeV1`）绑定 **`accessListDigest = SHA-256(committedSnippetBytes)`**（工作区可见会话为 `null`；私密/受限会话为 `bstr(32)`，受限 `sharedEntries` 亦逐条绑定 `ownerAccessListDigest`）：
    - **按操作划分的权限口径：** 签发/续期授权（`access in {0, 1, 2}`）与**写/执行操作**均要求属于 `writerMembershipIds`；**只读操作**（如 `session-read` / 历史读取）要求属于 `writerMembershipIds ∪ readerMembershipIds`。
    - **无钥网关**维护每个会话**当前已提交的 CAS 胜出 `(orgEpoch, revision, accessListDigest)`**。新名单提交时，受影响的已激活授权（原授权方所属成员已不在 `writerMembershipIds` 中）一律**立即失效**；网关对**每一条实时写帧**（以及授钥登记、信箱领取与令牌签发）都逐帧对照 `currentOrgEpoch` 当前已提交的 CAS 胜出名单复核——若引用过期 `orgEpoch`/`revision`、`accessListDigest` 非当前纪元已提交名单、授权方已不在 `writerMembershipIds` 中，或网关查不到/无法验证当前名单状态（闭门失败），网关**拒绝领取与令牌并拒绝所有实时写帧**。
    - **VM** 从网关拿到 `currentOrgEpoch` 最新 CAS 胜出 `SessionAccessListSnippetV1`（随 `ScopedKeyGrantV1` + `ScopedGrantRegistrationReceiptV1` 一同获取）并**自己验签并核对 `orgEpoch` 与 `accessListDigest`**，在激活授权、执行任务与发送实时帧前均需核验；缺少、无效或授权方/调用者不具备对应权限时，VM **拒绝激活或执行**。
  - **父会话 `fi:` / `fis:` 权限核对（授权方 + 调用者）与父资源读端证明（`sharedEntries`）：** `sharedEntries` 中共享出去的每一个父资源 `P`（如父会话的 `fi:{ownerSessionId}` / `fis:{ownerSessionId}`）：（1）网关与 VM 在授权时必须按 `P` 的**实际 `ownerSessionId`** 核对**授权方**资格（若 `ownerSessionId` 为私密/受限会话，同时核验其绑定 `orgEpoch` 的 `SessionAccessListSnippetV1` 并在 `sharedEntries` 中绑定 `ownerAccessListDigest`）后才发令牌和子钥；（2）每次访问 `P` 时，VM 还必须按 `P` 的 `ownerSessionId` 独立核对**实际调用者**的具体读写操作权；（3）为使父资源 `P` 的读端（可能无权访问子会话 `C`）能按复合编号 **`(grantorDeviceId, grantId)`** 取得并验证针对 `P` 的写入证明，授权方须在 `P` 的元数据流（或 `P` 的只增验签集合）中按 `(grantorDeviceId, grantId)` 发布一份**仅包含授权正文签名、不含子会话 `C` 内容的父资源授权证明**。
  - **给 VM 的可验证登记凭据（`ScopedGrantRegistrationReceiptV1`）：** 因 VM 没有 `WorkspaceFlock` 的读权限，`kind = 0` 授权方在将任意授权写入 `WorkspaceFlock` 后立即签发登记回执（域 `"lody-e2ee/scoped-grant-receipt/v1\0"`，ECDSA-P384 `96 B`，规范 CBOR `[1, genesis(32), grantId(16), grantorDeviceId(32), granteeDeviceId(32), grantBodyHash(32), ledgerPosition(uint), ledgerHead(32)]`），随 `ScopedKeyGrantV1` 经信箱一同投递。VM 须先验签该回执再激活任何授权。
  - **按四类授权分别定义的生效条件：**
    1. **通道（`grantKind = 1`）：** `ScopedKeyGrantV1` 与匹配的 `ScopedGrantRegistrationReceiptV1` 均验签通过（且 `grantorDeviceId` 在主账本中为活跃 `kind = 0` 合格设备）即生效。
    2. **B1 摘要（`grantKind = 2, access = 0`）：** `ScopedKeyGrantV1`（`sealedBox = null`、`entries`/`sharedEntries` 为空）、`ScopedGrantRegistrationReceiptV1` 及（私密/受限会话的）`SessionAccessListSnippetV1` 均验签通过即生效——**无需 `ScopedWriteGrantNoticeV1`**，不给原会话密钥，也不给原会话流令牌。
    3. **只读（`grantKind = 2, access = 1`）：** `ScopedKeyGrantV1`（含会话读密钥的 `XWingSealedBox`）、`ScopedGrantRegistrationReceiptV1` 及（私密/受限会话的）`SessionAccessListSnippetV1` 均验签通过（且 `sharedEntries` 按实际 `ownerSessionId` 核验通过）即生效——**无需 `ScopedWriteGrantNoticeV1`**，仅授只读流令牌。
    4. **读写（`grantKind = 2, access = 2`）：** `ScopedKeyGrantV1`、`ScopedGrantRegistrationReceiptV1` 及（私密/受限会话的）`SessionAccessListSnippetV1` 验签通过（且 `sharedEntries` 按实际 `ownerSessionId` 核验通过并在父资源 `P` 元数据流发布不含 `C` 内容的证明）**且**由**存储层将可独立验签的 `ScopedWriteGrantNoticeV1` 原件（明文签名 CBOR）与对应流帧作为同一条记录原子提交**至 `{w}:s:{s}`（及适用时的父资源 `P` 元数据流）；因通知原件与帧在同一条原子记录内，网关与读端可直接在该单条记录上验签并核对摘要后才开放 `read-write` 令牌与写权*（原子记录精确线字段待定，CM-3 前定稿）*。
  - **显式关闭授权的权限规则（`ScopedGrantCloseV1`）与网关持久关闭状态：** 只有活跃 `owner`/`admin` 的 `kind = 0` 个人设备或**原授权方（`grantorDeviceId`）**可以签发 `ScopedGrantCloseV1`（域 `"lody-e2ee/scoped-grant-close/v1\0"`，对 `[1, genesis(32), grantorDeviceId(32), grantId(16), closerDeviceId(32), ledgerPosition(uint), ledgerHead(32)]` 的复合控制签名）。验证方必须校验 `closerDeviceId` 的身份、活跃 `kind = 0` 资格（Owner/Admin 或 `closerDeviceId == grantorDeviceId`）与复合签名。授权方在主账本中失格（`tag 3` 降级 Guest、`tag 5`/`tag 12` 撤设备、`tag 8`/`tag 10` 移除成员）也会自动关闭其实时写权。网关按复合编号 **`(grantorDeviceId, grantId)`** **持久记录**关闭状态；网关重启后从持久记录恢复全部关闭记录，并对照已验证主账本与最新私密会话写者名单 `revision` **重新检查实时写权**后才放行写帧。
  - **四处统一绑定复合编号 `(grantorDeviceId(32), grantId(16))`：** 统一选用 **`(grantorDeviceId, grantId)`**（优于 `grantBodyHash`：关闭授权时无需携带或重算整份 `grantBody`，归属天然绑定签发方且冲突判定清晰），一致用于：（1）**登记去重与冲突检查**（同一 `(grantorDeviceId, grantId)` 对应不同规范 `grantBody` 字节时双向拒绝，其他成员复用同号 `grantId` 互不干扰）；（2）**帧认证数据（`ScopedFrameAdditionalData`）与外层流信封**；（3）**`kind = 5` 云机执行意图签名字节（§14.1）**；（4）**`ScopedGrantCloseV1` 关闭查询**。
- **授权正文**（严格采用**账本 CBOR 子集**——不含 `tstr`；`sessionIdUtf8` 为严格 UTF-8 `bstr(1..256)`，`hkdfResourceUtf8` 沿用 `formats-v1` §11.2 的 **`1,024` 字节**上限（`bstr(1..1024)`），并按 §1.3 资源表逐项校验精确模式——`flock:{w}:cmf:{d}`、`crpc:{d}`、`doc:session-{s}`、`roost:{w}:sh:{s}`、`doc:preview-comment-{s}`、`flock:{w}:fi:{ownerSessionId}`、`flock:{w}:fis:{ownerSessionId}`）：
  ```text
  ScopedChannelGrantBodyV1 = [
    1,                // grantVersion = 1
    1,                // grantKind = 1（云机通道）
    genesis,          // bstr(32)
    grantId,          // bstr(16)
    grantorDeviceId,  // bstr(32)（主账本 devices 中活跃 kind = 0）
    granteeDeviceId,  // bstr(32)（主账本 cloudMachines 中活跃 cloudDeviceId）
    granteeMachineId, // bstr(1..256)，严格 UTF-8
    orgEpoch,         // uint (u32)
    expiresAt,        // uint（Unix UTC 毫秒）
    ledgerPosition,   // uint (u64)
    ledgerHead,       // bstr(32)
    entries,          // array(1..N) of [hkdfResourceUtf8(bstr 1..1024), purposeScope(u16 位掩码), docEpoch(u16 = 0), keyCheck(bstr(32))]
  ]

  ScopedSessionGrantBodyV1 = [
    1,                // grantVersion = 1
    2,                // grantKind = 2（会话）
    genesis,          // bstr(32)
    grantId,          // bstr(16)
    grantorDeviceId,  // bstr(32)（主账本 devices 中活跃 kind = 0 且为已验证的 sessionId 写者）
    granteeDeviceId,  // bstr(32)（主账本 cloudMachines 中活跃 cloudDeviceId）
    granteeMachineId, // bstr(1..256)，严格 UTF-8
    sessionIdUtf8,    // bstr(1..256)，严格 UTF-8：显式绑定的已批准会话 ID
    orgEpoch,         // uint (u32)
    access,           // uint（0 = summary-only，1 = read-only，2 = read-write）
    expiresAt,        // uint（Unix UTC 毫秒）
    ledgerPosition,   // uint (u64)
    ledgerHead,       // bstr(32)
    accessListDigest, // bstr(32) | null：私密/受限会话为已提交 SessionAccessListSnippetV1 的 SHA-256；工作区可见会话为 null
    entries,          // array(0..N) of [hkdfResourceUtf8(bstr 1..1024), purposeScope(u16 位掩码), docEpoch(u16 = 0), keyCheck(bstr(32))]
                      // （access == 0 时必须为空；access in {1, 2} 时至少 1 条会话资源）
    sharedEntries,    // array(0..M) of [hkdfResourceUtf8(bstr 1..1024), purposeScope(u16 位掩码), docEpoch(u16 = 0), keyCheck(bstr(32)), ownerAccessListDigest(bstr(32) | null)]
                      // （access == 0 时必须为空；单独批准的共享资源，如父级 fi:/fis:）
  ]
  ```
  - **`purposeScope`（`u16` 位掩码，取值 `1..1023`）：** 第 `p - 1` 位（`1 << (p - 1)`）对应 `ContentFrameV1` 用途 `p in {1..10}`：文档 `{1, 2}` 为 `0x0003`、Flock `{3, 4}` 为 `0x000C`、**RPC 请求读钥 `{8}` 为 `0x0080`（云机只读）**、**RPC 回复写钥 `{9}` 为 `0x0100`**、Roost `{10}` 为 `0x0200`；高 6 位 `10..15` 必须为 `0`，`purposeScope == 0` 拒绝。每条必须严格匹配上表中该 `hkdfResourceUtf8` 的白名单掩码。
  - `entries` 与 `sharedEntries` 按 `(hkdfResourceUtf8 字节序, purposeScope, docEpoch)` 严格升序且无重复，绑定 `keyCheck = SHA-256("lody-e2ee/scoped-subkey-check/v1\0" || genesis || hkdfResourceUtf8 || u16be(purposeScope) || u32be(orgEpoch) || u16be(docEpoch) || subkey)`。
- **密封载荷与信封签名（B1 省略 `sealedBox`）：**
  - `access in {1, 2}`（或 `grantKind == 1`）时：`XWingSealedBox`（`formats-v1` §19.1，`info = "lody-e2ee/scoped-key-grant/v1\0"`，`aad = encodeCbor(grantBody)`）密封按 `entries` 继以 `sharedEntries` 顺序拼接的 32 字节子密钥；信封为 `encodeCbor([encodeCbor(grantBody), sealedBox, deviceSignature(96)])`，`deviceSignature` 签署 `"lody-e2ee/scoped-key-grant/v1\0" || encodeCbor(grantBody) || sealedBox`。
  - `access == 0`（**B1 摘要模式**）时：`entries` 与 `sharedEntries` 必须为空且 `sealedBox` 必须为 **`null`**（省略——绝不密封空明文）；信封为 `encodeCbor([encodeCbor(grantBody), null, deviceSignature(96)])`，`deviceSignature` 签署 `"lody-e2ee/scoped-key-grant/v1\0" || encodeCbor(grantBody)`。
  - *跨实现测试向量要求：* 独立 Python 向量必须同时覆盖（1）携带 `XWingSealedBox` 与 `entries`/`sharedEntries` 的普通授权，以及（2）`access = 0`、`sealedBox = null` 的 B1 摘要授权。
- **最小权限可见范围（第 2 项决定）：**
  - **默认方案 A（`access = 1` 或 `2`）：** 单会话授权，仅覆盖被授权的这一个会话（HKDF 单向绑定 `resource`，其他会话密钥无法派生），默认仅当前 `orgEpoch`，历史 `orgEpoch` 须显式勾选。
  - **B1 摘要模式（`access = 0`）：** `entries`/`sharedEntries` 均为空、不密封任何原会话子密钥、换不到原会话的任何流令牌；客户端经云机通道发送交接摘要。
  - **B2**（交接后换用独立密钥实现连续读写）推迟。
- **先写式 `WorkspaceFlock` 登记表与不依赖 `K_e` 的密封信箱（第 4 项决定）：**
  - 授权经由按 `(genesis, granteeDeviceId)` 索引的不依赖 `K_e` 密封信箱投递：`tag 14` 提交后投递初始通道授权；任意换代（`tag 7/8/11/12/16`）后直接读取已验证主账本 `cloudMachines` 投递 `e+1` 通道授权。
  - **严格先写顺序（按 `(grantorDeviceId, grantId)` 幂等与去重）：** `kind = 0` 授权方必须先确认 `granteeDeviceId` 在已验证主账本 `cloudMachines` 中活跃，在 `WorkspaceFlock` 持久化可核验的授权记录（**包括只读授权**，第 4 项决定）并提交签名公开元数据，信箱之后才允许领取 `ScopedKeyGrantV1`；信箱去重统一按 **`(grantorDeviceId, grantId)`** 索引。

#### `(grantorDeviceId, grantId)` 帧绑定、无钥网关与写入历史（方案 (a)）

- **复合 `additionalData`（内层 `ContentFrameV1` 零改动）：**
  ```text
  ScopedFrameAdditionalData =
    "lody-e2ee/scoped-grant-aad/v1\0" (30 B)
    || grantorDeviceId(32)
    || grantId(16)
    || u16be(len(baseAdditionalData))
    || baseAdditionalData
  ```
  （`baseAdditionalData` 为既有 SDK 认证数据，如 Roost 的 51 字节 `lsce::envelope_aad`，无则为空；总长 `<= 1,024 B`）。外层流信封携带 `(scopedGrantorDeviceId(32), scopedGrantId(16))`（`48 B`）。
  - **无密钥托管网关：** 重建 `ScopedFrameAdditionalData`，直接从已验证主账本 `cloudMachines` 解析 `signingPublicKey`，验证 `ContentFrameV1` 的 ECDSA-P384 设备签名并核对 `(grantorDeviceId, grantId)` 的后端可见写授权元数据与白名单。
  - **持有会话子钥的客户端读端：** 重建 `ScopedFrameAdditionalData`，核验 `ScopedWriteGrantNoticeV1`（根植于主账本 `kind = 0` 授权方）与主账本 `cloudMachines[frame.signerDeviceId]`，验证 `ContentFrameV1` 签名，再验证 **AEAD 标签**并解密。*（离线读端只需主账本 + 该会话文档即可完成全部历史验签。）*
- **复合签名读写通知（`ScopedWriteGrantNoticeV1`）：** 签发 `read-write` 会话授权（`access == 2`）时，授权方在 `"lody-e2ee/scoped-write-notice/v1\0"` 下对 `encodeCbor(ScopedSessionGrantBodyV1)` 复合签名并追加到会话文档的只增验签集合（忽略 CRDT 删除）。
- **写入历史模型——方案 (a)（第 10 项决定）：**
  - **实时接受（读端与网关口径一致）：** 实时读端接受云机帧当且仅当：`(scopedGrantorDeviceId, scopedGrantId)` 重建 `ScopedFrameAdditionalData` 且以 `cloudMachines[frame.signerDeviceId].signingPublicKey` 验签与 AEAD 校验通过；`frame.signerDeviceId` 在主账本 `cloudMachines` 中当前**活跃**；存在 `(grantorDeviceId, grantId)` 对应的有效 `ScopedWriteGrantNoticeV1`（`access == 2`）；**强制 `frame.signerDeviceId == notice.granteeDeviceId`**；`(hkdfResourceUtf8, purpose, docEpoch)` 逐项匹配 `notice.entries` 或 `notice.sharedEntries`；`frame.orgEpoch == notice.orgEpoch == currentOrgEpoch`；授权方在主账本 `devices` 中仍具资格；对于私密/受限会话，**`currentOrgEpoch` 当前已提交的 CAS 胜出 `SessionAccessListSnippetV1`** 仍包含授权方的 `writerMembershipIds`（与网关实时校验一致——未通过当前名单、只能证明历史资格的帧不走实时接受，改走下方历史规则）；`notice.expiresAt` 未过期；且未收到 `(grantorDeviceId, grantId)` 的有效 `ScopedGrantCloseV1`。
  - **截止后历史重放（方案 (a)，不新增排序凭据——按[白皮书 0.21](../../../../specs/e2ee/whitepaper.zh.md)约第 138 行让步，范围限定在 `orgEpoch`）：** 读端仅在满足以下条件时接受历史云机帧：`frame.signerDeviceId == notice.granteeDeviceId`、`frame.signerDeviceId` 存在于主账本 `cloudMachines`（活跃或历史）、同一 `(notice.grantorDeviceId, notice.grantId)` 不存在冲突正文，且存在有效的复合签名 `ScopedWriteGrantNoticeV1`（`access == 2`，匹配 `(grantorDeviceId, grantId)`、`(hkdfResourceUtf8, purpose, docEpoch)`、`orgEpoch`），其 **`notice.orgEpoch` 等于所引用 `notice.ledgerHead` 所在的 `orgEpoch`**，并且在**同一个 `notice.ledgerHead`** 上同时满足：（1）`notice.grantorDeviceId` 为活跃非 Guest 的 `kind = 0` 合格设备，**且**（2）`notice.granteeDeviceId` 在 `cloudMachines` 中处于**活跃**状态。不另增账本外排序凭据：
    - **从检查点加入的读端核验早期授权（不改 `SnapshotV7`）：** 若从检查点加入的读端遇到 `notice.ledgerHead` 早于本地检查点的历史 `ScopedWriteGrantNoticeV1`，则按需经分页 `history` 接口（[`snapshot-join.zh.md`](../../../../specs/e2ee/snapshot-join.zh.md)）**补拉所需账本段**，**先证明 `notice.ledgerHead` 是本地已认证检查点的祖先**（从 `notice.ledgerHead` 连续哈希链接回本地已认证检查点哈希与位置，并对照 `genesis` 验真），核对 `notice.ledgerHead` 处的授权方资格、接收云机活跃状态及 `orgEpoch` 后再**本地缓存**。对于私密/受限会话，历史 `ScopedWriteGrantNoticeV1` 还必须关联匹配 `notice.accessListDigest`（及受限 `sharedEntries` 的 `ownerAccessListDigest`）且 `snippet.orgEpoch == notice.orgEpoch` 的可验签 **`SessionAccessListSnippetV1`** 证据，供历史读端核验授权方的会话写者身份（这不改变已拍板的同一 `orgEpoch` 内排序让步）。`SnapshotV7` 零格式改动。
    - 授权通知只对其引用的 `ledgerHead` 所在的 `orgEpoch` 有效；换代（`K_e -> K_{e+1}`）之后，被移除/撤销/降级的成员绝无法再为新纪元（`e+1`）补造授权。
    - 私密会话写者名单变化时，同一 `orgEpoch` 内的风险与“被撤销设备仍能用旧纪元密钥写帧”（[白皮书 0.21](../../../../specs/e2ee/whitepaper.zh.md)约第 138 行让步）严格等价，因为被移除的写者本来就持有该纪元的会话密钥。
    - 截止后首次收到的旧帧可在本地标为 `"late"` 仅作提示，仍然并入状态以保证因果依赖的成员编辑可重放。
  - **显式剩余风险：** 共谋运营方可在该云机曾获 `read-write` 写权的资源、用途和纪元（含显式关闭、`tag 15` 或 `tag 14` 换钥未推进 `orgEpoch` 时的当前纪元）补写云机签名帧；但仍**无法**写入未授权会话、`read-only`/`access = 0` 会话或新纪元（`K_{e+1}`），旧帧不能冒用新 `grantId`，不能伪造成员（`kind = 0/1`）签名，对 `K_e` 机密性与单向控制零影响。

### 1.4 托管端与应用契约*（第二段：迭代中，CM-3 实现前必须定稿）*

- **设备绑定的工作区级凭证：** VM 访问托管后端只能使用绑定自身 `cloudDeviceId` 的工作区级凭证，绝不使用成员账号会话或旧 CLI token。
- **Loro Streams 与传输范围：** `{workspaceId}:ledger:{genesisHash}`（只读，用于 15 分钟主账本新鲜度与意图校验）；自身密封授权信箱（`cloudDeviceId`，读/确认）；自身 `MachineFlock`（`{workspaceId}:cmf:{d}`，读写）；自身 RPC 请求流（`{workspaceId}:e2ee-crpc:req:{d}`，只读）、按已授权待处理请求绑定的 RPC 回复流写权（`{workspaceId}:e2ee-rpc:res:{requesterDeviceIdHex}`，绝不给 `res:*`）及基于已验证 `transportPublicKey` 的 iroh 直连；仅限自身 presence；按 §1.3 对照表授予的会话流（`s:`、`sh:`、`pc:`，以及仅在显式单独批准时的 `fi:`/`fis:`）；仅限已授权会话的附件中继。
- **任务接收与 Role/MCP 注入：** 只经由自身 `MachineFlock`（`cmf:`）与 RPC/iroh 通道接收任务（不走 `{workspaceId}:meta`）；调用端先核对当前活跃授权（§1.2），按轮次注入解析后的 Role 指令与限权 MCP 配置/秘密（`rpc-secret` v2）。

---

## 第 2 部分：对 `formats-v1` 的具体改动清单（直接写入 v1，不新开版本号）

第一段条目（`§3.3`、`§4.3/§4.4`、`§4.5`、`§5.4`、`§6.2/§6.3`、`§7.1`、`§15`、`§20 A 部分`）**已定稿**，直接合入 `specs/e2ee/formats-v1.{md,zh.md}` 作为 GA 前 v1 基础格式的一部分（保持 `recordVersion = 2`、`stateDigestVersion = 1`、`snapshotVersion = 7`，**不引入 `capability 3`**）。第二段条目（`§14.1` `kind = 5`、`§20 B 部分`）处于**迭代中**，须在 CM-3 实现前定稿：

| `formats-v1` 章节 | 具体改动 |
| --- | --- |
| **§3.3 密钥唯一性** | 将全局分量公钥唯一性（`controlMlDsa`、共用 `p384`（含 `controlP384` 与 `signingP384`）、`encryption`、`transport`）及 `deviceId` 唯一性扩展到 **`devices ∪ cloudMachines`**（含活跃与历史）。 |
| **§4.3 / §4.4 新增基础 tag `14`、`15`、`16`** | 新增 3 个基础操作 tag（无 capability 门槛）：<br>• `14` `admitCloudMachine`：`[14, keyBundle, possessionDigest(32), machineId(bstr 1..256), replaces(cloudDeviceId(32) \| null)]` —— Owner/Admin `kind = 0` 复合签名；`replaces == null` 校验 `devices`（`kind = 1`）与 `cloudMachines` 双向活跃 `machineId` 唯一，置 `generationId = cloudDeviceId`，强制 `activeCloudMachines + 1 <= 64` 且 `lifetimeCloudMachines + 1 <= 512`；`replaces != null` 原子退役 `oldCloudDeviceId`（`old.machineId == machineId`），继承 `generationId = old.generationId`，消耗 `0` 活跃名额与 `1` 累计名额（`<= 512`）。<br>• `15` `revokeCloudMachine`：`[15, targetCloudDeviceId(32)]` —— Owner/Admin `kind = 0`；目标不存在或已撤销时以 `invalid-operation` 拒绝；将 `targetCloudDeviceId` 标为非活跃并置 `rotationRequired = true`。<br>• `16` `revokeCloudMachineAndPublishEpoch`：`[16, targetCloudDeviceId(32), epoch(u32 >= 1), commitment(32), historyPacket(72)]` —— Owner/Admin `kind = 0`；原子 `tag 15` + `tag 7`（与 `tag 12` 对称；目标不存在或已撤销时明确拒绝）。<br>• 同步更新 `tag 4`（`admitDevice`，`kind = 1`，`replaces == null`）：若 `machineId` 在 `cloudMachines` 中当前活跃则拒绝（**双向唯一**）。<br>• 确认 `tag 13`（`checkpoint`）：签名者查找严格限定在活跃 `devices`（`kind in {0, 1, 2}`），结构上天然拒绝 `cloudMachines`。 |
| **§4.5 上限、切换门槛与停机规则** | 写入工作区级云机配额（`<= 64` 活跃、`<= 512` 累计，独立于 `4,096` 活跃持钥上限及能力 2 的 `32/128` 个人上限）；确认组织密钥收件集合严格为活跃 `devices`（排除 `cloudMachines`）。**预发布切换与最低客户端版本门槛：** 版本号不变（E2EE 仍在 GA 前白名单阶段；已发布的 `v0.119.0` 与 `nightly.3` 均为 v5，18 项 v7 仅存在于开发版）。因已发布的 v5 把来源错误归为 `source` 且不写本地停机标记、预发布 `8fe41cf1a` v7 也只在拿到 `(position, head)` 时才写停机标记，切换**不依赖旧二进制在本地持续停机**：（1）**重建切换前已有的全部 E2EE 工作区**（获得新 `genesis`，旧客户端缓存的旧工作区不再推进）；（2）托管后端同步启用**最低客户端版本门槛**，拒绝全部旧构建（v5 含 `v0.119.0`/`nightly.3`，以及截至 `8fe41cf1a` 的旧 18 项 `SnapshotV7` 开发构建）的在线请求。 |
| **§5.4 新增持有证据（`possess-cloud/v1`）** | 规范 CBOR `[genesis(32), keyBundle, machineId(bstr 1..256)]`，在 `"lody-e2ee/possess-cloud/v1\0"` 下双签（`deviceSignature` + `controlSignature`）；`possessionDigest = SHA-256("lody-e2ee/possess-evidence/v1\0" || evidence)`；批准端与托管后端均逐字节核对工作区 `genesis`、`tag 14` 的 `keyBundle`、`machineId` 与证据摘要，后端不可变留存至工作区删除。 |
| **§6.2 / §6.3 状态摘要（保持 `stateDigestVersion = 1`）** | 新增第 5 棵 RFC 9162 §2.1 Merkle 根 **`cloudMachinesRoot`**，叶子 `CloudMachineLeaf (227 + len B) = cloudDeviceId(32) \|\| active(u8) \|\| generationId(32) \|\| u16be(len) \|\| machineId \|\| controlMlDsaDigest(32) \|\| controlP384Digest(32) \|\| signingP384Digest(32) \|\| encryptionKeyDigest(32) \|\| transportKeyDigest(32)`，按 `cloudDeviceId` 严格升序。将 `cloudMachinesRoot` 追加为 `stateDigestInput` 第 `[11]` 项（12 元数组，保持 `stateDigestVersion = 1`）。 |
| **§7.1 快照 v7（保持 `snapshotVersion = 7`）** | 将 `SnapshotV7` 从 18 元素扩展为 **23 元素**（`[18..22]`）：`[18] cloudMachinesTable`、`[19] cloudMachineSigningKeys`（`N_c * 97 B`，与 `[18]` 按行对齐）、`[20] activeCloudControlKeys`（`N_ca * 2049 B`）、`[21] activeCloudEncryptionKeys`（`N_ca * 1216 B`）、`[22] activeCloudTransportKeys`（`N_ca * 32 B`，`[20..22]` 与 `[18]` 中活跃行对齐），无云机时均为空 `bstr`。解码校验新增：`N_ca <= 64`、`N_c <= 512`、逐行严格 P-384 预检并核对 `SHA-256(cloudMachineSigningKeys[i]) == signingP384Digest`、逐活跃行校验公钥（§3.1）+ 其余 4 项摘要 + **重算活跃 `cloudDeviceId`（§3.2）**与 `[18]` 一致、双向活跃 `machineId` 唯一、`devices ∪ cloudMachines` 全局密钥唯一及 `cloudMachinesRoot` 重算。`SnapshotManifestV7`（§7.2）与 `RetainedStateV7`（§8.1）**零格式改动**。 |
| **§14.1 云机执行意图（`kind = 5`）** | 在 §14.1 基础上新增 `kind = 5`（`cloudMachineInput`）：签名字节在 `ledgerHead(32)` 之后紧跟追加 **`targetCloudDeviceId(32) \|\| grantorDeviceId(32) \|\| grantId(16)`**（`"lody-e2ee/execution-intent/v2\0" \|\| 5 \|\| genesis(32) \|\| ... \|\| ledgerPosition(u64be) \|\| ledgerHead(32) \|\| targetCloudDeviceId(32) \|\| grantorDeviceId(32) \|\| grantId(16)`），由调用方 ECDSA-P384 设备密钥签名（`96 B`，§2.4）。`contentDigest` 复用 **`kind = 2`（`machineInput`）** 的产品层规范化（归 `packages/shared` 负责），与 `#3837` 收窄后的 §14.1 一致：规范仅定义已规范化对象的密码学规范 JSON、摘要与签名布局，跨实现向量从已规范化对象出发。持久化记录仍为 `ExecutionIntentRecordV2`（`170 B`，`kind = 5`，`227` 字符 base64url）。 |
| **§15 纪元暂存请求** | `epoch-staging-request/v2` 的 `recordHex` 允许 tag 由 `{7, 8, 11, 12}` 扩展为 **`{7, 8, 11, 12, 16}`**（收件行仍严格仅含活跃 `devices`）。 |
| **§20 域串注册表** | **A 部分：** `lody-e2ee/possess-cloud/v1\0`。**B 部分：** `lody-e2ee/cloud-machine-anchor/v1\0`、`lody-e2ee/scoped-grant-receipt/v1\0`、`lody-e2ee/scoped-subkey-check/v1\0`、`lody-e2ee/scoped-key-grant/v1\0`、`lody-e2ee/scoped-write-notice/v1\0`、`lody-e2ee/scoped-grant-close/v1\0`、`lody-e2ee/scoped-grant-aad/v1\0`、`lody-e2ee/org-machine-sharing/v1\0`。 |

---

## 第 3 部分：已合入实现返工清单与第 4/5 阶段新增实现切分

### 3.1 已合入实现的返工清单*（第一段：已定稿——即刻按此执行）*

| 编号 | 涉及模块与文件 | 具体返工内容 | 依赖 | 规模 |
| --- | --- | --- | --- | --- |
| **3R-1** | **Spec + Python 测试向量**（`specs/e2ee/formats-v1.{md,zh.md}`、`packages/e2ee-core/test/generate-ledger-v2-vector.py`、`ledger-v2-vector.json`） | 将第 2 部分改动直接合入 `formats-v1`；重生成 `ledger-v2-vector.json`（12 元 `stateDigestInput`、23 元 `SnapshotV7`、从已规范化对象出发的 `kind = 5` 云机意图向量，及 `tag 14/15/16`（含拒绝不存在/已撤销目标）、`possess-cloud/v1`、64/512 配额、双向 `machineId` 碰撞、`tag 13` 拒签云机，以及普通授权与 B1 `access = 0`/`sealedBox = null` 跨实现向量）。 | #3807 确认 | **S**（约 1–2 天） |
| **3R-2** | **第 3 阶段 `e2ee-core` 账本、快照与摘要**（`packages/e2ee-core/src/internal/ledger/{records,policy,replay,snapshot-codec,admission,verified-ledger}.ts`、`packages/e2ee-core/src/host/staging.ts`） | 新增 `tag 14/15/16`（`15`/`16` 拒绝不存在或已撤销目标）与 `possess-cloud/v1` 逐字节验证器；新增 `cloudMachines` 状态表、`64 活跃 / 512 累计` 配额、双向 `machineId` 查重（含更新 `tag 4` `kind = 1` 路径）、`devices ∪ cloudMachines` 全局密钥唯一性；完整覆盖 **`tag 16` 换代与恢复路径**（换代分类、`epochsRoot` 叶子、本地持久换代原件、retained 校验识别 `tag 16` 为换代原件、暂存信封回读、精确 CAS 恢复及“提交后重启”验收用例）；在 `stateDigest` 中计算 `cloudMachinesRoot`（`227 + len B` 叶子）；扩展 `SnapshotV7` 编解码（`[18..22]`）与逐行公钥/摘要/`cloudDeviceId` 绑定校验。 | `3R-1` | **M**（约 3–4 天） |
| **3R-3** | **托管后端 `#4596`**（账本 CAS、快照构建、证据存储、暂存、版本门槛） | 账本追加 CAS 接受 `tag 14/15/16`；`tag 14` 逐字节校验并不可变留存 `possess-cloud/v1` 证据；接入新版 `e2ee-core` 执行 64/512 配额与双向 `machineId` 校验；检查点 `SnapshotV7` 构建器写入 `cloudMachines` 表（`[18..22]`）；完整覆盖 **`tag 16` 暂存、回读与精确 CAS 恢复**；确保 `cloudMachines` 排除在 `K_e` 收件集合与 `tag 13` 签名者之外；重建切换前全部 E2EE 工作区并同步启用**最低客户端版本门槛**拒绝全部旧构建（v5 及 `<= 8fe41cf1a`）。 | `3R-2` | **M**（约 2–3 天） |
| **3R-4** | **`packages/e2ee-lab`** | 更新 lab 快照/摘要夹具与黄金测试适配 12 元 `stateDigestInput` 与 23 元 `SnapshotV7`；新增 `tag 14`（准入与原地换钥）、`tag 15`、`tag 16`（原子撤机换代 + “提交后重启”恢复）以及**切换验收**（*对已发布的 v5 与预发布 v7 `8fe41cf1a` 各验证一次：旧构建连不上重建后的工作区且被版本门槛拒绝*）。 | `3R-2`、`3R-3` | **S**（约 1–2 天） |

### 3.2 新增实现项（4x / 5x 切分与两道独立审计闸门）

`7C-G1` 属**第一段（已定稿）**；`4C-1`–`5C-2` 与 `7C-G2` 属**第二段（迭代中，CM-3 实现前必须定稿）**：

| 编号 | 范围 | 核心交付物 | 依赖 | 规模 |
| --- | --- | --- | --- | --- |
| **7C-G1** | **闸门 1 —— v1 基础格式外部审计*（第一段：已定稿；首次开放 E2EE 的前置项）*** | v1 基础格式外部密码学审计（含 `tag 14–16`、`cloudMachinesRoot`、23 元 `SnapshotV7`、`tag 16` “提交后重启”恢复与 v5/v7 切换门槛 + 工作区重建验收）。**阻塞首次开放 E2EE，不等待 `4C`/`5C` 云机运行时。** | `3R-1`、`3R-2`、`3R-3`、`3R-4`、第 7 阶段 | **S–M**（约 2–3 天） |
| **4C-1** | **委托授钥与策略密码学（`packages/e2ee-core`）** | `CloudMachineBootstrapAnchorV1`、`ScopedGrantRegistrationReceiptV1`、绑定 `orgEpoch` 的 `SessionAccessListSnippetV1`（含 `writerMembershipIds` 与 `readerMembershipIds`）、`ScopedChannelGrantBodyV1` / `ScopedSessionGrantBodyV1`（账本 CBOR 子集，绑定 `accessListDigest` 与 `ownerAccessListDigest`、`bstr(1..1024)` `hkdfResourceUtf8` 按 §1.3 资源表逐项校验、拆分 `0x0080`/`0x0100` 的 `u16` `purposeScope`、B1 `access = 0` 省略 `sealedBox`）、`ScopedKeyGrantV1`、`ScopedWriteGrantNoticeV1`（含不含子会话 `C` 内容的父资源 `P` 元数据证明与匹配 `accessListDigest` 的历史 `SessionAccessListSnippetV1` 关联）、`ScopedGrantCloseV1`（Owner/Admin 或原授权方）、`ScopedFrameAdditionalData`（绑定 `(grantorDeviceId, grantId)`）、`kind = 5` 云机意图、`OrgMachineSharingPolicyV1`；`authorizeCloudMachineExecution` + 独立私密会话调用者/操作核验（只读 → `writers ∪ readers`，写/执行 → `writers`，且每次访问 `sharedEntries` 按 `ownerSessionId` 核对调用者，配合分页撤权即时停发）；`(grantorDeviceId, grantId)` 冲突拒绝；实时新写（对照当前已提交 `SessionAccessListSnippetV1` 保持读端/网关口径一致）+ 方案 (a) 历史重放验证器（在 `notice.ledgerHead` 同时核对授权方资格与接收云机活跃状态，并先证明 `notice.ledgerHead` 为本地已认证检查点祖先后再缓存补拉历史）。 | `3R-2`、第 4 阶段设备签名原语 | **M**（约 4–5 天） |
| **4C-2** | **托管端云机隔离、信箱与限权令牌（托管后端）** | 设备绑定 VM 工作区凭证；按 `(genesis, cloudDeviceId)` 索引、按 `(grantorDeviceId, grantId)` 去重的不依赖 `K_e` 密封授权信箱（同投 `ScopedKeyGrantV1` + `ScopedGrantRegistrationReceiptV1` + 最新 CAS 胜出 `SessionAccessListSnippetV1`）；单胜出 CAS `(sessionId, orgEpoch, revision)` 访问名单元数据，新名单提交即失效受影响的已激活授权并逐帧对照当前已提交 `revision` 复核（过期或查不到状态闭门拒绝）；`sharedEntries` 按实际 `ownerSessionId` 校验授权方资格并向父资源 `P` 元数据流交付不含 `C` 内容的证明；存储层将可独立验签的 `ScopedWriteGrantNoticeV1` 原件与流帧作为单条记录原子提交后才开放 `read-write`；按 `(grantorDeviceId, grantId)` 持久记录关闭状态并在重启后恢复且重检实时写权；无钥网关 `(grantorDeviceId, grantId)` 绑定帧验签与白名单拦截；有界多帧 RPC 请求装配（`purpose = 8` `additionalData` 绑定 `(rpcRequestId, requesterDeviceId, targetCloudDeviceId, expiresAt, partIndex, partCount)`，照搬 SDK 边界：单请求 `<= 128` 片、并发组装 `<= 32`、累计字节上限与 `expiresAt` 淘汰，收齐且无冲突后才建立待回复状态）+ 统一 `requestDigest = SHA-256(packFrames)` 绑定进 `purpose = 9` `additionalData` + 单调 `(responseSeq, isFinal)` + 按 `(rpcRequestId, requestDigest)` 判定截止/取消/同原件重试；精确 Loro Streams（`cmf:{d}`、`e2ee-crpc:req:{d}`、按请求 `res:{requester}`）与会话令牌范围（默认省略 `fi:`/`fis:`、`access = 0` 零令牌）；唤醒入口拒绝 Guest。 | `3R-3`、`4C-1` | **M–L**（约 5–7 天） |
| **5C-1** | **客户端登记表、通道续期与会话交接（`e2ee-client`、`apps/cli`、桌面/Web）** | 先写式 `WorkspaceFlock` 授权登记表（含只读，按 `(grantorDeviceId, grantId)` 索引）与 `ScopedGrantRegistrationReceiptV1` / 单胜出 CAS 绑定 `orgEpoch` 的 `SessionAccessListSnippetV1` 签发与发布；`tag 14` 签发 `CloudMachineBootstrapAnchorV1`；`tag 14` 准入/换钥后的 `cmf:{d}`/`crpc:{d}` 通道初始化与 `tag 7/8/11/12/16` 换代后的 `e+1` 通道续期（直接读取已验证主账本 `cloudMachines`）；会话授权交互（默认方案 A 当前 `orgEpoch` + 可选历史 `orgEpoch`、B1 `access = 0` 摘要模式、父级 `fi:`/`fis:` 按 `ownerSessionId` 核验后显式批准并在父资源 `P` 元数据流发布不含 `C` 内容的证明）；实时读端对照当前已提交 `SessionAccessListSnippetV1` 复核（未通过者改走历史规则）；发任务前按 `(sessionId, granteeDeviceId, grantorDeviceId, grantId, access)` 核验活跃授权、`kind = 5` 意图签名与经 `rpc-secret` v2 按轮次注入 Role/限权 MCP；从检查点加入读端按需补拉账本段并先证明 `notice.ledgerHead` 为本地已认证检查点祖先后再缓存（附可验签历史 `SessionAccessListSnippetV1`）；`OrgMachineSharingPolicyV1` 管理员界面。 | `4C-1`、`4C-2`、第 5 阶段检查点加入、**第 6 阶段（`rpc-secret` v2）** | **L**（约 6–8 天） |
| **5C-2** | **云机运行时接入（`apps/cli` 云机模式）** | `possess-cloud/v1` 生成；`CloudMachineBootstrapAnchorV1` 首次启动验签（一次性 `provisioningId` 同原件续办、`expiresAt`、与账本 `approverSigningPublicKey` 逐字节核对）与检查点锚点主账本加入（零 `K_e` 接收）；严格 15 分钟主账本无宽限新鲜度；VM 逐任务必查清单（调用者、策略、独立私密会话调用者+操作核验区分 `readerMembershipIds` 与 `writerMembershipIds`、每次访问 `sharedEntries` 按 `ownerSessionId` 核对调用者及分页撤权即时停发、`cloudDeviceId`、`(grantorDeviceId, grantId)`、去重 ID）；Owner/Admin 分叉暂停与 `lody-e2ee/fork-resolution/v1\0` 解除；信箱领取、回执与自行验签最新 CAS 胜出且绑定 `orgEpoch` 的 `SessionAccessListSnippetV1`（随更新复核，及 `sharedEntries` 的 `ownerSessionId` 校验）后再激活/执行；`ScopedFrameAdditionalData` + `(scopedGrantorDeviceId, scopedGrantId)` 组帧与多帧 `(rpcRequestId, requestDigest, responseSeq, isFinal)` RPC 回复；`cmf:`/RPC/iroh 任务接收。 | `4C-2`、`5C-1`、第 5 阶段检查点加入 | **M**（约 4–5 天） |
| **7C-G2** | **闸门 2 —— 云机运行时验证与审计*（第二段；独立功能开关）*** | 跨实现向量（含普通授权与 B1 `sealedBox = null`）与负向/重放测试（零 `K_e` 投递、`tag 13` 拒签、64/512 配额、双向 `machineId` 碰撞、复制卷在 `tag 16` 后被 `K_{e+1}` 与 `cmf:`/`crpc:` 驱逐、原地换钥令旧 `cloudDeviceId` `kind = 5` 意图失效、开通中断同原件续办 vs 换原件复用 `provisioningId` 被拒、绑定 `orgEpoch` 的 `SessionAccessListSnippetV1` CAS 更新与 `accessListDigest` 绑定 + 实时失效 + 读端/网关口径一致、有项目权限但无私密会话读写权时的独立拒签 + `sharedEntries` 按 `ownerSessionId` 拒签调用者 + 分页撤权即时停发、父级 `fi:`/`fis:` 按 `ownerSessionId` 拒签授权方 + 父资源 `P` 读端不看 `C` 内容即可验真、`(grantorDeviceId, grantId)` 冲突拒绝/信箱去重/跨授权方互不干扰、通知原件与帧单条记录原子提交 + 网关重启恢复持久关闭、`ScopedGrantCloseV1` 权限校验、多帧 RPC `(partIndex, partCount)` 收齐/冲突/128 片/32 并发/总字节/过期淘汰拒绝 + `requestDigest = SHA-256(packFrames)` 绑定及取消/序号/冲突重试被拒、截止后实时新写被拒、方案 (a) 历史重放在 `notice.ledgerHead` 同时校验授权方与接收云机活跃 + 补拉历史先证祖先关系再缓存 + 历史 `SessionAccessListSnippetV1` 证据、旧帧冒用新 `(grantorDeviceId, grantId)` 被拒、`read-only`/`access = 0` 写与令牌拒绝、授权方失格自动关闭、反向控制与 Guest 唤醒拒绝）+ 运行时审计，通过后再开启独立云机开关。 | `5C-1`、`5C-2`、`7C-G1` | **M**（约 3–4 天） |

## 证据

- `packages/e2ee-core/src/internal/ledger/{records,policy,replay,snapshot-codec,admission,verified-ledger}.ts` 与 `packages/e2ee-core/src/host/staging.ts`：第 3 阶段账本、快照 v7、状态摘要与纪元暂存实现。
- `packages/e2ee-core/test/generate-ledger-v2-vector.py` 与 `packages/e2ee-core/test/ledger-v2-vector.json`：第 1 阶段第 2 部分独立 Python 向量生成器与账本向量。
- `packages/e2ee-lab`：E2EE 实验台夹具与黄金测试。
- `packages/e2ee-core/src/internal/foundation/content-format.ts`：`encodeDocumentContext`、`contentKeyInfo` 与可选 `additionalData` 外部绑定。
- `packages/shared/src/{workspace-streams-content,loro-streams-routing,preview-comment-types,mcp-authentication,encrypted-attachment}.ts` 与 `packages/loro-streams-rpc/src/e2ee-resource.ts`：精确房间到 HKDF 资源映射、MCP 凭据字段与附件密钥。
- `apps/cli/src/lib/e2ee/feature-rpc.ts`（第 268–278 行，说明云机为何不得照搬项目级短放行逻辑）与 `packages/loro-streams-rpc/src/e2ee-feature-client.ts`（第 112–121、193–245 行）：长度前缀多帧 `packFrames` 请求摘要算法。
- `apps/cli/src/lib/message-handler.ts` 与 `apps/cli/src/lib/code-collab/AGENTS.md`：子会话 `fi:`/`fis:` 解析为 `parentSessionId`。
- `packages/e2ee-core/src/internal/machine-sharing.ts` 与[机器共享规范](../../../../specs/e2ee/machine-sharing.zh.md)：`authorizeMachineExecution` 与托管端 CAS 新鲜度假设。
- `loro-crdt@1.19.1`：内存实测验证跳过帧会导致因果依赖的成员编辑停在 `pending`，而成员快照会重新带入被跳过帧的效果。
- [Roost 流格式](../../../../specs/roost-streams-format.md)、[白皮书 0.21](../../../../specs/e2ee/whitepaper.zh.md)、[formats-v1](../../../../specs/e2ee/formats-v1.zh.md)、[快照加入](../../../../specs/e2ee/snapshot-join.zh.md)与 [0.21 提案](2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md)。
- 验证状态：第一段（v1 基础格式）已定稿并作为 `3R` 返工依据；第二段（运行时授权与 RPC）处于迭代中，须在 CM-3（`4C`/`5C`）实现前定稿。`formats-v1` 修订、第 3 阶段返工、测试向量与第 4x/5x 运行时路径均尚未实现。
