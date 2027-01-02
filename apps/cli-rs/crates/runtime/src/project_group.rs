//! Sessions of a project group: several repositories in one working directory.
//!
//! `SessionMeta.projectRun` is written once by the client that created the session and
//! afterwards only by the machine that runs it. The directory layout, branch names and stored
//! fields are those of the TypeScript daemon, so a session opens under either engine.

use crate::DaemonDependencies;
use crate::loro_workdir::{authorize_github_checkout, github_checkout_environment};
use crate::worktree_setup::{ProjectGroupSetupMember, ProjectGroupSetupPlan, ScriptProject};
use lody_ports::{
    AcpAdditionalDirectoriesResolver, DataPlaneRoom, DataPlaneSyncPort, ErrorCode, LocalProjectId,
    LoroMetaSessionInfo, PortError, PortResult, ProjectGroupCheckout, ProjectGroupLocalRoot,
    ProjectGroupMemberState, ProjectGroupSource, ProjectGroupSubmoduleTarget, ProjectGroupWorktree,
    SessionId, WorkspaceId,
};
use lody_telemetry::ResultObserveExt as _;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Number, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Weak};
use tokio::task::JoinSet;

const PARALLEL_MEMBERS: usize = 4;
const DEFAULT_BASE: &str = "HEAD";
const SUBMODULE_BASE: &str = "gitlink";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectRun {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instructions: Option<String>,
    pub root: String,
    pub members: BTreeMap<String, ProjectRunMember>,
    #[serde(flatten)]
    extra: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectRunMember {
    o: Number,
    pub src: MemberSource,
    placement: MemberPlacement,
    pub path: String,
    pub base: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access: Option<MemberAccess>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_full_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository_checkout: Option<RepositoryCheckout>,
    /// Observations and fields this version does not know, kept as they are.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum MemberSource {
    Github {
        repo_full_name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        repo_id: Option<Number>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        base_branch: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prefer_local: Option<bool>,
    },
    Local {
        machine_id: String,
        local_project_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        base_branch: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum MemberPlacement {
    Root { dir: String },
    Submodule { parent: String, path: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum MemberAccess {
    Worktree,
    Additional,
    Link,
}

/// Which copy of the repository holds this session's branch; decided once.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum RepositoryCheckout {
    Github,
    Local {
        machine_id: String,
        local_project_id: String,
    },
}

fn unavailable(message: impl Into<String>) -> PortError {
    PortError::with_code(ErrorCode::WorkdirUnavailable, message)
}

fn is_safe_segment(raw: &str) -> bool {
    let stem = raw.split('.').next().unwrap_or(raw).to_ascii_lowercase();
    let numbered = |prefix: &str| {
        stem.strip_prefix(prefix)
            .is_some_and(|n| n.len() == 1 && matches!(n.as_bytes()[0], b'1'..=b'9'))
    };
    !raw.is_empty()
        && !raw.ends_with(['.', ' '])
        && !raw
            .chars()
            .any(|c| u32::from(c) < 32 || "\\<>:\"|?*/".contains(c))
        && !raw.eq_ignore_ascii_case(".git")
        && !raw.to_ascii_lowercase().starts_with(".git.")
        && !matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
        && !numbered("com")
        && !numbered("lpt")
}

fn is_safe_rel_path(raw: &str) -> bool {
    !raw.is_empty() && !raw.starts_with('/') && raw.split('/').all(is_safe_segment)
}

fn is_member_id(raw: &str) -> bool {
    raw.starts_with(|c: char| c.is_ascii_alphanumeric())
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

impl ProjectRunMember {
    /// Members that are plain directories have no branch, base or diff.
    pub(crate) fn is_git(&self) -> bool {
        !matches!(
            self.access,
            Some(MemberAccess::Additional | MemberAccess::Link)
        )
    }
}

impl ProjectRun {
    /// `Ok(None)` when the session is not a project group. A group this version cannot run is
    /// an error, so it never falls back to its first repository alone.
    pub(crate) fn from_fields(fields: &Map<String, Value>) -> PortResult<Option<Self>> {
        let Some(raw) = fields.get("projectRun").filter(|raw| !raw.is_null()) else {
            return Ok(None);
        };
        let run: Self = serde_json::from_value(raw.clone())
            .map_err(|_| unavailable("Project group metadata is invalid"))?;
        run.validate()?;
        Ok(Some(run))
    }

    fn validate(&self) -> PortResult<()> {
        let mut dirs = BTreeSet::new();
        let mut sources = BTreeSet::new();
        let mut orders = BTreeSet::new();
        let has_cycle = |start: &str| {
            let mut seen = BTreeSet::new();
            let mut cur = start;
            while let Some(member) = self.members.get(cur) {
                if !seen.insert(cur) {
                    return true;
                }
                match &member.placement {
                    MemberPlacement::Root { .. } => return false,
                    MemberPlacement::Submodule { parent, .. } => cur = parent.as_str(),
                }
            }
            true
        };
        let valid = self.members.len() >= 2
            && !self.id.is_empty()
            && self.root.starts_with("project-")
            && self.root.ends_with(&format!("-{}", self.id))
            && is_safe_segment(&self.root)
            && self.members.iter().all(|(id, member)| {
                let placed = match &member.placement {
                    MemberPlacement::Root { dir } => is_safe_segment(dir) && member.path == *dir,
                    MemberPlacement::Submodule { parent, path } => {
                        is_safe_rel_path(path)
                            && !has_cycle(id)
                            && self
                                .members
                                .get(parent)
                                .is_some_and(|p| member.path == format!("{}/{}", p.path, path))
                    }
                };
                is_member_id(id)
                    && placed
                    && !member.base.is_empty()
                    && dirs.insert(member.path.to_lowercase())
                    && orders.insert(member.o.to_string())
                    && sources.insert(match &member.src {
                        MemberSource::Github { repo_full_name, .. } => {
                            repo_full_name.to_lowercase()
                        }
                        MemberSource::Local {
                            machine_id,
                            local_project_id,
                            ..
                        } => format!("{machine_id}\n{local_project_id}"),
                    })
            });
        if !valid {
            return Err(unavailable("Project group metadata is invalid"));
        }
        Ok(())
    }

    pub(crate) fn ordered(&self) -> Vec<(&String, &ProjectRunMember)> {
        let mut members: Vec<_> = self.members.iter().collect();
        members.sort_by(|(_, a), (_, b)| {
            a.o.as_f64()
                .partial_cmp(&b.o.as_f64())
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        members
    }

    /// The single-repository fields older readers use, published with the same snapshot.
    pub(crate) fn meta_patch(&self) -> PortResult<BTreeMap<String, Value>> {
        let run = serde_json::to_value(self)
            .map_err(|_| unavailable("Project group metadata is invalid"))?;
        let mut patch = BTreeMap::from([("projectRun".to_owned(), run)]);
        let Some((_, first)) = self.ordered().into_iter().next() else {
            return Ok(patch);
        };
        let mut project = Map::new();
        match &first.src {
            MemberSource::Github { repo_full_name, .. } => {
                project.insert("kind".into(), "github".into());
                project.insert("repoFullName".into(), repo_full_name.clone().into());
                project.insert("branch".into(), first.base.clone().into());
                patch.insert("repoFullName".into(), repo_full_name.clone().into());
            }
            MemberSource::Local {
                local_project_id, ..
            } => {
                project.insert("kind".into(), "local".into());
                project.insert("localProjectId".into(), local_project_id.clone().into());
                if first.is_git() {
                    project.insert("branch".into(), first.base.clone().into());
                }
                project.insert("useWorktree".into(), first.is_git().into());
                if let Some(name) = &first.repo_full_name {
                    project.insert("githubRepoFullName".into(), name.clone().into());
                    patch.insert("repoFullName".into(), name.clone().into());
                }
            }
        }
        patch.insert("project".into(), Value::Object(project));
        patch.insert("isWorktree".into(), first.is_git().into());
        if let Some(branch) = &first.branch {
            patch.insert("branchName".into(), branch.clone().into());
        }
        Ok(patch)
    }

    /// What an agent has to know about the directory it starts in.
    pub(crate) fn prompt_context(&self) -> String {
        let quote = |raw: &str| Value::from(raw).to_string();
        let members: Vec<String> = self
            .ordered()
            .into_iter()
            .map(|(id, member)| {
                let source = match &member.src {
                    MemberSource::Github { repo_full_name, .. } => {
                        let local = matches!(
                            member.repository_checkout,
                            Some(RepositoryCheckout::Local { .. })
                        );
                        let note = if local {
                            ", local copy, native Git/GitHub credentials"
                        } else {
                            ""
                        };
                        format!("{repo_full_name}{note}")
                    }
                    _ if member.is_git() => "local repository".to_owned(),
                    _ => "non-Git directory, not isolated".to_owned(),
                };
                let access = match member.access {
                    Some(MemberAccess::Link) => "link".to_owned(),
                    Some(MemberAccess::Additional) => format!(
                        "additional; additional directory member:{id} supplied to the Provider"
                    ),
                    _ => format!("worktree; base {}", quote(&member.base)),
                };
                format!(
                    "- {}: {} ({source}), access {access}",
                    quote(id),
                    quote(&member.path)
                )
            })
            .collect();
        let instructions = self
            .instructions
            .as_deref()
            .filter(|text| !text.is_empty())
            .map(|text| format!("\n\nProject group instructions:\n{text}"))
            .unwrap_or_default();
        format!(
            "\n\nProject group: {}\nMembers are listed below. Run Git only in worktree members. \
             Non-Git directory members are not isolated and modify their registered original \
             directory directly:\n{}{instructions}",
            quote(&self.name),
            members.join("\n")
        )
    }
}

pub(crate) async fn read_project_run(
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<Option<ProjectRun>> {
    let dp = Arc::clone(data_plane);
    let ws = workspace_id.clone();
    let sid = session_id.to_owned();
    let fields = blocking(move || dp.read_session_meta_fields_map(&ws, &sid)).await?;
    fields.map_or(Ok(None), |fields| ProjectRun::from_fields(&fields))
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> PortResult<T> + Send + 'static,
) -> PortResult<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|_| unavailable("Project group task failed"))?
        .map_err(|err| unavailable(err.message()))
}

pub(crate) struct ResolvedProjectGroupWorkdir {
    pub cwd: PathBuf,
    pub setup: Option<ProjectGroupSetupPlan>,
}

/// Resolves the session's group directory, creating what is missing of it.
/// `None` when the session does not belong to a project group.
pub(crate) async fn resolve_project_group_workdir(
    deps: &Arc<DaemonDependencies>,
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    meta: &LoroMetaSessionInfo,
    create: bool,
) -> PortResult<Option<ResolvedProjectGroupWorkdir>> {
    let Some(run) = read_project_run(data_plane, workspace_id, &meta.session_id).await? else {
        return Ok(None);
    };
    if !create {
        let port = Arc::clone(&deps.worktree);
        let sid = SessionId(meta.session_id.clone());
        return blocking(move || port.project_group_dir(&run.root, &sid, false))
            .await?
            .ok_or_else(|| unavailable("Project group directory does not exist"))
            .map(|cwd| Some(ResolvedProjectGroupWorkdir { cwd, setup: None }));
    }
    let group = Group {
        deps: Arc::clone(deps),
        data_plane: Arc::clone(data_plane),
        workspace_id: workspace_id.clone(),
        meta: meta.clone(),
        session_id: SessionId(meta.session_id.clone()),
    };
    // Stopping the turn must not abandon half of the work or let a second turn start it again,
    // so it finishes on its own and the next turn waits for it.
    lody_task_scope::spawn_tracked_named("runtime.project_group_sync", async move {
        let lock = session_lock(&group.session_id.0);
        let _guard = lock.lock().await;
        group.materialize().await
    })
    .await
    .map_err(|_| unavailable("Project group task failed"))?
    .map(Some)
}

fn session_lock(session_id: &str) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: LazyLock<parking_lot::Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>> =
        LazyLock::new(Default::default);
    let mut locks = LOCKS.lock();
    if let Some(lock) = locks.get(session_id).and_then(Weak::upgrade) {
        return lock;
    }
    locks.retain(|_, lock| lock.strong_count() > 0);
    let lock = Arc::new(tokio::sync::Mutex::new(()));
    locks.insert(session_id.to_owned(), Arc::downgrade(&lock));
    lock
}

enum MemberTarget {
    Directory(PathBuf),
    Repository {
        source: ProjectGroupSource,
        expected_url: String,
    },
}

struct Group {
    deps: Arc<DaemonDependencies>,
    data_plane: Arc<dyn DataPlaneSyncPort>,
    workspace_id: WorkspaceId,
    meta: LoroMetaSessionInfo,
    session_id: SessionId,
}

enum MaterializedMember {
    Directory { linked: bool },
    Worktree(ProjectGroupWorktree),
}

/// Builds an ACP startup callback that reconciles non-Git project-group directory members
/// once `sessionCapabilities.additionalDirectories` is negotiated, returning the extra
/// directory paths to pass to the Agent when supported.
pub(crate) fn additional_directories_resolver(
    deps: &Arc<DaemonDependencies>,
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    group_dir: &Path,
) -> Option<AcpAdditionalDirectoriesResolver> {
    let fields = data_plane
        .read_session_meta_fields_map(workspace_id, session_id)
        .ok()??;
    let owner_sid = fields
        .get("parentSessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(session_id)
        .to_owned();
    let owner_fields = if owner_sid == session_id {
        fields
    } else {
        data_plane
            .read_session_meta_fields_map(workspace_id, &owner_sid)
            .ok()??
    };
    let run = ProjectRun::from_fields(&owner_fields).ok()??;
    if !run.members.values().any(|m| !m.is_git()) {
        return None;
    }

    let deps = Arc::clone(deps);
    let dp = Arc::clone(data_plane);
    let ws = workspace_id.clone();
    let group_dir = group_dir.to_path_buf();
    Some(AcpAdditionalDirectoriesResolver::new(move |supported| {
        let Some(fresh_fields) = dp.read_session_meta_fields_map(&ws, &owner_sid)? else {
            return Ok(Vec::new());
        };
        let Some(mut run) = ProjectRun::from_fields(&fresh_fields)? else {
            return Ok(Vec::new());
        };
        let mut dirs = Vec::new();
        let mut changed = false;
        for member in run.members.values_mut() {
            if member.is_git() {
                continue;
            }
            let MemberSource::Local {
                machine_id,
                local_project_id,
                ..
            } = &member.src
            else {
                continue;
            };
            if machine_id != &deps.machine_id.0 {
                continue;
            }
            let root = dp
                .read_local_project_root(&ws, &deps.machine_id.0, local_project_id)
                .ok()
                .flatten()
                .or_else(|| {
                    crate::project_ops::get_session_project(
                        &deps,
                        &ws,
                        &LocalProjectId(local_project_id.clone()),
                    )
                    .ok()
                    .flatten()
                    .map(|p| p.root_path)
                });
            let Some(root) = root else {
                continue;
            };
            let canonical = std::fs::canonicalize(&root)
                .map_err(|_| unavailable("Project group directory member is unavailable"))?;
            let linked = deps.worktree.reconcile_project_group_member_link(
                &group_dir,
                &member.path,
                &canonical,
                supported,
            )?;
            let next_access = if linked {
                MemberAccess::Link
            } else {
                MemberAccess::Additional
            };
            if member.access != Some(next_access) {
                member.access = Some(next_access);
                changed = true;
            }
            if supported {
                dirs.push(canonical.to_string_lossy().into_owned());
            }
        }
        if changed {
            dp.update_loro_session_meta_fields(&ws, &owner_sid, &run.meta_patch()?)?;
        }
        Ok(if supported { dirs } else { Vec::new() })
    }))
}

impl Group {
    async fn materialize(&self) -> PortResult<ResolvedProjectGroupWorkdir> {
        // Read again: the previous holder of the lock may have finished the work.
        let mut run = read_project_run(&self.data_plane, &self.workspace_id, &self.session_id.0)
            .await?
            .ok_or_else(|| unavailable("Project group metadata is missing"))?;
        let port = Arc::clone(&self.deps.worktree);
        let (root, sid) = (run.root.clone(), self.session_id.clone());
        let dir = blocking(move || port.project_group_dir(&root, &sid, true))
            .await?
            .ok_or_else(|| unavailable("Project group directory is unavailable"))?;
        // An existing group opens without its remotes and without the original projects.
        if self.refresh_existing(&dir, &mut run).await? {
            let setup = build_setup_plan(&self.meta, &run, &BTreeSet::new(), Vec::new());
            return Ok(ResolvedProjectGroupWorkdir {
                cwd: dir,
                setup: Some(setup),
            });
        }

        let targets: HashMap<String, MemberTarget> =
            self.resolve_members(&mut run).await?.into_iter().collect();
        // Record the chosen copies before the first branch exists, so a retry never picks
        // another copy and leaves that branch behind.
        self.publish(&run).await?;
        let mut pending: BTreeSet<String> = targets.keys().cloned().collect();
        let mut targets = targets;
        let mut in_flight_parents: BTreeSet<String> = BTreeSet::new();
        let mut running = JoinSet::new();
        let mut failures = Vec::new();
        let mut newly_created = BTreeSet::new();
        let mut base_refresh_notices = Vec::new();
        loop {
            let ready: Vec<String> = pending
                .iter()
                .filter(|id| {
                    let member = &run.members[*id];
                    match &member.placement {
                        MemberPlacement::Root { .. } => true,
                        MemberPlacement::Submodule { parent, .. } => {
                            !pending.contains(parent) && !in_flight_parents.contains(parent)
                        }
                    }
                })
                .take(PARALLEL_MEMBERS.saturating_sub(running.len()))
                .cloned()
                .collect();
            for id in ready {
                let member = run.members[&id].clone();
                let Some(target) = targets.remove(&id) else {
                    continue;
                };
                let submodule_parent = match &member.placement {
                    MemberPlacement::Root { .. } => None,
                    MemberPlacement::Submodule { parent, path } => {
                        if !in_flight_parents.insert(parent.clone()) {
                            targets.insert(id, target);
                            continue;
                        }
                        let parent_dir = run.members[parent].path.clone();
                        Some((parent.clone(), parent_dir, path.clone()))
                    }
                };
                let (port, dir, sid) = (
                    Arc::clone(&self.deps.worktree),
                    dir.clone(),
                    self.session_id.clone(),
                );
                let now_ms = i64::try_from(self.deps.clock.now_epoch_ms().0).unwrap_or(i64::MAX);
                let parent_key = submodule_parent.as_ref().map(|(p, _, _)| p.clone());
                running.spawn_blocking(move || {
                    let created = match target {
                        MemberTarget::Directory(target) => port
                            .reconcile_project_group_member_link(&dir, &member.path, &target, true)
                            .map(|linked| MaterializedMember::Directory { linked }),
                        MemberTarget::Repository {
                            source,
                            expected_url,
                        } => {
                            let submodule =
                                submodule_parent.map(|(_, parent_dir, submodule_path)| {
                                    ProjectGroupSubmoduleTarget {
                                        parent_dir,
                                        submodule_path,
                                        expected_url,
                                    }
                                });
                            port.checkout_project_group_member(
                                &dir,
                                &sid,
                                ProjectGroupCheckout {
                                    source,
                                    dir: member.path.clone(),
                                    base: Some(member.base).filter(|base| {
                                        base != DEFAULT_BASE && base != SUBMODULE_BASE
                                    }),
                                    restore: member.branch,
                                    submodule,
                                    now_ms,
                                },
                            )
                            .map(MaterializedMember::Worktree)
                        }
                    };
                    (id, member.path, parent_key, created)
                });
            }
            // Members already started run to completion even after another one failed.
            let Some(finished) = running.join_next().await else {
                if !pending.is_empty() && failures.is_empty() {
                    failures.push("Project group has unresolved member dependencies".to_owned());
                }
                break;
            };
            let (id, path, parent_key, created) =
                finished.map_err(|_| unavailable("Project group task failed"))?;
            if let Some(parent) = parent_key {
                in_flight_parents.remove(&parent);
            }
            match created {
                Ok(worktree) => {
                    pending.remove(&id);
                    if let MaterializedMember::Worktree(wt) = &worktree {
                        if !wt.existed {
                            newly_created.insert(id.clone());
                        }
                        if let Some(notice) = &wt.local_base_notice {
                            base_refresh_notices.push((
                                notice.source.clone(),
                                format!("{path}: {}", notice.message),
                            ));
                        }
                    }
                    if let Some(member) = run.members.get_mut(&id) {
                        record_member(member, worktree);
                    }
                    if let Err(err) = self.publish(&run).await {
                        failures.push(err.message().to_owned());
                    }
                }
                Err(err) => {
                    pending.remove(&id);
                    failures.push(format!("{path}: {}", err.message()));
                }
            }
        }
        if failures.is_empty() {
            let setup = build_setup_plan(&self.meta, &run, &newly_created, base_refresh_notices);
            Ok(ResolvedProjectGroupWorkdir {
                cwd: dir,
                setup: Some(setup),
            })
        } else {
            Err(unavailable(format!(
                "Project member preparation failed ({})",
                failures.join("; ")
            )))
        }
    }

    /// Whether every member is already there.
    async fn refresh_existing(&self, dir: &Path, run: &mut ProjectRun) -> PortResult<bool> {
        let created = run.members.values().all(|member| match member.access {
            Some(MemberAccess::Worktree) => {
                member.branch.is_some()
                    && member.base != DEFAULT_BASE
                    && member.base != SUBMODULE_BASE
            }
            Some(MemberAccess::Link | MemberAccess::Additional) => true,
            _ => false,
        });
        if !created {
            return Ok(false);
        }
        let mut changed = false;
        for member in run.members.values_mut() {
            let (port, dir, path) = (
                Arc::clone(&self.deps.worktree),
                dir.to_path_buf(),
                member.path.clone(),
            );
            if let (
                false,
                MemberSource::Local {
                    local_project_id, ..
                },
            ) = (member.is_git(), &member.src)
            {
                if member.access == Some(MemberAccess::Link) {
                    let link = async {
                        let target = self.local_root(local_project_id).await?;
                        blocking(move || port.link_project_group_member(&dir, &path, &target)).await
                    };
                    link.await.log_warn_if_err("project_group.repair_link");
                }
                continue;
            }
            let state = blocking(move || port.inspect_project_group_member(&dir, &path)).await?;
            let ProjectGroupMemberState::Ready { branch } = state else {
                return Ok(false);
            };
            if branch.is_some() && branch != member.branch {
                member.branch = branch;
                changed = true;
            }
        }
        if changed {
            self.publish(run).await?;
        }
        Ok(true)
    }

    async fn publish(&self, run: &ProjectRun) -> PortResult<()> {
        let mut run = run.clone();
        let (dp, ws, sid) = (
            Arc::clone(&self.data_plane),
            self.workspace_id.clone(),
            self.session_id.0.clone(),
        );
        blocking(move || {
            // Diff totals are published on their own and may be newer than this snapshot.
            if let Some(fields) = dp.read_session_meta_fields_map(&ws, &sid)?
                && let Some(current) = ProjectRun::from_fields(&fields)?
            {
                for (id, member) in &mut run.members {
                    if let Some(diff) = current.members.get(id).and_then(|m| m.extra.get("diff"))
                        && member.is_git()
                    {
                        member.extra.insert("diff".into(), diff.clone());
                    }
                }
            }
            dp.update_loro_session_meta_fields(&ws, &sid, &run.meta_patch()?)
        })
        .await
    }

    async fn local_root(&self, project_id: &str) -> PortResult<PathBuf> {
        let deps = Arc::clone(&self.deps);
        let dp = Arc::clone(&self.data_plane);
        let ws = self.workspace_id.clone();
        let id = project_id.to_owned();
        blocking(move || {
            if let Ok(Some(root)) = dp.read_local_project_root(&ws, &deps.machine_id.0, &id) {
                return Ok(root);
            }
            crate::project_ops::get_session_project(&deps, &ws, &LocalProjectId(id))?
                .map(|project| project.root_path)
                .ok_or_else(|| unavailable("Project group member is unavailable"))
        })
        .await
    }

    async fn inspect_root(&self, project_id: &str) -> PortResult<ProjectGroupLocalRoot> {
        let root = self.local_root(project_id).await?;
        let port = Arc::clone(&self.deps.worktree);
        blocking(move || port.resolve_project_group_local_root(&root)).await
    }

    /// Resolves every member before anything is created and fills in the recorded choices.
    async fn resolve_members(
        &self,
        run: &mut ProjectRun,
    ) -> PortResult<Vec<(String, MemberTarget)>> {
        let mut targets = Vec::new();
        let mut roots = BTreeSet::new();
        let mut names = BTreeSet::new();
        for (id, member) in &mut run.members {
            let (repository, local_project_id) = match &member.src {
                MemberSource::Local {
                    machine_id,
                    local_project_id,
                    ..
                } => {
                    self.require_this_machine(machine_id)?;
                    (None, Some(local_project_id.clone()))
                }
                MemberSource::Github {
                    repo_full_name,
                    prefer_local,
                    ..
                } => {
                    let local = match &member.repository_checkout {
                        Some(RepositoryCheckout::Local {
                            machine_id,
                            local_project_id,
                        }) => {
                            self.require_this_machine(machine_id)?;
                            Some(local_project_id.clone())
                        }
                        None if *prefer_local == Some(true) => {
                            self.find_local_copy(repo_full_name).await?
                        }
                        _ => None,
                    };
                    (Some(repo_full_name.clone()), local)
                }
            };
            let not_here = |repository: &str| {
                unavailable(format!(
                    "Repository {repository} is not on this machine; untick this member or add a \
                     local copy."
                ))
            };
            let prefer_local = matches!(
                member.src,
                MemberSource::Github {
                    prefer_local: Some(true),
                    ..
                }
            );
            let target = match (local_project_id, repository) {
                (Some(project_id), repository) => {
                    let found = self.inspect_root(&project_id).await.map_err(|err| {
                        unavailable(format!("{}: {}", member.path, err.message()))
                    })?;
                    if let Some(expected) = &repository
                        && !found
                            .github_repo_full_name
                            .as_ref()
                            .is_some_and(|name| name.eq_ignore_ascii_case(expected))
                    {
                        return Err(not_here(expected));
                    }
                    if !roots.insert(found.root.clone()) {
                        return Err(unavailable(
                            "Project group contains the same Git root more than once",
                        ));
                    }
                    if repository.is_some() {
                        member.repository_checkout = Some(RepositoryCheckout::Local {
                            machine_id: self.deps.machine_id.0.clone(),
                            local_project_id: project_id,
                        });
                    }
                    if found.is_git {
                        let expected_url =
                            if let Some(name) = repository.or(found.github_repo_full_name) {
                                member.repo_full_name = Some(name.clone());
                                format!("https://github.com/{name}.git")
                            } else {
                                found.root.to_string_lossy().into_owned()
                            };
                        let repo_id = crate::loro_workdir::ts_local_repo_keys(&found.root)
                            .into_iter()
                            .next()
                            .ok_or_else(|| unavailable("Project group member is unavailable"))?;
                        MemberTarget::Repository {
                            source: ProjectGroupSource::Local {
                                repo_id,
                                root: found.root,
                            },
                            expected_url,
                        }
                    } else {
                        if matches!(member.placement, MemberPlacement::Submodule { .. }) {
                            return Err(unavailable(
                                "Non-Git project group members cannot be submodules",
                            ));
                        }
                        MemberTarget::Directory(found.root)
                    }
                }
                (None, Some(repository)) => {
                    if prefer_local && self.deps.backend.is_none() {
                        return Err(not_here(&repository));
                    }
                    if prefer_local {
                        member.repository_checkout = Some(RepositoryCheckout::Github);
                    }
                    member.repo_full_name = Some(repository.clone());
                    let credential = authorize_github_checkout(
                        &self.deps,
                        &self.workspace_id,
                        &self.meta,
                        &repository,
                    )
                    .await
                    .map_err(|err| unavailable(err.message()))?;
                    if credential
                        .as_ref()
                        .is_some_and(|c| !c.repository.eq_ignore_ascii_case(&repository))
                    {
                        return Err(unavailable("GitHub credential repository mismatch"));
                    }
                    let expected_url = format!("https://github.com/{repository}.git");
                    MemberTarget::Repository {
                        source: ProjectGroupSource::Github {
                            environment: credential.as_ref().map(github_checkout_environment),
                            repository,
                        },
                        expected_url,
                    }
                }
                (None, None) => return Err(unavailable("Project group member is unavailable")),
            };
            if let (MemberTarget::Repository { .. }, Some(name)) = (&target, &member.repo_full_name)
                && !names.insert(name.to_lowercase())
            {
                return Err(unavailable("Project group contains duplicate repositories"));
            }
            targets.push((id.clone(), target));
        }
        Ok(targets)
    }

    fn require_this_machine(&self, machine_id: &str) -> PortResult<()> {
        if machine_id == self.deps.machine_id.0 {
            Ok(())
        } else {
            Err(unavailable(
                "Project group member belongs to another machine",
            ))
        }
    }

    /// The most recently opened local project that really is a copy of `repository`.
    async fn find_local_copy(&self, repository: &str) -> PortResult<Option<String>> {
        let (dp, ws) = (Arc::clone(&self.data_plane), self.workspace_id.clone());
        let room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, self.deps.machine_id.0),
        };
        let rows = blocking(move || dp.flock_scan_prefix(&ws, &room, &["localProject"])).await?;
        let mut candidates: Vec<(f64, String)> = rows
            .iter()
            .filter(|(_, row)| {
                row.get("githubRepoFullName")
                    .and_then(Value::as_str)
                    .is_some_and(|name| name.eq_ignore_ascii_case(repository))
            })
            .filter_map(|(key, row)| {
                let id = row
                    .get("id")
                    .and_then(Value::as_str)
                    .or_else(|| key.get(1).map(String::as_str))?;
                let opened = row
                    .get("lastOpenedAtMs")
                    .and_then(Value::as_f64)
                    .or_else(|| row.get("createdAtMs").and_then(Value::as_f64));
                Some((opened.unwrap_or(0.0), id.to_owned()))
            })
            .collect();
        candidates.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        for (_, id) in candidates {
            if let Ok(found) = self.inspect_root(&id).await
                && found
                    .github_repo_full_name
                    .is_some_and(|name| name.eq_ignore_ascii_case(repository))
            {
                return Ok(Some(id));
            }
        }
        Ok(None)
    }
}

fn build_setup_plan(
    owner: &LoroMetaSessionInfo,
    run: &ProjectRun,
    newly_created: &BTreeSet<String>,
    base_refresh_notices: Vec<(String, String)>,
) -> ProjectGroupSetupPlan {
    // Parent repositories must run setup before their submodule children even if a child has a smaller `o`.
    let ordered = run.ordered();
    let mut setup_pending: BTreeSet<&str> = ordered.iter().map(|(id, _)| id.as_str()).collect();
    let mut setup_order = Vec::with_capacity(ordered.len());
    while !setup_pending.is_empty() {
        let mut progressed = false;
        for &(id, member) in &ordered {
            if !setup_pending.contains(id.as_str()) {
                continue;
            }
            if let MemberPlacement::Submodule { parent, .. } = &member.placement
                && setup_pending.contains(parent.as_str())
            {
                continue;
            }
            setup_pending.remove(id.as_str());
            setup_order.push((id, member));
            progressed = true;
        }
        if !progressed {
            break;
        }
    }
    let members = setup_order
        .into_iter()
        .filter(|(_, member)| member.is_git())
        .map(|(id, member)| {
            let local_project_id = match (&member.src, &member.repository_checkout) {
                (
                    MemberSource::Local {
                        local_project_id, ..
                    },
                    _,
                ) => Some(local_project_id.clone()),
                (
                    MemberSource::Github { .. },
                    Some(RepositoryCheckout::Local {
                        local_project_id, ..
                    }),
                ) => Some(local_project_id.clone()),
                _ => None,
            };
            let script_project = match (&member.src, local_project_id) {
                (_, Some(id)) => ScriptProject::Local(id),
                (MemberSource::Github { repo_full_name, .. }, None) => {
                    ScriptProject::Github(repo_full_name.clone())
                }
                _ => ScriptProject::None,
            };
            let repo_full_name = match &member.src {
                MemberSource::Github { repo_full_name, .. } => Some(repo_full_name.clone()),
                _ => member.repo_full_name.clone(),
            };
            ProjectGroupSetupMember {
                path: member.path.clone(),
                branch: member.branch.clone().unwrap_or_default(),
                script_project,
                repo_full_name,
                existed: !newly_created.contains(id),
            }
        })
        .collect();
    ProjectGroupSetupPlan {
        owner: owner.clone(),
        members,
        base_refresh_notices,
    }
}

fn record_member(member: &mut ProjectRunMember, materialized: MaterializedMember) {
    match materialized {
        MaterializedMember::Directory { linked } => {
            member.access = Some(if linked {
                MemberAccess::Link
            } else {
                MemberAccess::Additional
            });
            member.branch = None;
            member.repo_full_name = None;
            for observation in ["dirty", "unpushed", "diff"] {
                member.extra.remove(observation);
            }
        }
        MaterializedMember::Worktree(worktree) => {
            member.access = Some(MemberAccess::Worktree);
            if worktree.branch.is_some() {
                member.branch = worktree.branch;
            }
            if let Some(base) = worktree.base {
                member.base = base;
            }
        }
    }
}
