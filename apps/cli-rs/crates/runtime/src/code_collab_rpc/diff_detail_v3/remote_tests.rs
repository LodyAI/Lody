use super::super::tests::{
    ScopedMemoryProjects, TestDataPlane, build_code_collab_test_runtime_with, meta_map,
};
use super::*;
use flate2::read::GzDecoder;
use lody_app::{
    CodeCollabCallContext, CodeCollabRpcPort, CodeCollabV3DiffReadItem,
    CodeCollabV3DiffReadRequest, CodeCollabV3DiffReadResponse, CodeCollabV3DiffRequest,
    CodeCollabV3DiffResponse, CodeCollabV3DiffSource, CodeCollabV3ErrorCode,
    CodeCollabV3MessageBudget, CodeCollabV3VerifiedStreamsCaller, LocalProjectId,
    LocalProjectRecord, ProfileId, UserId, VerifiedPrincipal, WorkspaceId,
};
use lody_ports::{CodeCollabV3StreamsAuthKind, DiffCaptureScope, VirtualClock, WorktreePort};
use lody_worktree::{GitWorktreeManager, LocalTurnDiffStore};
use serde_json::json;
use std::fs;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

fn git(root: &Path, args: &[&str]) {
    let out = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}

fn local_caller() -> VerifiedPrincipal {
    VerifiedPrincipal::LocalHost {
        caller_pid: Some(42),
        account_id: Some(UserId("u_local".to_string())),
    }
}

fn e2ee_caller(account: &str, exec_user: &str, device_hex_char: char) -> VerifiedPrincipal {
    VerifiedPrincipal::EncryptedMember {
        profile_id: ProfileId("prof_e2ee".to_string()),
        account_id: UserId(account.to_string()),
        execution_user_id: UserId(exec_user.to_string()),
        device_pubkey_hex: device_hex_char.to_string().repeat(64),
    }
}

fn streams_guest(
    ws: &WorkspaceId,
    session: &str,
    user: &str,
    auth_gen: &str,
) -> CodeCollabV3VerifiedStreamsCaller {
    CodeCollabV3VerifiedStreamsCaller {
        workspace_id: ws.clone(),
        machine_id: "m_here".to_string(),
        session_id: session.to_string(),
        owner_session_id: session.to_string(),
        subject_user_id: UserId(user.to_string()),
        caller_device_id: format!("dev_{user}"),
        auth_generation: auth_gen.to_string(),
        scope: CodeCollabV3StreamsAuthKind::SessionRead,
        expires_at_ms: u64::MAX,
    }
}

fn call_ctx<'a>(
    caller: &'a VerifiedPrincipal,
    ws: &'a WorkspaceId,
    owner: &'a str,
) -> CodeCollabCallContext<'a> {
    CodeCollabCallContext {
        caller,
        workspace_id: ws,
        owner_session_id_hint: Some(owner),
    }
}

fn diff_req(
    host_instance: &str,
    session_id: &str,
    source: CodeCollabV3DiffSource,
) -> CodeCollabV3DiffRequest {
    CodeCollabV3DiffRequest {
        session_id: session_id.to_string(),
        root_id: "main".to_string(),
        host_instance: host_instance.to_string(),
        capability_generation: 1,
        source,
        cursor: None,
        limit: None,
        if_revision: None,
        path: None,
        paths: None,
        focus_path: None,
        comparison_id: None,
        inline_budget_bytes: None,
        known_keys: None,
        accept_encodings: None,
    }
}

fn decode_block(blk: &CodeCollabV3ReadBlock) -> Vec<u8> {
    let raw_enc = BASE64_STANDARD.decode(&blk.data).unwrap();
    assert_eq!(raw_enc.len(), blk.encoded_length);
    let out = match blk.encoding {
        CodeCollabV3BlockEncoding::Raw => raw_enc,
        CodeCollabV3BlockEncoding::Zstd => panic!("zstd was not negotiated"),
        CodeCollabV3BlockEncoding::Gzip => {
            let mut dec = GzDecoder::new(&raw_enc[..]);
            let mut buf = Vec::new();
            dec.read_to_end(&mut buf).unwrap();
            buf
        }
    };
    assert_eq!(out.len(), blk.raw_length);
    assert_eq!(sha256_digest(&out), blk.block_digest);
    out
}

fn init_git_repo(repo: &Path) {
    fs::create_dir_all(repo).unwrap();
    git(repo, &["init", "-q"]);
    git(repo, &["config", "user.email", "t@example.com"]);
    git(repo, &["config", "user.name", "T"]);
}

fn setup_remote_env(
    ws_id: &str,
    project_root: PathBuf,
    data_dir: &Path,
    decoy_home: &Path,
    store: Arc<LocalTurnDiffStore>,
    clock: Arc<VirtualClock>,
) -> (
    RuntimeCodeCollabRpc,
    Arc<TestDataPlane>,
    Arc<GitWorktreeManager>,
) {
    fs::create_dir_all(data_dir).unwrap();
    fs::create_dir_all(decoy_home).unwrap();
    let projects = Arc::new(ScopedMemoryProjects::new());
    projects.insert(
        ws_id,
        LocalProjectRecord {
            project_id: LocalProjectId("local-project-1".to_string()),
            name: "proj".to_string(),
            root_path: project_root,
            git_summary: None,
        },
    );
    let dp = Arc::new(TestDataPlane::default());
    let worktree = Arc::new(GitWorktreeManager::new(data_dir.join("repos")));
    let rt = build_code_collab_test_runtime_with(
        data_dir.to_path_buf(),
        decoy_home.to_path_buf(),
        projects,
        Arc::clone(&dp),
        store,
        Arc::clone(&worktree) as Arc<dyn WorktreePort>,
        clock,
    );
    (RuntimeCodeCollabRpc::new(rt), dp, worktree)
}

#[test]
fn e2ee_session_read_and_owner_diff_details_exclusivity_rebinding_and_turn_history() {
    let tmp = tempfile::tempdir().unwrap();
    let project_root = tmp.path().join("project");
    let data_dir = tmp.path().join("data");
    init_git_repo(&project_root);
    fs::write(project_root.join("app.rs"), "fn main() {}\n").unwrap();
    git(&project_root, &["add", "."]);
    git(&project_root, &["commit", "-qm", "init"]);

    let clock = Arc::new(VirtualClock::new(10_000));
    let store = Arc::new(LocalTurnDiffStore::new(data_dir.clone()));
    let ws = WorkspaceId("ws_e2ee_diff".to_string());
    let (rpc, dp, _worktree) = setup_remote_env(
        &ws.0,
        project_root.clone(),
        &data_dir,
        &tmp.path().join("home"),
        Arc::clone(&store),
        Arc::clone(&clock),
    );
    let host = rpc.host_instance().to_string();

    // Create a genuine session-exclusive worktree for `s_excl` at the path resolved by GitWorktreeManager.
    let wt_path = data_dir
        .join("repos")
        .join("local-project-1")
        .join("worktrees")
        .join("s_excl");
    fs::create_dir_all(wt_path.parent().unwrap()).unwrap();
    git(
        &project_root,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "s_excl",
            wt_path.to_str().unwrap(),
        ],
    );

    // Edit files in the exclusive worktree (including a multi-segment large diff).
    let mut big_head = String::new();
    for i in 0..100 {
        big_head.push_str(&format!("line-{i:03}-{:0>480}\n", i));
    }
    fs::write(wt_path.join("app.rs"), "fn main() { println!(\"ok\"); }\n").unwrap();
    fs::write(wt_path.join("big.txt"), &big_head).unwrap();

    // Capture a real LTD1 Turn snapshot for `s_shared` so non-owner can read Turn history on shared root.
    fs::write(project_root.join("app.rs"), "fn main() { /* turn */ }\n").unwrap();
    let turn_id = TurnId("turn_shared_1".to_string());
    store
        .capture_turn_snapshot(
            &ws,
            &SessionId("s_shared".to_string()),
            &turn_id,
            &project_root,
            &DiffCaptureScope::UncommittedOnly,
            10_000,
        )
        .unwrap();
    // Mutate shared project root after turn capture to verify Turn reads LTD1, not disk.
    fs::write(project_root.join("app.rs"), "fn main() { /* shared */ }\n").unwrap();

    // Register session metadata: `s_excl` uses worktree, `s_shared` uses shared project root.
    dp.metas.lock().insert(
        (ws.0.clone(), "s_excl".to_string()),
        meta_map(vec![
            ("machineId", json!("m_here")),
            (
                "project",
                json!({ "kind": "local", "localProjectId": "local-project-1", "useWorktree": true }),
            ),
        ]),
    );
    dp.metas.lock().insert(
        (ws.0.clone(), "s_shared".to_string()),
        meta_map(vec![
            ("machineId", json!("m_here")),
            (
                "project",
                json!({ "kind": "local", "localProjectId": "local-project-1", "useWorktree": false }),
            ),
        ]),
    );

    let member_a = e2ee_caller("u_member_a", "u_member_a", 'a');
    let member_b = e2ee_caller("u_member_b", "u_member_b", 'b');
    let owner = e2ee_caller("u_owner", "u_owner", 'f');
    let budget = CodeCollabV3MessageBudget::E2EE_FEATURE_RPC;

    // 1. Non-owner E2EE `sessionRead` SUCCEEDS on exclusive worktree (`path`, `paths`, `focusPath`, patch pagination, `diff-read`).
    let mut focus_req = diff_req(
        &host,
        "s_excl",
        CodeCollabV3DiffSource::Current { scope: None },
    );
    focus_req.focus_path = Some("app.rs".to_string());
    focus_req.inline_budget_bytes = Some(8_192);
    focus_req.accept_encodings = Some(vec![
        CodeCollabV3BlockEncoding::Raw,
        CodeCollabV3BlockEncoding::Gzip,
    ]);
    let focus_resp = rpc
        .v3_e2ee_diff(
            call_ctx(&member_a, &ws, "s_excl"),
            false,
            &focus_req,
            budget,
        )
        .unwrap();
    assert!(budget.fits(&focus_resp));
    let CodeCollabV3DiffResponse::Ok(list_ok) = focus_resp else {
        panic!("expected e2ee focus list ok, got {focus_resp:?}");
    };
    assert!(list_ok.focus_detail.is_some());

    // Batch `paths` + `v3_e2ee_diff_read` under E2EE_FEATURE_RPC budget.
    let mut batch_req = diff_req(
        &host,
        "s_excl",
        CodeCollabV3DiffSource::Current { scope: None },
    );
    batch_req.comparison_id = Some(list_ok.comparison_id.clone());
    batch_req.paths = Some(vec!["app.rs".to_string(), "big.txt".to_string()]);
    let batch_resp = rpc
        .v3_e2ee_diff(
            call_ctx(&member_a, &ws, "s_excl"),
            false,
            &batch_req,
            budget,
        )
        .unwrap();
    assert!(budget.fits(&batch_resp));
    let CodeCollabV3DiffResponse::Details(batch_ok) = batch_resp else {
        panic!("expected e2ee batch ok, got {batch_resp:?}");
    };
    let app_head_handle = batch_ok.details[0].head.as_ref().unwrap().handle.clone();
    let big_head_handle = batch_ok.details[1].head.as_ref().unwrap().handle.clone();

    let read_req = CodeCollabV3DiffReadRequest {
        session_id: "s_excl".to_string(),
        root_id: "main".to_string(),
        host_instance: host.clone(),
        capability_generation: 1,
        comparison_id: list_ok.comparison_id.clone(),
        reads: vec![
            CodeCollabV3DiffReadItem {
                handle: app_head_handle.clone(),
                offset: 0,
                length: 1024,
            },
            CodeCollabV3DiffReadItem {
                handle: big_head_handle.clone(),
                offset: 0,
                length: 1024,
            },
        ],
        accept_encodings: Some(vec![
            CodeCollabV3BlockEncoding::Raw,
            CodeCollabV3BlockEncoding::Gzip,
        ]),
    };
    let read_resp = rpc
        .v3_e2ee_diff_read(call_ctx(&member_a, &ws, "s_excl"), false, &read_req, budget)
        .unwrap();
    assert!(budget.fits(&read_resp));
    let CodeCollabV3DiffReadResponse::Ok(read_ok) = read_resp else {
        panic!("expected e2ee diff_read ok, got {read_resp:?}");
    };
    let CodeCollabV3DiffReadItemResult::Ok(item0) = &read_ok.results[0] else {
        panic!("expected ok item0");
    };
    assert_eq!(
        decode_block(&item0.blocks[0]),
        b"fn main() { println!(\"ok\"); }\n"
    );

    // 2. Non-owner E2EE `sessionRead` is DENIED on shared non-worktree `current` diff,
    //    while E2EE machine-owner SUCCEEDS and non-owner SUCCEEDS on `Turn` history!
    let mut shared_req = diff_req(
        &host,
        "s_shared",
        CodeCollabV3DiffSource::Current { scope: None },
    );
    shared_req.path = Some("app.rs".to_string());
    let denied = rpc
        .v3_e2ee_diff(
            call_ctx(&member_a, &ws, "s_shared"),
            false,
            &shared_req,
            budget,
        )
        .unwrap();
    assert!(matches!(
        denied,
        CodeCollabV3DiffResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));

    // Also verify generic `v3_diff` fails closed for E2EE detail requests on shared root.
    let denied_default = rpc
        .v3_diff(call_ctx(&member_a, &ws, "s_shared"), &shared_req, budget)
        .unwrap();
    assert!(matches!(
        denied_default,
        CodeCollabV3DiffResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));

    // Machine owner succeeds on shared root `current` diff + `v3_e2ee_diff_read`.
    let owner_det = rpc
        .v3_e2ee_diff(call_ctx(&owner, &ws, "s_shared"), true, &shared_req, budget)
        .unwrap();
    let CodeCollabV3DiffResponse::Details(owner_ok) = owner_det else {
        panic!("expected owner shared diff ok, got {owner_det:?}");
    };
    let owner_handle = owner_ok.details[0].head.as_ref().unwrap().handle.clone();
    let owner_read = rpc
        .v3_e2ee_diff_read(
            call_ctx(&owner, &ws, "s_shared"),
            true,
            &CodeCollabV3DiffReadRequest {
                session_id: "s_shared".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                comparison_id: owner_ok.comparison_id.clone(),
                reads: vec![CodeCollabV3DiffReadItem {
                    handle: owner_handle,
                    offset: 0,
                    length: 1024,
                }],
                accept_encodings: None,
            },
            budget,
        )
        .unwrap();
    assert!(matches!(owner_read, CodeCollabV3DiffReadResponse::Ok(_)));

    // Non-owner succeeds on Turn history on `s_shared`.
    let mut turn_req = diff_req(
        &host,
        "s_shared",
        CodeCollabV3DiffSource::Turn {
            turn_id: turn_id.0.clone(),
        },
    );
    turn_req.path = Some("app.rs".to_string());
    let turn_det = rpc
        .v3_e2ee_diff(
            call_ctx(&member_a, &ws, "s_shared"),
            false,
            &turn_req,
            budget,
        )
        .unwrap();
    let CodeCollabV3DiffResponse::Details(turn_ok) = turn_det else {
        panic!("expected non-owner turn diff ok, got {turn_det:?}");
    };
    let turn_handle = turn_ok.details[0].head.as_ref().unwrap().handle.clone();
    let turn_read = rpc
        .v3_e2ee_diff_read(
            call_ctx(&member_a, &ws, "s_shared"),
            false,
            &CodeCollabV3DiffReadRequest {
                session_id: "s_shared".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                comparison_id: turn_ok.comparison_id,
                reads: vec![CodeCollabV3DiffReadItem {
                    handle: turn_handle,
                    offset: 0,
                    length: 1024,
                }],
                accept_encodings: None,
            },
            budget,
        )
        .unwrap();
    let CodeCollabV3DiffReadResponse::Ok(turn_read_ok) = turn_read else {
        panic!("expected non-owner turn diff_read ok, got {turn_read:?}");
    };
    let CodeCollabV3DiffReadItemResult::Ok(t_item) = &turn_read_ok.results[0] else {
        panic!("expected ok turn item");
    };
    assert_eq!(
        decode_block(&t_item.blocks[0]),
        b"fn main() { /* turn */ }\n"
    );

    // 3. Cross-principal handle rejection + selective principal revocation cache purge.
    let mut mb_req = diff_req(
        &host,
        "s_excl",
        CodeCollabV3DiffSource::Current { scope: None },
    );
    mb_req.path = Some("app.rs".to_string());
    let CodeCollabV3DiffResponse::Details(mb_ok) = rpc
        .v3_e2ee_diff(call_ctx(&member_b, &ws, "s_excl"), false, &mb_req, budget)
        .unwrap()
    else {
        panic!("expected member_b details");
    };
    let mb_handle = mb_ok.details[0].head.as_ref().unwrap().handle.clone();

    // Mixing member_a's handle into member_b's batch rejects the ENTIRE batch with PermissionDenied.
    let cross_resp = rpc
        .v3_e2ee_diff_read(
            call_ctx(&member_b, &ws, "s_excl"),
            false,
            &CodeCollabV3DiffReadRequest {
                session_id: "s_excl".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                comparison_id: mb_ok.comparison_id.clone(),
                reads: vec![
                    CodeCollabV3DiffReadItem {
                        handle: mb_handle.clone(),
                        offset: 0,
                        length: 64,
                    },
                    CodeCollabV3DiffReadItem {
                        handle: app_head_handle.clone(),
                        offset: 0,
                        length: 64,
                    },
                ],
                accept_encodings: None,
            },
            budget,
        )
        .unwrap();
    assert!(matches!(
        cross_resp,
        CodeCollabV3DiffReadResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));

    // Revoking member_a purges ONLY member_a's handles/snapshots while member_b remains readable.
    let member_a_key = format!("e2ee:{}:u_member_a:u_member_a:{}", ws.0, "a".repeat(64));
    rpc.purge_v3_principal_caches(&ws, "s_excl", &member_a_key);
    let revoked_read = rpc
        .v3_e2ee_diff_read(call_ctx(&member_a, &ws, "s_excl"), false, &read_req, budget)
        .unwrap();
    assert!(matches!(
        revoked_read,
        CodeCollabV3DiffReadResponse::Error(e) if e.code == CodeCollabV3ErrorCode::Stale
    ));
    let mb_still_ok = rpc
        .v3_e2ee_diff_read(
            call_ctx(&member_b, &ws, "s_excl"),
            false,
            &CodeCollabV3DiffReadRequest {
                session_id: "s_excl".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                comparison_id: mb_ok.comparison_id.clone(),
                reads: vec![CodeCollabV3DiffReadItem {
                    handle: mb_handle.clone(),
                    offset: 0,
                    length: 64,
                }],
                accept_encodings: None,
            },
            budget,
        )
        .unwrap();
    assert!(matches!(mb_still_ok, CodeCollabV3DiffReadResponse::Ok(_)));

    // 4. Mid-flight root rebinding (`s_excl` loses exclusivity -> `useWorktree: false`):
    //    `v3_e2ee_diff_read` MUST fail closed with `PermissionDenied` in the trusted handle domain!
    dp.metas.lock().insert(
        (ws.0.clone(), "s_excl".to_string()),
        meta_map(vec![
            ("machineId", json!("m_here")),
            (
                "project",
                json!({ "kind": "local", "localProjectId": "local-project-1", "useWorktree": false }),
            ),
        ]),
    );
    let rebound_read = rpc
        .v3_e2ee_diff_read(
            call_ctx(&member_b, &ws, "s_excl"),
            false,
            &CodeCollabV3DiffReadRequest {
                session_id: "s_excl".to_string(),
                root_id: "main".to_string(),
                host_instance: host,
                capability_generation: 1,
                comparison_id: mb_ok.comparison_id,
                reads: vec![CodeCollabV3DiffReadItem {
                    handle: mb_handle,
                    offset: 0,
                    length: 64,
                }],
                accept_encodings: None,
            },
            budget,
        )
        .unwrap();
    assert!(matches!(
        rebound_read,
        CodeCollabV3DiffReadResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));
}

#[test]
fn plain_streams_session_read_guest_diff_details_and_diff_read_with_plane_budget() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    init_git_repo(&repo);
    let mut base_big = String::new();
    let mut head_big = String::new();
    for i in 0..90 {
        let pad = format!("{:0>480}", i);
        base_big.push_str(&format!("sb-{i:03}-{pad}\n"));
        head_big.push_str(&format!("sh-{i:03}-{pad}\n"));
    }
    fs::write(repo.join("big.txt"), &base_big).unwrap();
    fs::write(repo.join("note.txt"), "hello\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "init"]);
    fs::write(repo.join("big.txt"), &head_big).unwrap();
    fs::write(repo.join("note.txt"), "hello guest\n").unwrap();

    let clock = Arc::new(VirtualClock::new(20_000));
    let store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let ws = WorkspaceId("ws_streams_diff".to_string());
    let (rpc, dp, _) = setup_remote_env(
        &ws.0,
        repo,
        &tmp.path().join("data"),
        &tmp.path().join("home"),
        store,
        Arc::clone(&clock),
    );
    dp.metas.lock().insert(
        (ws.0.clone(), "s1".to_string()),
        meta_map(vec![
            ("machineId", json!("m_here")),
            (
                "project",
                json!({ "kind": "local", "localProjectId": "local-project-1", "useWorktree": false }),
            ),
        ]),
    );
    let host = rpc.host_instance().to_string();
    let guest_1 = streams_guest(&ws, "s1", "u_guest_1", "gen1");
    let guest_1_rot = streams_guest(&ws, "s1", "u_guest_1", "gen2");
    let guest_2 = streams_guest(&ws, "s1", "u_guest_2", "gen1");
    let streams_budget = CodeCollabV3MessageBudget::plain_streams(420);

    // 1. Plain Streams Guest can access `focusPath`, `path` patch pagination, `paths`, and `v3_streams_diff_read`
    //    even on a shared non-worktree root, strictly within the plain-Streams AES-GCM+base64url budget.
    let mut focus_req = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
    focus_req.focus_path = Some("note.txt".to_string());
    focus_req.inline_budget_bytes = Some(8_192);
    let focus_resp = rpc
        .v3_streams_diff(&guest_1, &focus_req, streams_budget)
        .unwrap();
    assert!(streams_budget.fits(&focus_resp));
    let CodeCollabV3DiffResponse::Ok(list_ok) = focus_resp else {
        panic!("expected streams focus ok, got {focus_resp:?}");
    };
    assert!(list_ok.focus_detail.is_some());

    // Patch pagination for `big.txt` under streams_budget.
    let mut p_req = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
    p_req.comparison_id = Some(list_ok.comparison_id.clone());
    p_req.path = Some("big.txt".to_string());
    p_req.limit = Some(1);
    let mut p_cursor = None;
    let mut seg_handles = Vec::new();
    loop {
        p_req.cursor = p_cursor.clone();
        let resp = rpc
            .v3_streams_diff(&guest_1, &p_req, streams_budget)
            .unwrap();
        assert!(streams_budget.fits(&resp));
        let CodeCollabV3DiffResponse::Details(det) = resp else {
            panic!("expected streams patch page ok, got {resp:?}");
        };
        let patch = det.details[0].patch.as_ref().unwrap();
        for s in &patch.segments {
            seg_handles.push((s.handle.clone(), s.raw_bytes));
        }
        if let Some(next) = &patch.next_cursor {
            p_cursor = Some(next.clone());
        } else {
            break;
        }
    }
    assert!(seg_handles.len() >= 3);

    // Read patch segment via `v3_streams_diff_read` with gzip under streams_budget.
    let read_req = CodeCollabV3DiffReadRequest {
        session_id: "s1".to_string(),
        root_id: "main".to_string(),
        host_instance: host.clone(),
        capability_generation: 1,
        comparison_id: list_ok.comparison_id.clone(),
        reads: vec![CodeCollabV3DiffReadItem {
            handle: seg_handles[0].0.clone(),
            offset: 0,
            length: seg_handles[0].1 as usize,
        }],
        accept_encodings: Some(vec![
            CodeCollabV3BlockEncoding::Raw,
            CodeCollabV3BlockEncoding::Gzip,
        ]),
    };
    let read_resp = rpc
        .v3_streams_diff_read(&guest_1, &read_req, streams_budget)
        .unwrap();
    assert!(streams_budget.fits(&read_resp));
    assert!(matches!(read_resp, CodeCollabV3DiffReadResponse::Ok(_)));

    // 2. Auth generation rotation or another Guest cannot use guest_1's comparison/handle (`PermissionDenied`).
    let rot_resp = rpc
        .v3_streams_diff_read(&guest_1_rot, &read_req, streams_budget)
        .unwrap();
    assert!(matches!(
        rot_resp,
        CodeCollabV3DiffReadResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));

    // 3. Guest 2 gets its own handle; revoking Guest 1 purges ONLY Guest 1's caches.
    let mut g2_req = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
    g2_req.path = Some("note.txt".to_string());
    let CodeCollabV3DiffResponse::Details(g2_ok) = rpc
        .v3_streams_diff(&guest_2, &g2_req, streams_budget)
        .unwrap()
    else {
        panic!("expected guest_2 ok");
    };
    let g2_handle = g2_ok.details[0].head.as_ref().unwrap().handle.clone();

    rpc.purge_v3_principal_caches(&ws, "s1", &guest_1.principal_key());
    let g1_revoked = rpc
        .v3_streams_diff_read(&guest_1, &read_req, streams_budget)
        .unwrap();
    assert!(matches!(
        g1_revoked,
        CodeCollabV3DiffReadResponse::Error(e) if e.code == CodeCollabV3ErrorCode::Stale
    ));
    let g2_read_req = CodeCollabV3DiffReadRequest {
        session_id: "s1".to_string(),
        root_id: "main".to_string(),
        host_instance: host,
        capability_generation: 1,
        comparison_id: g2_ok.comparison_id,
        reads: vec![CodeCollabV3DiffReadItem {
            handle: g2_handle,
            offset: 0,
            length: 64,
        }],
        accept_encodings: None,
    };
    assert!(matches!(
        rpc.v3_streams_diff_read(&guest_2, &g2_read_req, streams_budget)
            .unwrap(),
        CodeCollabV3DiffReadResponse::Ok(_)
    ));

    // 4. Handle & comparison expiry after TTL.
    clock.advance_ms((GRANT_TTL_MS + 1) as u64);
    let g2_expired = rpc
        .v3_streams_diff_read(&guest_2, &g2_read_req, streams_budget)
        .unwrap();
    assert!(matches!(
        g2_expired,
        CodeCollabV3DiffReadResponse::Error(e) if e.code == CodeCollabV3ErrorCode::Stale
    ));
}

#[test]
fn remote_sensitive_paths_blocked_across_current_rename_turn_history_and_diff_read() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    init_git_repo(&repo);
    fs::create_dir_all(repo.join(".aws")).unwrap();
    fs::create_dir_all(repo.join(".ssh")).unwrap();
    fs::create_dir_all(repo.join("src")).unwrap();
    fs::write(
        repo.join(".aws/credentials"),
        "aws_secret_access_key=TOPSECRET\n",
    )
    .unwrap();
    fs::write(repo.join("src/safe.rs"), "pub fn ok() {}\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "init"]);

    // Rename sensitive `.aws/credentials` -> `public_copy.txt`, create untracked `.ssh/id_rsa`, and edit `src/safe.rs`.
    git(&repo, &["mv", ".aws/credentials", "public_copy.txt"]);
    fs::write(repo.join(".ssh/id_rsa"), "PRIVATE KEY DATA\n").unwrap();
    fs::write(repo.join("src/safe.rs"), "pub fn ok() -> i32 { 1 }\n").unwrap();

    let clock = Arc::new(VirtualClock::new(30_000));
    let store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let ws = WorkspaceId("ws_sens".to_string());
    let (rpc, dp, _) = setup_remote_env(
        &ws.0,
        repo.clone(),
        &tmp.path().join("data"),
        &tmp.path().join("home"),
        Arc::clone(&store),
        clock,
    );
    dp.metas.lock().insert(
        (ws.0.clone(), "s1".to_string()),
        meta_map(vec![
            ("machineId", json!("m_here")),
            (
                "project",
                json!({ "kind": "local", "localProjectId": "local-project-1", "useWorktree": false }),
            ),
        ]),
    );

    // Capture a real LTD1 Turn snapshot containing BOTH `.ssh/id_rsa` and `src/safe.rs`.
    let turn_id = TurnId("turn_sens_1".to_string());
    store
        .capture_turn_snapshot(
            &ws,
            &SessionId("s1".to_string()),
            &turn_id,
            &repo,
            &DiffCaptureScope::UncommittedOnly,
            30_000,
        )
        .unwrap();

    let host = rpc.host_instance().to_string();
    let owner = e2ee_caller("u_owner", "u_owner", 'e');
    let guest = streams_guest(&ws, "s1", "u_guest", "gen1");
    let e2ee_budget = CodeCollabV3MessageBudget::E2EE_FEATURE_RPC;
    let streams_budget = CodeCollabV3MessageBudget::plain_streams(420);

    // Helper checks for BOTH E2EE (even machine owner!) and Plain Streams Guest:
    // 1. Direct sensitive `path` (current & turn) returns `PermissionDenied`.
    for src in [
        CodeCollabV3DiffSource::Current { scope: None },
        CodeCollabV3DiffSource::Turn {
            turn_id: turn_id.0.clone(),
        },
    ] {
        let mut req = diff_req(&host, "s1", src.clone());
        req.path = Some(".ssh/id_rsa".to_string());
        assert!(matches!(
            rpc.v3_e2ee_diff(call_ctx(&owner, &ws, "s1"), true, &req, e2ee_budget).unwrap(),
            CodeCollabV3DiffResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
        ));
        assert!(matches!(
            rpc.v3_streams_diff(&guest, &req, streams_budget).unwrap(),
            CodeCollabV3DiffResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
        ));

        // 2. Sensitive `focusPath` returns `PermissionDenied`.
        let mut f_req = diff_req(&host, "s1", src);
        f_req.focus_path = Some(".ssh/id_rsa".to_string());
        assert!(matches!(
            rpc.v3_e2ee_diff(call_ctx(&owner, &ws, "s1"), true, &f_req, e2ee_budget).unwrap(),
            CodeCollabV3DiffResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
        ));
        assert!(matches!(
            rpc.v3_streams_diff(&guest, &f_req, streams_budget).unwrap(),
            CodeCollabV3DiffResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
        ));
    }

    // 3. Renamed-from-sensitive `public_copy.txt` (old path `.aws/credentials`) is excluded from remote diff!
    let mut rename_req = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
    rename_req.path = Some("public_copy.txt".to_string());
    assert!(matches!(
        rpc.v3_e2ee_diff(call_ctx(&owner, &ws, "s1"), true, &rename_req, e2ee_budget).unwrap(),
        CodeCollabV3DiffResponse::Error(e) if matches!(e.code, CodeCollabV3ErrorCode::Unavailable | CodeCollabV3ErrorCode::PermissionDenied)
    ));
    assert!(matches!(
        rpc.v3_streams_diff(&guest, &rename_req, streams_budget).unwrap(),
        CodeCollabV3DiffResponse::Error(e) if matches!(e.code, CodeCollabV3ErrorCode::Unavailable | CodeCollabV3ErrorCode::PermissionDenied)
    ));

    // 4. Batch `paths` containing a sensitive path returns `PermissionDenied` before probing.
    let CodeCollabV3DiffResponse::Ok(list_ok) = rpc
        .v3_streams_diff(
            &guest,
            &diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None }),
            streams_budget,
        )
        .unwrap()
    else {
        panic!("expected streams list ok");
    };
    let mut batch_sens = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
    batch_sens.comparison_id = Some(list_ok.comparison_id);
    batch_sens.paths = Some(vec!["src/safe.rs".to_string(), ".ssh/id_rsa".to_string()]);
    assert!(matches!(
        rpc.v3_streams_diff(&guest, &batch_sens, streams_budget).unwrap(),
        CodeCollabV3DiffResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));

    // 5. Safe path in Turn history succeeds on remote, and LocalHost still sees `.ssh/id_rsa` as before.
    let mut safe_turn = diff_req(
        &host,
        "s1",
        CodeCollabV3DiffSource::Turn { turn_id: turn_id.0 },
    );
    safe_turn.path = Some("src/safe.rs".to_string());
    assert!(matches!(
        rpc.v3_streams_diff(&guest, &safe_turn, streams_budget)
            .unwrap(),
        CodeCollabV3DiffResponse::Details(_)
    ));

    let local = local_caller();
    let mut local_req = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
    local_req.path = Some(".ssh/id_rsa".to_string());
    assert!(matches!(
        rpc.v3_diff(
            call_ctx(&local, &ws, "s1"),
            &local_req,
            CodeCollabV3MessageBudget::LOCAL_IPC
        )
        .unwrap(),
        CodeCollabV3DiffResponse::Details(_)
    ));
}
