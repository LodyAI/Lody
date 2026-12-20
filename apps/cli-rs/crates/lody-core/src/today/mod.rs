//! Today rich node contract shared by the daemon and native clients
//! (`.agents/docs/today-rich-nodes.md`): node data keys, image references and
//! size rules, GFM tables, the Markdown paste grammar, https node addresses and
//! the local asset layout. Pure functions only; every name mirrors the
//! TypeScript reference in `packages/shared/src/today-rich-node.ts`,
//! `today-markdown.ts` and `session-link.ts`.

pub mod asset_store;
pub mod markdown;
pub mod redirects;
pub mod rich_node;
pub mod table;
pub mod table_doc;
pub mod web_url;

pub use asset_store::{
    SealedTodayAsset, TODAY_ASSET_MAX_CHUNKS, TODAY_ASSETS_DIR, open_today_asset,
    read_today_asset_encryption, seal_today_asset, today_asset_relative_path,
};
pub use markdown::{
    TodayParsedFragment, looks_like_today_markdown, parse_today_markdown, parse_today_paste,
    parse_today_paste_text, strip_today_inline_markdown, today_node_markdown_lines,
};
pub use redirects::{
    TODAY_REDIRECT_MAX_HOPS, TODAY_REDIRECTS_MAP, TodayNodeAddress, TodayRedirectLookup,
    follow_today_redirects, parse_today_node_link,
};
pub use rich_node::{
    TODAY_ASSET_ID_PREFIX, TODAY_IMAGE_COLLAPSED_MAX_HEIGHT, TODAY_IMAGE_COMPRESS_ABOVE_BYTES,
    TODAY_IMAGE_LONG_RATIO, TODAY_IMAGE_MAX_BYTES, TODAY_IMAGE_MAX_INPUT_BYTES,
    TODAY_IMAGE_MAX_LONG_SIDE, TODAY_IMAGE_MAX_PIXELS, TODAY_IMAGE_MAX_SIDE,
    TODAY_IMAGE_MIME_TYPES, TODAY_IMAGE_MIN_SAVING, TODAY_IMAGE_QUALITY, TODAY_IMAGE_QUALITY_MAX,
    TODAY_IMAGE_QUALITY_MIN, TodayImageDisplayBox, TodayImageRef, TodayImageTransport,
    TodayImageUploadInput, TodayImageUploadPlan, TodayNodeBlock, TodayRejectReason, TodayTodoState,
    create_today_asset_id, is_today_asset_id, is_today_image_mime, normalize_today_code_lang,
    plan_today_image_upload, read_today_image_ref, read_today_node_block, today_image_display_box,
};
pub use table::{
    TodayTable, TodayTableAlign, decode_today_table_cell, encode_today_table_cell,
    is_today_table_start, normalize_today_table, parse_today_table, serialize_today_table,
};
pub use table_doc::{
    TODAY_TABLE_KEY, TodayTableEdit, create_today_table_structure, diff_into_loro_text,
    edit_today_table, has_today_table_structure, read_today_table, read_today_table_structure,
};
pub use web_url::{
    ParsedTodayWebUrl, TODAY_WEB_DEFAULT_ORIGINS, build_today_web_url, parse_today_focus,
    parse_today_web_url,
};
