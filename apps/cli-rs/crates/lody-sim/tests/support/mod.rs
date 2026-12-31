//! Doubles shared by the daemon tests.
#![allow(dead_code)]

use async_trait::async_trait;
use lody_core::{AuthAndAccessPort, LodyControlBackend, ServerProfile, StreamsTokenPort};
use lody_ports::{
    AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, ArtifactRegistryPort,
    DiffCaptureScope, DiffStorePort, HistoryPort, HistoryTurnRecord, InboxStorePort,
    InstalledArtifact, LocalProjectId, LocalProjectRecord, MachineAccessCheck,
    MachineAccessDecision, MachineId, ManagedArtifactSource, PermissionDecision, PortError,
    PortResult, ProjectStorePort, SessionId, SteerVerdict, StreamsSyncToken, SubmissionStage,
    TurnDiffSummary, TurnId, UserId, WorkspaceId, WorktreeLease, WorktreePort,
};
use std::path::Path;
use std::sync::Arc;

#[derive(Default)]
pub(crate) struct NoopInbox;
impl InboxStorePort for NoopInbox {
    fn admit_turn(
        &self,
        _: &lody_ports::AdmittedTurnInput,
    ) -> PortResult<lody_ports::AdmissionVerdict> {
        Ok(lody_ports::AdmissionVerdict::Admitted)
    }
    fn claim_next_runnable(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Option<lody_ports::AdmittedTurnInput>> {
        Ok(None)
    }
    fn update_submission_stage(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &TurnId,
        _: SubmissionStage,
    ) -> PortResult<()> {
        Ok(())
    }
    fn set_inbox_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
        Ok(())
    }
}

#[derive(Default)]
pub(crate) struct NoopHistory;
impl HistoryPort for NoopHistory {
    fn backend_name(&self) -> &'static str {
        "noop"
    }
    fn is_user_turn_durable(&self, _: &WorkspaceId, _: &SessionId, _: &TurnId) -> PortResult<bool> {
        Ok(true)
    }
    fn read_session_turns(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Vec<HistoryTurnRecord>> {
        Ok(Vec::new())
    }
    fn upsert_turn_record(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &HistoryTurnRecord,
    ) -> PortResult<()> {
        Ok(())
    }
}

#[derive(Default)]
pub(crate) struct NoopProjects;
impl ProjectStorePort for NoopProjects {
    fn register_project(&self, _: &str, _: &Path) -> PortResult<LocalProjectRecord> {
        Err(PortError::capability_unavailable("projects"))
    }
    fn get_project(&self, _: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        Ok(None)
    }
    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        Ok(Vec::new())
    }
}

#[derive(Default)]
pub(crate) struct NoopDiffs;
impl DiffStorePort for NoopDiffs {
    fn capture_turn_snapshot(
        &self,
        _: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
        _: &Path,
        _: &DiffCaptureScope,
        _: i64,
    ) -> PortResult<TurnDiffSummary> {
        Ok(TurnDiffSummary {
            session_id: sid.clone(),
            turn_id: tid.clone(),
            files: Vec::new(),
        })
    }
    fn read_turn_diff(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &TurnId,
        _: i64,
    ) -> PortResult<Option<TurnDiffSummary>> {
        Ok(None)
    }
}

pub(crate) struct NoopArtifacts(pub(crate) ManagedArtifactSource);
impl ArtifactRegistryPort for NoopArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &self.0
    }
    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::capability_unavailable("artifacts"))
    }
}

pub(crate) struct NoopWorktree;
impl WorktreePort for NoopWorktree {
    fn supports_git_worktree(&self) -> bool {
        false
    }
    fn acquire_worktree(
        &self,
        _: &LocalProjectId,
        _: &Path,
        _: &SessionId,
        _: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        Err(PortError::capability_unavailable("worktree"))
    }
    fn release_worktree(&self, _: &WorktreeLease) -> PortResult<()> {
        Ok(())
    }
}

pub(crate) struct NoopSession;
impl AcpSessionPort for NoopSession {
    fn acp_session_id(&self) -> &str {
        "acp-sim"
    }
    fn send_prompt(&self, _: &str) -> PortResult<()> {
        Ok(())
    }
    fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
        Ok(SteerVerdict::Applied)
    }
    fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
        Ok(())
    }
    fn cancel_turn(&self) -> PortResult<()> {
        Ok(())
    }
    fn terminate(&self) -> PortResult<()> {
        Ok(())
    }
}

pub(crate) struct NoopAcp;
impl AcpLauncherPort for NoopAcp {
    fn max_concurrent_starts(&self) -> usize {
        2
    }
    fn launch_session(
        &self,
        _: &AcpSpawnSpec,
        _: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        Ok(Box::new(NoopSession))
    }
}

pub(crate) struct LocalTestBackend {
    pub(crate) profile: ServerProfile,
    pub(crate) user_id: String,
}
#[async_trait]
impl AuthAndAccessPort for LocalTestBackend {
    async fn verify_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }
    async fn verify_delegated_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }
    async fn register_machine(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &MachineId,
    ) -> PortResult<()> {
        Ok(())
    }
    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(Some(UserId(self.user_id.clone())))
    }
}
#[async_trait]
impl StreamsTokenPort for LocalTestBackend {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("local_only"))
    }
    async fn mint_streams_sync_token_with_host_auth(
        &self,
        workspace_id: &WorkspaceId,
        _host_auth_token: &str,
    ) -> PortResult<StreamsSyncToken> {
        self.mint_streams_sync_token(workspace_id).await
    }
}
impl LodyControlBackend for LocalTestBackend {
    fn profile(&self) -> &ServerProfile {
        &self.profile
    }
    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        self
    }
    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        self
    }
}
