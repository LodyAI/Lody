use super::{CloudCoordinator, DataPlaneRoom, WorkspaceCloudLink, WorkspaceId};
use crate::loro_streams::durable_stream_url;
use lody_core::e2ee::rpc_secret::{
    RpcSecretRecipientV2, machine_acp_authentication_input_secret_context,
    machine_acp_authorization_code_secret_context,
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    sync::{Arc, Weak},
};
use tokio::sync::{Semaphore, mpsc};
use tokio_util::sync::CancellationToken;

pub(super) type RefreshCancels = Arc<Mutex<BTreeMap<String, Arc<CancellationToken>>>>;

struct RefreshCancelGuard {
    id: String,
    token: Arc<CancellationToken>,
    map: RefreshCancels,
}

impl Drop for RefreshCancelGuard {
    fn drop(&mut self) {
        let mut map = self.map.lock();
        if map
            .get(&self.id)
            .is_some_and(|entry| Arc::ptr_eq(entry, &self.token))
        {
            map.remove(&self.id);
        }
    }
}

const AUTH: &str = "machine/acp-authenticate";
struct Login {
    local_id: String,
    recipient: RpcSecretRecipientV2,
}

/// Per workspace. Only live, locally allocated login IDs can receive follow-up input.
#[derive(Default)]
pub(super) struct Logins(BTreeMap<String, Weak<Login>>);
impl Logins {
    fn prepare(
        &mut self,
        p: &mut Value,
        ws: &str,
        mid: &str,
        local_id: String,
    ) -> Option<Arc<Login>> {
        self.0.retain(|_, v| v.strong_count() > 0);
        if p.get("authorizationCode").is_some() || p.get("authenticationInput").is_some() {
            return None;
        }
        let valid = |s: &&str| !s.trim().is_empty() && s.len() <= 1024 && !s.contains('\0');
        let id = p["requestId"].as_str().filter(valid)?.to_owned();
        if p["action"] == "start" {
            if p["rpcSecretVersion"] != 2 || self.0.contains_key(&id) {
                return None;
            }
            let login = Arc::new(Login {
                local_id,
                recipient: RpcSecretRecipientV2::generate().ok()?,
            });
            self.0.insert(id, Arc::downgrade(&login));
            p["requestId"] = json!(login.local_id);
            return Some(login);
        }
        let target = p["authenticationRequestId"]
            .as_str()
            .filter(valid)?
            .to_owned();
        let login = self.0.get(&target)?.upgrade()?;
        match p["action"].as_str()? {
            "cancel" => {}
            "submit-input" | "submit-code" => {
                let (field, context, max) = if p["action"] == "submit-code" {
                    (
                        "authorizationCode",
                        machine_acp_authorization_code_secret_context(ws, mid, &target),
                        4096,
                    )
                } else {
                    let interaction = p["interactionId"].as_str().filter(valid)?;
                    (
                        "authenticationInput",
                        machine_acp_authentication_input_secret_context(
                            ws,
                            mid,
                            &target,
                            interaction,
                        ),
                        65536,
                    )
                };
                let envelope = serde_json::from_value(p[format!("{field}Envelope")].take()).ok()?;
                let text = login.recipient.decrypt(&envelope, &context).ok()?;
                if text.trim().is_empty() || text.len() > max {
                    return None;
                }
                p[field] = Value::String(text);
            }
            _ => return None,
        }
        p["authenticationRequestId"] = json!(login.local_id);
        Some(login)
    }
}

impl CloudCoordinator {
    pub(super) async fn send_provider_result(
        self: &Arc<Self>,
        link: &WorkspaceCloudLink,
        reply: &str,
        body: &Value,
    ) {
        for delay in [0, 150, 500] {
            tokio::select! {_=link.cancel.cancelled()=>return, _=tokio::time::sleep(std::time::Duration::from_millis(delay))=>{}}
            let Ok(mut current) = link.auth.current_or_proactive_refresh(self.as_ref()).await
            else {
                return;
            };
            if link.cancel.is_cancelled() || link.auth.is_revoked() {
                return;
            }
            let convex = self.current_convex();
            for _auth_attempt in 0..2 {
                let target = durable_stream_url(&current.gateway_base_url, reply);
                let response = convex
                    .http_client()
                    .post(target)
                    .timeout(std::time::Duration::from_secs(8))
                    .bearer_auth(current.token.expose_secret())
                    .json(body)
                    .send()
                    .await;
                if let Ok(r) = response {
                    if r.status().is_success() {
                        link.auth.mark_auth_healthy(current.generation);
                        return;
                    }
                    if r.status() == reqwest::StatusCode::UNAUTHORIZED {
                        match link
                            .auth
                            .on_gateway_unauthorized(
                                current.generation,
                                "provider reply 401",
                                self.as_ref(),
                            )
                            .await
                        {
                            Ok(fresh) => {
                                current = fresh;
                                continue;
                            }
                            Err(_) => return,
                        }
                    }
                    if r.status() == reqwest::StatusCode::FORBIDDEN
                        || (r.status().is_client_error() && r.status().as_u16() != 429)
                    {
                        lody_telemetry::tracing::warn!(
                            op = "cloud_provider.reply",
                            status = r.status().as_u16(),
                            "Provider response rejected"
                        );
                        return;
                    }
                }
                break;
            }
        }
        lody_telemetry::tracing::warn!(
            op = "cloud_provider.reply",
            "Provider response unavailable"
        );
    }

    pub(super) fn start_provider(
        self: &Arc<Self>,
        link: &Arc<WorkspaceCloudLink>,
        slots: &Arc<Semaphore>,
        logins: &mut Logins,
        refresh_cancels: Option<&RefreshCancels>,
        req: &Value,
        mut response: Value,
    ) -> Result<(), &'static str> {
        let method = req["method"].as_str().ok_or("Missing method")?.to_owned();
        let mut params = req["params"].clone();
        let is_auth = method == AUTH;
        let followup = is_auth && params["action"] != "start";
        let permit = if followup {
            None
        } else {
            Some(
                Arc::clone(slots)
                    .try_acquire_owned()
                    .map_err(|_| "Provider checks are busy. Try again shortly.")?,
            )
        };
        let check = self
            .ctx
            .provider_check
            .clone()
            .ok_or("Provider service unavailable")?;
        let request_id = params["requestId"].clone();
        let login = if is_auth {
            Some(
                logins
                    .prepare(
                        &mut params,
                        &link.workspace_id,
                        &self.ctx.machine_id,
                        self.ctx.ids.next_uuid(),
                    )
                    .ok_or("The login expired or the encrypted request is invalid.")?,
            )
        } else {
            None
        };
        let reply = req["replyTo"]
            .as_str()
            .ok_or("Missing reply stream")?
            .to_owned();
        let owner = Arc::clone(self);
        let provider_link = Arc::clone(link);
        let config_id = params["configId"].clone();
        let auth_start = is_auth && !followup;
        let local_login = login.as_ref().map(|l| l.local_id.clone());
        let cancel_guard = if method == "machine/acp-capabilities-refresh"
            && let Some(cancels) = refresh_cancels
            && let Some(req_id) = req["id"].as_str().filter(|s| !s.is_empty())
        {
            let token = Arc::new(CancellationToken::new());
            cancels.lock().insert(req_id.to_owned(), Arc::clone(&token));
            Some(RefreshCancelGuard {
                id: req_id.to_owned(),
                token,
                map: Arc::clone(cancels),
            })
        } else {
            None
        };
        let cancel_token = cancel_guard.as_ref().map(|g| Arc::clone(&g.token));
        let task = async move {
            let _cancel_guard = cancel_guard;
            let ws = &provider_link.workspace_id;
            let workspace = WorkspaceId(ws.clone());
            let attempt = if auth_start {
                owner
                    .setup_control(&provider_link, json!({"action":"_attempt","id":config_id}))
                    .await
            } else {
                None
            };
            let (tx, mut rx) = mpsc::channel::<Value>(32);
            let work = tokio::task::spawn_blocking(move || {
                let _permit = permit;
                check(&workspace, &method, &params, &|event| {
                    // Skip intermediate download progress under load. All other
                    // events, including the result, wait for room in the channel.
                    let closed = if event["status"] == "downloading" {
                        matches!(
                            tx.try_send(event),
                            Err(mpsc::error::TrySendError::Closed(_))
                        )
                    } else {
                        tx.blocking_send(event).is_err()
                    };
                    if closed {
                        lody_telemetry::tracing::debug!("provider response stream closed");
                    }
                })
            });
            let deadline = tokio::time::sleep(std::time::Duration::from_secs(if auth_start {
                295
            } else {
                // Allow cold npx startup (ACP_COLD_NPX_INIT_TIMEOUT = 300s) to finish cleanly.
                310
            }));
            tokio::pin!(deadline);
            let mut authenticated = false;
            let mut explicit_cancel = false;
            loop {
                let ev = tokio::select! {
                    _=provider_link.cancel.cancelled()=>None,
                    _=async {
                        match cancel_token.as_ref() {
                            Some(tok) => tok.cancelled().await,
                            None => std::future::pending::<()>().await,
                        }
                    }=>{
                        explicit_cancel = true;
                        None
                    }
                    _=&mut deadline=>None,
                    v=rx.recv()=>{if v.is_none(){break}v}
                };
                let Some(mut event) = ev else {
                    drop(rx);
                    if auth_start
                        && !authenticated
                        && let (Some(check), Some(id)) =
                            (owner.ctx.provider_check.clone(), local_login)
                    {
                        let ws = WorkspaceId(ws.clone());
                        let _cancel = tokio::task::spawn_blocking(move || {
                            check(
                                &ws,
                                AUTH,
                                &json!({"action":"cancel","authenticationRequestId":id,"requestId":"cancel"}),
                                &|_| {},
                            )
                        });
                    }
                    if !provider_link.cancel.is_cancelled() {
                        if let Some(object) = response.as_object_mut() {
                            object.remove("result");
                        }
                        let message = if explicit_cancel {
                            "Provider operation cancelled"
                        } else if authenticated {
                            "Authentication succeeded, but capability verification timed out"
                        } else {
                            "Provider operation timed out"
                        };
                        response["error"] = json!({"code":"request_failed","message":message});
                        owner
                            .send_provider_result(&provider_link, &reply, &response)
                            .await;
                    }
                    return;
                };
                if auth_start && event["status"] == "authenticated" {
                    authenticated = true;
                    let refresh = tokio::time::sleep(std::time::Duration::from_secs(60));
                    if refresh.deadline() < deadline.deadline() {
                        deadline.set(refresh);
                    }
                }
                if let Some(active) = &login {
                    event["requestId"] = request_id.clone();
                    let key = active.recipient.public_key();
                    if event["status"] == "authorization" && event.get("interactionId").is_some() {
                        event["requiresAuthorizationConsent"] = json!(true);
                    }
                    if event["acceptsAuthorizationCode"] == true {
                        event["authorizationCodePublicKey"] = json!(key)
                    }
                    if matches!(
                        event["status"].as_str(),
                        Some("auth-methods" | "input-required")
                    ) || event["requiresAuthorizationConsent"] == true
                    {
                        event["authenticationInputPublicKey"] = json!(key)
                    }
                }
                response["result"] = event;
                owner
                    .send_provider_result(&provider_link, &reply, &response)
                    .await;
            }
            if let Ok(Ok(mut result)) = work.await {
                if is_auth {
                    result["requestId"] = request_id
                }
                let publish = result["type"] == "machine/acp-capabilities-refresh_response"
                    || result["capabilitiesRefreshed"] == true
                    || (result["authRequired"] == true
                        && result["authMethods"]
                            .as_array()
                            .is_some_and(|methods| !methods.is_empty()));
                if auth_start
                    && result["disposition"] == "authenticated"
                    && let Some(attempt) = attempt.filter(Value::is_number)
                {
                    let status = if result["capabilitiesRefreshed"] == true {
                        "verified"
                    } else if result["authRequired"] == true {
                        "awaiting-auth"
                    } else {
                        "failed"
                    };
                    owner
                        .settle_setup(
                            &provider_link,
                            &json!({"id":config_id,"attempt":attempt}),
                            status,
                            None,
                        )
                        .await;
                }
                response["result"] = result;
                if publish {
                    let room = DataPlaneRoom::FlockDoc {
                        flock_doc_id: format!("{ws}:mf:{}", owner.ctx.machine_id),
                    };
                    owner
                        .ctx
                        .local_push_sink
                        .notify_room_updated(ws, room.clone());
                    owner.push_room_delta(ws, room).await;
                }
            } else {
                if let Some(object) = response.as_object_mut() {
                    object.remove("result");
                }
                response["error"] = json!({"code":"request_failed","message":"Could not run the built-in provider. Check the saved configuration, runtime and sign-in method."});
            }
            owner
                .send_provider_result(&provider_link, &reply, &response)
                .await;
        };
        link.spawn(task);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_core::e2ee::rpc_secret::encrypt_rpc_secret_v2;

    #[test]
    fn login_input_is_bound_to_live_interaction_and_machine() {
        let mut logins = Logins::default();
        let mut start = json!({"requestId":"client","rpcSecretVersion":2,"action":"start"});
        let active = logins
            .prepare(&mut start, "ws", "machine", "local".into())
            .unwrap();
        assert_eq!(start["requestId"], "local");
        let context = machine_acp_authentication_input_secret_context(
            "ws",
            "machine",
            "client",
            "interaction",
        );
        let envelope =
            encrypt_rpc_secret_v2(active.recipient.public_key(), "synthetic", &context).unwrap();
        let input = json!({"requestId":"reply","action":"submit-input","authenticationRequestId":"client","interactionId":"interaction","authenticationInputEnvelope":envelope});
        let mut spoof = input.clone();
        spoof["authenticationInput"] = json!("plaintext");
        assert!(
            logins
                .prepare(&mut spoof, "ws", "machine", String::new())
                .is_none()
        );
        assert!(
            logins
                .prepare(&mut input.clone(), "ws", "other", String::new())
                .is_none()
        );
        let mut actual = input.clone();
        assert!(
            logins
                .prepare(&mut actual, "ws", "machine", String::new())
                .is_some()
        );
        assert_eq!(actual["authenticationInput"], "synthetic");
        assert_eq!(actual["authenticationRequestId"], "local");
        drop(active);
        assert!(
            logins
                .prepare(&mut input.clone(), "ws", "machine", String::new())
                .is_none()
        );
    }
}
