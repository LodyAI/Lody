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
}
