# E2EE 低权限托管云端机器（capability 3）

Status: proposed
Translation: current

[English](2026-12-04-e2ee-scoped-cloud-machines.md)

## 摘要

平台托管的云端机器运行在服务端管理的计算环境中，容器内没有 OS 钥匙串。若在 E2EE 工作区直接沿用现行普通机器（`kind = 1`），会把工作区组织密钥 `K_e` 与全部历史交给平台，使被攻破的云机能够反向签发执行意图控制用户本地设备，并把团队云机的生命周期与配额错误地绑定在单个成员身上。本提案首先核对白皮书 0.21、`formats-v1` 与现有实现，确认支持低权限云机不阻塞当前 v1 格式冻结；随后给出冻结后通过 `capability 3` 增量引入的设计方案，定义工作区归属的 `kind = 3`（`scoped_machine`）设备类型，实现零组织密钥、单向受控、基于 X-Wing 密封盒的按对话显式授钥、严格 15 分钟新鲜度与最小化 Streams 令牌范围。本方案尚处于提案阶段，所有格式与运行时均未实现，若干编码与治理细节待 owner 拍板；在 capability 3 上线之前，E2EE 工作区不得接入平台托管云机。

## 背景

Lody 正在引入平台托管的云端机器，运行在平台托管的基础设施上，整盘持久化在云端，容器内没有硬件背书的 OS 钥匙串。若在加密工作区直接沿用[白皮书 0.21](../../../../specs/e2ee/whitepaper.zh.md)与 [formats-v1](../../../../specs/e2ee/formats-v1.zh.md) 的普通机器模型（`kind = 1`），会破坏三项核心安全与治理前提：

1. **组织密钥 `K_e` 暴露。** 在 v1 下，账本内所有活跃设备都会收到 `K_e` 与历史包（`historyPacket`）。一旦云机持有 `K_e`，平台基础设施在技术上就能解密整个工作区所有其他设备的对话与历史。
2. **反向控制风险。** `authorizeMachineExecution`（`packages/e2ee-core/src/internal/machine-sharing.ts`）允许非 Guest 的活跃设备（含 `kind = 1` 机器）作为发起方请求执行，同成员的机器甚至无需共享策略。云机一旦被攻破，就能反向控制用户本地电脑或团队机器。
3. **归属权与配额错配。** `kind = 1` 机器绑定单一 `membershipId`：开通者离职会连带撤销团队云机；其他管理员无法接手运维或更新共享策略；云机重建还会消耗个人在 capability 2 下的 `32 活跃 / 128 累计` 配额，满额后甚至会锁死个人恢复设备 `R`。

明文工作区不受上述 E2EE 约束限制。

## 第 1 部分：冻结前检查（v1 冻结就绪度）

逐条对照 `specs/e2ee/whitepaper.zh.md`（0.21）、`specs/e2ee/formats-v1.zh.md` 及现有 `packages/e2ee-core` 代码后，结论是：**该需求不阻塞当前 v1 格式冻结**，所有扩展均可在冻结后通过 `capability 3` 干净增量引入。

### 1.1 能力门控确保旧客户端绝不会把 `K_e` 误发给 `kind = 3`

- **单调声明与失败即停。** `packages/e2ee-core/src/internal/ledger/policy.ts` 的 `declareCapabilities` 允许 Owner/Admin 的活跃个人设备随时追加 `[9, [3]]`（能力只增不减）；任何 `SUPPORTED_CAPABILITIES` 不含 `3` 的验证器都会立即报 `upgrade-required` 并停止，既不会跳过记录，也不会继续重放。
- **所有入口统一先查能力。** `formats-v1` 要求全量重放、快照/检查点加入（§7.1 第 1 步）与本地保留状态恢复（§8.2）均在第一步检查 `capabilities`，遇到不支持的能力立即报 `upgrade-required` 并停在计算任何派生状态、`stateDigest` 或密钥收件集合之前。
- **杜绝向 `kind = 3` 误发 `K_e`。** 所有发送组织密钥的路径（换代暂存与补发队列）均只依据已验证的 `LedgerView` 计算收件人，且服务端 CAS 阻止已停下的旧客户端继续追加账本。因此旧客户端不可能看到 `[9, [3]]` 之后的账本状态，也绝无可能把 `K_e` 发给之后准入的 `kind = 3` 设备。
- **冻结前文字澄清（不改字节布局）。** `formats-v1` §4.5 与 §4.6 已明确写出未知 `kind >= 3`、未知操作和未知能力一律失败即停，定义了按声明位置生效的能力扩展面（新设备 kind、叶子编码、绑定表、状态表 / `stateDigestVersion`、快照版本与不持有组织密钥的设备种类），并将收件人表述调整为“所有持钥的活跃设备（v1 下所有设备种类均持钥）”。

### 1.2 内容帧 v1 与子密钥派生

- **按对话派生密钥已就绪。** 在 `formats-v1` §11.2（及 `packages/e2ee-core/src/internal/foundation/content-format.ts`）中，规范文档上下文为：
  ```text
  D = genesis(32) || orgEpoch(u32be) || docEpoch(u16be) || u16be(len(resource)) || resource
  ```
  文档类用途（`1=doc-update`、`2=doc-snapshot`、`3=flock-update`、`4=flock-snapshot`、`10=roost-update`）以 `K_e` 和 `info = "lody-document-key/v1\0" || D` 经 HKDF-SHA-256 派生 32 字节 `docKey`。按对话授钥只需把对应的派生子密钥封装发给云机，无需下发 `K_e`。
- **注意同一对话对应两个资源名。** 依据 [Loro Streams UserSpace](../../../docs/loro-streams-user-space.md)，一个对话同时包含 `{workspaceId}:s:{sessionId}`（会话状态/历史）与 `{workspaceId}:sh:{sessionId}`（Roost 会话历史）两个 `resource`。由于 `resource` 进入了 `D`，两者派生出两把不同的 32 字节 `docKey`；按对话授钥对象必须同时携带这两把派生密钥（或显式列出所授资源）。附件已由会话内独立的随机密钥保护。
- **`docEpoch` 支持单对话撤权。** `docEpoch(u16be)` 已同时进入密钥派生 `D` 与 `HeaderPrefix`（AEAD AAD 和设备签名），v1 固定为 `0`（`content-format.ts` 对非 0 报 `unsupported-document-epoch`）。capability 3 放开 `docEpoch > 0` 后，配合签名的“会话当前 `docEpoch`”登记及读端拒绝 `kind = 3` 用旧 `docEpoch` 写入的帧，即可在不触发全工作区换代的前提下即时撤销单对话授权。
- **云机自身通道子密钥。** `MachineFlock`（`{workspaceId}:mf:{machineId}`，用途 `3`/`4`）按每个 `orgEpoch` 派生一把 `docKey`；`rpc:<unpadded-base64url(machineIdUtf8)>` 使用非文档用途 `8`（`rpc-request`）与 `9`（`rpc-response`），以 `info = "lody-content-key/v1\0" || D || purposeCode` 按每个 `orgEpoch` 分别派生两把 32 字节子密钥。三者均可独立授予云机，但每次工作区换代（`K_e -> K_{e+1}`）后需要续期。

### 1.3 账本、状态摘要与快照演进

- **按 `kind` 分支的叶子编码已存在。** `formats-v1` §6.2 已按 `kind` 区分 `DeviceLeaf`（`kind = 0, 2` 为 210 B `DeviceLeafBase`；`kind = 1` 追加 `generationId(32)` 与 `machineId`）。快照解码第一步即检查能力。
- **工作区级归属在 `DeviceLeafBase.membershipId(16)` 中的编码取舍：**
  - **方案 A — 全零哨兵（`0x00 * 16`）。** 复用 `devicesTable` 固定的 210 字节行宽，快照解码改动最小。缺点是所有遍历 `devicesTable` 的逻辑都必须时刻记住 `0x00 * 16` 不存在于 `membershipsTable` 中（且需禁止真实 `membershipId` 为全零），容易埋下漏判隐患。
  - **方案 B — `kind = 3` 采用不含 `membershipId` 的新叶子形式（或独立 `scopedMachinesTable`），升级至 `stateDigestVersion = 2` 与 `SnapshotV8`。** 在类型与状态模型上彻底隔离“成员归属”和“工作区归属”，避免按成员遍历或配额统计误算云机。缺点是开启 capability 3 后需引入 `stateDigestVersion = 2` 与 `SnapshotV8`。
  - **建议：** 采用方案 B（仅在 `[9, [3]]` 之后的位置生效），两种方案均列在文末待 owner 拍板。
- **绑定表与结构不变式。** `machineBindingsTable`（`formats-v1` §7.1）目前只给 `kind == 1` 建项；在 capability 3 下，活跃 `machineId` 唯一性须跨 `kind = 1` 与 `kind = 3` 同时生效（可扩展 `machineBindingsTable` 或增设 `scopedMachineBindingsTable` 并检查互斥）。§7.1 第 3 条中与成员和 owner 相关的不变式须针对 `kind = 3` 豁免成员归属检查，同时保持 `canGovern`（`policy.ts`）仍仅认 `kind in {0, 2}`。

### 1.4 配额与 4,096 活跃设备上限

- **capability 2 的 `32 / 128` 上限不改。** 云机归属工作区而非任何个人，不消耗成员个人配额，也不会锁死恢复设备 `R`。
- **评估 4,096 上限。** `packages/e2ee-core/src/host/staging.ts` 将 `EpochStagedGroupDto.envelopes` 限制为 `4,096`，本质上是为每次换代的 X-Wing 信封数量设限。`kind = 3` 不接收 `K_e` 信封，不占暂存名额。因此 capability 3 下，4,096 上限应继续约束**持钥活跃设备**（`kind in {0, 1, 2}`），而为 `kind = 3` 单独设立工作区级活跃与累计配额，防止云机频繁重建挤占普通设备或暂存名额。

### 1.5 上线前的产品规则

在 capability 3 上线之前，**E2EE 工作区不接入平台托管云机**（用 `kind = 1` 接入等价于把 `K_e` 交给平台）。明文工作区不受此限制。

---

## 第 2 部分：capability 3 设计

### 2.1 账本模型（`kind = 3`，`scoped_machine`）

**要保证什么：** 工作区所有成员都能从已验证账本中独立核验云机身份及其零组织密钥属性，且云机治理完全归属工作区 Owner/Admin，不随单个成员离职而失效。

- **启用：** Owner/Admin 的活跃个人设备通过 `[9, [3]]` 单调声明，仅对声明位置之后的记录生效。
- **准入与原地换钥（`tag 4`，`kind = 3`）：**
  - 布局：`[4, 3, keyBundle, possessionDigest(32), machineId(bstr 1..256), replaces(deviceId(32) | null)]`。
  - 签名者必须是 `owner` 或 `admin` 的活跃个人设备（`kind = 0`）；普通 `member`、`guest`、`recovery`、`machine` 与 `scoped_machine` 一律拒绝（`unauthorized`）。
  - `machineId` 在全部活跃 `kind = 1` 与 `kind = 3` 中必须唯一。`replaces != null` 时，被替换设备必须是同一 `machineId` 的活跃 `kind = 3` 设备（原子原地换钥保留 `generationId` 且不增加活跃计数）。
  - 沿用 `formats-v1` §3.1（含 `transportPublicKey` 严格 Ed25519 校验）与 §3.3 的全局分量公钥唯一性检查。
- **撤销（`tag 5`）：**
  - 任意 `owner` 或 `admin` 的活跃个人设备均可通过 `[5, targetDeviceId]` 撤销任意活跃 `kind = 3` 设备。
  - **不触发 `K_e` 必须换代：** 因 `kind = 3` 不持有 `K_e`，撤销或替换 `kind = 3` 不将 `epoch.rotationRequired` 置为 `true`（也不适用 `tag 12`；若管理员希望一次性令所有已发子密钥失效，仍可主动发起一次独立换代）。
- **排除出组织密钥收件集合：** `kind = 3` 永久排除在所有换代暂存（`tag 7 / 8 / 11 / 12`）与纪元密钥补发队列之外。
- **持有证据：** 新增域 `lody-e2ee/possess-scoped/v1\0`（或 `possess/v4`），正文为 `[genesis, 3, keyBundle, machineId, custodyTag]`（其中 `custodyTag = "cloud-hosted-file"`），由加入云机双签（`deviceSignature` + `controlSignature`）。将 `custodyTag` 绑定进签名证据，确保批准界面的“云端托管 + `file` 保管”提示受密码学保护，而非依赖服务端文案。
- **检查点（`tag 13`）：** 建议**禁止** `kind = 3` 签名 `tag 13`，令云机对账本彻底零写权（列入文末待决项）。
- **摘要与快照演进：** 在 capability 3 生效后的位置，检查点使用 `stateDigestVersion = 2`（纳入不含 `membershipId` 的 `kind = 3` 叶子或 `scopedMachinesTable`），检查点快照升级为 `SnapshotV8`；`[9, [3]]` 之前的位置继续保持 `stateDigestVersion = 1` 与 `SnapshotV7`。

### 2.2 执行与写权

**要保证什么：** 云机被攻破后无法反向控制任何其他设备、无法被 Guest 唤醒或触发、无法在过期账本状态下执行，且无法向未授权流写入伪造内容。

- **单向控制硬约束（`authorizeMachineExecution`）：**
  - **永不可作发起方：** 硬拒绝 `kind = 3` 作为任何 `ExecutionIntent`（`kind = 1, 2, 3`）、Machine RPC 请求（用途 `8`）或跨机定时任务的发起方。
  - **允许的控制方：** 工作区内活跃 `owner`、`admin`、`member` 的活跃 `personal`（`kind = 0`）或本地 `machine`（`kind = 1`）设备；硬拒绝 `guest`、`recovery`（`kind = 2`）与其他 `kind = 3`。
  - **工作区级共享策略：** 因 `kind = 3` 无单一 `ownerMembershipId`，其项目/会话级共享策略由任意 `owner`/`admin` 的活跃个人设备签发，绑定 `(workspaceId, genesis, machineId, generationId)`。
  - **Guest 不可唤醒或触发：** 托管端唤醒入口与 `authorizeMachineExecution` 双重拒绝 `guest`。
- **严格 15 分钟新鲜度：** 取消[后端故障期间执行新鲜度](../../../../specs/e2ee/execution-freshness-outage.zh.md)中的 4h/24h 离线宽限，云机统一要求已验证账本新鲜度不超过 15 分钟，离线或超时即拒。
- **`kind = 3` 签名帧写入白名单：** 网关与客户端读端均校验 `kind = 3` 签名的内容帧 v1，只允许写入三类目标：
  1. 自身 `MachineFlock`：资源 `{workspaceId}:mf:{machineId}`，用途 `3`（`flock-update`）或 `4`（`flock-snapshot`）。
  2. 自身 RPC 响应：资源 `rpc:<unpadded-base64url(machineIdUtf8)>`，仅用途 `9`（`rpc-response`，禁止 `8`）。
  3. 已获 `read-write` 授权的会话：资源 `{workspaceId}:s:{sessionId}` 或 `{workspaceId}:sh:{sessionId}`，用途 `1`（`doc-update`）、`2`（`doc-snapshot`）或 `10`（`roost-update`），且必须匹配有效 `read-write` 授权与当前 `docEpoch`。
  其余所有 `kind = 3` 签名帧（含 `{workspaceId}:meta`、`WorkspaceFlock`、其他机器通道或 `read-only` 会话）一律拒绝。

### 2.3 按对话显式授钥协议

**要保证什么：** 云机仅能解密用户显式批准的会话及自身通道；`read-only` 授权不能越权写入；工作区换代自然令未续期会话断权；`docEpoch` 支持即时单对话撤权。

- **授钥对象（`ScopedKeyGrantV1`）：**
  - **授权正文**（规范 CBOR）：
    ```text
    ScopedKeyGrantBodyV1 = [
      1,                // grantVersion = 1
      genesis,          // bstr(32)
      grantId,          // bstr(16)
      grantorDeviceId,  // bstr(32)
      granteeDeviceId,  // bstr(32)（须为活跃 kind = 3）
      granteeMachineId, // bstr(1..256)，严格 UTF-8
      orgEpoch,         // uint (u32)
      docEpoch,         // uint (u16)
      access,           // uint（1 = read-only，2 = read-write）
      expiresAt,        // uint（Unix UTC 毫秒）
      ledgerPosition,   // uint (u64)
      ledgerHead,       // bstr(32)
      entries,          // array(1..N) of [resource(tstr), purposeScope(uint)]
    ]
    ```
    其中 `purposeScope` 区分文档密钥（`docKey`）与非文档通道密钥（`rpc-request` / `rpc-response`），`entries` 按 `(resource, purposeScope)` 严格升序。
  - **密封载荷：** 使用 `XWingSealedBox`（`formats-v1` §19.1）向 `granteeDeviceId` 已验证的 `encryptionPublicKey` 密封（`info = "lody-e2ee/scoped-key-grant/v1\0"`，`aad = encodeCbor(ScopedKeyGrantBodyV1)`），明文为与 `entries` 按序对应的 32 字节派生子密钥拼接。
  - **授权方签名：** 授权设备以 ECDSA-P384（`96 B`，low-S）对 `"lody-e2ee/scoped-key-grant/v1\0" || encodeCbor(ScopedKeyGrantBodyV1) || sealedBox` 签名。
  - **已有对话的历史代次：** 用户授权跨越多个 `orgEpoch` 的已有对话时，可选择仅授当前 `orgEpoch`，或为所选历史 `orgEpoch` 各签发一条 `ScopedKeyGrantV1`。
- **换代后谁来续期（`K_e -> K_{e+1}`）：**
  - **云机自身通道（`MachineFlock`、`rpc-request`、`rpc-response`）：** 在线 Owner/Admin（或有权成员）设备在看到 `K_{e+1}` 后（或下次唤醒/派发 RPC 时）续期这三把 `e+1` 子密钥。
  - **对话密钥：** 不批量自动续期；未续期的老对话在 `e+1` 自然断权，仅在授权用户继续于该云机上交互或显式重新授权时按需续期。
- **读端如何验证 `read-write` 授权（`ScopedWriteGrantNotice`）：**
  - 签发 `read-write` 会话授权时，授权方同时把不含 X-Wing 密文的签名授权声明（`[ScopedKeyGrantBodyV1, grantorSignature]`，签在 `ScopedKeyGrantBodyV1` 上使读端无需密文即可验签）写入该会话文档内（例如会话 CRDT 中的 `scopedGrants` 映射）。
  - 读端在接收 `kind = 3` 写入该会话的内容帧前，必须核验：
    1. 存在匹配的 `ScopedWriteGrantNotice`，`access == 2`（`read-write`），且 `genesis`、`granteeDeviceId`、`resource`、`orgEpoch`、`docEpoch` 全部一致；
    2. `grantorDeviceId` 在对应账本状态下是有效的非 Guest、非 `kind = 3`、非恢复设备；
    3. `frame.docEpoch` 等于会话当前 `docEpoch`（未被撤权）。
- **只读授权的写入如何被拒绝：**
  - `read-only`（`access == 1`）不会发布 `read-write` 授权声明，托管端也只为该会话签发只读 Streams 令牌。即便云机被攻破或网关恶意注入 `kind = 3` 签名帧，客户端读端也会因缺少有效 `read-write` 声明而硬拒绝。
- **`docEpoch` 撤权登记：**
  - 需撤销单个对话的云机授权而不触发全工作区换代时，有权成员在会话文档内（及轻量的签名撤权指针中）发布一条 P-384 签名的 `SessionDocEpochRecord`（`[genesis, sessionId, orgEpoch, newDocEpoch, ledgerPosition, ledgerHead]`）。
  - 普通客户端随后改用 `newDocEpoch` 派生的新 `docKey` 加密后续帧，并拒绝 `kind = 3` 在撤权切点之后以 `frame.docEpoch < newDocEpoch` 写入的任何帧；切点之前的历史帧仍可由普通客户端正常解密阅读。

### 2.4 托管端与应用契约

**要保证什么：** 最小化元数据暴露面，云机运行期间不接触任何工作区级全局目录。

- **Loro Streams 令牌最小化范围：** 签发给 `kind = 3` 设备的令牌严格限定为：
  - 自身 `{workspaceId}:mf:{machineId}`（读写）；
  - 自身 `rpc:<base64url(machineId)>`（读请求、写响应）；
  - 已显式授权的 `{workspaceId}:s:{sessionId}` 与 `{workspaceId}:sh:{sessionId}`（按授权给只读或读写）。
- **硬排除：** 绝不签发 `{workspaceId}:meta`（`doc-metadata`）、`WorkspaceFlock`、`{workspaceId}:shortcut-index` 或任何未授权会话的令牌与密钥。
- **任务入口：** 云机只通过自身的 `MachineFlock` 与 `rpc:<machineId>` 通道接收任务，不订阅也不拉取全局会话列表。
- **Role / MCP 按轮次注入：** 因云机无法读取 `WorkspaceFlock` 与全局 Role / MCP 目录，由发起方客户端在本地解析当前 Role 提示词与 MCP 配置，按轮次装入加密执行载荷（敏感凭据经 `rpc-secret` v2）注入云机。

---

## 需要 owner 决定的问题

1. **工作区级归属的账本/快照编码：** 选方案 B（`stateDigestVersion = 2` + `SnapshotV8` 下不含 `membershipId` 的 `kind = 3` 叶子，推荐），还是方案 A（在 `DeviceLeafBase` 中使用全零 `0x00 * 16` 哨兵）？
2. **工作区级 `kind = 3` 配额数值：** 建议起步值为单工作区最多 `64` 台活跃、`512` 次累计（独立于 4,096 持钥活跃设备上限）。
3. **检查点（`tag 13`）是否允许 `kind = 3` 签名：** 建议禁止（使云机对账本彻底零写权），或沿用 v1“任意活跃设备可签”规则？
4. **谁可以签发会话授钥（`ScopedKeyGrantV1`）及签名算法：** 允许任何对该会话有权的非 Guest 成员签发（体验最佳，推荐），还是仅限 Owner/Admin？以及写入会话文档的 `ScopedWriteGrantNotice` 用 P-384 设备签名（紧凑，与执行意图一致）还是复合控制签名（长期存档抗量子）？
5. **换代后云机通道子密钥的续期时机：** 由提交 `K_{e+1}` 的管理员客户端自动为活跃 `kind = 3` 续期，还是等到下次用户交互/唤醒时按需续期？
6. **授权 `expiresAt` 对历史回放的语义：** 确认 `expiresAt` 仅在写入/网关准入及实时接收时强制校验，客户端回放归档历史时仍接受写入当时合法的历史帧（与已撤销设备的历史帧一致）。

---

## 拆分与排期

capability 3 排在本轮 0.21 迁移的第 4、5 阶段之后，不阻塞 v1 冻结与开放。

### 需修订的 Spec 与新增格式

- **需修订的 Spec：** [白皮书](../../../../specs/e2ee/whitepaper.zh.md)（0.22+）、[基础边界](../../../../specs/e2ee-foundations.zh.md)、[机器共享](../../../../specs/e2ee/machine-sharing.zh.md)、[后端故障期间执行新鲜度](../../../../specs/e2ee/execution-freshness-outage.zh.md)、[控制面可用性](../../../../specs/e2ee/control-plane-availability.zh.md)、[权限账本](../../../../specs/e2ee/permission-ledger.zh.md)。
- **需新增的字节格式规范（或 `formats-v1` 的 capability 3 配套规范）：** `kind = 3` 准入/撤销与持有证据（`possess-scoped/v1`）、`stateDigestVersion = 2` 与 `SnapshotV8`、`ScopedKeyGrantV1` 与 `ScopedWriteGrantNotice`、`SessionDocEpochRecord`，以及工作区级机器共享策略帧。

### 实施阶段与依赖

| capability 3 阶段 | 范围 | 依赖本轮 0.21 阶段 |
| --- | --- | --- |
| **C3-1：Spec 与测试向量** | 拍板上述 6 项待决问题；编写字节格式 Spec 与独立 Python 测试向量（`kind = 3` 账本、`SnapshotV8`、`ScopedKeyGrantV1`、`docEpoch > 0`）。 | 0.21 第 1 阶段（已完成）与第 3 阶段 |
| **C3-2：账本与快照** | 实现 `[9, [3]]`、`kind = 3` 准入/原地换钥/撤销、零 `K_e` 收件集合排除、`possess-scoped/v1`、`stateDigestVersion = 2`、`SnapshotV8` 与独立 `kind = 3` 配额。 | 0.21 第 3 阶段与第 5 阶段 |
| **C3-3：执行鉴权、写白名单与 `docEpoch`** | 在 `authorizeMachineExecution` 中落单向控制硬约束、15 分钟无宽限新鲜度、网关与读端写白名单，以及 `docEpoch > 0` 与 `SessionDocEpochRecord`。 | 0.21 第 4 阶段与 C3-2 |
| **C3-4：授钥协议与托管端隔离** | 实现 `ScopedKeyGrantV1`（复用 `XWingSealedBox`）、会话内 `ScopedWriteGrantNotice`、换代通道续期、Loro Streams 令牌范围收紧及 Role/MCP 按轮次注入。 | 0.21 第 4 阶段、第 6 阶段与 C3-3 |
| **C3-5：验证与上线** | 跨实现向量测试与负向测试（旧客户端报 `upgrade-required`、零 `K_e` 泄露、反向控制拒签、`read-only` 写拒绝、`docEpoch` 撤权、Guest 唤醒拒绝），通过后在 E2EE 工作区开放云机接入。 | 0.21 第 7 阶段与 C3-4 |

## 证据

- `packages/e2ee-core/src/internal/ledger/policy.ts`：`SUPPORTED_CAPABILITIES = new Set([1, 2])`、`declareCapabilities`（未知能力报 `upgrade-required`）、`admitDevice` 的 capability 2 32/128 配额、`canGovern`。
- `packages/e2ee-core/src/internal/foundation/content-format.ts`：`encodeDocumentContext`（`docEpoch` 已进入 `D`，v1 非 0 报 `unsupported-document-epoch`）、`contentKeyInfo`（文档与非文档 HKDF `info`）。
- `packages/e2ee-core/src/internal/machine-sharing.ts`：`authorizeMachineExecution`（当前允许活跃 `kind = 1` 作为发起方且依赖单一 `ownerMembershipId`）。
- `packages/e2ee-core/src/host/staging.ts`：`EpochStagedGroupDto` 的 4,096 信封上限与组织密钥收件集合直接挂钩。
- [Loro Streams UserSpace](../../../docs/loro-streams-user-space.md)：`{workspaceId}:meta`、`{workspaceId}:s:{sessionId}`、`{workspaceId}:sh:{sessionId}` 流划分。
- [白皮书 0.21](../../../../specs/e2ee/whitepaper.zh.md)、[formats-v1](../../../../specs/e2ee/formats-v1.zh.md) 与 [0.21 提案](2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md)。
- 验证状态：仅提案；capability 3 的格式、测试向量与运行时路径均尚未实现与验证。
