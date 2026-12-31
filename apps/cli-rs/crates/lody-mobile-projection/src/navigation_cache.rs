//! Bounded cache, paging, and `RowDetail` framing for `Query::Navigation`.
//!
//! Shared pure L1 layer between Desktop `lody-app-server` and mobile hosts:
//! owns the LRU projection cache, monotonic `layout_revision` history,
//! `Position::Tail` ring-buffer paging, per-row `before`/`after` edge cursors,
//! and deterministic FNV-1a row versions.

use crate::catalog::PinSection;
use crate::navigation::{
    NavCursorItem, NavPageResult, NavSessionMeta, NavigationMachineInfo, NavigationProjection,
    NavigationProjectionInput,
};
use crate::status_rules::{compare_fractional_indices, is_pin_order_key};
use lody_app_protocol::navigation::{
    NAVIGATION_MAX_PAGE_LIMIT, NavigationGroupBy, NavigationList, NavigationPart, NavigationScope,
};
use lody_app_protocol::next::{Error, Message, Position, Revision, RowDetail, TurnId};
use serde_json::Value;
use std::collections::{BTreeMap, VecDeque};
use std::sync::Arc;

const MAX_NAV_CACHE_ENTRIES: usize = 8;
const MAX_NAV_LAYOUT_HISTORY: usize = 64;

/// Parses a single `["pinSection", id]` workspace Flock row into a [`PinSection`].
/// Accepts either `name` (canonical) or `label` (legacy/view fixture) and validates
/// non-empty id/name and a non-zero fractional-index `orderKey`.
pub fn parse_pin_section_value(row_id: &str, value: &Value) -> Option<PinSection> {
    let trimmed_id = row_id.trim();
    if trimmed_id.is_empty() || trimmed_id.chars().any(char::is_control) {
        return None;
    }
    let obj = value.as_object()?;
    if let Some(embedded_id) = obj.get("id").and_then(Value::as_str).map(str::trim)
        && !embedded_id.is_empty()
        && embedded_id != trimmed_id
    {
        return None;
    }
    let name = obj
        .get("name")
        .or_else(|| obj.get("label"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.chars().any(char::is_control))?;
    let order_key = obj
        .get("orderKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| is_pin_order_key(s))?;
    Some(PinSection {
        id: trimmed_id.to_owned(),
        name: name.to_owned(),
        order_key: order_key.to_owned(),
    })
}

/// Parses and sorts `["pinSection", id]` rows from `{ws}:wf:workspace`.
pub fn parse_pin_section_rows(rows: &[(Vec<String>, Value)]) -> Vec<PinSection> {
    let mut out = Vec::new();
    for (key, value) in rows {
        if key.len() != 2 || key.first().map(String::as_str) != Some("pinSection") {
            continue;
        }
        let Some(row_id) = key.get(1).map(String::as_str) else {
            continue;
        };
        if let Some(section) = parse_pin_section_value(row_id, value) {
            out.push(section);
        }
    }
    out.sort_by(|a, b| {
        compare_fractional_indices(&a.order_key, &b.order_key).then_with(|| a.id.cmp(&b.id))
    });
    out
}

fn hash_pin_sections(sections: &[PinSection], loaded: bool) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let feed = |h: &mut u64, bytes: &[u8]| {
        for &b in bytes {
            *h ^= u64::from(b);
            *h = h.wrapping_mul(0x0100_0000_01b3);
        }
    };
    feed(&mut hash, &[u8::from(loaded)]);
    let mut ordered: Vec<&PinSection> = sections.iter().collect();
    ordered.sort_by(|a, b| {
        compare_fractional_indices(&a.order_key, &b.order_key).then_with(|| a.id.cmp(&b.id))
    });
    for sec in ordered {
        feed(&mut hash, sec.id.as_bytes());
        feed(&mut hash, &[0]);
        feed(&mut hash, sec.name.as_bytes());
        feed(&mut hash, &[0]);
        feed(&mut hash, sec.order_key.as_bytes());
        feed(&mut hash, &[0xff]);
    }
    hash
}

fn default_status_list() -> NavigationList {
    NavigationList::Active {
        scope: NavigationScope::Mine,
        owners: None,
        machines: None,
        projects: None,
        group_by: NavigationGroupBy::Status,
        zone: "UTC".to_owned(),
        search: None,
    }
}

struct CacheEntry {
    key: String,
    meta_rev: u64,
    time_bucket: u64,
    pin_sections_hash: u64,
    projection: Arc<NavigationProjection>,
}

/// One projected navigation row ready for host cursor wrapping.
#[derive(Clone, Debug)]
pub struct NavFrameRow {
    pub message: Message,
    pub before: Option<String>,
    pub after: Option<String>,
}

/// Projected navigation frame returned to the host adapter.
#[derive(Clone, Debug)]
pub struct NavFrame {
    pub revision: u64,
    pub rows: Vec<NavFrameRow>,
}

/// Bounded per-workspace navigation projection cache with monotonic layout
/// revision history across A -> B -> A structural transitions.
#[derive(Default)]
pub struct NavCache {
    entries: VecDeque<CacheEntry>,
    layout_history: VecDeque<(String, (u64, u64))>,
}

impl NavCache {
    /// Returns the most recently tracked Status `NavigationList`, or the default
    /// `Mine` + `Status` + `UTC` selector when none has been read yet.
    pub fn active_status_list(&self) -> NavigationList {
        for (key, _) in self.layout_history.iter().rev() {
            if let Ok(list) = serde_json::from_str::<NavigationList>(key)
                && matches!(
                    list,
                    NavigationList::Active {
                        group_by: NavigationGroupBy::Status,
                        ..
                    }
                )
            {
                return list;
            }
        }
        default_status_list()
    }

    /// Returns a cached projection for `(nav_list, meta_rev, now_ms / 1000)`,
    /// or invokes `load_sessions` to build and cache one.
    pub fn get_or_build<F>(
        &mut self,
        nav_list: &NavigationList,
        current_rev: u64,
        now_ms: u64,
        current_user_id: Option<&str>,
        machines: &BTreeMap<String, NavigationMachineInfo>,
        load_sessions: F,
    ) -> Result<Arc<NavigationProjection>, Error>
    where
        F: FnOnce() -> Result<(u64, Vec<NavSessionMeta>), Error>,
    {
        self.get_or_build_with_sections(
            nav_list,
            &[],
            false,
            current_rev,
            now_ms,
            current_user_id,
            machines,
            load_sessions,
        )
    }

    /// Returns a cached projection including workspace `pin_sections`, invalidating
    /// whenever either `meta_rev` or the ordered `pin_sections` snapshot changes.
    #[allow(clippy::too_many_arguments)]
    pub fn get_or_build_with_sections<F>(
        &mut self,
        nav_list: &NavigationList,
        pin_sections: &[PinSection],
        sections_loaded: bool,
        current_rev: u64,
        now_ms: u64,
        current_user_id: Option<&str>,
        machines: &BTreeMap<String, NavigationMachineInfo>,
        load_sessions: F,
    ) -> Result<Arc<NavigationProjection>, Error>
    where
        F: FnOnce() -> Result<(u64, Vec<NavSessionMeta>), Error>,
    {
        nav_list.validate()?;
        let key = serde_json::to_string(nav_list).map_err(|_| Error::InvalidRequest)?;
        let time_bucket = now_ms / 1_000;
        let pin_sections_hash = hash_pin_sections(pin_sections, sections_loaded);
        if let Some(pos) = self.entries.iter().position(|e| {
            e.key == key
                && e.meta_rev == current_rev
                && e.time_bucket == time_bucket
                && e.pin_sections_hash == pin_sections_hash
        }) && let Some(hit) = self.entries.remove(pos)
        {
            let proj = Arc::clone(&hit.projection);
            self.entries.push_back(hit);
            return Ok(proj);
        }
        let (meta_rev, sessions) = load_sessions()?;
        let input = NavigationProjectionInput {
            sessions: &sessions,
            pin_sections,
            sections_loaded,
            machines,
            current_user_id,
            can_manage_workspace: true,
            can_prefer: true,
            now_ms,
        };
        let prev = self
            .layout_history
            .iter()
            .find(|(k, _)| k == &key)
            .map(|(_, v)| *v)
            .unwrap_or((0, 0));
        let proj = Arc::new(
            NavigationProjection::build(&input, nav_list)?.with_previous_revision(Some(prev)),
        );
        if let Some(pos) = self.layout_history.iter().position(|(k, _)| k == &key) {
            self.layout_history.remove(pos);
        } else if self.layout_history.len() >= MAX_NAV_LAYOUT_HISTORY {
            self.layout_history.pop_front();
        }
        self.layout_history
            .push_back((key.clone(), (proj.layout_hash, proj.layout_revision())));
        if self.entries.len() >= MAX_NAV_CACHE_ENTRIES {
            self.entries.pop_front();
        }
        self.entries.push_back(CacheEntry {
            key,
            meta_rev,
            time_bucket,
            pin_sections_hash,
            projection: Arc::clone(&proj),
        });
        Ok(proj)
    }

    /// Projects one `NavigationPart` page from the cached or freshly built
    /// `NavigationProjection`.
    #[allow(clippy::too_many_arguments)]
    pub fn frame<F>(
        &mut self,
        nav_list: &NavigationList,
        part: &NavigationPart,
        seek: Option<(u64, String)>,
        at: &Position,
        limit: usize,
        current_rev: u64,
        now_ms: u64,
        current_user_id: Option<&str>,
        machines: &BTreeMap<String, NavigationMachineInfo>,
        load_sessions: F,
    ) -> Result<NavFrame, Error>
    where
        F: FnOnce() -> Result<(u64, Vec<NavSessionMeta>), Error>,
    {
        self.frame_with_sections(
            nav_list,
            &[],
            false,
            part,
            seek,
            at,
            limit,
            current_rev,
            now_ms,
            current_user_id,
            machines,
            load_sessions,
        )
    }

    /// Projects one `NavigationPart` page using workspace `pin_sections`.
    #[allow(clippy::too_many_arguments)]
    pub fn frame_with_sections<F>(
        &mut self,
        nav_list: &NavigationList,
        pin_sections: &[PinSection],
        sections_loaded: bool,
        part: &NavigationPart,
        seek: Option<(u64, String)>,
        at: &Position,
        limit: usize,
        current_rev: u64,
        now_ms: u64,
        current_user_id: Option<&str>,
        machines: &BTreeMap<String, NavigationMachineInfo>,
        load_sessions: F,
    ) -> Result<NavFrame, Error>
    where
        F: FnOnce() -> Result<(u64, Vec<NavSessionMeta>), Error>,
    {
        part.validate()?;
        let proj = self.get_or_build_with_sections(
            nav_list,
            pin_sections,
            sections_loaded,
            current_rev,
            now_ms,
            current_user_id,
            machines,
            load_sessions,
        )?;
        frame_from_projection(&proj, part, seek, at, limit)
    }
}

/// Frames one `NavigationPart` page from an already-built `NavigationProjection`.
pub fn frame_from_projection(
    proj: &NavigationProjection,
    part: &NavigationPart,
    seek: Option<(u64, String)>,
    at: &Position,
    limit: usize,
) -> Result<NavFrame, Error> {
    let rev = proj.layout_revision();
    let (before, after) = match seek {
        None => (None, None),
        Some((r, cursor)) if r == rev => match at {
            Position::Before(_) => (Some(cursor), None),
            Position::After(_) => (None, Some(cursor)),
            _ => return Err(Error::InvalidRequest),
        },
        Some(_) => return Err(Error::Stale),
    };
    let reverse = !matches!(at, Position::Head | Position::After(_));
    let is_tail = matches!(at, Position::Tail);
    let rows = match part {
        NavigationPart::Groups {} => {
            let page = fetch_page(
                is_tail,
                before.as_deref(),
                after.as_deref(),
                limit,
                |b, a, l| proj.page_groups(b, a, l),
            )?;
            to_rows(page, reverse, |g| {
                (g.key.clone(), RowDetail::NavGroup(Box::new(g)))
            })?
        }
        NavigationPart::Roots { group, layout } => {
            let page = fetch_page(
                is_tail,
                before.as_deref(),
                after.as_deref(),
                limit,
                |b, a, l| proj.page_roots(group, *layout, b, a, l),
            )?;
            to_rows(page, reverse, |s| {
                (s.id.clone(), RowDetail::NavSession(Box::new(s)))
            })?
        }
        NavigationPart::Children { parent, layout } => {
            let page = fetch_page(
                is_tail,
                before.as_deref(),
                after.as_deref(),
                limit,
                |b, a, l| proj.page_children(parent, *layout, b, a, l),
            )?;
            to_rows(page, reverse, |s| {
                (s.id.clone(), RowDetail::NavSession(Box::new(s)))
            })?
        }
        NavigationPart::Locate { session_id, layout } => match proj.locate(session_id, *layout)? {
            Some(loc) => {
                let id = loc.session_id.clone();
                let detail = RowDetail::NavLocate(Box::new(loc));
                vec![NavFrameRow {
                    message: Message {
                        id: TurnId(id),
                        version: row_version(&detail)?,
                        body: String::new(),
                        detail: Some(detail),
                    },
                    before: None,
                    after: None,
                }]
            }
            None => Vec::new(),
        },
    };
    Ok(NavFrame {
        revision: rev,
        rows,
    })
}

fn fetch_page<T: Clone>(
    is_tail: bool,
    before: Option<&str>,
    after: Option<&str>,
    limit: usize,
    fetch: impl Fn(Option<&str>, Option<&str>, usize) -> Result<NavPageResult<T>, Error>,
) -> Result<NavPageResult<T>, Error> {
    if !is_tail {
        return fetch(before, after, limit);
    }
    let cap = limit.clamp(1, usize::from(NAVIGATION_MAX_PAGE_LIMIT));
    let mut ring: VecDeque<NavCursorItem<T>> = VecDeque::with_capacity(cap);
    let mut cursor: Option<String> = None;
    let mut has_before = false;
    loop {
        let page = fetch(
            None,
            cursor.as_deref(),
            usize::from(NAVIGATION_MAX_PAGE_LIMIT),
        )?;
        let next = page.after;
        let more = page.has_after;
        for item in page.items {
            if ring.len() == cap {
                has_before = true;
                ring.pop_front();
            }
            ring.push_back(item);
        }
        if !more {
            return Ok(NavPageResult {
                layout_revision: page.layout_revision,
                before: has_before
                    .then(|| ring.front().map(|r| r.cursor.clone()))
                    .flatten(),
                after: None,
                items: ring.into_iter().collect(),
                has_before,
                has_after: false,
            });
        }
        cursor = Some(next.ok_or(Error::Stale)?);
    }
}

fn to_rows<T>(
    page: NavPageResult<T>,
    reverse: bool,
    mut map: impl FnMut(T) -> (String, RowDetail),
) -> Result<Vec<NavFrameRow>, Error> {
    let len = page.items.len();
    let mut rows = Vec::with_capacity(len);
    for (idx, entry) in page.items.into_iter().enumerate() {
        let (id, detail) = map(entry.item);
        let version = row_version(&detail)?;
        let before = (page.has_before || idx > 0).then(|| entry.cursor.clone());
        let after = (page.has_after || idx + 1 < len).then_some(entry.cursor);
        rows.push(NavFrameRow {
            message: Message {
                id: TurnId(id),
                version,
                body: String::new(),
                detail: Some(detail),
            },
            before,
            after,
        });
    }
    if reverse {
        rows.reverse();
    }
    Ok(rows)
}

fn row_version(detail: &RowDetail) -> Result<Revision, Error> {
    let bytes = serde_json::to_vec(detail).map_err(|_| Error::InvalidRequest)?;
    let mut hash: u32 = 0x811c_9dc5;
    for byte in bytes {
        hash ^= u32::from(byte);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    Ok(Revision(hash.max(1)))
}
