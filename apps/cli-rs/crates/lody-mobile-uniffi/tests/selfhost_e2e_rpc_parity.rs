//! Tier-2 mobile RPC parity journey against the authoritative self-host backend
//! (`parity-e2e/mobile-selfhost-server.mts --split-origins`), driving the real
//! `lody` daemon and `lody-scripted-acp` only through the production UniFFI client.
//!
//! Covers RuntimeContract methods the native apps call that previously failed or
//! wrote shapes other clients cannot read: the Roost permission seal in
//! `session.resolve_permission`, Agent Role authoring, provider operations over
//! the Streams RPC allowlist, prompt shortcut publication and `/shortcut:` expansion,
//! session-scoped command mentions, schedule
//! tombstones, and removed machines. Every check is recorded and the journey fails
//! once with the complete list. `LODY_SELFHOST_NODE` overrides `node`;
//! `LODY_PARITY_RUST_BIN` and `LODY_SCRIPTED_ACP_BIN` select prebuilt binaries.
#![allow(clippy::disallowed_methods)]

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

const READY_ENV: &str = "LODY_SELFHOST_RPC_PARITY_READY";
const JOURNEY: &str = "rpc_parity_journey";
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
                "selfhost_e2e_rpc_parity needs {}: {hint}",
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
fn selfhost_e2e_rpc_parity() {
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
    assert!(status.success(), "rpc parity journey failed: {status}");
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
            eprintln!("[rpc-parity] PASS {label}");
        } else {
            eprintln!("[rpc-parity] FAIL {label}: {detail}");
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

#[test]
#[ignore = "driven by selfhost_e2e_rpc_parity, which owns the server and the CA trust"]
fn rpc_parity_journey() {
    let ready_path = std::env::var_os(READY_ENV).expect("run via selfhost_e2e_rpc_parity");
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
    let local_project = url("localProjectId");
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
    let mut checks = Checks::default();

    // 1. Legacy commands.rs session.resolve_permission rejects Roost sessions (REQ-CONS-10).
    let sid_perm = "7c3a7d2f-2e5b-4f1c-8b62-1d2e3f4a5b01";
    let from = events.len();
    let created = must(
        &client,
        "createSession",
        json!({ "workspaceId": ws, "sessionId": sid_perm, "machineId": machine,
                "agentConfigId": agent, "title": "Roost seal", "preferRoost": true,
                "prompt": "Roost tool [SCRIPTED:PERMISSION:Roost tool]",
                "billingEntitlement": null }),
    );
    assert_eq!(created["state"], "created", "{created}");
    must(&client, "openSession", json!({ "sessionId": sid_perm }));
    let request_id = events.try_wait(|| permission_request_id(&events, from, sid_perm));
    checks.check(
        "roost permission request reaches mobile",
        request_id.is_some(),
        "no perm-req-* event",
    );
    if let Some(request_id) = request_id {
        use base64::Engine as _;
        let seed = base64::engine::general_purpose::STANDARD.encode([0x5Au8; 32]);
        let resolved = command(
            &client,
            json!({ "domain": "session", "action": "resolve_permission",
                    "workspace_id": ws, "session_id": sid_perm, "payload": {
                        "requestId": request_id, "optionId": "allow-once",
                        "writerSeedB64": seed, "ownerHex": "ab".repeat(32),
                        "assistantId": "assistant-roost-seal" } }),
        );
        let rejected = matches!(
            &resolved,
            Err(err) if err.contains("capability_unavailable") && err.contains("use unified runtime_call")
        );
        checks.check(
            "legacy session.resolve_permission rejects Roost sessions with CapabilityUnavailable",
            rejected,
            format!("{resolved:?}"),
        );
    }

    // 2. agentRoles save / delete write the workspace Flock and announce the change.
    let role_id = "role-g2b-reviewer";
    let from = events.len();
    let saved = call(
        &client,
        "agentRoles",
        json!({ "action": "save", "workspaceId": ws, "userId": user, "id": role_id,
                "base": null,
                "fields": { "name": "G2B Reviewer", "description": "Reviews diffs",
                            "promptPrefix": "Review carefully.", "visibility": "private" },
                "targets": [{ "machineId": machine, "agentConfigId": agent }] }),
    );
    let saved_role = saved
        .as_ref()
        .ok()
        .and_then(|s| s["roles"].as_array())
        .and_then(|roles| roles.iter().find(|r| r["id"] == role_id).cloned());
    checks.check(
        "agentRoles.save persists the Role",
        saved_role
            .as_ref()
            .is_some_and(|r| r["name"] == "G2B Reviewer"),
        format!("{saved:?}"),
    );
    checks.check(
        "agentRoles.save emits agentRolesChanged",
        events
            .try_wait(|| events.find_since(from, |e| e.contains("agentRolesChanged")))
            .is_some(),
        "no agentRolesChanged event",
    );
    if let Some(base) = saved_role {
        let deleted = call(
            &client,
            "agentRoles",
            json!({ "action": "delete", "workspaceId": ws, "userId": user, "base": base }),
        );
        let listed = call(
            &client,
            "agentRoles",
            json!({ "action": "list", "workspaceId": ws, "userId": user }),
        );
        checks.check(
            "agentRoles.delete removes the Role",
            deleted.is_ok()
                && listed.as_ref().is_ok_and(|l| {
                    l["roles"]
                        .as_array()
                        .is_some_and(|r| r.iter().all(|r| r["id"] != role_id))
                }),
            format!("delete={deleted:?} list={listed:?}"),
        );
    }

    // 3. agentProviderOperation reaches the machine through the Streams RPC allowlist.
    let op = call(
        &client,
        "agentProviderOperation",
        json!({ "action": "binary-status", "workspaceId": ws, "userId": user,
                "machineId": machine, "cliType": "builtin", "agentType": "claude" }),
    );
    checks.check(
        "agentProviderOperation(binary-status) answers from the daemon",
        op.as_ref().is_ok_and(|r| {
            r["action"] == "binary-status" && r["status"].as_str().is_some_and(|s| !s.is_empty())
        }),
        format!("{op:?}"),
    );

    // 4. promptShortcuts.save publishes the WebView index row and revision body.
    let shortcut_id = "8d4b8e3a-3f6c-4a2d-9c73-2e3f4a5b6c01";
    let body_doc = "9e5c9f4b-4a7d-4b3e-8d84-3f4a5b6c7d01";
    let shortcut = json!({
        "v": 1, "id": shortcut_id, "workspaceId": ws, "ownerUserId": user,
        "name": "Greeting", "slug": "g2b-greet", "revision": "rev-1",
        "createdAt": 1_700_000_000_000_i64, "updatedAt": 1_700_000_000_000_i64,
        "prompt": "Say hello from the G2B shortcut", "mentions": [], "scope": {},
    });
    let saved = call(
        &client,
        "promptShortcuts",
        json!({ "action": "save", "workspaceId": ws, "userId": user,
                "value": shortcut, "bodyDocId": body_doc }),
    );
    checks.check(
        "promptShortcuts.save keeps the requested bodyDocId in its index entry",
        saved
            .as_ref()
            .is_ok_and(|s| s["entry"]["bodyDocId"] == body_doc),
        format!("{saved:?}"),
    );
    let selected = call(
        &client,
        "promptShortcuts",
        json!({ "action": "select", "workspaceId": ws, "userId": user, "id": shortcut_id }),
    );
    checks.check(
        "promptShortcuts.select reads the saved revision",
        selected
            .as_ref()
            .is_ok_and(|s| s["shortcut"]["prompt"] == "Say hello from the G2B shortcut"),
        format!("{selected:?}"),
    );

    // 5. A Loro conversation bound to the local project.
    let sid_proj = "7c3a7d2f-2e5b-4f1c-8b62-1d2e3f4a5b02";
    let created = must(
        &client,
        "createSession",
        json!({ "workspaceId": ws, "sessionId": sid_proj, "machineId": machine,
                "agentConfigId": agent, "title": "Project chat",
                "projectId": format!("{machine}:local:{local_project}"),
                "billingEntitlement": null }),
    );
    assert_eq!(created["state"], "created", "{created}");
    must(&client, "openSession", json!({ "sessionId": sid_proj }));

    // 5a. Session-scoped `cmd` mentions. `file`/`skill` categories and worktree
    // scripts go through `local-project/control`, which the plaintext daemon does
    // not serve yet, so they are not asserted here.
    let cmds = call(
        &client,
        "mentionCatalog",
        json!({ "workspaceId": ws, "userId": user, "category": "cmd", "sessionId": sid_proj }),
    );
    checks.check(
        "mentionCatalog(cmd) offers an unscoped shortcut inside a project session",
        cmds.as_ref().is_ok_and(|c| {
            c["items"]
                .as_array()
                .is_some_and(|i| i.iter().any(|it| it["insertText"] == "/shortcut:g2b-greet"))
        }),
        format!("{cmds:?}"),
    );

    // 5b. sendTurn expands /shortcut:<slug> before writing the user turn.
    let turn_id = "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c01";
    let sent = call(
        &client,
        "sendTurn",
        json!({ "sessionId": sid_proj, "machineId": machine, "id": turn_id,
                "text": "Please /shortcut:g2b-greet" }),
    );
    let expanded = events.try_wait(|| {
        let raw = session_raw(&client, &ws, sid_proj);
        let text = raw["doc"]["history"]
            .as_array()
            .into_iter()
            .flatten()
            .chain(raw["doc"]["mq"].as_array().into_iter().flatten())
            .find(|e| e["id"] == turn_id || e["userTurnId"] == turn_id)
            .map(Value::to_string)?;
        Some(text)
    });
    checks.check(
        "sendTurn expands /shortcut:<slug> into the shortcut prompt",
        sent.is_ok()
            && expanded
                .as_deref()
                .is_some_and(|t| t.contains("Say hello from the G2B shortcut")),
        format!("send={sent:?} turn={expanded:?}"),
    );

    // 6. scheduleCommand delete and run act on the `{ws}:sr` registry.
    let schedule_id = "sched-g2b-1";
    command(
        &client,
        json!({ "domain": "schedule", "action": "upsert", "workspace_id": ws,
                "schedule_id": schedule_id, "payload": { "schedule": {
                    "scheduleId": schedule_id, "ownerId": user, "machineId": machine,
                    "enabled": true, "title": "G2B" } } }),
    )
    .expect("seed schedule row");
    let deleted = call(
        &client,
        "scheduleCommand",
        json!({ "workspaceId": ws, "action": "delete", "scheduleId": schedule_id,
                "requestId": "req-g2b-delete" }),
    );
    let after = command(
        &client,
        json!({ "domain": "schedule", "action": "get", "workspace_id": ws,
                "schedule_id": schedule_id, "payload": {} }),
    );
    checks.check(
        "scheduleCommand(delete) tombstones the registry row",
        deleted
            .as_ref()
            .is_ok_and(|d| d["scheduleId"] == schedule_id)
            && after.as_ref().is_ok_and(|a| a["schedule"].is_null()),
        format!("delete={deleted:?} after={after:?}"),
    );

    // 7. machineSettings drops a removed machine from its list.
    let removed = call(
        &client,
        "machineSettings",
        json!({ "action": "remove", "workspaceId": ws, "userId": user, "machineId": machine }),
    );
    let listed = removed.and_then(|_| {
        call(
            &client,
            "machineSettings",
            json!({ "action": "list", "workspaceId": ws, "userId": user }),
        )
    });
    checks.check(
        "machineSettings.list hides a removed machine",
        listed.as_ref().is_ok_and(|l| {
            l["machines"]
                .as_array()
                .is_some_and(|m| m.iter().all(|m| m["id"] != machine.as_str()))
        }),
        format!("{listed:?}"),
    );
    client.stop().expect("stop");
    assert!(
        checks.0.is_empty(),
        "{} RPC parity contract(s) failed:\n- {}",
        checks.0.len(),
        checks.0.join("\n- ")
    );
}
