#![forbid(unsafe_code)]

//! Domain-agnostic cloud filesystem abstractions, contracts, and migration primitives.
//!
//! `cloudfs-core` defines the vendor-neutral traits and domain types shared by
//! pure local volumes (`cloudfs-local`) and managed TiDB Cloud Filesystem
//! volumes (`cloudfs-tidbfs`, `cloudfs-tidbfs-mount`).

pub mod error;
#[cfg(feature = "test-support")]
pub mod memory;
pub mod migrator;
pub mod mount;
pub mod path;
pub mod store;
pub mod target;

pub use error::{CloudFsError, CloudFsResult};
#[cfg(feature = "test-support")]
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
    ByteStream, FileContent, FileEntry, FileKind, FileStat, FindQuery, FsStore, Revision,
    SearchHit, SearchQuery, WriteCondition, WriteOptions, WriteResult, collect_sized_stream,
    ensure_non_root, sha256_hex, walk_files,
};
#[cfg(feature = "test-support")]
pub use target::StaticCredentialProvider;
pub use target::{
    AccessMode, CredentialProvider, FsCredential, LocalTarget, SecretString, TiDbFsTarget,
    VolumeTarget, is_secure_credential_origin,
};
