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
    RemoteMachinePairingPort, ScmControlPort, SessionSharePublishRequest, SessionShareRecord,
    SessionSharingPort, StreamsTokenPort,
};
pub use e2ee::{
    AttachmentContext, CHECKPOINT_INTERVAL, CoreMachineBootstrapV2, CoreRemoteMachineOfferV2,
    DEVICE_CREDENTIAL_BINDING_DOMAIN, DeviceCredentialBinding, E2EE_LOCAL_ONLY_METHODS,
    E2EE_RPC_POLICIES, E2eeFeatureTarget, E2eeLocalOnlyMethod, E2eeMachineBootstrapReply,
    E2eeMachineBootstrapWorkspace, E2eeMachinePairingClaimRequest, E2eeMachinePairingCompleteReply,
    E2eeRpcLane, E2eeRpcPolicy, E2eeRpcScope, ENCRYPTED_ATTACHMENT_CHUNK_BYTES,
    ENCRYPTED_ATTACHMENT_MAX_BYTES, EXECUTION_INTENT_V2_BASE64URL_LEN, EXECUTION_INTENT_V2_BYTES,
    EXECUTION_INTENT_V2_DOMAIN, EXECUTION_INTENT_V2_VERSION, EncryptedAttachmentChunk,
    EncryptedAttachmentDecryptor, EncryptedAttachmentEncryptor, EncryptedAttachmentKind,
    EncryptedAttachmentManifest, ExecutionIntentSubject, ExecutionIntentV2, IntentKind,
    LocalActivateRequestV2, LocalE2eePrepareResponseV2, LocalPrepareRequestV2,
    MACHINE_BOOTSTRAP_V2_DOMAIN, MACHINE_OFFER_V2_DOMAIN, MACHINE_SHARING_DENIAL_COOLDOWN_MS,
    MACHINE_SHARING_FRESHNESS_TTL_MS, MACHINE_SHARING_V4_DOMAIN, MACHINE_SHARING_V4_VERSION,
    MACHINE_SUMMARY_V2_DOMAIN, MachineBootstrapV2Envelope, MachineExecutionAllowReason,
    MachineExecutionDecision, MachineExecutionDenialReason, MachineKeyProtection,
    MachineProtection, MachineSharingAudience, MachineSharingCacheStats, MachineSharingChange,
    MachineSharingClockStamp, MachineSharingHead, MachineSharingHeadStatus,
    MachineSharingHostState, MachineSharingOuterEnvelope, MachineSharingPendingRequest,
    MachineSharingPin, MachineSharingPolicyBody, MachineSharingReadHeadReply, MachineSharingScope,
    MachineSharingSessionGrant, MachineSharingSessionLevel, MachineSharingState, MachineSharingV4,
    MachineSummaryInputV2, MachineSummaryV2, OriginalFetchPlan, PairingError, PendingRequestState,
    REMOTE_MACHINE_CLAIM_MAC_V1_DOMAIN, REMOTE_MACHINE_MAX_EVIDENCE_BYTES,
    REMOTE_MACHINE_OFFER_V2_VERSION, RPC_SECRET_AGENT_CONFIG_MAX_SEALED_CHARS,
    RPC_SECRET_ENVELOPE_V2_TYPE, RPC_SECRET_PUBLIC_KEY_V2_TYPE, RPC_SECRET_V2_ALGORITHM,
    RPC_SECRET_V2_INFO, ReadFence, RemoteMachineCommandV2, RemoteMachineLocation,
    RemoteMachineOfferContext, RemoteMachineOfferV2, RemoteMachinePairingState,
    RemoteMachineStatusV2, RpcSecretEnvelopeV2, RpcSecretPublicKeyV2, RpcSecretRecipientV2,
    RpcSecretV2, UnsignedMachineBootstrapV2, UnsignedRemoteMachineOfferV2, VerifiedCachedPolicy,
    agent_config_exchange_context, authorize_remote_e2ee_rpc, canonical_intent_digest,
    canonical_intent_json, compute_machine_summary_v2, decode_and_verify_device_evidence,
    e2ee_feature_target, e2ee_rpc_policy, encrypt_rpc_secret_v2,
    encrypt_rpc_secret_v2_with_max_chars, is_e2ee_feature_method, is_e2ee_local_only_method,
    machine_sharing_resource, normalize_https_origin, open_machine_sharing_frame_v1,
    open_xwing_sealed_box, remote_machine_claim_mac_v1, remote_machine_summary_v2,
    seal_machine_sharing_frame_v1_with_nonce, seal_xwing_sealed_box, update_machine_sharing_state,
    validate_canonical_https_endpoint, verify_activate_matches_prepared,
    verify_device_credential_binding, verify_machine_bootstrap_v2,
    verify_remote_machine_claim_mac_v1, verify_remote_machine_offer_v2,
};
pub use profile::{
    BackendCapabilities, BackendNetworkPolicy, MAX_SERVER_ID_LENGTH, OFFICIAL_CLOUD_SERVER_ID,
    ServerId, ServerProfile, WELL_KNOWN_CONFIGURATION_PATH, WellKnownDiscoveryDoc,
    normalize_server_origin,
};
