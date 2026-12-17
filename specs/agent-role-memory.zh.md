# Agent Role 记忆 Provider

Status: draft
Translation: current

[English](agent-role-memory.md)

## 场景与职责

用户在设置 → 记忆中选择机器，管理该机器上已接入 Lody 的记忆体。所有 Provider
不再直接平铺在页面中，而是统一收进“添加记忆体”弹窗——界面参考 Agent Provider 的
添加弹窗，左侧为记忆体服务列表，右侧为对应服务的安装、登录与配置面板。当机器尚无
任何已添加记忆体时，页面显示空状态，展示已支持的各记忆体 Provider 的 Logo 与品牌，
并提供空状态下的“添加记忆体”按钮；点击任一品牌也可直接打开对应 Provider 的配置页。

每个 Provider 通过统一的能力描述接口（`scope: 'role' | 'global'`、`installs`、
`signsIn`、`connectsAgents`、`confirmsEveryChange`）表达能力。支持按角色划分的
Provider（如 Nowledge Mem）在右侧提供创建和导入两个 Tab：创建会在 Provider 中登记
身份并自动导入；导入页展示设备上的身份，通过 checkbox 多选批量导入，并复制每个所选
身份的名称和描述，已导入的身份仍显示但不能重复选择。全局 Scope 的 Provider（如
EverMe、PowerContext）在右侧依次完成安装、登录（如支持）和逐个 Agent 连接。

记忆内容由 Provider 管理。Lody 在所选机器的 Loro/Flock 文档中以
`['memory', providerId, memoryId]` 保存机器 ID、名称和可选描述。写入使用现有
workspace writer，本地持久化完成即成功，远程上传为尽力而为。稳定键保证重复关联
不会覆盖已自定义的元数据。编辑通过适配器修改 Provider 档案，并将返回的名称和描述同步到 Lody；删除仅移除关联，不删除 Provider
数据。登记成功但本地保存失败时，可以重试关联而不重复登记。不会自动导入已有身份。

完成配置后，记忆设置页在统一列表中展示该机器已添加的记忆体。每个列表项均展示对应
Provider 的 Logo 与名称：支持按角色划分的 Provider 每条已保存身份占一行，展示描述、
已关联角色的 emoji 头像（或“关联角色”按钮）以及悬停/聚焦时的编辑与删除操作；不支持
按角色划分的 Provider 仅保留一条标记为“全局”的条目，展示已连接的 Agent Provider
品牌 Logo（悬停/点击查看集成方式与提示）以及“管理”按钮用于回到弹窗继续配置。页面
右上角在非空时提供“添加记忆体”按钮，并常驻刷新按钮。只有成功取得的 Provider 列表缺少
已关联身份时才显示警告；离线、未运行和探测失败不证明身份被删除。进入页面、重新聚焦及
页面可见期间每 30 秒探测，已有请求进行中时跳过自动刷新。记忆设置页和 Role 编辑器的
记忆栏在探测期间保留已有列表，不展示 loading；探测完成后的异常仍以内联状态显示。

Role 编辑器是一个表单，只有一个保存操作。“共享到工作区”是所有机器共用字段中的一个开关。
记忆属于具体机器，因此放在“运行在”列表的每个机器行内（见[多机器配置](agent-role-machine-targets.zh.md)），
复用设置页的 logo、名称与描述卡片，列出该机器的导入记录，点击卡片
即可选择关联，也可取消关联。每个机器配置的运行配置与
turn 输入仍只保存 `{ providerId, memoryId }`；添加机器时，只有该机器有相同关联才会沿用记忆体。
删除目录关联不会改写现有 Role 或已接受的 turn。Role 取消关联只影响未来的 turn，
已接受的 turn 与 Operation 保持冻结配置。记忆内容和凭证均不进入目录。

## Provider 边界

Daemon 负责检测安装与运行状态、列出和创建身份，以及将身份映射到 ACP 进程环境变量。
Provider 向界面提供名称、安装链接和支持的创建字段。调用方不能通过记忆 RPC 传入命令
或任意环境变量字典。

首个适配器为 Nowledge Mem。执行 `nmem status -j`；找不到可执行文件时，在该机器的
记忆设置页（以及 Role 记忆选择区）内显示说明文案，并提供
`https://mem.nowledge.co/en`；命令成功退出且顶层状态为 `ok` 或 `healthy` 时视为就绪，
其他状态值提示启动 Mem 后刷新。进入记忆设置
仍会自动探测当前机器。nmem 未安装或未运行不得弹出对话框。就绪后执行
`nmem agents list -j`，读取 `agentProfiles`。创建执行 `nmem agents enroll <id> -j`，
名称必填，描述、角色和默认 Space 可选，表单复用现有设置编辑对话框。Enrollment
只创建新身份，已有 ID 保持原档案，最终以 Provider 返回的列表为准。

设置页复用 Agents 的机器选择：桌面窗格在可见机器多于一台时使用 line tabs，窗格外
使用 pills，纯本地平台不显示远程机器选择。已保存的关联使用与 Agents 一致的目录卡片。
Role 编辑器的记忆栏复用关联卡片、状态文案与安装链接。离线机器以及未声明 `memoryProviders` v1 的
daemon 不会收到记忆 RPC。请求沿用现有本地/远程机器路由，本地失败不回退到远程传输。

## 执行

选择 Role 时将记忆引用冻结到用户 turn 和已接受的创建 Operation。预热匹配也包含此引用。
ACP 启动在环境组装完成后解析适配器，Nowledge Mem 注入 `NMEM_AGENT_ID=<memoryId>`。
在 turn 之间切换身份时，沿用恢复路径重建 ACP 进程，因为运行中进程的环境不能修改。
Fork 和恢复读取冻结的历史配置，不重新查询可变 Role。未知 Provider 明确失败。
更多 Provider，以及为 Nowledge Mem 安装 Agent 端插件，不在本次范围内。

## EverMe

EverMe 一个账号只有一份记忆，因此没有可创建、导入或选择的身份，Role 编辑器也不提供它。
它改为按 Agent 逐个连接或断开：已连接的 Agent 通过自身配置读写该账号的记忆，ACP 启动时
不为 EverMe 注入任何内容。登录、安装和连接 Agent 只能在这台机器上进行：设置页不会向其他
机器发送这些请求，Daemon 也会拒绝经工作区中转或加密功能通道到达的此类请求，因为在别处
完成的授权会把这台机器绑定到授权人的账号。

卸载是同一个仅限本机的设置步骤的反向操作：它只移除全局 `@everme/cli` 包，使用安装时的 npm
和前缀，并保留该账号的记忆、登录状态和 EverMe 配置。同一台机器上一次只运行一个安装或卸载，
且两者都不与 Agent 连接任务重叠。

## PowerContext

PowerContext 把记忆保存在用户自己的 Server 上，因此同样没有可选择的身份，而是按 Agent 逐个连接，
并走与 EverMe 相同的仅限本机路径。Lody 不为它登录或安装：设置页链接到安装指南，每一步都交给
本机的 `powercontext` CLI，由它把集成写入 Agent 自己的全局配置。ACP 启动时不注入任何内容，
所以 Lody 会话使用 PowerContext 为其目录解析出的 Scope。在 Lody 下每一轮都会运行 Provider 的
Agent 标注为 `hook`。每次连接和断开前都会先确认，因为连接可能早于 Lody 建立，而断开也会移除
在 Lody 之外建立的连接及其保存的凭据。连接前的确认会说明提示词采集已开启、连接在 Lody 之外同样
生效，以及在共享会话中已连接的 Agent 会把所有参与者的提示词采集到这台机器所有者的 PowerContext 中。

## 证据

- [Provider 契约](../packages/shared/src/memory-provider.ts)
- [Daemon 适配器](../apps/cli/src/lib/memory-providers.ts)
- [设置界面](../packages/components/src/components/settings/memory-setting.tsx)
- [进程边界](../apps/cli/src/session/session.ts)
- [EverMe 适配器](../apps/cli/src/lib/everme-provider.ts)
- [EverMe 决策记录](../.agents/notes/implemented/feature/2026-11-03-everme-memory-provider.zh.md)
- [PowerContext 适配器](../apps/cli/src/lib/powercontext-provider.ts)
- [PowerContext 决策记录](../.agents/notes/implemented/feature/2026-11-28-powercontext-memory-provider.zh.md)

添加/配置记忆体弹窗（`MemoryProviderDialog`）采用双栏布局（桌面尺寸 900 × 640 px，
限制在 96dvw × 92dvh 内；宽度小于 768 px 时切换为两步全屏页）：左侧列出所有已注册的
记忆体服务及其品牌 Logo、Scope 标签（“按角色”或“全局”）和活跃圆点，右侧按统一状态机
渲染所选服务的安装、登录、状态提示、角色身份创建/导入/编辑或全局 Agent 连接列表。编辑
已有身份时，左侧其他服务保持禁用。创建表单要求名称非空，并将名称和 Agent ID 按顺序放
在同一行，未手动修改 ID 时随名称转为全小写。Space 暂时隐藏，默认不传值；Nowledge 登记
固定传 source-app 为 lody.ai。关联列表始终只显示名称和描述，选中后不展开详情，也不再
请求额外的 Provider 档案字段。

设置中保存按角色关联记录的文案为“导入”，Role 绑定记忆体仍称“关联”。

机器 Tab 显示在线状态圆点，默认选中本机。Nowledge 编辑表单与创建一致，ID 只读，
名称、描述和角色可编辑，通过 nmem agents set 修改。清空可编辑字段会显式传递空值，
隐藏的 Space 与来源字段保持不变。Provider 修改失败时不保存本地元数据。

可访问的 Role 目录加载完成后，没有被其中任何 Role 关联的记忆体会在编辑和删除前显示
“去关联角色”。入口打开完整角色页，定位到第一个在该机器上运行的角色并展开该机器行打开编辑，
新建角色预选该机器，不自动修改 Role 或选择记忆体。角色页不提供机器 Tab 或机器筛选，校验使用完整可访问角色目录。

已关联的记忆体显示“已关联：”及可访问的关联角色 emoji 头像。桌面悬停或聚焦显示
角色名称，移动端点击显示名称浮层。关联按 Role 任一机器配置的机器、Provider 和记忆 ID 精确匹配，并随
角色目录更新。
