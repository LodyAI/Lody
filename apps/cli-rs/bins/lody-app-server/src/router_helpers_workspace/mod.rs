#![forbid(unsafe_code)]

//! Server-side orchestration helpers for Phase 3E canonical read views
//! (`Query::{WorkspaceCatalog, MachineFlock, Schedules, Bots}`) and all 29
//! canonical §3.5 domain mutation commands.
//!
//! Pure projection, redaction, sorting, and windowing live in
//! `lody_mobile_projection::workspace_views`. Domain writes delegate directly
//! to the existing owner-checked, CAS-protected `next/` handlers without
//! duplicating storage logic.

mod execute;
mod navigation;
mod plan;
mod views;

#[cfg(test)]
#[path = "tests.rs"]
mod tests;

pub(crate) use execute::run_workspace_command;
pub(crate) use navigation::capture_navigation_frame;
#[cfg(test)]
pub(crate) use execute::step_plan;
#[cfg(test)]
pub(crate) use plan::plan_command;
pub(crate) use views::{
    capture_interactions_frame, capture_workspace_view_frame,
};

use lody_app_protocol::next::{Message, SessionId, WorkspaceId};
use lody_app_protocol::workspace_commands::{
    AgentSelectSessionModelParams, AutomationCancelParams, AutomationConfigureParams,
    CatalogEntityKind, ScheduleSaveParams, SessionBatchItemOutcome, SessionBatchOp,
};
use serde_json::Value;

pub(super) const MAX_SCAN_ROWS: usize = 512;
pub(super) const MAX_SCAN_BYTES: usize = 512 * 1024;
pub(super) const MAX_MANAGE_BATCH_CHUNK: usize = 20;
pub(super) const MAX_BOT_PAGE_LIMIT: usize = 50;

pub(super) const WORKSPACE_CATALOG_PREFIXES: &[&str] =
    &["pinSection", "mcpServer", "agentRole", "bot", "project"];

pub(super) const DEFAULT_MACHINE_FLOCK_FAMILIES: &[&str] =
    lody_app_protocol::workspace_commands::MACHINE_FLOCK_ALLOWED_FAMILIES;

/// Pre-projected row emitted back to `next/source.rs` for `Frame` wrapping.
pub(crate) struct ProjectedViewRow {
    pub(crate) message: Message,
}

/// Snapshot of a `Query::{WorkspaceCatalog, MachineFlock, Schedules, Bots}` read.
pub(crate) struct ProjectedViewFrame {
    pub(crate) revision: u64,
    pub(crate) rows: Vec<ProjectedViewRow>,
    pub(crate) partial: bool,
}

/// Existing `next/` domain handler targeted by a planned canonical command step.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WorkspaceDomain {
    Manage,
    Preferences,
    Schedule,
    Automation,
    Agents,
    Provider,
    Catalog,
    Projects,
    ProjectDialog,
    Branch,
}

/// One typed call dispatched by `next/source.rs` into an existing `Host` method.
pub(crate) enum StepAction {
    Call {
        domain: WorkspaceDomain,
        payload: Value,
    },
    CreateSession {
        session_id: SessionId,
        title: String,
        project_id: String,
        agent_config_id: String,
    },
    Done(Value),
}

/// Context passed into `plan_command` and `advance_command`.
pub(crate) struct CommandContext {
    pub(crate) ws: WorkspaceId,
    pub(crate) machine_id: String,
    pub(crate) session_revision: Option<u64>,
    pub(crate) schedule_record: Option<ScheduleMetaSnapshot>,
}

/// Minimal schedule metadata snapshot used for optimistic revision checks and results.
#[derive(Clone, Debug)]
pub(crate) struct ScheduleMetaSnapshot {
    pub(crate) content_revision: u64,
    pub(crate) activation_id: String,
    pub(crate) definition_fingerprint: String,
    pub(crate) last_content_activity_id: Option<String>,
}

/// Stateful adapter translating one canonical §3.5 RPC into 1..N existing `Host` calls.
pub(crate) enum CommandPlan {
    Single {
        method: &'static str,
        domain: WorkspaceDomain,
        payload: Value,
        meta: CommandMeta,
    },
    CreateSession {
        session_id: SessionId,
        title: String,
        project_id: String,
        agent_config_id: String,
    },
    BatchChunks {
        op: SessionBatchOp,
        chunks: Vec<Vec<SessionId>>,
        index: usize,
        outcomes: Vec<SessionBatchItemOutcome>,
    },
    ScheduleSave {
        params: ScheduleSaveParams,
        saved: bool,
    },
    AutomationConfigure {
        params: AutomationConfigureParams,
        phase: u8,
    },
    AutomationCancel {
        params: AutomationCancelParams,
        phase: u8,
    },
    ProjectRemove {
        project_id: String,
        phase: u8,
    },
    AgentSelectModel {
        params: AgentSelectSessionModelParams,
        phase: u8,
    },
    AgentLookupThenMutate {
        is_delete: bool,
        agent_config_id: String,
        name: Option<String>,
        expected_revision: Option<u64>,
        phase: u8,
    },
}

/// Small metadata carried from `plan_command` to `finalize_single`.
#[derive(Default)]
pub(crate) struct CommandMeta {
    pub(crate) session_id: Option<SessionId>,
    pub(crate) tab_session_id: Option<SessionId>,
    pub(crate) title: Option<String>,
    pub(crate) archived: Option<bool>,
    pub(crate) pinned: Option<bool>,
    pub(crate) scope: Option<String>,
    pub(crate) target_id: Option<String>,
    pub(crate) schedule_id: Option<String>,
    pub(crate) request_id: Option<String>,
    pub(crate) agent_config_id: Option<String>,
    pub(crate) catalog_kind: Option<CatalogEntityKind>,
    pub(crate) catalog_id: Option<String>,
    pub(crate) version_hint: Option<String>,
}
