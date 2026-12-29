use super::tests::{ScopedMemoryProjects, TestDataPlane, build_code_collab_test_runtime, meta_map};
use super::*;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_app::{
    CodeCollabEncodedTextPayload, CodeCollabSaveTextRequest, CodeCollabSaveTextResponse,
    CodeCollabTextFormat, CodeCollabV3BlockEncoding, CodeCollabV3CommonParams,
    CodeCollabV3ContextRequest, CodeCollabV3ContextResponse, CodeCollabV3DiskState,
    CodeCollabV3ErrorCode, CodeCollabV3FileKind, CodeCollabV3InlineRange,
    CodeCollabV3MessageBudget, CodeCollabV3QueryFileParams, CodeCollabV3QueryKind,
    CodeCollabV3QueryRequest, CodeCollabV3QueryResponse, CodeCollabV3ReadRequest,
    CodeCollabV3ReadResponse, CodeCollabV3SaveFaultMode, CodeCollabV3SaveRequest,
    CodeCollabV3SaveResponse,
};
use lody_ports::{CodeCollabSaveConflictReason, LocalProjectRecord};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::Arc;

fn sha256_prefixed(bytes: &[u8]) -> String {
    format!("sha256:{}", hex::encode(Sha256::digest(bytes)))
}

struct TestHarness {
    _temp: tempfile::TempDir,
    data_dir: PathBuf,
    decoy_home: PathBuf,
    repo_dir: PathBuf,
    projects: Arc<ScopedMemoryProjects>,
    dp: Arc<TestDataPlane>,
    rpc: RuntimeCodeCollabRpc,
    caller: VerifiedPrincipal,
    ws: WorkspaceId,
}

impl TestHarness {
    fn new() -> Self {
        let temp = tempfile::tempdir().expect("tempdir");
        let data_dir = temp.path().join("data");
        std::fs::create_dir_all(&data_dir).expect("mkdir data_dir");
        let decoy_home = temp.path().join("decoy-home");
        std::fs::create_dir_all(&decoy_home).expect("mkdir decoy");
        let repo_dir = temp.path().join("project");
        std::fs::create_dir_all(&repo_dir).expect("mkdir project");

        let projects = Arc::new(ScopedMemoryProjects::new());
        projects.insert(
            "ws_a",
            LocalProjectRecord {
                project_id: LocalProjectId("proj-1".to_string()),
                name: "project".to_string(),
                root_path: repo_dir.clone(),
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
                    json!({ "kind": "local", "localProjectId": "proj-1", "useWorktree": false }),
                ),
            ]),
        );

        let runtime = build_code_collab_test_runtime(
            data_dir.clone(),
            decoy_home.clone(),
            Arc::clone(&projects),
            Arc::clone(&dp),
        );
        let rpc = RuntimeCodeCollabRpc::new(runtime);
        Self {
            _temp: temp,
            data_dir,
            decoy_home,
            repo_dir,
            projects,
            dp,
            rpc,
            caller: VerifiedPrincipal::LocalHost {
                caller_pid: Some(42),
                account_id: None,
            },
            ws: WorkspaceId("ws_a".to_string()),
        }
    }

    fn ctx(&self) -> CodeCollabCallContext<'_> {
        CodeCollabCallContext {
            caller: &self.caller,
            workspace_id: &self.ws,
            owner_session_id_hint: Some("s_main"),
        }
    }

    fn host_instance(&self) -> String {
        match self
            .rpc
            .v3_context(
                self.ctx(),
                &CodeCollabV3ContextRequest {
                    session_id: "s_main".to_string(),
                },
            )
            .unwrap()
        {
            CodeCollabV3ContextResponse::Ok(ok) => ok.host_instance,
            other => panic!("expected ok context, got {other:?}"),
        }
    }

    fn restart_rpc(&self) -> RuntimeCodeCollabRpc {
        let runtime = build_code_collab_test_runtime(
            self.data_dir.clone(),
            self.decoy_home.clone(),
            Arc::clone(&self.projects),
            Arc::clone(&self.dp),
        );
        RuntimeCodeCollabRpc::new(runtime)
    }

    fn query_file(
        &self,
        host_instance: &str,
        params: CodeCollabV3QueryFileParams,
    ) -> CodeCollabV3QueryResponse {
        self.rpc
            .v3_query(
                self.ctx(),
                &CodeCollabV3QueryRequest {
                    common: CodeCollabV3CommonParams {
                        session_id: "s_main".to_string(),
                        root_id: "main".to_string(),
                        host_instance: host_instance.to_string(),
                        capability_generation: 1,
                        limit: None,
                        cursor: None,
                        if_revision: None,
                    },
                    kind: CodeCollabV3QueryKind::File(Box::new(params)),
                },
                CodeCollabV3MessageBudget::LOCAL_IPC,
            )
            .unwrap()
    }
}

fn default_file_params(path: &str) -> CodeCollabV3QueryFileParams {
    CodeCollabV3QueryFileParams {
        path: path.to_string(),
        known_digest: None,
        require_digest: None,
        locate_line: None,
        seek_cursor: None,
        accept_encodings: None,
        inline_budget_bytes: None,
        inline_range: None,
        known_keys: None,
    }
}

#[test]
fn v3_context_gates_local_save_independently_of_local_files() {
    let h = TestHarness::new();
    std::fs::write(h.repo_dir.join("a.txt"), "hello\n").unwrap();

    // With valid data_dir, both LocalFiles and LocalSave are advertised.
    let ok = match h
        .rpc
        .v3_context(
            h.ctx(),
            &CodeCollabV3ContextRequest {
                session_id: "s_main".to_string(),
            },
        )
        .unwrap()
    {
        CodeCollabV3ContextResponse::Ok(ok) => ok,
        other => panic!("expected ok, got {other:?}"),
    };
    assert_eq!(ok.capabilities.code_collab_v3_local_files, Some(1));
    assert_eq!(ok.capabilities.code_collab_v3_local_save, Some(1));

    // When durable ledger cannot be initialized (data_dir is a regular file, not a directory),
    // LocalSave is turned off while LocalFiles remains enabled and fully functional.
    let bad_data_path = h._temp.path().join("not-a-dir");
    std::fs::write(&bad_data_path, "blocker").unwrap();
    let rt_no_save = build_code_collab_test_runtime(
        bad_data_path,
        h.decoy_home.clone(),
        Arc::clone(&h.projects),
        Arc::clone(&h.dp),
    );
    let rpc_no_save = RuntimeCodeCollabRpc::new(rt_no_save);
    let ctx_no_save = match rpc_no_save
        .v3_context(
            h.ctx(),
            &CodeCollabV3ContextRequest {
                session_id: "s_main".to_string(),
            },
        )
        .unwrap()
    {
        CodeCollabV3ContextResponse::Ok(ok) => ok,
        other => panic!("expected ok, got {other:?}"),
    };
    assert_eq!(ctx_no_save.capabilities.code_collab_v3_local_files, Some(1));
    assert_eq!(ctx_no_save.capabilities.code_collab_v3_local_save, None);

    // query(file) still works on rpc_no_save.
    let q_res = rpc_no_save
        .v3_query(
            h.ctx(),
            &CodeCollabV3QueryRequest {
                common: CodeCollabV3CommonParams {
                    session_id: "s_main".to_string(),
                    root_id: "main".to_string(),
                    host_instance: ctx_no_save.host_instance.clone(),
                    capability_generation: 1,
                    limit: None,
                    cursor: None,
                    if_revision: None,
                },
                kind: CodeCollabV3QueryKind::File(Box::new(default_file_params("a.txt"))),
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert!(matches!(q_res, CodeCollabV3QueryResponse::FileOk(_)));

    // v3-save refuses before execution with `unavailable`.
    let save_res = rpc_no_save
        .v3_save(
            h.ctx(),
            &CodeCollabV3SaveRequest::Status {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: ctx_no_save.host_instance,
                capability_generation: 1,
                save_id: "0123456789abcdef0123456789abcdef".to_string(),
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert!(matches!(
        save_res,
        CodeCollabV3SaveResponse::Error(err) if err.code == CodeCollabV3ErrorCode::Unavailable
    ));
}

#[test]
fn v3_query_file_and_read_cover_inline_gzip_known_keys_refresh_and_revocation() {
    let h = TestHarness::new();
    let host = h.host_instance();

    // Compressible 150 KiB text file (3 chunks).
    let content = "export const alpha = 'hello world from code collab v3';\n".repeat(2_800);
    let bytes = content.as_bytes();
    let digest = sha256_prefixed(bytes);
    std::fs::write(h.repo_dir.join("big.ts"), bytes).unwrap();
    std::fs::write(h.repo_dir.join("empty.txt"), b"").unwrap();
    std::fs::write(h.repo_dir.join("bin.dat"), b"PNG\x00\x01\x02\x03").unwrap();
    std::fs::write(h.repo_dir.join("bad.utf8"), [0xff, 0xfe, 0xfd]).unwrap();

    // Empty file has independent digest and kind=text.
    let empty_resp = h.query_file(&host, default_file_params("empty.txt"));
    let CodeCollabV3QueryResponse::FileOk(empty_ok) = empty_resp else {
        panic!("expected FileOk for empty.txt, got {empty_resp:?}");
    };
    assert_eq!(empty_ok.file.raw_bytes, 0);
    assert_eq!(empty_ok.file.kind, CodeCollabV3FileKind::Text);
    assert_eq!(
        empty_ok.file.digest.as_deref(),
        Some("sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
    );

    // Binary file classified separately.
    let bin_resp = h.query_file(&host, default_file_params("bin.dat"));
    let CodeCollabV3QueryResponse::FileOk(bin_ok) = bin_resp else {
        panic!("expected FileOk for bin.dat, got {bin_resp:?}");
    };
    assert_eq!(bin_ok.file.kind, CodeCollabV3FileKind::Binary);
    assert!(bin_ok.file.format.is_none());

    // Non-UTF-8 without NUL (e.g. standard PDF header) classifies as binary rather than InvalidEncoding.
    let bad_utf8_resp = h.query_file(&host, default_file_params("bad.utf8"));
    let CodeCollabV3QueryResponse::FileOk(bad_utf8_ok) = bad_utf8_resp else {
        panic!("expected FileOk(Binary) for bad.utf8, got {bad_utf8_resp:?}");
    };
    assert_eq!(bad_utf8_ok.file.kind, CodeCollabV3FileKind::Binary);
    assert!(bad_utf8_ok.file.format.is_none());
    assert!(matches!(
        h.query_file(&host, default_file_params("nope.txt")),
        CodeCollabV3QueryResponse::Error(err) if err.code == CodeCollabV3ErrorCode::FileNotFound
    ));

    // Inline query with gzip + inlineBudgetBytes returns compressed inline block + handle.
    let mut p = default_file_params("big.ts");
    p.require_digest = Some(true);
    p.accept_encodings = Some(vec![
        CodeCollabV3BlockEncoding::Raw,
        CodeCollabV3BlockEncoding::Gzip,
    ]);
    p.inline_budget_bytes = Some(32 * 1024);
    p.inline_range = Some(CodeCollabV3InlineRange {
        offset: 0,
        length: 65_536,
    });
    let CodeCollabV3QueryResponse::FileOk(inline_ok) = h.query_file(&host, p) else {
        panic!("expected FileOk with inline blocks");
    };
    assert_eq!(inline_ok.file.digest.as_deref(), Some(digest.as_str()));
    assert_eq!(inline_ok.file.raw_bytes, bytes.len() as u64);
    let inline_blocks = inline_ok.inline_blocks.expect("inlineBlocks");
    assert_eq!(inline_blocks.len(), 1);
    assert_eq!(inline_blocks[0].encoding, CodeCollabV3BlockEncoding::Gzip);
    assert_eq!(inline_blocks[0].raw_length, 65_536);
    assert_eq!(
        inline_blocks[0].block_digest,
        sha256_prefixed(&bytes[..65_536])
    );
    assert_eq!(inline_ok.next_offset, None);

    // `knownKeys` matching the verified digest suppresses inlineBlocks while still returning handle.
    let mut p_known = default_file_params("big.ts");
    p_known.inline_budget_bytes = Some(32 * 1024);
    p_known.known_keys = Some(vec![digest.clone()]);
    let CodeCollabV3QueryResponse::FileOk(suppressed_ok) = h.query_file(&host, p_known) else {
        panic!("expected FileOk");
    };
    assert!(suppressed_ok.inline_blocks.is_none());

    // Strict refresh with `knownDigest` returns `unchanged` and no inline body.
    let mut p_refresh = default_file_params("big.ts");
    p_refresh.known_digest = Some(digest.clone());
    let CodeCollabV3QueryResponse::FileUnchanged(unchanged) = h.query_file(&host, p_refresh) else {
        panic!("expected FileUnchanged");
    };
    assert_eq!(unchanged.version, inline_ok.file.version);

    // Bounded range read for the remainder of `big.ts` (offset 65536..EOF).
    let read_res = h
        .rpc
        .v3_read(
            h.ctx(),
            &CodeCollabV3ReadRequest {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                handle: inline_ok.file.handle.clone(),
                offset: 65_536,
                length: (bytes.len() - 65_536),
                accept_encodings: Some(vec![CodeCollabV3BlockEncoding::Raw]),
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    let CodeCollabV3ReadResponse::Ok(read_ok) = read_res else {
        panic!("expected read ok, got {read_res:?}");
    };
    assert!(read_ok.next_offset.is_none());
    let mut reassembled = Vec::new();
    for blk in &read_ok.blocks {
        assert_eq!(blk.encoding, CodeCollabV3BlockEncoding::Raw);
        let decoded = BASE64_STANDARD.decode(&blk.data).unwrap();
        assert_eq!(decoded.len(), blk.raw_length);
        assert_eq!(sha256_prefixed(&decoded), blk.block_digest);
        reassembled.extend_from_slice(&decoded);
    }
    assert_eq!(reassembled, &bytes[65_536..]);

    // Mutating file on disk causes existing handle to return `stale`.
    std::fs::write(h.repo_dir.join("big.ts"), "mutated\n").unwrap();
    let stale_read = h
        .rpc
        .v3_read(
            h.ctx(),
            &CodeCollabV3ReadRequest {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                handle: inline_ok.file.handle.clone(),
                offset: 0,
                length: 16,
                accept_encodings: None,
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert!(matches!(
        stale_read,
        CodeCollabV3ReadResponse::Error(err) if err.code == CodeCollabV3ErrorCode::Stale
    ));

    // Context mismatch returns authoritative hostInstance & capabilities.
    let mismatch = h
        .rpc
        .v3_read(
            h.ctx(),
            &CodeCollabV3ReadRequest {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: "ffffffffffffffffffffffffffffffff".to_string(),
                capability_generation: 1,
                handle: suppressed_ok.file.handle.clone(),
                offset: 0,
                length: 8,
                accept_encodings: None,
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    let CodeCollabV3ReadResponse::Error(m_err) = mismatch else {
        panic!("expected context_mismatch, got {mismatch:?}");
    };
    assert_eq!(m_err.code, CodeCollabV3ErrorCode::ContextMismatch);
    assert_eq!(m_err.host_instance.as_deref(), Some(host.as_str()));
    assert_eq!(m_err.capability_generation, Some(1));
    assert!(m_err.capabilities.is_some());

    // Archiving session revokes access and purges handles.
    h.dp.metas
        .lock()
        .get_mut(&("ws_a".to_string(), "s_main".to_string()))
        .unwrap()
        .insert("isArchived".to_string(), json!(true));
    let revoked = h
        .rpc
        .v3_read(
            h.ctx(),
            &CodeCollabV3ReadRequest {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: host,
                capability_generation: 1,
                handle: suppressed_ok.file.handle,
                offset: 0,
                length: 8,
                accept_encodings: None,
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert!(matches!(
        revoked,
        CodeCollabV3ReadResponse::Error(err) if err.code == CodeCollabV3ErrorCode::PermissionDenied
    ));
}

#[test]
fn v3_locate_line_handles_cross_chunk_crlf_u2028_u2029_and_bounded_seek_cursor() {
    let h = TestHarness::new();
    let host = h.host_instance();

    // Place `\r` at exact byte 65_535 and `\n` at byte 65_536 (cross-chunk CRLF),
    // and embed U+2028 / U+2029 inside line 1 so they must NOT count as line breaks.
    let mut data = Vec::new();
    let u2028 = "\u{2028}".as_bytes();
    let u2029 = "\u{2029}".as_bytes();
    data.extend_from_slice(b"start");
    data.extend_from_slice(u2028);
    data.extend_from_slice(u2029);
    while data.len() < 65_535 {
        data.push(b'a');
    }
    data.push(b'\r'); // byte 65_535
    data.push(b'\n'); // byte 65_536 -> line 2 starts at byte 65_537!
    let line2_offset = data.len() as u64;
    data.extend_from_slice(b"line2\rline3\n"); // standalone CR then LF
    let line3_offset = line2_offset + 6;
    let line4_offset = line3_offset + 6;
    // Pad > 300 KiB so a far line requires at least two bounded 256 KiB seek steps.
    let mut expected_line500_offset = 0u64;
    for line_num in 4..=520u64 {
        if line_num == 500 {
            expected_line500_offset = data.len() as u64;
        }
        data.extend_from_slice(&vec![b'x'; 700]);
        data.push(b'\n');
    }
    std::fs::write(h.repo_dir.join("lines.txt"), &data).unwrap();

    // Line 2 starts at 65_537 (cross-chunk CRLF counted once, U+2028/U+2029 ignored).
    let mut q2 = default_file_params("lines.txt");
    q2.locate_line = Some(2);
    let CodeCollabV3QueryResponse::LocateLineFound(f2) = h.query_file(&host, q2) else {
        panic!("expected LocateLineFound for line 2");
    };
    assert_eq!(f2.line, 2);
    assert_eq!(f2.offset, line2_offset);

    // Line 3 (after standalone CR) and Line 4 (after LF).
    let mut q3 = default_file_params("lines.txt");
    q3.locate_line = Some(3);
    let CodeCollabV3QueryResponse::LocateLineFound(f3) = h.query_file(&host, q3) else {
        panic!("expected LocateLineFound for line 3");
    };
    assert_eq!(f3.offset, line3_offset);

    let mut q4 = default_file_params("lines.txt");
    q4.locate_line = Some(4);
    let CodeCollabV3QueryResponse::LocateLineFound(f4) = h.query_file(&host, q4) else {
        panic!("expected LocateLineFound for line 4");
    };
    assert_eq!(f4.offset, line4_offset);

    // Line 500 requires multi-step seekCursor continuation.
    let mut cursor: Option<String> = None;
    let mut steps = 0usize;
    let found_500 = loop {
        steps += 1;
        assert!(steps <= 5, "should converge in a few bounded steps");
        let mut q = default_file_params("lines.txt");
        q.locate_line = Some(500);
        q.seek_cursor = cursor.clone();
        match h.query_file(&host, q) {
            CodeCollabV3QueryResponse::LocateLineFound(found) => break found,
            CodeCollabV3QueryResponse::LocateLineSeeking(seeking) => {
                cursor = Some(seeking.seek_cursor);
            }
            other => panic!("unexpected locateLine response: {other:?}"),
        }
    };
    assert!(steps >= 2, "expected at least 2 bounded steps");
    assert_eq!(found_500.offset, expected_line500_offset);

    // Out of range returns `line_out_of_range`.
    let mut q_oor = default_file_params("lines.txt");
    q_oor.locate_line = Some(9_999);
    let mut oor_cursor = None;
    let oor_err = loop {
        q_oor.seek_cursor = oor_cursor.clone();
        match h.query_file(&host, q_oor.clone()) {
            CodeCollabV3QueryResponse::LocateLineSeeking(s) => oor_cursor = Some(s.seek_cursor),
            CodeCollabV3QueryResponse::Error(err) => break err,
            other => panic!("expected error or seeking, got {other:?}"),
        }
    };
    assert_eq!(oor_err.code, CodeCollabV3ErrorCode::LineOutOfRange);
}

#[cfg(unix)]
#[test]
fn single_cannot_replace_a_binary_or_readonly_target_even_with_a_matching_digest() {
    use std::os::unix::fs::PermissionsExt;
    let h = TestHarness::new();
    let host = h.host_instance();
    for (name, bytes, mode, save_id) in [
        ("image.dat", &b"a\0b"[..], 0o644, "1".repeat(32)),
        ("locked.txt", &b"protected"[..], 0o444, "2".repeat(32)),
    ] {
        let target = h.repo_dir.join(name);
        std::fs::write(&target, bytes).unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(mode)).unwrap();
        let mut query = default_file_params(name);
        query.require_digest = Some(true);
        let CodeCollabV3QueryResponse::FileOk(opened) = h.query_file(&host, query) else {
            panic!("expected readable file");
        };
        let single = CodeCollabV3SaveRequest::Single {
            session_id: "s_main".into(),
            root_id: "main".into(),
            host_instance: host.clone(),
            capability_generation: 1,
            save_id,
            path: name.into(),
            base_version: opened.file.version,
            base_digest: opened.file.digest.unwrap(),
            new_digest: sha256_prefixed(b"replacement"),
            raw_bytes: 11,
            format: None,
            data: BASE64_STANDARD.encode(b"replacement"),
        };
        let result = h
            .rpc
            .v3_save(h.ctx(), &single, CodeCollabV3MessageBudget::LOCAL_IPC)
            .unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), bytes, "{name}: {result:?}");
        if mode == 0o444 {
            assert!(
                matches!(result, CodeCollabV3SaveResponse::Error(e) if e.code == CodeCollabV3ErrorCode::PermissionDenied)
            );
        } else {
            assert!(
                matches!(result, CodeCollabV3SaveResponse::Conflict(c) if c.disk_ref.is_none())
            );
        }
    }
}

#[test]
fn v3_save_single_idempotency_conflict_disk_ref_and_v2_lock_exclusion() {
    let h = TestHarness::new();
    let host = h.host_instance();
    let initial = b"line one\n";
    let base_digest = sha256_prefixed(initial);
    std::fs::write(h.repo_dir.join("note.txt"), initial).unwrap();

    let mut q = default_file_params("note.txt");
    q.require_digest = Some(true);
    let CodeCollabV3QueryResponse::FileOk(opened) = h.query_file(&host, q) else {
        panic!("expected FileOk");
    };

    let next = b"line one\nline two\n";
    let next_digest = sha256_prefixed(next);
    let save_id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string();
    let single_req = CodeCollabV3SaveRequest::Single {
        session_id: "s_main".to_string(),
        root_id: "main".to_string(),
        host_instance: host.clone(),
        capability_generation: 1,
        save_id: save_id.clone(),
        path: "note.txt".to_string(),
        base_version: opened.file.version.clone(),
        base_digest: base_digest.clone(),
        new_digest: next_digest.clone(),
        raw_bytes: next.len() as u64,
        format: Some(CodeCollabTextFormat {
            encoding: "utf8".to_string(),
            bom: Some(false),
            eol: Some("lf".to_string()),
        }),
        data: BASE64_STANDARD.encode(next),
    };

    let CodeCollabV3SaveResponse::Ok(saved) = h
        .rpc
        .v3_save(h.ctx(), &single_req, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap()
    else {
        panic!("expected save ok");
    };
    assert_eq!(saved.digest, next_digest);
    assert_eq!(saved.raw_bytes, next.len() as u64);
    assert_ne!(saved.version, opened.file.version);

    // Replaying identical `single` returns the exact same terminal receipt.
    let replay = h
        .rpc
        .v3_save(h.ctx(), &single_req, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap();
    assert_eq!(replay, CodeCollabV3SaveResponse::Ok(saved.clone()));

    // Same `saveId` with different payload is rejected with `intent_mismatch`.
    let bad_reuse = CodeCollabV3SaveRequest::Single {
        session_id: "s_main".to_string(),
        root_id: "main".to_string(),
        host_instance: host.clone(),
        capability_generation: 1,
        save_id: save_id.clone(),
        path: "note.txt".to_string(),
        base_version: opened.file.version.clone(),
        base_digest: base_digest.clone(),
        new_digest: sha256_prefixed(b"different\n"),
        raw_bytes: 10,
        format: None,
        data: BASE64_STANDARD.encode(b"different\n"),
    };
    assert!(matches!(
        h.rpc
            .v3_save(h.ctx(), &bad_reuse, CodeCollabV3MessageBudget::LOCAL_IPC)
            .unwrap(),
        CodeCollabV3SaveResponse::Error(err) if err.code == CodeCollabV3ErrorCode::IntentMismatch
    ));

    // Stale save with a new `saveId` returns `conflict` with `diskRef` and NO `diskText`.
    let conflict_req = CodeCollabV3SaveRequest::Single {
        session_id: "s_main".to_string(),
        root_id: "main".to_string(),
        host_instance: host.clone(),
        capability_generation: 1,
        save_id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_string(),
        path: "note.txt".to_string(),
        base_version: opened.file.version.clone(),
        base_digest: base_digest.clone(),
        new_digest: sha256_prefixed(b"stale draft\n"),
        raw_bytes: 12,
        format: None,
        data: BASE64_STANDARD.encode(b"stale draft\n"),
    };
    let conflict_resp = h
        .rpc
        .v3_save(h.ctx(), &conflict_req, CodeCollabV3MessageBudget::LOCAL_IPC)
        .unwrap();
    let conflict_json = serde_json::to_value(&conflict_resp).unwrap();
    assert!(
        conflict_json.get("diskText").is_none(),
        "conflict must never inline diskText"
    );
    let CodeCollabV3SaveResponse::Conflict(conflict) = conflict_resp else {
        panic!("expected conflict");
    };
    assert_eq!(
        conflict.reason,
        CodeCollabSaveConflictReason::DigestMismatch
    );
    assert_eq!(conflict.disk_state, CodeCollabV3DiskState::ReadableText);
    assert_eq!(conflict.disk_digest.as_deref(), Some(next_digest.as_str()));
    let disk_ref = conflict
        .disk_ref
        .expect("diskRef for readable text conflict");

    // Client can read the conflicted disk version using `diskRef.handle`.
    let read_disk = h
        .rpc
        .v3_read(
            h.ctx(),
            &CodeCollabV3ReadRequest {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                handle: disk_ref.handle.clone(),
                offset: 0,
                length: next.len(),
                accept_encodings: None,
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    let CodeCollabV3ReadResponse::Ok(read_ok) = read_disk else {
        panic!("expected read ok for diskRef");
    };
    assert_eq!(
        BASE64_STANDARD.decode(&read_ok.blocks[0].data).unwrap(),
        next
    );

    // Concurrent v2 `save-text` vs v3 `save` against the same baseline: at most ONE wins!
    let v2_req = CodeCollabSaveTextRequest {
        session_id: "s_main".to_string(),
        root_id: Some("main".to_string()),
        requested_by_user_id: "u1".to_string(),
        path: "note.txt".to_string(),
        base_digest: next_digest.clone(),
        text: CodeCollabEncodedTextPayload::Plain {
            text: "from v2\n".to_string(),
            raw_bytes: 8,
        },
        format: None,
    };
    let v3_req = CodeCollabV3SaveRequest::Single {
        session_id: "s_main".to_string(),
        root_id: "main".to_string(),
        host_instance: host,
        capability_generation: 1,
        save_id: "cccccccccccccccccccccccccccccccc".to_string(),
        path: "note.txt".to_string(),
        base_version: saved.version,
        base_digest: next_digest,
        new_digest: sha256_prefixed(b"from v3\n"),
        raw_bytes: 8,
        format: None,
        data: BASE64_STANDARD.encode(b"from v3\n"),
    };

    let barrier = std::sync::Barrier::new(2);
    let (v2_out, v3_out) = std::thread::scope(|s| {
        let t1 = s.spawn(|| {
            barrier.wait();
            h.rpc.save_text(h.ctx(), &v2_req).unwrap().unwrap()
        });
        let t2 = s.spawn(|| {
            barrier.wait();
            h.rpc
                .v3_save(h.ctx(), &v3_req, CodeCollabV3MessageBudget::LOCAL_IPC)
                .unwrap()
        });
        (t1.join().unwrap(), t2.join().unwrap())
    });
    let v2_won = matches!(v2_out, CodeCollabSaveTextResponse::Ok { .. });
    let v3_won = matches!(v3_out, CodeCollabV3SaveResponse::Ok(_));
    assert_ne!(
        v2_won, v3_won,
        "exactly one of v2 or v3 must win: v2={v2_out:?}, v3={v3_out:?}"
    );
    h.dp.assert_no_index_writes();
}

#[test]
fn v3_save_multipart_out_of_order_bitmap_commit_abort_and_restart_recovery() {
    let h = TestHarness::new();
    let host = h.host_instance();
    let initial = b"base\n";
    let base_digest = sha256_prefixed(initial);
    std::fs::write(h.repo_dir.join("multi.txt"), initial).unwrap();

    let mut q = default_file_params("multi.txt");
    q.require_digest = Some(true);
    let CodeCollabV3QueryResponse::FileOk(opened) = h.query_file(&host, q) else {
        panic!("expected FileOk");
    };

    // 150 KiB text -> 3 chunks at 64 KiB (65536, 65536, 22528).
    let payload: Vec<u8> = "abcdefghij\n".repeat(14_000).into_bytes();
    let payload = payload[..153_600].to_vec();
    let new_digest = sha256_prefixed(&payload);
    let save_id = "11111111111111111111111111111111".to_string();

    let CodeCollabV3SaveResponse::BeginOk(begun) = h
        .rpc
        .v3_save(
            h.ctx(),
            &CodeCollabV3SaveRequest::Begin {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                save_id: save_id.clone(),
                path: "multi.txt".to_string(),
                base_version: opened.file.version.clone(),
                base_digest: base_digest.clone(),
                new_digest: new_digest.clone(),
                raw_bytes: payload.len() as u64,
                format: None,
                max_block_bytes: 65_536,
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    else {
        panic!("expected BeginOk");
    };
    assert_eq!(begun.block_bytes, 65_536);

    // Put chunk 2 first, then chunk 0 (out of order).
    let chunk0 = &payload[0..65_536];
    let chunk1 = &payload[65_536..131_072];
    let chunk2 = &payload[131_072..];

    let put_chunk = |idx: u32, data: &[u8]| {
        h.rpc
            .v3_save(
                h.ctx(),
                &CodeCollabV3SaveRequest::Put {
                    session_id: "s_main".to_string(),
                    root_id: "main".to_string(),
                    host_instance: host.clone(),
                    capability_generation: 1,
                    save_id: save_id.clone(),
                    upload_id: begun.upload_id.clone(),
                    index: idx,
                    data: BASE64_STANDARD.encode(data),
                    block_digest: sha256_prefixed(data),
                },
                CodeCollabV3MessageBudget::LOCAL_IPC,
            )
            .unwrap()
    };

    assert!(matches!(
        put_chunk(2, chunk2),
        CodeCollabV3SaveResponse::PutOk(_)
    ));
    assert!(matches!(
        put_chunk(0, chunk0),
        CodeCollabV3SaveResponse::PutOk(_)
    ));
    // Duplicate identical chunk 0 is idempotent.
    assert!(matches!(
        put_chunk(0, chunk0),
        CodeCollabV3SaveResponse::PutOk(_)
    ));

    // Status reports LSB-first bitmap: bits 0 and 2 set -> 0b0000_0101 = 0x05.
    let CodeCollabV3SaveResponse::Uploading(st) = h
        .rpc
        .v3_save(
            h.ctx(),
            &CodeCollabV3SaveRequest::Status {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                save_id: save_id.clone(),
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    else {
        panic!("expected Uploading status");
    };
    assert_eq!(
        BASE64_STANDARD.decode(&st.received_bitmap).unwrap(),
        vec![0b0000_0101]
    );

    // Commit with missing chunk 1 fails with `missing_blocks`.
    assert!(matches!(
        h.rpc
            .v3_save(
                h.ctx(),
                &CodeCollabV3SaveRequest::Commit {
                    session_id: "s_main".to_string(),
                    root_id: "main".to_string(),
                    host_instance: host.clone(),
                    capability_generation: 1,
                    save_id: save_id.clone(),
                    upload_id: begun.upload_id.clone(),
                },
                CodeCollabV3MessageBudget::LOCAL_IPC,
            )
            .unwrap(),
        CodeCollabV3SaveResponse::Error(err) if err.code == CodeCollabV3ErrorCode::MissingBlocks
    ));

    // Put chunk 1, then commit succeeds.
    assert!(matches!(
        put_chunk(1, chunk1),
        CodeCollabV3SaveResponse::PutOk(_)
    ));
    let CodeCollabV3SaveResponse::Ok(committed) = h
        .rpc
        .v3_save(
            h.ctx(),
            &CodeCollabV3SaveRequest::Commit {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                save_id: save_id.clone(),
                upload_id: begun.upload_id.clone(),
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    else {
        panic!("expected commit ok");
    };
    assert_eq!(committed.digest, new_digest);
    assert_eq!(
        std::fs::read(h.repo_dir.join("multi.txt")).unwrap(),
        payload
    );

    // Abort after commit cannot roll back; returns terminal `ok`.
    let abort_after = h
        .rpc
        .v3_save(
            h.ctx(),
            &CodeCollabV3SaveRequest::Abort {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: host,
                capability_generation: 1,
                save_id: save_id.clone(),
                upload_id: begun.upload_id,
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert_eq!(abort_after, CodeCollabV3SaveResponse::Ok(committed.clone()));

    // Simulated daemon restart (new hostInstance, same data_dir SQLite ledger):
    // querying `status` with original `saveId` returns the persisted terminal `ok` receipt.
    let restarted = h.restart_rpc();
    let new_host = match restarted
        .v3_context(
            h.ctx(),
            &CodeCollabV3ContextRequest {
                session_id: "s_main".to_string(),
            },
        )
        .unwrap()
    {
        CodeCollabV3ContextResponse::Ok(ok) => ok.host_instance,
        other => panic!("expected ok, got {other:?}"),
    };
    let after_restart = restarted
        .v3_save(
            h.ctx(),
            &CodeCollabV3SaveRequest::Status {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: new_host,
                capability_generation: 1,
                save_id,
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert_eq!(after_restart, CodeCollabV3SaveResponse::Ok(committed));
    h.dp.assert_no_index_writes();
}

#[test]
fn v3_save_crash_fault_injection_temp_sync_dir_sync_and_content_matches_after_restart() {
    let h = TestHarness::new();
    let host = h.host_instance();
    let initial = b"original\n";
    let base_digest = sha256_prefixed(initial);
    std::fs::write(h.repo_dir.join("crash.txt"), initial).unwrap();

    let mut q = default_file_params("crash.txt");
    q.require_digest = Some(true);
    let CodeCollabV3QueryResponse::FileOk(opened) = h.query_file(&host, q) else {
        panic!("expected FileOk");
    };

    // 1. FailTempSync: fails before rename, target file untouched.
    h.rpc
        .runtime
        .code_collab_v3_files
        .set_fault_mode(CodeCollabV3SaveFaultMode::FailTempSync);
    let fail_temp = h
        .rpc
        .v3_save(
            h.ctx(),
            &CodeCollabV3SaveRequest::Single {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                save_id: "22222222222222222222222222222222".to_string(),
                path: "crash.txt".to_string(),
                base_version: opened.file.version.clone(),
                base_digest: base_digest.clone(),
                new_digest: sha256_prefixed(b"never-written\n"),
                raw_bytes: 14,
                format: None,
                data: BASE64_STANDARD.encode(b"never-written\n"),
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert!(matches!(fail_temp, CodeCollabV3SaveResponse::Error(_)));
    assert_eq!(
        std::fs::read(h.repo_dir.join("crash.txt")).unwrap(),
        initial
    );

    // 2. FailReceiptWriteAfterRename: rename succeeded, ledger stayed `committing`, returns `unknown`.
    // After restart, `status` proves disk bytes match target -> returns `content_matches` (NOT `ok`).
    h.rpc
        .runtime
        .code_collab_v3_files
        .set_fault_mode(CodeCollabV3SaveFaultMode::FailReceiptWriteAfterRename);
    let target_bytes = b"committed-but-receipt-lost\n";
    let target_digest = sha256_prefixed(target_bytes);
    let crash_save_id = "33333333333333333333333333333333".to_string();
    let res = h
        .rpc
        .v3_save(
            h.ctx(),
            &CodeCollabV3SaveRequest::Single {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: host,
                capability_generation: 1,
                save_id: crash_save_id.clone(),
                path: "crash.txt".to_string(),
                base_version: opened.file.version,
                base_digest,
                new_digest: target_digest.clone(),
                raw_bytes: target_bytes.len() as u64,
                format: None,
                data: BASE64_STANDARD.encode(target_bytes),
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert!(matches!(res, CodeCollabV3SaveResponse::Unknown(_)));

    let restarted = h.restart_rpc();
    let new_host = match restarted
        .v3_context(
            h.ctx(),
            &CodeCollabV3ContextRequest {
                session_id: "s_main".to_string(),
            },
        )
        .unwrap()
    {
        CodeCollabV3ContextResponse::Ok(ok) => ok.host_instance,
        other => panic!("expected ok, got {other:?}"),
    };
    let status_after_crash = restarted
        .v3_save(
            h.ctx(),
            &CodeCollabV3SaveRequest::Status {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: new_host.clone(),
                capability_generation: 1,
                save_id: crash_save_id.clone(),
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert_eq!(
        status_after_crash,
        CodeCollabV3SaveResponse::content_matches(target_digest, target_bytes.len() as u64)
    );

    // If disk changes afterwards, status returns `unknown` (never claims `content_matches` or `ok`).
    std::fs::write(h.repo_dir.join("crash.txt"), b"external-edit\n").unwrap();
    let status_after_external = restarted
        .v3_save(
            h.ctx(),
            &CodeCollabV3SaveRequest::Status {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: new_host,
                capability_generation: 1,
                save_id: crash_save_id,
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert!(matches!(
        status_after_external,
        CodeCollabV3SaveResponse::Unknown(_)
    ));
}

#[test]
fn v3_security_review_regressions_remote_denial_pure_read_fail_closed_and_concurrency() {
    use lody_app::{MachineId, ProfileId, UserId};

    let h = TestHarness::new();
    let host = h.host_instance();
    let initial = b"secret-content\n";
    let base_digest = sha256_prefixed(initial);
    std::fs::write(h.repo_dir.join("sec.txt"), initial).unwrap();

    // 1. Remote / Guest / Agent principals are denied on query(file), v3-read, and v3-save.
    let mut q = default_file_params("sec.txt");
    q.require_digest = Some(true);
    let CodeCollabV3QueryResponse::FileOk(opened) = h.query_file(&host, q) else {
        panic!("expected FileOk for LocalHost");
    };

    // 1. Unverified ConnectedMember, AgentSession, and malformed EncryptedMember are denied on
    //    query(file), v3-read, and v3-save; verified EncryptedMember is denied v3-save and cannot
    //    read LocalHost's handle; none of these unauthorized calls may purge LocalHost's handle.
    let denied_all_principals = vec![
        VerifiedPrincipal::ConnectedMember {
            profile_id: ProfileId("streams-v3:gen-1".to_string()),
            user_id: UserId("guest-1".to_string()),
        },
        VerifiedPrincipal::EncryptedMember {
            profile_id: ProfileId("p1".to_string()),
            account_id: UserId("u1".to_string()),
            execution_user_id: UserId("u1".to_string()),
            device_pubkey_hex: "not-a-valid-64-hex-pubkey".to_string(),
        },
        VerifiedPrincipal::AgentSession {
            workspace_id: h.ws.clone(),
            session_id: SessionId("s_main".to_string()),
            machine_id: MachineId("m_here".to_string()),
            account_id: None,
        },
    ];
    let verified_e2ee = VerifiedPrincipal::EncryptedMember {
        profile_id: ProfileId("p1".to_string()),
        account_id: UserId("u1".to_string()),
        execution_user_id: UserId("u1".to_string()),
        device_pubkey_hex: "00".repeat(32),
    };

    for principal in &denied_all_principals {
        let rctx = CodeCollabCallContext {
            caller: principal,
            workspace_id: &h.ws,
            owner_session_id_hint: Some("s_main"),
        };
        let q_res = h
            .rpc
            .v3_query(
                rctx,
                &CodeCollabV3QueryRequest {
                    common: CodeCollabV3CommonParams {
                        session_id: "s_main".to_string(),
                        root_id: "main".to_string(),
                        host_instance: host.clone(),
                        capability_generation: 1,
                        limit: None,
                        cursor: None,
                        if_revision: None,
                    },
                    kind: CodeCollabV3QueryKind::File(Box::new(default_file_params("sec.txt"))),
                },
                CodeCollabV3MessageBudget::LOCAL_IPC,
            )
            .unwrap();
        assert!(
            matches!(
                q_res,
                CodeCollabV3QueryResponse::Error(ref err) if err.code == CodeCollabV3ErrorCode::PermissionDenied
            ),
            "unverified principal must be denied query(file): {principal:?} -> {q_res:?}"
        );
    }

    for principal in denied_all_principals
        .iter()
        .chain(std::iter::once(&verified_e2ee))
    {
        let rctx = CodeCollabCallContext {
            caller: principal,
            workspace_id: &h.ws,
            owner_session_id_hint: Some("s_main"),
        };
        let r_res = h
            .rpc
            .v3_read(
                rctx,
                &CodeCollabV3ReadRequest {
                    session_id: "s_main".to_string(),
                    root_id: "main".to_string(),
                    host_instance: host.clone(),
                    capability_generation: 1,
                    handle: opened.file.handle.clone(),
                    offset: 0,
                    length: 8,
                    accept_encodings: None,
                },
                CodeCollabV3MessageBudget::LOCAL_IPC,
            )
            .unwrap();
        assert!(
            matches!(
                r_res,
                CodeCollabV3ReadResponse::Error(ref err) if err.code == CodeCollabV3ErrorCode::PermissionDenied
            ),
            "principal must be denied cross-principal v3-read: {principal:?} -> {r_res:?}"
        );

        let s_res = h
            .rpc
            .v3_save(
                rctx,
                &CodeCollabV3SaveRequest::Single {
                    session_id: "s_main".to_string(),
                    root_id: "main".to_string(),
                    host_instance: host.clone(),
                    capability_generation: 1,
                    save_id: "44444444444444444444444444444444".to_string(),
                    path: "sec.txt".to_string(),
                    base_version: opened.file.version.clone(),
                    base_digest: base_digest.clone(),
                    new_digest: sha256_prefixed(b"pwned\n"),
                    raw_bytes: 6,
                    format: None,
                    data: BASE64_STANDARD.encode(b"pwned\n"),
                },
                CodeCollabV3MessageBudget::LOCAL_IPC,
            )
            .unwrap();
        assert!(
            matches!(
                s_res,
                CodeCollabV3SaveResponse::Error(ref err) if err.code == CodeCollabV3ErrorCode::PermissionDenied
            ),
            "remote/non-local principal must be denied v3-save: {principal:?} -> {s_res:?}"
        );
    }

    // LocalHost's handle must remain intact after the denied remote/unverified calls above.
    let local_still_ok = h
        .rpc
        .v3_read(
            h.ctx(),
            &CodeCollabV3ReadRequest {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                handle: opened.file.handle.clone(),
                offset: 0,
                length: 8,
                accept_encodings: None,
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert!(matches!(local_still_ok, CodeCollabV3ReadResponse::Ok(_)));

    // 2. Directory symlink parent is rejected before temp-file creation or rename.
    let outside = h._temp.path().join("outside-dir");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("target.txt"), initial).unwrap();
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, h.repo_dir.join("dirlink")).unwrap();
        let sym_res = h
            .rpc
            .v3_save(
                h.ctx(),
                &CodeCollabV3SaveRequest::Single {
                    session_id: "s_main".to_string(),
                    root_id: "main".to_string(),
                    host_instance: host.clone(),
                    capability_generation: 1,
                    save_id: "55555555555555555555555555555555".to_string(),
                    path: "dirlink/target.txt".to_string(),
                    base_version: opened.file.version.clone(),
                    base_digest: base_digest.clone(),
                    new_digest: sha256_prefixed(b"escaped\n"),
                    raw_bytes: 8,
                    format: None,
                    data: BASE64_STANDARD.encode(b"escaped\n"),
                },
                CodeCollabV3MessageBudget::LOCAL_IPC,
            )
            .unwrap();
        assert!(matches!(
            sym_res,
            CodeCollabV3SaveResponse::Error(err) if err.code == CodeCollabV3ErrorCode::PermissionDenied
        ));
        assert_eq!(std::fs::read(outside.join("target.txt")).unwrap(), initial);
    }

    // 3. Immutable `unknown` state after FailDirSyncAfterRename cannot be overwritten by retry.
    h.rpc
        .runtime
        .code_collab_v3_files
        .set_fault_mode(CodeCollabV3SaveFaultMode::FailDirSyncAfterRename);
    let unk_save_id = "66666666666666666666666666666666".to_string();
    let unk_req = CodeCollabV3SaveRequest::Single {
        session_id: "s_main".to_string(),
        root_id: "main".to_string(),
        host_instance: host.clone(),
        capability_generation: 1,
        save_id: unk_save_id.clone(),
        path: "sec.txt".to_string(),
        base_version: opened.file.version.clone(),
        base_digest: base_digest.clone(),
        new_digest: sha256_prefixed(b"after-dir-sync-fail\n"),
        raw_bytes: 20,
        format: None,
        data: BASE64_STANDARD.encode(b"after-dir-sync-fail\n"),
    };
    assert!(matches!(
        h.rpc
            .v3_save(h.ctx(), &unk_req, CodeCollabV3MessageBudget::LOCAL_IPC)
            .unwrap(),
        CodeCollabV3SaveResponse::Unknown(_)
    ));
    // Clear fault mode and retry same `saveId`: must STAY `unknown`, never overwrite or confirm!
    h.rpc
        .runtime
        .code_collab_v3_files
        .set_fault_mode(CodeCollabV3SaveFaultMode::None);
    assert!(matches!(
        h.rpc
            .v3_save(h.ctx(), &unk_req, CodeCollabV3MessageBudget::LOCAL_IPC)
            .unwrap(),
        CodeCollabV3SaveResponse::Unknown(_)
    ));

    // 4. Concurrent `single` with same `saveId` and different intents: at most one writes,
    // terminal receipt is never overwritten.
    let mut q2 = default_file_params("sec.txt");
    q2.require_digest = Some(true);
    let CodeCollabV3QueryResponse::FileOk(opened2) = h.query_file(&host, q2) else {
        panic!("expected FileOk");
    };
    let cur_digest = opened2.file.digest.clone().unwrap();
    let race_save_id = "77777777777777777777777777777777".to_string();
    let req_a = CodeCollabV3SaveRequest::Single {
        session_id: "s_main".to_string(),
        root_id: "main".to_string(),
        host_instance: host.clone(),
        capability_generation: 1,
        save_id: race_save_id.clone(),
        path: "sec.txt".to_string(),
        base_version: opened2.file.version.clone(),
        base_digest: cur_digest.clone(),
        new_digest: sha256_prefixed(b"winner-a\n"),
        raw_bytes: 9,
        format: None,
        data: BASE64_STANDARD.encode(b"winner-a\n"),
    };
    let req_b = CodeCollabV3SaveRequest::Single {
        session_id: "s_main".to_string(),
        root_id: "main".to_string(),
        host_instance: host.clone(),
        capability_generation: 1,
        save_id: race_save_id.clone(),
        path: "sec.txt".to_string(),
        base_version: opened2.file.version.clone(),
        base_digest: cur_digest,
        new_digest: sha256_prefixed(b"loser-b\n"),
        raw_bytes: 8,
        format: None,
        data: BASE64_STANDARD.encode(b"loser-b\n"),
    };
    let barrier = std::sync::Barrier::new(2);
    let (res_a, res_b) = std::thread::scope(|s| {
        let t1 = s.spawn(|| {
            barrier.wait();
            h.rpc
                .v3_save(h.ctx(), &req_a, CodeCollabV3MessageBudget::LOCAL_IPC)
                .unwrap()
        });
        let t2 = s.spawn(|| {
            barrier.wait();
            h.rpc
                .v3_save(h.ctx(), &req_b, CodeCollabV3MessageBudget::LOCAL_IPC)
                .unwrap()
        });
        (t1.join().unwrap(), t2.join().unwrap())
    });
    let a_ok = matches!(res_a, CodeCollabV3SaveResponse::Ok(_));
    let b_ok = matches!(res_b, CodeCollabV3SaveResponse::Ok(_));
    assert_ne!(
        a_ok, b_ok,
        "exactly one concurrent single must succeed: a={res_a:?}, b={res_b:?}"
    );

    // 5. Pure-read `v3-context` must NOT recreate a deleted ledger file, and `v3-save` fails closed.
    let ledger_path = h.data_dir.join("code-collab-v3-save-ledger.sqlite");
    std::fs::remove_file(&ledger_path).unwrap();
    let ctx_after_del = match h
        .rpc
        .v3_context(
            h.ctx(),
            &CodeCollabV3ContextRequest {
                session_id: "s_main".to_string(),
            },
        )
        .unwrap()
    {
        CodeCollabV3ContextResponse::Ok(ok) => ok,
        other => panic!("expected ok, got {other:?}"),
    };
    assert_eq!(
        ctx_after_del.capabilities.code_collab_v3_local_files,
        Some(1)
    );
    assert_eq!(ctx_after_del.capabilities.code_collab_v3_local_save, None);
    assert!(
        !ledger_path.exists(),
        "pure-read v3-context must not create SQLite ledger file"
    );
    let fail_closed = h
        .rpc
        .v3_save(
            h.ctx(),
            &CodeCollabV3SaveRequest::Status {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: host,
                capability_generation: 1,
                save_id: race_save_id,
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap();
    assert!(matches!(
        fail_closed,
        CodeCollabV3SaveResponse::Error(err) if err.code == CodeCollabV3ErrorCode::Unavailable
    ));
}

#[test]
fn v3_remote_e2ee_and_streams_file_read_isolation_filtering_and_revocation() {
    use lody_app::{
        CodeCollabV3DataBlock, CodeCollabV3StreamsAuthKind, CodeCollabV3VerifiedStreamsCaller,
        ProfileId, UserId,
    };
    use std::io::Read as _;

    let decode_block = |blk: &CodeCollabV3DataBlock| -> Vec<u8> {
        let encoded = BASE64_STANDARD.decode(&blk.data).expect("valid base64");
        assert_eq!(encoded.len(), blk.encoded_length);
        let raw = match blk.encoding {
            CodeCollabV3BlockEncoding::Raw => encoded,
            CodeCollabV3BlockEncoding::Gzip => {
                let mut dec = flate2::read::GzDecoder::new(encoded.as_slice());
                let mut out = Vec::new();
                dec.read_to_end(&mut out).expect("valid gzip");
                out
            }
            CodeCollabV3BlockEncoding::Zstd => panic!("unexpected zstd encoding in v1"),
        };
        assert_eq!(raw.len(), blk.raw_length);
        assert_eq!(sha256_prefixed(&raw), blk.block_digest);
        raw
    };

    let h = TestHarness::new();
    let host = h.host_instance();

    // Prepare normal source file (> 128 KiB, compressible), multi-line file (> 300 KiB for cold
    // locateLine seek), sensitive files, and symlink traps.
    std::fs::create_dir_all(h.repo_dir.join("src")).unwrap();
    std::fs::create_dir_all(h.repo_dir.join(".ssh")).unwrap();
    std::fs::create_dir_all(h.repo_dir.join(".aws")).unwrap();
    std::fs::create_dir_all(h.repo_dir.join(".git")).unwrap();
    let source_body = "export const hello = 'remote-v3-read';\n".repeat(4_000); // ~156 KiB
    let source_digest = sha256_prefixed(source_body.as_bytes());
    std::fs::write(h.repo_dir.join("src/main.ts"), &source_body).unwrap();
    std::fs::write(h.repo_dir.join(".ssh/id_rsa"), "PRIVATE KEY\n").unwrap();
    std::fs::write(h.repo_dir.join(".aws/credentials"), "SECRET\n").unwrap();
    std::fs::write(h.repo_dir.join(".git/config"), "[core]\n").unwrap();

    let mut big_lines = String::new();
    for i in 1..=20_000u64 {
        big_lines.push_str(&format!("line-{i:05}-padding-padding\n"));
    }
    std::fs::write(h.repo_dir.join("src/lines.txt"), &big_lines).unwrap();

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(
            h.repo_dir.join(".ssh/id_rsa"),
            h.repo_dir.join("src/sneaky-link.txt"),
        )
        .unwrap();
        std::os::unix::fs::symlink(
            h.repo_dir.join("src/main.ts"),
            h.repo_dir.join("src/internal-link.ts"),
        )
        .unwrap();
    }

    let e2ee_dev_a = VerifiedPrincipal::EncryptedMember {
        profile_id: ProfileId("p1".to_string()),
        account_id: UserId("u_owner".to_string()),
        execution_user_id: UserId("u_owner".to_string()),
        device_pubkey_hex: "aa".repeat(32),
    };
    let e2ee_dev_b = VerifiedPrincipal::EncryptedMember {
        profile_id: ProfileId("p1".to_string()),
        account_id: UserId("u_owner".to_string()),
        execution_user_id: UserId("u_owner".to_string()),
        device_pubkey_hex: "bb".repeat(32),
    };
    let spoofed_connected = VerifiedPrincipal::ConnectedMember {
        profile_id: ProfileId("streams-v3:gen-1".to_string()),
        user_id: UserId("u_guest_a".to_string()),
    };

    let make_streams_caller = |user: &str, device: &str, auth_gen: &str, expires_at_ms: u64| {
        CodeCollabV3VerifiedStreamsCaller {
            workspace_id: h.ws.clone(),
            machine_id: "m_here".to_string(),
            session_id: "s_main".to_string(),
            owner_session_id: "s_main".to_string(),
            subject_user_id: UserId(user.to_string()),
            caller_device_id: device.to_string(),
            auth_generation: auth_gen.to_string(),
            scope: CodeCollabV3StreamsAuthKind::SessionRead,
            expires_at_ms,
        }
    };
    let guest_a_gen1 = make_streams_caller("u_guest_a", "dev_a", "gen-1", u64::MAX);
    let guest_a_gen2 = make_streams_caller("u_guest_a", "dev_a", "gen-2", u64::MAX);
    let guest_b = make_streams_caller("u_guest_b", "dev_b", "gen-b", u64::MAX);
    let guest_expired = make_streams_caller("u_guest_exp", "dev_exp", "gen-exp", 1);

    let e2ee_budget = CodeCollabV3MessageBudget::E2EE_FEATURE_RPC;
    let streams_budget = CodeCollabV3MessageBudget::plain_streams(320);

    let make_file_query =
        |host_inst: &str, params: CodeCollabV3QueryFileParams| CodeCollabV3QueryRequest {
            common: CodeCollabV3CommonParams {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: host_inst.to_string(),
                capability_generation: 1,
                limit: None,
                cursor: None,
                if_revision: None,
            },
            kind: CodeCollabV3QueryKind::File(Box::new(params)),
        };

    // 1. E2EE machineRead: query(file) with inline + gzip + requireDigest, then v3-read remaining bytes.
    let mut e2ee_q = default_file_params("src/main.ts");
    e2ee_q.require_digest = Some(true);
    e2ee_q.inline_budget_bytes = Some(48 * 1024);
    e2ee_q.accept_encodings = Some(vec![
        CodeCollabV3BlockEncoding::Raw,
        CodeCollabV3BlockEncoding::Gzip,
    ]);
    let e2ee_ctx_a = CodeCollabCallContext {
        caller: &e2ee_dev_a,
        workspace_id: &h.ws,
        owner_session_id_hint: Some("s_main"),
    };
    let e2ee_resp = h
        .rpc
        .v3_query(e2ee_ctx_a, &make_file_query(&host, e2ee_q), e2ee_budget)
        .unwrap();
    assert!(e2ee_budget.fits(&e2ee_resp));
    let CodeCollabV3QueryResponse::FileOk(e2ee_open) = e2ee_resp else {
        panic!("expected FileOk for verified E2EE machineRead");
    };
    assert_eq!(
        e2ee_open.file.digest.as_deref(),
        Some(source_digest.as_str())
    );
    let mut reconstructed = Vec::new();
    for blk in e2ee_open.inline_blocks.as_deref().unwrap_or(&[]) {
        reconstructed.extend_from_slice(&decode_block(blk));
    }
    let mut next_off = e2ee_open
        .next_offset
        .or((reconstructed.len() < source_body.len()).then_some(reconstructed.len() as u64));
    while let Some(off) = next_off {
        let read_resp = h
            .rpc
            .v3_read(
                e2ee_ctx_a,
                &CodeCollabV3ReadRequest {
                    session_id: "s_main".to_string(),
                    root_id: "main".to_string(),
                    host_instance: host.clone(),
                    capability_generation: 1,
                    handle: e2ee_open.file.handle.clone(),
                    offset: off,
                    length: (source_body.len() as u64 - off).min(262_144) as usize,
                    accept_encodings: Some(vec![
                        CodeCollabV3BlockEncoding::Raw,
                        CodeCollabV3BlockEncoding::Gzip,
                    ]),
                },
                e2ee_budget,
            )
            .unwrap();
        assert!(e2ee_budget.fits(&read_resp));
        let CodeCollabV3ReadResponse::Ok(ok) = read_resp else {
            panic!("expected Ok from E2EE v3-read, got {read_resp:?}");
        };
        for blk in &ok.blocks {
            reconstructed.extend_from_slice(&decode_block(blk));
        }
        next_off = ok.next_offset;
    }
    assert_eq!(reconstructed, source_body.as_bytes());

    // 2. Plain Streams sessionRead (Guest A & Guest B): query(file) + v3_streams_read under
    //    exact AES-GCM + base64url budget, including tight budget binary-search shrinking.
    let mut guest_q = default_file_params("src/main.ts");
    guest_q.require_digest = Some(true);
    guest_q.inline_budget_bytes = Some(32 * 1024);
    guest_q.accept_encodings = Some(vec![
        CodeCollabV3BlockEncoding::Raw,
        CodeCollabV3BlockEncoding::Gzip,
    ]);
    let guest_a_open_resp = h
        .rpc
        .v3_streams_query(
            &guest_a_gen1,
            &make_file_query(&host, guest_q.clone()),
            streams_budget,
        )
        .unwrap();
    assert!(streams_budget.fits(&guest_a_open_resp));
    let CodeCollabV3QueryResponse::FileOk(guest_a_open) = guest_a_open_resp else {
        panic!("expected FileOk for verified Streams Guest A");
    };
    let CodeCollabV3QueryResponse::FileOk(guest_b_open) = h
        .rpc
        .v3_streams_query(&guest_b, &make_file_query(&host, guest_q), streams_budget)
        .unwrap()
    else {
        panic!("expected FileOk for verified Streams Guest B");
    };

    // Tight Streams budget forces binary-search shrink on v3_streams_read while staying <= budget.
    let tight_streams_budget = CodeCollabV3MessageBudget {
        max_message_bytes: 8_192,
        envelope_overhead_bytes: 320,
        encoding: lody_app::CodeCollabV3MessageEncoding::ContentEnvelopeAesGcmBase64Url,
    };
    let tight_read = h
        .rpc
        .v3_streams_read(
            &guest_a_gen1,
            &CodeCollabV3ReadRequest {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                handle: guest_a_open.file.handle.clone(),
                offset: 0,
                length: 65_536,
                accept_encodings: Some(vec![CodeCollabV3BlockEncoding::Raw]),
            },
            tight_streams_budget,
        )
        .unwrap();
    assert!(tight_streams_budget.fits(&tight_read));
    let CodeCollabV3ReadResponse::Ok(tight_ok) = tight_read else {
        panic!("expected Ok under tight streams budget, got {tight_read:?}");
    };
    assert_eq!(tight_ok.blocks.len(), 1);
    assert!(tight_ok.blocks[0].raw_length > 0 && tight_ok.blocks[0].raw_length < 65_536);
    assert_eq!(
        tight_ok.next_offset,
        Some(tight_ok.blocks[0].raw_length as u64)
    );

    // 3. Cross-principal / cross-device / cross-plane / cross-auth_generation handle isolation.
    // E2EE device B cannot read E2EE device A's handle.
    let e2ee_ctx_b = CodeCollabCallContext {
        caller: &e2ee_dev_b,
        workspace_id: &h.ws,
        owner_session_id_hint: Some("s_main"),
    };
    let cross_device = h
        .rpc
        .v3_read(
            e2ee_ctx_b,
            &CodeCollabV3ReadRequest {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                handle: e2ee_open.file.handle.clone(),
                offset: 0,
                length: 16,
                accept_encodings: None,
            },
            e2ee_budget,
        )
        .unwrap();
    assert!(matches!(
        cross_device,
        CodeCollabV3ReadResponse::Error(err) if err.code == CodeCollabV3ErrorCode::PermissionDenied
    ));

    // Guest A gen-2 cannot read Guest A gen-1's handle; Guest B cannot read Guest A's handle;
    // Guest A cannot read E2EE's handle.
    for (caller, foreign_handle) in [
        (&guest_a_gen2, &guest_a_open.file.handle),
        (&guest_b, &guest_a_open.file.handle),
        (&guest_a_gen1, &e2ee_open.file.handle),
    ] {
        let denied = h
            .rpc
            .v3_streams_read(
                caller,
                &CodeCollabV3ReadRequest {
                    session_id: "s_main".to_string(),
                    root_id: "main".to_string(),
                    host_instance: host.clone(),
                    capability_generation: 1,
                    handle: foreign_handle.clone(),
                    offset: 0,
                    length: 16,
                    accept_encodings: None,
                },
                streams_budget,
            )
            .unwrap();
        assert!(matches!(
            denied,
            CodeCollabV3ReadResponse::Error(err) if err.code == CodeCollabV3ErrorCode::PermissionDenied
        ));
    }

    // 4. Cold locateLine seekCursor isolation across auth_generation on Streams.
    let mut locate_req = default_file_params("src/lines.txt");
    locate_req.locate_line = Some(19_000);
    let CodeCollabV3QueryResponse::LocateLineSeeking(seeking) = h
        .rpc
        .v3_streams_query(
            &guest_a_gen1,
            &make_file_query(&host, locate_req.clone()),
            streams_budget,
        )
        .unwrap()
    else {
        panic!("expected LocateLineSeeking on large file");
    };
    let mut cross_gen_seek = locate_req.clone();
    cross_gen_seek.seek_cursor = Some(seeking.seek_cursor.clone());
    let seek_denied = h
        .rpc
        .v3_streams_query(
            &guest_a_gen2,
            &make_file_query(&host, cross_gen_seek),
            streams_budget,
        )
        .unwrap();
    assert!(matches!(
        seek_denied,
        CodeCollabV3QueryResponse::Error(err) if err.code == CodeCollabV3ErrorCode::PermissionDenied
    ));

    // 5. Strict remote sensitive-path & symlink filtering (existing AND non-existing).
    for sensitive_path in [
        ".ssh/id_rsa",
        ".ssh/nonexistent",
        ".aws/credentials",
        ".git/config",
        #[cfg(unix)]
        "src/sneaky-link.txt",
        #[cfg(unix)]
        "src/internal-link.ts",
    ] {
        let mut p = default_file_params(sensitive_path);
        p.known_keys = Some(vec![sha256_prefixed(b"PRIVATE KEY\n")]);
        let e2ee_denied = h
            .rpc
            .v3_query(e2ee_ctx_a, &make_file_query(&host, p.clone()), e2ee_budget)
            .unwrap();
        let streams_denied = h
            .rpc
            .v3_streams_query(&guest_b, &make_file_query(&host, p), streams_budget)
            .unwrap();
        let expected_err = if sensitive_path == ".git/config" {
            CodeCollabV3ErrorCode::InvalidRequest
        } else {
            CodeCollabV3ErrorCode::PermissionDenied
        };
        assert!(
            matches!(
                e2ee_denied,
                CodeCollabV3QueryResponse::Error(ref e) if e.code == expected_err
            ),
            "E2EE must reject {sensitive_path}: got {e2ee_denied:?}"
        );
        assert!(
            matches!(
                streams_denied,
                CodeCollabV3QueryResponse::Error(ref e) if e.code == expected_err
            ),
            "Streams must reject {sensitive_path}: got {streams_denied:?}"
        );
    }

    // 6. Plane-scoped ContextMismatch: never leaks local capabilities.
    let e2ee_mismatch = h
        .rpc
        .v3_read(
            e2ee_ctx_a,
            &CodeCollabV3ReadRequest {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: "f".repeat(32),
                capability_generation: 1,
                handle: e2ee_open.file.handle.clone(),
                offset: 0,
                length: 16,
                accept_encodings: None,
            },
            e2ee_budget,
        )
        .unwrap();
    let CodeCollabV3ReadResponse::Error(e2ee_mm) = e2ee_mismatch else {
        panic!("expected ContextMismatch for E2EE v3-read");
    };
    assert_eq!(e2ee_mm.code, CodeCollabV3ErrorCode::ContextMismatch);
    assert_eq!(
        e2ee_mm
            .capabilities
            .as_ref()
            .and_then(|c| c.code_collab_v3_e2ee_browse),
        Some(1)
    );
    assert_eq!(
        e2ee_mm
            .capabilities
            .as_ref()
            .and_then(|c| c.code_collab_v3_local_files),
        None
    );

    let streams_mismatch = h
        .rpc
        .v3_streams_read(
            &guest_b,
            &CodeCollabV3ReadRequest {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: "f".repeat(32),
                capability_generation: 1,
                handle: guest_b_open.file.handle.clone(),
                offset: 0,
                length: 16,
                accept_encodings: None,
            },
            streams_budget,
        )
        .unwrap();
    let CodeCollabV3ReadResponse::Error(streams_mm) = streams_mismatch else {
        panic!("expected ContextMismatch for Streams v3-read");
    };
    assert_eq!(streams_mm.code, CodeCollabV3ErrorCode::ContextMismatch);
    assert_eq!(
        streams_mm
            .capabilities
            .as_ref()
            .and_then(|c| c.code_collab_v3_streams_browse),
        Some(1)
    );
    assert_eq!(
        streams_mm
            .capabilities
            .as_ref()
            .and_then(|c| c.code_collab_v3_local_files),
        None
    );

    // 7. Expired Streams caller is rejected before ContextMismatch and cannot query/read.
    let exp_res = h
        .rpc
        .v3_streams_query(
            &guest_expired,
            &make_file_query(&"f".repeat(32), default_file_params("src/main.ts")),
            streams_budget,
        )
        .unwrap();
    assert!(matches!(
        exp_res,
        CodeCollabV3QueryResponse::Error(err) if err.code == CodeCollabV3ErrorCode::PermissionDenied
    ));

    // 8. Unverified ConnectedMember cannot purge Guest B's handle; per-principal revocation purges
    //    Guest A's handle and seekCursor without affecting Guest B.
    let spoofed_ctx = CodeCollabCallContext {
        caller: &spoofed_connected,
        workspace_id: &h.ws,
        owner_session_id_hint: Some("s_main"),
    };
    let spoofed_err = h
        .rpc
        .v3_query(
            spoofed_ctx,
            &make_file_query(&host, default_file_params("src/main.ts")),
            streams_budget,
        )
        .unwrap();
    assert!(matches!(
        spoofed_err,
        CodeCollabV3QueryResponse::Error(err) if err.code == CodeCollabV3ErrorCode::PermissionDenied
    ));

    h.rpc
        .purge_v3_principal_caches(&h.ws, "s_main", &guest_a_gen1.principal_key());
    let guest_a_after_purge = h
        .rpc
        .v3_streams_read(
            &guest_a_gen1,
            &CodeCollabV3ReadRequest {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                handle: guest_a_open.file.handle.clone(),
                offset: 0,
                length: 16,
                accept_encodings: None,
            },
            streams_budget,
        )
        .unwrap();
    assert!(matches!(
        guest_a_after_purge,
        CodeCollabV3ReadResponse::Error(err) if err.code == CodeCollabV3ErrorCode::HandleExpired
    ));

    let guest_b_still_ok = h
        .rpc
        .v3_streams_read(
            &guest_b,
            &CodeCollabV3ReadRequest {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                handle: guest_b_open.file.handle.clone(),
                offset: 0,
                length: 16,
                accept_encodings: None,
            },
            streams_budget,
        )
        .unwrap();
    assert!(matches!(guest_b_still_ok, CodeCollabV3ReadResponse::Ok(_)));

    // 9. Parent-directory symlink rebind after handle issuance is rejected with PermissionDenied
    //    and evicts the handle.
    #[cfg(unix)]
    {
        std::fs::create_dir_all(h.repo_dir.join("rebind_dir")).unwrap();
        std::fs::write(h.repo_dir.join("rebind_dir/note.txt"), "safe content\n").unwrap();
        let CodeCollabV3QueryResponse::FileOk(rebind_open) = h
            .rpc
            .v3_streams_query(
                &guest_b,
                &make_file_query(&host, default_file_params("rebind_dir/note.txt")),
                streams_budget,
            )
            .unwrap()
        else {
            panic!("expected FileOk before directory symlink rebind");
        };
        std::fs::remove_dir_all(h.repo_dir.join("rebind_dir")).unwrap();
        std::os::unix::fs::symlink(h.repo_dir.join(".ssh"), h.repo_dir.join("rebind_dir")).unwrap();
        let after_rebind = h
            .rpc
            .v3_streams_read(
                &guest_b,
                &CodeCollabV3ReadRequest {
                    session_id: "s_main".to_string(),
                    root_id: "main".to_string(),
                    host_instance: host.clone(),
                    capability_generation: 1,
                    handle: rebind_open.file.handle.clone(),
                    offset: 0,
                    length: 16,
                    accept_encodings: None,
                },
                streams_budget,
            )
            .unwrap();
        assert!(matches!(
            after_rebind,
            CodeCollabV3ReadResponse::Error(err) if err.code == CodeCollabV3ErrorCode::PermissionDenied
        ));
    }

    // 10. Root rebinding invalidates handles with Stale.
    let alt_root = h._temp.path().join("alt-repo");
    std::fs::create_dir_all(alt_root.join("src")).unwrap();
    std::fs::write(alt_root.join("src/main.ts"), "different root\n").unwrap();
    h.projects.insert(
        "ws_a",
        LocalProjectRecord {
            project_id: LocalProjectId("proj-1".to_string()),
            name: "project".to_string(),
            root_path: alt_root,
            git_summary: None,
        },
    );
    let root_rebound = h
        .rpc
        .v3_streams_read(
            &guest_b,
            &CodeCollabV3ReadRequest {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: host,
                capability_generation: 1,
                handle: guest_b_open.file.handle,
                offset: 0,
                length: 16,
                accept_encodings: None,
            },
            streams_budget,
        )
        .unwrap();
    assert!(matches!(
        root_rebound,
        CodeCollabV3ReadResponse::Error(err) if err.code == CodeCollabV3ErrorCode::Stale
    ));
}

fn write_grant() -> lody_app::CodeCollabV3VerifiedStreamsCaller {
    lody_app::CodeCollabV3VerifiedStreamsCaller {
        workspace_id: WorkspaceId("ws_a".into()),
        machine_id: "m_here".into(),
        session_id: "s_main".into(),
        owner_session_id: "s_main".into(),
        subject_user_id: lody_app::UserId("owner".into()),
        caller_device_id: "paired-device".into(),
        auth_generation: "generation-one".into(),
        scope: lody_app::CodeCollabV3StreamsAuthKind::MachineWrite,
        expires_at_ms: u64::MAX,
    }
}

fn save_request(host: &str, id: &str, mut operation: serde_json::Value) -> CodeCollabV3SaveRequest {
    operation["sessionId"] = json!("s_main");
    operation["rootId"] = json!("main");
    operation["hostInstance"] = json!(host);
    operation["capabilityGeneration"] = json!(1);
    operation["saveId"] = json!(id);
    serde_json::from_value(operation).unwrap()
}

#[test]
fn v3_streams_save_scopes_each_chunk_and_receipt_to_verified_write_authority() {
    use lody_app::{CodeCollabV3StreamsAuthKind, CodeCollabV3VerifiedStreamsCaller};
    let h = TestHarness::new();
    let owner = write_grant();
    let reader = CodeCollabV3VerifiedStreamsCaller {
        scope: CodeCollabV3StreamsAuthKind::SessionRead,
        ..owner.clone()
    };
    let other = CodeCollabV3VerifiedStreamsCaller {
        auth_generation: "next".into(),
        ..owner.clone()
    };
    let budget = CodeCollabV3MessageBudget::plain_streams(600);
    let host = h.host_instance();
    let id = "deed6eea00112233445566778899aabb";
    let file = h.repo_dir.join("stream.txt");
    let initial = b"original";
    std::fs::write(&file, initial).unwrap();
    let mut params = default_file_params("stream.txt");
    params.require_digest = Some(true);
    let CodeCollabV3QueryResponse::FileOk(opened) = h
        .rpc
        .v3_streams_query(
            &reader,
            &CodeCollabV3QueryRequest {
                common: CodeCollabV3CommonParams {
                    session_id: "s_main".into(),
                    root_id: "main".into(),
                    host_instance: host.clone(),
                    capability_generation: 1,
                    limit: None,
                    cursor: None,
                    if_revision: None,
                },
                kind: CodeCollabV3QueryKind::File(Box::new(params)),
            },
            budget,
        )
        .unwrap()
    else {
        panic!("open for edit")
    };
    let payload = "abc🚀\r\n".repeat(9_000).into_bytes();
    let begin = save_request(
        &host,
        id,
        json!({
            "op":"begin", "path":"stream.txt", "baseVersion":opened.file.version,
            "baseDigest":opened.file.digest, "newDigest":sha256_prefixed(&payload),
            "rawBytes":payload.len(), "maxBlockBytes":65536
        }),
    );
    let status = save_request(&host, id, json!({"op":"status"}));
    let denied = CodeCollabV3SaveResponse::error(CodeCollabV3ErrorCode::PermissionDenied);
    let invoke = |caller: &CodeCollabV3VerifiedStreamsCaller, req: &CodeCollabV3SaveRequest| {
        h.rpc
            .v3_streams_save(caller, req, budget, &|| true)
            .unwrap()
    };
    assert!(h.rpc.v3_streams_save_ready());
    for caller in [
        reader.clone(),
        CodeCollabV3VerifiedStreamsCaller {
            expires_at_ms: 1,
            ..owner.clone()
        },
        CodeCollabV3VerifiedStreamsCaller {
            machine_id: "other".into(),
            ..owner.clone()
        },
        CodeCollabV3VerifiedStreamsCaller {
            owner_session_id: "other".into(),
            ..owner.clone()
        },
    ] {
        assert_eq!(invoke(&caller, &begin), denied);
    }
    assert_eq!(invoke(&owner, &status), CodeCollabV3SaveResponse::unknown());
    let (first, replay) = std::thread::scope(|s| {
        let first = s.spawn(|| invoke(&owner, &begin));
        let second = invoke(&owner, &begin);
        (first.join().unwrap(), second)
    });
    assert_eq!(first, replay);
    let CodeCollabV3SaveResponse::BeginOk(upload) = first else {
        panic!("expected upload")
    };
    let mut changed = begin.clone();
    if let CodeCollabV3SaveRequest::Begin {
        max_block_bytes, ..
    } = &mut changed
    {
        *max_block_bytes = 32_768;
    }
    assert_eq!(
        invoke(&owner, &changed),
        CodeCollabV3SaveResponse::error(CodeCollabV3ErrorCode::IntentMismatch)
    );
    let put = |index: usize| {
        let data = payload.chunks(upload.block_bytes).nth(index).unwrap();
        save_request(
            &host,
            id,
            json!({
                "op":"put","uploadId":upload.upload_id,"index":index,
                "data":BASE64_STANDARD.encode(data),"blockDigest":sha256_prefixed(data)
            }),
        )
    };
    let commit = save_request(
        &host,
        id,
        json!({"op":"commit","uploadId":upload.upload_id}),
    );
    let abort = save_request(&host, id, json!({"op":"abort","uploadId":upload.upload_id}));
    for req in [&put(1), &status, &commit, &abort] {
        assert_eq!(invoke(&reader, req), denied);
    }
    assert_eq!(invoke(&owner, &put(1)), CodeCollabV3SaveResponse::put_ok(1));
    assert_eq!(invoke(&other, &status), CodeCollabV3SaveResponse::unknown());
    assert_eq!(
        invoke(&other, &commit),
        CodeCollabV3SaveResponse::upload_expired()
    );
    assert_eq!(
        h.rpc
            .v3_save(h.ctx(), &status, CodeCollabV3MessageBudget::LOCAL_IPC)
            .unwrap(),
        CodeCollabV3SaveResponse::unknown()
    );
    assert_eq!(
        invoke(&owner, &commit),
        CodeCollabV3SaveResponse::error(CodeCollabV3ErrorCode::MissingBlocks)
    );
    let CodeCollabV3SaveResponse::Uploading(receipt) = invoke(&owner, &status) else {
        panic!("missing staging")
    };
    assert_eq!(
        BASE64_STANDARD.decode(receipt.received_bitmap).unwrap(),
        [2]
    );
    assert_eq!(invoke(&owner, &put(0)), CodeCollabV3SaveResponse::put_ok(0));
    assert_eq!(std::fs::read(&file).unwrap(), initial);
    let result = invoke(&owner, &commit);
    assert!(
        matches!(&result,CodeCollabV3SaveResponse::Ok(ok) if ok.digest == sha256_prefixed(&payload))
    );
    assert_eq!(std::fs::read(&file).unwrap(), payload);
    std::fs::write(&file, "edited again").unwrap();
    assert_eq!(invoke(&owner, &commit), result);
    assert_eq!(invoke(&owner, &abort), result);
    assert_eq!(invoke(&other, &status), CodeCollabV3SaveResponse::unknown());
    assert_eq!(std::fs::read(&file).unwrap(), b"edited again");
    let restarted = h.restart_rpc();
    let current_status = save_request(restarted.host_instance(), id, json!({"op":"status"}));
    assert_eq!(
        restarted
            .v3_streams_save(&owner, &current_status, budget, &|| true)
            .unwrap(),
        result
    );
    let CodeCollabV3SaveResponse::Error(mismatch) = restarted
        .v3_streams_save(&owner, &commit, budget, &|| true)
        .unwrap()
    else {
        panic!("old context must never commit")
    };
    assert_eq!(mismatch.code, CodeCollabV3ErrorCode::ContextMismatch);
    let caps = mismatch.capabilities.unwrap();
    assert_eq!(caps.code_collab_v3_local_save, None);
    assert_eq!(caps.code_collab_v3_streams_save, Some(1));
    std::fs::remove_file(h.data_dir.join("code-collab-v3-save-ledger.sqlite")).unwrap();
    assert!(!restarted.v3_streams_save_ready());
    assert_eq!(
        restarted
            .v3_streams_save(&owner, &current_status, budget, &|| true)
            .unwrap(),
        CodeCollabV3SaveResponse::error(CodeCollabV3ErrorCode::Unavailable)
    );
}

#[test]
fn v3_streams_save_protects_sensitive_paths_and_rechecks_authority_under_lock_and_after_rename() {
    let h = TestHarness::new();
    let owner = write_grant();
    let budget = CodeCollabV3MessageBudget::plain_streams(600);
    let host = h.host_instance();
    let path = h.repo_dir.join("current.txt");
    let original = b"first";
    std::fs::write(&path, original).unwrap();
    let CodeCollabV3QueryResponse::FileOk(opened) =
        h.query_file(&host, default_file_params("current.txt"))
    else {
        panic!("expected file")
    };
    let id = "cece6eea00112233445566778899aabb";
    let single = |path: &str, id: &str| {
        save_request(
            &host,
            id,
            json!({
                "op":"single","path":path,"baseVersion":opened.file.version,
                "baseDigest":sha256_prefixed(original),"newDigest":sha256_prefixed(b"second"),
                "rawBytes":6, "data":BASE64_STANDARD.encode(b"second")
            }),
        )
    };
    let invoke = |req: &CodeCollabV3SaveRequest, guard: &(dyn Fn() -> bool + Sync)| {
        h.rpc.v3_streams_save(&owner, req, budget, guard).unwrap()
    };
    let denied = CodeCollabV3SaveResponse::error(CodeCollabV3ErrorCode::PermissionDenied);
    std::fs::create_dir(h.repo_dir.join(".ssh")).unwrap();
    std::fs::write(h.repo_dir.join(".ssh/existing"), b"private").unwrap();
    for target in [
        ".ssh/existing",
        ".SSH/nonexistent",
        "code-collab-v3-save-ledger.sqlite",
        "sub/.lody-v3-save-abc",
    ] {
        assert_eq!(invoke(&single(target, id), &|| true), denied);
    }
    let write = single("current.txt", id);
    // Real filesystem signals locate withdrawal immediately before and after replacement.
    let before_rename = || {
        !std::fs::read_dir(&h.repo_dir).unwrap().any(|entry| {
            entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".lody-v3-save-")
        })
    };
    assert_eq!(invoke(&write, &before_rename), denied);
    assert_eq!(std::fs::read(&path).unwrap(), original);
    assert!(before_rename());
    let after_rename = || std::fs::read(&path).unwrap() == original;
    assert_eq!(invoke(&write, &after_rename), denied);
    assert_eq!(std::fs::read(&path).unwrap(), b"second");
    let status = save_request(&host, id, json!({"op":"status"}));
    assert!(matches!(
        invoke(&status, &|| true),
        CodeCollabV3SaveResponse::Ok(_)
    ));

    let conflict = single("current.txt", "bbbb6eea00112233445566778899aabb");
    let CodeCollabV3SaveResponse::Conflict(response) = invoke(&conflict, &|| true) else {
        panic!("expected conflict")
    };
    let handle = response.disk_ref.unwrap().handle;
    let req = CodeCollabV3ReadRequest {
        session_id: "s_main".into(),
        root_id: "main".into(),
        host_instance: host,
        capability_generation: 1,
        handle,
        offset: 0,
        length: 6,
        accept_encodings: None,
    };
    let mut reader = owner.clone();
    reader.scope = lody_app::CodeCollabV3StreamsAuthKind::SessionRead;
    let CodeCollabV3ReadResponse::Ok(read) = h.rpc.v3_streams_read(&reader, &req, budget).unwrap()
    else {
        panic!("read conflict reference")
    };
    assert_eq!(
        BASE64_STANDARD.decode(&read.blocks[0].data).unwrap(),
        b"second"
    );
    h.dp.metas
        .lock()
        .get_mut(&("ws_a".into(), "s_main".into()))
        .unwrap()
        .insert("isArchived".into(), json!(true));
    assert_eq!(invoke(&status, &|| true), denied);
}

#[test]
fn v3_chunked_large_binary_handles_entitlement_and_100_mib_ceiling() {
    use lody_ports::{
        BackendNetworkPolicy, BackendPort, CapabilitySet, ControlPlanePort, EntitlementPort,
        EntitlementStatus, PlatformCapability, ProfileId, ProjectStorePort,
        WellKnownDiscoveryDocument,
    };
    use std::io::{Seek, SeekFrom, Write};
    use std::sync::atomic::{AtomicBool, Ordering};

    struct StaticEntitlement(Arc<AtomicBool>);
    impl EntitlementPort for StaticEntitlement {
        fn workspace_entitlement(&self, _: &WorkspaceId) -> PortResult<EntitlementStatus> {
            Ok(EntitlementStatus::Active)
        }
        fn allows_large_file_download(&self, _: &WorkspaceId) -> PortResult<bool> {
            Ok(self.0.load(Ordering::SeqCst))
        }
    }
    struct StaticBackend {
        profile: lody_ports::BackendProfile,
        control: crate::test_support::NoopControlPlane,
        entitlement: StaticEntitlement,
    }
    impl BackendPort for StaticBackend {
        fn profile(&self) -> &lody_ports::BackendProfile {
            &self.profile
        }
        fn control_plane(&self) -> &dyn ControlPlanePort {
            &self.control
        }
        fn entitlement(&self) -> Option<&dyn EntitlementPort> {
            Some(&self.entitlement)
        }
    }

    let paid = Arc::new(AtomicBool::new(false));
    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    let decoy_home = temp.path().join("decoy-home");
    std::fs::create_dir_all(&decoy_home).unwrap();
    let repo_dir = temp.path().join("project");
    std::fs::create_dir_all(&repo_dir).unwrap();

    let projects = Arc::new(ScopedMemoryProjects::new());
    projects.insert(
        "ws_a",
        LocalProjectRecord {
            project_id: lody_app::LocalProjectId("proj-1".to_string()),
            name: "project".to_string(),
            root_path: repo_dir.clone(),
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
                json!({ "kind": "local", "localProjectId": "proj-1", "useWorktree": false }),
            ),
        ]),
    );

    let backend: Arc<dyn BackendPort> = Arc::new(StaticBackend {
        profile: lody_ports::BackendProfile {
            profile_id: ProfileId("test".into()),
            server_origin: "https://example.invalid".into(),
            discovery: WellKnownDiscoveryDocument {
                schema_version: 1,
                instance_id: "test".into(),
                control_api_url: "https://example.invalid".into(),
                auth_issuer_url: "https://example.invalid".into(),
                site_origin: None,
                auth_methods: vec![],
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: CapabilitySet::new([PlatformCapability::Billing]),
            },
            network: BackendNetworkPolicy::default(),
        },
        control: crate::test_support::NoopControlPlane,
        entitlement: StaticEntitlement(Arc::clone(&paid)),
    });
    let repos_root = data_dir.join("repos");
    let store = lody_worktree::LocalTurnDiffStore::new(&data_dir);
    let mut deps = crate::test_support::noop_deps(lody_app::MachineId("m_here".to_string()));
    deps.default_cwd = decoy_home.clone();
    deps.projects = Arc::clone(&projects) as Arc<dyn ProjectStorePort>;
    deps.diff_store = Arc::new(store);
    deps.worktree = Arc::new(lody_worktree::GitWorktreeManager::new(repos_root));
    deps.backend = Some(backend);
    let runtime =
        crate::DaemonRuntime::with_settling_timeout(deps, std::time::Duration::from_millis(50))
            .with_data_dir(data_dir)
            .with_data_plane(dp);
    let rpc = RuntimeCodeCollabRpc::new(runtime);
    let ws = WorkspaceId("ws_a".to_string());
    let local_caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(42),
        account_id: None,
    };
    let local_ctx = CodeCollabCallContext {
        caller: &local_caller,
        workspace_id: &ws,
        owner_session_id_hint: Some("s_main"),
    };
    let host = match rpc
        .v3_context(
            local_ctx,
            &CodeCollabV3ContextRequest {
                session_id: "s_main".to_string(),
            },
        )
        .unwrap()
    {
        CodeCollabV3ContextResponse::Ok(ok) => ok.host_instance,
        other => panic!("expected ok context, got {other:?}"),
    };

    // 6 MiB binary file (> 5 MiB preview limit, <= 100 MiB chunked limit) + 100 MiB + 1 oversized file + sensitive .npmrc.
    let six_mib_len = 6 * 1024 * 1024u64;
    {
        let mut f = std::fs::File::create(repo_dir.join("movie.mp4")).unwrap();
        f.write_all(b"\x00\x00\x00\x18ftypisom").unwrap();
        f.seek(SeekFrom::Start(six_mib_len - 8)).unwrap();
        f.write_all(b"TAIL_MP4").unwrap();
    }
    {
        let f = std::fs::File::create(repo_dir.join("over100m.bin")).unwrap();
        f.set_len(lody_app::CODE_COLLAB_V3_MAX_FILE_READ_BYTES + 1)
            .unwrap();
    }
    {
        let f = std::fs::File::create(repo_dir.join(".npmrc")).unwrap();
        f.set_len(six_mib_len).unwrap();
    }

    let make_q = |path: &str, require_digest: Option<bool>| CodeCollabV3QueryRequest {
        common: CodeCollabV3CommonParams {
            session_id: "s_main".to_string(),
            root_id: "main".to_string(),
            host_instance: host.clone(),
            capability_generation: 1,
            limit: None,
            cursor: None,
            if_revision: None,
        },
        kind: CodeCollabV3QueryKind::File(Box::new(CodeCollabV3QueryFileParams {
            require_digest,
            ..default_file_params(path)
        })),
    };

    // Local preview (requireDigest omitted or true) still rejects > 5 MiB binary with TooLarge.
    for flag in [None, Some(true)] {
        assert!(matches!(
            rpc.v3_query(local_ctx, &make_q("movie.mp4", flag), CodeCollabV3MessageBudget::LOCAL_IPC).unwrap(),
            CodeCollabV3QueryResponse::Error(err) if err.code == CodeCollabV3ErrorCode::TooLarge
        ));
    }

    // Local chunked read (requireDigest: false) issues handle without full digest, even when unpaid.
    let CodeCollabV3QueryResponse::FileOk(local_ok) = rpc
        .v3_query(
            local_ctx,
            &make_q("movie.mp4", Some(false)),
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    else {
        panic!("expected FileOk for local 6 MiB chunked read");
    };
    assert_eq!(local_ok.file.kind, CodeCollabV3FileKind::Binary);
    assert_eq!(local_ok.file.raw_bytes, six_mib_len);
    assert!(local_ok.file.digest.is_none());

    let CodeCollabV3ReadResponse::Ok(tail_read) = rpc
        .v3_read(
            local_ctx,
            &CodeCollabV3ReadRequest {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                handle: local_ok.file.handle,
                offset: six_mib_len - 8,
                length: 8,
                accept_encodings: None,
            },
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap()
    else {
        panic!("expected tail read ok");
    };
    assert_eq!(
        BASE64_STANDARD.decode(&tail_read.blocks[0].data).unwrap(),
        b"TAIL_MP4"
    );

    // > 100 MiB is rejected locally even with requireDigest: false.
    assert!(matches!(
        rpc.v3_query(
            local_ctx,
            &make_q("over100m.bin", Some(false)),
            CodeCollabV3MessageBudget::LOCAL_IPC,
        )
        .unwrap(),
        CodeCollabV3QueryResponse::Error(err) if err.code == CodeCollabV3ErrorCode::TooLarge
    ));

    // Remote Streams caller: unpaid workspace fails closed with TooLarge.
    let streams_caller = lody_app::CodeCollabV3VerifiedStreamsCaller {
        scope: lody_app::CodeCollabV3StreamsAuthKind::SessionRead,
        workspace_id: ws.clone(),
        machine_id: "m_here".to_string(),
        session_id: "s_main".to_string(),
        owner_session_id: "s_main".to_string(),
        subject_user_id: lody_app::UserId("user_1".to_string()),
        caller_device_id: "dev_1".to_string(),
        auth_generation: "gen_1".to_string(),
        expires_at_ms: u64::MAX,
    };
    let streams_budget = CodeCollabV3MessageBudget::plain_streams(320);
    assert!(matches!(
        rpc.v3_streams_query(&streams_caller, &make_q("movie.mp4", Some(false)), streams_budget)
            .unwrap(),
        CodeCollabV3QueryResponse::Error(err) if err.code == CodeCollabV3ErrorCode::TooLarge
    ));

    // Paid remote workspace allows 6 MiB chunked handle + v3_streams_read, rejects > 100 MiB and .npmrc.
    paid.store(true, Ordering::SeqCst);
    let CodeCollabV3QueryResponse::FileOk(remote_ok) = rpc
        .v3_streams_query(
            &streams_caller,
            &make_q("movie.mp4", Some(false)),
            streams_budget,
        )
        .unwrap()
    else {
        panic!("expected FileOk for paid remote 6 MiB chunked read");
    };
    assert_eq!(remote_ok.file.raw_bytes, six_mib_len);
    assert!(remote_ok.file.digest.is_none());
    let CodeCollabV3ReadResponse::Ok(remote_head) = rpc
        .v3_streams_read(
            &streams_caller,
            &CodeCollabV3ReadRequest {
                session_id: "s_main".to_string(),
                root_id: "main".to_string(),
                host_instance: host.clone(),
                capability_generation: 1,
                handle: remote_ok.file.handle,
                offset: 0,
                length: 12,
                accept_encodings: None,
            },
            streams_budget,
        )
        .unwrap()
    else {
        panic!("expected remote streams v3-read ok");
    };
    assert_eq!(
        BASE64_STANDARD.decode(&remote_head.blocks[0].data).unwrap(),
        b"\x00\x00\x00\x18ftypisom"
    );

    assert!(matches!(
        rpc.v3_streams_query(&streams_caller, &make_q("over100m.bin", Some(false)), streams_budget)
            .unwrap(),
        CodeCollabV3QueryResponse::Error(err) if err.code == CodeCollabV3ErrorCode::TooLarge
    ));
    assert!(matches!(
        rpc.v3_streams_query(&streams_caller, &make_q(".npmrc", Some(false)), streams_budget)
            .unwrap(),
        CodeCollabV3QueryResponse::Error(err) if err.code == CodeCollabV3ErrorCode::PermissionDenied
    ));
}
