//! Member-signed `ExecutionIntentV2` records for encrypted workspaces.
//!
//! The host computes every content digest from the data it is about to persist or send;
//! callers never supply a digest or reach the device signing seed. Three closed uses:
//! - a member turn (`entry.e2eeIntent` / queued `mq[].e2eeIntent`, kind `MemberMessage`)
//!   bound to `(session, turn id, canonical input)` like `turnExecutionContent`;
//! - a permission answer (`outcome.e2eeIntent`, kind `PermissionResponse`) bound to
//!   `(session, request id, canonical prompt + outcome)` like `permissionResponseContent`;
//! - an encrypted write RPC (`params.e2eeIntent`, kind `MemberMessage`) bound to
//!   `(target, request id, {v, method, params})`, which the Rust machine gateway verifies.
//!
//! The module also owns the persistent per-installation Roost writer seed that native
//! hosts never supply (WebView keeps one per device in `upstream-roost-history.ts`).

use super::LoroE2eeRuntimeEngine;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_core::e2ee::rpc_secret::{E2eeFeatureTarget, E2eeRpcLane};
use lody_core::{
    ExecutionIntentSubject, IntentKind, canonical_intent_digest, e2ee_feature_target,
    e2ee_rpc_policy,
};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use serde_json::{Map, Value, json};
use std::path::Path;

/// Internal engine method: sign a member turn. Never routed from product RPC names,
/// which must start with `e2ee` and be S5-listed to reach the engine.
pub(crate) const SIGN_MEMBER_TURN: &str = "lodyInternal/signMemberTurn";
/// Internal engine method: sign a permission answer.
pub(crate) const SIGN_PERMISSION_RESPONSE: &str = "lodyInternal/signPermissionResponse";
/// Internal engine method: this installation's Roost writer seed (base64, 32 bytes).
pub(crate) const ROOST_WRITER_SEED: &str = "lodyInternal/roostWriterSeed";

const ROOST_WRITER_SEED_FILE: &str = "roost_writer_seed.bin";

fn invalid(msg: &str) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, msg.to_string())
}

fn required<'a>(params: &'a Value, key: &str) -> PortResult<&'a str> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid(&format!("invalid_params: {key} is required")))
}

/// Canonical bytes of what a member chose for a turn (`turnExecutionContent` /
/// `queuedInputEvidence`): the closed composer fields without `resume`, an empty MCP
/// selection meaning "none", and a prompt-only input expanded to one text block.
pub(crate) fn turn_execution_content(input_config: &Value) -> PortResult<String> {
    let config = input_config
        .as_object()
        .ok_or_else(|| invalid("e2ee_intent_input_invalid"))?;
    let complete = ["cliType", "agentType"].iter().all(|k| {
        config
            .get(*k)
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
    });
    let input = if complete {
        let mut chosen = Map::new();
        for key in [
            "prompt",
            "agentConfigId",
            "cliType",
            "agentType",
            "modeId",
            "modelId",
            "memory",
            "agentRoleId",
            "agentRoleRevision",
            "agentRoleSnapshot",
            "issuePRMentions",
            "_lodyAutomation",
        ] {
            if let Some(v) = config.get(key) {
                chosen.insert(key.to_string(), v.clone());
            }
        }
        let blocks = match config.get("inputBlocks").and_then(Value::as_array) {
            Some(blocks) if !blocks.is_empty() => Value::Array(blocks.clone()),
            _ => match config.get("prompt").and_then(Value::as_str) {
                Some(p) if !p.trim().is_empty() => json!([{ "type": "text", "text": p }]),
                _ => return Err(invalid("e2ee_intent_input_empty")),
            },
        };
        chosen.insert("inputBlocks".to_string(), blocks);
        for key in ["configOptionValues", "mcpServerIds"] {
            let non_empty = match config.get(key) {
                Some(Value::Object(m)) => !m.is_empty(),
                Some(Value::Array(a)) => !a.is_empty(),
                _ => false,
            };
            if non_empty {
                chosen.insert(key.to_string(), config[key].clone());
            }
        }
        Value::Object(chosen)
    } else {
        let mut chosen = config.clone();
        chosen.remove("resume");
        Value::Object(chosen)
    };
    lody_core::canonical_intent_json(&json!({ "v": 1, "input": input }))
}

fn strip_cid(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(strip_cid).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .filter(|(k, v)| k.as_str() != "$cid" && !v.is_null())
                .map(|(k, v)| (k.clone(), strip_cid(v)))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// Canonical prompt binding of a pending `tool_call` item carrying `permissionRequest`
/// (`extractPermissionResponsePrompt`).
pub(crate) fn permission_prompt_binding(item: &Value) -> PortResult<Value> {
    let request = item
        .get("permissionRequest")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid("e2ee_permission_prompt_missing"))?;
    let tool_call_id = item
        .get("toolCallId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| invalid("e2ee_permission_prompt_missing"))?;
    let raw_options = request
        .get("options")
        .or_else(|| item.get("options"))
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("e2ee_permission_prompt_missing"))?;
    let mut options = Vec::with_capacity(raw_options.len());
    for raw in raw_options {
        let (Some(option_id), Some(name)) = (
            raw.get("optionId").and_then(Value::as_str),
            raw.get("name").and_then(Value::as_str),
        ) else {
            return Err(invalid("e2ee_permission_prompt_invalid"));
        };
        let mut option = json!({ "optionId": option_id, "name": name });
        for key in ["kind", "description"] {
            if let Some(v) = raw.get(key).and_then(Value::as_str) {
                option[key] = json!(v);
            }
        }
        if let Some(meta) = raw.get("_meta").filter(|v| v.is_object()) {
            option["_meta"] = strip_cid(meta);
        }
        options.push(option);
    }
    let mut binding = json!({ "toolCallId": tool_call_id, "options": options });
    for key in ["title", "kind"] {
        if let Some(v) = item.get(key).and_then(Value::as_str) {
            binding[key] = json!(v);
        }
    }
    for key in ["content", "locations"] {
        if let Some(list) = item
            .get(key)
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty())
        {
            binding[key] = strip_cid(&Value::Array(list.clone()));
        }
    }
    if let Some(raw_input) = item.get("rawInput").filter(|v| v.is_object()) {
        binding["rawInput"] = strip_cid(raw_input);
    }
    if let Some(meta) = request.get("_meta").filter(|v| v.is_object()) {
        binding["_meta"] = strip_cid(meta);
    }
    Ok(binding)
}

/// Canonical content signed for a permission answer (`permissionResponseContent`).
pub(crate) fn permission_response_content(outcome: &Value, prompt: &Value) -> PortResult<String> {
    let mut clean = strip_cid(outcome);
    if let Some(map) = clean.as_object_mut() {
        map.remove("e2eeIntent");
    }
    lody_core::canonical_intent_json(&json!({ "v": 1, "outcome": clean, "prompt": prompt }))
}

fn sha256(content: &str) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    Sha256::digest(content.as_bytes()).into()
}

/// What an intent binds besides the workspace, genesis and verified ledger tip.
pub(crate) struct IntentBinding<'a> {
    pub kind: IntentKind,
    pub target_machine_id: &'a str,
    pub scope: &'a str,
    pub message_id: &'a str,
    pub content_digest: [u8; 32],
}

impl LoroE2eeRuntimeEngine {
    /// Signs `binding` with this device's ledger signing key at the verified ledger tip
    /// and returns the canonical 227-character base64url record.
    pub(crate) async fn sign_execution_intent(
        &self,
        ws: &WorkspaceId,
        binding: IntentBinding<'_>,
    ) -> PortResult<String> {
        let custody = self.unseal_workspace_custody(ws).await?;
        let genesis =
            lody_core::GenesisHash::parse_lowercase_hex(&custody.genesis_hash)?.into_bytes();
        let (head, length) = custody.checkpoint.ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "e2ee_intent_ledger_unverified: no verified ledger tip to sign against",
            )
        })?;
        let subject = ExecutionIntentSubject {
            kind: binding.kind,
            genesis,
            workspace_id: ws.0.clone(),
            target_machine_id: binding.target_machine_id.to_string(),
            scope: binding.scope.to_string(),
            message_id: binding.message_id.to_string(),
            content_digest: binding.content_digest,
            ledger_position: length.saturating_sub(1),
            ledger_head: head,
        };
        let seed = custody.signature_seed();
        subject
            .sign_record_with_device_seed(&seed, custody.device_id, &ProtocolProfile::LODY_V1)?
            .encode_base64url()
    }

    /// Signs an encrypted write-lane RPC exactly as the machine gateway re-derives it:
    /// `{v: 1, method, params}` without `e2eeIntent`, scoped to the policy target and
    /// bound to the encrypted request id. Read-lane methods carry no intent.
    pub(crate) async fn sign_rpc_intent(
        &self,
        ws: &WorkspaceId,
        target_machine_id: &str,
        request_id: &str,
        method: &str,
        params: &Value,
    ) -> PortResult<Option<String>> {
        if e2ee_rpc_policy(method).is_none_or(|p| p.lane != E2eeRpcLane::Write) {
            return Ok(None);
        }
        let mut signed_params = params.clone();
        if let Some(map) = signed_params.as_object_mut() {
            map.remove("e2eeIntent");
        }
        let scope = match e2ee_feature_target(method, &signed_params) {
            E2eeFeatureTarget::Session { session_id }
            | E2eeFeatureTarget::SessionRead { session_id } => session_id,
            E2eeFeatureTarget::Project { local_project_id } => local_project_id,
            E2eeFeatureTarget::Machine => target_machine_id.to_string(),
        };
        let content_digest =
            canonical_intent_digest(&json!({ "v": 1, "method": method, "params": signed_params }))?;
        self.sign_execution_intent(
            ws,
            IntentBinding {
                kind: IntentKind::MemberMessage,
                target_machine_id,
                scope: &scope,
                message_id: request_id,
                content_digest,
            },
        )
        .await
        .map(Some)
    }

    /// Handles the closed internal signing methods; `None` for every other method.
    pub(super) async fn handle_internal_intent(
        &self,
        method: &str,
        params: &Value,
    ) -> Option<PortResult<Value>> {
        let reply = match method {
            SIGN_MEMBER_TURN => self.internal_sign_turn(params).await,
            SIGN_PERMISSION_RESPONSE => self.internal_sign_permission(params).await,
            ROOST_WRITER_SEED => self
                .roost_writer_seed_b64()
                .map(|seed| json!({ "seedB64": seed })),
            _ => return None,
        };
        Some(reply)
    }

    fn encrypted_workspace(&self, params: &Value) -> PortResult<WorkspaceId> {
        let ws = WorkspaceId(required(params, "workspaceId")?.to_string());
        match self.pins.get(&ws) {
            Some(WorkspaceSecurityMode::Encrypted { .. }) => Ok(ws),
            _ => Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_intent_requires_encrypted_workspace",
            )),
        }
    }

    async fn internal_sign_turn(&self, params: &Value) -> PortResult<Value> {
        let ws = self.encrypted_workspace(params)?;
        let content = turn_execution_content(&params["inputConfig"])?;
        let intent = self
            .sign_execution_intent(
                &ws,
                IntentBinding {
                    kind: IntentKind::MemberMessage,
                    target_machine_id: required(params, "targetMachineId")?,
                    scope: required(params, "sessionId")?,
                    message_id: required(params, "messageId")?,
                    content_digest: sha256(&content),
                },
            )
            .await?;
        Ok(json!({ "e2eeIntent": intent }))
    }

    async fn internal_sign_permission(&self, params: &Value) -> PortResult<Value> {
        let ws = self.encrypted_workspace(params)?;
        let prompt = permission_prompt_binding(&params["item"])?;
        let content = permission_response_content(&params["outcome"], &prompt)?;
        let intent = self
            .sign_execution_intent(
                &ws,
                IntentBinding {
                    kind: IntentKind::PermissionResponse,
                    target_machine_id: required(params, "targetMachineId")?,
                    scope: required(params, "sessionId")?,
                    message_id: required(params, "requestId")?,
                    content_digest: sha256(&content),
                },
            )
            .await?;
        Ok(json!({ "e2eeIntent": intent }))
    }

    /// One Ed25519 Roost writer seed per installation, created on first use beside the
    /// client's scoped data. A lost file only starts a new writer identity.
    fn roost_writer_seed_b64(&self) -> PortResult<String> {
        let dir = self.legacy_ts_data_dir.read().clone().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "roost_writer_seed_unavailable: client data dir is not bound",
            )
        })?;
        load_or_create_seed(&dir.join(ROOST_WRITER_SEED_FILE)).map(|seed| STANDARD.encode(seed))
    }

    /// Removes the per-installation Ed25519 Roost writer seed (`roost_writer_seed.bin` and any
    /// stale `.tmp` file) from the bound scoped data directory. Ignores `NotFound`.
    pub fn delete_roost_writer_seed(&self) -> PortResult<()> {
        let Some(dir) = self.legacy_ts_data_dir.read().clone() else {
            return Ok(());
        };
        remove_seed_files(&dir.join(ROOST_WRITER_SEED_FILE))
    }
}

fn remove_seed_files(path: &Path) -> PortResult<()> {
    let io_err = |err: std::io::Error| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("roost_writer_seed_io: {err}"),
        )
    };
    for candidate in [path.to_path_buf(), path.with_extension("tmp")] {
        match std::fs::remove_file(&candidate) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(io_err(err)),
        }
    }
    Ok(())
}

fn load_or_create_seed(path: &Path) -> PortResult<[u8; 32]> {
    let io_err = |err: std::io::Error| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("roost_writer_seed_io: {err}"),
        )
    };
    // Only an absent file means "first use"; any other read failure surfaces.
    let existing = match std::fs::read(path) {
        Ok(bytes) => Some(bytes),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(err) => return Err(io_err(err)),
    };
    if let Some(bytes) = existing {
        return bytes
            .try_into()
            .map_err(|_| PortError::new(PortErrorKind::Internal, "roost_writer_seed_corrupt"));
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(io_err)?;
    }
    let seed = crate::util::random_bytes::<32>()?;
    let tmp = path.with_extension("tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    std::io::Write::write_all(&mut options.open(&tmp).map_err(io_err)?, &seed).map_err(io_err)?;
    // A concurrent first use keeps whichever seed landed first.
    match std::fs::hard_link(&tmp, path) {
        Ok(()) => {}
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            drop(std::fs::remove_file(&tmp));
            return load_or_create_seed(path);
        }
        Err(err) => return Err(io_err(err)),
    }
    drop(std::fs::remove_file(&tmp));
    Ok(seed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_core::ExecutionIntentV2;
    use loro_e2ee::loro_e2ee_core::pq_sig::derive_device_p384_key;

    // The machine re-derives the digest from what it stores; a member input signed over a
    // prompt-only config must equal the same input once its single text block is explicit.
    #[test]
    fn turn_content_is_stable_across_prompt_only_and_explicit_blocks() {
        let base = json!({ "prompt": "hi", "cliType": "custom", "agentType": "x",
                           "mcpServerIds": [], "resume": "acp-1" });
        let explicit = json!({ "prompt": "hi", "cliType": "custom", "agentType": "x",
                               "inputBlocks": [{ "type": "text", "text": "hi" }] });
        assert_eq!(
            turn_execution_content(&base).unwrap(),
            turn_execution_content(&explicit).unwrap()
        );
        let cleared = json!({ "prompt": "hi", "cliType": "custom", "agentType": "x",
                              "agentRoleId": null });
        assert_ne!(
            turn_execution_content(&cleared).unwrap(),
            turn_execution_content(&explicit).unwrap(),
            "an explicit Role clear is part of what the member chose"
        );
    }

    #[test]
    fn signed_rpc_intent_verifies_against_the_device_key() {
        let seed = [9u8; 32];
        let subject = ExecutionIntentSubject {
            kind: IntentKind::PermissionResponse,
            genesis: [1; 32],
            workspace_id: "ws".into(),
            target_machine_id: "m".into(),
            scope: "s".into(),
            message_id: "perm-req-1".into(),
            content_digest: sha256(
                &permission_response_content(
                    &json!({ "outcome": "selected", "optionId": "allow", "e2eeIntent": "x" }),
                    &json!({ "toolCallId": "t", "options": [] }),
                )
                .unwrap(),
            ),
            ledger_position: 3,
            ledger_head: [2; 32],
        };
        let encoded = subject
            .sign_record_with_device_seed(&seed, [7; 32], &ProtocolProfile::LODY_V1)
            .unwrap()
            .encode_base64url()
            .unwrap();
        let record = ExecutionIntentV2::decode_base64url(&encoded).unwrap();
        let key = derive_device_p384_key(&seed, &ProtocolProfile::LODY_V1);
        record.verify(key.public_key(), &subject).unwrap();
    }

    #[test]
    fn roost_writer_seed_is_stable_per_installation() {
        let dir = std::env::temp_dir().join(format!(
            "lody-roost-seed-{}",
            hex::encode(crate::util::random_bytes::<8>().unwrap())
        ));
        let path = dir.join(ROOST_WRITER_SEED_FILE);
        let first = load_or_create_seed(&path).unwrap();
        let second = load_or_create_seed(&path);
        drop(std::fs::remove_dir_all(&dir));
        assert_eq!(first, second.unwrap());
    }

    #[test]
    fn remove_seed_files_clears_seed_and_tmp_and_rotates_identity() {
        let dir = std::env::temp_dir().join(format!(
            "lody-roost-seed-del-{}",
            hex::encode(crate::util::random_bytes::<8>().unwrap())
        ));
        let path = dir.join(ROOST_WRITER_SEED_FILE);
        let tmp = path.with_extension("tmp");
        let first = load_or_create_seed(&path).unwrap();
        std::fs::write(&tmp, [0x55u8; 32]).unwrap();
        assert!(path.exists());
        assert!(tmp.exists());

        remove_seed_files(&path).unwrap();
        assert!(!path.exists());
        assert!(!tmp.exists());
        // Idempotent when already deleted.
        remove_seed_files(&path).unwrap();

        let rotated = load_or_create_seed(&path).unwrap();
        drop(std::fs::remove_dir_all(&dir));
        assert_ne!(first, rotated);
    }
}
