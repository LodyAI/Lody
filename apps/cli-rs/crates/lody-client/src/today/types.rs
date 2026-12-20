use chrono::NaiveDate;
use lody_ports::{PortError, PortErrorKind, PortResult, encode_uri_component};
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use std::fmt;

/// Root `LoroTree` container name inside each Today `LoroDoc`.
pub const TODAY_OUTLINE_TREE: &str = "outline";
/// Local edit commit origin for undoable outline mutations.
pub const TODAY_OUTLINE_EDIT_ORIGIN: &str = "today:edit";
/// Fold toggle commit origin (`sys:` prefix keeps folds out of undo history).
pub const TODAY_OUTLINE_FOLD_ORIGIN: &str = "sys:today-fold";
/// Fractional-index jitter matching `today-outline.ts`.
pub const TODAY_FRACTIONAL_INDEX_JITTER: u8 = 4;

/// The single Unicode object replacement character representing a mention in node text.
pub const TODAY_MENTION_CHAR: char = '\u{FFFC}';
/// UTF-8 string form of [`TODAY_MENTION_CHAR`].
pub const TODAY_MENTION_STR: &str = "\u{FFFC}";
/// LoroText mark key carrying `{ kind, id }`.
pub const TODAY_MENTION_MARK: &str = "mention";

/// Prefix for Today Loro document IDs (`today-<encodedUserId>-<YYYY-MM-DD>`).
pub const TODAY_DOC_PREFIX: &str = "today-";
/// Loro Streams segment for Today documents (`<workspaceId>:td:<encodedUserId>:<YYYY-MM-DD>`).
pub const LORO_TODAY_STREAM_SEGMENT: &str = "td";
/// Default typing idle gap in milliseconds before closing an undo typing group.
pub const TODAY_TYPING_GROUP_IDLE_MS: u64 = 1000;
/// Retained for public module export compatibility; local Today snapshots are uncapped.
pub const MAX_TODAY_DOC_BYTES: usize = usize::MAX;

const TODAY_DATE_LENGTH: usize = 10;

/// Validated calendar date in `YYYY-MM-DD` form.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct TodayDate(String);

impl TodayDate {
    /// Parses a `YYYY-MM-DD` string, rejecting impossible calendar dates like `2026-02-30`.
    pub fn parse(value: &str) -> Option<Self> {
        if value.len() != TODAY_DATE_LENGTH || !value.is_ascii() {
            return None;
        }
        let bytes = value.as_bytes();
        if bytes[4] != b'-' || bytes[7] != b'-' {
            return None;
        }
        if !bytes[..4].iter().all(u8::is_ascii_digit)
            || !bytes[5..7].iter().all(u8::is_ascii_digit)
            || !bytes[8..10].iter().all(u8::is_ascii_digit)
        {
            return None;
        }
        NaiveDate::parse_from_str(value, "%Y-%m-%d").ok()?;
        Some(Self(value.to_string()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn into_string(self) -> String {
        self.0
    }
}

impl fmt::Display for TodayDate {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Parses a real calendar date in `YYYY-MM-DD` form.
pub fn parse_today_date(value: &str) -> Option<TodayDate> {
    TodayDate::parse(value)
}

/// Encodes a user ID with canonical `encodeURIComponent` semantics.
pub fn encode_today_user_id(user_id: &str) -> String {
    encode_uri_component(user_id)
}

/// Returns the document ID prefix (`today-<encodedUserId>-`) for scanning user pages.
pub fn get_today_doc_id_prefix(user_id: &str) -> String {
    format!("{TODAY_DOC_PREFIX}{}-", encode_today_user_id(user_id))
}

/// Builds a canonical Today document ID (`today-<encodedUserId>-<YYYY-MM-DD>`).
pub fn get_today_doc_id(user_id: &str, date: &TodayDate) -> PortResult<String> {
    if user_id.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Today page id requires a user id",
        ));
    }
    Ok(format!("{}{}", get_today_doc_id_prefix(user_id), date))
}

/// Parsed identity of a Today document ID.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedTodayDocId {
    pub user_id: String,
    pub date: TodayDate,
}

/// Parses a Today document ID, enforcing canonical `encodeURIComponent` encoding.
pub fn parse_today_doc_id(doc_id: &str) -> Option<ParsedTodayDocId> {
    let rest = doc_id.strip_prefix(TODAY_DOC_PREFIX)?;
    if rest.len() < TODAY_DATE_LENGTH + 2 {
        return None;
    }
    let split_at = rest.len().checked_sub(TODAY_DATE_LENGTH)?;
    if !rest.is_char_boundary(split_at) {
        return None;
    }
    let (prefix_with_dash, date_part) = rest.split_at(split_at);
    let date = parse_today_date(date_part)?;
    let encoded_user = prefix_with_dash.strip_suffix('-')?;
    let user_id = percent_decode_str(encoded_user)
        .decode_utf8()
        .ok()?
        .into_owned();
    if user_id.is_empty() || encode_today_user_id(&user_id) != encoded_user {
        return None;
    }
    Some(ParsedTodayDocId { user_id, date })
}

/// Returns `true` only if `doc_id` parses as a Today document owned by `user_id`.
pub fn is_today_doc_of_user(doc_id: &str, user_id: &str) -> bool {
    parse_today_doc_id(doc_id).is_some_and(|parsed| parsed.user_id == user_id)
}

/// Builds the Loro Streams stream ID for a Today document.
pub fn get_loro_today_stream_id(workspace_id: &str, user_id: &str, date: &TodayDate) -> String {
    format!(
        "{workspace_id}:{LORO_TODAY_STREAM_SEGMENT}:{}:{date}",
        encode_today_user_id(user_id)
    )
}

/// Builds a `lody://today/<userId>/<date>?workspace=<id>` deep link.
pub fn build_today_link(workspace_id: &str, user_id: &str, date: &TodayDate) -> String {
    format!(
        "lody://today/{}/{}?workspace={}",
        encode_today_user_id(user_id),
        date,
        encode_uri_component(workspace_id)
    )
}

/// To-do state stored on an outline node.
pub use lody_core::today::TodayTodoState;
pub use lody_core::today::{TodayImageRef, TodayNodeBlock};

/// Cycles a to-do state (`None -> Todo -> Done -> None`).
pub fn next_today_todo_state(state: Option<TodayTodoState>) -> Option<TodayTodoState> {
    match state {
        None => Some(TodayTodoState::Todo),
        Some(TodayTodoState::Todo) => Some(TodayTodoState::Done),
        Some(TodayTodoState::Done) => None,
    }
}

/// Target state accepted by `setTodo` command.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TodaySetTodoState {
    Todo,
    Done,
    None,
}

impl From<TodaySetTodoState> for Option<TodayTodoState> {
    fn from(value: TodaySetTodoState) -> Self {
        match value {
            TodaySetTodoState::Todo => Some(TodayTodoState::Todo),
            TodaySetTodoState::Done => Some(TodayTodoState::Done),
            TodaySetTodoState::None => None,
        }
    }
}

/// Synchronization status of an open Today page.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TodaySyncState {
    Idle,
    Syncing,
    Live,
    Offline,
}

/// Mention target `{ kind, id }` without text offset.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayMentionTarget {
    pub kind: String,
    pub id: String,
}

/// Mention embedded at UTF-16 offset `start` on a `U+FFFC` character.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayMention {
    pub start: usize,
    pub kind: String,
    pub id: String,
}

/// Rich text content (UTF-8 string with UTF-16 mention offsets ordered by `start`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayRichText {
    pub text: String,
    #[serde(default)]
    pub mentions: Vec<TodayMention>,
}

/// Outline node view returned by `TodayOutline`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayNodeView {
    pub id: String,
    pub parent_id: Option<String>,
    pub depth: usize,
    pub text: String,
    pub mentions: Vec<TodayMention>,
    pub collapsed: bool,
    pub has_children: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub todo: Option<TodayTodoState>,
    /// A code or table block (`kind`/`lang`); absent for text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block: Option<TodayNodeBlock>,
    /// The node's image (`image` data key), validated; absent when missing or malformed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<TodayImageRef>,
}

/// Snapshot of visible rows for a Today page or zoomed subtree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayPageSnapshot {
    pub visible: Vec<TodayNodeView>,
    pub is_empty: bool,
    /// Monotonically advances whenever visible row order or nesting may have changed.
    pub layout_id: u64,
}

/// Serializable outline subtree fragment used by `extract`, `paste`, and `moveAcross`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayFragment {
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mentions: Vec<TodayMention>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collapsed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub todo: Option<TodayTodoState>,
    /// A code or table block (`kind`/`lang`); absent for text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block: Option<TodayNodeBlock>,
    /// The node's image (`image` data key), validated; absent when missing or malformed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<TodayImageRef>,
    #[serde(default)]
    pub children: Vec<TodayFragment>,
}

impl TodayFragment {
    pub fn to_rich(&self) -> TodayRichText {
        TodayRichText {
            text: self.text.clone(),
            mentions: self.mentions.clone(),
        }
    }
}

/// Caret offset returned inside [`FocusIntent`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FocusOffset {
    Index(usize),
    End,
}

/// Focus change produced by an outline mutation or undo/redo step.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FocusIntent {
    Caret {
        node_id: String,
        offset: FocusOffset,
    },
    BlockSelect {
        node_ids: Vec<String>,
    },
}

/// Insertion target for [`crate::today::TodayOutline::paste`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TodayPastePosition {
    PageStart,
    PageEnd,
    After { node_id: String },
    Text { node_id: String, offset: usize },
}

/// Structural move target for `moveTo`, `insertFragments`, and `insertMentionNode`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayMoveTarget {
    pub parent_id: Option<String>,
    pub index: usize,
}

/// Selection state recorded with [`crate::today::TodayPageUndo`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TodaySelection {
    Caret {
        node_id: String,
        anchor: usize,
        focus: usize,
    },
    BlockSelect {
        node_ids: Vec<String>,
    },
}

/// Contract row emitted in snapshot and subtree payloads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayRow {
    pub id: String,
    pub parent_id: Option<String>,
    pub depth: usize,
    pub text: String,
    pub mentions: Vec<TodayMention>,
    pub collapsed: bool,
    pub has_children: bool,
    pub descendant_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub todo: Option<TodayTodoState>,
    /// A code or table block (`kind`/`lang`); absent for text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block: Option<TodayNodeBlock>,
    /// The node's image (`image` data key), validated; absent when missing or malformed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<TodayImageRef>,
}

/// Contract focus intent emitted to UI shells.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TodayFocusIntent {
    Caret {
        #[serde(rename = "nodeId")]
        node_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        offset: Option<usize>,
        #[serde(rename = "toEnd")]
        to_end: bool,
    },
    BlockSelect {
        #[serde(rename = "nodeIds")]
        node_ids: Vec<String>,
    },
}

impl From<FocusIntent> for TodayFocusIntent {
    fn from(intent: FocusIntent) -> Self {
        match intent {
            FocusIntent::Caret {
                node_id,
                offset: FocusOffset::End,
            } => Self::Caret {
                node_id,
                offset: None,
                to_end: true,
            },
            FocusIntent::Caret {
                node_id,
                offset: FocusOffset::Index(pos),
            } => Self::Caret {
                node_id,
                offset: Some(pos),
                to_end: false,
            },
            FocusIntent::BlockSelect { node_ids } => Self::BlockSelect { node_ids },
        }
    }
}

/// Ancestor breadcrumb item for zoomed subtrees.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayBreadcrumb {
    pub id: String,
    pub text: String,
    pub mentions: Vec<TodayMention>,
}

/// Snapshot payload for `today_open_page`, `today_command`, and `TodayPageUpdated`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayPageSnapshotPayload {
    pub workspace_id: String,
    pub user_id: String,
    pub date: String,
    pub visible: Vec<TodayRow>,
    pub is_empty: bool,
    pub can_undo: bool,
    pub can_redo: bool,
    pub sync_state: TodaySyncState,
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focus_intent: Option<TodayFocusIntent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_base64: Option<String>,
}

/// Zoomed subtree payload returned by `today_get_subtree`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodaySubtreePayload {
    pub workspace_id: String,
    pub user_id: String,
    pub date: String,
    pub root_id: String,
    pub exists: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root: Option<TodayRow>,
    pub breadcrumbs: Vec<TodayBreadcrumb>,
    pub visible: Vec<TodayRow>,
    pub is_empty: bool,
    pub can_undo: bool,
    pub can_redo: bool,
    pub sync_state: TodaySyncState,
    pub revision: u64,
}

/// Result returned by `today_list_dates`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayListDatesResult {
    pub workspace_id: String,
    pub user_id: String,
    pub dates: Vec<String>,
}

/// Event payload emitted when a user's registered Today dates change.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayDatesChangedEvent {
    pub workspace_id: String,
    pub user_id: String,
    pub dates: Vec<String>,
}

/// Paste target kind matching `TodayPasteKind` in `contract/today.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TodayPasteKind {
    PageStart,
    PageEnd,
    After,
    Text,
}

/// All Today outline commands matching `contract/today.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum TodayCommand {
    SetSelection {
        #[serde(default, rename = "nodeId")]
        node_id: Option<String>,
        #[serde(default)]
        anchor: Option<usize>,
        #[serde(default)]
        focus: Option<usize>,
        #[serde(default, rename = "blockSelect")]
        block_select: Option<Vec<String>>,
    },
    EditText {
        #[serde(rename = "nodeId")]
        node_id: String,
        text: String,
        mentions: Vec<TodayMention>,
        #[serde(default, rename = "caretOffset")]
        caret_offset: Option<usize>,
    },
    InsertFirst {
        #[serde(default)]
        text: Option<String>,
        #[serde(default, rename = "parentId")]
        parent_id: Option<String>,
    },
    Split {
        #[serde(rename = "nodeId")]
        node_id: String,
        offset: usize,
        #[serde(default, rename = "intoChildren")]
        into_children: Option<bool>,
    },
    EnterOnEmpty {
        #[serde(rename = "nodeId")]
        node_id: String,
        #[serde(default)]
        within: Option<String>,
    },
    MergeWithPrevious {
        #[serde(rename = "nodeId")]
        node_id: String,
        #[serde(default)]
        within: Option<String>,
    },
    MergeWithNext {
        #[serde(rename = "nodeId")]
        node_id: String,
        #[serde(default)]
        within: Option<String>,
    },
    Indent {
        ids: Vec<String>,
    },
    Outdent {
        ids: Vec<String>,
        #[serde(default)]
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
        #[serde(rename = "parentId")]
        parent_id: Option<String>,
        index: usize,
    },
    MoveAcross {
        ids: Vec<String>,
        #[serde(rename = "targetDate")]
        target_date: String,
        #[serde(default, rename = "parentId")]
        parent_id: Option<String>,
        #[serde(default)]
        index: Option<usize>,
        #[serde(default)]
        within: Option<String>,
    },
    CycleTodo {
        ids: Vec<String>,
    },
    SetTodo {
        ids: Vec<String>,
        state: TodaySetTodoState,
    },
    SetCollapsed {
        #[serde(rename = "nodeId")]
        node_id: String,
        collapsed: bool,
    },
    DeleteNodes {
        ids: Vec<String>,
        #[serde(default)]
        within: Option<String>,
    },
    InsertMention {
        #[serde(rename = "nodeId")]
        node_id: String,
        offset: usize,
        #[serde(rename = "deleteCount")]
        delete_count: usize,
        kind: String,
        id: String,
    },
    InsertMentionNode {
        #[serde(rename = "parentId")]
        parent_id: Option<String>,
        index: usize,
        kind: String,
        id: String,
    },
    ConvertToMention {
        #[serde(rename = "nodeId")]
        node_id: String,
        kind: String,
        id: String,
        #[serde(rename = "expectedText")]
        expected_text: String,
        #[serde(rename = "expectedMentions")]
        expected_mentions: Vec<TodayMention>,
    },
    PasteText {
        #[serde(rename = "positionKind")]
        position_kind: TodayPasteKind,
        #[serde(default, rename = "nodeId")]
        node_id: Option<String>,
        #[serde(default)]
        offset: Option<usize>,
        text: String,
    },
    PasteFragments {
        #[serde(rename = "positionKind")]
        position_kind: TodayPasteKind,
        #[serde(default, rename = "nodeId")]
        node_id: Option<String>,
        #[serde(default)]
        offset: Option<usize>,
        #[serde(rename = "fragmentsJson")]
        fragments_json: String,
    },
    Undo,
    Redo,
}

/// Result returned by `today_command`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayCommandResult {
    pub changed: bool,
    pub page: TodayPageSnapshotPayload,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub other_page: Option<TodayPageSnapshotPayload>,
}

/// Result returned by `today_extract`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayExtractResult {
    pub fragments_json: String,
    pub markdown: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub markdown_with_ancestors: Option<String>,
}

/// Result returned by `today_append_session`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayAppendSessionResult {
    pub node_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_base64: Option<String>,
}

/// Events emitted by [`crate::today::TodayManager`] to mobile/desktop hosts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "camelCase")]
pub enum TodayEvent {
    TodayPageUpdated(TodayPageSnapshotPayload),
    TodayDatesChanged(TodayDatesChangedEvent),
}
