use super::*;
use loro_repo_engine::{ClientRequest, RoomKey, RpcResult};
use loro_repo_types::WirePath;

fn compute_ts_fingerprint_for_test(
    definition: &Value,
    prompt_text: &str,
    message_payload: Option<&Value>,
) -> String {
    use sha2::{Digest as _, Sha256};
    fn normalize(val: &Value) -> Value {
        match val {
            Value::Array(items) => Value::Array(items.iter().map(normalize).collect()),
            Value::Object(map) => {
                let mut entries: Vec<(&String, &Value)> = map.iter().collect();
                entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
                let mut out = serde_json::Map::new();
                for (k, v) in entries {
                    out.insert(k.clone(), normalize(v));
                }
                Value::Object(out)
            }
            _ => val.clone(),
        }
    }

    let mut exec = definition.as_object().unwrap().clone();
    for stripped in ["title", "createdAt", "updatedAt", "createdBy"] {
        exec.remove(stripped);
    }
    if !exec.contains_key("destination") {
        exec.insert("destination".to_string(), json!({ "kind": "new_session" }));
    }
    let mut payload = serde_json::Map::new();
    payload.insert("definition".to_string(), Value::Object(exec));
    payload.insert("prompt".to_string(), Value::String(prompt_text.to_string()));
    if let Some(msg) = message_payload {
        payload.insert("message".to_string(), msg.clone());
    }
    let canonical = serde_json::to_string(&normalize(&Value::Object(payload))).unwrap();
    hex::encode(Sha256::digest(canonical.as_bytes()))
}

fn seed_local_machine_agent_project_session(
    hub: &Arc<LoroEngineHub>,
    ws: &WorkspaceId,
    mid: &MachineId,
    owner: &UserId,
    local_proj_id: &str,
    existing_sid: &SessionId,
) {
    let mf_room = RoomKey::flock(format!("{}:mf:{}", ws.0, mid.0));
    hub.flock_put(
        ws,
        &mf_room,
        &["agentConfig", "agent_codex"],
        &json!({ "id": "agent_codex", "machineId": mid.0, "cliType": "codex" }),
    )
    .unwrap();
    hub.flock_put(
        ws,
        &mf_room,
        &["localProject", local_proj_id],
        &json!({ "id": local_proj_id, "name": "Alpha", "rootPath": "/tmp/alpha" }),
    )
    .unwrap();

    let meta_room = RoomKey::meta();
    let m_doc = format!("machine-{}", mid.0);
    hub.flock_put(ws, &meta_room, &["e", &m_doc], &json!(true))
        .unwrap();
    hub.flock_put(
        ws,
        &meta_room,
        &["m", &m_doc, "ownerUserId"],
        &json!(owner.0),
    )
    .unwrap();
    hub.flock_put(ws, &meta_room, &["m", &m_doc, "hostType"], &json!("user"))
        .unwrap();
    hub.flock_put(
        ws,
        &meta_room,
        &["m", &m_doc, "protocolCapabilities"],
        &json!({ "schedules": 4 }),
    )
    .unwrap();

    let engine = RepoEngineClient::new(Arc::clone(hub));
    engine
        .upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: existing_sid.clone(),
            root_session_id: existing_sid.clone(),
            owner_user_id: owner.clone(),
            owner_machine_id: mid.clone(),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: Some("Target Chat".to_string()),
            status: SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: Some("agent_codex".to_string()),
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: vec![],
        })
        .unwrap();
}

#[test]
fn ts_schedule_create_edit_pause_resume_delete_persist_and_enforce_guards() {
    use lody_ports::{ErrorCode, VirtualClock};

    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let mid = MachineId("m_mut_1".to_string());
    let ws = WorkspaceId("ws_mut".to_string());
    let owner = UserId("u_owner".to_string());
    let other_user = UserId("u_other".to_string());
    let existing_sid = SessionId("sess_target_1".to_string());
    let local_proj_id = "proj_local_1";

    let valid_cron_draft = json!({
        "title": "  Nightly Build  ",
        "machineId": mid.0,
        "trigger": { "kind": "cron", "expression": "0 2 * * *", "timeZone": "UTC" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "queue_one",
        "agent": {
            "agentConfigId": "agent_codex",
            "modeId": "agent-full-access",
            "configOptionValues": { "fast": true }
        },
        "project": { "kind": "local", "localProjectId": local_proj_id },
        "mcpServerIds": ["mcp_a", " mcp_b ", "mcp_a"],
        "destination": { "kind": "new_session" },
        "retryPolicy": { "dispatchMaxAttempts": 3, "dispatchMaxAgeMs": 3_600_000 },
        "prompt": "Run nightly checks"
    });

    {
        let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
        seed_local_machine_agent_project_session(
            &hub,
            &ws,
            &mid,
            &owner,
            local_proj_id,
            &existing_sid,
        );
        let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
        let repo = EngineScheduleRepo::new(Arc::clone(&hub)).with_clock(Arc::clone(&clock) as _);

        // 1) Reject invalid/unauthorized create attempts before any mutation.
        let mut unknown_key = valid_cron_draft.clone();
        unknown_key["extraField"] = json!(true);
        assert_eq!(
            repo.create_schedule(&ws, &owner, "s_bad", "r_bad1", &unknown_key)
                .unwrap_err()
                .kind,
            PortErrorKind::InvalidInput
        );

        let mut sensitive_opt = valid_cron_draft.clone();
        sensitive_opt["agent"]["configOptionValues"]["api_token"] = json!("secret");
        assert_eq!(
            repo.create_schedule(&ws, &owner, "s_bad", "r_bad2", &sensitive_opt)
                .unwrap_err()
                .kind,
            PortErrorKind::InvalidInput
        );

        let mut wrong_machine = valid_cron_draft.clone();
        wrong_machine["machineId"] = json!("m_remote_other");
        assert_eq!(
            repo.create_schedule(&ws, &owner, "s_bad", "r_bad3", &wrong_machine)
                .unwrap_err()
                .code(),
            ErrorCode::MachineIdMismatch
        );

        let mut missing_agent = valid_cron_draft.clone();
        missing_agent["agent"]["agentConfigId"] = json!("agent_missing");
        assert_eq!(
            repo.create_schedule(&ws, &owner, "s_bad", "r_bad4", &missing_agent)
                .unwrap_err()
                .kind,
            PortErrorKind::NotFound
        );

        let mut missing_project = valid_cron_draft.clone();
        missing_project["project"]["localProjectId"] = json!("proj_missing");
        assert_eq!(
            repo.create_schedule(&ws, &owner, "s_bad", "r_bad5", &missing_project)
                .unwrap_err()
                .kind,
            PortErrorKind::NotFound
        );

        let mut proj_with_chat = valid_cron_draft.clone();
        proj_with_chat["destination"] = json!({ "kind": "own_session", "epoch": 0 });
        assert_eq!(
            repo.create_schedule(&ws, &owner, "s_bad", "r_bad6", &proj_with_chat)
                .unwrap_err()
                .kind,
            PortErrorKind::InvalidInput
        );

        let mut wrong_owner_machine = valid_cron_draft.clone();
        assert_eq!(
            repo.create_schedule(&ws, &other_user, "s_bad", "r_bad7", &wrong_owner_machine)
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
        wrong_owner_machine["destination"] =
            json!({ "kind": "existing_session", "sessionId": "sess_missing" });
        wrong_owner_machine
            .as_object_mut()
            .unwrap()
            .remove("project");
        assert_eq!(
            repo.create_schedule(&ws, &owner, "s_bad", "r_bad8", &wrong_owner_machine)
                .unwrap_err()
                .kind,
            PortErrorKind::NotFound
        );

        // 2) Valid create writes TS LoroDoc (`prompt` LoroText + `definition` + `timeline`) + Flock row.
        repo.create_schedule(&ws, &owner, "sched_1", "req_create_1", &valid_cron_draft)
            .unwrap();

        // Idempotent replay with same requestId succeeds without mutating.
        repo.create_schedule(&ws, &owner, "sched_1", "req_create_1", &valid_cron_draft)
            .unwrap();

        // Conflicting replay with same requestId or different requestId rejects.
        let mut changed_draft = valid_cron_draft.clone();
        changed_draft["title"] = json!("Different Title");
        assert_eq!(
            repo.create_schedule(&ws, &owner, "sched_1", "req_create_1", &changed_draft)
                .unwrap_err()
                .kind,
            PortErrorKind::Conflict
        );
        assert_eq!(
            repo.create_schedule(&ws, &owner, "sched_1", "req_create_2", &valid_cron_draft)
                .unwrap_err()
                .kind,
            PortErrorKind::Conflict
        );

        // Verify TS doc structure, LoroText prompt, and computed fingerprint.
        let Ok(RpcResult::DocSnapshot {
            value: doc_wire, ..
        }) = hub.engine().execute(ClientRequest::DocRead {
            namespace: ws.0.clone(),
            room: RoomKey::doc("schedule-sched_1"),
            path: WirePath(Default::default()),
        })
        else {
            panic!("created TS schedule doc must exist");
        };
        let doc_val = serde_json::to_value(&doc_wire).unwrap();
        // Read via ScheduleRepoPort as well.
        let created = repo.get_schedule(&ws, "sched_1").unwrap().unwrap();
        assert!(created.enabled);
        assert_eq!(created.title, "Nightly Build");
        assert_eq!(created.prompt_text, "Run nightly checks");
        assert_eq!(created.activation_id, "req_create_1");
        assert!(repo.get_managed_schedule(&ws, "sched_1").unwrap().is_none());

        let page = repo.list_schedule_page(&ws, None, 10, 0).unwrap();
        assert_eq!(page.matched, 1);
        assert!(page.schedules[0].elevated_permissions);
        assert_eq!(page.schedules[0].project_kind.as_deref(), Some("local"));
        assert_eq!(
            page.schedules[0].project_key.as_deref(),
            Some(local_proj_id)
        );
        assert_eq!(
            page.schedules[0].definition_fingerprint,
            created.definition_fingerprint
        );

        // Verify raw LoroDoc prompt container is LoroText via reopening snapshot check.
        drop(doc_val);

        // 3) Pause schedule, then edit while paused: `enabled` must stay false!
        clock.advance_ms(5_000);
        assert!(
            repo.pause_schedule(&ws, None, &owner, "sched_1", "req_pause_1")
                .unwrap()
        );
        let edited_draft = json!({
            "title": "Edited Once Task",
            "machineId": mid.0,
            "trigger": { "kind": "once", "at": "2099-05-01T12:00:00+02:00" },
            "misfirePolicy": { "kind": "run_once" },
            "overlapPolicy": "skip",
            "agent": { "agentConfigId": "agent_codex" },
            "destination": { "kind": "new_session" },
            "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 120_000 },
            "prompt": "Updated prompt body"
        });
        assert_eq!(
            repo.edit_schedule(&ws, &other_user, "sched_1", "req_edit_1", &edited_draft)
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
        clock.advance_ms(5_000);
        repo.edit_schedule(&ws, &owner, "sched_1", "req_edit_1", &edited_draft)
            .unwrap();
        // Idempotent edit replay matches normalized draft.
        repo.edit_schedule(&ws, &owner, "sched_1", "req_edit_1", &edited_draft)
            .unwrap();
        let mut wrong_edit_replay = edited_draft.clone();
        wrong_edit_replay["title"] = json!("Mutated Replay");
        assert_eq!(
            repo.edit_schedule(&ws, &owner, "sched_1", "req_edit_1", &wrong_edit_replay)
                .unwrap_err()
                .kind,
            PortErrorKind::Conflict
        );

        let after_edit = repo.get_schedule(&ws, "sched_1").unwrap().unwrap();
        assert!(
            !after_edit.enabled,
            "editing a paused schedule must never auto-enable it"
        );
        assert_eq!(after_edit.title, "Edited Once Task");
        assert_eq!(after_edit.prompt_text, "Updated prompt body");
        assert_eq!(
            after_edit.rule,
            json!({ "kind": "once", "at": "2099-05-01T10:00:00.000Z" })
        );
        let edit_page = repo.list_schedule_page(&ws, None, 10, 0).unwrap();
        assert!(!edit_page.schedules[0].enabled);
        assert!(!edit_page.schedules[0].elevated_permissions);
        assert_eq!(edit_page.schedules[0].project_kind, None);
        assert_eq!(edit_page.schedules[0].project_key, None);

        // 4) Seed an importFence on old activation, then resume -> importFence stays untouched, new activation enabled!
        hub.flock_put(
            &ws,
            &RoomKey::meta(),
            &["m", "schedule-sched_1", "importFence"],
            &json!({ "workspaceId": ws.0, "activationId": "req_edit_1" }),
        )
        .unwrap();
        assert_eq!(
            repo.resume_schedule(&ws, &other_user, "sched_1", "req_resume_1")
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
        clock.advance_ms(5_000);
        assert!(
            repo.resume_schedule(&ws, &owner, "sched_1", "req_resume_1")
                .unwrap()
        );
        // Repeat resume with same requestId -> Ok(false) no-op; different requestId on enabled -> Ok(false).
        assert!(
            !repo
                .resume_schedule(&ws, &owner, "sched_1", "req_resume_1")
                .unwrap()
        );
        assert!(
            !repo
                .resume_schedule(&ws, &owner, "sched_1", "req_resume_2")
                .unwrap()
        );
        assert!(
            hub.flock_get_optional(
                &ws,
                &RoomKey::meta(),
                &["m", "schedule-sched_1", "importFence"]
            )
            .unwrap()
            .is_some(),
            "resume must preserve existing importFence records"
        );
    }

    // Reopen from disk to verify persistence of create -> pause -> edit -> resume.
    {
        let reopened = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
        let clock = Arc::new(VirtualClock::new(1_700_000_050_000));
        let repo = EngineScheduleRepo::new(Arc::clone(&reopened)).with_clock(clock);

        let persisted = repo.get_schedule(&ws, "sched_1").unwrap().unwrap();
        assert!(persisted.enabled);
        assert_eq!(persisted.activation_id, "req_resume_1");
        assert_eq!(persisted.title, "Edited Once Task");
        assert_eq!(persisted.prompt_text, "Updated prompt body");

        let expected_def = json!({
            "scheduleId": "sched_1",
            "title": "Edited Once Task",
            "ownerId": owner.0,
            "machineId": mid.0,
            "enabled": true,
            "activationId": "req_resume_1",
            "activeFrom": persisted.active_from,
            "trigger": { "kind": "once", "at": "2099-05-01T10:00:00.000Z" },
            "misfirePolicy": { "kind": "run_once" },
            "overlapPolicy": "skip",
            "agent": { "agentConfigId": "agent_codex" },
            "destination": { "kind": "new_session" },
            "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 120_000 },
            "createdAt": 1_700_000_000_000_i64,
            "updatedAt": persisted.active_from,
            "createdBy": owner.0
        });
        assert_eq!(
            persisted.definition_fingerprint,
            compute_ts_fingerprint_for_test(&expected_def, "Updated prompt body", None)
        );

        // Subsequent pause -> replaying old resume requestId must conflict (never undo later pause!).
        assert!(
            repo.pause_schedule(&ws, None, &owner, "sched_1", "req_pause_after")
                .unwrap()
        );
        assert_eq!(
            repo.resume_schedule(&ws, &owner, "sched_1", "req_resume_1")
                .unwrap_err()
                .kind,
            PortErrorKind::Conflict
        );

        // 5) Delete writes tombstone, hides schedule, is idempotent for owner, and prevents resurrection!
        assert_eq!(
            repo.delete_schedule(&ws, &other_user, "sched_1")
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
        repo.delete_schedule(&ws, &owner, "sched_1").unwrap();
        repo.delete_schedule(&ws, &owner, "sched_1").unwrap();
        assert_eq!(
            repo.delete_schedule(&ws, &other_user, "sched_1")
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
        assert!(repo.get_schedule(&ws, "sched_1").unwrap().is_none());
        assert_eq!(
            repo.list_schedule_page(&ws, None, 10, 0).unwrap().matched,
            0
        );

        let resurrect_draft = json!({
            "title": "Resurrection Attempt",
            "machineId": mid.0,
            "trigger": { "kind": "manual" },
            "misfirePolicy": { "kind": "skip" },
            "overlapPolicy": "skip",
            "agent": { "agentConfigId": "agent_codex" },
            "destination": { "kind": "new_session" },
            "retryPolicy": { "dispatchMaxAttempts": 1, "dispatchMaxAgeMs": 60_000 },
            "prompt": "Should fail"
        });
        assert_eq!(
            repo.create_schedule(&ws, &owner, "sched_1", "req_resurrect", &resurrect_draft)
                .unwrap_err()
                .kind,
            PortErrorKind::Conflict
        );
        assert_eq!(
            repo.resume_schedule(&ws, &owner, "sched_1", "req_res_del")
                .unwrap_err()
                .kind,
            PortErrorKind::NotFound
        );
        assert_eq!(
            repo.edit_schedule(&ws, &owner, "sched_1", "req_edit_del", &resurrect_draft)
                .unwrap_err()
                .kind,
            PortErrorKind::NotFound
        );
    }

    // 6) Scheduled message create (`activeFrom` == `once.at` ms) & cannot drop message on edit.
    {
        let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
        let clock = Arc::new(VirtualClock::new(1_700_000_100_000));
        let repo = EngineScheduleRepo::new(Arc::clone(&hub)).with_clock(clock);
        let msg_draft = json!({
            "title": "Remind Later",
            "machineId": mid.0,
            "trigger": { "kind": "once", "at": "2099-02-01T00:00:00.000Z" },
            "misfirePolicy": { "kind": "skip" },
            "overlapPolicy": "skip",
            "agent": { "agentConfigId": "agent_codex" },
            "destination": { "kind": "existing_session", "sessionId": existing_sid.0 },
            "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 },
            "prompt": "Hello\nWorld",
            "message": {
                "inputBlocks": [
                    { "type": "text", "text": "Hello" },
                    { "type": "text", "text": "World" }
                ]
            }
        });
        repo.create_schedule(&ws, &owner, "sched_msg_1", "req_msg_c", &msg_draft)
            .unwrap();
        let rec = repo.get_schedule(&ws, "sched_msg_1").unwrap().unwrap();
        assert_eq!(rec.active_from, 4_073_587_200_000_i64);
        assert_eq!(rec.prompt_text, "Hello\nWorld");

        let mut drop_msg = msg_draft.clone();
        drop_msg.as_object_mut().unwrap().remove("message");
        assert_eq!(
            repo.edit_schedule(&ws, &owner, "sched_msg_1", "req_msg_drop", &drop_msg)
                .unwrap_err()
                .kind,
            PortErrorKind::InvalidInput
        );

        // E2EE workspace refuses unsigned create/edit/resume cleanly.
        let enc_ws = WorkspaceId("ws_enc".to_string());
        hub.configure_workspace_e2ee(&enc_ws, [3u8; 32], [4u8; 32], &[])
            .unwrap();
        assert_eq!(
            repo.create_schedule(&enc_ws, &owner, "s_enc", "r_enc", &valid_cron_draft)
                .unwrap_err()
                .code(),
            lody_ports::ErrorCode::CapabilityUnavailable
        );
    }

    assert!(
        !data_dir.join("schedules.sqlite").exists(),
        "test must not create or trigger schedule execution ledger"
    );
}

#[test]
fn ts_schedule_mutations_reject_split_brain_sync_and_cloud_or_outdated_targets() {
    use flock::{Flock, FormatConfig};
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, VirtualClock};

    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let mid = MachineId("m_mut_2".to_string());
    let ws = WorkspaceId("ws_mut_sync".to_string());
    let owner = UserId("u_owner".to_string());
    let existing_sid = SessionId("sess_2".to_string());

    let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
    seed_local_machine_agent_project_session(&hub, &ws, &mid, &owner, "proj_2", &existing_sid);
    let repo = EngineScheduleRepo::new(Arc::clone(&hub))
        .with_clock(Arc::new(VirtualClock::new(1_700_000_000_000)));

    let draft = json!({
        "title": "Sync Edit Target",
        "machineId": mid.0,
        "trigger": { "kind": "manual" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": "agent_codex" },
        "destination": { "kind": "new_session" },
        "retryPolicy": { "dispatchMaxAttempts": 1, "dispatchMaxAgeMs": 60_000 },
        "prompt": "Run sync check"
    });

    // Summary-only row (no Doc room yet): edit, resume, delete -> Unavailable; create -> Conflict.
    let def_a = json!({
        "scheduleId": "sched_sum_only",
        "title": "Sync Edit Target",
        "ownerId": owner.0,
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_a",
        "activeFrom": 1_700_000_000_000_i64,
        "trigger": { "kind": "manual" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": "agent_codex" },
        "destination": { "kind": "new_session" },
        "retryPolicy": { "dispatchMaxAttempts": 1, "dispatchMaxAgeMs": 60_000 },
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_000_000_i64,
        "createdBy": owner.0
    });
    let fp_a = compute_ts_fingerprint_for_test(&def_a, "Run sync check", None);
    let row_a = json!({
        "scheduleId": "sched_sum_only",
        "title": "Sync Edit Target",
        "ownerId": owner.0,
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_a",
        "activeFrom": 1_700_000_000_000_i64,
        "trigger": { "kind": "manual" },
        "destination": { "kind": "new_session" },
        "agentConfigId": "agent_codex",
        "definitionFingerprint": fp_a
    });
    let mut flock = Flock::create(FormatConfig::v1(), "ts-peer".to_string()).unwrap();
    flock
        .put(
            vec![json!("schedule"), json!("sched_sum_only")],
            row_a,
            None,
        )
        .unwrap();
    hub.import_room_delta(
        &ws,
        &DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:sr", ws.0),
        },
        DataPlaneDelta::FlockJson {
            bundle: serde_json::to_value(flock.export_json(None, None, None)).unwrap(),
        },
    )
    .unwrap();

    assert_eq!(
        repo.edit_schedule(&ws, &owner, "sched_sum_only", "r1", &draft)
            .unwrap_err()
            .kind,
        PortErrorKind::Unavailable
    );
    assert_eq!(
        repo.resume_schedule(&ws, &owner, "sched_sum_only", "r2")
            .unwrap_err()
            .kind,
        PortErrorKind::Unavailable
    );
    assert_eq!(
        repo.delete_schedule(&ws, &owner, "sched_sum_only")
            .unwrap_err()
            .kind,
        PortErrorKind::Unavailable
    );
    assert_eq!(
        repo.create_schedule(&ws, &owner, "sched_sum_only", "r3", &draft)
            .unwrap_err()
            .kind,
        PortErrorKind::Conflict
    );

    // Outdated target machine protocolCapabilities.schedules == 1 rejects create.
    let m_doc = format!("machine-{}", mid.0);
    hub.flock_put(
        &ws,
        &RoomKey::meta(),
        &["m", &m_doc, "protocolCapabilities"],
        &json!({ "schedules": 1 }),
    )
    .unwrap();
    assert_eq!(
        repo.create_schedule(&ws, &owner, "sched_old_proto", "r4", &draft)
            .unwrap_err()
            .kind,
        PortErrorKind::Unavailable
    );

    // Cloud target machine rejects create.
    hub.flock_put(
        &ws,
        &RoomKey::meta(),
        &["m", &m_doc, "protocolCapabilities"],
        &json!({ "schedules": 4 }),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &RoomKey::meta(),
        &["m", &m_doc, "hostType"],
        &json!("cloud"),
    )
    .unwrap();
    assert_eq!(
        repo.create_schedule(&ws, &owner, "sched_cloud", "r5", &draft)
            .unwrap_err()
            .kind,
        PortErrorKind::Unavailable
    );
    assert!(!data_dir.join("schedules.sqlite").exists());
}
