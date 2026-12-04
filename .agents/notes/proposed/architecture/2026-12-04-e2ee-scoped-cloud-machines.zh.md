# E2EE 低权限托管云端机器（链下委托模型）

Status: proposed
Translation: current

[English](2026-12-04-e2ee-scoped-cloud-machines.md)

## 摘要

平台托管的云端机器运行在服务端管理的计算环境中，容器内没有 OS 钥匙串。若在 E2EE 工作区直接沿用现行普通机器（`kind = 1`），会把工作区组织密钥 `K_e` 与全部历史交给平台，使被攻破的云机能够反向签发执行意图控制用户本地设备，并把团队云机的生命周期与配额错误地绑定在单个成员身上。结合 owner 于 2026-12-04 给出的 12 项回复——尤其是“倾向于让云机不进入主账本”的方向——本提案在 10 个维度上对比三种放置架构：**（i）作为 `kind = 3` 进入主账本**、**（ii）独立云机账本**、以及**（iii）完全不进账本（Admin 在 `WorkspaceFlock` 签名登记 + 绑定每次换代记录的每纪元合格云机清单 + 会话写者个人设备签发复合签名委托授权）**，并**有条件推荐（iii）（推荐强度：中）**——前提是补齐并强制执行每纪元清单硬规则（每次换代跨 `tag 7/8/11/12` 只持久化并签发一份绑定已提交换代记录哈希的清单、显式承诺并跨纪元继承合格身份与已硬撤销的 `cloudDeviceId` 集合、按推荐的选项 A 清单只在换代时变更、所有发钥入口含首次通道密钥投递均必查清单）；若 owner 要求“相同的主账本安全码必须保证相同的云机清单”，则应选择 **（i）**。采用（iii）后，**`formats-v1` 主账本零改动、不需要 `capability 3`、不需要 `SnapshotV8` 或 `stateDigestVersion = 2`**，且在结构上天然保证云机绝不接收 `K_e`、绝不能签检查点（`tag 13`）；同时实现最小权限按对话 X-Wing 授钥、硬单向跨机控制、按 `cloudDeviceId` 独立命名的通道密钥、严格 15 分钟新鲜度与设备绑定的工作区级凭证（选项 A 的代价是每次新增或原地换钥云机都需要换一次代）。第 1 部分说明冻结前核查的哪些结论仍然成立（v1 零字节改动；#3806/#3813 规则仍保护后续能力，#3802 实现待验收）。所有云机格式与运行时均未实现，上线前 E2EE 工作区不得接入平台托管云机。

## 背景

Lody 正在引入平台托管的云端机器，运行在平台托管的基础设施上，整盘持久化在云端，容器内没有硬件背书的 OS 钥匙串。若在加密工作区直接沿用[白皮书 0.21](../../../../specs/e2ee/whitepaper.zh.md)与 [formats-v1](../../../../specs/e2ee/formats-v1.zh.md) 的普通机器模型（`kind = 1`），会破坏三项核心安全与治理前提：

1. **组织密钥 `K_e` 暴露。** 在 v1 下，主账本内所有活跃设备都会收到 `K_e` 与历史包（`historyPacket`）。一旦云机持有 `K_e`，平台基础设施在技术上就能解密整个工作区所有其他设备的对话与历史。
2. **反向控制风险。** `authorizeMachineExecution`（`packages/e2ee-core/src/internal/machine-sharing.ts`）允许非 Guest 的活跃设备（含 `kind = 1` 机器）作为发起方请求执行，同成员的机器甚至无需共享策略。
3. **归属权与配额错配。** `kind = 1` 机器绑定单一 `membershipId`：开通者离职会连带撤销团队云机；其他管理员无法接手运维或更新共享策略；云机重建还会消耗个人 `32 活跃 / 128 累计` 配额。

明文工作区不受上述 E2EE 约束限制。

## owner 已拍板的决定（2026-12-04）

1. **撤机读取截止与原地换钥：** 按推荐保留白皮书 0.21 的 15 分钟旧代宽限（撤机保证收窄为“旧机读不到用新代 `K_{e+1}` 封装的内容”）；原地换钥时轮换通道密钥、重新授予会话；怀疑云盘泄露时同时换代组织密钥 `K_e`。
2. **最小权限与历史可见范围：** 云机只能拿到明确授权给它的会话；见 §3.3 对方案 A 与 B1/B2 的精确分析与推荐。
3. **父会话文件索引（`fi:` / `fis:`）：** 授权子会话时默认不附带父会话的 `fi`/`fis`，须单独显式批准。
4. **授权登记表：** 放在 `WorkspaceFlock`，只读授权也必须登记。
5. **授权方资格与生命周期：** 有写权的非 Guest 成员均可从 `kind = 0` 个人设备授权；授权方必须是该会话的写者；授权方失去资格后，其签发的授权随之关闭。
6. **共享策略：** 归工作区所有，由 Admin 管理。
7. **自指机器输入与定时任务：** 首版禁用“云机给自己发任务”（定时任务亦关闭）；后续若要增加，先做成 `"propose"` 形式：云机提出，用户 `kind = 0` 设备批准后才执行。
8. **账本放置与配额（第 8、11 项）：** owner 要求评估云机走独立账本或完全不进账本，见第 2 部分对比。
9. **`machineId` 唯一性：** 进主账本时采用双向查重；在不进账本的架构下于第 2 部分重新评估（独立通道命名空间更合适）。
10. **写入历史一致性：** 待定，随账本方案一起在第 2 部分与待决项中重新评估。
11. **检查点（`tag 13`）：** 云机不能签检查点。

---

## 第 1 部分：冻结前检查（仍然成立的结论）

对照 `specs/e2ee/whitepaper.zh.md`（0.21）、`specs/e2ee/formats-v1.zh.md` 与 `packages/e2ee-core`，**本需求完全不阻塞 v1 格式冻结**：

- **主账本与 v1 零字节改动。** 在推荐的链下架构 **（iii）** 下，主账本（`formats-v1` §§1–8）**完全不动**——不需要 `capability 3`、不需要 `kind = 3`、不需要 `SnapshotV8`，也不需要 `stateDigestVersion = 2`。
- **复用已冻结的 v1 原语。** `KeyBundle`（§3.1）、ML-DSA-65 + ECDSA-P384 复合签名（§2.3）、ECDSA-P384 设备签名（§2.4）、`XWingSealedBox`（§19.1）、支持可选 `additionalData` 的内容帧 v1（§11.2）以及 `tag 7` 组织换代均已在 v1 冻结范围内。
- **v1 客户端绝不可能向链下云机泄露 `K_e`。** `K_e` 暂存与补发（`formats-v1` §4.5、§4.6）严格只发给已验证主账本中的活跃设备；链下云机永不在主账本中，任何 v1 客户端都不可能给它发 `K_e`。
- **#3806 与 #3813 的冻结前规则依然有价值。** 即使云机不需要 `capability 3`，合入 `formats-v1` 的持久化停止与高版本 `upgrade-required` 规则仍保护所有后续账本能力；#3802（3a-R）中的运行时实现仍列为冻结前待验收项。
- **上线前产品规则：** 在低权限云机实现并审计通过前，**E2EE 工作区不得接入平台托管云机**（用 `kind = 1` 接入等价于把 `K_e` 交给平台）。明文工作区不受限制。

---

## 第 2 部分：架构对比——云机放在哪里

按全部 10 个维度对比三种架构：

- **（i）现方案（主账本 `kind = 3`）：** 云机作为 `kind = 3` 进入主权限账本，需引入 `capability 3`、`stateDigestVersion = 2` 与 `SnapshotV8`。
- **（ii）独立云机账本：** 每个工作区另设一本只记录云机的哈希链账本，由 Owner/Admin 的 `kind = 0` 个人设备准入与撤销，引用主账本 `genesis`。
- **（iii）完全不进账本（推荐）：** 云机不进入任何账本。其身份由 Admin 用复合签名签署的登记声明（`CloudMachineRegistrationV1`）绑定并存于 `WorkspaceFlock`；访问权完全来自会话写者个人设备签发的复合签名委托授权（`ScopedWriteGrantNoticeV1` / `ScopedKeyGrantV1`）；撤销依靠 Admin/授权方在 `WorkspaceFlock` 签发撤销声明 + 后端撤凭证/令牌 + 主账本普通 `tag 7` 换代。

| 对比维度 | （i）主账本 `kind = 3` | （ii）独立云机账本 | （iii）完全不进账本（推荐） |
| --- | --- | --- | --- |
| **可审计性** | 最强：所有成员的主账本重放与 `stateDigest`/安全码自动覆盖全部云机（相同安全码保证相同云机清单）；按会话授权仍在 `WorkspaceFlock`。 | 同步该账本的成员可审计，但若主账本不锚定其头哈希，恶意托管端可隐藏或分叉这本账本；授权仍在 `WorkspaceFlock`。 | 同步 `WorkspaceFlock` 的成员可验签 Admin 登记与全部授权（含只读），**但**恶意托管端可把登记只给发钥成员看、对审计成员隐藏——“先登记再发钥”只保证操作顺序，不保证全员可见，因此**相同的主账本安全码不保证相同的云机清单**。 |
| **撤销时效与强度** | 主账本单步原子 `tag 12`（撤机 + `K_{e+1}` 换代），单一账本 15 分钟新鲜度。 | 跨两本账本非原子（云机账本撤销 + 主账本 `tag 7` 换代），各端需同步两本账本的 15 分钟新鲜度。 | 复合签名撤销 + 主账本标准换代（`tag 7/8/11/12`），配套一份绑定已提交换代记录哈希并显式承诺、跨纪元继承 `revokedCloudDeviceIds` 的**每纪元清单（`EpochCloudRosterV1`）**（所有验证方拒绝重新加入已撤销 ID）；缺清单/扣留清单会令云机发钥闭门停止，不影响工作区正常运行。 |
| **配额（第 8 项）** | 主账本重放密码学强执行（独立于 4,096 持钥上限）。 | 云机账本重放密码学强执行（独立于主账本 4,096 上限）。 | 由**托管后端**执行工作区配额 + `WorkspaceFlock` 供 Admin 审计。云机本就由平台开通，无 Admin 复合签名的 VM 毫无权限；对主账本 4,096 上限零影响。 |
| **`machineId` 唯一性（第 9 项）** | 主账本重放双向跨种类查重（保留启用前 v1 历史）。 | 主账本看不见云机 ID，必须为云机启用独立通道命名空间（`cmf:`/`crpc:`）。 | 主账本看不见云机 ID；**按 `cloudDeviceId` 独立命名云机通道**（`flock:{w}:cmf:{cloudDeviceIdHex}`、`crpc:{cloudDeviceIdHex}`）从结构上杜绝与 `kind = 1` 碰撞，且彻底消除原地换钥的 `u16` `channelDocEpoch` 回绕上限！ |
| **通道续期（第 11 项）** | 换代 Admin 从主账本读活跃 `kind = 3` 并向密封信箱发 `e+1` 通道授权；`channelDocEpoch` 取自账本 `replacementCount`。 | 换代 Admin 读云机账本并向信箱发 `e+1` 授权；`channelDocEpoch` 取自云机账本 `replacementCount`。 | 换代 Admin 发布绑定换代记录的 `EpochCloudRosterV1` 并向密封信箱发 `e+1` 通道授权；在选项 A 下，登记或原地换钥后的首次通道密钥投递同样等待换代清单可验证后再进行（新 `cloudDeviceId` 自动在 `docEpoch = 0` 切换全新通道密钥）。 |
| **写入历史（第 10 项：a / b / c）** | (a) 历史授权重放、(b) 独立子文档、(c) 按授权异步关闭均可落地。 | 同 (i)，(a)/(b)/(c) 均可落地；云机 `signingPublicKey` 从云机账本解析。 | 同 (i)，(a)/(b)/(c) 均可落地；云机 `signingPublicKey` 从 Admin 复合签名登记声明 + 授权方 `ScopedWriteGrantNoticeV1` 解析（根植于主账本 `kind = 0` 签名者）。 |
| **治理** | 主账本校验 Owner/Admin `kind = 0` 准入/撤销；Admin 管理共享策略。 | 云机账本校验 Owner/Admin `kind = 0`（引用主账本角色）；Admin 管理共享策略。 | Owner/Admin `kind = 0` 在 `WorkspaceFlock` / `MachineFlock` 复合签名登记/撤销与管理共享策略，角色对照主账本核验。 |
| **对 v1 冻结与主账本的影响** | 需 `capability 3`、`stateDigestVersion = 2`、`SnapshotV8`、新 `tag 4/5/12` 规则；会迫使 v1 客户端遇 `[9, [3]]` 停机。 | **主账本零改动**（无需 `capability 3`），但需新建并维护第二套完整账本、检查点与快照体系。 | **主账本零改动**（无需 `capability 3`、无需 `SnapshotV8`、无需 `stateDigestVersion = 2`、无需第二本账本）。未升级的 v1 客户端遇未知 `signerDeviceId` 自动闭门拒绝（fail-closed）。 |
| **托管端信任假设** | 盘点与撤销排序对托管端信任最低（主账本 CAS）。 | 未锚定主账本时托管端可隐藏整本云机账本；负责云机账本 CAS。 | 托管端执行配额、投递 `WorkspaceFlock` 登记/撤销并落实代次内撤令牌。托管端**仍无法**伪造 Admin/授权方复合签名、无法拿到 `K_e` 或未授权密钥、无法让任何设备接受云机的跨机意图。 |
| **实现量** | 高（改核心账本、Merkle v2、`SnapshotV8`、向量，再加授钥/信箱/应用层）。 | 最高（复制整套账本引擎 + 双账本同步与新鲜度，再加授钥/信箱/应用层）。 | **最低，但与（i）的差距已缩小**（复用冻结后的 v1 原语、`WorkspaceFlock` 与 `tag 7`，但为接近（i）的保证新增了一整套清单机制：每换代唯一持久化清单、`revokedCloudDeviceIds` 继承、断档重开通与原地换钥原子性）。 |

### 复杂度估算（按本轮 0.21 阶段规模类比）

| 架构方案 | 新增或修改的格式与 Spec | `e2ee-core`、客户端与托管端改动 | 大致工作量（0.21 规模类比） | 对进行中 0.21 第 3–5 阶段的返工 |
| --- | --- | --- | --- | --- |
| **（i）主账本 `kind = 3`** | 新增 `capability 3` 规范：`kind = 3` 的 `tag 4/5/12`、`stateDigestVersion = 2`、`SnapshotV8`、`RetainedStateV8`、`possess-scoped/v1`、授钥/信箱/策略格式；修订白皮书、`formats-v1`、`e2ee-foundations`、`machine-sharing`、`control-plane-availability`、`permission-ledger`。 | Core：账本重放、Merkle v2、`SnapshotV8` 编解码、`authorizeMachineExecution`、`contentPermissions`、授钥密码学。客户端：V8 加入/恢复、`WorkspaceFlock` 登记表、信箱、`grantId` 绑定帧、Role/MCP 注入。托管端：V8 检查点构建、冷归档 V8、`possess-scoped/v1` 校验、信箱、限权令牌、VM 工作区凭证。 | **约 1.5–2 倍（第 3 + 第 4 阶段）**（约 6–8 周工程量 + 账本/V8 外部审计）。 | 冻结前**无立即返工**，但第 3 阶段（账本/Merkle）与第 5 阶段（检查点/V7 快照）代码后续须扩展到 v2/V8。 |
| **（ii）独立云机账本** | 新增独立云机账本 Spec（记录格式、检查点、快照、分叉规则、主账本角色交叉引用）+ 授钥/信箱/策略格式；修订白皮书、`e2ee-foundations`、`machine-sharing`。主账本 `formats-v1` 不动。 | Core：**第二套账本验证/重放/快照引擎** + 跨账本角色校验 + 云机 `authorizeMachineExecution` + 授钥密码学。客户端：双账本同步、双 15 分钟新鲜度、双分叉处理、`WorkspaceFlock` 登记表、信箱、`grantId` 帧。托管端：第二套账本 CAS/检查点/冷归档、信箱、限权令牌、VM 工作区凭证。 | **约 2–2.5 倍（第 3 + 第 5 阶段）**（最高——在授钥/应用栈之上再造并审计第二套账本体系）。 | 对第 3–5 阶段**零返工**。 |
| **（iii）完全不进账本 + `EpochCloudRosterV1`** | 新增链下云机 Spec（`possess-cloud/v1`、`CloudMachineRegistrationV1`、`CloudMachineRevocationV1`、`EpochCloudRosterV1`、授钥/信箱/策略格式）；修订白皮书、`e2ee-foundations`、`machine-sharing`、`outage`。主账本 `formats-v1` 不动。 | Core：登记/撤销/授钥校验器、`EpochCloudRosterV1` 链/撤销集合继承/换钥原子性/断档重开通状态机、`authorizeCloudMachineExecution`（读取已验登记 + 主 `LedgerView`）、`ScopedFrameAdditionalData` 编解码。客户端：`WorkspaceFlock` 登记与授钥表、换代唯一清单持久化、信箱、`grantId` 帧、`cmf:`/`crpc:` 通道、Role/MCP 注入。托管端：信箱、后端工作区配额、设备绑定 VM 工作区凭证、限权 Loro Streams 与按请求 RPC 令牌。 | **约 1.1–1.3 倍第 4 阶段**（仍最低——因避开 `capability 3`、Merkle v2、`SnapshotV8` 与 `R` 改动；但因补齐每纪元清单机制，与 **（i）** 的工作量差距已从约少一半缩小至约少 35%–55%）。 | 对第 3–5 阶段**零返工**（只需保留第 4 阶段白名单与第 5 阶段可插拔锚点/分叉挂钩）。 |

### owner 可能没考虑到的问题

1. **（iii）下，读端怎么判断外部公钥现在是否仍然有效？撤销声明如果被托管端扣住会怎样？**
   - 在（iii）下没有针对 `cloudDeviceId` 的账本 CAS：`CloudMachineRevocationV1` 存在 `WorkspaceFlock` 里。如果 Admin 仅在代次内撤销云机而**不换代 `K_e`**，恶意托管端可以扣住这条 `WorkspaceFlock` 更新，读端或发钥方仍会以为该云机有效。
   - *缓解（每纪元清单，§3.1）：* 硬撤销配合一次主账本组织密钥换代（`tag 7/8/11/12`），换代方用复合签名签发唯一一份绑定已提交换代记录哈希的 `EpochCloudRosterV1`，显式承诺并单调跨纪元继承 `revokedCloudDeviceIds` 集合（任何验证方均拒绝重新加入已撤销的 `cloudDeviceId`）。所有发钥入口——包括首次通道密钥投递——都必须核验该清单，找不到清单或清单连续性无法证明（含旧客户端换代）即判定断档并停止向云机发钥（工作区本身不受影响）；断档恢复必须为所有云机以全新 `KeyBundle` 和新 `cloudDeviceId` 重新开通（因此藏清单最多只能造成拒绝服务，绝不会让已撤销 ID 复活）。同时实时写验收要求 `frame.orgEpoch == currentOrgEpoch`，因此扣留清单或 `WorkspaceFlock` 绝不可能诱骗诚实成员向已撤销云机签发 `e+1` 密钥。不伴随换代的代次内软撤销仍依赖托管端。
2. **成员被移除（或降级、设备被撤销）时，他签发的委托授权怎么处理？**
   - 在（i）/（ii）/（iii）三种架构下，读端都对照**主账本**核验授权方当前的成员资格、角色与 `kind = 0` 设备状态。一旦成员被移除（`tag 8`/`tag 10`）、降级为 Guest（`tag 3`）或其个人设备被撤销（`tag 5`/`tag 12`），所有读端核验到主账本后自动关闭其签发授权的实时写验收，无需在 `WorkspaceFlock` 另发撤销记录。若同时要令云机手里的该会话 `docKey` 失效，工作区执行一次 `K_e` 换代（`tag 8` / `tag 7`）。
3. **（ii）下，两本账本之间怎么排序、怎么检查一致性、分叉了怎么处理？**
   - 两本独立 CAS 日志之间没有全局全序：主账本上的 Admin 降级与云机账本上的准入存在并发竞态，必须让每条云机记录引用 `(mainPosition, mainHead)` 并由验证器交叉核验两条链。
   - 更关键的是，若主账本不锚定云机账本头哈希，恶意托管端可以对不同成员隐藏整本云机账本或提供**分叉的云机账本**，而不触发主账本 `stateDigest` 或安全码告警。解决这一问题要么把云机账本头锚进主账本（重新改主账本），要么在两本账本上维护双安全码与双分叉声明机制。
4. **离线读端验证历史云机帧需要哪些数据？**
   - **（i）下：** 主账本（`deviceHistory`）+ 会话文档里的 `ScopedWriteGrantNoticeV1`。
   - **（ii）下：** 主账本 + 云机账本（或其检查点快照）+ `ScopedWriteGrantNoticeV1`。
   - **（iii）下：** 主账本（验 Admin 与授权方 `kind = 0` 公钥）+ `CloudMachineRegistrationV1` + `ScopedWriteGrantNoticeV1`。只要把 Admin 签名的 `CloudMachineRegistrationV1` 一并附在会话文档的 `ScopedWriteGrantNoticeV1` 旁，离线读端打开会话时**只需主账本 + 该会话文档**即可完成全部历史验签，连 `WorkspaceFlock` 都不必为单个会话重放额外拉取。
5. **现有的执行意图与 RPC 鉴权（目前按主账本设备判断）要怎么改？**
   - 现有 `authorizeMachineExecution`（`packages/e2ee-core/src/internal/machine-sharing.ts`）与 `contentPermissions`（`replay.ts`）都在主账本 `state.devices` 中查 `target.device`（`machine.kind === 'machine'`）。
   - **（i）下：** 在 `authorizeMachineExecution` / `contentPermissions` 内加 `kind === 'scoped_machine'` 分支。
   - **（ii）/（iii）下：** `cloudDeviceId` 不在主账本 `state.devices` 里，需新增并行的 `authorizeCloudMachineExecution`，同时接收主账本 `LedgerView` 与已验证的 `CloudMachineRegistrationV1`（（iii））或云机账本视图（（ii））——调用方（`kind = 0/1`、非 Guest）仍按主账本鉴权，目标云机（`cloudDeviceId`、`generationId`、未撤销）按登记声明/云机账本鉴权。云机侧验签调用方依然只看主账本。
6. **审计能做到什么程度？**
   - **（i）** 提供主账本 CAS 排序且绑定安全码的云机清单审计（相同安全码保证相同云机清单；`WorkspaceFlock` 中的按会话授权仍受常规 CRDT 扣留边界约束）。
   - **（ii）** 仅在客户端确认云机账本未被隐藏/分叉时提供哈希链清单审计（授权仍在 `WorkspaceFlock`）。
   - **（iii）** 所有同步 `WorkspaceFlock` 的成员都能验签 Admin 登记/撤销和全部授权（含只读），**但有一项重要边界**：恶意托管端可以把某台云机的登记记录只给发钥成员看（使其合法发出会话密钥），同时对审计成员隐藏。“先登记再发钥”只保证操作顺序，**不保证**所有成员都看到了登记，因此**相同的主账本安全码可能对应不同的云机清单**——这是（iii）相对（i）放弃的核心保证。
7. **恢复设备 `R` 如何处理云机？**
   - **（i）下：** `R` 从创世重放主账本时必须理解 `kind = 3` 与 `SnapshotV8`（并在 `K_e` 收件集合中排除 `kind = 3`）。
   - **（ii）/（iii）下：** `R` **完全不受影响**——`R` 只从创世重放冻结的 v1 主账本并恢复 `K_e`，根本不需要感知云机。
8. **换代时云机的通道续期如何工作？**
   - **（i）下：** 换代 Admin 从主账本读活跃 `kind = 3` 并向密封信箱发 `e+1` 通道授权。
   - **（ii）下：** 换代 Admin 须先同步云机账本再发 `e+1` 通道授权。
   - **（iii）下：** 换代 Owner/Admin 从上一份已验证的 `EpochCloudRosterV1` 派生新纪元清单（同时继承合格集合与 `revokedCloudDeviceIds`，绝不从原始 `WorkspaceFlock` 登记重新生成），将其绑定到已提交换代记录的哈希后发布，并向不依赖 `K_e` 的密封信箱发 `e+1` 通道授权（`flock:{w}:cmf:{d}`、`crpc:{d}`）。其他核验了新 `EpochCloudRosterV1` 的在线 Admin/成员设备也可按 `grantId` 幂等补发 `e+1` 通道授权。

### 结论：推荐方案、推荐强度与优缺点

- **推荐方案：** **有条件推荐（iii）完全不进账本**，前提是补齐并强制执行每纪元合格云机清单（`EpochCloudRosterV1`，推荐选项 A：清单只在换代时变更 + 显式承诺 `revokedCloudDeviceIds`）及其硬规则（§3.1）。
- **推荐强度：** **中**（相对 **（ii）** 为强推荐；相对 **（i）** 为有条件推荐：补齐清单规则后，托管端扣留清单只会令云机发钥闭门停止，同时保持主账本冻结且 `R` 零受影响——**但如果 owner 要求相同的主账本安全码必须保证相同的云机清单，则应选择（i）**）。
- **各方案优缺点总结：**
  - **（i）主账本 `kind = 3`：** *优点：* 清单审计最强（相同安全码保证相同云机清单）、单步原子 `tag 12` 撤机换代、账本密码学配额。*缺点：* 需引入 `capability 3` / `stateDigestVersion = 2` / `SnapshotV8`，牵动 `R` 与核心账本，迫使 v1 客户端遇 `[9, [3]]` 停机，工程量约 2 倍。
  - **（ii）独立云机账本：** *优点：* 主账本冻结不动、不影响 `R`。*缺点：* 实现与审计成本最高（第二套账本/检查点/快照），双账本撤销非原子，不锚进主账本仍可能被整本隐藏或分叉。
  - **（iii）完全不进账本 + `EpochCloudRosterV1`（选项 A）：** *优点：* 主账本零改动（无需 `capability 3` / `SnapshotV8`）、不影响 `R`、结构上天然零 `K_e` 且零 `tag 13` 权限、按 `cloudDeviceId` 独立命名通道彻底消除 `machineId` 碰撞与 `u16` 换钥上限、扣留清单仅令云机发钥闭门停止（最多拒绝服务，绝不让已撤 ID 复活）而不影响工作区、主账本天然为换代排好顺序并核验签名者权限（避开账本外排序与降级歧义）、整体工程量仍最低（约 1.1–1.3 倍第 4 阶段）。*缺点：* 为接近 **（i）** 的保证，（iii）新增了一组清单机制（每换代唯一持久化清单、撤销集合继承、断档重开通与原地换钥原子性），与 **（i）** 的复杂度差距有所缩小；配额由后端执行，恶意托管端可把登记只给发钥方看而对审计方隐藏（相同安全码不保证相同云机清单）；选项 A 下每次新增或原地换钥云机都需要换一次代；任何无法证明清单连续性的断档（含旧客户端换代）都必须用全新 `KeyBundle` 与新 `cloudDeviceId` 重新开通云机；且需并行的 `authorizeCloudMachineExecution` 路径。

**关于第 9 项（`machineId` 唯一性）在（iii）下的重新评估：** 云机不进主账本后，主账本无法感知云机 ID，强行做跨账本双向查重既不必要也增加耦合。在（iii）下改用**按 `cloudDeviceId` 独立命名的云机通道命名空间**（`flock:{w}:cmf:{cloudDeviceIdHex}`、`crpc:{cloudDeviceIdHex}`）更合适：
- 从结构上彻底杜绝与 `kind = 1` 本地机（`flock:{w}:mf:{m}`、`rpc:{m_b64}`）的密钥碰撞；
- 每次原地换钥生成新 `KeyBundle` 和新 `cloudDeviceId`，在 `docEpoch = 0` 自动切换全新通道密钥，不再有 `u16`（65,535 次）替换上限。

---

## 第 3 部分：推荐架构（iii）详细设计

### 3.1 链下身份、登记、原地换钥与撤销

**要保证什么：** 所有成员可在 `WorkspaceFlock` 独立核验云机清单；云机不进入主账本（结构上天然零 `K_e` 投递、零 `tag 13` 权限）；Admin 治理不依赖单个成员去留。

- **密钥组与 `cloudDeviceId`：** 每台云机生成标准 v1 `KeyBundle`（`formats-v1` §3.1，含严格 P-384、规范 X-Wing 与严格 Ed25519 `transportPublicKey`）并按 §3.2 派生 `cloudDeviceId(32)`。`cloudDeviceId` 及五个分量公钥不得与主账本 `deviceHistory` 或其他已登记云机重复。
- **开通持有证据（`possess-cloud/v1`）：** 登记前，VM 对 `["lody-e2ee/possess-cloud/v1\0", genesis, cloudDeviceId, keyBundle, machineId, provisioningId, expiresAt]` 双签（`deviceSignature` + `controlSignature`），由批准的 Owner/Admin `kind = 0` 设备核验并由后端留存。
- **Admin 复合签名登记声明（`CloudMachineRegistrationV1`）：**
  - 写入 `WorkspaceFlock` 中只增、验签的云机登记表（`K_e` 加密，成员可读、云机不可读），并将公开元数据提交给托管后端用于签发设备绑定的工作区凭证。
  - 内容为 `[1, genesis, cloudDeviceId, keyBundle, machineId, generationId, replacesCloudDeviceId | null, registrarDeviceId, ledgerPosition, ledgerHead, possessionDigest]`，由主账本活跃 `owner` 或 `admin` 的 `kind = 0` 个人设备以**复合控制签名**（`ML-DSA-65 + ECDSA-P384`，域 `"lody-e2ee/cloud-machine-reg/v1\0"`）签发。
  - **原地换钥（`replacesCloudDeviceId != null`，同一清单内原子完成）：** Admin 用同一 `generationId` 与 `machineId` 为新 `keyBundle` / `cloudDeviceId` 签发新登记声明。在下一份 `EpochCloudRosterV1` 中，替换必须是**不可拆开的原子变更**，在同一份清单里同时完成三件事：（1）将新 `cloudDeviceId` 加入 `eligible`；（2）将旧 `replacesCloudDeviceId` 移出 `eligible`；（3）将旧 `replacesCloudDeviceId` 写入 `revokedCloudDeviceIds`。**任何验证方都必须拒绝同一个 `(machineId, generationId)` 下同时存在两个及以上合格 `cloudDeviceId` 的清单**（或未将 `replacesCloudDeviceId` 写入 `revokedCloudDeviceIds` 的清单）。因通道资源按 `cloudDeviceId` 命名，新 `cloudDeviceId` 经清单纳入后，`MachineFlock` 与 RPC 通道密钥在 `docEpoch = 0` 自动轮换。旧会话授权**不在本地迁移**，换钥后须重新授予新 `cloudDeviceId`（怀疑云盘泄露时按第 1 项决定同时做一次组织密钥换代）。
- **每纪元合格云机清单（`EpochCloudRosterV1`）——硬规则：**
  1. **每次换代只认一份清单，并显式承诺 `revokedCloudDeviceIds`：** 每当 Owner/Admin 的 `kind = 0` 设备提交任意推进纪元的记录（`tag 7`、`tag 8`、`tag 12`，以及只有 Owner 能签的 `tag 11`），由**同一台换代签名设备**用复合签名签发唯一一份 `EpochCloudRosterV1`（域 `"lody-e2ee/epoch-cloud-roster/v1\0"`，绑定 `genesis`、`orgEpoch = e+1`、已验证换代记录的 `rotationRecordHash(32)`、`prevRosterHash(32) | null`、排序后的合格 `eligible` 列表 `(cloudDeviceId, machineId, generationId)`（每个 `(machineId, generationId)` 至多一个合格 ID），以及排序后的**已硬撤销 `revokedCloudDeviceIds` 集合**，满足 `eligible ∩ revokedCloudDeviceIds == ∅`）。换代设备在本地持久化这份唯一清单，重试时只重发原件（绝不对同一 `rotationRecordHash` 签第二份冲突清单）。硬撤销时，撤销方 Admin 必须确认已提交的那条换代记录对应的清单确实把被撤销的 `cloudDeviceId` 移出 `eligible` 并纳入 `revokedCloudDeviceIds`。
  2. **所有发钥入口都必须查清单：** 首次授权、只读授权、续期、唤醒、补发**以及首次通道密钥投递**都必须核验 `granteeDeviceId` 在当前 `orgEpoch` 已验证的 `EpochCloudRosterV1`（若采用选项 B，含有效的纪元内追加记录）中且不在 `revokedCloudDeviceIds` 内。找不到当前纪元清单时，客户端立即停止向云机发钥（闭门拒绝），工作区其他功能不受影响。
  3. **撤机集合跨纪元单调继承（A、B 均须满足）：** 下一次换代的 Owner/Admin 必须从**上一份已验证的 `EpochCloudRosterV1`** 同时继承合格集合与 `revokedCloudDeviceIds`（满足 `prevRevoked ⊆ revoked`），绝不从 `WorkspaceFlock` 里历史登记记录重新生成（否则恶意托管端隐藏撤销记录就会在 `e+2` 让被撤云机复活）。任何验证方都必须拒绝重新加入 `revokedCloudDeviceIds` 中已有 ID 的清单（或选项 B 下的追加记录）。被撤云机要重新准入，必须换新密钥（新 `KeyBundle`）、拿新 `cloudDeviceId`，并经 Admin 新的显式登记批准。
- **首次启用、断档重开通与首次通道密钥投递时机：**
  - **连续性无法证明即断档，断档后必须全部用新密钥重新开通：** 主账本只能证明某个纪元发生过换代，证明不了当时是否签过清单；托管端藏起一份清单，在接手人看来与“这一代没有清单”完全一样。因此，**只要清单的连续性无法证明（例如任意中间纪元找不到可验证的 `EpochCloudRosterV1`），客户端一律认定为断档**并停止给云机发钥（普通工作区照常运行）。断档恢复时，新版 Owner/Admin `kind = 0` 设备提交一次新的组织密钥换代，签发从空开始的新 `EpochCloudRosterV1`（`prevRosterHash = null`、`revokedCloudDeviceIds = []`），且**所有云机都必须用全新的 `KeyBundle` 和全新 `cloudDeviceId` 重新开通；断档之前出现过的任何 `cloudDeviceId` 都不能再被批准**（验证方拒绝任何在断档前见过的旧 `cloudDeviceId`）。这样托管端藏清单最多只能逼大家重新开通（拒绝服务），绝无法让已撤销的机器复活。
  - **首次启用（同上）：** 纪元 0 没有换代记录。首次启用云机时，由新版 Owner/Admin `kind = 0` 设备做一次组织密钥换代（`tag 7/8/11/12`），签发从空开始的首份 `EpochCloudRosterV1`（`prevRosterHash = null`、`revokedCloudDeviceIds = []`），**只接受**本次新开通的 `cloudDeviceId`（绝不批准启用前的旧 ID）。
  - **可选优化（“此代无清单”声明）：** 后续可选由换代签名者签发与正式清单互斥、绑定 `rotationRecordHash` 的“此代无清单”声明，用于在升级后的客户端主动跳过清单时证明连续性、避免重开通；但**它挡不住旧版 v1 客户端换代造成的断档**（旧客户端既不签清单也不签无清单声明）。
  - **首次投递时机：** 登记或原地换钥后的首次通道密钥投递一律等到云机出现在可验证的 `EpochCloudRosterV1`（若选 B，或有效的 `EpochCloudRosterAddendumV1`）之后才进行，绝不在清单可验证之前提前投递。
- **清单变更时机（owner 待决项 2）：**
  - **（A）清单只在换代时变更（推荐）：** 清单仅由换代方 Owner/Admin `kind = 0` 设备签名并绑定 `rotationRecordHash`。主账本已经给换代记录排好了顺序并核验了签名者的权限，因此并发追加冲突与管理员降级歧义自然不存在。*代价：* 每新增一台或原地换钥一台云机都需要换一次代（`K_e -> K_{e+1}`）。
  - **（B）纪元内只增清单追加记录（备选）：** 活跃 Owner/Admin 的 `kind = 0` 设备可在当前纪元内签发只增的 `EpochCloudRosterAddendumV1`（域 `"lody-e2ee/epoch-cloud-roster-addendum/v1\0"`）；移除/撤销仍须换代，且所有验证方同样拒绝重新加入 `revokedCloudDeviceIds` 中的 ID。若选 B，至少还必须补两条规则：（1）同一纪元内的独立新增按集合合并，由下一次换代的 `EpochCloudRosterV1` 固定实际纳入集合（注意：托管端扣留追加记录只对没看到它的发钥方生效，不阻止被选择性投递的发钥方发钥）；（2）管理员被降级后，他签发的、尚未被换代 `EpochCloudRosterV1` 确认的追加记录失效，必须由现任 Admin 重新确认。
- **撤销（`CloudMachineRevocationV1` + 换代 + 清单排除）：**
  - 任意活跃 `owner` 或 `admin` 的 `kind = 0` 设备向 `WorkspaceFlock` 追加复合签名的 `CloudMachineRevocationV1`（`"lody-e2ee/cloud-machine-revoke/v1\0"`，绑定 `genesis`、`cloudDeviceId`、`machineId`、`revokerDeviceId`、`ledgerPosition`、`ledgerHead`），并通知后端吊销该 VM 的设备绑定凭证与流令牌。
  - **硬驱逐（第 1 项决定）：** Admin 在主账本提交一次组织密钥换代（`tag 7` / `8` / `11` / `12`，推进 `K_e -> K_{e+1}`），并确认绑定该已提交 `rotationRecordHash` 的 `EpochCloudRosterV1` 已将被撤销的 `cloudDeviceId` 移出 `eligible` 并写入 `revokedCloudDeviceIds`。按第 1 项决定，保留白皮书 0.21 的 15 分钟旧代写宽限，撤机保证如实限定为“被撤销云机无法解密以 `K_{e+1}` 封装的内容”。
- **VM 加入锚点：** VM 从 Owner/Admin 签名的检查点锚点启动主账本验证（对照主账本 `genesis` 与 `checkpointHash`，扩展 0.21 第 5 阶段入口路径）。
- **配额（第 8 项决定）：** 由托管后端按工作区执行（建议起步 `<= 64` 台活跃云机），与主账本 4,096 持钥活跃上限及 capability 2 个人 32/128 上限完全隔离。

### 3.2 执行、分叉处理与写权

**要保证什么：** 被攻破的云机无法跨机控制任何设备、首版不能给自己发任务、无法被 Guest 唤醒或触发、无法在过期账本上执行、截止后的实时新写入会被拒绝，且无法向白名单与 `grantId` 绑定之外的资源或用途写帧。

- **硬单向控制（`authorizeMachineExecution`）：**
  - **零发起权：** 云机不在主账本中，任何由 `cloudDeviceId` 签发的主账本 `ExecutionIntent`（`kind = 1, 2, 3`）、Machine RPC 请求（用途 `8`）或跨机定时任务均自动被拒绝。
  - **自指机器输入与定时任务（第 7 项决定）：** 首版一律禁用（定时任务亦关闭）。后续若需支持，先采用 `"propose"` 形式：云机提出建议，用户 `kind = 0` 个人设备批准后才执行。
  - **允许的控制方：** 主账本中活跃 `owner`、`admin`、`member` 的活跃 `personal`（`kind = 0`）或本地 `machine`（`kind = 1`）设备；硬拒绝 `guest`、`recovery`（`kind = 2`）与其他云机。托管端唤醒入口与 `authorizeMachineExecution` 双重拒绝 `guest`。
- **发送任务与秘密前的调用端校验：** 调用方客户端经云机通道发送任何会话任务载荷、Role 提示词或 MCP 配置**之前**，必须先核对当前活跃的 `(sessionId, granteeDeviceId, grantId, access)`。能够操作其他设备或管理工作区的长期 bearer 凭据（`packages/shared/src/mcp-authentication.ts`）不得通过 `rpc-secret` 注入云机，注入的 MCP 凭据必须限权委托或明确排除。
- **工作区级共享策略（第 6 项决定）：** `OrgMachineSharingPolicyV1` 由主账本活跃 `owner`/`admin` 的 `kind = 0` 设备复合签名，绑定 `(workspaceId, genesis, machineId, generationId)`，存于该云机的 `MachineFlock`（云机可直接读取，无需额外密钥资源），多名 Admin 并发更新以单调 `revision` + `previousDigest` CAS 解决；与[机器共享规范](../../../../specs/e2ee/machine-sharing.zh.md)（43–58 行）一致，降级管理员的提交时资格由托管端 CAS 校验。
- **分叉声明冲突：** 主账本任意 `owner` 或 `admin` 成员发出的冲突分叉声明即暂停云机工作区，由 Owner/Admin 个人设备解决。
- **严格 15 分钟新鲜度：** 云机无 4h/24h 离线宽限（[故障新鲜度规范](../../../../specs/e2ee/execution-freshness-outage.zh.md)），主账本新鲜度超过 15 分钟即闭门拒绝。
- **禁止客户端代签绕过：** 客户端不得把云机产生的内容重新签名写入云机无权写入的资源（如 `{workspaceId}:meta` 或 `WorkspaceFlock`）。

### 3.3 资源映射、显式授钥协议、信箱、登记表与写入历史一致性

**要保证什么：** 授钥资源名与真实客户端加密资源完全一致；子会话默认不附带父级 `fi`/`fis`；全部授权（含只读）在 `WorkspaceFlock` 可审计；换代后续期不死锁；`read-only` 不能写入；实时写权在截止时结束，历史重放按待决项 10 落地。

#### 逻辑房间、流 ID、HKDF 加密资源名、用途与令牌范围对照表

令 `w = workspaceId`、`s = sessionId`、`d = cloudDeviceIdHex`（64 位小写 hex）：

| 逻辑房间 | Loro Streams `streamId` | HKDF 加密 `resource`（`formats-v1` §11.2） | 允许的云机写用途 | 云机令牌范围 |
| --- | --- | --- | --- | --- |
| 云机 MachineFlock | `{w}:cmf:{d}` | `flock:{w}:cmf:{d}` | `3`（`flock-update`）、`4`（`flock-snapshot`） | 读写（仅自身通道） |
| 云机 RPC 请求 | `{w}:e2ee-crpc:req:{d}` | `crpc:{d}` | *（只读；禁止写用途 `8`）* | 只读（仅自身请求流） |
| 云机 RPC 回复 | `{w}:e2ee-rpc:res:{requesterDeviceIdHex}` | `crpc:{d}` | `9`（`rpc-response`） | **按已授权待处理请求绑定写权**（绝不给 `res:*` 通配写权） |
| 会话文档 | `{w}:s:{s}` | `doc:session-{s}` | `1`（`doc-update`）、`2`（`doc-snapshot`） | 按授权给只读或读写 |
| Roost 会话历史 | `{w}:sh:{s}` | `roost:{w}:sh:{s}` | 仅 `10`（`roost-update`，无快照） | 按授权给只读或读写 |
| 预览评论 | `{w}:pc:{s}` | `doc:preview-comment-{s}` | `1`（`doc-update`）、`2`（`doc-snapshot`） | 按授权给只读或读写 |
| Code Collab 文件索引*（独立共享资源，第 3 项决定）* | `{w}:fi:{ownerSessionId}`、`{w}:fis:{ownerSessionId}` | `flock:{w}:fi:{ownerSessionId}`、`{w}:fis:{ownerSessionId}` | `3`（`flock-update`）、`4`（`flock-snapshot`） | **子会话默认省略**；仅在用户单独显式批准时授予 |

- **硬排除的全局资源**（绝不授钥、绝不发令牌）：`{w}:meta`（`resource: "meta"`）、`WorkspaceFlock`（`{w}:wf` / `flock:{w}:wf`）、`{w}:shortcut-index`（`flock:{w}:shortcut-index`）、`{w}:sr`（`flock:{w}:sr`）、任何 `kind = 1` 本地机通道（`mf:`/`rpc:`）及未授权会话。

#### 密封授钥对象（`ScopedKeyGrantV1`）、先写式登记表与最小权限历史可见范围

- **授权方规则（第 5 项决定）：** 只有主账本中有写权的非 Guest 成员、且为**该会话写者**的活跃 `kind = 0` 个人设备，才可以签发或续期会话授权（云机通道授权由活跃 Owner/Admin `kind = 0` 设备或授权成员唤醒时签发/续期）。当授权方失去资格（成员被移除、降级为 Guest 或其设备被撤销）时，其签发的授权对实时写入自动关闭。任意活跃 Owner/Admin `kind = 0` 设备或原授权方也可显式关闭授权。
- **授权正文**（规范 CBOR，拆分云机通道授权与绑定 `sessionId` 的会话授权）：
  ```text
  ScopedChannelGrantBodyV1 = [
    1,                // grantVersion = 1
    1,                // grantKind = 1（云机通道）
    genesis,          // bstr(32)
    grantId,          // bstr(16)
    grantorDeviceId,  // bstr(32)（主账本活跃 kind = 0）
    granteeDeviceId,  // bstr(32)（已登记的 cloudDeviceId）
    granteeMachineId, // bstr(1..256)，严格 UTF-8
    orgEpoch,         // uint (u32)
    expiresAt,        // uint（Unix UTC 毫秒）
    ledgerPosition,   // uint (u64)
    ledgerHead,       // bstr(32)
    entries,          // array(1..N) of [hkdfResource(tstr), purposeScope(uint), docEpoch(u16 = 0), keyCheck(bstr(32))]
  ]

  ScopedSessionGrantBodyV1 = [
    1,                // grantVersion = 1
    2,                // grantKind = 2（会话）
    genesis,          // bstr(32)
    grantId,          // bstr(16)
    grantorDeviceId,  // bstr(32)（主账本活跃 kind = 0 且为该会话写者）
    granteeDeviceId,  // bstr(32)（已登记的 cloudDeviceId）
    granteeMachineId, // bstr(1..256)，严格 UTF-8
    sessionId,        // tstr：显式绑定的已批准会话 ID
    orgEpoch,         // uint (u32)
    access,           // uint（0 = summary-only，1 = read-only，2 = read-write）
    expiresAt,        // uint（Unix UTC 毫秒）
    ledgerPosition,   // uint (u64)
    ledgerHead,       // bstr(32)
    entries,          // array(0..N) of [hkdfResource(tstr), purposeScope(uint), docEpoch(u16 = 0), keyCheck(bstr(32))]
                      // （access == 0 时必须为空；access in {1, 2} 时至少 1 条会话资源）
    sharedEntries,    // array(0..M) of [hkdfResource(tstr), purposeScope(uint), docEpoch(u16 = 0), keyCheck(bstr(32))]
                      // （access == 0 时必须为空；单独批准的共享资源，如父级 fi:/fis:）
  ]
  ```
  其中 `entries` 与 `sharedEntries` 按 `(hkdfResource, purposeScope, docEpoch)` 严格升序，强制资源白名单，填入精确 HKDF `resource`，并绑定 `keyCheck = SHA-256("lody-e2ee/scoped-subkey-check/v1\0" || genesis || hkdfResource || purposeScope || orgEpoch || docEpoch || subkey)`。当 `access == 0`（`summary-only`）时，`entries` 与 `sharedEntries` 均为空、不密封任何子密钥，且换不到原会话的任何读写流令牌。
- **密封载荷与信封签名：** 当 `entries` 或 `sharedEntries` 非空时，`XWingSealedBox`（`formats-v1` §19.1，`info = "lody-e2ee/scoped-key-grant/v1\0"`，`aad = encodeCbor(grantBody)`）密封按 `entries` 继以 `sharedEntries` 顺序拼接的 32 字节子密钥（`access == 0` 时为空字节），由 `grantorDeviceId` 以 ECDSA-P384（`96 B`，low-S）对 `"lody-e2ee/scoped-key-grant/v1\0" || encodeCbor(grantBody) || sealedBox` 签名。
- **最小权限与历史可见范围（第 2 项决定）：**
  - **澄清方案 A 的实际边界：** 方案 A 本来就**只给被授权的这一个会话**——HKDF 单向且绑定 `resource`，其他任何会话的密钥都派生不出来。方案 A 唯一多给的，是**同一会话里授权之前、同一纪元（`orgEpoch`）的内容**（以及用户额外显式勾选的历史 `orgEpoch`）。
  - **“只能读到授权之后的内容”能不能做、代价是什么：**
    - **B1（只给摘要）：** 现在就能零新密码边界做到——签发 `access = 0`（空条目、零原会话密钥、换不到原会话流令牌），客户端把交接摘要发到云机通道。*代价：* 云机不能直接读写原会话流。
    - **B2（交接后换用独立密钥，支持连续读写）：** 可以做到——为交接后的内容启用独立密钥边界（如会话级 `docEpoch` 推进或新建交接后会话流），并规定首份快照只包含用户选定的交接状态。*代价：* 需要新增密钥边界/流切换机制以及多端写入切点协同。
  - **最小权限推荐：** 敏感已有会话仅需基于摘要处理时提供 **B1（摘要模式）**；用户明确需要云机直接读写原会话时用 **方案 A（单会话授权，默认仅当前 `orgEpoch`，历史 `orgEpoch` 需显式勾选）**；**B2** 推迟到会话级 `docEpoch` 密钥边界设计时再做。
- **先写式 `WorkspaceFlock` 登记表与密封授权信箱（第 4 项决定）：**
  - 授权经由不依赖 `K_e` 的后端密封信箱（按 `(genesis, granteeDeviceId)` 索引）投递。**所有**首次通道密钥投递（首次登记或原地换钥）与换代后的 `e+1` 通道续期，一律等到该云机出现在可验证的 `EpochCloudRosterV1`（若选 B，或有效的 `EpochCloudRosterAddendumV1`）之后才进行。
  - **严格先后顺序（按 `grantId` 幂等）：** `kind = 0` 授权方必须先核验清单资格（§3.1），在 `WorkspaceFlock` 持久化可核验的授权记录（**包括只读授权**，第 4 项决定）并提交签名公开元数据，信箱之后才允许领取 `ScopedKeyGrantV1`；审计区分“已授权”与“已领取”。续期重查会话、授权方与云机清单/登记的当前资格。

#### `grantId` 帧绑定、无钥网关与写入历史一致性（待决项 10）

- **复合 `additionalData`（同时承诺 `grantId` 与原 SDK 认证数据，内层 `ContentFrameV1` 零改动）：** 云机写入已授权会话的每条内容帧传入：
  ```text
  ScopedFrameAdditionalData =
    "lody-e2ee/scoped-grant-aad/v1\0" (30 B)
    || grantId(16)
    || u16be(len(baseAdditionalData))
    || baseAdditionalData
  ```
  （`baseAdditionalData` 为既有 SDK 认证数据，如 Roost 的 51 字节 `lsce::envelope_aad`，无则为空；总长 `<= 1,024 B`）。外层流信封携带 `scopedGrantId`（`16 B`）。
  - **无密钥托管网关**（不持有任何内容密钥）：重建 `ScopedFrameAdditionalData`，从 Admin 签名的 `CloudMachineRegistrationV1` 解析 `signingPublicKey`，验证 `ContentFrameV1` 的 ECDSA-P384 设备签名，并核对后端可见写授权元数据与资源/用途白名单。
  - **持有会话子钥的客户端读端**：重建 `ScopedFrameAdditionalData`，核验 `CloudMachineRegistrationV1` 与 `ScopedWriteGrantNoticeV1`（根植于主账本 `kind = 0` 签名者），验证 `ContentFrameV1` 签名，再使用会话子钥验证 **AEAD 标签**并解密。
- **复合签名读写通知（`ScopedWriteGrantNoticeV1`）：** 签发 `read-write` 会话授权（`access == 2`）时，授权方单独对 `encodeCbor(ScopedSessionGrantBodyV1)` 以**复合控制签名**（`ML-DSA-65 + ECDSA-P384`，域 `"lody-e2ee/scoped-write-notice/v1\0"`）签发，并连同 Admin 签名的 `CloudMachineRegistrationV1`（使离线读端只需主账本与该会话文档即可验签）一并追加到只增、验签集合（忽略 CRDT 删除）。
- **推荐的首版写入历史模型——方案 (a)（沿用[白皮书 0.21](../../../../specs/e2ee/whitepaper.zh.md)约 138 行让步）：**
  - **实时接受：** `scopedGrantId` 重建 `ScopedFrameAdditionalData` 且以 `registration.keyBundle.signingPublicKey` 验签及 AEAD 校验通过；存在未撤销的 `CloudMachineRegistrationV1` 与有效的 `ScopedWriteGrantNoticeV1`（`access == 2`）；**强制 `frame.signerDeviceId == notice.granteeDeviceId == registration.cloudDeviceId`**；`(hkdfResource, purpose, docEpoch)` 逐项匹配 `notice.entries` 或 `notice.sharedEntries`；`frame.orgEpoch == notice.orgEpoch == currentOrgEpoch`；授权方在主账本中仍具资格（第 5 项决定）；`notice.expiresAt` 未过期；且未收到该 `grantId` 的 `ScopedGrantCloseV1`。
  - **截止后历史重放（方案 (a)，推荐首版）：** 只要 `frame.signerDeviceId == notice.granteeDeviceId == registration.cloudDeviceId`，且存在覆盖该签名者、该纪元、该资源的有效复合签名 `CloudMachineRegistrationV1` 与 `ScopedWriteGrantNoticeV1`（`access == 2`，匹配 `grantId`、`(hkdfResource, purpose, docEpoch)`、`orgEpoch`），读端即接受该历史帧——与 v1 对已撤销 `kind = 0/1` 设备旧纪元帧的规则一致（[白皮书](../../../../specs/e2ee/whitepaper.zh.md)约 138 行）。设备可在本地把核验到截止之后才首次收到的旧帧标为 **`late`（迟到）** 仅作提示，仍然并入状态。
  - **方案 (a) 的显式剩余风险：** 共谋的运营方可以往该云机**曾获 `read-write` 写权的资源、用途和纪元里补写云机签名帧——包括显式关闭写授权、链下撤销或原地换钥未推进 `orgEpoch` 时，仍是当前纪元的情况**（并入当前纪元后可能改变用户当前看到的会话状态）。但它仍**无法**写入未授权会话、`read-only` 会话或新纪元（`K_{e+1}`），旧帧不能冒用新授权 `grantId`，不能伪造成员（`kind = 0/1`）签名，且**对组织密钥 `K_e`、会话密钥机密性与单向控制完全没有影响**。
  - 更强备选方案 **(b) 隔离云机写入** 与 **(c) 按授权异步关闭** 在下文剩余待决项中与 **(a)** 完整对比。

### 3.4 托管端与应用契约

- **设备绑定的工作区级凭证：** VM 访问托管后端只能使用绑定自身 `cloudDeviceId` 的工作区级凭证，绝不使用成员账号会话或旧 CLI token。
- **面向网关/令牌签发方的签名元数据：** 在 `WorkspaceFlock` 登记表持久化之后随 `ScopedKeyGrantV1` 提交，供令牌签发方在不解密内容的前提下核验资格并精确签发只读/读写令牌。
- **完整 Loro Streams 与传输范围：**
  - `{workspaceId}:ledger:{genesisHash}`（只读，用于 15 分钟主账本新鲜度与意图校验）；
  - 自身 `cloudDeviceId` 的密封授权信箱（读/确认）；
  - 自身云机 `MachineFlock`（`{workspaceId}:cmf:{d}`，读写）；
  - 自身云机 RPC 请求流（`{workspaceId}:e2ee-crpc:req:{d}`，只读）、按已授权待处理请求绑定的 RPC 回复流写权（`{workspaceId}:e2ee-rpc:res:{requesterDeviceIdHex}`，绝不给 `res:*` 通配写权），以及基于已验证 `transportPublicKey` 的 iroh 直连；
  - 仅限自身的 presence 发布；
  - 按 §3.3 对照表授予的会话流（`s:`、`sh:`、`pc:`，以及仅在显式单独批准时的 `fi:`/`fis:`）；
  - 仅限已授权会话的附件中继。
- **任务接收与持久化派发：** 只经由自身云机 `MachineFlock`（`cmf:`）与 RPC/iroh 通道接收任务，不走 `{workspaceId}:meta`。
- **Role / MCP 按轮次注入：** 调用方客户端先核对当前会话授权（§3.2），在本地解析 Role 指令与限权 MCP 配置，按轮次装入加密执行载荷（限权秘密走 `rpc-secret` v2）注入云机。

---

## 剩余待 owner 拍板的决定

第 1、3、4、5、6、7、12 项已定，剩余四项决策待 owner 最终拍板：

1. **云机放置架构与安全码审计保证（第 2 部分——涵盖第 8、9、11 项）：**
   - **有条件推荐（强度：中）：（iii）完全不进账本 + `EpochCloudRosterV1`（选项 A）**（`WorkspaceFlock` 中 Admin 登记、每次 `tag 7/8/11/12` 换代持久化唯一一份绑定 `rotationRecordHash` 且显式承诺并继承 `revokedCloudDeviceIds` 的清单、所有发钥入口含首次通道密钥均必查清单、按 `cloudDeviceId` 独立命名的 `cmf:`/`crpc:` 通道、后端工作区配额）。主账本零改动、`R` 零受影响、工程量最低。
   - **如果 owner 要求“相同的主账本安全码必须保证相同的云机清单”，请选择（i）主账本 `kind = 3`**（在（iii）下，恶意托管端可以把登记只给发钥成员看而对审计成员隐藏，相同安全码可能对应不同的云机视图）。
   - **不推荐（ii）独立云机账本**（复杂度最高、双账本撤销非原子，且不锚进主账本仍防不住整本隐藏或分叉）。
2. **（iii）下清单变更时机（新云机何时生效）：**
   - **（A）清单只在换代时变更（推荐）：** 清单由换代方 Owner/Admin 签名并绑定 `rotationRecordHash`。主账本已给换代排好顺序并核验签名者权限，并发追加与管理员降级歧义自然不存在。*代价：* 每新增一台或原地换钥一台云机都需要换一次代（`K_e -> K_{e+1}`）。
   - **（B）纪元内只增清单追加记录（备选）：** 新增云机无需换代，但撤销仍须换代，所有验证方仍须拒绝重新加入 `revokedCloudDeviceIds` 中的 ID，且至少须补两条规则：（1）同纪元内独立新增按集合合并，由下一次换代清单固定（扣留追加记录只阻止未收到它的发钥方）；（2）管理员被降级后，其签发的尚未被换代清单确认的追加失效，必须由现任 Admin 重新确认。
3. **已有会话的历史可见范围（第 2 项）：**
   - **推荐：** 敏感会话仅需摘要时提供 **B1（摘要模式，`access = 0`，零原会话密钥与流令牌）**；用户明确需云机直接读写原会话时用 **方案 A（单会话授权，默认仅当前 `orgEpoch`，历史 `orgEpoch` 须显式勾选）**；**B2（交接后换用独立密钥实现连续读写）** 推迟到会话级 `docEpoch` 边界设计时再做。
4. **写入历史一致性（第 10 项）：**
   - **方案 (a) — 沿用白皮书 0.21 既有让步（推荐首版）：** 读端接受存在有效复合签名登记声明 + `ScopedWriteGrantNoticeV1`（`access == 2`，匹配 `grantId`/资源/用途/`orgEpoch`）的历史云机帧；截止后首次收到的旧帧可在本地标为 `"late"` 仅作提示。
     - *能保证什么：* 零 `K_e` 暴露、严格会话/`grantId` 边界；普通换代之后，只要所需的帧、写授权证明和密钥都拿得到，管理员没打开过某个会话也不会妨碍这个会话重放。
     - *剩余风险：* 共谋运营方可在该云机曾获 `read-write` 写权的资源、用途和纪元（含显式关闭、链下撤销或原地换钥未推进 `orgEpoch` 时的当前纪元）补写云机签名帧。
     - *代价与复杂度：* 最低（不改 Loro 结构，换代无需同步会话）。
   - **方案 (b) — 隔离云机写入到独立子文档/流：** 成员文档不在因果上依赖云机流，界面层合并显示。
     - *能保证什么：* 任何截止遗漏或未核验帧的损害严格限于云机输出本身，成员编辑与快照完全不受影响。
     - *代价与复杂度：* 高（需改造会话文档结构、CRDT 同步/投影与多端界面合并）。
   - **方案 (c) — 按授权异步关闭：** 由原授权方或会话 `kind = 0` 写者异步签署该会话的 `closedFramesRoot`，关闭前旧帧处于 `"pending-verification"`。
     - *能保证什么：* 避免换代设备同步全部会话，并将遗漏范围收窄到单会话签署者。
     - *代价与复杂度：* 中高（签署者离线时无期限待核验、签署前仍可补写，且**逐会话签署只能固定签署者自己收录的那批帧**——漏收帧及依赖它的成员编辑在签署后仍卡在 `pending`，除非另行定义集合完整性核验或依赖恢复机制）。

---

## 拆分与排期

在推荐架构 **（iii）** 下，托管云机对主账本零改动，在 0.21 第 1–7 阶段之后干净落地，不阻塞 v1 冻结与开放。

### 冻结前待实现验收项与本轮低成本挂钩

- **0.21 第 3 阶段 / 3a-R（#3802，待实现验收）：** 实现 #3806 与 #3813 规则（高版本快照/清单/保留状态 `-> upgrade-required`、宿主持久化停止及重启后的入站/出站停止行为），保护未来账本能力。
- **0.21 第 4 阶段：** 将 `contentPermissions`（`replay.ts`）与 `authorizeMachineExecution`（`machine-sharing.ts`）从设备种类黑名单改为显式白名单。
- **0.21 第 5 阶段：** 使分叉冲突暂停权与加入入口锚点可插拔。

### 需修订的 Spec 与新增格式（架构 (iii)）

- **需修订的 Spec：** [白皮书](../../../../specs/e2ee/whitepaper.zh.md)（0.22+ 链下云机章节）、[基础边界](../../../../specs/e2ee-foundations.zh.md)、[机器共享](../../../../specs/e2ee/machine-sharing.zh.md)、[后端故障期间执行新鲜度](../../../../specs/e2ee/execution-freshness-outage.zh.md)。*（主账本 `formats-v1` §§1–8、`SnapshotV7` 与 `stateDigestVersion = 1` 零改动。）*
- **需新增的字节格式规范：** `possess-cloud/v1`、`CloudMachineRegistrationV1`、`CloudMachineRevocationV1`、`EpochCloudRosterV1`（若选 B 含 `EpochCloudRosterAddendumV1`）、`ScopedChannelGrantBodyV1` / `ScopedSessionGrantBodyV1`（含 `access = 0` 摘要模式）、`ScopedWriteGrantNoticeV1`、`ScopedGrantCloseV1`、复合 `ScopedFrameAdditionalData`（`grantId` + `baseAdditionalData`）与外层 `scopedGrantId`，以及 `OrgMachineSharingPolicyV1`。

### 实施阶段与依赖（架构 (iii)）

| 阶段 | 范围 | 依赖本轮 0.21 阶段 |
| --- | --- | --- |
| **CM-1：Spec 与测试向量** | 确认上述 4 项剩余决策；编写链下云机字节格式 Spec 与独立 Python 测试向量（`possess-cloud/v1`、`CloudMachineRegistrationV1`、`CloudMachineRevocationV1`、`EpochCloudRosterV1`、若选 B 含 `EpochCloudRosterAddendumV1`、`ScopedChannelGrantBodyV1` / `ScopedSessionGrantBodyV1`、`ScopedWriteGrantNoticeV1`、`ScopedFrameAdditionalData`）。 | 0.21 第 1 阶段（已完成）与第 2 阶段 |
| **CM-2：登记、清单、撤销、信箱与登记表** | 实现 `WorkspaceFlock` 中 Admin 复合签名登记/原地换钥/撤销、每次换代持久化唯一的 `EpochCloudRosterV1`（覆盖 `tag 7/8/11/12`、显式承诺并单调跨纪元继承 `revokedCloudDeviceIds`、原地换钥原子移出旧 ID 并写入撤销集合与同 `(machineId, generationId)` 单 ID 不变量、断档闭门停止与全新密钥重开通）、VM 检查点加入锚点、`ScopedKeyGrantV1`（`XWingSealedBox` 与 `cmf:`/`crpc:` 及精确 HKDF 资源表）、先写式 `WorkspaceFlock` 授权登记表（含只读）+ 不依赖 `K_e` 的密封信箱、清单可验证后的首次通道密钥投递与换代通道续期、`ScopedWriteGrantNoticeV1` / `ScopedGrantCloseV1` 与 `OrgMachineSharingPolicyV1`。 | 0.21 第 4、5、6 阶段 |
| **CM-3：执行鉴权、写白名单与托管端隔离** | 实现硬单向控制（云机零发起权、首版禁自指输入与定时任务）、调用端发任务前授钥核验与限权 MCP 凭据、15 分钟主账本无宽限新鲜度、Owner/Admin 分叉暂停权、无钥网关与持钥读端 `grantId` 绑定写白名单、实时新写拒收与历史重放校验、设备绑定 VM 工作区凭证、后端工作区配额、精确 Loro Streams 与按请求绑定的 RPC 回复令牌范围，以及 Role/MCP 按轮次注入。 | 0.21 第 4、5 阶段与 CM-2 |
| **CM-4：验证、外部审计与上线** | 跨实现向量测试与负向/重放测试（v1 客户端绝不向链下云机发 `K_e`、未升级 v1 客户端遇未知 `signerDeviceId` 闭门拒绝、`revokedCloudDeviceIds` 重新加入被拒、同 `(machineId, generationId)` 双合格 ID 被拒、断档闭门停止与断档后旧 `cloudDeviceId` 重批被拒、复制卷在 `K_{e+1}` 与 `cmf:`/`crpc:` 换钥/撤机后驱逐、**截止后实时新写入被拒**、**原授权下的历史帧可重放**、**旧帧不能冒用新授权 `grantId`**、`read-only` 写拒绝、父级 `fi:`/`fis:` 隔离、授权方失格自动关闭、反向控制与 Guest 唤醒拒绝），扩展外部密码学审计，通过后在 E2EE 工作区开放云机接入。 | 0.21 第 7 阶段与 CM-3 |

## 证据

- `packages/e2ee-core/src/internal/ledger/policy.ts`：`SUPPORTED_CAPABILITIES = new Set([1, 2])`、`declareCapabilities`、capability 2 的 32/128 计数器、`canGovern`。
- `packages/e2ee-core/src/internal/foundation/content-format.ts`：`encodeDocumentContext`、`contentKeyInfo`、可选 `additionalData` 外部绑定。
- `packages/shared/src/workspace-streams-content.ts`、`packages/shared/src/loro-streams-routing.ts`、`packages/shared/src/preview-comment-types.ts`：精确房间到 HKDF 加密资源映射（`meta`、`doc:session-{s}`、`doc:preview-comment-{s}`、`flock:{flockDocId}`、`roost:{w}:sh:{s}`）。
- `packages/loro-streams-rpc/src/e2ee-resource.ts`：`e2eeRpcResource`、`e2eeRpcRequestStream`、`e2eeRpcResponseStream`。
- `apps/cli/src/lib/message-handler.ts` 与 `apps/cli/src/lib/code-collab/AGENTS.md`：子会话 `fi:`/`fis:` 解析为 `parentSessionId`。
- `packages/shared/src/mcp-authentication.ts`：MCP 凭据字段（注入云机时须限权或排除）。
- `packages/e2ee-core/src/internal/machine-sharing.ts` 与[机器共享规范](../../../../specs/e2ee/machine-sharing.zh.md)：`authorizeMachineExecution` 及托管端 CAS 新鲜度假设。
- `packages/e2ee-core/src/host/staging.ts`：`EpochStagedGroupDto` 的 4,096 信封上限与主账本持钥收件集合挂钩。
- `packages/shared/src/encrypted-attachment.ts`：附件逐文件随机密钥。
- `loro-crdt@1.19.1`：内存实测验证跳过帧会导致因果依赖的成员编辑停在 `pending`，而成员快照会重新带入被跳过帧的效果。
- [Roost 流格式](../../../../specs/roost-streams-format.md)、[白皮书 0.21](../../../../specs/e2ee/whitepaper.zh.md)、[formats-v1](../../../../specs/e2ee/formats-v1.zh.md)（含 #3806 与 #3813）与 [0.21 提案](2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md)。
- 验证状态：仅提案；云机格式、测试向量与运行时路径均尚未实现与验证；#3802 中的冻结前停止与高版本映射实现仍为待验收项。
