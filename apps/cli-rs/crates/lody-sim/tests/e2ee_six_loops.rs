mod common;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use common::{SharedBlindRepo, SimClientNode, render_today_outline};
use lody_client::today::{TodayCommand, TodayOutline, TodayPasteKind, parse_today_date};
use lody_client::{
    ClientCommand, ClientE2eeEngine, ClientEventKind, ClientHostBridge, E2EE_REASON_PENDING_WIPE,
    E2EE_REASON_SEALING_HELD, E2EE_REASON_UPGRADE_REQUIRED, E2eeState, HostBridgeKekAdapter,
    LodyClientPort, PlaintextStubE2eeEngine, encode_key_bundle_cbor,
};
use lody_ports::{ClockPort, PortErrorKind, WorkspaceId, WorkspaceSecurityMode};
use lody_sim::SimClock;
use loro::{ExportMode, LoroDoc};
use loro_e2ee::clock::OsCryptoRng;
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::content::{ContentPurpose, inspect_content_frame};
use loro_e2ee::loro_e2ee_core::kdf::Argon2idParams;
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
use loro_e2ee::loro_e2ee_core::protocol::ledger::evidence::{
    MemberEvidenceFields, sign_member_evidence_with_rnd,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::records::{
    Operation, hash_record_bytes, sign_ordinary_record_with_rng,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::replay::LedgerView;
use loro_e2ee::loro_e2ee_core::protocol::ledger::state_v7::encode_snapshot_v7;
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{KeyBundle, LedgerTip};
use loro_e2ee::loro_e2ee_core::protocol::pairing::{MemberOfferBodyV2, verify_member_offer_v2};
use loro_e2ee::{
    CrashPoint, CustodyContainer, CustodyScope, E2eeBackend, E2eeStore, KekCustody,
    SignedSnapshotRecord, SimControlCloud,
};
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;
use tempfile::TempDir;

fn assert_bytes_absent(haystack: &[u8], needle: &[u8], label: &str) {
    assert!(
        !haystack.windows(needle.len()).any(|w| w == needle),
        "{label}: unexpected plaintext bytes leaked on disk"
    );
}

#[tokio::test]
async fn loop_1_genesis_encrypted_content_sync_and_anti_downgrade() {
    tokio::time::pause();
    let tmp = TempDir::new().expect("tempdir");
    let cloud = Arc::new(SimControlCloud::default());
    let repo = Arc::new(SharedBlindRepo::open(tmp.path()));
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-sim-loop1".to_string());

    let admin = SimClientNode::create(
        "admin",
        tmp.path(),
        "alice@lody",
        Arc::clone(&cloud),
        &repo,
        Arc::clone(&clock),
        true,
        None,
    )
    .await;

    // 1. Owner A creates E2EE group.
    let member_id_hex = "11".repeat(16);
    let genesis_res = admin
        .exec_e2ee(
            &ws,
            "create_group",
            json!({ "userId": "alice@lody", "membershipId": member_id_hex }),
        )
        .await
        .expect("create_group");
    let genesis_hash = genesis_res["genesisHash"]
        .as_str()
        .expect("genesisHash")
        .to_string();
    assert_eq!(genesis_res["epoch"], 0);
    assert_eq!(genesis_res["state"]["phase"], "unlocked");

    // 2. Owner A creates encrypted TodayOutline content and writes via ExternalDocBridge.
    admin
        .runtime
        .set_active(Some(ws.clone()))
        .await
        .expect("set active");
    let date = parse_today_date("2026-12-11").expect("valid date");
    let doc_id = lody_client::today::get_today_doc_id("alice@lody", &date).expect("today doc id");
    admin
        .today
        .open_page(&ws.0, "alice@lody", date.as_str(), None)
        .expect("open today page");
    let secret_line_1 = "CONFIDENTIAL_SECRET_DIARY_ALPHA";
    let secret_line_2 = "SUB_TASK_SECRET_BETA";
    admin
        .today
        .run_command(
            &ws.0,
            "alice@lody",
            date.as_str(),
            TodayCommand::PasteText {
                position_kind: TodayPasteKind::PageStart,
                node_id: None,
                offset: None,
                text: format!("{secret_line_1}\n  {secret_line_2}"),
            },
        )
        .expect("paste today outline");
    let today_snapshot = admin
        .today
        .export_snapshot_bytes(&ws.0, "alice@lody", date.as_str())
        .expect("export today snapshot");

    admin
        .runtime
        .doc_bridge()
        .apply_local_update(&doc_id, today_snapshot)
        .await
        .expect("apply encrypted today snapshot");

    // 3. Verify real content-v1 ciphertext persisted on disk and zero plaintext leakage on disk.
    let frames = repo.frames_for_doc(&ws.0, &doc_id);
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0].0, 0);
    let frame_meta = inspect_content_frame(&frames[0].1, ContentPurpose::DocUpdate)
        .expect("valid content-v1 ciphertext frame");
    assert_eq!(frame_meta.version, 1);
    assert_eq!(frame_meta.epoch, 0);

    let blind_disk = repo.raw_disk_bytes();
    assert_bytes_absent(&blind_disk, secret_line_1.as_bytes(), "blind_repo.sqlite");
    assert_bytes_absent(&blind_disk, secret_line_2.as_bytes(), "blind_repo.sqlite");
    let e2ee_disk = admin.raw_store_bytes();
    assert_bytes_absent(&e2ee_disk, secret_line_1.as_bytes(), "e2ee_admin.sqlite");

    // 4. Verify decrypting back through doc_bridge reconstructs exact TodayOutline tree.
    let decrypted_bytes = admin
        .runtime
        .doc_bridge()
        .open_doc(&doc_id)
        .await
        .expect("open encrypted today doc");
    let opened_doc = LoroDoc::new();
    opened_doc
        .import(&decrypted_bytes)
        .expect("import decrypted loro doc");
    let opened_outline = TodayOutline::open(opened_doc);
    assert_eq!(
        render_today_outline(&opened_outline),
        format!("{secret_line_1}\n  {secret_line_2}")
    );

    // 5. Verify WorkspaceModePins anti-downgrade guard rejects plaintext downgrade.
    let downgrade_err = admin
        .runtime
        .execute(ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(ws.clone()),
            payload: json!({ "mode": "plaintext" }),
        })
        .await
        .expect_err("downgrade from encrypted to plaintext must fail");
    assert_eq!(downgrade_err.kind, PortErrorKind::Forbidden);

    let stub = PlaintextStubE2eeEngine::new();
    let enc_mode = WorkspaceSecurityMode::Encrypted {
        genesis_hash: genesis_hash.clone(),
    };
    let stub_enc_err = stub
        .verify_and_pin_mode(&ws, &enc_mode)
        .expect_err("plaintext stub refuses encrypted mode");
    assert_eq!(stub_enc_err.kind, PortErrorKind::CapabilityUnavailable);
    let stub_downgrade = stub
        .verify_and_pin_mode(&ws, &WorkspaceSecurityMode::Plaintext)
        .expect_err("plaintext stub retains encrypted pin and rejects downgrade");
    assert_eq!(stub_downgrade.kind, PortErrorKind::Forbidden);
}

#[tokio::test]
async fn loop_2_device_pairing_v2_and_historical_epoch_sync() {
    tokio::time::pause();
    let tmp = TempDir::new().expect("tempdir");
    let cloud = Arc::new(SimControlCloud::default());
    let repo = Arc::new(SharedBlindRepo::open(tmp.path()));
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-sim-loop2".to_string());

    let admin = SimClientNode::create(
        "admin",
        tmp.path(),
        "alice@lody",
        Arc::clone(&cloud),
        &repo,
        Arc::clone(&clock),
        true,
        None,
    )
    .await;
    let peer_b = SimClientNode::create(
        "device_b",
        tmp.path(),
        "alice@lody",
        Arc::clone(&cloud),
        &repo,
        Arc::clone(&clock),
        false,
        None,
    )
    .await;

    let member_id_hex = "11".repeat(16);
    let genesis_res = admin
        .exec_e2ee(
            &ws,
            "create_group",
            json!({ "userId": "alice@lody", "membershipId": member_id_hex }),
        )
        .await
        .expect("create_group");
    let genesis_hash = genesis_res["genesisHash"]
        .as_str()
        .expect("genesisHash")
        .to_string();

    // Write encrypted Today doc in Epoch 0, then rotate to Epoch 1 and write Epoch 1 update.
    admin
        .runtime
        .set_active(Some(ws.clone()))
        .await
        .expect("active");
    let doc_epoch0 = "today-alice-2026-12-10";
    let d0 = LoroDoc::new();
    let o0 = TodayOutline::open(d0.clone());
    o0.insert_first("EPOCH_0_DIARY_NOTE", None)
        .expect("insert epoch 0");
    admin
        .runtime
        .doc_bridge()
        .apply_local_update(doc_epoch0, d0.export(ExportMode::Snapshot).expect("snap0"))
        .await
        .expect("write epoch 0");

    let rot = admin
        .exec_e2ee(&ws, "rotate_epoch", json!({ "kind": "publish_epoch" }))
        .await
        .expect("rotate epoch 1");
    assert_eq!(rot["epoch"], 1);

    let doc_epoch1 = "today-alice-2026-12-11";
    let d1 = LoroDoc::new();
    let o1 = TodayOutline::open(d1.clone());
    o1.insert_first("EPOCH_1_DIARY_NOTE", None)
        .expect("insert epoch 1");
    admin
        .runtime
        .doc_bridge()
        .apply_local_update(doc_epoch1, d1.export(ExportMode::Snapshot).expect("snap1"))
        .await
        .expect("write epoch 1");

    // Device Pairing v2: Device B initiate -> Owner A approve -> Device B complete.
    let pair_init = peer_b
        .exec_e2ee(
            &ws,
            "pair_initiate",
            json!({
                "genesisHash": genesis_hash,
                "account": "alice@lody",
                "deviceName": "MacBook-Pro-B",
                "memberId": member_id_hex,
            }),
        )
        .await
        .expect("pair_initiate");
    let pairing_code = pair_init["pairingCode"].as_str().expect("pairingCode");

    let approved = admin
        .exec_e2ee(&ws, "pair_approve", json!({ "pairingCode": pairing_code }))
        .await
        .expect("pair_approve");
    assert_eq!(approved["approvedDeviceId"], pair_init["deviceId"]);

    let completed = peer_b
        .exec_e2ee(
            &ws,
            "pair_complete",
            json!({ "userId": "alice@lody", "memberId": member_id_hex }),
        )
        .await
        .expect("pair_complete");
    assert_eq!(completed["epoch"], 1);
    assert_eq!(completed["state"]["phase"], "unlocked");

    // Sync ledger & envelopes on B and verify both Epoch 0 and Epoch 1 are installed & readable!
    peer_b
        .exec_e2ee(&ws, "sync_ledger", json!({}))
        .await
        .expect("sync_ledger");
    peer_b
        .exec_e2ee(&ws, "sync_envelopes", json!({}))
        .await
        .expect("sync_envelopes");
    let b_state = peer_b
        .exec_e2ee(&ws, "get_state", json!({}))
        .await
        .expect("get_state B");
    let epochs = b_state["installedEpochs"].as_array().expect("epochs");
    assert!(epochs.contains(&json!(0)));
    assert!(epochs.contains(&json!(1)));

    // Security code match across A and B.
    let a_code = admin
        .exec_e2ee(&ws, "security_code", json!({}))
        .await
        .expect("security_code A");
    let b_code = peer_b
        .exec_e2ee(
            &ws,
            "security_code",
            json!({ "scannedCode": a_code["payload"] }),
        )
        .await
        .expect("security_code B");
    assert_eq!(b_code["comparison"]["kind"], "match");

    peer_b
        .runtime
        .set_active(Some(ws.clone()))
        .await
        .expect("B active");
    let dec0 = peer_b
        .runtime
        .doc_bridge()
        .open_doc(doc_epoch0)
        .await
        .expect("B opens epoch 0 doc");
    let dec1 = peer_b
        .runtime
        .doc_bridge()
        .open_doc(doc_epoch1)
        .await
        .expect("B opens epoch 1 doc");

    let check_d0 = LoroDoc::new();
    check_d0.import(&dec0).expect("import0");
    assert_eq!(
        render_today_outline(&TodayOutline::open(check_d0)),
        "EPOCH_0_DIARY_NOTE"
    );
    let check_d1 = LoroDoc::new();
    check_d1.import(&dec1).expect("import1");
    assert_eq!(
        render_today_outline(&TodayOutline::open(check_d1)),
        "EPOCH_1_DIARY_NOTE"
    );
}

#[tokio::test]
async fn loop_3_member_invite_admit_and_bidirectional_sync() {
    tokio::time::pause();
    let tmp = TempDir::new().expect("tempdir");
    let cloud = Arc::new(SimControlCloud::default());
    let repo = Arc::new(SharedBlindRepo::open(tmp.path()));
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-sim-loop3".to_string());

    let admin = SimClientNode::create(
        "admin",
        tmp.path(),
        "alice@lody",
        Arc::clone(&cloud),
        &repo,
        Arc::clone(&clock),
        true,
        None,
    )
    .await;
    let member_c = SimClientNode::create(
        "member_c",
        tmp.path(),
        "carol@lody",
        Arc::clone(&cloud),
        &repo,
        Arc::clone(&clock),
        true,
        None,
    )
    .await;

    let genesis_res = admin
        .exec_e2ee(&ws, "create_group", json!({ "userId": "alice@lody" }))
        .await
        .expect("create_group");
    let genesis_hex = genesis_res["genesisHash"]
        .as_str()
        .expect("genesisHash")
        .to_string();
    let genesis: [u8; 32] = hex::decode(&genesis_hex)
        .expect("hex")
        .try_into()
        .expect("32B");

    // Admin writes initial encrypted Today outline.
    admin
        .runtime
        .set_active(Some(ws.clone()))
        .await
        .expect("active");
    let shared_doc_id = "today-team-2026-12-11";
    let doc_a = LoroDoc::new();
    let out_a = TodayOutline::open(doc_a.clone());
    out_a
        .insert_first("ALICE_INITIAL_OUTLINE", None)
        .expect("insert A");
    admin
        .runtime
        .doc_bridge()
        .apply_local_update(
            shared_doc_id,
            doc_a.export(ExportMode::Snapshot).expect("snap A"),
        )
        .await
        .expect("A writes initial doc");

    // 1. Owner A generates Member Offer v2.
    let invite = admin
        .exec_e2ee(&ws, "invite_member", json!({ "mode": "link" }))
        .await
        .expect("invite_member");
    let offer_bytes = BASE64_STANDARD
        .decode(invite["offerCborB64"].as_str().expect("offerCborB64"))
        .expect("decode offer");
    let offer_sig = BASE64_STANDARD
        .decode(invite["signatureB64"].as_str().expect("signatureB64"))
        .expect("decode sig");
    let offer_body = MemberOfferBodyV2::decode(&offer_bytes).expect("decode MemberOfferBodyV2");
    assert_eq!(offer_body.genesis_hash, genesis);

    // Member C verifies offer signature against Owner A's control key on ledger.
    let page = cloud
        .fetch_ledger_events(&genesis, 0, 10)
        .await
        .expect("ledger");
    let refs: Vec<&[u8]> = page
        .events
        .iter()
        .map(|e| e.signed_event_cbor.as_slice())
        .collect();
    let tip_hash =
        hash_record_bytes(refs.last().expect("last"), &ProtocolProfile::LODY_V1).expect("hash");
    let ledger_view = LedgerView::verify_ledger(
        genesis,
        &refs,
        LedgerTip {
            head: tip_hash,
            length: refs.len() as u64,
        },
        &ProtocolProfile::LODY_V1,
    )
    .expect("verify ledger");
    let endorser = ledger_view
        .active_device(&offer_body.endorser_device_id)
        .expect("endorser active");
    verify_member_offer_v2(
        &offer_bytes,
        endorser.key_bundle.control_public_key(),
        &offer_sig,
    )
    .expect("verify member offer signature");

    // 2. Member C prepares its device secrets + evidence and Owner A admits Member C.
    let c_secrets = NodeDeviceSecrets {
        transport_seed: [0x31u8; 32],
        encryption_seed: [0x32u8; 32],
        signature_seed: [0x33u8; 32],
    };
    let c_id = c_secrets
        .derive_identity(&ProtocolProfile::LODY_V1)
        .expect("derive C");
    let c_kb = KeyBundle::from_parts(
        &c_id.control_public_key,
        &c_id.signing_public_key,
        &c_id.encryption_public_key,
        &c_id.transport_public_key,
    )
    .expect("kb C");
    let c_user: [u8; 32] = [0x44u8; 32];
    let c_req_id: [u8; 16] = [0x55u8; 16];
    let c_member_id: [u8; 16] = [0x66u8; 16];
    let (evidence, _) = sign_member_evidence_with_rnd(
        &c_secrets.signature_seed,
        &MemberEvidenceFields {
            genesis,
            request_id: c_req_id,
            user_id: c_user,
            key_bundle: c_kb.clone(),
            expires_at: None,
        },
        &[0x77u8; 32],
        &ProtocolProfile::LODY_V1,
    )
    .expect("sign member evidence");
    let kb_cbor = encode_key_bundle_cbor(&c_kb).expect("kb cbor");

    let admitted = admin
        .exec_e2ee(
            &ws,
            "admit_member",
            json!({
                "membershipId": hex::encode(c_member_id),
                "userId": hex::encode(c_user),
                "requestId": hex::encode(c_req_id),
                "keyBundleCborB64": BASE64_STANDARD.encode(kb_cbor),
                "evidenceCborB64": BASE64_STANDARD.encode(evidence),
            }),
        )
        .await
        .expect("admit_member");
    assert_eq!(admitted["membershipId"], hex::encode(c_member_id));

    // Publish epoch 1 so Member C receives its EpochEnvelopeV3 (and recovers epoch 0).
    let rot = admin
        .exec_e2ee(&ws, "rotate_epoch", json!({ "kind": "publish_epoch" }))
        .await
        .expect("rotate_epoch");
    assert_eq!(rot["epoch"], 1);

    // 3. Member C initializes local custody, unlocks, syncs ledger + envelopes, and edits bidirectionally!
    member_c
        .seed_custody_for_device(&ws, genesis, c_member_id, c_user, &c_secrets)
        .await;
    member_c
        .exec_e2ee(&ws, "unlock", json!({}))
        .await
        .expect("C unlock");
    member_c
        .exec_e2ee(&ws, "sync_ledger", json!({}))
        .await
        .expect("C sync_ledger");
    let c_env = member_c
        .exec_e2ee(&ws, "sync_envelopes", json!({}))
        .await
        .expect("C sync_envelopes");
    assert_eq!(c_env["state"]["phase"], "unlocked");
    let c_epochs = c_env["state"]["installedEpochs"]
        .as_array()
        .expect("C installedEpochs");
    assert!(c_epochs.contains(&json!(0)));
    assert!(c_epochs.contains(&json!(1)));

    // Member C reads Owner A's encrypted doc, appends a note, and seals back under Epoch 1.
    member_c
        .runtime
        .set_active(Some(ws.clone()))
        .await
        .expect("C active");
    let c_read_bytes = member_c
        .runtime
        .doc_bridge()
        .open_doc(shared_doc_id)
        .await
        .expect("C opens A's encrypted doc");
    let doc_c = LoroDoc::new();
    doc_c.import(&c_read_bytes).expect("C import");
    let out_c = TodayOutline::open(doc_c.clone());
    assert_eq!(render_today_outline(&out_c), "ALICE_INITIAL_OUTLINE");

    let vv_before_c = doc_c.oplog_vv();
    out_c
        .insert_first("CAROL_BIDIRECTIONAL_REPLY", None)
        .expect("C insert");
    let c_delta = doc_c
        .export(ExportMode::updates(&vv_before_c))
        .expect("C export delta");
    member_c
        .runtime
        .doc_bridge()
        .apply_local_update(shared_doc_id, c_delta)
        .await
        .expect("C seals update");

    // Owner A reads Member C's bidirectional update!
    let a_read_back = admin
        .runtime
        .doc_bridge()
        .open_doc(shared_doc_id)
        .await
        .expect("A opens merged doc");
    let doc_a_merged = LoroDoc::new();
    doc_a_merged.import(&a_read_back).expect("A import merged");
    let rendered = render_today_outline(&TodayOutline::open(doc_a_merged));
    assert!(rendered.contains("ALICE_INITIAL_OUTLINE"));
    assert!(rendered.contains("CAROL_BIDIRECTIONAL_REPLY"));
}

#[tokio::test]
async fn loop_4_epoch_rotation_crash_recovery_write_grace_and_clock_rollback() {
    tokio::time::pause();
    let tmp = TempDir::new().expect("tempdir");
    let cloud = Arc::new(SimControlCloud::default());
    let repo = Arc::new(SharedBlindRepo::open(tmp.path()));
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-sim-loop4".to_string());

    let admin = SimClientNode::create(
        "admin",
        tmp.path(),
        "alice@lody",
        Arc::clone(&cloud),
        &repo,
        Arc::clone(&clock),
        true,
        None,
    )
    .await;
    let peer_b = SimClientNode::create(
        "device_b",
        tmp.path(),
        "alice@lody",
        Arc::clone(&cloud),
        &repo,
        Arc::clone(&clock),
        false,
        None,
    )
    .await;

    let member_id_hex = "11".repeat(16);
    let genesis_res = admin
        .exec_e2ee(
            &ws,
            "create_group",
            json!({ "userId": "alice@lody", "membershipId": member_id_hex }),
        )
        .await
        .expect("create_group");
    let genesis_hash = genesis_res["genesisHash"]
        .as_str()
        .expect("genesisHash")
        .to_string();
    let genesis: [u8; 32] = hex::decode(&genesis_hash)
        .expect("hex")
        .try_into()
        .expect("32B");

    // Pair Device B at Epoch 0.
    let pair_init = peer_b
        .exec_e2ee(
            &ws,
            "pair_initiate",
            json!({
                "genesisHash": genesis_hash,
                "account": "alice@lody",
                "deviceName": "iPad-B",
                "memberId": member_id_hex,
            }),
        )
        .await
        .expect("pair_initiate");
    admin
        .exec_e2ee(
            &ws,
            "pair_approve",
            json!({ "pairingCode": pair_init["pairingCode"] }),
        )
        .await
        .expect("pair_approve");
    peer_b
        .exec_e2ee(
            &ws,
            "pair_complete",
            json!({ "userId": "alice@lody", "memberId": member_id_hex }),
        )
        .await
        .expect("pair_complete");
    admin
        .exec_e2ee(&ws, "sync_ledger", json!({}))
        .await
        .expect("admin sync_ledger");

    // 1. Inject StageAfterSaveTokenBeforeCommit crash on Admin -> restart -> resume_pending_rotations!
    admin.exec_e2ee(&ws, "lock", json!({})).await.expect("lock");
    admin
        .exec_e2ee(&ws, "unlock", json!({}))
        .await
        .expect("unlock");
    let admin_rt_direct = loro_e2ee::E2eeRuntime::for_group(
        loro_e2ee::E2eeRuntimeConfig::new(
            lody_core::ServerId::official_cloud().as_str(),
            ws.0.clone(),
            Arc::new(
                lody_client::ControlBackendE2eeAdapter::from_control_backend(common::make_backend(
                    "alice@lody",
                ))
                .with_blind_backend(Arc::clone(&cloud) as Arc<dyn E2eeBackend>),
            ),
            Arc::clone(&admin.store) as Arc<dyn E2eeStore>,
            Arc::new(lody_client::HostBridgeKekAdapter::new(
                Arc::new(common::SimHostBridge {
                    token: None,
                    kek: Arc::clone(&admin.kek),
                    passkey: common::MockPasskeyPort,
                }),
                ws.0.clone(),
                "lody-host-kek",
            )),
            Arc::clone(admin.engine.keyring_sync()) as Arc<dyn loro_e2ee::KeyringSync>,
        ),
        genesis,
    );
    admin_rt_direct.unlock().await.expect("direct unlock");
    admin_rt_direct.inject_crash_point(CrashPoint::StageAfterSaveTokenBeforeCommit);
    let crash_err = Box::pin(admin_rt_direct.rotate_epoch(loro_e2ee::RotationKind::PublishEpoch))
        .await
        .expect_err("injected crash before commit");
    assert_eq!(
        crash_err,
        loro_e2ee::RuntimeError::FaultInjected(CrashPoint::StageAfterSaveTokenBeforeCommit)
    );

    // Restart Owner A over the exact same SqliteE2eeStore and call resume_pending_rotations!
    let admin_restarted = admin.restart(&repo, None).await;
    admin_restarted
        .exec_e2ee(&ws, "unlock", json!({ "genesisHash": genesis_hash }))
        .await
        .expect("unlock after crash");
    let resumed = admin_restarted
        .exec_e2ee(&ws, "resume_pending_rotations", json!({}))
        .await
        .expect("resume_pending_rotations");
    assert_eq!(resumed["completedEpochs"], json!([1]));
    assert_eq!(resumed["state"]["epoch"], 1);

    // 2. Device B syncs ledger ONLY (missing epoch 1 envelope -> enters 15m write grace).
    let b_sync = peer_b
        .exec_e2ee(&ws, "sync_ledger", json!({}))
        .await
        .expect("B sync_ledger");
    assert_eq!(b_sync["epoch"], 1);
    assert_eq!(b_sync["state"]["awaitingKeys"], true);
    assert_eq!(b_sync["state"]["inWriteGrace"], true);
    assert!(
        b_sync["state"]["writeGraceDeadlineMs"].as_u64().is_some(),
        "RT-7: writeGraceDeadlineMs must be exposed while in write grace"
    );

    peer_b
        .runtime
        .set_active(Some(ws.clone()))
        .await
        .expect("B active");
    // Advance 899_999 ms (just under 15m) -> grace write via fallback Epoch 0 succeeds.
    clock.advance(Duration::from_millis(899_999)).await;
    peer_b
        .runtime
        .doc_bridge()
        .apply_local_update("today-grace-doc", vec![1, 2, 3])
        .await
        .expect("write allowed within 15m grace");

    // 3. Wall-clock rollback -> immediate fail-closed!
    // `sync_ledger` observed Epoch 1 at `saved_wall_ms - 899_999`; rolling back before that
    // recorded observation triggers immediate `wall_rollback` -> `sealing_held`.
    let saved_wall_ms = clock.now_epoch_ms().as_u64();
    clock.set_epoch_ms(saved_wall_ms.saturating_sub(910_000));
    let wall_rb_err = peer_b
        .runtime
        .doc_bridge()
        .apply_local_update("today-grace-doc", vec![4, 5])
        .await
        .expect_err("wall-clock rollback must fail closed immediately");
    assert_eq!(wall_rb_err.kind, PortErrorKind::Forbidden);
    assert!(wall_rb_err.message.starts_with(E2EE_REASON_SEALING_HELD));
    // Restore wall clock forward -> grace still active until 15m mark.
    clock.set_epoch_ms(saved_wall_ms);

    // 4. Monotonic-clock rollback -> immediate fail-closed!
    let b_state_ok = peer_b
        .exec_e2ee(&ws, "get_state", json!({}))
        .await
        .expect("B get_state records last_monotonic_ms");
    assert_eq!(b_state_ok["sealingHeld"], false);
    clock.set_monotonic_rewind_ms(50_000);
    let mono_rb_err = peer_b
        .runtime
        .doc_bridge()
        .apply_local_update("today-grace-doc", vec![6, 7])
        .await
        .expect_err("monotonic-clock rollback must fail closed immediately");
    assert_eq!(mono_rb_err.kind, PortErrorKind::Forbidden);
    assert!(mono_rb_err.message.starts_with(E2EE_REASON_SEALING_HELD));
    clock.set_monotonic_rewind_ms(0);

    // 5. Advance 1 ms to reach 900_000 ms (15m) -> sealing_held blocks writes while reads stay open!
    clock.advance(Duration::from_millis(1)).await;
    let expired_err = peer_b
        .runtime
        .doc_bridge()
        .apply_local_update("today-grace-doc", vec![8, 9])
        .await
        .expect_err("15m expiry must trigger sealing_held");
    assert_eq!(expired_err.kind, PortErrorKind::Forbidden);
    assert!(expired_err.message.starts_with(E2EE_REASON_SEALING_HELD));

    let read_still_open = peer_b
        .runtime
        .doc_bridge()
        .open_doc("today-grace-doc")
        .await
        .expect("reads remain open during sealing_held");
    assert_eq!(read_still_open, vec![1, 2, 3]);

    // 6. Sync envelopes -> installs Epoch 1, clears grace, unlocks sealing!
    let env_res = peer_b
        .exec_e2ee(&ws, "sync_envelopes", json!({}))
        .await
        .expect("B sync_envelopes");
    assert_eq!(env_res["state"]["phase"], "unlocked");
    assert_eq!(env_res["state"]["sealingHeld"], false);
    assert!(env_res["state"]["writeGraceDeadlineMs"].is_null());
    peer_b
        .runtime
        .doc_bridge()
        .apply_local_update("today-grace-doc", vec![10, 11])
        .await
        .expect("sealing unlocked after sync_envelopes");
}

#[tokio::test]
async fn loop_5_recovery_vault_v1_multi_slot_restore_and_last_method_guard() {
    tokio::time::pause();
    let tmp = TempDir::new().expect("tempdir");
    let cloud = Arc::new(SimControlCloud::default());
    let repo = Arc::new(SharedBlindRepo::open(tmp.path()));
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-sim-loop5".to_string());

    let admin = SimClientNode::create(
        "admin",
        tmp.path(),
        "alice@lody",
        Arc::clone(&cloud),
        &repo,
        Arc::clone(&clock),
        true,
        None,
    )
    .await;

    let member_id_hex = "11".repeat(16);
    let genesis_res = admin
        .exec_e2ee(
            &ws,
            "create_group",
            json!({ "userId": "alice@lody", "membershipId": member_id_hex }),
        )
        .await
        .expect("create_group");
    let genesis_hex = genesis_res["genesisHash"]
        .as_str()
        .expect("genesisHash")
        .to_string();
    let genesis: [u8; 32] = hex::decode(&genesis_hex)
        .expect("hex")
        .try_into()
        .expect("32B");

    // Write encrypted Today data in epoch 0, rotate to epoch 1, write more Today data.
    admin
        .runtime
        .set_active(Some(ws.clone()))
        .await
        .expect("active");
    let doc_id = "today-alice-2026-12-11";
    let d0 = LoroDoc::new();
    let o0 = TodayOutline::open(d0.clone());
    o0.insert_first("VAULT_RECOVERABLE_NOTE_EPOCH_0", None)
        .expect("insert 0");
    admin
        .runtime
        .doc_bridge()
        .apply_local_update(doc_id, d0.export(ExportMode::Snapshot).expect("snap0"))
        .await
        .expect("apply 0");

    admin
        .exec_e2ee(&ws, "rotate_epoch", json!({ "kind": "publish_epoch" }))
        .await
        .expect("rotate 1");
    let vv0 = d0.oplog_vv();
    o0.insert_first("VAULT_RECOVERABLE_NOTE_EPOCH_1", None)
        .expect("insert 1");
    admin
        .runtime
        .doc_bridge()
        .apply_local_update(doc_id, d0.export(ExportMode::updates(&vv0)).expect("upd1"))
        .await
        .expect("apply 1");

    let ledger_page = cloud
        .fetch_ledger_events(&genesis, 0, 5)
        .await
        .expect("ledger");
    let genesis_rec_b64 = BASE64_STANDARD.encode(&ledger_page.events[0].signed_event_cbor);

    // 1. Owner A creates password Recovery Vault, adds passkey slot, and seals workspace entry.
    let vault_pw = admin
        .exec_e2ee(
            &ws,
            "vault_create",
            json!({
                "kind": "password",
                "password": "correct-horse-battery-staple",
                "kdfParams": {
                    "memCostKib": 19456,
                    "timeCost": 2,
                    "parallelism": 1,
                },
            }),
        )
        .await
        .expect("vault_create password");
    let pw_vault_id = vault_pw["vaultId"]
        .as_str()
        .expect("pw vaultId")
        .to_string();

    let cred_id = "Y3JlZC1zaW0tdmF1bHQtMQ";
    let prf_b64 = BASE64_STANDARD.encode([0x88u8; 32]);
    let added_pk = admin
        .exec_e2ee(
            &ws,
            "vault_add_slot",
            json!({
                "kind": "passkey",
                "label": "Hardware Key",
                "credentialId": cred_id,
                "prfEnabled": true,
                "userVerified": true,
                "prfFirstB64": prf_b64,
            }),
        )
        .await
        .expect("vault_add_slot passkey");
    assert_eq!(added_pk["added"], true);

    let sealed_pw_entry = admin
        .exec_e2ee(
            &ws,
            "vault_add_slot",
            json!({
                "kind": "workspace_entry",
                "genesisRecordB64": genesis_rec_b64,
            }),
        )
        .await
        .expect("seal workspace into password+passkey vault");
    let pw_entry_id = sealed_pw_entry["entryId"]
        .as_str()
        .expect("entryId")
        .to_string();

    // Also create a recovery-file vault and seal the workspace entry into it.
    let vault_file = admin
        .exec_e2ee(&ws, "vault_create", json!({ "kind": "file" }))
        .await
        .expect("vault_create file");
    let file_vault_id = vault_file["vaultId"]
        .as_str()
        .expect("file vaultId")
        .to_string();
    let file_b64 = vault_file["recoveryFileB64"]
        .as_str()
        .expect("recoveryFileB64")
        .to_string();
    let sealed_file_entry = admin
        .exec_e2ee(
            &ws,
            "vault_add_slot",
            json!({
                "kind": "workspace_entry",
                "genesisRecordB64": genesis_rec_b64,
            }),
        )
        .await
        .expect("seal workspace into file vault");
    let file_entry_id = sealed_file_entry["entryId"]
        .as_str()
        .expect("file entryId")
        .to_string();

    // 2. Brand-new empty Device D restores via `vault_unlock` (file vault + password/passkey vault)!
    let device_d = SimClientNode::create(
        "device_d",
        tmp.path(),
        "alice@lody",
        Arc::clone(&cloud),
        &repo,
        Arc::clone(&clock),
        true,
        None,
    )
    .await;

    // Verify recovery-file unlock on fresh empty Device D.
    let file_unlock = device_d
        .exec_e2ee(
            &ws,
            "vault_unlock",
            json!({
                "vaultId": file_vault_id,
                "recoveryFileB64": file_b64,
                "openEntryId": file_entry_id,
            }),
        )
        .await
        .expect("D vault_unlock with recovery file");
    assert_eq!(file_unlock["unlocked"], true);
    assert_eq!(file_unlock["openedPackage"]["genesisHash"], genesis_hex);

    // Unlock password+passkey vault on Device D, extract full RecoveryPackageV2, and restore workspace!
    let pw_unlock = device_d
        .exec_e2ee(
            &ws,
            "vault_unlock",
            json!({
                "vaultId": pw_vault_id,
                "password": "correct-horse-battery-staple",
                "openEntryId": pw_entry_id,
            }),
        )
        .await
        .expect("D vault_unlock with password");
    assert_eq!(pw_unlock["unlocked"], true);

    // Open full RecoveryPackageV2 via E2eeRuntime on Device D to obtain recovered secrets.
    let d_rt_direct = loro_e2ee::E2eeRuntime::for_group(
        loro_e2ee::E2eeRuntimeConfig::new(
            lody_core::ServerId::official_cloud().as_str(),
            ws.0.clone(),
            Arc::new(
                lody_client::ControlBackendE2eeAdapter::from_control_backend(common::make_backend(
                    "alice@lody",
                ))
                .with_blind_backend(Arc::clone(&cloud) as Arc<dyn E2eeBackend>),
            ),
            Arc::clone(&device_d.store) as Arc<dyn E2eeStore>,
            Arc::new(lody_client::HostBridgeKekAdapter::new(
                Arc::new(common::SimHostBridge {
                    token: None,
                    kek: Arc::clone(&device_d.kek),
                    passkey: common::MockPasskeyPort,
                }),
                ws.0.clone(),
                "lody-host-kek",
            )),
            Arc::clone(device_d.engine.keyring_sync()) as Arc<dyn loro_e2ee::KeyringSync>,
        ),
        genesis,
    );
    let locator = common::test_profile().recovery_service_locator();
    d_rt_direct
        .unlock_recovery_vault_with_password(&pw_vault_id, &locator, "correct-horse-battery-staple")
        .await
        .expect("D direct vault unlock");
    let pkg = d_rt_direct
        .open_group_from_recovery_vault(&pw_entry_id)
        .await
        .expect("open RecoveryPackageV2");
    assert_eq!(pkg.genesis, genesis_hex);
    let recovered_secrets = NodeDeviceSecrets {
        transport_seed: pkg.transport_private[16..48]
            .try_into()
            .expect("32B transport seed"),
        encryption_seed: pkg.encryption_private,
        signature_seed: pkg.signature_seed,
    };
    let member_id: [u8; 16] = hex::decode(&pkg.membership_id)
        .expect("hex")
        .try_into()
        .expect("16B");
    let mut alice_uid = [0u8; 32];
    let admin_state = admin
        .store
        .load(&CustodyScope {
            server_id: lody_core::ServerId::official_cloud().as_str().to_string(),
            group_id: genesis,
        })
        .await
        .expect("load admin state")
        .expect("admin state present");
    let admin_container =
        loro_e2ee::CustodyContainer::decode(&admin_state.custody_blob).expect("decode container");
    alice_uid.copy_from_slice(&admin_container.user_id);

    device_d
        .seed_custody_for_device(&ws, genesis, member_id, alice_uid, &recovered_secrets)
        .await;
    device_d
        .exec_e2ee(&ws, "unlock", json!({}))
        .await
        .expect("D unlock");
    device_d
        .exec_e2ee(&ws, "sync_ledger", json!({}))
        .await
        .expect("D sync_ledger");
    let d_env = device_d
        .exec_e2ee(&ws, "sync_envelopes", json!({}))
        .await
        .expect("D sync_envelopes");
    assert_eq!(d_env["state"]["phase"], "unlocked");
    let d_epochs = d_env["state"]["installedEpochs"]
        .as_array()
        .expect("epochs");
    assert!(d_epochs.contains(&json!(0)));
    assert!(d_epochs.contains(&json!(1)));

    device_d
        .runtime
        .set_active(Some(ws.clone()))
        .await
        .expect("D active");
    let d_doc_bytes = device_d
        .runtime
        .doc_bridge()
        .open_doc(doc_id)
        .await
        .expect("D decrypts full workspace data");
    let d_doc = LoroDoc::new();
    d_doc.import(&d_doc_bytes).expect("D import");
    let d_rendered = render_today_outline(&TodayOutline::open(d_doc));
    assert!(d_rendered.contains("VAULT_RECOVERABLE_NOTE_EPOCH_0"));
    assert!(d_rendered.contains("VAULT_RECOVERABLE_NOTE_EPOCH_1"));

    // 3. Slot removal: unlock vault on the group-bound runtime, then verify removing
    // penultimate slot (password) succeeds while removing last slot (passkey) fails closed!
    device_d
        .exec_e2ee(
            &ws,
            "vault_unlock",
            json!({
                "vaultId": pw_vault_id,
                "password": "correct-horse-battery-staple",
            }),
        )
        .await
        .expect("re-unlock vault on bound runtime before slot removal");
    let removed_pw = device_d
        .exec_e2ee(&ws, "vault_remove_slot", json!({ "slotKind": "password" }))
        .await
        .expect("removing penultimate slot succeeds");
    assert_eq!(removed_pw["removed"], true);

    let last_slot_err = device_d
        .exec_e2ee(
            &ws,
            "vault_remove_slot",
            json!({ "slotKind": "passkey", "credentialId": cred_id }),
        )
        .await
        .expect_err("removing last remaining unlock method must fail closed");
    assert!(matches!(
        last_slot_err.kind,
        PortErrorKind::Forbidden | PortErrorKind::Internal
    ));

    // Remaining passkey slot still unlocks the vault cleanly.
    let pk_unlock = device_d
        .exec_e2ee(
            &ws,
            "vault_unlock",
            json!({
                "vaultId": pw_vault_id,
                "passkey": {
                    "credentialId": cred_id,
                    "userVerified": true,
                    "prfFirstB64": prf_b64,
                },
                "openEntryId": pw_entry_id,
            }),
        )
        .await
        .expect("passkey unlock still works");
    assert_eq!(pk_unlock["unlocked"], true);

    assert!(Argon2idParams::recovery_vault_v1().m_cost_kib >= 19456);
}

#[tokio::test]
async fn loop_6_device_revoke_member_remove_pending_wipe_and_upgrade_required_recovery() {
    tokio::time::pause();
    let tmp = TempDir::new().expect("tempdir");
    let cloud = Arc::new(SimControlCloud::default());
    let repo = Arc::new(SharedBlindRepo::open(tmp.path()));
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-sim-loop6".to_string());

    let admin = SimClientNode::create(
        "admin",
        tmp.path(),
        "alice@lody",
        Arc::clone(&cloud),
        &repo,
        Arc::clone(&clock),
        true,
        None,
    )
    .await;
    let peer_b = SimClientNode::create(
        "device_b",
        tmp.path(),
        "alice@lody",
        Arc::clone(&cloud),
        &repo,
        Arc::clone(&clock),
        false,
        None,
    )
    .await;
    let member_c = SimClientNode::create(
        "member_c",
        tmp.path(),
        "carol@lody",
        Arc::clone(&cloud),
        &repo,
        Arc::clone(&clock),
        true,
        None,
    )
    .await;

    let mut admin_events = admin
        .runtime
        .subscribe_events()
        .await
        .expect("admin events");

    let owner_member_hex = "11".repeat(16);
    let genesis_res = admin
        .exec_e2ee(
            &ws,
            "create_group",
            json!({ "userId": "alice@lody", "membershipId": owner_member_hex }),
        )
        .await
        .expect("create_group");
    let genesis_hash = genesis_res["genesisHash"]
        .as_str()
        .expect("genesisHash")
        .to_string();
    let genesis: [u8; 32] = hex::decode(&genesis_hash)
        .expect("hex")
        .try_into()
        .expect("32B");

    // Pair Device B.
    let pair_init = peer_b
        .exec_e2ee(
            &ws,
            "pair_initiate",
            json!({
                "genesisHash": genesis_hash,
                "account": "alice@lody",
                "deviceName": "iPhone-B",
                "memberId": owner_member_hex,
            }),
        )
        .await
        .expect("pair_initiate");
    let peer_b_dev_id = pair_init["deviceId"].as_str().expect("B devId").to_string();
    admin
        .exec_e2ee(
            &ws,
            "pair_approve",
            json!({ "pairingCode": pair_init["pairingCode"] }),
        )
        .await
        .expect("pair_approve");
    peer_b
        .exec_e2ee(
            &ws,
            "pair_complete",
            json!({ "userId": "alice@lody", "memberId": owner_member_hex }),
        )
        .await
        .expect("pair_complete");
    admin
        .exec_e2ee(&ws, "sync_ledger", json!({}))
        .await
        .expect("admin sync");

    // Admit Member C.
    let c_secrets = NodeDeviceSecrets {
        transport_seed: [0x31u8; 32],
        encryption_seed: [0x32u8; 32],
        signature_seed: [0x33u8; 32],
    };
    let c_id = c_secrets
        .derive_identity(&ProtocolProfile::LODY_V1)
        .expect("derive C");
    let c_kb = KeyBundle::from_parts(
        &c_id.control_public_key,
        &c_id.signing_public_key,
        &c_id.encryption_public_key,
        &c_id.transport_public_key,
    )
    .expect("kb C");
    let c_user = [0x44u8; 32];
    let c_req = [0x55u8; 16];
    let c_member = [0x66u8; 16];
    let c_member_hex = hex::encode(c_member);
    let (c_ev, _) = sign_member_evidence_with_rnd(
        &c_secrets.signature_seed,
        &MemberEvidenceFields {
            genesis,
            request_id: c_req,
            user_id: c_user,
            key_bundle: c_kb.clone(),
            expires_at: None,
        },
        &[0x77u8; 32],
        &ProtocolProfile::LODY_V1,
    )
    .expect("sign C evidence");
    admin
        .exec_e2ee(
            &ws,
            "admit_member",
            json!({
                "membershipId": c_member_hex,
                "userId": hex::encode(c_user),
                "requestId": hex::encode(c_req),
                "keyBundleCborB64": BASE64_STANDARD.encode(encode_key_bundle_cbor(&c_kb).expect("cbor")),
                "evidenceCborB64": BASE64_STANDARD.encode(c_ev),
            }),
        )
        .await
        .expect("admit_member");
    admin
        .exec_e2ee(&ws, "rotate_epoch", json!({ "kind": "publish_epoch" }))
        .await
        .expect("rotate 1");

    member_c
        .seed_custody_for_device(&ws, genesis, c_member, c_user, &c_secrets)
        .await;
    member_c
        .exec_e2ee(&ws, "unlock", json!({}))
        .await
        .expect("C unlock");
    member_c
        .exec_e2ee(&ws, "sync_ledger", json!({}))
        .await
        .expect("C sync_ledger");
    member_c
        .exec_e2ee(&ws, "sync_envelopes", json!({}))
        .await
        .expect("C sync_envelopes");
    assert!(member_c.has_namespace(&ws));
    assert!(peer_b.has_namespace(&ws));

    // Write encrypted baseline doc before revocations.
    admin
        .runtime
        .set_active(Some(ws.clone()))
        .await
        .expect("A active");
    admin
        .runtime
        .doc_bridge()
        .apply_local_update("today-loop6", vec![42, 43, 44])
        .await
        .expect("A write");

    // 1. Revoke Device B and Remove Member C -> both enter pending_wipe -> complete_pending_wipe!
    let rev_b = admin
        .exec_e2ee(
            &ws,
            "revoke_device",
            json!({ "targetDeviceId": peer_b_dev_id }),
        )
        .await
        .expect("revoke_device B");
    assert_eq!(rev_b["epoch"], 2);

    let rem_c = admin
        .exec_e2ee(
            &ws,
            "remove_member",
            json!({ "membershipId": c_member_hex }),
        )
        .await
        .expect("remove_member C");
    assert_eq!(rem_c["epoch"], 3);

    let b_wipe = peer_b
        .exec_e2ee(&ws, "sync_ledger", json!({}))
        .await
        .expect_err("revoked B triggers pending_wipe");
    assert_eq!(b_wipe.kind, PortErrorKind::Forbidden);
    assert!(b_wipe.message.starts_with(E2EE_REASON_PENDING_WIPE));
    assert!(peer_b.repo_log.lock().dropped_namespaces.contains(&ws.0));
    assert!(!peer_b.has_namespace(&ws));
    assert!(peer_b.kek.deleted.lock().iter().any(|(ns, _)| ns == &ws.0));

    let c_wipe = member_c
        .exec_e2ee(&ws, "sync_ledger", json!({}))
        .await
        .expect_err("removed C triggers pending_wipe");
    assert_eq!(c_wipe.kind, PortErrorKind::Forbidden);
    assert!(c_wipe.message.starts_with(E2EE_REASON_PENDING_WIPE));
    assert!(member_c.repo_log.lock().dropped_namespaces.contains(&ws.0));
    assert!(!member_c.has_namespace(&ws));

    let b_state = peer_b
        .exec_e2ee(&ws, "get_state", json!({}))
        .await
        .expect("B get_state");
    assert_eq!(b_state["wipeReason"], "device_revoked");
    let c_state = member_c
        .exec_e2ee(&ws, "get_state", json!({}))
        .await
        .expect("C get_state");
    assert_eq!(c_state["wipeReason"], "member_removed");

    peer_b
        .exec_e2ee(&ws, "complete_pending_wipe", json!({}))
        .await
        .expect("B complete_pending_wipe");
    member_c
        .exec_e2ee(&ws, "complete_pending_wipe", json!({}))
        .await
        .expect("C complete_pending_wipe");

    // Verify unlock after complete_pending_wipe fails closed and SQLite custody is wiped.
    let b_unlock_after = peer_b
        .exec_e2ee(&ws, "unlock", json!({}))
        .await
        .expect_err("B unlock after wipe fails");
    assert_eq!(b_unlock_after.kind, PortErrorKind::Forbidden);
    assert!(b_unlock_after.message.starts_with(E2EE_REASON_PENDING_WIPE));
    let c_unlock_after = member_c
        .exec_e2ee(&ws, "unlock", json!({}))
        .await
        .expect_err("C unlock after wipe fails");
    assert_eq!(c_unlock_after.kind, PortErrorKind::Forbidden);
    assert!(c_unlock_after.message.starts_with(E2EE_REASON_PENDING_WIPE));
    let wiped_b_row = peer_b
        .store
        .load(&CustodyScope {
            server_id: lody_core::ServerId::official_cloud().as_str().to_string(),
            group_id: genesis,
        })
        .await
        .expect("load B store")
        .expect("wiped tombstone row retained");
    assert!(wiped_b_row.custody_blob.is_empty());
    assert!(wiped_b_row.ledger_checkpoint_cbor.is_empty());
    assert!(wiped_b_row.safety_flags.pending_wipe.is_none());
    assert_eq!(
        wiped_b_row.safety_flags.wiped_reason,
        Some(loro_e2ee::WipeReason::DeviceRevoked)
    );
    assert_eq!(
        wiped_b_row.safety_flags.effective_wipe_reason(),
        Some(loro_e2ee::WipeReason::DeviceRevoked)
    );

    // 2. Red Line 3: Append signed DeclareCapabilities([1, 2, 99]) record at exact (pos, head) -> physical upgrade_required halt!
    let page = cloud
        .fetch_ledger_events(&genesis, 0, 100)
        .await
        .expect("ledger");
    let refs: Vec<&[u8]> = page
        .events
        .iter()
        .map(|e| e.signed_event_cbor.as_slice())
        .collect();
    let tip_hash =
        hash_record_bytes(refs.last().expect("last"), &ProtocolProfile::LODY_V1).expect("hash");
    let view = LedgerView::verify_ledger(
        genesis,
        &refs,
        LedgerTip {
            head: tip_hash,
            length: refs.len() as u64,
        },
        &ProtocolProfile::LODY_V1,
    )
    .expect("verify");
    let tables = view.tables().expect("tables");
    let next_pos = refs.len() as u64;

    let admin_scope = CustodyScope {
        server_id: lody_core::ServerId::official_cloud().as_str().to_string(),
        group_id: genesis,
    };
    let admin_stored = admin
        .store
        .load(&admin_scope)
        .await
        .expect("load admin store")
        .expect("admin custody state");
    let admin_container =
        CustodyContainer::decode(&admin_stored.custody_blob).expect("decode admin custody");
    let admin_kek_adapter = HostBridgeKekAdapter::new(
        Arc::new(common::SimHostBridge {
            token: None,
            kek: Arc::clone(&admin.kek),
            passkey: common::MockPasskeyPort,
        }) as Arc<dyn ClientHostBridge>,
        ws.0.clone(),
        "lody-host-kek",
    );
    let admin_aad =
        loro_e2ee::custody_kek_aad(&admin_scope, &admin_container.device_id).expect("aad");
    let admin_dek = admin_kek_adapter
        .unwrap_kek(
            &admin_container.key_id,
            &admin_aad,
            &admin_container.wrapped_dek,
        )
        .await
        .expect("unwrap admin dek");
    let (admin_secrets, _) = loro_e2ee::custody::open_device_secrets(
        &admin_dek,
        &genesis,
        loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceKind::Personal,
        &ProtocolProfile::LODY_V1,
        &admin_container.encrypted_device_blob,
    )
    .expect("open admin device secrets");

    let mut rng = OsCryptoRng;
    let (cap_rec_cbor, _cap_rec_hash) = sign_ordinary_record_with_rng(
        &admin_secrets.signature_seed,
        &admin_container.device_id,
        &tip_hash,
        &Operation::DeclareCapabilities {
            capabilities: vec![1, 2, 99],
        },
        &mut rng,
        &ProtocolProfile::LODY_V1,
    )
    .expect("sign DeclareCapabilities");

    cloud
        .append_ledger_event(&genesis, next_pos, cap_rec_cbor)
        .await
        .expect("append future capability record");

    let upg_err = admin
        .exec_e2ee(&ws, "sync_ledger", json!({}))
        .await
        .expect_err("unsupported cap triggers upgrade_required");
    assert_eq!(upg_err.kind, PortErrorKind::Forbidden);
    assert!(upg_err.message.starts_with(E2EE_REASON_UPGRADE_REQUIRED));
    assert!(admin.is_receiving_held(&ws));

    let halted_state = admin
        .exec_e2ee(&ws, "get_state", json!({}))
        .await
        .expect("get_state halted");
    assert_eq!(halted_state["phase"], "upgrade_required");
    assert_eq!(halted_state["sealingHeld"], true);
    assert_eq!(halted_state["receivingHeld"], true);

    // Physical pull and seal are both blocked while upgrade_required is active.
    let read_blocked = admin
        .runtime
        .doc_bridge()
        .open_doc("today-loop6")
        .await
        .expect_err("receiving_held blocks doc_bridge open_doc");
    assert_eq!(read_blocked.kind, PortErrorKind::Forbidden);
    let write_blocked = admin
        .runtime
        .doc_bridge()
        .apply_local_update("today-loop6", vec![99])
        .await
        .expect_err("sealing_held blocks doc_bridge apply_local_update");
    assert_eq!(write_blocked.kind, PortErrorKind::Forbidden);

    // Restart with old client + decoy snapshot at DIFFERENT (pos, head) -> remains physically halted!
    let mut wrong_tables = tables.clone();
    wrong_tables.position = next_pos + 5;
    wrong_tables.head = [0x99u8; 32];
    wrong_tables.capabilities = vec![1, 2, 99];
    let wrong_snap =
        encode_snapshot_v7(&wrong_tables, None, &ProtocolProfile::LODY_V1).expect("wrong snap");
    cloud.inject_raw_snapshot(
        &genesis,
        SignedSnapshotRecord {
            seq: next_pos + 6,
            snapshot_cbor: wrong_snap,
        },
    );

    let admin_still_old = admin.restart(&repo, None).await;
    let old_unlock_err = admin_still_old
        .exec_e2ee(&ws, "unlock", json!({ "genesisHash": genesis_hash }))
        .await
        .expect_err("old client remains halted after restart");
    assert!(
        old_unlock_err
            .message
            .starts_with(E2EE_REASON_UPGRADE_REQUIRED)
    );
    assert!(admin_still_old.is_receiving_held(&ws));
    let still_halted_unupgraded = admin_still_old
        .exec_e2ee(&ws, "sync_ledger", json!({}))
        .await
        .expect_err("un-upgraded client must remain halted even with decoy snapshot");
    assert!(
        still_halted_unupgraded
            .message
            .starts_with(E2EE_REASON_UPGRADE_REQUIRED)
    );

    // Upgrade client to support capability 99 -> unlock remains halted until ledger replay verifies exact (next_pos, cap_rec_hash)!
    let admin_upgraded = admin_still_old.restart(&repo, Some(vec![1, 2, 99])).await;
    drop(
        admin_upgraded
            .exec_e2ee(&ws, "unlock", json!({ "genesisHash": genesis_hash }))
            .await
            .expect_err("unlock alone must not clear persisted upgrade halt"),
    );
    let recovered = admin_upgraded
        .exec_e2ee(&ws, "sync_ledger", json!({}))
        .await
        .expect("exact (position, head) ledger replay clears halt");
    assert_eq!(recovered["state"]["phase"], "unlocked");
    assert_eq!(recovered["state"]["upgradeRequired"], false);
    assert_eq!(recovered["state"]["receivingHeld"], false);
    assert_eq!(recovered["state"]["sealingHeld"], false);
    assert!(!admin_upgraded.is_receiving_held(&ws));

    admin_upgraded
        .runtime
        .set_active(Some(ws.clone()))
        .await
        .expect("upgraded active");
    let post_read = admin_upgraded
        .runtime
        .doc_bridge()
        .open_doc("today-loop6")
        .await
        .expect("reads resume after exact upgrade recovery");
    assert_eq!(post_read, vec![42, 43, 44]);
    admin_upgraded
        .runtime
        .doc_bridge()
        .apply_local_update("today-loop6", vec![45, 46])
        .await
        .expect("writes resume after exact upgrade recovery");

    let mut saw_upgrade_event = false;
    while let Ok(ev) = admin_events.try_recv() {
        if let ClientEventKind::E2ee(E2eeState::PinRejected { reason, .. }) = ev.kind
            && reason.starts_with(E2EE_REASON_UPGRADE_REQUIRED)
        {
            saw_upgrade_event = true;
        }
    }
    assert!(saw_upgrade_event);
}
