//! Tier-2 mobile end-to-end test against the single authoritative self-host backend
//! (`apps/cli-rs/parity-e2e/mobile-selfhost-server.mts --split-origins`): real HTTPS
//! Convex / Site / Streams origins, real sqlite-riverrun, real `lody` daemon and
//! `lody-scripted-acp`, driven through the production mobile client.
//!
//! `selfhost_e2e` owns the server process and re-runs this binary's ignored
//! `selfhost_journey` with `SSL_CERT_FILE` pointing at the server's dev CA for Streams.
//! Apple control and RPC clients also need the CA passed explicitly. Missing Node or
//! `pnpm install` output fails the test. `LODY_SELFHOST_NODE` overrides `node`.
#![allow(clippy::disallowed_methods)]

use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE_NO_PAD},
};
use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientError, MobileClientEvent, MobileEventListener,
    MobileKekCustodyBridge, MobileLodyClient, MobileProductionConfig, MobileTodayCommand,
    MobileTodaySyncState, open_encrypted_attachment, open_mobile_lody_client_production,
    seal_encrypted_attachment,
};
use lody_ports::{MachineId, PortErrorKind, WorkspaceId};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const READY_ENV: &str = "LODY_SELFHOST_E2E_READY";
const JOURNEY: &str = "selfhost_journey";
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
                "selfhost_e2e needs {}: {hint}",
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
            .arg(root.join("apps/cli-rs/target/selfhost-e2e-certs"))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap_or_else(|e| {
                panic!("selfhost_e2e cannot spawn {node:?} (set LODY_SELFHOST_NODE): {e}")
            });
        // The server prints exactly one JSON readiness line once every origin and the daemon are up.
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
        // SIGTERM lets the server stop its daemon and sandbox before exiting.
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
fn selfhost_e2e() {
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
    assert!(status.success(), "selfhost journey failed: {status}");
}

/// Wakes waiters on every client event so polls re-check real state, bounded by [`WAIT`].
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

    /// Waits until some event recorded since `from` satisfies `pred`.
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

/// Keychain stand-in: a framed identity wrap, stable across cold restarts.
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
    token: String,
    instance_id: String,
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

    fn data_dir(&self) -> PathBuf {
        self.data.path().join("rust-repo")
    }

    fn config(&self, read_only_offline: bool) -> MobileProductionConfig {
        MobileProductionConfig {
            server_id: String::new(),
            base_data_dir: self.data_dir().to_string_lossy().into_owned(),
            initial_workspace_id: None,
            read_only_offline,
            instance_id: self.instance_id.clone(),
            control_api_url: self.url("convexUrl"),
            auth_issuer_url: self.url("siteUrl"),
            streams_sync_url: Some(self.url("workerUrl")),
            user_id: Some(
                self.ready["testAccount"]["userId"]
                    .as_str()
                    .expect("uid")
                    .into(),
            ),
        }
    }

    fn open(&self, events: &Arc<Events>, read_only_offline: bool) -> Arc<MobileLodyClient> {
        let config = self.config(read_only_offline);
        let client = if cfg!(target_vendor = "apple") && !read_only_offline {
            // Apple's platform verifier ignores SSL_CERT_FILE for auth, control and RPC.
            lody_mobile_uniffi::open_mobile_lody_client_with_ca(
                config,
                Some(self.url("caCertPath").into()),
            )
        } else {
            open_mobile_lody_client_production(config)
        }
        .expect("open production client");
        client
            .start(
                Box::new(Auth(self.token.clone())),
                Some(Box::new(Keychain)),
                None,
                Box::new(Listener(Arc::clone(events))),
            )
            .expect("start client");
        client
    }

    fn violations(&self) -> Value {
        let url = format!("{}/__audit/violations", self.url("convexUrl"));
        self.send(self.http.get(url)).1
    }
}

fn call(client: &MobileLodyClient, method: &str, params: Value) -> Value {
    let raw = client
        .runtime_call(method.into(), params.to_string())
        .unwrap_or_else(|e| panic!("{method} failed: {e:?}"));
    serde_json::from_str(&raw).expect("reply json")
}

fn command(client: &MobileLodyClient, command: Value) -> Value {
    let cmd = json!({ "schemaVersion": 1, "command": command });
    let raw = client
        .execute_json(cmd.to_string())
        .unwrap_or_else(|e| panic!("{} {} failed: {e:?}", command["domain"], command["action"]));
    serde_json::from_str::<Value>(&raw).expect("command reply")["reply"]["data"].take()
}

fn scan_namespaces(
    dir: &Path,
    phase: &str,
    plain_ws: &str,
    encrypted_ws: &str,
    nonce: &str,
    secrets: [(&str, &str); 2],
) {
    let plain = format!("ns_{}.sqlite3", hex::encode(plain_ws));
    let encrypted = format!("ns_{}.sqlite3", hex::encode(encrypted_ws));
    let mut needles = Vec::new();
    for (label, text) in secrets {
        needles.push((label, "utf8", text.to_owned()));
        needles.push((label, "hex", hex::encode(text)));
        needles.push((label, "HEX", hex::encode_upper(text)));
        // A canary may be embedded in a larger Base64 payload. Match full triples at
        // all three alignments so surrounding bytes and padding cannot hide it.
        for offset in 0..3 {
            let bytes = &text.as_bytes()[offset..];
            let triples = &bytes[..bytes.len() / 3 * 3];
            let standard = STANDARD_NO_PAD.encode(triples);
            let url = URL_SAFE_NO_PAD.encode(triples);
            if url != standard {
                needles.push((label, "base64url", url));
            }
            needles.push((label, "base64", standard));
        }
    }
    let mut databases = 0;
    let mut wals = 0;
    let mut shms = 0;
    let mut scanned = 0;
    let mut encrypted_wal_bytes = 0;
    let mut controls = 0;
    let mut leaks = Vec::new();
    for entry in std::fs::read_dir(dir).expect("mobile namespaces") {
        let path = entry.expect("namespace entry").path();
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .expect("namespace filename");
        if !name.starts_with("ns_") {
            continue;
        }
        let db = name
            .strip_suffix("-wal")
            .or_else(|| name.strip_suffix("-shm"))
            .unwrap_or(name);
        if !db.ends_with(".sqlite3") {
            continue;
        }
        let bytes = std::fs::read(&path).expect("read namespace file");
        scanned += bytes.len();
        if name.ends_with("-wal") {
            wals += 1;
            if db == encrypted {
                encrypted_wal_bytes = bytes.len();
            }
        } else if name.ends_with("-shm") {
            shms += 1;
        } else {
            databases += 1;
        }
        if db == plain {
            controls += bytes
                .windows(nonce.len())
                .filter(|w| *w == nonce.as_bytes())
                .count();
        }
        for (label, encoding, needle) in &needles {
            if bytes.windows(needle.len()).any(|w| w == needle.as_bytes()) {
                leaks.push((name.to_owned(), label, encoding));
            }
        }
    }
    println!(
        "R19 {phase}: db={databases} wal={wals} shm={shms} bytes={scanned} plaintext_control_hits={controls} encrypted_canary_hits={}",
        leaks.len()
    );
    assert!(leaks.is_empty(), "R19 plaintext leaks: {leaks:?}");
    if phase == "live" {
        assert!(
            encrypted_wal_bytes > 0,
            "scan missed the live encrypted WAL"
        );
    }
    for db in [plain, encrypted] {
        assert!(dir.join(db).metadata().expect("workspace database").len() > 0);
    }
    assert!(controls > 0, "plaintext prompt absent from its namespace");
}

#[test]
#[ignore = "driven by selfhost_e2e, which owns the server and the CA trust"]
fn selfhost_journey() {
    let ready_path = std::env::var_os(READY_ENV).expect("run via selfhost_e2e");
    let ready: Value =
        serde_json::from_slice(&std::fs::read(ready_path).expect("ready")).expect("ready json");
    let ca = std::fs::read(ready["caCertPath"].as_str().expect("ca")).expect("ca pem");
    let http = reqwest::Client::builder()
        .add_root_certificate(reqwest::Certificate::from_pem(&ca).expect("ca cert"))
        .build()
        .expect("http client");
    let rt = tokio::runtime::Runtime::new().expect("tokio");
    let mut env = Env {
        ready,
        token: String::new(),
        instance_id: String::new(),
        http,
        rt,
        data: tempfile::tempdir().expect("data dir"),
    };
    let (site, convex, worker) = (
        env.url("siteUrl"),
        env.url("convexUrl"),
        env.url("workerUrl"),
    );
    assert!(
        site != convex && convex != worker && site != worker,
        "three origins"
    );

    // 1. Split origins: discovery and Better Auth live on Site, which refuses Convex traffic.
    let (_, wk) = env.send(
        env.http
            .get(format!("{site}/.well-known/lody-configuration")),
    );
    assert_eq!(
        (wk["controlApiUrl"].as_str(), wk["streamsSyncUrl"].as_str()),
        (Some(&*convex), Some(&*worker))
    );
    env.instance_id = wk["instanceId"].as_str().expect("instanceId").into();
    assert_eq!(
        env.send(env.http.post(format!("{site}/api/mutation")).body("{}"))
            .0,
        410
    );
    assert_eq!(
        env.send(env.http.post(format!("{site}/api/query")).body("{}"))
            .0,
        403
    );
    let creds = json!({ "email": env.ready["testAccount"]["email"], "password": env.ready["testAccount"]["password"] });
    let (status, signed_in) = env.send(
        env.http
            .post(format!("{site}/api/auth/sign-in/email"))
            .json(&creds),
    );
    assert_eq!(status, 200, "{signed_in}");
    env.token = signed_in["token"].as_str().expect("token").into();

    // Seeing the plaintext nonce proves that the wire audit observes this client's traffic.
    let today = format!("selfhost-today-{}", std::process::id());
    let chat = format!("selfhost-chat-{}", std::process::id());
    let nonce = format!("selfhost-nonce-{}", std::process::id());
    for (label, text) in [
        ("e2ee-today", &today),
        ("e2ee-chat", &chat),
        ("plaintext-control", &nonce),
    ] {
        let canary = json!({ "label": label, "text": text });
        let (status, _) = env.send(
            env.http
                .post(format!("{convex}/__audit/canaries"))
                .json(&canary),
        );
        assert_eq!(status, 201);
    }

    // 2. Plaintext workspace: pin, catalog from the real daemon, and a scripted-acp round trip.
    let events = Arc::new(Events::default());
    let client = env.open(&events, false);
    let ws = env.url("workspaceId");
    let machine = env.url("machineId");
    client
        .verify_plaintext_workspace(ws.clone())
        .expect("pin plaintext");
    client.set_active(true).expect("active");
    attach(&client, &events, &ws, 1);
    events.wait_event("daemon machine online", 0, |e| {
        e.contains("onlineMachineIds") && e.contains(&machine)
    });
    events.wait_event("daemon project in catalog", 0, |e| {
        e.contains("catalogDelta") && e.contains("projects") && e.contains(&machine)
    });
    let sid = "7f3c2a10-5d2b-4c1e-9a8f-1b2c3d4e5f60";
    let created = call(
        &client,
        "createSession",
        json!({
            "workspaceId": ws, "sessionId": sid, "machineId": machine,
            "agentConfigId": env.url("agentConfigId"), "title": "Selfhost E2E",
            "prompt": format!("Mobile selfhost turn [{nonce}]"), "billingEntitlement": null,
        }),
    );
    assert_eq!(created["state"], "created", "{created}");
    let from = events.len();
    call(&client, "openSession", json!({ "sessionId": sid }));
    events.wait_event("scripted-acp reply echoing the nonce", from, |e| {
        e.contains(&format!("Echo: Mobile selfhost turn [{nonce}]")) && e.contains("assistant")
    });

    // Feature RPC over Streams gets a validated daemon reply (this daemon runs without preview
    // control, so the reply is its typed refusal rather than a timeout); unpinned fails closed.
    let host = client
        .host_bridge_adapter()
        .expect("host bridge")
        .expect("attached");
    let rpc = host
        .remote_machine_rpc()
        .expect("production wires Streams RPC");
    let preview_status = |ws: &str, id: &str| {
        let (ws, target) = (WorkspaceId(ws.into()), MachineId(machine.clone()));
        let params = json!({ "sessionId": sid });
        env.rt.block_on(rpc.send_feature_rpc(
            &ws,
            &target,
            id,
            "session/preview-status",
            params,
            None,
        ))
    };
    let ping = env
        .rt
        .block_on(rpc.send_feature_rpc(
            &WorkspaceId(ws.clone()),
            &MachineId(machine.clone()),
            "selfhost-ping",
            "machine/ping",
            json!({ "requestId": "selfhost-ping" }),
            None,
        ))
        .expect("plaintext machine/ping round trip");
    assert_eq!(
        (
            &ping.result["type"],
            &ping.result["machineId"],
            &ping.result["success"]
        ),
        (
            &json!("machine/ping_response"),
            &json!(machine),
            &json!(true)
        ),
        "{}",
        ping.result
    );
    let refused = preview_status(&ws, "selfhost-preview").expect_err("no preview control");
    assert_eq!(
        (refused.kind, refused.message.as_str()),
        (PortErrorKind::Unavailable, "method_unavailable")
    );
    let unpinned = preview_status("ws-never-pinned", "unpinned").expect_err("unpinned workspace");
    assert_eq!(unpinned.kind, PortErrorKind::Forbidden);

    // 3. E2EE: create, ledger sync, attach via a content grant, chat, Today and attachments.
    let created = call(
        &client,
        "e2eeCreateWorkspace",
        json!({ "name": "Selfhost Vault" }),
    );
    let ews = created["workspaceId"]
        .as_str()
        .expect("e2ee workspace")
        .to_string();
    assert_eq!(ews, env.url("e2eeWorkspaceId"));
    assert_eq!(
        call(&client, "e2eeStatus", json!({ "workspaceId": ews }))["state"],
        "unlocked"
    );
    command(
        &client,
        json!({"domain": "e2ee", "action": "sync_ledger", "workspace_id": ews}),
    );
    attach(&client, &events, &ews, 2);
    events.wait_event("encrypted workspace attached", 0, |e| {
        e.contains("WorkspaceAttached") && e.contains(&ews) && e.contains("Encrypted")
    });
    let user = env.ready["testAccount"]["userId"]
        .as_str()
        .expect("uid")
        .to_string();
    // The daemon belongs only to the plaintext workspace. Send a queued turn through
    // the encrypted session document and sync it without granting the daemon access.
    let encrypted_sid = "1fd1dd6c-54cd-4d70-84d1-792299f014f5";
    command(
        &client,
        json!({
            "domain": "session", "action": "create", "workspace_id": ews, "session_id": encrypted_sid,
            "payload": {"title": "Encrypted chat"}
        }),
    );
    command(
        &client,
        json!({
            "domain": "session", "action": "send_message", "workspace_id": ews, "session_id": encrypted_sid,
            "turn_id": "encrypted-turn", "payload": {"prompt": chat, "userId": user}
        }),
    );
    let date = "2026-12-16";
    client
        .today_open_page(ews.clone(), user.clone(), date.into(), None)
        .expect("open encrypted Today");
    let from = events.len();
    let insert = MobileTodayCommand::InsertFirst {
        text: Some(today.clone()),
        parent_id: None,
    };
    let written = client
        .today_command(ews.clone(), user.clone(), date.into(), insert)
        .expect("encrypted Today write");
    assert!(written.changed);
    assert_eq!(written.page.sync_state, MobileTodaySyncState::Live);
    events.wait_event("encrypted Today write synced", from, |e| {
        e.contains("\\\"synced\\\"") && e.contains(&ews)
    });
    let grant = client
        .e2ee_attachment_token(ews.clone())
        .expect("attachment grant");
    assert!(!grant.trim().is_empty());
    let body = [today.as_bytes(), &[7u8; 4096]].concat();
    let sealed = seal_encrypted_attachment(
        ews.clone(),
        sid.into(),
        "file".into(),
        "a.txt".into(),
        "text/plain".into(),
        body.clone(),
    )
    .expect("seal attachment");
    let leaks = |c: &[u8]| c.windows(today.len()).any(|w| w == today.as_bytes());
    assert!(sealed.chunks.iter().all(|c| !leaks(&c.ciphertext)));
    let (manifest, chunks) = (sealed.manifest_json, sealed.chunks);
    let opened =
        open_encrypted_attachment(ews.clone(), sid.into(), manifest.clone(), chunks.clone());
    assert_eq!(opened.expect("open attachment"), body);
    let rebound = open_encrypted_attachment(ews.clone(), "other-session".into(), manifest, chunks);
    assert!(rebound.is_err(), "attachment AAD must bind the session");

    // 4. Scan while the WAL is live and after suspension checkpoints the databases.
    let sync = command(
        &client,
        json!({"domain": "workspace", "action": "sync", "workspace_id": ews}),
    );
    assert_eq!(sync["blockedRooms"], 0, "{sync}");
    let scan = |phase| {
        scan_namespaces(
            &env.data_dir().join("repo/namespaces"),
            phase,
            &ws,
            &ews,
            &nonce,
            [("chat", &chat), ("today", &today)],
        )
    };
    scan("live");
    client.suspend(5_000).expect("suspend");
    scan("suspended");
    client.resume().expect("resume");
    client.trim_memory(1, 1).expect("trim");
    let second = open_mobile_lody_client_production(env.config(false));
    assert!(
        second.is_err(),
        "a second open must fail while the first client holds the lock"
    );
    client.stop().expect("stop");
    drop(client);

    // 5. First prove local recovery offline. Then keep custody and pins but set aside
    // the closed repo so the same device must download the encrypted documents.
    for offline in [true, false] {
        if !offline {
            std::fs::rename(
                env.data_dir().join("repo"),
                env.data.path().join("saved-repo"),
            )
            .expect("set aside closed local repo");
        }
        let events = Arc::new(Events::default());
        let client = env.open(&events, offline);
        command(
            &client,
            json!({"domain": "e2ee", "action": "unlock", "workspace_id": ews}),
        );
        assert_eq!(
            call(&client, "e2eeStatus", json!({ "workspaceId": ews }))["state"],
            "unlocked"
        );
        if !offline {
            attach(&client, &events, &ews, 1);
        }
        let session = |workspace: &str, session: &str| {
            command(
                &client,
                json!({
                    "domain": "session", "action": "get", "workspace_id": workspace, "session_id": session
                }),
            )
        };
        assert_eq!(session(&ews, encrypted_sid)["doc"]["mq"][0]["task"], chat);
        let page = client
            .today_open_page(ews.clone(), user.clone(), date.into(), None)
            .expect("reopen encrypted Today");
        assert!(
            page.visible.iter().any(|row| row.text == today),
            "missing Today canary (offline={offline})"
        );
        if offline {
            let plain = session(&ws, sid);
            assert!(
                plain["doc"]
                    .to_string()
                    .contains(&format!("Echo: Mobile selfhost turn [{nonce}]"))
            );
        }
        assert!(
            client.verify_plaintext_workspace(ews.clone()).is_err(),
            "the persisted encrypted pin must block a plaintext downgrade"
        );
        client.stop().expect("stop after restart");
    }

    // 6. Wire canary: the plaintext control was seen, the E2EE canaries never were.
    let violations = env.violations();
    let labels: Vec<_> = violations
        .as_array()
        .expect("violations")
        .iter()
        .map(|v| &v["label"])
        .collect();
    assert!(
        labels.iter().any(|l| *l == "plaintext-control"),
        "audit saw no client traffic"
    );
    assert!(
        labels.iter().all(|l| *l == "plaintext-control"),
        "E2EE plaintext leaked: {violations}"
    );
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
