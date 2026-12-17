//! Tier-2 chat-turn journey against the authoritative self-host backend
//! (`parity-e2e/mobile-selfhost-server.mts --split-origins`), driving the real
//! `lody` daemon and `lody-scripted-acp` only through the production UniFFI client.
//!
//! Covers the mobile chat contracts the native apps rely on: Roost permission
//! answers without a host-supplied writer seed, Roost follow-ups queueing behind an
//! active turn, honest `controlTurn(steer)`, explicit Role clearing, conversation
//! share text, PR unlink tombstones, parent detach, and signed E2EE member turns.
//! Every check is recorded and the journey fails once with the complete list, so a
//! run reports every broken contract rather than only the first.
//! `LODY_SELFHOST_NODE` overrides `node`; `LODY_PARITY_RUST_BIN` and
//! `LODY_SCRIPTED_ACP_BIN` select prebuilt binaries.
#![allow(clippy::disallowed_methods)]

use lody_core::{ExecutionIntentV2, IntentKind};
use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientError, MobileClientEvent, MobileEventListener,
    MobileKekCustodyBridge, MobileLodyClient, MobileProductionConfig,
    open_mobile_lody_client_with_ca,
};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const READY_ENV: &str = "LODY_SELFHOST_CHAT_TURNS_READY";
const JOURNEY: &str = "chat_turns_journey";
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
                "selfhost_e2e_chat_turns needs {}: {hint}",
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
            .unwrap_or_else(|e| panic!("cannot spawn {node:?} (set LODY_SELFHOST_NODE): {e}"));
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
fn selfhost_e2e_chat_turns() {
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
    assert!(status.success(), "chat turns journey failed: {status}");
}

#[derive(Default)]
struct Events {
    seq: Mutex<u64>,
    changed: Condvar,
    log: Mutex<Vec<String>>,
}

impl Events {
    /// Polls `probe` on every client event until it yields, bounded by [`WAIT`].
    fn try_wait<T>(&self, mut probe: impl FnMut() -> Option<T>) -> Option<T> {
        let deadline = Instant::now() + WAIT;
        loop {
            let seen = *self.seq.lock().expect("events");
            if let Some(found) = probe() {
                return Some(found);
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return None;
            }
            let guard = self.seq.lock().expect("events");
            // Some state (Roost rows, daemon writes) lands without a client event; re-poll.
            drop(self.changed.wait_timeout_while(
                guard,
                left.min(Duration::from_millis(500)),
                |s| *s == seen,
            ));
        }
    }

    fn wait_for<T>(&self, what: &str, probe: impl FnMut() -> Option<T>) -> T {
        self.try_wait(probe).unwrap_or_else(|| {
            let log = self.log.lock().expect("log");
            let tail: Vec<_> = log
                .iter()
                .rev()
                .take(6)
                .map(|e| &e[..e.len().min(600)])
                .collect();
            panic!("timed out waiting for {what}; latest events: {tail:#?}")
        })
    }

    fn find_since(&self, from: usize, pred: impl Fn(&str) -> bool) -> Option<String> {
        let log = self.log.lock().expect("log");
        log.iter().skip(from).find(|e| pred(e)).cloned()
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

/// Collects every failed contract so one run reports all of them.
#[derive(Default)]
struct Checks(Vec<String>);
impl Checks {
    fn check(&mut self, label: &str, ok: bool, detail: impl std::fmt::Display) {
        if ok {
            eprintln!("[chat-turns] PASS {label}");
        } else {
            eprintln!("[chat-turns] FAIL {label}: {detail}");
            self.0.push(format!("{label}: {detail}"));
        }
    }
}

fn call(client: &MobileLodyClient, method: &str, params: Value) -> Result<Value, String> {
    client
        .runtime_call(method.into(), params.to_string())
        .map(|raw| serde_json::from_str(&raw).expect("reply json"))
        .map_err(|e| format!("{e:?}"))
}

fn must(client: &MobileLodyClient, method: &str, params: Value) -> Value {
    call(client, method, params).unwrap_or_else(|e| panic!("{method} failed: {e}"))
}

fn command(client: &MobileLodyClient, cmd: Value) -> Result<Value, String> {
    let raw = client
        .execute_json(json!({ "schemaVersion": 1, "command": cmd }).to_string())
        .map_err(|e| format!("{e:?}"))?;
    Ok(serde_json::from_str::<Value>(&raw).expect("command reply")["reply"]["data"].clone())
}

/// The raw session document and Meta fields exactly as persisted in the Repo.
fn session_raw(client: &MobileLodyClient, ws: &str, sid: &str) -> Value {
    command(
        client,
        json!({ "domain": "session", "action": "get", "workspace_id": ws,
                "session_id": sid, "payload": {} }),
    )
    .unwrap_or_else(|e| panic!("session get {sid}: {e}"))
}

fn roost_turns(client: &MobileLodyClient, ws: &str, sid: &str) -> Value {
    command(
        client,
        json!({ "domain": "history", "action": "read", "workspace_id": ws,
                "session_id": sid, "payload": { "limit": 200 } }),
    )
    .map(|v| v["turns"].clone())
    .unwrap_or(Value::Null)
}

fn e2ee(client: &MobileLodyClient, ws: &str, action: &str) -> Value {
    command(
        client,
        json!({ "domain": "e2ee", "action": action, "workspace_id": ws, "payload": {} }),
    )
    .unwrap_or_else(|e| panic!("e2ee {action}: {e}"))
}

fn attach(client: &MobileLodyClient, events: &Events, ws: &str, generation: u64) {
    let from = events.len();
    must(
        client,
        "hello",
        json!({ "protocol": 1, "generation": generation, "workspaceId": ws }),
    );
    must(client, "requestCatalog", json!({ "workspaceId": ws }));
    events.wait_for("workspace catalog", || {
        events.find_since(from, |e| e.contains("catalogDelta") && e.contains(ws))
    });
}

/// First `perm-req-<n>` id the scripted agent raised in events since `from`.
fn permission_request_id(events: &Events, from: usize, sid: &str) -> Option<String> {
    let hit = events.find_since(from, |e| e.contains(sid) && e.contains("perm-req-"))?;
    let at = hit.find("perm-req-")?;
    let digits: String = hit[at + 9..]
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    (!digits.is_empty()).then(|| format!("perm-req-{digits}"))
}

fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn hold_prompt(dir: &Path, label: &str) -> String {
    format!("{label} [SCRIPTED:HOLD:{}]", dir.display())
}

fn wait_entered(events: &Events, dir: &Path) -> bool {
    events
        .try_wait(|| dir.join("entered").exists().then_some(()))
        .is_some()
}

fn history_has_user(doc: &Value, id: &str) -> bool {
    doc["doc"]["history"].as_array().is_some_and(|h| {
        h.iter()
            .any(|e| e["role"] == "user" && e["id"].as_str() == Some(id))
    })
}

fn mq_item<'a>(doc: &'a Value, id: &str) -> Option<&'a Value> {
    doc["doc"]["mq"]
        .as_array()?
        .iter()
        .find(|i| i["userTurnId"].as_str() == Some(id))
}

/// The last unfinished assistant turn, as `controlTurn` resolves it for a cancel.
fn active_turn_id(raw: &Value) -> Option<String> {
    raw["doc"]["history"]
        .as_array()?
        .iter()
        .rev()
        .find_map(|e| {
            (e["role"] == "assistant" && e["finished"] != true && !e["endedAt"].is_number())
                .then(|| e["id"].as_str().map(str::to_owned))
                .flatten()
        })
}

/// A plaintext Web/mobile caller on the workspace Streams RPC: no session-control token.
struct StreamsRpc<'a> {
    http: &'a reqwest::Client,
    rt: &'a tokio::runtime::Runtime,
    worker: String,
}

impl StreamsRpc<'_> {
    /// Returns the daemon's raw JSON-RPC reply (`result` or `error`).
    fn call(&self, ws: &str, mid: &str, method: &str, params: Value) -> Result<Value, String> {
        let enc = |s: &str| {
            s.bytes()
                .map(|b| {
                    if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
                        (b as char).to_string()
                    } else {
                        format!("%{b:02X}")
                    }
                })
                .collect::<String>()
        };
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_millis() as u64;
        let id = format!("chat-turns-{}-{now_ms}", method.replace('/', "-"));
        let reply_stream = format!("{ws}:rpc:res:chat-turns-{now_ms}");
        let req_url = format!(
            "{}/ds/lody/{}",
            self.worker,
            enc(&format!("{ws}:rpc:req:{mid}"))
        );
        let res_url = format!("{}/ds/lody/{}", self.worker, enc(&reply_stream));
        let bearer = "parity-cloud-streams-token";
        let body = json!({ "jsonrpc": "2.0", "rpcVersion": "1", "id": id, "method": method,
            "workspaceId": ws, "machineId": mid, "replyTo": reply_stream,
            "expiresAt": now_ms + 30_000, "params": params });
        self.rt.block_on(async {
            for u in [&req_url, &res_url] {
                let r = self
                    .http
                    .put(u)
                    .bearer_auth(bearer)
                    .header("content-type", "application/json")
                    .send()
                    .await
                    .map_err(|e| e.to_string())?;
                if !matches!(r.status().as_u16(), 200 | 201 | 409) {
                    return Err(format!("PUT {u} -> {}", r.status()));
                }
            }
            let head = self
                .http
                .get(format!("{res_url}?offset=now"))
                .bearer_auth(bearer)
                .send()
                .await
                .map_err(|e| e.to_string())?;
            let mut offset = head
                .headers()
                .get("stream-next-offset")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("0")
                .to_string();
            let post = self
                .http
                .post(&req_url)
                .bearer_auth(bearer)
                .json(&body)
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if !post.status().is_success() {
                return Err(format!("POST {req_url} -> {}", post.status()));
            }
            let deadline = Instant::now() + WAIT;
            while Instant::now() < deadline {
                let Ok(resp) = self
                    .http
                    .get(format!("{res_url}?offset={}&live=long-poll", enc(&offset)))
                    .bearer_auth(bearer)
                    .timeout(Duration::from_secs(3))
                    .send()
                    .await
                else {
                    continue;
                };
                if let Some(next) = resp
                    .headers()
                    .get("stream-next-offset")
                    .and_then(|v| v.to_str().ok())
                {
                    offset = next.to_string();
                }
                let text = resp.text().await.unwrap_or_default();
                for line in text.lines().filter(|l| !l.trim().is_empty()) {
                    let items = match serde_json::from_str(line).unwrap_or(Value::Null) {
                        Value::Array(a) => a,
                        other => vec![other],
                    };
                    if let Some(found) = items.into_iter().find(|i| i["id"] == id) {
                        return Ok(found);
                    }
                }
            }
            Err(format!("rpc_timeout for {method}"))
        })
    }
}

#[test]
#[ignore = "driven by selfhost_e2e_chat_turns, which owns the server and the CA trust"]
fn chat_turns_journey() {
    let ready_path = std::env::var_os(READY_ENV).expect("run via selfhost_e2e_chat_turns");
    let ready: Value =
        serde_json::from_slice(&std::fs::read(ready_path).expect("ready")).expect("ready json");
    let url = |k: &str| ready[k].as_str().expect(k).to_string();
    let ca_path = PathBuf::from(url("caCertPath"));
    let ca = std::fs::read(&ca_path).expect("ca pem");
    let http = reqwest::Client::builder()
        .add_root_certificate(reqwest::Certificate::from_pem(&ca).expect("ca cert"))
        .build()
        .expect("http client");
    let rt = tokio::runtime::Runtime::new().expect("tokio");
    let (site, convex) = (url("siteUrl"), url("convexUrl"));
    let wk: Value = rt.block_on(async {
        http.get(format!("{site}/.well-known/lody-configuration"))
            .send()
            .await
            .expect("well-known")
            .json()
            .await
            .expect("well-known json")
    });
    let creds = json!({ "email": ready["testAccount"]["email"],
                        "password": ready["testAccount"]["password"] });
    let signed_in: Value = rt.block_on(async {
        http.post(format!("{site}/api/auth/sign-in/email"))
            .json(&creds)
            .send()
            .await
            .expect("sign in")
            .json()
            .await
            .expect("sign in json")
    });
    let token = signed_in["token"].as_str().expect("token").to_string();
    let user = ready["testAccount"]["userId"]
        .as_str()
        .expect("uid")
        .to_string();
    let data = tempfile::tempdir().expect("data dir");

    let events = Arc::new(Events::default());
    let client = open_mobile_lody_client_with_ca(
        MobileProductionConfig {
            server_id: String::new(),
            base_data_dir: data.path().join("device").to_string_lossy().into_owned(),
            initial_workspace_id: None,
            read_only_offline: false,
            instance_id: wk["instanceId"].as_str().expect("instanceId").into(),
            control_api_url: convex,
            auth_issuer_url: site,
            streams_sync_url: Some(url("workerUrl")),
            user_id: Some(user.clone()),
        },
        Some(ca_path),
    )
    .expect("open production client");
    client
        .start(
            Box::new(Auth(token)),
            Some(Box::new(Keychain)),
            None,
            Box::new(Listener(Arc::clone(&events))),
        )
        .expect("start client");

    let ws = url("workspaceId");
    let machine = url("machineId");
    let agent = url("agentConfigId");
    client
        .verify_plaintext_workspace(ws.clone())
        .expect("pin plaintext");
    client.set_active(true).expect("active");
    attach(&client, &events, &ws, 1);
    events.wait_for("daemon machine online", || {
        events.find_since(0, |e| {
            e.contains("onlineMachineIds") && e.contains(&machine)
        })
    });
    let holds = tempfile::tempdir().expect("hold barriers");
    let mut checks = Checks::default();
    let streams = StreamsRpc {
        http: &http,
        rt: &rt,
        worker: url("workerUrl"),
    };
    let create = |sid: &str, prompt: &str, roost: bool, extra: Value| {
        let mut params = json!({
            "workspaceId": ws, "sessionId": sid, "machineId": machine,
            "agentConfigId": agent, "title": sid, "prompt": prompt,
            "billingEntitlement": null, "preferRoost": roost,
        });
        if let (Some(p), Some(e)) = (params.as_object_mut(), extra.as_object()) {
            p.extend(e.clone());
        }
        let created = must(&client, "createSession", params);
        assert_eq!(created["state"], "created", "{created}");
        must(&client, "openSession", json!({ "sessionId": sid }));
    };

    // 1. Roost permission answered by a native client that never supplies a writer seed.
    let sid_perm = "6b2f6c1e-1d4a-4e0b-9a51-0c1d2e3f4a01";
    let from = events.len();
    create(
        sid_perm,
        "Roost tool [SCRIPTED:PERMISSION:Roost tool]",
        true,
        json!({}),
    );
    let request_id = events.try_wait(|| permission_request_id(&events, from, sid_perm));
    checks.check(
        "roost permission request reaches mobile",
        request_id.is_some(),
        "no perm-req-* event for the Roost session",
    );
    if let Some(request_id) = request_id {
        let answer = call(
            &client,
            "respondPermission",
            json!({ "sessionId": sid_perm, "requestId": request_id, "optionId": "allow-once" }),
        );
        checks.check(
            "roost respondPermission without writerSeedB64 is accepted",
            answer.as_ref().is_ok_and(|a| a["state"] == "accepted"),
            format!("{answer:?}"),
        );
        let delivered = events.try_wait(|| {
            let turns = roost_turns(&client, &ws, sid_perm).to_string();
            (turns.contains("Permission outcome: allow-once")
                || events
                    .find_since(from, |e| e.contains("Permission outcome: allow-once"))
                    .is_some())
            .then_some(())
        });
        checks.check(
            "roost permission answer reaches the agent",
            delivered.is_some(),
            format!(
                "scripted agent never reported `Permission outcome: allow-once`; turns={}",
                roost_turns(&client, &ws, sid_perm)
            ),
        );
    }

    // 2. A follow-up during an active Roost turn queues instead of dispatching.
    let sid_rq = "6b2f6c1e-1d4a-4e0b-9a51-0c1d2e3f4a02";
    let hold_rq = holds.path().join("roost-queue");
    create(
        sid_rq,
        &hold_prompt(&hold_rq, "Roost hold"),
        true,
        json!({}),
    );
    checks.check(
        "roost hold turn started",
        wait_entered(&events, &hold_rq),
        "hold barrier never entered",
    );
    let follow = call(
        &client,
        "sendTurn",
        json!({ "sessionId": sid_rq, "machineId": machine, "text": "Roost follow-up" }),
    );
    checks.check(
        "roost follow-up during an active turn is queued",
        follow.as_ref().is_ok_and(|r| r["state"] == "queued"),
        format!("{follow:?}"),
    );
    std::fs::write(hold_rq.join("release"), b"go").expect("release roost hold");

    // 3. Loro session: Role clearing, honest steer, share text, PR unlink, parent detach.
    let sid_a = "6b2f6c1e-1d4a-4e0b-9a51-0c1d2e3f4a03";
    let hold_a = holds.path().join("loro-steer");
    create(sid_a, &hold_prompt(&hold_a, "Loro hold"), false, json!({}));
    checks.check(
        "loro hold turn started",
        wait_entered(&events, &hold_a),
        "hold barrier never entered",
    );
    let cleared_id = "0f1e2d3c-4b5a-4968-8776-655443322101";
    let queued = call(
        &client,
        "sendTurn",
        json!({ "sessionId": sid_a, "machineId": machine, "id": cleared_id,
                "text": "Clear the Role", "agentRoleId": { "value": null } }),
    );
    checks.check(
        "loro follow-up during an active turn is queued",
        queued.as_ref().is_ok_and(|r| r["state"] == "queued"),
        format!("{queued:?}"),
    );
    let raw = session_raw(&client, &ws, sid_a);
    let cfg = mq_item(&raw, cleared_id).map(|i| i["acpSessionConfig"].clone());
    checks.check(
        "sendTurn agentRoleId {value:null} persists an explicit clear",
        cfg.as_ref()
            .and_then(Value::as_object)
            .is_some_and(|c| c.get("agentRoleId") == Some(&Value::Null)),
        format!("{cfg:?}"),
    );
    let role_id = "0f1e2d3c-4b5a-4968-8776-655443322102";
    must(
        &client,
        "sendTurn",
        json!({ "sessionId": sid_a, "machineId": machine, "id": role_id,
                "text": "Use a Role", "agentRoleId": "role-reviewer" }),
    );
    let saved = call(
        &client,
        "manageMessageQueue",
        json!({ "action": "save", "sessionId": sid_a, "itemId": role_id, "userId": user,
                "text": "Edited without a Role", "agentRoleId": { "value": null } }),
    );
    let raw = session_raw(&client, &ws, sid_a);
    let cfg = mq_item(&raw, role_id).map(|i| i["acpSessionConfig"].clone());
    checks.check(
        "manageMessageQueue.save agentRoleId {value:null} clears the Role",
        saved.is_ok()
            && cfg
                .as_ref()
                .and_then(Value::as_object)
                .is_some_and(|c| c.get("agentRoleId") == Some(&Value::Null)),
        format!("save={saved:?} cfg={cfg:?}"),
    );

    let steer_id = "0f1e2d3c-4b5a-4968-8776-655443322103";
    must(
        &client,
        "sendTurn",
        json!({ "sessionId": sid_a, "machineId": machine, "id": steer_id,
                "text": "Steer into the running turn" }),
    );
    let steered = call(
        &client,
        "controlTurn",
        json!({ "action": "steer", "sessionId": sid_a, "machineId": machine,
                "messageId": steer_id }),
    );
    let raw = session_raw(&client, &ws, sid_a);
    checks.check(
        "controlTurn(steer) never writes a cancel request",
        raw["doc"].get("cancelRequest").is_none_or(Value::is_null),
        format!("cancelRequest={}", raw["doc"]["cancelRequest"]),
    );
    eprintln!("[chat-turns] controlTurn(steer) -> {steered:?}");
    // Plaintext Web/mobile steer carries no session-control token, as with the TS CLI.
    let applied = steered.as_ref().is_ok_and(|r| r["state"] == "applied")
        && mq_item(&raw, steer_id).is_none();
    checks.check(
        "plaintext controlTurn(steer) without requestToken steers the running turn",
        applied,
        format!("{steered:?}"),
    );
    let steered_entry = raw["doc"]["history"].as_array().and_then(|h| {
        h.iter()
            .rfind(|e| e["role"] == "user" && e["id"].as_str() == Some(steer_id))
    });
    let steer_persisted = steered_entry.is_some_and(|e| {
        matches!(e["status"].as_str(), Some("processing" | "handled"))
            && e["read"] == true
            && e["finished"] == true
            && e["userId"].as_str() == Some(user.as_str())
            && e["fileDiff"].is_array()
            && e["author"]["kind"] == "human"
            && e["author"]["userId"].as_str() == Some(user.as_str())
            && e["items"][0]["type"] == "text"
            && e["items"][0]["text"] == "Steer into the running turn"
            && e["inputConfig"]["_lodyDeliveryKind"] == "steer"
    }) && raw["doc"]["humanInputReceipts"][steer_id]["userId"].as_str()
        == Some(user.as_str())
        && raw["doc"]["lodySteerLinks"][steer_id]["targetId"]
            .as_str()
            .is_some_and(|t| !t.is_empty())
        && raw["doc"]["lodySteerLinks"][steer_id]["mode"] == "native";
    checks.check(
        "controlTurn(steer) persists steered user entry in Loro history, receipt, and steer link",
        steer_persisted,
        format!(
            "entry={steered_entry:?} receipt={} link={}",
            raw["doc"]["humanInputReceipts"][steer_id], raw["doc"]["lodySteerLinks"][steer_id]
        ),
    );
    let spoof_id = "0f1e2d3c-4b5a-4968-8776-655443322106";
    must(
        &client,
        "sendTurn",
        json!({ "sessionId": sid_a, "machineId": machine, "id": spoof_id,
                "text": "Spoofed steer" }),
    );
    let stale_steer = call(
        &client,
        "controlTurn",
        json!({ "action": "steer", "sessionId": sid_a, "machineId": machine,
                "turnId": "00000000-0000-0000-0000-000000000000", "messageId": spoof_id }),
    );
    let raw_after_stale = session_raw(&client, &ws, sid_a);
    checks.check(
        "rejected controlTurn(steer) keeps queued item and leaves no orphan steer history",
        stale_steer
            .as_ref()
            .is_ok_and(|r| r["state"] == "not_applied")
            && mq_item(&raw_after_stale, spoof_id).is_some()
            && !history_has_user(&raw_after_stale, spoof_id)
            && raw_after_stale["doc"]["humanInputReceipts"]
                .get(spoof_id)
                .is_none_or(Value::is_null)
            && raw_after_stale["doc"]["lodySteerLinks"]
                .get(spoof_id)
                .is_none_or(Value::is_null),
        format!(
            "stale={stale_steer:?} history_has={} mq_present={}",
            history_has_user(&raw_after_stale, spoof_id),
            mq_item(&raw_after_stale, spoof_id).is_some()
        ),
    );
    let active = active_turn_id(&session_raw(&client, &ws, sid_a)).unwrap_or_default();
    let spoofed = streams.call(
        &ws,
        &machine,
        "session/steer",
        json!({ "sessionId": sid_a, "expectedTurnId": active, "userTurnId": spoof_id,
                "userId": "intruder-user", "timestamp": "2026-12-17T00:00:00.000Z",
                "inputConfig": {} }),
    );
    checks.check(
        "plaintext session/steer naming another userId is refused",
        spoofed.as_ref().is_ok_and(|r| r.get("error").is_some())
            && !history_has_user(&session_raw(&client, &ws, sid_a), spoof_id),
        format!("{spoofed:?}"),
    );

    // v2 machines take preview control over workspace RPC directly (WebView `webRpc`).
    let target = json!({ "protocol": "http", "host": "127.0.0.1", "port": 47_831, "path": "/" });
    for action in ["create", "status", "revoke"] {
        let reply = call(
            &client,
            "sessionPreview",
            json!({ "sessionId": sid_a, "userId": user, "action": action, "target": target }),
        );
        eprintln!("[chat-turns] sessionPreview({action}) -> {reply:?}");
        let reached = match &reply {
            // Normalized `ControlResult`, never the raw daemon response.
            Ok(r) => r.get("type").is_none() && r.get("success").is_none(),
            // The daemon's own verdict, not a client-side stub.
            Err(e) => !e.contains("unsupported_method"),
        };
        checks.check(
            &format!("plaintext sessionPreview({action}) reaches the daemon over v2 RPC"),
            reached,
            format!("{reply:?}"),
        );
    }
    std::fs::write(hold_a.join("release"), b"go").expect("release loro hold");
    events.try_wait(|| {
        let raw = session_raw(&client, &ws, sid_a);
        raw["doc"]["history"]
            .as_array()
            .is_some_and(|h| {
                h.iter()
                    .any(|e| e["role"] == "assistant" && e["finished"] == true)
            })
            .then_some(())
    });

    let share = call(
        &client,
        "conversationShareMessages",
        json!({ "workspaceId": ws, "sessionId": sid_a }),
    );
    let share_msgs = share
        .as_ref()
        .ok()
        .and_then(|s| s["messages"].as_array().cloned())
        .unwrap_or_default();
    checks.check(
        "conversationShareMessages extracts turn text from items",
        share_msgs.iter().any(|m| {
            m["role"] == "user" && m["text"].as_str().is_some_and(|t| t.contains("Loro hold"))
        }) && share_msgs.iter().any(|m| {
            m["role"] == "user"
                && m["text"]
                    .as_str()
                    .is_some_and(|t| t.contains("Steer into the running turn"))
        }) && share_msgs
            .iter()
            .any(|m| m["role"] == "assistant" && m["text"].as_str().is_some_and(|t| !t.is_empty())),
        format!("{share:?}"),
    );

    let pr = "https://github.com/Acme/Widgets/pull/7";
    let unlinked = call(
        &client,
        "unlinkPullRequest",
        json!({ "workspaceId": ws, "sessionId": sid_a, "url": pr }),
    );
    let meta = session_raw(&client, &ws, sid_a)["meta"].clone();
    let tomb = &meta["prLink:https://github.com/acme/widgets/pull/7"];
    checks.check(
        "unlinkPullRequest writes a user prLink tombstone",
        unlinked.is_ok() && tomb["k"] == "u" && tomb["o"] == "u" && tomb["t"].is_number(),
        format!("unlink={unlinked:?} meta={meta}"),
    );

    let sid_child = "6b2f6c1e-1d4a-4e0b-9a51-0c1d2e3f4a04";
    create(
        sid_child,
        "Child conversation",
        false,
        json!({ "parentConversationId": sid_a }),
    );
    let detached = call(
        &client,
        "setParentConversation",
        json!({ "sessionId": sid_child, "parentConversationId": null }),
    );
    let meta = session_raw(&client, &ws, sid_child)["meta"].clone();
    checks.check(
        "setParentConversation(null) stores an explicit detach",
        detached.is_ok()
            && meta
                .as_object()
                .is_some_and(|m| m.get("parentConversationId") == Some(&Value::Null)),
        format!(
            "detach={detached:?} parentConversationId={:?}",
            meta.get("parentConversationId")
        ),
    );

    // 3b. Plaintext session/cancel without a requestToken stops the owner's running turn.
    let sid_c = "6b2f6c1e-1d4a-4e0b-9a51-0c1d2e3f4a06";
    let hold_c = holds.path().join("loro-cancel");
    create(
        sid_c,
        &hold_prompt(&hold_c, "Cancel hold"),
        false,
        json!({}),
    );
    checks.check(
        "loro cancel hold turn started",
        wait_entered(&events, &hold_c),
        "hold barrier never entered",
    );
    let turn_c = events
        .try_wait(|| active_turn_id(&session_raw(&client, &ws, sid_c)))
        .unwrap_or_default();
    let spoofed = streams.call(
        &ws,
        &machine,
        "session/cancel",
        json!({ "sessionId": sid_c, "turnId": turn_c, "userId": "intruder-user" }),
    );
    checks.check(
        "plaintext session/cancel naming another userId is refused",
        spoofed.as_ref().is_ok_and(|r| r.get("error").is_some()),
        format!("{spoofed:?}"),
    );
    let cancelled = streams.call(
        &ws,
        &machine,
        "session/cancel",
        json!({ "sessionId": sid_c, "turnId": turn_c, "pauseInbox": true }),
    );
    checks.check(
        "plaintext session/cancel without requestToken cancels the running turn",
        cancelled
            .as_ref()
            .is_ok_and(|r| r["result"]["success"] == true),
        format!("{cancelled:?}"),
    );
    std::fs::write(hold_c.join("release"), b"go").expect("release cancel hold");

    // 4. Encrypted workspace: a member turn carries this device's signed ExecutionIntentV2.
    let created = must(
        &client,
        "e2eeCreateWorkspace",
        json!({ "name": "Turns Vault" }),
    );
    let ews = created["workspaceId"]
        .as_str()
        .expect("e2ee workspace")
        .to_string();
    e2ee(&client, &ews, "sync_ledger");
    attach(&client, &events, &ews, 2);
    let own_device = client
        .list_devices(ews.clone())
        .expect("devices")
        .into_iter()
        .find(|d| d.machine_id.is_none())
        .map(|d| d.device_id);
    let sid_e = "6b2f6c1e-1d4a-4e0b-9a51-0c1d2e3f4a05";
    let turn_e = "0f1e2d3c-4b5a-4968-8776-655443322104";
    // The daemon is not a member of this vault, so the session row is written directly.
    command(
        &client,
        json!({ "domain": "session", "action": "create", "workspace_id": ews,
                "session_id": sid_e, "payload": {
                    "machineId": machine, "agentConfigId": agent, "cliType": "custom",
                    "agentType": "scripted-acp", "title": "Encrypted", "historyBackend": "loro" } }),
    )
    .expect("encrypted session row");
    let sent = call(
        &client,
        "sendTurn",
        json!({ "workspaceId": ews, "sessionId": sid_e, "machineId": machine,
                "id": turn_e, "text": "Encrypted turn", "queue": true }),
    );
    let raw = session_raw(&client, &ews, sid_e);
    let intent = mq_item(&raw, turn_e)
        .and_then(|i| i["e2eeIntent"].as_str())
        .map(ExecutionIntentV2::decode_base64url);
    checks.check(
        "encrypted sendTurn persists a signed MemberMessage e2eeIntent",
        sent.is_ok()
            && matches!(&intent, Some(Ok(rec))
                if rec.kind == IntentKind::MemberMessage
                    && Some(to_hex(&rec.signer_device_id)) == own_device),
        format!("send={sent:?} intent={intent:?} device={own_device:?}"),
    );

    client.stop().expect("stop");
    assert!(
        checks.0.is_empty(),
        "{} chat-turn contract(s) failed:\n- {}",
        checks.0.len(),
        checks.0.join("\n- ")
    );
}
