//! Tier-2 real selfhost E2E regression suite for mobile E2EE Recovery Vault (Device `R`
//! protocol), `.lodykey.json` v2 cold restore, `vaultPlan` accuracy, passkey vault setup &
//! dynamic `rp_id`/`user_id`, whole-vault replacement (`vaultReplace`, `vaultContinueReplacement`,
//! `vaultAbandonReplacement`), `vaultSecurityEvents`, and `e2eeReplaceCheckpoint`.
#![allow(clippy::disallowed_methods)]

use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientError, MobileClientEvent, MobileEventListener,
    MobileKekCustodyBridge, MobileLodyClient, MobilePasskeyAssertionOutcome, MobilePasskeyBridge,
    MobilePasskeyRegistrationOutcome, MobileProductionConfig, MobileTodayCommand,
    MobileTodaySyncState, open_mobile_lody_client_with_ca,
};
use loro_e2ee::dto::RecoveryVaultCiphertextDto;
use loro_e2ee::loro_e2ee_core::kdf::Argon2idParams;
use loro_e2ee::loro_e2ee_core::protocol::ledger::{
    DeviceKind, LedgerTip, LedgerView, hash_record_bytes,
};
use loro_e2ee::loro_e2ee_core::protocol::vault::{
    RecoveryVault, VaultCborValue, decode_vault_cbor, password_wrap_entry_id,
};
use loro_e2ee::loro_e2ee_core::{GroupId, ProtocolProfile};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const READY_ENV: &str = "LODY_SELFHOST_RECOVERY_VAULT_READY";
const JOURNEY: &str = "selfhost_recovery_vault_journey";
const WAIT: Duration = Duration::from_secs(30);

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
                "selfhost_e2ee_recovery_vault needs {}: {hint}",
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
fn selfhost_e2ee_recovery_vault() {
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
    assert!(
        status.success(),
        "selfhost_recovery_vault_journey failed: {status}"
    );
}

#[derive(Default)]
struct Events {
    seq: Mutex<u64>,
    changed: Condvar,
    log: Mutex<Vec<String>>,
}

impl Events {
    fn wait_for<T>(&self, what: &str, mut probe: impl FnMut() -> Option<T>) -> T {
        let deadline = Instant::now() + WAIT;
        loop {
            let seen = *self.seq.lock().expect("events");
            if let Some(found) = probe() {
                return found;
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                let log = self.log.lock().expect("log");
                let tail: Vec<_> = log
                    .iter()
                    .rev()
                    .take(8)
                    .map(|e| &e[..e.len().min(400)])
                    .collect();
                panic!("timed out waiting for {what}; latest events: {tail:#?}");
            }
            let guard = self.seq.lock().expect("events");
            drop(self.changed.wait_timeout_while(guard, left, |s| *s == seen));
        }
    }

    fn wait_event(&self, what: &str, from: usize, pred: impl Fn(&str) -> bool) -> String {
        self.wait_for(what, || {
            let log = self.log.lock().expect("log");
            log.iter().skip(from).find(|e| pred(e)).cloned()
        })
    }

    fn len(&self) -> usize {
        self.log.lock().expect("log").len()
    }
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

#[derive(Clone)]
struct RecordedPasskeyCall {
    op: &'static str,
    rp_id: String,
    user_id: String,
}

#[derive(Clone)]
struct MockPasskeyState {
    cred_id: Vec<u8>,
    prf_output: [u8; 32],
    calls: Arc<Mutex<Vec<RecordedPasskeyCall>>>,
}

impl MockPasskeyState {
    fn new(cred_id: Vec<u8>, prf_output: [u8; 32]) -> Self {
        Self {
            cred_id,
            prf_output,
            calls: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn calls(&self) -> Vec<RecordedPasskeyCall> {
        self.calls.lock().expect("passkey calls").clone()
    }
}

impl MobilePasskeyBridge for MockPasskeyState {
    fn create_credential(
        &self,
        _challenge: Vec<u8>,
        rp_id: String,
        user_id: String,
    ) -> Result<MobilePasskeyRegistrationOutcome, MobileClientError> {
        self.calls.lock().expect("calls").push(RecordedPasskeyCall {
            op: "create",
            rp_id,
            user_id,
        });
        Ok(MobilePasskeyRegistrationOutcome {
            credential_id: self.cred_id.clone(),
            user_verified: true,
            prf_enabled: true,
            prf_output: Some(self.prf_output.to_vec()),
            attestation_object: None,
            client_data_json: None,
        })
    }

    fn get_assertion(
        &self,
        _challenge: Vec<u8>,
        rp_id: String,
        _allow_credential_ids: Vec<Vec<u8>>,
    ) -> Result<MobilePasskeyAssertionOutcome, MobileClientError> {
        self.calls.lock().expect("calls").push(RecordedPasskeyCall {
            op: "assert",
            rp_id,
            user_id: String::new(),
        });
        Ok(MobilePasskeyAssertionOutcome {
            credential_id: self.cred_id.clone(),
            user_verified: true,
            prf_enabled: true,
            prf_output: Some(self.prf_output.to_vec()),
            authenticator_data: None,
            client_data_json: None,
            signature: None,
        })
    }
}

struct SharedPasskeyBridge(MockPasskeyState);
impl MobilePasskeyBridge for SharedPasskeyBridge {
    fn create_credential(
        &self,
        challenge: Vec<u8>,
        rp_id: String,
        user_id: String,
    ) -> Result<MobilePasskeyRegistrationOutcome, MobileClientError> {
        self.0.create_credential(challenge, rp_id, user_id)
    }

    fn get_assertion(
        &self,
        challenge: Vec<u8>,
        rp_id: String,
        allow_credential_ids: Vec<Vec<u8>>,
    ) -> Result<MobilePasskeyAssertionOutcome, MobileClientError> {
        self.0.get_assertion(challenge, rp_id, allow_credential_ids)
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

    fn open_with_passkey(
        &self,
        dir: &str,
        token: &str,
        user_id: &str,
        events: &Arc<Events>,
        passkey: Option<Box<dyn MobilePasskeyBridge>>,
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
                passkey,
                Box::new(Listener(Arc::clone(events))),
            )
            .expect("start client");
        client
    }

    fn open(
        &self,
        dir: &str,
        token: &str,
        user_id: &str,
        events: &Arc<Events>,
    ) -> Arc<MobileLodyClient> {
        self.open_with_passkey(dir, token, user_id, events, None)
    }

    fn ledger(&self, ws: &str, jwt: &str) -> (LedgerView, Vec<Vec<u8>>) {
        let (st, page) = self.convex_rpc(
            "action",
            "e2eeWorkspaces:history",
            json!({ "workspaceId": ws, "fromIndex": 0, "limit": 129 }),
            jwt,
        );
        assert_eq!(st, 200, "history failed: {page}");
        let val = &page["value"];
        let records: Vec<Vec<u8>> = val["recordsHex"]
            .as_array()
            .expect("recordsHex")
            .iter()
            .map(|v| hex::decode(v.as_str().expect("hex")).expect("decode rec"))
            .collect();
        let gid: GroupId = hex::decode(val["genesisHash"].as_str().expect("gid"))
            .expect("gid hex")
            .try_into()
            .expect("32B");
        let prof = ProtocolProfile::LODY_V1;
        let head = hash_record_bytes(records.last().expect("non-empty"), &prof).expect("head");
        let slices: Vec<&[u8]> = records.iter().map(Vec::as_slice).collect();
        let view = LedgerView::verify_ledger(
            gid,
            &slices,
            LedgerTip {
                head,
                length: records.len() as u64,
            },
            &prof,
        )
        .expect("verify ledger");
        (view, records)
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

fn attach(client: &MobileLodyClient, events: &Events, ws: &str, generation: u64) {
    let from = events.len();
    call(
        client,
        "hello",
        json!({ "protocol": 1, "generation": generation, "workspaceId": ws }),
    );
    call(client, "requestCatalog", json!({ "workspaceId": ws }));
    events.wait_event("workspace catalog", from, |e| {
        e.contains("catalogDelta") && e.contains(ws)
    });
}

fn random_hex_8() -> String {
    let bytes = loro_e2ee::clock::random_bytes::<8>().expect("rng");
    hex::encode(*bytes)
}

fn origin_host(origin: &str) -> String {
    let after_scheme = origin.split("://").nth(1).unwrap_or(origin);
    let authority = after_scheme.split('/').next().unwrap_or(after_scheme);
    authority.split(':').next().unwrap_or(authority).to_string()
}

fn run_step(name: &str, failures: &mut Vec<String>, f: impl FnOnce() -> Result<(), String>) {
    match f() {
        Ok(()) => println!("[PASS] {name}"),
        Err(err) => {
            println!("[FAIL] {name}: {err}");
            failures.push(format!("{name}: {err}"));
        }
    }
}

#[test]
#[ignore = "driven by selfhost_e2ee_recovery_vault, which owns the server and the CA trust"]
fn selfhost_recovery_vault_journey() {
    let ready_path = std::env::var_os(READY_ENV).expect("run via selfhost_e2ee_recovery_vault");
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
    let jwt_a = env.convex_jwt(&token_a);

    let mut failures = Vec::new();

    // -------------------------------------------------------------------------
    // BUG 1: `.lodykey.json` v2 export (`deviceCredential` + epoch keys) & Cold Restore
    // -------------------------------------------------------------------------
    run_step("bug_1_lodykey_v2_cold_restore", &mut failures, || {
        let events_a = Arc::new(Events::default());
        let client_a = env.open("b1-device-a", &token_a, &user_a_id, &events_a);
        let bundle_pw = "correct-horse-battery-staple-v2";
        let created = call(
            &client_a,
            "e2eeCreateWorkspace",
            json!({ "name": "Cold Restore Vault", "recoveryPassword": bundle_pw }),
        );
        let ws_id = created["workspaceId"]
            .as_str()
            .ok_or("missing workspaceId")?
            .to_string();
        let dev_a_hex = created["deviceId"]
            .as_str()
            .ok_or("missing deviceId")?
            .to_string();
        let bundle_json = created["recoveryBundleJson"]
            .as_str()
            .ok_or("e2eeCreateWorkspace missing recoveryBundleJson")?
            .to_string();

        // Write an encrypted Today entry on Device A.
        let canary = format!("ColdRestoreCanary-{}", random_hex_8());
        let date = "2026-12-17";
        client_a
            .today_open_page(ws_id.clone(), user_a_id.clone(), date.into(), None)
            .map_err(|e| format!("today open on A failed: {e:?}"))?;
        let written = client_a
            .today_command(
                ws_id.clone(),
                user_a_id.clone(),
                date.into(),
                MobileTodayCommand::InsertFirst {
                    text: Some(canary.clone()),
                    parent_id: None,
                },
            )
            .map_err(|e| format!("today write on A failed: {e:?}"))?;
        if !written.changed || written.page.sync_state != MobileTodaySyncState::Live {
            return Err("today write on A did not sync live".to_string());
        }

        // Fresh Device B with empty SqliteE2eeStore.
        let events_b = Arc::new(Events::default());
        let client_b = env.open("b1-device-b", &token_a, &user_a_id, &events_b);

        // Wrong password must fail closed.
        let wrong_res = try_call(
            &client_b,
            "e2eeRecovery",
            json!({
                "operation": "restore",
                "workspaceId": ws_id,
                "bundleJson": bundle_json,
                "password": "wrong-password-123456"
            }),
        );
        if wrong_res.is_ok() {
            return Err("cold restore accepted wrong bundle password".to_string());
        }

        // Real cold restore on fresh Device B.
        let restored = try_call(
            &client_b,
            "e2eeRecovery",
            json!({
                "operation": "restore",
                "workspaceId": ws_id,
                "bundleJson": bundle_json,
                "password": bundle_pw
            }),
        )
        .map_err(|e| format!("cold restore on fresh Device B failed: {e:?}"))?;
        if restored["ok"] != true {
            return Err(format!("cold restore ok != true: {restored}"));
        }
        let b_status = call(&client_b, "e2eeStatus", json!({ "workspaceId": ws_id }));
        if b_status["state"] != "unlocked" {
            return Err(format!(
                "Device B not unlocked after cold restore: {b_status}"
            ));
        }
        let dev_b_hex = b_status["deviceId"]
            .as_str()
            .ok_or("Device B missing deviceId")?
            .to_string();
        if dev_b_hex == dev_a_hex {
            return Err(
                "cold restore reused Device A deviceId instead of admitting fresh Device B"
                    .to_string(),
            );
        }

        // Verify Device B can actually decrypt previously encrypted Today message.
        attach(&client_b, &events_b, &ws_id, 1);
        events_b.wait_for("Device B reads encrypted Today canary", || {
            let page = client_b
                .today_open_page(ws_id.clone(), user_a_id.clone(), date.into(), None)
                .ok()?;
            page.visible
                .iter()
                .any(|row| row.text == canary)
                .then_some(())
        });

        client_b.stop().map_err(|e| format!("stop B: {e:?}"))?;
        client_a.stop().map_err(|e| format!("stop A: {e:?}"))?;
        Ok(())
    });

    // -------------------------------------------------------------------------
    // BUG 2: Recovery Vault Device `R` + `Argon2idParams::recovery_vault_v1()` + Restore after Creator Revoked
    // -------------------------------------------------------------------------
    run_step("bug_2_recovery_vault_r_and_kdf", &mut failures, || {
        let (u2_id, u2_tok) = env.sign_up("Vault User Two", "u2@lody.local", "pass-u2-123456");
        let u2_jwt = env.convex_jwt(&u2_tok);
        let events_a = Arc::new(Events::default());
        let client_a = env.open("b2-device-a", &u2_tok, &u2_id, &events_a);
        let created = call(
            &client_a,
            "e2eeCreateWorkspace",
            json!({ "name": "Vault Device R Test" }),
        );
        let ws_id = created["workspaceId"].as_str().ok_or("ws")?.to_string();
        let dev_a_hex = created["deviceId"].as_str().ok_or("dev_a")?.to_string();

        let date = "2026-12-17";
        let canary = format!("VaultRCanary-{}", random_hex_8());
        client_a
            .today_open_page(ws_id.clone(), u2_id.clone(), date.into(), None)
            .map_err(|e| format!("today open failed: {e:?}"))?;
        let _ = client_a
            .today_command(
                ws_id.clone(),
                u2_id.clone(),
                date.into(),
                MobileTodayCommand::InsertFirst {
                    text: Some(canary.clone()),
                    parent_id: None,
                },
            )
            .map_err(|e| format!("today write failed: {e:?}"))?;

        let setup = call(
            &client_a,
            "e2eeRecovery",
            json!({ "operation": "vaultSetup", "method": "file", "workspaceId": ws_id }),
        );
        let vault_id = setup["vaultId"].as_str().ok_or("vaultId")?.to_string();
        let file_b64 = setup["recoveryFileB64"]
            .as_str()
            .ok_or("recoveryFileB64")?
            .to_string();

        // Verify vaultSetPassword uses Argon2idParams::recovery_vault_v1() (65536 KiB, t=3, p=1).
        let vault_pw = "strong-vault-password-v1-check";
        let _ = call(
            &client_a,
            "e2eeRecovery",
            json!({
                "operation": "vaultSetPassword",
                "fileBase64": file_b64,
                "newPassword": vault_pw
            }),
        );
        let pw_entry_id = password_wrap_entry_id(&vault_id, 0).map_err(|e| format!("{e}"))?;
        let (st_pw, pw_val) = env.convex_rpc(
            "query",
            "e2eeRecoveryVault:readEntry",
            json!({ "vaultId": vault_id, "entryId": pw_entry_id }),
            &u2_jwt,
        );
        if st_pw != 200 || pw_val["value"].is_null() {
            return Err(format!("read password wrap entry failed: {pw_val}"));
        }
        let dto: RecoveryVaultCiphertextDto =
            serde_json::from_value(pw_val["value"].clone()).map_err(|e| format!("dto: {e}"))?;
        let ct = dto.to_core().map_err(|e| format!("to_core: {e}"))?;
        let cbor = decode_vault_cbor(&ct.body).map_err(|e| format!("cbor: {e}"))?;
        let VaultCborValue::Array(items) = cbor else {
            return Err("password wrap body is not CBOR array".to_string());
        };
        let (m, t, p) = match (&items[3], &items[4], &items[5]) {
            (
                VaultCborValue::Unsigned(m),
                VaultCborValue::Unsigned(t),
                VaultCborValue::Unsigned(p),
            ) => (*m, *t, *p),
            _ => return Err("password wrap CBOR missing KDF params".to_string()),
        };
        let expected_kdf = Argon2idParams::recovery_vault_v1();
        if m != u64::from(expected_kdf.m_cost_kib)
            || t != u64::from(expected_kdf.t_cost)
            || p != u64::from(expected_kdf.p_cost)
        {
            return Err(format!(
                "vaultSetPassword used Argon2id({m}, {t}, {p}) instead of recovery_vault_v1 ({}, {}, {})",
                expected_kdf.m_cost_kib, expected_kdf.t_cost, expected_kdf.p_cost
            ));
        }

        // Pair Device B, then revoke Creator Device A!
        let events_b = Arc::new(Events::default());
        let client_b = env.open("b2-device-b", &u2_tok, &u2_id, &events_b);
        let req_start = call(
            &client_b,
            "e2eePairStart",
            json!({ "mode": "requester", "workspaceId": ws_id, "deviceLabel": "Helper B" }),
        );
        let req_sid = req_start["pairingSessionId"].as_str().ok_or("sid")?;
        let req_code = req_start["pairingCode"].as_str().ok_or("code")?;
        let _ = call(
            &client_a,
            "e2eePairStart",
            json!({ "mode": "approver", "workspaceId": ws_id, "pairingCode": req_code }),
        );
        let _ = call(
            &client_a,
            "e2eePairApprove",
            json!({ "pairingSessionId": req_sid, "pairingCode": req_code, "workspaceId": ws_id, "approve": true }),
        );
        let poll_b = call(
            &client_b,
            "e2eePairPoll",
            json!({ "pairingSessionId": req_sid, "workspaceId": ws_id }),
        );
        if poll_b["status"] != "completed" {
            return Err(format!("pair B incomplete: {poll_b}"));
        }
        let revoke_a = call(
            &client_b,
            "e2eeManageAction",
            json!({ "workspaceId": ws_id, "action": "revoke_device", "targetId": dev_a_hex }),
        );
        if revoke_a["ok"] != true {
            return Err(format!("revoke A failed: {revoke_a}"));
        }
        client_a.stop().map_err(|e| format!("stop A: {e:?}"))?;

        // Fresh Device C restores with password even after Creator A is revoked!
        let events_c = Arc::new(Events::default());
        let client_c = env.open("b2-device-c", &u2_tok, &u2_id, &events_c);
        let restored = try_call(
            &client_c,
            "e2eeRecovery",
            json!({ "operation": "vaultRestore", "workspaceId": ws_id, "password": vault_pw }),
        )
        .map_err(|e| format!("vaultRestore after creator revoked failed: {e:?}"))?;
        if restored["ok"] != true {
            return Err(format!("vaultRestore ok != true: {restored}"));
        }
        let c_status = call(&client_c, "e2eeStatus", json!({ "workspaceId": ws_id }));
        if c_status["state"] != "unlocked" {
            return Err(format!("Device C not unlocked: {c_status}"));
        }
        attach(&client_c, &events_c, &ws_id, 1);
        events_c.wait_for(
            "Device C reads encrypted Today after creator revoked",
            || {
                let page = client_c
                    .today_open_page(ws_id.clone(), u2_id.clone(), date.into(), None)
                    .ok()?;
                page.visible
                    .iter()
                    .any(|row| row.text == canary)
                    .then_some(())
            },
        );

        client_c.stop().map_err(|e| format!("stop C: {e:?}"))?;
        client_b.stop().map_err(|e| format!("stop B: {e:?}"))?;
        Ok(())
    });

    // -------------------------------------------------------------------------
    // BUG 3: vaultPlan (Web/Desktop vault), Passkey VaultSetup + dynamic rp_id/user_id,
    //        VaultReplace, VaultContinueReplacement, VaultAbandonReplacement, VaultSecurityEvents
    // -------------------------------------------------------------------------
    run_step("bug_3a_vault_plan_web_created_vault", &mut failures, || {
        let (u3_id, u3_tok) = env.sign_up("Web User Three", "u3@lody.local", "pass-u3-123456");
        let events_web = Arc::new(Events::default());
        let client_web = env.open("b3-web-creator", &u3_tok, &u3_id, &events_web);
        let ws_name = "Web Desktop Vault Workspace";
        let created = call(
            &client_web,
            "e2eeCreateWorkspace",
            json!({ "name": ws_name }),
        );
        let ws_id = created["workspaceId"].as_str().ok_or("ws_id")?.to_string();
        let dev_web_hex = created["deviceId"].as_str().ok_or("dev")?.to_string();

        // Read creator secrets from SqliteE2eeStore? Even simpler: export v2 bundle? No, we want to test
        // a vault created on Web/Desktop WITHOUT any local e2ee_vault_state.json on a fresh mobile client D!
        // Create vault via client_web OR directly on server, then open a brand-new mobile client D (zero vault JSON!).
        let _ = call(
            &client_web,
            "e2eeRecovery",
            json!({
                "operation": "vaultSetup",
                "method": "password",
                "workspaceId": ws_id,
                "newPassword": "web-created-vault-password-1"
            }),
        );
        let _ = dev_web_hex;

        // Fresh mobile client D (never created or unlocked the vault locally; empty SqliteE2eeStore + no vault JSON).
        let events_d = Arc::new(Events::default());
        let pk_state_d = MockPasskeyState::new(vec![0x11, 0x22, 0x33], [0x44; 32]);
        let client_d = env.open_with_passkey(
            "b3-mobile-fresh-d",
            &u3_tok,
            &u3_id,
            &events_d,
            Some(Box::new(SharedPasskeyBridge(pk_state_d))),
        );
        let plan = call(
            &client_d,
            "e2eeRecovery",
            json!({ "operation": "vaultPlan" }),
        );
        let vp = &plan["vaultPlan"];
        if vp["hasVault"] != true {
            return Err(format!("vaultPlan expected hasVault=true, got {plan}"));
        }
        if vp["hasPassword"] != true {
            return Err(format!("vaultPlan expected hasPassword=true, got {plan}"));
        }
        if vp["passkeySupported"] != true {
            return Err(format!(
                "vaultPlan expected passkeySupported=true, got {plan}"
            ));
        }
        let ws_row = vp["workspaces"]
            .as_array()
            .and_then(|arr| arr.iter().find(|w| w["workspaceId"] == ws_id))
            .ok_or_else(|| format!("vaultPlan missing Web-created workspace {ws_id}: {plan}"))?;
        if ws_row["name"].as_str() != Some(ws_name) {
            return Err(format!(
                "vaultPlan workspace name expected {ws_name:?}, got {}",
                ws_row["name"]
            ));
        }
        if ws_row["covered"] != true || ws_row["backedUp"] != true {
            return Err(format!(
                "vaultPlan expected covered=true, backedUp=true for Web-created vault: {ws_row}"
            ));
        }
        client_d.stop().map_err(|e| format!("stop D: {e:?}"))?;
        client_web.stop().map_err(|e| format!("stop web: {e:?}"))?;
        Ok(())
    });

    run_step(
        "bug_3b_passkey_setup_plan_restore_and_replacement_ops",
        &mut failures,
        || {
            let (u4_id, u4_tok) =
                env.sign_up("Passkey User Four", "u4@lody.local", "pass-u4-123456");
            let u4_jwt = env.convex_jwt(&u4_tok);
            let pk_state = MockPasskeyState::new(vec![0xAA, 0xBB, 0xCC, 0xDD], [0x5A; 32]);
            let events_e = Arc::new(Events::default());
            let client_e = env.open_with_passkey(
                "b3-passkey-e",
                &u4_tok,
                &u4_id,
                &events_e,
                Some(Box::new(SharedPasskeyBridge(pk_state.clone()))),
            );
            let created = call(
                &client_e,
                "e2eeCreateWorkspace",
                json!({ "name": "Passkey Vault WS" }),
            );
            let ws_id = created["workspaceId"].as_str().ok_or("ws")?.to_string();
            let date = "2026-12-17";
            let canary = format!("PasskeyCanary-{}", random_hex_8());
            client_e
                .today_open_page(ws_id.clone(), u4_id.clone(), date.into(), None)
                .map_err(|e| format!("today open failed: {e:?}"))?;
            let _ = client_e
                .today_command(
                    ws_id.clone(),
                    u4_id.clone(),
                    date.into(),
                    MobileTodayCommand::InsertFirst {
                        text: Some(canary.clone()),
                        parent_id: None,
                    },
                )
                .map_err(|e| format!("today write failed: {e:?}"))?;

            // VaultSetup with Passkey!
            let setup_pk = try_call(
                &client_e,
                "e2eeRecovery",
                json!({
                    "operation": "vaultSetup",
                    "method": "passkey",
                    "workspaceId": ws_id,
                    "passkeyLabel": "Selfhost Passkey"
                }),
            )
            .map_err(|e| format!("vaultSetup(passkey) failed: {e:?}"))?;
            let old_vault_id = setup_pk["vaultId"]
                .as_str()
                .ok_or("passkey vaultSetup missing vaultId")?
                .to_string();

            // Verify dynamic rp_id (from siteUrl, NOT "lody.ai") and real user_id (NOT "lody-user").
            let calls = pk_state.calls();
            let create_call = calls
                .iter()
                .find(|c| c.op == "create")
                .ok_or("MockPasskeyBridge create_credential not called")?;
            let expected_host = origin_host(&site);
            if create_call.rp_id != expected_host {
                return Err(format!(
                    "passkey rp_id expected dynamic {expected_host:?}, got {:?}",
                    create_call.rp_id
                ));
            }
            if create_call.user_id != u4_id {
                return Err(format!(
                    "passkey user_id expected {u4_id:?}, got {:?}",
                    create_call.user_id
                ));
            }

            // vaultPlan must report passkeyCount == 1, hasVault == true, covered == true.
            let plan_pk = call(
                &client_e,
                "e2eeRecovery",
                json!({ "operation": "vaultPlan" }),
            );
            if plan_pk["vaultPlan"]["passkeyCount"] != 1 {
                return Err(format!(
                    "vaultPlan passkeyCount expected 1, got {}",
                    plan_pk["vaultPlan"]["passkeyCount"]
                ));
            }
            let listed_pk = call(
                &client_e,
                "e2eeRecovery",
                json!({ "operation": "vaultListPasskeys" }),
            );
            if !listed_pk["passkeys"]
                .as_array()
                .is_some_and(|a| a.iter().any(|p| p["label"] == "Selfhost Passkey"))
            {
                return Err(format!(
                    "vaultListPasskeys missing enrolled passkey: {listed_pk}"
                ));
            }

            // Fresh Device E2 restores using Passkey only!
            let events_e2 = Arc::new(Events::default());
            let client_e2 = env.open_with_passkey(
                "b3-passkey-e2",
                &u4_tok,
                &u4_id,
                &events_e2,
                Some(Box::new(SharedPasskeyBridge(pk_state.clone()))),
            );
            let restored_pk = try_call(
                &client_e2,
                "e2eeRecovery",
                json!({ "operation": "vaultRestore", "workspaceId": ws_id }),
            )
            .map_err(|e| format!("passkey vaultRestore failed: {e:?}"))?;
            if restored_pk["ok"] != true {
                return Err(format!("passkey vaultRestore ok != true: {restored_pk}"));
            }
            attach(&client_e2, &events_e2, &ws_id, 1);
            events_e2.wait_for(
                "Device E2 reads encrypted Today via passkey restore",
                || {
                    let page = client_e2
                        .today_open_page(ws_id.clone(), u4_id.clone(), date.into(), None)
                        .ok()?;
                    page.visible
                        .iter()
                        .any(|row| row.text == canary)
                        .then_some(())
                },
            );

            // Whole-vault replacement: VaultReplace (method: "password", newPassword, compromised: false)
            let new_pw_1 = "whole-vault-replacement-pw-1";
            let (view_before, _) = env.ledger(&ws_id, &u4_jwt);
            let old_r_id = *view_before
                .inspect_state()
                .devices
                .iter()
                .find(|(_, d)| d.kind == DeviceKind::Recovery)
                .ok_or("missing initial R")?
                .0;

            let replaced = try_call(
                &client_e,
                "e2eeRecovery",
                json!({
                    "operation": "vaultReplace",
                    "method": "password",
                    "newPassword": new_pw_1,
                    "compromised": false
                }),
            )
            .map_err(|e| format!("whole-vault vaultReplace failed: {e:?}"))?;
            let new_vault_id = replaced["vaultId"]
                .as_str()
                .ok_or("vaultReplace missing new vaultId")?
                .to_string();
            if new_vault_id == old_vault_id {
                return Err("whole-vault vaultReplace reused old vaultId".to_string());
            }
            let (view_after_rep, _) = env.ledger(&ws_id, &u4_jwt);
            if view_after_rep
                .inspect_state()
                .devices
                .contains_key(&old_r_id)
            {
                return Err("whole-vault vaultReplace did not revoke old R".to_string());
            }

            // VaultSecurityEvents must return real events from accountSecurityEvents:list!
            let sec = try_call(
                &client_e,
                "e2eeRecovery",
                json!({ "operation": "vaultSecurityEvents" }),
            )
            .map_err(|e| format!("vaultSecurityEvents failed: {e:?}"))?;
            let sec_arr = sec["securityEvents"]
                .as_array()
                .ok_or_else(|| format!("missing securityEvents: {sec}"))?;
            let has_kind = |k: &str| sec_arr.iter().any(|e| e["kind"] == k);
            if !has_kind("vault_replacement_reserved")
                || !has_kind("vault_replacement_finished")
                || !has_kind("personal_device_recovered")
            {
                return Err(format!(
                    "missing expected security event kinds in {sec_arr:?}"
                ));
            }

            // VaultAbandonReplacement: reserve a replacement vault on Convex, then abandon it.
            let abandon_vid = hex::encode([0x71u8; 32]);
            let (st_res, res_body) = env.convex_rpc(
                "mutation",
                "e2eeRecoveryVault:reserveReplacementVault",
                json!({ "vaultId": abandon_vid }),
                &u4_jwt,
            );
            if st_res != 200 {
                return Err(format!("reserveReplacementVault failed: {res_body}"));
            }
            let abandoned = try_call(
                &client_e,
                "e2eeRecovery",
                json!({ "operation": "vaultAbandonReplacement" }),
            )
            .map_err(|e| format!("vaultAbandonReplacement failed: {e:?}"))?;
            if abandoned["ok"] != true {
                return Err(format!("vaultAbandonReplacement ok != true: {abandoned}"));
            }
            let plan_after_abandon = call(
                &client_e,
                "e2eeRecovery",
                json!({ "operation": "vaultPlan" }),
            );
            if plan_after_abandon["vaultPlan"]["replacing"] != false {
                return Err(format!(
                    "replacing still true after vaultAbandonReplacement: {plan_after_abandon}"
                ));
            }

            // VaultContinueReplacement: create + reserve a replacement vault with password, then finish via continueReplacement!
            let cont_pw = "continue-replacement-pw-999";
            let mut rng = loro_e2ee::clock::OsCryptoRng;
            let (cont_vault, cont_pw_ct, cont_idx_upd) = RecoveryVault::create_with_password(
                &site,
                cont_pw,
                &Argon2idParams::recovery_vault_v1(),
                &mut rng,
            )
            .map_err(|e| format!("create cont_vault: {e}"))?;
            let cont_vid = cont_vault.vault_id().to_string();
            let (st_r2, r2_body) = env.convex_rpc(
                "mutation",
                "e2eeRecoveryVault:reserveReplacementVault",
                json!({ "vaultId": cont_vid }),
                &u4_jwt,
            );
            if st_r2 != 200 {
                return Err(format!("reserve cont_vid failed: {r2_body}"));
            }
            let (st_p2, p2_body) = env.convex_rpc(
                "mutation",
                "e2eeRecoveryVault:putImmutable",
                json!({
                    "vaultId": cont_vid,
                    "entry": RecoveryVaultCiphertextDto::from_core(&cont_pw_ct),
                }),
                &u4_jwt,
            );
            if st_p2 != 200 {
                return Err(format!("putImmutable cont_pw failed: {p2_body}"));
            }
            let (st_c2, c2_body) = env.convex_rpc(
                "mutation",
                "e2eeRecoveryVault:compareAndSwapIndex",
                json!({
                    "vaultId": cont_vid,
                    "expected": null,
                    "next": RecoveryVaultCiphertextDto::from_core(&cont_idx_upd.ciphertext),
                    "referencedEntryIds": cont_idx_upd.referenced_entry_ids,
                }),
                &u4_jwt,
            );
            if st_c2 != 200 {
                return Err(format!("cas cont_idx failed: {c2_body}"));
            }
            let continued = try_call(
                &client_e,
                "e2eeRecovery",
                json!({
                    "operation": "vaultContinueReplacement",
                    "password": cont_pw,
                    "compromised": false
                }),
            )
            .map_err(|e| format!("vaultContinueReplacement failed: {e:?}"))?;
            if continued["ok"] != true || continued["vaultId"].as_str() != Some(cont_vid.as_str()) {
                return Err(format!("vaultContinueReplacement unexpected: {continued}"));
            }
            let plan_after_cont = call(
                &client_e,
                "e2eeRecovery",
                json!({ "operation": "vaultPlan" }),
            );
            if plan_after_cont["vaultPlan"]["replacing"] != false
                || plan_after_cont["vaultPlan"]["vaultId"].as_str() != Some(cont_vid.as_str())
            {
                return Err(format!(
                    "plan after continueReplacement unexpected: {plan_after_cont}"
                ));
            }

            client_e2.stop().map_err(|e| format!("stop E2: {e:?}"))?;
            client_e.stop().map_err(|e| format!("stop E: {e:?}"))?;
            Ok(())
        },
    );

    // -------------------------------------------------------------------------
    // BUG 4: e2eeReplaceCheckpoint must validate & wire pairingCode (not ignore it!)
    // -------------------------------------------------------------------------
    run_step(
        "bug_4_replace_checkpoint_pairing_code",
        &mut failures,
        || {
            let events_a = Arc::new(Events::default());
            let client_a = env.open("b4-device-a", &token_a, &user_a_id, &events_a);
            let created = call(
                &client_a,
                "e2eeCreateWorkspace",
                json!({ "name": "Checkpoint Replace WS" }),
            );
            let ws_id = created["workspaceId"].as_str().ok_or("ws")?.to_string();

            // Garbage pairingCode MUST be rejected, NOT silently ignored!
            let bad_ckpt = try_call(
                &client_a,
                "e2eeReplaceCheckpoint",
                json!({ "workspaceId": ws_id, "pairingCode": "garbage-invalid-pairing-code" }),
            );
            if bad_ckpt.is_ok() {
                return Err(
                    "e2eeReplaceCheckpoint ignored invalid pairingCode and succeeded!".to_string(),
                );
            }

            // Valid trusted checkpoint anchor "<position>:<head_hash>" must verify against ledger and succeed.
            let (view, _) = env.ledger(&ws_id, &jwt_a);
            let anchor_pos = view.position();
            let anchor_head = hex::encode(view.head());
            let good_ckpt = try_call(
                &client_a,
                "e2eeReplaceCheckpoint",
                json!({
                    "workspaceId": ws_id,
                    "pairingCode": format!("{anchor_pos}:{anchor_head}")
                }),
            )
            .map_err(|e| {
                format!("e2eeReplaceCheckpoint with valid checkpoint anchor failed: {e:?}")
            })?;
            if good_ckpt["ok"] != true || good_ckpt["state"] != "unlocked" {
                return Err(format!("unexpected checkpoint replace reply: {good_ckpt}"));
            }

            // Forged/non-existent checkpoint anchor MUST fail closed!
            let forged_ckpt = try_call(
                &client_a,
                "e2eeReplaceCheckpoint",
                json!({
                    "workspaceId": ws_id,
                    "pairingCode": format!("{anchor_pos}:{}", "ff".repeat(32))
                }),
            );
            if forged_ckpt.is_ok() {
                return Err("e2eeReplaceCheckpoint accepted forged checkpoint hash!".to_string());
            }

            client_a.stop().map_err(|e| format!("stop A: {e:?}"))?;
            Ok(())
        },
    );

    assert!(
        failures.is_empty(),
        "selfhost_recovery_vault_journey failures:\n{}",
        failures.join("\n")
    );
}
