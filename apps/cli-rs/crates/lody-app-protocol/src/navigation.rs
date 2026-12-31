#![forbid(unsafe_code)]
#![cfg_attr(
    not(test),
    deny(
        clippy::panic,
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::unreachable,
        clippy::indexing_slicing,
        clippy::panic_in_result_fn,
        clippy::exit,
        clippy::mem_forget
    )
)]

//! Canonical `Query::Navigation` wire types shared across Desktop, Wasm, and mobile.
//!
//! Kept `#![no_std]` + `alloc` compatible and strictly aligned 1-to-1 with
//! `packages/components/src/hooks/use-navigation-view.ts` and
//! `specs/rust-app-server-views.md` §6.3.

extern crate alloc;

use alloc::string::String;
use alloc::vec::Vec;
use serde::{Deserialize, Serialize};

use crate::next::Error;

/// Hard ceiling matching `specs/rust-app-server-views.md` page bounds.
pub const NAVIGATION_MAX_PAGE_LIMIT: u16 = 128;
/// Default page limit when callers do not tighten the window.
pub const NAVIGATION_DEFAULT_PAGE_LIMIT: u16 = 50;
/// Maximum elements permitted in each set filter (`owners`, `machines`, `projects`).
pub const NAVIGATION_MAX_FILTER_COUNT: usize = 64;
/// Maximum UTF-8 bytes for an entity/filter identifier.
pub const NAVIGATION_MAX_ID_BYTES: usize = 256;
/// Maximum UTF-8 bytes for a group key, parent id, or session locator id.
pub const NAVIGATION_MAX_KEY_BYTES: usize = 512;
/// Maximum UTF-8 bytes for a search query string.
pub const NAVIGATION_MAX_SEARCH_BYTES: usize = 512;
/// Maximum UTF-8 bytes for an IANA time-zone or offset identifier.
pub const NAVIGATION_MAX_ZONE_BYTES: usize = 64;

/// Canonical `Query::Navigation` scope.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NavigationScope {
    Mine,
    Team,
}

/// Canonical `Query::Navigation` grouping mode.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NavigationGroupBy {
    Status,
    Recent,
    Project,
    LocalTime,
}

/// Canonical `Query::Navigation` archive sort order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ArchiveSort {
    UpdatedDesc,
    UpdatedAsc,
    TitleAsc,
}

/// Canonical `Query::Navigation` list selector.
///
/// For `owners`, `machines`, and `projects`, omission (`None`) imposes no
/// restriction, while an explicit empty array (`Some([])`) matches nothing per
/// `specs/rust-app-server-views.md` §3.1.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum NavigationList {
    Active {
        scope: NavigationScope,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        owners: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        machines: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        projects: Option<Vec<String>>,
        group_by: NavigationGroupBy,
        zone: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        search: Option<String>,
    },
    Archive {
        scope: NavigationScope,
        project_group: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        search: Option<String>,
        sort: ArchiveSort,
    },
}

/// Canonical `Query::Navigation` part selector.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum NavigationPart {
    // Empty struct variant so `deny_unknown_fields` rejects extra keys on `{"kind":"groups",...}`.
    Groups {},
    Roots {
        group: String,
        layout: u64,
    },
    Children {
        parent: String,
        layout: u64,
    },
    Locate {
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        layout: Option<u64>,
    },
}

/// Canonical navigation group kind matching TS `NavGroupKind`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NavGroupKind {
    Pinned,
    PinSection,
    Focus,
    Later,
    Settled,
    Recent,
    LocalProject,
    ProjectGroup,
    Repo,
    Chats,
    LocalTime,
    Archive,
}

/// Whether a projected count is exact or a lower bound.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NavCountKind {
    Exact,
    AtLeast,
}

/// Matches TS `SidebarRowKind` (`'github' | 'gitlab' | 'local' | 'chat'`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NavSidebarItemKind {
    Github,
    Gitlab,
    Local,
    Chat,
}

/// Matches TS `GitHostKind` (`'github' | 'gitlab'`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NavGitHostKind {
    Github,
    Gitlab,
}

/// Matches TS `SessionHistoryBackendKind` (`'loro' | 'roost'`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NavHistoryBackend {
    Loro,
    Roost,
}

/// Matches TS `PrDisplayStatus` (`'open' | 'closed' | 'merged' | 'draft' | 'queued'`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NavPrStatus {
    Open,
    Closed,
    Merged,
    Draft,
    Queued,
}

/// Matches TS `SessionPullRequestCiState` (`'s' | 'f' | 'p' | 'e' | 'x'`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum NavPrCiState {
    #[serde(rename = "s")]
    Success,
    #[serde(rename = "f")]
    Failure,
    #[serde(rename = "p")]
    Pending,
    #[serde(rename = "e")]
    Error,
    #[serde(rename = "x")]
    Expected,
}

/// Matches TS `SessionPullRequestReadiness` (`'y' | 'n'`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum NavPrReadiness {
    #[serde(rename = "y")]
    Ready,
    #[serde(rename = "n")]
    NotReady,
}

/// Matches TS `NavTabSummary`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavTabSummary {
    pub count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting_permission_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed_turn_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unread_count: Option<u32>,
}

/// Matches TS `NavFoldedActivity`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavFoldedActivity {
    pub failed: u32,
    pub waiting: u32,
    pub working: u32,
    pub sending: u32,
    pub failed_turn: u32,
    pub unread: u32,
}

/// Matches TS `NavPrSummary`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavPrSummary {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<NavPrStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ci_state: Option<NavPrCiState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub readiness: Option<NavPrReadiness>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

/// Matches TS `NavDiffStats`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavDiffStats {
    pub added_lines: u64,
    pub deleted_lines: u64,
}

/// Matches TS `NavOwner`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavOwner {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
}

/// Wire-serializable subset of TS `LocalProjectHistoryProvider`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavExternalHistoryProvider {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_config_id: Option<String>,
    pub cli_type: String,
    pub agent_type: String,
}

/// Matches TS `SessionSharingState.visibility`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NavSharingVisibility {
    Unknown,
    Private,
    Team,
}

/// Matches TS `SessionSharingState.access`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NavSharingAccess {
    Private,
    Read,
    Edit,
}

/// Matches TS `SessionSharingPrivateReason`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum NavSharingPrivateReason {
    Machine,
    Project,
    MachineAndProject,
    MachineNotRegistered,
}

/// Wire-serializable subset of TS `SessionSharingState`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavSharingState {
    pub visibility: NavSharingVisibility,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access: Option<NavSharingAccess>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_user_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub private_reason: Option<NavSharingPrivateReason>,
    pub can_manage: bool,
    pub machine_id: Option<String>,
    pub local_project_id: Option<String>,
    pub machine_name: Option<String>,
    pub project_name: Option<String>,
}

/// Matches TS `NavGroupRow` 1-to-1.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavGroupDetail {
    pub key: String,
    pub kind: NavGroupKind,
    pub label: String,
    pub count: u32,
    pub count_kind: NavCountKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collapsed_by_default: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_full_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin_section_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_waiting_permission: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_unread: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub can_manage: Option<bool>,
}

/// Matches TS `NavSessionRow` 1-to-1.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavSessionDetail {
    pub id: String,
    pub kind: NavSidebarItemKind,
    pub title: String,
    pub group_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub section_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_full_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_provider: Option<NavGitHostKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_backend: Option<NavHistoryBackend>,
    pub latest_message_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opened_by_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opener_root_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opened_by_row_session_id: Option<String>,
    pub has_children: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_count_kind: Option<NavCountKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_pinned: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub follows_parent: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder_for_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder_parent_row_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snoozed_until: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settled_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focus_restored_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_read_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_working: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_unread_messages: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_offline: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_waiting_permission: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_failed_turn: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_stalled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub woken: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idle: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_summary: Option<NavTabSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folded_activity: Option<NavFoldedActivity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr: Option<NavPrSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff_stats: Option<NavDiffStats>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<NavOwner>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_worktree: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_history_provider: Option<NavExternalHistoryProvider>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sharing: Option<NavSharingState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_group: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub can_manage: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub can_prefer: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_only: Option<bool>,
}

/// Matches TS `NavLocateRow` 1-to-1.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavLocateDetail {
    pub session_id: String,
    pub group_key: String,
    pub parent_id: Option<String>,
    pub layout_revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_placeholder: Option<bool>,
}

fn validate_non_empty_bounded(value: &str, max_bytes: usize) -> Result<(), Error> {
    if value.trim().is_empty()
        || value.len() > max_bytes
        || value.chars().any(char::is_control)
    {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn validate_filter_set(values: Option<&[String]>) -> Result<(), Error> {
    let Some(values) = values else {
        return Ok(());
    };
    if values.len() > NAVIGATION_MAX_FILTER_COUNT {
        return Err(Error::InvalidRequest);
    }
    for value in values {
        validate_non_empty_bounded(value, NAVIGATION_MAX_ID_BYTES)?;
    }
    Ok(())
}

fn validate_search(search: Option<&str>) -> Result<(), Error> {
    let Some(search) = search else {
        return Ok(());
    };
    if search.len() > NAVIGATION_MAX_SEARCH_BYTES || search.chars().any(char::is_control) {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn validate_zone(zone: &str) -> Result<(), Error> {
    validate_non_empty_bounded(zone, NAVIGATION_MAX_ZONE_BYTES)?;
    if zone.trim() != zone
        || !zone
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'/' | b'+' | b'-' | b':'))
    {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

impl NavigationList {
    /// Validate filter counts, string bounds, search, and time-zone syntax.
    pub fn validate(&self) -> Result<(), Error> {
        match self {
            Self::Active {
                owners,
                machines,
                projects,
                zone,
                search,
                ..
            } => {
                validate_filter_set(owners.as_deref())?;
                validate_filter_set(machines.as_deref())?;
                validate_filter_set(projects.as_deref())?;
                validate_zone(zone)?;
                validate_search(search.as_deref())
            }
            Self::Archive {
                project_group,
                search,
                ..
            } => {
                if project_group.len() > NAVIGATION_MAX_KEY_BYTES
                    || project_group.chars().any(char::is_control)
                {
                    return Err(Error::InvalidRequest);
                }
                validate_search(search.as_deref())
            }
        }
    }
}

impl NavigationPart {
    /// Validate group, parent, and session identifiers.
    pub fn validate(&self) -> Result<(), Error> {
        match self {
            Self::Groups {} => Ok(()),
            Self::Roots { group, .. } => {
                validate_non_empty_bounded(group, NAVIGATION_MAX_KEY_BYTES)
            }
            Self::Children { parent, .. } => {
                validate_non_empty_bounded(parent, NAVIGATION_MAX_KEY_BYTES)
            }
            Self::Locate { session_id, .. } => {
                validate_non_empty_bounded(session_id, NAVIGATION_MAX_KEY_BYTES)
            }
        }
    }
}
