#![forbid(unsafe_code)]

//! Pure deterministic Auto Delivery state machine, wire-compatible with
//! `apps/cli/src/automations/policies/delivery.ts`.
//!
//! # Invariants (not fully expressible in Rust types)
//! - **TS↔Rust wire parity:** `DeliveryProgress`, `DeliveryLastStep`, `DeliveryStatus`,
//!   `delivery_checkpoint_id`, and `pull_request_checkpoint_id` share SQLite rows and Loro
//!   `SessionMeta.autoDelivery` with TS. Keep serde field names and enum encodings identical.
//! - **Merge-queue failure precedence:** A failed check (`checks == Failed` or
//!   `merge_queue_failure.is_some()`) overrides `mergeability == Queued` so in-queue failures
//!   trigger `FixCi` instead of waiting, and invalidates any pending `Merge` guard.
//! - **Repair before merge_failed:** `decide_delivery` evaluates `ResolveConflicts` and `FixCi`
//!   before `attempts.merge_heads.contains(&head)` so a merge-queue failure on a head that
//!   already requested `Merge` triggers repair instead of stalling with `merge_failed`.

use crate::automation::automation_identity;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub const DELIVERY_EVENT_TYPE: &str = "session.delivery.step";
pub const DELIVERY_EVENT_SOURCE: &str = "lody/auto-delivery";

const DELIVERY_ATTEMPT_LIMIT: usize = 3;
const DELIVERY_PR_CREATION_GRACE_MS: i64 = 10 * 60_000;
const DELIVERY_CI_REPORT_GRACE_MS: i64 = 60_000;
const DELIVERY_TRANSIENT_BLOCK_GRACE_MS: i64 = 60_000;

const AUTO_DELIVERY_ORIGIN_PROMPT: &str =
    "(Sent by **Auto delivery** in Lody, which the user turned on for this pull request.)";
const AUTO_DELIVERY_ORIGIN_MR_PROMPT: &str =
    "(Sent by **Auto delivery** in Lody, which the user turned on for this merge request.)";
const GH_AUTH_FACT: &str = "`gh` uses the GitHub login saved on this machine, which sandboxed commands usually cannot read.";
const PR_BRANCH_UPKEEP_PROMPT: &str = "After the PR exists, commit and push your changes to the PR branch at the end of every turn in this conversation.";
const MR_BRANCH_UPKEEP_PROMPT: &str = "After the MR exists, commit and push your changes to the MR branch at the end of every turn in this conversation.";
const PROJECT_GROUP_PR_SCOPE_SUFFIX: &str = "This conversation is a Project group: its directory is not a Git repository, and its member repositories are listed in this conversation. The request applies to each member repository with changes or unpublished commits.";
const PROJECT_GROUP_TARGET_PR_SCOPE_SUFFIX: &str = "This conversation is a Project group: its directory is not a Git repository, and its member repositories are listed in this conversation. This request applies only to the repository for the named request above.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrProvider {
    Github,
    Gitlab,
    Other,
}

impl PrProvider {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "github" => Some(Self::Github),
            "gitlab" => Some(Self::Gitlab),
            "other" => Some(Self::Other),
            _ => None,
        }
    }

    pub fn infer_from_url(url: &str) -> Self {
        let lower = url.to_ascii_lowercase();
        if lower.contains("github.com") {
            Self::Github
        } else if lower.contains("gitlab") || lower.contains("/-/merge_requests/") {
            Self::Gitlab
        } else {
            Self::Other
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Github => "github",
            Self::Gitlab => "gitlab",
            Self::Other => "other",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrStatus {
    Draft,
    Open,
    Closed,
    Merged,
}

impl PrStatus {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "draft" => Some(Self::Draft),
            "open" => Some(Self::Open),
            "closed" => Some(Self::Closed),
            "merged" => Some(Self::Merged),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Draft => "draft",
            Self::Open => "open",
            Self::Closed => "closed",
            Self::Merged => "merged",
        }
    }

    pub const fn is_unfinished(self) -> bool {
        matches!(self, Self::Draft | Self::Open)
    }

    pub const fn is_terminal(self) -> bool {
        matches!(self, Self::Closed | Self::Merged)
    }

    pub const fn lifecycle_rank(self) -> u8 {
        match self {
            Self::Draft => 0,
            Self::Open => 1,
            Self::Closed => 2,
            Self::Merged => 3,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrCheckStatus {
    Passed,
    Failed,
    Pending,
    None,
}

impl PrCheckStatus {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "passed" => Some(Self::Passed),
            "failed" => Some(Self::Failed),
            "pending" => Some(Self::Pending),
            "none" => Some(Self::None),
            _ => None,
        }
    }

    /// Maps compact GitHub CI state codes (`"s"|"f"|"e"|"p"|"x"`) shared with TS `pr-poller`.
    pub fn from_compact_ci_state(ci_state: Option<&str>) -> Self {
        match ci_state {
            Some("s") => Self::Passed,
            Some("f" | "e") => Self::Failed,
            Some("p" | "x") => Self::Pending,
            _ => Self::None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Passed => "passed",
            Self::Failed => "failed",
            Self::Pending => "pending",
            Self::None => "none",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrMergeability {
    Clean,
    Conflicts,
    Behind,
    Blocked,
    Queued,
    Unknown,
}

impl PrMergeability {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "clean" => Some(Self::Clean),
            "conflicts" => Some(Self::Conflicts),
            "behind" => Some(Self::Behind),
            "blocked" => Some(Self::Blocked),
            "queued" => Some(Self::Queued),
            "unknown" => Some(Self::Unknown),
            _ => None,
        }
    }

    /// Maps compact GitHub merge state codes (`"c"|"u"|"d"|"h"|"b"|"q"`) shared with TS `pr-poller`.
    /// Conflicts (`"d"`) always take precedence over `queued_for_merge`.
    pub fn from_compact_merge_state(queued_for_merge: bool, merge_state: Option<&str>) -> Self {
        if merge_state == Some("d") {
            return Self::Conflicts;
        }
        if queued_for_merge {
            return Self::Queued;
        }
        match merge_state {
            Some("c" | "u") => Self::Clean,
            Some("h") => Self::Behind,
            Some("b") => Self::Blocked,
            Some("q") => Self::Queued,
            _ => Self::Unknown,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Clean => "clean",
            Self::Conflicts => "conflicts",
            Self::Behind => "behind",
            Self::Blocked => "blocked",
            Self::Queued => "queued",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryStepKind {
    CreatePr,
    MarkReady,
    FixCi,
    ResolveConflicts,
    Merge,
}

impl DeliveryStepKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CreatePr => "create_pr",
            Self::MarkReady => "mark_ready",
            Self::FixCi => "fix_ci",
            Self::ResolveConflicts => "resolve_conflicts",
            Self::Merge => "merge",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryState {
    Pr,
    Ci,
    Fix,
    Conflict,
    Merge,
    Ready,
    Merged,
    Stalled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryStatus {
    pub state: DeliveryState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_total: Option<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryGuardNoReason {
    OptionDisabled,
    PrChanged,
    StepReplaced,
}

impl DeliveryGuardNoReason {
    pub const fn as_guard_wire_str(self) -> &'static str {
        match self {
            Self::OptionDisabled => "guard:delivery_option_disabled",
            Self::PrChanged => "guard:delivery_pr_changed",
            Self::StepReplaced => "guard:delivery_step_replaced",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryGuardUnknownReason {
    PrUnobserved,
    CiPending,
}

impl DeliveryGuardUnknownReason {
    pub const fn as_guard_wire_str(self) -> &'static str {
        match self {
            Self::PrUnobserved => "guard:delivery_pr_unobserved",
            Self::CiPending => "guard:delivery_ci_pending",
        }
    }
}

/// Legacy wire reason persisted by older daemons before local workspace state stopped blocking delivery.
pub const DELIVERY_LEGACY_WORKSPACE_UNPUSHED_GUARD_REASON: &str =
    "guard:delivery_workspace_unpushed";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryGuardOutcome {
    Current,
    Superseded(DeliveryGuardNoReason),
    Retry(DeliveryGuardUnknownReason),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoDeliverOptions {
    #[serde(default = "default_true")]
    pub fix_ci: bool,
    #[serde(default = "default_true")]
    pub resolve_conflicts: bool,
    #[serde(default = "default_true")]
    pub merge: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_urls: Option<Vec<String>>,
}

fn default_true() -> bool {
    true
}

impl Default for AutoDeliverOptions {
    fn default() -> Self {
        Self {
            fix_ci: true,
            resolve_conflicts: true,
            merge: true,
            merge_method: None,
            pr_urls: None,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnreportedCi {
    pub head: String,
    pub since: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryPrAttempts {
    #[serde(default)]
    pub fix_heads: Vec<String>,
    #[serde(default)]
    pub conflict_heads: Vec<String>,
    #[serde(default)]
    pub merge_heads: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ready_requested: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unreported_ci: Option<UnreportedCi>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestMergeQueueFailure {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestSnapshot {
    pub provider: PrProvider,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_full_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number: Option<u64>,
    pub status: PrStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,
    pub checks: PrCheckStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_checks: Option<PrCheckStatus>,
    pub mergeability: PrMergeability,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_queue_failure: Option<PullRequestMergeQueueFailure>,
    pub observed_at: i64,
}

impl PullRequestSnapshot {
    pub fn has_failed_checks(&self) -> bool {
        self.checks == PrCheckStatus::Failed || self.merge_queue_failure.is_some()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryLastStep {
    pub event_id: String,
    pub step: DeliveryStepKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_since: Option<i64>,
    /// Legacy workspace-pending timestamp persisted before local workspace state stopped blocking delivery.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_pending_at: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryProgress {
    pub epoch: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retune_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_urls: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_attempts: Option<HashMap<String, DeliveryPrAttempts>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub create_requested: Option<bool>,
    #[serde(default)]
    pub fix_heads: Vec<String>,
    #[serde(default)]
    pub conflict_heads: Vec<String>,
    #[serde(default)]
    pub merge_heads: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unreported_ci: Option<UnreportedCi>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_step: Option<DeliveryLastStep>,
}

impl DeliveryProgress {
    pub fn new(epoch: i64) -> Self {
        Self {
            epoch,
            ..Default::default()
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeliveryStepDecision {
    CreatePr,
    MarkReady {
        pr: PullRequestSnapshot,
    },
    FixCi {
        attempt: usize,
        pr: PullRequestSnapshot,
    },
    ResolveConflicts {
        attempt: usize,
        pr: PullRequestSnapshot,
    },
    Merge {
        pr: PullRequestSnapshot,
    },
}

impl DeliveryStepDecision {
    pub const fn kind(&self) -> DeliveryStepKind {
        match self {
            Self::CreatePr => DeliveryStepKind::CreatePr,
            Self::MarkReady { .. } => DeliveryStepKind::MarkReady,
            Self::FixCi { .. } => DeliveryStepKind::FixCi,
            Self::ResolveConflicts { .. } => DeliveryStepKind::ResolveConflicts,
            Self::Merge { .. } => DeliveryStepKind::Merge,
        }
    }

    pub fn pr(&self) -> Option<&PullRequestSnapshot> {
        match self {
            Self::CreatePr => None,
            Self::MarkReady { pr }
            | Self::FixCi { pr, .. }
            | Self::ResolveConflicts { pr, .. }
            | Self::Merge { pr } => Some(pr),
        }
    }

    pub fn attempt(&self) -> Option<usize> {
        match self {
            Self::FixCi { attempt, .. } | Self::ResolveConflicts { attempt, .. } => Some(*attempt),
            _ => None,
        }
    }

    pub fn to_last_step(&self, event_id: String, options: &AutoDeliverOptions) -> DeliveryLastStep {
        match self {
            Self::CreatePr => DeliveryLastStep {
                event_id,
                step: DeliveryStepKind::CreatePr,
                pr_url: None,
                head_sha: None,
                attempt: None,
                attempt_key: None,
                merge_method: None,
                blocked_since: None,
                workspace_pending_at: None,
            },
            Self::MarkReady { pr } => DeliveryLastStep {
                event_id,
                step: DeliveryStepKind::MarkReady,
                pr_url: Some(pr.url.clone()),
                head_sha: None,
                attempt: None,
                attempt_key: None,
                merge_method: None,
                blocked_since: None,
                workspace_pending_at: None,
            },
            Self::FixCi { attempt, pr } => {
                let attempt_key = pr.head_sha.as_deref().and_then(|head| {
                    let key = fix_attempt_key(head, pr.merge_queue_failure.as_ref());
                    (key != head).then_some(key)
                });
                DeliveryLastStep {
                    event_id,
                    step: DeliveryStepKind::FixCi,
                    pr_url: Some(pr.url.clone()),
                    head_sha: pr.head_sha.clone(),
                    attempt: Some(*attempt),
                    attempt_key,
                    merge_method: None,
                    blocked_since: None,
                    workspace_pending_at: None,
                }
            }
            Self::ResolveConflicts { attempt, pr } => DeliveryLastStep {
                event_id,
                step: DeliveryStepKind::ResolveConflicts,
                pr_url: Some(pr.url.clone()),
                head_sha: pr.head_sha.clone(),
                attempt: Some(*attempt),
                attempt_key: None,
                merge_method: None,
                blocked_since: None,
                workspace_pending_at: None,
            },
            Self::Merge { pr } => DeliveryLastStep {
                event_id,
                step: DeliveryStepKind::Merge,
                pr_url: Some(pr.url.clone()),
                head_sha: pr.head_sha.clone(),
                attempt: None,
                attempt_key: None,
                merge_method: Some(
                    options
                        .merge_method
                        .clone()
                        .unwrap_or_else(|| "auto".to_string()),
                ),
                blocked_since: None,
                workspace_pending_at: None,
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StepOutcome {
    Outstanding,
    Stopped,
    Blocked {
        reason: Option<String>,
        transient: bool,
    },
    Failed,
    Superseded,
    Settled {
        at: i64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeliveryDecision {
    pub status: DeliveryStatus,
    pub progress: DeliveryProgress,
    pub step: Option<DeliveryStepDecision>,
    pub finished: bool,
}

pub fn delivery_checkpoint_id(session_id: &str) -> String {
    automation_identity(&["auto-delivery", session_id])
}

pub fn is_transient_delivery_block_reason(reason: &str) -> bool {
    matches!(
        reason,
        "execution_release_unconfirmed"
            | "guard:delivery_pr_unobserved"
            | "adapter_unavailable"
            | "permission_unconfirmed"
            | "target_permission_unconfirmed"
            | "target_unavailable"
            | "owner_unavailable"
            | "target_owner_unavailable"
    )
}

pub fn is_session_busy_block_reason(reason: &str) -> bool {
    matches!(
        reason,
        "target_busy" | "session_busy" | "target_tabs_busy" | "target_active"
    )
}

fn normalize_pr_url_key(url: &str) -> String {
    url.trim().to_ascii_lowercase()
}

fn fix_attempt_key(
    head: &str,
    merge_queue_failure: Option<&PullRequestMergeQueueFailure>,
) -> String {
    let Some(mq) = merge_queue_failure else {
        return head.to_string();
    };
    if let Some(sha) = mq.commit_sha.as_deref().filter(|s| !s.is_empty()) {
        return format!("mq:{head}:{sha}");
    }
    if let Some(reason) = mq.reason.as_deref().filter(|s| !s.is_empty()) {
        return format!("mq:{head}:{reason}");
    }
    format!("mq:{head}")
}

/// Rolls back the recorded attempt for an unsent withdrawn delivery step during retune.
fn resolve_effective_pull_request(
    pr: &PullRequestSnapshot,
    attempts: &DeliveryPrAttempts,
) -> PullRequestSnapshot {
    let stale_mq_commit = pr
        .head_sha
        .as_deref()
        .filter(|s| !s.is_empty())
        .zip(
            pr.merge_queue_failure
                .as_ref()
                .and_then(|mq| mq.commit_sha.as_deref())
                .filter(|s| !s.is_empty()),
        )
        .is_some_and(|(head, mq_sha)| {
            let current_key = fix_attempt_key(head, pr.merge_queue_failure.as_ref());
            let suffix = format!(":{mq_sha}");
            attempts.fix_heads.iter().any(|entry| {
                entry.starts_with("mq:") && entry != &current_key && entry.ends_with(&suffix)
            })
        });
    if stale_mq_commit {
        let mut adjusted = pr.clone();
        adjusted.checks = adjusted.head_checks.unwrap_or(PrCheckStatus::Pending);
        adjusted.merge_queue_failure = None;
        adjusted
    } else {
        pr.clone()
    }
}

pub fn rollback_delivery_step_attempts(progress: &mut DeliveryProgress, step: &DeliveryLastStep) {
    let Some(pr_url) = step.pr_url.as_deref() else {
        return;
    };
    let mut attempts = read_pr_attempts(progress, pr_url);
    match step.step {
        DeliveryStepKind::CreatePr => return,
        DeliveryStepKind::MarkReady => {
            attempts.ready_requested = None;
        }
        DeliveryStepKind::Merge => {
            if let Some(sha) = step.head_sha.as_deref() {
                attempts.merge_heads.retain(|item| item != sha);
            }
        }
        DeliveryStepKind::FixCi => {
            if let Some(key) = step.attempt_key.as_deref().or(step.head_sha.as_deref()) {
                attempts.fix_heads.retain(|item| item != key);
            }
        }
        DeliveryStepKind::ResolveConflicts => {
            if let Some(sha) = step.head_sha.as_deref() {
                attempts.conflict_heads.retain(|item| item != sha);
            }
        }
    }
    write_pr_attempts(progress, pr_url, attempts);
}

fn read_pr_attempts(progress: &DeliveryProgress, url: &str) -> DeliveryPrAttempts {
    if let Some(existing) = progress.pr_attempts.as_ref().and_then(|m| m.get(url)) {
        return existing.clone();
    }
    if progress.pr_url.as_deref() == Some(url) {
        return DeliveryPrAttempts {
            fix_heads: progress.fix_heads.clone(),
            conflict_heads: progress.conflict_heads.clone(),
            merge_heads: progress.merge_heads.clone(),
            ready_requested: None,
            unreported_ci: progress.unreported_ci.clone(),
        };
    }
    DeliveryPrAttempts::default()
}

fn write_pr_attempts(progress: &mut DeliveryProgress, url: &str, attempts: DeliveryPrAttempts) {
    let map = progress.pr_attempts.get_or_insert_with(HashMap::new);
    map.insert(url.to_string(), attempts.clone());
    progress.fix_heads = attempts.fix_heads;
    progress.conflict_heads = attempts.conflict_heads;
    progress.merge_heads = attempts.merge_heads;
    progress.unreported_ci = attempts.unreported_ci;
}

pub fn reconcile_selected_pr_urls(
    tracked: &[String],
    candidates: &[String],
    selected_urls: &[String],
) -> Vec<String> {
    let mut known = HashMap::new();
    for url in tracked.iter().chain(candidates.iter()) {
        let key = normalize_pr_url_key(url);
        if !key.is_empty() {
            known.entry(key).or_insert_with(|| url.clone());
        }
    }
    let mut next = Vec::new();
    let mut seen = HashSet::new();
    for selected in selected_urls {
        let key = normalize_pr_url_key(selected);
        if let Some(m) = known.get(&key)
            && seen.insert(key)
        {
            next.push(m.clone());
        }
    }
    next
}

pub fn is_delivery_step_allowed_by_options(
    step: &DeliveryLastStep,
    options: &AutoDeliverOptions,
) -> Result<(), DeliveryGuardNoReason> {
    if step.step != DeliveryStepKind::CreatePr
        && let Some(pr_urls) = options.pr_urls.as_ref().filter(|v| !v.is_empty())
    {
        let wanted: HashSet<String> = pr_urls.iter().map(|u| normalize_pr_url_key(u)).collect();
        let step_url = step.pr_url.as_deref().unwrap_or("");
        if !wanted.contains(&normalize_pr_url_key(step_url)) {
            return Err(DeliveryGuardNoReason::PrChanged);
        }
    }
    match step.step {
        DeliveryStepKind::CreatePr | DeliveryStepKind::MarkReady => Ok(()),
        DeliveryStepKind::FixCi => {
            if options.fix_ci {
                Ok(())
            } else {
                Err(DeliveryGuardNoReason::OptionDisabled)
            }
        }
        DeliveryStepKind::ResolveConflicts => {
            if options.resolve_conflicts {
                Ok(())
            } else {
                Err(DeliveryGuardNoReason::OptionDisabled)
            }
        }
        DeliveryStepKind::Merge => {
            if !options.merge {
                return Err(DeliveryGuardNoReason::OptionDisabled);
            }
            if let Some(step_method) = step.merge_method.as_deref() {
                let opt_method = options.merge_method.as_deref().unwrap_or("auto");
                if opt_method != step_method {
                    return Err(DeliveryGuardNoReason::OptionDisabled);
                }
            }
            Ok(())
        }
    }
}

fn step_state_and_attempt(
    step: DeliveryStepKind,
    attempt: Option<usize>,
) -> (DeliveryState, Option<usize>) {
    match step {
        DeliveryStepKind::CreatePr | DeliveryStepKind::MarkReady => (DeliveryState::Pr, None),
        DeliveryStepKind::Merge => (DeliveryState::Merge, None),
        DeliveryStepKind::FixCi => (DeliveryState::Fix, attempt.filter(|a| *a > 0)),
        DeliveryStepKind::ResolveConflicts => (DeliveryState::Conflict, attempt.filter(|a| *a > 0)),
    }
}

fn build_status(
    progress: &DeliveryProgress,
    url: Option<&str>,
    state: DeliveryState,
    attempt: Option<usize>,
    reason: Option<&str>,
    block_reason: Option<&str>,
) -> DeliveryStatus {
    let (pr_index, pr_total) = match (url, progress.pr_urls.as_ref()) {
        (Some(u), Some(urls)) if urls.len() > 1 => (
            urls.iter().position(|item| item == u).map(|i| i + 1),
            Some(urls.len()),
        ),
        _ => (None, None),
    };
    DeliveryStatus {
        state,
        attempt,
        reason: reason.map(ToOwned::to_owned),
        block_reason: block_reason.map(ToOwned::to_owned),
        pr_url: url.map(ToOwned::to_owned),
        pr_index,
        pr_total,
    }
}

fn emit_simple(
    progress: DeliveryProgress,
    url: Option<&str>,
    state: DeliveryState,
) -> DeliveryDecision {
    let status = build_status(&progress, url, state, None, None, None);
    DeliveryDecision {
        status,
        progress,
        step: None,
        finished: state == DeliveryState::Merged,
    }
}

fn emit_step_status(
    progress: DeliveryProgress,
    url: Option<&str>,
    kind: DeliveryStepKind,
    attempt: Option<usize>,
    step: Option<DeliveryStepDecision>,
) -> DeliveryDecision {
    let (state, att) = step_state_and_attempt(kind, attempt);
    let status = build_status(&progress, url, state, att, None, None);
    DeliveryDecision {
        status,
        progress,
        step,
        finished: false,
    }
}

fn emit_stalled(
    progress: DeliveryProgress,
    url: Option<&str>,
    reason: &str,
    block_reason: Option<&str>,
) -> DeliveryDecision {
    let status = build_status(
        &progress,
        url,
        DeliveryState::Stalled,
        None,
        Some(reason),
        block_reason,
    );
    DeliveryDecision {
        status,
        progress,
        step: None,
        finished: false,
    }
}

pub struct DecideDeliveryInput<'a> {
    pub options: &'a AutoDeliverOptions,
    pub progress: DeliveryProgress,
    pub candidates: &'a [String],
    pub prs: &'a HashMap<String, PullRequestSnapshot>,
    pub last_step: Option<StepOutcome>,
    pub now_ms: i64,
}

pub fn decide_delivery(input: DecideDeliveryInput<'_>) -> DeliveryDecision {
    let options = input.options;
    let now = input.now_ms;
    let mut progress = input.progress;

    let last = progress.last_step.clone();
    let last_url = last
        .as_ref()
        .and_then(|s| {
            (s.step != DeliveryStepKind::CreatePr)
                .then_some(s.pr_url.clone())
                .flatten()
        })
        .or_else(|| progress.pr_url.clone());
    let last_pr = last_url.as_deref().and_then(|u| input.prs.get(u));

    if let Some(ref l) = last
        && matches!(input.last_step, Some(StepOutcome::Outstanding))
    {
        let mut next_last = l.clone();
        next_last.blocked_since = None;
        let (kind, attempt) = (next_last.step, next_last.attempt);
        progress.last_step = Some(next_last);
        return emit_step_status(progress, last_url.as_deref(), kind, attempt, None);
    }

    if matches!(input.last_step, Some(StepOutcome::Stopped)) {
        return emit_stalled(progress, last_url.as_deref(), "stopped", None);
    }

    if let Some(StepOutcome::Blocked {
        ref reason,
        transient,
    }) = input.last_step
    {
        if let Some(ref l) = last
            && reason.as_deref() == Some(DELIVERY_LEGACY_WORKSPACE_UNPUSHED_GUARD_REASON)
        {
            if l.step == DeliveryStepKind::Merge
                && let Some(wp_at) = l.workspace_pending_at
                && last_pr.is_none_or(|p| p.observed_at <= wp_at)
            {
                return emit_simple(progress, last_url.as_deref(), DeliveryState::Ci);
            }
            return emit_step_status(progress, last_url.as_deref(), l.step, l.attempt, None);
        }
        if last.is_some()
            && reason.as_deref() == Some(DeliveryGuardUnknownReason::CiPending.as_guard_wire_str())
        {
            return emit_simple(progress, last_url.as_deref(), DeliveryState::Ci);
        }
        if transient && let Some(ref l) = last {
            let since = l.blocked_since.unwrap_or(now);
            if l.blocked_since.is_none() {
                let mut next_last = l.clone();
                next_last.blocked_since = Some(since);
                progress.last_step = Some(next_last);
            }
            if now - since < DELIVERY_TRANSIENT_BLOCK_GRACE_MS {
                return emit_step_status(progress, last_url.as_deref(), l.step, l.attempt, None);
            }
        }
        return emit_stalled(
            progress,
            last_url.as_deref(),
            "request_blocked",
            reason.as_deref(),
        );
    }

    if matches!(input.last_step, Some(StepOutcome::Failed)) {
        return emit_stalled(progress, last_url.as_deref(), "request_failed", None);
    }

    if let Some(ref l) = last
        && l.step == DeliveryStepKind::Merge
        && matches!(input.last_step, Some(StepOutcome::Superseded))
        && let Some(ref pr_u) = l.pr_url
        && let Some(ref sha) = l.head_sha
    {
        let mut attempts = read_pr_attempts(&progress, pr_u);
        attempts.merge_heads.retain(|s| s != sha);
        write_pr_attempts(&mut progress, pr_u, attempts);
        progress.last_step = None;
        progress.retune_seq = Some(progress.retune_seq.unwrap_or(0) + 1);
    }

    let settled_at = match input.last_step {
        Some(StepOutcome::Settled { at }) => Some(at),
        _ => None,
    };

    if progress.pr_urls.as_ref().is_none_or(Vec::is_empty) {
        if let Some(ref u) = progress.pr_url {
            progress.pr_urls = Some(vec![u.clone()]);
        } else if !input.candidates.is_empty() {
            progress.pr_urls = Some(input.candidates.to_vec());
            progress.pr_url = Some(input.candidates[0].clone());
        } else if progress.create_requested != Some(true) {
            progress.create_requested = Some(true);
            return emit_step_status(
                progress,
                None,
                DeliveryStepKind::CreatePr,
                None,
                Some(DeliveryStepDecision::CreatePr),
            );
        } else if settled_at.is_some_and(|at| now - at > DELIVERY_PR_CREATION_GRACE_MS) {
            return emit_stalled(progress, None, "pr_not_created", None);
        } else {
            return emit_simple(progress, None, DeliveryState::Pr);
        }
    }

    if let Some(ref tracked) = progress.pr_urls
        && !tracked.is_empty()
        && let Some(ref selected) = options.pr_urls
        && !selected.is_empty()
    {
        let reconciled = reconcile_selected_pr_urls(tracked, input.candidates, selected);
        if !reconciled.is_empty() {
            if progress
                .pr_url
                .as_ref()
                .is_none_or(|u| !reconciled.contains(u))
            {
                progress.pr_url = Some(reconciled[0].clone());
            }
            progress.pr_urls = Some(reconciled);
        }
    }

    let queue: Vec<String> = progress
        .pr_urls
        .clone()
        .or_else(|| progress.pr_url.clone().map(|u| vec![u]))
        .unwrap_or_default();
    let mut active_url = progress
        .pr_url
        .clone()
        .filter(|u| queue.contains(u))
        .or_else(|| queue.first().cloned());
    let mut pr = active_url.as_deref().and_then(|u| input.prs.get(u));

    if pr.is_some_and(|p| p.status == PrStatus::Merged) {
        let next_url = queue
            .iter()
            .find(|u| {
                input
                    .prs
                    .get(u.as_str())
                    .is_none_or(|p| p.status != PrStatus::Merged)
            })
            .cloned();
        let Some(next) = next_url else {
            return emit_simple(progress, active_url.as_deref(), DeliveryState::Merged);
        };
        active_url = Some(next.clone());
        progress.pr_url = Some(next);
        pr = active_url.as_deref().and_then(|u| input.prs.get(u));
    } else if let Some(ref u) = active_url {
        progress.pr_url = Some(u.clone());
    }

    let Some(active_u) = active_url else {
        return emit_simple(progress, None, DeliveryState::Ci);
    };
    let Some(pr) = pr.filter(|p| p.url == active_u) else {
        return emit_simple(progress, Some(&active_u), DeliveryState::Ci);
    };
    if pr.status == PrStatus::Merged {
        return emit_simple(progress, Some(&active_u), DeliveryState::Merged);
    }
    if pr.status == PrStatus::Closed {
        return emit_stalled(progress, Some(&active_u), "pr_closed", None);
    }
    if pr.mergeability == PrMergeability::Queued && !pr.has_failed_checks() {
        return emit_simple(progress, Some(&active_u), DeliveryState::Merge);
    }

    let last_step_url = last.as_ref().and_then(|s| {
        (s.step != DeliveryStepKind::CreatePr)
            .then_some(s.pr_url.as_deref())
            .flatten()
    });
    let last_step_for_active = last_step_url.is_none_or(|u| u == active_u);
    if last_step_for_active && settled_at.is_some_and(|at| pr.observed_at <= at) {
        return emit_simple(
            progress,
            Some(&active_u),
            if pr.status == PrStatus::Draft {
                DeliveryState::Pr
            } else {
                DeliveryState::Ci
            },
        );
    }

    let mut attempts = read_pr_attempts(&progress, &active_u);
    if pr.status == PrStatus::Draft {
        if attempts.ready_requested == Some(true) {
            return emit_stalled(progress, Some(&active_u), "pr_draft", None);
        }
        attempts.ready_requested = Some(true);
        write_pr_attempts(&mut progress, &active_u, attempts);
        return emit_step_status(
            progress,
            Some(&active_u),
            DeliveryStepKind::MarkReady,
            None,
            Some(DeliveryStepDecision::MarkReady { pr: pr.clone() }),
        );
    }

    let Some(head) = pr.head_sha.as_ref().filter(|s| !s.is_empty()) else {
        return emit_simple(progress, Some(&active_u), DeliveryState::Ci);
    };
    let head = head.clone();

    let effective_pr = resolve_effective_pull_request(pr, &attempts);

    if effective_pr.mergeability == PrMergeability::Conflicts {
        if !options.resolve_conflicts {
            return emit_stalled(progress, Some(&active_u), "conflicts", None);
        }
        if attempts.conflict_heads.contains(&head) {
            return emit_stalled(progress, Some(&active_u), "no_new_commit", None);
        }
        if attempts.conflict_heads.len() >= DELIVERY_ATTEMPT_LIMIT {
            return emit_stalled(progress, Some(&active_u), "conflict_limit", None);
        }
        attempts.conflict_heads.push(head);
        let attempt = attempts.conflict_heads.len();
        write_pr_attempts(&mut progress, &active_u, attempts);
        return emit_step_status(
            progress,
            Some(&active_u),
            DeliveryStepKind::ResolveConflicts,
            Some(attempt),
            Some(DeliveryStepDecision::ResolveConflicts {
                attempt,
                pr: effective_pr,
            }),
        );
    }

    if effective_pr.has_failed_checks() {
        if !options.fix_ci {
            return emit_stalled(progress, Some(&active_u), "ci_failed", None);
        }
        let attempt_key = fix_attempt_key(&head, effective_pr.merge_queue_failure.as_ref());
        if attempts.fix_heads.contains(&attempt_key) {
            return emit_stalled(progress, Some(&active_u), "no_new_commit", None);
        }
        if attempts.fix_heads.len() >= DELIVERY_ATTEMPT_LIMIT {
            return emit_stalled(progress, Some(&active_u), "ci_limit", None);
        }
        attempts.fix_heads.push(attempt_key);
        let attempt = attempts.fix_heads.len();
        write_pr_attempts(&mut progress, &active_u, attempts);
        return emit_step_status(
            progress,
            Some(&active_u),
            DeliveryStepKind::FixCi,
            Some(attempt),
            Some(DeliveryStepDecision::FixCi {
                attempt,
                pr: effective_pr,
            }),
        );
    }

    if effective_pr.mergeability == PrMergeability::Queued {
        return emit_simple(progress, Some(&active_u), DeliveryState::Merge);
    }

    if effective_pr.checks == PrCheckStatus::None {
        if attempts
            .unreported_ci
            .as_ref()
            .is_none_or(|u| u.head != head)
        {
            attempts.unreported_ci = Some(UnreportedCi {
                head: head.clone(),
                since: effective_pr.observed_at,
            });
        }
        let since = attempts
            .unreported_ci
            .as_ref()
            .map_or(effective_pr.observed_at, |u| u.since);
        write_pr_attempts(&mut progress, &active_u, attempts);
        if effective_pr.observed_at - since < DELIVERY_CI_REPORT_GRACE_MS {
            return emit_simple(progress, Some(&active_u), DeliveryState::Ci);
        }
    }

    if effective_pr.checks == PrCheckStatus::Pending
        || effective_pr.mergeability == PrMergeability::Unknown
    {
        return emit_simple(progress, Some(&active_u), DeliveryState::Ci);
    }
    if effective_pr.mergeability == PrMergeability::Blocked {
        return emit_stalled(progress, Some(&active_u), "merge_blocked", None);
    }
    if effective_pr.mergeability == PrMergeability::Behind {
        return emit_stalled(progress, Some(&active_u), "merge_behind", None);
    }
    if !options.merge {
        return emit_simple(progress, Some(&active_u), DeliveryState::Ready);
    }

    let mut attempts = read_pr_attempts(&progress, &active_u);
    if attempts.merge_heads.contains(&head) {
        return emit_stalled(progress, Some(&active_u), "merge_failed", None);
    }
    attempts.merge_heads.push(head);
    write_pr_attempts(&mut progress, &active_u, attempts);
    emit_step_status(
        progress,
        Some(&active_u),
        DeliveryStepKind::Merge,
        None,
        Some(DeliveryStepDecision::Merge { pr: effective_pr }),
    )
}

pub fn delivery_step_current(
    progress: Option<&DeliveryProgress>,
    options: Option<&AutoDeliverOptions>,
    event_id: &str,
    pr: Option<&PullRequestSnapshot>,
    legacy_blocked_at: Option<i64>,
) -> DeliveryGuardOutcome {
    let Some(progress) = progress else {
        return DeliveryGuardOutcome::Superseded(DeliveryGuardNoReason::StepReplaced);
    };
    let Some(step) = progress
        .last_step
        .as_ref()
        .filter(|s| s.event_id == event_id)
    else {
        return DeliveryGuardOutcome::Superseded(DeliveryGuardNoReason::StepReplaced);
    };
    let Some(options) = options else {
        return DeliveryGuardOutcome::Superseded(DeliveryGuardNoReason::OptionDisabled);
    };
    if let Err(reason) = is_delivery_step_allowed_by_options(step, options) {
        return DeliveryGuardOutcome::Superseded(reason);
    }
    if step.step == DeliveryStepKind::CreatePr {
        return DeliveryGuardOutcome::Current;
    }
    let Some(pr_url) = step.pr_url.as_deref() else {
        return DeliveryGuardOutcome::Superseded(DeliveryGuardNoReason::PrChanged);
    };
    let Some(pr) = pr else {
        return DeliveryGuardOutcome::Retry(DeliveryGuardUnknownReason::PrUnobserved);
    };
    match step.step {
        DeliveryStepKind::CreatePr => DeliveryGuardOutcome::Current,
        DeliveryStepKind::MarkReady => {
            if pr.status != PrStatus::Draft {
                return DeliveryGuardOutcome::Superseded(DeliveryGuardNoReason::PrChanged);
            }
            DeliveryGuardOutcome::Current
        }
        DeliveryStepKind::FixCi | DeliveryStepKind::ResolveConflicts => {
            if pr.status != PrStatus::Open || pr.head_sha != step.head_sha {
                return DeliveryGuardOutcome::Superseded(DeliveryGuardNoReason::PrChanged);
            }
            DeliveryGuardOutcome::Current
        }
        DeliveryStepKind::Merge => {
            let attempts = read_pr_attempts(progress, pr_url);
            let effective_pr = resolve_effective_pull_request(pr, &attempts);
            if effective_pr.status != PrStatus::Open
                || effective_pr.head_sha != step.head_sha
                || matches!(
                    effective_pr.mergeability,
                    PrMergeability::Queued
                        | PrMergeability::Conflicts
                        | PrMergeability::Blocked
                        | PrMergeability::Behind
                )
                || effective_pr.has_failed_checks()
            {
                return DeliveryGuardOutcome::Superseded(DeliveryGuardNoReason::PrChanged);
            }
            let blocked_at = step.workspace_pending_at.or(legacy_blocked_at);
            if blocked_at.is_some_and(|at| effective_pr.observed_at <= at) {
                return DeliveryGuardOutcome::Retry(DeliveryGuardUnknownReason::CiPending);
            }
            if effective_pr.mergeability != PrMergeability::Clean
                || effective_pr.checks == PrCheckStatus::Pending
            {
                return DeliveryGuardOutcome::Retry(DeliveryGuardUnknownReason::CiPending);
            }
            if effective_pr.checks == PrCheckStatus::None {
                let graced = attempts.unreported_ci.as_ref().is_some_and(|u| {
                    Some(u.head.as_str()) == step.head_sha.as_deref()
                        && effective_pr.observed_at - u.since >= DELIVERY_CI_REPORT_GRACE_MS
                });
                if !graced {
                    return DeliveryGuardOutcome::Retry(DeliveryGuardUnknownReason::CiPending);
                }
            }
            DeliveryGuardOutcome::Current
        }
    }
}

fn pr_subject(
    provider: PrProvider,
    repo_full_name: Option<&str>,
    pr_number: Option<u64>,
    pr_url: &str,
) -> String {
    let is_gitlab = provider == PrProvider::Gitlab;
    let kind = if is_gitlab {
        "merge request"
    } else {
        "pull request"
    };
    if let (Some(repo), Some(num)) = (repo_full_name.filter(|s| !s.is_empty()), pr_number) {
        let prefix = if is_gitlab { "!" } else { "#" };
        return format!("{repo} {kind} {prefix}{num}: {pr_url}");
    }
    if let Some(repo) = repo_full_name.filter(|s| !s.is_empty()) {
        return format!("{repo} {kind} {pr_url}");
    }
    format!("{kind} {pr_url}")
}

fn merge_method_phrase(method: Option<&str>) -> &'static str {
    match method {
        Some("squash") => " using squash merge",
        Some("merge") => " using a merge commit",
        Some("rebase") => " using rebase merge",
        _ => "",
    }
}

pub fn build_delivery_request_prompt(
    step: &DeliveryStepDecision,
    options: &AutoDeliverOptions,
    provider_hint: PrProvider,
    project_group: bool,
) -> String {
    let origin_provider = step.pr().map_or(provider_hint, |p| p.provider);
    let body = match step {
        DeliveryStepDecision::CreatePr => match provider_hint {
            PrProvider::Gitlab => {
                format!(
                    "Create a merge request (not a draft) for the current worktree.\n\n{MR_BRANCH_UPKEEP_PROMPT}"
                )
            }
            PrProvider::Other => {
                format!(
                    "Create a pull request (not a draft) for the current worktree.\n\n{PR_BRANCH_UPKEEP_PROMPT}"
                )
            }
            PrProvider::Github => {
                format!(
                    "Create a PR (not a draft) for the current worktree. {GH_AUTH_FACT}\n\n{PR_BRANCH_UPKEEP_PROMPT}"
                )
            }
        },
        DeliveryStepDecision::MarkReady { pr } => {
            let subj = pr_subject(
                pr.provider,
                pr.repo_full_name.as_deref(),
                pr.number,
                &pr.url,
            );
            let auth = if pr.provider == PrProvider::Github {
                format!(" {GH_AUTH_FACT}")
            } else {
                String::new()
            };
            format!("Mark {subj} as ready for review.{auth}")
        }
        DeliveryStepDecision::FixCi { pr, .. } => {
            let subj = pr_subject(
                pr.provider,
                pr.repo_full_name.as_deref(),
                pr.number,
                &pr.url,
            );
            if let Some(ref mq) = pr.merge_queue_failure {
                let queue_label = if pr.provider == PrProvider::Gitlab {
                    "merge train"
                } else {
                    "merge queue"
                };
                let mut details = Vec::new();
                if let Some(sha) = mq
                    .commit_sha
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    details.push(format!("{queue_label} commit {sha}"));
                }
                if let Some(reason) = mq
                    .reason
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    details.push(reason.to_string());
                }
                let suffix = if details.is_empty() {
                    String::new()
                } else {
                    format!(" ({})", details.join("; "))
                };
                format!("Fix the failing {queue_label} CI checks of {subj}{suffix}")
            } else {
                format!("Fix the failing CI checks of {subj}")
            }
        }
        DeliveryStepDecision::ResolveConflicts { pr, .. } => {
            let subj = pr_subject(
                pr.provider,
                pr.repo_full_name.as_deref(),
                pr.number,
                &pr.url,
            );
            format!("Resolve the merge conflicts of {subj}")
        }
        DeliveryStepDecision::Merge { pr } => {
            let subj = pr_subject(
                pr.provider,
                pr.repo_full_name.as_deref(),
                pr.number,
                &pr.url,
            );
            let method = merge_method_phrase(options.merge_method.as_deref());
            let sha = pr.head_sha.as_deref().unwrap_or("");
            let checks_phrase = if pr.checks == PrCheckStatus::None {
                format!("No CI checks were reported on head commit {sha}.")
            } else {
                format!("Its checks passed on head commit {sha}.")
            };
            let auth = if pr.provider == PrProvider::Github {
                format!(" {GH_AUTH_FACT}")
            } else {
                String::new()
            };
            format!("Merge {subj}{method}. {checks_phrase}{auth}")
        }
    };
    let scoped = if project_group {
        let suffix = if matches!(step, DeliveryStepDecision::CreatePr) {
            PROJECT_GROUP_PR_SCOPE_SUFFIX
        } else {
            PROJECT_GROUP_TARGET_PR_SCOPE_SUFFIX
        };
        format!("{body}\n\n{suffix}")
    } else {
        body
    };
    let origin = if origin_provider == PrProvider::Gitlab {
        AUTO_DELIVERY_ORIGIN_MR_PROMPT
    } else {
        AUTO_DELIVERY_ORIGIN_PROMPT
    };
    format!("{origin}\n\n{scoped}")
}

pub fn build_delivery_step_event_id(
    session_id: &str,
    epoch: i64,
    retune_seq: Option<u64>,
    step: &DeliveryStepDecision,
) -> String {
    let pr = step.pr();
    let pr_key = match pr {
        Some(p) => automation_identity(&[&p.url]).chars().take(8).collect(),
        None => "none".to_string(),
    };
    let head = pr.and_then(|p| p.head_sha.as_deref()).unwrap_or("none");
    let mut parts = vec![session_id.to_string(), epoch.to_string()];
    if let Some(seq) = retune_seq.filter(|s| *s > 0) {
        parts.push(format!("r{seq}"));
    }
    parts.push(pr_key);
    parts.push(step.kind().as_str().to_string());
    parts.push(head.to_string());
    parts.push(step.attempt().unwrap_or(0).to_string());
    parts.join(":")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_pr(
        head: &str,
        checks: PrCheckStatus,
        mergeability: PrMergeability,
        observed_at: i64,
    ) -> PullRequestSnapshot {
        PullRequestSnapshot {
            provider: PrProvider::Github,
            url: "https://github.com/owner/project/pull/42".to_string(),
            repo_full_name: Some("owner/project".to_string()),
            number: Some(42),
            status: PrStatus::Open,
            head_sha: Some(head.to_string()),
            checks,
            head_checks: None,
            mergeability,
            merge_queue_failure: None,
            observed_at,
        }
    }

    #[test]
    fn triggers_fix_ci_when_pr_fails_in_merge_queue_or_after_ejection() {
        let pr_url = "https://github.com/owner/project/pull/42".to_string();
        let opts = AutoDeliverOptions::default();
        let head1 = "a".repeat(40);
        let head2 = "b".repeat(40);
        let mq_sha = "c".repeat(40);

        let mut prs = HashMap::new();
        prs.insert(
            pr_url.clone(),
            sample_pr(&head1, PrCheckStatus::Passed, PrMergeability::Clean, 100),
        );
        let d1 = decide_delivery(DecideDeliveryInput {
            options: &opts,
            progress: DeliveryProgress::new(1),
            candidates: std::slice::from_ref(&pr_url),
            prs: &prs,
            last_step: None,
            now_ms: 101,
        });
        let merge_step = d1.step.expect("merge step");
        assert!(matches!(merge_step, DeliveryStepDecision::Merge { .. }));

        let mut prog = d1.progress;
        prog.last_step = Some(merge_step.to_last_step("ev-merge".to_string(), &opts));

        // Guard rejects an unsent merge as soon as merge queue failure arrives.
        let mut failed_in_mq =
            sample_pr(&head1, PrCheckStatus::Failed, PrMergeability::Queued, 120);
        failed_in_mq.merge_queue_failure = Some(PullRequestMergeQueueFailure {
            commit_sha: Some(mq_sha.clone()),
            reason: None,
        });
        assert_eq!(
            delivery_step_current(
                Some(&prog),
                Some(&opts),
                "ev-merge",
                Some(&failed_in_mq),
                None,
            ),
            DeliveryGuardOutcome::Superseded(DeliveryGuardNoReason::PrChanged)
        );

        // PR enters merge queue -> waiting to merge.
        prs.insert(
            pr_url.clone(),
            sample_pr(&head1, PrCheckStatus::Passed, PrMergeability::Queued, 110),
        );
        let d2 = decide_delivery(DecideDeliveryInput {
            options: &opts,
            progress: prog,
            candidates: std::slice::from_ref(&pr_url),
            prs: &prs,
            last_step: Some(StepOutcome::Settled { at: 105 }),
            now_ms: 111,
        });
        assert!(d2.step.is_none());
        assert_eq!(d2.status.state, DeliveryState::Merge);

        // Both in-queue and ejected merge-queue failures trigger fix_ci instead of merge_failed.
        for mergeability in [PrMergeability::Queued, PrMergeability::Clean] {
            let mut failed = sample_pr(&head1, PrCheckStatus::Failed, mergeability, 120);
            failed.merge_queue_failure = Some(PullRequestMergeQueueFailure {
                commit_sha: Some(mq_sha.clone()),
                reason: None,
            });
            prs.insert(pr_url.clone(), failed);
            let d_fix = decide_delivery(DecideDeliveryInput {
                options: &opts,
                progress: d2.progress.clone(),
                candidates: std::slice::from_ref(&pr_url),
                prs: &prs,
                last_step: Some(StepOutcome::Settled { at: 105 }),
                now_ms: 121,
            });
            let step = d_fix.step.expect("fix_ci step");
            assert!(matches!(
                step,
                DeliveryStepDecision::FixCi { attempt: 1, .. }
            ));
            let prompt = build_delivery_request_prompt(&step, &opts, PrProvider::Github, false);
            assert!(prompt.contains(&format!(
                "Fix the failing merge queue CI checks of owner/project pull request #42: {pr_url} (merge queue commit {mq_sha})"
            )));

            // After fix_ci settles and head2 passes CI -> requests merge on head2.
            let mut prog_after_fix = d_fix.progress;
            prog_after_fix.last_step = Some(step.to_last_step("ev-fix".to_string(), &opts));
            prs.insert(
                pr_url.clone(),
                sample_pr(&head2, PrCheckStatus::Passed, PrMergeability::Clean, 130),
            );
            let d_next = decide_delivery(DecideDeliveryInput {
                options: &opts,
                progress: prog_after_fix,
                candidates: std::slice::from_ref(&pr_url),
                prs: &prs,
                last_step: Some(StepOutcome::Settled { at: 125 }),
                now_ms: 131,
            });
            assert!(matches!(
                d_next.step,
                Some(DeliveryStepDecision::Merge { ref pr }) if pr.head_sha.as_deref() == Some(head2.as_str())
            ));
        }
    }

    #[test]
    fn preserves_ts_wire_json_compatibility_for_progress_and_status() {
        let ts_progress = json!({
            "epoch": 100,
            "prUrl": "https://github.com/owner/project/pull/42",
            "fixHeads": ["abc"],
            "conflictHeads": [],
            "mergeHeads": ["abc"],
            "lastStep": {
                "eventId": "ev-1",
                "step": "fix_ci",
                "prUrl": "https://github.com/owner/project/pull/42",
                "headSha": "abc",
                "attempt": 1
            }
        });
        let parsed: DeliveryProgress =
            serde_json::from_value(ts_progress).expect("deserialize TS progress");
        assert_eq!(
            parsed.last_step.as_ref().map(|s| s.step),
            Some(DeliveryStepKind::FixCi)
        );
        let status = DeliveryStatus {
            state: DeliveryState::Fix,
            attempt: Some(1),
            reason: None,
            block_reason: None,
            pr_url: Some("https://github.com/owner/project/pull/42".to_string()),
            pr_index: None,
            pr_total: None,
        };
        assert_eq!(
            serde_json::to_value(&status).expect("serialize status"),
            json!({
                "state": "fix",
                "attempt": 1,
                "prUrl": "https://github.com/owner/project/pull/42"
            })
        );
    }

    #[test]
    fn resumes_legacy_workspace_unpushed_blocked_receipt_without_stalling() {
        let pr_url = "https://github.com/owner/project/pull/42".to_string();
        let opts = AutoDeliverOptions::default();
        let head = "a".repeat(40);
        let mut prs = HashMap::new();
        prs.insert(
            pr_url.clone(),
            sample_pr(&head, PrCheckStatus::Passed, PrMergeability::Clean, 100),
        );
        let legacy_progress: DeliveryProgress = serde_json::from_value(json!({
            "epoch": 1,
            "prUrl": pr_url,
            "prUrls": [pr_url],
            "mergeHeads": [head],
            "lastStep": {
                "eventId": "ev-legacy",
                "step": "merge",
                "prUrl": pr_url,
                "headSha": head,
                "mergeMethod": "auto",
                "workspacePendingAt": 95
            }
        }))
        .expect("deserialize legacy progress");

        let decision = decide_delivery(DecideDeliveryInput {
            options: &opts,
            progress: legacy_progress.clone(),
            candidates: std::slice::from_ref(&pr_url),
            prs: &prs,
            last_step: Some(StepOutcome::Blocked {
                reason: Some(DELIVERY_LEGACY_WORKSPACE_UNPUSHED_GUARD_REASON.to_string()),
                transient: false,
            }),
            now_ms: 110,
        });
        assert_eq!(decision.status.state, DeliveryState::Merge);
        assert_eq!(decision.status.reason, None);
        assert_eq!(
            delivery_step_current(
                Some(&legacy_progress),
                Some(&opts),
                "ev-legacy",
                prs.get(&pr_url),
                None,
            ),
            DeliveryGuardOutcome::Current
        );
    }

    #[test]
    fn stale_legacy_workspace_blocked_merge_waits_for_fresh_observation() {
        let pr_url = "https://github.com/owner/project/pull/42".to_string();
        let opts = AutoDeliverOptions::default();
        let head = "b".repeat(40);
        let mut prs = HashMap::new();
        prs.insert(
            pr_url.clone(),
            sample_pr(&head, PrCheckStatus::Passed, PrMergeability::Clean, 90),
        );
        let legacy_progress: DeliveryProgress = serde_json::from_value(json!({
            "epoch": 1,
            "prUrl": pr_url,
            "prUrls": [pr_url],
            "mergeHeads": [head],
            "lastStep": {
                "eventId": "ev-legacy",
                "step": "merge",
                "prUrl": pr_url,
                "headSha": head,
                "mergeMethod": "auto",
                "workspacePendingAt": 95
            }
        }))
        .expect("deserialize legacy progress");

        let decision = decide_delivery(DecideDeliveryInput {
            options: &opts,
            progress: legacy_progress.clone(),
            candidates: std::slice::from_ref(&pr_url),
            prs: &prs,
            last_step: Some(StepOutcome::Blocked {
                reason: Some(DELIVERY_LEGACY_WORKSPACE_UNPUSHED_GUARD_REASON.to_string()),
                transient: false,
            }),
            now_ms: 110,
        });
        assert_eq!(decision.status.state, DeliveryState::Ci);
        assert_eq!(
            delivery_step_current(
                Some(&legacy_progress),
                Some(&opts),
                "ev-legacy",
                prs.get(&pr_url),
                None,
            ),
            DeliveryGuardOutcome::Retry(DeliveryGuardUnknownReason::CiPending)
        );

        let mut progress_without_timestamp = legacy_progress;
        progress_without_timestamp
            .last_step
            .as_mut()
            .expect("legacy last step")
            .workspace_pending_at = None;
        assert_eq!(
            delivery_step_current(
                Some(&progress_without_timestamp),
                Some(&opts),
                "ev-legacy",
                prs.get(&pr_url),
                Some(95),
            ),
            DeliveryGuardOutcome::Retry(DeliveryGuardUnknownReason::CiPending)
        );

        let mut fresh_prs = HashMap::new();
        fresh_prs.insert(
            pr_url.clone(),
            sample_pr(&head, PrCheckStatus::Passed, PrMergeability::Clean, 100),
        );
        let fresh_decision = decide_delivery(DecideDeliveryInput {
            options: &opts,
            progress: progress_without_timestamp.clone(),
            candidates: std::slice::from_ref(&pr_url),
            prs: &fresh_prs,
            last_step: Some(StepOutcome::Blocked {
                reason: Some(DELIVERY_LEGACY_WORKSPACE_UNPUSHED_GUARD_REASON.to_string()),
                transient: false,
            }),
            now_ms: 110,
        });
        assert_eq!(fresh_decision.status.state, DeliveryState::Merge);
        assert_eq!(
            delivery_step_current(
                Some(&progress_without_timestamp),
                Some(&opts),
                "ev-legacy",
                fresh_prs.get(&pr_url),
                Some(95),
            ),
            DeliveryGuardOutcome::Current
        );
    }

    #[test]
    fn repairs_mq_failure_after_ci_fix_ignores_stale_mq_commit_and_formats_noci_and_gitlab_prompts()
    {
        let pr_url = "https://github.com/owner/project/pull/42".to_string();
        let opts = AutoDeliverOptions::default();
        let head1 = "a".repeat(40);
        let head2 = "b".repeat(40);
        let mq_sha = "c".repeat(40);

        let mut prs = HashMap::new();
        prs.insert(
            pr_url.clone(),
            sample_pr(&head1, PrCheckStatus::Failed, PrMergeability::Clean, 100),
        );
        let d1 = decide_delivery(DecideDeliveryInput {
            options: &opts,
            progress: DeliveryProgress::new(1),
            candidates: std::slice::from_ref(&pr_url),
            prs: &prs,
            last_step: None,
            now_ms: 101,
        });
        assert!(matches!(
            d1.step,
            Some(DeliveryStepDecision::FixCi { attempt: 1, .. })
        ));

        let mut mq_pr = sample_pr(&head1, PrCheckStatus::Failed, PrMergeability::Clean, 110);
        mq_pr.head_checks = Some(PrCheckStatus::Passed);
        mq_pr.merge_queue_failure = Some(PullRequestMergeQueueFailure {
            commit_sha: Some(mq_sha.clone()),
            reason: None,
        });
        prs.insert(pr_url.clone(), mq_pr.clone());
        let d2 = decide_delivery(DecideDeliveryInput {
            options: &opts,
            progress: d1.progress,
            candidates: std::slice::from_ref(&pr_url),
            prs: &prs,
            last_step: Some(StepOutcome::Settled { at: 105 }),
            now_ms: 111,
        });
        assert!(matches!(
            d2.step,
            Some(DeliveryStepDecision::FixCi { attempt: 2, .. })
        ));

        // Pushing head2 while the old MQ commit still appears falls back to head_checks.
        let mut stale_mq = sample_pr(&head2, PrCheckStatus::Failed, PrMergeability::Clean, 120);
        stale_mq.head_checks = Some(PrCheckStatus::Pending);
        stale_mq.merge_queue_failure = Some(PullRequestMergeQueueFailure {
            commit_sha: Some(mq_sha.clone()),
            reason: None,
        });
        prs.insert(pr_url.clone(), stale_mq);
        let d3 = decide_delivery(DecideDeliveryInput {
            options: &opts,
            progress: d2.progress.clone(),
            candidates: std::slice::from_ref(&pr_url),
            prs: &prs,
            last_step: Some(StepOutcome::Settled { at: 115 }),
            now_ms: 121,
        });
        assert!(d3.step.is_none());
        assert_eq!(d3.status.state, DeliveryState::Ci);

        // Once head2 passes CI while the stale MQ commit is still reported, admission stays Current.
        let mut stale_mq_green =
            sample_pr(&head2, PrCheckStatus::Failed, PrMergeability::Clean, 130);
        stale_mq_green.head_checks = Some(PrCheckStatus::Passed);
        stale_mq_green.merge_queue_failure = Some(PullRequestMergeQueueFailure {
            commit_sha: Some(mq_sha.clone()),
            reason: None,
        });
        prs.insert(pr_url.clone(), stale_mq_green.clone());
        let mut d4 = decide_delivery(DecideDeliveryInput {
            options: &opts,
            progress: d3.progress,
            candidates: std::slice::from_ref(&pr_url),
            prs: &prs,
            last_step: Some(StepOutcome::Settled { at: 115 }),
            now_ms: 131,
        });
        assert!(matches!(d4.step, Some(DeliveryStepDecision::Merge { .. })));
        d4.progress.last_step = Some(DeliveryLastStep {
            event_id: "ev-merge-stale-mq".to_string(),
            step: DeliveryStepKind::Merge,
            pr_url: Some(pr_url.clone()),
            head_sha: Some(head2.clone()),
            attempt: None,
            attempt_key: None,
            merge_method: Some("auto".to_string()),
            blocked_since: None,
            workspace_pending_at: None,
        });
        assert_eq!(
            delivery_step_current(
                Some(&d4.progress),
                Some(&opts),
                "ev-merge-stale-mq",
                Some(&stale_mq_green),
                None,
            ),
            DeliveryGuardOutcome::Current
        );

        // No-CI grace is 60s and emits an honest no-CI merge prompt.
        assert_eq!(DELIVERY_CI_REPORT_GRACE_MS, 60_000);
        prs.insert(
            pr_url.clone(),
            sample_pr(&head2, PrCheckStatus::None, PrMergeability::Clean, 1_000),
        );
        let noci1 = decide_delivery(DecideDeliveryInput {
            options: &opts,
            progress: DeliveryProgress::new(2),
            candidates: std::slice::from_ref(&pr_url),
            prs: &prs,
            last_step: None,
            now_ms: 1_001,
        });
        assert_eq!(noci1.status.state, DeliveryState::Ci);
        prs.insert(
            pr_url.clone(),
            sample_pr(&head2, PrCheckStatus::None, PrMergeability::Clean, 61_000),
        );
        let noci2 = decide_delivery(DecideDeliveryInput {
            options: &opts,
            progress: noci1.progress,
            candidates: std::slice::from_ref(&pr_url),
            prs: &prs,
            last_step: None,
            now_ms: 61_001,
        });
        let merge_step = noci2.step.expect("merge step after 60s");
        let merge_prompt =
            build_delivery_request_prompt(&merge_step, &opts, PrProvider::Github, false);
        assert!(merge_prompt.contains(&format!(
            "No CI checks were reported on head commit {head2}."
        )));
        assert!(!merge_prompt.contains("Its checks passed"));

        // GitLab prompt parity (CreatePr, Merge Train FixCi, no-CI Merge).
        let create_prompt = build_delivery_request_prompt(
            &DeliveryStepDecision::CreatePr,
            &opts,
            PrProvider::Gitlab,
            false,
        );
        assert!(create_prompt.contains("for this merge request."));
        assert!(create_prompt.contains("After the MR exists"));
        assert!(!create_prompt.contains("`gh`"));

        let gl_mr = PullRequestSnapshot {
            provider: PrProvider::Gitlab,
            url: "https://gitlab.com/team/service/-/merge_requests/15".to_string(),
            repo_full_name: Some("team/service".to_string()),
            number: Some(15),
            status: PrStatus::Open,
            head_sha: Some(head1.clone()),
            checks: PrCheckStatus::Failed,
            head_checks: Some(PrCheckStatus::Passed),
            mergeability: PrMergeability::Clean,
            merge_queue_failure: Some(PullRequestMergeQueueFailure {
                commit_sha: Some("train123".to_string()),
                reason: Some("job failed".to_string()),
            }),
            observed_at: 200,
        };
        let gl_fix_prompt = build_delivery_request_prompt(
            &DeliveryStepDecision::FixCi {
                attempt: 1,
                pr: gl_mr,
            },
            &opts,
            PrProvider::Gitlab,
            false,
        );
        assert!(gl_fix_prompt.contains("for this merge request."));
        assert!(gl_fix_prompt.contains(
            "Fix the failing merge train CI checks of team/service merge request !15: https://gitlab.com/team/service/-/merge_requests/15 (merge train commit train123; job failed)"
        ));

        // Project group scope applies broadly only to CreatePr; targeted steps stay scoped to the named PR/MR.
        let pg_create = build_delivery_request_prompt(
            &DeliveryStepDecision::CreatePr,
            &opts,
            PrProvider::Github,
            true,
        );
        assert!(pg_create.contains("each member repository with changes or unpublished commits"));
        let pg_merge = build_delivery_request_prompt(&merge_step, &opts, PrProvider::Github, true);
        assert!(
            pg_merge.contains(
                "This request applies only to the repository for the named request above."
            )
        );
        assert!(!pg_merge.contains("each member repository with changes or unpublished commits"));
        let pg_fix = build_delivery_request_prompt(
            &DeliveryStepDecision::FixCi {
                attempt: 1,
                pr: sample_pr(&head1, PrCheckStatus::Failed, PrMergeability::Clean, 210),
            },
            &opts,
            PrProvider::Github,
            true,
        );
        assert!(
            pg_fix.contains(
                "This request applies only to the repository for the named request above."
            )
        );
        assert!(!pg_fix.contains("each member repository with changes or unpublished commits"));
    }
}
