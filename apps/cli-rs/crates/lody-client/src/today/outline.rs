use crate::today::rich_text::{
    configure_today_text_styles, insert_today_rich, mention_rich, read_today_text, same_today_rich,
    slice_today_rich, utf16_len,
};
use crate::today::types::{
    FocusIntent, FocusOffset, TODAY_FRACTIONAL_INDEX_JITTER, TODAY_OUTLINE_EDIT_ORIGIN,
    TODAY_OUTLINE_FOLD_ORIGIN, TODAY_OUTLINE_TREE, TodayFragment, TodayMentionTarget,
    TodayMoveTarget, TodayNodeView, TodayPageSnapshot, TodayPastePosition, TodayRichText,
    TodayTodoState, next_today_todo_state,
};
use lody_core::today::{
    TODAY_REDIRECTS_MAP, TODAY_TABLE_KEY, TodayImageRef, TodayNodeBlock, TodayTable,
    TodayTableEdit, create_today_table_structure, edit_today_table, parse_today_table,
    read_today_image_ref, read_today_node_block, read_today_table_structure, serialize_today_table,
};
use lody_ports::{PortError, PortErrorKind, PortResult};
use loro::event::Diff;
use loro::{
    CommitOptions, Container, ContainerID, ContainerTrait, EventTriggerKind, LoroDoc, LoroMap,
    LoroText, LoroTree, LoroValue, Subscription, TreeExternalDiff, TreeID, TreeParentId,
    ValueOrContainer,
};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone, PartialEq, Eq)]
struct NodeAttrs {
    collapsed: bool,
    todo: Option<TodayTodoState>,
    block: Option<TodayNodeBlock>,
    image: Option<TodayImageRef>,
}

#[derive(Debug, Clone)]
struct CachedSubtree {
    from_layout_id: u64,
    from_snapshot_revision: u64,
    hidden_text_revision: u64,
    subtree: TodayPageSnapshot,
}

pub type ViewChangeListener = Arc<dyn Fn() + Send + Sync>;

struct OutlineCacheState {
    view_folds: HashMap<TreeID, bool>,
    rich_cache: HashMap<TreeID, TodayRichText>,
    text_owner: HashMap<ContainerID, TreeID>,
    attr_cache: HashMap<TreeID, NodeAttrs>,
    data_owner: HashMap<ContainerID, TreeID>,
    kids: HashMap<Option<TreeID>, Vec<TreeID>>,
    mirror_broken: bool,
    structure_dirty: bool,
    dirty_text: HashSet<TreeID>,
    hidden_text_revision: u64,
    snapshot_revision: u64,
    next_layout_id: u64,
    cached_snapshot: Option<TodayPageSnapshot>,
    index_by_id: HashMap<TreeID, usize>,
    view_by_id: HashMap<TreeID, TodayNodeView>,
    subtree_cache: HashMap<TreeID, CachedSubtree>,
    view_listeners: HashMap<u64, ViewChangeListener>,
    next_listener_id: u64,
}

impl OutlineCacheState {
    fn new() -> Self {
        Self {
            view_folds: HashMap::new(),
            rich_cache: HashMap::new(),
            text_owner: HashMap::new(),
            attr_cache: HashMap::new(),
            data_owner: HashMap::new(),
            kids: HashMap::new(),
            mirror_broken: true,
            structure_dirty: true,
            dirty_text: HashSet::new(),
            hidden_text_revision: 0,
            snapshot_revision: 0,
            next_layout_id: 1,
            cached_snapshot: None,
            index_by_id: HashMap::new(),
            view_by_id: HashMap::new(),
            subtree_cache: HashMap::new(),
            view_listeners: HashMap::new(),
            next_listener_id: 1,
        }
    }

    fn alloc_layout_id(&mut self) -> u64 {
        let id = self.next_layout_id;
        self.next_layout_id = self.next_layout_id.saturating_add(1);
        id
    }

    fn detach(&mut self, target: TreeID, parent: Option<TreeID>, index: usize) {
        let list = self.kids.entry(parent).or_default();
        let pos = if list.get(index).copied() == Some(target) {
            Some(index)
        } else {
            list.iter().position(|&id| id == target)
        };
        if let Some(at) = pos {
            list.remove(at);
        } else {
            self.mirror_broken = true;
        }
    }

    fn attach(&mut self, target: TreeID, parent: Option<TreeID>, index: usize) {
        let list = self.kids.entry(parent).or_default();
        if index > list.len() {
            self.mirror_broken = true;
        }
        let clamped = index.min(list.len());
        list.insert(clamped, target);
    }
}

/// Native Rust port of `openTodayOutline` (`today-outline.ts`) over `loro::LoroDoc`.
pub struct TodayOutline {
    doc: LoroDoc,
    tree: LoroTree,
    origin: String,
    state: Arc<Mutex<OutlineCacheState>>,
    subscription: Mutex<Option<Subscription>>,
}

impl TodayOutline {
    /// Opens a Today outline over `doc` using the default `"today:edit"` commit origin.
    pub fn open(doc: LoroDoc) -> Self {
        Self::open_with_origin(doc, TODAY_OUTLINE_EDIT_ORIGIN)
    }

    /// Opens a Today outline over `doc` using a custom commit origin.
    pub fn open_with_origin(doc: LoroDoc, origin: impl Into<String>) -> Self {
        let tree = doc.get_tree(TODAY_OUTLINE_TREE);
        tree.enable_fractional_index(TODAY_FRACTIONAL_INDEX_JITTER);
        configure_today_text_styles(&doc);

        let state = Arc::new(Mutex::new(OutlineCacheState::new()));
        {
            if let Ok(mut guard) = state.lock() {
                register_all_initial(&tree, &mut guard);
            }
        }

        let state_for_watch = Arc::clone(&state);
        let tree_for_watch = tree.clone();
        let sub = doc.subscribe_root(Arc::new(move |event| {
            let Ok(mut guard) = state_for_watch.lock() else {
                return;
            };
            let is_import = matches!(event.triggered_by, EventTriggerKind::Import);
            for container_diff in &event.events {
                // A structured table's cells and lists: its row text is their projection.
                if let Some(owner) = table_owner(container_diff.path) {
                    guard.rich_cache.remove(&owner);
                    guard.dirty_text.insert(owner);
                    continue;
                }
                match &container_diff.diff {
                    Diff::Tree(tree_diff) => {
                        guard.structure_dirty = true;
                        for item in &tree_diff.diff {
                            match item.action {
                                TreeExternalDiff::Create { parent, index, .. } => {
                                    if !guard.mirror_broken {
                                        if guard.kids.contains_key(&Some(item.target)) {
                                            guard.mirror_broken = true;
                                        } else {
                                            match parent_to_opt(parent) {
                                                Ok(p) => guard.attach(item.target, p, index),
                                                Err(()) => guard.mirror_broken = true,
                                            }
                                        }
                                    }
                                    if is_live(&tree_for_watch, item.target) {
                                        read_attrs_locked(&tree_for_watch, item.target, &mut guard);
                                    }
                                }
                                TreeExternalDiff::Delete {
                                    old_parent,
                                    old_index,
                                } => {
                                    if !guard.mirror_broken {
                                        match parent_to_opt(old_parent) {
                                            Ok(p) => guard.detach(item.target, p, old_index),
                                            Err(()) => guard.mirror_broken = true,
                                        }
                                    }
                                }
                                TreeExternalDiff::Move {
                                    parent,
                                    index,
                                    old_parent,
                                    old_index,
                                    ..
                                } => {
                                    if !guard.mirror_broken {
                                        match (parent_to_opt(old_parent), parent_to_opt(parent)) {
                                            (Ok(old_p), Ok(new_p)) => {
                                                guard.detach(item.target, old_p, old_index);
                                                guard.attach(item.target, new_p, index);
                                            }
                                            _ => guard.mirror_broken = true,
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Diff::Text(_) => {
                        if let Some(&owner) = guard.text_owner.get(container_diff.target) {
                            guard.rich_cache.remove(&owner);
                            guard.dirty_text.insert(owner);
                        }
                    }
                    Diff::Map(map_delta) => {
                        guard.structure_dirty = true;
                        if let Some(&node_id) = guard.data_owner.get(container_diff.target) {
                            if ["text", "kind", TODAY_TABLE_KEY]
                                .iter()
                                .any(|key| map_delta.updated.contains_key(*key))
                            {
                                guard.rich_cache.remove(&node_id);
                                guard.dirty_text.insert(node_id);
                            }
                            let before = guard.attr_cache.remove(&node_id);
                            if is_live(&tree_for_watch, node_id) {
                                let now = read_attrs_locked(&tree_for_watch, node_id, &mut guard)
                                    .collapsed;
                                if is_import
                                    && let Some(prev) = before
                                    && prev.collapsed != now
                                    && !guard.view_folds.contains_key(&node_id)
                                {
                                    guard.view_folds.insert(node_id, prev.collapsed);
                                }
                                if guard.view_folds.get(&node_id).copied() == Some(now) {
                                    guard.view_folds.remove(&node_id);
                                }
                            }
                        }
                    }
                    _ => {
                        guard.structure_dirty = true;
                    }
                }
            }
        }));

        Self {
            doc,
            tree,
            origin: origin.into(),
            state,
            subscription: Mutex::new(Some(sub)),
        }
    }

    pub fn doc(&self) -> &LoroDoc {
        &self.doc
    }

    pub fn dispose(&self) {
        if let Ok(mut sub_guard) = self.subscription.lock()
            && let Some(sub) = sub_guard.take()
        {
            sub.unsubscribe();
        }
        if let Ok(mut guard) = self.state.lock() {
            guard.view_listeners.clear();
        }
    }

    /// Registers a listener invoked when a viewer-local fold clears without changing the doc.
    /// Returns a subscription ID that can be passed to [`Self::remove_view_change_listener`].
    pub fn on_view_change(&self, listener: ViewChangeListener) -> u64 {
        let Ok(mut guard) = self.state.lock() else {
            return 0;
        };
        let id = guard.next_listener_id;
        guard.next_listener_id = guard.next_listener_id.saturating_add(1);
        guard.view_listeners.insert(id, listener);
        id
    }

    pub fn remove_view_change_listener(&self, listener_id: u64) {
        if let Ok(mut guard) = self.state.lock() {
            guard.view_listeners.remove(&listener_id);
        }
    }

    /// Returns all nodes in document pre-order, including nodes hidden under folded parents.
    pub fn get_all_nodes(&self) -> Vec<TodayNodeView> {
        let mut out = Vec::new();
        let Ok(mut guard) = self.state.lock() else {
            return out;
        };
        let roots = self.tree.roots();
        self.walk_all(&roots, 0, None, &mut guard, &mut out);
        out
    }

    fn walk_all(
        &self,
        nodes: &[TreeID],
        depth: usize,
        parent_id: Option<String>,
        guard: &mut OutlineCacheState,
        out: &mut Vec<TodayNodeView>,
    ) {
        for &tid in nodes {
            let children = self.tree.children(tid).unwrap_or_default();
            let view =
                self.build_view_locked(tid, parent_id.clone(), depth, !children.is_empty(), guard);
            let id_str = view.id.clone();
            out.push(view);
            self.walk_all(&children, depth.saturating_add(1), Some(id_str), guard, out);
        }
    }

    /// Returns ordered child node IDs of `parent_id` (or root node IDs when `None`).
    pub fn child_ids(&self, parent_id: Option<&str>) -> Vec<String> {
        let parent_tid = match parent_id {
            Some(raw) => match TreeID::try_from(raw) {
                Ok(tid) if is_live(&self.tree, tid) => Some(tid),
                _ => return Vec::new(),
            },
            None => None,
        };
        let Ok(mut guard) = self.state.lock() else {
            return Vec::new();
        };
        ensure_mirror_locked(&self.tree, &mut guard);
        guard
            .kids
            .get(&parent_tid)
            .map(|list| list.iter().map(ToString::to_string).collect())
            .unwrap_or_default()
    }

    /// Computes or returns the cached visible page snapshot.
    pub fn get_snapshot(&self) -> TodayPageSnapshot {
        let Ok(mut guard) = self.state.lock() else {
            return TodayPageSnapshot {
                visible: Vec::new(),
                is_empty: true,
                layout_id: 0,
            };
        };

        if !guard.structure_dirty
            && let Some(prev) = guard.cached_snapshot.clone()
        {
            if guard.dirty_text.is_empty() {
                return prev;
            }
            let dirty: Vec<TreeID> = guard.dirty_text.iter().copied().collect();
            let mut visible = prev.visible.clone();
            let mut changed = false;
            for tid in &dirty {
                if !is_live(&self.tree, *tid) {
                    guard.structure_dirty = true;
                    break;
                }
                let rich = cached_rich_locked(&self.tree, *tid, &mut guard);
                if let Some(&idx) = guard.index_by_id.get(tid) {
                    if let Some(row) = visible.get_mut(idx) {
                        row.text = rich.text;
                        row.mentions = rich.mentions;
                        guard.view_by_id.insert(*tid, row.clone());
                        changed = true;
                    }
                } else {
                    guard.hidden_text_revision = guard.hidden_text_revision.saturating_add(1);
                }
            }
            if !guard.structure_dirty {
                guard.dirty_text.clear();
                let should_recheck_empty = prev.is_empty
                    || dirty.iter().any(|tid| {
                        guard
                            .rich_cache
                            .get(tid)
                            .is_some_and(|r| r.text.trim().is_empty())
                    });
                let is_empty = if should_recheck_empty {
                    !self.some_node_has_text_locked(&mut guard)
                } else {
                    false
                };
                if changed || is_empty != prev.is_empty {
                    let next = TodayPageSnapshot {
                        visible,
                        is_empty,
                        layout_id: prev.layout_id,
                    };
                    guard.snapshot_revision = guard.snapshot_revision.saturating_add(1);
                    guard.cached_snapshot = Some(next.clone());
                    return next;
                }
                return prev;
            }
        }

        ensure_mirror_locked(&self.tree, &mut guard);
        let mut visible = Vec::new();
        let mut next_index = HashMap::new();
        let mut is_empty = true;
        self.visit_snapshot(
            None,
            0,
            false,
            None,
            &mut guard,
            &mut visible,
            &mut next_index,
            &mut is_empty,
        );
        guard.structure_dirty = false;
        guard.dirty_text.clear();
        guard.index_by_id = next_index;
        let layout_id = guard.alloc_layout_id();
        guard.snapshot_revision = guard.snapshot_revision.saturating_add(1);
        let snap = TodayPageSnapshot {
            visible,
            is_empty,
            layout_id,
        };
        guard.cached_snapshot = Some(snap.clone());
        snap
    }

    #[allow(clippy::too_many_arguments)]
    fn visit_snapshot(
        &self,
        key: Option<TreeID>,
        depth: usize,
        hidden: bool,
        parent_id: Option<String>,
        guard: &mut OutlineCacheState,
        visible: &mut Vec<TodayNodeView>,
        next_index: &mut HashMap<TreeID, usize>,
        is_empty: &mut bool,
    ) {
        let child_list = guard.kids.get(&key).cloned().unwrap_or_default();
        for tid in child_list {
            if !is_live(&self.tree, tid) {
                continue;
            }
            let has_children = guard.kids.get(&Some(tid)).is_some_and(|c| !c.is_empty());
            let rich = if let Some(cached) = guard.rich_cache.get(&tid) {
                cached.clone()
            } else {
                cached_rich_locked(&self.tree, tid, guard)
            };
            let attrs = if let Some(cached) = guard.attr_cache.get(&tid) {
                cached.clone()
            } else {
                read_attrs_locked(&self.tree, tid, guard)
            };
            let collapsed = guard
                .view_folds
                .get(&tid)
                .copied()
                .unwrap_or(attrs.collapsed);
            if *is_empty && !rich.text.trim().is_empty() {
                *is_empty = false;
            }
            let id_str = tid.to_string();
            if !hidden {
                let row = TodayNodeView {
                    id: id_str.clone(),
                    parent_id: parent_id.clone(),
                    depth,
                    text: rich.text,
                    mentions: rich.mentions,
                    collapsed,
                    has_children,
                    todo: attrs.todo,
                    block: attrs.block,
                    image: attrs.image,
                };
                guard.view_by_id.insert(tid, row.clone());
                next_index.insert(tid, visible.len());
                visible.push(row);
            }
            self.visit_snapshot(
                Some(tid),
                depth.saturating_add(1),
                hidden || collapsed,
                Some(id_str),
                guard,
                visible,
                next_index,
                is_empty,
            );
        }
    }

    /// Returns the zoomed subtree snapshot under `root_id`, or `None` if `root_id` is gone.
    pub fn get_subtree(&self, root_id: &str) -> Option<TodayPageSnapshot> {
        let snapshot = self.get_snapshot();
        let root_tid = self.live_tid(root_id)?;
        let Ok(mut guard) = self.state.lock() else {
            return None;
        };
        let snapshot_rev = guard.snapshot_revision;
        let hidden_rev = guard.hidden_text_revision;
        if let Some(cached) = guard.subtree_cache.get(&root_tid)
            && cached.from_layout_id == snapshot.layout_id
            && cached.from_snapshot_revision == snapshot_rev
            && cached.hidden_text_revision == hidden_rev
        {
            return Some(cached.subtree.clone());
        }
        let prev_layout = guard
            .subtree_cache
            .get(&root_tid)
            .filter(|c| c.from_layout_id == snapshot.layout_id)
            .map(|c| c.subtree.layout_id);

        let mut visible = Vec::new();
        let mut is_empty = true;
        self.visit_subtree(
            root_tid,
            0,
            root_tid.to_string(),
            &mut guard,
            &mut visible,
            &mut is_empty,
        );
        let layout_id = prev_layout.unwrap_or_else(|| guard.alloc_layout_id());
        let subtree = TodayPageSnapshot {
            visible,
            is_empty,
            layout_id,
        };
        guard.subtree_cache.insert(
            root_tid,
            CachedSubtree {
                from_layout_id: snapshot.layout_id,
                from_snapshot_revision: snapshot_rev,
                hidden_text_revision: hidden_rev,
                subtree: subtree.clone(),
            },
        );
        Some(subtree)
    }

    fn visit_subtree(
        &self,
        parent_tid: TreeID,
        depth: usize,
        parent_id_str: String,
        guard: &mut OutlineCacheState,
        visible: &mut Vec<TodayNodeView>,
        is_empty: &mut bool,
    ) {
        let children = guard
            .kids
            .get(&Some(parent_tid))
            .cloned()
            .unwrap_or_default();
        for tid in children {
            if !is_live(&self.tree, tid) {
                continue;
            }
            let has_children = guard.kids.get(&Some(tid)).is_some_and(|c| !c.is_empty());
            let rich = if let Some(cached) = guard.rich_cache.get(&tid) {
                cached.clone()
            } else {
                cached_rich_locked(&self.tree, tid, guard)
            };
            let attrs = if let Some(cached) = guard.attr_cache.get(&tid) {
                cached.clone()
            } else {
                read_attrs_locked(&self.tree, tid, guard)
            };
            let collapsed = guard
                .view_folds
                .get(&tid)
                .copied()
                .unwrap_or(attrs.collapsed);
            if *is_empty && !rich.text.trim().is_empty() {
                *is_empty = false;
            }
            let id_str = tid.to_string();
            visible.push(TodayNodeView {
                id: id_str.clone(),
                parent_id: Some(parent_id_str.clone()),
                depth,
                text: rich.text,
                mentions: rich.mentions,
                collapsed,
                has_children,
                todo: attrs.todo,
                block: attrs.block,
                image: attrs.image,
            });
            if !collapsed {
                self.visit_subtree(
                    tid,
                    depth.saturating_add(1),
                    id_str,
                    guard,
                    visible,
                    is_empty,
                );
            }
        }
    }

    /// Returns a single live node's view, or `None` if absent/deleted.
    pub fn get_node(&self, id: &str) -> Option<TodayNodeView> {
        let tid = self.live_tid(id)?;
        let depth = self.depth_of(tid);
        let parent_id = self.parent_of(tid).map(|p| p.to_string());
        let has_children = !self.children_of(Some(tid)).is_empty();
        let Ok(mut guard) = self.state.lock() else {
            return None;
        };
        Some(self.build_view_locked(tid, parent_id, depth, has_children, &mut guard))
    }

    /// Returns the `LoroText` container for a live node, or `None` if absent.
    pub fn get_text(&self, id: &str) -> Option<LoroText> {
        let tid = self.live_tid(id)?;
        text_of(&self.tree, tid)
    }

    /// Inserts the first line of an empty page or the first child under `parent_id`.
    pub fn insert_first(
        &self,
        text: &str,
        parent_id: Option<&str>,
    ) -> PortResult<Option<FocusIntent>> {
        let parent = match parent_id {
            Some(pid) => match self.live_tid(pid) {
                Some(tid) => Some(tid),
                None => return Ok(None),
            },
            None => None,
        };
        let index = match parent {
            Some(_) => 0,
            None => self.tree.roots().len(),
        };
        let node = self.create_node(
            parent,
            Some(index),
            &TodayRichText {
                text: text.to_string(),
                mentions: Vec::new(),
            },
            false,
            None,
        )?;
        self.commit();
        Ok(Some(FocusIntent::Caret {
            node_id: node.to_string(),
            offset: FocusOffset::Index(utf16_len(text)),
        }))
    }

    /// Splits a node at UTF-16 `offset`, matching `today-outline.ts#split`.
    pub fn split(
        &self,
        id: &str,
        offset: usize,
        into_children: bool,
    ) -> PortResult<Option<FocusIntent>> {
        let Some(tid) = self.live_tid(id) else {
            return Ok(None);
        };
        let Some(text) = text_of(&self.tree, tid) else {
            return Ok(None);
        };
        let length = text.len_utf16();
        let todo = todo_of(&self.tree, tid).map(|_| TodayTodoState::Todo);

        if offset == 0 && length > 0 && into_children {
            let child =
                self.create_node(Some(tid), Some(0), &TodayRichText::default(), false, todo)?;
            self.commit();
            return Ok(Some(FocusIntent::Caret {
                node_id: child.to_string(),
                offset: FocusOffset::Index(0),
            }));
        }
        if offset == 0 && length > 0 {
            let parent = self.parent_of(tid);
            let idx = self.index_of(tid);
            self.create_node(parent, Some(idx), &TodayRichText::default(), false, todo)?;
            self.commit();
            return Ok(Some(FocusIntent::Caret {
                node_id: tid.to_string(),
                offset: FocusOffset::Index(0),
            }));
        }

        let rich = read_today_text(&text);
        let right = slice_today_rich(&rich, offset, None);
        if !right.text.is_empty() {
            text.delete_utf16(offset, length.saturating_sub(offset))
                .map_err(map_loro_err)?;
        }
        let has_expanded_children =
            !self.children_of(Some(tid)).is_empty() && !self.is_collapsed(tid);
        let put_into_children = into_children || has_expanded_children;
        let created = if put_into_children {
            self.create_node(Some(tid), Some(0), &right, false, todo)?
        } else {
            let parent = self.parent_of(tid);
            let idx = self.index_of(tid).saturating_add(1);
            self.create_node(parent, Some(idx), &right, false, todo)?
        };
        self.commit();
        Ok(Some(FocusIntent::Caret {
            node_id: created.to_string(),
            offset: FocusOffset::Index(0),
        }))
    }

    /// Handles Enter on an empty node: clears todo, outdents last child, or inserts sibling.
    pub fn enter_on_empty(
        &self,
        id: &str,
        within: Option<&str>,
    ) -> PortResult<Option<FocusIntent>> {
        let Some(tid) = self.live_tid(id) else {
            return Ok(None);
        };
        if self.write_todo(tid, None)? {
            self.commit();
            return Ok(Some(FocusIntent::Caret {
                node_id: tid.to_string(),
                offset: FocusOffset::Index(0),
            }));
        }
        let parent = self.parent_of(tid);
        let within_tid = within.and_then(|w| self.live_tid(w));
        let siblings = self.siblings_of(tid);
        if let Some(parent_tid) = parent
            && Some(parent_tid) != within_tid
            && siblings.last().copied() == Some(tid)
        {
            self.tree.mov_after(tid, parent_tid).map_err(map_loro_err)?;
            self.commit();
            return Ok(Some(FocusIntent::Caret {
                node_id: tid.to_string(),
                offset: FocusOffset::Index(0),
            }));
        }
        let idx = self.index_of(tid).saturating_add(1);
        let created =
            self.create_node(parent, Some(idx), &TodayRichText::default(), false, None)?;
        self.commit();
        Ok(Some(FocusIntent::Caret {
            node_id: created.to_string(),
            offset: FocusOffset::Index(0),
        }))
    }

    /// Merges `id` into the previous visible node.
    pub fn merge_with_previous(
        &self,
        id: &str,
        within: Option<&str>,
    ) -> PortResult<Option<FocusIntent>> {
        let Some(tid) = self.live_tid(id) else {
            return Ok(None);
        };
        let Some(prev_tid) = self.visible_neighbour(tid, -1, within) else {
            return Ok(None);
        };
        let Some(prev_text) = text_of(&self.tree, prev_tid) else {
            return Ok(None);
        };
        if prev_text.len_utf16() == 0 && self.children_of(Some(prev_tid)).is_empty() {
            self.tree.delete(prev_tid).map_err(map_loro_err)?;
            self.commit();
            return Ok(Some(FocusIntent::Caret {
                node_id: tid.to_string(),
                offset: FocusOffset::Index(0),
            }));
        }
        let offset = prev_text.len_utf16();
        let node_rich = read_rich(&self.tree, tid);
        insert_today_rich(&prev_text, offset, &node_rich)?;

        let within_tid = within.and_then(|w| TreeID::try_from(w).ok());
        if Some(prev_tid) != within_tid
            && self.is_collapsed(prev_tid)
            && !self.children_of(Some(prev_tid)).is_empty()
        {
            self.write_fold(prev_tid, false)?;
        }
        if self.is_within(Some(tid), prev_tid) {
            for child in self.children_of(Some(tid)) {
                self.tree.mov_before(child, tid).map_err(map_loro_err)?;
            }
        } else {
            self.append_children_of(tid, Some(prev_tid))?;
        }
        self.tree.delete(tid).map_err(map_loro_err)?;
        self.commit();
        Ok(Some(FocusIntent::Caret {
            node_id: prev_tid.to_string(),
            offset: FocusOffset::Index(offset),
        }))
    }

    /// Merges the next visible node into `id`.
    pub fn merge_with_next(
        &self,
        id: &str,
        within: Option<&str>,
    ) -> PortResult<Option<FocusIntent>> {
        let Some(tid) = self.live_tid(id) else {
            return Ok(None);
        };
        let Some(text) = text_of(&self.tree, tid) else {
            return Ok(None);
        };
        let within_tid = within.and_then(|w| TreeID::try_from(w).ok());
        if Some(tid) != within_tid
            && self.is_collapsed(tid)
            && !self.children_of(Some(tid)).is_empty()
        {
            return Ok(None);
        }
        let Some(next_tid) = self.visible_neighbour(tid, 1, within) else {
            return Ok(None);
        };
        let offset = text.len_utf16();
        let next_rich = read_rich(&self.tree, next_tid);
        insert_today_rich(&text, offset, &next_rich)?;
        if self.parent_of(next_tid) == Some(tid) {
            for child in self.children_of(Some(next_tid)) {
                self.tree
                    .mov_before(child, next_tid)
                    .map_err(map_loro_err)?;
            }
        } else {
            self.append_children_of(next_tid, Some(tid))?;
        }
        self.tree.delete(next_tid).map_err(map_loro_err)?;
        self.commit();
        Ok(Some(FocusIntent::Caret {
            node_id: tid.to_string(),
            offset: FocusOffset::Index(offset),
        }))
    }

    /// Indents each adjacent sibling run under its preceding sibling.
    pub fn indent(&self, ids: &[String]) -> PortResult<bool> {
        let Some(runs) = self.sibling_runs(ids) else {
            return Ok(false);
        };
        let mut changed = false;
        for run in runs {
            if self.indent_run(&run)? {
                changed = true;
            }
        }
        if changed {
            self.commit();
        }
        Ok(changed)
    }

    fn indent_run(&self, nodes: &[TreeID]) -> PortResult<bool> {
        let Some(&first) = nodes.first() else {
            return Ok(false);
        };
        let idx = self.index_of(first);
        if idx == 0 {
            return Ok(false);
        }
        let siblings = self.siblings_of(first);
        let Some(&target) = siblings.get(idx - 1) else {
            return Ok(false);
        };
        if self.is_collapsed(target) {
            self.write_fold(target, false)?;
        }
        for &node in nodes {
            self.tree.mov(node, target).map_err(map_loro_err)?;
        }
        Ok(true)
    }

    /// Outdents each adjacent sibling run in reverse order, adopting following siblings.
    pub fn outdent(&self, ids: &[String], within: Option<&str>) -> PortResult<bool> {
        let Some(runs) = self.sibling_runs(ids) else {
            return Ok(false);
        };
        if let Some(within_str) = within
            && let Ok(within_tid) = TreeID::try_from(within_str)
            && runs.iter().any(|run| {
                run.first()
                    .is_some_and(|&r| self.parent_of(r) == Some(within_tid))
            })
        {
            return Ok(false);
        }
        let mut changed = false;
        for run in runs.iter().rev() {
            if self.outdent_run(run)? {
                changed = true;
            }
        }
        if changed {
            self.commit();
        }
        Ok(changed)
    }

    fn outdent_run(&self, nodes: &[TreeID]) -> PortResult<bool> {
        let Some(parent) = nodes.first().and_then(|&n| self.parent_of(n)) else {
            return Ok(false);
        };
        let Some(&last) = nodes.last() else {
            return Ok(false);
        };
        let siblings = self.siblings_of(last);
        let last_idx = self.index_of(last);
        let followers: Vec<TreeID> = siblings.get(last_idx + 1..).unwrap_or(&[]).to_vec();
        let mut anchor = parent;
        for &node in nodes {
            self.tree.mov_after(node, anchor).map_err(map_loro_err)?;
            anchor = node;
        }
        for follower in followers {
            self.tree.mov(follower, last).map_err(map_loro_err)?;
        }
        Ok(true)
    }

    /// Moves a single adjacent sibling run up one position among its siblings.
    pub fn move_up(&self, ids: &[String]) -> PortResult<bool> {
        let Some(nodes) = self.single_run(ids) else {
            return Ok(false);
        };
        let Some(&first) = nodes.first() else {
            return Ok(false);
        };
        let idx = self.index_of(first);
        if idx == 0 {
            return Ok(false);
        }
        let siblings = self.siblings_of(first);
        let Some(&previous) = siblings.get(idx - 1) else {
            return Ok(false);
        };
        let Some(&last) = nodes.last() else {
            return Ok(false);
        };
        self.tree.mov_after(previous, last).map_err(map_loro_err)?;
        self.commit();
        Ok(true)
    }

    /// Moves a single adjacent sibling run down one position among its siblings.
    pub fn move_down(&self, ids: &[String]) -> PortResult<bool> {
        let Some(nodes) = self.single_run(ids) else {
            return Ok(false);
        };
        let Some(&last) = nodes.last() else {
            return Ok(false);
        };
        let siblings = self.siblings_of(last);
        let idx = self.index_of(last);
        let Some(&next) = siblings.get(idx + 1) else {
            return Ok(false);
        };
        let Some(&first) = nodes.first() else {
            return Ok(false);
        };
        self.tree.mov_before(next, first).map_err(map_loro_err)?;
        self.commit();
        Ok(true)
    }

    /// Moves `ids` under `target.parent_id` at `target.index`, rejecting ancestor cycles.
    pub fn move_to(&self, ids: &[String], target: &TodayMoveTarget) -> PortResult<bool> {
        let Some(nodes) = self.live_all(ids) else {
            return Ok(false);
        };
        let parent = match target.parent_id.as_deref() {
            None => None,
            Some(pid) => match self.live_tid(pid) {
                Some(tid) => Some(tid),
                None => return Ok(false),
            },
        };
        if nodes.iter().any(|&node| self.is_within(parent, node)) {
            return Ok(false);
        }
        let moving: HashSet<TreeID> = nodes.iter().copied().collect();
        let siblings: Vec<TreeID> = self
            .children_of(parent)
            .into_iter()
            .filter(|id| !moving.contains(id))
            .collect();
        let before = siblings.get(target.index).copied();
        for node in nodes {
            if let Some(before_tid) = before {
                self.tree
                    .mov_before(node, before_tid)
                    .map_err(map_loro_err)?;
            } else {
                self.tree.mov(node, parent).map_err(map_loro_err)?;
            }
        }
        self.commit();
        Ok(true)
    }

    /// Cycles each node in `ids` (`None -> Todo -> Done -> None`) in a single commit.
    pub fn cycle_todo(&self, ids: &[String]) -> PortResult<bool> {
        let Some(nodes) = self.live_all(ids) else {
            return Ok(false);
        };
        for node in nodes {
            let next = next_today_todo_state(todo_of(&self.tree, node));
            self.write_todo(node, next)?;
        }
        self.commit();
        Ok(true)
    }

    /// Sets every node in `ids` to `state`, committing only if at least one changed.
    pub fn set_todo(&self, ids: &[String], state: Option<TodayTodoState>) -> PortResult<bool> {
        let Some(nodes) = self.live_all(ids) else {
            return Ok(false);
        };
        let mut changed = false;
        for node in nodes {
            if self.write_todo(node, state)? {
                changed = true;
            }
        }
        if changed {
            self.commit();
        }
        Ok(changed)
    }

    /// Makes a node a code or table block, or text again (`None`), keeping its text. A new
    /// table builds its structure from the text; text again drops the structure and keeps
    /// the projection as its text.
    pub fn set_block(&self, id: &str, block: Option<&TodayNodeBlock>) -> PortResult<bool> {
        let Some(tid) = self.live_tid(id) else {
            return Ok(false);
        };
        let changed = self.write_block(tid, block)?;
        if changed {
            self.commit();
        }
        Ok(changed)
    }

    /// One structured-table edit on a table node, as one commit (contract §1).
    pub fn edit_table(&self, id: &str, edit: &TodayTableEdit) -> PortResult<bool> {
        let Some(tid) = self.live_tid(id) else {
            return Ok(false);
        };
        if block_of(&self.tree, tid) != Some(TodayNodeBlock::Table) {
            return Ok(false);
        }
        let meta = self.tree.get_meta(tid).map_err(map_loro_err)?;
        let changed = edit_today_table(&meta, edit)?;
        if changed {
            self.commit();
        }
        Ok(changed)
    }

    /// Where a node moved to another day went: its new `lody://today` link, if recorded.
    pub fn redirect_of(&self, id: &str) -> Option<String> {
        match self.doc.get_map(TODAY_REDIRECTS_MAP).get(id)? {
            ValueOrContainer::Value(LoroValue::String(link)) => Some(link.to_string()),
            _ => None,
        }
    }

    /// Attaches, replaces or (with `None`) removes a node's image in one commit.
    pub fn set_image(&self, id: &str, image: Option<&TodayImageRef>) -> PortResult<bool> {
        let Some(tid) = self.live_tid(id) else {
            return Ok(false);
        };
        let changed = self.write_image(tid, image)?;
        if changed {
            self.commit();
        }
        Ok(changed)
    }

    /// Replaces one node's rich text in a single commit, keeping children, todo, and fold.
    pub fn replace_text(&self, id: &str, rich: &TodayRichText) -> PortResult<bool> {
        let Some(tid) = self.live_tid(id) else {
            return Ok(false);
        };
        let Some(text) = text_of(&self.tree, tid) else {
            return Ok(false);
        };
        let len = text.len_utf16();
        if len > 0 {
            text.delete_utf16(0, len).map_err(map_loro_err)?;
        }
        insert_today_rich(&text, 0, rich)?;
        self.commit();
        Ok(true)
    }

    /// Folds or unfolds `id` using `sys:today-fold` origin (never enters undo history).
    pub fn set_collapsed(&self, id: &str, collapsed: bool) -> PortResult<()> {
        let Some(tid) = self.live_tid(id) else {
            return Ok(());
        };
        if self.is_collapsed(tid) == collapsed {
            return Ok(());
        }
        if self.write_fold(tid, collapsed)? {
            self.doc
                .commit_with(CommitOptions::new().origin(TODAY_OUTLINE_FOLD_ORIGIN));
        }
        Ok(())
    }

    /// Deletes `ids` (skipping redundant descendants) and returns focus on the surviving neighbour.
    pub fn delete_nodes(
        &self,
        ids: &[String],
        within: Option<&str>,
    ) -> PortResult<Option<FocusIntent>> {
        self.delete_nodes_with_redirects(ids, within, &HashMap::new())
    }

    /// [`Self::delete_nodes`] that also records `redirects` (moved-away id → new node's
    /// `lody://today` link) in the page's `redirects` map, in the same commit (§2).
    pub fn delete_nodes_with_redirects(
        &self,
        ids: &[String],
        within: Option<&str>,
        redirects: &HashMap<String, String>,
    ) -> PortResult<Option<FocusIntent>> {
        let Some(nodes) = self.live_all(ids) else {
            return Ok(None);
        };
        let removed: HashSet<TreeID> = nodes.iter().copied().collect();
        let visible = self.visible_rows(within);
        let first_index = visible.iter().position(|id| removed.contains(id));
        let is_removed = |candidate: TreeID| -> bool {
            if !is_live(&self.tree, candidate) {
                return false;
            }
            nodes
                .iter()
                .any(|&node| self.is_within(Some(candidate), node))
        };
        let before_end = first_index.unwrap_or(0);
        let after_start = first_index.map_or(0, |i| i.saturating_add(1));
        let survivor = visible
            .get(..before_end)
            .unwrap_or(&[])
            .iter()
            .rev()
            .copied()
            .find(|&candidate| !is_removed(candidate))
            .or_else(|| {
                visible
                    .get(after_start..)
                    .unwrap_or(&[])
                    .iter()
                    .copied()
                    .find(|&candidate| !is_removed(candidate))
            });

        for &node in &nodes {
            if !self.is_covered_by_ancestor(node, &nodes) {
                self.tree.delete(node).map_err(map_loro_err)?;
            }
        }
        if !redirects.is_empty() {
            let map = self.doc.get_map(TODAY_REDIRECTS_MAP);
            for (from, to) in redirects {
                map.insert(from, to.as_str()).map_err(map_loro_err)?;
            }
        }
        self.commit();
        Ok(survivor.map(|sid| FocusIntent::Caret {
            node_id: sid.to_string(),
            offset: FocusOffset::End,
        }))
    }

    /// Replaces `delete_count` UTF-16 units at `offset` with a mention; caret lands after it.
    pub fn insert_mention(
        &self,
        id: &str,
        offset: usize,
        delete_count: usize,
        mention: &TodayMentionTarget,
    ) -> PortResult<Option<FocusIntent>> {
        let Some(tid) = self.live_tid(id) else {
            return Ok(None);
        };
        let Some(text) = text_of(&self.tree, tid) else {
            return Ok(None);
        };
        let len = text.len_utf16();
        let start = offset.min(len);
        let removed = delete_count.min(len.saturating_sub(start));
        if removed > 0 {
            text.delete_utf16(start, removed).map_err(map_loro_err)?;
        }
        insert_today_rich(&text, start, &mention_rich(mention, ""))?;
        self.commit();
        Ok(Some(FocusIntent::Caret {
            node_id: tid.to_string(),
            offset: FocusOffset::Index(start.saturating_add(1)),
        }))
    }

    /// Creates a new node holding only a mention at `target`.
    pub fn insert_mention_node(
        &self,
        target: &TodayMoveTarget,
        mention: &TodayMentionTarget,
    ) -> PortResult<Option<FocusIntent>> {
        let parent = match target.parent_id.as_deref() {
            None => None,
            Some(pid) => match self.live_tid(pid) {
                Some(tid) => Some(tid),
                None => return Ok(None),
            },
        };
        let idx = target.index.min(self.children_of(parent).len());
        let node = self.create_node(parent, Some(idx), &mention_rich(mention, ""), false, None)?;
        self.commit();
        Ok(Some(FocusIntent::Caret {
            node_id: node.to_string(),
            offset: FocusOffset::End,
        }))
    }

    /// Converts a node to a mention (replacing and folding children if unchanged, or prefixing).
    pub fn convert_to_mention(
        &self,
        id: &str,
        mention: &TodayMentionTarget,
        snapshot: &TodayRichText,
    ) -> PortResult<bool> {
        let Some(tid) = self.live_tid(id) else {
            return Ok(false);
        };
        let Some(text) = text_of(&self.tree, tid) else {
            return Ok(false);
        };
        let current = read_today_text(&text);
        if same_today_rich(&current, snapshot) {
            let len = text.len_utf16();
            if len > 0 {
                text.delete_utf16(0, len).map_err(map_loro_err)?;
            }
            insert_today_rich(&text, 0, &mention_rich(mention, ""))?;
            if !self.children_of(Some(tid)).is_empty() {
                self.write_fold(tid, true)?;
            }
        } else {
            insert_today_rich(&text, 0, &mention_rich(mention, " "))?;
        }
        self.commit();
        Ok(true)
    }

    fn is_covered_by_ancestor(&self, node: TreeID, set: &[TreeID]) -> bool {
        self.parent_of(node).is_some_and(|parent| {
            set.iter()
                .any(|&other| other != node && self.is_within(Some(parent), other))
        })
    }

    /// Extracts serializable subtree fragments for `ids` (returns empty if any ID is missing).
    ///
    /// Deduplicates duplicate IDs and omits any descendant whose ancestor is also in `ids`
    /// so cross-day moves never duplicate nested items.
    pub fn extract(&self, ids: &[String]) -> Vec<TodayFragment> {
        let Some(nodes) = self.live_all(ids) else {
            return Vec::new();
        };
        let mut unique: Vec<TreeID> = Vec::with_capacity(nodes.len());
        for tid in nodes {
            if !unique.contains(&tid) {
                unique.push(tid);
            }
        }
        unique
            .iter()
            .copied()
            .filter(|&tid| !self.is_covered_by_ancestor(tid, &unique))
            .map(|tid| self.to_fragment(tid))
            .collect()
    }

    /// Inserts `fragments` under `target` and returns the newly created root node IDs.
    pub fn insert_fragments(
        &self,
        target: &TodayMoveTarget,
        fragments: &[TodayFragment],
    ) -> PortResult<Vec<String>> {
        if fragments.is_empty() {
            return Ok(Vec::new());
        }
        let parent = match target.parent_id.as_deref() {
            None => None,
            Some(pid) => match self.live_tid(pid) {
                Some(tid) => Some(tid),
                None => return Ok(Vec::new()),
            },
        };
        let start = target.index.min(self.children_of(parent).len());
        let mut roots = Vec::with_capacity(fragments.len());
        for (offset, fragment) in fragments.iter().enumerate() {
            let tid = self.create_fragment(parent, Some(start.saturating_add(offset)), fragment)?;
            roots.push(tid.to_string());
        }
        self.commit();
        Ok(roots)
    }

    /// Pastes `fragments` at `position` (`page-start`, `page-end`, `after`, or `text`).
    pub fn paste(
        &self,
        position: &TodayPastePosition,
        fragments: &[TodayFragment],
    ) -> PortResult<Option<FocusIntent>> {
        if fragments.is_empty() {
            return Ok(None);
        }
        let insert_all =
            |parent: Option<TreeID>, start: usize| -> PortResult<Option<FocusIntent>> {
                let mut last: Option<TreeID> = None;
                for (offset, fragment) in fragments.iter().enumerate() {
                    last = Some(self.create_fragment(
                        parent,
                        Some(start.saturating_add(offset)),
                        fragment,
                    )?);
                }
                self.commit();
                Ok(last.map(|tid| FocusIntent::Caret {
                    node_id: tid.to_string(),
                    offset: FocusOffset::End,
                }))
            };

        match position {
            TodayPastePosition::PageStart => insert_all(None, 0),
            TodayPastePosition::PageEnd => insert_all(None, self.tree.roots().len()),
            TodayPastePosition::After { node_id } => {
                let Some(tid) = self.live_tid(node_id) else {
                    return Ok(None);
                };
                let parent = self.parent_of(tid);
                let idx = self.index_of(tid).saturating_add(1);
                insert_all(parent, idx)
            }
            TodayPastePosition::Text { node_id, offset } => {
                let Some(tid) = self.live_tid(node_id) else {
                    return Ok(None);
                };
                let Some(text) = text_of(&self.tree, tid) else {
                    return Ok(None);
                };
                let Some((head, rest)) = fragments.split_first() else {
                    return Ok(None);
                };
                let clamped_offset = (*offset).min(text.len_utf16());

                if fragments.len() == 1 && head.children.is_empty() {
                    insert_today_rich(&text, clamped_offset, &head.to_rich())?;
                    self.commit();
                    return Ok(Some(FocusIntent::Caret {
                        node_id: tid.to_string(),
                        offset: FocusOffset::Index(
                            clamped_offset.saturating_add(utf16_len(&head.text)),
                        ),
                    }));
                }

                let tail = slice_today_rich(&read_today_text(&text), clamped_offset, None);
                if !tail.text.is_empty() {
                    text.delete_utf16(clamped_offset, utf16_len(&tail.text))
                        .map_err(map_loro_err)?;
                }
                insert_today_rich(&text, clamped_offset, &head.to_rich())?;
                for (idx, child) in head.children.iter().enumerate() {
                    self.create_fragment(Some(tid), Some(idx), child)?;
                }

                let mut last_node = tid;
                let mut last_text = text;
                let node_parent = self.parent_of(tid);
                let base_idx = self.index_of(tid).saturating_add(1);
                for (idx, fragment) in rest.iter().enumerate() {
                    last_node = self.create_fragment(
                        node_parent,
                        Some(base_idx.saturating_add(idx)),
                        fragment,
                    )?;
                    last_text = text_of(&self.tree, last_node).ok_or_else(|| {
                        PortError::new(PortErrorKind::Internal, "created fragment missing text")
                    })?;
                }
                let caret = last_text.len_utf16();
                insert_today_rich(&last_text, caret, &tail)?;
                self.commit();
                Ok(Some(FocusIntent::Caret {
                    node_id: last_node.to_string(),
                    offset: FocusOffset::Index(caret),
                }))
            }
        }
    }

    fn commit(&self) {
        self.doc
            .commit_with(CommitOptions::new().origin(&self.origin));
    }

    fn live_tid(&self, id: &str) -> Option<TreeID> {
        let tid = TreeID::try_from(id).ok()?;
        is_live(&self.tree, tid).then_some(tid)
    }

    fn live_all(&self, ids: &[String]) -> Option<Vec<TreeID>> {
        if ids.is_empty() {
            return None;
        }
        let mut out = Vec::with_capacity(ids.len());
        for raw in ids {
            out.push(self.live_tid(raw)?);
        }
        Some(out)
    }

    fn parent_of(&self, tid: TreeID) -> Option<TreeID> {
        match self.tree.parent(tid)? {
            TreeParentId::Node(parent) => Some(parent),
            TreeParentId::Root | TreeParentId::Deleted | TreeParentId::Unexist => None,
        }
    }

    fn children_of(&self, parent: Option<TreeID>) -> Vec<TreeID> {
        match parent {
            Some(pid) => self.tree.children(pid).unwrap_or_default(),
            None => self.tree.roots(),
        }
    }

    fn siblings_of(&self, tid: TreeID) -> Vec<TreeID> {
        self.children_of(self.parent_of(tid))
    }

    fn index_of(&self, tid: TreeID) -> usize {
        self.siblings_of(tid)
            .iter()
            .position(|&id| id == tid)
            .unwrap_or(0)
    }

    fn depth_of(&self, tid: TreeID) -> usize {
        let mut depth = 0usize;
        let mut cur = self.parent_of(tid);
        while let Some(parent) = cur {
            depth = depth.saturating_add(1);
            cur = self.parent_of(parent);
        }
        depth
    }

    fn is_within(&self, candidate: Option<TreeID>, ancestor: TreeID) -> bool {
        let mut cur = candidate;
        while let Some(tid) = cur {
            if tid == ancestor {
                return true;
            }
            cur = self.parent_of(tid);
        }
        false
    }

    fn is_collapsed(&self, tid: TreeID) -> bool {
        if let Ok(guard) = self.state.lock()
            && let Some(&kept) = guard.view_folds.get(&tid)
        {
            return kept;
        }
        doc_fold(&self.tree, tid)
    }

    fn write_fold(&self, tid: TreeID, collapsed: bool) -> PortResult<bool> {
        let kept = self
            .state
            .lock()
            .map_err(|_| PortError::new(PortErrorKind::Internal, "outline state lock poisoned"))?
            .view_folds
            .remove(&tid)
            .is_some();
        if doc_fold(&self.tree, tid) == collapsed {
            if kept {
                let listeners: Vec<ViewChangeListener> = {
                    let mut guard = self.state.lock().map_err(|_| {
                        PortError::new(PortErrorKind::Internal, "outline state lock poisoned")
                    })?;
                    guard.structure_dirty = true;
                    guard.view_listeners.values().cloned().collect()
                };
                for listener in listeners {
                    listener();
                }
            }
            return Ok(false);
        }
        let meta = self.tree.get_meta(tid).map_err(map_loro_err)?;
        if collapsed {
            meta.insert("collapsed", true).map_err(map_loro_err)?;
        } else {
            meta.delete("collapsed").map_err(map_loro_err)?;
        }
        Ok(true)
    }

    fn write_todo(&self, tid: TreeID, state: Option<TodayTodoState>) -> PortResult<bool> {
        if todo_of(&self.tree, tid) == state {
            return Ok(false);
        }
        // Code and table blocks never carry a to-do state.
        if state.is_some() && block_of(&self.tree, tid).is_some() {
            return Ok(false);
        }
        let meta = self.tree.get_meta(tid).map_err(map_loro_err)?;
        match state {
            Some(todo_state) => meta
                .insert("todo", todo_state.as_str())
                .map_err(map_loro_err)?,
            None => meta.delete("todo").map_err(map_loro_err)?,
        }
        Ok(true)
    }

    /// Writes `kind`/`lang`; a block clears any to-do state.
    fn write_block(&self, tid: TreeID, block: Option<&TodayNodeBlock>) -> PortResult<bool> {
        if block_of(&self.tree, tid).as_ref() == block {
            return Ok(false);
        }
        let meta = self.tree.get_meta(tid).map_err(map_loro_err)?;
        let had_structure = read_today_table_structure(&meta).is_some();
        match block {
            None => {
                meta.delete("kind").map_err(map_loro_err)?;
                meta.delete("lang").map_err(map_loro_err)?;
                meta.delete(TODAY_TABLE_KEY).map_err(map_loro_err)?;
            }
            Some(block) => {
                meta.insert("kind", block.kind()).map_err(map_loro_err)?;
                match block {
                    TodayNodeBlock::Code { lang } => {
                        meta.insert("lang", lang.as_str()).map_err(map_loro_err)?;
                        meta.delete(TODAY_TABLE_KEY).map_err(map_loro_err)?;
                    }
                    TodayNodeBlock::Table => {
                        meta.delete("lang").map_err(map_loro_err)?;
                        if !had_structure {
                            let text = read_rich(&self.tree, tid).text;
                            let table = parse_today_table(&text).unwrap_or(TodayTable {
                                header: vec![text.trim().to_string()],
                                align: vec![None],
                                rows: Vec::new(),
                            });
                            create_today_table_structure(&meta, &table)?;
                        }
                    }
                }
                meta.delete("todo").map_err(map_loro_err)?;
            }
        }
        Ok(true)
    }

    /// Writes the `image` value whole (last writer wins), or deletes it.
    fn write_image(&self, tid: TreeID, image: Option<&TodayImageRef>) -> PortResult<bool> {
        let meta = self.tree.get_meta(tid).map_err(map_loro_err)?;
        let Some(image) = image else {
            if meta.get("image").is_none() {
                return Ok(false);
            }
            meta.delete("image").map_err(map_loro_err)?;
            return Ok(true);
        };
        let json = serde_json::to_value(image).map_err(|err| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("Invalid Today image: {err}"),
            )
        })?;
        if read_today_image_ref(&json).as_ref() != Some(image) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Invalid Today image reference",
            ));
        }
        meta.insert("image", LoroValue::from(json))
            .map_err(map_loro_err)?;
        Ok(true)
    }

    fn create_node(
        &self,
        parent: Option<TreeID>,
        index: Option<usize>,
        rich: &TodayRichText,
        collapsed: bool,
        todo: Option<TodayTodoState>,
    ) -> PortResult<TreeID> {
        let parent_id: TreeParentId = parent.into();
        let tid = match index {
            Some(idx) => {
                let len = self.children_of(parent).len();
                self.tree
                    .create_at(parent_id, idx.min(len))
                    .map_err(map_loro_err)?
            }
            None => self.tree.create(parent_id).map_err(map_loro_err)?,
        };
        let meta = self.tree.get_meta(tid).map_err(map_loro_err)?;
        let text = meta
            .insert_container("text", LoroText::new())
            .map_err(map_loro_err)?;
        if !rich.text.is_empty() {
            insert_today_rich(&text, 0, rich)?;
        }
        if collapsed {
            meta.insert("collapsed", true).map_err(map_loro_err)?;
        }
        if let Some(todo_state) = todo {
            meta.insert("todo", todo_state.as_str())
                .map_err(map_loro_err)?;
        }
        Ok(tid)
    }

    fn create_fragment(
        &self,
        parent: Option<TreeID>,
        index: Option<usize>,
        fragment: &TodayFragment,
    ) -> PortResult<TreeID> {
        let tid = self.create_node(
            parent,
            index,
            &fragment.to_rich(),
            fragment.collapsed == Some(true),
            fragment.todo.filter(|_| fragment.block.is_none()),
        )?;
        if fragment.block.is_some() {
            self.write_block(tid, fragment.block.as_ref())?;
        }
        if let Some(image) = &fragment.image {
            self.write_image(tid, Some(image))?;
        }
        for child in &fragment.children {
            self.create_fragment(Some(tid), None, child)?;
        }
        Ok(tid)
    }

    fn append_children_of(&self, from: TreeID, to: Option<TreeID>) -> PortResult<()> {
        for child in self.children_of(Some(from)) {
            self.tree.mov(child, to).map_err(map_loro_err)?;
        }
        Ok(())
    }

    fn visible_rows(&self, within: Option<&str>) -> Vec<TreeID> {
        match within {
            None => self
                .get_snapshot()
                .visible
                .into_iter()
                .filter_map(|row| TreeID::try_from(row.id.as_str()).ok())
                .collect(),
            Some(within_str) => {
                let Some(within_tid) = self.live_tid(within_str) else {
                    return Vec::new();
                };
                let Some(subtree) = self.get_subtree(within_str) else {
                    return Vec::new();
                };
                let mut rows = Vec::with_capacity(subtree.visible.len().saturating_add(1));
                rows.push(within_tid);
                for row in subtree.visible {
                    if let Ok(tid) = TreeID::try_from(row.id.as_str()) {
                        rows.push(tid);
                    }
                }
                rows
            }
        }
    }

    fn visible_neighbour(&self, tid: TreeID, step: isize, within: Option<&str>) -> Option<TreeID> {
        let rows = self.visible_rows(within);
        let idx = rows.iter().position(|&id| id == tid)?;
        let next_idx = idx.checked_add_signed(step)?;
        rows.get(next_idx).copied()
    }

    fn sibling_runs(&self, ids: &[String]) -> Option<Vec<Vec<TreeID>>> {
        let nodes = self.live_all(ids)?;
        let mut runs: Vec<Vec<TreeID>> = Vec::new();
        for tid in nodes {
            let should_append = if let Some(last_run) = runs.last()
                && let Some(&last) = last_run.last()
            {
                self.parent_of(last) == self.parent_of(tid)
                    && self.index_of(last).saturating_add(1) == self.index_of(tid)
            } else {
                false
            };
            if should_append {
                if let Some(last_run) = runs.last_mut() {
                    last_run.push(tid);
                }
            } else {
                runs.push(vec![tid]);
            }
        }
        Some(runs)
    }

    fn single_run(&self, ids: &[String]) -> Option<Vec<TreeID>> {
        let mut runs = self.sibling_runs(ids)?;
        if runs.len() == 1 { runs.pop() } else { None }
    }

    fn to_fragment(&self, tid: TreeID) -> TodayFragment {
        let rich = read_rich(&self.tree, tid);
        TodayFragment {
            text: rich.text,
            mentions: rich.mentions,
            collapsed: self.is_collapsed(tid).then_some(true),
            todo: todo_of(&self.tree, tid),
            block: block_of(&self.tree, tid),
            image: image_of(&self.tree, tid),
            children: self
                .children_of(Some(tid))
                .into_iter()
                .map(|child| self.to_fragment(child))
                .collect(),
        }
    }

    fn build_view_locked(
        &self,
        tid: TreeID,
        parent_id: Option<String>,
        depth: usize,
        has_children: bool,
        guard: &mut OutlineCacheState,
    ) -> TodayNodeView {
        let rich = cached_rich_locked(&self.tree, tid, guard);
        let attrs = read_attrs_locked(&self.tree, tid, guard);
        let collapsed = guard
            .view_folds
            .get(&tid)
            .copied()
            .unwrap_or(attrs.collapsed);
        TodayNodeView {
            id: tid.to_string(),
            parent_id,
            depth,
            text: rich.text,
            mentions: rich.mentions,
            collapsed,
            has_children,
            todo: attrs.todo,
            block: attrs.block,
            image: attrs.image,
        }
    }

    fn some_node_has_text_locked(&self, guard: &mut OutlineCacheState) -> bool {
        fn visit(tree: &LoroTree, nodes: &[TreeID], guard: &mut OutlineCacheState) -> bool {
            for &tid in nodes {
                let rich = cached_rich_locked(tree, tid, guard);
                if !rich.text.trim().is_empty() {
                    return true;
                }
                let children = tree.children(tid).unwrap_or_default();
                if visit(tree, &children, guard) {
                    return true;
                }
            }
            false
        }
        let roots = self.tree.roots();
        visit(&self.tree, &roots, guard)
    }
}

fn map_loro_err(err: loro::LoroError) -> PortError {
    PortError::new(PortErrorKind::Internal, format!("loro error: {err}"))
}

fn parent_to_opt(parent: TreeParentId) -> Result<Option<TreeID>, ()> {
    match parent {
        TreeParentId::Root => Ok(None),
        TreeParentId::Node(id) => Ok(Some(id)),
        TreeParentId::Deleted | TreeParentId::Unexist => Err(()),
    }
}

fn is_live(tree: &LoroTree, tid: TreeID) -> bool {
    matches!(tree.is_node_deleted(&tid), Ok(false))
}

fn text_of(tree: &LoroTree, tid: TreeID) -> Option<LoroText> {
    let meta: LoroMap = tree.get_meta(tid).ok()?;
    match meta.get("text")? {
        ValueOrContainer::Container(Container::Text(text)) => Some(text),
        _ => None,
    }
}

fn read_rich(tree: &LoroTree, tid: TreeID) -> TodayRichText {
    table_rich(tree, tid).unwrap_or_else(|| {
        text_of(tree, tid)
            .map(|t| read_today_text(&t))
            .unwrap_or_default()
    })
}

/// A structured table's text, read from its structure, never from the (possibly stale)
/// projection.
fn table_rich(tree: &LoroTree, tid: TreeID) -> Option<TodayRichText> {
    if block_of(tree, tid) != Some(TodayNodeBlock::Table) {
        return None;
    }
    let table = read_today_table_structure(&tree.get_meta(tid).ok()?)?;
    Some(TodayRichText {
        text: serialize_today_table(&table),
        mentions: Vec::new(),
    })
}

/// The table node whose structure a diff at `path` touches (`outline/<node>/table/...`).
fn table_owner(path: &[(ContainerID, loro::Index)]) -> Option<TreeID> {
    path.windows(2).find_map(|pair| match pair {
        [(_, loro::Index::Node(tid)), (_, loro::Index::Key(key))]
            if key.as_str() == TODAY_TABLE_KEY =>
        {
            Some(*tid)
        }
        _ => None,
    })
}

fn doc_fold(tree: &LoroTree, tid: TreeID) -> bool {
    let Ok(meta) = tree.get_meta(tid) else {
        return false;
    };
    matches!(
        meta.get("collapsed"),
        Some(ValueOrContainer::Value(LoroValue::Bool(true)))
    )
}

fn todo_of(tree: &LoroTree, tid: TreeID) -> Option<TodayTodoState> {
    let meta = tree.get_meta(tid).ok()?;
    match meta.get("todo")? {
        ValueOrContainer::Value(LoroValue::String(s)) => TodayTodoState::from_str_value(s.as_str()),
        _ => None,
    }
}

fn block_of(tree: &LoroTree, tid: TreeID) -> Option<TodayNodeBlock> {
    let meta = tree.get_meta(tid).ok()?;
    let string = |key: &str| match meta.get(key) {
        Some(ValueOrContainer::Value(LoroValue::String(s))) => Some(s.to_string()),
        _ => None,
    };
    read_today_node_block(string("kind").as_deref(), string("lang").as_deref())
}

fn image_of(tree: &LoroTree, tid: TreeID) -> Option<TodayImageRef> {
    let meta = tree.get_meta(tid).ok()?;
    match meta.get("image")? {
        ValueOrContainer::Value(value) => read_today_image_ref(&serde_json::Value::from(value)),
        ValueOrContainer::Container(_) => None,
    }
}

fn read_attrs_locked(tree: &LoroTree, tid: TreeID, guard: &mut OutlineCacheState) -> NodeAttrs {
    if let Some(cached) = guard.attr_cache.get(&tid) {
        return cached.clone();
    }
    if let Ok(meta) = tree.get_meta(tid) {
        guard.data_owner.insert(meta.id(), tid);
    }
    let attrs = NodeAttrs {
        collapsed: doc_fold(tree, tid),
        todo: todo_of(tree, tid),
        block: block_of(tree, tid),
        image: image_of(tree, tid),
    };
    guard.attr_cache.insert(tid, attrs.clone());
    attrs
}

fn cached_rich_locked(
    tree: &LoroTree,
    tid: TreeID,
    guard: &mut OutlineCacheState,
) -> TodayRichText {
    if let Some(cached) = guard.rich_cache.get(&tid) {
        return cached.clone();
    }
    let text = text_of(tree, tid);
    if let Some(text) = &text {
        guard.text_owner.insert(text.id(), tid);
    }
    let rich = table_rich(tree, tid)
        .unwrap_or_else(|| text.map(|text| read_today_text(&text)).unwrap_or_default());
    guard.rich_cache.insert(tid, rich.clone());
    rich
}

fn register_all_initial(tree: &LoroTree, guard: &mut OutlineCacheState) {
    fn visit(tree: &LoroTree, nodes: &[TreeID], guard: &mut OutlineCacheState) {
        for &tid in nodes {
            read_attrs_locked(tree, tid, guard);
            let children = tree.children(tid).unwrap_or_default();
            visit(tree, &children, guard);
        }
    }
    let roots = tree.roots();
    visit(tree, &roots, guard);
}

fn ensure_mirror_locked(tree: &LoroTree, guard: &mut OutlineCacheState) {
    if !guard.mirror_broken {
        return;
    }
    guard.kids.clear();
    fn mirror(
        tree: &LoroTree,
        key: Option<TreeID>,
        nodes: &[TreeID],
        guard: &mut OutlineCacheState,
    ) {
        guard.kids.insert(key, nodes.to_vec());
        for &tid in nodes {
            let children = tree.children(tid).unwrap_or_default();
            mirror(tree, Some(tid), &children, guard);
        }
    }
    let roots = tree.roots();
    mirror(tree, None, &roots, guard);
    guard.mirror_broken = false;
}
