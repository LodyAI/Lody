//! Encrypted-workspace interactive ACP probe & authentication (`machine/acp-interaction`, v2).
//!
//! Mirrors `apps/cli/src/lib/e2ee/acp-interaction-owner.ts` in minimal form using
//! `rpc-secret` v2 (`e2eeAcpInteractionInputContext` / `e2eeAcpInteractionResponseContext`).

use lody_app::{
    AcpAuthMethodSummary, AcpAuthenticateAction, AcpAuthenticateOutcome, AcpAuthenticateRequest,
    AcpAuthenticationProgress, AcpBinaryProgress, AcpCapabilityRefreshOutcome,
    AcpCapabilityRefreshRequest, ApplicationService, PortError, PortErrorKind, PortResult,
    VerifiedPrincipal, WorkspaceId,
};
use lody_core::e2ee::rpc_secret::{
    RpcSecretEnvelopeV2, RpcSecretPublicKeyV2, RpcSecretRecipientV2,
    e2ee_acp_interaction_input_context, e2ee_acp_interaction_response_context,
    encrypt_rpc_secret_v2_with_max_chars,
};
use lody_ports::{ClockPort, MachineId};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::Arc;
const MAX_SESSIONS: usize = 32;
const MAX_PROGRESS_ITEMS: usize = 32;
const MAX_PROGRESS_BYTES: usize = 256 * 1024;
const MAX_CONTENT_BYTES: usize = 64 * 1024;
const MAX_MERGED_OUTPUT_CHARS: usize = 8192;
const MAX_SEALED_RESPONSE_CHARS: usize = 128 * 1024;
const SESSION_LIFETIME_MS: u64 = 300_000;

fn now_monotonic_ms() -> u64 {
    crate::SystemClock::new().now_monotonic_ms().0
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SessionState {
    Running,
    Completed,
    Cancelled,
    Expired,
}

impl SessionState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Cancelled => "cancelled",
            Self::Expired => "expired",
        }
    }
}

struct ProgressItem {
    cursor: u64,
    value: Value,
    bytes: usize,
    pinned: bool,
}

fn tail_chars(text: &str, max_chars: usize) -> String {
    let total = text.chars().count();
    if total <= max_chars {
        text.to_string()
    } else {
        text.chars().skip(total - max_chars).collect()
    }
}

fn try_merge_progress(prior: &Value, current: &Value) -> Option<Value> {
    let (Some(p), Some(c)) = (prior.as_object(), current.as_object()) else {
        return None;
    };
    let same_runtime_download = c.get("status").and_then(Value::as_str) == Some("runtime-download")
        && p.get("status") == c.get("status")
        && p.get("runtimeName") == c.get("runtimeName")
        && p.get("runtimePhase") == c.get("runtimePhase");
    let same_binary_progress = c.get("type").and_then(Value::as_str)
        == Some("machine/acp-binary-progress")
        && p.get("type") == c.get("type")
        && p.get("status") == c.get("status")
        && p.get("agentType") == c.get("agentType");
    if same_runtime_download || same_binary_progress {
        return Some(current.clone());
    }
    if c.get("status").and_then(Value::as_str) == Some("output")
        && p.get("status").and_then(Value::as_str) == Some("output")
        && p.get("stream") == c.get("stream")
        && let (Some(p_out), Some(c_out)) = (
            p.get("output").and_then(Value::as_str),
            c.get("output").and_then(Value::as_str),
        )
    {
        let mut combined = String::with_capacity(p_out.len() + c_out.len());
        combined.push_str(p_out);
        combined.push_str(c_out);
        let mut merged = c.clone();
        merged.insert(
            "output".to_string(),
            Value::String(tail_chars(&combined, MAX_MERGED_OUTPUT_CHARS)),
        );
        return Some(Value::Object(merged));
    }
    None
}

struct InteractionSession {
    requester_device: String,
    kind: String,
    config_id: String,
    force: bool,
    method_id: Option<String>,
    response_key: RpcSecretPublicKeyV2,
    deadline_ms: u64,
    state: SessionState,
    activated: bool,
    recipient: Option<RpcSecretRecipientV2>,
    progress: VecDeque<ProgressItem>,
    progress_bytes: usize,
    next_cursor: u64,
    delivered_cursor: u64,
    acknowledged_cursor: u64,
    result: Option<Value>,
    consumed_inputs: BTreeSet<[u8; 32]>,
    submitted_interactions: BTreeSet<String>,
}

impl InteractionSession {
    fn stop(&mut self, next: SessionState) {
        self.state = next;
        self.progress.clear();
        self.progress_bytes = 0;
        self.result = None;
        if let Some(mut r) = self.recipient.take() {
            r.dispose();
        }
    }

    fn ensure_live(&mut self) {
        if self.state == SessionState::Running && now_monotonic_ms() >= self.deadline_ms {
            self.stop(SessionState::Expired);
        }
    }
}

#[derive(Default)]
pub(crate) struct E2eeAcpInteractionStore {
    sessions: Mutex<BTreeMap<String, Arc<Mutex<InteractionSession>>>>,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "lowercase")]
enum InteractionParams {
    Start {
        kind: String,
        #[serde(rename = "configId")]
        config_id: String,
        #[serde(default)]
        force: Option<bool>,
        #[serde(rename = "methodId", default)]
        method_id: Option<String>,
        #[serde(rename = "responseKey")]
        response_key: RpcSecretPublicKeyV2,
    },
    Activate {
        #[serde(rename = "interactionRequestId")]
        interaction_request_id: String,
    },
    Poll {
        #[serde(rename = "interactionRequestId")]
        interaction_request_id: String,
        #[serde(rename = "progressAck", default)]
        progress_ack: Option<u64>,
    },
    Submit {
        #[serde(rename = "interactionRequestId")]
        interaction_request_id: String,
        #[serde(rename = "interactionId")]
        interaction_id: String,
        #[serde(rename = "inputEnvelope")]
        input_envelope: RpcSecretEnvelopeV2,
    },
    Cancel {
        #[serde(rename = "interactionRequestId")]
        interaction_request_id: String,
    },
}

fn invalid(msg: &str) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, msg)
}

fn normalize_interaction_id(raw: &str) -> PortResult<String> {
    let trimmed = raw.trim();
    if trimmed.len() == 32
        && trimmed
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Ok(trimmed.to_string());
    }
    let hex_only: String = trimmed
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if hex_only.len() == 32 {
        return Ok(hex_only);
    }
    Err(invalid("e2ee_acp_invalid_context"))
}

fn normalize_requester_device(raw: &str) -> PortResult<String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(trimmed)
    } else {
        Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_acp_invalid_context",
        ))
    }
}

impl E2eeAcpInteractionStore {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn handle(
        &self,
        service: &Arc<dyn ApplicationService>,
        principal: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
        envelope_request_id: &str,
        requester_device_hex: &str,
        raw_params: &Value,
    ) -> PortResult<Value> {
        let requester_device = normalize_requester_device(requester_device_hex)?;
        let params: InteractionParams = serde_json::from_value(raw_params.clone())
            .map_err(|_| invalid("e2ee_acp_invalid_params"))?;

        match params {
            InteractionParams::Start {
                kind,
                config_id,
                force,
                method_id,
                response_key,
            } => {
                if !matches!(kind.as_str(), "probe" | "authenticate") || config_id.trim().is_empty()
                {
                    return Err(invalid("e2ee_acp_invalid_params"));
                }
                let _valid_pk = response_key.validate()?;
                let id = normalize_interaction_id(envelope_request_id)?;
                let recipient = RpcSecretRecipientV2::generate()?;
                let input_pk = recipient.public_key().clone();

                let mut map = self.sessions.lock();
                map.retain(|_, s| {
                    let mut g = s.lock();
                    g.ensure_live();
                    g.state == SessionState::Running
                });
                if map.contains_key(&id) {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "e2ee_acp_duplicate_start",
                    ));
                }
                if map.len() >= MAX_SESSIONS {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "e2ee_acp_capacity",
                    ));
                }
                map.insert(
                    id.clone(),
                    Arc::new(Mutex::new(InteractionSession {
                        requester_device,
                        kind,
                        config_id: config_id.trim().to_string(),
                        force: force.unwrap_or(false),
                        method_id,
                        response_key,
                        deadline_ms: now_monotonic_ms().saturating_add(SESSION_LIFETIME_MS),
                        state: SessionState::Running,
                        activated: false,
                        recipient: Some(recipient),
                        progress: VecDeque::new(),
                        progress_bytes: 0,
                        next_cursor: 1,
                        delivered_cursor: 0,
                        acknowledged_cursor: 0,
                        result: None,
                        consumed_inputs: BTreeSet::new(),
                        submitted_interactions: BTreeSet::new(),
                    })),
                );
                Ok(json!({
                    "type": "machine/acp-interaction",
                    "interactionRequestId": id,
                    "state": "running",
                    "inputPublicKey": input_pk,
                }))
            }
            InteractionParams::Activate {
                interaction_request_id,
            } => {
                let id = normalize_interaction_id(&interaction_request_id)?;
                let session = self.lookup(&id, &requester_device)?;
                let (kind, config_id, force, method_id) = {
                    let mut g = session.lock();
                    g.ensure_live();
                    if g.state != SessionState::Running || g.activated {
                        return Err(PortError::new(
                            PortErrorKind::Conflict,
                            "e2ee_acp_activation_unavailable",
                        ));
                    }
                    g.activated = true;
                    (
                        g.kind.clone(),
                        g.config_id.clone(),
                        g.force,
                        g.method_id.clone(),
                    )
                };

                let svc = Arc::clone(service);
                let caller = principal.clone();
                let ws = workspace_id.clone();
                let mid = machine_id.0.clone();
                let req_id = id.clone();
                let session_bg = Arc::clone(&session);
                std::thread::spawn(move || {
                    let on_progress_val = |val: Value| {
                        let overflow_cancel = {
                            let mut g = session_bg.lock();
                            g.ensure_live();
                            if g.state != SessionState::Running {
                                return;
                            }
                            let bytes =
                                serde_json::to_vec(&val).map_or(MAX_CONTENT_BYTES + 1, |b| b.len());
                            if bytes > MAX_CONTENT_BYTES {
                                let queued = std::mem::take(&mut g.progress);
                                let queued_bytes = g.progress_bytes;
                                g.stop(SessionState::Cancelled);
                                g.progress = queued;
                                g.progress_bytes = queued_bytes;
                                true
                            } else {
                                let total_bytes = g.progress_bytes;
                                let merged_update = g.progress.back_mut().and_then(|prev| {
                                    if prev.pinned {
                                        return None;
                                    }
                                    let merged = try_merge_progress(&prev.value, &val)?;
                                    let encoded = serde_json::to_vec(&merged).ok()?;
                                    if encoded.len() > MAX_CONTENT_BYTES {
                                        return None;
                                    }
                                    let next_total = total_bytes
                                        .saturating_sub(prev.bytes)
                                        .saturating_add(encoded.len());
                                    if next_total > MAX_PROGRESS_BYTES {
                                        return None;
                                    }
                                    prev.value = merged;
                                    prev.bytes = encoded.len();
                                    Some(next_total)
                                });
                                if let Some(next_total) = merged_update {
                                    g.progress_bytes = next_total;
                                    return;
                                }
                                if g.progress.len() >= MAX_PROGRESS_ITEMS
                                    || g.progress_bytes.saturating_add(bytes) > MAX_PROGRESS_BYTES
                                {
                                    let queued = std::mem::take(&mut g.progress);
                                    let queued_bytes = g.progress_bytes;
                                    g.stop(SessionState::Cancelled);
                                    g.progress = queued;
                                    g.progress_bytes = queued_bytes;
                                    true
                                } else {
                                    let cursor = g.next_cursor;
                                    g.next_cursor += 1;
                                    g.progress_bytes += bytes;
                                    g.progress.push_back(ProgressItem {
                                        cursor,
                                        value: val,
                                        bytes,
                                        pinned: false,
                                    });
                                    false
                                }
                            }
                        };
                        if overflow_cancel && kind == "authenticate" {
                            let cancel_req = AcpAuthenticateRequest {
                                workspace_id: ws.clone(),
                                request_id: req_id.clone(),
                                action: AcpAuthenticateAction::Cancel {
                                    authentication_request_id: req_id.clone(),
                                },
                            };
                            if svc.authenticate_acp(&caller, &cancel_req, &|_| {}).is_err() {
                                // Best-effort cancellation on progress queue overflow.
                            }
                        }
                    };

                    let final_response = if kind == "probe" {
                        let req = AcpCapabilityRefreshRequest {
                            workspace_id: ws.clone(),
                            config_id: config_id.clone(),
                            force,
                            read_model_options: false,
                        };
                        match svc.refresh_acp_capabilities(&caller, &req, &|prog| {
                            on_progress_val(format_binary_progress(&mid, &prog));
                        }) {
                            Ok(out) => format_probe_response(&mid, &out),
                            Err(err) => json!({
                                "type": "machine/acp-capabilities-refresh_response",
                                "machineId": mid,
                                "configId": config_id,
                                "cliType": "builtin",
                                "agentType": "custom",
                                "success": false,
                                "error": err.to_string(),
                            }),
                        }
                    } else {
                        let req = AcpAuthenticateRequest {
                            workspace_id: ws.clone(),
                            request_id: req_id.clone(),
                            action: AcpAuthenticateAction::Start {
                                config_id: config_id.clone(),
                                method_id,
                            },
                        };
                        match svc.authenticate_acp(&caller, &req, &|prog| {
                            on_progress_val(format_auth_progress(&mid, &prog));
                        }) {
                            Ok(out) => format_auth_response(&mid, &out),
                            Err(err) => json!({
                                "type": "machine/acp-authenticate_response",
                                "machineId": mid,
                                "requestId": req_id,
                                "agentType": "custom",
                                "success": false,
                                "disposition": "error",
                                "error": err.to_string(),
                            }),
                        }
                    };

                    let mut g = session_bg.lock();
                    g.ensure_live();
                    if g.state == SessionState::Running {
                        let ok_size = serde_json::to_vec(&final_response)
                            .is_ok_and(|b| b.len() <= MAX_CONTENT_BYTES);
                        if ok_size {
                            g.result = Some(final_response);
                            g.state = SessionState::Completed;
                            if let Some(mut r) = g.recipient.take() {
                                r.dispose();
                            }
                        } else {
                            g.stop(SessionState::Cancelled);
                        }
                    }
                });

                self.build_reply(&id, &session, workspace_id, machine_id, envelope_request_id)
            }
            InteractionParams::Poll {
                interaction_request_id,
                progress_ack,
            } => {
                let id = normalize_interaction_id(&interaction_request_id)?;
                let session = self.lookup(&id, &requester_device)?;
                if let Some(ack) = progress_ack {
                    let mut g = session.lock();
                    g.ensure_live();
                    if ack > g.delivered_cursor {
                        return Err(invalid("e2ee_acp_invalid_ack"));
                    }
                    if ack > g.acknowledged_cursor {
                        g.acknowledged_cursor = ack;
                        while g.progress.front().is_some_and(|p| p.cursor <= ack) {
                            if let Some(removed) = g.progress.pop_front() {
                                g.progress_bytes = g.progress_bytes.saturating_sub(removed.bytes);
                            }
                        }
                    }
                }
                self.build_reply(&id, &session, workspace_id, machine_id, envelope_request_id)
            }
            InteractionParams::Submit {
                interaction_request_id,
                interaction_id,
                input_envelope,
            } => {
                let id = normalize_interaction_id(&interaction_request_id)?;
                let interaction_id = interaction_id.trim().to_string();
                if interaction_id.is_empty() || interaction_id.len() > 1024 {
                    return Err(invalid("e2ee_acp_invalid_input"));
                }
                let session = self.lookup(&id, &requester_device)?;
                let plaintext = {
                    let mut g = session.lock();
                    g.ensure_live();
                    if g.state != SessionState::Running || g.kind != "authenticate" || !g.activated
                    {
                        return Err(PortError::new(
                            PortErrorKind::Conflict,
                            "e2ee_acp_input_unavailable",
                        ));
                    }
                    let env_bytes = serde_json::to_vec(&input_envelope)
                        .map_err(|_| invalid("e2ee_acp_invalid_input"))?;
                    let fp: [u8; 32] = Sha256::digest(&env_bytes).into();
                    if g.consumed_inputs.contains(&fp)
                        || g.submitted_interactions.contains(&interaction_id)
                        || g.consumed_inputs.len() >= 128
                    {
                        return Err(PortError::new(
                            PortErrorKind::Conflict,
                            "e2ee_acp_input_replay",
                        ));
                    }
                    g.consumed_inputs.insert(fp);
                    let aad_ctx = e2ee_acp_interaction_input_context(
                        &workspace_id.0,
                        &machine_id.0,
                        &g.requester_device,
                        &id,
                        &interaction_id,
                    )?;
                    let Some(recipient) = g.recipient.as_ref() else {
                        return Err(PortError::new(
                            PortErrorKind::Conflict,
                            "e2ee_acp_input_unavailable",
                        ));
                    };
                    let decrypted = recipient.decrypt(&input_envelope, &aad_ctx)?;
                    if decrypted.len() > MAX_CONTENT_BYTES {
                        return Err(invalid("e2ee_acp_invalid_input"));
                    }
                    g.submitted_interactions.insert(interaction_id.clone());
                    decrypted
                };

                let decoded: Value = serde_json::from_str(&plaintext)
                    .map_err(|_| invalid("e2ee_acp_invalid_input"))?;
                let action = match decoded.get("action").and_then(Value::as_str) {
                    Some("submit-code") => {
                        let code = decoded
                            .get("authorizationCode")
                            .and_then(Value::as_str)
                            .filter(|s| !s.trim().is_empty())
                            .ok_or_else(|| invalid("e2ee_acp_invalid_input"))?
                            .to_string();
                        AcpAuthenticateAction::SubmitCode {
                            authentication_request_id: id.clone(),
                            authorization_code: code,
                        }
                    }
                    Some("submit-input") => {
                        let input = decoded
                            .get("authenticationInput")
                            .and_then(Value::as_str)
                            .ok_or_else(|| invalid("e2ee_acp_invalid_input"))?
                            .to_string();
                        AcpAuthenticateAction::SubmitInput {
                            authentication_request_id: id.clone(),
                            interaction_id,
                            authentication_input: input,
                        }
                    }
                    _ => return Err(invalid("e2ee_acp_invalid_input")),
                };
                let req = AcpAuthenticateRequest {
                    workspace_id: workspace_id.clone(),
                    request_id: id.clone(),
                    action,
                };
                let _outcome = service.authenticate_acp(principal, &req, &|_| {})?;
                self.build_reply(&id, &session, workspace_id, machine_id, envelope_request_id)
            }
            InteractionParams::Cancel {
                interaction_request_id,
            } => {
                let id = normalize_interaction_id(&interaction_request_id)?;
                let session_opt = {
                    let map = self.sessions.lock();
                    map.get(&id).cloned()
                };
                if let Some(session) = session_opt {
                    let is_auth = {
                        let mut g = session.lock();
                        if g.requester_device != requester_device {
                            return Err(PortError::new(
                                PortErrorKind::NotFound,
                                "e2ee_acp_not_found",
                            ));
                        }
                        let was_auth = g.kind == "authenticate" && g.activated;
                        g.stop(SessionState::Cancelled);
                        was_auth
                    };
                    if is_auth {
                        let cancel_req = AcpAuthenticateRequest {
                            workspace_id: workspace_id.clone(),
                            request_id: id.clone(),
                            action: AcpAuthenticateAction::Cancel {
                                authentication_request_id: id.clone(),
                            },
                        };
                        if service
                            .authenticate_acp(principal, &cancel_req, &|_| {})
                            .is_err()
                        {
                            // Best-effort cancellation of underlying auth process.
                        }
                    }
                }
                Ok(json!({
                    "type": "machine/acp-interaction",
                    "interactionRequestId": id,
                    "state": "cancelled",
                }))
            }
        }
    }

    fn lookup(
        &self,
        id: &str,
        requester_device: &str,
    ) -> PortResult<Arc<Mutex<InteractionSession>>> {
        let session = self
            .sessions
            .lock()
            .get(id)
            .cloned()
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "e2ee_acp_not_found"))?;
        if session.lock().requester_device != requester_device {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "e2ee_acp_not_found",
            ));
        }
        Ok(session)
    }

    fn build_reply(
        &self,
        id: &str,
        session: &Arc<Mutex<InteractionSession>>,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
        envelope_request_id: &str,
    ) -> PortResult<Value> {
        let mut g = session.lock();
        g.ensure_live();
        let next_progress = g.progress.front_mut().map(|p| {
            p.pinned = true;
            (p.cursor, p.value.clone())
        });
        let effective_state = if next_progress.is_some() {
            SessionState::Running
        } else {
            g.state
        };
        let mut out = json!({
            "type": "machine/acp-interaction",
            "interactionRequestId": id,
            "state": effective_state.as_str(),
        });
        if effective_state == SessionState::Running
            && let Some(ref recipient) = g.recipient
        {
            out["inputPublicKey"] =
                serde_json::to_value(recipient.public_key()).unwrap_or(Value::Null);
        }
        let content = if let Some((cursor, value)) = next_progress {
            g.delivered_cursor = g.delivered_cursor.max(cursor);
            Some(json!({ "progress": value, "progressCursor": cursor }))
        } else if effective_state == SessionState::Completed
            && let Some(ref result) = g.result
        {
            Some(json!({ "result": { "kind": g.kind, "response": result } }))
        } else {
            None
        };
        if let Some(payload) = content {
            let ctx = e2ee_acp_interaction_response_context(
                &workspace_id.0,
                &machine_id.0,
                &g.requester_device,
                id,
                envelope_request_id,
            )?;
            let plaintext = serde_json::to_string(&payload)
                .map_err(|_| PortError::new(PortErrorKind::Internal, "encode interaction reply"))?;
            let sealed = encrypt_rpc_secret_v2_with_max_chars(
                &g.response_key,
                &plaintext,
                &ctx,
                MAX_SEALED_RESPONSE_CHARS,
            )?;
            out["responseEnvelope"] = serde_json::to_value(sealed).unwrap_or(Value::Null);
        }
        Ok(out)
    }
}

fn format_binary_progress(machine_id: &str, prog: &AcpBinaryProgress) -> Value {
    let mut out = json!({
        "type": "machine/acp-binary-progress",
        "machineId": machine_id,
        "agentType": prog.agent_type,
        "status": prog.status,
    });
    if let Some(v) = prog.downloaded_bytes {
        out["downloadedBytes"] = json!(v);
    }
    if let Some(v) = prog.total_bytes {
        out["totalBytes"] = json!(v);
    }
    if let Some(v) = prog.percent {
        out["percent"] = json!(f64::from(v));
    }
    if let Some(ref v) = prog.version {
        out["version"] = json!(v);
    }
    if let Some(ref v) = prog.error {
        out["error"] = json!(v);
    }
    out
}

fn format_probe_response(machine_id: &str, out: &AcpCapabilityRefreshOutcome) -> Value {
    let cli_type = match out.cli_type.as_str() {
        "builtin" | "registry" | "custom" => out.cli_type.as_str(),
        _ => "builtin",
    };
    let agent_type = if out.agent_type.trim().is_empty() {
        "custom"
    } else {
        out.agent_type.as_str()
    };
    let mut resp = json!({
        "type": "machine/acp-capabilities-refresh_response",
        "machineId": machine_id,
        "configId": out.config_id,
        "cliType": cli_type,
        "agentType": agent_type,
        "success": out.success,
        "modes": out.modes,
        "models": out.models,
    });
    if !out.available_commands.is_empty() {
        resp["availableCommands"] = json!(out.available_commands);
    }
    if out.success || !out.config_options.is_empty() {
        let briefs: Vec<Value> = out
            .config_options
            .iter()
            .map(|o| {
                let mut m = json!({ "id": o.id, "name": o.name, "optionCount": o.options.len() });
                if let Some(ref c) = o.category {
                    m["category"] = json!(c);
                }
                m
            })
            .collect();
        resp["configOptions"] = Value::Array(briefs);
    }
    if out.auth_required {
        resp["authRequired"] = json!(true);
    }
    if !out.auth_methods.is_empty() {
        let normalized: Vec<_> = out
            .auth_methods
            .iter()
            .map(AcpAuthMethodSummary::normalized)
            .collect();
        resp["authMethods"] = json!(normalized);
    }
    if let Some(ref err) = out.error {
        resp["error"] = json!(err);
    }
    resp
}

fn format_auth_progress(machine_id: &str, prog: &AcpAuthenticationProgress) -> Value {
    let agent_type = if prog.agent_type.trim().is_empty() {
        "custom"
    } else {
        prog.agent_type.as_str()
    };
    let mut out = json!({
        "type": "machine/acp-authentication-progress",
        "machineId": machine_id,
        "requestId": prog.request_id,
        "agentType": agent_type,
        "status": prog.status,
    });
    if let Some(ref v) = prog.stream
        && matches!(v.as_str(), "stdout" | "stderr")
    {
        out["stream"] = json!(v);
    }
    if let Some(ref v) = prog.authorization_url
        && !v.is_empty()
    {
        out["authorizationUrl"] = json!(v);
    }
    if let Some(ref v) = prog.user_code
        && !v.is_empty()
        && v.len() <= 128
    {
        out["userCode"] = json!(v);
    }
    if let Some(v) = prog.accepts_authorization_code {
        out["acceptsAuthorizationCode"] = json!(v);
    }
    if let Some(ref ms) = prog.auth_methods {
        let normalized: Vec<_> = ms.iter().map(AcpAuthMethodSummary::normalized).collect();
        out["authMethods"] = json!(normalized);
    }
    if let Some(ref v) = prog.interaction_id {
        out["interactionId"] = json!(v);
    }
    if let Some(ref v) = prog.message {
        out["message"] = json!(v);
    }
    if let Some(ref v) = prog.form {
        out["form"] = v.clone();
    }
    if let Some(v) = prog.expires_in_seconds
        && v > 0
    {
        out["expiresInSeconds"] = json!(v);
    }
    if let Some(ref v) = prog.output {
        out["output"] = json!(v);
    }
    if let Some(ref v) = prog.error {
        out["error"] = json!(v);
    }
    if let Some(ref v) = prog.runtime_name {
        out["runtimeName"] = json!(v);
    }
    if let Some(ref v) = prog.runtime_phase {
        out["runtimePhase"] = json!(v);
    }
    if let Some(v) = prog.runtime_percent {
        out["runtimePercent"] = json!(f64::from(v));
    }
    out
}

fn format_auth_response(machine_id: &str, out: &AcpAuthenticateOutcome) -> Value {
    let agent_type = if out.agent_type.trim().is_empty() {
        "custom"
    } else {
        out.agent_type.as_str()
    };
    let mut resp = json!({
        "type": "machine/acp-authenticate_response",
        "machineId": machine_id,
        "requestId": out.request_id,
        "agentType": agent_type,
        "success": out.success,
        "disposition": out.disposition,
    });
    if let Some(v) = out.capabilities_refreshed {
        resp["capabilitiesRefreshed"] = json!(v);
    }
    if let Some(v) = out.auth_required {
        resp["authRequired"] = json!(v);
    }
    if let Some(ref ms) = out.auth_methods {
        let normalized: Vec<_> = ms.iter().map(AcpAuthMethodSummary::normalized).collect();
        resp["authMethods"] = json!(normalized);
    }
    if let Some(ref err) = out.error {
        resp["error"] = json!(err);
    }
    resp
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_coalescing_merges_same_stream_output_and_replaces_downloads() {
        let first = json!({
            "type": "machine/acp-authentication-progress",
            "status": "output",
            "stream": "stdout",
            "output": "a".repeat(6000),
        });
        let second = json!({
            "type": "machine/acp-authentication-progress",
            "status": "output",
            "stream": "stdout",
            "output": "b".repeat(4000),
        });
        let merged = try_merge_progress(&first, &second).expect("same-stream output merges");
        let merged_out = merged["output"].as_str().unwrap();
        assert_eq!(merged_out.chars().count(), MAX_MERGED_OUTPUT_CHARS);
        assert!(merged_out.ends_with(&"b".repeat(4000)));

        let stderr_item = json!({
            "type": "machine/acp-authentication-progress",
            "status": "output",
            "stream": "stderr",
            "output": "warn",
        });
        assert!(try_merge_progress(&first, &stderr_item).is_none());

        let dl1 = json!({
            "type": "machine/acp-authentication-progress",
            "status": "runtime-download",
            "runtimeName": "codex",
            "runtimePhase": "downloading",
            "runtimePercent": 20.0,
        });
        let dl2 = json!({
            "type": "machine/acp-authentication-progress",
            "status": "runtime-download",
            "runtimeName": "codex",
            "runtimePhase": "downloading",
            "runtimePercent": 80.0,
        });
        let merged_dl = try_merge_progress(&dl1, &dl2).expect("runtime-download replaces");
        assert_eq!(merged_dl["runtimePercent"], 80.0);

        let bin1 = json!({
            "type": "machine/acp-binary-progress",
            "agentType": "claude",
            "status": "downloading",
            "percent": 10.0,
        });
        let bin2 = json!({
            "type": "machine/acp-binary-progress",
            "agentType": "claude",
            "status": "downloading",
            "percent": 90.0,
        });
        let merged_bin = try_merge_progress(&bin1, &bin2).expect("binary-progress replaces");
        assert_eq!(merged_bin["percent"], 90.0);
    }
}
