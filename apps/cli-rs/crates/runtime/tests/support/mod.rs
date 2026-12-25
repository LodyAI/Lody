//! The lib tests' no-op doubles, shared with the integration test binaries.
#![allow(dead_code, unused_imports)]

use lody_app::{MachineId, SessionId, UserId, WorkspaceId};
use lody_ports::{
    ControlPlanePort, LocalProjectId, LocalProjectRecord, MachineAccessCheck,
    MachineAccessDecision, PortError, PortErrorKind, PortResult, ProjectStorePort,
    StreamsSyncToken,
};
use lody_runtime::{DaemonDependencies, SystemClock, SystemIdGenerator};
use std::collections::BTreeMap;
use std::path::Path;

#[path = "../../src/test_support.rs"]
mod doubles;

pub(crate) use doubles::*;

/// Keeps the registered projects, each under its own name as id.
pub(crate) struct InMemoryProjects(
    pub(crate) parking_lot::Mutex<BTreeMap<LocalProjectId, LocalProjectRecord>>,
);
impl ProjectStorePort for InMemoryProjects {
    fn register_project(&self, name: &str, root: &Path) -> PortResult<LocalProjectRecord> {
        let rec = LocalProjectRecord {
            project_id: LocalProjectId(name.to_string()),
            name: name.to_string(),
            root_path: root.to_path_buf(),
            git_summary: None,
        };
        self.0.lock().insert(rec.project_id.clone(), rec.clone());
        Ok(rec)
    }
    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        Ok(self.0.lock().values().cloned().collect())
    }
    fn get_project(&self, project_id: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        Ok(self.0.lock().get(project_id).cloned())
    }
}

/// `user-1` is signed in and may access every machine.
pub(crate) struct UserOneControlPlane;
impl ControlPlanePort for UserOneControlPlane {
    fn verify_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }

    fn verify_delegated_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }

    fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
        Ok(())
    }

    fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Err(PortError::new(PortErrorKind::Unavailable, "unused"))
    }

    fn verify_session_history_read(
        &self,
        _: &WorkspaceId,
        _: &MachineId,
        _: &SessionId,
        _: &str,
    ) -> PortResult<bool> {
        Ok(true)
    }

    fn has_authenticated_session(&self) -> Option<bool> {
        Some(true)
    }

    fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(Some(UserId("user-1".to_string())))
    }
}
