//! Sealed `rpc-secret` v2 prepare/execute exchange for `machine/git-host-control`
//! over plaintext Loro Streams RPC.
use super::{CloudCoordinator, WorkspaceCloudLink, WorkspaceId};
use lody_core::e2ee::rpc_secret::{
    RpcSecretEnvelopeV2, RpcSecretPublicKeyV2, RpcSecretRecipientV2,
    encrypt_rpc_secret_v2_with_max_chars,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;
use zeroize::Zeroizing;

pub(super) const GIT_HOST_CONTROL_METHOD: &str = "machine/git-host-control";
const GIT_HOST_CONTROL_RESPONSE_TYPE: &str = "machine/git-host-control_response";
const MAX_OPEN_GIT_HOST_EXCHANGES: usize = 256;
const EXCHANGE_LIFETIME_MS: u64 = 60_000;
const REQUEST_MAX_SEALED_CHARS: usize = 131_072;
const RESULT_MAX_SEALED_CHARS: usize = 4 * 1024 * 1024;

pub(super) struct PendingGitHostExchange {
    expires_at: u64,
    nonce: String,
    recipient: RpcSecretRecipientV2,
}

pub(super) type GitHostExchanges = BTreeMap<String, PendingGitHostExchange>;

pub(super) fn git_host_exchange_context(
    ws: &str,
    mid: &str,
    request_id: &str,
    runtime_nonce: &str,
) -> Option<String> {
    Result::ok(serde_json::to_string(&[
        GIT_HOST_CONTROL_METHOD,
        ws,
        mid,
        request_id,
        runtime_nonce,
    ]))
}

pub(super) fn expire_git_host_exchanges(open: &mut GitHostExchanges, now: u64) {
    open.retain(|_, entry| {
        if entry.expires_at <= now {
            entry.recipient.dispose();
            false
        } else {
            true
        }
    });
}

impl CloudCoordinator {
    pub(super) async fn git_host_exchange(
        self: &Arc<Self>,
        link: &WorkspaceCloudLink,
        open: &mut GitHostExchanges,
        params: &Value,
    ) -> Result<Value, String> {
        let ws = &link.workspace_id;
        let mid = &self.ctx.machine_id;
        let now = self.ctx.clock.now_epoch_ms().as_u64();
        expire_git_host_exchanges(open, now);

        let request_id = params
            .get("requestId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 256)
            .ok_or_else(|| "Git host remote request missing requestId.".to_owned())?;
        let action = params
            .get("action")
            .and_then(Value::as_str)
            .ok_or_else(|| "Git host remote request missing action.".to_owned())?;

        match action {
            "prepare" => {
                if open.len() >= MAX_OPEN_GIT_HOST_EXCHANGES || open.contains_key(request_id) {
                    return Err("Git host remote request could not be prepared.".to_owned());
                }
                if let Some(ver) = params.get("rpcSecretVersion")
                    && ver.as_u64() != Some(2)
                {
                    return Err("Unsupported rpc-secret version.".to_owned());
                }
                let recipient = RpcSecretRecipientV2::generate()
                    .map_err(|_| "Git host remote request could not be prepared.".to_owned())?;
                let public_key = recipient.public_key().clone();
                let runtime_nonce = format!("gh-{}", public_key.key_id);
                let expires_at = now.saturating_add(EXCHANGE_LIFETIME_MS);
                open.insert(
                    request_id.to_owned(),
                    PendingGitHostExchange {
                        expires_at,
                        nonce: runtime_nonce.clone(),
                        recipient,
                    },
                );
                Ok(json!({
                    "type": GIT_HOST_CONTROL_RESPONSE_TYPE,
                    "machineId": mid,
                    "success": true,
                    "action": "prepare",
                    "requestId": request_id,
                    "runtimeNonce": runtime_nonce,
                    "operationPublicKey": public_key,
                    "expiresAt": expires_at,
                }))
            }
            "execute" => {
                let runtime_nonce = params
                    .get("runtimeNonce")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Git host remote request expired.".to_owned())?;
                let mut pending = match open.remove(request_id) {
                    Some(entry) => entry,
                    None => return Err("Git host remote request expired.".to_owned()),
                };
                if pending.expires_at < now || pending.nonce != runtime_nonce {
                    pending.recipient.dispose();
                    return Err("Git host remote request expired.".to_owned());
                }
                let context = git_host_exchange_context(ws, mid, request_id, runtime_nonce)
                    .ok_or_else(|| "Git host remote request context error.".to_owned())?;
                let envelope: RpcSecretEnvelopeV2 =
                    serde_json::from_value(params["operationEnvelope"].clone()).map_err(|_| {
                        pending.recipient.dispose();
                        "Invalid Git host operation envelope.".to_owned()
                    })?;
                let plain_res = pending.recipient.decrypt_with_max_chars(
                    &envelope,
                    &context,
                    REQUEST_MAX_SEALED_CHARS,
                );
                pending.recipient.dispose();
                let plain = Zeroizing::new(
                    plain_res.map_err(|_| "Failed to decrypt Git host operation.".to_owned())?,
                );
                let response_key: RpcSecretPublicKeyV2 =
                    serde_json::from_value(params["responseKey"].clone())
                        .map_err(|_| "Invalid Git host response key.".to_owned())?;
                response_key
                    .validate()
                    .map_err(|_| "Invalid Git host response key.".to_owned())?;

                let operation: Value = serde_json::from_str(&plain)
                    .map_err(|_| "Invalid Git host operation payload.".to_owned())?;
                let handler = self
                    .ctx
                    .provider_check
                    .clone()
                    .ok_or_else(|| "Git host remote control unavailable.".to_owned())?;
                let workspace = WorkspaceId(ws.clone());
                let cancel = link.cancel.clone();
                let result = tokio::task::spawn_blocking(move || {
                    if cancel.is_cancelled() {
                        return Err("Git host remote control canceled.".to_owned());
                    }
                    handler(&workspace, GIT_HOST_CONTROL_METHOD, &operation, &|_| {})
                        .map_err(|err| err.message)
                })
                .await
                .map_err(|_| "Git host remote control task failed.".to_owned())??;

                let wrapped = Zeroizing::new(
                    serde_json::to_string(&json!({ "result": result }))
                        .map_err(|_| "Failed to serialize Git host result.".to_owned())?,
                );
                let result_envelope = encrypt_rpc_secret_v2_with_max_chars(
                    &response_key,
                    &wrapped,
                    &context,
                    RESULT_MAX_SEALED_CHARS,
                )
                .map_err(|_| "Failed to encrypt Git host result.".to_owned())?;

                Ok(json!({
                    "type": GIT_HOST_CONTROL_RESPONSE_TYPE,
                    "machineId": mid,
                    "success": true,
                    "action": "execute",
                    "requestId": request_id,
                    "runtimeNonce": runtime_nonce,
                    "resultEnvelope": result_envelope,
                }))
            }
            _ => Err("Unsupported Git host remote action.".to_owned()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_core::e2ee::rpc_secret::encrypt_rpc_secret_v2_with_max_chars;

    #[test]
    fn sealed_context_and_roundtrip_match_ts_wire_contract() {
        let ctx = git_host_exchange_context("ws_1", "m_1", "req-1", "nonce-1").unwrap();
        assert_eq!(
            ctx,
            r#"["machine/git-host-control","ws_1","m_1","req-1","nonce-1"]"#
        );
        let mut recipient = RpcSecretRecipientV2::generate().unwrap();
        let pubkey = recipient.public_key();
        let sealed = encrypt_rpc_secret_v2_with_max_chars(
            pubkey,
            r#"{"action":"list"}"#,
            &ctx,
            REQUEST_MAX_SEALED_CHARS,
        )
        .unwrap();
        let opened = recipient
            .decrypt_with_max_chars(&sealed, &ctx, REQUEST_MAX_SEALED_CHARS)
            .unwrap();
        assert_eq!(opened, r#"{"action":"list"}"#);
        recipient.dispose();
    }
}
