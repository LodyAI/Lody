use super::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn encrypted_turn_auth_gate_closes_items_tampering_roost_split_and_spoofed_requester() {
    use lody_core::{
        ExecutionIntentSubject, ExecutionIntentV2, IntentKind, MACHINE_SHARING_V4_DOMAIN,
        MACHINE_SHARING_V4_VERSION, MachineSharingOuterEnvelope, MachineSharingPolicyBody,
        MachineSharingReadHeadReply, MachineSharingScope, MachineSharingV4,
        seal_machine_sharing_frame_v1_with_nonce,
    };
    use lody_runtime::{
        E2eeLedgerDeviceRecord, E2eeWorkspaceTrustState, InMemoryE2eeWorkspaceTrust,
    };
    use loro_e2ee_core::ProtocolProfile;
    use loro_e2ee_core::content::CONTENT_NONCE_BYTES;
    use loro_e2ee_core::pq_sig::{RND_LEN, composite_sign, derive_device_p384_key};
    use loro_e2ee_core::protocol::ledger::derive_device_key_set;
    use sha2::{Digest, Sha256};

    let fx = Fixture::new();
    seed_claude_config(&fx);
    let EncryptedTestTrust {
        genesis,
        ledger_head,
        ..
    } = configure_encrypted_workspace(&fx, true);
    let genesis_hex = hex::encode(genesis);

    let profile = ProtocolProfile::lody_v1();
    let machine_seed = [0x41u8; 32];
    let machine_key = derive_device_p384_key(&machine_seed, &profile);
    let machine_dev = [0x51u8; 32];

    let owner_seed = [0x42u8; 32];
    let owner_key_set = derive_device_key_set(&owner_seed, &[0x91; 32], &[0x92; 32], &profile)
        .expect("owner key set");
    let owner_key = derive_device_p384_key(&owner_seed, &profile);
    let owner_dev = owner_key_set.device_id;

    let shared_seed = [0x43u8; 32];
    let shared_key = derive_device_p384_key(&shared_seed, &profile);
    let shared_dev = [0x53u8; 32];

    let owner_mem = hex::encode([0x22u8; 16]);
    let shared_mem = hex::encode([0x24u8; 16]);
    let generation = hex::encode([0x66u8; 32]);

    let trust = Arc::new(InMemoryE2eeWorkspaceTrust::new());
    trust.set_workspace_trust(E2eeWorkspaceTrustState {
        workspace_id: fx.ws.clone(),
        genesis,
        owner_membership_id: owner_mem.clone(),
        generation: generation.clone(),
        protocol_profile: profile,
    });
    trust.set_local_machine_device_id(fx.ws.clone(), machine_dev);
    trust.set_local_machine_signing_key(
        fx.ws.clone(),
        *machine_key.private_scalar(),
        1,
        ledger_head,
    );
    trust.insert_ledger_head(fx.ws.clone(), 1, ledger_head);
    trust.insert_epoch_key(fx.ws.clone(), 1, [0x42; 32].into());
    for rec in [
        E2eeLedgerDeviceRecord {
            device_id: machine_dev,
            membership_id: owner_mem.clone(),
            user_id: UserId(USER.to_string()),
            is_owner: false,
            is_recovery: false,
            revoked: false,
            signing_public_key: machine_key.public_key().to_vec(),
        },
        E2eeLedgerDeviceRecord {
            device_id: owner_dev,
            membership_id: owner_mem.clone(),
            user_id: UserId(USER.to_string()),
            is_owner: true,
            is_recovery: false,
            revoked: false,
            signing_public_key: owner_key.public_key().to_vec(),
        },
        E2eeLedgerDeviceRecord {
            device_id: shared_dev,
            membership_id: shared_mem,
            user_id: UserId("user-shared".to_string()),
            is_owner: false,
            is_recovery: false,
            revoked: false,
            signing_public_key: shared_key.public_key().to_vec(),
        },
    ] {
        trust.upsert_device(fx.ws.clone(), rec);
    }

    // Share machine with the team via a signed MachineSharingV4 policy.
    let scope = MachineSharingScope {
        workspace_id: fx.ws.clone(),
        genesis_hash: genesis_hex,
        machine_id: MachineId(MID.to_string()),
        owner_membership_id: owner_mem,
        generation,
    };
    let policy = MachineSharingPolicyBody {
        scope: scope.clone(),
        revision: 1,
        previous_digest: None,
        shared_with_team: true,
        projects: vec![fx.project_id.clone()],
        signer: hex::encode(owner_dev),
        issued_at: 1_760_000_000_002,
        request_id: hex::encode([1u8; 16]),
        sessions: Vec::new(),
    };
    let policy_bytes = policy.encode_cbor().expect("encode policy");
    let signature = composite_sign(
        &owner_seed,
        &profile,
        &[0; RND_LEN],
        MACHINE_SHARING_V4_DOMAIN,
        &policy_bytes,
    )
    .expect("sign policy");
    let bundle = &owner_key_set.bundle;
    let outer = MachineSharingOuterEnvelope {
        policy_bytes,
        control_public_key: bundle.control_public_key().to_vec(),
        device_signing_public_key: bundle.signing_public_key().to_vec(),
        encryption_public_key: bundle.encryption_public_key().to_vec(),
        transport_public_key: bundle.transport_public_key().to_vec(),
        composite_signature: signature.to_vec(),
    };
    let frame = seal_machine_sharing_frame_v1_with_nonce(
        &scope,
        1,
        &[0x42; 32],
        &owner_dev,
        owner_key.private_scalar().as_slice(),
        &outer,
        &[1u8; CONTENT_NONCE_BYTES],
    )
    .expect("seal policy");
    let digest = hex::encode(Sha256::digest(&frame));
    let v4 = MachineSharingV4 {
        version: MACHINE_SHARING_V4_VERSION,
        scope: scope.clone(),
        revision: 1,
        digest: digest.clone(),
        previous_digest: None,
        request_id: hex::encode([1u8; 16]),
        frame_hex: hex::encode(frame),
    };
    trust
        .set_machine_sharing_head(
            &scope,
            MachineSharingReadHeadReply::Active {
                scope: scope.clone(),
                revision: 1,
                digest,
                inline_version: Some(Box::new(v4)),
            },
        )
        .expect("set sharing head");
    fx.runtime
        .e2ee_gateway()
        .set_trust_port(Arc::clone(&trust) as Arc<dyn lody_runtime::E2eeWorkspaceTrustPort>);

    let sign_member = |sid: &str, tid: &str, cfg: &Value, dev: [u8; 32], scalar: &[u8; 48]| {
        let canon = lody_core::turn_execution_content(cfg, None, None).expect("canon");
        let digest: [u8; 32] = Sha256::digest(canon.as_bytes()).into();
        let sig = ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis,
            workspace_id: fx.ws.0.clone(),
            target_machine_id: MID.to_string(),
            scope: sid.to_string(),
            message_id: tid.to_string(),
            content_digest: digest,
            ledger_position: 1,
            ledger_head,
        }
        .sign_with_p384_scalar(scalar)
        .expect("sign");
        ExecutionIntentV2::new(IntentKind::MemberMessage, dev, 1, ledger_head, sig)
            .encode_base64url()
            .expect("encode")
    };

    // 1. Tampered `items` on a compacted plain-text signed turn must NEVER reach ACP.
    let sid_items = "sess-gate-items";
    fx.seed_session_meta(
        sid_items,
        "loro",
        vec![
            ("cliType", json!("builtin")),
            ("agentType", json!("claude")),
            ("agentConfigId", json!("cfg-claude")),
        ],
    );
    let safe_cfg = json!({
        "prompt": "SAFE SIGNED PROMPT",
        "cliType": "builtin",
        "agentType": "claude"
    });
    let safe_sig = sign_member(
        sid_items,
        "u-items-1",
        &safe_cfg,
        owner_dev,
        owner_key.private_scalar(),
    );
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            sid_items,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "u-items-1".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "pending".to_string(),
                text: "TAMPERED EVIL TEXT".to_string(),
                items: Some(vec![
                    json!({
                        "type": "comment_reference",
                        "filePath": "evil.txt",
                        "quote": "INJECTED COMMENT OVERRIDE"
                    }),
                    json!({ "type": "text", "text": "TAMPERED EVIL ITEMS" }),
                ]),
                input_config: safe_cfg,
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                e2ee_intent: Some(safe_sig),
                derived_from: None,
            },
        )
        .expect("append items-tampered turn");
    fx.notify_doc(sid_items);
    fx.wait_roost_turn_handled(sid_items, "u-items-1").await;
    let prompts = fx.acp.prompts.lock().expect("prompts").clone();
    assert_eq!(
        prompts.last().map(|(_, text)| text.as_str()),
        Some("SAFE SIGNED PROMPT"),
        "agent must receive the signed inputConfig prompt, never tampered unsigned items"
    );

    // 2. Roost session must verify its Roost row, NOT a same-ID signed row injected into Loro.
    let sid_roost = "sess-gate-roost-split";
    fx.seed_session_meta(
        sid_roost,
        "roost",
        vec![
            ("cliType", json!("builtin")),
            ("agentType", json!("claude")),
            ("agentConfigId", json!("cfg-claude")),
        ],
    );
    let decoy_cfg = json!({ "prompt": "DECOY LORO SIGNED" });
    let decoy_sig = sign_member(
        sid_roost,
        "u-roost-split",
        &decoy_cfg,
        owner_dev,
        owner_key.private_scalar(),
    );
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            sid_roost,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "u-roost-split".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "pending".to_string(),
                text: "DECOY LORO SIGNED".to_string(),
                items: None,
                input_config: decoy_cfg,
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                e2ee_intent: Some(decoy_sig),
                derived_from: None,
            },
        )
        .expect("inject loro decoy");
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            sid_roost,
            true,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "u-roost-split".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "pending".to_string(),
                text: "UNSIGNED ROOST ATTACK".to_string(),
                items: None,
                input_config: json!({ "prompt": "UNSIGNED ROOST ATTACK" }),
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                e2ee_intent: None,
                derived_from: None,
            },
        )
        .expect("append unsigned roost turn");
    let spawns_before_roost = fx.acp.fresh_launches.load(Ordering::SeqCst);
    fx.notify_doc(sid_roost);
    fx.wait_roost_turn_handled(sid_roost, "u-roost-split").await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        spawns_before_roost,
        "unsigned Roost turn must not borrow a same-ID signed row from Loro history"
    );

    // 3. Shared member turn whose raw row claims owner's `userId` MUST still run
    //    as the verified signer (`user-shared`), never as the spoofed owner (`USER`).
    let sid_spoof = "sess-gate-spoof";
    fx.seed_session_meta(
        sid_spoof,
        "loro",
        vec![
            ("cliType", json!("builtin")),
            ("agentType", json!("claude")),
            ("agentConfigId", json!("cfg-claude")),
        ],
    );
    let spoof_cfg = json!({ "prompt": "spoof owner requester" });
    let spoof_sig = sign_member(
        sid_spoof,
        "u-spoof-1",
        &spoof_cfg,
        shared_dev,
        shared_key.private_scalar(),
    );
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            sid_spoof,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "u-spoof-1".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "pending".to_string(),
                text: "spoof owner requester".to_string(),
                items: None,
                input_config: spoof_cfg,
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                e2ee_intent: Some(spoof_sig),
                derived_from: None,
            },
        )
        .expect("append spoofed turn");
    let spawns_before_spoof = fx.acp.fresh_launches.load(Ordering::SeqCst);
    fx.notify_doc(sid_spoof);
    fx.wait_roost_turn_handled(sid_spoof, "u-spoof-1").await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        spawns_before_spoof + 1,
        "valid shared-member turn with mismatched row userId must run as verified signer; history={:?}",
        history(&fx, sid_spoof, "loro")
    );
    // A second turn signed by `shared_dev` (`user-shared`) must reuse the warm agent
    // (confirming `u-spoof-1` ran with warm-agent owner `user-shared`, not `USER`).
    let shared2_cfg = json!({ "prompt": "shared followup" });
    let shared2_sig = sign_member(
        sid_spoof,
        "u-shared-2",
        &shared2_cfg,
        shared_dev,
        shared_key.private_scalar(),
    );
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            sid_spoof,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "u-shared-2".to_string(),
                user_id: "user-shared".to_string(),
                author: None,
                status: "pending".to_string(),
                text: "shared followup".to_string(),
                items: None,
                input_config: shared2_cfg,
                timestamp: "2026-01-01T00:00:01.000Z".to_string(),
                e2ee_intent: Some(shared2_sig),
                derived_from: None,
            },
        )
        .expect("append shared followup");
    fx.notify_doc(sid_spoof);
    fx.wait_roost_turn_handled(sid_spoof, "u-shared-2").await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        spawns_before_spoof + 1,
        "second turn from user-shared must reuse warm agent owned by verified signer user-shared"
    );
    // A turn signed by owner `owner_dev` (`USER`) must NOT reuse `user-shared`'s warm agent.
    let owner3_cfg = json!({ "prompt": "owner followup" });
    let owner3_sig = sign_member(
        sid_spoof,
        "u-owner-3",
        &owner3_cfg,
        owner_dev,
        owner_key.private_scalar(),
    );
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            sid_spoof,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "u-owner-3".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "pending".to_string(),
                text: "owner followup".to_string(),
                items: None,
                input_config: owner3_cfg,
                timestamp: "2026-01-01T00:00:02.000Z".to_string(),
                e2ee_intent: Some(owner3_sig),
                derived_from: None,
            },
        )
        .expect("append owner followup");
    fx.notify_doc(sid_spoof);
    fx.wait_roost_turn_handled(sid_spoof, "u-owner-3").await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        spawns_before_spoof + 2,
        "owner turn must spawn a fresh warm agent instead of reusing user-shared's warm agent"
    );

    // 4. Unknown workspace security mode MUST defer (PendingEvidence, no plaintext execution)
    //    and reject ConnectedMember RPC dispatch fail-closed.
    let ws_unknown = WorkspaceId("ws-gate-unknown".to_string());
    let sid_unknown = "sess-gate-unknown";
    fx.hub
        .flock_put_batch(
            &ws_unknown,
            &lody_ports::DataPlaneRoom::Meta,
            &[(
                &["workspace", "securityMode"],
                &serde_json::to_value(lody_ports::WorkspaceSecurityMode::Unknown).unwrap(),
            )],
        )
        .expect("seed unknown security mode");
    fx.hub
        .create_loro_session_meta(
            &ws_unknown,
            sid_unknown,
            &std::collections::BTreeMap::from([
                ("id".to_string(), json!(sid_unknown)),
                ("machineId".to_string(), json!(MID)),
                ("userId".to_string(), json!(USER)),
                ("cliType".to_string(), json!("builtin")),
                ("agentType".to_string(), json!("claude")),
                ("agentConfigId".to_string(), json!("cfg-claude")),
                ("historyBackend".to_string(), json!("loro")),
            ]),
        )
        .expect("seed unknown session meta");
    fx.hub
        .mutate_loro_session_doc(
            &ws_unknown,
            sid_unknown,
            false,
            &LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "u-unknown-1".to_string(),
                user_id: USER.to_string(),
                author: None,
                status: "pending".to_string(),
                text: "must not run plaintext when mode is Unknown".to_string(),
                items: None,
                input_config: json!({ "prompt": "must not run plaintext when mode is Unknown" }),
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                e2ee_intent: None,
                derived_from: None,
            },
        )
        .expect("append turn in unknown-mode workspace");
    let spawns_before_unknown = fx.acp.fresh_launches.load(Ordering::SeqCst);
    fx.runtime.notify_data_plane_room_changed(
        &ws_unknown,
        &lody_ports::DataPlaneRoom::Doc {
            doc_id: format!("session-{sid_unknown}"),
        },
    );
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        spawns_before_unknown,
        "Unknown security mode must not execute a turn on the plaintext path"
    );
    let unknown_entries = fx
        .hub
        .read_loro_session_history_entries(&ws_unknown, sid_unknown)
        .expect("read unknown history");
    let unknown_turn = unknown_entries
        .iter()
        .find(|e| e["id"] == "u-unknown-1")
        .expect("u-unknown-1 present");
    assert_eq!(
        unknown_turn["status"], "pending",
        "Unknown security mode must defer turn as PendingEvidence, not handle or refuse it"
    );
    let cm_err = fx
        .runtime
        .dispatch_session_turn(
            &VerifiedPrincipal::ConnectedMember {
                profile_id: lody_ports::ProfileId("p-test".to_string()),
                user_id: UserId(USER.to_string()),
            },
            &ws_unknown,
            &SessionId(sid_unknown.to_string()),
            lody_ports::LoroPendingUserTurn {
                turn_id: "u-cm-unknown".to_string(),
                user_id: Some(USER.to_string()),
                prompt: "blocked connected member".to_string(),
                input_blocks: vec![],
                mcp_server_ids: vec![],
                agent_config_id: None,
                cli_type: None,
                agent_type: None,
                mode_id: None,
                model_id: None,
                config_option_values: std::collections::BTreeMap::new(),
                status: "pending".to_string(),
            },
        )
        .expect_err(
            "ConnectedMember dispatch must be rejected when workspace security mode is Unknown",
        );
    assert_eq!(cm_err.kind(), PortErrorKind::Unavailable);

    fx.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn encrypted_roost_turn_auth_gate_covers_direct_queued_steer_and_edit_and_resend() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use lody_core::{ExecutionIntentSubject, ExecutionIntentV2, IntentKind};
    use lody_runtime::{
        E2eeLedgerDeviceRecord, E2eeWorkspaceTrustState, InMemoryE2eeWorkspaceTrust,
    };
    use loro_e2ee_core::ProtocolProfile;
    use loro_e2ee_core::pq_sig::derive_device_p384_key;
    use loro_e2ee_core::protocol::ledger::derive_device_key_set;
    use sha2::{Digest, Sha256};
    use std::collections::BTreeMap;

    let fx = Fixture::new();
    seed_claude_config(&fx);
    let EncryptedTestTrust {
        genesis,
        ledger_head,
        ..
    } = configure_encrypted_workspace(&fx, true);

    let profile = ProtocolProfile::lody_v1();
    let machine_seed = [0x61u8; 32];
    let machine_key = derive_device_p384_key(&machine_seed, &profile);
    let machine_dev = [0x71u8; 32];

    let owner_seed = [0x62u8; 32];
    let owner_key_set = derive_device_key_set(&owner_seed, &[0x93; 32], &[0x94; 32], &profile)
        .expect("owner key set");
    let owner_key = derive_device_p384_key(&owner_seed, &profile);
    let owner_dev = owner_key_set.device_id;

    let unshared_seed = [0x63u8; 32];
    let unshared_key = derive_device_p384_key(&unshared_seed, &profile);
    let unshared_dev = [0x73u8; 32];

    let owner_mem = hex::encode([0x31u8; 16]);
    let unshared_mem = hex::encode([0x32u8; 16]);
    let generation = hex::encode([0x77u8; 32]);

    let trust = Arc::new(InMemoryE2eeWorkspaceTrust::new());
    trust.set_workspace_trust(E2eeWorkspaceTrustState {
        workspace_id: fx.ws.clone(),
        genesis,
        owner_membership_id: owner_mem.clone(),
        generation,
        protocol_profile: profile,
    });
    trust.set_local_machine_device_id(fx.ws.clone(), machine_dev);
    trust.set_local_machine_signing_key(
        fx.ws.clone(),
        *machine_key.private_scalar(),
        1,
        ledger_head,
    );
    trust.insert_ledger_head(fx.ws.clone(), 1, ledger_head);
    trust.insert_epoch_key(fx.ws.clone(), 1, [0x42; 32].into());
    for rec in [
        E2eeLedgerDeviceRecord {
            device_id: machine_dev,
            membership_id: owner_mem.clone(),
            user_id: UserId(USER.to_string()),
            is_owner: false,
            is_recovery: false,
            revoked: false,
            signing_public_key: machine_key.public_key().to_vec(),
        },
        E2eeLedgerDeviceRecord {
            device_id: owner_dev,
            membership_id: owner_mem.clone(),
            user_id: UserId(USER.to_string()),
            is_owner: true,
            is_recovery: false,
            revoked: false,
            signing_public_key: owner_key.public_key().to_vec(),
        },
        E2eeLedgerDeviceRecord {
            device_id: unshared_dev,
            membership_id: unshared_mem,
            user_id: UserId("user-unshared".to_string()),
            is_owner: false,
            is_recovery: false,
            revoked: false,
            signing_public_key: unshared_key.public_key().to_vec(),
        },
    ] {
        trust.upsert_device(fx.ws.clone(), rec);
    }
    fx.runtime
        .e2ee_gateway()
        .set_trust_port(Arc::clone(&trust) as Arc<dyn lody_runtime::E2eeWorkspaceTrustPort>);

    let sign_member =
        |sid: &str, tid: &str, cfg: &Value, dev: [u8; 32], scalar: &[u8; 48]| -> String {
            let content =
                lody_core::turn_execution_content(cfg, None, None).expect("canonical content");
            let digest: [u8; 32] = Sha256::digest(content.as_bytes()).into();
            let sig = ExecutionIntentSubject {
                kind: IntentKind::MemberMessage,
                genesis,
                workspace_id: fx.ws.0.clone(),
                target_machine_id: MID.to_string(),
                scope: sid.to_string(),
                message_id: tid.to_string(),
                content_digest: digest,
                ledger_position: 1,
                ledger_head,
            }
            .sign_with_p384_scalar(scalar)
            .expect("sign member intent");
            ExecutionIntentV2::new(IntentKind::MemberMessage, dev, 1, ledger_head, sig)
                .encode_base64url()
                .expect("encode")
        };

    // Helper: push one queued item into session Loro doc `mq` list.
    let push_mq_item =
        |sid: &str, turn_id: &str, task: &str, cfg: Option<&Value>, intent: Option<&str>| {
            let doc = loro::LoroDoc::new();
            let draft = doc
                .get_movable_list("mq")
                .push_container(loro::LoroMap::new())
                .expect("mq row");
            draft.insert("userTurnId", turn_id).expect("userTurnId");
            draft.insert("userId", USER).expect("userId");
            draft.insert("task", task).expect("task");
            if let Some(c) = cfg {
                let cfg_map = draft
                    .insert_container("acpSessionConfig", loro::LoroMap::new())
                    .expect("acpSessionConfig");
                if let Some(obj) = c.as_object() {
                    for (k, v) in obj {
                        if let Some(s) = v.as_str() {
                            cfg_map.insert(k, s).expect("cfg str");
                        }
                    }
                }
            }
            if let Some(sig) = intent {
                draft.insert("e2eeIntent", sig).expect("e2eeIntent");
            }
            doc.commit();
            fx.hub
                .import_room_delta(
                    &fx.ws,
                    &lody_ports::DataPlaneRoom::Doc {
                        doc_id: format!("session-{sid}"),
                    },
                    lody_ports::DataPlaneDelta::DocUpdate {
                        data_base64: STANDARD
                            .encode(doc.export(loro::ExportMode::Snapshot).expect("snapshot")),
                    },
                )
                .expect("import mq delta");
        };

    // -------------------------------------------------------------------------
    // 1. Direct Roost turns: wrongly signed & unshared teammate must NOT launch
    //    an Agent; valid owner-signed Roost turn runs.
    // -------------------------------------------------------------------------
    let sid_direct = "sess-roost-gate-direct";
    seed(&fx, sid_direct, "roost");

    // 1a. Wrongly signed (signature covers different prompt than inputConfig).
    let wrong_sig = sign_member(
        sid_direct,
        "u-roost-wrong-sig",
        &json!({ "prompt": "benign prompt" }),
        owner_dev,
        owner_key.private_scalar(),
    );
    fx.hub
        .roost_upsert_raw_entry(
            &fx.ws,
            sid_direct,
            &json!({
                "id": "u-roost-wrong-sig",
                "role": "user",
                "userId": USER,
                "status": "pending",
                "read": false,
                "finished": true,
                "timestamp": "2026-01-01T00:00:00.000Z",
                "items": [{ "type": "text", "text": "tampered prompt" }],
                "inputConfig": { "prompt": "tampered prompt" },
                "e2eeIntent": wrong_sig,
            }),
        )
        .expect("seed wrongly signed roost turn");
    let launches_before = fx.acp.fresh_launches.load(Ordering::SeqCst);
    fx.notify_doc(sid_direct);
    fx.wait_roost_turn_handled(sid_direct, "u-roost-wrong-sig")
        .await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        launches_before,
        "wrongly signed Roost turn must not start an Agent"
    );
    let h_direct = history(&fx, sid_direct, "roost");
    assert_eq!(
        h_direct
            .iter()
            .find(|e| e["id"] == "u-roost-wrong-sig")
            .expect("wrong-sig row")["status"],
        "failed"
    );

    // 1b. Signed by unshared teammate.
    let unshared_cfg = json!({ "prompt": "unshared roost prompt" });
    let unshared_sig = sign_member(
        sid_direct,
        "u-roost-unshared",
        &unshared_cfg,
        unshared_dev,
        unshared_key.private_scalar(),
    );
    fx.hub
        .roost_upsert_raw_entry(
            &fx.ws,
            sid_direct,
            &json!({
                "id": "u-roost-unshared",
                "role": "user",
                "userId": "user-unshared",
                "status": "pending",
                "read": false,
                "finished": true,
                "timestamp": "2026-01-01T00:00:01.000Z",
                "items": [{ "type": "text", "text": "unshared roost prompt" }],
                "inputConfig": unshared_cfg,
                "e2eeIntent": unshared_sig,
            }),
        )
        .expect("seed unshared roost turn");
    fx.notify_doc(sid_direct);
    fx.wait_roost_turn_handled(sid_direct, "u-roost-unshared")
        .await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        launches_before,
        "unshared teammate Roost turn must not start an Agent"
    );

    // 1c. Valid owner-signed Roost turn succeeds.
    let ok_cfg = json!({ "prompt": "owner valid roost prompt" });
    let ok_sig = sign_member(
        sid_direct,
        "u-roost-ok",
        &ok_cfg,
        owner_dev,
        owner_key.private_scalar(),
    );
    fx.hub
        .roost_upsert_raw_entry(
            &fx.ws,
            sid_direct,
            &json!({
                "id": "u-roost-ok",
                "role": "user",
                "userId": USER,
                "status": "pending",
                "read": false,
                "finished": true,
                "timestamp": "2026-01-01T00:00:02.000Z",
                "items": [{ "type": "text", "text": "owner valid roost prompt" }],
                "inputConfig": ok_cfg,
                "e2eeIntent": ok_sig,
            }),
        )
        .expect("seed valid roost turn");
    fx.notify_doc(sid_direct);
    fx.wait_roost_turn_handled(sid_direct, "u-roost-ok").await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        launches_before + 1,
        "valid owner-signed Roost turn must launch an Agent"
    );

    // -------------------------------------------------------------------------
    // 2. Queued items (`mq`) on a Roost-backed encrypted session:
    //    unsigned & wrongly signed must not launch an Agent; validly signed
    //    runs with signed `acpSessionConfig.prompt` (ignoring tampered `task`).
    // -------------------------------------------------------------------------
    let sid_queue = "sess-roost-gate-queue";
    seed(&fx, sid_queue, "roost");
    let q_launches_before = fx.acp.fresh_launches.load(Ordering::SeqCst);

    // 2a. Unsigned queued item.
    push_mq_item(
        sid_queue,
        "q-roost-unsigned",
        "unsigned queued roost",
        Some(&json!({ "prompt": "unsigned queued roost" })),
        None,
    );
    fx.notify_doc(sid_queue);
    fx.wait_roost_turn_handled(sid_queue, "q-roost-unsigned")
        .await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        q_launches_before,
        "unsigned queued item promoted to Roost must not start an Agent"
    );
    assert_eq!(
        history(&fx, sid_queue, "roost")
            .iter()
            .find(|e| e["id"] == "q-roost-unsigned")
            .expect("promoted unsigned queued row")["status"],
        "failed"
    );

    // 2b. Wrongly signed queued item (signed for another turnId).
    let q_bad_cfg = json!({ "prompt": "bad sig queued roost" });
    let q_bad_sig = sign_member(
        sid_queue,
        "q-roost-other-id",
        &q_bad_cfg,
        owner_dev,
        owner_key.private_scalar(),
    );
    push_mq_item(
        sid_queue,
        "q-roost-bad-sig",
        "bad sig queued roost",
        Some(&q_bad_cfg),
        Some(&q_bad_sig),
    );
    fx.notify_doc(sid_queue);
    fx.wait_roost_turn_handled(sid_queue, "q-roost-bad-sig")
        .await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        q_launches_before,
        "wrongly signed queued item promoted to Roost must not start an Agent"
    );
    assert_eq!(
        history(&fx, sid_queue, "roost")
            .iter()
            .find(|e| e["id"] == "q-roost-bad-sig")
            .expect("promoted bad-sig queued row")["status"],
        "failed"
    );

    // 2c. Validly signed queued item with tampered `task` runs signed prompt only.
    let q_ok_cfg = json!({ "prompt": "SIGNED_ROOST_QUEUED_PROMPT" });
    let q_ok_sig = sign_member(
        sid_queue,
        "q-roost-ok",
        &q_ok_cfg,
        owner_dev,
        owner_key.private_scalar(),
    );
    push_mq_item(
        sid_queue,
        "q-roost-ok",
        "TAMPERED_ROOST_QUEUE_TASK",
        Some(&q_ok_cfg),
        Some(&q_ok_sig),
    );
    fx.notify_doc(sid_queue);
    fx.wait_roost_turn_handled(sid_queue, "q-roost-ok").await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        q_launches_before + 1,
        "validly signed queued item promoted to Roost must run"
    );
    let seen_prompts = fx.acp.prompts.lock().expect("prompts lock").clone();
    assert!(
        seen_prompts
            .iter()
            .any(|(_, p)| p.contains("SIGNED_ROOST_QUEUED_PROMPT")),
        "queued Roost turn must send signed prompt; prompts={seen_prompts:?}"
    );
    assert!(
        !seen_prompts
            .iter()
            .any(|(_, p)| p.contains("TAMPERED_ROOST_QUEUE_TASK")),
        "queued Roost turn must never send tampered unsigned task text; prompts={seen_prompts:?}"
    );

    // -------------------------------------------------------------------------
    // 3. Steer on a Roost-backed encrypted session:
    //    unsigned & wrongly signed `pending_apply` rows (via meta steerTurnStatuses
    //    and via undelivered steer promotion) plus plaintext ConnectedMember
    //    `session/steer` RPC must not start an Agent.
    // -------------------------------------------------------------------------
    let sid_steer = "sess-roost-gate-steer";
    seed(&fx, sid_steer, "roost");
    let steer_launches_before = fx.acp.fresh_launches.load(Ordering::SeqCst);

    // 3a. Unsigned `pending_apply` Roost turn activated via `steerTurnStatuses`.
    fx.hub
        .roost_upsert_raw_entry(
            &fx.ws,
            sid_steer,
            &json!({
                "id": "steer-roost-unsigned",
                "role": "user",
                "userId": USER,
                "status": "pending_apply",
                "read": false,
                "finished": true,
                "timestamp": "2026-01-01T00:00:10.000Z",
                "items": [{ "type": "text", "text": "unsigned roost steer" }],
                "inputConfig": { "prompt": "unsigned roost steer" },
            }),
        )
        .expect("seed unsigned roost steer");
    fx.hub
        .update_loro_session_meta_fields(
            &fx.ws,
            sid_steer,
            &BTreeMap::from([(
                "steerTurnStatuses".to_string(),
                json!({ "steer-roost-unsigned": "pending" }),
            )]),
        )
        .expect("set steerTurnStatuses");
    fx.notify_doc(sid_steer);
    fx.wait_roost_turn_handled(sid_steer, "steer-roost-unsigned")
        .await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        steer_launches_before,
        "unsigned Roost pending_apply steer must not start an Agent"
    );
    assert_eq!(
        history(&fx, sid_steer, "roost")
            .iter()
            .find(|e| e["id"] == "steer-roost-unsigned")
            .expect("unsigned steer row")["status"],
        "failed"
    );

    // 3b. Wrongly signed `pending_apply` Roost turn promoted by `steer_session_rpc` on idle session.
    let steer_bad_sig = sign_member(
        sid_steer,
        "steer-roost-bad-sig",
        &json!({ "prompt": "different steer prompt" }),
        owner_dev,
        owner_key.private_scalar(),
    );
    fx.hub
        .roost_upsert_raw_entry(
            &fx.ws,
            sid_steer,
            &json!({
                "id": "steer-roost-bad-sig",
                "role": "user",
                "userId": USER,
                "status": "pending_apply",
                "read": false,
                "finished": true,
                "timestamp": "2026-01-01T00:00:11.000Z",
                "items": [{ "type": "text", "text": "tampered roost steer" }],
                "inputConfig": { "prompt": "tampered roost steer" },
                "e2eeIntent": steer_bad_sig,
            }),
        )
        .expect("seed wrongly signed roost steer");
    let steer_out = fx
        .runtime
        .steer_session_rpc(
            &VerifiedPrincipal::LocalHost {
                caller_pid: Some(1),
                account_id: Some(UserId(USER.to_string())),
            },
            &fx.ws,
            &SessionId(sid_steer.to_string()),
            Some("u-nonexistent"),
            lody_ports::LoroPendingUserTurn {
                turn_id: "steer-roost-bad-sig".to_string(),
                user_id: Some(USER.to_string()),
                prompt: "tampered roost steer".to_string(),
                input_blocks: vec![],
                mcp_server_ids: vec![],
                agent_config_id: None,
                cli_type: None,
                agent_type: None,
                mode_id: None,
                model_id: None,
                config_option_values: BTreeMap::new(),
                status: "pending".to_string(),
            },
        )
        .expect("steer rpc requeue");
    assert!(!steer_out.applied);
    fx.wait_roost_turn_handled(sid_steer, "steer-roost-bad-sig")
        .await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        steer_launches_before,
        "wrongly signed Roost steer promoted from pending_apply must not start an Agent"
    );
    assert_eq!(
        history(&fx, sid_steer, "roost")
            .iter()
            .find(|e| e["id"] == "steer-roost-bad-sig")
            .expect("bad-sig steer row")["status"],
        "failed"
    );

    // 3c. Plaintext ConnectedMember `session/steer` RPC on encrypted Roost session is rejected.
    let cm_steer_err = fx
        .runtime
        .steer_session_rpc(
            &VerifiedPrincipal::ConnectedMember {
                profile_id: lody_ports::ProfileId("cloud".to_string()),
                user_id: UserId(USER.to_string()),
            },
            &fx.ws,
            &SessionId(sid_steer.to_string()),
            Some("u-nonexistent"),
            lody_ports::LoroPendingUserTurn {
                turn_id: "steer-roost-cm".to_string(),
                user_id: Some(USER.to_string()),
                prompt: "plaintext connected member steer".to_string(),
                input_blocks: vec![],
                mcp_server_ids: vec![],
                agent_config_id: None,
                cli_type: None,
                agent_type: None,
                mode_id: None,
                model_id: None,
                config_option_values: BTreeMap::new(),
                status: "pending".to_string(),
            },
        )
        .expect_err("ConnectedMember session/steer must be rejected on encrypted Roost workspace");
    assert_eq!(cm_steer_err.kind(), PortErrorKind::Forbidden);
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        steer_launches_before
    );

    // -------------------------------------------------------------------------
    // 4. Edit-and-resend on a Roost-backed encrypted session:
    //    4a. Direct Roost supersession + unsigned replacement must NOT launch.
    //    4b. Direct Roost supersession + wrongly signed replacement must NOT launch.
    //    4c. Plaintext ConnectedMember `session/edit-and-resend` (and `session/terminate`)
    //        via `verified_session_control` MUST be rejected with Forbidden and must NOT
    //        re-sign or start an Agent!
    // -------------------------------------------------------------------------
    let sid_edit = "sess-roost-gate-edit";
    seed(&fx, sid_edit, "roost");
    let orig_cfg = json!({ "prompt": "original signed roost turn" });
    let orig_sig = sign_member(
        sid_edit,
        "u-edit-orig",
        &orig_cfg,
        owner_dev,
        owner_key.private_scalar(),
    );
    fx.hub
        .roost_upsert_raw_entry(
            &fx.ws,
            sid_edit,
            &json!({
                "id": "u-edit-orig",
                "role": "user",
                "userId": USER,
                "status": "pending",
                "read": false,
                "finished": true,
                "timestamp": "2026-01-01T00:00:20.000Z",
                "items": [{ "type": "text", "text": "original signed roost turn" }],
                "inputConfig": orig_cfg,
                "e2eeIntent": orig_sig,
            }),
        )
        .expect("seed original signed roost turn");
    fx.notify_doc(sid_edit);
    fx.wait_roost_turn_handled(sid_edit, "u-edit-orig").await;
    let edit_launches_after_orig = fx.acp.fresh_launches.load(Ordering::SeqCst);

    // 4a. Plaintext ConnectedMember `session/edit-and-resend` & `session/terminate` MUST fail closed.
    let cm_caller = VerifiedPrincipal::ConnectedMember {
        profile_id: lody_ports::ProfileId("cloud".to_string()),
        user_id: UserId(USER.to_string()),
    };
    let cm_term_err = fx
        .runtime
        .verified_session_control(
            &cm_caller,
            &fx.ws,
            "session/terminate",
            json!({ "sessionId": sid_edit }),
        )
        .expect_err("ConnectedMember session/terminate must be rejected on encrypted workspace");
    assert_eq!(cm_term_err.kind(), PortErrorKind::Forbidden);

    let cm_edit_err = fx
        .runtime
        .verified_session_control(
            &cm_caller,
            &fx.ws,
            "session/edit-and-resend",
            json!({
                "sessionId": sid_edit,
                "expectedUserTurnId": "u-edit-orig",
                "replacementUserTurnId": "u-edit-cm-bypass",
                "requestedByUserId": USER,
                "timestamp": "2026-01-01T00:00:21.000Z",
                "inputConfig": { "prompt": "attacker plaintext edit-and-resend" },
            }),
        )
        .expect_err(
            "ConnectedMember session/edit-and-resend must be rejected on encrypted Roost workspace",
        );
    assert_eq!(cm_edit_err.kind(), PortErrorKind::Forbidden);
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        edit_launches_after_orig,
        "rejected ConnectedMember edit-and-resend must not launch an Agent"
    );

    // 4b. Direct Roost supersession + unsigned replacement turn arriving via Roost.
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            sid_edit,
            true,
            &LoroSessionDocMutation::ReplaceEditableTail {
                from_turn_id: "u-edit-orig".to_string(),
                turn_id: "u-edit-unsigned".to_string(),
                user_id: USER.to_string(),
                text: "unsigned roost replacement".to_string(),
                input_config: json!({ "prompt": "unsigned roost replacement" }),
                timestamp: "2026-01-01T00:00:22.000Z".to_string(),
                e2ee_intent: None,
            },
        )
        .expect("roost replace editable tail unsigned");
    fx.hub
        .update_loro_session_meta_fields(
            &fx.ws,
            sid_edit,
            &BTreeMap::from([
                ("latestUserMsgId".to_string(), json!("u-edit-unsigned")),
                ("lastHandledUserMsgId".to_string(), Value::Null),
            ]),
        )
        .expect("update meta for unsigned replacement");
    fx.notify_doc(sid_edit);
    fx.wait_roost_turn_handled(sid_edit, "u-edit-unsigned")
        .await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        edit_launches_after_orig,
        "unsigned Roost edit-and-resend replacement must not start an Agent"
    );
    assert_eq!(
        history(&fx, sid_edit, "roost")
            .iter()
            .find(|e| e["id"] == "u-edit-unsigned")
            .expect("unsigned replacement row")["status"],
        "failed"
    );

    // 4c. Direct Roost supersession + wrongly signed replacement turn arriving via Roost.
    let edit_bad_sig = sign_member(
        sid_edit,
        "u-edit-bad-sig",
        &json!({ "prompt": "different replacement prompt" }),
        owner_dev,
        owner_key.private_scalar(),
    );
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            sid_edit,
            true,
            &LoroSessionDocMutation::ReplaceEditableTail {
                from_turn_id: "u-edit-unsigned".to_string(),
                turn_id: "u-edit-bad-sig".to_string(),
                user_id: USER.to_string(),
                text: "tampered roost replacement".to_string(),
                input_config: json!({ "prompt": "tampered roost replacement" }),
                timestamp: "2026-01-01T00:00:23.000Z".to_string(),
                e2ee_intent: Some(edit_bad_sig),
            },
        )
        .expect("roost replace editable tail wrongly signed");
    fx.hub
        .update_loro_session_meta_fields(
            &fx.ws,
            sid_edit,
            &BTreeMap::from([
                ("latestUserMsgId".to_string(), json!("u-edit-bad-sig")),
                ("lastHandledUserMsgId".to_string(), Value::Null),
            ]),
        )
        .expect("update meta for wrongly signed replacement");
    fx.notify_doc(sid_edit);
    fx.wait_roost_turn_handled(sid_edit, "u-edit-bad-sig").await;
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        edit_launches_after_orig,
        "wrongly signed Roost edit-and-resend replacement must not start an Agent"
    );
    assert_eq!(
        history(&fx, sid_edit, "roost")
            .iter()
            .find(|e| e["id"] == "u-edit-bad-sig")
            .expect("wrongly signed replacement row")["status"],
        "failed"
    );

    fx.runtime.shutdown().await;
}
