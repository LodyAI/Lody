//! Tier-2 mobile end-to-end test against the single authoritative self-host backend
//! (`apps/cli-rs/parity-e2e/mobile-selfhost-server.mts --split-origins`): real HTTPS
//! Convex / Site / Streams origins, real sqlite-riverrun, real `lody` daemon and
//! `lody-scripted-acp`, driven only through the exported UniFFI surface.
//!
//! `selfhost_e2e` owns the server process and re-runs this binary's ignored
//! `selfhost_journey` with `SSL_CERT_FILE` pointing at the server's dev CA, because the
//! production client trusts only platform roots. Missing Node or `pnpm install` output
//! fails with a diagnostic instead of skipping. `LODY_SELFHOST_NODE` overrides `node`.
#![allow(clippy::disallowed_methods)]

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

    fn open(&self, dir: &str, events: &Arc<Events>) -> Arc<MobileLodyClient> {
        let client = open_mobile_lody_client_production(MobileProductionConfig {
            server_id: String::new(),
            base_data_dir: self.data.path().join(dir).to_string_lossy().into_owned(),
            initial_workspace_id: None,
            read_only_offline: false,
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
        })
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

fn e2ee(client: &MobileLodyClient, ws: &str, action: &str) -> Value {
    let cmd = json!({ "schemaVersion": 1, "command": {
        "domain": "e2ee", "action": action, "workspace_id": ws, "payload": {} } });
    let raw = client
        .execute_json(cmd.to_string())
        .unwrap_or_else(|e| panic!("e2ee {action} failed: {e:?}"));
    serde_json::from_str::<Value>(&raw).expect("e2ee reply")["reply"]["data"].clone()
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

    // Canaries: the E2EE secret must never reach the wire; the plaintext prompt nonce must,
    // which proves the audit actually observes this client's traffic.
    let secret = format!("selfhost-secret-{}", std::process::id());
    let nonce = format!("selfhost-nonce-{}", std::process::id());
    for (label, text) in [("e2ee-secret", &secret), ("plaintext-control", &nonce)] {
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
    let client = env.open("device-a", &events);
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

    // 3. E2EE: create, ledger sync, attach via a content grant, encrypted Today, attachments.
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
    e2ee(&client, &ews, "sync_ledger");
    attach(&client, &events, &ews, 2);
    events.wait_event("encrypted workspace attached", 0, |e| {
        e.contains("WorkspaceAttached") && e.contains(&ews) && e.contains("Encrypted")
    });
    let user = env.ready["testAccount"]["userId"]
        .as_str()
        .expect("uid")
        .to_string();
    let date = "2026-12-16";
    client
        .today_open_page(ews.clone(), user.clone(), date.into(), None)
        .expect("open encrypted Today");
    let from = events.len();
    let insert = MobileTodayCommand::InsertFirst {
        text: Some(secret.clone()),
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
    let body = [secret.as_bytes(), &[7u8; 4096]].concat();
    let sealed = seal_encrypted_attachment(
        ews.clone(),
        sid.into(),
        "file".into(),
        "a.txt".into(),
        "text/plain".into(),
        body.clone(),
    )
    .expect("seal attachment");
    let leaks = |c: &[u8]| c.windows(secret.len()).any(|w| w == secret.as_bytes());
    assert!(sealed.chunks.iter().all(|c| !leaks(&c.ciphertext)));
    let (manifest, chunks) = (sealed.manifest_json, sealed.chunks);
    let opened =
        open_encrypted_attachment(ews.clone(), sid.into(), manifest.clone(), chunks.clone());
    assert_eq!(opened.expect("open attachment"), body);
    let rebound = open_encrypted_attachment(ews.clone(), "other-session".into(), manifest, chunks);
    assert!(rebound.is_err(), "attachment AAD must bind the session");

    // 4. Lifecycle: the repo lock is held while running and released by stop().
    client.suspend(5_000).expect("suspend");
    client.resume().expect("resume");
    client.trim_memory(1, 1).expect("trim");
    let second = open_mobile_lody_client_production(MobileProductionConfig {
        base_data_dir: env
            .data
            .path()
            .join("device-a")
            .to_string_lossy()
            .into_owned(),
        server_id: String::new(),
        initial_workspace_id: None,
        read_only_offline: false,
        instance_id: env.instance_id.clone(),
        control_api_url: convex.clone(),
        auth_issuer_url: site.clone(),
        streams_sync_url: None,
        user_id: None,
    });
    assert!(
        second.is_err(),
        "a second open must fail while the first client holds the lock"
    );
    client.stop().expect("stop");
    drop(client);

    // 5. Cold restart: persisted pin + keychain unlock restore the encrypted Today entry.
    let events = Arc::new(Events::default());
    let client = env.open("device-a", &events);
    e2ee(&client, &ews, "unlock");
    assert_eq!(
        call(&client, "e2eeStatus", json!({ "workspaceId": ews }))["state"],
        "unlocked"
    );
    let page = client
        .today_open_page(ews.clone(), user, date.into(), None)
        .expect("reopen encrypted Today");
    assert!(
        page.visible.iter().any(|row| row.text == secret),
        "{:?}",
        page.visible
    );
    let downgrade = client.verify_plaintext_workspace(ews);
    assert!(
        downgrade.is_err(),
        "the persisted encrypted pin must block a plaintext downgrade"
    );
    client.stop().expect("stop after restart");

    // 6. Wire canary: the plaintext control was seen, the E2EE secret never was.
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
        labels.iter().all(|l| *l != "e2ee-secret"),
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
