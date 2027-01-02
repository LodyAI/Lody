use super::tests::{ScopedMemoryProjects, TestDataPlane, build_code_collab_test_runtime, meta_map};
use super::*;
use lody_ports::LocalProjectRecord;
use serde_json::json;
use std::sync::Arc;
#[test]
fn v3_cursor_reverify_revocation_does_not_deadlock_and_concurrent_retries_see_registered_cursor() {
    use lody_app::{
        CodeCollabV3CommonParams, CodeCollabV3ContextRequest, CodeCollabV3ContextResponse,
        CodeCollabV3ErrorCode, CodeCollabV3MessageBudget, CodeCollabV3QueryKind,
        CodeCollabV3QueryRequest, CodeCollabV3QueryResponse,
    };

    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("mkdir data_dir");
    let decoy_home = temp.path().join("decoy-home");
    std::fs::create_dir_all(&decoy_home).expect("mkdir decoy");

    let repo_dir = temp.path().join("project-lock");
    std::fs::create_dir_all(repo_dir.join("cold")).expect("mkdir cold");
    for i in 0..160usize {
        std::fs::write(repo_dir.join(format!("cold/f_{i:04}.txt")), "x").expect("write cold");
    }

    let projects = Arc::new(ScopedMemoryProjects::new());
    projects.insert(
        "ws_a",
        LocalProjectRecord {
            project_id: LocalProjectId("proj-lock".to_string()),
            name: "project-lock".to_string(),
            root_path: repo_dir,
            git_summary: None,
        },
    );
    let dp = Arc::new(TestDataPlane::default());
    dp.metas.lock().insert(
        ("ws_a".to_string(), "s_main".to_string()),
        meta_map(vec![
            ("machineId", json!("m_here")),
            (
                "project",
                json!({ "kind": "local", "localProjectId": "proj-lock", "useWorktree": false }),
            ),
        ]),
    );

    let runtime = build_code_collab_test_runtime(
        data_dir,
        decoy_home,
        Arc::clone(&projects),
        Arc::clone(&dp),
    );
    let rpc = RuntimeCodeCollabRpc::new(runtime);
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(100),
        account_id: None,
    };
    let ws_a = WorkspaceId("ws_a".to_string());
    let local_ctx = CodeCollabCallContext {
        caller: &caller,
        workspace_id: &ws_a,
        owner_session_id_hint: Some("s_main"),
    };

    let ctx_ok = match rpc
        .v3_context(
            local_ctx,
            &CodeCollabV3ContextRequest {
                session_id: "s_main".to_string(),
            },
        )
        .unwrap()
    {
        CodeCollabV3ContextResponse::Ok(ok) => ok,
        CodeCollabV3ContextResponse::Error(err) => panic!("unexpected context err: {err:?}"),
    };

    let make_dir_req = |limit: usize, cursor: Option<String>| CodeCollabV3QueryRequest {
        common: CodeCollabV3CommonParams {
            session_id: "s_main".to_string(),
            root_id: "main".to_string(),
            host_instance: ctx_ok.host_instance.clone(),
            capability_generation: 1,
            limit: Some(limit),
            cursor,
            if_revision: None,
        },
        kind: CodeCollabV3QueryKind::Dir {
            path: "cold".to_string(),
        },
    };

    let p1 = match rpc
        .v3_query(
            local_ctx,
            &make_dir_req(20, None),
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    {
        CodeCollabV3QueryResponse::Dir(p) => p,
        other => panic!("expected page 1, got {other:?}"),
    };
    let c1 = p1.next_cursor.expect("c1");

    // Concurrent retries on `c1`: both receive identical `c2` and `c2` is registered before return.
    let p2_req = make_dir_req(20, Some(c1.clone()));
    let barrier = std::sync::Barrier::new(2);
    let (r_a, r_b) = std::thread::scope(|scope| {
        let h1 = scope.spawn(|| {
            barrier.wait();
            rpc.v3_query(local_ctx, &p2_req, CodeCollabV3MessageBudget::LOCAL_IPC)
                .unwrap()
        });
        let h2 = scope.spawn(|| {
            barrier.wait();
            rpc.v3_query(local_ctx, &p2_req, CodeCollabV3MessageBudget::LOCAL_IPC)
                .unwrap()
        });
        (h1.join().unwrap(), h2.join().unwrap())
    });
    let (p2_a, p2_b) = match (r_a, r_b) {
        (CodeCollabV3QueryResponse::Dir(a), CodeCollabV3QueryResponse::Dir(b)) => (a, b),
        other => panic!("expected concurrent dir replays to succeed: {other:?}"),
    };
    assert_eq!(p2_a.entries, p2_b.entries);
    assert_eq!(p2_a.next_cursor, p2_b.next_cursor);
    let c2 = p2_a.next_cursor.expect("c2");

    // Advancing `c2` immediately must see `c2` already registered; capture `c3` uncached,
    // and keep `c2` cached for the cached-replay revocation test.
    let p3 = match rpc
        .v3_query(
            local_ctx,
            &make_dir_req(20, Some(c2.clone())),
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    {
        CodeCollabV3QueryResponse::Dir(p) => p,
        other => panic!("expected page 3 from registered c2, got {other:?}"),
    };
    let c3 = p3.next_cursor.expect("c3");
    assert_ne!(c3, c2);

    // Resolve before revocation, then archive session mid-flight and call `execute_v3_cursor_query`
    // directly on BOTH cached (`c2`) and uncached (`c3`) cursors: must not self-deadlock on
    // `slot.lock() -> reverify_v3_access() -> purge_session()` and must purge cursors cleanly.
    let resolved = rpc
        .authorize_and_resolve_v3(local_ctx, "s_main", "main", &ctx_ok.host_instance, 1)
        .unwrap()
        .expect("authorized before revocation");
    dp.metas
        .lock()
        .get_mut(&("ws_a".to_string(), "s_main".to_string()))
        .unwrap()
        .insert("isArchived".to_string(), json!(true));

    let cached_req = make_dir_req(20, Some(c2));
    let cached_binding = browse_v3::CursorBinding::from_resolved(&resolved, &cached_req);
    let cached_revoked = rpc
        .execute_v3_cursor_query(
            &resolved,
            &cached_binding,
            cached_req.common.cursor.as_deref().unwrap(),
            20,
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert!(matches!(
        cached_revoked,
        CodeCollabV3QueryResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));

    // Now recreate a live cursor on a second session and test mid-flight revocation on the NON-CACHED path.
    dp.metas.lock().insert(
        ("ws_a".to_string(), "s_uncached".to_string()),
        meta_map(vec![
            ("machineId", json!("m_here")),
            (
                "project",
                json!({ "kind": "local", "localProjectId": "proj-lock", "useWorktree": false }),
            ),
        ]),
    );
    let ctx2 = CodeCollabCallContext {
        caller: &caller,
        workspace_id: &ws_a,
        owner_session_id_hint: Some("s_uncached"),
    };
    let u_p1 = match rpc
        .v3_query(
            ctx2,
            &CodeCollabV3QueryRequest {
                common: CodeCollabV3CommonParams {
                    session_id: "s_uncached".to_string(),
                    root_id: "main".to_string(),
                    host_instance: ctx_ok.host_instance.clone(),
                    capability_generation: 1,
                    limit: Some(20),
                    cursor: None,
                    if_revision: None,
                },
                kind: CodeCollabV3QueryKind::Dir {
                    path: "cold".to_string(),
                },
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    {
        CodeCollabV3QueryResponse::Dir(p) => p,
        other => panic!("expected page 1, got {other:?}"),
    };
    let u_c1 = u_p1.next_cursor.expect("u_c1");
    let resolved2 = rpc
        .authorize_and_resolve_v3(ctx2, "s_uncached", "main", &ctx_ok.host_instance, 1)
        .unwrap()
        .expect("authorized before revocation");
    dp.metas
        .lock()
        .get_mut(&("ws_a".to_string(), "s_uncached".to_string()))
        .unwrap()
        .insert("isArchived".to_string(), json!(true));
    let uncached_req = CodeCollabV3QueryRequest {
        common: CodeCollabV3CommonParams {
            session_id: "s_uncached".to_string(),
            root_id: "main".to_string(),
            host_instance: ctx_ok.host_instance,
            capability_generation: 1,
            limit: Some(20),
            cursor: Some(u_c1.clone()),
            if_revision: None,
        },
        kind: CodeCollabV3QueryKind::Dir {
            path: "cold".to_string(),
        },
    };
    let uncached_binding = browse_v3::CursorBinding::from_resolved(&resolved2, &uncached_req);
    let uncached_revoked = rpc
        .execute_v3_cursor_query(
            &resolved2,
            &uncached_binding,
            &u_c1,
            20,
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert!(matches!(
        uncached_revoked,
        CodeCollabV3QueryResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));
}

#[test]
fn v3_cursor_and_if_revision_reject_rebound_root_without_leaking() {
    use lody_app::{
        CodeCollabV3CheckEntry, CodeCollabV3CheckEntryKind, CodeCollabV3CommonParams,
        CodeCollabV3ContextRequest, CodeCollabV3ContextResponse, CodeCollabV3EntryOrTooLarge,
        CodeCollabV3ErrorCode, CodeCollabV3MessageBudget, CodeCollabV3QueryKind,
        CodeCollabV3QueryRequest, CodeCollabV3QueryResponse,
    };

    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("mkdir data_dir");
    let decoy_home = temp.path().join("decoy-home");
    std::fs::create_dir_all(&decoy_home).expect("mkdir decoy");

    let repo_a = temp.path().join("repo-a");
    let repo_b = temp.path().join("repo-b");
    std::fs::create_dir_all(repo_a.join("items")).expect("mkdir a");
    std::fs::create_dir_all(repo_b.join("items")).expect("mkdir b");
    for i in 0..30usize {
        std::fs::write(repo_a.join(format!("items/alpha_{i:02}.txt")), "a").expect("write a");
        std::fs::write(repo_b.join(format!("items/beta_{i:02}.txt")), "b").expect("write b");
    }

    let projects = Arc::new(ScopedMemoryProjects::new());
    projects.insert(
        "ws_a",
        LocalProjectRecord {
            project_id: LocalProjectId("proj-member".to_string()),
            name: "member-repo".to_string(),
            root_path: repo_a.clone(),
            git_summary: None,
        },
    );
    let dp = Arc::new(TestDataPlane::default());
    dp.metas.lock().insert(
            ("ws_a".to_string(), "s_main".to_string()),
            meta_map(vec![
                ("machineId", json!("m_here")),
                (
                    "projectRun",
                    json!({
                        "members": {
                            "backend": {
                                "access": "additional",
                                "src": { "kind": "local", "machineId": "m_here", "localProjectId": "proj-member" },
                                "placement": { "kind": "root", "dir": "backend" }
                            }
                        }
                    }),
                ),
            ]),
        );

    let runtime = build_code_collab_test_runtime(
        data_dir,
        decoy_home,
        Arc::clone(&projects),
        Arc::clone(&dp),
    );
    let rpc = RuntimeCodeCollabRpc::new(runtime);
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(100),
        account_id: None,
    };
    let ws_a = WorkspaceId("ws_a".to_string());
    let local_ctx = CodeCollabCallContext {
        caller: &caller,
        workspace_id: &ws_a,
        owner_session_id_hint: Some("s_main"),
    };

    let ctx_ok = match rpc
        .v3_context(
            local_ctx,
            &CodeCollabV3ContextRequest {
                session_id: "s_main".to_string(),
            },
        )
        .unwrap()
    {
        CodeCollabV3ContextResponse::Ok(ok) => ok,
        other => panic!("unexpected context err: {other:?}"),
    };

    let make_req = |limit: usize,
                    cursor: Option<String>,
                    if_rev: Option<String>,
                    kind: CodeCollabV3QueryKind| CodeCollabV3QueryRequest {
        common: CodeCollabV3CommonParams {
            session_id: "s_main".to_string(),
            root_id: "member:backend".to_string(),
            host_instance: ctx_ok.host_instance.clone(),
            capability_generation: 1,
            limit: Some(limit),
            cursor,
            if_revision: if_rev,
        },
        kind,
    };

    // Open dir/search/check generations bound to `repo_a`, and materialize page 2 of `dir` for cached test.
    let dir_p1 = match rpc
        .v3_query(
            local_ctx,
            &make_req(
                5,
                None,
                None,
                CodeCollabV3QueryKind::Dir {
                    path: "items".to_string(),
                },
            ),
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    {
        CodeCollabV3QueryResponse::Dir(p) => p,
        other => panic!("expected dir p1: {other:?}"),
    };
    let dir_c1 = dir_p1.next_cursor.expect("dir_c1");
    let dir_p2 = match rpc
        .v3_query(
            local_ctx,
            &make_req(
                5,
                Some(dir_c1.clone()),
                None,
                CodeCollabV3QueryKind::Dir {
                    path: "items".to_string(),
                },
            ),
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    {
        CodeCollabV3QueryResponse::Dir(p) => p,
        other => panic!("expected dir p2: {other:?}"),
    };
    let dir_c2 = dir_p2.next_cursor.expect("dir_c2");

    let search_p1 = match rpc
        .v3_query(
            local_ctx,
            &make_req(
                5,
                None,
                None,
                CodeCollabV3QueryKind::Search {
                    q: ".txt".to_string(),
                },
            ),
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    {
        CodeCollabV3QueryResponse::Search(p) => p,
        other => panic!("expected search p1: {other:?}"),
    };
    let search_c1 = search_p1.next_cursor.expect("search_c1");

    let check_p1 = match rpc
        .v3_query(
            local_ctx,
            &make_req(
                1,
                None,
                None,
                CodeCollabV3QueryKind::Check {
                    paths: vec![
                        "items/alpha_00.txt".to_string(),
                        "items/beta_00.txt".to_string(),
                    ],
                },
            ),
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    {
        CodeCollabV3QueryResponse::Check(p) => p,
        other => panic!("expected check p1: {other:?}"),
    };
    let check_c1 = check_p1.next_cursor.expect("check_c1");
    let check_rev_a = check_p1.revision;

    // Rebind the same `rootId` (`member:backend` -> `proj-member`) from `repo_a` to `repo_b`.
    projects.insert(
        "ws_a",
        LocalProjectRecord {
            project_id: LocalProjectId("proj-member".to_string()),
            name: "member-repo".to_string(),
            root_path: repo_b,
            git_summary: None,
        },
    );

    // Both cached (`dir_c1`) and uncached (`dir_c2`, `search_c1`, `check_c1`) old cursors must reject as `stale`.
    for (req, label) in [
        (
            make_req(
                5,
                Some(dir_c1),
                None,
                CodeCollabV3QueryKind::Dir {
                    path: "items".to_string(),
                },
            ),
            "cached dir cursor",
        ),
        (
            make_req(
                5,
                Some(dir_c2),
                None,
                CodeCollabV3QueryKind::Dir {
                    path: "items".to_string(),
                },
            ),
            "uncached dir cursor",
        ),
        (
            make_req(
                5,
                Some(search_c1),
                None,
                CodeCollabV3QueryKind::Search {
                    q: ".txt".to_string(),
                },
            ),
            "search cursor",
        ),
        (
            make_req(
                1,
                Some(check_c1),
                None,
                CodeCollabV3QueryKind::Check {
                    paths: vec![
                        "items/alpha_00.txt".to_string(),
                        "items/beta_00.txt".to_string(),
                    ],
                },
            ),
            "check cursor",
        ),
    ] {
        let resp = rpc
            .v3_query(local_ctx, &req, CodeCollabV3MessageBudget::LOCAL_IPC)
            .unwrap();
        assert!(
            matches!(
                resp,
                CodeCollabV3QueryResponse::Error(ref e) if e.code == CodeCollabV3ErrorCode::Stale
            ),
            "{label} should return stale after root rebind, got {resp:?}"
        );
    }

    // `check` with `ifRevision` from `repo_a` must recompute against `repo_b` (not return `unchanged`).
    let check_rebound = rpc
        .v3_query(
            local_ctx,
            &make_req(
                2,
                None,
                Some(check_rev_a),
                CodeCollabV3QueryKind::Check {
                    paths: vec![
                        "items/alpha_00.txt".to_string(),
                        "items/beta_00.txt".to_string(),
                    ],
                },
            ),
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    match check_rebound {
        CodeCollabV3QueryResponse::Check(p) => {
            assert_eq!(p.entries.len(), 2);
            assert!(matches!(
                p.entries[0],
                CodeCollabV3EntryOrTooLarge::Entry(CodeCollabV3CheckEntry {
                    kind: CodeCollabV3CheckEntryKind::Missing,
                    ..
                })
            ));
            assert!(matches!(
                p.entries[1],
                CodeCollabV3EntryOrTooLarge::Entry(CodeCollabV3CheckEntry {
                    kind: CodeCollabV3CheckEntryKind::File,
                    ..
                })
            ));
        }
        other => panic!("expected fresh check page for rebound root, got {other:?}"),
    }

    // Fresh query against `member:backend` now reads `repo_b` cleanly.
    let dir_rebound = match rpc
        .v3_query(
            local_ctx,
            &make_req(
                5,
                None,
                None,
                CodeCollabV3QueryKind::Dir {
                    path: "items".to_string(),
                },
            ),
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    {
        CodeCollabV3QueryResponse::Dir(p) => p,
        other => panic!("expected fresh dir page for repo_b: {other:?}"),
    };
    assert!(matches!(
        &dir_rebound.entries[0],
        CodeCollabV3EntryOrTooLarge::Entry(e) if e.name.starts_with("beta_")
    ));
}

#[test]
fn remote_dir_and_search_build_sensitive_matcher_once_per_request() {
    use lody_app::{
        CodeCollabV3CommonParams, CodeCollabV3ContextRequest, CodeCollabV3ContextResponse,
        CodeCollabV3MessageBudget, CodeCollabV3QueryKind, CodeCollabV3QueryRequest,
        CodeCollabV3QueryResponse,
    };

    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    let decoy_home = temp.path().join("home");
    let repo_dir = decoy_home.join(".lody/repos/demo");
    std::fs::create_dir_all(&data_dir).expect("mkdir data");
    std::fs::create_dir_all(repo_dir.join("items")).expect("mkdir items");
    for i in 0..80usize {
        std::fs::write(repo_dir.join(format!("items/f_{i:03}.txt")), "x").expect("write");
    }

    let projects = Arc::new(ScopedMemoryProjects::new());
    projects.insert(
        "ws_a",
        LocalProjectRecord {
            project_id: LocalProjectId("proj-once".to_string()),
            name: "demo".to_string(),
            root_path: repo_dir,
            git_summary: None,
        },
    );
    let dp = Arc::new(TestDataPlane::default());
    dp.metas.lock().insert(
        ("ws_a".to_string(), "s_main".to_string()),
        meta_map(vec![
            ("machineId", json!("m_here")),
            (
                "project",
                json!({ "kind": "local", "localProjectId": "proj-once", "useWorktree": false }),
            ),
        ]),
    );
    let runtime = build_code_collab_test_runtime(data_dir, decoy_home, projects, dp);
    let rpc = RuntimeCodeCollabRpc::new(runtime);
    let local_caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(100),
        account_id: None,
    };
    let ws_a = WorkspaceId("ws_a".to_string());
    let local_ctx = CodeCollabCallContext {
        caller: &local_caller,
        workspace_id: &ws_a,
        owner_session_id_hint: Some("s_main"),
    };
    let ctx_ok = match rpc
        .v3_context(
            local_ctx,
            &CodeCollabV3ContextRequest {
                session_id: "s_main".to_string(),
            },
        )
        .unwrap()
    {
        CodeCollabV3ContextResponse::Ok(ok) => ok,
        CodeCollabV3ContextResponse::Error(err) => panic!("unexpected context err: {err:?}"),
    };
    let guest = lody_app::CodeCollabV3VerifiedStreamsCaller {
        workspace_id: ws_a.clone(),
        machine_id: "m_here".to_string(),
        session_id: "s_main".to_string(),
        owner_session_id: "s_main".to_string(),
        subject_user_id: lody_app::UserId("u_member".to_string()),
        caller_device_id: "dev_member".to_string(),
        auth_generation: "gen1".to_string(),
        scope: lody_app::CodeCollabV3StreamsAuthKind::SessionRead,
        expires_at_ms: u64::MAX,
    };

    let make_req = |kind: CodeCollabV3QueryKind| CodeCollabV3QueryRequest {
        common: CodeCollabV3CommonParams {
            session_id: "s_main".to_string(),
            root_id: "main".to_string(),
            host_instance: ctx_ok.host_instance.clone(),
            capability_generation: ctx_ok.capability_generation,
            limit: Some(200),
            cursor: None,
            if_revision: None,
        },
        kind,
    };

    super::remote_sensitive_path::reset_matcher_build_count();
    let dir_resp = rpc
        .v3_streams_query(
            &guest,
            &make_req(CodeCollabV3QueryKind::Dir {
                path: "items".to_string(),
            }),
            CodeCollabV3MessageBudget::plain_streams(64 * 1024),
        )
        .unwrap();
    match dir_resp {
        CodeCollabV3QueryResponse::Dir(page) => assert_eq!(page.entries.len(), 80),
        other => panic!("expected dir page, got {other:?}"),
    }
    assert_eq!(super::remote_sensitive_path::matcher_build_count(), 1);

    super::remote_sensitive_path::reset_matcher_build_count();
    let search_resp = rpc
        .v3_streams_query(
            &guest,
            &make_req(CodeCollabV3QueryKind::Search {
                q: "f_".to_string(),
            }),
            CodeCollabV3MessageBudget::plain_streams(64 * 1024),
        )
        .unwrap();
    match search_resp {
        CodeCollabV3QueryResponse::Search(page) => assert_eq!(page.entries.len(), 80),
        other => panic!("expected search page, got {other:?}"),
    }
    assert_eq!(super::remote_sensitive_path::matcher_build_count(), 1);
}
