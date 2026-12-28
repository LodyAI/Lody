//! Tier-2 real selfhost E2E regression tests covering mobile E2EE pairing,
//! manage list / member revocation, member invites, machine offer poll status,
//! LocalDataIncompatible reason, and attachment token refresh/unlock guard.
#![allow(clippy::disallowed_methods)]

use lody_core::e2ee::machine_pairing::{
    LocalE2eePrepareResponseV2, MachineKeyProtection, RemoteMachineCommandV2,
    remote_machine_claim_mac_v1,
};
use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientError, MobileClientEvent, MobileE2eeState, MobileEventListener,
    MobileKekCustodyBridge, MobileLodyClient, MobileProductionConfig, MobileTodayCommand,
    MobileTodayEvent, MobileTodayEventListener, open_mobile_lody_client_with_ca,
};
use loro_e2ee::loro_e2ee_core::pq_sig::SignatureSeed;
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
use loro_e2ee::loro_e2ee_core::protocol::ledger::evidence::{
    MemberEvidenceFields, sign_member_evidence_with_rnd,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{KeyBundle, UserId as LedgerUserId};
use loro_e2ee::loro_e2ee_core::{GroupId, ProtocolProfile};
use loro_e2ee::{CustodyContainer, CustodyScope, E2eeStore, SqliteE2eeStore};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};

const READY_ENV: &str = "LODY_SELFHOST_E2E_GAPS_READY";
const JOURNEY: &str = "selfhost_gaps_journey";

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..")
}

struct SelfhostServer {
    child: Child,
    dir: tempfile::TempDir,
}

impl SelfhostServer {
    fn start() -> Self {
        let root = repo_root();
        let script = root.join("apps/cli-rs/parity-e2e/mobile-selfhost-server.mts");
        let loader = root.join("apps/electron/scripts/node-test-ts-resolve.mjs");
        for (path, hint) in [
            (
                root.join("apps/cli/node_modules"),
                "run `pnpm install` at the repo root",
            ),
            (
                root.join("packages/acp-extension-core/dist"),
                "init the acp-extension-core submodule, then `pnpm install`",
            ),
        ] {
            assert!(
                path.exists(),
                "selfhost_e2e_e2ee_gaps needs {}: {hint}",
                path.display()
            );
        }
        let node = std::env::var_os("LODY_SELFHOST_NODE").unwrap_or_else(|| "node".into());
        let dir = tempfile::tempdir().expect("selfhost tempdir");
        let mut child = Command::new(&node)
            .current_dir(&root)
            .args(["--no-use-env-proxy", "--import"])
            .arg(&loader)
            .arg(&script)
            .args([
                "--split-origins",
                "--port",
                "0",
                "--no-seed-e2ee",
                "--build",
            ])
            .arg("--cert-dir")
            .arg(root.join("apps/cli-rs/target/selfhost-e2ee-certs"))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap_or_else(|e| panic!("cannot spawn {node:?}: {e}"));
        let mut line = String::new();
        let stdout = child.stdout.take().expect("server stdout");
        BufReader::new(stdout)
            .read_line(&mut line)
            .expect("read ready line");
        let mut server = Self { child, dir };
        assert!(
            line.contains("\"ready\":true"),
            "selfhost server exited before ready: {line:?}"
        );
        std::fs::write(server.dir.path().join("ready.json"), line.trim()).expect("write ready");
        server.child.stdout = None;
        server
    }
}

impl Drop for SelfhostServer {
    fn drop(&mut self) {
        let term = Command::new("kill")
            .args(["-TERM", &self.child.id().to_string()])
            .status();
        if !term.is_ok_and(|s| s.success()) {
            drop(self.child.kill());
        }
        drop(self.child.wait());
    }
}

#[test]
fn selfhost_e2e_e2ee_gaps() {
    let server = SelfhostServer::start();
    let ready_path = server.dir.path().join("ready.json");
    let ready: Value =
        serde_json::from_slice(&std::fs::read(&ready_path).expect("ready")).expect("ready json");
    let status = Command::new(std::env::current_exe().expect("test exe"))
        .args([
            JOURNEY,
            "--exact",
            "--ignored",
            "--nocapture",
            "--test-threads=1",
        ])
        .env(READY_ENV, &ready_path)
        .env(
            "SSL_CERT_FILE",
            ready["caCertPath"].as_str().expect("caCertPath"),
        )
        .status()
        .expect("run journey");
    assert!(status.success(), "selfhost_gaps_journey failed: {status}");
}

#[derive(Default)]
struct Events {
    seq: Mutex<u64>,
    changed: Condvar,
    log: Mutex<Vec<String>>,
}

struct Listener(Arc<Events>);
impl MobileEventListener for Listener {
    fn on_client_event(&self, event: MobileClientEvent) {
        self.0
            .log
            .lock()
            .expect("log")
            .push(format!("{:?}", event.kind));
        *self.0.seq.lock().expect("events") += 1;
        self.0.changed.notify_all();
    }
}

struct Auth(String);
impl MobileAuthBridge for Auth {
    fn current_auth_token(&self, _: String) -> Result<Option<String>, MobileClientError> {
        Ok(Some(self.0.clone()))
    }
}

struct Keychain;
impl MobileKekCustodyBridge for Keychain {
    fn wrap_kek(&self, _: String, _: String, kek: Vec<u8>) -> Result<Vec<u8>, MobileClientError> {
        Ok([&[0xA5][..], &kek].concat())
    }
    fn unwrap_kek(&self, _: String, _: String, w: Vec<u8>) -> Result<Vec<u8>, MobileClientError> {
        match w.split_first() {
            Some((0xA5, kek)) => Ok(kek.to_vec()),
            _ => Err(MobileClientError::invalid_input("bad keychain frame")),
        }
    }
    fn delete_kek(&self, _: String, _: String) -> Result<(), MobileClientError> {
        Ok(())
    }
}

struct Env {
    ready: Value,
    instance_id: String,
    ca_path: PathBuf,
    http: reqwest::Client,
    rt: tokio::runtime::Runtime,
    data: tempfile::TempDir,
}

impl Env {
    fn url(&self, key: &str) -> String {
        self.ready[key].as_str().expect(key).to_string()
    }

    fn send(&self, req: reqwest::RequestBuilder) -> (u16, Value) {
        self.rt.block_on(async {
            let resp = req.send().await.expect("http");
            let status = resp.status().as_u16();
            let text = resp.text().await.expect("body");
            (
                status,
                serde_json::from_str(&text).unwrap_or(Value::String(text)),
            )
        })
    }

    fn sign_in(&self, email: &str, password: &str) -> (String, String) {
        let site = self.url("siteUrl");
        let (status, body) = self.send(
            self.http
                .post(format!("{site}/api/auth/sign-in/email"))
                .json(&json!({ "email": email, "password": password })),
        );
        assert_eq!(status, 200, "sign_in failed: {body}");
        (
            body["user"]["id"].as_str().expect("user.id").to_string(),
            body["token"].as_str().expect("token").to_string(),
        )
    }

    fn sign_up(&self, name: &str, email: &str, password: &str) -> (String, String) {
        let site = self.url("siteUrl");
        let (status, body) = self.send(
            self.http
                .post(format!("{site}/api/auth/sign-up/email"))
                .json(&json!({ "name": name, "email": email, "password": password })),
        );
        assert_eq!(status, 200, "sign_up failed: {body}");
        (
            body["user"]["id"].as_str().expect("user.id").to_string(),
            body["token"].as_str().expect("token").to_string(),
        )
    }

    fn convex_jwt(&self, better_auth_token: &str) -> String {
        let site = self.url("siteUrl");
        let (status, body) = self.send(
            self.http
                .get(format!("{site}/api/auth/convex/token"))
                .bearer_auth(better_auth_token),
        );
        assert_eq!(status, 200, "convex jwt failed: {body}");
        body["token"].as_str().expect("jwt").to_string()
    }

    fn convex_rpc(&self, kind: &str, path: &str, args: Value, jwt: &str) -> (u16, Value) {
        let convex = self.url("convexUrl");
        self.send(
            self.http
                .post(format!("{convex}/api/{kind}"))
                .bearer_auth(jwt)
                .json(&json!({ "path": path, "args": args })),
        )
    }

    fn open(
        &self,
        dir: &str,
        token: &str,
        user_id: &str,
        events: &Arc<Events>,
    ) -> Arc<MobileLodyClient> {
        let client = open_mobile_lody_client_with_ca(
            MobileProductionConfig {
                server_id: String::new(),
                base_data_dir: self.data.path().join(dir).to_string_lossy().into_owned(),
                initial_workspace_id: None,
                read_only_offline: false,
                instance_id: self.instance_id.clone(),
                control_api_url: self.url("convexUrl"),
                auth_issuer_url: self.url("siteUrl"),
                streams_sync_url: Some(self.url("workerUrl")),
                user_id: Some(user_id.to_string()),
            },
            Some(self.ca_path.clone()),
        )
        .expect("open production client with ca");
        client
            .start(
                Box::new(Auth(token.to_string())),
                Some(Box::new(Keychain)),
                None,
                Box::new(Listener(Arc::clone(events))),
            )
            .expect("start client");
        client
    }
}

fn try_call(
    client: &MobileLodyClient,
    method: &str,
    params: Value,
) -> Result<Value, MobileClientError> {
    let raw = client.runtime_call(method.into(), params.to_string())?;
    Ok(serde_json::from_str(&raw).expect("reply json"))
}

fn call(client: &MobileLodyClient, method: &str, params: Value) -> Value {
    try_call(client, method, params).unwrap_or_else(|e| panic!("{method} failed: {e:?}"))
}

fn e2ee(client: &MobileLodyClient, ws: &str, action: &str) -> Value {
    let cmd = json!({ "schemaVersion": 1, "command": {
        "domain": "e2ee", "action": action, "workspace_id": ws, "payload": {} } });
    let raw = client
        .execute_json(cmd.to_string())
        .unwrap_or_else(|e| panic!("e2ee {action} failed: {e:?}"));
    serde_json::from_str::<Value>(&raw).expect("e2ee reply")["reply"]["data"].clone()
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        write!(out, "{b:02x}").expect("write hex");
    }
    out
}

fn hex_decode(raw: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw.len() / 2);
    let bytes = raw.as_bytes();
    for i in (0..bytes.len()).step_by(2) {
        let hi = std::str::from_utf8(&bytes[i..i + 2]).expect("utf8");
        out.push(u8::from_str_radix(hi, 16).expect("hex"));
    }
    out
}

fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let mut msg = data.to_vec();
    let bit_len = (data.len() as u64) * 8;
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes(chunk[i * 4..i * 4 + 4].try_into().expect("4b"));
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        for (slot, delta) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *slot = slot.wrapping_add(delta);
        }
    }
    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

fn js_invite_safety_number(key_package_hex: &str) -> String {
    let mut input = b"lody-e2ee/safety-number/v1\0".to_vec();
    input.extend_from_slice(key_package_hex.as_bytes());
    let digest = sha256(&input);
    let mut groups = Vec::with_capacity(6);
    for i in 0..6 {
        let n = u32::from_be_bytes(digest[i * 4..i * 4 + 4].try_into().expect("4b"));
        groups.push(format!("{:05}", n % 100_000));
    }
    groups.join(" ")
}

fn decode_crockford_account_id(user_id: &[u8; 32]) -> Option<String> {
    const ALPHABET: &[u8; 32] = b"0123456789abcdefghjkmnpqrstvwxyz";
    let len = usize::from(user_id[0]);
    if len == 0 || len > 49 {
        return None;
    }
    let payload = &user_id[1..];
    let mut out = String::with_capacity(len);
    for idx in 0..len {
        let mut digit = 0usize;
        for off in 0..5 {
            let bit_idx = idx * 5 + off;
            let byte_idx = bit_idx / 8;
            let bit_in_byte = 7 - bit_idx % 8;
            digit = (digit << 1) | usize::from((payload[byte_idx] >> bit_in_byte) & 1);
        }
        out.push(char::from(ALPHABET[digit]));
    }
    Some(out)
}

// A local echo or an unlocked status alone cannot prove that the new key
// works for writing and reading. Observe the note on a separate device.
fn verify_note_after_rotation(
    owner: &MobileLodyClient,
    phone: &MobileLodyClient,
    ws: &str,
    user: &str,
) -> Result<(), String> {
    const NOTE: &str = "paired phone after member removal";
    struct Reader(std::sync::mpsc::Sender<String>);
    impl MobileTodayEventListener for Reader {
        fn on_today_event(&self, event: MobileTodayEvent) {
            if let MobileTodayEvent::TodayPageUpdated { payload } = event
                && let Some(note) = payload.visible.into_iter().find(|row| row.text == NOTE)
            {
                drop(self.0.send(note.id));
            }
        }
    }
    let (tx, rx) = std::sync::mpsc::channel();
    owner.set_today_event_listener(Some(Box::new(Reader(tx))));
    let date = "2026-12-16";
    for device in [owner, phone] {
        device.set_active(true).expect("active");
        call(
            device,
            "hello",
            json!({"protocol":1, "generation":1, "workspaceId":ws}),
        );
        device
            .today_open_page(ws.into(), user.into(), date.into(), None)
            .map_err(|e| format!("open Today after rotation: {e:?}"))?;
    }
    let written = phone
        .today_command(
            ws.into(),
            user.into(),
            date.into(),
            MobileTodayCommand::InsertFirst {
                text: Some(NOTE.into()),
                parent_id: None,
            },
        )
        .map_err(|e| format!("write after rotation: {e:?}"))?;
    let received_id = rx
        .recv_timeout(std::time::Duration::from_secs(30))
        .map_err(|e| format!("owner did not receive the new phone note: {e:?}"))?;
    owner.set_today_event_listener(None);
    if !written
        .page
        .visible
        .iter()
        .any(|row| row.id == received_id && row.text == NOTE)
    {
        return Err("owner received a different Today row".into());
    }
    Ok(())
}

fn run_gap(name: &str, failures: &mut Vec<String>, f: impl FnOnce() -> Result<(), String>) {
    match f() {
        Ok(()) => println!("[PASS] {name}"),
        Err(err) => {
            println!("[FAIL] {name}: {err}");
            failures.push(format!("{name}: {err}"));
        }
    }
}

#[test]
#[ignore = "driven by selfhost_e2e_e2ee_gaps, which owns the server and the CA trust"]
fn selfhost_gaps_journey() {
    let ready_path = std::env::var_os(READY_ENV).expect("run via selfhost_e2e_e2ee_gaps");
    let ready: Value =
        serde_json::from_slice(&std::fs::read(ready_path).expect("ready")).expect("ready json");
    let ca_path = PathBuf::from(ready["caCertPath"].as_str().expect("ca"));
    let ca = std::fs::read(&ca_path).expect("ca pem");
    let http = reqwest::Client::builder()
        .add_root_certificate(reqwest::Certificate::from_pem(&ca).expect("ca cert"))
        .build()
        .expect("http client");
    let rt = tokio::runtime::Runtime::new().expect("tokio");
    let mut env = Env {
        ready,
        instance_id: String::new(),
        ca_path,
        http,
        rt,
        data: tempfile::tempdir().expect("data dir"),
    };
    let site = env.url("siteUrl");
    let (_, wk) = env.send(
        env.http
            .get(format!("{site}/.well-known/lody-configuration")),
    );
    env.instance_id = wk["instanceId"].as_str().expect("instanceId").into();

    let email_a = env.ready["testAccount"]["email"]
        .as_str()
        .expect("email")
        .to_string();
    let pass_a = env.ready["testAccount"]["password"]
        .as_str()
        .expect("password")
        .to_string();
    let (user_a_id, token_a) = env.sign_in(&email_a, &pass_a);

    let events_a = Arc::new(Events::default());
    let client_a = env.open("device-a", &token_a, &user_a_id, &events_a);
    let created = call(
        &client_a,
        "e2eeCreateWorkspace",
        json!({ "name": "Selfhost Gaps Vault" }),
    );
    let ews = created["workspaceId"]
        .as_str()
        .expect("workspaceId")
        .to_string();
    let genesis_hex = created["genesisHash"]
        .as_str()
        .expect("genesisHash")
        .to_string();
    let genesis_bytes: GroupId = hex_decode(&genesis_hex).try_into().expect("32B gid");

    let mut failures = Vec::new();
    let mut paired_device_b_id: Option<String> = None;

    // 1. Personal Device Pairing end-to-end
    run_gap("gap_1_personal_device_pairing", &mut failures, || {
        let events_b = Arc::new(Events::default());
        let client_b = env.open("device-b", &token_a, &user_a_id, &events_b);

        // 1A: Withdrawal path via e2eePairApprove(approve: false) as initiator
        let withdraw_start = call(
            &client_b,
            "e2eePairStart",
            json!({
                "mode": "requester",
                "workspaceId": ews,
                "deviceLabel": "Withdraw Device"
            }),
        );
        let withdraw_sid = withdraw_start["pairingSessionId"]
            .as_str()
            .ok_or("withdraw missing pairingSessionId")?;
        let withdraw_res = try_call(
            &client_b,
            "e2eePairApprove",
            json!({
                "pairingSessionId": withdraw_sid,
                "workspaceId": ews,
                "approve": false
            }),
        )
        .map_err(|e| format!("requester e2eePairApprove(approve: false) failed: {e:?}"))?;
        if withdraw_res["ok"] != true {
            return Err(format!(
                "expected ok=true on withdrawal, got {withdraw_res}"
            ));
        }

        // 1B: Requester-shows full roundtrip
        let req_start = call(
            &client_b,
            "e2eePairStart",
            json!({
                "mode": "requester",
                "workspaceId": ews,
                "deviceLabel": "Device B iPhone"
            }),
        );
        let req_sid = req_start["pairingSessionId"]
            .as_str()
            .ok_or("missing req_sid")?
            .to_string();
        let req_code = req_start["pairingCode"]
            .as_str()
            .ok_or("missing pairingCode")?
            .to_string();
        let req_safety = req_start["safetyNumber"]
            .as_str()
            .ok_or("missing requester safetyNumber")?
            .to_string();

        // iOS opens a link in requester mode first. A rescan must leave the
        // original request pending for an explicit review, even with a new attempt.
        let qr = req_start["qrPayload"].as_str().ok_or("missing qrPayload")?;
        for (attempt, code, workspace) in
            [("link", qr, None), ("retry", req_code.as_str(), Some(&ews))]
        {
            match try_call(
                &client_a,
                "e2eePairStart",
                json!({
                    "mode": "requester",
                    "workspaceId": workspace,
                    "pairingCode": code,
                    "attemptId": attempt
                }),
            ) {
                Err(MobileClientError::Failed { code, .. })
                    if code == "e2ee_pairing_shown_by_new_device" => {}
                Err(MobileClientError::Failed { code, .. }) => {
                    return Err(format!("wrong pairing direction error code: {code}"));
                }
                Ok(_) => return Err("scan started a competing request".into()),
            }
        }
        let waiting = call(
            &client_b,
            "e2eePairPoll",
            json!({ "pairingSessionId": req_sid, "workspaceId": ews }),
        );
        if waiting["status"] != "pending" {
            return Err("scan changed the pending request before approval".into());
        }

        let app_start = call(
            &client_a,
            "e2eePairStart",
            json!({
                "mode": "approver",
                "workspaceId": ews,
                "pairingCode": req_code
            }),
        );
        if app_start["status"] != "request_received" {
            return Err(format!(
                "e2eePairStart(approver, pairingCode) status expected 'request_received', got {}",
                app_start["status"]
            ));
        }
        if app_start["safetyNumber"].as_str() != Some(req_safety.as_str())
            || app_start["deviceLabel"] != "Device B iPhone"
        {
            return Err("review did not identify the original requester".into());
        }

        let approved = call(
            &client_a,
            "e2eePairApprove",
            json!({
                "pairingSessionId": req_sid,
                "pairingCode": req_code,
                "workspaceId": ews,
                "approve": true
            }),
        );
        if approved["ok"] != true {
            return Err(format!("approve failed: {approved}"));
        }

        let polled = call(
            &client_b,
            "e2eePairPoll",
            json!({
                "pairingSessionId": req_sid,
                "workspaceId": ews
            }),
        );
        if polled["status"] != "completed" {
            return Err(format!(
                "e2eePairPoll expected 'completed', got {}",
                polled["status"]
            ));
        }
        let b_status = call(&client_b, "e2eeStatus", json!({ "workspaceId": ews }));
        if b_status["state"] != "unlocked" {
            return Err(format!("device B expected unlocked, got {b_status}"));
        }
        let b_dev_id = b_status["deviceId"]
            .as_str()
            .ok_or("device B missing deviceId")?
            .to_string();
        paired_device_b_id = Some(b_dev_id.clone());

        let manage = call(&client_a, "e2eeManageList", json!({ "workspaceId": ews }));
        let dev_b_entry = manage["devices"]
            .as_array()
            .and_then(|arr| arr.iter().find(|d| d["deviceId"] == b_dev_id))
            .ok_or_else(|| format!("device B {b_dev_id} missing from manage list"))?;
        if dev_b_entry["safetyNumber"].as_str() != Some(req_safety.as_str()) {
            return Err(format!(
                "pairing safetyNumber {req_safety} != device B manage safetyNumber {}",
                dev_b_entry["safetyNumber"]
            ));
        }

        // Verify persisted CustodyContainer.user_id on Device B matches real Crockford user_a_id
        client_b
            .stop()
            .map_err(|e| format!("stop device B: {e:?}"))?;
        let store = SqliteE2eeStore::open(env.data.path().join("device-b").join("e2ee.sqlite3"))
            .map_err(|e| format!("open device B sqlite: {e}"))?;
        let server_id =
            lody_core::ServerId::from_origin(&site).map_err(|e| format!("server_id: {e}"))?;
        let scope = CustodyScope {
            server_id: server_id.as_str().to_string(),
            group_id: genesis_bytes,
        };
        let loaded = env
            .rt
            .block_on(store.load(&scope))
            .map_err(|e| format!("load custody: {e}"))?
            .ok_or("missing device B custody")?;
        let container = CustodyContainer::decode(&loaded.custody_blob)
            .map_err(|e| format!("decode custody: {e}"))?;
        let decoded_uid = decode_crockford_account_id(&container.user_id);
        if decoded_uid.as_deref() != Some(user_a_id.as_str()) {
            return Err(format!(
                "device B CustodyContainer.user_id decoded as {decoded_uid:?}, expected {user_a_id:?} (raw={})",
                hex_encode(&container.user_id)
            ));
        }

        // 1C: Approver-shows (mode: Approver, pairingCode: None) -> Requester scans code
        let app_gen = try_call(
            &client_a,
            "e2eePairStart",
            json!({
                "mode": "approver",
                "workspaceId": ews
            }),
        )
        .map_err(|e| format!("e2eePairStart(approver, None) failed: {e:?}"))?;
        let app_sid = app_gen["pairingSessionId"]
            .as_str()
            .ok_or("approver missing pairingSessionId")?
            .to_string();
        let app_qr = app_gen["qrPayload"]
            .as_str()
            .or_else(|| app_gen["pairingCode"].as_str())
            .ok_or("approver missing qrPayload/pairingCode")?
            .to_string();

        let events_c = Arc::new(Events::default());
        let client_c = env.open("device-c", &token_a, &user_a_id, &events_c);
        let req_scanned = call(
            &client_c,
            "e2eePairStart",
            json!({
                "mode": "requester",
                "workspaceId": ews,
                "pairingCode": app_qr,
                "attemptId": "attempt-approver-shows",
                "deviceLabel": "Device C Scanned"
            }),
        );
        if req_scanned["pairingSessionId"].as_str() != Some(app_sid.as_str()) {
            return Err(format!(
                "requester ignored approver pairingCode: got session {} != {}",
                req_scanned["pairingSessionId"], app_sid
            ));
        }
        let app_poll = call(
            &client_a,
            "e2eePairPoll",
            json!({
                "pairingSessionId": app_sid,
                "workspaceId": ews
            }),
        );
        if app_poll["status"] != "request_received" {
            return Err(format!(
                "approver e2eePairPoll expected 'request_received', got {app_poll}"
            ));
        }
        if app_poll["safetyNumber"] != req_scanned["safetyNumber"] {
            return Err(format!(
                "approver poll safetyNumber {:?} != requester {:?}",
                app_poll["safetyNumber"], req_scanned["safetyNumber"]
            ));
        }
        let _ = call(
            &client_a,
            "e2eePairApprove",
            json!({
                "pairingSessionId": app_sid,
                "workspaceId": ews,
                "approve": true
            }),
        );
        let req_c_poll = call(
            &client_c,
            "e2eePairPoll",
            json!({
                "pairingSessionId": app_sid,
                "workspaceId": ews
            }),
        );
        if req_c_poll["status"] != "completed" {
            return Err(format!(
                "device C poll expected 'completed', got {req_c_poll}"
            ));
        }
        client_c
            .stop()
            .map_err(|e| format!("stop device C: {e:?}"))?;
        Ok(())
    });

    // 2 + 3: Manage List, Member Invites, Role Admin, Safety Number, Confirmation Gate, Member Revocation
    let (bob_id, bob_tok) = env.sign_up("Bob Admin", "bob@lody.local", "pass-bob-123");
    let (carol_id, carol_tok) = env.sign_up("Carol Member", "carol@lody.local", "pass-carol-123");
    let jwt_a = env.convex_jwt(&token_a);

    let mut carol_membership_for_revoke: Option<String> = None;

    run_gap("gap_3_member_invites", &mut failures, || {
        let events_bob = Arc::new(Events::default());
        let client_bob = env.open("user-bob", &bob_tok, &bob_id, &events_bob);
        let events_carol = Arc::new(Events::default());
        let client_carol = env.open("user-carol", &carol_tok, &carol_id, &events_carol);

        // Link invite with role: admin -> verify dynamic origin
        let inv_bob = call(
            &client_a,
            "e2eeInviteCreate",
            json!({ "workspaceId": ews, "role": "admin" }),
        );
        let inv_bob_url = inv_bob["inviteUrl"]
            .as_str()
            .ok_or("missing inviteUrl")?
            .to_string();
        let expected_prefix = format!("{site}/join/");
        if !inv_bob_url.starts_with(&expected_prefix) {
            return Err(format!(
                "inviteUrl {inv_bob_url} does not start with dynamic origin {expected_prefix}"
            ));
        }

        let join_bob = call(
            &client_bob,
            "e2eeInviteJoin",
            json!({ "memberOffer": inv_bob_url }),
        );
        let bob_req_id = join_bob["requestId"]
            .as_str()
            .ok_or("missing bob requestId")?
            .to_string();
        let bob_safety = join_bob["safetyNumber"]
            .as_str()
            .ok_or("missing bob safetyNumber")?
            .to_string();

        // Check JS-exact safety number on pending list
        let pending_a = call(
            &client_a,
            "e2eeInviteListPending",
            json!({ "workspaceId": ews }),
        );
        let bob_pending = pending_a["requests"]
            .as_array()
            .and_then(|arr| arr.iter().find(|r| r["requestId"] == bob_req_id))
            .ok_or_else(|| format!("bob pending request {bob_req_id} missing"))?;

        // Read raw keyPackageHex via selfhost e2eeMembers:read to verify exact JS safetyNumber formula
        let cred_a = {
            let manage = call(&client_a, "e2eeManageList", json!({ "workspaceId": ews }));
            let _ = manage;
            // Use e2eeMembers:claim as Bob? Wait: claim returns keyPackageHex too!
            let (st, claimed_bob) = env.convex_rpc(
                "query",
                "e2eeMembers:claim",
                json!({ "workspaceId": ews, "requestId": bob_req_id }),
                &env.convex_jwt(&bob_tok),
            );
            if st != 200 {
                return Err(format!("e2eeMembers:claim failed: {claimed_bob}"));
            }
            claimed_bob["value"]["keyPackageHex"]
                .as_str()
                .or_else(|| claimed_bob["keyPackageHex"].as_str())
                .ok_or_else(|| format!("claim missing keyPackageHex in {claimed_bob}"))?
                .to_string()
        };
        let expected_js_safety = js_invite_safety_number(&cred_a);
        if bob_safety != expected_js_safety {
            return Err(format!(
                "join safetyNumber {bob_safety} != JS SHA-256('lody-e2ee/safety-number/v1\\0'||pkg) {expected_js_safety}"
            ));
        }
        if bob_pending["safetyNumber"].as_str() != Some(expected_js_safety.as_str()) {
            return Err(format!(
                "listPending safetyNumber {} != JS {expected_js_safety}",
                bob_pending["safetyNumber"]
            ));
        }

        // Approve verified link invite for Bob (admin)
        let decide_bob = call(
            &client_a,
            "e2eeInviteDecide",
            json!({
                "workspaceId": ews,
                "requestId": bob_req_id,
                "approve": true
            }),
        );
        if decide_bob["ok"] != true {
            return Err(format!("decide_bob failed: {decide_bob}"));
        }
        let bob_refreshed = call(&client_bob, "e2eeRefresh", json!({ "workspaceId": ews }));
        if bob_refreshed["state"] != "unlocked" {
            return Err(format!(
                "bob expected unlocked after refresh, got {bob_refreshed}"
            ));
        }

        // Verify Bob has role: "admin" in e2eeManageList
        let manage_after_bob = call(&client_a, "e2eeManageList", json!({ "workspaceId": ews }));
        let bob_member = manage_after_bob["members"]
            .as_array()
            .and_then(|arr| {
                arr.iter()
                    .find(|m| m["email"].as_str() == Some("bob@lody.local") || m["role"] == "admin")
            })
            .ok_or_else(|| format!("bob admin member missing in {manage_after_bob}"))?;
        if bob_member["role"] != "admin" {
            return Err(format!(
                "bob expected role 'admin', got {}",
                bob_member["role"]
            ));
        }

        // Email invite for Carol -> unverified join MUST require confirmedSafetyNumber
        let inv_carol = call(
            &client_a,
            "e2eeInviteCreate",
            json!({
                "workspaceId": ews,
                "email": "carol@lody.local",
                "role": "member"
            }),
        );
        let inv_carol_url = inv_carol["inviteUrl"]
            .as_str()
            .ok_or("carol url")?
            .to_string();
        let join_carol = call(
            &client_carol,
            "e2eeInviteJoin",
            json!({ "memberOffer": inv_carol_url }),
        );
        let carol_req_id = join_carol["requestId"]
            .as_str()
            .ok_or("carol req")?
            .to_string();
        let carol_safety = join_carol["safetyNumber"]
            .as_str()
            .ok_or("carol safety")?
            .to_string();

        let no_confirm_err = try_call(
            &client_a,
            "e2eeInviteDecide",
            json!({
                "workspaceId": ews,
                "requestId": carol_req_id,
                "approve": true
            }),
        );
        if no_confirm_err.is_ok() {
            return Err(
                "e2eeInviteDecide approved unverified email join without confirmedSafetyNumber"
                    .to_string(),
            );
        }
        let confirm_ok = call(
            &client_a,
            "e2eeInviteDecide",
            json!({
                "workspaceId": ews,
                "requestId": carol_req_id,
                "approve": true,
                "confirmedSafetyNumber": carol_safety
            }),
        );
        if confirm_ok["ok"] != true {
            return Err(format!(
                "carol approve with confirmation failed: {confirm_ok}"
            ));
        }
        let carol_refreshed = call(&client_carol, "e2eeRefresh", json!({ "workspaceId": ews }));
        if carol_refreshed["state"] != "unlocked" {
            return Err(format!("carol expected unlocked, got {carol_refreshed}"));
        }
        carol_membership_for_revoke = Some(carol_req_id);

        // Corrupt keyPackageHex must be rejected by e2eeInviteListPending instead of fabricating safetyNumber
        let inv_corrupt = call(
            &client_a,
            "e2eeInviteCreate",
            json!({ "workspaceId": ews, "role": "member" }),
        );
        let corrupt_tok = inv_corrupt["invitationId"].as_str().ok_or("corrupt tok")?;
        let (_, _, bad_user_tok) = {
            let (uid, tok) = env.sign_up("Dave Bad", "dave@lody.local", "pass-dave-123");
            (uid.clone(), tok.clone(), (uid, tok))
        };
        let (dave_id, dave_tok) = bad_user_tok;
        let dave_jwt = env.convex_jwt(&dave_tok);
        let dave_seeds = NodeDeviceSecrets {
            transport_seed: [0x91; 32],
            encryption_seed: [0x92; 32],
            signature_seed: [0x93; 32],
        };
        let prof = ProtocolProfile::LODY_V1;
        let dave_ident = dave_seeds.derive_identity(&prof).expect("derive");
        let dave_kb = KeyBundle::from_parts(
            &dave_ident.control_public_key,
            &dave_ident.signing_public_key,
            &dave_ident.encryption_public_key,
            &dave_ident.transport_public_key,
        )
        .expect("kb");
        let dave_uid: LedgerUserId = {
            let mut out = [0u8; 32];
            out[0] = u8::try_from(dave_id.len()).expect("len");
            const ALPH: &[u8; 32] = b"0123456789abcdefghjkmnpqrstvwxyz";
            for (idx, ch) in dave_id.as_bytes().iter().enumerate() {
                let d = ALPH.iter().position(|c| c == ch).expect("crockford");
                for off in 0..5 {
                    let b = idx * 5 + off;
                    if (d >> (4 - off)) & 1 != 0 {
                        out[1 + b / 8] |= 1 << (7 - b % 8);
                    }
                }
            }
            out
        };
        let (ev_cbor, _) = sign_member_evidence_with_rnd(
            &dave_seeds.signature_seed,
            &MemberEvidenceFields {
                genesis: genesis_bytes,
                request_id: [0x77; 16],
                user_id: dave_uid,
                key_bundle: dave_kb,
                expires_at: Some(4_000_000_000_000),
            },
            &[0x88; 32],
            &prof,
        )
        .expect("sign evidence");
        let corrupt_pkg = json!({
            "version": 2,
            "evidenceHex": hex_encode(&ev_cbor),
            "credentialHash": "aa".repeat(32),
            "bindingSignature": "00".repeat(96)
        })
        .to_string();
        let (st_sub, sub_body) = env.convex_rpc(
            "mutation",
            "e2eeMembers:submit",
            json!({ "token": corrupt_tok, "keyPackageHex": corrupt_pkg }),
            &dave_jwt,
        );
        if st_sub != 200 {
            return Err(format!("submit corrupt pkg failed: {sub_body}"));
        }
        let pending_corrupt = try_call(
            &client_a,
            "e2eeInviteListPending",
            json!({ "workspaceId": ews }),
        );
        if pending_corrupt.is_ok() {
            return Err(
                "e2eeInviteListPending accepted corrupt keyPackage instead of rejecting it"
                    .to_string(),
            );
        }

        client_bob.stop().map_err(|e| format!("stop bob: {e:?}"))?;
        client_carol
            .stop()
            .map_err(|e| format!("stop carol: {e:?}"))?;
        Ok(())
    });

    run_gap("gap_2_manage_list_and_revoke_member", &mut failures, || {
        if let Some(ref dev_b) = paired_device_b_id {
            client_a
                .write_device_note(
                    ews.clone(),
                    dev_b.clone(),
                    "Note Label For B".into(),
                    Some("approver".into()),
                )
                .map_err(|e| format!("write_device_note failed: {e:?}"))?;
        }
        let manage = call(&client_a, "e2eeManageList", json!({ "workspaceId": ews }));
        let own_dev_id = manage["ownDeviceId"]
            .as_str()
            .ok_or("missing ownDeviceId")?;
        let devices = manage["devices"].as_array().ok_or("missing devices")?;
        let own_dev = devices
            .iter()
            .find(|d| d["deviceId"].as_str() == Some(own_dev_id))
            .ok_or("ownDevice missing from devices")?;
        let members = manage["members"].as_array().ok_or("missing members")?;
        let owner_member = members
            .iter()
            .find(|m| m["role"] == "owner")
            .ok_or("owner member missing")?;
        if own_dev["accountId"] != owner_member["accountId"] {
            return Err(format!(
                "ownDevice.accountId {} != ownerMember.accountId {}",
                own_dev["accountId"], owner_member["accountId"]
            ));
        }
        if owner_member["email"].as_str() != Some(email_a.as_str()) {
            return Err(format!(
                "ownerMember.email expected {email_a:?}, got {}",
                owner_member["email"]
            ));
        }
        if owner_member["name"].as_str().is_none_or(str::is_empty) {
            return Err(format!(
                "ownerMember.name expected populated, got {}",
                owner_member["name"]
            ));
        }
        if let Some(ref dev_b) = paired_device_b_id {
            let entry_b = devices
                .iter()
                .find(|d| d["deviceId"].as_str() == Some(dev_b.as_str()))
                .ok_or("device B missing in manageList")?;
            if entry_b["label"].as_str() != Some("Note Label For B")
                || entry_b["labelFromNote"] != true
            {
                return Err(format!(
                    "device B note label not preserved in manageList: {entry_b}"
                ));
            }
        }

        if let Some(ref carol_mid) = carol_membership_for_revoke {
            let revoke = try_call(
                &client_a,
                "e2eeManageAction",
                json!({
                    "workspaceId": ews,
                    "action": "revoke_member",
                    "targetId": carol_mid
                }),
            )
            .map_err(|e| format!("revoke_member failed: {e:?}"))?;
            if revoke["ok"] != true || revoke["status"] != "revoked" {
                return Err(format!("revoke_member unexpected reply: {revoke}"));
            }
            let after = call(&client_a, "e2eeManageList", json!({ "workspaceId": ews }));
            let still_present = after["members"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|m| m["accountId"] == *carol_mid));
            if still_present {
                return Err(format!("carol {carol_mid} still present after revocation"));
            }

            // The paired phone was offline throughout the membership change.
            // Match iOS activation, without a manual refresh or a second pairing.
            let events = Arc::new(Events::default());
            let phone = env.open("device-b", &token_a, &user_a_id, &events);
            e2ee(&phone, &ews, "unlock");
            e2ee(&phone, &ews, "sync_ledger");
            let state = phone
                .e2ee_state(ews.clone())
                .map_err(|e| format!("reopened device B: {e:?}"))?;
            if !matches!(
                state,
                Some(MobileE2eeState::Unlocked {
                    epoch: Some(epoch),
                    can_seal_writes: true,
                    ref installed_epochs,
                    ..
                }) if epoch > 0 && revoke["epoch"] == epoch && installed_epochs.contains(&epoch)
            ) {
                return Err(format!("device B cannot write after rotation: {state:?}"));
            }

            verify_note_after_rotation(&client_a, &phone, &ews, &user_a_id)?;
            phone.stop().map_err(|e| format!("stop device B: {e:?}"))?;
        }
        Ok(())
    });

    // 4. e2eeMachineOffer Poll Status Normalization
    run_gap("gap_4_machine_offer_poll_registered", &mut failures, || {
        let machine_id = "m-e2ee-poll-test";
        let machine_secrets = NodeDeviceSecrets {
            transport_seed: [0x51; 32],
            encryption_seed: [0x52; 32],
            signature_seed: [0x53; 32],
        };
        let prof = ProtocolProfile::LODY_V1;
        let machine_ident = machine_secrets.derive_identity(&prof).expect("derive");
        let machine_kb = lody_core::e2ee::machine_pairing::KeyBundle {
            control_public_key: machine_ident.control_public_key,
            signing_public_key: machine_ident.signing_public_key,
            encryption_public_key: machine_ident.encryption_public_key,
            transport_public_key: machine_ident.transport_public_key,
        };
        let machine_cred = [0x66u8; 32];
        let machine_cred_hash = sha256(&machine_cred);
        let convex = env.url("convexUrl");

        // Offer 1: create -> claim -> poll -> approve (admits machine on ledger)
        let o1 = call(
            &client_a,
            "e2eeMachineOffer",
            json!({ "operation": "create", "workspaceId": ews, "machineId": machine_id }),
        );
        let o1_id = o1["offerId"].as_str().ok_or("o1 offerId")?.to_string();
        let o1_cmd =
            RemoteMachineCommandV2::decode_payload(o1["offer"].as_str().ok_or("o1 offer")?)
                .map_err(|e| format!("decode o1: {e:?}"))?;
        if o1_cmd.offer.deployment_url != convex || o1_cmd.offer.ingress_url != env.url("siteUrl") {
            return Err("machine offer must use separate Convex and site origins".into());
        }
        let o1_psid: [u8; 16] = hex_decode(&o1_id).try_into().expect("16B psid");
        let o1_mat = LocalE2eePrepareResponseV2::build_signed(
            machine_id.to_string(),
            genesis_bytes,
            o1_cmd.offer.membership_id,
            o1_psid,
            machine_kb.clone(),
            machine_cred_hash,
            MachineKeyProtection::OsKeystore,
            &SignatureSeed::from_bytes(machine_secrets.signature_seed),
            &prof,
        )
        .map_err(|e| format!("build_signed o1: {e:?}"))?;
        let o1_mac = remote_machine_claim_mac_v1(
            &o1_cmd.claim_secret.ok_or("o1 claim_secret")?,
            &o1_psid,
            &genesis_bytes,
            &o1_mat,
        )
        .map_err(|e| format!("mac o1: {e:?}"))?;
        let (st1, r1) = env.send(
            env.http
                .post(format!("{convex}/api/e2ee/machine-pairing/claim"))
                .json(&json!({
                    "workspaceId": ews,
                    "pairingSessionId": o1_id,
                    "token": hex_encode(&o1_cmd.offer.token),
                    "material": o1_mat,
                    "claimMac": hex_encode(&o1_mac),
                })),
        );
        if st1 != 200 {
            return Err(format!("claim o1 failed ({st1}): {r1}"));
        }
        let p1 = call(
            &client_a,
            "e2eeMachineOffer",
            json!({ "operation": "poll", "workspaceId": ews, "offerId": o1_id }),
        );
        if p1["status"] != "claimed" {
            return Err(format!("o1 poll expected claimed, got {p1}"));
        }
        let a1 = call(
            &client_a,
            "e2eeMachineOffer",
            json!({
                "operation": "approve",
                "workspaceId": ews,
                "offerId": o1_id,
                "machineId": machine_id,
                "confirmationSummary": p1["confirmationSummary"]
            }),
        );
        if a1["status"] != "approved" {
            return Err(format!("o1 approve expected approved, got {a1}"));
        }

        // Offer 2: create -> claim -> authorizeExisting on server (status="admitted") -> poll must return "registered"
        let o2 = call(
            &client_a,
            "e2eeMachineOffer",
            json!({ "operation": "create", "workspaceId": ews, "machineId": machine_id }),
        );
        let o2_id = o2["offerId"].as_str().ok_or("o2 offerId")?.to_string();
        let o2_cmd =
            RemoteMachineCommandV2::decode_payload(o2["offer"].as_str().ok_or("o2 offer")?)
                .map_err(|e| format!("decode o2: {e:?}"))?;
        let o2_psid: [u8; 16] = hex_decode(&o2_id).try_into().expect("16B psid");
        let o2_mat = LocalE2eePrepareResponseV2::build_signed(
            machine_id.to_string(),
            genesis_bytes,
            o2_cmd.offer.membership_id,
            o2_psid,
            machine_kb,
            machine_cred_hash,
            MachineKeyProtection::OsKeystore,
            &SignatureSeed::from_bytes(machine_secrets.signature_seed),
            &prof,
        )
        .map_err(|e| format!("build_signed o2: {e:?}"))?;
        let o2_mac = remote_machine_claim_mac_v1(
            &o2_cmd.claim_secret.ok_or("o2 claim_secret")?,
            &o2_psid,
            &genesis_bytes,
            &o2_mat,
        )
        .map_err(|e| format!("mac o2: {e:?}"))?;
        let (st2, r2) = env.send(
            env.http
                .post(format!("{convex}/api/e2ee/machine-pairing/claim"))
                .json(&json!({
                    "workspaceId": ews,
                    "pairingSessionId": o2_id,
                    "token": hex_encode(&o2_cmd.offer.token),
                    "material": o2_mat,
                    "claimMac": hex_encode(&o2_mac),
                })),
        );
        if st2 != 200 {
            return Err(format!("claim o2 failed ({st2}): {r2}"));
        }
        let (st_auth, r_auth) = env.convex_rpc(
            "mutation",
            "e2eeMachinePairing:authorizeExisting",
            json!({
                "workspaceId": ews,
                "credential": hex_encode(&machine_cred),
                "pairingSessionId": o2_id,
            }),
            &jwt_a,
        );
        if st_auth != 200 {
            return Err(format!("authorizeExisting failed ({st_auth}): {r_auth}"));
        }
        let p2 = call(
            &client_a,
            "e2eeMachineOffer",
            json!({ "operation": "poll", "workspaceId": ews, "offerId": o2_id }),
        );
        if p2["status"] != "registered" {
            return Err(format!(
                "e2eeMachineOffer(poll) on admitted offer expected 'registered', got {}",
                p2["status"]
            ));
        }
        Ok(())
    });

    // 5. LocalDataIncompatible canonical reason
    run_gap(
        "gap_5_local_data_incompatible_reason",
        &mut failures,
        || {
            let events_legacy = Arc::new(Events::default());
            let client_legacy = env.open("device-legacy", &token_a, &user_a_id, &events_legacy);
            client_legacy
                .mark_legacy_ts_e2ee_workspace(ews.clone())
                .map_err(|e| format!("mark_legacy_ts_e2ee_workspace: {e:?}"))?;
            let state_v2 = client_legacy
                .e2ee_state(ews.clone())
                .map_err(|e| format!("e2ee_state: {e:?}"))?;
            let status_json = call(&client_legacy, "e2eeStatus", json!({ "workspaceId": ews }));
            let v2_reason = match state_v2 {
                Some(MobileE2eeState::LocalDataIncompatible { reason, .. }) => reason,
                other => {
                    return Err(format!(
                        "expected LocalDataIncompatible state_v2, got {other:?}"
                    ));
                }
            };
            let norm = |s: &str| {
                s.split(':')
                    .next()
                    .unwrap_or("")
                    .to_ascii_lowercase()
                    .replace('_', "")
            };
            if norm(&v2_reason) != "localdataincompatible" {
                return Err(format!(
                    "LocalDataIncompatible state_v2 reason {v2_reason:?} does not normalize to 'localdataincompatible'"
                ));
            }
            let json_reason = status_json["reason"].as_str().unwrap_or("");
            if norm(json_reason) != "localdataincompatible" {
                return Err(format!(
                    "e2eeStatus reason {json_reason:?} does not normalize to 'localdataincompatible'"
                ));
            }
            client_legacy
                .stop()
                .map_err(|e| format!("stop legacy: {e:?}"))?;
            Ok(())
        },
    );

    // 6. e2ee_attachment_token force-refresh & unlock guard
    run_gap("gap_6_attachment_token_unlock_guard", &mut failures, || {
        let tok1 = client_a
            .e2ee_attachment_token(ews.clone())
            .map_err(|e| format!("mint attachment token: {e:?}"))?;
        let tok1_cached = client_a
            .e2ee_attachment_token(ews.clone())
            .map_err(|e| format!("cached attachment token: {e:?}"))?;
        if tok1 != tok1_cached {
            return Err("expected cached token on repeat non-forced call".to_string());
        }
        let tok_refreshed = client_a
            .refresh_e2ee_attachment_token(ews.clone(), true)
            .map_err(|e| format!("force-refresh attachment token: {e:?}"))?;
        if tok_refreshed == tok1 {
            return Err(
                "force_refresh=true returned stale cached token instead of minting new".to_string(),
            );
        }

        let _ = e2ee(&client_a, &ews, "lock");
        let locked_cached_res = client_a.e2ee_attachment_token(ews.clone());
        let locked_refresh_res = client_a.refresh_e2ee_attachment_token(ews.clone(), true);
        let _ = e2ee(&client_a, &ews, "unlock");
        if locked_cached_res.is_ok() {
            return Err(
                "e2ee_attachment_token succeeded while workspace was locked (returned cached token)"
                    .to_string(),
            );
        }
        if locked_refresh_res.is_ok() {
            return Err(
                "refresh_e2ee_attachment_token succeeded while workspace was locked".to_string(),
            );
        }
        Ok(())
    });

    client_a.stop().expect("stop device A");
    assert!(
        failures.is_empty(),
        "selfhost_gaps_journey failures:\n{}",
        failures.join("\n")
    );
}
