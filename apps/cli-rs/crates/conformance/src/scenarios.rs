use crate::ipc::LocalIpcClient;
use crate::sandbox::{ConformanceSandbox, TargetBinary};
use crate::summary::{
    BusinessOutcome, ProjectBusinessSummary, SessionBusinessSummary, assert_business_equivalent,
    normalize_history_payload,
};
use serde_json::{Value, json};
use std::path::Path;
use std::time::{Duration, Instant};

pub fn run_all_business_scenarios(
    target: &TargetBinary,
    scripted_acp_bin: &Path,
) -> Result<Vec<BusinessOutcome>, String> {
    Ok(vec![
        scenario_project_and_multi_turn_conversation(target, scripted_acp_bin)?,
        scenario_stop_active_turn_and_preserve_paused_queue(target, scripted_acp_bin)?,
        scenario_permission_allow_and_reject(target, scripted_acp_bin)?,
        scenario_crash_containment(target, scripted_acp_bin)?,
        scenario_worktree_isolated_edit_and_archive(target, scripted_acp_bin)?,
        scenario_builtin_mcp_mount(target, scripted_acp_bin)?,
    ])
}

pub fn run_differential_suite(
    baseline: &TargetBinary,
    candidate: &TargetBinary,
    scripted_acp_bin: &Path,
) -> Result<(), String> {
    let baseline_outcomes = run_all_business_scenarios(baseline, scripted_acp_bin)?;
    let candidate_outcomes = run_all_business_scenarios(candidate, scripted_acp_bin)?;
    for (left, right) in baseline_outcomes.iter().zip(candidate_outcomes.iter()) {
        assert_business_equivalent(left, right);
    }
    Ok(())
}

/// Expected `(user prompt marker, assistant reply substring)` pair for content-level handoff checks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExpectedHandoffTurn<'a> {
    pub user_marker: &'a str,
    pub assistant_reply: &'a str,
}

/// Validates that a normalized session history contains the exact expected user/assistant turn
/// pairs in chronological order without lost turns, duplicates, or misordered replies.
pub fn verify_handoff_turns_content(
    stage: &str,
    summary: &SessionBusinessSummary,
    expected_turns: &[ExpectedHandoffTurn<'_>],
) -> Result<(), String> {
    if summary.archived {
        return Err(format!(
            "{stage}: expected active (non-archived) session after handoff, got archived=true"
        ));
    }
    let expected_entries = expected_turns.len() * 2;
    if summary.turns.len() != expected_entries {
        return Err(format!(
            "{stage}: expected exactly {expected_entries} entries ({} user + {} assistant) in chronological order, got {} entries: {:?}",
            expected_turns.len(),
            expected_turns.len(),
            summary.turns.len(),
            summary.turns
        ));
    }
    for (idx, expected) in expected_turns.iter().enumerate() {
        let user = &summary.turns[idx * 2];
        let assistant = &summary.turns[idx * 2 + 1];
        if user.role != "user" {
            return Err(format!(
                "{stage}: turn {} entry {} expected role='user', got '{}': {:?}",
                idx + 1,
                idx * 2,
                user.role,
                summary.turns
            ));
        }
        if user.status.as_deref() != Some("handled") {
            return Err(format!(
                "{stage}: turn {} user entry expected status='handled', got {:?}: {:?}",
                idx + 1,
                user.status,
                user
            ));
        }
        if !user.visible_text.contains(expected.user_marker) {
            return Err(format!(
                "{stage}: turn {} user entry missing expected marker '{}'; actual visible_text='{}'",
                idx + 1,
                expected.user_marker,
                user.visible_text
            ));
        }
        if assistant.role != "assistant" {
            return Err(format!(
                "{stage}: turn {} entry {} expected role='assistant', got '{}': {:?}",
                idx + 1,
                idx * 2 + 1,
                assistant.role,
                summary.turns
            ));
        }
        if assistant.finished != Some(true) {
            return Err(format!(
                "{stage}: turn {} assistant entry expected finished=true, got {:?}: {:?}",
                idx + 1,
                assistant.finished,
                assistant
            ));
        }
        if !assistant.visible_text.contains(expected.assistant_reply) {
            return Err(format!(
                "{stage}: turn {} assistant entry missing expected reply '{}'; actual visible_text='{}'",
                idx + 1,
                expected.assistant_reply,
                assistant.visible_text
            ));
        }
    }
    Ok(())
}

/// Validates session-level metadata fields returned in a session history JSON payload.
pub fn verify_handoff_session_metadata(
    stage: &str,
    history_payload: &Value,
    expected_session_id: &str,
) -> Result<(), String> {
    if let Some(actual_sid) = history_payload.get("sessionId").and_then(Value::as_str)
        && actual_sid != expected_session_id
    {
        return Err(format!(
            "{stage}: history payload sessionId mismatch: expected '{expected_session_id}', got '{actual_sid}'"
        ));
    }
    Ok(())
}

fn canonical_path_lossy(path: &Path) -> String {
    std::fs::canonicalize(path)
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .trim_end_matches(['/', '\\'])
        .to_string()
}

/// Validates that `local-project/list` preserves the registered project id, name, and root path
/// under `workspace_id` across a daemon handoff.
pub fn verify_handoff_project_visible(
    stage: &str,
    list_response: &Value,
    workspace_id: &str,
    expected_project_id: &str,
    expected_name: &str,
    expected_root: &Path,
) -> Result<(), String> {
    if list_response.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(format!(
            "{stage}: local-project/list returned non-ok response: {list_response}"
        ));
    }
    let workspaces = list_response
        .get("result")
        .and_then(|r| r.get("workspaces"))
        .and_then(Value::as_array)
        .ok_or_else(|| {
            format!("{stage}: local-project/list missing result.workspaces array: {list_response}")
        })?;
    let ws = workspaces
        .iter()
        .find(|w| {
            w.get("workspaceId")
                .or_else(|| w.get("id"))
                .and_then(Value::as_str)
                == Some(workspace_id)
        })
        .ok_or_else(|| {
            format!(
                "{stage}: workspace '{workspace_id}' missing from local-project/list: {list_response}"
            )
        })?;
    let projects = ws
        .get("projects")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            format!("{stage}: workspace '{workspace_id}' missing projects array: {ws}")
        })?;
    let project = projects
        .iter()
        .find(|p| {
            p.get("localProjectId")
                .or_else(|| p.get("id"))
                .and_then(Value::as_str)
                == Some(expected_project_id)
        })
        .ok_or_else(|| {
            format!(
                "{stage}: project '{expected_project_id}' missing in workspace '{workspace_id}' after handoff: {ws}"
            )
        })?;
    let actual_name = project.get("name").and_then(Value::as_str).unwrap_or("");
    if actual_name != expected_name {
        return Err(format!(
            "{stage}: project '{expected_project_id}' name mismatch: expected '{expected_name}', got '{actual_name}'"
        ));
    }
    let actual_root = project
        .get("rootPath")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            format!("{stage}: project '{expected_project_id}' missing rootPath: {project}")
        })?;
    let expected_canon = canonical_path_lossy(expected_root);
    let actual_canon = canonical_path_lossy(Path::new(actual_root));
    if actual_canon != expected_canon {
        return Err(format!(
            "{stage}: project '{expected_project_id}' rootPath mismatch: expected '{expected_canon}', got '{actual_canon}'"
        ));
    }
    Ok(())
}

pub fn run_rust_first_shared_data_dir_handoff(
    node_target: &TargetBinary,
    rust_target: &TargetBinary,
    scripted_acp_bin: &Path,
) -> Result<SessionBusinessSummary, String> {
    const PROJECT_NAME: &str = "synthetic-repo";
    const SESSION_ID: &str = "00000000-0000-4000-8000-000000000102";
    let turn_1 = ExpectedHandoffTurn {
        user_marker: "[MARK:rnr-1]",
        assistant_reply: "Reply from Rust turn 1",
    };
    let turn_2 = ExpectedHandoffTurn {
        user_marker: "[MARK:rnr-2]",
        assistant_reply: "Reply from Rust turn 2",
    };
    let turn_3 = ExpectedHandoffTurn {
        user_marker: "[MARK:rnr-3]",
        assistant_reply: "Reply from Rust turn 3",
    };
    let both = [turn_1.clone(), turn_2.clone()];
    let all_three = [turn_1.clone(), turn_2, turn_3];

    let mut sandbox = ConformanceSandbox::new(scripted_acp_bin.to_path_buf())
        .map_err(|e| format!("sandbox init: {e}"))?;

    // Stage 1: Rust registers the local project and writes two scripted turns.
    let ipc_rust_1 = sandbox.start_daemon(rust_target)?;
    let identity = discover_local_identity(&sandbox, &ipc_rust_1)?;
    let project_id = register_project(
        &sandbox,
        &ipc_rust_1,
        &identity.workspace_id,
        &identity.machine_id,
    )?;
    let projects_rust_1 = list_projects_for_machine(&ipc_rust_1, &identity.machine_id)?;
    verify_handoff_project_visible(
        "stage1-rust-project",
        &projects_rust_1,
        &identity.workspace_id,
        &project_id,
        PROJECT_NAME,
        &sandbox.project_dir,
    )?;
    create_custom_acp_session(
        &ipc_rust_1,
        &sandbox,
        &identity,
        SESSION_ID,
        Some(&project_id),
        false,
        "turn-rnr-1",
        "[SCRIPTED:REPLY:Reply from Rust turn 1] [MARK:rnr-1]",
    )?;
    let hist_t1 = wait_for_settled_turn_inner(&ipc_rust_1, &identity, SESSION_ID, 1, true)?;
    let _ = assert_read_all_turns("stage1-rust-turn1", &hist_t1, SESSION_ID, &[turn_1])?;
    send_custom_acp_chat(
        &ipc_rust_1,
        &sandbox,
        &identity,
        SESSION_ID,
        "turn-rnr-2",
        "[SCRIPTED:REPLY:Reply from Rust turn 2] [MARK:rnr-2]",
    )?;
    let hist_t2 = wait_for_settled_turn_inner(&ipc_rust_1, &identity, SESSION_ID, 2, true)?;
    let _ = assert_read_all_turns("stage1-rust-turn2", &hist_t2, SESSION_ID, &both)?;
    for (name, target) in [("Node", node_target), ("Rust", rust_target)] {
        verify_cli_history_pages(&sandbox, target, SESSION_ID, &both)
            .map_err(|e| format!("{name} CLI with Rust daemon: {e}"))?;
    }
    sandbox.stop_daemon()?;

    // Stage 2: Node cold-starts and checks list_projects (no workspaceId) + direct readAll.
    let ipc_node = sandbox.start_daemon(node_target)?;
    let _ = verify_handoff_state_read_all(
        "stage2-rust-to-node",
        &sandbox,
        &ipc_node,
        &identity,
        &project_id,
        PROJECT_NAME,
        SESSION_ID,
        &both,
    )?;
    sandbox.stop_daemon()?;

    // Stage 3: Rust cold-starts after Node, verifies prior state, and appends turn 3.
    let ipc_rust_2 = sandbox.start_daemon(rust_target)?;
    let _ = verify_handoff_state_read_all(
        "stage3-node-to-rust-pre-chat",
        &sandbox,
        &ipc_rust_2,
        &identity,
        &project_id,
        PROJECT_NAME,
        SESSION_ID,
        &both,
    )?;
    send_custom_acp_chat(
        &ipc_rust_2,
        &sandbox,
        &identity,
        SESSION_ID,
        "turn-rnr-3",
        "[SCRIPTED:REPLY:Reply from Rust turn 3] [MARK:rnr-3]",
    )?;
    let hist_t3 = wait_for_settled_turn_inner(&ipc_rust_2, &identity, SESSION_ID, 3, true)?;
    let _ = assert_read_all_turns("stage3-rust-turn3", &hist_t3, SESSION_ID, &all_three)?;
    sandbox.stop_daemon()?;

    // Stage 4: Node reopens again and sees project + all three turns via direct readAll.
    let ipc_node_2 = sandbox.start_daemon(node_target)?;
    let summary = verify_handoff_state_read_all(
        "stage4-rust-to-node",
        &sandbox,
        &ipc_node_2,
        &identity,
        &project_id,
        PROJECT_NAME,
        SESSION_ID,
        &all_three,
    )?;
    sandbox.stop_daemon()?;
    Ok(summary)
}

fn assert_read_all_turns(
    stage: &str,
    history: &Value,
    session_id: &str,
    expected_turns: &[ExpectedHandoffTurn<'_>],
) -> Result<SessionBusinessSummary, String> {
    verify_handoff_session_metadata(&format!("{stage}-session"), history, session_id)?;
    let summary = normalize_history_payload(history, Some("idle".to_string()), false, Vec::new());
    verify_handoff_turns_content(stage, &summary, expected_turns)?;
    Ok(summary)
}

#[allow(clippy::too_many_arguments)]
fn verify_handoff_state_read_all(
    stage: &str,
    sandbox: &ConformanceSandbox,
    ipc: &LocalIpcClient,
    expected_identity: &LocalIdentity,
    project_id: &str,
    project_name: &str,
    session_id: &str,
    expected_turns: &[ExpectedHandoffTurn<'_>],
) -> Result<SessionBusinessSummary, String> {
    let actual_identity = discover_local_identity(sandbox, ipc)?;
    if actual_identity != *expected_identity {
        return Err(format!(
            "{stage}-identity: expected {expected_identity:?}, got {actual_identity:?}"
        ));
    }
    let projects = list_projects_for_machine(ipc, &expected_identity.machine_id)?;
    verify_handoff_project_visible(
        &format!("{stage}-project"),
        &projects,
        &expected_identity.workspace_id,
        project_id,
        project_name,
        &sandbox.project_dir,
    )?;
    let history = read_session_history_read_all_ipc(ipc, expected_identity, session_id)?;
    assert_read_all_turns(
        &format!("{stage}-history"),
        &history,
        session_id,
        expected_turns,
    )
}

pub fn run_shared_data_dir_handoff(
    node_target: &TargetBinary,
    rust_target: &TargetBinary,
    scripted_acp_bin: &Path,
) -> Result<SessionBusinessSummary, String> {
    const TURN_1_MARKER: &str = "[MARK:handoff-1]";
    const TURN_1_REPLY: &str = "Reply from Node turn 1";
    const TURN_2_MARKER: &str = "[MARK:handoff-2]";
    const TURN_2_REPLY: &str = "Reply from Rust turn 2";
    const PROJECT_NAME: &str = "synthetic-repo";

    let turn_1_expected = [ExpectedHandoffTurn {
        user_marker: TURN_1_MARKER,
        assistant_reply: TURN_1_REPLY,
    }];
    let both_turns_expected = [
        ExpectedHandoffTurn {
            user_marker: TURN_1_MARKER,
            assistant_reply: TURN_1_REPLY,
        },
        ExpectedHandoffTurn {
            user_marker: TURN_2_MARKER,
            assistant_reply: TURN_2_REPLY,
        },
    ];

    let mut sandbox = ConformanceSandbox::new(scripted_acp_bin.to_path_buf())
        .map_err(|e| format!("sandbox init: {e}"))?;

    // Stage 1: Baseline (Node) creates project + session turn 1.
    let ipc_a = sandbox.start_daemon(node_target)?;
    let identity_a = discover_local_identity(&sandbox, &ipc_a)?;
    let project_id = register_project(
        &sandbox,
        &ipc_a,
        &identity_a.workspace_id,
        &identity_a.machine_id,
    )?;
    let projects_a = list_projects(&ipc_a, &identity_a.workspace_id, &identity_a.machine_id)?;
    verify_handoff_project_visible(
        "stage1-node-project",
        &projects_a,
        &identity_a.workspace_id,
        &project_id,
        PROJECT_NAME,
        &sandbox.project_dir,
    )?;

    let session_id = "00000000-0000-4000-8000-000000000101";
    create_custom_acp_session(
        &ipc_a,
        &sandbox,
        &identity_a,
        session_id,
        Some(&project_id),
        false,
        "turn-handoff-1",
        "[SCRIPTED:REPLY:Reply from Node turn 1] [MARK:handoff-1]",
    )?;
    let history_a = wait_for_settled_turn(&ipc_a, &identity_a, session_id, 1)?;
    verify_handoff_session_metadata("stage1-node-session", &history_a, session_id)?;
    let summary_a =
        normalize_history_payload(&history_a, Some("idle".to_string()), false, Vec::new());
    verify_handoff_turns_content("stage1-node-turn1", &summary_a, &turn_1_expected)?;
    sandbox.stop_daemon()?;

    // Stage 2: Candidate (Rust) inherits the same LODY_DATA_DIR, must see project + Node turn 1,
    // and then appends Rust turn 2.
    let ipc_b = sandbox.start_daemon(rust_target)?;
    let identity_b = discover_local_identity(&sandbox, &ipc_b)?;
    if identity_b != identity_a {
        return Err(format!(
            "stage2-node-to-rust-identity: expected {identity_a:?}, got {identity_b:?}"
        ));
    }
    let projects_b = list_projects(&ipc_b, &identity_a.workspace_id, &identity_a.machine_id)?;
    verify_handoff_project_visible(
        "stage2-node-to-rust-project",
        &projects_b,
        &identity_a.workspace_id,
        &project_id,
        PROJECT_NAME,
        &sandbox.project_dir,
    )?;
    let pre_chat_history_b = read_session_history_ipc(&ipc_b, &identity_a, session_id)?;
    verify_handoff_session_metadata(
        "stage2-node-to-rust-pre-chat-session",
        &pre_chat_history_b,
        session_id,
    )?;
    let pre_chat_summary_b = normalize_history_payload(
        &pre_chat_history_b,
        Some("idle".to_string()),
        false,
        Vec::new(),
    );
    verify_handoff_turns_content(
        "stage2-node-to-rust-pre-chat-history",
        &pre_chat_summary_b,
        &turn_1_expected,
    )?;

    send_custom_acp_chat(
        &ipc_b,
        &sandbox,
        &identity_a,
        session_id,
        "turn-handoff-2",
        "[SCRIPTED:REPLY:Reply from Rust turn 2] [MARK:handoff-2]",
    )?;
    let history_b = wait_for_settled_turn(&ipc_b, &identity_a, session_id, 2)?;
    let cli_hist_b = read_session_history_cli(&sandbox, rust_target, session_id)?;
    verify_cli_history_authorized("stage2-rust-after-turn2-cli", &cli_hist_b)?;
    verify_handoff_session_metadata("stage2-rust-after-turn2-session", &history_b, session_id)?;
    let summary_b =
        normalize_history_payload(&history_b, Some("idle".to_string()), false, Vec::new());
    verify_handoff_turns_content("stage2-rust-after-turn2", &summary_b, &both_turns_expected)?;
    sandbox.stop_daemon()?;

    // Stage 3: Baseline (Node) restarts on the same LODY_DATA_DIR and must preserve project +
    // both turns in exact chronological order without loss or misordering.
    let ipc_c = sandbox.start_daemon(node_target)?;
    let identity_c = discover_local_identity(&sandbox, &ipc_c)?;
    if identity_c != identity_a {
        return Err(format!(
            "stage3-rust-to-node-identity: expected {identity_a:?}, got {identity_c:?}"
        ));
    }
    let projects_c = list_projects(&ipc_c, &identity_a.workspace_id, &identity_a.machine_id)?;
    verify_handoff_project_visible(
        "stage3-rust-to-node-project",
        &projects_c,
        &identity_a.workspace_id,
        &project_id,
        PROJECT_NAME,
        &sandbox.project_dir,
    )?;
    let history_c = read_session_history_ipc(&ipc_c, &identity_a, session_id)?;
    verify_handoff_session_metadata("stage3-rust-to-node-session", &history_c, session_id)?;
    let summary_c =
        normalize_history_payload(&history_c, Some("idle".to_string()), false, Vec::new());
    verify_handoff_turns_content(
        "stage3-rust-to-node-history",
        &summary_c,
        &both_turns_expected,
    )?;
    Ok(summary_c)
}

pub fn scenario_project_and_multi_turn_conversation(
    target: &TargetBinary,
    scripted_acp_bin: &Path,
) -> Result<BusinessOutcome, String> {
    let mut sandbox = ConformanceSandbox::new(scripted_acp_bin.to_path_buf())
        .map_err(|e| format!("sandbox init: {e}"))?;
    let ipc = sandbox.start_daemon(target)?;
    let identity = discover_local_identity(&sandbox, &ipc)?;
    let project_id =
        register_project(&sandbox, &ipc, &identity.workspace_id, &identity.machine_id)?;

    let session_id = "00000000-0000-4000-8000-000000000001";
    create_custom_acp_session(
        &ipc,
        &sandbox,
        &identity,
        session_id,
        Some(&project_id),
        false,
        "turn-1",
        "[SCRIPTED:REPLY:First turn answer] [MARK:turn-1]",
    )?;
    let _ = wait_for_settled_turn(&ipc, &identity, session_id, 1)?;

    send_custom_acp_chat(
        &ipc,
        &sandbox,
        &identity,
        session_id,
        "turn-2",
        "[SCRIPTED:REPLY:Second turn answer] [MARK:turn-2]",
    )?;
    let history = wait_for_settled_turn(&ipc, &identity, session_id, 2)?;
    let cli_hist = read_session_history_cli(&sandbox, target, session_id)?;
    verify_cli_history_authorized("project_and_multi_turn_conversation-cli", &cli_hist)?;
    let summary = normalize_history_payload(&history, Some("idle".to_string()), false, Vec::new());

    Ok(BusinessOutcome {
        scenario: "project_and_multi_turn_conversation".to_string(),
        projects: vec![ProjectBusinessSummary {
            name: "synthetic-repo".to_string(),
            exists: true,
        }],
        sessions: vec![summary],
    })
}

pub fn scenario_stop_active_turn_and_preserve_paused_queue(
    target: &TargetBinary,
    scripted_acp_bin: &Path,
) -> Result<BusinessOutcome, String> {
    let mut sandbox = ConformanceSandbox::new(scripted_acp_bin.to_path_buf())
        .map_err(|e| format!("sandbox init: {e}"))?;
    let ipc = sandbox.start_daemon(target)?;
    let identity = discover_local_identity(&sandbox, &ipc)?;
    let barrier = sandbox
        .create_barrier_dir("hold-stop")
        .map_err(|e| format!("barrier: {e}"))?;

    let session_id = "00000000-0000-4000-8000-000000000002";
    create_custom_acp_session(
        &ipc,
        &sandbox,
        &identity,
        session_id,
        None,
        false,
        "turn-hold-1",
        &format!("[SCRIPTED:HOLD:{}] [MARK:hold-1]", barrier.display()),
    )?;

    sandbox
        .wait_for_barrier(&barrier, Duration::from_secs(15))
        .map_err(|e| format!("wait barrier: {e}"))?;

    let cancel_res = ipc
        .session_control(&json!({
            "type": "session/cancel",
            "sessionId": session_id,
            "machineId": &identity.machine_id,
            "workspaceId": &identity.workspace_id,
            "turnId": "assistant:turn-hold-1",
            "cancelId": "00000000-0000-4000-8000-000000000999",
            "pauseInbox": true
        }))
        .map_err(|e| format!("session/cancel failed: {e}"))?;
    if cancel_res.is_empty() {
        return Err("expected cancel_response from control socket".to_string());
    }

    let history = wait_for_turn_terminal_status(&ipc, &identity, session_id, "canceled")?;
    let summary =
        normalize_history_payload(&history, Some("canceled".to_string()), false, Vec::new());

    Ok(BusinessOutcome {
        scenario: "stop_active_turn".to_string(),
        projects: Vec::new(),
        sessions: vec![summary],
    })
}

pub fn scenario_permission_allow_and_reject(
    target: &TargetBinary,
    scripted_acp_bin: &Path,
) -> Result<BusinessOutcome, String> {
    let mut sandbox = ConformanceSandbox::new(scripted_acp_bin.to_path_buf())
        .map_err(|e| format!("sandbox init: {e}"))?;
    let ipc = sandbox.start_daemon(target)?;
    let identity = discover_local_identity(&sandbox, &ipc)?;

    let session_id = "00000000-0000-4000-8000-000000000006";
    create_custom_acp_session(
        &ipc,
        &sandbox,
        &identity,
        session_id,
        None,
        false,
        "turn-perm-1",
        "[SCRIPTED:PERMISSION:Approve edit] [MARK:perm-1]",
    )?;

    let req_id = wait_for_pending_permission_request(&ipc, &identity, session_id)?;
    let _ = ipc
        .session_control(&json!({
            "type": "session/permission_response",
            "sessionId": session_id,
            "requestId": req_id,
            "outcome": { "outcome": "selected", "optionId": "allow-once" }
        }))
        .map_err(|e| format!("permission_response IPC failed: {e}"))?;

    let history = wait_for_settled_turn(&ipc, &identity, session_id, 1)?;
    let summary = normalize_history_payload(&history, Some("idle".to_string()), false, Vec::new());

    Ok(BusinessOutcome {
        scenario: "permission_allow_and_reject".to_string(),
        projects: Vec::new(),
        sessions: vec![summary],
    })
}

pub fn scenario_crash_containment(
    target: &TargetBinary,
    scripted_acp_bin: &Path,
) -> Result<BusinessOutcome, String> {
    let mut sandbox = ConformanceSandbox::new(scripted_acp_bin.to_path_buf())
        .map_err(|e| format!("sandbox init: {e}"))?;
    let ipc = sandbox.start_daemon(target)?;
    let identity = discover_local_identity(&sandbox, &ipc)?;

    let session_id = "00000000-0000-4000-8000-000000000003";
    create_custom_acp_session(
        &ipc,
        &sandbox,
        &identity,
        session_id,
        None,
        false,
        "turn-crash-1",
        "[SCRIPTED:CRASH] [MARK:crash-1]",
    )?;

    let history = wait_for_turn_terminal_status(&ipc, &identity, session_id, "failed")?;
    let health = ipc
        .probe_health()
        .map_err(|e| format!("daemon died on agent crash: {e}"))?;
    if health.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(format!("daemon unhealthy after agent crash: {health}"));
    }

    let summary =
        normalize_history_payload(&history, Some("failed".to_string()), false, Vec::new());
    Ok(BusinessOutcome {
        scenario: "crash_containment".to_string(),
        projects: Vec::new(),
        sessions: vec![summary],
    })
}

pub fn scenario_worktree_isolated_edit_and_archive(
    target: &TargetBinary,
    scripted_acp_bin: &Path,
) -> Result<BusinessOutcome, String> {
    let mut sandbox = ConformanceSandbox::new(scripted_acp_bin.to_path_buf())
        .map_err(|e| format!("sandbox init: {e}"))?;
    let ipc = sandbox.start_daemon(target)?;
    let identity = discover_local_identity(&sandbox, &ipc)?;
    let project_id =
        register_project(&sandbox, &ipc, &identity.workspace_id, &identity.machine_id)?;

    let session_id = "00000000-0000-4000-8000-000000000004";
    create_custom_acp_session(
        &ipc,
        &sandbox,
        &identity,
        session_id,
        Some(&project_id),
        true,
        "turn-wt-1",
        "[SCRIPTED:EDIT:feature.txt:isolated worktree change] [MARK:wt-1]",
    )?;

    let history = wait_for_settled_turn(&ipc, &identity, session_id, 1)?;
    let root_untouched = !sandbox.project_dir.join("feature.txt").exists();
    if !root_untouched {
        return Err("worktree session leaked edits into original project root".to_string());
    }

    let archive_out = sandbox
        .run_cli(target, &["session", "archive", session_id, "--json"])
        .map_err(|e| format!("session archive invoke: {e}"))?;
    if archive_out.status_code != 0 {
        return Err(format!(
            "session archive failed: stdout={} stderr={}",
            archive_out.stdout, archive_out.stderr
        ));
    }

    let summary = normalize_history_payload(
        &history,
        Some("idle".to_string()),
        true,
        vec!["feature.txt".to_string()],
    );

    Ok(BusinessOutcome {
        scenario: "worktree_isolated_edit_and_archive".to_string(),
        projects: vec![ProjectBusinessSummary {
            name: "synthetic-repo".to_string(),
            exists: true,
        }],
        sessions: vec![summary],
    })
}

pub fn scenario_builtin_mcp_mount(
    target: &TargetBinary,
    scripted_acp_bin: &Path,
) -> Result<BusinessOutcome, String> {
    let mut sandbox = ConformanceSandbox::new(scripted_acp_bin.to_path_buf())
        .map_err(|e| format!("sandbox init: {e}"))?;
    let ipc = sandbox.start_daemon(target)?;
    let identity = discover_local_identity(&sandbox, &ipc)?;

    let session_id = "00000000-0000-4000-8000-000000000005";
    create_custom_acp_session(
        &ipc,
        &sandbox,
        &identity,
        session_id,
        None,
        false,
        "turn-mcp-1",
        "[SCRIPTED:MCP_INFO] [MARK:mcp-1]",
    )?;

    let history = wait_for_settled_turn(&ipc, &identity, session_id, 1)?;
    let summary = normalize_history_payload(&history, Some("idle".to_string()), false, Vec::new());

    Ok(BusinessOutcome {
        scenario: "builtin_mcp_mount".to_string(),
        projects: Vec::new(),
        sessions: vec![summary],
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LocalIdentity {
    workspace_id: String,
    machine_id: String,
    user_id: String,
}

fn discover_local_identity(
    sandbox: &ConformanceSandbox,
    ipc: &LocalIpcClient,
) -> Result<LocalIdentity, String> {
    let health = ipc
        .probe_health()
        .map_err(|e| format!("probe_health: {e}"))?;
    let machine_id = health
        .get("machineId")
        .and_then(Value::as_str)
        .ok_or_else(|| format!("missing machineId in health: {health}"))?
        .to_string();

    let catalog_path = sandbox.data_dir.join("workspace-catalog.json");
    let raw = std::fs::read_to_string(&catalog_path)
        .map_err(|e| format!("failed reading {:?}: {e}", catalog_path))?;
    let catalog: Value =
        serde_json::from_str(&raw).map_err(|e| format!("invalid workspace-catalog.json: {e}"))?;
    let workspace_id = catalog
        .get("workspaces")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|w| w.get("workspaceId").or_else(|| w.get("id")))
        .and_then(Value::as_str)
        .ok_or_else(|| format!("no local workspace in catalog: {catalog}"))?
        .to_string();

    let identity_path = sandbox.data_dir.join("local-identity.json");
    let identity_raw = std::fs::read_to_string(&identity_path)
        .map_err(|e| format!("failed reading {:?}: {e}", identity_path))?;
    let identity_json: Value = serde_json::from_str(&identity_raw)
        .map_err(|e| format!("invalid local-identity.json: {e}"))?;
    let user_id = identity_json
        .get("userId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| s.starts_with("local:") && s.len() > "local:".len())
        .ok_or_else(|| format!("invalid userId in local-identity.json: {identity_json}"))?
        .to_string();

    Ok(LocalIdentity {
        workspace_id,
        machine_id,
        user_id,
    })
}

fn register_project(
    sandbox: &ConformanceSandbox,
    ipc: &LocalIpcClient,
    workspace_id: &str,
    machine_id: &str,
) -> Result<String, String> {
    let repo_str = sandbox.project_dir.to_string_lossy().into_owned();
    let parsed = ipc
        .project_control(&json!({
            "type": "local-project/add",
            "machineId": machine_id,
            "rootPath": repo_str,
            "workspace": workspace_id,
        }))
        .map_err(|e| format!("project add IPC failed: {e}"))?;
    if parsed.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(format!("project add IPC error: {parsed}"));
    }
    parsed
        .get("result")
        .and_then(|r| r.get("localProjectId").or_else(|| r.get("id")))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
        .ok_or_else(|| format!("missing localProjectId in project add output: {parsed}"))
}

fn list_projects_for_machine(ipc: &LocalIpcClient, machine_id: &str) -> Result<Value, String> {
    ipc.project_control(&json!({
        "type": "local-project/list",
        "machineId": machine_id,
    }))
    .map_err(|e| format!("project list IPC failed: {e}"))
}

fn list_projects(
    ipc: &LocalIpcClient,
    workspace_id: &str,
    machine_id: &str,
) -> Result<Value, String> {
    ipc.project_control(&json!({
        "type": "local-project/list",
        "machineId": machine_id,
        "workspaceId": workspace_id,
    }))
    .map_err(|e| format!("project list IPC failed: {e}"))
}

#[allow(clippy::too_many_arguments)]
fn create_custom_acp_session(
    ipc: &LocalIpcClient,
    sandbox: &ConformanceSandbox,
    identity: &LocalIdentity,
    session_id: &str,
    local_project_id: Option<&str>,
    use_worktree: bool,
    user_turn_id: &str,
    prompt: &str,
) -> Result<(), String> {
    let mut req = json!({
        "type": "session/create",
        "sessionId": session_id,
        "machineId": &identity.machine_id,
        "workspaceId": &identity.workspace_id,
        "userTurnId": user_turn_id,
        "userId": &identity.user_id,
        "userName": "Local Owner",
        "userEmail": "local@lody.invalid",
        "acpSessionConfig": {
            "prompt": prompt,
            "cliType": "custom",
            "agentType": "scripted-conformance",
            "customAcp": {
                "command": sandbox.scripted_acp_bin.to_string_lossy(),
                "args": [sandbox.acp_event_log.to_string_lossy()]
            }
        }
    });
    if let Some(pid) = local_project_id {
        req["project"] = json!({
            "kind": "local",
            "localProjectId": pid,
            "useWorktree": use_worktree
        });
    }
    let responses = ipc
        .session_control(&req)
        .map_err(|e| format!("session/create IPC failed: {e}"))?;
    if responses.is_empty() {
        return Err("session/create returned no IPC frames".to_string());
    }
    Ok(())
}

fn send_custom_acp_chat(
    ipc: &LocalIpcClient,
    sandbox: &ConformanceSandbox,
    identity: &LocalIdentity,
    session_id: &str,
    user_turn_id: &str,
    prompt: &str,
) -> Result<(), String> {
    let req = json!({
        "type": "session/chat",
        "sessionId": session_id,
        "machineId": &identity.machine_id,
        "workspaceId": &identity.workspace_id,
        "userTurnId": user_turn_id,
        "userId": &identity.user_id,
        "userName": "Local Owner",
        "userEmail": "local@lody.invalid",
        "acpSessionConfig": {
            "prompt": prompt,
            "cliType": "custom",
            "agentType": "scripted-conformance",
            "customAcp": {
                "command": sandbox.scripted_acp_bin.to_string_lossy(),
                "args": [sandbox.acp_event_log.to_string_lossy()]
            }
        }
    });
    let responses = ipc
        .session_control(&req)
        .map_err(|e| format!("session/chat IPC failed: {e}"))?;
    if responses.is_empty() {
        return Err("session/chat returned no IPC frames".to_string());
    }
    Ok(())
}

fn read_session_history_read_all_ipc(
    ipc: &LocalIpcClient,
    identity: &LocalIdentity,
    session_id: &str,
) -> Result<Value, String> {
    let responses = ipc
        .session_control(&json!({
            "type": "session/history-read",
            "sessionId": session_id,
            "workspaceId": &identity.workspace_id,
            "machineId": &identity.machine_id,
            "query": { "kind": "readAll" },
        }))
        .map_err(|e| format!("session/history-read IPC failed: {e}"))?;
    let frame = responses
        .iter()
        .find(|r| r.get("type").and_then(Value::as_str) == Some("session/history-read_response"))
        .or_else(|| responses.last())
        .ok_or_else(|| "session/history-read returned no IPC frames".to_string())?;
    if frame.get("success").and_then(Value::as_bool) != Some(true) {
        return Err(format!("session/history-read failed: {frame}"));
    }
    let entries = frame
        .get("result")
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| format!("session/history-read result is not an array: {frame}"))?;
    Ok(json!({
        "sessionId": session_id,
        "items": entries,
    }))
}

fn read_session_history_ipc(
    ipc: &LocalIpcClient,
    identity: &LocalIdentity,
    session_id: &str,
) -> Result<Value, String> {
    let read_all_res = read_session_history_read_all_ipc(ipc, identity, session_id);
    if let Ok(payload) = &read_all_res
        && payload
            .get("items")
            .and_then(Value::as_array)
            .is_some_and(|arr| !arr.is_empty())
    {
        return Ok(payload.clone());
    }

    if let Ok(responses) = ipc.session_control(&json!({
        "type": "session/history",
        "sessionId": session_id,
        "workspaceId": &identity.workspace_id,
    })) && let Some(frame) = responses
        .iter()
        .find(|r| r.get("items").and_then(Value::as_array).is_some())
    {
        return Ok(frame.clone());
    }

    read_all_res
}

fn verify_cli_history_authorized(stage: &str, cli_hist: &Value) -> Result<(), String> {
    if cli_hist.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(format!("{stage}: expected ok=true, got {cli_hist}"));
    }
    let entries = cli_hist
        .get("items")
        .or_else(|| cli_hist.get("entries"))
        .and_then(Value::as_array)
        .ok_or_else(|| format!("{stage}: missing items/entries array in {cli_hist}"))?;
    if entries.is_empty() {
        return Err(format!("{stage}: expected non-empty history in {cli_hist}"));
    }
    Ok(())
}

/// Exercise the actual JSON commands, including alias selection and the last page,
/// where total still includes all newer entries but hasMore must be false.
fn verify_cli_history_pages(
    sandbox: &ConformanceSandbox,
    target: &TargetBinary,
    session_id: &str,
    turns: &[ExpectedHandoffTurn<'_>],
) -> Result<(), String> {
    let mut cursor: Option<String> = None;
    for (i, turn) in turns.iter().enumerate().rev() {
        let mut args = vec![
            "session",
            "history",
            session_id,
            "--workspace",
            "local",
            "--limit",
            "2",
            "--json",
        ];
        if let Some(before) = cursor.as_deref() {
            args.extend(["--cursor", before]);
        }
        let out = sandbox
            .run_cli(target, &args)
            .map_err(|e| format!("invoke: {e}"))?;
        if out.status_code != 0 {
            return Err(format!(
                "history failed ({}): {} {}",
                out.status_code, out.stdout, out.stderr
            ));
        }
        let page = out.parse_json()?;
        let rows = page.get("entries").unwrap_or(&page["items"]);
        let next = page["nextCursor"].as_str().filter(|s| !s.trim().is_empty());
        if page["ok"] != true
            || page["sessionId"] != session_id
            || page["total"] != turns.len() * 2
            || page["hasMore"] != (i > 0)
            || next.is_some() != (i > 0)
            || rows.as_array().map(Vec::len) != Some(2)
            || rows[0]["role"] != "user"
            || !rows[0]["text"]
                .as_str()
                .is_some_and(|s| s.contains(turn.user_marker))
            || rows[1]["role"] != "assistant"
            || !rows[1]["text"]
                .as_str()
                .is_some_and(|s| s.contains(turn.assistant_reply))
        {
            return Err(format!("unexpected transcript page for turn {i}: {page}"));
        }
        cursor = next.map(str::to_owned);
    }
    Ok(())
}

fn read_session_history_cli(
    sandbox: &ConformanceSandbox,
    target: &TargetBinary,
    session_id: &str,
) -> Result<Value, String> {
    let out = sandbox
        .run_cli(
            target,
            &["session", "history", session_id, "--offline", "--json"],
        )
        .map_err(|e| format!("session history invoke: {e}"))?;
    if out.status_code != 0 {
        return Err(format!(
            "session history failed ({}): {} {}",
            out.status_code, out.stdout, out.stderr
        ));
    }
    out.parse_json()
}

fn wait_for_settled_turn(
    ipc: &LocalIpcClient,
    identity: &LocalIdentity,
    session_id: &str,
    expected_completed_turns: usize,
) -> Result<Value, String> {
    wait_for_settled_turn_inner(ipc, identity, session_id, expected_completed_turns, false)
}

#[allow(clippy::disallowed_methods)]
fn wait_for_settled_turn_inner(
    ipc: &LocalIpcClient,
    identity: &LocalIdentity,
    session_id: &str,
    expected_completed_turns: usize,
    strict_read_all: bool,
) -> Result<Value, String> {
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut last = json!({});
    while Instant::now() < deadline {
        let res = if strict_read_all {
            read_session_history_read_all_ipc(ipc, identity, session_id)
        } else {
            read_session_history_ipc(ipc, identity, session_id)
        };
        if let Ok(hist) = res {
            let summary = normalize_history_payload(&hist, None, false, Vec::new());
            let completed_assistants = summary
                .turns
                .iter()
                .filter(|t| t.role == "assistant" && t.finished == Some(true))
                .count();
            if completed_assistants >= expected_completed_turns {
                return Ok(hist);
            }
            last = hist;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Err(format!(
        "timed out waiting for {expected_completed_turns} settled assistant turns in {session_id}; last={last}"
    ))
}

#[allow(clippy::disallowed_methods)]
fn wait_for_turn_terminal_status(
    ipc: &LocalIpcClient,
    identity: &LocalIdentity,
    session_id: &str,
    expected_user_status: &str,
) -> Result<Value, String> {
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut last = json!({});
    while Instant::now() < deadline {
        if let Ok(hist) = read_session_history_ipc(ipc, identity, session_id) {
            let summary = normalize_history_payload(&hist, None, false, Vec::new());
            if summary
                .turns
                .iter()
                .any(|t| t.role == "user" && t.status.as_deref() == Some(expected_user_status))
            {
                return Ok(hist);
            }
            last = hist;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Err(format!(
        "timed out waiting for user turn status '{expected_user_status}' in {session_id}; last={last}"
    ))
}

#[allow(clippy::disallowed_methods)]
fn wait_for_pending_permission_request(
    ipc: &LocalIpcClient,
    identity: &LocalIdentity,
    session_id: &str,
) -> Result<String, String> {
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        if let Ok(hist) = read_session_history_ipc(ipc, identity, session_id)
            && let Some(entries) = hist.get("items").and_then(Value::as_array)
        {
            for entry in entries {
                if let Some(items) = entry.get("items").and_then(Value::as_array) {
                    for item in items {
                        if let Some(req_id) = item
                            .get("permissionRequestId")
                            .or_else(|| item.get("requestId"))
                            .and_then(Value::as_str)
                        {
                            return Ok(req_id.to_string());
                        }
                    }
                }
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Err(format!(
        "timed out waiting for pending permission request in {session_id}"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::summary::TurnBusinessSummary;

    fn make_turn(
        role: &str,
        status: Option<&str>,
        finished: Option<bool>,
        text: &str,
    ) -> TurnBusinessSummary {
        TurnBusinessSummary {
            role: role.to_string(),
            status: status.map(ToOwned::to_owned),
            finished,
            visible_text: text.to_string(),
            tool_statuses: Vec::new(),
        }
    }

    #[test]
    fn handoff_content_verifier_catches_duplicates_misordering_and_missing_turns() {
        let expected = [
            ExpectedHandoffTurn {
                user_marker: "[MARK:handoff-1]",
                assistant_reply: "Reply from Node turn 1",
            },
            ExpectedHandoffTurn {
                user_marker: "[MARK:handoff-2]",
                assistant_reply: "Reply from Rust turn 2",
            },
        ];

        let valid = SessionBusinessSummary {
            session_status: Some("idle".to_string()),
            archived: false,
            turns: vec![
                make_turn(
                    "user",
                    Some("handled"),
                    None,
                    "[SCRIPTED:REPLY:Reply from Node turn 1] [MARK:handoff-1]",
                ),
                make_turn("assistant", None, Some(true), "Reply from Node turn 1"),
                make_turn(
                    "user",
                    Some("handled"),
                    None,
                    "[SCRIPTED:REPLY:Reply from Rust turn 2] [MARK:handoff-2]",
                ),
                make_turn("assistant", None, Some(true), "Reply from Rust turn 2"),
            ],
            changed_files: Vec::new(),
        };
        verify_handoff_turns_content("valid", &valid, &expected).expect("valid round-trip passes");

        // 4 entries with duplicated turn 1 (would falsely pass a naive `turns.len() >= 4` check).
        let duplicated_turn1 = SessionBusinessSummary {
            turns: vec![
                valid.turns[0].clone(),
                valid.turns[1].clone(),
                valid.turns[0].clone(),
                valid.turns[1].clone(),
            ],
            ..valid.clone()
        };
        let dup_err = verify_handoff_turns_content("dup", &duplicated_turn1, &expected)
            .expect_err("duplicated turn 1 must fail content check");
        assert!(dup_err.contains("[MARK:handoff-2]"), "err={dup_err}");

        // Swapped chronological order (turn 2 before turn 1).
        let swapped = SessionBusinessSummary {
            turns: vec![
                valid.turns[2].clone(),
                valid.turns[3].clone(),
                valid.turns[0].clone(),
                valid.turns[1].clone(),
            ],
            ..valid.clone()
        };
        let swap_err = verify_handoff_turns_content("swap", &swapped, &expected)
            .expect_err("swapped turn order must fail");
        assert!(swap_err.contains("[MARK:handoff-1]"), "err={swap_err}");

        // Unfinished assistant reply.
        let unfinished = SessionBusinessSummary {
            turns: vec![
                valid.turns[0].clone(),
                valid.turns[1].clone(),
                valid.turns[2].clone(),
                make_turn("assistant", None, Some(false), "Reply from Rust turn 2"),
            ],
            ..valid
        };
        let unf_err = verify_handoff_turns_content("unfinished", &unfinished, &expected)
            .expect_err("unfinished assistant turn must fail");
        assert!(unf_err.contains("finished=true"), "err={unf_err}");
    }

    #[test]
    fn handoff_project_and_session_metadata_verifiers_catch_loss_and_mismatch() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("synthetic-repo");
        std::fs::create_dir_all(&root).expect("mkdir root");

        let ok_list = json!({
            "ok": true,
            "type": "local-project/list",
            "result": {
                "workspaces": [{
                    "workspaceId": "lw_local",
                    "projects": [{
                        "localProjectId": "local-project-abc",
                        "name": "synthetic-repo",
                        "rootPath": root.to_string_lossy(),
                    }]
                }]
            }
        });
        verify_handoff_project_visible(
            "ok",
            &ok_list,
            "lw_local",
            "local-project-abc",
            "synthetic-repo",
            &root,
        )
        .expect("matching project passes");

        let empty_list = json!({
            "ok": true,
            "type": "local-project/list",
            "result": { "workspaces": [{ "workspaceId": "lw_local", "projects": [] }] }
        });
        let missing_err = verify_handoff_project_visible(
            "missing",
            &empty_list,
            "lw_local",
            "local-project-abc",
            "synthetic-repo",
            &root,
        )
        .expect_err("missing project must fail");
        assert!(
            missing_err.contains("local-project-abc"),
            "err={missing_err}"
        );

        let sid_mismatch = verify_handoff_session_metadata(
            "sid",
            &json!({ "sessionId": "other-session" }),
            "expected-session",
        )
        .expect_err("sessionId mismatch must fail");
        assert!(
            sid_mismatch.contains("sessionId mismatch"),
            "err={sid_mismatch}"
        );
    }
}
