# 内部机器扩展的结构化生命周期与隔离诊断

Status: implemented
Translation: current

[English](2026-12-05-extension-host-diagnostics.md)

## 摘要

`PluginHost` 底层已经通过进程级代次隔离区分了尚未结束的回调、正在执行的清理与失败的清理，但此前 `inspect` 将所有非运行态统一映射为 `Faulted` 且 `logs` 恒为空数组，导致排障时无法区分启动失败、旧工作未结束、清理卡住以及清理失败后为何暂时不能重启。`PluginHost`、`Registry`、机器 RPC 检查协议与 `PluginInspector` 现暴露有界生命周期阶段、脱敏最后错误、在途任务标签、重启阻塞原因、恢复动作与按扩展隔离的有界日志，在不改变权限边界、不引入重型监控系统的前提下将底层状态准确传递到 CLI 与界面。

## 决策与依据

- **在 Host、Registry 与 UI 全链路区分“尚未结束”与“失败结束”。** [`plugin-host.ts`](../../../../apps/cli/src/plugins/workflow/plugin-host.ts) 记录带标签的在途任务（`start`、`service`、`event: <type>`、`<kind>: <descriptorId>`、`uninstall`、`cleanup`）；停用或替换等待期间只要任务或清理仍在执行，状态保持为 `Stopping`（`draining` 或 `closing`）且不伪造错误记录；仅当启动、后台服务或清理实际抛出错误时才进入 `Faulted`（`start_failed`、`cleanup_failed`、`faulted`）并写入 `lastError`。
- **在进程级隔离记录上保留原宿主存活判定。** `retiringGenerations` 除持有完成 Promise 外，同时携带阶段快照与 `isOwnerAlive` 判定：若清理在当前存活宿主上抛出异常，`restartBlocker` 为 `cleanup_failed`，用户可通过 `reload` 或 `disable` 显式重试 `runtime.close()`；若原宿主已销毁后仍遗留清理失败，当前进程已无句柄可重试，新宿主报告 `retired_cleanup_failed` 并提示重启守护进程。
- **停用时先持久化撤销启用状态与工作流授权，并独立执行兄弟清理。** [`plugin-registry.ts`](../../../../apps/cli/src/plugins/workflow/plugin-registry.ts) 在等待清理前先写入 `enabled: false` 并清除 `declaredGrant`，并行执行 `workflow.remove` 与 `host.disable` 以防子进程释放失败遗留宿主执行权限，同时仍向调用方如实返回未完成关闭错误；`reload` 失败或代次处于隔离状态时不再重复执行无效的自动 `launch(old)`。
- **有界且不含机密的诊断缓冲。** `PluginHost` 为每个扩展最多保留 200 条单行时序日志、最多追踪 128 个扩展键（优先淘汰非活跃条目并在移除扩展时清空）；缺失配置阻塞仅通过 `configured` 推导字段名（`missingFields`），绝不输出密钥或机器级配置值。

## 故障收敛契约

| 问题       | 契约说明                                                                                                                                                                                                                                                                                        |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 触发条件   | 启动回调抛错、后台 `service` 异常退出、事件或工具调用超出 2 秒关闭等待预算，或 `cleanup` / MCP 子进程终止抛错。                                                                                                                                                                                 |
| 影响范围   | 严格限定在单个 `(workspaceId, machineId, pluginId, dataDir)` 代次；兄弟扩展与其他宿主继续独立启停。                                                                                                                                                                                             |
| 恢复所有权 | `draining` 与 `closing` 在底层 Promise 实际完成后自动解除隔离；存活宿主的 `cleanup_failed` 由显式 `reload` 或 `disable` 重试解除；`retired_cleanup_failed` 在守护进程退出时结束。                                                                                                               |
| 基线对比   | 旧实现只要 `!g \|\| g.faulted` 即返回 `Faulted` 且 `logs: []`；`disable` 超时未提交 `catalog.json` 会遗留启用标记与授权；`reload` 失败会额外重跑一次 `launch(old)`。                                                                                                                            |
| 底层保证   | `internal-machine-runtime.ts` 在 `uninstall` 成功后立即清空引用、在 `cleanup` 抛错时保留清理函数，确保重试只重跑失败的清理步骤而不重复执行卸载逻辑。                                                                                                                                            |
| 边界结果   | [`pluginInspectionSchema`](../../../../packages/shared/src/plugins/machine-rpc.ts) 新增诊断字段均为可选，保持新旧守护进程与前端互操作；[`plugin-inspector.tsx`](../../../../packages/components/src/components/settings/plugin-inspector.tsx) 在控制操作报错后立即重读 `inspect` 刷新现场状态。 |

## 放弃的替代方案

- **将 2 秒关闭等待超时记为清理错误。** 超时只说明任务或清理仍在运行，将其标为 `cleanup_failed` 会混淆“稍后自动完成的在途工作”与“等待无法恢复的清理异常”。
- **在新宿主替换时强制清除已退出宿主的失败隔离。** 已退出宿主的 `cleanup` 失败意味着底层句柄或存储锁未确认释放，绕过隔离可能导致同一进程内新旧代次并发写同一数据目录。
- **采集无界标准输出或逐事件追踪流。** 内部机器扩展在进程内直接运行回调，保留有界生命周期转换与脱敏错误环形缓冲即可定位启动与重启受阻原因，避免日志膨胀。

## 验证与局限

- 宿主阶段迁移、跨宿主隔离状态投影、有界日志以及可重试清理失败与旧宿主清理失败的区分由 [`plugin-host.test.ts`](../../../../apps/cli/src/plugins/workflow/plugin-host.test.ts) 固定。
- 注册表对缺失配置字段、启动失败、停用超时期间授权清除及清理失败重试的合成行为由 [`plugin-daemon.test.ts`](../../../../apps/cli/src/plugins/plugin-daemon.test.ts) 固定。
- 线协议兼容性由 [`plugins.test.ts`](../../../../packages/shared/tests/plugins.test.ts) 固定，`PluginInspector` 的按钮门控与恢复动作由 [`plugin-transcript.test.tsx`](../../../../packages/components/tests/plugin-transcript.test.tsx) 与 [`PluginInspector.stories.tsx`](../../../../packages/components/src/stories/PluginInspector.stories.tsx) 固定。
- [`internal/index.ts`](../../../../apps/cli/src/plugins/internal/index.ts) 现内置 `instabox` 与 `feedback-triage` 机器扩展定义；停用超时与已退出宿主清理失败等确定性故障注入继续通过合成机器扩展定义验证，使故障触发独立于外部沙箱或 SQLite 环境。
