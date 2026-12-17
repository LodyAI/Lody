# 个人设备客户端 host

[English](README.md)

审批连续性：提供 `PersonalHostRemote.history` 的装配会在 claim 成功返回前，使用完整签名
原件补齐审批快照之前的证明。公开账本页存入现有按身份和配对 session 绑定的审批证据库；
每次重开都重新验签，并核对原快照的 head、数量和同位状态。审批原件、快照字节和 offset、
feed 与回滚 pin 均不改变。旧快照安装首次接入该能力时需要联网补证一次，之后可用保存的
证明离线重开。坏证明不保存，也不触发重置。未提供此可选能力的 host 保留既有快照合同。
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
身份、验证器和 installed/candidate protector。产品调用者拿不到私钥、credential
或通用签名能力。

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

## 封装 epoch

新文档、Meta 和 Flock 的 seal 在 core 内部选择当前已验证 epoch。
调用方的旧 epoch 只是提示；缺当前 key 时失败并等待重试，不生成新的旧 epoch 密文。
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
handler 宣称其他审批/产品通道已支持。管理沿用原件提交、refresh 和 ACK；移除成员使用
原子 remove-and-publish，换代先恢复原有候选。

每次 open 返回 readerOwner，关闭该租约不影响其他 reader。可选
readerLeases: preallocated-v1 接受 open 第四个参数中的唯一调用标签，provider 可在首次
原生获取返回前关闭自己的请求。已关闭的排队标签不能发布，也不能退休其他 opener 或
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
可用。设备身份替换仍须等待同一账号/工作区/genesis 的物理 writer。这里只提供可选工厂，不启用 Web/移动端产品入口，也不代表真机验收。
[#2075](https://github.com/LodyAI/Lody/issues/2075) 同时跟踪 owned close 与 bridge 采用。

## 审批、替换与失败

快照审批使用独立传入的 endorser 和固定 core 验证器；完整历史从独立 genesis
重放每个签名。二者都必须准入完全相同的个人签名/加密公钥及成员。受保护的 credential
包还认证不可变 offer pin。原始审批分页及其校验和只是待重放证据，不是权限。

`personalLedgerControl({ approval })` 通过注入的 `LedgerFeedStore`、
`LedgerPinStore`、`SubmissionJournal`、`LedgerLog`、`LedgerFeedSource`、
`WorkspaceScope` 组合持久 `LedgerFeed`。feed/pin 使用稳定数据库，提交槽按身份实例
独立。刷新有界，验证每条后缀后才持久化位置。feed 同时获得独立 pin 和数据源，
旧格式或损坏缓存仅在完整重放证明最高检查点后才能重建；身份、pin 和未决日志
保持不变，重建缓存不授予准入。

显式 `prepare(offer, true)` 准备受保护替换候选，旧指针保持 current。第二个未决候选
会被拒绝。替换打开要求桌面重新批准的完整历史，以及成功的 pin/origin 验证；之后才
实际 `drainOld` 并按批准合同原子保留 retired 归档、切换 current。host 在新审批原件中
保留首次快照 origin；冷重开从新签名完整历史重新限定其历史管理员、签名和状态。
旧缓存标签或丢失的 KEK 不能授予信任。缺失、未知原件要求重新审批，不重建 KEK。

密钥流程延迟创建，与账本所有权独立。临时密钥/repair 失败可重试，不封住账本。
当前钥缺失时，状态与文档发送仍可选择现有规则允许的保留 epoch；rotation 提示不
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

## 后量子身份与持有证据

客户端身份保存四个包装原件：32 字节签名种子、Ed25519 传输种子、X-Wing 种子和设备凭证。
创建与配对时生成签名种子并派生 deviceId（formats-v1 §3.2）；托管绑定同时携带传输公钥与
deviceId，包装 AAD 绑定 deviceId。打开身份时把种子解包成作用域内的 `ledgerSigner`
（`openLedgerSigner`），用于签账本记录和持有证据，会话 Scope 关闭时擦除。

账本记录按 deviceId 指代设备。凭证绑定已是 v2（formats-v1 §15）：设备用 P-384 设备密钥签名，
并写明 deviceId。第 4 阶段之前，内容、信封、安装报告和机器共享仍使用传输公钥，两者只通过已验证视图换算（`deviceTransportKey` 或当前设备条目的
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
  不再携带快照邀请：新设备从已验证历史安装每个获批工作区。批准方只在这条原件确实位于
  已验证链上、且其设备仍是签名者所属成员的有效个人设备时，才把它写入批准行。如果该行的设备
  已经被准入（同一组密钥的旧请求过期或被替换），批准方先验证该行证据，再把仍然有效的原准入
  （`originalAccountAdmission`）重新交付，而不是再签一次；批准行随之写明该记录及其签名者。
  新设备在安装任何工作区之前，先要求首行准入记录的签名者就是 `approverDeviceId`，并在请求
  存续期间记住这份批准已核验，因此其余行的后续重试不再需要首个工作区。每次安装前，还要求该
  记录是仍然有效的个人设备 tag 4，准入的正是本次申请行的公钥组（必须是本设备保留的密钥），
  并属于本账号的成员身份；该行自己的持有证明也必须针对这个成员身份验证通过。
- 成员 key package 为 `version: 2`，是一个不带外层 hex 的 JSON 对象，携带
  `join-evidence/v1` 证据（formats-v1 §18.1）。

准入追加会收到该行的原始证据字节。目前还没有提交端口把它送到服务端，这一契约随账本 v2
的提交变更一起落地。

## 账号级配对流程

新宿主使用一次批量账本追加、一次携带本地 outbox 信封的发布，以及一次带实时信箱预览的领取。
成员身份的审批者仍须完整历史验证，但历史也批量读取。在账本稳定且历史只有一页时，
1–64 个工作区的审批到当前密钥安装需要 3 次请求；需要完整历史时为 4 次。
长历史、冲突与重试仍保留正常分页，可能需要更多请求。建议检查点相等只允许跳过刷新，不会推进本地 pin。
已验证请求只在有界内存中缓存并检查过期；每次签名仍重新验证 MAC。
内联准入原件必须匹配 MAC 认证的记录哈希及缓存中已验证的 genesis/成员，才可交给快照验收。
KeyReceiver 仍验证每个预览信封并实际安装密钥。能力缺失、预览不可用或旧中继保留原来的读取和原件幂等投递。
中继不会获得任何密钥材料。

`@lody/e2ee-client/account-pairing` 是各宿主共用的账号级个人设备配对流程（[基础规范](../../specs/e2ee-foundations.zh.md#账号级个人设备配对owner-于-2026-11-01-批准)）。它负责标签和有效期检查、单次签名的接纳日志，以及本地终态。宿主需要提供四样东西：

- `AccountPairingStore`，保存持久状态，其中不含任何密钥或私钥；
- 中继；
- 按工作区的端口；
- 可选的 `diagnostics`。

配对密钥只保存在内存里。桌面端使用 SQLite 存储，浏览器端的存储另行实现。身份保护方式由按工作区的端口决定，不在这个流程里决定。

`@lody/e2ee-client/account-pairing/browser` 提供浏览器端的组件：

- `makeIndexedDbAccountPairingStore` 为每个账号维护一个数据库。每次修改都要等事务完成后才返回；事务中止或超出存储配额时，状态不会前进。
- `makeAccountPairingTabOwnership` 与 `withAccountPairingTabOwnership` 通过 Web Locks 保证同一时间只有一个标签页负责该账号的配对，因为配对密钥只保存在那个标签页的内存里。其他标签页会收到 `pairing-elsewhere`；标签页关闭后锁会自动释放。

`@lody/e2ee-client/account-requester` 是便携宿主上新设备一侧的实现：

- **`AccountPairingIdentityHost`** 是按工作区的宿主端口。它负责以下几件事：
  - 根据已验证的 genesis 记录和成员身份，生成或复用该工作区的身份；
  - 报告未完成的按工作区配对；
  - 按给定的背书者安装快照邀请；
  - 可选地从已验证的完整历史安装（`acceptAccountHistory`，用于 Member 批准、不带邀请的行）；
  - 可选地激活工作区。
- **`makePortableAccountPairingRequester`** 把这类宿主转换成共享流程需要的新设备端口：
  - 它校验完整历史，并找出本账号唯一的成员身份。
  - 安装时，批准标签认证了准入记录的账本哈希；它找到这条记录，把记录的签名者当作背书者。
  - 遇到无关的待完成配对时，它报告 `pairing-journal-busy`，流程会把该工作区显示为 `blocked`。
- **`makePortableAccountPairingApprover`** 是批准方一侧。在某个工作区有已打开、已接纳会话（`session.accountApproval`）的设备，可以在该工作区批准：
  - 在本地签名个人 `AdmitDevice`，不走网络；
  - 通过注入的账号认证 `appendRecord` 追加已记录的原件，并绑定新设备的凭据哈希，然后从已验证账本判定结果（已提交、已失效或尚未确定）；
  - Owner 或 Admin 交付签名的快照邀请；Member 返回 `null`，批准行因此不带邀请，新设备改为验证完整历史；
  - 给中继用的设备访问凭据只留在这个组装内部。
- **`makeAccountE2eeRuntime`** 把账号级 `E2eeWorkspaceRuntime` 的调用分发到各工作区的运行时。它只暴露列出的方法，因此“按方法是否存在判断能力”的做法依然准确。

身份保护方式由各宿主的平台决定（`PersonalHostPlatform.protection`）。

## 恢复服务定位符

`recoveryServiceLocator`（`./recovery-locator`）把产品站点 URL 规范化为各宿主写入恢复文件、并传给
core 打开流程的 `serviceLocator`：即它的规范 origin，Lody Cloud 为 `https://lody.ai`，自托管为
`SITE_URL` 的 origin。必须是 HTTPS，仅环回主机允许 HTTP。缺失或不可用的 URL 返回 `null`，宿主以
`disabled` 拒绝恢复；后端部署 URL 或账号 ID 永远不是定位符。桌面端读取 `VITE_SITE_URL`，移动端读取
`VITE_SITE_URL` 并默认 Lody Cloud，Web 传入自身站点 origin，因此同一份文件三端都能打开。core 以
`locator-mismatch` 拒绝写着其他定位符的文件，宿主将其报告为 `e2ee_recovery_authentication`（文件不对的提示）。
[Spec](../../specs/e2ee/recovery-vault.zh.md#恢复材料与密文)。

## 验证与限制

`pnpm --filter @lody/e2ee-client test` 检查固定证明和 credential 边界。
`test:browser` 使用真实 Chromium/WebKit 密码能力、Web Locks 和 IndexedDB，覆盖进程
重开、中断安装读回、未知 relay 结果、关闭、原子换身份、保留 epoch 发送、撤销和事务
故障。可移植 bundle 以 Safari 16.4 为编译目标且无 Node 依赖，不代表 iOS 16.4 真机、
原生插件、硬件或断电验收。IndexedDB `strict` 只是耐久提示。Web 按
[已批准 custody Spec](../../specs/e2ee/client-custody.zh.md) 信任页面下发代码使用私钥。
runtime 工厂是可选能力，其导出不启用任何产品组合。
[所有权理由](../../.agents/notes/implemented/architecture/2026-10-16-e2ee-core-service-architecture.zh.md#个人设备产品组合)。

## 保险库接纳

host 的显式 `restoreRecovery` 命令先认证恢复包，再准备个人设备身份，核对钉住的
创世与账号成员身份，沿用 R 接纳和持久原件。它重放签名历史，通过原有
`InstalledEpochKeys` 承诺、保护与读回边界安装恢复出的不透明密钥。安装失败后沿用
同一身份重试，不返回签名器、私钥、R 或 V。应用负责保险库会话、传输、账号守卫、
入口 pin 和产品启用；恢复仍须显式选择，打开既有身份不会触发恢复。

已获准的会话提供显式 `setupRecovery`：签名和已安装密钥留在会话内部，
只有 core 的真实恢复测试通过才报告可恢复。`restoreRecovery` 可以接受原有
offer，为仍有受保护设备身份、但工作区密钥丢失的设备补回密钥；包内安全信息
仍须匹配，不替换设备身份。

`personalRuntimeAccountRequester` 使用 runtime 原有 host 处理账号级配对，
不会新建另一个所有者。平台可以通过可选的 `openBrowserUnlock` 提供隔离页面
入口；此时共用配对页要求用户先确认这是自己的电脑，再创建请求。原有的其他
设备批准入口仍保留，此回调不传递秘密。

个人设备 session 的 `abandonEpoch(baseEpoch)` 调用同一 Owner 专属暂存发布流程；要求先声明能力 2，不依赖当前代钥。调用方负责证据展示与明确确认；原始记录重试和历史恢复沿用 core。

## 远程 CLI 配对

可选的 `PersonalHostPlatform.remoteMachine` 为同一安装实例提供持久原件、
有超时和账号检查的中继调用，以及本地已验证账本记录。官方云端宿主通过
`remoteMachinePairing` 显式启用平台的四个方法。会话保留签名器、凭据和原生
操作的生命周期；配对流程独立串行，仅本地签名、存储、账本及密钥轮次借用
现有会话许可。网络中断后保留原签名重试。访客和失去权限的个人设备不能签名；
只有已验证准入后才交付密钥，终止取消会归档证据。见
[共享云端组装](../client-e2ee/README.md#remote-cli-machines)。
