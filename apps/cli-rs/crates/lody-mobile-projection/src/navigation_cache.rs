//! Bounded cache, paging, and `RowDetail` framing for `Query::Navigation`.
//!
//! Shared pure L1 layer between Desktop `lody-app-server` and mobile hosts:
//! owns the LRU projection cache, monotonic `layout_revision` history,
//! `Position::Tail` ring-buffer paging, per-row `before`/`after` edge cursors,
//! and deterministic FNV-1a row versions.

use crate::navigation::{
    NavCursorItem, NavPageResult, NavSessionMeta, NavigationMachineInfo, NavigationProjection,
    NavigationProjectionInput,
};
use lody_app_protocol::navigation::{NAVIGATION_MAX_PAGE_LIMIT, NavigationList, NavigationPart};
use lody_app_protocol::next::{Error, Message, Position, Revision, RowDetail, TurnId};
use std::collections::{BTreeMap, VecDeque};
use std::sync::Arc;

const MAX_NAV_CACHE_ENTRIES: usize = 8;
const MAX_NAV_LAYOUT_HISTORY: usize = 64;

struct CacheEntry {
    key: String,
    meta_rev: u64,
    time_bucket: u64,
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
        nav_list.validate()?;
        let key = serde_json::to_string(nav_list).map_err(|_| Error::InvalidRequest)?;
        let time_bucket = now_ms / 1_000;
        if let Some(pos) = self.entries.iter().position(|e| {
            e.key == key && e.meta_rev == current_rev && e.time_bucket == time_bucket
        }) && let Some(hit) = self.entries.remove(pos)
        {
            let proj = Arc::clone(&hit.projection);
            self.entries.push_back(hit);
            return Ok(proj);
        }
        let (meta_rev, sessions) = load_sessions()?;
        let input = NavigationProjectionInput {
            sessions: &sessions,
            pin_sections: &[],
            sections_loaded: false,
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
        let proj =
            Arc::new(NavigationProjection::build(&input, nav_list)?.with_previous_revision(Some(prev)));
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
        part.validate()?;
        let proj = self.get_or_build(
            nav_list,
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
            let page = fetch_page(is_tail, before.as_deref(), after.as_deref(), limit, |b, a, l| {
                proj.page_groups(b, a, l)
            })?;
            to_rows(page, reverse, |g| (g.key.clone(), RowDetail::NavGroup(Box::new(g))))?
        }
        NavigationPart::Roots { group, layout } => {
            let page = fetch_page(is_tail, before.as_deref(), after.as_deref(), limit, |b, a, l| {
                proj.page_roots(group, *layout, b, a, l)
            })?;
            to_rows(page, reverse, |s| (s.id.clone(), RowDetail::NavSession(Box::new(s))))?
        }
        NavigationPart::Children { parent, layout } => {
            let page = fetch_page(is_tail, before.as_deref(), after.as_deref(), limit, |b, a, l| {
                proj.page_children(parent, *layout, b, a, l)
            })?;
            to_rows(page, reverse, |s| (s.id.clone(), RowDetail::NavSession(Box::new(s))))?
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
    Ok(NavFrame { revision: rev, rows })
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
        let page = fetch(None, cursor.as_deref(), usize::from(NAVIGATION_MAX_PAGE_LIMIT))?;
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
