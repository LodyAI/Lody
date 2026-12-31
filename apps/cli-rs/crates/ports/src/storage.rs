#![forbid(unsafe_code)]

use crate::error::{PortError, PortErrorKind, PortResult};
use crate::execution::{CustomCommandSpec, LocalProjectGitSummary};
use crate::identity::{LocalProjectId, MachineId, SessionId, TurnId, UserId, WorkspaceId};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StorageLeaseMode {
    StorageOnly,
    OnlineHost,
}

pub trait StorageLeasePort: Send + Sync {
    fn mode(&self) -> StorageLeaseMode;
    fn yield_requested(&self) -> bool;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InboxCategory {
    Human,
    DelegatedReceiptBatch,
    Automation,
    Schedule,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubmissionStage {
    Prepared,
    Submitting,
    Submitted,
    Unknown,
    Settled,
    Retired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdmittedTurnInput {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub turn_id: TurnId,
    pub category: InboxCategory,
    pub verified_requester: UserId,
    pub prompt_text: String,
    pub adapter_id: String,
    pub custom_acp: Option<CustomCommandSpec>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mcp_server_ids: Vec<String>,
    pub signed_intent_verified: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature_hex: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DelegatedResultRecord {
    pub workspace_id: WorkspaceId,
    pub parent_session_id: SessionId,
    pub user_id: UserId,
    pub operation_id: String,
    pub child_session_id: SessionId,
    pub source_turn_id: Option<TurnId>,
    pub chain_depth: u8,
    pub succeeded: bool,
    pub summary_preview: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnreadCompletedItemSummary {
    pub operation_id: String,
    pub target_session_id: String,
    pub status: crate::operations::OperationItemStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assistant_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AdmissionVerdict {
    Admitted,
    DuplicateIgnored,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalProjectRecord {
    #[serde(alias = "id")]
    pub project_id: LocalProjectId,
    pub name: String,
    #[serde(alias = "rootPath")]
    pub root_path: PathBuf,
    pub git_summary: Option<LocalProjectGitSummary>,
}

pub trait ProjectStorePort: Send + Sync {
    /// Opens the current machine's project catalog in exactly one workspace.
    /// Stores without workspace catalogs return `None`.
    fn for_workspace(&self, _workspace_id: &WorkspaceId) -> Option<Box<dyn ProjectStorePort + '_>> {
        None
    }

    /// Records the registration time when the backing catalog stores it.
    fn register_project_at(
        &self,
        name: &str,
        root_path: &std::path::Path,
        _now_ms: u64,
    ) -> PortResult<LocalProjectRecord> {
        self.register_project(name, root_path)
    }

    /// Registers or refreshes a project row including synced git metadata fields.
    fn register_project_with_git_summary(
        &self,
        name: &str,
        root_path: &std::path::Path,
        now_ms: u64,
        _git_summary: Option<&LocalProjectGitSummary>,
    ) -> PortResult<LocalProjectRecord> {
        self.register_project_at(name, root_path, now_ms)
    }

    /// Updates only synced git metadata on an existing project row; returns `Ok(true)` if changed.
    fn sync_project_git_summary(
        &self,
        _project_id: &LocalProjectId,
        _git_summary: &LocalProjectGitSummary,
    ) -> PortResult<bool> {
        Ok(false)
    }

    fn register_project(
        &self,
        name: &str,
        root_path: &std::path::Path,
    ) -> PortResult<LocalProjectRecord>;
    /// Changes only the display name; `Ok(None)` when the project is not registered.
    fn rename_project(
        &self,
        _project_id: &LocalProjectId,
        _name: &str,
    ) -> PortResult<Option<LocalProjectRecord>> {
        Ok(None)
    }
    fn get_project(&self, project_id: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>>;
    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>>;
    fn delete_project(
        &self,
        _project_id: &LocalProjectId,
    ) -> PortResult<Option<LocalProjectRecord>> {
        Ok(None)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InboxInputPresence {
    Pending,
    InFlight,
    Finished,
    Canceled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingInboxInputSummary {
    pub turn_id: TurnId,
    pub category: InboxCategory,
    pub requester: UserId,
    pub prompt_preview: String,
    pub adapter_id: String,
}

pub trait InboxStorePort: Send + Sync {
    fn admit_turn(&self, input: &AdmittedTurnInput) -> PortResult<AdmissionVerdict>;
    fn claim_next_runnable(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<Option<AdmittedTurnInput>>;
    fn update_submission_stage(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn_id: &TurnId,
        stage: SubmissionStage,
    ) -> PortResult<()>;
    fn set_inbox_paused(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        paused: bool,
    ) -> PortResult<()>;
    fn is_inbox_paused(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
    ) -> PortResult<bool> {
        Ok(false)
    }
    /// Record successful synced human input for a later Node owner. This is
    /// terminal evidence only: never admit work or claim pending results.
    fn record_completed_human_input(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _turn_id: &TurnId,
        _requester: &UserId,
    ) -> PortResult<()> {
        Ok(())
    }
    fn is_input_ended(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _turn_id: &TurnId,
    ) -> PortResult<bool> {
        Ok(false)
    }
    /// Returns authoritative inbox presence for `turn_id` (`Ok(None)` confirms no record exists).
    fn input_presence(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn_id: &TurnId,
    ) -> PortResult<Option<InboxInputPresence>> {
        if self.is_input_ended(workspace_id, session_id, turn_id)? {
            return Ok(Some(InboxInputPresence::Finished));
        }
        if self
            .list_pending_inbox_inputs(workspace_id, session_id)?
            .iter()
            .any(|item| &item.turn_id == turn_id)
        {
            return Ok(Some(InboxInputPresence::Pending));
        }
        Ok(None)
    }
    fn find_ended_active_claims(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
    ) -> PortResult<Vec<TurnId>> {
        Ok(Vec::new())
    }
    fn record_delegated_result(&self, _record: &DelegatedResultRecord) -> PortResult<bool> {
        Ok(true)
    }
    fn list_pending_inbox_inputs(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
    ) -> PortResult<Vec<PendingInboxInputSummary>> {
        Ok(Vec::new())
    }
    fn withdraw_pending_inbox_input(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _turn_id: &TurnId,
    ) -> PortResult<bool> {
        Ok(false)
    }
    fn list_delegated_results(
        &self,
        _workspace_id: &WorkspaceId,
        _parent_session_id: Option<&SessionId>,
        _limit: usize,
    ) -> PortResult<Vec<DelegatedResultRecord>> {
        Ok(Vec::new())
    }
    /// Positively checks whether `turn_id` is an idle TS-accepted automation row with no batch.
    fn is_unbatched_automation_orphan_candidate(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _turn_id: &TurnId,
    ) -> PortResult<bool> {
        Ok(false)
    }
    /// Creates a runnable batch for an existing unbatched TS automation row only if still clean.
    fn adopt_unbatched_automation_turn(
        &self,
        _input: &AdmittedTurnInput,
    ) -> PortResult<AdmissionVerdict> {
        Ok(AdmissionVerdict::DuplicateIgnored)
    }

    fn accept_or_match_operation(
        &self,
        _req: &crate::operations::AcceptOperationRequest,
    ) -> PortResult<crate::operations::AcceptOperationOutcome> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "Operation store is not available on this inbox implementation",
        ))
    }
    fn get_operation_for_requester(
        &self,
        _requester_session_id: &str,
        _operation_id: &str,
    ) -> PortResult<Option<crate::operations::StoredOperationRecord>> {
        Ok(None)
    }
    fn list_operations_for_requester(
        &self,
        _requester_session_id: &str,
        _state: Option<crate::operations::OperationState>,
        _limit: usize,
        _cursor: Option<&str>,
    ) -> PortResult<(
        Vec<crate::operations::StoredOperationRecord>,
        Option<String>,
    )> {
        Ok((Vec::new(), None))
    }
    #[allow(clippy::too_many_arguments)]
    fn update_operation_item_target(
        &self,
        _requester_session_id: &str,
        _operation_id: &str,
        _item_index: u32,
        _target_session_id: Option<&str>,
        _user_turn_id: Option<&str>,
        _input_durable: bool,
        _now_ms: i64,
    ) -> PortResult<Option<crate::operations::StoredOperationRecord>> {
        Ok(None)
    }
    #[allow(clippy::too_many_arguments)]
    fn settle_operation_by_target(
        &self,
        _target_session_id: &str,
        _user_turn_id: &str,
        _status: crate::operations::OperationItemStatus,
        _assistant_turn_id: Option<&str>,
        _output_text: Option<&str>,
        _error: Option<&crate::operations::OperationItemError>,
        _skip_receipt: bool,
        _now_ms: i64,
    ) -> PortResult<Vec<crate::operations::SettledOperationNotice>> {
        Ok(Vec::new())
    }
    #[allow(clippy::too_many_arguments)]
    fn settle_operation_direct(
        &self,
        _requester_session_id: &str,
        _operation_id: &str,
        _status: crate::operations::OperationItemStatus,
        _target_session_id: Option<&str>,
        _user_turn_id: Option<&str>,
        _assistant_turn_id: Option<&str>,
        _output_text: Option<&str>,
        _error: Option<&crate::operations::OperationItemError>,
        _standalone: bool,
        _skip_receipt: bool,
        _now_ms: i64,
    ) -> PortResult<Option<crate::operations::StoredOperationRecord>> {
        Ok(None)
    }
    fn acknowledge_operation_receipt(
        &self,
        _requester_session_id: &str,
        _operation_id: &str,
        _now_ms: i64,
    ) -> PortResult<()> {
        Ok(())
    }
    fn list_unread_completed_items(
        &self,
        _workspace_id: &WorkspaceId,
        _requester_session_id: &SessionId,
        _user_id: &UserId,
        _limit: usize,
    ) -> PortResult<Vec<UnreadCompletedItemSummary>> {
        Ok(Vec::new())
    }
    fn acknowledge_read_assistant_turns(
        &self,
        _workspace_id: &WorkspaceId,
        _requester_session_id: &SessionId,
        _user_id: &UserId,
        _target_session_id: &str,
        _assistant_turn_ids: &[String],
        _now_ms: i64,
    ) -> PortResult<Vec<String>> {
        Ok(Vec::new())
    }
    fn cancel_operation_for_requester(
        &self,
        _requester_session_id: &str,
        _operation_id: &str,
        _now_ms: i64,
    ) -> PortResult<Option<(crate::operations::StoredOperationRecord, bool)>> {
        Ok(None)
    }
    fn expire_overdue_operations(&self, _now_ms: i64) -> PortResult<usize> {
        Ok(0)
    }
    /// Oldest unclaimed automatic receipt per idle requester, including after restart.
    fn pending_operation_receipts(
        &self,
        _workspace_id: &WorkspaceId,
        _owner_machine_id: &str,
    ) -> PortResult<Vec<crate::operations::StoredOperationRecord>> {
        Ok(Vec::new())
    }
    fn list_active_operations(&self) -> PortResult<Vec<crate::operations::StoredOperationRecord>> {
        Ok(Vec::new())
    }
    /// Deletes all requester-private operation rows and retired IDs for a permanently
    /// deleted session. Returns the number of operation rows removed.
    fn delete_requester_session_operations(
        &self,
        _requester_session_id: &str,
    ) -> PortResult<usize> {
        Ok(0)
    }
    /// Looks up the owning workspace for `session_id` if recorded in the inbox store.
    fn find_session_workspace(&self, _session_id: &SessionId) -> PortResult<Option<WorkspaceId>> {
        Ok(None)
    }
    fn erase_workspace_inbox(&self, _workspace_id: &WorkspaceId) -> PortResult<()> {
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnDiffCompression {
    Gzip,
    Zstd,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "scope", rename_all = "snake_case")]
pub enum DiffCaptureScope {
    WorktreeBranch { base_branch: Option<String> },
    UncommittedOnly,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TurnDiffEventInput {
    pub path: String,
    pub old_text: Option<String>,
    pub new_text: Option<String>,
    pub new_is_current: bool,
    pub head_proof: Option<i64>,
    pub additions: u32,
    pub deletions: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffFileEntry {
    pub relative_path: String,
    pub status: String,
    pub additions: u32,
    pub deletions: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TurnDiffSummary {
    pub session_id: SessionId,
    pub turn_id: TurnId,
    pub files: Vec<DiffFileEntry>,
}

/// One root directory scanned for per-turn file changes (`"main"` or `"member:<id>"`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnDiffRoot {
    pub root_id: String,
    pub path: PathBuf,
}

/// On-disk state of a file that was already dirty before a turn started.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnDiffBaselineFile {
    Text(String),
    Missing,
    Opaque,
}

/// Pre-turn Git baseline captured for a single root directory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnDiffRootBaseline {
    pub root_id: String,
    pub dir: PathBuf,
    pub is_git: bool,
    pub show_prefix: String,
    pub head_oid: Option<String>,
    pub pre_dirty: BTreeMap<String, TurnDiffBaselineFile>,
}

/// Pre-turn baselines across all writable roots belonging to a session turn.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct TurnDiffBaseline {
    pub roots: Vec<TurnDiffRootBaseline>,
}

/// Fragment-level replacement pair reported by an edit tool (`old_string`/`new_string`,
/// `oldText`/`newText`, or inline content diff).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnFileReplacement {
    pub old_text: String,
    pub new_text: String,
}

/// File-change evidence reported by the Agent during a single turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnFileEvidenceEvent {
    /// Exact payload captured from an ACP `fs/write_text_file` request.
    WriteTextFile {
        path: String,
        old_text: Option<String>,
        new_text: String,
    },
    /// Standard ACP `diff` content block emitted on a tool call update.
    StandardDiff {
        path: String,
        old_text: Option<String>,
        new_text: String,
    },
    Add {
        path: String,
    },
    Update {
        path: String,
        unified_diff: Option<String>,
        content_diff: Option<TurnFileReplacement>,
        replacement: Option<TurnFileReplacement>,
    },
    Delete {
        path: String,
        unified_diff: Option<String>,
        deleted_text: Option<String>,
    },
    Move {
        path: String,
        move_path: String,
        unified_diff: Option<String>,
    },
}

/// One file's stored old/new texts for a turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnFileTexts {
    Ready {
        old_text: Option<String>,
        new_text: Option<String>,
    },
    TooLarge,
    Unavailable,
}

/// Earliest recorded pre-change snapshot text for a path in the local diff store.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiffStoreOldSnapshot {
    /// File did not exist before its earliest recorded turn change.
    Missing,
    /// Pre-change UTF-8 text recorded before the earliest turn touching the path.
    Text(String),
    /// Stored pre-change snapshot exceeds the caller's raw-byte budget.
    TooLarge,
    /// No non-evicted, unexpired record exists or the backend cannot read it.
    Unavailable,
}

/// Raw verified bytes for one path recorded in a turn (pure-read, retention-checked).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnFileRawBytes {
    Ready {
        old_bytes: Option<Vec<u8>>,
        new_bytes: Option<Vec<u8>>,
    },
    TooLarge,
    Unavailable,
}

/// Earliest recorded pre-change raw bytes for a path in the local diff store (pure-read).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiffStoreOldRawBytes {
    Missing,
    Bytes(Vec<u8>),
    TooLarge,
    Unavailable,
}

/// Bounded metadata for one owner. A truncated scan cannot establish completeness for any root.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiffDescriptorList<T> {
    pub entries: Vec<T>,
    pub truncated: bool,
}

/// Metadata-only turn file descriptor read from SQLite without chunk decompression.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnDiffFileDescriptor {
    pub relative_path: String,
    pub additions: u32,
    pub deletions: u32,
    pub old_raw_bytes: Option<u64>,
    pub new_raw_bytes: Option<u64>,
    pub old_hash_hex: Option<String>,
    pub new_hash_hex: Option<String>,
}

/// Metadata-only non-Git earliest baseline descriptor read from SQLite without chunk decompression.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NonGitCurrentDiffDescriptor {
    pub relative_path: String,
    pub old_raw_bytes: Option<u64>,
    pub old_hash_hex: Option<String>,
}

pub trait DiffStorePort: Send + Sync {
    /// Reads the stored texts of `path` in a turn; `Unavailable` when not recorded.
    fn read_turn_file_texts(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _turn_id: &TurnId,
        _path: &str,
        _now_ms: i64,
        _max_raw_bytes: usize,
    ) -> PortResult<TurnFileTexts> {
        Ok(TurnFileTexts::Unavailable)
    }
    /// Pure-read verified raw bytes for `path` in a retained turn (never initializes/migrates DB).
    fn read_turn_file_raw_bytes(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn_id: &TurnId,
        path: &str,
        now_ms: i64,
        max_raw_bytes: usize,
    ) -> PortResult<TurnFileRawBytes> {
        match self.read_turn_file_texts(
            workspace_id,
            session_id,
            turn_id,
            path,
            now_ms,
            max_raw_bytes,
        )? {
            TurnFileTexts::Ready { old_text, new_text } => Ok(TurnFileRawBytes::Ready {
                old_bytes: old_text.map(String::into_bytes),
                new_bytes: new_text.map(String::into_bytes),
            }),
            TurnFileTexts::TooLarge => Ok(TurnFileRawBytes::TooLarge),
            TurnFileTexts::Unavailable => Ok(TurnFileRawBytes::Unavailable),
        }
    }
    /// Pure-read earliest pre-change baseline raw bytes for `path` (never initializes/migrates DB).
    fn read_earliest_old_raw_bytes(
        &self,
        workspace_id: &WorkspaceId,
        session_ids: &[SessionId],
        path: &str,
        now_ms: i64,
        max_raw_bytes: usize,
    ) -> PortResult<DiffStoreOldRawBytes> {
        match self.read_earliest_old_snapshot(
            workspace_id,
            session_ids,
            path,
            now_ms,
            max_raw_bytes,
        )? {
            DiffStoreOldSnapshot::Missing => Ok(DiffStoreOldRawBytes::Missing),
            DiffStoreOldSnapshot::Text(text) => Ok(DiffStoreOldRawBytes::Bytes(text.into_bytes())),
            DiffStoreOldSnapshot::TooLarge => Ok(DiffStoreOldRawBytes::TooLarge),
            DiffStoreOldSnapshot::Unavailable => Ok(DiffStoreOldRawBytes::Unavailable),
        }
    }
    /// Checks whether a non-evicted, non-expired turn exists without loading file rows.
    fn turn_exists(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn_id: &TurnId,
        now_ms: i64,
    ) -> PortResult<bool> {
        Ok(self
            .list_turn_file_descriptors(workspace_id, session_id, turn_id, now_ms)?
            .is_some())
    }
    /// Returns None for an unavailable turn and an empty list for a retained empty turn.
    fn list_turn_file_descriptors(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _turn_id: &TurnId,
        _now_ms: i64,
    ) -> PortResult<Option<DiffDescriptorList<TurnDiffFileDescriptor>>> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "Turn metadata is not supported.",
        ))
    }
    /// Lists earliest retained baseline descriptors per path without decompressing snapshots.
    fn list_non_git_diff_descriptors(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _now_ms: i64,
    ) -> PortResult<DiffDescriptorList<NonGitCurrentDiffDescriptor>> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "Diff metadata is not supported.",
        ))
    }
    fn capture_turn_snapshot(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn_id: &TurnId,
        workdir: &std::path::Path,
        scope: &DiffCaptureScope,
        now_ms: i64,
    ) -> PortResult<TurnDiffSummary>;
    fn read_turn_diff(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn_id: &TurnId,
        now_ms: i64,
    ) -> PortResult<Option<TurnDiffSummary>>;
    /// Reads a turn diff by globally unique `session_id` when the caller has no workspace hint.
    fn read_turn_diff_by_session_id(
        &self,
        session_id: &SessionId,
        turn_id: &TurnId,
        now_ms: i64,
    ) -> PortResult<Option<TurnDiffSummary>> {
        self.read_turn_diff(
            &WorkspaceId("local".to_string()),
            session_id,
            turn_id,
            now_ms,
        )
    }
    /// Lists up to `limit` distinct non-evicted, unexpired changed paths across `session_ids`.
    /// Returns `Ok(None)` when the backend does not support path enumeration.
    fn list_changed_paths(
        &self,
        _workspace_id: &WorkspaceId,
        _session_ids: &[SessionId],
        _now_ms: i64,
        _limit: usize,
    ) -> PortResult<Option<Vec<String>>> {
        Ok(None)
    }
    /// Reads the pre-change baseline text from the earliest recorded turn touching `path`.
    fn read_earliest_old_snapshot(
        &self,
        _workspace_id: &WorkspaceId,
        _session_ids: &[SessionId],
        _path: &str,
        _now_ms: i64,
        _max_raw_bytes: usize,
    ) -> PortResult<DiffStoreOldSnapshot> {
        Ok(DiffStoreOldSnapshot::Unavailable)
    }
    /// Releases the workspace's files. The next use opens them again.
    fn close_workspace(&self, _workspace_id: &WorkspaceId) {}
    /// Gives `target` a copy of the diffs of `source`, unless it has diffs of its own.
    fn copy_workspace_diffs(&self, _source: &WorkspaceId, _target: &WorkspaceId) -> PortResult<()> {
        Ok(())
    }
    fn erase_workspace_diffs(&self, _workspace_id: &WorkspaceId) -> PortResult<()> {
        Ok(())
    }
    /// Captures a lightweight pre-turn Git baseline across `roots`.
    fn capture_turn_baseline(&self, _roots: &[TurnDiffRoot]) -> TurnDiffBaseline {
        TurnDiffBaseline::default()
    }
    /// Records and returns file changes only for paths reported in `evidence`.
    /// When `baseline` is available and marks a root as Git, pre-turn content comes from it;
    /// otherwise old text is reconstructed from `evidence`.
    #[allow(clippy::too_many_arguments)]
    fn capture_turn_snapshot_with_evidence(
        &self,
        _workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn_id: &TurnId,
        _roots: &[TurnDiffRoot],
        _baseline: Option<&TurnDiffBaseline>,
        _evidence: &[TurnFileEvidenceEvent],
        _scope: &DiffCaptureScope,
        _now_ms: i64,
    ) -> PortResult<TurnDiffSummary> {
        Ok(TurnDiffSummary {
            session_id: session_id.clone(),
            turn_id: turn_id.clone(),
            files: Vec::new(),
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleRunState {
    Pending,
    Claimed,
    SessionPrepared,
    Dispatched,
    RetryWait,
    Finished,
    Failed,
    Skipped,
}

impl ScheduleRunState {
    pub fn as_wire_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Claimed => "claimed",
            Self::SessionPrepared => "session_prepared",
            Self::Dispatched => "dispatched",
            Self::RetryWait => "retry_wait",
            Self::Finished => "finished",
            Self::Failed => "failed",
            Self::Skipped => "skipped",
        }
    }

    pub fn from_wire_str(raw: &str) -> Option<Self> {
        match raw {
            "pending" => Some(Self::Pending),
            "claimed" => Some(Self::Claimed),
            "session_prepared" => Some(Self::SessionPrepared),
            "dispatched" => Some(Self::Dispatched),
            "retry_wait" => Some(Self::RetryWait),
            "finished" => Some(Self::Finished),
            "failed" => Some(Self::Failed),
            "skipped" => Some(Self::Skipped),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleCursorRecord {
    pub workspace_id: WorkspaceId,
    pub schedule_id: String,
    pub activation_id: String,
    pub fingerprint: String,
    pub last_slot: Option<i64>,
    pub next_slot: Option<i64>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleLedgerRunRecord {
    pub run_key: String,
    pub workspace_id: WorkspaceId,
    pub schedule_id: String,
    pub state: ScheduleRunState,
    pub planned_at: i64,
    pub payload_json: String,
}

pub trait ScheduleLedgerPort: Send + Sync {
    fn read_planning_cursor(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        activation_id: &str,
    ) -> PortResult<Option<ScheduleCursorRecord>>;
    fn commit_planned_slot(
        &self,
        cursor: &ScheduleCursorRecord,
        run: Option<&ScheduleLedgerRunRecord>,
    ) -> PortResult<()>;
    fn commit_manual_run(&self, _run: &ScheduleLedgerRunRecord) -> PortResult<bool> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "schedule ledger unavailable",
        ))
    }
    fn get_run(&self, run_key: &str) -> PortResult<Option<ScheduleLedgerRunRecord>>;
    fn unfinished_runs(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<ScheduleLedgerRunRecord>>;
    /// Returns the most recent ledger runs per schedule in a workspace (newest first).
    fn latest_schedule_runs(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<ScheduleLedgerRunRecord>> {
        Ok(Vec::new())
    }
    fn transition_run(
        &self,
        run_key: &str,
        allowed_from: &[ScheduleRunState],
        next_state: ScheduleRunState,
        updated_payload_json: &str,
    ) -> PortResult<()>;
    fn has_consumed_complete_message(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
    ) -> PortResult<bool>;
    fn erase_workspace_ledger(&self, _workspace_id: &WorkspaceId) -> PortResult<()> {
        Ok(())
    }
}

#[derive(Default)]
pub struct UnavailableScheduleLedger;

impl ScheduleLedgerPort for UnavailableScheduleLedger {
    fn read_planning_cursor(
        &self,
        _workspace_id: &WorkspaceId,
        _schedule_id: &str,
        _activation_id: &str,
    ) -> PortResult<Option<ScheduleCursorRecord>> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "schedule ledger unavailable",
        ))
    }

    fn commit_planned_slot(
        &self,
        _cursor: &ScheduleCursorRecord,
        _run: Option<&ScheduleLedgerRunRecord>,
    ) -> PortResult<()> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "schedule ledger unavailable",
        ))
    }

    fn commit_manual_run(&self, _run: &ScheduleLedgerRunRecord) -> PortResult<bool> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "schedule ledger unavailable",
        ))
    }

    fn get_run(&self, _run_key: &str) -> PortResult<Option<ScheduleLedgerRunRecord>> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "schedule ledger unavailable",
        ))
    }

    fn unfinished_runs(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<ScheduleLedgerRunRecord>> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "schedule ledger unavailable",
        ))
    }

    fn latest_schedule_runs(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<ScheduleLedgerRunRecord>> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "schedule ledger unavailable",
        ))
    }

    fn transition_run(
        &self,
        _run_key: &str,
        _allowed_from: &[ScheduleRunState],
        _next_state: ScheduleRunState,
        _updated_payload_json: &str,
    ) -> PortResult<()> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "schedule ledger unavailable",
        ))
    }

    fn has_consumed_complete_message(
        &self,
        _workspace_id: &WorkspaceId,
        _schedule_id: &str,
    ) -> PortResult<bool> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "schedule ledger unavailable",
        ))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AutomationWorkspaceScope {
    pub machine_id: MachineId,
    pub workspace_id: WorkspaceId,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutomationWaitState {
    Waiting,
    Checking,
    Matched,
    Cancelled,
    Expired,
    Failed,
    Superseded,
}

impl AutomationWaitState {
    pub fn as_wire_str(self) -> &'static str {
        match self {
            Self::Waiting => "waiting",
            Self::Checking => "checking",
            Self::Matched => "matched",
            Self::Cancelled => "cancelled",
            Self::Expired => "expired",
            Self::Failed => "failed",
            Self::Superseded => "superseded",
        }
    }

    pub fn from_wire_str(raw: &str) -> Option<Self> {
        match raw {
            "waiting" => Some(Self::Waiting),
            "checking" => Some(Self::Checking),
            "matched" => Some(Self::Matched),
            "cancelled" => Some(Self::Cancelled),
            "expired" => Some(Self::Expired),
            "failed" => Some(Self::Failed),
            "superseded" => Some(Self::Superseded),
            _ => None,
        }
    }

    pub fn is_terminal(self) -> bool {
        match self {
            Self::Matched | Self::Cancelled | Self::Expired | Self::Failed | Self::Superseded => {
                true
            }
            Self::Waiting | Self::Checking => false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutomationRunOutcome {
    Exited,
    SpawnFailed,
    Interrupted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRunExit {
    pub ended_at: i64,
    pub outcome: AutomationRunOutcome,
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub tail: String,
    pub log_truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationManagedRun {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
    pub log_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit: Option<AutomationRunExit>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationMatchResult {
    pub resume_text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationEvidenceEntry {
    pub source_id: String,
    pub revision: String,
    pub session_id: String,
    pub pr_url: String,
    pub repository: String,
    pub head_sha: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationReadObservation {
    pub value: Value,
    pub observed_at: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub evidence: Vec<AutomationEvidenceEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationWaitRecord {
    pub id: String,
    pub session_id: SessionId,
    pub workspace_id: WorkspaceId,
    pub owner_user_id: UserId,
    pub owner_machine_id: MachineId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub program: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run: Option<AutomationManagedRun>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub causal: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub interval_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    pub next_check_at: i64,
    pub checks: u64,
    pub consecutive_errors: u32,
    pub state: AutomationWaitState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<AutomationMatchResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invocation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reads: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evidence: Option<Vec<AutomationEvidenceEntry>>,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRegistrationInput {
    pub program: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    pub reason: Option<String>,
    pub interval_ms: i64,
    pub expires_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRunInput {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub env: Option<BTreeMap<String, String>>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutomationReceiptState {
    Accepted,
    Waiting,
    Resolved,
    Submitting,
    Queued,
    Running,
    Blocked,
    Unknown,
    Cancelling,
    /// Legacy Rust-only terminal state retained for reading pre-fix rows; new writes use TS-compatible `Settled`/`Failed`.
    Completed,
    Settled,
    Cancelled,
    /// Legacy Rust-only terminal state retained for reading pre-fix rows; new writes use TS-compatible `Failed`.
    Dropped,
    Failed,
    Superseded,
}

impl AutomationReceiptState {
    pub fn as_wire_str(self) -> &'static str {
        match self {
            Self::Accepted => "accepted",
            Self::Waiting => "waiting",
            Self::Resolved => "resolved",
            Self::Submitting => "submitting",
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Blocked => "blocked",
            Self::Unknown => "unknown",
            Self::Cancelling => "cancelling",
            Self::Completed => "completed",
            Self::Settled => "settled",
            Self::Cancelled => "cancelled",
            Self::Dropped => "dropped",
            Self::Failed => "failed",
            Self::Superseded => "superseded",
        }
    }

    pub fn from_wire_str(raw: &str) -> Option<Self> {
        match raw {
            "accepted" => Some(Self::Accepted),
            "waiting" => Some(Self::Waiting),
            "resolved" => Some(Self::Resolved),
            "submitting" => Some(Self::Submitting),
            "queued" => Some(Self::Queued),
            "running" => Some(Self::Running),
            "blocked" => Some(Self::Blocked),
            "unknown" => Some(Self::Unknown),
            "cancelling" => Some(Self::Cancelling),
            "completed" => Some(Self::Completed),
            "settled" => Some(Self::Settled),
            "cancelled" => Some(Self::Cancelled),
            "dropped" => Some(Self::Dropped),
            "failed" => Some(Self::Failed),
            "superseded" => Some(Self::Superseded),
            _ => None,
        }
    }

    pub fn is_terminal(self) -> bool {
        match self {
            Self::Completed
            | Self::Settled
            | Self::Cancelled
            | Self::Dropped
            | Self::Failed
            | Self::Superseded => true,
            Self::Accepted
            | Self::Waiting
            | Self::Resolved
            | Self::Submitting
            | Self::Queued
            | Self::Running
            | Self::Blocked
            | Self::Unknown
            | Self::Cancelling => false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationReceiptRecord {
    pub id: String,
    pub delivery_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<Vec<AutomationEvidenceEntry>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub causal: Option<Value>,
    pub state: AutomationReceiptState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub rule: Value,
    pub event: Value,
    pub intent: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<SessionId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<TurnId>,
    pub attempts: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capacity_wake_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prepared: Option<Value>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AutomationReceiptPatch {
    pub state: AutomationReceiptState,
    pub reason: Option<String>,
    pub turn_id: Option<TurnId>,
    pub attempts: u32,
    pub retry_at: Option<i64>,
    pub now_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AutomationWaitCompletion {
    pub wait_id: String,
    pub reads: Vec<String>,
    pub evidence: Vec<AutomationEvidenceEntry>,
    pub now_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationActivityCursor {
    pub updated_at: i64,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationActivityPage {
    pub items: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<AutomationActivityCursor>,
}

pub trait AutomationStorePort: Send + Sync {
    fn workspace_run_logs_dir(&self, scope: &AutomationWorkspaceScope) -> PathBuf;
    fn register_wait(
        &self,
        scope: &AutomationWorkspaceScope,
        session_id: &SessionId,
        owner_user_id: &UserId,
        input: &AutomationRegistrationInput,
        now_ms: i64,
    ) -> PortResult<AutomationWaitRecord>;
    fn register_run(
        &self,
        scope: &AutomationWorkspaceScope,
        session_id: &SessionId,
        owner_user_id: &UserId,
        input: &AutomationRunInput,
        now_ms: i64,
    ) -> PortResult<AutomationWaitRecord>;
    fn get_wait(
        &self,
        scope: &AutomationWorkspaceScope,
        wait_id: &str,
    ) -> PortResult<Option<AutomationWaitRecord>>;
    fn list_waits(
        &self,
        scope: &AutomationWorkspaceScope,
        owner_user_id: Option<&UserId>,
        session_id: Option<&SessionId>,
    ) -> PortResult<Vec<AutomationWaitRecord>>;
    fn due_waits(
        &self,
        scope: &AutomationWorkspaceScope,
        now_ms: i64,
        limit: usize,
    ) -> PortResult<Vec<AutomationWaitRecord>>;
    fn claim_wait(
        &self,
        scope: &AutomationWorkspaceScope,
        wait_id: &str,
        now_ms: i64,
    ) -> PortResult<Option<AutomationWaitRecord>>;
    fn claim_run_start(
        &self,
        scope: &AutomationWorkspaceScope,
        wait_id: &str,
        now_ms: i64,
    ) -> PortResult<bool>;
    fn record_run_pid(
        &self,
        scope: &AutomationWorkspaceScope,
        wait_id: &str,
        pid: u32,
        now_ms: i64,
    ) -> PortResult<()>;
    fn record_run_exit(
        &self,
        scope: &AutomationWorkspaceScope,
        wait_id: &str,
        exit: &AutomationRunExit,
        now_ms: i64,
    ) -> PortResult<Option<AutomationWaitRecord>>;
    fn orphan_started_runs(
        &self,
        scope: &AutomationWorkspaceScope,
        now_ms: i64,
    ) -> PortResult<usize>;
    fn finish_wait_not_ready(
        &self,
        scope: &AutomationWorkspaceScope,
        completion: &AutomationWaitCompletion,
        next_check_at: i64,
    ) -> PortResult<()>;
    fn finish_wait_matched(
        &self,
        scope: &AutomationWorkspaceScope,
        completion: &AutomationWaitCompletion,
        result: &AutomationMatchResult,
    ) -> PortResult<Option<AutomationReceiptRecord>>;
    fn finish_wait_error(
        &self,
        scope: &AutomationWorkspaceScope,
        wait_id: &str,
        error_msg: &str,
        failed: bool,
        next_check_at: i64,
        now_ms: i64,
    ) -> PortResult<()>;
    fn expire_wait(
        &self,
        scope: &AutomationWorkspaceScope,
        wait_id: &str,
        now_ms: i64,
    ) -> PortResult<()>;
    fn prune_terminal_waits(
        &self,
        _scope: &AutomationWorkspaceScope,
        _cutoff_ms: i64,
    ) -> PortResult<usize> {
        Ok(0)
    }
    fn cancel_item(
        &self,
        scope: &AutomationWorkspaceScope,
        id: &str,
        now_ms: i64,
    ) -> PortResult<Option<Value>>;
    /// Atomically cancels an existing wait inside one transaction only when
    /// `id`, workspace, machine, owner, session, state, `updated_at`, and
    /// `invocation_id` match `expected`. Never matches receipt IDs.
    fn cancel_wait_if_matches(
        &self,
        _scope: &AutomationWorkspaceScope,
        _expected: &AutomationWaitRecord,
        _now_ms: i64,
    ) -> PortResult<Option<AutomationWaitRecord>> {
        Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            "conditional wait cancel unsupported",
        ))
    }
    fn get_receipt(
        &self,
        scope: &AutomationWorkspaceScope,
        receipt_id: &str,
    ) -> PortResult<Option<AutomationReceiptRecord>>;
    fn actionable_receipts(
        &self,
        scope: &AutomationWorkspaceScope,
        now_ms: i64,
        limit: usize,
    ) -> PortResult<Vec<AutomationReceiptRecord>>;
    fn update_receipt(
        &self,
        scope: &AutomationWorkspaceScope,
        receipt_id: &str,
        patch: &AutomationReceiptPatch,
    ) -> PortResult<()>;
    fn update_receipt_if_state(
        &self,
        scope: &AutomationWorkspaceScope,
        receipt_id: &str,
        expected_state: AutomationReceiptState,
        patch: &AutomationReceiptPatch,
    ) -> PortResult<bool> {
        let Some(existing) = self.get_receipt(scope, receipt_id)? else {
            return Ok(false);
        };
        if existing.state != expected_state {
            return Ok(false);
        }
        self.update_receipt(scope, receipt_id, patch)?;
        Ok(true)
    }
    fn read_session_settings(
        &self,
        scope: &AutomationWorkspaceScope,
        session_id: &SessionId,
    ) -> PortResult<Value>;
    fn configure_session_settings(
        &self,
        scope: &AutomationWorkspaceScope,
        session_id: &SessionId,
        user_id: &UserId,
        settings: &Value,
        now_ms: i64,
    ) -> PortResult<Value>;
    /// Reads the settings and their per-flag revisions in the same snapshot.
    /// A missing flag starts disabled at revision zero.
    fn read_session_settings_with_revisions(
        &self,
        _scope: &AutomationWorkspaceScope,
        _session_id: &SessionId,
    ) -> PortResult<Value> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "versioned session settings unavailable",
        ))
    }
    /// Compares one flag's value and rule revision before writing in one transaction.
    #[allow(clippy::too_many_arguments)]
    fn configure_session_settings_if(
        &self,
        _scope: &AutomationWorkspaceScope,
        _session_id: &SessionId,
        _user_id: &UserId,
        _settings: &Value,
        _expected: &Value,
        _expected_revision: u64,
        _now_ms: i64,
    ) -> PortResult<Value> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "conditional session settings update unsupported",
        ))
    }
    fn list_activities(
        &self,
        scope: &AutomationWorkspaceScope,
        owner_user_id: Option<&UserId>,
        session_id: Option<&SessionId>,
        limit: usize,
        before: Option<&AutomationActivityCursor>,
    ) -> PortResult<AutomationActivityPage>;
    fn next_due_at(&self, scope: &AutomationWorkspaceScope) -> PortResult<Option<i64>>;
    fn read_source_checkpoint(
        &self,
        _scope: &AutomationWorkspaceScope,
        _source_id: &str,
    ) -> PortResult<Option<Value>> {
        Ok(None)
    }
    fn write_source_checkpoint(
        &self,
        _scope: &AutomationWorkspaceScope,
        _source_id: &str,
        _checkpoint: &Value,
    ) -> PortResult<()> {
        Ok(())
    }
    fn read_capacity_snapshot(
        &self,
        _scope: &AutomationWorkspaceScope,
        _binding_id: &str,
    ) -> PortResult<Option<Value>> {
        Ok(None)
    }
    fn write_capacity_snapshot(
        &self,
        _scope: &AutomationWorkspaceScope,
        _binding_id: &str,
        _snapshot: &Value,
    ) -> PortResult<()> {
        Ok(())
    }
    fn read_capacity_snapshot_for_model(
        &self,
        scope: &AutomationWorkspaceScope,
        binding_id: &str,
        _model_id: Option<&str>,
    ) -> PortResult<Option<Value>> {
        self.read_capacity_snapshot(scope, binding_id)
    }
    fn write_capacity_snapshot_for_model(
        &self,
        scope: &AutomationWorkspaceScope,
        binding_id: &str,
        _model_id: Option<&str>,
        snapshot: &Value,
    ) -> PortResult<()> {
        self.write_capacity_snapshot(scope, binding_id, snapshot)
    }
    fn read_session_events(
        &self,
        _scope: &AutomationWorkspaceScope,
        _session_id: &SessionId,
        _since_ms: i64,
        _limit: usize,
    ) -> PortResult<Vec<Value>> {
        Ok(Vec::new())
    }
    fn erase_workspace_store(&self, scope: &AutomationWorkspaceScope) -> PortResult<()>;
    fn wants_read_sessions(
        &self,
        _scope: &AutomationWorkspaceScope,
        _resource: &str,
    ) -> PortResult<HashSet<SessionId>> {
        Ok(HashSet::new())
    }
    fn invalidate_reads(
        &self,
        _scope: &AutomationWorkspaceScope,
        _resource: &str,
        _session_id: &SessionId,
        _now_ms: i64,
    ) -> PortResult<usize> {
        Ok(0)
    }
    fn wake_session_blocked(
        &self,
        _scope: &AutomationWorkspaceScope,
        _session_id: &SessionId,
        _now_ms: i64,
    ) -> PortResult<usize> {
        Ok(0)
    }
    fn list_enabled_policy_rules(
        &self,
        _scope: &AutomationWorkspaceScope,
        _policy: &str,
    ) -> PortResult<Vec<Value>> {
        Ok(Vec::new())
    }
    fn find_event_receipts(
        &self,
        _scope: &AutomationWorkspaceScope,
        _event_source: &str,
        _event_id: &str,
    ) -> PortResult<Vec<AutomationReceiptRecord>> {
        Ok(Vec::new())
    }
    fn publish_delivery_step_receipt(
        &self,
        _scope: &AutomationWorkspaceScope,
        _rule: &Value,
        _event: &Value,
        _prompt: &str,
        _now_ms: i64,
    ) -> PortResult<Option<AutomationReceiptRecord>> {
        Ok(None)
    }
    fn publish_event_and_policy_receipt(
        &self,
        _scope: &AutomationWorkspaceScope,
        _event: &Value,
        _rule: Option<&Value>,
        _intent: Option<&Value>,
        _receipt_key: &str,
        _now_ms: i64,
    ) -> PortResult<Option<AutomationReceiptRecord>> {
        Ok(None)
    }
    fn publish_compact_receipt(
        &self,
        _scope: &AutomationWorkspaceScope,
        _rule: &Value,
        _event: &Value,
        _intent: &Value,
        _not_before_ms: i64,
        _now_ms: i64,
    ) -> PortResult<Option<AutomationReceiptRecord>> {
        Ok(None)
    }
    fn read_capacity_work(
        &self,
        _scope: &AutomationWorkspaceScope,
        _work_id: &str,
    ) -> PortResult<Option<Value>> {
        Ok(None)
    }
    fn update_capacity_work_state(
        &self,
        _scope: &AutomationWorkspaceScope,
        _work_id: &str,
        _state: &str,
        _now_ms: i64,
    ) -> PortResult<()> {
        Ok(())
    }
    fn supersede_capacity_work(
        &self,
        _scope: &AutomationWorkspaceScope,
        _session_id: &str,
        _turn_id: &str,
        _invocation_id: Option<&str>,
        _now_ms: i64,
    ) -> PortResult<()> {
        Ok(())
    }
    fn claim_capacity_work(
        &self,
        _scope: &AutomationWorkspaceScope,
        _work_id: &str,
        _invocation_id: &str,
    ) -> PortResult<bool> {
        Ok(true)
    }
    fn activate_current_capacity_failure(
        &self,
        _scope: &AutomationWorkspaceScope,
        _session_id: &str,
        _turn_id: &str,
        _prompt: &str,
        _now_ms: i64,
    ) -> PortResult<Option<AutomationReceiptRecord>> {
        Ok(None)
    }
    #[allow(clippy::too_many_arguments)]
    fn record_pending_work_and_receipt(
        &self,
        _scope: &AutomationWorkspaceScope,
        _work: &Value,
        _rule: Option<&Value>,
        _event: &Value,
        _prompt: &str,
        _not_before_ms: i64,
        _now_ms: i64,
    ) -> PortResult<Option<AutomationReceiptRecord>> {
        Ok(None)
    }
    fn has_pending_supervisor_work(
        &self,
        _scope: &AutomationWorkspaceScope,
        _owner_user_id: Option<&UserId>,
    ) -> PortResult<bool> {
        Ok(false)
    }
}

#[derive(Default)]
pub struct UnavailableAutomationStore;

impl AutomationStorePort for UnavailableAutomationStore {
    fn workspace_run_logs_dir(&self, _scope: &AutomationWorkspaceScope) -> PathBuf {
        PathBuf::new()
    }
    fn register_wait(
        &self,
        _scope: &AutomationWorkspaceScope,
        _session_id: &SessionId,
        _owner_user_id: &UserId,
        _input: &AutomationRegistrationInput,
        _now_ms: i64,
    ) -> PortResult<AutomationWaitRecord> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "automation store unavailable",
        ))
    }
    fn register_run(
        &self,
        _scope: &AutomationWorkspaceScope,
        _session_id: &SessionId,
        _owner_user_id: &UserId,
        _input: &AutomationRunInput,
        _now_ms: i64,
    ) -> PortResult<AutomationWaitRecord> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "automation store unavailable",
        ))
    }
    fn get_wait(
        &self,
        _scope: &AutomationWorkspaceScope,
        _wait_id: &str,
    ) -> PortResult<Option<AutomationWaitRecord>> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "automation store unavailable",
        ))
    }
    fn list_waits(
        &self,
        _scope: &AutomationWorkspaceScope,
        _owner_user_id: Option<&UserId>,
        _session_id: Option<&SessionId>,
    ) -> PortResult<Vec<AutomationWaitRecord>> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "automation store unavailable",
        ))
    }
    fn due_waits(
        &self,
        _scope: &AutomationWorkspaceScope,
        _now_ms: i64,
        _limit: usize,
    ) -> PortResult<Vec<AutomationWaitRecord>> {
        Ok(Vec::new())
    }
    fn claim_wait(
        &self,
        _scope: &AutomationWorkspaceScope,
        _wait_id: &str,
        _now_ms: i64,
    ) -> PortResult<Option<AutomationWaitRecord>> {
        Ok(None)
    }
    fn claim_run_start(
        &self,
        _scope: &AutomationWorkspaceScope,
        _wait_id: &str,
        _now_ms: i64,
    ) -> PortResult<bool> {
        Ok(false)
    }
    fn record_run_pid(
        &self,
        _scope: &AutomationWorkspaceScope,
        _wait_id: &str,
        _pid: u32,
        _now_ms: i64,
    ) -> PortResult<()> {
        Ok(())
    }
    fn record_run_exit(
        &self,
        _scope: &AutomationWorkspaceScope,
        _wait_id: &str,
        _exit: &AutomationRunExit,
        _now_ms: i64,
    ) -> PortResult<Option<AutomationWaitRecord>> {
        Ok(None)
    }
    fn orphan_started_runs(
        &self,
        _scope: &AutomationWorkspaceScope,
        _now_ms: i64,
    ) -> PortResult<usize> {
        Ok(0)
    }
    fn finish_wait_not_ready(
        &self,
        _scope: &AutomationWorkspaceScope,
        _completion: &AutomationWaitCompletion,
        _next_check_at: i64,
    ) -> PortResult<()> {
        Ok(())
    }
    fn finish_wait_matched(
        &self,
        _scope: &AutomationWorkspaceScope,
        _completion: &AutomationWaitCompletion,
        _result: &AutomationMatchResult,
    ) -> PortResult<Option<AutomationReceiptRecord>> {
        Ok(None)
    }
    fn finish_wait_error(
        &self,
        _scope: &AutomationWorkspaceScope,
        _wait_id: &str,
        _error_msg: &str,
        _failed: bool,
        _next_check_at: i64,
        _now_ms: i64,
    ) -> PortResult<()> {
        Ok(())
    }
    fn expire_wait(
        &self,
        _scope: &AutomationWorkspaceScope,
        _wait_id: &str,
        _now_ms: i64,
    ) -> PortResult<()> {
        Ok(())
    }
    fn cancel_item(
        &self,
        _scope: &AutomationWorkspaceScope,
        _id: &str,
        _now_ms: i64,
    ) -> PortResult<Option<Value>> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "automation store unavailable",
        ))
    }
    fn get_receipt(
        &self,
        _scope: &AutomationWorkspaceScope,
        _receipt_id: &str,
    ) -> PortResult<Option<AutomationReceiptRecord>> {
        Ok(None)
    }
    fn actionable_receipts(
        &self,
        _scope: &AutomationWorkspaceScope,
        _now_ms: i64,
        _limit: usize,
    ) -> PortResult<Vec<AutomationReceiptRecord>> {
        Ok(Vec::new())
    }
    fn update_receipt(
        &self,
        _scope: &AutomationWorkspaceScope,
        _receipt_id: &str,
        _patch: &AutomationReceiptPatch,
    ) -> PortResult<()> {
        Ok(())
    }
    fn read_session_settings(
        &self,
        _scope: &AutomationWorkspaceScope,
        _session_id: &SessionId,
    ) -> PortResult<Value> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "automation store unavailable",
        ))
    }
    fn configure_session_settings(
        &self,
        _scope: &AutomationWorkspaceScope,
        _session_id: &SessionId,
        _user_id: &UserId,
        _settings: &Value,
        _now_ms: i64,
    ) -> PortResult<Value> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "automation store unavailable",
        ))
    }
    fn list_activities(
        &self,
        _scope: &AutomationWorkspaceScope,
        _owner_user_id: Option<&UserId>,
        _session_id: Option<&SessionId>,
        _limit: usize,
        _before: Option<&AutomationActivityCursor>,
    ) -> PortResult<AutomationActivityPage> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "automation store unavailable",
        ))
    }
    fn next_due_at(&self, _scope: &AutomationWorkspaceScope) -> PortResult<Option<i64>> {
        Ok(None)
    }
    fn erase_workspace_store(&self, _scope: &AutomationWorkspaceScope) -> PortResult<()> {
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrPollerScopeBucket {
    pub tokens: f64,
    pub updated_at_ms: i64,
    pub frozen_until_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrPollerRepoCooldown {
    pub consecutive_failures: u32,
    pub next_retry_at_ms: i64,
    pub last_error_kind: String,
}

pub trait PrPollerStorePort: Send + Sync {
    fn read_scope(&self, scope: &str) -> PortResult<Option<PrPollerScopeBucket>>;
    fn write_scope(&self, scope: &str, bucket: &PrPollerScopeBucket) -> PortResult<()>;
    fn read_repo_cooldown(&self, key: &str) -> PortResult<Option<PrPollerRepoCooldown>>;
    fn write_repo_cooldown(&self, key: &str, cooldown: &PrPollerRepoCooldown) -> PortResult<()>;
    fn clear_repo_cooldown(&self, key: &str) -> PortResult<()>;
    fn read_target_last_success(&self, key: &str) -> PortResult<Option<i64>>;
    fn write_target_last_success(&self, key: &str, at_ms: i64) -> PortResult<()>;
    fn read_discovery_fingerprint(&self, key: &str) -> PortResult<Option<String>>;
    fn write_discovery_fingerprint(&self, key: &str, fingerprint: &str) -> PortResult<()>;
    fn clear_workspace_state(&self, workspace_id: &WorkspaceId) -> PortResult<()>;
}

#[derive(Default)]
pub struct UnavailablePrPollerStore;

impl PrPollerStorePort for UnavailablePrPollerStore {
    fn read_scope(&self, _scope: &str) -> PortResult<Option<PrPollerScopeBucket>> {
        Ok(None)
    }
    fn write_scope(&self, _scope: &str, _bucket: &PrPollerScopeBucket) -> PortResult<()> {
        Ok(())
    }
    fn read_repo_cooldown(&self, _key: &str) -> PortResult<Option<PrPollerRepoCooldown>> {
        Ok(None)
    }
    fn write_repo_cooldown(&self, _key: &str, _cooldown: &PrPollerRepoCooldown) -> PortResult<()> {
        Ok(())
    }
    fn clear_repo_cooldown(&self, _key: &str) -> PortResult<()> {
        Ok(())
    }
    fn read_target_last_success(&self, _key: &str) -> PortResult<Option<i64>> {
        Ok(None)
    }
    fn write_target_last_success(&self, _key: &str, _at_ms: i64) -> PortResult<()> {
        Ok(())
    }
    fn read_discovery_fingerprint(&self, _key: &str) -> PortResult<Option<String>> {
        Ok(None)
    }
    fn write_discovery_fingerprint(&self, _key: &str, _fingerprint: &str) -> PortResult<()> {
        Ok(())
    }
    fn clear_workspace_state(&self, _workspace_id: &WorkspaceId) -> PortResult<()> {
        Ok(())
    }
}
