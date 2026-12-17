//! Native Rust Today outline CRDT engine (`today-outline.ts` + `today.ts` port)
//! over `loro::LoroDoc` (`LoroTree` + `LoroText` + `U+FFFC` mention marks + `UndoManager`).

pub mod assets;
pub mod manager;
pub mod outline;
pub mod repo_meta;
pub mod rich_text;
pub mod types;
pub mod undo;

pub use manager::{
    InMemoryTodayMetaStore, NoopTodayTitleResolver, TodayEventCallback, TodayManager,
    TodayMetaPort, TodayTitleResolverPort,
};
pub use outline::{TodayOutline, ViewChangeListener};
pub use repo_meta::{MetaSessionTitleResolver, RepoTodayMetaStore};
pub use rich_text::{
    configure_today_text_styles, diff_minimal_rich_text, hydrate_session_links_in_fragments,
    insert_today_rich, mention_rich, parse_session_links_in_rich_text, parse_today_paste,
    parse_today_paste_text, read_today_text, same_today_rich, serialize_fragments_to_markdown,
    serialize_rich_text_to_markdown, slice_today_rich, utf16_len,
};
pub use types::{
    FocusIntent, FocusOffset, LORO_TODAY_STREAM_SEGMENT, MAX_TODAY_DOC_BYTES, TODAY_DOC_PREFIX,
    TODAY_FRACTIONAL_INDEX_JITTER, TODAY_MENTION_CHAR, TODAY_MENTION_MARK, TODAY_MENTION_STR,
    TODAY_OUTLINE_EDIT_ORIGIN, TODAY_OUTLINE_FOLD_ORIGIN, TODAY_OUTLINE_TREE,
    TODAY_TYPING_GROUP_IDLE_MS, TodayAppendSessionResult, TodayBreadcrumb, TodayCommand,
    TodayCommandResult, TodayDate, TodayDatesChangedEvent, TodayEvent, TodayExtractResult,
    TodayFocusIntent, TodayFragment, TodayListDatesResult, TodayMention, TodayMentionTarget,
    TodayMoveTarget, TodayNodeView, TodayPageSnapshot, TodayPageSnapshotPayload, TodayPasteKind,
    TodayPastePosition, TodayRichText, TodayRow, TodaySelection, TodaySetTodoState,
    TodaySubtreePayload, TodaySyncState, TodayTodoState, build_today_link, encode_today_user_id,
    get_loro_today_stream_id, get_today_doc_id, get_today_doc_id_prefix, is_today_doc_of_user,
    next_today_todo_state, parse_today_date, parse_today_doc_id,
};
pub use undo::{
    LinkedStepDirection, MoveBetweenPagesOptions, RestoreListener, TodayLinkedHistory,
    TodayMovablePage, TodayPageUndo, TodayUndoCheckpoint, move_today_nodes_between_pages,
};

/// The shared Today rich node contract (`lody_core::today`): Markdown grammar, GFM table
/// helpers, image references and size rules, https node addresses.
pub use lody_core::today as markdown;
pub use lody_core::today::{
    TodayImageDisplayBox, TodayImageRef, TodayImageTransport, TodayNodeBlock, TodayTable,
    TodayTableAlign, TodayTableEdit, build_today_web_url, has_today_table_structure,
    parse_today_table, parse_today_web_url, read_today_image_ref, today_image_display_box,
};
