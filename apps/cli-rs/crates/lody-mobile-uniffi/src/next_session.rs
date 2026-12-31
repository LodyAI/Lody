//! The trusted mobile host opens one object per scene/activity. This object
//! borrows the running mobile service. It never opens a second database or
//! accepts a credential, machine ID, raw response or arbitrary runtime call.
use crate::{
    MobileLodyClient, MobileNextError as Error, MobileNextPage,
    prod_backend::MobileConvexControlBackend,
};
use lody_app_protocol::next::{
    Consistency, Coverage, MESSAGE_BYTES, Message, Page, PageInfo, Position, Reply, Revision,
    ScopeId, Snapshot, Sync as PageSync, TurnId, Window,
};
use lody_client::{
    ClientHostBridge, E2eeCloudRpcPort, E2eeConvexEndpoint, LodyClientRuntime, VerifiedPinProof,
    desktop_workspace::{DesktopWindow, NextCloudPage, NextCloudReader},
};
use lody_client_sdk::PendingRead;
use lody_core::AuthAndAccessPort;
use lody_ports::{
    MonotonicMs, PortError, PortErrorKind, UserId, WorkspaceId, WorkspaceSecurityMode,
};
use std::{
    sync::{Arc, Mutex, MutexGuard, Weak},
    time::Duration,
};
use tokio::sync::watch;
use zeroize::Zeroizing;

#[path = "next_history.rs"]
mod history;
pub use history::{
    MobileNextHistoryPage, MobileNextInputOutcome, MobileNextInputState, MobileNextInputTarget,
};

const MAX_SESSIONS: usize = 16;
const MAX_TITLES: u8 = 40;
const MAX_DELIVERY_MS: u64 = 5_000;

// A native dispatcher may still contain work from an entirely different
// MobileLodyClient. Never reuse an identity within this process.
static NEXT_GENERATION: Mutex<u64> = Mutex::new(1);
static NEXT_SCOPE: Mutex<u64> = Mutex::new(1);

fn allocate_id(source: &Mutex<u64>) -> Result<u64, Error> {
    let mut counter = source.lock().map_err(|_| Error::Closed)?;
    let id = *counter;
    *counter = id.checked_add(1).ok_or(Error::Closed)?;
    Ok(id)
}

/// The source revision does not pass through a floating point or 32-bit value.
/// The SDK page carries a separate per-window delivery revision.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileNextDirectory {
    pub source_revision: u64,
    pub page: MobileNextPage,
}

#[derive(Default)]
pub(super) struct Sessions {
    generation: Option<u64>,
    windows: Vec<Weak<MobileNextSession>>,
}

impl Sessions {
    fn current(&mut self) -> Result<u64, Error> {
        if let Some(generation) = self.generation {
            return Ok(generation);
        }
        let generation = allocate_id(&NEXT_GENERATION)?;
        self.generation = Some(generation);
        Ok(generation)
    }

    pub(super) fn invalidate(&mut self) {
        self.generation = None;
        for session in self.windows.drain(..).filter_map(|entry| entry.upgrade()) {
            session.release();
        }
    }

    pub(super) fn trim(&mut self) {
        self.windows.retain(|entry| {
            let Some(session) = entry.upgrade() else {
                return false;
            };
            let Ok(mut guard) = session.state.lock() else {
                return false;
            };
            let Some(state) = guard.as_mut() else {
                return false;
            };
            state.ready = None;
            state.history.clear_ready();
            true
        });
    }

    fn allocate(&mut self, generation: u64) -> Result<ScopeId, Error> {
        if self.generation != Some(generation) {
            return Err(Error::Stale);
        }
        self.windows.retain(|entry| {
            entry
                .upgrade()
                .is_some_and(|session| !*session.closed.borrow())
        });
        if self.windows.len() >= MAX_SESSIONS {
            return Err(Error::Busy);
        }
        u32::try_from(allocate_id(&NEXT_SCOPE)?)
            .map(ScopeId)
            .map_err(|_| Error::Closed)
    }
}

impl Drop for Sessions {
    fn drop(&mut self) {
        self.invalidate();
    }
}

#[derive(Clone)]
struct Cursor {
    before: Option<(String, usize)>,
    after: Option<(String, usize)>,
    source_revision: u64,
    visibility: [u8; 32],
}

struct Ready {
    ticket: u64,
    at: MonotonicMs,
    directory: MobileNextDirectory,
    next: Cursor,
    shown_targets: Vec<(String, String)>,
}

struct State {
    window: Arc<DesktopWindow>,
    reader: Option<NextCloudReader>,
    access: Option<watch::Receiver<u64>>,
    request: u32,
    busy: bool,
    ready: Option<Ready>,
    cursor: Option<Cursor>,
    history: history::HistoryState,
}

impl State {
    fn check_access(&self) -> Result<(), Error> {
        if self
            .access
            .as_ref()
            .is_some_and(|rx| rx.has_changed().unwrap_or(true))
        {
            return Err(Error::Unauthorized);
        }
        Ok(())
    }
}

/// A delivery is retrieved on the original scene after the worker returns a
/// ticket. No page data crosses threads via an unguarded native completion.
#[derive(uniffi::Object)]
pub struct MobileNextSession {
    owner: Weak<MobileLodyClient>,
    generation: u64,
    scope: ScopeId,
    user: UserId,
    workspace: WorkspaceId,
    closed: watch::Sender<bool>,
    state: Mutex<Option<State>>,
}

#[uniffi::export]
impl MobileLodyClient {
    /// Only the current trusted runtime owner should capture this value.
    /// Delayed scene work must carry the value it originally observed.
    pub fn next_generation(&self) -> Result<u64, Error> {
        let mut state = self.state.lock().map_err(|_| Error::Closed)?;
        if !state.facade.is_active() {
            return Err(Error::Closed);
        }
        state.next.current()
    }

    /// Call before changing credentials, deployment or membership. An old
    /// owner's late teardown cannot invalidate any newer attachment.
    pub fn invalidate_next_sessions(&self, generation: u64) -> Result<bool, Error> {
        let mut state = self.state.lock().map_err(|_| Error::Closed)?;
        if state.next.generation != Some(generation) {
            return Ok(false);
        }
        state.next.invalidate();
        Ok(true)
    }

    /// Bind only the currently active identity. This creates an empty window,
    /// never opens a workspace, and is not proof of read permission.
    pub fn next_session(
        self: Arc<Self>,
        generation: u64,
        account_id: String,
        workspace_id: String,
    ) -> Result<Arc<MobileNextSession>, Error> {
        let user = UserId(account_id);
        let workspace = WorkspaceId(workspace_id);
        if [&user.0, &workspace.0].into_iter().any(|s| {
            s.is_empty() || s.len() > 256 || s.trim() != s || s.chars().any(char::is_control)
        }) || self.production_plan.user_id.as_ref() != Some(&user)
            || lody_ports::names_local_workspace(&workspace.0)
        {
            return Err(Error::Unauthorized);
        }
        let runtime = self.require_client_runtime().map_err(|_| Error::Closed)?;
        if runtime.active_workspace().as_ref() != Some(&workspace) {
            return Err(Error::Unauthorized);
        }
        let mut state = self.state.lock().map_err(|_| Error::Closed)?;
        if !state.facade.is_active() {
            return Err(Error::Closed);
        }
        let scope = state.next.allocate(generation)?;
        // Install only the in-process read adapter. No mobile callback runs
        // under the lifecycle lock and the existing runtime owns all sync.
        let window = {
            let _entered = self.tokio_runtime.enter();
            Arc::new(DesktopWindow::new(runtime, Arc::new(|_| {})))
        };
        let session = Arc::new(MobileNextSession {
            owner: Arc::downgrade(&self),
            generation,
            scope,
            user,
            workspace,
            closed: watch::channel(false).0,
            state: Mutex::new(Some(State {
                window,
                reader: None,
                access: None,
                request: 0,
                busy: false,
                ready: None,
                cursor: None,
                history: history::HistoryState::default(),
            })),
        });
        state.next.windows.push(Arc::downgrade(&session));
        Ok(session)
    }
}

struct Read {
    id: u32,
    guard: PendingRead,
    window: Arc<DesktopWindow>,
    reader: Option<NextCloudReader>,
    cursor: Option<Cursor>,
    offset: usize,
    limit: usize,
}

struct ReadResult {
    reader: NextCloudReader,
    access: watch::Receiver<u64>,
    page: NextCloudPage,
}

fn port(error: PortError) -> Error {
    match error.kind() {
        PortErrorKind::Unauthorized | PortErrorKind::Forbidden => Error::Unauthorized,
        PortErrorKind::CapabilityUnavailable => Error::Unsupported,
        PortErrorKind::Conflict | PortErrorKind::NotFound => Error::Stale,
        _ => Error::Unconfirmed,
    }
}

impl MobileNextSession {
    fn lock(&self) -> Result<MutexGuard<'_, Option<State>>, Error> {
        self.state.lock().map_err(|_| Error::Closed)
    }

    fn guarded<T>(&self, run: impl FnOnce() -> Result<T, Error>) -> Result<T, Error> {
        let result = run();
        // A failed preflight must also discard any unconsumed page.
        if matches!(result, Err(Error::Unauthorized | Error::Closed)) {
            self.release();
        }
        result
    }

    // Always acquire the instance before the scene, never hold either guard
    // while entering the runtime or waiting for native authentication.
    fn owner(&self) -> Result<Arc<MobileLodyClient>, Error> {
        if *self.closed.borrow() {
            return Err(Error::Closed);
        }
        let owner = self.owner.upgrade().ok_or(Error::Closed)?;
        if owner.next_generation()? != self.generation {
            return Err(Error::Closed);
        }
        let runtime = owner.require_client_runtime().map_err(|_| Error::Closed)?;
        if runtime.active_workspace().as_ref() != Some(&self.workspace)
            || owner.production_plan.user_id.as_ref() != Some(&self.user)
        {
            return Err(Error::Unauthorized);
        }
        Ok(owner)
    }

    fn begin(&self, token: Option<String>, limit: u8) -> Result<Read, Error> {
        if !(1..=MAX_TITLES).contains(&limit)
            || token
                .as_ref()
                .is_some_and(|token| token.is_empty() || token.len() > 64)
        {
            return Err(Error::InvalidRequest);
        }
        let mut locked = self.lock()?;
        let state = locked.as_mut().ok_or(Error::Closed)?;
        state.check_access()?;
        if state.busy {
            return Err(Error::Busy);
        }
        let rows = u16::from(limit);
        let limit = usize::from(limit);
        let (at, cursor, offset, limit) = match token {
            None => (Position::Tail, None, 0, limit),
            Some(token) => {
                let cursor = state.cursor.as_ref().ok_or(Error::Stale)?;
                if let Some((_, start)) = cursor.before.as_ref().filter(|(key, _)| key == &token) {
                    (Position::Before(token), Some(cursor.clone()), *start, limit)
                } else if let Some((_, end)) =
                    cursor.after.as_ref().filter(|(key, _)| key == &token)
                {
                    let count = limit.min(*end);
                    (
                        Position::After(token),
                        Some(cursor.clone()),
                        *end - count,
                        count,
                    )
                } else {
                    return Err(Error::Stale);
                }
            }
        };
        let id = state.request.checked_add(1).ok_or(Error::Closed)?;
        let guard = PendingRead::in_process(
            self.scope,
            id,
            Window {
                at,
                rows,
                bytes: MESSAGE_BYTES,
            },
        )?;
        state.request = id;
        state.busy = true;
        // Only the latest generation can be published to a native scene.
        state.ready = None;
        Ok(Read {
            id,
            guard,
            window: Arc::clone(&state.window),
            reader: state.reader.clone(),
            cursor,
            offset,
            limit,
        })
    }

    fn check_mode(&self, runtime: &LodyClientRuntime) -> Result<(), Error> {
        if runtime.active_workspace().as_ref() != Some(&self.workspace)
            || runtime
                .e2ee_engine()
                .workspace_security_mode(&self.workspace)
                != WorkspaceSecurityMode::Plaintext
        {
            return Err(Error::Unauthorized);
        }
        Ok(())
    }

    async fn session_token(
        &self,
        host: &dyn ClientHostBridge,
        owner: &MobileLodyClient,
    ) -> Result<Zeroizing<String>, Error> {
        host.current_auth_token(&owner.server_id)
            .await
            .map_err(port)?
            .map(Zeroizing::new)
            .filter(|token| !token.trim().is_empty())
            .ok_or(Error::Unauthorized)
    }

    // cached_user_id and current_user_id alone can both return an offline
    // fallback. This port verifies the live host session and its exact user.
    async fn authorize(&self, backend: &MobileConvexControlBackend) -> Result<(), Error> {
        let role = backend
            .fetch_ordinary_workspace_role(&self.workspace, &self.user)
            .await
            .map_err(port)?;
        if role.as_deref() != Some("owner") {
            return Err(Error::Unauthorized);
        }
        let descriptor = backend
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeWorkspacesDescribe {
                workspace_id: self.workspace.0.clone(),
            })
            .await
            .map_err(port)?;
        if descriptor["workspaceId"].as_str() != Some(self.workspace.0.as_str())
            || descriptor["contentModeVersion"].as_f64() != Some(1.0)
            || descriptor["contentMode"].as_str() != Some("plaintext")
            || ["genesisHash", "cryptoOrgId", "admission"]
                .into_iter()
                .any(|key| descriptor.get(key).is_some())
        {
            return Err(Error::Unauthorized);
        }
        VerifiedPinProof::from_backend_workspace_describe(
            self.workspace.clone(),
            &WorkspaceSecurityMode::Plaintext,
            &descriptor,
        )
        .map_err(port)?;
        Ok(())
    }

    async fn fetch(&self, owner: &MobileLodyClient, read: &Read) -> Result<ReadResult, Error> {
        if owner.read_only_offline {
            return Err(Error::Unsupported);
        }
        let runtime = owner.require_client_runtime().map_err(|_| Error::Closed)?;
        self.check_mode(&runtime)?;
        let backend = owner
            .mobile_backend
            .read()
            .map_err(|_| Error::Closed)?
            .clone()
            .ok_or(Error::Closed)?;
        let host = owner
            .host_bridge_adapter()
            .map_err(|_| Error::Closed)?
            .ok_or(Error::Closed)?;
        let token = self.session_token(host.as_ref(), owner).await?;
        self.authorize(&backend).await?;
        self.check_mode(&runtime)?;
        if self.session_token(host.as_ref(), owner).await? != token {
            return Err(Error::Unauthorized);
        }
        let reader = match &read.reader {
            Some(reader) => reader.clone(),
            None => read
                .window
                .next_cloud_open(&owner.server_id, &self.user, &self.workspace)
                .await
                .map_err(port)?,
        };
        // The first identity reconciliation may itself signal an access
        // change. Capture the authority after opening, before reading a row.
        let access = read.window.next_cloud_access_changes();
        let page = reader.page(read.offset, read.limit).await.map_err(port)?;
        if self.session_token(host.as_ref(), owner).await? != token
            || access.has_changed().unwrap_or(true)
        {
            return Err(Error::Unauthorized);
        }
        self.check_mode(&runtime)?;
        Ok(ReadResult {
            reader,
            access,
            page,
        })
    }

    fn publish(
        &self,
        read: Read,
        result: Result<ReadResult, Error>,
        now: MonotonicMs,
    ) -> Result<u64, Error> {
        let mut locked = self.lock()?;
        let state = locked.as_mut().ok_or(Error::Closed)?;
        if read.id != state.request || !state.busy {
            return Err(Error::Stale);
        }
        state.busy = false;
        state.check_access()?;
        let ReadResult {
            reader,
            access,
            page,
        } = result?;
        if access.has_changed().unwrap_or(true) {
            return Err(Error::Unauthorized);
        }
        state.ready = Some(self.project(read, page, now)?);
        state.reader = Some(reader);
        state.access = Some(access);
        Ok(self.ticket(state.request))
    }

    fn ticket(&self, id: u32) -> u64 {
        (u64::from(self.scope.0) << 32) | u64::from(id)
    }

    fn project(&self, read: Read, page: NextCloudPage, at: MonotonicMs) -> Result<Ready, Error> {
        if read.cursor.as_ref().is_some_and(|cursor| {
            cursor.source_revision != page.revision || cursor.visibility != page.visibility
        }) {
            return Err(Error::Stale);
        }
        let ticket = self.ticket(read.id);
        let next = Cursor {
            before: page.next.map(|offset| (format!("b{ticket:x}"), offset)),
            after: (read.offset > 0).then(|| (format!("a{ticket:x}"), read.offset)),
            source_revision: page.revision,
            visibility: page.visibility,
        };
        // IDs in the common directory are ascending from offset zero. Present
        // descending IDs so the SDK tail is the first page and Before seeks
        // toward higher offsets. Machine references never leave Rust.
        let shown_targets: Vec<(String, String)> = page
            .titles
            .iter()
            .map(|(id, _, machine)| (id.clone(), machine.clone()))
            .collect();
        let revision = Revision(read.id);
        let items = page
            .titles
            .into_iter()
            .rev()
            .map(|(id, title, _)| Message {
                id: TurnId(id),
                version: revision,
                body: title,
                detail: None,
            })
            .collect();
        let snapshot = Snapshot {
            scope_id: self.scope,
            push: None,
            page: Page {
                items,
                revision,
                info: PageInfo {
                    before: next.before.as_ref().map(|(token, _)| token.clone()),
                    after: next.after.as_ref().map(|(token, _)| token.clone()),
                    consistency: Consistency::Snapshot,
                    coverage: Coverage::Complete,
                    sync: PageSync::Local,
                    coverage_reason: None,
                    anchor: None,
                    sync_detail: None,
                },
            },
        };
        let checked = read.guard.receive(Reply {
            id: read.id,
            result: snapshot,
        })?;
        Ok(Ready {
            ticket,
            at,
            next,
            shown_targets,
            directory: MobileNextDirectory {
                source_revision: page.revision,
                page: checked.into(),
            },
        })
    }

    fn load(&self, cursor: Option<String>, limit: u8) -> Result<u64, Error> {
        let owner = self.owner()?;
        let mut closed = self.closed.subscribe();
        let read = self.begin(cursor, limit)?;
        let result = owner
            .block_on_runtime(async {
                tokio::select! {
                    biased;
                    _ = closed.wait_for(|v| *v) => Err(Error::Closed),
                    result = tokio::time::timeout(
                        Duration::from_secs(15), Box::pin(self.fetch(&owner, &read)),
                    ) => result.unwrap_or(Err(Error::Unconfirmed)),
                }
            })
            .unwrap_or(Err(Error::Unconfirmed));
        self.owner()?;
        self.publish(read, result, owner.clock.now_monotonic_ms())
    }

    fn take(&self, ticket: u64) -> Result<MobileNextDirectory, Error> {
        let owner = self.owner()?;
        let runtime = owner.require_client_runtime().map_err(|_| Error::Closed)?;
        self.check_mode(&runtime)?;
        let mut locked = self.lock()?;
        let state = locked.as_mut().ok_or(Error::Closed)?;
        state.check_access()?;
        if state
            .ready
            .as_ref()
            .is_none_or(|ready| ready.ticket != ticket)
        {
            return Err(Error::Stale);
        }
        let ready = state.ready.take().ok_or(Error::Stale)?;
        if owner.clock.now_monotonic_ms().elapsed_since(ready.at) > MAX_DELIVERY_MS {
            return Err(Error::Stale);
        }
        state.history.record_shown(
            ready.next.source_revision,
            ready.next.visibility,
            ready.shown_targets,
        );
        state.cursor = Some(ready.next);
        Ok(ready.directory)
    }
}

#[uniffi::export]
impl MobileNextSession {
    /// Run on the platform's I/O dispatcher. One bounded, verified page of
    /// the owner's ordinary sessions is retained until the UI takes it.
    /// A nil cursor starts over. Use only the last delivered before/after token.
    pub fn read_directory(&self, cursor: Option<String>, limit: u8) -> Result<u64, Error> {
        self.guarded(|| self.load(cursor, limit))
    }

    /// Retrieve on the originating UI dispatcher. Tickets are bound to the
    /// originating scene and can be consumed only once.
    pub fn take_directory(&self, ticket: u64) -> Result<MobileNextDirectory, Error> {
        self.guarded(|| self.take(ticket))
    }

    /// Retire this scene, including its in-flight read and any UI delivery
    /// still in the queue. Other scenes and the shared service remain usable.
    pub fn release(&self) {
        self.closed.send_replace(true);
        let previous = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(state) = previous {
            state.window.close();
        }
    }
}
