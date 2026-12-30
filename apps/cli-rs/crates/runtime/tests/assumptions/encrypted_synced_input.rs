//! Input that reaches the machine through a synced document waits for confirmed access
//! (`specs/e2ee/execution-freshness-outage.md`).

use super::*;
use crate::e2ee_sorbet::build_signed_machine_sharing_version;
use lody_core::e2ee::ledger_authority::LatestReadOutcome;
use lody_core::{IntentKind, MachineSharingReadHeadReply, MachineSharingScope};
use lody_ports::VirtualClock;

const PHONE_MEMBERSHIP: [u8; 16] = [0xB2; 16];
const FIFTEEN_MINUTES_MS: u64 = 15 * 60_000;

fn phone_keys() -> DeviceKeys {
    derive_keys(0x0C)
}

/// The phone's member may use this machine because its owner shares it with the team.
fn share_machine(trust: &lody_runtime::InMemoryE2eeWorkspaceTrust, ws: &WorkspaceId) {
    use lody_runtime::E2eeWorkspaceTrustPort as _;
    let state = trust.workspace_trust(ws).unwrap().unwrap();
    let scope = MachineSharingScope {
        workspace_id: ws.clone(),
        genesis_hash: hex::encode(state.genesis),
        machine_id: MachineId("m_rec".into()),
        owner_membership_id: state.owner_membership_id,
        generation: state.generation,
    };
    let (head, version) =
        build_signed_machine_sharing_version(&machine_keys(), &scope, 1, None, true, Vec::new());
    trust.insert_epoch_key(ws.clone(), 1, zeroize::Zeroizing::new([0x42; 32]));
    trust
        .set_machine_sharing_head(
            &scope,
            MachineSharingReadHeadReply::Active {
                scope: scope.clone(),
                revision: 1,
                digest: head.digest.unwrap(),
                inline_version: Some(Box::new(version)),
            },
        )
        .unwrap();
}

struct Fixture {
    _temp: tempfile::TempDir,
    clock: Arc<VirtualClock>,
    trust: Arc<lody_runtime::InMemoryE2eeWorkspaceTrust>,
    hub: Arc<lody_engine::LoroEngineHub>,
    acp: Arc<RecordingAcpState>,
    runtime: DaemonRuntime,
    ws: WorkspaceId,
}

impl Fixture {
    /// The machine and the phone belong to different members. No ledger has been read yet.
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let ws = WorkspaceId("ws_synced_enc".into());
        let hub =
            lody_engine::LoroEngineHub::open_dir(temp.path(), MachineId("m_rec".into())).unwrap();
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:mf:m_rec", ws.0),
            },
            &[(
                &["agentConfig", "test"],
                &json!({
                    "id": "test", "machineId": "m_rec", "cliType": "builtin",
                    "agentType": "ok", "name": "test", "env": {}
                }),
            )],
        )
        .unwrap();
        let clock = Arc::new(VirtualClock::default());
        let trust = encrypted_trust(&ws, Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>);
        trust.upsert_device(
            ws.clone(),
            ledger_device(&phone_keys(), PHONE_MEMBERSHIP, false),
        );
        share_machine(&trust, &ws);
        let acp = Arc::new(RecordingAcpState::default());
        let (runtime, _, _) = build_recording_runtime(
            Arc::clone(&acp),
            Arc::new(MemoryHistory::default()),
            vec![ws.clone()],
            Duration::from_secs(60),
        );
        let runtime = runtime
            .with_e2ee_trust(Arc::clone(&trust) as Arc<dyn lody_runtime::E2eeWorkspaceTrustPort>)
            .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
        runtime.set_offered_message_wait(Duration::ZERO);
        Self {
            _temp: temp,
            clock,
            trust,
            hub,
            acp,
            runtime,
            ws,
        }
    }

    fn sync_turn(&self, sid: &str, turn_id: &str, signer: &DeviceKeys) {
        self.write_row(sid, turn_id, signer, "pending", None);
        self.sync_session(sid, turn_id);
    }

    fn write_row(
        &self,
        sid: &str,
        turn_id: &str,
        signer: &DeviceKeys,
        status: &str,
        derived_from: Option<Value>,
    ) {
        let mut row = json!({
            "id": turn_id, "role": "user", "userId": "u_host", "status": status,
            "timestamp": "2026-01-01T00:00:00.000Z",
            "items": [{ "type": "text", "text": "run" }],
            "inputConfig": { "prompt": "run", "agentConfigId": "test" },
            "e2eeIntent": self.turn_intent(sid, turn_id, signer, derived_from.as_ref()),
        });
        if let Some(derived_from) = derived_from {
            row["derivedFrom"] = derived_from;
        }
        self.hub
            .roost_upsert_raw_entry(&self.ws, sid, &row)
            .unwrap();
    }

    fn turn_intent(
        &self,
        sid: &str,
        turn_id: &str,
        signer: &DeviceKeys,
        derived_from: Option<&Value>,
    ) -> String {
        let kind = if signer.device_id == machine_keys().device_id {
            IntentKind::MachineDerived
        } else {
            IntentKind::MemberMessage
        };
        let input = json!({ "prompt": "run", "agentConfigId": "test" });
        let content = lody_core::turn_execution_content(&input, derived_from, None).unwrap();
        signed_intent(kind, &self.ws, "m_rec", sid, turn_id, &content, signer)
    }

    fn revoke_phone(&self) {
        let mut phone = ledger_device(&phone_keys(), PHONE_MEMBERSHIP, false);
        phone.revoked = true;
        self.trust.upsert_device(self.ws.clone(), phone);
    }

    /// Offers a turn by RPC, as the gateway does once it admitted the phone.
    fn offer_turn(&self, sid: &str, turn_id: &str) {
        use lody_app::ApplicationService as _;
        self.sync_session(sid, "");
        let phone = VerifiedPrincipal::EncryptedMember {
            profile_id: lody_ports::ProfileId::local_default(),
            account_id: UserId("u-178".into()),
            execution_user_id: UserId("u-178".into()),
            device_pubkey_hex: hex::encode(phone_keys().device_id),
        };
        let turn = lody_ports::LoroPendingUserTurn {
            turn_id: turn_id.into(),
            user_id: Some("u-178".into()),
            prompt: "run".into(),
            input_blocks: Vec::new(),
            mcp_server_ids: Vec::new(),
            agent_config_id: Some("test".into()),
            cli_type: None,
            agent_type: None,
            mode_id: None,
            model_id: None,
            config_option_values: BTreeMap::new(),
            status: "pending".into(),
        };
        let disposition = self
            .runtime
            .dispatch_session_turn(&phone, &self.ws, &SessionId(sid.into()), turn)
            .unwrap();
        assert_eq!(disposition, "accepted");
    }

    fn sync_session(&self, sid: &str, latest_user_message: &str) {
        let room = format!("session-{sid}");
        self.hub
            .flock_put_batch(
                &self.ws,
                &DataPlaneRoom::Meta,
                &[
                    (&["e", room.as_str()], &json!(true)),
                    (
                        &["m", room.as_str()],
                        &json!({
                            "machineId": "m_rec", "cliType": "builtin", "agentType": "ok",
                            "agentConfigId": "test", "historyBackend": "roost",
                            "latestUserMsgId": latest_user_message,
                        }),
                    ),
                ],
            )
            .unwrap();
        self.notify(sid);
    }

    fn notify(&self, sid: &str) {
        self.runtime.notify_data_plane_room_changed(
            &self.ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{sid}"),
            },
        );
    }

    fn row(&self, sid: &str, id: &str) -> Value {
        self.hub
            .roost_read_raw_entries(&self.ws, sid)
            .unwrap()
            .into_iter()
            .rev()
            .find(|row| row["id"] == id)
            .unwrap_or(Value::Null)
    }

    fn reads(&self) -> u64 {
        use lody_runtime::E2eeWorkspaceTrustPort as _;
        self.trust
            .ledger_authority()
            .unwrap()
            .finished_reads(&self.ws, TEST_GENESIS)
    }

    async fn until(&self, what: &str, done: impl Fn(&Self) -> bool) {
        tokio::time::timeout(Duration::from_secs(5), async {
            while !done(self) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timed out: {what}"));
    }

    fn launches(&self) -> usize {
        self.acp.launch_specs.lock().unwrap().len()
    }

    /// Reads the ledger once, lets 15 minutes pass and starts an outage.
    async fn outlast_other_members(&self) {
        self.sync_turn("s_first", "t_first", &machine_keys());
        self.until("the machine's own turn runs", |fx| fx.launches() == 1)
            .await;
        self.clock.advance_ms(FIFTEEN_MINUTES_MS);
        self.trust
            .set_latest_read_outcome(LatestReadOutcome::Unanswered);
    }

    /// The session asks the gate twice and starts nothing, then runs once access is confirmed.
    async fn waits_then_runs(&self, sid: &str, before: u64) {
        self.until("the gate was asked", |fx| fx.reads() > before)
            .await;
        // A second question to the gate proves the first ended without starting the turn.
        self.clock.advance_ms(60_000);
        let asked = self.reads();
        self.notify(sid);
        self.until("the gate was asked again", |fx| fx.reads() > asked)
            .await;
        assert_eq!(self.launches(), 1);

        self.clock.advance_ms(60_000);
        self.trust
            .set_latest_read_outcome(LatestReadOutcome::Confirmed);
        self.notify(sid);
        self.until("the confirmed turn runs", |fx| fx.launches() == 2)
            .await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_synced_turn_waits_until_access_is_confirmed_and_then_runs() {
    let fx = Fixture::new();
    fx.trust
        .set_latest_read_outcome(LatestReadOutcome::Unanswered);
    fx.sync_turn("s_wait", "t_wait", &machine_keys());
    fx.until("the gate was asked", |fx| fx.reads() > 0).await;
    // A second pass that asks again proves the first one ended without starting the turn.
    let asked = fx.reads();
    fx.notify("s_wait");
    fx.until("the gate was asked again", |fx| fx.reads() > asked)
        .await;
    assert_eq!(fx.launches(), 0);
    assert_eq!(fx.row("s_wait", "t_wait")["status"], "pending");

    fx.trust
        .set_latest_read_outcome(LatestReadOutcome::Confirmed);
    fx.notify("s_wait");
    fx.until("the confirmed turn runs", |fx| fx.launches() == 1)
        .await;
    fx.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_synced_turn_from_a_revoked_device_fails_and_does_not_run() {
    let fx = Fixture::new();
    fx.revoke_phone();
    fx.sync_turn("s_revoked", "t_revoked", &phone_keys());
    fx.until("the turn failed", |fx| {
        fx.row("s_revoked", "t_revoked")["status"] == "failed"
    })
    .await;
    assert!(
        fx.row("s_revoked", "e2ee-turn-auth-refused-t_revoked")
            .to_string()
            .contains("e2ee_sender_not_authorized"),
        "the conversation says why"
    );
    assert_eq!(fx.launches(), 0);
    fx.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn owner_continues_the_departed_members_session_but_the_member_cannot_send() {
    let fx = Fixture::new();
    let sid = "s_team";
    let owner = derive_keys(0x0D);
    fx.trust.upsert_device(
        fx.ws.clone(),
        ledger_device(&owner, TEST_OWNER_MEMBERSHIP, true),
    );
    fx.write_row(sid, "prior", &phone_keys(), "handled", None);
    fx.revoke_phone();
    fx.write_row(sid, "followup", &owner, "pending", None);
    let prompt = fx.acp.prompt_notify.subscribe_next();
    fx.hub.flock_put_batch(&fx.ws, &DataPlaneRoom::Meta, &[
        (&["e", "session-s_team"], &json!(true)),
        (&["m", "session-s_team"], &json!({
            "machineId": "m_rec", "userId": "u-178", "cliType": "builtin", "agentType": "ok",
            "agentConfigId": "test", "historyBackend": "roost", "latestUserMsgId": "followup",
        })),
    ]).unwrap();
    fx.notify(sid);
    let sink = wait_for_acp_sink(&fx.acp).await;
    tokio::time::timeout(Duration::from_secs(5), prompt)
        .await
        .unwrap();
    sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "echo-owner".into(),
    });
    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".into(),
    });
    fx.until("owner's reply is durable", |fx| {
        fx.row(sid, "followup")["status"] == "handled"
            && fx.row(sid, "assistant-followup")["finished"] == true
    })
    .await;
    assert!(
        fx.row(sid, "assistant-followup")["items"]
            .to_string()
            .contains("echo-owner")
    );
    assert_eq!(fx.row(sid, "prior")["status"], "handled");

    fx.write_row(sid, "late", &phone_keys(), "pending", None);
    fx.hub
        .flock_put_batch(
            &fx.ws,
            &DataPlaneRoom::Meta,
            &[(&["m", "session-s_team", "latestUserMsgId"], &json!("late"))],
        )
        .unwrap();
    fx.notify(sid);
    fx.until("the former member is refused", |fx| {
        fx.row(sid, "late")["status"] == "failed"
    })
    .await;
    assert_eq!(fx.acp.prompt_blocks.lock().unwrap().len(), 1);
    fx.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_running_turn_goes_on_after_the_limit_but_a_synced_answer_must_be_confirmed() {
    let fx = Fixture::new();
    // The turn itself is confirmed and runs under the other member's 15 minutes.
    let prompt = fx.acp.prompt_notify.subscribe_next();
    fx.sync_turn("s_perm", "t_perm", &phone_keys());
    let sink = wait_for_acp_sink(&fx.acp).await;
    tokio::time::timeout(Duration::from_secs(5), prompt)
        .await
        .unwrap();

    // The other member's 15 minutes pass while the agent asks a question.
    fx.clock.advance_ms(FIFTEEN_MINUTES_MS);
    fx.trust
        .set_latest_read_outcome(LatestReadOutcome::Unanswered);
    let options = json!([{"optionId":"allow", "kind":"allow_once", "name":"Allow"}]);
    sink.on_acp_event(AcpInboundEvent::PermissionRequest {
        request_id: "ask".into(),
        tool_call_id: "ask".into(),
        title: "Apply?".into(),
        kind: None,
        options: options.as_array().unwrap().clone(),
        meta: None,
    });
    let asked = |fx: &Fixture| {
        fx.row("s_perm", "assistant-t_perm")
            .to_string()
            .contains("\"requestId\":\"ask\"")
    };
    fx.until("the question is visible", asked).await;
    let mut row = fx.row("s_perm", "assistant-t_perm");
    let answered = row["items"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|item| item["toolCallId"] == "ask")
        .unwrap();
    let mut outcome = json!({ "outcome": "selected", "optionId": "allow" });
    let prompt = lody_core::permission_prompt_binding(answered).unwrap();
    let content = lody_core::permission_response_content(&outcome, &prompt).unwrap();
    outcome["e2eeIntent"] = json!(signed_intent(
        IntentKind::PermissionResponse,
        &fx.ws,
        "m_rec",
        "s_perm",
        "ask",
        &content,
        &phone_keys(),
    ));
    answered["permissionRequest"]["outcome"] = outcome;
    fx.hub
        .roost_upsert_raw_entry(&fx.ws, "s_perm", &row)
        .unwrap();

    let replies = |fx: &Fixture| {
        let actions = fx.acp.actions.lock().unwrap();
        actions
            .iter()
            .filter(|action| action.starts_with("reply_permission:ask"))
            .count()
    };
    // As above, the second question to the gate proves the first left the answer alone.
    for _ in 0..2 {
        let reads = fx.reads();
        fx.notify("s_perm");
        fx.until("the gate was asked", |fx| fx.reads() > reads)
            .await;
        fx.clock.advance_ms(60_000);
    }
    assert_eq!(replies(&fx), 0);

    fx.trust
        .set_latest_read_outcome(LatestReadOutcome::Confirmed);
    let reply = fx.acp.reply_notify.subscribe_next();
    fx.notify("s_perm");
    tokio::time::timeout(Duration::from_secs(5), reply)
        .await
        .expect("the confirmed answer is applied");
    assert_eq!(replies(&fx), 1);
    fx.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_turn_derived_from_another_members_turn_keeps_that_members_limit() {
    let fx = Fixture::new();
    fx.outlast_other_members().await;
    fx.write_row("s_root", "t_root", &phone_keys(), "processed", None);
    fx.sync_session("s_root", "");
    let before = fx.reads();
    // This machine signed the turn, so its own member's 4 hours would let it run.
    fx.write_row(
        "s_derived",
        "t_derived",
        &machine_keys(),
        "pending",
        Some(json!({ "sessionId": "s_root", "userTurnId": "t_root" })),
    );
    fx.sync_session("s_derived", "t_derived");
    fx.waits_then_runs("s_derived", before).await;
    fx.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_queued_message_pulled_after_the_limit_waits_for_its_sender() {
    let fx = Fixture::new();
    fx.outlast_other_members().await;
    let before = fx.reads();
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            "s_queue",
            true,
            &lody_ports::LoroSessionDocMutation::EnqueueMqMessage {
                item: json!({
                    "task": "run", "userTurnId": "t_queue", "userId": "u_host",
                    "acpSessionConfig": { "prompt": "run", "agentConfigId": "test" },
                    "paused": false, "createdAt": "2026-01-01T00:00:00.000Z",
                    "e2eeIntent": fx.turn_intent("s_queue", "t_queue", &phone_keys(), None),
                }),
            },
        )
        .unwrap();
    fx.sync_session("s_queue", "");
    fx.waits_then_runs("s_queue", before).await;
    fx.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_offered_turn_that_starts_after_the_limit_waits_for_its_sender() {
    let fx = Fixture::new();
    fx.outlast_other_members().await;
    let before = fx.reads();
    fx.offer_turn("s_offer", "t_offer");
    fx.waits_then_runs("s_offer", before).await;
    fx.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_offered_turn_does_not_start_once_its_sender_is_revoked() {
    let fx = Fixture::new();
    fx.revoke_phone();
    fx.offer_turn("s_offer", "t_offer");
    fx.until("the conversation says why", |fx| {
        fx.row("s_offer", "e2ee-turn-auth-refused-t_offer")
            .to_string()
            .contains("e2ee_sender_not_authorized")
    })
    .await;
    assert_eq!(fx.launches(), 0);
    fx.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_encrypted_loro_mq_offer_promotes_immediately_and_enforces_signature_verification() {
    use lody_app::ApplicationService as _;

    let fx = Fixture::new();
    fx.runtime.set_offered_message_wait(Duration::from_secs(60));
    let phone = VerifiedPrincipal::EncryptedMember {
        profile_id: lody_ports::ProfileId::local_default(),
        account_id: UserId("u-178".into()),
        execution_user_id: UserId("u-178".into()),
        device_pubkey_hex: hex::encode(phone_keys().device_id),
    };
    let seed_loro_meta = |sid: &str| {
        let room = format!("session-{sid}");
        fx.hub
            .flock_put_batch(
                &fx.ws,
                &DataPlaneRoom::Meta,
                &[
                    (&["e", room.as_str()], &json!(true)),
                    (
                        &["m", room.as_str()],
                        &json!({
                            "machineId": "m_rec", "cliType": "builtin", "agentType": "ok",
                            "agentConfigId": "test", "historyBackend": "loro",
                        }),
                    ),
                ],
            )
            .unwrap();
    };
    let enqueue_mq = |sid: &str, turn_id: &str, intent: Option<String>| {
        let mut item = json!({
            "userTurnId": turn_id,
            "operationId": format!("queue:{turn_id}"),
            "task": "run",
            "timestamp": "2026-01-01T00:00:00.000Z",
            "userId": "u_host",
            "acpSessionConfig": { "prompt": "run", "agentConfigId": "test" },
            "paused": false,
        });
        if let Some(intent) = intent {
            item["e2eeIntent"] = json!(intent);
        }
        fx.hub
            .mutate_loro_session_doc(
                &fx.ws,
                sid,
                false,
                &lody_ports::LoroSessionDocMutation::EnqueueMqMessage { item },
            )
            .unwrap();
    };
    let offer = |sid: &str, turn_id: &str| {
        let turn = lody_ports::LoroPendingUserTurn {
            turn_id: turn_id.into(),
            user_id: Some("u-178".into()),
            prompt: "run".into(),
            input_blocks: Vec::new(),
            mcp_server_ids: Vec::new(),
            agent_config_id: Some("test".into()),
            cli_type: None,
            agent_type: None,
            mode_id: None,
            model_id: None,
            config_option_values: BTreeMap::new(),
            status: "pending".into(),
        };
        let disposition = fx
            .runtime
            .dispatch_session_turn(&phone, &fx.ws, &SessionId(sid.into()), turn)
            .unwrap();
        assert_eq!(disposition, "accepted");
    };
    let loro_row = |sid: &str, id: &str| {
        fx.hub
            .read_loro_session_history_entries(&fx.ws, sid)
            .unwrap()
            .into_iter()
            .rev()
            .find(|row| row["id"] == id)
            .unwrap_or(Value::Null)
    };

    // Case A: authorized signed `mq` + encrypted `session/dispatch-turn`.
    let sid_ok = "s_e2ee_mq_ok";
    enqueue_mq(
        sid_ok,
        "t_e2ee_mq",
        Some(fx.turn_intent(sid_ok, "t_e2ee_mq", &phone_keys(), None)),
    );
    seed_loro_meta(sid_ok);
    offer(sid_ok, "t_e2ee_mq");
    fx.until("signed mq turn runs immediately", |fx| fx.launches() == 1)
        .await;
    fx.until("assistant row written after user row", |_| {
        let entries = fx
            .hub
            .read_loro_session_history_entries(&fx.ws, sid_ok)
            .unwrap();
        entries.iter().any(|e| e["id"] == "t_e2ee_mq")
            && entries.iter().any(|e| e["id"] == "assistant-t_e2ee_mq")
    })
    .await;
    assert!(
        fx.hub
            .read_loro_session_mq_entries(&fx.ws, sid_ok)
            .unwrap()
            .is_empty()
    );
    let entries_ok = fx
        .hub
        .read_loro_session_history_entries(&fx.ws, sid_ok)
        .unwrap();
    let user_pos = entries_ok
        .iter()
        .position(|e| e["id"] == "t_e2ee_mq")
        .unwrap();
    let assistant_pos = entries_ok
        .iter()
        .position(|e| e["id"] == "assistant-t_e2ee_mq")
        .unwrap();
    assert!(user_pos < assistant_pos);

    // Case B: unsigned `mq` + encrypted `session/dispatch-turn` from authorized phone.
    let sid_unsigned = "s_e2ee_mq_unsigned";
    enqueue_mq(sid_unsigned, "t_e2ee_unsigned", None);
    seed_loro_meta(sid_unsigned);
    offer(sid_unsigned, "t_e2ee_unsigned");
    fx.until("unsigned mq turn refused immediately", |_| {
        loro_row(sid_unsigned, "t_e2ee_unsigned")["status"] == "failed"
            && loro_row(sid_unsigned, "e2ee-turn-auth-refused-t_e2ee_unsigned")
                .to_string()
                .contains("e2ee_signature_missing")
    })
    .await;
    assert_eq!(fx.launches(), 1);

    // Case C: revoked phone signed `mq` + encrypted `session/dispatch-turn`.
    fx.revoke_phone();
    let sid_revoked = "s_e2ee_mq_revoked";
    enqueue_mq(
        sid_revoked,
        "t_e2ee_revoked",
        Some(fx.turn_intent(sid_revoked, "t_e2ee_revoked", &phone_keys(), None)),
    );
    seed_loro_meta(sid_revoked);
    offer(sid_revoked, "t_e2ee_revoked");
    fx.until("revoked mq turn refused immediately", |_| {
        loro_row(sid_revoked, "t_e2ee_revoked")["status"] == "failed"
            && loro_row(sid_revoked, "e2ee-turn-auth-refused-t_e2ee_revoked")
                .to_string()
                .contains("e2ee_sender_not_authorized")
    })
    .await;
    assert_eq!(fx.launches(), 1);

    fx.runtime.shutdown().await;
}
