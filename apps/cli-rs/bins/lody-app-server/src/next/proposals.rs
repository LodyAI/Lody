//! Read-only S3/S4 inspection of `proposed_plan` items and allowlisted
//! proposal `system_notice` items (`agent_role_proposal`, `schedule_proposal`,
//! `schedule_edit_proposal`) from one authorized turn (`nextProposals`).
//!
//! Writes (`op: "decide"`) fail closed with `Error::Unsupported` because
//! `handle_inspect_proposal` / `handle_decide_proposal` in
//! `lody-client/src/rpc/session.rs` are not exposed on `DesktopWindow` or
//! `DaemonRuntime`. Re-implementing them here would bypass write gates,
//! `confirm_proposal_write`, and Roost `state:` patch semantics.

use super::{Host, local_file, message, parse, wire};
use lody_app::history_query::entry_business_id;
use lody_app_protocol::next::{Error, MESSAGE_BYTES, Revision, SessionId, encoded_len};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const MAX_SESSION_ID_BYTES: usize = 128;
const MAX_TURN_ID_BYTES: usize = 256;
const MAX_ITEM_ID_BYTES: usize = 128;
const MAX_PROPOSAL_ID_BYTES: usize = 128;
const MAX_SCALAR_BYTES: usize = 64;
const MAX_TITLE_BYTES: usize = 256;
const MAX_PLAN_BYTES: usize = 16 * 1024;
const MAX_PLANS: usize = 16;
const MAX_PROPOSALS: usize = 16;
const MAX_CURSOR_LEN: usize = 64;
const CURSOR_PREFIX: &str = "p1";
const PAGE_ENVELOPE_HEADROOM: u32 = 1024;
const MAX_RESPONSE_BYTES: u32 = MESSAGE_BYTES.saturating_sub(PAGE_ENVELOPE_HEADROOM);
const DECIDE_BLOCKED_REASON: &str = "missing_desktop_window_proposal_primitive";

#[derive(Debug, Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum ProposalRequest {
    Inspect {
        session_id: SessionId,
        turn_id: String,
        #[serde(default)]
        cursor: Option<String>,
    },
    Decide {
        session_id: SessionId,
        turn_id: String,
        item_id: String,
        proposal_id: String,
        expected_fingerprint: String,
        #[serde(rename = "decision")]
        _decision: Decision,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Decision {
    Accept,
    Dismiss,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct PlanView {
    turn_id: String,
    status: &'static str,
    is_latest: bool,
    markdown: String,
    truncated: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct PatchSummary {
    has_title: bool,
    has_prompt: bool,
    has_rule: bool,
    title: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProposalView {
    item_id: String,
    kind: &'static str,
    proposal_id: Option<String>,
    schedule_id: Option<String>,
    base_activity_id: Option<String>,
    outcome: Option<String>,
    requester_matches_caller: Option<bool>,
    title: Option<String>,
    trigger_kind: Option<String>,
    patch_summary: Option<PatchSummary>,
    fingerprint: String,
    decide_supported: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct InspectResult {
    op: &'static str,
    session_id: SessionId,
    turn_id: String,
    version: Option<Revision>,
    decide_supported: bool,
    decide_blocked_reason: &'static str,
    plans: Vec<PlanView>,
    proposals: Vec<ProposalView>,
    plans_truncated: bool,
    proposals_truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_cursor: Option<String>,
    #[serde(default, skip_serializing_if = "is_zero_u32")]
    skipped_malformed: u32,
}

fn is_zero_u32(v: &u32) -> bool {
    *v == 0
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ParsedCursor {
    phase: u8,
    item_idx: usize,
    tag: [u8; 4],
}

fn cursor_tag(session_id: &SessionId, turn_id: &str, version: Option<Revision>) -> [u8; 4] {
    let mut hasher = Sha256::new();
    hasher.update(session_id.0.as_bytes());
    hasher.update([0]);
    hasher.update(turn_id.as_bytes());
    hasher.update([0]);
    match version {
        Some(rev) => {
            hasher.update([1]);
            hasher.update(rev.0.to_le_bytes());
        }
        None => {
            hasher.update([0]);
            hasher.update(0u32.to_le_bytes());
        }
    }
    let digest = hasher.finalize();
    let mut tag = [0u8; 4];
    if let Some(head) = digest.get(..4) {
        tag.copy_from_slice(head);
    }
    tag
}

fn encode_cursor(tag: &[u8; 4], phase: u8, item_idx: usize) -> String {
    format!("{CURSOR_PREFIX}:{}:{phase}:{item_idx}", hex::encode(tag))
}

fn parse_canonical_usize(raw: &str) -> Result<usize, Error> {
    if raw.is_empty()
        || (raw.len() > 1 && raw.starts_with('0'))
        || !raw.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(Error::InvalidRequest);
    }
    raw.parse::<usize>().map_err(|_| Error::InvalidRequest)
}

fn parse_cursor(raw: &str) -> Result<ParsedCursor, Error> {
    if raw.is_empty() || raw.len() > MAX_CURSOR_LEN || !raw.is_ascii() {
        return Err(Error::InvalidRequest);
    }
    let mut parts = raw.split(':');
    let prefix = parts.next().ok_or(Error::InvalidRequest)?;
    let tag_hex = parts.next().ok_or(Error::InvalidRequest)?;
    let phase_raw = parts.next().ok_or(Error::InvalidRequest)?;
    let idx_raw = parts.next().ok_or(Error::InvalidRequest)?;
    if parts.next().is_some() || prefix != CURSOR_PREFIX || tag_hex.len() != 8 {
        return Err(Error::InvalidRequest);
    }
    if !tag_hex
        .bytes()
        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(Error::InvalidRequest);
    }
    let mut tag = [0u8; 4];
    hex::decode_to_slice(tag_hex, &mut tag).map_err(|_| Error::InvalidRequest)?;
    let phase = match phase_raw {
        "0" => 0,
        "1" => 1,
        _ => return Err(Error::InvalidRequest),
    };
    Ok(ParsedCursor {
        phase,
        item_idx: parse_canonical_usize(idx_raw)?,
        tag,
    })
}

/// Exact JSON string byte width for one UTF-8 scalar, matching `serde_json`'s ESCAPE table.
fn json_escaped_char_len(ch: char) -> usize {
    match ch {
        '"' | '\\' | '\x08' | '\x0c' | '\n' | '\r' | '\t' => 2,
        '\x00'..='\x1f' => 6,
        _ => ch.len_utf8(),
    }
}

/// Truncates `raw` so both raw UTF-8 bytes and JSON-escaped bytes stay within `max_bytes`.
fn take_escaped_prefix(raw: &str, max_bytes: usize) -> (String, bool) {
    let mut out = String::new();
    let mut raw_len = 0usize;
    let mut escaped_len = 0usize;
    let mut truncated = false;
    for ch in raw.chars() {
        let Some(next_raw) = raw_len.checked_add(ch.len_utf8()) else {
            truncated = true;
            break;
        };
        let Some(next_esc) = escaped_len.checked_add(json_escaped_char_len(ch)) else {
            truncated = true;
            break;
        };
        if next_raw > max_bytes || next_esc > max_bytes {
            truncated = true;
            break;
        }
        raw_len = next_raw;
        escaped_len = next_esc;
        out.push(ch);
    }
    (out, truncated)
}

/// Preserves legacy `idx:{turn_id}:{idx}` whenever it fits within `MAX_ITEM_ID_BYTES`,
/// otherwise emits a deterministic, bounded hash-based ID (`idxh:<24-hex>:{idx}`).
fn synthetic_item_id(turn_id: &str, idx: usize) -> String {
    let legacy = format!("idx:{turn_id}:{idx}");
    if legacy.len() <= MAX_ITEM_ID_BYTES && !local_file::has_ctl_chars(&legacy) {
        return legacy;
    }
    let digest = hex::encode(Sha256::digest(legacy.as_bytes()));
    format!("idxh:{}:{idx}", digest.get(..24).unwrap_or(&digest))
}

fn validate_id(raw: &str, max_bytes: usize) -> Result<(), Error> {
    if raw.is_empty()
        || raw.len() > max_bytes
        || raw.trim() != raw
        || local_file::has_ctl_chars(raw)
    {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn is_hex64(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn validate_request(req: &ProposalRequest) -> Result<(), Error> {
    match req {
        ProposalRequest::Inspect {
            session_id,
            turn_id,
            cursor,
        } => {
            validate_id(&session_id.0, MAX_SESSION_ID_BYTES)?;
            validate_id(turn_id, MAX_TURN_ID_BYTES)?;
            if let Some(raw) = cursor.as_deref() {
                parse_cursor(raw)?;
            }
            Ok(())
        }
        ProposalRequest::Decide {
            session_id,
            turn_id,
            item_id,
            proposal_id,
            expected_fingerprint,
            ..
        } => {
            validate_id(&session_id.0, MAX_SESSION_ID_BYTES)?;
            validate_id(turn_id, MAX_TURN_ID_BYTES)?;
            validate_id(item_id, MAX_ITEM_ID_BYTES)?;
            validate_id(proposal_id, MAX_PROPOSAL_ID_BYTES)?;
            if !is_hex64(expected_fingerprint) {
                return Err(Error::InvalidRequest);
            }
            Ok(())
        }
    }
}

fn truncate_utf8(raw: &str, max_bytes: usize) -> (String, bool) {
    if raw.len() <= max_bytes {
        return (raw.to_owned(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    (raw.get(..end).unwrap_or("").to_owned(), true)
}

fn single_line_opt(value: Option<&Value>, max_bytes: usize) -> Option<String> {
    let raw = value?.as_str()?.trim();
    if raw.is_empty() {
        return None;
    }
    let normalized = raw
        .chars()
        .map(|ch| {
            if ch == '\n' || ch == '\r' || ch == '\t' {
                ' '
            } else {
                ch
            }
        })
        .filter(|ch| !ch.is_control())
        .collect::<String>();
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(truncate_utf8(trimmed, max_bytes).0)
}

fn safe_id_opt(value: Option<&Value>, max_bytes: usize) -> Option<String> {
    let raw = value?.as_str()?.trim();
    if raw.is_empty() || raw.len() > max_bytes || local_file::has_ctl_chars(raw) {
        return None;
    }
    Some(raw.to_owned())
}

fn proposal_fingerprint(
    session_id: &SessionId,
    turn_id: &str,
    version: Option<Revision>,
    kind: &str,
    item_id: &str,
    proposal_id: Option<&str>,
    outcome: Option<&str>,
) -> Result<String, Error> {
    let canonical = serde_json::to_vec(&json!({
        "sessionId": session_id.0,
        "turnId": turn_id,
        "version": version.map(|r| r.0),
        "kind": kind,
        "itemId": item_id,
        "proposalId": proposal_id,
        "outcome": outcome,
    }))
    .map_err(|_| Error::Unconfirmed)?;
    Ok(hex::encode(Sha256::digest(&canonical)))
}

fn extract_plan(item: &Value) -> Option<PlanView> {
    let status = match item.get("status").and_then(Value::as_str) {
        Some("delta") => "delta",
        Some("completed") => "completed",
        Some("cleared") => "cleared",
        _ => return None,
    };
    let turn_id = safe_id_opt(item.get("turnId"), MAX_TURN_ID_BYTES)?;
    let raw_md = item.get("markdown").and_then(Value::as_str).unwrap_or("");
    let (markdown, truncated) = take_escaped_prefix(raw_md, MAX_PLAN_BYTES);
    let is_latest = item
        .get("isLatest")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Some(PlanView {
        turn_id,
        status,
        is_latest,
        markdown,
        truncated,
    })
}

fn extract_proposal(
    item: &Value,
    idx: usize,
    session_id: &SessionId,
    turn_id: &str,
    version: Option<Revision>,
    caller_user_id: &str,
) -> Result<Option<ProposalView>, Error> {
    let kind = match item.get("name").and_then(Value::as_str) {
        Some("agent_role_proposal") => "agent_role_proposal",
        Some("schedule_proposal") => "schedule_proposal",
        Some("schedule_edit_proposal") => "schedule_edit_proposal",
        _ => return Ok(None),
    };
    let Some(meta) = item.get("meta").filter(|value| value.is_object()) else {
        return Ok(None);
    };
    let item_id = safe_id_opt(item.get("itemId"), MAX_ITEM_ID_BYTES)
        .or_else(|| safe_id_opt(item.get("id"), MAX_ITEM_ID_BYTES))
        .unwrap_or_else(|| synthetic_item_id(turn_id, idx));
    let outcome = single_line_opt(meta.get("outcome"), MAX_SCALAR_BYTES);

    let (
        proposal_id,
        schedule_id,
        base_activity_id,
        requester_matches_caller,
        title,
        trigger_kind,
        patch_summary,
    ) = match kind {
        "agent_role_proposal" => {
            let role_id = safe_id_opt(meta.get("roleId"), MAX_PROPOSAL_ID_BYTES);
            let matches = meta
                .get("requesterUserId")
                .and_then(Value::as_str)
                .map(|uid| uid == caller_user_id);
            let title = single_line_opt(
                meta.pointer("/command/name").or_else(|| meta.get("title")),
                MAX_TITLE_BYTES,
            );
            (role_id, None, None, matches, title, None, None)
        }
        "schedule_proposal" => {
            let pid = safe_id_opt(meta.get("proposalId"), MAX_PROPOSAL_ID_BYTES);
            let sid = safe_id_opt(meta.get("scheduleId"), MAX_PROPOSAL_ID_BYTES);
            let title = single_line_opt(
                meta.pointer("/proposal/title")
                    .or_else(|| meta.get("title")),
                MAX_TITLE_BYTES,
            );
            let trigger_kind = single_line_opt(
                meta.pointer("/proposal/rule/kind")
                    .or_else(|| meta.pointer("/rule/kind")),
                MAX_SCALAR_BYTES,
            );
            (pid, sid, None, None, title, trigger_kind, None)
        }
        _ => {
            let pid = safe_id_opt(meta.get("proposalId"), MAX_PROPOSAL_ID_BYTES);
            let sid = safe_id_opt(meta.get("scheduleId"), MAX_PROPOSAL_ID_BYTES);
            let base = safe_id_opt(meta.get("baseActivityId"), MAX_PROPOSAL_ID_BYTES);
            let patch = meta.get("patch").and_then(Value::as_object);
            let summary = patch.map(|obj| PatchSummary {
                has_title: obj.get("title").is_some_and(|v| !v.is_null()),
                has_prompt: obj.get("prompt").is_some_and(|v| !v.is_null()),
                has_rule: obj.get("rule").is_some_and(|v| !v.is_null()),
                title: single_line_opt(obj.get("title"), MAX_TITLE_BYTES),
            });
            (pid, sid, base, None, None, None, summary)
        }
    };

    let fingerprint = proposal_fingerprint(
        session_id,
        turn_id,
        version,
        kind,
        &item_id,
        proposal_id.as_deref(),
        outcome.as_deref(),
    )?;

    Ok(Some(ProposalView {
        item_id,
        kind,
        proposal_id,
        schedule_id,
        base_activity_id,
        outcome,
        requester_matches_caller,
        title,
        trigger_kind,
        patch_summary,
        fingerprint,
        decide_supported: false,
    }))
}

fn is_allowlisted_proposal_notice(item: &Value) -> bool {
    item.get("type").and_then(Value::as_str) == Some("system_notice")
        && matches!(
            item.get("name").and_then(Value::as_str),
            Some("agent_role_proposal" | "schedule_proposal" | "schedule_edit_proposal")
        )
}

#[cfg(test)]
fn inspect_entry(
    entry: &Value,
    session_id: &SessionId,
    turn_id: &str,
    caller_user_id: &str,
) -> Result<InspectResult, Error> {
    inspect_entry_page(entry, session_id, turn_id, caller_user_id, None)
}

fn inspect_entry_page(
    entry: &Value,
    session_id: &SessionId,
    turn_id: &str,
    caller_user_id: &str,
    cursor: Option<&str>,
) -> Result<InspectResult, Error> {
    let Some(base_id) = entry_business_id(entry) else {
        return Err(Error::InvalidRequest);
    };
    let role = entry.get("role").and_then(Value::as_str);
    let matches_turn = match role {
        Some("assistant" | "system" | "user") => turn_id == base_id,
        None => turn_id == base_id || turn_id == format!("assistant:{base_id}"),
        _ => return Err(Error::InvalidRequest),
    };
    if !matches_turn {
        return Err(Error::InvalidRequest);
    }

    let version = message::project(entry)
        .into_iter()
        .find(|m| m.id.0 == turn_id)
        .map(|m| m.version);
    let tag = cursor_tag(session_id, turn_id, version);
    let items = entry
        .get("items")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let (start_phase, start_idx) = match cursor {
        Some(raw) => {
            let parsed = parse_cursor(raw)?;
            if parsed.tag != tag || parsed.item_idx >= items.len() {
                return Err(Error::Stale);
            }
            (parsed.phase, parsed.item_idx)
        }
        None => (0u8, 0usize),
    };

    let worst_cursor = encode_cursor(&tag, 1, items.len());
    let mut result = InspectResult {
        op: "inspect",
        session_id: session_id.clone(),
        turn_id: turn_id.to_owned(),
        version,
        decide_supported: false,
        decide_blocked_reason: DECIDE_BLOCKED_REASON,
        plans: Vec::new(),
        proposals: Vec::new(),
        plans_truncated: false,
        proposals_truncated: false,
        next_cursor: Some(worst_cursor.clone()),
        skipped_malformed: 0,
    };

    let mut real_next_cursor: Option<String> = None;

    if start_phase == 0 {
        for (idx, item) in items.iter().enumerate().skip(start_idx) {
            if item.get("type").and_then(Value::as_str) != Some("proposed_plan") {
                continue;
            }
            let Some(mut plan) = extract_plan(item) else {
                result.skipped_malformed = result.skipped_malformed.saturating_add(1);
                continue;
            };
            if result.plans.len() >= MAX_PLANS {
                result.plans_truncated = true;
                real_next_cursor = Some(encode_cursor(&tag, 0, idx));
                break;
            }
            result.plans.push(plan.clone());
            if encoded_len(&result, MAX_RESPONSE_BYTES).is_err() {
                result.plans.pop();
                if result.plans.is_empty() && result.proposals.is_empty() {
                    let raw_md = item.get("markdown").and_then(Value::as_str).unwrap_or("");
                    plan.markdown.clear();
                    plan.truncated = true;
                    result.plans.push(plan.clone());
                    let base_len = encoded_len(&result, MAX_RESPONSE_BYTES)?;
                    let avail = MAX_RESPONSE_BYTES.saturating_sub(base_len) as usize;
                    let (shrunk, _) = take_escaped_prefix(raw_md, avail.min(MAX_PLAN_BYTES));
                    if let Some(slot) = result.plans.last_mut() {
                        slot.markdown = shrunk;
                    }
                    if encoded_len(&result, MAX_RESPONSE_BYTES).is_err() {
                        return Err(Error::BudgetTooSmall);
                    }
                } else {
                    result.plans_truncated = true;
                    real_next_cursor = Some(encode_cursor(&tag, 0, idx));
                    break;
                }
            }
        }
    }

    if real_next_cursor.is_none() {
        let prop_start = if start_phase == 1 { start_idx } else { 0 };
        for (idx, item) in items.iter().enumerate().skip(prop_start) {
            if !is_allowlisted_proposal_notice(item) {
                continue;
            }
            let Some(prop) =
                extract_proposal(item, idx, session_id, turn_id, version, caller_user_id)?
            else {
                result.skipped_malformed = result.skipped_malformed.saturating_add(1);
                continue;
            };
            if result.proposals.len() >= MAX_PROPOSALS {
                result.proposals_truncated = true;
                real_next_cursor = Some(encode_cursor(&tag, 1, idx));
                break;
            }
            result.proposals.push(prop);
            if encoded_len(&result, MAX_RESPONSE_BYTES).is_err() {
                result.proposals.pop();
                if result.plans.is_empty() && result.proposals.is_empty() {
                    return Err(Error::BudgetTooSmall);
                }
                result.proposals_truncated = true;
                real_next_cursor = Some(encode_cursor(&tag, 1, idx));
                break;
            }
        }
    } else if items.iter().any(is_allowlisted_proposal_notice) {
        result.proposals_truncated = true;
    }

    result.next_cursor = real_next_cursor;
    encoded_len(&result, MAX_RESPONSE_BYTES)?;
    Ok(result)
}

impl Host {
    /// Handles read-only S3/S4 `nextProposals` requests from one authorized turn.
    pub(super) async fn proposals(&self, data: Value) -> Result<Value, Error> {
        let req: ProposalRequest = parse(data)?;
        validate_request(&req)?;
        self.verify().await?;
        match req {
            ProposalRequest::Inspect {
                session_id,
                turn_id,
                cursor,
            } => {
                let entry = self
                    .turn(&session_id, &turn_id)
                    .await?
                    .ok_or(Error::Stale)?;
                let result = inspect_entry_page(
                    &entry,
                    &session_id,
                    &turn_id,
                    &self.owner.user.0,
                    cursor.as_deref(),
                )?;
                self.verify().await?;
                self.session(&session_id)?;
                wire(result)
            }
            ProposalRequest::Decide { session_id, .. } => {
                self.session(&session_id)?;
                Err(Error::Unsupported)
            }
        }
    }
}

#[cfg(test)]
#[path = "proposals_tests.rs"]
mod tests;
