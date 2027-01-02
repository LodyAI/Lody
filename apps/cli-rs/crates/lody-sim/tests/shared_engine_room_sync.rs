//! Room sync of a daemon through its engine, against a real Durable Streams server. Point `RIVERRUN_SQLITE_BIN` at `@loro-dev/sqlite-riverrun`'s binary and run
//! with `--ignored`.

#![expect(clippy::disallowed_methods, reason = "test helper task")]
use async_trait::async_trait;
use lody_client::room_sync::OwnedEngineRooms;
use lody_core::{EngineRooms, WorkspaceRooms, WorkspaceToken, WorkspaceTokens};
use lody_engine::LoroEngineHub;
use lody_ports::{DataPlaneRoom, DataPlaneSyncPort, MachineId, PortResult, WorkspaceId};
use loro_repo_client::loro_repo_types::{RemoteConfig, RoomKey, RoostBatchWrite};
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
use zeroize::Zeroizing;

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

struct FixedToken(String);

#[async_trait]
impl WorkspaceTokens for FixedToken {
    async fn token(&self, _replaces: Option<&str>) -> PortResult<WorkspaceToken> {
        Ok(WorkspaceToken {
            token: Zeroizing::new("workspace-token".to_owned()),
            gateway_base_url: self.0.clone(),
            expires_in_ms: 3_600_000,
        })
    }
}

/// One daemon: an engine and the rooms it syncs with it.
struct Device {
    hub: Arc<LoroEngineHub>,
    ns: Namespace,
    rooms: Arc<dyn WorkspaceRooms>,
}

impl Device {
    fn start(dir: &Path, name: &str, server: &StreamsServer) -> Self {
        let hub =
            LoroEngineHub::open_dir(dir.join(name), MachineId(name.to_owned())).expect("open hub");
        let client = Arc::new(hub.engine().connect_in_process(ClientOptions::default()));
        let modes = Arc::clone(&hub);
        let engine_rooms = OwnedEngineRooms::new(Arc::clone(&client), move |ws| {
            modes.workspace_security_mode(ws)
        });
        let tokens = Arc::new(FixedToken(server.url.clone()));
        Self {
            ns: client.namespace(WORKSPACE, NamespaceConfig::default()),
            rooms: engine_rooms.open(&ws(), tokens),
            hub,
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
    let phone = Device::start(dir.path(), "phone", &server);
    let desktop = Device::start(dir.path(), "desktop", &server);

    phone.edit_meta("from-phone");
    phone.write_message("hello from the phone").await;
    for room in [DataPlaneRoom::Meta, chat()] {
        phone.rooms.push(&room).await.expect("phone uploads");
    }
    let (meta, message) = (server.uploaded("meta"), server.uploaded(SESSION));
    assert!(meta > 0 && message > 0, "the phone uploaded both rooms");

    for room in [DataPlaneRoom::Meta, chat()] {
        desktop.rooms.pull(&room).await.expect("desktop downloads");
        desktop
            .rooms
            .push(&room)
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
        .push(&DataPlaneRoom::Meta)
        .await
        .expect("desktop uploads its own edit");
    let own_edit = server.uploaded("meta") - meta;
    assert!(
        own_edit > 0 && own_edit < 2 * meta,
        "only the desktop's own edit: {own_edit}"
    );
}

/// Domain assumption: a message sent on another device wakes the Agent on this one, while the
/// Agent's own output does not. When the server goes away the room stops counting as live, and the
/// daemon knows to try again.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs RIVERRUN_SQLITE_BIN"]
async fn a_watched_chat_reports_remote_messages_and_connection_loss() {
    let dir = TempDir::new().expect("tempdir");
    let mut server = StreamsServer::start(dir.path());
    let phone = Device::start(dir.path(), "phone", &server);
    let desktop = Arc::new(Device::start(dir.path(), "desktop", &server));
    let changed = Arc::new(Notify::new());

    let confirmed = || {
        desktop
            .hub
            .remote_room_receive_confirmed(&ws(), "default", &chat())
    };
    assert!(!confirmed());
    let watching = tokio::spawn({
        let (desktop, changed) = (Arc::clone(&desktop), Arc::clone(&changed));
        async move {
            let on_change = || changed.notify_one();
            desktop.rooms.watch(&chat(), &on_change).await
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
    desktop.rooms.push(&chat()).await.expect("desktop uploads");
    phone.write_message("a message from the phone").await;
    phone.rooms.push(&chat()).await.expect("phone uploads");
    woken("the phone's message").await;
    let quiet = tokio::time::timeout(Duration::from_millis(500), changed.notified()).await;
    assert!(
        quiet.is_err(),
        "only the phone's message is a remote change"
    );

    tokio::time::timeout(PATIENCE, async {
        while !confirmed() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the reader applied the phone message through the live tail");
    assert!(
        !desktop
            .hub
            .remote_room_receive_confirmed(&ws(), "other", &chat())
    );
    server.stop();
    tokio::time::timeout(PATIENCE, watching)
        .await
        .expect("the watch ends when the server is gone")
        .expect("watch task")
        .expect("connection loss is not an error");
    assert!(!confirmed(), "a stopped watch cannot certify the live tail");
    let offline = desktop.rooms.pull(&DataPlaneRoom::Meta).await;
    let err = offline.expect_err("the server is gone");
    assert!(err.disposition.is_retryable(), "{err:?}");
}

/// Domain assumption: a daemon that updates from its former sync keeps its unsent edits, uploads
/// them once, and leaves no second remote behind.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs RIVERRUN_SQLITE_BIN"]
async fn edits_an_older_daemon_never_sent_are_uploaded_once_after_the_update() {
    const OLD_REMOTE: &str = "lody-cloud";
    let dir = TempDir::new().expect("tempdir");
    let server = StreamsServer::start(dir.path());
    let old = Device::start(dir.path(), "daemon", &server);
    old.ns
        .configure_remote(RemoteConfig {
            remote_id: OLD_REMOTE.to_owned(),
            base_url: server.url.clone(),
            encrypted: false,
            bucket: Some("lody".to_owned()),
            space: Some(WORKSPACE.to_owned()),
            snapshot_zstd: false,
            paused: true,
            auth_token: None,
            routes: Vec::new(),
            shard_urls: None,
            aad_domain: None,
        })
        .await
        .expect("register the old remote");
    old.edit_meta("unsent");
    old.write_message("an unsent message").await;
    assert_eq!(server.uploaded(""), 0, "the old daemon was offline");
    old.hub
        .suspend_storage()
        .await
        .expect("the old daemon exits");
    drop(old);

    let daemon = Device::start(dir.path(), "daemon", &server);
    for room in [DataPlaneRoom::Meta, chat()] {
        daemon.rooms.push(&room).await.expect("the daemon uploads");
    }
    let sent = (server.uploaded("meta"), server.uploaded(SESSION));
    assert!(sent.0 > 0 && sent.1 > 0, "both rooms were uploaded");
    let remotes = daemon.ns.remote_status(None).await.expect("remotes");
    let ids: Vec<_> = remotes.iter().map(|r| r.remote_id.as_str()).collect();
    assert_eq!(ids, ["default"]);

    for room in [DataPlaneRoom::Meta, chat()] {
        daemon.rooms.push(&room).await.expect("nothing left");
    }
    let phone = Device::start(dir.path(), "phone", &server);
    phone.rooms.pull(&DataPlaneRoom::Meta).await.expect("pull");
    let row = phone
        .hub
        .flock_get_optional(&ws(), &RoomKey::meta(), &["e", "unsent"])
        .expect("read meta");
    assert_eq!(row, Some(json!({ "title": "unsent" })));
    assert_eq!((server.uploaded("meta"), server.uploaded(SESSION)), sent);
}
