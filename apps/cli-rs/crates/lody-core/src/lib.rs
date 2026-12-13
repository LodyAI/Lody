#![forbid(unsafe_code)]

//! Core domain contracts, server profile isolation, control-plane ports, and
//! E2EE wire-format primitives shared across Lody client and host layers.

pub mod control_plane;
pub mod e2ee;
pub mod profile;

pub use control_plane::{
    AuthAndAccessPort, BlobStorePort, E2eeControlPort, E2eeDiscoveredWorkspace,
    E2eeWorkspaceAdmissionDescriptor, EncryptedContentTokenGrant, EntitlementControlPort,
    LodyControlBackend, NotificationPort, PreviewTunnelPort, PushDeviceRegistration,
    ScmControlPort, SessionSharePublishRequest, SessionShareRecord, SessionSharingPort,
    StreamsTokenPort,
};
pub use e2ee::{
    AttachmentContext, E2EE_LOCAL_ONLY_METHODS, E2EE_RPC_POLICIES, E2eeFeatureTarget,
    E2eeLocalOnlyMethod, E2eeRpcLane, E2eeRpcPolicy, E2eeRpcScope,
    ENCRYPTED_ATTACHMENT_CHUNK_BYTES, ENCRYPTED_ATTACHMENT_MAX_BYTES,
    EXECUTION_INTENT_V2_BASE64URL_LEN, EXECUTION_INTENT_V2_BYTES, EXECUTION_INTENT_V2_DOMAIN,
    EXECUTION_INTENT_V2_VERSION, EncryptedAttachmentChunk, EncryptedAttachmentDecryptor,
    EncryptedAttachmentEncryptor, EncryptedAttachmentKind, EncryptedAttachmentManifest,
    ExecutionIntentSubject, ExecutionIntentV2, IntentKind, MACHINE_SHARING_DENIAL_COOLDOWN_MS,
    MACHINE_SHARING_FRESHNESS_TTL_MS, MACHINE_SHARING_V4_DOMAIN, MACHINE_SHARING_V4_VERSION,
    MachineExecutionAllowReason, MachineExecutionDecision, MachineExecutionDenialReason,
    MachineSharingAudience, MachineSharingCacheStats, MachineSharingChange,
    MachineSharingClockStamp, MachineSharingHead, MachineSharingHeadStatus,
    MachineSharingHostState, MachineSharingOuterEnvelope, MachineSharingPendingRequest,
    MachineSharingPin, MachineSharingPolicyBody, MachineSharingReadHeadReply, MachineSharingScope,
    MachineSharingSessionGrant, MachineSharingSessionLevel, MachineSharingState, MachineSharingV4,
    OriginalFetchPlan, PendingRequestState, RPC_SECRET_AGENT_CONFIG_MAX_SEALED_CHARS,
    RPC_SECRET_ENVELOPE_V2_TYPE, RPC_SECRET_PUBLIC_KEY_V2_TYPE, RPC_SECRET_V2_ALGORITHM,
    RPC_SECRET_V2_INFO, ReadFence, RpcSecretEnvelopeV2, RpcSecretPublicKeyV2, RpcSecretRecipientV2,
    RpcSecretV2, VerifiedCachedPolicy, agent_config_exchange_context, authorize_remote_e2ee_rpc,
    canonical_intent_digest, canonical_intent_json, e2ee_feature_target, e2ee_rpc_policy,
    encrypt_rpc_secret_v2, encrypt_rpc_secret_v2_with_max_chars, is_e2ee_feature_method,
    is_e2ee_local_only_method, machine_sharing_resource, open_machine_sharing_frame_v1,
    open_xwing_sealed_box, seal_machine_sharing_frame_v1_with_nonce, seal_xwing_sealed_box,
    update_machine_sharing_state,
};
pub use profile::{
    BackendCapabilities, BackendNetworkPolicy, MAX_SERVER_ID_LENGTH, OFFICIAL_CLOUD_SERVER_ID,
    ServerId, ServerProfile, WELL_KNOWN_CONFIGURATION_PATH, WellKnownDiscoveryDoc,
    normalize_server_origin,
};
