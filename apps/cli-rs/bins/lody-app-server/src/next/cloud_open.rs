//! Per-window, read-only workspace access. A scope only locates a
//! projection. Every page independently verifies its owner and visibility.
#[path = "cloud_create.rs"]
pub(super) mod create;
#[path = "cloud_history.rs"]
pub(super) mod history;
#[path = "cloud_pairing.rs"]
pub(super) mod pairing;
use super::{
    Admission, Check, Directory, Error, Flight, IdSeq, Login, OffsetEdges, Session, Window, fresh,
    wire,
};
use crate::next::port;
use async_trait::async_trait;
use lody_app_protocol::next::{
    Query, ScopeId, SessionFilter, SessionGroup, SessionSort, WatchId,
    WorkspaceId as NextWorkspaceId,
};
use lody_client::desktop_workspace::{DesktopWindow, NextCloudPage, NextCloudReader};
use lody_core::ServerId;
use lody_ports::{UserId, WorkspaceId, WorkspaceSecurityMode};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::{Arc, Weak};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum Request {
    Open {
        workspace_id: String,
        limit: Option<u8>,
    },
    EncryptedStatus {
        workspace_id: String,
    },
    EncryptedReceive {
        workspace_id: String,
    },
    EncryptedOpen {
        workspace_id: String,
        limit: Option<u8>,
    },
    EncryptedWait {
        workspace_id: String,
        scope_id: String,
    },
    SessionsWait {
        workspace_id: String,
        scope_id: String,
    },
    Sessions {
        workspace_id: String,
        scope_id: String,
        after: Option<String>,
        #[serde(default)]
        before: Option<String>,
        limit: Option<u8>,
    },
    Close {
        scope_id: String,
    },
}

#[async_trait]
pub(super) trait Desktop: Send + Sync {
    fn encrypted(&self, ws: &WorkspaceId) -> bool;
    async fn open(
        &self,
        server: &ServerId,
        user: &UserId,
        ws: &WorkspaceId,
    ) -> Result<Arc<dyn Reader>, Error>;
    async fn encrypted_status(
        &self,
        server: &ServerId,
        user: &UserId,
        ws: &WorkspaceId,
    ) -> Result<&'static str, Error>;
    async fn receive(
        &self,
        _server: &ServerId,
        _user: &UserId,
        _ws: &WorkspaceId,
    ) -> Result<&'static str, Error> {
        Err(Error::Unsupported)
    }
    async fn open_encrypted(
        &self,
        server: &ServerId,
        user: &UserId,
        ws: &WorkspaceId,
    ) -> Result<Arc<dyn Reader>, Error>;
}

#[async_trait]
pub(super) trait Reader: Send + Sync {
    async fn verify_approver(
        &self,
        _session: &lody_client::e2ee_runtime::NextPairing,
    ) -> Result<(), Error> {
        Err(Error::Unauthorized)
    }
    fn creator(&self) -> Option<&dyn create::Creator> {
        None
    }
    fn encrypted_stop(&self) -> Option<CancellationToken>;
    async fn encrypted_wait(&self) -> Result<bool, Error>;
    async fn sessions_wait(
        &self,
        revision: u64,
        visibility: [u8; 32],
    ) -> Result<(u64, bool), Error>;
    async fn page(&self, offset: usize, limit: usize) -> Result<NextCloudPage, Error>;
    async fn history(
        &self,
        id: &str,
        machine: &str,
        stop: CancellationToken,
    ) -> Result<Arc<dyn history::Stream>, Error>;
}

#[async_trait]
impl Desktop for Arc<DesktopWindow> {
    fn encrypted(&self, ws: &WorkspaceId) -> bool {
        matches!(
            self.next_cloud_mode(ws),
            WorkspaceSecurityMode::Encrypted { .. }
        )
    }
    async fn open(
        &self,
        server: &ServerId,
        user: &UserId,
        ws: &WorkspaceId,
    ) -> Result<Arc<dyn Reader>, Error> {
        Ok(Arc::new(
            self.next_cloud_open(server, user, ws).await.map_err(port)?,
        ))
    }
    async fn encrypted_status(
        &self,
        server: &ServerId,
        user: &UserId,
        ws: &WorkspaceId,
    ) -> Result<&'static str, Error> {
        self.next_encrypted_status(server, user, ws)
            .await
            .map_err(reader_error)
    }
    async fn receive(
        &self,
        server: &ServerId,
        user: &UserId,
        ws: &WorkspaceId,
    ) -> Result<&'static str, Error> {
        self.next_encrypted_receive(server, user, ws)
            .await
            .map_err(reader_error)
    }
    async fn open_encrypted(
        &self,
        server: &ServerId,
        user: &UserId,
        ws: &WorkspaceId,
    ) -> Result<Arc<dyn Reader>, Error> {
        Ok(Arc::new(
            self.next_encrypted_open(server, user, ws)
                .await
                .map_err(reader_error)?,
        ))
    }
}

#[async_trait]
impl Reader for NextCloudReader {
    async fn verify_approver(
        &self,
        session: &lody_client::e2ee_runtime::NextPairing,
    ) -> Result<(), Error> {
        self.verify_personal_approver(session)
            .await
            .map_err(reader_error)
    }
    fn creator(&self) -> Option<&dyn create::Creator> {
        Some(self)
    }
    fn encrypted_stop(&self) -> Option<CancellationToken> {
        NextCloudReader::encrypted_stop(self)
    }
    async fn encrypted_wait(&self) -> Result<bool, Error> {
        NextCloudReader::encrypted_wait(self)
            .await
            .map_err(reader_error)
    }

    async fn sessions_wait(
        &self,
        revision: u64,
        visibility: [u8; 32],
    ) -> Result<(u64, bool), Error> {
        NextCloudReader::sessions_wait(self, revision, visibility)
            .await
            .map_err(reader_error)
    }

    async fn page(&self, offset: usize, limit: usize) -> Result<NextCloudPage, Error> {
        NextCloudReader::page(self, offset, limit)
            .await
            .map_err(reader_error)
    }

    async fn history(
        &self,
        id: &str,
        machine: &str,
        stop: CancellationToken,
    ) -> Result<Arc<dyn history::Stream>, Error> {
        let session = lody_ports::SessionId(id.to_owned());
        Ok(Arc::new(
            NextCloudReader::history(self, session, machine, stop)
                .await
                .map_err(reader_error)?,
        ))
    }
}

fn reader_error(error: lody_ports::PortError) -> Error {
    if error.kind == lody_ports::PortErrorKind::Conflict {
        Error::Stale
    } else {
        port(error)
    }
}

#[derive(Default)]
struct SessionEdges {
    edges: OffsetEdges,
    observed: Option<(u64, [u8; 32])>,
}

fn sessions_query(workspace_id: &WorkspaceId) -> Arc<Query> {
    Arc::new(Query::Sessions {
        workspace_id: NextWorkspaceId(workspace_id.0.clone()),
        filter: SessionFilter::default(),
        sort: SessionSort::Updated,
        group: SessionGroup::None,
    })
}

pub(super) struct Scope {
    pub(super) scope_id: ScopeId,
    id: String,
    workspace: WorkspaceId,
    flight: Weak<Flight>,
    reader: Arc<dyn Reader>,
    encrypted: bool,
    waiting: tokio::sync::Mutex<()>,
    cursor: Mutex<SessionEdges>,
    pub(super) history: history::Slot,
    creation: create::Draft,
    cancel: CancellationToken,
}

impl Scope {
    pub(super) fn resolve_scope(&self, raw_scope_id: &str) -> Result<ScopeId, Error> {
        (self.id == raw_scope_id)
            .then_some(self.scope_id)
            .ok_or(Error::Stale)
    }

    pub(super) fn matches(&self, workspace_id: &str, raw_scope_id: &str) -> Result<ScopeId, Error> {
        if self.workspace.0 != workspace_id {
            return Err(Error::Stale);
        }
        self.resolve_scope(raw_scope_id)
    }
}

impl Drop for Scope {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

#[derive(Default)]
pub(super) struct Selection {
    active: Arc<Mutex<Option<Arc<Scope>>>>,
    reading: tokio::sync::Mutex<()>,
    // Monotonic connection-local IDs; never reset by `clear()` so retired
    // scopes and observations cannot alias freshly opened ones.
    next_scope: IdSeq,
    next_watch: IdSeq,
}

impl Selection {
    #[cfg(test)]
    pub(super) fn active_scope(&self) -> Option<Arc<Scope>> {
        self.active.lock().clone()
    }

    pub(super) fn next_watch_id(&self) -> Result<WatchId, Error> {
        self.next_watch.next().map(WatchId)
    }

    pub(super) fn clear(&self) {
        if let Some(old) = self.active.lock().take() {
            old.cancel.cancel();
        }
    }

    pub(super) fn is_open(&self, workspace: &str) -> bool {
        self.active.lock().as_ref().is_some_and(|active| {
            active.workspace.0 == workspace
                && !active.cancel.is_cancelled()
                && active.flight.upgrade().is_some_and(|f| !f.stale())
        })
    }

    fn close(&self, raw_id: &str) -> Result<Value, Error> {
        let mut active = self.active.lock();
        if active
            .as_ref()
            .is_some_and(|s| s.resolve_scope(raw_id).is_err())
        {
            return Err(Error::Stale);
        }
        if let Some(scope) = active.take() {
            scope.cancel.cancel();
        }
        wire(json!({"closed":true}))
    }

    fn install(&self, scope: &Arc<Scope>, flight: &Arc<Flight>) {
        *self.active.lock() = Some(scope.clone());
        let active = Arc::downgrade(&self.active);
        let expected = Arc::downgrade(scope);
        let cancel = scope.cancel.clone();
        let encrypted = scope.encrypted;
        let workspace = scope.workspace.0.clone();
        let flight = flight.clone();
        // Keep no window or reader alive here. Another window may discover
        // a lost role even while this one is idle.
        lody_task_scope::spawn_named("app_server.next_cloud_open_watch", async move {
            loop {
                if encrypted {
                    tokio::select! {
                        () = cancel.cancelled() => break,
                        () = flight.invalidated() => break,
                    }
                }
                let mut changed = flight.changed.subscribe();
                let Some(check) = flight
                    .catalog()
                    .ok()
                    .and_then(|c| c.checks.lock().get(&workspace).copied())
                else {
                    break;
                };
                if !matches!(
                    check,
                    Check::Running | Check::Finished(_, Ok(Admission::Owner))
                ) {
                    break;
                }
                tokio::select! {
                    () = cancel.cancelled() => return,
                    () = flight.invalidated() => break,
                    _ = changed.changed() => {}
                }
            }
            if let Some(active) = active.upgrade() {
                let mut entry = active.lock();
                if entry
                    .as_ref()
                    .is_some_and(|s| expected.ptr_eq(&Arc::downgrade(s)))
                {
                    cancel.cancel();
                    *entry = None;
                }
            }
        });
    }
}

impl Directory {
    async fn list_wait(
        self: &Arc<Self>,
        window: &Window,
        workspace: &str,
        scope_id: &str,
        encrypted: bool,
    ) -> Result<Value, Error> {
        let scope = window
            .selection
            .active
            .lock()
            .clone()
            .ok_or(Error::Closed)?;
        if scope.encrypted != encrypted {
            return Err(Error::Stale);
        }
        scope.matches(workspace, scope_id)?;
        let _wait = scope.waiting.try_lock().map_err(|_| Error::Busy)?;
        let cancel_on_loss = encrypted.then(|| scope.cancel.clone().drop_guard());
        let flight = scope.flight.upgrade().ok_or(Error::Stale)?;
        let (login, _) = self.authenticate().await?;
        window.ensure_flight(&login, &flight)?;
        let Some(cancel_on_loss) = cancel_on_loss else {
            // A page can replace this proof while the wait drains. Never
            // advance its pagination cursors or invalidate the newer page.
            let observed = scope.cursor.lock().observed.ok_or(Error::Stale)?;
            let (revision, changed) = tokio::select! {
                biased;
                () = scope.cancel.cancelled() => return Err(Error::Closed),
                () = flight.invalidated() => return Err(Error::Stale),
                result = scope.reader.sessions_wait(observed.0, observed.1) => result?,
            };
            self.history_owner(window, &scope, &flight).await?;
            let mut edges = scope.cursor.lock();
            if edges.observed != Some(observed) {
                return wire(json!({"changed":false}));
            }
            if changed {
                // This wait may finish after a history took over, with its
                // result intentionally ignored. Keep the last displayed
                // binding for the next wait until a fresh page replaces it.
                edges.edges.clear();
            } else {
                edges.observed = Some((revision, observed.1));
            }
            return wire(json!({"changed":changed}));
        };
        let changed = tokio::select! {
            biased;
            () = scope.cancel.cancelled() => return Err(Error::Closed),
            () = flight.invalidated() => return Err(Error::Stale),
            result = scope.reader.encrypted_wait() => result?,
        };
        self.confirm(&login).await?;
        if scope.cancel.is_cancelled() || flight.stale() {
            return Err(Error::Stale);
        }
        if changed {
            // A reconnect dispatched in the same turn must never reuse this
            // revoked lease, even before the cancellation watcher runs.
            window.selection.close(scope_id)?;
        } else {
            drop(cancel_on_loss.disarm());
        }
        wire(json!({"changed":changed}))
    }

    async fn check_owner(
        self: &Arc<Self>,
        login: &Arc<Login>,
        flight: &Arc<Flight>,
        session: Session,
        workspace: &WorkspaceId,
    ) -> Result<(), Error> {
        self.start_verification(flight, login.clone(), session, workspace.clone(), None)?;
        match flight.check(&workspace.0, true).await? {
            Some(Check::Finished(_, Ok(Admission::Owner))) => self.confirm(login).await,
            Some(Check::Finished(_, Err(err))) => Err(err),
            _ => Err(Error::Unauthorized),
        }
    }

    pub(super) async fn workspace(
        self: &Arc<Self>,
        window: &Window,
        desktop: &dyn Desktop,
        request: Request,
    ) -> Result<Value, Error> {
        let selected = &window.selection;
        let status = matches!(request, Request::EncryptedStatus { .. });
        let receive = matches!(request, Request::EncryptedReceive { .. });
        let protected_open = matches!(request, Request::EncryptedOpen { .. });
        let (workspace, requested, after, before, limit) = match request {
            // Even a signed-out or disconnected owner can release this window.
            Request::Close { scope_id } => return selected.close(&scope_id),
            Request::Open {
                workspace_id,
                limit,
            }
            | Request::EncryptedOpen {
                workspace_id,
                limit,
            } => (workspace_id, None, None, None, limit),
            Request::EncryptedStatus { workspace_id }
            | Request::EncryptedReceive { workspace_id } => (workspace_id, None, None, None, None),
            Request::EncryptedWait {
                workspace_id,
                scope_id,
            } => {
                return self.list_wait(window, &workspace_id, &scope_id, true).await;
            }
            Request::SessionsWait {
                workspace_id,
                scope_id,
            } => {
                return self
                    .list_wait(window, &workspace_id, &scope_id, false)
                    .await;
            }
            Request::Sessions {
                workspace_id,
                scope_id,
                after,
                before,
                limit,
            } => (workspace_id, Some(scope_id), after, before, limit),
        };
        if after.is_some() && before.is_some() {
            return Err(Error::InvalidRequest);
        }
        let limit = usize::from(limit.unwrap_or(25));
        if !(1..=40).contains(&limit) {
            return Err(Error::InvalidRequest);
        }
        let _reading = selected.reading.try_lock().map_err(|_| Error::Busy)?;
        let previous = {
            let mut active = selected.active.lock();
            if active.as_ref().is_some_and(|s| s.cancel.is_cancelled()) {
                *active = None;
            }
            active.clone()
        };
        if let Some(id) = requested.as_deref() {
            if !previous
                .as_ref()
                .is_some_and(|s| s.matches(&workspace, id).is_ok())
            {
                return Err(Error::Stale);
            }
        } else if !status
            && previous
                .as_ref()
                .is_some_and(|s| s.workspace.0 != workspace)
        {
            return Err(Error::Busy);
        }
        let (login, session) = self.authenticate().await?;
        if !window
            .login
            .get()
            .is_some_and(|bound| bound.ptr_eq(&Arc::downgrade(&login)))
        {
            return Err(Error::Stale);
        }
        let flight = login.current.lock().clone().ok_or(Error::Stale)?;
        // A successful join and a revocation both invalidate the directory.
        // Only an explicit status probe may refresh that snapshot. Never
        // promote an old scope, cursor or write into the new generation.
        let flight = if status && flight.stale() {
            let mut authority = window.authority.get().cloned();
            if let Some(rx) = authority.as_mut() {
                rx.borrow_and_update();
            }
            self.list(&login, &session, authority, false).await?
        } else {
            flight
        };
        let catalog = flight.catalog()?;
        let row = catalog
            .rows
            .iter()
            .find(|r| r.id.0 == workspace)
            .ok_or(Error::Unauthorized)?;
        let pinned = desktop.encrypted(&row.id);
        if receive {
            // Require a fresh authenticated listing and a retained native
            // binding. Never switch the window or replace a live projection.
            if !row.encrypted || !pinned {
                return Err(Error::Unauthorized);
            }
            if previous.is_some() {
                return Err(Error::Busy);
            }
            if !fresh(self.now(), catalog.verified_at) {
                return Err(Error::Stale);
            }
            let state = tokio::select! {
                biased;
                () = flight.invalidated() => return Err(Error::Stale),
                result = desktop.receive(&self.server, &login.owner.user, &row.id) => result?,
            };
            self.confirm(&login).await?;
            flight.catalog()?;
            if !desktop.encrypted(&row.id) {
                return Err(Error::Stale);
            }
            return wire(json!({"workspaceId":workspace,"readOnly":true,"state":state}));
        }
        if status {
            if !row.encrypted && !pinned {
                return Err(Error::Unauthorized);
            }
            let state = desktop
                .encrypted_status(&self.server, &login.owner.user, &row.id)
                .await?;
            self.confirm(&login).await?;
            flight.catalog()?;
            return wire(json!({"workspaceId":workspace,"readOnly":true,"state":state}));
        }
        let encrypted = protected_open
            || (requested.is_some() && previous.as_ref().is_some_and(|s| s.encrypted));
        if previous.as_ref().is_some_and(|s| s.encrypted != encrypted) {
            return Err(Error::Stale);
        }
        // A protected catalog hint can prevent a plaintext open but never
        // creates a native binding or grants device access.
        if encrypted != pinned || (!encrypted && row.encrypted) {
            selected.clear();
            return Err(Error::Unauthorized);
        }
        if previous.is_none() && !fresh(self.now(), catalog.verified_at) {
            return Err(Error::Stale);
        }
        if previous
            .as_ref()
            .is_some_and(|s| !s.flight.ptr_eq(&Arc::downgrade(&flight)))
        {
            selected.clear();
            return Err(Error::Stale);
        }
        // No row or cached role confers access. Coalesce a live role and
        // security-mode check with concurrent readers of the same workspace.
        if !encrypted && let Err(error) = self.check_owner(&login, &flight, session, &row.id).await
        {
            selected.clear();
            return Err(error);
        }
        let opening = previous.is_none();
        let scope = match previous {
            Some(scope) => scope,
            None => {
                let acquire = async {
                    if encrypted {
                        desktop
                            .open_encrypted(&self.server, &login.owner.user, &row.id)
                            .await
                    } else {
                        desktop.open(&self.server, &login.owner.user, &row.id).await
                    }
                };
                let reader = tokio::select! {
                    biased;
                    () = flight.invalidated() => return Err(Error::Stale),
                    reader = acquire => reader?,
                };
                let cancel = match (encrypted, reader.encrypted_stop()) {
                    (true, Some(stop)) => stop,
                    (false, None) => CancellationToken::new(),
                    _ => return Err(Error::Unauthorized),
                };
                let scope_id = ScopeId(selected.next_scope.next()?);
                Arc::new(Scope {
                    id: Uuid::new_v4().to_string(),
                    scope_id,
                    workspace: row.id.clone(),
                    flight: Arc::downgrade(&flight),
                    reader,
                    encrypted,
                    waiting: Default::default(),
                    cursor: Mutex::default(),
                    history: history::Slot::default(),
                    creation: create::Draft::default(),
                    cancel,
                })
            }
        };
        let query = sessions_query(&scope.workspace);
        let (expected, offset, fetch_limit) = {
            let edges = scope.cursor.lock();
            let (rev, offset, fetch_limit, _) =
                edges.edges.resolve(&query, None, after, before, limit)?;
            let expected = match rev {
                Some(rev) => Some((rev, edges.observed.ok_or(Error::Stale)?.1)),
                None => None,
            };
            (expected, offset, fetch_limit)
        };
        let result = tokio::select! {
            biased;
            () = scope.cancel.cancelled() => return Err(Error::Closed),
            () = flight.invalidated() => return Err(Error::Stale),
            result = scope.reader.page(offset, fetch_limit) => result,
        };
        let page = match result {
            Ok(page) => page,
            Err(error) => {
                *scope.cursor.lock() = SessionEdges::default();
                if encrypted || error != Error::Stale {
                    selected.clear();
                }
                return Err(error);
            }
        };
        self.confirm(&login).await?;
        // An input or history heartbeat can start a fresh owner check while
        // the list is being read. Never publish or revoke on Running.
        if scope.authorized(&flight).await.is_err() || desktop.encrypted(&row.id) != encrypted {
            selected.clear();
            return Err(Error::Stale);
        }
        if expected.is_some_and(|(revision, visible)| {
            page.revision != revision || page.visibility != visible
        }) {
            *scope.cursor.lock() = SessionEdges::default();
            return Err(Error::Stale);
        }
        let mut next_edges = OffsetEdges::default();
        let (previous, next) = next_edges.issue(
            query,
            page.revision,
            (offset > 0).then_some(offset),
            page.next,
        );
        let items: Vec<_> = page
            .titles
            .iter()
            .map(|(id, title, _)| json!({"sessionId":id,"title":title}))
            .collect();
        let mut reply = json!({
            "workspaceId": workspace,
            "scopeId": scope.id,
            "userId": login.owner.user.0,
            "readOnly": true,
            "items": items,
            "previousCursor": previous,
            "nextCursor": next
        });
        if encrypted {
            let fields = reply.as_object_mut().ok_or(Error::InvalidRequest)?;
            fields.insert("encrypted".to_owned(), json!(true));
            fields.insert("historyAvailable".to_owned(), json!(true));
        }
        let reply = wire(reply)?;
        *scope.cursor.lock() = SessionEdges {
            edges: next_edges,
            observed: Some((page.revision, page.visibility)),
        };
        scope.history.remember(page.visibility, page.titles);
        if opening {
            selected.install(&scope, &flight);
        }
        Ok(reply)
    }
}
