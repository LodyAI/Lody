//! Room sync of a daemon that shares its engine with the desktop windows, against a real Durable
//! Streams server. Point `RIVERRUN_SQLITE_BIN` at `@loro-dev/sqlite-riverrun`'s binary and run
//! with `--ignored`.

mod common;

use lody_client::room_sync::EngineRooms;
use lody_client::{
    ClientHostBridge, ClientStartConfig, LodyClientPort, LodyClientRuntime, PlaintextStubE2eeEngine,
};
use lody_core::{LodyControlBackend, ServerProfile};
use lody_engine::LoroEngineHub;
use lody_ports::{ClockPort, DataPlaneRoom, MachineId, WorkspaceId};
use lody_sim::SimClock;
use loro_repo_client::loro_repo_types::{RoomKey, RoostBatchWrite};
use loro_repo_client::{ClientOptions, Namespace, NamespaceConfig, RoostWriteBatchOpts};
use rusqlite::Connection;
use serde_json::json;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;
use tempfile::TempDir;
use tokio::sync::Notify;

const WORKSPACE: &str = "ws-shared-engine";
const SESSION: &str = "sess-1";
const PATIENCE: Duration = Duration::from_secs(20);

struct StreamsServer {
    process: Child,
    db: PathBuf,
    url: String,
}

impl StreamsServer {
    fn start(dir: &Path) -> Self {
        #[expect(
            clippy::disallowed_methods,
            reason = "a test finds its server binary through the environment"
        )]
        let bin = std::env::var_os("RIVERRUN_SQLITE_BIN").expect("RIVERRUN_SQLITE_BIN");
        let db = dir.join("streams.sqlite");
        let mut process = Command::new(bin)
            .args(["--json", "--shutdown-on-stdin-eof", "--port", "0"])
            .args(["--protocol", "http1", "--db-path"])
            .arg(&db)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("start the streams server");
        let mut ready = String::new();
        BufReader::new(process.stdout.take().expect("server stdout"))
            .read_line(&mut ready)
            .expect("server readiness");
        let ready: serde_json::Value = serde_json::from_str(&ready).expect("readiness json");
        let url = ready["data"]["baseUrl"]
            .as_str()
            .expect("baseUrl")
            .to_owned();
        Self { process, db, url }
    }

    /// Bytes accepted for every stream whose id contains `part`.
    fn uploaded(&self, part: &str) -> i64 {
        Connection::open(&self.db)
            .expect("open the server database")
            .query_row(
                "SELECT COALESCE(SUM(next_offset), 0) FROM streams WHERE stream_id LIKE ?1",
                [format!("%{part}%")],
                |row| row.get(0),
            )
            .expect("read stream offsets")
    }

    fn stop(&mut self) {
        self.process.kill().expect("stop the streams server");
        self.process.wait().expect("reap the streams server");
    }
}

impl Drop for StreamsServer {
    fn drop(&mut self) {
        let _ended = self.process.kill();
        let _reaped = self.process.wait();
    }
}

/// One app: an engine, the client that owns its remote, and the daemon's view of that remote.
struct Device {
    hub: Arc<LoroEngineHub>,
    ns: Namespace,
    rooms: EngineRooms,
    _runtime: Arc<LodyClientRuntime>,
}

impl Device {
    async fn start(name: &str, dir: &Path, server: &StreamsServer) -> Self {
        let profile = ServerProfile {
            discovery: lody_core::WellKnownDiscoveryDoc {
                streams_sync_url: Some(server.url.clone()),
                ..common::test_profile().discovery
            },
            ..common::test_profile()
        };
        let data_dir = dir.join(name);
        let hub = LoroEngineHub::open_dir(&data_dir, MachineId(name.to_owned())).expect("open hub");
        let backend: Arc<dyn LodyControlBackend> = common::make_backend("user-1");
        let host_bridge: Arc<dyn ClientHostBridge> = Arc::new(common::SimHostBridge {
            token: Some("host-token".to_owned()),
            kek: Arc::default(),
            passkey: common::MockPasskeyPort,
        });
        let runtime = Arc::new(LodyClientRuntime::new(
            hub.engine().connect_in_process(ClientOptions::default()),
            backend,
            host_bridge,
            Arc::new(PlaintextStubE2eeEngine::default()),
            Arc::new(SimClock::default()) as Arc<dyn ClockPort>,
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: data_dir,
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start the client");
        let modes = Arc::clone(&hub);
        let ns = hub
            .engine()
            .connect_in_process(ClientOptions::default())
            .namespace(WORKSPACE, NamespaceConfig::default());
        Self {
            ns,
            rooms: EngineRooms::new(&runtime, move |ws| modes.workspace_security_mode(ws)),
            hub,
            _runtime: runtime,
        }
    }

    fn edit_meta(&self, key: &str) {
        self.hub
            .flock_put(
                &ws(),
                &RoomKey::meta(),
                &["e", key],
                &json!({ "title": key }),
            )
            .expect("edit meta");
    }

    async fn write_message(&self, text: &str) {
        self.ns
            .roost(format!("{WORKSPACE}:sh:{SESSION}"))
            .write_batch(
                vec![RoostBatchWrite::Create {
                    parents: Vec::new(),
                    content_json: json!({ "role": "user", "text": text }).to_string(),
                }],
                RoostWriteBatchOpts {
                    owner_b64: self.hub.roost_owner_b64().to_owned(),
                    ..RoostWriteBatchOpts::default()
                },
            )
            .await
            .expect("write a message");
    }
}

fn ws() -> WorkspaceId {
    WorkspaceId(WORKSPACE.to_owned())
}

fn chat() -> DataPlaneRoom {
    DataPlaneRoom::RoostStream {
        session_id: SESSION.to_owned(),
    }
}

/// Domain assumption: a room has one upload path. What this device downloaded is never sent back.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs RIVERRUN_SQLITE_BIN"]
async fn downloaded_edits_and_messages_are_not_uploaded_again() {
    let dir = TempDir::new().expect("tempdir");
    let server = StreamsServer::start(dir.path());
    let phone = Device::start("phone", dir.path(), &server).await;
    let desktop = Device::start("desktop", dir.path(), &server).await;

    phone.edit_meta("from-phone");
    phone.write_message("hello from the phone").await;
    for room in [DataPlaneRoom::Meta, chat()] {
        phone.rooms.push(&ws(), &room).await.expect("phone uploads");
    }
    let (meta, message) = (server.uploaded("meta"), server.uploaded(SESSION));
    assert!(meta > 0 && message > 0, "the phone uploaded both rooms");

    for room in [DataPlaneRoom::Meta, chat()] {
        desktop
            .rooms
            .pull(&ws(), &room)
            .await
            .expect("desktop downloads");
        desktop
            .rooms
            .push(&ws(), &room)
            .await
            .expect("nothing left to upload");
    }
    let row = desktop
        .hub
        .flock_get_optional(&ws(), &RoomKey::meta(), &["e", "from-phone"])
        .expect("read meta");
    assert_eq!(row, Some(json!({ "title": "from-phone" })));
    assert_eq!(server.uploaded("meta"), meta);
    assert_eq!(server.uploaded(SESSION), message);

    desktop.edit_meta("from-desktop");
    desktop
        .rooms
        .push(&ws(), &DataPlaneRoom::Meta)
        .await
        .expect("desktop uploads its own edit");
    let own_edit = server.uploaded("meta") - meta;
    assert!(
        own_edit > 0 && own_edit < 2 * meta,
        "only the desktop's own edit: {own_edit}"
    );
}

/// Domain assumption: a message sent on another device wakes the Agent on this one, while the
/// Agent's own output does not. When the server goes away the room stops counting as live.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs RIVERRUN_SQLITE_BIN"]
async fn a_watched_chat_reports_remote_messages_and_connection_loss() {
    let dir = TempDir::new().expect("tempdir");
    let mut server = StreamsServer::start(dir.path());
    let phone = Device::start("phone", dir.path(), &server).await;
    let desktop = Arc::new(Device::start("desktop", dir.path(), &server).await);
    let changed = Arc::new(Notify::new());

    let watching = tokio::spawn({
        let (desktop, changed) = (Arc::clone(&desktop), Arc::clone(&changed));
        async move {
            let on_change = || changed.notify_one();
            desktop.rooms.watch(&ws(), &chat(), &on_change).await
        }
    });
    let woken = |why: &'static str| {
        let changed = Arc::clone(&changed);
        async move {
            tokio::time::timeout(PATIENCE, changed.notified())
                .await
                .expect(why)
        }
    };
    woken("the baseline reports edits made while nothing watched").await;

    desktop.write_message("the Agent's own reply").await;
    desktop
        .rooms
        .push(&ws(), &chat())
        .await
        .expect("desktop uploads");
    phone.write_message("a message from the phone").await;
    phone
        .rooms
        .push(&ws(), &chat())
        .await
        .expect("phone uploads");
    woken("the phone's message").await;
    let quiet = tokio::time::timeout(Duration::from_millis(500), changed.notified()).await;
    assert!(
        quiet.is_err(),
        "only the phone's message is a remote change"
    );

    server.stop();
    tokio::time::timeout(PATIENCE, watching)
        .await
        .expect("the watch ends when the server is gone")
        .expect("watch task")
        .expect("connection loss is not an error");
}
