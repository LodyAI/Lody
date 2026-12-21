# ACP 能力刷新缓存

Status: draft
Translation: current

[English](acp-capability-refresh-cache.md)

`machine/acp-capabilities-refresh` 请求询问某台机器上的 Agent 对外声明了什么能力。机器过去
只有一种回答方式：启动 Agent，取它的 `session/new` 响应，再把它关掉。在空闲机器上这是 Lody
最贵的一项周期性工作，而答案几乎从不与已经存好的那份不同。

## 机器的承诺

只有以下条件全部成立时，机器才用已持久化的能力条目回答：

- 该条目来自一次真实探测。
- 它的 `capabilitySourceVersion` 恰好等于当前启动输入会产生的版本。该版本标识的是二进制：ACP
  adapter 构建版本、实际安装的 managed runtime 版本、runtime override 路径或扩展集合、自定义
  启动命令。
- 机器自己记录过：该条目正是由当前这组启动输入产生的，**包括 config 的环境变量**。source
  version 承载不了这一点：对 custom 与 registry config，以及除 DeepSeek endpoint 之外的所有
  builtin，它根本不依赖环境变量，而 token 或 endpoint 的变化却可能改变 Agent 声明的能力。
- 该条目不是一次降级探测的结果。显式退化——选项数为零的 model、mode 或 permission select，
  或带静态目录的 builtin 回报 modes、models 与 configOptions 全空——绝不会覆盖已持久化的条目。
  机器在持久化行的写入边界拒绝该写入，整条保留旧条目，返回 `success: false`，在同一请求代次与
  启动身份约束下独立记录本次声明的 `authMethods`，并撤销缓存复用资格同时保留上次有效条目的
  启动身份，让下一次非强制刷新重新探测，而不是从旧内存命中。对于相同启动身份下的健康条目，
  完全为空的传入目录也会被拒绝；改变了 source 或启动输入身份时，合法的新结果可以替换它，合法的
  缩减（模型变少、移除 effort/fast 控件、在其它选项健康时省略 model 选择器）照常接受。历史退化
  行仍可经 `getAcpCapabilityDegradationReason` 从已存行本身派生为 `degraded`/stale，因此会在
  下次刷新时 miss 并自愈。同一个谓词也驱动 capability authority：此类条目是 `degraded` 而非
  `authoritative`，使验证流程（onboarding、provider test、agent config 验证）不会把不可用的
  provider 报告为已验证，同时让模型选择器回退到当前已选模型；完全塌缩的 builtin 行则仅以
  `provisional` 身份回退到静态选项用于展示，绝不作为已验证 authority。

任何启动输入的变化——二进制、override、命令或任一环境变量值——都会 miss。

这份启动输入记录有意只保存在应答机器的内存里。条目本身存在 Machine Flock 文档中，而该文档会
同步上云；环境变量值及其任何派生值都不得写入那里——低熵 token 的哈希可以被穷举还原。代价是：
机器重启后无法把已有条目归属到当前输入，因此每个 config 会先探测一次，之后才再次信任缓存。
作为受控的配置变更路径，只有启动身份真正变化的机器自有 Agent 编辑才会在同一私有存储事务中
清除该 Agent 过期的能力行与每模型行（并在发布时移除共享投影）；无变化保存、改名与重放操作都保留
它们，因此 daemon 重启前发生的合法极简目录变更不会被锁死。这类真实编辑还会撤销旧内存指纹并围栏
在途探测，使旧指纹之后不能放行空目录覆盖新启动会话写入的健康行。请求顺序在读取缓存前分配；
去重键覆盖完整启动身份；已被取代的在途探测不会被更新的同输入请求复活；主行、`authMethods` 与
启动指纹写入按 config 串行，并在最终写入边界同时复核最新代次与当前启动身份。新建会话的能力回写
与被动每模型写入都以成功返回的 `SessionManager` 会话自身拥有的启动快照为准，该快照在私有 Agent
启动字段冻结之后、Git 凭据注入之前捕获，覆盖 create、resume、fork、fallback、replacement 与
restore 路径；执行服务不得用失败尝试的旧快照覆盖它，每模型路径在写入前重新核对持久化配置，缺少
可验证启动快照时跳过被动回写。探测的异步能力写入完成后还会重新校验最新代次与启动身份，最后一次
代次检查紧邻内存指纹更新，防止写入期间的配置编辑被旧探测撤销。拒绝写入与缓存命中日志都不含带命令行
的原始 sourceVersion。

仍返回退化目录但 `success: true` 的旧 daemon 会由客户端在 onboarding、配置弹窗、Provider 刷新
hook 与启动刷新中用完整退化谓词拒绝（启动刷新保持可重试）。UI 快照、overlay 与增量行执行同一
同源相对空目录保护，同时允许更新的跨来源行替换旧来源；公开投影后的 `custom:` 来源不能证明
custom 启动，编辑校验要求精确命令匹配或重新测试。Rust 的每模型探测会先在原始结果上校验 model
选择器、有效 choices 与切换后的 modelId 再剥离选择器；Rust 共享行投影登录方式时去掉登录命令
参数，并按可信 Provider `cliType` 把含 custom 命令或 override 路径的 sourceVersion（含原始握手
观测）投影为非敏感形式；真实会话把启动解析器生成的规范 `source_version` 与协议协商的 `ver_hint`
隔离。拒绝退化探测时独立持久化该投影后的登录方式，保持旧目录、每模型行与 `fetchedAt` 不变；
绝对退化判定使用原始观测与可信 runtime override 上下文，相对同源覆盖保护则两侧统一比较投影后的
共享行形式。Rust 探测按 workspace/config 串行提交
并带代次围栏、最终配置复核及与配置编辑共享的提交锁；主行、鉴权方式与每模型写入都在真实写入事务
内验证预期 Provider 或待设置配置修订号并安全覆盖 CAS 重试。Runtime 探测指纹与记录时的 Provider
修订号绑定，旧修订的指纹不能放行空目录覆盖新启动会话写入的健康行。启动身份变化的 Rust 编辑会
持久化私有存储待清理标记，按完整键删除能力/每模型行，并在重放、读取或重启时补偿失败的共享清理；
每次清理先获取目标配置的提交锁并重新确认标记，避免并发清理者删除刚写入的健康行。配置读取失败或
已删除时跳过旧会话回写。

机器无法为之算出键的条目永不复用。若期望版本取决于机器在未被要求时拒绝做的工作——比如某个
managed runtime 尚未安装——机器会去探测，而不是猜一个它将会安装的版本。超过有限寿命的条目会被
重新探测，因为 Agent 的斜杠命令、子 Agent 与模型权限可能在 Agent 自己的配置里变化，而 Lody
看不到那里。

寿命从探测或新建会话最后一次确认该条目时算起，而不是从其内容最后一次变化时算起。写入方仍会
跳过重写未变的内容——每次写入都意味着一次 Flock 写入、flush 与同步——但只在条目年龄小于寿命
一半时跳过；超过之后，一次内容未变的确认也会为它续期。若不续期，内容从不变化的条目会在过期
一次之后，对此后每一个请求都 miss。

对调用方而言，缓存的答案与探测得到的答案无法区分：它带着同样的 modes、models、config options、
commands 与能力条目，客户端按同样的方式写入自己的 Machine Flock 行。

## 哪些路径仍必须启动 Agent

缓存是默认路径，不是唯一路径。请求可以设置 `force` 来要求一次真实探测，凡是由人或安装流程
发起的请求都这样做：

- 设置页里由人按下的刷新——它存在的前提正是此人改了 Lody 在启动输入里看不到的东西。
- `refresh-capabilities` CLI 命令——理由相同。
- 认证成功后的能力校验——此时要回答的是新凭据到底能不能用、账号现在授予了什么。
- 引导流程的 Provider 测试与 provider setup 的校验——它们存在就是为了证明 Lody 刚安装的
  runtime 真的能启动。

会用缓存回答的机器与认识 `force` 的机器是同一台机器，因此一个协商能力同时覆盖两者：客户端
只向声明了 `acpCapabilityRefreshCache` 的机器发送 `force`，其余情况完全省略该字段。省略本身
就是全部机制，而不是形式——不具备该能力的机器会严格解析这个请求，收到未声明字段会把它丢弃或
拒绝，强制刷新的调用方只会等到一个超时而不是一次刷新。而从未声明该能力的机器也本就没有缓存
可供退出，所以省略字段照样给了该调用方它要的那次探测。

在确实支持该字段的机器上，`force` 同样默认缺席，此时缺席意味着"你可以用缓存回答"。两条传输
以同样方式携带该字段，因为桌面应用与机器 daemon 各自独立升级，任何一侧都可能是较新的那一侧。

## 刷新不是定时任务

启动期的能力发现是每个客户端一遍，并且按 config 而不是按"一遍"来记账，因此一遍被打断后重启
——失去 presence 正是这种情况——不会重新探测已经回答过的 config。失败的 config 仍可重试。
客户端不得把重连变成周期性探测；本协议不提供任何刷新间隔。

## 证据

`packages/shared/tests/ai-capability-cache.test.ts`（复用、过期、版本不可知、provenance）、
`packages/shared/tests/local-session-control.test.ts` 与
`packages/loro-streams-rpc/tests/machine-rpc-server.test.ts`（两条传输上的 `force` 字段）、
`packages/shared/tests/machine-protocol-capabilities.test.ts` 与
`packages/loro-streams-rpc/tests/loro-streams-rpc.test.ts`（协商：把实际发出的 payload 对照
一份由当前 schema 派生出的上一代 schema 校验，两条传输都覆盖）、
`apps/cli/tests/session-execution-service.test.ts`，经由真实的 `MachineDocument`（命中缓存
不启动 Agent；override 变化、过期、环境变量编辑、重启与 `force` 都会启动；过期条目被探测出相同
内容后会再次由缓存回答；年轻条目不会被重写；持久化的行里不含任何环境变量值或摘要前缀）、
`apps/cli/src/lib/loro/machine-document-capabilities.test.ts`（续期阈值、拒绝退化覆盖与
每模型过滤）、`apps/cli/tests/agent-setting.test.ts`（期望版本等于启动会打上的
版本，且 managed runtime 缺失时不可得）、
`apps/cli/tests/session-execution-service-turns-part-2.test.ts`（退化探测失败、强制刷新失败
保留旧条目、请求代次与启动身份约束、陈旧探针去重、启动输入或配置变更后的合法极简目录、受约束的
authMethods 记录与历史行自愈）、`apps/cli/src/lib/machine-agent-store.test.ts`（私有存储配置
编辑只在启动身份变化时清理能力行，跨重放、重启与发布保持）与
`apps/cli/src/lib/loro/machine-document-capabilities.test.ts`（拒绝写入日志不泄露原始来源细节；
被动每模型写入拒绝已变更启动身份）、`packages/components/tests/use-machine-flock-rows.test.tsx`（同源
相对空目录与跨来源行；退化快照与增量事件保留健康行，显式删除仍生效）、
`packages/components/tests/startup-network-behavior.test.ts`（退化 `success: true` 不会被视为
已结算）、`packages/components/tests/agent-config-dialog.test.tsx`（投影后的 `custom:` 来源
不能证明验证）、`packages/components/tests/acp-selector-options.test.ts`（provisional 静态回退）
与 `packages/components/tests/startup-acp-capabilities-refresh.test.ts`（被打断的一遍不会重复
探测已回答的 config）。Rust 覆盖：`lody-agent` 能力探测测试（原始切换结果退化时不持久化）与握手假设测试（观测能力
使用启动解析器规范 source version 而非协议 `ver_hint`）、engine 数据面测试（拒绝写入、每模型过滤、
共享来源/鉴权投影、可信 override 判定、待设置配置修订号递增、修订号围栏写入与跨重启配置编辑清理）、
runtime `cloud_provider` 四步回归（旧修订指纹不能放行新会话健康行被空目录覆盖）以及 `acp_helpers`
测试；TS `SessionManager` 测试验证 Git env 注入前绑定冻结启动快照，被动每模型写入拒绝变更后的启动
身份或缺失快照，延迟 flush 期间编辑配置的竞态测试验证已撤销指纹不会被旧探测恢复。改动前的实测行为记录在
`.agents/notes/implemented/bug-fix/2026-09-16-acp-capability-refresh-cache.md`。
Draft 待人工评审；测试不构成批准。
