# `apps/cli-rs` 半天深度 Review 导读与手测 Runbook

本手册面向 **Zixuan 的半天（约 4 小时）深度代码 Review 与本地离线手测验收**，覆盖 `LodyAI/Lody` (`arch/rust-cli-daemon-analysis`) 上 `lody` / `lodyd` / `lody-app-server` / `lody-client` / `lody-mobile-uniffi` 的模块边界、显式状态机、单真源错误映射、全 ACP 适配器对齐、仿真与对拍命令及实机排错方法。

- **设计意图（Spec）**：[`specs/rust-cli-daemon-architecture.md`](../../specs/rust-cli-daemon-architecture.md)
- **约束与门禁（Invariants）**：[`apps/cli-rs/AGENTS.md`](../../apps/cli-rs/AGENTS.md)

---

## 1. 架构总览与 Crate 导航地图

`apps/cli-rs` 按 Ousterhout **深模块（Deep Modules）+ 四层六边形 DAG** 组织，由 `crates/arch-check` 机械锁死依赖方向（`L3` 组合根不得泄露进 `L1/L2`；`lody-kernel` 零 I/O / 零时钟 / 零 async；`lody-ports` 只放 trait 与值对象）。

### 1.1 按职责分层的 Workspace Crate 地图

| 层级 | Crate（目录） | 核心职责与深模块边界 | 关键入口文件 |
| :--- | :--- | :--- | :--- |
| **L0 基础设施** | `lody-env` (`crates/env`) | 全仓唯一允许读取/构造进程环境变量的入口（`clippy.toml` 禁止外层直调 `std::env::var*`） | `crates/env/src/lib.rs` |
| **L0 基础设施** | `lody-telemetry` (`crates/telemetry`) | 唯一 `tracing_subscriber` 初始化点；每日滚动 `0600` JSONL/文本日志（50 MiB 轮转/7 天清理）与脱敏 | `crates/telemetry/src/lib.rs`, `jsonl_log.rs`, `fields.rs` |
| **L0 域契约** | `lody-core` (`crates/lody-core`) | 跨端领域原语：`ServerProfile` 隔离、控制面 port、E2EE 信封/签名/附件分片与 RPC 策略 | `crates/lody-core/src/lib.rs` |
| **L0 端口层** | `lody-ports` (`crates/ports`) | 全部 Port trait、`VerifiedPrincipal`、`ErrorCode` + `error_map.rs`、`AcpFailure` + `AcpUserAction` | `crates/ports/src/lib.rs`, `error.rs`, `error_map.rs`, `acp_failure.rs` |
| **L0 线协议** | `lody-wire` (`crates/wire`) | 本地 IPC / daemon 线协议帧与编解码 | `crates/wire/src/lib.rs` |
| **L0 协议契约** | `lody-app-protocol` (`crates/lody-app-protocol`) | 零 I/O App-Server JSON-RPC 2.0 线协议、3 步握手、二进制帧分片、三角色 RBAC 与 TS/Schema 导出 | `crates/lody-app-protocol/src/lib.rs`, `methods.rs` |
| **L1 纯内核** | `lody-kernel` (`crates/kernel`) | 纯确定性状态机：`SessionPhase`、`TurnFinalizationPipeline`、Inbox、5-field Schedule、Automation、PR Poller | `crates/kernel/src/lib.rs`, `session/phase.rs`, `session/finalize.rs` |
| **L1 应用用例** | `lody-app` (`crates/app`) | 单一应用命令/查询门面与 `enforce_command_policy` / `enforce_query_policy` 鉴权 | `crates/app/src/lib.rs` |
| **L2 Leaf 适配** | `lody-agent` (`crates/lody-agent`) | `ACP over stdio`、`launch/`（Builtin/Registry/DeepSeek/Magpie/9 步 env/npx/binary）、`quirks/`、`SorbetControlPort` | `crates/lody-agent/src/lib.rs`, `session/mod.rs`, `sorbet.rs` |
| **L2 Leaf 适配** | `lody-backend` (`crates/backend`) | 联网/自托管实现：`CloudSyncBridge`、`AuthCell` + `StreamBackoff`、Convex 控制面、Loro Streams | `crates/backend/src/lib.rs`, `cloud_link.rs`, `cloud_bridge.rs` |
| **L2 Leaf 适配** | `lody-engine` (`crates/engine`) | `LoroEngineHub`、`FlockProjectStore`、`RoostHistoryStore`、`RepoEngineClient`（原生 `loro-repo`/`flock`/`roost`） | `crates/engine/src/lib.rs`, `hub.rs`, `session_loro.rs` |
| **L2 Leaf 适配** | `lody-sqlite` (`crates/sqlite`) | `FileStorageLease`（`fd-lock`）、5 级 `LocalMachineIdentityStore`、Node 兼容 Schema SQLite 存储 | `crates/sqlite/src/lib.rs`, `lease.rs`, `automation.rs` |
| **L2 Leaf 适配** | `lody-worktree` (`crates/worktree`) | Git worktree（保 `base_branch`）、根目录受限文件读写、`SKILL.md` 扫描、`LTD1` v2 FastCDC `TurnDiffStore` | `crates/worktree/src/lib.rs` |
| **L2 Leaf 适配** | `lody-sandbox` (`crates/sandbox`) | `rquickjs` CodeMode 条件沙盒（16 MiB 内存 / 512 KiB 栈 / 32 次宿主调用 / 无 shell `ctx.exec`） | `crates/sandbox/src/lib.rs` |
| **L2 平台工具** | `lody-win-pipe-acl` (`crates/lody-win-pipe-acl`) | Windows Named Pipe DACL 安全隔离封装 | `crates/lody-win-pipe-acl/src/lib.rs` |
| **L2 编排核心** | `lody-runtime` (`crates/runtime`) | `DaemonRuntime`、`TaskScope`、`WorkspaceMount`、Session Actor、`TurnFinalizationPipeline` 执行器、E2EE/Sorbet 桥 | `crates/runtime/src/lib.rs`, `actor.rs`, `finalize_runner.rs` |
| **L2 客户端 SDK** | `lody-client` (`crates/lody-client`) | 跨端共享客户端 SDK（禁止传递依赖 `rusqlite` / `native-tls` / `openssl-sys`）：生命周期、`doc_bridge`、E2EE、Today | `crates/lody-client/src/lib.rs`, `runtime.rs`, `doc_bridge.rs` |
| **L3 协议投影** | `lody-entry` (`crates/entry`) | CLI 解析、`lody mcp-stdio` 桥、本地 IPC、Streamable HTTP `/mcp`、daemon runner 托管升级 | `crates/entry/src/lib.rs`, `mcp_http.rs`, `runner.rs` |
| **L3 FFI 胶水** | `lody-mobile-uniffi` (`crates/lody-mobile-uniffi`) | 唯一允许 `unsafe`（UniFFI 0.32.2 FFI 胶水），暴露 `lody-client` / `lody-core` 给 iOS/Android | `crates/lody-mobile-uniffi/src/lib.rs` |
| **L3 组合根** | `bins/lody` (`lody` / `lodyd`) | CLI 与守护进程唯一组合根；默认纯本地不链接 `lody-backend`（`--features connected` 开启联网） | `bins/lody/src/main.rs`, `doctor.rs` |
| **L3 组合根** | `bins/lody-app-server` | Electron/UI/Runner 双向混合帧 UDS/Named Pipe 服务端、`AgentSubsystemController`、`ShutdownCoordinator` | `bins/lody-app-server/src/main.rs`, `assembly.rs`, `router.rs` |
| **验证与门禁** | `lody-sim` / `lody-scripted-acp` / `lody-conformance` / `lody-arch-check` | 确定性 Swarm/E2EE/Today 仿真、纯 Rust 脚本化 ACP 替身、TS↔Rust 黑盒对拍、17 项架构门禁 | `crates/lody-sim/tests/`, `crates/conformance/src/lib.rs`, `crates/arch-check/tests/architecture_gate.rs` |

### 1.2 半天（~4 小时）推荐 Review 路线图

| 时段 | 时长 | Focus 区域 | 重点核对点 |
| :--- | :---: | :--- | :--- |
| **0:00–0:45** | 45m | `lody-ports` + `lody-kernel` + `lody-arch-check` | 查 17 项架构门禁、`ErrorCode` 单真源映射、`SessionPhase` & `plan_finalization` 不变量 |
| **0:45–1:45** | 60m | `lody-runtime` + `lody-sqlite` + `lody-engine` | 查 `TaskScope` / `MountState` / `finalize_runner` 取消尾端抢占、WAL 崩溃恢复、`roost`/`loro` 历史落盘 |
| **1:45–2:35** | 50m | `lody-agent` (`launch/` + `quirks/` + `session/`) + `lody-backend` | 查 `ConnPhase` / `ProcessSupervisor` 进程组收割、9 步 env 管道、5 层 `_meta` 透传、`AuthCell` 单飞刷新 |
| **2:35–3:20** | 45m | `bins/lody-app-server` + `lody-client` + `lody-mobile-uniffi` | 查 `SubsystemState` 与 `ServerPhase` 2A 热交接停机、RBAC 角色隔离、`verify-mobile.sh` |
| **3:20–4:00** | 40m | 本地跑核心门禁 + 6 个手测场景实战 | 跑 `cargo test --locked --workspace`、`lody-sim`、`lody doctor --daemon --json`、复现 `kill -9` 自愈与锁冲突 |

---

## 2. 显式状态机总表（7 套核心 FSM + 不变量）

| # | 状态机 / 载体 | 源码路径 | 核心状态集合 | 合法迁移与关键防呆不变量 |
| :--- | :--- | :--- | :--- | :--- |
| 1 | `TaskScope` & `TaskSpawner` | `crates/runtime/src/task_scope.rs` | 树状 `CancellationToken` + `TaskTracker`（`root` / `child` / `shutdown(budget)`） | 1. 仅所有者持 `TaskScope`，子任务只拿 `TaskSpawner`（无 `shutdown` 权）；<br>2. `shutdown` 先 `cancel()` 再 `tracker.close()` + 有界 `timeout(budget)`，超时打 warning 不阻塞兄弟域；<br>3. 严禁使用边沿触发的 `Notify::notify_waiters`（由 `clippy.toml` 强制）。 |
| 2 | `MountState` (`WorkspaceMount`) | `crates/runtime/src/workspace.rs` | `Active { scope, sessions, sync }` → `Detaching { done: watch::Receiver<bool> }` | 1. detach 原子转为 `Detaching`，返回 `DetachDisposition::{Absent, JoinedInFlight, Started}`；<br>2. 并发第二次 detach 汇合同一 `done` channel；<br>3. `is_detaching` 拒绝新会话挂载（防 unmount 竞态复活）。 |
| 3 | `SessionPhase` + 三阶段 `TurnFinalizationPipeline` | `crates/kernel/src/session/phase.rs`, `finalize.rs`, `crates/runtime/src/finalize_runner.rs` | `Idle` → `Preparing` → `Running(Box<RunningTurnState>)` → `Settling` → `Idle` / `Archived` | 1. **唯一驱动点**：`arch-check` I5 强制 `kernel::session::step()` 只能由 `actor.rs` 与 `loro_session_runner.rs` 调用；<br>2. **终结三阶段不变量**（`plan_finalization`）：取消时 `PersistCancelOutcome` 严先于 `EndAcpState`；正常完成时 `EvaluateVisibleOutput` 严先于 `EndAcpState`；`ReleaseTurnSlot` 严先于 `PublishCompletionNotification`；<br>3. 运行中取消可跳至 `CANCEL_TAIL = [SyncGitState, SetIdle]`，但永不跳过 `ReleaseTurnSlot`；`Archived` 终态拒绝新 turn 与 schedule 唤醒。 |
| 4 | `AuthCell` + `StreamBackoff` | `crates/backend/src/cloud_link.rs` | `AuthState::Valid { token, gateway_base_url, generation, exp_ms }` → `AuthState::Revoked { reason }` | 1. `refresh_gate` (`AsyncMutex`) 单飞合并：同 `failed_gen` 并发 `401` 只发一次刷新；<br>2. 未验证新代 (`unverified_401_gen == Some(gen)`) 再次 `401` 不可逆转为 `Revoked` 并取消整条工作区 `CancellationToken`；<br>3. `StreamBackoff` Full Jitter 仅在连接持续健康 `>= STREAM_STABLE_CONNECTION_MS`（30s）后才清零 `attempt`。 |
| 5 | `ConnPhase` + `ProcessSupervisor` | `crates/lody-agent/src/session/mod.rs`, `process.rs` | `Spawned` → `Negotiating` → `Negotiated` → (`Authenticating` →) `Opening` → `Ready` ↔ `InTurn` → `Cancelling` → `Closing` → `Closed { reason }` | 1. 单锁保护 `ConnPhase`，非法迁移返回 `Illegal { from, event }`；<br>2. Unix 下 `cmd.process_group(0)` 独立进程组，关闭时按 `V2_SESSION_CLOSE_TIMEOUT`(5s) → `GRACEFUL_TERM_TIMEOUT`(3s) → `FORCE_KILL_WAIT_TIMEOUT`(3s) 整组收割；<br>3. `stderr` 有界环形缓冲（16 行 × 512 字符）避免管道堵塞并随 `ProcessCrashed` 诊断。 |
| 6 | `SubsystemState` (`AgentSubsystemController`) | `bins/lody-app-server/src/assembly.rs` | `Disabled` ↔ `Enabled(EnabledDaemon)` ↔ `Draining` | 1. `transition_lock` (`AsyncMutex`) 串行化启停切换，开关本地 agent（`agentSubsystem/enable` / `disable`）不中断 `UiClient` 同步与浏览；<br>2. `Sorbet` 镜像缺少能力（`CapabilityUnavailable`）降级返回 `sorbet_mirror_active = false`，其余错误先 `runtime.shutdown()` 再透传。 |
| 7 | `ServerPhase` (`ShutdownCoordinator`) | `bins/lody-app-server/src/router.rs` | `Serving` → `Draining { drain_budget, params }` → `Stopped` | 1. 基于 `watch::Sender<ServerPhase>` 水平触发 + `send_if_modified` 原子抢占首调者；<br>2. 配合 2A 热交接停机：`PendingWithFlush` 等待 `OutboundQueue` flush 门控或 `drain_budget` 到期后转 `Stopped` 并关闭根 `TaskScope`。 |

---

## 3. 错误类型模型与单真源映射速查

### 3.1 `lody_ports::ErrorCode` 单真源映射表（`crates/ports/src/error.rs` & `error_map.rs`）

全仓错误从 `ErrorCode` 单处派生 HTTP / App-RPC / `ErrorClass` / CLI Exit / MCP Code（`arch-check` I6 禁止新增 `err.message.contains(...)` 字符串匹配棘轮）：

| `ErrorCode` 变体群组 | HTTP | App-RPC 码 | `ErrorClass` (`log_class`) | CLI 退出码 (`sysexits`) | MCP Tool Code 示例 |
| :--- | :---: | :---: | :---: | :---: | :--- |
| `InvalidInput`, `PathInvalid`, `SessionParentCycle`, `SessionAmbiguous` | `400` | `-32602` (`INVALID_PARAMS`) | `actionable` | `2` | `INVALID_INPUT`, `PATH_INVALID`, `SESSION_PARENT_CYCLE`, `SESSION_AMBIGUOUS` |
| `Unauthorized`, `AuthExpired` | `401` | `-32006` (`UNAUTHORIZED`) | `actionable` | `77` | `UNAUTHORIZED`, `AUTH_EXPIRED`（`AuthExpired` 保留 `ErrorDisposition::AuthExpired`，不误判吊销） |
| `Forbidden`, `EntitlementReadOnly` | `403` | `-32002` (`FORBIDDEN`) | `actionable` | `77` | `FORBIDDEN`, `ENTITLEMENT_READ_ONLY` |
| `MachineIdMismatch` | `403` | `-32004` (`CONFLICT`) | `actionable` | `1` | `MACHINE_ID_MISMATCH` |
| `NotFound`, `SessionNotFound`, `TerminalNotFound`, `SessionDeleted` | `404` | **`-32008`** (`NOT_FOUND`，禁止复用 `-32601` Method Not Found) | `actionable` | `1` | `NOT_FOUND`, `SESSION_NOT_FOUND`, `TERMINAL_NOT_FOUND`, `SESSION_DELETED` |
| `Conflict`, `SessionArchived`, `TerminalLimitExceeded` | `409` | `-32004` (`CONFLICT`) | `actionable` | `1` | `CONFLICT`, `SESSION_ARCHIVED`, `TERMINAL_LIMIT_EXCEEDED` |
| `RateLimited` | `429` | `-32001` (`BUSY`) | `retryable` | `75` | `RATE_LIMITED`（`PortError::retry_after_ms()` 透传 `retryAfterMs`） |
| `CapabilityUnavailable`, `WorkdirUnavailable` | `503` | `-32005` (`UNAVAILABLE`) | `actionable` | `69` | `CAPABILITY_UNAVAILABLE`, `WORKDIR_UNAVAILABLE` |
| `MachineSigningUnavailable`, `UpstreamUnavailable` | `503` | `-32005` (`UNAVAILABLE`) | `retryable` | `75` | `MACHINE_SIGNING_UNAVAILABLE`, `UNAVAILABLE` |
| `Timeout` | `504` | `-32003` (`TIMEOUT`) | `retryable` | `75` | `TIMEOUT` |
| `Internal` | `500` | `-32603` (`INTERNAL_ERROR`) | `invariant` | `1` | `INTERNAL` |

### 3.2 `AcpFailure` + `AcpUserAction`（`crates/ports/src/acp_failure.rs`）

ACP 失败统一建模为带 `#[serde(tag = "kind", rename_all = "snake_case")]` 的 12 个变体：`LaunchConfig`, `RuntimeMissing(MissingRuntime)`, `ProcessSpawn`, `ProcessCrashed { exit, phase, stderr_tail }`, `ProtocolNegotiation`, `AuthRequired { method_hint, detail }`, `SessionNotFound`, `Unsupported(AcpOp)`, `TurnCancelled`, `AgentRpc { method, code, message, data }`, `Timeout`, `TransportIo`。
前端与 CLI 通过结构化 `AcpUserAction` 决定可恢复引导：`InstallRuntime` | `InstallNode` | `SignIn` | `Retry` | `StartNewSession` | `FixConfig` | `ReinstallLody` | `Report`（例如 `-32001` 映射 `SessionNotFound` -> `StartNewSession`；`rejected_before_insert` 且带真值 auth 标志升级为 `AuthRequired` -> `SignIn`）。

### 3.3 架构与 Lint 硬门禁（17 项 `arch-check` + `clippy.toml` + Workspace Lints）

- **`crates/arch-check/tests/architecture_gate.rs`（17 项测试门禁）**：
  1. `crate_dependency_dag_matches_four_layer_and_hexagonal_rules`（四层 + 六边形白名单 DAG）
  2. `workspace_crates_forbid_unsafe_code_except_mobile_uniffi`
  3. `negative_rule_1_rejects_lody_agent_forbidden_transitive_deps`
  4. `negative_rule_2_rejects_client_and_mobile_uniffi_forbidden_transitive_deps`（禁止 `rusqlite` / `native-tls` / `openssl-sys`）
  5. `negative_rule_3a_rejects_daemon_depending_on_lody_client`
  6. `negative_rule_3b_rejects_lody_core_forbidden_deps`
  7. `negative_rule_4_rejects_lody_backend_outside_l3_assembly_roots`
  8. `negative_rule_5_rejects_missing_forbid_unsafe_code_outside_mobile_uniffi`
  9. `workspace_sources_respect_file_line_ceiling`（3,000 行单文件上限）
  10. `library_crates_never_write_directly_to_stdout_or_stderr`
  11. `side_effect_and_swallow_ratchet_never_regresses`
  12. `tracing_subscriber_initialization_is_isolated_to_telemetry_crate`
  13. `i5_kernel_session_step_is_only_driven_by_actor_and_loro_session_runner`
  14. `i6_error_message_string_matching_ratchet_never_regresses`
  15. `i13_production_normal_dependency_graph_never_enables_test_utils`
  16. `all_workspace_members_inherit_workspace_lints`
  17. `strip_cfg_test_items_preserves_production_code_after_test_items`
- **`apps/cli-rs/clippy.toml` 禁调方法**：`std::env::var` / `var_os` / `vars` / `vars_os` / `set_var` / `remove_var`（仅 `lody-env`）、`std::time::SystemTime::now` / `std::time::Instant::now` / `chrono::Utc::now` / `tokio::time::Instant::now`（仅走 `ClockPort`）、`tokio::sync::Notify::notify_waiters`（必须用水平触发 `watch` 或 `CancellationToken`）；`future-size-threshold = 18432`。
- **`apps/cli-rs/Cargo.toml` `[workspace.lints]`**：`unsafe_code = "forbid"`、`unused_must_use = "deny"`、`clippy::await_holding_lock = "deny"`、`clippy::await_holding_refcell_ref = "deny"`、`clippy::dbg_macro = "deny"`、`clippy::let_underscore_must_use = "deny"`、`clippy::todo = "deny"`、`clippy::unimplemented = "deny"`。

---

## 4. 全 ACP 适配器对齐地图（Builtin 12 + Registry 39+7 + Custom）

### 4.1 共享 JSON 单真源与校验

- **Builtin（12 个）**：[`packages/shared/src/acp/builtin-acp-launch.json`](../../packages/shared/src/acp/builtin-acp-launch.json) 编译期 `include_str!` 进 `launch/builtin.rs`：
  `antigravity`, `kimi`, `pi`, `codex`, `claude`, `grok`, `devin`, `deepseek`, `minimax`, `sorbet`, `bub`, `dimcode`。
- **Registry（38 `remoteAgents` + 1 `hardcodedAgents` + 7 `compatAgents`，另有 11 个 `excludedRemoteRegistryAgentIds`）**：[`packages/shared/src/acp/registry-generated.json`](../../packages/shared/src/acp/registry-generated.json) 编译期 `include_str!` 进 `launch/registry.rs`。
- **漂移校验命令**：
  ```sh
  node scripts/generate-acp-registry.mjs --check
  ```

### 4.2 `launch/` 深模块职责（`crates/lody-agent/src/launch/`）

| 模块 | 职责与对齐要点 |
| :--- | :--- |
| `mod.rs` + `builtin.rs` | `LaunchRequest` 解析分发：Builtin（含 `sorbet-connector` 走 `find_sorbet_stdio_entry` + `data_dir/sorbet`、Pi 扩展数量≤32 / 路径≤4096 校验）、Registry、Custom；握手超时 `ACP_INIT_TIMEOUT=120s` / 冷启动 npx `300s`。 |
| `registry.rs` | 严格按优先级选择分发方式：**`local > npx > uvx > binary`**（`uvx` 组装 `uvx <package> ...args` + `env`）。 |
| `env_pipeline.rs` | **`apply_env_pipeline` 9 步子进程环境管道**（对齐 TS `startLocalAcpProtocol`）：① 合并 host + user explicit 并剥离 Electron bootstrap 凭据 → ② 准备 Codex E2E/title `CODEX_HOME` → ③ 合并 login-shell env 并展开/规范 `CLAUDE_CONFIG_DIR` 等 11 个 HOME 路径 → ④ 当用户显式配置 Claude env 时清理继承的 26 个冲突 Claude 认证/路由/模型变量 → ⑤ 叠加 `launch_env` → ⑥ 前置默认 ACP `PATH`（含 `kimi` 的 `~/.kimi-code/bin`） → ⑦ `npx` 强制 Lody 自有 `npm-cache` 并二次剥离 Electron 凭据 → ⑧ 兜底写入 loopback `NO_PROXY`/`no_proxy` → ⑨ 按需解析 DeepSeek 系统 Node、清理 `ELECTRON_RUN_AS_NODE` 并注入 title-agent `CODEX_CONFIG`。 |
| `npx.rs` | `NpxInstallState`（`Ready`/`Missing`/`Broken`）完整性探针、`--prefer-offline` 离线缓存模式，及冷装元数据陈旧（`is_likely_stale_npx_metadata`）时最多 3 次自动刷新恢复。 |
| `binary.rs` | 平台归档二进制单飞去重下载、`.lody-complete` 原子落盘标记与可执行权限校验。 |
| `deepseek.rs` | DeepSeek Harness (`0.2.2-rc.5`) / `acp-extension-dsh` (`0.2.0`, profile `v21`) 目录布局、`LODY_DSH_NODE_EXECUTABLE` 系统 Node 探测与签名校验。 |
| `magpie.rs` | Magpie 网关（`MAGPIE_TOKEN = "magpie-lody"`）模型目录拉取（2 MiB / 15s 上限）与 Codex 技能写入（`sorbet` 显式拒绝 Magpie 叠加）。 |

### 4.3 `quirks/` 隔离表与 5 层 `_meta.claudeCode.toolResponse` 透传

`ProviderId::resolve` 严格只认 `builtin` / 指定 `registry` ID 或精确 `"Antigravity ACP Server"` `agentInfo.name`，**防止 Custom 配置伪造触发厂商特例**：

| Provider / 模块 | 源码 | 隔离适配逻辑 |
| :--- | :--- | :--- |
| **Devin** | `quirks/devin.rs` | 初始化注入 `cognition.ai/subagentSupport: true` 并按生命周期过滤子代理内部噪音更新 |
| **Grok** | `quirks/grok.rs` | 禁用 `terminal` 能力、注入 `clientIdentifier = "lody:{session_id}"`，以及 `permission_mode == "always-approve"` 时仅对非提问工具自动选 `allow_once` |
| **Codex** | `quirks/codex.rs` | 对 `mode`/`permission` 走旧版 `set_mode`；跟踪 `session_info_update` 中的 `_meta.codex.error.turnId` 重试状态并在 turn 结束时补齐终态事件 |
| **Kimi / Pi** | `quirks/kimi_pi.rs` | `OpenPreference::PreferResume`（优先 `session/resume` 再回退） |
| **Antigravity** | `quirks/antigravity.rs` | `update.name` 投影至 `_meta.lody.toolName`，并拦截 `update_steps` 工具调用转译为标准 `plan` 更新（上限追踪 256 个 call） |
| **Claude / AskUserQuestion** | `quirks/claude.rs` | 识别 `lody.elicitation` / `claudeCode.askUserQuestion` / `codex.requestUserInput`，V1 双写兼容元数据，V2 写 `lody.elicitation` |

- **4 份跨语言合成 `.jsonl` 夹具**：[`packages/shared/src/acp/__fixtures__/provider-quirks/`](../../packages/shared/src/acp/__fixtures__/provider-quirks/)（`antigravity.jsonl`, `codex.jsonl`, `devin.jsonl`, `grok.jsonl`），由 TS 与 Rust 共同消费对齐。
- **5 层 `_meta.claudeCode.toolResponse` 无损透传管道**（端到端验证于 `session_history_sink.rs::tool_call_meta_claude_tool_response_survives_agent_kernel_sink_to_session_loro`）：
  1. `lody-agent`（`session/router.rs`）：保留原始 `_meta` 到 `AcpInboundEvent::ToolCallDetail { ..., meta }`
  2. `lody-ports`（`execution.rs` / `session_history.rs`）：`AcpInboundEvent::ToolCallDetail` & `ToolCallDetailInput { meta: Option<Value>, .. }`
  3. `lody-kernel`（`session/phase.rs` / `turn.rs`）：`KernelEvent::AgentToolCallDetail` → `BufferedTurnOutput::ToolCallDetail` → `KernelAction::RecordToolCallDetail`
  4. `lody-runtime`（`actor.rs` / `session_history_sink.rs`）：`merge_json_objects` 深度合并 `_meta`（不覆盖既有字段）
  5. `lody-engine`（`session_loro.rs`）：`upsert_tool_call` 将 `incoming_meta` 深度合并写入 Loro/Roost item `_meta`

---

## 5. 一键离线/本地 Selfhost 验证命令手册（严禁线上流量）

> **注意**：当前仅 `apps/cli-rs` 依赖 Git 依赖 `loro-dev/loro-repo`、`loro-dev/flock`、`loro-dev/roost`、`loro-dev/loro-streams`；离线/复验时必须带 `--locked`（如网络不可达且 Cargo 缓存已预热，可追加 `--offline`）。所有仿真与对拍均使用本地临时 `LODY_DATA_DIR` / `VirtualClock` / `fake-cloud.mts`，**严禁连接生产云端**。

### 5.1 全仓门禁、静态检查与移动端验证

```sh
# 1. 全仓格式、Clippy（零 warning）、测试与 17 项架构门禁
cargo fmt --manifest-path apps/cli-rs/Cargo.toml --all --check
cargo clippy --manifest-path apps/cli-rs/Cargo.toml --locked --workspace --all-targets -- -D warnings
cargo test --manifest-path apps/cli-rs/Cargo.toml --locked --workspace

# 2. 验证纯本地默认 binary 未链接 lody-backend，以及 ACP JSON 生成未漂移
cargo tree --manifest-path apps/cli-rs/Cargo.toml --locked -p lody | grep -q lody-backend && echo "FAIL: leaked backend" || echo "OK: local-only"
node scripts/generate-acp-registry.mjs --check

# 3. 移动端 UniFFI（fmt + clippy + iOS 交叉编译 + 无 Rusqlite/OpenSSL 校验 + Swift/Kotlin 绑定）
./apps/cli-rs/scripts/mobile/verify-mobile.sh
```

### 5.2 深度仿真、参照模型、崩溃矩阵与黑盒烟测

```sh
# 1. lody-sim 确定性混沌仿真（Swarm 混沌分片 + Heal Liveness + 2-run 同种子金丝雀 + E2EE 6 循环 + Today CRDT）
cargo test --manifest-path apps/cli-rs/Cargo.toml --locked -p lody-sim

# 2. 单独重点跑 Swarm Chaos & 2-run 确定性金丝雀（swarm_chaos_two_run_same_seed_determinism_canary）
cargo test --manifest-path apps/cli-rs/Cargo.toml --locked -p lody-sim --test swarm_chaos_liveness

# 3. Kernel 会话参照模型（50 seeds × 200 steps 覆盖全 12 类操作不变量）
cargo test --manifest-path apps/cli-rs/Cargo.toml --locked -p lody-kernel --test session_ref_model

# 4. SQLite 崩溃恢复矩阵（k=1..N 未提交 WAL 崩溃恢复零孤儿 + ended active claim 自愈）
cargo test --manifest-path apps/cli-rs/Cargo.toml --locked -p lody-sqlite --test crash_recovery_matrix

# 5. lody-app-server 真实二进制黑盒烟测（UDS RBAC + 锁热交接 + daemon/debug-snapshot + lody doctor）
cargo build --manifest-path apps/cli-rs/Cargo.toml --locked --bin lody --bin lody-app-server
cargo test --manifest-path apps/cli-rs/Cargo.toml --locked -p lody-app-server --test blackbox_bin_smoke
```

### 5.3 TS ↔ Rust 跨语言对拍与 Parity E2E

```sh
# 1. E2EE 双向密码学/协议向量对拍（TS @lody/e2ee-core <-> Rust lody-core）
pnpm --filter @lody/e2ee-core test test/rust-parity-xcheck.test.ts

# 2. Provider Quirks 4 份合成 .jsonl 夹具 TS <-> Rust 对齐验证
pnpm --filter @lody/cli test src/agent/drivers/v1/quirks/provider-quirks-fixtures.test.ts
cargo test --manifest-path apps/cli-rs/Cargo.toml --locked -p lody-agent provider_quirks

# 3. 14 场景确定性差分回放（Node vs Rust Daemon，含 LODY_TRACE_EVENTS_PATH + daily-log 核对）
node --experimental-strip-types --import ./apps/electron/scripts/node-test-ts-resolve.mjs apps/cli-rs/parity-e2e/diff-replay.mts

# 4. Parity E2E 黑盒套件（本分支已全量合入 01..09 全部 9 个套件；针对 Rust target 运行）
LODY_RR_BIN=<path-to-rr> node apps/cli-rs/parity-e2e/run.mts --target=rust
```

> **关于 `09-selfhost-rr-and-acp-parity.test.mts`（`rr` / Riverrun selfhost E2E）**：`01..09` 已全量合入；注入 `LODY_RR_BIN=<path-to-rr>` 可直接单独实跑：
> `LODY_RR_BIN=<path-to-rr> node apps/cli-rs/parity-e2e/run.mts --target=rust 09-selfhost-rr-and-acp-parity`（未设置 `LODY_RR_BIN` 且 `PATH` 中无 `rr` 时会清晰跳过 `rr` 实测子块）。

---

## 6. 手测排错与可观测工具链

### 6.1 每日滚动 `0600` JSONL 日志与 `jq` 常用过滤

Rust daemon（`lody daemon start-foreground` / `lodyd` / `lody-app-server`）将结构化 JSONL 写入 `$LODY_DATA_DIR/logs/daemon-YYYY-MM-DD.jsonl`（目录权限 `0700`、文件与 `.gz` 归档强制 `0600`，自动脱敏 token/authorization 字段）。

```sh
LOG="$LODY_DATA_DIR/logs/daemon-$(date +%F).jsonl"

# 1. 追踪 Kernel session 状态迁移（phase_before -> phase_after / stage / outcome / duration_ms）
tail -f "$LOG" | jq -c 'select(.fields.message == "session_kernel_step" or .message == "session_kernel_step")'

# 2. 观察三阶段 TurnFinalizationPipeline 执行与耗时/取消抢占
jq -c 'select((.fields.message // .message // "") | test("finaliz"))' "$LOG"

# 3. 检索全部带 error_code / error_class 的失败记录
jq -c 'select(.fields.error_code != null or .span.error_code != null)' "$LOG"
```

### 6.2 一键体检与诊断快照（`lody doctor` & `daemon/debug-snapshot`）

```sh
# 1. 运行本地 Rust CLI 一键体检（同时检查活跃 daemon 状态、logs/daemon-*.jsonl 与 sync-logs/）
LODY_DATA_DIR="$TEST_DATA_DIR" ./apps/cli-rs/target/debug/lody doctor --daemon --json | jq .
```

- **权限隔离说明**：`lody doctor --daemon` 以 `capabilities: ["raw-pipe-v1", "doctor-readonly"]` 连接 `lody-app-server` UDS，**不会抢占 DesktopHost epoch**，且服务端路由层白名单限定其仅可调用 `daemon/debug-snapshot`（只读、零密钥快照）。
- **关于 `--sync-log`**：Rust `lody doctor --daemon --json` 内部已聚合 `syncLogs`（扫描 `$LODY_DATA_DIR/sync-logs` 最近 7 天目录与文件元数据）；当前仓库中不存在独立的 `lody doctor --sync-log` 子命令或 `scripts/analyze-sync-log.mjs`。

### 6.3 推荐 6 个半天手测场景清单（建议按顺序 40 分钟走完）

先编译调试二进制并准备完全隔离的临时目录：
```sh
cargo build --manifest-path apps/cli-rs/Cargo.toml --locked --bin lody --bin lody-app-server
export TEST_DATA_DIR="$(mktemp -d /tmp/lody-rs-manual.XXXXXX)"
LODY_BIN="$PWD/apps/cli-rs/target/debug/lody"
```

1. **纯本地 / Selfhost 启动与 `lody doctor` 体检**：
   - 在隔离 `LODY_DATA_DIR=$TEST_DATA_DIR` 下执行 `LODY_DATA_DIR="$TEST_DATA_DIR" "$LODY_BIN" daemon start`（或前台 `daemon start-foreground`），验证 `$TEST_DATA_DIR/logs/daemon-*.jsonl` 权限为 `0600`；
   - 执行 `LODY_DATA_DIR="$TEST_DATA_DIR" "$LODY_BIN" doctor --daemon --json`，确认 `status`、`logs.recentErrors`、`syncLogs` 正常输出且零密钥泄露。
2. **本地 ACP（Claude / Codex / Antigravity）拉起、流式输出与取消/权限审批**：
   - 创建/绑定本地项目，触发真实本地 ACP CLI（或 `scripted-acp` 替身）发起一轮多工具调用对话，检查 `tool_call` 中 `_meta.claudeCode.toolResponse` 与 Antigravity `update_steps` → `plan` 正常渲染；
   - 途中触发 `session/cancel` 与权限请求拒绝/批准，确认 `TurnFinalizationPipeline` 释放 turn slot 后状态稳态回到 `idle`。
3. **强制 `kill -9` 崩溃残留 `processing` 重启自愈**：
   - 在 turn 运行写入 `status: "processing"` 与 `processingUserMsgId` 后，直接 `kill -9 <lody_pid>` 模拟宿主机断电/强杀；
   - 使用同一 `LODY_DATA_DIR` 重新拉起 daemon，观察启动对账 `reconcile_workspace_startup_processing` 将悬挂消息收敛为 interrupted/failed 并允许新 turn 继续执行（无二次自动重发）。
4. **双进程抢同一 `LODY_DATA_DIR` 的 `Conflict` 互斥与热交接**：
   - 在已运行 daemon 的 `TEST_DATA_DIR` 下再尝试启动第二个前台 daemon / `lody-app-server`；
   - 确认 `FileStorageLease` / `DataDirLock` 拒绝同版本或更低版本静默覆盖并返回 `Conflict`（`ERROR_CODE_LOCKED_SAME_OR_NEWER`）或按升级协议完成 `server/shutdown` 优雅排空交接。
5. **断网 / 401 刷新 / 恢复重连（`--features connected` 或本地模拟网关）**：
   - 使用 `cargo test -p lody-backend --test assumptions` 或本地 mock 网关制造一次 `401` 后刷新成功、以及同代连续两次 `401`；
   - 观察日志中 `AuthCell` 单飞刷新、`StreamBackoff` 指数退避，以及二次 `401` 触发 `AuthState::Revoked` 后立即取消整组工作区流任务。
6. **归档会话防 Schedule 唤醒验证**：
   - 将已有周期 `Schedule` 关联的会话标记为 `archived`，推进调度窗口触发一次 schedule tick；
   - 验证 `schedule_runner` 在 `is_session_archived_or_deleted` 拦截下既不向 inbox 准入也不向历史写入 turn，并返回 `ErrorCode::SessionArchived`（`409` / `-32004`）。

---

## 7. 当前已知边界与小批上线前置项

1. **默认对普通用户关闭的暴露护栏**：
   - Desktop 宿主侧（[`apps/electron/src/main/services/cli-service.ts`](../../apps/electron/src/main/services/cli-service.ts)）默认仍走 Node CLI，**仅当显式设置 `LODY_CLI_RUNTIME=rust` 时启用 Rust 二进制**（`LODY_CLI_RUNTIME=node` 强制回退 Node，且当磁盘缺失 Rust 二进制时安全回退 Node）。
2. **`SorbetControlPort` 真机黑盒对接**：
   - `lody-agent/src/sorbet.rs`（`SorbetControlPort`）与 `lody-runtime/src/sorbet_bridge.rs`（X-Wing `RPC_SECRET_V2` 解封网关 + Machine Flock `sorbetStore` 镜像）已就位；真实黑盒后端由 `@wibus-wee` 在 **`T7`** 独立接入。
3. **CI 依赖与 `R1` 前置条件**：
   - [`.github/workflows/rust-lody-rs.yml`](../../.github/workflows/rust-lody-rs.yml) 已升级为 `--workspace`（Clippy `-D warnings` + 全量 `cargo test --locked --workspace` + `lody-client`/`lody-mobile-uniffi` 禁传依赖检查）；
   - 目前阻塞 GitHub Hosted Runner 绿灯的外部前置项为 **`R1`：将 `loro-dev/loro-repo` 与 `loro-dev/flock`（及关联 Git 依赖）开源/公开，或在仓库配置可用的 `PRIVATE_SOURCE_APP_ID` / `LORO_REPO_TOKEN` 只读凭据**。
4. **已知非阻塞 P2 观察项**：
   - `crates/runtime/src/finalize_runner.rs` 中 `FinalizationStage::SyncGitState` 当前仅执行轻量 `git status --porcelain` 探活，完整的远端/工作树 git 状态同步扩展留待后续按实测需求演进；
   - `.github/workflows/rust-lody-rs.yml` 的 `Check formatting` 步骤目前仍按历史白名单 `-p` 逐个检查 crate，而 `cargo fmt --manifest-path apps/cli-rs/Cargo.toml --all --check` 已可通过，后续可统一收口为 `--all --check`。
