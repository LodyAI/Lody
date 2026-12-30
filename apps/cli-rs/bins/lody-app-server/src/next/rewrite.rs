//! Local plain-text edit and resend. The original turn, session owner and
//! replacement ID are bound before the editor opens. Read-only verification
//! checks both the resulting history row and the dispatch metadata.

use super::{Host, Owner, parse, port, wire};
use lody_app::{ApplicationService as _, local_roost};
use lody_app_protocol::next::{Error, SessionId};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

const MAX_SESSION_ID_BYTES: usize = 128;
const MAX_TURN_ID_BYTES: usize = 256;
const MAX_PROMPT_BYTES: usize = 32 * 1024;

#[derive(Debug, Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum RewriteRequest {
    PrepareEdit {
        session_id: SessionId,
        expected_user_turn_id: String,
    },
    EditAndResend {
        session_id: SessionId,
        expected_user_turn_id: String,
        replacement_user_turn_id: String,
        prompt: String,
    },
    CheckEdit {
        session_id: SessionId,
        expected_user_turn_id: String,
        replacement_user_turn_id: String,
        expected_prompt: String,
    },
}

fn valid_id(raw: &str, max_bytes: usize) -> bool {
    !raw.is_empty()
        && raw.len() <= max_bytes
        && raw.trim() == raw
        && !raw.chars().any(char::is_control)
}

fn validate_prompt(raw: &str) -> Result<&str, Error> {
    if raw.len() > MAX_PROMPT_BYTES || raw.contains('\0') {
        return Err(Error::InvalidRequest);
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(Error::InvalidRequest);
    }
    Ok(trimmed)
}

fn validate_request(req: &RewriteRequest) -> Result<(), Error> {
    match req {
        RewriteRequest::PrepareEdit {
            session_id,
            expected_user_turn_id,
        } => {
            if !valid_id(&session_id.0, MAX_SESSION_ID_BYTES)
                || !valid_id(expected_user_turn_id, MAX_TURN_ID_BYTES)
            {
                return Err(Error::InvalidRequest);
            }
            Ok(())
        }
        RewriteRequest::EditAndResend {
            session_id,
            expected_user_turn_id,
            replacement_user_turn_id,
            prompt,
        }
        | RewriteRequest::CheckEdit {
            session_id,
            expected_user_turn_id,
            replacement_user_turn_id,
            expected_prompt: prompt,
        } => {
            if !valid_id(&session_id.0, MAX_SESSION_ID_BYTES)
                || !valid_id(expected_user_turn_id, MAX_TURN_ID_BYTES)
                || !valid_id(replacement_user_turn_id, MAX_TURN_ID_BYTES)
                || expected_user_turn_id == replacement_user_turn_id
            {
                return Err(Error::InvalidRequest);
            }
            validate_prompt(prompt)?;
            Ok(())
        }
    }
}

// Ordinary Next sends require a UUID. A separate, source-bound business ID
// prevents an ordinary turn with the same prompt from proving a replacement.
fn replacement_id(owner: &Owner, session: &SessionId, original: &str, nonce: Uuid) -> String {
    let mut binding = Sha256::new();
    for part in [
        owner.user.0.as_str(),
        &owner.machine.0,
        &owner.ws.0,
        &session.0,
        original,
    ] {
        binding.update((part.len() as u64).to_be_bytes());
        binding.update(part.as_bytes());
    }
    binding.update(nonce.as_bytes());
    format!(
        "edit-{}-{}",
        nonce.simple(),
        hex::encode(binding.finalize())
    )
}

fn verify_replacement(
    owner: &Owner,
    session: &SessionId,
    original: &str,
    id: &str,
) -> Result<(), Error> {
    let nonce = id
        .strip_prefix("edit-")
        .and_then(|rest| rest.split_once('-'))
        .and_then(|(value, _)| Uuid::parse_str(value).ok())
        .ok_or(Error::InvalidRequest)?;
    if replacement_id(owner, session, original, nonce) != id {
        return Err(Error::Stale);
    }
    Ok(())
}

fn has_structured_field(value: Option<&Value>) -> bool {
    value.is_some_and(|v| !v.is_null() && v.as_array().is_none_or(|a| !a.is_empty()))
}

fn is_plain_text_block(block: &Value) -> bool {
    let Some(obj) = block.as_object() else {
        return false;
    };
    obj.get("type").and_then(Value::as_str) == Some("text")
        && obj.get("text").is_some_and(Value::is_string)
        && obj.keys().all(|k| matches!(k.as_str(), "type" | "text"))
}

/// An existing replacement must match both the role and the submitted prompt.
fn existing_replacement_matches_prompt(entry: &Value, expected_prompt: &str) -> bool {
    if entry.get("role").and_then(Value::as_str) != Some("user") {
        return false;
    }
    let stored_prompt = entry
        .pointer("/inputConfig/prompt")
        .and_then(Value::as_str)
        .or_else(|| entry.get("text").and_then(Value::as_str));
    stored_prompt == Some(expected_prompt)
}

/// Validates that `expected_entry` can be safely rewritten to plain text without
/// silently dropping attachments, quotes, spans, or leaving stale `inputBlocks`.
/// Returns `Ok(has_input_blocks)` so the caller knows whether to emit replacement
/// `inputBlocks`.
fn check_editable_plain_turn(expected_entry: &Value, expected_id: &str) -> Result<bool, Error> {
    if expected_entry.get("id").and_then(Value::as_str) != Some(expected_id)
        || expected_entry.get("role").and_then(Value::as_str) != Some("user")
    {
        return Err(Error::InvalidRequest);
    }
    if matches!(
        expected_entry.get("status").and_then(Value::as_str),
        Some("pending_apply" | "delivery_unknown")
    ) {
        return Err(Error::InvalidRequest);
    }

    if expected_entry.get("author").is_some_and(|author| {
        !author.is_null() && author.get("kind").and_then(Value::as_str) != Some("human")
    }) || expected_entry
        .get("derivedFrom")
        .is_some_and(|v| !v.is_null())
    {
        return Err(Error::Unsupported);
    }
    if let Some(raw) = expected_entry.get("items") {
        let items = raw.as_array().ok_or(Error::Unsupported)?;
        if items.len() > 1 {
            return Err(Error::Unsupported);
        }
        for item in items {
            let item_type = item.get("type").and_then(Value::as_str);
            if item_type != Some("text")
                || has_structured_field(item.get("spans"))
                || item.get("attachments").is_some_and(|v| !v.is_null())
            {
                return Err(Error::Unsupported);
            }
        }
    }

    let Some(cfg) = expected_entry.get("inputConfig").and_then(Value::as_object) else {
        return Ok(false);
    };
    if cfg.get("_lodyDeliveryKind").and_then(Value::as_str) == Some("steer") {
        return Err(Error::InvalidRequest);
    }
    for field in [
        "attachments",
        "localAttachments",
        "quotes",
        "images",
        "files",
        "spans",
        "_lodyAutomation",
    ] {
        if has_structured_field(cfg.get(field)) {
            return Err(Error::Unsupported);
        }
    }
    match cfg.get("inputBlocks") {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Array(blocks)) => {
            if blocks.len() > 1 || !blocks.iter().all(is_plain_text_block) {
                return Err(Error::Unsupported);
            }
            Ok(!blocks.is_empty())
        }
        Some(_) => Err(Error::Unsupported),
    }
}

fn build_edit_params(
    session_id: &SessionId,
    expected_user_turn_id: &str,
    replacement_user_turn_id: &str,
    owner_user_id: &str,
    timestamp_iso: &str,
    prompt: &str,
    replace_input_blocks: bool,
) -> Value {
    let mut input_config = Map::new();
    input_config.insert("prompt".to_owned(), json!(prompt));
    if replace_input_blocks {
        input_config.insert(
            "inputBlocks".to_owned(),
            json!([{ "type": "text", "text": prompt }]),
        );
    }
    json!({
        "sessionId": session_id.0,
        "expectedUserTurnId": expected_user_turn_id,
        "replacementUserTurnId": replacement_user_turn_id,
        "requestedByUserId": owner_user_id,
        "timestamp": timestamp_iso,
        "inputConfig": input_config,
    })
}

fn map_edit_response(
    response: &Value,
    expected_session_id: &str,
    expected_replacement_id: &str,
) -> Result<(), Error> {
    if response.get("type").and_then(Value::as_str) != Some("session/edit-and-resend_response")
        || response.get("sessionId").and_then(Value::as_str) != Some(expected_session_id)
        || response
            .get("replacementUserTurnId")
            .and_then(Value::as_str)
            != Some(expected_replacement_id)
    {
        return Err(Error::Unconfirmed);
    }
    if response.get("success").and_then(Value::as_bool) == Some(true) {
        return Ok(());
    }
    let code = response
        .pointer("/error/code")
        .and_then(Value::as_str)
        .unwrap_or("");
    Err(match code {
        "STALE_USER_TURN" => Error::Stale,
        "ACTIVE_AUTOMATION" => Error::Busy,
        "UNSUPPORTED_AGENT" => Error::Unsupported,
        "SESSION_ARCHIVED" | "USER_TURN_NOT_EDITABLE" => Error::InvalidRequest,
        "SESSION_NOT_FOUND" | "MACHINE_ACCESS_DENIED" | "E2EE_SIGNATURE_UNAVAILABLE" => {
            Error::Unauthorized
        }
        _ => Error::Unconfirmed,
    })
}

fn verify_local_session(meta: &Map<String, Value>) -> Result<(), Error> {
    if local_roost::archived(meta) {
        return Err(Error::InvalidRequest);
    }
    if meta.get("historyBackend").and_then(Value::as_str) != Some("roost")
        || meta.get("cliType").and_then(Value::as_str) != Some("builtin")
        || !matches!(
            meta.get("agentType").and_then(Value::as_str),
            Some("codex" | "claude")
        )
    {
        return Err(Error::Unsupported);
    }
    Ok(())
}

fn require_author(entry: &Value, owner: &Owner) -> Result<(), Error> {
    if entry.get("userId").and_then(Value::as_str) != Some(owner.user.0.as_str()) {
        return Err(Error::Unauthorized);
    }
    Ok(())
}

fn dispatch_confirmed(meta: &Map<String, Value>, entry: &Value, id: &str) -> bool {
    // The history mutation and the metadata update are distinct writes.
    // A pending replacement alone cannot prove the runner was notified.
    [
        "latestUserMsgId",
        "processingUserMsgId",
        "lastHandledUserMsgId",
    ]
    .iter()
    .any(|key| meta.get(*key).and_then(Value::as_str) == Some(id))
        || entry.get("status").and_then(Value::as_str) == Some("handled")
}

impl Host {
    async fn original_for_edit(&self, sid: &SessionId, id: &str) -> Result<(String, bool), Error> {
        let meta = self.session(sid)?;
        verify_local_session(&meta)?;
        if meta
            .get("latestUserMsgId")
            .and_then(Value::as_str)
            .is_some_and(|latest| latest != id)
        {
            return Err(Error::Stale);
        }
        let entry = self.turn(sid, id).await?.ok_or(Error::Stale)?;
        require_author(&entry, &self.owner)?;
        let blocks = check_editable_plain_turn(&entry, id)?;
        let prompt = entry
            .pointer("/inputConfig/prompt")
            .and_then(Value::as_str)
            .or_else(|| entry.pointer("/items/0/text").and_then(Value::as_str))
            .ok_or(Error::Unsupported)?;
        validate_prompt(prompt)?;
        Ok((prompt.to_owned(), blocks))
    }

    async fn check_replacement(
        &self,
        sid: &SessionId,
        id: &str,
        prompt: &str,
    ) -> Result<Option<bool>, Error> {
        let Some(entry) = self.turn(sid, id).await? else {
            return Ok(None);
        };
        require_author(&entry, &self.owner)?;
        if !existing_replacement_matches_prompt(&entry, prompt) {
            return Ok(Some(false));
        }
        if !dispatch_confirmed(&self.session(sid)?, &entry, id) {
            return Err(Error::Unconfirmed);
        }
        Ok(Some(true))
    }

    pub(super) async fn rewrite(&self, data: Value) -> Result<Value, Error> {
        let req: RewriteRequest = parse(data)?;
        validate_request(&req)?;
        if !lody_ports::is_local_workspace_id(&self.owner.ws.0) {
            return Err(Error::Unauthorized);
        }
        match req {
            RewriteRequest::PrepareEdit {
                session_id,
                expected_user_turn_id,
            } => {
                let (prompt, _) = self
                    .original_for_edit(&session_id, &expected_user_turn_id)
                    .await?;
                let replacement = replacement_id(
                    &self.owner,
                    &session_id,
                    &expected_user_turn_id,
                    Uuid::new_v4(),
                );
                wire(json!({
                    "op": "prepareEdit",
                    "sessionId": session_id.0,
                    "expectedUserTurnId": expected_user_turn_id,
                    "replacementUserTurnId": replacement,
                    "prompt": prompt,
                }))
            }
            RewriteRequest::EditAndResend {
                session_id,
                expected_user_turn_id,
                replacement_user_turn_id,
                prompt,
            } => {
                verify_local_session(&self.session(&session_id)?)?;
                verify_replacement(
                    &self.owner,
                    &session_id,
                    &expected_user_turn_id,
                    &replacement_user_turn_id,
                )?;
                let clean_prompt = validate_prompt(&prompt)?;
                let prior = self
                    .check_replacement(&session_id, &replacement_user_turn_id, clean_prompt)
                    .await?;
                if prior == Some(false) {
                    return Err(Error::Stale);
                }
                if prior.is_none() {
                    let (original, replace_input_blocks) = self
                        .original_for_edit(&session_id, &expected_user_turn_id)
                        .await?;
                    if original.trim() == clean_prompt {
                        return Err(Error::InvalidRequest);
                    }
                    let runtime = self
                        .server
                        .agent_subsystem
                        .active_runtime()
                        .ok_or(Error::Busy)?;
                    let caller = self.caller();
                    let owner = self.owner.clone();
                    let params = build_edit_params(
                        &session_id,
                        &expected_user_turn_id,
                        &replacement_user_turn_id,
                        &owner.user.0,
                        &self.server.ports.clock.now_iso_utc(),
                        clean_prompt,
                        replace_input_blocks,
                    );
                    let sid = session_id.clone();
                    let response = tokio::task::spawn_blocking(move || {
                        runtime.local_roost_input_config(
                            &caller,
                            &owner.machine,
                            &owner.ws,
                            &sid,
                            false,
                        )?;
                        runtime.verified_session_control(
                            &caller,
                            &owner.ws,
                            "session/edit-and-resend",
                            params,
                        )
                    })
                    .await
                    .map_err(|_| Error::Unconfirmed)?
                    .map_err(port)?;
                    self.verify().await?;
                    self.session(&session_id)?;
                    map_edit_response(&response, &session_id.0, &replacement_user_turn_id)?;
                    // The legacy control path deduplicates by ID alone. Check
                    // the winning payload after a concurrent submission too.
                    match self
                        .check_replacement(&session_id, &replacement_user_turn_id, clean_prompt)
                        .await
                        .map_err(|err| match err {
                            Error::Closed | Error::Unauthorized => err,
                            _ => Error::Unconfirmed,
                        })? {
                        Some(true) => {}
                        Some(false) => return Err(Error::Stale),
                        None => return Err(Error::Unconfirmed),
                    }
                }
                wire(json!({
                    "op": "editAndResend",
                    "sessionId": session_id.0,
                    "replacementUserTurnId": replacement_user_turn_id,
                    "accepted": true,
                    "deduplicated": prior.is_some(),
                }))
            }
            RewriteRequest::CheckEdit {
                session_id,
                expected_user_turn_id,
                replacement_user_turn_id,
                expected_prompt,
            } => {
                verify_replacement(
                    &self.owner,
                    &session_id,
                    &expected_user_turn_id,
                    &replacement_user_turn_id,
                )?;
                let result = self
                    .check_replacement(
                        &session_id,
                        &replacement_user_turn_id,
                        validate_prompt(&expected_prompt)?,
                    )
                    .await?;
                wire(json!({
                    "op": "checkEdit",
                    "sessionId": session_id.0,
                    "replacementUserTurnId": replacement_user_turn_id,
                    "present": result.is_some(),
                    "matchesPrompt": result,
                }))
            }
        }
    }
}

#[cfg(test)]
#[path = "rewrite_tests.rs"]
mod tests;
