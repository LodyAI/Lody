# Decoupled Cloud Filesystem Foundation (CloudFS)

Status: draft
Translation: current

[中文](cloudfs-foundation.zh.md)

## Scenario and decision

Lody needs a single filesystem-shaped storage foundation that can serve multiple
cross-device features without binding them to one machine:

- **Bot Memory**: Markdown memory repositories (`SOUL.md`, `MEMORY.md`, notes)
  that follow a Bot across local machines and cloud machines.
- **Device-unbound projects**: workspaces that can open on any online user
  machine or cloud machine instead of being pinned to a single `machineId`.
- **Workspace artifacts**: Agent outputs managed as durable, searchable
  workspace assets rather than files trapped inside one session or host.

For workloads that mount a volume, the mounted storage is an ordinary
filesystem directory so standard shell, search, and editing tools work without
custom wrappers. For daemon-managed workloads such as Bot Memory, the same
foundation exposes a direct data-plane API without requiring a host mount.
Default local builds must remain completely usable offline without any cloud
dependency, and users must be able to upgrade a local volume to the cloud on
demand without losing files or logical IDs.

This Spec defines a **standalone, business-agnostic Rust workspace** under
`packages/cloudfs/` built around two backends sharing one contract:

1. **Pure local backend (`cloudfs-local`)** for offline and local-only builds.
2. **Managed TiDB Cloud Filesystem backend (`cloudfs-tidbfs` +
   `cloudfs-tidbfs-mount`)** targeting PingCAP's managed TiDB Cloud Filesystem
   (powered by the open-source Drive9 engine, `mem9-ai/drive9`).

The foundation contains zero Lody domain concepts (no Bot, Session, Flock,
version-history policy, or private backend types). Business adapters in Lody
map domain namespaces and domain-specific policies onto this foundation only at
the composition boundary.

## Architecture and crate boundaries

`packages/cloudfs/` is an isolated top-level Rust workspace (following the
standalone-package precedent of `packages/iroh-native/`), aligned with
`apps/cli-rs` (`edition = "2024"`, `rust-version = "1.91"`,
`#![forbid(unsafe_code)]`, and shared dependency families such as `reqwest` and
`tokio`).

```mermaid
flowchart TB
  subgraph LODY["Lody business adapters (outside packages/cloudfs)"]
    MEM["Bot Memory adapter"]
    PROJ["Unbound Project adapter"]
    ART["Workspace Artifacts adapter"]
  end

  subgraph CLOUDFS["packages/cloudfs (zero lody-* dependencies)"]
    CORE["cloudfs-core\nTraits, VolumePath, Migrator, Errors"]
    LOCAL["cloudfs-local\nLocal directory store + DirectLocal mount"]
    TIDB["cloudfs-tidbfs\nPure Rust TiDB FS HTTP data-plane client"]
    MOUNT["cloudfs-tidbfs-mount\nManaged drive9 CLI mount controller (CLI only)"]
  end

  subgraph EXT["External planes"]
    CTRL["Cloud control plane\nProvisioning, quota sync, scoped token broker"]
    DATA["TiDB Cloud Filesystem\nRegional https://region.drive9.ai"]
  end

  MEM --> CORE
  PROJ --> CORE
  ART --> CORE

  LOCAL -.implements.-> CORE
  TIDB -.implements.-> CORE
  MOUNT -.implements.-> CORE
  MOUNT --> TIDB

  TIDB --> DATA
  MOUNT --> DATA
  CORE -.CredentialProvider.-> CTRL
```

| Crate | Responsibility | Consumers |
| --- | --- | --- |
| `cloudfs-core` | Vendor-neutral traits (`FsStore`, `CredentialProvider`, `MountManager`), `VolumeTarget`, `VolumePath`, `VolumeMigrator`, structured errors, and an in-memory fake for deterministic tests | All callers |
| `cloudfs-local` | Local-directory implementation of `FsStore` and zero-overhead `DirectLocal` passthrough mount | Local and connected builds |
| `cloudfs-tidbfs` | Pure Rust HTTP data-plane client for managed TiDB Cloud Filesystem regional endpoints (no OS mount or subprocess dependencies) | Connected CLI daemon; reusable by Desktop (`lody-app-server`) and Mobile (`lody-mobile-uniffi`) |
| `cloudfs-tidbfs-mount` | Host mount lifecycle wrapper around the managed `drive9` binary (`mount`, `status`, `drain`, `unmount`) | Connected CLI daemon (`lodyd`) only |

Separating `cloudfs-tidbfs` (pure data plane) from `cloudfs-tidbfs-mount` (host
OS mount controller) guarantees two properties:

- Default `local` builds of `apps/cli-rs` link only `cloudfs-core` and
  `cloudfs-local`, compiling zero cloud transport or mount code into local-only
  binaries.
- Desktop (`lody-app-server`) and Mobile (`lody-mobile-uniffi`) can embed
  `cloudfs-tidbfs` later for direct read/write without pulling in host FUSE or
  process-spawning code.

## Core contracts

### Volume addressing and credentials

Every volume is addressed by a backend-explicit `VolumeTarget`:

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

- **Regional endpoint binding**: TiDB Cloud Filesystem tokens are valid only
  against the filesystem's regional URL (for example
  `https://aws-us-east-1.drive9.ai`); `https://api.drive9.ai` rejects TiDB FS
  tokens and must never be used as a fallback.
- **Strict control-plane / data-plane split**: TiDB Cloud API keys and
  filesystem owner tokens stay exclusively in the cloud control plane. CLI
  daemons and client runtimes receive only short-lived, path- and
  operation-scoped FS tokens through `CredentialProvider`.
- **Single-retry token refresh**: on HTTP `401`, `cloudfs-tidbfs` invokes
  `refresh_token` at most once and retries the idempotent request; credentials
  are attached only to HTTPS or loopback HTTP origins and are never logged.

### Data plane (`FsStore`)

`LocalFsStore` and `TiDbFsStore` implement the same data-plane contract:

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

- **`VolumePath` validation**: canonical relative POSIX paths using `/`
  separators only; rejects empty segments, `.` / `..` traversal, control
  characters, backslashes, and symlink escape on local hosts.
- **Compare-and-swap revisions**: `WriteOptions.expected_revision` supports
  unconditional overwrite (`None`), create-only (`Some(0)`), and optimistic CAS
  (`Some(rev)`), returning `CloudFsError::RevisionConflict` on mismatch.
- **Tiered transfer**: `cloudfs-tidbfs` handles small files inline via
  `/v1/fs/*` (and batch endpoints `/v1/fs:batch-stat`, `/v1/fs:batch-read-small`,
  `/v1/fs:batch-write` where helpful) and large files via `/v2/uploads/*`
  presigned multipart streaming.
- **Explicit error taxonomy**: `NotFound`, `AlreadyExists`, `RevisionConflict`,
  `InvalidPath`, `TokenExpired`, `ScopeDenied`, `QuotaExceeded`,
  `PayloadTooLarge`, `Unsupported`, and `Unavailable`.
- **Reserved extension seams**: `cloudfs-core` reserves optional trait seams for
  real-time change streaming (`EventWatcher`, mapping to `/v1/events` SSE) and
  copy-on-write isolation layers (`LayerStore`, mapping to `/v1/layers`), which
  are not required in v1.

### Host mount lifecycle (`MountManager`)

Mounting presents any volume as an ordinary local path for Agents and host
tools:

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

- **Local passthrough**: mounting a `VolumeTarget::Local` volume returns its
  directory directly as `MountMode::DirectLocal` with no subprocess, no driver,
  and no-op `drain`/`unmount`. Callers treat local and cloud mounts uniformly.
- **v1 managed TiDB FS mounting (simple first)**: `cloudfs-tidbfs-mount` wraps
  the checksummed managed `drive9` binary distributed via Lody's runtime
  artifact channel rather than re-implementing FUSE or WebDAV in Rust.
  - On **Linux** (cloud machines, containers, Linux hosts): mounts with
    `--mode=fuse --supervise-foreground`, selecting `--durability=close-sync`
    for `ImmediateSync` and `--profile=coding-agent` for `CodingWorkspace`.
  - On **macOS / Windows**: v1 delegates to `drive9 mount --mode=auto` (WebDAV
    by default, or FUSE on macOS when explicitly requested and macFUSE/FUSE-T is
    installed). Additional drivers (such as a local bidirectional mirror) can be
    plugged behind `MountManager` later if desktop usage exposes concrete gaps.
- **Credential and process hygiene**: `cloudfs-tidbfs-mount` passes tokens only
  via child-process environment or private pipe — never on command-line
  arguments and never written to `~/.drive9/config`. Mount worker processes stay
  bound to the supervising `lodyd` lifetime and run `drain` before `unmount` on
  shutdown, machine switch, or cloud machine sleep.

### On-demand Local ↔ Cloud migration (`VolumeMigrator`)

Upgrading a local volume to TiDB Cloud Filesystem (or exporting a cloud volume
back to local disk) is a first-class, symmetric foundation primitive:

```rust
pub struct MigrationOptions {
    pub exclude_globs: Vec<String>,
    pub conflict_policy: MigrationConflictPolicy, // SkipIdentical | Overwrite | FailOnConflict
    pub verify_checksum: bool,
    pub concurrency: usize,
}
```

1. **Pre-flight (`plan`)**: walks source and target, applies exclusions (such as
   temporary scratch files or local build caches), computes file count, total
   bytes, identical skips, and conflicts so callers can present progress
   estimates and check TiDB FS quotas before uploading.
2. **Freeze and drain**: the caller acquires an exclusive write lock on the
   logical volume and calls `drain` if mounted.
3. **Idempotent transfer (`execute`)**: copies files using checksums (SHA-256)
   so interrupted runs resume safely under `SkipIdentical`. Small files batch;
   large files stream.
4. **Verification before cutover**: when `verify_checksum` is enabled, target
   file count, sizes, and digests are verified before `execute` reports success.
5. **Non-destructive cutover**: `VolumeMigrator` never deletes source data. Only
   after `execute` succeeds does the caller atomically update catalog metadata
   (for example flipping `storage` from `local` to `cloud` while keeping the
   logical ID and all bindings intact).

## Tenancy, billing, and client boundaries

### Workspace tenancy and billing split

- **Default tenancy**: **one managed TiDB Cloud Filesystem per Workspace**, with
  domains partitioned by root prefix (`/memories/<id>`, `/projects/<id>`,
  `/artifacts/...`) and isolated per consumer via TiDB FS Scoped Tokens. Because
  `VolumeTarget::TiDbFs` carries both `endpoint` and `root_prefix`, a future
  oversized project can still graduate to a dedicated filesystem without
  changing foundation APIs.
- **What TiDB Cloud Filesystem enforces**: per-filesystem hard quotas
  (`max_storage_size`, `max_file_size`, `max_file_count`) updated via TiDB
  Cloud admin quota APIs (when reached, reads continue while new writes fail
  with `QuotaExceeded`), real-time storage/file-count usage counters, and
  per-filesystem labels for cost attribution.
- **What the Lody cloud control plane still owns**:
  1. Plan-to-quota synchronization (mapping workspace subscription tiers to TiDB
     FS quota settings).
  2. Read/write request and internet egress cost containment: TiDB FS quotas
     cap storage and file count, **not** monthly request count or egress bytes.
     Coding projects must therefore mount with local-overlay profiles
     (`CodingWorkspace`) to keep high-churn dependency/build traffic off remote
     requests, supplemented by control-plane anomaly monitoring.
  3. Provisioning, scoped token minting/revocation, and workspace teardown or
     downgrade lifecycle.

### Client surfaces and security boundaries

- **CLI daemon (`lodyd`)**: sole owner of host mounting (`MountManager`), local
  volumes, and Local ↔ Cloud migration.
- **Desktop, Mobile, and Web clients**:
  - Agent filesystem mounting does not involve frontend clients.
  - In v1, clients keep the existing Workspace Flock catalog + online-daemon RPC
    pattern (matching `machine/memory-repo` in
    [`use-memory-catalog.ts`](../packages/components/src/hooks/use-memory-catalog.ts)).
  - Because `cloudfs-tidbfs` has no host mount dependencies, Desktop
    (`lody-app-server`) and Mobile (`lody-mobile-uniffi`) can embed it later for
    direct HTTPS access when no machine is online.
  - Browser Web clients cannot call `*.drive9.ai` directly because
    `drive9-server` does not emit browser CORS headers; direct Web access
    without an online machine requires a thin cloud proxy if later desired.
- **Public/local and E2EE boundaries**:
  - Default open-source `local` builds never link `cloudfs-tidbfs` or
    `cloudfs-tidbfs-mount` and issue zero cloud requests.
  - Managed TiDB Cloud Filesystem uses server-side KMS encryption at rest rather
    than client-side E2EE (and server-side search requires server-visible
    content). Encrypted workspaces therefore remain fail-closed with no managed
    cloud volume attached until a dedicated client-encrypted design is approved.

## Planned Lody adoption mapping

The foundation stays unaware of these consumers; Lody adapters map each domain
onto `packages/cloudfs` in later phases:

| Lody domain | Volume prefix | Foundation surface used | Version history & provenance (business layer) |
| --- | --- | --- | --- |
| Bot Memory ([`lody-memory.md`](lody-memory.md)) | `/memories/<memoryId>` | `FsStore` + `VolumeMigrator` (daemon accesses via `lody_memory_*` tools and UI RPC; no host mount required) | Provisional direction: daemon writes plaintext Markdown to `FsStore` and appends immutable snapshots (`blobs/<sha256>` + `commits/<ts>-<id>.json` with `userId`/`botId`/`sessionId`/`turnId`) under `.history/` in the same repository (hidden from `lody_memory_*` tool paths just like `.git/` today), with non-destructive forward rollback and lossless Local → Cloud migration |
| Workspace Artifacts | `/artifacts/shared`, `/artifacts/sessions/<sessionId>` | `FsStore` + `MountManager` (`ImmediateSync`) + `VolumeMigrator` | Immutable outputs or optional application-level metadata tags (`session`, `bot`, `project`) |
| Device-unbound Projects ([`workspace-project.ts`](../packages/shared/src/workspace-project.ts)) | `/projects/<projectId>` | `MountManager` (`CodingWorkspace`) + `FsStore` + `VolumeMigrator` | Git remains source-control history; CloudFS keeps working state durable across machines |

## Open questions

1. **Per-organization filesystem count ceiling**: verify with PingCAP the
   maximum number of managed TiDB Cloud Filesystems permitted per paid
   organization/region (and whether high-tenant deployments require a quota
   increase or shared-pool tier).
2. **Per-filesystem request and egress billing telemetry**: confirm the exact
   TiDB Cloud billing/usage export API needed by the cloud control plane to
   detect runaway read/write request or egress spend per workspace.
3. **Transition from existing local Git memory repos**: decide whether existing
   local `<LODY_DATA_DIR>/memories/<memoryId>/.git` repositories import prior
   Git commits into `.history/` on upgrade, keep read-only legacy Git fallback
   locally, or start snapshot history from the migration point.
4. **Desktop macOS/Windows mount ergonomics beyond v1**: evaluate in practice
   whether `drive9 mount --mode=auto` (WebDAV on macOS/Windows, drive-letter
   requirement on Windows) is sufficient for v1 or whether specific workloads
   warrant FUSE-T guidance on macOS or a pure-Rust `cloudfs-mirror` driver.
5. **Concurrent multi-device direct writes on mounted volumes**: decide when to
   enable Drive9 LayerFS per-turn isolation with conflict-aware merge and SSE
   `/v1/events` subscriptions for shared mounted projects edited simultaneously
   from multiple hosts.

## Evidence

- **Repository files inspected**:
  - [`specs/lody-memory.md`](lody-memory.md),
    [`packages/cloud-api/src/memory-storage.ts`](../packages/cloud-api/src/memory-storage.ts),
    [`packages/shared/src/memory-repo.ts`](../packages/shared/src/memory-repo.ts),
    [`packages/platform/src/cloud-port.ts`](../packages/platform/src/cloud-port.ts),
    [`apps/cli/src/memory/AGENTS.md`](../apps/cli/src/memory/AGENTS.md),
    [`apps/cli/src/memory/local-backend.ts`](../apps/cli/src/memory/local-backend.ts),
    [`apps/cli/src/memory/service.ts`](../apps/cli/src/memory/service.ts), and
    [`packages/components/src/hooks/use-memory-catalog.ts`](../packages/components/src/hooks/use-memory-catalog.ts).
  - [`specs/rust-cli-daemon-architecture.md`](rust-cli-daemon-architecture.md),
    [`apps/cli-rs/AGENTS.md`](../apps/cli-rs/AGENTS.md),
    [`apps/cli-rs/Cargo.toml`](../apps/cli-rs/Cargo.toml),
    [`apps/cli-rs/crates/arch-check/tests/architecture_gate.rs`](../apps/cli-rs/crates/arch-check/tests/architecture_gate.rs),
    [`packages/iroh-native/AGENTS.md`](../packages/iroh-native/AGENTS.md),
    [`packages/platform/src/runtime-artifacts.ts`](../packages/platform/src/runtime-artifacts.ts),
    and [`packages/shared/src/workspace-project.ts`](../packages/shared/src/workspace-project.ts).
- **Upstream sources inspected (as of 2026-12-24)**:
  - `mem9-ai/drive9` (`main`): `README.md`, `pkg/server/server.go` (routes,
    absence of CORS headers), `pkg/server/tokens.go`, `pkg/server/quota.go`,
    `pkg/server/admin_tenants.go`, `pkg/server/tidbcloud_iam.go`,
    `cmd/drive9/cli/mount.go`, `cmd/drive9/cli/mount_webdav.go`,
    `cmd/drive9/cli/fuse_bridge_windows.go`, `clients/drive9-rs/Cargo.toml`
    (v0.2.0, MSRV 1.95, missing SSE/tokens/layers/batch),
    `clients/drive9-js/src/{events,tokens,transaction}.ts`,
    `docs/design/metadata-schema-refactor.md`, `docs/design/fuse-durability-policy.md`,
    `docs/design/fuse-mount-supervision.md`, `docs/design/pack-unpack-profile-spec.md`,
    `docs/design/git-fast-clone-workspace.md`, `docs/guides/quota.md`,
    `docs/guides/sse-notifications.md`, `docs/guides/typescript-sdk-integration.md`,
    `docs/specs/cache-invalidation.md`, and `docs/posix-compatibility-report.md`.
  - TiDB Cloud Filesystem documentation (`docs.pingcap.com`): regional
    `*.drive9.ai` endpoints, control-plane API key vs data-plane FS/scoped
    tokens, mount driver support matrix, pay-as-you-go pricing dimensions, and
    free-tier/paid quota behavior.
- **Implemented foundation workspace**:
  - [`packages/cloudfs/Cargo.toml`](../packages/cloudfs/Cargo.toml),
    [`packages/cloudfs/AGENTS.md`](../packages/cloudfs/AGENTS.md),
    [`packages/cloudfs/crates/cloudfs-core`](../packages/cloudfs/crates/cloudfs-core/Cargo.toml),
    [`packages/cloudfs/crates/cloudfs-local`](../packages/cloudfs/crates/cloudfs-local/Cargo.toml),
    [`packages/cloudfs/crates/cloudfs-tidbfs`](../packages/cloudfs/crates/cloudfs-tidbfs/Cargo.toml),
    and [`packages/cloudfs/crates/cloudfs-tidbfs-mount`](../packages/cloudfs/crates/cloudfs-tidbfs-mount/Cargo.toml).
- **Not yet integrated or live-validated**: no Lody business adapter (Bot Memory,
  Device-unbound Projects, Workspace Artifacts) or cloud control-plane token
  broker is wired yet; live managed TiDB Cloud Filesystem latency, quota
  enforcement, and cross-OS mount behavior remain unvalidated.
