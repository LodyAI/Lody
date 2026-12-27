//! Pure 1:1 port of `packages/cloud-runtime/src/protocol/catalog.ts`,
//! `models/catalog.ts`, `protocol/pull-request.ts`, `protocol/project-run.ts`,
//! `protocol/agent-usage.ts`, `protocol/subscription-quota.ts`, and
//! `runtime/machine-presence.ts`.

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Number, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

mod placement;

use placement::{
    Placements, compare_manual_order, group_by_placeholder, placed_input, resolve_placements,
    sv_woken, with_followers,
};

/// A single scanned Flock entry (`key` + optional `value`; `None` means deleted/absent).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FlockRow {
    pub key: Vec<Value>,
    #[serde(default)]
    pub value: Option<Value>,
}

/// Default fallback labels matching `projectRows` in `protocol/catalog.ts`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogLabels {
    pub untitled: String,
    pub unknown: String,
    pub local: String,
}

impl Default for CatalogLabels {
    fn default() -> Self {
        Self {
            untitled: "Untitled session".to_string(),
            unknown: "Unknown".to_string(),
            local: "Local project".to_string(),
        }
    }
}

/// Tri-state deserializer distinguishing absent (`None`), explicit JSON `null`
/// (`Some(None)`), and a present value (`Some(Some(T))`).
pub fn deserialize_nullable<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Some(Option::<T>::deserialize(deserializer)?))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub machine_id: String,
    pub name: String,
    pub root_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_full_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repositories: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestReference {
    pub url: String,
    pub repository: String,
    pub number: u64,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ci: Option<String>,
    /// GitHub merge state: `c` clean, `b` blocked, `d` conflicts, `h` behind, `u` unstable,
    /// `q` in the merge queue. `q` is emitted only while `status` is `open`; `status` itself
    /// never carries a queued value, so a client that ignores unknown merge codes shows Open.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestLink {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number: Option<u64>,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDiff {
    pub add: i64,
    pub del: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRunMember {
    pub id: String,
    pub path: String,
    pub kind: String,
    pub depth: usize,
    pub submodule: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_full_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff: Option<SessionDiff>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dirty: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unpushed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pull_request: Option<PullRequestReference>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRun {
    pub id: String,
    pub name: String,
    pub members: Vec<ProjectRunMember>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionAutoDelivery {
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_index: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_total: Option<u64>,
    pub updated_at: Number,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLastModel {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextWindowUsage {
    pub size: Number,
    pub used: Number,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    #[serde(
        default,
        deserialize_with = "deserialize_nullable",
        skip_serializing_if = "Option::is_none"
    )]
    pub last_model: Option<Option<SessionLastModel>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window_usage: Option<ContextWindowUsage>,
    pub cli_type: String,
    pub agent_type: String,
    pub resume: String,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opened_by_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opened_by_root_session_id: Option<String>,
    #[serde(
        default,
        deserialize_with = "deserialize_nullable",
        skip_serializing_if = "Option::is_none"
    )]
    pub parent_conversation_id: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_session_placement: Option<String>,
    pub machine_id: String,
    pub title: String,
    pub status: String,
    pub archived: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_tab_closed: Option<bool>,
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin_section_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snoozed_until: Option<Number>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settled_at: Option<Number>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focus_restored_at: Option<Number>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_config_id: Option<String>,
    pub project_id: String,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_user_msg_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message_at: Option<Number>,
    #[serde(
        default,
        deserialize_with = "deserialize_nullable",
        skip_serializing_if = "Option::is_none"
    )]
    pub unread_message_at: Option<Option<Number>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_read_at: Option<Number>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_running_seen: Option<Number>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub awaiting_user_since: Option<Number>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_handled_user_msg_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_failed_user_msg_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_seen_failed_user_msg_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ios_simulator_preview_request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub android_emulator_preview_request_id: Option<String>,
    #[serde(default)]
    pub pull_requests: Vec<PullRequestReference>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pull_request_links: Option<Vec<PullRequestLink>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff: Option<SessionDiff>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_dirty: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_unpushed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_delivery: Option<SessionAutoDelivery>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_run: Option<ProjectRun>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageWindow {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub used_percent: f64,
    pub duration: Option<f64>,
    pub resets_at: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentQuota {
    pub id: String,
    pub provider: String,
    #[serde(default)]
    pub agent_config_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub windows: Vec<UsageWindow>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentUsageConfig {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub eligible: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rate_limits_available: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentUsage {
    pub configs: Vec<AgentUsageConfig>,
    pub quotas: Vec<AgentQuota>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinSection {
    pub id: String,
    pub name: String,
    pub order_key: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StatusViewRowTier {
    Pinned,
    Focus,
    Later,
    Settled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusViewRow {
    pub id: String,
    pub tier: StatusViewRowTier,
    pub children: Vec<StatusViewRow>,
    pub activity_at: f64,
    pub unread: bool,
    pub snoozed_until: Option<f64>,
    pub woken: bool,
    pub idle: bool,
    pub can_manage: bool,
    pub can_prefer: bool,
    /// The parent places this row: it takes no Later, Pin, section or Focus
    /// order of its own.
    #[serde(default)]
    pub follows_parent: bool,
    /// On a top-level Settled row whose parent is not settled: the parent's id.
    /// The surface shows that parent as a placeholder above the consecutive rows
    /// naming it.
    #[serde(default)]
    pub placeholder_parent_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusViewPinnedSection {
    pub section_id: Option<String>,
    pub name: Option<String>,
    pub rows: Vec<StatusViewRow>,
    pub hidden_count: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusViewLayout {
    pub pinned: Vec<StatusViewPinnedSection>,
    pub focus: Vec<StatusViewRow>,
    pub later: Vec<StatusViewRow>,
    pub settled: Vec<StatusViewRow>,
    pub can_manage_sections: bool,
    pub next_change_at: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogStatusView {
    pub mine: StatusViewLayout,
    pub team: StatusViewLayout,
    pub now_ms: f64,
    pub sections_loaded: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parents: Option<BTreeMap<String, String>>,
}

/// Host context supplied when projecting [`Catalog::status_view`].
#[derive(Debug, Clone, Default)]
pub struct StatusViewContext<'a> {
    pub now_ms: u64,
    pub current_user_id: Option<&'a str>,
    pub sections_loaded: bool,
    pub can_manage_workspace: bool,
    pub can_prefer: bool,
    pub presence_entries: &'a [(String, Value)],
}

/// Complete projected workspace catalog matching `models/catalog.ts`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_usage: Option<BTreeMap<String, AgentUsage>>,
    pub projects: Vec<Project>,
    pub sessions: Vec<Session>,
    pub machine_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_names: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_os: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_simulators: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_emulators: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_capabilities: Option<BTreeMap<String, BTreeMap<String, i64>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_owners: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin_sections: Option<Vec<PinSection>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_view: Option<Value>,
}

/// Live machine presence matching `RuntimeContract.MachinePresence`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MachinePresenceState {
    Live,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineResources {
    pub cp: u64,
    pub cc: u64,
    pub mu: u64,
    pub mt: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub df: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dt: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachinePresence {
    pub state: MachinePresenceState,
    pub online_machine_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_resources: Option<BTreeMap<String, MachineResources>>,
}

impl Default for MachinePresence {
    fn default() -> Self {
        Self {
            state: MachinePresenceState::Unknown,
            online_machine_ids: Vec::new(),
            machine_resources: None,
        }
    }
}

pub const MACHINE_PRESENCE_TTL_MS: u64 = 90_000;

/// Derives `MachinePresence` from raw `RoomKey::meta()` ephemeral `"presence"` entries.
pub fn project_machine_presence<'a>(
    entries: impl IntoIterator<Item = (&'a str, Option<&'a Value>)>,
    now_ms: u64,
    live: bool,
) -> MachinePresence {
    if !live {
        return MachinePresence::default();
    }
    let mut online_ids = BTreeSet::new();
    let mut latest_resources: BTreeMap<String, (f64, MachineResources)> = BTreeMap::new();
    for (_key, raw_value) in entries {
        let Some(obj) = raw_value.and_then(Value::as_object) else {
            continue;
        };
        if obj.get("kind").and_then(Value::as_str) != Some("machine") {
            continue;
        }
        let Some(machine_id) = obj
            .get("machineId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if obj
            .get("instanceId")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty)
        {
            continue;
        }
        let Some(updated_at) = obj.get("updatedAt").and_then(finite_f64) else {
            continue;
        };
        if (now_ms as f64) - updated_at >= MACHINE_PRESENCE_TTL_MS as f64 {
            continue;
        }
        online_ids.insert(machine_id.to_string());
        if let Some(res) = obj.get("r").and_then(parse_machine_resources) {
            let replace = latest_resources
                .get(machine_id)
                .is_none_or(|(prev_ts, _)| updated_at > *prev_ts);
            if replace {
                latest_resources.insert(machine_id.to_string(), (updated_at, res));
            }
        }
    }
    let machine_resources: BTreeMap<String, MachineResources> = latest_resources
        .into_iter()
        .map(|(k, (_, v))| (k, v))
        .collect();
    MachinePresence {
        state: MachinePresenceState::Live,
        online_machine_ids: online_ids.into_iter().collect(),
        machine_resources: (!machine_resources.is_empty()).then_some(machine_resources),
    }
}

fn parse_machine_resources(raw: &Value) -> Option<MachineResources> {
    let obj = raw.as_object()?;
    let cp = non_neg_int_u64(obj.get("cp")?)?;
    let cc = pos_int_u64(obj.get("cc")?)?;
    let mu = non_neg_int_u64(obj.get("mu")?)?;
    let mt = pos_int_u64(obj.get("mt")?)?;
    let raw_df = obj.get("df").filter(|v| !v.is_null());
    let raw_dt = obj.get("dt").filter(|v| !v.is_null());
    match (raw_df, raw_dt) {
        (None, None) => Some(MachineResources {
            cp,
            cc,
            mu,
            mt,
            df: None,
            dt: None,
        }),
        (Some(df_v), Some(dt_v)) => {
            let df = non_neg_int_u64(df_v)?;
            let dt = pos_int_u64(dt_v)?;
            Some(MachineResources {
                cp,
                cc,
                mu,
                mt,
                df: Some(df),
                dt: Some(dt),
            })
        }
        _ => None,
    }
}

fn non_neg_int_u64(val: &Value) -> Option<u64> {
    if let Some(u) = val.as_u64() {
        return Some(u);
    }
    val.as_f64()
        .filter(|f| f.is_finite() && *f >= 0.0 && f.fract() == 0.0)
        .map(|f| f as u64)
}

fn pos_int_u64(val: &Value) -> Option<u64> {
    non_neg_int_u64(val).filter(|v| *v >= 1)
}

/// Validates and builds a GitHub `Project` entry matching `githubProject` in `protocol/catalog.ts`.
pub fn github_project(repo: &str) -> Option<Project> {
    if repo.trim() != repo {
        return None;
    }
    let (owner, name) = repo.split_once('/')?;
    if name.contains('/') {
        return None;
    }
    if owner.is_empty() || owner.len() > 39 || name.is_empty() || name.len() > 100 {
        return None;
    }
    if name == "." || name == ".." {
        return None;
    }
    let mut owner_chars = owner.chars();
    let first = owner_chars.next()?;
    if !first.is_ascii_alphanumeric() {
        return None;
    }
    if !owner_chars.all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return None;
    }
    if !name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
    {
        return None;
    }
    Some(Project {
        id: format!("github:{repo}"),
        machine_id: String::new(),
        name: repo.to_string(),
        root_path: String::new(),
        repo_full_name: Some(repo.to_string()),
        repositories: None,
    })
}

/// Preserves previously known `repoFullName` values across refreshes (`keepRepos` in `protocol/catalog.ts`).
pub fn keep_repos(mut next: Catalog, previous_projects: &[Project]) -> Catalog {
    let known: HashMap<&str, &str> = previous_projects
        .iter()
        .filter_map(|p| {
            p.repo_full_name
                .as_deref()
                .filter(|r| !r.is_empty())
                .map(|r| (p.id.as_str(), r))
        })
        .collect();
    for p in &mut next.projects {
        if p.repo_full_name.as_deref().is_none_or(str::is_empty)
            && let Some(repo) = known.get(p.id.as_str())
        {
            p.repo_full_name = Some((*repo).to_string());
        }
    }
    next
}

/// Parses valid `["pinSection", id]` rows from `{ws}:wf:workspace` in display order.
pub fn pin_section_rows(rows: &[FlockRow]) -> Vec<PinSection> {
    let mut sections = Vec::new();
    for row in rows {
        if row.key.len() != 2 || row.key[0].as_str() != Some("pinSection") {
            continue;
        }
        let Some(row_id) = row.key[1].as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let Some(obj) = row.value.as_ref().and_then(Value::as_object) else {
            continue;
        };
        let Some(id) = obj.get("id").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        let Some(name) = obj.get("name").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        let Some(order_key) = obj.get("orderKey").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        if id.is_empty() || id != row_id || name.is_empty() || order_key.is_empty() {
            continue;
        }
        sections.push(PinSection {
            id: id.to_string(),
            name: name.to_string(),
            order_key: order_key.to_string(),
        });
    }
    sections.sort_by(|a, b| {
        compare_fractional_indices(&a.order_key, &b.order_key).then_with(|| a.id.cmp(&b.id))
    });
    sections
}

/// Projects raw Meta Flock (`mode = "meta"`) or Machine Flock (`mode = <machineId>`) rows
/// into a [`Catalog`], matching `projectRows` in `packages/cloud-runtime/src/protocol/catalog.ts`.
pub fn project_rows(rows: &[FlockRow], mode: &str, labels: &CatalogLabels) -> Catalog {
    if mode != "meta" {
        let mut projects = Vec::new();
        for row in rows {
            if row.key.first().and_then(Value::as_str) != Some("localProject") {
                continue;
            }
            let Some(val) = row.value.as_ref() else {
                continue;
            };
            let obj = as_obj(val);
            let id = text_val(row.key.get(1));
            if !id.is_empty() {
                let name = text_obj(obj, "name");
                projects.push(Project {
                    id: format!("{mode}:local:{id}"),
                    machine_id: mode.to_string(),
                    name: if name.is_empty() { id } else { name },
                    root_path: text_obj(obj, "rootPath"),
                    repo_full_name: None,
                    repositories: None,
                });
            }
        }
        let mut agent_usage = BTreeMap::new();
        agent_usage.insert(mode.to_string(), project_agent_usage(rows, mode));
        return Catalog {
            projects,
            sessions: Vec::new(),
            machine_ids: Vec::new(),
            machine_names: Some(BTreeMap::new()),
            agent_usage: Some(agent_usage),
            ..Catalog::default()
        };
    }

    let mut active = HashSet::<String>::new();
    let mut metadata_order = Vec::<String>::new();
    let mut metadata = HashMap::<String, Map<String, Value>>::new();

    for row in rows {
        let id = text_val(row.key.get(1));
        if row.key.first().and_then(Value::as_str) == Some("e")
            && row.value.as_ref() == Some(&Value::Bool(true))
            && !id.is_empty()
        {
            active.insert(id.clone());
        }
        if row.key.first().and_then(Value::as_str) != Some("m") || id.is_empty() {
            continue;
        }
        if !metadata.contains_key(&id) {
            metadata_order.push(id.clone());
        }
        let fields = metadata.entry(id).or_default();
        if row.key.len() == 2 {
            if let Some(obj) = row.value.as_ref().and_then(Value::as_object) {
                for (k, v) in obj {
                    fields.insert(k.clone(), v.clone());
                }
            }
        } else if let Some(field_name) = row.key.get(2).and_then(Value::as_str) {
            match &row.value {
                None => {
                    fields.remove(field_name);
                }
                Some(v) => {
                    fields.insert(field_name.to_string(), v.clone());
                }
            }
        }
    }

    let mut agent_usage = BTreeMap::<String, AgentUsage>::new();
    let mut raw_projects = Vec::<Project>::new();
    let mut sessions = Vec::<Session>::new();
    let mut machine_id_set = HashSet::<String>::new();
    let mut machine_ids = Vec::<String>::new();
    let mut machine_names = BTreeMap::<String, String>::new();
    let mut machine_os = BTreeMap::<String, String>::new();
    let mut machine_simulators = BTreeMap::<String, String>::new();
    let machine_emulators = BTreeMap::<String, String>::new();
    let mut machine_capabilities = BTreeMap::<String, BTreeMap<String, i64>>::new();
    let mut machine_owners = BTreeMap::<String, String>::new();

    for id in metadata_order {
        if !active.contains(&id) {
            continue;
        }
        let Some(value) = metadata.get(&id) else {
            continue;
        };

        if let Some(machine_id) = id.strip_prefix("machine-") {
            agent_usage.insert(
                machine_id.to_string(),
                AgentUsage {
                    configs: Vec::new(),
                    quotas: legacy_agent_quotas(value.get("raceLimits")),
                },
            );
            if machine_id_set.insert(machine_id.to_string()) {
                machine_ids.push(machine_id.to_string());
            }
            let name = text_obj(value, "name");
            if !name.is_empty() {
                machine_names.insert(machine_id.to_string(), name);
            }
            let os = text_obj(value, "os");
            if !os.is_empty() {
                machine_os.insert(machine_id.to_string(), os.clone());
            }
            let owner = text_obj(value, "ownerUserId");
            if !owner.is_empty() {
                machine_owners.insert(machine_id.to_string(), owner);
            }
            let caps = obj_field(value, "protocolCapabilities");
            let mut numeric_caps = BTreeMap::new();
            for (cap_key, cap_val) in caps {
                if let Some(num) = finite_f64(cap_val) {
                    numeric_caps.insert(cap_key.clone(), num as i64);
                }
            }
            if !numeric_caps.is_empty() {
                machine_capabilities.insert(machine_id.to_string(), numeric_caps);
            }
            // Rust mobile runtime does not implement simulator/emulator control RPCs yet;
            // never project `"available"` for `machine_simulators` or `machine_emulators`.
            if value.get("os").and_then(Value::as_str) == Some("darwin") {
                let ios_cap = caps.get("iosSimulator").and_then(finite_f64).unwrap_or(0.0);
                if ios_cap < 1.0 {
                    machine_simulators
                        .insert(machine_id.to_string(), "upgrade-required".to_string());
                }
            }
            for (local_id, item) in obj_field(value, "localProjects") {
                let project = as_obj(item);
                let pname = text_obj(project, "name");
                raw_projects.push(Project {
                    id: format!("{machine_id}:local:{local_id}"),
                    machine_id: machine_id.to_string(),
                    name: if pname.is_empty() {
                        local_id.clone()
                    } else {
                        pname
                    },
                    root_path: text_obj(project, "rootPath"),
                    repo_full_name: None,
                    repositories: None,
                });
            }
        }

        if !id.starts_with("session-") || id.starts_with("session-comment-") {
            continue;
        }
        let machine_id = text_obj(value, "machineId");
        let project = obj_field(value, "project");
        let local_id = text_obj(project, "localProjectId");
        let repo = non_empty(text_obj(project, "repoFullName"))
            .unwrap_or_else(|| text_obj(value, "repoFullName"));
        let run = obj_field(value, "projectRun");
        let run_id = text_obj(run, "id");
        let project_id = if !run_id.is_empty() {
            format!("group:{run_id}")
        } else if project.get("kind").and_then(Value::as_str) == Some("local")
            && !local_id.is_empty()
        {
            format!("{machine_id}:local:{local_id}")
        } else if !repo.is_empty() {
            format!("github:{repo}")
        } else {
            format!("{machine_id}:unassigned")
        };

        let pull_requests = pull_request_references(
            value.get("pullRequests"),
            value.get("pullRequestState"),
            value,
        );
        let links = pull_request_links(value, &pull_requests);
        let project_run = if !run_id.is_empty() {
            project_run_of(run, &pull_requests)
        } else {
            None
        };
        let auto_delivery = value.get("autoDelivery").and_then(auto_delivery_of);
        let raw_id = text_obj(value, "id");
        let session_id = if raw_id.is_empty() {
            id[8..].to_string()
        } else {
            raw_id
        };
        let title_raw = text_obj(value, "title");
        let status_str = non_empty(text_obj(value, "status"))
            .or_else(|| non_empty(text_obj(obj_field(value, "status"), "type")))
            .unwrap_or_else(|| labels.unknown.clone());

        sessions.push(Session {
            last_model: model_of(value.get("lastModel")),
            context_window_usage: value.get("contextWindowUsage").and_then(context_window_of),
            cli_type: text_obj(value, "cliType"),
            agent_type: text_obj(value, "agentType"),
            resume: text_obj(value, "acpSessionId"),
            id: session_id,
            opened_by_session_id: trimmed_non_empty(value.get("openedBySessionId")),
            opened_by_root_session_id: trimmed_non_empty(value.get("openedByRootSessionId")),
            parent_conversation_id: nullable_string(value.get("parentConversationId")),
            parent_session_id: trimmed_non_empty(value.get("parentSessionId")),
            child_session_placement: trimmed_non_empty(value.get("childSessionPlacement")),
            machine_id: machine_id.clone(),
            title: if title_raw.is_empty() {
                labels.untitled.clone()
            } else {
                title_raw
            },
            status: status_str,
            archived: value.get("isArchived") == Some(&Value::Bool(true)),
            is_tab_closed: Some(value.get("isTabClosed") == Some(&Value::Bool(true))),
            pinned: value.get("isPinned") == Some(&Value::Bool(true)),
            pin_section_id: trimmed_non_empty(value.get("pinSectionId")),
            order_key: non_empty(text_obj(value, "orderKey")),
            snoozed_until: stamp_number(value.get("snoozedUntil")),
            settled_at: stamp_number(value.get("settledAt")),
            focus_restored_at: stamp_number(value.get("focusRestoredAt")),
            user_id: non_empty(text_obj(value, "userId")),
            agent_config_id: non_empty(text_obj(value, "agentConfigId")),
            project_id: project_id.clone(),
            created_at: text_obj(value, "createdAt"),
            latest_user_msg_id: non_empty(text_obj(value, "latestUserMsgId")),
            last_message_at: stamp_number(value.get("lastMessageAt")),
            unread_message_at: nullable_number(value.get("unreadMessageAt")),
            last_read_at: stamp_number(value.get("lastReadAt")),
            last_running_seen: stamp_number(value.get("lastRunningSeen")),
            awaiting_user_since: stamp_number(value.get("awaitingUserSince")),
            last_handled_user_msg_id: non_empty(text_obj(value, "lastHandledUserMsgId")),
            last_failed_user_msg_id: non_empty(text_obj(value, "lastFailedUserMsgId")),
            last_seen_failed_user_msg_id: non_empty(text_obj(value, "lastSeenFailedUserMsgId")),
            branch_name: non_empty(text_obj(value, "branchName")),
            base_branch: trimmed_non_empty(value.get("baseBranch"))
                .or_else(|| trimmed_non_empty(project.get("branch"))),
            ios_simulator_preview_request_id: non_empty(text_obj(
                value,
                "iosSimulatorPreviewRequestId",
            )),
            android_emulator_preview_request_id: non_empty(text_obj(
                value,
                "androidEmulatorPreviewRequestId",
            )),
            pull_requests,
            pull_request_links: (!links.is_empty()).then_some(links),
            diff: value.get("diffStats").and_then(diff_of),
            workspace_dirty: (value.get("workspaceDirty") == Some(&Value::Bool(true)))
                .then_some(true),
            workspace_unpushed: (value.get("workspaceUnpushed") == Some(&Value::Bool(true)))
                .then_some(true),
            auto_delivery,
            project_run,
        });

        if !run_id.is_empty() {
            let repositories = run_repositories(run.get("members"));
            let run_name = text_obj(run, "name");
            raw_projects.push(Project {
                id: project_id,
                machine_id,
                name: if run_name.is_empty() {
                    labels.local.clone()
                } else {
                    run_name
                },
                root_path: String::new(),
                repo_full_name: None,
                repositories: (!repositories.is_empty()).then_some(repositories),
            });
        } else if !local_id.is_empty() || !repo.is_empty() {
            let github_repo = if !repo.is_empty() {
                repo.clone()
            } else {
                text_obj(project, "githubRepoFullName")
            };
            raw_projects.push(Project {
                id: project_id,
                machine_id,
                name: if repo.is_empty() {
                    labels.local.clone()
                } else {
                    repo
                },
                root_path: String::new(),
                repo_full_name: non_empty(github_repo),
                repositories: None,
            });
        }
    }

    let mut unique_order = Vec::<String>::new();
    let mut unique = HashMap::<String, Project>::new();
    for p in raw_projects {
        if let Some(first) = unique.get_mut(&p.id) {
            let mut merged_repos = Vec::<String>::new();
            let mut seen_repos = HashSet::<String>::new();
            for r in first
                .repositories
                .iter()
                .flatten()
                .chain(p.repositories.iter().flatten())
            {
                if seen_repos.insert(r.clone()) {
                    merged_repos.push(r.clone());
                }
            }
            if first.repo_full_name.as_deref().is_none_or(str::is_empty)
                && let Some(repo) = p.repo_full_name
            {
                first.repo_full_name = Some(repo);
            }
            first.repositories = (!merged_repos.is_empty()).then_some(merged_repos);
        } else {
            unique_order.push(p.id.clone());
            unique.insert(p.id.clone(), p);
        }
    }
    let projects = unique_order
        .into_iter()
        .filter_map(|id| unique.remove(&id))
        .collect();

    Catalog {
        projects,
        sessions,
        machine_ids,
        machine_names: Some(machine_names),
        machine_os: Some(machine_os),
        machine_simulators: Some(machine_simulators),
        machine_emulators: Some(machine_emulators),
        machine_capabilities: Some(machine_capabilities),
        machine_owners: Some(machine_owners),
        agent_usage: Some(agent_usage),
        pin_sections: None,
        status_view: None,
    }
}

/// Merges a workspace's Meta catalog with per-machine Flock catalogs, workspace
/// pin sections, and previously known GitHub repos (`runtime/index.ts:1143-1190`).
pub fn merge_workspace_catalog(
    meta_rows: &[FlockRow],
    machine_rows: &BTreeMap<String, Vec<FlockRow>>,
    workspace_rows: &[FlockRow],
    known_projects: &[Project],
    labels: &CatalogLabels,
) -> Catalog {
    merge_workspace_catalog_with_status_view(
        meta_rows,
        machine_rows,
        workspace_rows,
        known_projects,
        labels,
        None,
    )
}

/// Merges a workspace's Meta/Machine/Workspace Flocks and populates `status_view`
/// using the supplied runtime clock, presence, and user/permission scope context.
pub fn merge_workspace_catalog_with_status_view(
    meta_rows: &[FlockRow],
    machine_rows: &BTreeMap<String, Vec<FlockRow>>,
    workspace_rows: &[FlockRow],
    known_projects: &[Project],
    labels: &CatalogLabels,
    status_ctx: Option<&StatusViewContext<'_>>,
) -> Catalog {
    let mut meta = project_rows(meta_rows, "meta", labels);
    let mut projects_by_id: BTreeMap<String, Project> = meta
        .projects
        .iter()
        .cloned()
        .map(|p| (p.id.clone(), p))
        .collect();
    let mut machine_catalogs = BTreeMap::<String, Catalog>::new();
    for id in &meta.machine_ids {
        if let Some(rows) = machine_rows.get(id) {
            let cat = project_rows(rows, id, labels);
            for p in &cat.projects {
                let merged = if let Some(prev) = projects_by_id.get(&p.id) {
                    Project {
                        id: p.id.clone(),
                        machine_id: p.machine_id.clone(),
                        name: p.name.clone(),
                        root_path: p.root_path.clone(),
                        repo_full_name: p
                            .repo_full_name
                            .clone()
                            .or_else(|| prev.repo_full_name.clone()),
                        repositories: p.repositories.clone().or_else(|| prev.repositories.clone()),
                    }
                } else {
                    p.clone()
                };
                projects_by_id.insert(p.id.clone(), merged);
            }
            machine_catalogs.insert(id.clone(), cat);
        }
    }

    let mut projects: Vec<Project> = projects_by_id.into_values().collect();
    projects.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
    meta.sessions
        .sort_by(|a, b| b.created_at.cmp(&a.created_at));

    let mut merged_usage = BTreeMap::new();
    for id in &meta.machine_ids {
        let machine_usage = machine_catalogs
            .get(id)
            .and_then(|c| c.agent_usage.as_ref())
            .and_then(|m| m.get(id));
        let meta_quotas = meta
            .agent_usage
            .as_ref()
            .and_then(|m| m.get(id))
            .map(|u| u.quotas.as_slice())
            .unwrap_or(&[]);
        let quotas = merge_agent_quotas(
            meta_quotas,
            machine_usage.map(|u| u.quotas.as_slice()).unwrap_or(&[]),
        );
        merged_usage.insert(
            id.clone(),
            AgentUsage {
                configs: machine_usage.map(|u| u.configs.clone()).unwrap_or_default(),
                quotas,
            },
        );
    }

    meta.projects = projects;
    meta.agent_usage = Some(merged_usage);
    meta.pin_sections = Some(pin_section_rows(workspace_rows));
    let mut catalog = keep_repos(meta, known_projects);

    let default_now = fallback_status_now_ms(&catalog.sessions);
    let default_ctx = StatusViewContext {
        now_ms: default_now,
        current_user_id: None,
        sections_loaded: true,
        can_manage_workspace: true,
        can_prefer: true,
        presence_entries: &[],
    };
    let effective_ctx = status_ctx.unwrap_or(&default_ctx);
    let sv = build_catalog_status_view(&catalog, effective_ctx);
    catalog.status_view = serde_json::to_value(sv).ok();
    catalog
}

// ---------------------------------------------------------------------------
// Internal helpers (pull-request, project-run, agent-usage, field parsers)
// ---------------------------------------------------------------------------

static EMPTY_MAP: std::sync::LazyLock<Map<String, Value>> = std::sync::LazyLock::new(Map::new);

fn as_obj(val: &Value) -> &Map<String, Value> {
    val.as_object().unwrap_or(&EMPTY_MAP)
}

fn obj_field<'a>(map: &'a Map<String, Value>, key: &str) -> &'a Map<String, Value> {
    map.get(key)
        .and_then(Value::as_object)
        .unwrap_or(&EMPTY_MAP)
}

fn text_val(val: Option<&Value>) -> String {
    val.and_then(Value::as_str)
        .map(ToOwned::to_owned)
        .unwrap_or_default()
}

fn text_obj(map: &Map<String, Value>, key: &str) -> String {
    map.get(key)
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
        .unwrap_or_default()
}

fn non_empty(s: String) -> Option<String> {
    if s.is_empty() { None } else { Some(s) }
}

fn trimmed_non_empty(val: Option<&Value>) -> Option<String> {
    let trimmed = val.and_then(Value::as_str)?.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn finite_f64(val: &Value) -> Option<f64> {
    val.as_f64().filter(|n| n.is_finite())
}

fn stamp_number(val: Option<&Value>) -> Option<Number> {
    let n = val?.as_number()?;
    if n.as_f64().is_some_and(f64::is_finite) {
        Some(n.clone())
    } else {
        None
    }
}

fn nullable_string(val: Option<&Value>) -> Option<Option<String>> {
    match val {
        Some(Value::Null) => Some(None),
        Some(v) => trimmed_non_empty(Some(v)).map(Some),
        None => None,
    }
}

fn nullable_number(val: Option<&Value>) -> Option<Option<Number>> {
    match val {
        Some(Value::Null) => Some(None),
        Some(v) => stamp_number(Some(v)).map(Some),
        None => None,
    }
}

fn model_of(val: Option<&Value>) -> Option<Option<SessionLastModel>> {
    match val {
        Some(Value::Null) => Some(None),
        Some(Value::Object(map)) => Some(Some(SessionLastModel {
            model_id: trimmed_non_empty(map.get("modelId")),
            name: trimmed_non_empty(map.get("name")),
        })),
        _ => None,
    }
}

fn context_window_of(val: &Value) -> Option<ContextWindowUsage> {
    let obj = val.as_object()?;
    let size = stamp_number(obj.get("size"))?;
    if size.as_f64().unwrap_or(0.0) <= 0.0 {
        return None;
    }
    let used = stamp_number(obj.get("used"))
        .filter(|n| n.as_f64().unwrap_or(0.0) >= 0.0)
        .unwrap_or_else(|| Number::from(0));
    Some(ContextWindowUsage { size, used })
}

fn diff_of(val: &Value) -> Option<SessionDiff> {
    let all_change = obj_field(as_obj(val), "allChange");
    let add = all_change.get("add").and_then(finite_f64).unwrap_or(0.0) as i64;
    let del = all_change.get("del").and_then(finite_f64).unwrap_or(0.0) as i64;
    let files = all_change
        .get("files")
        .and_then(finite_f64)
        .map(|f| f as i64);
    if files.is_some() || add != 0 || del != 0 {
        Some(SessionDiff { add, del, files })
    } else {
        None
    }
}

fn auto_delivery_of(val: &Value) -> Option<SessionAutoDelivery> {
    let raw = val.as_object()?;
    let state = raw.get("state").and_then(Value::as_str)?.trim();
    if !matches!(
        state,
        "pr" | "ci" | "fix" | "conflict" | "merge" | "ready" | "merged" | "stalled"
    ) {
        return None;
    }
    let updated_at = stamp_number(raw.get("updatedAt"))
        .filter(|n| n.as_f64().unwrap_or(-1.0) >= 0.0)
        .unwrap_or_else(|| Number::from(0));
    Some(SessionAutoDelivery {
        state: state.to_string(),
        attempt: positive_int_u64(raw.get("attempt")),
        reason: trimmed_non_empty(raw.get("reason")),
        block_reason: trimmed_non_empty(raw.get("blockReason")),
        pr_url: trimmed_non_empty(raw.get("prUrl")),
        pr_index: positive_int_u64(raw.get("prIndex")),
        pr_total: positive_int_u64(raw.get("prTotal")),
        updated_at,
    })
}

fn positive_int_u64(val: Option<&Value>) -> Option<u64> {
    let v = val?;
    if let Some(u) = v.as_u64() {
        return (u > 0).then_some(u);
    }
    v.as_f64()
        .filter(|f| f.is_finite() && *f > 0.0 && f.fract() == 0.0)
        .map(|f| f as u64)
}

fn run_repositories(members_val: Option<&Value>) -> Vec<String> {
    let mut members: Vec<&Map<String, Value>> = members_val
        .and_then(Value::as_object)
        .map(|m| m.values().filter_map(Value::as_object).collect())
        .unwrap_or_default();
    members.sort_by(|a, b| {
        let ao = a.get("o").and_then(finite_f64).unwrap_or(0.0);
        let bo = b.get("o").and_then(finite_f64).unwrap_or(0.0);
        ao.total_cmp(&bo)
    });
    let mut repos = Vec::new();
    let mut seen = HashSet::new();
    for member in members {
        let src = obj_field(member, "src");
        if src.get("kind").and_then(Value::as_str) == Some("github")
            && let Some(repo) = trimmed_non_empty(src.get("repoFullName"))
            && seen.insert(repo.clone())
        {
            repos.push(repo);
        }
    }
    repos
}

// ---------------------------------------------------------------------------
// Pull requests (`protocol/pull-request.ts`)
// ---------------------------------------------------------------------------

struct PullRequestUrlParts {
    repository: String,
    number: u64,
    url: String,
    key: String,
}

fn parse_github_pr_url(raw: &str, allow_trailing_segments: bool) -> Option<PullRequestUrlParts> {
    let trimmed = raw.trim();
    let rest = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("HTTPS://"))?;
    let (host, path) = rest.split_once('/')?;
    let host_no_port = host.split(':').next().unwrap_or(host);
    if !host_no_port.eq_ignore_ascii_case("github.com") {
        return None;
    }
    let path_only = path.split(['?', '#']).next().unwrap_or(path);
    let segs: Vec<&str> = path_only.split('/').collect();
    if segs.len() < 4 || segs[2] != "pull" {
        return None;
    }
    if !allow_trailing_segments && (segs.len() > 5 || (segs.len() == 5 && !segs[4].is_empty())) {
        return None;
    }
    let owner = segs[0].trim();
    let repo = segs[1].trim();
    let num_str = segs[3];
    if owner.is_empty()
        || repo.is_empty()
        || repo == "."
        || repo == ".."
        || num_str.is_empty()
        || !num_str.chars().all(|c| c.is_ascii_digit())
    {
        return None;
    }
    if !allow_trailing_segments {
        if owner.len() > 39 || repo.len() > 100 || num_str.starts_with('0') {
            return None;
        }
        let mut ochars = owner.chars();
        if !ochars.next()?.is_ascii_alphanumeric()
            || !ochars.all(|c| c.is_ascii_alphanumeric() || c == '-')
        {
            return None;
        }
        if !repo
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
        {
            return None;
        }
    }
    let number: u64 = num_str.parse().ok()?;
    if number == 0 {
        return None;
    }
    let url = format!("https://github.com/{owner}/{repo}/pull/{number}");
    let key = url.to_ascii_lowercase();
    Some(PullRequestUrlParts {
        repository: format!("{owner}/{repo}"),
        number,
        url,
        key,
    })
}

fn link_record_kind(val: Option<&Value>) -> Option<(char, f64)> {
    let obj = val?.as_object()?;
    let k = match obj.get("k").and_then(Value::as_str) {
        Some("l") => 'l',
        Some("u") => 'u',
        _ => return None,
    };
    let o = obj.get("o").and_then(Value::as_str)?;
    if !matches!(o, "s" | "u" | "a") {
        return None;
    }
    let t = obj.get("t").and_then(finite_f64)?;
    Some((k, t))
}

fn lifecycle_status(meta: &Map<String, Value>, repository: &str, number: u64) -> Option<String> {
    let url = format!(
        "https://github.com/{}/pull/{number}",
        repository.to_ascii_lowercase()
    );
    let mut best: Option<(String, u64)> = None;
    for source in ["machine", "webhook"] {
        let key = format!("prLifecycle:{source}:{url}");
        let Some(raw) = meta.get(&key).and_then(Value::as_object) else {
            continue;
        };
        let Some(s) = raw.get("s").and_then(Value::as_str) else {
            continue;
        };
        if !matches!(s, "draft" | "open" | "closed" | "merged") {
            continue;
        }
        let Some(u) = positive_int_u64(raw.get("u")) else {
            continue;
        };
        if best.as_ref().is_none_or(|(_, bu)| u > *bu) {
            best = Some((s.to_string(), u));
        }
    }
    best.map(|(s, _)| s)
}

fn pull_request_references(
    value: Option<&Value>,
    states: Option<&Value>,
    meta: &Map<String, Value>,
) -> Vec<PullRequestReference> {
    let Some(arr) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    let states_map = states.and_then(Value::as_object);
    let mut seen = HashSet::new();
    let mut refs = Vec::new();
    for raw in arr {
        let Some(raw_obj) = raw.as_object() else {
            continue;
        };
        let Some(raw_url) = raw_obj.get("url").and_then(Value::as_str) else {
            continue;
        };
        let Some(raw_status) = raw_obj.get("status").and_then(Value::as_str) else {
            continue;
        };
        if !matches!(raw_status, "open" | "closed" | "merged" | "draft") {
            continue;
        }
        let Some(parts) = parse_github_pr_url(raw_url, false) else {
            continue;
        };
        if !seen.insert(parts.key.clone()) {
            continue;
        }
        let unlink_key = format!("prLink:{}", parts.key);
        if link_record_kind(meta.get(&unlink_key)).is_some_and(|(k, _)| k == 'u') {
            continue;
        }
        let state_entry = states_map
            .and_then(|m| m.get(raw_url))
            .and_then(Value::as_object);
        let ci = state_entry
            .and_then(|e| e.get("s"))
            .and_then(Value::as_str)
            .filter(|s| matches!(*s, "s" | "f" | "p" | "e" | "x"))
            .map(ToOwned::to_owned);
        let status = lifecycle_status(meta, &parts.repository, parts.number)
            .unwrap_or_else(|| raw_status.to_string());
        // `q` (in GitHub's merge queue) only describes an open PR: a merged or closed
        // lifecycle wins over a stale queue mark, matching `resolveSessionPullRequestDisplayStatus`.
        let merge = state_entry
            .and_then(|e| e.get("m"))
            .and_then(Value::as_str)
            .filter(|m| {
                matches!(*m, "c" | "b" | "d" | "h" | "u") || (*m == "q" && status == "open")
            })
            .map(ToOwned::to_owned);
        refs.push(PullRequestReference {
            url: parts.url,
            repository: parts.repository,
            number: parts.number,
            status,
            ci,
            merge,
        });
    }
    refs
}

fn pull_request_links(
    meta: &Map<String, Value>,
    associated: &[PullRequestReference],
) -> Vec<PullRequestLink> {
    let known: HashSet<String> = associated
        .iter()
        .map(|pr| pr.url.to_ascii_lowercase())
        .collect();
    let mut records: Vec<(f64, String, PullRequestLink)> = Vec::new();
    for (field, value) in meta {
        let Some(key) = field.strip_prefix("prLink:") else {
            continue;
        };
        let Some((kind, at)) = link_record_kind(Some(value)) else {
            continue;
        };
        if key.is_empty() || kind != 'l' || known.contains(key) {
            continue;
        }
        let parts = parse_github_pr_url(key, true);
        let check_key = format!("prLinkCheck:{key}");
        let check = meta.get(&check_key).and_then(Value::as_object);
        let unreadable = check.is_some_and(|c| {
            c.get("r").and_then(Value::as_str) == Some("u")
                && c.get("t").and_then(finite_f64).is_some_and(|t| t >= at)
        });
        let reason = if parts.is_none() {
            "unsupported"
        } else if unreadable {
            "unreadable"
        } else {
            "checking"
        };
        records.push((
            at,
            key.to_string(),
            PullRequestLink {
                url: parts
                    .as_ref()
                    .map(|p| p.url.clone())
                    .unwrap_or_else(|| key.to_string()),
                repository: parts.as_ref().map(|p| p.repository.clone()),
                number: parts.as_ref().map(|p| p.number),
                reason: reason.to_string(),
            },
        ));
    }
    records.sort_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    records.into_iter().map(|(_, _, link)| link).collect()
}

// ---------------------------------------------------------------------------
// Project run (`protocol/project-run.ts`)
// ---------------------------------------------------------------------------

fn project_run_of(
    run: &Map<String, Value>,
    pull_requests: &[PullRequestReference],
) -> Option<ProjectRun> {
    let id = trimmed_non_empty(run.get("id"))?;
    let mut current = HashMap::<String, PullRequestReference>::new();
    for pr in pull_requests {
        current.insert(pr.repository.to_ascii_lowercase(), pr.clone());
    }

    struct Entry<'a> {
        id: String,
        member: &'a Map<String, Value>,
        order: f64,
        parent: String,
    }

    let mut entries: Vec<Entry<'_>> = run
        .get("members")
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(member_id, raw)| {
                    let member = raw.as_object()?;
                    if member_id.is_empty() || trimmed_non_empty(member.get("path")).is_none() {
                        return None;
                    }
                    let placement = obj_field(member, "placement");
                    let parent =
                        if placement.get("kind").and_then(Value::as_str) == Some("submodule") {
                            trimmed_non_empty(placement.get("parent")).unwrap_or_default()
                        } else {
                            String::new()
                        };
                    Some(Entry {
                        id: member_id.clone(),
                        member,
                        order: member.get("o").and_then(finite_f64).unwrap_or(0.0),
                        parent,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    entries.sort_by(|a, b| a.order.total_cmp(&b.order));

    let known: HashSet<&str> = entries.iter().map(|e| e.id.as_str()).collect();
    let mut children: HashMap<&str, Vec<&Entry<'_>>> = HashMap::new();
    for entry in &entries {
        let parent = if known.contains(entry.parent.as_str()) {
            entry.parent.as_str()
        } else {
            ""
        };
        children.entry(parent).or_default().push(entry);
    }

    fn visit<'a>(
        entry: &Entry<'a>,
        depth: usize,
        children: &HashMap<&str, Vec<&Entry<'a>>>,
        current: &HashMap<String, PullRequestReference>,
        visited: &mut HashSet<String>,
        members: &mut Vec<ProjectRunMember>,
    ) {
        if !visited.insert(entry.id.clone()) {
            return;
        }
        let source = obj_field(entry.member, "src");
        let kind = if source.get("kind").and_then(Value::as_str) == Some("local") {
            "local"
        } else {
            "github"
        };
        let repo_full_name = if kind == "github" {
            trimmed_non_empty(source.get("repoFullName"))
        } else {
            trimmed_non_empty(entry.member.get("repoFullName"))
        };
        let access = trimmed_non_empty(entry.member.get("access"))
            .filter(|a| matches!(a.as_str(), "worktree" | "additional" | "link"));
        let diff_obj = obj_field(entry.member, "diff");
        let add = diff_obj.get("add").and_then(finite_f64).unwrap_or(0.0) as i64;
        let del = diff_obj.get("del").and_then(finite_f64).unwrap_or(0.0) as i64;
        let files = diff_obj.get("files").and_then(|v| {
            let f = finite_f64(v)?;
            (f >= 0.0 && f.fract() == 0.0).then_some(f as i64)
        });
        let diff = if files.is_some() || add != 0 || del != 0 {
            Some(SessionDiff { add, del, files })
        } else {
            None
        };
        let pull_request = repo_full_name
            .as_deref()
            .and_then(|r| current.get(&r.to_ascii_lowercase()))
            .cloned();

        members.push(ProjectRunMember {
            id: entry.id.clone(),
            path: trimmed_non_empty(entry.member.get("path")).unwrap_or_default(),
            kind: kind.to_string(),
            depth,
            submodule: !entry.parent.is_empty(),
            access,
            repo_full_name,
            branch: trimmed_non_empty(entry.member.get("branch")),
            diff,
            dirty: (entry.member.get("dirty") == Some(&Value::Bool(true))).then_some(true),
            unpushed: (entry.member.get("unpushed") == Some(&Value::Bool(true))).then_some(true),
            pull_request,
        });
        if let Some(kids) = children.get(entry.id.as_str()) {
            for child in kids {
                visit(child, depth + 1, children, current, visited, members);
            }
        }
    }

    let mut members = Vec::new();
    let mut visited = HashSet::new();
    if let Some(roots) = children.get("") {
        for root in roots {
            visit(root, 0, &children, &current, &mut visited, &mut members);
        }
    }
    for entry in &entries {
        visit(entry, 0, &children, &current, &mut visited, &mut members);
    }
    Some(ProjectRun {
        id,
        name: trimmed_non_empty(run.get("name")).unwrap_or_default(),
        members,
    })
}

// ---------------------------------------------------------------------------
// Agent usage & subscription quota (`protocol/agent-usage.ts` & `subscription-quota.ts`)
// ---------------------------------------------------------------------------

const COMMON_ACCOUNT_ENV: &[&str] = &[
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "NODE_OPTIONS",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
];

const CLAUDE_ACCOUNT_ENV: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_CUSTOM_HEADERS",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_BEDROCK_BASE_URL",
    "ANTHROPIC_VERTEX_BASE_URL",
    "ANTHROPIC_FOUNDRY_BASE_URL",
    "ANTHROPIC_FOUNDRY_RESOURCE",
    "ANTHROPIC_FOUNDRY_API_KEY",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "AWS_BEARER_TOKEN_BEDROCK",
    "ANTHROPIC_VERTEX_PROJECT_ID",
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
    "CLAUDE_CODE_CUSTOM_OAUTH_URL",
    "CLAUDE_CODE_OAUTH_CLIENT_ID",
    "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
    "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
    "CLAUDE_CODE_HOST_CREDS_FILE",
    "CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR",
    "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
    "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
];

const CODEX_ACCOUNT_ENV: &[&str] = &[
    "CODEX_HOME",
    "CODEX_PATH",
    "CODEX_CONFIG",
    "CODEX_API_KEY",
    "CODEX_ACCESS_TOKEN",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_IDENTITY_TOKEN_FILE",
    "OPENAI_WORKLOAD_IDENTITY_CLIENT_ID",
    "CODEX_REFRESH_TOKEN_URL_OVERRIDE",
    "CODEX_AUTH_CLIENT_ID",
    "LODY_CODEX_API_KEY",
    "LODY_CODEX_PROFILE_CONFIG",
    "MODEL_PROVIDER",
    "DEFAULT_AUTH_REQUEST",
];

const GROK_ACCOUNT_ENV: &[&str] = &[
    "XAI_API_KEY",
    "GROK_PATH",
    "GROK_HOME",
    "GROK_CONFIG",
    "GROK_DEFAULT_MODEL",
    "GROK_WEB_SEARCH_MODEL",
];

pub fn is_subscription_quota_eligible(config: &Map<String, Value>) -> bool {
    if config.get("cliType").and_then(Value::as_str) != Some("builtin") {
        return true;
    }
    let has_brand = config
        .get("brandId")
        .is_some_and(|v| !matches!(v, Value::Null | Value::Bool(false)) && v.as_str() != Some(""));
    let has_magpie = config
        .get("magpieGatewayUrl")
        .is_some_and(|v| !matches!(v, Value::Null | Value::Bool(false)) && v.as_str() != Some(""));
    let api_key_codex = obj_field(config, "codexAuth")
        .get("mode")
        .and_then(Value::as_str)
        == Some("api-key");
    if has_brand || has_magpie || api_key_codex {
        return false;
    }
    let keys: Vec<String> = obj_field(config, "env")
        .keys()
        .map(|k| k.to_ascii_uppercase())
        .collect();
    if keys
        .iter()
        .any(|k| COMMON_ACCOUNT_ENV.contains(&k.as_str()))
    {
        return false;
    }
    match config.get("agentType").and_then(Value::as_str) {
        Some("claude") => !keys
            .iter()
            .any(|k| CLAUDE_ACCOUNT_ENV.contains(&k.as_str())),
        Some("codex") => !keys.iter().any(|k| CODEX_ACCOUNT_ENV.contains(&k.as_str())),
        Some("grok") => !keys.iter().any(|k| GROK_ACCOUNT_ENV.contains(&k.as_str())),
        _ => keys.is_empty(),
    }
}

fn build_quota(
    provider: &str,
    id: &str,
    raw: Option<&Value>,
    agent_config_id: Option<String>,
) -> AgentQuota {
    let value = raw.and_then(Value::as_object).unwrap_or(&EMPTY_MAP);
    let current = value.get("limitId").is_some_and(Value::is_string)
        && !text_obj(obj_field(value, "scope"), "providerId").is_empty();
    let fallback_input;
    let input: &[Value] = if let Some(arr) = value.get("windows").and_then(Value::as_array) {
        arr.as_slice()
    } else {
        let seven_missing = value.get("sevenDay").is_none_or(Value::is_null);
        let five_dur = if provider == "codex" && seven_missing {
            10080
        } else {
            300
        };
        fallback_input = vec![
            serde_json::json!({
                "usedPercent": value.get("fiveHour").cloned().unwrap_or(Value::Null),
                "windowDurationMins": five_dur,
                "resetsAt": value.get("fiveHourResetAt").cloned().unwrap_or(Value::Null),
            }),
            serde_json::json!({
                "usedPercent": value.get("sevenDay").cloned().unwrap_or(Value::Null),
                "windowDurationMins": 10080,
                "resetsAt": value.get("sevenDayResetAt").cloned().unwrap_or(Value::Null),
            }),
        ];
        &fallback_input
    };

    let windows = input
        .iter()
        .filter_map(|raw_window| {
            let w = raw_window.as_object()?;
            let mut percent = w.get("usedPercent").and_then(finite_f64)?;
            if !current && provider == "claude" && (0.0..=1.0).contains(&percent) {
                percent *= 100.0;
            }
            let mut reset = if current {
                w.get("resetsAtEpochSeconds")
            } else {
                w.get("resetsAt")
            }
            .and_then(finite_f64)
            .filter(|n| *n > 0.0);
            if !current
                && let Some(r) = reset
                && r >= 1e12
            {
                reset = Some(r / 1000.0);
            }
            let duration_raw = if current {
                w.get("windowDurationSeconds")
            } else {
                w.get("windowDurationMins")
            }
            .and_then(finite_f64)
            .filter(|n| *n > 0.0);
            let duration = duration_raw
                .map(|d| d * if current { 1.0 } else { 60.0 })
                .filter(|d| d.is_finite() && *d > 0.0);
            Some(UsageWindow {
                label: non_empty(text_obj(w, "label")),
                used_percent: percent.clamp(0.0, 100.0),
                duration,
                resets_at: reset,
            })
        })
        .collect();

    let name = non_empty(text_obj(value, "limitName")).or_else(|| {
        if id == "codex_bengalfox" {
            Some("Codex Spark".to_string())
        } else {
            None
        }
    });
    AgentQuota {
        id: id.to_string(),
        provider: provider.to_string(),
        agent_config_id,
        name,
        windows,
    }
}

pub fn project_agent_usage(rows: &[FlockRow], machine_id: &str) -> AgentUsage {
    let mut configs = Vec::new();
    let mut quotas = Vec::new();
    for row in rows {
        let Some(val) = row.value.as_ref().filter(|v| !v.is_null()) else {
            continue;
        };
        let value = as_obj(val);
        let head = row.key.first().and_then(Value::as_str);
        if head == Some("rateLimit") && (row.key.len() == 3 || row.key.len() == 4) {
            let k1 = text_val(row.key.get(1));
            let k2 = text_val(row.key.get(2));
            if !k1.is_empty() && !k2.is_empty() {
                if row.key.len() == 4 {
                    let k3 = text_val(row.key.get(3));
                    if !k3.is_empty() {
                        quotas.push(build_quota(&k2, &k3, Some(val), Some(k1)));
                    }
                } else {
                    quotas.push(build_quota(&k1, &k2, Some(val), None));
                }
            }
        }
        if head != Some("agentConfig") || row.key.len() != 2 {
            continue;
        }
        let cfg_id = text_obj(value, "id");
        if cfg_id.is_empty()
            || text_val(row.key.get(1)) != cfg_id
            || text_obj(value, "machineId") != machine_id
        {
            continue;
        }
        let provider = text_obj(value, "agentType");
        let rate_limits_available = rows.iter().any(|r| {
            r.key.first().and_then(Value::as_str) == Some("acpCapability")
                && r.key.len() == 2
                && r.key[1].as_str() == Some(cfg_id.as_str())
                && r.value.as_ref().is_some_and(|rv| {
                    obj_field(as_obj(rv), "rateLimits")
                        .get("version")
                        .and_then(finite_f64)
                        == Some(1.0)
                })
        });
        configs.push(AgentUsageConfig {
            id: cfg_id,
            name: text_obj(value, "name"),
            provider,
            eligible: is_subscription_quota_eligible(value),
            rate_limits_available: Some(rate_limits_available),
        });
    }
    AgentUsage { configs, quotas }
}

pub fn legacy_agent_quotas(raw: Option<&Value>) -> Vec<AgentQuota> {
    let Some(obj) = raw.and_then(Value::as_object) else {
        return Vec::new();
    };
    obj.iter()
        .map(|(key, value)| {
            let parts: Vec<&str> = key.split("::").collect();
            if parts.first() == Some(&"provider") && parts.len() == 4 {
                if let (Some(cfg), Some(prov), Some(qid)) = (
                    decode_uri_component_lossy(parts[1]),
                    decode_uri_component_lossy(parts[2]),
                    decode_uri_component_lossy(parts[3]),
                ) {
                    return build_quota(&prov, &qid, Some(value), Some(cfg));
                }
                return build_quota("", "", None, None);
            }
            if let Some((provider, rest)) = key.split_once("::") {
                let qid = if rest.is_empty() { provider } else { rest };
                build_quota(provider, qid, Some(value), None)
            } else {
                build_quota(key, key, Some(value), None)
            }
        })
        .collect()
}

pub fn merge_agent_quotas(legacy: &[AgentQuota], current: &[AgentQuota]) -> Vec<AgentQuota> {
    let providers: HashSet<String> = current
        .iter()
        .map(|q| {
            format!(
                "{}:{}",
                q.agent_config_id.as_deref().unwrap_or(""),
                q.provider
            )
        })
        .collect();
    let mut merged = BTreeMap::<String, AgentQuota>::new();
    for q in legacy {
        let pkey = format!(
            "{}:{}",
            q.agent_config_id.as_deref().unwrap_or(""),
            q.provider
        );
        if !providers.contains(&pkey) || (q.id != q.provider && q.id.starts_with(&q.provider)) {
            let mkey = format!(
                "{}::{}::{}",
                q.agent_config_id.as_deref().unwrap_or(""),
                q.provider,
                q.id
            );
            merged.insert(mkey, q.clone());
        }
    }
    for q in current {
        let mkey = format!(
            "{}::{}::{}",
            q.agent_config_id.as_deref().unwrap_or(""),
            q.provider,
            q.id
        );
        merged.insert(mkey, q.clone());
    }
    let mut out: Vec<AgentQuota> = merged.into_values().collect();
    out.sort_by(|a, b| format!("{}:{}", a.provider, a.id).cmp(&format!("{}:{}", b.provider, b.id)));
    out
}

fn decode_uri_component_lossy(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_digit(bytes[i + 1])?;
            let lo = hex_digit(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_digit(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Loro FractionalIndex & StatusView layout projection
// ---------------------------------------------------------------------------

const FI_TERMINATOR: u8 = 0x80;
const FI_DEFAULT: &str = "80";

fn fi_hex_to_bytes(hex: &str) -> Option<Vec<u8>> {
    if hex.is_empty() || !hex.len().is_multiple_of(2) {
        return None;
    }
    let bytes = hex.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for &[hi_b, lo_b] in bytes.as_chunks::<2>().0 {
        let hi = hex_digit(hi_b)?;
        let lo = hex_digit(lo_b)?;
        out.push((hi << 4) | lo);
    }
    Some(out)
}

fn fi_bytes_to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0F) as usize] as char);
    }
    out
}

/// Returns `true` when `value` is a valid non-zero `@loro-dev/fractional-index` key.
pub fn is_pin_order_key(value: &str) -> bool {
    let Some(bytes) = fi_hex_to_bytes(value) else {
        return false;
    };
    bytes.iter().any(|&b| b != 0)
}

/// Compares two order keys matching `FractionalIndex.compare` (falling back to lexical order).
pub fn compare_fractional_indices(left: &str, right: &str) -> std::cmp::Ordering {
    match (fi_hex_to_bytes(left), fi_hex_to_bytes(right)) {
        (Some(lb), Some(rb)) => lb.cmp(&rb),
        _ => left.cmp(right),
    }
}

fn fi_from_unterminated(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len() + 1);
    out.extend_from_slice(bytes);
    out.push(FI_TERMINATOR);
    out
}

fn fi_new_before_unterminated(bytes: &[u8]) -> Option<Vec<u8>> {
    for (i, &byte) in bytes.iter().enumerate() {
        if byte > FI_TERMINATOR {
            return Some(bytes[..i].to_vec());
        }
        if byte > 0 {
            let mut out = bytes[..=i].to_vec();
            out[i] = byte - 1;
            return Some(out);
        }
    }
    None
}

fn fi_new_after_unterminated(bytes: &[u8]) -> Vec<u8> {
    for (i, &byte) in bytes.iter().enumerate() {
        if byte < FI_TERMINATOR {
            return bytes[..i].to_vec();
        }
        if byte < 0xFF {
            let mut out = bytes[..=i].to_vec();
            out[i] = byte + 1;
            return out;
        }
    }
    bytes.to_vec()
}

fn fi_new_between_at(left: &[u8], right: &[u8], i: usize) -> Vec<u8> {
    let lb = left[i];
    let diff = right[i] - lb;
    if diff > 1 {
        let mut out = left[..=i].to_vec();
        out[i] = lb + (diff / 2);
        return out;
    }
    let mut out = left[..=i].to_vec();
    out.extend_from_slice(&fi_new_after_unterminated(&left[i + 1..]));
    out
}

fn fi_new_between_unterminated(left: &[u8], right: &[u8]) -> Option<Vec<u8>> {
    let min_len = left.len().min(right.len());
    if min_len == 0 {
        return None;
    }
    let shorter_len = min_len - 1;
    for i in 0..shorter_len {
        if right[i] > left[i] {
            return Some(fi_new_between_at(left, right, i));
        }
        if right[i] < left[i] {
            return None;
        }
    }
    let i = shorter_len;
    let split = shorter_len + 1;
    if left.len() < right.len() {
        if right[i] < left[i] {
            return None;
        }
        let suffix = &right[split..];
        if suffix.iter().all(|&b| b == 0) {
            return if left[i] < right[i] {
                Some(fi_new_between_at(left, right, i))
            } else {
                None
            };
        }
        let mut out = right[..split].to_vec();
        out.extend_from_slice(&fi_new_before_unterminated(suffix)?);
        return Some(out);
    }
    if left.len() == right.len() {
        return if left[i] < right[i] {
            Some(fi_new_between_at(left, right, i))
        } else {
            None
        };
    }
    if left[i] >= right[i] {
        return None;
    }
    let mut out = left[..split].to_vec();
    out.extend_from_slice(&fi_new_after_unterminated(&left[split..]));
    Some(out)
}

/// Computes a `@loro-dev/fractional-index` key strictly between optional `lower` and `upper`.
pub fn fractional_index_key_between(lower: Option<&str>, upper: Option<&str>) -> String {
    let lb = lower.filter(|s| !s.is_empty()).and_then(fi_hex_to_bytes);
    let ub = upper.filter(|s| !s.is_empty()).and_then(fi_hex_to_bytes);
    match (lb, ub) {
        (Some(l), Some(u)) => {
            if l >= u {
                fi_bytes_to_hex(&fi_from_unterminated(&fi_new_after_unterminated(&l)))
            } else if let Some(mid) = fi_new_between_unterminated(&l, &u) {
                fi_bytes_to_hex(&fi_from_unterminated(&mid))
            } else {
                fi_bytes_to_hex(&fi_from_unterminated(&fi_new_after_unterminated(&l)))
            }
        }
        (Some(l), None) => fi_bytes_to_hex(&fi_from_unterminated(&fi_new_after_unterminated(&l))),
        (None, Some(u)) => fi_new_before_unterminated(&u)
            .map(|b| fi_bytes_to_hex(&fi_from_unterminated(&b)))
            .unwrap_or_else(|| FI_DEFAULT.to_string()),
        (None, None) => FI_DEFAULT.to_string(),
    }
}

const STATUS_VIEW_IDLE_AFTER_MS: f64 = 7.0 * 86_400_000.0;

#[derive(Debug, Clone)]
struct StatusViewSessionInput {
    id: String,
    title: String,
    last_message_at: Option<f64>,
    unread_message_at: Option<Option<f64>>,
    activity_at: f64,
    last_read_at: Option<f64>,
    is_pinned: bool,
    pin_section_id: Option<String>,
    order_key: Option<String>,
    snoozed_until: Option<f64>,
    settled_at: Option<f64>,
    focus_restored_at: Option<f64>,
    opened_by_id: Option<String>,
    is_working: bool,
    is_waiting_permission: bool,
    can_manage: bool,
    can_prefer: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RawTier {
    Focus,
    Later,
    Settled,
}

fn parse_session_created_ms(raw: &str) -> f64 {
    if let Some(ms) = crate::session::parse_iso8601_epoch_ms(raw) {
        return ms;
    }
    raw.trim()
        .parse::<f64>()
        .ok()
        .filter(|n| n.is_finite())
        .unwrap_or(0.0)
}

fn fallback_status_now_ms(sessions: &[Session]) -> u64 {
    let mut best = 0.0_f64;
    for s in sessions {
        for ts in [
            s.last_message_at.as_ref().and_then(|n| n.as_f64()),
            s.settled_at.as_ref().and_then(|n| n.as_f64()),
            s.snoozed_until.as_ref().and_then(|n| n.as_f64()),
            s.focus_restored_at.as_ref().and_then(|n| n.as_f64()),
            Some(parse_session_created_ms(&s.created_at)),
        ]
        .into_iter()
        .flatten()
        {
            if ts.is_finite() && ts > best {
                best = ts;
            }
        }
    }
    best.max(0.0) as u64
}

const STATUS_VIEW_WOKEN_DURATION_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;

fn expired_snooze_ts(snoozed_until: Option<f64>, now_ms: f64) -> Option<f64> {
    snoozed_until.filter(|u| u.is_finite() && *u <= now_ms)
}

fn status_view_woken_at(
    snoozed_until: Option<f64>,
    focus_restored_at: Option<f64>,
    now_ms: f64,
    last_read_at: Option<f64>,
) -> Option<f64> {
    let woke = expired_snooze_ts(snoozed_until, now_ms)?;
    if now_ms - woke >= STATUS_VIEW_WOKEN_DURATION_MS {
        return None;
    }
    if woke <= focus_restored_at.unwrap_or(0.0) {
        return None;
    }
    if last_read_at
        .filter(|r| r.is_finite())
        .is_some_and(|r| r >= woke)
    {
        return None;
    }
    Some(woke)
}

fn sv_row_activity(session: &StatusViewSessionInput, _now_ms: f64) -> f64 {
    session.activity_at.max(0.0)
}

fn sv_unread(session: &StatusViewSessionInput, _now_ms: f64) -> bool {
    let effective = match session.unread_message_at {
        Some(None) => None,
        Some(Some(ts)) if ts.is_finite() => Some(ts),
        _ => session.last_message_at.filter(|n| n.is_finite()),
    };
    let Some(eff) = effective else {
        return false;
    };
    session
        .last_read_at
        .filter(|n| n.is_finite())
        .is_none_or(|read| eff > read)
}

fn sv_tier(session: &StatusViewSessionInput, now_ms: f64) -> RawTier {
    if session.is_waiting_permission {
        return RawTier::Focus;
    }
    if let Some(until) = session.snoozed_until
        && until.is_finite()
        && until > now_ms
    {
        return RawTier::Later;
    }
    let effective_msg = session
        .activity_at
        .max(0.0)
        .max(expired_snooze_ts(session.snoozed_until, now_ms).unwrap_or(0.0));
    if let Some(settled) = session.settled_at
        && settled.is_finite()
        && settled > 0.0
        && effective_msg <= settled
    {
        return RawTier::Settled;
    }
    RawTier::Focus
}

fn sv_attention_at(session: &StatusViewSessionInput, now_ms: f64) -> f64 {
    session
        .activity_at
        .max(0.0)
        .max(expired_snooze_ts(session.snoozed_until, now_ms).unwrap_or(0.0))
        .max(session.focus_restored_at.unwrap_or(0.0))
}

fn sv_idle(session: &StatusViewSessionInput, now_ms: f64) -> bool {
    if session.is_waiting_permission || session.is_working {
        return false;
    }
    if sv_tier(session, now_ms) != RawTier::Focus {
        return false;
    }
    let at = sv_attention_at(session, now_ms);
    at > 0.0 && (now_ms - at) >= STATUS_VIEW_IDLE_AFTER_MS
}

fn sv_tier_change_at(session: &StatusViewSessionInput, now_ms: f64) -> Option<f64> {
    if let Some(until) = session.snoozed_until
        && until.is_finite()
        && until > now_ms
    {
        return Some(until);
    }
    if sv_tier(session, now_ms) != RawTier::Focus {
        return None;
    }
    let mut next: Option<f64> = None;
    let mut consider = |at: f64| {
        if at.is_finite() && at > now_ms && next.is_none_or(|cur| at < cur) {
            next = Some(at);
        }
    };
    if let Some(woke) = status_view_woken_at(
        session.snoozed_until,
        session.focus_restored_at,
        now_ms,
        session.last_read_at,
    ) {
        consider(woke + STATUS_VIEW_WOKEN_DURATION_MS);
    }
    if !session.is_waiting_permission && !session.is_working {
        let at = sv_attention_at(session, now_ms);
        if at > 0.0 {
            consider(at + STATUS_VIEW_IDLE_AFTER_MS);
        }
    }
    next
}

fn normalize_row_id(val: Option<&str>) -> Option<String> {
    val.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn resolve_logical_parent_id(session: &Session) -> Option<String> {
    match &session.parent_conversation_id {
        Some(None) => None,
        Some(Some(id)) => normalize_row_id(Some(id.as_str()))
            .or_else(|| normalize_row_id(session.opened_by_session_id.as_deref())),
        None => normalize_row_id(session.opened_by_session_id.as_deref()),
    }
}

fn resolve_status_view_parent_id<F>(
    session: &Session,
    by_id: &HashMap<&str, &Session>,
    is_visible: F,
) -> Option<String>
where
    F: Fn(&Session) -> bool,
{
    let mut cursor = resolve_logical_parent_id(session);
    if let Some(ref cid) = cursor
        && session.parent_conversation_id.is_none()
        && !by_id.contains_key(cid.as_str())
    {
        cursor = normalize_row_id(session.opened_by_root_session_id.as_deref()).or(cursor);
    }
    let mut seen = HashSet::new();
    seen.insert(session.id.clone());
    while let Some(cur_id) = cursor {
        if !seen.insert(cur_id.clone()) {
            return None;
        }
        let Some(&ancestor) = by_id.get(cur_id.as_str()) else {
            return Some(cur_id);
        };
        if let Some(owner) = normalize_row_id(ancestor.parent_session_id.as_deref()) {
            cursor = Some(owner);
        } else if is_visible(ancestor) {
            return Some(cur_id);
        } else {
            cursor = resolve_logical_parent_id(ancestor);
        }
    }
    None
}

fn tree_rows(
    ordered: &[&StatusViewSessionInput],
    tier: StatusViewRowTier,
    placements: &Placements<'_>,
    now_ms: f64,
) -> Vec<StatusViewRow> {
    let mut index_by_id = HashMap::new();
    for (idx, item) in ordered.iter().enumerate() {
        index_by_id.entry(item.id.as_str()).or_insert(idx);
    }
    let mut candidates = HashMap::new();
    for item in ordered {
        let mut cursor = normalize_row_id(item.opened_by_id.as_deref());
        let mut topmost_visible = None;
        if cursor.is_some() {
            let mut seen = HashSet::new();
            seen.insert(item.id.clone());
            while let Some(cur) = cursor {
                let Some(&idx) = index_by_id.get(cur.as_str()) else {
                    break;
                };
                if !seen.insert(cur.clone()) {
                    break;
                }
                topmost_visible = Some(cur);
                cursor = normalize_row_id(ordered[idx].opened_by_id.as_deref());
            }
        }
        candidates.insert(item.id.as_str(), topmost_visible);
    }
    let mut opener_by_id = HashMap::new();
    for (id, cand) in &candidates {
        let resolved = cand
            .as_deref()
            .filter(|cid| candidates.get(cid).is_some_and(Option::is_none))
            .map(ToOwned::to_owned);
        opener_by_id.insert(*id, resolved);
    }

    let make_row = |s: &StatusViewSessionInput| {
        let placement = &placements[s.id.as_str()];
        StatusViewRow {
            id: s.id.clone(),
            tier,
            children: Vec::new(),
            activity_at: sv_row_activity(s, now_ms),
            unread: sv_unread(s, now_ms),
            snoozed_until: if tier == StatusViewRowTier::Later {
                placement.owner.snoozed_until
            } else {
                None
            },
            woken: tier == StatusViewRowTier::Focus && sv_woken(s, placement, now_ms),
            idle: matches!(tier, StatusViewRowTier::Focus | StatusViewRowTier::Pinned)
                && sv_idle(&placed_input(s, placement, now_ms), now_ms),
            can_manage: s.can_manage,
            can_prefer: s.can_prefer,
            follows_parent: placement.follows_parent,
            placeholder_parent_id: None,
        }
    };

    let mut children_by_root: HashMap<&str, Vec<StatusViewRow>> = HashMap::new();
    let mut roots: Vec<StatusViewRow> = Vec::new();
    for item in ordered {
        let row = make_row(item);
        if let Some(Some(parent)) = opener_by_id.get(item.id.as_str()) {
            children_by_root
                .entry(parent.as_str())
                .or_default()
                .push(row);
        } else {
            roots.push(row);
        }
    }
    for root in &mut roots {
        if let Some(kids) = children_by_root.remove(root.id.as_str()) {
            root.children = kids;
        }
    }
    roots
}

fn build_status_view_layout_for_scope(
    sessions: &[StatusViewSessionInput],
    sections: &[PinSection],
    sections_loaded: bool,
    can_manage_sections: bool,
    scope_hidden_counts: &BTreeMap<String, usize>,
    now_ms: f64,
) -> StatusViewLayout {
    let placements = resolve_placements(sessions, now_ms);
    let mut pinned_ids = HashSet::new();
    let mut ordered_sections: Vec<&PinSection> = sections.iter().collect();
    ordered_sections.sort_by(|a, b| {
        compare_fractional_indices(&a.order_key, &b.order_key).then_with(|| a.id.cmp(&b.id))
    });
    let known_section_ids: HashSet<&str> = ordered_sections.iter().map(|s| s.id.as_str()).collect();

    type PinnedBucketEntry<'a> = (
        &'a StatusViewSessionInput,
        Option<&'a str>,
        Option<&'a str>,
        f64,
    );
    let mut buckets: HashMap<Option<&str>, Vec<PinnedBucketEntry<'_>>> = HashMap::new();
    buckets.insert(None, Vec::new());
    for sec in &ordered_sections {
        buckets.insert(Some(sec.id.as_str()), Vec::new());
    }

    // Only a row that places itself holds a slot; the rows that follow it nest there.
    let mut followers: HashMap<&str, Vec<&StatusViewSessionInput>> = HashMap::new();
    for s in sessions {
        let placement = &placements[s.id.as_str()];
        let owner = placement.owner;
        let places_itself = owner.id == s.id;
        // A row standing apart from its parent is there to be answered in Focus.
        if (places_itself && placement.follows_parent)
            || !owner.is_pinned
            || placement.tier != RawTier::Focus
        {
            continue;
        }
        let resolved_sec = owner.pin_section_id.as_deref();
        if sections_loaded && resolved_sec.is_some_and(|id| !known_section_ids.contains(id)) {
            continue;
        }
        pinned_ids.insert(s.id.as_str());
        if !places_itself {
            followers.entry(owner.id.as_str()).or_default().push(s);
            continue;
        }
        if !sections_loaded && resolved_sec.is_some() {
            continue;
        }
        let order_key = s.order_key.as_deref().filter(|k| is_pin_order_key(k));
        let recency = sv_row_activity(s, now_ms);
        buckets
            .entry(resolved_sec)
            .or_default()
            .push((s, resolved_sec, order_key, recency));
    }

    let mut hidden: HashMap<Option<&str>, usize> = HashMap::new();
    if sections_loaded {
        for (key, count) in scope_hidden_counts {
            if *count == 0 || (!key.is_empty() && !known_section_ids.contains(key.as_str())) {
                continue;
            }
            let sec_key = if !key.is_empty() && known_section_ids.contains(key.as_str()) {
                Some(key.as_str())
            } else {
                None
            };
            *hidden.entry(sec_key).or_insert(0) += count;
        }
    }

    fn sort_pinned<'a>(
        mut entries: Vec<(&'a StatusViewSessionInput, Option<&str>, Option<&str>, f64)>,
    ) -> Vec<&'a StatusViewSessionInput> {
        entries.sort_by(|a, b| match (a.2, b.2) {
            (Some(lk), Some(rk)) => {
                compare_fractional_indices(lk, rk).then_with(|| a.0.id.cmp(&b.0.id))
            }
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => b.3.total_cmp(&a.3).then_with(|| a.0.id.cmp(&b.0.id)),
        });
        entries.into_iter().map(|e| e.0).collect()
    }

    for group in followers.values_mut() {
        group.sort_by(|a, b| {
            let key =
                |s: &&StatusViewSessionInput| s.order_key.clone().filter(|k| is_pin_order_key(k));
            compare_manual_order((key(a).as_deref(), &a.id), (key(b).as_deref(), &b.id))
        });
    }

    let mut pinned = Vec::with_capacity(ordered_sections.len() + 1);
    let default_items = with_followers(
        &followers,
        sort_pinned(buckets.remove(&None).unwrap_or_default()),
    );
    pinned.push(StatusViewPinnedSection {
        section_id: None,
        name: None,
        rows: tree_rows(
            &default_items,
            StatusViewRowTier::Pinned,
            &placements,
            now_ms,
        ),
        hidden_count: *hidden.get(&None).unwrap_or(&0),
    });
    for sec in &ordered_sections {
        let sec_items = with_followers(
            &followers,
            sort_pinned(buckets.remove(&Some(sec.id.as_str())).unwrap_or_default()),
        );
        pinned.push(StatusViewPinnedSection {
            section_id: Some(sec.id.clone()),
            name: Some(sec.name.clone()),
            rows: tree_rows(&sec_items, StatusViewRowTier::Pinned, &placements, now_ms),
            hidden_count: *hidden.get(&Some(sec.id.as_str())).unwrap_or(&0),
        });
    }

    let mut focus_raw = Vec::new();
    let mut later_raw = Vec::new();
    let mut settled_raw = Vec::new();
    for s in sessions {
        if pinned_ids.contains(s.id.as_str()) {
            continue;
        }
        match placements[s.id.as_str()].tier {
            RawTier::Focus => focus_raw.push(s),
            RawTier::Later => later_raw.push(s),
            RawTier::Settled => settled_raw.push(s),
        }
    }

    focus_raw.sort_by(|a, b| {
        compare_manual_order(
            (placements[a.id.as_str()].order_key, &a.id),
            (placements[b.id.as_str()].order_key, &b.id),
        )
    });

    let later_until = |s: &StatusViewSessionInput| {
        placements[s.id.as_str()]
            .owner
            .snoozed_until
            .unwrap_or(f64::MAX)
    };
    later_raw.sort_by(|a, b| {
        later_until(a)
            .total_cmp(&later_until(b))
            .then_with(|| a.id.cmp(&b.id))
    });
    settled_raw.sort_by(|a, b| {
        b.settled_at
            .unwrap_or(0.0)
            .total_cmp(&a.settled_at.unwrap_or(0.0))
            .then_with(|| sv_row_activity(b, now_ms).total_cmp(&sv_row_activity(a, now_ms)))
            .then_with(|| a.title.cmp(&b.title))
            .then_with(|| a.id.cmp(&b.id))
    });

    let mut next_change_at: Option<f64> = None;
    let mut consider = |at: Option<f64>| {
        if let Some(t) = at
            && t.is_finite()
            && t > now_ms
            && next_change_at.is_none_or(|cur| t < cur)
        {
            next_change_at = Some(t);
        }
    };
    for s in sessions {
        consider(s.snoozed_until);
        if !pinned_ids.contains(s.id.as_str()) {
            let input = placed_input(s, &placements[s.id.as_str()], now_ms);
            consider(sv_tier_change_at(&input, now_ms));
        }
    }

    StatusViewLayout {
        pinned,
        focus: tree_rows(&focus_raw, StatusViewRowTier::Focus, &placements, now_ms),
        later: tree_rows(&later_raw, StatusViewRowTier::Later, &placements, now_ms),
        settled: group_by_placeholder(
            tree_rows(
                &settled_raw,
                StatusViewRowTier::Settled,
                &placements,
                now_ms,
            ),
            sessions,
            &placements,
        ),
        can_manage_sections,
        next_change_at,
    }
}

/// Computes `Catalog.statusView` (`mine`, `team`, `nowMs`, `sectionsLoaded`, `parents`)
/// matching `packages/shared/src/status-view/` and `mobile-status-view.ts`.
pub fn build_catalog_status_view(
    catalog: &Catalog,
    ctx: &StatusViewContext<'_>,
) -> CatalogStatusView {
    let now_ms = ctx.now_ms as f64;
    let sections = catalog.pin_sections.as_deref().unwrap_or(&[]);
    let by_id: HashMap<&str, &Session> = catalog
        .sessions
        .iter()
        .map(|s| (s.id.as_str(), s))
        .collect();
    let is_visible = |s: &Session| s.parent_session_id.is_none() && !s.archived;

    let is_live_status = |st: &str| {
        matches!(
            st,
            "running" | "initializing" | "processing" | "in_progress" | "queued"
        )
    };
    let is_waiting_status = |st: &str, awaiting: Option<&Number>| {
        matches!(st, "requestPermission" | "waiting") || awaiting.is_some()
    };
    let root_of_tab = |start: &Session| -> Option<String> {
        let mut current = start;
        let mut seen = HashSet::new();
        seen.insert(start.id.as_str());
        loop {
            let Some(parent_id) = normalize_row_id(current.parent_session_id.as_deref()) else {
                return Some(current.id.clone());
            };
            let Some(parent) = by_id.get(parent_id.as_str()).copied() else {
                return None;
            };
            if !seen.insert(parent.id.as_str()) {
                return Some(current.id.clone());
            }
            current = parent;
        }
    };
    let mut tab_max_by_owner: HashMap<String, f64> = HashMap::new();
    let mut tab_live_by_owner: HashSet<String> = HashSet::new();
    let mut tab_waiting_by_owner: HashSet<String> = HashSet::new();
    for s in &catalog.sessions {
        if s.archived {
            continue;
        }
        if let Some(owner_id) = normalize_row_id(s.parent_session_id.as_deref()) {
            let msg_at = s
                .last_message_at
                .as_ref()
                .and_then(|n| n.as_f64())
                .unwrap_or_else(|| parse_session_created_ms(&s.created_at));
            let entry = tab_max_by_owner.entry(owner_id).or_insert(0.0);
            if msg_at > *entry {
                *entry = msg_at;
            }
            if s.child_session_placement.as_deref() != Some("side-panel")
                && let Some(root_id) = root_of_tab(s)
                && let Some(owner) = by_id.get(root_id.as_str())
                && is_visible(owner)
                && owner.machine_id == s.machine_id
            {
                let live_banner = crate::session::resolve_session_presence_banner(
                    ctx.presence_entries
                        .iter()
                        .map(|(k, v)| (k.as_str(), Some(v))),
                    &s.id,
                    ctx.now_ms,
                );
                let tab_status = live_banner
                    .as_ref()
                    .map(|b| b.status_type.as_str())
                    .unwrap_or(s.status.as_str());
                let tab_live = is_live_status(tab_status);
                if tab_live {
                    tab_live_by_owner.insert(root_id);
                } else if is_waiting_status(tab_status, s.awaiting_user_since.as_ref()) {
                    tab_waiting_by_owner.insert(root_id);
                }
            }
        }
    }

    let mut parents = BTreeMap::new();
    let mut team_inputs = Vec::new();
    let mut mine_inputs = Vec::new();
    let mut mine_ids = HashSet::new();

    for s in &catalog.sessions {
        if !is_visible(s) {
            continue;
        }
        let parent_id = resolve_status_view_parent_id(s, &by_id, is_visible);
        if let Some(ref pid) = parent_id {
            parents.insert(s.id.clone(), pid.clone());
        }

        let live_banner = crate::session::resolve_session_presence_banner(
            ctx.presence_entries
                .iter()
                .map(|(k, v)| (k.as_str(), Some(v))),
            &s.id,
            ctx.now_ms,
        );
        let eff_status = live_banner
            .as_ref()
            .map(|b| b.status_type.as_str())
            .unwrap_or(s.status.as_str());
        let root_live = is_live_status(eff_status);
        let root_waiting =
            !root_live && is_waiting_status(eff_status, s.awaiting_user_since.as_ref());
        let is_working = root_live || tab_live_by_owner.contains(&s.id);
        let is_waiting_permission =
            !is_working && (root_waiting || tab_waiting_by_owner.contains(&s.id));

        let last_msg = s.last_message_at.as_ref().and_then(|n| n.as_f64());
        let own_base = last_msg.unwrap_or_else(|| parse_session_created_ms(&s.created_at));
        let tab_max = tab_max_by_owner.get(&s.id).copied();
        let activity_at = tab_max.map_or(own_base, |t| own_base.max(t));
        let unread_message_at = match &s.unread_message_at {
            Some(None) => Some(None),
            Some(Some(n)) => Some(n.as_f64()),
            None => None,
        };
        let is_mine = ctx
            .current_user_id
            .is_some_and(|uid| s.user_id.as_deref() == Some(uid));

        let row_input = StatusViewSessionInput {
            id: s.id.clone(),
            title: s.title.clone(),
            last_message_at: last_msg,
            unread_message_at,
            activity_at,
            last_read_at: s.last_read_at.as_ref().and_then(|n| n.as_f64()),
            is_pinned: s.pinned,
            pin_section_id: s.pin_section_id.clone(),
            order_key: s.order_key.clone(),
            snoozed_until: s.snoozed_until.as_ref().and_then(|n| n.as_f64()),
            settled_at: s.settled_at.as_ref().and_then(|n| n.as_f64()),
            focus_restored_at: s.focus_restored_at.as_ref().and_then(|n| n.as_f64()),
            opened_by_id: parent_id,
            is_working,
            is_waiting_permission,
            can_manage: ctx.can_manage_workspace && (is_mine || !s.project_id.contains(":local:")),
            can_prefer: ctx.can_prefer,
        };
        if is_mine {
            mine_ids.insert(s.id.clone());
            mine_inputs.push(row_input.clone());
        }
        team_inputs.push(row_input);
    }

    let can_manage_sections = ctx.can_manage_workspace && ctx.sections_loaded;
    let empty_hidden = BTreeMap::new();
    let team = build_status_view_layout_for_scope(
        &team_inputs,
        sections,
        ctx.sections_loaded,
        can_manage_sections,
        &empty_hidden,
        now_ms,
    );
    let mut scope_hidden_counts: BTreeMap<String, usize> = BTreeMap::new();
    for section in &team.pinned {
        let hidden = section
            .rows
            .iter()
            .flat_map(|row| std::iter::once(row).chain(&row.children))
            .filter(|row| !mine_ids.contains(&row.id))
            .count();
        if hidden > 0 {
            scope_hidden_counts.insert(section.section_id.clone().unwrap_or_default(), hidden);
        }
    }
    let mine = build_status_view_layout_for_scope(
        &mine_inputs,
        sections,
        ctx.sections_loaded,
        can_manage_sections,
        &scope_hidden_counts,
        now_ms,
    );

    CatalogStatusView {
        mine,
        team,
        now_ms,
        sections_loaded: ctx.sections_loaded,
        parents: Some(parents),
    }
}

/// Whether `session_id` appears in `layout` (as a root or nested child row).
pub fn status_view_layout_contains(layout: &StatusViewLayout, session_id: &str) -> bool {
    status_view_layout_row(layout, session_id).is_some()
}

/// The row of `session_id` in `layout`, as a root or a nested child.
pub fn status_view_layout_row<'a>(
    layout: &'a StatusViewLayout,
    session_id: &str,
) -> Option<&'a StatusViewRow> {
    layout
        .pinned
        .iter()
        .flat_map(|section| &section.rows)
        .chain(&layout.focus)
        .chain(&layout.later)
        .chain(&layout.settled)
        .flat_map(|row| std::iter::once(row).chain(&row.children))
        .find(|row| row.id == session_id)
}

/// Visible sub-conversation row ids rendered under `session_id` in the same
/// Status view partition (same Focus / Later / Settled tier, or same Pinned
/// section). A nested row has none of its own.
pub fn status_view_visible_child_ids(layout: &StatusViewLayout, session_id: &str) -> Vec<String> {
    let mut lists: Vec<&[StatusViewRow]> = Vec::with_capacity(layout.pinned.len() + 3);
    for section in &layout.pinned {
        lists.push(&section.rows);
    }
    lists.push(&layout.focus);
    lists.push(&layout.later);
    lists.push(&layout.settled);
    for rows in lists {
        for row in rows {
            if row.id == session_id {
                return row.children.iter().map(|child| child.id.clone()).collect();
            }
            if row.children.iter().any(|child| child.id == session_id) {
                return Vec::new();
            }
        }
    }
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn simulator_and_emulator_capabilities_never_project_available_in_rust() {
        let meta_rows = vec![
            FlockRow {
                key: vec![json!("e"), json!("machine-mac")],
                value: Some(json!(true)),
            },
            FlockRow {
                key: vec![json!("m"), json!("machine-mac")],
                value: Some(json!({
                    "name": "Mac",
                    "os": "darwin",
                    "protocolCapabilities": {
                        "iosSimulator": 1,
                        "androidEmulator": 1,
                    }
                })),
            },
        ];
        let cat = project_rows(&meta_rows, "meta", &CatalogLabels::default());
        assert_ne!(
            cat.machine_simulators
                .as_ref()
                .and_then(|m| m.get("machine-mac"))
                .map(String::as_str),
            Some("available"),
            "machine_simulators must not project available before Rust supports iosSimulatorControl"
        );
        assert_ne!(
            cat.machine_emulators
                .as_ref()
                .and_then(|m| m.get("machine-mac"))
                .map(String::as_str),
            Some("available"),
            "machine_emulators must not project available before Rust supports androidEmulatorControl"
        );
    }

    #[test]
    fn status_view_matches_shared_layout_golden_vectors() {
        let raw =
            include_str!("../../../../../packages/shared/src/status-view/vectors/layout.json");
        let parsed: Value = serde_json::from_str(raw).expect("parse layout.json");
        let cases = parsed["cases"].as_array().expect("cases array");
        assert!(!cases.is_empty());

        for case in cases {
            let name = case["name"].as_str().unwrap_or("<unnamed>");
            let input = &case["input"];
            let sections: Vec<PinSection> = input
                .get("sections")
                .cloned()
                .map(|v| serde_json::from_value(v).expect("sections"))
                .unwrap_or_default();
            let sections_loaded = input["sectionsLoaded"].as_bool().unwrap_or(true);
            let can_manage_sections = input["canManageSections"].as_bool().unwrap_or(false);
            let now_ms = input["nowMs"].as_f64().expect("nowMs");
            let scope_hidden_counts: BTreeMap<String, usize> = input
                .get("scopeHiddenCounts")
                .and_then(|v| v.as_object())
                .map(|obj| {
                    obj.iter()
                        .filter_map(|(k, v)| v.as_u64().map(|n| (k.clone(), n as usize)))
                        .collect()
                })
                .unwrap_or_default();
            let sessions: Vec<StatusViewSessionInput> = input["sessions"]
                .as_array()
                .expect("sessions array")
                .iter()
                .map(|s| {
                    let last_message_at = s.get("lastMessageAt").and_then(|v| v.as_f64());
                    let unread_message_at = match s.get("unreadMessageAt") {
                        Some(Value::Null) => Some(None),
                        Some(v) => Some(v.as_f64()),
                        None => None,
                    };
                    let activity_at = s
                        .get("activityAt")
                        .and_then(|v| v.as_f64())
                        .or(last_message_at)
                        .unwrap_or(0.0);
                    StatusViewSessionInput {
                        id: s["id"].as_str().expect("id").to_string(),
                        title: s
                            .get("title")
                            .and_then(|v| v.as_str())
                            .unwrap_or_default()
                            .to_string(),
                        last_message_at,
                        unread_message_at,
                        activity_at,
                        last_read_at: s.get("lastReadAt").and_then(|v| v.as_f64()),
                        is_pinned: s.get("isPinned").and_then(|v| v.as_bool()).unwrap_or(false),
                        pin_section_id: s
                            .get("pinSectionId")
                            .and_then(|v| v.as_str())
                            .map(str::to_string),
                        order_key: s
                            .get("orderKey")
                            .and_then(|v| v.as_str())
                            .map(str::to_string),
                        snoozed_until: s.get("snoozedUntil").and_then(|v| v.as_f64()),
                        settled_at: s.get("settledAt").and_then(|v| v.as_f64()),
                        focus_restored_at: s.get("focusRestoredAt").and_then(|v| v.as_f64()),
                        opened_by_id: s
                            .get("openedById")
                            .and_then(|v| v.as_str())
                            .map(str::to_string),
                        is_working: s
                            .get("isWorking")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false),
                        is_waiting_permission: s
                            .get("isWaitingPermission")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false),
                        can_manage: s
                            .get("canManage")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false),
                        can_prefer: s
                            .get("canPrefer")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false),
                    }
                })
                .collect();
            let actual = build_status_view_layout_for_scope(
                &sessions,
                &sections,
                sections_loaded,
                can_manage_sections,
                &scope_hidden_counts,
                now_ms,
            );
            let actual_json = serde_json::to_value(&actual).expect("serialize layout");
            let expected = &case["expected"];
            fn normalize_json_numbers(value: Value) -> Value {
                match value {
                    Value::Number(n) => {
                        if let Some(f) = n.as_f64()
                            && f.is_finite()
                            && f.fract() == 0.0
                            && f >= i64::MIN as f64
                            && f <= i64::MAX as f64
                        {
                            Value::Number(Number::from(f as i64))
                        } else {
                            Value::Number(n)
                        }
                    }
                    Value::Array(items) => {
                        Value::Array(items.into_iter().map(normalize_json_numbers).collect())
                    }
                    Value::Object(map) => Value::Object(
                        map.into_iter()
                            .map(|(k, v)| (k, normalize_json_numbers(v)))
                            .collect(),
                    ),
                    other => other,
                }
            }
            assert_eq!(
                normalize_json_numbers(actual_json),
                normalize_json_numbers(expected.clone()),
                "layout golden vector mismatch for case '{name}'"
            );
        }
    }

    #[test]
    fn status_view_rolls_up_tab_activity_and_scope_hidden_counts() {
        let make = |id: &str, user_id: Option<&str>, status: &str| -> Session {
            serde_json::from_value(json!({
                "id": id,
                "cliType": "builtin",
                "agentType": "claude",
                "resume": "r",
                "machineId": "m1",
                "title": id,
                "status": status,
                "archived": false,
                "pinned": false,
                "userId": user_id,
                "projectId": "m1:repo:a",
                "createdAt": "2026-11-01T00:00:00Z"
            }))
            .expect("session fixture")
        };
        let mut root_waiting = make("root-wait", Some("alice"), "idle");
        let mut tab_wait = make("tab-wait", Some("alice"), "idle");
        tab_wait.parent_session_id = Some("root-wait".to_string());
        tab_wait.awaiting_user_since = Some(Number::from(5_000));
        tab_wait.created_at = "2026-11-02T00:00:00Z".to_string();
        root_waiting.snoozed_until = Some(Number::from(99_999_999_999_999i64));

        let mut root_working = make("root-work", Some("alice"), "processing");
        root_working.last_message_at = None;
        let mut tab_newer = make("tab-newer", Some("alice"), "queued");
        tab_newer.parent_session_id = Some("root-work".to_string());
        tab_newer.last_message_at = Some(Number::from(2_000));

        let mut bob_pin = make("bob-pin", Some("bob"), "idle");
        bob_pin.pinned = true;
        let mut alice_follow = make("alice-follow", Some("alice"), "idle");
        alice_follow.opened_by_session_id = Some("bob-pin".to_string());
        let mut bob_follow = make("bob-follow", Some("bob"), "idle");
        bob_follow.opened_by_session_id = Some("bob-pin".to_string());
        let no_owner = make("no-owner", None, "idle");

        let catalog = Catalog {
            sessions: vec![
                root_waiting,
                tab_wait,
                root_working,
                tab_newer,
                bob_pin,
                alice_follow,
                bob_follow,
                no_owner,
            ],
            ..Catalog::default()
        };
        let view = build_catalog_status_view(
            &catalog,
            &StatusViewContext {
                now_ms: 1_800_000_000_000,
                current_user_id: Some("alice"),
                sections_loaded: true,
                can_manage_workspace: true,
                can_prefer: true,
                presence_entries: &[],
            },
        );
        // Tab awaiting_user_since promotes snoozed root to Focus.
        assert!(view.team.focus.iter().any(|r| r.id == "root-wait"));
        // "processing" counts as working and tab max combines with root createdAt fallback.
        let work_row = view
            .team
            .focus
            .iter()
            .find(|r| r.id == "root-work")
            .unwrap();
        assert!(work_row.activity_at > 2_000.0);
        // Missing userId is NOT mine.
        assert!(!view.mine.focus.iter().any(|r| r.id == "no-owner"));
        // scopeHiddenCounts counts bob-pin and bob-follow from resolved team layout.
        assert_eq!(view.mine.pinned.first().map(|s| s.hidden_count), Some(2));
    }
}
