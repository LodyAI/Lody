//! Owner-checked, CAS-protected K2 user catalog (`mcp`, `role`, `shortcut`) for
//! Desktop Next. Reuses the existing workspace Flock (`{ws}:wf:workspace`) and
//! shortcut index (`{ws}:shortcut-index`) with zero shadow storage, preserves
//! unknown fields verbatim on updates, and never returns secrets, env values,
//! commands, args, URLs, headers, tokens, or script outputs to a Renderer.

use super::{Host, port};
use lody_app::{ApplicationService, VerifiedPrincipal};
use lody_app_protocol::next::{Error, WorkspaceId};
use lody_engine::LoroEngineHub;
use lody_ports::PortErrorKind;
use loro_repo_client::loro_repo_types::{
    ClientRequest, FlockKey, FlockOp, FlockReadBudget, FlockReadSelector, FlockStateEntry, RoomKey,
    RpcResult, WireValue,
};
use serde::{Deserialize, Deserializer};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

const DEFAULT_PAGE: usize = 20;
const MAX_PAGE: usize = 50;
const MAX_ID_BYTES: usize = 128;
const MAX_NAME_CHARS: usize = 60;
const MAX_DESC_CHARS: usize = 140;
const MAX_EMOJI_CHARS: usize = 8;
const MAX_PROMPT_BYTES: usize = 32_000;
const MAX_TARGETS: usize = 64;
const MAX_CONFIG_OPTIONS: usize = 32;
const MAX_SCANNED_ROWS: usize = 1024;
const MAX_SCANNED_BYTES: usize = 1024 * 1024;
const READ_BUDGET: FlockReadBudget = FlockReadBudget {
    max_rows: 16,
    max_bytes: 256 * 1024,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
enum CatalogKind {
    Mcp,
    Role,
    Shortcut,
}

impl CatalogKind {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Mcp => "mcp",
            Self::Role => "role",
            Self::Shortcut => "shortcut",
        }
    }

    fn capabilities(self) -> Value {
        match self {
            Self::Mcp => json!({ "canCreate": false, "canEdit": true, "canDelete": true }),
            Self::Role => json!({ "canCreate": true, "canEdit": true, "canDelete": true }),
            Self::Shortcut => json!({ "canCreate": false, "canEdit": true, "canDelete": true }),
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    List {
        kind: CatalogKind,
        after: Option<String>,
        limit: Option<u16>,
    },
    Detail {
        kind: CatalogKind,
        id: String,
    },
    Create {
        kind: CatalogKind,
        id: String,
        fields: Value,
        targets: Option<Vec<RoleTargetInput>>,
    },
    Update {
        kind: CatalogKind,
        id: String,
        #[serde(rename = "expectedVersion")]
        expected_version: String,
        fields: Value,
    },
    Delete {
        kind: CatalogKind,
        id: String,
        #[serde(rename = "expectedVersion")]
        expected_version: String,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct McpUpdateFields {
    name: Option<String>,
    #[serde(default, deserialize_with = "deserialize_nullable")]
    description: Option<Option<String>>,
    #[serde(rename = "enabledByDefault")]
    enabled_by_default: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RoleCreateFields {
    name: String,
    description: String,
    #[serde(rename = "promptPrefix")]
    prompt_prefix: String,
    visibility: String,
    emoji: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RoleUpdateFields {
    name: Option<String>,
    description: Option<String>,
    #[serde(rename = "promptPrefix")]
    prompt_prefix: Option<String>,
    visibility: Option<String>,
    #[serde(default, deserialize_with = "deserialize_nullable")]
    emoji: Option<Option<String>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RoleTargetInput {
    #[serde(rename = "machineId")]
    machine_id: String,
    #[serde(rename = "agentConfigId")]
    agent_config_id: String,
    alias: Option<String>,
    #[serde(rename = "runConfig")]
    run_config: Option<RoleRunConfigInput>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RoleRunConfigInput {
    #[serde(rename = "modelId")]
    model_id: Option<String>,
    #[serde(rename = "modeId")]
    mode_id: Option<String>,
    #[serde(rename = "configOptionValues")]
    config_option_values: Option<Map<String, Value>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ShortcutUpdateFields {
    name: Option<String>,
    #[serde(default, deserialize_with = "deserialize_nullable")]
    description: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_nullable")]
    emoji: Option<Option<String>>,
    scope: Option<String>,
}

fn deserialize_nullable<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer).map(Some)
}

fn workspace_flock_room(ws: &WorkspaceId) -> RoomKey {
    RoomKey::flock(format!("{}:wf:workspace", ws.0))
}

fn shortcut_index_room(ws: &WorkspaceId) -> RoomKey {
    RoomKey::flock(format!("{}:shortcut-index", ws.0))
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

struct CatalogCtx<'a> {
    hub: &'a LoroEngineHub,
    ws: &'a WorkspaceId,
    user_id: &'a str,
    machine_id: &'a str,
    now_ms: i64,
}

fn validate_id(raw: &str) -> Result<&str, Error> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_ID_BYTES || trimmed.chars().any(char::is_control) {
        return Err(Error::InvalidRequest);
    }
    Ok(trimmed)
}

fn is_role_id(raw: &str) -> bool {
    validate_id(raw).is_ok()
        && !raw
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '@')
}

fn validate_version(raw: &str) -> Result<&str, Error> {
    if raw.len() != 64 || !raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err(Error::InvalidRequest);
    }
    Ok(raw)
}

fn validate_page(
    after: Option<&str>,
    limit: Option<u16>,
) -> Result<(Option<String>, usize), Error> {
    let cursor = match after {
        Some(raw) => Some(validate_id(raw)?.to_string()),
        None => None,
    };
    let size = match limit {
        None => DEFAULT_PAGE,
        Some(n) if (1..=MAX_PAGE as u16).contains(&n) => usize::from(n),
        Some(_) => return Err(Error::InvalidRequest),
    };
    Ok((cursor, size))
}

fn non_empty_trimmed(val: Option<&Value>) -> Option<&str> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn canonical_mcp_name(name: &str) -> String {
    name.trim().to_ascii_lowercase()
}

fn role_slug(value: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in value.trim().trim_start_matches('@').chars() {
        if ch.is_control() {
            continue;
        }
        if ch.is_whitespace() {
            if !prev_dash && !out.is_empty() {
                out.push('-');
                prev_dash = true;
            }
        } else {
            out.push(ch);
            prev_dash = ch == '-';
        }
    }
    out.trim_matches('-').chars().take(40).collect()
}

fn sensitive_option_key(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    ["secret", "password", "token", "authorization"]
        .iter()
        .any(|word| lower.contains(word))
        || lower.match_indices("api").any(|(idx, _)| {
            lower.get(idx.saturating_add(3)..).is_some_and(|rest| {
                rest.starts_with("key") || rest.get(1..).is_some_and(|r| r.starts_with("key"))
            })
        })
}

fn hash_canonical_json(hasher: &mut Sha256, value: &Value) {
    match value {
        Value::Null => hasher.update(b"N"),
        Value::Bool(true) => hasher.update(b"T"),
        Value::Bool(false) => hasher.update(b"F"),
        Value::Number(num) => {
            let encoded = num.to_string();
            hasher.update(b"n");
            hasher.update((encoded.len() as u64).to_le_bytes());
            hasher.update(encoded.as_bytes());
        }
        Value::String(s) => {
            hasher.update(b"s");
            hasher.update((s.len() as u64).to_le_bytes());
            hasher.update(s.as_bytes());
        }
        Value::Array(items) => {
            hasher.update(b"a");
            hasher.update((items.len() as u64).to_le_bytes());
            for item in items {
                hash_canonical_json(hasher, item);
            }
        }
        Value::Object(map) => {
            let sorted: BTreeMap<&str, &Value> = map.iter().map(|(k, v)| (k.as_str(), v)).collect();
            hasher.update(b"o");
            hasher.update((sorted.len() as u64).to_le_bytes());
            for (k, v) in sorted {
                hasher.update((k.len() as u64).to_le_bytes());
                hasher.update(k.as_bytes());
                hash_canonical_json(hasher, v);
            }
        }
    }
}

fn canonical_version(value: &Value) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"lody-next-catalog-v1");
    hash_canonical_json(&mut hasher, value);
    hex::encode(hasher.finalize())
}

fn sanitize_name(raw: &str) -> Result<String, Error> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_NAME_CHARS
        || raw.chars().any(char::is_control)
    {
        return Err(Error::InvalidRequest);
    }
    Ok(trimmed.to_string())
}

fn sanitize_description(raw: &str) -> Result<String, Error> {
    if raw.chars().count() > MAX_DESC_CHARS || raw.contains('\0') {
        return Err(Error::InvalidRequest);
    }
    Ok(raw.trim().to_string())
}

fn sanitize_emoji(raw: &str) -> Result<String, Error> {
    let clean: String = raw
        .chars()
        .filter(|c| !c.is_control() && !c.is_whitespace())
        .collect();
    if clean.is_empty() || clean.chars().count() > MAX_EMOJI_CHARS {
        return Err(Error::InvalidRequest);
    }
    Ok(clean)
}

fn sanitize_prompt_prefix(raw: &str) -> Result<String, Error> {
    if raw.len() > MAX_PROMPT_BYTES || raw.contains('\0') {
        return Err(Error::InvalidRequest);
    }
    Ok(raw.trim().to_string())
}

fn redact_run_config(value: Option<&Value>) -> Map<String, Value> {
    let mut out = Map::new();
    let Some(obj) = value.and_then(Value::as_object) else {
        return out;
    };
    for key in ["modelId", "modeId"] {
        if let Some(v) = non_empty_trimmed(obj.get(key)) {
            out.insert(key.to_string(), json!(v));
        }
    }
    if let Some(opts) = obj.get("configOptionValues").and_then(Value::as_object) {
        let mut clean = Map::new();
        for (k, v) in opts {
            if clean.len() >= MAX_CONFIG_OPTIONS {
                break;
            }
            let key = k.trim();
            if key.is_empty() || sensitive_option_key(key) {
                continue;
            }
            if v.is_boolean() || v.as_str().is_some_and(|s| s.len() <= MAX_ID_BYTES) {
                clean.insert(key.to_string(), v.clone());
            }
        }
        if !clean.is_empty() {
            out.insert("configOptionValues".to_string(), Value::Object(clean));
        }
    }
    out
}

fn project_mcp(key_id: &str, raw: &Value, detail: bool) -> Option<Value> {
    let obj = raw.as_object()?;
    if obj.get("id").and_then(Value::as_str) != Some(key_id) {
        return None;
    }
    let transport = obj
        .get("transport")
        .and_then(Value::as_str)
        .filter(|t| matches!(*t, "stdio" | "http"))?;
    let name = non_empty_trimmed(obj.get("name"))?;
    let conn = obj.get("connection").and_then(Value::as_object);
    let has_env = conn
        .and_then(|c| c.get("env"))
        .and_then(Value::as_object)
        .is_some_and(|m| !m.is_empty())
        || conn
            .and_then(|c| c.get("envPassthrough"))
            .and_then(Value::as_array)
            .is_some_and(|a| !a.is_empty());
    let has_headers = conn
        .and_then(|c| c.get("headers"))
        .and_then(Value::as_object)
        .is_some_and(|m| !m.is_empty());
    let has_bearer_token = conn
        .and_then(|c| c.get("bearerToken"))
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty());
    let has_command = conn
        .and_then(|c| c.get("command"))
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());
    let has_url = conn
        .and_then(|c| c.get("url"))
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());

    let mut out = Map::new();
    out.insert("id".to_string(), json!(key_id));
    out.insert("version".to_string(), json!(canonical_version(raw)));
    out.insert("editable".to_string(), json!(true));
    out.insert("deletable".to_string(), json!(true));
    out.insert("name".to_string(), json!(name));
    out.insert("transport".to_string(), json!(transport));
    out.insert(
        "enabledByDefault".to_string(),
        json!(obj.get("enabledByDefault").and_then(Value::as_bool) == Some(true)),
    );
    if let Some(desc) = non_empty_trimmed(obj.get("description")) {
        out.insert("description".to_string(), json!(desc));
    }
    if detail {
        out.insert("hasCommand".to_string(), json!(has_command));
        out.insert("hasUrl".to_string(), json!(has_url));
        out.insert("hasEnv".to_string(), json!(has_env));
        out.insert("hasHeaders".to_string(), json!(has_headers));
        out.insert("hasBearerToken".to_string(), json!(has_bearer_token));
        for key in ["createdAt", "updatedAt"] {
            if let Some(ts) = obj.get(key).and_then(Value::as_i64) {
                out.insert(key.to_string(), json!(ts));
            }
        }
        if let Some(by) = non_empty_trimmed(obj.get("createdBy")) {
            out.insert("createdBy".to_string(), json!(by));
        }
    }
    Some(Value::Object(out))
}

fn raw_role_targets(raw: &Value) -> Vec<&Value> {
    if raw.get("v").and_then(Value::as_u64) == Some(2) {
        return raw
            .get("targets")
            .and_then(Value::as_array)
            .map(|a| a.iter().collect())
            .unwrap_or_default();
    }
    let mut out = vec![raw];
    if let Some(extra) = raw.get("additionalTargets").and_then(Value::as_array) {
        out.extend(extra);
    }
    out
}

fn project_role(key_id: &str, raw: &Value, user_id: &str, detail: bool) -> Option<Value> {
    let obj = raw.as_object()?;
    if obj.get("id").and_then(Value::as_str) != Some(key_id) {
        return None;
    }
    let owner = non_empty_trimmed(obj.get("ownerUserId"))?;
    let visibility = obj
        .get("visibility")
        .and_then(Value::as_str)
        .filter(|v| matches!(*v, "private" | "workspace"))?;
    if visibility != "workspace" && owner != user_id {
        return None;
    }
    let name = non_empty_trimmed(obj.get("name"))?;
    let owned = owner == user_id;
    let revision = obj.get("revision").and_then(Value::as_u64).unwrap_or(1);

    let mut out = Map::new();
    out.insert("id".to_string(), json!(key_id));
    out.insert("version".to_string(), json!(canonical_version(raw)));
    out.insert("editable".to_string(), json!(owned));
    out.insert("deletable".to_string(), json!(owned));
    out.insert("name".to_string(), json!(name));
    out.insert("visibility".to_string(), json!(visibility));
    out.insert("ownerUserId".to_string(), json!(owner));
    out.insert("revision".to_string(), json!(revision));
    if let Some(desc) = obj.get("description").and_then(Value::as_str)
        && !desc.trim().is_empty()
    {
        out.insert("description".to_string(), json!(desc.trim()));
    }
    if let Some(emoji) = non_empty_trimmed(obj.get("emoji")) {
        out.insert("emoji".to_string(), json!(emoji));
    }
    if detail {
        let prefix = obj
            .get("promptPrefix")
            .and_then(Value::as_str)
            .unwrap_or_default();
        out.insert("promptPrefix".to_string(), json!(prefix));
        for key in ["createdAt", "updatedAt"] {
            if let Some(ts) = obj.get(key).and_then(Value::as_i64) {
                out.insert(key.to_string(), json!(ts));
            }
        }
        let targets: Vec<Value> = raw_role_targets(raw)
            .into_iter()
            .filter_map(|t| {
                let machine_id = non_empty_trimmed(t.get("machineId"))?;
                let agent_config_id = non_empty_trimmed(t.get("agentConfigId"))?;
                let mut row = Map::new();
                row.insert("machineId".to_string(), json!(machine_id));
                row.insert("agentConfigId".to_string(), json!(agent_config_id));
                if let Some(alias) = non_empty_trimmed(t.get("alias")) {
                    row.insert("alias".to_string(), json!(alias));
                }
                let rc = redact_run_config(t.get("runConfig"));
                if !rc.is_empty() {
                    row.insert("runConfig".to_string(), Value::Object(rc));
                }
                Some(Value::Object(row))
            })
            .collect();
        out.insert("targets".to_string(), Value::Array(targets));
    }
    Some(Value::Object(out))
}

fn project_shortcut(
    ws: &WorkspaceId,
    key_id: &str,
    raw_wrapper: &Value,
    entry: &Value,
    editable_format: bool,
    user_id: &str,
    detail: bool,
) -> Option<Value> {
    let obj = entry.as_object()?;
    if obj.get("id").and_then(Value::as_str) != Some(key_id)
        || obj.get("workspaceId").and_then(Value::as_str) != Some(ws.0.as_str())
    {
        return None;
    }
    let name = non_empty_trimmed(obj.get("name"))?;
    let slug = non_empty_trimmed(obj.get("slug"))?;
    let revision = non_empty_trimmed(obj.get("revision"))?;
    let body_doc_id = non_empty_trimmed(obj.get("bodyDocId"))?;
    let scope = obj
        .get("scope")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "private" | "workspace"))
        .unwrap_or("workspace");
    let owner = non_empty_trimmed(obj.get("ownerUserId")).unwrap_or_default();
    if scope != "workspace" && owner != user_id {
        return None;
    }
    let owned = editable_format && !owner.is_empty() && owner == user_id;

    let mut out = Map::new();
    out.insert("id".to_string(), json!(key_id));
    out.insert("version".to_string(), json!(canonical_version(raw_wrapper)));
    out.insert("editable".to_string(), json!(owned));
    out.insert("deletable".to_string(), json!(owned));
    out.insert("bodyEditable".to_string(), json!(false));
    out.insert("name".to_string(), json!(name));
    out.insert("slug".to_string(), json!(slug));
    out.insert("scope".to_string(), json!(scope));
    out.insert("revision".to_string(), json!(revision));
    if let Some(desc) = non_empty_trimmed(obj.get("description")) {
        out.insert("description".to_string(), json!(desc));
    }
    if let Some(emoji) = non_empty_trimmed(obj.get("emoji")) {
        out.insert("emoji".to_string(), json!(emoji));
    }
    if detail {
        out.insert("bodyDocId".to_string(), json!(body_doc_id));
        if !owner.is_empty() {
            out.insert("ownerUserId".to_string(), json!(owner));
        }
        if let Some(deps) = obj.get("dependencySummary").and_then(Value::as_array) {
            let safe_deps: Vec<Value> = deps
                .iter()
                .filter_map(Value::as_str)
                .take(MAX_CONFIG_OPTIONS)
                .map(|s| json!(s))
                .collect();
            out.insert("dependencySummary".to_string(), Value::Array(safe_deps));
        }
        for key in ["createdAt", "updatedAt"] {
            if let Some(ts) = obj.get(key).and_then(Value::as_i64) {
                out.insert(key.to_string(), json!(ts));
            }
        }
    }
    Some(Value::Object(out))
}

fn collect_shortcuts(rows: Vec<(Vec<String>, Value)>) -> BTreeMap<String, (Value, Value, bool)> {
    let mut deleted = BTreeSet::new();
    let mut active: BTreeMap<String, (Value, Value, bool)> = BTreeMap::new();
    for (key, value) in rows {
        let [family, id] = key.as_slice() else {
            continue;
        };
        if id.trim().is_empty() {
            continue;
        }
        match family.as_str() {
            "deletedPromptShortcut" | "deleted" if !value.is_null() => {
                deleted.insert(id.clone());
            }
            "promptShortcut" if value.get("kind").and_then(Value::as_str) == Some("deleted") => {
                deleted.insert(id.clone());
            }
            "promptShortcut" if value.get("kind").and_then(Value::as_str) == Some("active") => {
                if let Some(entry) = value.get("entry").cloned() {
                    active.insert(id.clone(), (value, entry, true));
                }
            }
            "entry" => {
                active
                    .entry(id.clone())
                    .or_insert_with(|| (value.clone(), value, false));
            }
            _ => {}
        }
    }
    active.retain(|id, _| !deleted.contains(id));
    active
}

fn scan_prefix_allow_missing(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    room: &RoomKey,
    prefix: &[&str],
) -> Result<Vec<(Vec<String>, Value)>, Error> {
    scan_prefix_bounded(hub, ws, room, prefix, MAX_SCANNED_ROWS, MAX_SCANNED_BYTES)
}

fn scan_prefix_bounded(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    room: &RoomKey,
    prefix: &[&str],
    max_rows: usize,
    max_bytes: usize,
) -> Result<Vec<(Vec<String>, Value)>, Error> {
    match hub.flock_scan_prefix_bounded(ws, room, prefix, max_rows, max_bytes) {
        Ok(rows) => Ok(rows),
        Err(err) if err.kind == PortErrorKind::NotFound => Ok(Vec::new()),
        Err(err) => Err(port(err)),
    }
}

fn paginate_map(
    entries: BTreeMap<String, Value>,
    after: Option<&str>,
    limit: usize,
) -> (Vec<Value>, Option<String>, usize) {
    let total = entries.len();
    let mut rows: Vec<(String, Value)> = entries
        .into_iter()
        .filter(|(id, _)| after.is_none_or(|cursor| id.as_str() > cursor))
        .take(limit + 1)
        .collect();
    let more = rows.len() > limit;
    rows.truncate(limit);
    let next = more
        .then(|| rows.last().map(|(id, _)| id.clone()))
        .flatten();
    let items = rows.into_iter().map(|(_, item)| item).collect();
    (items, next, total)
}

fn ensure_shortcut_not_tombstoned(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    room: &RoomKey,
    id: &str,
) -> Result<(), Error> {
    for tombstone in ["deletedPromptShortcut", "deleted"] {
        if hub
            .flock_get_optional(ws, room, &[tombstone, id])
            .map_err(port)?
            .is_some_and(|v| !v.is_null())
        {
            return Err(Error::Stale);
        }
    }
    Ok(())
}

fn apply_flock_cas<F>(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    room: &RoomKey,
    key_segs: &[&str],
    allow_missing_room: bool,
    plan: F,
) -> Result<(), Error>
where
    F: FnOnce(Option<Value>) -> Result<FlockOp, Error>,
{
    let key = flock_key(key_segs)?;
    let read_res = match hub.execute(ClientRequest::FlockReadMany {
        namespace: ws.0.clone(),
        room: room.clone(),
        selectors: vec![FlockReadSelector::Key { key }],
        budget: READ_BUDGET,
    }) {
        Err(err) if allow_missing_room && err.kind == PortErrorKind::NotFound => {
            hub.ensure_room(ws, room, BTreeMap::new()).map_err(port)?;
            let retry_key = flock_key(key_segs)?;
            hub.execute(ClientRequest::FlockReadMany {
                namespace: ws.0.clone(),
                room: room.clone(),
                selectors: vec![FlockReadSelector::Key { key: retry_key }],
                budget: READ_BUDGET,
            })
        }
        other => other,
    };
    match read_res {
        Ok(RpcResult::FlockReadMany {
            results, read_set, ..
        }) => {
            let current = results
                .first()
                .and_then(|rows| live_entry(rows))
                .map(|entry| wire_to_value(&entry.value))
                .transpose()?;
            let op = plan(current)?;
            match hub.execute(ClientRequest::FlockBatchConditional {
                namespace: ws.0.clone(),
                room: room.clone(),
                ops: vec![op],
                read_set,
                writer: None,
            }) {
                Ok(RpcResult::Ack { .. }) => Ok(()),
                Ok(_) => Err(Error::Unconfirmed),
                Err(err) if err.kind == PortErrorKind::Conflict => Err(Error::Stale),
                Err(err) => Err(port(err)),
            }
        }
        Ok(_) => Err(Error::Unconfirmed),
        Err(err) if err.kind == PortErrorKind::NotFound => Err(Error::Stale),
        Err(err) => Err(port(err)),
    }
}

fn collect_role_slugs(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    exclude_id: &str,
) -> Result<BTreeSet<String>, Error> {
    let rows = scan_prefix_allow_missing(hub, ws, &workspace_flock_room(ws), &["agentRole"])?;
    let mut slugs = BTreeSet::new();
    for (key, value) in rows {
        let [_, id] = key.as_slice() else {
            continue;
        };
        if id == exclude_id {
            continue;
        }
        if let Some(name) = non_empty_trimmed(value.get("name")) {
            slugs.insert(role_slug(name));
        }
        for target in raw_role_targets(&value) {
            if let Some(alias) = non_empty_trimmed(target.get("alias")) {
                slugs.insert(role_slug(alias));
            }
        }
    }
    Ok(slugs)
}

fn list_catalog(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    user_id: &str,
    kind: CatalogKind,
    after: Option<&str>,
    limit: usize,
) -> Result<Value, Error> {
    let mut entries = BTreeMap::new();
    match kind {
        CatalogKind::Mcp => {
            let rows =
                scan_prefix_allow_missing(hub, ws, &workspace_flock_room(ws), &["mcpServer"])?;
            for (key, raw) in rows {
                if let [_, id] = key.as_slice()
                    && let Some(item) = project_mcp(id, &raw, false)
                {
                    entries.insert(id.clone(), item);
                }
            }
        }
        CatalogKind::Role => {
            let rows =
                scan_prefix_allow_missing(hub, ws, &workspace_flock_room(ws), &["agentRole"])?;
            for (key, raw) in rows {
                if let [_, id] = key.as_slice()
                    && let Some(item) = project_role(id, &raw, user_id, false)
                {
                    entries.insert(id.clone(), item);
                }
            }
        }
        CatalogKind::Shortcut => {
            let room = shortcut_index_room(ws);
            let mut rows = Vec::new();
            for prefix in [
                "promptShortcut",
                "deletedPromptShortcut",
                "deleted",
                "entry",
            ] {
                let remaining = MAX_SCANNED_ROWS.saturating_sub(rows.len());
                if remaining == 0 {
                    return Err(Error::Busy);
                }
                rows.extend(scan_prefix_bounded(
                    hub,
                    ws,
                    &room,
                    &[prefix],
                    remaining,
                    MAX_SCANNED_BYTES,
                )?);
            }
            for (id, (wrapper, entry, editable_format)) in collect_shortcuts(rows) {
                if let Some(item) =
                    project_shortcut(ws, &id, &wrapper, &entry, editable_format, user_id, false)
                {
                    entries.insert(id, item);
                }
            }
        }
    }
    let (items, next, total) = paginate_map(entries, after, limit);
    Ok(json!({
        "kind": kind.as_str(),
        "items": items,
        "next": next,
        "total": total,
        "capabilities": kind.capabilities(),
    }))
}

fn detail_catalog(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    user_id: &str,
    kind: CatalogKind,
    id: &str,
) -> Result<Value, Error> {
    let item = match kind {
        CatalogKind::Mcp => {
            let raw = hub
                .flock_get_optional(ws, &workspace_flock_room(ws), &["mcpServer", id])
                .map_err(port)?
                .ok_or(Error::Stale)?;
            project_mcp(id, &raw, true).ok_or(Error::InvalidRequest)?
        }
        CatalogKind::Role => {
            let raw = hub
                .flock_get_optional(ws, &workspace_flock_room(ws), &["agentRole", id])
                .map_err(port)?
                .ok_or(Error::Stale)?;
            let owner = non_empty_trimmed(raw.get("ownerUserId")).ok_or(Error::InvalidRequest)?;
            let visibility = raw.get("visibility").and_then(Value::as_str);
            if visibility != Some("workspace") && owner != user_id {
                return Err(Error::Unauthorized);
            }
            project_role(id, &raw, user_id, true).ok_or(Error::InvalidRequest)?
        }
        CatalogKind::Shortcut => {
            let room = shortcut_index_room(ws);
            ensure_shortcut_not_tombstoned(hub, ws, &room, id)?;
            let (wrapper, entry, editable_format) = if let Some(active) = hub
                .flock_get_optional(ws, &room, &["promptShortcut", id])
                .map_err(port)?
            {
                match active.get("kind").and_then(Value::as_str) {
                    Some("deleted") => return Err(Error::Stale),
                    Some("active") => {
                        let entry = active.get("entry").cloned().ok_or(Error::InvalidRequest)?;
                        (active, entry, true)
                    }
                    _ => return Err(Error::InvalidRequest),
                }
            } else if let Some(legacy) = hub
                .flock_get_optional(ws, &room, &["entry", id])
                .map_err(port)?
            {
                (legacy.clone(), legacy, false)
            } else {
                return Err(Error::Stale);
            };
            let scope = entry
                .get("scope")
                .and_then(Value::as_str)
                .unwrap_or("workspace");
            let owner = non_empty_trimmed(entry.get("ownerUserId")).unwrap_or_default();
            if scope != "workspace" && owner != user_id {
                return Err(Error::Unauthorized);
            }
            project_shortcut(ws, id, &wrapper, &entry, editable_format, user_id, true)
                .ok_or(Error::InvalidRequest)?
        }
    };
    Ok(json!({ "kind": kind.as_str(), "item": item }))
}

fn create_role(
    ctx: &CatalogCtx<'_>,
    id: &str,
    raw_fields: Value,
    raw_targets: Vec<RoleTargetInput>,
    allowed_agent_ids: &BTreeSet<String>,
) -> Result<Value, Error> {
    let hub = ctx.hub;
    let ws = ctx.ws;
    let user_id = ctx.user_id;
    let machine_id = ctx.machine_id;
    let now_ms = ctx.now_ms;
    if !is_role_id(id) || raw_targets.is_empty() || raw_targets.len() > MAX_TARGETS {
        return Err(Error::InvalidRequest);
    }
    let fields: RoleCreateFields =
        serde_json::from_value(raw_fields).map_err(|_| Error::InvalidRequest)?;
    let name = sanitize_name(&fields.name)?;
    let slug = role_slug(&name);
    if slug.is_empty() {
        return Err(Error::InvalidRequest);
    }
    let description = sanitize_description(&fields.description)?;
    let prompt_prefix = sanitize_prompt_prefix(&fields.prompt_prefix)?;
    if !matches!(fields.visibility.as_str(), "private" | "workspace") {
        return Err(Error::InvalidRequest);
    }
    let emoji = fields.emoji.as_deref().map(sanitize_emoji).transpose()?;

    let other_slugs = collect_role_slugs(hub, ws, id)?;
    if other_slugs.contains(&slug) {
        return Err(Error::Stale);
    }
    let multi = raw_targets.len() > 1;
    let mut seen_machines = BTreeSet::new();
    let mut own_slugs = BTreeSet::from([slug]);
    let mut built_targets = Vec::with_capacity(raw_targets.len());
    for target in raw_targets {
        if !is_role_id(&target.machine_id) || !is_role_id(&target.agent_config_id) {
            return Err(Error::InvalidRequest);
        }
        if target.machine_id != machine_id {
            return Err(Error::Unauthorized);
        }
        if !seen_machines.insert(target.machine_id.clone()) {
            return Err(Error::InvalidRequest);
        }
        if !allowed_agent_ids.contains(&target.agent_config_id) {
            return Err(Error::InvalidRequest);
        }
        let mut entry = Map::new();
        entry.insert("machineId".to_string(), json!(target.machine_id));
        entry.insert("agentConfigId".to_string(), json!(target.agent_config_id));
        let mut run_config = Map::new();
        if let Some(rc) = target.run_config {
            if let Some(model) = rc
                .model_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                run_config.insert("modelId".to_string(), json!(validate_id(model)?));
            }
            if let Some(mode) = rc
                .mode_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                run_config.insert("modeId".to_string(), json!(validate_id(mode)?));
            }
            if let Some(opts) = rc.config_option_values {
                if opts.len() > MAX_CONFIG_OPTIONS {
                    return Err(Error::InvalidRequest);
                }
                let mut clean = Map::new();
                for (k, v) in opts {
                    let key = validate_id(&k)?;
                    if sensitive_option_key(key) {
                        return Err(Error::InvalidRequest);
                    }
                    match v {
                        Value::Bool(b) => {
                            clean.insert(key.to_string(), Value::Bool(b));
                        }
                        Value::String(s) => {
                            clean.insert(
                                key.to_string(),
                                Value::String(validate_id(&s)?.to_string()),
                            );
                        }
                        _ => return Err(Error::InvalidRequest),
                    }
                }
                if !clean.is_empty() {
                    run_config.insert("configOptionValues".to_string(), Value::Object(clean));
                }
            }
        }
        entry.insert("runConfig".to_string(), Value::Object(run_config));
        if multi && let Some(alias_raw) = target.alias.as_deref() {
            let alias = sanitize_name(alias_raw)?;
            let alias_slug = role_slug(&alias);
            if alias_slug.is_empty()
                || other_slugs.contains(&alias_slug)
                || !own_slugs.insert(alias_slug)
            {
                return Err(Error::Stale);
            }
            entry.insert("alias".to_string(), json!(alias));
        }
        built_targets.push(Value::Object(entry));
    }

    let mut row = Map::new();
    row.insert("id".to_string(), json!(id));
    row.insert("ownerUserId".to_string(), json!(user_id));
    row.insert("name".to_string(), json!(name));
    row.insert("description".to_string(), json!(description));
    row.insert("promptPrefix".to_string(), json!(prompt_prefix));
    row.insert("visibility".to_string(), json!(fields.visibility));
    if let Some(emoji) = emoji {
        row.insert("emoji".to_string(), json!(emoji));
    }
    row.insert("revision".to_string(), json!(1_u64));
    row.insert("createdAt".to_string(), json!(now_ms));
    row.insert("updatedAt".to_string(), json!(now_ms));
    if let [single] = built_targets.as_slice() {
        row.insert("v".to_string(), json!(1));
        if let Some(obj) = single.as_object() {
            for (k, v) in obj {
                row.insert(k.clone(), v.clone());
            }
        }
    } else {
        row.insert("v".to_string(), json!(2));
        row.insert("targets".to_string(), Value::Array(built_targets));
    }
    let stored = Value::Object(row);
    let room = workspace_flock_room(ws);
    let key = flock_key(&["agentRole", id])?;
    apply_flock_cas(hub, ws, &room, &["agentRole", id], true, |current| {
        if current.is_some() {
            return Err(Error::Stale);
        }
        Ok(FlockOp::Put {
            key,
            value: value_to_wire(&stored)?,
        })
    })?;
    let item = project_role(id, &stored, user_id, true).ok_or(Error::Unconfirmed)?;
    Ok(json!({ "kind": "role", "item": item }))
}

fn update_catalog(
    ctx: &CatalogCtx<'_>,
    kind: CatalogKind,
    id: &str,
    expected_version: &str,
    raw_fields: Value,
) -> Result<Value, Error> {
    let hub = ctx.hub;
    let ws = ctx.ws;
    let user_id = ctx.user_id;
    let now_ms = ctx.now_ms;
    let item = match kind {
        CatalogKind::Mcp => {
            let fields: McpUpdateFields =
                serde_json::from_value(raw_fields).map_err(|_| Error::InvalidRequest)?;
            if fields.name.is_none()
                && fields.description.is_none()
                && fields.enabled_by_default.is_none()
            {
                return Err(Error::InvalidRequest);
            }
            let next_name = fields.name.as_deref().map(sanitize_name).transpose()?;
            let next_desc = match fields.description {
                None => None,
                Some(None) => Some(None),
                Some(Some(raw)) => Some(Some(sanitize_description(&raw)?)),
            };
            if let Some(ref candidate) = next_name {
                let target_canon = canonical_mcp_name(candidate);
                let rows =
                    scan_prefix_allow_missing(hub, ws, &workspace_flock_room(ws), &["mcpServer"])?;
                for (key, val) in rows {
                    if let [_, other_id] = key.as_slice()
                        && other_id != id
                        && let Some(other_name) = val.get("name").and_then(Value::as_str)
                        && canonical_mcp_name(other_name) == target_canon
                    {
                        return Err(Error::Stale);
                    }
                }
            }
            let room = workspace_flock_room(ws);
            let key = flock_key(&["mcpServer", id])?;
            let mut updated_raw = Value::Null;
            apply_flock_cas(hub, ws, &room, &["mcpServer", id], false, |current| {
                let raw = current.ok_or(Error::Stale)?;
                if canonical_version(&raw) != expected_version {
                    return Err(Error::Stale);
                }
                let mut obj = raw.as_object().cloned().ok_or(Error::InvalidRequest)?;
                if obj.get("id").and_then(Value::as_str) != Some(id) {
                    return Err(Error::InvalidRequest);
                }
                if let Some(name) = next_name {
                    obj.insert("name".to_string(), json!(name));
                }
                match next_desc {
                    Some(None) => {
                        obj.remove("description");
                    }
                    Some(Some(desc)) if desc.is_empty() => {
                        obj.remove("description");
                    }
                    Some(Some(desc)) => {
                        obj.insert("description".to_string(), json!(desc));
                    }
                    None => {}
                }
                if let Some(enabled) = fields.enabled_by_default {
                    obj.insert("enabledByDefault".to_string(), json!(enabled));
                }
                obj.insert("updatedAt".to_string(), json!(now_ms));
                let next = Value::Object(obj);
                let wire = value_to_wire(&next)?;
                updated_raw = next;
                Ok(FlockOp::Put { key, value: wire })
            })?;
            project_mcp(id, &updated_raw, true).ok_or(Error::Unconfirmed)?
        }
        CatalogKind::Role => {
            let fields: RoleUpdateFields =
                serde_json::from_value(raw_fields).map_err(|_| Error::InvalidRequest)?;
            if fields.name.is_none()
                && fields.description.is_none()
                && fields.prompt_prefix.is_none()
                && fields.visibility.is_none()
                && fields.emoji.is_none()
            {
                return Err(Error::InvalidRequest);
            }
            let next_name = fields.name.as_deref().map(sanitize_name).transpose()?;
            let next_desc = fields
                .description
                .as_deref()
                .map(sanitize_description)
                .transpose()?;
            let next_prompt = fields
                .prompt_prefix
                .as_deref()
                .map(sanitize_prompt_prefix)
                .transpose()?;
            if let Some(ref vis) = fields.visibility
                && !matches!(vis.as_str(), "private" | "workspace")
            {
                return Err(Error::InvalidRequest);
            }
            let next_emoji = match fields.emoji {
                None => None,
                Some(None) => Some(None),
                Some(Some(raw)) => Some(Some(sanitize_emoji(&raw)?)),
            };
            let other_slugs = if next_name.is_some() {
                Some(collect_role_slugs(hub, ws, id)?)
            } else {
                None
            };
            let room = workspace_flock_room(ws);
            let key = flock_key(&["agentRole", id])?;
            let mut updated_raw = Value::Null;
            apply_flock_cas(hub, ws, &room, &["agentRole", id], false, |current| {
                let raw = current.ok_or(Error::Stale)?;
                if non_empty_trimmed(raw.get("ownerUserId")) != Some(user_id) {
                    return Err(Error::Unauthorized);
                }
                if canonical_version(&raw) != expected_version {
                    return Err(Error::Stale);
                }
                if let (Some(name), Some(slugs)) = (&next_name, &other_slugs) {
                    let slug = role_slug(name);
                    if slug.is_empty() {
                        return Err(Error::InvalidRequest);
                    }
                    let own_alias_collision = raw_role_targets(&raw).into_iter().any(|t| {
                        non_empty_trimmed(t.get("alias")).is_some_and(|a| role_slug(a) == slug)
                    });
                    if slugs.contains(&slug) || own_alias_collision {
                        return Err(Error::Stale);
                    }
                }
                let mut obj = raw.as_object().cloned().ok_or(Error::InvalidRequest)?;
                if obj.get("id").and_then(Value::as_str) != Some(id) {
                    return Err(Error::InvalidRequest);
                }
                if let Some(name) = next_name {
                    obj.insert("name".to_string(), json!(name));
                }
                if let Some(desc) = next_desc {
                    obj.insert("description".to_string(), json!(desc));
                }
                if let Some(prompt) = next_prompt {
                    obj.insert("promptPrefix".to_string(), json!(prompt));
                }
                if let Some(vis) = fields.visibility {
                    obj.insert("visibility".to_string(), json!(vis));
                }
                match next_emoji {
                    Some(None) => {
                        obj.remove("emoji");
                    }
                    Some(Some(emoji)) => {
                        obj.insert("emoji".to_string(), json!(emoji));
                    }
                    None => {}
                }
                let prev_rev = obj.get("revision").and_then(Value::as_u64).unwrap_or(0);
                obj.insert("revision".to_string(), json!(prev_rev.saturating_add(1)));
                obj.insert("updatedAt".to_string(), json!(now_ms));
                let next = Value::Object(obj);
                let wire = value_to_wire(&next)?;
                updated_raw = next;
                Ok(FlockOp::Put { key, value: wire })
            })?;
            project_role(id, &updated_raw, user_id, true).ok_or(Error::Unconfirmed)?
        }
        CatalogKind::Shortcut => {
            let fields: ShortcutUpdateFields =
                serde_json::from_value(raw_fields).map_err(|_| Error::InvalidRequest)?;
            if fields.name.is_none()
                && fields.description.is_none()
                && fields.emoji.is_none()
                && fields.scope.is_none()
            {
                return Err(Error::InvalidRequest);
            }
            let next_name = fields.name.as_deref().map(sanitize_name).transpose()?;
            let next_desc = match fields.description {
                None => None,
                Some(None) => Some(None),
                Some(Some(raw)) => Some(Some(sanitize_description(&raw)?)),
            };
            let next_emoji = match fields.emoji {
                None => None,
                Some(None) => Some(None),
                Some(Some(raw)) => Some(Some(sanitize_emoji(&raw)?)),
            };
            if let Some(ref scope) = fields.scope
                && !matches!(scope.as_str(), "private" | "workspace")
            {
                return Err(Error::InvalidRequest);
            }
            let room = shortcut_index_room(ws);
            ensure_shortcut_not_tombstoned(hub, ws, &room, id)?;
            let key = flock_key(&["promptShortcut", id])?;
            let mut updated_wrapper = Value::Null;
            let mut updated_entry = Value::Null;
            apply_flock_cas(hub, ws, &room, &["promptShortcut", id], false, |current| {
                let raw = current.ok_or(Error::Stale)?;
                if raw.get("kind").and_then(Value::as_str) != Some("active") {
                    return Err(Error::Stale);
                }
                let mut wrapper = raw.as_object().cloned().ok_or(Error::InvalidRequest)?;
                let mut entry = wrapper
                    .get("entry")
                    .and_then(Value::as_object)
                    .cloned()
                    .ok_or(Error::InvalidRequest)?;
                if entry.get("id").and_then(Value::as_str) != Some(id)
                    || entry.get("workspaceId").and_then(Value::as_str) != Some(ws.0.as_str())
                {
                    return Err(Error::InvalidRequest);
                }
                if non_empty_trimmed(entry.get("ownerUserId")) != Some(user_id) {
                    return Err(Error::Unauthorized);
                }
                if canonical_version(&raw) != expected_version {
                    return Err(Error::Stale);
                }
                if let Some(name) = next_name {
                    entry.insert("name".to_string(), json!(name));
                }
                match next_desc {
                    Some(None) => {
                        entry.remove("description");
                    }
                    Some(Some(desc)) if desc.is_empty() => {
                        entry.remove("description");
                    }
                    Some(Some(desc)) => {
                        entry.insert("description".to_string(), json!(desc));
                    }
                    None => {}
                }
                match next_emoji {
                    Some(None) => {
                        entry.remove("emoji");
                    }
                    Some(Some(emoji)) => {
                        entry.insert("emoji".to_string(), json!(emoji));
                    }
                    None => {}
                }
                if let Some(scope) = fields.scope {
                    entry.insert("scope".to_string(), json!(scope));
                }
                entry.insert("updatedAt".to_string(), json!(now_ms));
                let entry_val = Value::Object(entry);
                wrapper.insert("entry".to_string(), entry_val.clone());
                let next = Value::Object(wrapper);
                let wire = value_to_wire(&next)?;
                updated_wrapper = next;
                updated_entry = entry_val;
                Ok(FlockOp::Put { key, value: wire })
            })?;
            project_shortcut(
                ws,
                id,
                &updated_wrapper,
                &updated_entry,
                true,
                user_id,
                true,
            )
            .ok_or(Error::Unconfirmed)?
        }
    };
    Ok(json!({ "kind": kind.as_str(), "item": item }))
}

fn delete_catalog(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    user_id: &str,
    kind: CatalogKind,
    id: &str,
    expected_version: &str,
) -> Result<Value, Error> {
    match kind {
        CatalogKind::Mcp => {
            let room = workspace_flock_room(ws);
            let key = flock_key(&["mcpServer", id])?;
            apply_flock_cas(hub, ws, &room, &["mcpServer", id], false, |current| {
                let raw = current.ok_or(Error::Stale)?;
                if raw.get("id").and_then(Value::as_str) != Some(id) {
                    return Err(Error::InvalidRequest);
                }
                if canonical_version(&raw) != expected_version {
                    return Err(Error::Stale);
                }
                Ok(FlockOp::Delete { key })
            })?;
        }
        CatalogKind::Role => {
            let room = workspace_flock_room(ws);
            let key = flock_key(&["agentRole", id])?;
            apply_flock_cas(hub, ws, &room, &["agentRole", id], false, |current| {
                let raw = current.ok_or(Error::Stale)?;
                if raw.get("id").and_then(Value::as_str) != Some(id) {
                    return Err(Error::InvalidRequest);
                }
                if non_empty_trimmed(raw.get("ownerUserId")) != Some(user_id) {
                    return Err(Error::Unauthorized);
                }
                if canonical_version(&raw) != expected_version {
                    return Err(Error::Stale);
                }
                Ok(FlockOp::Delete { key })
            })?;
        }
        CatalogKind::Shortcut => {
            let room = shortcut_index_room(ws);
            ensure_shortcut_not_tombstoned(hub, ws, &room, id)?;
            let key = flock_key(&["promptShortcut", id])?;
            apply_flock_cas(hub, ws, &room, &["promptShortcut", id], false, |current| {
                let raw = current.ok_or(Error::Stale)?;
                if raw.get("kind").and_then(Value::as_str) != Some("active") {
                    return Err(Error::Stale);
                }
                let entry = raw.get("entry").ok_or(Error::InvalidRequest)?;
                if entry.get("id").and_then(Value::as_str) != Some(id)
                    || entry.get("workspaceId").and_then(Value::as_str) != Some(ws.0.as_str())
                {
                    return Err(Error::InvalidRequest);
                }
                if non_empty_trimmed(entry.get("ownerUserId")) != Some(user_id) {
                    return Err(Error::Unauthorized);
                }
                if canonical_version(&raw) != expected_version {
                    return Err(Error::Stale);
                }
                Ok(FlockOp::Put {
                    key,
                    value: value_to_wire(&json!({ "kind": "deleted" }))?,
                })
            })?;
        }
    }
    Ok(json!({ "kind": kind.as_str(), "id": id, "deleted": true }))
}

fn allowed_local_agent_ids(
    runtime: &lody_runtime::DaemonRuntime,
    caller: &VerifiedPrincipal,
    ws: &WorkspaceId,
    machine_id: &str,
) -> Result<BTreeSet<String>, Error> {
    let outcome = runtime
        .control_machine_agent_config(caller, ws, json!({ "action": "list" }))
        .map_err(port)?;
    if outcome.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(Error::Busy);
    }
    let mut ids = BTreeSet::new();
    for cfg in outcome
        .get("configs")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if non_empty_trimmed(cfg.get("machineId")) == Some(machine_id)
            && cfg.get("enabled").and_then(Value::as_bool) != Some(false)
            && cfg.get("needsReview").and_then(Value::as_bool) != Some(true)
            && let Some(id) = non_empty_trimmed(cfg.get("id"))
        {
            ids.insert(id.to_string());
        }
    }
    Ok(ids)
}

impl Host {
    /// Handles owner-scoped K2 user catalog (`mcp`, `role`, `shortcut`) operations
    /// directly against the workspace Flock rooms with canonical SHA-256 CAS.
    pub(super) async fn catalog(&self, data: Value) -> Result<Value, Error> {
        self.verify().await?;
        let req: Request = serde_json::from_value(data).map_err(|_| Error::InvalidRequest)?;
        let hub = self
            .server
            .owned_engine_hub
            .clone()
            .ok_or(Error::Unsupported)?;
        let ws = self.owner.ws.clone();
        let user_id = self.owner.user.0.clone();
        let machine_id = self.owner.machine.0.clone();
        let cancel = self.cancel.clone();
        let now_ms =
            i64::try_from(self.server.ports.clock.now_epoch_ms().as_u64()).unwrap_or(i64::MAX);

        let result = match req {
            Request::List { kind, after, limit } => {
                let (cursor, page_size) = validate_page(after.as_deref(), limit)?;
                tokio::task::spawn_blocking(move || {
                    if cancel.is_cancelled() {
                        return Err(Error::Closed);
                    }
                    list_catalog(&hub, &ws, &user_id, kind, cursor.as_deref(), page_size)
                })
                .await
                .map_err(|_| Error::Unconfirmed)??
            }
            Request::Detail { kind, id } => {
                let id = validate_id(&id)?.to_string();
                tokio::task::spawn_blocking(move || {
                    if cancel.is_cancelled() {
                        return Err(Error::Closed);
                    }
                    detail_catalog(&hub, &ws, &user_id, kind, &id)
                })
                .await
                .map_err(|_| Error::Unconfirmed)??
            }
            Request::Create {
                kind,
                id,
                fields,
                targets,
            } => {
                if kind != CatalogKind::Role {
                    return Err(Error::Unsupported);
                }
                let id = validate_id(&id)?.to_string();
                let targets = targets.ok_or(Error::InvalidRequest)?;
                let runtime = self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .ok_or(Error::Busy)?;
                let caller = self.caller();
                tokio::task::spawn_blocking(move || {
                    if cancel.is_cancelled() {
                        return Err(Error::Closed);
                    }
                    let allowed = allowed_local_agent_ids(&runtime, &caller, &ws, &machine_id)?;
                    let ctx = CatalogCtx {
                        hub: &hub,
                        ws: &ws,
                        user_id: &user_id,
                        machine_id: &machine_id,
                        now_ms,
                    };
                    create_role(&ctx, &id, fields, targets, &allowed)
                })
                .await
                .map_err(|_| Error::Unconfirmed)??
            }
            Request::Update {
                kind,
                id,
                expected_version,
                fields,
            } => {
                let id = validate_id(&id)?.to_string();
                let expected_version = validate_version(&expected_version)?.to_string();
                tokio::task::spawn_blocking(move || {
                    if cancel.is_cancelled() {
                        return Err(Error::Closed);
                    }
                    let ctx = CatalogCtx {
                        hub: &hub,
                        ws: &ws,
                        user_id: &user_id,
                        machine_id: &machine_id,
                        now_ms,
                    };
                    update_catalog(&ctx, kind, &id, &expected_version, fields)
                })
                .await
                .map_err(|_| Error::Unconfirmed)??
            }
            Request::Delete {
                kind,
                id,
                expected_version,
            } => {
                let id = validate_id(&id)?.to_string();
                let expected_version = validate_version(&expected_version)?.to_string();
                tokio::task::spawn_blocking(move || {
                    if cancel.is_cancelled() {
                        return Err(Error::Closed);
                    }
                    delete_catalog(&hub, &ws, &user_id, kind, &id, &expected_version)
                })
                .await
                .map_err(|_| Error::Unconfirmed)??
            }
        };
        self.verify().await?;
        Ok(result)
    }
}

#[cfg(test)]
#[path = "catalog_tests.rs"]
mod tests;
