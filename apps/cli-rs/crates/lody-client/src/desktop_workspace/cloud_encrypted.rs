//! Access for a verified personal device with existing Rust custody.
//! Nothing from the reader, device or ledger is serialized for the renderer.
use super::{
    DesktopWindow, NextCloudReader, ResolvedVisibility, WorkspaceAccessMode, denied, index, stale,
};
use crate::e2ee::{ClientE2eeEngine, DesktopPersonalRead, DesktopPersonalState};
use crate::util::random_uuid_v4;
use lody_core::ServerId;
use lody_ports::{PortResult, UserId, WorkspaceId, WorkspaceSecurityMode, names_local_workspace};
use parking_lot::Mutex;
use std::{
    collections::HashSet,
    sync::{
        Arc, Weak,
        atomic::{AtomicU64, Ordering},
    },
};
use tokio_util::sync::CancellationToken;

struct Lease {
    engine: Arc<dyn ClientE2eeEngine>,
    window: Weak<DesktopWindow>,
    workspace: WorkspaceId,
    account: UserId,
    owner: String,
    stopped: CancellationToken,
}

impl Drop for Lease {
    fn drop(&mut self) {
        self.stopped.cancel();
        if let Some(window) = self.window.upgrade() {
            window.remove_e2ee_reader(&self.workspace, Some(&self.owner));
        }
        self.engine
            .release_desktop_reader(&self.workspace, &self.owner);
    }
}

pub(super) struct Authorization {
    lease: Lease,
    permit: DesktopPersonalRead,
    list: Mutex<Option<Arc<ListAccess>>>,
}

struct ListAccess {
    revision: AtomicU64,
    bindings: [u8; 32],
    wanted: Vec<String>,
    visible: HashSet<String>,
}

impl DesktopPersonalRead {
    pub(crate) fn owns_machine(
        &self,
        id: &str,
        view: &crate::e2ee::DesktopEncryptedMachineSharing,
    ) -> bool {
        self.machines.contains(id)
            && view.machine_id == id
            && !view.unavailable
            && !view.removed
            && view.owner_membership_id == self.membership
            && view.denied_reason.is_none()
    }
}

impl Authorization {
    pub(super) fn turn_target<'a>(
        &'a self,
        session: &'a lody_ports::SessionId,
        machine: &'a str,
    ) -> PortResult<crate::host_bridge::EncryptedTurnTarget<'a>> {
        let lease = &self.lease;
        let target = crate::host_bridge::EncryptedTurnTarget {
            workspace: &lease.workspace,
            session,
            machine,
            account: &lease.account.0,
            reader: &lease.owner,
            permit: &self.permit,
        };
        if lease.stopped.is_cancelled() || !target.current(lease.engine.as_ref()) {
            return Err(denied());
        }
        Ok(target)
    }

    pub(super) fn current(&self, mode: &WorkspaceSecurityMode) -> bool {
        let lease = &self.lease;
        matches!(mode, WorkspaceSecurityMode::Encrypted { genesis_hash } if *genesis_hash == self.permit.genesis)
            && !lease.stopped.is_cancelled()
            && lease.engine.owns_desktop_reader(
                &lease.workspace,
                &lease.account.0,
                &lease.owner,
                self.permit.generation,
            )
    }

    pub(super) fn stopped(&self) -> CancellationToken {
        self.lease.stopped.clone()
    }

    pub(super) fn record_list(
        &self,
        revision: u64,
        wanted: &HashSet<&str>,
        vis: &ResolvedVisibility,
        bindings: [u8; 32],
    ) -> PortResult<()> {
        let mut list = self.list.lock();
        // A stale continuation must not overwrite the grants of an earlier
        // page that is still displayed in this window.
        if let Some(previous) = list.as_ref() {
            if bindings != previous.bindings || vis.owned_machine_ids != previous.visible {
                return Err(stale());
            }
            previous.revision.fetch_max(revision, Ordering::Release);
            return Ok(());
        }
        let wanted = self
            .permit
            .machines
            .iter()
            .filter(|id| wanted.contains(id.as_str()))
            .cloned()
            .collect();
        *list = Some(Arc::new(ListAccess {
            revision: AtomicU64::new(revision),
            bindings,
            wanted,
            visible: vis.owned_machine_ids.clone(),
        }));
        Ok(())
    }

    async fn check_workspace(&self, window: &DesktopWindow) -> PortResult<()> {
        let ws = &self.lease.workspace;
        match window.resolve_workspace_access_mode(ws).await? {
            WorkspaceAccessMode::Encrypted {
                account_id,
                membership_id: Some(member),
                ledger_head_hex: Some(head),
                upgrade_required: false,
                ..
            } if account_id == self.lease.account.0
                && member == self.permit.membership
                && head == self.permit.ledger_head
                && self.current(&window.next_cloud_mode(ws)) =>
            {
                Ok(())
            }
            _ => Err(denied()),
        }
    }

    pub(super) async fn visibility(
        &self,
        window: &DesktopWindow,
        wanted: &HashSet<&str>,
    ) -> PortResult<ResolvedVisibility> {
        let lease = &self.lease;
        if !self.current(&window.next_cloud_mode(&lease.workspace)) {
            return Err(denied());
        }
        let renewed = lease
            .engine
            .desktop_personal_read(&lease.workspace, &lease.account.0, &lease.owner, false)
            .await?;
        if renewed != self.permit {
            return Err(stale());
        }
        // Machine IDs in Meta are untrusted. Only the verified ledger can
        // choose policy lookups. Read fresh original policies even if the
        // ledger head is unchanged. Never promote a team share to ownership.
        let mut views = Vec::new();
        for machine in self
            .permit
            .machines
            .iter()
            .filter(|id| wanted.contains(id.as_str()))
        {
            let view = lease
                .engine
                .desktop_read_machine_sharing_cached(&lease.workspace, machine)
                .await?;
            if view.machine_id != *machine || view.unavailable {
                return Err(denied());
            }
            if self.permit.owns_machine(machine, &view) {
                views.push(view);
            }
        }
        self.check_workspace(window).await?;
        Ok(ResolvedVisibility::from_encrypted_views(
            Some(&self.permit.membership),
            &HashSet::new(),
            views.iter(),
        ))
    }
}

impl DesktopWindow {
    /// This typed path receives an account and genesis chosen by the host.
    /// It never forwards renderer-supplied commands to the E2EE engine.
    pub async fn next_personal_pairing(
        &self,
        session: &crate::e2ee_runtime::NextPairing,
        step: crate::e2ee_runtime::PairingStep,
    ) -> PortResult<crate::e2ee_runtime::PairingEvent> {
        let account = UserId(session.account.clone());
        if self.runtime().read_only_offline() || names_local_workspace(&session.workspace.0) {
            return Err(denied());
        }
        self.next_cloud_identity(&session.server, &account).await?;
        let closed = self.closed_token();
        let reply = tokio::select! {
            biased;
            () = closed.cancelled() => return Err(stale()),
            result = self.runtime().e2ee_engine().desktop_personal_pairing(session, step) => result?,
        };
        self.next_cloud_identity(&session.server, &account).await?;
        Ok(reply)
    }

    /// A separate, user-initiated operation. Native custody owns the temporary
    /// reader. No content scope or device key is returned to the caller.
    pub async fn next_encrypted_receive(
        &self,
        server: &ServerId,
        user: &UserId,
        ws: &WorkspaceId,
    ) -> PortResult<&'static str> {
        if names_local_workspace(&ws.0) || self.runtime().read_only_offline() {
            return Err(denied());
        }
        self.next_cloud_identity(server, user).await?;
        let mode = self.next_cloud_mode(ws);
        if !matches!(mode, WorkspaceSecurityMode::Encrypted { .. }) {
            return Err(denied());
        }
        self.track_e2ee_workspace(ws);
        let mut authority = self.subscribe_access_changes();
        let closed = self.closed_token();
        let state = tokio::select! {
            biased;
            () = closed.cancelled() => return Err(stale()),
            _ = authority.changed() => return Err(stale()),
            result = self.runtime().e2ee_engine().desktop_personal_receive(ws, &user.0) => result?,
        };
        self.next_cloud_identity(server, user).await?;
        if authority.has_changed().unwrap_or(true)
            || self.next_cloud_mode(ws) != mode
            || self.runtime().read_only_offline()
        {
            return Err(stale());
        }
        match state {
            DesktopPersonalState::Ready => Ok("ready"),
            DesktopPersonalState::KeysPending => Ok("keysPending"),
            _ => Err(denied()),
        }
    }

    /// Status is a hint. Opening separately checks the current device, ledger
    /// and grants. Never unlock, attach a namespace or start pairing here.
    pub async fn next_encrypted_status(
        &self,
        server: &ServerId,
        user: &UserId,
        ws: &WorkspaceId,
    ) -> PortResult<&'static str> {
        if names_local_workspace(&ws.0) {
            return Err(denied());
        }
        self.next_cloud_identity(server, user).await?;
        let WorkspaceSecurityMode::Encrypted { genesis_hash } = self.next_cloud_mode(ws) else {
            return Ok("missingBinding");
        };
        let engine = self.runtime().e2ee_engine();
        let status = match engine.desktop_personal_state(ws, &user.0).await {
            Ok(DesktopPersonalState::MissingBinding) => "missingBinding",
            Ok(DesktopPersonalState::AccessLost) => "accessLost",
            Ok(DesktopPersonalState::UpgradeRequired) => "upgradeRequired",
            Ok(DesktopPersonalState::Locked) => "locked",
            Ok(DesktopPersonalState::KeysPending) => "keysPending",
            Ok(DesktopPersonalState::Ready) => "ready",
            Err(_) => "unavailable",
        };
        self.next_cloud_identity(server, user).await?;
        if !matches!(self.next_cloud_mode(ws), WorkspaceSecurityMode::Encrypted { genesis_hash: pin } if pin == genesis_hash)
        {
            return Err(stale());
        }
        Ok(status)
    }

    /// Own a single native reader. Install cleanup before invoking custody so
    /// a deadline, failed unlock, or closing window cannot strand a lease.
    pub async fn next_encrypted_open(
        self: &Arc<Self>,
        server: &ServerId,
        user: &UserId,
        ws: &WorkspaceId,
    ) -> PortResult<NextCloudReader> {
        if names_local_workspace(&ws.0)
            || self.runtime().read_only_offline()
            || !matches!(
                self.next_cloud_mode(ws),
                WorkspaceSecurityMode::Encrypted { .. }
            )
        {
            return Err(denied());
        }
        self.next_cloud_identity(server, user).await?;
        self.track_e2ee_workspace(ws);
        let authority = self.subscribe_access_changes();
        let engine = self.runtime().e2ee_engine().clone();
        let mut closed = engine
            .subscribe_desktop_readers_closed()
            .ok_or_else(denied)?;
        let lease = Lease {
            engine,
            window: Arc::downgrade(self),
            workspace: ws.clone(),
            account: user.clone(),
            owner: random_uuid_v4()?,
            stopped: self.closed_token().child_token(),
        };
        let permit = lease
            .engine
            .desktop_personal_read(ws, &user.0, &lease.owner, true)
            .await?;
        self.record_e2ee_reader(ws.clone(), lease.owner.clone());
        let authorization = Arc::new(Authorization {
            lease,
            permit,
            list: Mutex::default(),
        });
        authorization.check_workspace(self).await?;
        self.next_cloud_identity(server, user).await?;
        if authority.has_changed().unwrap_or(true)
            || !authorization.current(&self.next_cloud_mode(ws))
        {
            return Err(stale());
        }
        self.runtime().ensure_workspace_connected(ws, None).await?;
        authorization.check_workspace(self).await?;
        let meta = self.next_meta(ws).await?;
        let stopped = authorization.stopped();
        let watched = ws.clone();
        lody_task_scope::spawn_named(
            "desktop_workspace.cloud_encrypted_close_watch",
            async move {
                let _cancel = stopped.clone().drop_guard();
                loop {
                    tokio::select! {
                        () = stopped.cancelled() => return,
                        result = closed.recv() => match result {
                            Ok(other) if other != watched => {}
                            Ok(_) | Err(_) => return,
                        }
                    }
                }
            },
        );
        let reader = NextCloudReader {
            window: Arc::downgrade(self),
            meta,
            index: Arc::new(index::CloudIndex::new()),
            server: server.clone(),
            user: user.clone(),
            workspace: ws.clone(),
            authority,
            encrypted: Some(authorization),
        };
        reader.ready()?;
        Ok(reader)
    }
}

impl NextCloudReader {
    /// An approval must originate from the exact open personal reader, even
    /// if another window still has a reader for this account.
    pub async fn verify_personal_approver(
        &self,
        session: &crate::e2ee_runtime::NextPairing,
    ) -> PortResult<()> {
        let window = self.ready()?;
        let access = self.encrypted.as_ref().ok_or_else(denied)?;
        let lease = &access.lease;
        if session.workspace != lease.workspace || session.account != lease.account.0 {
            return Err(denied());
        }
        let renewed = lease
            .engine
            .desktop_personal_read(&lease.workspace, &lease.account.0, &lease.owner, false)
            .await?;
        if renewed != access.permit {
            return Err(stale());
        }
        access.check_workspace(&window).await?;
        self.ready()?;
        session.bind_approver(&lease.owner, &renewed)
    }

    /// The app server uses the signal for window-local cleanup. It cannot
    /// acquire or renew a reader through this signal.
    pub fn encrypted_stop(&self) -> Option<CancellationToken> {
        self.encrypted
            .as_ref()
            .map(|access| access.stopped().child_token())
    }

    /// Revalidate access on both a Meta wake and a quiet heartbeat. The
    /// renderer discards the entire encrypted scope on a change, so a new
    /// message must not look like loss of its session or machine.
    pub async fn encrypted_wait(&self) -> PortResult<bool> {
        let access = self.encrypted.as_ref().ok_or_else(denied)?;
        let last = access.list.lock().clone().ok_or_else(stale)?;
        let revision = last.revision.load(Ordering::Acquire);
        let stopped = access.stopped();
        tokio::select! {
            () = stopped.cancelled() => return Err(stale()),
            changed = self.meta.changed(revision) => changed?,
            () = tokio::time::sleep(std::time::Duration::from_secs(5)) => {}
        }
        let window = self.ready()?;
        window.next_cloud_identity(&self.server, &self.user).await?;
        let wanted = last.wanted.iter().map(String::as_str).collect();
        let latest = access.visibility(&window, &wanted).await?;
        window.next_cloud_identity(&self.server, &self.user).await?;
        self.ready()?;
        if latest.owned_machine_ids != last.visible {
            return Ok(true);
        }
        let (mut checked, changed) = self.meta.session_changed_since(revision, None)?;
        if changed {
            let (synced, hash) =
                self.index
                    .sync_and_hash(&self.meta, &self.workspace, &self.user, &latest)?;
            checked = synced;
            if hash != last.bindings {
                return Ok(true);
            }
        }
        self.ready()?;
        // The heartbeat may advance without moving old pagination cursors.
        last.revision.fetch_max(checked, Ordering::Release);
        Ok(false)
    }
}
