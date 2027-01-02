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

use base64::{Engine as _, engine::general_purpose::STANDARD};
use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientError, MobileClientEvent, MobileEventListener,
    MobileKekCustodyBridge, MobileLodyClient, MobileNextError, MobileNextHistoryPage,
    MobileNextInputOutcome, MobileNextInputState, MobileNextInputTarget, MobileNextSession,
    MobileProductionConfig, MobileTodayCommand, MobileTodaySyncState, open_encrypted_attachment,
    open_mobile_lody_client_production, open_mobile_lody_client_with_ca, seal_encrypted_attachment,
};
use lody_ports::{MachineId, PortErrorKind, WorkspaceId};
use loro_e2ee::loro_e2ee_core::{
    DeviceId, ProtocolProfile,
    protocol::{
        ledger::{
            DeviceKind, LedgerTip, LedgerView, Operation, RecordBody, decode_record,
            hash_record_bytes,
        },
        vault::{encode_recovery_file, open_recovery_file},
    },
};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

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
            .env("LODY_SELFHOST_NATIVE_READS", "1")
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

fn input_target(page: &MobileNextHistoryPage) -> MobileNextInputTarget {
    MobileNextInputTarget {
        session_id: page.session_id.clone(),
        history_id: page.history_id,
        epoch: page.epoch,
        source_revision: page.source_revision,
        revision: page.page.revision,
    }
}

// Only the displayed tail and its controls can be refreshed on a changing
// observation. Never retry a write or send a cancellation to a newer turn.
fn observe_input(
    events: &Events,
    scene: &MobileNextSession,
    session: &str,
    count: usize,
    running: bool,
) -> (MobileNextHistoryPage, MobileNextInputState) {
    events.wait_for("Next history and matching input state", || {
        let read = || -> Result<_, MobileNextError> {
            let ticket = scene.read_history(session.to_owned(), None, 10)?;
            let page = scene.take_history(ticket)?;
            let state = scene.input_state(input_target(&page))?;
            Ok((page, state))
        };
        match read() {
            Ok((page, state)) => {
                assert!(page.page.items.len() <= count, "duplicate input in history");
                let available = if running {
                    state.stop_id.is_some() && state.input_id.is_none()
                } else {
                    state.input_id.is_some()
                        && state.stop_id.is_none()
                        && page.page.items.len() == count
                };
                available.then_some((page, state))
            }
            Err(MobileNextError::Stale) => None,
            Err(error) => panic!("Next input state unavailable: {error:?}"),
        }
    })
}

fn check_next_input(
    events: &Events,
    scene: &MobileNextSession,
    peer: &MobileNextSession,
    session: &str,
    nonce: &str,
) {
    use MobileNextInputOutcome::{Accepted, Acknowledged, Unknown};
    let (first, initial) = observe_input(events, scene, session, 2, false);
    let target = input_target(&first);
    let id = initial.input_id.unwrap();
    let listed = peer.read_directory(None, 40).unwrap();
    peer.take_directory(listed).unwrap();
    let ticket = peer.read_history(session.to_owned(), None, 10).unwrap();
    assert_eq!(
        peer.input_state(target.clone()),
        Err(MobileNextError::Stale)
    );
    let other = input_target(&peer.take_history(ticket).unwrap());
    assert_ne!(
        peer.input_state(other.clone()).unwrap().input_id.as_ref(),
        Some(&id)
    );
    assert_eq!(
        peer.submit_input(other, id.clone(), "wrong window".into()),
        Err(MobileNextError::Stale)
    );
    let mut forged = target.clone();
    forged.revision += 1;
    assert_eq!(scene.input_state(forged), Err(MobileNextError::Stale));
    let mut foreign = target.clone();
    foreign.session_id = "00000000-0000-4000-8000-000000000000".to_owned();
    assert_eq!(
        scene.submit_input(foreign, id.clone(), "wrong session".into()),
        Err(MobileNextError::Stale)
    );
    assert_eq!(
        scene.submit_input(target.clone(), id.clone(), " ".into()),
        Err(MobileNextError::InvalidRequest)
    );
    let reply = format!("answer-{nonce}");
    let text = format!("question-{nonce} [SCRIPTED:REPLY:{reply}]");
    let from = events.len();
    assert!(matches!(
        scene
            .submit_input(target.clone(), id.clone(), text.clone())
            .unwrap(),
        Accepted | Unknown
    ));
    assert_eq!(
        scene.submit_input(target.clone(), id.clone(), text.clone()),
        Err(MobileNextError::Stale)
    );
    events.wait_event("assistant after Next send", from, |e| {
        e.contains(&reply) && e.contains("assistant")
    });
    // Prove the original operation without the response or previous read handle.
    scene.close_history();
    assert_eq!(scene.input_state(target), Err(MobileNextError::Stale));
    let (next, fresh) = observe_input(events, scene, session, 4, false);
    let view = input_target(&next);
    let (other, _) = observe_input(events, peer, session, 4, false);
    assert_eq!(
        peer.input_receipt(input_target(&other), id.clone()),
        Err(MobileNextError::Stale)
    );
    peer.release();
    assert_eq!(
        scene.input_receipt(view.clone(), id.clone()).unwrap(),
        Accepted
    );
    assert_eq!(next.page.items[2].id, id);
    assert_eq!(next.page.items[2].body, text);
    assert_eq!(next.page.items[3].body, reply);
    assert_eq!(
        scene.submit_input(view.clone(), id.clone(), "replay".into()),
        Err(MobileNextError::Stale)
    );

    let dir = tempfile::tempdir().unwrap();
    let hold = format!("interrupt-{nonce} [SCRIPTED:HOLD:{}]", dir.path().display());
    let second = fresh.input_id.unwrap();
    assert_ne!(second, id);
    let from = events.len();
    assert!(matches!(
        scene
            .submit_input(view, second.clone(), hold.clone())
            .unwrap(),
        Accepted | Unknown
    ));
    events.wait_for("scripted agent entered held turn", || {
        dir.path().join("entered").exists().then_some(())
    });
    let (live, active) = observe_input(events, scene, session, 6, true);
    let running = input_target(&live);
    let stop = active.stop_id.unwrap();
    assert_eq!(
        scene.stop_turn(running.clone(), id.clone()),
        Err(MobileNextError::Stale)
    );
    assert_eq!(
        scene.stop_turn(running.clone(), stop.clone()).unwrap(),
        Acknowledged
    );
    assert_eq!(scene.stop_turn(running, stop), Err(MobileNextError::Stale));
    events.wait_event("interrupted assistant", from, |e| {
        e.contains("Hold started.")
    });
    let (last, _) = observe_input(events, scene, session, 6, false);
    assert_eq!(
        scene
            .input_receipt(input_target(&last), second.clone())
            .unwrap(),
        Accepted
    );
    assert_eq!(
        scene.input_receipt(input_target(&last), id).unwrap(),
        Accepted
    );
    assert_eq!(last.page.items[4].id, second);
    assert_eq!(last.page.items[4].body, hold);
    assert_eq!(last.page.items[5].body, "Hold started.");
    assert!(!dir.path().join("release").exists());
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

    fn config(&self, dir: &Path, read_only_offline: bool) -> MobileProductionConfig {
        MobileProductionConfig {
            server_id: String::new(),
            base_data_dir: dir.to_string_lossy().into_owned(),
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

    fn open(
        &self,
        dir: &Path,
        events: &Arc<Events>,
        read_only_offline: bool,
    ) -> Arc<MobileLodyClient> {
        let config = self.config(dir, read_only_offline);
        let client = if cfg!(target_vendor = "apple") && !read_only_offline {
            // Apple's platform verifier ignores SSL_CERT_FILE for auth, control and RPC.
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

    // Read original records independently of the runtime's projection and verify the
    // signature chain. This also catches a backend that acknowledged an uncommitted append.
    fn ledger(&self, ws: &str) -> (LedgerView, RecordBody) {
        let (_, jwt) = self.send(
            self.http
                .get(format!("{}/api/auth/convex/token", self.url("siteUrl")))
                .bearer_auth(&self.token),
        );
        let (_, reply) = self.send(self.http.post(format!("{}/api/action", self.url("convexUrl")))
            .bearer_auth(jwt["token"].as_str().expect("Convex JWT"))
            .json(&json!({"path":"e2eeWorkspaces:history", "format":"json","args":{"workspaceId": ws,"fromIndex":0}})));
        let page = &reply["value"];
        assert_eq!(page["workspaceId"], ws);
        assert!(page["nextCursor"].is_null());
        let records: Vec<_> = page["recordsHex"]
            .as_array()
            .expect("ledger")
            .iter()
            .map(|r| loro_e2ee::from_hex(r.as_str().expect("hex")).expect("record"))
            .collect();
        let slices: Vec<_> = records.iter().map(Vec::as_slice).collect();
        let profile = &ProtocolProfile::LODY_V1;
        let tip = LedgerTip {
            head: loro_e2ee::from_hex_exact(page["checkpoint"]["headHash"].as_str().expect("head"))
                .expect("head hash"),
            length: page["checkpoint"]["length"].as_u64().expect("length"),
        };
        let view = LedgerView::verify_ledger(
            hash_record_bytes(slices[0], profile).expect("genesis"),
            &slices,
            tip,
            profile,
        )
        .expect("verified live ledger");
        (
            view,
            decode_record(slices.last().expect("tip"), profile)
                .expect("tip record")
                .body,
        )
    }

    fn admission(&self, ws: &str, expected: DeviceKind, author: DeviceId) -> DeviceId {
        let (view, last) = self.ledger(ws);
        let RecordBody::Ordinary {
            signer,
            operation: Operation::AdmitDevice {
                kind, key_bundle, ..
            },
            ..
        } = last
        else {
            panic!("expected device admission at live ledger head")
        };
        let device = key_bundle.device_id(&ProtocolProfile::LODY_V1);
        assert_eq!(kind, expected);
        assert_eq!(signer, author);
        assert_ne!(device, author);
        assert_eq!(view.inspect_state().devices[&device].kind, expected);
        device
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

#[path = "../../engine/tests/support/legacy_namespace.rs"]
mod legacy_namespace;

fn seal_mobile_fixture(env: &Env, ws: &str) {
    use lody_mobile_uniffi::callbacks::MobileLoroKekCustody;
    use loro_e2ee::loro_e2ee_core::{kdf::hkdf_sha256, protocol::epoch::custody::NodeDeviceKind};
    use loro_e2ee::{CustodyContainer, CustodyScope, KekCustody, custody_kek_aad};

    let db = rusqlite::Connection::open_with_flags(
        env.data_dir().join("e2ee.sqlite3"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .unwrap();
    let (server_id, group_id, blob): (String, [u8; 32], Vec<u8>) = db
        .query_row(
            "SELECT server_id, group_id, custody_blob FROM e2ee_group_state",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    let scope = CustodyScope {
        server_id,
        group_id,
    };
    let container = CustodyContainer::decode(&blob).unwrap();
    let aad = custody_kek_aad(&scope, &container.device_id).unwrap();
    let custody = MobileLoroKekCustody::new(Arc::new(Keychain), ws, "lody-host-kek");
    let dek = env
        .rt
        .block_on(custody.unwrap_kek(&container.key_id, &aad, &container.wrapped_dek))
        .unwrap();
    let (secrets, identity) = loro_e2ee::custody::open_device_secrets(
        &dek,
        &scope.group_id,
        NodeDeviceKind::Personal,
        &ProtocolProfile::LODY_V1,
        &container.encrypted_device_blob,
    )
    .unwrap();
    let mut info = format!("lody/namespace-at-rest-key/v1\0{}\0", scope.server_id).into_bytes();
    info.extend_from_slice(&identity.device_id);
    let key = loro_repo_engine::AtRestKey::from_zeroizing(
        hkdf_sha256::<32>(&secrets.encryption_seed, Some(&scope.group_id), &info).unwrap(),
    );
    legacy_namespace::seal_legacy(&env.data_dir().join("repo"), ws, key);
}

// Re-encrypt the active package with Electron's opaque source label. Keep the original
// service locator, recovery identity, ledger anchor, password slots and file wrap.
fn publish_desktop_package(env: &Env, file: &[u8], site: &str, vault_id: &str) {
    use loro_e2ee::dto::RecoveryVaultCiphertextDto as Dto;
    use loro_e2ee::loro_e2ee_core::protocol::vault::{RecoveryVault, seal_index_with_rng};

    let (_, jwt) = env.send(
        env.http
            .get(format!("{site}/api/auth/convex/token"))
            .bearer_auth(&env.token),
    );
    let rpc = |kind: &str, method: &str, args: Value| {
        let (status, mut reply) = env.send(env.http.post(format!("{}/api/{kind}", env.url("convexUrl")))
            .bearer_auth(jwt["token"].as_str().unwrap())
            .json(&json!({"path": format!("e2eeRecoveryVault:{method}"), "format": "json", "args": args})));
        assert_eq!(status, 200, "{method}");
        assert_eq!(reply["status"], "success", "{method}");
        reply["value"].take()
    };
    let read = |method, args| {
        serde_json::from_value::<Dto>(rpc("query", method, args))
            .unwrap()
            .to_core()
            .unwrap()
    };
    let entry = |id: &str| read("readEntry", json!({"vaultId":vault_id, "entryId":id}));
    let current = read("readIndex", json!({"vaultId":vault_id}));
    let vault =
        RecoveryVault::open_with_file(file, site, &entry(vault_id), Some(&current), None).unwrap();
    let mut index = vault.index().clone();
    let active = index.entries.iter_mut().find(|r| !r.retired).unwrap();
    let mut package = vault
        .open_workspace_entry(active, &entry(&active.entry_id))
        .unwrap();
    package.trust.source = "desktop verified ledger".into();
    let mut rng = loro_e2ee::OsCryptoRng;
    let (ciphertext, reference) = vault
        .seal_workspace_entry(&hex::encode([0x42; 32]), &package, &mut rng)
        .unwrap();
    *active = reference;
    assert_eq!(
        rpc(
            "mutation",
            "putImmutable",
            json!({
                "vaultId":vault_id, "entry":Dto::from_core(&ciphertext),
            })
        )["ok"],
        true
    );
    let pin = vault.pin().unwrap();
    let next =
        seal_index_with_rng(vault.master_key(), vault_id, Some(pin), &index, &mut rng).unwrap();
    assert_eq!(
        rpc(
            "mutation",
            "compareAndSwapIndex",
            json!({
                "vaultId":vault_id, "expected":{"revision":pin.revision, "digest":pin.digest},
                "next":Dto::from_core(&next), "referencedEntryIds":index.referenced_entry_ids(),
            })
        )["outcome"],
        "Committed"
    );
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
    let restored_secret = format!("restored-secret-{}", std::process::id());
    let password = Zeroizing::new(format!("selfhost-vault-password-{}", std::process::id()));
    for (label, text) in [
        ("e2ee-today", &today),
        ("e2ee-chat", &chat),
        ("restored-secret", &restored_secret),
        ("password", &*password),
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
    let client = env.open(&env.data_dir(), &events, false);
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
            "projectId":format!("{machine}:local:{}",env.url("localProjectId")), "useWorktree":false,
            "prompt": format!("Mobile selfhost turn [{nonce}]"), "billingEntitlement": null,
        }),
    );
    assert_eq!(created["state"], "created", "{created}");
    let from = events.len();
    call(&client, "openSession", json!({ "sessionId": sid }));
    events.wait_event("scripted-acp reply echoing the nonce", from, |e| {
        e.contains(&format!("Echo: Mobile selfhost turn [{nonce}]")) && e.contains("assistant")
    });

    // The native scene adapter shares this exact runtime, host login and
    // machine-visibility authority. Only a worker ticket crosses dispatchers.
    {
        use lody_mobile_uniffi::MobileNextDetail;
        // Keep the original document-backed session for the offline restart
        // below. Next pages are Roost projections, so ask the same daemon for a
        // separate session using its advertised history capability.
        let legacy = sid;
        let sid = "9cc187f0-3d7f-4bbb-841d-1d69c44ab48c";
        let nonce = format!("next-{nonce}");
        let created = call(
            &client,
            "createSession",
            json!({
                "workspaceId": ws, "sessionId": sid, "machineId": machine,
                "agentConfigId": env.url("agentConfigId"), "title": "Next history",
                "projectId": format!("{machine}:local:{}", env.url("localProjectId")),
                "useWorktree": false, "preferRoost": true,
                "prompt": format!("Mobile selfhost turn [{nonce}]"), "billingEntitlement": null,
            }),
        );
        assert_eq!(created["state"], "created", "{created}");
        let from = events.len();
        call(&client, "openSession", json!({ "sessionId": sid }));
        events.wait_event("scripted-acp reply in the Roost session", from, |e| {
            e.contains(&format!("Echo: Mobile selfhost turn [{nonce}]")) && e.contains("assistant")
        });
        let generation = client.next_generation().unwrap();
        let open = || {
            Arc::clone(&client)
                .next_session(
                    generation,
                    env.ready["testAccount"]["userId"]
                        .as_str()
                        .unwrap()
                        .to_owned(),
                    ws.clone(),
                )
                .unwrap()
        };
        let left = open();
        let right = open();
        let ticket = std::thread::scope(|scope| {
            scope
                .spawn(|| left.read_directory(None, 40))
                .join()
                .unwrap()
                .unwrap()
        });
        let other = right.read_directory(None, 40).unwrap();
        assert_eq!(right.take_directory(ticket), Err(MobileNextError::Stale));
        left.release();
        assert_eq!(left.take_directory(ticket), Err(MobileNextError::Closed));
        let snapshot = right.take_directory(other).unwrap();
        assert!(snapshot.page.items.iter().any(|row| row.id == sid));
        assert!(snapshot.page.items.iter().any(|row| row.id == legacy));
        assert_eq!(
            right.read_history(legacy.to_owned(), None, 1),
            Err(MobileNextError::Unsupported)
        );
        assert_eq!(right.take_directory(other), Err(MobileNextError::Stale));

        // Wait until the first Roost turn has settled (both items present,
        // session idle) before opening the tail observation for cursor paging.
        // Otherwise late turn-finalization writes to Roost or session metadata
        // legitimately invalidate `current()` between tail and `before`.
        observe_input(&events, &right, sid, 2, false);

        // Real ordinary-cloud history paging (Tail / before / after), ticket
        // isolation, cursor invalidation, and cross-scene/session refusal.
        let peer = open();
        let hist_ticket_1 = std::thread::scope(|scope| {
            scope
                .spawn(|| right.read_history(sid.to_owned(), None, 1))
                .join()
                .unwrap()
                .unwrap()
        });
        assert_eq!(
            peer.take_history(hist_ticket_1),
            Err(MobileNextError::Stale)
        );
        assert_eq!(
            right.take_directory(hist_ticket_1),
            Err(MobileNextError::Stale)
        );
        // `peer` has not delivered `sid` via `take_directory`; must refuse and close.
        assert_eq!(
            peer.read_history(sid.to_owned(), None, 1),
            Err(MobileNextError::Unauthorized)
        );
        assert_eq!(
            peer.read_history(sid.to_owned(), None, 1),
            Err(MobileNextError::Closed)
        );

        let h1 = right.take_history(hist_ticket_1).unwrap();
        assert_eq!(h1.session_id, sid);
        assert!(h1.history_id > 0);
        assert_eq!(h1.epoch, 1);
        assert_eq!(
            h1.page.items.len(),
            1,
            "expected a visible tail at revision {}, coverage {:?}, has older {}",
            h1.source_revision,
            h1.page.info.coverage,
            h1.page.info.before.is_some()
        );
        assert!(
            h1.page.items[0]
                .body
                .contains(&format!("Echo: Mobile selfhost turn [{nonce}]")),
            "{:?}",
            h1.page.items[0]
        );
        assert!(
            matches!(
                &h1.page.items[0].detail,
                Some(MobileNextDetail::Message { role, .. }) if role == "assistant"
            ),
            "{:?}",
            h1.page.items[0].detail
        );
        assert_eq!(
            right.take_history(hist_ticket_1),
            Err(MobileNextError::Stale)
        );
        assert_eq!(
            right.read_history(sid.to_owned(), None, 0),
            Err(MobileNextError::InvalidRequest)
        );
        assert_eq!(
            right.read_history(sid.to_owned(), None, 41),
            Err(MobileNextError::InvalidRequest)
        );

        let before_tok = h1
            .page
            .info
            .before
            .clone()
            .expect("tail page must expose before cursor");
        let hist_ticket_2 = right
            .read_history(sid.to_owned(), Some(before_tok.clone()), 1)
            .unwrap();
        let h2 = right.take_history(hist_ticket_2).unwrap();
        assert_eq!(h2.session_id, sid);
        assert_eq!(h2.history_id, h1.history_id);
        assert_eq!(h2.epoch, h1.epoch);
        assert_eq!(h2.source_revision, h1.source_revision);
        assert_eq!(h2.page.items.len(), 1);
        assert_ne!(h2.page.items[0].id, h1.page.items[0].id);
        assert!(
            h2.page.items[0]
                .body
                .contains(&format!("Mobile selfhost turn [{nonce}]")),
            "{:?}",
            h2.page.items[0]
        );
        assert!(
            matches!(
                &h2.page.items[0].detail,
                Some(MobileNextDetail::Message { role, .. }) if role == "user"
            ),
            "{:?}",
            h2.page.items[0].detail
        );
        assert_eq!(
            right.read_history(sid.to_owned(), Some(before_tok), 1),
            Err(MobileNextError::Stale)
        );

        let after_tok = h2
            .page
            .info
            .after
            .clone()
            .expect("older page must expose after cursor");
        let hist_ticket_3 = right
            .read_history(sid.to_owned(), Some(after_tok.clone()), 1)
            .unwrap();
        let h3 = right.take_history(hist_ticket_3).unwrap();
        assert_eq!(h3.session_id, sid);
        assert_eq!(h3.history_id, h1.history_id);
        assert_eq!(h3.epoch, h1.epoch);
        assert_eq!(h3.source_revision, h1.source_revision);
        assert_eq!(h3.page.items.len(), 1);
        assert_eq!(h3.page.items[0].id, h1.page.items[0].id);

        // Reopening the tail starts a new observation, even when the last
        // message has not changed. Cursors from the previous one cannot move it.
        let old_before = h3.page.info.before.expect("last page has an older turn");
        let refreshed = right.read_history(sid.to_owned(), None, 1).unwrap();
        let h4 = right.take_history(refreshed).unwrap();
        assert_ne!(h4.history_id, h3.history_id);
        assert_eq!(h4.page.items, h3.page.items);
        assert_eq!(
            right.read_history(sid.to_owned(), Some(old_before), 1),
            Err(MobileNextError::Stale)
        );
        let closed_hist = right.read_history(sid.to_owned(), None, 1).unwrap();
        right.close_history();
        assert_eq!(right.take_history(closed_hist), Err(MobileNextError::Stale));
        assert_eq!(
            right.read_history(sid.to_owned(), Some(after_tok), 1),
            Err(MobileNextError::Stale)
        );

        let unshown = open();
        assert_eq!(
            unshown.read_history("00000000-0000-4000-8000-000000000000".to_owned(), None, 1),
            Err(MobileNextError::Unauthorized)
        );

        check_next_input(&events, &right, &open(), sid, &nonce);
        let evicted = right.read_directory(None, 1).unwrap();
        let evicted_hist = right.read_history(sid.to_owned(), None, 1).unwrap();
        client.trim_memory(4, 8 * 1024 * 1024).unwrap();
        assert_eq!(right.take_directory(evicted), Err(MobileNextError::Stale));
        assert_eq!(
            right.take_history(evicted_hist),
            Err(MobileNextError::Stale)
        );
        let late = right.read_directory(None, 1).unwrap();
        let late_hist = right.read_history(sid.to_owned(), None, 1).unwrap();
        let retiring = open();
        let catalog = retiring.read_directory(None, 40).unwrap();
        retiring.take_directory(catalog).unwrap();
        let (page, state) = observe_input(&events, &retiring, sid, 6, false);
        assert!(client.invalidate_next_sessions(generation).unwrap());
        assert_eq!(
            retiring.submit_input(input_target(&page), state.input_id.unwrap(), "late".into()),
            Err(MobileNextError::Closed)
        );
        assert_eq!(right.take_directory(late), Err(MobileNextError::Closed));
        assert_eq!(right.take_history(late_hist), Err(MobileNextError::Closed));
    }

    let stats = || {
        env.send(env.http.get(format!("{site}/__audit/native-reads")))
            .1
    };
    let before = stats();
    assert_eq!(before["registered"], true, "{before}");
    let mut page = json!({"workspaceId":ws,"userId":env.ready["testAccount"]["userId"],"sessionId":sid,"relativePath":"","limit":1});
    let first = call(&client, "listDir", page.clone());
    assert_eq!(
        first["entries"].as_array().map(Vec::len),
        Some(1),
        "{first}"
    );
    page["cursor"] = json!(first["nextCursor"].as_str().expect("first continuation"));
    let second = call(&client, "listDir", page);
    assert_ne!(first["entries"], second["entries"]);
    assert_eq!(second["entries"].as_array().map(Vec::len), Some(1));
    let file = call(
        &client,
        "readFile",
        json!({"workspaceId":ws,"sessionId":sid,"path":"src/hello.ts"}),
    );
    assert_eq!(
        file["text"], "export const greeting = \"hello-parity\";\n",
        "{file}"
    );
    let chunk = call(
        &client,
        "readFileChunk",
        json!({"workspaceId":ws,"sessionId":sid,"path":"src/hello.ts","offset":0}),
    );
    assert_eq!(chunk["sizeBytes"], file["bytes"], "{chunk}");
    assert!(
        chunk["revision"]
            .as_str()
            .is_some_and(|s| s.starts_with("cc3.")),
        "{chunk}"
    );
    let changes = call(
        &client,
        "workspaceChanges",
        json!({"workspaceId":ws,"sessionId":sid,"scope":"uncommitted","limit":16}),
    );
    assert!(
        changes["files"]
            .as_array()
            .is_some_and(|files| files.iter().any(|entry| entry["path"] == "README.md")),
        "{changes}"
    );
    let diff = call(
        &client,
        "fileDiff",
        json!({"workspaceId":ws,"sessionId":sid,"scope":"uncommitted","path":"README.md"}),
    );
    assert_eq!(diff["old"]["text"], "# Parity Fixture Repo\n", "{diff}");
    assert_eq!(diff["new"]["text"], "# Mobile reading fixture\n", "{diff}");
    let after = stats();
    assert_eq!(
        after,
        json!({"directory":before["directory"].as_u64().unwrap()+1,"issued":1,"verified":1,"registered":true})
    );

    // Synthetic output from Android's encodeRustRuntimeCommand. Exercise the
    // same payload via Swift's runtimeCall too, against the live session.
    let commands: std::collections::BTreeMap<String, Value> =
        serde_json::from_str(include_str!("android-code-collab.json")).unwrap();
    assert_eq!(commands.len(), 6);
    for (action, mut command) in commands {
        assert_eq!(command["command"]["action"], action);
        let payload = &mut command["command"]["payload"];
        assert_eq!(payload["workspaceId"], "ws-1");
        assert_eq!(payload["sessionId"], "s1");
        payload["workspaceId"] = json!(ws);
        payload["sessionId"] = json!(sid);
        if action == "listDir" {
            assert_eq!(payload["userId"], "user-1");
            payload["userId"] = env.ready["testAccount"]["userId"].clone();
        }
        let expected = if action == "readFile" {
            // No selected session means the read must stop before reaching the host.
            payload["sessionId"] = json!("missing-session");
            MobileClientError::not_found("session_not_found")
        } else {
            // An old cursor or v3 revision cannot be forwarded to a legacy method.
            if action == "readFileChunk" {
                payload["revision"] = json!("cc3.invalid");
            }
            MobileClientError::new("stale", "stale")
        };
        let swift_params = payload.to_string();
        assert_eq!(
            client.execute_json(command.to_string()),
            Err(expected.clone()),
            "{action}"
        );
        assert_eq!(
            client.runtime_call(action.clone(), swift_params),
            Err(expected),
            "{action}"
        );
    }

    // Feature RPC over Streams gets a validated daemon reply (this daemon runs without preview
    // control, so the reply is its typed refusal rather than a timeout); unpinned fails closed.
    let host = client
        .host_bridge_adapter()
        .expect("host bridge")
        .expect("attached");
    let rpc = host
        .remote_machine_rpc()
        .expect("production wires Streams RPC");
    let viewer = env.ready["testAccount"]["userId"]
        .as_str()
        .expect("uid")
        .to_string();
    let preview_status = |ws: &str, id: &str| {
        let (ws, target) = (WorkspaceId(ws.into()), MachineId(machine.clone()));
        let params = json!({ "sessionId": sid, "requestedByUserId": viewer });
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
    let denied = env
        .rt
        .block_on(rpc.send_feature_rpc(
            &WorkspaceId(ws.clone()),
            &MachineId(machine.clone()),
            "selfhost-protected-directory",
            "code-collab/v3-query",
            json!({"sessionId":sid,"rootId":"main","kind":"dir","path":"",
            "hostInstance":"0123456789abcdef0123456789abcdef","capabilityGeneration":1,"limit":1}),
            None,
        ))
        .expect_err("encrypted mobile v3 cannot use a plaintext workspace");
    assert_eq!(denied.kind, PortErrorKind::Forbidden);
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
    let insert = MobileTodayCommand::InsertFirst {
        text: Some(today.clone()),
        parent_id: None,
    };
    let written = client
        .today_command(ews.clone(), user.clone(), date.into(), insert)
        .expect("encrypted Today write");
    assert!(written.changed);
    assert_eq!(written.page.sync_state, MobileTodaySyncState::Live);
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

    // 4. Check both namespace schemas with SQLite before and after suspension.
    let sync = command(
        &client,
        json!({"domain": "workspace", "action": "sync", "workspace_id": ews}),
    );
    assert_eq!(sync["blockedRooms"], 0, "{sync}");
    let repo_root = env.data_dir().join("repo");
    for id in [&ws, &ews] {
        assert_eq!(legacy_namespace::schema(&repo_root, id), 1);
    }
    client.suspend(5_000).expect("suspend");
    assert_eq!(legacy_namespace::schema(&repo_root, &ews), 1);
    client.resume().expect("resume");
    client.trim_memory(1, 1).expect("trim");
    let second = open_mobile_lody_client_production(env.config(&env.data_dir(), false));
    assert!(
        second.is_err(),
        "a second open must fail while the first client holds the lock"
    );

    // Seal and replace R before the creator restarts with its existing custody.
    let creator: DeviceId =
        loro_e2ee::from_hex_exact(created["deviceId"].as_str().expect("creator"))
            .expect("creator device ID");
    assert_eq!(
        env.ledger(&ews).0.inspect_state().devices[&creator].kind,
        DeviceKind::Personal
    );
    let mut setup = call(
        &client,
        "e2eeRecovery",
        json!({
            "operation": "vaultSetup", "method": "file", "workspaceId": ews, "newPassword": password.as_str()
        }),
    );
    let file = match setup["recoveryFileB64"].take() {
        Value::String(s) if !s.is_empty() => Zeroizing::new(s),
        _ => panic!("no recovery file"),
    };
    let bytes = Zeroizing::new(
        STANDARD
            .decode(file.as_bytes())
            .expect("recovery file base64"),
    );
    let parsed =
        open_recovery_file(&bytes, &site).expect("vault-v1 recovery file for signed-in site");
    assert_eq!(
        parsed.vault_id(),
        setup["vaultId"].as_str().expect("vault ID")
    );
    let canonical = encode_recovery_file(parsed.vault_id(), &site, parsed.unlock_secret())
        .expect("canonical file");
    assert!(canonical.as_slice() == bytes.as_slice());
    let first_r = env.admission(&ews, DeviceKind::Recovery, creator);
    let replaced = call(
        &client,
        "e2eeRecovery",
        json!({
            "operation": "vaultReplace", "workspaceId": ews, "fileBase64": file.as_str()
        }),
    );
    assert_eq!(replaced["ok"], true);
    let (view, _) = env.ledger(&ews);
    let active = view.inspect_state();
    assert!(!active.devices.contains_key(&first_r));
    let recovery = *active
        .devices
        .iter()
        .find(|(_, d)| d.kind == DeviceKind::Recovery)
        .expect("replacement R")
        .0;
    assert_ne!(creator, recovery);

    client.stop().expect("stop");
    drop(client);

    seal_mobile_fixture(&env, &ews);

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
        let client = env.open(&env.data_dir(), &events, offline);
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
        assert_eq!(legacy_namespace::schema(&repo_root, &ews), 1);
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

    // 6. No pins, custody, Repo files or shared keychain on either new device.
    publish_desktop_package(&env, &bytes, &site, parsed.vault_id());
    let mut admitted = vec![creator, recovery, first_r];
    let mut restored_clients = Vec::new();
    for (dir, field, unlock) in [
        ("file-device", "fileBase64", file.as_str()),
        ("password-device", "password", password.as_str()),
    ] {
        assert!(!env.data.path().join(dir).exists());
        let events = Arc::new(Events::default());
        let client = env.open(&env.data.path().join(dir), &events, false);
        let restore =
            |value: &str| json!({"operation":"vaultRestore", "workspaceId": ews, (field): value});
        let mut invalid = Zeroizing::new(bytes.to_vec());
        *invalid.last_mut().expect("file") ^= 1;
        let wrong = Zeroizing::new(if field == "password" {
            "incorrect recovery password".into()
        } else {
            STANDARD.encode(&*invalid)
        });
        let before = env.ledger(&ews).0.head();
        assert!(
            client
                .runtime_call("e2eeRecovery".into(), restore(&wrong).to_string())
                .is_err()
        );
        assert_eq!(env.ledger(&ews).0.head(), before);
        assert_ne!(
            call(&client, "e2eeStatus", json!({"workspaceId": ews}))["state"],
            "unlocked"
        );
        let result = call(&client, "e2eeRecovery", restore(unlock));
        assert_eq!(result["restoredWorkspaceIds"], json!([ews]));
        assert!(result["summary"].is_null(), "expected full epoch history");
        let personal = env.admission(&ews, DeviceKind::Personal, recovery);
        assert!(!admitted.contains(&personal));
        admitted.push(personal);
        assert_eq!(
            call(&client, "e2eeStatus", json!({"workspaceId": ews}))["state"],
            "unlocked"
        );
        attach(&client, &events, &ews, 1);
        events.wait_for("encrypted Today from lody-ec", || {
            let page = client
                .today_open_page(ews.clone(), user.clone(), date.into(), None)
                .expect("restored Today");
            let contains = |text: &str| page.visible.iter().any(|row| row.text == text);
            (contains(&today) && (field != "password" || contains(&restored_secret))).then_some(())
        });
        // The first restored device retires the creator. The next device must
        // recover the new epoch via R, then revoke R to fence any further restores.
        let target = if field == "fileBase64" {
            creator
        } else {
            recovery
        };
        let before = env.ledger(&ews).0.inspect_state().epoch;
        let revoked = call(
            &client,
            "e2eeManageAction",
            json!({
                "workspaceId": ews, "action": "revoke_device", "targetId": loro_e2ee::to_lower_hex(&target)
            }),
        );
        assert_eq!(revoked["ok"], true);
        let after = env.ledger(&ews).0.inspect_state();
        assert_eq!(after.epoch, before + 1);
        assert!(!after.devices.contains_key(&target));
        if field == "fileBase64" {
            let written = client
                .today_command(
                    ews.clone(),
                    user.clone(),
                    date.into(),
                    MobileTodayCommand::InsertFirst {
                        text: Some(restored_secret.clone()),
                        parent_id: None,
                    },
                )
                .expect("write after restore");
            assert!(written.changed);
            assert_eq!(written.page.sync_state, MobileTodaySyncState::Live);
        }
        // Keep the writer live until the next device actually reads its canary.
        // The catalog's synced event does not acknowledge Today writes.
        restored_clients.push((dir, client));
    }
    for (dir, client) in restored_clients {
        client.stop().expect("stop restored client");
        drop(client);
        assert!(
            scan_disk(
                &env.data.path().join(dir),
                &[
                    password.as_bytes(),
                    file.as_bytes(),
                    &bytes,
                    parsed.unlock_secret(),
                ]
            ) > 0
        );
    }

    let events = Arc::new(Events::default());
    let cold = env.open(&env.data.path().join("after-revocation"), &events, false);
    let before = env.ledger(&ews).0.head();
    assert!(
        cold.runtime_call(
            "e2eeRecovery".into(),
            json!({
                "workspaceId": ews, "operation": "vaultRestore", "fileBase64": file.as_str()
            })
            .to_string()
        )
        .is_err()
    );
    assert_eq!(env.ledger(&ews).0.head(), before);
    assert_ne!(
        call(&cold, "e2eeStatus", json!({"workspaceId": ews}))["state"],
        "unlocked"
    );
    cold.stop().expect("stop rejected client");

    // 7. Wire canary: the plaintext control was seen, the E2EE canaries never were.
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

/// Walk the complete device directory, including SQLite WAL files, after flushing the client.
fn scan_disk(dir: &Path, canaries: &[&[u8]]) -> usize {
    let mut count = 0;
    for item in std::fs::read_dir(dir).expect("device directory") {
        let path = item.expect("device entry").path();
        if path.is_dir() {
            count += scan_disk(&path, canaries);
        } else {
            let bytes = std::fs::read(&path).expect("device file");
            for &canary in canaries {
                assert!(
                    !bytes.windows(canary.len()).any(|w| w == canary),
                    "plaintext on disk in {}",
                    path.display()
                );
            }
            count += 1;
        }
    }
    count
}
