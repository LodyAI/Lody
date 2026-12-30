use super::*;
use serde_json::json;
use std::process::Command as StdCommand;

fn git_run(dir: &Path, args: &[&str]) {
    let status = StdCommand::new("git")
        .current_dir(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .status()
        .expect("spawn git");
    assert!(status.success(), "git {args:?} failed");
}

fn init_repo() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = std::fs::canonicalize(dir.path()).expect("canonicalize tempdir");
    git_run(&root, &["init", "-b", "main"]);
    git_run(&root, &["config", "user.name", "Test User"]);
    git_run(&root, &["config", "user.email", "test@example.com"]);
    git_run(&root, &["config", "commit.gpgsign", "false"]);
    (dir, root)
}

#[test]
fn rejects_paths_commands_force_flags_and_unknown_fields() {
    let long_query = "q".repeat(MAX_QUERY_BYTES + 1);
    for payload in [
        json!({ "op": "summary", "sessionId": "" }),
        json!({ "op": "summary", "sessionId": "s1", "rootPath": "/tmp/evil" }),
        json!({ "op": "summary", "sessionId": "s1", "cwd": "/tmp" }),
        json!({ "op": "status", "sessionId": "s1", "command": "status" }),
        json!({ "op": "status", "sessionId": "s1", "limit": 0 }),
        json!({ "op": "status", "sessionId": "s1", "limit": 101 }),
        json!({ "op": "status", "sessionId": "s1", "cursor": "2001" }),
        json!({ "op": "branches", "sessionId": "s1", "limit": 0 }),
        json!({ "op": "branches", "sessionId": "s1", "limit": 101 }),
        json!({ "op": "branches", "sessionId": "s1", "query": long_query }),
        json!({ "op": "branches", "sessionId": "s1", "cursor": "bad" }),
        json!({ "op": "commits", "sessionId": "s1", "ref": "--all" }),
        json!({ "op": "commits", "sessionId": "s1", "cursor": "abc" }),
        json!({ "op": "commits", "sessionId": "s1", "cursor": "10001" }),
        json!({ "op": "commits", "sessionId": "s1", "limit": 0 }),
        json!({ "op": "commits", "sessionId": "s1", "limit": 51 }),
        json!({ "op": "worktrees", "sessionId": "s1", "limit": 0 }),
        json!({ "op": "worktrees", "sessionId": "s1", "limit": 51 }),
        json!({ "op": "worktrees", "sessionId": "s1", "cursor": "201" }),
        json!({ "op": "projectWorktrees", "projectId": "" }),
        json!({ "op": "projectWorktrees", "projectId": "p1", "rootPath": "/tmp/evil" }),
        json!({ "op": "projectWorktrees", "projectId": "p1", "limit": 0 }),
        json!({ "op": "projectWorktrees", "projectId": "p1", "limit": 51 }),
        json!({ "op": "projectWorktrees", "projectId": "p1", "cursor": "201" }),
        json!({ "op": "checkoutBranch", "sessionId": "s1", "branch": "--evil" }),
        json!({ "op": "checkoutBranch", "sessionId": "s1", "branch": "main", "expectedHead": "bad" }),
        json!({ "op": "createBranch", "sessionId": "s1", "name": "a..b" }),
        json!({ "op": "createBranch", "sessionId": "s1", "name": "feat/ok", "base": "--all" }),
        json!({ "op": "createBranch", "sessionId": "s1", "name": "feat/ok", "expectedHead": "xyz" }),
        json!({ "op": "stage", "sessionId": "s1", "paths": ["../escape"] }),
        json!({ "op": "stage", "sessionId": "s1", "paths": ["a.txt"], "force": true }),
        json!({ "op": "unstage", "sessionId": "s1", "paths": [] }),
        json!({ "op": "commit", "sessionId": "s1", "message": "   ", "expectedHead": null }),
        json!({ "op": "commit", "sessionId": "s1", "message": "x", "expectedHead": "not-an-oid" }),
        json!({ "op": "commit", "sessionId": "s1", "message": "x", "expectedHead": null, "amend": true }),
        json!({ "op": "commit", "sessionId": "s1", "message": "x" }),
        json!({ "op": "forcePush", "sessionId": "s1" }),
        json!({ "op": "resetHard", "sessionId": "s1" }),
        json!({ "op": "deleteBranch", "sessionId": "s1", "name": "main" }),
    ] {
        assert_eq!(
            parse_request(payload.clone()).unwrap_err(),
            Error::InvalidRequest,
            "must reject payload: {payload}"
        );
    }
}

#[test]
fn validates_repo_paths_refs_and_strips_url_credentials() {
    assert!(validate_repo_paths(&["src/main.rs".into(), "./README.md".into()]).is_ok());
    for bad in [
        vec![],
        vec!["/etc/passwd".into()],
        vec!["../escape".into()],
        vec!["-f".into()],
        vec![".git/config".into()],
        vec!["a\0b".into()],
        vec![".".into()],
        (0..=MAX_PATHS_PER_WRITE).map(|i| format!("f{i}")).collect(),
    ] {
        assert_eq!(validate_repo_paths(&bad), Err(Error::InvalidRequest));
    }
    assert_eq!(validate_ref_name("--exec"), Err(Error::InvalidRequest));
    assert_eq!(validate_ref_name("a..b"), Err(Error::InvalidRequest));
    assert_eq!(validate_ref_name("main@{0}"), Err(Error::InvalidRequest));
    assert_eq!(
        strip_url_userinfo("https://user:secret@github.com/org/repo.git"),
        "https://github.com/org/repo.git"
    );
    assert_eq!(
        strip_url_userinfo("https://github.com/org/repo.git"),
        "https://github.com/org/repo.git"
    );
}

#[test]
fn parses_status_v2_renames_conflicts_and_truncation() {
    let raw = b"# branch.oid 0123456789abcdef0123456789abcdef01234567\0\
# branch.head main\0\
# branch.ab +2 -1\0\
1 M. N... 100644 100644 100644 1111 2222 staged.txt\0\
2 RM N... 100644 100644 100644 1111 2222 R100 new name.txt\0old name.txt\0\
u UU N... 100644 100644 100644 100644 1111 2222 3333 conflict.txt\0\
? untracked.txt\0";
    let parsed = parse_status_v2_z(raw, true);
    assert_eq!(parsed.branch.as_deref(), Some("main"));
    assert_eq!(parsed.ahead, 2);
    assert_eq!(parsed.behind, 1);
    assert_eq!(parsed.staged_count, 2);
    assert_eq!(parsed.unstaged_count, 1);
    assert_eq!(parsed.untracked_count, 1);
    assert_eq!(parsed.conflict_count, 1);
    assert!(parsed.truncated);
    assert_eq!(parsed.entries[1].path, "new name.txt");
    assert_eq!(parsed.entries[1].orig_path.as_deref(), Some("old name.txt"));
    assert_eq!(parsed.entries[2].kind, "conflict");
    assert_eq!(parsed.entries[3].kind, "untracked");
}

#[tokio::test]
async fn real_repo_stage_unstage_commit_branch_and_worktree_flows() {
    let (_dir, root) = init_repo();
    let wt_parent = tempfile::tempdir().expect("wt parent");
    let wt_path = wt_parent.path().join("wt-feature");
    std::fs::write(root.join("a.txt"), "hello\n").expect("write a.txt");

    // Initial unborn commit with expectedHead: null.
    let stage_req = RepoRequest::Stage {
        session_id: SessionId("s1".into()),
        paths: vec!["a.txt".into()],
        expected_head: None,
    };
    assert_eq!(
        execute_repo_op(&root, &stage_req).await.expect("stage")["ok"],
        json!(true)
    );

    // Unstage on unborn repo preserves working-tree file.
    let unstage_req = RepoRequest::Unstage {
        session_id: SessionId("s1".into()),
        paths: vec!["a.txt".into()],
        expected_head: None,
    };
    assert_eq!(
        execute_repo_op(&root, &unstage_req).await.expect("unstage")["ok"],
        json!(true)
    );
    assert_eq!(
        std::fs::read_to_string(root.join("a.txt")).expect("read a.txt"),
        "hello\n"
    );

    // Empty commit is refused.
    let empty_commit = RepoRequest::Commit {
        session_id: SessionId("s1".into()),
        message: "empty".into(),
        expected_head: None,
    };
    assert_eq!(
        execute_repo_op(&root, &empty_commit).await.unwrap_err(),
        Error::InvalidRequest
    );

    // Stage and create initial commit.
    let _ = execute_repo_op(&root, &stage_req).await.expect("restage");
    let commit1 = execute_repo_op(
        &root,
        &RepoRequest::Commit {
            session_id: SessionId("s1".into()),
            message: "initial commit".into(),
            expected_head: None,
        },
    )
    .await
    .expect("commit1");
    let oid1 = commit1["oid"].as_str().expect("oid1").to_string();

    // Stale expectedHead is rejected.
    std::fs::write(root.join("a.txt"), "v2\n").expect("write v2");
    let _ = execute_repo_op(&root, &stage_req).await.expect("stage v2");
    assert_eq!(
        execute_repo_op(
            &root,
            &RepoRequest::Commit {
                session_id: SessionId("s1".into()),
                message: "stale".into(),
                expected_head: Some("0".repeat(40)),
            },
        )
        .await
        .unwrap_err(),
        Error::Stale
    );

    // Dirty tree blocks createBranch.
    let dirty_branch = execute_repo_op(
        &root,
        &RepoRequest::CreateBranch {
            session_id: SessionId("s1".into()),
            name: "feat/dirty".into(),
            base: None,
            expected_head: Some(oid1.clone()),
        },
    )
    .await
    .expect("dirty branch");
    assert_eq!(dirty_branch["ok"], json!(false));

    // Commit v2 cleanly and test branch creation + worktree path privacy.
    let commit2 = execute_repo_op(
        &root,
        &RepoRequest::Commit {
            session_id: SessionId("s1".into()),
            message: "second commit".into(),
            expected_head: Some(oid1),
        },
    )
    .await
    .expect("commit2");
    let oid2 = commit2["oid"].as_str().expect("oid2").to_string();

    let created = execute_repo_op(
        &root,
        &RepoRequest::CreateBranch {
            session_id: SessionId("s1".into()),
            name: "feat/clean".into(),
            base: None,
            expected_head: Some(oid2.clone()),
        },
    )
    .await
    .expect("create clean branch");
    assert_eq!(created["ok"], json!(true));
    assert_eq!(created["currentBranch"], json!("feat/clean"));

    // Paginated commit log.
    let page1 = execute_repo_op(
        &root,
        &RepoRequest::Commits {
            session_id: SessionId("s1".into()),
            git_ref: None,
            cursor: None,
            limit: Some(1),
        },
    )
    .await
    .expect("commits page1");
    assert_eq!(page1["items"].as_array().expect("items").len(), 1);
    assert_eq!(page1["items"][0]["subject"], json!("second commit"));
    let next = page1["nextCursor"]
        .as_str()
        .expect("nextCursor")
        .to_string();
    let page2 = execute_repo_op(
        &root,
        &RepoRequest::Commits {
            session_id: SessionId("s1".into()),
            git_ref: Some("HEAD".into()),
            cursor: Some(next),
            limit: Some(1),
        },
    )
    .await
    .expect("commits page2");
    assert_eq!(page2["items"][0]["subject"], json!("initial commit"));
    assert!(page2["nextCursor"].is_null());

    // Add a synthetic worktree and verify absolute paths are never exposed.
    git_run(
        &root,
        &[
            "worktree",
            "add",
            "-b",
            "wt-branch",
            wt_path.to_str().expect("wt path utf8"),
        ],
    );
    let wts = execute_repo_op(
        &root,
        &RepoRequest::Worktrees {
            session_id: SessionId("s1".into()),
            cursor: None,
            limit: Some(10),
        },
    )
    .await
    .expect("worktrees");
    let encoded = serde_json::to_string(&wts).expect("serialize wts");
    assert!(!encoded.contains(root.to_str().expect("root utf8")));
    assert!(!encoded.contains(wt_path.to_str().expect("wt utf8")));
    assert_eq!(wts["items"].as_array().expect("wt items").len(), 2);
    assert!(wts["currentWorktreeId"].is_string());
    assert_eq!(wts["currentStatus"]["branch"], json!("feat/clean"));
    assert_eq!(wts["currentStatus"]["dirty"], json!(false));
    assert_eq!(wts["items"][0]["status"], json!("active"));
    assert_eq!(wts["items"][0]["bare"], json!(false));
}

#[test]
fn verifies_meta_project_binding_fails_closed() {
    let mut meta = serde_json::Map::new();
    assert_eq!(project_id_from_meta(&meta), Err(Error::InvalidRequest));
    meta.insert("project".into(), json!({ "kind": "github", "repo": "a/b" }));
    assert_eq!(project_id_from_meta(&meta), Err(Error::InvalidRequest));
    meta.insert(
        "project".into(),
        json!({ "kind": "local", "localProjectId": "p-1" }),
    );
    assert_eq!(
        project_id_from_meta(&meta).expect("project id"),
        LocalProjectId("p-1".into())
    );
}

struct FakeGitRunner {
    calls: parking_lot::Mutex<Vec<Vec<String>>>,
    responses: parking_lot::Mutex<std::collections::VecDeque<Result<GitOutput, Error>>>,
}

impl FakeGitRunner {
    fn new(responses: Vec<Result<GitOutput, Error>>) -> Self {
        Self {
            calls: parking_lot::Mutex::new(Vec::new()),
            responses: parking_lot::Mutex::new(responses.into()),
        }
    }
}

impl GitRunner for FakeGitRunner {
    fn run<'a>(&'a self, _root: &'a Path, req: GitInvocation<'a>) -> GitFuture<'a> {
        self.calls
            .lock()
            .push(req.args.iter().map(|s| (*s).to_string()).collect());
        let res = self
            .responses
            .lock()
            .pop_front()
            .unwrap_or(Err(Error::Unconfirmed));
        Box::pin(async move { res })
    }
}

#[tokio::test]
async fn injectable_git_runner_checks_literal_pathspecs_locks_and_unmerged_commits() {
    let root = Path::new("/virtual-repo");
    let head_oid = "a".repeat(40);

    // 1. Stage uses --literal-pathspecs and maps index.lock stderr to Busy.
    let stage_runner = FakeGitRunner::new(vec![
        Ok(GitOutput {
            code: 0,
            stdout: format!("{head_oid}\n").into_bytes(),
            ..GitOutput::default()
        }),
        Ok(GitOutput {
            code: 128,
            stderr: b"fatal: Unable to create '.git/index.lock': File exists.".to_vec(),
            ..GitOutput::default()
        }),
    ]);
    let stage_req = RepoRequest::Stage {
        session_id: SessionId("s1".into()),
        paths: vec!["src/file[1].rs".into()],
        expected_head: Some(head_oid.clone()),
    };
    assert_eq!(
        execute_repo_op_with(root, &stage_req, &stage_runner)
            .await
            .unwrap_err(),
        Error::Busy
    );
    assert_eq!(
        stage_runner.calls.lock()[1],
        vec!["--literal-pathspecs", "add", "--", "src/file[1].rs"]
    );

    // 2. Commit fails closed with Stale when ls-files -u reports unmerged entries.
    let commit_runner = FakeGitRunner::new(vec![
        Ok(GitOutput {
            code: 0,
            stdout: format!("{head_oid}\n").into_bytes(),
            ..GitOutput::default()
        }),
        Ok(GitOutput {
            code: 0,
            stdout: b"100644 deadbeef 1\tconflict.rs\n".to_vec(),
            ..GitOutput::default()
        }),
    ]);
    let commit_req = RepoRequest::Commit {
        session_id: SessionId("s1".into()),
        message: "blocked commit".into(),
        expected_head: Some(head_oid),
    };
    assert_eq!(
        execute_repo_op_with(root, &commit_req, &commit_runner)
            .await
            .unwrap_err(),
        Error::Stale
    );
    assert_eq!(commit_runner.calls.lock().len(), 2);
}

#[test]
fn truncated_outputs_drop_incomplete_trailing_records() {
    // Rename cut right after dest path + NUL (missing orig_path), mid-orig, and missing trailing NUL.
    for status_raw in [
        b"1 M. N... 100644 100644 100644 1111 2222 ok.rs\0\
2 RM N... 100644 100644 100644 1111 2222 R100 cut-orig.rs\0"
            .as_slice(),
        b"1 M. N... 100644 100644 100644 1111 2222 ok.rs\0\
2 RM N... 100644 100644 100644 1111 2222 R100 cut-orig.rs\0old-cut"
            .as_slice(),
        b"1 M. N... 100644 100644 100644 1111 2222 ok.rs\0\
2 RM N... 100644 100644 100644 1111 2222 R100 no-nul.rs"
            .as_slice(),
    ] {
        let status = parse_status_v2_z(status_raw, true);
        assert!(status.truncated);
        assert_eq!(status.entries.len(), 1);
        assert_eq!(status.entries[0].path, "ok.rs");
    }

    // Complete rename followed by empty orig_path is also rejected.
    let malformed_rename = b"1 M. N... 100644 100644 100644 1111 2222 ok.rs\0\
2 RM N... 100644 100644 100644 1111 2222 R100 empty-orig.rs\0\0";
    let status = parse_status_v2_z(malformed_rename, false);
    assert_eq!(status.entries.len(), 1);
    assert_eq!(status.entries[0].path, "ok.rs");

    // `git log --format=...%x1e` appends `\n` after each record separator.
    let commits_raw = b"aaaa\x1faaaa\x1f\x1fAlice\x1f100\x1fFirst commit\x1e\n\
bbbb\x1fbbbb\x1f\x1fBob\x1f200\x1fHalf cut";
    let commits = parse_commits(commits_raw, true);
    assert_eq!(commits.len(), 1);
    assert_eq!(commits[0]["subject"], json!("First commit"));

    for wt_raw in [
        b"worktree /tmp/wt-ok\0HEAD 1111\0branch refs/heads/main\0\0\
worktree /tmp/wt-cut"
            .as_slice(),
        b"worktree /tmp/wt-ok\0HEAD 1111\0branch refs/heads/main\0\0\
worktree /tmp/wt-cut\0HEAD 2222\0"
            .as_slice(),
    ] {
        let (wts, truncated) = parse_worktrees_z(wt_raw, Path::new("/tmp/wt-ok"), true);
        assert!(truncated);
        assert_eq!(wts.len(), 1);
        assert_eq!(wts[0].label, "wt-ok");
    }
}

#[test]
fn parses_worktree_bare_detached_locked_prunable_and_unborn_head() {
    let raw = b"worktree /secret/repo\0bare\0\0\
worktree /secret/wt-active\0HEAD 1111111111111111111111111111111111111111\0branch refs/heads/main\0\0\
worktree /secret/wt-detached\0HEAD 2222222222222222222222222222222222222222\0detached\0\0\
worktree /secret/wt-locked\0HEAD 0000000000000000000000000000000000000000\0branch refs/heads/init\0locked busy\0\0\
worktree /secret/wt-stale\n\0HEAD 3333333333333333333333333333333333333333\0branch refs/heads/old\0prunable gone\0\0";
    let (wts, truncated) = parse_worktrees_z(raw, Path::new("/secret/wt-active"), false);
    assert!(!truncated);
    assert_eq!(wts.len(), 5);
    assert!(wts[0].bare);
    assert_eq!(wts[0].status, "bare");
    assert_eq!(wts[0].head, None);
    assert_eq!(wts[0].branch, None);
    assert!(wts[0].is_main);
    assert_eq!(wts[1].status, "active");
    assert!(wts[1].is_current);
    assert_eq!(wts[1].branch.as_deref(), Some("main"));
    assert_eq!(wts[2].status, "detached");
    assert!(wts[2].detached);
    assert_eq!(wts[3].status, "locked");
    assert!(wts[3].locked);
    assert_eq!(wts[3].head, None);
    assert_eq!(wts[4].status, "prunable");
    assert!(wts[4].prunable);
    assert_eq!(wts[4].label, "wt-stale");
    for wt in &wts {
        assert!(!wt.label.contains('/'));
        assert!(!wt.label.contains("secret"));
    }
}

#[tokio::test]
async fn project_worktrees_exposes_current_status_and_degrades_cleanly_without_paths() {
    let root = Path::new("/secret-workspace/my-repo");
    let wt_out = b"worktree /secret-workspace/my-repo\0HEAD 1111111111111111111111111111111111111111\0branch refs/heads/main\0\0\
worktree /secret-workspace/wt-feat\0HEAD 2222222222222222222222222222222222222222\0branch refs/heads/feat\0\0";
    let status_out = b"# branch.oid 1111111111111111111111111111111111111111\0\
# branch.head main\0\
# branch.ab +3 -1\0\
1 M. N... 100644 100644 100644 1111 2222 src/lib.rs\0\
? notes.txt\0";

    let runner = FakeGitRunner::new(vec![
        Ok(GitOutput {
            code: 0,
            stdout: wt_out.to_vec(),
            ..GitOutput::default()
        }),
        Ok(GitOutput {
            code: 0,
            stdout: status_out.to_vec(),
            ..GitOutput::default()
        }),
    ]);
    let req = parse_request(json!({
        "op": "projectWorktrees",
        "projectId": "proj-1",
        "limit": 1,
    }))
    .expect("parse projectWorktrees");
    let res = execute_repo_op_with(root, &req, &runner)
        .await
        .expect("projectWorktrees ok");
    let encoded = serde_json::to_string(&res).expect("serialize");
    assert!(!encoded.contains("/secret-workspace"));
    assert_eq!(res["git"], json!(true));
    assert_eq!(res["totalScanned"], json!(2));
    assert_eq!(res["items"].as_array().expect("items").len(), 1);
    assert_eq!(res["nextCursor"], json!("1"));
    assert_eq!(res["currentWorktreeId"], res["items"][0]["worktreeId"]);
    assert_eq!(res["currentStatus"]["branch"], json!("main"));
    assert_eq!(res["currentStatus"]["ahead"], json!(3));
    assert_eq!(res["currentStatus"]["behind"], json!(1));
    assert_eq!(res["currentStatus"]["dirty"], json!(true));
    assert_eq!(res["currentStatus"]["stagedCount"], json!(1));
    assert_eq!(res["currentStatus"]["untrackedCount"], json!(1));

    // When status fails, worktree listing still succeeds with currentStatus: null.
    let fallback_runner = FakeGitRunner::new(vec![
        Ok(GitOutput {
            code: 0,
            stdout: wt_out.to_vec(),
            ..GitOutput::default()
        }),
        Ok(GitOutput {
            code: 128,
            stderr: b"fatal: error".to_vec(),
            ..GitOutput::default()
        }),
    ]);
    let fallback = execute_repo_op_with(root, &req, &fallback_runner)
        .await
        .expect("projectWorktrees fallback");
    assert_eq!(fallback["items"].as_array().expect("items").len(), 1);
    assert!(fallback["currentStatus"].is_null());
}
