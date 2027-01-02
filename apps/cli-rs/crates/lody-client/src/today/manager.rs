use crate::e2ee::ClientE2eeEngine;
#[cfg(test)]
use crate::e2ee::E2eeStateV2;
use crate::error::map_client_err;
use crate::rpc::roost_access::classify_terminal_e2ee_state_v2;
use crate::today::outline::TodayOutline;
use crate::today::rich_text::{
    configure_today_text_styles, diff_minimal_rich_text, hydrate_session_links_in_fragments,
    insert_today_rich, parse_today_paste, read_today_text, serialize_fragments_to_markdown,
    slice_today_rich,
};
use crate::today::types::{
    FocusIntent, TodayAppendSessionResult, TodayBreadcrumb, TodayCommand, TodayCommandResult,
    TodayDate, TodayDatesChangedEvent, TodayEvent, TodayExtractResult, TodayFragment,
    TodayImageRef, TodayListDatesResult, TodayMentionTarget, TodayMoveTarget, TodayNodeView,
    TodayPageSnapshotPayload, TodayPasteKind, TodayPastePosition, TodayRichText, TodayRow,
    TodaySelection, TodaySubtreePayload, TodaySyncState, build_today_link,
    get_loro_today_stream_id, get_today_doc_id, parse_today_date,
};
use crate::today::undo::{
    LinkedStepDirection, MoveBetweenPagesOptions, TodayLinkedHistory, TodayMovablePage,
    TodayPageUndo, move_today_nodes_between_pages,
};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_ports::{
    ClockPort, PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode,
    encode_uri_component,
};
use lody_telemetry::tracing;
use loro::{ExportMode, LoroDoc, Subscription};
use loro_repo_client::loro_repo_types::{
    BlockedDirection, ProtectFailureKind, RemoteHealthState, RemoteStatus, RepoError, RoomKey,
};
use loro_repo_client::{
    ClientError, DocHandle, DocRawBaseline, DocUpdatesDelta, Namespace, Observation, Observed,
    RepoClient,
};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;

type ResolvedTodayRepoDoc = (
    Namespace,
    DocHandle,
    Option<Arc<dyn ClientE2eeEngine>>,
    Option<String>,
);

/// Persistence/index port for registered non-empty Today dates per `(workspace, user)`.
pub trait TodayMetaPort: Send + Sync {
    fn list_dates(&self, workspace_id: &str, user_id: &str) -> Vec<TodayDate>;
    fn is_registered(&self, workspace_id: &str, user_id: &str, date: &TodayDate) -> bool;
    /// Marks `(workspace_id, user_id, date)` as having content. Returns `true` if newly added.
    fn register_date(
        &self,
        workspace_id: &str,
        user_id: &str,
        date: &TodayDate,
    ) -> PortResult<bool>;
}

/// Default in-memory `:meta` date registry for standalone/offline Today sessions.
#[derive(Debug, Default)]
pub struct InMemoryTodayMetaStore {
    dates_by_user: Mutex<HashMap<(String, String), BTreeSet<TodayDate>>>,
}

impl InMemoryTodayMetaStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl TodayMetaPort for InMemoryTodayMetaStore {
    fn list_dates(&self, workspace_id: &str, user_id: &str) -> Vec<TodayDate> {
        let Ok(guard) = self.dates_by_user.lock() else {
            return Vec::new();
        };
        let Some(set) = guard.get(&(workspace_id.to_string(), user_id.to_string())) else {
            return Vec::new();
        };
        set.iter().rev().cloned().collect()
    }

    fn is_registered(&self, workspace_id: &str, user_id: &str, date: &TodayDate) -> bool {
        let Ok(guard) = self.dates_by_user.lock() else {
            return false;
        };
        guard
            .get(&(workspace_id.to_string(), user_id.to_string()))
            .is_some_and(|set| set.contains(date))
    }

    fn register_date(
        &self,
        workspace_id: &str,
        user_id: &str,
        date: &TodayDate,
    ) -> PortResult<bool> {
        let mut guard = self.dates_by_user.lock().map_err(|_| {
            PortError::new(PortErrorKind::Internal, "today meta store lock poisoned")
        })?;
        let set = guard
            .entry((workspace_id.to_string(), user_id.to_string()))
            .or_default();
        Ok(set.insert(date.clone()))
    }
}

/// Resolves display titles for `session` and `member` mentions during Markdown extraction.
pub trait TodayTitleResolverPort: Send + Sync {
    fn resolve_session_title(&self, workspace_id: &str, session_id: &str) -> Option<String>;
    fn resolve_member_name(&self, workspace_id: &str, user_id: &str) -> Option<String>;
}

/// Default no-op title resolver falling back to raw IDs.
#[derive(Debug, Default)]
pub struct NoopTodayTitleResolver;

impl TodayTitleResolverPort for NoopTodayTitleResolver {
    fn resolve_session_title(&self, _workspace_id: &str, _session_id: &str) -> Option<String> {
        None
    }

    fn resolve_member_name(&self, _workspace_id: &str, _user_id: &str) -> Option<String> {
        None
    }
}

pub type TodayEventCallback = Arc<dyn Fn(TodayEvent) + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct PageKey {
    workspace_id: String,
    user_id: String,
    date: String,
}

impl PageKey {
    fn new(workspace_id: &str, user_id: &str, date: &str) -> Self {
        Self {
            workspace_id: workspace_id.to_string(),
            user_id: user_id.to_string(),
            date: date.to_string(),
        }
    }
}

struct PageRuntimeMeta {
    sync_state: TodaySyncState,
    revision: u64,
    registered_in_meta: bool,
    importing: bool,
    in_command: bool,
    user_opened: bool,
    background_holds: usize,
    last_focus_intent: Option<FocusIntent>,
}

struct OpenTodayPage {
    key: PageKey,
    date: TodayDate,
    doc_id: String,
    stream_id: String,
    doc: LoroDoc,
    outline: TodayOutline,
    undo: TodayPageUndo,
    meta: Mutex<PageRuntimeMeta>,
    doc_sub: Mutex<Option<loro::Subscription>>,
    view_listener_id: Mutex<Option<u64>>,
    restore_listener_id: Mutex<Option<u64>>,
}

impl TodayMovablePage for OpenTodayPage {
    fn outline(&self) -> &TodayOutline {
        &self.outline
    }

    fn undo(&self) -> &TodayPageUndo {
        &self.undo
    }
}

impl OpenTodayPage {
    fn dispose(&self) {
        if let Ok(mut guard) = self.doc_sub.lock()
            && let Some(sub) = guard.take()
        {
            sub.unsubscribe();
        }
        if let Ok(mut guard) = self.view_listener_id.lock()
            && let Some(id) = guard.take()
        {
            self.outline.remove_view_change_listener(id);
        }
        if let Ok(mut guard) = self.restore_listener_id.lock()
            && let Some(id) = guard.take()
        {
            self.undo.remove_restore_listener(id);
        }
        self.outline.dispose();
        self.undo.dispose();
    }
}

enum OutboundMsg {
    Update(Vec<u8>),
    Barrier(oneshot::Sender<()>),
}

struct TodayPageSyncHandle {
    inbound_task: JoinHandle<()>,
    outbound_task: JoinHandle<()>,
    status_task: Option<JoinHandle<()>>,
    local_sub: Subscription,
    outbound_tx: mpsc::UnboundedSender<OutboundMsg>,
}

impl TodayPageSyncHandle {
    fn stop(self) {
        self.local_sub.unsubscribe();
        self.inbound_task.abort();
        self.outbound_task.abort();
        if let Some(st) = self.status_task {
            st.abort();
        }
    }
}

struct TodayRepoBinding {
    repo_client: Arc<RepoClient>,
    e2ee_engine: Option<Arc<dyn ClientE2eeEngine>>,
    remote_id: Option<String>,
    sync_handles: HashMap<PageKey, TodayPageSyncHandle>,
    remote_offline_by_ws: HashMap<String, bool>,
    meta_watcher_task: Option<JoinHandle<()>>,
}

const TODAY_E2EE_REFRESH_TIMEOUT_MS: u64 = 5_000;
const TODAY_E2EE_REFRESH_COOLDOWN_MS: u64 = 5_000;

struct TodayWorkspaceE2eeRefreshSlot {
    in_flight: tokio::sync::Mutex<()>,
    refresh_seq: AtomicU64,
    /// `Some(epoch_ms)` after an unhealed refresh attempt; cleared to `None` when a
    /// post-refresh `sync_rooms` clears `blocked_rooms` to `0`.
    last_unhealed_attempt_ms: Mutex<Option<u64>>,
}

impl TodayWorkspaceE2eeRefreshSlot {
    fn new() -> Self {
        Self {
            in_flight: tokio::sync::Mutex::new(()),
            refresh_seq: AtomicU64::new(0),
            last_unhealed_attempt_ms: Mutex::new(None),
        }
    }
}

enum TodayE2eeRefreshOutcome {
    Refreshed(Option<PortError>),
    PeerRefreshed,
    CooldownSkipped,
}

fn is_refreshable_today_protection_block(
    ws: &WorkspaceId,
    doc_room: &RoomKey,
    remote_id: Option<&str>,
    statuses: &[RemoteStatus],
) -> bool {
    let target_remote = remote_id.unwrap_or("default");
    let Some(status) = statuses
        .iter()
        .find(|s| s.namespace == ws.0 && s.remote_id == target_remote)
        .or_else(|| statuses.iter().find(|s| s.namespace == ws.0))
    else {
        return false;
    };
    if status.paused
        || matches!(
            status.health,
            RemoteHealthState::Paused
                | RemoteHealthState::AuthRequired
                | RemoteHealthState::WriteDenied
                | RemoteHealthState::Retrying
        )
    {
        return false;
    }
    let matching: Vec<_> = status
        .blocked_rooms
        .iter()
        .filter(|b| b.room == *doc_room)
        .collect();
    if !matching.is_empty() {
        if matching
            .iter()
            .any(|b| b.kind == ProtectFailureKind::InvalidFrame)
        {
            return false;
        }
        matching.iter().any(|b| {
            matches!(
                b.kind,
                ProtectFailureKind::UnknownKey | ProtectFailureKind::MissingProvider
            ) || (b.kind == ProtectFailureKind::Unauthorized
                && b.direction == BlockedDirection::Open)
        })
    } else if !status.blocked_rooms.is_empty() {
        false
    } else {
        status.health == RemoteHealthState::ProtectionBlocked
    }
}

/// High-level Today manager mirroring the 8 commands + 2 events of `runtime/today.ts`.
pub struct TodayManager {
    clock: Arc<dyn ClockPort>,
    meta_port: Arc<dyn TodayMetaPort>,
    title_resolver: Arc<dyn TodayTitleResolverPort>,
    pages: Mutex<HashMap<PageKey, Arc<OpenTodayPage>>>,
    linked: Mutex<TodayLinkedHistory<PageKey>>,
    listeners: Arc<Mutex<(u64, HashMap<u64, TodayEventCallback>)>>,
    repo_binding: Mutex<Option<TodayRepoBinding>>,
    e2ee_refresh_slots: Mutex<HashMap<String, Arc<TodayWorkspaceE2eeRefreshSlot>>>,
    runtime: parking_lot::RwLock<Option<Weak<crate::runtime::LodyClientRuntime>>>,
}

impl TodayManager {
    /// Creates a [`TodayManager`] using default in-memory date index and no-op title resolver.
    pub fn new(clock: Arc<dyn ClockPort>) -> Self {
        Self::with_ports(
            clock,
            Arc::new(InMemoryTodayMetaStore::new()),
            Arc::new(NoopTodayTitleResolver),
        )
    }

    /// Creates a [`TodayManager`] with custom `:meta` date registry and title resolver ports.
    pub fn with_ports(
        clock: Arc<dyn ClockPort>,
        meta_port: Arc<dyn TodayMetaPort>,
        title_resolver: Arc<dyn TodayTitleResolverPort>,
    ) -> Self {
        Self {
            clock,
            meta_port,
            title_resolver,
            pages: Mutex::new(HashMap::new()),
            linked: Mutex::new(TodayLinkedHistory::new()),
            listeners: Arc::new(Mutex::new((1u64, HashMap::new()))),
            repo_binding: Mutex::new(None),
            e2ee_refresh_slots: Mutex::new(HashMap::new()),
            runtime: parking_lot::RwLock::new(None),
        }
    }

    /// Binds the owning [`LodyClientRuntime`] so Today reads defer remote attachment while offline.
    pub fn attach_runtime(&self, runtime: &Arc<crate::runtime::LodyClientRuntime>) {
        *self.runtime.write() = Some(Arc::downgrade(runtime));
    }

    /// Binds a [`RepoClient`] so Today pages persist and sync directly over `loro-repo-client`.
    #[must_use]
    pub fn with_repo_client(self, repo_client: Arc<RepoClient>) -> Self {
        self.attach_repo_client(repo_client, None, None);
        self
    }

    /// Configures `RepoClient`, optional E2EE content gate, and optional remote sync ID.
    pub fn attach_repo_client(
        &self,
        repo_client: Arc<RepoClient>,
        e2ee_engine: Option<Arc<dyn ClientE2eeEngine>>,
        remote_id: Option<String>,
    ) {
        if let Ok(mut guard) = self.repo_binding.lock() {
            if let Some(mut prev) = guard.take() {
                if let Some(mw) = prev.meta_watcher_task.take() {
                    mw.abort();
                }
                for (_, h) in prev.sync_handles {
                    h.stop();
                }
            }
            *guard = Some(TodayRepoBinding {
                repo_client,
                e2ee_engine,
                remote_id,
                sync_handles: HashMap::new(),
                remote_offline_by_ws: HashMap::new(),
                meta_watcher_task: None,
            });
        }
        if let Ok(mut slots) = self.e2ee_refresh_slots.lock() {
            slots.clear();
        }
    }

    /// Starts observing remote `:meta` Flock updates on attached workspaces so remote Today
    /// page creations/deletions emit `TodayDatesChanged` without reopening Today.
    pub fn start_meta_watcher(self: &Arc<Self>) {
        let runtime = self.runtime.read().as_ref().and_then(Weak::upgrade);
        let Some(rt) = runtime else {
            return;
        };
        let Ok(mut guard) = self.repo_binding.lock() else {
            return;
        };
        let Some(binding) = guard.as_mut() else {
            return;
        };
        if binding
            .meta_watcher_task
            .as_ref()
            .is_some_and(|h| !h.is_finished())
        {
            return;
        }
        let Ok(rt_handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let repo_client = Arc::clone(&binding.repo_client);
        let listeners = Arc::clone(&self.listeners);
        let mut rx = rt.catalog_sync().subscribe_meta_updates();
        let mgr_weak = Arc::downgrade(self);
        binding.meta_watcher_task = Some(rt_handle.spawn(async move {
            let mut last_dates: BTreeMap<(String, String), Vec<String>> = BTreeMap::new();
            loop {
                let ws = match rx.recv().await {
                    Ok(ws) => ws,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                };
                if mgr_weak.upgrade().is_none() {
                    break;
                }
                let Ok(by_user) =
                    crate::today::repo_meta::scan_all_today_dates_by_user(&repo_client, &ws).await
                else {
                    continue;
                };
                let mut seen_users = BTreeSet::new();
                for (user_id, dates) in by_user {
                    seen_users.insert(user_id.clone());
                    let key = (ws.0.clone(), user_id.clone());
                    if last_dates.get(&key) != Some(&dates) {
                        last_dates.insert(key, dates.clone());
                        if !dates.is_empty() {
                            emit_to_listeners(
                                &listeners,
                                TodayEvent::TodayDatesChanged(TodayDatesChangedEvent {
                                    workspace_id: ws.0.clone(),
                                    user_id,
                                    dates,
                                }),
                            );
                        }
                    }
                }
                let cleared: Vec<(String, String)> = last_dates
                    .keys()
                    .filter(|(w, u)| w == &ws.0 && !seen_users.contains(u))
                    .cloned()
                    .collect();
                for k in cleared {
                    let prev = last_dates.remove(&k);
                    if prev.is_some_and(|v| !v.is_empty()) {
                        emit_to_listeners(
                            &listeners,
                            TodayEvent::TodayDatesChanged(TodayDatesChangedEvent {
                                workspace_id: k.0,
                                user_id: k.1,
                                dates: Vec::new(),
                            }),
                        );
                    }
                }
            }
        }));
    }

    /// Subscribes a listener to `TodayPageUpdated` and `TodayDatesChanged` events.
    pub fn add_event_listener(&self, callback: TodayEventCallback) -> u64 {
        let Ok(mut guard) = self.listeners.lock() else {
            return 0;
        };
        let id = guard.0;
        guard.0 = guard.0.saturating_add(1);
        guard.1.insert(id, callback);
        id
    }

    pub fn remove_event_listener(&self, listener_id: u64) {
        if let Ok(mut guard) = self.listeners.lock() {
            guard.1.remove(&listener_id);
        }
    }

    fn emit_event(&self, event: TodayEvent) {
        emit_to_listeners(&self.listeners, event);
    }

    /// Command 1: `todayListDates` — lists registered non-empty Today dates for a user (newest first).
    pub fn list_dates(
        &self,
        workspace_id: &str,
        user_id: &str,
    ) -> PortResult<TodayListDatesResult> {
        validate_non_empty(workspace_id, "workspace_id")?;
        validate_non_empty(user_id, "user_id")?;
        let dates = self
            .meta_port
            .list_dates(workspace_id, user_id)
            .into_iter()
            .map(TodayDate::into_string)
            .collect();
        Ok(TodayListDatesResult {
            workspace_id: workspace_id.to_string(),
            user_id: user_id.to_string(),
            dates,
        })
    }

    /// Command 2: `todayOpenPage` — opens (or returns) a Today page, optionally seeding from cached Loro snapshot bytes.
    pub fn open_page(
        &self,
        workspace_id: &str,
        user_id: &str,
        date: &str,
        cached_snapshot_base64: Option<&str>,
    ) -> PortResult<TodayPageSnapshotPayload> {
        self.open_page_with_mode(workspace_id, user_id, date, cached_snapshot_base64, true)
    }

    fn open_page_with_mode(
        &self,
        workspace_id: &str,
        user_id: &str,
        date: &str,
        cached_snapshot_base64: Option<&str>,
        user_opened: bool,
    ) -> PortResult<TodayPageSnapshotPayload> {
        validate_non_empty(workspace_id, "workspace_id")?;
        validate_non_empty(user_id, "user_id")?;
        let parsed_date = parse_today_date(date).ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid_today_date: '{date}'"),
            )
        })?;
        let key = PageKey::new(workspace_id, user_id, parsed_date.as_str());

        if let Some(existing) = self.get_open_page(&key)? {
            if user_opened && let Ok(mut meta) = existing.meta.lock() {
                meta.user_opened = true;
            }
            return build_snapshot_payload(&existing, false);
        }

        let doc = LoroDoc::new();
        configure_today_text_styles(&doc);
        if let Some(b64) = cached_snapshot_base64
            && !b64.is_empty()
            && let Ok(bytes) = BASE64_STANDARD.decode(b64)
            && !bytes.is_empty()
        {
            // Ignore corrupt local cache just like runtime/today.ts; page opens blank.
            if let Err(err) = doc.import(&bytes) {
                tracing::warn!(error = %err, "ignored corrupt cached Today snapshot");
            }
        }

        let outline = TodayOutline::open(doc.clone());
        let undo = TodayPageUndo::new(doc.clone(), Arc::clone(&self.clock));
        let registered_in_meta = self
            .meta_port
            .is_registered(workspace_id, user_id, &parsed_date);
        let doc_id = get_today_doc_id(user_id, &parsed_date)?;
        let stream_id = get_loro_today_stream_id(workspace_id, user_id, &parsed_date);

        let page = Arc::new(OpenTodayPage {
            key: key.clone(),
            date: parsed_date.clone(),
            doc_id,
            stream_id,
            doc,
            outline,
            undo,
            meta: Mutex::new(PageRuntimeMeta {
                sync_state: TodaySyncState::Idle,
                revision: 0,
                registered_in_meta,
                importing: false,
                in_command: false,
                user_opened,
                background_holds: 0,
                last_focus_intent: None,
            }),
            doc_sub: Mutex::new(None),
            view_listener_id: Mutex::new(None),
            restore_listener_id: Mutex::new(None),
        });

        // Wire restore listener
        {
            let page_weak = Arc::downgrade(&page);
            let restore_id = page.undo.on_restore(Arc::new(move |intent| {
                if let Some(p) = page_weak.upgrade()
                    && let Ok(mut guard) = p.meta.lock()
                {
                    guard.last_focus_intent = intent;
                }
            }));
            if let Ok(mut guard) = page.restore_listener_id.lock() {
                *guard = Some(restore_id);
            }
        }

        // Wire doc subscribe_root for external/remote updates and local meta registration
        {
            let page_weak = Arc::downgrade(&page);
            let listeners = Arc::clone(&self.listeners);
            let meta_port = Arc::clone(&self.meta_port);
            let sub = page.doc.subscribe_root(Arc::new(move |event| {
                let Some(p) = page_weak.upgrade() else {
                    return;
                };
                let is_local = matches!(event.triggered_by, loro::EventTriggerKind::Local);
                if is_local && !p.outline.get_snapshot().is_empty {
                    let should_try = p
                        .meta
                        .lock()
                        .map(|g| !g.registered_in_meta)
                        .unwrap_or(false);
                    if should_try {
                        register_page_and_emit(&p, &meta_port, &listeners);
                    }
                }
                let should_emit = {
                    let Ok(mut guard) = p.meta.lock() else {
                        return;
                    };
                    if guard.importing || guard.in_command {
                        false
                    } else {
                        guard.revision = guard.revision.saturating_add(1);
                        true
                    }
                };
                if should_emit && let Ok(payload) = build_snapshot_payload(&p, true) {
                    emit_to_listeners(&listeners, TodayEvent::TodayPageUpdated(payload));
                }
            }));
            if let Ok(mut guard) = page.doc_sub.lock() {
                *guard = Some(sub);
            }
        }

        // Wire view change listener for kept viewer folds
        {
            let page_weak = Arc::downgrade(&page);
            let listeners = Arc::clone(&self.listeners);
            let view_id = page.outline.on_view_change(Arc::new(move || {
                let Some(p) = page_weak.upgrade() else {
                    return;
                };
                let should_emit = {
                    let Ok(mut guard) = p.meta.lock() else {
                        return;
                    };
                    if guard.in_command {
                        false
                    } else {
                        guard.revision = guard.revision.saturating_add(1);
                        true
                    }
                };
                if should_emit && let Ok(payload) = build_snapshot_payload(&p, false) {
                    emit_to_listeners(&listeners, TodayEvent::TodayPageUpdated(payload));
                }
            }));
            if let Ok(mut guard) = page.view_listener_id.lock() {
                *guard = Some(view_id);
            }
        }

        let installed = {
            let mut guard = self.pages.lock().map_err(|_| {
                PortError::new(PortErrorKind::Internal, "today pages lock poisoned")
            })?;
            if let Some(raced) = guard.get(&key) {
                if user_opened && let Ok(mut meta) = raced.meta.lock() {
                    meta.user_opened = true;
                }
                page.dispose();
                Arc::clone(raced)
            } else {
                guard.insert(key, Arc::clone(&page));
                page
            }
        };

        if !installed.outline.get_snapshot().is_empty {
            let needs_reg = installed
                .meta
                .lock()
                .map(|g| !g.registered_in_meta)
                .unwrap_or(false);
            if needs_reg {
                register_page_and_emit(&installed, &self.meta_port, &self.listeners);
            }
        }

        build_snapshot_payload(&installed, false)
    }

    /// Command 3: `todayClosePage` — closes one open Today page and clears any linked cross-day undo involving it.
    pub fn close_page(&self, workspace_id: &str, user_id: &str, date: &str) -> PortResult<()> {
        let key = PageKey::new(workspace_id, user_id, date);
        if let Ok(mut guard) = self.repo_binding.lock()
            && let Some(binding) = guard.as_mut()
            && let Some(sync_handle) = binding.sync_handles.remove(&key)
        {
            sync_handle.stop();
        }
        let removed = {
            let mut guard = self.pages.lock().map_err(|_| {
                PortError::new(PortErrorKind::Internal, "today pages lock poisoned")
            })?;
            guard.remove(&key)
        };
        if let Some(page) = removed {
            if let Ok(mut linked) = self.linked.lock()
                && linked.partner(&key).is_some()
            {
                linked.clear();
            }
            page.dispose();
        }
        Ok(())
    }

    /// Command 4: `todayCloseAll` — closes all open Today pages and clears linked undo history.
    pub fn close_all(&self) -> PortResult<()> {
        if let Ok(mut guard) = self.repo_binding.lock()
            && let Some(binding) = guard.as_mut()
        {
            for (_, sync_handle) in binding.sync_handles.drain() {
                sync_handle.stop();
            }
        }
        if let Ok(mut linked) = self.linked.lock() {
            linked.clear();
        }
        let all_pages: Vec<Arc<OpenTodayPage>> = {
            let mut guard = self.pages.lock().map_err(|_| {
                PortError::new(PortErrorKind::Internal, "today pages lock poisoned")
            })?;
            guard.drain().map(|(_, p)| p).collect()
        };
        for page in all_pages {
            page.dispose();
        }
        Ok(())
    }

    /// Command 5: `todayGetSubtree` — returns a zoomed subtree view plus ancestor breadcrumbs.
    pub fn get_subtree(
        &self,
        workspace_id: &str,
        user_id: &str,
        date: &str,
        root_id: &str,
    ) -> PortResult<TodaySubtreePayload> {
        let page = self.require_open_page(workspace_id, user_id, date)?;
        let root_view = page.outline.get_node(root_id);
        let subtree = page.outline.get_subtree(root_id);
        let (sync_state, revision) = page_sync_and_revision(&page)?;
        let can_undo = page.undo.can_undo();
        let can_redo = page.undo.can_redo();

        let (Some(root_view), Some(subtree)) = (root_view, subtree) else {
            return Ok(TodaySubtreePayload {
                workspace_id: page.key.workspace_id.clone(),
                user_id: page.key.user_id.clone(),
                date: page.key.date.clone(),
                root_id: root_id.to_string(),
                exists: false,
                root: None,
                breadcrumbs: Vec::new(),
                visible: Vec::new(),
                is_empty: true,
                can_undo,
                can_redo,
                sync_state,
                revision,
            });
        };

        let counts = build_descendant_counts(&page.outline);
        let mut breadcrumbs = Vec::new();
        let mut parent_id = root_view.parent_id.clone();
        let mut seen = BTreeSet::new();
        seen.insert(root_view.id.clone());
        while let Some(pid) = parent_id {
            if !seen.insert(pid.clone()) {
                break;
            }
            let Some(ancestor) = page.outline.get_node(&pid) else {
                break;
            };
            breadcrumbs.push(TodayBreadcrumb {
                id: ancestor.id,
                text: ancestor.text,
                mentions: ancestor.mentions,
            });
            parent_id = ancestor.parent_id;
        }
        breadcrumbs.reverse();

        let root_row = to_contract_rows(&[root_view], &counts).into_iter().next();
        Ok(TodaySubtreePayload {
            workspace_id: page.key.workspace_id.clone(),
            user_id: page.key.user_id.clone(),
            date: page.key.date.clone(),
            root_id: root_id.to_string(),
            exists: true,
            root: root_row,
            breadcrumbs,
            visible: to_contract_rows(&subtree.visible, &counts),
            is_empty: subtree.is_empty,
            can_undo,
            can_redo,
            sync_state,
            revision,
        })
    }

    /// Command 6: `todayCommand` — executes any of the 24 [`TodayCommand`] variants.
    pub fn run_command(
        &self,
        workspace_id: &str,
        user_id: &str,
        date: &str,
        command: TodayCommand,
    ) -> PortResult<TodayCommandResult> {
        let page = self.require_open_page(workspace_id, user_id, date)?;
        let mut changed = false;
        let mut intent: Option<FocusIntent> = None;
        let mut other_page: Option<Arc<OpenTodayPage>> = None;

        match command {
            TodayCommand::SetSelection {
                node_id,
                anchor,
                focus,
                block_select,
            } => {
                if let Some(ids) = block_select {
                    page.undo
                        .set_selection(Some(TodaySelection::BlockSelect { node_ids: ids }));
                } else if let Some(nid) = node_id {
                    let anchor_val = anchor.unwrap_or(0);
                    let focus_val = focus.unwrap_or(anchor_val);
                    page.undo.set_selection(Some(TodaySelection::Caret {
                        node_id: nid,
                        anchor: anchor_val,
                        focus: focus_val,
                    }));
                } else {
                    page.undo.set_selection(None);
                }
                return Ok(TodayCommandResult {
                    changed: false,
                    page: build_snapshot_payload(&page, false)?,
                    other_page: None,
                });
            }

            TodayCommand::MoveAcross {
                ids,
                target_date,
                parent_id,
                index,
                within,
            } => {
                let target_key = PageKey::new(workspace_id, user_id, &target_date);
                if target_key != page.key
                    && !within.as_ref().is_some_and(|w| ids.contains(w))
                    && let Some(target) = self.get_open_page(&target_key)?
                {
                    let _suppress = CommandGuard::enter(&[Arc::clone(&page), Arc::clone(&target)]);
                    page.undo.set_selection(Some(TodaySelection::BlockSelect {
                        node_ids: ids.clone(),
                    }));
                    let target_index = index
                        .unwrap_or_else(|| target.outline.child_ids(parent_id.as_deref()).len());
                    let target_link = parse_today_date(&target_date)
                        .map(|date| build_today_link(workspace_id, user_id, &date))
                        .ok_or_else(|| {
                            PortError::new(
                                PortErrorKind::InvalidInput,
                                format!("Invalid Today date '{target_date}'"),
                            )
                        })?;
                    let node_link =
                        |id: &str| format!("{target_link}&focus={}", encode_uri_component(id));
                    let moved = move_today_nodes_between_pages(
                        page.as_ref(),
                        &ids,
                        target.as_ref(),
                        &TodayMoveTarget {
                            parent_id,
                            index: target_index,
                        },
                        MoveBetweenPagesOptions {
                            within: within.as_deref(),
                            expand_parent: true,
                            node_link: Some(&node_link),
                        },
                    )?;
                    if !moved.is_empty() {
                        if let Ok(mut linked) = self.linked.lock() {
                            linked.record(
                                page.key.clone(),
                                &page.undo,
                                target.key.clone(),
                                &target.undo,
                            );
                        }
                        target.undo.set_selection(Some(TodaySelection::BlockSelect {
                            node_ids: moved.clone(),
                        }));
                        if let Ok(mut meta) = target.meta.lock() {
                            meta.last_focus_intent =
                                Some(FocusIntent::BlockSelect { node_ids: moved });
                        }
                        other_page = Some(target);
                        changed = true;
                    }
                }
            }

            TodayCommand::Undo | TodayCommand::Redo => {
                let is_undo = matches!(command, TodayCommand::Undo);
                let partner_key = self
                    .linked
                    .lock()
                    .ok()
                    .and_then(|linked| linked.partner(&page.key));
                let partner = if let Some(ref pk) = partner_key {
                    self.get_open_page(pk)?
                } else {
                    None
                };

                let mut suppressed = vec![Arc::clone(&page)];
                if let Some(ref p) = partner {
                    suppressed.push(Arc::clone(p));
                }
                let _suppress = CommandGuard::enter(&suppressed);

                let mut handled_linked = false;
                if let Some(ref p) = partner {
                    let direction = if is_undo {
                        LinkedStepDirection::Undo
                    } else {
                        LinkedStepDirection::Redo
                    };
                    let focused = {
                        let mut linked = self.linked.lock().map_err(|_| {
                            PortError::new(PortErrorKind::Internal, "linked history lock poisoned")
                        })?;
                        if linked.is_source(&page.key) {
                            linked.step(&page.key, direction, &page.undo, &p.undo)?
                        } else {
                            linked.step(&page.key, direction, &p.undo, &page.undo)?
                        }
                    };
                    if let Some(focused_key) = focused {
                        let unfocused = if focused_key == page.key { p } else { &page };
                        if let Ok(mut meta) = unfocused.meta.lock() {
                            meta.last_focus_intent = None;
                        }
                        other_page = Some(Arc::clone(p));
                        changed = true;
                        handled_linked = true;
                    }
                }
                if !handled_linked {
                    changed = if is_undo {
                        page.undo.undo()?
                    } else {
                        page.undo.redo()?
                    };
                }
            }

            other_cmd => {
                let _suppress = CommandGuard::enter(&[Arc::clone(&page)]);
                match other_cmd {
                    TodayCommand::EditText {
                        node_id,
                        text,
                        mentions,
                        caret_offset,
                    } => {
                        if let Some(offset) = caret_offset {
                            page.undo.set_selection(Some(TodaySelection::Caret {
                                node_id: node_id.clone(),
                                anchor: offset,
                                focus: offset,
                            }));
                        }
                        changed = apply_minimal_rich_text_edit(
                            &page.undo,
                            &page.outline,
                            &node_id,
                            &TodayRichText { text, mentions },
                        )?;
                    }
                    TodayCommand::InsertFirst { text, parent_id } => {
                        let text_val = text.unwrap_or_default();
                        intent = page.undo.structural(|| {
                            page.outline.insert_first(&text_val, parent_id.as_deref())
                        })?;
                        changed = intent.is_some();
                    }
                    TodayCommand::Split {
                        node_id,
                        offset,
                        into_children,
                    } => {
                        intent = page.undo.structural(|| {
                            page.outline
                                .split(&node_id, offset, into_children.unwrap_or(false))
                        })?;
                        changed = intent.is_some();
                    }
                    TodayCommand::EnterOnEmpty { node_id, within } => {
                        intent = page.undo.structural(|| {
                            page.outline.enter_on_empty(&node_id, within.as_deref())
                        })?;
                        changed = intent.is_some();
                    }
                    TodayCommand::MergeWithPrevious { node_id, within } => {
                        intent = page.undo.structural(|| {
                            page.outline
                                .merge_with_previous(&node_id, within.as_deref())
                        })?;
                        changed = intent.is_some();
                    }
                    TodayCommand::MergeWithNext { node_id, within } => {
                        intent = page.undo.structural(|| {
                            page.outline.merge_with_next(&node_id, within.as_deref())
                        })?;
                        changed = intent.is_some();
                    }
                    TodayCommand::Indent { ids } => {
                        changed = page.undo.structural(|| page.outline.indent(&ids))?;
                    }
                    TodayCommand::Outdent { ids, within } => {
                        changed = page
                            .undo
                            .structural(|| page.outline.outdent(&ids, within.as_deref()))?;
                    }
                    TodayCommand::MoveUp { ids } => {
                        changed = page.undo.structural(|| page.outline.move_up(&ids))?;
                    }
                    TodayCommand::MoveDown { ids } => {
                        changed = page.undo.structural(|| page.outline.move_down(&ids))?;
                    }
                    TodayCommand::MoveTo {
                        ids,
                        parent_id,
                        index,
                    } => {
                        changed = page.undo.structural(|| {
                            page.outline
                                .move_to(&ids, &TodayMoveTarget { parent_id, index })
                        })?;
                    }
                    TodayCommand::CycleTodo { ids } => {
                        changed = page.undo.structural(|| page.outline.cycle_todo(&ids))?;
                    }
                    TodayCommand::SetTodo { ids, state } => {
                        changed = page
                            .undo
                            .structural(|| page.outline.set_todo(&ids, state.into()))?;
                    }
                    TodayCommand::SetCollapsed { node_id, collapsed } => {
                        page.outline.set_collapsed(&node_id, collapsed)?;
                        changed = true;
                    }
                    TodayCommand::DeleteNodes { ids, within } => {
                        let before = page.doc.oplog_frontiers();
                        intent = page
                            .undo
                            .structural(|| page.outline.delete_nodes(&ids, within.as_deref()))?;
                        changed = page.doc.oplog_frontiers() != before;
                    }
                    TodayCommand::InsertMention {
                        node_id,
                        offset,
                        delete_count,
                        kind,
                        id,
                    } => {
                        intent = page.undo.structural(|| {
                            page.outline.insert_mention(
                                &node_id,
                                offset,
                                delete_count,
                                &TodayMentionTarget { kind, id },
                            )
                        })?;
                        changed = intent.is_some();
                    }
                    TodayCommand::InsertMentionNode {
                        parent_id,
                        index,
                        kind,
                        id,
                    } => {
                        intent = page.undo.structural(|| {
                            page.outline.insert_mention_node(
                                &TodayMoveTarget { parent_id, index },
                                &TodayMentionTarget { kind, id },
                            )
                        })?;
                        changed = intent.is_some();
                    }
                    TodayCommand::ConvertToMention {
                        node_id,
                        kind,
                        id,
                        expected_text,
                        expected_mentions,
                    } => {
                        changed = page.undo.structural(|| {
                            page.outline.convert_to_mention(
                                &node_id,
                                &TodayMentionTarget { kind, id },
                                &TodayRichText {
                                    text: expected_text,
                                    mentions: expected_mentions,
                                },
                            )
                        })?;
                    }
                    TodayCommand::PasteText {
                        position_kind,
                        node_id,
                        offset,
                        text,
                    } => {
                        let position = build_paste_position(position_kind, node_id, offset)?;
                        let parsed = parse_today_paste(&text);
                        let hydrated = hydrate_session_links_in_fragments(parsed, workspace_id);
                        intent = page
                            .undo
                            .structural(|| page.outline.paste(&position, &hydrated))?;
                        changed = intent.is_some();
                    }
                    TodayCommand::PasteFragments {
                        position_kind,
                        node_id,
                        offset,
                        fragments_json,
                    } => {
                        let position = build_paste_position(position_kind, node_id, offset)?;
                        let fragments: Vec<TodayFragment> = serde_json::from_str(&fragments_json)
                            .map_err(|err| {
                            PortError::new(
                                PortErrorKind::InvalidInput,
                                format!("invalid_fragments: {err}"),
                            )
                        })?;
                        intent = page
                            .undo
                            .structural(|| page.outline.paste(&position, &fragments))?;
                        changed = intent.is_some();
                    }
                    TodayCommand::SetSelection { .. }
                    | TodayCommand::MoveAcross { .. }
                    | TodayCommand::Undo
                    | TodayCommand::Redo => {}
                }
            }
        }

        if let Some(focus) = intent
            && let Ok(mut meta) = page.meta.lock()
        {
            meta.last_focus_intent = Some(focus);
        }
        if changed {
            if let Ok(mut meta) = page.meta.lock() {
                meta.revision = meta.revision.saturating_add(1);
            }
            if !page.outline.get_snapshot().is_empty {
                let needs_reg = page
                    .meta
                    .lock()
                    .map(|g| !g.registered_in_meta)
                    .unwrap_or(false);
                if needs_reg {
                    register_page_and_emit(&page, &self.meta_port, &self.listeners);
                }
            }
            if let Some(ref other) = other_page {
                if let Ok(mut meta) = other.meta.lock() {
                    meta.revision = meta.revision.saturating_add(1);
                }
                if !other.outline.get_snapshot().is_empty {
                    let needs_reg = other
                        .meta
                        .lock()
                        .map(|g| !g.registered_in_meta)
                        .unwrap_or(false);
                    if needs_reg {
                        register_page_and_emit(other, &self.meta_port, &self.listeners);
                    }
                }
            }
        }

        let page_payload = build_snapshot_payload(&page, changed)?;
        let other_payload = match other_page {
            Some(ref other) => Some(build_snapshot_payload(other, true)?),
            None => None,
        };
        Ok(TodayCommandResult {
            changed,
            page: page_payload,
            other_page: other_payload,
        })
    }

    /// Command 7: `todayExtract` — extracts fragments JSON and Markdown (optionally with ancestors).
    pub fn extract(
        &self,
        workspace_id: &str,
        user_id: &str,
        date: &str,
        ids: &[String],
        include_ancestors: bool,
    ) -> PortResult<TodayExtractResult> {
        let page = self.require_open_page(workspace_id, user_id, date)?;
        let fragments = page.outline.extract(ids);
        let fragments_json = serde_json::to_string(&fragments).map_err(|err| {
            PortError::new(
                PortErrorKind::Internal,
                format!("serialize fragments: {err}"),
            )
        })?;
        let resolve_session =
            |sid: &str| self.title_resolver.resolve_session_title(workspace_id, sid);
        let resolve_member = |uid: &str| self.title_resolver.resolve_member_name(workspace_id, uid);
        let markdown = serialize_fragments_to_markdown(
            &fragments,
            workspace_id,
            &resolve_session,
            &resolve_member,
            0,
        );

        let mut markdown_with_ancestors = None;
        if include_ancestors && let ([only_id], [only_frag]) = (ids, fragments.as_slice()) {
            let target = page.outline.get_node(only_id);
            let mut ancestors: Vec<TodayNodeView> = Vec::new();
            let mut parent_id = target.and_then(|t| t.parent_id);
            let mut seen = BTreeSet::new();
            while let Some(pid) = parent_id {
                if !seen.insert(pid.clone()) {
                    break;
                }
                let Some(anc) = page.outline.get_node(&pid) else {
                    break;
                };
                parent_id = anc.parent_id.clone();
                ancestors.push(anc);
            }
            if !ancestors.is_empty() {
                let mut wrapped = only_frag.clone();
                for anc in ancestors {
                    wrapped = TodayFragment {
                        text: anc.text,
                        mentions: anc.mentions,
                        collapsed: None,
                        todo: anc.todo,
                        block: anc.block,
                        image: anc.image,
                        children: vec![wrapped],
                    };
                }
                markdown_with_ancestors = Some(serialize_fragments_to_markdown(
                    &[wrapped],
                    workspace_id,
                    &resolve_session,
                    &resolve_member,
                    0,
                ));
            }
        }

        Ok(TodayExtractResult {
            fragments_json,
            markdown,
            markdown_with_ancestors,
        })
    }

    /// Command 8: `todayAppendSession` — appends a session mention root node (used by Chats "Add to Today").
    pub fn append_session(
        &self,
        workspace_id: &str,
        user_id: &str,
        date: &str,
        session_id: &str,
        cached_snapshot_base64: Option<&str>,
    ) -> PortResult<TodayAppendSessionResult> {
        validate_non_empty(workspace_id, "workspace_id")?;
        validate_non_empty(user_id, "user_id")?;
        validate_non_empty(session_id, "session_id")?;
        let parsed_date = parse_today_date(date).ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid_today_date: '{date}'"),
            )
        })?;
        let key = PageKey::new(workspace_id, user_id, parsed_date.as_str());
        let was_open = self.get_open_page(&key)?.is_some();
        if !was_open {
            self.open_page(workspace_id, user_id, date, cached_snapshot_base64)?;
        }
        let page = self.require_open_page(workspace_id, user_id, date)?;
        let root_count = page.outline.child_ids(None).len();
        let intent = page.undo.structural(|| {
            page.outline.insert_mention_node(
                &TodayMoveTarget {
                    parent_id: None,
                    index: root_count,
                },
                &TodayMentionTarget {
                    kind: "session".to_string(),
                    id: session_id.to_string(),
                },
            )
        })?;
        let node_id = match intent {
            Some(FocusIntent::Caret { node_id, .. }) => node_id,
            _ => page
                .outline
                .child_ids(None)
                .into_iter()
                .last()
                .unwrap_or_default(),
        };

        let exported = page.doc.export(ExportMode::Snapshot).map_err(|err| {
            PortError::new(PortErrorKind::Internal, format!("loro export: {err}"))
        })?;
        let snapshot_base64 = Some(BASE64_STANDARD.encode(&exported));

        if !was_open {
            self.close_page(workspace_id, user_id, date)?;
        }

        Ok(TodayAppendSessionResult {
            node_id,
            snapshot_base64,
        })
    }

    /// Imports raw remote Loro snapshot/update bytes into an open page, emitting `TodayPageUpdated`.
    pub fn apply_remote_update(
        &self,
        workspace_id: &str,
        user_id: &str,
        date: &str,
        bytes: &[u8],
    ) -> PortResult<TodayPageSnapshotPayload> {
        let page = self.require_open_page(workspace_id, user_id, date)?;
        {
            let mut guard = page.meta.lock().map_err(|_| {
                PortError::new(PortErrorKind::Internal, "today page meta lock poisoned")
            })?;
            guard.importing = true;
        }
        let import_result = page.doc.import(bytes);
        {
            if let Ok(mut guard) = page.meta.lock() {
                guard.importing = false;
            }
        }
        import_result.map_err(|err| {
            PortError::new(PortErrorKind::InvalidInput, format!("loro import: {err}"))
        })?;

        if !page.outline.get_snapshot().is_empty {
            let needs_reg = page
                .meta
                .lock()
                .map(|g| !g.registered_in_meta)
                .unwrap_or(false);
            if needs_reg {
                register_page_and_emit(&page, &self.meta_port, &self.listeners);
            }
        }
        if let Ok(mut guard) = page.meta.lock() {
            guard.revision = guard.revision.saturating_add(1);
        }
        let payload = build_snapshot_payload(&page, true)?;
        self.emit_event(TodayEvent::TodayPageUpdated(payload.clone()));
        Ok(payload)
    }

    /// Updates sync state for an open page and emits `TodayPageUpdated` if it changed.
    pub fn set_sync_state(
        &self,
        workspace_id: &str,
        user_id: &str,
        date: &str,
        sync_state: TodaySyncState,
    ) -> PortResult<TodayPageSnapshotPayload> {
        let page = self.require_open_page(workspace_id, user_id, date)?;
        let changed = {
            let mut guard = page.meta.lock().map_err(|_| {
                PortError::new(PortErrorKind::Internal, "today page meta lock poisoned")
            })?;
            if guard.sync_state == sync_state {
                false
            } else {
                guard.sync_state = sync_state;
                guard.revision = guard.revision.saturating_add(1);
                true
            }
        };
        let payload = build_snapshot_payload(&page, false)?;
        if changed {
            self.emit_event(TodayEvent::TodayPageUpdated(payload.clone()));
        }
        Ok(payload)
    }

    /// Exports the raw Loro snapshot bytes of an open page (useful for testing and persistence).
    /// The validated `image` of one node on an open page (`None` when it has none).
    pub fn node_image(
        &self,
        workspace_id: &str,
        user_id: &str,
        date: &str,
        node_id: &str,
    ) -> PortResult<Option<TodayImageRef>> {
        let page = self.require_open_page(workspace_id, user_id, date)?;
        let node = page.outline.get_node(node_id).ok_or_else(|| {
            PortError::new(
                PortErrorKind::NotFound,
                format!("Today node '{node_id}' not found"),
            )
        })?;
        Ok(node.image)
    }

    pub fn export_snapshot_bytes(
        &self,
        workspace_id: &str,
        user_id: &str,
        date: &str,
    ) -> PortResult<Vec<u8>> {
        let page = self.require_open_page(workspace_id, user_id, date)?;
        page.doc
            .export(ExportMode::Snapshot)
            .map_err(|err| PortError::new(PortErrorKind::Internal, format!("loro export: {err}")))
    }

    /// Exports raw Loro update bytes of an open page.
    pub fn export_all_updates_bytes(
        &self,
        workspace_id: &str,
        user_id: &str,
        date: &str,
    ) -> PortResult<Vec<u8>> {
        let page = self.require_open_page(workspace_id, user_id, date)?;
        page.doc
            .export(ExportMode::all_updates())
            .map_err(|err| PortError::new(PortErrorKind::Internal, format!("loro export: {err}")))
    }

    /// Returns `(doc_id, stream_id)` for an open page.
    pub fn open_page_identity(
        &self,
        workspace_id: &str,
        user_id: &str,
        date: &str,
    ) -> PortResult<(String, String)> {
        let page = self.require_open_page(workspace_id, user_id, date)?;
        Ok((page.doc_id.clone(), page.stream_id.clone()))
    }

    fn get_open_page(&self, key: &PageKey) -> PortResult<Option<Arc<OpenTodayPage>>> {
        let guard = self
            .pages
            .lock()
            .map_err(|_| PortError::new(PortErrorKind::Internal, "today pages lock poisoned"))?;
        Ok(guard.get(key).map(Arc::clone))
    }

    fn require_open_page(
        &self,
        workspace_id: &str,
        user_id: &str,
        date: &str,
    ) -> PortResult<Arc<OpenTodayPage>> {
        let key = PageKey::new(workspace_id, user_id, date);
        self.get_open_page(&key)?.ok_or_else(|| {
            PortError::new(
                PortErrorKind::NotFound,
                format!("today_page_not_open: {workspace_id}/{user_id}/{date}"),
            )
        })
    }

    /// Returns whether a real `RepoClient` is currently bound to this manager.
    pub fn has_repo_client(&self) -> bool {
        self.repo_binding.lock().is_ok_and(|g| g.is_some())
    }

    fn resolve_repo_namespace_and_doc(
        &self,
        workspace_id: &str,
        doc_id: &str,
    ) -> PortResult<ResolvedTodayRepoDoc> {
        let guard = self.repo_binding.lock().map_err(|_| {
            PortError::new(PortErrorKind::Internal, "today repo binding lock poisoned")
        })?;
        let binding = guard
            .as_ref()
            .ok_or_else(|| PortError::capability_unavailable("today_repo_client"))?;
        let ws = WorkspaceId(workspace_id.to_string());
        let remote_id = self
            .runtime
            .read()
            .as_ref()
            .and_then(Weak::upgrade)
            .map_or_else(
                || binding.remote_id.clone(),
                |rt| rt.effective_remote_id_for(&ws),
            );
        let ns = crate::util::open_guarded_namespace_for_engine(
            &binding.repo_client,
            binding.e2ee_engine.as_ref(),
            &ws,
            remote_id.clone(),
            true,
        )?;
        let handle = ns.doc(doc_id, None);
        Ok((ns, handle, binding.e2ee_engine.clone(), remote_id))
    }

    fn is_remote_offline_for(&self, workspace_id: &str) -> bool {
        let ws = WorkspaceId(workspace_id.to_string());
        if let Some(rt) = self.runtime.read().as_ref().and_then(Weak::upgrade)
            && (rt.read_only_offline() || rt.effective_remote_id_for(&ws).is_none())
        {
            return true;
        }
        self.repo_binding.lock().is_ok_and(|g| {
            g.as_ref().is_some_and(|b| {
                b.remote_id.is_none()
                    || b.remote_offline_by_ws
                        .get(workspace_id)
                        .copied()
                        .unwrap_or(false)
            })
        })
    }

    fn set_remote_offline_for(&self, workspace_id: &str, offline: bool) {
        if let Ok(mut guard) = self.repo_binding.lock()
            && let Some(binding) = guard.as_mut()
        {
            binding
                .remote_offline_by_ws
                .insert(workspace_id.to_string(), offline);
        }
    }

    fn e2ee_refresh_slot(&self, workspace_id: &str) -> Arc<TodayWorkspaceE2eeRefreshSlot> {
        let Ok(mut guard) = self.e2ee_refresh_slots.lock() else {
            return Arc::new(TodayWorkspaceE2eeRefreshSlot::new());
        };
        Arc::clone(
            guard
                .entry(workspace_id.to_string())
                .or_insert_with(|| Arc::new(TodayWorkspaceE2eeRefreshSlot::new())),
        )
    }

    fn clear_e2ee_refresh_cooldown(&self, workspace_id: &str) {
        if let Ok(guard) = self.e2ee_refresh_slots.lock()
            && let Some(slot) = guard.get(workspace_id)
            && let Ok(mut last) = slot.last_unhealed_attempt_ms.lock()
        {
            *last = None;
        }
    }

    async fn try_bounded_e2ee_refresh(
        &self,
        ws: &WorkspaceId,
        e2ee: &dyn ClientE2eeEngine,
        non_blocking: bool,
    ) -> TodayE2eeRefreshOutcome {
        let slot = self.e2ee_refresh_slot(&ws.0);
        let seq_before = slot.refresh_seq.load(Ordering::Acquire);
        let _guard = if non_blocking {
            match slot.in_flight.try_lock() {
                Ok(guard) => guard,
                Err(_) => return TodayE2eeRefreshOutcome::CooldownSkipped,
            }
        } else {
            slot.in_flight.lock().await
        };
        if slot.refresh_seq.load(Ordering::Acquire) != seq_before {
            return TodayE2eeRefreshOutcome::PeerRefreshed;
        }
        let now_ms = self.clock.now_epoch_ms().as_u64();
        if let Ok(last) = slot.last_unhealed_attempt_ms.lock()
            && let Some(last_ms) = *last
            && now_ms.saturating_sub(last_ms) < TODAY_E2EE_REFRESH_COOLDOWN_MS
        {
            return TodayE2eeRefreshOutcome::CooldownSkipped;
        }
        let refresh_res = tokio::time::timeout(
            Duration::from_millis(TODAY_E2EE_REFRESH_TIMEOUT_MS),
            e2ee.execute_s5_rpc("e2eeRefresh", json!({ "workspaceId": ws.0 })),
        )
        .await;
        if let Ok(mut last) = slot.last_unhealed_attempt_ms.lock() {
            *last = Some(self.clock.now_epoch_ms().as_u64());
        }
        slot.refresh_seq.fetch_add(1, Ordering::Release);
        let refresh_err = match refresh_res {
            Ok(Err(err)) => Some(err),
            _ => None,
        };
        TodayE2eeRefreshOutcome::Refreshed(refresh_err)
    }

    async fn drain_today_obs_updates(
        &self,
        obs: &mut Observation<Observed<DocRawBaseline, DocUpdatesDelta>>,
        ws: &WorkspaceId,
        user_id: &str,
        date: &str,
        e2ee_engine: Option<&Arc<dyn ClientE2eeEngine>>,
    ) -> PortResult<()> {
        while let Ok(Some(ev)) = tokio::time::timeout(Duration::from_millis(50), obs.next()).await {
            match ev {
                Observed::Snapshot(snap) if !snap.bytes.is_empty() => {
                    let bytes = if let Some(e2ee) = e2ee_engine {
                        e2ee.open_inbound_bytes(ws, &snap.bytes).await?
                    } else {
                        snap.bytes
                    };
                    if !bytes.is_empty() {
                        drop(self.apply_remote_update(&ws.0, user_id, date, &bytes)?);
                    }
                }
                Observed::Delta(delta) => {
                    for frame in delta.updates {
                        let bytes = if let Some(e2ee) = e2ee_engine {
                            e2ee.open_inbound_bytes(ws, &frame).await?
                        } else {
                            frame
                        };
                        if !bytes.is_empty() {
                            drop(self.apply_remote_update(&ws.0, user_id, date, &bytes)?);
                        }
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }

    async fn sync_initial_today_room(
        &self,
        obs: &mut Observation<Observed<DocRawBaseline, DocUpdatesDelta>>,
        remote: (&Namespace, Option<&str>),
        ws: &WorkspaceId,
        doc_room: &RoomKey,
        page: (&str, &str),
        e2ee_engine: Option<&Arc<dyn ClientE2eeEngine>>,
    ) -> PortResult<bool> {
        let (ns, remote_id) = remote;
        let (user_id, date) = page;
        let res = tokio::time::timeout(
            Duration::from_millis(1_500),
            ns.sync_rooms(vec![doc_room.clone()], remote_id, true),
        )
        .await;
        if matches!(
            res,
            Ok(Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })))
        ) || ns.is_receive_halted()
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_upgrade_required",
            ));
        }
        if let Ok(Ok(ref report)) = res
            && report.pulled_frames > 0
        {
            self.drain_today_obs_updates(obs, ws, user_id, date, e2ee_engine)
                .await?;
        }
        let encrypted_e2ee = e2ee_engine.filter(|e2ee| {
            matches!(
                e2ee.workspace_security_mode(ws),
                WorkspaceSecurityMode::Encrypted { .. }
            )
        });
        let needs_e2ee_refresh = if let Some(e2ee) = encrypted_e2ee {
            if matches!(
                e2ee.state_v2(ws).await,
                Ok(Some(ref st)) if classify_terminal_e2ee_state_v2(st).is_some()
            ) {
                drop(e2ee.open_inbound_bytes(ws, &[]).await?);
            }
            match &res {
                Ok(Err(ClientError::Rpc(RepoError::ProtectionBlocked { kind, .. }))) => {
                    matches!(
                        kind,
                        ProtectFailureKind::UnknownKey
                            | ProtectFailureKind::MissingProvider
                            | ProtectFailureKind::Unauthorized
                    )
                }
                Ok(Ok(report)) if report.blocked_rooms > 0 => {
                    match ns.remote_status(remote_id).await {
                        Ok(statuses) => is_refreshable_today_protection_block(
                            ws, doc_room, remote_id, &statuses,
                        ),
                        Err(_) => true,
                    }
                }
                Ok(Ok(report)) if report.pulled_frames == 0 => {
                    match ns.remote_status(remote_id).await {
                        Ok(statuses) => is_refreshable_today_protection_block(
                            ws, doc_room, remote_id, &statuses,
                        ),
                        Err(_) => false,
                    }
                }
                _ => false,
            }
        } else {
            false
        };

        if needs_e2ee_refresh && let Some(e2ee) = encrypted_e2ee {
            let retry_allowed = match self
                .try_bounded_e2ee_refresh(ws, e2ee.as_ref(), false)
                .await
            {
                TodayE2eeRefreshOutcome::CooldownSkipped => None,
                TodayE2eeRefreshOutcome::Refreshed(err) => Some(err),
                TodayE2eeRefreshOutcome::PeerRefreshed => Some(None),
            };
            if let Some(refresh_err) = retry_allowed {
                drop(e2ee.open_inbound_bytes(ws, &[]).await?);
                if let Some(err) = refresh_err
                    && err.kind == PortErrorKind::Forbidden
                {
                    return Err(err);
                }
                if ns.is_receive_halted() {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2ee_upgrade_required",
                    ));
                }
                match tokio::time::timeout(
                    Duration::from_millis(1_500),
                    ns.sync_rooms(vec![doc_room.clone()], remote_id, true),
                )
                .await
                {
                    Ok(Err(ClientError::Rpc(RepoError::ReceiveHalted { .. }))) => Err(
                        PortError::new(PortErrorKind::Forbidden, "e2ee_upgrade_required"),
                    ),
                    Ok(Ok(retry_report)) => {
                        self.drain_today_obs_updates(obs, ws, user_id, date, e2ee_engine)
                            .await?;
                        if retry_report.blocked_rooms == 0 && !ns.is_receive_halted() {
                            self.clear_e2ee_refresh_cooldown(&ws.0);
                            Ok(true)
                        } else {
                            Ok(false)
                        }
                    }
                    _ => Ok(false),
                }
            } else {
                Ok(false)
            }
        } else {
            Ok(matches!(res, Ok(Ok(report)) if report.blocked_rooms == 0))
        }
    }

    /// Opens a Today page backed directly by `RepoClient`, reading its initial baseline and
    /// subsequent incremental updates from the same `Observation`, hydrating CRDT state, and
    /// persisting future local commits automatically to `RepoClient`.
    pub async fn open_page_synced(
        self: &Arc<Self>,
        workspace_id: &str,
        user_id: &str,
        date: &str,
    ) -> PortResult<TodayPageSnapshotPayload> {
        self.open_page_synced_with_mode(workspace_id, user_id, date, true)
            .await
    }

    async fn open_page_synced_with_mode(
        self: &Arc<Self>,
        workspace_id: &str,
        user_id: &str,
        date: &str,
        user_opened: bool,
    ) -> PortResult<TodayPageSnapshotPayload> {
        self.start_meta_watcher();
        let parsed_date = parse_today_date(date).ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid_today_date: '{date}'"),
            )
        })?;
        let doc_id = get_today_doc_id(user_id, &parsed_date)?;
        let ws = WorkspaceId(workspace_id.to_string());
        let runtime = self.runtime.read().as_ref().and_then(Weak::upgrade);
        if let Some(rt) = runtime
            && !rt.read_only_offline()
            && rt.effective_remote_id_for(&ws).is_none()
        {
            drop(rt.attach_workspace(&ws, None).await);
        }
        let (ns, handle, e2ee_engine, remote_id) =
            self.resolve_repo_namespace_and_doc(workspace_id, &doc_id)?;

        if let Some(ref e2ee) = e2ee_engine {
            drop(e2ee.open_inbound_bytes(&ws, &[]).await?);
        }

        let mut obs = handle.observe_updates(None);
        let mut pre_deltas = Vec::new();
        let baseline = loop {
            match obs.next().await {
                Some(Observed::Snapshot(snap)) => break snap,
                Some(Observed::Delta(delta)) => pre_deltas.push(delta),
                Some(Observed::Invalidated) => pre_deltas.clear(),
                None => {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        format!("today doc '{doc_id}' observation closed before initial snapshot"),
                    ));
                }
            }
        };

        drop(self.open_page_with_mode(workspace_id, user_id, date, None, user_opened)?);
        let read_only_offline = self
            .runtime
            .read()
            .as_ref()
            .and_then(Weak::upgrade)
            .is_some_and(|rt| rt.read_only_offline());
        let remote_configured = remote_id.is_some() && !read_only_offline;
        drop(self.set_sync_state(
            workspace_id,
            user_id,
            date,
            if remote_configured {
                TodaySyncState::Syncing
            } else {
                TodaySyncState::Offline
            },
        )?);

        let baseline_bytes = if let Some(ref e2ee) = e2ee_engine {
            if baseline.bytes.is_empty() {
                Vec::new()
            } else {
                e2ee.open_inbound_bytes(&ws, &baseline.bytes).await?
            }
        } else {
            baseline.bytes
        };
        if !baseline_bytes.is_empty() {
            drop(self.apply_remote_update(workspace_id, user_id, date, &baseline_bytes)?);
        }
        for delta in pre_deltas {
            for frame in delta.updates {
                let bytes = if let Some(ref e2ee) = e2ee_engine {
                    e2ee.open_inbound_bytes(&ws, &frame).await?
                } else {
                    frame
                };
                if !bytes.is_empty() {
                    drop(self.apply_remote_update(workspace_id, user_id, date, &bytes)?);
                }
            }
        }

        let doc_room = RoomKey::doc(&doc_id);
        let initial_sync_ok = if remote_configured {
            Box::pin(self.sync_initial_today_room(
                &mut obs,
                (&ns, remote_id.as_deref()),
                &ws,
                &doc_room,
                (user_id, date),
                e2ee_engine.as_ref(),
            ))
            .await?
        } else {
            false
        };

        let key = PageKey::new(workspace_id, user_id, parsed_date.as_str());
        let page = self.require_open_page(workspace_id, user_id, date)?;
        let (local_tx, mut local_rx) = mpsc::unbounded_channel::<OutboundMsg>();
        let outbound_tx_handle = local_tx.clone();
        let local_sub = page.doc.subscribe_local_update(Box::new(move |bytes| {
            drop(local_tx.send(OutboundMsg::Update(bytes.to_vec())));
            true
        }));

        let mgr_out = Arc::clone(self);
        let ws_out = ws.clone();
        let uid_out = user_id.to_string();
        let date_out = parsed_date.as_str().to_string();
        let handle_out = handle.clone();
        let e2ee_out = e2ee_engine.clone();
        let outbound_task =
            lody_task_scope::spawn_tracked_named("today.page_outbound", async move {
                while let Some(msg) = local_rx.recv().await {
                    let raw_bytes = match msg {
                        OutboundMsg::Update(b) => b,
                        OutboundMsg::Barrier(tx) => {
                            let _sent = tx.send(());
                            continue;
                        }
                    };
                    if raw_bytes.is_empty() {
                        continue;
                    }
                    let frame = match e2ee_out {
                        Some(ref e2ee) => match e2ee.seal_outbound_bytes(&ws_out, &raw_bytes).await
                        {
                            Ok(b) => b,
                            Err(_) => {
                                drop(mgr_out.set_sync_state(
                                    &ws_out.0,
                                    &uid_out,
                                    &date_out,
                                    TodaySyncState::Offline,
                                ));
                                continue;
                            }
                        },
                        None => raw_bytes,
                    };
                    if handle_out.import_raw(&frame).await.is_err() {
                        drop(mgr_out.set_sync_state(
                            &ws_out.0,
                            &uid_out,
                            &date_out,
                            TodaySyncState::Offline,
                        ));
                    } else if !mgr_out.is_remote_offline_for(&ws_out.0) {
                        drop(mgr_out.set_sync_state(
                            &ws_out.0,
                            &uid_out,
                            &date_out,
                            TodaySyncState::Live,
                        ));
                    }
                }
            });

        let mgr_in = Arc::clone(self);
        let ws_in = ws.clone();
        let uid_in = user_id.to_string();
        let date_in = parsed_date.as_str().to_string();
        let e2ee_st = e2ee_engine.clone();
        let remote_id_st = remote_id.clone();
        let doc_room_st = doc_room.clone();
        let e2ee_in = e2ee_engine;
        let inbound_task = lody_task_scope::spawn_tracked_named("today.page_inbound", async move {
            while let Some(ev) = obs.next().await {
                match ev {
                    Observed::Invalidated => {
                        drop(mgr_in.set_sync_state(
                            &ws_in.0,
                            &uid_in,
                            &date_in,
                            TodaySyncState::Syncing,
                        ));
                    }
                    Observed::Snapshot(snap) => {
                        if snap.bytes.is_empty() {
                            continue;
                        }
                        let bytes = match e2ee_in {
                            Some(ref e2ee) => {
                                match e2ee.open_inbound_bytes(&ws_in, &snap.bytes).await {
                                    Ok(b) => b,
                                    Err(_) => break,
                                }
                            }
                            None => snap.bytes,
                        };
                        drop(mgr_in.apply_remote_update(&ws_in.0, &uid_in, &date_in, &bytes));
                        if !mgr_in.is_remote_offline_for(&ws_in.0) {
                            drop(mgr_in.set_sync_state(
                                &ws_in.0,
                                &uid_in,
                                &date_in,
                                TodaySyncState::Live,
                            ));
                        }
                    }
                    Observed::Delta(delta) => {
                        for frame in delta.updates {
                            let bytes = match e2ee_in {
                                Some(ref e2ee) => {
                                    match e2ee.open_inbound_bytes(&ws_in, &frame).await {
                                        Ok(b) => b,
                                        Err(_) => return,
                                    }
                                }
                                None => frame,
                            };
                            if !bytes.is_empty() {
                                drop(
                                    mgr_in.apply_remote_update(&ws_in.0, &uid_in, &date_in, &bytes),
                                );
                            }
                        }
                        if !mgr_in.is_remote_offline_for(&ws_in.0) {
                            drop(mgr_in.set_sync_state(
                                &ws_in.0,
                                &uid_in,
                                &date_in,
                                TodaySyncState::Live,
                            ));
                        }
                    }
                }
            }
        });

        let status_task = if remote_configured {
            let mgr_st = Arc::clone(self);
            let ws_st = ws.clone();
            let uid_st = user_id.to_string();
            let date_st = parsed_date.as_str().to_string();
            let ns_st = ns.clone();
            Some(lody_task_scope::spawn_tracked_named(
                "today.page_remote_status",
                async move {
                    let Ok(mut status_obs) = ns_st.subscribe_remote_status(None).await else {
                        return;
                    };
                    while let Some(statuses) = status_obs.next().await {
                        let relevant: Vec<_> =
                            statuses.iter().filter(|s| s.namespace == ws_st.0).collect();
                        if relevant.is_empty() {
                            continue;
                        }
                        let disconnected = relevant.iter().any(|s| {
                            s.paused
                                || matches!(
                                    s.health,
                                    RemoteHealthState::AuthRequired
                                        | RemoteHealthState::WriteDenied
                                        | RemoteHealthState::ProtectionBlocked
                                        | RemoteHealthState::Retrying
                                        | RemoteHealthState::Paused
                                )
                        });
                        if disconnected {
                            mgr_st.set_remote_offline_for(&ws_st.0, true);
                            drop(mgr_st.set_sync_state(
                                &ws_st.0,
                                &uid_st,
                                &date_st,
                                TodaySyncState::Offline,
                            ));
                        } else if relevant.iter().all(|s| {
                            matches!(
                                s.health,
                                RemoteHealthState::Current | RemoteHealthState::Idle
                            )
                        }) {
                            mgr_st.set_remote_offline_for(&ws_st.0, false);
                            drop(mgr_st.set_sync_state(
                                &ws_st.0,
                                &uid_st,
                                &date_st,
                                TodaySyncState::Live,
                            ));
                        }
                        if let Some(ref e2ee) = e2ee_st
                            && matches!(
                                e2ee.workspace_security_mode(&ws_st),
                                WorkspaceSecurityMode::Encrypted { .. }
                            )
                            && !ns_st.is_receive_halted()
                            && is_refreshable_today_protection_block(
                                &ws_st,
                                &doc_room_st,
                                remote_id_st.as_deref(),
                                &statuses,
                            )
                            && !matches!(
                                e2ee.state_v2(&ws_st).await,
                                Ok(Some(ref st)) if classify_terminal_e2ee_state_v2(st).is_some()
                            )
                        {
                            let outcome = mgr_st
                                .try_bounded_e2ee_refresh(&ws_st, e2ee.as_ref(), true)
                                .await;
                            if let TodayE2eeRefreshOutcome::Refreshed(refresh_err) = outcome
                                && refresh_err
                                    .as_ref()
                                    .is_none_or(|e| e.kind != PortErrorKind::Forbidden)
                                && e2ee.open_inbound_bytes(&ws_st, &[]).await.is_ok()
                                && !ns_st.is_receive_halted()
                                && let Ok(Ok(report)) = tokio::time::timeout(
                                    Duration::from_millis(1_500),
                                    ns_st.sync_rooms(
                                        vec![doc_room_st.clone()],
                                        remote_id_st.as_deref(),
                                        true,
                                    ),
                                )
                                .await
                                && report.blocked_rooms == 0
                                && !ns_st.is_receive_halted()
                            {
                                mgr_st.clear_e2ee_refresh_cooldown(&ws_st.0);
                            }
                        }
                    }
                },
            ))
        } else {
            None
        };

        if let Ok(mut guard) = self.repo_binding.lock()
            && let Some(binding) = guard.as_mut()
            && let Some(prev) = binding.sync_handles.insert(
                key,
                TodayPageSyncHandle {
                    inbound_task,
                    outbound_task,
                    status_task,
                    local_sub,
                    outbound_tx: outbound_tx_handle,
                },
            )
        {
            prev.stop();
        }

        if !remote_configured {
            self.set_remote_offline_for(workspace_id, true);
            return self.set_sync_state(workspace_id, user_id, date, TodaySyncState::Offline);
        }

        if initial_sync_ok {
            self.set_remote_offline_for(workspace_id, false);
            self.set_sync_state(workspace_id, user_id, date, TodaySyncState::Live)
        } else {
            self.set_remote_offline_for(workspace_id, true);
            self.set_sync_state(workspace_id, user_id, date, TodaySyncState::Offline)
        }
    }

    /// Waits for already-emitted incremental local updates on `date` to flush through
    /// `outbound_task` without re-exporting full CRDT history on every keystroke.
    /// Falls back to [`Self::sync_page`] only when the page has no active `outbound_task`.
    pub async fn flush_page_updates(
        &self,
        workspace_id: &str,
        user_id: &str,
        date: &str,
    ) -> PortResult<()> {
        let parsed_date = parse_today_date(date).ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid_today_date: '{date}'"),
            )
        })?;
        let key = PageKey::new(workspace_id, user_id, parsed_date.as_str());
        let outbound_tx = self.repo_binding.lock().ok().and_then(|g| {
            g.as_ref()
                .and_then(|b| b.sync_handles.get(&key).map(|h| h.outbound_tx.clone()))
        });
        if let Some(tx) = outbound_tx {
            let (ack_tx, ack_rx) = oneshot::channel();
            if tx.send(OutboundMsg::Barrier(ack_tx)).is_ok() {
                drop(ack_rx.await);
                if !self.is_remote_offline_for(workspace_id)
                    && let Ok(doc_id) = get_today_doc_id(user_id, &parsed_date)
                    && let Ok((ns, _h, _e2ee, remote_id)) =
                        self.resolve_repo_namespace_and_doc(workspace_id, &doc_id)
                    && remote_id.is_some()
                {
                    drop(
                        tokio::time::timeout(
                            Duration::from_secs(2),
                            ns.sync_rooms(vec![RoomKey::doc(&doc_id)], remote_id.as_deref(), false),
                        )
                        .await,
                    );
                }
                return Ok(());
            }
        }
        drop(self.sync_page(workspace_id, user_id, date).await?);
        Ok(())
    }

    /// Flushes local page updates directly to the attached `RepoClient` handle.
    pub async fn sync_page(
        &self,
        workspace_id: &str,
        user_id: &str,
        date: &str,
    ) -> PortResult<TodayPageSnapshotPayload> {
        let page = self.require_open_page(workspace_id, user_id, date)?;
        let (_ns, handle, e2ee_engine, _remote_id) =
            self.resolve_repo_namespace_and_doc(workspace_id, &page.doc_id)?;
        let updates = self.export_all_updates_bytes(workspace_id, user_id, date)?;
        let frame = if let Some(ref e2ee) = e2ee_engine {
            e2ee.seal_outbound_bytes(&WorkspaceId(workspace_id.to_string()), &updates)
                .await?
        } else {
            updates
        };
        if !frame.is_empty() {
            handle.import_raw(&frame).await.map_err(map_client_err)?;
        }
        let target_state = if self.is_remote_offline_for(workspace_id) {
            TodaySyncState::Offline
        } else {
            TodaySyncState::Live
        };
        self.set_sync_state(workspace_id, user_id, date, target_state)
    }

    /// Synced variant of [`Self::append_session`] that hydrates an existing persisted page from
    /// `RepoClient`, appends the session mention node, and flushes updates back before closing.
    pub async fn append_session_synced(
        self: &Arc<Self>,
        workspace_id: &str,
        user_id: &str,
        date: &str,
        session_id: &str,
        cached_snapshot_base64: Option<&str>,
    ) -> PortResult<TodayAppendSessionResult> {
        validate_non_empty(workspace_id, "workspace_id")?;
        validate_non_empty(user_id, "user_id")?;
        validate_non_empty(session_id, "session_id")?;
        let parsed_date = parse_today_date(date).ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid_today_date: '{date}'"),
            )
        })?;
        let key = PageKey::new(workspace_id, user_id, parsed_date.as_str());
        if self.get_open_page(&key)?.is_none() {
            if let Some(b64) = cached_snapshot_base64
                && !b64.is_empty()
            {
                drop(self.open_page_with_mode(workspace_id, user_id, date, Some(b64), false)?);
            }
            drop(
                self.open_page_synced_with_mode(workspace_id, user_id, date, false)
                    .await?,
            );
        }
        let page_ref = self.require_open_page(workspace_id, user_id, date)?;
        if let Ok(mut meta) = page_ref.meta.lock() {
            meta.background_holds = meta.background_holds.saturating_add(1);
        }

        let op_result = async {
            let result = self.append_session(workspace_id, user_id, date, session_id, None)?;
            self.flush_page_updates(workspace_id, user_id, date).await?;
            Ok::<TodayAppendSessionResult, PortError>(result)
        }
        .await;

        let should_close = if let Ok(mut meta) = page_ref.meta.lock() {
            meta.background_holds = meta.background_holds.saturating_sub(1);
            !meta.user_opened && meta.background_holds == 0
        } else {
            false
        };
        if should_close {
            drop(self.close_page(workspace_id, user_id, date));
        }
        op_result
    }
}

impl Drop for TodayManager {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.repo_binding.lock()
            && let Some(mut binding) = guard.take()
        {
            if let Some(mw) = binding.meta_watcher_task.take() {
                mw.abort();
            }
            for (_, sync_handle) in binding.sync_handles {
                sync_handle.stop();
            }
        }
        if let Ok(mut guard) = self.pages.lock() {
            for (_, page) in guard.drain() {
                page.dispose();
            }
        }
    }
}

struct CommandGuard {
    pages: Vec<Arc<OpenTodayPage>>,
}

impl CommandGuard {
    fn enter(pages: &[Arc<OpenTodayPage>]) -> Self {
        for p in pages {
            if let Ok(mut guard) = p.meta.lock() {
                guard.in_command = true;
            }
        }
        Self {
            pages: pages.to_vec(),
        }
    }
}

impl Drop for CommandGuard {
    fn drop(&mut self) {
        for p in &self.pages {
            if let Ok(mut guard) = p.meta.lock() {
                guard.in_command = false;
            }
        }
    }
}

fn validate_non_empty(value: &str, name: &str) -> PortResult<()> {
    if value.trim().is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{name} must not be empty"),
        ));
    }
    Ok(())
}

fn apply_minimal_rich_text_edit(
    undo: &TodayPageUndo,
    outline: &TodayOutline,
    node_id: &str,
    next_rich: &TodayRichText,
) -> PortResult<bool> {
    let Some(loro_text) = outline.get_text(node_id) else {
        return Ok(false);
    };
    let old_rich = read_today_text(&loro_text);
    let Some((prefix, delete_count, insert_end)) = diff_minimal_rich_text(&old_rich, next_rich)
    else {
        return Ok(false);
    };
    undo.edit_text(&loro_text, |text| {
        if delete_count > 0 {
            text.delete_utf16(prefix, delete_count).map_err(|err| {
                PortError::new(PortErrorKind::Internal, format!("loro delete_utf16: {err}"))
            })?;
        }
        if insert_end > prefix {
            let chunk = slice_today_rich(next_rich, prefix, Some(insert_end));
            insert_today_rich(text, prefix, &chunk)?;
        }
        Ok(())
    })?;
    Ok(true)
}

fn build_paste_position(
    kind: TodayPasteKind,
    node_id: Option<String>,
    offset: Option<usize>,
) -> PortResult<TodayPastePosition> {
    match kind {
        TodayPasteKind::PageStart => Ok(TodayPastePosition::PageStart),
        TodayPasteKind::PageEnd => Ok(TodayPastePosition::PageEnd),
        TodayPasteKind::After => {
            let nid = node_id.ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "invalid_paste_position")
            })?;
            Ok(TodayPastePosition::After { node_id: nid })
        }
        TodayPasteKind::Text => {
            let nid = node_id.ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "invalid_paste_position")
            })?;
            Ok(TodayPastePosition::Text {
                node_id: nid,
                offset: offset.unwrap_or(0),
            })
        }
    }
}

fn build_descendant_counts(outline: &TodayOutline) -> HashMap<String, usize> {
    let mut counts = HashMap::new();
    fn count_of(outline: &TodayOutline, id: &str, counts: &mut HashMap<String, usize>) -> usize {
        if let Some(&existing) = counts.get(id) {
            return existing;
        }
        let mut total = 0usize;
        for child in outline.child_ids(Some(id)) {
            total = total
                .saturating_add(1)
                .saturating_add(count_of(outline, &child, counts));
        }
        counts.insert(id.to_string(), total);
        total
    }
    for root in outline.child_ids(None) {
        count_of(outline, &root, &mut counts);
    }
    counts
}

fn to_contract_rows(rows: &[TodayNodeView], counts: &HashMap<String, usize>) -> Vec<TodayRow> {
    rows.iter()
        .map(|row| TodayRow {
            id: row.id.clone(),
            parent_id: row.parent_id.clone(),
            depth: row.depth,
            text: row.text.clone(),
            mentions: row.mentions.clone(),
            collapsed: row.collapsed,
            has_children: row.has_children,
            descendant_count: counts.get(&row.id).copied().unwrap_or(0),
            todo: row.todo,
            block: row.block.clone(),
            image: row.image.clone(),
        })
        .collect()
}

fn page_sync_and_revision(page: &OpenTodayPage) -> PortResult<(TodaySyncState, u64)> {
    let guard = page
        .meta
        .lock()
        .map_err(|_| PortError::new(PortErrorKind::Internal, "today page meta lock poisoned"))?;
    Ok((guard.sync_state, guard.revision))
}

fn build_snapshot_payload(
    page: &OpenTodayPage,
    include_snapshot_bytes: bool,
) -> PortResult<TodayPageSnapshotPayload> {
    let snap = page.outline.get_snapshot();
    let counts = build_descendant_counts(&page.outline);
    let (focus_intent, sync_state, revision) = {
        let mut guard = page.meta.lock().map_err(|_| {
            PortError::new(PortErrorKind::Internal, "today page meta lock poisoned")
        })?;
        (
            guard.last_focus_intent.take().map(Into::into),
            guard.sync_state,
            guard.revision,
        )
    };
    let snapshot_base64 = if include_snapshot_bytes {
        let exported = page.doc.export(ExportMode::Snapshot).map_err(|err| {
            PortError::new(PortErrorKind::Internal, format!("loro export: {err}"))
        })?;
        Some(BASE64_STANDARD.encode(&exported))
    } else {
        None
    };

    Ok(TodayPageSnapshotPayload {
        workspace_id: page.key.workspace_id.clone(),
        user_id: page.key.user_id.clone(),
        date: page.key.date.clone(),
        visible: to_contract_rows(&snap.visible, &counts),
        is_empty: snap.is_empty,
        can_undo: page.undo.can_undo(),
        can_redo: page.undo.can_redo(),
        sync_state,
        revision,
        focus_intent,
        snapshot_base64,
    })
}

fn emit_to_listeners(
    listeners: &Arc<Mutex<(u64, HashMap<u64, TodayEventCallback>)>>,
    event: TodayEvent,
) {
    let callbacks: Vec<TodayEventCallback> = listeners
        .lock()
        .map(|guard| guard.1.values().cloned().collect())
        .unwrap_or_default();
    for cb in callbacks {
        cb(event.clone());
    }
}

fn register_page_and_emit(
    page: &OpenTodayPage,
    meta_port: &Arc<dyn TodayMetaPort>,
    listeners: &Arc<Mutex<(u64, HashMap<u64, TodayEventCallback>)>>,
) {
    match meta_port.register_date(&page.key.workspace_id, &page.key.user_id, &page.date) {
        Ok(newly_registered) => {
            if let Ok(mut guard) = page.meta.lock() {
                guard.registered_in_meta = true;
            }
            if newly_registered {
                let dates = meta_port
                    .list_dates(&page.key.workspace_id, &page.key.user_id)
                    .into_iter()
                    .map(TodayDate::into_string)
                    .collect();
                emit_to_listeners(
                    listeners,
                    TodayEvent::TodayDatesChanged(TodayDatesChangedEvent {
                        workspace_id: page.key.workspace_id.clone(),
                        user_id: page.key.user_id.clone(),
                        dates,
                    }),
                );
            }
        }
        Err(err) => {
            tracing::warn!(error = %err, doc_id = %page.doc_id, "failed to register Today date");
        }
    }
}

#[cfg(test)]
#[path = "manager_tests.rs"]
mod tests;
