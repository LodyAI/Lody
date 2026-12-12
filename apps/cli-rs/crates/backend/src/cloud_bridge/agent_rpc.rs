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
type Exchanges = BTreeMap<String, (u64, RpcSecretRecipientV2)>;

fn response_target<'a>(req: &'a Value, ws: &str, mid: &str, now: u64) -> Option<&'a str> {
    let expires = req["expiresAt"].as_u64()?;
    if !matches!(
        req["method"].as_str()?,
        METHOD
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

impl CloudCoordinator {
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
                let operation: Value = serde_json::from_str(&plain).ok()?;
                let write = operation["action"] != "list" && operation["action"] != "approvals";
                let sync = Arc::clone(&self.ctx.sync_port);
                let workspace = WorkspaceId(ws.clone());
                let cancel = link.cancel.clone();
                let outcome = tokio::task::spawn_blocking(move || {
                    if cancel.is_cancelled() {
                        return None;
                    }
                    sync.control_machine_agents(&workspace, operation).ok()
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
        offset: &mut Option<String>,
        open: &mut Exchanges,
    ) -> Option<()> {
        let ws = &link.workspace_id;
        let mid = &self.ctx.machine_id;
        let snap = link
            .auth
            .current_or_proactive_refresh(self.as_ref())
            .await
            .ok()?;
        let stream = durable_stream_url(&snap.gateway_base_url, &format!("{ws}:rpc:req:{mid}"));
        let client = self.convex.http_client();
        let token = snap.token.expose_secret();
        if offset.is_none() {
            let made = client
                .put(&stream)
                .bearer_auth(token)
                .header("Content-Type", "application/json")
                .header("Stream-TTL", "86400")
                .send()
                .await
                .ok()?;
            if !made.status().is_success() && made.status() != reqwest::StatusCode::CONFLICT {
                return None;
            }
            let head = client
                .head(&stream)
                .bearer_auth(token)
                .send()
                .await
                .ok()?
                .error_for_status()
                .ok()?;
            *offset = Some(
                head.headers()
                    .get("Stream-Next-Offset")?
                    .to_str()
                    .ok()?
                    .to_string(),
            );
            let sync = Arc::clone(&self.ctx.sync_port);
            let workspace = WorkspaceId(ws.clone());
            tokio::task::spawn_blocking(move || {
                sync.control_machine_agents(&workspace, json!({"action":"list"}))
            })
            .await
            .ok()?
            .ok()?;
            self.push_room_delta(ws, DataPlaneRoom::Meta).await;
            self.push_room_delta(
                ws,
                DataPlaneRoom::FlockDoc {
                    flock_doc_id: format!("{ws}:mf:{mid}"),
                },
            )
            .await;
        }
        let mut res = client
            .get(format!(
                "{stream}?offset={}&live=long-poll",
                lody_ports::encode_uri_component(offset.as_deref()?)
            ))
            .timeout(Duration::from_secs(65))
            .bearer_auth(token)
            .send()
            .await
            .ok()?;
        if res.status() == reqwest::StatusCode::NOT_FOUND {
            *offset = None;
            return None;
        }
        if !res.status().is_success() {
            return None;
        }
        let next = res
            .headers()
            .get("Stream-Next-Offset")?
            .to_str()
            .ok()?
            .to_string();
        let mut body = Vec::new();
        while let Some(chunk) = res.chunk().await.ok()? {
            if body.len() + chunk.len() > 16 * 1024 * 1024 {
                *offset = Some(next);
                return None;
            }
            body.extend_from_slice(&chunk);
        }
        *offset = Some(next);
        if body.is_empty() {
            return Some(());
        }
        let requests: Vec<Value> = serde_json::from_slice(&body).ok()?;
        for req in requests {
            let Some(reply) =
                response_target(&req, ws, mid, self.ctx.clock.now_epoch_ms().as_u64())
            else {
                continue;
            };
            let method = req["method"].as_str()?;
            let mut response = json!({"jsonrpc":"2.0","method":method,"id":req["id"],"rpcVersion":"1","machineId":mid});
            let result = match method {
                METHOD => self.agent_exchange(link, open, &req["params"]).await,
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
            let target = durable_stream_url(&snap.gateway_base_url, reply);
            if !client
                .post(target)
                .bearer_auth(token)
                .json(&response)
                .send()
                .await
                .is_ok_and(|r| r.status().is_success())
            {
                lody_telemetry::tracing::warn!(
                    op = "agent_config.reply",
                    "Agent configuration response unavailable"
                );
            }
        }
        Some(())
    }

    pub(super) fn spawn_agent_rpc(self: &Arc<Self>, link: Arc<WorkspaceCloudLink>) {
        let owner = Arc::clone(self);
        let scope = Arc::clone(&link);
        scope.spawn(async move {
            let probes=Arc::new(tokio::sync::Semaphore::new(6));
            let mut logins=super::provider::Logins::default();
            let mut open = Exchanges::new();
            let mut offset = None;
            let mut delay = 1;
            loop {
                tokio::select! {
                    _=link.cancel.cancelled()=>return,
                    result=owner.agent_poll(&link,&probes,&mut logins,&mut offset,&mut open)=>{
                        if result.is_some(){delay=1;continue}
                        if link.auth.is_revoked(){return}
                        lody_telemetry::tracing::warn!(op="agent_config.listen","Agent configuration channel unavailable");
                        tokio::select!{
                            _=link.cancel.cancelled()=>return,
                            _=tokio::time::sleep(Duration::from_secs(delay))=>{}
                        }
                        delay=(delay*2).min(30);
                    }
                }
            }
        });
    }
}
