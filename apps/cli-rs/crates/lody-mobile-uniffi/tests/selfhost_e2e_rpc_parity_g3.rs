//! Tier-2 mobile RPC parity journey (G3-A) against the authoritative self-host
//! backend (`parity-e2e/mobile-selfhost-server.mts --split-origins`), driving the
//! real `lody` daemon and `lody-scripted-acp` only through the production UniFFI
//! client, plus one plain Repo peer that stands in for another device.
//!
//! Covers the RuntimeContract methods the native apps call that the Rust runtime
//! did not serve: `hello` capability advertisement, Agent changes through the
//! machine (`agentProviders` save/delete/refresh) and `agentProvider{Detail,Probe,
//! Auth}`, schedule create/edit/pause/resume on `{ws}:sr` plus the per-schedule
//! document, `decideProposal`/`inspectProposal` on notices the daemon's Lody MCP
//! publishes, default MCP selection on `sendTurn`, `mcpCatalogChanged`, and the
//! `prompt-suggestions` ephemeral channel. Checks the plaintext daemon cannot
//! answer yet are reported as BLOCKED and do not fail the journey.
//! `LODY_SELFHOST_NODE` overrides `node`; `LODY_PARITY_RUST_BIN` and
//! `LODY_SCRIPTED_ACP_BIN` select prebuilt binaries.
#![allow(clippy::disallowed_methods)]

use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientError, MobileClientEvent, MobileEventListener,
    MobileKekCustodyBridge, MobileLodyClient, MobileProductionConfig,
    open_mobile_lody_client_with_ca,
};
use loro_repo_client::loro_repo_types::{
    FlockKey, FlockOp, RemoteConfig, RoomKey, RoomKind, StreamRouteRule, WireValue,
};
use loro_repo_client::{ClientOptions, EphemeralSetOpts, Namespace, NamespaceConfig};
use loro_repo_engine::RepoEngine;
use serde_json::{Value, json};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const READY_ENV: &str = "LODY_SELFHOST_RPC_PARITY_G3_READY";
const JOURNEY: &str = "rpc_parity_g3_journey";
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
                "selfhost_e2e_rpc_parity_g3 needs {}: {hint}",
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
fn selfhost_e2e_rpc_parity_g3() {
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
    assert!(status.success(), "rpc parity g3 journey failed: {status}");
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
            // Daemon writes land without a client event; re-poll.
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
            eprintln!("[rpc-parity-g3] PASS {label}");
        } else {
            eprintln!("[rpc-parity-g3] FAIL {label}: {detail}");
            self.0.push(format!("{label}: {detail}"));
        }
    }

    /// A contract only the daemon can satisfy; reported, never failed here.
    fn blocked(&self, label: &str, ok: bool, detail: impl std::fmt::Display) {
        if ok {
            eprintln!("[rpc-parity-g3] PASS {label}");
        } else {
            eprintln!("[rpc-parity-g3] BLOCKED (daemon) {label}: {detail}");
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

/// The raw session document exactly as persisted in the Repo.
fn session_raw(client: &MobileLodyClient, ws: &str, sid: &str) -> Value {
    command(
        client,
        json!({ "domain": "session", "action": "get", "workspace_id": ws,
                "session_id": sid, "payload": {} }),
    )
    .unwrap_or_else(|e| panic!("session get {sid}: {e}"))
}

/// `(entryId, itemId, meta)` of the notice entry `entry_id`, with the itemId the
/// mobile projection assigns (`idx:<entry>:<item>` when the item carries none).
fn notice(client: &MobileLodyClient, ws: &str, sid: &str, entry_id: &str) -> Option<Value> {
    let raw = session_raw(client, ws, sid);
    let history = raw["doc"]["history"].as_array()?;
    let (index, entry) = history
        .iter()
        .enumerate()
        .find(|(_, e)| e["id"] == entry_id)?;
    let item = entry["items"].get(0)?;
    let item_id = item["itemId"]
        .as_str()
        .map_or_else(|| format!("idx:{index}:0"), ToOwned::to_owned);
    Some(json!({ "entryId": entry_id, "itemId": item_id, "meta": item["meta"] }))
}

fn attach(client: &MobileLodyClient, events: &Events, ws: &str, generation: u64) -> Value {
    let from = events.len();
    let hello = must(
        client,
        "hello",
        json!({ "protocol": 1, "generation": generation, "workspaceId": ws }),
    );
    must(client, "requestCatalog", json!({ "workspaceId": ws }));
    events.wait_for("workspace catalog", || {
        events.find_since(from, |e| e.contains("catalogDelta") && e.contains(ws))
    });
    hello
}

fn schedule_item(client: &MobileLodyClient, ws: &str, id: &str) -> Option<Value> {
    let listed = call(client, "schedules", json!({ "workspaceId": ws })).ok()?;
    listed["items"]
        .as_array()?
        .iter()
        .find(|i| i["scheduleId"] == id)
        .cloned()
}

fn wire(value: &Value) -> WireValue {
    serde_json::from_value(value.clone()).expect("json is a wire value")
}

fn key(parts: &[&str]) -> FlockKey {
    serde_json::from_value(json!(parts)).expect("flock key")
}

/// A second device's Repo: Meta and every Flock by id, as the WebView routes them.
async fn open_peer(
    dir: &Path,
    worker: &str,
    ws: &str,
    token: &str,
) -> (Arc<RepoEngine>, Namespace) {
    let engine = RepoEngine::open_dir(dir).expect("peer repo engine");
    let client = engine.connect_in_process(ClientOptions::default());
    let ns = client.namespace(
        ws,
        NamespaceConfig {
            remote_id: Some("default".to_string()),
            ..NamespaceConfig::default()
        },
    );
    let route = |kind, stream_id: String| StreamRouteRule {
        kind,
        match_exact: None,
        strip_prefix: None,
        stream_id,
        ttl_seconds: None,
        bucket: None,
        skip: false,
        tail: None,
        reject_rest_contains: None,
    };
    ns.configure_remote(RemoteConfig {
        remote_id: "default".to_string(),
        base_url: worker.trim_end_matches('/').to_string(),
        encrypted: false,
        bucket: Some("lody".to_string()),
        space: None,
        snapshot_zstd: true,
        paused: false,
        auth_token: Some(token.to_string()),
        routes: vec![
            route(RoomKind::Meta, format!("{ws}:meta")),
            route(RoomKind::Flock, "{id}".to_string()),
        ],
        shard_urls: None,
        aad_domain: None,
    })
    .await
    .expect("configure peer remote");
    (engine, ns)
}

#[test]
#[ignore = "driven by selfhost_e2e_rpc_parity_g3, which owns the server and the CA trust"]
#[allow(clippy::too_many_lines)]
fn rpc_parity_g3_journey() {
    let ready_path = std::env::var_os(READY_ENV).expect("run via selfhost_e2e_rpc_parity_g3");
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
    let streams_token: Value = rt.block_on(async {
        http.post(format!(
            "{}/api/loro-streams/token",
            convex.trim_end_matches('/')
        ))
        .header("authorization", format!("Bearer {token}"))
        .json(&json!({}))
        .send()
        .await
        .expect("streams token")
        .json()
        .await
        .expect("streams token json")
    });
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
    let (_peer_engine, peer) = rt.block_on(open_peer(
        &data.path().join("peer"),
        &url("workerUrl"),
        &ws,
        streams_token["token"]
            .as_str()
            .expect("streams token field"),
    ));
    client
        .verify_plaintext_workspace(ws.clone())
        .expect("pin plaintext");
    client.set_active(true).expect("active");
    let hello = attach(&client, &events, &ws, 1);
    events.wait_for("daemon machine online", || {
        events.find_since(0, |e| {
            e.contains("onlineMachineIds") && e.contains(&machine)
        })
    });
    let mut checks = Checks::default();
    let base = json!({ "workspaceId": ws, "userId": user, "machineId": machine });
    let with = |extra: Value| {
        let mut v = base.clone();
        for (k, val) in extra.as_object().expect("object") {
            v[k] = val.clone();
        }
        v
    };

    // 1. hello advertises every method this client now answers.
    let advertised: Vec<&str> = hello["supportedMethods"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    for method in [
        "agentProviderOperation",
        "agentProviderDetail",
        "agentProviderProbe",
        "agentProviderAuth",
        "inspectProposal",
        "decideProposal",
    ] {
        checks.check(
            &format!("hello advertises {method}"),
            advertised.contains(&method),
            format!("{advertised:?}"),
        );
    }

    // 2. Agent detail, probe and refresh act on the daemon's configured Agent.
    let listed = call(&client, "agentProviders", with(json!({ "action": "list" })));
    let scripted = listed.as_ref().ok().and_then(|l| {
        l["providers"]
            .as_array()?
            .iter()
            .find(|p| p["id"] == agent.as_str())
            .cloned()
    });
    checks.check(
        "agentProviders.list shows the daemon's Agent",
        scripted.is_some(),
        format!("{listed:?}"),
    );
    let detail = call(&client, "agentProviderDetail", with(json!({ "id": agent })));
    checks.check(
        "agentProviderDetail reads the Agent's settings and capabilities",
        detail.as_ref().is_ok_and(|d| {
            d["id"] == agent.as_str()
                && d["revision"].is_string()
                && d["capabilities"]["models"].is_array()
                && d["unavailableActions"].is_array()
        }),
        format!("{detail:?}"),
    );
    // The Rust daemon probes only built-in Agents; the scripted e2e Agent is custom, so its
    // refresh answers `request_failed` from the machine rather than from this client.
    let custom_agent = scripted
        .as_ref()
        .is_some_and(|item| item["cliType"] == "custom");
    let mut refresh_check = |label: &str, ok: bool, detail: String| {
        if custom_agent {
            checks.blocked(label, ok, detail);
        } else {
            checks.check(label, ok, detail);
        }
    };
    let probe = call(&client, "agentProviderProbe", with(json!({ "id": agent })));
    refresh_check(
        "agentProviderProbe refreshes capabilities on the machine",
        probe.as_ref().is_ok_and(|p| {
            p["success"].is_boolean()
                && p["authRequired"].is_boolean()
                && p["capabilities"]["modes"].is_array()
        }),
        format!("{probe:?}"),
    );
    if let Some(item) = &scripted {
        let refreshed = call(
            &client,
            "agentProviders",
            with(json!({ "action": "refresh", "base": item })),
        );
        refresh_check(
            "agentProviders.refresh answers from the machine",
            refreshed
                .as_ref()
                .is_ok_and(|r| r["providers"].as_array().is_some()),
            format!("{refreshed:?}"),
        );
    }

    // 3. agentProviders.save/delete change Agents through `machine/agent-config`.
    let custom_id = "3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
    let from = events.len();
    let saved = call(
        &client,
        "agentProviders",
        with(
            json!({ "action": "save", "id": custom_id, "base": null, "fields": {
            "name": "G3 Custom", "prompt": "", "cliType": "custom", "agentType": "custom",
            "command": "/bin/true", "args": ["--g3"] } }),
        ),
    );
    checks.check(
        "agentProviders.save adds a custom Agent on the machine",
        saved.as_ref().is_ok_and(|s| {
            s["providers"]
                .as_array()
                .is_some_and(|p| p.iter().any(|p| p["id"] == custom_id))
        }),
        format!("{saved:?}"),
    );
    let published = events.try_wait(|| {
        let l = call(&client, "agentProviders", with(json!({ "action": "list" }))).ok()?;
        l["providers"]
            .as_array()?
            .iter()
            .find(|p| p["id"] == custom_id)
            .cloned()
    });
    checks.check(
        "the saved Agent is republished by the machine",
        published.is_some(),
        "never listed",
    );
    checks.check(
        "a machine Agent change emits agentProvidersChanged",
        events
            .try_wait(|| events.find_since(from, |e| e.contains("agentProvidersChanged")))
            .is_some(),
        "no agentProvidersChanged event",
    );
    if let Some(item) = published {
        let deleted = call(
            &client,
            "agentProviders",
            with(json!({ "action": "delete", "base": item })),
        );
        let gone = events.try_wait(|| {
            let l = call(&client, "agentProviders", with(json!({ "action": "list" }))).ok()?;
            l["providers"]
                .as_array()?
                .iter()
                .all(|p| p["id"] != custom_id)
                .then_some(())
        });
        checks.check(
            "agentProviders.delete removes the Agent on the machine",
            deleted.is_ok() && gone.is_some(),
            format!("{deleted:?}"),
        );
    }

    // 4. agentProviderAuth starts a sign-in flow and reports its state.
    let flow = "6d1e2f3a-4b5c-4d6e-8f7a-8b9c0d1e2f3a";
    let from = events.len();
    let started = call(
        &client,
        "agentProviderAuth",
        with(json!({ "id": agent, "action": "start", "flowId": flow })),
    );
    checks.check(
        "agentProviderAuth.start returns the flow state",
        started
            .as_ref()
            .is_ok_and(|s| s["flowId"] == flow && s["status"].is_string()),
        format!("{started:?}"),
    );
    let status = call(
        &client,
        "agentProviderAuth",
        with(json!({ "id": agent, "action": "status", "flowId": flow })),
    );
    checks.check(
        "agentProviderAuth.status reads the same flow",
        status.as_ref().is_ok_and(|s| s["flowId"] == flow),
        format!("{status:?}"),
    );
    checks.check(
        "a settled sign-in flow emits agentProviderAuthChanged",
        events
            .try_wait(|| {
                events.find_since(from, |e| {
                    e.contains("agentProviderAuthChanged") && e.contains(flow)
                })
            })
            .is_some(),
        "no agentProviderAuthChanged event",
    );

    // 5. scheduleCommand create/edit/pause/resume write the document, then `{ws}:sr`.
    let sched = "sched-g3-crud";
    let draft = json!({ "title": "G3 schedule", "prompt": "Summarize the day",
        "machineId": machine, "agentConfigId": agent, "destination": "new_session",
        "rule": { "kind": "daily", "hour": 9, "minute": 30, "timeZone": "UTC" } });
    let created = call(
        &client,
        "scheduleCommand",
        json!({ "workspaceId": ws, "action": "create", "scheduleId": sched,
                "requestId": "req-g3-create", "draft": draft }),
    );
    let detail = call(
        &client,
        "scheduleDetail",
        json!({ "workspaceId": ws, "scheduleId": sched }),
    );
    checks.check(
        "scheduleCommand(create) publishes a schedule scheduleDetail reads back",
        created.is_ok()
            && detail.as_ref().is_ok_and(|d| {
                d["prompt"] == "Summarize the day" && d["item"]["title"] == "G3 schedule"
            }),
        format!("create={created:?} detail={detail:?}"),
    );
    let row = command(
        &client,
        json!({ "domain": "schedule", "action": "get", "workspace_id": ws,
                "schedule_id": sched, "payload": {} }),
    );
    checks.check(
        "the registry row carries the execution fingerprint and cron trigger",
        row.as_ref().is_ok_and(|r| {
            let s = &r["schedule"];
            s["definitionFingerprint"]
                .as_str()
                .is_some_and(|f| f.len() == 64)
                && s["trigger"]["expression"] == "30 9 * * *"
                && s["trigger"]["timeZone"] == "UTC"
        }),
        format!("{row:?}"),
    );
    let mut edited_draft = draft.clone();
    edited_draft["title"] = json!("G3 schedule renamed");
    let edited = call(
        &client,
        "scheduleCommand",
        json!({ "workspaceId": ws, "action": "edit", "scheduleId": sched,
                "requestId": "req-g3-edit", "draft": edited_draft }),
    );
    checks.check(
        "scheduleCommand(edit) renames the schedule",
        edited.is_ok()
            && schedule_item(&client, &ws, sched)
                .is_some_and(|i| i["title"] == "G3 schedule renamed"),
        format!("{edited:?}"),
    );
    let paused = call(
        &client,
        "scheduleCommand",
        json!({ "workspaceId": ws, "action": "pause", "scheduleId": sched,
                "requestId": "req-g3-pause" }),
    );
    checks.check(
        "scheduleCommand(pause) disables the schedule",
        paused.is_ok() && schedule_item(&client, &ws, sched).is_some_and(|i| i["enabled"] == false),
        format!("{paused:?}"),
    );
    let resumed = call(
        &client,
        "scheduleCommand",
        json!({ "workspaceId": ws, "action": "resume", "scheduleId": sched,
                "requestId": "req-g3-resume" }),
    );
    checks.check(
        "scheduleCommand(resume) enables the schedule",
        resumed.is_ok() && schedule_item(&client, &ws, sched).is_some_and(|i| i["enabled"] == true),
        format!("{resumed:?}"),
    );

    // 6. Proposals the daemon's Lody MCP publishes are decided from mobile.
    let sid_prop = "7c3a7d2f-2e5b-4f1c-8b62-1d2e3f4a5b31";
    let propose = json!({ "action": "propose", "arguments": { "requestId": "g3prop1",
        "title": "Proposed digest", "prompt": "Collect open PRs",
        "rule": { "kind": "daily", "hour": 8, "minute": 0 } } });
    must(
        &client,
        "createSession",
        json!({ "workspaceId": ws, "sessionId": sid_prop, "machineId": machine,
                "agentConfigId": agent, "title": "Proposals",
                "prompt": format!("[SCRIPTED:MCP_CALL:lody:lody_schedule:{propose}]"),
                "billingEntitlement": null }),
    );
    must(&client, "openSession", json!({ "sessionId": sid_prop }));
    let card = events.try_wait(|| notice(&client, &ws, sid_prop, "schedule-proposal-g3prop1"));
    checks.check(
        "the daemon publishes a schedule proposal notice",
        card.is_some(),
        "no schedule-proposal-g3prop1 entry",
    );
    let mut proposed_schedule = None;
    if let Some(card) = &card {
        let decided = call(
            &client,
            "decideProposal",
            json!({ "workspaceId": ws, "sessionId": sid_prop, "entryId": card["entryId"],
                    "itemId": card["itemId"], "decision": "accept" }),
        );
        proposed_schedule = decided
            .as_ref()
            .ok()
            .and_then(|d| d["scheduleId"].as_str().map(ToOwned::to_owned));
        let recorded = events.try_wait(|| {
            let n = notice(&client, &ws, sid_prop, "schedule-proposal-g3prop1")?;
            (n["meta"]["outcome"] == "created").then_some(n)
        });
        checks.check(
            "decideProposal(accept) creates the proposed schedule and records the outcome",
            decided.as_ref().is_ok_and(|d| d["outcome"] == "created")
                && proposed_schedule
                    .as_deref()
                    .is_some_and(|id| schedule_item(&client, &ws, id).is_some())
                && recorded.is_some(),
            format!("{decided:?}"),
        );
        let again = call(
            &client,
            "decideProposal",
            json!({ "workspaceId": ws, "sessionId": sid_prop, "entryId": card["entryId"],
                    "itemId": card["itemId"], "decision": "dismiss" }),
        );
        checks.check(
            "a decided proposal answers its recorded outcome",
            again.as_ref().is_ok_and(|d| d["outcome"] == "created"),
            format!("{again:?}"),
        );
    }
    if let Some(target) = proposed_schedule {
        let edit = json!({ "action": "propose_edit", "arguments": { "requestId": "g3edit1",
            "scheduleId": target, "title": "Edited digest", "prompt": "Collect merged PRs" } });
        must(
            &client,
            "sendTurn",
            json!({ "sessionId": sid_prop, "machineId": machine,
                    "id": "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c31",
                    "text": format!("[SCRIPTED:MCP_CALL:lody:lody_schedule:{edit}]") }),
        );
        let card =
            events.try_wait(|| notice(&client, &ws, sid_prop, "schedule-edit-proposal-g3edit1"));
        checks.check(
            "the daemon publishes a schedule edit proposal notice",
            card.is_some(),
            "no schedule-edit-proposal-g3edit1 entry",
        );
        if let Some(card) = card {
            let target_args = json!({ "workspaceId": ws, "sessionId": sid_prop,
                "entryId": card["entryId"], "itemId": card["itemId"] });
            let inspected = call(&client, "inspectProposal", target_args.clone());
            checks.check(
                "inspectProposal diffs the edit against the live schedule",
                inspected.as_ref().is_ok_and(|i| {
                    i["state"] == "ready"
                        && i["isOwner"] == true
                        && i["currentTitle"] == "Proposed digest"
                        && i["promptDiff"].as_array().is_some_and(|d| {
                            d.iter()
                                .any(|l| l["kind"] == "add" && l["text"] == "Collect merged PRs")
                        })
                }),
                format!("{inspected:?}"),
            );
            let mut accept = target_args.clone();
            accept["decision"] = json!("accept");
            let applied = call(&client, "decideProposal", accept);
            checks.check(
                "decideProposal(accept) applies the schedule edit",
                applied.as_ref().is_ok_and(|d| d["outcome"] == "applied")
                    && schedule_item(&client, &ws, &target)
                        .is_some_and(|i| i["title"] == "Edited digest"),
                format!("{applied:?}"),
            );
        }
    }
    let role_cmd = json!({ "action": "create", "arguments": { "requestId": "g3role1",
        "name": "G3 Proposed Role", "description": "From a proposal",
        "promptPrefix": "Be terse.", "machineId": machine, "agentConfigId": agent } });
    must(
        &client,
        "sendTurn",
        json!({ "sessionId": sid_prop, "machineId": machine,
                "id": "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c32",
                "text": format!("[SCRIPTED:MCP_CALL:lody:lody_agent_role:{role_cmd}]") }),
    );
    let card = events.try_wait(|| notice(&client, &ws, sid_prop, "agent-role-proposal-g3role1"));
    checks.check(
        "the daemon publishes an Agent Role proposal notice",
        card.is_some(),
        "no agent-role-proposal-g3role1 entry",
    );
    if let Some(card) = card {
        let from = events.len();
        let decided = call(
            &client,
            "decideProposal",
            json!({ "workspaceId": ws, "sessionId": sid_prop, "entryId": card["entryId"],
                    "itemId": card["itemId"], "decision": "accept" }),
        );
        let role_id = card["meta"]["roleId"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        let roles = call(
            &client,
            "agentRoles",
            json!({ "action": "list", "workspaceId": ws, "userId": user }),
        );
        checks.check(
            "decideProposal(accept) saves the proposed Agent Role",
            decided.as_ref().is_ok_and(|d| d["outcome"] == "saved")
                && roles.as_ref().is_ok_and(|r| {
                    r["roles"].as_array().is_some_and(|r| {
                        r.iter()
                            .any(|r| r["id"] == role_id.as_str() && r["name"] == "G3 Proposed Role")
                    })
                }),
            format!("decide={decided:?} roles={roles:?}"),
        );
        checks.check(
            "saving a proposed Role emits agentRolesChanged",
            events
                .try_wait(|| events.find_since(from, |e| e.contains("agentRolesChanged")))
                .is_some(),
            "no agentRolesChanged event",
        );
    }

    // 7. A project's default MCP servers apply when a turn names none.
    let server_id = "mcp-g3-docs";
    rt.block_on(async {
        peer.flock(format!("{ws}:wf:workspace"))
            .batch(
                vec![FlockOp::Put {
                    key: key(&["mcpServer", server_id]),
                    value: wire(&json!({ "id": server_id, "name": "G3 Docs",
                        "transport": "http", "enabledByDefault": false,
                        "connection": { "transport": "http", "url": "https://docs.invalid/mcp" } })),
                }],
                None,
            )
            .await
            .expect("seed MCP server");
    });
    let from = events.len();
    let set = call(
        &client,
        "projectSettings",
        json!({ "action": "setDefaultMcp", "workspaceId": ws, "userId": user,
                "projectKind": "local", "machineId": machine,
                "localProjectId": local_project, "serverIds": [server_id] }),
    );
    checks.check(
        "projectSettings.setDefaultMcp emits mcpCatalogChanged",
        set.is_ok()
            && events
                .try_wait(|| events.find_since(from, |e| e.contains("mcpCatalogChanged")))
                .is_some(),
        format!("{set:?}"),
    );
    let sid_mcp = "7c3a7d2f-2e5b-4f1c-8b62-1d2e3f4a5b32";
    must(
        &client,
        "createSession",
        json!({ "workspaceId": ws, "sessionId": sid_mcp, "machineId": machine,
                "agentConfigId": agent, "title": "MCP defaults",
                "projectId": format!("{machine}:local:{local_project}"),
                "billingEntitlement": null }),
    );
    must(&client, "openSession", json!({ "sessionId": sid_mcp }));
    let turn_id = "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c33";
    let sent = call(
        &client,
        "sendTurn",
        json!({ "sessionId": sid_mcp, "machineId": machine, "id": turn_id, "text": "hi" }),
    );
    let selected = events.try_wait(|| {
        let raw = session_raw(&client, &ws, sid_mcp);
        raw["doc"]["history"]
            .as_array()
            .into_iter()
            .flatten()
            .chain(raw["doc"]["mq"].as_array().into_iter().flatten())
            .find(|e| e["id"] == turn_id || e["userTurnId"] == turn_id)
            .map(|e| {
                e["inputConfig"]["mcpServerIds"]
                    .as_array()
                    .or_else(|| e["acpSessionConfig"]["mcpServerIds"].as_array())
                    .cloned()
                    .unwrap_or_default()
            })
            .filter(|ids| !ids.is_empty())
    });
    checks.check(
        "sendTurn without mcpServerIds selects the project's default MCP servers",
        sent.is_ok()
            && selected
                .as_ref()
                .is_some_and(|ids| ids == &vec![json!(server_id)]),
        format!("send={sent:?} ids={selected:?}"),
    );

    // 8. A prompt suggestion another device publishes reaches mobile.
    let from = events.len();
    let suggestion = json!({ "machineId": machine, "sessionId": sid_mcp, "result": { "type": "completed", "text": "Ship the G3 fix" } });
    rt.block_on(async {
        peer.ephemeral(RoomKey::meta(), "prompt-suggestions")
            .set(
                &format!("{machine}:{sid_mcp}"),
                Some(wire(&suggestion).0),
                EphemeralSetOpts {
                    connection_bound: false,
                    ttl_ms: 60_000,
                },
            )
            .await
            .expect("publish prompt suggestion");
    });
    checks.check(
        "a prompt suggestion emits promptSuggestions",
        events
            .try_wait(|| {
                events.find_since(from, |e| {
                    e.contains("promptSuggestions") && e.contains("Ship the G3 fix")
                })
            })
            .is_some(),
        "no promptSuggestions event",
    );

    // 9. sessionLiveStatus asks the owning daemon; the plaintext lane may not answer.
    let live = call(
        &client,
        "sessionLiveStatus",
        json!({ "workspaceId": ws, "sessionId": sid_mcp, "machineId": machine }),
    );
    checks.check(
        "sessionLiveStatus answers even when the daemon cannot",
        live.as_ref().is_ok_and(|l| l["state"].is_string()),
        format!("{live:?}"),
    );
    checks.blocked(
        "sessionLiveStatus reads the daemon's session/live-status",
        live.as_ref().is_ok_and(|l| l["source"] == "rpc"),
        format!("{live:?}"),
    );

    client.stop().expect("stop");
    assert!(
        checks.0.is_empty(),
        "{} RPC parity contract(s) failed:\n- {}",
        checks.0.len(),
        checks.0.join("\n- ")
    );
}
