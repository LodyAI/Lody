//! Working directories of project group sessions: one directory per session holding one
//! worktree (or link) per member, laid out exactly as the TypeScript daemon does.

use std::collections::BTreeMap;
use std::path::PathBuf;

/// Where a member's git data lives. It never lives inside the group directory.
#[derive(Clone)]
pub enum ProjectGroupSource {
    /// Managed bare clone. `environment` carries the authorized credential; without it git
    /// uses the host's own credentials.
    Github {
        repository: String,
        environment: Option<BTreeMap<String, String>>,
    },
    /// The user's own repository, shared by a linked worktree.
    Local { repo_id: String, root: PathBuf },
}

pub struct ProjectGroupCheckout {
    pub source: ProjectGroupSource,
    /// Single directory name below the group directory.
    pub dir: String,
    /// `None` cuts from the repository's current or default branch.
    pub base: Option<String>,
    /// The branch this session already owns; it must exist and is never recreated.
    pub restore: Option<String>,
    pub now_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalWorktreeBaseNotice {
    pub source: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectGroupWorktree {
    /// `None` for a detached HEAD.
    pub branch: Option<String>,
    /// The base to record. `None` keeps the recorded one.
    pub base: Option<String>,
    /// `true` when the worktree directory already existed before this checkout.
    pub existed: bool,
    /// Optional agent warning when a local worktree base differed from its remote or fetch failed.
    pub local_base_notice: Option<LocalWorktreeBaseNotice>,
}

/// State of a member directory before anything is created.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProjectGroupMemberState {
    Missing,
    /// `branch` is `None` for a detached HEAD.
    Ready {
        branch: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectGroupLocalRoot {
    /// Canonical repository top level, or the canonical directory when it is not a repository.
    pub root: PathBuf,
    pub is_git: bool,
    pub github_repo_full_name: Option<String>,
}
