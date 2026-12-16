//! Device-note, notification-subkey, `rpc-secret v2`, and `machine/agent-config`
//! operations on [`LoroE2eeRuntimeEngine`].

use super::LoroE2eeRuntimeEngine;
use super::lifecycle::{optional_str, require_str};
use super::projection::{clean_device_label, load_device_notes, sample_runtime_and_project};
use crate::e2ee::{ClientE2eeEngine, VerifiedNamespaceEncryption};
use crate::rooms::{DEFAULT_REMOTE_ID, device_notes_flock_id, flock_put};
use crate::util::{is_hex_64, is_lowercase_hex_64, random_uuid_v4};
use lody_core::{
    RPC_SECRET_AGENT_CONFIG_MAX_SEALED_CHARS, RPC_SECRET_PUBLIC_KEY_V2_TYPE, RpcSecretPublicKeyV2,
    RpcSecretRecipientV2, agent_config_exchange_context, encrypt_rpc_secret_v2,
    encrypt_rpc_secret_v2_with_max_chars,
};
use lody_ports::{MachineId, PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_repo_client::loro_repo_types::FlockOp;
use serde_json::{Value, json};
use zeroize::Zeroizing;

impl LoroE2eeRuntimeEngine {
    /// Exports `notification-v1` derived subkeys for recent installed epochs (`export_notification_keys`).
    pub(super) async fn handle_export_notification_keys(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let max_count = payload
            .get("maxCount")
            .and_then(Value::as_u64)
            .map(|n| usize::try_from(n).unwrap_or(3))
            .unwrap_or(3);
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let keys = rt
            .derive_recent_notification_keys(max_count)
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let entries: Vec<Value> = keys
            .into_iter()
            .map(|k| {
                let subkey = Zeroizing::new(k.subkey);
                json!({
                    "epoch": k.epoch,
                    "subkeyHex": hex::encode(*subkey),
                })
            })
            .collect();
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "keys": entries,
            "state": state,
        }))
    }

    /// Lists devices from the verified ledger enriched with decrypted `${workspaceId}:dn` notes
    /// carrying `note` and explicit `noteUnverified: true`.
    pub(super) async fn handle_list_devices(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Value> {
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "devices": state["activeDevices"].clone(),
            "state": state,
        }))
    }

    /// Writes a single-write device note into the encrypted `${workspaceId}:dn` Flock document.
    pub(super) async fn handle_write_device_note(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let device_id = require_str(payload, "deviceId")?.to_ascii_lowercase();
        if !is_lowercase_hex_64(&device_id) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "payload.deviceId must be 64 lowercase hex characters",
            ));
        }
        let by = optional_str(payload, "by").unwrap_or("approver");
        let cleaned_label = optional_str(payload, "label").and_then(clean_device_label);
        let mode = self.workspace_security_mode(workspace_id);
        let verified_enc = VerifiedNamespaceEncryption::from_security_mode(workspace_id, &mode)?;
        if matches!(verified_enc, VerifiedNamespaceEncryption::Encrypted { .. }) {
            drop(self.seal_outbound_bytes(workspace_id, &[]).await?);
        }
        let existing = load_device_notes(self, workspace_id, &mode).await;

        let op: FlockOp = match by {
            "approver" => {
                if existing
                    .get(&device_id)
                    .is_some_and(|n| n.approved_at.is_some())
                {
                    return Ok(json!({ "workspaceId": workspace_id.0, "written": false }));
                }
                let at = payload
                    .get("at")
                    .and_then(Value::as_u64)
                    .filter(|&v| v > 0)
                    .unwrap_or_else(|| self.clock.now_epoch_ms().as_u64());
                let mut val = json!({ "v": 1, "at": at });
                if let Some(ref lbl) = cleaned_label
                    && let Some(obj) = val.as_object_mut()
                {
                    obj.insert("label".to_string(), json!(lbl));
                }
                flock_put(&["approved", &device_id], &val)?
            }
            "device" => {
                let Some(ref lbl) = cleaned_label else {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "payload.label must produce a non-empty device label",
                    ));
                };
                if existing.get(&device_id).is_some_and(|n| n.label.is_some()) {
                    return Ok(json!({ "workspaceId": workspace_id.0, "written": false }));
                }
                flock_put(&["self", &device_id], &json!({ "v": 1, "label": lbl }))?
            }
            other => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("unsupported device note author kind '{other}'"),
                ));
            }
        };

        let remote_id = match &verified_enc {
            VerifiedNamespaceEncryption::Encrypted { .. } => self
                .has_content_remote(workspace_id)
                .then(|| DEFAULT_REMOTE_ID.to_string()),
            VerifiedNamespaceEncryption::Plaintext => self
                .control_backend
                .profile()
                .typed_streams_sync_url()?
                .map(|_| DEFAULT_REMOTE_ID.to_string()),
        };
        let ns = self.repo_client.namespace(
            &workspace_id.0,
            verified_enc.into_namespace_config(remote_id),
        );
        let flock = ns.flock(device_notes_flock_id(workspace_id));
        flock
            .batch(vec![op], None)
            .await
            .map_err(crate::error::map_client_err)?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "deviceId": device_id,
            "written": true,
            "note": cleaned_label,
            "noteUnverified": cleaned_label.is_some(),
            "state": state,
        }))
    }

    fn ensure_v2_peer_supported(&self, payload: &Value) -> PortResult<()> {
        if !self
            .control_backend
            .profile()
            .discovery
            .capabilities
            .rpc_secret_v2
        {
            return Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                "rpc_secret_peer_unsupported: active server profile does not support rpc-secret v2",
            ));
        }
        if payload
            .get("peerCapabilities")
            .and_then(|c| c.get("rpcSecretV2"))
            .and_then(Value::as_bool)
            == Some(false)
        {
            return Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                "rpc_secret_peer_unsupported: peer machine does not advertise rpc-secret v2",
            ));
        }
        Ok(())
    }

    /// Sends an `rpc-secret v2` prepare/execute encrypted RPC (`rpc_secret_send`), strictly
    /// X-Wing only with zero P-256 fallback, failing with `rpc_secret_peer_unsupported` on legacy peers.
    pub(super) async fn handle_rpc_secret_send(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        self.ensure_v2_peer_supported(payload)?;
        let machine_id = MachineId(require_str(payload, "machineId")?.to_string());
        let method = require_str(payload, "method")?;
        let secret = Zeroizing::new(require_str(payload, "secret")?.to_string());
        let secret_field = optional_str(payload, "secretField").unwrap_or("apiKey");
        let request_id = match optional_str(payload, "requestId") {
            Some(s) => s.to_string(),
            None => random_uuid_v4()?,
        };
        let prepare_method =
            optional_str(payload, "prepareMethod").unwrap_or("machine/prepare-rpc-secret");
        let remote_rpc = self.active_remote_rpc()?;

        let prepare_intent = optional_str(payload, "prepareIntent").map(ToOwned::to_owned);
        let prepared = remote_rpc
            .send_feature_rpc(
                workspace_id,
                &machine_id,
                &format!("{request_id}:prepare"),
                prepare_method,
                json!({ "method": method, "requestId": request_id }),
                prepare_intent,
            )
            .await?;

        let raw_pk = prepared
            .result
            .get("publicKey")
            .or_else(|| prepared.result.get("operationKey"))
            .unwrap_or(&prepared.result);
        let pk_type = raw_pk.get("type").and_then(Value::as_str);
        if pk_type != Some(RPC_SECRET_PUBLIC_KEY_V2_TYPE) {
            return Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                format!(
                    "rpc_secret_peer_unsupported: peer returned unsupported key type {:?}",
                    pk_type.unwrap_or("missing")
                ),
            ));
        }
        let recipient_pk: RpcSecretPublicKeyV2 =
            serde_json::from_value(raw_pk.clone()).map_err(|err| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("rpc_secret_peer_unsupported: invalid v2 key: {err}"),
                )
            })?;
        let _validated_pk = recipient_pk.validate()?;

        let context = if let Some(explicit) = optional_str(payload, "context") {
            explicit.to_string()
        } else {
            serde_json::to_string(&(method, &workspace_id.0, &machine_id.0, &request_id))
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
        };
        let envelope = encrypt_rpc_secret_v2(&recipient_pk, &secret, &context)?;

        let mut params = payload.get("params").cloned().unwrap_or_else(|| json!({}));
        let Some(params_obj) = params.as_object_mut() else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "payload.params must be a JSON object",
            ));
        };
        params_obj.insert(
            secret_field.to_string(),
            serde_json::to_value(&envelope)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?,
        );

        let execute_intent = optional_str(payload, "e2eeIntent").map(ToOwned::to_owned);
        let reply = remote_rpc
            .send_feature_rpc(
                workspace_id,
                &machine_id,
                &request_id,
                method,
                params,
                execute_intent,
            )
            .await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "machineId": machine_id.0,
            "requestId": request_id,
            "method": method,
            "responderDevice": reply.responder_device_id,
            "result": reply.result,
        }))
    }

    /// Executes `machine/agent-config` over two-step `rpc-secret v2` prepare/execute exchange,
    /// computing owner-only `agentBlock` (`not-owner`/`outdated`/`encrypted`) and supporting
    /// `list`, `save`, `delete`, `setup_retry`/`setup-retry`, `setup_cancel`/`setup-cancel`,
    /// `review` (`needsReview` `keep`/`remove`), `approvals`, `approve`, and `revoke`.
    pub(super) async fn handle_agent_config(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let machine_id = MachineId(require_str(payload, "machineId")?.to_string());
        let is_owner = payload
            .get("isOwner")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let snap = sample_runtime_and_project(self, workspace_id).await?;
        let peer_owns_agent_config = payload
            .get("peerCapabilities")
            .and_then(|c| c.get("machineOwnsAgentConfig"))
            .and_then(Value::as_bool)
            .unwrap_or(true);

        if let Some(block) = resolve_agent_block(
            is_owner,
            self.control_backend
                .profile()
                .discovery
                .capabilities
                .rpc_secret_v2
                && payload
                    .get("peerCapabilities")
                    .and_then(|c| c.get("rpcSecretV2"))
                    .and_then(Value::as_bool)
                    != Some(false)
                && peer_owns_agent_config,
            &snap.json_state,
        ) {
            return Ok(json!({
                "workspaceId": workspace_id.0,
                "machineId": machine_id.0,
                "agentBlock": block,
                "blocked": true,
            }));
        }

        let op_raw = require_str(payload, "operation")?;
        let op_canonical = match op_raw {
            "setup_retry" => "setup-retry",
            "setup_cancel" => "setup-cancel",
            other => other,
        };
        let operation_id = match optional_str(payload, "operationId") {
            Some(s) => s.to_string(),
            None => random_uuid_v4()?,
        };
        let operation = build_agent_config_operation(op_canonical, &operation_id, payload)?;

        let remote_rpc = self.active_remote_rpc()?;
        let outcome = match self
            .run_agent_config_exchange(workspace_id, &machine_id, &operation, payload, remote_rpc)
            .await
        {
            Ok(ok) => ok,
            Err(err) if err.disposition.is_retryable() => {
                self.run_agent_config_exchange(
                    workspace_id,
                    &machine_id,
                    &operation,
                    payload,
                    remote_rpc,
                )
                .await?
            }
            Err(err) => return Err(err),
        };

        Ok(json!({
            "workspaceId": workspace_id.0,
            "machineId": machine_id.0,
            "agentBlock": Value::Null,
            "operationId": operation_id,
            "outcome": outcome,
        }))
    }

    async fn run_agent_config_exchange(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
        operation: &Value,
        payload: &Value,
        remote_rpc: &dyn crate::host_bridge::RemoteMachineRpcPort,
    ) -> PortResult<Value> {
        let exchange_id = random_uuid_v4()?;
        let prepare_req_id = format!("{exchange_id}:prepare");
        let execute_req_id = format!("{exchange_id}:execute");

        let prepare_reply = remote_rpc
            .send_feature_rpc(
                workspace_id,
                machine_id,
                &prepare_req_id,
                "machine/agent-config",
                json!({
                    "action": "prepare",
                    "exchangeId": exchange_id,
                }),
                optional_str(payload, "prepareIntent").map(ToOwned::to_owned),
            )
            .await?;

        let raw_op_key = prepare_reply.result.get("operationKey").ok_or_else(|| {
            PortError::new(
                PortErrorKind::CapabilityUnavailable,
                "rpc_secret_peer_unsupported: machine/agent-config prepare missing operationKey",
            )
        })?;
        let key_type = raw_op_key.get("type").and_then(Value::as_str);
        if key_type != Some(RPC_SECRET_PUBLIC_KEY_V2_TYPE) {
            return Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                format!(
                    "rpc_secret_peer_unsupported: machine/agent-config requires v2 key, got {:?}",
                    key_type.unwrap_or("missing")
                ),
            ));
        }
        let op_key: RpcSecretPublicKeyV2 =
            serde_json::from_value(raw_op_key.clone()).map_err(|err| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("rpc_secret_peer_unsupported: invalid v2 operationKey: {err}"),
                )
            })?;
        let _validated_op_key = op_key.validate()?;

        let op_context = agent_config_exchange_context(
            "operation",
            &workspace_id.0,
            &machine_id.0,
            &prepare_reply.responder_device_id,
            &exchange_id,
        )?;
        let op_json = Zeroizing::new(
            serde_json::to_string(operation)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?,
        );
        let op_envelope = encrypt_rpc_secret_v2_with_max_chars(
            &op_key,
            &op_json,
            &op_context,
            RPC_SECRET_AGENT_CONFIG_MAX_SEALED_CHARS,
        )?;

        let mut recipient = RpcSecretRecipientV2::generate()?;
        let res = remote_rpc
            .send_feature_rpc(
                workspace_id,
                machine_id,
                &execute_req_id,
                "machine/agent-config",
                json!({
                    "action": "execute",
                    "exchangeId": exchange_id,
                    "operationEnvelope": op_envelope,
                    "responseKey": recipient.public_key(),
                }),
                optional_str(payload, "executeIntent").map(ToOwned::to_owned),
            )
            .await;
        let reply = match res {
            Ok(r) => r,
            Err(err) => {
                recipient.dispose();
                return Err(err);
            }
        };

        if reply.responder_device_id != prepare_reply.responder_device_id {
            recipient.dispose();
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "machine/agent-config responder device changed between prepare and execute",
            ));
        }
        let raw_outcome_env = reply
            .result
            .get("outcomeEnvelope")
            .ok_or_else(|| {
                recipient.dispose();
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "machine/agent-config execute missing outcomeEnvelope",
                )
            })?
            .clone();
        let outcome_env: lody_core::RpcSecretEnvelopeV2 = serde_json::from_value(raw_outcome_env)
            .map_err(|e| {
            recipient.dispose();
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid outcomeEnvelope: {e}"),
            )
        })?;
        let out_context = agent_config_exchange_context(
            "outcome",
            &workspace_id.0,
            &machine_id.0,
            &prepare_reply.responder_device_id,
            &exchange_id,
        )?;
        let opened = recipient.decrypt_with_max_chars(
            &outcome_env,
            &out_context,
            RPC_SECRET_AGENT_CONFIG_MAX_SEALED_CHARS,
        );
        recipient.dispose();
        let outcome_str = opened?;
        let outcome: Value = serde_json::from_str(&outcome_str).map_err(|e| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid machine/agent-config outcome JSON: {e}"),
            )
        })?;
        Ok(outcome)
    }
}

fn resolve_agent_block(
    is_owner: bool,
    supports_agent_config_v2: bool,
    json_state: &Value,
) -> Option<&'static str> {
    if !is_owner {
        return Some("not-owner");
    }
    if !supports_agent_config_v2 {
        return Some("outdated");
    }
    let phase = json_state
        .get("phase")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !matches!(phase, "unlocked" | "plaintext") {
        return Some("encrypted");
    }
    None
}

fn build_agent_config_operation(
    action: &str,
    operation_id: &str,
    payload: &Value,
) -> PortResult<Value> {
    match action {
        "list" | "approvals" => Ok(json!({ "action": action })),
        "save" => {
            let expected_revision = payload
                .get("expectedRevision")
                .cloned()
                .unwrap_or(Value::Null);
            if !expected_revision.is_null()
                && expected_revision.as_u64().filter(|&r| r > 0).is_none()
            {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "agent_config save expectedRevision must be null or positive integer",
                ));
            }
            let config = payload.get("config").cloned().ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "agent_config save requires payload.config",
                )
            })?;
            let mut op = json!({
                "action": "save",
                "operationId": operation_id,
                "expectedRevision": expected_revision,
                "config": config,
            });
            if let Some(setup) = payload.get("setup").and_then(Value::as_bool)
                && let Some(obj) = op.as_object_mut()
            {
                obj.insert("setup".to_string(), json!(setup));
            }
            Ok(op)
        }
        "delete" => {
            let id = require_str(payload, "id")?;
            let expected_revision = payload
                .get("expectedRevision")
                .and_then(Value::as_u64)
                .filter(|&r| r > 0)
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "agent_config delete requires positive expectedRevision",
                    )
                })?;
            Ok(json!({
                "action": "delete",
                "operationId": operation_id,
                "id": id,
                "expectedRevision": expected_revision,
            }))
        }
        "setup-retry" | "setup-cancel" => {
            let id = require_str(payload, "id")?;
            Ok(json!({
                "action": action,
                "operationId": operation_id,
                "id": id,
            }))
        }
        "review" => {
            let id = require_str(payload, "id")?;
            let expected_revision = payload
                .get("expectedRevision")
                .and_then(Value::as_u64)
                .filter(|&r| r > 0)
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "agent_config review requires positive expectedRevision",
                    )
                })?;
            let decision = require_str(payload, "decision")?;
            if !matches!(decision, "keep" | "remove") {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "agent_config review decision must be 'keep' or 'remove'",
                ));
            }
            Ok(json!({
                "action": "review",
                "operationId": operation_id,
                "id": id,
                "expectedRevision": expected_revision,
                "decision": decision,
            }))
        }
        "approve" | "revoke" => {
            let hash = require_str(payload, "hash")?;
            if !is_hex_64(hash) {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "agent_config approve/revoke hash must be 64-char hex",
                ));
            }
            Ok(json!({
                "action": action,
                "operationId": operation_id,
                "hash": hash,
            }))
        }
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("unsupported agent_config operation '{other}'"),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_bridge::ClientHostBridge;
    use async_trait::async_trait;
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
        ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, StreamsSyncToken, UserId, VirtualClock,
        WorkspaceSecurityMode,
    };
    use loro_e2ee::MemE2eeStore;
    use loro_repo_client::loro_repo_types::{ClientEnvelope, decode_json_body};
    use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, duplex};

    struct TestBackend(ServerProfile);

    #[async_trait]
    impl AuthAndAccessPort for TestBackend {
        async fn verify_machine_access(
            &self,
            _check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        async fn verify_delegated_machine_access(
            &self,
            _check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        async fn register_machine(&self, _w: &WorkspaceId, _m: &MachineId) -> PortResult<()> {
            Ok(())
        }
        async fn current_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(None)
        }
    }

    #[async_trait]
    impl StreamsTokenPort for TestBackend {
        async fn mint_streams_sync_token(&self, _w: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
        async fn mint_streams_sync_token_with_host_auth(
            &self,
            _w: &WorkspaceId,
            _tok: &str,
        ) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
    }

    impl LodyControlBackend for TestBackend {
        fn profile(&self) -> &ServerProfile {
            &self.0
        }
        fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
            self
        }
        fn streams_tokens(&self) -> &dyn StreamsTokenPort {
            self
        }
    }

    struct TestBridge;

    #[async_trait]
    impl ClientHostBridge for TestBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            Ok(None)
        }
    }

    #[tokio::test]
    async fn write_device_note_rejects_unknown_security_mode_fail_closed() {
        let (client_io, server_io) = duplex(16 * 1024);
        let wire_requests = Arc::new(AtomicUsize::new(0));
        let wire_requests_srv = Arc::clone(&wire_requests);
        let srv = tokio::spawn(async move {
            let (mut reader, _writer) = tokio::io::split(server_io);
            let mut len_buf = [0u8; 4];
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut buf = vec![0u8; len];
                if reader.read_exact(&mut buf).await.is_err() {
                    break;
                }
                if decode_json_body::<ClientEnvelope>(&buf).is_ok() {
                    wire_requests_srv.fetch_add(1, Ordering::SeqCst);
                }
            }
        });
        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-dn".to_string(),
                control_api_url: "https://api.lody.ai/api".to_string(),
                auth_issuer_url: "https://api.lody.ai".to_string(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: Some("https://streams.lody.ai".to_string()),
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities::local_only(),
            },
            network: BackendNetworkPolicy::default(),
        };
        let engine = LoroE2eeRuntimeEngine::new(
            repo_client,
            Arc::new(TestBackend(profile)),
            Arc::new(TestBridge),
            Arc::new(MemE2eeStore::new()),
            Arc::new(VirtualClock::new(1_000)),
        );
        let ws = WorkspaceId("ws-unknown-dn".to_string());
        assert_eq!(
            engine.workspace_security_mode(&ws),
            WorkspaceSecurityMode::Unknown
        );

        let err = engine
            .handle_write_device_note(
                &ws,
                &json!({
                    "deviceId": "11".repeat(32),
                    "by": "approver",
                    "label": "iPhone"
                }),
            )
            .await
            .expect_err("Unknown security mode must fail closed before opening namespace");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(wire_requests.load(Ordering::SeqCst), 0);
        srv.abort();
    }
}
