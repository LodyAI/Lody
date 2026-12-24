//! The async path obtains a branch on first use. Frames only borrow installed keys.
use super::{
    CUSTODY_SUBDIR_NAME, E2eeMachineLifecycleController, atomic_write_private_file,
    identity_directory,
};
use crate::cloud_link::E2eeStreamsTarget;
use lody_core::e2ee::private_session::{Keyring, MachineBranch, PairScope, Policy};
use lody_ports::{
    PortError, PortResult, PrivateFrame, PrivateFrameError, PrivateRoomKeys, WorkspaceId,
};
use loro_e2ee_core::protocol::ledger::LedgerView;
use sha2::{Digest, Sha256};
use std::{future::Future, path::PathBuf, pin::Pin, sync::Arc};

pub(crate) struct Rooms {
    branch: Arc<MachineBranch>,
    path: PathBuf,
    control: Keyring,
    history: Keyring,
    policy: Option<Policy>,
}
fn pending() -> PortError {
    PortError::retryable("private session keys pending", None)
}
fn session(target: &E2eeStreamsTarget) -> Option<&str> {
    match target {
        E2eeStreamsTarget::Roost { session_id } => Some(session_id.as_str()),
        E2eeStreamsTarget::Doc { doc_id } => doc_id.strip_prefix("session-"),
        _ => None,
    }
    .filter(|s| s.starts_with("ps1_"))
}
impl Rooms {
    pub(crate) fn keys(&self, target: &E2eeStreamsTarget) -> &Keyring {
        if matches!(target, E2eeStreamsTarget::Doc { .. }) {
            &self.control
        } else {
            &self.history
        }
    }
    fn new(
        branch: Arc<MachineBranch>,
        id: &str,
        path: PathBuf,
        policy: Option<Policy>,
    ) -> PortResult<Self> {
        let history = branch.history(id, policy.as_ref()).map_err(|_| pending())?;
        let control = Keyring::new(branch.control(id).map_err(|_| pending())?, 0);
        Ok(Self {
            branch,
            control,
            history,
            path,
            policy,
        })
    }
}
impl E2eeMachineLifecycleController {
    pub(crate) fn private_room(
        &self,
        ws: &str,
        target: &E2eeStreamsTarget,
    ) -> PortResult<Arc<Rooms>> {
        let id = session(target).ok_or_else(pending)?;
        let slot = self
            .workspaces
            .read()
            .get(ws)
            .cloned()
            .ok_or_else(pending)?;
        let g = slot.lock();
        if g.mount_state.is_fail_closed() {
            return Err(pending());
        }
        g.private_rooms.get(id).cloned().ok_or_else(pending)
    }
    pub(super) async fn ensure_private_room(
        &self,
        ws: &str,
        target: &E2eeStreamsTarget,
    ) -> PortResult<()> {
        let Some(id) = session(target) else {
            return Ok(());
        };
        let slot = self
            .workspaces
            .read()
            .get(ws)
            .cloned()
            .ok_or_else(pending)?;
        let (scope, path) = {
            let g = slot.lock();
            if g.mount_state.is_fail_closed() {
                return Err(pending());
            }
            if g.private_rooms.contains_key(id) {
                return Ok(());
            }
            let scope = PairScope::parse(g.genesis_hash, id).map_err(|_| pending())?;
            if g.device_id != scope.machine {
                return Err(pending());
            }
            let path = identity_directory(&self.cfg.data_dir, &g.account_id, ws)?
                .join(CUSTODY_SUBDIR_NAME)
                .join(format!(
                    "private-policy-{}.json",
                    hex::encode(Sha256::digest(id))
                ));
            (scope, path)
        };
        let branch = self
            .load_private_branch(ws, scope)
            .await?
            .ok_or_else(pending)?;
        let policy: Option<Policy> = match std::fs::symlink_metadata(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Ok(m) if m.is_file() && m.len() < 32768 => Some(
                serde_json::from_slice(&std::fs::read(&path).map_err(|_| pending())?)
                    .map_err(|_| pending())?,
            ),
            _ => return Err(pending()),
        };
        if !self
            .workspaces
            .read()
            .get(ws)
            .is_some_and(|s| Arc::ptr_eq(s, &slot))
        {
            return Err(pending());
        }
        let mut g = slot.lock();
        if g.mount_state.is_fail_closed() {
            return Err(pending());
        }
        if let Some(p) = &policy {
            p.verify(g.cached_ledger_view.as_ref().ok_or_else(pending)?, id, None)
                .map_err(|_| pending())?;
        }
        g.private_rooms
            .entry(id.to_string())
            .or_insert(Arc::new(Rooms::new(Arc::new(branch), id, path, policy)?));
        Ok(())
    }
    /// Background only. Lost, stale or incomplete responses leave all installed rings usable.
    pub async fn refresh_private_rooms(&self, ws: &str) -> PortResult<()> {
        let slot = self
            .workspaces
            .read()
            .get(ws)
            .cloned()
            .ok_or_else(pending)?;
        if slot.lock().private_rooms.is_empty() {
            return Ok(());
        }
        let access = self.device_access_for_workspace(ws)?;
        let mut cursor = String::new();
        loop {
            let page = self
                .machine_backend
                .private_query(&access, &cursor, true)
                .await?;
            for head in page["heads"].as_array().ok_or_else(pending)? {
                let id = head["session"].as_str().ok_or_else(pending)?;
                let Some(old) = slot.lock().private_rooms.get(id).cloned() else {
                    continue;
                };
                if old.policy.as_ref().map(|p| p.request.as_str()) == head["request"].as_str() {
                    continue;
                }
                let Ok(row) = self.machine_backend.private_query(&access, id, false).await else {
                    continue;
                };
                let Ok(p) = serde_json::from_value::<Policy>(row["policy"].clone()) else {
                    continue;
                };
                let gate = self.workspace_lock(ws);
                let _permit = gate.lock().await;
                if !self
                    .workspaces
                    .read()
                    .get(ws)
                    .is_some_and(|s| Arc::ptr_eq(s, &slot))
                {
                    return Err(pending());
                }
                let mut g = slot.lock();
                if g.mount_state.is_fail_closed() {
                    return Err(pending());
                }
                if !g
                    .private_rooms
                    .get(id)
                    .is_some_and(|r| Arc::ptr_eq(r, &old))
                    || p.verify(
                        g.cached_ledger_view.as_ref().ok_or_else(pending)?,
                        id,
                        old.policy.as_ref(),
                    )
                    .is_err()
                {
                    continue;
                }
                let bytes = serde_json::to_vec(&p).map_err(|_| pending())?;
                let next = Rooms::new(old.branch.clone(), id, old.path.clone(), Some(p))?;
                atomic_write_private_file(&next.path, &bytes)?;
                g.private_rooms.insert(id.to_string(), Arc::new(next));
            }
            let Some(next) = page["next"].as_str() else {
                break;
            };
            if next <= cursor.as_str() {
                return Err(pending());
            }
            cursor = next.to_owned();
        }
        Ok(())
    }
}

impl E2eeMachineLifecycleController {
    fn with_private_ring(
        &self,
        frame: &PrivateFrame<'_>,
        use_ring: impl FnOnce(&Keyring, &LedgerView, &[u8; 32]) -> Result<Vec<u8>, PrivateFrameError>,
    ) -> Result<Vec<u8>, PrivateFrameError> {
        let slot = self.workspaces.read().get(&frame.workspace_id.0).cloned();
        let slot = slot.ok_or(PrivateFrameError::MissingKey)?;
        let g = slot.lock();
        let (Some(rooms), Some(view), false) = (
            g.private_rooms.get(frame.session_id),
            g.cached_ledger_view.as_ref(),
            g.mount_state.is_fail_closed(),
        ) else {
            return Err(PrivateFrameError::MissingKey);
        };
        let ring = if frame.resource.starts_with("doc:") {
            &rooms.control
        } else {
            &rooms.history
        };
        use_ring(ring, view, &g.device_id)
    }

    fn has_private_room(&self, ws: &str, id: &str) -> bool {
        let slot = self.workspaces.read().get(ws).cloned();
        slot.is_some_and(|slot| slot.lock().private_rooms.contains_key(id))
    }
}

/// The desktop's daemon syncs through the shared engine, which borrows this machine's keys here.
impl PrivateRoomKeys for E2eeMachineLifecycleController {
    fn seal(
        &self,
        frame: &PrivateFrame<'_>,
        plaintext: &[u8],
    ) -> Result<Vec<u8>, PrivateFrameError> {
        self.with_private_ring(frame, |ring, view, device| {
            ring.seal_frame(view, device, frame, plaintext)
        })
    }

    fn open(
        &self,
        frame: &PrivateFrame<'_>,
        author: &[u8; 32],
        sealed: &[u8],
    ) -> Result<Vec<u8>, PrivateFrameError> {
        self.with_private_ring(frame, |ring, view, _| {
            ring.open_frame(view, author, frame, sealed)
        })
    }

    fn load<'a>(
        &'a self,
        workspace_id: &'a WorkspaceId,
        session_id: &'a str,
    ) -> Pin<Box<dyn Future<Output = PortResult<()>> + Send + 'a>> {
        Box::pin(async move {
            // Known rooms miss a key only after the owner changed who may read them.
            if self.has_private_room(&workspace_id.0, session_id) {
                return self.refresh_private_rooms(&workspace_id.0).await;
            }
            let target = E2eeStreamsTarget::Roost {
                session_id: session_id.to_owned(),
            };
            self.ensure_private_room(&workspace_id.0, &target).await
        })
    }
}
