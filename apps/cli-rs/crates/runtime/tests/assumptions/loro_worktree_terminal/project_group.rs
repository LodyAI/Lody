use super::*;
use base64::Engine as _;
use lody_ports::code_collab_v3::CodeCollabV3DiffResponse;
use lody_ports::{CodeCollabCallContext, LocalProjectId};

const MACHINE: &str = "m-group";
const SESSION: &str = "0a1b2c3d-4e5f-6789-abcd-ef0123456789";
const GROUP_ROOT: &str = "project-shop-7d3f1c2a-0000-4000-8000-000000000001";

struct Fixture {
    temp: tempfile::TempDir,
    hub: Arc<LoroEngineHub>,
    ws: WorkspaceId,
}

struct Started {
    runtime: DaemonRuntime,
    acp: Arc<ScriptedWorkdirAcpState>,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().expect("tempdir");
        std::fs::create_dir_all(temp.path().join("home")).expect("home");
        let hub = LoroEngineHub::open_dir(
            temp.path().join("data/engine"),
            MachineId(MACHINE.to_string()),
        )
        .expect("hub");
        Self {
            temp,
            hub,
            ws: WorkspaceId("local".to_string()),
        }
    }

    fn repository(&self, name: &str) -> (PathBuf, LocalProjectId) {
        let root = self.temp.path().join(name);
        init_git_repo_on_main(&root);
        (root.clone(), self.register(name, &root))
    }

    fn register(&self, name: &str, root: &Path) -> LocalProjectId {
        FlockProjectStore::local(Arc::clone(&self.hub))
            .register_project(name, root)
            .expect("register project")
            .project_id
    }

    /// What the desktop app writes when a user starts a conversation in a group.
    fn create_session(&self, members: Value) {
        seed_loro_session_and_config(
            &self.hub,
            &self.ws,
            MACHINE,
            SESSION,
            json!({ "kind": "local", "localProjectId": members["web"]["src"]["localProjectId"] }),
            vec![(
                "projectRun",
                json!({
                    "id": GROUP_ROOT.trim_start_matches("project-shop-"),
                    "name": "Shop",
                    "instructions": "Keep the API stable.",
                    "root": GROUP_ROOT,
                    "members": members,
                }),
            )],
        );
    }

    fn start(&self) -> Started {
        let acp = Arc::new(ScriptedWorkdirAcpState::default());
        let runtime = build_real_loro_runtime(
            &self.hub,
            &self.temp.path().join("data"),
            &self.temp.path().join("home"),
            &self.temp.path().join("repos"),
            MACHINE,
            Arc::clone(&acp),
            Arc::new(RecordingTerminalSink::default()),
        );
        Started { runtime, acp }
    }

    async fn send(&self, runtime: &DaemonRuntime, turn: &str) -> String {
        self.hub
            .roost_upsert_raw_entry(
                &self.ws,
                SESSION,
                &json!({
                    "id": turn,
                    "role": "user",
                    "status": "pending",
                    "items": [{ "type": "text", "text": turn }],
                }),
            )
            .expect("seed turn");
        runtime.notify_data_plane_room_changed(
            &self.ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{SESSION}"),
            },
        );
        wait_for_roost_turn_settled(&self.hub, &self.ws, SESSION, turn).await
    }

    fn meta(&self) -> Value {
        let fields = self
            .hub
            .read_session_meta_fields_map(&self.ws, SESSION)
            .expect("read meta")
            .expect("meta");
        Value::Object(fields)
    }

    fn group_dir(&self) -> PathBuf {
        self.temp
            .path()
            .join("repos")
            .join(GROUP_ROOT)
            .join("worktrees")
            .join(SESSION)
    }

    fn diff(&self, runtime: &DaemonRuntime, extra: Value) -> CodeCollabV3DiffResponse {
        let mut req = json!({
            "sessionId": SESSION,
            "rootId": "main",
            "hostInstance": runtime.code_collab_v3_host_instance(),
            "capabilityGeneration": lody_app::CODE_COLLAB_V3_CAPABILITY_GENERATION,
            "source": { "kind": "current" },
        });
        for (key, value) in extra.as_object().expect("extra") {
            req[key] = value.clone();
        }
        let caller = VerifiedPrincipal::LocalHost {
            caller_pid: Some(1),
            account_id: None,
        };
        runtime
            .code_collab_rpc()
            .expect("code collab")
            .v3_diff(
                CodeCollabCallContext {
                    caller: &caller,
                    workspace_id: &self.ws,
                    owner_session_id_hint: Some(SESSION),
                },
                &serde_json::from_value(req).expect("diff request"),
                lody_app::CodeCollabV3MessageBudget::LOCAL_IPC,
            )
            .expect("diff")
    }
}

fn local_member(order: u32, dir: &str, project: &LocalProjectId) -> Value {
    json!({
        "o": order,
        "src": { "kind": "local", "machineId": MACHINE, "localProjectId": project.0 },
        "placement": { "kind": "root", "dir": dir },
        "path": dir,
        "base": "HEAD",
    })
}

/// A user starts a conversation over two repositories and a plain folder, the agent edits
/// both repositories, the user reviews them, restarts the app and continues.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn project_group_session_edits_two_repositories_and_continues_after_restart() {
    let fx = Fixture::new();
    let (web_root, web) = fx.repository("web");
    let (api_root, api) = fx.repository("api");
    let notes_root = fx.temp.path().join("notes");
    std::fs::create_dir_all(&notes_root).expect("notes");
    std::fs::write(notes_root.join("todo.md"), "todo\n").expect("note");
    let notes = fx.register("notes", &notes_root);
    fx.create_session(json!({
        "web": local_member(0, "web", &web),
        "api": local_member(1, "api", &api),
        "notes": local_member(2, "notes", &notes),
    }));

    let first = fx.start();
    assert_eq!(fx.send(&first.runtime, "turn-1").await, "handled");
    let dir = fx.group_dir();
    let canonical = std::fs::canonicalize(&dir).expect("group dir");
    assert_eq!(first.acp.child_pwds.lock().expect("pwds")[0], canonical);
    let prompt = first.acp.prompts.lock().expect("prompts")[0].clone();
    assert!(
        prompt.contains("Project group: \"Shop\"")
            && prompt
                .contains("- \"web\": \"web\" (local repository), access worktree; base \"main\"")
            && prompt.contains("(non-Git directory, not isolated), access link")
            && prompt.contains("Keep the API stable."),
        "{prompt}"
    );

    let meta = fx.meta();
    let branch = "lody/0a1b2c3d-4e5";
    for member in ["web", "api"] {
        let row = &meta["projectRun"]["members"][member];
        assert_eq!(row["branch"], branch, "{row}");
        assert_eq!(row["base"], "main", "{row}");
        assert_eq!(row["access"], "worktree", "{row}");
        assert_eq!(
            run_git(&dir.join(member), &["branch", "--show-current"]),
            branch
        );
    }
    assert_eq!(meta["branchName"], branch);
    assert_eq!(meta["isWorktree"], true);
    assert_eq!(meta["project"]["localProjectId"], json!(web.0));
    assert_eq!(
        std::fs::read_to_string(dir.join("notes/todo.md")).expect("linked note"),
        "todo\n"
    );

    std::fs::write(dir.join("web/README.md"), "hello web\n").expect("edit web");
    std::fs::write(dir.join("api/new.txt"), "api\n").expect("edit api");
    let CodeCollabV3DiffResponse::Ok(page) = fx.diff(&first.runtime, json!({})) else {
        panic!("expected a diff page");
    };
    let page = serde_json::to_value(page).expect("page");
    assert_eq!(
        page["base"], "project",
        "header must not expose raw group:… commits: {page}"
    );
    let paths: Vec<_> = page["entries"]
        .as_array()
        .expect("entries")
        .iter()
        .map(|entry| &entry["path"])
        .collect();
    assert_eq!(paths, ["api/new.txt", "web/README.md"]);
    for (path, line) in [("api/new.txt", "+api"), ("web/README.md", "+hello web")] {
        let detail = fx.diff(
            &first.runtime,
            json!({ "path": path, "inlineBudgetBytes": 65536 }),
        );
        let detail = serde_json::to_value(detail).expect("detail");
        assert_eq!(
            detail["base"], "project",
            "detail base must be project: {detail}"
        );
        assert_eq!(detail["details"][0]["status"], "ok", "{detail}");
        let patch = detail["details"][0]["inlinePatch"]["blocks"][0]["data"]
            .as_str()
            .expect("patch");
        let patch = base64::engine::general_purpose::STANDARD
            .decode(patch)
            .expect("base64");
        assert!(String::from_utf8_lossy(&patch).contains(line), "{detail}");
    }
    // The users' own checkouts stay as they were.
    for root in [&web_root, &api_root] {
        assert_eq!(run_git(root, &["status", "--porcelain"]), "");
        assert_eq!(run_git(root, &["branch", "--show-current"]), "main");
    }

    first.runtime.shutdown().await;
    // One worktree was deleted by hand; its commit is still on the branch.
    run_git(&dir.join("api"), &["add", "."]);
    run_git(&dir.join("api"), &["commit", "-m", "api work"]);
    std::fs::remove_dir_all(dir.join("api")).expect("remove api");
    let second = fx.start();
    assert_eq!(fx.send(&second.runtime, "turn-2").await, "handled");
    assert_eq!(second.acp.child_pwds.lock().expect("pwds")[0], canonical);
    assert!(
        !second.acp.prompts.lock().expect("prompts")[0].contains("Project group"),
        "a resumed agent already knows the group"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("web/README.md")).expect("web edit"),
        "hello web\n"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("api/new.txt")).expect("api commit"),
        "api\n"
    );
    let CodeCollabV3DiffResponse::Ok(page) = fx.diff(&second.runtime, json!({})) else {
        panic!("expected a diff page after restart");
    };
    assert_eq!(page.entries.len(), 2);
    assert_eq!(
        fx.meta()["projectRun"]["members"]["api"]["branch"],
        branch,
        "the branch is reused, not created again"
    );
    second.runtime.shutdown().await;
}

/// A group that cannot be prepared fails visibly and never runs in one repository alone.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn project_group_with_an_unavailable_member_creates_nothing() {
    let fx = Fixture::new();
    let (web_root, web) = fx.repository("web");
    fx.create_session(json!({
        "web": local_member(0, "web", &web),
        "gone": local_member(1, "gone", &LocalProjectId("local---ffffffffffff".to_string())),
    }));
    let started = fx.start();
    assert_eq!(fx.send(&started.runtime, "turn-1").await, "failed");
    assert!(started.acp.spawn_cwds.lock().expect("cwds").is_empty());
    assert!(!fx.group_dir().join("web").exists());
    assert_eq!(
        run_git(
            &web_root,
            &["for-each-ref", "--format=%(refname:short)", "refs/heads"]
        ),
        "main"
    );
    started.runtime.shutdown().await;
}

/// Each newly created member repository runs its setup script in order before the first Agent,
/// and a local member whose upstream is strictly ahead starts from the refreshed remote ref.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn project_group_runs_member_setup_scripts_and_refreshes_local_base_branch() {
    let fx = Fixture::new();
    let (web_root, web) = fx.repository("web");
    let (_api_root, api) = fx.repository("api");

    // Advance origin/main ahead of local main on `web`.
    let bare_web = fx.temp.path().join("bare-web.git");
    std::fs::create_dir_all(&bare_web).expect("bare");
    run_git(&bare_web, &["init", "--bare", "-b", "main"]);
    run_git(
        &web_root,
        &["remote", "add", "origin", bare_web.to_str().unwrap()],
    );
    run_git(&web_root, &["push", "-u", "origin", "main"]);
    let pusher = fx.temp.path().join("pusher");
    run_git(
        fx.temp.path(),
        &["clone", bare_web.to_str().unwrap(), "pusher"],
    );
    run_git(&pusher, &["config", "user.email", "test@example.invalid"]);
    run_git(&pusher, &["config", "user.name", "Test"]);
    std::fs::write(pusher.join("from-remote.txt"), "fresh\n").expect("remote file");
    run_git(&pusher, &["add", "from-remote.txt"]);
    run_git(&pusher, &["commit", "-m", "remote ahead"]);
    run_git(&pusher, &["push", "origin", "main"]);

    // Save local setup scripts for both members.
    let order_log = fx.temp.path().join("setup-order.log");
    for (name, id) in [("web", &web), ("api", &api)] {
        let dir = fx
            .temp
            .path()
            .join("data")
            .join("local-project-setup")
            .join(&id.0);
        std::fs::create_dir_all(&dir).expect("setup dir");
        let cmd = format!(
            "printf '%s\\n' '{name}' >> '{}' && printf '%s' \"$LODY_WORKTREE_BRANCH\" > setup-ran.txt",
            order_log.display()
        );
        std::fs::write(
            dir.join("setup.json"),
            json!({ "scripts": { "bash": cmd } }).to_string(),
        )
        .expect("write setup.json");
    }

    fx.create_session(json!({
        "web": local_member(0, "web", &web),
        "api": local_member(1, "api", &api),
    }));

    let started = fx.start();
    assert_eq!(fx.send(&started.runtime, "turn-1").await, "handled");
    let dir = fx.group_dir();

    // Base-branch refresh: `web` starts from the newer remote commit.
    assert_eq!(
        std::fs::read_to_string(dir.join("web/from-remote.txt"))
            .ok()
            .as_deref(),
        Some("fresh\n"),
        "web worktree must start from refreshed origin/main"
    );
    assert_eq!(
        fx.meta()["projectRun"]["members"]["web"]["base"],
        "refs/remotes/origin/main"
    );

    // Setup scripts ran serially in order before the agent started.
    assert_eq!(
        std::fs::read_to_string(&order_log).unwrap_or_default(),
        "web\napi\n"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("web/setup-ran.txt")).unwrap_or_default(),
        "lody/0a1b2c3d-4e5"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("api/setup-ran.txt")).unwrap_or_default(),
        "lody/0a1b2c3d-4e5"
    );

    // Second turn on resumed session must not re-run setup scripts.
    assert_eq!(fx.send(&started.runtime, "turn-2").await, "handled");
    assert_eq!(
        std::fs::read_to_string(&order_log).unwrap_or_default(),
        "web\napi\n"
    );
    started.runtime.shutdown().await;
}

/// A project group with a Git submodule member checks out the parent first, materializes
/// the submodule on a session branch pinned to the gitlink commit, diffs edits inside it,
/// and resumes cleanly after restart.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn project_group_materializes_and_diffs_git_submodule_member() {
    let fx = Fixture::new();
    let (web_root, web) = fx.repository("web");
    let (api_root, api) = fx.repository("api");
    let canonical_api = std::fs::canonicalize(&api_root).expect("canonical api");
    let api_commit = run_git(&api_root, &["rev-parse", "HEAD"]);
    run_git(
        &web_root,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            canonical_api.to_str().unwrap(),
            "deps/api",
        ],
    );
    run_git(&web_root, &["commit", "-m", "add api submodule"]);

    fx.create_session(json!({
        "web": local_member(0, "web", &web),
        "api": {
            "o": 1,
            "src": { "kind": "local", "machineId": MACHINE, "localProjectId": api.0 },
            "placement": { "kind": "submodule", "parent": "web", "path": "deps/api" },
            "path": "web/deps/api",
            "base": "gitlink",
        },
    }));

    let first = fx.start();
    assert_eq!(fx.send(&first.runtime, "turn-1").await, "handled");
    let dir = fx.group_dir();
    let sub_dir = dir.join("web/deps/api");
    let branch = "lody/0a1b2c3d-4e5";
    assert_eq!(run_git(&sub_dir, &["branch", "--show-current"]), branch);
    let meta = fx.meta();
    assert_eq!(meta["projectRun"]["members"]["api"]["branch"], branch);
    assert_eq!(meta["projectRun"]["members"]["api"]["base"], api_commit);
    assert_eq!(meta["projectRun"]["members"]["api"]["access"], "worktree");

    std::fs::write(sub_dir.join("sub.txt"), "hello sub\n").expect("write sub");
    let CodeCollabV3DiffResponse::Ok(page) = fx.diff(&first.runtime, json!({})) else {
        panic!("expected a diff page");
    };
    let page = serde_json::to_value(page).expect("page");
    let paths: Vec<_> = page["entries"]
        .as_array()
        .expect("entries")
        .iter()
        .map(|entry| entry["path"].as_str().unwrap_or(""))
        .collect();
    assert!(
        paths.contains(&"web/deps/api/sub.txt"),
        "expected submodule file in diff: {paths:?}"
    );
    let detail = fx.diff(
        &first.runtime,
        json!({ "path": "web/deps/api/sub.txt", "inlineBudgetBytes": 65536 }),
    );
    let detail = serde_json::to_value(detail).expect("detail");
    assert_eq!(detail["details"][0]["status"], "ok", "{detail}");
    let patch = detail["details"][0]["inlinePatch"]["blocks"][0]["data"]
        .as_str()
        .expect("patch");
    let patch = base64::engine::general_purpose::STANDARD
        .decode(patch)
        .expect("base64");
    assert!(String::from_utf8_lossy(&patch).contains("+hello sub"));

    first.runtime.shutdown().await;
    let second = fx.start();
    assert_eq!(fx.send(&second.runtime, "turn-2").await, "handled");
    assert_eq!(run_git(&sub_dir, &["branch", "--show-current"]), branch);
    second.runtime.shutdown().await;
}

/// Plain folder members are passed to the Agent via `additionalDirectories` without creating
/// a symlink when the Agent advertises `sessionCapabilities.additionalDirectories`, and fall
/// back to a symlink (`access: "link"`) when it does not.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn project_group_passes_plain_folder_as_additional_directory_when_agent_supports_it() {
    let fx = Fixture::new();
    let (_web_root, web) = fx.repository("web");
    let notes_root = fx.temp.path().join("notes");
    std::fs::create_dir_all(&notes_root).expect("notes");
    std::fs::write(notes_root.join("todo.md"), "todo\n").expect("note");
    let canonical_notes = std::fs::canonicalize(&notes_root).expect("canonical notes");
    let notes = fx.register("notes", &notes_root);
    fx.create_session(json!({
        "web": local_member(0, "web", &web),
        "notes": local_member(1, "notes", &notes),
    }));

    let started = fx.start();
    started
        .acp
        .supports_additional_directories
        .store(true, std::sync::atomic::Ordering::SeqCst);
    assert_eq!(fx.send(&started.runtime, "turn-1").await, "handled");

    let dir = fx.group_dir();
    assert!(
        !dir.join("notes").exists() && std::fs::symlink_metadata(dir.join("notes")).is_err(),
        "plain folder must not be symlinked when agent supports additionalDirectories"
    );
    let meta = fx.meta();
    assert_eq!(
        meta["projectRun"]["members"]["notes"]["access"],
        "additional"
    );
    let passed = started
        .acp
        .additional_directories
        .lock()
        .expect("additional_directories")
        .clone();
    assert_eq!(
        passed,
        vec![vec![canonical_notes.to_string_lossy().into_owned()]]
    );
    let prompt = started.acp.prompts.lock().expect("prompts")[0].clone();
    assert!(
        prompt.contains(
            "access additional; additional directory member:notes supplied to the Provider"
        ),
        "{prompt}"
    );
    started.runtime.shutdown().await;
}
