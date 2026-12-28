# 检查点加入（原“优先使用快照的工作区邀请”）

Status: approved · 检查点加入取代背书设备签名的快照（[提案](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md)）；本修订补充 `cloud-api` 快照读取接口与读权限规则 · [批准记录](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.zh.md#2026-12-23-的已实现状态)
Previously approved revision: [批准记录](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.zh.md#后量子签名与带检查点账本白皮书-021)
Translation: current

[English](snapshot-join.md)

## 对检查点的信任从哪里来

新设备从加入路径选定的检查点开始。检查点是位于 129 的整数倍位置上的账本记录，承诺其父记录之后授权状态的摘要。选定的检查点在创世之后时，设备从托管存储下载它的快照，按摘要核对，再验证之后的每一条记录。创世算 0 号检查点，没有快照；选定的检查点就是创世时，设备从创世开始回放账本，即使账本后来已有新的检查点：第一个检查点出现之前生成的邀请链接，固定的仍是创世。托管后端在接受检查点之前就生成并存好快照，所以没有设备需要上传快照，也没有任何加入消息携带整份授权状态。

设备只通过所在加入路径在服务端之外认证的锚点信任检查点，从不因为快照里的角色声明或写入检查点一方的角色而信任它：

- **账号配对：** 以配对秘密为密钥的批准 MAC 绑定该工作区的 genesis，以及批准设备所追加的准入记录的哈希。
- **机器配对：** 粘贴到远程机器上的命令固定创世哈希、批准设备的 deviceId 及该设备核验过的最新检查点。同机配对时，桌面应用经同一用户的本地套接字，把创世哈希、它自己的 deviceId 和 P-384 公钥，以及它核验过的最新检查点交给本机 CLI。配对中断后由同一成员的另一台个人设备接手完成时，机器仍保留这次配对第一条命令的锚点。
- **链接邀请成员：** 链接由邀请设备生成、由管理员在服务端之外发送，固定创世哈希及该设备核验过的最新检查点。
- **邮件邀请：** 除服务端外没有锚点。设备首次使用时信任服务端给出的状态，直到比对安全码（[邀请信任](invitation-trust.zh.md)）。

写出锚点或为锚点担保的设备，在越过检查点继续追加之前已经核验过它，所以锚点同时也为检查点担保。由 Member 批准的设备也走这些路径；它们此前需要重放完整历史。每条路径如何使用锚点见[提案](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md#8-检查点加入与追赶)。

这是明确的锚点信任方式。接受检查点意味着就该状态和历史归属信任担保锚点的设备；它不等于独立验证了全部历史，不能证明恶意的担保设备没有撒谎，也不能证明恶意服务端返回了最新状态。它取代了经加入邮箱投递、由背书设备签名的快照和链头证明（`snapshot/v1`、`head-attest/v1`），以及账号配对经配对中继发送的邀请快照。

## 验证后续记录

之后每条记录必须连续接上已验证的前一条，不能跳过缺口。位置、传输 offset 和归档边界只是定位信息，不是权限来源。没有被锚点担保的检查点、与摘要不符的快照、缺失或多插的检查点、缺失记录或错误 parent 都必须失败，且不推进持久状态。正常加入只核验一份快照和最多 128 条记录；很久以前的链接或延迟领取需要分页取回归档记录。客户端在能够核验之前就给每次下载设上限：位置已认证时按该位置推算（`(p + 1) * 4,096 B`），邮件邀请首次加入时按固定本地预算（快照 `32 MiB` + 尾段最多 `128` 条记录 / `8 MiB`，见 [formats-v1 §7.2](formats-v1.zh.md#72-分块-2-mib)）。

## 快照读取接口（`cloud-api`）

本节定义检查点快照与按位置分页读取账本的托管端接口，与 [formats-v1 §7.2](formats-v1.zh.md#72-分块-2-mib) 保持一致。

### 寻址方式：按 `stateDigest` 还是按 `checkpointPosition`

- **备选 A（仅按 `checkpointPosition`）：** 查询键简单，但把对象寻址耦合到位置定位信息而非 `tag 13` 检查点记录承诺的密码学摘要，也不利于不可变缓存。
- **备选 B（按 `stateDigest`——推荐）：** 客户端以 `(workspaceId, stateDigest)`（`64` 位小写 hex）读取 manifest 与各个分块。*理由：* 与提案的内容寻址模型一致，在重试与热段推进期间唯一标识不可变归档快照，便于对象存储安全缓存，且未来切换快照传输格式时无需变更查询键。
  - **`p == 0`（创世锚点）：** 位置 `0` 是创世记录（不是 `tag 13` 检查点，也没有 `stateDigest`）。加入设备经 `history`（`fromIndex = 0`）读取索引 `0`，对照固定 `genesisHash` 核验创世记录，然后从位置 `1` 继续重放，不需要拉取快照清单或分块。
  - **`p > 0`（检查点锚点，`p = 129 * k`，`k >= 1`）：** 机器配对与链接邀请通过 `history`（`fromIndex = p`）读取 `tag 13` 检查点记录，核验 `recordHash == checkpointHash` 后取出 `stateDigest`。**账号配对**的批准 MAC 只认证 `(genesis, admissionRecordHash)`、不含检查点：客户端把服务端给出的定位提示仅当作不可信索引，先用 MAC 固定的 `admissionRecordHash` 核对准入原件，再沿 `previousHash` 严格回溯至最近的 `tag 13` 检查点（或位置 `0` 创世记录），采用该记录的 `stateDigest`（`p == 0` 则从创世重放），并统一按 `p = parentPosition + 1 = checkpointPosition` 以 `B = (p + 1) * 4,096 B` 计算下载预算。

### `cloud-api` 契约（`packages/cloud-api`）

1. **按位置分页读取账本（`e2eeWorkspaces.history`，RPC 不变）：** 在 `E2eeWorkspaceHistoryRequest` 中新增：
   ```ts
   fromIndex?: number; // 从 0 开始的非负安全整数；与 cursor、after 互斥
   limit?: number;     // 可选条数上限（1..129），仍受单页 8 MiB 字节上限约束
   ```
   - 服务端返回从 `startIndex === fromIndex` 开始的连续原始记录，透明跨越冷归档段与热段，单页不超过 `8 MiB`（`8,388,608 B`）。
   - **新分页模式下已撤销设备的默认截止：** 在新分页模式下，已撤销设备凭据默认按其首条失效记录截止，并以终态 `nextCursor = null` 结束分页；契约中**没有**额外开关字段（无 `allowTruncated`）。
   - **旧客户端（`#3802`）兼容与上线顺序：** **先发布**支持新分页与续跑的读取器（第 5 阶段同步更新移动端、桌面端与恢复路径的页长与 16,384 总长度校验）。旧客户端共存期间：
     - **续页链头与分页模式绑定：** 第一页返回的 `nextCursor` 绑定本轮固定的链头与分页模式（新版 vs 旧版）。同一轮续页只传 `cursor` 即足够，不必再传 `limit` 或 `checkpoint`，且不会被误判成旧版请求。
     - 仅当请求既未显式传 `fromIndex`/`limit`、也未携带新版模式 `cursor` 时，才按旧版每页最多返回 **64 条记录**。
     - **旧版容量按本轮可读历史长度判断**（而非工作区总长度，见下方统一可读范围）：若调用方本轮可读的历史长度超出旧客户端能力范围（`> 16,384` 条或超过 `32 MiB`），服务端必须明确返回**需要升级**错误，绝不返回截短的假链头。
   - `E2eeWorkspaceHistoryPage` 字段不变（`workspaceId`、`genesisHash`、`checkpoint`、`startIndex`、`recordsHex`、`position`、`nextCursor`）。注意记录索引为 `p = startIndex + i`（分页 DTO 中的 `position` 字段是不透明续跑游标，不是数字索引）。客户端仍须校验 `startIndex == expectedNextPosition`、`previousHash == expectedHead`、位置 `0` 为创世记录，以及仅在 **`p > 0`** 时执行检查点节奏校验（`p % 129 === 0` 当且仅当 `tag 13`，见 [formats-v1 §4.7](formats-v1.zh.md#47-tag-13checkpoint)）。

2. **快照读取路由（流式 HTTP，不走 Convex action RPC）：**
   快照清单与分块改由流式 HTTP `GET` 路由提供，而不使用 Convex action：因为 Convex 会把整个响应收完、解压并解析之后才交给客户端，导致下载预算无法在读取过程中实时生效。
   - **清单路径：** `GET {httpOrigin}/e2ee/workspaces/{workspaceId}/snapshots/{stateDigest}/manifest` → 原始规范 CBOR `SnapshotManifestV7` 字节。
   - **分块路径：** `GET {httpOrigin}/e2ee/workspaces/{workspaceId}/snapshots/{stateDigest}/chunks/{chunkIndex}` → 原始分块字节，单块不超过 `2,097,152 B`（`E2EE_SNAPSHOT_CHUNK_MAX_BYTES`）。
   - **路径编码与不可变性：** 路径分段经 URI 编码；`stateDigest` 为 `tag 13` 检查点记录中的 `64` 位小写 hex；`chunkIndex` 为从 `0` 开始的非负整数（`0 <= chunkIndex < totalChunks`）。两类资源均按内容寻址且不可变。
   - **认证头与 CORS：**
     - `Authorization: Bearer <account session token>`（活跃成员账号会话）；
     - `x-lody-e2ee-credential`（已绑定设备凭据，语义同 RPC 的 `credential`）；
     - `x-lody-cli-token`（CLI 令牌，语义同 RPC 的 `cliToken`）。
     - 浏览器 CORS 必须放行 `GET` 与上述认证头，并通过 `Access-Control-Expose-Headers` 暴露 `Content-Encoding` 与 `Content-Length`。
   - **响应格式：**
     - `200`：`Content-Type: application/octet-stream`、`Cache-Control: no-store, no-transform`，返回未压缩的原始字节，必须带准确的 `Content-Length`，且不压缩（省略 `Content-Encoding` 或为 `identity`，并通过 `Access-Control-Expose-Headers` 暴露 `Content-Encoding` 与 `Content-Length`）。
     - `404`：对应快照清单或分块未存储。
     - 其他拒绝（如 `401`、`403`）：`Content-Type: application/json`，响应体**不超过 `1 KiB`（`1,024 B`）**，返回 `{ "code": string }`，其中 `code` 匹配 `^[a-z0-9_-]{1,64}$`（例如 `{ "code": "e2ee_device_revoked" }`）。

3. **客户端流式读取与核验流程（与 `formats-v1` §7.2 一致）：** 本流程描述共享客户端下载器（`packages/e2ee-client`）。
   - **读体前响应头校验：** 读取任何 `200` 清单或分块响应体之前，客户端只要看到 `Content-Encoding` 存在且不是 `identity`，或 `Content-Length` 缺失、格式非法、超出对应路由上限，必须立即拒绝。
   - **受限错误体解析：** 对 `404` 以外的非 `200` 响应，客户端流式最多读取 **`1 KiB`（`1,024 B`）** 再解析 JSON `{ "code": string }`；若超出 `1 KiB`、格式非法或 `code` 不匹配 `^[a-z0-9_-]{1,64}$`，则取消读取并按拒绝处理；合法的 `code` 原样上报。
   - **清单限长与中止规则：**
     - **清单**只检查清单上限（`64 + ceil(B / 2,097,152) * 32` 原始字节，`32 MiB` 邮件预算下 **`<= 576 B`**）与自身的 `Content-Length`；清单字节不计入分块预算 `B`。
     - 读体前若 `Content-Length` 超过清单上限即拒绝；流式读取时一旦已收字节超过 `Content-Length` 或清单上限，立即中止；最终收到的字节少于 `Content-Length` 时拒绝。
     - 解码 `SnapshotManifestV7` 后，检查 `snapshotVersion`（`> 7` 立即 `upgrade-required` 停机），并要求 `SnapshotManifestV7[1] == expectedStateDigest` 且 `0 < totalBytes <= B`。
   - **分块限长、发请求前预算核对与中止规则：**
     - 预算 `B` 限制快照大小（`totalBytes <= B`）。**一次下载的所有分块尝试**累计收到的字节另有上限 **`min(3 * B, max(3 * totalBytes, 4 MiB))`**；失败和重试时已经收到的字节均**不退还**。（已批准的修订把它限制为 `min(B, totalBytes)`；现有客户端放宽到这个上限，以便瞬时失败后可以重试。）
     - 对每个 `chunkIndex = 0 .. totalChunks - 1`（可续跑），**在发请求之前**先拿剩余累计预算（上述上限减去已计入的字节）与下一块的预期字节长度（`chunkIndex < totalChunks - 1` 为 `2,097,152`，末块为 `totalBytes - (totalChunks - 1) * 2,097,152`）比较，不够就不发请求，直接闭门失败。
     - 收到 `200` 时只核对自身的 `Content-Length` 与预期块长、剩余累计预算（缺失、非法、与预期块长不符或超过剩余预算即拒绝）；流式读取时一旦已收字节超过 `Content-Length`、预期块长或剩余累计预算，立即中止；最终收到的字节少于 `Content-Length` 时拒绝。按 `formats-v1` §7.2 核验精确字节长度与 `chunkDigest[chunkIndex]` 后再保留该分块。
   - 拼接 `snapshotBytes`、解码 `SnapshotV7`、验证 §7.1 全部不变量并确认重算的 `stateDigest == expectedStateDigest`，之后才原子替换本地快照与加入锚点。

### 读权限

| 调用方 | `history`（`fromIndex`） | 快照 HTTP 路由（`manifest` / `chunks`） | 理由 |
| --- | --- | --- | --- |
| **活跃工作区成员**（账号会话）与**活跃已绑定设备**（`kind = 0` 个人、`kind = 1` 机器，凭 `credential` / `cliToken`） | 允许 | 允许 | 正常参与方追赶或新准入设备完成加入。 |
| **已撤销的历史绑定设备**（下方两步核验） | 允许，**截止到首条令其失效的记录（含该条）** | 允许，**仅限该失效记录之前的检查点** | 有截止边界的窄范围控制面只读，让设备能核验自己被移除，但绝不读取撤销后新增的成员、角色与 `machineId`。 |
| **恢复设备 `R`**（已验证账本中 `kind = 2`，仅 `R` 凭据） | 允许 | **拒绝** | `R` 始终通过 `history`（`fromIndex = 0`）从创世分页重放，绝不经检查点快照加入；拒绝其读取快照符合最小权限原则。 |
| **尚未加入的受邀者**（仅持有链接或邮件邀请令牌、`tag 1` 尚未提交） | **拒绝** | **拒绝** | 见下方取舍说明。 |

- **未加入受邀者读权限取舍与邮件“首次使用”时序（与 `32 MiB` 预算无矛盾）：**
  - *备选（允许凭 `inviteToken` 在 `tag 1` 提交前读取锚点快照）：* 可让受邀者在提交加入请求前预览工作区状态。
  - *决定（拒绝——推荐）：* 未加入受邀者只需 `preview({ token })` 获取 offer（`genesisHash`、`checkpointPosition`、`checkpointHash`）与 `submit({ token, keyPackageHex })` 提交请求。`SnapshotV7` 包含工作区全部成员的 `userId`、角色及全部历史/活跃 `machineId`，在 Admin 提交 `tag 1` 之前开放读取会把完整成员与机器清单泄露给任何拿到转发链接的未批准人员，且协议在 `tag 1` 提交前并不需要快照。
  - *邮件邀请的“首次使用”发生在 `tag 1` 提交**之后**：* Admin 提交 `tag 1` 后，受邀者已成为服务端的活跃成员/绑定设备，按常规成员或设备身份认证拉取首份快照与后续记录。[formats-v1 §7.2](formats-v1.zh.md#72-分块-2-mib) 称之为“未认证邮件邀请首次使用”，并非指调用方没有工作区成员身份，而是指与链接邀请不同，邮件邀请没有服务端之外认证的 `(checkpointPosition, checkpointHash)` 锚点，客户端无法按已认证位置 `p` 推算 `(p + 1) * 4,096 B`，因此在比对安全码前必须执行固定的 `32 MiB` 本地预算。
  - *超预算恢复路径（不重复提交 `tag 1`）：* 邮件受邀者遇到 `snapshot-budget-exceeded` 时 `tag 1` 已提交，重新走新链接邀请会被账本当作 `replay` 拒绝。恢复方式为**“为现有准入补一个带外锚点”**：管理员在服务端之外提供**原准入（`tag 1`）之前最近的检查点锚点** `(genesisHash, checkpointPosition, checkpointHash)`（若此前无检查点则为创世 `0`）；客户端保留原来的密钥材料、请求、设备与 membership，按 `p = checkpointPosition` 解锁 `B = (p + 1) * 4,096 B`，从该检查点开始重放并核对原请求、成员实例和本设备公钥，再追到当前链头——`tag 1` 只提交一次。
- **“已撤销的历史绑定设备”的两步核验、读取截止边界与账号会话隔离：**
  - *收窄的保证范围：* 撤销读取截止点专门针对**被撤销的设备凭据**（“被撤销**设备凭据**最多只能读到撤销记录”）。活跃成员的**账号会话**保留独立的读取权限（被盗设备上残留账号会话属于账号会话撤销问题，不归 E2EE 账本管）。
  - *规范客户端要求：* 客户端在设备凭据收到 `e2ee_device_revoked` 后，**禁止**改用账号会话重新读取账本。共享客户端已实现：它上报拒绝，不会去掉设备凭据再重试读取。
  - *两步核验（账本不存 `credentialHash`）：*
    1. **托管端凭据绑定：** 用托管端维护的设备凭据绑定表，认证出示的凭据对应 `(workspaceId, deviceId)`。
    2. **已验证账本身份：** 在同一工作区的已验证账本中确认该 `deviceId` 存在于 `deviceHistory`——覆盖**创世（genesis）登记的创建设备**、`tag 1` 成员准入、`tag 4` 设备准入以及**机器原地替换**（`tag 4`、`kind = 1`、`replaces != null`）——并读取其已验证的 `kind` 与失效位置。（快照接口拒绝 `R` 严格依据此处已验证的 `kind == 2`。）
  - *统一可读范围与撤销后读取截止点（新旧 `history` 接口及 `cursor`、`after`、`fromIndex`、批量读取均须按此执行）：*
    - **`history`（统一上界计算）：** 每次请求先取**“本轮固定的链头（`checkpoint`）”与“撤销截止点（首条令该设备失效的记录，含该条：`tag 5`/`tag 12` 撤销、`tag 4` 原子替换或所属成员 `tag 8`/`tag 10` 移除）”中较早的一个**作为本轮可读上界，再统一用这个上界生成返回的 `checkpoint`（`headHash`、`length`）与结束游标 `nextCursor = null`，并按**本轮可读的历史长度**（而非工作区总长度）判断旧客户端容量（`> 16,384` 条或 `> 32 MiB`）。若本轮固定链头早于撤销记录，需等到下一轮刷新时可读范围才推进到撤销记录。*示例：* 在位置 `150` 被撤销、工作区已有 `20,000` 条记录的设备，本轮可读长度为 `151`（`<= 16,384`），应当能读到位置 `150` 的撤销记录（返回 `checkpoint = { headHash: recordHash(150), length: 151 }` 且读完位置 `150` 时 `nextCursor = null`），绝不应收到升级错误。`cursor`、`after`、`fromIndex` 与批量读取均遵守同一边界。
    - **快照 HTTP 路由（`manifest` / `chunks`）：** 仅允许读取**严格早于该失效记录的检查点**（`checkpointPosition < invalidationPosition`）。
    - 撤销之后新增的成员、角色与 `machineId` 均不得再通过该被撤销设备凭据读到。
  - *其他严格边界：* **绝不**授予任何加密内容流、附件、密钥投递邮箱、纪元密钥信封、记录追加或快照上传权限，也**绝不**适用于未知、未绑定或从未准入的设备（如待审/被拒加入请求、未加入受邀者）。

## 持久重开与撤销

客户端保留自己的加入锚点：创世，或者它加入时所用的检查点及该快照的摘要。摘要对上之后，它才原子替换本地保存的快照和锚点，然后将原始增量和游标原子保存。重开时按锚点重新核对保存的快照，只验证其后的增量；本地存储格式变化时从锚点重放重建，而不是从创世开始。决定从哪里开始验证的是保留的加入锚点和回滚锚点，从不是服务端的响应：已有设备从自己的回滚锚点分页、可续跑地追赶，恢复设备 R 从通过认证的恢复包里的创世重放。除此之外，从创世重放保留为显式审计操作。

通过真实账本证明曾经登记过、且凭据已绑定该工作区的设备，在撤销后仍可读取签名控制记录，以看到自己已被移除。这个窄范围读取不授予内容、邮箱、epoch key、写入或上传快照权限。未知设备和未绑定凭据不适用这个例外。

## 实现边界

检查点加入已在 [`checkpoint-join.ts`](../../packages/e2ee-client/src/checkpoint-join.ts) 中实现，使用 core 的[账本核验器](../../packages/e2ee-core/src/internal/ledger/README.md)。检查点、状态摘要、快照分块和配对命令的精确字节见 [formats-v1](formats-v1.zh.md)。本修订不启用产品 E2EE。
