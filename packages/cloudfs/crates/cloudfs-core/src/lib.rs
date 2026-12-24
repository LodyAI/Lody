#![forbid(unsafe_code)]

//! Domain-agnostic cloud filesystem abstractions, contracts, and migration primitives.
//!
//! `cloudfs-core` defines the vendor-neutral traits and domain types shared by
//! pure local volumes (`cloudfs-local`) and managed TiDB Cloud Filesystem
//! volumes (`cloudfs-tidbfs`, `cloudfs-tidbfs-mount`).

pub mod error;
pub mod extensions;
pub mod memory;
pub mod migrator;
pub mod mount;
pub mod path;
pub mod store;
pub mod target;

pub use error::{CloudFsError, CloudFsResult};
pub use extensions::{
    CreateLayerRequest, EventStream, EventWatcher, FsChangeEvent, FsOp, LayerId, LayerInfo,
    LayerStore, MergeOutcome, ResetReason, WatchOptions,
};
pub use memory::InMemoryFsStore;
pub use migrator::{
    MigrationConflictPolicy, MigrationOptions, MigrationPlan, MigrationProgress, MigrationReport,
    PlannedFile, VolumeMigrator,
};
pub use mount::{
    HostMountCapabilities, MountHealth, MountId, MountManager, MountMode, MountProfile,
    MountRequest, MountStatus, MountedVolume, RequestedMountMode,
};
pub use path::{MAX_VOLUME_PATH_BYTES, VolumePath, matches_glob};
pub use store::{
    BatchReadItem, BatchStatItem, BatchStore, BatchWriteItem, BatchWriteResult, ByteStream,
    FileContent, FileEntry, FileKind, FileStat, FindQuery, FsStore, SearchHit, SearchQuery,
    StoreCapabilities, WriteOptions, WriteResult, sha256_hex, walk_files,
};
pub use target::{
    AccessMode, CredentialProvider, FsCredential, SecretString, StaticCredentialProvider,
    VolumeTarget, is_secure_credential_origin,
};
