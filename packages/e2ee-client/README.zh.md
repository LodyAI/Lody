# 个人设备客户端 host

[English](README.md)

runtime 导出合并已保存的审批原件和本地后缀，每个绝对位置都对照 host 的真实 view 核验。
保留状态序列化不含旧哈希，因此原件齐全时，页面在相同导出 head 和 state digest 下重放
原件以恢复前缀证明；稀疏导出不虚构前缀。Reset history position 只清页面观察位置，既不
补证，也不删除 host 的持久 pin。

`@lody/e2ee-client` 是可选的平台中立产品组合，使用现有 `@lody/e2ee-core`。
包内没有 Node、Electron、文件系统、SQLite、默认账号或云端地址。桌面消费共享的
配对编解码、完整历史验证和有限收钥维护流程，保留既有原生存储与产品装配。

## 创建与所有权

在消费方 Scope 中创建 `makeOwnedPersonalDeviceHost(ports)`。`ports` 是拥有资源的 Layer，
提供 `PersonalHostPlatform`、`PersonalHostRemote`、`ClientInstallationStore`、
`ClientCustodyWriter`、`ClientPairingOriginalStore`。它在独立保留的 Scope 中获取这些端口
和底层 scoped host。固定账号、工作区和独立传入的 genesis；
每项能力绑定同一完整身份。另一账号的登录或响应标签不能选择该绑定，缺能力明确失败。

平台提供持久保管、账本端口、密钥存储/后端、公开审批证据和可选 RPC 原件存储。
浏览器可以组合既有 browser-crypto/browser-custody 与 IndexedDB 适配器；移动端用同一
窄 custody 形状接入真实原生生命周期。工厂借用的 credential 只在所属 Scope 内有效，
其 finalizer 必须在释放前取消并排空实际调用。额外 Layer 输出不能替换 host 固定的
身份、验证器和 installed/candidate protector。host 不返回私钥或通用签名能力。
`deviceCredential()` 和 session 的 `accountApproval.access()` 只把设备 credential 交给受信任的
云端与配对组合；没有任何产品 runtime 方法返回它。

- `prepare(offer)` 显式保留身份和请求，先于任何网络。`begin`、`claim`、`cancel`
  交换同一原件。pending、admitting、超时和通用失败都保留它；只有完全匹配的明确
  终态才允许新 session，并保持可用身份与固定 pin。
- `open(offer)` 实际解包并重新验证审批和自身准入。登录、ready 回执或持钥证明都
  不能单独启动收钥。
- session 提供已验证账本读/刷新、有限收钥轮次、状态、文档保护、普通账本命令及
  显式 resume/ACK、换代和固定产品 RPC 的准备/响应验证。命令不会把另一项未决意图
  悄悄当作本次操作，也不会重签未知提交。
- `close()` 停止接纳，取消并等待操作，再释放密钥、credential 和数据库所有者。
  close/logout/清缓存不删除身份。组合不创建定时器、文档 Repo 或普通传输。

## 私密对话首次配置

已获准的个人设备可以通过可选的 `privateKeys` 接口调用 `initializePrivateSessions()`，
首次创建或接收用户密钥，按版本保存用本机公钥加密的原件。向获准的个人设备或可信机器
投递时单独调用 `deliverPrivateKeys(version, recipientDeviceId, kind)`。结果未知时传入相同参数重试。
当前版本尚未向本机投递时保持待领取状态。

`privateConversation(version, machineDeviceId, sessionId)` 从本机已安装的密钥打开初始分享代次，
无需查询最新版本或等待投递完成。调用方必须独立确认这三个标识。普通 `document()` 使用独立绑定。
现有对话不会自动转为私聊。支持私聊的机器由个人宿主调用 `preparePrivateConversation` 预留 ID。
`document` 根据 ID 分别派生控制钥和历史阅读钥。`privateDirectory` 只负责发现，读者须通过 `privateRole` 核验授权。
后台按工作区合并查询。分享操作先确认签名策略已提交，再按历史代次发阅读钥。中途失败可以重新加载后保存相同读者列表续传。
已安装的密钥不依赖这次刷新，离线时仍可继续写入。

## 封装 epoch

新文档、Meta 和 Flock 的 seal 在 core 内部选择当前已验证 epoch。
调用方的旧 epoch 只是提示。只有确实缺少当前 key 时，core 才可以用最新的、已安装且未被放弃的
较早 key 封装，并且只限本设备首次观察到新 epoch 后的十五分钟持久预算内；超过预算或没有预算记录时，
封装失败并等待重试（`key-update-required`）。
已封装旧帧和历史读取保持有效；高于已验证账本的 epoch 提示必须等待追赶后重试。

## 有界退休

owned host 和 session 的 `close()` 立即停止新工作，每个实际 drain 共用五秒等待预算。
超时返回 `PersonalCloseIncomplete`，附带窄 `owner`；保留完整失败，直到显式
`owner.awaitSettled()` 确认实际清理。`owner.settled()` 只报告 drain 是否结束，包含失败，
不证明关闭成功。超时不释放 Web Lock、不清理仍被原生借用的缓冲、不删除身份，也不
放行替换交接。

消费方 Scope 使用同一有界关闭。受控 owner 在消费方退出后继续持有整个端口 Layer、
原生操作及资源 Scope。并发调用共用 drain；元数据创建与原生工作分别协调。替换先排空全部匹配的 owned
reader，再调用已提供的外部 owner drain，之后才执行既有原子身份切换。已关闭句柄
不会复活。晚到结算成功后，再次 `close()` 可确认完成。在确认关闭前，runtime 必须保留
该绑定的条目，不能因一个等待者超时就换新 owner。

`makePersonalDeviceHost()` 保留为底层 scoped 实际 drain 构造器。产品/runtime 和
移动端原生组合必须使用 owned 构造器；借入的外部端口须活到确认退休之后。runtime
bridge 的采用由 [#2075](https://github.com/LodyAI/Lody/issues/2075) 跟踪。此入口不激活
产品传输，也不证明原生移动端实现通过验收。

## 共享 platform runtime

`makePersonalWorkspaceRuntime(options)` 在应用 Scope 中，为固定账号/工作区/genesis
创建既有 `E2eeWorkspaceRuntime`。应用提供拥有完整资源的 host Layer、当前账号、
本地保留的 offer/原件行读取端口和 Effect 执行入口；包内不启动 Effect runtime，
也没有默认后端或产品选择器。host 独立核对同一 scope。可选创建回调必须是真实的
创建 host；仅配对的组合明确返回 unsupported。

runtime open 仅取得控制 reader：只重开 ready 的既有身份，重验审批并报告真实密钥
可用性，不准备缺失身份。共享 RuntimeProvider 只有在 hasCurrentKey 或获准 writeEpoch
存在时才开受保护正文；晚到的保留 epoch 也能唤醒同一路径。正文、RPC 和 token 保留
各自的权限/epoch 核对。独立密钥故障不封闭账本；导出的原件摘要和绝对位置必须出现于
真实 view。远端分页只能确认既有已验签 feed，不能另建信任缓存或直接推进游标。

`PersonalHostPlatform.contentToken` 在已批准的 session 内接收完整绑定和设备 credential，
产品只取得专用短期正文/附件 grant；拒绝 token 和 RPC-only 参数原样传递。
RPC 方法只在真实原件 store 存在时出现。可选 machineSharing 在固定身份/scope、已验证
账本源和 installed-key history 上构建 PersonalMachineSharing Layer；真实策略 owner 负责
既有密码、持久原件、generation pin 和 freshness。缺失时不暴露两个共享方法，不用空
handler 宣称其他审批/产品通道已支持。管理沿用原件提交、refresh 和 ACK。所有者移除成员时
在同一条记录中发布下一代密钥，随后立即由发布会话在后台向剩余设备的邮箱投递。
管理员移除成员后需另行更新密钥。换代先恢复原有候选。

每次 open 返回 readerOwner，关闭该租约不影响其他 reader。可选
readerLeases: preallocated-v1 接受 open 第四个参数中的唯一调用标签，provider 可在首次
原生获取返回前关闭自己的请求。已关闭的排队标签不能发布，关闭它也不能退休其他 opener 或
既有 reader；旧桌面 host 保留原 API，不宣称支持该可选能力。最后一个 reader 立即停止
接纳；并发关闭共享 owned drain。未完成关闭保留 entry 和完整恢复失败，重开先确认实际
结束。首次获取过程中关闭会退休整个绑定 host；观察到账号改变也永久退休该组合，恢复
账号不会复活旧句柄。应用只能在旧 owner 确认结束后新建组合。父 Scope 使用 owned host
的有界关闭并保留未结算工作。
正文副本在交给执行器前就拥有清理责任，覆盖已退役执行器和失败的应用 Layer。程序进入后
接管清理；调用者被拒绝不提前清零原生工作仍借用的缓冲。已由入口清理的副本拒绝延迟执行。

共享内容桥只有一个实现 createE2eeContent，保留原桌面导入名。provider 同时启动 renderer
清理和 native fencing，不在等待同一正文操作后才调用有界 native close；失败租约保留以供
明确重试。只有重叠的 custody 绑定或 Repo 命名空间等待旧 owner，独立普通工作区保持
可用。设备身份替换仍须等待同一账号/工作区/genesis 的物理 writer。六个安全边界和浏览器/React 证据记录在 PR 中；
这里只提供可选工厂，不启用 Web/移动端产品入口，也不代表真机验收。
[#2075](https://github.com/LodyAI/Lody/issues/2075) 同时跟踪 owned close 与 bridge 采用。

## 审批、替换与失败

检查点审批从固定的锚点加入（[Spec](../../specs/e2ee/snapshot-join.zh.md)）；完整历史从独立 genesis
重放每个签名。保险库恢复保留第三种审批 `retained`：本设备在恢复过程中验证过的账本状态，绑定其
head、长度和 state digest；重开时核对该 digest，不再重放其中的签名。三者都必须准入完全相同的个人
签名/加密公钥及成员。受保护的 credential
包还认证不可变 offer pin。原始审批分页及其校验和只是待重放证据，不是权限。

控制页的连续性检查使用真实账本 view，包括其中已验证的前缀哈希。

`personalLedgerControl({ approval })` 通过注入的 `LedgerFeedStore`、
`LedgerPinStore`、`SubmissionJournal`、`LedgerLog`、`LedgerFeedSource`、
`WorkspaceScope` 组合持久 `LedgerFeed`。feed/pin 使用稳定数据库，提交槽按身份实例
独立。刷新有界，验证每条后缀后才持久化位置。本地重新验证的 feed 已包含审批检查点时，已安装的审批
可以离线重开；有效但较旧的前缀必须刷新，冲突的前缀被拒绝。feed 同时获得独立 pin 和数据源，
旧格式或损坏缓存仅在完整重放证明最高检查点后才能重建；身份、pin 和未决日志
保持不变，重建缓存不授予准入。

显式 `prepare(offer, true)` 准备受保护替换候选，旧指针保持 current。第二个未决候选
会被拒绝。替换打开要求该候选自己的新审批（上述任一种），以及成功的 pin/origin 验证；之后才
实际 `drainOld` 并按批准合同原子保留 retired 归档、切换 current。旧缓存标签或丢失的 KEK 不能授予信任。缺失、未知原件要求重新审批，不重建 KEK。

密钥流程延迟创建，与账本所有权独立。临时密钥/repair 失败可重试，不封住账本。
当前钥缺失时，状态与文档发送仍可在[封装预算](#封装-epoch)内选择有效且获准的保留 epoch；rotation 提示不
阻塞本已获准的发送。撤销、本地身份实例改变、回滚和错误作用域仍阻止密钥/RPC/正文
操作。已提交 epoch 的钥缺失时，先由 core receiver 验证并接收暂存原件；暂存不可用
仍允许 mailbox 接收。背书快照缺少发布原件时走 mailbox/history。core 保留并验证
receive/report/distribution 原件；共享有限维护流程只确认已观察到的业务终态，也会确认另一阶段失败时成功的兄弟阶段。没有明文降级。

管理换钥先检查本地是否已安装当前钥，再决定是否接收。暂存发布确认并安装后即可返回；
mailbox 分发随后在现有 session 下执行，记录失败，不重新打开已关闭的 reader。
自动配对若发现临时激活 reader 已关闭，会借用自己的 reader 检查和接收密钥，完成后只释放它。

加入中的设备在先前申请仍待审批时，可以改用另一个邀请。
`cancelPendingMemberJoin(workspaceId, expectedRequestId)` 先确认保留的申请就是页面看到的那个，
否则以 `conflict` 拒绝；随后请 relay 以 `cancelPending` 撤回它。只有 `cancelled` 回复才写入
终态 claim 收据，下一个邀请因此准备替换身份；`admitting` 或 `committed` 回复原样返回，先前的加入继续。

确认成员已被移除后，新邀请会创建独立的设备身份。旧申请的审批原件保留，无需向中继取消。
重试会复用新申请，只有账本验证新身份已获准加入后才会启用它。

## 后量子身份与持有证据

客户端身份保存四个包装原件：32 字节签名种子、Ed25519 传输种子、X-Wing 种子和设备凭证。
创建与配对时生成签名种子并派生 deviceId（formats-v1 §3.2）；托管绑定同时携带传输公钥与
deviceId，包装 AAD 绑定 deviceId。打开身份时把种子解包成作用域内的 `ledgerSigner`
（`openLedgerSigner`），用于签账本记录和持有证据，会话 Scope 关闭时擦除。

账本记录按 deviceId 指代设备。凭证绑定已是 v2（formats-v1 §15）：设备用 P-384 设备密钥签名，
并写明 deviceId。传输公钥与 deviceId 只通过已验证视图换算（`deviceTransportKey` 或当前设备条目的
`deviceId`）。

成员邀请已是 `version: 2`（formats-v1 §18.1）：`endorser` 为邀请设备的 deviceId，复合控制签名
覆盖 `MemberOfferBodyV2`，其中包含邀请人已验证的最新检查点。`verifyMemberOffer` 用已验证账本
为该 deviceId 记录的控制公钥验签。分享链接既不带签名也不带 genesis 记录；加入方从中继的邀请预览
取 genesis 记录，只经 `memberOfferWithGenesis` 使用，它要求记录哈希等于链接里的 `genesisHash`。
凭证绑定和账本起点都使用这份校验过的记录。

每次准入都携带新设备的账本外持有证据（formats-v1 §5），不再内嵌证明：

- 个人配对请求和远程机器材料携带 `deviceId` 与 `possess/v3` 证据；
  `verifyDevicePossession` 校验两个签名，并核对证据中密钥组的 deviceId、传输公钥和
  加密公钥与所声明的一致。
- 账号配对请求行为 `[genesis, possessionEvidence, credentialHash]`（formats-v1 §17.1）。
  批准方会话先按自己的成员身份校验每行证据再签名；批准消息写明 `approverDeviceId`，
  并以 `[genesis, admissionRecordHash]` 绑定每行的 v2 准入记录哈希（formats-v1 §17.2）。
  不再携带快照邀请：新设备从已验证的完整历史，或证明该准入记录的检查点加入，安装每个获批工作区。批准方只在这条原件确实位于
  已验证链上、且其设备仍是签名者所属成员的有效个人设备时，才把它写入批准行。如果该行的设备
  已经被准入（同一组密钥的旧请求过期或被替换），批准方先验证该行证据，再把仍然有效的原准入
  （`originalAccountAdmission`）重新交付，而不是再签一次；批准行随之写明该记录及其签名者。
  新设备在安装任何工作区之前，先要求首行准入记录的签名者就是 `approverDeviceId`，并在请求
  存续期间记住这份批准已核验，因此其余行的后续重试不再需要首个工作区。每次安装前，还要求该
  记录是仍然有效的个人设备 tag 4，准入的正是本次申请行的公钥组（必须是本设备保留的密钥），
  并属于本账号的成员身份；该行自己的持有证明也必须针对这个成员身份验证通过。
- 成员 key package 为 `version: 2`，是一个不带外层 hex 的 JSON 对象，携带
  `join-evidence/v1` 证据（formats-v1 §18.1）。

准入追加会收到该行的原始证据字节。

## 账号级配对流程

新宿主使用一次批量账本追加、一次携带本地 outbox 信封的发布，以及一次带实时信箱预览的领取。
新设备随后用一次批量请求读取各工作区历史。在账本稳定且历史只有一页时，
1–64 个工作区的流程需要 4 次请求；批准方须先刷新账本时为 5 次。打开工作区可能再发请求。
长历史、冲突与重试仍保留正常分页，可能需要更多请求。建议检查点相等只允许跳过刷新，不会推进本地 pin。
已验证请求只在有界内存中缓存并检查过期；每次签名仍重新验证 MAC。
批准方还会内联发布准入原件，但新设备不使用它：新设备按 MAC 认证的记录哈希，从自己已验证的账本取得准入记录。
KeyReceiver 仍验证每个预览信封并实际安装密钥。能力缺失、预览不可用或旧中继保留原来的读取和原件幂等投递。
中继不会获得任何密钥材料。

`@lody/e2ee-client/account-pairing` 是各宿主共用的账号级个人设备配对流程（[基础规范](../../specs/e2ee-foundations.zh.md#账号级个人设备配对owner-于-2026-11-01-批准)）。它负责标签和有效期检查、单次签名的接纳日志，以及本地终态。宿主需要提供四样东西：

- `AccountPairingStore`，保存持久状态，其中不含任何密钥或私钥；
- 中继；
- 按工作区的端口；
- 可选的 `diagnostics`。

配对密钥只保存在内存里。桌面端使用 SQLite 存储，浏览器端的存储见下文。身份保护方式由按工作区的端口决定，不在这个流程里决定。

`@lody/e2ee-client/account-pairing/browser` 提供浏览器端的组件：

- `makeIndexedDbAccountPairingStore` 为每个账号维护一个数据库。每次修改都要等事务完成后才返回；事务中止或超出存储配额时，状态不会前进。
- `makeAccountPairingTabOwnership` 与 `withAccountPairingTabOwnership` 通过 Web Locks 保证同一时间只有一个标签页负责该账号的配对，因为配对密钥只保存在那个标签页的内存里。其他标签页会收到 `pairing-elsewhere`；标签页关闭后锁会自动释放。

`@lody/e2ee-client/account-requester` 是便携宿主上新设备一侧的实现：

- **`AccountPairingIdentityHost`** 是按工作区的宿主端口。它负责以下几件事：
  - 根据 genesis 记录和成员身份，生成或复用该工作区的身份；
  - 报告未完成的按工作区配对；
  - 从已验证的完整历史安装（`acceptAccountHistory`）；
  - 可选地从检查点加入安装（`acceptAccountCheckpoint`）；带 `joinSource` 的宿主必须提供它：不能装入一个完整预取页的历史只能这样安装，缺少时以 `unsupported` 失败；
  - 可选地激活工作区。
- **`makePortableAccountPairingRequester`** 把这类宿主转换成共享流程需要的新设备端口：
  - 发出请求前，它校验完整历史，或在有 `joinSource` 时校验检查点加入，并找出本账号唯一的成员身份。有 `joinSource` 且本机没有保留身份时，它可能只检查 genesis 哈希，然后采用服务端提示或 genesis 创建者的成员身份；提示有误只会让持有证明失败，不会被固定下来。
  - 安装时始终验证账本。批准标签认证了准入记录的账本哈希；它找到这条记录，把记录的签名者当作背书者。
  - 遇到无关的待完成配对时，它报告 `pairing-journal-busy`，流程会把该工作区显示为 `blocked`。便携 host 目前从不报告这种情况：它的 `pendingPersonalJoin` 始终返回 `null`。
- **`makePortableAccountPairingApprover`** 是批准方一侧。在某个工作区有已打开、已接纳会话（`session.accountApproval`）的设备，可以在该工作区批准：
  - 在本地签名个人 `AdmitDevice`，不走网络；
  - 通过注入的账号认证 `appendRecord` 追加已记录的原件，并绑定新设备的凭据哈希，然后从已验证账本判定结果（已提交、已失效或尚未确定）；
  - 准入提交后，在后台启动会话现有的密钥轮次（`deliverKeys`），让新设备收到当前 epoch key。批准最多等首次尝试 400 毫秒就发布，也不会因它失败。中继支持时，批准方改为随批准发布预先准备的信封，只有未送达时才启动 `deliverKeys`。每次尝试以信箱证据（`keyDeliveryEvidence`）为准；未到 `delivered` 就按有界退避重试，重试前先刷新账本，最多 30 秒，因为信箱拒绝落后于它的发送者。每次尝试都重新取得会话，用完释放（退避期间不占用 reader）；会话属于另一台设备（换了账号）时结束；日志保存同一信封 id 和字节。流程结束时释放它列出的会话。`onKeyDelivery` 报告 `running`、`retrying`、`delivered` 或 `ended`；
  - 给中继用的设备访问凭据只留在这个组装内部。
- **`makeAccountE2eeRuntime`** 把账号级 `E2eeWorkspaceRuntime` 的调用分发到各工作区的运行时。它只暴露列出的方法，因此“按方法是否存在判断能力”的做法依然准确。

身份保护方式由各宿主的平台决定（`PersonalHostPlatform.protection`）。

## 用配对码自动配对

`./automatic-pairing` 负责一个十分钟有效、从某个工作区发起的请求。它请求账号列出的全部工作区，
并把发起的工作区标为主要工作区；如果另一工作区的旧请求停在 `upgrade-required`，则只请求发起的工作区。
新设备向自己的 host 要求一个带该截止时间、不带配对串的 `requester-shows` 账号配对请求，因此由 host 生成
128 位秘密，并在任何网络步骤前记录请求；页面显示得到的配对码，电脑还会把它显示为普通的
`lody://pair/…` 二维码。随后它向账号的其他设备公告该请求（账号、工作区、genesis、设备名、截止时间）。
公告只用于发现，绝不携带配对码。

用户也可以直接在设置里输入配对码并批准。宿主确认原 `lookupId` 对应的申请已加入发起请求的工作区后，
申请端会在后台把自己的公告标为已批准。即使通知发送失败、公告一直显示到过期，密钥接收仍会继续。

批准设备先验证自己保留的本地身份，再展示公告。在用户键入、粘贴或扫描新设备的配对码之前不签任何内容：
`verifyAutomaticPairingCode(id, code)` 让 host 用该码取回并认证请求，只有请求包含公告的工作区且截止时间
一致才接受（否则为 `pairing-code-mismatch`）。验证后的确认页列出可批准的工作区，
`approveAutomaticPairing(id, workspaceIds?)` 通过现有的请求/批准 HMAC 流程对该集合签名一次，公告的工作区
始终包含在内。它返回每个工作区的结果；如果请求在签名前已在别处结束，则返回 `null`。批准时不再重新检查请求：原生流程在签名前重新核对其 MAC 和有效期，重试时返回原来的完成回执，
而重新检查会错误地拒绝它。输错配对码不会结束任何东西：猜中 128 位码不可行，所以没有次数限制。

应用独立于正文 reader 持有这个协调器。离开页面或关闭询问会把请求保留在该 owner 中；切换账号或关闭应用
会释放它。host 重启会丢失只在内存中的秘密，需要新请求，但设备身份保留。回复丢失后的重试按截止时间找到同一个
保留请求；另一窗口的未决请求以 `pairing-elsewhere` 拒绝，不会被接管或替换。临时错误用原件重试。批准表示已验证的
准入；正文路由仍须打开 reader 并安装当前 key 后才能使用。中继的公开终态不能授予访问权。

`syncing` 也不是权限。请求在验证准入后，或因保留的个人 credential 而进入 `syncing`；收钥或状态因普通原因
（离线、超时、其他拒绝）失败时会继续重试，投递缓慢不会使它过期。只有应用注入的 `accessLoss` 识别器（产品的
`e2eeAccessLoss`）把 `status`、`open` 或收钥 `refresh` 的失败判定为本设备在该工作区的确切失权时，它才以
`revoked` 或 `removed` 结束。已完成（`joined`）的请求继续保留，但每次页面读取或开始都会再问一次 host 的
`status`，不做密钥轮次也不发请求；此时发现的确切失权会取代 `joined`，其他失败保留它。开始时首次 `status`
就报告确切失权的，直接显示失权，不再请求批准。该结果对这个请求是终态：过期、轮询、仍显示存在的 credential 和
迟到的 key 都不能把它变回准入，其他工作区不受影响。只有用户明确重新开始，才能让已撤销的设备再次配对，并且是不走
保留 credential 捷径的新请求；被移除的成员需要新邀请，重新开始只会重新验证。
本版本读不了的账本会以 `upgrade-required` 结束请求。

页面重新加载可能丢失自动请求，而原生账号 owner 仍持有之前的请求。恢复流程显示该请求的工作区名称和截止时间，
再要求单独确认才结束它。host 只有支持按确切 ID 取消时才公开 `lookupId`。恢复只取消所显示的那个原件，重新检查
是否已被替换；若另一窗口建了新请求，需要重新确认。已完成的准入保留。没有此能力的旧 host 需要更新，或改用现有的
手动方式；自动恢复从不调用不带范围的取消。退役的公告行自然过期；清理由服务端的索引清理负责，因此清理写入不可用
不会撤销原生取消，也不会阻止安全的新请求。

见[仅凭配对码批准的决定](../../.agents/notes/implemented/architecture/2026-11-01-e2ee-account-personal-pairing.zh.md#仅配对码批准2026-12-04)。

## 从保险库恢复

`prepareVaultRestore` 在一台对该工作区一无所知的设备上，从已解锁的保险库构建恢复计划。genesis 只来自认证过的
恢复包，平台端口在此之后才打开。随后 core 先验证账本、包内检查点和已提交的 epoch 承诺，再由 R 准入新设备。
[Spec](../../specs/e2ee/recovery-vault.zh.md)。

## 更换整个保险库

`replaceAccountVault` 先为每个工作区证明新的 R，再撤销任何旧 R，最后才让新保险库成为当前保险库。带
`compromised` 时先撤销旧 R，接受恢复能力出现空档。能证明本设备已失去访问权的工作区会被跳过。每一步都从自己的
日志恢复，因此可以安全重跑。`abandonVaultReplacement` 只能在发起更换的设备上放弃更换，`planVaultReplacement`
列出本设备无法处理的工作区。`recoverySubmitOriginal` 和 `recoveryFetchEnvelope` 把服务接到 core。
[Spec](../../specs/e2ee/recovery-vault.zh.md)。

## 恢复服务定位符

`recoveryServiceLocator`（`./recovery-locator`）把产品站点 URL 规范化为各宿主写入恢复文件、并传给
core 打开流程的 `serviceLocator`：即它的规范 origin，Lody Cloud 为 `https://lody.ai`，自托管为
`SITE_URL` 的 origin。必须是 HTTPS，仅环回主机允许 HTTP。缺失或不可用的 URL 返回 `null`，宿主以
`disabled` 拒绝恢复；后端部署 URL 或账号 ID 永远不是定位符。桌面端读取 `VITE_SITE_URL`，移动端读取
`VITE_SITE_URL` 并默认 Lody Cloud，Web 传入自身站点 origin，因此同一份文件三端都能打开。core 以
`locator-mismatch` 拒绝写着其他定位符的文件，宿主将其报告为 `e2ee_recovery_authentication`（文件不对的提示）。
[Spec](../../specs/e2ee/recovery-vault.zh.md#恢复材料与密文)。

## 浏览器通行密钥

`browserPasskeyPort` 用 `navigator.credentials` 实现平台通行密钥端口。它只报告浏览器的返回，不做任何判断：没有 PRF
的浏览器报告 `prfEnabled: false` 且没有结果，由 `passkey-unlock` 拒绝。只有
`PublicKeyCredential.getClientCapabilities()` 报告 `extension:prf` 时 `available()` 才为 true；仅有 WebAuthn 不够
（Safari 16.4–17.x 和较旧的 Firefox 会创建没有 PRF 的通行密钥），缺少该能力 API 或调用失败都算不可用。测试在
`lody.ai` origin 上用真实 Chromium 和 CDP 虚拟认证器运行，也覆盖替换后的能力报告。浏览器形态的宿主把它注入为恢复
引擎的 `passkey`；iOS 外壳则注入自己的原生端口（`apps/mobile-capacitor/src/e2ee/passkey.ts`）。

## 验证与限制

`pnpm --filter @lody/e2ee-client test` 检查固定证明和 credential 边界。
`test:browser` 使用真实 Chromium/WebKit 密码能力、Web Locks 和 IndexedDB，覆盖进程
重开、中断安装读回、未知 relay 结果、关闭、原子换身份、保留 epoch 发送、撤销和事务
故障。可移植 bundle 以 Safari 16.4 为编译目标且无 Node 依赖，不代表 iOS 16.4 真机、
原生插件、硬件或断电验收。IndexedDB `strict` 只是耐久提示。Web 按
[已批准 custody Spec](../../specs/e2ee/client-custody.zh.md) 信任页面下发代码使用私钥。
runtime 工厂是可选能力，其导出不启用任何产品组合。
[所有权理由](../../.agents/notes/implemented/architecture/2026-10-16-e2ee-core-service-architecture.zh.md#个人设备产品组合)。

自动请求从不替换另一窗口的未决原生请求。每个请求在准备身份前就固定发起它的工作区；自动取消和过期清理都带原来的
lookup ID，因此被拒绝或过时的窗口不能取消别的请求。用户明确的手动取消保持原有的账号级行为。

## 成员密钥投递

批准成员后，批准者把当前密钥发给该成员。第一次尝试只向新设备投递。只要邮箱没有送达证据，后续尝试会先刷新账本、
再执行完整密钥轮次，最多重试八次，间隔从 0.5 秒到 5 分钟。重试用尽、账本不再允许本设备发送，或 runtime 已退休时，
投递以 `failed` 结束，等待手动重试。更早会话留下的任务也显示为 `failed`，直到手动重试。任务保留在 core 的分发日志中，
因此本设备之后的任何密钥轮次也会发送它。

## 保险库接纳

host 的显式 `restoreRecovery` 命令先认证恢复包，再准备个人设备身份，核对钉住的
创世与账号成员身份，沿用 R 接纳和持久原件。它重放签名历史，通过原有
`InstalledEpochKeys` 承诺、保护与读回边界安装恢复出的不透明密钥。安装失败后沿用
同一身份重试，不返回签名器、私钥、R 或 V。应用负责保险库会话、传输、账号守卫、
入口 pin 和产品启用；恢复仍须显式选择，打开既有身份不会触发恢复。当前信封缺失或无效时，可以通过可用的最高
已提交密钥及其已验证历史恢复；epoch 零也允许在没有密钥的情况下完成认证准入。`partialEpochKey` 报告仍需修复或
放弃的较新密钥。治理准入不代表当前密钥就绪。在 R 提供当前密钥之前，恢复日志保持 `partial`；再次恢复会继续已准入的
身份，不会再次准入。epoch 零的投递仍在途中时保持 `Pending`。

已获准的会话提供显式 `setupRecovery`：签名和已安装密钥留在会话内部，
只有 core 的真实恢复测试通过才报告可恢复。同一组固定命令还可以撤销其他恢复设备
（`revokeOtherRecoveryDevices`）和本设备日志中的恢复设备（`abandonRecovery`）。设置推进账本后，其密钥维护读取
最新的已验证 epoch。恢复历史拒绝空页和不完整的页，并用完整签名历史核对首页声明的检查点。
`restoreRecovery` 可以接受原有的确切
offer，为仍有受保护设备身份、但工作区密钥丢失的设备补回密钥；包内 pin
仍须匹配。账号配对 offer（无论是保留的还是由恢复包派生的）始终通过账号身份恢复，因此中断的替换会继续，已验证历史显示
已撤销的身份会恢复为其替换身份。保留的普通 offer 若其身份在该历史中已失权，则以失权失败：调用方取消其 pin，再用账号
offer 恢复。

`personalRuntimeAccountRequester` 和 `personalRuntimeRecovery` 使用 runtime 原有 host 处理账号级配对和固定的恢复命令，
不会新建另一个 host，也不导出私钥。恢复设置借用已获准的会话，调用方完成后只释放自己的 reader。Web 可选的
`openBrowserRecovery(workspaceId)` 在用户确认这是自己的电脑后打开应用内界面，只有工作区就绪才返回 true。它从不发起
账号配对；由其他设备批准仍是单独的选择。

个人设备 session 的 `abandonEpoch(baseEpoch)` 调用同一 Owner 专属暂存发布流程；要求先声明能力 2，不依赖当前代钥。调用方负责证据展示与明确确认；原始记录重试和历史恢复沿用 core。

管理操作在签名前重新核对已验证账本：转让所有权要求对方有个人设备；移除最后一台个人设备要求
`{ confirmedRecoveryOnly: true }`。管理视图提供 `requiresRecoveryConfirmation` 供设备对话框使用；未确认的程序调用以
`recovery-only-confirmation-required` 失败。

## 远程 CLI 配对

可选的 `PersonalHostPlatform.remoteMachine` 为同一安装实例提供持久原件、
有超时和账号检查的中继调用，以及本地已验证账本记录。官方云端宿主通过
`remoteMachinePairing` 显式启用平台的四个方法。会话保留签名器、凭据和原生
操作的生命周期；配对流程独立串行，仅本地签名、存储、账本及密钥轮次借用
现有会话许可。网络中断后保留原签名重试。访客和失去权限的个人设备不能签名；
只有已验证准入后才交付密钥，终止取消会归档证据。见
[共享云端组装](../client-e2ee/README.md#remote-cli-machines)。
