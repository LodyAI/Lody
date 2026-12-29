use crate::error::{ErrorCode, ErrorDisposition, PortError, PortErrorKind};
use regex_automata::meta::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;
use std::sync::{Arc, LazyLock};
use thiserror::Error;

#[non_exhaustive]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MissingRuntime {
    BundledAdapter { file: String },
    ManagedRuntime { runtime: String, detail: String },
    NodeJs { detail: String },
    Npx { detail: String },
    Uvx { detail: String },
    UserCli { command: String, agent_type: String },
    RegistryBinary { agent_id: String, detail: String },
}

impl fmt::Display for MissingRuntime {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::BundledAdapter { file } => {
                write!(
                    f,
                    "bundled ACP adapter '{file}' is missing from the Lody installation layout"
                )
            }
            Self::ManagedRuntime { runtime, detail } => {
                write!(f, "managed runtime '{runtime}' is unavailable: {detail}")
            }
            Self::NodeJs { detail } => write!(f, "Node.js runtime unavailable: {detail}"),
            Self::Npx { detail } => write!(f, "npx runtime unavailable: {detail}"),
            Self::Uvx { detail } => write!(f, "uvx runtime unavailable: {detail}"),
            Self::UserCli {
                command,
                agent_type,
            } => {
                write!(
                    f,
                    "required CLI '{command}' for '{agent_type}' is not installed on PATH"
                )
            }
            Self::RegistryBinary { agent_id, detail } => {
                write!(f, "registry binary for '{agent_id}' unavailable: {detail}")
            }
        }
    }
}

#[non_exhaustive]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AcpPhase {
    Initialize,
    SessionOpen,
    Authenticate,
    CapabilitiesProbe,
    Prompt,
    Steer,
    ConfigOption,
    Cancel,
    Archive,
    Running,
}

impl fmt::Display for AcpPhase {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let name = match self {
            Self::Initialize => "initialize",
            Self::SessionOpen => "session_open",
            Self::Authenticate => "authenticate",
            Self::CapabilitiesProbe => "capabilities_probe",
            Self::Prompt => "prompt",
            Self::Steer => "steer",
            Self::ConfigOption => "config_option",
            Self::Cancel => "cancel",
            Self::Archive => "archive",
            Self::Running => "running",
        };
        f.write_str(name)
    }
}

#[non_exhaustive]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum AcpOp {
    BuiltinAuth {
        agent_type: String,
    },
    AuthFlow {
        agent_type: String,
    },
    PiExtensions,
    SessionResume,
    SessionArchive,
    BinaryPlatform {
        agent_id: String,
        platform_arch: String,
    },
    AgentType {
        cli_type: String,
        agent_type: String,
    },
    Magpie {
        agent_type: String,
    },
    Other(String),
}

impl fmt::Display for AcpOp {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::BuiltinAuth { agent_type } => {
                write!(f, "builtin authentication for '{agent_type}'")
            }
            Self::AuthFlow { agent_type } => {
                write!(f, "ACP authentication flow for '{agent_type}'")
            }
            Self::PiExtensions => write!(
                f,
                "This Pi runtime does not support selected extensions. Update the managed runtime."
            ),
            Self::SessionResume => write!(f, "ACP session/resume"),
            Self::SessionArchive => write!(f, "ACP session/archive"),
            Self::BinaryPlatform {
                agent_id,
                platform_arch,
            } => write!(
                f,
                "ACP agent '{agent_id}' has no binary for platform '{platform_arch}'"
            ),
            Self::AgentType {
                cli_type,
                agent_type,
            } => write!(f, "unsupported ACP agent '{cli_type}:{agent_type}'"),
            Self::Magpie { agent_type } => {
                write!(f, "unsupported Magpie gateway target '{agent_type}'")
            }
            Self::Other(detail) => f.write_str(detail),
        }
    }
}

#[non_exhaustive]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AcpUserAction {
    InstallRuntime,
    InstallNode,
    SignIn,
    Retry,
    StartNewSession,
    FixConfig,
    ReinstallLody,
    Report,
}

#[non_exhaustive]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Error)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AcpFailure {
    #[error("invalid ACP launch config for '{agent_type}': {detail}")]
    LaunchConfig { agent_type: String, detail: String },

    #[error("ACP runtime missing: {0}")]
    RuntimeMissing(MissingRuntime),

    #[error("failed to spawn ACP process '{command}': {detail}")]
    ProcessSpawn {
        command: String,
        detail: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        os_errno: Option<i32>,
    },

    #[error("ACP process crashed during {phase} (exit={exit:?}): {stderr_tail}")]
    ProcessCrashed {
        exit: Option<i32>,
        phase: AcpPhase,
        stderr_tail: String,
    },

    #[error("ACP protocol negotiation failed: {detail}")]
    ProtocolNegotiation { detail: String },

    #[error("ACP authentication required: {detail}")]
    AuthRequired {
        method_hint: Option<String>,
        detail: String,
    },

    #[error("ACP session '{session_id}' not found: {detail}")]
    SessionNotFound { session_id: String, detail: String },

    #[error("unsupported ACP operation: {0}")]
    Unsupported(AcpOp),

    #[error("ACP turn cancelled")]
    TurnCancelled,

    #[error("ACP RPC '{method}' failed ({code}): {message}")]
    AgentRpc {
        method: String,
        code: i64,
        message: String,
        data: Option<Value>,
    },

    #[error("ACP operation '{operation}' timed out after {timeout_ms}ms")]
    Timeout { operation: String, timeout_ms: u64 },

    #[error("ACP transport I/O failure during '{operation}': {detail}")]
    TransportIo { operation: String, detail: String },
}

fn has_truthy_auth_flag(obj: &serde_json::Map<String, Value>) -> bool {
    const AUTH_KEYS: [&str; 5] = [
        "isAuthRequired",
        "is_auth_required",
        "authRequired",
        "auth_required",
        "auth",
    ];
    AUTH_KEYS
        .iter()
        .any(|key| obj.get(*key).and_then(Value::as_bool) == Some(true))
}

fn is_rejected_before_insert_auth(data: Option<&Value>) -> bool {
    let Some(val) = data else {
        return false;
    };
    let check_obj = |obj: &serde_json::Map<String, Value>| -> bool {
        let rejected = obj
            .get("status")
            .and_then(Value::as_str)
            .is_some_and(|s| s == "rejected_before_insert");
        rejected && has_truthy_auth_flag(obj)
    };
    if let Some(obj) = val.as_object() {
        if check_obj(obj) {
            return true;
        }
        if let Some(outcome) = obj.get("outcome").and_then(Value::as_object)
            && check_obj(outcome)
        {
            return true;
        }
    }
    false
}

fn extract_method_hint(data: Option<&Value>) -> Option<String> {
    let find_in = |obj: &serde_json::Map<String, Value>| -> Option<String> {
        for key in ["methodId", "method_id", "methodHint", "method_hint"] {
            if let Some(val) = obj
                .get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return Some(val.to_string());
            }
        }
        None
    };
    let obj = data?.as_object()?;
    find_in(obj).or_else(|| {
        obj.get("outcome")
            .and_then(Value::as_object)
            .and_then(find_in)
    })
}

// Keep the credential context and word boundaries in sync with AUTHENTICATION_REQUIRED_PATTERNS.
// ASCII word boundaries match JS; allow Unicode in the bounded gaps between phrases.
static SESSION_DIAGNOSTICS: LazyLock<Option<(Regex, Regex)>> = LazyLock::new(|| {
    let auth = Regex::new(concat!(
        r"(?is-u)\b(?:not logged in|authentication required|please run\s+/login|please\s+(?:sign|log)\s+in",
        r"|session expired\b(?u:.){0,160}\b(?:log|sign) in",
        r"|refresh token\b(?u:.){0,160}\bexpired",
        r"|(?:oauth|access|refresh|bearer|api)[ _-]?(?:token|key)\b(?u:.){0,160}",
        r"\b(?:already used|revoked|cannot be refreshed|could not be refreshed)",
        r"|oauth\b(?u:.){0,80}\bexpired",
        r"|(?:oauth|access|refresh|bearer|api)[ _-]?(?:token|key)\b(?u:.){0,80}\b(?:has |is |was )?expired",
        r"|expired\b(?u:.){0,80}\b(?:oauth|access|refresh|bearer)[ _-]?token)\b",
    )).ok()?;
    let missing = Regex::new(
        r"(?i-u)^(?:(?:(?:rpc|acp|internal)\s+)?error:\s*|failed:\s*){0,2}(?:acp\s+)?session not found(?:\.(?:$|\s)|$|[:\-(,!\s])",
    ).ok()?;
    Some((auth, missing))
});

impl AcpFailure {
    /// Classify untrusted session diagnostics before credential redaction erases them.
    /// Keep provider text out of synthesized details; callers supply the trusted session ID.
    pub fn session_rpc_failure(code: i64, message: &str, data: Option<&Value>) -> Option<Self> {
        if matches!(code, -32002 | -32603) {
            // Only infer a missing session when both diagnostic patterns are usable.
            let (auth, missing) = SESSION_DIAGNOSTICS.as_ref()?;
            let data = data.unwrap_or(&Value::Null);
            let mut text = message.to_owned();
            for field in [data, &data["details"], &data["message"]] {
                if let Some(value) = field.as_str().filter(|s| !s.trim().is_empty()) {
                    text.push('\n');
                    text.push_str(value);
                }
            }
            if auth.is_match(&text) {
                return Some(Self::AuthRequired {
                    method_hint: extract_method_hint(Some(data)),
                    detail: "Authentication required".into(),
                });
            }
            if !text.lines().any(|line| missing.is_match(line.trim())) {
                return None;
            }
        } else if code != -32001 {
            return None;
        }
        Some(Self::SessionNotFound {
            session_id: String::new(),
            detail: "Session not found".into(),
        })
    }

    /// Promote auth flags and definitive session failures before forwarding other RPC errors.
    pub fn from_rpc_error(
        method: impl Into<String>,
        code: i64,
        message: impl Into<String>,
        data: Option<Value>,
    ) -> Self {
        let method = method.into();
        let message = message.into();
        let auth_by_code = code == -32000
            && message
                .to_ascii_lowercase()
                .contains("authentication required");
        if auth_by_code || is_rejected_before_insert_auth(data.as_ref()) {
            return Self::AuthRequired {
                method_hint: extract_method_hint(data.as_ref()),
                detail: message,
            };
        }
        if matches!(
            method.as_str(),
            "session/prompt" | "session/load" | "session/resume"
        ) && let Some(failure) = Self::session_rpc_failure(code, &message, data.as_ref())
        {
            return failure;
        }
        Self::AgentRpc {
            method,
            code,
            message,
            data,
        }
    }

    pub fn is_codex_refresh_contention(&self) -> bool {
        matches!(
            self,
            Self::AgentRpc {
                data: Some(val),
                ..
            } if val.get("kind").and_then(Value::as_str) == Some("codex_refresh_contention")
        )
    }

    /// True when an agent rejected initial session model/config during
    /// establishment so the client may retry once without initial config to
    /// fall back to the agent default. Never matches auth, verification,
    /// billing, quota, or non-RPC failures.
    pub fn is_initial_session_config_rejection(&self) -> bool {
        let Self::AgentRpc {
            code,
            message,
            data,
            ..
        } = self
        else {
            return false;
        };
        if *code == -32000 {
            return false;
        }
        if let Some(err_code) = data
            .as_ref()
            .and_then(|d| d.get("code"))
            .and_then(Value::as_str)
            .map(str::to_ascii_lowercase)
            && (matches!(
                err_code.as_str(),
                "billing_exhausted" | "quota_exhausted" | "git_executable_not_found"
            ) || err_code.ends_with("_verification_required"))
        {
            return false;
        }
        if *code == -32602 {
            return true;
        }
        let matches_model_rejection = |text: &str| {
            let lower = text.to_ascii_lowercase();
            let mentions_model = lower
                .split(|ch: char| !ch.is_ascii_alphanumeric())
                .any(|tok| tok == "model");
            mentions_model
                && [
                    "invalid",
                    "unsupported",
                    "unknown",
                    "unavailable",
                    "not found",
                    "not offered",
                    "retired",
                    "deprecated",
                    "does not exist",
                ]
                .iter()
                .any(|needle| lower.contains(needle))
        };
        if matches_model_rejection(message) {
            return true;
        }
        data.as_ref().is_some_and(|d| {
            [
                d.as_str(),
                d.get("details").and_then(Value::as_str),
                d.get("message").and_then(Value::as_str),
            ]
            .into_iter()
            .flatten()
            .any(matches_model_rejection)
        })
    }

    pub fn port_kind(&self) -> PortErrorKind {
        match self {
            Self::LaunchConfig { .. } => PortErrorKind::InvalidInput,
            Self::RuntimeMissing(_)
            | Self::ProcessSpawn { .. }
            | Self::ProcessCrashed { .. }
            | Self::TransportIo { .. } => PortErrorKind::Unavailable,
            Self::ProtocolNegotiation { .. } => PortErrorKind::Internal,
            Self::AuthRequired { .. } => PortErrorKind::Unauthorized,
            Self::SessionNotFound { .. } => PortErrorKind::NotFound,
            Self::Unsupported(_) => PortErrorKind::CapabilityUnavailable,
            Self::TurnCancelled => PortErrorKind::Conflict,
            Self::AgentRpc { code, .. } => match *code {
                -32602 | -32600 => PortErrorKind::InvalidInput,
                -32601 => PortErrorKind::CapabilityUnavailable,
                -32001 => PortErrorKind::NotFound,
                _ => PortErrorKind::Internal,
            },
            Self::Timeout { .. } => PortErrorKind::Timeout,
        }
    }

    pub fn disposition(&self) -> ErrorDisposition {
        match self {
            Self::LaunchConfig { .. } | Self::SessionNotFound { .. } => {
                ErrorDisposition::ClientInvalid
            }
            Self::RuntimeMissing(_) | Self::ProcessSpawn { .. } | Self::Unsupported(_) => {
                ErrorDisposition::Unavailable
            }
            Self::ProcessCrashed { .. } | Self::Timeout { .. } | Self::TransportIo { .. } => {
                ErrorDisposition::Retryable {
                    retry_after_ms: None,
                }
            }
            Self::ProtocolNegotiation { .. } => ErrorDisposition::Fatal,
            Self::AuthRequired { .. } => ErrorDisposition::AuthRevoked,
            Self::TurnCancelled => ErrorDisposition::Conflict,
            Self::AgentRpc { code, .. } => match *code {
                -32602..=-32600 => ErrorDisposition::ClientInvalid,
                -32099..=-32000 => ErrorDisposition::Retryable {
                    retry_after_ms: None,
                },
                _ => ErrorDisposition::Fatal,
            },
        }
    }

    pub fn user_action(&self) -> AcpUserAction {
        match self {
            Self::LaunchConfig { .. } | Self::ProcessSpawn { .. } => AcpUserAction::FixConfig,
            Self::RuntimeMissing(missing) => match missing {
                MissingRuntime::BundledAdapter { .. } => AcpUserAction::ReinstallLody,
                MissingRuntime::NodeJs { .. } | MissingRuntime::Npx { .. } => {
                    AcpUserAction::InstallNode
                }
                MissingRuntime::ManagedRuntime { .. }
                | MissingRuntime::Uvx { .. }
                | MissingRuntime::UserCli { .. }
                | MissingRuntime::RegistryBinary { .. } => AcpUserAction::InstallRuntime,
            },
            Self::ProcessCrashed { .. }
            | Self::TurnCancelled
            | Self::Timeout { .. }
            | Self::TransportIo { .. } => AcpUserAction::Retry,
            Self::AuthRequired { .. } => AcpUserAction::SignIn,
            Self::SessionNotFound { .. } => AcpUserAction::StartNewSession,
            Self::Unsupported(op) => match op {
                AcpOp::PiExtensions => AcpUserAction::InstallRuntime,
                AcpOp::BuiltinAuth { .. }
                | AcpOp::AuthFlow { .. }
                | AcpOp::SessionResume
                | AcpOp::SessionArchive
                | AcpOp::BinaryPlatform { .. }
                | AcpOp::AgentType { .. }
                | AcpOp::Magpie { .. }
                | AcpOp::Other(_) => AcpUserAction::FixConfig,
            },
            Self::ProtocolNegotiation { .. } => AcpUserAction::Report,
            Self::AgentRpc { code, .. } => match *code {
                -32099..=-32000 => AcpUserAction::Retry,
                _ => AcpUserAction::Report,
            },
        }
    }
}

impl From<AcpFailure> for PortError {
    fn from(failure: AcpFailure) -> Self {
        let kind = failure.port_kind();
        let disposition = failure.disposition();
        let message = failure.to_string();
        let arc = Arc::new(failure);
        PortError::with_code(ErrorCode::from(kind), message)
            .with_disposition(disposition)
            .with_source_arc(Arc::clone(&arc) as Arc<dyn std::error::Error + Send + Sync>)
            .with_acp_failure_arc(arc)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::error::Error as StdError;

    #[test]
    fn rpc_auth_required_and_v2_rejected_before_insert_promote_to_auth_required() {
        let rpc_auth =
            AcpFailure::from_rpc_error("session/prompt", -32000, "Authentication Required", None);
        assert!(matches!(rpc_auth, AcpFailure::AuthRequired { .. }));
        assert_eq!(rpc_auth.port_kind(), PortErrorKind::Unauthorized);
        assert_eq!(rpc_auth.disposition(), ErrorDisposition::AuthRevoked);
        assert_eq!(rpc_auth.user_action(), AcpUserAction::SignIn);

        let v2_auth = AcpFailure::from_rpc_error(
            "session/prompt",
            -32000,
            "session rejected",
            Some(json!({
                "status": "rejected_before_insert",
                "isAuthRequired": true,
                "methodId": "oauth-v2"
            })),
        );
        assert_eq!(
            v2_auth,
            AcpFailure::AuthRequired {
                method_hint: Some("oauth-v2".to_string()),
                detail: "session rejected".to_string(),
            }
        );

        let non_auth_rpc =
            AcpFailure::from_rpc_error("session/prompt", -32602, "Invalid params", None);
        assert!(matches!(
            non_auth_rpc,
            AcpFailure::AgentRpc { code: -32602, .. }
        ));
        assert_eq!(non_auth_rpc.port_kind(), PortErrorKind::InvalidInput);
        assert_eq!(non_auth_rpc.user_action(), AcpUserAction::Report);
    }

    #[test]
    fn missing_runtime_and_crashed_map_user_actions_and_port_error_roundtrip() {
        let bundled = AcpFailure::RuntimeMissing(MissingRuntime::BundledAdapter {
            file: "claude-acp.js".to_string(),
        });
        assert_eq!(bundled.user_action(), AcpUserAction::ReinstallLody);

        let node = AcpFailure::RuntimeMissing(MissingRuntime::NodeJs {
            detail: "not found".to_string(),
        });
        assert_eq!(node.user_action(), AcpUserAction::InstallNode);

        let managed = AcpFailure::RuntimeMissing(MissingRuntime::ManagedRuntime {
            runtime: "codex".to_string(),
            detail: "offline".to_string(),
        });
        assert_eq!(managed.user_action(), AcpUserAction::InstallRuntime);

        let crashed = AcpFailure::ProcessCrashed {
            exit: Some(137),
            phase: AcpPhase::Initialize,
            stderr_tail: "segfault".to_string(),
        };
        assert_eq!(crashed.user_action(), AcpUserAction::Retry);
        assert!(crashed.disposition().is_retryable());

        let port_err: PortError = crashed.clone().into();
        assert_eq!(port_err.kind, PortErrorKind::Unavailable);
        assert_eq!(port_err.acp_failure(), Some(&crashed));
        assert!(port_err.source().is_some());

        let attached = PortError::new(PortErrorKind::NotFound, "session gone").with_acp_failure(
            AcpFailure::SessionNotFound {
                session_id: "s-1".to_string(),
                detail: "expired".to_string(),
            },
        );
        assert_eq!(
            attached.acp_failure().map(AcpFailure::user_action),
            Some(AcpUserAction::StartNewSession)
        );
    }

    #[test]
    fn initial_session_config_rejection_classifies_only_model_or_invalid_params_errors() {
        let rpc = |code, message: &str, data: Option<serde_json::Value>| AcpFailure::AgentRpc {
            method: "session/new".to_string(),
            code,
            message: message.to_string(),
            data,
        };
        assert!(rpc(-32602, "Invalid params", None).is_initial_session_config_rejection());
        assert!(
            rpc(
                -32603,
                "Internal error",
                Some(serde_json::json!({ "details": "Unsupported model: retired-model" })),
            )
            .is_initial_session_config_rejection()
        );
        assert!(
            rpc(
                -32603,
                "Internal error",
                Some(serde_json::json!({ "message": "model not found" })),
            )
            .is_initial_session_config_rejection()
        );
        assert!(
            rpc(
                -32603,
                "Internal error",
                Some(serde_json::json!("unknown model")),
            )
            .is_initial_session_config_rejection()
        );
        assert!(!rpc(-32603, "Internal error", None).is_initial_session_config_rejection());
        assert!(!rpc(-32603, "Cannot remodel layout", None).is_initial_session_config_rejection());
        assert!(
            !rpc(-32000, "Authentication required", None).is_initial_session_config_rejection()
        );
        assert!(
            !rpc(
                -32603,
                "Unsupported model",
                Some(serde_json::json!({ "code": "account_verification_required" })),
            )
            .is_initial_session_config_rejection()
        );
        assert!(
            !rpc(
                -32603,
                "Model quota unavailable",
                Some(serde_json::json!({ "code": "quota_exhausted" })),
            )
            .is_initial_session_config_rejection()
        );
        assert!(
            !rpc(
                -32603,
                "Model billing unavailable",
                Some(serde_json::json!({ "code": "billing_exhausted" })),
            )
            .is_initial_session_config_rejection()
        );
        assert!(
            !AcpFailure::AuthRequired {
                method_hint: None,
                detail: "login".to_string(),
            }
            .is_initial_session_config_rejection()
        );
        assert!(
            !AcpFailure::Timeout {
                operation: "session/new".to_string(),
                timeout_ms: 1000,
            }
            .is_initial_session_config_rejection()
        );
    }

    #[test]
    fn definitive_session_not_found_rpc_requires_a_session_diagnostic_without_auth() {
        let missing = |code, msg: &str, data: Value| {
            matches!(
                AcpFailure::session_rpc_failure(code, msg, Some(&data)),
                Some(AcpFailure::SessionNotFound { .. })
            )
        };
        assert!(missing(-32001, "session missing", Value::Null));
        assert!(!missing(-32602, "Session not found", Value::Null));
        let resource = "Resource not found";
        let old = "Session not found: old";
        assert!(missing(-32002, resource, json!(old)));
        assert!(missing(-32002, resource, json!({"details": old})));
        assert!(missing(
            -32603,
            "Internal error",
            json!({"message": "Session not found"})
        ));
        for msg in [
            "Session not found: acp-old",
            "Session not found: oauth-refactor",
            "Session not found: access token",
            "Session not found: refresh token",
            "Session not found: session expired",
            "Internal error: Session not found",
            "ACP session not found",
        ] {
            assert!(missing(-32002, msg, Value::Null), "{msg}");
        }
        for msg in [
            "Resource not found: /missing/file",
            "Resource not found: /missing/Session not found.txt",
            "/missing/Session not found.txt",
            "Session not found.txt",
            "mysession not found_x",
        ] {
            assert_eq!(AcpFailure::session_rpc_failure(-32002, msg, None), None);
        }
    }
}
