# 解耦云盘文件系统底座（CloudFS）

Status: draft
Translation: current

[English](cloudfs-foundation.md)

## 场景与决策

Lody 需要一套统一的文件系统形态存储底座，用于承载多个不绑定单一机器的跨端能力：

- **Bot 记忆（Bot Memory）**：基于 Markdown 的记忆库（`SOUL.md`、`MEMORY.md` 与笔记），
  随 Bot 在用户本地机器与云机器之间自由切换并保持同步。
- **无设备绑定项目（Device-unbound projects）**：不再绑定到单个 `machineId`，可在任意
  在线的本地设备或云端机器上随时打开并继续工作。
- **工作区资产（Workspace artifacts）**：将 Agent 产出的报告、文档与产物作为团队工作区
  资产跨对话、跨端共享与检索，而不是困在某一条会话或某一台机器内。

对于需要挂载的工作负载，挂载后的存储就是一个普通文件系统目录，标准 Shell、搜索与编辑工具
都可以直接使用，无需额外包装；对于由 Daemon 统一管理的场景（如 Bot 记忆），同一底座也提供
纯数据面 API，无需宿主机挂载。默认本地构建必须能在零云端依赖下离线可用，并且用户应能随时
按需将本地卷升级到云端，不丢失文件或逻辑 ID。

本 Spec 在 `packages/cloudfs/` 下定义一套**独立且与 Lody 业务完全解耦的 Rust Workspace**，
通过同一套契约抽象支持两种后端：

1. **纯本地后端（`cloudfs-local`）**：服务离线场景与默认开源本地构建。
2. **托管版 TiDB Cloud Filesystem 后端（`cloudfs-tidbfs` + `cloudfs-tidbfs-mount`）**：
   对接 PingCAP 托管的 TiDB Cloud Filesystem（底层引擎为开源项目 Drive9，`mem9-ai/drive9`）。

底座内不包含任何 Lody 业务概念（不引入 Bot、Session、Flock、版本历史策略或私有后端类型）；
Lody 业务侧仅在组合边界通过薄适配层将各自命名空间与业务策略映射到底座之上。

## 架构与 Crate 边界

`packages/cloudfs/` 作为独立顶层 Rust Workspace（沿用 `packages/iroh-native/` 的独立包
先例），工具链与工程约束与 `apps/cli-rs` 保持一致（`edition = "2024"`、
`rust-version = "1.91"`、`#![forbid(unsafe_code)]`，并复用 `reqwest`、`tokio` 等主干依赖族）。

```mermaid
flowchart TB
  subgraph LODY["Lody 业务适配层（位于 packages/cloudfs 之外）"]
    MEM["Bot 记忆适配"]
    PROJ["无设备绑定项目适配"]
    ART["工作区 Artifacts 适配"]
  end

  subgraph CLOUDFS["packages/cloudfs（零 lody-* 内部依赖）"]
    CORE["cloudfs-core\n中立 Trait、VolumePath、迁移器、错误码"]
    LOCAL["cloudfs-local\n本地目录实现 + DirectLocal 直通挂载"]
    TIDB["cloudfs-tidbfs\n纯 Rust TiDB FS HTTP 数据面客户端"]
    MOUNT["cloudfs-tidbfs-mount\n托管 drive9 CLI 挂载控制器（仅 CLI 使用）"]
  end

  subgraph EXT["外部平面"]
    CTRL["云端控制面\nFS 创建、配额同步、Scoped Token 签发"]
    DATA["TiDB Cloud Filesystem\n区域端点 https://region.drive9.ai"]
  end

  MEM --> CORE
  PROJ --> CORE
  ART --> CORE

  LOCAL -.实现.-> CORE
  TIDB -.实现.-> CORE
  MOUNT -.实现.-> CORE
  MOUNT --> TIDB

  TIDB --> DATA
  MOUNT --> DATA
  CORE -.CredentialProvider.-> CTRL
```

| Crate | 职责 | 消费方 |
| --- | --- | --- |
| `cloudfs-core` | 厂商中立 Trait（`FsStore`、`CredentialProvider`、`MountManager`）、`VolumeTarget`、`VolumePath`、`VolumeMigrator`、错误类型与内存测试 Fake | 所有调用方 |
| `cloudfs-local` | 本地目录实现的 `FsStore` 与零开销 `DirectLocal` 直通挂载 | 本地构建与云端连接构建 |
| `cloudfs-tidbfs` | 面向 TiDB Cloud Filesystem 区域端点的纯 Rust HTTP 数据面客户端（无 OS 挂载与子进程依赖） | 连接版 CLI Daemon；后续可直接复用于桌面（`lody-app-server`）与移动端（`lody-mobile-uniffi`） |
| `cloudfs-tidbfs-mount` | 面向托管 `drive9` 二进制的宿主机挂载生命周期封装（`mount`、`status`、`drain`、`unmount`） | 仅连接版 CLI Daemon（`lodyd`） |

将 `cloudfs-tidbfs`（纯数据面）与 `cloudfs-tidbfs-mount`（宿主机挂载控制器）分离，确保两项关键性质：

- `apps/cli-rs` 默认 `local` 构建仅链接 `cloudfs-core` 与 `cloudfs-local`，本地开源二进制内
  完全不包含云端传输或挂载代码。
- 桌面端（`lody-app-server`）与移动端（`lody-mobile-uniffi`）后续可直接引入 `cloudfs-tidbfs`
  做直连读写，而不会拖入宿主机 FUSE 或进程拉起依赖。

## 核心契约

### 卷定位与凭证注入

每个卷通过显式区分后端的 `VolumeTarget` 寻址：

```rust
pub enum VolumeTarget {
    Local {
        root_dir: PathBuf,
    },
    TiDbFs {
        region: String,
        endpoint: Url,
        root_prefix: VolumePath,
    },
}

pub enum AccessMode {
    ReadOnly,
    ReadWrite,
}

pub struct FsCredential {
    pub token: SecretString,
    pub expires_at_ms: Option<i64>,
}

#[async_trait]
pub trait CredentialProvider: Send + Sync {
    async fn get_token(&self, target: &VolumeTarget, access: AccessMode) -> CloudFsResult<FsCredential>;
    async fn refresh_token(&self, target: &VolumeTarget, access: AccessMode) -> CloudFsResult<FsCredential>;
}
```

- **区域端点强绑定**：TiDB Cloud Filesystem Token 仅对该文件系统所属的区域 URL 生效（例如
  `https://aws-us-east-1.drive9.ai`）；`https://api.drive9.ai` 会拒绝 TiDB FS Token，绝不允许
  作为默认回退地址。
- **控制面与数据面严格隔离**：TiDB Cloud API Key 与文件系统 Owner Token 仅保存在云端控制面，
  绝不下发到 CLI 二进制、客户端或 `~/.drive9/config`。CLI 与客户端运行时仅通过
  `CredentialProvider` 获取短时效、按路径与操作受限的 Scoped FS Token。
- **单次刷新重试**：遇到 HTTP `401` 时，`cloudfs-tidbfs` 最多触发一次 `refresh_token` 并重试
  幂等请求；凭证仅发送到 HTTPS 或本机回环 HTTP 地址，严禁写入日志。

### 数据面（`FsStore`）

`LocalFsStore` 与 `TiDbFsStore` 实现完全一致的数据面契约：

```rust
#[async_trait]
pub trait FsStore: Send + Sync {
    async fn stat(&self, path: &VolumePath) -> CloudFsResult<FileStat>;
    async fn list(&self, prefix: &VolumePath) -> CloudFsResult<Vec<FileEntry>>;
    async fn read(&self, path: &VolumePath) -> CloudFsResult<FileContent>;
    async fn read_stream(&self, path: &VolumePath) -> CloudFsResult<ByteStream>;

    async fn write(&self, path: &VolumePath, data: Bytes, opts: WriteOptions) -> CloudFsResult<WriteResult>;
    async fn write_stream(&self, path: &VolumePath, stream: ByteStream, size: u64, opts: WriteOptions) -> CloudFsResult<WriteResult>;

    async fn mkdir(&self, path: &VolumePath) -> CloudFsResult<()>;
    async fn rename(&self, from: &VolumePath, to: &VolumePath, overwrite: bool) -> CloudFsResult<()>;
    async fn delete(&self, path: &VolumePath, expected_revision: Option<i64>) -> CloudFsResult<bool>;

    async fn search(&self, query: SearchQuery) -> CloudFsResult<Vec<SearchHit>>;
    async fn find(&self, query: FindQuery) -> CloudFsResult<Vec<FileEntry>>;
}
```

- **`VolumePath` 校验**：规范化 POSIX 相对路径（仅允许 `/` 分隔符），拒绝空段、`.` / `..` 穿越、
  控制字符、反斜杠，并在本地后端拒绝符号链接逃逸。
- **CAS 乐观锁版本控制**：`WriteOptions.expected_revision` 支持无条件覆盖（`None`）、仅新建
  （`Some(0)`）与条件更新（`Some(rev)`），版本不匹配时返回 `CloudFsError::RevisionConflict`。
- **分级传输**：`cloudfs-tidbfs` 对小文件走 `/v1/fs/*`（并在合适场景使用 `/v1/fs:batch-stat`、
  `/v1/fs:batch-read-small`、`/v1/fs:batch-write` 批量接口），对大文件走 `/v2/uploads/*` 预签名
  分片流式上传。
- **显式错误枚举**：`NotFound`、`AlreadyExists`、`RevisionConflict`、`InvalidPath`、
  `TokenExpired`、`ScopeDenied`、`QuotaExceeded`、`PayloadTooLarge`、`Unsupported`、
  `Unavailable`。
- **预留扩展接缝**：`cloudfs-core` 预留实时事件订阅（`EventWatcher`，对应 `/v1/events` SSE）
  与写时复制隔离层（`LayerStore`，对应 `/v1/layers`）的可选 Trait 接缝，v1 不强制实现。

### 宿主机挂载生命周期（`MountManager`）

挂载接口将任意卷暴露为宿主机上的普通本地目录，供 Agent 与本地工具直接使用：

```rust
pub enum MountProfile {
    /// Small-file workloads (e.g. Artifacts): prioritize cross-device visibility (close-sync on FUSE).
    ImmediateSync,
    /// Code workspaces: enable local overlay rules (e.g. coding-agent) so dependencies/build outputs stay local.
    CodingWorkspace,
}

pub enum MountMode {
    DirectLocal,
    Fuse,
    WebDav,
}

pub struct MountedVolume {
    pub id: MountId,
    pub local_path: PathBuf,
    pub mode: MountMode,
}

#[async_trait]
pub trait MountManager: Send + Sync {
    async fn mount(&self, req: MountRequest) -> CloudFsResult<MountedVolume>;
    async fn status(&self, id: &MountId) -> CloudFsResult<MountStatus>;
    async fn drain(&self, id: &MountId, timeout: Duration) -> CloudFsResult<()>;
    async fn unmount(&self, id: &MountId) -> CloudFsResult<()>;
}
```

- **本地直通**：挂载 `VolumeTarget::Local` 时直接返回本地目录路径（`MountMode::DirectLocal`），
  零子进程、零驱动，`drain` 与 `unmount` 均为空操作。上层调用方无需区分本地与云端。
- **v1 托管 TiDB FS 挂载（先简后繁）**：`cloudfs-tidbfs-mount` 封装经校验的托管 `drive9`
  可执行文件（通过 Lody 既有运行时产物分发通道下发），不在 Rust 中重复实现 FUSE 或 WebDAV：
  - **Linux（云机器、容器、Linux 桌面）**：使用 `--mode=fuse --supervise-foreground`，其中
    `ImmediateSync` 选 `--durability=close-sync`，`CodingWorkspace` 选 `--profile=coding-agent`。
  - **macOS / Windows**：v1 直接交给 `drive9 mount --mode=auto`（默认 WebDAV；macOS 在显式指定
    且本机安装 macFUSE/FUSE-T 时可用 FUSE）。若后续桌面实战暴露出明确体验痛点，可在
    `MountManager` 后平滑接入新驱动（例如本地双向镜像同步），不影响上层接口。
- **凭证与进程卫生**：`cloudfs-tidbfs-mount` 仅通过子进程环境变量或私有管道注入短期 Token，
  绝不放进命令行参数，也不写入 `~/.drive9/config`。挂载进程绑定 `lodyd` 生命周期，在退出、
  切机或云机器休眠前必须先执行 `drain` 再 `unmount`。

### 按需 Local ↔ Cloud 升级迁移（`VolumeMigrator`）

将本地卷按需升级到 TiDB Cloud Filesystem（以及反向导出回本地目录）作为底座一等原语提供：

```rust
pub struct MigrationOptions {
    pub exclude_globs: Vec<String>,
    pub conflict_policy: MigrationConflictPolicy, // SkipIdentical | Overwrite | FailOnConflict
    pub verify_checksum: bool,
    pub concurrency: usize,
}
```

1. **预检（`plan`）**：扫描源与目标、应用排除规则（如临时文件或本地构建缓存），汇总待传文件数、
   总字节数、内容一致跳过数与冲突列表，便于调用方提前展示进度并预检 TiDB FS 配额。
2. **冻结与刷盘**：调用方对逻辑卷加独占写锁；若卷已挂载则先调用 `drain`。
3. **幂等传输（`execute`）**：基于 SHA-256 摘要比对传输，中途失败可在 `SkipIdentical` 策略下
   安全续传；小文件批量上传，大文件流式分片上传。
4. **切换前校验**：启用 `verify_checksum` 时，在 `execute` 返回成功前校验目标端文件数、大小与摘要。
5. **非破坏性切换**：`VolumeMigrator` 绝不删除源数据。仅当 `execute` 成功后，调用方才原子更新
   目录元数据（例如把 `storage` 从 `local` 翻转为 `cloud`，逻辑 ID 与既有绑定保持不变）。

## 租户、计费与客户端边界

### 工作区租户粒度与计费分工

- **默认租户粒度**：**1 个 Workspace = 1 个托管 TiDB Cloud Filesystem**，内部按前缀划分子域
  （`/memories/<id>`、`/projects/<id>`、`/artifacts/...`），并通过 TiDB FS Scoped Token 对不同
  消费方实施最小路径权限隔离。由于 `VolumeTarget::TiDbFs` 同时携带 `endpoint` 与 `root_prefix`，
  未来若单个超大项目需要拆出独立文件系统，底座接口无需改动。
- **由 TiDB Cloud Filesystem 原生承担**：按单个文件系统维度的硬配额拦截（`max_storage_size`、
  `max_file_size`、`max_file_count`，通过 TiDB Cloud 管理配额 API 动态配置；触顶后仍可读、新写
  返回 `QuotaExceeded`）、实时存储与文件数用量查询，以及按文件系统的标签成本归因。
- **仍需由 Lody 云端控制面承担**：
  1. 套餐与配额同步：将工作区订阅套餐映射并同步为对应 TiDB FS 的配额参数。
  2. 读写请求与出流量成本防护：TiDB FS 配额只约束存储容量与文件数，**不限制**月度读写请求次数与
     公网出流量。因此代码项目挂载必须默认启用本地 Overlay（`CodingWorkspace`）以拦截高频依赖与
     构建流量，并辅以控制面异常用量监控。
  3. 文件系统创建、Scoped Token 签发/吊销，以及工作区停用或降级回收生命周期。

### 客户端与安全边界

- **CLI Daemon（`lodyd`）**：宿主机挂载（`MountManager`）、本地卷与 Local ↔ Cloud 迁移的唯一
  执行者。
- **桌面端、移动端与 Web 端**：
  - Agent 文件系统挂载完全不涉及前端客户端。
  - v1 阶段客户端沿用现有 Workspace Flock 目录 + 在线机器 Daemon RPC 模式（与
    [`use-memory-catalog.ts`](../packages/components/src/hooks/use-memory-catalog.ts) 中
    `machine/memory-repo` 路径一致）。
  - 由于 `cloudfs-tidbfs` 不含宿主机挂载依赖，桌面端（`lody-app-server`）与移动端
    （`lody-mobile-uniffi`）后续可直接内嵌它，在无机器在线时直连 TiDB FS HTTPS 读写。
  - Web 浏览器无法直接请求 `*.drive9.ai`（`drive9-server` 不返回浏览器 CORS 响应头）；若后续
    需要 Web 在无机器在线时访问云盘，需由云端控制面提供一层薄代理。
- **公开本地构建与 E2EE 边界**：
  - 默认开源 `local` 构建不链接 `cloudfs-tidbfs` 或 `cloudfs-tidbfs-mount`，不发起任何云端请求。
  - 托管 TiDB Cloud Filesystem 使用服务端 KMS 静态加密而非客户端 E2EE（且服务端检索依赖服务端
    可读明文）。加密工作区因此保持 fail-closed，不挂载托管云盘，除非后续专门设计并批准客户端
    加密方案。

## Lody 业务接入映射（后续阶段）

底座本身对以下业务无感知，后续由 Lody 侧薄适配层接入：

| Lody 业务域 | 卷内前缀 | 使用的底座能力面 | 版本历史与溯源（业务层职责） |
| --- | --- | --- | --- |
| Bot 记忆（[`lody-memory.zh.md`](lody-memory.zh.md)） | `/memories/<memoryId>` | `FsStore` + `VolumeMigrator`（Daemon 经 `lody_memory_*` 工具与 UI RPC 读写，无需宿主机挂载） | 暂定方案：Daemon 将明文 Markdown 写入 `FsStore`，并在每次写入入口顺手将不可变快照（`blobs/<sha256>` + 含 `userId`/`botId`/`sessionId`/`turnId` 的 `commits/<ts>-<id>.json`）追加至同库 `.history/`（由 `lody_memory_*` 工具层像当前 `.git/` 一样屏蔽路径），支持非破坏性前向回滚与 Local → Cloud 历史无损迁移 |
| 工作区 Artifacts | `/artifacts/shared`、`/artifacts/sessions/<sessionId>` | `FsStore` + `MountManager`（`ImmediateSync`）+ `VolumeMigrator` | 不可变产出或按需由业务层附加标签元数据（`session`、`bot`、`project`） |
| 无设备绑定项目（[`workspace-project.ts`](../packages/shared/src/workspace-project.ts)） | `/projects/<projectId>` | `MountManager`（`CodingWorkspace`）+ `FsStore` + `VolumeMigrator` | Git 继续承担代码版本历史；CloudFS 负责跨机保留工作区状态 |

## 待决问题

1. **单组织文件系统数量上限**：需向 PingCAP 确认付费绑卡后单个 TiDB Cloud 组织/区域允许创建的
   TiDB Cloud Filesystem 数量上限，以及大规模工作区场景是否需要提额或使用共享池形态。
2. **单文件系统请求数与出流量账单导出**：需确认 TiDB Cloud 账单/用量导出 API 的粒度，以支撑
   控制面对单工作区异常读写请求或出流量费用的监控与告警。
3. **既有本地 Git 记忆库的过渡策略**：需决定现有 `<LODY_DATA_DIR>/memories/<memoryId>/.git`
   在升级时是将既有 Git 提交导入 `.history/`、在本地保留只读旧 Git 回退，还是从升级时刻起
   记录新快照历史。
4. **v1 之后 macOS/Windows 桌面挂载体验**：需在真实使用中验证 `drive9 mount --mode=auto`
   （macOS/Windows 默认 WebDAV、Windows 需盘符）是否足够，或何时引入 macOS FUSE-T 引导与
   纯 Rust `cloudfs-mirror` 驱动。
5. **多设备并发直接写入挂载卷**：需决定何时针对多端同时编辑的共享挂载项目启用 Drive9 LayerFS
   单回合隔离与冲突感知合并，以及 SSE `/v1/events` 实时事件订阅。

## 证据

- **已核查的仓库文件**：
  - [`specs/lody-memory.zh.md`](lody-memory.zh.md)、
    [`packages/cloud-api/src/memory-storage.ts`](../packages/cloud-api/src/memory-storage.ts)、
    [`packages/shared/src/memory-repo.ts`](../packages/shared/src/memory-repo.ts)、
    [`packages/platform/src/cloud-port.ts`](../packages/platform/src/cloud-port.ts)、
    [`apps/cli/src/memory/AGENTS.md`](../apps/cli/src/memory/AGENTS.md)、
    [`apps/cli/src/memory/local-backend.ts`](../apps/cli/src/memory/local-backend.ts)、
    [`apps/cli/src/memory/service.ts`](../apps/cli/src/memory/service.ts) 与
    [`packages/components/src/hooks/use-memory-catalog.ts`](../packages/components/src/hooks/use-memory-catalog.ts)。
  - [`specs/rust-cli-daemon-architecture.zh.md`](rust-cli-daemon-architecture.zh.md)、
    [`apps/cli-rs/AGENTS.md`](../apps/cli-rs/AGENTS.md)、
    [`apps/cli-rs/Cargo.toml`](../apps/cli-rs/Cargo.toml)、
    [`apps/cli-rs/crates/arch-check/tests/architecture_gate.rs`](../apps/cli-rs/crates/arch-check/tests/architecture_gate.rs)、
    [`packages/iroh-native/AGENTS.md`](../packages/iroh-native/AGENTS.md)、
    [`packages/platform/src/runtime-artifacts.ts`](../packages/platform/src/runtime-artifacts.ts)
    与 [`packages/shared/src/workspace-project.ts`](../packages/shared/src/workspace-project.ts)。
- **已核查的上游资料（截至 2026-12-24）**：
  - `mem9-ai/drive9`（`main`）：`README.md`、`pkg/server/server.go`（路由表与无浏览器 CORS 头）、
    `pkg/server/tokens.go`、`pkg/server/quota.go`、`pkg/server/admin_tenants.go`、
    `pkg/server/tidbcloud_iam.go`、`cmd/drive9/cli/mount.go`、`cmd/drive9/cli/mount_webdav.go`、
    `cmd/drive9/cli/fuse_bridge_windows.go`、`clients/drive9-rs/Cargo.toml`（v0.2.0、MSRV 1.95、
    缺失 SSE/Token/LayerFS/Batch）、`clients/drive9-js/src/{events,tokens,transaction}.ts`、
    `docs/design/metadata-schema-refactor.md`、`docs/design/fuse-durability-policy.md`、
    `docs/design/fuse-mount-supervision.md`、`docs/design/pack-unpack-profile-spec.md`、
    `docs/design/git-fast-clone-workspace.md`、`docs/guides/quota.md`、
    `docs/guides/sse-notifications.md`、`docs/guides/typescript-sdk-integration.md`、
    `docs/specs/cache-invalidation.md` 与 `docs/posix-compatibility-report.md`。
  - TiDB Cloud Filesystem 官方文档（`docs.pingcap.com`）：区域 `*.drive9.ai` 端点规则、控制面
    API Key 与数据面 FS/Scoped Token 分离、各平台挂载驱动矩阵、按量计费维度以及免费/付费配额行为。
- **已实现的底座 Workspace**：
  - [`packages/cloudfs/Cargo.toml`](../packages/cloudfs/Cargo.toml)、
    [`packages/cloudfs/AGENTS.md`](../packages/cloudfs/AGENTS.md)、
    [`packages/cloudfs/crates/cloudfs-core`](../packages/cloudfs/crates/cloudfs-core/Cargo.toml)、
    [`packages/cloudfs/crates/cloudfs-local`](../packages/cloudfs/crates/cloudfs-local/Cargo.toml)、
    [`packages/cloudfs/crates/cloudfs-tidbfs`](../packages/cloudfs/crates/cloudfs-tidbfs/Cargo.toml)
    与 [`packages/cloudfs/crates/cloudfs-tidbfs-mount`](../packages/cloudfs/crates/cloudfs-tidbfs-mount/Cargo.toml)。
- **尚未接入或实网验证**：尚未接入任何 Lody 业务适配层（Bot 记忆、无设备绑定项目、
  工作区 Artifacts）与云端控制面 Token 签发服务；托管 TiDB Cloud Filesystem 的实网延迟、
  配额拦截与跨系统挂载表现均待实网阶段验证。
