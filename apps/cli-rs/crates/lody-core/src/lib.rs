#![forbid(unsafe_code)]

//! Core domain contracts, server profile isolation, control-plane ports, and
//! E2EE wire-format primitives shared across Lody client and host layers.

pub mod control_plane;
pub mod e2ee;
pub mod profile;

pub use control_plane::{
    AuthAndAccessPort, BlobStorePort, E2eeControlPort, EntitlementControlPort, LodyControlBackend,
    NotificationPort, PreviewTunnelPort, PushDeviceRegistration, ScmControlPort,
    SessionSharePublishRequest, SessionShareRecord, SessionSharingPort, StreamsTokenPort,
};
pub use e2ee::{
    ENCRYPTED_ATTACHMENT_CHUNK_BYTES, EXECUTION_INTENT_V2_BASE64URL_LEN, EXECUTION_INTENT_V2_BYTES,
    EXECUTION_INTENT_V2_VERSION, EncryptedAttachmentChunk, EncryptedAttachmentKind,
    EncryptedAttachmentManifest, ExecutionIntentV2, IntentKind, MACHINE_SHARING_V4_VERSION,
    MachineSharingAudience, MachineSharingChange, MachineSharingScope, MachineSharingV4,
    RPC_SECRET_ENVELOPE_V2_TYPE, RPC_SECRET_PUBLIC_KEY_V2_TYPE, RPC_SECRET_V2_ALGORITHM,
    RpcSecretEnvelopeV2, RpcSecretPublicKeyV2, RpcSecretV2,
};
pub use profile::{
    BackendCapabilities, BackendNetworkPolicy, MAX_SERVER_ID_LENGTH, OFFICIAL_CLOUD_SERVER_ID,
    ServerId, ServerProfile, WELL_KNOWN_CONFIGURATION_PATH, WellKnownDiscoveryDoc,
    normalize_server_origin,
};
