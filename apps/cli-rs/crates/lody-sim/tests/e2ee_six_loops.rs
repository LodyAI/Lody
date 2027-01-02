mod common;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use common::{
    SimClientNode, assert_bytes_absent, assert_cloud_stores_only_ciphertext, render_today_outline,
    stored_doc_epochs,
};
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
use loro_repo_engine::SimStreamsCloud;
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;
use tempfile::TempDir;

/// Appends one line to `doc` and returns the update a client would write.
fn write_line(doc: &LoroDoc, line: &str) -> Vec<u8> {
    let before = doc.oplog_vv();
    TodayOutline::open(doc.clone())
        .insert_first(line, None)
        .expect("insert line");
    doc.export(ExportMode::updates(&before))
        .expect("export update")
}

fn outline_text(snapshot: &[u8]) -> String {
    let doc = LoroDoc::new();
    doc.import(snapshot).expect("import doc");
    render_today_outline(&TodayOutline::open(doc))
}

#[tokio::test]
async fn loop_1_genesis_encrypted_content_sync_and_anti_downgrade() {
    tokio::time::pause();
    let tmp = TempDir::new().expect("tempdir");
    let cloud = Arc::new(SimControlCloud::default());
    let streams = SimStreamsCloud::new();
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-sim-loop1".to_string());

    let admin = SimClientNode::create(
        "admin",
        tmp.path(),
        "alice@lody",
        cloud.clone(),
        &streams,
        Arc::clone(&clock),
        true,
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

    admin.push_doc(&ws, &doc_id, today_snapshot).await;

    // 3. The cloud got the page as content-v1 ciphertext under epoch 0, and nothing it stores nor
    // the key store on this device shows the text.
    assert_eq!(stored_doc_epochs(&streams, &doc_id).await, [0]);
    assert_cloud_stores_only_ciphertext(&streams, &[secret_line_1, secret_line_2]).await;
    assert_bytes_absent(&admin.raw_store_bytes(), secret_line_1, "e2ee.sqlite3");

    // 4. Reading the page back gives the exact TodayOutline tree.
    let decrypted_bytes = admin
        .runtime
        .doc_bridge()
        .open_doc(&doc_id)
        .await
        .expect("open encrypted today doc");
    assert_eq!(
        outline_text(&decrypted_bytes),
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
    let streams = SimStreamsCloud::new();
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-sim-loop2".to_string());

    let admin = SimClientNode::create(
        "admin",
        tmp.path(),
        "alice@lody",
        cloud.clone(),
        &streams,
        Arc::clone(&clock),
        true,
    )
    .await;
    let peer_b = SimClientNode::create(
        "device_b",
        tmp.path(),
        "alice@lody",
        cloud.clone(),
        &streams,
        Arc::clone(&clock),
        false,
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
    admin
        .push_doc(
            &ws,
            doc_epoch0,
            write_line(&LoroDoc::new(), "EPOCH_0_DIARY_NOTE"),
        )
        .await;

    let rot = admin
        .exec_e2ee(&ws, "rotate_epoch", json!({ "kind": "publish_epoch" }))
        .await
        .expect("rotate epoch 1");
    assert_eq!(rot["epoch"], 1);

    let doc_epoch1 = "today-alice-2026-12-11";
    admin
        .push_doc(
            &ws,
            doc_epoch1,
            write_line(&LoroDoc::new(), "EPOCH_1_DIARY_NOTE"),
        )
        .await;
    assert_eq!(stored_doc_epochs(&streams, doc_epoch0).await, [0]);
    assert_eq!(stored_doc_epochs(&streams, doc_epoch1).await, [1]);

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
    assert_eq!(
        outline_text(&peer_b.pull_doc(&ws, doc_epoch0).await),
        "EPOCH_0_DIARY_NOTE"
    );
    assert_eq!(
        outline_text(&peer_b.pull_doc(&ws, doc_epoch1).await),
        "EPOCH_1_DIARY_NOTE"
    );
}

#[tokio::test]
async fn loop_3_member_invite_admit_and_bidirectional_sync() {
    tokio::time::pause();
    let tmp = TempDir::new().expect("tempdir");
    let cloud = Arc::new(SimControlCloud::default());
    let streams = SimStreamsCloud::new();
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-sim-loop3".to_string());

    let admin = SimClientNode::create(
        "admin",
        tmp.path(),
        "alice@lody",
        cloud.clone(),
        &streams,
        Arc::clone(&clock),
        true,
    )
    .await;
    let member_c = SimClientNode::create(
        "member_c",
        tmp.path(),
        "carol@lody",
        cloud.clone(),
        &streams,
        Arc::clone(&clock),
        true,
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
    admin
        .push_doc(
            &ws,
            shared_doc_id,
            write_line(&LoroDoc::new(), "ALICE_INITIAL_OUTLINE"),
        )
        .await;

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
    let c_read_bytes = member_c.pull_doc(&ws, shared_doc_id).await;
    let doc_c = LoroDoc::new();
    doc_c.import(&c_read_bytes).expect("C import");
    assert_eq!(outline_text(&c_read_bytes), "ALICE_INITIAL_OUTLINE");
    member_c
        .push_doc(
            &ws,
            shared_doc_id,
            write_line(&doc_c, "CAROL_BIDIRECTIONAL_REPLY"),
        )
        .await;
    assert_eq!(stored_doc_epochs(&streams, shared_doc_id).await, [0, 1]);

    // Owner A reads Member C's bidirectional update!
    let rendered = outline_text(&admin.pull_doc(&ws, shared_doc_id).await);
    assert!(rendered.contains("ALICE_INITIAL_OUTLINE"));
    assert!(rendered.contains("CAROL_BIDIRECTIONAL_REPLY"));
}

struct EnvelopeGateBackend {
    inner: Arc<SimControlCloud>,
    block_envelopes: Arc<std::sync::atomic::AtomicBool>,
}

#[async_trait::async_trait]
impl E2eeBackend for EnvelopeGateBackend {
    async fn fetch_ledger_events(
        &self,
        group: &loro_e2ee_core::GroupId,
        after_seq: u64,
        limit: u32,
    ) -> Result<loro_e2ee::LedgerPage, loro_e2ee::BackendError> {
        self.inner
            .fetch_ledger_events(group, after_seq, limit)
            .await
    }
    async fn append_ledger_event(
        &self,
        group: &loro_e2ee_core::GroupId,
        expected_head_seq: u64,
        signed_event_cbor: Vec<u8>,
    ) -> Result<loro_e2ee::AppendLedgerReceipt, loro_e2ee::BackendError> {
        self.inner
            .append_ledger_event(group, expected_head_seq, signed_event_cbor)
            .await
    }
    async fn fetch_latest_snapshot(
        &self,
        group: &loro_e2ee_core::GroupId,
    ) -> Result<Option<loro_e2ee::SignedSnapshotRecord>, loro_e2ee::BackendError> {
        self.inner.fetch_latest_snapshot(group).await
    }
    async fn publish_snapshot(
        &self,
        group: &loro_e2ee_core::GroupId,
        snapshot: loro_e2ee::SignedSnapshotRecord,
    ) -> Result<(), loro_e2ee::BackendError> {
        self.inner.publish_snapshot(group, snapshot).await
    }
    async fn fetch_envelopes(
        &self,
        group: &loro_e2ee_core::GroupId,
        recipient: &loro_e2ee_core::DeviceId,
        cursor: Option<&str>,
    ) -> Result<loro_e2ee::EnvelopePage, loro_e2ee::BackendError> {
        if self
            .block_envelopes
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return Ok(loro_e2ee::EnvelopePage {
                envelopes: Vec::new(),
                next_cursor: None,
            });
        }
        self.inner.fetch_envelopes(group, recipient, cursor).await
    }
    async fn ack_envelopes(
        &self,
        group: &loro_e2ee_core::GroupId,
        recipient: &loro_e2ee_core::DeviceId,
        ids: &[String],
    ) -> Result<(), loro_e2ee::BackendError> {
        self.inner.ack_envelopes(group, recipient, ids).await
    }
    async fn stage_epoch(
        &self,
        group: &loro_e2ee_core::GroupId,
        staged: loro_e2ee::StagedEpochBundle,
    ) -> Result<loro_e2ee::StageToken, loro_e2ee::BackendError> {
        self.inner.stage_epoch(group, staged).await
    }
    async fn stage_epoch_group(
        &self,
        group: &loro_e2ee_core::GroupId,
        staged: loro_e2ee::EpochStagedGroupDto,
    ) -> Result<loro_e2ee::StageToken, loro_e2ee::BackendError> {
        self.inner.stage_epoch_group(group, staged).await
    }
    async fn commit_staged_epoch(
        &self,
        group: &loro_e2ee_core::GroupId,
        stage_token: &loro_e2ee::StageToken,
        signed_commit_event_cbor: Vec<u8>,
    ) -> Result<loro_e2ee::AppendLedgerReceipt, loro_e2ee::BackendError> {
        self.inner
            .commit_staged_epoch(group, stage_token, signed_commit_event_cbor)
            .await
    }
    async fn abort_staged_epoch(
        &self,
        group: &loro_e2ee_core::GroupId,
        stage_token: &loro_e2ee::StageToken,
    ) -> Result<(), loro_e2ee::BackendError> {
        self.inner.abort_staged_epoch(group, stage_token).await
    }
    async fn pairing_post(
        &self,
        channel_id: &str,
        msg_cbor: Vec<u8>,
    ) -> Result<(), loro_e2ee::BackendError> {
        self.inner.pairing_post(channel_id, msg_cbor).await
    }
    async fn pairing_poll(
        &self,
        channel_id: &str,
        after_seq: u64,
    ) -> Result<Vec<loro_e2ee::PairingWireMsg>, loro_e2ee::BackendError> {
        self.inner.pairing_poll(channel_id, after_seq).await
    }
    async fn pairing_submit(
        &self,
        req: loro_e2ee::AccountPairingSubmitRequest,
    ) -> Result<loro_e2ee::AccountPairingSummary, loro_e2ee::BackendError> {
        self.inner.pairing_submit(req).await
    }
    async fn pairing_list_pending(
        &self,
    ) -> Result<Vec<loro_e2ee::AccountPairingSummary>, loro_e2ee::BackendError> {
        self.inner.pairing_list_pending().await
    }
    async fn pairing_read(
        &self,
        lookup_id: &str,
    ) -> Result<Option<loro_e2ee::AccountPairingRequestRecord>, loro_e2ee::BackendError> {
        self.inner.pairing_read(lookup_id).await
    }
    async fn pairing_withdraw(
        &self,
        lookup_id: &str,
    ) -> Result<loro_e2ee::AccountPairingWithdrawReply, loro_e2ee::BackendError> {
        self.inner.pairing_withdraw(lookup_id).await
    }
    async fn pairing_decline(
        &self,
        request_id: &str,
    ) -> Result<loro_e2ee::AccountPairingDeclineReply, loro_e2ee::BackendError> {
        self.inner.pairing_decline(request_id).await
    }
    async fn append_ledger_event_with_metadata(
        &self,
        group: &loro_e2ee_core::GroupId,
        expected_head_seq: u64,
        signed_event_cbor: Vec<u8>,
        metadata: loro_e2ee::AppendLedgerEventMetadata,
    ) -> Result<loro_e2ee::AppendLedgerReceipt, loro_e2ee::BackendError> {
        self.inner
            .append_ledger_event_with_metadata(
                group,
                expected_head_seq,
                signed_event_cbor,
                metadata,
            )
            .await
    }
    async fn deliver_envelope(
        &self,
        group: &loro_e2ee_core::GroupId,
        recipient: &loro_e2ee_core::DeviceId,
        epoch: u32,
        envelope_cbor: Vec<u8>,
    ) -> Result<(), loro_e2ee::BackendError> {
        self.inner
            .deliver_envelope(group, recipient, epoch, envelope_cbor)
            .await
    }
    async fn fetch_recovery_envelopes(
        &self,
        group: &loro_e2ee_core::GroupId,
        recovery_device_id: &loro_e2ee_core::DeviceId,
        access_credential: &[u8; 32],
        cursor: Option<&str>,
    ) -> Result<loro_e2ee::EnvelopePage, loro_e2ee::BackendError> {
        if self
            .block_envelopes
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return Ok(loro_e2ee::EnvelopePage {
                envelopes: Vec::new(),
                next_cursor: None,
            });
        }
        self.inner
            .fetch_recovery_envelopes(group, recovery_device_id, access_credential, cursor)
            .await
    }
    async fn pairing_publish(
        &self,
        req: loro_e2ee::AccountPairingPublishRequest,
    ) -> Result<loro_e2ee::AccountPairingPublishReply, loro_e2ee::BackendError> {
        self.inner.pairing_publish(req).await
    }
    async fn pairing_claim(
        &self,
        lookup_id: &str,
    ) -> Result<Option<loro_e2ee::AccountPairingClaimReply>, loro_e2ee::BackendError> {
        self.inner.pairing_claim(lookup_id).await
    }
    async fn vault_put_entry(
        &self,
        vault_id: &str,
        entry: loro_e2ee::RecoveryVaultCiphertextDto,
    ) -> Result<(), loro_e2ee::BackendError> {
        self.inner.vault_put_entry(vault_id, entry).await
    }
    async fn vault_read_entry(
        &self,
        vault_id: &str,
        entry_id: &str,
    ) -> Result<Option<loro_e2ee::RecoveryVaultCiphertextDto>, loro_e2ee::BackendError> {
        self.inner.vault_read_entry(vault_id, entry_id).await
    }
    async fn vault_read_index(
        &self,
        vault_id: &str,
    ) -> Result<Option<loro_e2ee::RecoveryVaultCiphertextDto>, loro_e2ee::BackendError> {
        self.inner.vault_read_index(vault_id).await
    }
    async fn vault_cas_index(
        &self,
        vault_id: &str,
        expected: Option<loro_e2ee::RecoveryVaultIndexVersionDto>,
        next: loro_e2ee::RecoveryVaultCiphertextDto,
        referenced_entry_ids: Vec<String>,
    ) -> Result<loro_e2ee::RecoveryVaultCasOutcome, loro_e2ee::BackendError> {
        self.inner
            .vault_cas_index(vault_id, expected, next, referenced_entry_ids)
            .await
    }
    async fn vault_delete_entry(
        &self,
        vault_id: &str,
        entry_id: &str,
        expected_index: loro_e2ee::RecoveryVaultIndexVersionDto,
    ) -> Result<(), loro_e2ee::BackendError> {
        self.inner
            .vault_delete_entry(vault_id, entry_id, expected_index)
            .await
    }
    async fn vault_replace_entry(
        &self,
        vault_id: &str,
        old_entry_id: Option<&str>,
        new_entry: loro_e2ee::RecoveryVaultCiphertextDto,
        expected: Option<loro_e2ee::RecoveryVaultIndexVersionDto>,
        next_index: loro_e2ee::RecoveryVaultCiphertextDto,
        referenced_entry_ids: Vec<String>,
    ) -> Result<loro_e2ee::RecoveryVaultCasOutcome, loro_e2ee::BackendError> {
        self.inner
            .vault_replace_entry(
                vault_id,
                old_entry_id,
                new_entry,
                expected,
                next_index,
                referenced_entry_ids,
            )
            .await
    }
}

#[tokio::test]
async fn loop_4_epoch_rotation_crash_recovery_write_grace_and_clock_rollback() {
    tokio::time::pause();
    let tmp = TempDir::new().expect("tempdir");
    let cloud = Arc::new(SimControlCloud::default());
    let b_block_envelopes = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let b_backend: Arc<dyn E2eeBackend> = Arc::new(EnvelopeGateBackend {
        inner: Arc::clone(&cloud),
        block_envelopes: Arc::clone(&b_block_envelopes),
    });
    let streams = SimStreamsCloud::new();
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-sim-loop4".to_string());

    let admin = SimClientNode::create(
        "admin",
        tmp.path(),
        "alice@lody",
        cloud.clone(),
        &streams,
        Arc::clone(&clock),
        true,
    )
    .await;
    let peer_b = SimClientNode::create(
        "device_b",
        tmp.path(),
        "alice@lody",
        b_backend,
        &streams,
        Arc::clone(&clock),
        false,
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
                    kek: Arc::clone(&admin.device.kek),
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
    let admin_restarted = admin.restart(None).await;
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

    // 2. Block B's key envelopes so `sync_ledger` observes epoch 1 without the key
    // and genuinely enters the 15m write grace window (c6bf9cb04d fetches missing keys eagerly).
    b_block_envelopes.store(true, std::sync::atomic::Ordering::SeqCst);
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
    let grace_doc_id = "today-grace-2026-12-11";
    let grace_doc = LoroDoc::new();
    peer_b
        .push_doc(
            &ws,
            grace_doc_id,
            write_line(&grace_doc, "WRITTEN_IN_GRACE"),
        )
        .await;
    assert_eq!(stored_doc_epochs(&streams, grace_doc_id).await, [0]);
    let refused_update = write_line(&grace_doc, "WRITTEN_AFTER_GRACE");

    // 3. Wall-clock rollback -> immediate fail-closed!
    // `sync_ledger` observed Epoch 1 at `saved_wall_ms - 899_999`; rolling back before that
    // recorded observation triggers immediate `wall_rollback` -> `sealing_held`.
    let saved_wall_ms = clock.now_epoch_ms().as_u64();
    clock.set_epoch_ms(saved_wall_ms.saturating_sub(910_000));
    let wall_rb_err = peer_b
        .runtime
        .doc_bridge()
        .apply_local_update(grace_doc_id, refused_update.clone())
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
        .apply_local_update(grace_doc_id, refused_update.clone())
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
        .apply_local_update(grace_doc_id, refused_update.clone())
        .await
        .expect_err("15m expiry must trigger sealing_held");
    assert_eq!(expired_err.kind, PortErrorKind::Forbidden);
    assert!(expired_err.message.starts_with(E2EE_REASON_SEALING_HELD));

    let read_still_open = peer_b
        .runtime
        .doc_bridge()
        .open_doc(grace_doc_id)
        .await
        .expect("reads remain open during sealing_held");
    assert_eq!(outline_text(&read_still_open), "WRITTEN_IN_GRACE");
    peer_b
        .sync_doc(&ws, grace_doc_id)
        .await
        .expect("sync while sealing is held");
    assert_eq!(stored_doc_epochs(&streams, grace_doc_id).await, [0]);

    // 6. Unblock envelopes + sync_envelopes -> installs Epoch 1, clears grace, unlocks sealing!
    b_block_envelopes.store(false, std::sync::atomic::Ordering::SeqCst);
    let env_res = peer_b
        .exec_e2ee(&ws, "sync_envelopes", json!({}))
        .await
        .expect("B sync_envelopes");
    assert_eq!(env_res["state"]["phase"], "unlocked");
    assert_eq!(env_res["state"]["sealingHeld"], false);
    assert!(env_res["state"]["writeGraceDeadlineMs"].is_null());
    peer_b.push_doc(&ws, grace_doc_id, refused_update).await;
    assert_eq!(stored_doc_epochs(&streams, grace_doc_id).await, [0, 1]);
}

#[tokio::test]
async fn sync_ledger_without_envelope_block_installs_rotated_epoch_immediately() {
    tokio::time::pause();
    let tmp = TempDir::new().expect("tempdir");
    let cloud = Arc::new(SimControlCloud::default());
    let streams = SimStreamsCloud::new();
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-sim-sync-ledger-eager".to_string());

    let admin = SimClientNode::create(
        "admin",
        tmp.path(),
        "alice@lody",
        cloud.clone(),
        &streams,
        Arc::clone(&clock),
        true,
    )
    .await;
    let peer_b = SimClientNode::create(
        "device_b",
        tmp.path(),
        "alice@lody",
        cloud.clone(),
        &streams,
        Arc::clone(&clock),
        false,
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
        .exec_e2ee(&ws, "rotate_epoch", json!({ "kind": "publish_epoch" }))
        .await
        .expect("admin rotate_epoch");

    let b_sync = peer_b
        .exec_e2ee(&ws, "sync_ledger", json!({}))
        .await
        .expect("B sync_ledger");
    assert_eq!(b_sync["epoch"], 1);
    assert_eq!(b_sync["state"]["awaitingKeys"], false);
    assert_eq!(b_sync["state"]["inWriteGrace"], false);
    assert!(
        b_sync["state"]["installedEpochs"]
            .as_array()
            .is_some_and(|arr| arr.iter().any(|e| e == 1)),
        "expected epoch 1 installed immediately on unblocked sync_ledger: {b_sync}"
    );
}

#[tokio::test]
async fn loop_5_recovery_vault_v1_multi_slot_restore_and_last_method_guard() {
    tokio::time::pause();
    let tmp = TempDir::new().expect("tempdir");
    let cloud = Arc::new(SimControlCloud::default());
    let streams = SimStreamsCloud::new();
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-sim-loop5".to_string());

    let admin = SimClientNode::create(
        "admin",
        tmp.path(),
        "alice@lody",
        cloud.clone(),
        &streams,
        Arc::clone(&clock),
        true,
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
    let page = LoroDoc::new();
    let note_0 = write_line(&page, "VAULT_RECOVERABLE_NOTE_EPOCH_0");
    admin.push_doc(&ws, doc_id, note_0).await;

    admin
        .exec_e2ee(&ws, "rotate_epoch", json!({ "kind": "publish_epoch" }))
        .await
        .expect("rotate 1");
    let note_1 = write_line(&page, "VAULT_RECOVERABLE_NOTE_EPOCH_1");
    admin.push_doc(&ws, doc_id, note_1).await;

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
        cloud.clone(),
        &streams,
        Arc::clone(&clock),
        true,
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

    // Replacing the workspace entry mints a new Recovery Device R at a higher generation and
    // revokes the superseded R on the ledger.
    let original_r = sealed_pw_entry["sealedEntry"]["recoveryDeviceId"]
        .as_str()
        .expect("original R")
        .to_string();
    admin
        .exec_e2ee(
            &ws,
            "vault_unlock",
            json!({
                "vaultId": pw_vault_id,
                "password": "correct-horse-battery-staple",
            }),
        )
        .await
        .expect("admin re-unlocks password vault");
    let replaced = admin
        .exec_e2ee(
            &ws,
            "vault_add_slot",
            json!({
                "kind": "workspace_entry_replace",
                "genesisRecordB64": genesis_rec_b64,
                "generation": 2,
            }),
        )
        .await
        .expect("replace workspace entry");
    assert_eq!(replaced["sealedEntry"]["generation"], 2);
    assert_eq!(
        replaced["sealedEntry"]["revokedPriorRecoveryDeviceId"],
        json!(original_r)
    );
    let replaced_entry_id = replaced["entryId"]
        .as_str()
        .expect("replacement entryId")
        .to_string();

    // Cold restore on empty Device D: the replacement R admits D as a fresh personal device
    // that holds the full epoch history.
    let restored = device_d
        .exec_e2ee(
            &ws,
            "vault_unlock",
            json!({
                "vaultId": pw_vault_id,
                "password": "correct-horse-battery-staple",
                "recoverEntryId": replaced_entry_id,
            }),
        )
        .await
        .expect("D cold restore from Recovery Vault");
    assert!(
        device_d.at_rest_keys.key_for(&ws.0).is_some(),
        "restore supplies the legacy namespace migration key"
    );
    let recovered = &restored["recovered"];
    assert_eq!(recovered["genesisHash"], genesis_hex);
    assert_eq!(recovered["partialRecovery"], false);
    assert_eq!(recovered["generation"], 2);
    assert_ne!(recovered["recoveryDeviceId"], json!(original_r));
    assert_ne!(recovered["admittedDeviceId"], recovered["recoveryDeviceId"]);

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
    let d_rendered = outline_text(&device_d.pull_doc(&ws, doc_id).await);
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

    // Locking drops the legacy migration key.
    device_d
        .exec_e2ee(&ws, "lock", json!({}))
        .await
        .expect("D lock");
    assert!(device_d.at_rest_keys.key_for(&ws.0).is_none());

    assert!(Argon2idParams::recovery_vault_v1().m_cost_kib >= 19456);
}

/// How desktop commands encode a synthetic account ID when they check who owns the custody.
fn desktop_user_id_hex(account: &str) -> String {
    let mut id = [0u8; 32];
    id[0] = 0xff;
    id[1..=account.len()].copy_from_slice(account.as_bytes());
    hex::encode(id)
}

#[tokio::test]
async fn loop_6_device_revoke_member_remove_pending_wipe_and_upgrade_required_recovery() {
    tokio::time::pause();
    let tmp = TempDir::new().expect("tempdir");
    let cloud = Arc::new(SimControlCloud::default());
    let streams = SimStreamsCloud::new();
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-sim-loop6".to_string());

    let admin = SimClientNode::create(
        "admin",
        tmp.path(),
        "alice@lody",
        cloud.clone(),
        &streams,
        Arc::clone(&clock),
        true,
    )
    .await;
    let peer_b = SimClientNode::create(
        "device_b",
        tmp.path(),
        "alice@lody",
        cloud.clone(),
        &streams,
        Arc::clone(&clock),
        false,
    )
    .await;
    let member_c = SimClientNode::create(
        "member_c",
        tmp.path(),
        "carol@lody",
        cloud.clone(),
        &streams,
        Arc::clone(&clock),
        true,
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
            json!({ "userIdHex": desktop_user_id_hex("alice@lody"), "membershipId": owner_member_hex }),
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
    peer_b
        .exec_e2ee(&ws, "sync_ledger", json!({}))
        .await
        .expect("B sync_ledger");
    peer_b
        .exec_e2ee(&ws, "sync_envelopes", json!({}))
        .await
        .expect("B sync_envelopes");

    // Write encrypted baseline doc before revocations.
    admin
        .runtime
        .set_active(Some(ws.clone()))
        .await
        .expect("A active");
    let doc_id = "today-team-2026-12-11";
    let doc = LoroDoc::new();
    admin
        .push_doc(&ws, doc_id, write_line(&doc, "BEFORE_REMOVAL"))
        .await;

    // B and C hold keys and a local copy of the document, so there is something to wipe.
    for node in [&peer_b, &member_c] {
        node.runtime
            .set_active(Some(ws.clone()))
            .await
            .expect("active before removal");
        assert_eq!(
            outline_text(&node.pull_doc(&ws, doc_id).await),
            "BEFORE_REMOVAL"
        );
        assert!(node.holds_epoch_key(&ws));
        assert!(!node.workspace_files(&ws).is_empty());
    }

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
    assert!(!peer_b.holds_epoch_key(&ws));
    assert!(
        peer_b
            .device
            .kek
            .deleted
            .lock()
            .iter()
            .any(|(ns, _)| ns == &ws.0)
    );

    let c_wipe = member_c
        .exec_e2ee(&ws, "sync_ledger", json!({}))
        .await
        .expect_err("removed C triggers pending_wipe");
    assert_eq!(c_wipe.kind, PortErrorKind::Forbidden);
    assert!(c_wipe.message.starts_with(E2EE_REASON_PENDING_WIPE));
    assert!(!member_c.holds_epoch_key(&ws));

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
    for node in [&peer_b, &member_c] {
        assert_eq!(node.workspace_files(&ws), Vec::<String>::new());
    }

    // What A writes now is sealed under an epoch that neither of them ever held.
    admin
        .push_doc(&ws, doc_id, write_line(&doc, "AFTER_REMOVAL"))
        .await;
    assert_eq!(stored_doc_epochs(&streams, doc_id).await, [1, 3]);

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
            kek: Arc::clone(&admin.device.kek),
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
    let (cap_rec_cbor, cap_rec_hash) = sign_ordinary_record_with_rng(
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
        .open_doc(doc_id)
        .await
        .expect_err("receiving_held blocks doc_bridge open_doc");
    assert_eq!(read_blocked.kind, PortErrorKind::Forbidden);
    let write_blocked = admin
        .runtime
        .doc_bridge()
        .apply_local_update(doc_id, write_line(&doc.fork(), "WHILE_HALTED"))
        .await
        .expect_err("sealing_held blocks doc_bridge apply_local_update");
    assert_eq!(write_blocked.kind, PortErrorKind::Forbidden);
    admin
        .sync_doc(&ws, doc_id)
        .await
        .expect_err("receiving_held stops the engine from pulling");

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

    let admin_still_old = admin.restart(None).await;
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

    // The upgraded app only calls `unlock` at start. That replays the ledger, which verifies the
    // exact (next_pos, cap_rec_hash) and clears the halt. Without a network the halt stays.
    let admin_upgraded = admin_still_old.restart(Some(vec![1, 2, 99])).await;
    cloud.inject_error(
        loro_e2ee::SimBackendOp::FetchLedger,
        loro_e2ee::BackendError::Network("offline".into()),
    );
    let offline_err = admin_upgraded
        .exec_e2ee(&ws, "unlock", json!({ "genesisHash": genesis_hash }))
        .await
        .expect_err("the halt cannot be checked without the ledger");
    assert_eq!(offline_err.kind, PortErrorKind::Unavailable);
    assert!(admin_upgraded.is_receiving_held(&ws));

    // Once online, a ledger sync alone finishes that unlock.
    let recovered = admin_upgraded
        .exec_e2ee(&ws, "sync_ledger", json!({}))
        .await
        .expect("exact (position, head) ledger replay clears halt");
    assert_eq!(recovered["state"]["phase"], "unlocked");
    assert_eq!(recovered["state"]["upgradeRequired"], false);
    assert_eq!(recovered["state"]["receivingHeld"], false);
    assert_eq!(recovered["state"]["sealingHeld"], false);
    assert!(!admin_upgraded.is_receiving_held(&ws));

    // `sync_ledger` alone lets the engine seal again. Only an upload shows it: a local write
    // succeeds even while the engine still holds sealing.
    admin_upgraded
        .runtime
        .doc_bridge()
        .apply_local_update(
            &format!("ws::{}::{doc_id}", ws.0),
            write_line(&doc, "AFTER_UPGRADE"),
        )
        .await
        .expect("write after the halt is cleared");
    let report = admin_upgraded
        .sync_doc(&ws, doc_id)
        .await
        .expect("upload after the halt is cleared");
    assert_eq!(report.blocked_rooms, 0);
    assert_eq!(stored_doc_epochs(&streams, doc_id).await, [1, 3, 3]);

    admin_upgraded
        .runtime
        .set_active(Some(ws.clone()))
        .await
        .expect("upgraded active");
    assert_eq!(
        outline_text(&admin_upgraded.pull_doc(&ws, doc_id).await),
        "BEFORE_REMOVAL\nAFTER_REMOVAL\nAFTER_UPGRADE"
    );
    admin_upgraded
        .push_doc(&ws, doc_id, write_line(&doc, "AFTER_UNLOCK"))
        .await;
    assert_eq!(stored_doc_epochs(&streams, doc_id).await, [1, 3, 3, 3]);

    // The next such upgrade, online: `unlock` alone brings the workspace back.
    let (next_cap_cbor, next_cap_hash) = sign_ordinary_record_with_rng(
        &admin_secrets.signature_seed,
        &admin_container.device_id,
        &cap_rec_hash,
        &Operation::DeclareCapabilities {
            capabilities: vec![1, 2, 99, 100],
        },
        &mut rng,
        &ProtocolProfile::LODY_V1,
    )
    .expect("sign second DeclareCapabilities");
    cloud
        .append_ledger_event(&genesis, next_pos + 1, next_cap_cbor)
        .await
        .expect("append second future capability record");
    admin_upgraded
        .exec_e2ee(&ws, "sync_ledger", json!({}))
        .await
        .expect_err("capability 100 halts this version");
    let admin_upgraded = admin_upgraded.restart(Some(vec![1, 2, 99, 100])).await;
    let unlocked = admin_upgraded
        .exec_e2ee(&ws, "unlock", json!({ "genesisHash": genesis_hash }))
        .await
        .expect("unlock clears the halt of an older version");
    assert_eq!(unlocked["state"]["phase"], "unlocked");
    admin_upgraded
        .runtime
        .set_active(Some(ws.clone()))
        .await
        .expect("active after the second upgrade");
    admin_upgraded
        .push_doc(&ws, doc_id, write_line(&doc, "AFTER_SECOND_UPGRADE"))
        .await;
    assert_eq!(stored_doc_epochs(&streams, doc_id).await, [1, 3, 3, 3, 3]);

    // A sync only finishes an unlock that a halt stopped. It never opens a locked workspace.
    admin_upgraded
        .exec_e2ee(&ws, "lock", json!({}))
        .await
        .expect("lock");
    let locked = admin_upgraded
        .exec_e2ee(&ws, "sync_ledger", json!({}))
        .await
        .expect("a locked workspace still reads its ledger");
    assert_eq!(locked["state"]["phase"], "locked");
    assert!(
        admin_upgraded.at_rest_keys.key_for(&ws.0).is_none(),
        "the local database stays closed"
    );
    admin_upgraded
        .exec_e2ee(&ws, "unlock", json!({}))
        .await
        .expect("unlock again");

    // The desktop window reads the ledger itself and hands the records over.
    let (desktop_cap_cbor, desktop_cap_hash) = sign_ordinary_record_with_rng(
        &admin_secrets.signature_seed,
        &admin_container.device_id,
        &next_cap_hash,
        &Operation::DeclareCapabilities {
            capabilities: vec![1, 2, 99, 100, 101],
        },
        &mut rng,
        &ProtocolProfile::LODY_V1,
    )
    .expect("sign third DeclareCapabilities");
    let page = json!({ "page": {
        "workspaceId": ws.0,
        "genesisHash": genesis_hash,
        "startIndex": next_pos + 2,
        "recordsHex": [hex::encode(&desktop_cap_cbor)],
        "checkpoint": { "headHash": hex::encode(desktop_cap_hash), "length": next_pos + 3 },
        "nextCursor": null,
        "position": format!("p1:{}:{}:tail", ws.0, next_pos + 3),
    }});
    let halted = admin_upgraded
        .exec_e2ee(&ws, "desktop_ingest_ledger_records", page.clone())
        .await
        .expect("a page this version cannot read is reported in the status");
    assert_eq!(halted["upgradeRequiredAt"], next_pos + 2);
    let admin_upgraded = admin_upgraded.restart(Some(vec![1, 2, 99, 100, 101])).await;
    let ingested = admin_upgraded
        .exec_e2ee(&ws, "desktop_ingest_ledger_records", page)
        .await
        .expect("ingest after the third upgrade");
    assert_eq!(ingested["length"], next_pos + 3);
    assert!(ingested["upgradeRequiredAt"].is_null(), "{ingested}");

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
