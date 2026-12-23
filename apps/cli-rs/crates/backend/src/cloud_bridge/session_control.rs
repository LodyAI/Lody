//! A control is a single edit to a session. A CLI-to-CLI request carries a
//! `requestToken` and reuses the cloud's single-use edit authorization with a
//! distinct digest domain. Web and mobile clients on a plaintext workspace send no
//! token, as with the TS CLI; those are limited to the machine owner's own live
//! sessions on this machine.
use super::{CloudCoordinator, WorkspaceCloudLink, WorkspaceId, WorkspaceStreamMode};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::Duration};

fn control_intent(req: &Value) -> Option<(Value, String)> {
    let body = req["params"]["intent"].as_str()?;
    let signed: Value = serde_json::from_str(body).ok()?;
    for key in [
        "workspaceId",
        "machineId",
        "id",
        "method",
        "replyTo",
        "expiresAt",
    ] {
        if signed.get(key)? != req.get(key)? {
            return None;
        }
    }
    let hash = Sha256::digest([b"lody.session-control.v1\0".as_slice(), body.as_bytes()].concat());
    Some((signed, hex::encode(hash)))
}

// Only call after verify-edit accepted this exact token. The HTTP verdict
// authenticates the signed body but returns only the expiry, not the identity.
fn verified_source(token: &str, owner: &str, expires: u64) -> Option<String> {
    let mut parts = token.split('.');
    if parts.next()? != "session-history-read-v2" {
        return None;
    }
    let claims: Value =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts.next()?).ok()?).ok()?;
    if parts.next()?.is_empty()
        || parts.next().is_some()
        || owner.is_empty()
        || claims["access"] != "edit"
        || claims["origin"] != "cli"
        || claims["issuerUserId"] != owner
        || claims["requesterUserId"] != owner
        || claims["expiresAt"] != expires
    {
        return None;
    }
    claims["sourceMachineId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
}

impl CloudCoordinator {
    /// Returns `(rootSessionId, localProjectId)` when `sid` is a live session on this
    /// machine owned by `owner`, with a non-deleted root owned by the same user.
    fn owned_local_session(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        owner: &str,
    ) -> Option<(String, Option<String>)> {
        let info = self.ctx.sync_port.read_session_meta_entry(ws, sid).ok()??;
        if owner.is_empty()
            || info.machine_id != self.ctx.machine_id
            || info.is_deleted
            || info.is_archived
            || info.owner_user_id.as_deref() != Some(owner)
        {
            return None;
        }
        let root = info.parent_session_id.as_deref().unwrap_or(sid).to_owned();
        if root != sid {
            let parent = self
                .ctx
                .sync_port
                .read_session_meta_entry(ws, &root)
                .ok()??;
            if parent.is_deleted || parent.owner_user_id.as_deref() != Some(owner) {
                return None;
            }
        }
        Some((root, info.local_project_id))
    }

    /// Plaintext Streams control without a session-control token, authorized like the
    /// TS CLI's session/machine access check: only the machine owner's own live
    /// sessions on this machine. A requester naming anyone else is refused.
    pub(super) async fn run_owner_session_control(
        self: &Arc<Self>,
        link: &Arc<WorkspaceCloudLink>,
        req: &Value,
    ) -> Option<Value> {
        let dispatch = self.ctx.session_control.clone()?;
        let ws = WorkspaceId(link.workspace_id.clone());
        let method = req["method"].as_str()?.to_owned();
        let mut params = req["params"].as_object()?.clone();
        let sid = params.get("sessionId")?.as_str()?.to_owned();
        let owner = self.cloud_user_id.lock().clone();
        let deadline = req["expiresAt"].as_u64()?;
        let active = || {
            !link.cancel.is_cancelled()
                && !link.auth.is_revoked()
                && self.workspace_stream_mode(&ws.0) == WorkspaceStreamMode::Plaintext
                && self.ctx.clock.now_epoch_ms().as_u64() < deadline
                && *self.cloud_user_id.lock() == owner
        };
        if !active()
            || ["userId", "requestedByUserId"]
                .iter()
                .any(|key| params.get(*key).is_some_and(|v| v != owner.as_str()))
            || self.owned_local_session(&ws, &sid, &owner).is_none()
        {
            return None;
        }
        // The daemon's control params are strict: cancel carries no requester.
        if method == "session/cancel" {
            params.remove("userId");
        } else {
            params.insert("userId".into(), json!(owner));
        }
        let link = link.clone();
        let clock = self.ctx.clock.clone();
        tokio::task::spawn_blocking(move || {
            if link.cancel.is_cancelled()
                || link.auth.is_revoked()
                || clock.now_epoch_ms().as_u64() >= deadline
            {
                return None;
            }
            dispatch(&ws, &owner, &method, Value::Object(params)).ok()
        })
        .await
        .ok()
        .flatten()
    }

    pub(super) async fn run_session_control(
        self: &Arc<Self>,
        link: &Arc<WorkspaceCloudLink>,
        req: &Value,
    ) -> Option<Value> {
        let dispatch = self.ctx.session_control.clone()?;
        let ws = WorkspaceId(link.workspace_id.clone());
        let (signed, digest) = control_intent(req)?;
        let token = req["params"]["requestToken"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 8192)?;
        let params = &signed["params"];
        let sid = params["sessionId"].as_str()?;
        let method = req["method"].as_str()?;
        let owner = self.cloud_user_id.lock().clone();
        let deadline = req["expiresAt"].as_u64()?;
        let active = || {
            !link.cancel.is_cancelled()
                && !link.auth.is_revoked()
                && self.workspace_stream_mode(&ws.0) == WorkspaceStreamMode::Plaintext
                && self.ctx.clock.now_epoch_ms().as_u64() < deadline
        };
        if !active() || params.get("userId").is_some_and(|v| v != &owner) {
            return None;
        }
        let target = || {
            let (root, project) = self.owned_local_session(&ws, sid, &owner)?;
            let mut body = json!({"workspaceId":ws.0,"machineId":self.ctx.machine_id,
                "sessionId":sid,"rootSessionId":root,"sessionOwnerUserId":owner,
                "requestId":req["id"],"intentDigest":digest,"requestToken":token});
            if let Some(project) = project {
                body["localProjectId"] = json!(project)
            }
            Some(body)
        };
        let body = target()?;
        let cfg = self.session.current_config();
        let verdict = self
            .current_convex()
            .http_client()
            .post(format!(
                "{}/api/session-history/verify-edit",
                cfg.auth_base_url.trim_end_matches('/')
            ))
            .bearer_auth(&cfg.credentials.token)
            .timeout(Duration::from_secs(8))
            .json(&body)
            .send()
            .await
            .ok()?
            .error_for_status()
            .ok()?
            .json::<Value>()
            .await
            .ok()?;
        if verdict["allowed"] != true {
            return None;
        }
        let expiry = verdict["expiresAt"].as_u64()?;
        let source = verified_source(token, &owner, expiry)?;
        if method == "session/withdraw-input" {
            let author = self
                .ctx
                .sync_port
                .read_session_meta_entry(&ws, params["requesterSessionId"].as_str()?)
                .ok()??;
            if author.is_deleted
                || author.machine_id != source
                || author.owner_user_id.as_deref() != Some(owner.as_str())
            {
                return None;
            }
        }
        let valid = || {
            active()
                && self.ctx.clock.now_epoch_ms().as_u64() < expiry
                && *self.cloud_user_id.lock() == owner
        };
        if !valid()
            || self
                .setup_control(
                    link,
                    json!({"action":"_claim_provider_request",
          "id":format!("session-control:{digest}"),"expiresAt":expiry}),
                )
                .await?
                != true
            || !valid()
            || target()? != body
        {
            return None;
        }
        let method = method.to_owned();
        let params = params.clone();
        let link = link.clone();
        let clock = self.ctx.clock.clone();
        tokio::task::spawn_blocking(move || {
            if link.cancel.is_cancelled()
                || link.auth.is_revoked()
                || clock.now_epoch_ms().as_u64() >= expiry.min(deadline)
            {
                return None;
            }
            dispatch(&ws, &owner, &method, params).ok()
        })
        .await
        .ok()
        .flatten()
    }

    /// Sends a plaintext Streams JSON-RPC request to `input.target_machine_id` and waits for its reply.
    /// When `input.verified_session_control` is true, validates local session ownership and mints
    /// a single-use CLI edit proof before sending.
    pub(super) async fn proxy_remote_machine_rpc(
        self: &Arc<Self>,
        input: lody_ports::RemoteMachineRpcProxyInput,
    ) -> lody_ports::PortResult<Value> {
        use crate::loro_streams::durable_stream_url;
        use lody_ports::{PortError, PortErrorKind};

        let deny = |msg: &str| {
            if input.verified_session_control {
                Ok(json!({ "ok": false, "error": "session_control_denied" }))
            } else {
                Err(PortError::new(PortErrorKind::Unavailable, msg))
            }
        };

        let ws = WorkspaceId(input.workspace_id.clone());
        if self.workspace_stream_mode(&ws.0) != WorkspaceStreamMode::Plaintext {
            return deny("remote_rpc_unavailable");
        }
        let Ok(link) = self.wait_for_workspace_link(&ws.0).await else {
            return deny("workspace_runtime_unavailable");
        };
        if link.cancel.is_cancelled() || link.auth.is_revoked() {
            return deny("remote_rpc_unavailable");
        }

        let now_ms = self.ctx.clock.now_epoch_ms().as_u64();
        let timeout_ms = input.timeout_ms.max(1);
        let reply_ttl_secs = (timeout_ms / 1_000).saturating_add(300).max(86_400);
        let request_id = format!("proxy-{}", self.ctx.ids.next_uuid());
        let nonce = self.ctx.ids.next_uuid().replace('-', "");
        let reply_stream_id = format!("{}:rpc:res:{nonce}", ws.0);
        let req_stream_id = format!("{}:rpc:req:{}", ws.0, input.target_machine_id);
        let expires_at = now_ms.saturating_add(timeout_ms);

        let mut envelope = json!({
            "jsonrpc": "2.0",
            "rpcVersion": "1",
            "id": request_id,
            "workspaceId": ws.0,
            "machineId": input.target_machine_id,
            "method": input.method,
            "expiresAt": expires_at,
            "replyTo": reply_stream_id,
            "params": input.params,
        });

        if input.verified_session_control {
            if !matches!(
                input.method.as_str(),
                "session/cancel" | "session/steer" | "session/withdraw-input"
            ) || input.target_machine_id == self.ctx.machine_id
            {
                return Ok(json!({ "ok": false, "error": "session_control_denied" }));
            }
            if input.method == "session/withdraw-input" {
                let Some(req_sid) = input
                    .params
                    .get("requesterSessionId")
                    .and_then(Value::as_str)
                else {
                    return Ok(json!({ "ok": false, "error": "session_control_denied" }));
                };
                let Ok(Some(author)) = self.ctx.sync_port.read_session_meta_entry(&ws, req_sid)
                else {
                    return Ok(json!({ "ok": false, "error": "session_control_denied" }));
                };
                if author.is_deleted
                    || author.machine_id != self.ctx.machine_id
                    || author.owner_user_id.as_deref() != Some(input.requester_user_id.as_str())
                {
                    return Ok(json!({ "ok": false, "error": "session_control_denied" }));
                }
            }
            let Some(sid) = input.params.get("sessionId").and_then(Value::as_str) else {
                return Ok(json!({ "ok": false, "error": "session_control_denied" }));
            };
            let Ok(Some(info)) = self.ctx.sync_port.read_session_meta_entry(&ws, sid) else {
                return Ok(json!({ "ok": false, "error": "session_control_denied" }));
            };
            if info.is_deleted
                || info.is_archived
                || info.machine_id != input.target_machine_id
                || info.owner_user_id.as_deref() != Some(input.requester_user_id.as_str())
            {
                return Ok(json!({ "ok": false, "error": "session_control_denied" }));
            }
            let root_sid = info.parent_session_id.as_deref().unwrap_or(sid).to_string();
            if root_sid != sid {
                let Ok(Some(parent)) = self.ctx.sync_port.read_session_meta_entry(&ws, &root_sid)
                else {
                    return Ok(json!({ "ok": false, "error": "session_control_denied" }));
                };
                if parent.is_deleted
                    || parent.owner_user_id.as_deref() != Some(input.requester_user_id.as_str())
                {
                    return Ok(json!({ "ok": false, "error": "session_control_denied" }));
                }
            }
            let intent = serde_json::to_string(&envelope).map_err(|e| {
                PortError::from_source(PortErrorKind::Internal, "encode control intent", e)
            })?;
            let intent_digest = hex::encode(Sha256::digest(
                [b"lody.session-control.v1\0".as_slice(), intent.as_bytes()].concat(),
            ));
            let mut mint_body = json!({
                "workspaceId": ws.0,
                "machineId": input.target_machine_id,
                "sessionId": sid,
                "sourceMachineId": self.ctx.machine_id,
                "rootSessionId": root_sid,
                "sessionOwnerUserId": input.requester_user_id,
                "requestId": request_id,
                "intentDigest": intent_digest,
            });
            if let Some(pid) = info.local_project_id {
                mint_body["localProjectId"] = json!(pid);
            }
            let cfg = self.session.current_config();
            let minted = self
                .current_convex()
                .http_client()
                .post(format!(
                    "{}/api/session-history/request-edit-token-cli",
                    cfg.auth_base_url.trim_end_matches('/')
                ))
                .bearer_auth(&cfg.credentials.token)
                .timeout(Duration::from_secs(10))
                .json(&mint_body)
                .send()
                .await
                .ok()
                .and_then(|r| r.error_for_status().ok());
            let Some(mint_resp) = minted else {
                return Ok(json!({ "ok": false, "error": "session_control_denied" }));
            };
            let Ok(mint_json) = mint_resp.json::<Value>().await else {
                return Ok(json!({ "ok": false, "error": "session_control_denied" }));
            };
            let Some(request_token) = mint_json
                .get("requestToken")
                .or_else(|| mint_json.get("token"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                return Ok(json!({ "ok": false, "error": "session_control_denied" }));
            };
            envelope["params"] = json!({
                "requestToken": request_token,
                "intent": intent,
            });
        }

        let mut snap = link
            .auth
            .current_or_proactive_refresh(self.as_ref())
            .await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "remote_rpc_unavailable"))?;
        let convex = self.current_convex();
        let client = convex.http_client();
        let reply_url = durable_stream_url(&snap.gateway_base_url, &reply_stream_id);
        let req_url = durable_stream_url(&snap.gateway_base_url, &req_stream_id);

        // Ensure reply stream exists, then append the RPC request.
        lody_telemetry::ResultObserveExt::log_debug_if_err(
            client
                .put(&reply_url)
                .bearer_auth(snap.token.expose_secret())
                .header("content-type", "application/json")
                .header("Stream-TTL", reply_ttl_secs.to_string())
                .timeout(Duration::from_secs(10))
                .send()
                .await,
            "session_control.proxy_ensure_reply_stream",
        );
        lody_telemetry::ResultObserveExt::log_debug_if_err(
            client
                .put(&req_url)
                .bearer_auth(snap.token.expose_secret())
                .header("content-type", "application/json")
                .timeout(Duration::from_secs(10))
                .send()
                .await,
            "session_control.proxy_ensure_req_stream",
        );

        let unaccepted_reply = || {
            if input.verified_session_control {
                Ok(json!({ "ok": false, "error": "session_control_unconfirmed" }))
            } else {
                Ok(
                    json!({ "ok": false, "code": "remote_rpc_unavailable", "error": "Failed to send remote machine RPC" }),
                )
            }
        };
        let mut post_res = client
            .post(&req_url)
            .bearer_auth(snap.token.expose_secret())
            .header("content-type", "application/json")
            .timeout(Duration::from_secs(10))
            .json(&envelope)
            .send()
            .await;
        if let Ok(ref resp) = post_res
            && resp.status() == reqwest::StatusCode::UNAUTHORIZED
            && let Ok(fresh) = link
                .auth
                .on_gateway_unauthorized(snap.generation, "proxy post 401", self.as_ref())
                .await
        {
            snap = fresh;
            let retry_req_url = durable_stream_url(&snap.gateway_base_url, &req_stream_id);
            post_res = client
                .post(&retry_req_url)
                .bearer_auth(snap.token.expose_secret())
                .header("content-type", "application/json")
                .timeout(Duration::from_secs(10))
                .json(&envelope)
                .send()
                .await;
        }
        match post_res {
            Ok(resp) if resp.status().is_success() => {
                link.auth.mark_auth_healthy(snap.generation);
            }
            Ok(_) => return unaccepted_reply(),
            Err(err) if err.is_connect() => return unaccepted_reply(),
            Err(err) => {
                // Connection dropped or timed out after connect: the gateway may have already
                // appended the request. Keep polling the reply stream rather than returning
                // `remote_rpc_unavailable`, which would cause the caller to resend.
                lody_telemetry::tracing::debug!(
                    error = %err,
                    request_id = %request_id,
                    "proxy append outcome ambiguous; polling reply stream until deadline"
                );
            }
        }

        // Poll reply stream until matching id arrives or deadline expires.
        let started = self.ctx.clock.now_monotonic_ms();
        let mut offset = "-1".to_string();
        while !link.cancel.is_cancelled() {
            let elapsed = self.ctx.clock.now_monotonic_ms().elapsed_since(started);
            if elapsed >= timeout_ms {
                break;
            }
            if let Ok(fresh) = link.auth.current_or_proactive_refresh(self.as_ref()).await {
                snap = fresh;
            }
            let remaining =
                Duration::from_millis(timeout_ms - elapsed).min(Duration::from_secs(10));
            let poll_reply_url = durable_stream_url(&snap.gateway_base_url, &reply_stream_id);
            let poll_url = format!("{poll_reply_url}?offset={offset}&live=long-poll");
            let resp = match client
                .get(&poll_url)
                .bearer_auth(snap.token.expose_secret())
                .timeout(remaining + Duration::from_secs(2))
                .send()
                .await
            {
                Ok(r) if r.status().is_success() => {
                    link.auth.mark_auth_healthy(snap.generation);
                    r
                }
                Ok(r) if r.status() == reqwest::StatusCode::UNAUTHORIZED => {
                    match link
                        .auth
                        .on_gateway_unauthorized(
                            snap.generation,
                            "proxy reply poll 401",
                            self.as_ref(),
                        )
                        .await
                    {
                        Ok(fresh) => {
                            snap = fresh;
                            continue;
                        }
                        Err(_) => {
                            tokio::time::sleep(Duration::from_millis(150)).await;
                            continue;
                        }
                    }
                }
                _ => {
                    tokio::time::sleep(Duration::from_millis(150)).await;
                    continue;
                }
            };
            if let Some(next_off) = resp
                .headers()
                .get("stream-next-offset")
                .and_then(|v| v.to_str().ok())
            {
                offset = next_off.to_string();
            }
            if let Ok(bytes) = resp.bytes().await {
                for item in serde_json::Deserializer::from_slice(&bytes).into_iter::<Value>() {
                    let Ok(val) = item else { break };
                    let items: Vec<Value> = match val {
                        Value::Array(arr) => arr,
                        obj @ Value::Object(_) => vec![obj],
                        _ => Vec::new(),
                    };
                    for msg in items {
                        if msg.get("id").and_then(Value::as_str) == Some(request_id.as_str()) {
                            if let Some(result) = msg.get("result") {
                                return Ok(json!({ "ok": true, "result": result }));
                            }
                            let err_obj = &msg["error"];
                            let err_msg = err_obj["message"]
                                .as_str()
                                .unwrap_or("Remote machine RPC failed");
                            if input.verified_session_control {
                                return Ok(
                                    json!({ "ok": false, "error": "session_control_unconfirmed" }),
                                );
                            }
                            let mut out = json!({ "ok": false, "error": err_msg });
                            if let Some(code_val) = err_obj.get("code") {
                                if let Some(code_str) = code_val.as_str() {
                                    out["code"] = Value::String(code_str.to_string());
                                } else if let Some(code_num) = code_val.as_i64() {
                                    out["code"] = Value::String(code_num.to_string());
                                }
                            }
                            if let Some(data) = err_obj.get("data").filter(|v| !v.is_null()) {
                                out["data"] = data.clone();
                            }
                            return Ok(out);
                        }
                    }
                }
            }
        }
        if input.verified_session_control {
            Ok(json!({ "ok": false, "error": "session_control_unconfirmed" }))
        } else {
            Ok(json!({ "ok": false, "code": "timeout", "error": "Remote machine RPC timed out" }))
        }
    }
}

#[cfg(test)]
mod proxy_tests {
    use super::*;
    use crate::cloud_bridge::auth_reload::CloudSessionRuntime;
    use crate::cloud_config::{CloudCredentials, CloudSessionConfig};
    use crate::cloud_link::{SecretString, TokenSnapshot};
    use crate::cloud_monitor::CloudMachineMonitor;
    use crate::convex_client::ConvexAsyncClient;
    use crate::loro_streams::StreamsHttpClient;
    use crate::roost_transport::RoostTransportCoordinator;
    use axum::extract::State;
    use axum::http::StatusCode;
    use axum::routing::{post, put};
    use axum::{Json, Router};
    use lody_ports::{
        BackendNetworkPolicy, ClockPort, DataPlaneDelta, DataPlanePushSink, DataPlaneRoom,
        DataPlaneSyncPort, DataPlaneSyncResult, LoroMetaSessionInfo, PortResult,
        RemoteCatalogBootstrap, RemoteMachineRpcProxyInput, RemoteSyncContext, RoomChangedNotifier,
        SequentialIdGenerator, VirtualClock,
    };
    use parking_lot::Mutex;
    use std::collections::{BTreeMap, BTreeSet};
    use std::path::PathBuf;
    use std::sync::atomic::AtomicBool;
    use tokio::net::TcpListener;
    use tokio_util::sync::CancellationToken;

    struct ProxySyncPort;
    impl DataPlaneSyncPort for ProxySyncPort {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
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
        fn read_session_meta_entry(
            &self,
            _: &WorkspaceId,
            sid: &str,
        ) -> PortResult<Option<LoroMetaSessionInfo>> {
            Ok((sid == "sess_remote").then(|| {
                serde_json::from_value(json!({
                    "sessionId": sid,
                    "machineId": "m_target",
                    "ownerUserId": "u_owner",
                    "cliType": "acp",
                    "agentType": "codex",
                    "localProjectId": "proj_1",
                    "isArchived": false,
                    "isDeleted": false,
                }))
                .unwrap()
            }))
        }
    }
    struct NoopSink;
    impl DataPlanePushSink for NoopSink {
        fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {}
        fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
    }

    type ProxyMockState = (Arc<Mutex<Option<Value>>>, Arc<Mutex<Option<Value>>>);

    #[tokio::test]
    async fn proxy_remote_machine_rpc_mints_edit_token_and_returns_reply() {
        let minted_req = Arc::new(Mutex::new(None::<Value>));
        let sent_env = Arc::new(Mutex::new(None::<Value>));
        let minted_srv = Arc::clone(&minted_req);
        let sent_srv = Arc::clone(&sent_env);
        let app = Router::new()
            .route(
                "/api/session-history/request-edit-token-cli",
                post(
                    |State((m, _)): State<ProxyMockState>, Json(body): Json<Value>| async move {
                        *m.lock() = Some(body);
                        Json(json!({ "requestToken": "rt_minted_1" }))
                    },
                ),
            )
            .route(
                "/gw/ds/lody/{*path}",
                put(|| async { StatusCode::OK })
                    .post(
                        |State((_, s)): State<ProxyMockState>, Json(body): Json<Value>| async move {
                            *s.lock() = Some(body);
                            StatusCode::NO_CONTENT
                        },
                    )
                    .get(|State((_, s)): State<ProxyMockState>| async move {
                            let id = s
                                .lock()
                                .as_ref()
                                .and_then(|v| v["id"].as_str())
                                .unwrap_or("")
                                .to_string();
                            let reply = json!([{
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": { "type": "session/cancel_response", "sessionId": "sess_remote", "success": true }
                            }]);
                            (
                                StatusCode::OK,
                                [("stream-next-offset", "1")],
                                reply.to_string(),
                            )
                        },
                    ),
            )
            .with_state((minted_srv, sent_srv));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let cfg = CloudSessionConfig {
            auth_base_url: origin.clone(),
            convex_base_url: origin.clone(),
            api_base_url: origin.clone(),
            ws_enabled: false,
            credentials: CloudCredentials {
                token: "tok_proxy".to_string(),
                user_id: Some("u_owner".to_string()),
                machine_id: Some("m_src".to_string()),
                machine_name: None,
            },
            network: BackendNetworkPolicy::default(),
        };
        let sync_port: Arc<dyn DataPlaneSyncPort> = Arc::new(ProxySyncPort);
        let clock = Arc::new(VirtualClock::new(1_800_000_000_000));
        let notifier: RoomChangedNotifier = Arc::new(|_, _| {});
        let convex = Arc::new(ConvexAsyncClient::new(cfg.clone()).unwrap());
        let streams = StreamsHttpClient::new(&cfg.network).unwrap();
        let root_cancel = CancellationToken::new();
        let roost = Arc::new(
            RoostTransportCoordinator::new(
                Arc::clone(&sync_port),
                Arc::clone(&clock) as Arc<dyn ClockPort>,
                notifier.clone(),
                Arc::new(NoopSink),
                streams.clone(),
                &cfg.network,
                Arc::clone(&convex),
                "m_src".to_string(),
            )
            .unwrap(),
        );
        let (registration_wakeup_tx, _registration_wakeup_rx) = tokio::sync::watch::channel(0_u64);
        let (catalog_wakeup_tx, _catalog_wakeup_rx) = tokio::sync::watch::channel(0_u64);
        let (link_ready_tx, _link_ready_rx) = tokio::sync::watch::channel(0_u64);
        let link = WorkspaceCloudLink::new(
            "ws_plain",
            TokenSnapshot {
                token: SecretString::new("tok_gw".to_string()),
                gateway_base_url: format!("{origin}/gw"),
                generation: 1,
                exp_ms: 9_999_999_999_999,
            },
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            &root_cancel,
        );
        let mut links = BTreeMap::new();
        links.insert("ws_plain".to_string(), link);
        let coord = Arc::new(CloudCoordinator {
            ctx: RemoteSyncContext {
                host_type: lody_ports::MachineHostType::User,
                session_control: None,
                on_workspace_access_revoked: None,
                preview_control: None,
                provider_check: None,
                code_collab_rpc: None,
                code_collab_streams_auth: None,
                data_dir: PathBuf::from("/nonexistent-proxy-test"),
                machine_id: "m_src".to_string(),
                default_machine_name: "Src".to_string(),
                cli_version: "0.1.0".to_string(),
                os: "macos".to_string(),
                bootstrap: RemoteCatalogBootstrap {
                    user_id: "u_owner".to_string(),
                    machine_name: None,
                    workspaces: Vec::new(),
                },
                sync_port,
                local_push_sink: Arc::new(NoopSink),
                room_changed_notifier: notifier,
                machine_monitor_sampler: None,
                clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
                ids: Arc::new(SequentialIdGenerator::new(1)),
            },
            session: CloudSessionRuntime::new(
                convex,
                cfg,
                None,
                None,
                PathBuf::from("/nonexistent-proxy-test"),
            ),
            streams,
            roost,
            monitor: CloudMachineMonitor::new(
                "m_src".to_string(),
                None,
                Arc::clone(&clock) as Arc<dyn ClockPort>,
                StreamsHttpClient::new(&BackendNetworkPolicy::default()).unwrap(),
            ),
            presence_instance_id: "inst_src".to_string(),
            root_cancel: root_cancel.clone(),
            auth_revoked: Arc::new(AtomicBool::new(false)),
            e2ee_provider: Arc::new(parking_lot::RwLock::new(None)),
            cloud_user_id: Mutex::new("u_owner".to_string()),
            workspace_links: Mutex::new(links),
            sync_machines: Mutex::new(BTreeMap::new()),
            rooms: Mutex::new(BTreeMap::new()),
            synced_schedules: Mutex::new(BTreeSet::new()),
            room_sync_generations: Mutex::new(BTreeMap::new()),
            synced_remote_flocks: Mutex::new(BTreeSet::new()),
            session_watchers: Mutex::new(BTreeMap::new()),
            pending_offline_rooms: Mutex::new(BTreeMap::new()),
            retained_observers: Mutex::new(BTreeMap::new()),
            bootstrap_inflight: Mutex::new(BTreeSet::new()),
            known_cloud_workspaces: Mutex::new(BTreeMap::new()),
            e2ee_workspace_roles: Arc::new(parking_lot::RwLock::new(BTreeMap::new())),
            active_session_presence: Mutex::new(BTreeMap::new()),
            on_working_presence_heartbeat: Arc::new(parking_lot::RwLock::new(None)),
            presence_states: Mutex::new(BTreeMap::new()),
            registration: crate::cloud_bridge::registration::CloudRegistrationTracker::default(),
            registration_wakeup_tx,
            _registration_wakeup_rx,
            catalog_wakeup_tx,
            _catalog_wakeup_rx,
            link_ready_tx,
            _link_ready_rx,
        });

        let out = coord
            .proxy_remote_machine_rpc(RemoteMachineRpcProxyInput {
                workspace_id: "ws_plain".to_string(),
                target_machine_id: "m_target".to_string(),
                requester_user_id: "u_owner".to_string(),
                verified_session_control: true,
                method: "session/cancel".to_string(),
                params: json!({ "sessionId": "sess_remote" }),
                timeout_ms: 5_000,
            })
            .await
            .unwrap();
        assert_eq!(out["ok"], true);
        assert_eq!(out["result"]["type"], "session/cancel_response");
        assert_eq!(out["result"]["success"], true);
        let minted = minted_req.lock().clone().expect("edit token minted");
        assert_eq!(minted["sourceMachineId"], "m_src");
        assert_eq!(minted["machineId"], "m_target");
        assert_eq!(minted["sessionId"], "sess_remote");
        let env = sent_env.lock().clone().expect("envelope sent");
        assert_eq!(env["params"]["requestToken"], "rt_minted_1");
        assert!(
            env["params"]["intent"]
                .as_str()
                .unwrap()
                .contains("sess_remote")
        );

        root_cancel.cancel();
        server.abort();
    }

    fn build_proxy_test_coord(
        auth_origin: &str,
        gateway_base_url: &str,
        now_ms: u64,
    ) -> (Arc<CloudCoordinator>, CancellationToken) {
        let cfg = CloudSessionConfig {
            auth_base_url: auth_origin.to_string(),
            convex_base_url: auth_origin.to_string(),
            api_base_url: gateway_base_url.to_string(),
            ws_enabled: false,
            credentials: CloudCredentials {
                token: "tok_proxy".to_string(),
                user_id: Some("u_owner".to_string()),
                machine_id: Some("m_src".to_string()),
                machine_name: None,
            },
            network: BackendNetworkPolicy::default(),
        };
        let sync_port: Arc<dyn DataPlaneSyncPort> = Arc::new(ProxySyncPort);
        let clock = Arc::new(VirtualClock::new(now_ms));
        let notifier: RoomChangedNotifier = Arc::new(|_, _| {});
        let convex = Arc::new(ConvexAsyncClient::new(cfg.clone()).unwrap());
        let streams = StreamsHttpClient::new(&cfg.network).unwrap();
        let root_cancel = CancellationToken::new();
        let roost = Arc::new(
            RoostTransportCoordinator::new(
                Arc::clone(&sync_port),
                Arc::clone(&clock) as Arc<dyn ClockPort>,
                notifier.clone(),
                Arc::new(NoopSink),
                streams.clone(),
                &cfg.network,
                Arc::clone(&convex),
                "m_src".to_string(),
            )
            .unwrap(),
        );
        let (registration_wakeup_tx, _registration_wakeup_rx) = tokio::sync::watch::channel(0_u64);
        let (catalog_wakeup_tx, _catalog_wakeup_rx) = tokio::sync::watch::channel(0_u64);
        let (link_ready_tx, _link_ready_rx) = tokio::sync::watch::channel(0_u64);
        let link = WorkspaceCloudLink::new(
            "ws_plain",
            TokenSnapshot {
                token: SecretString::new("tok_gw".to_string()),
                gateway_base_url: gateway_base_url.to_string(),
                generation: 1,
                exp_ms: now_ms.saturating_add(3_600_000),
            },
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            &root_cancel,
        );
        let mut links = BTreeMap::new();
        links.insert("ws_plain".to_string(), link);
        let coord = Arc::new(CloudCoordinator {
            ctx: RemoteSyncContext {
                host_type: lody_ports::MachineHostType::User,
                session_control: None,
                on_workspace_access_revoked: None,
                preview_control: None,
                provider_check: None,
                code_collab_rpc: None,
                code_collab_streams_auth: None,
                data_dir: PathBuf::from("/nonexistent-proxy-test"),
                machine_id: "m_src".to_string(),
                default_machine_name: "Src".to_string(),
                cli_version: "0.1.0".to_string(),
                os: "macos".to_string(),
                bootstrap: RemoteCatalogBootstrap {
                    user_id: "u_owner".to_string(),
                    machine_name: None,
                    workspaces: Vec::new(),
                },
                sync_port,
                local_push_sink: Arc::new(NoopSink),
                room_changed_notifier: notifier,
                machine_monitor_sampler: None,
                clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
                ids: Arc::new(SequentialIdGenerator::new(1)),
            },
            session: CloudSessionRuntime::new(
                convex,
                cfg,
                None,
                None,
                PathBuf::from("/nonexistent-proxy-test"),
            ),
            streams,
            roost,
            monitor: CloudMachineMonitor::new(
                "m_src".to_string(),
                None,
                Arc::clone(&clock) as Arc<dyn ClockPort>,
                StreamsHttpClient::new(&BackendNetworkPolicy::default()).unwrap(),
            ),
            presence_instance_id: "inst_src".to_string(),
            root_cancel: root_cancel.clone(),
            auth_revoked: Arc::new(AtomicBool::new(false)),
            e2ee_provider: Arc::new(parking_lot::RwLock::new(None)),
            cloud_user_id: Mutex::new("u_owner".to_string()),
            workspace_links: Mutex::new(links),
            sync_machines: Mutex::new(BTreeMap::new()),
            rooms: Mutex::new(BTreeMap::new()),
            synced_schedules: Mutex::new(BTreeSet::new()),
            room_sync_generations: Mutex::new(BTreeMap::new()),
            synced_remote_flocks: Mutex::new(BTreeSet::new()),
            session_watchers: Mutex::new(BTreeMap::new()),
            pending_offline_rooms: Mutex::new(BTreeMap::new()),
            retained_observers: Mutex::new(BTreeMap::new()),
            bootstrap_inflight: Mutex::new(BTreeSet::new()),
            known_cloud_workspaces: Mutex::new(BTreeMap::new()),
            e2ee_workspace_roles: Arc::new(parking_lot::RwLock::new(BTreeMap::new())),
            active_session_presence: Mutex::new(BTreeMap::new()),
            on_working_presence_heartbeat: Arc::new(parking_lot::RwLock::new(None)),
            presence_states: Mutex::new(BTreeMap::new()),
            registration: crate::cloud_bridge::registration::CloudRegistrationTracker::default(),
            registration_wakeup_tx,
            _registration_wakeup_rx,
            catalog_wakeup_tx,
            _catalog_wakeup_rx,
            link_ready_tx,
            _link_ready_rx,
        });
        (coord, root_cancel)
    }

    #[tokio::test]
    async fn proxy_remote_machine_rpc_honours_long_deadline_ttl_and_refreshes_401_during_poll() {
        use axum::http::HeaderMap;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let now_ms = 1_800_000_000_000_u64;
        let requested_timeout_ms = 720_000_u64; // 12 minutes
        let reply_ttl = Arc::new(Mutex::new(None::<u64>));
        let sent_env = Arc::new(Mutex::new(None::<Value>));
        let refresh_hits = Arc::new(AtomicUsize::new(0));

        let ttl_srv = Arc::clone(&reply_ttl);
        let env_srv = Arc::clone(&sent_env);
        let refresh_srv = Arc::clone(&refresh_hits);

        let app = Router::new()
            .route(
                "/api/loro-streams/token",
                post(move || {
                    let refresh_srv = Arc::clone(&refresh_srv);
                    async move {
                        refresh_srv.fetch_add(1, Ordering::SeqCst);
                        Json(json!({
                            "token": "tok_gw_refreshed",
                            "expiresIn": 3600,
                        }))
                    }
                }),
            )
            .route(
                "/gw/ds/lody/{*path}",
                put({
                    let ttl_srv = Arc::clone(&ttl_srv);
                    move |axum::extract::Path(path): axum::extract::Path<String>,
                          headers: HeaderMap| {
                        let ttl_srv = Arc::clone(&ttl_srv);
                        async move {
                            if path.contains(":rpc:res:") {
                                let ttl = headers
                                    .get("stream-ttl")
                                    .and_then(|v| v.to_str().ok())
                                    .and_then(|s| s.parse::<u64>().ok());
                                *ttl_srv.lock() = ttl;
                            }
                            StatusCode::OK
                        }
                    }
                })
                .post({
                    let env_srv = Arc::clone(&env_srv);
                    move |Json(body): Json<Value>| {
                        let env_srv = Arc::clone(&env_srv);
                        async move {
                            *env_srv.lock() = Some(body);
                            StatusCode::NO_CONTENT
                        }
                    }
                })
                .get({
                    let env_srv = Arc::clone(&env_srv);
                    move |headers: HeaderMap| {
                        let env_srv = Arc::clone(&env_srv);
                        async move {
                            let auth = headers
                                .get("authorization")
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("");
                            if auth != "Bearer tok_gw_refreshed" {
                                return (
                                    StatusCode::UNAUTHORIZED,
                                    [("stream-next-offset", "0")],
                                    String::new(),
                                );
                            }
                            let id = env_srv
                                .lock()
                                .as_ref()
                                .and_then(|v| v["id"].as_str())
                                .unwrap_or("")
                                .to_string();
                            let reply = json!([{
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": { "ok": true, "longCall": true }
                            }]);
                            (
                                StatusCode::OK,
                                [("stream-next-offset", "1")],
                                reply.to_string(),
                            )
                        }
                    }
                }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let (coord, root_cancel) = build_proxy_test_coord(&origin, &format!("{origin}/gw"), now_ms);
        let out = tokio::time::timeout(
            Duration::from_secs(5),
            coord.proxy_remote_machine_rpc(RemoteMachineRpcProxyInput {
                workspace_id: "ws_plain".to_string(),
                target_machine_id: "m_target".to_string(),
                requester_user_id: "u_owner".to_string(),
                verified_session_control: false,
                method: "local-project/control".to_string(),
                params: json!({ "request": { "type": "status" } }),
                timeout_ms: requested_timeout_ms,
            }),
        )
        .await
        .expect("proxy must refresh on 401 and finish promptly instead of spinning until timeout")
        .unwrap();

        assert_eq!(out["ok"], true);
        assert_eq!(out["result"]["longCall"], true);
        assert_eq!(refresh_hits.load(Ordering::SeqCst), 1);
        let env = sent_env.lock().clone().expect("envelope sent");
        assert_eq!(
            env["expiresAt"].as_u64(),
            Some(now_ms + requested_timeout_ms),
            "caller deadline must not be clamped to 60s"
        );
        let ttl = reply_ttl.lock().expect("reply stream TTL header");
        assert!(
            ttl >= 86_400 && ttl > requested_timeout_ms / 1_000,
            "reply stream TTL ({ttl}s) must outlive long RPC calls"
        );

        root_cancel.cancel();
        server.abort();
    }

    #[tokio::test]
    async fn proxy_remote_machine_rpc_preserves_remote_error_code_and_data() {
        let sent_env = Arc::new(Mutex::new(None::<Value>));
        let env_srv = Arc::clone(&sent_env);
        let app = Router::new().route(
            "/gw/ds/lody/{*path}",
            put(|| async { StatusCode::OK })
                .post({
                    let env_srv = Arc::clone(&env_srv);
                    move |Json(body): Json<Value>| {
                        let env_srv = Arc::clone(&env_srv);
                        async move {
                            *env_srv.lock() = Some(body);
                            StatusCode::NO_CONTENT
                        }
                    }
                })
                .get({
                    let env_srv = Arc::clone(&env_srv);
                    move || {
                        let env_srv = Arc::clone(&env_srv);
                        async move {
                            let id = env_srv
                                .lock()
                                .as_ref()
                                .and_then(|v| v["id"].as_str())
                                .unwrap_or("")
                                .to_string();
                            let reply = json!([{
                                "jsonrpc": "2.0",
                                "id": id,
                                "error": {
                                    "code": "permission_denied",
                                    "message": "owner authority required",
                                    "data": { "reason": "owner_only", "retryable": false }
                                }
                            }]);
                            (
                                StatusCode::OK,
                                [("stream-next-offset", "1")],
                                reply.to_string(),
                            )
                        }
                    }
                }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let (coord, root_cancel) =
            build_proxy_test_coord(&origin, &format!("{origin}/gw"), 1_800_000_000_000);
        let out = coord
            .proxy_remote_machine_rpc(RemoteMachineRpcProxyInput {
                workspace_id: "ws_plain".to_string(),
                target_machine_id: "m_target".to_string(),
                requester_user_id: "u_owner".to_string(),
                verified_session_control: false,
                method: "machine/pi-extensions".to_string(),
                params: json!({}),
                timeout_ms: 5_000,
            })
            .await
            .unwrap();

        assert_eq!(out["ok"], false);
        assert_eq!(out["error"], "owner authority required");
        assert_eq!(out["code"], "permission_denied");
        assert_eq!(
            out["data"],
            json!({ "reason": "owner_only", "retryable": false })
        );

        root_cancel.cancel();
        server.abort();
    }

    #[tokio::test]
    async fn proxy_remote_machine_rpc_polls_after_ambiguous_post_drop_and_only_falls_back_when_unaccepted()
     {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        // Part A: POST body reaches the server, which drops the socket before sending an HTTP
        // status line. Proxy must NOT return `remote_rpc_unavailable`; it must keep polling and
        // receive the reply that the remote machine posted.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://{addr}");
        let captured_id = Arc::new(Mutex::new(None::<String>));
        let cap_srv = Arc::clone(&captured_id);
        let raw_server = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let cap_srv = Arc::clone(&cap_srv);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 16_384];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if req.starts_with("PUT ") {
                        drop(
                            sock.write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            )
                            .await,
                        );
                    } else if req.starts_with("POST ") {
                        if let Some((_, body)) = req.split_once("\r\n\r\n")
                            && let Ok(val) = serde_json::from_str::<Value>(body)
                            && let Some(id) = val.get("id").and_then(Value::as_str)
                        {
                            *cap_srv.lock() = Some(id.to_string());
                        }
                        // Drop the connection abruptly without writing a response!
                        drop(sock);
                    } else if req.starts_with("GET ") {
                        let id = cap_srv.lock().clone().unwrap_or_default();
                        let body = json!([{
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": { "appliedOnce": true }
                        }])
                        .to_string();
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nstream-next-offset: 1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        drop(sock.write_all(resp.as_bytes()).await);
                    }
                });
            }
        });

        let (coord, root_cancel) =
            build_proxy_test_coord(&origin, &format!("{origin}/gw"), 1_800_000_000_000);
        let out = coord
            .proxy_remote_machine_rpc(RemoteMachineRpcProxyInput {
                workspace_id: "ws_plain".to_string(),
                target_machine_id: "m_target".to_string(),
                requester_user_id: "u_owner".to_string(),
                verified_session_control: false,
                method: "local-project/control".to_string(),
                params: json!({ "request": { "type": "create" } }),
                timeout_ms: 5_000,
            })
            .await
            .unwrap();
        assert_eq!(
            out["ok"], true,
            "dropped response after POST must continue polling rather than returning remote_rpc_unavailable: {out}"
        );
        assert_eq!(out["result"]["appliedOnce"], true);
        root_cancel.cancel();
        raw_server.abort();

        // Part B: Explicit non-success HTTP status (503) means certainly not accepted ->
        // return `remote_rpc_unavailable` immediately without polling.
        let poll_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let poll_srv = Arc::clone(&poll_hits);
        let app_503 = Router::new().route(
            "/gw/ds/lody/{*path}",
            put(|| async { StatusCode::OK })
                .post(|| async { StatusCode::SERVICE_UNAVAILABLE })
                .get(move || {
                    let poll_srv = Arc::clone(&poll_srv);
                    async move {
                        poll_srv.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        (StatusCode::OK, [("stream-next-offset", "1")], "[]")
                    }
                }),
        );
        let listener_503 = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin_503 = format!("http://{}", listener_503.local_addr().unwrap());
        let server_503 = tokio::spawn(async move {
            drop(axum::serve(listener_503, app_503).await);
        });
        let (coord_503, cancel_503) =
            build_proxy_test_coord(&origin_503, &format!("{origin_503}/gw"), 1_800_000_000_000);
        let out_503 = coord_503
            .proxy_remote_machine_rpc(RemoteMachineRpcProxyInput {
                workspace_id: "ws_plain".to_string(),
                target_machine_id: "m_target".to_string(),
                requester_user_id: "u_owner".to_string(),
                verified_session_control: false,
                method: "local-project/control".to_string(),
                params: json!({ "request": { "type": "create" } }),
                timeout_ms: 5_000,
            })
            .await
            .unwrap();
        assert_eq!(out_503["ok"], false);
        assert_eq!(out_503["code"], "remote_rpc_unavailable");
        assert_eq!(
            poll_hits.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "explicit 503 must not poll"
        );
        cancel_503.cancel();
        server_503.abort();

        // Part C: TCP connect refused means certainly not accepted -> `remote_rpc_unavailable`.
        let closed_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_addr = closed_listener.local_addr().unwrap();
        drop(closed_listener);
        let closed_origin = format!("http://{closed_addr}");
        let (coord_closed, cancel_closed) = build_proxy_test_coord(
            &closed_origin,
            &format!("{closed_origin}/gw"),
            1_800_000_000_000,
        );
        let out_closed = coord_closed
            .proxy_remote_machine_rpc(RemoteMachineRpcProxyInput {
                workspace_id: "ws_plain".to_string(),
                target_machine_id: "m_target".to_string(),
                requester_user_id: "u_owner".to_string(),
                verified_session_control: false,
                method: "local-project/control".to_string(),
                params: json!({ "request": { "type": "create" } }),
                timeout_ms: 5_000,
            })
            .await
            .unwrap();
        assert_eq!(out_closed["ok"], false);
        assert_eq!(out_closed["code"], "remote_rpc_unavailable");
        cancel_closed.cancel();
    }
}
