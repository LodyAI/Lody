//! Incremental UniFFI 0.32.2 Today ABI exposing the 8 Today commands and 2 events
//! (`TodayPageUpdated` / `TodayDatesChanged`) backed by native Rust `lody_client::today`.

use crate::MobileLodyClient;
use crate::today_rich::{
    MobileTodayImage, MobileTodayNodeKind, MobileTodayTable, row_kind, row_table,
};
use crate::types::MobileClientError;
use lody_client::today::{
    MetaSessionTitleResolver, RepoTodayMetaStore, TodayAppendSessionResult, TodayBreadcrumb,
    TodayCommand, TodayCommandResult, TodayDatesChangedEvent, TodayEvent, TodayExtractResult,
    TodayFocusIntent, TodayListDatesResult, TodayManager, TodayMention, TodayMetaPort,
    TodayPageSnapshotPayload, TodayPasteKind, TodayRow, TodaySetTodoState, TodaySubtreePayload,
    TodaySyncState, TodayTitleResolverPort, TodayTodoState,
};
use lody_client::{ClientE2eeEngine, LodyClientRuntime};
use lody_ports::{ClockPort, WorkspaceId};
use loro_repo_client::RepoClient;
use std::sync::{Arc, Mutex};
use tokio::runtime::Handle;

macro_rules! map_enum_from {
    ($src:ty => $dst:ty { $($variant:ident),+ $(,)? }) => {
        impl From<$src> for $dst {
            fn from(value: $src) -> Self {
                match value {
                    $(<$src>::$variant => <$dst>::$variant,)+
                }
            }
        }
    };
}

macro_rules! map_record_from {
    ($src:ty => $dst:ty { $($field:ident),+ $(,)? }) => {
        impl From<$src> for $dst {
            fn from(value: $src) -> Self {
                Self { $($field: value.$field,)+ }
            }
        }
    };
}

/// To-do state of a Today outline row.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum MobileTodayTodoState {
    Todo,
    Done,
}

map_enum_from!(TodayTodoState => MobileTodayTodoState { Todo, Done });
map_enum_from!(MobileTodayTodoState => TodayTodoState { Todo, Done });

/// Target state accepted by `setTodo`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum MobileTodaySetTodoState {
    Todo,
    Done,
    None,
}

map_enum_from!(MobileTodaySetTodoState => TodaySetTodoState { Todo, Done, None });

/// Synchronization status of an open Today page.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum MobileTodaySyncState {
    Idle,
    Syncing,
    Live,
    Offline,
}

map_enum_from!(TodaySyncState => MobileTodaySyncState { Idle, Syncing, Live, Offline });

/// Paste insertion kind for `pasteText` / `pasteFragments`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum MobileTodayPasteKind {
    PageStart,
    PageEnd,
    After,
    Text,
}

map_enum_from!(MobileTodayPasteKind => TodayPasteKind { PageStart, PageEnd, After, Text });

/// Inline mention mark at UTF-16 offset `start` on a `U+FFFC` character.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileTodayMention {
    pub start: u32,
    pub kind: String,
    pub id: String,
}

impl TryFrom<TodayMention> for MobileTodayMention {
    type Error = MobileClientError;

    fn try_from(value: TodayMention) -> Result<Self, Self::Error> {
        Ok(Self {
            start: u32::try_from(value.start)
                .map_err(|_| MobileClientError::internal("mention start exceeds u32"))?,
            kind: value.kind,
            id: value.id,
        })
    }
}

impl From<MobileTodayMention> for TodayMention {
    fn from(value: MobileTodayMention) -> Self {
        Self {
            start: value.start as usize,
            kind: value.kind,
            id: value.id,
        }
    }
}

/// Rendered outline row inside a Today page snapshot or zoomed subtree.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileTodayRow {
    pub id: String,
    pub parent_id: Option<String>,
    pub depth: u32,
    pub text: String,
    pub mentions: Vec<MobileTodayMention>,
    pub collapsed: bool,
    pub has_children: bool,
    pub descendant_count: u32,
    pub todo: Option<MobileTodayTodoState>,
    /// Text, code block or table; render `text` accordingly (§4).
    pub kind: MobileTodayNodeKind,
    /// Code blocks: lowercase fence language, may be empty.
    pub lang: Option<String>,
    /// Table rows: the cells to render as a grid (`text` holds the GFM projection).
    pub table: Option<MobileTodayTable>,
    /// One image shown below the row text; resolve its file with `today_resolve_image`.
    pub image: Option<MobileTodayImage>,
}

impl TryFrom<TodayRow> for MobileTodayRow {
    type Error = MobileClientError;

    fn try_from(value: TodayRow) -> Result<Self, Self::Error> {
        let (kind, lang) = row_kind(value.block.as_ref());
        let table = row_table(kind, &value.text);
        let mentions = value
            .mentions
            .into_iter()
            .map(MobileTodayMention::try_from)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Self {
            id: value.id,
            parent_id: value.parent_id,
            depth: u32::try_from(value.depth)
                .map_err(|_| MobileClientError::internal("row depth exceeds u32"))?,
            text: value.text,
            mentions,
            collapsed: value.collapsed,
            has_children: value.has_children,
            descendant_count: u32::try_from(value.descendant_count)
                .map_err(|_| MobileClientError::internal("descendant_count exceeds u32"))?,
            todo: value.todo.map(Into::into),
            kind,
            lang,
            table,
            image: value.image.map(Into::into),
        })
    }
}

/// Focus change produced by a Today command or undo/redo step.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum MobileTodayFocusIntent {
    Caret {
        node_id: String,
        offset: Option<u32>,
        to_end: bool,
    },
    BlockSelect {
        node_ids: Vec<String>,
    },
}

impl TryFrom<TodayFocusIntent> for MobileTodayFocusIntent {
    type Error = MobileClientError;

    fn try_from(value: TodayFocusIntent) -> Result<Self, Self::Error> {
        match value {
            TodayFocusIntent::Caret {
                node_id,
                offset,
                to_end,
            } => Ok(Self::Caret {
                node_id,
                offset: offset
                    .map(|v| {
                        u32::try_from(v)
                            .map_err(|_| MobileClientError::internal("focus offset exceeds u32"))
                    })
                    .transpose()?,
                to_end,
            }),
            TodayFocusIntent::BlockSelect { node_ids } => Ok(Self::BlockSelect { node_ids }),
        }
    }
}

/// Ancestor breadcrumb item for zoomed Today subtrees.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileTodayBreadcrumb {
    pub id: String,
    pub text: String,
    pub mentions: Vec<MobileTodayMention>,
}

impl TryFrom<TodayBreadcrumb> for MobileTodayBreadcrumb {
    type Error = MobileClientError;

    fn try_from(value: TodayBreadcrumb) -> Result<Self, Self::Error> {
        Ok(Self {
            id: value.id,
            text: value.text,
            mentions: value
                .mentions
                .into_iter()
                .map(MobileTodayMention::try_from)
                .collect::<Result<Vec<_>, _>>()?,
        })
    }
}

/// Snapshot payload for `today_open_page`, `today_command`, and `TodayPageUpdated`.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileTodayPageSnapshotPayload {
    pub workspace_id: String,
    pub user_id: String,
    pub date: String,
    pub visible: Vec<MobileTodayRow>,
    pub is_empty: bool,
    pub can_undo: bool,
    pub can_redo: bool,
    pub sync_state: MobileTodaySyncState,
    pub revision: u64,
    pub focus_intent: Option<MobileTodayFocusIntent>,
    pub snapshot_base64: Option<String>,
}

impl TryFrom<TodayPageSnapshotPayload> for MobileTodayPageSnapshotPayload {
    type Error = MobileClientError;

    fn try_from(value: TodayPageSnapshotPayload) -> Result<Self, Self::Error> {
        Ok(Self {
            workspace_id: value.workspace_id,
            user_id: value.user_id,
            date: value.date,
            visible: value
                .visible
                .into_iter()
                .map(MobileTodayRow::try_from)
                .collect::<Result<Vec<_>, _>>()?,
            is_empty: value.is_empty,
            can_undo: value.can_undo,
            can_redo: value.can_redo,
            sync_state: value.sync_state.into(),
            revision: value.revision,
            focus_intent: value
                .focus_intent
                .map(MobileTodayFocusIntent::try_from)
                .transpose()?,
            snapshot_base64: value.snapshot_base64,
        })
    }
}

/// Zoomed subtree payload returned by `today_get_subtree`.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileTodaySubtreePayload {
    pub workspace_id: String,
    pub user_id: String,
    pub date: String,
    pub root_id: String,
    pub exists: bool,
    pub root: Option<MobileTodayRow>,
    pub breadcrumbs: Vec<MobileTodayBreadcrumb>,
    pub visible: Vec<MobileTodayRow>,
    pub is_empty: bool,
    pub can_undo: bool,
    pub can_redo: bool,
    pub sync_state: MobileTodaySyncState,
    pub revision: u64,
}

impl TryFrom<TodaySubtreePayload> for MobileTodaySubtreePayload {
    type Error = MobileClientError;

    fn try_from(value: TodaySubtreePayload) -> Result<Self, Self::Error> {
        Ok(Self {
            workspace_id: value.workspace_id,
            user_id: value.user_id,
            date: value.date,
            root_id: value.root_id,
            exists: value.exists,
            root: value.root.map(MobileTodayRow::try_from).transpose()?,
            breadcrumbs: value
                .breadcrumbs
                .into_iter()
                .map(MobileTodayBreadcrumb::try_from)
                .collect::<Result<Vec<_>, _>>()?,
            visible: value
                .visible
                .into_iter()
                .map(MobileTodayRow::try_from)
                .collect::<Result<Vec<_>, _>>()?,
            is_empty: value.is_empty,
            can_undo: value.can_undo,
            can_redo: value.can_redo,
            sync_state: value.sync_state.into(),
            revision: value.revision,
        })
    }
}

/// Result returned by `today_list_dates`.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileTodayListDatesResult {
    pub workspace_id: String,
    pub user_id: String,
    pub dates: Vec<String>,
}

map_record_from!(TodayListDatesResult => MobileTodayListDatesResult { workspace_id, user_id, dates });

/// Payload emitted inside [`MobileTodayEvent::TodayDatesChanged`].
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileTodayDatesChangedEvent {
    pub workspace_id: String,
    pub user_id: String,
    pub dates: Vec<String>,
}

map_record_from!(TodayDatesChangedEvent => MobileTodayDatesChangedEvent { workspace_id, user_id, dates });

/// All Today outline commands exported to mobile shells.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum MobileTodayCommand {
    SetSelection {
        node_id: Option<String>,
        anchor: Option<u32>,
        focus: Option<u32>,
        block_select: Option<Vec<String>>,
    },
    EditText {
        node_id: String,
        text: String,
        mentions: Vec<MobileTodayMention>,
        caret_offset: Option<u32>,
    },
    InsertFirst {
        text: Option<String>,
        parent_id: Option<String>,
    },
    Split {
        node_id: String,
        offset: u32,
        into_children: Option<bool>,
    },
    EnterOnEmpty {
        node_id: String,
        within: Option<String>,
    },
    MergeWithPrevious {
        node_id: String,
        within: Option<String>,
    },
    MergeWithNext {
        node_id: String,
        within: Option<String>,
    },
    Indent {
        ids: Vec<String>,
    },
    Outdent {
        ids: Vec<String>,
        within: Option<String>,
    },
    MoveUp {
        ids: Vec<String>,
    },
    MoveDown {
        ids: Vec<String>,
    },
    MoveTo {
        ids: Vec<String>,
        parent_id: Option<String>,
        index: u32,
    },
    MoveAcross {
        ids: Vec<String>,
        target_date: String,
        parent_id: Option<String>,
        index: Option<u32>,
        within: Option<String>,
    },
    CycleTodo {
        ids: Vec<String>,
    },
    SetTodo {
        ids: Vec<String>,
        state: MobileTodaySetTodoState,
    },
    SetCollapsed {
        node_id: String,
        collapsed: bool,
    },
    DeleteNodes {
        ids: Vec<String>,
        within: Option<String>,
    },
    InsertMention {
        node_id: String,
        offset: u32,
        delete_count: u32,
        kind: String,
        id: String,
    },
    InsertMentionNode {
        parent_id: Option<String>,
        index: u32,
        kind: String,
        id: String,
    },
    ConvertToMention {
        node_id: String,
        kind: String,
        id: String,
        expected_text: String,
        expected_mentions: Vec<MobileTodayMention>,
    },
    PasteText {
        position_kind: MobileTodayPasteKind,
        node_id: Option<String>,
        offset: Option<u32>,
        text: String,
    },
    PasteFragments {
        position_kind: MobileTodayPasteKind,
        node_id: Option<String>,
        offset: Option<u32>,
        fragments_json: String,
    },
    Undo,
    Redo,
}

impl From<MobileTodayCommand> for TodayCommand {
    fn from(cmd: MobileTodayCommand) -> Self {
        match cmd {
            MobileTodayCommand::SetSelection {
                node_id,
                anchor,
                focus,
                block_select,
            } => Self::SetSelection {
                node_id,
                anchor: anchor.map(|v| v as usize),
                focus: focus.map(|v| v as usize),
                block_select,
            },
            MobileTodayCommand::EditText {
                node_id,
                text,
                mentions,
                caret_offset,
            } => Self::EditText {
                node_id,
                text,
                mentions: mentions.into_iter().map(Into::into).collect(),
                caret_offset: caret_offset.map(|v| v as usize),
            },
            MobileTodayCommand::InsertFirst { text, parent_id } => {
                Self::InsertFirst { text, parent_id }
            }
            MobileTodayCommand::Split {
                node_id,
                offset,
                into_children,
            } => Self::Split {
                node_id,
                offset: offset as usize,
                into_children,
            },
            MobileTodayCommand::EnterOnEmpty { node_id, within } => {
                Self::EnterOnEmpty { node_id, within }
            }
            MobileTodayCommand::MergeWithPrevious { node_id, within } => {
                Self::MergeWithPrevious { node_id, within }
            }
            MobileTodayCommand::MergeWithNext { node_id, within } => {
                Self::MergeWithNext { node_id, within }
            }
            MobileTodayCommand::Indent { ids } => Self::Indent { ids },
            MobileTodayCommand::Outdent { ids, within } => Self::Outdent { ids, within },
            MobileTodayCommand::MoveUp { ids } => Self::MoveUp { ids },
            MobileTodayCommand::MoveDown { ids } => Self::MoveDown { ids },
            MobileTodayCommand::MoveTo {
                ids,
                parent_id,
                index,
            } => Self::MoveTo {
                ids,
                parent_id,
                index: index as usize,
            },
            MobileTodayCommand::MoveAcross {
                ids,
                target_date,
                parent_id,
                index,
                within,
            } => Self::MoveAcross {
                ids,
                target_date,
                parent_id,
                index: index.map(|v| v as usize),
                within,
            },
            MobileTodayCommand::CycleTodo { ids } => Self::CycleTodo { ids },
            MobileTodayCommand::SetTodo { ids, state } => Self::SetTodo {
                ids,
                state: state.into(),
            },
            MobileTodayCommand::SetCollapsed { node_id, collapsed } => {
                Self::SetCollapsed { node_id, collapsed }
            }
            MobileTodayCommand::DeleteNodes { ids, within } => Self::DeleteNodes { ids, within },
            MobileTodayCommand::InsertMention {
                node_id,
                offset,
                delete_count,
                kind,
                id,
            } => Self::InsertMention {
                node_id,
                offset: offset as usize,
                delete_count: delete_count as usize,
                kind,
                id,
            },
            MobileTodayCommand::InsertMentionNode {
                parent_id,
                index,
                kind,
                id,
            } => Self::InsertMentionNode {
                parent_id,
                index: index as usize,
                kind,
                id,
            },
            MobileTodayCommand::ConvertToMention {
                node_id,
                kind,
                id,
                expected_text,
                expected_mentions,
            } => Self::ConvertToMention {
                node_id,
                kind,
                id,
                expected_text,
                expected_mentions: expected_mentions.into_iter().map(Into::into).collect(),
            },
            MobileTodayCommand::PasteText {
                position_kind,
                node_id,
                offset,
                text,
            } => Self::PasteText {
                position_kind: position_kind.into(),
                node_id,
                offset: offset.map(|v| v as usize),
                text,
            },
            MobileTodayCommand::PasteFragments {
                position_kind,
                node_id,
                offset,
                fragments_json,
            } => Self::PasteFragments {
                position_kind: position_kind.into(),
                node_id,
                offset: offset.map(|v| v as usize),
                fragments_json,
            },
            MobileTodayCommand::Undo => Self::Undo,
            MobileTodayCommand::Redo => Self::Redo,
        }
    }
}

/// Result returned by `today_command`.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileTodayCommandResult {
    pub changed: bool,
    pub page: MobileTodayPageSnapshotPayload,
    pub other_page: Option<MobileTodayPageSnapshotPayload>,
}

impl TryFrom<TodayCommandResult> for MobileTodayCommandResult {
    type Error = MobileClientError;

    fn try_from(value: TodayCommandResult) -> Result<Self, Self::Error> {
        Ok(Self {
            changed: value.changed,
            page: value.page.try_into()?,
            other_page: value.other_page.map(TryInto::try_into).transpose()?,
        })
    }
}

/// Result returned by `today_extract`.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileTodayExtractResult {
    pub fragments_json: String,
    pub markdown: String,
    pub markdown_with_ancestors: Option<String>,
}

map_record_from!(TodayExtractResult => MobileTodayExtractResult { fragments_json, markdown, markdown_with_ancestors });

/// Result returned by `today_append_session`.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileTodayAppendSessionResult {
    pub node_id: String,
    pub snapshot_base64: Option<String>,
}

map_record_from!(TodayAppendSessionResult => MobileTodayAppendSessionResult { node_id, snapshot_base64 });

/// The two incremental Today events pushed to [`MobileTodayEventListener`].
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum MobileTodayEvent {
    TodayPageUpdated {
        payload: MobileTodayPageSnapshotPayload,
    },
    TodayDatesChanged {
        event: MobileTodayDatesChangedEvent,
    },
}

/// Host listener receiving `TodayPageUpdated` and `TodayDatesChanged` events.
#[uniffi::export(callback_interface)]
pub trait MobileTodayEventListener: Send + Sync {
    fn on_today_event(&self, event: MobileTodayEvent);
}

pub(crate) struct MobileTodayState {
    pub(crate) manager: Arc<TodayManager>,
    listener: Arc<Mutex<Option<Arc<dyn MobileTodayEventListener>>>>,
    repo_meta: Option<Arc<RepoTodayMetaStore>>,
    title_resolver: Option<Arc<MetaSessionTitleResolver>>,
}

impl MobileTodayState {
    pub(crate) fn new(clock: Arc<dyn ClockPort>) -> Self {
        let manager = Arc::new(TodayManager::new(clock));
        Self::from_manager(manager, None, None)
    }

    pub(crate) fn new_with_repo(
        clock: Arc<dyn ClockPort>,
        repo_client: Arc<RepoClient>,
        runtime_handle: Handle,
    ) -> Self {
        let repo_meta = Arc::new(RepoTodayMetaStore::new(
            Arc::clone(&repo_client),
            runtime_handle.clone(),
        ));
        let title_resolver = Arc::new(MetaSessionTitleResolver::new(
            Arc::clone(&repo_client),
            runtime_handle,
        ));
        let manager = Arc::new(
            TodayManager::with_ports(
                clock,
                Arc::clone(&repo_meta) as Arc<dyn TodayMetaPort>,
                Arc::clone(&title_resolver) as Arc<dyn TodayTitleResolverPort>,
            )
            .with_repo_client(repo_client),
        );
        Self::from_manager(manager, Some(repo_meta), Some(title_resolver))
    }

    fn from_manager(
        manager: Arc<TodayManager>,
        repo_meta: Option<Arc<RepoTodayMetaStore>>,
        title_resolver: Option<Arc<MetaSessionTitleResolver>>,
    ) -> Self {
        let listener: Arc<Mutex<Option<Arc<dyn MobileTodayEventListener>>>> =
            Arc::new(Mutex::new(None));
        let listener_for_cb = Arc::clone(&listener);
        manager.add_event_listener(Arc::new(move |ev| {
            let target = listener_for_cb
                .lock()
                .ok()
                .and_then(|guard| guard.as_ref().map(Arc::clone));
            let Some(cb) = target else {
                return;
            };
            let converted = match ev {
                TodayEvent::TodayPageUpdated(payload) => match payload.try_into() {
                    Ok(p) => MobileTodayEvent::TodayPageUpdated { payload: p },
                    Err(err) => {
                        tracing::warn!(error = %err, "failed to convert TodayPageUpdated event");
                        return;
                    }
                },
                TodayEvent::TodayDatesChanged(event) => MobileTodayEvent::TodayDatesChanged {
                    event: event.into(),
                },
            };
            cb.on_today_event(converted);
        }));
        Self {
            manager,
            listener,
            repo_meta,
            title_resolver,
        }
    }

    pub(crate) fn attach_runtime(
        &self,
        repo_client: Arc<RepoClient>,
        e2ee_engine: Option<Arc<dyn ClientE2eeEngine>>,
        remote_id: Option<String>,
        runtime: &Arc<LodyClientRuntime>,
    ) {
        if let Some(ref meta) = self.repo_meta {
            meta.attach_e2ee_engine(e2ee_engine.clone());
            meta.attach_remote_id(remote_id.clone());
            meta.attach_runtime(runtime);
        }
        if let Some(ref resolver) = self.title_resolver {
            resolver.attach_runtime(runtime);
        }
        self.manager.attach_runtime(runtime);
        self.manager
            .attach_repo_client(repo_client, e2ee_engine, remote_id);
        self.manager.start_meta_watcher();
    }

    pub(crate) fn close_all(&self) {
        if let Err(err) = self.manager.close_all() {
            tracing::warn!(error = %err, "failed to close Today pages");
        }
    }
}

impl MobileLodyClient {
    fn require_plaintext_today_workspace(
        &self,
        workspace_id: &str,
    ) -> Result<(), MobileClientError> {
        if workspace_id.trim().is_empty() {
            return Err(MobileClientError::invalid_input(
                "workspace_id must not be empty",
            ));
        }
        let ws_id = WorkspaceId(workspace_id.to_string());
        drop(self.check_inbound_gate(&ws_id, &[])?);
        Ok(())
    }
}

#[uniffi::export]
impl MobileLodyClient {
    /// Registers or clears the listener for `TodayPageUpdated` and `TodayDatesChanged` events.
    pub fn set_today_event_listener(&self, listener: Option<Box<dyn MobileTodayEventListener>>) {
        if let Ok(mut guard) = self.today.listener.lock() {
            *guard = listener.map(Arc::from);
        }
        let _rt = self.tokio_runtime.enter();
        self.today.manager.start_meta_watcher();
    }

    /// Lists registered non-empty Today dates (`YYYY-MM-DD`, newest first) for a member.
    pub fn today_list_dates(
        &self,
        workspace_id: String,
        user_id: String,
    ) -> Result<MobileTodayListDatesResult, MobileClientError> {
        self.ensure_ready()?;
        self.require_plaintext_today_workspace(&workspace_id)?;
        let _rt = self.tokio_runtime.enter();
        self.today.manager.start_meta_watcher();
        let res = self.today.manager.list_dates(&workspace_id, &user_id)?;
        Ok(res.into())
    }

    /// Opens a native Rust `TodayOutline` page, optionally seeded from cached Loro snapshot bytes.
    pub fn today_open_page(
        &self,
        workspace_id: String,
        user_id: String,
        date: String,
        cached_snapshot_base64: Option<String>,
    ) -> Result<MobileTodayPageSnapshotPayload, MobileClientError> {
        self.ensure_ready()?;
        self.require_plaintext_today_workspace(&workspace_id)?;
        let payload = if self.today.manager.has_repo_client() {
            let seeded = if let Some(ref b64) = cached_snapshot_base64 {
                drop(
                    self.today
                        .manager
                        .open_page(&workspace_id, &user_id, &date, Some(b64))?,
                );
                true
            } else {
                false
            };
            let mgr = Arc::clone(&self.today.manager);
            let synced = self.tokio_runtime.block_on(mgr.open_page_synced(
                &workspace_id,
                &user_id,
                &date,
            ))?;
            if seeded {
                self.tokio_runtime.block_on(self.today.manager.sync_page(
                    &workspace_id,
                    &user_id,
                    &date,
                ))?
            } else {
                synced
            }
        } else {
            self.today.manager.open_page(
                &workspace_id,
                &user_id,
                &date,
                cached_snapshot_base64.as_deref(),
            )?
        };
        payload.try_into()
    }

    /// Closes one open Today page and clears any linked cross-day undo involving it.
    pub fn today_close_page(
        &self,
        workspace_id: String,
        user_id: String,
        date: String,
    ) -> Result<(), MobileClientError> {
        self.today
            .manager
            .close_page(&workspace_id, &user_id, &date)?;
        Ok(())
    }

    /// Closes all open Today pages and clears linked undo history.
    pub fn today_close_all(&self) -> Result<(), MobileClientError> {
        self.today.manager.close_all()?;
        Ok(())
    }

    /// Returns a zoomed subtree projection and ancestor breadcrumbs for `root_id`.
    pub fn today_get_subtree(
        &self,
        workspace_id: String,
        user_id: String,
        date: String,
        root_id: String,
    ) -> Result<MobileTodaySubtreePayload, MobileClientError> {
        self.ensure_ready()?;
        self.require_plaintext_today_workspace(&workspace_id)?;
        let payload = self
            .today
            .manager
            .get_subtree(&workspace_id, &user_id, &date, &root_id)?;
        payload.try_into()
    }

    /// Executes a Today outline/undo command on an open page.
    pub fn today_command(
        &self,
        workspace_id: String,
        user_id: String,
        date: String,
        command: MobileTodayCommand,
    ) -> Result<MobileTodayCommandResult, MobileClientError> {
        self.ensure_ready()?;
        self.require_writable_for(&workspace_id)?;
        self.require_plaintext_today_workspace(&workspace_id)?;
        let result =
            self.today
                .manager
                .run_command(&workspace_id, &user_id, &date, command.into())?;
        if result.changed && self.today.manager.has_repo_client() {
            self.tokio_runtime
                .block_on(
                    self.today
                        .manager
                        .flush_page_updates(&workspace_id, &user_id, &date),
                )?;
            if let Some(ref other) = result.other_page {
                self.tokio_runtime
                    .block_on(self.today.manager.flush_page_updates(
                        &workspace_id,
                        &user_id,
                        &other.date,
                    ))?;
            }
        }
        result.try_into()
    }

    /// Extracts fragments JSON and Markdown for `ids` (optionally wrapped in ancestors).
    pub fn today_extract(
        &self,
        workspace_id: String,
        user_id: String,
        date: String,
        ids: Vec<String>,
        include_ancestors: bool,
    ) -> Result<MobileTodayExtractResult, MobileClientError> {
        self.ensure_ready()?;
        self.require_plaintext_today_workspace(&workspace_id)?;
        let result =
            self.today
                .manager
                .extract(&workspace_id, &user_id, &date, &ids, include_ancestors)?;
        Ok(result.into())
    }

    /// Appends a session mention root node to a Today page (Chats "Add to Today").
    pub fn today_append_session(
        &self,
        workspace_id: String,
        user_id: String,
        date: String,
        session_id: String,
        cached_snapshot_base64: Option<String>,
    ) -> Result<MobileTodayAppendSessionResult, MobileClientError> {
        self.ensure_ready()?;
        self.require_writable_for(&workspace_id)?;
        self.require_plaintext_today_workspace(&workspace_id)?;
        let result = if self.today.manager.has_repo_client() {
            let mgr = Arc::clone(&self.today.manager);
            self.tokio_runtime.block_on(mgr.append_session_synced(
                &workspace_id,
                &user_id,
                &date,
                &session_id,
                cached_snapshot_base64.as_deref(),
            ))?
        } else {
            self.today.manager.append_session(
                &workspace_id,
                &user_id,
                &date,
                &session_id,
                cached_snapshot_base64.as_deref(),
            )?
        };
        Ok(result.into())
    }
}
