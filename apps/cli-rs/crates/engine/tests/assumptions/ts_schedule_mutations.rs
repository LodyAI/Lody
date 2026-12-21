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

#[allow(clippy::too_many_arguments)]
fn seed_synced_ts_schedule(
    hub: &Arc<LoroEngineHub>,
    ws: &WorkspaceId,
    mid: &MachineId,
    owner: &UserId,
    schedule_id: &str,
    activation_id: &str,
    enabled: bool,
    now_ms: i64,
    active_from: i64,
    draft: &Value,
) {
    use flock::{Flock, FormatConfig};
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort};
    use loro::{ExportMode, LoroDoc, LoroText};

    let prompt_text = draft
        .get("prompt")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let title = draft
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    let msg_val = draft.get("message");
    let mut def = serde_json::Map::new();
    def.insert("scheduleId".into(), json!(schedule_id));
    def.insert("title".into(), json!(title));
    def.insert("ownerId".into(), json!(owner.0));
    def.insert("machineId".into(), json!(mid.0));
    def.insert("enabled".into(), json!(enabled));
    def.insert("activationId".into(), json!(activation_id));
    def.insert("activeFrom".into(), json!(active_from));
    def.insert("trigger".into(), draft["trigger"].clone());
    def.insert("misfirePolicy".into(), draft["misfirePolicy"].clone());
    def.insert("overlapPolicy".into(), draft["overlapPolicy"].clone());
    def.insert("agent".into(), draft["agent"].clone());
    if let Some(proj) = draft.get("project") {
        def.insert("project".into(), proj.clone());
    }
    if let Some(mcp_arr) = draft.get("mcpServerIds").and_then(Value::as_array) {
        let mut mcp_ids: Vec<String> = Vec::new();
        for item in mcp_arr {
            if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty())
                && !mcp_ids.iter().any(|existing| existing == s)
            {
                mcp_ids.push(s.to_string());
            }
        }
        def.insert("mcpServerIds".into(), json!(mcp_ids));
    }
    def.insert("destination".into(), draft["destination"].clone());
    def.insert("retryPolicy".into(), draft["retryPolicy"].clone());
    if msg_val.is_some() {
        def.insert("messageVersion".into(), json!(1));
    }
    def.insert("createdAt".into(), json!(now_ms));
    def.insert("updatedAt".into(), json!(now_ms));
    def.insert("createdBy".into(), json!(owner.0));
    let def_val = Value::Object(def);
    let fp = compute_ts_fingerprint_for_test(&def_val, prompt_text, msg_val);

    let doc = LoroDoc::new();
    let def_map = doc.get_map("definition");
    for (k, v) in def_val.as_object().unwrap() {
        let lv: loro::LoroValue = serde_json::from_value(v.clone()).unwrap();
        def_map.insert(k, lv).unwrap();
    }
    let prompt_container: LoroText = doc.get_text("prompt");
    prompt_container.insert(0, prompt_text).unwrap();
    if let Some(msg) = msg_val {
        let msg_map = doc.get_map("message");
        let lv: loro::LoroValue = serde_json::from_value(msg.clone()).unwrap();
        msg_map.insert("payload", lv).unwrap();
    }
    let timeline_list = doc.get_list("timeline");
    let entry: loro::LoroValue = serde_json::from_value(json!({
        "id": activation_id,
        "kind": "created",
        "actorId": owner.0,
        "at": now_ms,
    }))
    .unwrap();
    timeline_list.push(entry).unwrap();
    doc.commit();
    let snapshot = doc.export(ExportMode::Snapshot).unwrap();
    let data_base64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, snapshot);
    hub.import_room_delta(
        ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("schedule-{schedule_id}"),
        },
        DataPlaneDelta::DocUpdate { data_base64 },
    )
    .unwrap();

    let mut row = serde_json::Map::new();
    row.insert("scheduleId".into(), json!(schedule_id));
    row.insert("title".into(), json!(title));
    row.insert("ownerId".into(), json!(owner.0));
    row.insert("machineId".into(), json!(mid.0));
    row.insert("enabled".into(), json!(enabled));
    row.insert("activationId".into(), json!(activation_id));
    row.insert("activeFrom".into(), json!(active_from));
    row.insert("trigger".into(), draft["trigger"].clone());
    row.insert("destination".into(), draft["destination"].clone());
    if let Some(aid) = draft
        .get("agent")
        .and_then(|a| a.get("agentConfigId"))
        .and_then(Value::as_str)
    {
        row.insert("agentConfigId".into(), json!(aid));
    }
    let is_elevated = draft
        .get("agent")
        .and_then(|a| a.get("modeId"))
        .and_then(Value::as_str)
        == Some("agent-full-access")
        || draft
            .get("agent")
            .and_then(|a| a.get("elevatedPermissions"))
            .and_then(Value::as_bool)
            == Some(true);
    if is_elevated {
        row.insert("elevatedPermissions".into(), json!(true));
    }
    if let Some(pid) = draft
        .get("project")
        .and_then(|p| p.get("localProjectId"))
        .and_then(Value::as_str)
    {
        row.insert("projectKind".into(), json!("local"));
        row.insert("projectKey".into(), json!(pid));
    }
    row.insert("createdAt".into(), json!(now_ms));
    row.insert("updatedAt".into(), json!(now_ms));
    if msg_val.is_some() {
        row.insert("scheduledMessage".into(), json!(true));
    }
    row.insert("definitionFingerprint".into(), json!(fp));

    let mut flock = Flock::create(FormatConfig::v1(), format!("ts-peer-{schedule_id}")).unwrap();
    flock
        .put(
            vec![json!("schedule"), json!(schedule_id)],
            Value::Object(row),
            None,
        )
        .unwrap();
    hub.import_room_delta(
        ws,
        &DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:sr", ws.0),
        },
        DataPlaneDelta::FlockJson {
            bundle: serde_json::to_value(flock.export_json(None, None, None)).unwrap(),
        },
    )
    .unwrap();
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

        // 2) Creating a new local TS schedule fails closed as Unavailable with zero partial writes.
        assert_eq!(
            repo.create_schedule(
                &ws,
                &owner,
                "sched_new",
                "req_create_new",
                &valid_cron_draft
            )
            .unwrap_err()
            .kind,
            PortErrorKind::Unavailable
        );
        assert!(matches!(
            hub.engine().execute(ClientRequest::DocRead {
                namespace: ws.0.clone(),
                room: RoomKey::doc("schedule-sched_new"),
                path: WirePath(Default::default()),
            }),
            Err(loro_repo_engine::RepoError::RoomNotFound(_))
        ));
        assert_eq!(
            repo.list_schedule_page(&ws, None, 10, 0).unwrap().matched,
            0
        );

        // Seed synced TS schedule (enabled) to verify idempotent create replay, pause, and edit.
        seed_synced_ts_schedule(
            &hub,
            &ws,
            &mid,
            &owner,
            "sched_1",
            "req_create_1",
            true,
            1_700_000_000_000,
            1_700_000_000_000,
            &valid_cron_draft,
        );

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
            panic!("synced TS schedule doc must exist");
        };
        let doc_val = serde_json::to_value(&doc_wire).unwrap();
        let created = repo.get_schedule(&ws, "sched_1").unwrap().unwrap();
        assert!(created.enabled);
        assert_eq!(created.title, "Nightly Build");
        assert_eq!(created.prompt_text, "Run nightly checks");
        assert_eq!(created.activation_id, "req_create_1");
        // Already-enabled TS schedule resume returns Ok(false) idempotently.
        assert!(
            !repo
                .resume_schedule(&ws, &owner, "sched_1", "req_already_on")
                .unwrap()
        );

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

        // 4) Seed an importFence on paused edited activation:
        //    - other user resume rejects with Forbidden
        //    - owner resume of paused TS schedule rejects with Unavailable and zero partial writes
        //    - importFence stays untouched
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
        assert_eq!(
            repo.resume_schedule(&ws, &owner, "sched_1", "req_resume_1")
                .unwrap_err()
                .kind,
            PortErrorKind::Unavailable
        );
        let after_failed_resume = repo.get_schedule(&ws, "sched_1").unwrap().unwrap();
        assert!(!after_failed_resume.enabled);
        assert_eq!(after_failed_resume.activation_id, "req_edit_1");
        assert!(
            hub.flock_get_optional(
                &ws,
                &RoomKey::meta(),
                &["m", "schedule-sched_1", "importFence"]
            )
            .unwrap()
            .is_some(),
            "failed TS resume must preserve existing importFence records"
        );
    }

    // Reopen from disk to verify persistence of pause -> edit and preserved state after Unavailable resume.
    {
        let reopened = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
        let clock = Arc::new(VirtualClock::new(1_700_000_050_000));
        let repo = EngineScheduleRepo::new(Arc::clone(&reopened)).with_clock(clock);

        let persisted = repo.get_schedule(&ws, "sched_1").unwrap().unwrap();
        assert!(!persisted.enabled);
        assert_eq!(persisted.activation_id, "req_edit_1");
        assert_eq!(persisted.title, "Edited Once Task");
        assert_eq!(persisted.prompt_text, "Updated prompt body");

        let expected_def = json!({
            "scheduleId": "sched_1",
            "title": "Edited Once Task",
            "ownerId": owner.0,
            "machineId": mid.0,
            "enabled": false,
            "activationId": "req_edit_1",
            "activeFrom": persisted.active_from,
            "trigger": { "kind": "once", "at": "2099-05-01T10:00:00.000Z" },
            "misfirePolicy": { "kind": "run_once" },
            "overlapPolicy": "skip",
            "agent": { "agentConfigId": "agent_codex" },
            "destination": { "kind": "new_session" },
            "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 120_000 },
            "createdAt": 1_700_000_000_000_i64,
            "updatedAt": 1_700_000_005_000_i64,
            "createdBy": owner.0
        });
        assert_eq!(
            persisted.definition_fingerprint,
            compute_ts_fingerprint_for_test(&expected_def, "Updated prompt body", None)
        );

        // Resume of paused TS schedule still rejects cleanly after reopen.
        assert_eq!(
            repo.resume_schedule(&ws, &owner, "sched_1", "req_resume_reopen")
                .unwrap_err()
                .kind,
            PortErrorKind::Unavailable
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

    // 6) Synced TS scheduled message (`activeFrom` == `once.at` ms) & cannot drop message on edit.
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
        seed_synced_ts_schedule(
            &hub,
            &ws,
            &mid,
            &owner,
            "sched_msg_1",
            "req_msg_c",
            false,
            1_700_000_100_000,
            4_073_587_200_000_i64,
            &msg_draft,
        );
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

#[test]
fn ts_schedule_edit_blocks_enabled_cross_machine_reassign_but_preserves_paused_and_same_machine() {
    use lody_ports::VirtualClock;

    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let mid = MachineId("m_local_rust".to_string());
    let remote_mid = MachineId("m_remote_ts".to_string());
    let ws = WorkspaceId("ws_mut_reassign".to_string());
    let owner = UserId("u_owner".to_string());
    let existing_sid = SessionId("sess_3".to_string());

    let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
    seed_local_machine_agent_project_session(&hub, &ws, &mid, &owner, "proj_3", &existing_sid);
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
    let repo = EngineScheduleRepo::new(Arc::clone(&hub)).with_clock(Arc::clone(&clock) as _);

    let remote_draft = json!({
        "title": "Running On Machine B",
        "machineId": remote_mid.0,
        "trigger": { "kind": "cron", "expression": "0 * * * *", "timeZone": "UTC" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": "agent_codex" },
        "destination": { "kind": "new_session" },
        "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 },
        "prompt": "Run on remote TS machine"
    });
    let mut local_target_draft = remote_draft.clone();
    local_target_draft["machineId"] = json!(mid.0);

    // 1) Enabled schedule running on another machine rejects cross-machine edit with Unavailable
    //    and leaves the entire LoroDoc and Flock registry row completely unchanged.
    seed_synced_ts_schedule(
        &hub,
        &ws,
        &remote_mid,
        &owner,
        "sched_remote_enabled",
        "act_remote_1",
        true,
        1_700_000_000_000,
        1_700_000_000_000,
        &remote_draft,
    );
    let sr_room = RoomKey::flock(format!("{}:sr", ws.0));
    let Ok(RpcResult::DocSnapshot {
        value: doc_before_wire,
        ..
    }) = hub.engine().execute(ClientRequest::DocRead {
        namespace: ws.0.clone(),
        room: RoomKey::doc("schedule-sched_remote_enabled"),
        path: WirePath(Default::default()),
    })
    else {
        panic!("expected seeded remote enabled doc");
    };
    let doc_before = serde_json::to_value(&doc_before_wire).unwrap();
    let row_before = hub
        .flock_get_optional(&ws, &sr_room, &["schedule", "sched_remote_enabled"])
        .unwrap()
        .expect("expected seeded remote enabled registry row");

    assert_eq!(
        repo.edit_schedule(
            &ws,
            &owner,
            "sched_remote_enabled",
            "req_reassign_enabled",
            &local_target_draft,
        )
        .unwrap_err()
        .kind,
        PortErrorKind::Unavailable
    );

    let Ok(RpcResult::DocSnapshot {
        value: doc_after_wire,
        ..
    }) = hub.engine().execute(ClientRequest::DocRead {
        namespace: ws.0.clone(),
        room: RoomKey::doc("schedule-sched_remote_enabled"),
        path: WirePath(Default::default()),
    })
    else {
        panic!("expected remote enabled doc to remain intact");
    };
    let doc_after = serde_json::to_value(&doc_after_wire).unwrap();
    let row_after = hub
        .flock_get_optional(&ws, &sr_room, &["schedule", "sched_remote_enabled"])
        .unwrap()
        .expect("expected remote enabled registry row to remain intact");
    assert_eq!(doc_after, doc_before);
    assert_eq!(row_after, row_before);

    // 2) Paused schedule from another machine can still be reassigned to local machine (remains paused),
    //    supports idempotent edit replay, and subsequent resume still fails as Unavailable.
    seed_synced_ts_schedule(
        &hub,
        &ws,
        &remote_mid,
        &owner,
        "sched_remote_paused",
        "act_remote_paused",
        false,
        1_700_000_000_000,
        1_700_000_000_000,
        &remote_draft,
    );
    clock.advance_ms(1_000);
    repo.edit_schedule(
        &ws,
        &owner,
        "sched_remote_paused",
        "req_reassign_paused",
        &local_target_draft,
    )
    .unwrap();
    repo.edit_schedule(
        &ws,
        &owner,
        "sched_remote_paused",
        "req_reassign_paused",
        &local_target_draft,
    )
    .unwrap();
    let paused_reassigned = repo
        .get_schedule(&ws, "sched_remote_paused")
        .unwrap()
        .unwrap();
    assert_eq!(paused_reassigned.machine_id, mid);
    assert!(!paused_reassigned.enabled);
    assert_eq!(
        repo.resume_schedule(&ws, &owner, "sched_remote_paused", "req_resume_paused")
            .unwrap_err()
            .kind,
        PortErrorKind::Unavailable
    );

    // 3) Same-machine edit of an enabled executable TS schedule continues to succeed and replay idempotently.
    let mut executable_local_draft = local_target_draft.clone();
    executable_local_draft["trigger"] = json!({
        "kind": "interval",
        "everyMs": 300_000,
        "anchorAt": "2026-01-01T00:00:00.000Z"
    });
    executable_local_draft["mcpServerIds"] = json!([]);
    seed_synced_ts_schedule(
        &hub,
        &ws,
        &mid,
        &owner,
        "sched_local_enabled",
        "act_local_1",
        true,
        1_700_000_000_000,
        1_700_000_000_000,
        &executable_local_draft,
    );
    let mut same_machine_v2 = executable_local_draft.clone();
    same_machine_v2["title"] = json!("Updated Same Machine Schedule");
    clock.advance_ms(1_000);
    repo.edit_schedule(
        &ws,
        &owner,
        "sched_local_enabled",
        "req_same_machine",
        &same_machine_v2,
    )
    .unwrap();
    repo.edit_schedule(
        &ws,
        &owner,
        "sched_local_enabled",
        "req_same_machine",
        &same_machine_v2,
    )
    .unwrap();
    let local_after = repo
        .get_schedule(&ws, "sched_local_enabled")
        .unwrap()
        .unwrap();
    assert_eq!(local_after.machine_id, mid);
    assert!(local_after.enabled);
    assert_eq!(local_after.title, "Updated Same Machine Schedule");

    assert!(!data_dir.join("schedules.sqlite").exists());
}

#[test]
fn ts_schedule_edit_enforces_post_edit_execution_eligibility_on_enabled_same_machine() {
    use lody_ports::VirtualClock;

    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let mid = MachineId("m_local_exec_edit".to_string());
    let ws = WorkspaceId("ws_mut_exec_edit".to_string());
    let owner = UserId("u_owner".to_string());
    let existing_sid = SessionId("sess_exec_edit".to_string());

    let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
    seed_local_machine_agent_project_session(&hub, &ws, &mid, &owner, "proj_exec_1", &existing_sid);
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
    let repo = EngineScheduleRepo::new(Arc::clone(&hub)).with_clock(Arc::clone(&clock) as _);

    let executable_draft = json!({
        "title": "Eligible Interval Schedule",
        "machineId": mid.0,
        "trigger": {
            "kind": "interval",
            "everyMs": 300_000,
            "anchorAt": "2026-01-01T00:00:00.000Z"
        },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": "agent_codex" },
        "mcpServerIds": [],
        "destination": { "kind": "new_session" },
        "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 },
        "prompt": "Run interval check"
    });
    seed_synced_ts_schedule(
        &hub,
        &ws,
        &mid,
        &owner,
        "sched_exec_1",
        "act_exec_1",
        true,
        1_700_000_000_000,
        1_700_000_000_000,
        &executable_draft,
    );

    let initial_exec = repo.list_ts_executable_schedules(&ws, 10, 0).unwrap();
    assert_eq!(initial_exec.len(), 1);
    assert_eq!(initial_exec[0].record.schedule_id, "sched_exec_1");

    let sr_room = RoomKey::flock(format!("{}:sr", ws.0));
    let Ok(RpcResult::DocSnapshot {
        value: doc_before_wire,
        ..
    }) = hub.engine().execute(ClientRequest::DocRead {
        namespace: ws.0.clone(),
        room: RoomKey::doc("schedule-sched_exec_1"),
        path: WirePath(Default::default()),
    })
    else {
        panic!("expected seeded executable doc");
    };
    let doc_before = serde_json::to_value(&doc_before_wire).unwrap();
    let row_before = hub
        .flock_get_optional(&ws, &sr_room, &["schedule", "sched_exec_1"])
        .unwrap()
        .expect("expected seeded executable registry row");

    // 1) Unsupported fields (agent.memory) must reject with Unavailable and zero writes while
    //    keeping the executable interval schedule intact.
    let mut agent_memory_edit = executable_draft.clone();
    agent_memory_edit["agent"] = json!({
        "agentConfigId": "agent_codex",
        "memory": { "providerId": "mem-p", "memoryId": "mem-1" }
    });

    let (req_id, bad_draft) = ("req_edit_agent_memory", agent_memory_edit.clone());
    assert_eq!(
        repo.edit_schedule(&ws, &owner, "sched_exec_1", req_id, &bad_draft)
            .unwrap_err()
            .kind,
        PortErrorKind::Unavailable,
        "ineligible edit {req_id} must fail closed"
    );
    let Ok(RpcResult::DocSnapshot {
        value: doc_after_wire,
        ..
    }) = hub.engine().execute(ClientRequest::DocRead {
        namespace: ws.0.clone(),
        room: RoomKey::doc("schedule-sched_exec_1"),
        path: WirePath(Default::default()),
    })
    else {
        panic!("expected doc to remain readable after {req_id}");
    };
    assert_eq!(serde_json::to_value(&doc_after_wire).unwrap(), doc_before);
    let row_after = hub
        .flock_get_optional(&ws, &sr_room, &["schedule", "sched_exec_1"])
        .unwrap()
        .expect("expected registry row to remain readable");
    assert_eq!(row_after, row_before);
    let still_exec = repo.list_ts_executable_schedules(&ws, 10, 0).unwrap();
    assert_eq!(still_exec.len(), 1);
    assert_eq!(still_exec[0].record.activation_id, "act_exec_1");

    // 2) Title-only edit preserves execution eligibility: succeeds and stays in list_ts_executable_schedules.
    let mut title_only_edit = executable_draft.clone();
    title_only_edit["title"] = json!("Eligible Interval Renamed");
    clock.advance_ms(1_000);
    repo.edit_schedule(
        &ws,
        &owner,
        "sched_exec_1",
        "req_edit_title",
        &title_only_edit,
    )
    .unwrap();
    repo.edit_schedule(
        &ws,
        &owner,
        "sched_exec_1",
        "req_edit_title",
        &title_only_edit,
    )
    .unwrap();

    let updated = repo.get_schedule(&ws, "sched_exec_1").unwrap().unwrap();
    assert!(updated.enabled);
    assert_eq!(updated.title, "Eligible Interval Renamed");
    assert_eq!(updated.activation_id, "req_edit_title");

    let exec_after_title = repo.list_ts_executable_schedules(&ws, 10, 0).unwrap();
    assert_eq!(exec_after_title.len(), 1);
    assert_eq!(exec_after_title[0].record.schedule_id, "sched_exec_1");
    assert_eq!(
        exec_after_title[0].record.title,
        "Eligible Interval Renamed"
    );
    assert_eq!(exec_after_title[0].record.activation_id, "req_edit_title");

    // 3) Paused schedule can still be edited into non-executable forms (agent.memory) and stays paused.
    clock.advance_ms(1_000);
    assert!(
        repo.pause_schedule(&ws, None, &owner, "sched_exec_1", "req_pause_exec")
            .unwrap()
    );
    clock.advance_ms(1_000);
    repo.edit_schedule(
        &ws,
        &owner,
        "sched_exec_1",
        "req_paused_memory",
        &agent_memory_edit,
    )
    .unwrap();
    let paused_memory = repo.get_schedule(&ws, "sched_exec_1").unwrap().unwrap();
    assert!(!paused_memory.enabled);
    assert!(
        repo.list_ts_executable_schedules(&ws, 10, 0)
            .unwrap()
            .is_empty()
    );
    assert!(!data_dir.join("schedules.sqlite").exists());
}

fn seed_pure_local_origin_files(
    data_dir: &std::path::Path,
    ws: &WorkspaceId,
    mid: &MachineId,
    owner: &UserId,
) {
    std::fs::create_dir_all(data_dir).unwrap();
    std::fs::write(
        data_dir.join("local-identity.json"),
        serde_json::to_string_pretty(&json!({ "userId": owner.0 })).unwrap(),
    )
    .unwrap();
    std::fs::write(
        data_dir.join("workspace-catalog.json"),
        serde_json::to_string_pretty(&json!({
            "schemaVersion": 1,
            "identity": { "userId": owner.0 },
            "machine": { "machineId": mid.0 },
            "workspaces": [{
                "workspaceId": ws.0,
                "name": "Local",
                "slug": "local",
                "role": "owner",
                "state": "active"
            }]
        }))
        .unwrap(),
    )
    .unwrap();
}

#[test]
fn ts_schedule_subset_create_pause_resume_lifecycle_and_fail_closed_gates() {
    use lody_ports::VirtualClock;

    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let mid = MachineId("m_local_b2".to_string());
    let ws = WorkspaceId("lw_local_b2".to_string());
    let owner = UserId("local:owner_b2".to_string());
    let other_user = UserId("local:other_b2".to_string());
    let existing_sid = SessionId("sess_b2_unused".to_string());

    seed_pure_local_origin_files(&data_dir, &ws, &mid, &owner);

    let executable_draft = json!({
        "title": "  Local Interval B2  ",
        "machineId": mid.0,
        "trigger": {
            "kind": "interval",
            "everyMs": 60_000,
            "anchorAt": "2026-04-12T10:00:00+00:00"
        },
        "misfirePolicy": { "kind": "run_once" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": "agent_codex" },
        "mcpServerIds": [],
        "destination": { "kind": "new_session" },
        "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 },
        "prompt": "Run local interval"
    });

    {
        let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
        seed_local_machine_agent_project_session(&hub, &ws, &mid, &owner, "proj_b2", &existing_sid);
        let clock = Arc::new(VirtualClock::new(1_776_000_070_000));
        let repo = EngineScheduleRepo::new(Arc::clone(&hub)).with_clock(Arc::clone(&clock) as _);

        // 1) Create supported subset -> doc + registry row + executable query match TS format.
        repo.create_schedule(
            &ws,
            &owner,
            "sched_b2_1",
            "req_create_b2",
            &executable_draft,
        )
        .unwrap();
        // Idempotent replay succeeds without duplicating timeline entries; mismatched replay rejects.
        repo.create_schedule(
            &ws,
            &owner,
            "sched_b2_1",
            "req_create_b2",
            &executable_draft,
        )
        .unwrap();
        let mut wrong_replay = executable_draft.clone();
        wrong_replay["prompt"] = json!("Changed prompt");
        assert_eq!(
            repo.create_schedule(&ws, &owner, "sched_b2_1", "req_create_b2", &wrong_replay)
                .unwrap_err()
                .kind,
            PortErrorKind::Conflict
        );

        let created_exec = repo.list_ts_executable_schedules(&ws, 10, 0).unwrap();
        assert_eq!(created_exec.len(), 1);
        assert_eq!(created_exec[0].record.schedule_id, "sched_b2_1");
        assert_eq!(created_exec[0].record.activation_id, "req_create_b2");
        assert_eq!(created_exec[0].record.active_from, 1_776_000_070_000);

        let Ok(RpcResult::DocSnapshot {
            value: doc_wire, ..
        }) = hub.engine().execute(ClientRequest::DocRead {
            namespace: ws.0.clone(),
            room: RoomKey::doc("schedule-sched_b2_1"),
            path: WirePath(Default::default()),
        })
        else {
            panic!("expected created schedule doc");
        };
        let doc_val = serde_json::to_value(&doc_wire).unwrap();
        assert_eq!(doc_val["timeline"].as_array().unwrap().len(), 1);
        assert_eq!(doc_val["timeline"][0]["kind"], "created");
        assert_eq!(doc_val["timeline"][0]["createdAt"], 1_776_000_070_000_i64);

        // 2) Pause -> disabled, activeFrom preserved, removed from executable list.
        clock.advance_ms(60_000);
        assert!(
            repo.pause_schedule(&ws, None, &owner, "sched_b2_1", "req_pause_b2")
                .unwrap()
        );
        let after_pause = repo.get_schedule(&ws, "sched_b2_1").unwrap().unwrap();
        assert!(!after_pause.enabled);
        assert_eq!(after_pause.activation_id, "req_pause_b2");
        assert_eq!(after_pause.active_from, 1_776_000_070_000);
        assert!(
            repo.list_ts_executable_schedules(&ws, 10, 0)
                .unwrap()
                .is_empty()
        );

        // 3) Unauthorized user or missing/needsReview agentConfigId cannot resume.
        assert_eq!(
            repo.resume_schedule(&ws, &other_user, "sched_b2_1", "req_res_bad_owner")
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
        let mf_room = RoomKey::flock(format!("{}:mf:{}", ws.0, mid.0));
        hub.flock_put(
            &ws,
            &mf_room,
            &["agentConfig", "agent_codex"],
            &json!({
                "id": "agent_codex",
                "machineId": mid.0,
                "cliType": "codex",
                "needsReview": true
            }),
        )
        .unwrap();
        assert_eq!(
            repo.resume_schedule(&ws, &owner, "sched_b2_1", "req_res_needs_review")
                .unwrap_err()
                .kind,
            PortErrorKind::NotFound
        );
        assert!(
            !repo
                .get_schedule(&ws, "sched_b2_1")
                .unwrap()
                .unwrap()
                .enabled
        );

        // Restore valid agentConfigId and resume -> enabled, new activationId, activeFrom == now.
        hub.flock_put(
            &ws,
            &mf_room,
            &["agentConfig", "agent_codex"],
            &json!({ "id": "agent_codex", "machineId": mid.0, "cliType": "codex" }),
        )
        .unwrap();
        clock.advance_ms(120_000);
        assert!(
            repo.resume_schedule(&ws, &owner, "sched_b2_1", "req_resume_b2")
                .unwrap()
        );
        // Replay with same requestId returns Ok(false); reuse with wrong actor conflicts.
        assert!(
            !repo
                .resume_schedule(&ws, &owner, "sched_b2_1", "req_resume_b2")
                .unwrap()
        );
        assert_eq!(
            repo.resume_schedule(&ws, &other_user, "sched_b2_1", "req_resume_b2")
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
    }

    // Reopen from disk and confirm resumed state, activeFrom, timeline, and executable eligibility.
    {
        let reopened = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
        let clock = Arc::new(VirtualClock::new(1_776_000_300_000));
        let repo =
            EngineScheduleRepo::new(Arc::clone(&reopened)).with_clock(Arc::clone(&clock) as _);
        let resumed = repo.get_schedule(&ws, "sched_b2_1").unwrap().unwrap();
        assert!(resumed.enabled);
        assert_eq!(resumed.activation_id, "req_resume_b2");
        assert_eq!(resumed.active_from, 1_776_000_250_000);
        let exec = repo.list_ts_executable_schedules(&ws, 10, 0).unwrap();
        assert_eq!(exec.len(), 1);
        assert_eq!(exec[0].record.activation_id, "req_resume_b2");

        // 4) Negative gates: unsupported fields (agent.memory) / cloud / e2ee / unregistered owner
        //    fail closed with zero partial writes on both create and paused resume.
        let mut memory_draft = executable_draft.clone();
        memory_draft["agent"] = json!({
            "agentConfigId": "agent_codex",
            "memory": { "providerId": "mem-p", "memoryId": "mem-1" }
        });

        for (idx, bad_draft) in [memory_draft].into_iter().enumerate() {
            let sid = format!("sched_bad_sub_{idx}");
            assert_eq!(
                repo.create_schedule(&ws, &owner, &sid, &format!("r_bad_{idx}"), &bad_draft)
                    .unwrap_err()
                    .kind,
                PortErrorKind::Unavailable,
                "unsupported draft {sid} must fail closed"
            );
            assert!(repo.get_schedule(&ws, &sid).unwrap().is_none());
        }

        // Unregistered machine owner in Meta blocks create and resume.
        let m_doc = format!("machine-{}", mid.0);
        reopened
            .flock_put(
                &ws,
                &RoomKey::meta(),
                &["m", &m_doc, "ownerUserId"],
                &Value::Null,
            )
            .unwrap();
        assert_eq!(
            repo.create_schedule(&ws, &owner, "sched_unreg", "r_unreg", &executable_draft)
                .unwrap_err()
                .kind,
            PortErrorKind::Unavailable
        );
        assert!(
            repo.pause_schedule(&ws, None, &owner, "sched_b2_1", "r_p_unreg")
                .unwrap()
        );
        assert_eq!(
            repo.resume_schedule(&ws, &owner, "sched_b2_1", "r_res_unreg")
                .unwrap_err()
                .kind,
            PortErrorKind::Unavailable
        );

        // Restore Meta owner, then test credentials.json cloud gate on both create and resume.
        reopened
            .flock_put(
                &ws,
                &RoomKey::meta(),
                &["m", &m_doc, "ownerUserId"],
                &json!(owner.0),
            )
            .unwrap();
        std::fs::write(data_dir.join("credentials.json"), "{}").unwrap();
        assert_eq!(
            repo.create_schedule(&ws, &owner, "sched_cred", "r_cred", &executable_draft)
                .unwrap_err()
                .kind,
            PortErrorKind::Unavailable
        );
        assert_eq!(
            repo.resume_schedule(&ws, &owner, "sched_b2_1", "r_res_cred")
                .unwrap_err()
                .kind,
            PortErrorKind::Unavailable
        );
        std::fs::remove_file(data_dir.join("credentials.json")).unwrap();

        // E2EE workspace refuses create and resume with CapabilityUnavailable.
        let enc_ws = WorkspaceId("lw_enc_b2".to_string());
        reopened
            .configure_workspace_e2ee(&enc_ws, [8u8; 32], [9u8; 32], &[])
            .unwrap();
        assert_eq!(
            repo.create_schedule(&enc_ws, &owner, "s_enc_b2", "r_enc_b2", &executable_draft)
                .unwrap_err()
                .code(),
            lody_ports::ErrorCode::CapabilityUnavailable
        );
    }

    assert!(!data_dir.join("schedules.sqlite").exists());
}

fn apply_half_written_resume_to_doc(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    schedule_id: &str,
    owner: &UserId,
    request_id: &str,
    resume_ms: i64,
    timeline_len: usize,
) {
    use loro_json_patch::codec::JsonCodecOptions;
    use loro_json_patch::{JsonOp, JsonPatch, JsonPath, PathSeg, serde_to_json_value};
    use loro_repo_types::{WirePatch, WireValue};

    let wire_val =
        |v: &Value| WireValue(serde_to_json_value(v, JsonCodecOptions::default()).unwrap());
    let activity = json!({
        "id": request_id,
        "kind": "resumed",
        "actorId": owner.0,
        "createdAt": resume_ms,
    });
    let patch = JsonPatch::from(vec![
        JsonOp::Set {
            path: JsonPath::from(vec![
                PathSeg::Key("definition".to_string()),
                PathSeg::Key("enabled".to_string()),
            ]),
            value: wire_val(&json!(true)).0,
        },
        JsonOp::Set {
            path: JsonPath::from(vec![
                PathSeg::Key("definition".to_string()),
                PathSeg::Key("activationId".to_string()),
            ]),
            value: wire_val(&json!(request_id)).0,
        },
        JsonOp::Set {
            path: JsonPath::from(vec![
                PathSeg::Key("definition".to_string()),
                PathSeg::Key("activeFrom".to_string()),
            ]),
            value: wire_val(&json!(resume_ms)).0,
        },
        JsonOp::Set {
            path: JsonPath::from(vec![
                PathSeg::Key("definition".to_string()),
                PathSeg::Key("updatedAt".to_string()),
            ]),
            value: wire_val(&json!(resume_ms)).0,
        },
        JsonOp::ArrSplice {
            path: JsonPath::from(vec![PathSeg::Key("timeline".to_string())]),
            at: timeline_len,
            del: 0,
            items: vec![wire_val(&activity).0],
        },
    ]);
    drop(
        hub.execute(ClientRequest::DocApplyPatch {
            namespace: ws.0.clone(),
            room: RoomKey::doc(format!("schedule-{schedule_id}")),
            patch: WirePatch(patch),
            writer: None,
            precondition: None,
            root_containers: Default::default(),
            doc_schema: None,
        })
        .unwrap(),
    );
}

struct HalfWrittenResumeFixture {
    _temp: tempfile::TempDir,
    data_dir: std::path::PathBuf,
    hub: Arc<LoroEngineHub>,
    clock: Arc<lody_ports::VirtualClock>,
    repo: EngineScheduleRepo,
    ws: WorkspaceId,
    mid: MachineId,
    owner: UserId,
    sched_id: String,
    create_ms: i64,
    pause_ms: i64,
    resume_ms: i64,
}

fn read_schedule_doc_json(hub: &LoroEngineHub, ws: &WorkspaceId, schedule_id: &str) -> Value {
    use loro_json_patch::codec::JsonCodecOptions;
    use loro_json_patch::json_value_to_serde;

    let Ok(RpcResult::DocSnapshot {
        value: doc_wire, ..
    }) = hub.engine().execute(ClientRequest::DocRead {
        namespace: ws.0.clone(),
        room: RoomKey::doc(format!("schedule-{schedule_id}")),
        path: WirePath(Default::default()),
    })
    else {
        panic!("expected schedule doc snapshot");
    };
    json_value_to_serde(&doc_wire.0, JsonCodecOptions::default()).unwrap()
}

fn setup_half_written_resume_state(tag: &str) -> HalfWrittenResumeFixture {
    use lody_ports::VirtualClock;

    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let mid = MachineId(format!("m_hr_{tag}"));
    let ws = WorkspaceId(format!("lw_hr_{tag}"));
    let owner = UserId(format!("local:owner_hr_{tag}"));
    let existing_sid = SessionId(format!("sess_hr_unused_{tag}"));
    let sched_id = format!("sched_hr_{tag}");

    seed_pure_local_origin_files(&data_dir, &ws, &mid, &owner);
    let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
    seed_local_machine_agent_project_session(&hub, &ws, &mid, &owner, "proj_hr", &existing_sid);

    let create_ms = 1_776_000_030_000_i64;
    let pause_ms = 1_776_000_040_000_i64;
    let resume_ms = 1_776_000_100_000_i64;
    let clock = Arc::new(VirtualClock::new(create_ms as u64));
    let repo = EngineScheduleRepo::new(Arc::clone(&hub)).with_clock(Arc::clone(&clock) as _);

    let draft = json!({
        "title": "Half Written Resume",
        "machineId": mid.0,
        "trigger": {
            "kind": "interval",
            "everyMs": 60_000,
            "anchorAt": "2026-04-12T10:00:00.000Z"
        },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": "agent_codex" },
        "mcpServerIds": [],
        "destination": { "kind": "new_session" },
        "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 },
        "prompt": "Recover half written resume"
    });

    repo.create_schedule(&ws, &owner, &sched_id, "req_hr_create", &draft)
        .unwrap();
    clock.set_epoch_ms(pause_ms as u64);
    assert!(
        repo.pause_schedule(&ws, None, &owner, &sched_id, "req_hr_pause")
            .unwrap()
    );

    // Simulate crash right after LoroDoc write for `req_hr_resume`, leaving Flock row at `req_hr_pause`.
    clock.set_epoch_ms(resume_ms as u64);
    apply_half_written_resume_to_doc(&hub, &ws, &sched_id, &owner, "req_hr_resume", resume_ms, 2);
    assert!(repo.get_schedule(&ws, &sched_id).unwrap().is_none());
    assert!(
        repo.list_ts_executable_schedules(&ws, 10, 0)
            .unwrap()
            .is_empty()
    );

    HalfWrittenResumeFixture {
        _temp: temp,
        data_dir,
        hub,
        clock,
        repo,
        ws,
        mid,
        owner,
        sched_id,
        create_ms,
        pause_ms,
        resume_ms,
    }
}

#[test]
fn ts_resume_recovers_half_written_doc_first_state_and_blocks_unsafe_overwrites() {
    let fx = setup_half_written_resume_state("replay");
    let (hub, repo, ws, mid, owner, sched_id, resume_ms) = (
        &fx.hub,
        &fx.repo,
        &fx.ws,
        &fx.mid,
        &fx.owner,
        &fx.sched_id,
        fx.resume_ms,
    );

    // Retrying with the same requestId recovers the missing Flock row publish and returns Ok(true).
    assert!(
        repo.resume_schedule(ws, owner, sched_id, "req_hr_resume")
            .unwrap()
    );
    let recovered = repo.get_schedule(ws, sched_id).unwrap().unwrap();
    assert!(recovered.enabled);
    assert_eq!(recovered.activation_id, "req_hr_resume");
    assert_eq!(recovered.active_from, resume_ms);
    assert_eq!(
        read_schedule_doc_json(hub, ws, sched_id)["timeline"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    assert_eq!(
        repo.list_ts_executable_schedules(ws, 10, 0).unwrap().len(),
        1
    );
    assert!(
        !repo
            .resume_schedule(ws, owner, sched_id, "req_hr_resume")
            .unwrap()
    );

    // Safety guards: never overwrite newer Flock rows, invalid agent configs, or tombstones.
    let sr_room = RoomKey::flock(format!("{}:sr", ws.0));
    let mf_room = RoomKey::flock(format!("{}:mf:{}", ws.0, mid.0));
    let paused_row_base = hub
        .flock_get_optional(ws, &sr_room, &["schedule", sched_id])
        .unwrap()
        .unwrap();

    let mut newer_paused_row = paused_row_base.clone();
    newer_paused_row["enabled"] = json!(false);
    newer_paused_row["activationId"] = json!("req_newer_pause");
    newer_paused_row["updatedAt"] = json!(resume_ms + 5_000);
    hub.flock_put(ws, &sr_room, &["schedule", sched_id], &newer_paused_row)
        .unwrap();
    assert_eq!(
        repo.resume_schedule(ws, owner, sched_id, "req_hr_resume")
            .unwrap_err()
            .kind,
        PortErrorKind::Conflict
    );
    assert_eq!(
        repo.resume_schedule(ws, owner, sched_id, "req_hr_resume_new")
            .unwrap_err()
            .kind,
        PortErrorKind::Conflict
    );
    assert_eq!(
        repo.pause_schedule(ws, None, owner, sched_id, "req_hr_pause_new")
            .unwrap_err()
            .kind,
        PortErrorKind::Conflict
    );
    assert_eq!(
        repo.delete_schedule(ws, owner, sched_id).unwrap_err().kind,
        PortErrorKind::Conflict
    );
    assert_eq!(
        hub.flock_get_optional(ws, &sr_room, &["schedule", sched_id])
            .unwrap()
            .unwrap()["activationId"],
        "req_newer_pause"
    );

    let mut old_paused_row = paused_row_base;
    old_paused_row["enabled"] = json!(false);
    old_paused_row["activationId"] = json!("req_hr_pause");
    old_paused_row["activeFrom"] = json!(fx.create_ms);
    old_paused_row["updatedAt"] = json!(fx.pause_ms);
    hub.flock_put(ws, &sr_room, &["schedule", sched_id], &old_paused_row)
        .unwrap();
    hub.flock_put(
        ws,
        &mf_room,
        &["agentConfig", "agent_codex"],
        &json!({
            "id": "agent_codex",
            "machineId": mid.0,
            "cliType": "codex",
            "needsReview": true
        }),
    )
    .unwrap();
    assert_eq!(
        repo.resume_schedule(ws, owner, sched_id, "req_hr_resume")
            .unwrap_err()
            .kind,
        PortErrorKind::NotFound
    );
    assert_eq!(
        hub.flock_get_optional(ws, &sr_room, &["schedule", sched_id])
            .unwrap()
            .unwrap()["enabled"],
        false
    );
    hub.flock_put(
        ws,
        &mf_room,
        &["agentConfig", "agent_codex"],
        &json!({ "id": "agent_codex", "machineId": mid.0, "cliType": "codex" }),
    )
    .unwrap();

    hub.flock_put(
        ws,
        &sr_room,
        &["tombstone", sched_id],
        &json!({ "deletedAt": resume_ms + 10_000, "actorId": owner.0 }),
    )
    .unwrap();
    assert_eq!(
        repo.resume_schedule(ws, owner, sched_id, "req_hr_resume")
            .unwrap_err()
            .kind,
        PortErrorKind::NotFound
    );
}

#[test]
fn ts_half_written_resume_recovers_on_new_request_id() {
    let fx = setup_half_written_resume_state("new_req");
    let sr_room = RoomKey::flock(format!("{}:sr", fx.ws.0));

    // A follow-up click with a fresh requestId recovers the Flock row and returns Ok(false).
    assert!(
        !fx.repo
            .resume_schedule(&fx.ws, &fx.owner, &fx.sched_id, "req_hr_resume_new")
            .unwrap()
    );

    let recovered = fx.repo.get_schedule(&fx.ws, &fx.sched_id).unwrap().unwrap();
    assert!(recovered.enabled);
    assert_eq!(recovered.activation_id, "req_hr_resume");
    assert_eq!(recovered.active_from, fx.resume_ms);
    let row = fx
        .hub
        .flock_get_optional(&fx.ws, &sr_room, &["schedule", &fx.sched_id])
        .unwrap()
        .unwrap();
    assert_eq!(row["enabled"], true);
    assert_eq!(row["activationId"], "req_hr_resume");
    assert_eq!(
        read_schedule_doc_json(&fx.hub, &fx.ws, &fx.sched_id)["timeline"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    assert_eq!(
        fx.repo
            .list_ts_executable_schedules(&fx.ws, 10, 0)
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn ts_half_written_resume_allows_pause_without_enabling_row() {
    let fx = setup_half_written_resume_state("pause");
    let sr_room = RoomKey::flock(format!("{}:sr", fx.ws.0));

    // Retrying the superseded pause requestId must remain Conflict.
    assert_eq!(
        fx.repo
            .pause_schedule(&fx.ws, None, &fx.owner, &fx.sched_id, "req_hr_pause")
            .unwrap_err()
            .kind,
        PortErrorKind::Conflict
    );

    // Pausing with a fresh requestId must succeed directly to disabled in both doc and Flock.
    fx.clock.advance_ms(5_000);
    assert!(
        fx.repo
            .pause_schedule(&fx.ws, None, &fx.owner, &fx.sched_id, "req_hr_pause_after")
            .unwrap()
    );

    let paused = fx.repo.get_schedule(&fx.ws, &fx.sched_id).unwrap().unwrap();
    assert!(!paused.enabled);
    assert_eq!(paused.activation_id, "req_hr_pause_after");
    assert_eq!(paused.active_from, fx.resume_ms);
    let row = fx
        .hub
        .flock_get_optional(&fx.ws, &sr_room, &["schedule", &fx.sched_id])
        .unwrap()
        .unwrap();
    assert_eq!(row["enabled"], false);
    assert_eq!(row["activationId"], "req_hr_pause_after");
    assert_eq!(row["activeFrom"], fx.resume_ms);
    let doc_json = read_schedule_doc_json(&fx.hub, &fx.ws, &fx.sched_id);
    assert_eq!(doc_json["definition"]["enabled"], false);
    assert_eq!(doc_json["definition"]["activationId"], "req_hr_pause_after");
    assert_eq!(doc_json["timeline"].as_array().unwrap().len(), 4);
    assert!(
        fx.repo
            .list_ts_executable_schedules(&fx.ws, 10, 0)
            .unwrap()
            .is_empty()
    );

    // Verify row and doc remain synchronized for subsequent resume.
    fx.clock.advance_ms(5_000);
    assert!(
        fx.repo
            .resume_schedule(&fx.ws, &fx.owner, &fx.sched_id, "req_hr_resume_clean")
            .unwrap()
    );
    assert!(
        fx.repo
            .get_schedule(&fx.ws, &fx.sched_id)
            .unwrap()
            .unwrap()
            .enabled
    );
}

#[test]
fn ts_half_written_resume_allows_delete_and_writes_tombstone() {
    let fx = setup_half_written_resume_state("delete");
    let sr_room = RoomKey::flock(format!("{}:sr", fx.ws.0));

    fx.clock.advance_ms(5_000);
    fx.repo
        .delete_schedule(&fx.ws, &fx.owner, &fx.sched_id)
        .unwrap();

    let tomb = fx
        .hub
        .flock_get_optional(&fx.ws, &sr_room, &["tombstone", &fx.sched_id])
        .unwrap()
        .expect("delete must persist tombstone");
    assert_eq!(tomb["actorId"], fx.owner.0);
    assert!(
        fx.repo
            .get_schedule(&fx.ws, &fx.sched_id)
            .unwrap()
            .is_none()
    );
    assert!(
        fx.repo
            .list_ts_executable_schedules(&fx.ws, 10, 0)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        fx.repo
            .pause_schedule(&fx.ws, None, &fx.owner, &fx.sched_id, "req_post_del_p")
            .unwrap_err()
            .kind,
        PortErrorKind::NotFound
    );
    assert_eq!(
        fx.repo
            .resume_schedule(&fx.ws, &fx.owner, &fx.sched_id, "req_post_del_r")
            .unwrap_err()
            .kind,
        PortErrorKind::NotFound
    );
    fx.repo
        .delete_schedule(&fx.ws, &fx.owner, &fx.sched_id)
        .unwrap();
}

#[test]
fn ts_half_written_resume_allows_pause_and_delete_when_admission_revoked_while_blocking_resume() {
    let stranger = UserId("local:other_user".to_string());

    // 1) Agent config marked `needsReview: true` still blocks resume but allows owner pause & delete.
    {
        let fx = setup_half_written_resume_state("revoked_cfg_pause");
        let sr_room = RoomKey::flock(format!("{}:sr", fx.ws.0));
        let mf_room = RoomKey::flock(format!("{}:mf:{}", fx.ws.0, fx.mid.0));
        fx.hub
            .flock_put(
                &fx.ws,
                &mf_room,
                &["agentConfig", "agent_codex"],
                &json!({
                    "id": "agent_codex",
                    "machineId": fx.mid.0,
                    "cliType": "codex",
                    "needsReview": true
                }),
            )
            .unwrap();

        assert_eq!(
            fx.repo
                .resume_schedule(&fx.ws, &fx.owner, &fx.sched_id, "req_hr_resume_revoked")
                .unwrap_err()
                .kind,
            PortErrorKind::NotFound
        );
        assert_eq!(
            fx.repo
                .pause_schedule(&fx.ws, None, &stranger, &fx.sched_id, "req_hr_stranger_p")
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );

        fx.clock.advance_ms(5_000);
        assert!(
            fx.repo
                .pause_schedule(
                    &fx.ws,
                    None,
                    &fx.owner,
                    &fx.sched_id,
                    "req_hr_pause_revoked"
                )
                .unwrap()
        );
        let paused = fx.repo.get_schedule(&fx.ws, &fx.sched_id).unwrap().unwrap();
        assert!(!paused.enabled);
        assert_eq!(paused.activation_id, "req_hr_pause_revoked");
        assert_eq!(paused.active_from, fx.resume_ms);
        let row = fx
            .hub
            .flock_get_optional(&fx.ws, &sr_room, &["schedule", &fx.sched_id])
            .unwrap()
            .unwrap();
        assert_eq!(row["enabled"], false);
        assert_eq!(row["activationId"], "req_hr_pause_revoked");
        let doc_json = read_schedule_doc_json(&fx.hub, &fx.ws, &fx.sched_id);
        assert_eq!(doc_json["definition"]["enabled"], false);
        assert_eq!(
            doc_json["definition"]["activationId"],
            "req_hr_pause_revoked"
        );

        assert_eq!(
            fx.repo
                .resume_schedule(&fx.ws, &fx.owner, &fx.sched_id, "req_hr_resume_post_p")
                .unwrap_err()
                .kind,
            PortErrorKind::NotFound
        );
    }

    // 2) `credentials.json` (cloud sign-in) still blocks resume, but allows half-written pause & delete.
    {
        let fx = setup_half_written_resume_state("cred_pause_del");
        let cred_path = fx.data_dir.join("credentials.json");
        std::fs::write(&cred_path, "{}").unwrap();

        assert_eq!(
            fx.repo
                .resume_schedule(&fx.ws, &fx.owner, &fx.sched_id, "req_hr_resume_cred")
                .unwrap_err()
                .kind,
            PortErrorKind::Unavailable
        );
        assert_eq!(
            fx.repo
                .delete_schedule(&fx.ws, &stranger, &fx.sched_id)
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );

        fx.clock.advance_ms(5_000);
        assert!(
            fx.repo
                .pause_schedule(&fx.ws, None, &fx.owner, &fx.sched_id, "req_hr_pause_cred")
                .unwrap()
        );
        assert!(
            !fx.repo
                .get_schedule(&fx.ws, &fx.sched_id)
                .unwrap()
                .unwrap()
                .enabled
        );
        assert_eq!(
            fx.repo
                .resume_schedule(&fx.ws, &fx.owner, &fx.sched_id, "req_hr_resume_cred_2")
                .unwrap_err()
                .kind,
            PortErrorKind::Unavailable
        );
    }

    {
        let fx = setup_half_written_resume_state("cred_del");
        let sr_room = RoomKey::flock(format!("{}:sr", fx.ws.0));
        let mf_room = RoomKey::flock(format!("{}:mf:{}", fx.ws.0, fx.mid.0));
        std::fs::write(fx.data_dir.join("credentials.json"), "{}").unwrap();
        fx.hub
            .flock_put(
                &fx.ws,
                &mf_room,
                &["agentConfig", "agent_codex"],
                &json!({
                    "id": "agent_codex",
                    "machineId": fx.mid.0,
                    "cliType": "codex",
                    "needsReview": true
                }),
            )
            .unwrap();

        assert_eq!(
            fx.repo
                .resume_schedule(&fx.ws, &fx.owner, &fx.sched_id, "req_hr_resume_del")
                .unwrap_err()
                .kind,
            PortErrorKind::Unavailable
        );
        fx.clock.advance_ms(5_000);
        fx.repo
            .delete_schedule(&fx.ws, &fx.owner, &fx.sched_id)
            .unwrap();
        let tomb = fx
            .hub
            .flock_get_optional(&fx.ws, &sr_room, &["tombstone", &fx.sched_id])
            .unwrap()
            .expect("delete must persist tombstone even when admission is revoked");
        assert_eq!(tomb["actorId"], fx.owner.0);
        assert!(
            fx.repo
                .get_schedule(&fx.ws, &fx.sched_id)
                .unwrap()
                .is_none()
        );
    }
}

#[test]
fn ts_schedule_create_edit_request_run_supports_own_existing_manual_and_message() {
    use lody_ports::VirtualClock;
    let temp_dir = tempfile::tempdir().unwrap();
    let data_dir = temp_dir.path().to_path_buf();
    let ws = WorkspaceId("lw_ts_msgs_targets".to_string());
    let mid = MachineId("m_ts_msgs_1".to_string());
    let owner = UserId("local:owner_1".to_string());
    let stranger = UserId("local:stranger_2".to_string());
    seed_pure_local_origin_files(&data_dir, &ws, &mid, &owner);

    let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
    let meta_room = RoomKey::meta();
    let mf_room = RoomKey::flock(format!("{}:mf:{}", ws.0, mid.0));
    hub.flock_put(
        &ws,
        &mf_room,
        &["agentConfig", "agent_codex"],
        &json!({ "id": "agent_codex", "machineId": mid.0, "cliType": "codex" }),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &meta_room,
        &["e", &format!("machine-{}", mid.0)],
        &json!(true),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &meta_room,
        &["m", &format!("machine-{}", mid.0), "ownerUserId"],
        &json!(owner.0),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &meta_room,
        &["m", &format!("machine-{}", mid.0), "id"],
        &json!(mid.0),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &meta_room,
        &["e", "session-existing_live"],
        &json!(true),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &meta_room,
        &["m", "session-existing_live", "id"],
        &json!("existing_live"),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &meta_room,
        &["m", "session-existing_live", "userId"],
        &json!(owner.0),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &meta_room,
        &["m", "session-existing_live", "machineId"],
        &json!(mid.0),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &meta_room,
        &["m", "session-existing_live", "agentConfigId"],
        &json!("agent_codex"),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &meta_room,
        &["e", "session-existing_deleted"],
        &json!(false),
    )
    .unwrap();

    let clock = Arc::new(VirtualClock::new(1_776_100_000_000));
    let repo = EngineScheduleRepo::new(Arc::clone(&hub)).with_clock(Arc::clone(&clock) as _);

    // 1) `create_schedule` with `own_session` + omitted `mcpServerIds` + `cron` succeeds and is executable.
    let own_cron_draft = json!({
        "title": "Own Cron",
        "trigger": { "kind": "cron", "expression": "*/15 * * * *", "timeZone": "UTC" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 },
        "destination": { "kind": "own_session", "epoch": 2 },
        "machineId": mid.0,
        "agent": { "agentConfigId": "agent_codex" },
        "prompt": "Run own cron check"
    });
    repo.create_schedule(&ws, &owner, "sched_own_cron", "req_own_1", &own_cron_draft)
        .unwrap();
    let exec_own = repo
        .get_ts_executable_schedule(&ws, "sched_own_cron")
        .unwrap()
        .expect("own_session + cron without mcpServerIds should be executable");
    assert_eq!(
        exec_own.record.destination,
        lody_ports::ScheduleDestination::OwnSession { epoch: 2 }
    );
    assert!(exec_own.message_payload.is_none());

    // 2) Deleted destination session or existing_session + project must fail closed.
    let mut bad_deleted_dest = json!({
        "title": "Once Deleted Target",
        "trigger": { "kind": "once", "at": "2026-04-12T10:05:00.000Z" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 },
        "destination": { "kind": "existing_session", "sessionId": "existing_deleted" },
        "machineId": mid.0,
        "agent": { "agentConfigId": "agent_codex" },
        "prompt": "Hello"
    });
    assert_eq!(
        repo.create_schedule(
            &ws,
            &owner,
            "sched_del_dest",
            "req_del_d",
            &bad_deleted_dest
        )
        .unwrap_err()
        .kind,
        PortErrorKind::InvalidInput
    );
    bad_deleted_dest["destination"] =
        json!({ "kind": "existing_session", "sessionId": "existing_live" });
    bad_deleted_dest["project"] = json!({ "kind": "local", "localProjectId": "proj_1" });
    assert_eq!(
        repo.create_schedule(
            &ws,
            &owner,
            "sched_bad_proj",
            "req_bad_p",
            &bad_deleted_dest
        )
        .unwrap_err()
        .kind,
        PortErrorKind::InvalidInput
    );

    // 3) `once` + `existing_session` + `messageVersion: 1` (attachment-only, empty authored prompt) persists `message`.
    let msg_draft = json!({
        "title": "Attachment Only",
        "trigger": { "kind": "once", "at": "2026-04-12T10:05:00.000Z" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 },
        "destination": { "kind": "existing_session", "sessionId": "existing_live" },
        "machineId": mid.0,
        "agent": { "agentConfigId": "agent_codex" },
        "prompt": "",
        "messageVersion": 1,
        "message": {
            "inputBlocks": [{
                "type": "image",
                "imageId": "img_1",
                "mimeType": "image/png",
                "sizeBytes": 128,
                "transport": "local",
                "machineId": mid.0,
                "localImageId": "img_1"
            }],
            "rolePromptPrefix": "Act concisely.",
            "agentRoleId": "role_reviewer",
            "agentRoleRevision": 3,
            "agentRoleSnapshot": { "name": "Reviewer" }
        }
    });
    repo.create_schedule(&ws, &owner, "sched_msg_1", "req_msg_1", &msg_draft)
        .unwrap();
    let exec_msg = repo
        .get_ts_executable_schedule(&ws, "sched_msg_1")
        .unwrap()
        .expect("scheduled message with image block and empty prompt must be executable");
    assert_eq!(exec_msg.record.prompt_text, "");
    let saved_msg = exec_msg
        .message_payload
        .as_ref()
        .expect("message payload must be preserved in schedule doc");
    assert_eq!(saved_msg["rolePromptPrefix"], "Act concisely.");
    assert_eq!(saved_msg["agentRoleId"], "role_reviewer");

    // 4) `manual` schedule + `request_run` persists manual trigger entry and supports paused run lookup.
    let manual_draft = json!({
        "title": "Manual Check",
        "trigger": { "kind": "manual" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 },
        "destination": { "kind": "own_session", "epoch": 1 },
        "machineId": mid.0,
        "agent": { "agentConfigId": "agent_codex" },
        "prompt": "Manual run prompt"
    });
    repo.create_schedule(&ws, &owner, "sched_manual_1", "req_man_init", &manual_draft)
        .unwrap();
    assert!(
        repo.pause_schedule(&ws, None, &owner, "sched_manual_1", "req_man_pause")
            .unwrap()
    );
    assert_eq!(
        repo.request_run(&ws, &stranger, "sched_manual_1", "req_run_1")
            .unwrap_err()
            .kind,
        PortErrorKind::Forbidden
    );
    clock.advance_ms(2_000);
    repo.request_run(&ws, &owner, "sched_manual_1", "req_run_1")
        .unwrap();
    let reqs = repo.list_ts_manual_run_requests(&ws).unwrap();
    assert_eq!(reqs.len(), 1);
    assert_eq!(reqs[0].schedule_id, "sched_manual_1");
    assert_eq!(reqs[0].manual_run_id, "req_run_1");
    assert_eq!(reqs[0].activation_id, "req_man_pause");
    assert!(
        repo.get_ts_executable_schedule(&ws, "sched_manual_1")
            .unwrap()
            .is_none(),
        "disabled schedule excluded from auto-planning"
    );
    let paused_for_manual = repo
        .get_ts_executable_schedule_for_run(&ws, "sched_manual_1", true)
        .unwrap()
        .expect("manual run resolves disabled schedule when activation matches");
    assert!(!paused_for_manual.record.enabled);

    // Tombstoned schedule cannot receive `request_run`.
    repo.delete_schedule(&ws, &owner, "sched_manual_1").unwrap();
    assert_eq!(
        repo.request_run(&ws, &owner, "sched_manual_1", "req_run_2")
            .unwrap_err()
            .kind,
        PortErrorKind::NotFound
    );
}

#[test]
fn cloud_machine_schedule_mutations_enforce_capabilities_and_allow_human_target() {
    use lody_ports::{ErrorCode, ScheduleRepoPort as _, VirtualClock};

    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    let user_mid = MachineId("m_user_origin".to_string());
    let cloud_mid = MachineId("m_cloud_target".to_string());
    let stale_cloud_mid = MachineId("m_cloud_stale".to_string());
    let foreign_user_mid = MachineId("m_foreign_user".to_string());
    let ws = &WorkspaceId("ws_cloud_engine_1".to_string());
    let owner = UserId("user_human_1".to_string());

    std::fs::write(
        data_dir.join("credentials.json"),
        json!({
            "token": "tok_cloud_test",
            "user": { "id": owner.0 },
            "machine": { "machineId": user_mid.0 }
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(
        data_dir.join("local-identity.json"),
        json!({ "userId": owner.0 }).to_string(),
    )
    .unwrap();
    std::fs::write(
        data_dir.join("workspace-catalog.json"),
        json!({
            "identity": { "userId": owner.0 },
            "machine": { "machineId": user_mid.0 },
            "workspaces": [{ "workspaceId": ws.0, "slug": "cloud-ws", "role": "owner", "state": "active" }]
        })
        .to_string(),
    )
    .unwrap();

    let hub = Arc::new(LoroEngineHub::open_dir(&data_dir, user_mid.clone()).unwrap());
    let meta_room = RoomKey::meta();
    let u_doc = format!("machine-{}", user_mid.0);
    hub.flock_put(ws, &meta_room, &["e", &u_doc], &json!(true))
        .unwrap();
    hub.flock_put(
        ws,
        &meta_room,
        &["m", &u_doc, "ownerUserId"],
        &json!(owner.0),
    )
    .unwrap();
    hub.flock_put(ws, &meta_room, &["m", &u_doc, "hostType"], &json!("user"))
        .unwrap();
    hub.flock_put(
        ws,
        &meta_room,
        &["m", &u_doc, "protocolCapabilities"],
        &json!({ "schedules": 3 }),
    )
    .unwrap();

    let c_doc = format!("machine-{}", cloud_mid.0);
    hub.flock_put(ws, &meta_room, &["e", &c_doc], &json!(true))
        .unwrap();
    hub.flock_put(
        ws,
        &meta_room,
        &["m", &c_doc, "ownerUserId"],
        &json!(format!("svc_ws_{}", ws.0)),
    )
    .unwrap();
    hub.flock_put(ws, &meta_room, &["m", &c_doc, "hostType"], &json!("cloud"))
        .unwrap();
    hub.flock_put(
        ws,
        &meta_room,
        &["m", &c_doc, "protocolCapabilities"],
        &json!({ "schedules": 3, "managedCloudSchedules": 1 }),
    )
    .unwrap();

    let sc_doc = format!("machine-{}", stale_cloud_mid.0);
    hub.flock_put(ws, &meta_room, &["e", &sc_doc], &json!(true))
        .unwrap();
    hub.flock_put(
        ws,
        &meta_room,
        &["m", &sc_doc, "ownerUserId"],
        &json!(format!("svc_ws_{}", ws.0)),
    )
    .unwrap();
    hub.flock_put(ws, &meta_room, &["m", &sc_doc, "hostType"], &json!("cloud"))
        .unwrap();
    hub.flock_put(
        ws,
        &meta_room,
        &["m", &sc_doc, "protocolCapabilities"],
        &json!({ "schedules": 3 }),
    )
    .unwrap();

    let f_doc = format!("machine-{}", foreign_user_mid.0);
    hub.flock_put(ws, &meta_room, &["e", &f_doc], &json!(true))
        .unwrap();
    hub.flock_put(ws, &meta_room, &["m", &f_doc, "hostType"], &json!("user"))
        .unwrap();

    for mid in [&user_mid, &cloud_mid, &stale_cloud_mid] {
        let mf_room = RoomKey::flock(format!("{}:mf:{}", ws.0, mid.0));
        hub.flock_put(
            ws,
            &mf_room,
            &["agentConfig", "agent_codex"],
            &json!({
                "id": "agent_codex",
                "machineId": mid.0,
                "name": "Codex",
                "cliType": "codex",
                "agentType": "codex",
                "env": {}
            }),
        )
        .unwrap();
    }

    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
    let repo = EngineScheduleRepo::new(Arc::clone(&hub)).with_clock(Arc::clone(&clock) as _);

    let cloud_draft = json!({
        "title": "Cloud Sync Check",
        "trigger": {
            "kind": "interval",
            "everyMs": 300_000,
            "anchorAt": "2026-04-12T00:00:00.000Z"
        },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 },
        "destination": { "kind": "new_session" },
        "machineId": cloud_mid.0,
        "agent": { "agentConfigId": "agent_codex" },
        "prompt": "Check cloud health"
    });
    repo.create_schedule(ws, &owner, "sched_cloud_ok", "req_c_create", &cloud_draft)
        .unwrap();

    let rec = repo
        .get_schedule(ws, "sched_cloud_ok")
        .unwrap()
        .expect("cloud schedule stored");
    assert_eq!(rec.machine_id, cloud_mid);
    assert_eq!(rec.author_user_id, owner);

    // Pause, resume, and reassigning an enabled schedule back to the user machine succeed.
    assert!(
        repo.pause_schedule(ws, None, &owner, "sched_cloud_ok", "req_c_pause")
            .unwrap()
    );
    assert!(
        repo.resume_schedule(ws, &owner, "sched_cloud_ok", "req_c_resume")
            .unwrap()
    );
    let mut moved_to_user = cloud_draft.clone();
    moved_to_user["machineId"] = json!(user_mid.0);
    repo.edit_schedule(ws, &owner, "sched_cloud_ok", "req_c_move", &moved_to_user)
        .unwrap();
    let moved_rec = repo.get_schedule(ws, "sched_cloud_ok").unwrap().unwrap();
    assert_eq!(moved_rec.machine_id, user_mid);
    assert!(moved_rec.enabled);

    // Stale cloud machine without managedCloudSchedules >= 1 fails closed.
    let mut stale_draft = cloud_draft.clone();
    stale_draft["machineId"] = json!(stale_cloud_mid.0);
    let err_stale = repo
        .create_schedule(ws, &owner, "sched_cloud_stale", "req_c_stale", &stale_draft)
        .unwrap_err();
    assert_eq!(err_stale.kind, PortErrorKind::Unavailable);

    // Remote user machine still returns MachineIdMismatch.
    let mut foreign_draft = cloud_draft;
    foreign_draft["machineId"] = json!(foreign_user_mid.0);
    let err_foreign = repo
        .create_schedule(ws, &owner, "sched_foreign", "req_c_foreign", &foreign_draft)
        .unwrap_err();
    assert_eq!(err_foreign.code(), ErrorCode::MachineIdMismatch);
}

#[test]
fn ts_schedule_agent_role_requires_v5_persists_summary_and_stays_executable() {
    let dir = tempfile::tempdir().unwrap();
    let mid = MachineId("m_role_v5".to_string());
    let ws = WorkspaceId("ws_role_v5".to_string());
    let owner = UserId("u_owner".to_string());
    std::fs::write(
        dir.path().join("credentials.json"),
        json!({
            "token": "tok_role_test",
            "user": { "id": owner.0 },
            "machine": { "machineId": mid.0 }
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(
        dir.path().join("local-identity.json"),
        json!({ "userId": owner.0 }).to_string(),
    )
    .unwrap();
    std::fs::write(
        dir.path().join("workspace-catalog.json"),
        json!({
            "identity": { "userId": owner.0 },
            "machine": { "machineId": mid.0 },
            "workspaces": [{ "workspaceId": ws.0, "slug": "role-ws", "role": "owner", "state": "active" }]
        })
        .to_string(),
    )
    .unwrap();
    let hub = Arc::new(LoroEngineHub::open_dir(dir.path(), mid.clone()).unwrap());

    let meta_room = RoomKey::meta();
    let m_doc = format!("machine-{}", mid.0);
    hub.flock_put(&ws, &meta_room, &["e", &m_doc], &json!(true))
        .unwrap();
    hub.flock_put(
        &ws,
        &meta_room,
        &["m", &m_doc, "ownerUserId"],
        &json!(owner.0),
    )
    .unwrap();
    hub.flock_put(&ws, &meta_room, &["m", &m_doc, "hostType"], &json!("user"))
        .unwrap();
    hub.flock_put(
        &ws,
        &meta_room,
        &["m", &m_doc, "protocolCapabilities"],
        &json!({ "schedules": 4 }),
    )
    .unwrap();
    let mf_room = RoomKey::flock(format!("{}:mf:{}", ws.0, mid.0));
    hub.flock_put(
        &ws,
        &mf_room,
        &["agentConfig", "agent_codex"],
        &json!({
            "id": "agent_codex",
            "machineId": mid.0,
            "name": "Codex",
            "cliType": "codex",
            "agentType": "codex",
            "env": {}
        }),
    )
    .unwrap();

    let clock = Arc::new(lody_ports::VirtualClock::new(1_776_000_000_000));
    let repo = EngineScheduleRepo::new(Arc::clone(&hub)).with_clock(Arc::clone(&clock) as _);

    let snapshot = json!({
        "id": "role_reviewer",
        "revision": 3,
        "name": "Reviewer",
        "emoji": "🔍"
    });
    let role_draft = json!({
        "title": "Nightly Role Check",
        "trigger": {
            "kind": "interval",
            "everyMs": 300_000,
            "anchorAt": "2026-04-12T00:00:00.000Z"
        },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 },
        "destination": { "kind": "new_session" },
        "machineId": mid.0,
        "agent": {
            "agentConfigId": "agent_codex",
            "modeId": "plan",
            "agentRole": {
                "id": " role_reviewer ",
                "revision": 3,
                "snapshot": {
                    "id": " role_reviewer ",
                    "revision": 3,
                    "name": " Reviewer ",
                    "emoji": "🔍"
                },
                "promptPrefix": "Review carefully."
            }
        },
        "prompt": "Check today's PRs"
    });

    // Machines on schedules v4 reject Role-bound schedules.
    let err_v4 = repo
        .create_schedule(&ws, &owner, "sched_role_1", "req_role_v4", &role_draft)
        .unwrap_err();
    assert_eq!(err_v4.kind, PortErrorKind::Unavailable);

    // Upgrade target machine to v5 and verify snapshot mismatch is rejected.
    hub.flock_put(
        &ws,
        &meta_room,
        &["m", &m_doc, "protocolCapabilities"],
        &json!({ "schedules": 5 }),
    )
    .unwrap();
    let mut mismatched = role_draft.clone();
    mismatched["agent"]["agentRole"]["snapshot"]["id"] = json!("role_other");
    let err_mismatch = repo
        .create_schedule(&ws, &owner, "sched_role_bad", "req_role_bad", &mismatched)
        .unwrap_err();
    assert_eq!(err_mismatch.kind, PortErrorKind::InvalidInput);

    // Valid nested agentRole trims id/snapshot fields, persists summary, and stays executable.
    repo.create_schedule(&ws, &owner, "sched_role_1", "req_role_v5", &role_draft)
        .unwrap();

    let listed = repo.list_schedule_page(&ws, None, 10, 0).unwrap();
    assert_eq!(listed.schedules.len(), 1);
    assert_eq!(
        listed.schedules[0].agent_role_id.as_deref(),
        Some("role_reviewer")
    );
    assert_eq!(listed.schedules[0].agent_role_snapshot, Some(snapshot));

    let exec = repo.list_ts_executable_schedules(&ws, 10, 0).unwrap();
    assert_eq!(exec.len(), 1);
    assert_eq!(exec[0].record.schedule_id, "sched_role_1");
    assert_eq!(
        exec[0].raw_definition["agent"]["agentRole"]["snapshot"]["name"],
        json!("Reviewer")
    );
}
