use super::{MockCloudState, convex_err, convex_ok, has_valid_credential};
use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::Response;
use lody_core::e2ee::LocalE2eePrepareResponseV2;
use lody_core::e2ee::machine_pairing::{
    E2eeMachineBootstrapReply, E2eeMachineBootstrapWorkspace, E2eeMachinePairingCompleteReply,
    RemoteMachinePairingState, RemoteMachineStatusV2, remote_machine_claim_mac_v1,
};
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
use loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::{
    EpochEnvelopeContext, seal_epoch_envelope_with_rng,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::{
    DeviceKind, KeyBundle as LedgerKeyBundle, Operation, sign_ordinary_record_with_rng,
};
use loro_e2ee::loro_e2ee_core::protocol::pairing::decode_and_verify_device_evidence;
use loro_e2ee::{OsCryptoRng, from_hex, to_lower_hex};
use parking_lot::Mutex;
use serde_json::Value;
use std::sync::Arc;

#[cfg_attr(not(unix), allow(dead_code))]
pub(super) struct MockPairingSession {
    status: RemoteMachinePairingState,
    expires_at: u64,
    claim_secret: [u8; 32],
    claim_mac: Option<[u8; 32]>,
    material: Option<LocalE2eePrepareResponseV2>,
    claim_polls: usize,
    admit_on_poll: usize,
    owner_secrets: NodeDeviceSecrets,
    owner_device_id: [u8; 32],
    epoch_0_key: [u8; 32],
    epoch_0_commitment: [u8; 32],
}

pub(super) fn handle_pairing_complete(
    guard: &mut MockCloudState,
    args: &Value,
) -> (StatusCode, Json<Value>) {
    if !has_valid_credential(guard, args) {
        return convex_err(
            StatusCode::UNAUTHORIZED,
            "e2ee_device_unauthorized",
            "bad cred",
        );
    }
    guard.pairing_complete_count += 1;
    let psid = args
        .get("pairingSessionId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let ws_id = guard.workspace_id.clone();
    let acc_id = guard.account_id.clone();
    let genesis_hex = guard.genesis_hash.clone();
    let Some(sess) = guard.pairing_sessions.get_mut(&psid) else {
        return convex_err(
            StatusCode::NOT_FOUND,
            "e2ee_pairing_invalid_command",
            "missing",
        );
    };
    sess.status = RemoteMachinePairingState::Ready;
    let psid_bytes: [u8; 16] = from_hex(&psid).expect("psid").try_into().expect("psid len");
    let genesis_arr: [u8; 32] = from_hex(&genesis_hex)
        .expect("genesis")
        .try_into()
        .expect("genesis len");
    let complete = E2eeMachinePairingCompleteReply {
        status: RemoteMachineStatusV2 {
            pairing_session_id: psid_bytes,
            status: sess.status,
            expires_at: sess.expires_at,
            material: sess.material.clone(),
            no_admission_reserved: None,
            location: None,
            claim_mac: sess.claim_mac,
        },
        bootstrap: Some(E2eeMachineBootstrapReply::Authorized {
            user_id: acc_id,
            workspaces: vec![E2eeMachineBootstrapWorkspace {
                id: ws_id,
                name: "Encrypted WS".to_string(),
                slug: Some("encrypted-ws".to_string()),
                role: "owner".to_string(),
                genesis_hash: genesis_arr,
            }],
        }),
    };
    convex_ok(serde_json::to_value(complete).expect("encode complete"))
}

pub(super) fn handle_pairing_bootstrap(
    guard: &MockCloudState,
    args: &Value,
) -> (StatusCode, Json<Value>) {
    if !has_valid_credential(guard, args) {
        return convex_err(StatusCode::UNAUTHORIZED, "e2ee_unauthorized", "bad cred");
    }
    let genesis_arr: [u8; 32] = from_hex(&guard.genesis_hash)
        .expect("genesis")
        .try_into()
        .expect("genesis len");
    let bootstrap = E2eeMachineBootstrapReply::Authorized {
        user_id: guard.account_id.clone(),
        workspaces: vec![E2eeMachineBootstrapWorkspace {
            id: guard.workspace_id.clone(),
            name: "Encrypted WS".to_string(),
            slug: Some("encrypted-ws".to_string()),
            role: "owner".to_string(),
            genesis_hash: genesis_arr,
        }],
    };
    convex_ok(serde_json::to_value(bootstrap).expect("encode bootstrap"))
}

pub(super) async fn handle_pairing_claim(
    State(st): State<Arc<Mutex<MockCloudState>>>,
    Json(body): Json<Value>,
) -> Response<axum::body::Body> {
    let mut guard = st.lock();
    let psid = body
        .get("pairingSessionId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let material: LocalE2eePrepareResponseV2 =
        serde_json::from_value(body.get("material").cloned().expect("material"))
            .expect("decode material");
    let genesis_arr: [u8; 32] = from_hex(&guard.genesis_hash)
        .expect("genesis")
        .try_into()
        .expect("genesis len");
    let psid_arr: [u8; 16] = from_hex(&psid).expect("psid").try_into().expect("psid len");
    let sess = guard
        .pairing_sessions
        .get_mut(&psid)
        .expect("known pairing session");
    let mac = remote_machine_claim_mac_v1(&sess.claim_secret, &psid_arr, &genesis_arr, &material)
        .expect("claim mac");
    assert_eq!(body["claimMac"], to_lower_hex(&mac));
    if let Some(previous) = &sess.material {
        assert_eq!(previous, &material);
        assert_eq!(sess.claim_mac, Some(mac));
    } else {
        sess.material = Some(material);
        sess.claim_mac = Some(mac);
        sess.status = RemoteMachinePairingState::Claimed;
    }
    let genesis_hex = guard.genesis_hash.clone();
    let prev_hash: [u8; 32] = from_hex(guard.record_hashes.last().expect("prev hash"))
        .expect("decode prev hash")
        .try_into()
        .expect("prev hash len");
    struct PendingAdmitRecord {
        rec: Vec<u8>,
        rec_hash: String,
        epoch: u32,
        recip_hex: String,
        sender_hex: String,
        frame_hex: String,
        cred_hash: [u8; 32],
    }
    let mut admit_record: Option<PendingAdmitRecord> = None;
    let reply = {
        let sess = guard
            .pairing_sessions
            .get_mut(&psid)
            .expect("session status");
        sess.claim_polls += 1;
        if sess.status == RemoteMachinePairingState::Claimed
            && sess.claim_polls >= sess.admit_on_poll
        {
            let mat = sess.material.clone().expect("material after claim");
            let profile = ProtocolProfile::LODY_V1;
            let (ev_fields, ev_digest) =
                decode_and_verify_device_evidence(&mat.possession_evidence)
                    .expect("verify machine evidence");
            let dev_id = mat.device_id;
            let mut rng = OsCryptoRng;
            let ledger_kb = LedgerKeyBundle::from_parts(
                &ev_fields.key_bundle.control_public_key,
                &ev_fields.key_bundle.signing_public_key,
                &ev_fields.key_bundle.encryption_public_key,
                &ev_fields.key_bundle.transport_public_key,
            )
            .expect("ledger key bundle");
            let op = Operation::AdmitDevice {
                kind: DeviceKind::Machine,
                key_bundle: ledger_kb,
                possession_digest: ev_digest,
                machine_id: Some(mat.machine_id.clone()),
                replaces: None,
            };
            let (rec, rec_hash) = sign_ordinary_record_with_rng(
                &sess.owner_secrets.signature_seed,
                &sess.owner_device_id,
                &prev_hash,
                &op,
                &mut rng,
                &profile,
            )
            .expect("sign AdmitDevice");
            let ctx = EpochEnvelopeContext {
                genesis: from_hex(&genesis_hex)
                    .expect("genesis")
                    .try_into()
                    .expect("genesis len"),
                epoch: 0,
                sender_device_id: sess.owner_device_id,
                recipient_device_id: dev_id,
            };
            let frame = seal_epoch_envelope_with_rng(
                &ctx,
                &profile,
                &sess.owner_secrets.signature_seed,
                &ev_fields.key_bundle.encryption_public_key,
                &sess.epoch_0_key,
                Some(&sess.epoch_0_commitment),
                &mut rng,
            )
            .expect("seal epoch 0 envelope");
            sess.status = RemoteMachinePairingState::Admitted;
            admit_record = Some(PendingAdmitRecord {
                rec,
                rec_hash: to_lower_hex(&rec_hash),
                epoch: 0,
                recip_hex: to_lower_hex(&dev_id),
                sender_hex: to_lower_hex(&sess.owner_device_id),
                frame_hex: to_lower_hex(&frame),
                cred_hash: mat.credential_hash,
            });
        }
        serde_json::to_value(RemoteMachineStatusV2 {
            pairing_session_id: psid_arr,
            status: sess.status,
            expires_at: sess.expires_at,
            material: sess.material.clone(),
            no_admission_reserved: None,
            location: None,
            claim_mac: sess.claim_mac,
        })
        .expect("encode claim status")
    };
    if let Some(adm) = admit_record {
        guard.records.push(adm.rec);
        guard.record_hashes.push(adm.rec_hash);
        guard
            .mailboxes
            .push((adm.epoch, adm.recip_hex, adm.sender_hex, adm.frame_hex));
        guard.admitted_credential_hashes.push(adm.cred_hash);
    }
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "application/json")
        .body(axum::body::Body::from(
            serde_json::to_string(&reply).expect("serialize reply"),
        ))
        .expect("resp")
}

#[cfg(unix)]
mod unix_tests {
    use super::MockPairingSession;
    use crate::{MockCloudState, OwnerGroupFixture, spawn_mock_cloud};
    use lody_backend::save_server_profile;
    use lody_core::ServerProfile;
    use lody_core::e2ee::machine_pairing::{
        REMOTE_MACHINE_OFFER_V2_VERSION, RemoteMachineCommandV2, RemoteMachineOfferV2,
        RemoteMachinePairingState,
    };
    use lody_ports::{BackendNetworkPolicy, ClockPort};
    use lody_runtime::SystemClock;
    use loro_e2ee::loro_e2ee_core::ProtocolProfile;
    use loro_e2ee::loro_e2ee_core::pq_sig::{P384_PK_LEN, SignatureSeed};
    use loro_e2ee::loro_e2ee_core::protocol::pairing::UnsignedRemoteMachineOfferV2;
    use loro_e2ee::to_lower_hex;
    use parking_lot::Mutex;
    use serde_json::{Value, json};
    use std::path::{Path, PathBuf};
    use std::process::{Command, Output};
    use std::sync::Arc;

    const LODY_BIN: &str = env!("CARGO_BIN_EXE_lody");

    fn lody_cmd(data_root: &Path, home_dir: &Path) -> Command {
        let mut cmd = Command::new(LODY_BIN);
        for key in lody_env::process_env_map().keys() {
            if key.starts_with("LODY_") {
                cmd.env_remove(key);
            }
        }
        cmd.env("LODY_DATA_DIR", data_root)
            .env("HOME", home_dir)
            .env("USER", "tester")
            .env("LODY_E2EE_DEV_CUSTODY", "1");
        cmd
    }

    struct StopDaemonGuard {
        data_root: PathBuf,
        home_dir: PathBuf,
        stopped: bool,
    }

    impl StopDaemonGuard {
        fn stop_now(&mut self) -> Output {
            self.stopped = true;
            lody_cmd(&self.data_root, &self.home_dir)
                .args(["daemon", "stop"])
                .output()
                .expect("run lody daemon stop")
        }
    }

    impl Drop for StopDaemonGuard {
        fn drop(&mut self) {
            if !self.stopped {
                drop(
                    lody_cmd(&self.data_root, &self.home_dir)
                        .args(["daemon", "stop"])
                        .output(),
                );
            }
        }
    }

    #[tokio::test]
    async fn lody_pair_start_releases_storage_lease_and_starts_daemon_cleanly() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let data_root = tmp.path().join("data");
        let home_dir = tmp.path().join("home");
        std::fs::create_dir_all(&data_root).expect("create data root");
        std::fs::create_dir_all(&home_dir).expect("create home dir");

        let account_id = "acct_pair_start";
        let ws_id = "ws_pair_start";
        let now_ms = SystemClock::new().now_epoch_ms().as_u64();
        let expires_at = now_ms + 600_000;
        let owner = OwnerGroupFixture::new(account_id);
        let owner_seed = SignatureSeed::from_bytes(owner.owner_secrets.signature_seed);
        let owner_identity = owner
            .owner_secrets
            .derive_identity(&ProtocolProfile::LODY_V1)
            .expect("owner identity");
        let owner_signing_pk: [u8; P384_PK_LEN] = owner_identity
            .signing_public_key
            .as_slice()
            .try_into()
            .expect("owner p384 pk");
        let ckpt_pos = 0_u64;
        let ckpt_hash = owner.genesis_hash;
        let psid = [0x61u8; 16];
        let claim_secret = [0x72u8; 32];
        let offer_token = [0x83u8; 32];

        let mut initial = MockCloudState {
            streams_token: "ec-tok-pair-start".to_string(),
            server_time_ms: now_ms,
            account_id: account_id.to_string(),
            workspace_id: ws_id.to_string(),
            genesis_hash: to_lower_hex(&owner.genesis_hash),
            records: owner.records.clone(),
            record_hashes: owner
                .record_hashes
                .iter()
                .map(|h| to_lower_hex(h))
                .collect(),
            reject_cli_token: true,
            ..Default::default()
        };
        initial.pairing_sessions.insert(
            hex::encode(psid),
            MockPairingSession {
                status: RemoteMachinePairingState::Pending,
                expires_at,
                claim_secret,
                claim_mac: None,
                material: None,
                claim_polls: 0,
                admit_on_poll: 1,
                owner_secrets: owner.owner_secrets.clone(),
                owner_device_id: owner.owner_device_id,
                epoch_0_key: owner.epoch_keys[&0],
                epoch_0_commitment: owner.epoch_commitments[&0],
            },
        );
        let cloud = Arc::new(Mutex::new(initial));
        let (origin, cloud_srv) = spawn_mock_cloud(Arc::clone(&cloud)).await;
        cloud.lock().gateway_origin = origin.clone();

        let discovery_doc = json!({
            "schemaVersion": 1,
            "instanceId": "pair-start-test",
            "controlApiUrl": origin,
            "authIssuerUrl": origin,
            "streamsSyncUrl": origin,
            "capabilities": { "features": { "capabilities": ["cloudSync"] } }
        })
        .to_string();
        let profile = ServerProfile::from_discovery_json(
            &origin,
            &discovery_doc,
            BackendNetworkPolicy::default(),
        )
        .expect("server profile");
        save_server_profile(&data_root, &profile).expect("save profile");
        let scoped_dir = profile.scoped_data_dir(&data_root);
        std::fs::create_dir_all(&scoped_dir).expect("create scoped dir");
        // Seed credentials with a synthetic Better Auth device-auth token to reproduce BUG-033:
        // explicit `lody pair --start` and the spawned paired daemon must never attach it as
        // `cliToken`.
        std::fs::write(
            scoped_dir.join("credentials.json"),
            json!({
                "token": "ba_device_session_token_not_api_key",
                "user": { "id": account_id }
            })
            .to_string(),
        )
        .expect("write credentials");

        let offer = RemoteMachineOfferV2::sign(
            UnsignedRemoteMachineOfferV2 {
                version: REMOTE_MACHINE_OFFER_V2_VERSION,
                account_id: account_id.to_string(),
                workspace_id: ws_id.to_string(),
                genesis_hash: owner.genesis_hash,
                membership_id: owner.membership_id,
                approver_device_id: owner.owner_device_id,
                approver_signing_public_key: owner_signing_pk,
                checkpoint_position: ckpt_pos,
                checkpoint_hash: ckpt_hash,
                pairing_session_id: psid,
                deployment_url: "https://convex.lody.invalid".to_string(),
                ingress_url: "https://app.lody.invalid".to_string(),
                expires_at,
                token: offer_token,
            },
            &owner_seed,
            &ProtocolProfile::LODY_V1,
        )
        .expect("sign offer");
        let encoded_cmd = RemoteMachineCommandV2 {
            offer,
            claim_secret: Some(claim_secret),
        }
        .encode_payload()
        .expect("encode offer");

        let mut guard = StopDaemonGuard {
            data_root: data_root.clone(),
            home_dir: home_dir.clone(),
            stopped: false,
        };

        let pair_data_root = data_root.clone();
        let pair_home_dir = home_dir.clone();
        let output = tokio::task::spawn_blocking(move || {
            lody_cmd(&pair_data_root, &pair_home_dir)
                .args(["pair", "--offer", &encoded_cmd, "--json", "--start"])
                .output()
                .expect("run lody pair --start")
        })
        .await
        .expect("join pair command");

        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success(),
            "lody pair --start failed (status={}):\nstdout: {stdout}\nstderr: {stderr}",
            output.status
        );

        let receipt: Value = serde_json::from_str(stdout.trim()).expect("parse pair receipt json");
        assert_eq!(receipt["ok"], true, "receipt={receipt}");
        assert_eq!(receipt["keyInstalled"], true, "receipt={receipt}");
        assert_eq!(receipt["activeEpoch"], 0, "receipt={receipt}");
        assert_eq!(receipt["daemonStarted"], true, "receipt={receipt}");
        assert!(
            receipt.get("daemonError").is_none_or(Value::is_null),
            "unexpected daemonError in receipt={receipt}"
        );
        assert_eq!(cloud.lock().pairing_complete_count, 1);

        let expected_ref = format!("{account_id}/{ws_id}");
        let meta = lody_entry::probe_live_daemon(&scoped_dir)
            .expect("daemon must be live immediately after lody pair --start exits");
        assert_eq!(
            meta.paired_workspace.as_deref(),
            Some(expected_ref.as_str())
        );

        let logs_dir = scoped_dir.join("logs");
        if logs_dir.is_dir() {
            for entry in std::fs::read_dir(&logs_dir).expect("read logs dir") {
                let entry = entry.expect("log entry");
                let path = entry.path();
                if path.is_file() {
                    let contents = std::fs::read_to_string(&path).expect("read log file");
                    assert!(
                        !contents.contains(
                            "timed out waiting for storage-only holder to yield storage lease"
                        ),
                        "daemon log {} recorded storage lease yield timeout:\n{contents}",
                        path.display()
                    );
                }
            }
        }

        let stop_out = guard.stop_now();
        assert!(
            stop_out.status.success(),
            "lody daemon stop failed: stdout={} stderr={}",
            String::from_utf8_lossy(&stop_out.stdout),
            String::from_utf8_lossy(&stop_out.stderr)
        );
        assert!(
            lody_entry::probe_live_daemon(&scoped_dir).is_none(),
            "daemon must be stopped after lody daemon stop"
        );

        cloud_srv.abort();
    }

    fn sign_offer_for_endpoints(deployment_url: &str, ingress_url: &str) -> String {
        let now_ms = SystemClock::new().now_epoch_ms().as_u64();
        let owner = OwnerGroupFixture::new("acct_conflict_e2e");
        let owner_seed = SignatureSeed::from_bytes(owner.owner_secrets.signature_seed);
        let owner_identity = owner
            .owner_secrets
            .derive_identity(&ProtocolProfile::LODY_V1)
            .expect("owner identity");
        let owner_signing_pk: [u8; P384_PK_LEN] = owner_identity
            .signing_public_key
            .as_slice()
            .try_into()
            .expect("owner p384 pk");
        let offer = RemoteMachineOfferV2::sign(
            UnsignedRemoteMachineOfferV2 {
                version: REMOTE_MACHINE_OFFER_V2_VERSION,
                account_id: "acct_conflict_e2e".to_string(),
                workspace_id: "ws_conflict_e2e".to_string(),
                genesis_hash: owner.genesis_hash,
                membership_id: owner.membership_id,
                approver_device_id: owner.owner_device_id,
                approver_signing_public_key: owner_signing_pk,
                checkpoint_position: 0,
                checkpoint_hash: owner.genesis_hash,
                pairing_session_id: [0x91u8; 16],
                deployment_url: deployment_url.to_string(),
                ingress_url: ingress_url.to_string(),
                expires_at: now_ms + 600_000,
                token: [0x92u8; 32],
            },
            &owner_seed,
            &ProtocolProfile::LODY_V1,
        )
        .expect("sign offer");
        RemoteMachineCommandV2 {
            offer,
            claim_secret: Some([0x93u8; 32]),
        }
        .encode_payload()
        .expect("encode offer")
    }

    #[test]
    fn lody_pair_cli_rejects_foreign_offer_against_persisted_profile_and_env_overrides() {
        use std::io::Write as _;
        use std::process::Stdio;

        let tmp = tempfile::tempdir().expect("tempdir");
        let home_dir = tmp.path().join("home");
        std::fs::create_dir_all(&home_dir).expect("create home dir");
        let offer_b =
            sign_offer_for_endpoints("https://server-b.example", "https://server-b.example");

        // 1. Pre-existing server-profile.json for Server A rejects Server B via arg and stdin.
        let seeded_data = tmp.path().join("seeded");
        std::fs::create_dir_all(&seeded_data).expect("create seeded dir");
        let profile_a_doc = json!({
            "schemaVersion": 1,
            "instanceId": "inst-server-a-cli",
            "controlApiUrl": "https://server-a.example",
            "authIssuerUrl": "https://server-a.example",
            "siteOrigin": "https://server-a.example",
            "streamsSyncUrl": "https://server-a.example",
            "capabilities": { "features": { "capabilities": ["cloudSync"] } }
        })
        .to_string();
        let profile_a = ServerProfile::from_discovery_json(
            "https://server-a.example",
            &profile_a_doc,
            BackendNetworkPolicy::default(),
        )
        .expect("server a profile");
        save_server_profile(&seeded_data, &profile_a).expect("save server a");

        let arg_out = lody_cmd(&seeded_data, &home_dir)
            .args(["pair", "--offer", &offer_b, "--json"])
            .output()
            .expect("run lody pair with foreign offer");
        assert!(!arg_out.status.success());
        assert!(
            String::from_utf8_lossy(&arg_out.stderr)
                .contains("e2ee_pairing_conflict_create_new_command"),
            "stderr={}",
            String::from_utf8_lossy(&arg_out.stderr)
        );

        let mut child = lody_cmd(&seeded_data, &home_dir)
            .args(["pair", "--offer", "-", "--json"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn lody pair --offer -");
        child
            .stdin
            .as_mut()
            .expect("stdin")
            .write_all(offer_b.as_bytes())
            .expect("write offer to stdin");
        let stdin_out = child.wait_with_output().expect("wait stdin pair");
        assert!(!stdin_out.status.success());
        assert!(
            String::from_utf8_lossy(&stdin_out.stderr)
                .contains("e2ee_pairing_conflict_create_new_command"),
            "stderr={}",
            String::from_utf8_lossy(&stdin_out.stderr)
        );
        assert_eq!(
            lody_backend::load_server_profile(&seeded_data)
                .expect("reload profile")
                .expect("profile remains")
                .server_origin,
            "https://server-a.example"
        );

        // 2. Explicit env override for Server A rejects Server B in both cloud and local modes.
        for (label, set_cloud) in [("cloud", true), ("local", false)] {
            let env_data = tmp.path().join(format!("env-{label}"));
            std::fs::create_dir_all(&env_data).expect("create env data dir");
            let mut cmd = lody_cmd(&env_data, &home_dir);
            cmd.env("LODY_SERVER_URL", "https://server-a.example");
            if set_cloud {
                cmd.env("LODY_PLATFORM", "cloud");
            }
            let out = cmd
                .args(["pair", "--offer", &offer_b, "--json"])
                .output()
                .expect("run lody pair with env override");
            assert!(!out.status.success(), "{label} mode must fail");
            assert!(
                String::from_utf8_lossy(&out.stderr)
                    .contains("e2ee_pairing_conflict_create_new_command"),
                "{label} stderr={}",
                String::from_utf8_lossy(&out.stderr)
            );
            assert!(
                lody_backend::load_server_profile(&env_data)
                    .expect("load profile")
                    .is_none(),
                "{label} mode must not write server-profile.json"
            );
        }
    }
}
