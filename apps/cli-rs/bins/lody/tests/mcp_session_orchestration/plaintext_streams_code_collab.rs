use super::*;
use std::process::Command;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn plaintext_streams_code_collab_allows_connected_member_and_blocks_escapes() {
    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("mkdir data");
    let outside_dir = temp.path().join("outside");
    std::fs::create_dir_all(&outside_dir).expect("mkdir outside");
    let outside_secret = outside_dir.join("secret.txt");
    std::fs::write(&outside_secret, "TOP_SECRET").expect("write secret");

    let repo_dir = temp.path().join("repo");
    std::fs::create_dir_all(repo_dir.join("src")).expect("mkdir repo/src");
    let file_path = repo_dir.join("src/hello.txt");
    std::fs::write(&file_path, "hello world\n").expect("write hello.txt");

    // Initialize a real git repo and make a tracked commit, then modify hello.txt for diff manifest.
    let run_git = |args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .current_dir(&repo_dir)
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .output()
            .expect("run git");
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run_git(&["init"]);
    run_git(&["add", "src/hello.txt"]);
    run_git(&["commit", "-m", "init"]);
    std::fs::write(&file_path, "hello updated\n").expect("modify hello.txt");

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside_secret, repo_dir.join("escape.txt"))
            .expect("symlink file");
        std::os::unix::fs::symlink(&outside_dir, repo_dir.join("escape_dir")).expect("symlink dir");
    }

    let ws = WorkspaceId("ws_cc_test".to_string());
    let mid = MachineId("m_cc_test".to_string());
    let owner = "u_cc_owner".to_string();
    let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).expect("open hub");
    let sqlite = Arc::new(
        SqliteStore::open(SqliteDataLayout::with_machine_id(&data_dir, &mid.0))
            .expect("open sqlite"),
    );
    let projects = Arc::new(NoopProjects::default());
    projects.insert("proj_cc", "repo", repo_dir.clone());
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let diff_store = Arc::new(lody_worktree::LocalTurnDiffStore::new(&data_dir));
    let worktree = Arc::new(lody_worktree::GitWorktreeManager::new(
        data_dir.join("repos"),
    ));
    let runtime = Arc::new(
        DaemonRuntime::with_settling_timeout(
            DaemonDependencies {
                machine_id: mid.clone(),
                identity: Arc::new(StaticMachineIdentity(mid.clone())),
                default_cwd: repo_dir.clone(),
                shell_command: ("/bin/sh".to_string(), vec![]),
                agent_env_builder: Arc::new(|_| BTreeMap::new()),
                terminal_env_builder: Arc::new(|_| BTreeMap::new()),
                storage_lease_mode: StorageLeaseMode::OnlineHost,
                storage_lease: None,
                engine,
                history: Arc::new(StubHistory::default()),
                inbox: Arc::clone(&sqlite) as Arc<dyn lody_ports::InboxStorePort>,
                projects: Arc::clone(&projects) as Arc<dyn ProjectStorePort>,
                schedule_repo: Arc::new(UnavailableScheduleRepo),
                schedule_ledger: Arc::new(UnavailableScheduleLedger),
                automation_store: Arc::new(UnavailableAutomationStore),
                automation_sandbox: Arc::new(UnavailableAutomationSandbox),
                pr_poller_store: Arc::new(UnavailablePrPollerStore),
                github_poller: Arc::new(UnavailableGithubPollerClient),
                diff_store,
                artifacts: Arc::new(TestArtifacts(ManagedArtifactSource::Disabled)),
                acp: Arc::new(MockAcpLauncher {
                    state: Arc::new(MockAcpState::default()),
                }),
                pty: Arc::new(UnavailablePtyPort),
                worktree,
                backend: None,
                clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
                ids: Arc::new(SequentialIdGenerator::default()),
            },
            Duration::from_millis(50),
        )
        .with_data_dir(data_dir.clone())
        .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>),
    );

    let mut meta = BTreeMap::new();
    meta.insert("machineId".to_string(), json!(mid.0));
    meta.insert("ownerUserId".to_string(), json!(owner));
    meta.insert("isArchived".to_string(), json!(false));
    meta.insert("isDeleted".to_string(), json!(false));
    meta.insert(
        "project".to_string(),
        json!({ "kind": "local", "localProjectId": "proj_cc", "useWorktree": false }),
    );
    hub.create_loro_session_meta(&ws, "sess_cc", &meta)
        .expect("create meta");

    let svc: Arc<dyn lody_app::ApplicationService> = runtime.clone();
    let check = lody_entry::build_remote_provider_check(
        tokio::runtime::Handle::current(),
        Arc::downgrade(&svc),
        data_dir,
        repo_dir.to_string_lossy().into_owned(),
        mid.0.clone(),
        owner.clone(),
        BTreeMap::new(),
    );
    let call = |method: &str, inner: Value| {
        let check = Arc::clone(&check);
        let ws = ws.clone();
        let method = method.to_string();
        let wrapped = json!({ "ownerSessionId": "sess_cc", "params": inner });
        tokio::task::spawn_blocking(move || {
            check(&ws, &method, &wrapped, &|_| {}).expect("rpc transport ok")
        })
    };

    let search = call(
        "code-collab/search-files",
        json!({ "sessionId": "sess_cc", "query": "hello" }),
    )
    .await
    .expect("join search");
    assert_eq!(search["status"], "ok", "search failed: {search}");
    assert!(
        search["paths"]
            .as_array()
            .is_some_and(|a| a.iter().any(|p| p == "src/hello.txt")),
        "search missing hello.txt: {search}"
    );

    let list = call(
        "code-collab/list-dir",
        json!({ "sessionId": "sess_cc", "path": "src" }),
    )
    .await
    .expect("join list");
    assert_eq!(list["status"], "ok", "list-dir failed: {list}");

    let open = call(
        "code-collab/open-text",
        json!({ "sessionId": "sess_cc", "path": "src/hello.txt" }),
    )
    .await
    .expect("join open");
    assert_eq!(open["status"], "ok", "open-text failed: {open}");
    let base_digest = open["digest"].as_str().expect("digest").to_string();

    let saved = call(
        "code-collab/save-text",
        json!({
            "sessionId": "sess_cc",
            "requestedByUserId": owner,
            "path": "src/hello.txt",
            "baseDigest": base_digest,
            "text": { "encoding": "plain", "text": "hello saved\n", "rawBytes": 12 }
        }),
    )
    .await
    .expect("join save");
    assert_eq!(saved["status"], "ok", "save-text failed: {saved}");
    assert_eq!(
        std::fs::read_to_string(&file_path).expect("read saved"),
        "hello saved\n"
    );

    let manifest = call(
        "code-collab/open-diff-manifest",
        json!({ "sessionId": "sess_cc" }),
    )
    .await
    .expect("join manifest");
    assert_eq!(manifest["status"], "ok", "diff manifest failed: {manifest}");

    // Escape refusals: absolute path, .., and symlinks outside the workspace.
    for bad_path in ["/etc/passwd", "../outside/secret.txt", "escape.txt"] {
        let r = call(
            "code-collab/open-text",
            json!({ "sessionId": "sess_cc", "path": bad_path }),
        )
        .await
        .expect("join open bad");
        assert_eq!(
            r["status"], "error",
            "open-text must refuse {bad_path}: {r}"
        );
        let s = call(
            "code-collab/save-text",
            json!({
                "sessionId": "sess_cc",
                "requestedByUserId": owner,
                "path": bad_path,
                "baseDigest": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
                "text": { "encoding": "plain", "text": "pwned", "rawBytes": 5 }
            }),
        )
        .await
        .expect("join save bad");
        assert_ne!(s["status"], "ok", "save-text must refuse {bad_path}: {s}");
    }
    for bad_dir in ["..", "../outside", "escape_dir"] {
        let l = call(
            "code-collab/list-dir",
            json!({ "sessionId": "sess_cc", "path": bad_dir }),
        )
        .await
        .expect("join list bad");
        assert_eq!(l["status"], "error", "list-dir must refuse {bad_dir}: {l}");
        let i = call(
            "code-collab/init-directory",
            json!({ "sessionId": "sess_cc", "path": bad_dir }),
        )
        .await
        .expect("join init bad");
        assert_eq!(
            i["status"], "error",
            "init-directory must refuse {bad_dir}: {i}"
        );
    }
    assert_eq!(
        std::fs::read_to_string(&outside_secret).expect("read secret"),
        "TOP_SECRET"
    );

    // Direct EncryptedMember stays refused, and ConnectedMember stays refused on get-file-index.
    let cc_port = runtime.code_collab_rpc().expect("code_collab_rpc");
    let connected = lody_ports::VerifiedPrincipal::ConnectedMember {
        profile_id: lody_ports::ProfileId("cloud".into()),
        user_id: UserId(owner),
    };
    let encrypted = lody_ports::VerifiedPrincipal::EncryptedMember {
        profile_id: lody_ports::ProfileId("cloud".into()),
        account_id: UserId("acct_1".into()),
        execution_user_id: UserId("exec_1".into()),
        device_pubkey_hex: "00".repeat(32),
    };
    let sid = lody_ports::SessionId("sess_cc".into());
    let idx_err = cc_port
        .get_file_index(&connected, &ws, &sid, Some("sess_cc"), None)
        .expect("transport ok")
        .expect_err("ConnectedMember must stay refused on get_file_index");
    assert_eq!(
        idx_err.code,
        lody_ports::CodeCollabErrorCode::PermissionDenied
    );
    let enc_err = cc_port
        .search_files(&encrypted, &ws, &sid, Some("sess_cc"), None, "hello", None)
        .expect("transport ok")
        .expect_err("EncryptedMember must stay refused on direct search_files");
    assert_eq!(
        enc_err.code,
        lody_ports::CodeCollabErrorCode::PermissionDenied
    );
}
