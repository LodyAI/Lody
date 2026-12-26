use crate::error::{ErrorCode, ErrorDisposition, PortError, PortErrorKind};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;
use std::sync::Arc;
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

fn is_definitive_session_not_found_line(line: &str) -> bool {
    let lower = line.trim().to_ascii_lowercase();
    let mut rest = lower.as_str();
    for _ in 0..2 {
        let Some(after) = "rpc error:|acp error:|internal error:|error:|failed:"
            .split('|')
            .find_map(|p| rest.strip_prefix(p))
        else {
            break;
        };
        rest = after.trim_start();
    }
    if let Some(after) = rest.strip_prefix("acp")
        && after.starts_with(char::is_whitespace)
    {
        rest = after.trim_start();
    }
    let Some(tail) = rest.strip_prefix("session not found") else {
        return false;
    };
    match tail.as_bytes().first() {
        None | Some(b':' | b'-' | b'(' | b',' | b'!' | b' ' | b'\t') => true,
        Some(b'.') => tail.as_bytes().get(1).is_none_or(u8::is_ascii_whitespace),
        _ => false,
    }
}

fn collect_rpc_diagnostic_texts<'a>(message: &'a str, data: Option<&'a Value>) -> Vec<&'a str> {
    let mut texts: Vec<&'a str> = (!message.is_empty())
        .then_some(message)
        .into_iter()
        .collect();
    if let Some(val) = data {
        texts.extend(val.as_str().filter(|s| !s.is_empty()));
        for key in ["details", "message"] {
            texts.extend(
                val.get(key)
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty()),
            );
        }
    }
    texts
}

fn has_auth_required_diagnostic(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    "authentication required|not logged in|please run /login|please sign in|please log in|oauth|access token|refresh token|api key expired|token expired|token has expired|session expired"
        .split('|')
        .any(|p| lower.contains(p))
}

impl AcpFailure {
    /// Returns `true` when ACP RPC diagnostic text carries authentication-required indicators.
    pub fn has_auth_required_diagnostic_rpc(message: &str, data: Option<&Value>) -> bool {
        collect_rpc_diagnostic_texts(message, data)
            .iter()
            .any(|t| has_auth_required_diagnostic(t))
    }

    /// Returns `true` when ACP RPC diagnostic text has a definitive missing-session line.
    pub fn has_definitive_session_not_found_diagnostic(
        message: &str,
        data: Option<&Value>,
    ) -> bool {
        let texts = collect_rpc_diagnostic_texts(message, data);
        !texts.iter().any(|t| has_auth_required_diagnostic(t))
            && texts
                .iter()
                .any(|t| t.lines().any(is_definitive_session_not_found_line))
    }

    /// Returns `true` when an ACP JSON-RPC error represents a definitive missing session.
    pub fn is_definitive_session_not_found_rpc(
        code: i64,
        message: &str,
        data: Option<&Value>,
    ) -> bool {
        code == -32001
            || (matches!(code, -32002 | -32603)
                && Self::has_definitive_session_not_found_diagnostic(message, data))
    }

    /// Classifies an ACP JSON-RPC error, promoting `-32000` authentication-required
    /// responses and V2 `rejected_before_insert` auth flags to [`Self::AuthRequired`].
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
    fn definitive_session_not_found_rpc_distinguishes_missing_sessions_from_other_errors() {
        let chk = |c, m: &str, d: Option<&str>| {
            let v = d.map(|s| json!({"details": s}));
            AcpFailure::is_definitive_session_not_found_rpc(c, m, v.as_ref())
        };
        let ok = AcpFailure::is_definitive_session_not_found_rpc;
        assert!(ok(
            -32002,
            "Resource not found",
            Some(&json!("Session not found: old"))
        ));
        assert!(ok(
            -32603,
            "Internal error",
            Some(&json!({"message": "Session not found"}))
        ));
        for (c, m, d) in [
            (-32001, "session missing", None),
            (-32002, "Session not found: acp-old", None),
            (-32002, "Internal error: Session not found", None),
            (-32002, "ACP session not found", None),
            (-32002, "Resource not found", Some("session not found: old")),
        ] {
            assert!(chk(c, m, d));
        }
        for (c, m, d) in [
            (-32002, "Resource not found: /missing/file", None),
            (
                -32002,
                "Resource not found: /missing/Session not found.txt",
                None,
            ),
            (-32002, "/missing/Session not found.txt", None),
            (-32002, "Session not found.txt", None),
            (-32002, "mysession not found_x", None),
            (-32602, "Session not found", None),
            (-32002, "Session not found", Some("OAuth session expired")),
            (-32002, "Session not found", Some("OAuth expired")),
            (
                -32002,
                "Session not found",
                Some("Access token has expired"),
            ),
            (-32002, "Session not found", Some("Please sign in")),
            (-32603, "Session not found", Some("Authentication required")),
        ] {
            assert!(!chk(c, m, d));
        }
    }
}
