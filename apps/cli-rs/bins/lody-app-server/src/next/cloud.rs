//! Discovery and separately authorized, read-only scopes for connected DesktopHost
//! installations only. The local Next owner gate stays separate.
#[path = "cloud_account.rs"]
mod account;
#[path = "cloud_open.rs"]
mod open;
#[path = "cloud_port.rs"]
mod service;
#[cfg(test)]
#[path = "cloud_tests.rs"]
mod tests;

use super::{Connection, DEADLINE, parse, wire};
use async_trait::async_trait;
use lody_app_protocol::next::{Error, Position, Query, WorkspaceId as NextWorkspaceId};
use lody_client::desktop_workspace::DesktopWindow;
use lody_mobile_projection::next_cursors::{Anchor, Cursors, PageCursor};
use lody_ports::{ClockPort, PortResult, UserId, WorkspaceId, WorkspaceSecurityMode};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    pin::Pin,
    sync::{Arc, OnceLock, Weak},
};
use tokio::sync::{OnceCell, watch};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use zeroize::Zeroizing;

const FRESH_MS: u64 = 30_000;
const MAX_CHECKS: usize = 4;

type ResolveMode = Pin<Box<dyn Future<Output = PortResult<()>> + Send>>;

#[derive(Deserialize)]
#[serde(untagged)]
enum Input {
    Directory(Request),
    Account(account::Request),
    Workspace(open::Request),
    History(open::history::Request),
    Create(open::create::Request),
    Pairing(open::pairing::Request),
}

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Request {
    List {
        after: Option<String>,
        #[serde(default)]
        before: Option<String>,
        limit: Option<u8>,
        refresh: Option<bool>,
    },
    Status {
        workspace_id: Option<String>,
        #[serde(default)]
        wait: bool,
    },
    Reconnect {
        workspace_id: String,
    },
}

// Neither a renderer-supplied account ID nor the presence of a token is proof
// of identity. Capture the verified user and the exact session in one host RPC.
#[derive(Clone, PartialEq, Eq)]
struct Owner {
    epoch: u64,
    user: UserId,
    session_hash: [u8; 32],
}

struct Session {
    owner: Owner,
    token: Zeroizing<String>,
}

impl Session {
    fn verified(epoch: u64, user: String, token: String) -> Result<Self, Error> {
        let token = Zeroizing::new(token);
        if user.is_empty() {
            return Err(Error::Unconfirmed);
        }
        if user.trim() != user
            || user.starts_with("local:")
            || token.is_empty()
            || token.trim() != token.as_str()
            || lody_backend::convex_auth::is_three_segment_jwt(&token)
        {
            return Err(Error::Unauthorized);
        }
        Ok(Self {
            owner: Owner {
                epoch,
                user: UserId(user),
                session_hash: Sha256::digest(token.as_bytes()).into(),
            },
            token,
        })
    }
}

struct Row {
    id: WorkspaceId,
    name: String,
    encrypted: bool,
}

#[derive(Clone, Copy)]
enum Admission {
    Owner,
    Member,
    NoRole,
    Encrypted,
}

#[async_trait]
trait Source: Send + Sync {
    fn epoch(&self) -> Option<u64>;
    async fn session(&self) -> Result<Session, Error>;
    async fn catalog(&self, session: &Session) -> Result<Vec<Row>, Error>;
    async fn check(&self, session: &Session, ws: &WorkspaceId) -> Result<Admission, Error>;
    async fn pairing_genesis(&self, _session: &Session, _row: &Row) -> Result<String, Error> {
        Err(Error::Unsupported)
    }
    async fn pairing_prompt(
        &self,
        _owner: &Owner,
        _params: lody_app_protocol::HostPersonalPairingParams<'_>,
    ) -> Result<lody_app_protocol::HostPersonalPairingResult, Error> {
        Err(Error::Unsupported)
    }
    fn account_supports(&self, _capability: lody_ports::PlatformCapability) -> bool {
        false
    }
    async fn account_member(&self, _session: &Session, _ws: &WorkspaceId) -> Result<(), Error> {
        Err(Error::Unsupported)
    }
    async fn account_profile(&self, _session: &Session) -> Result<Value, Error> {
        Err(Error::Unsupported)
    }
    async fn account_entitlement(
        &self,
        _session: &Session,
        _ws: &WorkspaceId,
    ) -> Result<Value, Error> {
        Err(Error::Unsupported)
    }
    async fn account_usage(
        &self,
        _session: &Session,
        _ws: &WorkspaceId,
        _range: account::UsageRange,
    ) -> Result<Value, Error> {
        Err(Error::Unsupported)
    }
}

pub(crate) struct Directory {
    source: Arc<dyn Source>,
    server: lody_core::ServerId,
    clock: Arc<dyn ClockPort>,
    host: Mutex<Option<(u64, CancellationToken)>>,
    // Serialize only the identity handshake. An older reverse reply cannot
    // restore a superseded account while a directory request is in flight.
    login: tokio::sync::Mutex<Option<Arc<Login>>>,
}

struct Login {
    owner: Owner,
    current: Mutex<Option<Arc<Flight>>>,
    pairing: open::pairing::Slot,
}

#[derive(Default)]
struct Flight {
    result: OnceCell<Result<Catalog, Error>>,
    retired: CancellationToken,
    changed: tokio::sync::watch::Sender<()>,
    authority: Option<watch::Receiver<u64>>,
}

struct Catalog {
    verified_at: u64,
    rows: Vec<Row>,
    checks: Mutex<BTreeMap<String, Check>>,
}

#[derive(Clone, Copy)]
enum Check {
    Running,
    Finished(u64, Result<Admission, Error>),
}

#[derive(Default)]
pub(super) struct IdSeq(Mutex<u32>);

impl IdSeq {
    pub(super) fn next(&self) -> Result<u32, Error> {
        let mut cur = self.0.lock();
        let next = cur.checked_add(1).ok_or(Error::Busy)?;
        *cur = next;
        Ok(next)
    }
}

#[derive(Default)]
pub(super) struct OffsetEdges {
    cursors: Cursors,
}

impl OffsetEdges {
    pub(super) fn clear(&mut self) {
        self.cursors.clear();
    }

    pub(super) fn resolve(
        &self,
        query: &Query,
        expected_revision: Option<u64>,
        after: Option<String>,
        before: Option<String>,
        limit: usize,
    ) -> Result<(Option<u64>, usize, usize, bool), Error> {
        let (at, older) = match (after, before) {
            (Some(_), Some(_)) => return Err(Error::InvalidRequest),
            (Some(token), None) => (Position::After(token), false),
            (None, Some(token)) => (Position::Before(token), true),
            (None, None) => return Ok((None, 0, limit, false)),
        };
        let Some((rev, Anchor::List(raw))) = self.cursors.seek(query, &at)? else {
            return Err(Error::Stale);
        };
        if expected_revision.is_some_and(|e| e != rev) {
            return Err(Error::Stale);
        }
        let offset = raw.parse::<usize>().map_err(|_| Error::Stale)?;
        if !older {
            return Ok((Some(rev), offset, limit, false));
        }
        let start = offset.saturating_sub(limit);
        let count = offset.saturating_sub(start);
        if count == 0 {
            return Err(Error::Stale);
        }
        Ok((Some(rev), start, count, true))
    }

    pub(super) fn issue(
        &mut self,
        query: Arc<Query>,
        revision: u64,
        prev_offset: Option<usize>,
        next_offset: Option<usize>,
    ) -> (Option<String>, Option<String>) {
        self.cursors.clear();
        let mut push = |older, offset: Option<usize>| {
            offset.map(|n| {
                let token = Uuid::new_v4().to_string();
                self.cursors.remember(PageCursor {
                    token: token.clone(),
                    query: Arc::clone(&query),
                    revision,
                    older,
                    anchor: Anchor::List(n.to_string()),
                });
                token
            })
        };
        (push(true, prev_offset), push(false, next_offset))
    }
}

#[derive(Default)]
struct DirectoryEdges {
    flight: Weak<Flight>,
    edges: OffsetEdges,
}

/// One connection cannot follow an old cursor into another account or another
/// window. A changed account must reconnect and negotiate a new connection.
#[derive(Default)]
pub(crate) struct Window {
    login: OnceLock<Weak<Login>>,
    origin: Arc<()>,
    page: Mutex<DirectoryEdges>,
    authority: OnceLock<watch::Receiver<u64>>,
    desktop: OnceLock<Weak<DesktopWindow>>,
    selection: open::Selection,
}

impl Window {
    fn ensure_flight(&self, login: &Arc<Login>, flight: &Arc<Flight>) -> Result<(), Error> {
        let bound = self
            .login
            .get()
            .is_some_and(|w| w.ptr_eq(&Arc::downgrade(login)));
        let active = login
            .current
            .lock()
            .as_ref()
            .is_some_and(|f| Arc::ptr_eq(f, flight));
        (bound && active).then_some(()).ok_or(Error::Stale)
    }

    pub(super) fn clear(&self) {
        if let Some(login) = self.login.get().and_then(Weak::upgrade) {
            login.pairing.clear(Some(&self.origin));
        }
        self.selection.clear();
        *self.page.lock() = DirectoryEdges::default();
    }
}

impl Login {
    fn retire(&self) {
        self.pairing.clear(None);
        if let Some(flight) = self.current.lock().take() {
            flight.retired.cancel();
        }
    }
}

impl Drop for Login {
    fn drop(&mut self) {
        self.retire();
    }
}

impl Flight {
    fn stale(&self) -> bool {
        self.retired.is_cancelled()
            || self
                .authority
                .as_ref()
                .is_some_and(|rx| rx.has_changed().unwrap_or(true))
    }

    async fn invalidated(&self) {
        if let Some(mut authority) = self.authority.clone() {
            tokio::select! {
                () = self.retired.cancelled() => {}
                _ = authority.changed() => {}
            }
        } else {
            self.retired.cancelled().await;
        }
    }

    fn catalog(&self) -> Result<&Catalog, Error> {
        if self.stale() {
            return Err(Error::Stale);
        }
        self.result
            .get()
            .ok_or(Error::Busy)?
            .as_ref()
            .map_err(|e| *e)
    }

    async fn check(&self, id: &str, wait: bool) -> Result<Option<Check>, Error> {
        loop {
            let mut changed = self.changed.subscribe();
            let check = self.catalog()?.checks.lock().get(id).copied();
            if !wait || !matches!(check, Some(Check::Running)) {
                return Ok(check);
            }
            tokio::select! {
                () = self.invalidated() => return Err(Error::Stale),
                _ = changed.changed() => {}
            }
        }
    }
}

fn fresh(now: u64, then: u64) -> bool {
    now.checked_sub(then).is_some_and(|age| age < FRESH_MS)
}

impl Directory {
    /// A host replacement must also release idle projections. Take a child
    /// token so no directory operation can cancel the host itself.
    pub(crate) fn bind_host(&self, epoch: u64, preempted: &CancellationToken) {
        let mut active = self.host.lock();
        if !preempted.is_cancelled() && self.source.epoch() == Some(epoch) {
            *active = Some((epoch, preempted.child_token()));
        }
    }

    fn host_lease(&self, epoch: u64) -> Result<CancellationToken, Error> {
        self.host
            .lock()
            .as_ref()
            .filter(|(current, guard)| *current == epoch && !guard.is_cancelled())
            .map(|(_, guard)| guard.clone())
            .ok_or(Error::Stale)
    }

    fn now(&self) -> u64 {
        self.clock.now_epoch_ms().as_u64()
    }

    async fn authenticate(&self) -> Result<(Arc<Login>, Session), Error> {
        let mut current = self.login.lock().await;
        let session = self.source.session().await.and_then(|session| {
            self.host_lease(session.owner.epoch)?;
            if self.source.epoch() == Some(session.owner.epoch) {
                Ok(session)
            } else {
                Err(Error::Stale)
            }
        });
        if !matches!((&*current, &session), (Some(login), Ok(session)) if login.owner == session.owner)
            && let Some(old) = current.take()
        {
            old.retire();
        }
        let session = session?;
        let login = current.get_or_insert_with(|| {
            Arc::new(Login {
                owner: session.owner.clone(),
                current: Mutex::default(),
                pairing: open::pairing::Slot::default(),
            })
        });
        Ok((Arc::clone(login), session))
    }

    async fn confirm(&self, login: &Arc<Login>) -> Result<(), Error> {
        let (current, _) = self.authenticate().await?;
        if Arc::ptr_eq(&current, login) {
            Ok(())
        } else {
            Err(Error::Stale)
        }
    }

    async fn list(
        &self,
        login: &Arc<Login>,
        session: &Session,
        authority: Option<watch::Receiver<u64>>,
        refresh: bool,
    ) -> Result<Arc<Flight>, Error> {
        let host = self.host_lease(login.owner.epoch)?;
        let flight = {
            let mut current = login.current.lock();
            if let Some(old) = current.as_ref()
                && (old.stale()
                    || old.result.get().is_some_and(|result| {
                        refresh
                            || !result
                                .as_ref()
                                .is_ok_and(|c| fresh(self.now(), c.verified_at))
                    }))
            {
                old.retired.cancel();
                *current = None;
            }
            Arc::clone(current.get_or_insert_with(|| {
                Arc::new(Flight {
                    authority,
                    retired: host.child_token(),
                    ..Flight::default()
                })
            }))
        };
        // A cancelled reader drops its network futures. Another reader can
        // resume initialization without a detached directory task or polling.
        let load = flight.result.get_or_init(|| async {
            let rows = self.source.catalog(session).await?;
            self.confirm(login).await?;
            Ok(Catalog {
                verified_at: self.now(),
                rows,
                checks: Mutex::default(),
            })
        });
        tokio::select! {
            biased;
            () = flight.invalidated() => return Err(Error::Stale),
            result = load => { result.as_ref().map_err(|e| *e)?; }
        }
        Ok(flight)
    }

    fn start_verification(
        self: &Arc<Self>,
        flight: &Arc<Flight>,
        login: Arc<Login>,
        session: Session,
        ws: WorkspaceId,
        resolve: Option<ResolveMode>,
    ) -> Result<&'static str, Error> {
        {
            let catalog = flight.catalog()?;
            let mut checks = catalog.checks.lock();
            if matches!(checks.get(&ws.0), Some(Check::Running)) {
                return Ok("joined");
            }
            if checks
                .values()
                .filter(|c| matches!(c, Check::Running))
                .count()
                >= MAX_CHECKS
            {
                return Err(Error::Busy);
            }
            checks.insert(ws.0.clone(), Check::Running);
        }
        // Shared admission belongs to this login and directory generation, not
        // the first window. No window, transport or document is held open.
        let directory = Arc::clone(self);
        let flight = Arc::clone(flight);
        lody_task_scope::spawn_named("app_server.next_cloud_admission_check", async move {
            let check = async {
                let result = directory.source.check(&session, &ws).await;
                directory.confirm(&login).await?;
                // Only an explicit reconnect may initialize a cold owner. A
                // role, directory hint or passive status read cannot pin mode.
                if matches!(result, Ok(Admission::Owner))
                    && let Some(resolve) = resolve
                {
                    if !fresh(directory.now(), flight.catalog()?.verified_at) {
                        return Err(Error::Stale);
                    }
                    resolve.await.map_err(super::port)?;
                    directory.confirm(&login).await?;
                }
                result
            };
            let result = tokio::select! {
                biased;
                () = flight.invalidated() => return,
                checked = tokio::time::timeout(DEADLINE, check) => checked.unwrap_or(Err(Error::Unconfirmed)),
            };
            if let Ok(catalog) = flight.catalog() {
                catalog
                    .checks
                    .lock()
                    .insert(ws.0, Check::Finished(directory.now(), result));
                flight.changed.send_replace(());
            }
        });
        Ok("started")
    }

    async fn request(
        self: &Arc<Self>,
        window: &Window,
        mode: impl Fn(&WorkspaceId) -> WorkspaceSecurityMode,
        resolve: impl FnOnce(&lody_core::ServerId, &UserId, &WorkspaceId) -> ResolveMode,
        request: Request,
    ) -> Result<Value, Error> {
        if let Request::List {
            after,
            before,
            limit,
            refresh,
        } = &request
            && (after.is_some() && before.is_some()
                || (after.is_some() || before.is_some()) && refresh.is_some()
                || !matches!(limit, None | Some(1..=40)))
        {
            return Err(Error::InvalidRequest);
        }
        let (login, session) = match self.authenticate().await {
            Ok(valid) => valid,
            Err(error)
                if matches!(
                    request,
                    Request::Status {
                        workspace_id: None,
                        ..
                    }
                ) =>
            {
                let account = match error {
                    Error::Unauthorized => "signedOut",
                    _ => "unverified",
                };
                return wire(
                    json!({"account":account,"cloud":"unknown","directory":"unavailable"}),
                );
            }
            Err(error) => return Err(error),
        };
        if !window
            .login
            .get_or_init(|| Arc::downgrade(&login))
            .ptr_eq(&Arc::downgrade(&login))
        {
            return Err(Error::Stale);
        }
        if matches!(
            request,
            Request::List {
                after: None,
                before: None,
                ..
            }
        ) && let Some(desktop) = window.desktop.get().and_then(Weak::upgrade)
        {
            // Reconcile the runtime's principal before taking its initial
            // authority revision. A cached fallback is insufficient.
            desktop
                .next_cloud_identity(&self.server, &session.owner.user)
                .await
                .map_err(super::port)?;
        }
        let mut authority = window.authority.get().cloned();
        if let Some(rx) = authority.as_mut() {
            let _revision = *rx.borrow_and_update();
        }
        let mut generation = None;
        let result = match request {
            Request::List {
                after,
                before,
                limit,
                refresh,
            } => {
                let flight = if after.is_some() || before.is_some() {
                    login.current.lock().clone().ok_or(Error::Stale)?
                } else {
                    self.list(
                        &login,
                        &session,
                        authority.clone(),
                        refresh.unwrap_or_default(),
                    )
                    .await?
                };
                generation = Some(Arc::clone(&flight));
                window.read(
                    &self.server,
                    &flight,
                    self.now(),
                    after,
                    before,
                    limit.unwrap_or(25) as usize,
                    mode,
                )
            }
            Request::Status {
                workspace_id: None, ..
            } => {
                let current = login.current.lock();
                let (cloud, directory, at) = match current.as_ref().map(|f| f.catalog()) {
                    Some(Ok(c)) if fresh(self.now(), c.verified_at) => {
                        ("online", "ready", Some(c.verified_at))
                    }
                    Some(Ok(_)) => ("unknown", "expired", None),
                    Some(Err(Error::Busy)) => ("connecting", "checking", None),
                    Some(Err(_)) => ("unknown", "unavailable", None),
                    None => ("unknown", "idle", None),
                };
                wire(
                    json!({"account":"verified","cloud":cloud,"directory":directory,"verifiedAt":at}),
                )
            }
            Request::Status {
                workspace_id: Some(ref id),
                ..
            }
            | Request::Reconnect {
                workspace_id: ref id,
            } => {
                let flight = login.current.lock().clone().ok_or(Error::Stale)?;
                generation = Some(Arc::clone(&flight));
                let catalog = flight.catalog()?;
                let row = catalog
                    .rows
                    .iter()
                    .find(|r| r.id.0 == *id)
                    .ok_or(Error::Unauthorized)?;
                let wait = matches!(request, Request::Status { wait: true, .. });
                let check = flight.check(id, wait).await?;
                if wait {
                    self.confirm(&login).await?;
                }
                let local = mode(&row.id);
                let protected = row.encrypted
                    || matches!(local, WorkspaceSecurityMode::Encrypted { .. })
                    || matches!(check, Some(Check::Finished(_, Ok(Admission::Encrypted))));
                if matches!(request, Request::Reconnect { .. }) {
                    if !fresh(self.now(), catalog.verified_at) {
                        wire(json!({"result":"blocked","reason":"refreshRequired"}))
                    } else if protected {
                        wire(json!({"result":"blocked","reason":"encrypted"}))
                    } else {
                        let cold = (local == WorkspaceSecurityMode::Unknown)
                            .then(|| resolve(&self.server, &login.owner.user, &row.id));
                        match self.start_verification(
                            &flight,
                            Arc::clone(&login),
                            session,
                            row.id.clone(),
                            cold,
                        ) {
                            Ok(result) => wire(json!({"result":result})),
                            Err(Error::Busy) => wire(json!({"result":"blocked","reason":"busy"})),
                            Err(error) => Err(error),
                        }
                    }
                } else {
                    status(
                        self.now(),
                        catalog.verified_at,
                        check,
                        protected,
                        local,
                        window.selection.is_open(id),
                    )
                }
            }
        };
        if !self
            .login
            .lock()
            .await
            .as_ref()
            .is_some_and(|active| Arc::ptr_eq(active, &login))
            || self.source.epoch() != Some(login.owner.epoch)
            || generation.is_some_and(|f| f.stale())
            || authority.is_some_and(|rx| rx.has_changed().unwrap_or(true))
        {
            return Err(Error::Stale);
        }
        result
    }
}

impl Window {
    #[allow(clippy::too_many_arguments)]
    fn read(
        &self,
        server: &lody_core::ServerId,
        flight: &Arc<Flight>,
        now: u64,
        after: Option<String>,
        before: Option<String>,
        limit: usize,
        mode: impl Fn(&WorkspaceId) -> WorkspaceSecurityMode,
    ) -> Result<Value, Error> {
        let catalog = flight.catalog()?;
        if !fresh(now, catalog.verified_at) {
            return Err(Error::Stale);
        }
        let query = Arc::new(Query::WorkspaceCatalog {
            workspace_id: NextWorkspaceId(format!("cloud-directory:{}", server.as_str())),
        });
        let mut page = self.page.lock();
        let continuing = after.is_some() || before.is_some();
        if continuing && !page.flight.ptr_eq(&Arc::downgrade(flight)) {
            return Err(Error::Stale);
        }
        let (_, start, count, is_before) =
            page.edges
                .resolve(&query, Some(catalog.verified_at), after, before, limit)?;
        let end = if is_before {
            start.checked_add(count).ok_or(Error::Stale)?
        } else {
            if start > catalog.rows.len() {
                return Err(Error::Stale);
            }
            start.saturating_add(count).min(catalog.rows.len())
        };
        let slice = catalog.rows.get(start..end).ok_or(Error::Stale)?;
        let items: Vec<_> = slice
            .iter()
            .map(|row| {
                let encrypted = row.encrypted
                    || matches!(mode(&row.id), WorkspaceSecurityMode::Encrypted { .. })
                    || matches!(
                        catalog.checks.lock().get(&row.id.0),
                        Some(Check::Finished(_, Ok(Admission::Encrypted)))
                    );
                json!({
                    "workspaceId":row.id.0, "name":row.name,
                    "mode":if encrypted { "encrypted" } else { "unverified" },
                })
            })
            .collect();
        let mut next_edges = OffsetEdges::default();
        let (previous, next) = next_edges.issue(
            query,
            catalog.verified_at,
            (start > 0).then_some(start),
            (end < catalog.rows.len()).then_some(end),
        );
        let value = wire(json!({
            "items": items,
            "previousCursor": previous,
            "nextCursor": next,
            "verifiedAt": catalog.verified_at
        }))?;
        *page = DirectoryEdges {
            flight: Arc::downgrade(flight),
            edges: next_edges,
        };
        Ok(value)
    }
}

fn status(
    now: u64,
    listed_at: u64,
    check: Option<Check>,
    protected: bool,
    local: WorkspaceSecurityMode,
    opened: bool,
) -> Result<Value, Error> {
    let listed = fresh(now, listed_at);
    let mut access = "unverified";
    let mut recovery = "idle";
    let mut reason = if listed {
        "checkRequired"
    } else {
        "refreshRequired"
    };
    let mut at = None;
    let mut encrypted = protected;
    match check {
        Some(Check::Running) => recovery = "checking",
        Some(Check::Finished(time, result)) => {
            at = Some(time);
            recovery = if result.is_ok() { "finished" } else { "failed" };
            if listed && fresh(now, time) {
                match result {
                    Ok(Admission::Member | Admission::Owner)
                        if local == WorkspaceSecurityMode::Plaintext =>
                    {
                        access = "authorized";
                        reason = if opened { "readOnly" } else { "detached" };
                    }
                    Ok(Admission::Member | Admission::Owner) => reason = "modeUnverified",
                    Ok(Admission::Encrypted) => encrypted = true,
                    Ok(Admission::NoRole) => reason = "membershipUnverified",
                    Err(_) => reason = "unconfirmed",
                }
            }
        }
        None => {}
    }
    if encrypted {
        access = "unverified";
        reason = "encrypted";
    }
    let can_open =
        access == "authorized" && matches!(check, Some(Check::Finished(_, Ok(Admission::Owner))));
    wire(json!({
        "cloud":if listed && recovery != "failed" { "online" } else { "unknown" },
        "cloudVerifiedAt": listed_at, "meta":if opened { "unknown" } else { "idle" }, "access":access,
        "recovery": recovery, "checkedAt":at, "reason":reason,
        "actions":{"open":can_open,"edit":false,"sync":false,"reconnect":listed && !encrypted}
    }))
}

impl Connection {
    pub(crate) async fn dispatch_cloud(
        &self,
        directory: &Arc<Directory>,
        window: &Arc<DesktopWindow>,
        connection_id: &str,
        payload: Value,
    ) -> Value {
        let request = parse::<Input>(payload);
        let deadline = match &request {
            Ok(Input::Pairing(r)) if r.interactive() => open::pairing::INTERACTIVE,
            _ => DEADLINE,
        };
        let run = async {
            self.cloud
                .authority
                .get_or_init(|| window.next_cloud_access_changes());
            self.cloud.desktop.get_or_init(|| Arc::downgrade(window));
            match request? {
                Input::Directory(request) => {
                    directory
                        .request(
                            &self.cloud,
                            |ws| window.next_cloud_mode(ws),
                            |server, user, ws| {
                                Box::pin(window.next_cloud_resolve_mode(server, user, ws))
                            },
                            request,
                        )
                        .await
                }
                Input::Account(request) => directory.account(&self.cloud, request).await,
                Input::Workspace(request) => {
                    directory.workspace(&self.cloud, window, request).await
                }
                Input::History(request) => directory.history(&self.cloud, request).await,
                Input::Create(request) => directory.create(&self.cloud, request).await,
                Input::Pairing(request) => {
                    directory
                        .pairing(&self.cloud, window, connection_id, request)
                        .await
                }
            }
        };
        let result = tokio::select! {
            biased;
            () = self.cancel.cancelled() => Err(Error::Closed),
            done = tokio::time::timeout(deadline, run) => done.unwrap_or(Err(Error::Unconfirmed)),
        };
        if self.cancel.is_cancelled() {
            // The last projection may have finished installing concurrently
            // with Connection::close, after its first cleanup pass.
            self.cloud.clear();
            return json!({"error":Error::Closed});
        }
        match result {
            Ok(value) => json!({"value":value}),
            Err(error) => json!({"error":error}),
        }
    }
}
