use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::catalog::Session;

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
    let left = prev.unwrap_or("0000");
    let right = next.unwrap_or("zzzz");
    if left < right {
        format!("{left}m")
    } else {
        format!("{right}m")
    }
}

/// Pure statusView command planner generating Meta/Workspace Flock writes.
pub fn plan_status_view_writes(
    sessions: &[Session],
    command: &StatusViewCommand,
    now_ms: i64,
) -> Vec<PlannedStatusViewWrite> {
    let mut writes = Vec::new();
    let opened_descendants = |root_id: &str| -> Vec<String> {
        let mut ids = vec![root_id.to_string()];
        let mut idx = 0;
        while idx < ids.len() {
            let parent = ids[idx].clone();
            idx += 1;
            for s in sessions {
                if !s.archived
                    && s.opened_by_session_id.as_deref() == Some(parent.as_str())
                    && !ids.contains(&s.id)
                {
                    ids.push(s.id.clone());
                }
            }
        }
        ids
    };

    match command {
        StatusViewCommand::Snooze {
            session_id,
            until,
            include_opened,
        } => {
            let targets = if *include_opened {
                opened_descendants(session_id)
            } else {
                vec![session_id.clone()]
            };
            for sid in targets {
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
            let targets = if *include_opened {
                opened_descendants(session_id)
            } else {
                vec![session_id.clone()]
            };
            for sid in targets {
                writes.push(PlannedStatusViewWrite::MetaField {
                    session_id: sid.clone(),
                    field: "settledAt".to_string(),
                    value: json!(now_ms),
                });
                writes.push(PlannedStatusViewWrite::MetaField {
                    session_id: sid,
                    field: "snoozedUntil".to_string(),
                    value: Value::Null,
                });
            }
        }
        StatusViewCommand::MoveToFocus {
            session_id,
            include_opened,
        } => {
            let targets = if *include_opened {
                opened_descendants(session_id)
            } else {
                vec![session_id.clone()]
            };
            for sid in targets {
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
            writes.push(PlannedStatusViewWrite::MetaField {
                session_id: session_id.clone(),
                field: "pinned".to_string(),
                value: json!(*pinned),
            });
            if !pinned {
                writes.push(PlannedStatusViewWrite::MetaField {
                    session_id: session_id.clone(),
                    field: "pinSectionId".to_string(),
                    value: Value::Null,
                });
            }
        }
        StatusViewCommand::Move {
            session_id,
            to,
            before_id,
        } => match to {
            StatusViewMoveTarget::Focus {} => {
                writes.push(PlannedStatusViewWrite::MetaField {
                    session_id: session_id.clone(),
                    field: "pinned".to_string(),
                    value: json!(false),
                });
                writes.push(PlannedStatusViewWrite::MetaField {
                    session_id: session_id.clone(),
                    field: "pinSectionId".to_string(),
                    value: Value::Null,
                });
                writes.push(PlannedStatusViewWrite::MetaField {
                    session_id: session_id.clone(),
                    field: "focusRestoredAt".to_string(),
                    value: json!(now_ms),
                });
            }
            StatusViewMoveTarget::Pinned { section_id } => {
                writes.push(PlannedStatusViewWrite::MetaField {
                    session_id: session_id.clone(),
                    field: "pinned".to_string(),
                    value: json!(true),
                });
                writes.push(PlannedStatusViewWrite::MetaField {
                    session_id: session_id.clone(),
                    field: "pinSectionId".to_string(),
                    value: section_id.as_ref().map(|s| json!(s)).unwrap_or(Value::Null),
                });
                let next_key = before_id.as_deref().and_then(|bid| {
                    sessions
                        .iter()
                        .find(|s| s.id == bid)
                        .and_then(|s| s.order_key.as_deref())
                });
                writes.push(PlannedStatusViewWrite::MetaField {
                    session_id: session_id.clone(),
                    field: "orderKey".to_string(),
                    value: json!(order_key_between(None, next_key)),
                });
            }
        },
        StatusViewCommand::CreateSection { section_id, name } => {
            writes.push(PlannedStatusViewWrite::WorkspacePinSection {
                section_id: section_id.clone(),
                value: Some(json!({
                    "id": section_id,
                    "name": name.trim(),
                    "orderKey": format!("k{now_ms:013}"),
                })),
            });
        }
        StatusViewCommand::RenameSection { section_id, name } => {
            writes.push(PlannedStatusViewWrite::WorkspacePinSection {
                section_id: section_id.clone(),
                value: Some(json!({
                    "id": section_id,
                    "name": name.trim(),
                })),
            });
        }
        StatusViewCommand::DeleteSection { section_id } => {
            for s in sessions {
                if s.pin_section_id.as_deref() == Some(section_id.as_str()) {
                    writes.push(PlannedStatusViewWrite::MetaField {
                        session_id: s.id.clone(),
                        field: "pinSectionId".to_string(),
                        value: Value::Null,
                    });
                }
            }
            writes.push(PlannedStatusViewWrite::WorkspacePinSection {
                section_id: section_id.clone(),
                value: None,
            });
        }
        StatusViewCommand::MoveSection {
            section_id,
            before_id: _,
        } => {
            writes.push(PlannedStatusViewWrite::WorkspacePinSection {
                section_id: section_id.clone(),
                value: Some(json!({
                    "id": section_id,
                    "orderKey": format!("k{now_ms:013}"),
                })),
            });
        }
    }
    writes
}
