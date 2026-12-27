#![forbid(unsafe_code)]

use crate::effects::{ClockPort, IdGeneratorPort};
use crate::error::{PortError, PortErrorKind, PortResult};
use crate::identity::{
    LocalProjectId, MachineId, SessionId, TurnId, UserId, WorkspaceId, WorkspaceSecurityMode,
};
use crate::machine_monitor::MachineMonitorSampler;
use crate::workspace_bundle::{
    WorkspaceBundleApplyRoomRequest, WorkspaceBundleEngineExport, WorkspaceBundleImportPlanRequest,
    WorkspaceBundleImportPlanResult,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;
use std::sync::Arc;

pub const MAX_SCHEDULE_PROMPT_BYTES: usize = 32 * 1024;

pub fn validate_schedule_identifier(label: &str, raw: &str) -> PortResult<String> {
    let trimmed = raw.trim();
    let valid = !trimmed.is_empty()
        && trimmed.len() <= 50
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if !valid {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{label} must be 1..=50 ASCII [a-zA-Z0-9_-] characters"),
        ));
    }
    Ok(trimmed.to_string())
}

pub fn validate_schedule_title(raw: &str) -> PortResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 200 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "schedule title must be 1..=200 non-blank characters",
        ));
    }
    Ok(trimmed.to_string())
}

pub fn validate_schedule_prompt(raw: &str) -> PortResult<()> {
    if raw.trim().is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "schedule prompt cannot be blank",
        ));
    }
    if raw.len() > MAX_SCHEDULE_PROMPT_BYTES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("schedule prompt exceeds {MAX_SCHEDULE_PROMPT_BYTES} bytes"),
        ));
    }
    Ok(())
}

pub fn validate_schedule_rule(rule: &Value) -> PortResult<()> {
    let Some(obj) = rule.as_object() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "schedule rule must be a structured named rule object, not a raw cron string",
        ));
    };
    if obj.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "schedule rule object cannot be empty",
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionRunStatus {
    Idle,
    Preparing,
    Running,
    Settling,
    Archived,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnTerminalOutcome {
    Finished,
    Canceled,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPullRequestLink {
    pub url: String,
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionMetaSnapshot {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub root_session_id: SessionId,
    pub owner_user_id: UserId,
    pub owner_machine_id: MachineId,
    pub deleted: bool,
    pub local_project_id: Option<LocalProjectId>,
    pub base_branch: Option<String>,
    pub title: Option<String>,
    pub status: SessionRunStatus,
    pub queue_paused: bool,
    pub queued_count: usize,
    #[serde(default)]
    pub agent_config_id: Option<String>,
    #[serde(default)]
    pub agent_config_fingerprint: Option<String>,
    #[serde(default)]
    pub latest_user_msg_id: Option<TurnId>,
    #[serde(default)]
    pub last_handled_user_msg_id: Option<TurnId>,
    #[serde(default)]
    pub linked_pull_requests: Vec<SessionPullRequestLink>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MachineSignTurnRequest {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub target_machine_id: MachineId,
    pub turn_id: TurnId,
    pub prompt_text: String,
    pub adapter_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_config: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub derived_from: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule_run: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MachineSignedTurnIntent {
    pub signature_hex: String,
    pub signer_device_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueuedDraftItem {
    pub turn_id: TurnId,
    pub author_user_id: UserId,
    pub prompt_text: String,
    pub signature_hex: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum HistoryBlock {
    Text {
        text: String,
    },
    ToolCall {
        tool_call_id: String,
        title: String,
        status: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_kind: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        raw_input: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        raw_output: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        content: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        meta: Option<Value>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        locations: Vec<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_name: Option<String>,
    },
    PermissionRequest {
        request_id: String,
        tool_call_id: String,
        resolved_option_id: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HistoryTurnRecord {
    pub turn_id: TurnId,
    pub author_user_id: Option<UserId>,
    pub user_prompt: String,
    pub assistant_blocks: Vec<HistoryBlock>,
    pub outcome: Option<TurnTerminalOutcome>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EpochKeyMaterial {
    pub epoch: u64,
    pub key_bytes: Vec<u8>,
}

pub trait EnginePort: Send + Sync {
    fn is_connected(&self) -> bool;
    fn read_workspace_security_mode(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<WorkspaceSecurityMode>;
    fn read_session_meta(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<Option<SessionMetaSnapshot>>;
    /// Every local project of `machine_id` that a project group session can reach, including
    /// through its parent. Empty for any other session.
    fn read_project_group_local_projects(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _machine_id: &MachineId,
    ) -> PortResult<Vec<LocalProjectId>> {
        Ok(Vec::new())
    }
    /// Read-only PR linkage for a Session, including owner linkage for child Tabs.
    /// Writable `SessionMetaSnapshot` keeps only the Session's own links.
    fn read_effective_linked_pull_requests(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<Option<Vec<SessionPullRequestLink>>> {
        Ok(self
            .read_session_meta(workspace_id, session_id)?
            .map(|meta| meta.linked_pull_requests))
    }
    fn list_session_metas(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<SessionMetaSnapshot>> {
        Ok(Vec::new())
    }
    fn upsert_session_meta(&self, meta: &SessionMetaSnapshot) -> PortResult<()>;
    fn is_message_queue_paused(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<bool> {
        Ok(self
            .read_session_meta(workspace_id, session_id)?
            .is_some_and(|meta| meta.queue_paused))
    }
    fn set_message_queue_paused(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        paused: bool,
    ) -> PortResult<()>;
    fn sign_machine_turn_intent(
        &self,
        _request: &MachineSignTurnRequest,
    ) -> PortResult<MachineSignedTurnIntent> {
        Err(PortError::capability_unavailable("e2eeMachineInputSigning"))
    }
    fn verify_schedule_authorization(
        &self,
        _workspace_id: &WorkspaceId,
        _schedule_id: &str,
        _definition_fingerprint: &str,
    ) -> PortResult<bool> {
        Err(PortError::capability_unavailable(
            "e2eeScheduleAuthorization",
        ))
    }
    /// Forgets every cloud connection of the workspace, together with edits not uploaded yet.
    fn remove_workspace_remotes(&self, _workspace_id: &WorkspaceId) -> PortResult<()> {
        Ok(())
    }
    /// Inspects session Loro/Meta state for positive confirmation before orphan recovery.
    fn probe_session_doc_automation_turn(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _receipt_id: &str,
        _turn_id: &TurnId,
    ) -> PortResult<Option<SessionDocAutomationTurnProbe>> {
        Err(PortError::capability_unavailable(
            "probeSessionDocAutomationTurn",
        ))
    }
}

pub trait HistoryPort: Send + Sync {
    fn backend_name(&self) -> &'static str;
    /// Returns `false` only when this port is an explicitly unwired/no-op
    /// placeholder rather than a real durable history backend.
    fn is_wired(&self) -> bool {
        self.backend_name() != "noop"
    }
    fn is_user_turn_durable(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn_id: &TurnId,
    ) -> PortResult<bool>;
    fn read_session_turns(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<Vec<HistoryTurnRecord>>;
    fn read_turns_by_session_id(
        &self,
        session_id: &SessionId,
    ) -> PortResult<Vec<HistoryTurnRecord>> {
        self.read_session_turns(&WorkspaceId("local".to_string()), session_id)
    }
    fn upsert_turn_record(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        record: &HistoryTurnRecord,
    ) -> PortResult<()>;
    fn erase_workspace_turns(&self, _workspace_id: &WorkspaceId) -> PortResult<()> {
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleMisfirePolicy {
    #[default]
    Skip,
    RunOnce,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleOverlapPolicy {
    #[default]
    Skip,
    QueueOne,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScheduleDestination {
    NewSession,
    OwnSession {
        epoch: u64,
    },
    ExistingSession {
        #[serde(rename = "sessionId")]
        session_id: SessionId,
    },
}

impl Default for ScheduleDestination {
    fn default() -> Self {
        Self::OwnSession { epoch: 0 }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleRetryPolicy {
    pub max_attempts: u32,
    pub dispatch_max_age_ms: i64,
}

impl Default for ScheduleRetryPolicy {
    fn default() -> Self {
        Self {
            max_attempts: 3,
            dispatch_max_age_ms: 3_600_000,
        }
    }
}

fn default_schedule_machine_id() -> MachineId {
    MachineId("local".to_string())
}

fn default_schedule_activation_id() -> String {
    "act_default".to_string()
}

fn default_schedule_adapter_id() -> String {
    "codex".to_string()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleRecord {
    pub schedule_id: String,
    pub workspace_id: WorkspaceId,
    pub session_id: Option<SessionId>,
    pub author_user_id: UserId,
    #[serde(default = "default_schedule_machine_id")]
    pub machine_id: MachineId,
    pub title: String,
    pub rule: Value,
    pub prompt_text: String,
    pub enabled: bool,
    #[serde(default = "default_schedule_activation_id")]
    pub activation_id: String,
    #[serde(default)]
    pub active_from: i64,
    #[serde(default)]
    pub misfire_policy: ScheduleMisfirePolicy,
    #[serde(default)]
    pub overlap_policy: ScheduleOverlapPolicy,
    #[serde(default)]
    pub destination: ScheduleDestination,
    #[serde(default)]
    pub retry_policy: ScheduleRetryPolicy,
    #[serde(default = "default_schedule_adapter_id")]
    pub adapter_id: String,
    #[serde(default)]
    pub definition_fingerprint: String,
    pub content_revision: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleEditPatch {
    pub title: Option<String>,
    pub prompt_text: Option<String>,
    pub rule: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleProposalInput {
    pub workspace_id: WorkspaceId,
    pub invoking_session_id: SessionId,
    pub author: UserId,
    pub request_id: String,
    pub title: String,
    pub prompt_text: String,
    pub rule: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleProposalOutcome {
    pub proposal_id: String,
    pub schedule_id: Option<String>,
    pub request_id: String,
    pub base_revision: Option<u64>,
    pub status: String,
}

/// Public schedule catalog metadata. Message bodies are only returned by show.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleSummary {
    pub schedule_id: String,
    pub title: String,
    pub owner_id: UserId,
    pub machine_id: MachineId,
    pub enabled: bool,
    pub activation_id: String,
    pub active_from: i64,
    pub trigger: Value,
    pub destination: ScheduleDestination,
    pub agent_config_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_role_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_role_snapshot: Option<Value>,
    pub definition_fingerprint: String,
    pub elevated_permissions: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scheduled_message: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_key: Option<String>,
}

/// A TS-authored schedule verified to belong to the safe Rust-executable subset.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TsExecutableSchedule {
    pub record: ScheduleRecord,
    pub raw_definition: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_payload: Option<Value>,
}

/// A manual trigger request persisted in the `:sr` Flock under `['manual', scheduleId, manualRunId]`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TsManualRunRequest {
    pub schedule_id: String,
    pub actor_id: String,
    pub manual_run_id: String,
    pub activation_id: String,
    pub requested_at: i64,
}

/// Run-ledger expectations used when querying whether the local schedule store
/// can confirm, preserve, or authoritatively invalidate an active run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScheduleRunExpectation<'a> {
    pub local_machine_id: &'a MachineId,
    pub activation_id: &'a str,
    pub definition_fingerprint: &'a str,
    pub definition_updated_at: Option<i64>,
    pub is_manual: bool,
}

/// Authority verdict for an active `schedules.sqlite` run against the local
/// Loro/Flock repository, separating missing/unloaded stores from explicit
/// revocation or deletion.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScheduleRunAuthority {
    /// Local store holds a matching active read-only/catalog or partial match
    /// (for example a TS schedule outside Rust execution), so keep intact.
    Preserved,
    /// Local store holds authoritative deletion, disablement, supersession,
    /// import-fence, or machine-reassignment evidence.
    Invalidated,
    /// Local store cannot confirm or deny (room/workspace absent, other Loro
    /// store such as `loro-repo`, partial sync without revocation, or denied).
    Indeterminate,
}

/// A page of catalog rows with the total number of matches before pagination.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleListResult<T = ScheduleSummary> {
    pub schedules: Vec<T>,
    pub matched: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_offset: Option<usize>,
}

pub trait ScheduleRepoPort: Send + Sync {
    /// Returns public registry rows filtered by title without exposing message content.
    fn list_schedule_page(
        &self,
        _workspace_id: &WorkspaceId,
        _query: Option<&str>,
        _limit: usize,
        _offset: usize,
    ) -> PortResult<ScheduleListResult> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "schedule catalog unavailable",
        ))
    }

    fn get_schedule(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
    ) -> PortResult<Option<ScheduleRecord>>;
    /// Returns TS-authored schedules that satisfy the safe local execution subset.
    fn list_ts_executable_schedules(
        &self,
        _workspace_id: &WorkspaceId,
        _limit: usize,
        _offset: usize,
    ) -> PortResult<Vec<TsExecutableSchedule>> {
        Ok(Vec::new())
    }

    /// Returns one TS-authored schedule if it satisfies the safe local execution subset.
    fn get_ts_executable_schedule(
        &self,
        _workspace_id: &WorkspaceId,
        _schedule_id: &str,
    ) -> PortResult<Option<TsExecutableSchedule>> {
        Ok(None)
    }

    /// Returns one TS-authored schedule for execution, optionally admitting paused schedules for manual runs.
    fn get_ts_executable_schedule_for_run(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        allow_disabled: bool,
    ) -> PortResult<Option<TsExecutableSchedule>> {
        if allow_disabled {
            Ok(None)
        } else {
            self.get_ts_executable_schedule(workspace_id, schedule_id)
        }
    }

    /// Lists pending manual trigger requests persisted in the `:sr` registry Flock.
    fn list_ts_manual_run_requests(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<TsManualRunRequest>> {
        Ok(Vec::new())
    }

    /// Inspects whether the local repository has authoritative evidence to run,
    /// preserve, or invalidate an active ledger entry without conflating missing
    /// or unreadable external stores with explicit revocation.
    fn inspect_schedule_run_authority(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        expected: &ScheduleRunExpectation<'_>,
    ) -> PortResult<ScheduleRunAuthority> {
        if let Some(rec) = self.get_schedule(workspace_id, schedule_id)? {
            let active_match = (rec.enabled || expected.is_manual)
                && &rec.machine_id == expected.local_machine_id
                && rec.activation_id == expected.activation_id
                && rec.definition_fingerprint == expected.definition_fingerprint;
            return Ok(if active_match {
                ScheduleRunAuthority::Preserved
            } else {
                ScheduleRunAuthority::Invalidated
            });
        }
        Ok(ScheduleRunAuthority::Indeterminate)
    }

    fn propose_schedule(
        &self,
        input: &ScheduleProposalInput,
    ) -> PortResult<ScheduleProposalOutcome>;
    fn propose_schedule_edit(
        &self,
        workspace_id: &WorkspaceId,
        invoking_session_id: &SessionId,
        author: &UserId,
        schedule_id: &str,
        request_id: &str,
        patch: &ScheduleEditPatch,
    ) -> PortResult<ScheduleProposalOutcome>;
    fn pause_schedule(
        &self,
        workspace_id: &WorkspaceId,
        invoking_session_id: Option<&SessionId>,
        author: &UserId,
        schedule_id: &str,
        request_id: &str,
    ) -> PortResult<bool>;

    fn validate_schedule_draft(
        &self,
        _workspace_id: &WorkspaceId,
        _author: &UserId,
        _schedule_id: &str,
        _draft: &Value,
    ) -> PortResult<()> {
        Ok(())
    }

    fn has_ts_schedule_doc(
        &self,
        _workspace_id: &WorkspaceId,
        _schedule_id: &str,
    ) -> PortResult<bool> {
        Ok(false)
    }

    fn create_schedule(
        &self,
        _workspace_id: &WorkspaceId,
        _author: &UserId,
        _schedule_id: &str,
        _request_id: &str,
        _draft: &Value,
    ) -> PortResult<()> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "schedule repository unavailable",
        ))
    }

    fn edit_schedule(
        &self,
        _workspace_id: &WorkspaceId,
        _author: &UserId,
        _schedule_id: &str,
        _request_id: &str,
        _draft: &Value,
    ) -> PortResult<()> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "schedule repository unavailable",
        ))
    }

    fn resume_schedule(
        &self,
        _workspace_id: &WorkspaceId,
        _author: &UserId,
        _schedule_id: &str,
        _request_id: &str,
    ) -> PortResult<bool> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "schedule repository unavailable",
        ))
    }

    fn delete_schedule(
        &self,
        _workspace_id: &WorkspaceId,
        _author: &UserId,
        _schedule_id: &str,
    ) -> PortResult<()> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "schedule repository unavailable",
        ))
    }

    fn request_run(
        &self,
        _workspace_id: &WorkspaceId,
        _author: &UserId,
        _schedule_id: &str,
        _manual_run_id: &str,
    ) -> PortResult<()> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "schedule repository unavailable",
        ))
    }
}

#[derive(Default)]
pub struct UnavailableScheduleRepo;

impl ScheduleRepoPort for UnavailableScheduleRepo {
    fn get_schedule(
        &self,
        _workspace_id: &WorkspaceId,
        _schedule_id: &str,
    ) -> PortResult<Option<ScheduleRecord>> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "schedule repository unavailable",
        ))
    }

    fn inspect_schedule_run_authority(
        &self,
        _workspace_id: &WorkspaceId,
        _schedule_id: &str,
        _expected: &ScheduleRunExpectation<'_>,
    ) -> PortResult<ScheduleRunAuthority> {
        Ok(ScheduleRunAuthority::Indeterminate)
    }

    fn propose_schedule(
        &self,
        _input: &ScheduleProposalInput,
    ) -> PortResult<ScheduleProposalOutcome> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "schedule repository unavailable",
        ))
    }

    fn propose_schedule_edit(
        &self,
        _workspace_id: &WorkspaceId,
        _invoking_session_id: &SessionId,
        _author: &UserId,
        _schedule_id: &str,
        _request_id: &str,
        _patch: &ScheduleEditPatch,
    ) -> PortResult<ScheduleProposalOutcome> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "schedule repository unavailable",
        ))
    }

    fn pause_schedule(
        &self,
        _workspace_id: &WorkspaceId,
        _invoking_session_id: Option<&SessionId>,
        _author: &UserId,
        _schedule_id: &str,
        _request_id: &str,
    ) -> PortResult<bool> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "schedule repository unavailable",
        ))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(tag = "scope", rename_all = "kebab-case")]
pub enum DataPlaneRoom {
    Meta,
    Doc {
        #[serde(rename = "docId")]
        doc_id: String,
    },
    FlockDoc {
        #[serde(rename = "flockDocId")]
        flock_doc_id: String,
    },
    RoostStream {
        #[serde(rename = "sessionId")]
        session_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum DataPlaneDelta {
    DocUpdate {
        #[serde(rename = "dataBase64")]
        data_base64: String,
    },
    FlockJson {
        bundle: Value,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DataPlaneSyncResult {
    pub server_version: Option<String>,
    pub payload: Option<DataPlaneDelta>,
}

/// Deployment type published in machine metadata. It does not confer permissions.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MachineHostType {
    #[default]
    User,
    Cloud,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalMachineRegistration {
    #[serde(default)]
    pub host_type: MachineHostType,
    pub machine_id: String,
    pub machine_name: String,
    pub owner_user_id: String,
    pub cli_version: String,
    pub os: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoroMetaSessionInfo {
    pub session_id: String,
    pub machine_id: String,
    #[serde(default)]
    pub owner_user_id: Option<String>,
    pub agent_config_id: Option<String>,
    pub cli_type: String,
    pub agent_type: String,
    #[serde(default)]
    pub project_kind: Option<String>,
    pub local_project_id: Option<String>,
    pub local_project_path: Option<String>,
    #[serde(default)]
    pub use_worktree: bool,
    #[serde(default)]
    pub is_worktree: bool,
    #[serde(default)]
    pub project_branch: Option<String>,
    #[serde(default)]
    pub base_branch: Option<String>,
    #[serde(default)]
    pub branch_name: Option<String>,
    #[serde(default)]
    pub parent_session_id: Option<String>,
    #[serde(default)]
    pub repo_full_name: Option<String>,
    #[serde(default)]
    pub gitlab_base_url: Option<String>,
    #[serde(default)]
    pub gitlab_repo_path: Option<String>,
    pub acp_session_id: Option<String>,
    pub history_backend: Option<String>,
    pub message_queue_updated_at: Option<u64>,
    pub latest_user_msg_id: Option<String>,
    pub last_handled_user_msg_id: Option<String>,
    /// The execution claim left behind by an interrupted host process.
    #[serde(default)]
    pub processing_user_msg_id: Option<String>,
    pub last_canceled_turn: Option<String>,
    pub is_archived: bool,
    #[serde(default)]
    pub is_deleted: bool,
}

/// Active and tombstoned machine-owned sessions collected from a single Meta scan.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct MachineSessionLifecycleScan {
    pub active: Vec<LoroMetaSessionInfo>,
    pub tombstoned: Vec<LoroMetaSessionInfo>,
}

/// Repository + runtime branch eligible for PR/MR branch discovery.
/// `branch` is ALWAYS the session's `branchName` (or member `branch` for Project groups), never `baseBranch`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MachinePrDiscoveryRepo {
    #[serde(default)]
    pub member_id: Option<String>,
    pub provider: String,
    pub base_url: String,
    pub repo_path: String,
    pub branch: String,
}

/// Slim PR-polling projection for one active, non-archived, machine-owned session in Meta.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MachinePrPollSessionMeta {
    pub session_id: SessionId,
    pub owner_user_id: UserId,
    #[serde(default)]
    pub parent_session_id: Option<String>,
    pub linked_pull_requests: Vec<SessionPullRequestLink>,
    pub unlinked_pr_keys: std::collections::BTreeSet<String>,
    pub pr_link_raw_keys: Vec<String>,
    #[serde(default)]
    pub discovery_branch: Option<String>,
    #[serde(default)]
    pub local_project_id: Option<String>,
    #[serde(default)]
    pub discovery_repos: Vec<MachinePrDiscoveryRepo>,
    #[serde(default)]
    pub last_message_at_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoroPendingUserTurn {
    pub turn_id: String,
    pub user_id: Option<String>,
    pub prompt: String,
    #[serde(default)]
    pub input_blocks: Vec<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mcp_server_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_config_id: Option<String>,
    pub cli_type: Option<String>,
    pub agent_type: Option<String>,
    pub mode_id: Option<String>,
    pub model_id: Option<String>,
    pub config_option_values: std::collections::BTreeMap<String, Value>,
    pub status: String,
}

/// An RPC can precede history replication. Once a row exists, its stored
/// status and content own dispatch, even when the row is still uncommitted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RpcTurnState {
    AwaitingHistory,
    InHistory,
    Retired,
}

/// ACP config option ids that may carry a secret and so are never stored or echoed.
pub fn is_sensitive_acp_config_id(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    lower.contains("api_key")
        || lower.contains("api-key")
        || lower.contains("apikey")
        || lower.contains("auth")
        || lower.contains("bearer")
        || lower.contains("credential")
        || lower.contains("password")
        || lower.contains("passwd")
        || lower.contains("secret")
        || lower.contains("token")
}

/// Reads the explicit agent configuration ID from a turn input configuration.
pub fn read_turn_agent_config_id(config: Option<&Value>) -> Option<String> {
    config
        .and_then(|config| config.get("agentConfigId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
}

/// Reads the explicit MCP selection from a turn input configuration.
pub fn read_turn_mcp_server_ids(config: Option<&Value>) -> Vec<String> {
    config
        .and_then(|config| config.get("mcpServerIds"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDocAutomationTurnProbe {
    pub doc_present: bool,
    pub in_message_queue: bool,
    pub mq_unreadable: bool,
    pub in_doc_history: bool,
    pub canceled_in_doc: bool,
    pub ledger_present: bool,
    pub processing_active: bool,
    #[serde(default)]
    pub processing_matches: bool,
    pub handled_by_meta: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doc_turn_outcome: Option<TurnTerminalOutcome>,
    pub pending_in_meta: bool,
    pub queue_paused: bool,
    pub deleted_or_archived: bool,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoroSessionControlSnapshot {
    pub cancel_request_id: Option<String>,
    pub cancel_turn_id: Option<String>,
    pub cancel_pause_inbox: Option<bool>,
    /// Paused and edited drafts still represent a user's newer intent.
    #[serde(default)]
    pub has_queued_drafts: bool,
    pub queued_count: usize,
}

/// Read-only snapshot of a session Loro document's history and unpromoted queue.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDocReadSnapshot {
    pub history: Vec<Value>,
    pub queued_count: usize,
}

#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum LoroSessionDocMutation {
    SetUserTurnStatus {
        turn_id: String,
        status: String,
        mark_read: bool,
    },
    /// Conditionally promotes an unstarted `pending_apply` user turn to `pending`
    /// (`onlyPendingApply`), returning `Some("promoted")` on match or `None` if settled/vetoed.
    PromotePendingApplyUserTurn {
        turn_id: String,
    },
    /// Updates a user turn's status only when its current status is `pending_apply`.
    SetUserTurnStatusIfPendingApply {
        turn_id: String,
        status: String,
    },
    EnsureAssistantTurn {
        assistant_id: String,
        user_turn_id: String,
        timestamp: String,
        started_at: u64,
        model_info: Option<Value>,
    },
    AppendAssistantText {
        assistant_id: String,
        text: String,
    },
    AppendAssistantThought {
        assistant_id: String,
        text: String,
    },
    /// Appends structured items (such as `image_group`) to an existing assistant turn.
    /// Returns `Some("matched")` when the target assistant entry exists, `None` otherwise.
    AppendAssistantItems {
        assistant_id: String,
        items: Vec<Value>,
    },
    /// Flips a local-transport `file` block to `r2`, adopting `relay_file_id`,
    /// removing `machineId`, and attaching optional `encryption` metadata.
    /// Returns `Some("flipped")` when at least one matching block was updated.
    FlipLocalFileToR2 {
        file_id: String,
        relay_file_id: String,
        machine_id: String,
        #[serde(default)]
        encryption: Option<Value>,
    },
    /// Promotes a local-transport `image` block to `r2` across history entries
    /// and the message queue, updating `imageId`, `transport`, `sizeBytes`, and
    /// optional `width`/`height`. Returns `Some("promoted")` when updated.
    PromoteLocalImageToR2 {
        local_image_id: String,
        machine_id: String,
        image_id: String,
        size_bytes: u64,
        #[serde(default)]
        width: Option<u32>,
        #[serde(default)]
        height: Option<u32>,
    },
    UpsertAssistantToolCall {
        assistant_id: String,
        tool_call_id: String,
        title: Option<String>,
        status: String,
        kind: Option<String>,
        raw_input: Option<Value>,
        raw_output: Option<Value>,
        content: Option<Value>,
        #[serde(default)]
        meta: Option<Value>,
        #[serde(default)]
        locations: Vec<Value>,
        #[serde(default)]
        tool_name: Option<String>,
        permission_request: Option<Value>,
        now_ms: u64,
    },
    UpsertAssistantPlan {
        assistant_id: String,
        entries: Vec<Value>,
    },
    AddAssistantTokenUsage {
        assistant_id: String,
        add: Value,
    },
    ApplySubagentEvent {
        assistant_id: Option<String>,
        event: Value,
        now_ms: u64,
    },
    FinishAssistantTurn {
        assistant_id: String,
        ended_at: u64,
        error_text: Option<String>,
    },
    /// Records the adapter's turn id on an assistant entry: the boundary a later
    /// `session/fork` or edit-and-resend forks at.
    SetAssistantAcpTurnId {
        assistant_id: String,
        acp_turn_id: String,
    },
    /// Updates an assistant entry's `fileDiff` list in place without replacing `items`.
    SetAssistantFileDiff {
        assistant_id: String,
        file_diff: Vec<Value>,
    },
    /// Atomically replaces the history from user turn `from_turn_id` to the end with a
    /// new pending user turn.
    ReplaceEditableTail {
        from_turn_id: String,
        turn_id: String,
        user_id: String,
        text: String,
        input_config: Value,
        timestamp: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        e2ee_intent: Option<String>,
    },
    PromoteFirstQueuedMessage {
        new_turn_id: String,
        timestamp: String,
        #[serde(default)]
        now_ms: Option<u64>,
    },
    AppendInterruptedContinuation {
        interrupted_turn_id: String,
        continuation_turn_id: String,
        user_id: Option<String>,
        text: String,
        timestamp: String,
    },
    UpsertSystemNotice {
        notice_id: String,
        entry: Value,
        before_turn_id: Option<String>,
    },
    /// Replaces the `worktree_script` entry with the same id, or inserts it.
    UpsertWorktreeScript {
        entry: Value,
        before_turn_id: Option<String>,
    },
    UpsertTurnSystemNotice {
        notice_id: String,
        #[serde(default)]
        user_turn_id: Option<String>,
        timestamp: String,
        name: String,
        meta: Value,
    },
    UpsertThreadGoal {
        goal: Value,
        #[serde(default)]
        target_turn_id: Option<String>,
        fallback_id: String,
        timestamp: String,
    },
    ClearThreadGoal {
        thread_id: String,
        updated_at: u64,
    },
    AppendUserTurn {
        turn_id: String,
        user_id: String,
        #[serde(default)]
        author: Option<Value>,
        status: String,
        text: String,
        #[serde(default)]
        items: Option<Vec<Value>>,
        input_config: Value,
        timestamp: String,
    },
    AppendSignedUserTurn {
        turn_id: String,
        user_id: String,
        #[serde(default)]
        author: Option<Value>,
        status: String,
        text: String,
        #[serde(default)]
        items: Option<Vec<Value>>,
        input_config: Value,
        timestamp: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        e2ee_intent: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        derived_from: Option<Value>,
    },
    EnqueueMqMessage {
        item: Value,
    },
    WithdrawMqMessage {
        operation_id: String,
        turn_id: String,
    },
    EnsurePreparedHistoryEntries {
        entries: Vec<Value>,
    },
    /// Stores turns imported from an agent with the state the next import compares against.
    /// Fails when the session no longer has `expected_turns` turns.
    ImportExternalHistory {
        expected_turns: usize,
        /// Drop the turns already there instead of appending to them.
        replace: bool,
        turns: Vec<Value>,
        cursor: Value,
        /// Model, mode and options in use, and the user turn they belong to.
        runtime_config: Option<(String, Value)>,
    },
}

/// Conditional late-repair request evaluated at the storage write point against current
/// Meta ownership/fences and the target row's uncommitted/awaiting state.
#[derive(Debug, Clone, PartialEq)]
pub struct LoroUserTurnStatusRepair {
    pub turn_id: String,
    pub target_status: String,
    pub mark_read: bool,
    pub expected_machine_id: String,
    pub fallback_is_roost: bool,
    pub expected_row_status: Option<String>,
    pub exact_row_status: bool,
    pub expected_turn_stamp: Option<Value>,
    pub check_turn_stamp: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct LoroUserTurnRepairOutcome {
    pub applied: bool,
    pub is_roost: bool,
}

pub fn is_meta_map_excluding_turn(
    fields: &serde_json::Map<String, Value>,
    workspace_id: &str,
    turn_id: &str,
) -> bool {
    let fence = fields.get("importFence");
    let fence_matches = !workspace_id.is_empty()
        && fence
            .and_then(|value| value.get("workspaceId"))
            .and_then(Value::as_str)
            == Some(workspace_id);
    if fence_matches
        && fence
            .and_then(|value| value.get("turnIds"))
            .and_then(Value::as_array)
            .is_some_and(|arr| arr.iter().any(|id| id.as_str() == Some(turn_id)))
    {
        return true;
    }
    if fields
        .get("lastMissingHistoryUserMsgId")
        .and_then(Value::as_str)
        == Some(turn_id)
        || fields
            .get("missingHistoryUserMsgIds")
            .and_then(Value::as_object)
            .and_then(|map| map.get(turn_id))
            .and_then(Value::as_bool)
            == Some(true)
    {
        return true;
    }
    let external = fields.get("externalHistory");
    let provider = external.and_then(|value| value.get("provider"));
    let replay_prefix = external
        .and_then(|value| value.get("sourceAcpSessionId"))
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .and_then(|id| {
            let cli = provider?.get("cliType")?.as_str()?;
            let agent = provider?.get("agentType")?.as_str()?;
            Some(format!("{cli}:{agent}:{id}:turn:"))
        });
    replay_prefix.is_some_and(|prefix| turn_id.starts_with(&prefix))
}

pub fn is_user_turn_repair_candidate_entry(
    entry: &Value,
    expected: &LoroUserTurnStatusRepair,
) -> bool {
    if entry.get("role").and_then(Value::as_str) != Some("user")
        || entry
            .pointer("/inputConfig/_lodyDeliveryKind")
            .and_then(Value::as_str)
            == Some("steer")
    {
        return false;
    }
    if expected.check_turn_stamp && entry.get("timestamp") != expected.expected_turn_stamp.as_ref()
    {
        return false;
    }
    let row_status = entry.get("status").and_then(Value::as_str);
    let still_awaiting = match row_status {
        Some("pending" | "seen" | "processing") => true,
        Some("prepared" | "pending_apply") if !expected.exact_row_status => true,
        None => {
            entry.get("read").and_then(Value::as_bool) == Some(false) || !expected.exact_row_status
        }
        _ => false,
    };
    if !still_awaiting {
        return false;
    }
    if expected.exact_row_status {
        row_status == expected.expected_row_status.as_deref()
    } else {
        match expected.expected_row_status.as_deref() {
            Some("pending") => matches!(row_status, Some("pending") | None),
            Some(exp) => row_status == Some(exp),
            None => row_status.is_none(),
        }
    }
}

/// Readiness state of `{workspaceId}:wf:workspace` before evaluating
/// local-project references.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkspaceCatalogBaselineStatus {
    /// Remote sync completed an authoritative bootstrap for `wf:workspace` in
    /// this process (authoritative even if the remote stream was empty).
    RemoteBootstrapped,
    /// Remote sync is expected or active for this workspace and has not
    /// completed its `wf:workspace` bootstrap yet.
    RemoteSyncPending,
    /// `wf:workspace` exists locally in storage with no pending remote sync.
    LocalRoomPresent,
    /// `wf:workspace` does not exist locally and no remote bootstrap has
    /// completed for it.
    Missing,
}

/// Connection-scoped remote sync readiness for a room (`:sr`, `schedule-<id>`, etc.).
///
/// Mirrors TS `schedule-sync-gate.ts`: a completed sync from an earlier
/// connection generation does NOT authorize a disconnected or newly reconnecting
/// generation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteRoomConnectionSyncStatus {
    /// No remote sync lifecycle is tracking this room.
    Unmanaged,
    /// Remote sync for `generation` is pending, disconnected, or reconnecting.
    Syncing { generation: u64 },
    /// Remote sync for `generation` completed initial bootstrap and live catch-up
    /// on the current active connection.
    Synced { generation: u64 },
}

/// Observer generation status for a room on a [`DataPlanePushSink`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoomObserverGeneration {
    /// Sink does not track link/watcher generations.
    Unsupported,
    /// Generation-aware sink currently has no active uncancelled observer on a live link.
    Inactive,
    /// Generation-aware sink has an active observer bound to this monotonic link generation.
    Active(u64),
}

pub trait DataPlanePushSink: Send + Sync {
    fn notify_room_updated(&self, workspace_id: &str, room: DataPlaneRoom);
    fn push_session_presence(&self, workspace_id: &str, session_id: &str, status: Option<Value>);

    /// Retain an observer subscription on an actively joined/watched room.
    fn retain_room_observer(&self, _workspace_id: &str, _room: DataPlaneRoom) {}

    /// Release a previously retained local observer subscription on a room.
    fn release_room_observer(&self, _workspace_id: &str, _room: DataPlaneRoom) {}

    /// Returns the live link generation owning an active observer on `room`, if tracked.
    fn room_observer_generation(
        &self,
        _workspace_id: &str,
        _room: &DataPlaneRoom,
    ) -> RoomObserverGeneration {
        RoomObserverGeneration::Unsupported
    }

    /// Request an on-demand catch-up pull for an observed room and wait up to
    /// `timeout_ms` for remote state to reach the local replica while retaining
    /// the room transiently for at most `retain_ms`.
    fn sync_room_for_read_blocking(
        &self,
        _workspace_id: &str,
        _room: DataPlaneRoom,
        _timeout_ms: u64,
        _retain_ms: u64,
    ) -> PortResult<()> {
        Ok(())
    }

    /// Push local changes for `room` and wait up to `timeout_ms` for the remote write result.
    fn push_room_blocking(
        &self,
        _workspace_id: &str,
        _room: DataPlaneRoom,
        _timeout_ms: u64,
    ) -> PortResult<()> {
        Err(PortError::capability_unavailable("push_room_blocking"))
    }

    /// Pulls a workspace-bundle room (`Meta`, `Doc`, or `FlockDoc`) from remote before export.
    fn sync_bundle_room_for_read_blocking(
        &self,
        _workspace_id: &str,
        _room: DataPlaneRoom,
        _timeout_ms: u64,
    ) -> PortResult<()> {
        Ok(())
    }
}

/// Atomic snapshot of a TS schedule document's authorization records and Loro causal fence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TsScheduleAuthSnapshot {
    pub schedule_id: String,
    pub computed_fingerprint: Option<String>,
    pub owner_id: Option<String>,
    pub machine_id: Option<String>,
    pub enabled: Option<bool>,
    pub local_project_id: Option<String>,
    pub oplog_version_bytes: Vec<u8>,
    pub selected_definition: Option<Value>,
    pub selected_manual: Option<Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AcpModelSelectState {
    Absent,
    Empty,
    Populated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AcpCatalogSummary {
    pub has_modes: bool,
    pub has_models: bool,
    pub has_config_options: bool,
    pub model_select: AcpModelSelectState,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AcpCapabilityRegressionKind {
    EmptyCatalog,
    MissingModelCatalog,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DegradedAcpStartupReason {
    EmptyModelSelectOption,
    MissingCachedModelCatalog,
    MissingRequestedModelCatalog,
}

impl DegradedAcpStartupReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::EmptyModelSelectOption => "empty_model_select_option",
            Self::MissingCachedModelCatalog => "missing_cached_model_catalog",
            Self::MissingRequestedModelCatalog => "missing_requested_model_catalog",
        }
    }
}

impl AcpCatalogSummary {
    pub fn from_json(entry: &Value) -> Self {
        let Some(obj) = entry.as_object() else {
            return Self {
                has_modes: false,
                has_models: false,
                has_config_options: false,
                model_select: AcpModelSelectState::Absent,
            };
        };
        let has_modes = obj
            .get("modes")
            .and_then(Value::as_array)
            .is_some_and(|items| !items.is_empty());
        let has_models = obj
            .get("models")
            .and_then(Value::as_array)
            .is_some_and(|items| !items.is_empty());
        let options = obj.get("configOptions").and_then(Value::as_array);
        let has_config_options = options.is_some_and(|items| !items.is_empty());
        let mut model_select = AcpModelSelectState::Absent;
        if let Some(opts) = options {
            for opt in opts {
                if opt.get("category").and_then(Value::as_str) == Some("model")
                    && opt.get("type").and_then(Value::as_str) == Some("select")
                {
                    let populated = opt
                        .get("options")
                        .and_then(Value::as_array)
                        .is_some_and(|choices| !choices.is_empty());
                    if !populated {
                        model_select = AcpModelSelectState::Empty;
                        break;
                    }
                    model_select = AcpModelSelectState::Populated;
                }
            }
        }
        Self {
            has_modes,
            has_models,
            has_config_options,
            model_select,
        }
    }

    pub fn from_parts(
        has_modes: bool,
        has_models: bool,
        config_options: &[crate::execution::AcpConfigOptionSummary],
    ) -> Self {
        let mut model_select = AcpModelSelectState::Absent;
        for opt in config_options {
            if opt.category.as_deref() == Some("model") && opt.option_type == "select" {
                if opt.options.is_empty() {
                    model_select = AcpModelSelectState::Empty;
                    break;
                }
                model_select = AcpModelSelectState::Populated;
            }
        }
        Self {
            has_modes,
            has_models,
            has_config_options: !config_options.is_empty(),
            model_select,
        }
    }

    pub fn has_empty_model_select(self) -> bool {
        self.model_select == AcpModelSelectState::Empty
    }

    pub fn is_empty_catalog(self) -> bool {
        self.has_empty_model_select()
            || !(self.has_modes || self.has_models || self.has_config_options)
    }

    pub fn has_usable_model_catalog(self) -> bool {
        !self.has_empty_model_select()
            && (self.has_models || self.model_select == AcpModelSelectState::Populated)
    }

    /// Returns why replacing `existing` with `self` would regress a usable ACP capability
    /// snapshot, or `None` when the replacement is safe. Same-`sourceVersion` capability
    /// writes must never overwrite a usable row when this returns `Some`.
    pub fn regression_from(self, existing: Self) -> Option<AcpCapabilityRegressionKind> {
        if self.is_empty_catalog() && !existing.is_empty_catalog() {
            return Some(AcpCapabilityRegressionKind::EmptyCatalog);
        }
        if !self.has_usable_model_catalog() && existing.has_usable_model_catalog() {
            return Some(AcpCapabilityRegressionKind::MissingModelCatalog);
        }
        None
    }
}

/// Whether an `acpCapability` entry reports no usable catalog — no model, mode or config
/// option at all, or a model select with no choices — as agents do when a network blip or
/// an auth lag kept them from reading it. Mirrors the TS `isEmptyAcpCapabilityCatalog`.
pub fn is_empty_acp_capability_catalog(entry: &Value) -> bool {
    AcpCatalogSummary::from_json(entry).is_empty_catalog()
}

/// Whether an `acpCapability` entry exposes at least one selectable model (via `models` or a
/// non-empty `model` select option) without advertising an empty `model` select.
/// Mirrors the TS `hasUsableAcpModelCatalog`.
pub fn has_usable_acp_model_catalog(entry: &Value) -> bool {
    AcpCatalogSummary::from_json(entry).has_usable_model_catalog()
}

/// Whether replacing `existing` with `incoming` would regress a usable ACP capability snapshot
/// into an empty catalog or drop its usable model catalog.
/// Mirrors the TS `classifyAcpCapabilityRegression`.
pub fn is_degraded_acp_capability_regression(incoming: &Value, existing: &Value) -> bool {
    AcpCatalogSummary::from_json(incoming)
        .regression_from(AcpCatalogSummary::from_json(existing))
        .is_some()
}

/// Classifies a freshly opened ACP session whose capabilities indicate a degraded startup.
/// `read_cached` is called only when live capabilities lack a usable model catalog.
pub fn classify_degraded_acp_startup(
    observed: &crate::execution::AcpObservedSessionCapabilities,
    cfg: &crate::execution::AgentConfigRecord,
    requested_model_id: Option<&str>,
    read_cached: impl FnOnce() -> Option<Value>,
) -> Option<DegradedAcpStartupReason> {
    let live = observed.catalog_summary();
    if live.has_empty_model_select() {
        return Some(DegradedAcpStartupReason::EmptyModelSelectOption);
    }
    if live.has_usable_model_catalog() {
        return None;
    }
    let cached = read_cached();
    let cached_matches_agent = cached
        .as_ref()
        .and_then(Value::as_object)
        .is_some_and(|obj| {
            let cli_matches =
                obj.get("cliType").and_then(Value::as_str) == Some(cfg.cli_type.as_str());
            let agent_matches =
                obj.get("agentType").and_then(Value::as_str) == Some(cfg.agent_type.as_str());
            if !cli_matches || !agent_matches {
                return false;
            }
            if cfg.cli_type != "custom" {
                return true;
            }
            let cached_src = obj
                .get("sourceVersion")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let live_src = Some(observed.source_version.trim()).filter(|s| !s.is_empty());
            match (cached_src, live_src) {
                (Some(c), Some(l)) => c == l,
                _ => true,
            }
        });
    if cached_matches_agent
        && cached
            .as_ref()
            .is_some_and(|entry| AcpCatalogSummary::from_json(entry).has_usable_model_catalog())
    {
        return Some(DegradedAcpStartupReason::MissingCachedModelCatalog);
    }
    let has_requested_model = requested_model_id.is_some_and(|m| !m.trim().is_empty());
    let has_live_non_model = live.has_modes || live.has_config_options;
    if !cached_matches_agent && has_requested_model && has_live_non_model {
        return Some(DegradedAcpStartupReason::MissingRequestedModelCatalog);
    }
    None
}

/// A writer owned by one active turn. Dropping it releases any private replica.
pub type LoroSessionWriter =
    dyn Fn(&LoroSessionDocMutation) -> PortResult<Option<String>> + Send + Sync;

/// Tracks disk-full storage write failures (`SQLITE_FULL` / `ENOSPC`) surfaced
/// as the `storage_write_failed` runtime issue to Electron's storage guard.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StorageWriteFailureSnapshot {
    pub first_seen_at_ms: u64,
    pub last_seen_at_ms: u64,
    pub count: u64,
}

pub trait DataPlaneSyncPort: Send + Sync {
    /// Register the daemon's push sink so direct engine writes outside `runtime`
    /// still wake local and remote data-plane listeners.
    fn set_push_sink(&self, _sink: Arc<dyn DataPlanePushSink>) {}

    /// Detaches any previously installed push sink during daemon shutdown so
    /// long-lived hosts sharing the hub do not retain an `Arc` cycle.
    fn clear_push_sink(&self) {}

    /// Optionally reuse a replica across appends within a single plaintext Loro turn.
    /// Writes must be durable on return, even if the writer is never called again.
    fn session_doc_writer(
        self: Arc<Self>,
        _workspace_id: &WorkspaceId,
        _session_id: &str,
    ) -> Option<Arc<LoroSessionWriter>> {
        None
    }

    fn export_room_delta(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        have_version: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult>;

    fn import_room_delta(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        payload: DataPlaneDelta,
    ) -> PortResult<Option<String>>;

    fn flock_get_value(
        &self,
        _workspace_id: &WorkspaceId,
        _room: &DataPlaneRoom,
        _key: &[&str],
    ) -> PortResult<Option<Value>> {
        Ok(None)
    }

    fn flock_put_batch(
        &self,
        _workspace_id: &WorkspaceId,
        _room: &DataPlaneRoom,
        _entries: &[(&[&str], &Value)],
    ) -> PortResult<()> {
        Ok(())
    }

    fn flock_scan_prefix(
        &self,
        _workspace_id: &WorkspaceId,
        _room: &DataPlaneRoom,
        _prefix: &[&str],
    ) -> PortResult<Vec<(Vec<String>, Value)>> {
        Ok(Vec::new())
    }

    fn flock_delete_key(
        &self,
        _workspace_id: &WorkspaceId,
        _room: &DataPlaneRoom,
        _key: &[&str],
    ) -> PortResult<()> {
        Ok(())
    }

    fn storage_write_failure(&self) -> Option<StorageWriteFailureSnapshot> {
        None
    }

    fn mark_remote_room_sync_pending(
        &self,
        _workspace_id: &WorkspaceId,
        _room: &DataPlaneRoom,
    ) -> PortResult<()> {
        Ok(())
    }

    fn mark_remote_room_bootstrapped(
        &self,
        _workspace_id: &WorkspaceId,
        _room: &DataPlaneRoom,
    ) -> PortResult<()> {
        Ok(())
    }

    fn clear_remote_workspace_bootstrap(&self, _workspace_id: &WorkspaceId) -> PortResult<()> {
        Ok(())
    }

    fn inspect_workspace_catalog_baseline(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<WorkspaceCatalogBaselineStatus> {
        Ok(WorkspaceCatalogBaselineStatus::Missing)
    }

    /// Starts (or resets after disconnect) a connection-scoped remote sync
    /// generation for `room` and returns the monotonic generation token.
    fn begin_remote_room_sync_generation(
        &self,
        _workspace_id: &WorkspaceId,
        _room: &DataPlaneRoom,
    ) -> PortResult<u64> {
        Ok(0)
    }

    /// Marks `room` as synced on the current connection only if `generation`
    /// is still the active generation for `(workspace_id, room)`.
    fn mark_remote_room_connection_synced(
        &self,
        _workspace_id: &WorkspaceId,
        _room: &DataPlaneRoom,
        _generation: u64,
    ) -> PortResult<bool> {
        Ok(false)
    }

    /// Has the active live reader applied the last reported remote tail?
    /// This can turn false again after the initial connection sync succeeds.
    /// No watcher or no live confirmation support means false.
    fn remote_room_receive_confirmed(
        &self,
        _workspace_id: &WorkspaceId,
        _remote_id: &str,
        _room: &DataPlaneRoom,
    ) -> bool {
        false
    }

    /// Reads the connection-scoped sync status for `(workspace_id, room)`.
    fn remote_room_connection_sync_status(
        &self,
        _workspace_id: &WorkspaceId,
        _room: &DataPlaneRoom,
    ) -> PortResult<RemoteRoomConnectionSyncStatus> {
        Ok(RemoteRoomConnectionSyncStatus::Unmanaged)
    }

    fn register_local_machine(
        &self,
        _workspace_id: &WorkspaceId,
        _registration: &LocalMachineRegistration,
    ) -> PortResult<()> {
        Ok(())
    }

    fn encode_cloud_machine_presence(
        &self,
        mid: &str,
        instance: &str,
        now: u64,
        _resources: Option<&Value>,
    ) -> PortResult<Option<String>> {
        self.encode_local_machine_presence(mid, instance, now)
    }

    fn encode_local_machine_presence(
        &self,
        _machine_id: &str,
        _instance_id: &str,
        _now_ms: u64,
    ) -> PortResult<Option<String>> {
        Ok(None)
    }

    /// Ordinary cloud workspaces only, after the first machine Flock bootstrap.
    fn control_machine_agents(
        &self,
        _workspace_id: &WorkspaceId,
        _operation: Value,
    ) -> PortResult<Value> {
        Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            "Machine agents unavailable",
        ))
    }

    /// Control machine agents while publishing only `published_capabilities` into Meta.
    fn control_machine_agents_with_capabilities(
        &self,
        workspace_id: &WorkspaceId,
        operation: Value,
        _published_capabilities: &[&str],
    ) -> PortResult<Value> {
        self.control_machine_agents(workspace_id, operation)
    }

    /// Checks whether a shared execution item is approved for `workspace_id` on this machine.
    /// Plaintext workspaces return `Ok(true)`. Encrypted workspaces check the private agent
    /// store and record unapproved items in `awaiting`. Unknown mode or unreadable store fails
    /// closed (`Err(Unavailable)`).
    fn check_shared_execution_approved(
        &self,
        _workspace_id: &WorkspaceId,
        _item: Value,
    ) -> PortResult<bool> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "Execution approval store unavailable",
        ))
    }

    /// Runs one-time private Agent store migration when a workspace opens so
    /// existing plain builtin Agents remain launchable without waiting for the
    /// first `machine/agent-config` RPC.
    fn ensure_machine_agent_store_migrated(&self, _workspace_id: &WorkspaceId) -> PortResult<()> {
        Ok(())
    }

    /// Preparation may read a queued configuration. Session launch must not.
    fn read_provider_config(
        &self,
        ws: &WorkspaceId,
        mid: &str,
        id: &str,
    ) -> PortResult<Option<Value>> {
        self.read_agent_config(ws, mid, id)
    }

    fn read_agent_config(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
        _config_id: &str,
    ) -> PortResult<Option<Value>> {
        Ok(None)
    }

    /// Reads ready private launch configs when the machine's private store is
    /// active (`Ok(None)` when unmigrated, encrypted, or remote).
    fn read_private_machine_agent_configs(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
    ) -> PortResult<Option<Vec<Value>>> {
        Ok(None)
    }

    fn read_private_machine_provider_setup_configs(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
    ) -> PortResult<Vec<Value>> {
        Ok(Vec::new())
    }

    /// Reads `agentConfig` entries staged in an unmigrated (`version == 1 && !migrated`)
    /// private store on an ordinary workspace so implicit turn-config resolution
    /// considers private-only candidates alongside shared Flock/Meta rows without
    /// triggering migration.
    fn read_unmigrated_private_machine_agent_configs(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
    ) -> PortResult<Vec<Value>> {
        Ok(Vec::new())
    }

    /// Writes a machine's `acpCapability` row. An entry for which
    /// [`is_degraded_acp_capability_regression`] holds never replaces a usable row with the same
    /// `sourceVersion`: that row is kept and nothing is written.
    fn write_acp_capabilities(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
        _config_id: &str,
        _entry: &Value,
    ) -> PortResult<()> {
        Ok(())
    }

    fn write_acp_auth_methods(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
        _config_id: &str,
        _auth_methods: &Value,
    ) -> PortResult<()> {
        Ok(())
    }

    fn write_acp_model_config_options(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
        _config_id: &str,
        _source_version: &str,
        _per_model: &std::collections::BTreeMap<String, Value>,
    ) -> PortResult<()> {
        Ok(())
    }

    fn list_machine_sessions_needing_dispatch(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
    ) -> PortResult<Vec<LoroMetaSessionInfo>> {
        Ok(Vec::new())
    }

    fn read_local_project_root(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
        _local_project_id: &str,
    ) -> PortResult<Option<std::path::PathBuf>> {
        Ok(None)
    }

    fn read_pending_loro_session_turns(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &str,
    ) -> PortResult<Vec<LoroPendingUserTurn>> {
        Ok(Vec::new())
    }

    /// Checks whether the fast path can still supply this exact input.
    fn rpc_turn_state(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
    ) -> PortResult<RpcTurnState> {
        let pending = self.read_pending_loro_session_turns(workspace_id, session_id)?;
        Ok(if pending.iter().any(|turn| turn.turn_id == turn_id) {
            RpcTurnState::InHistory
        } else {
            RpcTurnState::AwaitingHistory
        })
    }

    fn read_loro_session_control(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &str,
    ) -> PortResult<LoroSessionControlSnapshot> {
        Ok(LoroSessionControlSnapshot::default())
    }

    /// `externalHistoryCursor` of an imported session, or null.
    fn read_external_history_cursor(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &str,
    ) -> PortResult<Value> {
        Ok(Value::Null)
    }

    /// Publish a targeted, non-pausing cancellation only while the admitted
    /// input is still ready and the observed control has not been superseded.
    fn interrupt_queued_turn(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &str,
        _user_turn_id: &str,
        _assistant_turn_id: &str,
        _previous_request_id: Option<&str>,
        _request_id: &str,
    ) -> PortResult<bool> {
        Ok(false)
    }

    /// Atomically publish a diff summary only while the owner metadata still matches.
    /// Unsupported writers must skip the refresh instead of replacing a stale projectRun.
    fn compare_and_update_diff_stats(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &str,
        _expected: &serde_json::Map<String, Value>,
        _fields: &std::collections::BTreeMap<String, Value>,
    ) -> PortResult<bool> {
        Ok(false)
    }

    fn update_loro_session_meta_fields(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &str,
        _fields: &std::collections::BTreeMap<String, Value>,
    ) -> PortResult<()> {
        Ok(())
    }

    fn session_preview(
        &self,
        _ws: &WorkspaceId,
        _sid: &str,
        _state: Option<&Value>,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("session preview"))
    }

    fn mutate_loro_session_doc(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &str,
        _is_roost: bool,
        _mutation: &LoroSessionDocMutation,
    ) -> PortResult<Option<String>> {
        Ok(None)
    }

    /// Discards legacy `archiveSession` / `deleteSession` machine commands
    /// without mutating session state and returns the number of flock rows removed.
    fn discard_legacy_machine_flock_session_commands(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
    ) -> PortResult<usize> {
        Ok(0)
    }

    fn encode_session_presence(
        &self,
        _machine_id: &str,
        _instance_id: &str,
        _session_id: &str,
        _status: Option<&Value>,
        _now_ms: u64,
    ) -> PortResult<Option<String>> {
        Ok(None)
    }

    fn read_session_meta_entry(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &str,
    ) -> PortResult<Option<LoroMetaSessionInfo>> {
        Ok(None)
    }

    /// Returns `true` only when the workspace Meta room explicitly records `e[doc_id] == false`.
    /// Absent `e` rows (even when `m[doc_id]` rows exist) and missing Meta rooms return `Ok(false)`.
    fn is_meta_doc_deleted(&self, _workspace_id: &WorkspaceId, _doc_id: &str) -> PortResult<bool> {
        Ok(false)
    }

    /// Deletes a non-Meta room via the underlying engine (`ClientRequest::DeleteRoom`).
    fn delete_room(&self, _workspace_id: &WorkspaceId, _room: &DataPlaneRoom) -> PortResult<()> {
        Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            "delete_room not supported",
        ))
    }

    fn read_loro_session_history_entries(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &str,
    ) -> PortResult<Vec<Value>> {
        Ok(Vec::new())
    }

    /// Read only the requested turn. A permission request ID can be reused in other turns.
    fn read_loro_session_history_entry(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
    ) -> PortResult<Option<Value>> {
        Ok(self
            .read_loro_session_history_entries(workspace_id, session_id)?
            .into_iter()
            .rev()
            .find(|entry| entry["id"] == turn_id))
    }

    /// Try a single live scan. False means the caller must discard every
    /// provisional row and switch to an immutable snapshot.
    fn try_visit_live_sessions(
        &self,
        workspace_id: &WorkspaceId,
        visit: &mut dyn FnMut(&str, &serde_json::Map<String, Value>),
    ) -> PortResult<bool> {
        self.visit_workspace_session_meta_fields(workspace_id, visit)?;
        Ok(true)
    }

    /// Visit active sessions from one read snapshot. Discard collected results on error.
    fn visit_workspace_session_meta_fields(
        &self,
        workspace_id: &WorkspaceId,
        visit: &mut dyn FnMut(&str, &serde_json::Map<String, Value>),
    ) -> PortResult<()> {
        for (id, fields) in self.list_workspace_session_meta_fields(workspace_id)? {
            visit(&id, &fields);
        }
        Ok(())
    }

    fn list_workspace_session_meta_fields(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<(String, serde_json::Map<String, Value>)>> {
        Ok(Vec::new())
    }

    /// Lists loaded or persisted workspace IDs in priority order without creating storage files.
    fn list_known_workspace_ids(&self) -> Vec<WorkspaceId> {
        Vec::new()
    }

    fn read_session_meta_fields_map(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &str,
    ) -> PortResult<Option<serde_json::Map<String, Value>>> {
        Ok(None)
    }

    fn read_session_doc_snapshot_fields(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &str,
    ) -> PortResult<Option<SessionDocReadSnapshot>> {
        Ok(None)
    }

    /// Writes and commits the `notification` map on the session control document
    /// (desktop terminal notification payload, before `SessionMeta.notificationId` is updated).
    fn publish_terminal_notification(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &str,
        _notification: &Value,
    ) -> PortResult<()> {
        Ok(())
    }

    /// Reads the `notification` map from the session control document, if present.
    fn read_terminal_notification(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &str,
    ) -> PortResult<Option<Value>> {
        Ok(None)
    }

    fn read_history_entries(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        is_roost: bool,
    ) -> PortResult<Vec<Value>> {
        if is_roost {
            self.roost_read_raw_entries(workspace_id, session_id)
        } else {
            self.read_loro_session_history_entries(workspace_id, session_id)
        }
    }

    fn roost_read_raw_entries(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &str,
    ) -> PortResult<Vec<Value>> {
        Ok(Vec::new())
    }

    fn roost_read_raw_entry_records(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<Vec<RoostRawEntryRecord>> {
        Ok(self
            .roost_read_raw_entries(workspace_id, session_id)?
            .into_iter()
            .map(|entry| RoostRawEntryRecord {
                roost_turn_id: String::new(),
                entry,
            })
            .collect())
    }

    fn roost_append_raw_entry(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &str,
        _entry: &Value,
    ) -> PortResult<()> {
        Ok(())
    }

    fn roost_upsert_raw_entry(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        entry: &Value,
    ) -> PortResult<()> {
        self.roost_append_raw_entry(workspace_id, session_id, entry)
    }

    fn roost_replace_raw_entries(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &str,
        _entries: &[Value],
    ) -> PortResult<()> {
        Ok(())
    }

    fn roost_is_plaintext_sync_allowed(&self, _workspace_id: &WorkspaceId) -> PortResult<bool> {
        Ok(false)
    }

    /// Reads an atomic Loro snapshot and `scheduleAuthorizations` selection for E2EE checks.
    fn inspect_ts_schedule_authorization(
        &self,
        _workspace_id: &WorkspaceId,
        _schedule_id: &str,
        _manual_run_key: Option<&str>,
    ) -> PortResult<Option<TsScheduleAuthSnapshot>> {
        Err(PortError::capability_unavailable(
            "tsScheduleAuthInspection",
        ))
    }

    /// Checks that no `definition`, `prompt`, `message`, or selected declaration changed since `snapshot`.
    fn ts_schedule_doc_unchanged_since(
        &self,
        _workspace_id: &WorkspaceId,
        _schedule_id: &str,
        _manual_run_key: Option<&str>,
        _snapshot: &TsScheduleAuthSnapshot,
    ) -> PortResult<bool> {
        Err(PortError::capability_unavailable(
            "tsScheduleAuthInspection",
        ))
    }

    /// Returns the workspace security mode visible to the data plane.
    fn workspace_bundle_security_mode(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<WorkspaceSecurityMode> {
        Ok(WorkspaceSecurityMode::Plaintext)
    }

    /// Verifies the workspace is unlocked and readable enough to export a plaintext bundle.
    fn check_workspace_bundle_export_ready(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        match self.workspace_bundle_security_mode(workspace_id)? {
            WorkspaceSecurityMode::Plaintext => Ok(()),
            WorkspaceSecurityMode::Encrypted { .. } | WorkspaceSecurityMode::Unknown => {
                Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "workspace bundle export is only supported for plaintext workspaces in Rust daemon yet",
                ))
            }
        }
    }

    /// Verifies the workspace is unlocked and writable enough to import a plaintext bundle.
    fn check_workspace_bundle_import_ready(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        match self.workspace_bundle_security_mode(workspace_id)? {
            WorkspaceSecurityMode::Plaintext => Ok(()),
            WorkspaceSecurityMode::Encrypted { .. } | WorkspaceSecurityMode::Unknown => {
                Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "workspace bundle import is only supported for plaintext workspaces in Rust daemon yet",
                ))
            }
        }
    }

    /// Exports raw CRDT room snapshots and metadata for a workspace bundle without mutating state.
    fn export_workspace_bundle_rooms(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<WorkspaceBundleEngineExport> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "raw workspace bundle export is not supported by this data plane",
        ))
    }

    fn list_workspace_bundle_sync_rooms(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<DataPlaneRoom>> {
        Ok(Vec::new())
    }

    /// Plans a workspace bundle import on detached copies without mutating the target workspace.
    fn plan_workspace_bundle_import(
        &self,
        _workspace_id: &WorkspaceId,
        _request: &WorkspaceBundleImportPlanRequest,
    ) -> PortResult<WorkspaceBundleImportPlanResult> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "raw workspace bundle import planning is not supported by this data plane",
        ))
    }

    /// Applies one planned room merge into the target workspace.
    fn apply_workspace_bundle_room(
        &self,
        _workspace_id: &WorkspaceId,
        _request: &WorkspaceBundleApplyRoomRequest<'_>,
    ) -> PortResult<()> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "raw workspace bundle room import is not supported by this data plane",
        ))
    }

    /// Records the visible workspace import receipt in the target workspace catalog.
    fn write_workspace_bundle_receipt(
        &self,
        _workspace_id: &WorkspaceId,
        _source_workspace_id: &str,
        _digest: &str,
        _actor_user_id: &str,
        _imported_at: &str,
    ) -> PortResult<()> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "workspace bundle receipt write is not supported by this data plane",
        ))
    }

    fn create_loro_session_meta(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        fields: &std::collections::BTreeMap<String, Value>,
    ) -> PortResult<()> {
        self.update_loro_session_meta_fields(workspace_id, session_id, fields)
    }

    fn list_machine_agent_configs(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
    ) -> PortResult<Vec<Value>> {
        Ok(Vec::new())
    }

    fn read_local_project_entry(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
        _project_id: &str,
    ) -> PortResult<Option<Value>> {
        Ok(None)
    }

    fn list_machine_mcp_servers(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
    ) -> PortResult<Vec<Value>> {
        Ok(Vec::new())
    }

    fn has_ready_loro_mq_entry(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &str,
    ) -> PortResult<bool> {
        Ok(false)
    }

    fn read_loro_session_mq_entries(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &str,
    ) -> PortResult<Vec<Value>> {
        Ok(Vec::new())
    }

    /// Conditionally applies a terminal status repair to a late user turn when current Meta
    /// ownership/fences and the stored row still match `request` at write time.
    fn repair_user_turn_status_if_matches(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        request: &LoroUserTurnStatusRepair,
    ) -> PortResult<LoroUserTurnRepairOutcome> {
        let Some(meta) = self.read_session_meta_entry(workspace_id, session_id)? else {
            return Ok(LoroUserTurnRepairOutcome::default());
        };
        if meta.machine_id != request.expected_machine_id
            || meta.is_archived
            || meta.is_deleted
            || meta.processing_user_msg_id.as_deref() == Some(request.turn_id.as_str())
        {
            return Ok(LoroUserTurnRepairOutcome::default());
        }
        if let Some(fields) = self.read_session_meta_fields_map(workspace_id, session_id)?
            && is_meta_map_excluding_turn(&fields, &workspace_id.0, &request.turn_id)
        {
            return Ok(LoroUserTurnRepairOutcome::default());
        }
        let is_roost = meta
            .history_backend
            .as_deref()
            .map_or(request.fallback_is_roost, |backend| backend == "roost");
        let entries = self.read_history_entries(workspace_id, session_id, is_roost)?;
        let Some(owner_entry) = entries.iter().rev().find(|entry| {
            entry.get("id").and_then(Value::as_str) == Some(request.turn_id.as_str())
        }) else {
            return Ok(LoroUserTurnRepairOutcome {
                applied: false,
                is_roost,
            });
        };
        if !is_user_turn_repair_candidate_entry(owner_entry, request) {
            return Ok(LoroUserTurnRepairOutcome {
                applied: false,
                is_roost,
            });
        }
        self.mutate_loro_session_doc(
            workspace_id,
            session_id,
            is_roost,
            &LoroSessionDocMutation::SetUserTurnStatus {
                turn_id: request.turn_id.clone(),
                status: request.target_status.clone(),
                mark_read: request.mark_read,
            },
        )?;
        Ok(LoroUserTurnRepairOutcome {
            applied: true,
            is_roost,
        })
    }

    /// Scans active and tombstoned sessions owned by `machine_id` in one pass.
    fn scan_machine_session_lifecycle(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
    ) -> PortResult<MachineSessionLifecycleScan> {
        Ok(MachineSessionLifecycleScan::default())
    }

    /// Non-deleted, active direct children owned by the specified machine, including archives.
    fn list_diff_children(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
        _owner: &str,
    ) -> PortResult<Vec<SessionId>> {
        Ok(Vec::new())
    }

    /// Lists slim PR-polling metadata for active, non-archived sessions owned by `machine_id`.
    fn list_machine_pr_poll_sessions(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
    ) -> PortResult<Option<Vec<MachinePrPollSessionMeta>>> {
        Ok(None)
    }

    /// Restores `machine-<machine_id>` in workspace Meta when its existence marker
    /// (`["e", "machine-<machine_id>"]`) is missing or `false`. Returns `Ok(true)`
    /// if restored, `Ok(false)` if already present (`true`).
    fn restore_machine_document(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
    ) -> PortResult<bool> {
        Ok(false)
    }

    /// Re-publishes this machine's authoritative private Agent configs to its
    /// shared `MachineFlock` document whenever another client modified or
    /// removed published rows. Returns `Ok(true)` if any row changed.
    fn republish_machine_agents(&self, _workspace_id: &WorkspaceId) -> PortResult<bool> {
        Ok(false)
    }
    /// Removes a legacy `["sessionLaunchConfig", session_id]` row from this machine's
    /// `MachineFlock` document when a session is permanently deleted. Returns `Ok(true)`
    /// iff a row existed and was deleted.
    fn delete_machine_flock_session_launch_config(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
        _session_id: &str,
    ) -> PortResult<bool> {
        Ok(false)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoostRawEntryRecord {
    pub roost_turn_id: String,
    pub entry: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteCatalogWorkspace {
    pub workspace_id: String,
    pub name: String,
    pub slug: String,
    pub role: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteCatalogBootstrap {
    pub user_id: String,
    pub machine_name: Option<String>,
    pub workspaces: Vec<RemoteCatalogWorkspace>,
}

pub type RoomChangedNotifier = Arc<dyn Fn(&WorkspaceId, &DataPlaneRoom) + Send + Sync>;

/// Handles only workspace-scoped provider checks, never general local IPC.
pub type ProviderCheck = Arc<
    dyn Fn(&WorkspaceId, &str, &Value, &(dyn Fn(Value) + Send + Sync)) -> PortResult<Value>
        + Send
        + Sync,
>;

pub type PreviewControl = Arc<dyn Fn(&WorkspaceId, &str, Value) -> PortResult<Value> + Send + Sync>;

/// Classifies a `machine/acp-capabilities-refresh` probe outcome into a durable
/// provider-setup settlement status (`"verified"`, `"awaiting-auth"`, or `"failed"`)
/// and optional `failureCode`, shared by both local and cloud setup workers.
pub fn classify_provider_setup_outcome(outcome: Option<&Value>) -> (&'static str, Option<&str>) {
    let failure_code = outcome.and_then(|v| v["failureCode"].as_str());
    let status = match outcome {
        Some(v) if v["authRequired"] == true => "awaiting-auth",
        Some(v)
            if v["success"] == true
                && !v["capability"]["configOptions"]
                    .as_array()
                    .is_some_and(|opts| {
                        opts.iter().any(|o| {
                            o["category"] == "model"
                                && o["type"] == "select"
                                && o["options"].as_array().is_none_or(Vec::is_empty)
                        })
                    }) =>
        {
            "verified"
        }
        _ => "failed",
    };
    (status, failure_code)
}

/// Dispatch only after the cloud verified an exact, single-use session edit.
pub type SessionControl =
    Arc<dyn Fn(&WorkspaceId, &str, &str, Value) -> PortResult<Value> + Send + Sync>;

/// Invoked when remote access to a workspace is revoked or account auth is rejected so the
/// runtime cancels active turns in that workspace (preserving pending input).
pub type WorkspaceAccessRevokedHook = Arc<dyn Fn(&WorkspaceId) + Send + Sync>;

pub struct RemoteSyncContext {
    pub host_type: MachineHostType,
    pub session_control: Option<SessionControl>,
    pub on_workspace_access_revoked: Option<WorkspaceAccessRevokedHook>,
    pub preview_control: Option<PreviewControl>,
    pub provider_check: Option<ProviderCheck>,
    pub code_collab_rpc: Option<Arc<dyn crate::CodeCollabRpcPort>>,
    pub code_collab_streams_auth: Option<Arc<dyn crate::CodeCollabV3StreamsAuthPort>>,
    pub data_dir: std::path::PathBuf,
    pub machine_id: String,
    pub default_machine_name: String,
    pub cli_version: String,
    pub os: String,
    pub bootstrap: RemoteCatalogBootstrap,
    pub sync_port: Arc<dyn DataPlaneSyncPort>,
    pub local_push_sink: Arc<dyn DataPlanePushSink>,
    pub room_changed_notifier: RoomChangedNotifier,
    pub machine_monitor_sampler: Option<Arc<dyn MachineMonitorSampler>>,
    pub clock: Arc<dyn ClockPort>,
    pub ids: Arc<dyn IdGeneratorPort>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteMachinePresence {
    Online,
    Offline,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteRegistrationState {
    Pending,
    Registered,
    NotRegistered,
    NetworkUnreachable,
    AuthRejected,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkspaceDiagnostic {
    pub workspace_id: String,
    pub state: RemoteRegistrationState,
    pub online: bool,
    pub recoverable: bool,
    pub attempt: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteCloudDiagnostics {
    pub connection_state: String,
    pub backend_reachable: bool,
    pub auth_revoked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog_error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog_error: Option<String>,
    pub workspaces: Vec<RemoteWorkspaceDiagnostic>,
}

#[derive(Debug, Clone)]
pub struct RemoteMachineRpcProxyInput {
    pub workspace_id: String,
    pub target_machine_id: String,
    pub requester_user_id: String,
    pub verified_session_control: bool,
    pub method: String,
    pub params: Value,
    pub timeout_ms: u64,
}

pub trait RemoteSyncHandle: DataPlanePushSink {
    fn shutdown(&self);

    fn cloud_diagnostics(&self) -> Option<RemoteCloudDiagnostics> {
        None
    }

    fn trigger_cloud_recheck(&self) -> bool {
        false
    }

    /// Three-state ephemeral presence status for `machine_id` within `workspace_id`.
    fn machine_presence(&self, _workspace_id: &str, _machine_id: &str) -> RemoteMachinePresence {
        RemoteMachinePresence::Unknown
    }

    /// True only on positive evidence of a fresh `desktop-foreground` presence entry for
    /// `user_id` across any synced workspace hosted by this daemon (matching TS
    /// `hasFreshDesktopForegroundPresence`).
    fn is_recipient_desktop_open(&self, _user_id: &str) -> bool {
        false
    }

    /// Refreshes the workspace Meta stream from remote when possible.
    fn refresh_workspace_meta(&self, _workspace_id: &str) -> PortResult<()> {
        Ok(())
    }

    fn authorize_today_write(&self, _workspace_id: &str) -> PortResult<()> {
        Err(PortError::capability_unavailable("todaySync"))
    }

    fn refresh_today_doc(&self, _workspace_id: &str, _doc_id: &str) -> PortResult<()> {
        Err(PortError::capability_unavailable("todaySync"))
    }

    fn flush_today_doc(&self, _workspace_id: &str, _doc_id: &str) -> PortResult<()> {
        Err(PortError::capability_unavailable("todaySync"))
    }

    fn proxy_remote_machine_rpc(&self, _input: RemoteMachineRpcProxyInput) -> PortResult<Value> {
        Err(PortError::capability_unavailable("machineRpcProxy"))
    }

    /// Bootstraps and subscribes to a remote machine's read-only `{ws}:mf:{machine_id}` flock.
    fn ensure_remote_machine_flock_synced(
        &self,
        _workspace_id: &str,
        _machine_id: &str,
    ) -> PortResult<()> {
        Err(PortError::capability_unavailable("remoteMachineFlockSync"))
    }

    /// Bootstraps and subscribes to a remote session's document stream `{ws}:s:{session_id}`.
    fn ensure_remote_session_synced(
        &self,
        _workspace_id: &str,
        _session_id: &str,
    ) -> PortResult<()> {
        Err(PortError::capability_unavailable("remoteSessionSync"))
    }

    /// Ensures SSE observation for `session_id` and flushes its session doc and workspace Meta
    /// deltas to the cloud remote (best-effort bounded wait; transient errors retry in background).
    fn dispatch_remote_session_rooms(
        &self,
        _workspace_id: &str,
        _session_id: &str,
    ) -> PortResult<()> {
        Err(PortError::capability_unavailable("remoteSessionDispatch"))
    }
}

pub trait RemoteSyncBridge: Send + Sync {
    /// Device-only sync has no authoritative account directory.
    fn paired_workspace(&self) -> Option<&str> {
        None
    }

    /// Connected bridges may verify Session access. Writes require explicit Host opt-in.
    fn code_collab_streams_auth(
        &self,
        _writes_enabled: bool,
    ) -> Option<Arc<dyn crate::CodeCollabV3StreamsAuthPort>> {
        None
    }

    fn bootstrap_catalog(
        &self,
        data_dir: &Path,
        machine_id: &str,
    ) -> PortResult<Option<RemoteCatalogBootstrap>>;

    fn start(&self, ctx: RemoteSyncContext) -> PortResult<Arc<dyn RemoteSyncHandle>>;
}

#[cfg(test)]
mod acp_catalog_tests {
    use super::{
        AcpCapabilityRegressionKind, AcpCatalogSummary, DegradedAcpStartupReason,
        classify_degraded_acp_startup,
    };
    use crate::execution::{
        AcpConfigOptionChoice, AcpConfigOptionSummary, AcpModeSummary, AcpModelSummary,
        AcpObservedSessionCapabilities, AgentConfigRecord,
    };
    use serde_json::{Value, json};
    use std::collections::BTreeMap;

    fn cfg(cli_type: &str, agent_type: &str) -> AgentConfigRecord {
        AgentConfigRecord {
            id: "cfg-1".to_string(),
            cli_type: cli_type.to_string(),
            agent_type: agent_type.to_string(),
            name: "Test".to_string(),
            env: BTreeMap::new(),
            custom_acp: None,
            runtime_overrides: None,
        }
    }

    #[test]
    fn regression_from_distinguishes_empty_catalog_and_missing_models() {
        let mode_only = json!({
            "modes": [{ "id": "default", "name": "Default" }],
            "models": [],
            "configOptions": [{ "id": "mode", "name": "Mode", "category": "mode", "type": "select", "options": [{ "value": "default", "name": "Default" }] }],
        });
        let usable = json!({
            "modes": [{ "id": "default", "name": "Default" }],
            "models": [{ "modelId": "m1", "name": "Model 1" }],
        });
        assert_eq!(
            AcpCatalogSummary::from_json(&json!({ "modes": [], "models": [] }))
                .regression_from(AcpCatalogSummary::from_json(&usable)),
            Some(AcpCapabilityRegressionKind::EmptyCatalog)
        );
        assert_eq!(
            AcpCatalogSummary::from_json(&mode_only)
                .regression_from(AcpCatalogSummary::from_json(&usable)),
            Some(AcpCapabilityRegressionKind::MissingModelCatalog)
        );
        assert_eq!(
            AcpCatalogSummary::from_json(&usable)
                .regression_from(AcpCatalogSummary::from_json(&usable)),
            None
        );
    }

    #[test]
    fn classify_degraded_acp_startup_covers_precedence_and_stubs() {
        let mode = AcpModeSummary {
            id: "default".to_string(),
            name: "Default".to_string(),
            description: None,
        };
        let empty_select = AcpConfigOptionSummary {
            id: "model".to_string(),
            name: "Model".to_string(),
            description: None,
            category: Some("model".to_string()),
            option_type: "select".to_string(),
            current_value: Value::Null,
            options: vec![],
        };
        let populated_select = AcpConfigOptionSummary {
            options: vec![AcpConfigOptionChoice {
                value: "m1".to_string(),
                name: "Model 1".to_string(),
                description: None,
                group: None,
            }],
            ..empty_select.clone()
        };
        let cached_builtin = json!({
            "cliType": "builtin",
            "agentType": "antigravity",
            "sourceVersion": "v1",
            "models": [{ "modelId": "m1", "name": "Model 1" }],
        });

        // Empty model select always wins without reading cache.
        assert_eq!(
            classify_degraded_acp_startup(
                &AcpObservedSessionCapabilities {
                    models: vec![AcpModelSummary {
                        model_id: "m1".to_string(),
                        name: "Model 1".to_string(),
                        description: None,
                    }],
                    config_options: vec![empty_select],
                    ..Default::default()
                },
                &cfg("builtin", "antigravity"),
                None,
                || panic!("must not read cache when empty model select is present"),
            ),
            Some(DegradedAcpStartupReason::EmptyModelSelectOption)
        );
        // Populated model select is healthy without reading cache.
        assert_eq!(
            classify_degraded_acp_startup(
                &AcpObservedSessionCapabilities {
                    config_options: vec![populated_select],
                    ..Default::default()
                },
                &cfg("builtin", "antigravity"),
                Some("m1"),
                || panic!("must not read cache when live model select is populated"),
            ),
            None
        );
        // Missing catalog against matching cache.
        assert_eq!(
            classify_degraded_acp_startup(
                &AcpObservedSessionCapabilities {
                    modes: vec![mode.clone()],
                    source_version: "v1".to_string(),
                    ..Default::default()
                },
                &cfg("builtin", "antigravity"),
                None,
                || Some(cached_builtin.clone()),
            ),
            Some(DegradedAcpStartupReason::MissingCachedModelCatalog)
        );
        // Custom agent cache with mismatched sourceVersion is ignored.
        assert_eq!(
            classify_degraded_acp_startup(
                &AcpObservedSessionCapabilities {
                    modes: vec![mode.clone()],
                    source_version: "src-b".to_string(),
                    ..Default::default()
                },
                &cfg("custom", "custom"),
                None,
                || Some(
                    json!({ "cliType": "custom", "agentType": "custom", "sourceVersion": "src-a", "models": [{ "modelId": "m1", "name": "Model 1" }] })
                ),
            ),
            None
        );
        // Requested model with non-empty modes flags degraded; empty stub does not.
        assert_eq!(
            classify_degraded_acp_startup(
                &AcpObservedSessionCapabilities {
                    modes: vec![mode],
                    ..Default::default()
                },
                &cfg("builtin", "antigravity"),
                Some("m1"),
                || None,
            ),
            Some(DegradedAcpStartupReason::MissingRequestedModelCatalog)
        );
        assert_eq!(
            classify_degraded_acp_startup(
                &AcpObservedSessionCapabilities::default(),
                &cfg("builtin", "antigravity"),
                Some("m1"),
                || None,
            ),
            None
        );
    }
}
