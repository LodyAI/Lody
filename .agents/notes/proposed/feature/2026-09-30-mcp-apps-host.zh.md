# 在 Lody 会话中托管 MCP Apps

Status: proposed
Translation: current

[English](2026-09-30-mcp-apps-host.md)

## 摘要

Codex 会把声明了 MCP Apps 界面（SEP-1865）的工具调用渲染成可交互的内嵌视图，而 Lody
只显示 "Ran mcp.…"。本提案让 MCP 连接留在 Agent 内：历史只保存一个小描述符，桌面端
通过 Machine RPC 按需向在线 Agent 获取应用的 HTML、工具输入与工具结果，并在沙箱
iframe 中展示。应用只能读取来源服务器的资源、调用其中对应用可见的工具。主要取舍是
视图依赖会话的 Agent 仍在运行，因此之后在没有 Agent 的情况下查看历史时应用显示为不可用；
远程机器信任查看者声称的身份，与 steer、goal 和回合派发相同。

## 决定

- **协商。** 只有真实会话客户端声明 `clientCapabilities._meta.lody.mcpApps`；能力探测
  与历史目录客户端从不渲染工具调用。适配器只在协商后发出 `tool_call._meta.lody.mcpApp`，
  Lody 只在 Agent 声明 `agentCapabilities._meta.lody.mcpApps` 时使用 `_lody/mcp_apps/*`。
- **延迟存储。** `history-apply` 保存 `toolCall.mcpApp = {server, tool, resourceUri,
  appName?}`（字符串不超过 2048 个字符，`resourceUri` 必须是 `ui://`）。无效描述符被忽略；
  过长应用名或其他 meta 字段只丢弃该字段；不带该 meta 的更新保留已存描述符。字段可选，
  旧文档依然有效，旧读取方会忽略它；HTML、输入和结果从不进入 CRDT。
- **传输。** 单个 Machine RPC `session/mcp-app`（本机或经 Streams）携带带判别字段的请求
  （`load`、`resource_read`、`tool_call`）和查看者的 `userId`；查看者未知时不发送请求。
  守护进程先校验机器访问权限，再用 Agent 自己的会话 id 转发。失败均有类型：`MCP_APP_UNAVAILABLE`、
  `MCP_APP_ACCESS_DENIED`、`MCP_APP_AGENT_ERROR`、`MCP_APP_RESPONSE_TOO_LARGE`
  （序列化 JSON 上限为 16 MiB 减 64 KiB：真实应用的 HTML 转义前为 7,091,831 字节，
  上限受守护进程 16 MiB 本地 IPC 响应上限约束）、`MCP_APP_REQUEST_TOO_LARGE`（工具调用的
  `arguments` 超过 1 MiB UTF-8 JSON）。旧守护进程拒绝该方法，客户端与超时一样报告为
  `MCP_APP_UNAVAILABLE`。
- **远程信任。** 经 Streams 时，声称的 `userId` 与 steer、goal 和 `session/dispatch-turn`
  一样被信任：workspace RPC 无法认证它，声称机器所有者时不经后端校验即放行。伪造它的
  workspace 成员本来就能以所有者身份发送回合，
  [会话访问 Spec](../../../../specs/session-access.zh.md) 接受了这一身份边界。应用请求的不同
  在于直接返回工具结果，且不留历史记录。加密 workspace 仍只在本机提供该方法
  （`E2EE_RPC_POLICIES`），结果像 steer 与 goal 的载荷一样以明文经过 Streams。
- **不启动 Agent。** 目标控制在没有 Agent 时会启动 Lody 拥有的回合；MCP Apps 不能这样
  做，否则打开历史就会拉起 Agent 进程。没有在线 Agent 时请求返回 `MCP_APP_UNAVAILABLE`。
- **作用域。** 每个请求都指明来源 `toolCallId`。适配器把资源读取和工具调用固定到该次
  调用的服务器，并拒绝 `_meta.ui.visibility` 不含 `"app"` 的工具。Codex 以
  `<connector>.<tool>` 列出并调用 `codex_apps` 工具，而应用 HTML 使用裸名称。
  `codex_apps` 在一个服务器上聚合多个连接器，因此应用给出的名称总在来源工具的连接器
  前缀内解析，并以带命名空间的名称转发；其他连接器的工具即使给出精确名称也会被拒绝。
- **沙箱。** 渲染端用 `credentialless`、`sandbox="allow-scripts"`（opaque origin）且无
  preload 的 frame 承载视图，CSP 由资源的 `_meta.ui.csp` 生成，缺省时默认拒绝。`connectDomains` 接受 `https://` 与
  `wss://` 来源，其余指令只接受 `https://`；明文 `http://` 与 `ws://` 一律丢弃。通配来源
  要求主机名含点，因此 `https://*.com` 无法放行整个公共后缀。OSS 桌面端不发起产品云请求。
- **视图沙箱。** 代理在写入应用文档前安装内存版 `localStorage`、`sessionStorage` 与
  `document.cookie`，使用它们的视图不会报 `SecurityError`，数据也不会落盘。不支持
  `_meta.ui.domain`：Lody 没有公网沙箱域名。
- **沙箱代理 scheme。** `srcdoc`、`blob:`、`data:` frame 会继承渲染端的 meta CSP，而它不含
  `'unsafe-inline'`；已在 Electron 39.5.1 与 Chromium 153 验证，应用的内联脚本无法运行。
  因此 frame 加载固定代理页 `lody-mcp-app://sandbox/`，其响应 CSP 是上限（`https:`，
  `connect-src` 另含 `wss:`）。
  渲染端在收到 `sandbox-proxy-ready`（SEP-1865 代理握手）后投递应用 HTML，代理替换自身
  文档；每个应用的策略作为 `<head>` 首个节点注入。渲染端 `frame-src` 在原有来源之外只
  放行该 scheme，因此 frame 无法跳转到任意 https 页面。Electron 只接受一次
  `registerSchemesAsPrivileged` 调用，因此该 scheme 并入已有注册；只有 Electron 渲染端会
  创建应用宿主。
- **配色。** 部分应用只依据 `prefers-color-scheme` 决定主题。真机 Dark 下（NowledgeMem），
  产品渲染端的媒体查询为深色，进程外沙箱 frame 内的却仍为浅色。当某窗口挂载了 MCP App
  frame 时（渲染端只报告首个挂载与最后一个卸载；导航、渲染进程退出或 contents 关闭同样
  停用），主进程在该窗口保持一个 DevTools 会话（`mcp-app-frame-theme.ts`），把 `nativeTheme`
  的值通过 `Emulation.setEmulatedMedia` 发给页面，并经仅限 iframe、不暂停的扁平化
  `Target.setAutoAttach` 发给每个进程外 frame，由 `syncNativeThemeWindows` 在主题变化时重发；
  ChatGPT 桌面端用同一调用为其 webview 设置配色。会话无法 attach 时 frame 保持 Chromium
  自身的值。卡片在激活命令发出后（最多等待一秒）设置 `src`，此时并不确认已生效：首帧为深色
  依赖于 Chromium 同步处理 `Target.setAutoAttach` 并把 frame 的模拟排队到提交时生效，
  `@LODY-MCPAPP-001` 断言首次读到深色以发现这一顺序的变化。提交前无法区分各 frame，因此
  该窗口其他进程外 frame（HTML 预览、Managed Preview）也得到进程内 frame 已有的值。frame
  元素背景透明并固定为 `color-scheme: light`，因为 frame 文档的实际配色方案与元素不一致时，
  Chromium 会在其后铺一层不透明 canvas：Dark 下 NowledgeMem（未声明配色方案）的空白处合成
  为 `rgb(255, 255, 255)`，设为 `light` 后为卡片底色 `rgb(19, 20, 22)`；`normal` 仍为白色。
  声明 `color-scheme: dark` 的视图会得到不透明的深色 canvas（未实测）。该场景把无背景合成
  应用的合成像素与卡片底色比对。
- **展示。** 已完成的调用显示 "Opened {app}" 并内联 frame；全屏把同一 frame 移入对话框
  （`moveBefore`，否则重新加载并重新握手）。失败的调用保留普通工具行；没有宿主、只读
  查看者或加载失败时显示应用不可用。应用调用是结果，从不折叠进活动分组。收起只隐藏
  frame，不卸载。
- **保留。** 卸载虚拟化的行会销毁 frame 及其中的全部应用状态，因此最近看到的三个带运行中视图的
  行在所属对话挂载期间保持挂载（`use-mcp-app-retention.ts`）。每行持有一个历史租约，因为被驱逐的
  轮次会变成占位行。滚动引擎本就为原生文本选择挂载任意额外行。上限为三，用于约束每个约 7 MB 的
  存活文档；第四个视图会驱逐最早的一个，滚回时重新加载。
- **宿主上下文。** 官方 SDK 校验 `ui/initialize` 与 `host-context-changed`，不匹配即断开，
  因此尺寸始终同时带宽度与高度约束，并省略需要完整工具定义的 `toolInfo`。工具输入与结果在
  `ui/notifications/initialized` 之后发送；每次 `sandbox-proxy-ready`（包括重新加载后）都会
  重新开始握手。组件测试用 SDK 的 schema 校验这些消息。

## 考虑过的方案

- 用 32 MiB LRU 跨重新挂载缓存加载结果，能省去对 Agent 的请求，但应用仍会重启：合成应用丢失了
  计数与内部滚动位置，第三个 7.1 MB 文档就已造成驱逐。像 Managed Preview 那样把 frame 停放在列表
  之外还能跨越会话切换，但停放的 frame 需要自己的 bridge、主题与工具调用归属。
- 把 HTML 与工具结果写入历史可以离线查看，但会把大体积、可能敏感的数据放进同步的 CRDT。
- 在远程请求像
  [远程 automation 控制](../../implemented/architecture/2026-10-30-remote-session-automation-control.zh.md)
  那样带上云端签发、目标机器验证的证明之前只在本机提供该方法，可以阻止成员伪造查看者，但他们
  本来就能以所有者身份发送回合；这只会去掉远程视图，并不能堵住那条路径。owner-session 信封
  无法认证调用者，因为其密钥由会话 id 派生。
- 在同一次 NowledgeMem 验证中，给 iframe 元素（加载前或后）或宿主根节点设置
  `color-scheme`，以及传入 `styles.variables`，frame 内的媒体查询都仍为浅色。在代理页中
  shim `matchMedia` 无法改变 CSS `@media` 规则。
- 由代理页向视图文档写入 `color-scheme: dark` 在 NowledgeMem 验证中同样能去掉白色 canvas，
  但会改动应用自身文档和 UA 默认样式，因此改为由宿主固定 frame 元素。
- 在 attach 时暂停每个 frame（`waitForDebuggerOnStart`），设好模拟后再恢复，可保证任何脚本
  运行前已有该值；但在 E2E 中沙箱 frame 一直空白，代理握手始终没有完成。
- 否决了每应用一个 origin 加 `allow-same-origin` 的方案。在 `credentialless` 下，Chromium
  （Electron 43.7.6）会把每次加载的 nonce 分区 storage 永久写入默认 session 的 LevelDB，
  `clearData` 与 `clearStorageData` 都删不掉；去掉 `credentialless` 则视图能看到默认
  session 的 cookie。持久的每应用 storage 需要独立的内存 session（`<webview>` partition），
  留待后续。
- 推迟了“等待模拟命令完成后 `setMcpAppFramesActive` 才返回，并把失败告知渲染端”的方案：
  现有的派发顺序已在 E2E 中保证首帧深色，失败只会让视图显示浅色，而该改动会引入必须避免
  与停用竞争的异步激活。若该场景的首帧断言开始失败，再重新评估。

## 限制

在原生子 Agent 子会话中，Codex 适配器不附加 `_meta.lody.mcpApp` 并拒绝 `_lody/mcp_apps/*`，
这些调用按普通工具行显示。视图要求运行过该工具的 Agent 仍在（Codex 重启后回退到
`thread/read`）。加密 workspace 中无法查看其他机器上会话的视图。视图运行在 opaque origin（`Origin: null`，无 IndexedDB 与 Cache
Storage）；Web Storage 与 cookie 只在单次加载内有效，且不是 `instanceof Storage`。未声明 `color-scheme`
的视图在 Dark 下仍使用浅色原生控件：Linux E2E 中滚动条与默认按钮为浅色。媒体模拟按页面以
最后写入为准：Playwright 客户端经 CDP 连接后，frame 读到浅色，断开后依旧，直到下一次 Lody 主题
变化。打开 DevTools 时也有同样读数，但那次可能量错了页面。被保留或收起的视图仍在运行，可以调用
工具。切换会话会卸载视图，之后只能从在线 Agent 重新加载。激活不确认模拟已生效；
命令延迟或失败时首帧为浅色，监听媒体查询 `change` 的应用会自行纠正。未验证：仅页面级模拟
是否能作用到该 frame；逐 frame 会话使结果不依赖于此。
