use crate::today::outline::TodayOutline;
use crate::today::rich_text::utf16_to_unicode_pos;
use crate::today::types::{
    FocusIntent, FocusOffset, TODAY_OUTLINE_EDIT_ORIGIN, TODAY_OUTLINE_TREE,
    TODAY_TYPING_GROUP_IDLE_MS, TodayMoveTarget, TodaySelection,
};
use lody_ports::{ClockPort, MonotonicMs, PortError, PortErrorKind, PortResult};
use loro::cursor::{PosType, Side};
use loro::{
    CommitOptions, Container, ContainerID, ContainerTrait, LoroDoc, LoroText, LoroValue, TreeID,
    UndoItemMeta, UndoManager, ValueOrContainer,
};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

pub type RestoreListener = Arc<dyn Fn(Option<FocusIntent>) + Send + Sync>;

/// Opaque checkpoint of a document's `oplog_frontiers` for linked cross-day undo.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TodayUndoCheckpoint(String);

struct UndoInnerState {
    manager: UndoManager,
    group_text: Option<ContainerID>,
    last_edit_at: Option<MonotonicMs>,
}

/// Per-page undo manager matching `createTodayPageUndo` (`today-outline.ts`) with [`ClockPort`] injection.
pub struct TodayPageUndo {
    doc: LoroDoc,
    origin: String,
    clock: Arc<dyn ClockPort>,
    idle_ms: u64,
    selection: Arc<Mutex<Option<TodaySelection>>>,
    listeners: Arc<Mutex<(u64, HashMap<u64, RestoreListener>)>>,
    inner: Mutex<UndoInnerState>,
}

impl TodayPageUndo {
    /// Creates a [`TodayPageUndo`] with the default `"today:edit"` origin and 1000 ms idle window.
    pub fn new(doc: LoroDoc, clock: Arc<dyn ClockPort>) -> Self {
        Self::with_options(
            doc,
            clock,
            TODAY_OUTLINE_EDIT_ORIGIN,
            TODAY_TYPING_GROUP_IDLE_MS,
        )
    }

    /// Creates a [`TodayPageUndo`] with custom commit origin and typing-group idle timeout.
    pub fn with_options(
        doc: LoroDoc,
        clock: Arc<dyn ClockPort>,
        origin: impl Into<String>,
        idle_ms: u64,
    ) -> Self {
        let selection = Arc::new(Mutex::new(None));
        let listeners = Arc::new(Mutex::new((1u64, HashMap::new())));
        let manager = build_undo_manager(&doc, &selection, &listeners);
        Self {
            doc,
            origin: origin.into(),
            clock,
            idle_ms,
            selection,
            listeners,
            inner: Mutex::new(UndoInnerState {
                manager,
                group_text: None,
                last_edit_at: None,
            }),
        }
    }

    /// Records the selection that the next pushed undo step should restore.
    pub fn set_selection(&self, next: Option<TodaySelection>) {
        if let Ok(mut guard) = self.selection.lock() {
            *guard = next;
        }
    }

    /// Applies a typing edit; consecutive edits to one node share a step until idle or switch.
    pub fn edit_text<F>(&self, text: &LoroText, apply: F) -> PortResult<()>
    where
        F: FnOnce(&LoroText) -> PortResult<()>,
    {
        let now = self.clock.now_monotonic_ms();
        {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| PortError::new(PortErrorKind::Internal, "undo state lock poisoned"))?;
            if let Some(last) = guard.last_edit_at
                && now.elapsed_since(last) >= self.idle_ms
            {
                end_group_locked(&mut guard);
            }
            if let Some(ref current_cid) = guard.group_text
                && current_cid != &text.id()
            {
                end_group_locked(&mut guard);
            }
            if guard.group_text.is_none()
                && start_group_locked(&self.doc, &self.selection, &self.listeners, &mut guard)
            {
                guard.group_text = Some(text.id());
            }
        }

        apply(text)?;
        self.doc
            .commit_with(CommitOptions::new().origin(&self.origin));

        if let Ok(mut guard) = self.inner.lock() {
            guard.last_edit_at = Some(self.clock.now_monotonic_ms());
        }
        Ok(())
    }

    /// Closes any active typing group and runs a structural operation as its own undo step.
    pub fn structural<T, F>(&self, operation: F) -> T
    where
        F: FnOnce() -> T,
    {
        self.end_group();
        operation()
    }

    /// Closes the active typing group, if any.
    pub fn end_group(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            end_group_locked(&mut guard);
        }
    }

    fn flush_idle_if_expired(&self) {
        let now = self.clock.now_monotonic_ms();
        if let Ok(mut guard) = self.inner.lock()
            && let Some(last) = guard.last_edit_at
            && now.elapsed_since(last) >= self.idle_ms
        {
            end_group_locked(&mut guard);
        }
    }

    /// Undoes the last recorded step, returning whether any local operations were generated.
    pub fn undo(&self) -> PortResult<bool> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| PortError::new(PortErrorKind::Internal, "undo state lock poisoned"))?;
        end_group_locked(&mut guard);
        guard
            .manager
            .undo()
            .map_err(|err| PortError::new(PortErrorKind::Internal, format!("loro undo: {err}")))
    }

    /// Redoes the last undone step, returning whether any local operations were generated.
    pub fn redo(&self) -> PortResult<bool> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| PortError::new(PortErrorKind::Internal, "undo state lock poisoned"))?;
        end_group_locked(&mut guard);
        guard
            .manager
            .redo()
            .map_err(|err| PortError::new(PortErrorKind::Internal, format!("loro redo: {err}")))
    }

    pub fn can_undo(&self) -> bool {
        self.flush_idle_if_expired();
        self.inner
            .lock()
            .map(|guard| guard.manager.can_undo())
            .unwrap_or(false)
    }

    pub fn can_redo(&self) -> bool {
        self.flush_idle_if_expired();
        self.inner
            .lock()
            .map(|guard| guard.manager.can_redo())
            .unwrap_or(false)
    }

    pub fn clear(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            end_group_locked(&mut guard);
            guard.manager.clear();
        }
    }

    /// Registers a listener invoked whenever an undo/redo step pops its saved selection.
    pub fn on_restore(&self, listener: RestoreListener) -> u64 {
        let Ok(mut guard) = self.listeners.lock() else {
            return 0;
        };
        let id = guard.0;
        guard.0 = guard.0.saturating_add(1);
        guard.1.insert(id, listener);
        id
    }

    pub fn remove_restore_listener(&self, id: u64) {
        if let Ok(mut guard) = self.listeners.lock() {
            guard.1.remove(&id);
        }
    }

    /// Returns a deterministic version signature of the page's current `oplog_frontiers`.
    pub fn checkpoint(&self) -> TodayUndoCheckpoint {
        let mut pairs: Vec<String> = self
            .doc
            .oplog_frontiers()
            .iter()
            .map(|id| format!("{}:{}", id.peer, id.counter))
            .collect();
        pairs.sort();
        let encoded = serde_json::to_string(&pairs).unwrap_or_default();
        TodayUndoCheckpoint(encoded)
    }

    pub fn is_at(&self, checkpoint: &TodayUndoCheckpoint) -> bool {
        &self.checkpoint() == checkpoint
    }

    pub fn dispose(&self) {
        self.end_group();
        if let Ok(mut guard) = self.listeners.lock() {
            guard.1.clear();
        }
    }
}

fn end_group_locked(guard: &mut UndoInnerState) {
    guard.last_edit_at = None;
    if guard.group_text.take().is_some() {
        guard.manager.group_end();
    }
}

fn start_group_locked(
    doc: &LoroDoc,
    selection: &Arc<Mutex<Option<TodaySelection>>>,
    listeners: &Arc<Mutex<(u64, HashMap<u64, RestoreListener>)>>,
    guard: &mut UndoInnerState,
) -> bool {
    if guard.manager.group_start().is_ok() {
        return true;
    }
    if doc.is_detached() {
        return false;
    }
    guard.manager.group_end();
    if guard.manager.group_start().is_ok() {
        return true;
    }
    guard.last_edit_at = None;
    guard.group_text = None;
    guard.manager = build_undo_manager(doc, selection, listeners);
    guard.manager.group_start().is_ok()
}

fn node_text_in_doc(doc: &LoroDoc, node_id: &str) -> Option<LoroText> {
    let tid = TreeID::try_from(node_id).ok()?;
    let tree = doc.get_tree(TODAY_OUTLINE_TREE);
    if !matches!(tree.is_node_deleted(&tid), Ok(false)) {
        return None;
    }
    let meta = tree.get_meta(tid).ok()?;
    match meta.get("text")? {
        ValueOrContainer::Container(Container::Text(text)) => Some(text),
        _ => None,
    }
}

fn build_undo_manager(
    doc: &LoroDoc,
    selection: &Arc<Mutex<Option<TodaySelection>>>,
    listeners: &Arc<Mutex<(u64, HashMap<u64, RestoreListener>)>>,
) -> UndoManager {
    let mut manager = UndoManager::new(doc);
    manager.set_merge_interval(0);
    manager.set_max_undo_steps(100);
    manager.add_exclude_origin_prefix("sys:");

    let doc_for_push = doc.clone();
    let sel_for_push = Arc::clone(selection);
    manager.set_on_push(Some(Box::new(move |_kind, _span, _event| {
        let mut meta = UndoItemMeta::new();
        let current = sel_for_push.lock().ok().and_then(|g| g.clone());
        match current {
            None => {
                meta.set_value(LoroValue::Null);
            }
            Some(TodaySelection::BlockSelect { node_ids }) => {
                let list: Vec<LoroValue> = node_ids.into_iter().map(LoroValue::from).collect();
                let mut map: HashMap<String, LoroValue> = HashMap::new();
                map.insert("blockSelect".to_string(), LoroValue::from(list));
                meta.set_value(LoroValue::from(map));
            }
            Some(TodaySelection::Caret { node_id, focus, .. }) => {
                let mut map: HashMap<String, LoroValue> = HashMap::new();
                map.insert("nodeId".to_string(), LoroValue::from(node_id.as_str()));
                meta.set_value(LoroValue::from(map));
                if let Some(text) = node_text_in_doc(&doc_for_push, &node_id) {
                    let unicode_pos = text
                        .convert_pos(focus, PosType::Utf16, PosType::Unicode)
                        .unwrap_or_else(|| {
                            let s = text.to_string();
                            utf16_to_unicode_pos(&s, focus)
                        });
                    if let Some(cursor) = text.get_cursor(unicode_pos, Side::Middle) {
                        meta.add_cursor(&cursor);
                    }
                }
            }
        }
        meta
    })));

    let doc_for_pop = doc.clone();
    let listeners_for_pop = Arc::clone(listeners);
    manager.set_on_pop(Some(Box::new(move |_kind, _span, item_meta| {
        let intent = restored_intent(&doc_for_pop, &item_meta);
        let callbacks: Vec<RestoreListener> = listeners_for_pop
            .lock()
            .map(|guard| guard.1.values().cloned().collect())
            .unwrap_or_default();
        for cb in callbacks {
            cb(intent.clone());
        }
    })));

    manager
}

fn restored_intent(doc: &LoroDoc, item_meta: &UndoItemMeta) -> Option<FocusIntent> {
    let map = item_meta.value.as_map()?;
    if let Some(block_val) = map.get("blockSelect")
        && let Some(list) = block_val.as_list()
    {
        let node_ids: Vec<String> = list
            .iter()
            .filter_map(|v| v.as_string().map(|s| s.to_string()))
            .collect();
        return Some(FocusIntent::BlockSelect { node_ids });
    }
    let node_id = map.get("nodeId")?.as_string()?.to_string();
    let offset = item_meta
        .cursors
        .first()
        .and_then(|c| doc.get_cursor_pos(&c.cursor).ok())
        .map(|pos| {
            let unicode_offset = pos.current.pos;
            node_text_in_doc(doc, &node_id)
                .and_then(|text| text.convert_pos(unicode_offset, PosType::Unicode, PosType::Utf16))
                .unwrap_or(unicode_offset)
        });
    Some(FocusIntent::Caret {
        node_id,
        offset: match offset {
            Some(pos) => FocusOffset::Index(pos),
            None => FocusOffset::End,
        },
    })
}

/// Pair of outline + undo manager representing a Today page for cross-day moves.
pub trait TodayMovablePage {
    fn outline(&self) -> &TodayOutline;
    fn undo(&self) -> &TodayPageUndo;
}

impl TodayMovablePage for (&TodayOutline, &TodayPageUndo) {
    fn outline(&self) -> &TodayOutline {
        self.0
    }

    fn undo(&self) -> &TodayPageUndo {
        self.1
    }
}

/// Options for [`move_today_nodes_between_pages`].
#[derive(Clone, Copy, Default)]
pub struct MoveBetweenPagesOptions<'a> {
    pub within: Option<&'a str>,
    pub expand_parent: bool,
    /// The target page's `lody://today` link of a node id; when set, the source page records
    /// a redirect for every moved node (contract §2) in the deletion's commit.
    pub node_link: Option<&'a dyn Fn(&str) -> String>,
}

/// Moves subtrees from `source` to `target` at `at`, recording one undo step per page.
pub fn move_today_nodes_between_pages<S, T>(
    source: &S,
    ids: &[String],
    target: &T,
    at: &TodayMoveTarget,
    options: MoveBetweenPagesOptions<'_>,
) -> PortResult<Vec<String>>
where
    S: TodayMovablePage + ?Sized,
    T: TodayMovablePage + ?Sized,
{
    let fragments = source.outline().extract(ids);
    // `extract` returns empty if `ids` is empty or any ID is missing, and deduplicates
    // duplicates/descendants covered by a selected ancestor in `ids`.
    if fragments.is_empty() {
        return Ok(Vec::new());
    }
    if let Some(ref pid) = at.parent_id
        && target.outline().get_node(pid).is_none()
    {
        return Ok(Vec::new());
    }
    target.undo().set_selection(None);
    let moved = target.undo().structural(|| -> PortResult<Vec<String>> {
        if options.expand_parent
            && let Some(ref pid) = at.parent_id
        {
            target.outline().set_collapsed(pid, false)?;
        }
        target.outline().insert_fragments(at, &fragments)
    })?;
    if moved.is_empty() {
        return Ok(Vec::new());
    }
    let redirects: HashMap<String, String> = match options.node_link {
        Some(link) => pair_moved_nodes(source.outline(), ids, target.outline(), &moved)
            .into_iter()
            .map(|(from, to)| (from, link(&to)))
            .collect(),
        None => HashMap::new(),
    };
    source.undo().structural(|| {
        source
            .outline()
            .delete_nodes_with_redirects(ids, options.within, &redirects)
    })?;
    Ok(moved)
}

/// Old id → new id for every node of the moved subtrees, matched by position.
fn pair_moved_nodes(
    source: &TodayOutline,
    source_ids: &[String],
    target: &TodayOutline,
    target_ids: &[String],
) -> Vec<(String, String)> {
    fn visit(
        source: &TodayOutline,
        target: &TodayOutline,
        from: &str,
        to: &str,
        out: &mut Vec<(String, String)>,
    ) {
        out.push((from.to_string(), to.to_string()));
        let to_kids = target.child_ids(Some(to));
        for (index, child) in source.child_ids(Some(from)).iter().enumerate() {
            if let Some(to_child) = to_kids.get(index) {
                visit(source, target, child, to_child, out);
            }
        }
    }
    let mut out = Vec::new();
    for (from, to) in source_ids.iter().zip(target_ids) {
        visit(source, target, from, to, &mut out);
    }
    out
}

/// Direction for [`TodayLinkedHistory::step`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkedStepDirection {
    Undo,
    Redo,
}

#[derive(Debug, Clone)]
struct LinkedMoveRecord<K> {
    source: K,
    target: K,
    source_at: TodayUndoCheckpoint,
    target_at: TodayUndoCheckpoint,
    undone: bool,
}

/// Joins the two undo steps of the last cross-day move so one undo/redo on either page steps both.
#[derive(Debug, Clone)]
pub struct TodayLinkedHistory<K> {
    link: Option<LinkedMoveRecord<K>>,
}

impl<K> Default for TodayLinkedHistory<K> {
    fn default() -> Self {
        Self { link: None }
    }
}

impl<K: Eq + Clone> TodayLinkedHistory<K> {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn record(
        &mut self,
        source: K,
        source_undo: &TodayPageUndo,
        target: K,
        target_undo: &TodayPageUndo,
    ) {
        self.link = Some(LinkedMoveRecord {
            source,
            target,
            source_at: source_undo.checkpoint(),
            target_at: target_undo.checkpoint(),
            undone: false,
        });
    }

    /// Returns `true` if `page` is the source half of the active linked move.
    pub fn is_source(&self, page: &K) -> bool {
        self.link.as_ref().is_some_and(|link| page == &link.source)
    }

    /// Returns the partner page key if `page` is one half of the active linked move.
    pub fn partner(&self, page: &K) -> Option<K> {
        let link = self.link.as_ref()?;
        if page == &link.source {
            Some(link.target.clone())
        } else if page == &link.target {
            Some(link.source.clone())
        } else {
            None
        }
    }

    /// Undoes or redoes the joined cross-day move if neither page changed since the move.
    /// Returns the page key where focus now belongs, or `None` when `page` should step alone.
    pub fn step(
        &mut self,
        page: &K,
        direction: LinkedStepDirection,
        source_undo: &TodayPageUndo,
        target_undo: &TodayPageUndo,
    ) -> PortResult<Option<K>> {
        let Some(ref link) = self.link else {
            return Ok(None);
        };
        if page != &link.source && page != &link.target {
            return Ok(None);
        }
        if !source_undo.is_at(&link.source_at) || !target_undo.is_at(&link.target_at) {
            self.link = None;
            return Ok(None);
        }
        if link.undone != (direction == LinkedStepDirection::Redo) {
            return Ok(None);
        }

        let source = link.source.clone();
        let target = link.target.clone();
        match direction {
            LinkedStepDirection::Undo => {
                target_undo.undo()?;
                source_undo.undo()?;
            }
            LinkedStepDirection::Redo => {
                source_undo.redo()?;
                target_undo.redo()?;
            }
        }

        let focus_page = match direction {
            LinkedStepDirection::Undo => source.clone(),
            LinkedStepDirection::Redo => target.clone(),
        };
        self.link = Some(LinkedMoveRecord {
            source,
            target,
            source_at: source_undo.checkpoint(),
            target_at: target_undo.checkpoint(),
            undone: direction == LinkedStepDirection::Undo,
        });
        Ok(Some(focus_page))
    }

    pub fn clear(&mut self) {
        self.link = None;
    }
}
