//! K1 typed Desktop Next preferences (`nextPreferences`).
//!
//! Only exposes consumer-backed preferences over existing authoritative stores:
//! - Host: `conversationSearch.enabled` via `DesktopWindow` search actions
//!   (unconditional atomic local file; reports `casSupported: false`).
//! - Workspace: `workspace.gitIdentity` via `{ws}:wf:workspace` key
//!   `["gitId", ownerUserId]` with canonical SHA-256 CAS, compact wire format
//!   compatibility (`{m, o?, n?, e?, u}`), unknown-field preservation, and
//!   strict self-only authorization (`self.owner.user`).
//! - Machine: `machine.defaultMcpServerIds` via `{ws}:mf:{machineId}` key
//!   `["mcpDefault"]` with canonical SHA-256 CAS and unknown-field preservation.
//! - Project: `project.defaultMcpServerIds` via `{ws}:wf:workspace` key
//!   `["projectMcpDefault", json(["v1","local",machineId,projectId])]` with
//!   canonical SHA-256 CAS, unknown-field preservation, and project ownership check.
//! - Session: `session.title` and `session.isPinned` via `NextMeta` + atomic
//!   Meta CAS (`DesktopWindow::next_edit_session`), plus read-only
//!   `session.titleSource` and `session.isArchived`.
//!
//! Excludes `composer.rs`, model/agent/session-agent picks (`agents.rs`), MCP,
//! Role, and untyped `execute_settings ({workspaceId}:settings)`.

use super::{Host, local_file, parse, port, wire};
use lody_app::{AppQuery, AppResponse, local_roost};
use lody_app_protocol::next::{Error, SessionId};
use lody_engine::LoroEngineHub;
use lody_ports::{LocalProjectId, LocalProjectRecord, PortError, PortErrorKind, WorkspaceId};
use lody_runtime::git_identity::{
    GitCommitIdentityMode, MemberGitIdentityPreference, normalize_git_identity_email,
    normalize_git_identity_name, normalize_member_git_identity_preference,
};
use loro_repo_client::loro_repo_types::{
    ClientRequest, FlockKey, FlockOp, FlockReadBudget, FlockReadSelector, FlockStateEntry, RoomKey,
    RpcResult, WireValue,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

const DEFAULT_LIMIT: usize = 20;
const MAX_LIMIT: usize = 50;
const MAX_CHANGES: usize = 8;
const MAX_ID_BYTES: usize = 128;
const MAX_MCP_DEFAULT_IDS: usize = 64;
const MAX_SCANNED_MCP: usize = 1024;
const MAX_SCANNED_MCP_BYTES: usize = 1024 * 1024;
const MAX_CURSOR_BYTES: usize = 256;
const MAX_TITLE_BYTES: usize = 256;
const MAX_TITLE_CHARS: usize = 200;
const CURSOR_VERSION: &str = "p1";
const READ_BUDGET: FlockReadBudget = FlockReadBudget {
    max_rows: 16,
    max_bytes: 256 * 1024,
};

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
    #[serde(rename = "workspace.gitIdentity")]
    WorkspaceGitIdentity,
    #[serde(rename = "machine.defaultMcpServerIds")]
    MachineDefaultMcpServerIds,
    #[serde(rename = "project.defaultMcpServerIds")]
    ProjectDefaultMcpServerIds,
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
    const WORKSPACE_KEYS: &[Self] = &[Self::WorkspaceGitIdentity];
    const MACHINE_KEYS: &[Self] = &[Self::MachineDefaultMcpServerIds];
    const PROJECT_KEYS: &[Self] = &[Self::ProjectDefaultMcpServerIds];
    const SESSION_KEYS: &[Self] = &[
        Self::SessionTitle,
        Self::SessionIsPinned,
        Self::SessionTitleSource,
        Self::SessionIsArchived,
    ];

    fn as_str(self) -> &'static str {
        match self {
            Self::ConversationSearchEnabled => "conversationSearch.enabled",
            Self::WorkspaceGitIdentity => "workspace.gitIdentity",
            Self::MachineDefaultMcpServerIds => "machine.defaultMcpServerIds",
            Self::ProjectDefaultMcpServerIds => "project.defaultMcpServerIds",
            Self::SessionTitle => "session.title",
            Self::SessionIsPinned => "session.isPinned",
            Self::SessionTitleSource => "session.titleSource",
            Self::SessionIsArchived => "session.isArchived",
        }
    }

    fn scope_tag(self) -> &'static str {
        match self {
            Self::ConversationSearchEnabled => "host",
            Self::WorkspaceGitIdentity => "workspace",
            Self::MachineDefaultMcpServerIds => "machine",
            Self::ProjectDefaultMcpServerIds => "project",
            Self::SessionTitle
            | Self::SessionIsPinned
            | Self::SessionTitleSource
            | Self::SessionIsArchived => "session",
        }
    }

    fn writable(self) -> bool {
        matches!(
            self,
            Self::ConversationSearchEnabled
                | Self::WorkspaceGitIdentity
                | Self::MachineDefaultMcpServerIds
                | Self::ProjectDefaultMcpServerIds
                | Self::SessionTitle
                | Self::SessionIsPinned
        )
    }

    fn cas_supported(self) -> bool {
        matches!(
            self,
            Self::WorkspaceGitIdentity
                | Self::MachineDefaultMcpServerIds
                | Self::ProjectDefaultMcpServerIds
                | Self::SessionTitle
                | Self::SessionIsPinned
        )
    }

    fn can_clear(self) -> bool {
        matches!(
            self,
            Self::ConversationSearchEnabled
                | Self::WorkspaceGitIdentity
                | Self::MachineDefaultMcpServerIds
                | Self::ProjectDefaultMcpServerIds
                | Self::SessionIsPinned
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

fn project_query_error(err: PortError) -> Error {
    match err.kind {
        PortErrorKind::Unauthorized
        | PortErrorKind::Forbidden
        | PortErrorKind::NotFound
        | PortErrorKind::EntitlementReadOnly => Error::Unauthorized,
        PortErrorKind::InvalidInput => Error::InvalidRequest,
        PortErrorKind::Unavailable | PortErrorKind::Conflict => Error::Busy,
        _ => Error::Unconfirmed,
    }
}

fn verify_local_namespace_loaded(hub: &LoroEngineHub, ws: &WorkspaceId) -> Result<(), Error> {
    if !hub.has_namespace_loaded_or_on_disk(ws) {
        return Err(Error::Unauthorized);
    }
    Ok(())
}

fn verify_project_registered_in_hub(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    machine_id: &str,
    project_id: &str,
) -> Result<(), Error> {
    verify_local_namespace_loaded(hub, ws)?;
    let Some(val) = get_flock_optional(
        hub,
        ws,
        &machine_flock_room(ws, machine_id),
        &["localProject", project_id],
    )?
    else {
        return Err(Error::Unauthorized);
    };
    let record =
        serde_json::from_value::<LocalProjectRecord>(val).map_err(|_| Error::Unauthorized)?;
    if record.project_id.0 != project_id {
        return Err(Error::Unauthorized);
    }
    Ok(())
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
        PreferenceScope::Workspace {} => PreferenceKey::WORKSPACE_KEYS,
        PreferenceScope::Machine {} => PreferenceKey::MACHINE_KEYS,
        PreferenceScope::Project { .. } => PreferenceKey::PROJECT_KEYS,
        PreferenceScope::Session { .. } => PreferenceKey::SESSION_KEYS,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum GitIdentityModeInput {
    Auto,
    Account,
    GithubNoreply,
    Custom,
}

impl GitIdentityModeInput {
    fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Account => "account",
            Self::GithubNoreply => "github_noreply",
            Self::Custom => "custom",
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GitIdentityInput {
    mode: GitIdentityModeInput,
    #[serde(default)]
    override_my_machine: bool,
    #[serde(default)]
    custom_name: Option<String>,
    #[serde(default)]
    custom_email: Option<String>,
}

fn git_identity_mode_str(mode: GitCommitIdentityMode) -> &'static str {
    match mode {
        GitCommitIdentityMode::Auto => "auto",
        GitCommitIdentityMode::Account => "account",
        GitCommitIdentityMode::GithubNoreply => "github_noreply",
        GitCommitIdentityMode::Custom => "custom",
    }
}

fn git_identity_mode_wire(mode: GitCommitIdentityMode) -> &'static str {
    match mode {
        GitCommitIdentityMode::Auto => "d",
        GitCommitIdentityMode::Account => "a",
        GitCommitIdentityMode::GithubNoreply => "gh",
        GitCommitIdentityMode::Custom => "c",
    }
}

fn validate_git_identity_input(raw: &Value) -> Result<Value, Error> {
    let input: GitIdentityInput =
        serde_json::from_value(raw.clone()).map_err(|_| Error::InvalidRequest)?;
    match input.mode {
        GitIdentityModeInput::Custom => {
            let raw_name = input.custom_name.as_deref().ok_or(Error::InvalidRequest)?;
            let raw_email = input.custom_email.as_deref().ok_or(Error::InvalidRequest)?;
            if local_file::has_ctl_chars(raw_name) || local_file::has_ctl_chars(raw_email) {
                return Err(Error::InvalidRequest);
            }
            let name = normalize_git_identity_name(Some(raw_name)).ok_or(Error::InvalidRequest)?;
            let email =
                normalize_git_identity_email(Some(raw_email)).ok_or(Error::InvalidRequest)?;
            Ok(json!({
                "mode": input.mode.as_str(),
                "overrideMyMachine": input.override_my_machine,
                "customName": name,
                "customEmail": email,
            }))
        }
        GitIdentityModeInput::Auto
        | GitIdentityModeInput::Account
        | GitIdentityModeInput::GithubNoreply => {
            if input.custom_name.is_some() || input.custom_email.is_some() {
                return Err(Error::InvalidRequest);
            }
            Ok(json!({
                "mode": input.mode.as_str(),
                "overrideMyMachine": input.override_my_machine,
            }))
        }
    }
}

fn git_identity_value(pref: &MemberGitIdentityPreference) -> Value {
    let mut obj = Map::new();
    obj.insert(
        "mode".to_owned(),
        Value::String(git_identity_mode_str(pref.mode).to_owned()),
    );
    obj.insert(
        "overrideMyMachine".to_owned(),
        Value::Bool(pref.override_my_machine),
    );
    if pref.mode == GitCommitIdentityMode::Custom {
        if let Some(ref name) = pref.custom_name {
            obj.insert("customName".to_owned(), Value::String(name.clone()));
        }
        if let Some(ref email) = pref.custom_email {
            obj.insert("customEmail".to_owned(), Value::String(email.clone()));
        }
    }
    obj.insert("updatedAt".to_owned(), json!(pref.updated_at));
    Value::Object(obj)
}

fn same_semantic_git_identity(
    a: &MemberGitIdentityPreference,
    b: &MemberGitIdentityPreference,
) -> bool {
    a.mode == b.mode
        && a.override_my_machine == b.override_my_machine
        && a.custom_name == b.custom_name
        && a.custom_email == b.custom_email
}

fn serialize_git_identity_row(base: Option<&Value>, pref: &MemberGitIdentityPreference) -> Value {
    let mut obj = match base {
        Some(Value::Object(existing)) => existing.clone(),
        _ => Map::new(),
    };
    for legacy_key in [
        "m",
        "mode",
        "o",
        "overrideMyMachine",
        "n",
        "customName",
        "e",
        "customEmail",
        "u",
        "updatedAt",
    ] {
        obj.remove(legacy_key);
    }
    obj.insert(
        "m".to_owned(),
        Value::String(git_identity_mode_wire(pref.mode).to_owned()),
    );
    obj.insert("u".to_owned(), json!(pref.updated_at));
    if pref.override_my_machine {
        obj.insert("o".to_owned(), Value::Bool(true));
    }
    if pref.mode == GitCommitIdentityMode::Custom
        && let (Some(name), Some(email)) = (&pref.custom_name, &pref.custom_email)
    {
        obj.insert("n".to_owned(), Value::String(name.clone()));
        obj.insert("e".to_owned(), Value::String(email.clone()));
    }
    Value::Object(obj)
}

fn build_git_identity_entry(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    user_id: &str,
) -> Result<PreferenceEntry, Error> {
    validate_id(user_id).map_err(|_| Error::Unauthorized)?;
    let room = workspace_flock_room(ws);
    let key = flock_key(&["gitId", user_id])?;
    let current = match hub.execute(ClientRequest::FlockReadMany {
        namespace: ws.0.clone(),
        room,
        selectors: vec![FlockReadSelector::Key { key }],
        budget: READ_BUDGET,
    }) {
        Ok(RpcResult::FlockReadMany { results, .. }) => results
            .first()
            .and_then(|rows| live_entry(rows))
            .map(|entry| wire_to_value(&entry.value))
            .transpose()?,
        Ok(_) => return Err(Error::Unconfirmed),
        Err(err) if err.kind == PortErrorKind::NotFound => None,
        Err(err) => return Err(port(err)),
    };
    let version = field_version(
        PreferenceKey::WorkspaceGitIdentity,
        current.as_ref().unwrap_or(&Value::Null),
    )?;
    let parsed = current
        .as_ref()
        .and_then(normalize_member_git_identity_preference);
    let (explicit, effective, source) = match parsed {
        Some(ref pref) => {
            let val = git_identity_value(pref);
            (Some(val.clone()), val, "explicit")
        }
        None => (
            None,
            git_identity_value(&MemberGitIdentityPreference::default()),
            "default",
        ),
    };
    Ok(PreferenceEntry {
        key: PreferenceKey::WorkspaceGitIdentity,
        explicit,
        effective,
        source,
        writable: true,
        read_only_reason: None,
        cas_supported: true,
        version: Some(version),
        can_clear: true,
        persistence: "workspaceFlock",
        sync: "workspaceFlock",
        effect: "nextTurn",
    })
}

fn apply_git_identity_cas(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    user_id: &str,
    change: &ValidatedChange,
    now_ms: u64,
) -> Result<&'static str, Error> {
    validate_id(user_id).map_err(|_| Error::Unauthorized)?;
    if change.key != PreferenceKey::WorkspaceGitIdentity {
        return Err(Error::InvalidRequest);
    }
    let room = workspace_flock_room(ws);
    let key = flock_key(&["gitId", user_id])?;
    let read_res = match hub.execute(ClientRequest::FlockReadMany {
        namespace: ws.0.clone(),
        room: room.clone(),
        selectors: vec![FlockReadSelector::Key { key: key.clone() }],
        budget: READ_BUDGET,
    }) {
        Err(err) if err.kind == PortErrorKind::NotFound => {
            let null_ver = field_version(change.key, &Value::Null)?;
            if change.expected_version.as_deref() != Some(null_ver.as_str()) {
                return Ok("conflict");
            }
            if matches!(change.op, NormalizedOp::Clear) {
                return Ok("unchanged");
            }
            hub.ensure_room(ws, &room, BTreeMap::new()).map_err(port)?;
            hub.execute(ClientRequest::FlockReadMany {
                namespace: ws.0.clone(),
                room: room.clone(),
                selectors: vec![FlockReadSelector::Key { key: key.clone() }],
                budget: READ_BUDGET,
            })
        }
        other => other,
    };
    let Ok(RpcResult::FlockReadMany {
        results, read_set, ..
    }) = read_res
    else {
        return match read_res {
            Err(err) => Err(port(err)),
            Ok(_) => Err(Error::Unconfirmed),
        };
    };
    let current = results
        .first()
        .and_then(|rows| live_entry(rows))
        .map(|entry| wire_to_value(&entry.value))
        .transpose()?;
    let actual_ver = field_version(change.key, current.as_ref().unwrap_or(&Value::Null))?;
    if change.expected_version.as_deref() != Some(actual_ver.as_str()) {
        return Ok("conflict");
    }

    let op = match &change.op {
        NormalizedOp::Clear => {
            if current.is_none() {
                return Ok("unchanged");
            }
            FlockOp::Delete { key }
        }
        NormalizedOp::Set(raw_next) => {
            let mut next =
                normalize_member_git_identity_preference(raw_next).ok_or(Error::InvalidRequest)?;
            if let Some(existing) = current
                .as_ref()
                .and_then(normalize_member_git_identity_preference)
                && same_semantic_git_identity(&existing, &next)
            {
                return Ok("unchanged");
            }
            next.updated_at = now_ms;
            FlockOp::Put {
                key,
                value: value_to_wire(&serialize_git_identity_row(current.as_ref(), &next))?,
            }
        }
    };
    match hub.execute(ClientRequest::FlockBatchConditional {
        namespace: ws.0.clone(),
        room,
        ops: vec![op],
        read_set,
        writer: None,
    }) {
        Ok(RpcResult::Ack { .. }) => Ok("applied"),
        Ok(_) => Err(Error::Unconfirmed),
        Err(err) if err.kind == PortErrorKind::Conflict => Ok("conflict"),
        Err(err) => Err(port(err)),
    }
}

fn validate_mcp_id_list(raw: &Value) -> Result<Value, Error> {
    let Some(items) = raw.as_array() else {
        return Err(Error::InvalidRequest);
    };
    if items.len() > MAX_MCP_DEFAULT_IDS {
        return Err(Error::InvalidRequest);
    }
    let mut seen = BTreeSet::new();
    let mut out = Vec::with_capacity(items.len());
    for entry in items {
        let Some(s) = entry.as_str() else {
            return Err(Error::InvalidRequest);
        };
        let trimmed = s.trim();
        validate_id(trimmed)?;
        if seen.insert(trimmed.to_owned()) {
            out.push(Value::String(trimmed.to_owned()));
        }
    }
    Ok(Value::Array(out))
}

fn workspace_flock_room(ws: &WorkspaceId) -> RoomKey {
    RoomKey::flock(format!("{}:wf:workspace", ws.0))
}

fn machine_flock_room(ws: &WorkspaceId, machine_id: &str) -> RoomKey {
    RoomKey::flock(format!("{}:mf:{machine_id}", ws.0))
}

fn local_project_mcp_key(machine_id: &str, project_id: &str) -> Result<String, Error> {
    serde_json::to_string(&["v1", "local", machine_id.trim(), project_id.trim()])
        .map_err(|_| Error::InvalidRequest)
}

fn flock_key(segments: &[&str]) -> Result<FlockKey, Error> {
    serde_json::from_value(Value::Array(segments.iter().map(|s| json!(*s)).collect()))
        .map_err(|_| Error::InvalidRequest)
}

fn value_to_wire(val: &Value) -> Result<WireValue, Error> {
    serde_json::from_value(val.clone()).map_err(|_| Error::InvalidRequest)
}

fn wire_to_value(wire: &WireValue) -> Result<Value, Error> {
    serde_json::to_value(wire).map_err(|_| Error::Unconfirmed)
}

fn live_entry(rows: &[FlockStateEntry]) -> Option<&FlockStateEntry> {
    rows.iter().find(|row| !row.deleted)
}

fn parse_stored_mcp_ids(val: Option<&Value>) -> Option<Vec<String>> {
    let ids = val?.as_object()?.get("ids")?.as_array()?;
    let mut out = Vec::with_capacity(ids.len());
    for entry in ids {
        let s = entry.as_str()?.trim();
        if s.is_empty() || s.len() > MAX_ID_BYTES || local_file::has_ctl_chars(s) {
            return None;
        }
        out.push(s.to_owned());
    }
    Some(out)
}

fn scan_workspace_mcp_servers(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
) -> Result<(BTreeSet<String>, Vec<String>), Error> {
    scan_workspace_mcp_servers_bounded(hub, ws, MAX_SCANNED_MCP, MAX_SCANNED_MCP_BYTES)
}

fn scan_workspace_mcp_servers_bounded(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    max_rows: usize,
    max_bytes: usize,
) -> Result<(BTreeSet<String>, Vec<String>), Error> {
    let rows = match hub.flock_scan_prefix_bounded(
        ws,
        &workspace_flock_room(ws),
        &["mcpServer"],
        max_rows,
        max_bytes,
    ) {
        Ok(rows) => rows,
        Err(err) if err.kind == PortErrorKind::NotFound => Vec::new(),
        Err(err) => return Err(port(err)),
    };
    let mut available = BTreeSet::new();
    let mut enabled_by_default = Vec::new();
    for (key, raw) in rows {
        let [_, key_id] = key.as_slice() else {
            continue;
        };
        let Some(obj) = raw.as_object() else {
            continue;
        };
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(key_id.as_str());
        if id.is_empty() || id.len() > MAX_ID_BYTES || local_file::has_ctl_chars(id) {
            continue;
        }
        available.insert(id.to_owned());
        if obj.get("enabledByDefault").and_then(Value::as_bool) == Some(true) {
            enabled_by_default.push(id.to_owned());
        }
    }
    enabled_by_default.sort_unstable();
    Ok((available, enabled_by_default))
}

fn get_flock_optional(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    room: &RoomKey,
    key_segs: &[&str],
) -> Result<Option<Value>, Error> {
    match hub.flock_get_optional(ws, room, key_segs) {
        Ok(val) => Ok(val),
        Err(err) if err.kind == PortErrorKind::NotFound => Ok(None),
        Err(err) => Err(port(err)),
    }
}

fn build_mcp_default_entry(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    machine_id: &str,
    project_id: Option<&str>,
) -> Result<PreferenceEntry, Error> {
    let (_, enabled_by_default) = scan_workspace_mcp_servers(hub, ws)?;
    let machine_raw = get_flock_optional(
        hub,
        ws,
        &machine_flock_room(ws, machine_id),
        &["mcpDefault"],
    )?;
    let machine_ids = parse_stored_mcp_ids(machine_raw.as_ref());
    match project_id {
        None => {
            let version = field_version(
                PreferenceKey::MachineDefaultMcpServerIds,
                machine_raw.as_ref().unwrap_or(&Value::Null),
            )?;
            let (explicit, effective, source) = match machine_ids {
                Some(ids) => (Some(json!(ids)), json!(ids), "explicit"),
                None => (None, json!(enabled_by_default), "default"),
            };
            Ok(PreferenceEntry {
                key: PreferenceKey::MachineDefaultMcpServerIds,
                explicit,
                effective,
                source,
                writable: true,
                read_only_reason: None,
                cas_supported: true,
                version: Some(version),
                can_clear: true,
                persistence: "machineFlock",
                sync: "workspaceFlock",
                effect: "nextTurn",
            })
        }
        Some(pid) => {
            let key_id = local_project_mcp_key(machine_id, pid)?;
            let project_raw = get_flock_optional(
                hub,
                ws,
                &workspace_flock_room(ws),
                &["projectMcpDefault", &key_id],
            )?;
            let project_ids = parse_stored_mcp_ids(project_raw.as_ref());
            let version = field_version(
                PreferenceKey::ProjectDefaultMcpServerIds,
                project_raw.as_ref().unwrap_or(&Value::Null),
            )?;
            let (explicit, effective, source) = match (project_ids, machine_ids) {
                (Some(ids), _) => (Some(json!(ids)), json!(ids), "explicit"),
                (None, Some(ids)) => (None, json!(ids), "machine"),
                (None, None) => (None, json!(enabled_by_default), "default"),
            };
            Ok(PreferenceEntry {
                key: PreferenceKey::ProjectDefaultMcpServerIds,
                explicit,
                effective,
                source,
                writable: true,
                read_only_reason: None,
                cas_supported: true,
                version: Some(version),
                can_clear: true,
                persistence: "workspaceFlock",
                sync: "workspaceFlock",
                effect: "nextTurn",
            })
        }
    }
}

struct McpDefaultWrite<'a> {
    hub: &'a LoroEngineHub,
    ws: &'a WorkspaceId,
    machine_id: &'a str,
    project_id: Option<&'a str>,
    change: &'a ValidatedChange,
}

fn apply_mcp_default_cas(write: McpDefaultWrite<'_>) -> Result<&'static str, Error> {
    let McpDefaultWrite {
        hub,
        ws,
        machine_id,
        project_id,
        change,
    } = write;
    if let NormalizedOp::Set(Value::Array(ref ids)) = change.op
        && !ids.is_empty()
    {
        let (available, _) = scan_workspace_mcp_servers(hub, ws)?;
        for entry in ids {
            let Some(id) = entry.as_str() else {
                return Err(Error::InvalidRequest);
            };
            if !available.contains(id) {
                return Err(Error::InvalidRequest);
            }
        }
    }

    let (room, key_segs): (RoomKey, Vec<String>) = match project_id {
        None => (
            machine_flock_room(ws, machine_id),
            vec!["mcpDefault".to_owned()],
        ),
        Some(pid) => (
            workspace_flock_room(ws),
            vec![
                "projectMcpDefault".to_owned(),
                local_project_mcp_key(machine_id, pid)?,
            ],
        ),
    };
    let key_refs: Vec<&str> = key_segs.iter().map(String::as_str).collect();
    let key = flock_key(&key_refs)?;
    let read_res = match hub.execute(ClientRequest::FlockReadMany {
        namespace: ws.0.clone(),
        room: room.clone(),
        selectors: vec![FlockReadSelector::Key { key: key.clone() }],
        budget: READ_BUDGET,
    }) {
        Err(err) if err.kind == PortErrorKind::NotFound => {
            if matches!(change.op, NormalizedOp::Clear) {
                let current_ver = field_version(change.key, &Value::Null)?;
                return if change.expected_version.as_deref() == Some(current_ver.as_str()) {
                    Ok("unchanged")
                } else {
                    Ok("conflict")
                };
            }
            hub.ensure_room(ws, &room, BTreeMap::new()).map_err(port)?;
            hub.execute(ClientRequest::FlockReadMany {
                namespace: ws.0.clone(),
                room: room.clone(),
                selectors: vec![FlockReadSelector::Key { key: key.clone() }],
                budget: READ_BUDGET,
            })
        }
        other => other,
    };
    let Ok(RpcResult::FlockReadMany {
        results, read_set, ..
    }) = read_res
    else {
        return match read_res {
            Err(err) => Err(port(err)),
            Ok(_) => Err(Error::Unconfirmed),
        };
    };
    let current = results
        .first()
        .and_then(|rows| live_entry(rows))
        .map(|entry| wire_to_value(&entry.value))
        .transpose()?;
    let actual_ver = field_version(change.key, current.as_ref().unwrap_or(&Value::Null))?;
    if change.expected_version.as_deref() != Some(actual_ver.as_str()) {
        return Ok("conflict");
    }

    let op = match &change.op {
        NormalizedOp::Clear => match current {
            None => return Ok("unchanged"),
            Some(Value::Object(mut existing)) => {
                if existing.remove("ids").is_none() {
                    return Ok("unchanged");
                }
                if existing.is_empty() {
                    FlockOp::Delete { key }
                } else {
                    // Preserve all unknown sibling fields stored alongside `ids`.
                    FlockOp::Put {
                        key,
                        value: value_to_wire(&Value::Object(existing))?,
                    }
                }
            }
            Some(_) => return Err(Error::InvalidRequest),
        },
        NormalizedOp::Set(next_ids) => {
            let mut obj = match current {
                None => Map::new(),
                Some(Value::Object(existing)) => existing,
                Some(_) => return Err(Error::InvalidRequest),
            };
            if obj.get("ids") == Some(next_ids) {
                return Ok("unchanged");
            }
            // Preserve all unknown fields stored alongside `ids`.
            obj.insert("ids".to_owned(), next_ids.clone());
            FlockOp::Put {
                key,
                value: value_to_wire(&Value::Object(obj))?,
            }
        }
    };
    match hub.execute(ClientRequest::FlockBatchConditional {
        namespace: ws.0.clone(),
        room,
        ops: vec![op],
        read_set,
        writer: None,
    }) {
        Ok(RpcResult::Ack { .. }) => Ok("applied"),
        Ok(_) => Err(Error::Unconfirmed),
        Err(err) if err.kind == PortErrorKind::Conflict => Ok("conflict"),
        Err(err) => Err(port(err)),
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
                PreferenceKey::WorkspaceGitIdentity => {
                    NormalizedOp::Set(validate_git_identity_input(&value)?)
                }
                PreferenceKey::MachineDefaultMcpServerIds
                | PreferenceKey::ProjectDefaultMcpServerIds => {
                    NormalizedOp::Set(validate_mcp_id_list(&value)?)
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
        PreferenceKey::ConversationSearchEnabled
        | PreferenceKey::WorkspaceGitIdentity
        | PreferenceKey::MachineDefaultMcpServerIds
        | PreferenceKey::ProjectDefaultMcpServerIds => Value::Null,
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
        PreferenceKey::ConversationSearchEnabled
        | PreferenceKey::WorkspaceGitIdentity
        | PreferenceKey::MachineDefaultMcpServerIds
        | PreferenceKey::ProjectDefaultMcpServerIds => return Err(Error::InvalidRequest),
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
            | PreferenceKey::WorkspaceGitIdentity
            | PreferenceKey::MachineDefaultMcpServerIds
            | PreferenceKey::ProjectDefaultMcpServerIds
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
                    PreferenceScope::Machine {} => {
                        if page_keys.is_empty() {
                            Vec::new()
                        } else {
                            self.verify().await?;
                            let hub = self
                                .server
                                .owned_engine_hub
                                .clone()
                                .ok_or(Error::Unsupported)?;
                            let ws = self.owner.ws.clone();
                            let machine = self.owner.machine.0.clone();
                            let cancel = self.cancel.clone();
                            let entry = tokio::task::spawn_blocking(move || {
                                if cancel.is_cancelled() {
                                    return Err(Error::Closed);
                                }
                                build_mcp_default_entry(&hub, &ws, &machine, None)
                            })
                            .await
                            .map_err(|_| Error::Unconfirmed)??;
                            self.verify().await?;
                            vec![entry]
                        }
                    }
                    PreferenceScope::Project { project_id } => {
                        if page_keys.is_empty() {
                            Vec::new()
                        } else {
                            self.verify().await?;
                            let runtime = self.verify_registered_project(project_id).await?;
                            let agent_subsystem = Arc::clone(&self.server.agent_subsystem);
                            let hub = self
                                .server
                                .owned_engine_hub
                                .clone()
                                .ok_or(Error::Unsupported)?;
                            let ws = self.owner.ws.clone();
                            let machine = self.owner.machine.0.clone();
                            let pid = project_id.clone();
                            let cancel = self.cancel.clone();
                            let entry = tokio::task::spawn_blocking(move || {
                                if cancel.is_cancelled() {
                                    return Err(Error::Closed);
                                }
                                if !agent_subsystem
                                    .active_runtime()
                                    .is_some_and(|active| Arc::ptr_eq(&active, &runtime))
                                {
                                    return Err(Error::Unauthorized);
                                }
                                verify_project_registered_in_hub(&hub, &ws, &machine, &pid)?;
                                build_mcp_default_entry(&hub, &ws, &machine, Some(&pid))
                            })
                            .await
                            .map_err(|_| Error::Unconfirmed)??;
                            self.verify().await?;
                            vec![entry]
                        }
                    }
                    PreferenceScope::Workspace {} => {
                        if page_keys.is_empty() {
                            Vec::new()
                        } else {
                            self.verify().await?;
                            validate_id(&self.owner.user.0).map_err(|_| Error::Unauthorized)?;
                            let hub = self
                                .server
                                .owned_engine_hub
                                .clone()
                                .ok_or(Error::Unsupported)?;
                            let ws = self.owner.ws.clone();
                            let user = self.owner.user.0.clone();
                            let cancel = self.cancel.clone();
                            let entry = tokio::task::spawn_blocking(move || {
                                if cancel.is_cancelled() {
                                    return Err(Error::Closed);
                                }
                                verify_local_namespace_loaded(&hub, &ws)?;
                                build_git_identity_entry(&hub, &ws, &user)
                            })
                            .await
                            .map_err(|_| Error::Unconfirmed)??;
                            self.verify().await?;
                            vec![entry]
                        }
                    }
                };
                wire(json!({
                    "op": "list",
                    "scope": scope,
                    "supported": true,
                    "items": items,
                    "nextCursor": next_cursor,
                    "gaps": [],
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
                    PreferenceScope::Machine {} | PreferenceScope::Project { .. } => {
                        self.verify().await?;
                        let (project_id, expected_runtime) = match &scope {
                            PreferenceScope::Project { project_id } => {
                                let runtime = self.verify_registered_project(project_id).await?;
                                (Some(project_id.clone()), Some(runtime))
                            }
                            _ => (None, None),
                        };
                        let Some(change) = validated.first().cloned() else {
                            return Err(Error::InvalidRequest);
                        };
                        let agent_subsystem = Arc::clone(&self.server.agent_subsystem);
                        let hub = self
                            .server
                            .owned_engine_hub
                            .clone()
                            .ok_or(Error::Unsupported)?;
                        let ws = self.owner.ws.clone();
                        let machine = self.owner.machine.0.clone();
                        let cancel = self.cancel.clone();
                        let (status, item) = tokio::task::spawn_blocking(move || {
                            if cancel.is_cancelled() {
                                return Err(Error::Closed);
                            }
                            if let Some(ref runtime) = expected_runtime
                                && !agent_subsystem
                                    .active_runtime()
                                    .is_some_and(|active| Arc::ptr_eq(&active, runtime))
                            {
                                return Err(Error::Unauthorized);
                            }
                            if let Some(pid) = project_id.as_deref() {
                                verify_project_registered_in_hub(&hub, &ws, &machine, pid)?;
                            } else {
                                verify_local_namespace_loaded(&hub, &ws)?;
                            }
                            let status = apply_mcp_default_cas(McpDefaultWrite {
                                hub: &hub,
                                ws: &ws,
                                machine_id: &machine,
                                project_id: project_id.as_deref(),
                                change: &change,
                            })?;
                            let item = build_mcp_default_entry(
                                &hub,
                                &ws,
                                &machine,
                                project_id.as_deref(),
                            )?;
                            Ok::<(&'static str, PreferenceEntry), Error>((status, item))
                        })
                        .await
                        .map_err(|_| Error::Unconfirmed)??;
                        self.verify().await?;
                        wire(json!({
                            "op": "change",
                            "scope": scope,
                            "status": status,
                            "items": [item],
                        }))
                    }
                    PreferenceScope::Workspace {} => {
                        self.verify().await?;
                        validate_id(&self.owner.user.0).map_err(|_| Error::Unauthorized)?;
                        let Some(change) = validated.first().cloned() else {
                            return Err(Error::InvalidRequest);
                        };
                        let hub = self
                            .server
                            .owned_engine_hub
                            .clone()
                            .ok_or(Error::Unsupported)?;
                        let ws = self.owner.ws.clone();
                        let user = self.owner.user.0.clone();
                        let cancel = self.cancel.clone();
                        let clock = Arc::clone(&self.server.ports.clock);
                        let (status, item) = tokio::task::spawn_blocking(move || {
                            if cancel.is_cancelled() {
                                return Err(Error::Closed);
                            }
                            verify_local_namespace_loaded(&hub, &ws)?;
                            let now_ms = clock.now_epoch_ms().as_u64();
                            let status = apply_git_identity_cas(&hub, &ws, &user, &change, now_ms)?;
                            let item = build_git_identity_entry(&hub, &ws, &user)?;
                            Ok::<(&'static str, PreferenceEntry), Error>((status, item))
                        })
                        .await
                        .map_err(|_| Error::Unconfirmed)??;
                        self.verify().await?;
                        wire(json!({
                            "op": "change",
                            "scope": scope,
                            "status": status,
                            "items": [item],
                        }))
                    }
                }
            }
        }
    }

    async fn verify_registered_project(
        &self,
        project_id: &str,
    ) -> Result<Arc<lody_runtime::DaemonRuntime>, Error> {
        let runtime = self
            .server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)?;
        let caller = self.caller();
        let listed = runtime
            .query_async(
                &caller,
                AppQuery::ListWorkspaceProjects {
                    workspace_id: self.owner.ws.clone(),
                },
            )
            .await
            .map_err(project_query_error)?;
        let AppResponse::ProjectsListed { projects } = listed else {
            return Err(Error::Unconfirmed);
        };
        let target = LocalProjectId(project_id.to_owned());
        if !projects.into_iter().any(|p| p.project_id == target) {
            return Err(Error::Unauthorized);
        }
        Ok(runtime)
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
