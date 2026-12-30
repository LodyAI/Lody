//! Doubles shared by the conformance test binaries.
#![allow(dead_code)]

use lody_agent::StdioAcpLauncher;
use lody_ports::{
    AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, ArtifactRegistryPort, BackendPort,
    BackendProfile, ControlPlanePort, DiffCaptureScope, DiffStorePort, InstalledArtifact,
    LocalProjectId, LocalProjectRecord, ManagedArtifactSource, PortError, PortResult,
    ProjectStorePort, SessionId, TurnDiffSummary, TurnId, WorkspaceId, WorktreeLease, WorktreePort,
};
use std::path::Path;
use std::sync::{Arc, Mutex};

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
pub(crate) struct NoopDiff;
impl DiffStorePort for NoopDiff {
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

pub(crate) struct MainBranchWorktree;
impl WorktreePort for MainBranchWorktree {
    fn supports_git_worktree(&self) -> bool {
        false
    }
    fn acquire_worktree(
        &self,
        pid: &LocalProjectId,
        root: &Path,
        sid: &SessionId,
        base: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        Ok(WorktreeLease {
            session_id: sid.clone(),
            project_id: pid.clone(),
            branch_name: "main".to_string(),
            base_branch: base.map(ToOwned::to_owned),
            worktree_path: root.to_path_buf(),
        })
    }
    fn release_worktree(&self, _: &WorktreeLease) -> PortResult<()> {
        Ok(())
    }
}

pub(crate) struct DummyProjects;
impl ProjectStorePort for DummyProjects {
    fn register_project(&self, name: &str, root: &Path) -> PortResult<LocalProjectRecord> {
        Ok(LocalProjectRecord {
            project_id: LocalProjectId("p_unused".to_string()),
            name: name.to_string(),
            root_path: root.to_path_buf(),
            git_summary: None,
        })
    }
    fn get_project(&self, _: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        Ok(None)
    }
    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        Ok(Vec::new())
    }
}

pub(crate) struct DummyWorktree;
impl WorktreePort for DummyWorktree {
    fn supports_git_worktree(&self) -> bool {
        false
    }
    fn acquire_worktree(
        &self,
        pid: &LocalProjectId,
        root: &Path,
        sid: &SessionId,
        base_branch: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        Ok(WorktreeLease {
            project_id: pid.clone(),
            session_id: sid.clone(),
            worktree_path: root.to_path_buf(),
            branch_name: format!("branch-{}", sid.0),
            base_branch: base_branch.map(ToOwned::to_owned),
        })
    }
    fn release_worktree(&self, _: &WorktreeLease) -> PortResult<()> {
        Ok(())
    }
}

pub(crate) struct RecordingAcpLauncher {
    pub(crate) inner: StdioAcpLauncher,
    pub(crate) launches: Mutex<Vec<AcpSpawnSpec>>,
    pub(crate) launched: tokio::sync::Notify,
}
impl RecordingAcpLauncher {
    pub(crate) fn new() -> Self {
        Self {
            inner: StdioAcpLauncher::new(2),
            launches: Mutex::new(Vec::new()),
            launched: tokio::sync::Notify::new(),
        }
    }

    pub(crate) fn launches(&self) -> Vec<AcpSpawnSpec> {
        self.launches.lock().unwrap().clone()
    }
}
impl AcpLauncherPort for RecordingAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        self.inner.max_concurrent_starts()
    }

    fn launch_session(
        &self,
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        self.launches.lock().unwrap().push(spec.clone());
        self.launched.notify_one();
        self.inner.launch_session(spec, sink)
    }
}

/// A backend with a profile and a control plane, and no optional service.
pub(crate) struct StaticBackend<C> {
    pub(crate) profile: BackendProfile,
    pub(crate) cp: Arc<C>,
}
impl<C: ControlPlanePort> BackendPort for StaticBackend<C> {
    fn profile(&self) -> &BackendProfile {
        &self.profile
    }
    fn control_plane(&self) -> &dyn ControlPlanePort {
        self.cp.as_ref()
    }
}
