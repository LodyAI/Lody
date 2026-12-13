//! Connected cloud API client adapter for E2EE remote machine pairing (`v2`).
//!
//! Aligns `ConvexE2eeBackend` with `packages/cloud-api/src/e2ee-machine-pairing.ts`,
//! `packages/cloud-api/src/index.ts#makeInlineMachineComplete`,
//! `apps/cli/src/lib/cloud-cli-port.ts`, and `apps/cli/src/lib/e2ee/remote-pairing.ts`:
//! - Authenticated Convex RPCs (`e2eeMachinePairing:{begin,inspect,authorizeExisting,cancel,complete,bootstrap}`)
//!   always dial the verified `ServerProfile` control URL and enforce `offer` origin/workspace/expiry
//!   pinning before sending credentials.
//! - Joining-machine ingress claim (`POST /api/e2ee/machine-pairing/claim`) uses a no-redirect
//!   HTTP client against the verified `ServerProfile` ingress origin, authenticates solely via the
//!   single-use offer token and optional `claimMac`, classifies transient vs fatal failures, and
//!   never exposes pairing material or credentials in `Debug` or error strings.

use crate::cloud_link::SecretString;
use crate::e2ee_backend::ConvexE2eeBackend;
use async_trait::async_trait;
use lody_core::{
    E2eeMachineBootstrapReply, E2eeMachineBootstrapWorkspace, E2eeMachinePairingClaimRequest,
    E2eeMachinePairingCompleteReply, LocalE2eePrepareResponseV2, RemoteMachineCommandV2,
    RemoteMachineOfferV2, RemoteMachinePairingPort, RemoteMachinePairingState,
    RemoteMachineStatusV2, ServerProfile, normalize_https_origin, normalize_server_origin,
};
use lody_ports::{ErrorCode, MachineId, PortError, PortErrorKind, PortResult, WorkspaceId};
use reqwest::StatusCode;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::future::Future;
use std::sync::atomic::Ordering;
use std::time::Duration;
use zeroize::Zeroize as _;

const CLAIM_RETRY_BASE_MS: u64 = 1_500;
const CLAIM_RETRY_MAX_MS: u64 = 15_000;
const CLAIM_RETRY_BUDGET_MS: u64 = 60_000;
const CLAIM_RETRY_MAX_ATTEMPTS: usize = 8;
const GATEWAY_RETRY_DELAYS_MS: [u64; 2] = [60, 150];
const MAX_ERROR_BODY_CHARS: usize = 200;

/// Pairing failure returned when HTTP ingress or Convex control calls fail or reject a session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MachinePairingError {
    /// Transient transport or gateway failure eligible for bounded retry (`e2ee_pairing_unavailable_retry_same_command`).
    Retryable { code: &'static str, detail: String },
    /// Fatal protocol, binding, authorization, expiry, cancellation, or conflict failure.
    Fatal {
        code: &'static str,
        kind: MachinePairingFatalKind,
        detail: String,
    },
}

/// Classification of non-retryable machine pairing errors.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MachinePairingFatalKind {
    InvalidInput,
    Unauthorized,
    Forbidden,
    Conflict,
    Expired,
    NotFound,
    Unsupported,
    Protocol,
}

impl std::fmt::Display for MachinePairingError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Retryable { code, detail } | Self::Fatal { code, detail, .. } => {
                if detail.is_empty() {
                    f.write_str(code)
                } else {
                    write!(f, "{code}: {detail}")
                }
            }
        }
    }
}

impl std::error::Error for MachinePairingError {}

impl From<loro_e2ee::BackendError> for MachinePairingError {
    fn from(err: loro_e2ee::BackendError) -> Self {
        match err {
            loro_e2ee::BackendError::RateLimited => Self::Retryable {
                code: "e2ee_pairing_unavailable_retry_same_command",
                detail: "rate limited".to_string(),
            },
            loro_e2ee::BackendError::Network(msg) => {
                if let Some(mapped) = classify_explicit_e2ee_code(&msg) {
                    return mapped;
                }
                if has_e2ee_refusal_body(&msg) {
                    return Self::Fatal {
                        code: "e2ee_pairing_invalid_command",
                        kind: MachinePairingFatalKind::Protocol,
                        detail: msg,
                    };
                }
                let outer_status = outer_http_status_code(&msg);
                if outer_status == Some(401) {
                    return Self::Fatal {
                        code: extract_paired_code(&msg).unwrap_or("e2ee_unauthorized"),
                        kind: MachinePairingFatalKind::Unauthorized,
                        detail: msg,
                    };
                }
                if outer_status == Some(403) {
                    return Self::Fatal {
                        code: extract_paired_code(&msg).unwrap_or("e2ee_unauthorized"),
                        kind: MachinePairingFatalKind::Forbidden,
                        detail: msg,
                    };
                }
                if !outer_status.is_some_and(|status| status >= 500)
                    && msg.contains("ArgumentValidationError")
                {
                    return Self::Fatal {
                        code: "e2ee_pairing_invalid_command",
                        kind: MachinePairingFatalKind::Protocol,
                        detail: msg,
                    };
                }
                Self::Retryable {
                    code: "e2ee_pairing_unavailable_retry_same_command",
                    detail: msg,
                }
            }
            loro_e2ee::BackendError::Unauthorized(msg) => Self::Fatal {
                code: extract_paired_code(&msg).unwrap_or("e2ee_unauthorized"),
                kind: MachinePairingFatalKind::Unauthorized,
                detail: msg,
            },
            loro_e2ee::BackendError::Conflict => Self::Fatal {
                code: "e2ee_pairing_conflict",
                kind: MachinePairingFatalKind::Conflict,
                detail: "pairing session conflict".to_string(),
            },
            loro_e2ee::BackendError::NotFound => Self::Fatal {
                code: "e2ee_not_found",
                kind: MachinePairingFatalKind::NotFound,
                detail: "pairing session not found".to_string(),
            },
            loro_e2ee::BackendError::Unsupported(msg) => Self::Fatal {
                code: "e2ee_unavailable",
                kind: MachinePairingFatalKind::Unsupported,
                detail: msg.to_string(),
            },
            loro_e2ee::BackendError::Protocol(msg) => {
                if let Some(fatal) = classify_explicit_e2ee_code(&msg) {
                    return fatal;
                }
                Self::Fatal {
                    code: "e2ee_pairing_invalid_command",
                    kind: MachinePairingFatalKind::Protocol,
                    detail: msg,
                }
            }
        }
    }
}

impl From<MachinePairingError> for loro_e2ee::BackendError {
    fn from(err: MachinePairingError) -> Self {
        match err {
            MachinePairingError::Retryable { code, detail } => {
                Self::Network(format!("{code}: {detail}"))
            }
            MachinePairingError::Fatal { code, kind, detail } => match kind {
                MachinePairingFatalKind::Unauthorized | MachinePairingFatalKind::Forbidden => {
                    Self::Unauthorized(format!("{code}: {detail}"))
                }
                MachinePairingFatalKind::Conflict => Self::Conflict,
                MachinePairingFatalKind::NotFound => Self::NotFound,
                MachinePairingFatalKind::Unsupported => Self::Unsupported(code),
                MachinePairingFatalKind::InvalidInput
                | MachinePairingFatalKind::Expired
                | MachinePairingFatalKind::Protocol => Self::Protocol(format!("{code}: {detail}")),
            },
        }
    }
}

impl From<MachinePairingError> for PortError {
    fn from(err: MachinePairingError) -> Self {
        match err {
            MachinePairingError::Retryable { code, detail } => {
                Self::with_code(ErrorCode::UpstreamUnavailable, format!("{code}: {detail}"))
            }
            MachinePairingError::Fatal { code, kind, detail } => {
                let err_code = match kind {
                    MachinePairingFatalKind::InvalidInput | MachinePairingFatalKind::Protocol => {
                        ErrorCode::InvalidInput
                    }
                    MachinePairingFatalKind::Unauthorized => ErrorCode::Unauthorized,
                    MachinePairingFatalKind::Forbidden => ErrorCode::Forbidden,
                    MachinePairingFatalKind::Conflict => ErrorCode::Conflict,
                    MachinePairingFatalKind::Expired => ErrorCode::Timeout,
                    MachinePairingFatalKind::NotFound => ErrorCode::NotFound,
                    MachinePairingFatalKind::Unsupported => ErrorCode::CapabilityUnavailable,
                };
                Self::with_code(err_code, format!("{code}: {detail}"))
            }
        }
    }
}

fn port_err_to_pairing_err(err: PortError) -> MachinePairingError {
    let kind = match err.kind {
        PortErrorKind::Unauthorized => MachinePairingFatalKind::Unauthorized,
        PortErrorKind::Forbidden => MachinePairingFatalKind::Forbidden,
        PortErrorKind::Conflict => MachinePairingFatalKind::Conflict,
        PortErrorKind::Timeout => MachinePairingFatalKind::Expired,
        PortErrorKind::NotFound => MachinePairingFatalKind::NotFound,
        PortErrorKind::CapabilityUnavailable => MachinePairingFatalKind::Unsupported,
        PortErrorKind::InvalidInput => MachinePairingFatalKind::InvalidInput,
        PortErrorKind::Unavailable
        | PortErrorKind::EntitlementReadOnly
        | PortErrorKind::Internal => MachinePairingFatalKind::Protocol,
    };
    let msg = err.to_string();
    MachinePairingError::Fatal {
        code: extract_paired_code(&msg).unwrap_or("e2ee_pairing_invalid_command"),
        kind,
        detail: msg,
    }
}

/// Resolves the verified ingress origin pinned to `profile` (`profile.server_origin`),
/// matching TS `VITE_SERVER_URL` / `LODY_SERVER_URL` without confusing it with `discovery.site_origin`
/// or `discovery.control_api_url`.
pub(crate) fn resolve_profile_ingress_origin(
    profile: &ServerProfile,
) -> Result<String, MachinePairingError> {
    normalize_server_origin(&profile.server_origin).map_err(port_err_to_pairing_err)
}

/// Verifies that an untrusted `offer` pins the exact HTTPS origins configured in `profile`:
/// `offer.deployment_url == control_api_url` and `offer.ingress_url == server_origin`.
///
/// Rejects before any network request if `profile` lacks canonical HTTPS origins or if either
/// `offer.deployment_url` or `offer.ingress_url` diverges from `profile`.
pub(crate) fn verify_offer_matches_profile(
    profile: &ServerProfile,
    offer: &RemoteMachineOfferV2,
) -> Result<(), MachinePairingError> {
    let expected_deployment = normalize_https_origin(Some(&profile.discovery.control_api_url))
        .ok_or_else(|| MachinePairingError::Fatal {
            code: "e2ee_untrusted_service_origin",
            kind: MachinePairingFatalKind::Forbidden,
            detail: "configured server profile control_api_url is not a canonical https origin"
                .to_string(),
        })?;
    let ingress_raw = resolve_profile_ingress_origin(profile)?;
    let expected_ingress =
        normalize_https_origin(Some(&ingress_raw)).ok_or_else(|| MachinePairingError::Fatal {
            code: "e2ee_untrusted_service_origin",
            kind: MachinePairingFatalKind::Forbidden,
            detail: "configured server profile server_origin is not a canonical https origin"
                .to_string(),
        })?;
    if offer.deployment_url != expected_deployment || offer.ingress_url != expected_ingress {
        return Err(MachinePairingError::Fatal {
            code: "e2ee_untrusted_service_origin",
            kind: MachinePairingFatalKind::Forbidden,
            detail: "pairing offer endpoints do not match the configured server profile"
                .to_string(),
        });
    }
    Ok(())
}

/// Validates signature, workspace binding, freshness, and profile origin pinning on `offer`.
fn validate_offer_for_backend(
    backend: &ConvexE2eeBackend,
    offer: &RemoteMachineOfferV2,
) -> Result<(), MachinePairingError> {
    offer.verify_signature().map_err(port_err_to_pairing_err)?;
    if offer.workspace_id != backend.workspace_id() {
        return Err(MachinePairingError::Fatal {
            code: "e2ee_binding_conflict",
            kind: MachinePairingFatalKind::Conflict,
            detail: "pairing offer workspaceId does not match bound workspace".to_string(),
        });
    }
    let now_ms = backend.clock().now_epoch_ms().as_u64();
    if offer.is_expired_at(now_ms) {
        return Err(MachinePairingError::Fatal {
            code: "e2ee_pairing_expired_create_new_command",
            kind: MachinePairingFatalKind::Expired,
            detail: "remote machine pairing offer has expired".to_string(),
        });
    }
    verify_offer_matches_profile(backend.profile(), offer)?;
    Ok(())
}

/// Rejects terminal failure states returned inside a 2xx `RemoteMachineStatusV2` reply
/// matching `apps/cli/src/lib/e2ee/remote-pairing.ts`.
pub fn check_terminal_pairing_status(
    status: &RemoteMachineStatusV2,
) -> Result<(), MachinePairingError> {
    match status.status {
        RemoteMachinePairingState::Cancelled => Err(MachinePairingError::Fatal {
            code: "e2ee_pairing_cancelled_create_new_command",
            kind: MachinePairingFatalKind::Protocol,
            detail: "remote machine pairing session was cancelled".to_string(),
        }),
        RemoteMachinePairingState::Expired => Err(MachinePairingError::Fatal {
            code: "e2ee_pairing_expired_create_new_command",
            kind: MachinePairingFatalKind::Expired,
            detail: "remote machine pairing session has expired".to_string(),
        }),
        RemoteMachinePairingState::Conflict => {
            if status.no_admission_reserved == Some(true) {
                Err(MachinePairingError::Fatal {
                    code: "e2ee_pairing_claimed_by_another_machine",
                    kind: MachinePairingFatalKind::Conflict,
                    detail: "pairing command was claimed by another machine".to_string(),
                })
            } else {
                Err(MachinePairingError::Fatal {
                    code: "e2ee_pairing_conflict_create_new_command",
                    kind: MachinePairingFatalKind::Conflict,
                    detail: "remote machine pairing session conflicted".to_string(),
                })
            }
        }
        RemoteMachinePairingState::Pending
        | RemoteMachinePairingState::Claimed
        | RemoteMachinePairingState::Admitting
        | RemoteMachinePairingState::Admitted
        | RemoteMachinePairingState::Ready => Ok(()),
    }
}

fn validate_claim_status_reply(
    status: &RemoteMachineStatusV2,
    expected_pairing_session_id: &[u8; 16],
    sent_material: &LocalE2eePrepareResponseV2,
) -> Result<(), MachinePairingError> {
    if &status.pairing_session_id != expected_pairing_session_id {
        return Err(MachinePairingError::Fatal {
            code: "e2ee_pairing_conflict",
            kind: MachinePairingFatalKind::Conflict,
            detail: "relay returned status for a different pairingSessionId".to_string(),
        });
    }
    if status.material.as_ref().is_some_and(|m| m != sent_material)
        || (status.status == RemoteMachinePairingState::Conflict
            && status.no_admission_reserved == Some(true))
    {
        return Err(MachinePairingError::Fatal {
            code: "e2ee_pairing_claimed_by_another_machine",
            kind: MachinePairingFatalKind::Conflict,
            detail: "pairing command was already claimed by another machine".to_string(),
        });
    }
    Ok(())
}

fn has_e2ee_refusal_body(body: &str) -> bool {
    let bytes = body.as_bytes();
    let mut i = 0;
    while i + 5 < bytes.len() {
        let at_word_start =
            i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
        if at_word_start
            && bytes[i..i + 5].eq_ignore_ascii_case(b"e2ee_")
            && (bytes[i + 5].is_ascii_alphanumeric() || bytes[i + 5] == b'_')
        {
            return true;
        }
        i += 1;
    }
    false
}

fn extract_paired_code(msg: &str) -> Option<&'static str> {
    const KNOWN: [&str; 15] = [
        "e2ee_pairing_claimed_by_another_machine",
        "e2ee_pairing_expired_create_new_command",
        "e2ee_pairing_cancelled_create_new_command",
        "e2ee_pairing_conflict_create_new_command",
        "e2ee_pairing_superseded_create_new_command",
        "e2ee_pairing_unavailable_retry_same_command",
        "e2ee_pairing_invalid_command",
        "e2ee_pairing_conflict",
        "e2ee_pairing_key_revoked",
        "e2ee_pairing_mac_invalid",
        "e2ee_pairing_forbidden",
        "e2ee_binding_conflict",
        "e2ee_device_revoked",
        "e2ee_member_removed",
        "e2ee_untrusted_service_origin",
    ];
    KNOWN.into_iter().find(|&code| msg.contains(code))
}

fn classify_explicit_e2ee_code(msg: &str) -> Option<MachinePairingError> {
    let code = extract_paired_code(msg)?;
    match code {
        "e2ee_pairing_unavailable_retry_same_command" => Some(MachinePairingError::Retryable {
            code,
            detail: msg.to_string(),
        }),
        "e2ee_pairing_key_revoked"
        | "e2ee_pairing_mac_invalid"
        | "e2ee_pairing_forbidden"
        | "e2ee_device_revoked"
        | "e2ee_member_removed" => Some(MachinePairingError::Fatal {
            code,
            kind: MachinePairingFatalKind::Unauthorized,
            detail: code.to_string(),
        }),
        "e2ee_untrusted_service_origin" => Some(MachinePairingError::Fatal {
            code,
            kind: MachinePairingFatalKind::Forbidden,
            detail: msg.to_string(),
        }),
        "e2ee_pairing_claimed_by_another_machine"
        | "e2ee_pairing_conflict_create_new_command"
        | "e2ee_pairing_conflict"
        | "e2ee_binding_conflict" => Some(MachinePairingError::Fatal {
            code,
            kind: MachinePairingFatalKind::Conflict,
            detail: code.to_string(),
        }),
        "e2ee_pairing_expired_create_new_command" => Some(MachinePairingError::Fatal {
            code,
            kind: MachinePairingFatalKind::Expired,
            detail: code.to_string(),
        }),
        "e2ee_pairing_cancelled_create_new_command"
        | "e2ee_pairing_superseded_create_new_command"
        | "e2ee_pairing_invalid_command" => Some(MachinePairingError::Fatal {
            code,
            kind: MachinePairingFatalKind::Protocol,
            detail: code.to_string(),
        }),
        _ => None,
    }
}

fn classify_claim_http_error(status: StatusCode, redacted_body: &str) -> MachinePairingError {
    if status.is_redirection() {
        return MachinePairingError::Fatal {
            code: "e2ee_untrusted_service_origin",
            kind: MachinePairingFatalKind::Forbidden,
            detail: format!("claim endpoint attempted unexpected HTTP redirect {status}"),
        };
    }

    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(redacted_body)
        && let Some(raw_code) = map.get("code").and_then(Value::as_str)
    {
        if let Some(mapped) = classify_explicit_e2ee_code(raw_code) {
            return mapped;
        }
        if matches!(
            raw_code,
            "e2ee_pairing_unavailable_retry_same_command" | "RATE_LIMITED"
        ) {
            return MachinePairingError::Retryable {
                code: "e2ee_pairing_unavailable_retry_same_command",
                detail: format!("claim HTTP {status}: {raw_code}"),
            };
        }
        if raw_code.starts_with("e2ee_") {
            return MachinePairingError::Fatal {
                code: "e2ee_pairing_invalid_command",
                kind: MachinePairingFatalKind::Protocol,
                detail: format!("claim HTTP {status}: {raw_code}"),
            };
        }
    }

    let bounded: String = redacted_body
        .trim()
        .chars()
        .take(MAX_ERROR_BODY_CHARS)
        .collect();
    if has_e2ee_refusal_body(&bounded) {
        if let Some(mapped) = classify_explicit_e2ee_code(&bounded) {
            return mapped;
        }
        return MachinePairingError::Fatal {
            code: "e2ee_pairing_invalid_command",
            kind: MachinePairingFatalKind::Protocol,
            detail: format!("claim HTTP {status}: {bounded}"),
        };
    }

    match status.as_u16() {
        409 => MachinePairingError::Fatal {
            code: "e2ee_pairing_conflict_create_new_command",
            kind: MachinePairingFatalKind::Conflict,
            detail: format!("claim HTTP 409: {bounded}"),
        },
        410 => MachinePairingError::Fatal {
            code: "e2ee_pairing_expired_create_new_command",
            kind: MachinePairingFatalKind::Expired,
            detail: format!("claim HTTP 410: {bounded}"),
        },
        401 | 403 => MachinePairingError::Fatal {
            code: "e2ee_unauthorized",
            kind: MachinePairingFatalKind::Unauthorized,
            detail: format!("claim HTTP {status}: {bounded}"),
        },
        404 => MachinePairingError::Fatal {
            code: "e2ee_not_found",
            kind: MachinePairingFatalKind::NotFound,
            detail: format!("claim HTTP 404: {bounded}"),
        },
        429 | 500 | 502 | 503 | 504 => MachinePairingError::Retryable {
            code: "e2ee_pairing_unavailable_retry_same_command",
            detail: format!("claim HTTP {status}: {bounded}"),
        },
        _ => MachinePairingError::Fatal {
            code: "e2ee_pairing_invalid_command",
            kind: MachinePairingFatalKind::Protocol,
            detail: format!("claim HTTP {status}: {bounded}"),
        },
    }
}

/// Extracts the outer HTTP status code when `detail` starts with `"<path> HTTP <NNN>..."`
/// or `"HTTP <NNN>..."` before any `": "` body separator, ignoring body text such as
/// `"upstream HTTP 401"` or `"downstream HTTP 503"`.
fn outer_http_status_code(detail: &str) -> Option<u16> {
    let header = detail.split(": ").next().unwrap_or(detail);
    let after_http = if let Some(rest) = header.strip_prefix("HTTP ") {
        rest
    } else if let Some((target, rest)) = header.split_once(" HTTP ") {
        if target.is_empty() || target.chars().any(char::is_whitespace) {
            return None;
        }
        rest
    } else {
        return None;
    };
    let code_str = after_http.split_whitespace().next()?;
    if code_str.len() == 3 && code_str.bytes().all(|b| b.is_ascii_digit()) {
        code_str.parse::<u16>().ok()
    } else {
        None
    }
}

/// Mirrors TS `rejectsOptionalField(error, 'includeBootstrap')` in
/// `packages/cloud-api/src/index.ts#makeInlineMachineComplete`, restricted to explicit
/// `ArgumentValidationError` rejections of `includeBootstrap` itself — never outer 5xx/401/403,
/// `e2ee_*` refusals, or validator errors on another field whose prose mentions it.
fn rejects_include_bootstrap_field(detail: &str) -> bool {
    if outer_http_status_code(detail)
        .is_some_and(|status| status >= 500 || matches!(status, 401 | 403))
        || has_e2ee_refusal_body(detail)
        || !detail.contains("ArgumentValidationError")
    {
        return false;
    }
    [
        "extra field `includeBootstrap`",
        "extra field 'includeBootstrap'",
        "extra field \"includeBootstrap\"",
        "unknown field `includeBootstrap`",
        "unknown field 'includeBootstrap'",
        "unknown field \"includeBootstrap\"",
        "unexpected field `includeBootstrap`",
        "unexpected field 'includeBootstrap'",
        "unexpected field \"includeBootstrap\"",
    ]
    .iter()
    .any(|pattern| detail.contains(pattern))
}

impl ConvexE2eeBackend {
    fn ingress_transport_base(&self) -> Result<String, MachinePairingError> {
        #[cfg(test)]
        if let Some(ingress) = self.loopback_ingress_url() {
            return Ok(ingress);
        }
        resolve_profile_ingress_origin(self.profile())
    }

    async fn build_device_access_args(
        &self,
        genesis_hash: Option<&str>,
    ) -> Result<(Value, SecretString, Option<SecretString>), MachinePairingError> {
        let auth = self.auth_token();
        let cred = self
            .resolve_required_credential(self.workspace_id(), genesis_hash)
            .await?;
        let cli_tok = self.cli_token();
        let mut args = json!({
            "workspaceId": self.workspace_id(),
            "credential": cred.expose_secret(),
        });
        if let Some(ref ct) = cli_tok
            && let Some(obj) = args.as_object_mut()
        {
            obj.insert(
                "cliToken".to_string(),
                Value::String(ct.expose_secret().to_string()),
            );
        }
        Ok((args, cred, auth))
    }

    async fn call_machine_pairing_convex<Resp, F, Fut>(
        &self,
        kind: &str,
        path: &str,
        args: Value,
        bearer: Option<SecretString>,
        redacted_secrets: &[SecretString],
        mut sleep_fn: F,
    ) -> Result<Resp, MachinePairingError>
    where
        Resp: DeserializeOwned,
        F: FnMut(Duration) -> Fut,
        Fut: Future<Output = ()>,
    {
        let mut retries = GATEWAY_RETRY_DELAYS_MS.iter().copied();
        loop {
            match self
                .call_convex_with_redactions(
                    kind,
                    path,
                    args.clone(),
                    bearer.clone(),
                    redacted_secrets,
                )
                .await
            {
                Ok(val) => {
                    return serde_json::from_value(val).map_err(|e| MachinePairingError::Fatal {
                        code: "e2ee_pairing_invalid_command",
                        kind: MachinePairingFatalKind::Protocol,
                        detail: format!("{path} response decode error: {e}"),
                    });
                }
                Err(loro_e2ee::BackendError::Network(ref detail))
                    if matches!(outer_http_status_code(detail), Some(502 | 503 | 504))
                        && !has_e2ee_refusal_body(detail) =>
                {
                    if let Some(delay_ms) = retries.next() {
                        sleep_fn(Duration::from_millis(delay_ms)).await;
                    } else {
                        return Err(MachinePairingError::from(loro_e2ee::BackendError::Network(
                            detail.clone(),
                        )));
                    }
                }
                Err(other) => return Err(MachinePairingError::from(other)),
            }
        }
    }

    /// Initiates a remote machine pairing session (`e2eeMachinePairing:begin`) as an approved personal device.
    pub async fn machine_pairing_begin(
        &self,
        offer: &RemoteMachineOfferV2,
    ) -> Result<RemoteMachineStatusV2, MachinePairingError> {
        self.ensure_auth_token()?;
        validate_offer_for_backend(self, offer)?;
        let genesis_hex = hex::encode(offer.genesis_hash);
        let (mut args, cred, auth) = self.build_device_access_args(Some(&genesis_hex)).await?;
        let offer_val = serde_json::to_value(offer).map_err(|e| MachinePairingError::Fatal {
            code: "e2ee_pairing_invalid_command",
            kind: MachinePairingFatalKind::Protocol,
            detail: format!("serialize RemoteMachineOfferV2: {e}"),
        })?;
        if let Some(obj) = args.as_object_mut() {
            obj.insert("offer".to_string(), offer_val);
        }
        let secrets = [
            cred,
            SecretString::new(hex::encode(offer.token)),
            SecretString::new(hex::encode(offer.signature)),
        ];
        let status: RemoteMachineStatusV2 = self
            .call_machine_pairing_convex(
                "mutation",
                "e2eeMachinePairing:begin",
                args,
                auth,
                &secrets,
                tokio::time::sleep,
            )
            .await?;
        if status.pairing_session_id != offer.pairing_session_id {
            return Err(MachinePairingError::Fatal {
                code: "e2ee_pairing_conflict",
                kind: MachinePairingFatalKind::Conflict,
                detail: "e2eeMachinePairing:begin returned mismatched pairingSessionId".to_string(),
            });
        }
        Ok(status)
    }

    /// Inspects current pairing state on the approver side (`e2eeMachinePairing:inspect`).
    pub async fn machine_pairing_inspect(
        &self,
        pairing_session_id: [u8; 16],
    ) -> Result<RemoteMachineStatusV2, MachinePairingError> {
        self.ensure_auth_token()?;
        let psid_hex = hex::encode(pairing_session_id);
        let (mut args, cred, auth) = self.build_device_access_args(None).await?;
        if let Some(obj) = args.as_object_mut() {
            obj.insert("pairingSessionId".to_string(), Value::String(psid_hex));
        }
        let status: RemoteMachineStatusV2 = self
            .call_machine_pairing_convex(
                "query",
                "e2eeMachinePairing:inspect",
                args,
                auth,
                std::slice::from_ref(&cred),
                tokio::time::sleep,
            )
            .await?;
        if status.pairing_session_id != pairing_session_id {
            return Err(MachinePairingError::Fatal {
                code: "e2ee_pairing_conflict",
                kind: MachinePairingFatalKind::Conflict,
                detail: "e2eeMachinePairing:inspect returned mismatched pairingSessionId"
                    .to_string(),
            });
        }
        Ok(status)
    }

    /// Marks an already-admitted machine authorized in the session (`e2eeMachinePairing:authorizeExisting`).
    pub async fn machine_pairing_authorize_existing(
        &self,
        pairing_session_id: [u8; 16],
    ) -> Result<RemoteMachineStatusV2, MachinePairingError> {
        self.ensure_auth_token()?;
        let psid_hex = hex::encode(pairing_session_id);
        let (mut args, cred, auth) = self.build_device_access_args(None).await?;
        if let Some(obj) = args.as_object_mut() {
            obj.insert("pairingSessionId".to_string(), Value::String(psid_hex));
        }
        let status: RemoteMachineStatusV2 = self
            .call_machine_pairing_convex(
                "mutation",
                "e2eeMachinePairing:authorizeExisting",
                args,
                auth,
                std::slice::from_ref(&cred),
                tokio::time::sleep,
            )
            .await?;
        if status.pairing_session_id != pairing_session_id {
            return Err(MachinePairingError::Fatal {
                code: "e2ee_pairing_conflict",
                kind: MachinePairingFatalKind::Conflict,
                detail: "e2eeMachinePairing:authorizeExisting returned mismatched pairingSessionId"
                    .to_string(),
            });
        }
        Ok(status)
    }

    /// Cancels an active remote machine pairing session (`e2eeMachinePairing:cancel`).
    pub async fn machine_pairing_cancel(
        &self,
        pairing_session_id: [u8; 16],
    ) -> Result<RemoteMachineStatusV2, MachinePairingError> {
        self.ensure_auth_token()?;
        let psid_hex = hex::encode(pairing_session_id);
        let (mut args, cred, auth) = self.build_device_access_args(None).await?;
        if let Some(obj) = args.as_object_mut() {
            obj.insert("pairingSessionId".to_string(), Value::String(psid_hex));
        }
        let status: RemoteMachineStatusV2 = self
            .call_machine_pairing_convex(
                "mutation",
                "e2eeMachinePairing:cancel",
                args,
                auth,
                std::slice::from_ref(&cred),
                tokio::time::sleep,
            )
            .await?;
        if status.pairing_session_id != pairing_session_id {
            return Err(MachinePairingError::Fatal {
                code: "e2ee_pairing_conflict",
                kind: MachinePairingFatalKind::Conflict,
                detail: "e2eeMachinePairing:cancel returned mismatched pairingSessionId"
                    .to_string(),
            });
        }
        Ok(status)
    }

    /// Sends a single non-redirecting claim request (`POST /api/e2ee/machine-pairing/claim`)
    /// from the joining machine using `command` and `material`.
    pub async fn machine_pairing_claim_once(
        &self,
        command: &RemoteMachineCommandV2,
        material: &LocalE2eePrepareResponseV2,
    ) -> Result<RemoteMachineStatusV2, MachinePairingError> {
        validate_offer_for_backend(self, &command.offer)?;
        let claim_req = E2eeMachinePairingClaimRequest::from_command(command, material.clone())
            .map_err(port_err_to_pairing_err)?;
        let ingress_base = self.ingress_transport_base()?;
        let endpoint = format!(
            "{}/api/e2ee/machine-pairing/claim",
            ingress_base.trim_end_matches('/')
        );

        let mut redactions = vec![
            SecretString::new(hex::encode(claim_req.token)),
            SecretString::new(hex::encode(&claim_req.material.possession_evidence)),
            SecretString::new(hex::encode(claim_req.material.binding_signature)),
        ];
        if let Some(mac) = claim_req.claim_mac {
            redactions.push(SecretString::new(hex::encode(mac)));
        }
        if let Some(secret) = command.claim_secret {
            redactions.push(SecretString::new(hex::encode(secret)));
        }

        let resp = self
            .no_redirect_http()
            .post(&endpoint)
            .json(&claim_req)
            .send()
            .await
            .map_err(|e| MachinePairingError::Retryable {
                code: "e2ee_pairing_unavailable_retry_same_command",
                detail: format!("machine-pairing claim transport failed: {e}"),
            })?;
        let status = resp.status();
        let mut raw_body = resp
            .text()
            .await
            .map_err(|e| MachinePairingError::Retryable {
                code: "e2ee_pairing_unavailable_retry_same_command",
                detail: format!("machine-pairing claim body interrupted: {e}"),
            })?;

        if !status.is_success() {
            let mut redacted_body = self.redact_known_secrets(raw_body, &redactions);
            let err = classify_claim_http_error(status, &redacted_body);
            redacted_body.zeroize();
            return Err(err);
        }

        let decode_res = serde_json::from_str::<RemoteMachineStatusV2>(&raw_body);
        raw_body.zeroize();
        let parsed = decode_res.map_err(|e| {
            let safe_err = self.redact_known_secrets(e.to_string(), &redactions);
            MachinePairingError::Fatal {
                code: "e2ee_pairing_invalid_command",
                kind: MachinePairingFatalKind::Protocol,
                detail: format!("decode claim status reply: {safe_err}"),
            }
        })?;
        validate_claim_status_reply(&parsed, &command.offer.pairing_session_id, material)?;
        Ok(parsed)
    }

    /// Executes `machine_pairing_claim_once` with TS-parity bounded exponential backoff
    /// (`base=1500ms`, `max=15_000ms`, `budget=60_000ms`, `max_attempts=8`).
    pub async fn machine_pairing_claim(
        &self,
        command: &RemoteMachineCommandV2,
        material: &LocalE2eePrepareResponseV2,
    ) -> Result<RemoteMachineStatusV2, MachinePairingError> {
        self.machine_pairing_claim_with_sleeper(command, material, tokio::time::sleep)
            .await
    }

    /// Bounded-retry claim helper accepting an injectable async sleeper for deterministic tests.
    pub async fn machine_pairing_claim_with_sleeper<F, Fut>(
        &self,
        command: &RemoteMachineCommandV2,
        material: &LocalE2eePrepareResponseV2,
        mut sleep_fn: F,
    ) -> Result<RemoteMachineStatusV2, MachinePairingError>
    where
        F: FnMut(Duration) -> Fut,
        Fut: Future<Output = ()>,
    {
        let start_ms = self.clock().now_monotonic_ms().as_u64();
        let deadline_ms = start_ms.saturating_add(CLAIM_RETRY_BUDGET_MS);
        let mut delay_ms = CLAIM_RETRY_BASE_MS;
        let mut attempts: usize = 0;
        let mut last_retryable: Option<MachinePairingError> = None;

        loop {
            let now_ms = self.clock().now_monotonic_ms().as_u64();
            if now_ms >= deadline_ms {
                return Err(
                    last_retryable.unwrap_or_else(|| MachinePairingError::Retryable {
                        code: "e2ee_pairing_unavailable_retry_same_command",
                        detail: "claim retry budget exhausted".to_string(),
                    }),
                );
            }

            match self.machine_pairing_claim_once(command, material).await {
                Ok(status) => return Ok(status),
                Err(err @ MachinePairingError::Retryable { .. }) => {
                    last_retryable = Some(err.clone());
                    attempts = attempts.saturating_add(1);
                    let remaining_after =
                        deadline_ms.saturating_sub(self.clock().now_monotonic_ms().as_u64());
                    if remaining_after == 0 || attempts >= CLAIM_RETRY_MAX_ATTEMPTS {
                        return Err(err);
                    }
                    let wait_ms = delay_ms.min(remaining_after);
                    sleep_fn(Duration::from_millis(wait_ms)).await;
                    delay_ms = delay_ms.saturating_mul(2).min(CLAIM_RETRY_MAX_MS);
                }
                Err(fatal) => return Err(fatal),
            }
        }
    }

    /// Completes remote machine pairing (`e2eeMachinePairing:complete`) from the admitted machine,
    /// requesting `includeBootstrap: true` and falling back if an older backend rejects that field.
    pub async fn machine_pairing_complete(
        &self,
        pairing_session_id: [u8; 16],
    ) -> Result<E2eeMachinePairingCompleteReply, MachinePairingError> {
        self.machine_pairing_complete_with_sleeper(pairing_session_id, tokio::time::sleep)
            .await
    }

    async fn machine_pairing_complete_with_sleeper<F, Fut>(
        &self,
        pairing_session_id: [u8; 16],
        mut sleep_fn: F,
    ) -> Result<E2eeMachinePairingCompleteReply, MachinePairingError>
    where
        F: FnMut(Duration) -> Fut,
        Fut: Future<Output = ()>,
    {
        let psid_hex = hex::encode(pairing_session_id);
        let (base_args, cred, auth) = self.build_device_access_args(None).await?;
        let cred_slice = std::slice::from_ref(&cred);

        let try_inline = self.inline_machine_complete_flag().load(Ordering::Acquire);
        let reply: E2eeMachinePairingCompleteReply = if try_inline {
            let mut inline_args = base_args.clone();
            if let Some(obj) = inline_args.as_object_mut() {
                obj.insert(
                    "pairingSessionId".to_string(),
                    Value::String(psid_hex.clone()),
                );
                obj.insert("includeBootstrap".to_string(), Value::Bool(true));
            }
            match self
                .call_machine_pairing_convex::<E2eeMachinePairingCompleteReply, _, _>(
                    "mutation",
                    "e2eeMachinePairing:complete",
                    inline_args,
                    auth.clone(),
                    cred_slice,
                    &mut sleep_fn,
                )
                .await
            {
                Ok(reply) => reply,
                Err(MachinePairingError::Fatal {
                    kind: MachinePairingFatalKind::Protocol,
                    ref detail,
                    ..
                }) if rejects_include_bootstrap_field(detail) => {
                    self.inline_machine_complete_flag()
                        .store(false, Ordering::Release);
                    let mut plain_args = base_args;
                    if let Some(obj) = plain_args.as_object_mut() {
                        obj.insert("pairingSessionId".to_string(), Value::String(psid_hex));
                    }
                    self.call_machine_pairing_convex(
                        "mutation",
                        "e2eeMachinePairing:complete",
                        plain_args,
                        auth,
                        cred_slice,
                        &mut sleep_fn,
                    )
                    .await?
                }
                Err(other) => return Err(other),
            }
        } else {
            let mut plain_args = base_args;
            if let Some(obj) = plain_args.as_object_mut() {
                obj.insert("pairingSessionId".to_string(), Value::String(psid_hex));
            }
            self.call_machine_pairing_convex(
                "mutation",
                "e2eeMachinePairing:complete",
                plain_args,
                auth,
                cred_slice,
                &mut sleep_fn,
            )
            .await?
        };

        if reply.status.pairing_session_id != pairing_session_id {
            return Err(MachinePairingError::Fatal {
                code: "e2ee_pairing_conflict",
                kind: MachinePairingFatalKind::Conflict,
                detail: "e2eeMachinePairing:complete returned mismatched pairingSessionId"
                    .to_string(),
            });
        }
        if let Some(ref boot @ E2eeMachineBootstrapReply::Authorized { .. }) = reply.bootstrap {
            boot.verify_workspace_scope(None, self.workspace_id(), None)
                .map(|_| ())
                .map_err(port_err_to_pairing_err)?;
        }
        Ok(reply)
    }

    /// Queries the machine's credential-scoped authorization snapshot (`e2eeMachinePairing:bootstrap`).
    ///
    /// Enforces single-workspace scope (`workspaces.len() == 1` matching `self.workspace_id()`) on
    /// `Authorized` replies; callers should invoke `verify_workspace_scope` with expected
    /// `account_id` and pinned `genesis_hash` (or [`Self::machine_pairing_bootstrap_verified`])
    /// before treating the machine as joined.
    pub async fn machine_pairing_bootstrap(
        &self,
        machine_id: &str,
    ) -> Result<E2eeMachineBootstrapReply, MachinePairingError> {
        let trimmed_machine = machine_id.trim();
        if trimmed_machine.is_empty() || trimmed_machine.len() > 256 {
            return Err(MachinePairingError::Fatal {
                code: "e2ee_pairing_invalid_command",
                kind: MachinePairingFatalKind::InvalidInput,
                detail: "machineId must be 1..=256 bytes".to_string(),
            });
        }
        let cred = self
            .resolve_required_credential(self.workspace_id(), None)
            .await?;
        let auth = self.auth_token();
        let args = json!({
            "workspaceId": self.workspace_id(),
            "credential": cred.expose_secret(),
            "machineId": trimmed_machine,
        });
        let reply: E2eeMachineBootstrapReply = self
            .call_machine_pairing_convex(
                "query",
                "e2eeMachinePairing:bootstrap",
                args,
                auth,
                std::slice::from_ref(&cred),
                tokio::time::sleep,
            )
            .await?;
        if let E2eeMachineBootstrapReply::Authorized { .. } = reply {
            reply
                .verify_workspace_scope(None, self.workspace_id(), None)
                .map(|_| ())
                .map_err(port_err_to_pairing_err)?;
        }
        Ok(reply)
    }

    /// Queries `e2eeMachinePairing:bootstrap` and enforces full account, single-workspace, and
    /// pinned `genesis_hash` scope before returning the authorized workspace descriptor.
    pub async fn machine_pairing_bootstrap_verified(
        &self,
        expected_account_id: &str,
        expected_genesis_hash: [u8; 32],
        machine_id: &str,
    ) -> Result<E2eeMachineBootstrapWorkspace, MachinePairingError> {
        let reply = self.machine_pairing_bootstrap(machine_id).await?;
        reply
            .verify_workspace_scope(
                Some(expected_account_id),
                self.workspace_id(),
                Some(expected_genesis_hash),
            )
            .cloned()
            .map_err(port_err_to_pairing_err)
    }
}

fn verify_bound_workspace(
    backend: &ConvexE2eeBackend,
    workspace_id: &WorkspaceId,
) -> PortResult<()> {
    if workspace_id.0 != backend.workspace_id() {
        return Err(PortError::with_code(
            ErrorCode::Conflict,
            "e2ee_binding_conflict: workspace mismatch",
        ));
    }
    Ok(())
}

#[async_trait]
impl RemoteMachinePairingPort for ConvexE2eeBackend {
    async fn begin(
        &self,
        workspace_id: &WorkspaceId,
        offer: &RemoteMachineOfferV2,
    ) -> PortResult<RemoteMachineStatusV2> {
        verify_bound_workspace(self, workspace_id)?;
        self.machine_pairing_begin(offer)
            .await
            .map_err(PortError::from)
    }

    async fn claim(
        &self,
        workspace_id: &WorkspaceId,
        command: &RemoteMachineCommandV2,
        material: &LocalE2eePrepareResponseV2,
    ) -> PortResult<RemoteMachineStatusV2> {
        verify_bound_workspace(self, workspace_id)?;
        self.machine_pairing_claim(command, material)
            .await
            .map_err(PortError::from)
    }

    async fn inspect(
        &self,
        workspace_id: &WorkspaceId,
        pairing_session_id: [u8; 16],
    ) -> PortResult<RemoteMachineStatusV2> {
        verify_bound_workspace(self, workspace_id)?;
        self.machine_pairing_inspect(pairing_session_id)
            .await
            .map_err(PortError::from)
    }

    async fn authorize_existing(
        &self,
        workspace_id: &WorkspaceId,
        pairing_session_id: [u8; 16],
    ) -> PortResult<RemoteMachineStatusV2> {
        verify_bound_workspace(self, workspace_id)?;
        self.machine_pairing_authorize_existing(pairing_session_id)
            .await
            .map_err(PortError::from)
    }

    async fn cancel(
        &self,
        workspace_id: &WorkspaceId,
        pairing_session_id: [u8; 16],
    ) -> PortResult<RemoteMachineStatusV2> {
        verify_bound_workspace(self, workspace_id)?;
        self.machine_pairing_cancel(pairing_session_id)
            .await
            .map_err(PortError::from)
    }

    async fn complete(
        &self,
        workspace_id: &WorkspaceId,
        pairing_session_id: [u8; 16],
    ) -> PortResult<E2eeMachinePairingCompleteReply> {
        verify_bound_workspace(self, workspace_id)?;
        self.machine_pairing_complete(pairing_session_id)
            .await
            .map_err(PortError::from)
    }

    async fn bootstrap(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
    ) -> PortResult<E2eeMachineBootstrapReply> {
        verify_bound_workspace(self, workspace_id)?;
        self.machine_pairing_bootstrap(&machine_id.0)
            .await
            .map_err(PortError::from)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::Json;
    use axum::Router;
    use axum::extract::State;
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::post;
    use lody_core::{
        BackendCapabilities, BackendNetworkPolicy, ServerId, WellKnownDiscoveryDoc,
        remote_machine_claim_mac_v1,
    };
    use lody_ports::{CapabilitySet, ClockPort, PlatformCapability, VirtualClock};
    use std::sync::Arc;
    use tokio::net::TcpListener;

    #[derive(Default)]
    struct MockRelayState {
        calls: Vec<(String, HeaderMap, Value)>,
        claim_calls: Vec<(HeaderMap, Value)>,
        unexpected_claim_on_control: usize,
        unexpected_rpc_on_ingress: usize,
        site_origin_hits: usize,
        claim_transient_failures: usize,
        claim_redirect_once: bool,
        claim_error_echoing_secrets_once: bool,
        gateway_503_before_ok: usize,
        body_http_503_once: bool,
        reject_other_validator_once: bool,
        reject_complete_unauthorized_once: bool,
        reject_include_bootstrap: bool,
        return_other_machine_material: bool,
        return_multi_workspace_bootstrap: bool,
    }

    /// Profile with three pairwise-distinct origins matching TS production layout:
    /// - `server_origin` (`VITE_SERVER_URL` = pairing ingress)
    /// - `control_api_url` (`VITE_CONVEX_DEPLOY_URL` = Convex deployment)
    /// - `site_origin` (`VITE_CONVEX_SITE_URL` / recovery site origin)
    fn https_profile_three_way_distinct() -> ServerProfile {
        ServerProfile {
            server_id: ServerId("test-e2ee".to_string()),
            server_origin: "https://server.lody.test".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "test-e2ee".to_string(),
                control_api_url: "https://happy-otter-123.convex.cloud".to_string(),
                auth_issuer_url: "https://auth.lody.test".to_string(),
                site_origin: Some("https://site.lody.test".to_string()),
                auth_methods: Vec::new(),
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities {
                    features: CapabilitySet::new([PlatformCapability::CloudSync]),
                    rpc_secret_v2: true,
                },
            },
            network: BackendNetworkPolicy::default(),
        }
    }

    fn sign_ts_style_command(
        deployment_url: &str,
        ingress_url: &str,
        expires_at: u64,
    ) -> RemoteMachineCommandV2 {
        let seed = [0x42u8; 32];
        let profile = loro_e2ee_core::ProtocolProfile::LODY_V1;
        let keypair = loro_e2ee_core::pq_sig::derive_device_p384_key(&seed, &profile);
        let pk: [u8; 97] = keypair
            .public_key()
            .to_vec()
            .try_into()
            .expect("97-byte SEC1 P-384 pk");
        let mut offer = RemoteMachineOfferV2 {
            account_id: "acct_01TSVECT".to_string(),
            workspace_id: "ws_01TSVECT".to_string(),
            genesis_hash: [0xaa; 32],
            membership_id: [0xbb; 16],
            approver_device_id: [0x7a; 32],
            approver_signing_public_key: pk,
            checkpoint_position: 258,
            checkpoint_hash: [0xdd; 32],
            pairing_session_id: [0xee; 16],
            deployment_url: deployment_url.to_string(),
            ingress_url: ingress_url.to_string(),
            expires_at,
            token: [0x12; 32],
            signature: [0u8; 96],
        };
        let payload = offer.signing_payload_bytes().expect("signing payload");
        offer.signature = loro_e2ee_core::pq_sig::device_sign(
            &seed,
            &profile,
            lody_core::MACHINE_OFFER_V2_DOMAIN,
            &payload,
        )
        .expect("sign offer");
        offer.verify_signature().expect("offer signature valid");
        RemoteMachineCommandV2 {
            offer,
            claim_secret: Some([0xcd; 32]),
        }
    }

    fn load_ts_fixture() -> (Value, RemoteMachineCommandV2, LocalE2eePrepareResponseV2) {
        let raw = include_str!("../../lody-core/tests/fixtures/remote-pairing-v2-ts-vector.json");
        let vec_json: Value = serde_json::from_str(raw).expect("parse fixture");
        let cmd = RemoteMachineCommandV2::decode_payload(
            vec_json["encodedCommandWithSecret"]
                .as_str()
                .expect("encodedCommandWithSecret"),
        )
        .expect("decode ts cmd");
        let material: LocalE2eePrepareResponseV2 =
            serde_json::from_value(vec_json["material"].clone()).expect("material");
        (vec_json, cmd, material)
    }

    async fn mock_convex_handler(
        State(st): State<Arc<parking_lot::Mutex<MockRelayState>>>,
        headers: HeaderMap,
        Json(body): Json<Value>,
    ) -> (StatusCode, Json<Value>) {
        let path = body["path"].as_str().unwrap_or("").to_string();
        let args = body["args"].clone();
        let mut guard = st.lock();
        guard.calls.push((path.clone(), headers, args.clone()));

        if guard.gateway_503_before_ok > 0 {
            guard.gateway_503_before_ok -= 1;
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "temporary gateway overload: upstream HTTP 401" })),
            );
        }

        if guard.body_http_503_once {
            guard.body_http_503_once = false;
            return (
                StatusCode::OK,
                Json(json!({
                    "status": "error",
                    "errorMessage": "downstream service returned HTTP 503"
                })),
            );
        }

        let psid = args
            .get("pairingSessionId")
            .and_then(Value::as_str)
            .unwrap_or("eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee")
            .to_string();

        match path.as_str() {
            "e2eeMachinePairing:begin" => (
                StatusCode::OK,
                Json(json!({
                    "status": "success",
                    "value": {
                        "pairingSessionId": args["offer"]["pairingSessionId"],
                        "status": "pending",
                        "expiresAt": args["offer"]["expiresAt"],
                        "material": null,
                        "location": null
                    }
                })),
            ),
            "e2eeMachinePairing:inspect" | "e2eeMachinePairing:authorizeExisting" => (
                StatusCode::OK,
                Json(json!({
                    "status": "success",
                    "value": {
                        "pairingSessionId": psid,
                        "status": "admitted",
                        "expiresAt": 1900000000000u64,
                        "material": null,
                        "location": { "country": "SG", "city": null }
                    }
                })),
            ),
            "e2eeMachinePairing:cancel" => (
                StatusCode::OK,
                Json(json!({
                    "status": "success",
                    "value": {
                        "pairingSessionId": psid,
                        "status": "cancelled",
                        "expiresAt": 1900000000000u64,
                        "material": null,
                        "noAdmissionReserved": true,
                        "location": null
                    }
                })),
            ),
            "e2eeMachinePairing:complete" => {
                if guard.reject_other_validator_once {
                    guard.reject_other_validator_once = false;
                    return (
                        StatusCode::OK,
                        Json(json!({
                            "status": "error",
                            "errorMessage": "ArgumentValidationError: Object contains extra field `otherUnexpectedField` that is not in the validator (unlike includeBootstrap)."
                        })),
                    );
                }
                if guard.reject_complete_unauthorized_once {
                    guard.reject_complete_unauthorized_once = false;
                    return (
                        StatusCode::UNAUTHORIZED,
                        Json(json!({
                            "status": "error",
                            "errorData": { "code": "e2ee_device_revoked" },
                            "errorMessage": "e2ee_device_revoked"
                        })),
                    );
                }
                if guard.reject_include_bootstrap && args.get("includeBootstrap").is_some() {
                    return (
                        StatusCode::OK,
                        Json(json!({
                            "status": "error",
                            "errorMessage": "ArgumentValidationError: Object contains extra field `includeBootstrap` that is not in the validator."
                        })),
                    );
                }
                let has_boot = args.get("includeBootstrap").and_then(Value::as_bool) == Some(true);
                let mut value = json!({
                    "pairingSessionId": psid,
                    "status": "ready",
                    "expiresAt": 1900000000000u64,
                    "material": null,
                    "location": null
                });
                if has_boot {
                    value["bootstrap"] = json!({
                        "status": "authorized",
                        "userId": "acct_01TSVECT",
                        "workspaces": [{
                            "id": "ws_01TSVECT",
                            "name": "TS Vector WS",
                            "slug": null,
                            "role": "member",
                            "contentMode": "e2ee",
                            "genesisHash": "aa".repeat(32)
                        }]
                    });
                }
                (
                    StatusCode::OK,
                    Json(json!({ "status": "success", "value": value })),
                )
            }
            "e2eeMachinePairing:bootstrap" => {
                let mut workspaces = vec![json!({
                    "id": "ws_01TSVECT",
                    "name": "TS Vector WS",
                    "slug": null,
                    "role": "member",
                    "contentMode": "e2ee",
                    "genesisHash": "aa".repeat(32)
                })];
                if guard.return_multi_workspace_bootstrap {
                    workspaces.push(json!({
                        "id": "ws_extra",
                        "name": "Extra WS",
                        "slug": "extra",
                        "role": "member",
                        "contentMode": "e2ee",
                        "genesisHash": "bb".repeat(32)
                    }));
                }
                (
                    StatusCode::OK,
                    Json(json!({
                        "status": "success",
                        "value": {
                            "status": "authorized",
                            "userId": "acct_01TSVECT",
                            "workspaces": workspaces
                        }
                    })),
                )
            }
            _ => (
                StatusCode::BAD_REQUEST,
                Json(json!({ "status": "error", "errorMessage": "unknown" })),
            ),
        }
    }

    async fn mock_unexpected_claim_on_control(
        State(st): State<Arc<parking_lot::Mutex<MockRelayState>>>,
    ) -> (StatusCode, Json<Value>) {
        st.lock().unexpected_claim_on_control += 1;
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "claim routed to control_api_url instead of server_origin" })),
        )
    }

    async fn mock_unexpected_rpc_on_ingress(
        State(st): State<Arc<parking_lot::Mutex<MockRelayState>>>,
    ) -> (StatusCode, Json<Value>) {
        st.lock().unexpected_rpc_on_ingress += 1;
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "convex rpc routed to ingress instead of control_api_url" })),
        )
    }

    async fn mock_site_origin_trap(
        State(st): State<Arc<parking_lot::Mutex<MockRelayState>>>,
    ) -> (StatusCode, Json<Value>) {
        st.lock().site_origin_hits += 1;
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "machine pairing must never dial site_origin" })),
        )
    }

    async fn mock_claim_handler(
        State(st): State<Arc<parking_lot::Mutex<MockRelayState>>>,
        headers: HeaderMap,
        Json(body): Json<Value>,
    ) -> (StatusCode, HeaderMap, Json<Value>) {
        let mut guard = st.lock();
        guard.claim_calls.push((headers, body.clone()));
        let resp_headers = HeaderMap::new();
        if guard.claim_redirect_once {
            guard.claim_redirect_once = false;
            let mut h = HeaderMap::new();
            h.insert(
                axum::http::header::LOCATION,
                axum::http::HeaderValue::from_static("https://evil.example/steal"),
            );
            return (StatusCode::FOUND, h, Json(json!({ "redirect": true })));
        }
        if guard.claim_error_echoing_secrets_once {
            guard.claim_error_echoing_secrets_once = false;
            return (
                StatusCode::BAD_REQUEST,
                resp_headers,
                Json(json!({
                    "error": "rejected",
                    "echoed": {
                        "token": body["token"],
                        "claimMac": body.get("claimMac").cloned().unwrap_or(Value::Null),
                        "possessionEvidenceHex": body["material"]["possessionEvidenceHex"],
                        "bindingSignature": body["material"]["bindingSignature"],
                    }
                })),
            );
        }
        if guard.claim_transient_failures > 0 {
            guard.claim_transient_failures -= 1;
            return (
                StatusCode::TOO_MANY_REQUESTS,
                resp_headers,
                Json(json!({ "error": "slow down" })),
            );
        }
        let mut mat = body["material"].clone();
        if guard.return_other_machine_material {
            mat["machineId"] = json!("other-machine-hijack");
        }
        (
            StatusCode::OK,
            resp_headers,
            Json(json!({
                "pairingSessionId": body["pairingSessionId"],
                "status": "claimed",
                "expiresAt": 1900000000000u64,
                "material": mat,
                "location": { "country": "SG", "city": null },
                "claimMac": body.get("claimMac").cloned().unwrap_or(Value::Null)
            })),
        )
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn begin_claim_with_retry_complete_bootstrap_and_origin_pinning() {
        let (ts_vec, _ts_vec_cmd, material) = load_ts_fixture();
        let cmd = sign_ts_style_command(
            "https://happy-otter-123.convex.cloud",
            "https://server.lody.test",
            1_900_000_000_000,
        );
        let state = Arc::new(parking_lot::Mutex::new(MockRelayState::default()));

        let control_app = Router::new()
            .route("/api/query", post(mock_convex_handler))
            .route("/api/mutation", post(mock_convex_handler))
            .route(
                "/api/e2ee/machine-pairing/claim",
                post(mock_unexpected_claim_on_control),
            )
            .with_state(Arc::clone(&state));
        let control_listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind control");
        let control_origin = format!("http://{}", control_listener.local_addr().expect("addr"));
        let control_server = tokio::spawn(async move {
            drop(axum::serve(control_listener, control_app).await);
        });

        let ingress_app = Router::new()
            .route("/api/e2ee/machine-pairing/claim", post(mock_claim_handler))
            .route("/api/query", post(mock_unexpected_rpc_on_ingress))
            .route("/api/mutation", post(mock_unexpected_rpc_on_ingress))
            .with_state(Arc::clone(&state));
        let ingress_listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind ingress");
        let ingress_origin = format!("http://{}", ingress_listener.local_addr().expect("addr"));
        let ingress_server = tokio::spawn(async move {
            drop(axum::serve(ingress_listener, ingress_app).await);
        });

        let site_app = Router::new()
            .route(
                "/api/e2ee/machine-pairing/claim",
                post(mock_site_origin_trap),
            )
            .route("/api/query", post(mock_site_origin_trap))
            .route("/api/mutation", post(mock_site_origin_trap))
            .with_state(Arc::clone(&state));
        let site_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind site");
        let _site_origin = format!("http://{}", site_listener.local_addr().expect("addr"));
        let site_server = tokio::spawn(async move {
            drop(axum::serve(site_listener, site_app).await);
        });

        let clock = Arc::new(VirtualClock::new(1_899_999_000_000));
        let backend = ConvexE2eeBackend::from_profile(
            https_profile_three_way_distinct(),
            "ws_01TSVECT",
            Some("secret-bearer-tok".to_string()),
            Some("de".repeat(32)),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        )
        .expect("backend");
        backend.set_loopback_transport_urls(&control_origin, &ingress_origin);

        // 0. Three-way distinct origins: site_origin=None + control=.convex.cloud + server_origin must
        // accept TS offer (`deploymentUrl=.convex.cloud`, `ingressUrl=server_origin`), and reject
        // `.convex.site`, `site_origin`, or `server_origin` used as deployment.
        let mut no_site_profile = https_profile_three_way_distinct();
        no_site_profile.discovery.site_origin = None;
        verify_offer_matches_profile(&no_site_profile, &cmd.offer)
            .expect("TS offer passes when site_origin is None");

        for (bad_deploy, bad_ingress, desc) in [
            (
                "https://happy-otter-123.convex.cloud",
                "https://happy-otter-123.convex.site",
                "ingress equal to convex.site must be rejected",
            ),
            (
                "https://happy-otter-123.convex.cloud",
                "https://site.lody.test",
                "ingress equal to site_origin must be rejected",
            ),
            (
                "https://server.lody.test",
                "https://server.lody.test",
                "deployment equal to server_origin must be rejected",
            ),
            (
                "https://site.lody.test",
                "https://server.lody.test",
                "deployment equal to site_origin must be rejected",
            ),
        ] {
            let bad_cmd = sign_ts_style_command(bad_deploy, bad_ingress, 1_900_000_000_000);
            assert!(
                matches!(
                    backend.machine_pairing_begin(&bad_cmd.offer).await,
                    Err(MachinePairingError::Fatal {
                        code: "e2ee_untrusted_service_origin",
                        ..
                    })
                ),
                "begin: {desc}"
            );
            assert!(
                matches!(
                    backend
                        .machine_pairing_claim_once(&bad_cmd, &material)
                        .await,
                    Err(MachinePairingError::Fatal {
                        code: "e2ee_untrusted_service_origin",
                        ..
                    })
                ),
                "claim: {desc}"
            );
        }
        assert_eq!(state.lock().calls.len(), 0);
        assert_eq!(state.lock().claim_calls.len(), 0);

        // 1. begin strips claimSecret and hits ONLY control_api_url.
        let begin_status = backend
            .machine_pairing_begin(&cmd.offer)
            .await
            .expect("begin");
        assert_eq!(begin_status.status, RemoteMachinePairingState::Pending);

        // 2. Transient 429 on claim retries deterministically using VirtualClock and hits ONLY server_origin.
        state.lock().claim_transient_failures = 2;
        let clock_ref = Arc::clone(&clock);
        let claim_status = backend
            .machine_pairing_claim_with_sleeper(&cmd, &material, move |d| {
                let ms = u64::try_from(d.as_millis()).unwrap_or(u64::MAX);
                clock_ref.advance_ms(ms);
                std::future::ready(())
            })
            .await
            .expect("claim after 2 retries");
        assert_eq!(claim_status.status, RemoteMachinePairingState::Claimed);
        assert_eq!(claim_status.material.as_ref(), Some(&material));
        let expected_mac = remote_machine_claim_mac_v1(
            &cmd.claim_secret.expect("secret"),
            &cmd.offer.pairing_session_id,
            &cmd.offer.genesis_hash,
            &material,
        )
        .expect("mac");
        assert_eq!(claim_status.claim_mac, Some(expected_mac));
        let claim_status_debug = format!("{claim_status:?}");
        assert!(!claim_status_debug.contains(&hex::encode(expected_mac)));
        assert!(!claim_status_debug.contains(&hex::encode(material.binding_signature)));
        assert!(!claim_status_debug.contains(&hex::encode(&material.possession_evidence)));
        let claim_calls = state.lock().claim_calls.clone();
        assert_eq!(claim_calls.len(), 3);
        let expected_mac_hex = hex::encode(expected_mac);
        assert_eq!(
            expected_mac_hex,
            ts_vec["claimMac"].as_str().expect("ts mac")
        );
        for (hdrs, body) in &claim_calls {
            assert!(
                hdrs.get(axum::http::header::AUTHORIZATION).is_none(),
                "claim must never attach account bearer token"
            );
            assert_eq!(
                body["claimMac"].as_str(),
                Some(expected_mac_hex.as_str()),
                "claimMac must match TS computation"
            );
        }

        // 2b. HTTP error body echoing pairing secrets must be redacted in returned errors.
        state.lock().claim_error_echoing_secrets_once = true;
        let echoed_err = backend
            .machine_pairing_claim_once(&cmd, &material)
            .await
            .expect_err("400 error echoing secrets must fail");
        let echoed_err_text = format!("{echoed_err} | {echoed_err:?}");
        assert!(echoed_err_text.contains("[redacted]"));
        assert!(!echoed_err_text.contains(&hex::encode(cmd.offer.token)));
        assert!(!echoed_err_text.contains(&expected_mac_hex));
        assert!(!echoed_err_text.contains(&hex::encode(material.binding_signature)));
        assert!(!echoed_err_text.contains(&hex::encode(&material.possession_evidence)));

        // Verify approver did not leak claimSecret and routing separation held.
        let calls = state.lock().calls.clone();
        assert!(calls[0].2["offer"].get("claimSecret").is_none());
        let secret = cmd.claim_secret.expect("secret");

        // 3. Reject 3xx redirect rather than following.
        state.lock().claim_redirect_once = true;
        let redir_err = backend
            .machine_pairing_claim_once(&cmd, &material)
            .await
            .expect_err("302 redirect must be rejected");
        assert!(matches!(
            redir_err,
            MachinePairingError::Fatal {
                code: "e2ee_untrusted_service_origin",
                ..
            }
        ));

        // 4. Another machine's material must be rejected as claimed_by_another_machine.
        state.lock().return_other_machine_material = true;
        let hijack_err = backend
            .machine_pairing_claim_once(&cmd, &material)
            .await
            .expect_err("other machine material must fail");
        assert!(matches!(
            hijack_err,
            MachinePairingError::Fatal {
                code: "e2ee_pairing_claimed_by_another_machine",
                ..
            }
        ));
        state.lock().return_other_machine_material = false;

        // 5. Gateway 503 transient retry on complete + precise inline bootstrap fallback.
        state.lock().gateway_503_before_ok = 1;
        let complete_inline = backend
            .machine_pairing_complete_with_sleeper(cmd.offer.pairing_session_id, |_| {
                std::future::ready(())
            })
            .await
            .expect("complete inline");
        assert!(complete_inline.bootstrap.is_some());
        assert!(
            backend
                .inline_machine_complete_flag()
                .load(Ordering::Acquire)
        );

        // 5a-neg. Other validator field (even if mentioning includeBootstrap), 401 permission denial,
        //         outer 503 containing body "upstream HTTP 401", and outer 200 body containing "HTTP 503"
        //         must classify by outer status / structured field without misrouting or fallback.
        assert_eq!(
            outer_http_status_code(
                "e2eeMachinePairing:complete HTTP 503 Service Unavailable (retry_after_ms=None): upstream HTTP 401"
            ),
            Some(503)
        );
        assert_eq!(
            outer_http_status_code(
                "e2eeMachinePairing:complete: downstream service returned HTTP 503"
            ),
            None
        );
        assert!(!rejects_include_bootstrap_field(
            "ArgumentValidationError: Object contains extra field `otherUnexpectedField` (mentioning includeBootstrap)."
        ));
        assert!(!rejects_include_bootstrap_field(
            "e2eeMachinePairing:complete HTTP 503 Service Unavailable (retry_after_ms=None): ArgumentValidationError: extra field `includeBootstrap`"
        ));
        assert!(!rejects_include_bootstrap_field(
            "e2eeMachinePairing:complete HTTP 401 Unauthorized: ArgumentValidationError: extra field `includeBootstrap`"
        ));
        assert!(!rejects_include_bootstrap_field(
            "e2ee_pairing_expired: ArgumentValidationError: extra field `includeBootstrap`"
        ));
        assert!(rejects_include_bootstrap_field(
            "e2eeMachinePairing:complete: ArgumentValidationError: Object contains extra field `includeBootstrap` that is not in the validator."
        ));
        assert!(rejects_include_bootstrap_field(
            "e2eeMachinePairing:complete: ArgumentValidationError: Object contains extra field `includeBootstrap` (upstream HTTP 401 / HTTP 503)."
        ));
        assert!(matches!(
            MachinePairingError::from(loro_e2ee::BackendError::Network(
                "e2eeMachinePairing:complete HTTP 503 Service Unavailable (retry_after_ms=None): ArgumentValidationError: extra field `includeBootstrap`"
                    .to_string(),
            )),
            MachinePairingError::Retryable {
                code: "e2ee_pairing_unavailable_retry_same_command",
                ..
            }
        ));
        assert!(matches!(
            MachinePairingError::from(loro_e2ee::BackendError::Network(
                "e2eeMachinePairing:complete HTTP 503 Service Unavailable (retry_after_ms=None): upstream HTTP 401"
                    .to_string(),
            )),
            MachinePairingError::Retryable {
                code: "e2ee_pairing_unavailable_retry_same_command",
                ..
            }
        ));
        assert!(matches!(
            MachinePairingError::from(loro_e2ee::BackendError::Network(
                "e2eeMachinePairing:complete HTTP 401 Unauthorized: ArgumentValidationError: extra field `includeBootstrap`"
                    .to_string(),
            )),
            MachinePairingError::Fatal {
                code: "e2ee_unauthorized",
                kind: MachinePairingFatalKind::Unauthorized,
                ..
            }
        ));

        let before_other_val = state.lock().calls.len();
        state.lock().reject_other_validator_once = true;
        let other_val_err = backend
            .machine_pairing_complete_with_sleeper(cmd.offer.pairing_session_id, |_| {
                std::future::ready(())
            })
            .await
            .expect_err("other ArgumentValidationError must not fall back");
        assert!(matches!(
            other_val_err,
            MachinePairingError::Fatal {
                code: "e2ee_pairing_invalid_command",
                kind: MachinePairingFatalKind::Protocol,
                ..
            }
        ));
        assert_eq!(PortError::from(other_val_err).code, ErrorCode::InvalidInput);
        assert!(
            backend
                .inline_machine_complete_flag()
                .load(Ordering::Acquire)
        );
        {
            let g = state.lock();
            assert_eq!(g.calls.len(), before_other_val + 1);
            assert_eq!(
                g.calls[before_other_val].2.get("includeBootstrap"),
                Some(&Value::Bool(true))
            );
        }

        let before_unauth = state.lock().calls.len();
        state.lock().reject_complete_unauthorized_once = true;
        let unauth_err = backend
            .machine_pairing_complete_with_sleeper(cmd.offer.pairing_session_id, |_| {
                std::future::ready(())
            })
            .await
            .expect_err("unauthorized complete must not fall back");
        assert!(matches!(
            unauth_err,
            MachinePairingError::Fatal {
                code: "e2ee_device_revoked",
                kind: MachinePairingFatalKind::Unauthorized,
                ..
            }
        ));
        assert_eq!(PortError::from(unauth_err).code, ErrorCode::Unauthorized);
        assert!(
            backend
                .inline_machine_complete_flag()
                .load(Ordering::Acquire)
        );
        {
            let g = state.lock();
            assert_eq!(g.calls.len(), before_unauth + 1);
            assert_eq!(
                g.calls[before_unauth].2.get("includeBootstrap"),
                Some(&Value::Bool(true))
            );
        }

        let before_503 = state.lock().calls.len();
        state.lock().gateway_503_before_ok = 10;
        let err_503 = backend
            .machine_pairing_complete_with_sleeper(cmd.offer.pairing_session_id, |_| {
                std::future::ready(())
            })
            .await
            .expect_err("persistent 503 must fail as Retryable without fallback");
        assert!(matches!(
            err_503,
            MachinePairingError::Retryable {
                code: "e2ee_pairing_unavailable_retry_same_command",
                ..
            }
        ));
        assert_eq!(
            PortError::from(err_503).code,
            ErrorCode::UpstreamUnavailable
        );
        assert!(
            backend
                .inline_machine_complete_flag()
                .load(Ordering::Acquire)
        );
        {
            let mut g = state.lock();
            g.gateway_503_before_ok = 0;
            let calls_503 = &g.calls[before_503..];
            assert_eq!(calls_503.len(), 3);
            assert!(
                calls_503
                    .iter()
                    .all(|c| c.2.get("includeBootstrap").is_some())
            );
        }

        // Body containing "HTTP 503" under outer HTTP 200 must NOT trigger gateway retry loop.
        let before_body_503 = state.lock().calls.len();
        state.lock().body_http_503_once = true;
        let body_503_err = backend
            .machine_pairing_complete_with_sleeper(cmd.offer.pairing_session_id, |_| {
                std::future::ready(())
            })
            .await
            .expect_err("outer 200 envelope with HTTP 503 body fails without gateway retries");
        assert!(matches!(
            body_503_err,
            MachinePairingError::Retryable {
                code: "e2ee_pairing_unavailable_retry_same_command",
                ..
            }
        ));
        assert!(
            backend
                .inline_machine_complete_flag()
                .load(Ordering::Acquire)
        );
        assert_eq!(state.lock().calls.len(), before_body_503 + 1);

        let before_fallback = state.lock().calls.len();
        state.lock().reject_include_bootstrap = true;
        let complete_legacy = backend
            .machine_pairing_complete_with_sleeper(cmd.offer.pairing_session_id, |_| {
                std::future::ready(())
            })
            .await
            .expect("complete legacy fallback");
        assert!(complete_legacy.bootstrap.is_none());
        assert!(
            !backend
                .inline_machine_complete_flag()
                .load(Ordering::Acquire)
        );
        {
            let g = state.lock();
            let fallback_calls = &g.calls[before_fallback..];
            assert_eq!(fallback_calls.len(), 2);
            assert_eq!(
                fallback_calls[0].2.get("includeBootstrap"),
                Some(&Value::Bool(true))
            );
            assert!(fallback_calls[1].2.get("includeBootstrap").is_none());
        }

        // Second call remembers legacy fallback and sends only 1 RPC without includeBootstrap.
        let before = state.lock().calls.len();
        let cached_legacy = backend
            .machine_pairing_complete_with_sleeper(cmd.offer.pairing_session_id, |_| {
                std::future::ready(())
            })
            .await
            .expect("cached legacy complete");
        assert!(cached_legacy.bootstrap.is_none());
        {
            let g = state.lock();
            let new_calls = &g.calls[before..];
            assert_eq!(new_calls.len(), 1);
            assert!(new_calls[0].2.get("includeBootstrap").is_none());
        }

        // 5b. Approver inspect/authorizeExisting/cancel + machine bootstrap via RemoteMachinePairingPort.
        let port: &dyn RemoteMachinePairingPort = &backend;
        let ws = WorkspaceId("ws_01TSVECT".to_string());
        let inspected = port
            .inspect(&ws, cmd.offer.pairing_session_id)
            .await
            .expect("inspect");
        assert_eq!(inspected.status, RemoteMachinePairingState::Admitted);
        let existing = port
            .authorize_existing(&ws, cmd.offer.pairing_session_id)
            .await
            .expect("authorize_existing");
        assert_eq!(existing.status, RemoteMachinePairingState::Admitted);
        let cancelled = port
            .cancel(&ws, cmd.offer.pairing_session_id)
            .await
            .expect("cancel");
        assert_eq!(cancelled.status, RemoteMachinePairingState::Cancelled);
        assert_eq!(cancelled.no_admission_reserved, Some(true));
        check_terminal_pairing_status(&cancelled)
            .expect_err("cancelled terminal status must classify as fatal");

        let boot = port
            .bootstrap(&ws, &MachineId("machine/ts-é".to_string()))
            .await
            .expect("bootstrap");
        boot.verify_workspace_scope(
            Some("acct_01TSVECT"),
            "ws_01TSVECT",
            Some(cmd.offer.genesis_hash),
        )
        .expect("bootstrap workspace scope");

        let verified_ws = port
            .bootstrap_verified(
                &ws,
                "acct_01TSVECT",
                cmd.offer.genesis_hash,
                &MachineId("machine/ts-é".to_string()),
            )
            .await
            .expect("bootstrap_verified");
        assert_eq!(verified_ws.id, "ws_01TSVECT");

        state.lock().return_multi_workspace_bootstrap = true;
        assert!(
            matches!(
                backend.machine_pairing_bootstrap("machine/ts-é").await,
                Err(MachinePairingError::Fatal {
                    code: "e2ee_binding_conflict",
                    ..
                })
            ),
            "multi-workspace authorized bootstrap must fail closed"
        );
        state.lock().return_multi_workspace_bootstrap = false;

        // 6. Untagged/untrusted offer URLs are refused with 0 additional HTTP calls.
        let mut wrong_profile = https_profile_three_way_distinct();
        wrong_profile.discovery.control_api_url = "https://other.lody.test".to_string();
        assert!(verify_offer_matches_profile(&wrong_profile, &cmd.offer).is_err());

        // 7. Claim budget exhaustion preserves both 8-attempt and 60s upper bounds:
        //    on the deterministic VirtualClock backoff schedule (1.5s, 3s, 6s, 12s, 15s, 15s, 7.5s),
        //    requests fire at 0, 1.5, 4.5, 10.5, 22.5, 37.5, 52.5s (7 attempts) and the 7th sleep
        //    hits the 60s deadline before an 8th attempt can start.
        let before_budget_calls = state.lock().claim_calls.len();
        let before_budget_ms = clock.now_monotonic_ms().as_u64();
        let budget_delays_ms = Arc::new(parking_lot::Mutex::new(Vec::<u64>::new()));
        state.lock().claim_transient_failures = 100;
        let clock_exhaust = Arc::clone(&clock);
        let delays_ref = Arc::clone(&budget_delays_ms);
        let budget_err = backend
            .machine_pairing_claim_with_sleeper(&cmd, &material, move |d| {
                let ms = u64::try_from(d.as_millis()).unwrap_or(u64::MAX);
                delays_ref.lock().push(ms);
                clock_exhaust.advance_ms(ms);
                std::future::ready(())
            })
            .await
            .expect_err("budget exhaustion must stop retry loop");
        assert_eq!(state.lock().claim_calls.len() - before_budget_calls, 7);
        assert_eq!(
            clock.now_monotonic_ms().as_u64() - before_budget_ms,
            CLAIM_RETRY_BUDGET_MS
        );
        assert_eq!(
            budget_delays_ms.lock().as_slice(),
            &[1_500, 3_000, 6_000, 12_000, 15_000, 15_000, 7_500]
        );
        let err_str = format!("{budget_err}");
        assert!(!err_str.contains(&hex::encode(cmd.offer.token)));
        assert!(!err_str.contains(&hex::encode(secret)));
        assert!(matches!(
            budget_err,
            MachinePairingError::Retryable {
                code: "e2ee_pairing_unavailable_retry_same_command",
                ..
            }
        ));
        assert_eq!(
            PortError::from(budget_err).code,
            ErrorCode::UpstreamUnavailable
        );

        {
            let g = state.lock();
            assert_eq!(g.unexpected_claim_on_control, 0);
            assert_eq!(g.unexpected_rpc_on_ingress, 0);
            assert_eq!(g.site_origin_hits, 0);
        }

        control_server.abort();
        ingress_server.abort();
        site_server.abort();
    }
}
