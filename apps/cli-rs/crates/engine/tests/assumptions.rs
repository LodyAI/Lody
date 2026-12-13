use lody_engine::{
    EngineScheduleRepo, ExecutionIntentAuthority, FlockProjectStore, LoroEngineHub,
    RepoEngineClient, RoostHistoryStore,
};
use lody_ports::{
    EnginePort, EpochKeyMaterial, HistoryBlock, HistoryPort, HistoryTurnRecord, MachineId,
    MachineSignTurnRequest, MachineSignedTurnIntent, PortErrorKind, PortResult, ProjectStorePort,
    QueuedDraftItem, ScheduleDestination, ScheduleEditPatch, ScheduleMisfirePolicy,
    ScheduleOverlapPolicy, ScheduleProposalInput, ScheduleRecord, ScheduleRepoPort,
    ScheduleRetryPolicy, SessionId, SessionMetaSnapshot, SessionPullRequestLink, SessionRunStatus,
    TurnId, TurnTerminalOutcome, UserId, WorkspaceId, WorkspaceSecurityMode,
};
use serde_json::{Value, json};
use std::sync::Arc;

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
    assert!(capabilities.get("schedules").is_none());

    let renamed = LocalMachineRegistration {
        machine_name: "Should-Not-Overwrite".to_string(),
        ..reg
    };
    hub.register_local_machine(&ws, &renamed).unwrap();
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
        hub.flock_put(
            &ws,
            &flock_key_room,
            &["localProject", &project_id.0],
            &serde_json::to_value(&with_summary).unwrap(),
        )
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

fn build_ts_schedule_doc_update_b64(
    definition: &Value,
    prompt_text: &str,
    message_payload: Option<&Value>,
    timeline: &[Value],
) -> String {
    use base64::Engine as _;
    use loro::{LoroDoc, LoroMap, LoroValue};

    fn json_to_loro_value(val: &Value) -> LoroValue {
        match val {
            Value::Null => LoroValue::Null,
            Value::Bool(b) => LoroValue::Bool(*b),
            Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    // Simulate JS loro-crdt encoding numbers >= i32::MAX as Double.
                    if i > i32::MAX as i64 || i < i32::MIN as i64 {
                        LoroValue::Double(i as f64)
                    } else {
                        LoroValue::I64(i)
                    }
                } else if let Some(u) = n.as_u64() {
                    LoroValue::Double(u as f64)
                } else {
                    LoroValue::Double(n.as_f64().unwrap_or(0.0))
                }
            }
            Value::String(s) => LoroValue::String(s.clone().into()),
            Value::Array(arr) => {
                LoroValue::from(arr.iter().map(json_to_loro_value).collect::<Vec<_>>())
            }
            Value::Object(map) => {
                let mut out = std::collections::HashMap::new();
                for (k, v) in map {
                    out.insert(k.as_str(), json_to_loro_value(v));
                }
                LoroValue::from(out)
            }
        }
    }

    fn write_json_into_loro_map(map: &LoroMap, obj: &serde_json::Map<String, Value>) {
        for (k, v) in obj {
            match v {
                Value::Object(nested) => {
                    let sub = map.insert_container(k, LoroMap::new()).unwrap();
                    write_json_into_loro_map(&sub, nested);
                }
                _ => {
                    map.insert(k, json_to_loro_value(v)).unwrap();
                }
            }
        }
    }

    let doc = LoroDoc::new();
    let def_map = doc.get_map("definition");
    write_json_into_loro_map(&def_map, definition.as_object().unwrap());

    let prompt = doc.get_text("prompt");
    if !prompt_text.is_empty() {
        prompt.insert(0, prompt_text).unwrap();
    }

    let msg_map = doc.get_map("message");
    if let Some(payload) = message_payload {
        msg_map
            .insert("payload", json_to_loro_value(payload))
            .unwrap();
    }

    let tl_list = doc.get_list("timeline");
    for entry in timeline {
        let item = tl_list.push_container(LoroMap::new()).unwrap();
        write_json_into_loro_map(&item, entry.as_object().unwrap());
    }

    doc.commit();
    let bytes = doc.export(loro::ExportMode::Snapshot).unwrap();
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

struct FakeTsScheduleDoc {
    doc: loro::LoroDoc,
}

impl FakeTsScheduleDoc {
    fn new(peer_id: u64) -> Self {
        let doc = loro::LoroDoc::new();
        doc.set_peer_id(peer_id).unwrap();
        Self { doc }
    }

    fn apply_state(
        &self,
        definition: &Value,
        prompt_text: &str,
        append_timeline: &[Value],
    ) -> String {
        use base64::Engine as _;
        use loro::{LoroMap, LoroValue};

        fn json_to_loro_value(val: &Value) -> LoroValue {
            match val {
                Value::Null => LoroValue::Null,
                Value::Bool(b) => LoroValue::Bool(*b),
                Value::Number(n) => {
                    if let Some(i) = n.as_i64() {
                        if i > i32::MAX as i64 || i < i32::MIN as i64 {
                            LoroValue::Double(i as f64)
                        } else {
                            LoroValue::I64(i)
                        }
                    } else if let Some(u) = n.as_u64() {
                        LoroValue::Double(u as f64)
                    } else {
                        LoroValue::Double(n.as_f64().unwrap_or(0.0))
                    }
                }
                Value::String(s) => LoroValue::String(s.clone().into()),
                Value::Array(arr) => {
                    LoroValue::from(arr.iter().map(json_to_loro_value).collect::<Vec<_>>())
                }
                Value::Object(map) => {
                    let mut out = std::collections::HashMap::new();
                    for (k, v) in map {
                        out.insert(k.as_str(), json_to_loro_value(v));
                    }
                    LoroValue::from(out)
                }
            }
        }

        fn sync_loro_map(map: &LoroMap, obj: &serde_json::Map<String, Value>) {
            for (k, v) in obj {
                match v {
                    Value::Object(nested) => {
                        let sub = match map.get(k) {
                            Some(loro::ValueOrContainer::Container(c)) => c.into_map().unwrap(),
                            _ => map.insert_container(k, LoroMap::new()).unwrap(),
                        };
                        sync_loro_map(&sub, nested);
                    }
                    _ => {
                        map.insert(k, json_to_loro_value(v)).unwrap();
                    }
                }
            }
        }

        let def_map = self.doc.get_map("definition");
        sync_loro_map(&def_map, definition.as_object().unwrap());

        let prompt = self.doc.get_text("prompt");
        let existing_len = prompt.len_unicode();
        if prompt.to_string() != prompt_text {
            if existing_len > 0 {
                prompt.delete(0, existing_len).unwrap();
            }
            if !prompt_text.is_empty() {
                prompt.insert(0, prompt_text).unwrap();
            }
        }

        let tl_list = self.doc.get_list("timeline");
        for entry in append_timeline {
            let item = tl_list.push_container(LoroMap::new()).unwrap();
            sync_loro_map(&item, entry.as_object().unwrap());
        }

        self.doc.commit();
        let bytes = self.doc.export(loro::ExportMode::Snapshot).unwrap();
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    fn import_base64(&self, b64: &str) {
        use base64::Engine as _;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .unwrap();
        self.doc.import(&bytes).unwrap();
    }
}

fn compute_test_ts_definition_fingerprint(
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

#[test]
fn ts_published_disabled_schedules_persist_and_read_with_rust_records_without_rewrite_or_execution()
{
    use flock::{Flock, FormatConfig};
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort};
    use loro_repo_engine::{ClientRequest, RepoError, RoomKey, RpcResult};
    use loro_repo_types::WirePath;

    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let mid = MachineId("m_ts_sched_1".to_string());
    let ws = WorkspaceId("ws_ts_compat".to_string());
    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", ws.0),
    };
    let sr_room_key = RoomKey::flock(format!("{}:sr", ws.0));

    let cron_def = json!({
        "scheduleId": "sched_ts_cron",
        "title": "TS Disabled Cron",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_ts_cron_1",
        "activeFrom": 1_700_000_000_000_i64,
        "trigger": { "kind": "cron", "expression": "0 9 * * *", "timeZone": "UTC" },
        "misfirePolicy": { "kind": "run_once" },
        "overlapPolicy": "queue_one",
        "agent": {
            "agentConfigId": "claude-code",
            "modeId": "safe",
            "configOptionValues": { "fast": false }
        },
        "destination": { "kind": "own_session", "epoch": 2 },
        "retryPolicy": { "dispatchMaxAttempts": 5, "dispatchMaxAgeMs": 86_400_000 },
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_005_000_i64,
        "createdBy": "u_ts_owner"
    });
    let fp_cron = compute_test_ts_definition_fingerprint(&cron_def, "Run TS cron audit", None);
    let cron_row = json!({
        "scheduleId": "sched_ts_cron",
        "title": "TS Disabled Cron",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_ts_cron_1",
        "activeFrom": 1_700_000_000_000_i64,
        "trigger": { "kind": "cron", "expression": "0 9 * * *", "timeZone": "UTC" },
        "destination": { "kind": "own_session", "epoch": 2 },
        "agentConfigId": "claude-code",
        "projectKind": "local",
        "projectKey": "local-project-123",
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_005_000_i64,
        "elevatedPermissions": false,
        "definitionFingerprint": fp_cron
    });

    let msg_def = json!({
        "scheduleId": "sched_ts_msg",
        "messageVersion": 1,
        "title": "TS Scheduled Message",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_ts_msg_1",
        "activeFrom": 1_700_000_100_000_i64,
        "trigger": { "kind": "once", "at": "2026-12-31T09:00:00.000Z" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": "codex" },
        "destination": { "kind": "existing_session", "sessionId": "sess_existing_1" },
        "retryPolicy": { "dispatchMaxAttempts": 3, "dispatchMaxAgeMs": 3_600_000 },
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_000_000_i64,
        "createdBy": "u_ts_owner"
    });
    let msg_payload = json!({
        "inputBlocks": [
            { "type": "text", "text": "Line one" },
            { "type": "text", "text": "Line two" }
        ]
    });
    let fp_msg =
        compute_test_ts_definition_fingerprint(&msg_def, "Line one\nLine two", Some(&msg_payload));
    let msg_row = json!({
        "scheduleId": "sched_ts_msg",
        "title": "TS Scheduled Message",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_ts_msg_1",
        "activeFrom": 1_700_000_100_000_i64,
        "trigger": { "kind": "once", "at": "2026-12-31T09:00:00.000Z" },
        "destination": { "kind": "existing_session", "sessionId": "sess_existing_1" },
        "agentConfigId": "codex",
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_000_000_i64,
        "scheduledMessage": true,
        "elevatedPermissions": false,
        "definitionFingerprint": fp_msg
    });

    // Legacy TS document omits `destination` (must default to NewSession, not OwnSession{epoch:0}).
    let legacy_def = json!({
        "scheduleId": "sched_ts_legacy",
        "title": "TS Legacy No Destination",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_ts_legacy_1",
        "activeFrom": 1_700_000_200_000_i64,
        "trigger": { "kind": "manual" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": "codex" },
        "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 1_800_000 },
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_000_000_i64,
        "createdBy": "u_ts_owner"
    });
    let fp_legacy =
        compute_test_ts_definition_fingerprint(&legacy_def, "Legacy manual prompt", None);
    let legacy_row = json!({
        "scheduleId": "sched_ts_legacy",
        "title": "TS Legacy No Destination",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_ts_legacy_1",
        "activeFrom": 1_700_000_200_000_i64,
        "trigger": { "kind": "manual" },
        "agentConfigId": "codex",
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_000_000_i64,
        "definitionFingerprint": fp_legacy
    });

    let deleted_def = json!({
        "scheduleId": "sched_ts_deleted",
        "title": "Deleted Schedule",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_del_1",
        "activeFrom": 1_700_000_000_000_i64,
        "trigger": { "kind": "manual" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": "codex" },
        "destination": { "kind": "new_session" },
        "retryPolicy": { "dispatchMaxAttempts": 1, "dispatchMaxAgeMs": 60_000 },
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_000_000_i64,
        "createdBy": "u_ts_owner"
    });
    let fp_deleted = compute_test_ts_definition_fingerprint(&deleted_def, "Deleted", None);
    let fp_missing = "e".repeat(64);
    let fp_bad_msg = "f".repeat(64);
    let deleted_row = json!({
        "scheduleId": "sched_ts_deleted",
        "title": "Deleted Schedule",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_del_1",
        "activeFrom": 1_700_000_000_000_i64,
        "trigger": { "kind": "manual" },
        "destination": { "kind": "new_session" },
        "agentConfigId": "codex",
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_000_000_i64,
        "definitionFingerprint": fp_deleted
    });

    let orphan_def = json!({
        "scheduleId": "sched_ts_orphan",
        "title": "Orphan Unpublished",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": true,
        "activationId": "act_orphan_1",
        "activeFrom": 1_700_000_000_000_i64,
        "trigger": { "kind": "manual" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": "codex" },
        "destination": { "kind": "new_session" },
        "retryPolicy": { "dispatchMaxAttempts": 1, "dispatchMaxAgeMs": 60_000 },
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_000_000_i64,
        "createdBy": "u_ts_owner"
    });

    let missing_doc_row = json!({
        "scheduleId": "sched_ts_missing_doc",
        "title": "Missing Doc Row",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_missing_1",
        "activeFrom": 1_700_000_000_000_i64,
        "trigger": { "kind": "manual" },
        "destination": { "kind": "new_session" },
        "agentConfigId": "codex",
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_000_000_i64,
        "definitionFingerprint": fp_missing
    });

    // `messageVersion: 1` without `message.payload` must fail TS validation (read returns None).
    let bad_msg_def = json!({
        "scheduleId": "sched_ts_bad_msg",
        "messageVersion": 1,
        "title": "Broken Scheduled Message",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_bad_msg_1",
        "activeFrom": 1_700_000_000_000_i64,
        "trigger": { "kind": "manual" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": "codex" },
        "destination": { "kind": "existing_session", "sessionId": "sess_existing_1" },
        "retryPolicy": { "dispatchMaxAttempts": 1, "dispatchMaxAgeMs": 60_000 },
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_000_000_i64,
        "createdBy": "u_ts_owner"
    });
    let bad_msg_row = json!({
        "scheduleId": "sched_ts_bad_msg",
        "title": "Broken Scheduled Message",
        "ownerId": "u_ts_owner",
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_bad_msg_1",
        "activeFrom": 1_700_000_000_000_i64,
        "trigger": { "kind": "manual" },
        "destination": { "kind": "existing_session", "sessionId": "sess_existing_1" },
        "agentConfigId": "codex",
        "createdAt": 1_700_000_000_000_i64,
        "updatedAt": 1_700_000_000_000_i64,
        "scheduledMessage": true,
        "definitionFingerprint": fp_bad_msg
    });

    let mut ts_flock = Flock::create(FormatConfig::v1(), "ts-peer".to_string()).unwrap();
    for (id, row) in [
        ("sched_ts_cron", &cron_row),
        ("sched_ts_msg", &msg_row),
        ("sched_ts_legacy", &legacy_row),
        ("sched_ts_deleted", &deleted_row),
        ("sched_ts_missing_doc", &missing_doc_row),
        ("sched_ts_bad_msg", &bad_msg_row),
    ] {
        ts_flock
            .put(vec![json!("schedule"), json!(id)], row.clone(), None)
            .unwrap();
    }
    ts_flock
        .put(
            vec![json!("tombstone"), json!("sched_ts_deleted")],
            json!({ "deletedAt": 1_700_000_999_000_i64, "actorId": "u_ts_owner" }),
            None,
        )
        .unwrap();
    let sr_bundle = serde_json::to_value(ts_flock.export_json(None, None, None)).unwrap();

    let cron_doc_b64 = build_ts_schedule_doc_update_b64(
        &cron_def,
        "Run TS cron audit",
        None,
        &[
            json!({ "id": "actv_1", "kind": "created", "actorId": "u_ts_owner", "createdAt": 1_700_000_000_000_i64 }),
            json!({ "id": "actv_2", "kind": "edited", "actorId": "u_ts_owner", "createdAt": 1_700_000_003_000_i64 }),
            json!({ "id": "actv_3", "kind": "paused", "actorId": "u_ts_owner", "createdAt": 1_700_000_005_000_i64 }),
        ],
    );
    let msg_doc_b64 = build_ts_schedule_doc_update_b64(
        &msg_def,
        "Line one\nLine two",
        Some(&msg_payload),
        &[
            json!({ "id": "actv_msg_1", "kind": "created", "actorId": "u_ts_owner", "createdAt": 1_700_000_000_000_i64 }),
        ],
    );
    let legacy_doc_b64 = build_ts_schedule_doc_update_b64(
        &legacy_def,
        "Legacy manual prompt",
        None,
        &[
            json!({ "id": "actv_leg_1", "kind": "created", "actorId": "u_ts_owner", "createdAt": 1_700_000_000_000_i64 }),
        ],
    );
    let deleted_doc_b64 = build_ts_schedule_doc_update_b64(&deleted_def, "Deleted", None, &[]);
    let orphan_doc_b64 = build_ts_schedule_doc_update_b64(&orphan_def, "Orphan", None, &[]);
    let bad_msg_doc_b64 = build_ts_schedule_doc_update_b64(&bad_msg_def, "fallback", None, &[]);

    {
        let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
        hub.import_room_delta(
            &ws,
            &sr_room,
            DataPlaneDelta::FlockJson { bundle: sr_bundle },
        )
        .unwrap();
        for (id, b64) in [
            ("sched_ts_cron", cron_doc_b64),
            ("sched_ts_msg", msg_doc_b64),
            ("sched_ts_legacy", legacy_doc_b64),
            ("sched_ts_deleted", deleted_doc_b64),
            ("sched_ts_orphan", orphan_doc_b64),
            ("sched_ts_bad_msg", bad_msg_doc_b64),
        ] {
            hub.import_room_delta(
                &ws,
                &DataPlaneRoom::Doc {
                    doc_id: format!("schedule-{id}"),
                },
                DataPlaneDelta::DocUpdate { data_base64: b64 },
            )
            .unwrap();
        }

        // Coexist with an existing Rust-written ScheduleRecord in the same workspace.
        let repo = EngineScheduleRepo::new(Arc::clone(&hub));
        repo.upsert_schedule(&ScheduleRecord {
            schedule_id: "sched_rust_existing".to_string(),
            workspace_id: ws.clone(),
            session_id: None,
            author_user_id: UserId("u_rust_owner".to_string()),
            machine_id: mid.clone(),
            title: "Rust Existing Disabled".to_string(),
            rule: json!({ "kind": "manual" }),
            prompt_text: "Rust prompt".to_string(),
            enabled: false,
            activation_id: "act_rust_1".to_string(),
            active_from: 1_000,
            misfire_policy: ScheduleMisfirePolicy::Skip,
            overlap_policy: ScheduleOverlapPolicy::Skip,
            destination: ScheduleDestination::OwnSession { epoch: 0 },
            retry_policy: ScheduleRetryPolicy::default(),
            adapter_id: "codex".to_string(),
            definition_fingerprint: "fp_rust_1".to_string(),
            content_revision: 1,
        })
        .unwrap();

        // Independent raw engine reader confirms both Flock index and LoroDoc definition exist.
        assert!(
            hub.flock_get_optional(&ws, &sr_room_key, &["schedule", "sched_ts_cron"])
                .unwrap()
                .is_some()
        );
        assert!(matches!(
            hub.engine().execute(ClientRequest::DocRead {
                namespace: ws.0.clone(),
                room: RoomKey::doc("schedule-sched_ts_cron"),
                path: WirePath(Default::default()),
            }),
            Ok(RpcResult::DocSnapshot { .. })
        ));
    }

    // Reopen from disk in a fresh LoroEngineHub instance (real persistence contract).
    let reopened = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
    let repo = EngineScheduleRepo::new(Arc::clone(&reopened));

    let tracked_rooms = [
        sr_room.clone(),
        DataPlaneRoom::Doc {
            doc_id: "schedule-sched_ts_cron".to_string(),
        },
        DataPlaneRoom::Doc {
            doc_id: "schedule-sched_ts_msg".to_string(),
        },
        DataPlaneRoom::Doc {
            doc_id: "schedule-sched_ts_legacy".to_string(),
        },
        DataPlaneRoom::Doc {
            doc_id: "schedule-sched_rust_existing".to_string(),
        },
    ];
    let before_versions: Vec<Option<String>> = tracked_rooms
        .iter()
        .map(|room| {
            reopened
                .export_room_delta(&ws, room, None)
                .unwrap()
                .server_version
        })
        .collect();

    let managed = repo.list_managed_schedules(&ws, 30, 0).unwrap();
    assert_eq!(managed.len(), 1);
    assert_eq!(managed[0].schedule_id, "sched_rust_existing");
    assert!(
        repo.get_managed_schedule(&ws, "sched_ts_cron")
            .unwrap()
            .is_none(),
        "the runner cannot recover a dispatch from a read-only projection"
    );
    let listed = repo.list_schedules(&ws, None, 30, 0).unwrap();
    let listed_ids: Vec<&str> = listed.iter().map(|s| s.schedule_id.as_str()).collect();
    assert_eq!(
        listed_ids,
        vec![
            "sched_rust_existing",
            "sched_ts_cron",
            "sched_ts_legacy",
            "sched_ts_msg",
        ],
        "must include both TS and Rust schedules once each, excluding tombstoned/orphan/missing-doc"
    );
    assert!(
        listed.iter().all(|s| !s.enabled),
        "disabled/import-fenced schedules must remain disabled"
    );

    // Public list pages read Flock index summaries only (matching TS list: includes summary-only rows).
    let all_pages = repo.list_schedule_page(&ws, None, 30, 0).unwrap();
    let all_page_ids: Vec<&str> = all_pages
        .schedules
        .iter()
        .map(|s| s.schedule_id.as_str())
        .collect();
    assert_eq!(
        all_page_ids,
        vec![
            "sched_rust_existing",
            "sched_ts_bad_msg",
            "sched_ts_cron",
            "sched_ts_legacy",
            "sched_ts_missing_doc",
            "sched_ts_msg",
        ],
        "summary list must match Flock registry without requiring Doc presence"
    );
    let first = repo.list_schedule_page(&ws, Some("ts "), 2, 0).unwrap();
    assert_eq!(first.matched, 3);
    assert_eq!(first.next_offset, Some(2));
    assert_eq!(first.schedules.len(), 2);
    assert_eq!(serde_json::to_value(&first.schedules[0]).unwrap(), cron_row);
    assert!(!first.schedules[1].enabled);
    let last = repo.list_schedule_page(&ws, Some("TS "), 2, 2).unwrap();
    assert_eq!(
        serde_json::to_value(last).unwrap(),
        json!({"matched": 3, "schedules": [msg_row]})
    );
    let local = repo.list_schedule_page(&ws, Some("Rust"), 10, 0).unwrap();
    assert_eq!(local.matched, 1);
    assert!(
        !serde_json::to_string(&local)
            .unwrap()
            .contains("Rust prompt")
    );
    assert_eq!(
        repo.list_schedule_page(&ws, Some("Line two"), 30, 0)
            .unwrap()
            .matched,
        0
    );

    let filtered_msg = repo.list_schedules(&ws, Some("Line two"), 30, 0).unwrap();
    assert_eq!(filtered_msg.len(), 1);
    assert_eq!(filtered_msg[0].schedule_id, "sched_ts_msg");

    let cron = repo
        .get_schedule(&ws, "sched_ts_cron")
        .unwrap()
        .expect("TS cron schedule must be found via get_schedule");
    assert!(!cron.enabled);
    assert_eq!(cron.author_user_id, UserId("u_ts_owner".to_string()));
    assert_eq!(cron.machine_id, mid);
    assert_eq!(cron.title, "TS Disabled Cron");
    assert_eq!(cron.prompt_text, "Run TS cron audit");
    assert_eq!(cron.adapter_id, "claude-code");
    assert_eq!(cron.misfire_policy, ScheduleMisfirePolicy::RunOnce);
    assert_eq!(cron.overlap_policy, ScheduleOverlapPolicy::QueueOne);
    assert_eq!(
        cron.destination,
        ScheduleDestination::OwnSession { epoch: 2 }
    );
    assert_eq!(cron.session_id, None);
    assert_eq!(cron.retry_policy.max_attempts, 5);
    assert_eq!(cron.retry_policy.dispatch_max_age_ms, 86_400_000);
    assert_eq!(cron.definition_fingerprint, fp_cron);
    assert_eq!(cron.content_revision, 2);

    let msg = repo
        .get_schedule(&ws, "sched_ts_msg")
        .unwrap()
        .expect("TS scheduled message must be found via get_schedule");
    assert!(!msg.enabled);
    assert_eq!(msg.prompt_text, "Line one\nLine two");
    assert_eq!(
        msg.destination,
        ScheduleDestination::ExistingSession {
            session_id: SessionId("sess_existing_1".to_string()),
        }
    );
    assert_eq!(
        msg.session_id,
        Some(SessionId("sess_existing_1".to_string()))
    );

    let legacy = repo
        .get_schedule(&ws, "sched_ts_legacy")
        .unwrap()
        .expect("TS legacy schedule without destination must be found");
    assert!(!legacy.enabled, "Flock index enabled=false gate must win");
    assert_eq!(legacy.destination, ScheduleDestination::NewSession);

    assert!(
        repo.get_schedule(&ws, "sched_ts_deleted")
            .unwrap()
            .is_none()
    );
    assert!(repo.get_schedule(&ws, "sched_ts_orphan").unwrap().is_none());
    assert!(
        repo.get_schedule(&ws, "sched_ts_missing_doc")
            .unwrap()
            .is_none()
    );
    assert!(
        repo.get_schedule(&ws, "sched_ts_bad_msg")
            .unwrap()
            .is_none()
    );

    let paged = repo.list_schedules(&ws, None, 2, 1).unwrap();
    let paged_ids: Vec<&str> = paged.iter().map(|s| s.schedule_id.as_str()).collect();
    assert_eq!(paged_ids, vec!["sched_ts_cron", "sched_ts_legacy"]);

    // Pausing an already-paused TS schedule must be a zero-write no-op.
    assert!(
        !repo
            .pause_schedule(
                &ws,
                None,
                &UserId("u_ts_owner".to_string()),
                "sched_ts_cron",
                "req_pause_noop",
            )
            .unwrap()
    );

    // Reading/listing/no-op-pausing must not mutate or synthesize any Flock or Doc room.
    for (room, prev_ver) in tracked_rooms.iter().zip(before_versions.iter()) {
        let delta = reopened
            .export_room_delta(&ws, room, prev_ver.as_deref())
            .unwrap();
        assert_eq!(delta.server_version, *prev_ver);
        assert!(
            delta.payload.is_none(),
            "read path must not rewrite room {room:?}"
        );
    }
    assert!(matches!(
        reopened.engine().execute(ClientRequest::DocRead {
            namespace: ws.0,
            room: RoomKey::doc("schedule-sched_ts_missing_doc"),
            path: WirePath(Default::default()),
        }),
        Err(RepoError::RoomNotFound(_))
    ));
    assert!(
        !data_dir.join("schedules.sqlite").exists(),
        "test must not create or trigger schedule execution ledger"
    );
}

#[test]
fn ts_pause_rejects_stale_or_syncing_doc_and_publishes_atomic_pause_across_restart() {
    use flock::{Flock, FormatConfig};
    use lody_ports::{
        DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, PortErrorKind, VirtualClock,
    };

    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let mid = MachineId("m_pause_1".to_string());
    let ws = WorkspaceId("ws_pause".to_string());
    let owner = UserId("u_owner".to_string());
    let other_user = UserId("u_other".to_string());
    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", ws.0),
    };
    let doc_room = DataPlaneRoom::Doc {
        doc_id: "schedule-sched_pause_1".to_string(),
    };

    let make_def = |enabled: bool, activation_id: &str, updated_at: i64| {
        json!({
            "scheduleId": "sched_pause_1",
            "title": "Pause Sync Schedule",
            "ownerId": owner.0,
            "machineId": mid.0,
            "enabled": enabled,
            "activationId": activation_id,
            "activeFrom": updated_at,
            "trigger": { "kind": "cron", "expression": "0 8 * * *", "timeZone": "UTC" },
            "misfirePolicy": { "kind": "skip" },
            "overlapPolicy": "skip",
            "agent": { "agentConfigId": "codex" },
            "destination": { "kind": "new_session" },
            "retryPolicy": { "dispatchMaxAttempts": 3, "dispatchMaxAgeMs": 3_600_000 },
            "createdAt": 1_700_000_000_000_i64,
            "updatedAt": updated_at,
            "createdBy": owner.0
        })
    };
    let make_row = |enabled: bool, activation_id: &str, updated_at: i64, fp: &str| {
        json!({
            "scheduleId": "sched_pause_1",
            "title": "Pause Sync Schedule",
            "ownerId": owner.0,
            "machineId": mid.0,
            "enabled": enabled,
            "activationId": activation_id,
            "activeFrom": updated_at,
            "trigger": { "kind": "cron", "expression": "0 8 * * *", "timeZone": "UTC" },
            "destination": { "kind": "new_session" },
            "agentConfigId": "codex",
            "createdAt": 1_700_000_000_000_i64,
            "updatedAt": updated_at,
            "elevatedPermissions": false,
            "definitionFingerprint": fp
        })
    };

    // State A: paused; State B: resumed on remote peer.
    let ts_doc = FakeTsScheduleDoc::new(101);
    let def_a = make_def(false, "act_A", 1_700_000_005_000_i64);
    let doc_a_b64 = ts_doc.apply_state(
        &def_a,
        "Run pause check",
        &[
            json!({ "id": "actv_create", "kind": "created", "actorId": owner.0, "createdAt": 1_700_000_000_000_i64 }),
            json!({ "id": "actv_pause_a", "kind": "paused", "actorId": owner.0, "createdAt": 1_700_000_005_000_i64 }),
        ],
    );
    let def_b = make_def(true, "act_B", 1_700_000_010_000_i64);
    let fp_b = compute_test_ts_definition_fingerprint(&def_b, "Run pause check", None);
    let row_b = make_row(true, "act_B", 1_700_000_010_000_i64, &fp_b);
    let doc_b_b64 = ts_doc.apply_state(
        &def_b,
        "Run pause check",
        &[
            json!({ "id": "actv_resume_b", "kind": "resumed", "actorId": owner.0, "createdAt": 1_700_000_010_000_i64 }),
        ],
    );

    // Syncing-only summary row without Doc room.
    let def_sync = json!({
        "scheduleId": "sched_syncing_1",
        "title": "Summary Only Schedule",
        "ownerId": owner.0,
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_sync_1",
        "activeFrom": 1_700_000_020_000_i64,
        "trigger": { "kind": "manual" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": "codex" },
        "destination": { "kind": "new_session" },
        "retryPolicy": { "dispatchMaxAttempts": 1, "dispatchMaxAgeMs": 60_000 },
        "createdAt": 1_700_000_020_000_i64,
        "updatedAt": 1_700_000_020_000_i64,
        "createdBy": owner.0
    });
    let fp_sync = compute_test_ts_definition_fingerprint(&def_sync, "Pending sync", None);
    let row_sync = json!({
        "scheduleId": "sched_syncing_1",
        "title": "Summary Only Schedule",
        "ownerId": owner.0,
        "machineId": mid.0,
        "enabled": false,
        "activationId": "act_sync_1",
        "activeFrom": 1_700_000_020_000_i64,
        "trigger": { "kind": "manual" },
        "destination": { "kind": "new_session" },
        "agentConfigId": "codex",
        "definitionFingerprint": fp_sync
    });

    let mut ts_flock = Flock::create(FormatConfig::v1(), "ts-peer".to_string()).unwrap();
    let mut export_sr_bundle = |row_for_pause: &Value| {
        ts_flock
            .put(
                vec![json!("schedule"), json!("sched_pause_1")],
                row_for_pause.clone(),
                None,
            )
            .unwrap();
        ts_flock
            .put(
                vec![json!("schedule"), json!("sched_syncing_1")],
                row_sync.clone(),
                None,
            )
            .unwrap();
        serde_json::to_value(ts_flock.export_json(None, None, None)).unwrap()
    };

    // 1) Sync B summary FIRST while Doc STILL holds old paused A.
    {
        let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
        hub.import_room_delta(
            &ws,
            &sr_room,
            DataPlaneDelta::FlockJson {
                bundle: export_sr_bundle(&row_b),
            },
        )
        .unwrap();
        hub.import_room_delta(
            &ws,
            &doc_room,
            DataPlaneDelta::DocUpdate {
                data_base64: doc_a_b64,
            },
        )
        .unwrap();
    }

    // Reopen and verify stale-doc pause MUST reject with Conflict (never Ok(false)).
    {
        let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
        let clock = Arc::new(VirtualClock::new(1_700_000_050_000));
        let repo = EngineScheduleRepo::new(Arc::clone(&hub)).with_clock(clock);

        let page = repo
            .list_schedule_page(&ws, Some("Pause Sync"), 10, 0)
            .unwrap();
        assert_eq!(page.matched, 1);
        assert!(page.schedules[0].enabled);
        assert_eq!(page.schedules[0].activation_id, "act_B");
        assert_eq!(page.schedules[0].definition_fingerprint, fp_b);
        assert!(repo.get_schedule(&ws, "sched_pause_1").unwrap().is_none());

        let stale_err = repo
            .pause_schedule(&ws, None, &owner, "sched_pause_1", "req_pause_1")
            .unwrap_err();
        assert_eq!(stale_err.kind, PortErrorKind::Conflict);

        // Summary-only row without Doc must fail with Unavailable (syncing), never Ok(false).
        let syncing_err = repo
            .pause_schedule(&ws, None, &owner, "sched_syncing_1", "req_pause_sync")
            .unwrap_err();
        assert_eq!(syncing_err.kind, PortErrorKind::Unavailable);

        // Authoritative summary B stays enabled.
        let after_page = repo
            .list_schedule_page(&ws, Some("Pause Sync"), 10, 0)
            .unwrap();
        assert!(after_page.schedules[0].enabled);
        assert_eq!(after_page.schedules[0].definition_fingerprint, fp_b);

        // Now B Doc arrives late -> list/show consistently report B enabled.
        hub.import_room_delta(
            &ws,
            &doc_room,
            DataPlaneDelta::DocUpdate {
                data_base64: doc_b_b64,
            },
        )
        .unwrap();
        let show_b = repo
            .get_schedule(&ws, "sched_pause_1")
            .unwrap()
            .expect("B must be visible once summary and doc agree");
        assert!(show_b.enabled);
        assert_eq!(show_b.activation_id, "act_B");
        assert_eq!(show_b.definition_fingerprint, fp_b);
        assert!(
            repo.get_managed_schedule(&ws, "sched_pause_1")
                .unwrap()
                .is_none()
        );

        // Ownership guard.
        let forbidden = repo
            .pause_schedule(&ws, None, &other_user, "sched_pause_1", "req_pause_1")
            .unwrap_err();
        assert_eq!(forbidden.kind, PortErrorKind::Forbidden);

        // Owner pauses consistently -> returns Ok(true), publishes new paused Doc + Flock.
        let session_a = SessionId("sess_mcp_a".to_string());
        assert!(
            repo.pause_schedule(
                &ws,
                Some(&session_a),
                &owner,
                "sched_pause_1",
                "req_pause_1",
            )
            .unwrap()
        );

        let paused_show = repo.get_schedule(&ws, "sched_pause_1").unwrap().unwrap();
        assert!(!paused_show.enabled);
        assert_eq!(paused_show.activation_id, "req_pause_1");
        assert_ne!(paused_show.definition_fingerprint, fp_b);
        let paused_page = repo
            .list_schedule_page(&ws, Some("Pause Sync"), 10, 0)
            .unwrap();
        assert!(!paused_page.schedules[0].enabled);
        assert_eq!(paused_page.schedules[0].activation_id, "req_pause_1");
        assert_eq!(
            paused_page.schedules[0].definition_fingerprint,
            paused_show.definition_fingerprint
        );

        // Compute TS fingerprint on paused definition (note: activeFrom kept from B!).
        let expected_paused_def = make_def(false, "req_pause_1", 1_700_000_050_000_i64);
        let mut expected_def_map = expected_paused_def.as_object().unwrap().clone();
        expected_def_map.insert("activeFrom".to_string(), json!(1_700_000_010_000_i64));
        let expected_fp = compute_test_ts_definition_fingerprint(
            &Value::Object(expected_def_map),
            "Run pause check",
            None,
        );
        assert_eq!(paused_show.definition_fingerprint, expected_fp);
    }

    // Reopen from disk: pause MUST remain disabled and consistent; idempotent retry -> Ok(false).
    let reopened = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
    let repo = EngineScheduleRepo::new(Arc::clone(&reopened));
    let persisted_show = repo.get_schedule(&ws, "sched_pause_1").unwrap().unwrap();
    assert!(!persisted_show.enabled);
    assert_eq!(persisted_show.activation_id, "req_pause_1");
    let persisted_page = repo
        .list_schedule_page(&ws, Some("Pause Sync"), 10, 0)
        .unwrap();
    assert!(!persisted_page.schedules[0].enabled);
    assert_eq!(
        persisted_page.schedules[0].definition_fingerprint,
        persisted_show.definition_fingerprint
    );

    let session_a = SessionId("sess_mcp_a".to_string());
    let session_b = SessionId("sess_mcp_b".to_string());
    assert!(
        !repo
            .pause_schedule(
                &ws,
                Some(&session_a),
                &owner,
                "sched_pause_1",
                "req_pause_1",
            )
            .unwrap()
    );
    assert_eq!(
        repo.pause_schedule(
            &ws,
            Some(&session_b),
            &owner,
            "sched_pause_1",
            "req_pause_1",
        )
        .unwrap_err()
        .kind,
        PortErrorKind::Conflict
    );

    // Remote resume C (after Rust pause synced to TS peer): replaying old `req_pause_1` MUST fail with Conflict, never undo C.
    if let Some(DataPlaneDelta::DocUpdate { data_base64 }) = reopened
        .export_room_delta(&ws, &doc_room, None)
        .unwrap()
        .payload
    {
        ts_doc.import_base64(&data_base64);
    }
    let def_c = make_def(true, "act_C", 1_700_000_090_000_i64);
    let fp_c = compute_test_ts_definition_fingerprint(&def_c, "Run pause check", None);
    let row_c = make_row(true, "act_C", 1_700_000_090_000_i64, &fp_c);
    let doc_c_b64 = ts_doc.apply_state(
        &def_c,
        "Run pause check",
        &[
            json!({ "id": "actv_resume_c", "kind": "resumed", "actorId": owner.0, "createdAt": 1_700_000_090_000_i64 }),
        ],
    );
    reopened
        .import_room_delta(
            &ws,
            &doc_room,
            DataPlaneDelta::DocUpdate {
                data_base64: doc_c_b64,
            },
        )
        .unwrap();
    reopened
        .import_room_delta(
            &ws,
            &sr_room,
            DataPlaneDelta::FlockJson {
                bundle: export_sr_bundle(&row_c),
            },
        )
        .unwrap();
    let replay_after_resume = repo
        .pause_schedule(
            &ws,
            Some(&session_a),
            &owner,
            "sched_pause_1",
            "req_pause_1",
        )
        .unwrap_err();
    assert_eq!(replay_after_resume.kind, PortErrorKind::Conflict);
    assert!(
        repo.get_schedule(&ws, "sched_pause_1")
            .unwrap()
            .unwrap()
            .enabled
    );
    assert!(
        !data_dir.join("schedules.sqlite").exists(),
        "test must not create or trigger schedule execution ledger"
    );
}

#[test]
fn ts_partial_sync_separates_summary_list_show_definition_and_managed_execution() {
    use flock::{Flock, FormatConfig};
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, PortErrorKind};
    use loro_repo_engine::RoomKey;

    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let mid = MachineId("m_split_1".to_string());
    let ws = WorkspaceId("ws_split".to_string());
    let owner = UserId("u_split_owner".to_string());
    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", ws.0),
    };
    let doc_room_ab = DataPlaneRoom::Doc {
        doc_id: "schedule-sched_split_ab".to_string(),
    };
    let doc_room_c = DataPlaneRoom::Doc {
        doc_id: "schedule-sched_summary_c".to_string(),
    };

    let make_once_parts = |id: &str, title: &str, at: &str, act: &str, updated_at: i64| {
        let def = json!({
            "scheduleId": id,
            "title": title,
            "ownerId": owner.0,
            "machineId": mid.0,
            "enabled": true,
            "activationId": act,
            "activeFrom": updated_at,
            "trigger": { "kind": "once", "at": at },
            "misfirePolicy": { "kind": "skip" },
            "overlapPolicy": "skip",
            "agent": { "agentConfigId": "codex" },
            "destination": { "kind": "new_session" },
            "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 3_600_000 },
            "createdAt": 1_700_000_000_000_i64,
            "updatedAt": updated_at,
            "createdBy": owner.0
        });
        let fp = compute_test_ts_definition_fingerprint(&def, title, None);
        let row = json!({
            "scheduleId": id,
            "title": title,
            "ownerId": owner.0,
            "machineId": mid.0,
            "enabled": true,
            "activationId": act,
            "activeFrom": updated_at,
            "trigger": { "kind": "once", "at": at },
            "destination": { "kind": "new_session" },
            "agentConfigId": "codex",
            "createdAt": 1_700_000_000_000_i64,
            "updatedAt": updated_at,
            "elevatedPermissions": false,
            "definitionFingerprint": fp
        });
        (def, row, fp)
    };

    let (def_a, row_a, fp_a) = make_once_parts(
        "sched_split_ab",
        "TEST-A",
        "2099-01-07T09:00:00.000Z",
        "act_A",
        1_700_000_001_000_i64,
    );
    let (def_b, row_b, fp_b) = make_once_parts(
        "sched_split_ab",
        "TEST-B",
        "2099-01-04T09:00:00.000Z",
        "act_B",
        1_700_000_002_000_i64,
    );
    let (def_c, row_c, fp_c) = make_once_parts(
        "sched_summary_c",
        "TEST-C",
        "2099-01-10T09:00:00.000Z",
        "act_C",
        1_700_000_003_000_i64,
    );
    let ts_doc_ab = FakeTsScheduleDoc::new(201);
    let doc_a = ts_doc_ab.apply_state(&def_a, "TEST-A", &[]);
    let doc_b = ts_doc_ab.apply_state(&def_b, "TEST-B", &[]);
    let ts_doc_c = FakeTsScheduleDoc::new(202);
    let doc_c = ts_doc_c.apply_state(&def_c, "TEST-C", &[]);

    let mut ts_flock = Flock::create(FormatConfig::v1(), "ts-peer".to_string()).unwrap();
    let mut export_two = |ab_row: &Value, c_row: &Value| {
        ts_flock
            .put(
                vec![json!("schedule"), json!("sched_split_ab")],
                ab_row.clone(),
                None,
            )
            .unwrap();
        ts_flock
            .put(
                vec![json!("schedule"), json!("sched_summary_c")],
                c_row.clone(),
                None,
            )
            .unwrap();
        serde_json::to_value(ts_flock.export_json(None, None, None)).unwrap()
    };

    let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
    let repo = EngineScheduleRepo::new(Arc::clone(&hub));

    // Initial A published (both summary + doc), plus C summary-only (no doc yet).
    hub.import_room_delta(
        &ws,
        &sr_room,
        DataPlaneDelta::FlockJson {
            bundle: export_two(&row_a, &row_c),
        },
    )
    .unwrap();
    hub.import_room_delta(
        &ws,
        &doc_room_ab,
        DataPlaneDelta::DocUpdate { data_base64: doc_a },
    )
    .unwrap();

    // Now B Doc arrives WITHOUT B summary; Flock still holds A!
    hub.import_room_delta(
        &ws,
        &doc_room_ab,
        DataPlaneDelta::DocUpdate { data_base64: doc_b },
    )
    .unwrap();

    // Summary list preserves published A and lists summary-only C (matching TS list).
    let list = repo.list_schedule_page(&ws, None, 20, 0).unwrap();
    assert_eq!(list.matched, 2);
    assert_eq!(list.schedules[0].schedule_id, "sched_split_ab");
    assert_eq!(list.schedules[0].title, "TEST-A");
    assert_eq!(list.schedules[0].activation_id, "act_A");
    assert_eq!(
        list.schedules[0].trigger,
        json!({ "kind": "once", "at": "2099-01-07T09:00:00.000Z" })
    );
    assert_eq!(list.schedules[0].definition_fingerprint, fp_a);
    assert_eq!(list.schedules[1].schedule_id, "sched_summary_c");
    assert_eq!(list.schedules[1].title, "TEST-C");
    assert_eq!(list.schedules[1].definition_fingerprint, fp_c);

    // Full definition & executability must reject mixed B doc + A index AND summary-only C!
    assert!(
        repo.get_schedule(&ws, "sched_split_ab").unwrap().is_none(),
        "show must not return TEST-B paired with A fingerprint"
    );
    assert!(
        repo.get_schedule(&ws, "sched_summary_c").unwrap().is_none(),
        "show must return None until C Doc arrives"
    );
    assert!(repo.list_schedules(&ws, None, 20, 0).unwrap().is_empty());
    assert!(repo.list_managed_schedules(&ws, 20, 0).unwrap().is_empty());
    assert_eq!(
        repo.pause_schedule(&ws, None, &owner, "sched_split_ab", "req_split")
            .unwrap_err()
            .kind,
        PortErrorKind::Conflict
    );

    // Deliver B summary and C doc -> both become consistently inspectable, still non-executable as TS.
    hub.import_room_delta(
        &ws,
        &sr_room,
        DataPlaneDelta::FlockJson {
            bundle: export_two(&row_b, &row_c),
        },
    )
    .unwrap();
    hub.import_room_delta(
        &ws,
        &doc_room_c,
        DataPlaneDelta::DocUpdate { data_base64: doc_c },
    )
    .unwrap();
    drop(hub);

    let reopened = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
    let repo = EngineScheduleRepo::new(Arc::clone(&reopened));
    let show_b = repo.get_schedule(&ws, "sched_split_ab").unwrap().unwrap();
    assert_eq!(show_b.title, "TEST-B");
    assert_eq!(show_b.activation_id, "act_B");
    assert_eq!(
        show_b.rule,
        json!({ "kind": "once", "at": "2099-01-04T09:00:00.000Z" })
    );
    assert_eq!(show_b.definition_fingerprint, fp_b);
    let show_c = repo.get_schedule(&ws, "sched_summary_c").unwrap().unwrap();
    assert_eq!(show_c.title, "TEST-C");
    assert_eq!(show_c.definition_fingerprint, fp_c);
    assert!(
        repo.list_managed_schedules(&ws, 20, 0).unwrap().is_empty(),
        "TS schedules remain non-executable by Rust runner"
    );

    // Rust-managed coexistence + importFence execution guard + pause.
    let rust_rec = ScheduleRecord {
        schedule_id: "sched_rust_fenced".to_string(),
        workspace_id: ws.clone(),
        session_id: None,
        author_user_id: owner.clone(),
        machine_id: mid.clone(),
        title: "Rust Fenced Schedule".to_string(),
        rule: json!({ "kind": "manual" }),
        prompt_text: "Rust fenced prompt".to_string(),
        enabled: true,
        activation_id: "act_rust_fenced".to_string(),
        active_from: 1_000,
        misfire_policy: ScheduleMisfirePolicy::Skip,
        overlap_policy: ScheduleOverlapPolicy::Skip,
        destination: ScheduleDestination::NewSession,
        retry_policy: ScheduleRetryPolicy::default(),
        adapter_id: "codex".to_string(),
        definition_fingerprint: "fp_rust_fenced".to_string(),
        content_revision: 1,
    };
    repo.upsert_schedule(&rust_rec).unwrap();
    reopened
        .flock_put(
            &ws,
            &RoomKey::meta(),
            &["m", "schedule-sched_rust_fenced", "importFence"],
            &json!({ "workspaceId": ws.0, "activationId": "act_rust_fenced" }),
        )
        .unwrap();
    let fenced_managed = repo
        .get_managed_schedule(&ws, "sched_rust_fenced")
        .unwrap()
        .unwrap();
    assert!(!fenced_managed.enabled, "importFence must gate execution");
    assert!(
        repo.pause_schedule(&ws, None, &owner, "sched_rust_fenced", "req_rust_pause")
            .unwrap()
    );
    assert!(
        !repo
            .pause_schedule(&ws, None, &owner, "sched_rust_fenced", "req_rust_pause_2")
            .unwrap()
    );
    assert!(
        !repo
            .get_schedule(&ws, "sched_rust_fenced")
            .unwrap()
            .unwrap()
            .enabled
    );
    assert!(
        !data_dir.join("schedules.sqlite").exists(),
        "test must not create or trigger schedule execution ledger"
    );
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
    let env = &l["preparing"][0]["config"]["env"];
    assert_eq!(env["DEEPSEEK_BASE_URL"]["value"], "https://example.org/v1");
    for k in ["PRIVATE_BASE_URL", "API_KEY"] {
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
