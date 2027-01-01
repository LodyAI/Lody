#![forbid(unsafe_code)]

//! Pure L1 mobile projection and `runtime` JSON-RPC contract shared across
//! `lody-client` and `lody-mobile-uniffi` (iOS + Android single source of truth).
//!
//! Strictly free of IO, async runtimes, databases, HTTP clients, and daemon/agent
//! dependencies; aligns camelCase wire shapes with `packages/cloud-runtime/src/contract/`.

pub mod catalog;
mod js_text;
#[cfg_attr(
    not(test),
    deny(
        clippy::panic,
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::unreachable,
        clippy::indexing_slicing,
        clippy::panic_in_result_fn,
        clippy::exit,
        clippy::mem_forget
    )
)]
pub mod local_roost;
#[cfg_attr(
    not(test),
    deny(
        clippy::panic,
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::unreachable,
        clippy::indexing_slicing,
        clippy::panic_in_result_fn,
        clippy::exit,
        clippy::mem_forget
    )
)]
pub mod navigation;
#[cfg_attr(
    not(test),
    deny(
        clippy::panic,
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::unreachable,
        clippy::indexing_slicing,
        clippy::panic_in_result_fn,
        clippy::exit,
        clippy::mem_forget
    )
)]
pub mod navigation_cache;
#[cfg_attr(
    not(test),
    deny(
        clippy::panic,
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::unreachable,
        clippy::indexing_slicing,
        clippy::panic_in_result_fn,
        clippy::exit,
        clippy::mem_forget
    )
)]
pub mod next_cursors;
#[cfg_attr(
    not(test),
    deny(
        clippy::panic,
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::unreachable,
        clippy::indexing_slicing,
        clippy::panic_in_result_fn,
        clippy::exit,
        clippy::mem_forget
    )
)]
pub mod next_history_frames;
#[cfg_attr(
    not(test),
    deny(
        clippy::panic,
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::unreachable,
        clippy::indexing_slicing,
        clippy::panic_in_result_fn,
        clippy::exit,
        clippy::mem_forget
    )
)]
pub mod next_interactions;
#[cfg_attr(
    not(test),
    deny(
        clippy::panic,
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::unreachable,
        clippy::indexing_slicing,
        clippy::panic_in_result_fn,
        clippy::exit,
        clippy::mem_forget
    )
)]
pub mod next_list;
#[cfg_attr(
    not(test),
    deny(
        clippy::panic,
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::unreachable,
        clippy::indexing_slicing,
        clippy::panic_in_result_fn,
        clippy::exit,
        clippy::mem_forget
    )
)]
pub mod next_message;
pub mod publication;
pub mod roost_history;
mod roost_history_blocks;
pub mod s1;
pub mod s3_s4;
pub mod s5;
pub mod session;
pub mod session_input;
pub mod session_items;
#[cfg_attr(
    not(test),
    deny(
        clippy::panic,
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::unreachable,
        clippy::indexing_slicing,
        clippy::panic_in_result_fn,
        clippy::exit,
        clippy::mem_forget
    )
)]
pub mod status_rules;
pub mod workspace_views;

pub use s3_s4::*;
pub use s5::*;

pub use catalog::{
    AgentQuota, AgentUsage, AgentUsageConfig, Catalog, CatalogLabels, ContextWindowUsage, FlockRow,
    MachinePresence, MachinePresenceState, MachineResources, PinSection, Project, ProjectRun,
    ProjectRunMember, PullRequestLink, PullRequestReference, Session, SessionAutoDelivery,
    SessionDiff, SessionLastModel, UsageWindow, github_project, keep_repos, merge_agent_quotas,
    merge_workspace_catalog, pin_section_rows, project_agent_usage, project_machine_presence,
    project_rows,
};
pub use publication::{
    CatalogDeltaEmitter, CatalogDeltaEvent, CatalogDeltaTable, CatalogPublishBatch,
    CatalogPublishError, CatalogRun, SyncErrorEvent, SyncErrorReason, SyncedEvent,
    creation_options_changed_envelope, machine_presence_envelope, sync_error_envelope,
};
pub use roost_history::{
    ProjectedRoostEntry, RawRoostTurn, RoostIndexTurnInfo, RoostProjectionOptions,
    RoostTurnClassification, classify_raw_roost_turn, classify_raw_roost_turn_with_options,
    inspect_roost_turn_for_index, is_valid_encrypted_proposal_outcome_update,
    merge_loro_and_roost_entries, normalize_history_entry_records,
    preserves_immutable_encrypted_user_fields, reconstruct_roost_entries,
    reconstruct_roost_entries_detailed_with_options, reconstruct_roost_entries_with_options,
    select_authoritative_primary_turn_id,
};
pub use s1::{
    AgentProvidersResult, AgentRoleAgent, AgentRoleItem, AgentRoleRunConfig, AgentRoleSnapshot,
    AgentRoleTarget, ArchiveSessionParams, Capability, CapabilityChoice, ConfigOption,
    CreationOptions, CreationOptionsAgent, CreationOptionsBuildError, CreationOptionsParams,
    DeleteSessionParams, DeleteSessionResult, LocalProjectsMachineItem, LocalProjectsParams,
    MarkSessionReadParams, MarkSessionUnreadParams, McpCatalogResult, McpServerItem,
    PinSessionParams, ProjectGroupItem, ProjectGroupMemberItem, ProjectGroupsParams,
    ProjectGroupsResult, ProviderCatalogItem, ProviderItem, ProviderMachineItem, ProviderSetup,
    RenameSessionParams, RestoreSessionsParams, S1_SUPPORTED_METHODS, build_agent_providers_list,
    build_agent_role_snapshot, build_creation_options, build_local_projects_machines,
    build_mcp_catalog, build_project_groups, doc_fields_from_meta, is_sensitive_config_option_key,
    is_supported_method, lifecycle_session_ids, machine_name_for, manages_machine,
    sensitive_role_option_key, session_deletion_blocked, session_deletion_targets, session_present,
    supported_methods,
};
pub use session::{
    CloseSessionParams, DEFAULT_ROOST_WINDOW, DetailValue, EnsureSessionParams, HISTORY_PAGE_TURNS,
    ITEM_DETAIL_BYTE_LIMIT, ItemDetailOption, ItemDetailParams, ItemDetailResult,
    LoadOlderSessionParams, OpenSessionParams, ReleaseReserveParams,
    RestoreSessionSubscriptionsParams, RoostHistorySyncState, S2_NEW_METHODS,
    SESSION_PRESENCE_TTL_MS, SessionBackgroundWork, SessionBackgroundWorkState,
    SessionCacheEventPayload, SessionEventPayload, SessionLiveDetail, SessionLiveReason,
    SessionLiveSource, SessionLiveState, SessionLiveStatusBanner, SessionLiveStatusParams,
    SessionLiveStatusResult, SessionProjectionEnvelope, SessionProjectionInput,
    SessionProjectionOutput, SessionSubscriptionsEventPayload,
    UNSTARTED_TRAILING_USER_TURN_TIMEOUT_MS, build_item_detail, build_item_detail_with_options,
    has_fresh_pending_user_turn_activation, has_pending_user_turn_activation,
    inspect_session_live_status, is_s2_supported_method, next_older_window_start, page_start,
    parse_live_session_status, project_session_snapshot, resolve_session_presence_detail,
    s2_supported_methods, session_cache_event_envelope, session_event_envelope, session_is_working,
    session_subscriptions_envelope,
};
pub use session_items::{
    ContextWindowUsageSummary, MessageQuote, MessageReference, SessionComposerProjection,
    SessionProjectionTracker, SessionUsage, SteerReceipt, present_message_text,
    resolve_session_composer_state, resolve_session_composer_state_with_fallback,
    split_message_quotes,
};

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Wire protocol version matching `PROTOCOL_VERSION` in `packages/cloud-runtime/src/contract/envelope.ts`.
pub const RUNTIME_PROTOCOL_VERSION: u32 = 1;

/// Engine identifier emitted in `hello`, `ping`, and `capabilities` replies.
pub const RUNTIME_ENGINE_NAME: &str = "rust";

/// Canonical `RuntimeErrorPayload` wire code for methods not implemented by this runtime wave.
pub const RUNTIME_ERROR_CODE_UNSUPPORTED_METHOD: &str = "unsupported_method";
/// Canonical `RuntimeErrorPayload` wire code for malformed or invalid method parameters.
pub const RUNTIME_ERROR_CODE_INVALID_PARAMS: &str = "invalid_params";
/// Canonical `RuntimeErrorPayload` wire code when the runtime is not ready to serve calls.
pub const RUNTIME_ERROR_CODE_NOT_READY: &str = "not_ready";

/// Runtime JSON-RPC methods implemented in Wave S0.
pub const S0_SUPPORTED_METHODS: [&str; 3] = ["hello", "ping", "capabilities"];

/// Returns the ordered list of runtime JSON-RPC methods supported by Wave S0.
pub fn s0_supported_methods() -> Vec<String> {
    S0_SUPPORTED_METHODS
        .iter()
        .map(|method| (*method).to_string())
        .collect()
}

/// Returns `true` if `method` is implemented in Wave S0.
pub fn is_s0_supported_method(method: &str) -> bool {
    S0_SUPPORTED_METHODS.contains(&method)
}

/// Optional parameters accepted by the `hello` runtime call.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeHelloParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol: Option<u32>,
    #[serde(default, rename = "gen", skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
}

impl RuntimeHelloParams {
    /// Validates optional `hello` handshake parameters against [`RUNTIME_PROTOCOL_VERSION`].
    pub fn validate(&self) -> Result<(), RuntimeErrorPayload> {
        if let Some(protocol) = self.protocol
            && protocol != RUNTIME_PROTOCOL_VERSION
        {
            return Err(RuntimeErrorPayload::invalid_params(
                Some("hello".to_string()),
                format!(
                    "unsupported protocol version {protocol}, expected {RUNTIME_PROTOCOL_VERSION}"
                ),
            ));
        }
        if self.generation == Some(0) {
            return Err(RuntimeErrorPayload::invalid_params(
                Some("hello".to_string()),
                "gen must be a positive integer",
            ));
        }
        Ok(())
    }
}

/// Result returned by `runtime_call("hello", ...)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeHelloResult {
    pub engine: String,
    pub protocol_version: u32,
    /// Protocol field matching `HelloResult.protocol` in `packages/cloud-runtime/src/contract/core.ts`.
    pub protocol: u32,
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub supported_methods: Vec<String>,
    /// Method list matching `HelloResult.methods` in `packages/cloud-runtime/src/contract/core.ts`.
    pub methods: Vec<String>,
    pub read_only_offline: bool,
}

/// Result returned by `runtime_call("ping", ...)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimePingResult {
    pub ok: bool,
    pub engine: String,
    pub timestamp_ms: u64,
}

/// Result returned by `runtime_call("capabilities", ...)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeCapabilitiesResult {
    /// Local SDK support. The Session host must negotiate ownership separately.
    #[serde(default)]
    pub session_input_protocol: u32,
    pub engine: String,
    pub protocol_version: u32,
    pub methods: Vec<String>,
    pub e2ee: bool,
    pub today_native: bool,
    pub read_only_offline: bool,
    #[serde(default)]
    pub workspace_id: Option<String>,
}

/// Structured Wave S0 error code aligned with the mobile runtime contract.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeErrorCode {
    UnsupportedMethod,
    InvalidParams,
    NotReady,
}

impl RuntimeErrorCode {
    /// Returns the canonical snake_case error code string.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::UnsupportedMethod => RUNTIME_ERROR_CODE_UNSUPPORTED_METHOD,
            Self::InvalidParams => RUNTIME_ERROR_CODE_INVALID_PARAMS,
            Self::NotReady => RUNTIME_ERROR_CODE_NOT_READY,
        }
    }
}

/// Structured error payload matching `RuntimeError` in `packages/cloud-runtime/src/contract/envelope.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[serde(rename_all = "camelCase")]
#[error("{code:?}: {detail:?}")]
pub struct RuntimeErrorPayload {
    pub code: RuntimeErrorCode,
    pub retryable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
}

impl RuntimeErrorPayload {
    /// Constructs an `unsupported_method` error payload for an unimplemented runtime method.
    pub fn unsupported_method(method: impl Into<String>) -> Self {
        let method = method.into();
        Self {
            code: RuntimeErrorCode::UnsupportedMethod,
            retryable: false,
            detail: Some(format!("unsupported_method: {method}")),
            method: Some(method),
        }
    }

    /// Constructs an `invalid_params` error payload.
    pub fn invalid_params(method: Option<String>, detail: impl Into<String>) -> Self {
        Self {
            code: RuntimeErrorCode::InvalidParams,
            retryable: false,
            detail: Some(detail.into()),
            method,
        }
    }

    /// Constructs a `not_ready` error payload.
    pub fn not_ready(detail: impl Into<String>) -> Self {
        Self {
            code: RuntimeErrorCode::NotReady,
            retryable: true,
            detail: Some(detail.into()),
            method: None,
        }
    }
}

/// Standard event topics carried inside [`RuntimeEventEnvelope`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RuntimeEventTopic {
    CatalogDelta,
    Session,
    SessionCache,
    SessionSubscriptions,
    SessionTrace,
    SyncState,
    Diagnostic,
    E2eeStateChanged,
}

impl RuntimeEventTopic {
    /// Returns the camelCase method/topic name for this event.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CatalogDelta => "catalogDelta",
            Self::Session => "session",
            Self::SessionCache => "sessionCache",
            Self::SessionSubscriptions => "sessionSubscriptions",
            Self::SessionTrace => "sessionTrace",
            Self::SyncState => "syncState",
            Self::Diagnostic => "diagnostic",
            Self::E2eeStateChanged => "e2eeStateChanged",
        }
    }
}

/// Unified runtime event envelope carried inside `ClientEventKind::Runtime { event_json }`
/// and `MobileClientEventKind::Runtime { event_json }`, matching `Envelope` (`kind: "event"`)
/// in `packages/cloud-runtime/src/contract/envelope.ts`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeEventEnvelope {
    pub v: u32,
    #[serde(rename = "gen")]
    pub generation: u64,
    pub kind: String,
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timestamp_ms: Option<u64>,
    pub payload: Value,
}

impl RuntimeEventEnvelope {
    /// Creates a new `kind = "event"` envelope pinned to [`RUNTIME_PROTOCOL_VERSION`].
    pub fn new(
        generation: u64,
        method: impl Into<String>,
        workspace_id: Option<String>,
        timestamp_ms: Option<u64>,
        payload: Value,
    ) -> Self {
        Self {
            v: RUNTIME_PROTOCOL_VERSION,
            generation,
            kind: "event".to_string(),
            method: method.into(),
            workspace_id,
            timestamp_ms,
            payload,
        }
    }

    /// Creates an envelope for a standard [`RuntimeEventTopic`] (`catalogDelta`, `session`, `syncState`, `diagnostic`).
    pub fn for_topic(
        generation: u64,
        topic: RuntimeEventTopic,
        workspace_id: Option<String>,
        timestamp_ms: Option<u64>,
        payload: Value,
    ) -> Self {
        Self::new(
            generation,
            topic.as_str(),
            workspace_id,
            timestamp_ms,
            payload,
        )
    }

    /// Serializes this event envelope as JSON for `Runtime { event_json }`.
    pub fn to_json_string(&self) -> Result<String, serde_json::Error> {
        serde_json::to_string(self)
    }

    /// Deserializes a `Runtime { event_json }` payload back into a [`RuntimeEventEnvelope`].
    pub fn from_json_str(raw: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(raw)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn hello_result_roundtrips_and_matches_camel_case_contract_fields() {
        let result = RuntimeHelloResult {
            engine: RUNTIME_ENGINE_NAME.to_string(),
            protocol_version: RUNTIME_PROTOCOL_VERSION,
            protocol: RUNTIME_PROTOCOL_VERSION,
            workspace_id: Some("ws-123".to_string()),
            supported_methods: s0_supported_methods(),
            methods: s0_supported_methods(),
            read_only_offline: false,
        };
        let encoded = serde_json::to_value(&result).expect("serialize hello result");
        assert_eq!(encoded["engine"], json!("rust"));
        assert_eq!(encoded["protocolVersion"], json!(1));
        assert_eq!(encoded["protocol"], json!(1));
        assert_eq!(encoded["workspaceId"], json!("ws-123"));
        assert_eq!(
            encoded["supportedMethods"],
            json!(["hello", "ping", "capabilities"])
        );
        assert_eq!(encoded["methods"], json!(["hello", "ping", "capabilities"]));
        assert_eq!(encoded["readOnlyOffline"], json!(false));

        let decoded: RuntimeHelloResult =
            serde_json::from_value(encoded).expect("deserialize hello result");
        assert_eq!(decoded, result);
    }

    #[test]
    fn hello_params_validation_accepts_empty_and_rejects_bad_protocol_or_gen() {
        let empty: RuntimeHelloParams =
            serde_json::from_str("{}").expect("empty hello params must deserialize");
        assert!(empty.validate().is_ok());

        let valid = RuntimeHelloParams {
            protocol: Some(RUNTIME_PROTOCOL_VERSION),
            generation: Some(2),
            workspace_id: None,
        };
        assert!(valid.validate().is_ok());

        let bad_protocol = RuntimeHelloParams {
            protocol: Some(99),
            generation: Some(1),
            workspace_id: None,
        };
        let err = bad_protocol
            .validate()
            .expect_err("wrong protocol must fail");
        assert_eq!(err.code, RuntimeErrorCode::InvalidParams);

        let zero_gen = RuntimeHelloParams {
            protocol: Some(RUNTIME_PROTOCOL_VERSION),
            generation: Some(0),
            workspace_id: None,
        };
        let err = zero_gen.validate().expect_err("zero gen must fail");
        assert_eq!(err.code, RuntimeErrorCode::InvalidParams);
    }

    #[test]
    fn ping_and_capabilities_results_roundtrip_with_exact_camel_case_fields() {
        let ping = RuntimePingResult {
            ok: true,
            engine: RUNTIME_ENGINE_NAME.to_string(),
            timestamp_ms: 1_765_803_516_123,
        };
        let ping_json = serde_json::to_value(&ping).expect("serialize ping");
        assert_eq!(
            ping_json,
            json!({
                "ok": true,
                "engine": "rust",
                "timestampMs": 1_765_803_516_123u64,
            })
        );
        assert_eq!(
            serde_json::from_value::<RuntimePingResult>(ping_json).expect("deserialize ping"),
            ping
        );

        let caps = RuntimeCapabilitiesResult {
            session_input_protocol: 1,
            engine: RUNTIME_ENGINE_NAME.to_string(),
            protocol_version: RUNTIME_PROTOCOL_VERSION,
            methods: s0_supported_methods(),
            e2ee: true,
            today_native: true,
            read_only_offline: false,
            workspace_id: None,
        };
        let caps_json = serde_json::to_value(&caps).expect("serialize capabilities");
        assert_eq!(
            caps_json,
            json!({
                "engine": "rust",
                "protocolVersion": 1,
                "methods": ["hello", "ping", "capabilities"],
                "sessionInputProtocol": 1,
                "e2ee": true,
                "todayNative": true,
                "readOnlyOffline": false,
                "workspaceId": null,
            })
        );
        assert_eq!(
            serde_json::from_value::<RuntimeCapabilitiesResult>(caps_json)
                .expect("deserialize capabilities"),
            caps
        );
    }

    #[test]
    fn runtime_error_payload_distinguishes_all_s0_error_codes() {
        let unsupported = RuntimeErrorPayload::unsupported_method("sendTurn");
        let unsupported_json = serde_json::to_value(&unsupported).expect("serialize unsupported");
        assert_eq!(unsupported_json["code"], json!("unsupported_method"));
        assert_eq!(unsupported_json["retryable"], json!(false));
        assert_eq!(unsupported_json["method"], json!("sendTurn"));
        assert_eq!(
            serde_json::from_value::<RuntimeErrorPayload>(unsupported_json)
                .expect("roundtrip unsupported"),
            unsupported
        );

        let invalid = RuntimeErrorPayload::invalid_params(Some("hello".to_string()), "bad arg");
        let invalid_json = serde_json::to_value(&invalid).expect("serialize invalid");
        assert_eq!(invalid_json["code"], json!("invalid_params"));
        assert_eq!(invalid_json["retryable"], json!(false));
        assert_eq!(invalid_json["detail"], json!("bad arg"));
        assert_eq!(
            serde_json::from_value::<RuntimeErrorPayload>(invalid_json).expect("roundtrip invalid"),
            invalid
        );

        let not_ready = RuntimeErrorPayload::not_ready("runtime stopped");
        let not_ready_json = serde_json::to_value(&not_ready).expect("serialize not_ready");
        assert_eq!(not_ready_json["code"], json!("not_ready"));
        assert_eq!(not_ready_json["retryable"], json!(true));
        assert_eq!(not_ready_json["detail"], json!("runtime stopped"));
        assert_eq!(
            serde_json::from_value::<RuntimeErrorPayload>(not_ready_json)
                .expect("roundtrip not_ready"),
            not_ready
        );
    }

    #[test]
    fn runtime_event_envelope_roundtrips_for_s1_s2_topics() {
        for (topic, expected_method, payload) in [
            (
                RuntimeEventTopic::CatalogDelta,
                "catalogDelta",
                json!({ "catalog": "{}", "revision": 4 }),
            ),
            (
                RuntimeEventTopic::Session,
                "session",
                json!({ "sessionId": "sess-1", "session": "{}", "synced": true }),
            ),
            (
                RuntimeEventTopic::SyncState,
                "syncState",
                json!({ "revision": 7, "streams": 2 }),
            ),
        ] {
            let env = RuntimeEventEnvelope::for_topic(
                3,
                topic,
                Some("ws-1".to_string()),
                Some(1_765_803_516_999),
                payload.clone(),
            );
            let json_str = env.to_json_string().expect("encode envelope");
            let val: Value = serde_json::from_str(&json_str).expect("parse envelope");
            assert_eq!(val["v"], json!(RUNTIME_PROTOCOL_VERSION));
            assert_eq!(val["gen"], json!(3));
            assert_eq!(val["kind"], json!("event"));
            assert_eq!(val["method"], json!(expected_method));
            assert_eq!(val["workspaceId"], json!("ws-1"));
            assert_eq!(val["timestampMs"], json!(1_765_803_516_999u64));
            assert_eq!(val["payload"], payload);

            let decoded = RuntimeEventEnvelope::from_json_str(&json_str).expect("decode envelope");
            assert_eq!(decoded, env);
        }
    }
}
