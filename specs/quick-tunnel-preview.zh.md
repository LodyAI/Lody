# Quick Tunnel 预览

Status: draft
Translation: current

[English](quick-tunnel-preview.md)

用户可自行启动开发服务器，并在 Session Browser 提交 `localhost:5173`。
地址始终指向 Session 所属机器。回车即授权准确的 loopback origin，不启动
开发服务器，也不另弹确认框。启用远程预览的机器上，Session 发起者的活跃本机
Agent 上报有效地址后，会立即在后台创建远程入口，无需等待打开 Browser。
上报不等待隧道就绪；用户提前点击时加入已有创建任务。身份取自当前执行上下文，
不得使用上报字段或推断机器所有者。其他来源的上报只保存候选。输入过程和面板
挂载不会创建入口。

当前可见会话可在远程入口 active、且一次不续期的状态请求确认同一入口后，提前加载
上报的页面。需要远程预览能力和移动 iframe 时保留浏览上下文的支持；本机桌面浏览
不参与。客户端最多保留一个尚未打开的页面，使用候选的准确路径和查询，最多存活
两分钟。打开 Browser 接管同一个 iframe，包括仍在加载的页面，并保留常规控制鉴权
和健康检查。预加载不替换已有打开页面。会话、目标、入口变化、客户端进入后台和
卸载均取消准备，迟到结果不能重建页面。不新增轮询、自动重试、隧道创建或控制保活；
不支持的客户端继续按需加载。

预加载会在点击前执行应用 JavaScript 和 HTTP/WebSocket 请求。这些已鉴权的应用
请求可能延长隧道正常闲置期限，但未打开页面独立到期。iframe load 不保证应用已可
交互，浏览器调度也可能限制后台加载。

## 归属与访问

CLI 拥有目标绑定的 HTTP/WebSocket 代理、endpoint 凭据和 cloudflared 子进程。
本机浏览使用独立 loopback endpoint，不依赖云端；远端直接使用临时 Quick Tunnel，
不保留 Worker 网关、自定义传输协议、旧链接映射或回退路径。两类入口共享转发代码，
不共享凭据或监听端口。

Share 创建或复用该 Session 唯一的远端 endpoint，并复制干净的临时 Quick Tunnel URL
（`https://<random>.trycloudflare.com/...`）。持有链接的人无需登录 Lody 即可直接访问和
操作；远端 Web Quick Tunnel 不再附加单独的 URL capability token，而本机桌面代理与设备
预览隧道仍保留端点 token 鉴权。链接持有者不能创建、恢复或改变隧道目标；工作区成员通过
工作区 RPC 管理 Web 预览生命周期。

在 `previewControl` v2 下，常规远端 Web 预览的创建、状态查询与关闭直接走工作区 RPC，
不再执行 `machine/preview-control` 握手或 Convex 证明签发。带 `stopProcess: true`
的停服撤销、模拟器控制以及旧版 `previewControl` v1 daemon 仍保留 `machine/preview-control`
握手（客户端按机器缓存 runtime nonce）与签名控制证明。通用 `machine/status` 响应保持
不变，避免破坏旧客户端；不支持 `previewControl` v1 的机器明确要求升级，不回退旧 Preview。

仅允许精确 localhost 或 literal loopback 目标，请求始终绑定已授权 origin。
探测和实际转发使用同一 literal loopback 地址，保留已授权的 Host 与 TLS 身份；
环境中的 DNS 或 HTTP 代理设置不能改变本地目标流量的去向。
凭据不得进入开发服务器、Annotation 数据、日志或导航历史。撤销先使凭据失效，
关闭在途请求和 socket，再释放本产品拥有的资源。

HTTP/WS 转发仅将与已绑定 viewer origin 精确相等的 Origin 映射回已授权本地
origin，与 Host/Referer 转换保持一致。第三方、opaque 与缺失 Origin 原样保留，
应用跨站检查仍然生效。映射不能替代 endpoint 凭据，也不要求放宽开发服务器的
origin allowlist。

## 生命周期与 Browser

每个原生 connector 及其临时配置由轻量生命周期子进程持有。正常关闭或 CLI 的
私有 IPC 断开时释放这些资源，包括 CLI 被强制结束的情况。该子进程不轮询、
不自动重启，也不拥有开发服务器。关闭完成必须等待进程实际退出；清理失败
明确报错。不承诺生命周期子进程自身被强制结束后的回收。

远端状态为 `creating`、`active`、带原因的 `closed` 或 `failed`。公开访问代理内置
`/__lody_preview_health` 往返验证成功后才能 active，与可选 Annotation 独立且不触发
应用 SSR。错误保留原因，不自动替换隧道或静默切换传输；同一 Session 的创建与关闭串行
处理。前台 Browser 状态刷新与每分钟保活直接通过 HTTPS 请求 `/__lody_preview_health(?renew=1)`
验证公网可达性（旧版 daemon 回退 Machine RPC）；CLI `getStatus` 直接返回内存中的隧道
状态，不再阻塞于公网探测。代理成功转发的应用 4xx/5xx 不是隧道故障。只读探测不能续期，
也不能覆盖更新的 endpoint。

远端闲置超时为一小时。有效 HTTP 请求、应用 WS 数据和前台远端 Browser 的低频
控制保活可续期。探活、状态查询、无效请求、协议 ping/pong、隐藏面板及本机浏览
不续期。迟到请求不能复活过期入口；活动时间保留在 CLI 内存，不高频写共享文档。

Browser 用一个地址栏状态控件呈现连接状态，以不同图标和可访问名称区分状态；
点击后显示简短状态、本地/远端关系、相关诊断，以及适用的恢复或停止分享操作。
它保留以下必要事实：回车授权准确的 localhost 目标、持有链接的人可以访问分享
预览、远端分享闲置 1 小时后关闭。远端过期或失败时以原因和一键恢复按钮替代失效
内容，保留开发地址、路径与查询。恢复是新授权，加载新 endpoint，不重放应用操作。
恢复后说明分享链接已更新，并提供复制。机器离线或 Session 结束时说明无法恢复的
原因。关闭远端分享不影响本机浏览或用户开发服务器；面板卸载不关闭 endpoint。

## 边界与验证

Quick Tunnel 地址临时、无 SLA、上限为 200 个在途请求，且不支持 SSE；异常明确
呈现。cloudflared 使用产品管理的固定版本并校验完整性，不调用未知 PATH 二进制或
安装系统服务。不包含 iOS 模拟器。

应用 Cookie 在本地按 Session 和目标 origin 隔离、远程按端点隔离后，随 HTTP
和 WebSocket 请求转发。本地查看器按 Session 和目标使用独立、稳定的 localhost
子域；端点重建后名称保持稳定，凭证值仍重新生成。应用设置 Cookie 时，代理在
最后重新下发凭证，使 Chromium 配额紧张时优先淘汰应用 Cookie。Chromium 对每个
嵌入站点和分区的 Cookie 限额约为 10 KiB；这一结果不涵盖其他浏览器或 JavaScript
直接写入 Cookie。代理移除 Domain，
保留 Path 和过期属性，并强制 Secure、SameSite=None 和 Partitioned；端点凭证
Cookie 不会到达应用。这会放宽应用的 SameSite 防护：端点 token 和保留外来
Origin 不能替代应用的 CSRF 防护，仅依赖 SameSite 的应用需要额外检查。
Cookie 改名对通过 document.cookie 读写的应用脚本不透明，浏览器也不再按
__Host- 和 __Secure- 名称前缀执行限制；不保证 OAuth 或
所有浏览器兼容。本地查看器主机与已批准的开发目标分开；目标仍只能是回环地址。

实施进行中。验收需要 HTTP/WS 行为测试、确定性的闲置/取消测试、支持客户端的真实
iframe 鉴权、Browser 恢复测试、二进制生命周期验证，以及独立实网性能测量。
仅代理测试通过不代表整体完成。

证据：[CLI Preview](../apps/cli/src/preview/AGENTS.md)、
[Annotation 契约](preview-annotation-availability.zh.md)。

新分配路由的启动公网验证最多等待 90 秒，已连接路由的健康检查仍限于 5 秒。
DNS 发布等待是最多三秒、带渐进重试退避的优化，不要求本机与代理 DNS 结果一致。本机
持续返回不存在时，在原启动总期限内回退到公网 `/__lody_preview_health` 探测。
创建 RPC 的默认调用方为资源获取与启动预留 8 分钟。

启动时，短暂的网络或主机不可达错误在同一总期限内重试，不替换已注册的隧道。
公网 HTTP 连接尝试可用的地址族，保留配置的代理路由和 TLS 校验。永久证书或
鉴权错误仍立即失败；活跃入口的健康检查保持原有五秒上限和不重试行为。

同一 origin 的重复上报合并到正在准备的任务，或复用活跃入口。新 origin 替换旧的
准备任务；撤销和 Session 清理也会取消排队的准备任务。返回仍挂载的 Browser 时，
状态刷新保留已有页面；控制请求失败本身不会清空 viewer URL，只有权威的关闭/失败
状态会使其失效。解析当前地址时不卸载已有页面；导航到另一 origin 仍替换旧内容。
