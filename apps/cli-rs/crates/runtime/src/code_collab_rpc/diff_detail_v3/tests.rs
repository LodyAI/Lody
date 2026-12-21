use super::super::tests::{
    ScopedMemoryProjects, TestDataPlane, build_code_collab_test_runtime_with, meta_map,
};
use super::*;
use flate2::read::GzDecoder;
use lody_app::{
    CodeCollabCallContext, CodeCollabRpcPort, CodeCollabV3ContextRequest,
    CodeCollabV3ContextResponse, CodeCollabV3DiffReadItem, CodeCollabV3DiffReadRequest,
    CodeCollabV3DiffReadResponse, CodeCollabV3DiffRequest, CodeCollabV3DiffResponse,
    CodeCollabV3DiffSource, CodeCollabV3EntryOrTooLarge, CodeCollabV3ErrorCode,
    CodeCollabV3MessageBudget, LocalProjectId, LocalProjectRecord, UserId, VerifiedPrincipal,
    WorkspaceId,
};
use lody_ports::{DiffCaptureScope, VirtualClock, WorktreePort};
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
        limit: None,
        cursor: None,
        if_revision: None,
        source,
        comparison_id: None,
        focus_path: None,
        path: None,
        paths: None,
        inline_budget_bytes: None,
        known_keys: None,
        accept_encodings: None,
    }
}

fn setup_repo_env(
    ws_id: &str,
    repo_dir: PathBuf,
    data_dir: &Path,
    home_dir: &Path,
    turn_store: Arc<dyn DiffStorePort>,
    clock: Arc<VirtualClock>,
) -> (RuntimeCodeCollabRpc, Arc<TestDataPlane>) {
    let projects = Arc::new(ScopedMemoryProjects::new());
    projects.insert(
        ws_id,
        LocalProjectRecord {
            project_id: LocalProjectId("p1".to_string()),
            name: "repo".to_string(),
            root_path: repo_dir,
            git_summary: None,
        },
    );
    let dp = Arc::new(TestDataPlane::default());
    dp.metas.lock().insert(
        (ws_id.to_string(), "s1".to_string()),
        meta_map(vec![
            ("machineId", json!("m_here")),
            (
                "project",
                json!({ "kind": "local", "localProjectId": "p1", "useWorktree": false }),
            ),
        ]),
    );
    dp.metas.lock().insert(
        (ws_id.to_string(), "s2".to_string()),
        meta_map(vec![
            ("machineId", json!("m_here")),
            (
                "project",
                json!({ "kind": "local", "localProjectId": "p1", "useWorktree": false }),
            ),
        ]),
    );
    let worktree: Arc<dyn WorktreePort> = Arc::new(GitWorktreeManager::new(data_dir.join("repos")));
    let rt = build_code_collab_test_runtime_with(
        data_dir.to_path_buf(),
        home_dir.to_path_buf(),
        projects,
        Arc::clone(&dp),
        turn_store,
        worktree,
        clock,
    );
    (RuntimeCodeCollabRpc::new(rt), dp)
}

fn decode_block(block: &CodeCollabV3ReadBlock) -> Vec<u8> {
    let encoded = BASE64_STANDARD
        .decode(&block.data)
        .expect("valid padded base64");
    assert_eq!(encoded.len(), block.encoded_length);
    let raw = match block.encoding {
        CodeCollabV3BlockEncoding::Raw => encoded,
        CodeCollabV3BlockEncoding::Zstd => panic!("zstd was not negotiated"),
        CodeCollabV3BlockEncoding::Gzip => {
            let mut dec = GzDecoder::new(encoded.as_slice());
            let mut out = Vec::new();
            dec.read_to_end(&mut out).expect("valid gzip block");
            out
        }
    };
    assert_eq!(raw.len(), block.raw_length);
    assert_eq!(sha256_digest(&raw), block.block_digest);
    raw
}

#[test]
fn current_diff_single_path_details_inline_patch_known_keys_and_diff_read_raw_and_gzip() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["config", "user.email", "t@example.com"]);
    git(&repo, &["config", "user.name", "T"]);

    let old_a = "\u{feff}line1\r\nline2\r\nline3\r\n";
    let new_a = "\u{feff}line1\r\nline2-edited\r\nline3\r\n";
    fs::write(repo.join("a.txt"), old_a).unwrap();
    fs::write(repo.join("deleted.txt"), "bye\n").unwrap();
    fs::write(repo.join("unchanged.txt"), "stay\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "init"]);

    fs::write(repo.join("a.txt"), new_a).unwrap();
    fs::remove_file(repo.join("deleted.txt")).unwrap();
    fs::write(repo.join("added.txt"), "hello world\n".repeat(40)).unwrap();
    fs::write(repo.join("empty.txt"), "").unwrap();
    fs::write(repo.join("bin.dat"), b"\x00\x01\x02\xff").unwrap();
    // Short high-entropy ASCII where gzip header/trailer overhead exceeds raw length -> raw fallback.
    let high_entropy = "aZ9!qW2#eR5$tY8%uI1^oP4&".to_string();
    fs::write(repo.join("entropy.txt"), &high_entropy).unwrap();

    let clock = Arc::new(VirtualClock::new(1_000));
    let store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let ws = WorkspaceId("ws_detail".to_string());
    let (rpc, _) = setup_repo_env(
        &ws.0,
        repo,
        &tmp.path().join("data"),
        &tmp.path().join("home"),
        store,
        clock,
    );
    let caller = local_caller();
    let ctx = call_ctx(&caller, &ws, "s1");

    // 1. Handshake advertises `codeCollabV3LocalDiff: 1`.
    let CodeCollabV3ContextResponse::Ok(ctx_ok) = rpc
        .v3_context(
            ctx,
            &CodeCollabV3ContextRequest {
                session_id: "s1".to_string(),
            },
        )
        .unwrap()
    else {
        panic!("expected v3_context ok");
    };
    assert_eq!(ctx_ok.capabilities.code_collab_v3_local_diff, Some(1));
    let host = ctx_ok.host_instance;

    // 2. Non-member path (`unchanged.txt`) is rejected without reconstructing body.
    let mut req_unchanged = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
    req_unchanged.path = Some("unchanged.txt".to_string());
    let resp_unchanged = rpc
        .v3_diff(ctx, &req_unchanged, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap();
    assert!(matches!(
        resp_unchanged,
        CodeCollabV3DiffResponse::Error(e) if e.code == CodeCollabV3ErrorCode::Unavailable
    ));

    // 3. Single-path detail with inlineBudgetBytes + gzip returns descriptors, patch, and inlinePatch.
    let mut req_a = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
    req_a.path = Some("a.txt".to_string());
    req_a.inline_budget_bytes = Some(65_536);
    req_a.accept_encodings = Some(vec![
        CodeCollabV3BlockEncoding::Raw,
        CodeCollabV3BlockEncoding::Gzip,
    ]);
    let CodeCollabV3DiffResponse::Details(det_a) = rpc
        .v3_diff(ctx, &req_a, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap()
    else {
        panic!("expected details ok for a.txt");
    };
    assert_eq!(det_a.details.len(), 1);
    let d = &det_a.details[0];
    assert_eq!(d.status, CodeCollabV3DiffDetailStatus::Ok);
    let base_desc = d.base.as_ref().expect("base desc");
    let head_desc = d.head.as_ref().expect("head desc");
    assert_eq!(base_desc.digest, sha256_digest(old_a.as_bytes()));
    assert_eq!(head_desc.digest, sha256_digest(new_a.as_bytes()));
    assert_eq!(base_desc.format.as_ref().unwrap().bom, Some(true));
    assert_eq!(
        base_desc.format.as_ref().unwrap().eol.as_deref(),
        Some("crlf")
    );
    let inline_patch = d.inline_patch.as_ref().expect("inlinePatch");
    let inline_patch_bytes: Vec<u8> = inline_patch.blocks.iter().flat_map(decode_block).collect();
    assert_eq!(
        sha256_digest(&inline_patch_bytes),
        inline_patch.segment.digest
    );
    let patch_text = String::from_utf8(inline_patch_bytes).unwrap();
    assert!(patch_text.contains("-line2\r\n"));
    assert!(patch_text.contains("+line2-edited\r\n"));

    // 4. `knownKeys` containing the patch digest suppresses `inlinePatch` while keeping handles.
    let mut req_a_known = req_a.clone();
    req_a_known.comparison_id = Some(det_a.comparison_id.clone());
    req_a_known.known_keys = Some(vec![inline_patch.segment.digest.clone()]);
    let CodeCollabV3DiffResponse::Details(det_a_known) = rpc
        .v3_diff(ctx, &req_a_known, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap()
    else {
        panic!("expected details ok with knownKeys");
    };
    assert!(det_a_known.details[0].inline_patch.is_none());
    assert!(det_a_known.details[0].base.is_some());

    // 5. `v3_diff_read` reads base, head, and patch handles in one batch.
    let CodeCollabV3DiffReadResponse::Ok(read_ok) = rpc
        .v3_diff_read(
            ctx,
            &CodeCollabV3DiffReadRequest {
                session_id: "s1".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                comparison_id: det_a.comparison_id.clone(),
                reads: vec![
                    CodeCollabV3DiffReadItem {
                        handle: base_desc.handle.clone(),
                        offset: 0,
                        length: 65_536,
                    },
                    CodeCollabV3DiffReadItem {
                        handle: head_desc.handle.clone(),
                        offset: 0,
                        length: 65_536,
                    },
                    CodeCollabV3DiffReadItem {
                        handle: inline_patch.segment.handle.clone(),
                        offset: 0,
                        length: 65_536,
                    },
                ],
                accept_encodings: Some(vec![
                    CodeCollabV3BlockEncoding::Raw,
                    CodeCollabV3BlockEncoding::Gzip,
                ]),
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    else {
        panic!("expected diff_read ok");
    };
    assert_eq!(read_ok.next_index, None);
    assert_eq!(read_ok.results.len(), 3);
    let read_base: Vec<u8> = match &read_ok.results[0] {
        CodeCollabV3DiffReadItemResult::Ok(ok) => ok.blocks.iter().flat_map(decode_block).collect(),
        other => panic!("expected ok base, got {other:?}"),
    };
    let read_head: Vec<u8> = match &read_ok.results[1] {
        CodeCollabV3DiffReadItemResult::Ok(ok) => ok.blocks.iter().flat_map(decode_block).collect(),
        other => panic!("expected ok head, got {other:?}"),
    };
    assert_eq!(read_base, old_a.as_bytes());
    assert_eq!(read_head, new_a.as_bytes());

    // 6. Empty file, binary file, compressible added file (gzip), and high-entropy file (raw fallback).
    let mut req_batch = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
    req_batch.comparison_id = Some(det_a.comparison_id.clone());
    req_batch.paths = Some(vec![
        "empty.txt".to_string(),
        "bin.dat".to_string(),
        "added.txt".to_string(),
        "entropy.txt".to_string(),
    ]);
    let CodeCollabV3DiffResponse::Details(batch_ok) = rpc
        .v3_diff(ctx, &req_batch, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap()
    else {
        panic!("expected batch details ok");
    };
    assert_eq!(batch_ok.details.len(), 4);
    let empty_head = batch_ok.details[0].head.as_ref().expect("empty head");
    assert_eq!(empty_head.raw_bytes, 0);
    assert_eq!(
        empty_head.digest,
        "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    assert_eq!(
        batch_ok.details[1].status,
        CodeCollabV3DiffDetailStatus::Binary
    );
    assert!(batch_ok.details[1].head.is_none());
    let added_head = batch_ok.details[2].head.as_ref().expect("added head");
    let entropy_head = batch_ok.details[3].head.as_ref().expect("entropy head");

    // Read empty at offset=0 (empty blocks), empty at offset=1 (invalid_request),
    // compressible added.txt (gzip), and high-entropy (raw fallback).
    let CodeCollabV3DiffReadResponse::Ok(enc_read) = rpc
        .v3_diff_read(
            ctx,
            &CodeCollabV3DiffReadRequest {
                session_id: "s1".to_string(),
                root_id: "main".to_string(),
                host_instance: host,
                capability_generation: 1,
                comparison_id: det_a.comparison_id,
                reads: vec![
                    CodeCollabV3DiffReadItem {
                        handle: empty_head.handle.clone(),
                        offset: 0,
                        length: 16,
                    },
                    CodeCollabV3DiffReadItem {
                        handle: empty_head.handle.clone(),
                        offset: 1,
                        length: 16,
                    },
                    CodeCollabV3DiffReadItem {
                        handle: added_head.handle.clone(),
                        offset: 0,
                        length: 4096,
                    },
                    CodeCollabV3DiffReadItem {
                        handle: entropy_head.handle.clone(),
                        offset: 0,
                        length: 4096,
                    },
                ],
                accept_encodings: Some(vec![
                    CodeCollabV3BlockEncoding::Raw,
                    CodeCollabV3BlockEncoding::Gzip,
                ]),
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    else {
        panic!("expected enc_read ok");
    };
    assert!(matches!(
        &enc_read.results[0],
        CodeCollabV3DiffReadItemResult::Ok(ok) if ok.blocks.is_empty() && ok.next_offset.is_none()
    ));
    assert!(matches!(
        &enc_read.results[1],
        CodeCollabV3DiffReadItemResult::Error(err) if err.error.code == CodeCollabV3ErrorCode::InvalidRequest
    ));
    match &enc_read.results[2] {
        CodeCollabV3DiffReadItemResult::Ok(ok) => {
            assert_eq!(ok.blocks[0].encoding, CodeCollabV3BlockEncoding::Gzip);
            assert_eq!(
                decode_block(&ok.blocks[0]),
                "hello world\n".repeat(40).as_bytes()
            );
        }
        other => panic!("expected gzip added.txt, got {other:?}"),
    }
    match &enc_read.results[3] {
        CodeCollabV3DiffReadItemResult::Ok(ok) => {
            assert_eq!(ok.blocks[0].encoding, CodeCollabV3BlockEncoding::Raw);
            assert_eq!(decode_block(&ok.blocks[0]), high_entropy.as_bytes());
        }
        other => panic!("expected raw entropy.txt, got {other:?}"),
    }
}

#[test]
fn focus_path_prioritizes_list_entry_and_inlines_without_changing_page_boundaries() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["config", "user.email", "t@example.com"]);
    git(&repo, &["config", "user.name", "T"]);
    for name in ["a.txt", "b.txt", "c.txt", "z.txt"] {
        fs::write(repo.join(name), format!("old {name}\n")).unwrap();
    }
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "init"]);
    for name in ["a.txt", "b.txt", "c.txt", "z.txt"] {
        fs::write(repo.join(name), format!("new {name}\n")).unwrap();
    }

    let clock = Arc::new(VirtualClock::new(1_000));
    let store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let ws = WorkspaceId("ws_focus".to_string());
    let (rpc, _) = setup_repo_env(
        &ws.0,
        repo,
        &tmp.path().join("data"),
        &tmp.path().join("home"),
        store,
        clock,
    );
    let caller = local_caller();
    let ctx = call_ctx(&caller, &ws, "s1");
    let host = rpc.host_instance().to_string();

    // Without inline budget: z.txt is promoted to index 0, limit=2 leaves nextCursor, no focusDetail.
    let mut req_no_inline = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
    req_no_inline.focus_path = Some("z.txt".to_string());
    req_no_inline.limit = Some(2);
    let CodeCollabV3DiffResponse::Ok(page_no_inline) = rpc
        .v3_diff(ctx, &req_no_inline, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap()
    else {
        panic!("expected page ok");
    };
    assert_eq!(page_no_inline.entries.len(), 2);
    assert!(matches!(
        &page_no_inline.entries[0],
        CodeCollabV3EntryOrTooLarge::Entry(e) if e.path == "z.txt"
    ));
    assert!(page_no_inline.next_cursor.is_some());
    assert!(page_no_inline.focus_detail.is_none());

    // With generous inlineBudgetBytes: exact same entries & page boundary, plus focusDetail with inlinePatch.
    let mut req_inline = req_no_inline.clone();
    req_inline.inline_budget_bytes = Some(65_536);
    let CodeCollabV3DiffResponse::Ok(page_inline) = rpc
        .v3_diff(ctx, &req_inline, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap()
    else {
        panic!("expected page ok with inline");
    };
    assert_eq!(page_inline.entries, page_no_inline.entries);
    assert!(page_inline.next_cursor.is_some());
    let focus_det = page_inline.focus_detail.expect("focusDetail attached");
    assert_eq!(focus_det.path, "z.txt");
    assert!(focus_det.inline_patch.is_some());

    // With tiny inlineBudgetBytes (10 bytes): focusDetail omitted, page boundaries unchanged.
    let mut req_tiny = req_no_inline;
    req_tiny.inline_budget_bytes = Some(10);
    let CodeCollabV3DiffResponse::Ok(page_tiny) = rpc
        .v3_diff(ctx, &req_tiny, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap()
    else {
        panic!("expected page ok with tiny inline budget");
    };
    assert_eq!(page_tiny.entries, page_no_inline.entries);
    assert!(page_tiny.focus_detail.is_none());
}

#[test]
fn viewport_batch_paths_and_diff_read_short_read_budget_continuation() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["config", "user.email", "t@example.com"]);
    git(&repo, &["config", "user.name", "T"]);
    fs::write(repo.join("keep.txt"), "unchanged\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "init"]);

    let payload_0: String = (0..2_000)
        .map(|i| char::from(b'a' + (i % 26) as u8))
        .collect();
    let payload_1: String = (0..1_500)
        .map(|i| char::from(b'A' + (i % 26) as u8))
        .collect();
    fs::write(repo.join("f0.txt"), &payload_0).unwrap();
    fs::write(repo.join("f1.txt"), &payload_1).unwrap();

    let clock = Arc::new(VirtualClock::new(1_000));
    let store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let ws = WorkspaceId("ws_batch".to_string());
    let (rpc, _) = setup_repo_env(
        &ws.0,
        repo,
        &tmp.path().join("data"),
        &tmp.path().join("home"),
        store,
        clock,
    );
    let caller = local_caller();
    let ctx = call_ctx(&caller, &ws, "s1");
    let host = rpc.host_instance().to_string();

    // First obtain comparisonId from list mode.
    let CodeCollabV3DiffResponse::Ok(list_page) = rpc
        .v3_diff(
            ctx,
            &diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None }),
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    else {
        panic!("expected list ok");
    };

    // A budget too small to fit even item 0 must fail explicitly with `budget_too_small` (never silently truncate).
    let tiny_batch_budget = CodeCollabV3MessageBudget {
        max_message_bytes: 500,
        ..CodeCollabV3MessageBudget::LOCAL_IPC
    };
    let mut tiny_req = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
    tiny_req.comparison_id = Some(list_page.comparison_id.clone());
    tiny_req.paths = Some(vec!["f0.txt".to_string(), "f1.txt".to_string()]);
    let tiny_resp = rpc.v3_diff(ctx, &tiny_req, tiny_batch_budget).unwrap();
    assert!(matches!(
        tiny_resp,
        CodeCollabV3DiffResponse::Error(e) if e.code == CodeCollabV3ErrorCode::BudgetTooSmall
    ));

    // Request batch paths with tight budget (1,400 bytes) to force pagination via nextCursor while fitting item 0 + its patch descriptor.
    let tight_batch_budget = CodeCollabV3MessageBudget {
        max_message_bytes: 1_400,
        ..CodeCollabV3MessageBudget::LOCAL_IPC
    };
    let paths = vec![
        "f0.txt".to_string(),
        "keep.txt".to_string(),
        "f1.txt".to_string(),
    ];
    let mut all_details = Vec::new();
    let mut cursor = None;
    let mut pages = 0usize;
    loop {
        let mut req = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
        req.comparison_id = Some(list_page.comparison_id.clone());
        req.paths = Some(paths.clone());
        req.cursor = cursor.clone();
        let resp = rpc.v3_diff(ctx, &req, tight_batch_budget).unwrap();
        assert!(tight_batch_budget.fits(&resp));
        let CodeCollabV3DiffResponse::Details(ok) = resp else {
            panic!("expected batch details ok, got {resp:?}");
        };
        all_details.extend(ok.details);
        pages += 1;
        if let Some(next) = ok.next_cursor {
            cursor = Some(next);
        } else {
            break;
        }
    }
    assert!(pages >= 2, "expected tight budget to split batch paths");
    assert_eq!(all_details.len(), 3);
    assert_eq!(all_details[0].path, "f0.txt");
    assert_eq!(all_details[1].path, "keep.txt");
    assert_eq!(
        all_details[1].status,
        CodeCollabV3DiffDetailStatus::Unavailable
    );
    assert_eq!(all_details[2].path, "f1.txt");

    let h0 = all_details[0].head.as_ref().unwrap().handle.clone();
    let h1 = all_details[2].head.as_ref().unwrap().handle.clone();

    // Now read both handles using a tight 1,200-byte budget to exercise short-read continuation.
    let tight_read_budget = CodeCollabV3MessageBudget {
        max_message_bytes: 1_200,
        ..CodeCollabV3MessageBudget::LOCAL_IPC
    };
    let mut remaining = vec![
        CodeCollabV3DiffReadItem {
            handle: h0,
            offset: 0,
            length: payload_0.len(),
        },
        CodeCollabV3DiffReadItem {
            handle: h1,
            offset: 0,
            length: payload_1.len(),
        },
    ];
    let mut reconstructed = [Vec::new(), Vec::new()];
    let mut base_idx = 0usize;
    let mut rounds = 0usize;
    while !remaining.is_empty() {
        let resp = rpc
            .v3_diff_read(
                ctx,
                &CodeCollabV3DiffReadRequest {
                    session_id: "s1".to_string(),
                    root_id: "main".to_string(),
                    host_instance: host.clone(),
                    capability_generation: 1,
                    comparison_id: list_page.comparison_id.clone(),
                    reads: remaining.clone(),
                    accept_encodings: None,
                },
                tight_read_budget,
            )
            .unwrap();
        assert!(tight_read_budget.fits(&resp));
        let CodeCollabV3DiffReadResponse::Ok(ok) = resp else {
            panic!("expected read ok, got {resp:?}");
        };
        rounds += 1;
        let mut last_short: Option<(usize, u64)> = None;
        for item in &ok.results {
            let CodeCollabV3DiffReadItemResult::Ok(item_ok) = item else {
                panic!("unexpected item error: {item:?}");
            };
            for blk in &item_ok.blocks {
                reconstructed[base_idx + item_ok.index].extend_from_slice(&decode_block(blk));
            }
            if let Some(next_off) = item_ok.next_offset {
                last_short = Some((item_ok.index, next_off));
            }
        }
        match ok.next_index {
            None => break,
            Some(ni) => {
                if let Some((short_idx, next_off)) = last_short
                    && short_idx == ni
                {
                    let orig = &remaining[ni];
                    let orig_end = orig.offset + orig.length as u64;
                    remaining = remaining[ni..].to_vec();
                    remaining[0].offset = next_off;
                    remaining[0].length = (orig_end - next_off) as usize;
                    base_idx += ni;
                } else {
                    remaining = remaining[ni..].to_vec();
                    base_idx += ni;
                }
            }
        }
    }
    assert!(rounds >= 3, "expected multiple short-read rounds");
    assert_eq!(reconstructed[0], payload_0.as_bytes());
    assert_eq!(reconstructed[1], payload_1.as_bytes());

    // Impossibly tiny budget returns `budget_too_small`.
    let tiny = CodeCollabV3MessageBudget {
        max_message_bytes: 120,
        ..CodeCollabV3MessageBudget::LOCAL_IPC
    };
    let resp_tiny = rpc
        .v3_diff_read(
            ctx,
            &CodeCollabV3DiffReadRequest {
                session_id: "s1".to_string(),
                root_id: "main".to_string(),
                host_instance: host,
                capability_generation: 1,
                comparison_id: list_page.comparison_id,
                reads: vec![CodeCollabV3DiffReadItem {
                    handle: all_details[0].head.as_ref().unwrap().handle.clone(),
                    offset: 0,
                    length: 10,
                }],
                accept_encodings: None,
            },
            tiny,
        )
        .unwrap();
    assert!(matches!(
        resp_tiny,
        CodeCollabV3DiffReadResponse::Error(e) if e.code == CodeCollabV3ErrorCode::BudgetTooSmall
    ));
}

#[test]
fn turn_diff_ltd1_details_direct_path_expiry_and_no_disk_fallback() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["config", "user.email", "t@example.com"]);
    git(&repo, &["config", "user.name", "T"]);
    fs::write(repo.join("t.txt"), "old line\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "init"]);

    // Modify t.txt and capture a real LTD1 turn snapshot at t = 1_000.
    fs::write(repo.join("t.txt"), "new line\n").unwrap();
    let ws = WorkspaceId("ws_turn".to_string());
    let sid = SessionId("s1".to_string());
    let tid = TurnId("turn-1".to_string());
    let store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let summary = store
        .capture_turn_snapshot(
            &ws,
            &sid,
            &tid,
            &repo,
            &DiffCaptureScope::UncommittedOnly,
            1_000,
        )
        .unwrap();
    assert_eq!(summary.files.len(), 1);

    // Mutate disk after turn capture to ensure Turn diff never reads disk.
    fs::write(repo.join("t.txt"), "disk drift should never appear\n").unwrap();

    let clock = Arc::new(VirtualClock::new(2_000));
    let (rpc, _) = setup_repo_env(
        &ws.0,
        repo,
        &tmp.path().join("data"),
        &tmp.path().join("home"),
        Arc::clone(&store) as Arc<dyn DiffStorePort>,
        Arc::clone(&clock),
    );
    let caller = local_caller();
    let ctx = call_ctx(&caller, &ws, "s1");
    let host = rpc.host_instance().to_string();

    // Direct Turn + path without prior comparisonId.
    let mut req = diff_req(
        &host,
        "s1",
        CodeCollabV3DiffSource::Turn {
            turn_id: "turn-1".to_string(),
        },
    );
    req.path = Some("t.txt".to_string());
    req.inline_budget_bytes = Some(65_536);
    let CodeCollabV3DiffResponse::Details(det) = rpc
        .v3_diff(ctx, &req, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap()
    else {
        panic!("expected turn details ok");
    };
    let head = det.details[0].head.as_ref().expect("turn head");
    assert_eq!(head.digest, sha256_digest(b"new line\n"));

    let CodeCollabV3DiffReadResponse::Ok(read_ok) = rpc
        .v3_diff_read(
            ctx,
            &CodeCollabV3DiffReadRequest {
                session_id: "s1".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                comparison_id: det.comparison_id.clone(),
                reads: vec![CodeCollabV3DiffReadItem {
                    handle: head.handle.clone(),
                    offset: 0,
                    length: 1024,
                }],
                accept_encodings: None,
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    else {
        panic!("expected turn diff_read ok");
    };
    let read_bytes: Vec<u8> = match &read_ok.results[0] {
        CodeCollabV3DiffReadItemResult::Ok(ok) => ok.blocks.iter().flat_map(decode_block).collect(),
        other => panic!("unexpected {other:?}"),
    };
    assert_eq!(read_bytes, b"new line\n");

    // Advance clock past LTD1 retention (31 days): expired turn is unreadable, no disk fallback.
    clock.advance_ms(31 * 24 * 60 * 60 * 1_000);
    let expired_read = rpc
        .v3_diff_read(
            ctx,
            &CodeCollabV3DiffReadRequest {
                session_id: "s1".to_string(),
                root_id: "main".to_string(),
                host_instance: host,
                capability_generation: 1,
                comparison_id: det.comparison_id,
                reads: vec![CodeCollabV3DiffReadItem {
                    handle: head.handle.clone(),
                    offset: 0,
                    length: 1024,
                }],
                accept_encodings: None,
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert!(matches!(
        expired_read,
        CodeCollabV3DiffReadResponse::Error(e)
            if matches!(
                e.code,
                CodeCollabV3ErrorCode::TurnUnavailable | CodeCollabV3ErrorCode::Stale
            )
    ));
}

#[test]
fn security_cross_session_revocation_disk_stale_and_handle_expiry() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["config", "user.email", "t@example.com"]);
    git(&repo, &["config", "user.name", "T"]);
    fs::write(repo.join("a.txt"), "base\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "init"]);
    fs::write(repo.join("a.txt"), "head-v1\n").unwrap();

    let clock = Arc::new(VirtualClock::new(1_000));
    let store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let ws = WorkspaceId("ws_sec".to_string());
    let (rpc, dp) = setup_repo_env(
        &ws.0,
        repo.clone(),
        &tmp.path().join("data"),
        &tmp.path().join("home"),
        store,
        Arc::clone(&clock),
    );
    let caller = local_caller();
    let ctx_s1 = call_ctx(&caller, &ws, "s1");
    let ctx_s2 = call_ctx(&caller, &ws, "s2");
    let host = rpc.host_instance().to_string();

    // s1 obtains details & handles.
    let mut req_s1 = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
    req_s1.path = Some("a.txt".to_string());
    let CodeCollabV3DiffResponse::Details(det_s1) = rpc
        .v3_diff(ctx_s1, &req_s1, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap()
    else {
        panic!("expected s1 details");
    };
    let s1_head = det_s1.details[0].head.as_ref().unwrap().handle.clone();
    let s1_base = det_s1.details[0].base.as_ref().unwrap().handle.clone();

    // s2 obtains its own comparisonId & handle.
    let mut req_s2 = diff_req(&host, "s2", CodeCollabV3DiffSource::Current { scope: None });
    req_s2.path = Some("a.txt".to_string());
    let CodeCollabV3DiffResponse::Details(det_s2) = rpc
        .v3_diff(ctx_s2, &req_s2, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap()
    else {
        panic!("expected s2 details");
    };
    let s2_base = det_s2.details[0].base.as_ref().unwrap().handle.clone();

    // Cross-session handle mixed into s2's batch rejects the ENTIRE batch (no partial body!).
    let cross_batch = rpc
        .v3_diff_read(
            ctx_s2,
            &CodeCollabV3DiffReadRequest {
                session_id: "s2".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                comparison_id: det_s2.comparison_id.clone(),
                reads: vec![
                    CodeCollabV3DiffReadItem {
                        handle: s2_base.clone(),
                        offset: 0,
                        length: 64,
                    },
                    CodeCollabV3DiffReadItem {
                        handle: s1_base.clone(),
                        offset: 0,
                        length: 64,
                    },
                ],
                accept_encodings: None,
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert!(matches!(
        cross_batch,
        CodeCollabV3DiffReadResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));

    // Unknown/forged handle in s1's batch is isolated as `handle_expired`, while valid sibling succeeds.
    let CodeCollabV3DiffReadResponse::Ok(mixed_batch) = rpc
        .v3_diff_read(
            ctx_s1,
            &CodeCollabV3DiffReadRequest {
                session_id: "s1".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                comparison_id: det_s1.comparison_id.clone(),
                reads: vec![
                    CodeCollabV3DiffReadItem {
                        handle: "dh_00000000000000000000000000000000".to_string(),
                        offset: 0,
                        length: 64,
                    },
                    CodeCollabV3DiffReadItem {
                        handle: s1_base.clone(),
                        offset: 0,
                        length: 64,
                    },
                ],
                accept_encodings: None,
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    else {
        panic!("expected mixed batch ok");
    };
    assert!(matches!(
        &mixed_batch.results[0],
        CodeCollabV3DiffReadItemResult::Error(e) if e.error.code == CodeCollabV3ErrorCode::HandleExpired
    ));
    assert!(matches!(
        &mixed_batch.results[1],
        CodeCollabV3DiffReadItemResult::Ok(ok) if decode_block(&ok.blocks[0]) == b"base\n"
    ));

    // Mutate disk file: live disk handle returns per-item `stale`, never stale cached bytes!
    fs::write(repo.join("a.txt"), "head-v2-mutated\n").unwrap();
    let CodeCollabV3DiffReadResponse::Ok(stale_disk) = rpc
        .v3_diff_read(
            ctx_s1,
            &CodeCollabV3DiffReadRequest {
                session_id: "s1".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                comparison_id: det_s1.comparison_id.clone(),
                reads: vec![CodeCollabV3DiffReadItem {
                    handle: s1_head,
                    offset: 0,
                    length: 64,
                }],
                accept_encodings: None,
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    else {
        panic!("expected per-item stale");
    };
    assert!(matches!(
        &stale_disk.results[0],
        CodeCollabV3DiffReadItemResult::Error(e) if e.error.code == CodeCollabV3ErrorCode::Stale
    ));

    // Revoking s1 (archiving session) immediately blocks v3_diff_read and purges state.
    dp.metas
        .lock()
        .get_mut(&(ws.0.clone(), "s1".to_string()))
        .unwrap()
        .insert("isArchived".to_string(), json!(true));
    let revoked = rpc
        .v3_diff_read(
            ctx_s1,
            &CodeCollabV3DiffReadRequest {
                session_id: "s1".to_string(),
                root_id: "main".to_string(),
                host_instance: host,
                capability_generation: 1,
                comparison_id: det_s1.comparison_id,
                reads: vec![CodeCollabV3DiffReadItem {
                    handle: s1_base,
                    offset: 0,
                    length: 64,
                }],
                accept_encodings: None,
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert!(matches!(
        revoked,
        CodeCollabV3DiffReadResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));
}

#[test]
fn empty_file_add_delete_and_pure_add_delete_details() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(repo.join("src")).unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["config", "user.email", "t@example.com"]);
    git(&repo, &["config", "user.name", "T"]);
    fs::write(repo.join("src/empty_deleted.ts"), "").unwrap();
    fs::write(repo.join("src/non_empty_deleted.ts"), "goodbye\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "init"]);

    fs::write(repo.join("src/empty_added.ts"), "").unwrap();
    fs::write(repo.join("src/non_empty_added.ts"), "hello\nworld\n").unwrap();
    fs::remove_file(repo.join("src/empty_deleted.ts")).unwrap();
    fs::remove_file(repo.join("src/non_empty_deleted.ts")).unwrap();

    let clock = Arc::new(VirtualClock::new(1_000));
    let store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let ws = WorkspaceId("ws_empty".to_string());
    let (rpc, _) = setup_repo_env(
        &ws.0,
        repo,
        &tmp.path().join("data"),
        &tmp.path().join("home"),
        store,
        clock,
    );
    let caller = local_caller();
    let ctx = call_ctx(&caller, &ws, "s1");
    let host = rpc.host_instance().to_string();
    let src = CodeCollabV3DiffSource::Current {
        scope: Some(lody_ports::CodeCollabAllChangesScope::Uncommitted),
    };

    // 1. Added empty file with inlineBudgetBytes=65536 must succeed (no Myers panic).
    let mut req_add_empty = diff_req(&host, "s1", src.clone());
    req_add_empty.path = Some("src/empty_added.ts".to_string());
    req_add_empty.inline_budget_bytes = Some(65_536);
    let CodeCollabV3DiffResponse::Details(add_empty) = rpc
        .v3_diff(ctx, &req_add_empty, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap()
    else {
        panic!("expected ok for added empty file");
    };
    let d0 = &add_empty.details[0];
    assert_eq!(d0.status, CodeCollabV3DiffDetailStatus::Ok);
    assert!(d0.base.is_none());
    assert_eq!(d0.head.as_ref().unwrap().raw_bytes, 0);
    assert_eq!(
        d0.patch.as_ref().unwrap().status,
        CodeCollabV3PatchStatus::Available
    );

    // 2. Deleted empty file with inlineBudgetBytes=65536 must succeed (base=0 bytes, head=null).
    let mut req_del_empty = diff_req(&host, "s1", src.clone());
    req_del_empty.path = Some("src/empty_deleted.ts".to_string());
    req_del_empty.inline_budget_bytes = Some(65_536);
    let CodeCollabV3DiffResponse::Details(del_empty) = rpc
        .v3_diff(ctx, &req_del_empty, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap()
    else {
        panic!("expected ok for deleted empty file");
    };
    let d1 = &del_empty.details[0];
    assert_eq!(d1.status, CodeCollabV3DiffDetailStatus::Ok);
    assert_eq!(d1.base.as_ref().unwrap().raw_bytes, 0);
    assert!(d1.head.is_none());

    // 3. Pure added & deleted non-empty files produce inlinePatch and preserve explicit scope in diff-read.
    let mut req_add = diff_req(&host, "s1", src.clone());
    req_add.path = Some("src/non_empty_added.ts".to_string());
    req_add.inline_budget_bytes = Some(65_536);
    let CodeCollabV3DiffResponse::Details(add_ok) = rpc
        .v3_diff(ctx, &req_add, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap()
    else {
        panic!("expected ok for added file");
    };
    assert!(add_ok.details[0].base.is_none());
    let add_head = add_ok.details[0].head.as_ref().unwrap();
    assert!(add_ok.details[0].inline_patch.is_some());

    // Read a sub-range (offset 6, length 6 -> "world\n") via Disk range reader.
    let CodeCollabV3DiffReadResponse::Ok(range_ok) = rpc
        .v3_diff_read(
            ctx,
            &CodeCollabV3DiffReadRequest {
                session_id: "s1".to_string(),
                root_id: "main".to_string(),
                host_instance: host,
                capability_generation: 1,
                comparison_id: add_ok.comparison_id,
                reads: vec![CodeCollabV3DiffReadItem {
                    handle: add_head.handle.clone(),
                    offset: 6,
                    length: 6,
                }],
                accept_encodings: None,
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    else {
        panic!("expected range read ok");
    };
    let read_slice = match &range_ok.results[0] {
        CodeCollabV3DiffReadItemResult::Ok(ok) => decode_block(&ok.blocks[0]),
        other => panic!("unexpected {other:?}"),
    };
    assert_eq!(read_slice, b"world\n");
}

#[test]
fn registry_hot_handle_lru_eviction_patch_quota_and_bounded_order_queues() {
    let mut reg = DiffDetailV3Registry::default();
    let domain = HandleDomain {
        principal_key: "p".to_string(),
        host_instance: "0123456789abcdef0123456789abcdef".to_string(),
        capability_generation: 1,
        workspace_id: "ws".to_string(),
        session_id: "s1".to_string(),
        owner_session_id: "s1".to_string(),
        root_id: "main".to_string(),
        root_path: PathBuf::from("/tmp"),
        comparison_id: "cmp_1".to_string(),
    };
    let mk_entry = |bytes: Vec<u8>, ts: i64| DiffHandleEntry {
        domain: domain.clone(),
        path: "a.txt".to_string(),
        previous_path: None,
        is_current_source: true,
        side_tag: 2,
        version: "v1".to_string(),
        raw_bytes: bytes.len() as u64,
        digest: sha256_digest(&bytes),
        source: DiffHandleSource::PatchBytes(Arc::new(bytes)),
        retained_bytes: 0,
        last_accessed_ms: ts,
        access_seq: 0,
    };

    // Hot handle A touched before enforcing max_handles=2 survives while cold handle B is evicted,
    // and A is still evicted once newer handles C & D push it out.
    let h_a = reg.issue_handle(mk_entry(vec![b'a'; 128], 1_000));
    let h_b = reg.issue_handle(mk_entry(vec![b'b'; 128], 1_000));
    let h_c = reg.issue_handle(mk_entry(vec![b'c'; 128], 1_000));
    assert!(reg.touch_handle(&h_a, 2_000).is_some());
    reg.enforce_memory_limits(2, 1024 * 1024);
    assert!(
        reg.handles.contains_key(&h_a),
        "hot handle A should survive"
    );
    assert!(reg.handles.contains_key(&h_c));
    assert!(
        !reg.handles.contains_key(&h_b),
        "cold handle B should be evicted"
    );

    let h_d = reg.issue_handle(mk_entry(vec![b'd'; 128], 3_000));
    let h_e = reg.issue_handle(mk_entry(vec![b'e'; 128], 3_000));
    reg.enforce_memory_limits(2, 1024 * 1024);
    assert!(
        !reg.handles.contains_key(&h_a),
        "previously touched handle A must still be evictable"
    );
    assert!(reg.handles.contains_key(&h_d));
    assert!(reg.handles.contains_key(&h_e));

    // PatchBytes + byte_cache combined quota enforcement.
    let key = ReconstructKey {
        principal_key: "p".to_string(),
        workspace_id: "ws".to_string(),
        session_id: "s1".to_string(),
        owner_session_id: "s1".to_string(),
        root_id: "main".to_string(),
        comparison_id: "cmp_1".to_string(),
        path: "a.txt".to_string(),
        side_tag: 0,
        version: "v1".to_string(),
    };
    for i in 0..500 {
        reg.cache_bytes(key.clone(), Arc::new(vec![b'x'; 200]), 4_000 + i);
    }
    assert!(
        reg.byte_cache_order.len() <= 64,
        "byte_cache_order must stay bounded on repeated overwrites, got {}",
        reg.byte_cache_order.len()
    );
    reg.enforce_memory_limits(100, 150);
    assert!(reg.cached_bytes + reg.handle_patch_bytes <= 150);
}

#[test]
fn non_local_caller_cannot_access_diff_details_or_diff_read() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["config", "user.email", "t@example.com"]);
    git(&repo, &["config", "user.name", "T"]);
    fs::write(repo.join("a.txt"), "old\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "init"]);
    fs::write(repo.join("a.txt"), "new\n").unwrap();

    let clock = Arc::new(VirtualClock::new(1_000));
    let store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let ws = WorkspaceId("ws_gate".to_string());
    let (rpc, _) = setup_repo_env(
        &ws.0,
        repo,
        &tmp.path().join("data"),
        &tmp.path().join("home"),
        store,
        clock,
    );
    let remote_caller = VerifiedPrincipal::ConnectedMember {
        profile_id: lody_app::ProfileId("prof_1".to_string()),
        user_id: UserId("u_remote".to_string()),
    };
    let remote_ctx = call_ctx(&remote_caller, &ws, "s1");
    let host = rpc.host_instance().to_string();

    // Non-local caller cannot invoke v3-diff detail (`path`) or `focusPath`.
    let mut req_path = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
    req_path.path = Some("a.txt".to_string());
    let resp_path = rpc
        .v3_diff(remote_ctx, &req_path, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap();
    assert!(matches!(
        resp_path,
        CodeCollabV3DiffResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));

    let mut req_focus = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
    req_focus.focus_path = Some("a.txt".to_string());
    let resp_focus = rpc
        .v3_diff(remote_ctx, &req_focus, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap();
    assert!(matches!(
        resp_focus,
        CodeCollabV3DiffResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));

    // Non-local caller cannot invoke v3-diff-read.
    let resp_read = rpc
        .v3_diff_read(
            remote_ctx,
            &CodeCollabV3DiffReadRequest {
                session_id: "s1".to_string(),
                root_id: "main".to_string(),
                host_instance: host,
                capability_generation: 1,
                comparison_id: "cmp_any".to_string(),
                reads: vec![CodeCollabV3DiffReadItem {
                    handle: "dh_00000000000000000000000000000000".to_string(),
                    offset: 0,
                    length: 16,
                }],
                accept_encodings: None,
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert!(matches!(
        resp_read,
        CodeCollabV3DiffReadResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied
    ));
}

#[test]
fn concurrent_diff_read_coalesces_same_version_reads() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["config", "user.email", "t@example.com"]);
    git(&repo, &["config", "user.name", "T"]);
    let base_content = "line\n".repeat(400);
    fs::write(repo.join("shared.txt"), &base_content).unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "init"]);
    fs::write(repo.join("shared.txt"), "edited\n").unwrap();

    let clock = Arc::new(VirtualClock::new(1_000));
    let store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let ws = WorkspaceId("ws_conc".to_string());
    let (rpc, _) = setup_repo_env(
        &ws.0,
        repo,
        &tmp.path().join("data"),
        &tmp.path().join("home"),
        store,
        clock,
    );
    let rpc = Arc::new(rpc);
    let caller = local_caller();
    let ctx = call_ctx(&caller, &ws, "s1");
    let host = rpc.host_instance().to_string();

    let mut req = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
    req.path = Some("shared.txt".to_string());
    let CodeCollabV3DiffResponse::Details(det) = rpc
        .v3_diff(ctx, &req, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap()
    else {
        panic!("expected details");
    };
    let base_handle = det.details[0].base.as_ref().unwrap().handle.clone();
    let cid = det.comparison_id;

    let barrier = Arc::new(std::sync::Barrier::new(4));
    let mut handles = Vec::new();
    for _ in 0..4 {
        let rpc = Arc::clone(&rpc);
        let ws = ws.clone();
        let host = host.clone();
        let cid = cid.clone();
        let base_handle = base_handle.clone();
        let barrier = Arc::clone(&barrier);
        let expected = base_content.clone();
        handles.push(std::thread::spawn(move || {
            let caller = local_caller();
            let ctx = call_ctx(&caller, &ws, "s1");
            barrier.wait();
            let CodeCollabV3DiffReadResponse::Ok(ok) = rpc
                .v3_diff_read(
                    ctx,
                    &CodeCollabV3DiffReadRequest {
                        session_id: "s1".to_string(),
                        root_id: "main".to_string(),
                        host_instance: host,
                        capability_generation: 1,
                        comparison_id: cid,
                        reads: vec![CodeCollabV3DiffReadItem {
                            handle: base_handle,
                            offset: 0,
                            length: expected.len(),
                        }],
                        accept_encodings: None,
                    },
                    CodeCollabV3MessageBudget::LOCAL_IPC,
                )
                .unwrap()
            else {
                panic!("expected concurrent diff_read ok");
            };
            let got: Vec<u8> = match &ok.results[0] {
                CodeCollabV3DiffReadItemResult::Ok(item) => {
                    item.blocks.iter().flat_map(decode_block).collect()
                }
                other => panic!("unexpected {other:?}"),
            };
            assert_eq!(got, expected.as_bytes());
        }));
    }
    for t in handles {
        t.join().unwrap();
    }
}

/// Apply a sequence of self-contained v3 unified patch segments onto `base` bytes and return
/// the reconstructed `head` bytes. Validates every segment's `@@ -oldS,oldC +newS,newC @@` header
/// and strict line-coordinate continuity.
fn apply_v3_patch_segments(
    base: &[u8],
    segments: &[(CodeCollabV3PatchSegmentDescriptor, Vec<u8>)],
) -> Vec<u8> {
    let base_lines = split_raw_lines(base);
    let mut out: Vec<u8> = Vec::new();
    let mut cursor_old_0based: usize = 0;

    for (seg, bytes) in segments {
        let text = std::str::from_utf8(bytes).expect("patch segment must be UTF-8");
        let expected_header = format!(
            "@@ -{},{} +{},{} @@\n",
            seg.old_start_line, seg.old_line_count, seg.new_start_line, seg.new_line_count
        );
        assert!(
            text.starts_with(&expected_header),
            "segment {} header mismatch:\nexpected prefix: {expected_header:?}\ngot start: {:?}",
            seg.segment_index,
            &text[..text.len().min(80)]
        );

        let target_old_0based = if seg.old_line_count == 0 {
            seg.old_start_line as usize
        } else {
            (seg.old_start_line as usize).saturating_sub(1)
        };
        assert!(
            target_old_0based >= cursor_old_0based,
            "segment {} old_start_line regressed ({} < {})",
            seg.segment_index,
            target_old_0based,
            cursor_old_0based
        );
        for line in &base_lines[cursor_old_0based..target_old_0based] {
            out.extend_from_slice(line);
        }
        cursor_old_0based = target_old_0based;

        let body = &text[expected_header.len()..];
        let body_lines = split_raw_lines(body.as_bytes());
        let mut idx = 0usize;
        let mut seen_old = 0u32;
        let mut seen_new = 0u32;
        while idx < body_lines.len() {
            let raw = body_lines[idx];
            assert!(!raw.is_empty());
            let marker = raw[0];
            let mut content = raw[1..].to_vec();
            let next_is_no_eol = body_lines
                .get(idx + 1)
                .is_some_and(|l| *l == b"\\ No newline at end of file\n");
            if next_is_no_eol {
                assert!(content.ends_with(b"\n"));
                content.pop();
                idx += 1;
            }
            match marker {
                b' ' => {
                    assert_eq!(base_lines[cursor_old_0based], content.as_slice());
                    out.extend_from_slice(&content);
                    cursor_old_0based += 1;
                    seen_old += 1;
                    seen_new += 1;
                }
                b'-' => {
                    assert_eq!(base_lines[cursor_old_0based], content.as_slice());
                    cursor_old_0based += 1;
                    seen_old += 1;
                }
                b'+' => {
                    out.extend_from_slice(&content);
                    seen_new += 1;
                }
                other => panic!("unexpected patch line prefix: {other:?}"),
            }
            idx += 1;
        }
        assert_eq!(seen_old, seg.old_line_count);
        assert_eq!(seen_new, seg.new_line_count);
    }

    for line in &base_lines[cursor_old_0based..] {
        out.extend_from_slice(line);
    }
    out
}

fn split_raw_lines(bytes: &[u8]) -> Vec<&[u8]> {
    if bytes.is_empty() {
        return Vec::new();
    }
    let mut lines = Vec::new();
    let mut start = 0usize;
    for (idx, &b) in bytes.iter().enumerate() {
        if b == b'\n' {
            lines.push(&bytes[start..=idx]);
            start = idx + 1;
        }
    }
    if start < bytes.len() {
        lines.push(&bytes[start..]);
    }
    lines
}

fn read_all_handle_bytes(
    rpc: &dyn CodeCollabRpcPort,
    ctx: CodeCollabCallContext<'_>,
    host: &str,
    session_id: &str,
    comparison_id: &str,
    handle: &str,
    raw_bytes: u64,
) -> Vec<u8> {
    if raw_bytes == 0 {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(raw_bytes as usize);
    let mut offset = 0u64;
    while offset < raw_bytes {
        let CodeCollabV3DiffReadResponse::Ok(ok) = rpc
            .v3_diff_read(
                ctx,
                &CodeCollabV3DiffReadRequest {
                    session_id: session_id.to_string(),
                    root_id: "main".to_string(),
                    host_instance: host.to_string(),
                    capability_generation: 1,
                    comparison_id: comparison_id.to_string(),
                    reads: vec![CodeCollabV3DiffReadItem {
                        handle: handle.to_string(),
                        offset,
                        length: (raw_bytes - offset) as usize,
                    }],
                    accept_encodings: None,
                },
                CodeCollabV3MessageBudget::LOCAL_IPC,
            )
            .unwrap()
        else {
            panic!("expected diff_read ok");
        };
        let CodeCollabV3DiffReadItemResult::Ok(item) = &ok.results[0] else {
            panic!("expected ok item, got {:?}", ok.results[0]);
        };
        for blk in &item.blocks {
            out.extend_from_slice(&decode_block(blk));
        }
        offset = item.next_offset.unwrap_or(raw_bytes);
    }
    out
}

#[test]
fn multi_segment_patch_pagination_under_tight_budget_and_lossless_recovery() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["config", "user.email", "t@example.com"]);
    git(&repo, &["config", "user.name", "T"]);

    // Build a multi-hunk modified file (>70 KiB diff -> >=4 segments) plus pure add (no trailing EOL) and pure delete.
    let mut base_mod = String::new();
    let mut head_mod = String::new();
    for i in 0..80 {
        let pad = format!("{:0>480}", i);
        base_mod.push_str(&format!("old-hunk1-{i:03}-{pad}\n"));
        head_mod.push_str(&format!("new-hunk1-{i:03}-{pad}\n"));
    }
    for i in 0..20 {
        let line = format!("unchanged-context-{i:03}\n");
        base_mod.push_str(&line);
        head_mod.push_str(&line);
    }
    for i in 0..60 {
        let pad = format!("{:0>480}", i);
        base_mod.push_str(&format!("old-hunk2-{i:03}-{pad}\n"));
        head_mod.push_str(&format!("new-hunk2-{i:03}-{pad}\n"));
    }

    let mut base_del = String::new();
    for i in 0..240 {
        base_del.push_str(&format!("deleted-line-{i:03}-{:0>420}\n", i));
    }
    let mut head_add = String::new();
    for i in 0..240 {
        head_add.push_str(&format!("added-line-{i:03}-{:0>420}\n", i));
    }
    head_add.push_str("final-line-without-newline");

    fs::write(repo.join("long_mod.txt"), &base_mod).unwrap();
    fs::write(repo.join("long_del.txt"), &base_del).unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "init"]);

    fs::write(repo.join("long_mod.txt"), &head_mod).unwrap();
    fs::remove_file(repo.join("long_del.txt")).unwrap();
    fs::write(repo.join("long_add.txt"), &head_add).unwrap();

    let clock = Arc::new(VirtualClock::new(1_000));
    let store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let ws = WorkspaceId("ws_multiseg".to_string());
    let (rpc, _) = setup_repo_env(
        &ws.0,
        repo,
        &tmp.path().join("data"),
        &tmp.path().join("home"),
        store,
        clock,
    );
    let caller = local_caller();
    let ctx = call_ctx(&caller, &ws, "s1");
    let host = rpc.host_instance().to_string();

    // 1. Impossibly tight budget returns `budget_too_small` instead of silently truncating.
    let mut tiny_req = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
    tiny_req.path = Some("long_mod.txt".to_string());
    let tiny_resp = rpc
        .v3_diff(
            ctx,
            &tiny_req,
            CodeCollabV3MessageBudget {
                max_message_bytes: 500,
                ..CodeCollabV3MessageBudget::LOCAL_IPC
            },
        )
        .unwrap();
    assert!(matches!(
        tiny_resp,
        CodeCollabV3DiffResponse::Error(e) if e.code == CodeCollabV3ErrorCode::BudgetTooSmall
    ));

    // 2. Tight budget (~1,600 bytes) forces budget trimming on `long_mod.txt` so at most 1-2 segments fit per page.
    let tight_budget = CodeCollabV3MessageBudget {
        max_message_bytes: 1_600,
        ..CodeCollabV3MessageBudget::LOCAL_IPC
    };
    let cases: [(&str, &[u8], &[u8]); 3] = [
        ("long_mod.txt", base_mod.as_bytes(), head_mod.as_bytes()),
        ("long_add.txt", b"", head_add.as_bytes()),
        ("long_del.txt", base_del.as_bytes(), b""),
    ];

    for (path, expected_base, expected_head) in cases {
        let mut cursor = None;
        let mut comparison_id = None;
        let mut pages = 0usize;
        let mut collected: Vec<(CodeCollabV3PatchSegmentDescriptor, Vec<u8>)> = Vec::new();
        loop {
            let mut req = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
            req.comparison_id = comparison_id.clone();
            req.path = Some(path.to_string());
            req.cursor = cursor.clone();
            let resp = rpc.v3_diff(ctx, &req, tight_budget).unwrap();
            assert!(tight_budget.fits(&resp));
            let CodeCollabV3DiffResponse::Details(ok) = resp else {
                panic!("expected details ok for {path}, got {resp:?}");
            };
            comparison_id = Some(ok.comparison_id.clone());
            let patch = ok.details[0]
                .patch
                .as_ref()
                .expect("expected patch descriptor");
            assert_eq!(patch.status, CodeCollabV3PatchStatus::Available);
            assert!(
                !patch.segments.is_empty(),
                "page must return at least 1 segment"
            );
            for seg in &patch.segments {
                assert_eq!(
                    seg.segment_index,
                    collected.len(),
                    "strict contiguous segment_index required for {path}"
                );
                let bytes = read_all_handle_bytes(
                    &rpc,
                    ctx,
                    &host,
                    "s1",
                    &ok.comparison_id,
                    &seg.handle,
                    seg.raw_bytes,
                );
                collected.push((seg.clone(), bytes));
            }
            pages += 1;
            if let Some(next) = &patch.next_cursor {
                cursor = Some(next.clone());
            } else {
                break;
            }
        }
        assert!(
            pages >= 2 && collected.len() >= 3,
            "expected multi-page multi-segment pagination for {path}, got pages={pages}, segs={}",
            collected.len()
        );
        if path == "long_mod.txt" {
            assert!(
                collected.iter().any(|(s, _)| s.continued),
                "expected at least one mid-hunk continued segment"
            );
            assert!(
                collected.iter().any(|(s, _)| s.skipped_lines > 0),
                "expected non-zero skipped_lines between separated hunks"
            );
        }
        let reconstructed = apply_v3_patch_segments(expected_base, &collected);
        assert_eq!(
            reconstructed, expected_head,
            "lossless reconstruction failed for {path}"
        );
    }
}

#[test]
fn patch_and_batch_cursor_replay_idempotency_budget_shrink_and_domain_binding() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["config", "user.email", "t@example.com"]);
    git(&repo, &["config", "user.name", "T"]);

    let mut base_big = String::new();
    let mut head_big = String::new();
    for i in 0..90 {
        let pad = format!("{:0>480}", i);
        base_big.push_str(&format!("b-{i:03}-{pad}\n"));
        head_big.push_str(&format!("h-{i:03}-{pad}\n"));
    }
    fs::write(repo.join("big.txt"), &base_big).unwrap();
    fs::write(repo.join("s1.txt"), "a\n").unwrap();
    fs::write(repo.join("s2.txt"), "b\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "init"]);

    fs::write(repo.join("big.txt"), &head_big).unwrap();
    fs::write(repo.join("s1.txt"), "a2\n").unwrap();
    fs::write(repo.join("s2.txt"), "b2\n").unwrap();

    let clock = Arc::new(VirtualClock::new(1_000));
    let store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let ws = WorkspaceId("ws_cursor".to_string());
    let (rpc, _) = setup_repo_env(
        &ws.0,
        repo,
        &tmp.path().join("data"),
        &tmp.path().join("home"),
        store,
        clock,
    );
    let caller = local_caller();
    let ctx_s1 = call_ctx(&caller, &ws, "s1");
    let ctx_s2 = call_ctx(&caller, &ws, "s2");
    let host = rpc.host_instance().to_string();

    // --- Patch cursor tests ---
    let mut p_req = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
    p_req.path = Some("big.txt".to_string());
    p_req.limit = Some(2);
    let CodeCollabV3DiffResponse::Details(p1) = rpc
        .v3_diff(ctx_s1, &p_req, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap()
    else {
        panic!("expected p1 details");
    };
    let cid = p1.comparison_id.clone();
    let p_cursor = p1.details[0]
        .patch
        .as_ref()
        .unwrap()
        .next_cursor
        .clone()
        .expect("expected patch next_cursor");

    let mut p2_req = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
    p2_req.comparison_id = Some(cid.clone());
    p2_req.path = Some("big.txt".to_string());
    p2_req.limit = Some(2);
    p2_req.cursor = Some(p_cursor.clone());

    let p2_first = rpc
        .v3_diff(ctx_s1, &p2_req, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap();
    let p2_replay = rpc
        .v3_diff(ctx_s1, &p2_req, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap();
    assert_eq!(
        serde_json::to_value(&p2_first).unwrap(),
        serde_json::to_value(&p2_replay).unwrap(),
        "replaying patch cursor must return identical logical page"
    );

    // Budget shrink below cached page size returns `stale`.
    let p2_shrunk = rpc
        .v3_diff(
            ctx_s1,
            &p2_req,
            CodeCollabV3MessageBudget {
                max_message_bytes: 500,
                ..CodeCollabV3MessageBudget::LOCAL_IPC
            },
        )
        .unwrap();
    assert!(matches!(
        p2_shrunk,
        CodeCollabV3DiffResponse::Error(e) if e.code == CodeCollabV3ErrorCode::Stale
    ));

    // Wrong limit / wrong path / wrong source / wrong session fail cleanly.
    let mut bad_limit = p2_req.clone();
    bad_limit.limit = Some(1);
    assert!(matches!(
        rpc.v3_diff(ctx_s1, &bad_limit, CodeCollabV3MessageBudget::LOCAL_IPC).unwrap(),
        CodeCollabV3DiffResponse::Error(e) if e.code == CodeCollabV3ErrorCode::Stale
    ));

    let mut bad_path = p2_req.clone();
    bad_path.path = Some("s1.txt".to_string());
    assert!(matches!(
        rpc.v3_diff(ctx_s1, &bad_path, CodeCollabV3MessageBudget::LOCAL_IPC).unwrap(),
        CodeCollabV3DiffResponse::Error(e) if e.code == CodeCollabV3ErrorCode::Stale
    ));

    let mut bad_session = p2_req.clone();
    bad_session.session_id = "s2".to_string();
    assert!(matches!(
        rpc.v3_diff(ctx_s2, &bad_session, CodeCollabV3MessageBudget::LOCAL_IPC).unwrap(),
        CodeCollabV3DiffResponse::Error(e) if matches!(e.code, CodeCollabV3ErrorCode::Stale | CodeCollabV3ErrorCode::PermissionDenied)
    ));

    // --- Batch cursor tests ---
    let mut b_req = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
    b_req.comparison_id = Some(cid.clone());
    b_req.paths = Some(vec![
        "s1.txt".to_string(),
        "s2.txt".to_string(),
        "big.txt".to_string(),
    ]);
    b_req.limit = Some(1);
    let CodeCollabV3DiffResponse::Details(b1) = rpc
        .v3_diff(ctx_s1, &b_req, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap()
    else {
        panic!("expected b1 details");
    };
    let b_cursor = b1.next_cursor.clone().expect("expected batch next_cursor");

    let mut b2_req = b_req.clone();
    b2_req.cursor = Some(b_cursor);
    let b2_first = rpc
        .v3_diff(ctx_s1, &b2_req, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap();
    let b2_replay = rpc
        .v3_diff(ctx_s1, &b2_req, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap();
    assert_eq!(
        serde_json::to_value(&b2_first).unwrap(),
        serde_json::to_value(&b2_replay).unwrap(),
        "replaying batch cursor must return identical logical page"
    );

    let b2_shrunk = rpc
        .v3_diff(
            ctx_s1,
            &b2_req,
            CodeCollabV3MessageBudget {
                max_message_bytes: 400,
                ..CodeCollabV3MessageBudget::LOCAL_IPC
            },
        )
        .unwrap();
    assert!(matches!(
        b2_shrunk,
        CodeCollabV3DiffResponse::Error(e) if e.code == CodeCollabV3ErrorCode::Stale
    ));

    let mut b2_bad_limit = b2_req.clone();
    b2_bad_limit.limit = Some(2);
    assert!(matches!(
        rpc.v3_diff(ctx_s1, &b2_bad_limit, CodeCollabV3MessageBudget::LOCAL_IPC).unwrap(),
        CodeCollabV3DiffResponse::Error(e) if e.code == CodeCollabV3ErrorCode::Stale
    ));
}

#[test]
fn batch_paths_per_item_patch_next_cursor_multiple_small_patches_and_inline_limits() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["config", "user.email", "t@example.com"]);
    git(&repo, &["config", "user.name", "T"]);

    let mut base_big = String::new();
    let mut head_big = String::new();
    for i in 0..90 {
        let pad = format!("{:0>480}", i);
        base_big.push_str(&format!("mb-{i:03}-{pad}\n"));
        head_big.push_str(&format!("mh-{i:03}-{pad}\n"));
    }
    fs::write(repo.join("big.txt"), &base_big).unwrap();
    fs::write(repo.join("small_a.txt"), "alpha\n").unwrap();
    fs::write(repo.join("small_b.txt"), "beta\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "init"]);

    fs::write(repo.join("big.txt"), &head_big).unwrap();
    fs::write(repo.join("small_a.txt"), "alpha-edited\n").unwrap();
    fs::write(repo.join("small_b.txt"), "beta-edited\n").unwrap();

    let clock = Arc::new(VirtualClock::new(1_000));
    let store = Arc::new(LocalTurnDiffStore::new(tmp.path().join("data")));
    let ws = WorkspaceId("ws_batch_patch".to_string());
    let (rpc, _) = setup_repo_env(
        &ws.0,
        repo,
        &tmp.path().join("data"),
        &tmp.path().join("home"),
        store,
        clock,
    );
    let caller = local_caller();
    let ctx = call_ctx(&caller, &ws, "s1");
    let host = rpc.host_instance().to_string();

    // Obtain comparisonId from list mode first (required for batch `paths`).
    let CodeCollabV3DiffResponse::Ok(list_page) = rpc
        .v3_diff(
            ctx,
            &diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None }),
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    else {
        panic!("expected list ok");
    };

    // 1. Multiple small patches fit in one batch response alongside big.txt.
    let mut batch_req = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
    batch_req.comparison_id = Some(list_page.comparison_id.clone());
    batch_req.paths = Some(vec![
        "small_a.txt".to_string(),
        "small_b.txt".to_string(),
        "big.txt".to_string(),
    ]);
    let resp = rpc
        .v3_diff(ctx, &batch_req, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap();
    let CodeCollabV3DiffResponse::Details(full_batch) = resp else {
        panic!("expected full batch ok, got {resp:?}");
    };
    assert_eq!(full_batch.details.len(), 3);
    assert!(full_batch.next_cursor.is_none());
    for det in &full_batch.details {
        let patch = det.patch.as_ref().expect("batch item must carry patch");
        assert_eq!(patch.status, CodeCollabV3PatchStatus::Available);
        assert!(!patch.segments.is_empty());
    }

    // 2. With a tighter batch budget (~1,800 bytes), `big.txt` gets partial segments + a usable `patch.nextCursor`.
    let tight_budget = CodeCollabV3MessageBudget {
        max_message_bytes: 1_800,
        ..CodeCollabV3MessageBudget::LOCAL_IPC
    };
    let mut partial_req = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
    partial_req.comparison_id = Some(full_batch.comparison_id.clone());
    partial_req.paths = Some(vec!["big.txt".to_string(), "small_a.txt".to_string()]);
    let CodeCollabV3DiffResponse::Details(first_page) =
        rpc.v3_diff(ctx, &partial_req, tight_budget).unwrap()
    else {
        panic!("expected partial batch ok");
    };
    assert_eq!(first_page.details.len(), 1);
    assert_eq!(first_page.details[0].path, "big.txt");
    assert!(
        first_page.next_cursor.is_some(),
        "small_a.txt must remain available via batch next_cursor"
    );

    let big_patch = first_page.details[0].patch.as_ref().unwrap();
    let patch_next = big_patch
        .next_cursor
        .clone()
        .expect("big.txt must expose a usable patch.nextCursor");
    let mut all_segs: Vec<(CodeCollabV3PatchSegmentDescriptor, Vec<u8>)> = big_patch
        .segments
        .iter()
        .map(|s| {
            let bytes = read_all_handle_bytes(
                &rpc,
                ctx,
                &host,
                "s1",
                &first_page.comparison_id,
                &s.handle,
                s.raw_bytes,
            );
            (s.clone(), bytes)
        })
        .collect();

    // Continue `big.txt` directly using the `patch.nextCursor` returned inside the batch response.
    let mut p_cursor = Some(patch_next);
    while let Some(cur) = p_cursor {
        let mut cont = diff_req(&host, "s1", CodeCollabV3DiffSource::Current { scope: None });
        cont.comparison_id = Some(first_page.comparison_id.clone());
        cont.path = Some("big.txt".to_string());
        cont.cursor = Some(cur);
        let CodeCollabV3DiffResponse::Details(p_ok) = rpc
            .v3_diff(ctx, &cont, CodeCollabV3MessageBudget::LOCAL_IPC)
            .unwrap()
        else {
            panic!("expected patch continuation ok");
        };
        let p = p_ok.details[0].patch.as_ref().unwrap();
        for s in &p.segments {
            assert_eq!(s.segment_index, all_segs.len());
            let bytes = read_all_handle_bytes(
                &rpc,
                ctx,
                &host,
                "s1",
                &first_page.comparison_id,
                &s.handle,
                s.raw_bytes,
            );
            all_segs.push((s.clone(), bytes));
        }
        p_cursor = p.next_cursor.clone();
    }
    assert_eq!(
        apply_v3_patch_segments(base_big.as_bytes(), &all_segs),
        head_big.as_bytes()
    );

    // 3. Verify `blocks_within_limits` enforces <= 16 blocks and <= 262,144 uncompressed raw bytes.
    let make_block = |raw_length: usize| CodeCollabV3ReadBlock {
        offset: 0,
        raw_length,
        encoded_length: raw_length,
        total_bytes: raw_length as u64,
        version: "v1".to_string(),
        encoding: CodeCollabV3BlockEncoding::Raw,
        data: String::new(),
        block_digest: String::new(),
    };
    let sixteen_ok: Vec<_> = (0..16).map(|_| make_block(16_384)).collect();
    assert!(blocks_within_limits(&sixteen_ok));
    let seventeen_too_many: Vec<_> = (0..17).map(|_| make_block(1)).collect();
    assert!(!blocks_within_limits(&seventeen_too_many));
    let too_many_raw_bytes = vec![make_block(262_144), make_block(1)];
    assert!(!blocks_within_limits(&too_many_raw_bytes));
}
