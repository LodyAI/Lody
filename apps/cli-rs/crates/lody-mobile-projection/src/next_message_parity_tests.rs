use super::*;
use serde_json::json;

#[test]
fn parity_preserves_tool_call_permission_details_diffs_tokens_and_bumps_version_on_live_updates() {
    let mut entry = json!({
        "id": "a-rich-1",
        "role": "assistant",
        "userTurnId": "u-rich-1",
        "status": "processing",
        "finished": false,
        "modelInfo": { "modelId": "claude-opus-4-6", "name": "Claude Opus 4.6" },
        "tokenUsage": {
            "inputTokens": 1200,
            "outputTokens": 350,
            "cacheReadInputTokens": 900,
            "cacheCreationInputTokens": 180,
            "reasoningOutputTokens": 140
        },
        "fileDiff": [
            {
                "filePath": "src/main.rs",
                "add": 12,
                "del": 3,
                "status": "modified",
                "patch": "@@ -1,3 +1,12 @@\n+fn main() {}"
            }
        ],
        "items": [
            {
                "type": "text",
                "text": "Running checks @app.ts",
                "messagePhase": "commentary",
                "spans": [{ "start": 15, "end": 22, "kind": "file", "path": "app.ts" }]
            },
            {
                "type": "tool_call",
                "toolCallId": "tc-perm-1",
                "title": "Run cargo test",
                "kind": "execute",
                "status": "pending",
                "toolName": "Bash",
                "activityKind": "codex_retry",
                "schedulingTimeZone": "Asia/Shanghai",
                "recordedAtMs": 1700000000100u64,
                "startedAtMs": 1700000000200u64,
                "endedAtMs": 1700000000900u64,
                "_meta": { "source": "acp" },
                "rawInput": { "command": "cargo test" },
                "rawOutput": { "exitCode": 0, "stdout": "ok" },
                "locations": [{ "path": "src/main.rs", "line": 42 }],
                "content": [
                    { "type": "terminal_command", "command": "cargo", "args": ["test"] },
                    { "type": "terminal_output", "output": "test result: ok", "exitStatus": { "exitCode": 0 } },
                    { "type": "diff", "path": "src/main.rs", "oldText": "a", "newText": "b" }
                ],
                "permissionRequest": {
                    "requestId": "req-approve-1",
                    "options": [
                        { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" }
                    ],
                    "_meta": { "codex": { "requestUserInput": { "version": 1, "questions": [] } } }
                }
            },
            {
                "type": "plan",
                "entries": [{ "content": "Verify build", "priority": "high", "status": "in_progress" }]
            },
            {
                "type": "system_notice",
                "name": "chat_failed",
                "meta": { "reason": "rate_limit", "retryable": true }
            },
            {
                "type": "worktree_script",
                "phase": "setup",
                "status": "completed",
                "steps": [{ "command": "pnpm install", "status": "completed", "output": "done" }]
            },
            {
                "type": "bot_message",
                "id": "bot-msg-1",
                "body": "PR merged",
                "createdAt": 1700000001000u64
            },
            {
                "type": "future_widget_v9",
                "widgetId": "w-99",
                "label": "Custom widget",
                "localPath": "/Users/secret/should-be-stripped"
            }
        ]
    });

    let rows_before = project_turns(&entry);
    assert_eq!(rows_before.len(), 1);
    let RowDetail::Turn(detail) = rows_before[0].detail.as_ref().expect("turn detail") else {
        panic!("expected Turn detail");
    };
    assert!(detail.has_pending_permission);
    assert_eq!(detail.model_id.as_deref(), Some("claude-opus-4-6"));
    assert_eq!(detail.model_name.as_deref(), Some("Claude Opus 4.6"));
    assert_eq!(detail.input_tokens, Some(1200));
    assert_eq!(detail.output_tokens, Some(350));
    assert_eq!(detail.cache_read_input_tokens, Some(900));
    assert_eq!(detail.cache_creation_input_tokens, Some(180));
    assert_eq!(detail.reasoning_output_tokens, Some(140));
    assert_eq!(detail.file_diff_count, 1);
    assert_eq!(detail.file_diff_add, 12);
    assert_eq!(detail.file_diff_del, 3);

    // summarize_session_facts detects tool_call.permissionRequest and singular fileDiff.
    let facts = summarize_session_facts(
        &SessionId("s-rich".into()),
        std::slice::from_ref(&entry),
        false,
        Sync::Local,
        Coverage::Complete,
        None,
    );
    assert_eq!(
        facts.pending_permission_ids,
        vec!["req-approve-1".to_string()]
    );
    assert_eq!(facts.edited_file_count, 1);

    // FieldTarget::Blocks preserves every display field while stripping host-only localPath.
    let blocks_raw = extract_field_text(
        &entry,
        "a-rich-1",
        rows_before[0].version,
        &FieldTarget::Blocks,
    )
    .expect("blocks");
    assert!(!blocks_raw.contains("/Users/secret"));
    let blocks: Vec<Value> = serde_json::from_str(&blocks_raw).expect("valid blocks json");
    assert_eq!(blocks.len(), 7);
    assert_eq!(blocks[0]["messagePhase"], "commentary");
    assert_eq!(blocks[0]["spans"][0]["path"], "app.ts");
    assert_eq!(blocks[1]["kind"], "toolCall");
    assert_eq!(blocks[1]["id"], "tc-perm-1");
    assert_eq!(blocks[1]["permissionRequest"]["requestId"], "req-approve-1");
    assert_eq!(blocks[1]["rawInput"]["command"], "cargo test");
    assert_eq!(blocks[1]["rawOutput"]["exitCode"], 0);
    assert_eq!(blocks[1]["locations"][0]["path"], "src/main.rs");
    assert_eq!(blocks[1]["content"].as_array().expect("content").len(), 3);
    assert_eq!(blocks[1]["toolName"], "Bash");
    assert_eq!(blocks[1]["activityKind"], "codex_retry");
    assert_eq!(blocks[2]["kind"], "plan");
    assert_eq!(blocks[2]["entries"][0]["content"], "Verify build");
    assert_eq!(blocks[3]["kind"], "system_notice");
    assert_eq!(blocks[3]["meta"]["reason"], "rate_limit");
    assert_eq!(blocks[4]["block"]["type"], "worktree_script");
    assert_eq!(blocks[5]["block"]["type"], "bot_message");
    assert_eq!(blocks[6]["block"]["type"], "future_widget_v9");
    assert_eq!(blocks[6]["block"]["widgetId"], "w-99");
    assert!(blocks[6]["block"].get("localPath").is_none());

    // FieldTarget::FileDiffs reads singular `fileDiff` with `filePath`/`add`/`del`.
    let diffs_raw = extract_field_text(
        &entry,
        "a-rich-1",
        rows_before[0].version,
        &FieldTarget::FileDiffs,
    )
    .expect("file diffs");
    let diffs: Vec<Value> = serde_json::from_str(&diffs_raw).expect("valid diffs json");
    assert_eq!(diffs.len(), 1);
    assert_eq!(diffs[0]["filePath"], "src/main.rs");
    assert_eq!(diffs[0]["add"], 12);
    assert_eq!(diffs[0]["del"], 3);

    // Mutating permission outcome or tool output without changing text bumps project_turns version.
    entry["items"][1]["permissionRequest"]["outcome"] =
        json!({ "outcome": "selected", "optionId": "allow_once" });
    entry["items"][1]["status"] = json!("completed");
    let rows_after = project_turns(&entry);
    assert_ne!(
        rows_before[0].version, rows_after[0].version,
        "permission outcome & tool status updates must bump Turn version for live watch refresh"
    );
    let RowDetail::Turn(detail_after) = rows_after[0].detail.as_ref().expect("detail after") else {
        panic!("expected Turn detail");
    };
    assert!(!detail_after.has_pending_permission);
}

#[test]
fn parity_preserves_subagent_run_and_agent_or_external_authors_via_user_input() {
    let subagent_turn = json!({
        "id": "a-sub-1",
        "role": "assistant",
        "userTurnId": "u-sub-1",
        "author": {
            "v": 1,
            "kind": "agent",
            "sessionId": "s-parent",
            "turnId": "t-origin",
            "name": "Planner Agent",
            "brandId": "claude"
        },
        "items": [
            {
                "type": "subagent_task",
                "taskId": "task-42",
                "status": "completed",
                "taskKind": "subagent",
                "actor": "reviewer",
                "description": "Audit diff",
                "summary": "All clean",
                "usage": { "totalTokens": 500, "toolUses": 3, "durationMs": 1200 },
                "run": {
                    "sessionId": "s-child-42",
                    "snapshot": { "status": "completed" },
                    "progress": { "completedSteps": 2 },
                    "items": [{ "type": "text", "text": "Subagent step output" }]
                }
            }
        ]
    });

    let rows = project_turns(&subagent_turn);
    let RowDetail::Turn(detail) = rows[0].detail.as_ref().expect("turn detail") else {
        panic!("expected Turn detail");
    };
    assert_eq!(detail.author_kind.as_deref(), Some("agent"));
    assert_eq!(detail.author_name.as_deref(), Some("Planner Agent"));
    assert!(detail.has_turn_metadata);

    let blocks_raw = extract_field_text(
        &subagent_turn,
        "a-sub-1",
        rows[0].version,
        &FieldTarget::Blocks,
    )
    .expect("blocks");
    let blocks: Vec<Value> = serde_json::from_str(&blocks_raw).expect("blocks json");
    assert_eq!(blocks[0]["kind"], "subagent_task");
    assert_eq!(blocks[0]["taskId"], "task-42");
    assert_eq!(blocks[0]["sessionId"], "s-child-42");
    assert_eq!(blocks[0]["actor"], "reviewer");
    assert_eq!(blocks[0]["run"]["sessionId"], "s-child-42");
    assert_eq!(blocks[0]["run"]["items"][0]["text"], "Subagent step output");

    let run_raw = extract_field_text(
        &subagent_turn,
        "a-sub-1",
        rows[0].version,
        &FieldTarget::SubagentRun {
            session_id: SessionId("s-child-42".into()),
            run_id: "task-42".into(),
        },
    )
    .expect("subagent run");
    let run: Value = serde_json::from_str(&run_raw).expect("run json");
    assert_eq!(run["sessionId"], "s-child-42");
    assert_eq!(run["snapshot"]["status"], "completed");
    assert_eq!(run["items"][0]["text"], "Subagent step output");

    let meta_raw = extract_field_text(
        &subagent_turn,
        "a-sub-1",
        rows[0].version,
        &FieldTarget::UserInput,
    )
    .expect("user input metadata");
    let meta: Value = serde_json::from_str(&meta_raw).expect("meta json");
    assert_eq!(meta["author"]["kind"], "agent");
    assert_eq!(meta["author"]["name"], "Planner Agent");
    assert_eq!(meta["author"]["sessionId"], "s-parent");

    let bot_user_turn = json!({
        "id": "u-ext-1",
        "role": "user",
        "author": {
            "v": 1,
            "kind": "external",
            "source": "github",
            "label": "Dependabot",
            "eventType": "pull_request"
        },
        "inputConfig": {
            "prompt": "Review PR",
            "cliType": "builtin",
            "agentType": "claude",
            "mcpServerIds": ["mcp-1"],
            "secretToken": "must-not-leak"
        },
        "items": [{ "type": "text", "text": "Review PR" }]
    });
    let bot_rows = project_turns(&bot_user_turn);
    let RowDetail::Turn(bot_detail) = bot_rows[0].detail.as_ref().expect("detail") else {
        panic!("expected Turn detail");
    };
    assert_eq!(bot_detail.author_kind.as_deref(), Some("external"));
    assert!(bot_detail.has_turn_metadata);
    let bot_meta_raw = extract_field_text(
        &bot_user_turn,
        "u-ext-1",
        bot_rows[0].version,
        &FieldTarget::UserInput,
    )
    .expect("bot meta");
    assert!(!bot_meta_raw.contains("must-not-leak"));
    let bot_meta: Value = serde_json::from_str(&bot_meta_raw).expect("bot meta json");
    assert_eq!(bot_meta["author"]["kind"], "external");
    assert_eq!(bot_meta["author"]["source"], "github");
    assert_eq!(bot_meta["inputConfig"]["cliType"], "builtin");
    assert_eq!(bot_meta["inputConfig"]["mcpServerIds"][0], "mcp-1");
}
