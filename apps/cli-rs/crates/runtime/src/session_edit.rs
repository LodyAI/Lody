//! `session/terminate` and `session/edit-and-resend`, following the TS
//! `SessionEditAndResendService`. An edit replaces the last user message and everything
//! after it; the replacement opens the agent with native `session/fork` at the reply before
//! that message, or with replayed history when the agent cannot fork there.

use crate::DaemonRuntime;
use crate::loro_session_runner::LoroSessionRunner;
use lody_app::{PortError, PortErrorKind, PortResult, VerifiedPrincipal, WorkspaceId};
use lody_ports::LoroSessionDocMutation;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TerminateParams {
    session_id: String,
    /// Added by the plaintext owner path.
    #[serde(default)]
    user_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EditParams {
    session_id: String,
    expected_user_turn_id: String,
    replacement_user_turn_id: String,
    requested_by_user_id: String,
    timestamp: String,
    input_config: Map<String, Value>,
    #[serde(default)]
    user_id: Option<String>,
}

/// A TS `SessionEditAndResendErrorCode` and its message.
type Refusal = (&'static str, String);

fn refusal(code: &'static str, message: &str) -> Refusal {
    (code, message.to_string())
}

/// An encrypted member can only act in their own name.
fn require_own_name(principal: &VerifiedPrincipal, named: Option<&str>) -> PortResult<()> {
    match principal {
        VerifiedPrincipal::EncryptedMember { account_id, .. }
            if named.is_some_and(|named| named != account_id.0) =>
        {
            Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_feature_requester",
            ))
        }
        _ => Ok(()),
    }
}

fn internal(err: PortError) -> Refusal {
    ("INTERNAL_ERROR", err.message().to_string())
}

/// Neither method is an agent tool: an agent must not stop or rewrite a Session.
fn parse<T: DeserializeOwned>(
    principal: &VerifiedPrincipal,
    params: Value,
    method: &str,
) -> PortResult<T> {
    if matches!(principal, VerifiedPrincipal::AgentSession { .. }) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("{method} is not available to agents"),
        ));
    }
    serde_json::from_value(params).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid {method} params: {err}"),
        )
    })
}

/// v2 human withdrawal never cancels an input already admitted to history.
/// The authenticated account and the exact draft are checked again under the
/// same Session lock that promotes the next input at natural completion.
pub(crate) fn withdraw_user_draft(
    runner: &LoroSessionRunner,
    principal: &VerifiedPrincipal,
    ws: &WorkspaceId,
    params: Value,
) -> PortResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Draft {
        session_id: String,
        user_turn_id: String,
        queue_item_id: String,
        user_id: String,
    }

    let draft: Draft = parse(principal, params, "session/withdraw-input")?;
    if !matches!(principal, VerifiedPrincipal::EncryptedMember { account_id, .. } if account_id.0 == draft.user_id)
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_feature_requester",
        ));
    }
    let sid = &draft.session_id;
    if [
        sid,
        &draft.user_turn_id,
        &draft.user_id,
        &draft.queue_item_id,
    ]
    .iter()
    .any(|id| id.trim().is_empty())
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Missing queued input identity",
        ));
    }
    let dp = &runner.data_plane;
    let meta = dp
        .read_session_meta_entry(ws, sid)?
        .filter(|meta| {
            meta.machine_id == runner.deps.machine_id.0 && !meta.is_archived && !meta.is_deleted
        })
        .ok_or_else(|| {
            PortError::new(PortErrorKind::Forbidden, "No live Session on this machine")
        })?;
    let room = lody_ports::DataPlaneRoom::Doc {
        doc_id: format!("session-{sid}"),
    };
    let mutation = LoroSessionDocMutation::WithdrawUserDraft {
        queue_item_id: draft.queue_item_id,
        turn_id: draft.user_turn_id.clone(),
        user_id: draft.user_id,
    };
    let withdraw = || {
        dp.mutate_loro_session_doc(
            ws,
            sid,
            meta.history_backend.as_deref() == Some("roost"),
            &mutation,
        )
    };
    let mut result = withdraw()?;
    // The RPC can overtake the queue insertion on the room subscription.
    // A pull is only a catch-up opportunity. Only a committed deletion is success.
    if result.is_none() {
        let sync = runner.remote_sync.read().clone();
        if let Some(sync) = sync {
            const PULL_TIMEOUT_MS: u64 = 2_000;
            sync.sync_room_for_read_blocking(
                &ws.0,
                room.clone(),
                PULL_TIMEOUT_MS,
                PULL_TIMEOUT_MS,
            )?;
            result = withdraw()?;
        }
    }
    let outcome = result.as_deref().unwrap_or("not_found");
    if outcome == "withdrawn" {
        runner.retire_withdrawn_draft(ws, sid, &draft.user_turn_id);
        runner.notify_room(&ws.0, room);
    }
    Ok(json!({
        "type": "session/withdraw-input_response",
        "sessionId": sid,
        "userTurnId": draft.user_turn_id,
        "outcome": outcome,
    }))
}

pub(crate) fn session_terminate(
    runtime: &DaemonRuntime,
    principal: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    params: Value,
) -> PortResult<Value> {
    runtime.ensure_connected_member_plaintext_workspace(principal, workspace_id)?;
    let params: TerminateParams = parse(principal, params, "session/terminate")?;
    require_own_name(principal, params.user_id.as_deref())?;
    let session_id = params.session_id;
    if session_id.trim().is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "params.sessionId must not be empty",
        ));
    }
    let runner = runtime
        .loro_runner
        .as_ref()
        .ok_or_else(|| PortError::capability_unavailable("sessionTerminate"))?;
    runtime.block_on_sync("tokio runtime unavailable", async {
        if runner.stop_session_runtime(workspace_id, &session_id).await {
            runner
                .reschedule_if_owned_in_meta(workspace_id, &session_id)
                .await;
        }
        Ok(())
    })?;
    Ok(json!({ "type": "session/terminate_response", "sessionId": session_id, "success": true }))
}

pub(crate) fn session_edit_and_resend(
    runtime: &DaemonRuntime,
    principal: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    params: Value,
) -> PortResult<Value> {
    runtime.ensure_connected_member_plaintext_workspace(principal, workspace_id)?;
    run_edit(runtime, principal, workspace_id, params, None)
}

/// The desktop caller never supplies serialized attachment references or the
/// stored turn through RPC. The authenticated native host reads both itself.
struct LocalEdit<'a> {
    runtime: &'a DaemonRuntime,
    caller: &'a VerifiedPrincipal,
    machine: &'a lody_ports::MachineId,
    observed: &'a Value,
}

impl DaemonRuntime {
    /// Replace a verified local Roost turn. The source snapshot is checked
    /// again under the same Session lock as the mutation. Legacy control RPCs
    /// cannot opt into this path or supply a claimed "original" in JSON.
    pub fn edit_local_roost(
        &self,
        caller: &VerifiedPrincipal,
        machine: &lody_ports::MachineId,
        ws: &WorkspaceId,
        observed: &Value,
        params: Value,
    ) -> PortResult<Value> {
        self.authorize_local_roost(caller, machine, ws)?;
        run_edit(
            self,
            caller,
            ws,
            params,
            Some(LocalEdit {
                runtime: self,
                caller,
                machine,
                observed,
            }),
        )
    }
}

fn run_edit(
    runtime: &DaemonRuntime,
    principal: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    params: Value,
    local: Option<LocalEdit<'_>>,
) -> PortResult<Value> {
    let params: EditParams = parse(principal, params, "session/edit-and-resend")?;
    let named = params.user_id.as_deref();
    require_own_name(principal, named)?;
    require_own_name(principal, Some(&params.requested_by_user_id))?;
    let trust = runtime.e2ee_gateway.trust_port();
    let outcome = runtime.block_on_sync("tokio runtime unavailable", async {
        Ok(match &runtime.loro_runner {
            Some(runner) => {
                edit_and_resend(
                    runner,
                    trust.as_ref(),
                    workspace_id,
                    &params,
                    local.as_ref(),
                )
                .await
            }
            None => Err(refusal("INTERNAL_ERROR", "Session storage is unavailable.")),
        })
    })?;
    let mut response = json!({
        "type": "session/edit-and-resend_response",
        "sessionId": params.session_id,
        "replacementUserTurnId": params.replacement_user_turn_id,
        "success": outcome.is_ok(),
    });
    match outcome {
        Ok(true) if local.is_some() => response["deduplicated"] = json!(true),
        Ok(_) => {}
        Err((code, message)) => response["error"] = json!({ "code": code, "message": message }),
    }
    Ok(response)
}

async fn edit_and_resend(
    runner: &LoroSessionRunner,
    trust: &dyn crate::E2eeWorkspaceTrustPort,
    workspace_id: &WorkspaceId,
    params: &EditParams,
    local: Option<&LocalEdit<'_>>,
) -> Result<bool, Refusal> {
    let session_id = params.session_id.as_str();
    let expected = params.expected_user_turn_id.as_str();
    let replacement = params.replacement_user_turn_id.as_str();
    if session_id.is_empty() || replacement.is_empty() || replacement == expected {
        return Err(refusal(
            "USER_TURN_NOT_EDITABLE",
            "Use a new turn id for edit and resend.",
        ));
    }
    // One rewrite of a Session at a time; a second one then sees the turn it replaced.
    let _editing = runner
        .steer_lock_for(workspace_id, session_id)
        .lock_owned()
        .await;
    let data_plane = &runner.data_plane;
    let meta = data_plane
        .read_session_meta_entry(workspace_id, session_id)
        .map_err(internal)?
        .ok_or_else(|| refusal("SESSION_NOT_FOUND", "Session not found."))?;
    if meta.machine_id != runner.deps.machine_id.0 {
        return Err(refusal(
            "MACHINE_ACCESS_DENIED",
            "Session belongs to another machine.",
        ));
    }
    if meta.is_archived || meta.is_deleted {
        return Err(refusal("SESSION_ARCHIVED", "The session is archived."));
    }
    if meta.cli_type != "builtin" || !matches!(meta.agent_type.as_str(), "codex" | "claude") {
        return Err(refusal(
            "UNSUPPORTED_AGENT",
            "Only builtin Codex and Claude sessions support edit and resend.",
        ));
    }
    let is_roost = meta.history_backend.as_deref() == Some("roost");
    if let Some(local) = local {
        let owner = meta.owner_user_id.as_deref();
        if !is_roost
            || owner != Some(&params.requested_by_user_id)
            || text(local.observed, "userId") != owner
            || text(local.observed, "role") != Some("user")
            || text(local.observed, "id") != Some(expected)
            || !matches!(local.caller, VerifiedPrincipal::LocalHost { account_id: Some(id), .. } if Some(id.0.as_str()) == owner)
        {
            return Err(refusal(
                "MACHINE_ACCESS_DENIED",
                "The original turn is not available.",
            ));
        }
        let with_media = params
            .input_config
            .get("inputBlocks")
            .and_then(Value::as_array)
            .is_some_and(|blocks| {
                blocks
                    .iter()
                    .any(|block| text(block, "type") != Some("text"))
            });
        local
            .runtime
            .local_roost_input_config(
                local.caller,
                local.machine,
                workspace_id,
                &lody_ports::SessionId(session_id.to_owned()),
                with_media,
            )
            .map_err(|_| {
                refusal(
                    "MACHINE_ACCESS_DENIED",
                    "The original session is not available.",
                )
            })?;
    }
    let history = data_plane
        .read_history_entries(workspace_id, session_id, is_roost)
        .map_err(internal)?;
    let last_entry = history
        .iter()
        .rev()
        .find(|entry| text(entry, "role") == Some("user"));
    let last_user = last_entry.and_then(|entry| text(entry, "id"));
    // The reply to an accepted request was lost: the turn is already there.
    if last_user == Some(replacement) {
        if local.is_some() {
            // A concurrent window may already have won the lock. Replays
            // never reschedule work. The host also verifies dispatch metadata.
            if last_entry.is_none_or(|entry| !replacement_matches(entry, params)) {
                return Err(refusal(
                    "STALE_USER_TURN",
                    "The replacement has different content.",
                ));
            }
            return Ok(true);
        }
        runner.schedule_session_drain(workspace_id.clone(), session_id.to_string());
        return Ok(true);
    }
    if let Some(local) = local
        && (last_entry.is_none_or(|entry| !same_edit_source(local.observed, entry))
            || history
                .iter()
                .any(|entry| text(entry, "id") == Some(replacement)))
    {
        return Err(refusal(
            "STALE_USER_TURN",
            "The original message has changed.",
        ));
    }
    if last_user != Some(expected) {
        return Err(refusal(
            "STALE_USER_TURN",
            "The message is no longer the last one.",
        ));
    }
    let tail = editable_tail(&history, expected)
        .ok_or_else(|| refusal("USER_TURN_NOT_EDITABLE", "This message cannot be edited."))?;
    let fields = data_plane
        .read_session_meta_fields_map(workspace_id, session_id)
        .map_err(internal)?
        .unwrap_or_default();
    if fields
        .get("latestGoal")
        .is_some_and(|goal| text(goal, "status") == Some("active"))
    {
        return Err(refusal(
            "ACTIVE_AUTOMATION",
            "Pause or clear the active goal before editing.",
        ));
    }
    if runner
        .observed_active_turn_id(workspace_id, session_id)
        .is_some_and(|turn_id| turn_id != expected)
    {
        return Err(refusal(
            "ACTIVE_AUTOMATION",
            "The agent is working on another turn.",
        ));
    }

    if local.is_some() {
        // Only the edited text block may differ. Do not admit an attachment
        // from another turn, even when both turns belong to the same user.
        verify_local_blocks(&tail.input_config, &params.input_config)?;
    }
    let mut input_config = tail.input_config;
    input_config.extend(params.input_config.clone());
    input_config.remove("resume");
    input_config.insert("cliType".to_string(), json!(meta.cli_type));
    input_config.insert("agentType".to_string(), json!(meta.agent_type));
    if let Some(config_id) = &meta.agent_config_id {
        input_config.insert("agentConfigId".to_string(), json!(config_id));
    }
    let prompt = prompt_text(&params.input_config)
        .ok_or_else(|| refusal("USER_TURN_NOT_EDITABLE", "The edited message is empty."))?;

    // The provider session to fork: the current one, or the one an earlier edit or fork
    // has not opened yet.
    let source = meta.acp_session_id.clone().or_else(|| {
        fields
            .get("pendingAcpFork")
            .and_then(|fork| text(fork, "sourceAcpSessionId"))
            .map(ToOwned::to_owned)
    });
    let pending_fork = tail.fork_turn_id.zip(source).map(|(turn_id, source)| {
        json!({
            "sourceAcpSessionId": source,
            "forkSessionTurnId": turn_id,
            "replayOnFailure": true,
        })
    });

    let input_config_val = Value::Object(input_config);
    let e2ee_intent = crate::machine_input_intent::maybe_sign_machine_turn_input(
        runner.deps.engine.as_ref(),
        trust,
        workspace_id,
        &runner.deps.machine_id,
        &meta.machine_id,
        session_id,
        replacement,
        &input_config_val,
        None,
        None,
        None,
    )
    .map_err(|_| refusal("E2EE_SIGNATURE_UNAVAILABLE", "e2ee_signature_unavailable"))?;

    runner.stop_session_runtime(workspace_id, session_id).await;
    let now_ms = runner.deps.clock.now_epoch_ms().as_i64();
    let meta_fields = BTreeMap::from([
        ("acpSessionId".to_string(), Value::Null),
        (
            "pendingAcpFork".to_string(),
            pending_fork.unwrap_or(Value::Null),
        ),
        ("status".to_string(), json!({ "type": "idle" })),
        ("latestUserMsgId".to_string(), json!(replacement)),
        (
            "lastHandledUserMsgId".to_string(),
            json!(tail.previous_user_turn_id),
        ),
        ("processingUserMsgId".to_string(), Value::Null),
        ("lastCanceledTurn".to_string(), Value::Null),
        ("lastMessageAt".to_string(), json!(now_ms)),
    ]);
    runner
        .history_sink_for(workspace_id, session_id, is_roost)
        .replace_editable_tail(
            LoroSessionDocMutation::ReplaceEditableTail {
                from_turn_id: expected.to_string(),
                turn_id: replacement.to_string(),
                user_id: params.requested_by_user_id.clone(),
                text: prompt,
                items: local.and_then(|_| input_config_val.get("inputBlocks")?.as_array().cloned()),
                input_config: input_config_val,
                timestamp: params.timestamp.clone(),
                e2ee_intent,
            },
            meta_fields,
        )
        .await
        .map_err(|detail| ("HISTORY_WRITE_FAILED", detail))?;
    runner.schedule_session_drain(workspace_id.clone(), session_id.to_string());
    Ok(false)
}

fn same_edit_source(observed: &Value, stored: &Value) -> bool {
    [
        "id",
        "role",
        "userId",
        "author",
        "derivedFrom",
        "inputConfig",
        "items",
        "text",
    ]
    .into_iter()
    .all(|field| observed.get(field) == stored.get(field))
}

fn replacement_matches(entry: &Value, params: &EditParams) -> bool {
    text(entry, "userId") == Some(params.requested_by_user_id.as_str())
        && entry
            .get("inputConfig")
            .and_then(Value::as_object)
            .is_some_and(|config| {
                config.get("prompt") == params.input_config.get("prompt")
                    && config.get("inputBlocks") == params.input_config.get("inputBlocks")
            })
}

fn verify_local_blocks(
    original: &Map<String, Value>,
    edited: &Map<String, Value>,
) -> Result<(), Refusal> {
    fn media(config: &Map<String, Value>) -> &[Value] {
        let blocks = config
            .get("inputBlocks")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or_default();
        if blocks.first().and_then(|item| text(item, "type")) == Some("text") {
            &blocks[1..]
        } else {
            blocks
        }
    }
    if !edited
        .keys()
        .all(|key| matches!(key.as_str(), "prompt" | "inputBlocks"))
        || media(original) != media(edited)
    {
        return Err(refusal(
            "USER_TURN_NOT_EDITABLE",
            "The original media must be preserved.",
        ));
    }
    Ok(())
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

/// The typed prompt, else the text of the input blocks. `None` for an empty message.
fn prompt_text(input_config: &Map<String, Value>) -> Option<String> {
    let blocks = input_config
        .get("inputBlocks")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    let prompt = input_config
        .get("prompt")
        .and_then(Value::as_str)
        .filter(|prompt| !prompt.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| {
            blocks
                .iter()
                .filter(|block| text(block, "type") == Some("text"))
                .filter_map(|block| text(block, "text"))
                .collect::<Vec<_>>()
                .join("\n")
        });
    (!prompt.trim().is_empty() || !blocks.is_empty()).then_some(prompt)
}

struct EditableTail {
    /// `acpTurnId` of the reply before the message; `None` for the first message.
    fork_turn_id: Option<String>,
    previous_user_turn_id: Option<String>,
    input_config: Map<String, Value>,
}

/// TS `resolveEditableTail` for the last user turn `expected`: not parked or steered, and
/// preceded by a finished reply with a provider boundary, or by nothing.
fn editable_tail(history: &[Value], expected: &str) -> Option<EditableTail> {
    let index = history
        .iter()
        .rposition(|entry| text(entry, "id") == Some(expected))?;
    let turn = &history[index];
    let input_config = turn
        .get("inputConfig")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if matches!(
        text(turn, "status"),
        Some("pending_apply" | "delivery_unknown")
    ) || input_config
        .get("_lodyDeliveryKind")
        .and_then(Value::as_str)
        == Some("steer")
    {
        return None;
    }
    let prefix = &history[..index];
    let mut fork_turn_id = None;
    for entry in prefix.iter().rev() {
        if text(entry, "role") == Some("user")
            || crate::session_fork::is_agent_switched_entry(entry)
        {
            return None;
        }
        if text(entry, "role") != Some("assistant") {
            continue;
        }
        if entry.get("finished") != Some(&Value::Bool(true)) {
            return None;
        }
        fork_turn_id = Some(
            text(entry, "acpTurnId")
                .filter(|id| !id.is_empty())?
                .to_owned(),
        );
        break;
    }
    let previous_user_turn_id = prefix
        .iter()
        .rev()
        .find(|entry| text(entry, "role") == Some("user"))
        .and_then(|entry| text(entry, "id"))
        .map(ToOwned::to_owned);
    Some(EditableTail {
        fork_turn_id,
        previous_user_turn_id,
        input_config,
    })
}

#[cfg(test)]
mod local_edit_tests {
    use super::*;

    #[test]
    fn replay_and_edit_cannot_substitute_another_turns_media() {
        let original = json!({
            "id": "u1", "role": "user", "userId": "local:owner",
            "inputConfig": { "prompt": "old", "inputBlocks": [
                { "type": "text", "text": "old" },
                { "type": "image", "localImageId": "first" }
            ]}
        });
        let cfg = original["inputConfig"].as_object().unwrap();
        let mut params = EditParams {
            session_id: "s".into(),
            expected_user_turn_id: "u1".into(),
            replacement_user_turn_id: "u2".into(),
            requested_by_user_id: "local:owner".into(),
            timestamp: "2026-12-31T00:00:00Z".into(),
            input_config: cfg.clone(),
            user_id: None,
        };
        params.input_config.insert("prompt".into(), json!("new"));
        params.input_config.get_mut("inputBlocks").unwrap()[0]["text"] = json!("new");
        let accepted = json!({
            "id": "u2", "role": "user", "userId": "local:owner",
            "inputConfig": params.input_config,
        });
        verify_local_blocks(cfg, &params.input_config).unwrap();
        assert!(replacement_matches(&accepted, &params));
        let mut stale = original.clone();
        stale["inputConfig"]["inputBlocks"][1]["localImageId"] = json!("second");
        assert!(!same_edit_source(&original, &stale));
        params.input_config.get_mut("inputBlocks").unwrap()[1]["localImageId"] = json!("second");
        assert!(verify_local_blocks(cfg, &params.input_config).is_err());
        assert!(!replacement_matches(&accepted, &params));
        params.input_config.remove("inputBlocks");
        assert!(verify_local_blocks(cfg, &params.input_config).is_err());
        params
            .input_config
            .insert("localAttachments".into(), json!(["injected"]));
        assert!(verify_local_blocks(&Map::new(), &params.input_config).is_err());
    }
}
