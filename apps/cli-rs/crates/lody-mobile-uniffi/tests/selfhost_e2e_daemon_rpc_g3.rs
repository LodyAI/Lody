//! Tier-2 Red -> Green real selfhost E2E verification for G3-B:
//! 1. Plaintext Rust daemon Streams RPC `local-project/control` (`mentionCatalog(file/skill)`,
//!    `projectSettings(getWorktree/setWorktree)`).
//! 2. Plaintext Rust daemon Streams RPC safe machine RPC coverage (`local-project/git-state`,
//!    `local-project/list-branches`, `session/live-status`, `machine/acp-binary-status`,
//!    `machine/provider-rate-limits-refresh`, `file/list-dir`, `file/preview`,
//!    `file/download-chunk`, `code-collab/open-{current,all-changes,turn}-diff`) + security guards.
//! 3. E2EE `session/dispatch-turn` `expiresAt = 0` (`E2EE_DISPATCH_NO_DEADLINE`) contract
//!    against a real paired `lody` daemon over `lody-ec` Streams.
#![allow(clippy::disallowed_methods)]

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use lody_backend::{e2ee_rpc_req_stream_id, e2ee_rpc_res_stream_id};
use lody_core::e2ee::machine_pairing::{
    RemoteMachineCommandV2, RemoteMachineOfferV2, UnsignedRemoteMachineOfferV2,
};
use lody_core::{
    ExecutionIntentSubject, IntentKind, canonical_intent_digest, canonical_intent_json,
};
use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientError, MobileClientEvent, MobileEventListener,
    MobileKekCustodyBridge, MobileLodyClient, MobileProductionConfig,
    open_mobile_lody_client_with_ca,
};
use loro_e2ee::OsCryptoRng;
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::content::{
    CONTENT_NONCE_BYTES, ContentError, ContentErrorKind, ContentPurpose, derive_content_key_v1,
    open_content_v1, parse_p384_signing_key, seal_content_v1_with_nonce,
};
use loro_e2ee::loro_e2ee_core::pq_sig::{SignatureSeed, derive_device_p384_key};
use loro_e2ee::loro_e2ee_core::protocol::epoch::commit_epoch_key;
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
use loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::{
    EpochEnvelopeContext, seal_epoch_envelope_with_rng,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::{
    DeviceKind, KeyBundle as LedgerKeyBundle, Operation, sign_genesis_record_with_rnd,
    sign_ordinary_record_with_rng,
};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const READY_ENV: &str = "LODY_SELFHOST_G3_READY";
const JOURNEY: &str = "g3_daemon_rpc_journey";
const WAIT: Duration = Duration::from_secs(30);

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..")
}

fn find_lody_bin() -> PathBuf {
    if let Some(override_bin) = std::env::var_os("LODY_PARITY_RUST_BIN") {
        let p = PathBuf::from(override_bin);
        assert!(p.exists(), "LODY_PARITY_RUST_BIN missing: {}", p.display());
        return p;
    }
    let root = repo_root();
    for rel in [
        "apps/cli-rs/target/e2ee-local/debug/lody",
        "apps/cli-rs/target/debug/lody",
        "apps/cli-rs/target/release/lody",
    ] {
        let p = root.join(rel);
        if p.exists() {
            return p;
        }
    }
    panic!("could not locate compiled `lody` binary");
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
                "selfhost_e2e_daemon_rpc_g3 needs {}: {hint}",
                path.display()
            );
        }
        let node = std::env::var_os("LODY_SELFHOST_NODE").unwrap_or_else(|| "node".into());
        let dir = tempfile::tempdir().expect("selfhost tempdir");
        let mut child = Command::new(&node)
            .current_dir(&root)
            .env("LODY_LOG_LEVEL", "warn")
            .args(["--no-use-env-proxy", "--import"])
            .arg(&loader)
            .arg(&script)
            .args([
                "--split-origins",
                "--port",
                "0",
                "--no-seed-e2ee",
                "--seed-rate-limit-provider",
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

struct ChildGuard(Child);
impl Drop for ChildGuard {
    fn drop(&mut self) {
        drop(self.0.kill());
        drop(self.0.wait());
    }
}

#[test]
fn selfhost_e2e_daemon_rpc_g3() {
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
        .expect("run g3 journey");
    assert!(status.success(), "g3 daemon rpc journey failed: {status}");
}

#[derive(Default)]
struct Events {
    seq: Mutex<u64>,
    changed: Condvar,
    log: Mutex<Vec<String>>,
}

impl Events {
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
                .map(|e| &e[..e.len().min(400)])
                .collect();
            panic!("timed out waiting for {what}; latest events: {tail:#?}")
        })
    }

    fn find_since(&self, from: usize, pred: impl Fn(&str) -> bool) -> Option<String> {
        let log = self.log.lock().expect("log");
        log.iter().skip(from).find(|e| pred(e)).cloned()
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

struct Checks(Vec<String>);
impl Checks {
    fn check(&mut self, name: &str, ok: bool, detail: impl std::fmt::Display) {
        if !ok {
            eprintln!("[G3-CHECK FAIL] {name}: {detail}");
            self.0.push(format!("{name}: {detail}"));
        } else {
            eprintln!("[G3-CHECK PASS] {name}");
        }
    }
}

struct Harness {
    ready: Value,
    http: reqwest::Client,
    rt: tokio::runtime::Runtime,
}

impl Harness {
    fn new(ready: Value) -> Self {
        let ca_path = PathBuf::from(ready["caCertPath"].as_str().expect("caCertPath"));
        let ca = reqwest::Certificate::from_pem(&std::fs::read(ca_path).expect("ca")).expect("pem");
        let http = reqwest::Client::builder()
            .no_proxy()
            .add_root_certificate(ca)
            .build()
            .expect("http client");
        let rt = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("tokio rt");
        Self { ready, http, rt }
    }

    fn url(&self, key: &str) -> String {
        self.ready[key].as_str().expect(key).to_string()
    }

    fn send(&self, req: reqwest::RequestBuilder) -> (u16, Value) {
        self.rt.block_on(async {
            let resp = req.send().await.expect("http send");
            let status = resp.status().as_u16();
            let text = resp.text().await.expect("http body");
            (
                status,
                serde_json::from_str(&text).unwrap_or(Value::String(text)),
            )
        })
    }

    fn sign_in(&self, email: &str, password: &str) -> (String, String) {
        let site = self.url("siteUrl");
        let (st, body) = self.send(
            self.http
                .post(format!("{site}/api/auth/sign-in/email"))
                .json(&json!({ "email": email, "password": password })),
        );
        assert_eq!(st, 200, "sign_in failed: {body}");
        let jwt_url = format!("{site}/api/auth/convex/token");
        let tok = body["token"].as_str().expect("token").to_string();
        let (jst, jbody) = self.send(self.http.get(jwt_url).bearer_auth(&tok));
        assert_eq!(jst, 200, "convex jwt failed: {jbody}");
        (tok, jbody["token"].as_str().expect("jwt").to_string())
    }

    fn convex(&self, kind: &str, path: &str, args: Value, bearer: Option<&str>) -> Value {
        let url = format!("{}/api/{kind}", self.url("convexUrl"));
        let mut req = self
            .http
            .post(url)
            .json(&json!({ "path": path, "args": args }));
        if let Some(tok) = bearer {
            req = req.bearer_auth(tok);
        }
        let (st, val) = self.send(req);
        assert_eq!(st, 200, "convex {path} failed ({st}): {val}");
        val["value"].clone()
    }

    fn send_plaintext_rpc(
        &self,
        ws: &str,
        mid: &str,
        reply_suffix: &str,
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        let worker = self.url("workerUrl");
        let bearer = "parity-cloud-streams-token";
        let req_stream = format!("{ws}:rpc:req:{mid}");
        let reply_stream = format!("{ws}:rpc:res:{reply_suffix}");
        let req_url = format!("{worker}/ds/lody/{}", url_encode(&req_stream));
        let res_url = format!("{worker}/ds/lody/{}", url_encode(&reply_stream));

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

            let id = format!(
                "g3-{}-{}",
                method.replace('/', "-"),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .expect("clock")
                    .as_nanos()
            );
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_millis() as u64;
            let body = json!({
                "jsonrpc": "2.0",
                "rpcVersion": "1",
                "id": id,
                "method": method,
                "workspaceId": ws,
                "machineId": mid,
                "replyTo": reply_stream,
                "expiresAt": now_ms + 30_000,
                "params": params,
            });
            let post = self
                .http
                .post(&req_url)
                .bearer_auth(bearer)
                .header("content-type", "application/json")
                .json(&body)
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if !post.status().is_success() {
                return Err(format!("POST {req_url} -> {}", post.status()));
            }

            let deadline = Instant::now() + Duration::from_secs(6);
            while Instant::now() < deadline {
                let poll = self
                    .http
                    .get(format!(
                        "{res_url}?offset={}&live=long-poll",
                        url_encode(&offset)
                    ))
                    .bearer_auth(bearer)
                    .timeout(Duration::from_secs(3))
                    .send()
                    .await;
                let Ok(resp) = poll else { continue };
                if let Some(next) = resp
                    .headers()
                    .get("stream-next-offset")
                    .and_then(|v| v.to_str().ok())
                {
                    offset = next.to_string();
                }
                let txt = resp.text().await.unwrap_or_default();
                for line in txt.lines().filter(|l| !l.trim().is_empty()) {
                    let parsed: Value = serde_json::from_str(line).unwrap_or(Value::Null);
                    let arr = match parsed {
                        Value::Array(a) => a,
                        other => vec![other],
                    };
                    for item in arr {
                        if item["id"] == id {
                            return Ok(item);
                        }
                    }
                }
            }
            Err(format!("rpc_timeout for {method}"))
        })
    }
}

fn call(client: &MobileLodyClient, method: &str, params: Value) -> Result<Value, String> {
    client
        .runtime_call(method.into(), params.to_string())
        .map(|raw| serde_json::from_str(&raw).expect("reply json"))
        .map_err(|e| format!("{e:?}"))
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
    for block in msg.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for (i, word) in block.as_chunks::<4>().0.iter().enumerate() {
            w[i] = u32::from_be_bytes(*word);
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
        for (dst, add) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *dst = dst.wrapping_add(add);
        }
    }
    let mut out = [0u8; 32];
    for (slot, word) in out.as_chunks_mut::<4>().0.iter_mut().zip(h) {
        *slot = word.to_be_bytes();
    }
    out
}

fn url_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn git_run(dir: &Path, args: &[&str]) {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .expect("run git");
    assert!(
        out.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
#[ignore]
fn g3_daemon_rpc_journey() {
    let ready_path = std::env::var(READY_ENV).expect("set LODY_SELFHOST_G3_READY");
    let ready: Value =
        serde_json::from_slice(&std::fs::read(&ready_path).expect("ready")).expect("ready json");
    let h = Harness::new(ready.clone());

    let email = ready["testAccount"]["email"].as_str().expect("email");
    let password = ready["testAccount"]["password"].as_str().expect("password");
    let user_id = ready["testAccount"]["userId"]
        .as_str()
        .expect("userId")
        .to_string();
    let ws = ready["workspaceId"]
        .as_str()
        .expect("workspaceId")
        .to_string();
    let machine = ready["machineId"].as_str().expect("machineId").to_string();
    let agent = ready["agentConfigId"]
        .as_str()
        .expect("agentConfigId")
        .to_string();
    let quota_agent = ready["rateLimitAgentConfigId"]
        .as_str()
        .expect("rateLimitAgentConfigId");
    let seeded_project = ready["localProjectId"]
        .as_str()
        .expect("localProjectId")
        .to_string();

    let (token, jwt) = h.sign_in(email, password);
    let (_, wk) = h.send(h.http.get(format!(
        "{}/.well-known/lody-configuration",
        h.url("siteUrl")
    )));
    let instance_id = wk["instanceId"]
        .as_str()
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format!("g3-inst-{}", std::process::id()));
    let client_dir = tempfile::tempdir().expect("client dir");
    let events = Arc::new(Events::default());
    let ca_path = PathBuf::from(h.url("caCertPath"));
    let client = open_mobile_lody_client_with_ca(
        MobileProductionConfig {
            server_id: String::new(),
            base_data_dir: client_dir.path().to_string_lossy().into_owned(),
            initial_workspace_id: None,
            read_only_offline: false,
            instance_id,
            control_api_url: h.url("convexUrl"),
            auth_issuer_url: h.url("siteUrl"),
            streams_sync_url: Some(h.url("workerUrl")),
            user_id: Some(user_id.clone()),
        },
        Some(ca_path.clone()),
    )
    .expect("open mobile client");
    client
        .start(
            Box::new(Auth(token)),
            Some(Box::new(Keychain)),
            None,
            Box::new(Listener(Arc::clone(&events))),
        )
        .expect("start client");
    client
        .verify_plaintext_workspace(ws.clone())
        .expect("verify plaintext workspace");
    client.set_active(true).expect("set client active");

    call(
        &client,
        "hello",
        json!({ "protocol": 1, "generation": 1, "workspaceId": ws }),
    )
    .expect("hello");
    call(&client, "requestCatalog", json!({ "workspaceId": ws })).expect("requestCatalog");
    events.wait_for("workspace catalog", || {
        events.find_since(0, |e| e.contains("catalogDelta") && e.contains(&ws))
    });
    events.wait_for("daemon machine online", || {
        events.find_since(0, |e| {
            e.contains("onlineMachineIds") && e.contains(&machine)
        })
    });

    let mut checks = Checks(Vec::new());

    // Prepare a real git repo for project/file/branch/diff checks + an outside traversal target.
    let project_sandbox = tempfile::tempdir().expect("project sandbox");
    let repo_dir = project_sandbox.path().join("repo");
    std::fs::create_dir_all(repo_dir.join("src")).expect("src dir");
    std::fs::create_dir_all(repo_dir.join("assets")).expect("assets dir");
    std::fs::create_dir_all(repo_dir.join(".agents/skills/g3-demo")).expect("skills dir");
    std::fs::write(
        project_sandbox.path().join("outside-secret.txt"),
        "SECRET_OUTSIDE_REPO\n",
    )
    .expect("outside file");
    std::fs::write(repo_dir.join("README.md"), "# G3 Project\n").expect("readme");
    std::fs::write(
        repo_dir.join("src/lib.rs"),
        "pub fn greet() -> &'static str { \"v1\" }\n",
    )
    .expect("lib v1");
    let large_blob: Vec<u8> = (0..(700 * 1024)).map(|i| ((i * 31) % 251) as u8).collect();
    std::fs::write(repo_dir.join("assets/blob.bin"), &large_blob).expect("blob");
    std::fs::write(
        repo_dir.join(".agents/skills/g3-demo/SKILL.md"),
        "---\nname: g3-demo\ndescription: G3 daemon RPC test skill\n---\nPrompt body\n",
    )
    .expect("skill");

    git_run(&repo_dir, &["init"]);
    git_run(&repo_dir, &["config", "user.name", "G3 Test"]);
    git_run(&repo_dir, &["config", "user.email", "g3@lody.local"]);
    git_run(&repo_dir, &["checkout", "-B", "main"]);
    git_run(&repo_dir, &["add", "."]);
    git_run(&repo_dir, &["commit", "-m", "initial commit"]);
    git_run(&repo_dir, &["branch", "feature/g3-branch"]);

    // Uncommitted change for current diff and all-changes diff.
    std::fs::write(
        repo_dir.join("src/lib.rs"),
        "pub fn greet() -> &'static str { \"v2-edited\" }\n",
    )
    .expect("lib v2");

    // 1. Register repo via `localProjects(add)` (which calls `local-project/control`).
    let added = call(
        &client,
        "localProjects",
        json!({
            "action": "add",
            "browserId": "g3-browser",
            "workspaceId": ws,
            "userId": user_id,
            "machineId": machine,
            "path": repo_dir.to_string_lossy(),
        }),
    );
    let active_project = added
        .as_ref()
        .ok()
        .and_then(|v| v["project"]["id"].as_str())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| seeded_project.clone());
    checks.check(
        "localProjects(add) via local-project/control registers git project",
        added
            .as_ref()
            .is_ok_and(|v| v["outcome"] == "project" && v["project"]["id"].is_string()),
        format!("{added:?}"),
    );

    let sid = "7c3a7d2f-2e5b-4f1c-8b62-1d2e3f4a5b99";
    let created_sess = call(
        &client,
        "createSession",
        json!({
            "workspaceId": ws,
            "sessionId": sid,
            "machineId": machine,
            "agentConfigId": agent,
            "title": "G3 RPC test session",
            "projectId": format!("{machine}:local:{active_project}"),
            "billingEntitlement": null,
        }),
    );
    assert_eq!(
        created_sess.as_ref().map(|v| &v["state"]),
        Ok(&json!("created")),
        "{created_sess:?}"
    );
    call(&client, "openSession", json!({ "sessionId": sid })).expect("openSession");

    // Run independent mobile client runtime calls + direct Streams RPC probes concurrently
    // so worst-case RED `rpc_timeout` (120s on `local-project/control`) elapses once, while
    // GREEN runs complete in ~1s.
    let project_full = format!("{machine}:local:{active_project}");
    let (
        files_cat,
        skill_cat,
        set_wt,
        spoof_ctrl,
        git_state,
        list_branches,
        live_status,
        binary_status,
        rate_refresh,
        dir_list,
        preview,
        traversal,
        chunk0,
        cur_diff,
        all_diff,
        t_diff,
        e2ee_results,
    ) = std::thread::scope(|s| {
        let j_files = s.spawn(|| {
            call(
                &client,
                "mentionCatalog",
                json!({
                    "workspaceId": ws,
                    "userId": user_id,
                    "category": "file",
                    "machineId": machine,
                    "projectId": project_full,
                }),
            )
        });
        let j_skill = s.spawn(|| {
            call(
                &client,
                "mentionCatalog",
                json!({
                    "workspaceId": ws,
                    "userId": user_id,
                    "category": "skill",
                    "machineId": machine,
                    "projectId": project_full,
                }),
            )
        });
        let j_skills_direct = s.spawn(|| {
            h.send_plaintext_rpc(
                &ws,
                &machine,
                "g3-skills-direct",
                "local-project/control",
                json!({
                    "request": {
                        "type": "local-project/list-skills",
                        "machineId": machine,
                        "workspaceId": ws,
                        "localProjectId": active_project,
                        "skillDirs": [".agents/skills"],
                        "requestedByUserId": user_id,
                    }
                }),
            )
        });
        let j_set_wt = s.spawn(|| {
            call(
                &client,
                "projectSettings",
                json!({
                    "action": "setWorktree",
                    "workspaceId": ws,
                    "userId": user_id,
                    "machineId": machine,
                    "localProjectId": active_project,
                    "phase": "setup",
                    "config": { "bash": "echo g3-setup-ok" },
                }),
            )
        });
        let j_spoof = s.spawn(|| {
            h.send_plaintext_rpc(
                &ws,
                &machine,
                "g3-spoof",
                "local-project/control",
                json!({
                    "request": {
                        "type": "local-project/get-worktree-setup",
                        "machineId": machine,
                        "workspaceId": ws,
                        "localProjectId": active_project,
                        "requestedByUserId": "spoofed-attacker-user",
                    }
                }),
            )
        });
        let j_git = s.spawn(|| {
            h.send_plaintext_rpc(
                &ws,
                &machine,
                "g3-git",
                "local-project/git-state",
                json!({ "localProjectId": active_project, "requestedByUserId": user_id }),
            )
        });
        let j_branches = s.spawn(|| {
            h.send_plaintext_rpc(
                &ws,
                &machine,
                "g3-branches",
                "local-project/list-branches",
                json!({ "localProjectId": active_project, "requestedByUserId": user_id }),
            )
        });
        let j_live = s.spawn(|| {
            h.send_plaintext_rpc(
                &ws,
                &machine,
                "g3-live",
                "session/live-status",
                json!({ "sessionId": sid, "includeActivity": true }),
            )
        });
        let j_bin = s.spawn(|| {
            call(
                &client,
                "agentProviderOperation",
                json!({
                    "action": "binary-status",
                    "workspaceId": ws,
                    "userId": user_id,
                    "machineId": machine,
                    "cliType": "builtin",
                    "agentType": "claude",
                }),
            )
        });
        let j_rate = s.spawn(|| {
            // Only the quota fixture advertises rateLimits.query. The regular ACP must refuse it.
            [(agent.as_str(), false), (quota_agent, true)].map(|(config_id, queryable)| {
                let reply = h.send_plaintext_rpc(
                    &ws,
                    &machine,
                    &format!("g3-rate-{config_id}"),
                    "machine/provider-rate-limits-refresh",
                    json!({ "configId": config_id }),
                );
                (config_id, queryable, reply)
            })
        });
        let j_dir = s.spawn(|| {
            call(
                &client,
                "listDir",
                json!({
                    "workspaceId": ws,
                    "userId": user_id,
                    "sessionId": sid,
                    "relativePath": "",
                }),
            )
        });
        let j_prev = s.spawn(|| {
            call(
                &client,
                "readFile",
                json!({ "workspaceId": ws, "sessionId": sid, "path": "src/lib.rs" }),
            )
        });
        let j_trav = s.spawn(|| {
            call(
                &client,
                "readFile",
                json!({ "workspaceId": ws, "sessionId": sid, "path": "../outside-secret.txt" }),
            )
        });
        let j_chunk0 = s.spawn(|| {
            call(
                &client,
                "readFileChunk",
                json!({ "workspaceId": ws, "sessionId": sid, "path": "assets/blob.bin", "offset": 0 }),
            )
        });
        let j_cdiff = s.spawn(|| {
            call(
                &client,
                "fileDiff",
                json!({ "workspaceId": ws, "sessionId": sid, "path": "src/lib.rs" }),
            )
        });
        let j_adiff = s.spawn(|| {
            call(
                &client,
                "workspaceChanges",
                json!({ "workspaceId": ws, "sessionId": sid }),
            )
        });
        let j_tdiff = s.spawn(|| {
            call(
                &client,
                "turnDiff",
                json!({
                    "workspaceId": ws,
                    "sessionId": sid,
                    "entryId": "turn-nonexistent-g3",
                    "path": "src/lib.rs",
                }),
            )
        });
        let j_e2ee = s.spawn(|| collect_e2ee_dispatch_turn_checks(&h, &user_id, &jwt, &ca_path));
        (
            j_files.join().expect("files thread"),
            (
                j_skill.join().expect("skill thread"),
                j_skills_direct.join().expect("skills direct thread"),
            ),
            j_set_wt.join().expect("set_wt thread"),
            j_spoof.join().expect("spoof thread"),
            j_git.join().expect("git thread"),
            j_branches.join().expect("branches thread"),
            j_live.join().expect("live thread"),
            j_bin.join().expect("bin thread"),
            j_rate.join().expect("rate thread"),
            j_dir.join().expect("dir thread"),
            j_prev.join().expect("prev thread"),
            j_trav.join().expect("trav thread"),
            j_chunk0.join().expect("chunk0 thread"),
            j_cdiff.join().expect("cdiff thread"),
            j_adiff.join().expect("adiff thread"),
            j_tdiff.join().expect("tdiff thread"),
            j_e2ee.join().expect("e2ee thread"),
        )
    });

    checks.check(
        "mentionCatalog(file) returns files via local-project/control",
        files_cat.as_ref().is_ok_and(|c| {
            c["incomplete"] == false
                && c["items"]
                    .as_array()
                    .is_some_and(|arr| arr.iter().any(|it| it["path"] == "src/lib.rs"))
        }),
        format!("{files_cat:?}"),
    );
    let (skill_cat, skills_direct) = skill_cat;
    checks.check(
        "mentionCatalog(skill) + local-project/list-skills succeed via local-project/control",
        skill_cat
            .as_ref()
            .is_ok_and(|c| c["incomplete"] == false && c["items"].is_array())
            && skills_direct.as_ref().is_ok_and(|r| {
                r["result"]["ok"] == true
                    && r["result"]["result"]["groups"]
                        .as_array()
                        .is_some_and(|groups| {
                            groups.iter().any(|g| {
                                g["skills"]
                                    .as_array()
                                    .is_some_and(|sk| sk.iter().any(|s| s["name"] == "g3-demo"))
                            })
                        })
            }),
        format!("mention={skill_cat:?} direct={skills_direct:?}"),
    );

    let get_wt = if set_wt.is_ok() {
        call(
            &client,
            "projectSettings",
            json!({
                "action": "getWorktree",
                "workspaceId": ws,
                "userId": user_id,
                "machineId": machine,
                "localProjectId": active_project,
            }),
        )
    } else {
        Err("skipped getWorktree after setWorktree failed".to_string())
    };
    checks.check(
        "projectSettings(setWorktree/getWorktree) persists via local-project/control",
        set_wt
            .as_ref()
            .is_ok_and(|v| v["outcome"] == "worktreeSaved")
            && get_wt.as_ref().is_ok_and(|v| {
                v["outcome"] == "worktree" && v["setup"]["bash"] == "echo g3-setup-ok"
            }),
        format!("set={set_wt:?} get={get_wt:?}"),
    );
    checks.check(
        "local-project/control rejects mismatched requestedByUserId",
        spoof_ctrl
            .as_ref()
            .is_ok_and(|r| r["result"]["ok"] == false && r["result"]["error"] == "access_denied"),
        format!("{spoof_ctrl:?}"),
    );
    checks.check(
        "local-project/git-state succeeds on plaintext Streams RPC",
        git_state.as_ref().is_ok_and(|r| {
            r["result"]["success"] == true
                && r["result"]["state"]["git"] == true
                && r["result"]["state"]["currentBranch"] == "main"
        }),
        format!("{git_state:?}"),
    );
    checks.check(
        "local-project/list-branches returns branches on plaintext Streams RPC",
        list_branches.as_ref().is_ok_and(|r| {
            r["result"]["success"] == true
                && r["result"]["result"]["branches"]
                    .as_array()
                    .is_some_and(|arr| {
                        arr.iter().any(|b| b == "main")
                            && arr.iter().any(|b| b == "feature/g3-branch")
                    })
        }),
        format!("{list_branches:?}"),
    );
    checks.check(
        "session/live-status answers on plaintext Streams RPC",
        live_status.as_ref().is_ok_and(|r| {
            r["result"]["type"] == "session/live-status_response"
                && r["result"]["success"] == true
                && r["result"]["sessionId"] == sid
        }),
        format!("{live_status:?}"),
    );
    checks.check(
        "machine/acp-binary-status works on plaintext Streams RPC",
        binary_status
            .as_ref()
            .is_ok_and(|v| v["action"] == "binary-status" && v["status"].is_string()),
        format!("{binary_status:?}"),
    );
    for (config_id, queryable, reply) in rate_refresh {
        checks.check(
            &format!("machine/provider-rate-limits-refresh {config_id} (queryable={queryable})"),
            reply.as_ref().is_ok_and(|r| {
                r["result"]["type"] == "machine/provider-rate-limits-refresh_response"
                    && r["result"]["machineId"] == machine
                    && r["result"]["configId"] == config_id
                    && r["result"]["success"] == queryable
            }),
            format!("{reply:?}"),
        );
    }
    checks.check(
        "listDir (file/list-dir) returns directory entries",
        dir_list.as_ref().is_ok_and(|v| {
            v["entries"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|e| e["name"] == "src"))
        }),
        format!("{dir_list:?}"),
    );
    checks.check(
        "readFile (file/preview) returns file content",
        preview
            .as_ref()
            .is_ok_and(|v| v["text"].as_str().is_some_and(|t| t.contains("v2-edited"))),
        format!("{preview:?}"),
    );
    checks.check(
        "readFile rejects parent-directory path traversal",
        traversal.is_err()
            || traversal.as_ref().is_ok_and(|v| {
                v["text"]
                    .as_str()
                    .is_none_or(|t| !t.contains("SECRET_OUTSIDE_REPO"))
            }),
        format!("{traversal:?}"),
    );
    let rev = chunk0
        .as_ref()
        .ok()
        .and_then(|v| v["revision"].as_str())
        .unwrap_or("")
        .to_string();
    let chunk1 = if rev.is_empty() {
        Err("missing chunk0 revision".to_string())
    } else {
        call(
            &client,
            "readFileChunk",
            json!({
                "workspaceId": ws,
                "sessionId": sid,
                "path": "assets/blob.bin",
                "offset": 512 * 1024,
                "revision": rev,
            }),
        )
    };
    let chunk_ok = match (&chunk0, &chunk1) {
        (Ok(c0), Ok(c1)) => {
            let b0 = c0["data"]
                .as_str()
                .and_then(|s| STANDARD.decode(s).ok())
                .unwrap_or_default();
            let b1 = c1["data"]
                .as_str()
                .and_then(|s| STANDARD.decode(s).ok())
                .unwrap_or_default();
            [b0, b1].concat() == large_blob
        }
        _ => false,
    };
    checks.check(
        "readFileChunk (file/download-chunk) downloads 700 KiB cleanly across chunks",
        chunk_ok,
        format!("c0={chunk0:?} c1={chunk1:?}"),
    );
    checks.check(
        "fileDiff (code-collab/open-current-diff) returns diff for edited file",
        cur_diff.as_ref().is_ok_and(|v| {
            v["status"] == "ok"
                && v["old"]["text"]
                    .as_str()
                    .is_some_and(|t| t.contains("\"v1\""))
                && v["new"]["text"]
                    .as_str()
                    .is_some_and(|t| t.contains("v2-edited"))
        }),
        format!("{cur_diff:?}"),
    );
    checks.check(
        "workspaceChanges (code-collab/open-all-changes-diff) returns changed file",
        all_diff.as_ref().is_ok_and(|v| {
            v["status"] == "ok"
                && v["files"]
                    .as_array()
                    .is_some_and(|arr| arr.iter().any(|f| f["path"] == "src/lib.rs"))
        }),
        format!("{all_diff:?}"),
    );
    checks.check(
        "turnDiff (code-collab/open-turn-diff) answered by daemon (not timeout/unavailable method)",
        t_diff
            .as_ref()
            .is_ok_and(|v| matches!(v["status"].as_str(), Some("ok" | "unavailable"))),
        format!("{t_diff:?}"),
    );
    for (name, ok, detail) in e2ee_results {
        checks.check(name, ok, detail);
    }

    client.stop().expect("stop client");
    assert!(
        checks.0.is_empty(),
        "{} G3 daemon RPC check(s) failed:\n- {}",
        checks.0.len(),
        checks.0.join("\n- ")
    );
}

fn collect_e2ee_dispatch_turn_checks(
    h: &Harness,
    user_id: &str,
    jwt: &str,
    ca_path: &Path,
) -> Vec<(&'static str, bool, String)> {
    let profile = ProtocolProfile::LODY_V1;
    let owner_secrets = NodeDeviceSecrets {
        transport_seed: [0x11; 32],
        encryption_seed: [0x12; 32],
        signature_seed: [0x13; 32],
    };
    let owner_ident = owner_secrets.derive_identity(&profile).expect("owner id");
    let owner_kb = LedgerKeyBundle::from_parts(
        &owner_ident.control_public_key,
        &owner_ident.signing_public_key,
        &owner_ident.encryption_public_key,
        &owner_ident.transport_public_key,
    )
    .expect("owner kb");
    let membership_id = [0x22u8; 16];
    let acct_uid = sha256(user_id.as_bytes());
    let ep0_key = [0x33u8; 32];
    let comm0 = commit_epoch_key(&[0u8; 32], 0, &ep0_key);
    let (gen_rec, genesis) = sign_genesis_record_with_rnd(
        &owner_secrets.signature_seed,
        &owner_kb,
        &acct_uid,
        &membership_id,
        &comm0,
        &[0x44u8; 32],
        &profile,
    )
    .expect("genesis");
    let owner_cred = [0x55u8; 32];
    let owner_cred_hash = hex::encode(sha256(&owner_cred));
    let owner_cred_hex = hex::encode(owner_cred);

    let created = h.convex(
        "action",
        "e2eeWorkspaces:create",
        json!({
            "accountId": user_id,
            "name": "G3 E2EE Vault",
            "slug": format!("g3-e2ee-{}", std::process::id()),
            "requestId": format!("g3-create-{}", std::process::id()),
            "developerMode": true,
            "genesisRecordHex": hex::encode(&gen_rec),
            "deviceCredentialHash": owner_cred_hash,
        }),
        Some(jwt),
    );
    let ews = created["workspaceId"].as_str().expect("ews").to_string();

    let mut rng = OsCryptoRng;
    let (caps_rec, caps_hash) = sign_ordinary_record_with_rng(
        &owner_secrets.signature_seed,
        &owner_ident.device_id,
        &genesis,
        &Operation::DeclareCapabilities {
            capabilities: vec![1, 2],
        },
        &mut rng,
        &profile,
    )
    .expect("caps");
    let _ = h.convex(
        "action",
        "e2eeWorkspaces:appendRecord",
        json!({
            "workspaceId": ews,
            "credential": owner_cred_hex,
            "requestId": format!("g3-caps-{}", std::process::id()),
            "recordHex": hex::encode(&caps_rec),
        }),
        None,
    );

    let lody_bin = find_lody_bin();
    let e2ee_dir = tempfile::tempdir().expect("e2ee daemon dir");
    let daemon_data = e2ee_dir.path().join("data");
    let daemon_home = e2ee_dir.path().join("home");
    std::fs::create_dir_all(&daemon_data).expect("data");
    std::fs::create_dir_all(&daemon_home).expect("home");

    let psid = [0x66u8; 16];
    let claim_secret = [0x77u8; 32];
    let offer_tok = [0x88u8; 32];
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_millis() as u64;
    let unsigned_offer = UnsignedRemoteMachineOfferV2 {
        version: 2,
        account_id: user_id.to_string(),
        workspace_id: ews.clone(),
        genesis_hash: genesis,
        membership_id,
        approver_device_id: owner_ident.device_id,
        approver_signing_public_key: owner_ident.signing_public_key,
        checkpoint_position: 0,
        checkpoint_hash: genesis,
        pairing_session_id: psid,
        deployment_url: h.url("convexUrl"),
        ingress_url: h.url("convexUrl"),
        expires_at: now_ms + 300_000,
        token: offer_tok,
    };
    let signed_offer = RemoteMachineOfferV2::sign(
        unsigned_offer,
        &SignatureSeed::from_bytes(owner_secrets.signature_seed),
        &profile,
    )
    .expect("sign offer");
    let _ = h.convex(
        "mutation",
        "e2eeMachinePairing:begin",
        json!({
            "workspaceId": ews,
            "credential": owner_cred_hex,
            "offer": signed_offer,
        }),
        None,
    );
    let offer_payload = RemoteMachineCommandV2 {
        offer: signed_offer,
        claim_secret: Some(claim_secret),
    }
    .encode_payload()
    .expect("encode offer");

    let pair_bin = lody_bin.clone();
    let pair_data = daemon_data.clone();
    let pair_home = daemon_home.clone();
    let convex_url = h.url("convexUrl");
    let site_url = h.url("siteUrl");
    let worker_url = h.url("workerUrl");
    let ca_str = ca_path.to_string_lossy().into_owned();
    let pair_handle = std::thread::spawn(move || {
        Command::new(pair_bin)
            .args(["pair", "--offer", &offer_payload, "--json"])
            .env("LODY_DATA_DIR", &pair_data)
            .env("HOME", &pair_home)
            // Server URLs from the environment only count for a cloud installation.
            .env("LODY_PLATFORM", "cloud")
            .env("LODY_SERVER_URL", &worker_url)
            .env("LODY_AUTH_URL", &convex_url)
            .env("LODY_AUTH_SITE_URL", &site_url)
            .env("LODY_LORO_STREAMS_BASE_URL", &worker_url)
            .env("LODY_CA_BUNDLE", &ca_str)
            .env("SSL_CERT_FILE", &ca_str)
            .env("LODY_E2EE_DEV_CUSTODY", "1")
            .output()
            .expect("run lody pair")
    });

    // Wait for `lody pair` to claim the pairing session.
    let psid_hex = hex::encode(psid);
    let deadline = Instant::now() + Duration::from_secs(20);
    let inspected = loop {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for lody pair claim"
        );
        let st = h.convex(
            "query",
            "e2eeMachinePairing:inspect",
            json!({
                "workspaceId": ews,
                "credential": owner_cred_hex,
                "pairingSessionId": psid_hex,
            }),
            None,
        );
        if st["status"] == "claimed" {
            break st;
        }
        std::thread::sleep(Duration::from_millis(100));
    };

    let mat = &inspected["material"];
    let mach_id = mat["machineId"].as_str().expect("machineId").to_string();
    let mach_dev_hex = mat["deviceId"].as_str().expect("deviceId");
    let mach_dev: [u8; 32] = hex::decode(mach_dev_hex)
        .expect("dev hex")
        .try_into()
        .expect("32B");
    let ev_bytes = hex::decode(mat["possessionEvidenceHex"].as_str().expect("ev")).expect("ev hex");
    let (ev_fields, ev_digest) =
        loro_e2ee::loro_e2ee_core::protocol::pairing::decode_and_verify_device_evidence(&ev_bytes)
            .expect("verify evidence");
    let mach_kb = LedgerKeyBundle::from_parts(
        &ev_fields.key_bundle.control_public_key,
        &ev_fields.key_bundle.signing_public_key,
        &ev_fields.key_bundle.encryption_public_key,
        &ev_fields.key_bundle.transport_public_key,
    )
    .expect("mach kb");
    let (admit_rec, admit_hash) = sign_ordinary_record_with_rng(
        &owner_secrets.signature_seed,
        &owner_ident.device_id,
        &caps_hash,
        &Operation::AdmitDevice {
            kind: DeviceKind::Machine,
            key_bundle: mach_kb,
            possession_digest: ev_digest,
            machine_id: Some(mach_id.clone()),
            replaces: None,
        },
        &mut rng,
        &profile,
    )
    .expect("admit machine");
    let _ = h.convex(
        "action",
        "e2eeWorkspaces:appendRecord",
        json!({
            "workspaceId": ews,
            "credential": owner_cred_hex,
            "requestId": format!("g3-admit-{}", std::process::id()),
            "recordHex": hex::encode(&admit_rec),
            "credentialHash": mat["credentialHash"],
            "machinePairingSessionId": psid_hex,
        }),
        None,
    );

    let env_ctx = EpochEnvelopeContext {
        genesis,
        epoch: 0,
        sender_device_id: owner_ident.device_id,
        recipient_device_id: mach_dev,
    };
    let ep_env = seal_epoch_envelope_with_rng(
        &env_ctx,
        &profile,
        &owner_secrets.signature_seed,
        &ev_fields.key_bundle.encryption_public_key,
        &ep0_key,
        Some(&comm0),
        &mut rng,
    )
    .expect("seal epoch");
    let _ = h.convex(
        "mutation",
        "e2eeMailbox:put",
        json!({
            "workspaceId": ews,
            "credential": owner_cred_hex,
            "id": hex::encode(&mach_dev[..16]),
            "frameHex": hex::encode(&ep_env),
            "includeReceipt": true,
        }),
        None,
    );
    let _ = h.convex(
        "mutation",
        "e2eeMachinePairing:authorizeExisting",
        json!({
            "workspaceId": ews,
            "credential": owner_cred_hex,
            "pairingSessionId": psid_hex,
        }),
        None,
    );

    let pair_out = pair_handle.join().expect("pair thread");
    assert!(
        pair_out.status.success(),
        "lody pair failed: stdout={} stderr={}",
        String::from_utf8_lossy(&pair_out.stdout),
        String::from_utf8_lossy(&pair_out.stderr)
    );

    let paired_ref = format!("{user_id}/{ews}");
    let mut daemon_child = Command::new(&lody_bin)
        .args(["start", "--paired-workspace", &paired_ref])
        .env("LODY_DATA_DIR", &daemon_data)
        .env("HOME", &daemon_home)
        .env("LODY_PLATFORM", "cloud")
        .env("LODY_SERVER_URL", h.url("workerUrl"))
        .env("LODY_AUTH_URL", h.url("convexUrl"))
        .env("LODY_AUTH_SITE_URL", h.url("siteUrl"))
        .env("LODY_LORO_STREAMS_BASE_URL", h.url("workerUrl"))
        .env("LODY_CA_BUNDLE", ca_path)
        .env("SSL_CERT_FILE", ca_path)
        .env("LODY_E2EE_DEV_CUSTODY", "1")
        .env("LODY_LORO_STREAMS_WS_ENABLED", "false")
        .env("LODY_LOG_LEVEL", "warn")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn paired e2ee daemon");
    let daemon_stderr = Arc::new(Mutex::new(String::new()));
    if let Some(stderr) = daemon_child.stderr.take() {
        let log_buf = Arc::clone(&daemon_stderr);
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                eprintln!("[paired-daemon] {line}");
                log_buf.lock().expect("stderr buf").push_str(&line);
                log_buf.lock().expect("stderr buf").push('\n');
            }
        });
    }
    let _daemon_guard = ChildGuard(daemon_child);

    let tok_res = h.convex(
        "action",
        "e2eeContent:contentStreamsToken",
        json!({ "workspaceId": ews, "credential": owner_cred_hex }),
        None,
    );
    let ec_token = tok_res["token"].as_str().expect("ec token").to_string();
    let req_stream = e2ee_rpc_req_stream_id(&ews, &mach_id).expect("req stream");
    let res_stream =
        e2ee_rpc_res_stream_id(&ews, &hex::encode(owner_ident.device_id)).expect("res stream");
    let resource = format!("rpc:{}", URL_SAFE_NO_PAD.encode(mach_id.as_bytes()));
    let req_key =
        derive_content_key_v1(&ep0_key, &genesis, 0, &resource, ContentPurpose::RpcRequest)
            .expect("req key");
    let res_key = derive_content_key_v1(
        &ep0_key,
        &genesis,
        0,
        &resource,
        ContentPurpose::RpcResponse,
    )
    .expect("res key");
    let owner_p384 = derive_device_p384_key(&owner_secrets.signature_seed, &profile);

    // Wait until paired daemon is ready (probes `machine/ping` with short retries while booting).
    let worker = h.url("workerUrl");
    let ec_req_url = format!("{worker}/ds/lody-ec/{}", url_encode(&req_stream));
    let ec_res_url = format!("{worker}/ds/lody-ec/{}", url_encode(&res_stream));
    h.rt.block_on(async {
        for u in [&ec_req_url, &ec_res_url] {
            drop(
                h.http
                    .put(u)
                    .bearer_auth(&ec_token)
                    .header("content-type", "application/json")
                    .send()
                    .await,
            );
        }
    });
    let boot_deadline = Instant::now() + Duration::from_secs(20);
    let mut ping_ok = Err("not attempted".to_string());
    while Instant::now() < boot_deadline {
        ping_ok = send_e2ee_rpc(
            h,
            &ec_req_url,
            &ec_res_url,
            &ec_token,
            &genesis,
            &resource,
            &req_key,
            &res_key,
            &owner_ident.device_id,
            owner_p384.private_scalar(),
            &ev_fields.key_bundle.signing_public_key,
            "machine/ping",
            now_ms + 60_000,
            json!({}),
            Duration::from_secs(3),
        );
        if ping_ok.is_ok() {
            break;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    if ping_ok.is_err() {
        return vec![(
            "E2EE session/dispatch-turn setup & ping",
            false,
            format!("{ping_ok:?}"),
        )];
    }

    // Dispatch turn with expiresAt = 0 (`E2EE_DISPATCH_NO_DEADLINE`) + `messageId = userTurnId`.
    let sid_e2ee = "6b2f6c1e-1d4a-4e0b-9a51-0c1d2e3f4a88";
    let turn_id = "0f1e2d3c-4b5a-4968-8776-655443322188";
    let input_config = json!({
        "cliType": "custom",
        "agentType": "scripted-acp",
        "agentConfigId": "cfg-g3",
        "prompt": "Hello G3 E2EE zero deadline",
        "inputBlocks": [{ "type": "text", "text": "Hello G3 E2EE zero deadline" }],
    });
    let canonical =
        canonical_intent_json(&json!({ "v": 1, "input": input_config })).expect("canon");
    let digest =
        canonical_intent_digest(&serde_json::from_str(&canonical).expect("val")).expect("digest");
    let subject = ExecutionIntentSubject {
        kind: IntentKind::MemberMessage,
        genesis,
        workspace_id: ews.clone(),
        target_machine_id: mach_id.clone(),
        scope: sid_e2ee.to_string(),
        message_id: turn_id.to_string(),
        content_digest: digest,
        ledger_position: 2,
        ledger_head: admit_hash,
    };
    let intent_b64 = subject
        .sign_record_with_device_seed(
            &owner_secrets.signature_seed,
            owner_ident.device_id,
            &profile,
        )
        .expect("sign intent")
        .encode_base64url()
        .expect("encode intent");

    let params = json!({
        "sessionId": sid_e2ee,
        "userTurnId": turn_id,
        "userId": user_id,
        "timestamp": "2026-12-17T00:00:00.000Z",
        "inputConfig": input_config,
        "e2eeIntent": intent_b64,
    });
    let zero_deadline = send_e2ee_rpc(
        h,
        &ec_req_url,
        &ec_res_url,
        &ec_token,
        &genesis,
        &resource,
        &req_key,
        &res_key,
        &owner_ident.device_id,
        owner_p384.private_scalar(),
        &ev_fields.key_bundle.signing_public_key,
        "session/dispatch-turn",
        0,
        params.clone(),
        Duration::from_secs(12),
    );
    let mut out = Vec::new();
    out.push((
        "E2EE session/dispatch-turn accepts expiresAt == 0 (E2EE_DISPATCH_NO_DEADLINE)",
        zero_deadline.as_ref().is_ok_and(|(kind, payload)| {
            *kind == 1
                && payload["type"] == "session/dispatch-turn_response"
                && payload["sessionId"] == sid_e2ee
                && payload["userTurnId"] == turn_id
        }),
        format!("{zero_deadline:?}"),
    ));

    let nonzero_deadline = send_e2ee_rpc(
        h,
        &ec_req_url,
        &ec_res_url,
        &ec_token,
        &genesis,
        &resource,
        &req_key,
        &res_key,
        &owner_ident.device_id,
        owner_p384.private_scalar(),
        &ev_fields.key_bundle.signing_public_key,
        "session/dispatch-turn",
        now_ms + 60_000,
        params,
        Duration::from_secs(4),
    );
    let stderr_snapshot = daemon_stderr.lock().expect("stderr buf").clone();
    let nonzero_rejected = (nonzero_deadline.is_err()
        && stderr_snapshot.contains("e2ee_rpc_expiry"))
        || nonzero_deadline.as_ref().is_ok_and(|(kind, payload)| {
            *kind == 2
                && payload["message"]
                    .as_str()
                    .is_some_and(|m| m.contains("e2ee_rpc_expiry"))
        });
    out.push((
        "E2EE session/dispatch-turn rejects non-zero expiresAt with e2ee_rpc_expiry",
        nonzero_rejected,
        format!(
            "outcome={nonzero_deadline:?} logged_expiry={}",
            stderr_snapshot.contains("e2ee_rpc_expiry")
        ),
    ));
    out
}

#[allow(clippy::too_many_arguments)]
fn send_e2ee_rpc(
    h: &Harness,
    req_url: &str,
    res_url: &str,
    token: &str,
    genesis: &[u8; 32],
    resource: &str,
    req_key: &[u8; 32],
    res_key: &[u8; 32],
    sender_dev: &[u8; 32],
    signer_scalar: &[u8; 48],
    machine_pk: &[u8; 97],
    method: &str,
    expires_at_ms: u64,
    params: Value,
    timeout: Duration,
) -> Result<(u8, Value), String> {
    let (signer, _) = parse_p384_signing_key(signer_scalar).map_err(|e| e.to_string())?;
    let mut req_id = [0u8; 16];
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    req_id.copy_from_slice(&nanos.to_be_bytes());
    let req_id_hex = hex::encode(req_id);

    let mut plain = Vec::new();
    plain.push(0_u8);
    plain.extend_from_slice(&req_id);
    plain.extend_from_slice(&expires_at_ms.to_be_bytes());
    let mbytes = method.as_bytes();
    plain.extend_from_slice(&(mbytes.len() as u16).to_be_bytes());
    plain.extend_from_slice(mbytes);
    let pbytes = serde_json::to_vec(&params).map_err(|e| e.to_string())?;
    plain.extend_from_slice(&(pbytes.len() as u32).to_be_bytes());
    plain.extend_from_slice(&pbytes);

    let mut nonce = [0u8; CONTENT_NONCE_BYTES];
    nonce[..16].copy_from_slice(&req_id);
    let frame = seal_content_v1_with_nonce(
        req_key,
        genesis,
        0,
        resource,
        ContentPurpose::RpcRequest,
        None,
        sender_dev,
        &signer,
        &[],
        &plain,
        &nonce,
    )
    .map_err(|e| format!("seal request: {e}"))?;

    h.rt.block_on(async {
        let head = h
            .http
            .get(format!("{res_url}?offset=now"))
            .bearer_auth(token)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let mut offset = head
            .headers()
            .get("stream-next-offset")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("0")
            .to_string();

        let post = h
            .http
            .post(req_url)
            .bearer_auth(token)
            .header("content-type", "application/json")
            .json(&json!({ "id": req_id_hex, "frame": hex::encode(&frame) }))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !post.status().is_success() {
            return Err(format!("POST {req_url} -> {}", post.status()));
        }

        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            let poll = h
                .http
                .get(format!(
                    "{res_url}?offset={}&live=long-poll",
                    url_encode(&offset)
                ))
                .bearer_auth(token)
                .timeout(Duration::from_secs(4))
                .send()
                .await;
            let Ok(resp) = poll else { continue };
            if let Some(next) = resp
                .headers()
                .get("stream-next-offset")
                .and_then(|v| v.to_str().ok())
            {
                offset = next.to_string();
            }
            let txt = resp.text().await.unwrap_or_default();
            for line in txt.lines().filter(|l| !l.trim().is_empty()) {
                let parsed: Value = serde_json::from_str(line).unwrap_or(Value::Null);
                let arr = match parsed {
                    Value::Array(a) => a,
                    other => vec![other],
                };
                for item in arr {
                    if item["id"] != req_id_hex {
                        continue;
                    }
                    let rframe = hex::decode(item["frame"].as_str().ok_or("missing frame")?)
                        .map_err(|e| e.to_string())?;
                    let (res_plain, _) = open_content_v1(
                        &rframe,
                        genesis,
                        resource,
                        ContentPurpose::RpcResponse,
                        None,
                        &[],
                        |ep, _dev| {
                            if ep == 0 {
                                Ok(*machine_pk)
                            } else {
                                Err(ContentError {
                                    kind: ContentErrorKind::CryptoAuthFailed,
                                    message: "bad epoch".into(),
                                })
                            }
                        },
                        |_| Ok((*res_key).into()),
                    )
                    .map_err(|e| format!("open response: {e}"))?;
                    let kind = res_plain[49];
                    let payload: Value =
                        serde_json::from_slice(&res_plain[58..]).map_err(|e| e.to_string())?;
                    return Ok((kind, payload));
                }
            }
        }
        Err(format!("e2ee rpc_timeout for {method}"))
    })
}
