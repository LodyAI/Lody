//! Tier-2 Today rich-node journey against the authoritative self-host backend
//! (`apps/cli-rs/parity-e2e/mobile-selfhost-server.mts`), covering what
//! `.agents/docs/today-rich-nodes.md` promises the native clients:
//!
//! - The real `lody` daemon writes code, table and image nodes through its MCP; the
//!   mobile client renders `kind`, `lang`, the structured `table` and `image` with a
//!   ThumbHash, and `today_resolve_image` downloads the cloud original.
//! - A cross-day move on the phone leaves a redirect the daemon follows.
//! - In an encrypted workspace, chunks sealed by another device of the account are
//!   decrypted by `today_resolve_image`; a locked workspace fails closed, and chunk
//!   routes accept only the workspace attachment grant.
//! - Plaintext uploads are first-write-wins, so no member can replace an image.
//!
//! `selfhost_e2e_today_rich` owns the server and re-runs the ignored journey with
//! `SSL_CERT_FILE` set to the server's dev CA, like `selfhost_e2e`.
#![cfg(unix)]
#![allow(clippy::disallowed_methods)]

use base64::{Engine as _, engine::general_purpose::STANDARD};
use lody_core::today::seal_today_asset;
use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientError, MobileClientEvent, MobileEventListener,
    MobileKekCustodyBridge, MobileLodyClient, MobileProductionConfig, MobileTodayCommand,
    MobileTodayPasteKind, MobileTodayRow, open_mobile_lody_client_production,
    open_mobile_lody_client_with_ca, today_rich::MobileTodayNodeKind,
};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const READY_ENV: &str = "LODY_SELFHOST_TODAY_RICH_READY";
const JOURNEY: &str = "selfhost_today_rich_journey";
const WAIT: Duration = Duration::from_secs(30);
/// The daemon session whose agent makes the Today MCP calls.
const AGENT_SESSION: &str = "6a1f0c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";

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
                "selfhost_e2e_today_rich needs {}: {hint}",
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
            .arg(root.join("apps/cli-rs/target/selfhost-today-certs"))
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
fn selfhost_e2e_today_rich() {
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
    assert!(status.success(), "{JOURNEY} failed: {status}");
}

#[derive(Default)]
struct Events {
    seq: Mutex<u64>,
    changed: Condvar,
    log: Mutex<Vec<String>>,
}

impl Events {
    /// Re-probes real state on every client event, bounded by [`WAIT`].
    fn wait_for<T>(&self, what: &str, mut probe: impl FnMut() -> Option<T>) -> T {
        let deadline = Instant::now() + WAIT;
        loop {
            let seen = *self.seq.lock().expect("events");
            if let Some(found) = probe() {
                return found;
            }
            let left = deadline.saturating_duration_since(Instant::now());
            assert!(!left.is_zero(), "timed out waiting for {what}");
            // Remote Today writes arrive without a client event; re-probe at least every 200 ms.
            let guard = self.seq.lock().expect("events");
            drop(self.changed.wait_timeout_while(
                guard,
                left.min(Duration::from_millis(200)),
                |s| *s == seen,
            ));
        }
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

    fn user(&self) -> String {
        self.ready["testAccount"]["userId"]
            .as_str()
            .expect("uid")
            .into()
    }

    fn send(&self, req: reqwest::RequestBuilder) -> (u16, Vec<u8>) {
        self.rt.block_on(async {
            let resp = req.send().await.expect("http");
            let status = resp.status().as_u16();
            (status, resp.bytes().await.expect("body").to_vec())
        })
    }

    fn open(&self, events: &Arc<Events>) -> Arc<MobileLodyClient> {
        let config = MobileProductionConfig {
            server_id: String::new(),
            base_data_dir: self
                .data
                .path()
                .join("phone")
                .to_string_lossy()
                .into_owned(),
            initial_workspace_id: None,
            read_only_offline: false,
            instance_id: self.instance_id.clone(),
            control_api_url: self.url("convexUrl"),
            auth_issuer_url: self.url("siteUrl"),
            streams_sync_url: Some(self.url("workerUrl")),
            user_id: Some(self.user()),
        };
        let client = if cfg!(target_vendor = "apple") {
            open_mobile_lody_client_with_ca(config, Some(self.url("caCertPath").into()))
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

    /// One `lody_today*` MCP call on the self-host daemon through its local control socket.
    fn daemon_mcp(&self, tool: &str, action: &str, args: Value) -> Value {
        let control = &self.ready["daemonControl"];
        let body = json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": { "name": tool, "arguments": { "action": action, "arguments": args } },
        })
        .to_string();
        let workdir = STANDARD
            .encode(control["workdir"].as_str().expect("workdir"))
            .replace('+', "-")
            .replace('/', "_")
            .replace('=', "");
        let request = format!(
            "POST /mcp-control HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\
             content-type: application/json\r\ncontent-length: {}\r\n\
             x-lody-local-token: {}\r\nx-lody-local-control: 1\r\n\
             x-lody-mcp-session-id: {AGENT_SESSION}\r\n\
             x-lody-mcp-workspace-id: {}\r\nx-lody-mcp-machine-id: {}\r\n\
             x-lody-mcp-workdir-b64: {workdir}\r\n\r\n{body}",
            body.len(),
            control["token"].as_str().expect("token"),
            self.url("workspaceId"),
            self.url("machineId"),
        );
        let mut stream = UnixStream::connect(control["controlSocketPath"].as_str().expect("sock"))
            .expect("connect daemon control socket");
        stream.set_read_timeout(Some(WAIT)).expect("timeout");
        stream.write_all(request.as_bytes()).expect("send");
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).expect("read reply");
        let raw = String::from_utf8(raw).expect("utf8 reply");
        let (head, payload) = raw.split_once("\r\n\r\n").expect("http reply");
        assert!(head.starts_with("HTTP/1.1 200"), "{head}\n{payload}");
        let rpc: Value = serde_json::from_str(payload).expect("rpc json");
        serde_json::from_str(rpc["result"]["content"][0]["text"].as_str().expect("text"))
            .expect("tool reply json")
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

fn attach(client: &MobileLodyClient, events: &Events, ws: &str, generation: u64) {
    let from = events.len();
    call(
        client,
        "hello",
        json!({ "protocol": 1, "generation": generation, "workspaceId": ws }),
    );
    call(client, "requestCatalog", json!({ "workspaceId": ws }));
    events.wait_for("workspace catalog", || {
        let log = events.log.lock().expect("log");
        log.iter()
            .skip(from)
            .any(|e| e.contains("catalogDelta") && e.contains(ws))
            .then_some(())
    });
}

/// Re-opens `date` so the page pulls remote writes, until `probe` accepts its rows.
fn wait_rows<T>(
    client: &MobileLodyClient,
    events: &Events,
    (ws, user, date): (&str, &str, &str),
    what: &str,
    probe: impl Fn(&[MobileTodayRow]) -> Option<T>,
) -> T {
    events.wait_for(what, || {
        drop(client.today_close_page(ws.into(), user.into(), date.into()));
        let page = client
            .today_open_page(ws.into(), user.into(), date.into(), None)
            .expect("open Today page");
        probe(&page.visible)
    })
}

/// A noisy PNG large enough that its ThumbHash and dimensions are meaningful.
fn png(width: u32, height: u32, seed: u32) -> Vec<u8> {
    let pixels = image::RgbaImage::from_fn(width, height, |x, y| {
        let v = x.wrapping_mul(7919) ^ y.wrapping_mul(104_729) ^ seed;
        image::Rgba([v as u8, (v >> 8) as u8, (x * 255 / width) as u8, 255])
    });
    let mut out = std::io::Cursor::new(Vec::new());
    pixels
        .write_to(&mut out, image::ImageFormat::Png)
        .expect("encode png");
    out.into_inner()
}

fn thumbhash_of(bytes: &[u8]) -> String {
    let img = image::load_from_memory(bytes).expect("decode").to_rgba8();
    let small = image::imageops::thumbnail(&img, 64, 32);
    STANDARD.encode(thumbhash::rgba_to_thumb_hash(
        small.width() as usize,
        small.height() as usize,
        small.as_raw(),
    ))
}

/// `ta_` + 26 Crockford base32 characters, unique per call in this process.
fn asset_id(n: u32) -> String {
    const ALPHABET: &[u8] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let mut seed = u64::from(std::process::id()) << 20 | u64::from(n);
    let tail: String = (0..26)
        .map(|_| {
            let c = ALPHABET[(seed % 32) as usize] as char;
            seed = seed / 32 + 0x9E37_79B9;
            c
        })
        .collect();
    format!("ta_{tail}")
}

fn multipart(asset: &str, mime: &str, file_name: &str, bytes: &[u8]) -> (String, Vec<u8>) {
    let boundary = format!("lody-selfhost-{}", std::process::id());
    let mut body = format!(
        "--{boundary}\r\ncontent-disposition: form-data; name=\"assetId\"\r\n\r\n{asset}\r\n\
         --{boundary}\r\ncontent-disposition: form-data; name=\"file\"; filename=\"{file_name}\"\r\n\
         content-type: {mime}\r\n\r\n"
    )
    .into_bytes();
    body.extend_from_slice(bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    (format!("multipart/form-data; boundary={boundary}"), body)
}

#[test]
#[ignore = "driven by selfhost_e2e_today_rich, which owns the server and the CA trust"]
fn selfhost_today_rich_journey() {
    let ready_path = std::env::var_os(READY_ENV).expect("run via selfhost_e2e_today_rich");
    let ready: Value =
        serde_json::from_slice(&std::fs::read(ready_path).expect("ready")).expect("ready json");
    let ca = std::fs::read(ready["caCertPath"].as_str().expect("ca")).expect("ca pem");
    let http = reqwest::Client::builder()
        .add_root_certificate(reqwest::Certificate::from_pem(&ca).expect("ca cert"))
        .build()
        .expect("http client");
    let mut env = Env {
        ready,
        token: String::new(),
        instance_id: String::new(),
        http,
        rt: tokio::runtime::Runtime::new().expect("tokio"),
        data: tempfile::tempdir().expect("data dir"),
    };
    let (site, api) = (env.url("siteUrl"), env.url("convexUrl"));
    let (_, wk) = env.send(
        env.http
            .get(format!("{site}/.well-known/lody-configuration")),
    );
    let wk: Value = serde_json::from_slice(&wk).expect("configuration");
    env.instance_id = wk["instanceId"].as_str().expect("instanceId").into();
    let creds = json!({ "email": env.ready["testAccount"]["email"], "password": env.ready["testAccount"]["password"] });
    let (status, signed_in) = env.send(
        env.http
            .post(format!("{site}/api/auth/sign-in/email"))
            .json(&creds),
    );
    assert_eq!(status, 200);
    let signed_in: Value = serde_json::from_slice(&signed_in).expect("sign-in");
    env.token = signed_in["token"].as_str().expect("token").into();
    let user = env.user();
    let ws = env.url("workspaceId");

    let events = Arc::new(Events::default());
    let client = env.open(&events);
    client
        .verify_plaintext_workspace(ws.clone())
        .expect("pin plaintext");
    client.set_active(true).expect("active");
    attach(&client, &events, &ws, 1);
    let machine = env.url("machineId");
    events.wait_for("daemon project in catalog", || {
        let log = events.log.lock().expect("log");
        log.iter()
            .any(|e| e.contains("catalogDelta") && e.contains("projects") && e.contains(&machine))
            .then_some(())
    });
    // Agent MCP calls are scoped to a session this daemon owns.
    let created = call(
        &client,
        "createSession",
        json!({
            "workspaceId": ws, "sessionId": AGENT_SESSION, "machineId": machine,
            "agentConfigId": env.url("agentConfigId"), "title": "Today rich nodes",
            "prompt": "Write today's notes", "billingEntitlement": null,
        }),
    );
    assert_eq!(created["state"], "created", "{created}");
    call(
        &client,
        "openSession",
        json!({ "sessionId": AGENT_SESSION }),
    );
    events.wait_for("the daemon owns the agent session", || {
        let reply = env.daemon_mcp("lody_today", "list", json!({}));
        (reply["ok"] == true).then_some(())
    });

    // 1. The daemon writes a code block, a Markdown table with one cell edit, and an image.
    let date = "2026-12-15";
    let code = env.daemon_mcp(
        "lody_today_edit",
        "add",
        json!({ "date": date, "text": "const a = 1;", "kind": "code", "lang": "ts" }),
    );
    assert_eq!(code["ok"], true, "{code}");
    let code_id = code["createdIds"][0].as_str().expect("code id").to_string();
    let table = env.daemon_mcp(
        "lody_today_edit",
        "add",
        json!({ "date": date, "text": "| a | b |\n| --- | --- |\n| 1 | 2 |", "markdown": true }),
    );
    let table_link = table["createdLinks"][0]
        .as_str()
        .expect("table")
        .to_string();
    let cell = env.daemon_mcp(
        "lody_today_edit",
        "cell",
        json!({ "target": table_link, "row": 1, "col": 1, "text": "two" }),
    );
    assert_eq!(cell["ok"], true, "{cell}");
    let pic = env.daemon_mcp(
        "lody_today_edit",
        "add",
        json!({ "date": date, "text": "diagram" }),
    );
    let pic_link = pic["createdLinks"][0].as_str().expect("pic").to_string();
    let pic_id = pic["createdIds"][0].as_str().expect("pic id").to_string();
    let file = env.data.path().join("diagram.png");
    std::fs::write(&file, png(96, 48, 1)).expect("write png");
    let uploaded = env.daemon_mcp(
        "lody_today_edit",
        "uploadImage",
        json!({ "target": pic_link, "path": file, "alt": "diagram" }),
    );
    assert_eq!(uploaded["ok"], true, "{uploaded}");
    let original = env.daemon_mcp("lody_today", "getImage", json!({ "target": pic_link }));
    let original =
        std::fs::read(original["path"].as_str().expect("getImage path")).expect("original");

    // 2. The phone renders every rich field written by the daemon.
    let page = (ws.as_str(), user.as_str(), date);
    let rows = wait_rows(&client, &events, page, "rich rows on the phone", |rows| {
        let complete = rows.len() >= 3
            && rows.iter().any(|r| r.image.is_some())
            && rows
                .iter()
                .any(|r| r.table.as_ref().is_some_and(|t| t.rows == [["1", "two"]]));
        complete.then(|| rows.to_vec())
    });
    let code_row = rows.iter().find(|r| r.id == code_id).expect("code row");
    assert_eq!(code_row.kind, MobileTodayNodeKind::Code);
    assert_eq!(code_row.lang.as_deref(), Some("ts"));
    let table_row = rows
        .iter()
        .find(|r| r.kind == MobileTodayNodeKind::Table)
        .expect("table row");
    let grid = table_row.table.as_ref().expect("structured table");
    assert_eq!(grid.header, ["a", "b"]);
    let image = rows
        .iter()
        .find(|r| r.id == pic_id)
        .and_then(|r| r.image.clone())
        .expect("image row");
    assert!(image.thumbhash.is_some(), "uploads carry a ThumbHash");
    assert_eq!(
        (image.width, image.height, image.encrypted),
        (96, 48, false)
    );

    // 3. The phone downloads the cloud original from the today-assets route.
    let resolved = client
        .today_resolve_image(ws.clone(), user.clone(), date.into(), pic_id.clone())
        .expect("resolve cloud image");
    assert_eq!(std::fs::read(&resolved).expect("cached image"), original);

    // 4. First write wins: a second upload under the same asset id keeps the original.
    let (content_type, body) = multipart(&image.asset_id, "image/png", "x.png", &png(8, 8, 9));
    let (status, _) = env.send(
        env.http
            .post(format!("{api}/api/workspaces/{ws}/today-assets/upload"))
            .bearer_auth(&env.token)
            .header("content-type", content_type)
            .body(body),
    );
    assert_eq!(status, 200, "a repeat upload is acknowledged, not stored");
    let (status, served) = env.send(
        env.http
            .get(format!(
                "{api}/api/workspaces/{ws}/today-assets/{}",
                image.asset_id
            ))
            .bearer_auth(&env.token),
    );
    assert_eq!((status, served), (200, original.clone()));
    let (content_type, body) = multipart(
        &asset_id(1),
        "image/png",
        "big.png",
        &[&original[..8], &vec![0; 10 * 1024 * 1024 + 1][..]].concat(),
    );
    let (status, _) = env.send(
        env.http
            .post(format!("{api}/api/workspaces/{ws}/today-assets/upload"))
            .bearer_auth(&env.token)
            .header("content-type", content_type)
            .body(body),
    );
    assert_eq!(status, 413, "images above 10 MB are refused");

    // 5. A cross-day move on the phone leaves a redirect that the daemon follows.
    client
        .today_open_page(ws.clone(), user.clone(), "2026-12-16".into(), None)
        .expect("open the target day");
    let moved = client
        .today_command(
            ws.clone(),
            user.clone(),
            date.into(),
            MobileTodayCommand::MoveAcross {
                ids: vec![code_id.clone()],
                target_date: "2026-12-16".into(),
                parent_id: None,
                index: None,
                within: None,
            },
        )
        .expect("move across days");
    assert!(moved.changed);
    let followed = events.wait_for("daemon follows the redirect", || {
        let reply = env.daemon_mcp(
            "lody_today_edit",
            "edit",
            json!({ "ref": code_id, "date": date, "text": "const a = 2;" }),
        );
        (reply["ok"] == true).then_some(reply)
    });
    assert_eq!(followed["moved"], true, "{followed}");
    assert!(
        followed["node"]["link"]
            .as_str()
            .is_some_and(|l| l.contains("/2026-12-16?")),
        "{followed}"
    );

    // 6. Encrypted workspace: another device seals an image into chunks with the grant.
    let created = call(
        &client,
        "e2eeCreateWorkspace",
        json!({ "name": "Today vault" }),
    );
    let ews = created["workspaceId"]
        .as_str()
        .expect("e2ee workspace")
        .to_string();
    command(
        &client,
        json!({"domain": "e2ee", "action": "sync_ledger", "workspace_id": ews}),
    );
    attach(&client, &events, &ews, 2);
    let grant = client
        .e2ee_attachment_token(ews.clone())
        .expect("attachment grant");
    let put_sealed = |asset: &str, bytes: &[u8]| -> String {
        let sealed = seal_today_asset(&ews, asset, "image/png", bytes).expect("seal");
        for (n, chunk) in sealed.chunks.iter().enumerate() {
            let url = format!("{api}/api/workspaces/{ews}/today-assets/{asset}/chunks/{n}");
            let (status, _) = env.send(
                env.http
                    .put(&url)
                    .bearer_auth(&env.token)
                    .body(chunk.clone()),
            );
            assert_eq!(status, 401, "chunk routes refuse the session bearer");
            let (status, _) = env.send(env.http.put(&url).bearer_auth(&grant).body(chunk.clone()));
            assert_eq!(status, 201, "chunk upload with the attachment grant");
        }
        sealed.encryption
    };
    let secret = png(64, 64, 2);
    let (vault_asset, locked_asset) = (asset_id(2), asset_id(3));
    let encryption = put_sealed(&vault_asset, &secret);
    let locked_encryption = put_sealed(&locked_asset, &png(32, 32, 3));
    let (status, _) = env.send(
        env.http
            .get(format!(
                "{api}/api/workspaces/{ws}/today-assets/{vault_asset}/chunks/0"
            ))
            .bearer_auth(&grant),
    );
    assert_eq!(status, 403, "a grant opens only its own workspace's chunks");

    let edate = "2026-12-17";
    client
        .today_open_page(ews.clone(), user.clone(), edate.into(), None)
        .expect("open encrypted Today");
    let fragment = |text: &str, asset: &str, bytes: &[u8], side: u64, encryption: &str| {
        json!({ "text": text, "image": {
            "assetId": asset, "transport": "cloud", "mime": "image/png",
            "bytes": bytes.len(), "width": side, "height": side,
            "encryption": encryption, "thumbhash": thumbhash_of(bytes),
        }, "children": [] })
    };
    let pasted = client
        .today_command(
            ews.clone(),
            user.clone(),
            edate.into(),
            MobileTodayCommand::PasteFragments {
                position_kind: MobileTodayPasteKind::PageEnd,
                node_id: None,
                offset: None,
                fragments_json: json!([
                    fragment("vault image", &vault_asset, &secret, 64, &encryption),
                    fragment(
                        "locked image",
                        &locked_asset,
                        &png(32, 32, 3),
                        32,
                        &locked_encryption
                    ),
                ])
                .to_string(),
            },
        )
        .expect("paste encrypted image refs");
    let node_of = |text: &str| {
        pasted
            .page
            .visible
            .iter()
            .find(|r| r.text == text)
            .expect("pasted row")
            .clone()
    };
    let (vault_row, locked_row) = (node_of("vault image"), node_of("locked image"));
    assert!(vault_row.image.as_ref().is_some_and(|i| i.encrypted));

    // 7. The phone decrypts through the chunk routes; locked, it fails closed.
    let decrypted = client
        .today_resolve_image(ews.clone(), user.clone(), edate.into(), vault_row.id)
        .expect("resolve encrypted image");
    assert_eq!(std::fs::read(&decrypted).expect("decrypted image"), secret);
    command(
        &client,
        json!({"domain": "e2ee", "action": "lock", "workspace_id": ews}),
    );
    let refused =
        client.today_resolve_image(ews.clone(), user.clone(), edate.into(), locked_row.id);
    assert!(refused.is_err(), "a locked workspace must not fetch images");
    let cache = env
        .data
        .path()
        .join("phone/today-assets")
        .join(&ews)
        .join(&locked_asset);
    assert!(!cache.exists(), "nothing is cached while locked");

    client.stop().expect("stop");
}
