# 内部客户端扩展

[English](README.md)

扩展由产品维护并静态编译。`builtins/catalog.ts` 直接导入客户端定义；manifest 和机器 catalog 不构成代码加载授权。不提供第三方包安装、npm 分发、机器包同步、动态模块执行或公共 SDK 兼容承诺。

工作区宿主合并两类来源：编译进产品的客户端定义（InstaBox、Worktrees、Aqua、Inline Attachments、Pulse 和 Feedback Triage），以及经授权 RPC 读取的机器内部扩展 catalog（`instabox` 与 `feedback-triage`）。Manifest 可声明可选的 `author`（字符串或 `{ name, url?, official? }`）与 `stage`（`experimental | beta | internal | stable`）元数据。**设置 → 插件** 为每个客户端内置扩展提供按工作区持久化的宿主级 `Switch` 总开关（关闭即通过 `AbortSignal` 即时卸载），并通过详情弹窗承载各扩展的专属偏好与运行诊断。纯机器条目即使禁用也保留在设置中，但不执行客户端 registry。设置保留启用、禁用、配置、密钥及显式工作流授权。已启用且机主可见的条目向现有 Role 和 workflow catalog 提供提示词与 ACP provider 元数据，机器端注册的工具则经 `lody-plugin-tools` 注入会话（而非通过 `manifest.mcpServers` 发布）。授权仍经所属机器的业务 RPC；声明本身不授予权限。

声明的 `config` 以设置行呈现：`settings-fields.tsx` 用 `@lody/ui` 控件在设置页的 `CompactSection`/`CompactRow` 语法中绘制每个字段，自定义页面同样如此。扩展页面因此不会成为一套由裸标签和浏览器原生控件组成的第二设计语言。

打开开发者模式及 **Beta → 内部扩展** 后，在 **设置 → 插件 → Aqua** 点选 **Aqua Classic**。这是当前窗口的浅色预览，不会覆盖已保存的外观；再次点选、切回内置外观或关闭工作区都会还原。主题通过 `tokens.paint` 声明材质，宿主把它写到文档规定的 `--lody-paint-*` 根变量，组件 token 组据此读取，因此主题不会选中宿主 DOM，新组件也会自动继承材质。顶层 `styles` 仍只服务扩展自有标记，不用于主题。[Aqua 材质](builtins/aqua/index.ts) 移植自 [Igor Duca 的 Aqua registry](https://github.com/igorfelipeduca/aqua/tree/d72926188b9b7259bd513f1502ba8c75e60a09df)，保留其 [MIT 许可证](builtins/aqua/LICENSE)；材质契约与选择为何只留在当前窗口，见[主题材质决定](../../../../.agents/notes/implemented/feature/2026-12-15-theme-paint-tokens.zh.md)。

## 模块地图

| 模块                                                   | 职责                                                  |
| ------------------------------------------------------ | ----------------------------------------------------- |
| `builtins/`                                            | 编译进产品的客户端定义                                |
| `catalog-subscriber.tsx`                               | 工作区读取、机器 catalog 轮询与 workflow catalog 发布 |
| `workspace-catalog.ts`                                 | 授权机器元数据及控制、查询接口，不传输可执行代码      |
| `client-host-provider.tsx`                             | 工作区准入、catalog 协调与独立清理                    |
| `client-host.ts`                                       | 静态注册、查询失效、中止与可重试清理                  |
| `workspace-plugin-registry.ts` / `surface-factory.tsx` | 查询、命令、配置与界面扩展绑定                        |
| `workspace-client.ts` / `workspace-resources.ts`       | 可见工作区投影与授权资源读取                          |
| `shell-surfaces.tsx` / `plugin-route.tsx`              | 侧栏、screen、项目页、设置和 Session 面板             |
| `../components/settings/plugin-inspector.tsx`          | 内部扩展控制、生命周期与隔离诊断及工作流分享入口      |

## 生命周期与调用

注册绑定当前工作区准入。禁用、身份替换和关闭会中止注册。失败的清理继续由宿主持有以便重试；其他扩展独立清理，最终汇总错误。客户端资源来自编译输入，不下载 bundle。

机器查询和修改选择目标机器已启用条目的 catalog generation 和传输方式。离线返回 `machine_offline`，条目不可用或禁用返回 `not_found`，不会改发到其他机器。Worktrees 页面读取可见 Session 工作树，并调用现有授权项目 Git-state 接口，不要求 daemon 安装扩展。

Screen 使用 `/$workspaceName/p/$pluginId/$screenId`；`nav: "sidebar"` 同时提供侧栏和命令面板入口。项目页使用独立地址和切换器。Session 面板用 `?panel=<pluginId>:<panelId>` 打开，宽屏与会话并列，窄屏使用抽屉。`lody.screens.setParams` 更新当前 screen 查询参数。

用 `lody.files.registerEditor({ extensions: ['.excalidraw'], Component: CanvasEditor })` 注册文本编辑器。文件后缀匹配忽略大小写。原有查看器通过 `FileEditorProps` 传入 `session`、`path`、完整的 `text` 和 `active`。仅在提供 `onChange` 时可编辑，调用它并传入修改后的全文即可沿用宿主的保存流程。可预览的文本附件只读，`path` 为文件名。二进制、分页和截断内容保留原有查看器。预览开关可切回源码。

工作区级编辑器可通过 `lody.files.registerEditor({ extensions: ['.board'], icon: 'board.svg', Component: BoardEditor })` 指定文件图标。在 manifest 的 `assets` 中声明相对路径，并通过插件的资源读取函数提供文件内容。文件树、标签页和文件引用会显示匹配编辑器的图标。编辑器未提供图标或已停用时，使用内置图标。

离线界面优先使用 `lodyQueries`。`sessionSetAnnotation` 和 `projectSetAnnotation` 接受 `{ value }`，限制为 4 KiB UTF-8 JSON。宿主选择扩展命名空间；摘要通过 `annotations[pluginId]` 暴露值。

规范化的 workspace 读取由 [`workspace-client.ts`](workspace-client.ts) 接收工作区存储推送的每次变化，因此其 `refresh` 回调无需执行操作。

项目配置按机器、扩展和项目存入工作区 Flock，机器离线时仍可读缓存。加密写入要求当前工作区写权限，以及已验证的机主或项目共享授权。完整配置限制为 16 KiB UTF-8 JSON；拒绝写入保留旧值。机器失效修订号刷新已保留查询缓存，不重新注册静态代码。

显式声明 `unstable.rawState` 后，可通过 `lody.unstable.readSnapshot` 或 `useUnstableLodySnapshot` 读取白名单投影。结果是脱离原文档的深冻结 JSON，包括外壳在内最多 512 KiB；字段不受 SemVer 稳定性保证。未订阅时不会打开数据源，最后一个订阅者离开时释放它。[`raw-snapshots.ts`](raw-snapshots.ts) 在订阅时而非渲染时取得共享租约，因为多个消费者可能在任一挂载前完成渲染。数据源提交只将切片标记为待更新；读取外部存储时才开始生成快照。

- `workspace-state`：用 `path: [collection, key, ...fields]` 选取一个可见实体。集合包括 `sessions`、`projects`、`machines`、`roles`、`schedules` 和 `rateLimits`。本地项目和额度键分别是 `machineId:localProjectId` 和 `machineId:rateLimitEntryKey`。
- `project-state`：指定可见项目和非空字段路径。`session-meta` 选取单个可见 Session；只有创建它的插件能读到 `businessKey`。
- `session-transcript`：指定 1–100 个 `turnIds`，或用 1–100 的 `limit` 读取最近窗口，不能同时指定。宿主只读取对应历史记录。

`composer.beforeSend` 接收个人设备上已展开的执行文本，包括适用的首轮 Agent Config、Role 与 skill 指令。用户确认最终替换文本；Escape、拒绝、超时或扩展卸载会停止发送。定时消息签署 schedule declaration，而非提交成员输入。

`composer.inlineAttachments.configure` 在开启 **Beta → 内部扩展** 且在 **设置 → 插件** 中手动打开 **Inline Attachments**（默认关闭）后，启用输入框段落内的内联附件定位芯片；偏好设置位于 **设置 → 插件 → Inline Attachments**（`enabled`、`autoInsert`、`chipDetail`、`atMenuMode`），禁用扩展或关闭内部扩展时随 `AbortSignal` 即时回退为原有无位置附件行为。

`builtins/pulse`（默认关闭，需在 **设置 → 插件** 中手动开启）贡献 `/$workspaceName/p/pulse/overview` 可观测性页面（周期复盘与设置体检、跨机器活跃运行编排树、单会话 Trace 瀑布流）、可选的侧栏顶部入口及会话顶栏 Trace 抽屉，基于受并发上限约束的 `lodyQueries` 本地读取；偏好设置位于 **设置 → 插件 → Pulse**（`showSidebarEntry`、`showSessionHeaderAction`、`defaultRange`、`sampleLimit`）。复盘的轮次采样按 `turnId` 合并多次拉取的页并抑制活跃会话的重验证，见[采样合并决策](../../../../.agents/notes/implemented/bug-fix/2026-12-29-pulse-sampler-turn-merge.zh.md)。

`builtins/feedback-triage`（默认关闭，需在 **设置 → 插件** 同时启用客户端与目标机器侧）贡献 `/$workspaceName/p/feedback-triage/deck` 左右滑卡片审阅台、带待处理计数的侧栏入口、用于配置目标 Agent Role 与自定义动作提示词的设置页，以及会话内 `plugin__feedback-triage__upsert_card` 卡片预览；机端在 `ctx.dataDir/triage.sqlite` 按来源键去重持久化卡片，并通过 `lody-plugin-tools` 注入 `upsert_card`、`list_cards`、`update_card` MCP 工具。
