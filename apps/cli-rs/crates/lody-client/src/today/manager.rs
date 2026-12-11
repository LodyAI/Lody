use crate::today::outline::TodayOutline;
use crate::today::rich_text::{
    configure_today_text_styles, diff_minimal_rich_text, hydrate_session_links_in_fragments,
    insert_today_rich, parse_today_paste_text, read_today_text, serialize_fragments_to_markdown,
    slice_today_rich,
};
use crate::today::types::{
    FocusIntent, MAX_TODAY_DOC_BYTES, TodayAppendSessionResult, TodayBreadcrumb, TodayCommand,
    TodayCommandResult, TodayDate, TodayDatesChangedEvent, TodayEvent, TodayExtractResult,
    TodayFragment, TodayListDatesResult, TodayMentionTarget, TodayMoveTarget, TodayNodeView,
    TodayPageSnapshotPayload, TodayPasteKind, TodayPastePosition, TodayRichText, TodayRow,
    TodaySelection, TodaySubtreePayload, TodaySyncState, get_loro_today_stream_id,
    get_today_doc_id, parse_today_date,
};
use crate::today::undo::{
    LinkedStepDirection, MoveBetweenPagesOptions, TodayLinkedHistory, TodayMovablePage,
    TodayPageUndo, move_today_nodes_between_pages,
};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_ports::{ClockPort, PortError, PortErrorKind, PortResult};
use lody_telemetry::tracing;
use loro::{ExportMode, LoroDoc};
use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex};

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

/// High-level Today manager mirroring the 8 commands + 2 events of `runtime/today.ts`.
pub struct TodayManager {
    clock: Arc<dyn ClockPort>,
    meta_port: Arc<dyn TodayMetaPort>,
    title_resolver: Arc<dyn TodayTitleResolverPort>,
    pages: Mutex<HashMap<PageKey, Arc<OpenTodayPage>>>,
    linked: Mutex<TodayLinkedHistory<PageKey>>,
    listeners: Arc<Mutex<(u64, HashMap<u64, TodayEventCallback>)>>,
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
        }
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
            return build_snapshot_payload(&existing, false);
        }

        let doc = LoroDoc::new();
        configure_today_text_styles(&doc);
        if let Some(b64) = cached_snapshot_base64
            && !b64.is_empty()
            && let Ok(bytes) = BASE64_STANDARD.decode(b64)
            && !bytes.is_empty()
            && bytes.len() <= MAX_TODAY_DOC_BYTES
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
                        let parsed = parse_today_paste_text(&text);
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
            if let Some(ref other) = other_page
                && let Ok(mut meta) = other.meta.lock()
            {
                meta.revision = meta.revision.saturating_add(1);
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
        if include_ancestors && ids.len() == 1 && fragments.len() == 1 {
            let target = page.outline.get_node(&ids[0]);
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
                let mut wrapped = fragments[0].clone();
                for anc in ancestors {
                    wrapped = TodayFragment {
                        text: anc.text,
                        mentions: anc.mentions,
                        collapsed: None,
                        todo: anc.todo,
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
        let snapshot_base64 =
            (exported.len() <= MAX_TODAY_DOC_BYTES).then(|| BASE64_STANDARD.encode(&exported));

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
}

impl Drop for TodayManager {
    fn drop(&mut self) {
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
        (exported.len() <= MAX_TODAY_DOC_BYTES).then(|| BASE64_STANDARD.encode(&exported))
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
