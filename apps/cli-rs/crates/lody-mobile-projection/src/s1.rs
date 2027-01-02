//! Pure S1 runtime contract types and Flock projection builders matching
//! `packages/cloud-runtime/src/contract/{sessions,projects,settings,lifecycle}.ts`
//! and `RuntimeContract.generated.swift`.

use crate::catalog::{
    CatalogLabels, FlockRow, MachinePresence, MachinePresenceState, Project, Session,
    github_project, project_rows,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

/// Ordered list of runtime JSON-RPC methods implemented through Wave S1.
pub const S1_SUPPORTED_METHODS: [&str; 17] = [
    "hello",
    "ping",
    "capabilities",
    "requestCatalog",
    "renameSession",
    "archiveSession",
    "deleteSession",
    "restoreSessions",
    "pinSession",
    "markSessionRead",
    "markSessionUnread",
    "creationOptions",
    "localProjects",
    "projectGroups",
    "agentProviders",
    "agentRoles",
    "mcpCatalog",
];

/// Returns all runtime JSON-RPC methods supported through Wave `S5-A`.
pub fn supported_methods() -> Vec<String> {
    crate::s5::s5_supported_methods()
}

/// Returns `true` if `method` is supported through Wave `S5-A`.
pub fn is_supported_method(method: &str) -> bool {
    crate::s5::is_s5_supported_method(method)
}

// ---------------------------------------------------------------------------
// Session mutation params / results & Meta Flock inspection helpers
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameSessionParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub session_id: String,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveSessionParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub session_id: String,
    pub archived: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteSessionParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub session_id: String,
    #[serde(default)]
    pub session_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteSessionResult {
    pub session_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreSessionsParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub ids: Vec<String>,
    #[serde(default)]
    pub session_ids: Vec<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub current: Option<String>,
    #[serde(default)]
    pub reserved: Vec<String>,
    #[serde(default)]
    pub history_start: Option<u64>,
    #[serde(default)]
    pub history_anchor_id: Option<String>,
}

impl RestoreSessionsParams {
    /// Resolves the ordered, deduplicated session IDs referenced by this call.
    pub fn target_ids(&self) -> Vec<String> {
        let mut seen = BTreeSet::new();
        let mut out = Vec::new();
        for id in self
            .ids
            .iter()
            .chain(self.session_ids.iter())
            .chain(self.session_id.iter())
        {
            let trimmed = id.trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                out.push(trimmed.to_string());
            }
        }
        out
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinSessionParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub session_id: String,
    pub pinned: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkSessionReadParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub session_id: String,
    #[serde(default)]
    pub last_read_at: Option<serde_json::Number>,
    #[serde(default)]
    pub seen_failed_user_msg_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkSessionUnreadParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub session_id: String,
}

/// Collects merged `["m", room, ...]` fields for `room` from raw Meta Flock rows.
pub fn doc_fields_from_meta(meta_rows: &[FlockRow], room: &str) -> Map<String, Value> {
    let mut fields = Map::new();
    for row in meta_rows {
        if row.key.first().and_then(Value::as_str) != Some("m")
            || row.key.get(1).and_then(Value::as_str) != Some(room)
        {
            continue;
        }
        if row.key.len() == 2 {
            if let Some(obj) = row.value.as_ref().and_then(Value::as_object) {
                for (k, v) in obj {
                    fields.insert(k.clone(), v.clone());
                }
            }
        } else if row.key.len() == 3
            && let Some(field) = row.key[2].as_str()
        {
            match &row.value {
                None => {
                    fields.remove(field);
                }
                Some(v) => {
                    fields.insert(field.to_string(), v.clone());
                }
            }
        }
    }
    fields
}

/// Checks whether `room` (`session-<id>`) is present in Meta Flock (`archive-session.ts:35-42`).
pub fn session_present(meta_rows: &[FlockRow], room: &str) -> bool {
    let mut e_val: Option<&Value> = None;
    let mut has_m = false;
    for row in meta_rows {
        if row.key.get(1).and_then(Value::as_str) != Some(room) {
            continue;
        }
        match (row.key.first().and_then(Value::as_str), row.key.len()) {
            (Some("e"), 2) => e_val = row.value.as_ref(),
            (Some("m"), 2 | 3) if row.value.is_some() => has_m = true,
            _ => {}
        }
    }
    if e_val == Some(&Value::Bool(false)) {
        return false;
    }
    if e_val == Some(&Value::Bool(true)) {
        return true;
    }
    has_m
}

/// Collects `session_id` plus any descendant tabs/opened sessions in BFS order
/// (`lifecycleSessionIds` in `archive-session.ts:56-86`).
pub fn lifecycle_session_ids(meta_rows: &[FlockRow], session_id: &str) -> Vec<String> {
    let mut children_by_owner: HashMap<String, Vec<String>> = HashMap::new();
    for row in meta_rows {
        if row.key.len() != 2
            || row.key[0].as_str() != Some("e")
            || row.value.as_ref() != Some(&Value::Bool(true))
        {
            continue;
        }
        let Some(room) = row.key[1].as_str() else {
            continue;
        };
        let Some(id) = room
            .strip_prefix("session-")
            .filter(|_| !room.starts_with("session-comment-") && !room.ends_with('-'))
        else {
            continue;
        };
        if id.is_empty() {
            continue;
        }
        let fields = doc_fields_from_meta(meta_rows, room);
        for owner_key in [
            "parentSessionId",
            "openedBySessionId",
            "openedByRootSessionId",
        ] {
            if let Some(owner) = fields.get(owner_key).and_then(Value::as_str)
                && !owner.is_empty()
                && owner != id
            {
                children_by_owner
                    .entry(owner.to_string())
                    .or_default()
                    .push(id.to_string());
            }
        }
    }

    let mut result = Vec::new();
    let mut pending = vec![session_id.to_string()];
    let mut included = HashSet::new();
    let mut idx = 0;
    while idx < pending.len() {
        let current = pending[idx].clone();
        idx += 1;
        if current.is_empty() || !included.insert(current.clone()) {
            continue;
        }
        result.push(current.clone());
        if let Some(kids) = children_by_owner.get(&current) {
            pending.extend(kids.iter().cloned());
        }
    }
    result
}

/// Contained deletion targets (`models/sessionDeletion.ts:4-9`).
pub fn session_deletion_targets<'a>(sessions: &'a [Session], session_id: &str) -> Vec<&'a Session> {
    sessions
        .iter()
        .filter(|s| s.id == session_id || s.parent_session_id.as_deref() == Some(session_id))
        .collect()
}

/// Returns `true` when any target is active and busy (`models/sessionDeletion.ts:11-17`).
pub fn session_deletion_blocked(targets: &[&Session]) -> bool {
    targets.iter().any(|s| {
        !s.archived
            && !matches!(
                s.status.as_str(),
                "idle" | "pending" | "completed" | "error"
            )
    })
}

// ---------------------------------------------------------------------------
// `creationOptions` (`contract/projects.ts` + `runtime/create-session.ts`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreationOptionsParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub agent_config_id: Option<String>,
    #[serde(default)]
    pub include_offline: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityChoice {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ConfigOption {
    #[serde(rename_all = "camelCase")]
    Select {
        id: String,
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        category: Option<String>,
        options: Vec<CapabilityChoice>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        current_value: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Boolean {
        id: String,
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        category: Option<String>,
        options: Vec<CapabilityChoice>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        current_value: Option<bool>,
    },
}

impl ConfigOption {
    fn id(&self) -> &str {
        match self {
            Self::Select { id, .. } | Self::Boolean { id, .. } => id,
        }
    }

    fn category(&self) -> Option<&str> {
        match self {
            Self::Select { category, .. } | Self::Boolean { category, .. } => category.as_deref(),
        }
    }

    fn options(&self) -> &[CapabilityChoice] {
        match self {
            Self::Select { options, .. } | Self::Boolean { options, .. } => options,
        }
    }

    fn is_thought_level(&self) -> bool {
        matches!(self, Self::Select { .. })
            && (self.category() == Some("thought_level")
                || self.id() == "reasoning_effort"
                || self.id() == "thought_level")
    }

    fn is_fast_toggle(&self) -> bool {
        matches!(self, Self::Boolean { .. }) && matches!(self.id(), "fast-mode" | "fast")
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSessionDefaults {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_option_values: Option<BTreeMap<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_config_option_values: Option<BTreeMap<String, BTreeMap<String, Value>>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Capability {
    pub machine_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_config_id: Option<String>,
    pub cli_type: String,
    pub agent_type: String,
    pub models: Vec<CapabilityChoice>,
    pub modes: Vec<CapabilityChoice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy_modes: Option<Vec<CapabilityChoice>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fast_modes: Option<BTreeMap<String, bool>>,
    pub reasoning_efforts: BTreeMap<String, Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort_config_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_options: Option<Vec<ConfigOption>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_config_options: Option<BTreeMap<String, Vec<ConfigOption>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_defaults: Option<AgentSessionDefaults>,
    pub steer: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreationOptionsAgent {
    pub id: String,
    pub name: String,
    pub machine_id: String,
    pub machine_name: String,
    pub cli_type: String,
    pub agent_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manageable: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreationOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub availability: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub online_machine_ids: Option<Vec<String>>,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<Project>,
    pub agents: Vec<CreationOptionsAgent>,
    pub capabilities: Vec<Capability>,
}

pub fn is_sensitive_config_option_key(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    lower.contains("apikey")
        || lower.contains("api_key")
        || lower.contains("api-key")
        || lower.contains("auth")
        || lower.contains("bearer")
        || lower.contains("credential")
        || lower.contains("password")
        || lower.contains("passwd")
        || lower.contains("secret")
        || lower.contains("token")
}

pub fn sensitive_role_option_key(id: &str) -> bool {
    if is_sensitive_config_option_key(id) {
        return true;
    }
    let lower = id.to_ascii_lowercase();
    lower.contains("cookie")
        || lower.contains("sessionid")
        || lower.contains("session_id")
        || lower.contains("session-id")
        || lower.contains("private")
        || has_word_key(&lower)
}

fn has_word_key(lower: &str) -> bool {
    lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|tok| tok == "key")
}

pub fn manages_machine(meta_rows: &[FlockRow], machine_id: &str, user_id: Option<&str>) -> bool {
    let Some(uid) = user_id.filter(|s| !s.is_empty()) else {
        return false;
    };
    let room = format!("machine-{machine_id}");
    let fields = doc_fields_from_meta(meta_rows, &room);
    let owner = fields
        .get("ownerUserId")
        .and_then(Value::as_str)
        .unwrap_or("");
    owner == uid || owner.starts_with("svc_ws_")
}

pub fn machine_name_for(meta_rows: &[FlockRow], machine_id: &str) -> Option<String> {
    let room = format!("machine-{machine_id}");
    let fields = doc_fields_from_meta(meta_rows, &room);
    fields
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CreationOptionsBuildError {
    ProjectUnavailable,
}

/// Builds `CreationOptions` from synced Meta + Machine Flocks and presence
/// (`runtime/create-session.ts` + `availableCreationOptions`).
#[allow(clippy::too_many_arguments)]
pub fn build_creation_options(
    project_id: Option<&str>,
    new_session_id: String,
    meta_rows: &[FlockRow],
    machine_rows: &BTreeMap<String, Vec<FlockRow>>,
    user_id: Option<&str>,
    presence: &MachinePresence,
    include_offline: bool,
    apply_role_sensitivity: bool,
) -> Result<CreationOptions, CreationOptionsBuildError> {
    let is_sensitive: fn(&str) -> bool = if apply_role_sensitivity {
        sensitive_role_option_key
    } else {
        is_sensitive_config_option_key
    };
    let labels = CatalogLabels::default();
    let chat = project_id.is_none_or(str::is_empty);
    let github = project_id.is_some_and(|p| p.starts_with("github:"));
    // A multi-repository project group has no single root path: it launches on the
    // machine whose copies its latest conversation resolved.
    let group_machine_id = match project_id.and_then(|p| p.strip_prefix("group:")) {
        Some(group_id) => Some(
            project_group_launch_meta(meta_rows, group_id)
                .and_then(|meta| {
                    meta.get("machineId")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                })
                .filter(|m| !m.is_empty())
                .ok_or(CreationOptionsBuildError::ProjectUnavailable)?,
        ),
        None => None,
    };
    let group = group_machine_id.is_some();
    let target_machine_id = project_id
        .filter(|_p| !chat && !github && !group)
        .and_then(|p| p.split_once(":local:").map(|(m, _)| m));

    let project: Option<Project> = if github {
        project_id.and_then(|p| github_project(&p[7..]))
    } else if !chat && !group {
        let mut projects = project_rows(meta_rows, "meta", &labels).projects;
        if let Some(mid) = target_machine_id {
            if let Some(rows) = machine_rows.get(mid) {
                projects.extend(project_rows(rows, mid, &labels).projects);
            }
        } else {
            for (mid, rows) in machine_rows {
                projects.extend(project_rows(rows, mid, &labels).projects);
            }
        }
        project_id.and_then(|pid| projects.into_iter().rfind(|p| p.id == pid))
    } else {
        None
    };

    if !chat
        && !group
        && (project.is_none()
            || (!github && project.as_ref().is_some_and(|p| p.root_path.is_empty())))
    {
        return Err(CreationOptionsBuildError::ProjectUnavailable);
    }
    if !chat
        && !github
        && let (Some(proj), Some(pid)) = (&project, project_id)
    {
        let prefix = format!("{}:local:", proj.machine_id);
        let local_id = pid.strip_prefix(&prefix).unwrap_or("");
        if let Some(rows) = machine_rows.get(&proj.machine_id)
            && rows.iter().any(|r| {
                r.key.len() == 3
                    && r.key[0].as_str() == Some("cmd")
                    && r.key[1].as_str() == Some("deleteLocalProject")
                    && r.key[2].as_str() == Some(local_id)
                    && r.value.is_some()
            })
        {
            return Err(CreationOptionsBuildError::ProjectUnavailable);
        }
    }

    let legacy_agents = metadata_agent_rows(meta_rows);
    let mut capabilities: BTreeMap<String, (f64, Capability)> = BTreeMap::new();
    let mut cap_order = Vec::<String>::new();
    let mut session_defaults_by_agent = BTreeMap::<String, AgentSessionDefaults>::new();
    let mut agents = BTreeMap::<String, CreationOptionsAgent>::new();
    let mut agent_order = Vec::<String>::new();

    for (machine_id, rows) in machine_rows {
        if !chat
            && !github
            && project
                .as_ref()
                .is_some_and(|p| p.machine_id != *machine_id)
        {
            continue;
        }
        if group_machine_id.as_ref().is_some_and(|m| m != machine_id) {
            continue;
        }
        let recorded_by_config = index_recorded_model_options(rows, is_sensitive);
        let machine_name =
            machine_name_for(meta_rows, machine_id).unwrap_or_else(|| "未命名电脑".to_string());
        let manageable = manages_machine(meta_rows, machine_id, user_id);

        for row in legacy_agents.iter().chain(rows.iter()) {
            let Some(val_obj) = row.value.as_ref().and_then(Value::as_object) else {
                continue;
            };
            let head = row.key.first().and_then(Value::as_str);
            if head == Some("acpCapability") {
                let cli_type = val_obj
                    .get("cliType")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let agent_type = val_obj
                    .get("agentType")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if cli_type.is_empty() || agent_type.is_empty() {
                    continue;
                }
                let config_id = if row.key.len() == 2 {
                    row.key[1].as_str().unwrap_or("").to_string()
                } else {
                    String::new()
                };
                let key = if !config_id.is_empty() {
                    format!("{machine_id}:config:{config_id}")
                } else {
                    format!("{machine_id}:{cli_type}:{agent_type}")
                };
                let fetched_at = val_obj
                    .get("fetchedAt")
                    .and_then(Value::as_f64)
                    .filter(|n| n.is_finite())
                    .unwrap_or(0.0);
                if capabilities
                    .get(&key)
                    .is_some_and(|(prev_at, _)| *prev_at >= fetched_at)
                {
                    continue;
                }
                let mut config_options =
                    project_config_options(val_obj.get("configOptions"), is_sensitive);
                let mut declared_efforts: BTreeMap<String, Vec<String>> = BTreeMap::new();
                let mut fast_modes: BTreeMap<String, bool> = BTreeMap::new();

                if !config_id.is_empty()
                    && let Some(decl) = find_machine_row(rows, &["acpModelCapability", &config_id])
                        .and_then(Value::as_object)
                    && decl.get("version").and_then(Value::as_i64) == Some(1)
                    && val_obj
                        .get("sourceVersion")
                        .and_then(Value::as_str)
                        .is_some()
                    && decl.get("sourceVersion") == val_obj.get("sourceVersion")
                    && let Some(models_map) = decl.get("models").and_then(Value::as_object)
                {
                    let valid_all = models_map.values().all(|control| {
                        let Some(c) = control.as_object() else {
                            return false;
                        };
                        let ok_effort = c.get("effortValues").is_none_or(|ev| {
                            ev.as_array()
                                .is_some_and(|arr| arr.iter().all(Value::is_string))
                        });
                        let ok_fast = c.get("fastMode").is_none_or(Value::is_boolean);
                        ok_effort && ok_fast
                    });
                    if valid_all {
                        for (model, control) in models_map {
                            let Some(c) = control.as_object() else {
                                continue;
                            };
                            if let Some(ev) = c.get("effortValues").and_then(Value::as_array) {
                                let mut vals: Vec<String> = Vec::new();
                                if cli_type == "builtin" && agent_type == "claude" {
                                    vals.push("default".to_string());
                                }
                                for item in ev {
                                    if let Some(s) = item.as_str()
                                        && !vals.iter().any(|v| v == s)
                                    {
                                        vals.push(s.to_string());
                                    }
                                }
                                declared_efforts.insert(model.clone(), vals);
                            } else if cli_type == "builtin" && agent_type == "claude" {
                                declared_efforts.insert(model.clone(), Vec::new());
                            }
                            if let Some(fm) = c.get("fastMode").and_then(Value::as_bool) {
                                fast_modes.insert(model.clone(), fm);
                            }
                        }
                    }
                }

                let recorded = if !config_id.is_empty() {
                    recorded_by_config
                        .get(&config_id)
                        .cloned()
                        .unwrap_or_default()
                } else {
                    BTreeMap::new()
                };
                let mut recorded_efforts = BTreeMap::<String, Vec<String>>::new();
                for (model, options) in &recorded {
                    let effort_opt = options.iter().find(|o| o.is_thought_level());
                    let effort_ids: Vec<String> = effort_opt
                        .map(|o| o.options().iter().map(|c| c.id.clone()).collect())
                        .unwrap_or_default();
                    recorded_efforts.insert(model.clone(), effort_ids);
                    if let Some(ConfigOption::Select {
                        id,
                        name,
                        description,
                        category,
                        options: opts,
                        ..
                    }) = effort_opt
                        && !config_options.iter().any(ConfigOption::is_thought_level)
                    {
                        config_options.push(ConfigOption::Select {
                            id: id.clone(),
                            name: name.clone(),
                            description: description.clone(),
                            category: category.clone(),
                            options: opts.clone(),
                            current_value: None,
                        });
                    }
                    let fast_opt = options.iter().find(|o| o.is_fast_toggle());
                    fast_modes
                        .entry(model.clone())
                        .or_insert(fast_opt.is_some());
                    if let Some(ConfigOption::Boolean {
                        id,
                        name,
                        description,
                        category,
                        options: opts,
                        ..
                    }) = fast_opt
                        && !config_options.iter().any(ConfigOption::is_fast_toggle)
                    {
                        config_options.push(ConfigOption::Boolean {
                            id: id.clone(),
                            name: name.clone(),
                            description: description.clone(),
                            category: category.clone(),
                            options: opts.clone(),
                            current_value: Some(false),
                        });
                    }
                }

                let binding: Option<(&str, Option<&str>)> = if cli_type == "builtin" {
                    match agent_type.as_str() {
                        "codex" => Some(("reasoning_effort", Some("fast-mode"))),
                        "claude" => Some(("effort", Some("fast"))),
                        "pi" => Some(("thinking", None)),
                        _ => None,
                    }
                } else {
                    None
                };
                if let Some((effort_id, fast_id)) = binding {
                    if !config_options.iter().any(ConfigOption::is_thought_level)
                        && declared_efforts.values().any(|v| !v.is_empty())
                    {
                        let mut seen = HashSet::new();
                        let mut opts = Vec::new();
                        for list in declared_efforts.values() {
                            for id in list {
                                if seen.insert(id.clone()) {
                                    opts.push(CapabilityChoice {
                                        id: id.clone(),
                                        name: id.clone(),
                                        description: None,
                                    });
                                }
                            }
                        }
                        config_options.push(ConfigOption::Select {
                            id: effort_id.to_string(),
                            name: "Reasoning effort".to_string(),
                            description: None,
                            category: Some("thought_level".to_string()),
                            options: opts,
                            current_value: None,
                        });
                    }
                    if let Some(fid) = fast_id
                        && fast_modes.values().any(|v| *v)
                        && !config_options.iter().any(|o| o.id() == fid)
                    {
                        config_options.push(ConfigOption::Boolean {
                            id: fid.to_string(),
                            name: "Fast".to_string(),
                            description: None,
                            category: None,
                            options: Vec::new(),
                            current_value: Some(false),
                        });
                    }
                }

                let effort_config_id = config_options
                    .iter()
                    .find(|o| o.is_thought_level())
                    .map(|o| o.id().to_string())
                    .filter(|s| !s.is_empty());
                let model_opt = config_options.iter().find(
                    |o| matches!(o, ConfigOption::Select { category: Some(c), .. } if c == "model"),
                );
                let mode_opt = config_options.iter().find(
                    |o| matches!(o, ConfigOption::Select { category: Some(c), .. } if c == "mode"),
                );

                let models = model_opt
                    .map(|o| o.options().to_vec())
                    .unwrap_or_else(|| choices_of(val_obj.get("models"), "modelId"));
                let legacy_modes = choices_of(val_obj.get("modes"), "id");
                let modes = mode_opt
                    .map(|o| o.options().to_vec())
                    .unwrap_or_else(|| legacy_modes.clone());

                let mut reasoning_efforts = recorded_efforts;
                if let Some(eff_obj) = val_obj
                    .get("modelReasoningEfforts")
                    .and_then(Value::as_object)
                {
                    for (mid, levels) in eff_obj {
                        if let Some(arr) = levels.as_array() {
                            reasoning_efforts.insert(
                                mid.clone(),
                                arr.iter()
                                    .filter_map(|l| l.as_str().map(ToOwned::to_owned))
                                    .collect(),
                            );
                        }
                    }
                }
                for (mid, vals) in declared_efforts {
                    reasoning_efforts.insert(mid, vals);
                }

                let steer = val_obj.get("acknowledgedSteer") == Some(&Value::Bool(true))
                    && val_obj.get("provenance").and_then(Value::as_str) == Some("runtime");

                if !capabilities.contains_key(&key) {
                    cap_order.push(key.clone());
                }
                capabilities.insert(
                    key,
                    (
                        fetched_at,
                        Capability {
                            machine_id: machine_id.clone(),
                            agent_config_id: (!config_id.is_empty()).then_some(config_id),
                            cli_type,
                            agent_type,
                            models,
                            modes,
                            legacy_modes: Some(legacy_modes),
                            fast_modes: (!fast_modes.is_empty()).then_some(fast_modes),
                            reasoning_efforts,
                            reasoning_effort_config_id: effort_config_id,
                            config_options: Some(config_options),
                            model_config_options: (!recorded.is_empty()).then_some(recorded),
                            session_defaults: None,
                            steer,
                        },
                    ),
                );
                continue;
            }

            if head != Some("agentConfig")
                || val_obj.get("machineId").and_then(Value::as_str) != Some(machine_id.as_str())
            {
                continue;
            }
            let Some(id) = val_obj.get("id").and_then(Value::as_str) else {
                continue;
            };
            if row.key.get(1).and_then(Value::as_str) != Some(id) {
                continue;
            }
            let Some(name) = val_obj.get("name").and_then(Value::as_str) else {
                continue;
            };
            let Some(agent_type) = val_obj
                .get("agentType")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let Some(cli_type) = val_obj
                .get("cliType")
                .and_then(Value::as_str)
                .filter(|s| matches!(*s, "builtin" | "registry" | "custom"))
            else {
                continue;
            };
            if val_obj.get("needsReview") == Some(&Value::Bool(true)) {
                continue;
            }
            let agent_key = format!("{machine_id}:{id}");
            if let Some(defaults) =
                project_session_defaults(val_obj.get("sessionDefaults"), is_sensitive)
            {
                session_defaults_by_agent.insert(agent_key.clone(), defaults);
            } else {
                session_defaults_by_agent.remove(&agent_key);
            }
            if !agents.contains_key(&agent_key) {
                agent_order.push(agent_key.clone());
            }
            agents.insert(
                agent_key,
                CreationOptionsAgent {
                    id: id.to_string(),
                    name: name.to_string(),
                    machine_id: machine_id.clone(),
                    machine_name: machine_name.clone(),
                    cli_type: cli_type.to_string(),
                    agent_type: agent_type.to_string(),
                    manageable: Some(manageable),
                },
            );
        }
    }

    let ordered_agents: Vec<CreationOptionsAgent> = agent_order
        .into_iter()
        .filter_map(|k| agents.remove(&k))
        .collect();
    let ordered_caps: Vec<Capability> = cap_order
        .into_iter()
        .filter_map(|k| {
            capabilities.remove(&k).map(|(_, mut cap)| {
                if let Some(ref cid) = cap.agent_config_id {
                    cap.session_defaults = session_defaults_by_agent
                        .get(&format!("{}:{cid}", cap.machine_id))
                        .cloned();
                }
                cap
            })
        })
        .collect();

    let mut options = CreationOptions {
        availability: None,
        online_machine_ids: None,
        session_id: new_session_id,
        project,
        agents: ordered_agents,
        capabilities: ordered_caps,
    };

    if !include_offline {
        let online: HashSet<&str> = presence
            .online_machine_ids
            .iter()
            .map(String::as_str)
            .collect();
        let availability = if presence.state != MachinePresenceState::Live {
            "unknown"
        } else if let Some(ref proj) = options.project
            && !proj.machine_id.is_empty()
            && !proj.id.starts_with("github:")
        {
            if online.contains(proj.machine_id.as_str()) {
                "online"
            } else {
                "offline"
            }
        } else if online.is_empty() {
            "offline"
        } else {
            "online"
        };
        options.availability = Some(availability.to_string());
        options.online_machine_ids = (presence.state == MachinePresenceState::Live)
            .then(|| presence.online_machine_ids.clone());
        options.agents.retain(|a| {
            presence.state == MachinePresenceState::Live && online.contains(a.machine_id.as_str())
        });
    }

    Ok(options)
}

fn find_machine_row<'a>(rows: &'a [FlockRow], keys: &[&str]) -> Option<&'a Value> {
    rows.iter().find_map(|row| {
        if row.key.len() != keys.len() {
            return None;
        }
        if row
            .key
            .iter()
            .zip(keys.iter())
            .all(|(rv, k)| rv.as_str() == Some(*k))
        {
            row.value.as_ref()
        } else {
            None
        }
    })
}

/// Meta fields of the most recently active conversation in project group `group_id`
/// (`projectRun.id`), whose frozen `projectRun` a new conversation in the group reuses.
pub fn project_group_launch_meta(
    meta_rows: &[FlockRow],
    group_id: &str,
) -> Option<Map<String, Value>> {
    let mut records: BTreeMap<&str, Map<String, Value>> = BTreeMap::new();
    for row in meta_rows {
        if row.key.len() != 3 || row.key[0].as_str() != Some("m") {
            continue;
        }
        let (Some(room), Some(field), Some(value)) =
            (row.key[1].as_str(), row.key[2].as_str(), row.value.as_ref())
        else {
            continue;
        };
        if room.starts_with("session-") {
            records
                .entry(room)
                .or_default()
                .insert(field.to_string(), value.clone());
        }
    }
    let activity = |m: &Map<String, Value>| {
        m.get("lastUserActivityAt")
            .and_then(Value::as_f64)
            .unwrap_or(0.0)
    };
    records
        .into_values()
        .filter(|m| {
            m.get("isArchived") != Some(&Value::Bool(true))
                && m.get("projectRun")
                    .and_then(|run| run.get("id"))
                    .and_then(Value::as_str)
                    == Some(group_id)
        })
        .max_by(|a, b| activity(a).total_cmp(&activity(b)))
}

fn metadata_agent_rows(meta_rows: &[FlockRow]) -> Vec<FlockRow> {
    let mut active = HashSet::<String>::new();
    let mut records: BTreeMap<String, Map<String, Value>> = BTreeMap::new();
    for row in meta_rows {
        if row.key.len() == 2
            && row.key[0].as_str() == Some("e")
            && row.value.as_ref() == Some(&Value::Bool(true))
            && let Some(room) = row.key[1].as_str()
            && room.starts_with("agent-")
        {
            active.insert(room.to_string());
        }
    }
    for row in meta_rows {
        if row.key.first().and_then(Value::as_str) != Some("m") {
            continue;
        }
        let Some(room) = row.key.get(1).and_then(Value::as_str) else {
            continue;
        };
        if !room.starts_with("agent-") || !active.contains(room) {
            continue;
        }
        let fields = records.entry(room.to_string()).or_default();
        if row.key.len() == 2 {
            if let Some(obj) = row.value.as_ref().and_then(Value::as_object) {
                for (k, v) in obj {
                    fields.insert(k.clone(), v.clone());
                }
            }
        } else if row.key.len() == 3
            && let Some(field) = row.key[2].as_str()
        {
            match &row.value {
                None => {
                    fields.remove(field);
                }
                Some(v) => {
                    fields.insert(field.to_string(), v.clone());
                }
            }
        }
    }
    records
        .into_iter()
        .map(|(room, map)| FlockRow {
            key: vec![
                Value::String("agentConfig".to_string()),
                Value::String(room["agent-".len()..].to_string()),
            ],
            value: Some(Value::Object(map)),
        })
        .collect()
}

fn choices_of(val: Option<&Value>, id_key: &str) -> Vec<CapabilityChoice> {
    let Some(arr) = val.and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            let obj = item.as_object()?;
            let id = obj
                .get(id_key)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())?;
            let name = obj.get("name").and_then(Value::as_str)?;
            Some(CapabilityChoice {
                id: id.to_string(),
                name: name.to_string(),
                description: obj
                    .get("description")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
            })
        })
        .collect()
}

fn project_config_options(
    raw: Option<&Value>,
    is_sensitive: fn(&str) -> bool,
) -> Vec<ConfigOption> {
    let Some(arr) = raw.and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            let opt = item.as_object()?;
            let id = opt
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())?;
            if is_sensitive(id) {
                return None;
            }
            let name = opt.get("name").and_then(Value::as_str)?;
            let options = choices_of(opt.get("options"), "value");
            let category = opt
                .get("category")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let description = opt
                .get("description")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            match opt.get("type").and_then(Value::as_str) {
                Some("select") => {
                    if options.is_empty() {
                        return None;
                    }
                    let current_value = opt
                        .get("currentValue")
                        .and_then(Value::as_str)
                        .filter(|cur| options.iter().any(|o| o.id == *cur))
                        .map(ToOwned::to_owned);
                    Some(ConfigOption::Select {
                        id: id.to_string(),
                        name: name.to_string(),
                        description,
                        category,
                        options,
                        current_value,
                    })
                }
                Some("boolean") => Some(ConfigOption::Boolean {
                    id: id.to_string(),
                    name: name.to_string(),
                    description,
                    category,
                    options,
                    current_value: opt.get("currentValue").and_then(Value::as_bool),
                }),
                _ => None,
            }
        })
        .collect()
}

fn index_recorded_model_options(
    rows: &[FlockRow],
    is_sensitive: fn(&str) -> bool,
) -> BTreeMap<String, BTreeMap<String, Vec<ConfigOption>>> {
    let mut shapes_by_config: BTreeMap<String, BTreeMap<String, &Value>> = BTreeMap::new();
    let mut pointers_by_config: BTreeMap<String, Vec<(String, String)>> = BTreeMap::new();
    for row in rows {
        if row.key.len() != 3 {
            continue;
        }
        let Some(config_id) = row.key[1].as_str() else {
            continue;
        };
        let Some(val) = row.value.as_ref().and_then(Value::as_object) else {
            continue;
        };
        if val.get("version").and_then(Value::as_i64) != Some(1) {
            continue;
        }
        let Some(third) = row.key[2].as_str() else {
            continue;
        };
        if row.key[0].as_str() == Some("acpModelConfigOptionsShape")
            && let Some(cfg_opts) = val.get("configOptions").filter(|v| v.is_array())
        {
            shapes_by_config
                .entry(config_id.to_string())
                .or_default()
                .insert(third.to_string(), cfg_opts);
        } else if row.key[0].as_str() == Some("acpModelConfigOptions")
            && let Some(shape) = val.get("shape").and_then(Value::as_str)
        {
            pointers_by_config
                .entry(config_id.to_string())
                .or_default()
                .push((third.to_string(), shape.to_string()));
        }
    }
    let mut out = BTreeMap::new();
    for (config_id, pointers) in pointers_by_config {
        let Some(shapes) = shapes_by_config.get(&config_id) else {
            continue;
        };
        let mut recorded = BTreeMap::new();
        for (model, shape) in pointers {
            if let Some(raw_opts) = shapes.get(&shape) {
                recorded.insert(model, project_config_options(Some(*raw_opts), is_sensitive));
            }
        }
        out.insert(config_id, recorded);
    }
    out
}

fn sanitize_option_record(
    raw: Option<&Value>,
    max_keys: usize,
    is_sensitive: fn(&str) -> bool,
) -> Option<BTreeMap<String, Value>> {
    let map = raw?.as_object()?;
    let mut out = BTreeMap::new();
    for (k, v) in map {
        if out.len() >= max_keys {
            break;
        }
        if k.is_empty() || k.len() > 128 || is_sensitive(k) {
            continue;
        }
        match v {
            Value::Bool(_) => {
                out.insert(k.clone(), v.clone());
            }
            Value::String(s) if !s.is_empty() && s.len() <= 512 => {
                out.insert(k.clone(), v.clone());
            }
            _ => {}
        }
    }
    (!out.is_empty()).then_some(out)
}

fn project_session_defaults(
    raw: Option<&Value>,
    is_sensitive: fn(&str) -> bool,
) -> Option<AgentSessionDefaults> {
    let record = raw?.as_object()?;
    let model_id = record
        .get("modelId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let mode_id = record
        .get("modeId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let config_option_values =
        sanitize_option_record(record.get("configOptionValues"), 64, is_sensitive);
    let model_config_option_values = record
        .get("modelConfigOptionValues")
        .and_then(Value::as_object)
        .and_then(|m| {
            let mut models = BTreeMap::new();
            for (mid, raw_vals) in m {
                if mid.is_empty() {
                    continue;
                }
                if let Some(sanitized) = sanitize_option_record(Some(raw_vals), 64, is_sensitive) {
                    models.insert(mid.clone(), sanitized);
                }
            }
            (!models.is_empty()).then_some(models)
        });
    if model_id.is_none()
        && mode_id.is_none()
        && config_option_values.is_none()
        && model_config_option_values.is_none()
    {
        return None;
    }
    Some(AgentSessionDefaults {
        model_id,
        mode_id,
        config_option_values,
        model_config_option_values,
    })
}

// ---------------------------------------------------------------------------
// `localProjects` (`runtime/handlers/projects.ts`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum LocalProjectsParams {
    #[serde(rename_all = "camelCase")]
    Cancel {
        #[serde(default)]
        workspace_id: Option<String>,
        browser_id: String,
        #[serde(default)]
        user_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Machines {
        #[serde(default)]
        workspace_id: Option<String>,
        browser_id: String,
        #[serde(default)]
        user_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Roots {
        #[serde(default)]
        workspace_id: Option<String>,
        browser_id: String,
        #[serde(default)]
        user_id: Option<String>,
        machine_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Browse {
        #[serde(default)]
        workspace_id: Option<String>,
        browser_id: String,
        #[serde(default)]
        user_id: Option<String>,
        machine_id: String,
        #[serde(default)]
        path: Option<String>,
        #[serde(default)]
        cursor: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    CreateDirectory {
        #[serde(default)]
        workspace_id: Option<String>,
        browser_id: String,
        #[serde(default)]
        user_id: Option<String>,
        machine_id: String,
        path: String,
        name: String,
    },
    #[serde(rename_all = "camelCase")]
    Add {
        #[serde(default)]
        workspace_id: Option<String>,
        browser_id: String,
        #[serde(default)]
        user_id: Option<String>,
        machine_id: String,
        path: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalProjectsMachineItem {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub os: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub online: Option<bool>,
    pub supports_create_directory: bool,
    pub can_add: bool,
}

pub fn build_local_projects_machines(
    workspace_id: &str,
    user_id: &str,
    read_only: bool,
    is_e2ee: bool,
    meta_rows: &[FlockRow],
    presence: &MachinePresence,
) -> Vec<LocalProjectsMachineItem> {
    let meta = project_rows(meta_rows, "meta", &CatalogLabels::default());
    let online_ids: Option<HashSet<&str>> =
        (presence.state == MachinePresenceState::Live).then(|| {
            presence
                .online_machine_ids
                .iter()
                .map(String::as_str)
                .collect()
        });
    let svc_owner = format!("svc_ws_{workspace_id}");
    let mut machines: Vec<LocalProjectsMachineItem> = meta
        .machine_ids
        .iter()
        .map(|id| {
            let name = meta
                .machine_names
                .as_ref()
                .and_then(|m| m.get(id))
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .unwrap_or(id)
                .to_string();
            let os = meta.machine_os.as_ref().and_then(|m| m.get(id)).cloned();
            let caps = meta.machine_capabilities.as_ref().and_then(|m| m.get(id));
            let supports_create_directory = caps
                .and_then(|c| c.get("localProjectCreateDirectory"))
                .copied()
                .unwrap_or(0)
                >= 1;
            let owner = meta.machine_owners.as_ref().and_then(|m| m.get(id));
            let can_add = if read_only {
                false
            } else if let Some(owner) = owner {
                owner == user_id || (!is_e2ee && owner == &svc_owner)
            } else {
                true
            };
            LocalProjectsMachineItem {
                id: id.clone(),
                name,
                os,
                online: online_ids.as_ref().map(|set| set.contains(id.as_str())),
                supports_create_directory,
                can_add,
            }
        })
        .collect();
    machines.sort_by(|a, b| {
        b.can_add
            .cmp(&a.can_add)
            .then_with(|| (b.online != Some(false)).cmp(&(a.online != Some(false))))
            .then_with(|| a.name.cmp(&b.name))
    });
    machines
}

// ---------------------------------------------------------------------------
// `projectGroups` (`protocol/project-groups.ts`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectGroupsParams {
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub user_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectGroupMemberItem {
    pub id: String,
    pub kind: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_full_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefer_local: Option<bool>,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectGroupItem {
    pub id: String,
    pub name: String,
    pub owner_user_id: String,
    pub machine_id: Option<String>,
    pub conflict: bool,
    pub members: Vec<ProjectGroupMemberItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectGroupsResult {
    pub groups: Vec<ProjectGroupItem>,
}

/// Projects `["project", uuid]` rows from `{ws}:wf:workspace` into `ProjectGroupsResult`.
pub fn build_project_groups(
    workspace_rows: &[FlockRow],
    machine_rows: &BTreeMap<String, Vec<FlockRow>>,
) -> ProjectGroupsResult {
    let mut groups = Vec::new();
    for row in workspace_rows {
        if row.key.len() != 2 || row.key[0].as_str() != Some("project") {
            continue;
        }
        let Some(key_id) = row.key[1].as_str() else {
            continue;
        };
        let Some(obj) = row.value.as_ref().and_then(Value::as_object) else {
            continue;
        };
        if obj.get("v").and_then(Value::as_i64) != Some(1) {
            continue;
        }
        let Some(id) = obj
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| *s == key_id)
        else {
            continue;
        };
        let Some(name) = obj
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let Some(owner_user_id) = obj
            .get("ownerUserId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let Some(raw_members) = obj.get("members").and_then(Value::as_array) else {
            continue;
        };
        if raw_members.is_empty() {
            continue;
        }

        let mut parsed_members = Vec::new();
        let mut bound_machine: Option<String> = None;
        let mut conflict = false;
        let mut invalid = false;

        for raw_member in raw_members {
            let Some(m) = raw_member.as_object() else {
                invalid = true;
                break;
            };
            let Some(mid) = m
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                invalid = true;
                break;
            };
            let Some(src) = m.get("source").and_then(Value::as_object) else {
                invalid = true;
                break;
            };
            let Some(placement) = m.get("placement").and_then(Value::as_object) else {
                invalid = true;
                break;
            };
            let path = match placement.get("kind").and_then(Value::as_str) {
                Some("root") => placement
                    .get("dir")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                Some("submodule") => placement
                    .get("path")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                _ => String::new(),
            };
            let item = match src.get("kind").and_then(Value::as_str) {
                Some("github") => {
                    let Some(repo) = src
                        .get("repoFullName")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    else {
                        invalid = true;
                        break;
                    };
                    ProjectGroupMemberItem {
                        id: mid.to_string(),
                        kind: "github".to_string(),
                        label: repo.to_string(),
                        repo_full_name: Some(repo.to_string()),
                        machine_id: None,
                        local_project_id: None,
                        prefer_local: (src.get("preferLocal") == Some(&Value::Bool(true)))
                            .then_some(true),
                        path,
                    }
                }
                Some("local") => {
                    let Some(m_id) = src
                        .get("machineId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    else {
                        invalid = true;
                        break;
                    };
                    let Some(lp_id) = src
                        .get("localProjectId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    else {
                        invalid = true;
                        break;
                    };
                    if !conflict {
                        match &bound_machine {
                            None => bound_machine = Some(m_id.to_string()),
                            Some(prev) if prev != m_id => conflict = true,
                            _ => {}
                        }
                    }
                    let label = machine_rows
                        .get(m_id)
                        .and_then(|rows| find_machine_row(rows, &["localProject", lp_id]))
                        .and_then(Value::as_object)
                        .and_then(|o| o.get("name"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(lp_id)
                        .to_string();
                    ProjectGroupMemberItem {
                        id: mid.to_string(),
                        kind: "local".to_string(),
                        label,
                        repo_full_name: None,
                        machine_id: Some(m_id.to_string()),
                        local_project_id: Some(lp_id.to_string()),
                        prefer_local: None,
                        path,
                    }
                }
                _ => {
                    invalid = true;
                    break;
                }
            };
            parsed_members.push(item);
        }

        if invalid {
            continue;
        }
        groups.push(ProjectGroupItem {
            id: id.to_string(),
            name: name.to_string(),
            owner_user_id: owner_user_id.to_string(),
            machine_id: if conflict { None } else { bound_machine },
            conflict,
            members: parsed_members,
        });
    }
    groups.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
    ProjectGroupsResult { groups }
}

// ---------------------------------------------------------------------------
// `agentProviders` (`runtime/provider-settings.ts`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderMachineItem {
    pub id: String,
    pub name: String,
    pub os: String,
    pub read_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_block: Option<String>,
    pub online: bool,
    pub supports_setup: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_codex_profiles: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_authentication: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_pi_extensions: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderItem {
    pub id: String,
    pub machine_id: String,
    pub name: String,
    pub prompt: String,
    pub cli_type: String,
    pub agent_type: String,
    pub command: String,
    pub args: Vec<String>,
    pub read_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needs_review: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSetup {
    pub id: String,
    pub machine_id: String,
    pub name: String,
    pub agent_type: String,
    pub status: String,
    pub attempt: u64,
    pub can_retry: bool,
    pub can_delete: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_code: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCatalogItem {
    pub id: String,
    pub name: String,
    pub cli_type: String,
    pub agent_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentProvidersResult {
    pub machines: Vec<ProviderMachineItem>,
    pub providers: Vec<ProviderItem>,
    pub setups: Vec<ProviderSetup>,
    pub catalog: Vec<ProviderCatalogItem>,
    /// `refresh`: the machine answered that the Agent needs sign-in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_required: Option<bool>,
    /// `reviewRead`: what an Agent waiting for its owner's review would run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review: Option<Value>,
}

const BUILTIN_PROVIDER_NAMES: [(&str, &str); 11] = [
    ("deepseek", "DeepSeek Harness"),
    ("sorbet", "Lody Agent"),
    ("claude", "Claude Code"),
    ("codex", "Codex"),
    ("kimi", "Kimi Code"),
    ("grok", "Grok"),
    ("devin", "Devin"),
    ("pi", "Pi"),
    ("bub", "Bub"),
    ("dimcode", "Dimcode"),
    ("omp", "Oh My Pi (OMP)"),
];

pub fn build_agent_providers_list(
    meta_rows: &[FlockRow],
    machine_rows: &BTreeMap<String, Vec<FlockRow>>,
    user_id: Option<&str>,
    presence: &MachinePresence,
    selected_machine_id: Option<&str>,
) -> Result<AgentProvidersResult, &'static str> {
    let meta = project_rows(meta_rows, "meta", &CatalogLabels::default());
    let online_set: HashSet<&str> = if presence.state == MachinePresenceState::Live {
        presence
            .online_machine_ids
            .iter()
            .map(String::as_str)
            .collect()
    } else {
        HashSet::new()
    };

    let mut machines: Vec<ProviderMachineItem> = meta
        .machine_ids
        .iter()
        .map(|id| {
            let fields = doc_fields_from_meta(meta_rows, &format!("machine-{id}"));
            let manages = manages_machine(meta_rows, id, user_id);
            let caps = fields
                .get("protocolCapabilities")
                .and_then(Value::as_object);
            let num_cap = |k: &str| {
                caps.and_then(|c| c.get(k))
                    .and_then(Value::as_f64)
                    .filter(|n| n.is_finite())
                    .unwrap_or(0.0)
            };
            let agent_block = if !manages {
                Some("not-owner".to_string())
            } else if num_cap("machineAgentConfig") < 1.0 {
                Some("outdated".to_string())
            } else {
                None
            };
            let name = fields
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(id)
                .to_string();
            let os = fields
                .get("os")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            ProviderMachineItem {
                id: id.clone(),
                name,
                os,
                read_only: !manages,
                agent_block,
                online: online_set.contains(id.as_str()),
                supports_setup: num_cap("providerSetup") >= 1.0,
                supports_codex_profiles: Some(num_cap("codexAuthProfiles") >= 1.0),
                supports_authentication: Some(num_cap("acpProtocolAuthentication") >= 2.0),
                supports_pi_extensions: Some(num_cap("piExtensions") >= 1.0),
            }
        })
        .collect();

    machines.sort_by(|a, b| {
        b.online
            .cmp(&a.online)
            .then_with(|| a.read_only.cmp(&b.read_only))
            .then_with(|| a.name.cmp(&b.name))
    });

    if let Some(selected) = selected_machine_id
        && !machines.iter().any(|m| m.id == selected)
    {
        return Err("machine_unavailable");
    }

    let mut providers = Vec::new();
    let mut setups = Vec::new();
    for m in machines
        .iter()
        .filter(|m| selected_machine_id.is_none_or(|sel| m.id == sel))
    {
        let Some(rows) = machine_rows.get(&m.id) else {
            continue;
        };
        for row in rows {
            if row.key.len() != 2 {
                continue;
            }
            let Some(id) = row.key[1].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            let Some(val) = row.value.as_ref().and_then(Value::as_object) else {
                continue;
            };
            if row.key[0].as_str() == Some("agentConfig") {
                if val.get("id").and_then(Value::as_str) != Some(id)
                    || val.get("machineId").and_then(Value::as_str) != Some(m.id.as_str())
                {
                    continue;
                }
                let launch = val.get("customAcp").and_then(Value::as_object);
                let args = launch
                    .and_then(|l| l.get("args"))
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str().map(ToOwned::to_owned))
                            .collect()
                    })
                    .unwrap_or_default();
                providers.push(ProviderItem {
                    id: id.to_string(),
                    machine_id: m.id.clone(),
                    name: val
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    prompt: val
                        .get("prompt")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    cli_type: val
                        .get("cliType")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    agent_type: val
                        .get("agentType")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    command: launch
                        .and_then(|l| l.get("command"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    args,
                    read_only: m.read_only,
                    needs_review: (val.get("needsReview") == Some(&Value::Bool(true)))
                        .then_some(true),
                });
            } else if row.key[0].as_str() == Some("providerSetup") {
                if val.get("v").and_then(Value::as_i64) != Some(1) {
                    continue;
                }
                let Some(status) = val.get("status").and_then(Value::as_str).filter(|s| {
                    matches!(
                        *s,
                        "queued" | "preparing-runtime" | "verifying" | "awaiting-auth" | "failed"
                    )
                }) else {
                    continue;
                };
                let Some(attempt) = val
                    .get("attempt")
                    .and_then(Value::as_u64)
                    .filter(|a| *a >= 1)
                else {
                    continue;
                };
                if find_machine_row(rows, &["providerSetupCancellation", id]).is_some() {
                    continue;
                }
                let Some(cfg) = val.get("config").and_then(Value::as_object) else {
                    continue;
                };
                if cfg.get("id").and_then(Value::as_str) != Some(id)
                    || cfg.get("machineId").and_then(Value::as_str) != Some(m.id.as_str())
                {
                    continue;
                }
                let failure_code = val
                    .get("failureCode")
                    .and_then(Value::as_str)
                    .filter(|c| {
                        matches!(
                            *c,
                            "runtime-unavailable"
                                | "runtime-install-failed"
                                | "verification-failed"
                        )
                    })
                    .map(ToOwned::to_owned);
                setups.push(ProviderSetup {
                    id: id.to_string(),
                    machine_id: m.id.clone(),
                    name: cfg
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    agent_type: cfg
                        .get("agentType")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    status: status.to_string(),
                    attempt,
                    can_retry: !m.read_only && status == "failed",
                    can_delete: !m.read_only,
                    failure_code,
                });
            }
        }
    }
    providers.sort_by(|a, b| a.name.cmp(&b.name));

    let mut catalog: Vec<ProviderCatalogItem> = BUILTIN_PROVIDER_NAMES
        .iter()
        .map(|(agent_type, name)| ProviderCatalogItem {
            id: (*agent_type).to_string(),
            name: (*name).to_string(),
            cli_type: "builtin".to_string(),
            agent_type: (*agent_type).to_string(),
            preset_id: None,
        })
        .collect();
    catalog.push(ProviderCatalogItem {
        id: "custom".to_string(),
        name: "Custom ACP Provider".to_string(),
        cli_type: "custom".to_string(),
        agent_type: "custom".to_string(),
        preset_id: None,
    });

    Ok(AgentProvidersResult {
        machines,
        providers,
        setups,
        catalog,
        auth_required: None,
        review: None,
    })
}

// ---------------------------------------------------------------------------
// `agentRoles` (`protocol/agent-roles.ts` + `runtime/role-settings.ts`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRoleRunConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_option_values: Option<BTreeMap<String, Value>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRoleTarget {
    pub machine_id: String,
    pub agent_config_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alias: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_config: Option<AgentRoleRunConfig>,
    pub machine_name: String,
    pub agent_name: String,
    pub state: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRoleItem {
    pub id: String,
    pub owner_user_id: String,
    pub visibility: String,
    pub name: String,
    pub description: String,
    pub prompt_prefix: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emoji: Option<String>,
    pub revision: i64,
    pub updated_at: serde_json::Number,
    pub targets: Vec<AgentRoleTarget>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRoleAgent {
    pub id: String,
    pub name: String,
    pub machine_id: String,
    pub machine_name: String,
    pub cli_type: String,
    pub agent_type: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRoleSnapshot {
    pub roles: Vec<AgentRoleItem>,
    pub agents: Vec<AgentRoleAgent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<Capability>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub online_machine_ids: Option<Vec<String>>,
}

const DEFAULT_ROLE_EMOJI: &str = "🪼";

fn is_role_label(s: &str) -> bool {
    !s.trim().is_empty() && s.len() <= 4096 && !s.chars().any(|c| c.is_control())
}

fn is_role_identifier(s: &str) -> bool {
    is_role_label(s) && !s.chars().any(|c| c.is_whitespace() || c == '@')
}

fn role_slug(value: &str) -> String {
    let trimmed = value.trim().trim_start_matches('@');
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in trimmed.chars() {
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
    let stripped = out.trim_matches('-');
    stripped.chars().take(40).collect()
}

fn role_alias(value: Option<&Value>) -> Option<String> {
    let raw = value.and_then(Value::as_str)?.trim();
    let capped: String = raw.chars().take(60).collect();
    let trimmed = capped.trim();
    if trimmed.is_empty() || role_slug(trimmed).is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn role_emoji(value: Option<&Value>) -> Option<String> {
    let raw = value.and_then(Value::as_str)?;
    let glyph: String = raw
        .chars()
        .filter(|c| !c.is_control() && !c.is_whitespace())
        .take(8)
        .collect();
    if glyph.is_empty() { None } else { Some(glyph) }
}

fn public_role_run_config(value: Option<&Value>) -> Option<AgentRoleRunConfig> {
    let obj = value?.as_object()?;
    let model_id = obj
        .get("modelId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let mode_id = obj
        .get("modeId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let mut opts = BTreeMap::new();
    if let Some(raw_opts) = obj.get("configOptionValues").and_then(Value::as_object) {
        for (raw_k, v) in raw_opts {
            let k = raw_k.trim();
            if k.is_empty() || sensitive_role_option_key(k) {
                continue;
            }
            if v.is_string() || v.is_boolean() {
                opts.insert(k.to_string(), v.clone());
            }
        }
    }
    let config_option_values = (!opts.is_empty()).then_some(opts);
    if model_id.is_none() && mode_id.is_none() && config_option_values.is_none() {
        None
    } else {
        Some(AgentRoleRunConfig {
            model_id,
            mode_id,
            config_option_values,
        })
    }
}

/// Builds `AgentRoleSnapshot` from `{ws}:wf:workspace`, Meta Flock, and Machine Flocks
/// (`roleSnapshot` in `runtime/role-settings.ts:184-250`).
pub fn build_agent_role_snapshot(
    workspace_rows: &[FlockRow],
    meta_rows: &[FlockRow],
    machine_rows: &BTreeMap<String, Vec<FlockRow>>,
    user_id: &str,
    presence: &MachinePresence,
) -> AgentRoleSnapshot {
    let created = build_creation_options(
        None,
        "role-probe".to_string(),
        meta_rows,
        machine_rows,
        Some(user_id),
        presence,
        true,
        true,
    )
    .unwrap_or_else(|_| CreationOptions {
        availability: None,
        online_machine_ids: None,
        session_id: "role-probe".to_string(),
        project: None,
        agents: Vec::new(),
        capabilities: Vec::new(),
    });
    let agents: Vec<AgentRoleAgent> = created
        .agents
        .iter()
        .map(|a| AgentRoleAgent {
            id: a.id.clone(),
            name: a.name.clone(),
            machine_id: a.machine_id.clone(),
            machine_name: a.machine_name.clone(),
            cli_type: a.cli_type.clone(),
            agent_type: a.agent_type.clone(),
        })
        .collect();

    let mut roles = Vec::new();
    for row in workspace_rows {
        if row.key.len() != 2 || row.key[0].as_str() != Some("agentRole") {
            continue;
        }
        let Some(row_id) = row.key[1].as_str().filter(|s| is_role_identifier(s)) else {
            continue;
        };
        let Some(val) = row.value.as_ref().and_then(Value::as_object) else {
            continue;
        };
        if val.get("id").and_then(Value::as_str) != Some(row_id) {
            continue;
        }
        let Some(owner_user_id) = val
            .get("ownerUserId")
            .and_then(Value::as_str)
            .filter(|s| is_role_identifier(s))
        else {
            continue;
        };
        let Some(name) = val
            .get("name")
            .and_then(Value::as_str)
            .filter(|s| is_role_label(s) && !role_slug(s).is_empty())
        else {
            continue;
        };
        let Some(visibility) = val
            .get("visibility")
            .and_then(Value::as_str)
            .filter(|v| matches!(*v, "private" | "workspace"))
        else {
            continue;
        };
        if user_id.is_empty() || (owner_user_id != user_id && visibility != "workspace") {
            continue;
        }
        let Some(revision_f) = val
            .get("revision")
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite())
        else {
            continue;
        };
        if !val
            .get("createdAt")
            .and_then(Value::as_f64)
            .is_some_and(f64::is_finite)
        {
            continue;
        }
        let Some(updated_at) = val.get("updatedAt").and_then(Value::as_number).cloned() else {
            continue;
        };
        let description = match val.get("description") {
            None => "",
            Some(v) => match v.as_str() {
                Some(s) => s,
                None => continue,
            },
        };
        let prompt_prefix = match val.get("promptPrefix") {
            None => "",
            Some(v) => match v.as_str() {
                Some(s) => s.trim(),
                None => continue,
            },
        };

        let raw_targets: Vec<&Value> = match val.get("v").and_then(Value::as_i64) {
            Some(2) => match val.get("targets").and_then(Value::as_array) {
                Some(arr) => arr.iter().collect(),
                None => continue,
            },
            Some(1) => {
                let mut list = vec![row.value.as_ref().unwrap_or(&Value::Null)];
                match val.get("additionalTargets") {
                    None => {}
                    Some(v) => match v.as_array() {
                        Some(arr) => list.extend(arr.iter()),
                        None => continue,
                    },
                }
                list
            }
            _ => continue,
        };
        if raw_targets.is_empty() || raw_targets.len() > 64 {
            continue;
        }

        let mut seen_machines = HashSet::new();
        let mut parsed_targets = Vec::new();
        let mut target_invalid = false;
        for t_val in raw_targets {
            let Some(t) = t_val.as_object() else {
                target_invalid = true;
                break;
            };
            let Some(mid) = t
                .get("machineId")
                .and_then(Value::as_str)
                .filter(|s| is_role_identifier(s))
            else {
                target_invalid = true;
                break;
            };
            let Some(cid) = t
                .get("agentConfigId")
                .and_then(Value::as_str)
                .filter(|s| is_role_identifier(s))
            else {
                target_invalid = true;
                break;
            };
            if !seen_machines.insert(mid.to_string()) {
                continue;
            }
            let agent = agents.iter().find(|a| a.machine_id == mid && a.id == cid);
            let state = if !machine_rows.contains_key(mid) {
                "machineUnavailable"
            } else if agent.is_none() {
                "agentUnavailable"
            } else {
                "configured"
            };
            let machine_name = agent
                .map(|a| a.machine_name.clone())
                .or_else(|| machine_name_for(meta_rows, mid))
                .unwrap_or_else(|| mid.to_string());
            let agent_name = agent
                .map(|a| a.name.clone())
                .unwrap_or_else(|| cid.to_string());
            parsed_targets.push(AgentRoleTarget {
                machine_id: mid.to_string(),
                agent_config_id: cid.to_string(),
                alias: role_alias(t.get("alias")),
                run_config: public_role_run_config(t.get("runConfig")),
                machine_name,
                agent_name,
                state: state.to_string(),
            });
        }
        if target_invalid || parsed_targets.is_empty() {
            continue;
        }

        roles.push(AgentRoleItem {
            id: row_id.to_string(),
            owner_user_id: owner_user_id.to_string(),
            visibility: visibility.to_string(),
            name: name.trim().to_string(),
            description: description.to_string(),
            prompt_prefix: prompt_prefix.to_string(),
            emoji: Some(
                role_emoji(val.get("emoji")).unwrap_or_else(|| DEFAULT_ROLE_EMOJI.to_string()),
            ),
            revision: (revision_f as i64).max(1),
            updated_at,
            targets: parsed_targets,
        });
    }

    roles.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
    AgentRoleSnapshot {
        roles,
        agents,
        capabilities: Some(created.capabilities),
        online_machine_ids: (presence.state == MachinePresenceState::Live)
            .then(|| presence.online_machine_ids.clone()),
    }
}

// ---------------------------------------------------------------------------
// `mcpCatalog` (`runtime/mcp.ts`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerItem {
    pub id: String,
    pub name: String,
    pub transport: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_summary: Option<String>,
    pub enabled_by_default: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCatalogResult {
    pub servers: Vec<McpServerItem>,
    pub project_defaults: BTreeMap<String, Vec<String>>,
    pub synced: bool,
}

pub fn parse_project_mcp_key(raw_key: &str) -> Option<String> {
    let parts: Vec<String> = serde_json::from_str(raw_key).ok()?;
    let canonical = serde_json::to_string(&parts).ok()?;
    if canonical != raw_key {
        return None;
    }
    if parts.first().map(String::as_str) != Some("v1") {
        return None;
    }
    match parts.get(1).map(String::as_str) {
        Some("github") if parts.len() == 3 => {
            let repo = parts[2].trim().to_ascii_lowercase();
            (!repo.is_empty()).then(|| format!("github:{repo}"))
        }
        Some("local") if parts.len() == 4 => {
            let machine = parts[2].trim();
            let local_id = parts[3].trim();
            (!machine.is_empty() && !local_id.is_empty())
                .then(|| format!("{machine}:local:{local_id}"))
        }
        _ => None,
    }
}

/// Builds `McpCatalogResult` from `{ws}:wf:workspace` Flock rows (`runtime/mcp.ts:110-171`).
pub fn build_mcp_catalog(workspace_rows: &[FlockRow], synced: bool) -> McpCatalogResult {
    let mut servers = Vec::new();
    let mut project_defaults = BTreeMap::new();
    for row in workspace_rows {
        if row.key.len() != 2 {
            continue;
        }
        let Some(family) = row.key[0].as_str() else {
            continue;
        };
        let Some(key_id) = row.key[1].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        let Some(val) = row.value.as_ref().and_then(Value::as_object) else {
            continue;
        };
        match family {
            "mcpServer" => {
                if val.get("id").and_then(Value::as_str) != Some(key_id) {
                    continue;
                }
                let Some(transport) = val
                    .get("transport")
                    .and_then(Value::as_str)
                    .filter(|t| matches!(*t, "stdio" | "http"))
                else {
                    continue;
                };
                let Some(name) = val
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let conn = val.get("connection").and_then(Value::as_object);
                let connection_summary = conn.and_then(|c| {
                    if c.get("transport").and_then(Value::as_str) != Some(transport) {
                        return None;
                    }
                    if transport == "http" {
                        c.get("url")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToOwned::to_owned)
                    } else {
                        let cmd = c.get("command").and_then(Value::as_str).unwrap_or("");
                        let mut parts = Vec::new();
                        if !cmd.is_empty() {
                            parts.push(cmd);
                        }
                        if let Some(args) = c.get("args").and_then(Value::as_array) {
                            for arg in args {
                                if let Some(s) = arg.as_str()
                                    && !s.is_empty()
                                {
                                    parts.push(s);
                                }
                            }
                        }
                        (!parts.is_empty()).then(|| parts.join(" "))
                    }
                });
                let description = val
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
                servers.push(McpServerItem {
                    id: key_id.to_string(),
                    name: name.to_string(),
                    transport: transport.to_string(),
                    description,
                    connection_summary,
                    enabled_by_default: val.get("enabledByDefault") == Some(&Value::Bool(true)),
                });
            }
            "projectMcpDefault" => {
                let Some(project_key) = parse_project_mcp_key(key_id) else {
                    continue;
                };
                let Some(ids_arr) = val.get("ids").and_then(Value::as_array) else {
                    continue;
                };
                let mut seen = HashSet::new();
                let mut ids = Vec::new();
                let mut valid = true;
                for item in ids_arr {
                    let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                        valid = false;
                        break;
                    };
                    if seen.insert(s.to_string()) {
                        ids.push(s.to_string());
                    }
                }
                if valid {
                    project_defaults.insert(project_key, ids);
                }
            }
            _ => {}
        }
    }
    servers.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
    McpCatalogResult {
        servers,
        project_defaults,
        synced,
    }
}
