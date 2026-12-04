use lody_engine::{
    E2EE_INTENT_KIND_MACHINE_INPUT, EngineScheduleRepo, ExecutionIntentInput, FlockProjectStore,
    LoroEngineHub, RepoEngineClient, RoostHistoryStore, canonical_turn_content_digest,
    verify_execution_intent,
};
use lody_ports::{
    EnginePort, EpochKeyMaterial, HistoryBlock, HistoryPort, HistoryTurnRecord, MachineId,
    MachineSignTurnRequest, PortErrorKind, ProjectStorePort, QueuedDraftItem, ScheduleDestination,
    ScheduleEditPatch, ScheduleMisfirePolicy, ScheduleOverlapPolicy, ScheduleProposalInput,
    ScheduleRecord, ScheduleRepoPort, ScheduleRetryPolicy, SessionId, SessionMetaSnapshot,
    SessionPullRequestLink, SessionRunStatus, TurnId, TurnTerminalOutcome, UserId, WorkspaceId,
    WorkspaceSecurityMode,
};
use serde_json::json;
use std::sync::Arc;

fn decode_hex_64(raw: &str) -> [u8; 64] {
    let mut out = [0u8; 64];
    let (chunks, _) = raw.as_bytes().as_chunks::<2>();
    for (i, chunk) in chunks.iter().enumerate() {
        out[i] = u8::from_str_radix(std::str::from_utf8(chunk).unwrap(), 16).unwrap();
    }
    out
}

#[test]
fn persistent_loro_engine_adapters_survive_reopen_for_meta_projects_roost_and_schedules() {
    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let proj_dir = temp.path().join("repo-alpha");
    std::fs::create_dir_all(&proj_dir).unwrap();

    let mid = MachineId("m_engine_1".to_string());
    let ws = WorkspaceId("local".to_string());
    let sid = SessionId("sess_persist_1".to_string());
    let uid = UserId("u_alice".to_string());
    let tid = TurnId("turn_roost_1".to_string());

    let registered_proj_id;
    let proposal_id;

    {
        let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
        let engine = RepoEngineClient::new(Arc::clone(&hub));
        let projects = FlockProjectStore::local(Arc::clone(&hub));
        let history = RoostHistoryStore::new(Arc::clone(&hub));
        let schedules = EngineScheduleRepo::new(Arc::clone(&hub));

        assert!(engine.is_connected());
        assert_eq!(
            engine.read_workspace_security_mode(&ws).unwrap(),
            WorkspaceSecurityMode::Plaintext
        );

        let proj_first = projects.register_project("alpha", &proj_dir).unwrap();
        let proj_dup = projects.register_project("alpha-dup", &proj_dir).unwrap();
        assert_eq!(proj_first.project_id, proj_dup.project_id);
        registered_proj_id = proj_first.project_id.clone();

        engine
            .upsert_session_meta(&SessionMetaSnapshot {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                root_session_id: sid.clone(),
                owner_user_id: uid.clone(),
                owner_machine_id: mid.clone(),
                deleted: false,
                local_project_id: Some(registered_proj_id.clone()),
                base_branch: Some("main".to_string()),
                title: Some("Engine Test".to_string()),
                status: SessionRunStatus::Running,
                queue_paused: false,
                queued_count: 1,
                agent_config_id: Some("codex".to_string()),
                agent_config_fingerprint: None,
                latest_user_msg_id: Some(tid.clone()),
                last_handled_user_msg_id: None,
                linked_pull_requests: vec![SessionPullRequestLink {
                    url: "https://github.com/LodyAI/Lody/pull/3066".to_string(),
                    status: "open".to_string(),
                }],
            })
            .unwrap();

        engine
            .enqueue_draft(
                &ws,
                &sid,
                &QueuedDraftItem {
                    turn_id: TurnId("draft_1".to_string()),
                    author_user_id: uid.clone(),
                    prompt_text: "queued follow-up".to_string(),
                    signature_hex: None,
                },
            )
            .unwrap();
        engine.set_message_queue_paused(&ws, &sid, true).unwrap();

        assert!(!history.is_user_turn_durable(&ws, &sid, &tid).unwrap());
        history
            .upsert_turn_record(
                &ws,
                &sid,
                &HistoryTurnRecord {
                    turn_id: tid.clone(),
                    author_user_id: Some(uid.clone()),
                    user_prompt: "initial prompt".to_string(),
                    assistant_blocks: Vec::new(),
                    outcome: None,
                },
            )
            .unwrap();
        assert!(history.is_user_turn_durable(&ws, &sid, &tid).unwrap());

        history
            .upsert_turn_record(
                &ws,
                &sid,
                &HistoryTurnRecord {
                    turn_id: tid.clone(),
                    author_user_id: Some(uid.clone()),
                    user_prompt: "initial prompt".to_string(),
                    assistant_blocks: vec![HistoryBlock::Text {
                        text: "assistant answer".to_string(),
                    }],
                    outcome: Some(TurnTerminalOutcome::Finished),
                },
            )
            .unwrap();

        let prop1 = schedules
            .propose_schedule(&ScheduleProposalInput {
                workspace_id: ws.clone(),
                invoking_session_id: sid.clone(),
                author: uid.clone(),
                request_id: "req_sched_1".to_string(),
                title: "Daily Audit".to_string(),
                prompt_text: "run audit".to_string(),
                rule: json!({ "kind": "daily", "hour": 9, "minute": 0 }),
            })
            .unwrap();
        let prop2 = schedules
            .propose_schedule(&ScheduleProposalInput {
                workspace_id: ws.clone(),
                invoking_session_id: sid.clone(),
                author: uid.clone(),
                request_id: "req_sched_1".to_string(),
                title: "Daily Audit".to_string(),
                prompt_text: "run audit".to_string(),
                rule: json!({ "kind": "daily", "hour": 9, "minute": 0 }),
            })
            .unwrap();
        assert_eq!(prop1.proposal_id, prop2.proposal_id);
        proposal_id = prop1.proposal_id;

        schedules
            .upsert_schedule(&ScheduleRecord {
                schedule_id: "sched_daily_1".to_string(),
                workspace_id: ws.clone(),
                session_id: Some(sid.clone()),
                author_user_id: uid.clone(),
                machine_id: mid.clone(),
                title: "Daily Audit".to_string(),
                rule: json!({ "kind": "daily", "hour": 9, "minute": 0 }),
                prompt_text: "run audit".to_string(),
                enabled: true,
                activation_id: "act_1".to_string(),
                active_from: 1_000,
                misfire_policy: ScheduleMisfirePolicy::Skip,
                overlap_policy: ScheduleOverlapPolicy::Skip,
                destination: ScheduleDestination::OwnSession { epoch: 0 },
                retry_policy: ScheduleRetryPolicy::default(),
                adapter_id: "codex".to_string(),
                definition_fingerprint: "fp_daily_1".to_string(),
                content_revision: 1,
            })
            .unwrap();
    }

    let hub2 = LoroEngineHub::open_dir(&data_dir, mid).unwrap();
    let engine2 = RepoEngineClient::new(Arc::clone(&hub2));
    let projects2 = FlockProjectStore::local(Arc::clone(&hub2));
    let history2 = RoostHistoryStore::new(Arc::clone(&hub2));
    let schedules2 = EngineScheduleRepo::new(Arc::clone(&hub2));

    let restored_proj = projects2
        .get_project(&registered_proj_id)
        .unwrap()
        .expect("project persisted in machine flock");
    assert_eq!(restored_proj.name, "alpha");
    assert_eq!(projects2.list_projects().unwrap().len(), 1);

    let restored_meta = engine2
        .read_session_meta(&ws, &sid)
        .unwrap()
        .expect("session meta persisted in repo-meta");
    assert!(restored_meta.queue_paused);
    assert_eq!(restored_meta.linked_pull_requests.len(), 1);
    assert_eq!(engine2.list_session_metas(&ws).unwrap().len(), 1);

    let promoted = engine2
        .promote_next_queued_draft(&ws, &sid)
        .unwrap()
        .expect("draft persisted in session doc");
    assert_eq!(promoted.turn_id, TurnId("draft_1".to_string()));
    assert!(
        engine2
            .promote_next_queued_draft(&ws, &sid)
            .unwrap()
            .is_none()
    );

    assert!(history2.is_user_turn_durable(&ws, &sid, &tid).unwrap());
    let turns = history2.read_turns_by_session_id(&sid).unwrap();
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0].turn_id, tid);
    assert_eq!(turns[0].outcome, Some(TurnTerminalOutcome::Finished));
    assert_eq!(turns[0].assistant_blocks.len(), 1);

    let listed_scheds = schedules2
        .list_schedules(&ws, Some("audit"), 10, 0)
        .unwrap();
    assert_eq!(listed_scheds.len(), 1);
    assert_eq!(listed_scheds[0].schedule_id, "sched_daily_1");

    let non_owner_err = schedules2
        .propose_schedule_edit(
            &ws,
            &sid,
            &UserId("u_bob".to_string()),
            "sched_daily_1",
            "req_edit_bad",
            &ScheduleEditPatch {
                title: Some("Hijack".to_string()),
                prompt_text: None,
                rule: None,
            },
        )
        .unwrap_err();
    assert_eq!(non_owner_err.kind, PortErrorKind::Forbidden);

    let edit_prop = schedules2
        .propose_schedule_edit(
            &ws,
            &sid,
            &uid,
            "sched_daily_1",
            "req_edit_1",
            &ScheduleEditPatch {
                title: Some("Daily Audit v2".to_string()),
                prompt_text: None,
                rule: None,
            },
        )
        .unwrap();
    assert_ne!(edit_prop.proposal_id, proposal_id);
    assert_eq!(edit_prop.base_revision, Some(1));

    assert!(
        schedules2
            .pause_schedule(&ws, Some(&sid), &uid, "sched_daily_1", "req_pause_1")
            .unwrap()
    );
    assert!(
        !schedules2
            .pause_schedule(&ws, Some(&sid), &uid, "sched_daily_1", "req_pause_2")
            .unwrap()
    );
    let paused = schedules2
        .get_schedule(&ws, "sched_daily_1")
        .unwrap()
        .unwrap();
    assert!(!paused.enabled);
    assert_eq!(paused.content_revision, 2);
}

#[test]
fn encrypted_workspace_signs_machine_intents_and_enforces_schedule_authorization() {
    let mid = MachineId("m_e2ee_1".to_string());
    let ws = WorkspaceId("ws_e2ee_real".to_string());
    let sid = SessionId("sess_e2ee_1".to_string());
    let tid = TurnId("turn_e2ee_1".to_string());

    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = RepoEngineClient::new(Arc::clone(&hub));

    let unconfigured_err = engine
        .sign_machine_turn_intent(&MachineSignTurnRequest {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            target_machine_id: mid.clone(),
            turn_id: tid.clone(),
            prompt_text: "resume".to_string(),
            adapter_id: "codex".to_string(),
        })
        .unwrap_err();
    assert_eq!(unconfigured_err.kind, PortErrorKind::CapabilityUnavailable);

    let genesis = [0x42u8; 32];
    let seed = [0x17u8; 32];
    let pubkey = hub
        .configure_workspace_e2ee(&ws, genesis, seed, &[])
        .unwrap();
    engine
        .install_workspace_epoch_keys(
            &ws,
            &[EpochKeyMaterial {
                epoch: 1,
                key_bytes: vec![0x99u8; 32],
            }],
        )
        .unwrap();

    assert!(matches!(
        engine.read_workspace_security_mode(&ws).unwrap(),
        WorkspaceSecurityMode::Encrypted { .. }
    ));

    let req = MachineSignTurnRequest {
        workspace_id: ws.clone(),
        session_id: sid.clone(),
        target_machine_id: mid.clone(),
        turn_id: tid.clone(),
        prompt_text: "continue after CI".to_string(),
        adapter_id: "codex".to_string(),
    };
    let signed = engine.sign_machine_turn_intent(&req).unwrap();
    let sig_bytes = decode_hex_64(&signed.signature_hex);
    let digest = canonical_turn_content_digest(&req);
    assert!(
        verify_execution_intent(
            &pubkey,
            &sig_bytes,
            &ExecutionIntentInput {
                kind: E2EE_INTENT_KIND_MACHINE_INPUT,
                genesis: &genesis,
                workspace_id: &ws.0,
                target_machine_id: &mid.0,
                scope: &sid.0,
                message_id: &tid.0,
                content_digest: &digest,
            },
        )
        .unwrap()
    );

    assert!(
        !engine
            .verify_schedule_authorization(&ws, "sched_e2ee", "fp_v1")
            .unwrap()
    );
    engine
        .record_schedule_authorization(&ws, "sched_e2ee", "fp_v1", &mid.0, "auth_msg_1")
        .unwrap();
    assert!(
        engine
            .verify_schedule_authorization(&ws, "sched_e2ee", "fp_v1")
            .unwrap()
    );
    assert!(
        !engine
            .verify_schedule_authorization(&ws, "sched_e2ee", "fp_tampered")
            .unwrap()
    );

    engine
        .configure_workspace_remote(
            &ws,
            &lody_ports::WorkspaceRemoteSyncConfig {
                remote_id: "lody-cloud".to_string(),
                sync_url: "https://streams.example.test".to_string(),
                auth_token: "tok_v1".to_string(),
                encrypted: true,
                aad_domain: Some(format!("lody-e2ee:{}", hex_encode_32(&genesis))),
            },
        )
        .unwrap();
    let status = hub.remote_status(&ws, "lody-cloud").unwrap();
    assert_eq!(status.health, lody_ports::WorkspaceRemoteSyncHealth::Idle);

    engine.remove_workspace_remote(&ws, "lody-cloud").unwrap();
}

fn hex_encode_32(bytes: &[u8; 32]) -> String {
    let mut out = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}
