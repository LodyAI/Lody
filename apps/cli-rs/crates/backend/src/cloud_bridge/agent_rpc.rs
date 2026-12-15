//! Ordinary workspaces use the existing workspace-scoped JSON RPC streams.
//! Configuration content travels in sealed prepare/execute exchanges.
use super::{CloudCoordinator, DataPlaneRoom, WorkspaceCloudLink, WorkspaceId};
use crate::loro_streams::durable_stream_url;
use lody_core::e2ee::rpc_secret::{
    RPC_SECRET_AGENT_CONFIG_MAX_SEALED_CHARS as LIMIT, RpcSecretPublicKeyV2, RpcSecretRecipientV2,
    agent_config_exchange_context, encrypt_rpc_secret_v2_with_max_chars,
};
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::Arc, time::Duration};
use zeroize::Zeroizing;

const METHOD: &str = "machine/agent-config";
#[derive(Default)]
struct Receiver {
    offset: Option<String>,
    open: Exchanges,
    seen: BTreeMap<String, u64>,
    wake: Arc<tokio::sync::Notify>,
}
type Exchanges = BTreeMap<String, (u64, RpcSecretRecipientV2)>;

fn response_target<'a>(req: &'a Value, ws: &str, mid: &str, now: u64) -> Option<&'a str> {
    let expires = req["expiresAt"].as_u64()?;
    if !matches!(
        req["method"].as_str()?,
        METHOD
            | "machine/preview-control"
            | "session/preview-create"
            | "session/preview-status"
            | "session/preview-revoke"
            | "machine/status"
            | "machine/acp-binary-status"
            | "machine/acp-binary-install"
            | "machine/acp-authenticate"
            | "machine/acp-capabilities-refresh"
    ) || req["jsonrpc"] != "2.0"
        || req["rpcVersion"] != "1"
        || req["machineId"] != mid
        || req["workspaceId"] != ws
        || req["id"].as_str()?.len() > 256
        || expires <= now
        || expires
            > now
                + if matches!(
                    req["method"].as_str(),
                    Some(
                        "machine/acp-capabilities-refresh"
                            | "machine/acp-binary-install"
                            | "machine/acp-authenticate"
                    )
                ) {
                    3_600_000
                } else {
                    120_000
                }
    {
        return None;
    }
    let reply = req["replyTo"].as_str()?;
    let prefix = format!("{ws}:rpc:res");
    let suffix = reply.strip_prefix(&prefix)?;
    if !suffix.is_empty()
        && !suffix.strip_prefix(':').is_some_and(|s| {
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
            "previewControl",
            "previewStopProcess",
        ],
        (true, false) => &[
            "machineAgentConfig",
            "machineDiskStatus",
            "rpcSecretV2",
            "providerSetup",
        ],
        (false, true) => &[
            "machineAgentConfig",
            "machineDiskStatus",
            "rpcSecretV2",
            "previewControl",
            "previewStopProcess",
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
    RetryBackoff,
    StopForbidden,
}

impl CloudCoordinator {
    pub(super) fn published_agent_capabilities(&self) -> &'static [&'static str] {
        published_agent_capabilities_for(
            self.ctx.provider_check.is_some(),
            self.ctx.preview_control.is_some(),
        )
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
            self.push_room_delta(ws, room).await;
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
                    let params = json!({"configId":job["id"],"force":true});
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
                        v=tokio::time::timeout(Duration::from_secs(180),task)=>v.ok().and_then(Result::ok).and_then(Result::ok)
                    };
                    let failure_code = outcome.as_ref().and_then(|v| v["failureCode"].as_str());
                    let status = match outcome.as_ref() {
                        Some(v) if v["authRequired"] == true => "awaiting-auth",
                        Some(v)
                            if v["success"] == true
                                && !v["capability"]["configOptions"].as_array().is_some_and(
                                    |opts| {
                                        opts.iter().any(|o| {
                                            o["category"] == "model"
                                                && o["type"] == "select"
                                                && o["options"].as_array().is_none_or(Vec::is_empty)
                                        })
                                    },
                                ) =>
                        {
                            "verified"
                        }
                        _ => "failed",
                    };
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
                let plain = Zeroizing::new(
                    recipient
                        .decrypt_with_max_chars(&envelope, &context("operation")?, LIMIT)
                        .ok()?,
                );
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
                    self.push_room_delta(ws, room).await;
                }
                let sealed = encrypt_rpc_secret_v2_with_max_chars(
                    &reply,
                    &outcome.to_string(),
                    &context("outcome")?,
                    LIMIT,
                )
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
            seen,
            wake,
        } = receiver;
        if offset.is_none() {
            let Ok(made) = client
                .put(&stream)
                .bearer_auth(token)
                .header("Content-Type", "application/json")
                .header("Stream-TTL", "86400")
                .send()
                .await
            else {
                return AgentPollOutcome::RetryBackoff;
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
            let caps = self.published_agent_capabilities();
            if !matches!(
                tokio::task::spawn_blocking(move || {
                    sync.control_machine_agents_with_capabilities(
                        &workspace,
                        json!({"action":"list"}),
                        caps,
                    )
                })
                .await,
                Ok(Ok(_))
            ) {
                return AgentPollOutcome::RetryBackoff;
            }
            *offset = Some("-1".into());
            wake.notify_one();
            self.push_room_delta(ws, DataPlaneRoom::Meta).await;
            self.push_room_delta(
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
        let Ok(mut res) = client
            .get(format!(
                "{stream}?offset={}&live=long-poll",
                lody_ports::encode_uri_component(cur_offset)
            ))
            .timeout(Duration::from_secs(65))
            .bearer_auth(token)
            .send()
            .await
        else {
            return AgentPollOutcome::RetryBackoff;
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
        if !res.status().is_success() {
            return AgentPollOutcome::RetryBackoff;
        }
        link.auth.mark_auth_healthy(snap.generation);
        let Some(next) = res
            .headers()
            .get("Stream-Next-Offset")
            .and_then(|v| v.to_str().ok())
            .map(ToOwned::to_owned)
        else {
            return AgentPollOutcome::RetryBackoff;
        };
        let mut body = Vec::new();
        loop {
            match res.chunk().await {
                Ok(Some(chunk)) => {
                    if body.len() + chunk.len() > 16 * 1024 * 1024 {
                        *offset = Some(next);
                        return AgentPollOutcome::RetryBackoff;
                    }
                    body.extend_from_slice(&chunk);
                }
                Ok(None) => break,
                Err(_) => return AgentPollOutcome::RetryBackoff,
            }
        }
        *offset = Some(next);
        if body.is_empty() {
            return AgentPollOutcome::Ok;
        }
        let Ok(requests) = serde_json::from_slice::<Vec<Value>>(&body) else {
            return AgentPollOutcome::RetryBackoff;
        };
        seen.retain(|_, exp| *exp > self.ctx.clock.now_epoch_ms().as_u64());
        open.retain(|_, (exp, _)| *exp > self.ctx.clock.now_epoch_ms().as_u64());
        for req in requests {
            if link.cancel.is_cancelled() || link.auth.is_revoked() {
                return AgentPollOutcome::RetryBackoff;
            }
            let Some(reply) =
                response_target(&req, ws, mid, self.ctx.clock.now_epoch_ms().as_u64())
            else {
                continue;
            };
            let Some(id) = req["id"].as_str() else {
                return AgentPollOutcome::RetryBackoff;
            };
            if id.is_empty() || seen.contains_key(id) {
                continue;
            }
            let Some(exp_at) = req["expiresAt"].as_u64() else {
                return AgentPollOutcome::RetryBackoff;
            };
            seen.insert(id.to_owned(), exp_at);
            let Some(method) = req["method"].as_str() else {
                return AgentPollOutcome::RetryBackoff;
            };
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
                "machine/preview-control"
                | "session/preview-create"
                | "session/preview-status"
                | "session/preview-revoke" => {
                    if let Some(handler) = self.ctx.preview_control.clone()
                        && let Ok(permit) = probes.clone().try_acquire_owned()
                    {
                        let owner = self.clone();
                        let scope = link.clone();
                        let method = method.to_owned();
                        let args = req["params"].clone();
                        let target = reply.to_owned();
                        let workspace = WorkspaceId(ws.clone());
                        link.spawn(async move {
                            let _slot = permit;
                            if scope.auth.is_revoked() || scope.cancel.is_cancelled() {
                                return;
                            }
                            match tokio::task::spawn_blocking(move || {
                                handler(&workspace, &method, args)
                            })
                            .await
                            {
                                Ok(Ok(result)) => response["result"] = result,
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
                "machine/status" => {
                    let mut status =
                        json!({"type":"machine/status_response","machineId":mid,"success":true});
                    if let Some(mut r) = self.machine_resources().await {
                        status["resources"] = r["resources"].take();
                        if req["params"]["includeDisk"] == true && r.get("disk").is_some() {
                            status["disk"] = r["disk"].take();
                        }
                    }
                    Some(status)
                }
                _ => match self.start_provider(link, probes, logins, &req, response.clone()) {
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

    pub(super) fn spawn_agent_rpc(self: &Arc<Self>, link: Arc<WorkspaceCloudLink>) {
        let owner = Arc::clone(self);
        let scope = Arc::clone(&link);
        scope.spawn(async move {
            let probes=Arc::new(tokio::sync::Semaphore::new(6));
            let mut logins=super::provider::Logins::default();
            let mut receiver=Receiver::default();
            owner.spawn_setup_worker(&link,Arc::clone(&receiver.wake));
            let mut delay = 1;
            loop {
                tokio::select! {
                    _=link.cancel.cancelled()=>return,
                    result=owner.agent_poll(&link,&probes,&mut logins,&mut receiver)=>{
                        match result {
                            AgentPollOutcome::Ok => { delay = 1; continue; }
                            AgentPollOutcome::RetryImmediate => { continue; }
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
                                    _=link.cancel.cancelled()=>return,
                                    _=tokio::time::sleep(Duration::from_secs(delay))=>{}
                                }
                                delay=(delay*2).min(30);
                            }
                        }
                    }
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::{
        preview_error_json, published_agent_capabilities_for,
        published_agent_capabilities_for_setup, response_target,
    };
    use lody_ports::{PortError, PortErrorKind};
    use serde_json::json;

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
}
