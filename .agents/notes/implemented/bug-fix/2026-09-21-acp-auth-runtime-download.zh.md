# 让 ACP 登录路径的运行时下载可见且可取消

Status: implemented
Translation: current

[English](2026-09-21-acp-auth-runtime-download.md)

## 摘要

一次失败的 Codex 登录之后可能紧接着冒出"需要重新下载 acp-codex 托管运行时"的报错
（LodyAI/Lody#828，Bug 2）。登录路径解析托管运行时时不传 abort signal 也不传进度回调，
下载不可见地进行，取消按钮和认证超时都打断不了它，下载失败还会被当作登录错误返回。现在
登录路径会转发取消信号，并通过新的 `runtime-download` 进度事件把下载进度渲染到登录面板。
同一调查中发现的第二个缺陷——缓存 metadata 与钉住的定义不一致时，所有状态检查和重装都硬
报错——已由 #906 修复，因此本决策只覆盖登录路径这一半。

## 问题发现

桌面端内置登录直接 spawn 托管的 provider 二进制：
`AcpAuthenticationManager.authenticate` → `resolveBuiltinAuthenticationProcessLaunch({ action: 'login' })`
→ `resolveManagedRuntimeForLaunch` → `ManagedAgentRuntimeManager.resolveRuntimeForLaunch`，
运行时尚未安装时会当场下载。

- 登录调用既不传 `signal` 也不传 `onManagedRuntimeProgress`，而状态探测路径
  （`probeBuiltinAuthentication`）两者都传。下载期间登录界面没有任何提示，取消和超时只有
  在下载结束后才生效，因为中断检查排在 launch 解析之后。
- 该解析阶段的任何失败（包括下载错误）都会被 `authenticate()` 的 catch 当作登录错误返回，
  于是运行时问题被呈现为登录失败。
- 另外一个独立缺陷：缓存的 `metadata.json` 与钉住的定义不严格相等（同版本 re-pin）时，
  `readCurrentInstallation` 直接抛出，状态、启动、重试全部死路，只能手动删除缓存目录。
  上游 #906 已先行修复这一半：pin 不匹配的条目按未安装处理并重装；启动时的缓存整理容忍
  单运行时失败；无法解析的 metadata 仍拒绝启动。owner 已批准下面的缓存修复，取代安装和状态查询永久报错。

## 决策

- 登录路径的 launch 解析（`apps/cli/src/agent/acp-authentication.ts`）传入
  `running.abortController.signal` 和一个 `onManagedRuntimeProgress` 回调，把下载进度以新的
  `AcpAuthenticationProgressEvent` 变体 `runtime-download`（`runtimeName`、`runtimePhase`、
  可选 `runtimePercent`）转发出去。该事件经 `machine/acp-authentication-progress` 上线路；
  schema（`message-schemas.ts`）、手写接口（`message.ts`）以及 local-session-control 的
  两个校验器（`.ts` + `.cjs` 镜像）同步扩展。登录面板在 `phase === 'running'` 时渲染一行
  i18n 状态文案，并在 `starting`、`complete`、取消和出错时清除。取消复用管理器的消费者
  租约语义：中止登录只释放该消费者，并发的设置页安装会让共享下载继续存活。
- `AcpAuthenticationManagerOptions` 新增 `resolveAuthenticationProcessLaunch` 注入点（与既
  有的 `spawnProcess`/`resolveLoginShellEnv` 注入一致），测试借此观察 signal/进度接线，无
  需真实下载。

考虑过的替代方案：

- 登录路径拒绝下载（要求先在设置页下载）：更安全，但改变了首次使用的体验；现在登录即下
  载变得可见且可取消。
- 损坏 metadata 仍不能启动；状态返回未安装并附提示。修复把校验通过的新包发布到
  同级 `<arch>.gen-<uuid>`，保留原路径与原文，下载失败也不改变旧目录。同版本替换
  同样使用新代际；发布不会删除已有安装。状态、安装与启动共用选择：收集 base 和全部
  已完成的代际，先按当前 pins 与宿主兼容性筛选，再按 installedAt 和 command 排序。
  先选代际再检查 pins 会遮蔽另一个构建仍有效的同版本产物，造成离线失败和反复下载。
  复用扫描跳过损坏的旧条目。下载前或校验后移动目录都会破坏活跃
  读取者，而 manager 只拥有安装任务，没有进程生命周期租约，无法证明读取者已退出。
  独立代际避免引入这项依赖，并保留修复可用性。现有 best-effort 清理扫描保守保留
  元数据不可读的原目录和代际目录；回收需要后续提供读取者生命周期证据，可能多占磁盘。
  complete 标记本身不能修复发布后的损坏。
  下载在 60 秒无数据后中止，不设总时限：固定十分钟会打断仍在推进的慢网络传输。
  流直接写入 `.downloads/*.part`，空闲超时后保留，下一次请求通过 Range 续传。
  外层取消 catch 只负责把已完整下载的归档从临时目录搬回，流式片段保留不依赖外层信号。
  独立取消租约及清理等待不变。
  Session/provider 编排保留 Promise；迁移其 owner 会超出局部修复范围。Provider setup
  的下载取消尚未实现：stop 信号没有被 session-execution-service 转发，属于后续工作。

### 查看托管运行时下载

Provider 列表和配置页需要看到由后台更新等其他调用方发起的下载。仅为了观察进度而加入安装，会在打开
配置页时触发下载，还会导致原调用方取消后下载继续。运行时管理器直接提供共享下载的
最近阶段。每个运行时最多在内存中保留一个失败标记，重试或守护进程退出后清除。标记不
记录错误原文，也不参与启动判断。

公开配置会省略可执行文件路径。机器根据自己的配置生成仅供显示的 `usesManagedRuntime`
标记，列表据此区分托管安装和自定义路径。相同机器和运行时的列表行与配置页共用一次
状态查询，最后一个视图关闭时停止观察。

收发双方都会严格校验消息。只有声明支持 `managedRuntimeUpdates` 的机器才会收到带
`includeRuntimeUpdate` 的 `machine/acp-binary-status` 请求，只有这样的请求才可能收到
`runtimeUpdate`。更新期间，原有可用版本仍显示为已安装。安装请求超时后，守护进程可能
还在下载，因此配置页会重新查询状态。重试仍复用同一套安装流程。

## 证据

- `apps/cli/src/agent/acp-authentication.test.ts`：新增测试断言登录路径转发
  `AbortSignal`、把进度以 `runtime-download` 转发，以及 launch 解析期间取消会以
  `cancelled` 收尾且不 spawn 进程。在原始基线上进度测试失败、取消测试挂到超时。
- `packages/shared/tests/message-schemas.test.ts` 与 `local-session-control.test.ts`
  接受新消息形态，并拒绝缺少 `runtimeName`/`runtimePhase` 的 `runtime-download` 负载
  （TS + CJS）。

## 限制

剩余限制：登录期间下载本身失败时，登录错误仍是运行时安装报错——现在有可见的进度先行，信
息是准确的，但还不是单独的"下载失败"措辞。状态探测路径原本就有 signal/进度，未改动。
