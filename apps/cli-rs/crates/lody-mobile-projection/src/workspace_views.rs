#![forbid(unsafe_code)]
#![cfg_attr(
    not(test),
    deny(
        clippy::panic,
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::unreachable,
        clippy::indexing_slicing,
        clippy::panic_in_result_fn,
        clippy::exit,
        clippy::mem_forget
    )
)]

//! Pure L1 secret-free projections for Phase 3E canonical read views:
//! `Query::WorkspaceCatalog`, `Query::MachineFlock`, `Query::Schedules`, and
//! `Query::Bots`.
//!
//! Strictly free of IO, async runtimes, databases, raw host paths, env maps,
//! tokens, launch commands/args, and prompt bodies.

use lody_app_protocol::next::{
    BotKind, BotRow, BotSessionStatus, BotVisibility, BotWorkItemSummary, MachineFlockRow,
    MachineId, Position, ScheduleRow, SessionId, WorkspaceCatalogRow,
};
use lody_app_protocol::workspace_commands::{
    WORKSPACE_CMD_MAX_BOT_WORK_ITEMS, WORKSPACE_CMD_MAX_GROUP_PROJECTS,
};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

const MAX_NAME_CHARS: usize = 120;
const MAX_DESC_CHARS: usize = 280;
const MAX_EMOJI_CHARS: usize = 8;
const MAX_SHORT_CHARS: usize = 64;
const MAX_EMAIL_CHARS: usize = 160;
const MAX_CAPABILITY_FLAGS: usize = 32;
const WORKSPACE_BOT_VERSION: u64 = 1;
const DEFAULT_BOT_NAME: &str = "Lody";

fn lower_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len().saturating_mul(2));
    for &b in bytes {
        let hi = usize::from(b >> 4);
        let lo = usize::from(b & 0x0f);
        if let (Some(&hc), Some(&lc)) = (HEX.get(hi), HEX.get(lo)) {
            out.push(char::from(hc));
            out.push(char::from(lc));
        }
    }
    out
}

/// Canonical SHA-256 hex digest of a JSON value for optimistic revision hashes.
pub fn json_revision_hash(value: &Value) -> String {
    let encoded = serde_json::to_vec(value).unwrap_or_default();
    let digest = Sha256::digest(encoded);
    lower_hex(digest.as_slice())
}

/// Computes a deterministic non-zero `u32` row version from doc/row revisions and a key.
pub fn stable_row_version(doc_rev: u64, row_rev: u64, key: &str) -> u32 {
    let mut hasher = Sha256::new();
    hasher.update(doc_rev.to_be_bytes());
    hasher.update(row_rev.to_be_bytes());
    hasher.update(key.as_bytes());
    let digest = hasher.finalize();
    let bytes = digest.as_slice();
    let raw = u32::from_be_bytes([
        bytes.first().copied().unwrap_or(0),
        bytes.get(1).copied().unwrap_or(0),
        bytes.get(2).copied().unwrap_or(0),
        bytes.get(3).copied().unwrap_or(0),
    ]);
    raw.max(1)
}

fn non_empty_trimmed(val: Option<&Value>) -> Option<&str> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn clean_text(val: Option<&Value>, max_chars: usize) -> Option<String> {
    let raw = non_empty_trimmed(val)?;
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control() || *c == ' ')
        .take(max_chars)
        .collect();
    let trimmed = cleaned.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

fn clean_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed != raw
        || trimmed.len() > 256
        || trimmed.chars().any(char::is_control)
    {
        return None;
    }
    Some(trimmed.to_owned())
}

fn clean_relative_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 160 || trimmed.chars().any(char::is_control) {
        return None;
    }
    if trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || trimmed.starts_with('~')
        || trimmed.contains("..")
        || trimmed.as_bytes().get(1).is_some_and(|&b| b == b':')
    {
        return None;
    }
    Some(trimmed.to_owned())
}

fn parse_u64(val: Option<&Value>) -> u64 {
    val.and_then(Value::as_u64).unwrap_or(0)
}

fn parse_revision(obj: &Map<String, Value>, doc_rev: u64) -> u64 {
    obj.get("revision")
        .and_then(Value::as_u64)
        .filter(|r| *r >= 1)
        .unwrap_or_else(|| doc_rev.max(1))
}

fn parse_bot_owner_from_id(bot_id: &str) -> Option<(BotKind, Option<&str>, &str)> {
    if let Some(rest) = bot_id.strip_prefix("bot:primary:") {
        let sep = rest.find(':')?;
        let ws = rest.get(..sep)?.trim();
        let owner = rest.get(sep.checked_add(1)?..)?.trim();
        if ws.is_empty() || owner.is_empty() {
            return None;
        }
        return Some((BotKind::Primary, Some(ws), owner));
    }
    if let Some(rest) = bot_id.strip_prefix("bot:specialist:") {
        let sep = rest.rfind(':')?;
        let owner = rest.get(..sep)?.trim();
        let nonce = rest.get(sep.checked_add(1)?..)?.trim();
        if owner.is_empty() || nonce.is_empty() {
            return None;
        }
        return Some((BotKind::Specialist, None, owner));
    }
    None
}

fn verify_bot_id(
    bot_id: &str,
    declared_kind: BotKind,
    declared_owner: &str,
    workspace_id: &str,
) -> bool {
    match parse_bot_owner_from_id(bot_id) {
        Some((BotKind::Primary, Some(id_ws), id_owner)) => {
            declared_kind == BotKind::Primary && id_ws == workspace_id && id_owner == declared_owner
        }
        Some((BotKind::Specialist, None, id_owner)) => {
            declared_kind == BotKind::Specialist && id_owner == declared_owner
        }
        _ => false,
    }
}

fn catalog_sort_key(row: &WorkspaceCatalogRow) -> (u8, &str) {
    match row {
        WorkspaceCatalogRow::PinSection { id, .. } => (0, id.as_str()),
        WorkspaceCatalogRow::McpServer { id, .. } => (1, id.as_str()),
        WorkspaceCatalogRow::AgentRole { id, .. } => (2, id.as_str()),
        WorkspaceCatalogRow::Bot { id, .. } => (3, id.as_str()),
        WorkspaceCatalogRow::ProjectGroup { id, .. } => (4, id.as_str()),
        WorkspaceCatalogRow::GitCommitIdentity { id, .. } => (5, id.as_str()),
    }
}

/// Stable identifier string for a `WorkspaceCatalogRow` (used as `Message.id`).
pub fn workspace_catalog_row_id(row: &WorkspaceCatalogRow) -> String {
    match row {
        WorkspaceCatalogRow::PinSection { id, .. } => format!("pinSection:{id}"),
        WorkspaceCatalogRow::McpServer { id, .. } => format!("mcpServer:{id}"),
        WorkspaceCatalogRow::AgentRole { id, .. } => format!("agentRole:{id}"),
        WorkspaceCatalogRow::Bot { id, .. } => format!("bot:{id}"),
        WorkspaceCatalogRow::ProjectGroup { id, .. } => format!("projectGroup:{id}"),
        WorkspaceCatalogRow::GitCommitIdentity { id, .. } => format!("gitCommitIdentity:{id}"),
    }
}

/// Projects bounded secret-free `WorkspaceCatalogRow` items from `{ws}:wf:workspace`.
///
/// Only includes the requesting user's own `gitId` row and visible `bot` rows;
/// never emits MCP env/commands/args/URLs/headers/tokens, role prompts, or raw paths.
pub fn project_workspace_catalog_rows(
    rows: &[(Vec<String>, Value)],
    workspace_id: &str,
    owner_user_id: &str,
    machine_id: &str,
    doc_revision: u64,
) -> Vec<WorkspaceCatalogRow> {
    let mut out = Vec::new();
    for (key, value) in rows {
        let Some(prefix) = key.first().map(String::as_str) else {
            continue;
        };
        let Some(raw_id) = key.get(1).map(String::as_str) else {
            continue;
        };
        if key.len() != 2 {
            continue;
        }
        let Some(id) = clean_id(raw_id) else {
            continue;
        };
        let Some(obj) = value.as_object() else {
            continue;
        };
        match prefix {
            "pinSection" => {
                let Some(label) =
                    clean_text(obj.get("label").or_else(|| obj.get("name")), MAX_NAME_CHARS)
                else {
                    continue;
                };
                out.push(WorkspaceCatalogRow::PinSection {
                    id,
                    label,
                    order_key: clean_text(
                        obj.get("orderKey").or_else(|| obj.get("sortOrder")),
                        MAX_SHORT_CHARS,
                    ),
                    collapsed_by_default: obj
                        .get("collapsedByDefault")
                        .or_else(|| obj.get("collapsed"))
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    revision: parse_revision(obj, doc_revision),
                });
            }
            "mcpServer" => {
                let name =
                    clean_text(obj.get("name"), MAX_NAME_CHARS).unwrap_or_else(|| id.clone());
                let description = clean_text(obj.get("description"), MAX_DESC_CHARS);
                let enabled_by_default = obj
                    .get("enabledByDefault")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                out.push(WorkspaceCatalogRow::McpServer {
                    id,
                    name,
                    description,
                    enabled_by_default,
                    revision_hash: json_revision_hash(value),
                    can_edit: true,
                    can_delete: true,
                });
            }
            "agentRole" => {
                let name =
                    clean_text(obj.get("name"), MAX_NAME_CHARS).unwrap_or_else(|| id.clone());
                let description = clean_text(obj.get("description"), MAX_DESC_CHARS);
                let visibility = match non_empty_trimmed(obj.get("visibility")) {
                    Some("workspace") => "workspace".to_owned(),
                    _ => "private".to_owned(),
                };
                let emoji = clean_text(obj.get("emoji"), MAX_EMOJI_CHARS);
                let target_count = obj
                    .get("targets")
                    .and_then(Value::as_array)
                    .map(|arr| u32::try_from(arr.len()).unwrap_or(u32::MAX))
                    .unwrap_or(0);
                let is_owner = non_empty_trimmed(obj.get("ownerUserId"))
                    .is_none_or(|uid| uid == owner_user_id);
                if visibility != "workspace" && !is_owner {
                    continue;
                }
                out.push(WorkspaceCatalogRow::AgentRole {
                    id,
                    name,
                    description,
                    visibility,
                    emoji,
                    target_count,
                    revision_hash: json_revision_hash(value),
                    can_edit: is_owner,
                    can_delete: is_owner,
                });
            }
            "bot" => {
                if obj.get("v").and_then(Value::as_u64) != Some(WORKSPACE_BOT_VERSION) {
                    continue;
                }
                if non_empty_trimmed(obj.get("id")) != Some(id.as_str()) {
                    continue;
                }
                let Some(bot_owner) = non_empty_trimmed(obj.get("ownerUserId")) else {
                    continue;
                };
                let Some(bot_machine) = non_empty_trimmed(obj.get("machineId")) else {
                    continue;
                };
                if bot_machine != machine_id {
                    continue;
                }
                let bot_kind = match non_empty_trimmed(obj.get("kind")) {
                    Some("specialist") => BotKind::Specialist,
                    Some("primary") | None => BotKind::Primary,
                    Some(_) => continue,
                };
                if !verify_bot_id(&id, bot_kind, bot_owner, workspace_id) {
                    continue;
                }
                let visibility = match non_empty_trimmed(obj.get("visibility")) {
                    Some("workspace") => BotVisibility::Workspace,
                    Some("private") => BotVisibility::Private,
                    _ => match bot_kind {
                        BotKind::Specialist => BotVisibility::Private,
                        BotKind::Primary => BotVisibility::Workspace,
                    },
                };
                let is_archived = obj
                    .get("isArchived")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if is_archived
                    || (visibility != BotVisibility::Workspace && bot_owner != owner_user_id)
                {
                    continue;
                }
                let created_at = parse_u64(obj.get("createdAt"));
                let updated_at_ms = obj
                    .get("updatedAt")
                    .and_then(Value::as_u64)
                    .unwrap_or(created_at);
                out.push(WorkspaceCatalogRow::Bot {
                    id,
                    name: clean_text(obj.get("name"), MAX_NAME_CHARS)
                        .unwrap_or_else(|| DEFAULT_BOT_NAME.to_owned()),
                    description: clean_text(obj.get("description"), MAX_DESC_CHARS),
                    bot_kind,
                    visibility,
                    owner_user_id: bot_owner.to_owned(),
                    machine_id: bot_machine.to_owned(),
                    is_archived,
                    updated_at_ms,
                    revision: parse_revision(obj, doc_revision),
                });
            }
            "project" => {
                let Some(name) = clean_text(obj.get("name"), MAX_NAME_CHARS) else {
                    continue;
                };
                let member_project_ids = obj
                    .get("members")
                    .and_then(Value::as_array)
                    .map(|members| {
                        let mut seen = BTreeSet::new();
                        let mut ids = Vec::new();
                        for member in members {
                            if ids.len() >= WORKSPACE_CMD_MAX_GROUP_PROJECTS {
                                break;
                            }
                            let Some(mobj) = member.as_object() else {
                                continue;
                            };
                            let candidate = non_empty_trimmed(mobj.get("localProjectId"))
                                .or_else(|| non_empty_trimmed(mobj.get("id")));
                            if let Some(mid) = candidate.and_then(clean_id)
                                && seen.insert(mid.clone())
                            {
                                ids.push(mid);
                            }
                        }
                        ids
                    })
                    .unwrap_or_default();
                out.push(WorkspaceCatalogRow::ProjectGroup {
                    id,
                    name,
                    member_project_ids,
                    order_key: clean_text(obj.get("orderKey"), MAX_SHORT_CHARS),
                    revision: parse_revision(obj, doc_revision),
                });
            }
            "gitId" => {
                // Self-only: never expose another workspace member's git commit identity.
                if id != owner_user_id {
                    continue;
                }
                let name = clean_text(obj.get("n").or_else(|| obj.get("name")), MAX_NAME_CHARS)
                    .unwrap_or_default();
                let email = clean_text(obj.get("e").or_else(|| obj.get("email")), MAX_EMAIL_CHARS)
                    .unwrap_or_default();
                let mode = non_empty_trimmed(obj.get("m").or_else(|| obj.get("mode")))
                    .unwrap_or("default");
                let label =
                    clean_text(obj.get("label"), MAX_NAME_CHARS).unwrap_or_else(|| mode.to_owned());
                out.push(WorkspaceCatalogRow::GitCommitIdentity {
                    id,
                    label,
                    name,
                    email,
                    is_default: mode == "default",
                    revision: obj
                        .get("u")
                        .and_then(Value::as_u64)
                        .unwrap_or_else(|| parse_revision(obj, doc_revision)),
                });
            }
            _ => {}
        }
    }
    out.sort_by(|a, b| catalog_sort_key(a).cmp(&catalog_sort_key(b)));
    out
}

fn machine_sort_key(row: &MachineFlockRow) -> (u8, &str) {
    match row {
        MachineFlockRow::AgentConfig { id, .. } => (0, id.as_str()),
        MachineFlockRow::LocalProject { id, .. } => (1, id.0.as_str()),
        MachineFlockRow::DotlodyPath { id, .. } => (2, id.as_str()),
        MachineFlockRow::Capability { id, .. } => (3, id.as_str()),
    }
}

/// Stable identifier string for a `MachineFlockRow` (used as `Message.id`).
pub fn machine_flock_row_id(row: &MachineFlockRow) -> String {
    match row {
        MachineFlockRow::AgentConfig { id, .. } => format!("agentConfig:{id}"),
        MachineFlockRow::LocalProject { id, .. } => format!("localProject:{}", id.0),
        MachineFlockRow::DotlodyPath { id, .. } => format!("dotlodyPath:{id}"),
        MachineFlockRow::Capability { id, .. } => format!("capability:{id}"),
    }
}

fn family_allowed(families: Option<&[String]>, family: &str) -> bool {
    match families {
        None => true,
        Some(list) => list.iter().any(|item| item == family),
    }
}

fn extract_capability_flags(obj: &Map<String, Value>) -> Vec<String> {
    let mut flags = BTreeSet::new();
    if let Some(cap) = obj.get("capability").and_then(Value::as_object) {
        if cap
            .get("configOptions")
            .and_then(Value::as_array)
            .is_some_and(|a| !a.is_empty())
        {
            flags.insert("configOptions".to_owned());
        }
        if cap
            .get("models")
            .and_then(Value::as_array)
            .is_some_and(|a| !a.is_empty())
        {
            flags.insert("models".to_owned());
        }
        if cap
            .get("modes")
            .and_then(Value::as_array)
            .is_some_and(|a| !a.is_empty())
        {
            flags.insert("modes".to_owned());
        }
        if cap.get("loadSession").and_then(Value::as_bool) == Some(true) {
            flags.insert("loadSession".to_owned());
        }
    }
    flags.into_iter().take(MAX_CAPABILITY_FLAGS).collect()
}

/// Projects bounded secret-free `MachineFlockRow` items from `{ws}:mf:{machineId}`.
///
/// Strictly omits env secrets, auth tokens, raw commands/args, and absolute host paths.
pub fn project_machine_flock_rows(
    rows: &[(Vec<String>, Value)],
    machine_id: &MachineId,
    families: Option<&[String]>,
    doc_revision: u64,
) -> Vec<MachineFlockRow> {
    let mut out = Vec::new();
    for (key, value) in rows {
        let Some(prefix) = key.first().map(String::as_str) else {
            continue;
        };
        if !family_allowed(families, prefix) {
            continue;
        }
        match prefix {
            "agentConfig" => {
                if key.len() != 2 {
                    continue;
                }
                let Some(id) = key.get(1).and_then(|s| clean_id(s)) else {
                    continue;
                };
                let Some(obj) = value.as_object() else {
                    continue;
                };
                let name =
                    clean_text(obj.get("name"), MAX_NAME_CHARS).unwrap_or_else(|| id.clone());
                let agent_type = clean_text(obj.get("agentType"), MAX_SHORT_CHARS)
                    .unwrap_or_else(|| "custom".to_owned());
                let cli_type = clean_text(obj.get("cliType"), MAX_SHORT_CHARS)
                    .unwrap_or_else(|| "custom".to_owned());
                let model_id = clean_text(obj.get("modelId"), MAX_NAME_CHARS);
                let mode_id = clean_text(obj.get("modeId"), MAX_NAME_CHARS);
                let enabled = obj.get("enabled").and_then(Value::as_bool).unwrap_or(true);
                let has_auth = obj
                    .get("hasAuth")
                    .and_then(Value::as_bool)
                    .or_else(|| obj.get("authenticated").and_then(Value::as_bool))
                    .unwrap_or(false);
                out.push(MachineFlockRow::AgentConfig {
                    id,
                    machine_id: machine_id.clone(),
                    name,
                    agent_type,
                    cli_type,
                    model_id,
                    mode_id,
                    enabled,
                    has_auth,
                    capability_flags: extract_capability_flags(obj),
                    updated_at_ms: parse_u64(obj.get("updatedAt")),
                    revision: parse_revision(obj, doc_revision),
                });
            }
            "localProject" => {
                if key.len() != 2 {
                    continue;
                }
                let Some(id_raw) = key.get(1).and_then(|s| clean_id(s)) else {
                    continue;
                };
                let Some(obj) = value.as_object() else {
                    continue;
                };
                let name =
                    clean_text(obj.get("name"), MAX_NAME_CHARS).unwrap_or_else(|| id_raw.clone());
                let repo_full_name = clean_text(obj.get("repoFullName"), MAX_NAME_CHARS);
                let repo_provider = clean_text(obj.get("repoProvider"), MAX_SHORT_CHARS);
                let enabled = obj.get("enabled").and_then(Value::as_bool).unwrap_or(true);
                let archived = obj
                    .get("archived")
                    .or_else(|| obj.get("isArchived"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let has_git = obj
                    .get("hasGit")
                    .and_then(Value::as_bool)
                    .unwrap_or_else(|| repo_full_name.is_some());
                let Ok(id) = serde_json::from_value(Value::String(id_raw)) else {
                    continue;
                };
                out.push(MachineFlockRow::LocalProject {
                    id,
                    machine_id: machine_id.clone(),
                    name,
                    repo_full_name,
                    repo_provider,
                    enabled,
                    archived,
                    has_git,
                    updated_at_ms: parse_u64(obj.get("updatedAt")),
                    revision: parse_revision(obj, doc_revision),
                });
            }
            "dotlodyPath" => {
                // Never expose the raw absolute host filesystem path stored under `["dotlodyPath"]`.
                let (id, label, relative_path, path_kind, exists, revision) =
                    match (key.len(), value) {
                        (1, Value::String(raw)) => (
                            "dotlodyPath".to_owned(),
                            "dotlody".to_owned(),
                            ".lody".to_owned(),
                            "dataDir".to_owned(),
                            !raw.trim().is_empty(),
                            doc_revision.max(1),
                        ),
                        (2, Value::Object(obj)) => {
                            let Some(id) = key.get(1).and_then(|s| clean_id(s)) else {
                                continue;
                            };
                            let label = clean_text(obj.get("label"), MAX_NAME_CHARS)
                                .unwrap_or_else(|| id.clone());
                            let relative_path = non_empty_trimmed(obj.get("relativePath"))
                                .and_then(clean_relative_path)
                                .unwrap_or_else(|| ".lody".to_owned());
                            let path_kind = clean_text(obj.get("pathKind"), MAX_SHORT_CHARS)
                                .unwrap_or_else(|| "dotlody".to_owned());
                            let exists = obj.get("exists").and_then(Value::as_bool).unwrap_or(true);
                            (
                                id,
                                label,
                                relative_path,
                                path_kind,
                                exists,
                                parse_revision(obj, doc_revision),
                            )
                        }
                        _ => continue,
                    };
                out.push(MachineFlockRow::DotlodyPath {
                    id,
                    machine_id: machine_id.clone(),
                    label,
                    relative_path,
                    path_kind,
                    exists,
                    revision,
                });
            }
            "capability" => {
                if key.len() != 2 {
                    continue;
                }
                let Some(id) = key.get(1).and_then(|s| clean_id(s)) else {
                    continue;
                };
                let Some(obj) = value.as_object() else {
                    continue;
                };
                let name =
                    clean_text(obj.get("name"), MAX_NAME_CHARS).unwrap_or_else(|| id.clone());
                let enabled = obj.get("enabled").and_then(Value::as_bool).unwrap_or(true);
                let version = clean_text(obj.get("version"), MAX_SHORT_CHARS);
                let status = clean_text(obj.get("status"), MAX_SHORT_CHARS)
                    .unwrap_or_else(|| if enabled { "ready" } else { "disabled" }.to_owned());
                out.push(MachineFlockRow::Capability {
                    id,
                    machine_id: machine_id.clone(),
                    name,
                    enabled,
                    version,
                    status,
                    revision: parse_revision(obj, doc_revision),
                });
            }
            _ => {}
        }
    }
    out.sort_by(|a, b| machine_sort_key(a).cmp(&machine_sort_key(b)));
    out
}

/// Projects a single secret-free, prompt-free `ScheduleRow` from a serialized schedule summary.
pub fn project_schedule_row(summary: &Value) -> Option<ScheduleRow> {
    let obj = summary.as_object()?;
    let schedule_id = non_empty_trimmed(obj.get("scheduleId")).and_then(clean_id)?;
    let title = clean_text(obj.get("title"), MAX_NAME_CHARS).unwrap_or_else(|| schedule_id.clone());
    let machine_id = MachineId(non_empty_trimmed(obj.get("machineId"))?.to_owned());
    let owner_id = non_empty_trimmed(obj.get("ownerId"))?.to_owned();
    let enabled = obj.get("enabled").and_then(Value::as_bool).unwrap_or(false);
    let status = if enabled { "enabled" } else { "paused" }.to_owned();
    let trigger = obj.get("trigger").and_then(Value::as_object);
    let trigger_kind = trigger
        .and_then(|t| non_empty_trimmed(t.get("kind")))
        .unwrap_or("unknown")
        .to_owned();
    let time_zone = trigger.and_then(|t| clean_text(t.get("timeZone"), MAX_SHORT_CHARS));
    let destination_session_id = obj
        .get("destination")
        .and_then(Value::as_object)
        .and_then(|d| non_empty_trimmed(d.get("sessionId")))
        .and_then(clean_id)
        .map(SessionId);
    let content_revision = obj
        .get("contentRevision")
        .and_then(Value::as_u64)
        .unwrap_or(1);
    let activation_id = non_empty_trimmed(obj.get("activationId"))
        .unwrap_or("act_default")
        .to_owned();
    let definition_fingerprint = non_empty_trimmed(obj.get("definitionFingerprint"))
        .unwrap_or_default()
        .to_owned();
    let updated_at_ms = obj
        .get("updatedAt")
        .or_else(|| obj.get("createdAt"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    Some(ScheduleRow {
        schedule_id,
        title,
        machine_id,
        owner_id,
        enabled,
        status,
        trigger_kind,
        time_zone,
        next_run_at_ms: obj.get("nextRunAt").and_then(Value::as_u64),
        last_run_at_ms: obj.get("lastRunAt").and_then(Value::as_u64),
        last_run_status: clean_text(obj.get("lastRunStatus"), MAX_SHORT_CHARS),
        destination_session_id,
        content_revision,
        activation_id,
        definition_fingerprint,
        updated_at_ms,
    })
}

/// Projects a single secret-free `BotRow` from a `next/bots.rs` list summary object.
pub fn project_bot_row(summary: &Value) -> Option<BotRow> {
    let obj = summary.as_object()?;
    let id = non_empty_trimmed(obj.get("id")).and_then(clean_id)?;
    let bot_kind = match non_empty_trimmed(obj.get("kind")) {
        Some("specialist") => BotKind::Specialist,
        Some("primary") => BotKind::Primary,
        _ => return None,
    };
    let visibility = match non_empty_trimmed(obj.get("visibility")) {
        Some("workspace") => BotVisibility::Workspace,
        Some("private") => BotVisibility::Private,
        _ => return None,
    };
    let session_status = match non_empty_trimmed(obj.get("sessionStatus")) {
        Some("idle") => BotSessionStatus::Idle,
        Some("running") => BotSessionStatus::Running,
        Some("waitingPermission") => BotSessionStatus::WaitingPermission,
        Some("error") => BotSessionStatus::Error,
        _ => BotSessionStatus::Unavailable,
    };
    let owner_user_id = non_empty_trimmed(obj.get("ownerUserId"))?.to_owned();
    let machine_id = MachineId(non_empty_trimmed(obj.get("machineId"))?.to_owned());
    let name =
        clean_text(obj.get("name"), MAX_NAME_CHARS).unwrap_or_else(|| DEFAULT_BOT_NAME.to_owned());
    let description = clean_text(obj.get("description"), MAX_DESC_CHARS);
    let active_session_id = non_empty_trimmed(obj.get("activeSessionId"))
        .and_then(clean_id)
        .map(SessionId);
    let work_items = obj
        .get("workItems")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .take(WORKSPACE_CMD_MAX_BOT_WORK_ITEMS)
                .filter_map(|item| {
                    let wi = item.as_object()?;
                    Some(BotWorkItemSummary {
                        id: non_empty_trimmed(wi.get("id")).and_then(clean_id)?,
                        status: clean_text(wi.get("status"), MAX_SHORT_CHARS)
                            .unwrap_or_else(|| "unknown".to_owned()),
                        updated_at_ms: parse_u64(
                            wi.get("updatedAt").or_else(|| wi.get("updatedAtMs")),
                        ),
                        title: clean_text(wi.get("title"), MAX_NAME_CHARS),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Some(BotRow {
        id,
        bot_kind,
        visibility,
        owner_user_id,
        name,
        description,
        machine_id,
        is_owner: obj.get("isOwner").and_then(Value::as_bool).unwrap_or(false),
        can_direct_chat: obj
            .get("canDirectChat")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        can_manage: obj
            .get("canManage")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        session_status,
        active_session_id,
        has_avatar: obj
            .get("hasAvatar")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        has_memory: obj
            .get("hasMemory")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        has_run_config: obj
            .get("hasRunConfig")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        mcp_server_count: u32::try_from(parse_u64(obj.get("mcpServerCount"))).unwrap_or(u32::MAX),
        skill_count: u32::try_from(parse_u64(obj.get("skillCount"))).unwrap_or(u32::MAX),
        work_items,
        created_at_ms: parse_u64(obj.get("createdAt")),
        updated_at_ms: parse_u64(obj.get("updatedAt")),
        revision: obj
            .get("revision")
            .and_then(Value::as_u64)
            .filter(|r| *r >= 1)
            .unwrap_or(1),
    })
}

/// Applies bounded `Head` / `Tail` windowing over a sorted slice of rows.
pub fn slice_window<T>(mut items: Vec<T>, at: &Position, limit: usize) -> (Vec<T>, bool) {
    let total = items.len();
    let partial = total > limit;
    if matches!(at, Position::Tail) && total > limit {
        let drop_count = total.saturating_sub(limit);
        items.drain(0..drop_count);
    } else {
        items.truncate(limit);
    }
    (items, partial)
}

/// Deduplicates and sorts `ScheduleRow` items by `(title, schedule_id)`.
pub fn sort_schedule_rows(mut rows: Vec<ScheduleRow>) -> Vec<ScheduleRow> {
    rows.sort_by(|a, b| {
        a.title
            .cmp(&b.title)
            .then_with(|| a.schedule_id.cmp(&b.schedule_id))
    });
    rows
}

/// Builds a bounded map of workspace catalog rows grouped by family for tests and callers.
pub fn count_workspace_catalog_by_kind(
    rows: &[WorkspaceCatalogRow],
) -> BTreeMap<&'static str, usize> {
    let mut counts = BTreeMap::new();
    for row in rows {
        let kind = match row {
            WorkspaceCatalogRow::PinSection { .. } => "pinSection",
            WorkspaceCatalogRow::McpServer { .. } => "mcpServer",
            WorkspaceCatalogRow::AgentRole { .. } => "agentRole",
            WorkspaceCatalogRow::Bot { .. } => "bot",
            WorkspaceCatalogRow::ProjectGroup { .. } => "projectGroup",
            WorkspaceCatalogRow::GitCommitIdentity { .. } => "gitCommitIdentity",
        };
        *counts.entry(kind).or_insert(0) += 1;
    }
    counts
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn workspace_catalog_redacts_secrets_and_enforces_self_only_git_identity() {
        let rows = vec![
            (
                vec!["pinSection".to_owned(), "sec-1".to_owned()],
                json!({"label": "Work", "orderKey": "a0", "collapsed": true, "revision": 3}),
            ),
            (
                vec!["mcpServer".to_owned(), "mcp-1".to_owned()],
                json!({
                    "name": "GitHub",
                    "description": "Repo tools",
                    "enabledByDefault": true,
                    "env": {"GITHUB_TOKEN": "ghp_secret_123"},
                    "command": "/usr/bin/secret-bin",
                    "args": ["--token", "secret"]
                }),
            ),
            (
                vec!["agentRole".to_owned(), "role-priv".to_owned()],
                json!({"name": "Private", "visibility": "private", "ownerUserId": "u-other"}),
            ),
            (
                vec!["agentRole".to_owned(), "role-pub".to_owned()],
                json!({"name": "Reviewer", "visibility": "workspace", "ownerUserId": "u-other", "targets": [{}]}),
            ),
            (
                vec!["bot".to_owned(), "bot:primary:lw_1:u-me".to_owned()],
                json!({
                    "v": 1,
                    "id": "bot:primary:lw_1:u-me",
                    "kind": "primary",
                    "ownerUserId": "u-me",
                    "machineId": "m-1",
                    "name": "My Bot",
                    "updatedAt": 42
                }),
            ),
            (
                vec!["project".to_owned(), "grp-1".to_owned()],
                json!({"name": "Core", "members": [{"localProjectId": "lp-1", "rootPath": "/Users/secret/repo"}]}),
            ),
            (
                vec!["gitId".to_owned(), "u-me".to_owned()],
                json!({"m": "custom", "n": "Alice", "e": "alice@example.com", "u": 9}),
            ),
            (
                vec!["gitId".to_owned(), "u-other".to_owned()],
                json!({"m": "custom", "n": "Bob", "e": "bob@example.com", "u": 10}),
            ),
        ];

        let projected = project_workspace_catalog_rows(&rows, "lw_1", "u-me", "m-1", 7);
        let serialized = serde_json::to_string(&projected).expect("serialize");
        for forbidden in [
            "ghp_secret_123",
            "secret-bin",
            "--token",
            "/Users/secret",
            "bob@example.com",
            "role-priv",
        ] {
            assert!(!serialized.contains(forbidden), "leaked {forbidden}");
        }
        let counts = count_workspace_catalog_by_kind(&projected);
        assert_eq!(counts.get("pinSection"), Some(&1));
        assert_eq!(counts.get("mcpServer"), Some(&1));
        assert_eq!(counts.get("agentRole"), Some(&1));
        assert_eq!(counts.get("bot"), Some(&1));
        assert_eq!(counts.get("projectGroup"), Some(&1));
        assert_eq!(counts.get("gitCommitIdentity"), Some(&1));
    }

    #[test]
    fn machine_flock_filters_families_and_redacts_env_and_abs_paths() {
        let machine_id = MachineId("m-1".to_owned());
        let rows = vec![
            (
                vec!["agentConfig".to_owned(), "ag-1".to_owned()],
                json!({
                    "name": "Codex",
                    "agentType": "codex",
                    "cliType": "builtin",
                    "env": {"OPENAI_API_KEY": "sk-never-leak"},
                    "command": "/opt/secret/codex",
                    "capability": {"configOptions": [{"id": "opt"}], "loadSession": true}
                }),
            ),
            (
                vec!["localProject".to_owned(), "lp-1".to_owned()],
                json!({
                    "name": "Lody",
                    "rootPath": "/Users/alice/dev/lody",
                    "repoFullName": "lodyai/lody",
                    "repoProvider": "github"
                }),
            ),
            (vec!["dotlodyPath".to_owned()], json!("/Users/alice/.lody")),
            (
                vec!["capability".to_owned(), "git".to_owned()],
                json!({"name": "git", "enabled": true, "version": "2.45"}),
            ),
        ];

        let all = project_machine_flock_rows(&rows, &machine_id, None, 4);
        assert_eq!(all.len(), 4);
        let serialized = serde_json::to_string(&all).expect("serialize");
        for forbidden in ["sk-never-leak", "/opt/secret", "/Users/alice"] {
            assert!(!serialized.contains(forbidden), "leaked {forbidden}");
        }

        let filtered = project_machine_flock_rows(
            &rows,
            &machine_id,
            Some(&["localProject".to_owned(), "dotlodyPath".to_owned()]),
            4,
        );
        assert_eq!(filtered.len(), 2);
        assert!(matches!(
            filtered.first(),
            Some(MachineFlockRow::LocalProject { .. })
        ));
        assert!(matches!(
            filtered.get(1),
            Some(MachineFlockRow::DotlodyPath { .. })
        ));
    }
}
