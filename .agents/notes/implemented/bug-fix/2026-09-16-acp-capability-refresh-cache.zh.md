# 不再在每次重连时重复探测 ACP 能力

Status: implemented
Translation: current

[English](2026-09-16-acp-capability-refresh-cache.md)

## 摘要

在空闲机器上，`machine/acp-capabilities-refresh` 每天真实启停约 1700 次 ACP Agent 进程——
六个 config 每五分钟一轮，每次 0.8–7.1 秒——而每一次探测算出的能力条目，都与已经存好的那份
在 `capabilitySourceVersion` 未变的情况下完全一致。两个彼此独立的缺陷共同造成了它：机器侧
根本没有缓存命中路径；渲染端"只跑一遍"的闸门是一个布尔值，任何 abort 都会把它清掉，于是每
一次 presence 重连都会重新探测全部 agent config。现在机器在条目确实来自真实探测、其 source
version 恰等于当前启动输入会产生的版本、机器自己记录过（只在内存中，绝不写入同步文档）该条目
正是由包括环境变量在内的当前启动输入产生、且在 24 小时内被确认过时，直接用该条目回答；内容未变
的确认会在条目超过一半寿命后为其续期，因此稳定的条目不会在过期后变成永久 miss。启动期发现改为
按 config 记录完成情况，因此被打断的一遍重启后不会重复探测任何已回答的 config。显式探测——
设置页刷新、认证后校验、引导流程的 Provider 测试、provider setup——都设置新增的 `force` 标志，
并通过 `MachineMeta.protocolCapabilities` 协商，因为早于该字段的 daemon 会严格解析请求并把它
丢弃。剩余的不确定性在下文点明：渲染端那个布尔值为何始终没有 latch，无法仅凭机器侧日志确定，
因此修法选择在两种候选机制下都成立，而不依赖于知道答案。

## 日志实测

数据来自 `~/.lody/logs/2026-09-16.log.1`（02:11–10:29，一台机器、三个 workspace）与已轮转的
`2026-09-16.log.gz`：

- 755 次刷新请求、764 次 `[acp-startup] creating ACP client`、793 次 `Starting ACP client`。
  按小时分桶，ACP client 创建稳定在 72 次/小时——正好是六个 config 每五分钟一轮，也就是说稳态
  下除了能力刷新几乎没有别的。
- 126 个请求批次中有 104 个恰好包含六个请求，每批跨度 14–23 秒，批间间隔锁定在 300–302 秒。
- 每一批请求的都是同样的六个 config，顺序也相同：claude、pi-acp、opencode、grok、kimi、
  deepseek。

解码机器自己的 Flock 文档（`~/.lody/loro-repo/<workspaceId>/repo.sqlite3` 的 `flock_docs`
表中 `:mf:<machineId>` 那一行，用 `@loro-dev/flock-wasm` 读）在不给 App 加探针的前提下定位了
触发方：

- 该机器恰好有六条存活的 `agentConfig` 行，把它们的 id 排序得到的正是观测到的请求顺序。那就是
  `runStartupAcpCapabilitiesRefresh` 遍历的 `Object.values(getMachineFlockAgentConfigs(...))`
  ——完整的 config 列表。
- `acpCapability` 行在每一轮之间的 `sourceVersion` 完全相同（例如
  `builtin-claude-acp:0.70.0+agent-sdk:0.3.258+claude-code:2.1.258`），只有 `fetchedAt` 推进到
  最近一轮。每次探测都在重算它已经拥有的答案。

## 是哪个触发方，不是哪个

任务点了两个候选。Agent Role 重整 hook（`use-agent-role-schema-reconciliation.ts`）被它自己的
探测集合排除：该 workspace 下七个自有 Role 引用四个不同 config——claude、codex、deepseek、
grok——既产生不了观测到的 `pi-acp`/`opencode`/`kimi` 请求，也不会漏掉 `codex`。它解释的是那些
偶发、不在节拍上、且确实含 `codex` 的突发批次；这些现在由机器侧缓存直接回答，不起进程。

周期性的那一轮是 `runStartupAcpCapabilitiesRefresh`，由 presence 传输每 300 秒离开又回到
`synced` 驱动（机器自己的房间日志记录了同一个租约：`Loro presence room status: reconnecting`
→ `joined`，227 次）。两个结构性事实把"一遍启动扫描"变成了常驻循环：

- `scheduleAfterStartupNavigationCooldown` 算的是 `max(0, lastNavigationAt + cooldown - now)`。
  在没人操作的 App 里 `lastNavigationAt` 早已过去，于是 30 秒冷却退化为 0 毫秒，一次重连立刻
  开始一遍——与批次起点落在租约边界一秒内的观测吻合。
- `startupAcpCapabilitiesRefreshCompleted` 只在一遍未被 abort 地走到结尾时才置位，而 presence
  订阅的非 `synced` 分支会 abort 正在进行的那一遍，`.finally` 又把它重排。没有任何地方记录哪些
  config 已经回答过，因此每次重启都是一次完整重探。

**明确的界限：** 机器侧日志无法说明那个布尔值为何在八小时里始终没有 latch。剩下的两种解释都
要求 presence 在一遍（约 20 秒）进行中再次离开 `synced`——要么渲染端的租约边界发出了多于一次
状态跃迁，要么它在刷新后调用的 `resyncMachineFlockRows(requireRemoteSync: true)` 活过了那个
窗口（机器在每一批期间都记录了 `reason=acp-capability-update` 的
`Streams sync failed: internal_error` 与重试）。区分二者需要渲染端探针，而本地 composition
没有托管 presence 房间可供复现。因此修法不依赖答案：把完成情况记在 runtime 作用域的集合里之后，
被重新装填的那一遍就是空操作，无论它被装填多少次、也无论布尔值为何是 false。

## 机器侧缓存

`refreshMachineAcpCapabilitiesForConfig` 在既有的 in-flight 去重之前先查已持久化条目。命中要求
同时满足：期望 source version 可解析、在当前 `cacheVersion` 下 `sourceVersion` 完全相等、
`provenance: 'runtime'`、存在一条启动输入记录表明本进程是由当前输入写下该条目的（见下文）、
且年龄在 `ACP_CAPABILITY_REFRESH_CACHE_TTL_MS` 之内。该判定由
`@lody/shared` 的 `decideAcpCapabilityRefreshCache` 拥有，并给出每种 miss 的原因，机器会记录它。

### Machine Flock 写入量与混合版本

能力比较包含 `goalActions`。同一 source、相同选项结构保留已存 `currentValue` 默认值；
会话的模型、模式和推理强度不替换基线。先记录传入模型的选项声明，再保留旧基线。
模型指针复用同版本、仅当前值不同的结构行，无引用结构行会删除。新 source 或真实选项
变化仍写入新声明。

`['acpCapability', configId]` 保持完整，读取不需要拼接新键。当前 Flock 替换整份 JSON，
没有字段补丁，因此半个 TTL 续期和真实 `authMethods` 变化仍重写完整行。拆字段后继续镜像
完整旧行不会省字节；停止镜像会使旧 Web/CLI/Mobile 读取到过期的缓存时间或认证方式。
把选项、命令替换为引用同样会让旧读取方失去已理解的数据。提高 cache version 不能教会旧读取方拼接键。

未来拆键需要先部署读取方，明确最低读取版本后才能停止完整旧行，并使用绑定 source 的引用
和原子发布的代次。旧写入方必须继续使用旧格式，或者让其整行写入使新代次失效，避免旧的
拆分字段与新的完整行混用。本次只落地现有格式内去重，没有启动迁移，也不会压缩已有 Streams 历史。

配额行保持原格式。窗口集合及用量、账户范围、套餐、钱包不变时，仅重置时间相对持久化基线
偏差最多两秒则跳过写入，极短窗口使用更小容差。持久化基线避免连续小漂移无限掩盖真实变化。
空值切换、用量变化和跨周期重置正常写入。`machine-document-capabilities.test.ts` 检查真实
Flock 版本；共享 `machine-flock.test.ts` 覆盖结构复用与配额写入边界。这些测试不代表已安装
旧客户端或已部署传输的验收。

### 后续修复：降级条目永不命中缓存（2026-11-08，#2441）

此前只要版本、provenance、启动输入与寿命都吻合，缓存就会信任持久化条目——包括"探测本身成功但
Agent 声明了一个 model 类型 select configOption、选项数为零"这种病态结果（Devin 3000.11.3 在
`model_configs_v6` 缓存冷启动时返回 `options: []`，见 #2440）。这样的空模型列表一旦持久化，会在
条目整个寿命内应答所有刷新请求；同时 `getAcpCapabilityCacheEntryAuthority` 仍称其为
authoritative，于是 onboarding 和 Provider Settings 可能把模型选择器为空的 provider 显示为已
验证。

`getAcpCapabilityCacheStaleReason` 现在会在持久化 `configOptions` 显示空 model select 时以
`empty-model-catalog` miss——直接读行，不持久化任何 flag——因此该规则出现之前写入的行同样生效。
同一谓词也喂给 `getAcpCapabilityCacheEntryAuthority`：此类条目返回新增的 `degraded` 档位——所有
`=== 'authoritative'` 的验证检查（onboarding 状态、provider test、session fork、steer）都不再
接受它，而选择器构建把 `degraded` 当 `provisional` 处理，保留当前已选模型而不是渲染空列表。
agent config 弹窗与 onboarding provider test 还会把空目录显示为验证失败（带专门的原因文案），
而不是"passed"。此修复的早期版本持久化了 `modelsDegraded` flag、并在 `models` 非空时不判降级；
评审后两者都被移除——flag 完全可派生，且选择器直接渲染 select，`models` 有值并不能让空 select
可用。

开销分析：降级条目在每次非强制刷新时重探，直到自愈。强制请求本来就重探；自动的启动刷新按
config、按 runtime 生命周期做 latch，因此一个持续降级的 config 至多每次渲染端启动探一次。

写入现在也会在两条 CLI 的持久化行边界拒绝显式退化（空 model/mode/permission select 或全空
builtin 目录）以及同 source 的空覆盖，因此只有历史行会进入该 stale 状态。被拒绝的刷新会失败、
撤销缓存复用资格同时保留上次有效条目的启动身份，并在同一请求代次与启动身份约束下记录声明的
`authMethods`。

### 评审加固：启动身份、写入围栏与客户端兜底（2026-12-21）

第二轮评审发现了首版写入闸口周围的七条边界路径：

- 拒绝与缓存命中日志包含原始 `sourceVersion`，而 custom 命令可能把凭据写在其中。日志现在只包含
  config id 与 Agent 类型。
- 新建会话注入 Git 凭据环境变量使 Provider 启动看起来已过期，而首版快照早于私有 Agent 启动字段
  注入。`SessionManager` 现在在 `applyMachineAgentLaunch`/profile 冻结之后、Git 凭据环境变量注入
  之前触发快照 hook；能力回写在最终写入边界再次核对启动身份。
- 请求代次在缓存读取之后才分配，提交前不复查 Provider 启动身份，且 authMethods 写入在提交围栏
  之外。现在请求顺序在读取缓存前分配；去重键覆盖完整启动身份；已被取代的在途探测不会被更新的
  同输入请求复活；按 config 串行提交在最终写入边界同时核对最新探测顺序与当前启动身份，覆盖主行、
  `authMethods` 与启动指纹写入。Rust 本地刷新入口也传入已保存 config，使探测后同样复查配置变更。
- 退化拒绝删除了内存启动指纹，导致之后同 source 的合法极简目录永远过不了相对覆盖保护。现在
  上次有效条目的启动身份与复用资格分离：退化只撤销复用。只有启动身份真正变化的机器自有 Agent
  编辑才会在同一私有存储事务中清除该 Agent 过期的能力行与每模型行（发布时移除共享投影）；无变化
  保存、改名与重放操作都保留它们，删除跨重启保留。这些真实编辑还会撤销旧内存指纹并围栏在途探测，
  使旧指纹之后不能放行空目录覆盖新启动会话写入的健康行。这样覆盖 daemon 重启后发生的编辑，同时
  不持久化环境变量或任何派生值。
- 旧 daemon 仍可能返回 `success: true` 的退化目录，而 UI 行选择只保护绝对退化。UI 快照、
  overlay 与事件现在执行同样的同源相对空目录保护，允许更新的跨来源行替换旧来源；onboarding、
  配置弹窗、Provider 刷新 hook 与启动刷新在认定 Provider 已验证前都使用完整退化谓词。投影后的
  `custom:` 来源不再能证明 custom 启动；编辑校验要求精确命令匹配或重新测试。
- Rust 每模型探测在 engine 校验前剥离 model 选择器，导致空选择器证据丢失。现在先校验原始切换
  快照（model 选择器、choices 与目标 modelId，以及空 core select）再剥离；engine 仍兼容合法的
  空 stripped shape。
- Rust 拒绝退化目录时现在独立持久化投影后的登录方式（不含命令参数），保持旧目录、每模型行与
  `fetchedAt` 不变，并继续把目录退化与真实 `authRequired` 分开；Rust 共享行写入统一去掉登录参数，
  并按可信配置 `cliType` 把含 custom 命令或 override 路径的 `sourceVersion`（主行与每模型指针，
  含原始握手观测）投影成 TS 的非敏感形式；真实会话把启动解析器规范 `source_version` 与协议
  `ver_hint` 隔离。退化判定在来源投影前使用可信 runtime override 上下文，避免误拒合法极简 builtin
  override。
- Rust 探测指纹与记录时的私有存储 Provider 修订号绑定，待设置 Provider 配置也会分配持久化修订号
  并在启动身份变化时递增，使旧修订的指纹不能放行空目录覆盖新启动会话写入的健康行。Rust 探测按
  workspace/config 串行提交并带代次围栏、最终身份复核及与配置编辑共享的提交锁；主行、鉴权方式与
  每模型写入都在真实事务内验证预期（含待设置配置）修订号，覆盖 CAS 重试。启动身份变化的 Rust 编辑
  记录持久化的待清理标记，按完整键删除能力/每模型行，并在重放、读取或重启时补偿失败的共享清理；
  每次清理先获取目标配置的提交锁并重新确认标记，避免并发清理者删除刚写入的健康行。配置读取失败或
  已删除时跳过旧会话回写。
- `SessionManager` 在私有 Agent 启动字段冻结之后、Git 凭据 env 注入之前统一捕获并绑定冻结的
  Provider 启动快照，覆盖 create、resume、fork、fallback、replacement 与 restore 路径；被动每模型
  写入在最终写边界校验该快照，机器私有 Provider 缺少可验证快照时跳过回写。执行服务以成功返回的
  会话自身快照为准，不用失败尝试的早期快照覆盖它，并让启动能力回写使用同一身份。探测的异步能力
  写入/flush 返回后，刷新流程重新校验最新代次与启动身份，最后一次代次检查紧邻指纹更新，防止 flush
  期间的配置编辑被撤销的旧指纹恢复。
- Rust 相对覆盖保护两侧统一比较投影后的共享行来源，绝对退化判定仍用原始观测与可信 runtime
  override 上下文；新增 custom 与 override 连续两次写入且第二次为空目录的回归测试。

不显然的一点是如何算出"一次探测会打上的版本"。存下的版本是*启动器*产生的，对 managed builtin
还包含已安装的 runtime 版本（`builtin-kimi:0.36.0`），单靠
`getAcpCapabilitySourceVersion(input)` 复现不出来。因此
`resolveExpectedAcpCapabilitySourceVersion` 去读 `getRuntimeStatus()`——本地、不下载、不起
进程——并在 runtime 未安装时返回 `undefined`，因为拿内置的目标版本顶替，会让缓存条目活过一次
从未发生的安装。它同时镜像 `resolveManagedRuntimeForLaunch`：在 `updateAvailable` 时向更新
协调器入队。此前这个入队只能经由启动路径到达，而实践中恰恰是空闲期的能力刷新在发现 managed
runtime 更新。

rebase 到 main 带来了一个新的 managed builtin `pi`，穷举的 override 映射在考虑它之前编译失败
——这正是穷举声明的用意。Pi 没有替代二进制；它的 override 是扩展列表，启动器对此调用
`ensureCurrentRuntime`（先安装目标版本），而不是使用已安装的版本。因此当已安装版本不是目标版本
时，带扩展的 Pi 在解析器里返回 `undefined`，因为那并不是探测会启动的 runtime。

## 为未变的条目续期（评审更正）

评审发现第一版无法兑现它自己的承诺。`MachineDocument.updateAcpCapabilities` 在忽略
`fetchedAt` 的前提下比较新旧条目，相同则原样返回旧条目。这个跳过早于本改动就存在，在没人读
`fetchedAt` 时无害；一旦 TTL 依据它，内容从不变化的条目——常见情况——过期一次之后，此后每一个
非强制请求都会重新探测，永远如此，因为每次探测得到相同内容，`fetchedAt` 永远不动。它也证伪了
本记录自己的说法——新建会话会"免费"刷新条目：内容未变的会话上报也以完全相同的方式被跳过。

这个跳过有真实的理由：没有它，每次探测和每个新建会话都要付出一次 Flock 写入、flush 与 Machine
Flock 同步。现在写入方在已存条目年龄小于 `ACP_CAPABILITY_FETCH_TIME_RENEW_AFTER_MS` 时仍跳过
未变内容，超过之后则重写它——只为推进 `fetchedAt`。

取 TTL 的一半，是因为这是同时给出两项关键保证的取值。写入有界：无论会话启动多频繁、强制刷新多
频繁，未变条目每个 config 每 12 小时至多重写一次。免费刷新的说法也随之成立：一个每 12 小时至少
启动一次会话的 Agent，在首次探测确认命令预览和启动输入后，其条目会在过期前被续期。阈值取整个 TTL 也能同样约束
写入，却会让每 20 小时用一次的条目照样过期；取更小的值只会增加写入。过期后的探测总会续期，因为
过期条目必然已超过一半寿命。

### TTL 为何取 24 小时

TTL 限定未启动 Agent 自身配置的漂移，包括命令预览和模型权限。
`scheduleCreatedSessionCapabilityUpdate` 从真实会话确认模型和选项，并在超过一半寿命时续期。
实际命令现在归各 Session 所有；会话续期保留原有探测预览，因此条目持续续期时预览本身仍可能较旧，
设置页可以显式刷新它。[命令归属决策](2026-10-29-session-command-catalogs.zh.md)部分替代了本记录
将命令视为 Provider 共享能力的旧处理。对没人启动的 Agent 取更短的 TTL 收益很小：一小时在这台机器上约 144 次探测/天，一天约 6 次，两者都远低于实测的
约 1700 次。`fetchedAt` 落在未来算作新鲜而不是重探的理由，因为写方与读方用的是同一个服务器时钟，
负年龄意味着时钟调整。

## 环境变量编辑，以及为何记录只放在内存里（评审更正）

第一版还声称 override、env 与自定义命令的变化总会 miss。env 这一半是错的。
`serializeCustomAcpLaunchSpec` 只是 `command` 加 `args`；registry 版本是 `id@version`；builtin
中只有 DeepSeek 摘要了一个环境变量值，即它的 base URL。可 `fetchAcpCapabilities` 会把 config
环境变量合并进被启动的 Agent，token、endpoint 或账号的切换都可能改变它声明的模型与选项。于是
被编辑过的环境变量仍与已存的 `sourceVersion` 匹配，最长一天内都会拿到过期的能力。

硬约束在于环境变量的身份可以存放在哪里。能力条目存在 Machine Flock 文档中，该文档会同步上云；
`apps/cli/AGENTS.md` 已禁止把 API key 或其派生值放进缓存键：低熵 token 的摘要可被穷举还原，
按评审规则属于 secret leak。

选定方案：应答的 daemon 为每个 config 在进程内存的 map 中保存一份 SHA-256 指纹，覆盖探测启动时
用到的一切——与 in-flight 去重已在使用的同一序列化，含环境变量。只有探测会记录该身份；
新建会话不能确认独立于项目的命令预览。缓存命中要求身份与当前输入匹配，且条目包含已确认的
探测命令列表，包括明确的空列表。没有任何新内容被持久化、
同步或记录日志。做哈希只是为了不让这个长寿命的 map 再多持有一份环境变量明文。

代价是明确的：daemon 重启后 map 为空，每个 config 会先探测一次，之后才再次信任缓存。每个 daemon
生命周期就是寥寥几次探测——大致相当于本改动之前启动扫描本来就会做的——对比实测的每天约 1700 次。

两个替代方案，均否决：

- **在 `agentConfig` 行上加 revision 或更新时间，参与命中判定。** 该行没有这样的字段；加一个就是
  每个写入方都得采用的 schema 变更，而较旧的渲染端或 CLI 编辑时不会推进它，于是恰恰在混合版本
  运行期间缓存会保持过期。
- **在 config 被编辑时让能力条目失效。** 同样依赖写入方——每个客户端版本里的每条编辑路径都得
  记得这么做——漏掉一条就会在过期方向上静默失败。后续加固仍将该机器自有 config 的编辑（该机器
  唯一的 `controlMachineAgents` 写入路径）作为受控的第二层，因为它还能撤销过期的 UI 验证并解除重启后
  合法极简目录的锁死；内存指纹仍是跨客户端、跨版本的机制。

内存记录比较的是 daemon 即将用来启动的输入，因此无论是哪个客户端、哪个版本做的编辑，它都正确。
它也覆盖全部启动输入，因此是吸收而非重复了 DeepSeek endpoint 摘要。

## `force` 必须协商，而"省略"就是机制本身

本改动的第一版无条件发送 `force: true`，被评审抓到了。两条传输在机器侧都用严格 schema 解析，
因此早于该字段的 daemon 不会忽略它：

- **Machine RPC：** `handleRawRequest` 里 `LoroStreamsRpcRequestSchema.safeParse` 失败，只打一条
  warning 然后 **直接返回，不追加任何响应**。调用方看不到错误，只能等到客户端兜底超时——比被
  拒绝还糟。
- **本地 local control：** `LocalSessionControlRequestSchema` 是基于同一个严格的
  `MachineAcpCapabilitiesRefreshRequestSchema` 的判别联合，daemon 直接回 HTTP 400
  `invalid_request`。这条路径和远程一样重要，因为桌面应用与 CLI daemon 各自独立升级，任何一侧
  都可能是较新的那一侧。

对照 `4de83a57` 的改动前文件已确认：两个 schema 都是 `.strict()`，且都未声明 `force`。并在
zod 4.3.6 上实测确认：`.strict()` **即使该键的值是 `undefined` 也会拒绝**——这正是
`negotiatedAcpCapabilitiesRefreshForce` 返回可展开的 `{}` 而不是 `{ force: undefined }` 的原因。
"falsy force" 那种写法会以一种看起来已修好的形式把同一个 bug 发出去。

能力键是 `acpCapabilityRefreshCache`，版本 1，按 `packages/shared/AGENTS.md` 的要求与它的版本
常量和检查函数一起声明在 `machine-protocol-capabilities.ts`。有意用一个键覆盖两件事：不做缓存
的 daemon 恰好就是拒绝 `force` 的 daemon，拆成两个键只能造出一个不可能存在的状态。对所有调用方
而言退化都是空操作——这样的 daemon 本来总是探测，正是强制刷新想要的；而非强制的调用方拿到的就是
改动前的行为。

协商只发生在两处，区别在于哪些请求会跨越版本边界：

- `create-workspace-runtime.ts` 的 `requestMachineAcpCapabilitiesRefresh`，两条 plane 都经过的
  单一收窄点，因此渲染端各调用方继续照常传 `force: true`。
- `apps/cli/src/commands/agent-config.ts`，因为 CLI 二进制可能比它所派发的 daemon 更新。

CLI 的进程内调用方——`session-execution-service.ts` 里认证后的校验与
`provider-setup-manager.ts`——有意**不**协商：消息从未离开创建它的那个构建，在那里做能力检查
只可能与自己意见不一致。

## 全部调用方，以及各自是否 force

| 调用方                                            | 是否 force | 原因                                 |
| ------------------------------------------------- | ---------- | ------------------------------------ |
| `create-workspace-runtime.ts` 启动扫描            | 否         | 它要的就是缓存；被消除的正是这项开销 |
| `use-agent-role-schema-reconciliation.ts`         | 否         | 它对照的是当前条目，不关心是谁产生的 |
| `machine-agent-settings.tsx` 设置页刷新           | 是         | 有人改了启动输入之外的东西           |
| `providers-screen.tsx` 引导 Provider 测试         | 是         | 它存在就是为了证明 Agent 能启动      |
| `commands/agent-config.ts` `refresh-capabilities` | 是         | 与设置页同一意图；第一版漏掉了       |
| `session-execution-service.ts` 认证后             | 是         | 新凭据会改变权限授予                 |
| `provider-setup-manager.ts` 校验                  | 是         | 证明刚安装的 runtime 能启动          |

这是请求构造点的完整集合；该清查可用 `grep -rn "'machine/acp-capabilities-refresh'"` 过滤出
请求字面量来复现。

## builtin Agent 不能改用静态表

`STATIC_BUILTIN_ACP_CAPABILITIES` 针对第 4 项做过评估，并有意未采用。它自己的契约就这么写着——
"deliberately not a probe mode: machine capability refreshes should start the real ACP runtime"
——数据也支持这一点：它不带 `availableCommands`、`sessionFork`、`acknowledgedSteer` 与
`goalActions`，只要存在 runtime override 就返回 `undefined`，而它的模型列表是 Lody 自己写死的
常量，而非已安装 runtime 与用户账号实际提供的东西（`kimi` 与 `deepseek` 的模型列表本就是空）。
用它回答一次刷新会发布 `provenance` 不为 `'runtime'` 的条目，并悄悄降级会话能力。缓存一次真实
探测的结果能拿到同样的进程节省而不编造数据，所以本记录走的是后者。

## 考虑过的替代方案

- **给重连触发的每一遍加最小间隔。** 否决：那是一个掩盖真实缺陷的启发式下限，而根 `AGENTS.md`
  要求显式契约优先于隐藏兜底。按 config 记录完成情况直接陈述了意图中的契约。
- **只按 `cacheVersion` 与年龄做缓存键。** 否决：那样 runtime override 或改掉的
  `DEEPSEEK_HARNESS_BASE_URL` 会被一份描述了另一个二进制的条目回答。
- **让机器在时间窗内忽略重复请求，而不是回答它们。** 否决：调用方确实需要当前条目（Role 重整
  就需要），而拒绝回答会把一次廉价读变成错误路径。

## 验证与界限

行为覆盖见 [Spec](../../../../specs/acp-capability-refresh-cache.md) 中列出的测试；机器侧测试
断言的是"没有启动探测"，而不是某个 mock 被调用了几次；评审更正之后，这些测试经由内存 Flock 上
的真实 `MachineDocument` 运行，因此跳过/续期/覆盖的决定都是生产环境的决定。两处更正都做过消融：
关闭续期会让写入阈值测试和"过期、探测出相同内容、然后由缓存回答"测试失败；把启动输入一律视为
匹配会让环境变量编辑测试与重启测试失败。持久化行测试逐一检查每个 token、它的 SHA-256，以及其
`KEY=value` 对的 SHA-256，直到本代码库其他地方存储的 12 位十六进制前缀长度。协商测试把客户端实际发出的 payload 对照
一份**由当前 schema 派生**的上一代 schema（`.omit({ force: true })`）校验，因此该重建不会与实际
发布过的形态漂移，两条传输都覆盖。

未验证：在运行中的桌面构建上的端到端效果，因为复现 300 秒 presence 租约需要托管 presence 房间。
同样未被测试覆盖的是：`refresh-capabilities` 命令自身的调用点确实传了 `force`——驱动那个
Commander action 需要替换掉 `getAuthContextOrThrow`、`withWorkspaceManager`、
`listMachineMetasForWorkspace` 与 `dispatchLocalControl`，得到的断言会是关于这些 mock 而不是关于
行为。它所展开的那部分在协商测试里已按真实形态覆盖。对实测那台机器的稳态预期是每天六次
探测而非约 1700 次，但这是从缓存判定推出的预测，不是测量结果。

相关：[ACP capability cache compatibility](../../../../specs/acp-capability-cache-compatibility.md)
规定*读方*如何容忍来自其他版本的条目；本记录与其 Spec 规定机器何时可以用一份条目回答刷新。
