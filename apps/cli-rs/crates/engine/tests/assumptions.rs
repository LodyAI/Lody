use lody_engine::{
    EngineScheduleRepo, ExecutionIntentAuthority, FlockProjectStore, LoroEngineHub,
    RepoEngineClient, RoostHistoryStore,
};
use lody_ports::{
    EnginePort, EpochKeyMaterial, HistoryBlock, HistoryPort, HistoryTurnRecord, MachineId,
    MachineSignTurnRequest, MachineSignedTurnIntent, PortErrorKind, PortResult, ProjectStorePort,
    QueuedDraftItem, ScheduleDestination, ScheduleMisfirePolicy, ScheduleOverlapPolicy,
    ScheduleProposalInput, ScheduleRepoPort, SessionId, SessionMetaSnapshot,
    SessionPullRequestLink, SessionRunStatus, TurnId, TurnTerminalOutcome, UserId, WorkspaceId,
    WorkspaceSecurityMode,
};
use serde_json::{Value, json};
use std::sync::Arc;

#[path = "assumptions/agent_switch_handover.rs"]
mod agent_switch_handover;
#[path = "assumptions/roost_transport.rs"]
mod roost_transport;
#[path = "assumptions/ts_schedule_mutations.rs"]
mod ts_schedule_mutations;
#[path = "assumptions/ts_schedules.rs"]
mod ts_schedules;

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
        let proj_same = projects.register_project("alpha", &proj_dir).unwrap();
        assert_eq!(proj_same, proj_first);
        let proj_renamed = projects.register_project("alpha-dup", &proj_dir).unwrap();
        assert_eq!(proj_renamed.project_id, proj_first.project_id);
        assert_eq!(proj_renamed.name, "alpha-dup");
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
    assert_eq!(restored_proj.name, "alpha-dup");
    assert_eq!(projects2.list_projects().unwrap().len(), 1);

    let restored_meta = engine2
        .read_session_meta(&ws, &sid)
        .unwrap()
        .expect("session meta persisted in repo-meta");
    assert!(restored_meta.queue_paused);
    assert_eq!(restored_meta.linked_pull_requests.len(), 1);
    assert_eq!(engine2.list_session_metas(&ws).unwrap().len(), 1);
    assert!(
        hub2.flock_get_optional(
            &ws,
            &loro_repo_engine::RoomKey::meta(),
            &["session", &sid.0]
        )
        .unwrap()
        .is_none(),
        "shadow [\"session\", id] key must not be written"
    );
    assert_eq!(
        hub2.flock_get_optional(
            &ws,
            &loro_repo_engine::RoomKey::meta(),
            &["e", &format!("session-{}", sid.0)],
        )
        .unwrap(),
        Some(json!(true))
    );

    let promote_err = engine2.promote_next_queued_draft(&ws, &sid).unwrap_err();
    assert_eq!(promote_err.kind, PortErrorKind::CapabilityUnavailable);

    assert!(history2.is_user_turn_durable(&ws, &sid, &tid).unwrap());
    let turns = history2.read_turns_by_session_id(&sid).unwrap();
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0].turn_id, tid);
    assert_eq!(turns[0].outcome, Some(TurnTerminalOutcome::Finished));
    assert_eq!(turns[0].assistant_blocks.len(), 1);

    let replayed = schedules2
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
    assert_eq!(replayed.proposal_id, proposal_id);
}

struct TestV2IntentAuthority {
    signer_device_id: String,
}

impl ExecutionIntentAuthority for TestV2IntentAuthority {
    fn sign_machine_turn_intent(
        &self,
        request: &MachineSignTurnRequest,
    ) -> PortResult<MachineSignedTurnIntent> {
        Ok(MachineSignedTurnIntent {
            signature_hex: format!("v2_sig:{}:{}", request.session_id.0, request.turn_id.0),
            signer_device_id: self.signer_device_id.clone(),
        })
    }

    fn sign_schedule_authorization(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        definition_fingerprint: &str,
        target_machine_id: &str,
        message_id: &str,
    ) -> PortResult<String> {
        Ok(format!(
            "v2:{}:{schedule_id}:{definition_fingerprint}:{target_machine_id}:{message_id}",
            workspace_id.0
        ))
    }

    fn verify_schedule_authorization(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        definition_fingerprint: &str,
        stored_record: &Value,
    ) -> PortResult<bool> {
        let Some(intent) = stored_record.get("e2eeIntent").and_then(Value::as_str) else {
            return Ok(false);
        };
        let target_machine_id = stored_record
            .get("targetMachineId")
            .and_then(Value::as_str)
            .unwrap_or("");
        let message_id = stored_record
            .get("messageId")
            .and_then(Value::as_str)
            .unwrap_or("");
        Ok(intent
            == format!(
                "v2:{}:{schedule_id}:{definition_fingerprint}:{target_machine_id}:{message_id}",
                workspace_id.0
            ))
    }
}

#[test]
fn agent_config_that_syncs_after_the_attach_job_probe_stays_readable() {
    use lody_ports::{DataPlaneRoom, DataPlaneSyncPort};

    let temp = tempfile::tempdir().unwrap();
    let mid = MachineId("m_fresh".into());
    let hub = LoroEngineHub::open_dir(temp.path(), mid.clone()).expect("open hub");
    let ws = WorkspaceId("ws_cloud".into());
    let machine_flock = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
    };

    // A fresh daemon asks for pending setup jobs on attach, before the first sync.
    let jobs = hub
        .control_machine_agents_with_capabilities(&ws, json!({ "action": "_jobs" }), &[])
        .expect("job probe");
    assert_eq!(jobs, json!([]));

    hub.flock_put_batch(
        &ws,
        &machine_flock,
        &[(
            &["agentConfig", "cfg-cloud"],
            &json!({
                "id": "cfg-cloud",
                "machineId": mid.0,
                "name": "Cloud Claude",
                "cliType": "builtin",
                "agentType": "claude",
                "env": {}
            }),
        )],
    )
    .expect("first sync delivers the config");
    hub.mark_remote_room_bootstrapped(&ws, &machine_flock)
        .expect("mark synced");

    let config = hub
        .read_agent_config(&ws, &mid.0, "cfg-cloud")
        .expect("read config");
    assert!(config.is_some(), "the synced config must be launchable");
}

#[test]
fn encrypted_workspace_signs_machine_intents_and_enforces_schedule_authorization() {
    let mid = MachineId("m_e2ee_1".to_string());
    let ws = WorkspaceId("ws_e2ee_real".to_string());
    let sid = SessionId("sess_e2ee_1".to_string());
    let tid = TurnId("turn_e2ee_1".to_string());

    let hub = LoroEngineHub::in_memory(mid.clone());
    let unconfigured_engine = RepoEngineClient::new(Arc::clone(&hub));

    let missing_genesis_err = unconfigured_engine
        .install_workspace_epoch_keys(
            &ws,
            &[EpochKeyMaterial {
                epoch: 1,
                key_bytes: vec![0x99u8; 32],
            }],
        )
        .unwrap_err();
    assert_eq!(
        missing_genesis_err.kind,
        PortErrorKind::CapabilityUnavailable
    );

    let unconfigured_err = unconfigured_engine
        .sign_machine_turn_intent(&MachineSignTurnRequest {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            target_machine_id: mid.clone(),
            turn_id: tid.clone(),
            prompt_text: "resume".to_string(),
            adapter_id: "codex".to_string(),
            input_config: None,
            derived_from: None,
            schedule_run: None,
        })
        .unwrap_err();
    assert_eq!(unconfigured_err.kind, PortErrorKind::CapabilityUnavailable);

    let genesis = [0x42u8; 32];
    let seed = [0x17u8; 32];
    let _pubkey = hub
        .configure_workspace_e2ee(&ws, genesis, seed, &[])
        .unwrap();
    assert!(
        lody_ports::DataPlaneSyncPort::session_doc_writer(Arc::clone(&hub), &ws, &sid.0).is_none()
    );
    let engine = RepoEngineClient::new(Arc::clone(&hub)).with_intent_authority(Arc::new(
        TestV2IntentAuthority {
            signer_device_id: "dev_p384_1".to_string(),
        },
    ));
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
        input_config: None,
        derived_from: None,
        schedule_run: None,
    };
    let signed = engine.sign_machine_turn_intent(&req).unwrap();
    assert_eq!(signed.signer_device_id, "dev_p384_1");
    assert_eq!(signed.signature_hex, "v2_sig:sess_e2ee_1:turn_e2ee_1");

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

    // Legacy v1 signatureHex/signerPubkeyHex record (without e2eeIntent) must be strictly rejected.
    let v1_patch = loro_json_patch::JsonPatch::from(vec![loro_json_patch::JsonOp::Set {
        path: loro_json_patch::JsonPath::from(vec![
            loro_json_patch::PathSeg::Key("scheduleAuthorizations".to_string()),
            loro_json_patch::PathSeg::Key("fp_legacy_v1".to_string()),
        ]),
        value: loro_json_patch::serde_to_json_value(
            &json!({
                "scheduleId": "sched_e2ee",
                "definitionFingerprint": "fp_legacy_v1",
                "signerPubkeyHex": hex_encode_32(&[0x11u8; 32]),
                "signatureHex": hex_encode_32(&[0x22u8; 32]),
                "targetMachineId": mid.0,
                "messageId": "auth_v1",
            }),
            loro_json_patch::codec::JsonCodecOptions::default(),
        )
        .unwrap(),
    }]);
    drop(
        hub.execute(loro_repo_engine::ClientRequest::DocApplyPatch {
            namespace: ws.0.clone(),
            room: loro_repo_engine::RoomKey::doc("schedule-sched_e2ee"),
            patch: loro_repo_types::WirePatch(v1_patch),
            writer: None,
            precondition: None,
            root_containers: std::collections::BTreeMap::from([(
                "scheduleAuthorizations".to_string(),
                loro_repo_engine::DocRootContainerKind::Map,
            )]),
            doc_schema: None,
        })
        .unwrap(),
    );
    assert!(
        !engine
            .verify_schedule_authorization(&ws, "sched_e2ee", "fp_legacy_v1")
            .unwrap(),
        "legacy v1 Ed25519 schedule authorization must be rejected"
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

#[test]
fn data_plane_sync_port_round_trips_doc_and_flock_deltas_persistently() {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort};

    let tmp = tempfile::TempDir::new().unwrap();
    let ws = WorkspaceId("lw_dataplane_test".to_string());
    let mid = MachineId("m_dataplane".to_string());
    let hub = LoroEngineHub::open_dir(tmp.path(), mid.clone()).unwrap();

    let doc_room = DataPlaneRoom::Doc {
        doc_id: "session-dp-1".to_string(),
    };
    let peer_doc = loro::LoroDoc::new();
    peer_doc
        .get_text("notes")
        .insert(0, "hello rust data plane")
        .unwrap();
    peer_doc.commit();
    let update1 = peer_doc.export(loro::ExportMode::all_updates()).unwrap();
    let v1 = hub
        .import_room_delta(
            &ws,
            &doc_room,
            DataPlaneDelta::DocUpdate {
                data_base64: STANDARD.encode(&update1),
            },
        )
        .unwrap();
    assert!(v1.is_some());

    let cold = hub.export_room_delta(&ws, &doc_room, None).unwrap();
    assert_eq!(cold.server_version, v1);
    let Some(DataPlaneDelta::DocUpdate { data_base64 }) = cold.payload else {
        panic!("expected doc-update payload on cold export");
    };
    let follower = loro::LoroDoc::new();
    follower
        .import(&STANDARD.decode(&data_base64).unwrap())
        .unwrap();
    assert_eq!(
        follower.get_text("notes").to_string(),
        "hello rust data plane"
    );

    let up_to_date = hub
        .export_room_delta(&ws, &doc_room, cold.server_version.as_deref())
        .unwrap();
    assert!(up_to_date.payload.is_none());

    let flock_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: "machine-dp-1".to_string(),
    };
    let mut peer_flock = flock::Flock::create(flock::FormatConfig::v1(), "peer-a").unwrap();
    peer_flock
        .put(
            vec![serde_json::json!("project"), serde_json::json!("p1")],
            serde_json::json!({"name": "demo"}),
            None,
        )
        .unwrap();
    let bundle = peer_flock.export_json(None, None, None);
    let fv1 = hub
        .import_room_delta(
            &ws,
            &flock_room,
            DataPlaneDelta::FlockJson {
                bundle: serde_json::to_value(&bundle).unwrap(),
            },
        )
        .unwrap();
    assert!(fv1.is_some());

    let f_cold = hub.export_room_delta(&ws, &flock_room, None).unwrap();
    assert!(matches!(
        f_cold.payload,
        Some(DataPlaneDelta::FlockJson { .. })
    ));
    let f_same = hub
        .export_room_delta(&ws, &flock_room, f_cold.server_version.as_deref())
        .unwrap();
    assert!(f_same.payload.is_none());

    drop(hub);
    let reopened = LoroEngineHub::open_dir(tmp.path(), mid).unwrap();
    let after_reopen = reopened.export_room_delta(&ws, &doc_room, None).unwrap();
    let Some(DataPlaneDelta::DocUpdate { data_base64 }) = after_reopen.payload else {
        panic!("expected persisted doc delta after reopen");
    };
    let restored = loro::LoroDoc::new();
    restored
        .import(&STANDARD.decode(&data_base64).unwrap())
        .unwrap();
    assert_eq!(
        restored.get_text("notes").to_string(),
        "hello rust data plane"
    );
}

#[test]
fn data_plane_registers_local_machine_meta_and_presence_snapshot() {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, LocalMachineRegistration};

    let tmp = tempfile::TempDir::new().unwrap();
    let ws = WorkspaceId("lw_3651e187a7ca4e9ab31d8aba2a9557be".to_string());
    let mid = MachineId("8e409839-b456-494e-ab40-7a2bb4030359".to_string());
    let hub = LoroEngineHub::open_dir(tmp.path(), mid.clone()).unwrap();

    let reg = LocalMachineRegistration {
        host_type: lody_ports::MachineHostType::User,
        machine_id: mid.0.clone(),
        machine_name: "Test-Studio.local".to_string(),
        owner_user_id: "local:7e004c78bb984f7d8a63f42a9abe21fa".to_string(),
        cli_version: "0.113.1".to_string(),
        os: "darwin".to_string(),
    };
    hub.register_local_machine(&ws, &reg).unwrap();

    let exported = hub
        .export_room_delta(&ws, &DataPlaneRoom::Meta, None)
        .unwrap();
    let Some(DataPlaneDelta::FlockJson { bundle }) = exported.payload else {
        panic!("expected meta flock bundle after register_local_machine");
    };
    let parsed_bundle: flock::ExportBundle = serde_json::from_value(bundle).unwrap();
    let mut follower = flock::Flock::create(flock::FormatConfig::v1(), "renderer-peer").unwrap();
    follower.import_json(parsed_bundle).unwrap();
    let room_id = format!("machine-{}", mid.0);
    assert_eq!(
        follower.get(vec![serde_json::json!("e"), serde_json::json!(&room_id)]),
        Some(serde_json::json!(true))
    );
    assert_eq!(
        follower.get(vec![
            serde_json::json!("m"),
            serde_json::json!(&room_id),
            serde_json::json!("name"),
        ]),
        Some(serde_json::json!("Test-Studio.local"))
    );
    assert_eq!(
        follower.get(vec![
            serde_json::json!("m"),
            serde_json::json!(&room_id),
            serde_json::json!("ownerUserId"),
        ]),
        Some(serde_json::json!("local:7e004c78bb984f7d8a63f42a9abe21fa"))
    );

    let capabilities = follower
        .get(vec![
            serde_json::json!("m"),
            serde_json::json!(&room_id),
            serde_json::json!("protocolCapabilities"),
        ])
        .expect("advertised machine capabilities");
    assert_eq!(capabilities.get("schedules"), Some(&serde_json::json!(5)));
    assert_eq!(
        capabilities.get("managedCloudSchedules"),
        Some(&serde_json::json!(1))
    );

    let host_type = || {
        hub.flock_get_optional(
            &ws,
            &loro_repo_engine::RoomKey::meta(),
            &["m", &room_id, "hostType"],
        )
        .unwrap()
    };
    assert_eq!(host_type(), Some(serde_json::json!("user")));
    let renamed = LocalMachineRegistration {
        host_type: lody_ports::MachineHostType::Cloud,
        machine_name: "Should-Not-Overwrite".to_string(),
        ..reg
    };
    hub.register_local_machine(&ws, &renamed).unwrap();
    assert_eq!(host_type(), Some(serde_json::json!("cloud")));
    let still_name = hub
        .flock_get_optional(
            &ws,
            &loro_repo_engine::RoomKey::meta(),
            &["m", &room_id, "name"],
        )
        .unwrap();
    assert_eq!(still_name, Some(serde_json::json!("Test-Studio.local")));

    let instance_id = "11111111-2222-4333-8444-555555555555";
    let resources = serde_json::json!({"cc":2,"cp":37,"mu":11,"mt":38,"df":590,"dt":640});
    let presence_b64 = hub
        .encode_cloud_machine_presence(&mid.0, instance_id, 1_785_933_073_799, Some(&resources))
        .unwrap()
        .expect("presence payload");
    let raw = STANDARD.decode(&presence_b64).unwrap();
    let receiver = loro::awareness::EphemeralStore::new(90_000);
    receiver.apply(&raw).unwrap();
    let key = format!("machine:{}:{instance_id}", mid.0);
    let state = receiver.get(&key).expect("machine presence entry");
    let loro::LoroValue::Map(map) = state else {
        panic!("expected LoroValue::Map for presence state");
    };
    let Some(loro::LoroValue::Map(counters)) = map.get("r") else {
        panic!("expected machine resources")
    };
    for (key, value) in resources.as_object().unwrap() {
        assert_eq!(
            counters.get(key),
            Some(&loro::LoroValue::I64(value.as_i64().unwrap()))
        );
    }
    assert_eq!(
        map.get("kind"),
        Some(&loro::LoroValue::String("machine".into()))
    );
    assert_eq!(
        map.get("machineId"),
        Some(&loro::LoroValue::String(mid.0.into()))
    );
    assert_eq!(
        map.get("updatedAt"),
        Some(&loro::LoroValue::I64(1_785_933_073_799))
    );
}

fn hex_encode_32(bytes: &[u8; 32]) -> String {
    let mut out = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write as _;
        write!(&mut out, "{b:02x}").expect("hex write");
    }
    out
}

#[test]
fn merge_imported_delta_versions_excludes_concurrent_unpushed_local_writes() {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, LoroSessionDocMutation};

    let temp = tempfile::tempdir().unwrap();
    let hub = LoroEngineHub::open_dir(temp.path().join("data"), MachineId("m_sync".to_string()))
        .expect("open hub");
    let ws = WorkspaceId("ws_merge".to_string());
    let doc_room = DataPlaneRoom::Doc {
        doc_id: "session-s1".to_string(),
    };

    hub.mutate_loro_session_doc(
        &ws,
        "s1",
        false,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "a1".to_string(),
            user_turn_id: "u1".to_string(),
            timestamp: "2026-01-01T00:00:00.000Z".to_string(),
            started_at: 1,
            model_info: None,
        },
    )
    .expect("initial local write");
    let baseline = hub
        .export_room_delta(&ws, &doc_room, None)
        .expect("export baseline");
    let pushed_ver = baseline.server_version.clone();
    assert!(baseline.payload.is_some());

    // Local writer commits an unpushed delta concurrently before remote echo is imported.
    hub.mutate_loro_session_doc(
        &ws,
        "s1",
        false,
        &LoroSessionDocMutation::AppendAssistantText {
            assistant_id: "a1".to_string(),
            text: "unpushed local text".to_string(),
        },
    )
    .expect("concurrent local write");

    let remote_doc = loro::LoroDoc::new();
    remote_doc.get_map("extra").insert("k", "remote-v").unwrap();
    let remote_b64 = STANDARD.encode(remote_doc.export(loro::ExportMode::all_updates()).unwrap());
    let remote_delta = DataPlaneDelta::DocUpdate {
        data_base64: remote_b64,
    };

    let _import_ver = hub
        .import_room_delta(&ws, &doc_room, remote_delta.clone())
        .expect("import remote");
    let merged_ver = hub
        .merge_imported_delta_versions(&doc_room, pushed_ver.as_deref(), &[remote_delta])
        .expect("merge imported doc versions");

    // Exporting from `merged_ver` must still include the concurrent unpushed local write.
    let next_export = hub
        .export_room_delta(&ws, &doc_room, merged_ver.as_deref())
        .expect("export incremental delta");
    let Some(DataPlaneDelta::DocUpdate { data_base64 }) = next_export.payload else {
        panic!("expected concurrent local write to remain unexported relative to merged_ver");
    };
    let verify_doc = loro::LoroDoc::new();
    let Some(DataPlaneDelta::DocUpdate {
        data_base64: base_b64,
    }) = baseline.payload
    else {
        panic!("expected baseline doc update");
    };
    verify_doc
        .import(&STANDARD.decode(base_b64).unwrap())
        .unwrap();
    let delta_bytes = STANDARD.decode(data_base64).unwrap();
    let st = verify_doc.import(&delta_bytes).unwrap();
    assert!(
        st.pending.is_none(),
        "incremental export must not skip concurrent causal dependencies: {:?}",
        st.pending
    );
    let text_json = serde_json::to_value(verify_doc.get_deep_value()).unwrap();
    assert!(
        text_json.to_string().contains("unpushed local text"),
        "merged incremental export must include concurrent local text: {text_json}"
    );
}

#[test]
fn append_interrupted_continuation_persists_pending_turn_with_cloned_config() {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, LoroSessionDocMutation};

    let temp = tempfile::tempdir().unwrap();
    let hub = LoroEngineHub::open_dir(temp.path().join("data"), MachineId("m_cont".to_string()))
        .expect("open hub");
    let ws = WorkspaceId("ws_cont".to_string());
    let doc_room = DataPlaneRoom::Doc {
        doc_id: "session-s_cont".to_string(),
    };

    let doc = loro::LoroDoc::new();
    let history = doc.get_list("history");
    let u = history.push_container(loro::LoroMap::new()).unwrap();
    u.insert("id", "u1").unwrap();
    u.insert("role", "user").unwrap();
    u.insert("status", "processing").unwrap();
    let cfg = u
        .insert_container("inputConfig", loro::LoroMap::new())
        .unwrap();
    cfg.insert("cliType", "custom").unwrap();
    cfg.insert("agentType", "mock-parity-v2").unwrap();
    cfg.insert("prompt", "original prompt").unwrap();
    doc.commit();
    let snapshot_b64 = STANDARD.encode(doc.export(loro::ExportMode::Snapshot).unwrap());
    hub.import_room_delta(
        &ws,
        &doc_room,
        DataPlaneDelta::DocUpdate {
            data_base64: snapshot_b64,
        },
    )
    .expect("import seed doc");

    hub.mutate_loro_session_doc(
        &ws,
        "s_cont",
        false,
        &LoroSessionDocMutation::AppendInterruptedContinuation {
            interrupted_turn_id: "u1".to_string(),
            continuation_turn_id: "lody-continue-u1".to_string(),
            user_id: Some("u_host".to_string()),
            text: "Continue interrupted turn".to_string(),
            timestamp: "2026-01-01T00:00:01.000Z".to_string(),
        },
    )
    .expect("append continuation");

    let entries = hub
        .read_loro_session_history_entries(&ws, "s_cont")
        .expect("read entries");
    let cont = entries
        .iter()
        .find(|e| e.get("id").and_then(|v| v.as_str()) == Some("lody-continue-u1"))
        .expect("continuation user turn present in Loro doc");
    assert_eq!(cont.get("status").and_then(|v| v.as_str()), Some("pending"));
    assert_eq!(
        cont.pointer("/inputConfig/agentType")
            .and_then(|v| v.as_str()),
        Some("mock-parity-v2")
    );
    assert_eq!(
        cont.pointer("/inputConfig/prompt").and_then(|v| v.as_str()),
        Some("Continue interrupted turn")
    );
}

#[test]
fn session_doc_mutations_use_deterministic_peer_id_without_unbounded_vv_growth() {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, LoroSessionDocMutation};

    let temp = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("ws_peer_id".to_string());
    let mid = MachineId("m_peer_stable_1".to_string());
    let doc_room = DataPlaneRoom::Doc {
        doc_id: "session-s_vv".to_string(),
    };

    {
        let hub = LoroEngineHub::open_dir(temp.path().join("data"), mid.clone()).expect("open hub");
        hub.mutate_loro_session_doc(
            &ws,
            "s_vv",
            false,
            &LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "a1".to_string(),
                user_turn_id: "u1".to_string(),
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                started_at: 1,
                model_info: None,
            },
        )
        .expect("ensure turn");

        let write = hub.clone().session_doc_writer(&ws, "s_vv").unwrap();
        for i in 0..25 {
            write(&LoroSessionDocMutation::AppendAssistantText {
                assistant_id: "a1".to_string(),
                text: format!("chunk-{i} "),
            })
            .expect("append chunk");
        }
    }

    // Reopen and also run concurrent mutations from multiple threads on the same session doc.
    let hub2 = LoroEngineHub::open_dir(temp.path().join("data"), mid).expect("reopen hub");
    std::thread::scope(|s| {
        for t in 0..4 {
            let hub_ref = Arc::clone(&hub2);
            let ws_ref = ws.clone();
            s.spawn(move || {
                for j in 0..5 {
                    hub_ref
                        .mutate_loro_session_doc(
                            &ws_ref,
                            "s_vv",
                            false,
                            &LoroSessionDocMutation::AppendAssistantText {
                                assistant_id: "a1".to_string(),
                                text: format!("t{t}-{j} "),
                            },
                        )
                        .expect("concurrent serialized append");
                }
            });
        }
    });

    let entries = hub2.read_loro_session_history_entries(&ws, "s_vv").unwrap();
    let chunks: Vec<_> = entries[0]["items"][0]["text"]
        .as_str()
        .unwrap()
        .split_whitespace()
        .collect();
    assert_eq!(chunks.len(), 45);
    for (i, chunk) in chunks.iter().take(25).enumerate() {
        assert_eq!(*chunk, format!("chunk-{i}"));
    }
    for t in 0..4 {
        for j in 0..5 {
            assert!(chunks.contains(&format!("t{t}-{j}").as_str()));
        }
    }
    let exported = hub2
        .export_room_delta(&ws, &doc_room, None)
        .expect("export room");
    let Some(DataPlaneDelta::DocUpdate { data_base64 }) = exported.payload else {
        panic!("expected doc update payload");
    };
    let doc = loro::LoroDoc::new();
    doc.import(&STANDARD.decode(&data_base64).unwrap()).unwrap();
    let vv = doc.oplog_vv();
    assert_eq!(
        vv.len(),
        1,
        "session doc version vector must contain 1 deterministic peer ID across restarts & 45+ writes, got: {vv:?}"
    );
}

#[test]
fn streaming_writer_observes_remote_history_and_interleaved_local_writes() {
    use lody_ports::{DataPlaneRoom, DataPlaneSyncPort, LoroSessionDocMutation as Mutation};
    let ws = WorkspaceId("ws_stream".into());
    let sid = "s_stream";
    let room = DataPlaneRoom::Doc {
        doc_id: format!("session-{sid}"),
    };
    let hub = LoroEngineHub::in_memory(MachineId("local".into()));
    let peer = LoroEngineHub::in_memory(MachineId("remote".into()));
    let write = hub.clone().session_doc_writer(&ws, sid).unwrap();
    let other = hub.clone().session_doc_writer(&ws, sid).unwrap();
    let text = |chunk: &str| Mutation::AppendAssistantText {
        assistant_id: "a".into(),
        text: chunk.into(),
    };
    write(&Mutation::EnsureAssistantTurn {
        assistant_id: "a".into(),
        user_turn_id: "u".into(),
        timestamp: "2026-01-01T00:00:00.000Z".into(),
        started_at: 1,
        model_info: None,
    })
    .unwrap();
    write(&text("one")).unwrap();
    write(&text(" 🌊")).unwrap();

    // A peer can see each flush before the local turn ends and start a new item.
    let base = hub.export_room_delta(&ws, &room, None).unwrap();
    peer.import_room_delta(&ws, &room, base.payload.unwrap())
        .unwrap();
    peer.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &Mutation::AppendAssistantThought {
            assistant_id: "a".into(),
            text: "thinking".into(),
        },
    )
    .unwrap();
    let update = peer
        .export_room_delta(&ws, &room, base.server_version.as_deref())
        .unwrap();
    hub.import_room_delta(&ws, &room, update.payload.unwrap())
        .unwrap();
    write(&text("two")).unwrap();
    other(&text(" + three")).unwrap();
    write(&text(" + four")).unwrap();
    let delta = hub
        .export_room_delta(&ws, &room, update.server_version.as_deref())
        .unwrap();
    let received = peer
        .import_room_delta(&ws, &room, delta.payload.unwrap())
        .unwrap();
    assert_eq!(received, delta.server_version);
    assert!(
        peer.export_room_delta(&ws, &room, received.as_deref())
            .unwrap()
            .payload
            .is_none()
    );
    for replica in [&hub, &peer] {
        let entries = replica.read_loro_session_history_entries(&ws, sid).unwrap();
        assert_eq!(
            entries[0]["items"],
            json!([
                {"type":"text","text":"one 🌊"},
                {"type":"thought","text":"thinking"},
                {"type":"text","text":"two + three + four"}
            ])
        );
    }
}

#[test]
fn flock_single_field_import_into_500_entry_room_writes_small_delta_not_full_snapshot() {
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort};

    let temp = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("ws_flock_500".to_string());
    let mid = MachineId("m_flock_500".to_string());
    let flock_doc_id = format!("{}:mf:{}", ws.0, mid.0);
    let room = DataPlaneRoom::FlockDoc {
        flock_doc_id: flock_doc_id.clone(),
    };

    let mut seed = flock::Flock::create(flock::FormatConfig::v1(), "seed-peer").unwrap();
    let mut rng_state = 0x9e37_79b9_7f4a_7c15u64;
    for i in 0..500 {
        let mut blob = String::with_capacity(128);
        for _ in 0..16 {
            rng_state = rng_state
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            use std::fmt::Write as _;
            write!(&mut blob, "{:08x}", (rng_state >> 32) as u32).expect("write hex");
        }
        seed.put(
            vec![json!("entry"), json!(format!("k{i:03}"))],
            json!({
                "index": i,
                "payload": blob,
            }),
            Some(1_000 + i as i64),
        )
        .unwrap();
    }
    let seed_bundle = seed.export_json(None, None, None);

    let hub = LoroEngineHub::open_dir(temp.path(), mid.clone()).expect("open hub");
    hub.import_room_delta(
        &ws,
        &room,
        DataPlaneDelta::FlockJson {
            bundle: serde_json::to_value(&seed_bundle).unwrap(),
        },
    )
    .expect("import 500-entry seed");

    let initial_export = hub.export_room_delta(&ws, &room, None).unwrap();
    let initial_ver = initial_export
        .server_version
        .clone()
        .expect("initial version");

    let ns_dir = temp.path().join("loro").join("namespaces");
    let db_path = std::fs::read_dir(&ns_dir)
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .find(|p| p.extension().and_then(|e| e.to_str()) == Some("sqlite3"))
        .expect("sqlite db");
    let conn = rusqlite::Connection::open(&db_path).unwrap();
    let (snap_tx_before, snap_len_before): (i64, i64) = conn
        .query_row(
            "SELECT tx_id, length(snapshot) FROM v2_room_snapshots WHERE room_kind = 2 AND room_id = ?1",
            rusqlite::params![&flock_doc_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("snapshot row for 500-entry flock");
    assert!(
        snap_len_before > 10_000,
        "500-entry room snapshot should be >10KB, got {snap_len_before}"
    );
    let oplog_before: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM v2_room_oplog WHERE room_kind = 2 AND room_id = ?1",
            rusqlite::params![&flock_doc_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(oplog_before, 0);

    let mut delta_peer = flock::Flock::create(flock::FormatConfig::v1(), "delta-peer").unwrap();
    delta_peer
        .put(
            vec![json!("entry"), json!("k250")],
            json!({"index": 250, "payload": "updated-single-field"}),
            Some(9_999),
        )
        .unwrap();
    let delta_bundle = serde_json::to_value(delta_peer.export_json(None, None, None)).unwrap();
    let delta_payload = DataPlaneDelta::FlockJson {
        bundle: delta_bundle,
    };

    let delta_ver = hub
        .import_room_delta(&ws, &room, delta_payload.clone())
        .expect("import single-field delta")
        .expect("delta version");
    assert!(delta_ver.contains("delta-peer"));

    let merged_ver = hub
        .merge_imported_delta_versions(&room, Some(&initial_ver), &[delta_payload])
        .expect("merge versions")
        .expect("merged version");
    let merged_map: serde_json::Map<String, Value> = serde_json::from_str(&merged_ver).unwrap();
    assert!(merged_map.contains_key("seed-peer"));
    assert_eq!(merged_map["delta-peer"]["physicalTime"], 9_999);

    let (snap_tx_after, snap_len_after): (i64, i64) = conn
        .query_row(
            "SELECT tx_id, length(snapshot) FROM v2_room_snapshots WHERE room_kind = 2 AND room_id = ?1",
            rusqlite::params![&flock_doc_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(
        (snap_tx_after, snap_len_after),
        (snap_tx_before, snap_len_before),
        "single-field incremental import must not rewrite full room snapshot"
    );

    let oplog_payloads: Vec<Vec<u8>> = {
        let mut stmt = conn
            .prepare(
                "SELECT payload FROM v2_room_oplog WHERE room_kind = 2 AND room_id = ?1 ORDER BY tx_id ASC",
            )
            .unwrap();
        stmt.query_map(rusqlite::params![&flock_doc_id], |row| row.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    };
    assert_eq!(oplog_payloads.len(), 1);
    assert!(
        oplog_payloads[0].starts_with(b"FLKD"),
        "oplog payload must be FLKD compact delta"
    );
    assert!(
        oplog_payloads[0].len() < 512 && (oplog_payloads[0].len() as i64) * 20 < snap_len_before,
        "1-field import oplog payload ({} bytes) must be far smaller than room snapshot ({snap_len_before} bytes)",
        oplog_payloads[0].len()
    );
    drop(conn);

    drop(hub);
    let reopened = LoroEngineHub::open_dir(temp.path(), mid).expect("reopen hub");
    let full = reopened.export_room_delta(&ws, &room, None).unwrap();
    let Some(DataPlaneDelta::FlockJson { bundle }) = full.payload else {
        panic!("expected FlockJson on reopened export");
    };
    let parsed: flock::ExportBundle = serde_json::from_value(bundle).unwrap();
    let mut check = flock::Flock::create(flock::FormatConfig::v1(), "checker").unwrap();
    check.import_json(parsed).unwrap();
    assert_eq!(
        check.get(vec![json!("entry"), json!("k250")]),
        Some(json!({"index": 250, "payload": "updated-single-field"}))
    );
    assert_eq!(
        check
            .get(vec![json!("entry"), json!("k000")])
            .and_then(|v| v.get("index").cloned()),
        Some(json!(0))
    );
    assert_eq!(
        check
            .get(vec![json!("entry"), json!("k499")])
            .and_then(|v| v.get("index").cloned()),
        Some(json!(499))
    );
}

#[test]
fn large_flock_import_compacts_oplog_and_reopens_cleanly() {
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort};

    let temp = tempfile::tempdir().expect("tempdir");
    let ws = WorkspaceId("ws-compact-test".to_string());
    let mid = MachineId("m-compact-test".to_string());

    let mut source = flock::Flock::create(flock::FormatConfig::v1(), "remote-peer").expect("flock");
    for i in 0..48 {
        source
            .put(
                vec![json!("s"), json!(format!("sess-{i}")), json!("title")],
                json!(format!(
                    "Session title {i} with payload {}",
                    "x".repeat(512)
                )),
                None,
            )
            .expect("put");
    }
    let bundle = serde_json::to_value(source.export_json(None, None, None)).expect("bundle");

    {
        let hub = LoroEngineHub::open_dir(temp.path(), mid.clone()).expect("open hub");
        hub.import_room_delta(
            &ws,
            &DataPlaneRoom::Meta,
            DataPlaneDelta::FlockJson { bundle },
        )
        .expect("import large flock");
    }

    let ns_dir = temp.path().join("loro").join("namespaces");
    let db_path = std::fs::read_dir(&ns_dir)
        .expect("read namespaces")
        .flatten()
        .map(|e| e.path())
        .find(|p| p.extension().and_then(|e| e.to_str()) == Some("sqlite3"))
        .expect("sqlite db");

    let conn = rusqlite::Connection::open(&db_path).expect("open sqlite");
    let oplog_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM v2_room_oplog WHERE room_kind = 3 AND room_id = 'meta'",
            [],
            |row| row.get(0),
        )
        .expect("count oplog");
    let snap_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM v2_room_snapshots WHERE room_kind = 3 AND room_id = 'meta'",
            [],
            |row| row.get(0),
        )
        .expect("count snap");
    assert_eq!(oplog_count, 0, "large flock import must compact oplog to 0");
    assert_eq!(
        snap_count, 1,
        "large flock import must persist native v2 snapshot"
    );
    drop(conn);

    let reopened = LoroEngineHub::open_dir(temp.path(), mid).expect("reopen hub");
    let exported = reopened
        .export_room_delta(&ws, &DataPlaneRoom::Meta, None)
        .expect("export reopened meta");
    assert!(exported.payload.is_some());
}

#[test]
fn existing_oversized_flkd_oplog_row_under_64kib_compressed_loads_and_compacts_cleanly() {
    use loro_json_patch::JsonValue;
    use loro_repo_engine::{ClientRequest, EncryptionPolicy, RoomKey};
    use loro_repo_types::{FlockOp, WireValue};

    let temp = tempfile::tempdir().expect("tempdir");
    let ws = WorkspaceId("ws-oversized-oplog".to_string());
    let mid = MachineId("m-oversized-oplog".to_string());
    let big_len = 66 * 1024 * 1024;
    let big_payload = "x".repeat(big_len);

    // 1. Write a single highly compressible local entry (>64 MiB expanded, <64 KiB zstd-compressed)
    //    so it lands directly in `v2_room_oplog` on disk.
    {
        let hub = LoroEngineHub::open_dir(temp.path(), mid.clone()).expect("open hub");
        hub.execute(ClientRequest::CreateRoom {
            namespace: ws.0.clone(),
            room: RoomKey::meta(),
            encryption: EncryptionPolicy::Plaintext,
            root_containers: Default::default(),
            doc_schema: None,
        })
        .expect("create meta room");
        hub.execute(ClientRequest::FlockBatch {
            namespace: ws.0.clone(),
            room: RoomKey::meta(),
            ops: vec![FlockOp::Put {
                key: vec![
                    WireValue(JsonValue::String("blob".into())),
                    WireValue(JsonValue::String("huge".into())),
                ],
                value: WireValue(JsonValue::object(vec![(
                    "text".to_string(),
                    JsonValue::String(big_payload),
                )])),
            }],
            precondition: None,
            writer: None,
        })
        .expect("write oversized compressible flock batch");
    }

    let ns_dir = temp.path().join("loro").join("namespaces");
    let db_path = std::fs::read_dir(&ns_dir)
        .expect("read namespaces")
        .flatten()
        .map(|e| e.path())
        .find(|p| p.extension().and_then(|e| e.to_str()) == Some("sqlite3"))
        .expect("sqlite db");

    let conn = rusqlite::Connection::open(&db_path).expect("open sqlite");
    let oplog_payload: Vec<u8> = conn
        .query_row(
            "SELECT payload FROM v2_room_oplog WHERE room_kind = 3 AND room_id = 'meta'",
            [],
            |row| row.get(0),
        )
        .expect("existing oversized oplog row must exist on disk");
    assert!(
        oplog_payload.len() < 64 * 1024,
        "test requires compressed FLKD row < 64 KiB (got {} bytes)",
        oplog_payload.len()
    );
    assert!(
        matches!(
            flock::ChangeReport::from_compact_delta(&oplog_payload),
            Err(flock::CompactDeltaError::TooLarge { .. })
        ),
        "row must exceed flock default 64 MiB untrusted decode budget"
    );
    drop(conn);

    // 2. Reopen LoroEngineHub: room must load without error and compact cleanly into v2 snapshot.
    {
        let reopened = LoroEngineHub::open_dir(temp.path(), mid.clone()).expect("reopen hub");
        let val = reopened
            .flock_get_optional(&ws, &RoomKey::meta(), &["blob", "huge"])
            .expect("load oversized oplog row cleanly")
            .expect("entry must exist");
        assert_eq!(
            val.get("text").and_then(Value::as_str).map(str::len),
            Some(big_len)
        );

        reopened
            .execute(ClientRequest::CompactRoom {
                namespace: ws.0.clone(),
                room: RoomKey::meta(),
                writer: None,
            })
            .expect("compact oversized oplog room");
    }

    let conn = rusqlite::Connection::open(&db_path).expect("reopen sqlite");
    let oplog_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM v2_room_oplog WHERE room_kind = 3 AND room_id = 'meta'",
            [],
            |row| row.get(0),
        )
        .expect("count oplog after compact");
    let snap_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM v2_room_snapshots WHERE room_kind = 3 AND room_id = 'meta'",
            [],
            |row| row.get(0),
        )
        .expect("count snap after compact");
    assert_eq!(oplog_count, 0, "compaction must drain v2_room_oplog");
    assert_eq!(snap_count, 1, "compaction must persist v2 snapshot");
    drop(conn);

    // 3. Final reopen from compacted snapshot must still serve the full value cleanly.
    let final_hub = LoroEngineHub::open_dir(temp.path(), mid).expect("final reopen");
    let val = final_hub
        .flock_get_optional(&ws, &RoomKey::meta(), &["blob", "huge"])
        .expect("read compacted snapshot")
        .expect("entry must persist after compaction");
    assert_eq!(
        val.get("text").and_then(Value::as_str).map(str::len),
        Some(big_len)
    );
}

#[test]
fn register_project_upserts_renamed_same_path_and_skips_write_when_unchanged() {
    use lody_ports::{DataPlaneRoom, DataPlaneSyncPort, LocalProjectGitSummary};

    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let proj_dir = temp.path().join("repo-upsert");
    std::fs::create_dir_all(&proj_dir).unwrap();

    let mid = MachineId("m_proj_upsert_1".to_string());
    let ws = WorkspaceId("local".to_string());
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
    };
    let flock_key_room = loro_repo_engine::RoomKey::flock(format!("{}:mf:{}", ws.0, mid.0));

    let expected_git_summary = LocalProjectGitSummary {
        git: true,
        current_branch: Some("main".to_string()),
        default_branch: Some("main".to_string()),
        github_repo_full_name: Some("LodyAI/Lody".to_string()),
        remote_repo: None,
        unmatched_remote_host: None,
    };
    let project_id;
    let canonical_path;

    {
        let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
        let projects = FlockProjectStore::local(Arc::clone(&hub));

        let created = projects.register_project("alpha", &proj_dir).unwrap();
        assert_eq!(created.name, "alpha");
        project_id = created.project_id.clone();
        canonical_path = created.root_path.clone();

        // Seed git_summary on the stored record so we verify rename preserves it.
        let mut with_summary = created.clone();
        with_summary.git_summary = Some(expected_git_summary.clone());
        // A row already in the current shape, so re-registering it has nothing to upgrade.
        let mut row = serde_json::to_value(&with_summary).unwrap();
        let fields = row.as_object_mut().unwrap();
        let id = fields.remove("project_id").unwrap();
        fields.insert("id".to_string(), id);
        let root_path = fields.remove("root_path").unwrap();
        fields.insert("rootPath".to_string(), root_path);
        fields.insert("createdAtMs".to_string(), json!(1));
        hub.flock_put(&ws, &flock_key_room, &["localProject", &project_id.0], &row)
            .unwrap();

        let version_before_noop = hub
            .export_room_delta(&ws, &mf_room, None)
            .unwrap()
            .server_version;

        // Re-registering the same path with the identical trimmed name must be a zero-write no-op.
        let idempotent = projects.register_project("  alpha  ", &proj_dir).unwrap();
        assert_eq!(idempotent, with_summary);
        let after_noop = hub
            .export_room_delta(&ws, &mf_room, version_before_noop.as_deref())
            .unwrap();
        assert_eq!(after_noop.server_version, version_before_noop);
        assert!(
            after_noop.payload.is_none(),
            "same-name register_project must not emit extra machine flock writes"
        );

        // Re-registering the same path with a new name must keep project_id, root_path, and git_summary.
        let renamed = projects
            .register_project("  alpha-renamed  ", &proj_dir)
            .unwrap();
        assert_eq!(renamed.project_id, project_id);
        assert_eq!(renamed.root_path, canonical_path);
        assert_eq!(renamed.git_summary, Some(expected_git_summary.clone()));
        assert_eq!(renamed.name, "alpha-renamed");
    }

    let reopened = LoroEngineHub::open_dir(&data_dir, mid).unwrap();
    let projects_reopened = FlockProjectStore::local(reopened);
    let persisted = projects_reopened
        .get_project(&project_id)
        .unwrap()
        .expect("renamed project persisted in machine flock");
    assert_eq!(persisted.name, "alpha-renamed");
    assert_eq!(persisted.root_path, canonical_path);
    assert_eq!(persisted.git_summary, Some(expected_git_summary));
    assert_eq!(projects_reopened.list_projects().unwrap().len(), 1);
}

#[test]
fn open_dir_isolates_loro_from_existing_legacy_loro_repo() {
    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let legacy_dir = data_dir.join("loro-repo");
    std::fs::create_dir_all(&legacy_dir).unwrap();
    let sentinel = legacy_dir.join("legacy-sentinel.txt");
    std::fs::write(&sentinel, b"do-not-modify").unwrap();

    assert!(!data_dir.join("loro").exists());
    let hub = LoroEngineHub::open_dir(&data_dir, MachineId("m_legacy_1".to_string())).unwrap();
    assert_eq!(hub.data_dir(), Some(data_dir.join("loro").as_path()));
    assert!(data_dir.join("loro").exists());
    assert_eq!(std::fs::read(&sentinel).unwrap(), b"do-not-modify");
}

#[test]
fn open_dir_enforces_exclusive_directory_lock_until_dropped() {
    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let mid = MachineId("m_dir_lock".to_string());

    let first = LoroEngineHub::open_dir(&data_dir, mid.clone()).expect("first open succeeds");
    assert!(
        data_dir.join("loro").join("files.lock").exists(),
        "RepoEngine open_dir must create and hold files.lock"
    );

    let err = match LoroEngineHub::open_dir(&data_dir, mid.clone()) {
        Ok(_) => panic!("concurrent second open_dir must fail while files.lock is held"),
        Err(err) => err,
    };
    assert_eq!(err.kind, PortErrorKind::Internal);

    drop(first);

    let reopened =
        LoroEngineHub::open_dir(&data_dir, mid).expect("reopen succeeds after first hub drops");
    assert_eq!(reopened.data_dir(), Some(data_dir.join("loro").as_path()));
}

#[test]
fn repo_client_reads_ts_pull_requests_with_links_and_lifecycle_and_writes_pull_requests() {
    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let mid = MachineId("m_pr_compat".to_string());
    let ws = WorkspaceId("local".to_string());
    let sid_ts = SessionId("sess_ts_prs".to_string());
    let sid_legacy = SessionId("sess_legacy_prs".to_string());
    let meta_room = loro_repo_engine::RoomKey::meta();

    let pr1 = "https://github.com/LodyAI/Lody/pull/101";
    let pr2 = "https://github.com/LodyAI/Lody/pull/102";
    let pr1_key = "https://github.com/lodyai/lody/pull/101";
    let pr2_key = "https://github.com/lodyai/lody/pull/102";

    {
        let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
        let engine = RepoEngineClient::new(Arc::clone(&hub));
        hub.ensure_room(&ws, &meta_room, Default::default())
            .unwrap();

        // Seed TS-shaped session meta using `pullRequests`, `prLink:*`, and `prLifecycle:*`.
        let ts_room = format!("session-{}", sid_ts.0);
        hub.flock_put(&ws, &meta_room, &["e", &ts_room], &json!(true))
            .unwrap();
        hub.flock_put(
            &ws,
            &meta_room,
            &["m", &ts_room, "machineId"],
            &json!(mid.0),
        )
        .unwrap();
        hub.flock_put(&ws, &meta_room, &["m", &ts_room, "userId"], &json!("u_ts"))
            .unwrap();
        hub.flock_put(
            &ws,
            &meta_room,
            &["m", &ts_room, "pullRequests"],
            &json!([
                { "url": pr1, "status": "open", "number": 101 },
                { "url": pr2, "status": "open" }
            ]),
        )
        .unwrap();
        hub.flock_put(
            &ws,
            &meta_room,
            &["m", &ts_room, &format!("prLink:{pr2_key}")],
            &json!({ "k": "u", "o": "u", "t": 200 }),
        )
        .unwrap();
        hub.flock_put(
            &ws,
            &meta_room,
            &["m", &ts_room, &format!("prLifecycle:webhook:{pr1_key}")],
            &json!({ "s": "open", "u": 100 }),
        )
        .unwrap();
        hub.flock_put(
            &ws,
            &meta_room,
            &["m", &ts_room, &format!("prLifecycle:machine:{pr1_key}")],
            &json!({ "s": "merged", "u": 300 }),
        )
        .unwrap();

        // Seed legacy Rust-only session meta with `linkedPullRequests`.
        let legacy_room = format!("session-{}", sid_legacy.0);
        hub.flock_put(&ws, &meta_room, &["e", &legacy_room], &json!(true))
            .unwrap();
        hub.flock_put(
            &ws,
            &meta_room,
            &["m", &legacy_room, "machineId"],
            &json!(mid.0),
        )
        .unwrap();
        hub.flock_put(
            &ws,
            &meta_room,
            &["m", &legacy_room, "userId"],
            &json!("u_legacy"),
        )
        .unwrap();
        hub.flock_put(
            &ws,
            &meta_room,
            &["m", &legacy_room, "linkedPullRequests"],
            &json!([{ "url": pr2, "status": "closed" }]),
        )
        .unwrap();

        let ts_snap = engine
            .read_session_meta(&ws, &sid_ts)
            .unwrap()
            .expect("ts meta exists");
        assert_eq!(
            ts_snap.linked_pull_requests,
            vec![SessionPullRequestLink {
                url: pr1.to_string(),
                status: "merged".to_string(),
            }],
            "must read TS pullRequests, filter unlinked pr2, and apply newer prLifecycle status"
        );

        let legacy_snap = engine
            .read_session_meta(&ws, &sid_legacy)
            .unwrap()
            .expect("legacy meta exists");
        assert_eq!(
            legacy_snap.linked_pull_requests,
            vec![SessionPullRequestLink {
                url: pr2.to_string(),
                status: "closed".to_string(),
            }]
        );

        // Updating session meta (e.g., set_message_queue_paused) must preserve & write `pullRequests`.
        engine.set_message_queue_paused(&ws, &sid_ts, true).unwrap();
    }

    let hub2 = LoroEngineHub::open_dir(&data_dir, mid).unwrap();
    let engine2 = RepoEngineClient::new(Arc::clone(&hub2));
    let raw_prs = hub2
        .flock_get_optional(
            &ws,
            &meta_room,
            &["m", &format!("session-{}", sid_ts.0), "pullRequests"],
        )
        .unwrap()
        .expect("pullRequests key must be persisted for TS compatibility");
    assert_eq!(raw_prs, json!([{ "url": pr1, "status": "merged" }]));
    let reopened = engine2
        .read_session_meta(&ws, &sid_ts)
        .unwrap()
        .expect("reopened ts meta");
    assert!(reopened.queue_paused);
    assert_eq!(reopened.linked_pull_requests.len(), 1);
    assert_eq!(reopened.linked_pull_requests[0].url, pr1);
    assert_eq!(reopened.linked_pull_requests[0].status, "merged");
}

#[test]
fn pending_loro_turns_and_promoted_queue_preserve_agent_config_id() {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, LoroSessionDocMutation};
    use serde_json::json;

    let temp = tempfile::tempdir().unwrap();
    let hub = LoroEngineHub::open_dir(temp.path().join("data"), MachineId("m_cfg_id".to_string()))
        .expect("open hub");
    let ws = WorkspaceId("ws_cfg_id".to_string());

    // 1. Loro session doc history + mq promotion.
    let sid_loro = "s_cfg_loro";
    let doc = loro::LoroDoc::new();
    let history = doc.get_list("history");
    for (tid, cfg_val) in [
        ("t_explicit", Some("  cfg-b  ")),
        ("t_blank", Some("   ")),
        ("t_omitted", None),
    ] {
        let u = history.push_container(loro::LoroMap::new()).unwrap();
        u.insert("id", tid).unwrap();
        u.insert("role", "user").unwrap();
        u.insert("status", "pending").unwrap();
        let cfg = u
            .insert_container("inputConfig", loro::LoroMap::new())
            .unwrap();
        cfg.insert("prompt", tid).unwrap();
        if let Some(val) = cfg_val {
            cfg.insert("agentConfigId", val).unwrap();
        }
    }
    let mq = doc.get_movable_list("mq");
    let mq_item = mq.push_container(loro::LoroMap::new()).unwrap();
    mq_item.insert("userTurnId", "t_mq").unwrap();
    mq_item.insert("task", "from queue").unwrap();
    let mq_cfg = mq_item
        .insert_container("acpSessionConfig", loro::LoroMap::new())
        .unwrap();
    mq_cfg.insert("prompt", "from queue").unwrap();
    mq_cfg.insert("agentConfigId", "cfg-mq").unwrap();
    doc.commit();
    hub.import_room_delta(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid_loro}"),
        },
        DataPlaneDelta::DocUpdate {
            data_base64: STANDARD.encode(doc.export(loro::ExportMode::Snapshot).unwrap()),
        },
    )
    .expect("seed loro doc");

    let pending = hub
        .read_pending_loro_session_turns(&ws, sid_loro)
        .expect("read pending loro turns");
    let by_id: std::collections::BTreeMap<_, _> = pending
        .into_iter()
        .map(|t| (t.turn_id.clone(), t.agent_config_id))
        .collect();
    assert_eq!(by_id["t_explicit"].as_deref(), Some("cfg-b"));
    assert_eq!(by_id["t_blank"], None);
    assert_eq!(by_id["t_omitted"], None);

    let promoted_id = hub
        .mutate_loro_session_doc(
            &ws,
            sid_loro,
            false,
            &LoroSessionDocMutation::PromoteFirstQueuedMessage {
                new_turn_id: "fallback".to_string(),
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                now_ms: Some(1_767_225_600_000),
            },
        )
        .expect("promote loro mq");
    assert_eq!(promoted_id.as_deref(), Some("t_mq"));
    let pending_after = hub
        .read_pending_loro_session_turns(&ws, sid_loro)
        .expect("read pending after loro promote");
    let mq_turn = pending_after
        .iter()
        .find(|t| t.turn_id == "t_mq")
        .expect("promoted loro turn");
    assert_eq!(mq_turn.agent_config_id.as_deref(), Some("cfg-mq"));

    // 2. Roost session entries + mq promotion.
    let sid_roost = "s_cfg_roost";
    let meta_room_id = format!("session-{sid_roost}");
    let mut meta_flock = flock::Flock::create(flock::FormatConfig::v1(), "seed-peer").unwrap();
    meta_flock
        .put(vec![json!("e"), json!(&meta_room_id)], json!(true), None)
        .unwrap();
    meta_flock
        .put(
            vec![json!("m"), json!(&meta_room_id), json!("historyBackend")],
            json!("roost"),
            None,
        )
        .unwrap();
    hub.import_room_delta(
        &ws,
        &DataPlaneRoom::Meta,
        DataPlaneDelta::FlockJson {
            bundle: serde_json::to_value(meta_flock.export_json(None, None, None)).unwrap(),
        },
    )
    .expect("set roost meta");
    hub.roost_upsert_raw_entry(
        &ws,
        sid_roost,
        &json!({
            "id": "r_explicit",
            "role": "user",
            "status": "pending",
            "inputConfig": { "prompt": "hi", "agentConfigId": "  cfg-roost-b  " }
        }),
    )
    .expect("seed roost turn");
    let roost_pending = hub
        .read_pending_loro_session_turns(&ws, sid_roost)
        .expect("read roost pending turns");
    assert_eq!(roost_pending.len(), 1);
    assert_eq!(
        roost_pending[0].agent_config_id.as_deref(),
        Some("cfg-roost-b")
    );
}

#[test]
fn legacy_machine_flock_session_commands_are_discarded_without_archiving_or_deleting() {
    use lody_ports::{DataPlaneRoom, DataPlaneSyncPort, SessionId, SessionRunStatus};
    use serde_json::json;
    use std::collections::BTreeMap;

    let temp = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("lw_stale_cmd_test".to_string());
    let mid = MachineId("m_stale_cmd".to_string());
    let hub = Arc::new(LoroEngineHub::open_dir(temp.path(), mid.clone()).unwrap());
    let repo = RepoEngineClient::new(Arc::clone(&hub));

    let sid_active = "sess-active-1";
    let sid_restored = "sess-restored-2";

    hub.update_loro_session_meta_fields(
        &ws,
        sid_active,
        &BTreeMap::from([
            ("id".to_string(), json!(sid_active)),
            ("machineId".to_string(), json!(mid.0)),
            ("isArchived".to_string(), json!(false)),
            ("status".to_string(), json!({ "type": "idle" })),
        ]),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &loro_repo_engine::RoomKey::meta(),
        &["e", &format!("session-{sid_active}")],
        &json!(true),
    )
    .unwrap();

    // Restored session whose legacy status field still says "archived" while isArchived is false.
    hub.update_loro_session_meta_fields(
        &ws,
        sid_restored,
        &BTreeMap::from([
            ("id".to_string(), json!(sid_restored)),
            ("machineId".to_string(), json!(mid.0)),
            ("isArchived".to_string(), json!(false)),
            ("status".to_string(), json!({ "type": "archived" })),
        ]),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &loro_repo_engine::RoomKey::meta(),
        &["e", &format!("session-{sid_restored}")],
        &json!(true),
    )
    .unwrap();

    // Seed stale machine flock commands and legacy machine meta queues.
    let mf_room = loro_repo_engine::RoomKey::flock(format!("{}:mf:{}", ws.0, mid.0));
    let meta_room = loro_repo_engine::RoomKey::meta();
    let machine_room_id = format!("machine-{}", mid.0);
    hub.flock_put(
        &ws,
        &mf_room,
        &["cmd", "archiveSession", sid_active],
        &json!({ "v": 1, "requestedAt": 100 }),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &mf_room,
        &["cmd", "deleteSession", sid_restored],
        &json!({ "v": 1, "requestedAt": 100 }),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &meta_room,
        &["m", &machine_room_id, "needToArchiveSessions"],
        &json!({ (sid_active): true }),
    )
    .unwrap();
    hub.flock_put(
        &ws,
        &meta_room,
        &["m", &machine_room_id, "needToDeleteSessions"],
        &json!({ (sid_restored): true }),
    )
    .unwrap();

    let cmds = hub
        .drain_machine_flock_session_commands(&ws, &mid.0)
        .unwrap();
    assert!(
        cmds.is_empty(),
        "legacy archiveSession/deleteSession commands must not emit execution commands"
    );

    // Neither active nor restored session is archived or deleted.
    let active_info = hub
        .read_session_meta_entry(&ws, sid_active)
        .unwrap()
        .expect("active session must still exist");
    assert!(!active_info.is_archived);
    let restored_info = hub
        .read_session_meta_entry(&ws, sid_restored)
        .unwrap()
        .expect("restored session must still exist");
    assert!(!restored_info.is_archived);

    let restored_snapshot = repo
        .read_session_meta(&ws, &SessionId(sid_restored.to_string()))
        .unwrap()
        .expect("restored snapshot present");
    assert_eq!(restored_snapshot.status, SessionRunStatus::Idle);

    // Legacy flock command rows and legacy machine meta queues were discarded.
    let mf_room_dp = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
    };
    assert_eq!(
        hub.flock_get_value(&ws, &mf_room_dp, &["cmd", "archiveSession", sid_active])
            .unwrap(),
        None
    );
    assert_eq!(
        hub.flock_get_value(&ws, &mf_room_dp, &["cmd", "deleteSession", sid_restored])
            .unwrap(),
        None
    );
    assert_eq!(
        hub.flock_get_optional(
            &ws,
            &meta_room,
            &["m", &machine_room_id, "needToArchiveSessions"]
        )
        .unwrap(),
        Some(json!({}))
    );
    assert_eq!(
        hub.flock_get_optional(
            &ws,
            &meta_room,
            &["m", &machine_room_id, "needToDeleteSessions"]
        )
        .unwrap(),
        Some(json!({}))
    );
}

#[test]
fn machine_owned_agent_survives_reopen_without_publishing_launch_secrets() {
    use lody_ports::DataPlaneSyncPort;
    use loro_repo_engine::RoomKey;
    let temp = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("ordinary".into());
    let mid = MachineId("agent-host".into());
    let room = RoomKey::flock("ordinary:mf:agent-host".to_owned());
    let create = json!({
        "action":"save","expectedRevision":null,
        "operationId":"e25899c9-4900-4943-8abc-340be18a79ff",
        "config":{"id":"a","machineId":"agent-host","name":"Test","agentType":"custom",
            "cliType":"custom","customAcp":{"command":"test-only"},
            "env":{"EXAMPLE":"synthetic-value"}}
    });
    let open = || LoroEngineHub::open_dir(temp.path(), mid.clone()).unwrap();
    let hub = open();
    // The first Machine Flock sync has completed.
    lody_ports::DataPlaneSyncPort::mark_remote_room_bootstrapped(
        &*hub,
        &ws,
        &lody_ports::DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        },
    )
    .expect("mark first sync");
    let claim = json!({"action":"_claim_provider_request","id":"auth","expiresAt":123,"_now":1});
    assert_eq!(
        hub.control_machine_agents(&ws, claim.clone()).unwrap(),
        true
    );
    let saved = hub.control_machine_agents(&ws, create.clone()).unwrap();
    assert_eq!(saved["ok"], true);
    let public = hub
        .flock_get_optional(&ws, &room, &["agentConfig", "a"])
        .unwrap()
        .unwrap();
    assert_eq!(public["env"], json!({}));
    assert!(public.get("customAcp").is_none());
    drop(hub);
    let hub = open();
    assert_eq!(
        hub.read_agent_config(&ws, &mid.0, "a").unwrap().unwrap()["env"]["EXAMPLE"],
        "synthetic-value"
    );
    assert_eq!(
        hub.control_machine_agents(&ws, create.clone()).unwrap(),
        saved
    );
    assert_eq!(hub.control_machine_agents(&ws, claim).unwrap(), false);
    let listed = hub
        .control_machine_agents(&ws, json!({"action":"list"}))
        .unwrap();
    assert_eq!(listed["configs"][0]["env"]["EXAMPLE"], json!({"set":true}));
    let mut change = create;
    change["operationId"] = json!("195856e1-8a10-4504-87d6-fbcd58d00f17");
    change["expectedRevision"] = saved["revision"].clone();
    change["config"]["env"]["EXAMPLE"] = Value::Null;
    change["config"]["name"] = json!("Edited");
    let edited = hub.control_machine_agents(&ws, change.clone()).unwrap();
    assert_eq!(edited["ok"], true);
    let private = hub.read_agent_config(&ws, &mid.0, "a").unwrap().unwrap();
    assert_eq!(private["env"]["EXAMPLE"], "synthetic-value");
    assert_eq!(private["name"], "Edited");
    change["operationId"] = json!("b5591b13-388d-47d3-84ce-ca775dbd4c9a");
    assert_eq!(
        hub.control_machine_agents(&ws, change).unwrap()["code"],
        "conflict"
    );
    let deleted=hub.control_machine_agents(&ws,json!({"action":"delete","id":"a","expectedRevision":edited["revision"],"operationId":"e95386fa-e840-47a4-8d7c-caf24ffa66cb"})).unwrap();
    assert_eq!(deleted["ok"], true);
    assert!(
        hub.flock_get_optional(&ws, &room, &["agentConfig", "a"])
            .unwrap()
            .is_none()
    );
}

#[test]
fn machine_owned_agent_setup_survives_restart_and_rejects_stale_publication() {
    use lody_ports::DataPlaneSyncPort;
    use sha2::{Digest, Sha256};
    let temp = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("ordinary".into());
    let mid = MachineId("agent-host".into());
    let open = || LoroEngineHub::open_dir(temp.path(), mid.clone()).unwrap();
    let hub = open();
    // The first Machine Flock sync has completed.
    lody_ports::DataPlaneSyncPort::mark_remote_room_bootstrapped(
        &*hub,
        &ws,
        &lody_ports::DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        },
    )
    .expect("mark first sync");
    let save = json!({"action":"save","setup":true,"expectedRevision":null,
        "config":{"id":"a","machineId":"agent-host","name":"Test","agentType":"deepseek","cliType":"builtin",
        "env":{"DEEPSEEK_BASE_URL":"https://example.org/v1","PRIVATE_BASE_URL":"https://example.org/?private=1","API_KEY":"synthetic"}}});
    let op = |mut v: Value, n: u32| {
        v["operationId"] = json!(format!("00000000-0000-4000-8000-{n:012}"));
        v
    };
    assert_eq!(
        hub.control_machine_agents(&ws, op(save.clone(), 1))
            .unwrap()["ok"],
        true
    );
    assert!(hub.read_agent_config(&ws, &mid.0, "a").unwrap().is_none());
    drop(hub);
    let path = temp.path().join("agent-configs").join(format!(
        "{}.json",
        hex::encode(Sha256::digest(br#"["ordinary","agent-host"]"#))
    ));
    let mut store: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let hash = "a".repeat(64);
    store["awaiting"][&hash] = json!({"kind":"mcp","id":"server","hash":hash});
    std::fs::write(path, serde_json::to_vec(&store).unwrap()).unwrap();
    let hub = open();
    let run = |v| hub.control_machine_agents(&ws, v).unwrap();
    assert_eq!(
        run(json!({"action":"_jobs"})),
        json!([{"id":"a","attempt":1}])
    );
    assert_eq!(
        run(
            json!({"action":"_settle","id":"a","attempt":1,"status":"failed","failureCode":"runtime-unavailable"})
        )["ok"],
        true
    );
    let setup_row = || {
        hub.flock_get_optional(
            &ws,
            &loro_repo_engine::RoomKey::flock(format!("{}:mf:{}", ws.0, mid.0)),
            &["providerSetup", "a"],
        )
        .unwrap()
        .unwrap()
    };
    assert_eq!(setup_row()["failureCode"], "runtime-unavailable");
    assert_eq!(
        run(op(json!({"action":"setup-retry","id":"a"}), 2))["ok"],
        true
    );
    let settle = |attempt: u32| {
        run(json!({"action":"_settle","id":"a","status":"verified","attempt":attempt}))
    };
    assert_eq!(settle(1)["code"], "conflict");
    let list = || run(json!({"action":"list"}));
    let l = list();
    assert_eq!(l["configs"], json!([]));
    assert!(setup_row().get("failureCode").is_none());
    assert!(!l.to_string().contains("https://example.org"));
    let env = &l["preparing"][0]["config"]["env"];
    for k in ["DEEPSEEK_BASE_URL", "PRIVATE_BASE_URL", "API_KEY"] {
        assert_eq!(env[k], json!({"set":true}));
    }
    assert_eq!(settle(2)["ok"], true);
    assert_eq!(list()["configs"][0]["id"], "a");
    assert_eq!(
        run(op(json!({"action":"setup-cancel","id":"a"}), 3))["ok"],
        true
    );
    assert_eq!(run(op(save, 4))["code"], "conflict");
    assert_eq!(list()["configs"], json!([]));
    assert_eq!(
        run(op(json!({"action":"approve","hash":hash}), 5))["ok"],
        true
    );
    assert_eq!(
        run(json!({"action":"approvals"}))["approvals"]["approved"][0]["hash"],
        hash
    );
    assert_eq!(
        run(op(json!({"action":"revoke","hash":hash}), 6))["ok"],
        true
    );
    assert_eq!(
        run(json!({"action":"approvals"}))["approvals"]["approved"],
        json!([])
    );
}

#[test]
fn upsert_system_notice_persists_inside_turn_slice_dedups_and_survives_reopen() {
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, LoroSessionDocMutation};
    use loro::{ExportMode, LoroDoc, LoroList, LoroMap};

    let temp = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("lw_sys_notice".to_string());
    let mid = MachineId("m_sys_notice".to_string());
    let sid = "s_sys_notice";
    let hub = LoroEngineHub::open_dir(temp.path(), mid.clone()).unwrap();

    let doc = LoroDoc::new();
    let history = doc.get_list("history");
    for (tid, prompt) in [("u1", "first failed"), ("u2", "later turn")] {
        let m = history.push_container(LoroMap::new()).unwrap();
        m.insert("id", tid).unwrap();
        m.insert("role", "user").unwrap();
        m.insert("status", "pending").unwrap();
        m.insert("read", false).unwrap();
        m.insert("timestamp", "2026-12-12T10:00:00.000Z").unwrap();
        m.insert_container("fileDiff", LoroList::new()).unwrap();
        let items = m.insert_container("items", LoroList::new()).unwrap();
        let item = items.push_container(LoroMap::new()).unwrap();
        item.insert("type", "text").unwrap();
        item.insert("text", prompt).unwrap();
    }
    doc.commit();
    hub.import_room_delta(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        },
        DataPlaneDelta::DocUpdate {
            data_base64: base64::Engine::encode(
                &base64::engine::general_purpose::STANDARD,
                doc.export(ExportMode::Snapshot).unwrap(),
            ),
        },
    )
    .unwrap();

    let first_write = hub
        .mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &LoroSessionDocMutation::UpsertTurnSystemNotice {
                notice_id: "agent-config-resolution-failed-u1".to_string(),
                user_turn_id: Some("u1".to_string()),
                timestamp: "2026-12-12T10:00:01.000Z".to_string(),
                name: "chat_failed".to_string(),
                meta: json!({
                    "reason": "turn_pre_prompt_failed",
                    "message": "Agent configuration could not be resolved; this turn was not started.",
                }),
            },
        )
        .unwrap();
    assert_eq!(
        first_write.as_deref(),
        Some("agent-config-resolution-failed-u1")
    );

    // Same notice_id or second notice_id for the same turn must not duplicate.
    let dup_same_id = hub
        .mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &LoroSessionDocMutation::UpsertTurnSystemNotice {
                notice_id: "agent-config-resolution-failed-u1".to_string(),
                user_turn_id: Some("u1".to_string()),
                timestamp: "2026-12-12T10:00:02.000Z".to_string(),
                name: "chat_failed".to_string(),
                meta: json!({ "reason": "turn_pre_prompt_failed", "message": "dup1" }),
            },
        )
        .unwrap();
    assert_eq!(dup_same_id, None);
    let dup_same_turn = hub
        .mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &LoroSessionDocMutation::UpsertTurnSystemNotice {
                notice_id: "second-notice-u1".to_string(),
                user_turn_id: Some("u1".to_string()),
                timestamp: "2026-12-12T10:00:03.000Z".to_string(),
                name: "chat_failed".to_string(),
                meta: json!({ "reason": "turn_pre_prompt_failed", "message": "dup2" }),
            },
        )
        .unwrap();
    assert_eq!(dup_same_turn, None);

    // Finishing an absent assistant must remain a no-op (never create fake assistant row).
    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: "assistant-u1".to_string(),
            ended_at: 1_765_000_000_000,
            error_text: Some("no assistant".to_string()),
        },
    )
    .unwrap();

    drop(hub);
    let reopened = LoroEngineHub::open_dir(temp.path(), mid).unwrap();
    let entries = reopened
        .read_loro_session_history_entries(&ws, sid)
        .unwrap();
    let ids: Vec<&str> = entries
        .iter()
        .filter_map(|e| e.get("id").and_then(Value::as_str))
        .collect();
    assert_eq!(
        ids,
        vec!["u1", "agent-config-resolution-failed-u1", "u2"],
        "system notice must sit inside u1 slice before u2 and survive reopen"
    );
    assert!(
        !entries
            .iter()
            .any(|e| e.get("role").and_then(Value::as_str) == Some("assistant")),
        "no fake assistant entry may be created"
    );
    assert_eq!(entries[1]["role"], "system");
    assert_eq!(entries[1]["userTurnId"], "u1");
    assert_eq!(entries[1]["fileDiff"], json!([]));
    assert_eq!(entries[1]["items"][0]["type"], "system_notice");
    assert_eq!(entries[1]["items"][0]["name"], "chat_failed");
    assert_eq!(
        entries[1]["items"][0]["meta"]["reason"],
        "turn_pre_prompt_failed"
    );
}

#[path = "assumptions/agent_store.rs"]
mod agent_store;

#[test]
fn flock_binary_flk2_and_flkd_import_and_merge_versions_roundtrip() {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use flock::{ChangeReport, ExportBundle, Flock, FormatConfig};
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort};

    let tmp = tempfile::TempDir::new().unwrap();
    let ws = WorkspaceId("ws-flock-bin".to_string());
    let mid = MachineId("m-local".to_string());
    let hub = LoroEngineHub::open_dir(tmp.path(), mid).unwrap();
    let meta_room = DataPlaneRoom::Meta;

    let mut peer = Flock::create(FormatConfig::v1(), "peer-ts".to_string()).unwrap();
    let mut bundle_entries = std::collections::BTreeMap::new();
    bundle_entries.insert(
        "[\"e\",\"session-s1\"]".to_string(),
        flock::ExportRecord {
            d: Some(json!(true)),
            c: "1000,0,peer-ts".to_string(),
            m: None,
        },
    );
    bundle_entries.insert(
        "[\"s\",\"s1\",\"id\"]".to_string(),
        flock::ExportRecord {
            d: Some(json!("s1")),
            c: "1000,1,peer-ts".to_string(),
            m: None,
        },
    );
    peer.import_json(ExportBundle {
        version: 0,
        entries: bundle_entries,
    })
    .unwrap();
    let flk2_bytes = peer.export_file_v2_bytes().unwrap();
    assert!(flk2_bytes.starts_with(b"FLK2"));

    let snap_delta = DataPlaneDelta::FlockBinary {
        data_base64: STANDARD.encode(&flk2_bytes),
    };
    let imported_vv = hub
        .import_room_delta(&ws, &meta_room, snap_delta.clone())
        .unwrap()
        .expect("flk2 import returns version");
    let merged_snap = hub
        .merge_imported_delta_versions(&meta_room, None, &[snap_delta])
        .unwrap()
        .expect("merged flk2 vv");
    assert_eq!(
        hub.export_room_delta(&ws, &meta_room, Some(&merged_snap))
            .unwrap()
            .payload,
        None,
        "merging imported FLK2 snapshot version must prevent echo re-export"
    );
    assert!(!imported_vv.is_empty());

    let mut next_entries = std::collections::BTreeMap::new();
    next_entries.insert(
        "[\"s\",\"s1\",\"title\"]".to_string(),
        flock::ExportRecord {
            d: Some(json!("TS Updated Title")),
            c: "2000,0,peer-ts".to_string(),
            m: None,
        },
    );
    let flkd_bytes = ChangeReport::from_export_bundle(ExportBundle {
        version: 0,
        entries: next_entries,
    })
    .unwrap()
    .to_compact_delta()
    .unwrap();
    assert!(flkd_bytes.starts_with(b"FLKD"));

    let flkd_delta = DataPlaneDelta::FlockBinary {
        data_base64: STANDARD.encode(&flkd_bytes),
    };
    drop(
        hub.import_room_delta(&ws, &meta_room, flkd_delta.clone())
            .unwrap()
            .expect("flkd import returns version"),
    );
    let merged_after_flkd = hub
        .merge_imported_delta_versions(&meta_room, Some(&merged_snap), &[flkd_delta])
        .unwrap()
        .expect("merged flkd vv");
    assert_eq!(
        hub.export_room_delta(&ws, &meta_room, Some(&merged_after_flkd))
            .unwrap()
            .payload,
        None,
        "merging FLKD version must prevent echo re-export"
    );

    let title = hub
        .flock_get_value(&ws, &meta_room, &["s", "s1", "title"])
        .unwrap();
    assert_eq!(title, Some(json!("TS Updated Title")));
}

#[test]
fn local_repo_and_project_mutations_notify_push_sink_and_set_meta_id() {
    use lody_ports::{
        DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, EnginePort, ProjectStorePort,
        QueuedDraftItem, SessionId, SessionMetaSnapshot, SessionRunStatus, TurnId, UserId,
    };
    use parking_lot::Mutex;

    struct RecordingPushSink {
        events: Mutex<Vec<(String, DataPlaneRoom)>>,
    }
    impl DataPlanePushSink for RecordingPushSink {
        fn notify_room_updated(&self, workspace_id: &str, room: DataPlaneRoom) {
            self.events.lock().push((workspace_id.to_string(), room));
        }
        fn push_session_presence(
            &self,
            _workspace_id: &str,
            _session_id: &str,
            _status: Option<serde_json::Value>,
        ) {
        }
    }

    let tmp = tempfile::TempDir::new().unwrap();
    let ws = WorkspaceId("ws-push-1".to_string());
    let mid = MachineId("m-push-1".to_string());
    let hub = LoroEngineHub::open_dir(tmp.path(), mid.clone()).unwrap();
    let sink = std::sync::Arc::new(RecordingPushSink {
        events: Mutex::new(Vec::new()),
    });
    DataPlaneSyncPort::set_push_sink(hub.as_ref(), sink.clone());

    let proj_dir = tmp.path().join("repo-a");
    std::fs::create_dir_all(&proj_dir).unwrap();
    let projects = lody_engine::FlockProjectStore::new(hub.clone(), ws.clone());
    let rec = projects
        .register_project_at("repo-a", &proj_dir, 42)
        .unwrap();
    projects.delete_project(&rec.project_id).unwrap();

    let repo = lody_engine::RepoEngineClient::new(hub.clone());
    let sid = SessionId("s-rust-notify".to_string());
    repo.upsert_session_meta(&SessionMetaSnapshot {
        workspace_id: ws.clone(),
        session_id: sid.clone(),
        root_session_id: sid.clone(),
        owner_user_id: UserId("u-1".to_string()),
        owner_machine_id: mid.clone(),
        deleted: false,
        local_project_id: Some(rec.project_id),
        base_branch: None,
        title: Some("Rust Title".to_string()),
        status: SessionRunStatus::Idle,
        queue_paused: false,
        queued_count: 0,
        agent_config_id: None,
        agent_config_fingerprint: None,
        latest_user_msg_id: None,
        last_handled_user_msg_id: None,
        linked_pull_requests: Vec::new(),
    })
    .unwrap();
    let id_val = hub
        .flock_get_value(
            &ws,
            &DataPlaneRoom::Meta,
            &["m", "session-s-rust-notify", "id"],
        )
        .unwrap();
    assert_eq!(id_val, Some(json!("s-rust-notify")));

    repo.enqueue_draft(
        &ws,
        &sid,
        &QueuedDraftItem {
            turn_id: TurnId("t-1".to_string()),
            author_user_id: UserId("u-1".to_string()),
            prompt_text: "queued".to_string(),
            signature_hex: None,
        },
    )
    .unwrap();
    repo.set_message_queue_paused(&ws, &sid, true).unwrap();

    let recorded = sink.events.lock().clone();
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: "ws-push-1:mf:m-push-1".to_string(),
    };
    let doc_room = DataPlaneRoom::Doc {
        doc_id: "session-s-rust-notify".to_string(),
    };
    assert!(recorded.contains(&(ws.0.clone(), mf_room)));
    assert!(recorded.contains(&(ws.0.clone(), DataPlaneRoom::Meta)));
    assert!(recorded.contains(&(ws.0.clone(), doc_room)));
}

#[test]
fn configure_workspace_remote_sets_canonical_lody_bucket_and_routes() {
    use lody_ports::{EnginePort, WorkspaceRemoteSyncConfig};
    use loro_repo_types::RoomKind;

    let tmp = tempfile::TempDir::new().unwrap();
    let ws = WorkspaceId("ws-route-check".to_string());
    let mid = MachineId("m-route".to_string());
    let hub = LoroEngineHub::open_dir(tmp.path(), mid).unwrap();
    let repo = lody_engine::RepoEngineClient::new(hub);

    repo.configure_workspace_remote(
        &ws,
        &WorkspaceRemoteSyncConfig {
            remote_id: "native-cloud".to_string(),
            sync_url: "https://example.invalid/gw".to_string(),
            auth_token: "tok-1".to_string(),
            encrypted: false,
            aad_domain: None,
        },
    )
    .unwrap();

    let routes = lody_engine::lody_routes::lody_workspace_routes(&ws.0);
    assert!(
        routes
            .iter()
            .any(|r| { r.kind == RoomKind::Meta && r.stream_id == "ws-route-check:meta" })
    );
    assert!(routes.iter().any(|r| {
        r.kind == RoomKind::LoroDoc
            && r.strip_prefix.as_deref() == Some("session-")
            && r.stream_id == "ws-route-check:s:{rest}"
    }));
    assert!(routes.iter().any(|r| {
        r.kind == RoomKind::LoroDoc
            && r.strip_prefix.as_deref() == Some("shortcut-working:")
            && r.skip
    }));
    assert!(routes.iter().any(|r| {
        r.kind == RoomKind::Flock
            && r.match_exact.as_deref() == Some("workspace")
            && r.stream_id == "ws-route-check:wf:workspace"
    }));
    assert!(routes.iter().any(|r| {
        r.kind == RoomKind::Flock && r.strip_prefix.as_deref() == Some("shortcut-local:") && r.skip
    }));
    assert!(
        !routes.iter().any(|r| r.kind == RoomKind::RoostStream),
        "default routes exclude RoostStream until A2 integrates lody_workspace_roost_route"
    );
}

#[test]
fn write_acp_auth_methods_succeeds_for_pending_provider_setup_config() {
    use lody_ports::{DataPlaneRoom, DataPlaneSyncPort};
    use serde_json::json;

    let tmp = tempfile::TempDir::new().unwrap();
    let ws = WorkspaceId("ws-setup-auth-methods".to_string());
    let mid = MachineId("m-setup-auth".to_string());
    let hub = LoroEngineHub::open_dir(tmp.path(), mid.clone()).unwrap();

    let saved = hub
        .control_machine_agents(
            &ws,
            json!({
                "action": "save",
                "operationId": "11111111-1111-4111-8111-111111111111",
                "expectedRevision": null,
                "setup": true,
                "_now": 1_000,
                "config": {
                    "id": "cfg-claude-setup",
                    "machineId": "m-setup-auth",
                    "name": "Claude",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "env": {}
                }
            }),
        )
        .unwrap();
    assert_eq!(saved["ok"], json!(true));

    let methods = json!([{
        "id": "claude-ai-login",
        "name": "Claude subscription",
        "type": "terminal",
        "args": ["auth", "login", "--claudeai"]
    }]);
    hub.write_acp_auth_methods(&ws, &mid.0, "cfg-claude-setup", &methods)
        .expect("write_acp_auth_methods must succeed for pending providerSetup");

    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
    };
    let row = hub
        .flock_get_value(&ws, &mf_room, &["acpCapability", "cfg-claude-setup"])
        .unwrap()
        .expect("acpCapability row written");
    assert_eq!(row["cliType"], json!("builtin"));
    assert_eq!(row["agentType"], json!("claude"));
    assert_eq!(row["authMethods"], methods);
}

#[test]
fn flock_incremental_sync_cache_converges_across_local_writes_remote_deltas_and_snapshot_rebootstrap()
 {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use flock::{ChangeReport, ExportBundle, ExportRecord, Flock, FormatConfig};
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort};
    use serde_json::{Value, json};
    use std::collections::BTreeMap;

    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("tokio runtime");
    let _guard = rt.enter();

    let mut seed = Flock::create(FormatConfig::v1(), "peer-seed").unwrap();
    for i in 0..200 {
        let sid = format!("session-s{i:03}");
        let ts = 1_700_000_000_000i64 + i as i64 * 10;
        seed.put(vec![json!("e"), json!(&sid)], json!(true), Some(ts))
            .unwrap();
        seed.put(
            vec![json!("m"), json!(&sid), json!("title")],
            json!(format!("Seed {i:03}")),
            Some(ts),
        )
        .unwrap();
    }
    let flk2_bytes = seed.export_file_v2_bytes().unwrap();

    let tmp = tempfile::TempDir::new().unwrap();
    let ws = WorkspaceId("ws-inc-cache".to_string());
    let mid = MachineId("m-inc-cache".to_string());
    let hub = LoroEngineHub::open_dir(tmp.path(), mid).unwrap();
    let meta = DataPlaneRoom::Meta;

    // 1) Bootstrap from FLK2 snapshot: must not echo on subsequent export.
    let mut have_ver = hub
        .import_room_delta_and_merge_version(
            &ws,
            &meta,
            None,
            DataPlaneDelta::FlockBinary {
                data_base64: STANDARD.encode(&flk2_bytes),
            },
        )
        .unwrap();
    let post_boot = hub
        .export_room_delta(&ws, &meta, have_ver.as_deref())
        .unwrap();
    assert!(
        post_boot.payload.is_none(),
        "post-bootstrap export must not echo imported FLK2 snapshot"
    );
    have_ver = post_boot.server_version.or(have_ver);

    // 2) Local put + delete must export ONLY the changed keys (incremental watcher path).
    let title_val = json!("Local Updated 007");
    let status_val = json!({ "type": "running" });
    hub.flock_put_batch(
        &ws,
        &meta,
        &[
            (&["m", "session-s007", "title"][..], &title_val),
            (&["m", "session-s007", "status"][..], &status_val),
        ],
    )
    .unwrap();
    hub.flock_delete_key(&ws, &meta, &["m", "session-s008", "title"])
        .unwrap();

    let local_delta = hub
        .export_room_delta(&ws, &meta, have_ver.as_deref())
        .unwrap();
    let Some(DataPlaneDelta::FlockJson { bundle }) = local_delta.payload else {
        panic!("expected incremental FlockJson delta after local writes");
    };
    let parsed: ExportBundle = serde_json::from_value(bundle).unwrap();
    assert_eq!(
        parsed.entries.len(),
        3,
        "incremental export must emit only the 3 modified/deleted keys"
    );
    assert_eq!(
        parsed
            .entries
            .get("[\"m\",\"session-s007\",\"title\"]")
            .and_then(|r| r.d.as_ref()),
        Some(&json!("Local Updated 007"))
    );
    assert_eq!(
        parsed
            .entries
            .get("[\"m\",\"session-s008\",\"title\"]")
            .map(|r| r.d.is_none()),
        Some(true)
    );
    seed.import_json(parsed).unwrap();
    have_ver = local_delta.server_version;

    // 3) No-op export right after push must return payload: None.
    assert!(
        hub.export_room_delta(&ws, &meta, have_ver.as_deref())
            .unwrap()
            .payload
            .is_none()
    );

    // 4) Remote FLKD import must not echo on subsequent export.
    let mut remote_entries = BTreeMap::new();
    remote_entries.insert(
        "[\"m\",\"session-s010\",\"title\"]".to_string(),
        ExportRecord {
            d: Some(json!("Remote FLKD 010")),
            c: "1700500000000,0,peer-remote".to_string(),
            m: None,
        },
    );
    let flkd = ChangeReport::from_export_bundle(ExportBundle {
        version: 0,
        entries: remote_entries,
    })
    .unwrap()
    .to_compact_delta()
    .unwrap();
    have_ver = hub
        .import_room_delta_and_merge_version(
            &ws,
            &meta,
            have_ver.as_deref(),
            DataPlaneDelta::FlockBinary {
                data_base64: STANDARD.encode(&flkd),
            },
        )
        .unwrap();
    assert!(
        hub.export_room_delta(&ws, &meta, have_ver.as_deref())
            .unwrap()
            .payload
            .is_none(),
        "remote FLKD import must not echo"
    );

    // 5) 410-style full FLK2 snapshot re-import while watcher is active must detach cleanly,
    // not echo, and keep subsequent local writes incremental.
    seed.put(
        vec![json!("m"), json!("session-s011"), json!("title")],
        json!("Rebootstrap 011"),
        Some(1_700_600_000_000),
    )
    .unwrap();
    let reboot_flk2 = seed.export_file_v2_bytes().unwrap();
    have_ver = hub
        .import_room_delta_and_merge_version(
            &ws,
            &meta,
            have_ver.as_deref(),
            DataPlaneDelta::FlockBinary {
                data_base64: STANDARD.encode(&reboot_flk2),
            },
        )
        .unwrap();
    assert!(
        hub.export_room_delta(&ws, &meta, have_ver.as_deref())
            .unwrap()
            .payload
            .is_none(),
        "re-bootstrapped FLK2 snapshot must not echo"
    );

    let after_reboot_val = json!("Post-Reboot Local 012");
    hub.flock_put_batch(
        &ws,
        &meta,
        &[(&["m", "session-s012", "title"][..], &after_reboot_val)],
    )
    .unwrap();
    let post_reboot_delta = hub
        .export_room_delta(&ws, &meta, have_ver.as_deref())
        .unwrap();
    let Some(DataPlaneDelta::FlockJson { bundle }) = post_reboot_delta.payload else {
        panic!("expected incremental delta after post-reboot local write");
    };
    let entries_len = bundle
        .get("entries")
        .and_then(Value::as_object)
        .map(serde_json::Map::len)
        .unwrap_or(0);
    assert_eq!(entries_len, 1);
    assert_eq!(
        hub.flock_get_value(&ws, &meta, &["m", "session-s011", "title"])
            .unwrap(),
        Some(json!("Rebootstrap 011"))
    );
    let engine = std::sync::Arc::downgrade(hub.engine());
    drop(hub);
    rt.block_on(async {
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while engine.upgrade().is_some() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("Flock watcher must release the engine before runtime teardown");
    });
}

#[test]
fn flock_wire_chunk_export_splits_large_room_and_converges_on_fresh_replica() {
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort};
    use serde_json::{Value, json};

    let tmp_src = tempfile::TempDir::new().unwrap();
    let tmp_dst = tempfile::TempDir::new().unwrap();
    let ws = WorkspaceId("ws-wire-chunks".to_string());
    let src = LoroEngineHub::open_dir(tmp_src.path(), MachineId("m-src".into())).unwrap();
    let dst = LoroEngineHub::open_dir(tmp_dst.path(), MachineId("m-dst".into())).unwrap();
    let meta = DataPlaneRoom::Meta;

    // Seed enough entries to exceed a 16 KiB chunk boundary across multiple chunks.
    let mut owned_entries: Vec<(Vec<String>, Value)> = Vec::new();
    for i in 0..160 {
        let room_id = format!("session-chunk-{i:04}");
        owned_entries.push((vec!["e".into(), room_id.clone()], json!(true)));
        owned_entries.push((
            vec!["m".into(), room_id, "title".into()],
            json!(format!(
                "Chunked outbound export payload entry #{i:04} with padding"
            )),
        ));
    }
    let key_refs: Vec<Vec<&str>> = owned_entries
        .iter()
        .map(|(k, _)| k.iter().map(String::as_str).collect())
        .collect();
    let batch: Vec<(&[&str], &Value)> = key_refs
        .iter()
        .zip(&owned_entries)
        .map(|(k, (_, v))| (k.as_slice(), v))
        .collect();
    src.flock_put_batch(&ws, &meta, &batch).unwrap();

    // Also test tombstone deletion, same-key overwrite, and explicit metadata/clock preservation.
    let mut meta_entries = std::collections::BTreeMap::new();
    let mut record_meta = std::collections::BTreeMap::new();
    record_meta.insert("source".to_string(), json!("chunk-test"));
    meta_entries.insert(
        "[\"m\",\"session-chunk-0005\",\"metaField\"]".to_string(),
        flock::ExportRecord {
            c: "1700900000000,7,peer-meta".to_string(),
            d: Some(json!("with-metadata")),
            m: Some(record_meta.clone()),
        },
    );
    drop(
        src.import_room_delta(
            &ws,
            &meta,
            DataPlaneDelta::FlockJson {
                bundle: serde_json::to_value(flock::ExportBundle {
                    version: 0,
                    entries: meta_entries,
                })
                .unwrap(),
            },
        )
        .unwrap(),
    );
    // Pre-seed dst with an older live value for session-chunk-0003 so tombstone propagation is verified.
    let mut stale_dst = std::collections::BTreeMap::new();
    stale_dst.insert(
        "[\"m\",\"session-chunk-0003\",\"title\"]".to_string(),
        flock::ExportRecord {
            c: "1000,0,peer-old".to_string(),
            d: Some(json!("stale-before-delete")),
            m: None,
        },
    );
    drop(
        dst.import_room_delta(
            &ws,
            &meta,
            DataPlaneDelta::FlockJson {
                bundle: serde_json::to_value(flock::ExportBundle {
                    version: 0,
                    entries: stale_dst,
                })
                .unwrap(),
            },
        )
        .unwrap(),
    );
    src.flock_delete_key(&ws, &meta, &["m", "session-chunk-0003", "title"])
        .unwrap();
    let overwritten = json!("overwritten-title-0004");
    let oversized_value = json!("X".repeat(24 * 1024));
    src.flock_put_batch(
        &ws,
        &meta,
        &[
            (&["m", "session-chunk-0004", "title"][..], &overwritten),
            (
                &["m", "session-chunk-0006", "bigPayload"][..],
                &oversized_value,
            ),
        ],
    )
    .unwrap();

    let mut chunks = Vec::new();
    let outcome = src
        .stream_room_delta_wire_chunks(&ws, &meta, None, 16 * 1024, &mut |chunk| {
            chunks.push(chunk);
            Ok(())
        })
        .unwrap();
    let lody_ports::WireChunkExportOutcome::Streamed {
        server_version,
        chunk_count,
    } = outcome
    else {
        panic!("Flock room supports direct wire chunk streaming");
    };
    assert_eq!(chunk_count, chunks.len());
    assert!(
        chunks.len() >= 2,
        "expected multiple chunks, got {}",
        chunks.len()
    );
    assert!(server_version.is_some());

    let mut saw_metadata_record = false;
    let mut saw_tombstone_record = false;
    for chunk in &chunks {
        let bundle: Value = serde_json::from_slice(chunk).expect("valid Flock JSON chunk");
        if let Some(rec) = bundle
            .get("entries")
            .and_then(|e| e.get("[\"m\",\"session-chunk-0005\",\"metaField\"]"))
        {
            assert_eq!(rec["c"], json!("1700900000000,7,peer-meta"));
            assert_eq!(rec["d"], json!("with-metadata"));
            assert_eq!(rec["m"], json!({ "source": "chunk-test" }));
            saw_metadata_record = true;
        }
        if let Some(rec) = bundle
            .get("entries")
            .and_then(|e| e.get("[\"m\",\"session-chunk-0003\",\"title\"]"))
        {
            assert!(
                rec.get("d").is_none(),
                "tombstone must omit `d` in wire JSON"
            );
            saw_tombstone_record = true;
        }
        drop(
            dst.import_room_delta(&ws, &meta, DataPlaneDelta::FlockJson { bundle })
                .unwrap(),
        );
    }
    assert!(
        saw_metadata_record,
        "metadata + clock record must be exported"
    );
    assert!(saw_tombstone_record, "tombstone record must be exported");

    assert_eq!(
        dst.flock_get_value(&ws, &meta, &["m", "session-chunk-0003", "title"])
            .unwrap(),
        None,
        "tombstone must delete stale live value on peer"
    );
    assert_eq!(
        dst.flock_get_value(&ws, &meta, &["m", "session-chunk-0004", "title"])
            .unwrap(),
        Some(json!("overwritten-title-0004")),
        "same-key overwrite must converge to newest value"
    );
    assert_eq!(
        dst.flock_get_value(&ws, &meta, &["m", "session-chunk-0005", "metaField"])
            .unwrap(),
        Some(json!("with-metadata"))
    );
    assert_eq!(
        dst.flock_get_value(&ws, &meta, &["m", "session-chunk-0006", "bigPayload"])
            .unwrap(),
        Some(oversized_value),
        "single record larger than soft chunk target must be emitted intact without truncation"
    );
    let oversized_chunk_entries = chunks
        .iter()
        .filter_map(|chunk| serde_json::from_slice::<Value>(chunk).ok())
        .find_map(|bundle| {
            let entries = bundle.get("entries")?.as_object()?;
            entries
                .contains_key("[\"m\",\"session-chunk-0006\",\"bigPayload\"]")
                .then_some(entries.len())
        });
    assert_eq!(
        oversized_chunk_entries,
        Some(1),
        "oversized record must flush preceding entries and emit in its own 1-entry chunk"
    );

    for i in [0, 79, 159] {
        let room_id = format!("session-chunk-{i:04}");
        assert_eq!(
            dst.flock_get_value(&ws, &meta, &["m", &room_id, "title"])
                .unwrap(),
            Some(json!(format!(
                "Chunked outbound export payload entry #{i:04} with padding"
            )))
        );
    }

    // Re-exporting with the returned server_version must be an O(1) empty cache hit.
    let mut noop_chunks = 0usize;
    let noop = src
        .stream_room_delta_wire_chunks(
            &ws,
            &meta,
            server_version.as_deref(),
            16 * 1024,
            &mut |_| {
                noop_chunks += 1;
                Ok(())
            },
        )
        .unwrap();
    assert!(matches!(
        noop,
        lody_ports::WireChunkExportOutcome::Streamed { chunk_count: 0, .. }
    ));
    assert_eq!(noop_chunks, 0);

    // Mid-stream consumer failure must propagate Err and stop exporting immediately.
    let mut seen_before_fail = 0usize;
    let err = src
        .stream_room_delta_wire_chunks(&ws, &meta, None, 16 * 1024, &mut |_| {
            seen_before_fail += 1;
            Err(lody_ports::PortError::retryable(
                "simulated upload error",
                None,
            ))
        })
        .expect_err("mid-stream chunk error must fail export");
    assert_eq!(seen_before_fail, 1);
    assert!(err.message.contains("simulated upload error"));
}

#[test]
fn stalled_workspace_chunk_stream_does_not_block_sibling_workspace_cold_export() {
    use lody_ports::{DataPlaneRoom, DataPlaneSyncPort, WireChunkExportOutcome};
    use serde_json::json;
    use std::sync::{Arc, mpsc};

    let tmp = tempfile::TempDir::new().unwrap();
    let hub = LoroEngineHub::open_dir(tmp.path(), MachineId("m-iso".into())).unwrap();
    let ws_a = WorkspaceId("ws-stalled-a".into());
    let ws_b = WorkspaceId("ws-healthy-b".into());
    let meta = DataPlaneRoom::Meta;

    let val_a = json!("payload-a");
    let val_b = json!("payload-b");
    hub.flock_put_batch(&ws_a, &meta, &[(&["m", "s1", "title"][..], &val_a)])
        .unwrap();
    hub.flock_put_batch(&ws_b, &meta, &[(&["m", "s2", "title"][..], &val_b)])
        .unwrap();

    let (entered_tx, entered_rx) = mpsc::channel::<()>();
    let (release_tx, release_rx) = mpsc::channel::<()>();

    let hub_a = Arc::clone(&hub);
    let ws_a_thread = ws_a.clone();
    let handle_a = std::thread::spawn(move || {
        hub_a
            .stream_room_delta_wire_chunks(
                &ws_a_thread,
                &DataPlaneRoom::Meta,
                None,
                16 * 1024,
                &mut |_| {
                    entered_tx.send(()).expect("signal entered");
                    release_rx.recv().expect("wait for release");
                    Ok(())
                },
            )
            .expect("ws_a stream completes after release")
    });

    // Wait until workspace A is actively blocked inside `on_chunk` (simulating network backpressure).
    entered_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("ws_a must enter on_chunk");

    // Workspace B must complete its cold export without waiting for workspace A.
    let mut b_chunks = 0usize;
    let b_outcome = hub
        .stream_room_delta_wire_chunks(&ws_b, &meta, None, 16 * 1024, &mut |_| {
            b_chunks += 1;
            Ok(())
        })
        .expect("ws_b must not be blocked by ws_a");
    assert!(matches!(
        b_outcome,
        WireChunkExportOutcome::Streamed { chunk_count: 1, .. }
    ));
    assert_eq!(b_chunks, 1);

    release_tx.send(()).expect("release ws_a");
    let a_outcome = handle_a.join().expect("ws_a thread join");
    assert!(matches!(
        a_outcome,
        WireChunkExportOutcome::Streamed { chunk_count: 1, .. }
    ));
}
