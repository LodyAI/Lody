use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, PortError, PortResult,
    ScheduleProposalOutcome, SessionId, VerifiedPrincipal, WorkspaceId,
};
use lody_entry::{McpDispatcher, McpRequestContext, mcp_skills};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};

/// Minimal fail-closed stub inheriting all default `ApplicationService` methods.
struct FailClosedService;

impl ApplicationService for FailClosedService {
    fn execute(&self, _caller: &VerifiedPrincipal, _cmd: AppCommand) -> PortResult<AppResponse> {
        Err(PortError::capability_unavailable("execute"))
    }

    fn query(&self, _caller: &VerifiedPrincipal, _query: AppQuery) -> PortResult<AppResponse> {
        Err(PortError::capability_unavailable("query"))
    }
}

#[derive(Default)]
struct RecordedCalls {
    today_reads: Vec<(String, Value)>,
    today_edits: Vec<(String, Value)>,
    feedbacks: Vec<(String, String)>,
    simulator_calls: Vec<(String, Value)>,
    schedule_proposals: Vec<(String, String, Option<Value>, Option<Value>)>,
}

struct RecordingService {
    calls: Mutex<RecordedCalls>,
}

impl RecordingService {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            calls: Mutex::new(RecordedCalls::default()),
        })
    }
}

impl ApplicationService for RecordingService {
    fn execute(&self, _caller: &VerifiedPrincipal, _cmd: AppCommand) -> PortResult<AppResponse> {
        Err(PortError::capability_unavailable("execute"))
    }

    fn query(&self, _caller: &VerifiedPrincipal, _query: AppQuery) -> PortResult<AppResponse> {
        Err(PortError::capability_unavailable("query"))
    }

    fn today_read(
        &self,
        _caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        action: &str,
        args: Value,
    ) -> PortResult<Value> {
        self.calls
            .lock()
            .unwrap()
            .today_reads
            .push((action.to_string(), args.clone()));
        Ok(json!({
            "workspaceId": workspace_id.0,
            "action": action,
            "nodes": [
                {
                    "id": "0@1",
                    "text": "Review Rust MCP parity PR",
                    "todo": "open",
                    "link": format!("lody://today/user-1/2026-12-15?workspace={}&focus=0%401", workspace_id.0),
                }
            ]
        }))
    }

    fn today_edit(
        &self,
        _caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        action: &str,
        args: Value,
    ) -> PortResult<Value> {
        self.calls
            .lock()
            .unwrap()
            .today_edits
            .push((action.to_string(), args.clone()));
        Ok(json!({
            "workspaceId": workspace_id.0,
            "action": action,
            "created": ["1@2"],
        }))
    }

    fn submit_agent_feedback(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        feedback: &str,
        cli_version: &str,
    ) -> PortResult<Value> {
        self.calls
            .lock()
            .unwrap()
            .feedbacks
            .push((feedback.to_string(), cli_version.to_string()));
        Ok(json!({
            "ok": true,
            "feedbackId": "fb_12345"
        }))
    }

    fn simulator_preview_control(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        platform: &str,
        command: Value,
    ) -> PortResult<Value> {
        self.calls
            .lock()
            .unwrap()
            .simulator_calls
            .push((platform.to_string(), command.clone()));
        let action = command.get("action").and_then(Value::as_str).unwrap_or("");
        match (platform, action) {
            ("android", "list") => Ok(json!({
                "type": "android-emulator/control_response",
                "success": true,
                "devices": [
                    {
                        "id": "Pixel_9_API_35",
                        "name": "Pixel 9",
                        "runtime": "Android 15",
                        "deviceType": "pixel_9",
                        "state": "Shutdown",
                        "available": true,
                        "occupancy": "available"
                    }
                ]
            })),
            ("android", "start") => Ok(json!({
                "type": "android-emulator/control_response",
                "success": true,
                "preview": {
                    "operationId": "op-sim-1",
                    "id": command["id"],
                    "phase": "booting",
                    "transport": "local",
                    "viewerUrl": "http://127.0.0.1:9999/secret-viewer-token"
                }
            })),
            ("ios", "start") => Ok(json!({
                "type": "ios-simulator/control_response",
                "success": true,
                "preview": {
                    "operationId": "op-ios-1",
                    "udid": command["udid"],
                    "phase": "preparing",
                    "transport": "local",
                    "viewerUrl": "http://127.0.0.1:9998/secret-ios-token"
                }
            })),
            _ => Ok(json!({
                "success": true
            })),
        }
    }

    fn propose_schedule_with_options(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _invoking_session_id: &SessionId,
        request_id: String,
        title: String,
        _prompt_text: String,
        _rule: Value,
        destination: Option<Value>,
        target: Option<Value>,
    ) -> PortResult<ScheduleProposalOutcome> {
        self.calls.lock().unwrap().schedule_proposals.push((
            request_id.clone(),
            title,
            destination,
            target,
        ));
        Ok(ScheduleProposalOutcome {
            proposal_id: format!("prop-{request_id}"),
            request_id,
            status: "pending".to_string(),
            schedule_id: None,
            base_revision: None,
        })
    }
}

fn test_ctx() -> McpRequestContext {
    McpRequestContext {
        workspace_id: WorkspaceId("ws-parity".to_string()),
        session_id: SessionId("sess-parity".to_string()),
        machine_id: "mach-parity".to_string(),
        workdir: "/tmp".to_string(),
        source_turn_id: None,
    }
}

fn parse_tool_text(resp: &Value) -> Value {
    let text = resp["result"]["content"][0]["text"]
        .as_str()
        .expect("tool text block");
    serde_json::from_str(text).expect("valid JSON in tool text")
}

#[tokio::test]
async fn tools_list_advertises_exact_23_ts_tools_and_aligned_schemas() {
    let dispatcher = McpDispatcher::new(Arc::new(FailClosedService), "0.1.0");
    let ctx = test_ctx();

    let resp = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }),
        )
        .await
        .expect("tools/list response");

    let tools = resp["result"]["tools"].as_array().expect("tools array");
    let actual_names: Vec<&str> = {
        let mut names: Vec<&str> = tools
            .iter()
            .map(|t| t["name"].as_str().expect("tool name"))
            .collect();
        names.sort_unstable();
        names
    };

    let expected_ts_names = vec![
        "lody_agent_role",
        "lody_automation",
        "lody_catalog",
        "lody_feedback",
        "lody_help",
        "lody_mcp_configure",
        "lody_operation",
        "lody_operation_cancel",
        "lody_report_preview_candidate",
        "lody_schedule",
        "lody_session_cancel",
        "lody_session_chat",
        "lody_session_create",
        "lody_session_create_options",
        "lody_session_history",
        "lody_session_list",
        "lody_session_manage",
        "lody_session_queue",
        "lody_session_status_many",
        "lody_simulator_preview",
        "lody_today",
        "lody_today_edit",
        "lody_upload",
    ];
    assert_eq!(actual_names.len(), 23);
    assert_eq!(actual_names, expected_ts_names);

    // Verify lody_today is read-only and lody_today_edit is mutating.
    let today = tools.iter().find(|t| t["name"] == "lody_today").unwrap();
    assert_eq!(today["annotations"]["readOnlyHint"], true);
    let today_edit = tools
        .iter()
        .find(|t| t["name"] == "lody_today_edit")
        .unwrap();
    assert!(today_edit.get("annotations").is_none());

    // Verify lody_session_history schema alignment (maxChars >= 1, maxTokens >= 1, verbose description).
    let history = tools
        .iter()
        .find(|t| t["name"] == "lody_session_history")
        .unwrap();
    let hist_props = &history["inputSchema"]["properties"];
    assert_eq!(hist_props["maxChars"]["minimum"], 1);
    assert_eq!(hist_props["maxChars"]["maximum"], 100_000);
    assert_eq!(hist_props["maxTokens"]["minimum"], 1);
    assert_eq!(hist_props["maxTokens"]["maximum"], 32_000);
    assert_eq!(
        hist_props["verbose"]["description"],
        "Return complete author records."
    );

    // Verify lody_help schema exposes command, action, detail, section.
    let help = tools.iter().find(|t| t["name"] == "lody_help").unwrap();
    let help_props = help["inputSchema"]["properties"].as_object().unwrap();
    for key in ["command", "action", "detail", "section"] {
        assert!(help_props.contains_key(key), "lody_help missing key {key}");
    }

    let manage = tools
        .iter()
        .find(|t| t["name"] == "lody_session_manage")
        .unwrap();
    assert!(
        manage["description"]
            .as_str()
            .unwrap()
            .contains("settle (only on explicit user request)"),
        "lody_session_manage tool summary must gate settle on explicit user request"
    );

    // Verify host OS gating on lody_simulator_preview platform enum.
    let sim = tools
        .iter()
        .find(|t| t["name"] == "lody_simulator_preview")
        .unwrap();
    let expected_platforms = if cfg!(target_os = "macos") {
        json!(["ios", "android"])
    } else {
        json!(["android"])
    };
    assert_eq!(
        sim["inputSchema"]["properties"]["platform"]["enum"],
        expected_platforms
    );
}

#[tokio::test]
async fn initialize_skills_resources_discover_and_enhanced_lody_help_over_jsonrpc() {
    let dispatcher = McpDispatcher::new(Arc::new(FailClosedService), "0.1.0");
    let ctx = test_ctx();

    // 1. initialize returns server instructions + resources & skills capabilities.
    let init = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": { "protocolVersion": "2025-03-26" }
            }),
        )
        .await
        .expect("initialize response");
    assert_eq!(
        init["result"]["instructions"],
        mcp_skills::server_instructions()
    );
    let settle_guidance = "Do not automatically settle completed sub-conversations; call lody_session_manage(action=\"settle\") only when the user explicitly asks.";
    assert!(
        init["result"]["instructions"]
            .as_str()
            .unwrap()
            .contains(settle_guidance),
        "initialize instructions must restrict settle to explicit user requests"
    );
    assert!(
        mcp_skills::server_instructions().contains(settle_guidance),
        "server_instructions must restrict settle to explicit user requests"
    );
    assert_eq!(
        init["result"]["capabilities"]["resources"]["listChanged"],
        true
    );
    assert_eq!(
        init["result"]["capabilities"]["extensions"]["io.modelcontextprotocol/skills"],
        json!({})
    );

    // 2. server/discover matches initialize capabilities & instructions.
    let discover = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({ "jsonrpc": "2.0", "id": 2, "method": "server/discover", "params": {} }),
        )
        .await
        .expect("server/discover response");
    assert_eq!(
        discover["result"]["instructions"],
        mcp_skills::server_instructions()
    );
    assert_eq!(
        discover["result"]["capabilities"],
        init["result"]["capabilities"]
    );

    // 3. skills/list returns 3 skills and skills/get fetches manifest by URI.
    let skills_list = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({ "jsonrpc": "2.0", "id": 3, "method": "skills/list", "params": {} }),
        )
        .await
        .expect("skills/list response");
    let skills = skills_list["result"]["skills"].as_array().unwrap();
    assert_eq!(skills.len(), 3);
    let skill_names: BTreeSet<&str> = skills
        .iter()
        .map(|s| s["frontmatter"]["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        skill_names,
        BTreeSet::from(["genui", "lody", "lody-automations"])
    );

    let skill_get = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "skills/get",
                "params": { "uri": "skill://lody/SKILL.md" }
            }),
        )
        .await
        .expect("skills/get response");
    assert_eq!(skill_get["result"]["skill"]["uri"], "skill://lody/SKILL.md");

    // 4. resources/list returns 24 resources and resources/read reads bundled markdown.
    let resources_list = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({ "jsonrpc": "2.0", "id": 5, "method": "resources/list", "params": {} }),
        )
        .await
        .expect("resources/list response");
    assert_eq!(
        resources_list["result"]["resources"]
            .as_array()
            .unwrap()
            .len(),
        24
    );

    let resource_read = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 6,
                "method": "resources/read",
                "params": { "uri": "skill://lody/references/source-and-troubleshooting.md" }
            }),
        )
        .await
        .expect("resources/read response");
    assert_eq!(
        resource_read["result"]["contents"][0]["mimeType"],
        "text/markdown"
    );
    assert!(
        !resource_read["result"]["contents"][0]["text"]
            .as_str()
            .unwrap()
            .is_empty()
    );

    // Path traversal fails closed with -32602.
    let traversal = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 7,
                "method": "resources/read",
                "params": { "uri": "skill://lody/../genui/SKILL.md" }
            }),
        )
        .await
        .expect("traversal error");
    assert_eq!(traversal["error"]["code"], -32602);

    // 5. Batch JSON-RPC lody_help calls: basic index, action+detail=full, legacy wait/timeoutSeconds, batch section.
    let batch = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!([
                {
                    "jsonrpc": "2.0",
                    "id": 10,
                    "method": "tools/call",
                    "params": { "name": "lody_help", "arguments": {} }
                },
                {
                    "jsonrpc": "2.0",
                    "id": 11,
                    "method": "tools/call",
                    "params": {
                        "name": "lody_help",
                        "arguments": { "command": "lody_operation", "action": "get", "detail": "full" }
                    }
                },
                {
                    "jsonrpc": "2.0",
                    "id": 12,
                    "method": "tools/call",
                    "params": {
                        "name": "lody_help",
                        "arguments": { "command": "lody_session_create", "section": "legacy" }
                    }
                },
                {
                    "jsonrpc": "2.0",
                    "id": 13,
                    "method": "tools/call",
                    "params": {
                        "name": "lody_help",
                        "arguments": { "command": "lody_session_chat", "section": "batch" }
                    }
                },
                {
                    "jsonrpc": "2.0",
                    "id": 14,
                    "method": "tools/call",
                    "params": {
                        "name": "lody_help",
                        "arguments": { "command": "lody_session_create", "detail": "summary" }
                    }
                }
            ]),
        )
        .await
        .expect("batch response");
    let replies = batch.as_array().expect("batch array");
    assert_eq!(replies.len(), 5);

    let index = parse_tool_text(&replies[0]);
    assert_eq!(index["commands"].as_array().unwrap().len(), 22);

    let action_full = parse_tool_text(&replies[1]);
    assert_eq!(action_full["command"], "lody_operation");
    assert_eq!(action_full["action"], "get");
    assert!(
        action_full["signature"]
            .as_str()
            .unwrap()
            .contains("operationId")
    );

    let legacy = parse_tool_text(&replies[2]);
    assert!(
        legacy["description"]
            .as_str()
            .unwrap()
            .contains("wait=true")
    );
    assert!(
        legacy["signature"]
            .as_str()
            .unwrap()
            .contains("timeoutSeconds")
    );

    let batch_help = parse_tool_text(&replies[3]);
    assert!(batch_help["signature"].as_str().unwrap().contains("items"));
    assert!(
        batch_help["signature"]
            .as_str()
            .unwrap()
            .contains("defaults")
    );

    // Wire call rejects detail="summary" matching TS Zod enum(["full"]).
    assert_eq!(replies[4]["result"]["isError"], true);

    // 6. Verify lody_help for session manage/settle/create/chat carries the explicit-user-request-only settle contract.
    let help_checks = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!([
                {
                    "jsonrpc": "2.0",
                    "id": 20,
                    "method": "tools/call",
                    "params": { "name": "lody_help", "arguments": { "command": "lody_session_manage" } }
                },
                {
                    "jsonrpc": "2.0",
                    "id": 21,
                    "method": "tools/call",
                    "params": { "name": "lody_help", "arguments": { "command": "lody_session_manage", "action": "settle" } }
                },
                {
                    "jsonrpc": "2.0",
                    "id": 22,
                    "method": "tools/call",
                    "params": { "name": "lody_help", "arguments": { "command": "lody_session_create" } }
                },
                {
                    "jsonrpc": "2.0",
                    "id": 23,
                    "method": "tools/call",
                    "params": { "name": "lody_help", "arguments": { "command": "lody_session_chat" } }
                }
            ]),
        )
        .await
        .expect("settle help batch");
    let help_replies = help_checks.as_array().expect("settle help array");
    let manage_help = parse_tool_text(&help_replies[0]);
    assert!(
        manage_help["summary"]
            .as_str()
            .unwrap()
            .contains("settle (only on explicit user request)")
    );
    assert!(manage_help["description"].as_str().unwrap().contains(
        "only when the user explicitly asks, never automatically after sub-conversations finish"
    ));
    let settle_help = parse_tool_text(&help_replies[1]);
    assert!(
        settle_help["summary"]
            .as_str()
            .unwrap()
            .contains("only when the user explicitly asks")
    );
    assert!(
        settle_help["description"]
            .as_str()
            .unwrap()
            .contains("Use only when the user explicitly asks to settle conversations; do not automatically settle completed sub-conversations on your own.")
    );
    for reply in &help_replies[2..] {
        let doc = parse_tool_text(reply);
        assert!(
            doc["description"]
                .as_str()
                .unwrap()
                .contains(settle_guidance),
            "{} description must include explicit-request-only settle guidance",
            doc["command"]
        );
    }
}

#[tokio::test]
async fn today_and_today_edit_tools_validate_and_dispatch_end_to_end() {
    let svc = RecordingService::new();
    let dispatcher = McpDispatcher::new(svc.clone(), "0.1.0");
    let ctx = test_ctx();

    // Read Today page
    let read_resp = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "lody_today",
                    "arguments": {
                        "action": "read",
                        "arguments": { "date": "2026-12-15", "depth": 3, "limit": 50 }
                    }
                }
            }),
        )
        .await
        .unwrap();
    assert_eq!(read_resp["result"]["isError"], false);
    let read_body = parse_tool_text(&read_resp);
    assert_eq!(read_body["ok"], true);
    assert_eq!(read_body["action"], "read");

    // Search Today notes with mutually exclusive date + last must fail validation before hitting service.
    let bad_search = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "lody_today",
                    "arguments": {
                        "action": "search",
                        "arguments": { "date": "today", "last": "7d" }
                    }
                }
            }),
        )
        .await
        .unwrap();
    assert_eq!(bad_search["result"]["isError"], true);
    assert_eq!(parse_tool_text(&bad_search)["code"], "INVALID_INPUT");

    // Edit Today notes: add, todo, move, rm
    let add_resp = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "lody_today_edit",
                    "arguments": {
                        "action": "add",
                        "arguments": { "text": "Ship 23 MCP tools", "todo": true }
                    }
                }
            }),
        )
        .await
        .unwrap();
    assert_eq!(add_resp["result"]["isError"], false);
    assert_eq!(parse_tool_text(&add_resp)["ok"], true);

    let todo_resp = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "lody_today_edit",
                    "arguments": {
                        "action": "todo",
                        "arguments": { "refs": ["0@1"] }
                    }
                }
            }),
        )
        .await
        .unwrap();
    assert_eq!(todo_resp["result"]["isError"], false);

    // Move without under/before/after must fail validation.
    let bad_move = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {
                    "name": "lody_today_edit",
                    "arguments": {
                        "action": "move",
                        "arguments": { "refs": ["0@1"] }
                    }
                }
            }),
        )
        .await
        .unwrap();
    assert_eq!(bad_move["result"]["isError"], true);
    assert_eq!(parse_tool_text(&bad_move)["code"], "INVALID_INPUT");

    let calls = svc.calls.lock().unwrap();
    assert_eq!(calls.today_reads.len(), 1);
    assert_eq!(calls.today_edits.len(), 2);
    assert_eq!(calls.today_edits[1].1["mode"], "toggle");
}

#[tokio::test]
async fn feedback_tool_submits_rejects_secrets_and_fails_closed_without_cloud() {
    let svc = RecordingService::new();
    let dispatcher = McpDispatcher::new(svc.clone(), "0.9.0-test");
    let ctx = test_ctx();

    // Valid feedback succeeds.
    let ok_resp = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "lody_feedback",
                    "arguments": { "feedback": "  Please add keyboard shortcuts for Today folding.  " }
                }
            }),
        )
        .await
        .unwrap();
    assert_eq!(ok_resp["result"]["isError"], false);
    assert_eq!(parse_tool_text(&ok_resp)["feedbackId"], "fb_12345");
    {
        let calls = svc.calls.lock().unwrap();
        assert_eq!(calls.feedbacks.len(), 1);
        assert_eq!(
            calls.feedbacks[0].0,
            "Please add keyboard shortcuts for Today folding."
        );
        assert_eq!(calls.feedbacks[0].1, "0.9.0-test");
    }

    // Secret-bearing feedback is rejected before calling service.
    for secret_sample in [
        "Use Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 to auth",
        "My key is sk-live1234567890abcdef",
        "password: supersecretvalue123",
        "-----BEGIN RSA PRIVATE KEY-----\nMIIE",
    ] {
        let secret_resp = dispatcher
            .dispatch_jsonrpc(
                &ctx,
                json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {
                        "name": "lody_feedback",
                        "arguments": { "feedback": secret_sample }
                    }
                }),
            )
            .await
            .unwrap();
        assert_eq!(secret_resp["result"]["isError"], true);
        let body = parse_tool_text(&secret_resp);
        assert_eq!(body["code"], "INVALID_INPUT");
        assert!(body["error"].as_str().unwrap().contains("secret"));
    }

    // Fail-closed without cloud connection returns structured CAPABILITY_UNAVAILABLE error.
    let offline_dispatcher = McpDispatcher::new(Arc::new(FailClosedService), "0.9.0-test");
    let offline_resp = offline_dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "lody_feedback",
                    "arguments": { "feedback": "Offline feedback test" }
                }
            }),
        )
        .await
        .unwrap();
    assert_eq!(offline_resp["result"]["isError"], true);
    let offline_body = parse_tool_text(&offline_resp);
    assert_eq!(offline_body["ok"], false);
    assert_eq!(offline_body["code"], "CAPABILITY_UNAVAILABLE");
}

#[tokio::test]
async fn simulator_preview_sanitizes_handles_and_reports_host_unavailability() {
    let svc = RecordingService::new();
    let dispatcher = McpDispatcher::new(svc.clone(), "0.1.0");
    let ctx = test_ctx();

    // Android list + start succeed and strip viewerUrl/transport from preview handle.
    let list_resp = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "lody_simulator_preview",
                    "arguments": { "platform": "android", "action": "list" }
                }
            }),
        )
        .await
        .unwrap();
    assert_eq!(list_resp["result"]["isError"], false);
    let list_body = parse_tool_text(&list_resp);
    assert_eq!(list_body["success"], true);
    assert_eq!(list_body["devices"][0]["id"], "Pixel_9_API_35");

    let start_resp = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "lody_simulator_preview",
                    "arguments": { "platform": "android", "action": "start", "id": "Pixel_9_API_35" }
                }
            }),
        )
        .await
        .unwrap();
    assert_eq!(start_resp["result"]["isError"], false);
    let start_body = parse_tool_text(&start_resp);
    assert_eq!(
        start_body["preview"],
        json!({ "operationId": "op-sim-1", "id": "Pixel_9_API_35", "phase": "booting" })
    );
    assert!(start_body["preview"].get("viewerUrl").is_none());
    assert!(start_body["preview"].get("transport").is_none());

    // Stop without operationId fails validation.
    let bad_stop = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "lody_simulator_preview",
                    "arguments": { "platform": "android", "action": "stop" }
                }
            }),
        )
        .await
        .unwrap();
    assert_eq!(bad_stop["result"]["isError"], true);
    assert_eq!(parse_tool_text(&bad_stop)["code"], "INVALID_INPUT");

    // Host without simulator capability (e.g. headless Linux/Tonbo or missing SDK) returns TS-consistent structured error, never misleading success.
    let unavailable_dispatcher = McpDispatcher::new(Arc::new(FailClosedService), "0.1.0");
    let unavail_resp = unavailable_dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "lody_simulator_preview",
                    "arguments": { "platform": "android", "action": "list" }
                }
            }),
        )
        .await
        .unwrap();
    assert_eq!(unavail_resp["result"]["isError"], true);
    let unavail_body = parse_tool_text(&unavail_resp);
    assert_eq!(unavail_body["success"], false);
    assert!(
        unavail_body["error"]
            .as_str()
            .unwrap()
            .contains("Unable to control Android Emulator")
    );
    assert!(
        unavail_body["note"]
            .as_str()
            .unwrap()
            .contains("Android Emulator panel")
    );
}

#[tokio::test]
async fn schedule_propose_forwards_destination_and_target_fields() {
    let svc = RecordingService::new();
    let dispatcher = McpDispatcher::new(svc.clone(), "0.1.0");
    let ctx = test_ctx();

    // 1. own_session + full target (machineId, agentConfigId, agentRoleId, project, projectId)
    let resp1 = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "lody_schedule",
                    "arguments": {
                        "action": "propose",
                        "arguments": {
                            "requestId": "req_1",
                            "title": "Daily triage",
                            "prompt": "Check open PRs",
                            "rule": { "kind": "daily", "hour": 9, "minute": 0 },
                            "destination": { "kind": "own_session" },
                            "target": {
                                "machineId": "mach-remote-1",
                                "agentConfigId": "cfg-claude",
                                "agentRoleId": "role-reviewer",
                                "projectId": "proj-local-1",
                                "project": {
                                    "kind": "local",
                                    "localProjectId": "proj-local-1",
                                    "branch": "main",
                                    "useWorktree": true
                                }
                            }
                        }
                    }
                }
            }),
        )
        .await
        .unwrap();
    assert_eq!(resp1["result"]["isError"], false);

    // 2. existing_session destination
    let resp2 = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "lody_schedule",
                    "arguments": {
                        "action": "propose",
                        "arguments": {
                            "requestId": "req_2",
                            "title": "Hourly check",
                            "prompt": "Report status",
                            "rule": { "kind": "hours", "every": 1 },
                            "destination": { "kind": "existing_session", "sessionId": "sess-existing-9" }
                        }
                    }
                }
            }),
        )
        .await
        .unwrap();
    assert_eq!(resp2["result"]["isError"], false);

    // 3. Invalid existing_session without sessionId is rejected.
    let bad_dest = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "lody_schedule",
                    "arguments": {
                        "action": "propose",
                        "arguments": {
                            "requestId": "req_3",
                            "title": "Bad",
                            "prompt": "Bad",
                            "rule": { "kind": "manual" },
                            "destination": { "kind": "existing_session" }
                        }
                    }
                }
            }),
        )
        .await
        .unwrap();
    assert_eq!(bad_dest["result"]["isError"], true);
    assert_eq!(parse_tool_text(&bad_dest)["code"], "INVALID_INPUT");

    let calls = svc.calls.lock().unwrap();
    assert_eq!(calls.schedule_proposals.len(), 2);
    assert_eq!(
        calls.schedule_proposals[0].2,
        Some(json!({ "kind": "own_session" }))
    );
    assert_eq!(
        calls.schedule_proposals[0].3,
        Some(json!({
            "machineId": "mach-remote-1",
            "agentConfigId": "cfg-claude",
            "agentRoleId": "role-reviewer",
            "projectId": "proj-local-1",
            "project": {
                "kind": "local",
                "localProjectId": "proj-local-1",
                "branch": "main",
                "useWorktree": true
            }
        }))
    );
    assert_eq!(
        calls.schedule_proposals[1].2,
        Some(json!({ "kind": "existing_session", "sessionId": "sess-existing-9" }))
    );
}
