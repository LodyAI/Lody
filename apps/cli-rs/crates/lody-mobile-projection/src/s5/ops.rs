use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::catalog::{
    Catalog, PinSection, Session, StatusViewContext, StatusViewRowTier, build_catalog_status_view,
    compare_fractional_indices, fractional_index_key_between, is_pin_order_key,
    status_view_layout_contains, status_view_layout_row, status_view_visible_child_ids,
};

// ---------------------------------------------------------------------------
// Collaboration & Discovery contracts
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParentConversationCandidatesParams {
    pub workspace_id: String,
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParentConversationCandidatesResult {
    pub ids: Vec<String>,
}

fn non_empty_id(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|s| !s.is_empty())
}

fn root_conversation_id<'a>(
    session_id: &'a str,
    by_id: &HashMap<&'a str, &'a Session>,
) -> Option<&'a str> {
    let mut current = session_id;
    let mut seen = HashSet::new();
    while seen.insert(current) {
        let session = by_id.get(current)?;
        let Some(owner) = non_empty_id(session.parent_session_id.as_deref()) else {
            return Some(session.id.as_str());
        };
        current = owner;
    }
    None
}

fn logical_parent_row_id<'a>(
    session: &'a Session,
    by_id: &HashMap<&'a str, &'a Session>,
) -> Option<&'a str> {
    if let Some(ref explicit) = session.parent_conversation_id {
        return non_empty_id(explicit.as_deref());
    }
    if let Some(opener) = non_empty_id(session.opened_by_session_id.as_deref())
        && by_id.contains_key(opener)
    {
        return Some(opener);
    }
    non_empty_id(session.opened_by_root_session_id.as_deref())
}

/// Computes open root conversation IDs that can legally become `session_id`'s parent
/// without creating self-references or cycles (matching `parentConversationCandidates` in `session-parent.ts`).
pub fn compute_parent_conversation_candidates(
    session_id: &str,
    sessions: &[Session],
) -> Vec<String> {
    let by_id: HashMap<&str, &Session> = sessions.iter().map(|s| (s.id.as_str(), s)).collect();
    let Some(target) = by_id.get(session_id) else {
        return Vec::new();
    };
    if target.archived || non_empty_id(target.parent_session_id.as_deref()).is_some() {
        return Vec::new();
    }

    let mut children_by_root: HashMap<&str, Vec<&str>> = HashMap::new();
    for s in sessions {
        let Some(parent) = logical_parent_row_id(s, &by_id) else {
            continue;
        };
        let parent_root = root_conversation_id(parent, &by_id).unwrap_or(parent);
        let child_root = root_conversation_id(s.id.as_str(), &by_id).unwrap_or(s.id.as_str());
        children_by_root
            .entry(parent_root)
            .or_default()
            .push(child_root);
    }

    let mut excluded: HashSet<&str> = HashSet::from([session_id]);
    let mut frontier = vec![session_id];
    while let Some(root) = frontier.pop() {
        if let Some(children) = children_by_root.get(root) {
            for &child in children {
                if excluded.insert(child) {
                    frontier.push(child);
                }
            }
        }
    }

    sessions
        .iter()
        .filter(|s| {
            !s.archived
                && non_empty_id(s.parent_session_id.as_deref()).is_none()
                && !excluded.contains(s.id.as_str())
        })
        .map(|s| s.id.clone())
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MentionCatalogCategory {
    File,
    Skill,
    Session,
    Role,
    Issue,
    Pr,
    Cmd,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MentionCatalogParams {
    pub workspace_id: String,
    pub user_id: String,
    pub category: MentionCatalogCategory,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_config_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_type: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MentionCatalogItemKind {
    File,
    Skill,
    Session,
    Role,
    Issue,
    Pr,
    Cmd,
    Directory,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MentionCatalogItem {
    pub path: String,
    pub name: String,
    pub kind: MentionCatalogItemKind,
    pub subtitle: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub insert_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emoji: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MentionCatalog {
    pub items: Vec<MentionCatalogItem>,
    pub truncated: bool,
    pub incomplete: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PromptShortcutProject {
    Github { repository: String },
    Local { id: String, machine_id: String },
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptShortcutScope {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<PromptShortcutProject>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_key: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PromptShortcutSkillSource {
    Project,
    Global,
    System,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PromptShortcutTarget {
    File {
        project: PromptShortcutProject,
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        directory: Option<bool>,
    },
    Skill {
        source: PromptShortcutSkillSource,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project: Option<PromptShortcutProject>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        machine_id: Option<String>,
        path: String,
        #[serde(rename = "compatibleProviders")]
        compatible_providers: Vec<String>,
    },
    AgentRole {
        #[serde(rename = "agentRoleId")]
        agent_role_id: String,
    },
    Issue {
        repository: String,
        number: i64,
    },
    PullRequest {
        repository: String,
        number: i64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptShortcutMention {
    pub start: i64,
    pub end: i64,
    pub label: String,
    pub target: PromptShortcutTarget,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptShortcut {
    pub v: i64,
    pub id: String,
    pub workspace_id: String,
    pub owner_user_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emoji: Option<String>,
    pub slug: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub scope: PromptShortcutScope,
    pub revision: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub prompt: String,
    #[serde(default)]
    pub mentions: Vec<PromptShortcutMention>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptShortcutIndexEntry {
    pub v: i64,
    pub id: String,
    pub workspace_id: String,
    pub owner_user_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emoji: Option<String>,
    pub slug: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub scope: PromptShortcutScope,
    pub revision: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub body_doc_id: String,
    #[serde(default)]
    pub dependency_summary: Vec<PromptShortcutTarget>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum PromptShortcutsParams {
    List {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "userId")]
        user_id: String,
        #[serde(default)]
        fresh: Option<bool>,
    },
    Read {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "userId")]
        user_id: String,
        entry: PromptShortcutIndexEntry,
    },
    Select {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "userId")]
        user_id: String,
        id: String,
    },
    Save {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "userId")]
        user_id: String,
        #[serde(default)]
        entry: Option<PromptShortcutIndexEntry>,
        value: Box<PromptShortcut>,
        #[serde(rename = "bodyDocId")]
        body_doc_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum PromptShortcutsResult {
    List {
        entries: Vec<PromptShortcutIndexEntry>,
    },
    Read {
        shortcut: PromptShortcut,
    },
    Save {
        entry: PromptShortcutIndexEntry,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationMarkdownParams {
    pub workspace_id: String,
    pub session_id: String,
    #[serde(default)]
    pub participants: BTreeMap<String, String>,
    pub incomplete_notice: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub through_message_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum ConversationMarkdownResult {
    Empty {},
    Ready {
        markdown: String,
        #[serde(rename = "estimatedTokens")]
        estimated_tokens: f64,
        #[serde(rename = "overBudget")]
        over_budget: bool,
        #[serde(rename = "toolCallsCollapsed")]
        tool_calls_collapsed: bool,
        #[serde(rename = "thinkingTruncated")]
        thinking_truncated: bool,
        #[serde(rename = "terminalTrimmed")]
        terminal_trimmed: bool,
        #[serde(rename = "toolResultsTruncated")]
        tool_results_truncated: f64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationShareMessagesParams {
    pub workspace_id: String,
    pub session_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConversationShareMessageRole {
    User,
    Assistant,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationShareReference {
    pub start: i64,
    pub end: i64,
    pub kind: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mark: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quote: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationShareMessage {
    pub id: String,
    pub role: ConversationShareMessageRole,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub references: Option<Vec<ConversationShareReference>>,
    pub estimated_tokens: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_turn_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum ConversationShareMessagesResult {
    Empty {},
    Ready {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(rename = "createdAt", default, skip_serializing_if = "Option::is_none")]
        created_at: Option<String>,
        #[serde(rename = "cliType", default, skip_serializing_if = "Option::is_none")]
        cli_type: Option<String>,
        #[serde(rename = "agentType", default, skip_serializing_if = "Option::is_none")]
        agent_type: Option<String>,
        #[serde(rename = "agentName", default, skip_serializing_if = "Option::is_none")]
        agent_name: Option<String>,
        messages: Vec<ConversationShareMessage>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionSharingAction {
    Read,
    Publish,
    Reset,
    Revoke,
    Discard,
    Close,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSharingParams {
    pub workspace_id: String,
    pub session_id: String,
    pub editor_id: String,
    pub action: SessionSharingAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub omission_text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSharingCandidateItem {
    pub id: String,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
pub enum SessionSharingResult {
    Closed {},
    State {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        entry: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        url: Option<String>,
        candidates: Vec<SessionSharingCandidateItem>,
        selected: Vec<String>,
        pending: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum SessionAutomationCommand {
    List {},
    Settings {},
    Configure { settings: Value },
    Cancel { id: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionAutomationParams {
    pub workspace_id: String,
    pub session_id: String,
    pub user_id: String,
    pub command: SessionAutomationCommand,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionPreviewAction {
    Create,
    Status,
    Revoke,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPreviewParams {
    pub session_id: String,
    pub user_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<SessionPreviewAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restart: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_process: Option<bool>,
    /// Loopback target the user chose; defaults to the session doc's preview target.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionWorkspacePathParams {
    pub workspace_id: String,
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionWorkspacePathResult {
    #[serde(default)]
    pub path: Option<String>,
}

/// Pure port of `resolveSessionWorkspacePath` in `packages/cloud-runtime/src/protocol/session-workspace-path.ts`.
pub fn resolve_session_workspace_path(
    session_id: &str,
    owner_session_id: Option<&str>,
    is_worktree: bool,
    dotlody_path: Option<&str>,
    local_project_root_path: Option<&str>,
    repo_full_name: Option<&str>,
    legacy_workspace_path: Option<&str>,
) -> Option<String> {
    if is_worktree && let Some(root) = non_empty_id(dotlody_path) {
        let trimmed = root.trim_end_matches('/');
        let owner = non_empty_id(owner_session_id).unwrap_or(session_id);
        return Some(format!("{trimmed}/worktrees/{owner}"));
    }
    if let Some(local_root) = non_empty_id(local_project_root_path) {
        return Some(local_root.to_string());
    }
    if let Some(repo) = non_empty_id(repo_full_name)
        && let Some(root) = non_empty_id(dotlody_path)
    {
        let trimmed = root.trim_end_matches('/');
        return Some(format!("{trimmed}/repos/{repo}"));
    }
    non_empty_id(legacy_workspace_path).map(ToOwned::to_owned)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlinkPullRequestParams {
    pub workspace_id: String,
    pub session_id: String,
    pub url: String,
}

// ---------------------------------------------------------------------------
// Settings, Schedules, Snooze & StatusView contracts
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchedulesParams {
    pub workspace_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleDetailParams {
    pub workspace_id: String,
    pub schedule_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleCommandAction {
    Create,
    Edit,
    Pause,
    Resume,
    Run,
    Delete,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleCommandParams {
    pub workspace_id: String,
    pub action: ScheduleCommandAction,
    pub schedule_id: String,
    pub request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleCommandResult {
    pub schedule_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum MachineSettingsParams {
    List {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "userId")]
        user_id: String,
    },
    Rename {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "userId")]
        user_id: String,
        #[serde(rename = "machineId")]
        machine_id: String,
        #[serde(rename = "expectedName")]
        expected_name: String,
        name: String,
    },
    Remove {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "userId")]
        user_id: String,
        #[serde(rename = "machineId")]
        machine_id: String,
        #[serde(rename = "allowAdmin", default)]
        allow_admin: Option<bool>,
    },
    Ping {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "userId")]
        user_id: String,
        #[serde(rename = "machineId")]
        machine_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum ProjectSettingsParams {
    GetWorktree {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "userId")]
        user_id: String,
        #[serde(rename = "machineId")]
        machine_id: String,
        #[serde(rename = "localProjectId")]
        local_project_id: String,
    },
    SetWorktree {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "userId")]
        user_id: String,
        #[serde(rename = "machineId")]
        machine_id: String,
        #[serde(rename = "localProjectId")]
        local_project_id: String,
        phase: String,
        config: Value,
    },
    GetDefaultMcp {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "userId")]
        user_id: String,
        #[serde(rename = "projectKind")]
        project_kind: String,
        #[serde(rename = "machineId", default)]
        machine_id: Option<String>,
        #[serde(rename = "localProjectId", default)]
        local_project_id: Option<String>,
        #[serde(rename = "repoFullName", default)]
        repo_full_name: Option<String>,
    },
    SetDefaultMcp {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "userId")]
        user_id: String,
        #[serde(rename = "projectKind")]
        project_kind: String,
        #[serde(rename = "machineId", default)]
        machine_id: Option<String>,
        #[serde(rename = "localProjectId", default)]
        local_project_id: Option<String>,
        #[serde(rename = "repoFullName", default)]
        repo_full_name: Option<String>,
        #[serde(rename = "serverIds")]
        server_ids: Vec<String>,
    },
    GetHistory {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "userId")]
        user_id: String,
        #[serde(rename = "machineId")]
        machine_id: String,
        #[serde(rename = "localProjectId")]
        local_project_id: String,
    },
    SyncHistory {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "userId")]
        user_id: String,
        #[serde(rename = "machineId")]
        machine_id: String,
        #[serde(rename = "localProjectId")]
        local_project_id: String,
        provider: Value,
    },
    ImportHistory {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "userId")]
        user_id: String,
        #[serde(rename = "machineId")]
        machine_id: String,
        #[serde(rename = "localProjectId")]
        local_project_id: String,
        provider: Value,
        #[serde(rename = "acpSessionIds")]
        acp_session_ids: Vec<String>,
    },
    ResolveHistoryConflict {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "userId")]
        user_id: String,
        #[serde(rename = "machineId")]
        machine_id: String,
        #[serde(rename = "localProjectId")]
        local_project_id: String,
        provider: Value,
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "acpSessionId")]
        acp_session_id: String,
    },
    DeleteLocalProject {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "userId")]
        user_id: String,
        #[serde(rename = "machineId")]
        machine_id: String,
        #[serde(rename = "localProjectId")]
        local_project_id: String,
        #[serde(rename = "projectName", default)]
        project_name: Option<String>,
        #[serde(rename = "originalRootPath", default)]
        original_root_path: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteSettingKind {
    Machine,
    Agent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSetting {
    pub kind: RemoteSettingKind,
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_only: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSettingsEdit {
    pub item: RemoteSetting,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSettingsParams {
    pub workspace_id: String,
    pub user_id: String,
    pub kind: RemoteSettingKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edit: Option<RemoteSettingsEdit>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSettingsResult {
    pub settings: Vec<RemoteSetting>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SnoozePresetId {
    OneHour,
    LaterToday,
    TomorrowMorning,
    NextWeek,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnoozePreset {
    pub id: SnoozePresetId,
    pub until: f64,
    pub countdown: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnoozePresetsResult {
    pub now_ms: f64,
    pub presets: Vec<SnoozePreset>,
}

/// Pure UTC calendar snooze presets helper matching `snoozePresets` (`oneHour`,
/// `laterToday`, `tomorrowMorning`, `nextWeek`).
pub fn build_snooze_presets(now_ms: i64) -> SnoozePresetsResult {
    let one_hour = now_ms + 3_600_000;
    let day_ms: i64 = 86_400_000;
    let day_start = now_ms.div_euclid(day_ms) * day_ms;
    let later_today_target = day_start + 18 * 3_600_000;
    let later_today = if later_today_target > now_ms + 1_800_000 {
        later_today_target
    } else {
        day_start + 21 * 3_600_000
    };
    let tomorrow_morning = day_start + day_ms + 9 * 3_600_000;
    // Thursday = Unix epoch (1970-01-01 = day_index 0). Monday offset from Thursday is +4 mod 7.
    let day_index = now_ms.div_euclid(day_ms);
    let weekday_thu0 = day_index.rem_euclid(7); // 0=Thu, 1=Fri, 2=Sat, 3=Sun, 4=Mon, 5=Tue, 6=Wed
    let days_until_monday = match (4 - weekday_thu0).rem_euclid(7) {
        0 => 7,
        d => d,
    };
    let next_week = (day_index + days_until_monday) * day_ms + 9 * 3_600_000;

    let format_countdown = |until: i64| -> String {
        let mins = ((until - now_ms).max(0) + 59_999) / 60_000;
        if mins < 60 {
            format!("{mins}m")
        } else if mins < 1440 {
            let h = mins / 60;
            let m = mins % 60;
            if m == 0 {
                format!("{h}h")
            } else {
                format!("{h}h {m}m")
            }
        } else {
            let d = mins / 1440;
            format!("{d}d")
        }
    };

    SnoozePresetsResult {
        now_ms: now_ms as f64,
        presets: vec![
            SnoozePreset {
                id: SnoozePresetId::OneHour,
                until: one_hour as f64,
                countdown: format_countdown(one_hour),
            },
            SnoozePreset {
                id: SnoozePresetId::LaterToday,
                until: later_today as f64,
                countdown: format_countdown(later_today),
            },
            SnoozePreset {
                id: SnoozePresetId::TomorrowMorning,
                until: tomorrow_morning as f64,
                countdown: format_countdown(tomorrow_morning),
            },
            SnoozePreset {
                id: SnoozePresetId::NextWeek,
                until: next_week as f64,
                countdown: format_countdown(next_week),
            },
        ],
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "area", rename_all = "camelCase")]
pub enum StatusViewMoveTarget {
    Focus {},
    Pinned {
        #[serde(rename = "sectionId", default)]
        section_id: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum StatusViewCommand {
    Snooze {
        #[serde(rename = "sessionId")]
        session_id: String,
        until: f64,
        #[serde(rename = "includeOpened")]
        include_opened: bool,
    },
    Settle {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "includeOpened")]
        include_opened: bool,
    },
    MoveToFocus {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "includeOpened")]
        include_opened: bool,
    },
    SetPinned {
        #[serde(rename = "sessionId")]
        session_id: String,
        pinned: bool,
    },
    Move {
        #[serde(rename = "sessionId")]
        session_id: String,
        to: StatusViewMoveTarget,
        #[serde(rename = "beforeId", default)]
        before_id: Option<String>,
    },
    CreateSection {
        #[serde(rename = "sectionId")]
        section_id: String,
        name: String,
    },
    RenameSection {
        #[serde(rename = "sectionId")]
        section_id: String,
        name: String,
    },
    DeleteSection {
        #[serde(rename = "sectionId")]
        section_id: String,
    },
    MoveSection {
        #[serde(rename = "sectionId")]
        section_id: String,
        #[serde(rename = "beforeId", default)]
        before_id: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StatusViewCommandScope {
    Mine,
    Team,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusViewCommandParams {
    pub workspace_id: String,
    pub command: StatusViewCommand,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<StatusViewCommandScope>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum PlannedStatusViewWrite {
    MetaField {
        session_id: String,
        field: String,
        value: Value,
    },
    WorkspacePinSection {
        section_id: String,
        value: Option<Value>,
    },
}

/// Computes an order key midway between `prev` and `next` (matching fractional ordering).
pub fn order_key_between(prev: Option<&str>, next: Option<&str>) -> String {
    let p = prev.map(str::trim).filter(|s| !s.is_empty());
    let n = next.map(str::trim).filter(|s| !s.is_empty());

    // Handle explicit all-zero lower bound edge case (`None, Some("0000")`) cleanly:
    // any valid key strictly `< "0000"` in ASCII must start below `'0'` (`'/'`).
    if p.is_none()
        && let Some(right) = n
        && right.bytes().all(|b| b == b'0')
    {
        return "/".to_string();
    }

    let valid_hex_or_none = |v: Option<&str>| match v {
        None => true,
        Some(s) => is_pin_order_key(s),
    };
    if valid_hex_or_none(p) && valid_hex_or_none(n) {
        return fractional_index_key_between(p, n);
    }

    // Fallback for legacy non-hex keys (e.g. `"k..."` or mixed bounds) so result always
    // satisfies `prev < key < next` lexicographically when `prev < next`.
    let lb = p.map(|s| s.as_bytes()).unwrap_or(&[]);
    let rb = n.map(|s| s.as_bytes()).unwrap_or(b"~");
    if !lb.is_empty() && lb >= rb {
        let mut out = lb.to_vec();
        out.push(b'm');
        return String::from_utf8_lossy(&out).into_owned();
    }
    let mut mid = Vec::with_capacity(lb.len().max(rb.len()) + 1);
    let max_len = lb.len().max(rb.len());
    for i in 0..max_len {
        let lo = *lb.get(i).unwrap_or(&b'0');
        let hi = *rb.get(i).unwrap_or(&b'z');
        if lo == hi {
            mid.push(lo);
            continue;
        }
        if lo < hi {
            if hi - lo > 1 {
                mid.push(lo + (hi - lo) / 2);
                return String::from_utf8_lossy(&mid).into_owned();
            }
            mid.push(lo);
            let next_lo = *lb.get(i + 1).unwrap_or(&b'0');
            if next_lo < b'm' {
                mid.push(b'm');
            } else if next_lo < b'z' {
                mid.push(next_lo + 1);
            } else {
                mid.push(b'z');
                mid.push(b'm');
            }
            return String::from_utf8_lossy(&mid).into_owned();
        }
        break;
    }
    let mut out = lb.to_vec();
    out.push(b'm');
    String::from_utf8_lossy(&out).into_owned()
}

/// Keys that put `session_id` at `to_index` of `peers`, by session id. Mirrors
/// `planManualOrderMove`: unkeyed peers above the slot get keys, and peers below
/// it are written only when they share the key above, which leaves no room.
fn plan_manual_order_move(
    peers: &[(&str, Option<String>)],
    session_id: &str,
    to_index: usize,
) -> HashMap<String, String> {
    let (above, below) = peers.split_at(to_index.min(peers.len()));
    let mut keys = HashMap::new();
    let mut lower: Option<String> = None;
    for (id, key) in above {
        if key.is_some() {
            lower.clone_from(key);
        } else {
            let next = fractional_index_key_between(lower.as_deref(), None);
            keys.insert((*id).to_string(), next.clone());
            lower = Some(next);
        }
    }
    let tied = match &lower {
        Some(_) => below.iter().take_while(|peer| peer.1 == lower).count(),
        None => 0,
    };
    let upper = below.get(tied).and_then(|peer| peer.1.as_deref());
    for id in std::iter::once(session_id).chain(below[..tied].iter().map(|peer| peer.0)) {
        let next = fractional_index_key_between(lower.as_deref(), upper);
        keys.insert(id.to_string(), next.clone());
        lower = Some(next);
    }
    keys
}

/// Pure statusView command planner generating Meta/Workspace Flock writes.
pub fn plan_status_view_writes(
    sessions: &[Session],
    command: &StatusViewCommand,
    now_ms: i64,
) -> Vec<PlannedStatusViewWrite> {
    plan_status_view_writes_with_sections(sessions, &[], command, now_ms)
}

/// Pure statusView command planner using known workspace `pin_sections` so
/// section rename/move/create and pinned/focus moves preserve metadata and order cleanly.
pub fn plan_status_view_writes_with_sections(
    sessions: &[Session],
    pin_sections: &[PinSection],
    command: &StatusViewCommand,
    now_ms: i64,
) -> Vec<PlannedStatusViewWrite> {
    plan_status_view_writes_with_scope(sessions, pin_sections, command, now_ms, None, None)
}

/// Scope-aware statusView command planner: Settle and Snooze with `includeOpened`
/// reach only sub-conversations visible under `sessionId` in the same Status view
/// partition for the active scope (`mine` / `team`).
pub fn plan_status_view_writes_with_scope(
    sessions: &[Session],
    pin_sections: &[PinSection],
    command: &StatusViewCommand,
    now_ms: i64,
    scope: Option<StatusViewCommandScope>,
    current_user_id: Option<&str>,
) -> Vec<PlannedStatusViewWrite> {
    let mut writes = Vec::new();
    let by_id: HashMap<&str, &Session> = sessions.iter().map(|s| (s.id.as_str(), s)).collect();
    fn logical_parent_of(s: &Session) -> Option<&str> {
        let raw = match &s.parent_conversation_id {
            Some(explicit) => explicit.as_deref(),
            None => s.opened_by_session_id.as_deref(),
        };
        raw.map(str::trim).filter(|v| !v.is_empty())
    }
    let opened_descendants = |root_id: &str| -> Vec<String> {
        let mut ids = vec![root_id.to_string()];
        let mut idx = 0;
        while idx < ids.len() {
            let parent = ids[idx].clone();
            idx += 1;
            for s in sessions {
                if !s.archived
                    && logical_parent_of(s) == Some(parent.as_str())
                    && !ids.contains(&s.id)
                {
                    ids.push(s.id.clone());
                }
            }
        }
        ids
    };
    let temp_catalog = Catalog {
        sessions: sessions.to_vec(),
        pin_sections: Some(pin_sections.to_vec()),
        ..Catalog::default()
    };
    let view = build_catalog_status_view(
        &temp_catalog,
        &StatusViewContext {
            now_ms: now_ms.max(0) as u64,
            current_user_id,
            sections_loaded: true,
            can_manage_workspace: true,
            can_prefer: true,
            presence_entries: &[],
        },
    );
    let layout_of = |session_id: &str| match scope {
        Some(StatusViewCommandScope::Mine)
            if status_view_layout_contains(&view.mine, session_id) =>
        {
            &view.mine
        }
        _ => &view.team,
    };
    let visible_status_targets = |root_id: &str| -> Vec<String> {
        let mut ids = vec![root_id.to_string()];
        ids.extend(status_view_visible_child_ids(layout_of(root_id), root_id));
        ids
    };
    // The rows their parent places, and those of them that come along when it
    // moves: a settled one stays in Settled.
    let follows_parent = |root_id: &str, id: &str| {
        status_view_layout_row(layout_of(root_id), id).is_some_and(|row| row.follows_parent)
    };
    let is_carried = |root_id: &str, id: &str| {
        status_view_layout_row(layout_of(root_id), id)
            .is_some_and(|row| row.follows_parent && row.tier != StatusViewRowTier::Settled)
    };
    let placed_by_parent = match command {
        StatusViewCommand::MoveToFocus { session_id, .. }
        | StatusViewCommand::Move {
            session_id,
            to: StatusViewMoveTarget::Focus {},
            ..
        } => is_carried(session_id, session_id),
        StatusViewCommand::Snooze { session_id, .. }
        | StatusViewCommand::SetPinned { session_id, .. }
        | StatusViewCommand::Move { session_id, .. } => follows_parent(session_id, session_id),
        _ => false,
    };
    if placed_by_parent {
        return writes;
    }

    let mut ordered_sections: Vec<&PinSection> = pin_sections.iter().collect();
    ordered_sections.sort_by(|a, b| {
        compare_fractional_indices(&a.order_key, &b.order_key).then_with(|| a.id.cmp(&b.id))
    });

    let leave_section = |id: &str, writes: &mut Vec<PlannedStatusViewWrite>| {
        if by_id
            .get(id)
            .is_some_and(|s| s.pinned || s.pin_section_id.is_some())
        {
            for (field, value) in [("isPinned", json!(false)), ("pinSectionId", Value::Null)] {
                writes.push(PlannedStatusViewWrite::MetaField {
                    session_id: id.to_owned(),
                    field: field.to_owned(),
                    value,
                });
            }
        }
    };
    let clear_prior_status = |id: &str, writes: &mut Vec<PlannedStatusViewWrite>| {
        if let Some(s) = by_id.get(id) {
            for (field, prior) in [
                ("settledAt", &s.settled_at),
                ("snoozedUntil", &s.snoozed_until),
            ] {
                if prior.is_some() {
                    writes.push(PlannedStatusViewWrite::MetaField {
                        session_id: id.to_owned(),
                        field: field.to_owned(),
                        value: Value::Null,
                    });
                }
            }
        }
    };

    match command {
        StatusViewCommand::Snooze {
            session_id,
            until,
            include_opened,
        } => {
            if !by_id.contains_key(session_id.as_str())
                || !until.is_finite()
                || *until <= now_ms as f64
            {
                return writes;
            }
            let targets = if *include_opened {
                visible_status_targets(session_id)
            } else {
                vec![session_id.clone()]
            };
            for sid in targets {
                if sid != *session_id && is_carried(session_id, &sid) {
                    continue;
                }
                leave_section(&sid, &mut writes);
                writes.push(PlannedStatusViewWrite::MetaField {
                    session_id: sid.clone(),
                    field: "snoozedUntil".to_string(),
                    value: json!(*until as i64),
                });
                writes.push(PlannedStatusViewWrite::MetaField {
                    session_id: sid,
                    field: "settledAt".to_string(),
                    value: Value::Null,
                });
            }
        }
        StatusViewCommand::Settle {
            session_id,
            include_opened,
        } => {
            if !by_id.contains_key(session_id.as_str()) {
                return writes;
            }
            let targets = if *include_opened {
                visible_status_targets(session_id)
            } else {
                vec![session_id.clone()]
            };
            for sid in targets {
                leave_section(&sid, &mut writes);
                let s = by_id.get(sid.as_str()).copied();
                let last_msg = s
                    .and_then(|sess| sess.last_message_at.as_ref().and_then(|n| n.as_i64()))
                    .unwrap_or(0);
                let activity_at = status_view_layout_row(layout_of(&sid), &sid)
                    .map(|row| row.activity_at as i64)
                    .unwrap_or(last_msg)
                    .max(last_msg);
                writes.push(PlannedStatusViewWrite::MetaField {
                    session_id: sid.clone(),
                    field: "settledAt".to_string(),
                    value: json!(now_ms.max(activity_at)),
                });
                writes.push(PlannedStatusViewWrite::MetaField {
                    session_id: sid.clone(),
                    field: "snoozedUntil".to_string(),
                    value: Value::Null,
                });
            }
        }
        StatusViewCommand::MoveToFocus {
            session_id,
            include_opened,
        } => {
            if !by_id.contains_key(session_id.as_str()) {
                return writes;
            }
            let targets = if *include_opened {
                opened_descendants(session_id)
            } else {
                vec![session_id.clone()]
            };
            for sid in targets {
                if sid != *session_id && is_carried(session_id, &sid) {
                    continue;
                }
                leave_section(&sid, &mut writes);
                writes.push(PlannedStatusViewWrite::MetaField {
                    session_id: sid.clone(),
                    field: "snoozedUntil".to_string(),
                    value: Value::Null,
                });
                writes.push(PlannedStatusViewWrite::MetaField {
                    session_id: sid.clone(),
                    field: "settledAt".to_string(),
                    value: Value::Null,
                });
                writes.push(PlannedStatusViewWrite::MetaField {
                    session_id: sid,
                    field: "focusRestoredAt".to_string(),
                    value: json!(now_ms),
                });
            }
        }
        StatusViewCommand::SetPinned { session_id, pinned } => {
            if !by_id.contains_key(session_id.as_str()) {
                return writes;
            }
            clear_prior_status(session_id, &mut writes);
            writes.push(PlannedStatusViewWrite::MetaField {
                session_id: session_id.clone(),
                field: "isPinned".to_string(),
                value: json!(*pinned),
            });
            writes.push(PlannedStatusViewWrite::MetaField {
                session_id: session_id.clone(),
                field: "pinSectionId".to_string(),
                value: Value::Null,
            });
            if *pinned {
                let mut default_pins: Vec<&Session> = sessions
                    .iter()
                    .filter(|s| {
                        !s.archived
                            && s.pinned
                            && s.pin_section_id.is_none()
                            && s.id != *session_id
                            && !follows_parent(session_id, &s.id)
                    })
                    .collect();
                default_pins.sort_by(|a, b| {
                    match (a.order_key.as_deref(), b.order_key.as_deref()) {
                        (Some(lk), Some(rk)) => {
                            compare_fractional_indices(lk, rk).then_with(|| a.id.cmp(&b.id))
                        }
                        (Some(_), None) => std::cmp::Ordering::Less,
                        (None, Some(_)) => std::cmp::Ordering::Greater,
                        (None, None) => a.id.cmp(&b.id),
                    }
                });
                let first_key = default_pins.first().and_then(|s| s.order_key.as_deref());
                writes.push(PlannedStatusViewWrite::MetaField {
                    session_id: session_id.clone(),
                    field: "orderKey".to_string(),
                    value: json!(order_key_between(None, first_key)),
                });
            }
        }
        StatusViewCommand::Move {
            session_id,
            to,
            before_id,
        } => {
            if !by_id.contains_key(session_id.as_str()) {
                return writes;
            }
            match to {
                StatusViewMoveTarget::Focus {} => {
                    let layout = layout_of(session_id);
                    // A root without a key of its own sorts by its nearest ancestor's.
                    let order_key_of = |id: &str| -> Option<String> {
                        let mut seen = HashSet::new();
                        let mut cursor = Some(id);
                        while let Some(at) = cursor.filter(|at| seen.insert(*at)) {
                            status_view_layout_row(layout, at)?;
                            let key = by_id.get(at)?.order_key.as_deref();
                            if let Some(key) = key.filter(|key| is_pin_order_key(key)) {
                                return Some(key.to_string());
                            }
                            cursor = view.parents.as_ref()?.get(at).map(String::as_str);
                        }
                        None
                    };
                    let mut focus_peers: Vec<(&str, Option<String>)> = layout
                        .focus
                        .iter()
                        .filter(|row| row.id != *session_id)
                        .map(|row| (row.id.as_str(), order_key_of(&row.id)))
                        .collect();
                    focus_peers.sort_by(|a, b| match (&a.1, &b.1) {
                        (Some(lk), Some(rk)) => {
                            compare_fractional_indices(lk, rk).then_with(|| a.0.cmp(b.0))
                        }
                        (Some(_), None) => std::cmp::Ordering::Less,
                        (None, Some(_)) => std::cmp::Ordering::Greater,
                        (None, None) => a.0.cmp(b.0),
                    });
                    let idx = before_id
                        .as_deref()
                        .and_then(|bid| focus_peers.iter().position(|peer| peer.0 == bid))
                        .unwrap_or(focus_peers.len());
                    let mut keys = plan_manual_order_move(&focus_peers, session_id, idx);
                    let new_key = keys.remove(session_id.as_str()).unwrap_or_default();
                    for (id, _) in &focus_peers {
                        if let Some(key) = keys.remove(*id) {
                            writes.push(PlannedStatusViewWrite::MetaField {
                                session_id: (*id).to_string(),
                                field: "orderKey".to_string(),
                                value: json!(key),
                            });
                        }
                    }

                    writes.push(PlannedStatusViewWrite::MetaField {
                        session_id: session_id.clone(),
                        field: "isPinned".to_string(),
                        value: json!(false),
                    });
                    writes.push(PlannedStatusViewWrite::MetaField {
                        session_id: session_id.clone(),
                        field: "pinSectionId".to_string(),
                        value: Value::Null,
                    });
                    writes.push(PlannedStatusViewWrite::MetaField {
                        session_id: session_id.clone(),
                        field: "snoozedUntil".to_string(),
                        value: Value::Null,
                    });
                    writes.push(PlannedStatusViewWrite::MetaField {
                        session_id: session_id.clone(),
                        field: "settledAt".to_string(),
                        value: Value::Null,
                    });
                    writes.push(PlannedStatusViewWrite::MetaField {
                        session_id: session_id.clone(),
                        field: "focusRestoredAt".to_string(),
                        value: json!(now_ms),
                    });
                    writes.push(PlannedStatusViewWrite::MetaField {
                        session_id: session_id.clone(),
                        field: "orderKey".to_string(),
                        value: json!(new_key),
                    });
                }
                StatusViewMoveTarget::Pinned { section_id } => {
                    clear_prior_status(session_id, &mut writes);
                    let mut peers: Vec<&Session> = sessions
                        .iter()
                        .filter(|s| {
                            !s.archived
                                && s.pinned
                                && s.id != *session_id
                                && s.pin_section_id.as_deref() == section_id.as_deref()
                                && !follows_parent(session_id, &s.id)
                        })
                        .collect();
                    peers.sort_by(
                        |a, b| match (a.order_key.as_deref(), b.order_key.as_deref()) {
                            (Some(lk), Some(rk)) => {
                                compare_fractional_indices(lk, rk).then_with(|| a.id.cmp(&b.id))
                            }
                            (Some(_), None) => std::cmp::Ordering::Less,
                            (None, Some(_)) => std::cmp::Ordering::Greater,
                            (None, None) => a.id.cmp(&b.id),
                        },
                    );
                    let idx = before_id
                        .as_deref()
                        .and_then(|bid| peers.iter().position(|s| s.id == bid))
                        .unwrap_or(peers.len());
                    let prev_key = idx
                        .checked_sub(1)
                        .and_then(|i| peers[i].order_key.as_deref());
                    let next_key = peers.get(idx).and_then(|s| s.order_key.as_deref());
                    let new_key = order_key_between(prev_key, next_key);

                    writes.push(PlannedStatusViewWrite::MetaField {
                        session_id: session_id.clone(),
                        field: "isPinned".to_string(),
                        value: json!(true),
                    });
                    writes.push(PlannedStatusViewWrite::MetaField {
                        session_id: session_id.clone(),
                        field: "pinSectionId".to_string(),
                        value: section_id.as_ref().map(|s| json!(s)).unwrap_or(Value::Null),
                    });
                    writes.push(PlannedStatusViewWrite::MetaField {
                        session_id: session_id.clone(),
                        field: "orderKey".to_string(),
                        value: json!(new_key),
                    });
                }
            }
        }
        StatusViewCommand::CreateSection { section_id, name } => {
            let trimmed = name.trim();
            if !trimmed.is_empty() && !pin_sections.iter().any(|s| s.id == *section_id) {
                let last_key = ordered_sections.last().map(|s| s.order_key.as_str());
                writes.push(PlannedStatusViewWrite::WorkspacePinSection {
                    section_id: section_id.clone(),
                    value: Some(json!({
                        "id": section_id,
                        "name": trimmed,
                        "orderKey": fractional_index_key_between(last_key, None),
                    })),
                });
            }
        }
        StatusViewCommand::RenameSection { section_id, name } => {
            let trimmed = name.trim();
            if !trimmed.is_empty()
                && let Some(existing) = pin_sections.iter().find(|s| s.id == *section_id)
            {
                writes.push(PlannedStatusViewWrite::WorkspacePinSection {
                    section_id: section_id.clone(),
                    value: Some(json!({
                        "id": section_id,
                        "name": trimmed,
                        "orderKey": existing.order_key,
                    })),
                });
            }
        }
        StatusViewCommand::DeleteSection { section_id } => {
            writes.push(PlannedStatusViewWrite::WorkspacePinSection {
                section_id: section_id.clone(),
                value: None,
            });
        }
        StatusViewCommand::MoveSection {
            section_id,
            before_id,
        } => {
            if let Some(existing) = pin_sections.iter().find(|s| s.id == *section_id) {
                let others: Vec<&PinSection> = ordered_sections
                    .into_iter()
                    .filter(|s| s.id != *section_id)
                    .collect();
                let idx = before_id
                    .as_deref()
                    .and_then(|bid| others.iter().position(|s| s.id == bid))
                    .unwrap_or(others.len());
                let prev_key = idx.checked_sub(1).map(|i| others[i].order_key.as_str());
                let next_key = others.get(idx).map(|s| s.order_key.as_str());
                let new_key = order_key_between(prev_key, next_key);
                writes.push(PlannedStatusViewWrite::WorkspacePinSection {
                    section_id: section_id.clone(),
                    value: Some(json!({
                        "id": section_id,
                        "name": existing.name,
                        "orderKey": new_key,
                    })),
                });
            }
        }
    }
    writes
}

#[cfg(test)]
mod status_view_visible_targets_tests {
    use super::*;
    use crate::catalog::{CatalogStatusView, StatusViewRow};
    use serde_json::Number;

    fn make_session(id: &str) -> Session {
        serde_json::from_value(json!({
            "id": id,
            "machineId": "m1",
            "title": id,
            "status": "idle",
            "cliType": "claude",
            "agentType": "claude",
            "resume": "",
            "archived": false,
            "pinned": false,
            "projectId": "p1",
            "createdAt": "2026-01-01T00:00:00.000Z",
        }))
        .expect("session fixture")
    }

    fn written_session_ids(writes: &[PlannedStatusViewWrite]) -> HashSet<String> {
        writes
            .iter()
            .filter_map(|w| match w {
                PlannedStatusViewWrite::MetaField { session_id, .. } => Some(session_id.clone()),
                _ => None,
            })
            .collect()
    }

    const NOW: i64 = 1_700_000_000_000;

    fn opened(id: &str, parent: &str) -> Session {
        let mut session = make_session(id);
        session.opened_by_session_id = Some(parent.to_string());
        session
    }

    fn settled(mut session: Session) -> Session {
        session.last_message_at = Some(Number::from(NOW - 1));
        session.settled_at = Some(Number::from(NOW));
        session
    }

    fn view_of(sessions: &[Session]) -> CatalogStatusView {
        let catalog = Catalog {
            sessions: sessions.to_vec(),
            pin_sections: Some(vec![PinSection {
                id: "work".to_string(),
                name: "Work".to_string(),
                order_key: "80".to_string(),
            }]),
            ..Catalog::default()
        };
        build_catalog_status_view(
            &catalog,
            &StatusViewContext {
                now_ms: NOW as u64,
                current_user_id: None,
                sections_loaded: true,
                can_manage_workspace: true,
                can_prefer: true,
                presence_entries: &[],
            },
        )
    }

    fn ids(rows: &[StatusViewRow]) -> Vec<&str> {
        rows.iter().map(|row| row.id.as_str()).collect()
    }

    fn plan(sessions: &[Session], command: Value) -> Vec<PlannedStatusViewWrite> {
        let command = serde_json::from_value(command).expect("command fixture");
        plan_status_view_writes(sessions, &command, NOW)
    }

    #[test]
    fn a_sub_conversation_follows_its_parent_unless_either_is_settled() {
        let mut parent = make_session("parent");
        parent.pinned = true;
        parent.pin_section_id = Some("work".to_string());
        // What the child stored for itself no longer places it.
        let mut child = opened("child", "parent");
        child.snoozed_until = Some(Number::from(NOW + 1_000));
        let done = settled(opened("done", "parent"));

        let view = view_of(&[parent.clone(), child.clone(), done]).team;
        assert_eq!(ids(&view.pinned[1].rows), ["parent"]);
        assert_eq!(ids(&view.pinned[1].rows[0].children), ["child"]);
        assert!(view.pinned[1].rows[0].children[0].follows_parent);
        assert_eq!(ids(&view.settled), ["done"]);

        parent.pinned = false;
        parent.pin_section_id = None;
        parent.snoozed_until = Some(Number::from(NOW + 5_000));
        let view = view_of(&[parent.clone(), child.clone()]).team;
        assert_eq!(ids(&view.later[0].children), ["child"]);
        assert_eq!(
            view.later[0].children[0].snoozed_until,
            view.later[0].snoozed_until
        );

        // An approval stands in Focus until it is answered.
        let mut waiting = child.clone();
        waiting.status = "requestPermission".to_string();
        let view = view_of(&[parent.clone(), waiting]).team;
        assert_eq!(ids(&view.focus), ["child"]);
        assert!(view.focus[0].follows_parent);

        parent.snoozed_until = None;
        child.snoozed_until = None;
        let view = view_of(&[settled(parent), child]).team;
        assert_eq!(ids(&view.focus), ["child"]);
        assert!(!view.focus[0].follows_parent);
    }

    #[test]
    fn settled_children_of_an_unsettled_parent_stay_together_and_name_it() {
        let done = |id: &str, parent: &str, ago: i64| {
            let mut session = settled(opened(id, parent));
            session.last_message_at = Some(Number::from(NOW - 100));
            session.settled_at = Some(Number::from(NOW - ago));
            session
        };
        let mut unrelated = done("unrelated", "", 2);
        unrelated.opened_by_session_id = None;
        let view = view_of(&[
            make_session("parent"),
            opened("open-child", "parent"),
            done("newest", "parent", 1),
            unrelated,
            done("grandchild", "open-child", 3),
        ])
        .team;
        let named: Vec<_> = view
            .settled
            .iter()
            .map(|row| (row.id.as_str(), row.placeholder_parent_id.as_deref()))
            .collect();
        assert_eq!(
            named,
            [
                ("newest", Some("parent")),
                ("grandchild", Some("parent")),
                ("unrelated", None),
            ]
        );
    }

    #[test]
    fn a_child_left_by_a_settled_parent_sorts_where_the_parent_stood() {
        let keyed = |id: &str, key: &str| {
            let mut session = make_session(id);
            session.order_key = Some(key.to_string());
            session
        };
        let sessions = [
            keyed("a-first", "40"),
            settled(keyed("parent", "80")),
            keyed("last", "C0"),
            opened("z-child", "parent"),
        ];
        assert_eq!(
            ids(&view_of(&sessions).team.focus),
            ["a-first", "z-child", "last"]
        );
    }

    #[test]
    fn a_drop_between_children_that_share_a_key_separates_them() {
        let mut parent = settled(make_session("parent"));
        parent.order_key = Some("80".to_string());
        let mut sessions = vec![
            parent,
            opened("child-1", "parent"),
            opened("child-2", "parent"),
            make_session("moved"),
        ];
        let writes = plan(
            &sessions,
            json!({"type": "move", "sessionId": "moved", "to": {"area": "focus"}, "beforeId": "child-2"}),
        );
        for write in writes {
            if let PlannedStatusViewWrite::MetaField {
                session_id,
                field,
                value,
            } = write
                && field == "orderKey"
            {
                let target = sessions.iter_mut().find(|s| s.id == session_id).unwrap();
                target.order_key = value.as_str().map(ToOwned::to_owned);
            }
        }
        assert_eq!(
            ids(&view_of(&sessions).team.focus),
            ["child-1", "moved", "child-2"]
        );
    }

    #[test]
    fn commands_leave_the_place_of_a_following_row_to_its_parent() {
        let sessions = [
            make_session("parent"),
            opened("child", "parent"),
            settled(opened("done", "parent")),
        ];
        for command in [
            json!({"type": "snooze", "sessionId": "child", "until": NOW + 1_000, "includeOpened": false}),
            json!({"type": "setPinned", "sessionId": "child", "pinned": true}),
            json!({"type": "moveToFocus", "sessionId": "child", "includeOpened": false}),
            json!({"type": "move", "sessionId": "child", "to": {"area": "focus"}, "beforeId": null}),
            json!({"type": "move", "sessionId": "child", "to": {"area": "pinned", "sectionId": null}, "beforeId": null}),
            json!({"type": "setPinned", "sessionId": "done", "pinned": true}),
        ] {
            assert_eq!(plan(&sessions, command.clone()), [], "{command}");
        }
        // Settling it, and restoring it to where its parent stands, still apply.
        for (command, id) in [
            (
                json!({"type": "settle", "sessionId": "child", "includeOpened": false}),
                "child",
            ),
            (
                json!({"type": "moveToFocus", "sessionId": "done", "includeOpened": false}),
                "done",
            ),
        ] {
            assert_eq!(
                written_session_ids(&plan(&sessions, command)),
                HashSet::from([id.to_string()])
            );
        }
    }

    #[test]
    fn settle_writes_every_visible_child_and_later_writes_only_the_parent() {
        let now_ms = 1_700_000_000_000_i64;
        let mut root = make_session("root");
        root.user_id = Some("u1".to_string());

        let mut focus_child = make_session("focus-child");
        focus_child.opened_by_session_id = Some("root".to_string());
        focus_child.user_id = Some("u1".to_string());

        let mut other_user_focus_child = make_session("teammate-focus-child");
        other_user_focus_child.opened_by_session_id = Some("root".to_string());
        other_user_focus_child.user_id = Some("u2".to_string());

        let mut later_child = make_session("later-child");
        later_child.opened_by_session_id = Some("root".to_string());
        later_child.user_id = Some("u1".to_string());
        later_child.snoozed_until = Some(Number::from(now_ms + 3_600_000));

        let mut settled_child = make_session("settled-child");
        settled_child.opened_by_session_id = Some("root".to_string());
        settled_child.user_id = Some("u1".to_string());
        settled_child.settled_at = Some(Number::from(now_ms - 1_000));
        settled_child.last_message_at = Some(Number::from(now_ms - 2_000));

        let sessions = vec![
            root,
            focus_child,
            other_user_focus_child,
            later_child,
            settled_child,
        ];

        // In Mine scope, root and its own unsettled children are visible.
        let settle_mine = plan_status_view_writes_with_scope(
            &sessions,
            &[],
            &StatusViewCommand::Settle {
                session_id: "root".to_string(),
                include_opened: true,
            },
            now_ms,
            Some(StatusViewCommandScope::Mine),
            Some("u1"),
        );
        assert_eq!(
            written_session_ids(&settle_mine),
            HashSet::from([
                "root".to_string(),
                "focus-child".to_string(),
                "later-child".to_string(),
            ])
        );

        // The children follow the root into Later, a teammate's included.
        let snooze_team = plan_status_view_writes_with_scope(
            &sessions,
            &[],
            &StatusViewCommand::Snooze {
                session_id: "root".to_string(),
                until: (now_ms + 7_200_000) as f64,
                include_opened: true,
            },
            now_ms,
            Some(StatusViewCommandScope::Team),
            Some("u1"),
        );
        assert_eq!(
            written_session_ids(&snooze_team),
            HashSet::from(["root".to_string()])
        );
    }

    #[test]
    fn planner_guards_unknown_past_snooze_detached_descendants_and_woken_move() {
        let mut root = make_session("root");
        root.snoozed_until = Some(Number::from(NOW - 5_000));
        let mut detached = opened("detached", "root");
        detached.parent_conversation_id = Some(None);
        let sessions = vec![root, detached];

        // Unknown session and past snooze produce no writes.
        assert!(
            plan_status_view_writes(
                &sessions,
                &StatusViewCommand::Settle {
                    session_id: "missing".to_string(),
                    include_opened: false,
                },
                NOW
            )
            .is_empty()
        );
        assert!(
            plan_status_view_writes(
                &sessions,
                &StatusViewCommand::Snooze {
                    session_id: "root".to_string(),
                    until: NOW as f64,
                    include_opened: false,
                },
                NOW
            )
            .is_empty()
        );

        // Detached descendant is skipped by MoveToFocus(includeOpened: true).
        let restored = plan_status_view_writes(
            &sessions,
            &StatusViewCommand::MoveToFocus {
                session_id: "root".to_string(),
                include_opened: true,
            },
            NOW,
        );
        assert_eq!(
            written_session_ids(&restored),
            HashSet::from(["root".to_string()])
        );

        // Moving a woken row into Focus clears its expired snoozedUntil and records focusRestoredAt.
        let moved = plan_status_view_writes(
            &sessions,
            &StatusViewCommand::Move {
                session_id: "root".to_string(),
                to: StatusViewMoveTarget::Focus {},
                before_id: None,
            },
            NOW,
        );
        assert!(moved.iter().any(|w| matches!(
            w,
            PlannedStatusViewWrite::MetaField { session_id, field, value }
                if session_id == "root" && field == "snoozedUntil" && value.is_null()
        )));
    }
}
