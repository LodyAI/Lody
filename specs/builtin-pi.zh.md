# 内置 Pi Provider

Status: draft
Translation: current

[English](builtin-pi.md)

用户可以选择内置 Pi Provider。Lody 下载带校验和的运行时，其中包含固定版本的
公开 ACP 适配器及锁定的官方 Pi 依赖。适配器是独立 submodule，不进入桌面依赖图。
Windows 原生模块必须来自同一提交的成功构建。凭据继续由执行机器或已有 Provider
环境变量管理。

重新打包可能保留源码版本号，但改变制品校验信息。此类缓存不得阻断 daemon
启动，也不得作为当前运行时启动；通过正常校验流程重新安装。格式非法的元数据
仍然报错。

启动缓存清理和后台更新扫描按运行时隔离错误：记录警告，跳过失败项并继续
处理其他运行时。缓存错误不得导致 daemon 启动失败；实际启动和安装仍严格校验。

Registry 生成时排除 `pi-acp`，不再提供新建入口。已有 registry Provider 在其所有者
明确确认 chat landing 卡片之前仍可启动。同一机器存在旧 Pi Provider 时，启动不得自动
创建 builtin Pi；确认迁移后复用相同 ID 的 builtin 行。
daemon 仅在 Node 版本和平台满足固定运行时要求时
声明 `builtinPi`，不兼容的机器不得允许迁移。迁移要求目标 daemon 声明 `builtinPi` v1，
在原 Provider 行上改为 `builtin/pi`，保留 ID、机器、名称、环境、提示词及其他字段。
已删除或已切换类型的行不会被恢复或覆盖。部分失败可以重试，已完成的行不会重复迁移。
只要至少一个待迁移 Provider 所属机器声明上述能力，landing 就显示升级卡片。
确认时只迁移支持升级的机器上的 Provider；其他机器不阻塞迁移，其 Provider 保持不变，
等机器支持升级后再次确认迁移。没有可迁移 Provider 时隐藏卡片。
迁移开始后，卡片可以保留按钮禁用的进行中反馈。

这是 Provider 迁移，不是原生会话转换。新适配器接受 Pi 原生 JSONL 路径，不能恢复
旧 `pi-acp` ID。确认卡片要求升级后新建对话，已有对话历史不被改写。

## 用户选择的扩展

在声明 `piExtensions` v1 的机器上，用户可扫描默认或已保存 Provider 的 Pi 全局配置目录，
显式勾选已安装的扩展，也可手填绝对路径或 `~/` 路径。扫描复用 Pi 的包解析器读取配置和
manifest，不加载代码、不安装包、不读取项目配置。新发现的候选默认不勾选，重新扫描不改变
已有选择。界面显示实际扫描目录，因为未保存的环境变量编辑不会影响扫描。

Provider 的 `runtimeOverrides.piExtensions` 是唯一持久选择。显式测试和会话启动通过 `-e`
传入这些路径，保留 `--no-extensions`。原生子代理继承同一列表，以便使用扩展注册的模型。
这意味着同意扩展以用户权限执行代码，不是沙箱，也不承诺任意插件或 TUI 兼容性。路径不存在
或加载失败不得静默成功。修改或清空选择使对应模型目录缓存失效，不热更新已运行的进程。
已有会话和草稿会话的模型/命令选择器读取准确绑定 Provider 的当前扩展选择，保证匹配的
刷新目录仍可选。编辑扩展选择后保存（包括清空）必须在运行时验证成功后才完成。配置会在
探测前持久化；失败保留已保存的选择，不回滚，并保持对话框打开以显示错误和供用户重试。
再次修改选择后，对话框忽略旧验证结果，不能用它完成新一轮保存。

扫描 RPC 只接受可选的已保存 Pi Provider ID，不接受调用方提供的启动参数或环境变量。
本地路由失败不得回退到云端。只有校验清单声明 `piExtensionsProtocolVersion: 1` 且主机兼容时，
daemon 才声明支持。启用扩展的启动必须使用该固定运行时，不回退到旧缓存版本。

## 导入原生历史会话

本地项目历史同步可以导入同一机器上创建的 Pi 会话，包括在 Pi 自带终端界面中开始的会话。
适配器在不启动 Pi 的情况下列出项目目录下的 Pi 原生会话文件；加载某个会话时回放其当前分支：
用户文本与图片、助手文本与思考、带最终状态的工具调用，以及出现在原位置的待办清单。导入器只保留
用户文本，用户图片计为丢弃。压缩摘要和已放弃的分支不回放。导入后的会话以原生文件路径为身份，继续
对话即恢复该文件；文件不存在时恢复失败，而不是新建空会话。

继续内置 Pi 对话使用 session resume 而非 load，普通恢复不会回放历史。导入需要已发布的
运行时包含声明 session list 与 load 的适配器版本。

新导入绑定到该机器上唯一的同类型 Provider，列举和导入都使用该 Provider 的启动设置；之前未绑定的
导入在之后某次同步中被该 Provider 列出时绑定。没有或有多个同类型 Provider 时保持未绑定，已有绑定
不会被替换。刷新已导入的会话时，加载方式与继续对话相同：使用它绑定的 Provider，未绑定则使用默认
启动。每次导入写入都把 `session/load` 报告的模型、模式和选项记为最后一条导入用户消息的运行时选择；
更新的 Lody 消息保留自己的选择。之前的导入要等其源会话下次变化时才会记录。记录的模型若不在绑定
Provider 的目录中，仍退回目录默认值。此规则适用于所有 Provider 的历史导入；Codex 的只读历史方法
不报告选择。

已知限制：在 Lody 中继续已导入的会话后再次同步，或在 Pi 一轮执行中途同步，可能报告同步冲突。
刷新要求回放复现 Lody 已存储的轮次，但 Lody 侧的附件、子代理任务卡片、重试与压缩活动以及本地
处理的命令并不写入 Pi 文件。这源于共享导入器的设计，其他 Provider 同样存在。

## 权限模式

内置 Pi 暴露 `permission_mode`（`category: "_permission"`），提供两档模式：
`ask`（默认）与 `full-access`。启动配置通过
`_meta.lody.sessionConfig.configOptionValues.permission_mode` 传入，会话内切换通过
`session/set_config_option` 生效。由于内置 Pi 不使用静态权限兜底，不含
`permission_mode` 的旧已发布运行时保持兼容；当包含新适配器的校验运行时发布后，Lody
选择器会自动显示该配置项。

在 `ask` 模式下，写文件、编辑文件、执行命令、调用 MCP 工具以及调用未知或用户扩展工具在执行前
都会通过 ACP `requestPermission` 交给 Lody 审批；拒绝、取消、断线或缺少交互界面均默认阻断，
不放行执行。内置只读工具（`read`、`grep`、`find`、`ls`）、`todo` 与 `questionnaire`
直接执行，保留问卷交互。Codemode 嵌套工具与原生子代理均继承当前权限模式，不能绕过 `ask`：
子代理以 RPC 模式运行，并将子代理审批经父进程桥接到 Lody。在 `full-access` 模式下，工具直接
执行，不弹出审批提示。工具审批仅拦截工具调用，不提供 OS 沙箱保证。

## 实现依据

- `packages/shared/src/pi-provider-migration.ts`
- `packages/shared/src/ai.ts`
- `packages/components/src/components/chat/pi-provider-migration-card.tsx`
- `apps/cli/src/agent/setting.ts`
- `scripts/package-pi-runtime.mjs`
