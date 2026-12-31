//! Pure validation, token-binding, sanitization, and versioned draft helpers
//! shared by the canonical Phase 3C command adapters in `crate::next`.

use lody_app_protocol::commands::{
    ConfigOptionValue, CreateSessionParams, CreateSessionSource, QueueEditAction, QueueEditParams,
    TurnRunConfig,
};
use lody_app_protocol::next::{
    Error, MESSAGE_BYTES, Quote, ScopeId, SessionId, Submit, check_size,
};
use lody_client::{MessageQuoteInput, append_message_quotes};
use lody_ports::data_plane::{LocalDraftEdit, LocalDraftSaveContent};
use lody_ports::{PermissionDecision, PortError, PortErrorKind};
use lody_runtime::{
    MAX_PERM_TITLE_BYTES, sanitize_perm_kind, sanitize_perm_option_kind, sanitize_perm_text,
    sanitize_perm_title,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::OnceLock;

// ---- Queue edit token & mapping helpers ----

pub(crate) const MAX_EDIT_TEXT_BYTES: usize = 32 * 1024;

pub(crate) fn valid_queue_id(id: &str) -> bool {
    !id.is_empty() && id.trim() == id && id.len() <= 256 && !id.chars().any(char::is_control)
}

pub(crate) fn valid_request_id(id: &str) -> bool {
    !id.trim().is_empty()
        && id.len() <= 128
        && id.trim() == id
        && !id.bytes().any(|b| b < 0x20 || b == 0x7f)
}

pub(crate) fn is_hex64(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn stored_queue_token(connection: &str, scope: ScopeId, nonce: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(connection.as_bytes());
    hasher.update([0]);
    hasher.update(scope.0.to_be_bytes());
    hasher.update(nonce.as_bytes());
    hex::encode(hasher.finalize())
}

pub(crate) fn bind_wire_edit_token(nonce: &str, started_at: u64) -> String {
    format!("{nonce}.{started_at}")
}

pub(crate) fn parse_wire_edit_token(bound: &str) -> Result<(String, u64), Error> {
    let (token, started_raw) = bound.rsplit_once('.').ok_or(Error::InvalidRequest)?;
    if !valid_request_id(token)
        || started_raw.is_empty()
        || !started_raw.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(Error::InvalidRequest);
    }
    let started_at = started_raw
        .parse::<u64>()
        .map_err(|_| Error::InvalidRequest)?;
    Ok((token.to_owned(), started_at))
}

pub(crate) fn map_edit_err(err: PortError, is_start: bool) -> Error {
    match err.kind {
        PortErrorKind::NotFound => Error::Stale,
        PortErrorKind::Conflict if is_start => Error::Busy,
        PortErrorKind::Conflict => Error::Stale,
        PortErrorKind::CapabilityUnavailable => Error::Unsupported,
        PortErrorKind::InvalidInput => Error::InvalidRequest,
        PortErrorKind::Forbidden => Error::Unauthorized,
        _ => crate::router_helpers::next_wire::port(err),
    }
}

pub(crate) fn build_canonical_queue_edit(
    connection_id: &str,
    scope: ScopeId,
    params: QueueEditParams,
) -> Result<(SessionId, String, lody_app_protocol::next::InputId, Option<String>, LocalDraftEdit), Error> {
    let sid = params.target.session_id;
    let (nonce_out, edit) = match params.action {
        QueueEditAction::Start { request_id } => {
            let allow_replay = request_id.is_some();
            let nonce = request_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
            let edit_token = stored_queue_token(connection_id, scope, &nonce);
            (
                Some(nonce),
                LocalDraftEdit::Start {
                    edit_token,
                    allow_replay,
                },
            )
        }
        QueueEditAction::Renew { edit_token } => {
            let (raw_token, expected_started_at) = parse_wire_edit_token(&edit_token)?;
            let stored = stored_queue_token(connection_id, scope, &raw_token);
            (
                Some(raw_token),
                LocalDraftEdit::Renew {
                    edit_token: stored,
                    expected_started_at,
                },
            )
        }
        QueueEditAction::Save {
            edit_token,
            expected_version,
            operation_id,
            text,
            quotes,
            input_blocks,
            run_config,
        } => {
            let (raw_token, expected_started_at) = parse_wire_edit_token(&edit_token)?;
            let quotes_json = quotes
                .map(|qs| {
                    qs.into_iter()
                        .map(|q| serde_json::to_value(q).map_err(|_| Error::InvalidRequest))
                        .collect::<Result<Vec<_>, _>>()
                })
                .transpose()?;
            let run_config_json = run_config
                .map(|cfg| serde_json::to_value(cfg).map_err(|_| Error::InvalidRequest))
                .transpose()?;
            (
                None,
                LocalDraftEdit::Save {
                    edit_token: stored_queue_token(connection_id, scope, &raw_token),
                    expected_started_at,
                    expected_version,
                    content: LocalDraftSaveContent {
                        text,
                        quotes: quotes_json,
                        input_blocks,
                        run_config: run_config_json,
                        operation_id: Some(operation_id),
                    },
                },
            )
        }
        QueueEditAction::Cancel { edit_token } => {
            let (raw_token, expected_started_at) = parse_wire_edit_token(&edit_token)?;
            (
                None,
                LocalDraftEdit::Cancel {
                    edit_token: stored_queue_token(connection_id, scope, &raw_token),
                    expected_started_at,
                },
            )
        }
    };
    Ok((sid, params.queue_item_id, params.input_id, nonce_out, edit))
}

// ---- Interaction binding-token & sanitization helpers ----

pub(crate) const MAX_INTERACTION_ID_BYTES: usize = 256;
pub(crate) const MAX_INTERACTION_NOTES_BYTES: usize = 4096;
pub(crate) const MAX_INTERACTION_LIST_ITEMS: usize = 32;
const MAX_INTERACTION_OPTIONS: usize = 16;
const MAX_BINDING_CACHE: usize = 1024;

#[derive(Clone)]
pub(crate) struct BindingEntry {
    pub(crate) connection_id: String,
    pub(crate) scope_id: ScopeId,
    pub(crate) session_id: String,
    pub(crate) request_id: String,
    pub(crate) tool_call_id: String,
    pub(crate) user_turn_id: String,
    pub(crate) assistant_id: String,
    pub(crate) generation: u64,
}

#[derive(Default)]
struct BindingCache {
    entries: HashMap<String, BindingEntry>,
    order: VecDeque<String>,
}

fn binding_secret() -> &'static [u8; 32] {
    static SECRET: OnceLock<[u8; 32]> = OnceLock::new();
    SECRET.get_or_init(|| {
        let mut h = Sha256::new();
        h.update(b"lody-interaction-binding-v1\0");
        h.update(uuid::Uuid::new_v4().as_bytes());
        h.update(uuid::Uuid::new_v4().as_bytes());
        h.update(uuid::Uuid::new_v4().as_bytes());
        h.finalize().into()
    })
}

fn binding_cache() -> &'static Mutex<BindingCache> {
    static CACHE: OnceLock<Mutex<BindingCache>> = OnceLock::new();
    CACHE.get_or_init(Mutex::default)
}

fn hash_field(h: &mut Sha256, value: &[u8]) {
    h.update((value.len() as u64).to_be_bytes());
    h.update(value);
}

#[allow(clippy::too_many_arguments)]
fn compute_binding_token(
    connection_id: &str,
    scope_id: ScopeId,
    session_id: &str,
    request_id: &str,
    tool_call_id: &str,
    user_turn_id: &str,
    assistant_id: &str,
    generation: u64,
) -> String {
    let mut h = Sha256::new();
    h.update(b"lody-binding-token-v1\0");
    h.update(binding_secret());
    hash_field(&mut h, connection_id.as_bytes());
    h.update(scope_id.0.to_be_bytes());
    hash_field(&mut h, session_id.as_bytes());
    hash_field(&mut h, request_id.as_bytes());
    hash_field(&mut h, tool_call_id.as_bytes());
    hash_field(&mut h, user_turn_id.as_bytes());
    hash_field(&mut h, assistant_id.as_bytes());
    h.update(generation.to_be_bytes());
    format!("bt_{}", hex::encode(h.finalize()))
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn record_binding(token: &str, entry: BindingEntry) {
    let mut cache = binding_cache().lock();
    if cache.entries.contains_key(token) {
        return;
    }
    if cache.order.len() >= MAX_BINDING_CACHE
        && let Some(evicted) = cache.order.pop_front()
    {
        cache.entries.remove(&evicted);
    }
    cache.order.push_back(token.to_owned());
    cache.entries.insert(token.to_owned(), entry);
}

pub(crate) fn lookup_binding(
    connection_id: &str,
    scope_id: ScopeId,
    session_id: &str,
    request_id: &str,
    supplied_token: &str,
) -> Option<BindingEntry> {
    let entry = binding_cache().lock().entries.get(supplied_token).cloned()?;
    let expected = compute_binding_token(
        &entry.connection_id,
        entry.scope_id,
        &entry.session_id,
        &entry.request_id,
        &entry.tool_call_id,
        &entry.user_turn_id,
        &entry.assistant_id,
        entry.generation,
    );
    if !ct_eq(expected.as_bytes(), supplied_token.as_bytes())
        || entry.connection_id != connection_id
        || entry.scope_id != scope_id
        || entry.session_id != session_id
        || entry.request_id != request_id
    {
        return None;
    }
    Some(entry)
}

pub(crate) fn valid_interaction_id(raw: &str) -> bool {
    !raw.is_empty() && raw.len() <= MAX_INTERACTION_ID_BYTES && !raw.contains('\0') && raw.trim() == raw
}

pub(crate) fn sanitize_interaction_list(
    page: Value,
    expected_session_id: &str,
    bind: Option<(&str, ScopeId)>,
) -> Result<Value, Error> {
    let obj = page.as_object().ok_or(Error::Unconfirmed)?;
    let session_id = obj
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| valid_interaction_id(s))
        .ok_or(Error::Unconfirmed)?;
    if session_id != expected_session_id {
        return Err(Error::Stale);
    }
    let raw_items = obj
        .get("items")
        .and_then(Value::as_array)
        .ok_or(Error::Unconfirmed)?;
    let mut items = Vec::with_capacity(raw_items.len().min(MAX_INTERACTION_LIST_ITEMS));
    for raw in raw_items.iter().take(MAX_INTERACTION_LIST_ITEMS) {
        let Some(item) = raw.as_object() else {
            continue;
        };
        let (Some(request_id), Some(tool_call_id), Some(user_turn_id), Some(assistant_id)) = (
            item.get("requestId")
                .and_then(Value::as_str)
                .filter(|s| valid_interaction_id(s)),
            item.get("toolCallId")
                .and_then(Value::as_str)
                .filter(|s| valid_interaction_id(s)),
            item.get("userTurnId")
                .and_then(Value::as_str)
                .filter(|s| valid_interaction_id(s)),
            item.get("assistantId")
                .and_then(Value::as_str)
                .filter(|s| valid_interaction_id(s)),
        ) else {
            continue;
        };
        let Some(generation) = item.get("generation").and_then(Value::as_u64) else {
            continue;
        };
        let Some(requested_at_ms) = item.get("requestedAtMs").and_then(Value::as_u64) else {
            continue;
        };
        let deadline_ms = match item.get("deadlineMs") {
            None | Some(Value::Null) => None,
            Some(v) => match v.as_u64() {
                Some(ts) => Some(ts),
                None => continue,
            },
        };
        let (options, options_valid) = match item.get("options").and_then(Value::as_array) {
            Some(raw_opts) if !raw_opts.is_empty() && raw_opts.len() <= MAX_INTERACTION_OPTIONS => {
                let mut options = Vec::with_capacity(raw_opts.len());
                let mut seen_opts = std::collections::BTreeSet::new();
                let mut all_valid = true;
                for opt in raw_opts {
                    let Some(opt_obj) = opt.as_object() else {
                        all_valid = false;
                        break;
                    };
                    let Some(option_id) = opt_obj
                        .get("optionId")
                        .and_then(Value::as_str)
                        .filter(|s| valid_interaction_id(s))
                    else {
                        all_valid = false;
                        break;
                    };
                    if !seen_opts.insert(option_id) {
                        all_valid = false;
                        break;
                    }
                    let Some(name) = sanitize_perm_text(
                        opt_obj.get("name").and_then(Value::as_str),
                        MAX_PERM_TITLE_BYTES,
                    ) else {
                        all_valid = false;
                        break;
                    };
                    let Some(kind) =
                        sanitize_perm_option_kind(opt_obj.get("kind").and_then(Value::as_str))
                    else {
                        all_valid = false;
                        break;
                    };
                    options.push(json!({
                        "optionId": option_id,
                        "name": name,
                        "kind": kind,
                    }));
                }
                if all_valid {
                    (options, true)
                } else {
                    (Vec::new(), false)
                }
            }
            _ => (Vec::new(), false),
        };
        let title = sanitize_perm_title(item.get("title").and_then(Value::as_str));
        let kind = sanitize_perm_kind(item.get("kind").and_then(Value::as_str));
        let context_complete = title.is_some() && options_valid;
        let mut safe_item = json!({
            "requestId": request_id,
            "toolCallId": tool_call_id,
            "userTurnId": user_turn_id,
            "assistantId": assistant_id,
            "generation": generation,
            "requestedAtMs": requested_at_ms,
            "deadlineMs": deadline_ms,
            "contextComplete": context_complete,
            "options": options,
        });
        if let Some(safe_obj) = safe_item.as_object_mut() {
            if let Some((connection_id, scope_id)) = bind {
                let token = compute_binding_token(
                    connection_id,
                    scope_id,
                    session_id,
                    request_id,
                    tool_call_id,
                    user_turn_id,
                    assistant_id,
                    generation,
                );
                record_binding(
                    &token,
                    BindingEntry {
                        connection_id: connection_id.to_owned(),
                        scope_id,
                        session_id: session_id.to_owned(),
                        request_id: request_id.to_owned(),
                        tool_call_id: tool_call_id.to_owned(),
                        user_turn_id: user_turn_id.to_owned(),
                        assistant_id: assistant_id.to_owned(),
                        generation,
                    },
                );
                safe_obj.insert("bindingToken".to_owned(), Value::String(token));
            }
            if let Some(t) = title {
                safe_obj.insert("title".to_owned(), Value::String(t));
            }
            if let Some(k) = kind {
                safe_obj.insert("kind".to_owned(), Value::String(k));
            }
        }
        items.push(safe_item);
    }
    Ok(json!({
        "sessionId": session_id,
        "items": items,
    }))
}

#[derive(Debug)]
pub(crate) struct ReplyInput {
    pub(crate) request_id: String,
    pub(crate) tool_call_id: String,
    pub(crate) user_turn_id: String,
    pub(crate) assistant_id: String,
    pub(crate) generation: u64,
    pub(crate) cancelled: bool,
    pub(crate) selected_option_id: Option<String>,
    pub(crate) notes: Option<String>,
}

#[derive(Debug)]
pub(crate) struct ValidatedReply {
    pub(crate) user_turn_id: String,
    pub(crate) assistant_id: String,
    pub(crate) generation: u64,
    pub(crate) tool_call_id: String,
    pub(crate) decision: PermissionDecision,
}

pub(crate) fn validate_interaction_reply(input: ReplyInput) -> Result<ValidatedReply, Error> {
    if !valid_interaction_id(&input.request_id)
        || !valid_interaction_id(&input.tool_call_id)
        || !valid_interaction_id(&input.user_turn_id)
        || !valid_interaction_id(&input.assistant_id)
    {
        return Err(Error::InvalidRequest);
    }
    if input.cancelled {
        if input.selected_option_id.is_some() {
            return Err(Error::InvalidRequest);
        }
    } else if !input
        .selected_option_id
        .as_deref()
        .is_some_and(valid_interaction_id)
    {
        return Err(Error::InvalidRequest);
    }
    if let Some(ref text) = input.notes
        && (text.len() > MAX_INTERACTION_NOTES_BYTES || text.contains('\0'))
    {
        return Err(Error::InvalidRequest);
    }
    Ok(ValidatedReply {
        user_turn_id: input.user_turn_id,
        assistant_id: input.assistant_id,
        generation: input.generation,
        tool_call_id: input.tool_call_id,
        decision: PermissionDecision {
            request_id: input.request_id,
            selected_option_id: input.selected_option_id,
            cancelled: input.cancelled,
            notes: input.notes,
            meta: None,
        },
    })
}

// ---- Per-connection memory-only DraftStore ----

const MAX_DRAFT_SESSION_ID_BYTES: usize = 256;
const MAX_DRAFT_REVISION_BYTES: usize = 64;
pub(crate) const MAX_DRAFT_BODY_BYTES: usize = 32 * 1024;
const MAX_DRAFT_JSON_BYTES: u32 = MESSAGE_BYTES - 1024;
pub(crate) const MAX_DRAFT_SESSIONS: usize = 64;
pub(crate) const MAX_TOTAL_DRAFT_BYTES: usize = 512 * 1024;

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum DraftRequest {
    Load {
        #[serde(rename = "sessionId")]
        session_id: SessionId,
    },
    Save {
        #[serde(rename = "sessionId")]
        session_id: SessionId,
        #[serde(rename = "expectedRevision")]
        expected_revision: String,
        body: String,
    },
    Clear {
        #[serde(rename = "sessionId")]
        session_id: SessionId,
        #[serde(rename = "expectedRevision")]
        expected_revision: String,
    },
}

impl DraftRequest {
    pub(crate) fn session_id(&self) -> &SessionId {
        match self {
            Self::Load { session_id }
            | Self::Save { session_id, .. }
            | Self::Clear { session_id, .. } => session_id,
        }
    }

    pub(crate) fn validate(&self) -> Result<(), Error> {
        validate_draft_session_id(self.session_id())?;
        match self {
            Self::Load { .. } => Ok(()),
            Self::Save {
                expected_revision,
                body,
                ..
            } => {
                validate_draft_revision(expected_revision)?;
                validate_draft_body(body)
            }
            Self::Clear {
                expected_revision, ..
            } => validate_draft_revision(expected_revision),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub(crate) enum DraftResponse {
    Ok { revision: String, body: String },
    Saved { revision: String },
    Cleared { revision: String },
    Conflict { revision: String, body: String },
}

#[derive(Clone, Debug)]
struct DraftEntry {
    revision: String,
    version: u64,
    body: String,
    extra_bytes: usize,
}

impl DraftEntry {
    fn charged_bytes(&self) -> usize {
        self.body.len().saturating_add(self.extra_bytes)
    }
}

#[derive(Default)]
struct DraftInner {
    entries: HashMap<String, DraftEntry>,
    total_bytes: usize,
}

#[derive(Default)]
pub(crate) struct DraftStore {
    inner: Mutex<DraftInner>,
}

impl DraftStore {
    pub(crate) fn clear_all(&self) {
        let mut inner = self.inner.lock();
        inner.entries.clear();
        inner.total_bytes = 0;
    }

    pub(crate) fn load(&self, session_id: &SessionId) -> DraftResponse {
        let inner = self.inner.lock();
        match inner.entries.get(&session_id.0) {
            Some(entry) => DraftResponse::Ok {
                revision: entry.revision.clone(),
                body: entry.body.clone(),
            },
            None => DraftResponse::Ok {
                revision: String::new(),
                body: String::new(),
            },
        }
    }

    pub(crate) fn save(
        &self,
        session_id: &SessionId,
        expected_revision: &str,
        body: &str,
    ) -> Result<DraftResponse, Error> {
        validate_draft_body(body)?;
        let mut inner = self.inner.lock();
        if let Some(current) = inner.entries.get(&session_id.0) {
            if current.revision != expected_revision {
                return Ok(DraftResponse::Conflict {
                    revision: current.revision.clone(),
                    body: current.body.clone(),
                });
            }
            let old_len = current.charged_bytes();
            if body.is_empty() {
                inner.entries.remove(&session_id.0);
                inner.total_bytes = inner.total_bytes.saturating_sub(old_len);
                return Ok(DraftResponse::Cleared {
                    revision: String::new(),
                });
            }
            let next_total = inner
                .total_bytes
                .saturating_sub(old_len)
                .checked_add(body.len())
                .ok_or(Error::BudgetTooSmall)?;
            if next_total > MAX_TOTAL_DRAFT_BYTES {
                return Err(Error::BudgetTooSmall);
            }
            let revision = fresh_draft_revision();
            let version = current.version.checked_add(1).ok_or(Error::Stale)?;
            inner.entries.insert(
                session_id.0.clone(),
                DraftEntry {
                    revision: revision.clone(),
                    version,
                    body: body.to_owned(),
                    extra_bytes: 0,
                },
            );
            inner.total_bytes = next_total;
            return Ok(DraftResponse::Saved { revision });
        }
        if !expected_revision.is_empty() {
            return Ok(DraftResponse::Conflict {
                revision: String::new(),
                body: String::new(),
            });
        }
        if body.is_empty() {
            return Ok(DraftResponse::Cleared {
                revision: String::new(),
            });
        }
        if inner.entries.len() >= MAX_DRAFT_SESSIONS {
            return Err(Error::BudgetTooSmall);
        }
        let next_total = inner
            .total_bytes
            .checked_add(body.len())
            .ok_or(Error::BudgetTooSmall)?;
        if next_total > MAX_TOTAL_DRAFT_BYTES {
            return Err(Error::BudgetTooSmall);
        }
        let revision = fresh_draft_revision();
        inner.entries.insert(
            session_id.0.clone(),
            DraftEntry {
                revision: revision.clone(),
                version: 1,
                body: body.to_owned(),
                extra_bytes: 0,
            },
        );
        inner.total_bytes = next_total;
        Ok(DraftResponse::Saved { revision })
    }

    pub(crate) fn save_versioned(
        &self,
        key: &str,
        expected_version: Option<u64>,
        body: &str,
        extra_bytes: usize,
        has_structured: bool,
    ) -> Result<u64, Error> {
        validate_draft_body(body)?;
        let charged = body
            .len()
            .checked_add(extra_bytes)
            .ok_or(Error::BudgetTooSmall)?;
        let mut inner = self.inner.lock();
        if let Some(current) = inner.entries.get(key) {
            if let Some(expected) = expected_version
                && current.version != expected
            {
                return Err(Error::Stale);
            }
            let old_len = current.charged_bytes();
            let version = current.version.checked_add(1).ok_or(Error::Stale)?;
            if body.is_empty() && !has_structured {
                inner.entries.remove(key);
                inner.total_bytes = inner.total_bytes.saturating_sub(old_len);
                return Ok(version);
            }
            let next_total = inner
                .total_bytes
                .saturating_sub(old_len)
                .checked_add(charged)
                .ok_or(Error::BudgetTooSmall)?;
            if next_total > MAX_TOTAL_DRAFT_BYTES {
                return Err(Error::BudgetTooSmall);
            }
            inner.entries.insert(
                key.to_owned(),
                DraftEntry {
                    revision: fresh_draft_revision(),
                    version,
                    body: body.to_owned(),
                    extra_bytes,
                },
            );
            inner.total_bytes = next_total;
            return Ok(version);
        }
        if expected_version.is_some_and(|v| v != 0) {
            return Err(Error::Stale);
        }
        if body.is_empty() && !has_structured {
            return Ok(0);
        }
        if inner.entries.len() >= MAX_DRAFT_SESSIONS {
            return Err(Error::BudgetTooSmall);
        }
        let next_total = inner
            .total_bytes
            .checked_add(charged)
            .ok_or(Error::BudgetTooSmall)?;
        if next_total > MAX_TOTAL_DRAFT_BYTES {
            return Err(Error::BudgetTooSmall);
        }
        inner.entries.insert(
            key.to_owned(),
            DraftEntry {
                revision: fresh_draft_revision(),
                version: 1,
                body: body.to_owned(),
                extra_bytes,
            },
        );
        inner.total_bytes = next_total;
        Ok(1)
    }

    pub(crate) fn clear(&self, session_id: &SessionId, expected_revision: &str) -> DraftResponse {
        let mut inner = self.inner.lock();
        let Some(current) = inner.entries.get(&session_id.0) else {
            return if expected_revision.is_empty() {
                DraftResponse::Cleared {
                    revision: String::new(),
                }
            } else {
                DraftResponse::Conflict {
                    revision: String::new(),
                    body: String::new(),
                }
            };
        };
        if current.revision != expected_revision {
            return DraftResponse::Conflict {
                revision: current.revision.clone(),
                body: current.body.clone(),
            };
        }
        let removed_len = current.charged_bytes();
        inner.entries.remove(&session_id.0);
        inner.total_bytes = inner.total_bytes.saturating_sub(removed_len);
        DraftResponse::Cleared {
            revision: String::new(),
        }
    }

    pub(crate) fn clear_versioned(
        &self,
        key: &str,
        expected_version: Option<u64>,
    ) -> Result<bool, Error> {
        let mut inner = self.inner.lock();
        let Some(current) = inner.entries.get(key) else {
            return if expected_version.is_some_and(|v| v != 0) {
                Err(Error::Stale)
            } else {
                Ok(false)
            };
        };
        if let Some(expected) = expected_version
            && current.version != expected
        {
            return Err(Error::Stale);
        }
        let removed_len = current.charged_bytes();
        inner.entries.remove(key);
        inner.total_bytes = inner.total_bytes.saturating_sub(removed_len);
        Ok(true)
    }
}

pub(crate) fn canonical_draft_key(session_id: &SessionId, draft_id: &str) -> String {
    if draft_id == session_id.0 {
        session_id.0.clone()
    } else {
        format!("{}\0{draft_id}", session_id.0)
    }
}

fn fresh_draft_revision() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

pub(crate) fn validate_draft_session_id(id: &SessionId) -> Result<(), Error> {
    if id.0.is_empty()
        || id.0.len() > MAX_DRAFT_SESSION_ID_BYTES
        || id.0.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn validate_draft_revision(rev: &str) -> Result<(), Error> {
    if rev.len() > MAX_DRAFT_REVISION_BYTES
        || (!rev.is_empty() && !rev.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn validate_draft_body(body: &str) -> Result<(), Error> {
    if body.len() > MAX_DRAFT_BODY_BYTES {
        return Err(Error::BudgetTooSmall);
    }
    let probe = DraftResponse::Ok {
        revision: "0".repeat(32),
        body: body.to_owned(),
    };
    check_size(&probe, MAX_DRAFT_JSON_BYTES)
}

// ---- Input quotes, run_config & create_session helpers ----

pub(crate) const MAX_QUOTES: usize = 8;
pub(crate) const MAX_QUOTE_ID_BYTES: usize = 256;
pub(crate) const MAX_QUOTE_TEXT_BYTES: usize = 8192;

pub(crate) struct ComposedInput {
    pub(crate) prompt: String,
    pub(crate) text_block: Option<Value>,
}

pub(crate) fn validate_quotes(quotes: &[Quote]) -> Result<(), Error> {
    if quotes.len() > MAX_QUOTES {
        return Err(Error::InvalidRequest);
    }
    let mut seen = HashSet::with_capacity(quotes.len());
    let mut total_bytes = 0usize;
    for quote in quotes {
        if quote.id.is_empty()
            || quote.id.trim() != quote.id
            || quote.id.len() > MAX_QUOTE_ID_BYTES
            || quote.id.chars().any(char::is_control)
            || !seen.insert(quote.id.as_str())
        {
            return Err(Error::InvalidRequest);
        }
        if quote.text.trim().is_empty() {
            return Err(Error::InvalidRequest);
        }
        total_bytes = total_bytes
            .checked_add(quote.text.len())
            .ok_or(Error::InvalidRequest)?;
        if total_bytes > MAX_QUOTE_TEXT_BYTES {
            return Err(Error::InvalidRequest);
        }
    }
    Ok(())
}

pub(crate) fn compose_input(text: &str, quotes: &[Quote]) -> Result<ComposedInput, Error> {
    if quotes.is_empty() {
        let text_block = (!text.trim().is_empty()).then(|| json!({"type":"text","text":text}));
        return Ok(ComposedInput {
            prompt: text.to_owned(),
            text_block,
        });
    }
    validate_quotes(quotes)?;
    let quote_inputs: Vec<MessageQuoteInput> = quotes
        .iter()
        .map(|q| MessageQuoteInput {
            id: q.id.clone(),
            text: q.text.clone(),
            comment: None,
        })
        .collect();
    let (prompt, spans) = append_message_quotes(text.trim(), Vec::new(), &quote_inputs);
    let mut block = Map::new();
    block.insert("type".to_owned(), json!("text"));
    block.insert("text".to_owned(), json!(prompt));
    if !spans.is_empty() {
        block.insert(
            "spans".to_owned(),
            serde_json::to_value(&spans).map_err(|_| Error::Unconfirmed)?,
        );
    }
    Ok(ComposedInput {
        prompt,
        text_block: Some(Value::Object(block)),
    })
}

pub(crate) fn validate_submit_extensions(input: &Submit) -> Result<(), Error> {
    if let Some(cfg) = &input.run_config {
        cfg.validate()?;
        if cfg.agent_role_id.is_some()
            || cfg.agent_role_revision.is_some()
            || cfg.mcp_server_ids.is_some()
            || cfg.memory.is_some()
        {
            return Err(Error::Unsupported);
        }
    }
    if let Some(create) = &input.create_session {
        create.validate()?;
        if !matches!(create.source, CreateSessionSource::Project { .. })
            || create.base_branch.is_some()
        {
            return Err(Error::Unsupported);
        }
        if input
            .run_config
            .as_ref()
            .and_then(|c| c.agent_config_id.as_deref())
            .is_none()
        {
            return Err(Error::InvalidRequest);
        }
    }
    Ok(())
}

pub(crate) fn derive_session_title(create: &CreateSessionParams, text: &str) -> String {
    create
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| {
            match text.lines().map(str::trim).find(|s| !s.is_empty()) {
                Some(line) => line.chars().take(80).collect(),
                None => "New session".to_owned(),
            }
        })
}

pub(crate) fn verify_run_config_matches_live(live: &Value, cfg: &TurnRunConfig) -> Result<(), Error> {
    for (key, expected) in [
        ("agentConfigId", cfg.agent_config_id.as_deref()),
        ("modeId", cfg.mode_id.as_deref()),
        ("modelId", cfg.model_id.as_deref()),
    ] {
        if let Some(val) = expected
            && live.get(key).and_then(Value::as_str) != Some(val)
        {
            return Err(Error::Unsupported);
        }
    }
    if !cfg.config_option_values.is_empty() {
        let live_opts = live.get("configOptionValues").and_then(Value::as_object);
        for (k, v) in &cfg.config_option_values {
            let expected_json = match v {
                ConfigOptionValue::String(s) => Value::String(s.clone()),
                ConfigOptionValue::Bool(b) => Value::Bool(*b),
            };
            if live_opts.and_then(|o| o.get(k)) != Some(&expected_json) {
                return Err(Error::Unsupported);
            }
        }
    }
    Ok(())
}
