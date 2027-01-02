use lody_ports::{
    BranchListQuery, DiffCaptureScope, DiffStorePort, LocalProjectId, PortErrorKind, SessionId,
    TurnDiffCompression, TurnDiffEventInput, TurnId, WorkspaceId, WorktreePort,
};
use lody_worktree::{
    GitWorktreeManager, LocalTurnDiffStore, ReconstructedSnapshotPair, SqliteTurnDiffStore,
    TrackedLatestText, TurnDiffStoreConfig, scan_directory_parallel,
};
use rusqlite::Connection;
use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};

fn run_git(dir: &Path, args: &[&str]) {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
}

fn init_git_repo(dir: &Path) {
    fs::create_dir_all(dir).unwrap();
    fs::write(dir.join("README.md"), "init\n").unwrap();
    run_git(dir, &["init", "--initial-branch=main"]);
    run_git(dir, &["add", "README.md"]);
    run_git(
        dir,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@lody.invalid",
            "-c",
            "commit.gpgSign=false",
            "commit",
            "-m",
            "init",
        ],
    );
}

#[test]
fn worktree_uses_repos_layout_retains_dirty_tree_on_release_and_removes_clean_tree() {
    let temp = tempfile::tempdir().unwrap();
    let repo_a = temp.path().join("repo-a");
    init_git_repo(&repo_a);

    let repos_root = temp.path().join("repos");
    let mgr = GitWorktreeManager::new(&repos_root);
    let pid = LocalProjectId("local-project-abc123".to_string());
    let dirty_sid = SessionId("00000000-0000-4000-8000-000000000001".to_string());

    let lease1 = mgr
        .acquire_worktree(&pid, &repo_a, &dirty_sid, None)
        .unwrap();
    assert_eq!(
        lease1.worktree_path,
        repos_root
            .join("local-project-abc123")
            .join("worktrees")
            .join("00000000-0000-4000-8000-000000000001")
    );
    let dirty_file = lease1.worktree_path.join("uncommitted.txt");
    fs::write(&dirty_file, "user work in progress").unwrap();

    let lease2 = mgr
        .acquire_worktree(&pid, &repo_a, &dirty_sid, None)
        .unwrap();
    assert_eq!(lease2.worktree_path, lease1.worktree_path);
    mgr.release_worktree(&lease2).unwrap();
    assert_eq!(
        fs::read_to_string(&dirty_file).unwrap(),
        "user work in progress"
    );

    let clean_sid = SessionId("00000000-0000-4000-8000-000000000003".to_string());
    let clean_lease = mgr
        .acquire_worktree(&pid, &repo_a, &clean_sid, None)
        .unwrap();
    mgr.release_worktree(&clean_lease).unwrap();
    assert!(!clean_lease.worktree_path.exists());

    let sid_conflict = SessionId("00000000-0000-4000-8000-000000000002".to_string());
    let foreign_path = repos_root
        .join("local-project-abc123")
        .join("worktrees")
        .join("00000000-0000-4000-8000-000000000002");
    fs::create_dir_all(&foreign_path).unwrap();
    let precious = foreign_path.join("precious.txt");
    fs::write(&precious, "never delete").unwrap();

    let err = mgr
        .acquire_worktree(&pid, &repo_a, &sid_conflict, None)
        .unwrap_err();
    assert_eq!(err.kind, PortErrorKind::Conflict);
    assert_eq!(fs::read_to_string(&precious).unwrap(), "never delete");
}

#[test]
fn turn_diff_store_preserves_refcounts_monotonic_head_proofs_and_refuses_foreign_sqlite() {
    let temp = tempfile::tempdir().unwrap();

    let foreign_db = temp.path().join("foreign.sqlite3");
    {
        let c = Connection::open(&foreign_db).unwrap();
        c.execute_batch("CREATE TABLE user_secrets(k TEXT PRIMARY KEY, v TEXT); INSERT INTO user_secrets VALUES ('a', 'keep');")
            .unwrap();
    }
    let refuse = SqliteTurnDiffStore::open(TurnDiffStoreConfig::new(&foreign_db));
    assert_eq!(refuse.err().map(|e| e.kind), Some(PortErrorKind::Conflict));
    {
        let c = Connection::open(&foreign_db).unwrap();
        let kept: String = c
            .query_row("SELECT v FROM user_secrets WHERE k = 'a'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(kept, "keep");
    }

    let db_path = temp.path().join("diff-store.sqlite3");
    let mut cfg = TurnDiffStoreConfig::new(&db_path);
    cfg.compression = TurnDiffCompression::Zstd;
    cfg.max_storage_bytes = 96 * 1024;
    cfg.gc_target_bytes = 64 * 1024;
    let store = SqliteTurnDiffStore::open(cfg).unwrap();

    let proof_older = store.allocate_head_proof().unwrap();
    let proof_newer = store.allocate_head_proof().unwrap();
    assert!(proof_newer > proof_older);

    let big_prefix: String = (0..6000)
        .map(|i| format!("line-{i:05}-shared-fastcdc\n"))
        .collect();
    let v1 = format!("{big_prefix}tail-v1\n");
    let v2 = format!("{big_prefix}tail-v2\n");

    store
        .record_turn(
            "s_1",
            "t_newer",
            Some("0002:t_newer"),
            2_000,
            2_000,
            &[TurnDiffEventInput {
                path: "src/main.rs".to_string(),
                old_text: Some(v1.clone()),
                new_text: Some(v2.clone()),
                new_is_current: true,
                head_proof: Some(proof_newer),
                additions: 1,
                deletions: 1,
            }],
        )
        .unwrap();

    store
        .record_turn(
            "s_1",
            "t_late_older",
            Some("0001:t_late_older"),
            1_000,
            2_100,
            &[TurnDiffEventInput {
                path: "src/main.rs".to_string(),
                old_text: None,
                new_text: Some(v1.clone()),
                new_is_current: true,
                head_proof: Some(proof_older),
                additions: 6001,
                deletions: 0,
            }],
        )
        .unwrap();

    assert_eq!(
        store.get_latest_text("s_1", "src/main.rs", None).unwrap(),
        TrackedLatestText::Tracked {
            text: Some(v2.clone())
        }
    );
    assert_eq!(
        store
            .get_turn_snapshot("s_1", "t_newer", "src/main.rs", 2_200, Some(1024))
            .unwrap(),
        ReconstructedSnapshotPair::TooLarge {
            raw_bytes: v1.len() + v2.len()
        }
    );

    let _ = store.gc(2_500).unwrap();
    let integrity = store.stats().unwrap();
    assert_eq!(integrity.invalid_snapshot_ref_counts, 0);
    assert_eq!(integrity.invalid_chunk_ref_counts, 0);
    assert_eq!(
        store.get_latest_text("s_1", "src/main.rs", None).unwrap(),
        TrackedLatestText::Tracked { text: Some(v2) }
    );
}

#[test]
fn non_worktree_diff_scope_tracks_only_uncommitted_changes_and_branch_queries_paginate() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("scan-repo");
    init_git_repo(&repo);

    run_git(&repo, &["checkout", "-b", "feat/branch-one"]);
    fs::write(
        repo.join("committed_on_branch.rs"),
        "pub fn committed() {}\n",
    )
    .unwrap();
    run_git(&repo, &["add", "committed_on_branch.rs"]);
    run_git(
        &repo,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@lody.invalid",
            "-c",
            "commit.gpgSign=false",
            "commit",
            "-m",
            "feat: committed change",
        ],
    );

    fs::create_dir_all(repo.join("node_modules/pkg")).unwrap();
    fs::write(repo.join("node_modules/pkg/index.js"), "untracked cache").unwrap();
    fs::create_dir_all(repo.join("dist")).unwrap();
    fs::write(repo.join("dist/tracked.js"), "tracked artifact").unwrap();
    run_git(&repo, &["add", "-f", "dist/tracked.js"]);
    fs::write(repo.join("dirty_uncommitted.rs"), "pub fn dirty() {}\n").unwrap();

    let diff_store = LocalTurnDiffStore::new(temp.path().join("data"));
    let ws = WorkspaceId("local".to_string());

    let non_wt_summary = diff_store
        .capture_turn_snapshot(
            &ws,
            &SessionId("s_non_wt".to_string()),
            &TurnId("t_1".to_string()),
            &repo,
            &DiffCaptureScope::UncommittedOnly,
            10_000,
        )
        .unwrap();
    assert!(
        !non_wt_summary
            .files
            .iter()
            .any(|f| f.relative_path == "committed_on_branch.rs")
    );
    assert!(
        non_wt_summary
            .files
            .iter()
            .any(|f| f.relative_path == "dirty_uncommitted.rs")
    );

    let wt_summary = diff_store
        .capture_turn_snapshot(
            &ws,
            &SessionId("s_wt".to_string()),
            &TurnId("t_1".to_string()),
            &repo,
            &DiffCaptureScope::WorktreeBranch {
                base_branch: Some("main".to_string()),
            },
            10_000,
        )
        .unwrap();
    assert!(
        wt_summary
            .files
            .iter()
            .any(|f| f.relative_path == "committed_on_branch.rs")
    );
    assert!(
        wt_summary
            .files
            .iter()
            .any(|f| f.relative_path == "dirty_uncommitted.rs")
    );

    let mgr = GitWorktreeManager::new(temp.path().join("repos"));
    let page1 = mgr
        .list_branches(
            &repo,
            &BranchListQuery {
                query: None,
                limit: 1,
                cursor: None,
            },
        )
        .unwrap();
    assert!(page1.git);
    assert_eq!(page1.total_count, 2);
    assert!(page1.truncated);
    assert!(page1.next_cursor.is_some());

    let search = mgr.search_project_files(&repo, "@tracked.js", 5).unwrap();
    assert_eq!(
        search.paths.first().map(String::as_str),
        Some("dist/tracked.js")
    );

    let sub_list = mgr.list_project_files(&repo.join("dist"), 100).unwrap();
    assert_eq!(sub_list.paths, vec!["tracked.js".to_string()]);
    let sub_git = mgr.inspect_git_summary(&repo.join("dist"));
    assert!(sub_git.git);
    assert_eq!(sub_git.current_branch.as_deref(), Some("feat/branch-one"));

    let full = scan_directory_parallel(&repo, 1_000, 100 * 1024).unwrap();
    assert!(
        !full
            .entries
            .iter()
            .any(|e| e.relative_path.starts_with("node_modules"))
    );

    let rel_repo = temp.path().join("release-repo");
    init_git_repo(&rel_repo);
    run_git(&rel_repo, &["checkout", "-b", "release"]);
    fs::write(
        rel_repo.join("release_baseline.rs"),
        "pub fn release() {}\n",
    )
    .unwrap();
    run_git(&rel_repo, &["add", "release_baseline.rs"]);
    run_git(
        &rel_repo,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@lody.invalid",
            "-c",
            "commit.gpgSign=false",
            "commit",
            "-m",
            "feat: release baseline commit",
        ],
    );
    run_git(&rel_repo, &["checkout", "main"]);

    let release_wt_lease = mgr
        .acquire_worktree(
            &LocalProjectId("proj-release".to_string()),
            &rel_repo,
            &SessionId("00000000-0000-4000-8000-000000000099".to_string()),
            Some("release"),
        )
        .unwrap();
    assert_eq!(release_wt_lease.base_branch.as_deref(), Some("release"));
    fs::write(
        release_wt_lease.worktree_path.join("session_only_edit.rs"),
        "pub fn session_edit() {}\n",
    )
    .unwrap();

    let release_wt_summary = diff_store
        .capture_turn_snapshot(
            &ws,
            &SessionId("s_release_wt".to_string()),
            &TurnId("t_rel_1".to_string()),
            &release_wt_lease.worktree_path,
            &DiffCaptureScope::WorktreeBranch {
                base_branch: release_wt_lease.base_branch.clone(),
            },
            11_000,
        )
        .unwrap();
    assert!(
        !release_wt_summary
            .files
            .iter()
            .any(|f| f.relative_path == "release_baseline.rs")
    );
    assert!(
        release_wt_summary
            .files
            .iter()
            .any(|f| f.relative_path == "session_only_edit.rs")
    );
}

#[test]
fn project_fs_enforces_root_containment_atomic_directory_creation_branch_guards_and_skill_fingerprints()
 {
    let temp = tempfile::tempdir().unwrap();
    let outside = temp.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("secret.txt"), "top-secret-outside").unwrap();

    let repo = temp.path().join("fs-repo");
    init_git_repo(&repo);
    fs::write(repo.join(".gitignore"), "ignored_secret.env\nbuild/\n").unwrap();
    fs::write(repo.join("ignored_secret.env"), "SECRET=1\n").unwrap();
    fs::create_dir_all(repo.join("src")).unwrap();
    fs::write(repo.join("src/lib.rs"), "pub fn ok() -> u32 { 42 }\n").unwrap();
    fs::write(repo.join("src/logo.png"), [0x89, b'P', b'N', b'G', 0x0D]).unwrap();

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(outside.join("secret.txt"), repo.join("escape_link.txt"))
            .unwrap();
        std::os::unix::fs::symlink(&outside, repo.join("escape_dir")).unwrap();
    }

    let mgr = GitWorktreeManager::new(temp.path().join("repos"));

    assert!(
        mgr.read_project_file(&repo, "../outside/secret.txt", 4096, true)
            .unwrap()
            .is_none()
    );
    assert!(
        mgr.read_project_file(&repo, ".git/HEAD", 4096, true)
            .unwrap()
            .is_none()
    );
    assert!(
        mgr.read_project_file(&repo, "ignored_secret.env", 4096, true)
            .unwrap()
            .is_none()
    );
    #[cfg(unix)]
    {
        assert!(
            mgr.read_project_file(&repo, "escape_link.txt", 4096, true)
                .unwrap()
                .is_none()
        );
        assert!(
            mgr.list_project_directory(&repo, "escape_dir", 100)
                .is_err()
        );
    }

    let png_read = mgr
        .read_project_file(&repo, "src/logo.png", 4096, true)
        .unwrap()
        .expect("read binary image");
    assert_eq!(png_read.encoding.as_deref(), Some("base64"));
    assert!(!png_read.truncated);

    let rs_read = mgr
        .read_project_file(&repo, "src/lib.rs", 10, true)
        .unwrap()
        .expect("read truncated rust file");
    assert_eq!(rs_read.encoding, None);
    assert!(rs_read.truncated);
    assert_eq!(rs_read.content.len(), 10);

    let dir_page = mgr.list_project_directory(&repo, "", 100).unwrap();
    assert!(
        dir_page
            .entries
            .iter()
            .any(|e| e.name == "src" && e.entry_type == "directory")
    );
    assert!(!dir_page.entries.iter().any(|e| e.name == ".git"));
    assert!(
        !dir_page
            .entries
            .iter()
            .any(|e| e.name == "ignored_secret.env")
    );
    #[cfg(unix)]
    assert!(!dir_page.entries.iter().any(|e| e.name == "escape_dir"));

    let parent_picker = temp.path().join("picker");
    fs::create_dir_all(&parent_picker).unwrap();
    let created = mgr.create_directory(&parent_picker, "new-project").unwrap();
    assert!(created.is_dir());
    let dup_err = mgr
        .create_directory(&parent_picker, "new-project")
        .unwrap_err();
    assert_eq!(dup_err.kind, PortErrorKind::Conflict);
    let traversal_err = mgr.create_directory(&parent_picker, "../evil").unwrap_err();
    assert_eq!(traversal_err.kind, PortErrorKind::InvalidInput);

    let skill_dir = repo.join(".agents/skills/review");
    fs::create_dir_all(&skill_dir).unwrap();
    fs::write(
        skill_dir.join("SKILL.md"),
        "---\nname: review-skill\ndescription: Code review helper\n---\nAlways check boundaries.\n",
    )
    .unwrap();

    let skills_first = mgr
        .list_project_skills(&repo, &[".agents/skills".to_string()], None, false)
        .unwrap();
    assert_eq!(skills_first.unchanged, None);
    assert_eq!(skills_first.groups.len(), 1);
    assert_eq!(skills_first.groups[0].skills[0].name, "review-skill");
    assert_eq!(
        skills_first.groups[0].skills[0].content.as_deref(),
        Some("Always check boundaries.")
    );
    let fp = skills_first.content_fingerprint.clone().unwrap();
    let skills_cached = mgr
        .list_project_skills(&repo, &[".agents/skills".to_string()], Some(&fp), false)
        .unwrap();
    assert_eq!(skills_cached.unchanged, Some(true));
    assert!(skills_cached.groups.is_empty());

    let clean_repo = temp.path().join("checkout-repo");
    init_git_repo(&clean_repo);
    run_git(&clean_repo, &["branch", "feat/switch-target"]);

    let flag_inject = mgr.checkout_branch(&clean_repo, "--orphan=hacked");
    assert!(!flag_inject.success);

    fs::write(clean_repo.join("README.md"), "dirty edit\n").unwrap();
    let dirty_switch = mgr.checkout_branch(&clean_repo, "feat/switch-target");
    assert!(!dirty_switch.success);

    run_git(&clean_repo, &["checkout", "--", "README.md"]);
    let ok_switch = mgr.checkout_branch(&clean_repo, "lody:branch:local:feat%2Fswitch-target");
    assert!(ok_switch.success);
    assert_eq!(
        ok_switch.current_branch.as_deref(),
        Some("feat/switch-target")
    );
}

#[test]
fn worktree_creation_and_resolution_preserve_underscore_session_ids() {
    use lody_ports::{LocalProjectId, WorktreePort};

    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("project-underscore");
    init_git_repo(&repo);
    let repos_root = temp.path().join("repos");
    let mgr = GitWorktreeManager::new(&repos_root);
    let pid = LocalProjectId("local-project-underscore-1".to_string());
    let sid = SessionId("sess_with_underscore_42".to_string());

    let lease = mgr.acquire_worktree(&pid, &repo, &sid, None).unwrap();
    assert_eq!(lease.branch_name, "session/sess_with_underscore_42");
    assert!(lease.worktree_path.exists());

    let resolved = lody_worktree::resolve_session_worktree_path(&repos_root, &pid.0, &sid).unwrap();
    assert_eq!(resolved, lease.worktree_path);

    mgr.release_worktree(&lease).unwrap();
}

#[test]
fn worktree_archive_and_restore_preserves_committed_work_without_resetting_branch() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("archive-restore-repo");
    init_git_repo(&repo);
    let repos_root = temp.path().join("repos");
    let mgr = GitWorktreeManager::new(&repos_root);
    let pid = LocalProjectId("local-project-p06".to_string());
    let sid = SessionId("00000000-0000-4000-8000-000000000p06".to_string());

    let lease1 = mgr
        .acquire_worktree(&pid, &repo, &sid, Some("main"))
        .unwrap();
    fs::write(
        lease1.worktree_path.join("session_commit.txt"),
        "committed work\n",
    )
    .unwrap();
    run_git(&lease1.worktree_path, &["add", "session_commit.txt"]);
    run_git(
        &lease1.worktree_path,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@lody.invalid",
            "-c",
            "commit.gpgSign=false",
            "commit",
            "-m",
            "feat: session commit before archive",
        ],
    );
    let expected_head = Command::new("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(&lease1.worktree_path)
        .stdin(Stdio::null())
        .output()
        .unwrap();
    let expected_sha = String::from_utf8_lossy(&expected_head.stdout)
        .trim()
        .to_string();

    // Archive release removes clean worktree dir while preserving branch with unmerged commit.
    mgr.release_worktree(&lease1).unwrap();
    assert!(!lease1.worktree_path.exists());
    let branch_check = Command::new("git")
        .args([
            "show-ref",
            "--verify",
            "--quiet",
            &format!("refs/heads/{}", lease1.branch_name),
        ])
        .current_dir(&repo)
        .stdin(Stdio::null())
        .status()
        .unwrap();
    assert!(
        branch_check.success(),
        "release_worktree must preserve session branch with unmerged commits"
    );

    // Restore session: re-acquiring worktree must check out existing branch without `-B` reset!
    let lease2 = mgr
        .acquire_worktree(&pid, &repo, &sid, Some("main"))
        .unwrap();
    assert!(lease2.worktree_path.exists());
    assert_eq!(
        fs::read_to_string(lease2.worktree_path.join("session_commit.txt")).unwrap(),
        "committed work\n"
    );
    let restored_head = Command::new("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(&lease2.worktree_path)
        .stdin(Stdio::null())
        .output()
        .unwrap();
    let restored_sha = String::from_utf8_lossy(&restored_head.stdout)
        .trim()
        .to_string();
    assert_eq!(
        restored_sha, expected_sha,
        "restoring archived session must preserve existing branch commits"
    );
}

#[test]
fn worktree_rejects_traversal_and_option_injection_and_prunes_stale_registrations() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("security-prune-repo");
    init_git_repo(&repo);
    let repos_root = temp.path().join("repos");
    let mgr = GitWorktreeManager::new(&repos_root);
    let sid = SessionId("00000000-0000-4000-8000-000000000p05".to_string());

    // P-05a: reject path traversal / separators / empty project_id.
    for bad_pid in ["", ".", "..", "../escape", "a/b", "a\\b", "proj..sub"] {
        let err = mgr
            .acquire_worktree(&LocalProjectId(bad_pid.to_string()), &repo, &sid, None)
            .unwrap_err();
        assert_eq!(
            err.kind,
            PortErrorKind::InvalidInput,
            "project_id '{bad_pid}' must be rejected"
        );
    }

    // P-05b: reject git option injection via `base_branch`.
    let pid = LocalProjectId("local-project-safe".to_string());
    for bad_base in ["--orphan=hacked", "-f", "--detach"] {
        let err = mgr
            .acquire_worktree(&pid, &repo, &sid, Some(bad_base))
            .unwrap_err();
        assert_eq!(
            err.kind,
            PortErrorKind::InvalidInput,
            "base_branch '{bad_base}' must be rejected"
        );
    }

    // P-07: simulate crash leaving `.git/worktrees/<sid>` registration after directory deletion.
    let lease1 = mgr
        .acquire_worktree(&pid, &repo, &sid, Some("main"))
        .unwrap();
    fs::remove_dir_all(&lease1.worktree_path).unwrap();
    assert!(!lease1.worktree_path.exists());

    // Without `git worktree prune`, re-acquiring the same session would fail permanently.
    let lease2 = mgr
        .acquire_worktree(&pid, &repo, &sid, Some("main"))
        .unwrap();
    assert!(lease2.worktree_path.exists());
    mgr.release_worktree(&lease2).unwrap();
}

#[test]
fn worktree_acquisition_decodes_branch_selectors_and_rejects_non_git_or_missing_branch() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    let non_git = dir.path().join("non-git");
    let repos_root = dir.path().join("repos");
    fs::create_dir_all(&repo).unwrap();
    fs::create_dir_all(&non_git).unwrap();
    init_git_repo(&repo);

    let mgr = GitWorktreeManager::new(&repos_root);
    let pid = LocalProjectId("local-project-sel".to_string());

    let sid_sel = SessionId("00000000-0000-4000-8000-000000000s01".to_string());
    let lease = mgr
        .acquire_worktree(&pid, &repo, &sid_sel, Some("lody:branch:local:main"))
        .expect("lody:branch:local:main selector should resolve");
    assert_eq!(lease.base_branch.as_deref(), Some("main"));
    assert!(lease.worktree_path.is_dir());

    let sid_bad_branch = SessionId("00000000-0000-4000-8000-000000000s02".to_string());
    let bad_branch_err = mgr
        .acquire_worktree(&pid, &repo, &sid_bad_branch, Some("nonexistent-branch"))
        .unwrap_err();
    assert!(
        bad_branch_err.message.contains("git worktree add failed"),
        "unexpected error: {}",
        bad_branch_err.message
    );

    let non_git_err = mgr
        .acquire_worktree(&pid, &non_git, &sid_bad_branch, Some("main"))
        .unwrap_err();
    assert_eq!(non_git_err.kind, PortErrorKind::Internal);
}

/// A remote-tracking base makes `git worktree add -b` write the upstream to the shared
/// `.git/config`, and git fails at once when another process holds its lock.
#[test]
fn sessions_starting_together_from_a_remote_base_all_get_a_worktree_with_its_upstream() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);
    run_git(&repo, &["remote", "add", "origin", "../origin.git"]);
    run_git(&repo, &["update-ref", "refs/remotes/origin/main", "HEAD"]);

    let mgr = GitWorktreeManager::new(dir.path().join("repos"));
    let pid = LocalProjectId("local-project-together".to_string());
    let start = std::sync::Barrier::new(8);
    let leases: Vec<_> = std::thread::scope(|scope| {
        let sessions: Vec<_> = (0..8)
            .map(|n| {
                let (mgr, pid, repo, start) = (&mgr, &pid, &repo, &start);
                scope.spawn(move || {
                    let sid = SessionId(format!("00000000-0000-4000-8000-00000000010{n}"));
                    start.wait();
                    mgr.acquire_worktree(pid, repo, &sid, Some("origin/main"))
                })
            })
            .collect();
        sessions.into_iter().map(|s| s.join().unwrap()).collect()
    });

    for lease in leases {
        let lease = lease.expect("every session should get its worktree");
        let upstream = Command::new("git")
            .args(["rev-parse", "--abbrev-ref", "@{upstream}"])
            .current_dir(&lease.worktree_path)
            .output()
            .unwrap();
        assert_eq!(
            String::from_utf8_lossy(&upstream.stdout).trim(),
            "origin/main"
        );
    }
}

#[test]
fn restore_uses_recorded_branch_name_at_original_commit_and_fails_explicitly_when_missing() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo-restore-branch");
    let repos_root = dir.path().join("repos");
    fs::create_dir_all(&repo).unwrap();
    init_git_repo(&repo);

    let commit_a = String::from_utf8(
        Command::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(&repo)
            .output()
            .unwrap()
            .stdout,
    )
    .unwrap()
    .trim()
    .to_string();

    // Create a TS-style branch at A with zero unique commits, then advance main to B.
    run_git(&repo, &["branch", "lody/recovered-work", &commit_a]);
    fs::write(repo.join("upstream.txt"), "advanced B\n").unwrap();
    run_git(&repo, &["add", "upstream.txt"]);
    run_git(
        &repo,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@lody.invalid",
            "-c",
            "commit.gpgSign=false",
            "commit",
            "-m",
            "feat: advance main to B",
        ],
    );
    let commit_b = String::from_utf8(
        Command::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(&repo)
            .output()
            .unwrap()
            .stdout,
    )
    .unwrap()
    .trim()
    .to_string();
    assert_ne!(commit_a, commit_b);

    let mgr = GitWorktreeManager::new(&repos_root);
    let pid = LocalProjectId("local-project-restore-branch".to_string());
    let sid_custom = SessionId("s_restore_custom".to_string());

    // 1. Missing worktree dir + recorded TS branch: must restore on `lody/recovered-work` at A, not B.
    let restored = mgr
        .acquire_or_restore_worktree(
            &pid,
            &repo,
            &sid_custom,
            Some("main"),
            Some("lody/recovered-work"),
        )
        .expect("restore existing recorded branch");
    assert_eq!(restored.branch_name, "lody/recovered-work");
    let restored_head = String::from_utf8(
        Command::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(&restored.worktree_path)
            .output()
            .unwrap()
            .stdout,
    )
    .unwrap()
    .trim()
    .to_string();
    assert_eq!(
        restored_head, commit_a,
        "restored worktree must stay at A, not jump to main=B"
    );
    assert!(
        !Command::new("git")
            .args([
                "show-ref",
                "--verify",
                "--quiet",
                "refs/heads/session/s_restore_custom"
            ])
            .current_dir(&repo)
            .status()
            .unwrap()
            .success(),
        "must not silently create session/s_restore_custom"
    );

    // 2. Missing worktree dir + missing recorded branch: must fail explicitly rather than rebuild on B.
    let sid_missing = SessionId("s_restore_missing".to_string());
    let missing_err = mgr
        .acquire_or_restore_worktree(
            &pid,
            &repo,
            &sid_missing,
            Some("main"),
            Some("lody/deleted-branch"),
        )
        .unwrap_err();
    assert_eq!(missing_err.kind, PortErrorKind::NotFound);
    assert!(
        missing_err
            .message
            .contains("Session restore branch not found: lody/deleted-branch"),
        "unexpected error: {}",
        missing_err.message
    );
    assert!(
        !mgr.resolve_session_worktree_path(&pid.0, &sid_missing)
            .unwrap()
            .exists()
    );
    assert!(
        !Command::new("git")
            .args([
                "show-ref",
                "--verify",
                "--quiet",
                "refs/heads/session/s_restore_missing"
            ])
            .current_dir(&repo)
            .status()
            .unwrap()
            .success(),
        "missing restore branch must not silently create a new session branch on B"
    );

    // 3. Reject unsafe flag-like restore branch names.
    let bad_err = mgr
        .acquire_or_restore_worktree(&pid, &repo, &sid_missing, Some("main"), Some("--orphan"))
        .unwrap_err();
    assert_eq!(bad_err.kind, PortErrorKind::InvalidInput);

    // 4. First launch (no restore branch) still creates a fresh session branch at main=B.
    let sid_fresh = SessionId("s_fresh_b".to_string());
    let fresh = mgr
        .acquire_or_restore_worktree(&pid, &repo, &sid_fresh, Some("main"), None)
        .expect("fresh session worktree");
    assert_eq!(fresh.branch_name, "session/s_fresh_b");
    let fresh_head = String::from_utf8(
        Command::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(&fresh.worktree_path)
            .output()
            .unwrap()
            .stdout,
    )
    .unwrap()
    .trim()
    .to_string();
    assert_eq!(fresh_head, commit_b);
}

#[test]
fn project_skills_ignore_gitignore_while_preserving_git_symlink_and_file_browse_guards() {
    let temp = tempfile::tempdir().unwrap();
    let outside = temp.path().join("outside");
    fs::create_dir_all(outside.join("external-skill")).unwrap();
    fs::write(
        outside.join("external-skill/SKILL.md"),
        "---\nname: outside-skill\n---\nMust stay skipped.\n",
    )
    .unwrap();

    let repo = temp.path().join("skills-gitignore-repo");
    init_git_repo(&repo);
    fs::write(
        repo.join(".gitignore"),
        ".agents/skills/\n.claude/skills/\n.env\n",
    )
    .unwrap();
    fs::write(repo.join(".env"), "SECRET=value\n").unwrap();

    fs::create_dir_all(repo.join(".agents/skills/installed")).unwrap();
    fs::write(
        repo.join(".agents/skills/installed/SKILL.md"),
        "---\nname: installed-skill\n---\nInstalled via postinstall.\n",
    )
    .unwrap();
    fs::create_dir_all(repo.join(".claude/skills/direct")).unwrap();
    fs::write(
        repo.join(".claude/skills/direct/SKILL.md"),
        "---\nname: direct-skill\n---\nDirect Claude skill.\n",
    )
    .unwrap();
    fs::create_dir_all(repo.join("tracked-skills/shared")).unwrap();
    fs::write(
        repo.join("tracked-skills/shared/SKILL.md"),
        "---\nname: shared-skill\n---\nTracked target.\n",
    )
    .unwrap();
    fs::create_dir_all(repo.join(".git/skills/leak")).unwrap();
    fs::write(
        repo.join(".git/skills/leak/SKILL.md"),
        "---\nname: git-leak\n---\nMust stay blocked.\n",
    )
    .unwrap();
    fs::create_dir_all(repo.join(".git/hidden-skill")).unwrap();
    fs::write(
        repo.join(".git/hidden-skill/SKILL.md"),
        "---\nname: git-symlink-leak\n---\nMust stay blocked.\n",
    )
    .unwrap();

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(
            repo.join(".agents/skills/installed"),
            repo.join(".claude/skills/from-ignored"),
        )
        .unwrap();
        std::os::unix::fs::symlink(
            repo.join("tracked-skills/shared"),
            repo.join(".claude/skills/from-tracked"),
        )
        .unwrap();
        std::os::unix::fs::symlink(
            repo.join(".git/hidden-skill"),
            repo.join(".agents/skills/git-escape"),
        )
        .unwrap();
        std::os::unix::fs::symlink(
            outside.join("external-skill"),
            repo.join(".agents/skills/external"),
        )
        .unwrap();
    }

    let mgr = GitWorktreeManager::new(temp.path().join("repos"));
    let listed = mgr
        .list_project_skills(
            &repo,
            &[
                ".agents/skills".to_string(),
                ".claude/skills".to_string(),
                ".git/skills".to_string(),
            ],
            None,
            false,
        )
        .unwrap();

    let dirs: Vec<&str> = listed.groups.iter().map(|g| g.dir.as_str()).collect();
    assert_eq!(dirs, vec![".agents/skills", ".claude/skills"]);

    let agents = listed
        .groups
        .iter()
        .find(|g| g.dir == ".agents/skills")
        .unwrap();
    let agent_paths: Vec<&str> = agents
        .skills
        .iter()
        .map(|s| s.relative_path.as_str())
        .collect();
    assert_eq!(agent_paths, vec![".agents/skills/installed/SKILL.md"]);
    #[cfg(unix)]
    assert_eq!(agents.skipped_external_symlinks, Some(1));

    let claude = listed
        .groups
        .iter()
        .find(|g| g.dir == ".claude/skills")
        .unwrap();
    let mut claude_paths: Vec<&str> = claude
        .skills
        .iter()
        .map(|s| s.relative_path.as_str())
        .collect();
    claude_paths.sort_unstable();
    #[cfg(unix)]
    {
        assert_eq!(
            claude_paths,
            vec![
                ".claude/skills/direct/SKILL.md",
                ".claude/skills/from-ignored/SKILL.md",
                ".claude/skills/from-tracked/SKILL.md",
            ]
        );
        let from_ignored = claude
            .skills
            .iter()
            .find(|s| s.relative_path == ".claude/skills/from-ignored/SKILL.md")
            .unwrap();
        assert_eq!(from_ignored.name, "installed-skill");
        assert!(from_ignored.is_symlink);
        assert_eq!(
            from_ignored.symlink_target.as_deref(),
            Some(".agents/skills/installed")
        );
        let from_tracked = claude
            .skills
            .iter()
            .find(|s| s.relative_path == ".claude/skills/from-tracked/SKILL.md")
            .unwrap();
        assert_eq!(from_tracked.name, "shared-skill");
        assert!(from_tracked.is_symlink);
        assert_eq!(
            from_tracked.symlink_target.as_deref(),
            Some("tracked-skills/shared")
        );
    }
    #[cfg(not(unix))]
    assert_eq!(claude_paths, vec![".claude/skills/direct/SKILL.md"]);

    // General file browsing/reading must still respect .gitignore and block .git.
    assert!(
        mgr.read_project_file(&repo, ".env", 4096, true)
            .unwrap()
            .is_none()
    );
    let root_dir = mgr.list_project_directory(&repo, "", 100).unwrap();
    assert!(!root_dir.entries.iter().any(|e| e.name == ".env"));
    assert!(!root_dir.entries.iter().any(|e| e.name == ".git"));
    let all_files = mgr.list_project_files(&repo, 1000).unwrap();
    assert!(!all_files.paths.iter().any(|p| p == ".env"));
    assert!(
        !all_files
            .paths
            .iter()
            .any(|p| p == ".agents/skills/installed/SKILL.md")
    );
}

#[test]
fn local_branch_preflight_direct_checkout_and_worktree_new_branch() {
    let tmp = tempfile::tempdir().unwrap();
    let mgr = GitWorktreeManager::new(tmp.path().join("repos"));

    // Non-git directory rejects --worktree, --branch, and --new-branch before any mutation.
    let non_git = tmp.path().join("plain");
    fs::create_dir_all(&non_git).unwrap();
    let feat_x = lody_ports::GitBranchName::parse("feat/x").unwrap();
    assert_eq!(
        mgr.validate_local_branch_request(&non_git, None, None, true)
            .unwrap_err()
            .kind(),
        PortErrorKind::InvalidInput
    );
    assert_eq!(
        mgr.validate_local_branch_request(&non_git, Some("main"), None, false)
            .unwrap_err()
            .kind(),
        PortErrorKind::InvalidInput
    );
    assert_eq!(
        mgr.validate_local_branch_request(&non_git, None, Some(&feat_x), false)
            .unwrap_err()
            .kind(),
        PortErrorKind::InvalidInput
    );

    let repo = tmp.path().join("repo");
    init_git_repo(&repo);

    // Missing base branch -> BRANCH_NOT_FOUND; exact or ref-namespace prefix collision -> BRANCH_ALREADY_EXISTS.
    let missing = mgr
        .validate_local_branch_request(&repo, Some("nope"), None, true)
        .unwrap_err();
    assert_eq!(missing.kind(), PortErrorKind::NotFound);
    assert!(missing.message().starts_with("BRANCH_NOT_FOUND:"));

    for colliding in ["main", "main/sub"] {
        let candidate = lody_ports::GitBranchName::parse(colliding).unwrap();
        let err = mgr
            .validate_local_branch_request(&repo, Some("main"), Some(&candidate), true)
            .unwrap_err();
        assert_eq!(err.kind(), PortErrorKind::Conflict);
        assert!(err.message().starts_with("BRANCH_ALREADY_EXISTS:"));
    }

    // Direct checkout with NewBranch creates and switches cleanly, then rejects duplicates.
    let direct_name = lody_ports::GitBranchName::parse("feat/direct").unwrap();
    let out = mgr.checkout_local_branch(
        &repo,
        lody_ports::DirectCheckoutTarget::NewBranch {
            name: &direct_name,
            base: Some("main"),
        },
    );
    assert!(out.success, "expected success: {:?}", out.error);
    assert_eq!(out.current_branch.as_deref(), Some("feat/direct"));

    let dup_out = mgr.checkout_local_branch(
        &repo,
        lody_ports::DirectCheckoutTarget::NewBranch {
            name: &direct_name,
            base: Some("main"),
        },
    );
    assert!(!dup_out.success);
    assert!(
        dup_out
            .error
            .as_deref()
            .is_some_and(|e| e.starts_with("BRANCH_ALREADY_EXISTS:"))
    );

    // Worktree mode with NewBranch cuts the named branch and fails closed on collision.
    let pid = LocalProjectId("p_local_new_branch".to_string());
    let wt_name = lody_ports::GitBranchName::parse("feat/worktree-custom").unwrap();
    let lease = mgr
        .acquire_worktree_with_mode(
            &pid,
            &repo,
            &SessionId("s_custom_wt_1".to_string()),
            lody_ports::WorktreeBranchMode::NewBranch {
                name: &wt_name,
                base: Some("main"),
            },
        )
        .expect("custom worktree branch");
    assert_eq!(lease.branch_name, "feat/worktree-custom");

    let wt_dup = mgr
        .acquire_worktree_with_mode(
            &pid,
            &repo,
            &SessionId("s_custom_wt_2".to_string()),
            lody_ports::WorktreeBranchMode::NewBranch {
                name: &wt_name,
                base: Some("main"),
            },
        )
        .unwrap_err();
    assert_eq!(wt_dup.kind(), PortErrorKind::Conflict);
    assert!(wt_dup.message().starts_with("BRANCH_ALREADY_EXISTS:"));
}
