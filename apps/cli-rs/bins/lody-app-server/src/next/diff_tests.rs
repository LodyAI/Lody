use super::*;
use lody_app::{
    CodeCollabV3Capabilities, CodeCollabV3Consistency, CodeCollabV3ContextResponse,
    CodeCollabV3Coverage, CodeCollabV3DiffBlobDescriptor, CodeCollabV3DiffDetail,
    CodeCollabV3DiffDetailStatus, CodeCollabV3DiffDetailsOk, CodeCollabV3DiffEntry,
    CodeCollabV3DiffEntryStatus, CodeCollabV3DiffPage, CodeCollabV3DiffPatchDescriptor,
    CodeCollabV3DiffReadItemOk, CodeCollabV3DiffReadItemResult, CodeCollabV3DiffReadResponse,
    CodeCollabV3DiffResponse, CodeCollabV3EntryOrTooLarge, CodeCollabV3ErrorCode,
    CodeCollabV3OkStatus, CodeCollabV3PatchStatus,
};
use lody_ports::{
    CodeCollabFileIndexSnapshot, CodeCollabListDirOk, CodeCollabOpenTextOk, CodeCollabRpcResult,
    CodeCollabSearchFilesOk, PortError, PortErrorKind, PortResult, UserId,
};
use parking_lot::Mutex;
use serde_json::json;

const HOST_HEX: &str = "0123456789abcdef0123456789abcdef";
const CMP_ID: &str = "cmp-turn-1-rev-9";
const DIGEST: &str = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

#[derive(Default)]
struct RecordedCalls {
    budgets: Vec<lody_app::CodeCollabV3MessageBudget>,
    diffs: Vec<CodeCollabV3DiffRequest>,
    reads: Vec<CodeCollabV3DiffReadRequest>,
    diff_response: Option<CodeCollabV3DiffResponse>,
    read_response: Option<CodeCollabV3DiffReadResponse>,
}

struct MockDiffRpc {
    calls: Arc<Mutex<RecordedCalls>>,
}

impl CodeCollabRpcPort for MockDiffRpc {
    fn get_file_index(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _owner_session_id_hint: Option<&str>,
        _root_id: Option<&str>,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabFileIndexSnapshot>> {
        Err(PortError::new(
            PortErrorKind::Forbidden,
            "legacy v2 get_file_index must not be called by nextDiff",
        ))
    }

    fn list_dir(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _owner_session_id_hint: Option<&str>,
        _root_id: Option<&str>,
        _path: &str,
        _limit: Option<usize>,
        _cursor: Option<&str>,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabListDirOk>> {
        Err(PortError::new(
            PortErrorKind::Forbidden,
            "legacy v2 list_dir must not be called by nextDiff",
        ))
    }

    fn search_files(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _owner_session_id_hint: Option<&str>,
        _root_id: Option<&str>,
        _query: &str,
        _limit: Option<usize>,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabSearchFilesOk>> {
        Err(PortError::new(
            PortErrorKind::Forbidden,
            "legacy v2 search_files must not be called by nextDiff",
        ))
    }

    fn open_text(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _owner_session_id_hint: Option<&str>,
        _root_id: Option<&str>,
        _path: &str,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabOpenTextOk>> {
        Err(PortError::new(
            PortErrorKind::Forbidden,
            "legacy v2 open_text must not be called by nextDiff",
        ))
    }

    fn v3_context(
        &self,
        _ctx: CodeCollabCallContext<'_>,
        _req: &CodeCollabV3ContextRequest,
    ) -> PortResult<CodeCollabV3ContextResponse> {
        Ok(CodeCollabV3ContextResponse::ok(
            HOST_HEX.to_string(),
            3,
            CodeCollabV3Capabilities::default(),
        ))
    }

    fn v3_diff(
        &self,
        _ctx: CodeCollabCallContext<'_>,
        req: &CodeCollabV3DiffRequest,
        budget: lody_app::CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3DiffResponse> {
        let mut calls = self.calls.lock();
        calls.budgets.push(budget);
        calls.diffs.push(req.clone());
        Ok(calls.diff_response.take().unwrap_or_else(|| {
            CodeCollabV3DiffResponse::Ok(CodeCollabV3DiffPage {
                status: CodeCollabV3OkStatus::Ok,
                revision: "rev-9".to_string(),
                comparison_id: CMP_ID.to_string(),
                base: Some("turn-0".to_string()),
                entries: vec![
                    CodeCollabV3EntryOrTooLarge::Entry(CodeCollabV3DiffEntry {
                        path: "src/lib.rs".to_string(),
                        previous_path: None,
                        status: CodeCollabV3DiffEntryStatus::Ok,
                        add: Some(4),
                        del: Some(1),
                        version: Some("v1".to_string()),
                    }),
                    CodeCollabV3EntryOrTooLarge::Entry(CodeCollabV3DiffEntry {
                        path: "assets/logo.png".to_string(),
                        previous_path: None,
                        status: CodeCollabV3DiffEntryStatus::Binary,
                        add: None,
                        del: None,
                        version: None,
                    }),
                    CodeCollabV3EntryOrTooLarge::Entry(CodeCollabV3DiffEntry {
                        path: "generated/big.js".to_string(),
                        previous_path: None,
                        status: CodeCollabV3DiffEntryStatus::TooLarge,
                        add: None,
                        del: None,
                        version: None,
                    }),
                ],
                next_cursor: Some("cur-2".to_string()),
                coverage: CodeCollabV3Coverage::Partial,
                limited_reason: Some("page_limit".to_string()),
                consistency: CodeCollabV3Consistency::Snapshot,
                focus_detail: None,
            })
        }))
    }

    fn v3_diff_read(
        &self,
        _ctx: CodeCollabCallContext<'_>,
        req: &CodeCollabV3DiffReadRequest,
        budget: lody_app::CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3DiffReadResponse> {
        let mut calls = self.calls.lock();
        calls.budgets.push(budget);
        calls.reads.push(req.clone());
        Ok(calls.read_response.take().unwrap_or_else(|| {
            CodeCollabV3DiffReadResponse::ok(
                vec![CodeCollabV3DiffReadItemResult::Ok(
                    CodeCollabV3DiffReadItemOk {
                        index: 0,
                        blocks: Vec::new(),
                        next_offset: None,
                    },
                )],
                None,
            )
        }))
    }
}

#[test]
fn rejects_traversal_non_default_root_and_over_budget_requests() {
    let bad_requests = vec![
        json!({ "op": "list", "sessionId": "s1", "rootId": "extra", "hostInstance": HOST_HEX, "capabilityGeneration": 1, "source": { "kind": "current" } }),
        json!({ "op": "list", "sessionId": "s1", "hostInstance": HOST_HEX, "capabilityGeneration": 1, "source": { "kind": "current" }, "limit": NEXT_DIFF_MAX_LIMIT + 1 }),
        json!({ "op": "detail", "sessionId": "s1", "hostInstance": HOST_HEX, "capabilityGeneration": 1, "source": { "kind": "turn", "turnId": "t1" }, "comparisonId": CMP_ID, "path": "../secret" }),
        json!({ "op": "detail", "sessionId": "s1", "hostInstance": HOST_HEX, "capabilityGeneration": 1, "source": { "kind": "turn", "turnId": "t1" }, "comparisonId": CMP_ID, "path": "/etc/passwd" }),
        json!({ "op": "detail", "sessionId": "s1", "hostInstance": HOST_HEX, "capabilityGeneration": 1, "source": { "kind": "turn", "turnId": "t1" }, "comparisonId": CMP_ID, "path": "a.rs", "cursor": "seg-2", "inlineBudgetBytes": 1024 }),
        json!({ "op": "batch", "sessionId": "s1", "hostInstance": HOST_HEX, "capabilityGeneration": 1, "source": { "kind": "turn", "turnId": "t1" }, "comparisonId": CMP_ID, "paths": [] }),
        json!({ "op": "read", "sessionId": "s1", "hostInstance": HOST_HEX, "capabilityGeneration": 1, "comparisonId": CMP_ID, "reads": [{ "handle": "h1", "offset": 0, "length": NEXT_FILES_MAX_READ_BYTES + 1 }] }),
    ];
    for raw in bad_requests {
        let req: DiffRequest = serde_json::from_value(raw.clone()).expect("deserialize");
        assert_eq!(
            prepare_rpc(req).err(),
            Some(Error::InvalidRequest),
            "raw={raw}"
        );
    }
    // Detail without comparisonId must fail closed at deserialization.
    let missing_cmp = json!({ "op": "detail", "sessionId": "s1", "hostInstance": HOST_HEX, "capabilityGeneration": 1, "source": { "kind": "turn", "turnId": "t1" }, "path": "src/lib.rs" });
    assert!(serde_json::from_value::<DiffRequest>(missing_cmp).is_err());
}

#[test]
fn preserves_visible_statuses_hunks_raw_encoding_and_baseline_errors() {
    let calls = Arc::new(Mutex::new(RecordedCalls::default()));
    let rpc: Arc<dyn CodeCollabRpcPort> = Arc::new(MockDiffRpc {
        calls: Arc::clone(&calls),
    });
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("local:alice".to_string())),
    };
    let ws = WorkspaceId("lw_diff_test".to_string());

    let list_req: DiffRequest = serde_json::from_value(json!({
        "op": "list",
        "sessionId": "s1",
        "hostInstance": HOST_HEX,
        "capabilityGeneration": 3,
        "source": { "kind": "turn", "turnId": "t1" }
    }))
    .expect("list req");
    let page = execute_prepared(
        Arc::clone(&rpc),
        caller.clone(),
        ws.clone(),
        prepare_rpc(list_req).expect("prepare list"),
    )
    .expect("list rpc");
    assert_eq!(page["comparisonId"], CMP_ID);
    assert_eq!(page["nextCursor"], "cur-2");
    assert_eq!(page["entries"][1]["status"], "binary");
    assert_eq!(page["entries"][2]["status"], "too_large");

    // Detail preserves left/right hunk line ranges and pins encoding to `raw`.
    calls.lock().diff_response = Some(CodeCollabV3DiffResponse::Details(
        CodeCollabV3DiffDetailsOk {
            status: CodeCollabV3OkStatus::Ok,
            comparison_id: CMP_ID.to_string(),
            base: Some("turn-0".to_string()),
            details: vec![CodeCollabV3DiffDetail {
                path: "src/lib.rs".to_string(),
                previous_path: None,
                status: CodeCollabV3DiffDetailStatus::Ok,
                base: Some(CodeCollabV3DiffBlobDescriptor {
                    handle: "h-base".to_string(),
                    version: "v0".to_string(),
                    raw_bytes: 10,
                    digest: DIGEST.to_string(),
                    block_bytes: NEXT_FILES_MAX_READ_BYTES,
                    format: None,
                }),
                head: Some(CodeCollabV3DiffBlobDescriptor {
                    handle: "h-head".to_string(),
                    version: "v1".to_string(),
                    raw_bytes: 14,
                    digest: DIGEST.to_string(),
                    block_bytes: NEXT_FILES_MAX_READ_BYTES,
                    format: None,
                }),
                patch: Some(CodeCollabV3DiffPatchDescriptor {
                    status: CodeCollabV3PatchStatus::Available,
                    segments: vec![lody_ports::CodeCollabV3PatchSegmentDescriptor {
                        comparison_id: CMP_ID.to_string(),
                        path: "src/lib.rs".to_string(),
                        segment_index: 0,
                        handle: "h-patch".to_string(),
                        version: "v1".to_string(),
                        raw_bytes: 32,
                        digest: DIGEST.to_string(),
                        block_bytes: NEXT_FILES_MAX_READ_BYTES,
                        old_start_line: 10,
                        old_line_count: 3,
                        new_start_line: 10,
                        new_line_count: 6,
                        skipped_lines: 0,
                        continued: false,
                    }],
                    next_cursor: None,
                }),
                inline_blocks: None,
                inline_patch: None,
            }],
            next_cursor: None,
        },
    ));
    let detail_req: DiffRequest = serde_json::from_value(json!({
        "op": "detail",
        "sessionId": "s1",
        "hostInstance": HOST_HEX,
        "capabilityGeneration": 3,
        "source": { "kind": "turn", "turnId": "t1" },
        "comparisonId": CMP_ID,
        "path": "src/lib.rs"
    }))
    .expect("detail req");
    let detail = execute_prepared(
        Arc::clone(&rpc),
        caller.clone(),
        ws.clone(),
        prepare_rpc(detail_req).expect("prepare detail"),
    )
    .expect("detail rpc");
    assert_eq!(
        detail["details"][0]["patch"]["segments"][0]["oldStartLine"],
        10
    );
    assert_eq!(
        detail["details"][0]["patch"]["segments"][0]["newLineCount"],
        6
    );
    assert_eq!(
        calls.lock().diffs[1].accept_encodings,
        Some(vec![CodeCollabV3BlockEncoding::Raw])
    );

    // Baseline expiry surfaces verbatim as `turn_unavailable`.
    calls.lock().diff_response = Some(CodeCollabV3DiffResponse::error(
        CodeCollabV3ErrorCode::TurnUnavailable,
    ));
    let expired_req: DiffRequest = serde_json::from_value(json!({
        "op": "list",
        "sessionId": "s1",
        "hostInstance": HOST_HEX,
        "capabilityGeneration": 3,
        "source": { "kind": "turn", "turnId": "t-evicted" }
    }))
    .expect("expired req");
    let expired = execute_prepared(
        Arc::clone(&rpc),
        caller.clone(),
        ws.clone(),
        prepare_rpc(expired_req).expect("prepare expired"),
    )
    .expect("expired rpc");
    assert_eq!(expired["status"], "error");
    assert_eq!(expired["code"], "turn_unavailable");

    let read_req: DiffRequest = serde_json::from_value(json!({
        "op": "read",
        "sessionId": "s1",
        "hostInstance": HOST_HEX,
        "capabilityGeneration": 3,
        "comparisonId": CMP_ID,
        "reads": [{ "handle": "h-patch", "offset": 0, "length": 32 }]
    }))
    .expect("read req");
    let read_val = execute_prepared(
        rpc,
        caller,
        ws,
        prepare_rpc(read_req).expect("prepare read"),
    )
    .expect("read rpc");
    assert_eq!(read_val["status"], "ok");
    assert!(
        calls
            .lock()
            .budgets
            .iter()
            .all(|b| b.max_message_bytes == NEXT_FILES_BUDGET.max_message_bytes)
    );
}
