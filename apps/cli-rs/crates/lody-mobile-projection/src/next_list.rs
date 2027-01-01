//! Pure session list visibility, projection, filtering, and ordering for Lody Next T1.

use chrono::DateTime;
use lody_app_protocol::next::*;
use serde_json::{Map, Value};
use std::borrow::Cow;
use std::cmp::Ordering;
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::ops::Bound;
use std::sync::Arc;

const MAX_TITLE_BYTES: usize = 256;
const MAX_ID_BYTES: usize = 128;
const MAX_PROJECT_BYTES: usize = 256;
const MAX_STATUS_BYTES: usize = 64;

use crate::local_roost::{archived, status_str};
pub use crate::local_roost::{
    visible, visible_cloud_history, visible_cloud_roost, visible_history,
};

fn non_empty_str<'a>(obj: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    obj.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn truncate_utf8(raw: &str, max_bytes: usize) -> String {
    if raw.len() <= max_bytes {
        return raw.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    raw.get(..end).unwrap_or_default().to_string()
}

fn parse_timestamp_ms(val: Option<&Value>) -> Option<u64> {
    match val? {
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                return Some(u64::try_from(i).unwrap_or(0));
            }
            let f = n.as_f64()?;
            if !f.is_finite() {
                return None;
            }
            Some(if f <= 0.0 { 0 } else { f as u64 })
        }
        Value::String(s) => DateTime::parse_from_rfc3339(s.trim())
            .ok()
            .map(|dt| u64::try_from(dt.timestamp_millis()).unwrap_or(0)),
        _ => None,
    }
}

fn basename(path: &str) -> Option<&str> {
    path.trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
}

fn extract_project(meta: &Map<String, Value>) -> (Option<&str>, Option<&str>) {
    let Some(obj) = meta.get("project").and_then(Value::as_object) else {
        return (None, None);
    };
    let kind = non_empty_str(obj, "kind").or_else(|| non_empty_str(obj, "type"));
    match kind {
        Some("local") => {
            let pid = non_empty_str(obj, "localProjectId")
                .or_else(|| non_empty_str(obj, "id"))
                .or_else(|| non_empty_str(obj, "projectId"));
            let pname = non_empty_str(obj, "name")
                .or_else(|| non_empty_str(obj, "projectName"))
                .or_else(|| non_empty_str(obj, "label"))
                .or_else(|| non_empty_str(obj, "rootPath").and_then(basename))
                .or(pid);
            (pid, pname)
        }
        Some("github") => {
            let repo = non_empty_str(obj, "repoFullName").or_else(|| non_empty_str(obj, "repo"));
            let pid = repo
                .or_else(|| non_empty_str(obj, "id"))
                .or_else(|| non_empty_str(obj, "projectId"));
            let pname = non_empty_str(obj, "name").or(repo).or(pid);
            (pid, pname)
        }
        _ => {
            let pid = non_empty_str(obj, "localProjectId")
                .or_else(|| non_empty_str(obj, "projectId"))
                .or_else(|| non_empty_str(obj, "repoFullName"))
                .or_else(|| non_empty_str(obj, "repo"));
            let pname = non_empty_str(obj, "name")
                .or_else(|| non_empty_str(obj, "projectName"))
                .or_else(|| non_empty_str(obj, "repoFullName"))
                .or_else(|| non_empty_str(obj, "repo"))
                .or(pid);
            (pid, pname)
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChildKind {
    Physical,
    Logical,
}

impl ChildKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Physical => "physical",
            Self::Logical => "logical",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChildEntry {
    pub id: String,
    pub parent_id: String,
    pub kind: ChildKind,
    pub title: String,
    pub status: String,
    pub archived: bool,
    pub is_tab_closed: bool,
    pub collaboration_stopped: bool,
}

pub enum ProjectedRow {
    TopLevel(Candidate),
    Child { entry: ChildEntry, unread: bool },
}

fn child_parent_edge(id: &str, obj: &Map<String, Value>) -> Option<(ChildKind, String)> {
    let check = |key: &str| {
        non_empty_str(obj, key)
            .filter(|pid| {
                *pid != id && pid.len() <= MAX_ID_BYTES && !pid.chars().any(char::is_control)
            })
            .map(str::to_owned)
    };
    if let Some(pid) = check("parentSessionId") {
        return Some((ChildKind::Physical, pid));
    }
    if let Some(pid) = check("parentConversationId") {
        return Some((ChildKind::Logical, pid));
    }
    None
}

impl ProjectedRow {
    /// Call only after owner/authority checks. Routes contained and logically
    /// parented children into the reverse index and keeps them out of top-level.
    pub fn from_meta(id: &str, obj: &Map<String, Value>) -> Option<Self> {
        let has_parent = non_empty_str(obj, "parentSessionId").is_some()
            || non_empty_str(obj, "parentConversationId").is_some();
        if !has_parent {
            return Candidate::new(id, obj).map(Self::TopLevel);
        }
        let (kind, parent_id) = child_parent_edge(id, obj)?;
        let message = header(id, obj)?;
        let Some(RowDetail::Session {
            status,
            archived,
            unread,
            ..
        }) = message.detail
        else {
            return None;
        };
        Some(Self::Child {
            entry: ChildEntry {
                id: id.to_owned(),
                parent_id,
                kind,
                title: message.body,
                status,
                archived,
                is_tab_closed: obj.get("isTabClosed").and_then(Value::as_bool) == Some(true),
                collaboration_stopped: obj.get("collaborationStopped").and_then(Value::as_bool)
                    == Some(true),
            },
            unread,
        })
    }
}

/// Keep a single bounded display row for all sorts and filters. Only rows
/// whose labels were clipped need extra strings to preserve exact matching.
#[derive(PartialEq, Eq)]
pub struct Candidate {
    message: Arc<Message>,
    tab_closed: bool,
    full: Option<Box<Labels>>,
}

#[derive(PartialEq, Eq)]
struct Labels {
    title: String,
    project_id: Option<String>,
    project_name: Option<String>,
    machine: String,
}

fn is_lowercased(s: &str) -> bool {
    if s.is_ascii() {
        return !s.bytes().any(|b| b.is_ascii_uppercase());
    }
    !s.chars().any(|ch| {
        let mut lower = ch.to_lowercase();
        lower.next() != Some(ch) || lower.next().is_some()
    })
}

/// Fast path for lowercase ASCII and CJK/lowercase Unicode without allocating.
fn contains_lowercased(label: &str, needle_lower: &str) -> bool {
    if is_lowercased(label) {
        label.contains(needle_lower)
    } else {
        label.to_lowercase().contains(needle_lower)
    }
}

fn normalize(filter: &mut SessionFilter) {
    let trimmed = |s: &Option<String>| {
        s.as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };
    filter.machine_id = trimmed(&filter.machine_id);
    filter.project_id = trimmed(&filter.project_id);
    filter.status = trimmed(&filter.status).map(|s| s.to_ascii_lowercase());
    filter.search = filter.search.trim().to_lowercase();
}

impl Candidate {
    /// Call only after owner/authority checks. Child sessions have their own
    /// header, but do not appear in the top-level conversation list.
    pub fn new(id: &str, obj: &Map<String, Value>) -> Option<Self> {
        if non_empty_str(obj, "parentSessionId").is_some()
            || non_empty_str(obj, "parentConversationId").is_some()
        {
            return None;
        }
        let message = Arc::new(header(id, obj)?);
        let machine = non_empty_str(obj, "machineId")?;
        let title = non_empty_str(obj, "title").unwrap_or(id);
        let (project_id, project_name) = extract_project(obj);
        let clipped = title.len() > MAX_TITLE_BYTES
            || machine.len() > MAX_ID_BYTES
            || project_id.is_some_and(|id| id.len() > MAX_PROJECT_BYTES)
            || project_name.is_some_and(|n| n.len() > MAX_PROJECT_BYTES);
        let full = clipped.then(|| {
            Box::new(Labels {
                title: title.to_owned(),
                project_id: project_id.map(str::to_owned),
                project_name: project_name.map(str::to_owned),
                machine: machine.to_owned(),
            })
        });
        Some(Self {
            message,
            tab_closed: obj.get("isTabClosed").and_then(Value::as_bool) == Some(true),
            full,
        })
    }

    pub fn select(&self, filter: &SessionFilter) -> Option<Arc<Message>> {
        let Some(RowDetail::Session {
            machine_id,
            project_id,
            project_name,
            status,
            archived,
            unread,
            ..
        }) = &self.message.detail
        else {
            return None;
        };
        let (title, machine, pid, name) = match &self.full {
            Some(labels) => (
                labels.title.as_str(),
                labels.machine.as_str(),
                labels.project_id.as_deref(),
                labels.project_name.as_deref(),
            ),
            None => (
                self.message.body.as_str(),
                machine_id.as_str(),
                project_id.as_deref(),
                project_name.as_deref(),
            ),
        };
        if *archived != filter.archived
            || (filter.unread_only && !*unread)
            || filter.machine_id.as_deref().is_some_and(|v| v != machine)
            || filter.project_id.as_deref().is_some_and(|v| Some(v) != pid)
            || filter
                .status
                .as_deref()
                .is_some_and(|v| !v.eq_ignore_ascii_case(status))
            || (!filter.search.is_empty()
                && ![Some(title), pid, name]
                    .into_iter()
                    .flatten()
                    .any(|label| contains_lowercased(label, &filter.search)))
        {
            return None;
        }
        Some(self.message.clone())
    }

    fn facet_refs(&self) -> Option<FacetRefs<'_>> {
        let Some(RowDetail::Session {
            project_id,
            status,
            archived,
            unread,
            ..
        }) = &self.message.detail
        else {
            return None;
        };
        let pid = match &self.full {
            Some(labels) => labels.project_id.as_deref(),
            None => project_id.as_deref(),
        };
        Some(FacetRefs {
            archived: *archived,
            unread: *unread,
            project_id: pid,
            status: status.as_str(),
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FacetRefs<'a> {
    archived: bool,
    unread: bool,
    project_id: Option<&'a str>,
    status: &'a str,
}

fn status_key(status: &str) -> Cow<'_, str> {
    if status.bytes().any(|b| b.is_ascii_uppercase()) {
        Cow::Owned(status.to_ascii_lowercase())
    } else {
        Cow::Borrowed(status)
    }
}

#[derive(Default)]
struct BucketMap {
    active: HashMap<String, HashSet<Arc<str>>>,
    archived: HashMap<String, HashSet<Arc<str>>>,
}

impl BucketMap {
    fn map(&self, archived: bool) -> &HashMap<String, HashSet<Arc<str>>> {
        if archived {
            &self.archived
        } else {
            &self.active
        }
    }

    fn map_mut(&mut self, archived: bool) -> &mut HashMap<String, HashSet<Arc<str>>> {
        if archived {
            &mut self.archived
        } else {
            &mut self.active
        }
    }

    fn insert(&mut self, archived: bool, value: &str, id: &Arc<str>) {
        let map = self.map_mut(archived);
        if let Some(set) = map.get_mut(value) {
            set.insert(Arc::clone(id));
            return;
        }
        map.insert(value.to_owned(), HashSet::from([Arc::clone(id)]));
    }

    fn remove(&mut self, archived: bool, value: &str, id: &str) {
        let map = self.map_mut(archived);
        if let Some(set) = map.get_mut(value) {
            set.remove(id);
            if set.is_empty() {
                map.remove(value);
            }
        }
    }

    fn get(&self, archived: bool, value: &str) -> Option<&HashSet<Arc<str>>> {
        self.map(archived).get(value)
    }
}

/// Secondary ID buckets keyed by exact normalized facets so narrow catalog
/// switches avoid full-library scans without duplicating message bodies.
/// Single-machine filtering stays in `Candidate::select` to avoid a near-N bucket.
#[derive(Default)]
struct FacetIndex {
    archived: HashSet<Arc<str>>,
    unread_active: HashSet<Arc<str>>,
    unread_archived: HashSet<Arc<str>>,
    by_project: BucketMap,
    by_status: BucketMap,
}

impl FacetIndex {
    fn unread_bucket(&self, archived: bool) -> &HashSet<Arc<str>> {
        if archived {
            &self.unread_archived
        } else {
            &self.unread_active
        }
    }

    fn unread_bucket_mut(&mut self, archived: bool) -> &mut HashSet<Arc<str>> {
        if archived {
            &mut self.unread_archived
        } else {
            &mut self.unread_active
        }
    }

    fn insert(&mut self, id: &str, facets: FacetRefs<'_>) {
        let key: Arc<str> = Arc::from(id);
        if facets.archived {
            self.archived.insert(Arc::clone(&key));
        }
        if facets.unread {
            self.unread_bucket_mut(facets.archived)
                .insert(Arc::clone(&key));
        }
        if let Some(pid) = facets.project_id {
            self.by_project.insert(facets.archived, pid, &key);
        }
        let status = status_key(facets.status);
        self.by_status.insert(facets.archived, &status, &key);
    }

    fn remove(&mut self, id: &str, facets: FacetRefs<'_>) {
        if facets.archived {
            self.archived.remove(id);
        }
        if facets.unread {
            self.unread_bucket_mut(facets.archived).remove(id);
        }
        if let Some(pid) = facets.project_id {
            self.by_project.remove(facets.archived, pid, id);
        }
        let status = status_key(facets.status);
        self.by_status.remove(facets.archived, &status, id);
    }

    /// Picks the smallest indexed superset for the normalized filter's exact
    /// facets. `Some(None)` indicates a facet value with zero matching rows.
    fn narrowest(&self, filter: &SessionFilter) -> Option<Option<&HashSet<Arc<str>>>> {
        [
            filter
                .project_id
                .as_deref()
                .map(|id| self.by_project.get(filter.archived, id)),
            filter
                .status
                .as_deref()
                .map(|value| self.by_status.get(filter.archived, value)),
            filter
                .unread_only
                .then_some(Some(self.unread_bucket(filter.archived))),
            filter.archived.then_some(Some(&self.archived)),
        ]
        .into_iter()
        .flatten()
        .min_by_key(|bucket| bucket.map_or(0, HashSet::len))
    }
}

pub fn header(id: &str, obj: &Map<String, Value>) -> Option<Message> {
    let machine_id = non_empty_str(obj, "machineId")?;
    let raw_status = status_str(obj.get("status"));
    let archived = archived(obj);
    let (raw_project_id, raw_project_name) = extract_project(obj);
    let raw_title = non_empty_str(obj, "title").unwrap_or(id);
    let active_turn_raw = non_empty_str(obj, "processingUserMsgId")
        .or_else(|| non_empty_str(obj, "processingOwnedInputId"));
    let status = if archived {
        "archived".to_string()
    } else {
        match raw_status.map(str::to_ascii_lowercase).as_deref() {
            Some("running" | "busy" | "processing") => "running".to_string(),
            Some("waiting_permission" | "waiting" | "requestpermission") => {
                "waiting_permission".to_string()
            }
            Some("error" | "failed") => "error".to_string(),
            None | Some("idle") if active_turn_raw.is_some() => "running".to_string(),
            None | Some("idle") => "idle".to_string(),
            Some(other) => truncate_utf8(other, MAX_STATUS_BYTES),
        }
    };
    // An explicit null opts out of unread badges for quiet agent turns.
    // Attached logical children report through their parent; physical Tabs keep their own receipts.
    let is_attached_logical = crate::status_rules::is_attached_conversation(
        non_empty_str(obj, "parentSessionId").is_some(),
        match obj.get("parentConversationId") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(Value::String(s)) => Some(Some(s.as_str())),
            Some(_) => None,
        },
        non_empty_str(obj, "openedBySessionId"),
    );
    let effective_unread_at = match obj.get("unreadMessageAt") {
        Some(Value::Null) => None,
        Some(v) => parse_timestamp_ms(Some(v)),
        None => parse_timestamp_ms(obj.get("lastMessageAt")),
    };
    let unread = !is_attached_logical
        && effective_unread_at.is_some_and(|at| {
            parse_timestamp_ms(obj.get("lastReadAt")).is_none_or(|read| at > read)
        });
    let last_failed = obj
        .get("lastFailedUserMsgId")
        .and_then(Value::as_str)
        .filter(|s| {
            !s.is_empty()
                && s.trim() == *s
                && s.len() <= MAX_ID_BYTES
                && !s.chars().any(char::is_control)
        });
    let last_seen_failed = obj.get("lastSeenFailedUserMsgId").and_then(Value::as_str);
    let failed_user_msg_id = (!archived)
        .then_some(last_failed)
        .flatten()
        .filter(|id| last_seen_failed != Some(*id))
        .map(str::to_owned);
    let created_at = parse_timestamp_ms(obj.get("createdAt")).unwrap_or(0);
    let updated_at = parse_timestamp_ms(obj.get("lastMessageAt"))
        .or_else(|| parse_timestamp_ms(obj.get("updatedAt")))
        .or_else(|| parse_timestamp_ms(obj.get("lastRunningSeen")))
        .or_else(|| parse_timestamp_ms(obj.get("lastActivityAt")))
        .unwrap_or(created_at);
    let rev = obj
        .get("revision")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok())
        .unwrap_or(1);

    Some(Message {
        id: TurnId(id.to_string()),
        version: Revision(rev),
        body: truncate_utf8(raw_title, MAX_TITLE_BYTES),
        detail: Some(RowDetail::Session {
            machine_id: truncate_utf8(machine_id, MAX_ID_BYTES),
            project_id: raw_project_id.map(|p| truncate_utf8(p, MAX_PROJECT_BYTES)),
            project_name: raw_project_name.map(|p| truncate_utf8(p, MAX_PROJECT_BYTES)),
            updated_at,
            created_at,
            status,
            archived,
            is_pinned: obj
                .get("isPinned")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            unread,
            failed_user_msg_id,
            active_turn_id: active_turn_raw.map(|t| truncate_utf8(t, MAX_ID_BYTES)),
            read_only: obj.get("historyBackend").and_then(Value::as_str) == Some("loro"),
        }),
    })
}

fn status_rank(status: &str) -> u8 {
    match status {
        "waiting_permission" => 0,
        "running" => 1,
        "error" => 2,
        "idle" => 3,
        "archived" => 4,
        _ => 5,
    }
}

fn folded(a: &str, b: &str) -> Ordering {
    a.chars()
        .flat_map(char::to_lowercase)
        .cmp(b.chars().flat_map(char::to_lowercase))
}

/// Group first, then newest first or ascending title, with stable id ties.
pub fn order(a: &Message, b: &Message, sort: SessionSort, group: SessionGroup) -> Ordering {
    let by_id = || a.id.0.cmp(&b.id.0);
    let (
        Some(RowDetail::Session {
            status: sa,
            project_id: ia,
            project_name: pa,
            updated_at: ua,
            created_at: ca,
            is_pinned: pinned_a,
            ..
        }),
        Some(RowDetail::Session {
            status: sb,
            project_id: ib,
            project_name: pb,
            updated_at: ub,
            created_at: cb,
            is_pinned: pinned_b,
            ..
        }),
    ) = (&a.detail, &b.detail)
    else {
        return by_id();
    };
    let grouping = match group {
        SessionGroup::None => Ordering::Equal,
        SessionGroup::Project => match (pa.as_ref().or(ia.as_ref()), pb.as_ref().or(ib.as_ref())) {
            (Some(x), Some(y)) => folded(x, y).then_with(|| ia.cmp(ib)),
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            (None, None) => Ordering::Equal,
        },
        SessionGroup::Status => (status_rank(sa), sa).cmp(&(status_rank(sb), sb)),
    };
    grouping
        .then_with(|| pinned_b.cmp(pinned_a))
        .then_with(|| match sort {
            SessionSort::Updated => ub.cmp(ua),
            SessionSort::Created => cb.cmp(ca),
            SessionSort::Title => folded(&a.body, &b.body).then_with(|| a.body.cmp(&b.body)),
        })
        .then_with(by_id)
}

struct OrderedEntry {
    sort: SessionSort,
    group: SessionGroup,
    message: Arc<Message>,
}

impl PartialEq for OrderedEntry {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}

impl Eq for OrderedEntry {}

impl PartialOrd for OrderedEntry {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for OrderedEntry {
    fn cmp(&self, other: &Self) -> Ordering {
        // A tree always has one ordering. Keep Ord total even across trees.
        (self.sort as u8, self.group as u8)
            .cmp(&(other.sort as u8, other.group as u8))
            .then_with(|| order(&self.message, &other.message, self.sort, self.group))
    }
}

/// Incremental single-query ordered session set backed by `BTreeSet` + `HashMap`.
///
/// Updates run in O(log N) and share each [`Message`] via [`Arc`] between the set and index.
pub struct Ordered {
    sort: SessionSort,
    group: SessionGroup,
    entries: BTreeSet<Arc<OrderedEntry>>,
    by_id: HashMap<String, Arc<OrderedEntry>>,
}

impl Ordered {
    pub fn new(sort: SessionSort, group: SessionGroup) -> Self {
        Self {
            sort,
            group,
            entries: BTreeSet::new(),
            by_id: HashMap::new(),
        }
    }

    /// Inserts, replaces, or removes a row (`row.id.0` must equal `id`, as produced by [`Candidate`]).
    ///
    /// Returns `true` only when membership or the rendered [`Message`] changed.
    pub fn update(&mut self, id: &str, row: Option<Arc<Message>>) -> bool {
        if self.by_id.get(id).map(|entry| &entry.message) == row.as_ref() {
            return false;
        }
        // Even a payload-only change must replace the value at the old key.
        if let Some(old) = self.by_id.remove(id) {
            self.entries.remove(&old);
        }
        if let Some(message) = row {
            let entry = Arc::new(OrderedEntry {
                sort: self.sort,
                group: self.group,
                message,
            });
            self.entries.insert(entry.clone());
            self.by_id.insert(id.to_owned(), entry);
        }
        true
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// The anchor is exclusive. Seek by stable id, never by ordinal position.
    pub fn page(
        &self,
        anchor: Option<&str>,
        reverse: bool,
        limit: usize,
    ) -> Result<Vec<(Message, bool, bool)>, Error> {
        let edge = match anchor {
            Some(id) => Bound::Excluded(self.by_id.get(id).ok_or(Error::Stale)?),
            None => Bound::Unbounded,
        };
        let first = self.entries.first();
        let last = self.entries.last();
        let project = |entry: &Arc<OrderedEntry>| {
            let older = last.is_some_and(|e| !Arc::ptr_eq(e, entry));
            let newer = first.is_some_and(|e| !Arc::ptr_eq(e, entry));
            ((*entry.message).clone(), older, newer)
        };
        Ok(if reverse {
            self.entries
                .range::<Arc<OrderedEntry>, _>((edge, Bound::Unbounded))
                .take(limit)
                .map(project)
                .collect()
        } else {
            self.entries
                .range::<Arc<OrderedEntry>, _>((Bound::Unbounded, edge))
                .rev()
                .take(limit)
                .map(project)
                .collect()
        })
    }
}

#[derive(Default)]
struct ChildIndex {
    by_id: HashMap<String, ChildEntry>,
    by_parent: HashMap<String, BTreeSet<String>>,
    revs: HashMap<String, u64>,
}

impl ChildIndex {
    fn update(&mut self, cut: u64, id: &str, next: Option<ChildEntry>) -> bool {
        if self.by_id.get(id) == next.as_ref() {
            return false;
        }
        if let Some(old) = self.by_id.remove(id) {
            let mut empty = false;
            if let Some(set) = self.by_parent.get_mut(&old.parent_id) {
                set.remove(id);
                empty = set.is_empty();
            }
            if empty {
                self.by_parent.remove(&old.parent_id);
                self.revs.remove(&old.parent_id);
            } else {
                self.revs.insert(old.parent_id, cut);
            }
        }
        if let Some(entry) = next {
            self.by_parent
                .entry(entry.parent_id.clone())
                .or_default()
                .insert(id.to_owned());
            self.revs.insert(entry.parent_id.clone(), cut);
            self.by_id.insert(id.to_owned(), entry);
        }
        true
    }

    fn set_all_revs(&mut self, cut: u64) {
        for rev in self.revs.values_mut() {
            *rev = cut;
        }
    }

    fn page(
        &self,
        parent_id: &str,
        after: Option<(u64, &str)>,
        limit: usize,
    ) -> Result<(u64, Vec<ChildEntry>, bool), Error> {
        let Some(set) = self.by_parent.get(parent_id) else {
            if after.is_some() {
                return Err(Error::Stale);
            }
            return Ok((0, Vec::new(), false));
        };
        let rev = self.revs.get(parent_id).copied().unwrap_or(0);
        let edge = match after {
            Some((cursor_rev, after_id)) => {
                if cursor_rev != rev || !set.contains(after_id) {
                    return Err(Error::Stale);
                }
                Bound::Excluded(after_id)
            }
            None => Bound::Unbounded,
        };
        let mut items = Vec::with_capacity(limit);
        let mut has_more = false;
        for child_id in set.range::<str, _>((edge, Bound::Unbounded)) {
            if items.len() == limit {
                has_more = true;
                break;
            }
            if let Some(entry) = self.by_id.get(child_id) {
                items.push(entry.clone());
            }
        }
        Ok((rev, items, has_more))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BadgeState {
    None,
    Unread,
    Waiting,
}

impl BadgeState {
    const fn combine(unread: bool, waiting: bool) -> Self {
        if waiting {
            Self::Waiting
        } else if unread {
            Self::Unread
        } else {
            Self::None
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct ChildBadgeCounts {
    unread: u32,
    waiting: u32,
}

fn compute_badge_state(row: Option<&Candidate>, kids: ChildBadgeCounts) -> BadgeState {
    let Some(row) = row else {
        return BadgeState::None;
    };
    let (self_unread, self_waiting, archived) = match row.message.detail.as_ref() {
        Some(RowDetail::Session {
            archived,
            status,
            unread,
            ..
        }) => (
            *unread && !row.tab_closed,
            status == "waiting_permission",
            *archived,
        ),
        _ => (false, false, true),
    };
    if archived {
        return BadgeState::None;
    }
    BadgeState::combine(
        self_unread || kids.unread > 0,
        self_waiting || kids.waiting > 0,
    )
}

/// A single owner projection feeds a bounded working set of sorted views.
/// Full Meta is visited only for the first snapshot or a gap in the ID log.
#[derive(Default)]
pub struct Catalog {
    pub through: Option<u64>,
    sessions: HashMap<String, Candidate>,
    facets: FacetIndex,
    children: ChildIndex,
    child_badge_by_id: HashMap<String, (String, bool, bool)>,
    child_badges_by_parent: HashMap<String, ChildBadgeCounts>,
    unread_count: u32,
    waiting_count: u32,
    recent: VecDeque<View>,
}

pub struct View {
    filter: SessionFilter,
    pub rows: Ordered,
    // A new Meta cut can leave this query unchanged. Preserve its cursors.
    pub revision: u64,
}

impl Catalog {
    #[cfg(test)]
    fn advance(&mut self, cut: u64, changes: Vec<(String, Option<Candidate>)>) -> usize {
        self.advance_with_children(
            cut,
            changes
                .into_iter()
                .map(|(id, row)| (id, row.map(ProjectedRow::TopLevel)))
                .collect(),
        )
    }

    fn apply_badge_delta(&mut self, old: BadgeState, new: BadgeState) {
        if old == new {
            return;
        }
        match old {
            BadgeState::Unread => self.unread_count = self.unread_count.saturating_sub(1),
            BadgeState::Waiting => self.waiting_count = self.waiting_count.saturating_sub(1),
            BadgeState::None => {}
        }
        match new {
            BadgeState::Unread => self.unread_count = self.unread_count.saturating_add(1),
            BadgeState::Waiting => self.waiting_count = self.waiting_count.saturating_add(1),
            BadgeState::None => {}
        }
    }

    fn adjust_parent_child_badge(
        &mut self,
        parent_id: &str,
        unread: bool,
        waiting: bool,
        add: bool,
    ) {
        let old_counts = self
            .child_badges_by_parent
            .get(parent_id)
            .copied()
            .unwrap_or_default();
        let old_state = compute_badge_state(self.sessions.get(parent_id), old_counts);
        let mut next_counts = old_counts;
        if add {
            if unread {
                next_counts.unread = next_counts.unread.saturating_add(1);
            }
            if waiting {
                next_counts.waiting = next_counts.waiting.saturating_add(1);
            }
        } else {
            if unread {
                next_counts.unread = next_counts.unread.saturating_sub(1);
            }
            if waiting {
                next_counts.waiting = next_counts.waiting.saturating_sub(1);
            }
        }
        if next_counts.unread == 0 && next_counts.waiting == 0 {
            self.child_badges_by_parent.remove(parent_id);
        } else {
            self.child_badges_by_parent
                .insert(parent_id.to_owned(), next_counts);
        }
        let new_state = compute_badge_state(self.sessions.get(parent_id), next_counts);
        self.apply_badge_delta(old_state, new_state);
    }

    fn update_child_badge(&mut self, id: &str, next: Option<(&ChildEntry, bool)>) -> bool {
        let new_contrib = next.and_then(|(entry, raw_unread)| {
            if entry.kind != ChildKind::Physical || entry.archived || entry.is_tab_closed {
                return None;
            }
            let waiting = entry.status == "waiting_permission";
            (raw_unread || waiting).then(|| (entry.parent_id.clone(), raw_unread, waiting))
        });
        if self.child_badge_by_id.get(id) == new_contrib.as_ref() {
            return false;
        }
        if let Some((old_pid, old_unread, old_waiting)) = self.child_badge_by_id.remove(id) {
            self.adjust_parent_child_badge(&old_pid, old_unread, old_waiting, false);
        }
        if let Some((new_pid, new_unread, new_waiting)) = new_contrib {
            self.adjust_parent_child_badge(&new_pid, new_unread, new_waiting, true);
            self.child_badge_by_id
                .insert(id.to_owned(), (new_pid, new_unread, new_waiting));
        }
        true
    }

    pub fn len(&self) -> usize {
        self.sessions.len()
    }

    pub fn is_empty(&self) -> bool {
        self.sessions.is_empty()
    }

    /// Returns `(unread, waiting)` counts for visible top-level non-archived
    /// sessions (waiting takes precedence per row, matching `use-workspace-badge.ts`),
    /// rolling up active physical children in O(1) per update and ignoring filters.
    pub fn badge(&self) -> (u32, u32) {
        (self.unread_count, self.waiting_count)
    }

    pub fn seed_default_view(&mut self, cut: u64) {
        if self.through.is_none() && self.recent.is_empty() {
            // Seed the default active view during cold rebuild so a badge-first
            // sync populates it in the same single pass without re-scanning rows.
            self.recent.push_front(View {
                filter: SessionFilter::default(),
                rows: Ordered::new(SessionSort::Updated, SessionGroup::None),
                revision: cut,
            });
        }
    }

    pub fn finish_rebuild(&mut self, cut: u64) {
        self.through = Some(cut);
        for view in &mut self.recent {
            view.revision = cut;
        }
        self.children.set_all_revs(cut);
    }

    pub fn apply_row(&mut self, cut: u64, id: String, next: Option<ProjectedRow>) -> bool {
        let (next_top, next_child, next_child_unread) = match next {
            Some(ProjectedRow::TopLevel(c)) => (Some(c), None, false),
            Some(ProjectedRow::Child { entry, unread }) => (None, Some(entry), unread),
            None => (None, None, false),
        };
        let child_badge_changed =
            self.update_child_badge(&id, next_child.as_ref().map(|e| (e, next_child_unread)));
        let child_changed = self.children.update(cut, &id, next_child);
        let top_changed = self.sessions.get(&id) != next_top.as_ref();
        if top_changed {
            let old_facets = self.sessions.get(&id).and_then(Candidate::facet_refs);
            let new_facets = next_top.as_ref().and_then(Candidate::facet_refs);
            let facets_changed = match (old_facets, new_facets) {
                (None, None) => false,
                (Some(old), Some(new)) => {
                    old.archived != new.archived
                        || old.unread != new.unread
                        || old.project_id != new.project_id
                        || !old.status.eq_ignore_ascii_case(new.status)
                }
                _ => true,
            };
            if facets_changed {
                if let Some(old) = old_facets {
                    self.facets.remove(&id, old);
                }
                if let Some(new) = new_facets {
                    self.facets.insert(&id, new);
                }
            }
            let kids = self
                .child_badges_by_parent
                .get(&id)
                .copied()
                .unwrap_or_default();
            let old_state = compute_badge_state(self.sessions.get(&id), kids);
            let new_state = compute_badge_state(next_top.as_ref(), kids);
            self.apply_badge_delta(old_state, new_state);
            for view in &mut self.recent {
                let message = next_top
                    .as_ref()
                    .and_then(|session| session.select(&view.filter));
                if view.rows.update(&id, message) {
                    view.revision = cut;
                }
            }
            if let Some(row) = next_top {
                self.sessions.insert(id, row);
            } else {
                self.sessions.remove(&id);
            }
        }
        top_changed || child_changed || child_badge_changed
    }

    pub fn advance_with_children(
        &mut self,
        cut: u64,
        changes: Vec<(String, Option<ProjectedRow>)>,
    ) -> usize {
        self.seed_default_view(cut);
        let mut changed = 0;
        for (id, next) in changes {
            if self.apply_row(cut, id, next) {
                changed += 1;
            }
        }
        self.through = Some(cut);
        changed
    }

    pub fn children_page(
        &self,
        parent_id: &str,
        after: Option<(u64, &str)>,
        limit: usize,
    ) -> Result<(u64, Vec<ChildEntry>, bool), Error> {
        self.children.page(parent_id, after, limit)
    }

    /// Returns a retained physical or logical child session entry by id.
    /// Child sessions remain excluded from top-level `Query::Sessions` and `Query::Badge`.
    pub fn child(&self, id: &str) -> Option<&ChildEntry> {
        self.children.by_id.get(id)
    }

    /// Number of retained physical and logical child session entries.
    pub fn children_len(&self) -> usize {
        self.children.by_id.len()
    }

    /// Iterates retained physical and logical child session entries.
    pub fn iter_children(&self) -> impl Iterator<Item = &ChildEntry> {
        self.children.by_id.values()
    }

    /// A new filter reads projected labels only. While typing a more specific
    /// search, even this pass can start from the smallest covered result set.
    pub fn select(
        &mut self,
        mut filter: SessionFilter,
        sort: SessionSort,
        group: SessionGroup,
    ) -> Result<(&View, usize), Error> {
        const RECENT_QUERIES: usize = 8;
        normalize(&mut filter);
        let mut examined = 0usize;
        let view = if let Some(i) = self
            .recent
            .iter()
            .position(|v| v.filter == filter && v.rows.sort == sort && v.rows.group == group)
        {
            self.recent.remove(i).ok_or(Error::Busy)?
        } else {
            enum Pool<'a> {
                Empty,
                Recent(&'a HashMap<String, Arc<OrderedEntry>>),
                Facet(&'a HashSet<Arc<str>>),
                All,
            }
            let mut rows = Ordered::new(sort, group);
            let mut consider = |id: &str, candidate: &Candidate| {
                examined += 1;
                if let Some(message) = candidate.select(&filter) {
                    rows.update(id, Some(message));
                }
            };
            let mut pool = Pool::All;
            let mut best_len = self.sessions.len();
            if let Some(prior) = self
                .recent
                .iter()
                .filter(|v| {
                    let other = &v.filter;
                    other.archived == filter.archived
                        && (!other.unread_only || filter.unread_only)
                        && (other.machine_id.is_none() || other.machine_id == filter.machine_id)
                        && (other.project_id.is_none() || other.project_id == filter.project_id)
                        && (other.status.is_none() || other.status == filter.status)
                        && filter.search.contains(&other.search)
                })
                .min_by_key(|v| v.rows.len())
                .filter(|v| v.rows.len() < best_len)
            {
                best_len = prior.rows.len();
                pool = Pool::Recent(&prior.rows.by_id);
            }
            if let Some(facet) = self
                .facets
                .narrowest(&filter)
                .filter(|bucket| bucket.map_or(0, HashSet::len) < best_len)
            {
                pool = match facet {
                    Some(set) => Pool::Facet(set),
                    None => Pool::Empty,
                };
            }
            match pool {
                Pool::Empty => {}
                Pool::Recent(by_id) => {
                    for id in by_id.keys() {
                        if let Some(candidate) = self.sessions.get(id) {
                            consider(id, candidate);
                        }
                    }
                }
                Pool::Facet(ids) => {
                    for id in ids {
                        if let Some(candidate) = self.sessions.get(id.as_ref()) {
                            consider(id.as_ref(), candidate);
                        }
                    }
                }
                Pool::All => {
                    for (id, candidate) in &self.sessions {
                        consider(id, candidate);
                    }
                }
            }
            View {
                filter,
                rows,
                revision: self.through.ok_or(Error::Busy)?,
            }
        };
        self.recent.push_front(view);
        self.recent.truncate(RECENT_QUERIES);
        Ok((self.recent.front().ok_or(Error::Busy)?, examined))
    }
}

#[cfg(test)]
#[path = "next_list_tests.rs"]
mod tests;
