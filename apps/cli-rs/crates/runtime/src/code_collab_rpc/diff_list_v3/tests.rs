use lody_ports::{CodeCollabCallContext, VerifiedPrincipal};
struct TestHost {
    host_instance: String,
    budget: CodeCollabV3MessageBudget,
}

impl RuntimeCodeCollabRpc {
    fn diff_v3(
        &self,
        ctx: CodeCollabCallContext<'_>,
        host: &TestHost,
        req: &CodeCollabV3DiffRequest,
    ) -> PortResult<CodeCollabV3DiffResponse> {
        let mut req = req.clone();
        if req.host_instance == host.host_instance {
            req.host_instance = self.host_instance().to_owned();
        }
        self.v3_diff(ctx, &req, host.budget)
    }
}

use super::super::tests::{
    ScopedMemoryProjects, TestDataPlane, build_code_collab_test_runtime_with, meta_map,
};
use super::*;
use lody_app::{
    CODE_COLLAB_V3_MAX_MESSAGE_BYTES, CodeCollabEncodedTextPayload, CodeCollabRefreshTextResponse,
    CodeCollabRpcPort, CodeCollabRpcResult, CodeCollabSaveTextResponse, CodeCollabTextFormat,
    CodeCollabV3ErrorResponse, LocalProjectRecord, ProfileId, UserId, parse_v3_diff_request,
};
use lody_ports::{
    BranchListPage, BranchListQuery, CheckoutBranchOutcome, CodeCollabChangeSet,
    CodeCollabCheckPathsOk, CodeCollabFileIndexSnapshot, CodeCollabFileRead,
    CodeCollabInitDirectoryOk, CodeCollabListDirOk, CodeCollabOpenTextOk, CodeCollabV3GitBase,
    CodeCollabV3GitChangeList, DiffCaptureScope, DiffFileEntry, LocalProjectGitSummary,
    LocalProjectId, TurnDiffSummary, TurnFileTexts, VirtualClock, WorktreeLease, WorktreePort,
};
use lody_worktree::code_collab::LocalCodeCollabFiles;
use lody_worktree::{GitWorktreeManager, LocalTurnDiffStore};
use serde_json::{Value, json};
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;

const HOST_A: &str = "0123456789abcdef0123456789abcdef";
const HOST_B: &str = "fedcba9876543210fedcba9876543210";
const HOST_C: &str = "11111111111111111111111111111111";
const HOST_D: &str = "22222222222222222222222222222222";
const HOST_E: &str = "33333333333333333333333333333333";
const HOST_F: &str = "44444444444444444444444444444444";

fn host_ctx(host_instance: &str, max_message_bytes: Option<usize>) -> TestHost {
    TestHost {
        host_instance: host_instance.to_string(),
        budget: match max_message_bytes {
            Some(bytes) => CodeCollabV3MessageBudget {
                max_message_bytes: bytes,
                envelope_overhead_bytes: 0,
                encoding: lody_app::CodeCollabV3MessageEncoding::PlainJson,
            },
            None => CodeCollabV3MessageBudget::LOCAL_IPC,
        },
    }
}

fn base_req(
    session_id: &str,
    root_id: &str,
    source: CodeCollabV3DiffSource,
) -> CodeCollabV3DiffRequest {
    base_req_for(HOST_A, session_id, root_id, source)
}

fn base_req_for(
    host_instance: &str,
    session_id: &str,
    root_id: &str,
    source: CodeCollabV3DiffSource,
) -> CodeCollabV3DiffRequest {
    CodeCollabV3DiffRequest {
        session_id: session_id.to_string(),
        root_id: root_id.to_string(),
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

fn local_ctx<'a>(
    caller: &'a VerifiedPrincipal,
    ws: &'a WorkspaceId,
    hint: &'a str,
) -> CodeCollabCallContext<'a> {
    CodeCollabCallContext {
        caller,
        workspace_id: ws,
        owner_session_id_hint: Some(hint),
    }
}

fn setup_simple_repo_rpc(
    ws_id: &str,
    repo_dir: PathBuf,
    data_dir: &Path,
    home_dir: &Path,
    turn_store: Arc<dyn DiffStorePort>,
    worktree: Arc<dyn WorktreePort>,
    clock: Arc<VirtualClock>,
) -> RuntimeCodeCollabRpc {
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
    let rt = build_code_collab_test_runtime_with(
        data_dir.to_path_buf(),
        home_dir.to_path_buf(),
        projects,
        dp,
        turn_store,
        worktree,
        clock as Arc<dyn lody_ports::ClockPort>,
    );
    RuntimeCodeCollabRpc::new(rt)
}

fn init_git_repo(root: &Path) {
    fs::create_dir_all(root).unwrap();
    git(root, &["init", "-q"]);
    git(root, &["config", "user.email", "t@example.com"]);
    git(root, &["config", "user.name", "T"]);
}

/// Wraps `LocalCodeCollabFiles` to prove paging only hydrates the requested slice,
/// concurrent calls coalesce, and full-file reads are never invoked.
struct SliceCountingWorktree {
    inner: GitWorktreeManager,
    files: SliceCountingFiles,
}

struct SliceCountingFiles {
    hydrated_items: Arc<AtomicUsize>,
    list_calls: Arc<AtomicUsize>,
    on_list_hook: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl SliceCountingFiles {
    fn new() -> Self {
        Self {
            hydrated_items: Arc::new(AtomicUsize::new(0)),
            list_calls: Arc::new(AtomicUsize::new(0)),
            on_list_hook: None,
        }
    }
}

impl CodeCollabFilesPort for SliceCountingFiles {
    fn refresh_text(
        &self,
        r: &Path,
        p: &str,
        d: &str,
    ) -> CodeCollabRpcResult<CodeCollabRefreshTextResponse> {
        LocalCodeCollabFiles.refresh_text(r, p, d)
    }
    fn save_text(
        &self,
        r: &Path,
        p: &str,
        b: &str,
        t: &CodeCollabEncodedTextPayload,
        f: Option<&CodeCollabTextFormat>,
    ) -> CodeCollabRpcResult<CodeCollabSaveTextResponse> {
        LocalCodeCollabFiles.save_text(r, p, b, t, f)
    }
    fn init_directory(&self, r: &Path, p: &str) -> CodeCollabRpcResult<CodeCollabInitDirectoryOk> {
        LocalCodeCollabFiles.init_directory(r, p)
    }
    fn check_paths(&self, r: &Path, p: &[String]) -> CodeCollabRpcResult<CodeCollabCheckPathsOk> {
        LocalCodeCollabFiles.check_paths(r, p)
    }
    fn resolve_file_path(&self, r: &Path, p: &str) -> CodeCollabRpcResult<String> {
        LocalCodeCollabFiles.resolve_file_path(r, p)
    }
    fn resolve_diff_base(
        &self,
        r: &Path,
        s: CodeCollabAllChangesScope,
    ) -> Result<String, CodeCollabDiffUnavailableReason> {
        LocalCodeCollabFiles.resolve_diff_base(r, s)
    }
    fn list_changes(
        &self,
        r: &Path,
        s: CodeCollabAllChangesScope,
    ) -> Result<CodeCollabChangeSet, CodeCollabDiffUnavailableReason> {
        LocalCodeCollabFiles.list_changes(r, s)
    }
    fn read_git_base_file(
        &self,
        _: &Path,
        _: &str,
        _: &str,
        _: usize,
    ) -> CodeCollabRpcResult<CodeCollabFileRead> {
        panic!("v3 diff list must never call full read_git_base_file")
    }
    fn read_git_object(&self, _: &Path, _: &str) -> CodeCollabRpcResult<Vec<u8>> {
        panic!("v3 diff list must never call full read_git_object")
    }
    fn read_disk_file(
        &self,
        _: &Path,
        _: &str,
        _: usize,
    ) -> CodeCollabRpcResult<CodeCollabFileRead> {
        panic!("v3 diff list must never call full read_disk_file")
    }
    fn read_disk_range(
        &self,
        _: &Path,
        _: &str,
        _: usize,
        _: usize,
        _: usize,
    ) -> CodeCollabRpcResult<Vec<u8>> {
        panic!("v3 diff list must never call read_disk_range")
    }
    fn gzip_base64(&self, b: &[u8]) -> CodeCollabRpcResult<String> {
        LocalCodeCollabFiles.gzip_base64(b)
    }
    fn resolve_v3_diff_base(
        &self,
        root: &Path,
        scope: CodeCollabAllChangesScope,
        base_branch: Option<&str>,
    ) -> Result<CodeCollabV3GitBase, CodeCollabDiffUnavailableReason> {
        LocalCodeCollabFiles.resolve_v3_diff_base(root, scope, base_branch)
    }
    fn list_v3_git_changes(
        &self,
        root: &Path,
        base: &str,
        head: &str,
        max_entries: usize,
    ) -> Result<CodeCollabV3GitChangeList, CodeCollabV3GitDiffError> {
        self.list_calls.fetch_add(1, Ordering::Relaxed);
        if let Some(hook) = &self.on_list_hook {
            hook();
        }
        LocalCodeCollabFiles.list_v3_git_changes(root, base, head, max_entries)
    }
    fn hydrate_v3_git_diff_entries(
        &self,
        root: &Path,
        base: &str,
        items: &[CodeCollabV3GitChangeCandidate],
        max_raw_bytes: usize,
    ) -> CodeCollabRpcResult<Vec<CodeCollabV3DiffEntry>> {
        self.hydrated_items
            .fetch_add(items.len(), Ordering::Relaxed);
        LocalCodeCollabFiles.hydrate_v3_git_diff_entries(root, base, items, max_raw_bytes)
    }
    fn probe_v3_non_git_diff_entries(
        &self,
        root: &Path,
        items: &[NonGitCurrentDiffDescriptor],
        max_raw_bytes: usize,
    ) -> CodeCollabRpcResult<Vec<CodeCollabV3DiffEntry>> {
        self.hydrated_items
            .fetch_add(items.len(), Ordering::Relaxed);
        LocalCodeCollabFiles.probe_v3_non_git_diff_entries(root, items, max_raw_bytes)
    }
}

impl WorktreePort for SliceCountingWorktree {
    fn supports_git_worktree(&self) -> bool {
        self.inner.supports_git_worktree()
    }
    fn resolve_session_worktree_path(
        &self,
        id: &str,
        sid: &SessionId,
    ) -> PortResult<std::path::PathBuf> {
        self.inner.resolve_session_worktree_path(id, sid)
    }
    fn prepare_project_root(
        &self,
        r: &Path,
    ) -> PortResult<(LocalProjectId, String, std::path::PathBuf)> {
        self.inner.prepare_project_root(r)
    }
    fn inspect_git_summary(&self, r: &Path) -> LocalProjectGitSummary {
        self.inner.inspect_git_summary(r)
    }
    fn list_branches(&self, r: &Path, q: &BranchListQuery) -> PortResult<BranchListPage> {
        self.inner.list_branches(r, q)
    }
    fn checkout_branch(&self, r: &Path, b: &str) -> CheckoutBranchOutcome {
        self.inner.checkout_branch(r, b)
    }
    fn acquire_worktree(
        &self,
        p: &LocalProjectId,
        r: &Path,
        s: &SessionId,
        b: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        self.inner.acquire_worktree(p, r, s, b)
    }
    fn release_worktree(&self, l: &WorktreeLease) -> PortResult<()> {
        self.inner.release_worktree(l)
    }
    fn code_collab_get_file_index(
        &self,
        r: &Path,
        o: &str,
        u: u64,
    ) -> CodeCollabRpcResult<CodeCollabFileIndexSnapshot> {
        self.inner.code_collab_get_file_index(r, o, u)
    }
    fn code_collab_list_dir(
        &self,
        r: &Path,
        p: &str,
        l: Option<usize>,
        c: Option<&str>,
    ) -> CodeCollabRpcResult<CodeCollabListDirOk> {
        self.inner.code_collab_list_dir(r, p, l, c)
    }
    fn code_collab_search_files(
        &self,
        r: &Path,
        q: &str,
        l: Option<usize>,
    ) -> CodeCollabRpcResult<lody_app::CodeCollabSearchFilesOk> {
        self.inner.code_collab_search_files(r, q, l)
    }
    fn code_collab_open_text(
        &self,
        r: &Path,
        p: &str,
    ) -> CodeCollabRpcResult<CodeCollabOpenTextOk> {
        self.inner.code_collab_open_text(r, p)
    }
    fn code_collab_files(&self) -> Option<&dyn CodeCollabFilesPort> {
        Some(&self.files)
    }
}

struct MetadataOnlyTurnStore {
    files: Mutex<Option<Vec<TurnDiffFileDescriptor>>>,
    list_calls: AtomicUsize,
    exists_calls: AtomicUsize,
}

impl MetadataOnlyTurnStore {
    fn new(files: Vec<TurnDiffFileDescriptor>) -> Self {
        Self {
            files: Mutex::new(Some(files)),
            list_calls: AtomicUsize::new(0),
            exists_calls: AtomicUsize::new(0),
        }
    }
}

impl DiffStorePort for MetadataOnlyTurnStore {
    fn read_turn_file_texts(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &TurnId,
        _: &str,
        _: i64,
        _: usize,
    ) -> PortResult<TurnFileTexts> {
        panic!("v3 diff list must never call read_turn_file_texts")
    }
    fn turn_exists(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        tid: &TurnId,
        _: i64,
    ) -> PortResult<bool> {
        self.exists_calls.fetch_add(1, Ordering::Relaxed);
        Ok(tid.0 == "t_live" && self.files.lock().is_some())
    }
    fn list_turn_file_descriptors(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        tid: &TurnId,
        _: i64,
    ) -> PortResult<Option<lody_ports::DiffDescriptorList<TurnDiffFileDescriptor>>> {
        self.list_calls.fetch_add(1, Ordering::Relaxed);
        if tid.0 == "t_live" {
            Ok(self
                .files
                .lock()
                .clone()
                .map(|entries| lody_ports::DiffDescriptorList {
                    entries,
                    truncated: false,
                }))
        } else {
            Ok(None)
        }
    }
    fn capture_turn_snapshot(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &TurnId,
        _: &Path,
        _: &DiffCaptureScope,
        _: i64,
    ) -> PortResult<TurnDiffSummary> {
        unreachable!()
    }
    fn read_turn_diff(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &TurnId,
        _: i64,
    ) -> PortResult<Option<TurnDiffSummary>> {
        Ok(Some(TurnDiffSummary {
            session_id: SessionId("s".into()),
            turn_id: TurnId("t".into()),
            files: vec![DiffFileEntry {
                relative_path: "unused".into(),
                status: "modified".into(),
                additions: 1,
                deletions: 0,
            }],
        }))
    }
}

#[test]
fn wire_schema_and_validation_reject_invalid_v3_requests_with_strict_error_shape() {
    let base = json!({
        "sessionId": "s1",
        "rootId": "main",
        "hostInstance": HOST_A,
        "capabilityGeneration": 1,
        "source": { "kind": "current" }
    });
    let patch = |mutate: &dyn Fn(&mut Value)| {
        let mut v = base.clone();
        mutate(&mut v);
        v
    };
    let invalid_payloads = [
        patch(&|v| {
            v.as_object_mut().unwrap().remove("rootId");
        }),
        patch(&|v| {
            v["extra"] = json!(true);
        }),
        patch(&|v| {
            v["source"] = json!({ "kind": "current", "scope": "branch", "extra": 1 });
        }),
        patch(&|v| {
            v["limit"] = Value::Null;
        }),
        patch(&|v| {
            v["hostInstance"] = json!("0123456789ABCDEF0123456789ABCDEF");
        }),
        patch(&|v| {
            v["capabilityGeneration"] = json!(0);
        }),
        patch(&|v| {
            v["limit"] = json!(129);
        }),
        patch(&|v| {
            v["cursor"] = json!("abc:1");
            v["ifRevision"] = json!("rev_1");
        }),
        patch(&|v| {
            v["rootId"] = json!("member:__proto__");
        }),
        patch(&|v| {
            v["source"] = json!({ "kind": "turn", "turnId": "   " });
        }),
    ];
    for payload in invalid_payloads {
        let err = *parse_v3_diff_request(&payload).unwrap_err();
        assert_eq!(
            err,
            CodeCollabV3DiffResponse::Error(CodeCollabV3ErrorResponse::new(
                CodeCollabV3ErrorCode::InvalidRequest,
            ))
        );
        let err_json = serde_json::to_value(&err).unwrap();
        assert_eq!(
            err_json,
            json!({ "status": "error", "code": "invalid_request" })
        );
        assert!(err_json.get("message").is_none());
    }

    let resp = CodeCollabV3DiffResponse::Ok(CodeCollabV3DiffPage {
        status: CodeCollabV3OkStatus::Ok,
        revision: "rev_1".to_string(),
        comparison_id: "cmp_1".to_string(),
        base: Some("abc".to_string()),
        entries: vec![CodeCollabV3EntryOrTooLarge::TooLarge(
            CodeCollabV3ItemTooLarge::new("d:0:1234"),
        )],
        next_cursor: None,
        coverage: CodeCollabV3Coverage::Limited,
        limited_reason: Some("item_too_large".to_string()),
        consistency: CodeCollabV3Consistency::Snapshot,
        focus_detail: None,
    });
    let json_val = serde_json::to_value(&resp).unwrap();
    assert_eq!(json_val["status"], "ok");
    assert!(json_val.get("nextCursor").is_some_and(Value::is_null));
    assert_eq!(json_val["entries"][0]["error"], "item_too_large");
    assert_eq!(json_val["entries"][0]["itemId"], "d:0:1234");
}

#[test]
fn authorization_precedes_context_mismatch_and_enforces_member_root_isolation() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let main_dir = tmp.path().join("main-repo");
    let docs_dir = tmp.path().join("docs-repo");
    let outside_dir = tmp.path().join("outside");
    init_git_repo(&main_dir);
    init_git_repo(&docs_dir);
    fs::create_dir_all(&outside_dir).unwrap();
    fs::write(main_dir.join("m.txt"), "m\n").unwrap();
    git(&main_dir, &["add", "."]);
    git(&main_dir, &["commit", "-qm", "init"]);
    fs::write(docs_dir.join("d.txt"), "d1\n").unwrap();
    git(&docs_dir, &["add", "."]);
    git(&docs_dir, &["commit", "-qm", "init"]);
    fs::write(docs_dir.join("d.txt"), "d2\n").unwrap();

    let projects = Arc::new(ScopedMemoryProjects::new());
    projects.insert(
        "ws_a",
        LocalProjectRecord {
            project_id: LocalProjectId("p_main".to_string()),
            name: "main".to_string(),
            root_path: main_dir.clone(),
            git_summary: None,
        },
    );
    projects.insert(
        "ws_a",
        LocalProjectRecord {
            project_id: LocalProjectId("p_docs".to_string()),
            name: "docs".to_string(),
            root_path: docs_dir.clone(),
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
                    json!({ "kind": "local", "localProjectId": "p_main", "useWorktree": false }),
                ),
                (
                    "projectRun",
                    json!({
                        "id": "run1",
                        "members": {
                            "docs": {
                                "access": "additional",
                                "path": "docs",
                                "base": "HEAD",
                                "src": { "kind": "local", "machineId": "m_here", "localProjectId": "p_docs" },
                                "placement": { "kind": "root", "dir": "docs" }
                            },
                            "escape": {
                                "access": "worktree",
                                "path": "../outside",
                                "base": "HEAD"
                            }
                        }
                    }),
                ),
            ]),
        );
    dp.metas.lock().insert(
        ("ws_a".to_string(), "s_child".to_string()),
        meta_map(vec![
            ("machineId", json!("m_here")),
            ("parentSessionId", json!("s_main")),
        ]),
    );
    dp.metas.lock().insert(
        ("ws_a".to_string(), "s_arch".to_string()),
        meta_map(vec![
            ("machineId", json!("m_here")),
            ("isArchived", json!(true)),
        ]),
    );

    let clock = Arc::new(VirtualClock::default());
    let rt = build_code_collab_test_runtime_with(
        data_dir.clone(),
        tmp.path().join("home"),
        projects,
        dp,
        Arc::new(LocalTurnDiffStore::new(&data_dir)),
        Arc::new(GitWorktreeManager::new(data_dir.join("repos"))),
        clock,
    );
    let rpc = RuntimeCodeCollabRpc::new(rt);
    let ws = WorkspaceId("ws_a".to_string());
    let local = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let host = host_ctx(HOST_A, None);

    // Remote principal with mismatched hostInstance MUST get permission_denied, NOT context_mismatch.
    let remote = VerifiedPrincipal::ConnectedMember {
        profile_id: ProfileId("p".into()),
        user_id: UserId("u".into()),
    };
    let mut mismatch_req = base_req(
        "s_main",
        "main",
        CodeCollabV3DiffSource::Current { scope: None },
    );
    mismatch_req.host_instance = HOST_B.to_string();
    let resp = rpc
        .diff_v3(
            CodeCollabCallContext {
                caller: &remote,
                workspace_id: &ws,
                owner_session_id_hint: None,
            },
            &host,
            &mismatch_req,
        )
        .unwrap();
    assert_eq!(
        resp,
        CodeCollabV3DiffResponse::error(CodeCollabV3ErrorCode::PermissionDenied)
    );
    assert!(
        serde_json::to_value(&resp)
            .unwrap()
            .get("message")
            .is_none()
    );

    // Archived session with mismatched hostInstance also gets permission_denied first.
    let mut arch_req = base_req(
        "s_arch",
        "main",
        CodeCollabV3DiffSource::Current { scope: None },
    );
    arch_req.host_instance = HOST_B.to_string();
    let resp = rpc
        .diff_v3(
            CodeCollabCallContext {
                caller: &local,
                workspace_id: &ws,
                owner_session_id_hint: None,
            },
            &host,
            &arch_req,
        )
        .unwrap();
    assert_eq!(
        resp,
        CodeCollabV3DiffResponse::error(CodeCollabV3ErrorCode::PermissionDenied)
    );

    // Authorized session with mismatched hostInstance gets strict `context_mismatch` (no `message`).
    let resp = rpc
        .diff_v3(
            CodeCollabCallContext {
                caller: &local,
                workspace_id: &ws,
                owner_session_id_hint: Some("s_main"),
            },
            &host,
            &mismatch_req,
        )
        .unwrap();
    assert_eq!(
        serde_json::to_value(&resp).unwrap(),
        json!({ "status": "error", "code": "context_mismatch" })
    );

    for bad_root in ["member:unknown", "member:escape"] {
        let err = rpc
            .diff_v3(
                CodeCollabCallContext {
                    caller: &local,
                    workspace_id: &ws,
                    owner_session_id_hint: Some("s_main"),
                },
                &host,
                &base_req(
                    "s_main",
                    bad_root,
                    CodeCollabV3DiffSource::Current { scope: None },
                ),
            )
            .unwrap();
        assert_eq!(
            err,
            CodeCollabV3DiffResponse::error(CodeCollabV3ErrorCode::PermissionDenied)
        );
    }

    // Child session resolves registered `member:docs` via parent owner.
    let ok = rpc
        .diff_v3(
            CodeCollabCallContext {
                caller: &local,
                workspace_id: &ws,
                owner_session_id_hint: Some("s_main"),
            },
            &host,
            &base_req(
                "s_child",
                "member:docs",
                CodeCollabV3DiffSource::Current { scope: None },
            ),
        )
        .unwrap();
    let CodeCollabV3DiffResponse::Ok(page) = ok else {
        panic!("expected ok for child member:docs, got {ok:?}");
    };
    assert_eq!(page.entries.len(), 1);
    let CodeCollabV3EntryOrTooLarge::Entry(entry) = &page.entries[0] else {
        panic!();
    };
    assert_eq!(entry.path, "d.txt");
    assert_eq!(entry.status, CodeCollabV3DiffEntryStatus::Ok);
}

#[test]
fn current_diff_paging_hydrates_only_requested_slice_detects_stale_and_if_revision() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let repo_dir = tmp.path().join("repo");
    init_git_repo(&repo_dir);
    for i in 0..5 {
        fs::write(repo_dir.join(format!("f{i}.txt")), format!("base-{i}\n")).unwrap();
    }
    git(&repo_dir, &["add", "."]);
    git(&repo_dir, &["commit", "-qm", "init"]);
    for i in 0..5 {
        fs::write(repo_dir.join(format!("f{i}.txt")), format!("next-{i}\n")).unwrap();
    }

    let wt = Arc::new(SliceCountingWorktree {
        inner: GitWorktreeManager::new(data_dir.join("repos")),
        files: SliceCountingFiles::new(),
    });
    let hydrated_count = Arc::clone(&wt.files.hydrated_items);
    let list_calls = Arc::clone(&wt.files.list_calls);
    let clock = Arc::new(VirtualClock::default());
    clock.set_epoch_ms(10_000);

    let rpc = setup_simple_repo_rpc(
        "ws_p",
        repo_dir.clone(),
        &data_dir,
        &tmp.path().join("home"),
        Arc::new(LocalTurnDiffStore::new(&data_dir)),
        wt,
        Arc::clone(&clock),
    );
    let ws = WorkspaceId("ws_p".to_string());
    let local = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let ctx = local_ctx(&local, &ws, "s1");
    let host = host_ctx(HOST_C, None);

    let mut p1_req = base_req_for(
        HOST_C,
        "s1",
        "main",
        CodeCollabV3DiffSource::Current { scope: None },
    );
    p1_req.limit = Some(2);
    let CodeCollabV3DiffResponse::Ok(page1) = rpc.diff_v3(ctx, &host, &p1_req).unwrap() else {
        panic!("expected page 1 ok");
    };
    assert_eq!(page1.entries.len(), 2);
    assert_eq!(page1.coverage, CodeCollabV3Coverage::Partial);
    assert_eq!(page1.consistency, CodeCollabV3Consistency::Snapshot);
    assert_eq!(hydrated_count.load(Ordering::Relaxed), 2);
    assert_eq!(list_calls.load(Ordering::Relaxed), 1);
    let rev1 = page1.revision;
    let c1 = page1.next_cursor.expect("cursor 1");

    // Requesting page 2 (`c1`) hydrates ONLY 2 items and does NOT re-list.
    let mut p2_req = base_req_for(
        HOST_C,
        "s1",
        "main",
        CodeCollabV3DiffSource::Current { scope: None },
    );
    p2_req.limit = Some(2);
    p2_req.cursor = Some(c1.clone());
    let CodeCollabV3DiffResponse::Ok(page2) = rpc.diff_v3(ctx, &host, &p2_req).unwrap() else {
        panic!("expected page 2 ok");
    };
    assert_eq!(page2.entries.len(), 2);
    assert_eq!(page2.coverage, CodeCollabV3Coverage::Partial);
    assert_eq!(hydrated_count.load(Ordering::Relaxed), 4);
    assert_eq!(list_calls.load(Ordering::Relaxed), 1);

    // Replaying the SAME cursor `c1` returns the exact cached page without re-hydrating.
    let CodeCollabV3DiffResponse::Ok(page2_replay) = rpc.diff_v3(ctx, &host, &p2_req).unwrap()
    else {
        panic!("expected replay ok");
    };
    assert_eq!(page2_replay.entries, page2.entries);
    assert_eq!(page2_replay.next_cursor, page2.next_cursor);
    assert_eq!(hydrated_count.load(Ordering::Relaxed), 4);

    // Final page (`c2`) has 1 item, nextCursor: null, coverage: complete.
    let mut p3_req = base_req_for(
        HOST_C,
        "s1",
        "main",
        CodeCollabV3DiffSource::Current { scope: None },
    );
    p3_req.limit = Some(2);
    p3_req.cursor = page2.next_cursor.clone();
    let CodeCollabV3DiffResponse::Ok(page3) = rpc.diff_v3(ctx, &host, &p3_req).unwrap() else {
        panic!("expected page 3 ok");
    };
    assert_eq!(page3.entries.len(), 1);
    assert_eq!(page3.next_cursor, None);
    assert_eq!(page3.coverage, CodeCollabV3Coverage::Complete);
    assert_eq!(hydrated_count.load(Ordering::Relaxed), 5);

    // ifRevision returns `unchanged` when nothing changed.
    let mut if_rev_req = base_req_for(
        HOST_C,
        "s1",
        "main",
        CodeCollabV3DiffSource::Current { scope: None },
    );
    if_rev_req.limit = Some(2);
    if_rev_req.if_revision = Some(rev1.clone());
    let unchanged = rpc.diff_v3(ctx, &host, &if_rev_req).unwrap();
    assert_eq!(unchanged, CodeCollabV3DiffResponse::unchanged(rev1.clone()));

    // Edit on the last page invalidates cached version -> ifRevision returns a fresh page.
    fs::write(repo_dir.join("f4.txt"), "edited-last-page\n").unwrap();
    let CodeCollabV3DiffResponse::Ok(fresh_page) = rpc.diff_v3(ctx, &host, &if_rev_req).unwrap()
    else {
        panic!("expected fresh page after edit");
    };
    assert_ne!(fresh_page.revision, rev1);

    // Changing limit with old cursor returns stale.
    let mut bad_limit_req = p2_req.clone();
    bad_limit_req.limit = Some(3);
    assert_eq!(
        rpc.diff_v3(ctx, &host, &bad_limit_req).unwrap(),
        CodeCollabV3DiffResponse::error(CodeCollabV3ErrorCode::Stale)
    );

    // Moving base commit invalidates cursor as stale.
    git(&repo_dir, &["commit", "-qam", "advance head"]);
    assert_eq!(
        rpc.diff_v3(ctx, &host, &p2_req).unwrap(),
        CodeCollabV3DiffResponse::error(CodeCollabV3ErrorCode::Stale)
    );

    // Expiry via VirtualClock invalidates cursor as stale.
    fs::write(repo_dir.join("f1.txt"), "v3\n").unwrap();
    fs::write(repo_dir.join("f2.txt"), "v3\n").unwrap();
    fs::write(repo_dir.join("f3.txt"), "v3\n").unwrap();
    let CodeCollabV3DiffResponse::Ok(page_exp) = rpc.diff_v3(ctx, &host, &p1_req).unwrap() else {
        panic!("expected cursor with 3 changed files");
    };
    clock.advance_ms((GRANT_TTL_MS + 1) as u64);
    let mut exp_req = p2_req;
    exp_req.cursor = page_exp.next_cursor;
    assert_eq!(
        rpc.diff_v3(ctx, &host, &exp_req).unwrap(),
        CodeCollabV3DiffResponse::error(CodeCollabV3ErrorCode::Stale)
    );
}

#[test]
fn concurrent_first_page_requests_coalesce_and_turn_revalidates_metadata() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let repo_dir = tmp.path().join("repo");
    init_git_repo(&repo_dir);
    fs::write(repo_dir.join("a.txt"), "1\n").unwrap();
    git(&repo_dir, &["add", "."]);
    git(&repo_dir, &["commit", "-qm", "init"]);
    fs::write(repo_dir.join("a.txt"), "2\n").unwrap();

    let entered = Arc::new((Mutex::new(false), Condvar::new()));
    let release = Arc::new((Mutex::new(false), Condvar::new()));
    let entered_hook = Arc::clone(&entered);
    let release_hook = Arc::clone(&release);

    let wt = Arc::new(SliceCountingWorktree {
        inner: GitWorktreeManager::new(data_dir.join("repos")),
        files: SliceCountingFiles {
            hydrated_items: Arc::new(AtomicUsize::new(0)),
            list_calls: Arc::new(AtomicUsize::new(0)),
            on_list_hook: Some(Arc::new(move || {
                let (lk, cv) = &*entered_hook;
                *lk.lock() = true;
                cv.notify_all();
                let (rk, rcv) = &*release_hook;
                let mut rg = rk.lock();
                while !*rg {
                    rcv.wait(&mut rg);
                }
            })),
        },
    });
    let list_calls = Arc::clone(&wt.files.list_calls);
    let turn_store = Arc::new(MetadataOnlyTurnStore::new(vec![
        TurnDiffFileDescriptor {
            relative_path: "a.txt".to_string(),
            additions: 1,
            deletions: 0,
            old_raw_bytes: Some(5),
            new_raw_bytes: Some(7),
            old_hash_hex: Some("aa".repeat(32)),
            new_hash_hex: Some("bb".repeat(32)),
        },
        TurnDiffFileDescriptor {
            relative_path: "b.txt".to_string(),
            additions: 2,
            deletions: 1,
            old_raw_bytes: Some(5),
            new_raw_bytes: Some(9),
            old_hash_hex: Some("cc".repeat(32)),
            new_hash_hex: Some("dd".repeat(32)),
        },
    ]));

    let rpc = Arc::new(setup_simple_repo_rpc(
        "ws_sf",
        repo_dir,
        &data_dir,
        &tmp.path().join("home"),
        Arc::clone(&turn_store) as Arc<dyn DiffStorePort>,
        wt,
        Arc::new(VirtualClock::default()),
    ));
    let ws = WorkspaceId("ws_sf".to_string());
    let local = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let host = host_ctx(HOST_F, None);

    // Reuse is safe only for matching turn metadata.
    let turn_req = base_req_for(
        HOST_F,
        "s1",
        "main",
        CodeCollabV3DiffSource::Turn {
            turn_id: "t_live".to_string(),
        },
    );
    let ctx = local_ctx(&local, &ws, "s1");
    let CodeCollabV3DiffResponse::Ok(t1) = rpc.diff_v3(ctx, &host, &turn_req).unwrap() else {
        panic!();
    };
    let CodeCollabV3DiffResponse::Ok(t2) = rpc.diff_v3(ctx, &host, &turn_req).unwrap() else {
        panic!();
    };
    assert_eq!(t1.comparison_id, t2.comparison_id);
    let mut if_rev_turn = turn_req.clone();
    if_rev_turn.if_revision = Some(t1.revision.clone());
    assert_eq!(
        rpc.diff_v3(ctx, &host, &if_rev_turn).unwrap(),
        CodeCollabV3DiffResponse::unchanged(t1.revision)
    );
    turn_store.files.lock().as_mut().unwrap()[1].additions += 1;
    let changed = rpc.diff_v3(ctx, &host, &if_rev_turn).unwrap();
    assert!(
        matches!(changed,CodeCollabV3DiffResponse::Ok(page) if page.comparison_id!=t1.comparison_id)
    );

    // Two concurrent identical first-page calls deterministically coalesce into ONE scan.
    let current_req = base_req_for(
        HOST_F,
        "s1",
        "main",
        CodeCollabV3DiffSource::Current { scope: None },
    );
    std::thread::scope(|s| {
        let h1 = s.spawn(|| {
            let c = CodeCollabCallContext {
                caller: &local,
                workspace_id: &ws,
                owner_session_id_hint: Some("s1"),
            };
            rpc.diff_v3(c, &host, &current_req).unwrap()
        });

        // Wait until thread 1 is inside `list_v3_git_changes` (holding the flight slot).
        {
            let (lk, cv) = &*entered;
            let mut g = lk.lock();
            while !*g {
                cv.wait(&mut g);
            }
        }
        let slot = FLIGHTS
                .lock()
                .iter()
                .find_map(|(key,slot)| matches!(key, FlightKey::FirstPage(binding, ..) if binding.host_instance==rpc.host_instance()).then_some(slot))
                .cloned()
                .expect("leader flight slot active");

        let h2 = s.spawn(|| {
            let c = CodeCollabCallContext {
                caller: &local,
                workspace_id: &ws,
                owner_session_id_hint: Some("s1"),
            };
            rpc.diff_v3(c, &host, &current_req).unwrap()
        });

        // Wait until thread 2 is registered as a follower on that exact `FlightSlot`.
        {
            let mut st = slot.state.lock();
            while st.waiters == 0 {
                slot.waiter_joined.wait(&mut st);
            }
        }

        // Release the leader to finish the single `list_v3_git_changes` call.
        {
            let (rk, rcv) = &*release;
            *rk.lock() = true;
            rcv.notify_all();
        }

        let r1 = h1.join().unwrap();
        let r2 = h2.join().unwrap();
        assert_eq!(r1, r2);
        assert!(matches!(r1, CodeCollabV3DiffResponse::Ok(_)));
    });
    assert_eq!(list_calls.load(Ordering::Relaxed), 1);
}

#[test]
fn turn_diff_uses_metadata_only_and_handles_expiry_without_disk_fallback() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let chat_dir = data_dir.join("chats").join("s_turn");
    fs::create_dir_all(&chat_dir).unwrap();
    fs::write(chat_dir.join("disk_only.txt"), "disk\n").unwrap();

    let dp = Arc::new(TestDataPlane::default());
    dp.metas.lock().insert(
        ("ws_t".to_string(), "s_turn".to_string()),
        meta_map(vec![("machineId", json!("m_here"))]),
    );
    let turn_store = Arc::new(MetadataOnlyTurnStore::new(vec![
        TurnDiffFileDescriptor {
            relative_path: "a.txt".to_string(),
            additions: 3,
            deletions: 1,
            old_raw_bytes: Some(10),
            new_raw_bytes: Some(20),
            old_hash_hex: Some("aa".repeat(32)),
            new_hash_hex: Some("bb".repeat(32)),
        },
        TurnDiffFileDescriptor {
            relative_path: "/lody-roots/member:docs/doc.md".to_string(),
            additions: 5,
            deletions: 0,
            old_raw_bytes: None,
            new_raw_bytes: Some(50),
            old_hash_hex: None,
            new_hash_hex: Some("cc".repeat(32)),
        },
        TurnDiffFileDescriptor {
            relative_path: "huge.txt".to_string(),
            additions: 0,
            deletions: 0,
            old_raw_bytes: Some((CODE_COLLAB_DIFF_MAX_RAW_BYTES as u64) + 1),
            new_raw_bytes: Some(10),
            old_hash_hex: Some("dd".repeat(32)),
            new_hash_hex: Some("ee".repeat(32)),
        },
    ]));

    let clock = Arc::new(VirtualClock::default());
    let rt = build_code_collab_test_runtime_with(
        data_dir.clone(),
        tmp.path().join("home"),
        Arc::new(ScopedMemoryProjects::new()),
        dp,
        Arc::clone(&turn_store) as Arc<dyn DiffStorePort>,
        Arc::new(GitWorktreeManager::new(data_dir.join("repos"))),
        clock,
    );
    let rpc = RuntimeCodeCollabRpc::new(rt);
    let ws = WorkspaceId("ws_t".to_string());
    let local = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let ctx = CodeCollabCallContext {
        caller: &local,
        workspace_id: &ws,
        owner_session_id_hint: Some("s_turn"),
    };
    let host = host_ctx(HOST_A, None);

    let unavail = rpc
        .diff_v3(
            ctx,
            &host,
            &base_req(
                "s_turn",
                "main",
                CodeCollabV3DiffSource::Current {
                    scope: Some(CodeCollabAllChangesScope::Uncommitted),
                },
            ),
        )
        .unwrap();
    assert_eq!(
        unavail,
        CodeCollabV3DiffResponse::error(CodeCollabV3ErrorCode::Unavailable)
    );

    let mut req = base_req(
        "s_turn",
        "main",
        CodeCollabV3DiffSource::Turn {
            turn_id: "t_live".to_string(),
        },
    );
    req.limit = Some(1);
    let slots = &rpc.runtime.code_collab_v3_diff_slots;
    let saturated = slots
        .try_acquire_many(slots.available_permits() as u32)
        .unwrap();
    assert_eq!(
        rpc.diff_v3(ctx, &host, &req).unwrap(),
        CodeCollabV3DiffResponse::error(CodeCollabV3ErrorCode::Busy)
    );
    drop(saturated);
    let CodeCollabV3DiffResponse::Ok(page) = rpc.diff_v3(ctx, &host, &req).unwrap() else {
        panic!("expected turn ok");
    };
    assert_eq!(page.base.as_deref(), Some("turn:t_live"));
    assert_eq!(page.coverage, CodeCollabV3Coverage::Partial);
    assert_eq!(page.entries.len(), 1);
    let CodeCollabV3EntryOrTooLarge::Entry(first) = &page.entries[0] else {
        panic!();
    };
    assert_eq!(first.path, "a.txt");
    assert_eq!(first.status, CodeCollabV3DiffEntryStatus::Ok);
    assert_eq!((first.add, first.del), (Some(3), Some(1)));

    // Evict turn before page 2 -> MUST return turn_unavailable (no disk fallback),
    // verified via O(1) `turn_exists` without reloading `turn_files`.
    *turn_store.files.lock() = None;
    let list_before_cursor = turn_store.list_calls.load(Ordering::Relaxed);
    req.cursor = page.next_cursor;
    let evicted = rpc.diff_v3(ctx, &host, &req).unwrap();
    assert_eq!(
        evicted,
        CodeCollabV3DiffResponse::error(CodeCollabV3ErrorCode::TurnUnavailable)
    );
    assert_eq!(
        turn_store.list_calls.load(Ordering::Relaxed),
        list_before_cursor
    );
}

#[test]
fn budget_enforcement_handles_boundary_item_too_large_sticky_limited_and_budget_too_small() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let repo_dir = tmp.path().join("repo");
    init_git_repo(&repo_dir);

    fs::write(repo_dir.join("a.txt"), "1\n").unwrap();
    fs::write(repo_dir.join("c.txt"), "1\n").unwrap();
    git(&repo_dir, &["add", "."]);
    git(&repo_dir, &["commit", "-qm", "init"]);

    let long_dir = repo_dir
        .join(format!("b_{}", "x".repeat(200)))
        .join("y".repeat(200));
    fs::create_dir_all(&long_dir).unwrap();
    fs::write(repo_dir.join("a.txt"), "2\n").unwrap();
    fs::write(long_dir.join("long.txt"), "new\n").unwrap();
    fs::write(repo_dir.join("c.txt"), "2\n").unwrap();

    let rpc = setup_simple_repo_rpc(
        "ws_b",
        repo_dir,
        &data_dir,
        &tmp.path().join("home"),
        Arc::new(LocalTurnDiffStore::new(&data_dir)),
        Arc::new(GitWorktreeManager::new(data_dir.join("repos"))),
        Arc::new(VirtualClock::default()),
    );
    let ws = WorkspaceId("ws_b".to_string());
    let local = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let ctx = local_ctx(&local, &ws, "s1");

    let tight_host = host_ctx(HOST_D, Some(420));
    let p1 = rpc
        .diff_v3(
            ctx,
            &tight_host,
            &base_req_for(
                HOST_D,
                "s1",
                "main",
                CodeCollabV3DiffSource::Current { scope: None },
            ),
        )
        .unwrap();
    assert!(tight_host.budget.fits(&p1));
    let CodeCollabV3DiffResponse::Ok(page1) = p1 else {
        panic!("expected p1 ok, got {p1:?}");
    };
    assert_eq!(page1.entries.len(), 1);
    assert_eq!(page1.coverage, CodeCollabV3Coverage::Partial);
    let c1 = page1.next_cursor.expect("c1");

    let mut p2_req = base_req_for(
        HOST_D,
        "s1",
        "main",
        CodeCollabV3DiffSource::Current { scope: None },
    );
    p2_req.cursor = Some(c1);
    let p2 = rpc.diff_v3(ctx, &tight_host, &p2_req).unwrap();
    assert!(tight_host.budget.fits(&p2));
    let CodeCollabV3DiffResponse::Ok(page2) = p2 else {
        panic!("expected p2 ok, got {p2:?}");
    };
    assert_eq!(page2.coverage, CodeCollabV3Coverage::Limited);
    assert_eq!(page2.limited_reason.as_deref(), Some("item_too_large"));
    assert!(matches!(
        &page2.entries[0],
        CodeCollabV3EntryOrTooLarge::TooLarge(CodeCollabV3ItemTooLarge { error, .. })
            if error == "item_too_large"
    ));
    let c2 = page2.next_cursor.expect("c2");

    let mut p3_req = base_req_for(
        HOST_D,
        "s1",
        "main",
        CodeCollabV3DiffSource::Current { scope: None },
    );
    p3_req.cursor = Some(c2);
    let p3 = rpc.diff_v3(ctx, &tight_host, &p3_req).unwrap();
    let CodeCollabV3DiffResponse::Ok(page3) = p3 else {
        panic!("expected p3 ok, got {p3:?}");
    };
    assert_eq!(page3.next_cursor, None);
    assert_eq!(page3.entries.len(), 1);
    assert_eq!(page3.coverage, CodeCollabV3Coverage::Limited);
    assert_eq!(page3.limited_reason.as_deref(), Some("item_too_large"));

    let tiny_host = host_ctx(HOST_D, Some(100));
    let replay_tiny = rpc.diff_v3(ctx, &tiny_host, &p3_req).unwrap();
    assert_eq!(
        replay_tiny,
        CodeCollabV3DiffResponse::error(CodeCollabV3ErrorCode::Stale)
    );

    let impossible_host = host_ctx(HOST_D, Some(120));
    let err = rpc
        .diff_v3(
            ctx,
            &impossible_host,
            &base_req_for(
                HOST_D,
                "s1",
                "main",
                CodeCollabV3DiffSource::Current { scope: None },
            ),
        )
        .unwrap();
    assert_eq!(
        err,
        CodeCollabV3DiffResponse::error(CodeCollabV3ErrorCode::BudgetTooSmall)
    );
}

#[test]
fn default_256k_budget_splits_wide_diff_under_exact_262144_byte_ceiling() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let repo_dir = tmp.path().join("repo");
    init_git_repo(&repo_dir);
    fs::write(repo_dir.join("seed.txt"), "seed\n").unwrap();
    git(&repo_dir, &["add", "."]);
    git(&repo_dir, &["commit", "-qm", "init"]);

    let path_prefix = format!(
        "{}/{}/{}",
        "a".repeat(800),
        "b".repeat(800),
        "c".repeat(800)
    );
    let turn_files: Vec<TurnDiffFileDescriptor> = (0..128)
        .map(|i| TurnDiffFileDescriptor {
            relative_path: format!("{path_prefix}/f_{i:03}.txt"),
            additions: 1,
            deletions: 0,
            old_raw_bytes: None,
            new_raw_bytes: Some(10),
            old_hash_hex: None,
            new_hash_hex: Some(format!("{i:064x}")),
        })
        .collect();
    let turn_store = Arc::new(MetadataOnlyTurnStore::new(turn_files));

    let rpc = setup_simple_repo_rpc(
        "ws_w",
        repo_dir,
        &data_dir,
        &tmp.path().join("home"),
        turn_store,
        Arc::new(GitWorktreeManager::new(data_dir.join("repos"))),
        Arc::new(VirtualClock::default()),
    );
    let ws = WorkspaceId("ws_w".to_string());
    let local = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let ctx = local_ctx(&local, &ws, "s1");
    let host = host_ctx(HOST_E, None);

    let mut cursor = None;
    let mut total_seen = 0usize;
    let mut pages = 0usize;
    loop {
        let mut req = base_req_for(
            HOST_E,
            "s1",
            "main",
            CodeCollabV3DiffSource::Turn {
                turn_id: "t_live".to_string(),
            },
        );
        req.limit = Some(128);
        req.cursor = cursor;
        let resp = rpc.diff_v3(ctx, &host, &req).unwrap();
        let total_bytes = CodeCollabV3MessageBudget::LOCAL_IPC
            .total_bytes_if_fits(&resp)
            .expect("response must fit within 262,144-byte local envelope budget");
        assert!(total_bytes <= CODE_COLLAB_V3_MAX_MESSAGE_BYTES);
        let CodeCollabV3DiffResponse::Ok(page) = resp else {
            panic!("expected ok page, got {resp:?}");
        };
        assert!(!page.entries.is_empty());
        total_seen += page.entries.len();
        pages += 1;
        if page.next_cursor.is_none() {
            assert_eq!(page.coverage, CodeCollabV3Coverage::Complete);
            break;
        }
        assert_eq!(page.coverage, CodeCollabV3Coverage::Partial);
        cursor = page.next_cursor;
    }
    assert_eq!(total_seen, 128);
    assert!(pages >= 2, "320 KiB diff list must split across >= 2 pages");
}
