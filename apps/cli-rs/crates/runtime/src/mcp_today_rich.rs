//! Today rich nodes on the daemon MCP surface (`.agents/docs/today-rich-nodes.md`
//! §1–§3, §6): `kind`/`lang`/`image` node data, https node addresses, and image
//! links. Image assets live in `mcp_today_images.rs`.

use super::mentions::TodayRichText;
use crate::DaemonRuntime;
use lody_app::{PortError, PortErrorKind, PortResult, WorkspaceId};
use lody_core::today::{
    TODAY_TABLE_KEY, TODAY_WEB_DEFAULT_ORIGINS, TodayImageRef, TodayNodeBlock, TodayParsedFragment,
    build_today_web_url, normalize_today_code_lang, parse_today_markdown, parse_today_web_url,
    read_today_image_ref, read_today_node_block,
};
use loro::{LoroMap, LoroValue, ValueOrContainer};
use serde_json::{Map, Value, json};

fn invalid(message: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, message)
}

fn map_loro_err(err: loro::LoroError) -> PortError {
    PortError::from_source(PortErrorKind::Internal, "today loro operation failed", err)
}

fn meta_string(meta: &LoroMap, key: &str) -> Option<String> {
    match meta.get(key)? {
        ValueOrContainer::Value(LoroValue::String(s)) => Some(s.to_string()),
        _ => None,
    }
}

pub(super) fn read_node_block(meta: &LoroMap) -> Option<TodayNodeBlock> {
    read_today_node_block(
        meta_string(meta, "kind").as_deref(),
        meta_string(meta, "lang").as_deref(),
    )
}

pub(super) fn read_node_image(meta: &LoroMap) -> Option<TodayImageRef> {
    match meta.get("image")? {
        ValueOrContainer::Value(value) => read_today_image_ref(&Value::from(value)),
        ValueOrContainer::Container(_) => None,
    }
}

/// Writes `kind`/`lang` (or removes them for a text node); a block clears `todo`. Leaving
/// the table kind drops the table structure. A table's cells are written through
/// `edit_today_table`, never through `text`.
pub(super) fn write_node_block(meta: &LoroMap, block: Option<&TodayNodeBlock>) -> PortResult<()> {
    if !matches!(block, Some(TodayNodeBlock::Table)) {
        meta.delete(TODAY_TABLE_KEY).map_err(map_loro_err)?;
    }
    match block {
        None => {
            meta.delete("kind").map_err(map_loro_err)?;
            meta.delete("lang").map_err(map_loro_err)?;
        }
        Some(TodayNodeBlock::Table) => {
            meta.insert("kind", "table").map_err(map_loro_err)?;
            meta.delete("lang").map_err(map_loro_err)?;
            meta.delete("todo").map_err(map_loro_err)?;
        }
        Some(TodayNodeBlock::Code { lang }) => {
            meta.insert("kind", "code").map_err(map_loro_err)?;
            meta.insert("lang", lang.as_str()).map_err(map_loro_err)?;
            meta.delete("todo").map_err(map_loro_err)?;
        }
    }
    Ok(())
}

/// Writes the `image` value whole (last writer wins), or deletes it.
pub(super) fn write_node_image(meta: &LoroMap, image: Option<&TodayImageRef>) -> PortResult<()> {
    match image {
        None => meta.delete("image").map_err(map_loro_err),
        Some(image) => {
            let value = serde_json::to_value(image)
                .map_err(|err| invalid(format!("Invalid Today image: {err}")))?;
            meta.insert("image", LoroValue::from(value))
                .map_err(map_loro_err)
        }
    }
}

/// The single node an `edit`'s Markdown describes: one fragment without children.
pub(super) fn single_markdown_fragment(text: &str) -> PortResult<TodayParsedFragment> {
    let mut parsed = parse_today_markdown(text);
    if parsed.len() != 1 || !parsed[0].children.is_empty() {
        return Err(invalid(format!(
            "Markdown for an edit must describe exactly one node without children (got {} top-level node(s)); use add for a subtree.",
            parsed.len()
        )));
    }
    Ok(parsed.remove(0))
}

/// The code language of the node being written, or `None` for a text node. `kind`
/// omitted keeps the existing form (`existing_lang` is `Some` for a code node).
pub(super) fn requested_code_lang(
    obj: &Map<String, Value>,
    existing_lang: Option<&str>,
) -> PortResult<Option<String>> {
    let lang = obj.get("lang").and_then(Value::as_str);
    let code = match obj.get("kind").and_then(Value::as_str) {
        None => existing_lang.is_some(),
        Some("text") => false,
        Some("code") => true,
        Some("table") => {
            return Err(invalid(
                "kind \"table\" is written as a GFM table with markdown: true.",
            ));
        }
        Some(other) => return Err(invalid(format!("Unknown Today node kind '{other}'"))),
    };
    if !code {
        return match lang {
            Some(_) => Err(invalid("lang applies only to kind \"code\".")),
            None => Ok(None),
        };
    }
    Ok(Some(normalize_today_code_lang(
        lang.or(existing_lang).unwrap_or(""),
    )))
}

/// A code node's stored text: verbatim, without mention placeholders.
pub(super) fn code_text(text: &str) -> TodayRichText {
    TodayRichText {
        text: text
            .replace("\r\n", "\n")
            .replace('\r', "\n")
            .replace('\u{FFFC}', ""),
        mentions: Vec::new(),
    }
}

/// The agent-facing `image` projection (§6): no transport, bytes or encryption manifest.
pub(super) fn image_json(image: &TodayImageRef) -> Value {
    let mut out = Map::new();
    out.insert("assetId".into(), json!(image.asset_id));
    out.insert("mime".into(), json!(image.mime));
    out.insert("width".into(), json!(image.width));
    out.insert("height".into(), json!(image.height));
    if let Some(width) = image.display_width {
        out.insert("displayWidth".into(), json!(width));
    }
    if let Some(height) = image.display_height {
        out.insert("displayHeight".into(), json!(height));
    }
    if let Some(alt) = &image.alt {
        out.insert("alt".into(), json!(alt));
    }
    Value::Object(out)
}

pub(super) fn kind_str(block: Option<&TodayNodeBlock>) -> &'static str {
    block.map_or("text", TodayNodeBlock::kind)
}

/// Per-workspace facts for links and image storage, resolved once per request.
pub(super) struct TodayWebContext {
    origin: Option<String>,
    slug: Option<String>,
    trusted: Vec<String>,
    pub(super) local_only: bool,
}

impl TodayWebContext {
    pub(super) fn load(runtime: &DaemonRuntime, workspace_id: &WorkspaceId) -> Self {
        // The configured app origin, else https://lody.ai (as the Node CLI's SITE_URL default).
        let origin = runtime.deps.backend.as_ref().map(|backend| {
            backend
                .profile()
                .discovery
                .site_origin
                .as_deref()
                .map(str::trim)
                .filter(|origin| !origin.is_empty())
                .unwrap_or(TODAY_WEB_DEFAULT_ORIGINS[0])
                .trim_end_matches('/')
                .to_string()
        });
        let slug = runtime
            .project_catalog_data_dir
            .as_deref()
            .and_then(|dir| {
                crate::ts_schedule_sync_gate::read_json_file(&dir.join("workspace-catalog.json"))
            })
            .and_then(|catalog| {
                catalog
                    .get("workspaces")?
                    .as_array()?
                    .iter()
                    .find(|ws| {
                        ws.get("workspaceId").and_then(Value::as_str) == Some(&workspace_id.0)
                    })?
                    .get("slug")?
                    .as_str()
                    .map(str::to_string)
            });
        let local_only = !runtime.is_connected_composition() || slug.as_deref() == Some("local");
        let mut trusted: Vec<String> = TODAY_WEB_DEFAULT_ORIGINS
            .iter()
            .map(|origin| (*origin).to_string())
            .collect();
        trusted.extend(origin.clone());
        Self {
            origin,
            slug,
            trusted,
            local_only,
        }
    }

    /// The node's https address; `None` for local-only workspaces or without a slug.
    pub(super) fn web_url(
        &self,
        workspace_id: &str,
        user_id: &str,
        date: &str,
        node_id: Option<&str>,
    ) -> Option<String> {
        if self.local_only {
            return None;
        }
        build_today_web_url(
            self.origin.as_deref()?,
            self.slug.as_deref()?,
            user_id,
            date,
            workspace_id,
            node_id,
        )
    }

    /// `https://…/today?…` from a trusted origin → `(userId, date, focus)`.
    pub(super) fn parse_web_ref(
        &self,
        raw: &str,
    ) -> Option<(String, String, String, Option<String>)> {
        let trusted: Vec<&str> = self.trusted.iter().map(String::as_str).collect();
        let parsed = parse_today_web_url(raw, &trusted)?;
        Some((
            parsed.workspace_id,
            parsed.user_id,
            parsed.date,
            parsed.focus,
        ))
    }
}
