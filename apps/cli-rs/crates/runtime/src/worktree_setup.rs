//! Decides whether a session's worktree needs its project's setup script, and runs it.

use crate::DaemonDependencies;
use crate::kernel_action_exec::SessionSlot;
use crate::session_history_sink::{
    LoroHistorySink, SessionHistorySink as _, finish_loro_simple_failure,
};
use crate::worktree_script::{
    ScriptError, ScriptPhase, WorktreeScript, WorktreeScriptConfig, run_worktree_script,
};
use lody_ports::{LoroMetaSessionInfo, UserId, WorkspaceId, WorkspaceSecurityMode};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use tokio_util::sync::CancellationToken;

static SETUP_RERUNS: LazyLock<Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(Mutex::default);

fn worktree_rerun_lock(workdir: &Path) -> (PathBuf, Arc<tokio::sync::Mutex<()>>) {
    let key = std::fs::canonicalize(workdir).unwrap_or_else(|_| workdir.to_path_buf());
    let mut map = SETUP_RERUNS.lock();
    let lock = Arc::clone(map.entry(key.clone()).or_default());
    (key, lock)
}

fn release_worktree_rerun_lock(key: &Path, lock: &Arc<tokio::sync::Mutex<()>>) {
    let mut map = SETUP_RERUNS.lock();
    if let Some(current) = map.get(key)
        && Arc::ptr_eq(current, lock)
        && Arc::strong_count(current) == 2
    {
        map.remove(key);
    }
}

/// A session worktree that a start resolved, with the session that owns it.
#[derive(Debug, Clone)]
pub(crate) struct SessionWorktree {
    pub owner: LoroMetaSessionInfo,
    pub branch: String,
    /// False when this start created the directory.
    pub existed: bool,
}

#[derive(Debug)]
pub(crate) enum SetupOutcome {
    Ready,
    /// The turn was stopped; the caller settles it like any stop before the prompt.
    Cancelled,
    Failed(String),
}

/// Runs setup unless this worktree already had it: the directory was there, no rerun marker or
/// set-aside files are waiting, and an Agent has started in it.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn set_up_session_worktree(
    deps: &Arc<DaemonDependencies>,
    data_dir: Option<&Path>,
    meta: &LoroMetaSessionInfo,
    worktree: &SessionWorktree,
    workdir: &Path,
    turn_id: &str,
    sink: &LoroHistorySink,
    cancel: &CancellationToken,
) -> SetupOutcome {
    let is_child = meta.parent_session_id.is_some();
    let resumed = meta.acp_session_id.is_some();
    let needs_rerun = deps.worktree.needs_setup_rerun(workdir);
    if worktree.existed && !needs_rerun && (is_child || resumed) {
        return SetupOutcome::Ready;
    }
    if !needs_rerun {
        let result =
            run_resolved_setup(deps, data_dir, worktree, workdir, turn_id, sink, cancel).await;
        return map_setup_result(result, resumed, sink).await;
    }

    let (lock_key, lock) = worktree_rerun_lock(workdir);
    let guard = tokio::select! {
        biased;
        () = cancel.cancelled() => {
            release_worktree_rerun_lock(&lock_key, &lock);
            return SetupOutcome::Cancelled;
        }
        guard = lock.lock() => guard,
    };
    let outcome = async {
        if cancel.is_cancelled() {
            return SetupOutcome::Cancelled;
        }
        if !deps.worktree.needs_setup_rerun(workdir) {
            return SetupOutcome::Ready;
        }
        let wt_begin = Arc::clone(&deps.worktree);
        let dir_begin = workdir.to_path_buf();
        let begin_ms = deps.clock.now_epoch_ms().as_u64();
        let begun =
            tokio::task::spawn_blocking(move || wt_begin.begin_setup_rerun(&dir_begin, begin_ms))
                .await;
        match begun {
            Ok(Ok(true)) => {}
            Ok(Ok(false)) => return SetupOutcome::Ready,
            Ok(Err(err)) => return SetupOutcome::Failed(err.to_string()),
            Err(err) => return SetupOutcome::Failed(format!("Setup restore task failed: {err}")),
        }

        let result =
            run_resolved_setup(deps, data_dir, worktree, workdir, turn_id, sink, cancel).await;
        let succeeded = result.is_ok();

        let wt_finish = Arc::clone(&deps.worktree);
        let dir_finish = workdir.to_path_buf();
        let finish_ms = deps.clock.now_epoch_ms().as_u64();
        let finished = tokio::task::spawn_blocking(move || {
            wt_finish.finish_setup_rerun(&dir_finish, succeeded, finish_ms)
        })
        .await;
        match finished {
            Ok(Ok(())) => {}
            Ok(Err(err)) => return SetupOutcome::Failed(err.to_string()),
            Err(err) => return SetupOutcome::Failed(format!("Setup restore task failed: {err}")),
        }
        map_setup_result(result, resumed, sink).await
    }
    .await;
    drop(guard);
    release_worktree_rerun_lock(&lock_key, &lock);
    outcome
}

#[allow(clippy::too_many_arguments)]
async fn run_resolved_setup(
    deps: &Arc<DaemonDependencies>,
    data_dir: Option<&Path>,
    worktree: &SessionWorktree,
    workdir: &Path,
    turn_id: &str,
    sink: &LoroHistorySink,
    cancel: &CancellationToken,
) -> Result<(), ScriptError> {
    let project = ScriptProject::of(&worktree.owner);
    match resolve_script(
        deps,
        data_dir,
        ScriptPhase::Setup,
        &project,
        &worktree.owner,
        sink,
    )
    .await
    {
        Ok(Some(config)) => {
            run_worktree_script(WorktreeScript {
                phase: ScriptPhase::Setup,
                config: &config,
                workdir,
                branch: &worktree.branch,
                repo_full_name: worktree.owner.repo_full_name.as_deref(),
                local_project_id: project.local_id(),
                sink,
                before_turn_id: Some(turn_id),
                cancel,
            })
            .await
        }
        Ok(None) => Ok(()),
        Err(message) => Err(ScriptError::Failed(message)),
    }
}

async fn map_setup_result(
    result: Result<(), ScriptError>,
    resumed: bool,
    sink: &LoroHistorySink,
) -> SetupOutcome {
    match result {
        Ok(()) => SetupOutcome::Ready,
        Err(ScriptError::Cancelled) => SetupOutcome::Cancelled,
        // An existing conversation never stops on its repositories: it keeps its worktree.
        Err(ScriptError::Failed(message)) if resumed => {
            sink.record_agent_warning("sessionWorkspaceResumeDegraded", &message)
                .await;
            SetupOutcome::Ready
        }
        Err(ScriptError::Failed(message)) => SetupOutcome::Failed(message),
    }
}

/// One git worktree member of a project group that may need its setup script run.
#[derive(Debug, Clone)]
pub(crate) struct ProjectGroupSetupMember {
    pub path: String,
    pub branch: String,
    pub script_project: ScriptProject,
    pub repo_full_name: Option<String>,
    pub existed: bool,
}

/// Setup plan and base-branch refresh notices collected while materializing a project group.
#[derive(Debug, Clone)]
pub(crate) struct ProjectGroupSetupPlan {
    pub owner: LoroMetaSessionInfo,
    pub members: Vec<ProjectGroupSetupMember>,
    pub base_refresh_notices: Vec<(String, String)>,
}

/// Emits any base-branch refresh notices and runs each member's setup script serially in order.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn set_up_project_group_worktrees(
    deps: &Arc<DaemonDependencies>,
    data_dir: Option<&Path>,
    meta: &LoroMetaSessionInfo,
    plan: &ProjectGroupSetupPlan,
    group_dir: &Path,
    turn_id: &str,
    sink: &LoroHistorySink,
    cancel: &CancellationToken,
) -> SetupOutcome {
    for (source, message) in &plan.base_refresh_notices {
        sink.record_agent_warning(source, message).await;
    }
    let is_child = meta.parent_session_id.is_some();
    let resumed = meta.acp_session_id.is_some();
    for member in &plan.members {
        if member.existed && (is_child || resumed) {
            continue;
        }
        let member_workdir = group_dir.join(&member.path);
        let result = match resolve_script(
            deps,
            data_dir,
            ScriptPhase::Setup,
            &member.script_project,
            &plan.owner,
            sink,
        )
        .await
        {
            Ok(Some(config)) => {
                run_worktree_script(WorktreeScript {
                    phase: ScriptPhase::Setup,
                    config: &config,
                    workdir: &member_workdir,
                    branch: &member.branch,
                    repo_full_name: member.repo_full_name.as_deref(),
                    local_project_id: member.script_project.local_id(),
                    sink,
                    before_turn_id: Some(turn_id),
                    cancel,
                })
                .await
            }
            Ok(None) => Ok(()),
            Err(message) => Err(ScriptError::Failed(message)),
        };
        match result {
            Ok(()) => {}
            Err(ScriptError::Cancelled) => return SetupOutcome::Cancelled,
            Err(ScriptError::Failed(message)) if resumed => {
                sink.record_agent_warning("sessionWorkspaceResumeDegraded", &message)
                    .await;
            }
            Err(ScriptError::Failed(message)) => return SetupOutcome::Failed(message),
        }
    }
    SetupOutcome::Ready
}

/// Where a project keeps its scripts. GitLab projects have none.
#[derive(Debug, Clone)]
pub(crate) enum ScriptProject {
    Local(String),
    Github(String),
    None,
}

impl ScriptProject {
    pub(crate) fn of(meta: &LoroMetaSessionInfo) -> Self {
        if let Some(id) = &meta.local_project_id {
            return Self::Local(id.clone());
        }
        match (&meta.repo_full_name, meta.project_kind.as_deref()) {
            (Some(repo), Some("github") | None) => Self::Github(repo.clone()),
            _ => Self::None,
        }
    }

    pub(crate) fn local_id(&self) -> Option<&str> {
        match self {
            Self::Local(id) => Some(id),
            _ => None,
        }
    }
}

/// The script this machine may run for `project`. A local project's script was saved here by the
/// machine owner; a repository's script is shared, so an encrypted workspace needs the owner's
/// approval of its exact content.
pub(crate) async fn resolve_script(
    deps: &Arc<DaemonDependencies>,
    data_dir: Option<&Path>,
    phase: ScriptPhase,
    project: &ScriptProject,
    owner: &LoroMetaSessionInfo,
    sink: &LoroHistorySink,
) -> Result<Option<WorktreeScriptConfig>, String> {
    match project {
        ScriptProject::None => Ok(None),
        ScriptProject::Local(id) => data_dir
            .map(|dir| read_local_script(dir, id, phase))
            .transpose()
            .map(Option::flatten),
        ScriptProject::Github(repo) => {
            let Some(config) =
                read_shared_script(deps, &sink.workspace_id, repo, owner, phase).await
            else {
                return Ok(None);
            };
            Ok(may_run_shared(deps, sink, repo, phase)
                .await
                .then_some(config))
        }
    }
}

/// Same file as `worktree-setup-config-store.ts`.
fn read_local_script(
    data_dir: &Path,
    project_id: &str,
    phase: ScriptPhase,
) -> Result<Option<WorktreeScriptConfig>, String> {
    if project_id.is_empty()
        || !project_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
    {
        return Err("Invalid local project id".to_string());
    }
    let path: PathBuf = data_dir
        .join("local-project-setup")
        .join(project_id)
        .join(format!("{}.json", phase.as_str()));
    let raw = match std::fs::read(&path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(format!(
                "Could not read the worktree {} script: {err}",
                phase.as_str()
            ));
        }
    };
    serde_json::from_slice(&raw)
        .map(Some)
        .map_err(|_| format!("The saved worktree {} script is invalid", phase.as_str()))
}

/// An unreachable catalog means no script, as in the TypeScript daemon.
async fn read_shared_script(
    deps: &Arc<DaemonDependencies>,
    workspace_id: &WorkspaceId,
    repo: &str,
    owner: &LoroMetaSessionInfo,
    phase: ScriptPhase,
) -> Option<WorktreeScriptConfig> {
    let backend = deps.backend.clone()?;
    let requester = UserId(owner.owner_user_id.clone()?);
    let workspace = workspace_id.clone();
    let name = repo.to_owned();
    let scripts = tokio::task::spawn_blocking(move || {
        backend.github_worktree_script(&workspace, &requester, &name, phase.as_str())
    })
    .await
    .ok()?;
    match scripts {
        Ok(value) => value.and_then(|value| serde_json::from_value(value).ok()),
        Err(err) => {
            lody_telemetry::tracing::debug!(
                workspace_id = %workspace_id.0,
                error_code = err.code().as_str(),
                "worktree_setup.shared_script_unavailable"
            );
            None
        }
    }
}

/// An encrypted workspace never runs a script the machine owner has not approved. Approval of its
/// exact content is not readable here yet, so there the script is withheld and the reason shown.
async fn may_run_shared(
    deps: &Arc<DaemonDependencies>,
    sink: &LoroHistorySink,
    repo: &str,
    phase: ScriptPhase,
) -> bool {
    if matches!(
        deps.engine.read_workspace_security_mode(&sink.workspace_id),
        Ok(WorkspaceSecurityMode::Plaintext)
    ) {
        return true;
    }
    sink.record_agent_warning(
        "executionNeedsApproval",
        &format!(
            "The {} script of {repo} was not run on this machine. Its owner must approve the exact content first.",
            phase.as_str()
        ),
    )
    .await;
    false
}

/// Settles the turn as failed before any Agent starts, with the text the TypeScript daemon shows.
pub(crate) async fn fail_worktree_setup(
    sink: &LoroHistorySink,
    deps: &Arc<DaemonDependencies>,
    slot: &Arc<Mutex<SessionSlot>>,
    turn_id: &str,
    assistant_id: &str,
    message: &str,
) -> String {
    let message = format!("Running the worktree setup script failed: {message}");
    sink.record_chat_failed_notice(
        turn_id,
        assistant_id,
        &format!("worktree-setup-failed-{turn_id}"),
        "turn_pre_prompt_failed",
        &message,
        None,
    )
    .await;
    finish_loro_simple_failure(sink, &deps.clock, turn_id, assistant_id, &message).await;
    slot.lock().resolve_cancel_waiters();
    message
}
