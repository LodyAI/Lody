# Rust app-server 的恢复与数据归属

Status: proposed
Translation: current
PR: [#5539](https://github.com/LodyAI/Lody/pull/5539)

[English](2026-12-29-app-server-operation-recovery.md)

## 摘要

同一条连接既承载可重读的视图，也承载可能已经生效的命令。重放所有请求会重复执行，把所有状态交给窗口重建又会耗尽内存。建议由业务持有方查证提交结果，个人 Rust 服务按视口提供数据，独立包在受限环境中实现业务。以下决定可以分别评审。

- [操作恢复](../../../../specs/rust-app-server-protocol.zh.md)改变桌面成功与重试的含义，部分结果只能保留未知。
- [按需读取](../../../../specs/rust-app-server-views.zh.md)改变文档、索引、草稿和内存的归属，涉及三端的编辑响应与资源成本。
- [独立工作区插件](../../../../specs/workspace-plugins.zh.md)允许经过验证的外部版本承担 Today，改变静态分发的信任边界，需要单独决定是否允许安装和迁移。
- [Web 部署](../../../../specs/rust-app-server-protocol.zh.md#68-独立-web-的切换条件)可以先复用无特权 SDK。允许独立服务接手真实工作区还要决定浏览器能否保管身份、如何保障恢复和内存上限。

## 为什么要单独评审桌面协议

[Rust 架构](../../../../specs/unified-rust-engine-architecture.zh.md)划定了进程和角色。[发送约定](../../../../specs/session-files.zh.md)与[会话编排](../../../../specs/session-orchestration.zh.md)已经定义输入和委派的责任。仍需决定窗口能从回包得出什么结论，以及换连接后哪些工作可以重做。这会改变桌面调用方对成功、失败和重试的解释。具体提案见[桌面协议](../../../../specs/rust-app-server-protocol.zh.md)。

## 影响决定的历史

借鉴 Codex 将[方法、参数、回包和排序范围](https://github.com/openai/codex/blob/0a94398fa60c4fac0e7659e4213a0a36e613dd46/codex-rs/app-server-protocol/src/protocol/common.rs#L1086-L1108)放在一起的做法。其[重连约定](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/app-server/README.md#L61-L69)也明确补发有局限。Lody 的共享队列和可编辑文档各有恢复依据，连接序号无法代替它们。

- [移除旧生成器](https://github.com/LodyAI/Lody/commit/926dfbc7d378155e8ef77f004f376417c1b801a9)和收窄 UI 权限解决了不同问题。为业务方法保留一份可执行的类型定义，足以判断参数、结果与允许的角色。避免手工重写每个 Rust 类型、发布生成命令或复制三套客户端。调度只在确实会竞争的资源上定义，跨进程的业务归属仍由实际持有方判断。
- [Roost 输入接纳](https://github.com/LodyAI/Lody/pull/1546)让发送者可以先看到本地输入。旧的[发送日志](../../implemented/simplification/2026-09-29-remove-session-send-journal.zh.md)曾把上传中的临时数据生命周期扩散到退出、清缓存和每个窗口。沿用现有输入原件、历史回执和执行记录，避免为通用查重再存一份消息。查不到记录时只能报告未知。发送者仍可[停止本地投递](../../implemented/architecture/2026-10-13-backend-independent-send-acceptance.zh.md#L74-L76)。用内存存储和模拟的不可查询目标运行现有发送队列，后一条在取消前一直排队，取消后单独投递。释放本地顺序和撤销远端动作要分别确认。
- [撤回与切换引擎](https://github.com/LodyAI/Lody/pull/5334)暴露了本地修改和执行机观察时间不同的问题。执行机可能在前一轮自然结束时提取下一条，期间没有停止请求。窗口删除一行、同步成功或收到传输确认，都不足以证明执行机在取走之前已经撤回了该行。
- [桥接层流控](https://github.com/LodyAI/Lody/pull/5437)与[断线恢复](https://github.com/LodyAI/Lody/pull/5431)各有作用。移除整条连接的重放时仍需保留逐窗口流控、独立的控制容量和失效信号。文档可从已合入版本追赶，终端字节不能合并。给所有视图都加逐帧日志，或让每个文本片段都触发重新读页，都会拖慢常用路径。
- 按旧桥的方法名统一决定重试和退出等待，看似能少写一张动作表，却丢失了决定动作性质的信息。[iOS 的读集合](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Cloud/RustRuntimeBackend+Calls.swift#L5-L64)包含能[改名或移除机器](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Cloud/MachineSettingsCloud.swift#L19-L65)的入口。[Android 共享策略](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/runtime/rust/RustCloudRuntime.kt#L1556-L1573)可以回传新值却只改了缓存。因而按实际子动作声明副作用，在真实持有方划分完成条件。相同的边界也适用于读取。只有覆盖范围足够的证据才能决定默认账号、全部已读或结束进程，首屏和采样的缺行没有这种证明力。

## SDK 与服务各自复用什么

[桌面成员关系监听](../../../../packages/components/src/hooks/use-desktop-workspace-membership-sync.ts#L13-L45)会通知账号存储刷新，[云端适配](../../../../packages/components/src/providers/cloud-platform-api.ts#L285-L351)另管监听与登录状态。仅把 Convex 客户端搬进公共 SDK，会让每种显示环境继续接触账号凭据，并把同一账号的上游监听和页面绑在一起。建议由个人服务统一核验来源，SDK 只复用调用方的窗口、重连与确认逻辑。代价是服务要接管登录续期、跨窗口的上游订阅和后台任务的资源释放。

[会话分享](../../../../packages/components/src/providers/cloud-session-access.ts#L126-L153)和[密钥邮箱](../../../../packages/cloud-api/src/index.ts#L697-L705)能在账本头不变时更新。对仍在显示的单次结果，结束内容读取后也须保留范围核验。[普通会话权限](../../../../packages/cloud-api/src/index.ts#L1297-L1308)和[加密目录](../../../../packages/cloud-api/src/index.ts#L655-L657)的公开查询没有分页参数。若把第一页交给需要[完整权限集合](../../../../apps/cli-rs/crates/lody-client/src/desktop_workspace/access.rs#L1045-L1066)的调用方，其余行会被当成不可见。因此接管前要证明结果有界，或改用定点核验和一致分页。

[偏好赋值](../../../../packages/cloud-api/src/index.ts#L1143-L1155)没有条件版本，[取消结账](../../../../packages/cloud-api/src/index.ts#L1015-L1018)只指定工作区，[推送注销](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Notifications/PushRegistration.swift#L77-L108)只指定安装。仅依据这些公开参数无法确认某次写入或保证只取消旧目标。是否接管取决于各动作可验证的上游保证。

一次变化接一次补读会多一次往返。即使直接推数据，若等上一条确认后才推下一条，连续刷新仍受往返时间限制。[按窗口累计确认](../../../../specs/rust-app-server-views.zh.md#43-确认与恢复)让多个小变化可以同时在途。代价是 SDK 必须预留它们同时占用的内存，还要核对前一版的正文和游标。限制到已有行替换和末尾追加，让跨页重排仍由持有索引的服务完成。

[桥上的额度](../../../../apps/electron/src/main/app-server-bridge.ts#L897-L916)、SDK 已合入的版本和控件已取走的版本可能不同。慢控件丢掉中间回调后，最后一行更新无法代表整个窗口。[桌面编辑器](../../../../packages/components/src/components/today/editor/loro-lexical-binding.ts#L76-L105)能在同步写入时识别自身回显，[Android](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/today/TodayRowViews.kt#L555-L567)还会延迟提交。异步交付时，由服务给出本来源操作在该版本中的覆盖情况，可避免拿相同文字猜写入者。

## WebAssembly 的复用边界

目标复核使用 `2d75d17f10` 中 `apps/cli-rs` 的锁定依赖、`rustc 1.94.0-nightly (4fa80a5e7)` 和 `wasm32-unknown-unknown`。逐包执行 `cargo check --frozen`，另对下表五个库执行 `cargo build --frozen`。浏览器数据来自 `9e656287da` 在 macOS 上使用 Playwright 1.58.2 和合成输入的实验，两版 Rust 源码与锁文件相同。

| 验证范围 | 结果 |
| --- | --- |
| Rust 库 | `lody-app-protocol`、`lody-mobile-projection`、`lody-kernel`、`lody-ports` 和 `lody-wire` 构建通过。`lody-app` 在 `uuid` 的随机源选择处失败。`lody-core` 经 `lody-telemetry` 引入的 `tracing-appender` 依赖系统符号链接，同样失败 |
| 个人服务 | `lody-client` 以及默认配置和 `connected` 的 `lody-app-server` 都未通过目标检查。除 `getrandom` 外，继续收集错误可见 `mio`、`fd-lock` 和 `libsqlite3-sys` 等阻塞 |
| 浏览器运行 | 临时 Wasm 入口在 Chromium 145 和 WebKit 26 的专用 Worker 中调用现有握手状态机、20 行历史的页起点计算与轮次目标匹配。线性内存从 1,114,112 字节增至 1,179,648 字节，再重复 1,024 轮后大小不变。这只测了样例模块的线性内存 |
| 持久配置 | 两种浏览器重启后都能读回[浏览器私有文件](https://developer.mozilla.org/en-US/docs/Web/API/FileSystemSyncAccessHandle)中的一个字节。各测 8 轮双标签竞争。第一个 Worker 刷盘后仍持有文件和[互斥锁](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API)，第二个标签均无法立即取得同名锁。终止第一个 Worker 后，第二个标签均能取得锁并读回该字节 |
| 验证限制 | WebKit 临时上下文的存储探测失败。Firefox 启动超时，未取得结果。样例未运行拟议 SDK、完整服务、真实工作区接管或同步。单字节读回不能证明事务恢复或长期保留 |

[Rust 目标说明](https://doc.rust-lang.org/rustc/platform-support/wasm32-unknown-unknown.html)和 [Tokio 运行时限制](https://docs.rs/tokio/1.54.1/tokio/#wasm-support)解释了为什么要拆开宿主依赖。锁定的[文档引擎](https://github.com/loro-dev/loro-repo/blob/6d397d237cf6383a42e46e953d5c03c14a646c96/rust/crates/loro-repo-engine/Cargo.toml#L20-L35)本身也依赖原生网络和存储，换掉命令行入口仍不够。

[Worker 随时可能终止](https://developer.mozilla.org/en-US/docs/Web/API/Worker/terminate)。[网页信任边界](https://www.w3.org/TR/webcrypto/#security-considerations)也不会因编译语言改变。现有[个人保管](../../../../specs/e2ee/client-custody.zh.md)已说明同源代码的影响。因而将无特权 SDK 与独立宿主分开评审，不以一份能运行的 Wasm 文件推断密钥隔离或 128 MB 前端逻辑 达标。

[现行恢复密码实现](../../../../apps/cli-rs/crates/lody-client/src/e2ee_runtime/recovery_core.rs#L789-L797)使用[默认参数](../../../../specs/e2ee/recovery-vault.zh.md#L362)。单次占 64 MiB。即使放宽前端预算，也只能由能承载原参数的受信宿主处理。旧端还有[按请求保存的建库记录](../../../../packages/client-e2ee/src/creation.ts#L700-L715)，只枚举工作区会漏掉它。[浏览器写入锁](../../../../packages/e2ee-core/src/adapters/browser-custody/writer.ts#L91-L103)不可用时只说明未获锁，不能据此接管。

## 为什么让服务持有文档

[独立窗口](../../../../apps/electron/src/main/today-windows.ts#L125-L160)、[从会话追加](../../../../packages/components/src/lib/today/append-session-to-today.ts#L5-L24)和[无界面工具](../../../../apps/cli-rs/crates/entry/src/mcp_today.rs#L32-L76)都需要同一页。早期方案把完整快照或差量分段送给编辑器。它减少单帧字节，却仍要求界面能容纳整份文档、撤销栈、解密清单和重建临时区。[移动端回包](../../../../apps/cli-rs/crates/lody-mobile-uniffi/src/today.rs#L600-L648)也可能一次给出所有可见行。只虚拟化控件挡不住这些开销。

让个人服务统一管理查询、保管和写入的代价是轻端必须保持到它的连接。系统连接保护仍有端侧开销。直接把现有窗口协议放到网络上会同时暴露配对、签名或密钥处理入口。显示端只需看可见片段和发业务意图。确认一台显示器可以接收明文是一项额外信任决定。

[桌面电源事件](../../../../apps/electron/src/main/power-state-broadcast.ts#L30-L42)会把宿主锁屏和休眠归为同类。能否继续远程显示还取决于用户是否明确允许和个人保管是否仍可用。已有[网页保管](../../../../specs/e2ee/client-custody.zh.md)和[自助恢复](../../../../specs/e2ee/recovery-vault.zh.md)允许浏览器持钥。若要求所有界面都只显示，必须先证明替代入口能接住原工作区。此提案不批准停用现有恢复路径。

[早期方案](../../implemented/architecture/2026-12-14-code-collab-v3.zh.md#L20)允许会话阅读者看到共享目录里的未提交修改。[单会话分享](../../../../specs/session-access.zh.md)提案将这部分改为机主另行授权。客户端的[机主选路限制](../../../../apps/cli-rs/crates/lody-client/src/streams_remote_rpc/plain_reads.rs#L182-L188)无法改变旧执行机对读权的解释。签发方和执行机都能区分用途前，保留已获准的同步历史，停用依赖这项区分的远程读取。公开仓库不能证明托管服务实际签发了什么。

| 容易混淆的事实 | 已有证据和取舍 |
| --- | --- |
| 文档存在与日期登记 | [本地保存](https://github.com/loro-dev/loro-repo/blob/6d397d237cf6383a42e46e953d5c03c14a646c96/packages/loro-repo/src/internal/doc-manager.ts#L684-L701)可能自动登记文档存在。[日期观察](../../../../packages/components/src/providers/today-page-store-cache.ts#L144-L168)也接收存在性变化。迁移要验证点击空行不发布空日，并能找回只存了正文的页。把登记和保存合成一次调用仍然需要补登记 |
| 本地打开与远端追平 | [外部副本](https://github.com/loro-dev/loro-repo/blob/6d397d237cf6383a42e46e953d5c03c14a646c96/packages/loro-repo/src/index.ts#L451-L477)可以立即完成首次同步信号，[首次拉取](https://github.com/loro-dev/loro-repo/blob/6d397d237cf6383a42e46e953d5c03c14a646c96/rust/crates/loro-repo-client/src/namespace.rs#L644-L648)超时仍允许本地读。工作区在线也不能证明[历史页可以跳过](../../../../packages/components/src/components/today/today-day-section.tsx#L514-L523)。缺少证据时保持未确认 |
| 提交与恢复 | [引擎](https://github.com/loro-dev/loro-repo/blob/6d397d237cf6383a42e46e953d5c03c14a646c96/rust/crates/loro-repo-engine/src/server.rs#L6142-L6191)在存储提交后返回事务回执。[桌面层](../../../../apps/cli-rs/crates/lody-client/src/desktop_workspace/docs.rs#L681-L689)丢弃它，[手机](../../../../apps/cli-rs/crates/lody-client/src/today/manager.rs#L2220-L2239)等待队列标记。复用存储结果核对 Loro 版本，不能把事务号当作已合入的版本向量。跨日中断允许暂时重复，以免丢失唯一副本 |
| 会话已接纳与可以替换原文 | [桌面](../../../../packages/components/src/components/today/today-view.tsx#L1618-L1635)、[iOS](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Today/TodayStreamController.swift#L1365-L1386)和 [Android](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/today/TodayScreen.kt#L717-L736)会在创建回调或提交时回写。[接纳](../../../../packages/components/src/lib/session-submission.ts#L253-L265)时输入可能尚未写入。让 Today 随原输入保存回写所需的信息，不增加通用命令日志 |

原生应用都要合并离线快照，已有 [iOS 离线追加用例](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/apps/ios/tests/cloud/today-unsent-edits.test.mjs#L239-L293)可作参照。[Android 缓存](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/today/TodaySnapshotCache.kt#L97-L124)会淘汰旧页。合并旧文档与[提取后再插入](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/runtime/vendor/cloud-runtime/src/protocol/lody-shared/today-outline.ts#L1399-L1410)的结果要分别核对。后一种操作会丢掉提取时未保留的字段。

## 新插件实际会卡在哪里

[收窄扩展范围](https://github.com/LodyAI/Lody/commit/ba178567bc82608e045aefc1d28d40893e231c9b)移除了外部可执行包分发。下表把现有入口和一次性改造分开。首个插件可以和改造一起验证，但验证后应当能更换插件身份、包和数据格式，保持 Lody 二进制不变。

| 环节 | 现在能走到哪里 | 必须提前打通什么 |
| --- | --- | --- |
| 激活 | [客户端](../../../../packages/components/src/plugins/builtins/catalog.ts#L1-L7)和[执行端](../../../../apps/cli/src/plugins/internal/index.ts#L12-L21)静态导入。[页面和文件编辑器](../../../../packages/plugin-sdk/src/client.ts#L473-L489)可以注册 | 每个要支持的宿主先具备独立装载和停用能力，包括服务侧随包交付的编译资源。安装来源、签名、更新、回滚与隔离需另审。工作区数据不得授权加载代码 |
| 本地输入 | [文件编辑器](../../../../packages/plugin-sdk/src/client.ts#L256-L264)只得到单文件文本，[预览](../../../../packages/components/src/plugins/workspace-resources.ts#L98-L136)可能截断且不提供完整二进制 | 让用户选择根目录。受限句柄按需列举和读字节，遵守[根与路径约束](../../../../specs/code-collab-v3.zh.md#L77-L78)。不提供任意文件系统写入。纯协作工程无需这一步 |
| 工程数据 | [插件存储](../../../../packages/components/src/plugins/client-storage.ts#L8-L24)是本地键值库。[前端归属判定](../../../../packages/components/src/providers/create-workspace-runtime.ts#L883-L903)和 [Rust 校验](../../../../apps/cli-rs/crates/lody-client/src/desktop_workspace/docs.rs#L208-L214)都要认识文档类型 | 让读、观察和提交共用一种受权的插件文档目标，覆盖创建、离线重开、重新同步和卸载后保留。未经安装的另一台设备不能因此加载代码 |
| 图片、字体和 PDF | [包内资源 URL](../../../../packages/components/src/plugins/assets.ts#L16-L48)只在安装期有效。[Today](../../../../packages/shared/src/today-rich-node.ts#L34-L45)仅支持四种图片。[加密清单](../../../../packages/shared/src/today-asset-client.ts#L64-L82)含文件密钥 | 本地与云端各实现一次受限对象读写。宿主保管受保护的对象描述与解密材料，让新设备凭引用和工作区授权取回字节。Lody 托管的 R2 需要通用上传、读取和额度语义，不能借用会话临时附件的保留期 |
| Agent 工具 | [机器 SDK](../../../../packages/plugin-sdk/src/machine.ts#L150-L184)允许声明工具，其中 `service` 是启动回调。[当前 MCP](../../../../apps/cli/src/plugins/workflow/plugin-tool-mcp.ts#L38-L65)按名称分派，[Rust worker](../../../../apps/cli/src/plugins/rust-worker-mcp.ts#L145-L161)尚未开放工具的宿主调用 | 工具宿主注入带本轮用户、目标和实例授权的同一组数据能力。不要开放任意宿主命令。独立执行端必须单独安装和启用工具包 |

[受限的本地计算](../../../../specs/workspace-plugins.zh.md)让宿主能运行新编译器，同时不开放系统命令。普通分页允许淘汰旧版本，编译中若按最新内容补读就可能混入两版输入。因此只在计算期间保留指定版本，必要时承担暂存成本。服务重启后，重算比跨版本保存编译器内部状态简单，也不用为每种编译器定义恢复协议。

## 为什么不能先删掉来源

在 `821ddecef6` 用仓库的 [Today 大纲](../../../../packages/shared/src/today-outline.ts#L1704-L1779)和 `loro-crdt@1.21.1` 做了以下本地合成用例。

- 跨日移动一棵有父子两行的树。在来源页改一行无关待办，再在接收页单独撤销，导出并重开两份快照。两页当前状态都看不到原树，旧转发仍指向接收页。对照组未改动来源页，联动撤销后原树仍在。普通编辑仍可按页撤销，轮到移动时必须另外验证接收方。若只有删除同步到了云端，发起设备被撤销清库，单凭发起端持久化也保不住内容。
- 若另一端看到重复，删了接收页副本，发起者尚未收到这次删除，复核两个本地版本也能通过。合并重开后两边都看不到树，较早的来源版本仍能取回它。不能依赖历史恰好还在，必须让可还原的原件和来源删除一起保留。
- 在图片描述字段放入合成标记，提取片段可以看到它。移除图片再导出整个文档，最新状态没有标记，但重开快照并回到较早版本仍能读到。没有用真实密钥。因而导出与复制必须检查所有交付表示。不能只过滤最后一版可见行。

- 两端分别插行和插列，合并后同时首次编辑交叉格。两次调用都成功，合并重开只见一方输入。旧 Markdown 表格两端首次分别改不同格也复现了遗漏。对照组已有结构、修改不同单元格，双方结果都在。[单元格首次创建](../../../../packages/shared/src/today-table.ts#L117-L163)和[插入行列](../../../../packages/shared/src/today-table.ts#L184-L205)表明，只在插入时为已知行列创建子容器，不能保证交叉格唯一。一端改用 `ensureMergeableText`，另一端仍用现有入口，交换写入端后两组仍只看到一份输入。两端均用试验入口时看到了两份。这是特定版本的反例，不能根据单端升级宣称混写安全。

- 再以同一个旧节点为输入，让两个不同 peer 各自向一份新大纲插入同一行。两边都写了同一来源标记，合并重开却是一个标记、两行正文。只转换一次再同步则为一行。两笔独立的相同文字又必须保留两行，不能按文字消重。

这些用例只验证当前模型层的行为。没有证明线上出现过相同故障。保留数据格式带来的兼容绑定需要独立审查。持有者必须能从用户看不到的历史字段里分离敏感内容，无法分离时不能把房间交给包或写入普通备份。

## 有限验证和剩余成本

临时决策模型用固定身份、有限步骤和抽象字节额度检验双向分页、变更提示、显示授权、配置继承、跨日交接、更新接手和 Diff 短读。模拟同一快照下的过滤、并列键、空页及长字段。另用合成例子检查切号后的目录刷新、旧代可读但不能再写、不同动作的选集、迟到的认证步骤、写入后只补卡片以及预演后换包。另一个临时模型检查至多 10 步的推送、确认、补读与重开，覆盖不推送和 1、2、4 条在途额度。另测授权失效先于初值、切号后迟到的确认、跨页插入、同文回显、慢界面跳帧和 UTF-8 尾段移动。模拟同一账号用相同参数重开时，仅凭查询标识会让旧结果覆盖新值，按每次监听区分回调后通过。模拟多跳排队时，关闭抢在建立之前会残留订阅。撤回未发请求或保持同一观察内的顺序可避免残留，撤权仍能绕过阻塞。模型不执行存储、网络或密码操作。已有[发送测试](../../../../packages/components/tests/session-accepted-inputs.test.ts)和[反向请求测试](../../../../apps/cli-rs/bins/lody-app-server/tests/app_server_e2e/reverse_rpc_dispatch.rs)也只覆盖各自的当前路径。

这次没有验证实现延迟、Renderer 的 128 MB 前端逻辑峰值目标、真机系统密钥保管、平台安装许可或托管额度。实际成本包括服务侧的索引、持续同步、受保护的临时数据、文档峰值和编译隔离。若省去这些成本只能依赖客户端整包解密、在每页重扫全库或让插件处理原始密钥，就没有达到目标。
