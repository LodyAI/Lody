use super::*;
use crate::assembly::{DaemonSubsystemConfig, DaemonSubsystemFactory, LocalDaemonSubsystemFactory};
use lody_app_protocol::next::{MachineId, WorkspaceId};
use lody_ports::PortErrorKind;
use lody_ports::{
    ClockPort, IdGeneratorPort, ScheduleDestination, ScheduleMisfirePolicy, ScheduleOverlapPolicy,
    ScheduleRepoPort, ScheduleRetryPolicy, SequentialIdGenerator, StorageLeaseMode, UserId,
};
use serde_json::json;

fn test_owner(ws: &str, user: &str, machine: &str) -> Owner {
    Owner {
        ws: WorkspaceId(ws.to_owned()),
        user: UserId(user.to_owned()),
        machine: MachineId(machine.to_owned()),
    }
}

fn sample_draft(machine_id: &str) -> Value {
    json!({
        "title": "Morning check",
        "machineId": machine_id,
        "trigger": { "kind": "manual" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "retryPolicy": {
            "dispatchMaxAttempts": 3,
            "dispatchMaxAgeMs": 3_600_000
        },
        "agent": { "agentConfigId": "agent-1" },
        "destination": { "kind": "new_session" },
        "prompt": "Check status."
    })
}

fn sample_version() -> Value {
    json!({
        "contentRevision": 1,
        "activationId": "act_1",
        "definitionFingerprint": "fp_1",
        "lastContentActivityId": "req_create_1"
    })
}

fn sample_record(ws: &str, id: &str, owner: &str, machine: &str) -> ScheduleRecord {
    ScheduleRecord {
        schedule_id: id.to_owned(),
        workspace_id: WorkspaceId(ws.to_owned()),
        session_id: None,
        author_user_id: UserId(owner.to_owned()),
        machine_id: MachineId(machine.to_owned()),
        title: "Morning check".to_owned(),
        rule: json!({ "kind": "manual" }),
        prompt_text: "Check status.".to_owned(),
        enabled: true,
        activation_id: "act_1".to_owned(),
        active_from: 100,
        misfire_policy: ScheduleMisfirePolicy::default(),
        overlap_policy: ScheduleOverlapPolicy::default(),
        destination: ScheduleDestination::NewSession,
        retry_policy: ScheduleRetryPolicy::default(),
        adapter_id: "codex".to_owned(),
        definition_fingerprint: "fp_1".to_owned(),
        content_revision: 1,
    }
}

#[test]
fn validates_draft_retry_policy_expected_version_and_secret_rejection() {
    let owner = test_owner("lw_local", "local:alice", "m-local");

    assert!(
        parse_and_validate(
            json!({
                "op": "edit",
                "scheduleId": "sched_1",
                "requestId": "req_1",
                "expectedVersion": sample_version(),
                "draft": sample_draft("m-local")
            }),
            &owner
        )
        .is_ok()
    );

    // Edit without expectedVersion must fail.
    assert!(matches!(
        parse_and_validate(
            json!({
                "op": "edit",
                "scheduleId": "sched_1",
                "requestId": "req_1",
                "draft": sample_draft("m-local")
            }),
            &owner
        ),
        Err(Error::InvalidRequest)
    ));

    // Missing or out-of-range retryPolicy must fail.
    let mut bad_retry = sample_draft("m-local");
    bad_retry["retryPolicy"] = json!({ "dispatchMaxAttempts": 6, "dispatchMaxAgeMs": 1000 });
    assert!(matches!(
        parse_and_validate(
            json!({
                "op": "create",
                "scheduleId": "sched_1",
                "requestId": "req_1",
                "draft": bad_retry
            }),
            &owner
        ),
        Err(Error::InvalidRequest)
    ));

    // Foreign machineId and sensitive ACP option keys must fail closed.
    assert!(matches!(
        parse_and_validate(
            json!({
                "op": "create",
                "scheduleId": "sched_1",
                "requestId": "req_1",
                "draft": sample_draft("m-other")
            }),
            &owner
        ),
        Err(Error::Unauthorized)
    ));
    let mut secret_draft = sample_draft("m-local");
    secret_draft["agent"]["configOptionValues"] = json!({ "apiKey": "sk-secret" });
    assert!(matches!(
        parse_and_validate(
            json!({
                "op": "create",
                "scheduleId": "sched_1",
                "requestId": "req_1",
                "draft": secret_draft
            }),
            &owner
        ),
        Err(Error::InvalidRequest)
    ));

    let mut path_draft = sample_draft("m-local");
    path_draft["project"] = json!({ "kind": "local", "localProjectId": "p1", "path": "/Users/a" });
    assert!(matches!(
        parse_and_validate(
            json!({
                "op": "create",
                "scheduleId": "sched_1",
                "requestId": "req_1",
                "draft": path_draft
            }),
            &owner
        ),
        Err(Error::InvalidRequest)
    ));
}

#[test]
fn projects_full_draft_preserving_hidden_fields_and_blocks_lossy_or_sensitive_defs() {
    let record = sample_record("lw_local", "sched_1", "local:alice", "m-local");

    // Missing full doc must never synthesize a partial draft.
    let (editable, reason, draft) = project_safe_editable_draft(&record, None);
    assert!(!editable);
    assert_eq!(reason, Some("fullDefinitionUnavailable"));
    assert!(draft.is_none());

    // Full definition (including stored metadata keys) preserves project,
    // agent subfields, mcpServerIds, and retryPolicy.
    let full_def = json!({
        "scheduleId": "sched_1",
        "ownerId": "local:alice",
        "enabled": true,
        "activationId": "act_1",
        "activeFrom": 100,
        "createdAt": 100,
        "createdBy": "local:alice",
        "updatedAt": 100,
        "title": "Morning check",
        "machineId": "m-local",
        "trigger": { "kind": "manual" },
        "misfirePolicy": { "kind": "run_once" },
        "overlapPolicy": "queue_one",
        "retryPolicy": { "dispatchMaxAttempts": 4, "dispatchMaxAgeMs": 60_000 },
        "agent": {
            "agentConfigId": "agent-1",
            "agentRole": { "id": "role-1", "name": "Reviewer" },
            "modeId": "plan",
            "modelId": "model-x",
            "configOptionValues": { "fast": true, "effort": "high" }
        },
        "destination": { "kind": "new_session" },
        "project": { "kind": "local", "localProjectId": "proj_9" },
        "mcpServerIds": ["mcp-a", "mcp-b"]
    });
    let (editable, reason, draft) = project_safe_editable_draft(&record, Some((&full_def, false)));
    assert!(editable);
    assert_eq!(reason, None);
    let safe = draft.expect("full safe draft");
    assert_eq!(
        safe.project,
        Some(json!({ "kind": "local", "localProjectId": "proj_9" }))
    );
    assert_eq!(
        safe.mcp_server_ids,
        Some(vec!["mcp-a".to_owned(), "mcp-b".to_owned()])
    );
    assert_eq!(
        safe.agent.get("agentRole"),
        Some(&json!({ "id": "role-1", "name": "Reviewer" }))
    );
    assert_eq!(
        safe.agent.get("configOptionValues"),
        Some(&json!({ "fast": true, "effort": "high" }))
    );
    assert_eq!(safe.retry_policy.dispatch_max_attempts, 4);
    assert_eq!(safe.misfire_policy.kind, "run_once");

    // Unknown hidden field must disable editing rather than dropping it.
    let mut unknown_def = full_def.clone();
    unknown_def["futurePolicy"] = json!({ "strict": true });
    let (editable, reason, draft) =
        project_safe_editable_draft(&record, Some((&unknown_def, false)));
    assert!(!editable);
    assert_eq!(reason, Some("unsupportedHiddenFields"));
    assert!(draft.is_none());

    // Scheduled message payload must stay read-only.
    let (editable, reason, draft) = project_safe_editable_draft(&record, Some((&full_def, true)));
    assert!(!editable);
    assert_eq!(reason, Some("messageScheduleReadOnly"));
    assert!(draft.is_none());

    // Sensitive keys and raw paths must never leak into draft.
    let mut secret_def = full_def.clone();
    secret_def["agent"]["configOptionValues"] = json!({ "authToken": "secret-val" });
    let (editable, reason, draft) =
        project_safe_editable_draft(&record, Some((&secret_def, false)));
    assert!(!editable);
    assert_eq!(reason, Some("sensitiveFieldsPresent"));
    assert!(draft.is_none());
}

#[tokio::test]
async fn real_runtime_enforces_stale_and_blocks_lossy_edit_until_full_doc_exists()
-> Result<(), &'static str> {
    let dir = tempfile::tempdir().expect("tempdir");
    let clock: Arc<dyn ClockPort> = Arc::new(lody_runtime::SystemClock::new());
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
    let mut cfg = DaemonSubsystemConfig::new(dir.path().to_path_buf(), clock, ids);
    cfg.storage_lease_mode = StorageLeaseMode::OnlineHost;
    cfg.use_storage_lease = false;
    cfg.has_isolated_backend_profile = true;
    let started = LocalDaemonSubsystemFactory::new(cfg)
        .start_daemon()
        .await
        .expect("start local daemon");

    let status = started
        .runtime
        .query_async(
            &VerifiedPrincipal::LocalHost {
                caller_pid: None,
                account_id: None,
            },
            AppQuery::DaemonStatus,
        )
        .await
        .expect("daemon status");
    let AppResponse::DaemonStatus(status) = status else {
        return Err("unexpected daemon status");
    };
    let owner = test_owner("lw_test_sched", "local:alice", &status.machine_id.0);
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(owner.user.clone()),
    };

    // Missing schedule on get/edit returns Stale.
    let get_op = parse_and_validate(json!({ "op": "get", "scheduleId": "missing_1" }), &owner)
        .expect("valid get");
    assert_eq!(
        execute_schedule_op(&started.runtime, &caller, &owner, get_op).await,
        Err(Error::Stale)
    );
    let edit_missing = parse_and_validate(
        json!({
            "op": "edit",
            "scheduleId": "missing_1",
            "requestId": "req_e",
            "expectedVersion": sample_version(),
            "draft": sample_draft(owner.machine.0.as_str())
        }),
        &owner,
    )
    .expect("valid edit");
    assert_eq!(
        execute_schedule_op(&started.runtime, &caller, &owner, edit_missing).await,
        Err(Error::Stale)
    );
    Ok(())
}

#[test]
fn real_engine_schedule_repo_lists_pages_without_prompt_and_respects_tombstones() {
    let dir = tempfile::tempdir().expect("tempdir");
    let ws = WorkspaceId("lw_repo_sched".to_owned());
    let hub = lody_engine::LoroEngineHub::open_dir(dir.path(), MachineId("m-local".to_owned()))
        .expect("open hub");
    let repo = lody_engine::EngineScheduleRepo::new(Arc::clone(&hub));
    let registry = loro_repo_engine::RoomKey::flock(format!("{}:sr", ws.0));
    for id in ["s_01", "s_02", "s_03"] {
        hub.flock_put(
            &ws,
            &registry,
            &["schedule", id],
            &json!({
                "scheduleId": id,
                "title": format!("Check {id}"),
                "ownerId": "local:alice",
                "machineId": "m-local",
                "enabled": true,
                "activationId": "act_1",
                "activeFrom": 1000,
                "trigger": { "kind": "manual" },
                "destination": { "kind": "new_session" },
                "agentConfigId": "agent-1",
                "definitionFingerprint": "fp_1",
                "elevatedPermissions": false
            }),
        )
        .expect("put schedule row");
    }
    hub.flock_put(
        &ws,
        &registry,
        &["tombstone", "s_02"],
        &json!({ "scheduleId": "s_02", "actorId": "local:alice", "deletedAt": 2000 }),
    )
    .expect("put tombstone");

    let page1 = repo
        .list_schedule_page(&ws, Some("Check"), 1, 0)
        .expect("page 1");
    assert_eq!(page1.matched, 2);
    assert_eq!(page1.schedules.len(), 1);
    assert_eq!(page1.schedules[0].schedule_id, "s_01");
    assert_eq!(page1.next_offset, Some(1));
    assert!(
        !serde_json::to_string(&page1.schedules[0])
            .expect("json")
            .contains("promptText")
    );
}

#[test]
fn real_engine_schedule_repo_preserves_hidden_fields_checks_expected_version_and_replays() {
    let dir = tempfile::tempdir().expect("tempdir");
    let ws = WorkspaceId("lw_edit_sched".to_owned());
    let owner = UserId("local:alice".to_owned());
    std::fs::write(
        dir.path().join("local-identity.json"),
        json!({ "userId": owner.0 }).to_string(),
    )
    .expect("local identity");
    std::fs::write(
        dir.path().join("workspace-catalog.json"),
        json!({
            "identity": { "userId": owner.0 },
            "machine": { "machineId": "m-local" },
            "workspaces": [{
                "workspaceId": ws.0, "slug": "local", "role": "owner", "state": "active"
            }]
        })
        .to_string(),
    )
    .expect("local catalog");
    let hub = lody_engine::LoroEngineHub::open_dir(dir.path(), MachineId("m-local".to_owned()))
        .expect("open hub");
    // Seed local machine meta, agent config, and local project using the real Flock keys.
    let mf_room = loro_repo_engine::RoomKey::flock(format!("{}:mf:m-local", ws.0));
    hub.flock_put(
        &ws,
        &mf_room,
        &["agentConfig", "agent-1"],
        &json!({ "id": "agent-1", "machineId": "m-local", "cliType": "codex" }),
    )
    .expect("seed agent config");
    hub.flock_put(
        &ws,
        &mf_room,
        &["localProject", "proj_9"],
        &json!({ "id": "proj_9", "name": "Alpha", "rootPath": "/tmp/alpha" }),
    )
    .expect("seed local project");
    let meta_room = loro_repo_engine::RoomKey::meta();
    hub.flock_put(&ws, &meta_room, &["e", "machine-m-local"], &json!(true))
        .expect("seed machine enabled");
    hub.flock_put(
        &ws,
        &meta_room,
        &["m", "machine-m-local", "ownerUserId"],
        &json!(owner.0),
    )
    .expect("seed machine owner");
    hub.flock_put(
        &ws,
        &meta_room,
        &["m", "machine-m-local", "hostType"],
        &json!("user"),
    )
    .expect("seed host type");
    hub.flock_put(
        &ws,
        &meta_room,
        &["m", "machine-m-local", "protocolCapabilities"],
        &json!({ "schedules": 4 }),
    )
    .expect("seed protocol caps");
    let repo = lody_engine::EngineScheduleRepo::new(Arc::clone(&hub));

    let mut initial = sample_draft("m-local");
    initial["agent"] = json!({
        "agentConfigId": "agent-1",
        "modeId": "plan",
        "modelId": "model-x",
        "configOptionValues": { "fast": true }
    });
    initial["project"] = json!({ "kind": "local", "localProjectId": "proj_9" });
    initial["mcpServerIds"] = json!(["mcp-a", "mcp-b"]);
    repo.create_schedule(&ws, &owner, "s_edit", "req_create", &initial)
        .expect("create schedule");

    let view1 = repo
        .get_schedule_definition(&ws, "s_edit")
        .expect("read def")
        .expect("exists");
    assert!(!view1.has_message);
    assert_eq!(
        view1.last_content_activity_id.as_deref(),
        Some("req_create")
    );
    let (editable, reason, safe) =
        project_safe_editable_draft(&view1.record, Some((&view1.definition, view1.has_message)));
    assert!(editable, "reason={reason:?}");
    let safe_val = serde_json::to_value(safe.expect("safe draft")).expect("to_value");
    assert!(!safe_val.to_string().contains("/tmp/alpha"));
    let mut edited = safe_val;
    edited["title"] = json!("Morning check updated");
    let exp1 = ScheduleEditExpectation {
        activation_id: view1.record.activation_id.clone(),
        definition_fingerprint: view1.record.definition_fingerprint.clone(),
        last_content_activity_id: view1.last_content_activity_id.clone(),
    };

    // Matching version succeeds and preserves hidden project/agent/mcpServerIds fields.
    repo.edit_schedule_expected(&ws, &owner, "s_edit", "req_edit_1", &edited, &exp1)
        .expect("versioned edit");
    // Replaying the succeeded requestId with the OLD expected version still succeeds.
    repo.edit_schedule_expected(&ws, &owner, "s_edit", "req_edit_1", &edited, &exp1)
        .expect("idempotent replay");
    // A new requestId with the stale version fails with Conflict.
    let stale_err = repo
        .edit_schedule_expected(&ws, &owner, "s_edit", "req_edit_2", &edited, &exp1)
        .expect_err("stale version rejected");
    assert_eq!(stale_err.kind, PortErrorKind::Conflict);
    // Reusing the old requestId with a different draft fails with Conflict.
    let mut conflict_draft = edited.clone();
    conflict_draft["title"] = json!("Conflicting title");
    let replay_err = repo
        .edit_schedule_expected(&ws, &owner, "s_edit", "req_edit_1", &conflict_draft, &exp1)
        .expect_err("idempotency conflict");
    assert_eq!(replay_err.kind, PortErrorKind::Conflict);

    let view2 = repo
        .get_schedule_definition(&ws, "s_edit")
        .expect("read def after edit")
        .expect("exists");
    assert_eq!(view2.record.title, "Morning check updated");
    assert_eq!(
        view2.last_content_activity_id.as_deref(),
        Some("req_edit_1")
    );
    assert_eq!(
        view2.definition["project"],
        json!({ "kind": "local", "localProjectId": "proj_9" })
    );
    assert_eq!(view2.definition["mcpServerIds"], json!(["mcp-a", "mcp-b"]));
    assert_eq!(view2.definition["agent"]["modeId"], json!("plan"));
    assert_eq!(
        view2.definition["agent"]["configOptionValues"]["fast"],
        json!(true)
    );

    // Paused schedules remain readable via get_schedule_definition and editable without re-enabling.
    repo.pause_schedule(&ws, None, &owner, "s_edit", "req_pause")
        .expect("pause schedule");
    let paused = repo
        .get_schedule_definition(&ws, "s_edit")
        .expect("read paused def")
        .expect("paused exists");
    assert!(!paused.record.enabled);
    let exp_before_pause = ScheduleEditExpectation {
        activation_id: view2.record.activation_id.clone(),
        definition_fingerprint: view2.record.definition_fingerprint.clone(),
        last_content_activity_id: view2.last_content_activity_id.clone(),
    };
    let paused_stale = repo
        .edit_schedule_expected(
            &ws,
            &owner,
            "s_edit",
            "req_edit_after_pause",
            &edited,
            &exp_before_pause,
        )
        .expect_err("stale activation rejected");
    assert_eq!(paused_stale.kind, PortErrorKind::Conflict);
}
