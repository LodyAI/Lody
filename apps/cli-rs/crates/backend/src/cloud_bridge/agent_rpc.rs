//! Ordinary workspaces use the existing workspace-scoped JSON RPC streams.
//! Configuration content travels in sealed prepare/execute exchanges.
use super::automation_rpc::{MACHINE_AUTOMATION_CONTROL_METHOD, SESSION_AUTOMATION_CONTROL_METHOD};
use super::code_collab_v3_streams::{
    CodeCollabV3StreamsAuthCache, is_code_collab_v3_remote_method,
    parse_rpc_request_batch_with_raw_sizes,
};
use super::git_host_rpc::{GIT_HOST_CONTROL_METHOD, GitHostExchanges, expire_git_host_exchanges};
use super::{
    CloudCoordinator, DataPlaneRoom, WorkspaceCloudLink, WorkspaceId,
    code_collab_envelope::OwnerEnvelopeCipher,
};
use crate::loro_streams::durable_stream_url;
use lody_core::e2ee::rpc_secret::{
    RpcSecretPublicKeyV2, RpcSecretRecipientV2, agent_config_exchange_context,
    encrypt_rpc_secret_v2,
};
use lody_ports::{PortError, PortErrorKind};
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::Arc, time::Duration};
use zeroize::Zeroizing;

const METHOD: &str = "machine/agent-config";
struct Receiver {
    offset: Option<String>,
    open: Exchanges,
    git_host_open: GitHostExchanges,
    sorbet: Arc<super::sorbet_rpc::SorbetExchanges>,
    seen: BTreeMap<String, u64>,
    wake: Arc<tokio::sync::Notify>,
    preview_slots: Arc<tokio::sync::Semaphore>,
    safe_slots: Arc<tokio::sync::Semaphore>,
    code_collab_v3_read_slots: Arc<tokio::sync::Semaphore>,
    code_collab_v3_write_slots: Arc<tokio::sync::Semaphore>,
    code_collab_v3_auth_cache: Arc<CodeCollabV3StreamsAuthCache>,
    refresh_cancels: super::provider::RefreshCancels,
}

impl Default for Receiver {
    fn default() -> Self {
        Self {
            offset: None,
            open: BTreeMap::new(),
            git_host_open: BTreeMap::new(),
            sorbet: Arc::default(),
            seen: BTreeMap::new(),
            wake: Arc::new(tokio::sync::Notify::new()),
            preview_slots: Arc::new(tokio::sync::Semaphore::new(6)),
            safe_slots: Arc::new(tokio::sync::Semaphore::new(64)),
            code_collab_v3_read_slots: Arc::new(tokio::sync::Semaphore::new(8)),
            code_collab_v3_write_slots: Arc::new(tokio::sync::Semaphore::new(2)),
            code_collab_v3_auth_cache: Arc::new(CodeCollabV3StreamsAuthCache::default()),
            refresh_cancels: Arc::new(parking_lot::Mutex::new(BTreeMap::new())),
        }
    }
}
type Exchanges = BTreeMap<String, (u64, RpcSecretRecipientV2)>;

#[cfg(test)]
fn parse_rpc_request_batch(body: &[u8]) -> Option<Vec<Value>> {
    let mut requests = Vec::new();
    for item in serde_json::Deserializer::from_slice(body).into_iter::<Value>() {
        match item.ok()? {
            Value::Array(arr) => requests.extend(arr),
            obj @ Value::Object(_) => requests.push(obj),
            _ => return None,
        }
    }
    Some(requests)
}

fn is_safe_machine_rpc_method(method: &str) -> bool {
    matches!(
        method,
        "local-project/control"
            | "local-project/git-state"
            | "local-project/list-branches"
            | "project/probe-local-member"
            | "machine/pi-extensions"
            | "session/live-status"
            | "machine/memory"
            | "machine/provider-rate-limits-refresh"
            | "file/list-dir"
            | "file/preview"
            | "file/download-chunk"
            | "code-collab/open-current-diff"
            | "code-collab/open-all-changes-diff"
            | "code-collab/open-turn-diff"
            | "code-collab/search-files"
            | "code-collab/list-dir"
            | "code-collab/check-paths"
            | "code-collab/open-diff-manifest"
            | "code-collab/read-blob"
            | "code-collab/open-text"
            | "code-collab/refresh-text"
            | "code-collab/save-text"
            | "code-collab/init-directory"
            | "session/fork"
            | "session/generate-title"
            | "session/goal"
    )
}

fn is_supported_method(method: &str) -> bool {
    matches!(
        method,
        METHOD
            | GIT_HOST_CONTROL_METHOD
            | super::sorbet_rpc::METHOD
            | "machine/preview-control"
            | "session/preview-create"
            | "session/preview-status"
            | "session/preview-revoke"
            | "session/dispatch-turn"
            | "ios-simulator/control"
            | "android-emulator/control"
            | "session/cancel"
            | "session/steer"
            | "session/queue-operation"
            | "session/withdraw-input"
            | "session/terminate"
            | "session/edit-and-resend"
            | "machine/status"
            | "machine/ping"
            | "machine/bug-report"
            | "machine/restart"
            | "machine/upgrade"
            | MACHINE_AUTOMATION_CONTROL_METHOD
            | SESSION_AUTOMATION_CONTROL_METHOD
            | "machine/acp-binary-status"
            | "machine/acp-binary-install"
            | "machine/acp-authenticate"
            | "machine/acp-capabilities-refresh"
            | "machine/acp-capabilities-refresh-cancel"
    ) || is_safe_machine_rpc_method(method)
        || is_code_collab_v3_remote_method(method)
}

fn uses_owner_content_envelope(method: &str) -> bool {
    method.starts_with("file/") || method.starts_with("code-collab/")
}

fn validate_envelope_and_reply<'a>(
    req: &'a Value,
    ws: &str,
    mid: &str,
    now: u64,
) -> Option<&'a str> {
    let expires = req["expiresAt"].as_u64()?;
    let method = req["method"].as_str()?;
    if method.is_empty()
        || method.len() > 256
        || req["jsonrpc"] != "2.0"
        || req["rpcVersion"] != "1"
        || req["machineId"] != mid
        || req["workspaceId"] != ws
        || req["id"].as_str()?.len() > 256
        || expires <= now
        || expires
            > now
                + match method {
                    "machine/acp-capabilities-refresh"
                    | "machine/acp-binary-install"
                    | "machine/acp-authenticate" => 3_600_000,
                    // WebView `createPreview` allows a tunnel start 290 seconds.
                    "local-project/control" | "session/preview-create" => 300_000,
                    _ => 120_000,
                }
    {
        return None;
    }
    let reply = req["replyTo"].as_str()?;
    let prefix = format!("{ws}:rpc:res");
    let suffix = reply.strip_prefix(&prefix)?;
    // Code Collab v3 on plain Streams forbids bare `{ws}:rpc:res` broadcast replyTo;
    // it requires a strict per-client nonce suffix (`:{nonce}` or `:{mid}:{nonce}`).
    if suffix.is_empty() && is_code_collab_v3_remote_method(method) {
        return None;
    }
    if !suffix.is_empty()
        && !suffix.strip_prefix(':').is_some_and(|s| {
            // Direct CLI clients append a client nonce to the machine response
            // stream, whereas a shared dispatcher appends just the nonce.
            let s = match s.split_once(':') {
                Some((machine, nonce)) if machine == mid => nonce,
                Some(_) => return false,
                None => s,
            };
            !s.is_empty()
                && s.len() <= 128
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        })
    {
        return None;
    }
    Some(reply)
}

#[cfg(test)]
fn response_target<'a>(req: &'a Value, ws: &str, mid: &str, now: u64) -> Option<&'a str> {
    let method = req["method"].as_str()?;
    if !is_supported_method(method) {
        return None;
    }
    validate_envelope_and_reply(req, ws, mid, now)
}

#[cfg(test)]
pub(super) fn response_target_for_test<'a>(
    req: &'a Value,
    ws: &str,
    mid: &str,
    now: u64,
) -> Option<&'a str> {
    response_target(req, ws, mid, now)
}

#[cfg(test)]
pub(super) fn published_agent_capabilities_for_setup(
    has_setup_worker: bool,
) -> &'static [&'static str] {
    published_agent_capabilities_for(has_setup_worker, false)
}

pub(super) fn published_agent_capabilities_for(
    has_setup_worker: bool,
    has_preview_control: bool,
) -> &'static [&'static str] {
    match (has_setup_worker, has_preview_control) {
        (true, true) => &[
            "machineAgentConfig",
            "machineDiskStatus",
            "rpcSecretV2",
            "providerSetup",
            "magpieImport",
            "previewControl",
            "previewStopProcess",
            "iosSimulator",
            "iosSimulatorControls",
            "iosSimulatorExterior",
            "iosSimulatorShutdown",
            "androidEmulator",
            "androidEmulatorQuality",
            "androidEmulatorShutdown",
        ],
        (true, false) => &[
            "machineAgentConfig",
            "machineDiskStatus",
            "rpcSecretV2",
            "providerSetup",
            "magpieImport",
        ],
        (false, true) => &[
            "machineAgentConfig",
            "machineDiskStatus",
            "rpcSecretV2",
            "previewControl",
            "previewStopProcess",
            "iosSimulator",
            "iosSimulatorControls",
            "iosSimulatorExterior",
            "iosSimulatorShutdown",
            "androidEmulator",
            "androidEmulatorQuality",
            "androidEmulatorShutdown",
        ],
        (false, false) => &["machineAgentConfig", "machineDiskStatus", "rpcSecretV2"],
    }
}

fn preview_error_json(err: &lody_ports::PortError) -> Value {
    let code = match err.kind {
        lody_ports::PortErrorKind::Forbidden => "forbidden",
        lody_ports::PortErrorKind::InvalidInput => "invalid_input",
        lody_ports::PortErrorKind::NotFound => "not_found",
        lody_ports::PortErrorKind::Timeout => "timeout",
        lody_ports::PortErrorKind::CapabilityUnavailable => "method_unavailable",
        _ => "request_failed",
    };
    json!({
        "code": code,
        "message": err.message,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AgentPollOutcome {
    Ok,
    RetryImmediate,
    ReconnectImmediate,
    RetryBackoff,
    StopForbidden,
    StopClosed,
}

impl CloudCoordinator {
    pub(super) fn published_agent_capabilities(&self) -> &'static [&'static str] {
        published_agent_capabilities_for(
            self.ctx.provider_check.is_some(),
            self.ctx.preview_control.is_some(),
        )
    }

    pub(super) fn published_agent_capabilities_for_workspace(&self, ws: &str) -> Vec<&'static str> {
        let mut caps = self.published_agent_capabilities().to_vec();
        if self.workspace_stream_mode(ws) == super::WorkspaceStreamMode::Plaintext
            && self.session.remote_automation_handshake().0
        {
            caps.push("remoteAutomationControl");
        }
        caps
    }

    pub(super) async fn setup_control(
        self: &Arc<Self>,
        link: &WorkspaceCloudLink,
        mut op: Value,
    ) -> Option<Value> {
        let sync = Arc::clone(&self.ctx.sync_port);
        let ws = WorkspaceId(link.workspace_id.clone());
        let caps = self.published_agent_capabilities();
        let cancel = link.cancel.clone();
        op["_now"] = json!(self.ctx.clock.now_epoch_ms().as_u64());
        tokio::task::spawn_blocking(move || {
            if cancel.is_cancelled() {
                return None;
            }
            sync.control_machine_agents_with_capabilities(&ws, op, caps)
                .ok()
        })
        .await
        .ok()?
    }

    pub(super) async fn settle_setup(
        self: &Arc<Self>,
        link: &WorkspaceCloudLink,
        job: &Value,
        status: &str,
        failure_code: Option<&str>,
    ) {
        if self
            .setup_control(
                link,
                json!({"action":"_settle","id":job["id"],"attempt":job["attempt"],"status":status,"failureCode":failure_code}),
            )
            .await
            .is_some_and(|v| v["ok"] == true)
        {
            let ws = &link.workspace_id;
            let room = DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{ws}:mf:{}", self.ctx.machine_id),
            };
            self.ctx
                .local_push_sink
                .notify_room_updated(ws, room.clone());
            self.flush_room(ws, room).await;
        }
    }

    fn spawn_setup_worker(
        self: &Arc<Self>,
        link: &Arc<WorkspaceCloudLink>,
        wake: Arc<tokio::sync::Notify>,
    ) {
        let Some(check) = self.ctx.provider_check.clone() else {
            return;
        };
        let owner = Arc::clone(self);
        let active = Arc::clone(link);
        let worker = async move {
            loop {
                tokio::select! {_=active.cancel.cancelled()=>return,_=wake.notified()=>{}}
                let Some(Value::Array(jobs)) = owner
                    .setup_control(&active, json!({"action":"_jobs"}))
                    .await
                else {
                    continue;
                };
                for job in jobs {
                    if active.cancel.is_cancelled() {
                        return;
                    }
                    let check = check.clone();
                    let workspace = WorkspaceId(active.workspace_id.clone());
                    let params = json!({"configId":job["id"],"force":true,"providerSetup":true});
                    let task = tokio::task::spawn_blocking(move || {
                        check(
                            &workspace,
                            "machine/acp-capabilities-refresh",
                            &params,
                            &|_| {},
                        )
                    });
                    let outcome = tokio::select! {
                        _=active.cancel.cancelled()=>return,
                        v=tokio::time::timeout(Duration::from_secs(310),task)=>v.ok().and_then(Result::ok).and_then(Result::ok)
                    };
                    let (status, failure_code) =
                        lody_ports::classify_provider_setup_outcome(outcome.as_ref());
                    owner
                        .settle_setup(&active, &job, status, failure_code)
                        .await;
                }
            }
        };
        link.spawn(worker);
    }

    async fn agent_exchange(
        self: &Arc<Self>,
        link: &WorkspaceCloudLink,
        open: &mut Exchanges,
        params: &Value,
    ) -> Option<Value> {
        let ws = &link.workspace_id;
        let mid = &self.ctx.machine_id;
        let now = self.ctx.clock.now_epoch_ms().as_u64();
        open.retain(|_, (until, _)| *until > now);
        let id = params["exchangeId"].as_str()?;
        if id.len() != 36 {
            return None;
        }
        match params["action"].as_str()? {
            "prepare" if open.len() < 32 && !open.contains_key(id) => {
                let recipient = RpcSecretRecipientV2::generate().ok()?;
                let response = json!({"type":METHOD,"action":"prepare","exchangeId":id,"operationKey":recipient.public_key()});
                open.insert(id.to_string(), (now + 60_000, recipient));
                Some(response)
            }
            "execute" => {
                let (_, recipient) = open.remove(id)?;
                let reply: RpcSecretPublicKeyV2 =
                    serde_json::from_value(params["responseKey"].clone()).ok()?;
                reply.validate().ok()?;
                let envelope = serde_json::from_value(params["operationEnvelope"].clone()).ok()?;
                let context = |direction: &str| {
                    agent_config_exchange_context(direction, ws, mid, "", id).ok()
                };
                let plain =
                    Zeroizing::new(recipient.decrypt(&envelope, &context("operation")?).ok()?);
                let mut operation: Value = serde_json::from_str(&plain).ok()?;
                // Ordinary machine RPC has no signed requester field. Keep TS route
                // authorization, and never forward worker-only operations from the wire.
                if !matches!(
                    operation["action"].as_str(),
                    Some(
                        "list"
                            | "approvals"
                            | "approve"
                            | "revoke"
                            | "save"
                            | "delete"
                            | "review"
                            | "setup-retry"
                            | "setup-cancel"
                    )
                ) {
                    return None;
                }
                operation["_now"] = json!(now);
                let write = operation["action"] != "list" && operation["action"] != "approvals";
                let sync = Arc::clone(&self.ctx.sync_port);
                let workspace = WorkspaceId(ws.clone());
                let caps = self.published_agent_capabilities();
                let cancel = link.cancel.clone();
                let outcome = tokio::task::spawn_blocking(move || {
                    if cancel.is_cancelled() {
                        return None;
                    }
                    sync.control_machine_agents_with_capabilities(&workspace, operation, caps)
                        .ok()
                })
                .await
                .ok()??;
                if write && outcome["ok"] == true {
                    let room = DataPlaneRoom::FlockDoc {
                        flock_doc_id: format!("{ws}:mf:{mid}"),
                    };
                    self.ctx
                        .local_push_sink
                        .notify_room_updated(ws, room.clone());
                    self.flush_room(ws, room).await;
                }
                let sealed =
                    encrypt_rpc_secret_v2(&reply, &outcome.to_string(), &context("outcome")?)
                        .ok()?;
                Some(
                    json!({"type":METHOD,"action":"execute","exchangeId":id,"outcomeEnvelope":sealed}),
                )
            }
            _ => None,
        }
    }

    async fn agent_poll(
        self: &Arc<Self>,
        link: &Arc<WorkspaceCloudLink>,
        probes: &Arc<tokio::sync::Semaphore>,
        logins: &mut super::provider::Logins,
        receiver: &mut Receiver,
        reconnect_rx: &mut tokio::sync::watch::Receiver<u64>,
    ) -> AgentPollOutcome {
        let ws = &link.workspace_id;
        let mid = &self.ctx.machine_id;
        let snap = match link.auth.current_or_proactive_refresh(self.as_ref()).await {
            Ok(snap) => snap,
            Err(err) if err.kind == lody_ports::PortErrorKind::Forbidden => {
                return AgentPollOutcome::StopForbidden;
            }
            Err(_) => return AgentPollOutcome::RetryBackoff,
        };
        let stream = durable_stream_url(&snap.gateway_base_url, &format!("{ws}:rpc:req:{mid}"));
        let convex = self.current_convex();
        let client = convex.http_client();
        let token = snap.token.expose_secret();
        let Receiver {
            offset,
            open,
            git_host_open,
            sorbet,
            seen,
            wake,
            preview_slots,
            safe_slots,
            code_collab_v3_read_slots,
            code_collab_v3_write_slots,
            code_collab_v3_auth_cache,
            refresh_cancels,
        } = receiver;
        if offset.is_none() {
            let made = tokio::select! {
                biased;
                changed = reconnect_rx.changed() => {
                    return if changed.is_err() || link.cancel.is_cancelled() || link.auth.is_revoked() {
                        AgentPollOutcome::StopClosed
                    } else {
                        AgentPollOutcome::ReconnectImmediate
                    };
                }
                res = crate::rpc_streams_http::json_stream_put(client, &stream, token)
                    .header("Stream-TTL", "86400")
                    .send() => {
                    let Ok(made) = res else {
                        return AgentPollOutcome::RetryBackoff;
                    };
                    made
                }
            };
            if made.status() == reqwest::StatusCode::FORBIDDEN {
                return AgentPollOutcome::StopForbidden;
            }
            if made.status() == reqwest::StatusCode::UNAUTHORIZED {
                return match link
                    .auth
                    .on_gateway_unauthorized(
                        snap.generation,
                        "agent rpc stream init 401",
                        self.as_ref(),
                    )
                    .await
                {
                    Ok(_) => AgentPollOutcome::RetryImmediate,
                    Err(_) => AgentPollOutcome::RetryBackoff,
                };
            }
            if !made.status().is_success() && made.status() != reqwest::StatusCode::CONFLICT {
                return AgentPollOutcome::RetryBackoff;
            }
            link.auth.mark_auth_healthy(snap.generation);
            let sync = Arc::clone(&self.ctx.sync_port);
            let workspace = WorkspaceId(ws.clone());
            let caps = self.published_agent_capabilities_for_workspace(ws);
            if !matches!(
                tokio::task::spawn_blocking(move || {
                    sync.control_machine_agents_with_capabilities(
                        &workspace,
                        json!({"action":"list"}),
                        &caps,
                    )
                })
                .await,
                Ok(Ok(_))
            ) {
                return AgentPollOutcome::RetryBackoff;
            }
            *offset = Some("-1".into());
            wake.notify_one();
            self.flush_room(ws, DataPlaneRoom::Meta).await;
            self.flush_room(
                ws,
                DataPlaneRoom::FlockDoc {
                    flock_doc_id: format!("{ws}:mf:{mid}"),
                },
            )
            .await;
        }
        let Some(cur_offset) = offset.as_deref() else {
            return AgentPollOutcome::RetryBackoff;
        };
        let mut res = match tokio::select! {
            biased;
            changed = reconnect_rx.changed() => {
                return if changed.is_err() || link.cancel.is_cancelled() || link.auth.is_revoked() {
                    AgentPollOutcome::StopClosed
                } else {
                    AgentPollOutcome::ReconnectImmediate
                };
            }
            res = client
                .get(format!(
                    "{stream}?offset={}&live=long-poll",
                    lody_ports::encode_uri_component(cur_offset)
                ))
                .timeout(Duration::from_secs(65))
                .bearer_auth(token)
                .send() => res,
        } {
            Ok(res) => res,
            Err(err) if err.is_timeout() => return AgentPollOutcome::Ok,
            Err(_) => return AgentPollOutcome::RetryBackoff,
        };
        if res.status() == reqwest::StatusCode::FORBIDDEN {
            return AgentPollOutcome::StopForbidden;
        }
        if res.status() == reqwest::StatusCode::UNAUTHORIZED {
            return match link
                .auth
                .on_gateway_unauthorized(snap.generation, "agent rpc poll 401", self.as_ref())
                .await
            {
                Ok(_) => AgentPollOutcome::RetryImmediate,
                Err(_) => AgentPollOutcome::RetryBackoff,
            };
        }
        if matches!(
            res.status(),
            reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::GONE
        ) {
            *offset = None;
            return AgentPollOutcome::RetryBackoff;
        }
        if matches!(
            res.status(),
            reqwest::StatusCode::NO_CONTENT | reqwest::StatusCode::NOT_MODIFIED
        ) {
            link.auth.mark_auth_healthy(snap.generation);
            if let Some(next) = res
                .headers()
                .get("Stream-Next-Offset")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|v| !v.is_empty())
            {
                *offset = Some(next.to_owned());
            }
            return AgentPollOutcome::Ok;
        }
        if !res.status().is_success() {
            return AgentPollOutcome::RetryBackoff;
        }
        link.auth.mark_auth_healthy(snap.generation);
        let next = res
            .headers()
            .get("Stream-Next-Offset")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(ToOwned::to_owned);
        let mut body = Vec::new();
        loop {
            match tokio::select! {
                biased;
                changed = reconnect_rx.changed() => {
                    return if changed.is_err() || link.cancel.is_cancelled() || link.auth.is_revoked() {
                        AgentPollOutcome::StopClosed
                    } else {
                        AgentPollOutcome::ReconnectImmediate
                    };
                }
                chunk = res.chunk() => chunk,
            } {
                Ok(Some(chunk)) => {
                    if body.len() + chunk.len() > 16 * 1024 * 1024 {
                        if let Some(next) = next {
                            *offset = Some(next);
                        }
                        return AgentPollOutcome::RetryBackoff;
                    }
                    body.extend_from_slice(&chunk);
                }
                Ok(None) => break,
                Err(err) if err.is_timeout() => return AgentPollOutcome::Ok,
                Err(_) => return AgentPollOutcome::RetryBackoff,
            }
        }
        if body.is_empty() {
            if let Some(next) = next {
                *offset = Some(next);
            }
            return AgentPollOutcome::Ok;
        }
        let Some(requests) = parse_rpc_request_batch_with_raw_sizes(&body) else {
            return AgentPollOutcome::RetryBackoff;
        };
        if let Some(next) = next {
            *offset = Some(next);
        }
        seen.retain(|_, exp| *exp > self.ctx.clock.now_epoch_ms().as_u64());
        open.retain(|_, (exp, _)| *exp > self.ctx.clock.now_epoch_ms().as_u64());
        expire_git_host_exchanges(git_host_open, self.ctx.clock.now_epoch_ms().as_u64());
        for (req, raw_request_bytes) in requests {
            if link.cancel.is_cancelled() || link.auth.is_revoked() {
                code_collab_v3_auth_cache.purge_workspace(ws);
                return AgentPollOutcome::RetryBackoff;
            }
            let Some(reply) =
                validate_envelope_and_reply(&req, ws, mid, self.ctx.clock.now_epoch_ms().as_u64())
            else {
                continue;
            };
            let Some(id) = req["id"].as_str() else {
                return AgentPollOutcome::RetryBackoff;
            };
            let Some(method) = req["method"].as_str() else {
                return AgentPollOutcome::RetryBackoff;
            };
            if id.is_empty() {
                continue;
            }
            // V3 claims IDs only after verifying the signed request. Untrusted IDs
            // must never reserve space in another method's replay cache.
            if !is_code_collab_v3_remote_method(method) {
                if seen.contains_key(id) {
                    continue;
                }
                let Some(exp_at) = req["expiresAt"].as_u64() else {
                    return AgentPollOutcome::RetryBackoff;
                };
                seen.insert(id.to_owned(), exp_at);
            }
            if !is_supported_method(method) {
                let response = json!({
                    "jsonrpc": "2.0",
                    "method": method,
                    "id": req["id"],
                    "rpcVersion": "1",
                    "machineId": mid,
                    "error": {
                        "code": "method_unavailable",
                        "message": format!("Unsupported RPC method: {method}"),
                    }
                });
                self.send_provider_result(link, reply, &response).await;
                continue;
            }
            if matches!(
                method,
                "machine/acp-authenticate"
                    | "machine/acp-binary-install"
                    | "machine/acp-capabilities-refresh"
            ) {
                let claim = json!({"action":"_claim_provider_request","id":id,"expiresAt":req["expiresAt"]});
                if self.setup_control(link, claim).await != Some(Value::Bool(true)) {
                    continue;
                }
            }
            if link.cancel.is_cancelled() || link.auth.is_revoked() {
                return AgentPollOutcome::RetryBackoff;
            }
            let mut response = json!({"jsonrpc":"2.0","method":method,"id":req["id"],"rpcVersion":"1","machineId":mid});
            let result = match method {
                METHOD => {
                    let result = self.agent_exchange(link, open, &req["params"]).await;
                    if req["params"]["action"] == "execute" {
                        wake.notify_one();
                    }
                    result
                }
                GIT_HOST_CONTROL_METHOD => {
                    match self
                        .git_host_exchange(link, git_host_open, &req["params"])
                        .await
                    {
                        Ok(val) => Some(val),
                        Err(msg) => {
                            response["error"] = json!({
                                "code": "request_failed",
                                "message": msg,
                            });
                            None
                        }
                    }
                }
                "machine/preview-control"
                | "session/preview-create"
                | "session/preview-status"
                | "session/preview-revoke"
                | "ios-simulator/control"
                | "android-emulator/control" => {
                    if let Some(handler) = self.ctx.preview_control.clone()
                        && let Ok(permit) = preview_slots.clone().try_acquire_owned()
                    {
                        let owner = self.clone();
                        let scope = link.clone();
                        let method = method.to_owned();
                        let args = req["params"].clone();
                        let target = reply.to_owned();
                        let workspace = WorkspaceId(ws.clone());
                        let machine_id_owned = self.ctx.machine_id.clone();
                        link.spawn(async move {
                            let _slot = permit;
                            if scope.auth.is_revoked() || scope.cancel.is_cancelled() {
                                return;
                            }
                            let is_device_preview = method == "ios-simulator/control"
                                || method == "android-emulator/control";
                            let method_for_ctx = method.clone();
                            let response_key = args.get("responseKey").cloned();
                            let proof_request_id = args
                                .pointer("/proof/requestId")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned);
                            let session_id = args
                                .get("sessionId")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned);
                            let ws_for_ctx = workspace.0.clone();
                            match tokio::task::spawn_blocking(move || {
                                handler(&workspace, &method, args)
                            })
                            .await
                            {
                                Ok(Ok(mut result)) => {
                                    if is_device_preview
                                        && let Some(viewer_url) = result
                                            .pointer("/preview/viewerUrl")
                                            .and_then(Value::as_str)
                                            .map(ToOwned::to_owned)
                                    {
                                        let seal_res = (|| -> Result<Value, String> {
                                            let key_val = response_key
                                                .ok_or_else(|| "missing responseKey".to_string())?;
                                            let pub_key: lody_core::e2ee::rpc_secret::RpcSecretPublicKeyV2 =
                                                serde_json::from_value(key_val)
                                                    .map_err(|e| format!("invalid responseKey: {e}"))?;
                                            let req_id = proof_request_id
                                                .ok_or_else(|| "missing proof.requestId".to_string())?;
                                            let sid = session_id
                                                .ok_or_else(|| "missing sessionId".to_string())?;
                                            let ctx = serde_json::to_string(&json!([
                                                method_for_ctx,
                                                ws_for_ctx,
                                                machine_id_owned,
                                                sid,
                                                req_id
                                            ]))
                                            .map_err(|e| format!("serialize context: {e}"))?;
                                            let env = lody_core::e2ee::rpc_secret::encrypt_rpc_secret_v2(
                                                &pub_key,
                                                &viewer_url,
                                                &ctx,
                                            )
                                            .map_err(|e| format!("encrypt viewerUrl: {e}"))?;
                                            serde_json::to_value(env)
                                                .map_err(|e| format!("serialize envelope: {e}"))
                                        })();
                                        match seal_res {
                                            Ok(env_val) => {
                                                if let Some(prev) =
                                                    result.get_mut("preview").and_then(Value::as_object_mut)
                                                {
                                                    prev.remove("viewerUrl");
                                                    prev.insert("viewerUrlEnvelope".into(), env_val);
                                                }
                                                response["result"] = result;
                                            }
                                            Err(err) => {
                                                response["error"] = json!({
                                                    "code": "request_failed",
                                                    "message": err,
                                                });
                                            }
                                        }
                                    } else {
                                        response["result"] = result;
                                    }
                                }
                                Ok(Err(err)) => {
                                    response["error"] = preview_error_json(&err);
                                }
                                Err(err) => {
                                    response["error"] = json!({
                                        "code": "request_failed",
                                        "message": format!("Preview request failed: {err}"),
                                    });
                                }
                            }
                            owner.send_provider_result(&scope, &target, &response).await;
                        });
                        continue;
                    }
                    response["error"] = json!({
                        "code": if self.ctx.preview_control.is_none() {
                            "method_unavailable"
                        } else {
                            "request_failed"
                        },
                        "message": if self.ctx.preview_control.is_none() {
                            "Preview control is unavailable on this machine."
                        } else {
                            "Preview worker busy; retry."
                        }
                    });
                    None
                }
                "session/dispatch-turn"
                | "session/cancel"
                | "session/steer"
                | "session/queue-operation"
                | "session/withdraw-input"
                | "session/terminate"
                | "session/edit-and-resend" => {
                    if self.ctx.session_control.is_some()
                        && let Ok(slot) = preview_slots.clone().try_acquire_owned()
                    {
                        let owner = self.clone();
                        let scope = link.clone();
                        let target = reply.to_owned();
                        link.spawn(async move {
                            let _slot = slot;
                            let result = if req["method"] != "session/dispatch-turn"
                                && req["params"]["requestToken"].is_string()
                            {
                                owner.run_session_control(&scope, &req).await
                            } else {
                                owner.run_owner_session_control(&scope, &req).await
                            };
                            if let Some(result) = result {
                                response["result"] = result;
                            } else {
                                response["error"] = json!({
                                    "code": "request_failed",
                                    "message": "Session control not confirmed. Check session state."
                                });
                            }
                            owner.send_provider_result(&scope, &target, &response).await;
                        });
                        continue;
                    }
                    response["error"] = json!({
                        "code": if self.ctx.session_control.is_none() {
                            "method_unavailable"
                        } else {
                            "request_failed"
                        },
                        "message": if self.ctx.session_control.is_none() {
                            "Session control is unavailable on this machine."
                        } else {
                            "Session control worker busy; retry."
                        }
                    });
                    None
                }
                method if is_code_collab_v3_remote_method(method) => {
                    let slots = if method == "code-collab/v3-save" {
                        Arc::clone(code_collab_v3_write_slots)
                    } else {
                        Arc::clone(code_collab_v3_read_slots)
                    };
                    if let Ok(permit) = slots.try_acquire_owned() {
                        let owner = self.clone();
                        let scope = link.clone();
                        let auth_cache = Arc::clone(code_collab_v3_auth_cache);
                        let target = reply.to_owned();
                        link.spawn(async move {
                            let _slot = permit;
                            owner
                                .handle_code_collab_v3_streams_request(
                                    &scope,
                                    &auth_cache,
                                    req,
                                    raw_request_bytes,
                                    target,
                                )
                                .await;
                        });
                        continue;
                    }
                    response["error"] = json!({
                        "code": "busy",
                        "message": "Code Collab v3 worker busy; retry."
                    });
                    None
                }
                "machine/ping" => Some(json!({
                    "type": "machine/ping_response",
                    "machineId": mid,
                    "requestId": req["params"]["requestId"].as_str().unwrap_or(id),
                    "success": true,
                    "message": "pong",
                })),
                MACHINE_AUTOMATION_CONTROL_METHOD => {
                    Some(self.handle_machine_automation_control(link))
                }
                SESSION_AUTOMATION_CONTROL_METHOD => {
                    if let Ok(permit) = safe_slots.clone().try_acquire_owned() {
                        let owner = self.clone();
                        let scope = link.clone();
                        let params = req["params"].clone();
                        let target = reply.to_owned();
                        link.spawn(async move {
                            let _slot = permit;
                            if scope.auth.is_revoked() || scope.cancel.is_cancelled() {
                                return;
                            }
                            match owner
                                .handle_session_automation_control(&scope, &params)
                                .await
                            {
                                Ok(result) => response["result"] = result,
                                Err(err) => {
                                    response["error"] = json!({
                                        "code": "request_failed",
                                        "message": err,
                                    });
                                }
                            }
                            owner.send_provider_result(&scope, &target, &response).await;
                        });
                        continue;
                    }
                    response["error"] = json!({
                        "code": "request_failed",
                        "message": "Automation control worker busy; retry."
                    });
                    None
                }
                "machine/bug-report" => {
                    if let Ok(permit) = safe_slots.clone().try_acquire_owned() {
                        let owner = self.clone();
                        let scope = link.clone();
                        let params = req["params"].clone();
                        let target = reply.to_owned();
                        link.spawn(async move {
                            let _slot = permit;
                            if scope.auth.is_revoked() || scope.cancel.is_cancelled() {
                                return;
                            }
                            response["result"] = owner.handle_bug_report(&scope, &params).await;
                            owner.send_provider_result(&scope, &target, &response).await;
                        });
                        continue;
                    }
                    response["error"] = json!({
                        "code": "request_failed",
                        "message": "Bug report worker busy; retry."
                    });
                    None
                }
                "machine/restart" => {
                    if let Ok(permit) = safe_slots.clone().try_acquire_owned() {
                        let owner = self.clone();
                        let scope = link.clone();
                        let params = req["params"].clone();
                        let target = reply.to_owned();
                        link.spawn(async move {
                            let _slot = permit;
                            if scope.auth.is_revoked() || scope.cancel.is_cancelled() {
                                return;
                            }
                            let (result, trigger) =
                                owner.handle_machine_restart(&scope, &params).await;
                            response["result"] = result;
                            owner.send_provider_result(&scope, &target, &response).await;
                            if let Some(on_restart) = trigger {
                                on_restart();
                            }
                        });
                        continue;
                    }
                    response["error"] = json!({
                        "code": "request_failed",
                        "message": "Machine lifecycle worker busy; retry."
                    });
                    None
                }
                "machine/upgrade" => {
                    if let Ok(permit) = safe_slots.clone().try_acquire_owned() {
                        let owner = self.clone();
                        let scope = link.clone();
                        let params = req["params"].clone();
                        let target = reply.to_owned();
                        link.spawn(async move {
                            let _slot = permit;
                            if scope.auth.is_revoked() || scope.cancel.is_cancelled() {
                                return;
                            }
                            let (result, trigger) =
                                owner.handle_machine_upgrade(&scope, &params).await;
                            response["result"] = result;
                            owner.send_provider_result(&scope, &target, &response).await;
                            if let Some(trigger) = trigger {
                                // Tie the wait task to coordinator shutdown, not this workspace link,
                                // so link teardown during a long `when-idle` wait does not cancel it.
                                let waiter_owner = owner.clone();
                                let waiter_cancel = owner.root_cancel.clone();
                                lody_task_scope::spawn_named(
                                    "backend.prepared_upgrade_trigger",
                                    async move {
                                        waiter_owner
                                            .execute_prepared_upgrade_trigger(
                                                &waiter_cancel,
                                                trigger,
                                                Duration::from_secs(1),
                                            )
                                            .await;
                                    },
                                );
                            }
                        });
                        continue;
                    }
                    response["error"] = json!({
                        "code": "request_failed",
                        "message": "Machine lifecycle worker busy; retry."
                    });
                    None
                }
                "machine/status" => Some(self.handle_machine_status(link, &req["params"]).await),
                super::sorbet_rpc::METHOD => {
                    self.start_sorbet_control(
                        link,
                        sorbet,
                        safe_slots,
                        &req["params"],
                        response,
                        reply,
                    );
                    continue;
                }
                m if is_safe_machine_rpc_method(m) => {
                    self.start_safe_machine_rpc(
                        link,
                        safe_slots,
                        m,
                        &req["params"],
                        response,
                        reply,
                    );
                    continue;
                }
                "machine/acp-capabilities-refresh-cancel" => {
                    if let Some(target_id) = req["params"]["requestId"].as_str()
                        && let Some(token) = refresh_cancels.lock().remove(target_id)
                    {
                        token.cancel();
                    }
                    continue;
                }
                _ => match self.start_provider(
                    link,
                    probes,
                    logins,
                    Some(refresh_cancels),
                    &req,
                    response.clone(),
                ) {
                    Ok(()) => continue,
                    Err(message) => {
                        response["error"] = json!({"code":"request_failed","message":message});
                        None
                    }
                },
            };
            if let Some(result) = result {
                response["result"] = result;
            } else if response.get("error").is_none() {
                response["error"] = json!({"code":"request_failed","message":"Agent configuration request failed."});
            }
            self.send_provider_result(link, reply, &response).await;
        }
        AgentPollOutcome::Ok
    }

    fn start_safe_machine_rpc(
        self: &Arc<Self>,
        link: &Arc<WorkspaceCloudLink>,
        slots: &Arc<tokio::sync::Semaphore>,
        method: &str,
        raw_params: &Value,
        mut response: Value,
        reply: &str,
    ) {
        let Some(handler) = self.ctx.provider_check.clone() else {
            let owner = self.clone();
            let scope = link.clone();
            let target = reply.to_owned();
            response["error"] = json!({
                "code": "method_unavailable",
                "message": "Machine RPC handler is unavailable.",
            });
            link.spawn(async move {
                owner.send_provider_result(&scope, &target, &response).await;
            });
            return;
        };
        let Ok(permit) = slots.clone().try_acquire_owned() else {
            let owner = self.clone();
            let scope = link.clone();
            let target = reply.to_owned();
            response["error"] = json!({
                "code": "request_failed",
                "message": "Machine RPC worker busy; retry.",
            });
            link.spawn(async move {
                owner.send_provider_result(&scope, &target, &response).await;
            });
            return;
        };
        let owner = self.clone();
        let scope = link.clone();
        let method_owned = method.to_owned();
        let raw_params_owned = raw_params.clone();
        let target = reply.to_owned();
        let workspace = WorkspaceId(link.workspace_id.clone());
        link.spawn(async move {
            let _slot = permit;
            if scope.auth.is_revoked() || scope.cancel.is_cancelled() {
                return;
            }
            let outcome = tokio::task::spawn_blocking(move || {
                if uses_owner_content_envelope(&method_owned) {
                    let owner_sid = raw_params_owned["ownerSessionId"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| {
                            PortError::new(PortErrorKind::Forbidden, "remote_rpc_authority_invalid")
                        })?;
                    let cipher = OwnerEnvelopeCipher::new(owner_sid)?;
                    let plain = cipher.open(&raw_params_owned)?;
                    let wrapped = json!({
                        "ownerSessionId": cipher.owner(),
                        "params": plain,
                    });
                    let result = handler(&workspace, &method_owned, &wrapped, &|_| {})?;
                    cipher.seal(&result)
                } else {
                    handler(&workspace, &method_owned, &raw_params_owned, &|_| {})
                }
            })
            .await;
            match outcome {
                Ok(Ok(result)) => response["result"] = result,
                Ok(Err(err)) => {
                    lody_telemetry::tracing::warn!(
                        method = %response["method"],
                        kind = ?err.kind,
                        error = %err.message,
                        "safe machine rpc failed"
                    );
                    response["error"] = preview_error_json(&err);
                }
                Err(err) => {
                    response["error"] = json!({
                        "code": "request_failed",
                        "message": format!("Machine RPC failed: {err}"),
                    });
                }
            }
            owner.send_provider_result(&scope, &target, &response).await;
        });
    }

    pub(super) fn spawn_agent_rpc(self: &Arc<Self>, link: Arc<WorkspaceCloudLink>) {
        let owner = Arc::clone(self);
        let scope = Arc::clone(&link);
        scope.spawn(async move {
            let probes=Arc::new(tokio::sync::Semaphore::new(6));
            let mut logins=super::provider::Logins::default();
            let mut receiver=Receiver::default();
            owner.spawn_setup_worker(&link,Arc::clone(&receiver.wake));
            let mut reconnect_rx = link.subscribe_reconnect();
            let mut delay = 1;
            loop {
                tokio::select! {
                    biased;
                    _=link.cancel.cancelled()=>return,
                    result=owner.agent_poll(&link,&probes,&mut logins,&mut receiver,&mut reconnect_rx)=>{
                        match result {
                            AgentPollOutcome::Ok | AgentPollOutcome::ReconnectImmediate => {
                                if link.cancel.is_cancelled() || link.auth.is_revoked() {
                                    return;
                                }
                                delay = 1;
                                continue;
                            }
                            AgentPollOutcome::RetryImmediate => { continue; }
                            AgentPollOutcome::StopClosed => { return; }
                            AgentPollOutcome::StopForbidden => {
                                lody_telemetry::tracing::warn!(
                                    workspace_id = %link.workspace_id,
                                    op = "agent_config.listen",
                                    "Agent configuration channel forbidden; stopping single stream"
                                );
                                return;
                            }
                            AgentPollOutcome::RetryBackoff => {
                                if link.auth.is_revoked() {
                                    return;
                                }
                                lody_telemetry::tracing::warn!(op="agent_config.listen","Agent configuration channel unavailable");
                                tokio::select!{
                                    biased;
                                    _=link.cancel.cancelled()=>return,
                                    changed = reconnect_rx.changed() => {
                                        if changed.is_err() || link.cancel.is_cancelled() || link.auth.is_revoked() {
                                            return;
                                        }
                                        delay = 1;
                                    }
                                    _=tokio::time::sleep(Duration::from_secs(delay))=>{
                                        delay=(delay*2).min(30);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        });
    }
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::{
        AgentPollOutcome, CloudCoordinator, DataPlaneRoom, Receiver, WorkspaceCloudLink,
        WorkspaceId, parse_rpc_request_batch, preview_error_json, published_agent_capabilities_for,
        published_agent_capabilities_for_setup, response_target,
    };
    use crate::cloud_bridge::CloudSessionRuntime;
    use crate::cloud_config::{CloudCredentials, CloudSessionConfig};
    use crate::cloud_link::{SecretString, TokenSnapshot};
    use crate::convex_client::ConvexAsyncClient;
    use crate::loro_streams::StreamsHttpClient;

    use axum::extract::{Query, State};
    use axum::http::StatusCode;
    use axum::response::IntoResponse;
    use axum::routing::put;
    use axum::{Json, Router};
    use lody_ports::{
        BackendNetworkPolicy, ClockPort, DataPlaneDelta, DataPlanePushSink, DataPlaneSyncPort,
        DataPlaneSyncResult, PortError, PortErrorKind, PortResult, RemoteCatalogBootstrap,
        RemoteSyncContext, RoomChangedNotifier, SequentialIdGenerator, VirtualClock,
    };
    use parking_lot::Mutex;
    use serde_json::{Value, json};
    use std::collections::BTreeMap;
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;
    use tokio::net::TcpListener;
    use tokio::sync::watch;
    use tokio_util::sync::CancellationToken;

    #[test]
    fn provider_setup_capability_tracks_setup_worker_presence() {
        let connected_with_setup = published_agent_capabilities_for_setup(true);
        assert!(connected_with_setup.contains(&"machineAgentConfig"));
        assert!(connected_with_setup.contains(&"machineDiskStatus"));
        assert!(connected_with_setup.contains(&"rpcSecretV2"));
        assert!(connected_with_setup.contains(&"providerSetup"));

        let without_setup = published_agent_capabilities_for_setup(false);
        assert!(without_setup.contains(&"machineAgentConfig"));
        assert!(without_setup.contains(&"machineDiskStatus"));
        assert!(without_setup.contains(&"rpcSecretV2"));
        assert!(!without_setup.contains(&"providerSetup"));
    }

    #[test]
    fn preview_capabilities_and_response_target_accept_preview_methods() {
        for has_setup in [false, true] {
            let caps = published_agent_capabilities_for(has_setup, true);
            assert!(caps.contains(&"previewControl"));
            assert!(caps.contains(&"previewStopProcess"));
        }

        let now = 1_760_000_000_000u64;
        for method in [
            "machine/preview-control",
            "session/preview-create",
            "session/preview-status",
            "session/preview-revoke",
        ] {
            let req = json!({
                "jsonrpc": "2.0",
                "rpcVersion": "1",
                "id": "req-1",
                "method": method,
                "machineId": "m_1",
                "workspaceId": "ws_1",
                "expiresAt": now + 60_000,
                "replyTo": "ws_1:rpc:res:client-a",
            });
            assert_eq!(
                response_target(&req, "ws_1", "m_1", now),
                Some("ws_1:rpc:res:client-a"),
                "method {method} should be accepted"
            );
        }

        let mut control = json!({"jsonrpc":"2.0","rpcVersion":"1","method":"session/cancel",
          "machineId":"m_1","workspaceId":"ws_1","expiresAt":now+10_000,"id":"req-cli",
          "replyTo":"ws_1:rpc:res:m_1:client-a"});
        assert_eq!(
            response_target(&control, "ws_1", "m_1", now),
            Some("ws_1:rpc:res:m_1:client-a")
        );
        for bad in [
            "ws_1:rpc:res:m_2:client-a",
            "ws_1:rpc:res:m_1:",
            "ws_1:rpc:res:m_1:a:b",
            "other:rpc:res:m_1:a",
        ] {
            control["replyTo"] = json!(bad);
            assert_eq!(response_target(&control, "ws_1", "m_1", now), None);
        }
        let disallowed_cleanup = json!({
            "jsonrpc": "2.0",
            "rpcVersion": "1",
            "id": "req-2",
            "method": "session/preview-cleanup",
            "machineId": "m_1",
            "workspaceId": "ws_1",
            "expiresAt": now + 60_000,
            "replyTo": "ws_1:rpc:res:client-a",
        });
        assert_eq!(
            response_target(&disallowed_cleanup, "ws_1", "m_1", now),
            None
        );

        assert_eq!(
            preview_error_json(&PortError::new(
                PortErrorKind::Forbidden,
                "Member access denied"
            )),
            json!({ "code": "forbidden", "message": "Member access denied" })
        );
        assert_eq!(
            preview_error_json(&PortError::new(
                PortErrorKind::Timeout,
                "Worker host RPC timed out"
            )),
            json!({ "code": "timeout", "message": "Worker host RPC timed out" })
        );
    }

    #[test]
    fn parse_rpc_request_batch_accepts_arrays_objects_and_concatenated_chunks() {
        let arr = parse_rpc_request_batch(br#"[{"id":"1"},{"id":"2"}]"#).unwrap();
        assert_eq!(arr, vec![json!({"id": "1"}), json!({"id": "2"})]);

        let single =
            parse_rpc_request_batch(br#"{"id":"3","method":"session/preview-create"}"#).unwrap();
        assert_eq!(
            single,
            vec![json!({"id": "3", "method": "session/preview-create"})]
        );

        let concat = parse_rpc_request_batch(br#"[{"id":"4"}]{"id":"5"}[{"id":"6"}]"#).unwrap();
        assert_eq!(
            concat,
            vec![json!({"id": "4"}), json!({"id": "5"}), json!({"id": "6"})]
        );

        assert_eq!(parse_rpc_request_batch(br#"[{"id":"broken""#), None);
        assert_eq!(parse_rpc_request_batch(br#""unexpected-scalar""#), None);
    }

    struct MockRpcSyncPort;
    impl DataPlaneSyncPort for MockRpcSyncPort {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                payload: None,
                server_version: None,
            })
        }

        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }

        fn control_machine_agents_with_capabilities(
            &self,
            _: &WorkspaceId,
            _: Value,
            _: &[&str],
        ) -> PortResult<Value> {
            Ok(json!({ "ok": true }))
        }
    }

    struct NoopSink;
    impl DataPlanePushSink for NoopSink {
        fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {}
        fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
    }

    struct MockRpcGateway {
        poll_count: AtomicUsize,
        replies: Mutex<Vec<Value>>,
        reply_tx: watch::Sender<usize>,
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn agent_poll_handles_idle_long_polls_probe_saturation_and_single_object_rpc_without_dropping()
     {
        let (reply_tx, mut reply_rx) = watch::channel(0usize);
        let gw = Arc::new(MockRpcGateway {
            poll_count: AtomicUsize::new(0),
            replies: Mutex::new(Vec::new()),
            reply_tx,
        });
        let app = Router::new()
            .route(
                "/gw/ds/lody/{stream_id}",
                put(|| async { (StatusCode::CREATED, [("Stream-Next-Offset", "0")]) })
                    .get(
                        |State(st): State<Arc<MockRpcGateway>>,
                         Query(q): Query<BTreeMap<String, String>>| async move {
                            let n = st.poll_count.fetch_add(1, Ordering::SeqCst);
                            let cur_off = q.get("offset").map(String::as_str).unwrap_or("-1");
                            match n {
                                // 1. Empty 204 long-poll idle timeout WITHOUT Stream-Next-Offset.
                                0 => StatusCode::NO_CONTENT.into_response(),
                                // 2. Empty 304 long-poll idle timeout WITH trimmed Stream-Next-Offset.
                                1 => (StatusCode::NOT_MODIFIED, [("Stream-Next-Offset", " 0 ")])
                                    .into_response(),
                                // 3. Malformed payload MUST NOT advance offset (cur_off must still be "0").
                                2 => {
                                    assert_eq!(cur_off, "0");
                                    (
                                        StatusCode::OK,
                                        [("Stream-Next-Offset", "bad-skip")],
                                        r#"{"id":"truncated"#,
                                    )
                                        .into_response()
                                }
                                4 => {
                                    assert_eq!(cur_off, "1");
                                    let requests = ["session/cancel", "session/steer", "session/withdraw-input", "session/terminate", "session/edit-and-resend"].map(|method| json!({
                                        "id": method, "method": method,
                                        "jsonrpc":"2.0", "rpcVersion":"1", "machineId":"m_test", "workspaceId":"ws_test",
                                        "params":{"sessionId":"sess_1", "userId":"u_test", "requesterSessionId":"sess_1"},
                                        "expiresAt":1_800_000_060_000u64, "replyTo":"ws_test:rpc:res:control"
                                    }));
                                    (StatusCode::OK, [("Stream-Next-Offset","2")], Json(requests)).into_response()
                                }
                                // 4. Same request resent cleanly at cur_off == "0" as a single raw JSON object (fake-cloud POST style).
                                _ => {
                                    assert_eq!(cur_off, "0");
                                    let cmd = json!({
                                        "id": "rpc-after-cold-start",
                                        "jsonrpc": "2.0",
                                        "rpcVersion": "1",
                                        "machineId": "m_test",
                                        "workspaceId": "ws_test",
                                        "method": "session/preview-create",
                                        "params": {
                                            "sessionId": "sess_1",
                                            "requestedByUserId": "u_test"
                                        },
                                        "expiresAt": 1_800_000_060_000u64,
                                        "replyTo": "ws_test:rpc:res:preview",
                                    });
                                    (
                                        StatusCode::OK,
                                        [("Stream-Next-Offset", "1")],
                                        cmd.to_string(),
                                    )
                                        .into_response()
                                }
                            }
                        },
                    )
                    .post(
                        |State(st): State<Arc<MockRpcGateway>>, Json(body): Json<Value>| async move {
                            let len = {
                                let mut replies = st.replies.lock();
                                replies.push(body);
                                replies.len()
                            };
                            if st.reply_tx.send(len).is_err() {
                                return StatusCode::GONE;
                            }
                            StatusCode::NO_CONTENT
                        },
                    ),
            )
            .with_state(Arc::clone(&gw));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let gw_origin = format!("http://{addr}");
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let cfg = CloudSessionConfig {
            auth_base_url: gw_origin.clone(),
            convex_base_url: gw_origin.clone(),
            api_base_url: gw_origin.clone(),
            ws_enabled: false,
            credentials: CloudCredentials {
                token: "tok_test".to_string(),
                user_id: Some("u_test".to_string()),
                machine_id: Some("m_test".to_string()),
                machine_name: None,
            },
            network: BackendNetworkPolicy::default(),
        };
        let sync_port = Arc::new(MockRpcSyncPort);
        let clock = Arc::new(VirtualClock::new(1_800_000_000_000));
        let notifier: RoomChangedNotifier = Arc::new(|_, _| {});
        let convex = Arc::new(ConvexAsyncClient::new(cfg.clone()).unwrap());
        let streams = StreamsHttpClient::new(&cfg.network).unwrap();
        let root_cancel = CancellationToken::new();
        let coord = Arc::new(CloudCoordinator::new(
            RemoteSyncContext {
                host_type: lody_ports::MachineHostType::User,
                session_control: None,
                on_workspace_access_revoked: None,
                preview_control: Some(Arc::new(|ws, method, params| {
                    Ok(json!({
                        "type": format!("{method}_response"),
                        "workspaceId": ws.0,
                        "sessionId": params["sessionId"],
                        "success": false,
                        "error": "user_confirmation_required",
                    }))
                })),
                provider_check: None,
                code_collab_rpc: None,
                code_collab_streams_auth: None,
                data_dir: PathBuf::from("/nonexistent-agent-rpc-test"),
                machine_id: "m_test".to_string(),
                default_machine_name: "TestHost".to_string(),
                cli_version: "0.0.0-test".to_string(),
                os: "macos".to_string(),
                bootstrap: RemoteCatalogBootstrap {
                    user_id: "u_test".to_string(),
                    machine_name: None,
                    workspaces: Vec::new(),
                },
                sync_port: Arc::clone(&sync_port) as Arc<dyn DataPlaneSyncPort>,
                local_push_sink: Arc::new(NoopSink),
                room_changed_notifier: notifier,
                machine_monitor_sampler: None,
                clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
                ids: Arc::new(SequentialIdGenerator::new(1)),
            },
            CloudSessionRuntime::new(
                convex,
                cfg,
                None,
                None,
                PathBuf::from("/nonexistent-agent-rpc-test"),
            ),
            streams,
            Arc::new(crate::fake_rooms::FakeRooms::default()),
            root_cancel.clone(),
        ));
        let link = WorkspaceCloudLink::new(
            "ws_test",
            TokenSnapshot {
                token: SecretString::new("tok_test".to_string()),
                gateway_base_url: format!("{gw_origin}/gw"),
                generation: 1,
                exp_ms: 9_999_999_999_999,
            },
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            &root_cancel,
            &crate::fake_rooms::FakeRooms::default(),
            crate::cloud_link::no_refresher(),
        );
        let probes = Arc::new(tokio::sync::Semaphore::new(6));
        // Exhaust all 6 ACP probe permits to prove preview RPC no longer contends on `probes`.
        let _held_probes = probes.acquire_many(6).await.unwrap();
        let mut logins = super::super::provider::Logins::default();
        let mut receiver = Receiver::default();

        // Poll 1: 204 without Stream-Next-Offset must succeed immediately (`Ok`, not `RetryBackoff`).
        let mut reconnect_rx = link.subscribe_reconnect();
        assert!(matches!(
            coord
                .agent_poll(
                    &link,
                    &probes,
                    &mut logins,
                    &mut receiver,
                    &mut reconnect_rx
                )
                .await,
            AgentPollOutcome::Ok
        ));
        assert_eq!(receiver.offset.as_deref(), Some("-1"));

        // Poll 2: 304 with trimmed Stream-Next-Offset advances cleanly (`Ok`, not `RetryBackoff`).
        let mut reconnect_rx = link.subscribe_reconnect();
        assert!(matches!(
            coord
                .agent_poll(
                    &link,
                    &probes,
                    &mut logins,
                    &mut receiver,
                    &mut reconnect_rx
                )
                .await,
            AgentPollOutcome::Ok
        ));
        assert_eq!(receiver.offset.as_deref(), Some("0"));

        // Poll 3: Malformed JSON returns RetryBackoff AND keeps offset == "0" without dropping.
        assert!(matches!(
            coord
                .agent_poll(
                    &link,
                    &probes,
                    &mut logins,
                    &mut receiver,
                    &mut reconnect_rx
                )
                .await,
            AgentPollOutcome::RetryBackoff
        ));
        assert_eq!(receiver.offset.as_deref(), Some("0"));

        // Advance mock clock past 10s cold-start gap; expiresAt stays within 60s window.
        clock.advance_ms(12_000);

        // Poll 4: Single raw JSON object dispatches preview RPC even while `probes` are exhausted.
        assert!(matches!(
            coord
                .agent_poll(
                    &link,
                    &probes,
                    &mut logins,
                    &mut receiver,
                    &mut reconnect_rx
                )
                .await,
            AgentPollOutcome::Ok
        ));
        assert_eq!(receiver.offset.as_deref(), Some("1"));

        tokio::time::timeout(Duration::from_secs(5), reply_rx.wait_for(|&n| n >= 1))
            .await
            .expect("timed out waiting for preview reply")
            .expect("reply watch open");

        let replies = gw.replies.lock().clone();
        assert_eq!(replies.len(), 1);
        assert_eq!(replies[0]["id"], "rpc-after-cold-start");
        assert_eq!(replies[0]["result"]["error"], "user_confirmation_required");

        let mut reconnect_rx = link.subscribe_reconnect();
        assert!(matches!(
            coord
                .agent_poll(
                    &link,
                    &probes,
                    &mut logins,
                    &mut receiver,
                    &mut reconnect_rx
                )
                .await,
            AgentPollOutcome::Ok
        ));
        let responses = gw.replies.lock().clone();
        assert_eq!(responses.len(), 6);
        for method in [
            "session/cancel",
            "session/steer",
            "session/withdraw-input",
            "session/terminate",
            "session/edit-and-resend",
        ] {
            let reply = responses.iter().find(|r| r["id"] == method).unwrap();
            assert_eq!(reply["error"]["code"], "method_unavailable");
            assert!(reply.get("result").is_none());
        }
        root_cancel.cancel();
        server.abort();
    }

    #[test]
    fn response_target_admits_safe_machine_rpcs_with_bounded_deadline() {
        let now = 1_760_000_000_000u64;
        for method in [
            "local-project/control",
            "local-project/git-state",
            "local-project/list-branches",
            "project/probe-local-member",
            "machine/pi-extensions",
            "session/live-status",
            "machine/provider-rate-limits-refresh",
            "file/list-dir",
            "file/preview",
            "file/download-chunk",
            "code-collab/open-current-diff",
            "code-collab/open-all-changes-diff",
            "code-collab/open-turn-diff",
            "session/preview-create",
            "machine/bug-report",
            "machine/restart",
            "machine/upgrade",
            "machine/automation-control",
            "session/automation-control",
            "session/dispatch-turn",
            "session/fork",
            "session/generate-title",
            "session/goal",
            "code-collab/search-files",
            "code-collab/list-dir",
            "code-collab/check-paths",
            "code-collab/open-diff-manifest",
            "code-collab/read-blob",
            "code-collab/open-text",
            "code-collab/refresh-text",
            "code-collab/save-text",
            "code-collab/init-directory",
            "machine/acp-capabilities-refresh-cancel",
        ] {
            let max_ttl = if matches!(method, "local-project/control" | "session/preview-create") {
                300_000
            } else {
                120_000
            };
            let ok = json!({
                "jsonrpc": "2.0",
                "rpcVersion": "1",
                "id": "req-safe",
                "method": method,
                "machineId": "m_1",
                "workspaceId": "ws_1",
                "expiresAt": now + max_ttl,
                "replyTo": "ws_1:rpc:res:client-a",
            });
            assert_eq!(
                response_target(&ok, "ws_1", "m_1", now),
                Some("ws_1:rpc:res:client-a"),
                "{method} within max TTL should be admitted"
            );
            let over = json!({
                "jsonrpc": "2.0",
                "rpcVersion": "1",
                "id": "req-safe",
                "method": method,
                "machineId": "m_1",
                "workspaceId": "ws_1",
                "expiresAt": now + max_ttl + 1,
                "replyTo": "ws_1:rpc:res:client-a",
            });
            assert_eq!(
                response_target(&over, "ws_1", "m_1", now),
                None,
                "{method} past max TTL should be dropped"
            );
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn agent_poll_replies_method_unavailable_cancels_refresh_and_routes_dispatch_turn() {
        struct OwnedSessionSyncPort;
        impl DataPlaneSyncPort for OwnedSessionSyncPort {
            fn export_room_delta(
                &self,
                _: &WorkspaceId,
                _: &DataPlaneRoom,
                _: Option<&str>,
            ) -> PortResult<DataPlaneSyncResult> {
                Ok(DataPlaneSyncResult {
                    payload: None,
                    server_version: None,
                })
            }

            fn import_room_delta(
                &self,
                _: &WorkspaceId,
                _: &DataPlaneRoom,
                _: DataPlaneDelta,
            ) -> PortResult<Option<String>> {
                Ok(None)
            }

            fn control_machine_agents_with_capabilities(
                &self,
                _: &WorkspaceId,
                _: Value,
                _: &[&str],
            ) -> PortResult<Value> {
                Ok(json!({ "ok": true }))
            }

            fn read_session_meta_entry(
                &self,
                _: &WorkspaceId,
                sid: &str,
            ) -> PortResult<Option<lody_ports::LoroMetaSessionInfo>> {
                Ok((sid == "sess_owned").then(|| {
                    serde_json::from_value(json!({
                        "sessionId": sid,
                        "machineId": "m_test",
                        "ownerUserId": "u_test",
                        "cliType": "acp",
                        "agentType": "codex",
                        "isArchived": false,
                        "isDeleted": false,
                    }))
                    .unwrap()
                }))
            }
        }

        let (reply_tx, mut reply_rx) = watch::channel(0usize);
        let gw = Arc::new(MockRpcGateway {
            poll_count: AtomicUsize::new(0),
            replies: Mutex::new(Vec::new()),
            reply_tx,
        });
        let now = 1_800_000_000_000u64;
        let app = Router::new()
            .route(
                "/gw/ds/lody/{stream_id}",
                put(|| async { (StatusCode::CREATED, [("Stream-Next-Offset", "0")]) })
                    .get(move || async move {
                        let batch = json!([
                            {
                                "id": "unknown-valid",
                                "method": "session/does-not-exist",
                                "jsonrpc": "2.0",
                                "rpcVersion": "1",
                                "machineId": "m_test",
                                "workspaceId": "ws_test",
                                "expiresAt": now + 60_000,
                                "replyTo": "ws_test:rpc:res:c1"
                            },
                            {
                                "id": "unknown-expired",
                                "method": "session/does-not-exist",
                                "jsonrpc": "2.0",
                                "rpcVersion": "1",
                                "machineId": "m_test",
                                "workspaceId": "ws_test",
                                "expiresAt": now - 1,
                                "replyTo": "ws_test:rpc:res:c1"
                            },
                            {
                                "id": "unknown-wrong-machine",
                                "method": "session/does-not-exist",
                                "jsonrpc": "2.0",
                                "rpcVersion": "1",
                                "machineId": "m_other",
                                "workspaceId": "ws_test",
                                "expiresAt": now + 60_000,
                                "replyTo": "ws_test:rpc:res:c1"
                            },
                            {
                                "id": "cancel-refresh",
                                "method": "machine/acp-capabilities-refresh-cancel",
                                "jsonrpc": "2.0",
                                "rpcVersion": "1",
                                "machineId": "m_test",
                                "workspaceId": "ws_test",
                                "params": { "requestId": "refresh-in-flight" },
                                "expiresAt": now + 60_000,
                                "replyTo": "ws_test:rpc:res:c1"
                            },
                            {
                                "id": "dispatch-ok",
                                "method": "session/dispatch-turn",
                                "jsonrpc": "2.0",
                                "rpcVersion": "1",
                                "machineId": "m_test",
                                "workspaceId": "ws_test",
                                "params": {
                                    "sessionId": "sess_owned",
                                    "userTurnId": "turn_1",
                                    "userId": "u_test",
                                    "timestamp": "2026-12-23T00:00:00Z",
                                    "inputConfig": { "prompt": "hi" }
                                },
                                "expiresAt": now + 60_000,
                                "replyTo": "ws_test:rpc:res:c1"
                            },
                            {
                                "id": "dispatch-wrong-user",
                                "method": "session/dispatch-turn",
                                "jsonrpc": "2.0",
                                "rpcVersion": "1",
                                "machineId": "m_test",
                                "workspaceId": "ws_test",
                                "params": {
                                    "sessionId": "sess_owned",
                                    "userTurnId": "turn_2",
                                    "userId": "u_other",
                                    "timestamp": "2026-12-23T00:00:00Z",
                                    "inputConfig": { "prompt": "hi" }
                                },
                                "expiresAt": now + 60_000,
                                "replyTo": "ws_test:rpc:res:c1"
                            }
                        ]);
                        (StatusCode::OK, [("Stream-Next-Offset", "1")], Json(batch)).into_response()
                    })
                    .post(
                        |State(st): State<Arc<MockRpcGateway>>, Json(body): Json<Value>| async move {
                            let len = {
                                let mut replies = st.replies.lock();
                                replies.push(body);
                                replies.len()
                            };
                            if st.reply_tx.send(len).is_err() {
                                return StatusCode::GONE;
                            }
                            StatusCode::NO_CONTENT
                        },
                    ),
            )
            .with_state(Arc::clone(&gw));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let gw_origin = format!("http://{addr}");
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let cfg = CloudSessionConfig {
            auth_base_url: gw_origin.clone(),
            convex_base_url: gw_origin.clone(),
            api_base_url: gw_origin.clone(),
            ws_enabled: false,
            credentials: CloudCredentials {
                token: "tok_test".to_string(),
                user_id: Some("u_test".to_string()),
                machine_id: Some("m_test".to_string()),
                machine_name: None,
            },
            network: BackendNetworkPolicy::default(),
        };
        let sync_port = Arc::new(OwnedSessionSyncPort);
        let clock = Arc::new(VirtualClock::new(now));
        let notifier: RoomChangedNotifier = Arc::new(|_, _| {});
        let convex = Arc::new(ConvexAsyncClient::new(cfg.clone()).unwrap());
        let streams = StreamsHttpClient::new(&cfg.network).unwrap();
        let root_cancel = CancellationToken::new();
        let dispatched = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
        let dispatched_cb = Arc::clone(&dispatched);
        let coord = Arc::new(CloudCoordinator::new(
            RemoteSyncContext {
                host_type: lody_ports::MachineHostType::User,
                session_control: Some(Arc::new(move |_, _, method, params| {
                    dispatched_cb.lock().push((method.to_owned(), params));
                    Ok(json!({ "accepted": true, "disposition": "accepted" }))
                })),
                on_workspace_access_revoked: None,
                preview_control: None,
                provider_check: None,
                code_collab_rpc: None,
                code_collab_streams_auth: None,
                data_dir: PathBuf::from("/nonexistent-agent-rpc-test"),
                machine_id: "m_test".to_string(),
                default_machine_name: "TestHost".to_string(),
                cli_version: "0.0.0-test".to_string(),
                os: "macos".to_string(),
                bootstrap: RemoteCatalogBootstrap {
                    user_id: "u_test".to_string(),
                    machine_name: None,
                    workspaces: Vec::new(),
                },
                sync_port: Arc::clone(&sync_port) as Arc<dyn DataPlaneSyncPort>,
                local_push_sink: Arc::new(NoopSink),
                room_changed_notifier: notifier,
                machine_monitor_sampler: None,
                clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
                ids: Arc::new(SequentialIdGenerator::new(1)),
            },
            CloudSessionRuntime::new(
                convex,
                cfg,
                None,
                None,
                PathBuf::from("/nonexistent-agent-rpc-test"),
            ),
            streams,
            Arc::new(crate::fake_rooms::FakeRooms::default()),
            root_cancel.clone(),
        ));
        let link = WorkspaceCloudLink::new(
            "ws_test",
            TokenSnapshot {
                token: SecretString::new("tok_test".to_string()),
                gateway_base_url: format!("{gw_origin}/gw"),
                generation: 1,
                exp_ms: 9_999_999_999_999,
            },
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            &root_cancel,
            &crate::fake_rooms::FakeRooms::default(),
            crate::cloud_link::no_refresher(),
        );
        let probes = Arc::new(tokio::sync::Semaphore::new(6));
        let mut logins = super::super::provider::Logins::default();
        let mut receiver = Receiver::default();
        let refresh_token = Arc::new(CancellationToken::new());
        receiver
            .refresh_cancels
            .lock()
            .insert("refresh-in-flight".to_owned(), Arc::clone(&refresh_token));

        let mut reconnect_rx = link.subscribe_reconnect();
        assert!(matches!(
            coord
                .agent_poll(
                    &link,
                    &probes,
                    &mut logins,
                    &mut receiver,
                    &mut reconnect_rx
                )
                .await,
            AgentPollOutcome::Ok
        ));
        tokio::time::timeout(Duration::from_secs(5), reply_rx.wait_for(|&n| n >= 3))
            .await
            .expect("timed out waiting for replies")
            .expect("reply watch open");

        assert!(
            refresh_token.is_cancelled(),
            "cancel request must abort matching refresh token"
        );
        assert!(receiver.refresh_cancels.lock().is_empty());

        let replies = gw.replies.lock().clone();
        assert_eq!(replies.len(), 3, "unexpected extra replies: {replies:?}");
        let unknown = replies.iter().find(|r| r["id"] == "unknown-valid").unwrap();
        assert_eq!(unknown["error"]["code"], "method_unavailable");
        assert!(replies.iter().all(|r| r["id"] != "unknown-expired"));
        assert!(replies.iter().all(|r| r["id"] != "unknown-wrong-machine"));
        assert!(replies.iter().all(|r| r["id"] != "cancel-refresh"));

        let dispatch_ok = replies.iter().find(|r| r["id"] == "dispatch-ok").unwrap();
        assert_eq!(dispatch_ok["result"]["accepted"], true);
        let dispatch_wrong = replies
            .iter()
            .find(|r| r["id"] == "dispatch-wrong-user")
            .unwrap();
        assert_eq!(dispatch_wrong["error"]["code"], "request_failed");
        let calls = dispatched.lock();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "session/dispatch-turn");
        assert_eq!(calls[0].1["userId"], "u_test");

        root_cancel.cancel();
        server.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn item57_reconnect_during_agent_rpc_batch_completes_all_requests_and_repolls_immediately()
     {
        struct OwnedSessionSyncPort;
        impl DataPlaneSyncPort for OwnedSessionSyncPort {
            fn export_room_delta(
                &self,
                _: &WorkspaceId,
                _: &DataPlaneRoom,
                _: Option<&str>,
            ) -> PortResult<DataPlaneSyncResult> {
                Ok(DataPlaneSyncResult {
                    payload: None,
                    server_version: None,
                })
            }

            fn import_room_delta(
                &self,
                _: &WorkspaceId,
                _: &DataPlaneRoom,
                _: DataPlaneDelta,
            ) -> PortResult<Option<String>> {
                Ok(None)
            }

            fn control_machine_agents_with_capabilities(
                &self,
                _: &WorkspaceId,
                _: Value,
                _: &[&str],
            ) -> PortResult<Value> {
                Ok(json!({ "ok": true }))
            }

            fn read_session_meta_entry(
                &self,
                _: &WorkspaceId,
                sid: &str,
            ) -> PortResult<Option<lody_ports::LoroMetaSessionInfo>> {
                Ok((sid == "sess_owned").then(|| {
                    serde_json::from_value(json!({
                        "sessionId": sid,
                        "machineId": "m_test",
                        "ownerUserId": "u_test",
                        "cliType": "acp",
                        "agentType": "codex",
                        "isArchived": false,
                        "isDeleted": false,
                    }))
                    .unwrap()
                }))
            }
        }

        struct BatchGatewayState {
            now: u64,
            poll_offsets: Mutex<Vec<String>>,
            poll_count_tx: watch::Sender<usize>,
            req1_post_entered_tx: watch::Sender<bool>,
            req1_post_release: Arc<tokio::sync::Notify>,
            poll2_hold: Arc<tokio::sync::Notify>,
            replies: Mutex<Vec<Value>>,
            reply_tx: watch::Sender<usize>,
        }

        let now = 1_800_000_000_000u64;
        let (poll_count_tx, mut poll_count_rx) = watch::channel(0usize);
        let (req1_post_entered_tx, mut req1_post_entered_rx) = watch::channel(false);
        let req1_post_release = Arc::new(tokio::sync::Notify::new());
        let poll2_hold = Arc::new(tokio::sync::Notify::new());
        let (reply_tx, mut reply_rx) = watch::channel(0usize);
        let gw = Arc::new(BatchGatewayState {
            now,
            poll_offsets: Mutex::new(Vec::new()),
            poll_count_tx,
            req1_post_entered_tx,
            req1_post_release: Arc::clone(&req1_post_release),
            poll2_hold: Arc::clone(&poll2_hold),
            replies: Mutex::new(Vec::new()),
            reply_tx,
        });

        let app = Router::new()
            .route(
                "/gw/ds/lody/{stream_id}",
                put(|| async { (StatusCode::CREATED, [("Stream-Next-Offset", "0")]) })
                    .get(
                        |State(st): State<Arc<BatchGatewayState>>,
                         Query(params): Query<BTreeMap<String, String>>| async move {
                            let offset = params.get("offset").cloned().unwrap_or_default();
                            let count = {
                                let mut offsets = st.poll_offsets.lock();
                                offsets.push(offset);
                                offsets.len()
                            };
                            st.poll_count_tx.send_modify(|v| *v = count);
                            if count == 1 {
                                let batch = json!([
                                    {
                                        "id": "req-batch-1",
                                        "method": "machine/ping",
                                        "jsonrpc": "2.0",
                                        "rpcVersion": "1",
                                        "machineId": "m_test",
                                        "workspaceId": "ws_test",
                                        "params": { "requestId": "ping-1" },
                                        "expiresAt": st.now + 60_000,
                                        "replyTo": "ws_test:rpc:res:c1"
                                    },
                                    {
                                        "id": "req-batch-2",
                                        "method": "session/dispatch-turn",
                                        "jsonrpc": "2.0",
                                        "rpcVersion": "1",
                                        "machineId": "m_test",
                                        "workspaceId": "ws_test",
                                        "params": {
                                            "sessionId": "sess_owned",
                                            "userTurnId": "turn-batch-2",
                                            "userId": "u_test",
                                            "timestamp": "2027-01-02T00:00:00Z",
                                            "inputConfig": { "prompt": "second request in batch" }
                                        },
                                        "expiresAt": st.now + 60_000,
                                        "replyTo": "ws_test:rpc:res:c1"
                                    }
                                ]);
                                (StatusCode::OK, [("Stream-Next-Offset", "1")], Json(batch))
                                    .into_response()
                            } else if count == 2 {
                                // Simulate an idle/stalled long-poll until cancelled or released.
                                st.poll2_hold.notified().await;
                                (StatusCode::NO_CONTENT, [("Stream-Next-Offset", "1")])
                                    .into_response()
                            } else {
                                (StatusCode::NO_CONTENT, [("Stream-Next-Offset", "1")])
                                    .into_response()
                            }
                        },
                    )
                    .post(
                        |State(st): State<Arc<BatchGatewayState>>, Json(body): Json<Value>| async move {
                            if body.get("id").and_then(Value::as_str) == Some("req-batch-1") {
                                st.req1_post_entered_tx.send_modify(|v| *v = true);
                                st.req1_post_release.notified().await;
                            }
                            let len = {
                                let mut replies = st.replies.lock();
                                replies.push(body);
                                replies.len()
                            };
                            st.reply_tx.send_modify(|v| *v = len);
                            StatusCode::NO_CONTENT
                        },
                    ),
            )
            .with_state(Arc::clone(&gw));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let gw_origin = format!("http://{addr}");
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let cfg = CloudSessionConfig {
            auth_base_url: gw_origin.clone(),
            convex_base_url: gw_origin.clone(),
            api_base_url: gw_origin.clone(),
            ws_enabled: false,
            credentials: CloudCredentials {
                token: "tok_test".to_string(),
                user_id: Some("u_test".to_string()),
                machine_id: Some("m_test".to_string()),
                machine_name: None,
            },
            network: BackendNetworkPolicy::default(),
        };
        let sync_port = Arc::new(OwnedSessionSyncPort);
        let clock = Arc::new(VirtualClock::new(now));
        let notifier: RoomChangedNotifier = Arc::new(|_, _| {});
        let convex = Arc::new(ConvexAsyncClient::new(cfg.clone()).unwrap());
        let streams = StreamsHttpClient::new(&cfg.network).unwrap();
        let root_cancel = CancellationToken::new();
        let dispatched = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
        let dispatched_cb = Arc::clone(&dispatched);
        let coord = Arc::new(CloudCoordinator::new(
            RemoteSyncContext {
                host_type: lody_ports::MachineHostType::User,
                session_control: Some(Arc::new(move |_, _, method, params| {
                    dispatched_cb.lock().push((method.to_owned(), params));
                    Ok(json!({ "accepted": true, "disposition": "accepted" }))
                })),
                on_workspace_access_revoked: None,
                preview_control: None,
                provider_check: None,
                code_collab_rpc: None,
                code_collab_streams_auth: None,
                data_dir: PathBuf::from("/nonexistent-agent-rpc-reconnect-test"),
                machine_id: "m_test".to_string(),
                default_machine_name: "TestHost".to_string(),
                cli_version: "0.0.0-test".to_string(),
                os: "macos".to_string(),
                bootstrap: RemoteCatalogBootstrap {
                    user_id: "u_test".to_string(),
                    machine_name: None,
                    workspaces: Vec::new(),
                },
                sync_port: Arc::clone(&sync_port) as Arc<dyn DataPlaneSyncPort>,
                local_push_sink: Arc::new(NoopSink),
                room_changed_notifier: notifier,
                machine_monitor_sampler: None,
                clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
                ids: Arc::new(SequentialIdGenerator::new(1)),
            },
            CloudSessionRuntime::new(
                convex,
                cfg,
                None,
                None,
                PathBuf::from("/nonexistent-agent-rpc-reconnect-test"),
            ),
            streams,
            Arc::new(crate::fake_rooms::FakeRooms::default()),
            root_cancel.clone(),
        ));
        let link = WorkspaceCloudLink::new(
            "ws_test",
            TokenSnapshot {
                token: SecretString::new("tok_test".to_string()),
                gateway_base_url: format!("{gw_origin}/gw"),
                generation: 1,
                exp_ms: 9_999_999_999_999,
            },
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            &root_cancel,
            &crate::fake_rooms::FakeRooms::default(),
            crate::cloud_link::no_refresher(),
        );

        coord.spawn_agent_rpc(Arc::clone(&link));

        // 1. Wait until req-batch-1 is halfway through inline processing (`send_provider_result`).
        tokio::time::timeout(
            Duration::from_secs(5),
            req1_post_entered_rx.wait_for(|&entered| entered),
        )
        .await
        .expect("timed out waiting for req-batch-1 processing")
        .expect("req1 watch open");

        // 2. Fire reconnect mid-batch! Must NOT abort req-batch-1 or drop req-batch-2.
        link.notify_reconnect();
        // Yield several times so any unsafe top-level select! would immediately drop agent_poll.
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        // Release req-batch-1's reply POST so the batch can finish.
        req1_post_release.notify_one();

        // 3. Both requests in the batch must complete and send replies, and poll #2 at offset=1
        // must follow immediately.
        tokio::time::timeout(Duration::from_secs(5), reply_rx.wait_for(|&n| n >= 2))
            .await
            .expect("both batch requests must produce replies even when reconnect fires mid-batch")
            .expect("reply watch open");
        tokio::time::timeout(Duration::from_secs(5), poll_count_rx.wait_for(|&n| n >= 2))
            .await
            .expect("agent_rpc must immediately re-poll at offset=1 after finishing batch")
            .expect("poll watch open");

        let replies = gw.replies.lock().clone();
        assert_eq!(
            replies.iter().filter(|r| r["id"] == "req-batch-1").count(),
            1,
            "req-batch-1 must receive exactly one reply: {replies:?}"
        );
        assert_eq!(
            replies.iter().filter(|r| r["id"] == "req-batch-2").count(),
            1,
            "req-batch-2 must receive exactly one reply: {replies:?}"
        );
        let calls = dispatched.lock().clone();
        assert_eq!(
            calls.len(),
            1,
            "req-batch-2 (session/dispatch-turn) must execute exactly once: {calls:?}"
        );
        assert_eq!(calls[0].0, "session/dispatch-turn");
        assert_eq!(calls[0].1["userTurnId"], "turn-batch-2");
        let offsets = gw.poll_offsets.lock().clone();
        assert!(
            offsets.len() >= 2 && offsets[0] == "-1" && offsets[1] == "1",
            "expected poll sequence ['-1', '1', ...], got {offsets:?}"
        );

        // 4. While poll #2 is hanging in idle long-poll, reconnect MUST immediately break the
        // network wait and issue poll #3 without waiting for the 65s timeout.
        link.notify_reconnect();
        tokio::time::timeout(Duration::from_secs(5), poll_count_rx.wait_for(|&n| n >= 3))
            .await
            .expect("reconnect during idle long-poll must immediately trigger poll #3")
            .expect("poll watch open");

        poll2_hold.notify_one();
        link.shutdown();
        link.wait_closed().await;
        root_cancel.cancel();
        server.abort();
    }
}
