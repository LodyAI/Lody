//! Diffs of a project group's main root, which holds several repositories and is none itself.
//!
//! Paths start with the member directory. The comparison's `base` and `head` list one commit per
//! repository, in the order of [`GroupRepository`] rows.

use super::{ResolvedCodeCollabSession, ResolvedV3Session};
use crate::project_group::ProjectRun;
use lody_ports::code_collab_v3_diff::CodeCollabV3VerifiedFileRead;
use lody_ports::{
    CODE_COLLAB_DIFF_MAX_RAW_BYTES, CodeCollabAllChangesScope, CodeCollabChangeSet,
    CodeCollabChangedPath, CodeCollabDiffUnavailableReason, CodeCollabErrorCode,
    CodeCollabFileRead, CodeCollabFilesPort, CodeCollabRpcError, CodeCollabRpcResult,
    CodeCollabV3DiffEntry, CodeCollabV3GitBase, CodeCollabV3GitChangeCandidate,
    CodeCollabV3GitChangeList, CodeCollabV3GitDiffError,
};
use std::path::Path;
use std::sync::Arc;

const COMMITS_PREFIX: &str = "group:";
const NO_COMMIT: &str = "-";
const MAX_V2_CHANGES: usize = 10_000;

/// Wire-facing `base` label matching TS (`"project"` for project groups rather than the
/// internal `"group:<sha>,..."` commit list).
pub(super) fn display_base(base: &str) -> &str {
    if base.starts_with(COMMITS_PREFIX) {
        "project"
    } else {
        base
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct GroupRepository {
    dir: String,
    base: String,
}

/// The repositories in a group's main root, sorted by directory.
pub(super) fn repositories(run: &ProjectRun) -> Arc<[GroupRepository]> {
    let mut rows: Vec<_> = run
        .members
        .values()
        .filter(|member| member.is_git())
        .map(|member| GroupRepository {
            dir: member.path.clone(),
            base: member.base.clone(),
        })
        .collect();
    rows.sort_by(|a, b| a.dir.cmp(&b.dir));
    rows.into()
}

/// A root directory with the repositories it holds, or `None` when it is a repository itself.
#[derive(Clone, Copy)]
pub(super) struct DiffRoot<'a> {
    pub(super) root: &'a Path,
    pub(super) group: Option<&'a [GroupRepository]>,
}

impl ResolvedV3Session {
    pub(super) fn diff_root(&self) -> DiffRoot<'_> {
        DiffRoot {
            root: &self.root,
            group: self.group.as_deref(),
        }
    }
}

impl ResolvedCodeCollabSession {
    pub(super) fn diff_root(&self) -> DiffRoot<'_> {
        DiffRoot {
            root: &self.root,
            group: self.group.as_deref(),
        }
    }
}

fn join_commits(commits: &[Option<String>]) -> String {
    let commits: Vec<&str> = commits
        .iter()
        .map(|commit| commit.as_deref().unwrap_or(NO_COMMIT))
        .collect();
    format!("{COMMITS_PREFIX}{}", commits.join(","))
}

fn split_commits(raw: &str) -> Vec<Option<&str>> {
    raw.strip_prefix(COMMITS_PREFIX)
        .unwrap_or_default()
        .split(',')
        .map(|commit| (commit != NO_COMMIT && !commit.is_empty()).then_some(commit))
        .collect()
}

fn stale(message: &str) -> CodeCollabRpcError {
    CodeCollabRpcError::new(CodeCollabErrorCode::Stale, message)
}

/// The repository a path belongs to, its row and the path inside it.
/// Matches the longest `repository.dir` prefix so nested submodule members win over parents.
fn locate<'a, 'p>(
    group: &'a [GroupRepository],
    path: &'p str,
) -> Option<(usize, &'a GroupRepository, &'p str)> {
    group
        .iter()
        .enumerate()
        .filter_map(|(index, repository)| {
            let rest = path.strip_prefix(&repository.dir)?.strip_prefix('/')?;
            Some((index, repository, rest))
        })
        .max_by_key(|(_, repository, _)| repository.dir.len())
}

impl DiffRoot<'_> {
    pub(super) fn resolve_v3_base(
        &self,
        files: &dyn CodeCollabFilesPort,
        scope: CodeCollabAllChangesScope,
    ) -> Result<CodeCollabV3GitBase, CodeCollabDiffUnavailableReason> {
        let Some(group) = self.group else {
            return files.resolve_v3_diff_base(self.root, scope, None);
        };
        let (mut bases, mut heads) = (Vec::new(), Vec::new());
        let mut failure = CodeCollabDiffUnavailableReason::NotAGitWorktree;
        for repository in group {
            let resolved = files.resolve_v3_diff_base(
                &self.root.join(&repository.dir),
                scope,
                Some(&repository.base),
            );
            match resolved {
                Ok(git) => {
                    bases.push(Some(git.base));
                    heads.push(Some(git.head));
                }
                // The other repositories stay reviewable; the list is marked incomplete.
                Err(reason) => {
                    failure = reason;
                    bases.push(None);
                    heads.push(None);
                }
            }
        }
        if bases.iter().all(Option::is_none) {
            return Err(failure);
        }
        Ok(CodeCollabV3GitBase {
            base: join_commits(&bases),
            head: join_commits(&heads),
        })
    }

    pub(super) fn list_v3_changes(
        &self,
        files: &dyn CodeCollabFilesPort,
        git: &CodeCollabV3GitBase,
        max_entries: usize,
    ) -> Result<CodeCollabV3GitChangeList, CodeCollabV3GitDiffError> {
        let Some(group) = self.group else {
            return files.list_v3_git_changes(self.root, &git.base, &git.head, max_entries);
        };
        let mut list = CodeCollabV3GitChangeList {
            base: git.base.clone(),
            head: git.head.clone(),
            entries: Vec::new(),
            limited_reason: None,
        };
        let commits = split_commits(&git.base)
            .into_iter()
            .zip(split_commits(&git.head));
        for (repository, commits) in group.iter().zip(commits) {
            let member = match commits {
                (Some(base), Some(head)) => files.list_v3_git_changes(
                    &self.root.join(&repository.dir),
                    base,
                    head,
                    max_entries.saturating_sub(list.entries.len()),
                ),
                _ => Err(CodeCollabV3GitDiffError::Unavailable(
                    CodeCollabDiffUnavailableReason::BaseUnavailable,
                )),
            };
            match member {
                Ok(member) => {
                    list.limited_reason = list.limited_reason.or(member.limited_reason);
                    list.entries.extend(
                        member
                            .entries
                            .into_iter()
                            .map(|item| prefixed(item, &repository.dir)),
                    );
                }
                Err(CodeCollabV3GitDiffError::Unavailable(_)) => {
                    list.limited_reason = Some("repository_unavailable".to_owned());
                }
                Err(busy) => return Err(busy),
            }
        }
        Ok(list)
    }

    pub(super) fn hydrate_v3_entries(
        &self,
        files: &dyn CodeCollabFilesPort,
        base: &str,
        items: &[CodeCollabV3GitChangeCandidate],
    ) -> CodeCollabRpcResult<Vec<CodeCollabV3DiffEntry>> {
        let max_raw_bytes = CODE_COLLAB_DIFF_MAX_RAW_BYTES;
        let Some(group) = self.group else {
            return files.hydrate_v3_git_diff_entries(self.root, base, items, max_raw_bytes);
        };
        let bases = split_commits(base);
        let mut entries = Vec::with_capacity(items.len());
        // Items are listed repository by repository.
        for run in items.chunk_by(|a, b| {
            locate(group, &a.path).map(|(i, _, _)| i) == locate(group, &b.path).map(|(i, _, _)| i)
        }) {
            let (index, repository, _) = run
                .first()
                .and_then(|item| locate(group, &item.path))
                .ok_or_else(|| stale("Project group repository changed."))?;
            let base = bases
                .get(index)
                .copied()
                .flatten()
                .ok_or_else(|| stale("Project group repository changed."))?;
            let stripped: Vec<_> = run
                .iter()
                .map(|item| stripped(item, &repository.dir))
                .collect();
            let member = files.hydrate_v3_git_diff_entries(
                &self.root.join(&repository.dir),
                base,
                &stripped,
                max_raw_bytes,
            )?;
            entries.extend(member.into_iter().map(|mut entry| {
                entry.path = format!("{}/{}", repository.dir, entry.path);
                entry.previous_path = entry
                    .previous_path
                    .map(|path| format!("{}/{path}", repository.dir));
                entry
            }));
        }
        Ok(entries)
    }

    /// Reads a blob by its content hash, from whichever repository of the group has it.
    pub(super) fn read_v3_blob(
        &self,
        files: &dyn CodeCollabFilesPort,
        oid: &str,
    ) -> CodeCollabRpcResult<CodeCollabV3VerifiedFileRead> {
        let read = |root: &Path| {
            files.read_v3_git_blob_verified(root, oid, CODE_COLLAB_DIFF_MAX_RAW_BYTES)
        };
        let Some(group) = self.group else {
            return read(self.root);
        };
        let mut last = Ok(CodeCollabV3VerifiedFileRead::Missing);
        for repository in group {
            last = read(&self.root.join(&repository.dir));
            if last.as_ref().is_ok_and(|found| {
                !matches!(
                    found,
                    CodeCollabV3VerifiedFileRead::Missing | CodeCollabV3VerifiedFileRead::Stale
                )
            }) {
                break;
            }
        }
        last
    }

    pub(super) fn resolve_base(
        &self,
        files: &dyn CodeCollabFilesPort,
        scope: CodeCollabAllChangesScope,
    ) -> Result<String, CodeCollabDiffUnavailableReason> {
        match self.group {
            None => files.resolve_diff_base(self.root, scope),
            Some(_) => self.resolve_v3_base(files, scope).map(|git| git.base),
        }
    }

    pub(super) fn list_changes(
        &self,
        files: &dyn CodeCollabFilesPort,
        scope: CodeCollabAllChangesScope,
    ) -> Result<CodeCollabChangeSet, CodeCollabDiffUnavailableReason> {
        if self.group.is_none() {
            return files.list_changes(self.root, scope);
        }
        let git = self.resolve_v3_base(files, scope)?;
        let transient = CodeCollabDiffUnavailableReason::TransientIo;
        let list = self
            .list_v3_changes(files, &git, MAX_V2_CHANGES)
            .map_err(|_| transient)?;
        let entries = self
            .hydrate_v3_entries(files, &git.base, &list.entries)
            .map_err(|_| transient)?;
        Ok(CodeCollabChangeSet {
            base: git.base,
            paths: entries
                .into_iter()
                .map(|entry| CodeCollabChangedPath {
                    path: entry.path,
                    add: entry.add,
                    del: entry.del,
                })
                .collect(),
        })
    }

    pub(super) fn read_base_file(
        &self,
        files: &dyn CodeCollabFilesPort,
        base: &str,
        rel_path: &str,
    ) -> CodeCollabRpcResult<CodeCollabFileRead> {
        let max_raw_bytes = CODE_COLLAB_DIFF_MAX_RAW_BYTES;
        let Some(group) = self.group else {
            return files.read_git_base_file(self.root, base, rel_path, max_raw_bytes);
        };
        let Some((index, repository, inner)) = locate(group, rel_path) else {
            return Ok(CodeCollabFileRead::Missing);
        };
        let commit = split_commits(base)
            .get(index)
            .copied()
            .flatten()
            .ok_or_else(|| stale("Git tree is unavailable."))?;
        files.read_git_base_file(
            &self.root.join(&repository.dir),
            commit,
            inner,
            max_raw_bytes,
        )
    }

    pub(super) fn read_object(
        &self,
        files: &dyn CodeCollabFilesPort,
        oid: &str,
    ) -> CodeCollabRpcResult<Vec<u8>> {
        let Some(group) = self.group else {
            return files.read_git_object(self.root, oid);
        };
        let mut last = Err(stale("Git blob is unavailable."));
        for repository in group {
            last = files.read_git_object(&self.root.join(&repository.dir), oid);
            if last.is_ok() {
                break;
            }
        }
        last
    }
}

fn join_raw(dir: &str, path: &[u8]) -> Vec<u8> {
    [dir.as_bytes(), b"/", path].concat()
}

fn prefixed(mut item: CodeCollabV3GitChangeCandidate, dir: &str) -> CodeCollabV3GitChangeCandidate {
    item.raw_path = join_raw(dir, &item.raw_path);
    item.raw_previous_path = item
        .raw_previous_path
        .as_deref()
        .map(|path| join_raw(dir, path));
    item.path = format!("{dir}/{}", item.path);
    item.previous_path = item.previous_path.map(|path| format!("{dir}/{path}"));
    item
}

fn stripped(item: &CodeCollabV3GitChangeCandidate, dir: &str) -> CodeCollabV3GitChangeCandidate {
    let skip = dir.len() + 1;
    let mut item = item.clone();
    item.raw_path.drain(..skip);
    if let Some(raw) = &mut item.raw_previous_path {
        raw.drain(..skip);
    }
    item.path.drain(..skip);
    if let Some(path) = &mut item.previous_path {
        path.drain(..skip);
    }
    item
}
