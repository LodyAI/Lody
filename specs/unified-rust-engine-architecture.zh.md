# Loro Engine 与 Lody 统一 Rust 架构及重构 Spec

Status: draft
Translation: pending

## 1. 术语与前置概念（Glossary）

为了让不熟悉代码库的新同学能直接看懂，先统一以下核心概念：

| 术语 | 通俗解释 |
|---|---|
| **CRDT（Loro / Flock / Roost）** | 支持离线编辑与多端无冲突自动合并的数据结构。本系统用到三种：`LoroDoc`（文档/富文本）、`Flock`（键值目录表，存工作区与机器元数据）、`Roost`（只追加流式历史，存对话消息）。 |
| **Durable Streams（`loro-streams`）** | 云端只追加字节流传输服务（支持 WebSocket 多路复用 / SSE / HTTP），只负责存和转发密文流，不理解业务内容。 |
| **`loro-repo-rs`（开源引擎）** | 开源、领域无关的通用 Rust 同步与加密引擎（公共物品），整合 `loro-repo-engine`（本地 SQLite WAL + CRDT + Streams 同步）、`loro-repo-client` Protocol SDK 与 `loro-e2ee` 套件。 |
| **`lody-rs`（Lody 统一 Rust Workspace）** | Lody 自有业务 Rust 代码仓/工作区，包含 `lody-core`、`lody-agent`（`@wibus-wee` 负责，封装 `lody-acp-rs` + Sorbet 黑盒，零 E2EE/Loro 依赖）、`lody-daemon`、`lody-client`、`lody-mobile-uniffi` 与 `lody-app-server`。 |
| **`lody-selfhost`** | 自部署产品形态：复用同一个 `lody-app-server` / 移动端 UniFFI 运行时（仅在运行时切换 `ServerProfile`），配合轻量自部署后端 `lody-backend-lite`。 |
| **E2EE 数据面 vs 控制面** | **数据面**只负责逐帧加解密与签名（如 `LSCE v2` + `content-v1`）；**控制面**负责成员准入、设备配对、密钥轮换与恢复。 |
| **Permission Ledger & Epoch** | 工作区公开签名的权限账本（记录成员、设备公钥与角色，防篡改与防分叉）；每次移除成员或换钥会升级一个 **Epoch（密钥代次）**，新代次内容被移除者解不开。 |
| **ExecutionIntent & Machine-Sharing** | Lody 专属的远程执行安全机制：前者给发往机器的消息/审批/定时任务附带设备签名与账本链头（防篡改、防分叉）；后者是机器主人复合签名的“允许团队使用我机器上的哪些项目”的策略。 |
| **App Server（`lody-app-server`）** | 桌面端常驻的单一 Rust 后台服务（类似 Codex App Server），统一托管同步、加密、客户端投影与守护执行，Electron 与 CLI 均作为薄客户端连入。 |
| **UniFFI & Ports** | **UniFFI** 将 Rust 核心编译为 iOS（Swift XCFramework）与 Android（Kotlin `.so`）原生库；**Ports** 是核心层对网络、时钟、随机数、系统钥匙串的抽象接口，用于跨端适配和单进程仿真测试。 |

---

## 2. 整体四层架构设计

目标是将 **通用同步与加密底座** 开源沉淀为 `loro-repo-rs`，并在 `lody-rs` 中划分四层职责：桌面端合体为单一常驻 `lody-app-server`，移动端仅进程内直嵌“客户端分支”，彻底告别常驻离屏 WebView；同时预留 `lody-selfhost` 边界。

```mermaid
flowchart TB
  subgraph SHELLS["终端薄壳（仅负责 UI 与 OS 能力）"]
    EL["Electron UI 与 Main - 窗口 / safeStorage / Passkey"]
    CLIRUN["CLI 薄入口 / 外部 ACP 适配器"]
    IOS["iOS Native - SwiftUI / Keychain"]
    AND["Android Native - Compose / Keystore"]
    TODAY["Today 按需轻量 WebView - 外挂 JS LoroDoc 副本"]
  end

  subgraph L3["Layer 3 · 桌面常驻服务（lody-rs）"]
    APPSRV["lody-app-server - 单进程守护 / UDS 与 Named Pipe / 角色隔离"]
  end

  subgraph L2["Layer 2 · 双端业务包装（lody-rs）"]
    DAEMON["Layer 2a · lody-daemon - 机器身份 / Worktree / 沙箱 / 执行鉴权 / RPC 服务端"]
    CLIENT["Layer 2b · lody-client - 个人身份 / Catalog 与 Session 投影 / 配对恢复 / RPC 客户端"]
    UNIFFI["lody-mobile-uniffi - UniFFI 0.32 绑定"]
  end

  subgraph L1["Layer 1 · 核心共用与 Agent 隔离层（lody-rs）"]
    CORE["lody-core - Workspace 路由与 Pin / Intent v2 / Sharing v4 / 附件加密 / LodyControlBackend"]
    AGENT["lody-agent (@wibus-wee) - lody-acp-rs + Sorbet 黑盒 (零 E2EE/Loro 依赖)"]
  end

  subgraph L0["Layer 0 · loro-repo-rs（开源公共物品）"]
    CLIENTSDK["loro-repo-client - Protocol SDK (InProcessTransport / IpcTransport)"]
    SYNC["loro-repo-engine - Loro / Flock / Roost / 单 SQLite WAL / WS 与 SSE / Ephemeral / FTS5 / Suspend"]
    E2EE["loro-e2ee 套件 - primitives PQ 与 X-Wing / protocol 纯状态机 / runtime 异步工作流与进程内 Keyring"]
    PORTS["可插拔 Ports - E2eeBackendPort / StreamsBackend / KekCustodyPort / Clock / CryptoRng"]
  end

  EL -->|"本地 Socket"| APPSRV
  CLIRUN -->|"本地 Socket"| APPSRV
  APPSRV --> DAEMON
  APPSRV --> CLIENT

  IOS -->|"进程内直调"| UNIFFI
  AND -->|"进程内直调"| UNIFFI
  UNIFFI --> CLIENT
  TODAY -.->|"loro_export_raw / import_raw / subscribe_updates"| CLIENT

  DAEMON --> CORE
  DAEMON --> AGENT
  CLIENT --> CORE
  CORE --> CLIENTSDK
  CORE --> E2EE
  CLIENTSDK -->|"InProcessTransport / IpcTransport"| SYNC
  E2EE -->|"进程内直驱 Keyring"| SYNC
  SYNC --> PORTS
  E2EE --> PORTS
```

### 关键边界说明

1. **开源边界（Layer 0 `loro-repo-rs` 保持零 Lody 耦合）**：
   - `loro-e2ee-primitives`（直接复用现有后量子 Rust 源码 `ML-DSA-65` + `X-Wing HPKE` + `P-384` + 规范 CBOR）与 `loro-e2ee-protocol`（Ledger v2、Epoch 轮换、配对、恢复保险库）做成**零 I/O 纯同步状态机**，通过 `ProtocolProfile` 参数化域分隔符（内置社区默认 Profile 与 Lody 0.21 零破坏兼容 Profile），未来可直接编出 WASM 复用到 Web 端。
   - `loro-e2ee-runtime` 只依赖抽象 `Ports`，第三方社区应用只要实现一个极薄的后端存储端口和系统钥匙串端口，即可直接搭建端到端加密多端同步应用。
   - `loro-repo-client` 作为 `loro-repo-rs` 的 Protocol SDK，通过 `InProcessTransport`（`lody-app-server` / `lody-mobile-uniffi` / `lody-sim` 进程内直连零开销调用）与 `IpcTransport`（独立进程/过渡期 Socket 连接）向 `lody-core` 提供统一房间与文档接口；`lody-core` 只依赖 `loro-repo-client` 与 `loro-e2ee-runtime`，不直接耦合引擎存储内部实现。
2. **Agent 黑盒隔离与桌面端权限隔离（Layer 1 / Layer 3）**：
   - `lody-agent`（`@wibus-wee` 负责）封装 `lody-acp-rs` 与 Sorbet 黑盒，**严格保持零 `loro-e2ee` 与零 `Loro` 依赖**，仅由 `lody-daemon` 调用，不向 `lody-client` 或移动端暴露。
   - 桌面端所有连接共用同一 `lody-app-server`，但按连接角色严格隔离权限：

```mermaid
flowchart LR
  R["Electron Renderer"] -->|"Role: UiClient - 仅读投影与发命令, 零密钥"| BUS["0600 UDS / Named Pipe"]
  M["Electron Main"] -->|"Role: DesktopHost - 注入 safeStorage KEK 与 Passkey"| BUS
  C["CLI 命令 / MCP"] -->|"Role: AgentRunner - 仅绑定 machine 身份"| BUS

  subgraph SRV["lody-app-server 单常驻进程（禁 core dump）"]
    BUS --> CL["lody-client"]
    BUS --> DM["lody-daemon"]
    DM --> AG["lody-agent"]
    CL --> LC["lody-core"]
    DM --> LC
    LC --> EN["loro-repo-client (InProcess) + loro-repo-engine + loro-e2ee-runtime"]
  end
```

3. **移动端零常驻 WebView + 局部难替换模块的外挂副本机制**：
   - iOS / Android 通过 `lody-mobile-uniffi` 进程内直接嵌入 `lody-client + lody-core + loro-repo-rs`，**完全不打包** `lody-daemon`、`lody-agent`、本地 Socket Server 和桌面依赖（PTY/QuickJS）。
   - 对于富文本编辑器等局部难替换模块（如 Today WebView），1.0 保留**按需加载、离开即销毁的轻量 JS `LoroDoc` 外挂副本**，通过 `loro_export_raw` / `loro_import_raw` / `doc_subscribe_updates` 三个原语直挂背后的 `loro-repo-engine`：WebView 只在编辑期交换当前页面的原生 Loro 增量字节，同步、加密、目录与持久存储全部留在 Rust 内完成。

4. **自部署（`lody-selfhost`）3 条预留隔离约束**：
   - `lody-selfhost` 复用同一套 `lody-app-server` 与 `lody-mobile-uniffi` 客户端运行时，仅在运行时切换配置并对接 `lody-backend-lite`；1.0 编码期必须守住以下三条隔离约束：
     1. **`LodyControlBackend` Trait**：`lody-core` 对认证、账本、配对、成员管理与 Streams Token 的控制面调用全部收敛于 `LodyControlBackend` Trait；官方托管（Convex）与自部署（`lody-backend-lite`）各自提供独立实现。
     2. **运行时 `ServerProfile` + `/.well-known/lody-server.json` 发现**：客户端不硬编码云端域名与端点，连接实例时通过 `/.well-known/lody-server.json` 发现并构建运行时 `ServerProfile`（控制面基址、Streams 端点、认证方式与能力声明）。
     3. **`server_id = sha256(canonicalSiteOrigin)` 存储与 Custody 命名空间隔离**：本地 SQLite 数据目录、缓存、Keychain/safeStorage KEK 槽位与设备身份全部按 `server_id = sha256(canonicalSiteOrigin)` 分桶隔离，保证官方云与不同自部署实例之间零串用、零污染。

---

## 3. 新架构带来的核心收益

1. **彻底消除移动端内存与生命周期顽疾**：告别常驻离屏 WebView（浏览器进程 + JS 引擎 + Base64 WASM + 1×1 保活 Hack + 心跳 Watchdog），Android 还能一步同时完成去 WebView 与补齐 E2EE 0.21。
2. **一份 Rust 核心全端复用，消除多语言漂移**：桌面、iOS、Android 共享同一套同步、加密、RPC 与会话投影代码；Electron 变超薄壳，大幅压缩跨进程 IPC 与序列化开销。
3. **安全性实质跃升**：E2EE 控制面与 `loro-repo-engine` 进程内直连，取消跨 IPC 传输二进制密钥帧；Rust 类型系统与 `Zeroizing` 内存模型提前消灭大量空值与状态错误。
4. **单进程确定性仿真，根治时序与并发 Bug**：核心逻辑禁绝直接调用系统时钟/随机数/网络，全部通过 `Ports` 在单进程内用虚拟时钟与故障注入确定性复现。

```mermaid
flowchart LR
  SEED["固定 u64 Seed + tokio start_paused"] --> SIM

  subgraph SIM["lody-sim 单进程仿真世界"]
    N1["Owner Desktop 节点"]
    N2["Member iOS 节点 - 注入 suspend/resume"]
    N3["Guest / Daemon 节点"]
    N1 & N2 & N3 --> S1["SimStreamsCloud - WS/SSE/401/409/410/并发竞争"]
    N1 & N2 & N3 --> S2["SimControlCloud - Ledger CAS/Mailbox 乱序延迟"]
    N1 & N2 & N3 --> S3["SimClock & CrashableStorage - 虚拟跳时/断电重启"]
  end

  SIM --> INV["每步全局不变量断言: Canary 零明文泄漏 / 最终一致 / 吊销失败关闭 / 重试绝不重签"]
```

---

## 4. 针对 `arch/rust-cli-daemon-analysis` 分支的重构建议

现有分支 `origin/arch/rust-cli-daemon-analysis`（`apps/cli-rs/`，18 个 crate）已经具备极佳的工程基础，**不要推倒重来，直接以此为基底做拆分升级**。

### 当前分支的 3 个结构性缺口
1. **E2EE 仍是占位/v0**：`engine/src/hub.rs` 仍用 `ed25519-dalek` 与 fallback 种子，`engine/src/intent.rs` 仍是 `execution-intent/v1`（缺少 0.21 后量子体系、Ledger v2、Epoch、Recovery、MachineSharing v4 与分叉声明）。（补注 2026-12-22：这一条描述的是当时的分支。现在执行意图是 `execution-intent/v2`，机器共享策略是 v4，加密代码在 loro-repo 的 `loro-e2ee-core` 和 `loro-e2ee` 两个 crate 中。）
2. **共用层与桌面 Daemon 依赖混装**：`apps/cli-rs` 将可复用的云端/同步代码（`convex_client`、`loro_streams`、`session_loro`、`history`）与桌面专属依赖（`portable-pty`、`sysinfo`、`rquickjs`、`fd-lock`、`axum`）放在同一视角，无法直接给移动端编译。
3. **缺少 Client 分支与移动端适配**：无 `lody-client` 视图投影层，且上游 `loro-roost` 仍间接引入 `native-tls`/`openssl-sys`，阻塞移动端纯 `rustls` 编译。

### 具体拆分与重构映射

```mermaid
flowchart LR
  subgraph OLD["现状：apps/cli-rs（18 个 crate）"]
    O_CORE["lody-engine / lody-backend / lody-ports / lody-wire"]
    O_E2EE["hub.rs (Ed25519 占位) + intent.rs (v1)"]
    O_DMN["lody-kernel / acp / worktree / sandbox / sqlite / runtime / entry"]
    O_GATE["lody-arch-check + lody-conformance"]
  end

  subgraph NEW["目标：loro-repo-rs + lody-rs 统一 Workspace"]
    N_L0["Layer 0 (loro-repo-rs): loro-repo-engine + loro-repo-client + loro-e2ee-*"]
    N_L1["Layer 1 (lody-rs): lody-core + lody-agent (@wibus-wee)"]
    N_L2A["Layer 2a (lody-rs): lody-daemon (复用 kernel/worktree/sandbox + 调 lody-agent)"]
    N_L2B["Layer 2b (lody-rs): lody-client + lody-mobile-uniffi（新增）"]
    N_L3["Layer 3 (lody-rs): lody-app-server（整合原 bins/lody + native-repo-host）"]
    N_GATE["升级 lody-arch-check + lody-sim + lody-conformance"]
  end

  O_CORE -->|"拆出零桌面依赖部分"| N_L1
  O_CORE -->|"仅 Daemon 专用部分留在此层"| N_L2A
  O_E2EE -->|"替换为 0.21 完整实现"| N_L0
  O_E2EE -->|"升级为 v2"| N_L1
  O_DMN -->|"acp 拆入 lody-agent, 其余复用"| N_L2A
  N_L1 --> N_L2B
  N_L2A & N_L2B --> N_L3
  O_GATE -->|"扩展四层 DAG 门禁"| N_GATE
```

### 四条必须立刻锁死的重构护栏
1. **升级 `lody-arch-check`（`architecture_gate.rs`）**：把现有 `cargo_metadata` DAG 检查扩展为四层门禁——**强制禁止 `lody-core` 和 `lody-client` 依赖 `lody-daemon`、`lody-agent`、`lody-acp-rs`、`lody-worktree`、`portable-pty`、`rquickjs`、`sysinfo`、`axum`**，并强制 `lody-agent` 零 E2EE / Loro 依赖；延续 `unsafe_code = "forbid"`、`unwrap = 0`、`SystemTime::now` 限额。
2. **保留 `lody-conformance` 双栈对拍**：继续跑 Node vs Rust A/B 行为对比与 `Node → Rust → Node` 共享目录切换，确保重构零回归。
3. **升级 `hub.rs` 为正式 0.21 Keyring 驱动**：删除 fallback genesis/seed 逻辑，进程内直连 `loro-e2ee-runtime`。
4. **清除移动端编译阻断**：移除 `loro-roost` 的 `native-tls`/`openssl-sys` 传递依赖；为 `loro-repo-engine` 增加 `suspend()/resume()`（停后台任务并 `WAL TRUNCATE` 防 iOS `0xdead10cc`）；为 Android 配齐 `rustls-platform-verifier` JNI 初始化与 16 KB ELF 页对齐。

---

## 5. 五周落地排期（Nightly 先行 → Lody 1.0）

| 阶段 | 核心交付 | 验收与测试闭环 |
|---|---|---|
| **Week 1（本周）** | 1. 修复 Electron `platform.ts` 时序并在 **Nightly 默认开启现有 `loro-repo-rs` 数据面** + 放开 Nightly 本地设置开关手动切换（去掉远程熔断复杂度，保留现成回滚写回兜底）；2. 清理 `loro-roost` `native-tls`，跑通 iOS/Android 首次 Rust 交叉编译；搭建统一 Workspace 与 `lody-arch-check` 新门禁 | Nightly 实测发布；CI 通过双端交叉编译与 DAG 检查 |
| **Week 2** | 落地开源 `loro-e2ee-primitives / protocol / runtime` 与 `loro-repo-client`（`InProcessTransport` / `IpcTransport`）；`loro-repo-engine` 补齐 `suspend()/resume()` 与 Ephemeral；搭通 `lody-sim` 仿真底座 | 100% 通过独立 Python/TS 黄金向量；`lody-sim` 跑通轮换/断电/移除/Canary 混沌测试 |
| **Week 3** | 从 `apps/cli-rs` 拆出 `lody-core`（含 `LodyControlBackend` / `ServerProfile` / `server_id` 隔离）、`lody-agent`（`@wibus-wee`）与 `lody-daemon`；实现 `lody-client` 核心投影；组装 `lody-app-server` 灰度切入桌面 Nightly | `lody-conformance` + `e2ee-lab` 跑通 Rust↔TS/Web 混跑与零明文泄漏验收 |
| **Week 4** | 产出 `lody-mobile-uniffi`（XCFramework + `cargo-ndk` `.so`）；**Android 率先切入**（去 WebView + 补齐 E2EE 0.21）；**iOS 紧接替换**离屏 `WKWebView`（Today 保留轻量 JS `LoroDoc` 外挂编辑副本） | 双端真机内存、冷启、后台挂起（无 `0xdead10cc`）与跨端 E2EE 验收 |
| **Week 5（1.0 冲刺）** | 桌面 + iOS + Android + Web 四端 E2EE 0.21 联合压测、缺陷收敛与 Lody 1.0 发版 | 全链路回归 + Canary 审计通过 |
