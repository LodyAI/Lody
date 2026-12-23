//! `machine/sorbet-control` on ordinary Streams: a sealed prepare/execute exchange, as in
//! `packages/loro-streams-rpc/src/machine-rpc-server.ts`.

use super::{CloudCoordinator, WorkspaceCloudLink, WorkspaceId};
use lody_core::e2ee::rpc_secret::{
    RpcSecretPublicKeyV2, RpcSecretRecipientV2, encrypt_rpc_secret_v2_with_max_chars,
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;
use zeroize::Zeroizing;

pub(super) const METHOD: &str = "machine/sorbet-control";
const MAX_RESULT_CHARS: usize = 524_288 + 1_600;
const MAX_PENDING: usize = 256;
const PREPARE_TTL_MS: u64 = 60_000;

struct Pending {
    recipient: RpcSecretRecipientV2,
    nonce: String,
    expires_at: u64,
}

/// Prepared exchanges of one workspace connection; each can be executed once.
#[derive(Default)]
pub(super) struct SorbetExchanges(Mutex<BTreeMap<String, Pending>>);

impl SorbetExchanges {
    fn prepare(&self, params: &Value, machine_id: &str, nonce: String, now: u64) -> Option<Value> {
        let id = params["requestId"]
            .as_str()
            .filter(|id| !id.is_empty() && id.len() <= 256)?;
        if params["rpcSecretVersion"] != 2 {
            return None;
        }
        let mut pending = self.0.lock();
        pending.retain(|_, entry| entry.expires_at > now);
        if pending.len() >= MAX_PENDING || pending.contains_key(id) {
            return None;
        }
        let recipient = RpcSecretRecipientV2::generate().ok()?;
        let expires_at = now + PREPARE_TTL_MS;
        let response = json!({
            "type": "machine/sorbet-control_response", "machineId": machine_id, "success": true,
            "action": "prepare", "requestId": id, "runtimeNonce": nonce,
            "operationPublicKey": recipient.public_key(), "expiresAt": expires_at,
        });
        pending.insert(
            id.to_owned(),
            Pending {
                recipient,
                nonce,
                expires_at,
            },
        );
        Some(response)
    }

    fn execute(
        &self,
        params: &Value,
        workspace_id: &str,
        machine_id: &str,
        now: u64,
        run: impl FnOnce(&str, &Value) -> Option<Value>,
    ) -> Option<Value> {
        let id = params["requestId"].as_str()?;
        let entry = self.0.lock().remove(id)?;
        if entry.expires_at < now || params["runtimeNonce"] != entry.nonce.as_str() {
            return None;
        }
        let reply_key: RpcSecretPublicKeyV2 =
            serde_json::from_value(params["responseKey"].clone()).ok()?;
        reply_key.validate().ok()?;
        let envelope = serde_json::from_value(params["operationEnvelope"].clone()).ok()?;
        let context =
            serde_json::to_string(&(METHOD, workspace_id, machine_id, id, &entry.nonce)).ok()?;
        let plain = Zeroizing::new(entry.recipient.decrypt(&envelope, &context).ok()?);
        let operation: Value = serde_json::from_str(&plain).ok()?;
        let method = operation["method"]
            .as_str()
            .filter(|method| method.starts_with("sorbet/"))?;
        let result = run(method, &operation["params"])?;
        let sealed = encrypt_rpc_secret_v2_with_max_chars(
            &reply_key,
            &json!({ "result": result }).to_string(),
            &context,
            MAX_RESULT_CHARS,
        )
        .ok()?;
        Some(json!({
            "type": "machine/sorbet-control_response", "machineId": machine_id, "success": true,
            "action": "execute", "requestId": id, "runtimeNonce": entry.nonce,
            "resultEnvelope": sealed,
        }))
    }
}

impl CloudCoordinator {
    /// Answers in the background: a Sorbet operation may take seconds.
    pub(super) fn start_sorbet_control(
        self: &Arc<Self>,
        link: &Arc<WorkspaceCloudLink>,
        exchanges: &Arc<SorbetExchanges>,
        slots: &Arc<tokio::sync::Semaphore>,
        params: &Value,
        mut response: Value,
        reply: &str,
    ) {
        let owner = Arc::clone(self);
        let scope = Arc::clone(link);
        let exchanges = Arc::clone(exchanges);
        let permit = Arc::clone(slots).try_acquire_owned();
        let params = params.clone();
        let target = reply.to_owned();
        link.spawn(async move {
            let result =
                if let (Ok(_slot), Some(handler)) = (permit, owner.ctx.provider_check.clone()) {
                    let ws = WorkspaceId(scope.workspace_id.clone());
                    let machine_id = owner.ctx.machine_id.clone();
                    let now = owner.ctx.clock.now_epoch_ms().as_u64();
                    let nonce = owner.ctx.ids.next_uuid();
                    let active = Arc::clone(&scope);
                    tokio::task::spawn_blocking(move || {
                        if params["action"] == "prepare" {
                            return exchanges.prepare(&params, &machine_id, nonce, now);
                        }
                        exchanges.execute(&params, &ws.0, &machine_id, now, |method, params| {
                            if active.auth.is_revoked() || active.cancel.is_cancelled() {
                                return None;
                            }
                            handler(&ws, method, params, &|_| {}).ok()
                        })
                    })
                    .await
                    .ok()
                    .flatten()
                } else {
                    None
                };
            match result {
                Some(result) => response["result"] = result,
                None => {
                    response["error"] = json!({
                        "code": "request_failed",
                        "message": "Sorbet remote operation failed.",
                    });
                }
            }
            owner.send_provider_result(&scope, &target, &response).await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sealed_exchange_runs_once_and_hides_the_operation() {
        let exchanges = SorbetExchanges::default();
        let prepared = exchanges
            .prepare(
                &json!({"action":"prepare","requestId":"r1","rpcSecretVersion":2}),
                "m1",
                "nonce-1".into(),
                1_000,
            )
            .expect("prepared");
        let context =
            serde_json::to_string(&(METHOD, "ws1", "m1", "r1", "nonce-1")).expect("context");
        let key: RpcSecretPublicKeyV2 =
            serde_json::from_value(prepared["operationPublicKey"].clone()).expect("key");
        let answer = RpcSecretRecipientV2::generate().expect("recipient");
        let seal = |operation: Value| {
            encrypt_rpc_secret_v2_with_max_chars(
                &key,
                &operation.to_string(),
                &context,
                MAX_RESULT_CHARS,
            )
            .expect("seal")
        };
        let execute = json!({
            "action": "execute", "requestId": "r1", "runtimeNonce": "nonce-1",
            "operationEnvelope": seal(json!({"method":"sorbet/models-list","params":{"configId":"c"}})),
            "responseKey": answer.public_key(),
        });
        let reply = exchanges
            .execute(&execute, "ws1", "m1", 2_000, |method, params| {
                assert_eq!(
                    (method, &params["configId"]),
                    ("sorbet/models-list", &json!("c"))
                );
                Some(json!({"type":"sorbet/models-list","models":[]}))
            })
            .expect("executed");
        assert!(!reply.to_string().contains("models"));
        let envelope = serde_json::from_value(reply["resultEnvelope"].clone()).expect("envelope");
        let plain = answer
            .decrypt_with_max_chars(&envelope, &context, MAX_RESULT_CHARS)
            .expect("open");
        assert_eq!(
            serde_json::from_str::<Value>(&plain).expect("json"),
            json!({"result":{"type":"sorbet/models-list","models":[]}})
        );
        assert!(
            exchanges
                .execute(&execute, "ws1", "m1", 2_000, |_, _| panic!("replayed"))
                .is_none()
        );
    }

    #[test]
    fn expired_or_foreign_exchange_never_runs() {
        let exchanges = SorbetExchanges::default();
        for (id, nonce, now) in [("late", "n", 62_000), ("nonce", "other", 1_500)] {
            exchanges
                .prepare(
                    &json!({"requestId":id,"rpcSecretVersion":2}),
                    "m1",
                    "n".into(),
                    1_000,
                )
                .expect("prepared");
            let params = json!({"requestId":id,"runtimeNonce":nonce});
            assert!(
                exchanges
                    .execute(&params, "ws1", "m1", now, |_, _| panic!("must not run"))
                    .is_none()
            );
        }
    }
}
