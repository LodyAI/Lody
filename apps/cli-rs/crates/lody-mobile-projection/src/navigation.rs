//! Pure L1 demand-driven navigation projection for `Query::Navigation`
//! (`specs/rust-app-server-views.md` §6.3).
//!
//! Shares all Status-view tier/woken/idle/unread/placement/placeholder/tree
//! rules with `catalog` via `crate::status_rules` (single source of truth).
//! Strictly zero I/O, zero async runtimes, and deterministic given `now_ms`.

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet};

use chrono::{DateTime, Datelike, FixedOffset, NaiveDate, TimeZone, Utc};
use chrono_tz::Tz;
use lody_app_protocol::navigation::{
    ArchiveSort, NAVIGATION_MAX_PAGE_LIMIT, NavCountKind, NavDiffStats, NavExternalHistoryProvider,
    NavFoldedActivity, NavGitHostKind, NavGroupDetail, NavGroupKind, NavHistoryBackend,
    NavLocateDetail, NavOwner, NavPrCiState, NavPrReadiness, NavPrStatus, NavPrSummary,
    NavSessionDetail, NavSidebarItemKind, NavTabSummary, NavigationGroupBy, NavigationList,
    NavigationScope,
};
use lody_app_protocol::next::Error;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::catalog::PinSection;
use crate::local_roost::{archived, status_str};
use crate::status_rules::{
    RawTier, StatusViewSessionInput, compare_fractional_indices, compare_manual_order,
    group_ids_by_placeholder, is_attached_conversation, is_pin_order_key,
    is_status_tier_collapsed_by_default, placed_input, resolve_depth1_tree_parents,
    resolve_placements, sort_pinned_entries, sv_idle, sv_row_activity, sv_unread, sv_woken,
    with_followers,
};

pub const DATE_BUCKET_TODAY: &str = "date:today";
pub const DATE_BUCKET_YESTERDAY: &str = "date:yesterday";
pub const DATE_BUCKET_THIS_WEEK: &str = "date:this-week";
pub const DATE_BUCKET_THIS_MONTH: &str = "date:this-month";
pub const DATE_BUCKET_MONTH_PREFIX: &str = "date:month:";
pub const DATE_BUCKET_UNKNOWN: &str = "date:unknown";
pub const PLACEHOLDER_ID_PREFIX: &str = "placeholder:";

const MAX_TITLE_BYTES: usize = 256;

/// Machine metadata supplied by the caller for grouping priority and display.
#[derive(Debug, Clone, Default)]
pub struct NavigationMachineInfo {
    pub name: Option<String>,
    pub is_local: bool,
    pub is_owned_by_current_user: bool,
    pub is_offline: bool,
}

/// Pure normalized input describing one visible session row for navigation projection.
#[derive(Debug, Clone, Default)]
pub struct NavSessionMeta {
    pub id: String,
    pub title: String,
    pub machine_id: String,
    pub user_id: Option<String>,
    pub owner_name: Option<String>,
    pub owner_image: Option<String>,
    pub history_backend: Option<NavHistoryBackend>,
    pub status: String,
    pub is_bot_session: bool,
    pub archived: bool,
    pub is_tab_closed: bool,
    pub child_session_placement: Option<String>,
    pub parent_session_id: Option<String>,
    /// Tri-state: `None` absent, `Some(None)` explicitly detached (`null`), `Some(Some(id))` override.
    pub parent_conversation_id: Option<Option<String>>,
    pub opened_by_session_id: Option<String>,
    pub opened_by_root_session_id: Option<String>,
    pub repo_full_name: Option<String>,
    pub repo_provider: Option<NavGitHostKind>,
    pub local_project_id: Option<String>,
    pub project_name: Option<String>,
    pub project_path: Option<String>,
    pub project_group: bool,
    pub branch_name: Option<String>,
    pub is_worktree: bool,
    pub is_pinned: bool,
    pub pin_section_id: Option<String>,
    pub order_key: Option<String>,
    pub snoozed_until: Option<u64>,
    pub settled_at: Option<u64>,
    pub focus_restored_at: Option<u64>,
    pub created_at: u64,
    pub last_message_at: Option<u64>,
    /// Tri-state: `None` absent (fallback to `last_message_at`), `Some(None)` explicitly quiet, `Some(Some(ts))`.
    pub unread_message_at: Option<Option<u64>>,
    pub last_read_at: Option<u64>,
    pub awaiting_user_since: Option<u64>,
    pub has_active_turn: bool,
    pub has_failed_turn: bool,
    pub delivery_stalled: bool,
    pub pr: Option<NavPrSummary>,
    pub diff_stats: Option<NavDiffStats>,
    pub external_history_provider: Option<NavExternalHistoryProvider>,
    pub read_only: bool,
    pub subtitle: Option<String>,
}

fn non_empty_str<'a>(obj: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    obj.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn parse_ts_ms(val: Option<&Value>) -> Option<u64> {
    match val? {
        Value::Number(n) => {
            if let Some(u) = n.as_u64() {
                return Some(u);
            }
            if let Some(i) = n.as_i64() {
                return Some(u64::try_from(i).unwrap_or(0));
            }
            let f = n.as_f64()?;
            if !f.is_finite() || f < 0.0 {
                return None;
            }
            Some(f as u64)
        }
        Value::String(s) => DateTime::parse_from_rfc3339(s.trim())
            .ok()
            .map(|dt| u64::try_from(dt.timestamp_millis()).unwrap_or(0)),
        _ => None,
    }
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

fn basename(path: &str) -> Option<&str> {
    path.trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
}

fn is_working_status(status: &str, has_active_turn: bool) -> bool {
    matches!(
        status.to_ascii_lowercase().as_str(),
        "running" | "busy" | "processing" | "initializing" | "in_progress" | "queued"
    ) || has_active_turn
}

fn is_waiting_status(status: &str, awaiting_user_since: Option<u64>) -> bool {
    matches!(
        status.to_ascii_lowercase().as_str(),
        "waiting_permission" | "waiting" | "requestpermission"
    ) || awaiting_user_since.is_some()
}

fn is_failed_status(status: &str) -> bool {
    matches!(status.to_ascii_lowercase().as_str(), "error" | "failed")
}

impl NavSessionMeta {
    /// Parses a raw flat session Meta row into a [`NavSessionMeta`].
    /// Call only after ownership / visibility checks.
    pub fn from_meta_map(id: &str, obj: &Map<String, Value>) -> Option<Self> {
        let machine_id = non_empty_str(obj, "machineId")?.to_string();
        let title = non_empty_str(obj, "title").unwrap_or(id).to_string();
        let status = status_str(obj.get("status")).unwrap_or("idle").to_string();
        let is_archived = archived(obj);
        let parent_conversation_id = match obj.get("parentConversationId") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(Value::String(s)) => {
                let t = s.trim();
                Some(if t.is_empty() {
                    None
                } else {
                    Some(t.to_string())
                })
            }
            Some(_) => None,
        };
        let unread_message_at = match obj.get("unreadMessageAt") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(v) => parse_ts_ms(Some(v)).map(Some),
        };

        let mut repo_full_name = None;
        let mut repo_provider = None;
        let mut local_project_id = None;
        let mut project_name = None;
        let mut project_path = None;
        let mut project_group = false;

        if let Some(proj) = obj.get("project").and_then(Value::as_object) {
            let kind = non_empty_str(proj, "kind").or_else(|| non_empty_str(proj, "type"));
            project_group = proj.get("projectGroup").and_then(Value::as_bool) == Some(true)
                || kind == Some("projectGroup");
            project_path = non_empty_str(proj, "rootPath")
                .or_else(|| non_empty_str(proj, "path"))
                .map(str::to_owned);
            match kind {
                Some("github") => {
                    repo_provider = Some(NavGitHostKind::Github);
                    repo_full_name = non_empty_str(proj, "repoFullName")
                        .or_else(|| non_empty_str(proj, "repo"))
                        .map(str::to_owned);
                    project_name = non_empty_str(proj, "name")
                        .map(str::to_owned)
                        .or_else(|| repo_full_name.clone());
                }
                Some("gitlab") => {
                    repo_provider = Some(NavGitHostKind::Gitlab);
                    repo_full_name = non_empty_str(proj, "repoFullName")
                        .or_else(|| non_empty_str(proj, "repo"))
                        .map(str::to_owned);
                    project_name = non_empty_str(proj, "name")
                        .map(str::to_owned)
                        .or_else(|| repo_full_name.clone());
                }
                Some("local") => {
                    local_project_id = non_empty_str(proj, "localProjectId")
                        .or_else(|| non_empty_str(proj, "id"))
                        .or_else(|| non_empty_str(proj, "projectId"))
                        .map(str::to_owned);
                    project_name = non_empty_str(proj, "name")
                        .or_else(|| non_empty_str(proj, "projectName"))
                        .or_else(|| non_empty_str(proj, "label"))
                        .or_else(|| project_path.as_deref().and_then(basename))
                        .map(str::to_owned)
                        .or_else(|| local_project_id.clone());
                }
                _ => {
                    repo_full_name = non_empty_str(proj, "repoFullName")
                        .or_else(|| non_empty_str(proj, "repo"))
                        .map(str::to_owned);
                    if repo_full_name.is_some() {
                        repo_provider = match non_empty_str(proj, "provider") {
                            Some("gitlab") => Some(NavGitHostKind::Gitlab),
                            _ => Some(NavGitHostKind::Github),
                        };
                    }
                    local_project_id = non_empty_str(proj, "localProjectId")
                        .or_else(|| non_empty_str(proj, "projectId"))
                        .map(str::to_owned);
                    project_name = non_empty_str(proj, "name")
                        .or_else(|| non_empty_str(proj, "projectName"))
                        .map(str::to_owned)
                        .or_else(|| repo_full_name.clone())
                        .or_else(|| local_project_id.clone());
                }
            }
        }

        let last_failed = non_empty_str(obj, "lastFailedUserMsgId");
        let last_seen_failed = non_empty_str(obj, "lastSeenFailedUserMsgId");
        let has_failed_turn =
            !is_archived && last_failed.is_some() && last_failed != last_seen_failed;

        let delivery_stalled = obj
            .get("autoDelivery")
            .and_then(Value::as_object)
            .and_then(|ad| ad.get("state"))
            .and_then(Value::as_str)
            == Some("stalled");

        let history_backend = match non_empty_str(obj, "historyBackend") {
            Some("loro") => Some(NavHistoryBackend::Loro),
            Some("roost") => Some(NavHistoryBackend::Roost),
            _ => None,
        };
        let read_only = history_backend == Some(NavHistoryBackend::Loro);

        let pr_refs = crate::catalog::pull_request_references(
            obj.get("pullRequests"),
            obj.get("pullRequestState"),
            obj,
        );
        let pr = if let Some(active_pr) = pr_refs.into_iter().next() {
            let status = if active_pr.merge.as_deref() == Some("q") && active_pr.status == "open" {
                Some(NavPrStatus::Queued)
            } else {
                match active_pr.status.as_str() {
                    "open" => Some(NavPrStatus::Open),
                    "closed" => Some(NavPrStatus::Closed),
                    "merged" => Some(NavPrStatus::Merged),
                    "draft" => Some(NavPrStatus::Draft),
                    _ => None,
                }
            };
            let ci_state = match active_pr.ci.as_deref() {
                Some("s") => Some(NavPrCiState::Success),
                Some("f") => Some(NavPrCiState::Failure),
                Some("p") => Some(NavPrCiState::Pending),
                Some("e") => Some(NavPrCiState::Error),
                Some("x") => Some(NavPrCiState::Expected),
                _ => None,
            };
            let readiness = match active_pr.merge.as_deref() {
                Some("y" | "c" | "q") => Some(NavPrReadiness::Ready),
                Some("n" | "b" | "d" | "h" | "u") => Some(NavPrReadiness::NotReady),
                _ => None,
            };
            Some(NavPrSummary {
                status,
                ci_state,
                readiness,
                number: Some(active_pr.number),
                url: Some(active_pr.url),
            })
        } else {
            let states_map = obj.get("pullRequestState").and_then(Value::as_object);
            obj.get("pullRequests")
                .and_then(Value::as_array)
                .and_then(|arr| {
                    arr.iter().find_map(|entry| {
                        let p = entry.as_object()?;
                        let url = non_empty_str(p, "url");
                        if let Some(u) = url {
                            let unlink_key = format!("prLink:{}", u.to_ascii_lowercase());
                            if obj
                                .get(&unlink_key)
                                .and_then(Value::as_object)
                                .and_then(|rec| rec.get("k"))
                                .and_then(Value::as_str)
                                == Some("u")
                            {
                                return None;
                            }
                        }
                        let state_entry = url
                            .and_then(|u| states_map.and_then(|m| m.get(u)))
                            .and_then(Value::as_object);
                        let raw_status = p.get("status").and_then(Value::as_str);
                        let raw_ci = state_entry
                            .and_then(|e| e.get("s"))
                            .and_then(Value::as_str)
                            .or_else(|| p.get("ci").and_then(Value::as_str));
                        let raw_merge = state_entry
                            .and_then(|e| e.get("m"))
                            .and_then(Value::as_str)
                            .or_else(|| p.get("merge").and_then(Value::as_str));
                        let status = if raw_merge == Some("q") && raw_status == Some("open") {
                            Some(NavPrStatus::Queued)
                        } else {
                            match raw_status {
                                Some("open") => Some(NavPrStatus::Open),
                                Some("closed") => Some(NavPrStatus::Closed),
                                Some("merged") => Some(NavPrStatus::Merged),
                                Some("draft") => Some(NavPrStatus::Draft),
                                Some("queued") => Some(NavPrStatus::Queued),
                                _ => None,
                            }
                        };
                        Some(NavPrSummary {
                            status,
                            ci_state: match raw_ci {
                                Some("s") => Some(NavPrCiState::Success),
                                Some("f") => Some(NavPrCiState::Failure),
                                Some("p") => Some(NavPrCiState::Pending),
                                Some("e") => Some(NavPrCiState::Error),
                                Some("x") => Some(NavPrCiState::Expected),
                                _ => None,
                            },
                            readiness: match raw_merge {
                                Some("y" | "c" | "q") => Some(NavPrReadiness::Ready),
                                Some("n" | "b" | "d" | "h" | "u") => Some(NavPrReadiness::NotReady),
                                _ => None,
                            },
                            number: p.get("number").and_then(Value::as_u64),
                            url: url.map(str::to_owned),
                        })
                    })
                })
        };

        let diff_stats = obj
            .get("diff")
            .and_then(Value::as_object)
            .map(|d| NavDiffStats {
                added_lines: d.get("add").and_then(Value::as_u64).unwrap_or(0),
                deleted_lines: d.get("del").and_then(Value::as_u64).unwrap_or(0),
            });

        let external_history_provider = obj
            .get("externalHistoryProvider")
            .and_then(Value::as_object)
            .and_then(|p| {
                let cli_type = non_empty_str(p, "cliType")?.to_string();
                let agent_type = non_empty_str(p, "agentType")?.to_string();
                Some(NavExternalHistoryProvider {
                    agent_config_id: non_empty_str(p, "agentConfigId").map(str::to_owned),
                    cli_type,
                    agent_type,
                })
            });

        let created_at = parse_ts_ms(obj.get("createdAt")).unwrap_or(0);
        let last_message_at = parse_ts_ms(obj.get("lastMessageAt"))
            .or_else(|| parse_ts_ms(obj.get("updatedAt")))
            .or_else(|| parse_ts_ms(obj.get("lastActivityAt")));

        Some(Self {
            id: id.to_string(),
            title: truncate_utf8(&title, MAX_TITLE_BYTES),
            machine_id,
            user_id: non_empty_str(obj, "userId").map(str::to_owned),
            owner_name: non_empty_str(obj, "ownerName").map(str::to_owned),
            owner_image: non_empty_str(obj, "ownerImage").map(str::to_owned),
            history_backend,
            status,
            is_bot_session: obj.get("bot").is_some_and(|v| !v.is_null()),
            archived: is_archived,
            is_tab_closed: obj.get("isTabClosed").and_then(Value::as_bool) == Some(true),
            child_session_placement: non_empty_str(obj, "childSessionPlacement").map(str::to_owned),
            parent_session_id: non_empty_str(obj, "parentSessionId").map(str::to_owned),
            parent_conversation_id,
            opened_by_session_id: non_empty_str(obj, "openedBySessionId").map(str::to_owned),
            opened_by_root_session_id: non_empty_str(obj, "openedByRootSessionId")
                .map(str::to_owned),
            repo_full_name,
            repo_provider,
            local_project_id,
            project_name,
            project_path,
            project_group,
            branch_name: non_empty_str(obj, "branchName").map(str::to_owned),
            is_worktree: obj.get("isWorktree").and_then(Value::as_bool) == Some(true),
            is_pinned: obj.get("isPinned").and_then(Value::as_bool) == Some(true),
            pin_section_id: non_empty_str(obj, "pinSectionId").map(str::to_owned),
            order_key: non_empty_str(obj, "orderKey").map(str::to_owned),
            snoozed_until: parse_ts_ms(obj.get("snoozedUntil")),
            settled_at: parse_ts_ms(obj.get("settledAt")),
            focus_restored_at: parse_ts_ms(obj.get("focusRestoredAt")),
            created_at,
            last_message_at,
            unread_message_at,
            last_read_at: parse_ts_ms(obj.get("lastReadAt")),
            awaiting_user_since: parse_ts_ms(obj.get("awaitingUserSince")),
            has_active_turn: non_empty_str(obj, "processingUserMsgId").is_some(),
            has_failed_turn,
            delivery_stalled,
            pr,
            diff_stats,
            external_history_provider,
            read_only,
            subtitle: non_empty_str(obj, "subtitle").map(str::to_owned),
        })
    }

    fn item_kind(&self) -> NavSidebarItemKind {
        if self.repo_full_name.is_some() {
            match self.repo_provider {
                Some(NavGitHostKind::Gitlab) => NavSidebarItemKind::Gitlab,
                _ => NavSidebarItemKind::Github,
            }
        } else if self.local_project_id.is_some() {
            NavSidebarItemKind::Local
        } else {
            NavSidebarItemKind::Chat
        }
    }

    fn own_activity_at(&self) -> u64 {
        self.last_message_at.unwrap_or(self.created_at)
    }

    fn project_match_keys(&self) -> [Option<&str>; 3] {
        [
            self.repo_full_name.as_deref(),
            self.local_project_id.as_deref(),
            self.project_name.as_deref(),
        ]
    }
}

/// Complete context supplied to [`NavigationProjection::build`].
#[derive(Debug, Clone)]
pub struct NavigationProjectionInput<'a> {
    pub sessions: &'a [NavSessionMeta],
    pub pin_sections: &'a [PinSection],
    pub sections_loaded: bool,
    pub machines: &'a BTreeMap<String, NavigationMachineInfo>,
    pub current_user_id: Option<&'a str>,
    pub can_manage_workspace: bool,
    pub can_prefer: bool,
    /// Injected clock in epoch milliseconds.
    pub now_ms: u64,
}

/// One cursor-addressed row inside a projected navigation slice.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NavCursorItem<T> {
    pub cursor: String,
    pub item: T,
}

/// Bounded page returned from `page_groups`, `page_roots`, or `page_children`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NavPageResult<T> {
    pub layout_revision: u64,
    pub items: Vec<NavCursorItem<T>>,
    pub before: Option<String>,
    pub after: Option<String>,
    pub has_before: bool,
    pub has_after: bool,
}

/// Pure materialized projection for a single `Query::Navigation` list selector.
#[derive(Debug, Clone)]
pub struct NavigationProjection {
    pub layout_hash: u64,
    pub layout_revision: u64,
    groups: Vec<NavCursorItem<NavGroupDetail>>,
    group_index: HashMap<String, usize>,
    roots_by_group: HashMap<String, Vec<NavCursorItem<NavSessionDetail>>>,
    children_by_parent: HashMap<String, Vec<NavCursorItem<NavSessionDetail>>>,
    locate_index: HashMap<String, NavLocateDetail>,
}

/// Parsed time zone supporting IANA names (`chrono_tz::Tz`), `UTC`/`Z`, and fixed offsets.
#[derive(Clone, Copy)]
enum ParsedZone {
    Iana(Tz),
    Fixed(FixedOffset),
}

impl ParsedZone {
    fn parse(raw: &str) -> Result<Self, Error> {
        let trimmed = raw.trim();
        if trimmed.eq_ignore_ascii_case("utc") || trimmed == "Z" {
            return FixedOffset::east_opt(0)
                .map(Self::Fixed)
                .ok_or(Error::InvalidRequest);
        }
        if let Ok(tz) = trimmed.parse::<Tz>() {
            return Ok(Self::Iana(tz));
        }
        if let Ok(dt) = DateTime::parse_from_rfc3339(&format!("2020-01-01T00:00:00{trimmed}")) {
            return Ok(Self::Fixed(*dt.offset()));
        }
        Err(Error::InvalidRequest)
    }

    fn local_date(&self, ms: u64) -> Option<NaiveDate> {
        let secs = i64::try_from(ms / 1_000).ok()?;
        let nsecs = u32::try_from((ms % 1_000) * 1_000_000).ok()?;
        let utc = Utc.timestamp_opt(secs, nsecs).single()?;
        Some(match self {
            Self::Iana(tz) => utc.with_timezone(tz).date_naive(),
            Self::Fixed(off) => utc.with_timezone(off).date_naive(),
        })
    }
}

fn local_time_bucket(ts_ms: u64, now_date: NaiveDate, zone: ParsedZone) -> (String, String) {
    if ts_ms == 0 {
        return (DATE_BUCKET_UNKNOWN.to_string(), "Unknown".to_string());
    }
    let Some(date) = zone.local_date(ts_ms) else {
        return (DATE_BUCKET_UNKNOWN.to_string(), "Unknown".to_string());
    };
    if date >= now_date {
        return (DATE_BUCKET_TODAY.to_string(), "Today".to_string());
    }
    if let Some(yesterday) = now_date.pred_opt()
        && date == yesterday
    {
        return (DATE_BUCKET_YESTERDAY.to_string(), "Yesterday".to_string());
    }
    let days_from_monday = i64::from(now_date.weekday().num_days_from_monday());
    let start_week = now_date - chrono::Duration::days(days_from_monday);
    if date >= start_week {
        return (DATE_BUCKET_THIS_WEEK.to_string(), "This Week".to_string());
    }
    if date.year() == now_date.year() && date.month() == now_date.month() {
        return (DATE_BUCKET_THIS_MONTH.to_string(), "This Month".to_string());
    }
    let ym = format!("{:04}-{:02}", date.year(), date.month());
    (format!("{DATE_BUCKET_MONTH_PREFIX}{ym}"), ym)
}

fn date_bucket_rank(key: &str) -> (u8, std::cmp::Reverse<&str>) {
    let rank = match key {
        DATE_BUCKET_TODAY => 0,
        DATE_BUCKET_YESTERDAY => 1,
        DATE_BUCKET_THIS_WEEK => 2,
        DATE_BUCKET_THIS_MONTH => 3,
        DATE_BUCKET_UNKNOWN => 5,
        _ => 4,
    };
    (rank, std::cmp::Reverse(key))
}

#[derive(Default)]
struct TabRollup {
    summary: NavTabSummary,
    max_activity: u64,
    has_live: bool,
    has_waiting: bool,
}

fn resolve_logical_parent_id(session: &NavSessionMeta) -> Option<String> {
    match &session.parent_conversation_id {
        Some(None) => None,
        Some(Some(id)) => {
            let t = id.trim();
            if !t.is_empty() {
                Some(t.to_string())
            } else {
                session
                    .opened_by_session_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            }
        }
        None => session
            .opened_by_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
    }
}

fn resolve_visible_parent_id(
    session: &NavSessionMeta,
    by_id: &HashMap<&str, &NavSessionMeta>,
    is_visible_root: impl Fn(&NavSessionMeta) -> bool,
) -> Option<String> {
    let mut cursor = resolve_logical_parent_id(session);
    if let Some(ref cid) = cursor
        && session.parent_conversation_id.is_none()
        && !by_id.contains_key(cid.as_str())
    {
        cursor = session
            .opened_by_root_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or(cursor);
    }
    let mut seen = HashSet::new();
    seen.insert(session.id.as_str());
    while let Some(cur_id) = cursor {
        let Some(&ancestor) = by_id.get(cur_id.as_str()) else {
            return Some(cur_id);
        };
        if !seen.insert(ancestor.id.as_str()) {
            return None;
        }
        if let Some(owner) = ancestor
            .parent_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            cursor = Some(owner.to_string());
        } else if is_visible_root(ancestor) {
            return Some(ancestor.id.clone());
        } else {
            cursor = resolve_logical_parent_id(ancestor);
        }
    }
    None
}

fn folded_cmp(a: &str, b: &str) -> Ordering {
    a.chars()
        .flat_map(char::to_lowercase)
        .cmp(b.chars().flat_map(char::to_lowercase))
        .then_with(|| a.cmp(b))
}

fn matches_search(
    session: &NavSessionMeta,
    machine_name: Option<&str>,
    needle_lower: &str,
) -> bool {
    if needle_lower.is_empty() {
        return true;
    }
    [
        Some(session.title.as_str()),
        session.repo_full_name.as_deref(),
        session.branch_name.as_deref(),
        session.owner_name.as_deref(),
        session.project_name.as_deref(),
        session.project_path.as_deref(),
        machine_name,
    ]
    .into_iter()
    .flatten()
    .any(|field| field.to_lowercase().contains(needle_lower))
}

fn matches_filter_set(filter: Option<&[String]>, candidate: Option<&str>) -> bool {
    let Some(values) = filter else {
        return true;
    };
    if values.is_empty() {
        return false;
    }
    candidate.is_some_and(|c| values.iter().any(|v| v == c))
}

fn matches_projects_filter(filter: Option<&[String]>, session: &NavSessionMeta) -> bool {
    let Some(values) = filter else {
        return true;
    };
    if values.is_empty() {
        return false;
    }
    let keys = session.project_match_keys();
    values.iter().any(|target| {
        keys.iter().flatten().any(|k| *k == target.as_str())
            || session
                .repo_full_name
                .as_deref()
                .is_some_and(|repo| target == &format!("repo:{repo}"))
            || session
                .local_project_id
                .as_deref()
                .is_some_and(|pid| target == &format!("localProject:{}:{pid}", session.machine_id))
    })
}

fn matches_scope_and_filters(
    session: &NavSessionMeta,
    scope: NavigationScope,
    owners: Option<&[String]>,
    machines: Option<&[String]>,
    projects: Option<&[String]>,
    current_user_id: Option<&str>,
) -> bool {
    // Explicit assignee filter overrides Mine scope (Views §6.3).
    if owners.is_some() {
        if !matches_filter_set(owners, session.user_id.as_deref()) {
            return false;
        }
    } else if scope == NavigationScope::Mine
        && current_user_id.is_none_or(|uid| session.user_id.as_deref() != Some(uid))
    {
        return false;
    }
    if !matches_filter_set(machines, Some(session.machine_id.as_str())) {
        return false;
    }
    matches_projects_filter(projects, session)
}

fn session_unread_flag(session: &NavSessionMeta, is_attached_logical: bool) -> bool {
    if is_attached_logical {
        return false;
    }
    let effective = match session.unread_message_at {
        Some(None) => None,
        Some(Some(ts)) => Some(ts),
        None => session.last_message_at,
    };
    let Some(eff) = effective else {
        return false;
    };
    session.last_read_at.is_none_or(|read| eff > read)
}

fn compute_folded_activity(
    children: &[NavCursorItem<NavSessionDetail>],
) -> Option<NavFoldedActivity> {
    if children.is_empty() {
        return None;
    }
    let mut folded = NavFoldedActivity::default();
    for entry in children {
        let row = &entry.item;
        if row.is_waiting_permission == Some(true) {
            folded.waiting = folded.waiting.saturating_add(1);
        }
        if row.is_working == Some(true) {
            folded.working = folded.working.saturating_add(1);
        }
        if row.has_failed_turn == Some(true) {
            folded.failed_turn = folded.failed_turn.saturating_add(1);
        }
        if row.has_unread_messages == Some(true) {
            folded.unread = folded.unread.saturating_add(1);
        }
        if let Some(ts) = &row.tab_summary {
            folded.waiting = folded
                .waiting
                .saturating_add(ts.waiting_permission_count.unwrap_or(0));
            folded.working = folded.working.saturating_add(ts.working_count.unwrap_or(0));
            folded.failed = folded.failed.saturating_add(ts.failed_count.unwrap_or(0));
            folded.failed_turn = folded
                .failed_turn
                .saturating_add(ts.failed_turn_count.unwrap_or(0));
            folded.unread = folded.unread.saturating_add(ts.unread_count.unwrap_or(0));
        }
    }
    Some(folded)
}

fn machine_sort_priority(info: Option<&NavigationMachineInfo>) -> u8 {
    match info {
        Some(m) if m.is_local => 0,
        Some(m) if m.is_owned_by_current_user => 1,
        _ => 2,
    }
}

fn compute_layout_hash(
    groups: &[NavCursorItem<NavGroupDetail>],
    roots_by_group: &HashMap<String, Vec<NavCursorItem<NavSessionDetail>>>,
    children_by_parent: &HashMap<String, Vec<NavCursorItem<NavSessionDetail>>>,
) -> u64 {
    let mut hasher = Sha256::new();
    for g in groups {
        hasher.update(b"G:");
        hasher.update(g.item.key.as_bytes());
        hasher.update(b"\0");
        if let Some(roots) = roots_by_group.get(&g.item.key) {
            for r in roots {
                hasher.update(b"R:");
                hasher.update(r.item.id.as_bytes());
                hasher.update(b":");
                if let Some(pf) = &r.item.placeholder_for_id {
                    hasher.update(pf.as_bytes());
                }
                hasher.update(b":");
                if let Some(pp) = &r.item.placeholder_parent_row_id {
                    hasher.update(pp.as_bytes());
                }
                hasher.update(b"\0");
                if let Some(children) = children_by_parent.get(&r.item.id) {
                    for c in children {
                        hasher.update(b"C:");
                        hasher.update(c.item.id.as_bytes());
                        hasher.update(b"\0");
                    }
                }
            }
        }
    }
    let digest = hasher.finalize();
    let mut bytes = [0u8; 8];
    for (dst, src) in bytes.iter_mut().zip(digest.iter().take(8)) {
        *dst = *src;
    }
    let raw = u64::from_le_bytes(bytes);
    if raw == 0 { 1 } else { raw }
}

fn slice_by_cursor<T: Clone>(
    rows: &[NavCursorItem<T>],
    before: Option<&str>,
    after: Option<&str>,
    limit: usize,
) -> Result<NavPageResult<T>, Error> {
    let limit = limit.clamp(1, usize::from(NAVIGATION_MAX_PAGE_LIMIT));
    let total = rows.len();
    let (start, end) = match (before, after) {
        (Some(_), Some(_)) => return Err(Error::InvalidRequest),
        (None, Some(after_cursor)) => {
            let pos = rows
                .iter()
                .position(|r| r.cursor == after_cursor)
                .ok_or(Error::Stale)?;
            let s = pos.saturating_add(1).min(total);
            let e = s.saturating_add(limit).min(total);
            (s, e)
        }
        (Some(before_cursor), None) => {
            let pos = rows
                .iter()
                .position(|r| r.cursor == before_cursor)
                .ok_or(Error::Stale)?;
            let e = pos;
            let s = e.saturating_sub(limit);
            (s, e)
        }
        (None, None) => {
            let e = limit.min(total);
            (0, e)
        }
    };
    let slice = rows.get(start..end).unwrap_or(&[]);
    let items: Vec<NavCursorItem<T>> = slice.to_vec();
    let first_cursor = items.first().map(|r| r.cursor.clone());
    let last_cursor = items.last().map(|r| r.cursor.clone());
    let has_before = start > 0;
    let has_after = end < total;
    Ok(NavPageResult {
        layout_revision: 0,
        items,
        before: if has_before { first_cursor } else { None },
        after: if has_after { last_cursor } else { None },
        has_before,
        has_after,
    })
}

fn build_tab_rollups<'a>(
    sessions: &'a [NavSessionMeta],
    by_id: &HashMap<&'a str, &'a NavSessionMeta>,
    is_visible_root: impl Fn(&NavSessionMeta) -> bool,
) -> HashMap<String, TabRollup> {
    let root_of_tab = |start: &NavSessionMeta| -> Option<String> {
        let mut current = start;
        let mut seen = HashSet::new();
        seen.insert(start.id.as_str());
        loop {
            let Some(pid) = current
                .parent_session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return Some(current.id.clone());
            };
            let parent = by_id.get(pid).copied()?;
            if !seen.insert(parent.id.as_str()) {
                return Some(current.id.clone());
            }
            current = parent;
        }
    };

    let mut rollups: HashMap<String, TabRollup> = HashMap::new();
    for s in sessions {
        if s.archived {
            continue;
        }
        let Some(owner_id) = s
            .parent_session_id
            .as_deref()
            .map(str::trim)
            .filter(|p| !p.is_empty())
        else {
            continue;
        };
        let entry = rollups.entry(owner_id.to_string()).or_default();
        let activity = s.own_activity_at();
        if activity > entry.max_activity {
            entry.max_activity = activity;
        }
        if s.is_tab_closed {
            continue;
        }
        entry.summary.count = entry.summary.count.saturating_add(1);
        let tab_live = is_working_status(&s.status, s.has_active_turn);
        let tab_waiting = !tab_live && is_waiting_status(&s.status, s.awaiting_user_since);
        let tab_failed = is_failed_status(&s.status);
        let tab_unread = session_unread_flag(s, false);
        if tab_live {
            entry.summary.working_count =
                Some(entry.summary.working_count.unwrap_or(0).saturating_add(1));
        }
        if tab_waiting {
            entry.summary.waiting_permission_count = Some(
                entry
                    .summary
                    .waiting_permission_count
                    .unwrap_or(0)
                    .saturating_add(1),
            );
        }
        if tab_failed {
            entry.summary.failed_count =
                Some(entry.summary.failed_count.unwrap_or(0).saturating_add(1));
        }
        if s.has_failed_turn {
            entry.summary.failed_turn_count = Some(
                entry
                    .summary
                    .failed_turn_count
                    .unwrap_or(0)
                    .saturating_add(1),
            );
        }
        if tab_unread {
            entry.summary.unread_count =
                Some(entry.summary.unread_count.unwrap_or(0).saturating_add(1));
        }
        if s.child_session_placement.as_deref() != Some("side-panel")
            && let Some(root_id) = root_of_tab(s)
            && let Some(root) = by_id.get(root_id.as_str())
            && is_visible_root(root)
            && root.machine_id == s.machine_id
        {
            let root_entry = rollups.entry(root_id).or_default();
            if tab_live {
                root_entry.has_live = true;
            } else if tab_waiting {
                root_entry.has_waiting = true;
            }
        }
    }
    rollups
}

impl NavigationProjection {
    /// Builds a pure navigation projection for `list` at injected clock `input.now_ms`.
    pub fn build(
        input: &NavigationProjectionInput<'_>,
        list: &NavigationList,
    ) -> Result<Self, Error> {
        list.validate()?;
        let now_ms = input.now_ms as f64;
        let by_id: HashMap<&str, &NavSessionMeta> =
            input.sessions.iter().map(|s| (s.id.as_str(), s)).collect();

        match list {
            NavigationList::Archive {
                scope,
                project_group,
                search,
                sort,
            } => Ok(Self::build_archive(
                input,
                &by_id,
                *scope,
                project_group,
                search.as_deref(),
                *sort,
            )),
            NavigationList::Active {
                scope,
                owners,
                machines,
                projects,
                group_by,
                zone,
                search,
            } => {
                let parsed_zone = ParsedZone::parse(zone)?;
                Ok(Self::build_active(
                    input,
                    &by_id,
                    *scope,
                    owners.as_deref(),
                    machines.as_deref(),
                    projects.as_deref(),
                    *group_by,
                    parsed_zone,
                    search.as_deref(),
                    now_ms,
                ))
            }
        }
    }

    /// Reconciles `layout_revision` against a previous `(layout_hash, layout_revision)`
    /// pair so pure content edits keep the same revision while structural changes
    /// advance strictly monotonically (even across A -> B -> A transitions).
    pub fn with_previous_revision(mut self, previous: Option<(u64, u64)>) -> Self {
        if let Some((prev_hash, prev_rev)) = previous {
            self.layout_revision = if prev_hash == self.layout_hash {
                prev_rev.max(1)
            } else {
                prev_rev.saturating_add(1).max(1)
            };
            self.stamp_layout_revision();
        }
        self
    }

    fn stamp_layout_revision(&mut self) {
        let rev = self.layout_revision;
        for entry in self.locate_index.values_mut() {
            entry.layout_revision = rev;
        }
    }

    pub fn layout_revision(&self) -> u64 {
        self.layout_revision
    }

    fn check_layout(&self, layout: u64) -> Result<(), Error> {
        if layout != 0 && layout != self.layout_revision {
            return Err(Error::Stale);
        }
        Ok(())
    }

    /// Paginates top-level groups in display order.
    pub fn page_groups(
        &self,
        before: Option<&str>,
        after: Option<&str>,
        limit: usize,
    ) -> Result<NavPageResult<NavGroupDetail>, Error> {
        let mut page = slice_by_cursor(&self.groups, before, after, limit)?;
        page.layout_revision = self.layout_revision;
        Ok(page)
    }

    /// Paginates root rows inside `group` at `layout` (`0` skips layout pinning).
    pub fn page_roots(
        &self,
        group: &str,
        layout: u64,
        before: Option<&str>,
        after: Option<&str>,
        limit: usize,
    ) -> Result<NavPageResult<NavSessionDetail>, Error> {
        self.check_layout(layout)?;
        let rows = self
            .roots_by_group
            .get(group)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let mut page = slice_by_cursor(rows, before, after, limit)?;
        page.layout_revision = self.layout_revision;
        Ok(page)
    }

    /// Paginates child rows under `parent` at `layout` (`0` skips layout pinning).
    pub fn page_children(
        &self,
        parent: &str,
        layout: u64,
        before: Option<&str>,
        after: Option<&str>,
        limit: usize,
    ) -> Result<NavPageResult<NavSessionDetail>, Error> {
        self.check_layout(layout)?;
        let rows = self
            .children_by_parent
            .get(parent)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let mut page = slice_by_cursor(rows, before, after, limit)?;
        page.layout_revision = self.layout_revision;
        Ok(page)
    }

    /// O(1) lookup returning the group, optional parent, and layout revision for `session_id`.
    pub fn locate(
        &self,
        session_id: &str,
        layout: Option<u64>,
    ) -> Result<Option<NavLocateDetail>, Error> {
        if let Some(rev) = layout {
            self.check_layout(rev)?;
        }
        Ok(self.locate_index.get(session_id).cloned())
    }

    /// Direct access to a group header in O(1).
    pub fn group(&self, key: &str) -> Option<&NavGroupDetail> {
        let idx = *self.group_index.get(key)?;
        self.groups.get(idx).map(|g| &g.item)
    }

    #[allow(clippy::too_many_arguments)]
    fn make_session_detail(
        meta: &NavSessionMeta,
        input: &NavigationProjectionInput<'_>,
        group_key: &str,
        section_label: &str,
        activity_at: u64,
        is_working: bool,
        is_waiting_permission: bool,
        has_unread: bool,
        tab_summary: Option<NavTabSummary>,
        opened_by_row_session_id: Option<String>,
        follows_parent: bool,
        snoozed_until: Option<u64>,
        woken: bool,
        idle: bool,
        placeholder_parent_row_id: Option<String>,
    ) -> NavSessionDetail {
        let machine_info = input.machines.get(&meta.machine_id);
        let is_mine = input
            .current_user_id
            .is_some_and(|uid| meta.user_id.as_deref() == Some(uid));
        let can_manage = input.can_manage_workspace && (is_mine || meta.local_project_id.is_none());
        let owner =
            (meta.user_id.is_some() || meta.owner_name.is_some() || meta.owner_image.is_some())
                .then(|| NavOwner {
                    id: meta.user_id.clone(),
                    name: meta.owner_name.clone(),
                    image: meta.owner_image.clone(),
                });
        NavSessionDetail {
            id: meta.id.clone(),
            kind: meta.item_kind(),
            title: meta.title.clone(),
            group_key: group_key.to_string(),
            section_label: Some(section_label.to_string()),
            subtitle: meta.subtitle.clone(),
            repo_full_name: meta.repo_full_name.clone(),
            repo_provider: meta.repo_provider,
            branch_name: meta.branch_name.clone(),
            machine_id: Some(meta.machine_id.clone()),
            machine_name: machine_info.and_then(|m| m.name.clone()),
            local_project_id: meta.local_project_id.clone(),
            history_backend: meta.history_backend,
            latest_message_at: activity_at,
            opened_by_session_id: meta.opened_by_session_id.clone(),
            opener_root_session_id: meta.opened_by_root_session_id.clone(),
            opened_by_row_session_id,
            has_children: false,
            child_count: None,
            child_count_kind: None,
            is_pinned: Some(meta.is_pinned),
            follows_parent: Some(follows_parent),
            placeholder_for_id: None,
            placeholder_parent_row_id,
            order_key: meta.order_key.clone(),
            snoozed_until,
            settled_at: meta.settled_at,
            focus_restored_at: meta.focus_restored_at,
            last_read_at: meta.last_read_at,
            is_working: Some(is_working),
            has_unread_messages: Some(has_unread),
            is_offline: machine_info.map(|m| m.is_offline),
            is_waiting_permission: Some(is_waiting_permission),
            has_failed_turn: Some(meta.has_failed_turn),
            delivery_stalled: Some(meta.delivery_stalled),
            woken: Some(woken),
            idle: Some(idle),
            tab_summary,
            folded_activity: None,
            pr: meta.pr.clone(),
            diff_stats: meta.diff_stats,
            owner,
            is_worktree: Some(meta.is_worktree),
            external_history_provider: meta.external_history_provider.clone(),
            sharing: None,
            project_group: Some(meta.project_group),
            can_manage: Some(can_manage),
            can_prefer: Some(input.can_prefer),
            read_only: Some(meta.read_only),
        }
    }

    fn make_placeholder_detail(
        parent_id: &str,
        parent_meta: Option<&NavSessionMeta>,
        group_key: &str,
        section_label: &str,
        child_count: u32,
        latest_message_at: u64,
    ) -> NavSessionDetail {
        NavSessionDetail {
            id: format!("{PLACEHOLDER_ID_PREFIX}{parent_id}"),
            kind: parent_meta.map_or(NavSidebarItemKind::Chat, NavSessionMeta::item_kind),
            title: parent_meta.map_or_else(|| parent_id.to_string(), |m| m.title.clone()),
            group_key: group_key.to_string(),
            section_label: Some(section_label.to_string()),
            subtitle: None,
            repo_full_name: parent_meta.and_then(|m| m.repo_full_name.clone()),
            repo_provider: parent_meta.and_then(|m| m.repo_provider),
            branch_name: parent_meta.and_then(|m| m.branch_name.clone()),
            machine_id: parent_meta.map(|m| m.machine_id.clone()),
            machine_name: None,
            local_project_id: parent_meta.and_then(|m| m.local_project_id.clone()),
            history_backend: parent_meta.and_then(|m| m.history_backend),
            latest_message_at,
            opened_by_session_id: None,
            opener_root_session_id: None,
            opened_by_row_session_id: None,
            has_children: child_count > 0,
            child_count: Some(child_count),
            child_count_kind: Some(NavCountKind::Exact),
            is_pinned: Some(false),
            follows_parent: Some(false),
            placeholder_for_id: Some(parent_id.to_string()),
            placeholder_parent_row_id: None,
            order_key: None,
            snoozed_until: None,
            settled_at: None,
            focus_restored_at: None,
            last_read_at: None,
            is_working: Some(false),
            has_unread_messages: Some(false),
            is_offline: None,
            is_waiting_permission: Some(false),
            has_failed_turn: Some(false),
            delivery_stalled: Some(false),
            woken: Some(false),
            idle: Some(false),
            tab_summary: None,
            folded_activity: None,
            pr: None,
            diff_stats: None,
            owner: None,
            is_worktree: Some(false),
            external_history_provider: None,
            sharing: None,
            project_group: Some(false),
            can_manage: Some(false),
            can_prefer: Some(false),
            read_only: Some(true),
        }
    }

    fn build_archive(
        input: &NavigationProjectionInput<'_>,
        _by_id: &HashMap<&str, &NavSessionMeta>,
        scope: NavigationScope,
        project_group: &str,
        search: Option<&str>,
        sort: ArchiveSort,
    ) -> Self {
        let needle = search.unwrap_or("").trim().to_lowercase();
        let pg = project_group.trim();
        let match_all_projects = pg.is_empty() || pg.eq_ignore_ascii_case("all");

        let mut matching: Vec<&NavSessionMeta> = input
            .sessions
            .iter()
            .filter(|s| {
                s.parent_session_id.is_none()
                    && s.archived
                    && (!s.is_bot_session
                        || input
                            .current_user_id
                            .is_some_and(|uid| s.user_id.as_deref() == Some(uid)))
            })
            .filter(|s| {
                matches_scope_and_filters(s, scope, None, None, None, input.current_user_id)
            })
            .filter(|s| {
                match_all_projects
                    || s.repo_full_name.as_deref() == Some(pg)
                    || s.local_project_id.as_deref() == Some(pg)
                    || s.project_name.as_deref() == Some(pg)
                    || s.repo_full_name
                        .as_deref()
                        .is_some_and(|r| pg == format!("repo:{r}"))
                    || s.local_project_id
                        .as_deref()
                        .is_some_and(|pid| pg == format!("localProject:{}:{pid}", s.machine_id))
            })
            .filter(|s| {
                let mname = input
                    .machines
                    .get(&s.machine_id)
                    .and_then(|m| m.name.as_deref());
                matches_search(s, mname, &needle)
            })
            .collect();

        matching.sort_by(|a, b| match sort {
            ArchiveSort::UpdatedDesc => b
                .own_activity_at()
                .cmp(&a.own_activity_at())
                .then_with(|| a.id.cmp(&b.id)),
            ArchiveSort::UpdatedAsc => a
                .own_activity_at()
                .cmp(&b.own_activity_at())
                .then_with(|| a.id.cmp(&b.id)),
            ArchiveSort::TitleAsc => folded_cmp(&a.title, &b.title).then_with(|| a.id.cmp(&b.id)),
        });

        let group_key = "archive".to_string();
        let label = "Archive".to_string();
        let mut roots: Vec<NavCursorItem<NavSessionDetail>> = Vec::with_capacity(matching.len());
        let mut locate_index: HashMap<String, NavLocateDetail> =
            HashMap::with_capacity(matching.len());
        let mut has_waiting = false;
        let mut has_unread = false;

        for meta in matching {
            let is_attached = is_attached_conversation(
                meta.parent_session_id.is_some(),
                meta.parent_conversation_id
                    .as_ref()
                    .map(|opt| opt.as_deref()),
                meta.opened_by_session_id.as_deref(),
            );
            let waiting = is_waiting_status(&meta.status, meta.awaiting_user_since);
            let unread = session_unread_flag(meta, is_attached);
            has_waiting |= waiting;
            has_unread |= unread;
            let row = Self::make_session_detail(
                meta,
                input,
                &group_key,
                &label,
                meta.own_activity_at(),
                is_working_status(&meta.status, meta.has_active_turn),
                waiting,
                unread,
                None,
                None,
                false,
                None,
                false,
                false,
                None,
            );
            locate_index.insert(
                meta.id.clone(),
                NavLocateDetail {
                    session_id: meta.id.clone(),
                    group_key: group_key.clone(),
                    parent_id: None,
                    layout_revision: 1,
                    is_placeholder: None,
                },
            );
            roots.push(NavCursorItem {
                cursor: format!("r:{}", meta.id),
                item: row,
            });
        }

        let count = u32::try_from(roots.len()).unwrap_or(u32::MAX);
        let group = NavCursorItem {
            cursor: format!("g:{group_key}"),
            item: NavGroupDetail {
                key: group_key.clone(),
                kind: NavGroupKind::Archive,
                label,
                count,
                count_kind: NavCountKind::Exact,
                collapsed_by_default: Some(false),
                machine_id: None,
                local_project_id: None,
                repo_full_name: None,
                pin_section_id: None,
                order_key: None,
                has_waiting_permission: Some(has_waiting),
                has_unread: Some(has_unread),
                can_manage: Some(false),
            },
        };
        let groups = vec![group];
        let mut group_index = HashMap::new();
        group_index.insert(group_key.clone(), 0);
        let mut roots_by_group = HashMap::new();
        roots_by_group.insert(group_key, roots);
        let children_by_parent = HashMap::new();
        let layout_hash = compute_layout_hash(&groups, &roots_by_group, &children_by_parent);
        let mut proj = Self {
            layout_hash,
            layout_revision: layout_hash,
            groups,
            group_index,
            roots_by_group,
            children_by_parent,
            locate_index,
        };
        proj.stamp_layout_revision();
        proj
    }

    #[allow(clippy::too_many_arguments)]
    fn build_active(
        input: &NavigationProjectionInput<'_>,
        by_id: &HashMap<&str, &NavSessionMeta>,
        scope: NavigationScope,
        owners: Option<&[String]>,
        machines: Option<&[String]>,
        projects: Option<&[String]>,
        group_by: NavigationGroupBy,
        zone: ParsedZone,
        search: Option<&str>,
        now_ms: f64,
    ) -> Self {
        let needle = search.unwrap_or("").trim().to_lowercase();
        let is_non_archived_root =
            |s: &NavSessionMeta| s.parent_session_id.is_none() && !s.archived && !s.is_bot_session;
        let rollups = build_tab_rollups(input.sessions, by_id, is_non_archived_root);

        let filtered_metas: Vec<&NavSessionMeta> = input
            .sessions
            .iter()
            .filter(|s| is_non_archived_root(s))
            .filter(|s| {
                matches_scope_and_filters(
                    s,
                    scope,
                    owners,
                    machines,
                    projects,
                    input.current_user_id,
                )
            })
            .filter(|s| {
                let mname = input
                    .machines
                    .get(&s.machine_id)
                    .and_then(|m| m.name.as_deref());
                matches_search(s, mname, &needle)
            })
            .collect();

        let visible_set: HashSet<&str> = filtered_metas.iter().map(|s| s.id.as_str()).collect();
        let is_visible_in_scope = |s: &NavSessionMeta| visible_set.contains(s.id.as_str());

        let mut sv_inputs: Vec<StatusViewSessionInput> = Vec::with_capacity(filtered_metas.len());
        let mut meta_by_id: HashMap<&str, &NavSessionMeta> =
            HashMap::with_capacity(filtered_metas.len());

        for s in &filtered_metas {
            let parent_id = resolve_visible_parent_id(s, by_id, is_visible_in_scope)
                .filter(|pid| visible_set.contains(pid.as_str()));
            let rollup = rollups.get(&s.id);
            let root_live = is_working_status(&s.status, s.has_active_turn);
            let root_waiting = !root_live && is_waiting_status(&s.status, s.awaiting_user_since);
            let is_working = root_live || rollup.is_some_and(|r| r.has_live);
            let is_waiting = !is_working && (root_waiting || rollup.is_some_and(|r| r.has_waiting));
            let own_base = s.own_activity_at();
            let activity_at = rollup.map_or(own_base, |r| own_base.max(r.max_activity)) as f64;
            let unread_message_at = match s.unread_message_at {
                Some(None) => Some(None),
                Some(Some(ts)) => Some(Some(ts as f64)),
                None => None,
            };
            let is_mine = input
                .current_user_id
                .is_some_and(|uid| s.user_id.as_deref() == Some(uid));
            meta_by_id.insert(s.id.as_str(), *s);
            sv_inputs.push(StatusViewSessionInput {
                id: s.id.clone(),
                title: s.title.clone(),
                last_message_at: s.last_message_at.map(|v| v as f64),
                unread_message_at: if resolve_logical_parent_id(s).is_some()
                    && s.parent_session_id.is_none()
                {
                    Some(None)
                } else {
                    unread_message_at
                },
                activity_at,
                last_read_at: s.last_read_at.map(|v| v as f64),
                is_pinned: s.is_pinned,
                pin_section_id: s.pin_section_id.clone(),
                order_key: s.order_key.clone(),
                snoozed_until: s.snoozed_until.map(|v| v as f64),
                settled_at: s.settled_at.map(|v| v as f64),
                focus_restored_at: s.focus_restored_at.map(|v| v as f64),
                opened_by_id: parent_id,
                is_working,
                is_waiting_permission: is_waiting,
                can_manage: input.can_manage_workspace && (is_mine || s.local_project_id.is_none()),
                can_prefer: input.can_prefer,
            });
        }

        let sv_by_id: HashMap<&str, &StatusViewSessionInput> =
            sv_inputs.iter().map(|s| (s.id.as_str(), s)).collect();
        let placements = resolve_placements(&sv_inputs, now_ms);

        let mut groups: Vec<NavCursorItem<NavGroupDetail>> = Vec::new();
        let mut roots_by_group: HashMap<String, Vec<NavCursorItem<NavSessionDetail>>> =
            HashMap::new();
        let mut children_by_parent: HashMap<String, Vec<NavCursorItem<NavSessionDetail>>> =
            HashMap::new();
        let mut locate_index: HashMap<String, NavLocateDetail> = HashMap::new();

        let build_row_item = |s: &StatusViewSessionInput,
                              group_key: &str,
                              section_label: &str,
                              tier_is_later: bool,
                              tier_is_focus: bool,
                              tier_is_pinned: bool,
                              opened_by_row: Option<String>,
                              placeholder_parent_row_id: Option<String>|
         -> Option<NavSessionDetail> {
            let meta = meta_by_id.get(s.id.as_str())?;
            let placement = placements.get(s.id.as_str())?;
            let rollup = rollups.get(&s.id);
            let tab_summary = rollup.filter(|r| r.summary.count > 0).map(|r| r.summary);
            let snoozed_until = if tier_is_later {
                placement.owner.snoozed_until.map(|v| v as u64)
            } else {
                None
            };
            let woken = tier_is_focus && sv_woken(s, placement, now_ms);
            let idle = (tier_is_focus || tier_is_pinned)
                && sv_idle(&placed_input(s, placement, now_ms), now_ms);
            let unread = sv_unread(s, now_ms);
            let activity = sv_row_activity(s, now_ms) as u64;
            Some(Self::make_session_detail(
                meta,
                input,
                group_key,
                section_label,
                activity,
                s.is_working,
                s.is_waiting_permission,
                unread,
                tab_summary,
                opened_by_row,
                placement.follows_parent,
                snoozed_until,
                woken,
                idle,
                placeholder_parent_row_id,
            ))
        };

        let materialize_group_tree =
            |ordered: &[&StatusViewSessionInput],
             group_key: &str,
             label: &str,
             tier_is_later: bool,
             tier_is_focus: bool,
             tier_is_pinned: bool,
             roots_out: &mut Vec<NavCursorItem<NavSessionDetail>>,
             children_out: &mut HashMap<String, Vec<NavCursorItem<NavSessionDetail>>>,
             locate_out: &mut HashMap<String, NavLocateDetail>|
             -> (u32, bool, bool) {
                let pairs: Vec<(&str, Option<&str>)> = ordered
                    .iter()
                    .map(|s| (s.id.as_str(), s.opened_by_id.as_deref()))
                    .collect();
                let parent_map = resolve_depth1_tree_parents(&pairs);
                let mut kids_map: HashMap<&str, Vec<NavCursorItem<NavSessionDetail>>> =
                    HashMap::new();
                let mut real_count: u32 = 0;
                let mut has_waiting = false;
                let mut has_unread = false;

                for s in ordered {
                    let parent_id = parent_map.get(s.id.as_str()).copied().flatten();
                    let Some(row) = build_row_item(
                        s,
                        group_key,
                        label,
                        tier_is_later,
                        tier_is_focus,
                        tier_is_pinned,
                        parent_id.map(str::to_owned),
                        None,
                    ) else {
                        continue;
                    };
                    real_count = real_count.saturating_add(1);
                    if row.is_waiting_permission == Some(true)
                        || row
                            .tab_summary
                            .as_ref()
                            .and_then(|t| t.waiting_permission_count)
                            .unwrap_or(0)
                            > 0
                    {
                        has_waiting = true;
                    }
                    if row.has_unread_messages == Some(true)
                        || row
                            .tab_summary
                            .as_ref()
                            .and_then(|t| t.unread_count)
                            .unwrap_or(0)
                            > 0
                    {
                        has_unread = true;
                    }
                    locate_out.insert(
                        row.id.clone(),
                        NavLocateDetail {
                            session_id: row.id.clone(),
                            group_key: group_key.to_string(),
                            parent_id: parent_id.map(str::to_owned),
                            layout_revision: 1,
                            is_placeholder: None,
                        },
                    );
                    if let Some(pid) = parent_id {
                        kids_map.entry(pid).or_default().push(NavCursorItem {
                            cursor: format!("c:{pid}:{}", row.id),
                            item: row,
                        });
                    } else {
                        roots_out.push(NavCursorItem {
                            cursor: format!("r:{}", row.id),
                            item: row,
                        });
                    }
                }
                for root_entry in roots_out.iter_mut() {
                    if let Some(kids) = kids_map.remove(root_entry.item.id.as_str()) {
                        let count = u32::try_from(kids.len()).unwrap_or(u32::MAX);
                        root_entry.item.has_children = count > 0;
                        root_entry.item.child_count = Some(count);
                        root_entry.item.child_count_kind = Some(NavCountKind::Exact);
                        root_entry.item.folded_activity = compute_folded_activity(&kids);
                        children_out.insert(root_entry.item.id.clone(), kids);
                    }
                }
                (real_count, has_waiting, has_unread)
            };

        let materialize_settled_group = |settled_raw: &[&StatusViewSessionInput],
                                         roots_out: &mut Vec<NavCursorItem<NavSessionDetail>>,
                                         children_out: &mut HashMap<
            String,
            Vec<NavCursorItem<NavSessionDetail>>,
        >,
                                         locate_out: &mut HashMap<String, NavLocateDetail>|
         -> (u32, bool, bool) {
            let group_key = "settled";
            let label = "Settled";
            let mut sorted: Vec<&StatusViewSessionInput> = settled_raw.to_vec();
            sorted.sort_by(|a, b| {
                b.settled_at
                    .unwrap_or(0.0)
                    .total_cmp(&a.settled_at.unwrap_or(0.0))
                    .then_with(|| sv_row_activity(b, now_ms).total_cmp(&sv_row_activity(a, now_ms)))
                    .then_with(|| folded_cmp(&a.title, &b.title))
                    .then_with(|| a.id.cmp(&b.id))
            });

            // Depth-1 tree inside Settled first, then group top-level rows by unsettled parent placeholder.
            let pairs: Vec<(&str, Option<&str>)> = sorted
                .iter()
                .map(|s| (s.id.as_str(), s.opened_by_id.as_deref()))
                .collect();
            let parent_map = resolve_depth1_tree_parents(&pairs);
            let mut top_ids: Vec<&str> = Vec::new();
            let mut kids_by_root: HashMap<&str, Vec<&StatusViewSessionInput>> = HashMap::new();
            for s in &sorted {
                if let Some(pid) = parent_map.get(s.id.as_str()).copied().flatten() {
                    kids_by_root.entry(pid).or_default().push(*s);
                } else {
                    top_ids.push(s.id.as_str());
                }
            }
            let opened_by_map: HashMap<&str, Option<&str>> = sv_inputs
                .iter()
                .map(|s| (s.id.as_str(), s.opened_by_id.as_deref()))
                .collect();
            let grouped = group_ids_by_placeholder(top_ids, &opened_by_map, &placements);

            // Count consecutive settled rows sharing each placeholder parent.
            let mut placeholder_counts: HashMap<String, (u32, u64)> = HashMap::new();
            for (id, ph_parent) in &grouped {
                if let Some(pid) = ph_parent.as_deref() {
                    let act = sv_by_id
                        .get(id)
                        .map_or(0, |s| sv_row_activity(s, now_ms) as u64);
                    let entry = placeholder_counts.entry(pid.to_string()).or_insert((0, 0));
                    entry.0 = entry.0.saturating_add(1);
                    if act > entry.1 {
                        entry.1 = act;
                    }
                }
            }

            let mut emitted_placeholders: HashSet<String> = HashSet::new();
            let mut real_count: u32 = 0;
            let mut has_waiting = false;
            let mut has_unread = false;

            for (id, ph_parent) in grouped {
                let Some(&s) = sv_by_id.get(id) else {
                    continue;
                };
                if let Some(ref pid) = ph_parent
                    && emitted_placeholders.insert(pid.clone())
                {
                    let (child_cnt, max_act) = placeholder_counts
                        .get(pid.as_str())
                        .copied()
                        .unwrap_or((0, 0));
                    let parent_meta = by_id.get(pid.as_str()).copied();
                    let ph_row = Self::make_placeholder_detail(
                        pid,
                        parent_meta,
                        group_key,
                        label,
                        child_cnt,
                        max_act,
                    );
                    locate_out.insert(
                        ph_row.id.clone(),
                        NavLocateDetail {
                            session_id: ph_row.id.clone(),
                            group_key: group_key.to_string(),
                            parent_id: None,
                            layout_revision: 1,
                            is_placeholder: Some(true),
                        },
                    );
                    // Composite cursor for Settled placeholder rows (`p:{parent_id}`).
                    roots_out.push(NavCursorItem {
                        cursor: format!("p:{pid}"),
                        item: ph_row,
                    });
                }
                let Some(mut row) = build_row_item(
                    s,
                    group_key,
                    label,
                    false,
                    false,
                    false,
                    None,
                    ph_parent.clone(),
                ) else {
                    continue;
                };
                real_count = real_count.saturating_add(1);
                if row.is_waiting_permission == Some(true) {
                    has_waiting = true;
                }
                if row.has_unread_messages == Some(true) {
                    has_unread = true;
                }
                locate_out.insert(
                    row.id.clone(),
                    NavLocateDetail {
                        session_id: row.id.clone(),
                        group_key: group_key.to_string(),
                        parent_id: None,
                        layout_revision: 1,
                        is_placeholder: None,
                    },
                );
                if let Some(kids) = kids_by_root.remove(s.id.as_str()) {
                    let mut kid_items = Vec::with_capacity(kids.len());
                    for k in kids {
                        if let Some(krow) = build_row_item(
                            k,
                            group_key,
                            label,
                            false,
                            false,
                            false,
                            Some(s.id.clone()),
                            None,
                        ) {
                            real_count = real_count.saturating_add(1);
                            if krow.is_waiting_permission == Some(true) {
                                has_waiting = true;
                            }
                            if krow.has_unread_messages == Some(true) {
                                has_unread = true;
                            }
                            locate_out.insert(
                                krow.id.clone(),
                                NavLocateDetail {
                                    session_id: krow.id.clone(),
                                    group_key: group_key.to_string(),
                                    parent_id: Some(s.id.clone()),
                                    layout_revision: 1,
                                    is_placeholder: None,
                                },
                            );
                            kid_items.push(NavCursorItem {
                                cursor: format!("c:{}:{}", s.id, krow.id),
                                item: krow,
                            });
                        }
                    }
                    let count = u32::try_from(kid_items.len()).unwrap_or(u32::MAX);
                    row.has_children = count > 0;
                    row.child_count = Some(count);
                    row.child_count_kind = Some(NavCountKind::Exact);
                    row.folded_activity = compute_folded_activity(&kid_items);
                    children_out.insert(row.id.clone(), kid_items);
                }
                // Composite cursor for Settled real rows so placeholder & child pages never collide.
                let cursor = match &ph_parent {
                    Some(pid) => format!("s:{pid}:{id}"),
                    None => format!("r:{id}"),
                };
                roots_out.push(NavCursorItem { cursor, item: row });
            }
            (real_count, has_waiting, has_unread)
        };

        let mut push_group =
            |key: String,
             kind: NavGroupKind,
             label: String,
             collapsed: bool,
             count: u32,
             has_waiting: bool,
             has_unread: bool,
             machine_id: Option<String>,
             local_project_id: Option<String>,
             repo_full_name: Option<String>,
             pin_section_id: Option<String>,
             order_key: Option<String>,
             can_manage: Option<bool>,
             roots: Vec<NavCursorItem<NavSessionDetail>>| {
                groups.push(NavCursorItem {
                    cursor: format!("g:{key}"),
                    item: NavGroupDetail {
                        key: key.clone(),
                        kind,
                        label,
                        count,
                        count_kind: NavCountKind::Exact,
                        collapsed_by_default: Some(collapsed),
                        machine_id,
                        local_project_id,
                        repo_full_name,
                        pin_section_id,
                        order_key,
                        has_waiting_permission: Some(has_waiting),
                        has_unread: Some(has_unread),
                        can_manage,
                    },
                });
                roots_by_group.insert(key, roots);
            };

        match group_by {
            NavigationGroupBy::Status => {
                let mut ordered_sections: Vec<&PinSection> = input.pin_sections.iter().collect();
                ordered_sections.sort_by(|a, b| {
                    compare_fractional_indices(&a.order_key, &b.order_key)
                        .then_with(|| a.id.cmp(&b.id))
                });
                let known_section_ids: HashSet<&str> =
                    ordered_sections.iter().map(|s| s.id.as_str()).collect();
                let mut pinned_ids: HashSet<&str> = HashSet::new();
                type PinnedEntry<'a> = (
                    &'a StatusViewSessionInput,
                    Option<&'a str>,
                    Option<&'a str>,
                    f64,
                );
                let mut buckets: HashMap<Option<&str>, Vec<PinnedEntry<'_>>> = HashMap::new();
                buckets.insert(None, Vec::new());
                for sec in &ordered_sections {
                    buckets.insert(Some(sec.id.as_str()), Vec::new());
                }
                let mut followers: HashMap<&str, Vec<&StatusViewSessionInput>> = HashMap::new();
                for s in &sv_inputs {
                    let Some(placement) = placements.get(s.id.as_str()) else {
                        continue;
                    };
                    let owner = placement.owner;
                    let places_itself = owner.id == s.id;
                    if (places_itself && placement.follows_parent)
                        || !owner.is_pinned
                        || placement.tier != RawTier::Focus
                    {
                        continue;
                    }
                    let sec_id = owner.pin_section_id.as_deref();
                    if input.sections_loaded
                        && sec_id.is_some_and(|id| !known_section_ids.contains(id))
                    {
                        continue;
                    }
                    pinned_ids.insert(s.id.as_str());
                    if !places_itself {
                        followers.entry(owner.id.as_str()).or_default().push(s);
                        continue;
                    }
                    if !input.sections_loaded && sec_id.is_some() {
                        continue;
                    }
                    let order_key = s.order_key.as_deref().filter(|k| is_pin_order_key(k));
                    buckets.entry(sec_id).or_default().push((
                        s,
                        sec_id,
                        order_key,
                        sv_row_activity(s, now_ms),
                    ));
                }
                for group in followers.values_mut() {
                    group.sort_by(|a, b| {
                        let ka = a.order_key.as_deref().filter(|k| is_pin_order_key(k));
                        let kb = b.order_key.as_deref().filter(|k| is_pin_order_key(k));
                        compare_manual_order((ka, &a.id), (kb, &b.id))
                    });
                }

                let default_items = with_followers(
                    &followers,
                    sort_pinned_entries(buckets.remove(&None).unwrap_or_default()),
                );
                if !default_items.is_empty() {
                    let mut roots = Vec::new();
                    let (count, waiting, unread) = materialize_group_tree(
                        &default_items,
                        "pinned",
                        "Pinned",
                        false,
                        false,
                        true,
                        &mut roots,
                        &mut children_by_parent,
                        &mut locate_index,
                    );
                    push_group(
                        "pinned".to_string(),
                        NavGroupKind::Pinned,
                        "Pinned".to_string(),
                        false,
                        count,
                        waiting,
                        unread,
                        None,
                        None,
                        None,
                        None,
                        None,
                        Some(input.can_manage_workspace && input.sections_loaded),
                        roots,
                    );
                }
                for sec in ordered_sections {
                    let sec_items = with_followers(
                        &followers,
                        sort_pinned_entries(
                            buckets.remove(&Some(sec.id.as_str())).unwrap_or_default(),
                        ),
                    );
                    let gkey = format!("pinSection:{}", sec.id);
                    let mut roots = Vec::new();
                    let (count, waiting, unread) = materialize_group_tree(
                        &sec_items,
                        &gkey,
                        &sec.name,
                        false,
                        false,
                        true,
                        &mut roots,
                        &mut children_by_parent,
                        &mut locate_index,
                    );
                    push_group(
                        gkey,
                        NavGroupKind::PinSection,
                        sec.name.clone(),
                        false,
                        count,
                        waiting,
                        unread,
                        None,
                        None,
                        None,
                        Some(sec.id.clone()),
                        Some(sec.order_key.clone()),
                        Some(input.can_manage_workspace && input.sections_loaded),
                        roots,
                    );
                }

                let mut focus_raw = Vec::new();
                let mut later_raw = Vec::new();
                let mut settled_raw = Vec::new();
                for s in &sv_inputs {
                    if pinned_ids.contains(s.id.as_str()) {
                        continue;
                    }
                    let Some(p) = placements.get(s.id.as_str()) else {
                        continue;
                    };
                    match p.tier {
                        RawTier::Focus => focus_raw.push(s),
                        RawTier::Later => later_raw.push(s),
                        RawTier::Settled => settled_raw.push(s),
                    }
                }
                focus_raw.sort_by(|a, b| {
                    let ka = placements.get(a.id.as_str()).and_then(|p| p.order_key);
                    let kb = placements.get(b.id.as_str()).and_then(|p| p.order_key);
                    compare_manual_order((ka, &a.id), (kb, &b.id))
                });
                later_raw.sort_by(|a, b| {
                    let ua = placements
                        .get(a.id.as_str())
                        .and_then(|p| p.owner.snoozed_until)
                        .unwrap_or(f64::MAX);
                    let ub = placements
                        .get(b.id.as_str())
                        .and_then(|p| p.owner.snoozed_until)
                        .unwrap_or(f64::MAX);
                    ua.total_cmp(&ub).then_with(|| a.id.cmp(&b.id))
                });

                let mut focus_roots = Vec::new();
                let (fc, fw, fu) = materialize_group_tree(
                    &focus_raw,
                    "focus",
                    "Focus",
                    false,
                    true,
                    false,
                    &mut focus_roots,
                    &mut children_by_parent,
                    &mut locate_index,
                );
                push_group(
                    "focus".to_string(),
                    NavGroupKind::Focus,
                    "Focus".to_string(),
                    is_status_tier_collapsed_by_default("focus"),
                    fc,
                    fw,
                    fu,
                    None,
                    None,
                    None,
                    None,
                    None,
                    Some(input.can_manage_workspace),
                    focus_roots,
                );

                let mut later_roots = Vec::new();
                let (lc, lw, lu) = materialize_group_tree(
                    &later_raw,
                    "later",
                    "Later",
                    true,
                    false,
                    false,
                    &mut later_roots,
                    &mut children_by_parent,
                    &mut locate_index,
                );
                push_group(
                    "later".to_string(),
                    NavGroupKind::Later,
                    "Later".to_string(),
                    is_status_tier_collapsed_by_default("later"),
                    lc,
                    lw,
                    lu,
                    None,
                    None,
                    None,
                    None,
                    None,
                    Some(input.can_manage_workspace),
                    later_roots,
                );

                let mut settled_roots = Vec::new();
                let (sc, sw, su) = materialize_settled_group(
                    &settled_raw,
                    &mut settled_roots,
                    &mut children_by_parent,
                    &mut locate_index,
                );
                push_group(
                    "settled".to_string(),
                    NavGroupKind::Settled,
                    "Settled".to_string(),
                    is_status_tier_collapsed_by_default("settled"),
                    sc,
                    sw,
                    su,
                    None,
                    None,
                    None,
                    None,
                    None,
                    Some(input.can_manage_workspace),
                    settled_roots,
                );
            }
            NavigationGroupBy::Recent => {
                let mut ordered: Vec<&StatusViewSessionInput> = sv_inputs.iter().collect();
                ordered.sort_by(|a, b| {
                    sv_row_activity(b, now_ms)
                        .total_cmp(&sv_row_activity(a, now_ms))
                        .then_with(|| a.id.cmp(&b.id))
                });
                let mut roots = Vec::new();
                let (count, waiting, unread) = materialize_group_tree(
                    &ordered,
                    "recent",
                    "Recent",
                    false,
                    false,
                    false,
                    &mut roots,
                    &mut children_by_parent,
                    &mut locate_index,
                );
                push_group(
                    "recent".to_string(),
                    NavGroupKind::Recent,
                    "Recent".to_string(),
                    false,
                    count,
                    waiting,
                    unread,
                    None,
                    None,
                    None,
                    None,
                    None,
                    Some(false),
                    roots,
                );
            }
            NavigationGroupBy::Project => {
                struct ProjectBucket<'a> {
                    key: String,
                    kind: NavGroupKind,
                    label: String,
                    machine_id: Option<String>,
                    local_project_id: Option<String>,
                    repo_full_name: Option<String>,
                    machine_priority: u8,
                    max_activity: f64,
                    items: Vec<&'a StatusViewSessionInput>,
                }
                let mut buckets: HashMap<String, ProjectBucket<'_>> = HashMap::new();
                let mut later_raw = Vec::new();
                let mut settled_raw = Vec::new();
                for s in &sv_inputs {
                    let tier = placements
                        .get(s.id.as_str())
                        .map_or(RawTier::Focus, |p| p.tier);
                    match tier {
                        RawTier::Later => {
                            later_raw.push(s);
                            continue;
                        }
                        RawTier::Settled => {
                            settled_raw.push(s);
                            continue;
                        }
                        RawTier::Focus => {}
                    }
                    let Some(meta) = meta_by_id.get(s.id.as_str()) else {
                        continue;
                    };
                    let act = sv_row_activity(s, now_ms);
                    let (key, kind, label, mid, lpid, repo, mprio) =
                        if let Some(ref repo) = meta.repo_full_name {
                            (
                                format!("repo:{repo}"),
                                NavGroupKind::Repo,
                                repo.clone(),
                                None,
                                None,
                                Some(repo.clone()),
                                0,
                            )
                        } else if meta.project_group
                            && let Some(ref pid) = meta.local_project_id
                        {
                            (
                                format!("projectGroup:{pid}"),
                                NavGroupKind::ProjectGroup,
                                meta.project_name.clone().unwrap_or_else(|| pid.clone()),
                                None,
                                Some(pid.clone()),
                                None,
                                0,
                            )
                        } else if let Some(ref pid) = meta.local_project_id {
                            let prio = machine_sort_priority(input.machines.get(&meta.machine_id));
                            (
                                format!("localProject:{}:{pid}", meta.machine_id),
                                NavGroupKind::LocalProject,
                                meta.project_name.clone().unwrap_or_else(|| pid.clone()),
                                Some(meta.machine_id.clone()),
                                Some(pid.clone()),
                                None,
                                prio,
                            )
                        } else {
                            (
                                "chats".to_string(),
                                NavGroupKind::Chats,
                                "Chats".to_string(),
                                None,
                                None,
                                None,
                                3,
                            )
                        };
                    let bucket = buckets.entry(key.clone()).or_insert_with(|| ProjectBucket {
                        key,
                        kind,
                        label,
                        machine_id: mid,
                        local_project_id: lpid,
                        repo_full_name: repo,
                        machine_priority: mprio,
                        max_activity: act,
                        items: Vec::new(),
                    });
                    if act > bucket.max_activity {
                        bucket.max_activity = act;
                    }
                    bucket.items.push(s);
                }

                let mut ordered_buckets: Vec<ProjectBucket<'_>> = buckets.into_values().collect();
                ordered_buckets.sort_by(|a, b| {
                    let a_chats = u8::from(a.kind == NavGroupKind::Chats);
                    let b_chats = u8::from(b.kind == NavGroupKind::Chats);
                    a_chats
                        .cmp(&b_chats)
                        .then_with(|| a.machine_priority.cmp(&b.machine_priority))
                        .then_with(|| b.max_activity.total_cmp(&a.max_activity))
                        .then_with(|| a.key.cmp(&b.key))
                });
                for mut bucket in ordered_buckets {
                    bucket.items.sort_by(|a, b| {
                        sv_row_activity(b, now_ms)
                            .total_cmp(&sv_row_activity(a, now_ms))
                            .then_with(|| a.id.cmp(&b.id))
                    });
                    let mut roots = Vec::new();
                    let (count, waiting, unread) = materialize_group_tree(
                        &bucket.items,
                        &bucket.key,
                        &bucket.label,
                        false,
                        false,
                        false,
                        &mut roots,
                        &mut children_by_parent,
                        &mut locate_index,
                    );
                    push_group(
                        bucket.key,
                        bucket.kind,
                        bucket.label,
                        false,
                        count,
                        waiting,
                        unread,
                        bucket.machine_id,
                        bucket.local_project_id,
                        bucket.repo_full_name,
                        None,
                        None,
                        Some(false),
                        roots,
                    );
                }
                if !later_raw.is_empty() {
                    later_raw.sort_by(|a, b| {
                        let ua = placements
                            .get(a.id.as_str())
                            .and_then(|p| p.owner.snoozed_until)
                            .unwrap_or(f64::MAX);
                        let ub = placements
                            .get(b.id.as_str())
                            .and_then(|p| p.owner.snoozed_until)
                            .unwrap_or(f64::MAX);
                        ua.total_cmp(&ub).then_with(|| a.id.cmp(&b.id))
                    });
                    let mut roots = Vec::new();
                    let (c, w, u) = materialize_group_tree(
                        &later_raw,
                        "later",
                        "Later",
                        true,
                        false,
                        false,
                        &mut roots,
                        &mut children_by_parent,
                        &mut locate_index,
                    );
                    push_group(
                        "later".to_string(),
                        NavGroupKind::Later,
                        "Later".to_string(),
                        true,
                        c,
                        w,
                        u,
                        None,
                        None,
                        None,
                        None,
                        None,
                        Some(input.can_manage_workspace),
                        roots,
                    );
                }
                if !settled_raw.is_empty() {
                    let mut roots = Vec::new();
                    let (c, w, u) = materialize_settled_group(
                        &settled_raw,
                        &mut roots,
                        &mut children_by_parent,
                        &mut locate_index,
                    );
                    push_group(
                        "settled".to_string(),
                        NavGroupKind::Settled,
                        "Settled".to_string(),
                        true,
                        c,
                        w,
                        u,
                        None,
                        None,
                        None,
                        None,
                        None,
                        Some(input.can_manage_workspace),
                        roots,
                    );
                }
            }
            NavigationGroupBy::LocalTime => {
                let now_date = zone.local_date(input.now_ms).unwrap_or(NaiveDate::MIN);
                let mut buckets: HashMap<String, (String, Vec<&StatusViewSessionInput>)> =
                    HashMap::new();
                let mut later_raw = Vec::new();
                let mut settled_raw = Vec::new();
                for s in &sv_inputs {
                    let tier = placements
                        .get(s.id.as_str())
                        .map_or(RawTier::Focus, |p| p.tier);
                    match tier {
                        RawTier::Later => {
                            later_raw.push(s);
                            continue;
                        }
                        RawTier::Settled => {
                            settled_raw.push(s);
                            continue;
                        }
                        RawTier::Focus => {}
                    }
                    let ts = sv_row_activity(s, now_ms) as u64;
                    let (key, label) = local_time_bucket(ts, now_date, zone);
                    buckets
                        .entry(key)
                        .or_insert_with(|| (label, Vec::new()))
                        .1
                        .push(s);
                }
                let mut keys: Vec<String> = buckets.keys().cloned().collect();
                keys.sort_by(|a, b| date_bucket_rank(a).cmp(&date_bucket_rank(b)));
                for key in keys {
                    let Some((label, mut items)) = buckets.remove(&key) else {
                        continue;
                    };
                    items.sort_by(|a, b| {
                        sv_row_activity(b, now_ms)
                            .total_cmp(&sv_row_activity(a, now_ms))
                            .then_with(|| a.id.cmp(&b.id))
                    });
                    let mut roots = Vec::new();
                    let (count, waiting, unread) = materialize_group_tree(
                        &items,
                        &key,
                        &label,
                        false,
                        false,
                        false,
                        &mut roots,
                        &mut children_by_parent,
                        &mut locate_index,
                    );
                    push_group(
                        key,
                        NavGroupKind::LocalTime,
                        label,
                        false,
                        count,
                        waiting,
                        unread,
                        None,
                        None,
                        None,
                        None,
                        None,
                        Some(false),
                        roots,
                    );
                }
                if !later_raw.is_empty() {
                    later_raw.sort_by(|a, b| {
                        let ua = placements
                            .get(a.id.as_str())
                            .and_then(|p| p.owner.snoozed_until)
                            .unwrap_or(f64::MAX);
                        let ub = placements
                            .get(b.id.as_str())
                            .and_then(|p| p.owner.snoozed_until)
                            .unwrap_or(f64::MAX);
                        ua.total_cmp(&ub).then_with(|| a.id.cmp(&b.id))
                    });
                    let mut roots = Vec::new();
                    let (c, w, u) = materialize_group_tree(
                        &later_raw,
                        "later",
                        "Later",
                        true,
                        false,
                        false,
                        &mut roots,
                        &mut children_by_parent,
                        &mut locate_index,
                    );
                    push_group(
                        "later".to_string(),
                        NavGroupKind::Later,
                        "Later".to_string(),
                        true,
                        c,
                        w,
                        u,
                        None,
                        None,
                        None,
                        None,
                        None,
                        Some(input.can_manage_workspace),
                        roots,
                    );
                }
                if !settled_raw.is_empty() {
                    let mut roots = Vec::new();
                    let (c, w, u) = materialize_settled_group(
                        &settled_raw,
                        &mut roots,
                        &mut children_by_parent,
                        &mut locate_index,
                    );
                    push_group(
                        "settled".to_string(),
                        NavGroupKind::Settled,
                        "Settled".to_string(),
                        true,
                        c,
                        w,
                        u,
                        None,
                        None,
                        None,
                        None,
                        None,
                        Some(input.can_manage_workspace),
                        roots,
                    );
                }
            }
        }

        let mut group_index = HashMap::with_capacity(groups.len());
        for (idx, g) in groups.iter().enumerate() {
            group_index.insert(g.item.key.clone(), idx);
        }
        let layout_hash = compute_layout_hash(&groups, &roots_by_group, &children_by_parent);
        let mut proj = Self {
            layout_hash,
            layout_revision: layout_hash,
            groups,
            group_index,
            roots_by_group,
            children_by_parent,
            locate_index,
        };
        proj.stamp_layout_revision();
        proj
    }
}

#[cfg(test)]
#[path = "navigation_tests.rs"]
mod tests;
