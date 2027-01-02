#![recursion_limit = "256"]
#![forbid(unsafe_code)]
#![cfg_attr(
    not(test),
    deny(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::panic,
        clippy::unreachable,
        clippy::todo,
        clippy::unimplemented,
        clippy::indexing_slicing,
        clippy::string_slice,
        clippy::get_unwrap,
        clippy::unwrap_in_result,
        clippy::panic_in_result_fn,
    )
)]

//! Lody shared client SDK contracts and runtime: lifecycle port, command/event
//! surface, host custody bridge, raw-bytes external doc bridge, E2EE engine
//! boundary, and `loro-repo-client` projections.

pub mod auth;
mod catalog_sync;
mod commands;
mod deleted_session_purge;
pub mod desktop_workspace;
pub mod doc_bridge;
pub mod e2ee;
pub mod e2ee_adapter;
pub mod e2ee_attachment;
pub mod e2ee_endpoints;
pub mod e2ee_runtime;
mod error;
mod event_bus;
pub mod host_bridge;
pub(crate) mod owed_dispatch;
pub(crate) mod owed_dispatch_owner;
pub mod port;
pub mod room_sync;
pub mod rooms;
pub(crate) mod roost_index_client;
mod roost_turns;
mod rpc;
pub mod runtime;
mod runtime_eviction;
mod runtime_reconnect;
mod runtime_rpc_method;
mod session_sync;
mod session_sync_recovery;
mod session_sync_roost;
pub mod streams_remote_rpc;
pub use streams_remote_rpc::StreamsRemoteMachineRpc;
pub mod today;
mod util;

pub use auth::LodyAuthTokenProvider;
pub use doc_bridge::{ExternalDocBridgePort, LodyExternalDocBridge};
pub use e2ee::{
    ClientE2eeEngine, E2EE_REASON_AWAITING_APPROVAL, E2EE_REASON_AWAITING_KEYS,
    E2EE_REASON_PAIRING, E2EE_REASON_PENDING_WIPE, E2EE_REASON_REVOKED, E2EE_REASON_SEALING_HELD,
    E2EE_REASON_UPGRADE_REQUIRED, E2eeCloudRpcPort, E2eeStateV2, ExportedNotificationKey,
    ListedDeviceEntry, PendingPairingEntryDto, PlaintextStubE2eeEngine,
    VerifiedNamespaceEncryption, WriterId,
};
pub use e2ee_adapter::{ClockPortE2eeClock, ControlBackendE2eeAdapter, HostBridgeKekAdapter};
pub use e2ee_attachment::{
    SealedAttachmentPackage, decrypt_attachment_bytes, encrypt_attachment_bytes,
};
pub use e2ee_endpoints::{ConvexMethodKind, E2eeConvexEndpoint};
pub use e2ee_runtime::{
    AtRestKeyRing, BlindE2eeBackendFactory, LocalAgentE2eeControlPort, LoroE2eeRuntimeEngine,
    VerifiedPinProof, WorkspaceModePins, encode_key_bundle_cbor,
};
pub use host_bridge::{
    ClientHostBridge, KekCustodyPort, PasskeyAssertionOutcome, PasskeyAssertionPort,
    PasskeyRegistrationOutcome, RecoveryFileDialogPort, RemoteFeatureRpcReply,
    RemoteMachineRpcPort,
};
pub use lody_mobile_projection::{
    MessageQuoteInput, RUNTIME_ENGINE_NAME, RUNTIME_ERROR_CODE_INVALID_PARAMS,
    RUNTIME_ERROR_CODE_NOT_READY, RUNTIME_ERROR_CODE_UNSUPPORTED_METHOD, RUNTIME_PROTOCOL_VERSION,
    RuntimeCapabilitiesResult, RuntimeErrorCode, RuntimeErrorPayload, RuntimeEventEnvelope,
    RuntimeEventTopic, RuntimeHelloParams, RuntimeHelloResult, RuntimePingResult,
    S0_SUPPORTED_METHODS, S1_SUPPORTED_METHODS, append_message_quotes, is_s0_supported_method,
    is_supported_method, s0_supported_methods, supported_methods,
};
pub use owed_dispatch_owner::OwedBackoffConfig;
pub use port::{
    CatalogEvent, ClientCommand, ClientEvent, ClientEventKind, ClientReply, ClientStartConfig,
    ClientStatus, ConnectivityMode, E2eeState, LodyClientPort, SessionEvent, WorkspaceRolePolicy,
};
pub use rpc::roost_access::{check_workspace_e2ee_read_pregate, pregate_workspace_write};
pub use runtime::{LodyClientRuntime, RuntimeRpcAccessClass, RuntimeRpcMethod};
pub use today::{MetaSessionTitleResolver, RepoTodayMetaStore};
