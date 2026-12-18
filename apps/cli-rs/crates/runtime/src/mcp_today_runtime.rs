#[path = "mcp_today_images.rs"]
mod images;
#[path = "mcp_today_mentions.rs"]
mod mentions;
#[path = "mcp_today_rich.rs"]
mod rich;

use self::images::{UploadImageArgs, fetch_image, inline_copy, save_image, upload_image};
use self::rich::{
    TodayWebContext, code_text, image_json, kind_str, read_node_block, read_node_image,
    requested_code_lang, single_markdown_fragment, write_node_block, write_node_image,
};
use lody_core::today::{
    TODAY_REDIRECTS_MAP, TodayImageRef, TodayNodeAddress, TodayNodeBlock, TodayParsedFragment,
    TodayRedirectLookup, TodayTable, TodayTableEdit, edit_today_table, follow_today_redirects,
    parse_today_markdown, parse_today_table, read_today_table, serialize_today_table,
    today_node_markdown_lines,
};

use self::mentions::{
    TodayMentionResolver, TodayRichText, check_mentions_preserved, configure_today_text_styles,
    hydrate_today_text, read_node_rich_text, write_node_rich_text,
};
use crate::DaemonRuntime;
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use chrono::{DateTime, Duration as ChronoDuration, NaiveDate};
use lody_app::{PortError, PortErrorKind, PortResult, VerifiedPrincipal, WorkspaceId};
use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, encode_uri_component};
use loro::{
    ExportMode, LoroDoc, LoroMap, LoroTree, LoroValue, TreeID, TreeParentId, ValueOrContainer,
};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;
use url::Url;

const TODAY_OUTLINE_TREE: &str = "outline";
const TODAY_FRACTIONAL_INDEX_JITTER: u8 = 4;
const TODAY_DOC_PREFIX: &str = "today-";
const DEFAULT_READ_DEPTH: usize = 3;
const DEFAULT_READ_LIMIT: usize = 200;
const DEFAULT_SEARCH_LIMIT: usize = 50;
/// `getImage` replies carry the MCP inline image under this key; the MCP layer moves it
/// into an image content block and drops it from the JSON.
const TODAY_INLINE_IMAGE_KEY: &str = "inlineImage";

fn map_loro_err(err: loro::LoroError) -> PortError {
    PortError::from_source(PortErrorKind::Internal, "today loro operation failed", err)
}

fn require_dp(runtime: &DaemonRuntime) -> PortResult<Arc<dyn DataPlaneSyncPort>> {
    runtime
        .data_plane_slot
        .read()
        .clone()
        .or_else(|| runtime.data_plane.clone())
        .ok_or_else(|| PortError::new(PortErrorKind::Unavailable, "data plane unavailable"))
}

fn notify_room(runtime: &DaemonRuntime, workspace_id: &WorkspaceId, room: DataPlaneRoom) {
    if let Some(sink) = runtime.push_sink_slot.read().clone() {
        sink.notify_room_updated(&workspace_id.0, room);
    }
}

fn prepare_today(
    runtime: &DaemonRuntime,
    caller: &VerifiedPrincipal,
    ws: &WorkspaceId,
) -> PortResult<String> {
    let mut uid = caller.effective_user_id().map(|id| id.0.clone());
    if let VerifiedPrincipal::AgentSession {
        workspace_id,
        session_id,
        machine_id,
        ..
    } = caller
    {
        if workspace_id != ws || machine_id != &runtime.deps.machine_id {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Today session scope mismatch",
            ));
        }
        if let Some(ctx) = crate::invocation_context::resolve_active_invocation_context(
            runtime, caller, ws, session_id,
        )? && ctx.requester_user_id != "local-host"
        {
            uid = Some(ctx.requester_user_id);
        } else {
            let (requester, _) = runtime.block_on_sync(
                "Today caller unavailable",
                runtime.authorize_mcp_caller(caller, ws),
            )?;
            uid = Some(requester.0);
        }
    }
    let uid = uid.unwrap_or_else(|| "local-host".into());
    if uid.trim().is_empty()
        || (runtime.is_connected_composition()
            && (uid == "local-host" || uid == runtime.deps.machine_id.0))
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "Today requires a user identity",
        ));
    }
    if let Some(remote) = runtime.remote_sync_handle_cloned() {
        remote.refresh_workspace_meta(&ws.0)?;
    } else if runtime.is_connected_composition() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "Today cloud sync unavailable",
        ));
    }
    Ok(uid)
}

fn today_naive_date(runtime: &DaemonRuntime, time_zone: Option<&str>) -> PortResult<NaiveDate> {
    let now_ms = runtime.deps.clock.now_epoch_ms().as_i64();
    let utc_dt = DateTime::from_timestamp_millis(now_ms).unwrap_or(DateTime::UNIX_EPOCH);
    let tz_str = time_zone.map(str::trim).filter(|s| !s.is_empty());
    match tz_str {
        None | Some("UTC" | "Etc/UTC" | "GMT") => Ok(utc_dt.date_naive()),
        Some(raw) => {
            let tz: chrono_tz::Tz = raw.parse().map_err(|_| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("Invalid Today timeZone '{raw}'"),
                )
            })?;
            Ok(utc_dt.with_timezone(&tz).date_naive())
        }
    }
}

fn parse_ymd(raw: &str) -> PortResult<NaiveDate> {
    if raw.len() != 10 || !raw.is_ascii() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("Invalid Today date '{raw}': expected YYYY-MM-DD"),
        ));
    }
    NaiveDate::parse_from_str(raw, "%Y-%m-%d").map_err(|err| {
        PortError::from_source(
            PortErrorKind::InvalidInput,
            format!("Invalid Today date '{raw}': expected YYYY-MM-DD"),
            err,
        )
    })
}

fn resolve_date_input(
    runtime: &DaemonRuntime,
    raw: Option<&str>,
    time_zone: Option<&str>,
) -> PortResult<NaiveDate> {
    let base = today_naive_date(runtime, time_zone)?;
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        None | Some("today") => Ok(base),
        Some("yesterday") => Ok(base - ChronoDuration::days(1)),
        Some("tomorrow") => Ok(base + ChronoDuration::days(1)),
        Some(other) => parse_ymd(other),
    }
}

fn format_ymd(date: NaiveDate) -> String {
    date.format("%Y-%m-%d").to_string()
}

fn resolve_member_id(raw: Option<&str>, fallback: &str) -> PortResult<String> {
    let value = raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback);
    if value.is_empty() || value.chars().all(|c| c == '.') {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("Invalid Today member id: '{value}'"),
        ));
    }
    Ok(value.to_string())
}

fn today_doc_id(user_id: &str, date: &str) -> String {
    format!("{TODAY_DOC_PREFIX}{}-{date}", encode_uri_component(user_id))
}

fn build_today_page_link(workspace_id: &str, user_id: &str, date: &str) -> String {
    format!(
        "lody://today/{}/{date}?workspace={}",
        encode_uri_component(user_id),
        encode_uri_component(workspace_id)
    )
}

fn build_today_node_link(workspace_id: &str, user_id: &str, date: &str, node_id: &str) -> String {
    format!(
        "{}&focus={}",
        build_today_page_link(workspace_id, user_id, date),
        encode_uri_component(node_id)
    )
}

fn percent_decode_segment(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut idx = 0usize;
    while idx < bytes.len() {
        if bytes[idx] == b'%' {
            if idx + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[idx + 1] as char).to_digit(16)?;
            let lo = (bytes[idx + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            idx += 3;
        } else {
            out.push(bytes[idx]);
            idx += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn parse_today_doc_id(doc_id: &str) -> Option<(String, String)> {
    let rest = doc_id.strip_prefix(TODAY_DOC_PREFIX)?;
    if rest.len() < 12 {
        return None;
    }
    let split_at = rest.len().checked_sub(10)?;
    if !rest.is_char_boundary(split_at) {
        return None;
    }
    let (prefix_with_dash, date_part) = rest.split_at(split_at);
    if parse_ymd(date_part).is_err() {
        return None;
    }
    let encoded_user = prefix_with_dash.strip_suffix('-')?;
    let user_id = percent_decode_segment(encoded_user)?;
    if user_id.is_empty() || encode_uri_component(&user_id) != encoded_user {
        return None;
    }
    Some((user_id, date_part.to_string()))
}

#[derive(Debug, Clone)]
struct TargetRef {
    user_id: String,
    date: String,
    node_id: String,
}

fn parse_target_ref(
    web: &TodayWebContext,
    raw: &str,
    workspace_id: &str,
    default_user_id: &str,
    default_date: &str,
) -> PortResult<TargetRef> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Node reference cannot be empty",
        ));
    }
    if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        let (link_ws, user_id, date, focus) = web.parse_web_ref(trimmed).ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("Not a trusted Today link: {trimmed}"),
            )
        })?;
        if link_ws != workspace_id {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "Today link targets workspace {link_ws}, which conflicts with {workspace_id}"
                ),
            ));
        }
        let node_id = focus.filter(|f| f != "day").ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("Today link does not point to a specific node: {trimmed}"),
            )
        })?;
        return Ok(TargetRef {
            user_id,
            date,
            node_id,
        });
    }
    if trimmed.contains("://") {
        let parsed = Url::parse(trimmed).map_err(|err| {
            PortError::from_source(
                PortErrorKind::InvalidInput,
                format!("Invalid Today node link: {trimmed}"),
                err,
            )
        })?;
        if parsed.scheme() != "lody" || parsed.host_str() != Some("today") {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Invalid Today node link: {trimmed}"),
            ));
        }
        let segments: Vec<&str> = parsed
            .path_segments()
            .map(|iter| iter.filter(|s| !s.is_empty()).collect())
            .unwrap_or_default();
        if segments.len() != 2 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Invalid Today node link path: {trimmed}"),
            ));
        }
        let user_id = percent_decode_segment(segments[0]).ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("Invalid Today link member segment: {trimmed}"),
            )
        })?;
        let date = format_ymd(parse_ymd(segments[1])?);
        let mut link_ws: Option<String> = None;
        let mut focus: Option<String> = None;
        for (k, v) in parsed.query_pairs() {
            if k == "workspace" {
                link_ws = Some(v.into_owned());
            } else if k == "focus" {
                focus = Some(v.into_owned());
            }
        }
        if let Some(ws) = link_ws
            && ws != workspace_id
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Today link targets workspace {ws}, which conflicts with {workspace_id}"),
            ));
        }
        let node_id = focus
            .filter(|f| !f.is_empty() && f != "day")
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("Today link does not point to a specific node: {trimmed}"),
                )
            })?;
        return Ok(TargetRef {
            user_id,
            date,
            node_id,
        });
    }
    if trimmed == "day" {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Node reference must be a specific TreeID, not 'day'",
        ));
    }
    Ok(TargetRef {
        user_id: default_user_id.to_string(),
        date: default_date.to_string(),
        node_id: trimmed.to_string(),
    })
}

/// One node opened on the page it lives on now (§2 redirects followed).
struct OpenedTarget {
    user_id: String,
    date: String,
    node_id: String,
    tid: TreeID,
    doc_id: String,
    doc: LoroDoc,
    moved: bool,
}

impl OpenedTarget {
    fn link(&self, workspace_id: &str) -> String {
        build_today_node_link(workspace_id, &self.user_id, &self.date, &self.node_id)
    }

    /// Adds `moved: true` and the node's current `link` to a reply when it moved.
    fn mark_moved(&self, workspace_id: &str, reply: &mut Value) {
        if let (true, Some(map)) = (self.moved, reply.as_object_mut()) {
            map.insert("moved".into(), json!(true));
            map.insert("link".into(), json!(self.link(workspace_id)));
        }
    }
}

fn node_exists(tree: &LoroTree, tid: TreeID) -> bool {
    tree.contains(tid) && !tree.is_node_deleted(&tid).unwrap_or(true)
}

fn target_address(workspace_id: &WorkspaceId, target: &TargetRef) -> TodayNodeAddress {
    TodayNodeAddress {
        workspace_id: workspace_id.0.clone(),
        user_id: target.user_id.clone(),
        date: target.date.clone(),
        node_id: target.node_id.clone(),
    }
}

/// What the page of `at` says about it, opening (and caching) the page once.
fn redirect_lookup(
    runtime: &DaemonRuntime,
    dp: &Arc<dyn DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    pages: &mut HashMap<String, LoroDoc>,
    at: &TodayNodeAddress,
) -> PortResult<TodayRedirectLookup> {
    let tid = parse_tree_id(&at.node_id)?;
    let doc_id = today_doc_id(&at.user_id, &at.date);
    if !pages.contains_key(&doc_id) {
        let (doc, _) = open_today_doc(runtime, dp, workspace_id, &doc_id)?;
        pages.insert(doc_id.clone(), doc);
    }
    let doc = &pages[&doc_id];
    let redirect = match doc.get_map(TODAY_REDIRECTS_MAP).get(&at.node_id) {
        Some(ValueOrContainer::Value(LoroValue::String(link))) => Some(link.to_string()),
        _ => None,
    };
    Ok(TodayRedirectLookup {
        exists: node_exists(&doc.get_tree(TODAY_OUTLINE_TREE), tid),
        redirect,
    })
}

/// Resolves the node references of one request through §2 redirects and remembers which
/// moved, so the reply can report them. A reference that resolves nowhere is returned
/// unchanged and fails where the operation looks the node up.
struct RefResolver<'a> {
    runtime: &'a DaemonRuntime,
    dp: &'a Arc<dyn DataPlaneSyncPort>,
    workspace_id: &'a WorkspaceId,
    pages: HashMap<String, LoroDoc>,
    moved: Vec<(String, String)>,
}

impl<'a> RefResolver<'a> {
    fn new(
        runtime: &'a DaemonRuntime,
        dp: &'a Arc<dyn DataPlaneSyncPort>,
        workspace_id: &'a WorkspaceId,
    ) -> Self {
        Self {
            runtime,
            dp,
            workspace_id,
            pages: HashMap::new(),
            moved: Vec::new(),
        }
    }

    fn resolve(&mut self, raw: &str, target: TargetRef) -> PortResult<TargetRef> {
        let (runtime, dp, workspace_id) = (self.runtime, self.dp, self.workspace_id);
        let pages = &mut self.pages;
        let found = follow_today_redirects(target_address(workspace_id, &target), |at| {
            redirect_lookup(runtime, dp, workspace_id, pages, at)
        })?;
        match found {
            Some((at, true)) => {
                self.moved.push((
                    raw.to_string(),
                    build_today_node_link(&workspace_id.0, &at.user_id, &at.date, &at.node_id),
                ));
                Ok(TargetRef {
                    user_id: at.user_id,
                    date: at.date,
                    node_id: at.node_id,
                })
            }
            _ => Ok(target),
        }
    }

    /// Multi-ref reply shape (`add`, `todo`, `move`, `rm`): `movedRefs: [{ref, link}]` for
    /// the refs that moved, in input order (`ref` verbatim, `link` the current address);
    /// omitted when none moved.
    fn annotate(&self, reply: &mut Value) {
        let Some(map) = reply.as_object_mut().filter(|_| !self.moved.is_empty()) else {
            return;
        };
        map.insert(
            "movedRefs".into(),
            Value::Array(
                self.moved
                    .iter()
                    .map(|(raw, link)| json!({ "ref": raw, "link": link }))
                    .collect(),
            ),
        );
    }

    /// Single-node reply shape (`read` with `under`, whose `link` is already the node's
    /// current address): adds `moved: true`.
    fn annotate_single(&self, reply: &mut Value) {
        if let (false, Some(map)) = (self.moved.is_empty(), reply.as_object_mut()) {
            map.insert("moved".into(), json!(true));
        }
    }
}

/// Fails when an anchor resolves to a different page than the one the request already
/// targets; `add` anchors and `move` refs and anchors must all land on one page.
fn require_same_page(target: &TargetRef, user_id: &str, date: &str) -> PortResult<()> {
    if target.user_id != user_id || target.date != date {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!(
                "Conflicting Today pages across references ({user_id}/{date} vs {}/{}).",
                target.user_id, target.date
            ),
        ));
    }
    Ok(())
}

/// Opens `target`'s page and follows cross-day redirects (at most 8 hops, same
/// workspace, loops stop) to the node's current page.
fn open_target(
    runtime: &DaemonRuntime,
    dp: &Arc<dyn DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    target: TargetRef,
) -> PortResult<OpenedTarget> {
    let mut pages: HashMap<String, LoroDoc> = HashMap::new();
    let found = follow_today_redirects(target_address(workspace_id, &target), |at| {
        redirect_lookup(runtime, dp, workspace_id, &mut pages, at)
    })?;
    let Some((at, moved)) = found else {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            format!(
                "Today node '{}' not found on {}",
                target.node_id, target.date
            ),
        ));
    };
    let doc_id = today_doc_id(&at.user_id, &at.date);
    let doc = pages
        .remove(&doc_id)
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "Resolved Today page missing"))?;
    Ok(OpenedTarget {
        tid: parse_tree_id(&at.node_id)?,
        user_id: at.user_id,
        date: at.date,
        node_id: at.node_id,
        doc_id,
        doc,
        moved,
    })
}

fn parse_tree_id(raw: &str) -> PortResult<TreeID> {
    TreeID::try_from(raw).map_err(|err| {
        PortError::from_source(
            PortErrorKind::InvalidInput,
            format!("Invalid Today node id '{raw}'"),
            err,
        )
    })
}

fn parse_last_days(raw: &str) -> PortResult<i64> {
    let trimmed = raw.trim().to_ascii_lowercase();
    let num_str = trimmed.strip_suffix('d').ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("Invalid last window '{raw}': expected e.g. '7d' or '30d'"),
        )
    })?;
    let days: i64 = num_str.parse().map_err(|err| {
        PortError::from_source(
            PortErrorKind::InvalidInput,
            format!("Invalid last window '{raw}'"),
            err,
        )
    })?;
    if !(1..=3650).contains(&days) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "last window must be between 1d and 3650d",
        ));
    }
    Ok(days)
}

fn resolve_date_range(
    runtime: &DaemonRuntime,
    date: Option<&str>,
    last: Option<&str>,
    from: Option<&str>,
    to: Option<&str>,
    default_last: Option<&str>,
    time_zone: Option<&str>,
) -> PortResult<(Option<String>, Option<String>)> {
    if let Some(d) = date {
        let resolved = format_ymd(resolve_date_input(runtime, Some(d), time_zone)?);
        return Ok((Some(resolved.clone()), Some(resolved)));
    }
    let effective_last = last.or_else(|| {
        if from.is_none() && to.is_none() {
            default_last
        } else {
            None
        }
    });
    if let Some(last_str) = effective_last {
        let days = parse_last_days(last_str)?;
        let end = today_naive_date(runtime, time_zone)?;
        let start = end - ChronoDuration::days(days - 1);
        return Ok((Some(format_ymd(start)), Some(format_ymd(end))));
    }
    let start = match from {
        Some(f) => Some(format_ymd(resolve_date_input(runtime, Some(f), time_zone)?)),
        None => None,
    };
    let end = match to {
        Some(t) => Some(format_ymd(resolve_date_input(runtime, Some(t), time_zone)?)),
        None => None,
    };
    Ok((start, end))
}

fn open_today_doc(
    runtime: &DaemonRuntime,
    dp: &Arc<dyn DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    doc_id: &str,
) -> PortResult<(LoroDoc, bool)> {
    let doc = LoroDoc::new();
    configure_today_text_styles(&doc);
    let tree = doc.get_tree(TODAY_OUTLINE_TREE);
    tree.enable_fractional_index(TODAY_FRACTIONAL_INDEX_JITTER);

    let room = DataPlaneRoom::Doc {
        doc_id: doc_id.to_string(),
    };
    if !registered(dp, workspace_id, doc_id)? {
        return Ok((doc, false));
    }
    if let Some(remote) = runtime.remote_sync_handle_cloned() {
        remote.refresh_today_doc(&workspace_id.0, doc_id)?;
    }
    let sync_res = dp.export_room_delta(workspace_id, &room, None)?;
    if let Some(DataPlaneDelta::DocUpdate { data_base64 }) = sync_res.payload
        && !data_base64.is_empty()
    {
        let bytes = BASE64.decode(data_base64.as_bytes()).map_err(|err| {
            PortError::from_source(
                PortErrorKind::Internal,
                "failed to decode Today Loro snapshot base64",
                err,
            )
        })?;
        if !bytes.is_empty() {
            doc.import(&bytes).map_err(map_loro_err)?;
        }
    }
    Ok((doc, true))
}

fn registered(dp: &Arc<dyn DataPlaneSyncPort>, ws: &WorkspaceId, id: &str) -> PortResult<bool> {
    Ok(
        dp.flock_get_value(ws, &DataPlaneRoom::Meta, &["e", id])? == Some(Value::Bool(true))
            && dp
                .flock_get_value(ws, &DataPlaneRoom::Meta, &["m", id, "deletedAt"])?
                .is_none_or(|v| v.is_null()),
    )
}

fn persist_today_doc(
    runtime: &DaemonRuntime,
    dp: &Arc<dyn DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    doc_id: &str,
    doc: &LoroDoc,
    sync: &mut &'static str,
) -> PortResult<()> {
    doc.commit();
    let bytes = doc.export(ExportMode::Snapshot).map_err(|err| {
        PortError::from_source(PortErrorKind::Internal, "today loro export failed", err)
    })?;
    let room = DataPlaneRoom::Doc {
        doc_id: doc_id.to_string(),
    };
    let _ver = dp.import_room_delta(
        workspace_id,
        &room,
        DataPlaneDelta::DocUpdate {
            data_base64: BASE64.encode(&bytes),
        },
    )?;
    if !registered(dp, workspace_id, doc_id)? {
        let (uid, date) = parse_today_doc_id(doc_id).ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, "Invalid Today document id")
        })?;
        dp.flock_put_batch(
            workspace_id,
            &DataPlaneRoom::Meta,
            &[
                (&["e", doc_id], &Value::Bool(true)),
                (&["m", doc_id, "userId"], &json!(uid)),
                (&["m", doc_id, "date"], &json!(date)),
            ],
        )?;
    }
    if let Some(remote) = runtime.remote_sync_handle_cloned()
        && remote.flush_today_doc(&workspace_id.0, doc_id).is_err()
    {
        *sync = "pending";
    }
    notify_room(runtime, workspace_id, room);
    notify_room(runtime, workspace_id, DataPlaneRoom::Meta);
    Ok(())
}

fn read_node_todo(meta: &LoroMap) -> Option<&'static str> {
    match meta.get("todo") {
        Some(ValueOrContainer::Value(LoroValue::String(s))) => match s.as_str() {
            "todo" => Some("open"),
            "done" => Some("done"),
            _ => None,
        },
        _ => None,
    }
}

fn read_node_collapsed(meta: &LoroMap) -> bool {
    matches!(
        meta.get("collapsed"),
        Some(ValueOrContainer::Value(LoroValue::Bool(true)))
    )
}

fn write_node_todo(meta: &LoroMap, state: Option<&str>) -> PortResult<()> {
    match state {
        Some("todo") | Some("open") => {
            meta.insert("todo", "todo").map_err(map_loro_err)?;
        }
        Some("done") => {
            meta.insert("todo", "done").map_err(map_loro_err)?;
        }
        None | Some("clear") => {
            meta.delete("todo").map_err(map_loro_err)?;
        }
        Some(_) => {
            meta.delete("todo").map_err(map_loro_err)?;
        }
    }
    Ok(())
}

#[derive(Debug, Clone)]
struct FlatNode {
    id: TreeID,
    id_str: String,
    parent_str: Option<String>,
    depth: usize,
    rich: TodayRichText,
    todo: Option<&'static str>,
    collapsed: bool,
    block: Option<TodayNodeBlock>,
    image: Option<TodayImageRef>,
    /// Table nodes: the structured table (the GFM projection is derived from it).
    table: Option<TodayTable>,
    child_count: usize,
    descendant_count: usize,
    ancestors: Vec<(String, TodayRichText)>,
}

fn collect_tree_children(tree: &LoroTree, parent: TreeParentId) -> Vec<TreeID> {
    tree.children(parent).unwrap_or_default()
}

fn count_descendants(tree: &LoroTree, node: TreeID, cache: &mut HashMap<TreeID, usize>) -> usize {
    if let Some(&cached) = cache.get(&node) {
        return cached;
    }
    let kids = collect_tree_children(tree, TreeParentId::Node(node));
    let mut total = kids.len();
    for kid in kids {
        total += count_descendants(tree, kid, cache);
    }
    cache.insert(node, total);
    total
}

fn flatten_tree(tree: &LoroTree, start_parent: Option<TreeID>) -> Vec<FlatNode> {
    let mut desc_cache = HashMap::new();
    let mut out = Vec::new();

    #[allow(clippy::too_many_arguments)]
    fn visit(
        tree: &LoroTree,
        parent: Option<TreeID>,
        depth: usize,
        ancestors: &[(String, TodayRichText)],
        desc_cache: &mut HashMap<TreeID, usize>,
        out: &mut Vec<FlatNode>,
    ) {
        let parent_id = match parent {
            Some(p) => TreeParentId::Node(p),
            None => TreeParentId::Root,
        };
        let kids = collect_tree_children(tree, parent_id);
        for tid in kids {
            let id_str = tid.to_string();
            let (rich, todo, collapsed, block, image, table) = match tree.get_meta(tid) {
                Ok(meta) => {
                    let block = read_node_block(&meta);
                    let table = matches!(block, Some(TodayNodeBlock::Table))
                        .then(|| read_today_table(&meta))
                        .flatten();
                    let rich = match &table {
                        Some(table) => TodayRichText {
                            text: serialize_today_table(table),
                            mentions: Vec::new(),
                        },
                        None => read_node_rich_text(&meta),
                    };
                    (
                        rich,
                        read_node_todo(&meta).filter(|_| block.is_none()),
                        read_node_collapsed(&meta),
                        block,
                        read_node_image(&meta),
                        table,
                    )
                }
                Err(_) => (TodayRichText::default(), None, false, None, None, None),
            };
            let direct_kids = collect_tree_children(tree, TreeParentId::Node(tid));
            let child_count = direct_kids.len();
            let descendant_count = count_descendants(tree, tid, desc_cache);
            out.push(FlatNode {
                id: tid,
                id_str: id_str.clone(),
                parent_str: parent.map(|p| p.to_string()),
                depth,
                rich: rich.clone(),
                todo,
                collapsed,
                block,
                image,
                table,
                child_count,
                descendant_count,
                ancestors: ancestors.to_vec(),
            });
            if child_count > 0 {
                let mut next_ancestors = ancestors.to_vec();
                next_ancestors.push((id_str, rich));
                visit(tree, Some(tid), depth + 1, &next_ancestors, desc_cache, out);
            }
        }
    }

    visit(tree, start_parent, 0, &[], &mut desc_cache, &mut out);
    out
}

#[allow(clippy::too_many_arguments)]
fn node_to_json(
    web: &TodayWebContext,
    workspace_id: &str,
    user_id: &str,
    date: &str,
    doc_id: &str,
    node: &FlatNode,
    resolver: &TodayMentionResolver,
) -> Value {
    let mut obj = Map::new();
    obj.insert("id".into(), json!(node.id_str));
    obj.insert("docId".into(), json!(doc_id));
    obj.insert("workspaceId".into(), json!(workspace_id));
    obj.insert("userId".into(), json!(user_id));
    obj.insert("date".into(), json!(date));
    obj.insert(
        "link".into(),
        json!(build_today_node_link(
            workspace_id,
            user_id,
            date,
            &node.id_str
        )),
    );
    if let Some(url) = web.web_url(workspace_id, user_id, date, Some(&node.id_str)) {
        obj.insert("webUrl".into(), json!(url));
    }
    obj.insert("parentId".into(), json!(node.parent_str));
    obj.insert("kind".into(), json!(kind_str(node.block.as_ref())));
    if let Some(TodayNodeBlock::Code { lang }) = &node.block {
        obj.insert("lang".into(), json!(lang));
    }
    if let Some(table) = &node.table {
        obj.insert("table".into(), json!(table));
    }
    if let Some(image) = &node.image {
        obj.insert("image".into(), image_json(image));
    }
    obj.insert("depth".into(), json!(node.depth));
    if let Some(todo) = node.todo {
        obj.insert("todo".into(), json!(todo));
    }
    obj.insert("collapsed".into(), json!(node.collapsed));
    obj.insert("childCount".into(), json!(node.child_count));
    obj.insert("descendantCount".into(), json!(node.descendant_count));
    obj.insert("text".into(), json!(node_text(node, resolver)));
    obj.insert(
        "mentions".into(),
        Value::Array(resolver.resolve_mentions(&node.rich.mentions)),
    );
    Value::Object(obj)
}

/// Code and table text is verbatim; text nodes render mentions as titles.
fn node_text(node: &FlatNode, resolver: &TodayMentionResolver) -> String {
    if node.block.is_some() {
        node.rich.text.clone()
    } else {
        resolver.render_rich_text(&node.rich)
    }
}

/// Indented Markdown list (contract §5 export): code as fences (`math` as `$$`) and
/// tables as GFM, written alone at the node's indent; images as `![alt](url)` with the
/// node's https address (or `lody://` link).
fn render_markdown(
    nodes: &[FlatNode],
    resolver: &TodayMentionResolver,
    image_url: &dyn Fn(&FlatNode) -> String,
) -> String {
    let mut lines = Vec::with_capacity(nodes.len());
    for node in nodes {
        let indent = "  ".repeat(node.depth);
        let prefix = match node.todo {
            Some("open") => "- [ ] ",
            Some("done") => "- [x] ",
            _ => "- ",
        };
        let url = image_url(node);
        let url_of = |_: &TodayImageRef| url.clone();
        let body = today_node_markdown_lines(
            &node_text(node, resolver),
            node.block.as_ref(),
            node.image.as_ref(),
            Some(&url_of),
        );
        if node.block.is_some() {
            // A code or table node is its block alone at the node's indent (§5).
            lines.extend(body.iter().map(|line| format!("{indent}{line}")));
            continue;
        }
        let mut body = body.iter();
        lines.push(format!(
            "{indent}{prefix}{}",
            body.next().map_or("", String::as_str)
        ));
        for extra in body {
            lines.push(format!("{indent}  {extra}"));
        }
    }
    lines.join("\n")
}

fn scan_registered_pages(
    dp: &Arc<dyn DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    target_member: Option<&str>,
    from: Option<&str>,
    to: Option<&str>,
) -> PortResult<Vec<(String, String, String)>> {
    let mut seen: BTreeSet<(String, String, String)> = BTreeSet::new();
    for (key, val) in dp.flock_scan_prefix(workspace_id, &DataPlaneRoom::Meta, &["e"])? {
        if key.len() != 2 || val.as_bool() != Some(true) {
            continue;
        }
        let doc_id = &key[1];
        let Some((uid, date)) = parse_today_doc_id(doc_id) else {
            continue;
        };
        if !registered(dp, workspace_id, doc_id)? {
            continue;
        }
        if let Some(member) = target_member
            && uid != member
        {
            continue;
        }
        if let Some(f) = from
            && date.as_str() < f
        {
            continue;
        }
        if let Some(t) = to
            && date.as_str() > t
        {
            continue;
        }
        seen.insert((date, uid, doc_id.clone()));
    }
    let mut out: Vec<(String, String, String)> = seen.into_iter().collect();
    out.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    Ok(out)
}

pub(crate) fn handle_today_read(
    runtime: &DaemonRuntime,
    caller: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    action: &str,
    args: Value,
) -> PortResult<Value> {
    let dp = require_dp(runtime)?;
    let caller_uid = prepare_today(runtime, caller, workspace_id)?;
    let web = TodayWebContext::load(runtime, workspace_id);
    let obj = args.as_object();
    let time_zone = obj
        .and_then(|m| m.get("timeZone"))
        .and_then(Value::as_str)
        .unwrap_or("UTC");

    match action {
        "read" => {
            let default_date = format_ymd(resolve_date_input(
                runtime,
                obj.and_then(|m| m.get("date")).and_then(Value::as_str),
                Some(time_zone),
            )?);
            let mut user_id = resolve_member_id(
                obj.and_then(|m| m.get("member")).and_then(Value::as_str),
                &caller_uid,
            )?;
            let mut date = default_date;
            let mut refs = RefResolver::new(runtime, &dp, workspace_id);
            let under_tid = match obj.and_then(|m| m.get("under")).and_then(Value::as_str) {
                Some(raw_under) => {
                    let target = refs.resolve(
                        raw_under,
                        parse_target_ref(&web, raw_under, &workspace_id.0, &user_id, &date)?,
                    )?;
                    user_id = target.user_id;
                    date = target.date;
                    Some(parse_tree_id(&target.node_id)?)
                }
                None => None,
            };
            let max_depth = obj
                .and_then(|m| m.get("depth"))
                .and_then(Value::as_u64)
                .map(|d| d as usize)
                .unwrap_or(DEFAULT_READ_DEPTH);
            let limit = obj
                .and_then(|m| m.get("limit"))
                .and_then(Value::as_u64)
                .map(|l| l as usize)
                .unwrap_or(DEFAULT_READ_LIMIT);

            let doc_id = today_doc_id(&user_id, &date);
            let link = match under_tid {
                Some(under) => {
                    build_today_node_link(&workspace_id.0, &user_id, &date, &under.to_string())
                }
                None => build_today_page_link(&workspace_id.0, &user_id, &date),
            };
            let (doc, exists) = open_today_doc(runtime, &dp, workspace_id, &doc_id)?;
            let tree = doc.get_tree(TODAY_OUTLINE_TREE);
            if let Some(under) = under_tid
                && !tree.contains(under)
            {
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    format!("Today node '{under}' not found on {date}"),
                ));
            }
            let all_nodes = flatten_tree(&tree, under_tid);
            let total_nodes = all_nodes.len();
            let depth_filtered: Vec<FlatNode> = all_nodes
                .into_iter()
                .filter(|n| n.depth < max_depth)
                .collect();
            let truncated = depth_filtered.len() > limit || depth_filtered.len() < total_nodes;
            let bounded: Vec<FlatNode> = depth_filtered.into_iter().take(limit).collect();
            let now_ms = runtime.deps.clock.now_epoch_ms().as_i64();
            let resolver =
                TodayMentionResolver::load(dp.as_ref(), workspace_id, &caller_uid, now_ms)?;
            let image_url = |node: &FlatNode| {
                web.web_url(&workspace_id.0, &user_id, &date, Some(&node.id_str))
                    .unwrap_or_else(|| {
                        build_today_node_link(&workspace_id.0, &user_id, &date, &node.id_str)
                    })
            };
            let markdown = render_markdown(&bounded, &resolver, &image_url);
            let nodes_json: Vec<Value> = bounded
                .iter()
                .map(|n| {
                    node_to_json(
                        &web,
                        &workspace_id.0,
                        &user_id,
                        &date,
                        &doc_id,
                        n,
                        &resolver,
                    )
                })
                .collect();

            let mut reply = json!({
                "workspaceId": workspace_id.0,
                "userId": user_id,
                "date": date,
                "timeZone": time_zone,
                "docId": doc_id,
                "link": link,
                "webUrl": web.web_url(&workspace_id.0, &user_id, &date, None),
                "exists": exists,
                "totalNodes": total_nodes,
                "returnedNodes": nodes_json.len(),
                "truncated": truncated,
                "nodes": nodes_json,
                "markdown": markdown,
            });
            refs.annotate_single(&mut reply);
            Ok(reply)
        }
        "list" => {
            let all_members = obj
                .and_then(|m| m.get("allMembers"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let target_member = if all_members {
                None
            } else {
                Some(resolve_member_id(
                    obj.and_then(|m| m.get("member")).and_then(Value::as_str),
                    &caller_uid,
                )?)
            };
            let (from, to) = resolve_date_range(
                runtime,
                None,
                obj.and_then(|m| m.get("last")).and_then(Value::as_str),
                obj.and_then(|m| m.get("from")).and_then(Value::as_str),
                obj.and_then(|m| m.get("to")).and_then(Value::as_str),
                None,
                Some(time_zone),
            )?;
            let non_empty = obj
                .and_then(|m| m.get("nonEmpty"))
                .and_then(Value::as_bool)
                .unwrap_or(false);

            let pages = scan_registered_pages(
                &dp,
                workspace_id,
                target_member.as_deref(),
                from.as_deref(),
                to.as_deref(),
            )?;
            let mut entries = Vec::new();
            for (date, uid, doc_id) in pages {
                if non_empty {
                    let (doc, exists) = open_today_doc(runtime, &dp, workspace_id, &doc_id)?;
                    if !exists {
                        continue;
                    }
                    let tree = doc.get_tree(TODAY_OUTLINE_TREE);
                    if collect_tree_children(&tree, TreeParentId::Root).is_empty() {
                        continue;
                    }
                }
                entries.push(json!({
                    "userId": uid,
                    "date": date,
                    "docId": doc_id,
                    "link": build_today_page_link(&workspace_id.0, &uid, &date),
                }));
            }
            Ok(json!({
                "workspaceId": workspace_id.0,
                "entries": entries,
                "timeZone": time_zone,
            }))
        }
        "search" => {
            let query_lower = obj
                .and_then(|m| m.get("query"))
                .and_then(Value::as_str)
                .map(|q| q.trim().to_ascii_lowercase())
                .filter(|q| !q.is_empty());
            let todo_filter = obj.and_then(|m| m.get("todo")).and_then(Value::as_str);
            let all_members = obj
                .and_then(|m| m.get("allMembers"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let target_member = if all_members {
                None
            } else {
                Some(resolve_member_id(
                    obj.and_then(|m| m.get("member")).and_then(Value::as_str),
                    &caller_uid,
                )?)
            };
            let (from, to) = resolve_date_range(
                runtime,
                obj.and_then(|m| m.get("date")).and_then(Value::as_str),
                obj.and_then(|m| m.get("last")).and_then(Value::as_str),
                obj.and_then(|m| m.get("from")).and_then(Value::as_str),
                obj.and_then(|m| m.get("to")).and_then(Value::as_str),
                Some("30d"),
                Some(time_zone),
            )?;
            let limit = obj
                .and_then(|m| m.get("limit"))
                .and_then(Value::as_u64)
                .map(|l| l as usize)
                .unwrap_or(DEFAULT_SEARCH_LIMIT);

            let pages = scan_registered_pages(
                &dp,
                workspace_id,
                target_member.as_deref(),
                from.as_deref(),
                to.as_deref(),
            )?;

            let now_ms = runtime.deps.clock.now_epoch_ms().as_i64();
            let resolver =
                TodayMentionResolver::load(dp.as_ref(), workspace_id, &caller_uid, now_ms)?;
            let mut hits = Vec::new();
            let mut scanned_pages = 0usize;
            let mut truncated = false;

            for (date, uid, doc_id) in pages {
                scanned_pages += 1;
                let (doc, exists) = open_today_doc(runtime, &dp, workspace_id, &doc_id)?;
                if !exists {
                    continue;
                }
                let tree = doc.get_tree(TODAY_OUTLINE_TREE);
                for node in flatten_tree(&tree, None) {
                    if let Some(tf) = todo_filter
                        && node.todo != Some(tf)
                    {
                        continue;
                    }
                    if let Some(ref q) = query_lower
                        && !resolver
                            .render_rich_text(&node.rich)
                            .to_lowercase()
                            .contains(q)
                    {
                        continue;
                    }
                    if hits.len() >= limit {
                        truncated = true;
                        break;
                    }
                    let mut val = node_to_json(
                        &web,
                        &workspace_id.0,
                        &uid,
                        &date,
                        &doc_id,
                        &node,
                        &resolver,
                    );
                    if let Some(map) = val.as_object_mut() {
                        let ancestors_json: Vec<Value> = node
                            .ancestors
                            .iter()
                            .map(|(aid, arich)| {
                                json!({ "id": aid, "text": resolver.render_rich_text(arich) })
                            })
                            .collect();
                        map.insert("ancestors".into(), Value::Array(ancestors_json));
                    }
                    hits.push(val);
                }
                if truncated {
                    break;
                }
            }

            Ok(json!({
                "workspaceId": workspace_id.0,
                "hits": hits,
                "scannedPages": scanned_pages,
                "truncated": truncated,
                "timeZone": time_zone,
            }))
        }
        "getImage" => {
            let raw_ref = obj
                .and_then(|m| m.get("target"))
                .and_then(Value::as_str)
                .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "target is required"))?;
            let default_user = resolve_member_id(
                obj.and_then(|m| m.get("member")).and_then(Value::as_str),
                &caller_uid,
            )?;
            let default_date = format_ymd(resolve_date_input(
                runtime,
                obj.and_then(|m| m.get("date")).and_then(Value::as_str),
                Some(time_zone),
            )?);
            let target =
                parse_target_ref(&web, raw_ref, &workspace_id.0, &default_user, &default_date)?;
            let opened = open_target(runtime, &dp, workspace_id, target)?;
            let tree = opened.doc.get_tree(TODAY_OUTLINE_TREE);
            let image = read_node_image(&tree.get_meta(opened.tid).map_err(map_loro_err)?)
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::NotFound,
                        format!(
                            "Node {} on {}/{} has no image.",
                            opened.node_id, opened.user_id, opened.date
                        ),
                    )
                })?;
            let (bytes, store_file) = fetch_image(runtime, workspace_id, &image)?;
            let inline = inline_copy(&image, &bytes);
            let path = save_image(
                &image,
                &bytes,
                store_file,
                obj.and_then(|m| m.get("out")).and_then(Value::as_str),
            )?;
            let mut reply = json!({
                "link": opened.link(&workspace_id.0),
                "path": path.to_string_lossy(),
                "image": image_json(&image),
                "bytes": bytes.len(),
            });
            opened.mark_moved(&workspace_id.0, &mut reply);
            if let (Some((mime, data)), Some(map)) = (inline, reply.as_object_mut()) {
                map.insert(
                    TODAY_INLINE_IMAGE_KEY.into(),
                    json!({ "mimeType": mime, "data": BASE64.encode(data) }),
                );
            }
            Ok(reply)
        }
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("Unknown lody_today action '{other}'"),
        )),
    }
}

struct ParsedOutlineLine {
    indent: usize,
    text: String,
    todo: Option<&'static str>,
}

fn parse_outline_lines(raw: &str, default_todo: bool) -> Vec<ParsedOutlineLine> {
    let mut out = Vec::new();
    for line in raw.lines() {
        let trimmed_end = line.trim_end();
        if trimmed_end.trim().is_empty() {
            continue;
        }
        let leading_spaces = trimmed_end
            .chars()
            .take_while(|c| *c == ' ' || *c == '\t')
            .map(|c| if c == '\t' { 2 } else { 1 })
            .sum::<usize>();
        let mut rest = trimmed_end.trim_start();
        for bullet in ["- ", "* ", "+ "] {
            if let Some(stripped) = rest.strip_prefix(bullet) {
                rest = stripped;
                break;
            }
        }
        let (todo, text) = if let Some(s) = rest
            .strip_prefix("[ ] ")
            .or_else(|| rest.strip_prefix("[] "))
        {
            (Some("todo"), s.trim_start())
        } else if let Some(s) = rest
            .strip_prefix("[x] ")
            .or_else(|| rest.strip_prefix("[X] "))
        {
            (Some("done"), s.trim_start())
        } else {
            (if default_todo { Some("todo") } else { None }, rest)
        };
        out.push(ParsedOutlineLine {
            indent: leading_spaces,
            text: text.to_string(),
            todo,
        });
    }
    out
}

fn insert_position(
    tree: &LoroTree,
    under: Option<TreeID>,
    top: bool,
    before: Option<TreeID>,
    after: Option<TreeID>,
) -> PortResult<(TreeParentId, usize)> {
    if let Some(anchor) = before.or(after) {
        if !tree.contains(anchor) {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("Anchor node '{anchor}' not found"),
            ));
        }
        let parent = tree.parent(anchor).unwrap_or(TreeParentId::Root);
        let siblings = collect_tree_children(tree, parent);
        let pos = siblings
            .iter()
            .position(|&id| id == anchor)
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "Anchor sibling missing"))?;
        let idx = if before.is_some() { pos } else { pos + 1 };
        return Ok((parent, idx));
    }
    let parent = match under {
        Some(u) => {
            if !tree.contains(u) {
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    format!("Parent node '{u}' not found"),
                ));
            }
            TreeParentId::Node(u)
        }
        None => TreeParentId::Root,
    };
    let idx = if top {
        0
    } else {
        collect_tree_children(tree, parent).len()
    };
    Ok((parent, idx))
}

fn create_node_with_content(
    tree: &LoroTree,
    parent: TreeParentId,
    index: usize,
    rich: &TodayRichText,
    todo: Option<&str>,
) -> PortResult<TreeID> {
    let tid = tree.create_at(parent, index).map_err(map_loro_err)?;
    let meta = tree.get_meta(tid).map_err(map_loro_err)?;
    write_node_rich_text(&meta, rich)?;
    if let Some(t) = todo {
        write_node_todo(&meta, Some(t))?;
    }
    Ok(tid)
}

/// Creates one parsed Markdown fragment and its children (pre-order ids into `created`).
/// A table fragment becomes a structured table.
fn create_parsed_fragment(
    tree: &LoroTree,
    parent: TreeParentId,
    index: usize,
    fragment: &TodayParsedFragment,
    workspace_id: &str,
    created: &mut Vec<TreeID>,
) -> PortResult<TreeID> {
    if matches!(fragment.block, Some(TodayNodeBlock::Table)) {
        let table = parse_today_table(&fragment.text)
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "Invalid Markdown table"))?;
        let tid = tree.create_at(parent, index).map_err(map_loro_err)?;
        write_table_node(&tree.get_meta(tid).map_err(map_loro_err)?, table)?;
        created.push(tid);
        return Ok(tid);
    }
    let code = matches!(fragment.block, Some(TodayNodeBlock::Code { .. }));
    let rich = if fragment.block.is_some() {
        TodayRichText {
            text: fragment.text.clone(),
            mentions: Vec::new(),
        }
    } else {
        hydrate_today_text(&fragment.text, workspace_id)
    };
    let todo = fragment.todo.filter(|_| !code).map(|todo| todo.as_str());
    let tid = create_node_with_content(tree, parent, index, &rich, todo)?;
    if code {
        write_node_block(
            &tree.get_meta(tid).map_err(map_loro_err)?,
            fragment.block.as_ref(),
        )?;
    }
    created.push(tid);
    for (child_index, child) in fragment.children.iter().enumerate() {
        create_parsed_fragment(
            tree,
            TreeParentId::Node(tid),
            child_index,
            child,
            workspace_id,
            created,
        )?;
    }
    Ok(tid)
}

/// The JSON of a node just written on its resolved page.
fn updated_node_json(
    web: &TodayWebContext,
    workspace_id: &WorkspaceId,
    opened: &OpenedTarget,
    resolver: &TodayMentionResolver,
) -> PortResult<Value> {
    let tree = opened.doc.get_tree(TODAY_OUTLINE_TREE);
    let node = flatten_tree(&tree, None)
        .into_iter()
        .find(|n| n.id == opened.tid)
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "Updated node missing"))?;
    Ok(node_to_json(
        web,
        &workspace_id.0,
        &opened.user_id,
        &opened.date,
        &opened.doc_id,
        &node,
        resolver,
    ))
}

/// Makes a node a structured table holding `table` (its `text` becomes the projection).
fn write_table_node(meta: &LoroMap, table: TodayTable) -> PortResult<()> {
    write_node_block(meta, Some(&TodayNodeBlock::Table))?;
    edit_today_table(meta, &TodayTableEdit::Replace(table))?;
    Ok(())
}

fn is_descendant_of(tree: &LoroTree, candidate: TreeID, ancestor: TreeID) -> bool {
    let mut cur = tree.parent(candidate);
    while let Some(TreeParentId::Node(p)) = cur {
        if p == ancestor {
            return true;
        }
        cur = tree.parent(p);
    }
    false
}

pub(crate) fn handle_today_edit(
    runtime: &DaemonRuntime,
    caller: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    action: &str,
    args: Value,
) -> PortResult<Value> {
    let dp = require_dp(runtime)?;
    let caller_uid = prepare_today(runtime, caller, workspace_id)?;
    let mut sync = if let Some(remote) = runtime.remote_sync_handle_cloned() {
        remote.authorize_today_write(&workspace_id.0)?;
        "synced"
    } else {
        "offline"
    };
    let obj = args.as_object().ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "today_edit arguments must be a JSON object",
        )
    })?;
    let time_zone = obj.get("timeZone").and_then(Value::as_str).unwrap_or("UTC");
    let default_date = format_ymd(resolve_date_input(
        runtime,
        obj.get("date").and_then(Value::as_str),
        Some(time_zone),
    )?);
    let default_user = resolve_member_id(obj.get("member").and_then(Value::as_str), &caller_uid)?;
    let web = TodayWebContext::load(runtime, workspace_id);

    match action {
        "add" => {
            let text = obj
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "text is required"))?;
            let is_markdown = obj
                .get("markdown")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let code_lang = requested_code_lang(obj, None)?;
            let top = obj.get("top").and_then(Value::as_bool).unwrap_or(false);
            let is_todo = obj.get("todo").and_then(Value::as_bool).unwrap_or(false);
            let is_outline = obj.get("outline").and_then(Value::as_bool).unwrap_or(false);

            let mut user_id = default_user;
            let mut date = default_date;
            let mut refs = RefResolver::new(runtime, &dp, workspace_id);
            let mut anchored = false;
            let under_tid = match obj.get("under").and_then(Value::as_str) {
                Some(r) => {
                    let t = refs.resolve(
                        r,
                        parse_target_ref(&web, r, &workspace_id.0, &user_id, &date)?,
                    )?;
                    if anchored {
                        require_same_page(&t, &user_id, &date)?;
                    }
                    anchored = true;
                    user_id = t.user_id;
                    date = t.date;
                    Some(parse_tree_id(&t.node_id)?)
                }
                None => None,
            };
            let before_tid = match obj.get("before").and_then(Value::as_str) {
                Some(r) => {
                    let t = refs.resolve(
                        r,
                        parse_target_ref(&web, r, &workspace_id.0, &user_id, &date)?,
                    )?;
                    if anchored {
                        require_same_page(&t, &user_id, &date)?;
                    }
                    anchored = true;
                    user_id = t.user_id;
                    date = t.date;
                    Some(parse_tree_id(&t.node_id)?)
                }
                None => None,
            };
            let after_tid = match obj.get("after").and_then(Value::as_str) {
                Some(r) => {
                    let t = refs.resolve(
                        r,
                        parse_target_ref(&web, r, &workspace_id.0, &user_id, &date)?,
                    )?;
                    if anchored {
                        require_same_page(&t, &user_id, &date)?;
                    }
                    user_id = t.user_id;
                    date = t.date;
                    Some(parse_tree_id(&t.node_id)?)
                }
                None => None,
            };

            let doc_id = today_doc_id(&user_id, &date);
            let (doc, _) = open_today_doc(runtime, &dp, workspace_id, &doc_id)?;
            let tree = doc.get_tree(TODAY_OUTLINE_TREE);
            let (base_parent, mut base_idx) =
                insert_position(&tree, under_tid, top, before_tid, after_tid)?;

            let mut created_ids = Vec::new();
            let mut created_links = Vec::new();

            if is_markdown {
                let mut fragments = parse_today_markdown(text);
                if fragments.is_empty() {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "Input Markdown is empty.",
                    ));
                }
                if is_todo {
                    for fragment in &mut fragments {
                        if fragment.todo.is_none() && fragment.block.is_none() {
                            fragment.todo = Some(lody_core::today::TodayTodoState::Todo);
                        }
                    }
                }
                let mut created = Vec::new();
                for fragment in &fragments {
                    create_parsed_fragment(
                        &tree,
                        base_parent,
                        base_idx,
                        fragment,
                        &workspace_id.0,
                        &mut created,
                    )?;
                    base_idx += 1;
                }
                for tid in created {
                    let id_str = tid.to_string();
                    created_links.push(build_today_node_link(
                        &workspace_id.0,
                        &user_id,
                        &date,
                        &id_str,
                    ));
                    created_ids.push(id_str);
                }
            } else if let Some(lang) = code_lang {
                let tid =
                    create_node_with_content(&tree, base_parent, base_idx, &code_text(text), None)?;
                write_node_block(
                    &tree.get_meta(tid).map_err(map_loro_err)?,
                    Some(&TodayNodeBlock::Code { lang }),
                )?;
                let id_str = tid.to_string();
                created_links.push(build_today_node_link(
                    &workspace_id.0,
                    &user_id,
                    &date,
                    &id_str,
                ));
                created_ids.push(id_str);
            } else if is_outline {
                let items = parse_outline_lines(text, is_todo);
                if items.is_empty() {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "outline text contains no non-empty items",
                    ));
                }
                let mut stack: Vec<(usize, TreeID)> = Vec::new();
                for item in items {
                    while let Some(&(top_indent, _)) = stack.last() {
                        if item.indent <= top_indent {
                            stack.pop();
                        } else {
                            break;
                        }
                    }
                    let (parent, idx) = match stack.last() {
                        Some(&(_, pid)) => {
                            let p = TreeParentId::Node(pid);
                            let len = collect_tree_children(&tree, p).len();
                            (p, len)
                        }
                        None => {
                            let idx = base_idx;
                            base_idx += 1;
                            (base_parent, idx)
                        }
                    };
                    let rich = hydrate_today_text(&item.text, &workspace_id.0);
                    let tid = create_node_with_content(&tree, parent, idx, &rich, item.todo)?;
                    let id_str = tid.to_string();
                    created_links.push(build_today_node_link(
                        &workspace_id.0,
                        &user_id,
                        &date,
                        &id_str,
                    ));
                    created_ids.push(id_str);
                    stack.push((item.indent, tid));
                }
            } else {
                let todo_opt = if is_todo { Some("todo") } else { None };
                let rich = hydrate_today_text(text, &workspace_id.0);
                let tid = create_node_with_content(&tree, base_parent, base_idx, &rich, todo_opt)?;
                let id_str = tid.to_string();
                created_links.push(build_today_node_link(
                    &workspace_id.0,
                    &user_id,
                    &date,
                    &id_str,
                ));
                created_ids.push(id_str);
            }

            persist_today_doc(runtime, &dp, workspace_id, &doc_id, &doc, &mut sync)?;
            let mut reply = json!({
                "workspaceId": workspace_id.0,
                "userId": user_id,
                "date": date,
                "timeZone": time_zone,
                "docId": doc_id,
                "createdIds": created_ids,
                "createdLinks": created_links,
                "sync": sync,
            });
            refs.annotate(&mut reply);
            Ok(reply)
        }
        "edit" => {
            let raw_ref = obj
                .get("ref")
                .and_then(Value::as_str)
                .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "ref is required"))?;
            let new_text = obj
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "text is required"))?;
            let is_markdown = obj
                .get("markdown")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let expect_text = obj.get("expectText").and_then(Value::as_str);
            let allow_drop = obj
                .get("allowDropMentions")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            let target =
                parse_target_ref(&web, raw_ref, &workspace_id.0, &default_user, &default_date)?;
            let opened = open_target(runtime, &dp, workspace_id, target)?;
            let tree = opened.doc.get_tree(TODAY_OUTLINE_TREE);
            let tid = opened.tid;
            let now_ms = runtime.deps.clock.now_epoch_ms().as_i64();
            let resolver =
                TodayMentionResolver::load(dp.as_ref(), workspace_id, &caller_uid, now_ms)?;
            let meta = tree.get_meta(tid).map_err(map_loro_err)?;
            let existing_block = read_node_block(&meta);
            let existing_rich = match existing_block {
                Some(TodayNodeBlock::Table) => TodayRichText {
                    text: read_today_table(&meta)
                        .map(|table| serialize_today_table(&table))
                        .unwrap_or_default(),
                    mentions: Vec::new(),
                },
                _ => read_node_rich_text(&meta),
            };
            if let Some(expected) = expect_text {
                let rendered_existing = resolver.render_rich_text(&existing_rich);
                if rendered_existing != expected && existing_rich.text != expected {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "Node text does not match expectText",
                    ));
                }
            }
            let requested_kind = obj.get("kind").and_then(Value::as_str);
            let (next_block, next_rich) = if is_markdown {
                let fragment = single_markdown_fragment(new_text)?;
                match fragment.block {
                    Some(block) => (
                        Some(block),
                        TodayRichText {
                            text: fragment.text,
                            mentions: Vec::new(),
                        },
                    ),
                    None => (None, hydrate_today_text(&fragment.text, &workspace_id.0)),
                }
            } else if matches!(existing_block, Some(TodayNodeBlock::Table))
                && requested_kind.is_none()
            {
                // `edit` of a table node with a GFM table is a replace (ids kept by position).
                if parse_today_table(new_text).is_none() {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "This node is a table: text must be a GFM table (header, delimiter row, rows), or pass kind \"text\" or \"code\" to convert it; use the cell action for one cell.",
                    ));
                }
                (
                    Some(TodayNodeBlock::Table),
                    TodayRichText {
                        text: new_text.to_string(),
                        mentions: Vec::new(),
                    },
                )
            } else {
                let existing_lang = match &existing_block {
                    Some(TodayNodeBlock::Code { lang }) => Some(lang.as_str()),
                    _ => None,
                };
                match requested_code_lang(obj, existing_lang)? {
                    Some(lang) => (Some(TodayNodeBlock::Code { lang }), code_text(new_text)),
                    None => (None, hydrate_today_text(new_text, &workspace_id.0)),
                }
            };
            check_mentions_preserved(&existing_rich.mentions, &next_rich.mentions, allow_drop)?;
            if matches!(next_block, Some(TodayNodeBlock::Table)) {
                let table = parse_today_table(&next_rich.text).ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "Invalid Markdown table")
                })?;
                write_table_node(&meta, table)?;
            } else {
                write_node_block(&meta, next_block.as_ref())?;
                write_node_rich_text(&meta, &next_rich)?;
            }
            persist_today_doc(
                runtime,
                &dp,
                workspace_id,
                &opened.doc_id,
                &opened.doc,
                &mut sync,
            )?;
            let mut reply = json!({
                "node": updated_node_json(&web, workspace_id, &opened, &resolver)?,
                "sync": sync,
            });
            opened.mark_moved(&workspace_id.0, &mut reply);
            Ok(reply)
        }
        "cell" => {
            let raw_ref = obj
                .get("target")
                .and_then(Value::as_str)
                .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "target is required"))?;
            let index = |key: &str| {
                obj.get(key)
                    .and_then(Value::as_u64)
                    .and_then(|v| usize::try_from(v).ok())
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            format!("{key} must be a non-negative integer"),
                        )
                    })
            };
            let (row, col) = (index("row")?, index("col")?);
            let value = obj
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "text is required"))?;
            let target =
                parse_target_ref(&web, raw_ref, &workspace_id.0, &default_user, &default_date)?;
            let opened = open_target(runtime, &dp, workspace_id, target)?;
            let tree = opened.doc.get_tree(TODAY_OUTLINE_TREE);
            let meta = tree.get_meta(opened.tid).map_err(map_loro_err)?;
            let table = matches!(read_node_block(&meta), Some(TodayNodeBlock::Table))
                .then(|| read_today_table(&meta))
                .flatten()
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("Today node '{}' is not a table", opened.node_id),
                    )
                })?;
            if row > table.rows.len() || col >= table.header.len() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!(
                        "Cell ({row}, {col}) is outside the table: rows 0..={} (0 = header), columns 0..{}",
                        table.rows.len(),
                        table.header.len()
                    ),
                ));
            }
            edit_today_table(
                &meta,
                &TodayTableEdit::Cell {
                    row,
                    col,
                    value: value.replace("\r\n", "\n").replace('\r', "\n"),
                },
            )?;
            persist_today_doc(
                runtime,
                &dp,
                workspace_id,
                &opened.doc_id,
                &opened.doc,
                &mut sync,
            )?;
            let now_ms = runtime.deps.clock.now_epoch_ms().as_i64();
            let resolver =
                TodayMentionResolver::load(dp.as_ref(), workspace_id, &caller_uid, now_ms)?;
            let mut reply = json!({
                "node": updated_node_json(&web, workspace_id, &opened, &resolver)?,
                "sync": sync,
            });
            opened.mark_moved(&workspace_id.0, &mut reply);
            Ok(reply)
        }
        "uploadImage" | "removeImage" | "editImage" => {
            let raw_ref = obj
                .get("target")
                .and_then(Value::as_str)
                .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "target is required"))?;
            let target =
                parse_target_ref(&web, raw_ref, &workspace_id.0, &default_user, &default_date)?;
            let opened = open_target(runtime, &dp, workspace_id, target)?;
            let tree = opened.doc.get_tree(TODAY_OUTLINE_TREE);
            let meta = tree.get_meta(opened.tid).map_err(map_loro_err)?;
            let mut removed = None;
            if action == "uploadImage" {
                let image = upload_image(
                    runtime,
                    workspace_id,
                    &web,
                    &UploadImageArgs {
                        path: obj.get("path").and_then(Value::as_str),
                        url: obj.get("url").and_then(Value::as_str),
                        alt: obj.get("alt").and_then(Value::as_str),
                        display_width: obj.get("displayWidth").and_then(Value::as_f64),
                    },
                )?;
                write_node_image(&meta, Some(&image))?;
            } else if action == "editImage" {
                let mut image = read_node_image(&meta).ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "The node has no image")
                })?;
                if let Some(alt) = obj.get("alt").and_then(Value::as_str) {
                    image.alt = Some(alt.trim().to_string()).filter(|alt| !alt.is_empty());
                }
                // Width only, aspect locked, as the editors resize: a free height goes with it.
                match obj.get("displayWidth") {
                    Some(Value::Null) => {
                        image.display_width = None;
                        image.display_height = None;
                    }
                    Some(width) => {
                        image.display_width = width.as_f64();
                        image.display_height = None;
                    }
                    None => {}
                }
                write_node_image(&meta, Some(&image))?;
            } else {
                removed = Some(read_node_image(&meta).is_some());
                write_node_image(&meta, None)?;
            }
            persist_today_doc(
                runtime,
                &dp,
                workspace_id,
                &opened.doc_id,
                &opened.doc,
                &mut sync,
            )?;
            let now_ms = runtime.deps.clock.now_epoch_ms().as_i64();
            let resolver =
                TodayMentionResolver::load(dp.as_ref(), workspace_id, &caller_uid, now_ms)?;
            let mut result = json!({
                "node": updated_node_json(&web, workspace_id, &opened, &resolver)?,
                "sync": sync,
            });
            if let (Some(removed), Some(map)) = (removed, result.as_object_mut()) {
                map.insert("removed".into(), json!(removed));
            }
            opened.mark_moved(&workspace_id.0, &mut result);
            Ok(result)
        }
        "todo" => {
            let refs = obj
                .get("refs")
                .and_then(Value::as_array)
                .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "refs is required"))?;
            let mode = obj.get("mode").and_then(Value::as_str).unwrap_or("toggle");

            let mut by_page: BTreeMap<(String, String), Vec<TreeID>> = BTreeMap::new();
            let mut order: Vec<(String, String, TreeID)> = Vec::new();
            let mut resolver_refs = RefResolver::new(runtime, &dp, workspace_id);
            for entry in refs {
                let raw = entry.as_str().ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "Each ref must be a string")
                })?;
                let target = resolver_refs.resolve(
                    raw,
                    parse_target_ref(&web, raw, &workspace_id.0, &default_user, &default_date)?,
                )?;
                let tid = parse_tree_id(&target.node_id)?;
                by_page
                    .entry((target.user_id.clone(), target.date.clone()))
                    .or_default()
                    .push(tid);
                order.push((target.user_id, target.date, tid));
            }

            let now_ms = runtime.deps.clock.now_epoch_ms().as_i64();
            let resolver =
                TodayMentionResolver::load(dp.as_ref(), workspace_id, &caller_uid, now_ms)?;
            let mut updated_map: HashMap<(String, String, TreeID), Value> = HashMap::new();
            for ((uid, date), tids) in by_page {
                let doc_id = today_doc_id(&uid, &date);
                let (doc, _) = open_today_doc(runtime, &dp, workspace_id, &doc_id)?;
                let tree = doc.get_tree(TODAY_OUTLINE_TREE);
                for &tid in &tids {
                    if !tree.contains(tid) {
                        return Err(PortError::new(
                            PortErrorKind::NotFound,
                            format!("Today node '{tid}' not found on {date}"),
                        ));
                    }
                    let meta = tree.get_meta(tid).map_err(map_loro_err)?;
                    if read_node_block(&meta).is_some() {
                        return Err(PortError::new(
                            PortErrorKind::InvalidInput,
                            format!(
                                "Today node '{tid}' is a code or table block and has no to-do state"
                            ),
                        ));
                    }
                    let current = read_node_todo(&meta);
                    let next = match mode {
                        "open" => Some("todo"),
                        "done" => Some("done"),
                        "clear" => None,
                        "toggle" => match current {
                            None => Some("todo"),
                            Some("open") => Some("done"),
                            Some("done") => Some("todo"),
                            Some(_) => Some("todo"),
                        },
                        other => {
                            return Err(PortError::new(
                                PortErrorKind::InvalidInput,
                                format!("Invalid todo mode '{other}'"),
                            ));
                        }
                    };
                    write_node_todo(&meta, next)?;
                }
                persist_today_doc(runtime, &dp, workspace_id, &doc_id, &doc, &mut sync)?;
                let flat = flatten_tree(&tree, None);
                for tid in tids {
                    if let Some(node) = flat.iter().find(|n| n.id == tid) {
                        updated_map.insert(
                            (uid.clone(), date.clone(), tid),
                            node_to_json(
                                &web,
                                &workspace_id.0,
                                &uid,
                                &date,
                                &doc_id,
                                node,
                                &resolver,
                            ),
                        );
                    }
                }
            }

            let updated: Vec<Value> = order
                .into_iter()
                .filter_map(|k| updated_map.get(&k).cloned())
                .collect();
            let mut reply = json!({
                "updated": updated,
                "sync": sync,
            });
            resolver_refs.annotate(&mut reply);
            Ok(reply)
        }
        "move" => {
            let refs = obj
                .get("refs")
                .and_then(Value::as_array)
                .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "refs is required"))?;
            let mut targets = Vec::with_capacity(refs.len());
            let mut resolver_refs = RefResolver::new(runtime, &dp, workspace_id);
            for entry in refs {
                let raw = entry.as_str().ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "Each ref must be a string")
                })?;
                let target =
                    parse_target_ref(&web, raw, &workspace_id.0, &default_user, &default_date)?;
                targets.push(resolver_refs.resolve(raw, target)?);
            }
            let first = targets.first().ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "refs cannot be empty")
            })?;
            let page_user = first.user_id.clone();
            let page_date = first.date.clone();
            for t in &targets {
                if t.user_id != page_user || t.date != page_date {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "Same-page move only: all refs must belong to the same member and date",
                    ));
                }
            }
            let doc_id = today_doc_id(&page_user, &page_date);
            let (doc, _) = open_today_doc(runtime, &dp, workspace_id, &doc_id)?;
            let tree = doc.get_tree(TODAY_OUTLINE_TREE);

            let mut tids = Vec::with_capacity(targets.len());
            for t in &targets {
                let tid = parse_tree_id(&t.node_id)?;
                if !tree.contains(tid) {
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        format!("Today node '{}' not found on {page_date}", t.node_id),
                    ));
                }
                tids.push(tid);
            }
            // Deduplicate nodes already covered by a selected ancestor and preserve document order.
            let selected_set: HashSet<TreeID> = tids.iter().copied().collect();
            let top_level_set: HashSet<TreeID> = selected_set
                .iter()
                .copied()
                .filter(|&tid| {
                    !selected_set
                        .iter()
                        .any(|&anc| anc != tid && is_descendant_of(&tree, tid, anc))
                })
                .collect();
            let deduped: Vec<TreeID> = flatten_tree(&tree, None)
                .into_iter()
                .map(|n| n.id)
                .filter(|id| top_level_set.contains(id))
                .collect();

            let under_opt = match obj.get("under").and_then(Value::as_str) {
                Some("root") => Some(TreeParentId::Root),
                Some(r) => {
                    let t = resolver_refs.resolve(
                        r,
                        parse_target_ref(&web, r, &workspace_id.0, &page_user, &page_date)?,
                    )?;
                    if t.user_id != page_user || t.date != page_date {
                        return Err(PortError::new(
                            PortErrorKind::InvalidInput,
                            "under target must be on the same Today page",
                        ));
                    }
                    let u = parse_tree_id(&t.node_id)?;
                    if !tree.contains(u) {
                        return Err(PortError::new(
                            PortErrorKind::NotFound,
                            format!("Destination parent '{u}' not found"),
                        ));
                    }
                    Some(TreeParentId::Node(u))
                }
                None => None,
            };
            let before_tid = match obj.get("before").and_then(Value::as_str) {
                Some(r) => {
                    let t = resolver_refs.resolve(
                        r,
                        parse_target_ref(&web, r, &workspace_id.0, &page_user, &page_date)?,
                    )?;
                    require_same_page(&t, &page_user, &page_date)?;
                    Some(parse_tree_id(&t.node_id)?)
                }
                None => None,
            };
            let after_tid = match obj.get("after").and_then(Value::as_str) {
                Some(r) => {
                    let t = resolver_refs.resolve(
                        r,
                        parse_target_ref(&web, r, &workspace_id.0, &page_user, &page_date)?,
                    )?;
                    require_same_page(&t, &page_user, &page_date)?;
                    Some(parse_tree_id(&t.node_id)?)
                }
                None => None,
            };

            apply_today_tree_move(&tree, &deduped, under_opt, before_tid, after_tid)?;
            let moved_links: Vec<String> = deduped
                .iter()
                .map(|tid| {
                    build_today_node_link(&workspace_id.0, &page_user, &page_date, &tid.to_string())
                })
                .collect();

            persist_today_doc(runtime, &dp, workspace_id, &doc_id, &doc, &mut sync)?;
            let mut reply = json!({
                "movedLinks": moved_links,
                "sync": sync,
            });
            resolver_refs.annotate(&mut reply);
            Ok(reply)
        }
        "rm" => {
            let refs = obj
                .get("refs")
                .and_then(Value::as_array)
                .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "refs is required"))?;
            let recursive = obj
                .get("recursive")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            let mut by_page: BTreeMap<(String, String), Vec<(String, TreeID)>> = BTreeMap::new();
            let mut resolver_refs = RefResolver::new(runtime, &dp, workspace_id);
            for entry in refs {
                let raw = entry.as_str().ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "Each ref must be a string")
                })?;
                let target = resolver_refs.resolve(
                    raw,
                    parse_target_ref(&web, raw, &workspace_id.0, &default_user, &default_date)?,
                )?;
                let tid = parse_tree_id(&target.node_id)?;
                by_page
                    .entry((target.user_id, target.date))
                    .or_default()
                    .push((raw.to_string(), tid));
            }

            let mut removed_links = Vec::new();
            let mut already_missing = Vec::new();

            for ((uid, date), entries) in by_page {
                let doc_id = today_doc_id(&uid, &date);
                let (doc, _) = open_today_doc(runtime, &dp, workspace_id, &doc_id)?;
                let tree = doc.get_tree(TODAY_OUTLINE_TREE);

                // Validate non-recursive deletes before mutating.
                for (_, tid) in &entries {
                    if !tree.contains(*tid) {
                        continue;
                    }
                    let has_children =
                        !collect_tree_children(&tree, TreeParentId::Node(*tid)).is_empty();
                    if has_children && !recursive {
                        return Err(PortError::new(
                            PortErrorKind::InvalidInput,
                            format!(
                                "Today node '{tid}' has children; pass recursive: true to delete its subtree."
                            ),
                        ));
                    }
                }

                let mut mutated = false;
                for (raw_ref, tid) in entries {
                    if !tree.contains(tid) {
                        already_missing.push(raw_ref);
                        continue;
                    }
                    tree.delete(tid).map_err(map_loro_err)?;
                    mutated = true;
                    removed_links.push(build_today_node_link(
                        &workspace_id.0,
                        &uid,
                        &date,
                        &tid.to_string(),
                    ));
                }
                if mutated {
                    persist_today_doc(runtime, &dp, workspace_id, &doc_id, &doc, &mut sync)?;
                }
            }

            let mut reply = json!({
                "removedLinks": removed_links,
                "alreadyMissing": already_missing,
                "sync": sync,
            });
            resolver_refs.annotate(&mut reply);
            Ok(reply)
        }
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("Unknown lody_today_edit action '{other}'"),
        )),
    }
}

fn apply_today_tree_move(
    tree: &LoroTree,
    deduped: &[TreeID],
    under_opt: Option<TreeParentId>,
    before_tid: Option<TreeID>,
    after_tid: Option<TreeID>,
) -> PortResult<()> {
    if let Some(anchor) = before_tid.or(after_tid) {
        if !tree.contains(anchor) {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("Anchor node '{anchor}' not found"),
            ));
        }
        let anchor_parent = tree.parent(anchor).unwrap_or(TreeParentId::Root);
        if let Some(requested_parent) = under_opt
            && requested_parent != anchor_parent
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Anchor node '{anchor}' is not under the requested parent"),
            ));
        }
        for &tid in deduped {
            if anchor == tid || is_descendant_of(tree, anchor, tid) {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "Cannot move a node relative to itself or its own descendant",
                ));
            }
        }
        if before_tid.is_some() {
            for &tid in deduped {
                let siblings_without_tid: Vec<TreeID> = collect_tree_children(tree, anchor_parent)
                    .into_iter()
                    .filter(|&s| s != tid)
                    .collect();
                let anchor_idx = siblings_without_tid
                    .iter()
                    .position(|&s| s == anchor)
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::NotFound, "Anchor sibling missing")
                    })?;
                tree.mov_to(tid, anchor_parent, anchor_idx)
                    .map_err(map_loro_err)?;
            }
        } else {
            let mut prev_anchor = anchor;
            for &tid in deduped {
                let siblings_without_tid: Vec<TreeID> = collect_tree_children(tree, anchor_parent)
                    .into_iter()
                    .filter(|&s| s != tid)
                    .collect();
                let anchor_idx = siblings_without_tid
                    .iter()
                    .position(|&s| s == prev_anchor)
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::NotFound, "Anchor sibling missing")
                    })?;
                tree.mov_to(tid, anchor_parent, anchor_idx + 1)
                    .map_err(map_loro_err)?;
                prev_anchor = tid;
            }
        }
        return Ok(());
    }

    if let Some(parent) = under_opt {
        for &tid in deduped {
            if let TreeParentId::Node(p) = parent
                && (p == tid || is_descendant_of(tree, p, tid))
            {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "Cannot move a node under itself or its own descendant",
                ));
            }
        }
        for &tid in deduped {
            let siblings_without_tid_len = collect_tree_children(tree, parent)
                .into_iter()
                .filter(|&s| s != tid)
                .count();
            tree.mov_to(tid, parent, siblings_without_tid_len)
                .map_err(map_loro_err)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod today_runtime_tests {
    use super::*;

    fn root_texts(tree: &LoroTree) -> Vec<String> {
        collect_tree_children(tree, TreeParentId::Root)
            .into_iter()
            .map(|id| read_node_rich_text(&tree.get_meta(id).unwrap()).text)
            .collect()
    }

    #[test]
    fn today_tree_move_preserves_order_for_same_parent_before_after_and_under() {
        let doc = LoroDoc::new();
        configure_today_text_styles(&doc);
        let tree = doc.get_tree(TODAY_OUTLINE_TREE);
        tree.enable_fractional_index(TODAY_FRACTIONAL_INDEX_JITTER);

        let a = create_node_with_content(
            &tree,
            TreeParentId::Root,
            0,
            &hydrate_today_text("A", "ws"),
            None,
        )
        .unwrap();
        let b = create_node_with_content(
            &tree,
            TreeParentId::Root,
            1,
            &hydrate_today_text("B", "ws"),
            None,
        )
        .unwrap();
        let c = create_node_with_content(
            &tree,
            TreeParentId::Root,
            2,
            &hydrate_today_text("C", "ws"),
            None,
        )
        .unwrap();
        let d = create_node_with_content(
            &tree,
            TreeParentId::Root,
            3,
            &hydrate_today_text("D", "ws"),
            None,
        )
        .unwrap();

        // Move [A, B] after D -> [C, D, A, B]
        apply_today_tree_move(&tree, &[a, b], None, None, Some(d)).unwrap();
        assert_eq!(root_texts(&tree), vec!["C", "D", "A", "B"]);

        // Move [A, B] before D -> [C, A, B, D]
        apply_today_tree_move(&tree, &[a, b], None, Some(d), None).unwrap();
        assert_eq!(root_texts(&tree), vec!["C", "A", "B", "D"]);

        // Move C under root (already a root child) -> [A, B, D, C] without OutOfBound
        apply_today_tree_move(&tree, &[c], Some(TreeParentId::Root), None, None).unwrap();
        assert_eq!(root_texts(&tree), vec!["A", "B", "D", "C"]);

        // Move [B] under A -> root is [A, D, C], A's child is [B]
        apply_today_tree_move(&tree, &[b], Some(TreeParentId::Node(a)), None, None).unwrap();
        assert_eq!(root_texts(&tree), vec!["A", "D", "C"]);
        let a_kids: Vec<String> = collect_tree_children(&tree, TreeParentId::Node(a))
            .into_iter()
            .map(|id| read_node_rich_text(&tree.get_meta(id).unwrap()).text)
            .collect();
        assert_eq!(a_kids, vec!["B"]);

        // Moving A under its own descendant B must fail
        let err = apply_today_tree_move(&tree, &[a], Some(TreeParentId::Node(b)), None, None)
            .expect_err("cycle move must fail");
        assert_eq!(err.kind, PortErrorKind::InvalidInput);
    }
}
