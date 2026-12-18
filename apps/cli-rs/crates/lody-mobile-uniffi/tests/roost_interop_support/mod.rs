#![allow(clippy::disallowed_methods)]

use base64::{Engine as _, engine::general_purpose::STANDARD};
use lody_core::canonical_intent_digest;
use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientError, MobileClientEvent, MobileClientEventKind,
    MobileEventListener, MobileKekCustodyBridge, MobileLodyClient, MobileProductionConfig,
    callbacks::MobileLoroKekCustody, open_mobile_lody_client_with_ca,
};
use loro_e2ee::loro_e2ee_core::{
    GroupId, ProtocolProfile,
    protocol::{
        epoch::custody::NodeDeviceKind,
        ledger::{
            LedgerTip, LedgerView, Operation, Role, decode_record, hash_record_bytes,
            sign_ordinary_record_with_rng, types::MembershipId,
        },
    },
};
use loro_e2ee::{CustodyContainer, CustodyScope, KekCustody, OsCryptoRng, custody_kek_aad};
use serde_json::{Map, Value, json};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

pub const READY_ENV: &str = "LODY_SELFHOST_ROOST_INTEROP_READY";
pub const WAIT: Duration = Duration::from_secs(30);

pub fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..")
}

pub fn node_bin() -> std::ffi::OsString {
    std::env::var_os("LODY_SELFHOST_NODE").unwrap_or_else(|| "node".into())
}

pub struct SelfhostServer {
    child: Child,
    pub dir: tempfile::TempDir,
}

impl SelfhostServer {
    pub fn start() -> Self {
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
                "selfhost_e2e_roost_interop needs {}: {hint}",
                path.display()
            );
        }
        let node = node_bin();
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

#[derive(Default)]
pub struct Events {
    seq: Mutex<u64>,
    changed: Condvar,
    log: Mutex<Vec<String>>,
    runtime_events: Mutex<Vec<Value>>,
}

impl Events {
    pub fn try_wait<T>(&self, mut probe: impl FnMut() -> Option<T>) -> Option<T> {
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
            drop(self.changed.wait_timeout_while(
                guard,
                left.min(Duration::from_millis(400)),
                |s| *s == seen,
            ));
        }
    }

    pub fn wait_for<T>(&self, what: &str, probe: impl FnMut() -> Option<T>) -> T {
        self.try_wait(probe).unwrap_or_else(|| {
            let log = self.log.lock().expect("log");
            let tail: Vec<_> = log
                .iter()
                .rev()
                .take(8)
                .map(|e| &e[..e.len().min(400)])
                .collect();
            panic!("timed out waiting for {what}; latest events: {tail:#?}")
        })
    }

    pub fn len(&self) -> usize {
        self.log.lock().expect("log").len()
    }

    pub fn runtime_len(&self) -> usize {
        self.runtime_events.lock().expect("runtime_events").len()
    }

    pub fn find_since(&self, from: usize, pred: impl Fn(&str) -> bool) -> Option<String> {
        let log = self.log.lock().expect("log");
        log.iter().skip(from).find(|e| pred(e)).cloned()
    }

    pub fn find_session_projection_since(
        &self,
        from: usize,
        sid: &str,
        pred: impl Fn(&Value) -> bool,
    ) -> Option<Value> {
        let evs = self.runtime_events.lock().expect("runtime_events");
        evs.iter().skip(from).rev().find_map(|env| {
            if env["method"].as_str() != Some("session") {
                return None;
            }
            let payload = &env["payload"];
            if payload["sessionId"].as_str() != Some(sid) {
                return None;
            }
            let proj = if let Some(raw) = payload["session"].as_str() {
                serde_json::from_str::<Value>(raw).ok()?
            } else if payload["session"].is_object() {
                payload["session"].clone()
            } else {
                return None;
            };
            pred(&proj).then_some(proj)
        })
    }
}

struct Listener(Arc<Events>);
impl MobileEventListener for Listener {
    fn on_client_event(&self, event: MobileClientEvent) {
        if let MobileClientEventKind::Runtime { ref event_json } = event.kind
            && let Ok(parsed) = serde_json::from_str::<Value>(event_json)
        {
            self.0
                .runtime_events
                .lock()
                .expect("runtime_events")
                .push(parsed);
        }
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

pub struct Env {
    pub ready: Value,
    pub instance_id: String,
    pub ca_path: PathBuf,
    pub http: reqwest::Client,
    pub rt: tokio::runtime::Runtime,
    pub data: tempfile::TempDir,
}

impl Env {
    pub fn url(&self, key: &str) -> String {
        self.ready[key].as_str().expect(key).to_string()
    }

    pub fn send(&self, req: reqwest::RequestBuilder) -> (u16, Value) {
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

    pub fn sign_in(&self, email: &str, password: &str) -> (String, String) {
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

    pub fn sign_up(&self, name: &str, email: &str, password: &str) -> (String, String) {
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

    pub fn convex_jwt(&self, better_auth_token: &str) -> String {
        let site = self.url("siteUrl");
        let (status, body) = self.send(
            self.http
                .get(format!("{site}/api/auth/convex/token"))
                .bearer_auth(better_auth_token),
        );
        assert_eq!(status, 200, "convex jwt failed: {body}");
        body["token"].as_str().expect("jwt").to_string()
    }

    pub fn convex_rpc(
        &self,
        kind: &str,
        path: &str,
        args: Value,
        jwt: Option<&str>,
    ) -> (u16, Value) {
        let convex = self.url("convexUrl");
        let mut req = self
            .http
            .post(format!("{convex}/api/{kind}"))
            .json(&json!({ "path": path, "args": [args], "format": "convex_encoded_json" }));
        if let Some(tok) = jwt {
            req = req.bearer_auth(tok);
        }
        self.send(req)
    }

    pub fn register_canary(&self, label: &str, value: &str) {
        let url = format!("{}/__audit/canaries", self.url("convexUrl"));
        let (st, body) = self.send(
            self.http
                .post(url)
                .json(&json!({ "label": label, "text": value })),
        );
        assert!(
            matches!(st, 200 | 201),
            "register_canary({label}) failed ({st}): {body}"
        );
    }

    pub fn audit_violations(&self) -> Vec<Value> {
        let url = format!("{}/__audit/violations", self.url("convexUrl"));
        let (st, body) = self.send(self.http.get(url));
        assert_eq!(st, 200, "audit violations failed: {body}");
        body.as_array().cloned().unwrap_or_default()
    }

    pub fn diagnostic_state(&self) -> Value {
        let url = format!("{}/__state", self.url("convexUrl"));
        let (st, body) = self.send(self.http.get(url));
        assert_eq!(st, 200, "GET /__state failed: {body}");
        body
    }

    pub fn ledger(&self, ws: &str, jwt: &str) -> (LedgerView, [u8; 32], usize) {
        let (st, body) = self.convex_rpc(
            "query",
            "e2eeWorkspaces:history",
            json!({ "workspaceId": ws }),
            Some(jwt),
        );
        assert_eq!(st, 200, "e2eeWorkspaces:history failed: {body}");
        let val = &body["value"];
        let genesis_hex = val["genesisHash"].as_str().expect("genesisHash");
        let genesis: GroupId = hex::decode(genesis_hex)
            .expect("genesis hex")
            .try_into()
            .expect("32B genesis");
        let raw_records: Vec<Vec<u8>> = val["recordsHex"]
            .as_array()
            .expect("recordsHex")
            .iter()
            .map(|r| hex::decode(r.as_str().expect("recordHex")).expect("record hex"))
            .collect();
        let last = raw_records.last().expect("non-empty ledger");
        let head = hash_record_bytes(last, &ProtocolProfile::LODY_V1).expect("hash record");
        let tip = LedgerTip {
            length: u64::try_from(raw_records.len()).expect("len"),
            head,
        };
        let refs: Vec<&[u8]> = raw_records.iter().map(Vec::as_slice).collect();
        let view = LedgerView::verify_ledger(genesis, &refs, tip, &ProtocolProfile::LODY_V1)
            .expect("verify live ledger");
        let decoded = decode_record(last, &ProtocolProfile::LODY_V1).expect("decode last record");
        drop(decoded);
        (view, head, raw_records.len())
    }

    pub fn open(
        &self,
        dir_name: &str,
        token: &str,
        user_id: &str,
        events: &Arc<Events>,
        read_only_offline: bool,
    ) -> Arc<MobileLodyClient> {
        let (convex, site, worker) = if read_only_offline {
            (
                "https://127.0.0.1:1".to_string(),
                "https://127.0.0.1:1".to_string(),
                Some("https://127.0.0.1:1".to_string()),
            )
        } else {
            (
                self.url("convexUrl"),
                self.url("siteUrl"),
                Some(self.url("workerUrl")),
            )
        };
        let client = open_mobile_lody_client_with_ca(
            MobileProductionConfig {
                server_id: format!("selfhost-{}", self.instance_id),
                base_data_dir: self
                    .data
                    .path()
                    .join(dir_name)
                    .to_string_lossy()
                    .into_owned(),
                initial_workspace_id: None,
                read_only_offline,
                instance_id: self.instance_id.clone(),
                control_api_url: convex,
                auth_issuer_url: site,
                streams_sync_url: worker,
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

    pub fn run_ts_peer(&self, mode: &str, config: &Value) -> Value {
        let root = repo_root();
        let loader = root.join("apps/electron/scripts/node-test-ts-resolve.mjs");
        let script = root.join("apps/cli-rs/parity-e2e/roost-ts-interop-peer.mts");
        let cfg_path = self
            .data
            .path()
            .join(format!("ts-peer-{mode}-{}.json", std::process::id()));
        std::fs::write(&cfg_path, serde_json::to_vec_pretty(config).expect("json"))
            .expect("write ts peer config");
        let output = Command::new(node_bin())
            .current_dir(&root)
            .args(["--no-use-env-proxy", "--import"])
            .arg(&loader)
            .arg(&script)
            .args(["--mode", mode, "--config"])
            .arg(&cfg_path)
            .env("SSL_CERT_FILE", &self.ca_path)
            .env("NODE_EXTRA_CA_CERTS", &self.ca_path)
            .output()
            .expect("spawn roost-ts-interop-peer.mts");
        assert!(
            output.status.success(),
            "roost-ts-interop-peer.mts ({mode}) failed (status={}):\nstdout={}\nstderr={}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let stdout = String::from_utf8_lossy(&output.stdout);
        let json_line = stdout
            .lines()
            .rev()
            .find(|line| line.trim().starts_with('{'))
            .unwrap_or_else(|| panic!("no JSON line from ts peer ({mode}): {stdout}"));
        serde_json::from_str(json_line).expect("parse ts peer json")
    }
}

pub fn try_call(
    client: &MobileLodyClient,
    method: &str,
    params: Value,
) -> Result<Value, MobileClientError> {
    let raw = client.runtime_call(method.into(), params.to_string())?;
    Ok(serde_json::from_str(&raw).expect("reply json"))
}

pub fn call(client: &MobileLodyClient, method: &str, params: Value) -> Value {
    try_call(client, method, params).unwrap_or_else(|e| panic!("{method} failed: {e:?}"))
}

pub fn try_command(client: &MobileLodyClient, cmd: Value) -> Result<Value, MobileClientError> {
    let raw = client.execute_json(json!({ "schemaVersion": 1, "command": cmd }).to_string())?;
    Ok(serde_json::from_str::<Value>(&raw).expect("command reply")["reply"]["data"].clone())
}

pub fn command(client: &MobileLodyClient, cmd: Value) -> Value {
    try_command(client, cmd).unwrap_or_else(|e| panic!("command failed: {e:?}"))
}

pub fn session_raw(client: &MobileLodyClient, ws: &str, sid: &str) -> Value {
    command(
        client,
        json!({
            "domain": "session",
            "action": "get",
            "workspace_id": ws,
            "session_id": sid,
            "payload": {}
        }),
    )
}

pub fn roost_turns_headers(
    client: &MobileLodyClient,
    ws: &str,
    sid: &str,
    limit: usize,
) -> Vec<Value> {
    let data = command(
        client,
        json!({
            "domain": "history",
            "action": "read",
            "workspace_id": ws,
            "session_id": sid,
            "payload": { "limit": limit }
        }),
    );
    let turns = &data["turns"];
    let root = turns.get("data").unwrap_or(turns);
    if let Some(arr) = root.as_array() {
        arr.clone()
    } else if let Some(arr) = root["headers"].as_array() {
        arr.clone()
    } else {
        Vec::new()
    }
}

pub fn roost_read_all_contents(
    client: &MobileLodyClient,
    ws: &str,
    sid: &str,
) -> Vec<(String, Value)> {
    let headers = roost_turns_headers(client, ws, sid, 256);
    let mut out = Vec::new();
    for hdr in headers {
        let tid = hdr
            .pointer("/header/turn_id")
            .or_else(|| hdr.get("turn_id"))
            .or_else(|| hdr.get("turnId"))
            .and_then(Value::as_str);
        let Some(turn_id) = tid else { continue };
        let val = command(
            client,
            json!({
                "domain": "history",
                "action": "read_turn",
                "workspace_id": ws,
                "session_id": sid,
                "payload": { "turnId": turn_id }
            }),
        );
        let raw_content = val["content"].get("data").unwrap_or(&val["content"]);
        let parsed = if let Some(s) = raw_content.as_str() {
            serde_json::from_str::<Value>(s).unwrap_or_else(|_| raw_content.clone())
        } else if let Some(s) = raw_content["value"].as_str() {
            serde_json::from_str::<Value>(s).unwrap_or_else(|_| raw_content["value"].clone())
        } else if raw_content["value"].is_object() {
            raw_content["value"].clone()
        } else if let Some(s) = raw_content["content_json"].as_str() {
            serde_json::from_str::<Value>(s).unwrap_or_else(|_| raw_content.clone())
        } else {
            raw_content.clone()
        };
        out.push((turn_id.to_string(), parsed));
    }
    out
}

pub fn append_and_seal_roost_turn(
    client: &MobileLodyClient,
    ws: &str,
    sid: &str,
    writer_seed_b64: &str,
    create_key: &str,
    envelope: Value,
) -> String {
    let appended = command(
        client,
        json!({
            "domain": "history",
            "action": "append_turn",
            "workspace_id": ws,
            "session_id": sid,
            "payload": {
                "writerSeedB64": writer_seed_b64,
                "createKey": create_key,
                "content": envelope,
            }
        }),
    );
    let turn_id_hex = appended["updates"]
        .as_array()
        .and_then(|arr| arr.first())
        .and_then(|u| {
            u["turn_id_hex"]
                .as_str()
                .or_else(|| u["turn_id"].as_str())
                .or_else(|| u["turnId"].as_str())
        })
        .unwrap_or_else(|| panic!("append_turn missing turn_id: {appended}"))
        .to_string();
    drop(command(
        client,
        json!({
            "domain": "history",
            "action": "seal_turn",
            "workspace_id": ws,
            "session_id": sid,
            "payload": {
                "writerSeedB64": writer_seed_b64,
                "turnIdHex": turn_id_hex,
                "expectedNextSeq": 1,
            }
        }),
    ));
    turn_id_hex
}

pub fn attach(client: &MobileLodyClient, events: &Events, ws: &str, generation: u64) {
    let from = events.len();
    drop(call(
        client,
        "hello",
        json!({ "protocol": 1, "generation": generation, "workspaceId": ws }),
    ));
    drop(call(client, "requestCatalog", json!({ "workspaceId": ws })));
    events.wait_for("workspace catalog", || {
        events.find_since(from, |e| e.contains("catalogDelta") && e.contains(ws))
    });
}

pub fn pair_personal_device(
    approver: &MobileLodyClient,
    requester: &MobileLodyClient,
    ws: &str,
    label: &str,
) -> String {
    let start = call(
        requester,
        "e2eePairStart",
        json!({ "mode": "requester", "workspaceId": ws, "deviceLabel": label }),
    );
    let psid = start["pairingSessionId"]
        .as_str()
        .expect("pairingSessionId")
        .to_string();
    let code = start["pairingCode"]
        .as_str()
        .expect("pairingCode")
        .to_string();
    let app = call(
        approver,
        "e2eePairStart",
        json!({ "mode": "approver", "workspaceId": ws, "pairingCode": code }),
    );
    assert_eq!(app["status"], "request_received", "{app}");
    let approved = call(
        approver,
        "e2eePairApprove",
        json!({
            "pairingSessionId": psid,
            "pairingCode": code,
            "workspaceId": ws,
            "approve": true
        }),
    );
    assert_eq!(approved["ok"], true, "{approved}");
    let polled = call(
        requester,
        "e2eePairPoll",
        json!({ "pairingSessionId": psid, "workspaceId": ws }),
    );
    assert_eq!(polled["status"], "completed", "{polled}");
    let status = call(requester, "e2eeStatus", json!({ "workspaceId": ws }));
    assert_eq!(status["state"], "unlocked", "{status}");
    status["deviceId"]
        .as_str()
        .expect("paired deviceId")
        .to_string()
}

pub fn sync_workspace_ok(client: &MobileLodyClient, ws: &str) {
    let res = command(
        client,
        json!({ "domain": "workspace", "action": "sync", "workspace_id": ws, "payload": {} }),
    );
    assert_eq!(res["blockedRooms"], 0, "workspace sync blocked: {res}");
}

pub fn permission_request_id(events: &Events, from: usize, sid: &str) -> Option<String> {
    let hit = events.find_since(from, |e| e.contains(sid) && e.contains("perm-req-"))?;
    let at = hit.find("perm-req-")?;
    let digits: String = hit[at + 9..]
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    (!digits.is_empty()).then(|| format!("perm-req-{digits}"))
}

pub fn hold_prompt(dir: &Path, label: &str) -> String {
    format!("{label} [SCRIPTED:HOLD:{}]", dir.display())
}

pub fn wait_entered(events: &Events, dir: &Path) -> bool {
    events
        .try_wait(|| dir.join("entered").exists().then_some(()))
        .is_some()
}

pub fn err_contains(err: &MobileClientError, needle: &str) -> bool {
    format!("{err:?}").contains(needle)
}

pub fn scan_directory_for_canaries(root: &Path, canaries: &[(&str, &str)]) -> Vec<String> {
    let mut needles: Vec<(String, String, Vec<u8>)> = Vec::new();
    for (label, value) in canaries {
        let raw = value.as_bytes().to_vec();
        let hex_lower = hex::encode(&raw);
        let hex_upper = hex_lower.to_ascii_uppercase();
        let b64 = STANDARD.encode(&raw).trim_end_matches('=').to_string();
        let b64url = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&raw);
        let escaped = serde_json::to_string(value).expect("json escape");
        let escaped_inner = escaped[1..escaped.len() - 1].to_string();
        needles.push(((*label).to_string(), "raw".to_string(), raw));
        needles.push((
            (*label).to_string(),
            "hex".to_string(),
            hex_lower.into_bytes(),
        ));
        needles.push((
            (*label).to_string(),
            "hex-upper".to_string(),
            hex_upper.into_bytes(),
        ));
        needles.push(((*label).to_string(), "base64".to_string(), b64.into_bytes()));
        needles.push((
            (*label).to_string(),
            "base64url".to_string(),
            b64url.into_bytes(),
        ));
        needles.push((
            (*label).to_string(),
            "json-escaped".to_string(),
            escaped_inner.into_bytes(),
        ));
    }

    let mut hits = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            let path = entry.path();
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_dir() {
                stack.push(path);
            } else if meta.is_file() {
                let Ok(bytes) = std::fs::read(&path) else {
                    continue;
                };
                for (label, enc, needle) in &needles {
                    if !needle.is_empty()
                        && bytes.windows(needle.len()).any(|w| w == needle.as_slice())
                    {
                        hits.push(format!("{} matched {label} ({enc})", path.display()));
                    }
                }
            }
        }
    }
    hits
}

pub fn inspect_riverrun_sqlite_streams(db_path: &Path) -> Vec<String> {
    let conn =
        rusqlite::Connection::open_with_flags(db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap_or_else(|e| panic!("open riverrun.sqlite {}: {e}", db_path.display()));
    let mut stmt = conn
        .prepare("SELECT bucket_id, stream_id FROM streams")
        .expect("prepare SELECT bucket_id, stream_id FROM streams");
    stmt.query_map([], |r| {
        Ok(format!(
            "{}/{}",
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?
        ))
    })
    .expect("query streams")
    .map(|row| row.expect("decode stream row"))
    .collect()
}

fn sign_owner_ledger_operation(
    env: &Env,
    device_dir: &Path,
    ws: &str,
    genesis_bytes: GroupId,
    head: [u8; 32],
    op: &Operation,
) -> Vec<u8> {
    let db = rusqlite::Connection::open_with_flags(
        device_dir.join("e2ee.sqlite3"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .expect("open e2ee.sqlite3");
    let (server_id, blob): (String, Vec<u8>) = db
        .query_row(
            "SELECT server_id, custody_blob FROM e2ee_group_state WHERE group_id = ?1",
            [&genesis_bytes[..]],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("select custody_blob for workspace");
    let scope = CustodyScope {
        server_id,
        group_id: genesis_bytes,
    };
    let container = CustodyContainer::decode(&blob).expect("decode custody");
    let aad = custody_kek_aad(&scope, &container.device_id).expect("aad");
    let custody = MobileLoroKekCustody::new(Arc::new(Keychain), ws, "lody-host-kek");
    let dek = env
        .rt
        .block_on(custody.unwrap_kek(&container.key_id, &aad, &container.wrapped_dek))
        .expect("unwrap dek");
    let (secrets, identity) = loro_e2ee::custody::open_device_secrets(
        &dek,
        &scope.group_id,
        NodeDeviceKind::Personal,
        &ProtocolProfile::LODY_V1,
        &container.encrypted_device_blob,
    )
    .expect("open device secrets");
    let mut rng = OsCryptoRng;
    let (rec, _hash) = sign_ordinary_record_with_rng(
        &secrets.signature_seed,
        &identity.device_id,
        &head,
        op,
        &mut rng,
        &ProtocolProfile::LODY_V1,
    )
    .expect("sign owner ledger operation");
    rec
}

pub fn sign_owner_upgrade_record(
    env: &Env,
    device_dir: &Path,
    ws: &str,
    genesis_bytes: GroupId,
    head: [u8; 32],
    required_cap: u32,
) -> Vec<u8> {
    sign_owner_ledger_operation(
        env,
        device_dir,
        ws,
        genesis_bytes,
        head,
        &Operation::DeclareCapabilities {
            capabilities: vec![1, 2, required_cap],
        },
    )
}

pub fn sign_owner_set_role_record(
    env: &Env,
    device_dir: &Path,
    ws: &str,
    genesis_bytes: GroupId,
    head: [u8; 32],
    membership_id: MembershipId,
    role: Role,
) -> Vec<u8> {
    sign_owner_ledger_operation(
        env,
        device_dir,
        ws,
        genesis_bytes,
        head,
        &Operation::SetRole {
            membership_id,
            role,
        },
    )
}

pub fn compute_rust_turn_digest(input_config: &Value) -> [u8; 32] {
    let config = input_config.as_object().expect("inputConfig object");
    let mut chosen = Map::new();
    for key in [
        "prompt",
        "agentConfigId",
        "cliType",
        "agentType",
        "modeId",
        "modelId",
        "memory",
        "agentRoleId",
        "agentRoleRevision",
        "agentRoleSnapshot",
        "issuePRMentions",
        "_lodyAutomation",
    ] {
        if let Some(v) = config.get(key) {
            chosen.insert(key.to_string(), v.clone());
        }
    }
    let prompt = config["prompt"].as_str().expect("prompt");
    chosen.insert(
        "inputBlocks".to_string(),
        json!([{ "type": "text", "text": prompt }]),
    );
    canonical_intent_digest(&json!({ "v": 1, "input": Value::Object(chosen) }))
        .expect("turn digest")
}

pub fn compute_rust_perm_digest(outcome_unsigned: &Value, tool_call: &Value) -> [u8; 32] {
    let prompt = json!({
        "toolCallId": tool_call["toolCallId"],
        "title": tool_call["title"],
        "kind": tool_call["kind"],
        "options": tool_call["permissionRequest"]["options"],
    });
    canonical_intent_digest(&json!({
        "v": 1,
        "outcome": outcome_unsigned,
        "prompt": prompt,
    }))
    .expect("perm digest")
}

pub fn namespace_sqlite_path(device_dir: &Path, ws: &str) -> PathBuf {
    device_dir
        .join("repo")
        .join("namespaces")
        .join(format!("ns_{}.sqlite3", hex::encode(ws.as_bytes())))
}

pub fn find_file_under(root: &Path, file_name: &str) -> Option<PathBuf> {
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if path.file_name().and_then(|n| n.to_str()) == Some(file_name) {
                return Some(path);
            }
        }
    }
    None
}

fn assert_blocked_outcome(
    label: &str,
    res: Result<Value, MobileClientError>,
    expected_state: Option<&str>,
    expected_reason: &str,
) {
    match (res, expected_state) {
        (Ok(val), Some(st)) => {
            assert_eq!(val["state"], st, "{label} unexpected state: {val}");
            assert_eq!(
                val["reason"], expected_reason,
                "{label} expected reason {expected_reason}: {val}"
            );
        }
        (Err(err), None) => {
            assert!(
                err_contains(&err, expected_reason),
                "{label} expected error containing {expected_reason}, got {err:?}"
            );
        }
        (Err(err), Some(st)) => {
            panic!(
                "{label} must return structured Ok(state={st}, reason={expected_reason}), not Err({err:?})"
            );
        }
        (Ok(val), None) => {
            panic!("{label} must return Err containing {expected_reason}, not Ok({val})");
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub fn assert_all_roost_writes_blocked(
    client: &MobileLodyClient,
    ws: &str,
    sid: &str,
    machine_id: &str,
    user_id: &str,
    proposal_entry_id: &str,
    perm_req_id: &str,
    proposal_item_id: &str,
    edit_user_turn_id: &str,
    expected_reason: &str,
) {
    let turns_before = try_command(
        client,
        json!({
            "domain": "history",
            "action": "read",
            "workspace_id": ws,
            "session_id": sid,
            "payload": { "limit": 256 }
        }),
    )
    .ok()
    .and_then(|d| {
        let root = d["turns"].get("data").unwrap_or(&d["turns"]);
        root.as_array()
            .or_else(|| root["headers"].as_array())
            .map(Vec::len)
    });
    let raw_before = try_command(
        client,
        json!({
            "domain": "session",
            "action": "get",
            "workspace_id": ws,
            "session_id": sid,
            "payload": {}
        }),
    )
    .ok();

    assert_blocked_outcome(
        "sendTurn(idle)",
        try_call(
            client,
            "sendTurn",
            json!({
                "workspaceId": ws, "sessionId": sid, "machineId": machine_id,
                "id": format!("blocked-idle-{expected_reason}"),
                "text": "must not be written"
            }),
        ),
        Some("not_sent"),
        expected_reason,
    );
    assert_blocked_outcome(
        "sendTurn(queue)",
        try_call(
            client,
            "sendTurn",
            json!({
                "workspaceId": ws, "sessionId": sid, "machineId": machine_id,
                "id": format!("blocked-q-{expected_reason}"),
                "text": "must not queue", "queue": true
            }),
        ),
        Some("not_sent"),
        expected_reason,
    );
    assert_blocked_outcome(
        "sendTurn(guide)",
        try_call(
            client,
            "sendTurn",
            json!({
                "workspaceId": ws, "sessionId": sid, "machineId": machine_id,
                "id": format!("blocked-g-{expected_reason}"),
                "text": "must not guide", "guide": true
            }),
        ),
        Some("not_sent"),
        expected_reason,
    );
    assert_blocked_outcome(
        "manageMessageQueue(save)",
        try_call(
            client,
            "manageMessageQueue",
            json!({
                "workspaceId": ws, "sessionId": sid, "action": "save",
                "itemId": "blocked-mq-1", "userId": user_id, "text": "blocked"
            }),
        ),
        Some("rejected"),
        expected_reason,
    );
    assert_blocked_outcome(
        "manageMessageQueue(send)",
        try_call(
            client,
            "manageMessageQueue",
            json!({
                "workspaceId": ws, "sessionId": sid, "machineId": machine_id, "action": "send",
                "itemId": "blocked-mq-1", "userId": user_id
            }),
        ),
        Some("rejected"),
        expected_reason,
    );
    assert_blocked_outcome(
        "controlTurn(stop)",
        try_call(
            client,
            "controlTurn",
            json!({ "workspaceId": ws, "sessionId": sid, "machineId": machine_id, "action": "stop" }),
        ),
        None,
        expected_reason,
    );
    assert_blocked_outcome(
        "controlTurn(steer)",
        try_call(
            client,
            "controlTurn",
            json!({
                "workspaceId": ws, "sessionId": sid, "machineId": machine_id,
                "action": "steer", "messageId": "blocked-mq-1"
            }),
        ),
        None,
        expected_reason,
    );
    assert_blocked_outcome(
        "respondPermission",
        try_call(
            client,
            "respondPermission",
            json!({
                "workspaceId": ws, "sessionId": sid,
                "requestId": perm_req_id, "optionId": "allow-once"
            }),
        ),
        None,
        expected_reason,
    );
    assert_blocked_outcome(
        "decideProposal",
        try_call(
            client,
            "decideProposal",
            json!({
                "workspaceId": ws, "sessionId": sid,
                "entryId": proposal_entry_id, "itemId": proposal_item_id, "decision": "accept"
            }),
        ),
        None,
        expected_reason,
    );
    assert_blocked_outcome(
        "retryPendingInput",
        try_call(
            client,
            "retryPendingInput",
            json!({ "workspaceId": ws, "sessionId": sid, "inputId": edit_user_turn_id }),
        ),
        None,
        expected_reason,
    );
    assert_blocked_outcome(
        "editSession(send)",
        try_call(
            client,
            "editSession",
            json!({
                "workspaceId": ws, "sessionId": sid, "action": "send",
                "expectedUserTurnId": edit_user_turn_id, "userId": user_id,
                "text": "blocked edit"
            }),
        ),
        Some("not_sent"),
        expected_reason,
    );

    if let Some(before_len) = turns_before {
        let turns_after = roost_turns_headers(client, ws, sid, 256).len();
        assert_eq!(
            before_len, turns_after,
            "blocked writes ({expected_reason}) must append 0 Roost turns"
        );
    }
    if let Some(before_doc) = raw_before {
        let raw_after = session_raw(client, ws, sid);
        assert_eq!(
            before_doc["doc"]["mq"], raw_after["doc"]["mq"],
            "blocked writes ({expected_reason}) must not mutate Loro mq"
        );
    }
}
