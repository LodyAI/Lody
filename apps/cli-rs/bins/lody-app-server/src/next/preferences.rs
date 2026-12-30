//! K1 typed Desktop Next preferences (`nextPreferences`).
//!
//! Only exposes consumer-backed preferences over existing authoritative stores:
//! - Host: `conversationSearch.enabled` via `DesktopWindow` search actions
//!   (unconditional atomic local file; reports `casSupported: false`).
//! - Session: `session.title` and `session.isPinned` via `NextMeta` + atomic
//!   Meta CAS (`DesktopWindow::next_edit_session`), plus read-only
//!   `session.titleSource` and `session.isArchived`.
//!
//! Excludes `composer.rs`, model/agent/session-agent picks (`agents.rs`), MCP,
//! and Role. Unsupported scopes (`workspace`, `machine`, `project`) return
//! honest empty pages with concrete underlying gaps and reject writes with
//! `Error::Unsupported` instead of inventing private storage or generic KV.

use super::{Host, local_file, parse, port, wire};
use lody_app::local_roost;
use lody_app_protocol::next::{Error, SessionId};
use lody_ports::{PortError, PortErrorKind};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

const DEFAULT_LIMIT: usize = 20;
const MAX_LIMIT: usize = 50;
const MAX_CHANGES: usize = 8;
const MAX_ID_BYTES: usize = 128;
const MAX_CURSOR_BYTES: usize = 256;
const MAX_TITLE_BYTES: usize = 256;
const MAX_TITLE_CHARS: usize = 200;
const CURSOR_VERSION: &str = "p1";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum PreferenceScope {
    Host {},
    Workspace {},
    Machine {},
    Project { project_id: String },
    Session { session_id: SessionId },
}

impl PreferenceScope {
    fn tag(&self) -> &'static str {
        match self {
            Self::Host {} => "host",
            Self::Workspace {} => "workspace",
            Self::Machine {} => "machine",
            Self::Project { .. } => "project",
            Self::Session { .. } => "session",
        }
    }

    fn validate(&self) -> Result<(), Error> {
        match self {
            Self::Project { project_id } => validate_id(project_id),
            Self::Session { session_id } => validate_id(&session_id.0),
            Self::Host {} | Self::Workspace {} | Self::Machine {} => Ok(()),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
enum PreferenceKey {
    #[serde(rename = "conversationSearch.enabled")]
    ConversationSearchEnabled,
    #[serde(rename = "session.title")]
    SessionTitle,
    #[serde(rename = "session.isPinned")]
    SessionIsPinned,
    #[serde(rename = "session.titleSource")]
    SessionTitleSource,
    #[serde(rename = "session.isArchived")]
    SessionIsArchived,
}

impl PreferenceKey {
    const HOST_KEYS: &[Self] = &[Self::ConversationSearchEnabled];
    const SESSION_KEYS: &[Self] = &[
        Self::SessionTitle,
        Self::SessionIsPinned,
        Self::SessionTitleSource,
        Self::SessionIsArchived,
    ];

    fn as_str(self) -> &'static str {
        match self {
            Self::ConversationSearchEnabled => "conversationSearch.enabled",
            Self::SessionTitle => "session.title",
            Self::SessionIsPinned => "session.isPinned",
            Self::SessionTitleSource => "session.titleSource",
            Self::SessionIsArchived => "session.isArchived",
        }
    }

    fn scope_tag(self) -> &'static str {
        match self {
            Self::ConversationSearchEnabled => "host",
            Self::SessionTitle
            | Self::SessionIsPinned
            | Self::SessionTitleSource
            | Self::SessionIsArchived => "session",
        }
    }

    fn writable(self) -> bool {
        matches!(
            self,
            Self::ConversationSearchEnabled | Self::SessionTitle | Self::SessionIsPinned
        )
    }

    fn cas_supported(self) -> bool {
        matches!(self, Self::SessionTitle | Self::SessionIsPinned)
    }

    fn can_clear(self) -> bool {
        matches!(
            self,
            Self::ConversationSearchEnabled | Self::SessionIsPinned
        )
    }
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum PreferenceRequest {
    List {
        scope: PreferenceScope,
        #[serde(default)]
        keys: Option<Vec<PreferenceKey>>,
        #[serde(default)]
        cursor: Option<String>,
        #[serde(default)]
        limit: Option<u16>,
    },
    Change {
        scope: PreferenceScope,
        changes: Vec<PreferenceChange>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "mode",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum PreferenceChange {
    Set {
        key: PreferenceKey,
        value: Value,
        #[serde(default)]
        expected_version: Option<String>,
    },
    Clear {
        key: PreferenceKey,
        #[serde(default)]
        expected_version: Option<String>,
    },
}

impl PreferenceChange {
    fn key(&self) -> PreferenceKey {
        match self {
            Self::Set { key, .. } | Self::Clear { key, .. } => *key,
        }
    }

    fn expected_version(&self) -> Option<&str> {
        match self {
            Self::Set {
                expected_version, ..
            }
            | Self::Clear {
                expected_version, ..
            } => expected_version.as_deref(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct PreferenceEntry {
    key: PreferenceKey,
    explicit: Option<Value>,
    effective: Value,
    source: &'static str,
    writable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    read_only_reason: Option<&'static str>,
    cas_supported: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
    can_clear: bool,
    persistence: &'static str,
    sync: &'static str,
    effect: &'static str,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct PreferenceGap {
    scope: &'static str,
    reason: &'static str,
    detail: &'static str,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum NormalizedOp {
    Set(Value),
    Clear,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ValidatedChange {
    key: PreferenceKey,
    op: NormalizedOp,
    expected_version: Option<String>,
}

fn validate_id(raw: &str) -> Result<(), Error> {
    if raw.is_empty()
        || raw.len() > MAX_ID_BYTES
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

fn validate_title(raw: &Value) -> Result<Value, Error> {
    let Some(text) = raw.as_str() else {
        return Err(Error::InvalidRequest);
    };
    let trimmed = text.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_TITLE_BYTES
        || trimmed.chars().count() > MAX_TITLE_CHARS
        || local_file::has_ctl_chars(trimmed)
    {
        return Err(Error::InvalidRequest);
    }
    Ok(Value::String(trimmed.to_owned()))
}

fn pref_port(err: PortError) -> Error {
    if matches!(err.kind, PortErrorKind::Conflict | PortErrorKind::NotFound) {
        return Error::Stale;
    }
    port(err)
}

fn field_version(key: PreferenceKey, raw_state: &Value) -> Result<String, Error> {
    let bytes = serde_json::to_vec(&(key.as_str(), raw_state)).map_err(|_| Error::Unconfirmed)?;
    Ok(hex::encode(Sha256::digest(&bytes)))
}

fn scope_fingerprint(scope: &PreferenceScope, keys: &[PreferenceKey]) -> Result<String, Error> {
    let key_names: Vec<&str> = keys.iter().map(|k| k.as_str()).collect();
    let bytes = serde_json::to_vec(&(CURSOR_VERSION, scope, key_names))
        .map_err(|_| Error::InvalidRequest)?;
    Ok(hex::encode(Sha256::digest(&bytes)))
}

fn encode_cursor(digest: &str, offset: usize) -> String {
    format!("{CURSOR_VERSION}:{digest}:{offset}")
}

fn decode_cursor(raw: &str, expected_digest: &str, total: usize) -> Result<usize, Error> {
    if raw.is_empty() || raw.len() > MAX_CURSOR_BYTES || local_file::has_ctl_chars(raw) {
        return Err(Error::InvalidRequest);
    }
    let mut parts = raw.splitn(3, ':');
    let (Some(CURSOR_VERSION), Some(digest), Some(offset_raw)) =
        (parts.next(), parts.next(), parts.next())
    else {
        return Err(Error::InvalidRequest);
    };
    if !is_hex64(digest) {
        return Err(Error::InvalidRequest);
    }
    let offset = offset_raw
        .parse::<usize>()
        .map_err(|_| Error::InvalidRequest)?;
    if digest != expected_digest || offset > total {
        return Err(Error::Stale);
    }
    Ok(offset)
}

fn scope_keys(scope: &PreferenceScope) -> &'static [PreferenceKey] {
    match scope {
        PreferenceScope::Host {} => PreferenceKey::HOST_KEYS,
        PreferenceScope::Session { .. } => PreferenceKey::SESSION_KEYS,
        PreferenceScope::Workspace {}
        | PreferenceScope::Machine {}
        | PreferenceScope::Project { .. } => &[],
    }
}

fn scope_gap(scope: &PreferenceScope) -> Option<PreferenceGap> {
    match scope {
        PreferenceScope::Workspace {} => Some(PreferenceGap {
            scope: "workspace",
            reason: "missing_typed_primitive",
            detail: "execute_settings ({workspaceId}:settings) is untyped, lacks CAS, and is not exposed on DesktopWindow",
        }),
        PreferenceScope::Machine {} => Some(PreferenceGap {
            scope: "machine",
            reason: "missing_machine_meta_primitive",
            detail: "machine-* Meta fields are not exposed via NextMeta or DesktopWindow conditional edit",
        }),
        PreferenceScope::Project { .. } => Some(PreferenceGap {
            scope: "project",
            reason: "missing_worktree_primitive",
            detail: "worktree_setup.rs scripts lack a public DaemonRuntime/DesktopWindow read-write API",
        }),
        PreferenceScope::Host {} | PreferenceScope::Session { .. } => None,
    }
}

fn select_keys(
    scope: &PreferenceScope,
    requested: Option<&[PreferenceKey]>,
) -> Result<Vec<PreferenceKey>, Error> {
    let available = scope_keys(scope);
    let Some(requested) = requested else {
        return Ok(available.to_vec());
    };
    if requested.len() > MAX_LIMIT {
        return Err(Error::InvalidRequest);
    }
    let mut out = Vec::with_capacity(requested.len());
    let mut seen = BTreeSet::new();
    for &key in requested {
        if key.scope_tag() != scope.tag() {
            return Err(Error::InvalidRequest);
        }
        if seen.insert(key) {
            out.push(key);
        }
    }
    Ok(out)
}

fn validate_changes(
    scope: &PreferenceScope,
    raw_changes: Vec<PreferenceChange>,
) -> Result<Vec<ValidatedChange>, Error> {
    if matches!(
        scope,
        PreferenceScope::Workspace {}
            | PreferenceScope::Machine {}
            | PreferenceScope::Project { .. }
    ) {
        return Err(Error::Unsupported);
    }
    if raw_changes.is_empty() || raw_changes.len() > MAX_CHANGES {
        return Err(Error::InvalidRequest);
    }
    let mut seen = BTreeSet::new();
    let mut out = Vec::with_capacity(raw_changes.len());
    for change in raw_changes {
        let key = change.key();
        if key.scope_tag() != scope.tag() || !key.writable() || !seen.insert(key) {
            return Err(Error::InvalidRequest);
        }
        let expected_version = match (key.cas_supported(), change.expected_version()) {
            (true, Some(ver)) if is_hex64(ver) => Some(ver.to_owned()),
            (false, None) => None,
            _ => return Err(Error::InvalidRequest),
        };
        let op = match change {
            PreferenceChange::Clear { .. } => {
                if !key.can_clear() {
                    return Err(Error::InvalidRequest);
                }
                NormalizedOp::Clear
            }
            PreferenceChange::Set { value, .. } => match key {
                PreferenceKey::ConversationSearchEnabled | PreferenceKey::SessionIsPinned => {
                    if !value.is_boolean() {
                        return Err(Error::InvalidRequest);
                    }
                    NormalizedOp::Set(value)
                }
                PreferenceKey::SessionTitle => NormalizedOp::Set(validate_title(&value)?),
                PreferenceKey::SessionTitleSource | PreferenceKey::SessionIsArchived => {
                    return Err(Error::InvalidRequest);
                }
            },
        };
        out.push(ValidatedChange {
            key,
            op,
            expected_version,
        });
    }
    Ok(out)
}

fn session_field_state(key: PreferenceKey, meta: &Map<String, Value>) -> Value {
    match key {
        PreferenceKey::SessionTitle => json!({
            "title": meta.get("title").cloned().unwrap_or(Value::Null),
            "titleSource": meta.get("titleSource").cloned().unwrap_or(Value::Null),
        }),
        PreferenceKey::SessionIsPinned => meta.get("isPinned").cloned().unwrap_or(Value::Null),
        PreferenceKey::SessionTitleSource => {
            meta.get("titleSource").cloned().unwrap_or(Value::Null)
        }
        PreferenceKey::SessionIsArchived => Value::Bool(local_roost::archived(meta)),
        PreferenceKey::ConversationSearchEnabled => Value::Null,
    }
}

fn build_session_entry(
    key: PreferenceKey,
    meta: &Map<String, Value>,
) -> Result<PreferenceEntry, Error> {
    let raw_state = session_field_state(key, meta);
    let version = if key.cas_supported() {
        Some(field_version(key, &raw_state)?)
    } else {
        None
    };
    let (explicit, effective, source, read_only_reason) = match key {
        PreferenceKey::SessionTitle => {
            let value = meta.get("title").filter(|v| v.is_string()).cloned();
            let eff = value.clone().unwrap_or(Value::Null);
            let src = if value.is_some() {
                "explicit"
            } else {
                "default"
            };
            (value, eff, src, None)
        }
        PreferenceKey::SessionIsPinned => {
            let value = meta.get("isPinned").filter(|v| v.is_boolean()).cloned();
            let eff = value.clone().unwrap_or(Value::Bool(false));
            let src = if value.is_some() {
                "explicit"
            } else {
                "default"
            };
            (value, eff, src, None)
        }
        PreferenceKey::SessionTitleSource => {
            let value = meta.get("titleSource").filter(|v| v.is_string()).cloned();
            let eff = value.clone().unwrap_or(Value::Null);
            (value, eff, "readOnly", Some("derived_from_title_mutation"))
        }
        PreferenceKey::SessionIsArchived => {
            let archived = Value::Bool(local_roost::archived(meta));
            (
                Some(archived.clone()),
                archived,
                "readOnly",
                Some("use_nextManage_for_lifecycle"),
            )
        }
        PreferenceKey::ConversationSearchEnabled => return Err(Error::InvalidRequest),
    };
    Ok(PreferenceEntry {
        key,
        explicit,
        effective,
        source,
        writable: key.writable(),
        read_only_reason,
        cas_supported: key.cas_supported(),
        version,
        can_clear: key.can_clear(),
        persistence: "metaFlock",
        sync: "workspaceMeta",
        effect: "immediate",
    })
}

fn build_host_search_entry(enabled: bool) -> PreferenceEntry {
    PreferenceEntry {
        key: PreferenceKey::ConversationSearchEnabled,
        // `getConversationSearchEnabled` only returns `{ enabled: bool }`; it cannot
        // distinguish an unset file from an explicit `true`.
        explicit: None,
        effective: Value::Bool(enabled),
        source: "hostStore",
        writable: true,
        read_only_reason: None,
        cas_supported: false,
        version: None,
        can_clear: true,
        persistence: "localFile",
        sync: "localOnly",
        effect: "immediate",
    }
}

fn compute_session_patch(
    meta: &Map<String, Value>,
    changes: &[ValidatedChange],
) -> Result<(bool, Map<String, Value>), Error> {
    let mut patch = Map::new();
    for change in changes {
        let actual = field_version(change.key, &session_field_state(change.key, meta))?;
        if change.expected_version.as_deref() != Some(actual.as_str()) {
            return Ok((true, Map::new()));
        }
        match change.key {
            PreferenceKey::SessionTitle => {
                let NormalizedOp::Set(title) = &change.op else {
                    return Err(Error::InvalidRequest);
                };
                if meta.get("title") != Some(title) {
                    patch.insert("title".to_owned(), title.clone());
                }
                let user_source = Value::String("user".to_owned());
                if meta.get("titleSource") != Some(&user_source) {
                    patch.insert("titleSource".to_owned(), user_source);
                }
            }
            PreferenceKey::SessionIsPinned => {
                let target = match &change.op {
                    NormalizedOp::Set(v) => v.clone(),
                    NormalizedOp::Clear => Value::Bool(false),
                };
                if meta.get("isPinned") != Some(&target) {
                    patch.insert("isPinned".to_owned(), target);
                }
            }
            PreferenceKey::ConversationSearchEnabled
            | PreferenceKey::SessionTitleSource
            | PreferenceKey::SessionIsArchived => return Err(Error::InvalidRequest),
        }
    }
    Ok((false, patch))
}

impl Host {
    /// Handles K1 `nextPreferences` requests (`list` and `change`).
    pub(super) async fn preferences(&self, data: Value) -> Result<Value, Error> {
        let req: PreferenceRequest = parse(data)?;
        match req {
            PreferenceRequest::List {
                scope,
                keys,
                cursor,
                limit,
            } => {
                scope.validate()?;
                let limit = match limit {
                    None => DEFAULT_LIMIT,
                    Some(n) if (1..=MAX_LIMIT).contains(&usize::from(n)) => usize::from(n),
                    Some(_) => return Err(Error::InvalidRequest),
                };
                let selected = select_keys(&scope, keys.as_deref())?;
                let digest = scope_fingerprint(&scope, &selected)?;
                let offset = match cursor.as_deref() {
                    Some(raw) => decode_cursor(raw, &digest, selected.len())?,
                    None => 0,
                };
                let end = offset.saturating_add(limit).min(selected.len());
                let page_keys = selected.get(offset..end).unwrap_or(&[]);
                let next_cursor = (end < selected.len()).then(|| encode_cursor(&digest, end));
                let gaps: Vec<PreferenceGap> = scope_gap(&scope).into_iter().collect();
                let supported = gaps.is_empty();

                let items = match &scope {
                    PreferenceScope::Host {} => {
                        let mut out = Vec::with_capacity(page_keys.len());
                        if !page_keys.is_empty() {
                            self.verify().await?;
                            let enabled = self.read_search_enabled().await?;
                            self.verify().await?;
                            out.push(build_host_search_entry(enabled));
                        }
                        out
                    }
                    PreferenceScope::Session { session_id } => {
                        let (_, meta) = self.session_header(session_id)?;
                        page_keys
                            .iter()
                            .map(|&key| build_session_entry(key, &meta))
                            .collect::<Result<Vec<_>, Error>>()?
                    }
                    PreferenceScope::Workspace {}
                    | PreferenceScope::Machine {}
                    | PreferenceScope::Project { .. } => Vec::new(),
                };
                wire(json!({
                    "op": "list",
                    "scope": scope,
                    "supported": supported,
                    "items": items,
                    "nextCursor": next_cursor,
                    "gaps": gaps,
                }))
            }
            PreferenceRequest::Change { scope, changes } => {
                scope.validate()?;
                let validated = validate_changes(&scope, changes)?;
                let touched_keys: Vec<PreferenceKey> = validated.iter().map(|c| c.key).collect();
                match &scope {
                    PreferenceScope::Host {} => {
                        self.verify().await?;
                        let Some(change) = validated.first() else {
                            return Err(Error::InvalidRequest);
                        };
                        let enabled = match &change.op {
                            NormalizedOp::Set(Value::Bool(v)) => *v,
                            NormalizedOp::Clear => true,
                            _ => return Err(Error::InvalidRequest),
                        };
                        let reply = self
                            .window
                            .execute(
                                "setConversationSearchEnabled",
                                json!({ "enabled": enabled }),
                            )
                            .await
                            .map_err(pref_port)?;
                        self.verify().await?;
                        let observed = reply
                            .get("enabled")
                            .and_then(Value::as_bool)
                            .ok_or(Error::Unconfirmed)?;
                        wire(json!({
                            "op": "change",
                            "scope": scope,
                            "status": "applied",
                            "items": [build_host_search_entry(observed)],
                        }))
                    }
                    PreferenceScope::Session { session_id } => {
                        self.verify().await?;
                        self.session(session_id)?;
                        let runtime = self
                            .server
                            .agent_subsystem
                            .active_runtime()
                            .ok_or(Error::Busy)?;
                        let changes_for_cas = validated.clone();
                        let wrote = Arc::new(AtomicBool::new(false));
                        let edit_res = self
                            .window
                            .next_edit_session(&self.owner.ws, &session_id.0, || {
                                let runtime = Arc::clone(&runtime);
                                let sid = session_id.clone();
                                let changes_for_cas = changes_for_cas.clone();
                                let wrote = Arc::clone(&wrote);
                                async move {
                                    wrote.store(false, Ordering::Relaxed);
                                    let edit = runtime
                                        .prepare_local_session_edit(
                                            self.caller(),
                                            self.owner.machine.clone(),
                                            self.owner.ws.clone(),
                                            sid.clone(),
                                            false,
                                        )
                                        .await?;
                                    if self.cancel.is_cancelled()
                                        || !self
                                            .server
                                            .agent_subsystem
                                            .active_runtime()
                                            .is_some_and(|active| Arc::ptr_eq(&active, &runtime))
                                    {
                                        return Err(PortError::new(
                                            PortErrorKind::Forbidden,
                                            "local runtime changed",
                                        ));
                                    }
                                    let meta = edit.sessions.get(&sid.0).ok_or_else(|| {
                                        PortError::new(PortErrorKind::NotFound, "missing session")
                                    })?;
                                    let (conflict, patch) =
                                        compute_session_patch(meta, &changes_for_cas).map_err(
                                            |_| {
                                                PortError::new(
                                                    PortErrorKind::InvalidInput,
                                                    "invalid preference patch",
                                                )
                                            },
                                        )?;
                                    if conflict {
                                        return Err(PortError::new(
                                            PortErrorKind::Conflict,
                                            "preference version changed",
                                        ));
                                    }
                                    wrote.store(!patch.is_empty(), Ordering::Relaxed);
                                    let patches = if patch.is_empty() {
                                        std::collections::BTreeMap::new()
                                    } else {
                                        std::collections::BTreeMap::from([(sid.0, patch)])
                                    };
                                    Ok((patches, edit))
                                }
                            })
                            .await;
                        let status = match edit_res {
                            Ok(()) if wrote.load(Ordering::Relaxed) => "applied",
                            Ok(()) => "unchanged",
                            Err(err) if err.kind == PortErrorKind::Conflict => "conflict",
                            Err(err) => return Err(pref_port(err)),
                        };
                        self.verify().await?;
                        let (_, meta) = self.session_header(session_id)?;
                        let items = touched_keys
                            .iter()
                            .map(|&key| build_session_entry(key, &meta))
                            .collect::<Result<Vec<_>, Error>>()?;
                        wire(json!({
                            "op": "change",
                            "scope": scope,
                            "status": status,
                            "items": items,
                        }))
                    }
                    PreferenceScope::Workspace {}
                    | PreferenceScope::Machine {}
                    | PreferenceScope::Project { .. } => Err(Error::Unsupported),
                }
            }
        }
    }

    async fn read_search_enabled(&self) -> Result<bool, Error> {
        let reply = self
            .window
            .execute("getConversationSearchEnabled", json!({}))
            .await
            .map_err(pref_port)?;
        reply
            .get("enabled")
            .and_then(Value::as_bool)
            .ok_or(Error::Unconfirmed)
    }
}

#[cfg(test)]
#[path = "preferences_tests.rs"]
mod tests;
