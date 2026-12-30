//! Exercise the assembled runtime and real local store through two independent
//! Next connections. All identities, dates and content belong to this fixture.

use super::super::{AppServerState, Connection, DesktopNextAction, DesktopWindow};
use crate::{AppServerAssemblyConfig, build_assembled_server_state};
use lody_app_protocol::DaemonStartParams;
use lody_env::{HostEnv, keys};
use lody_ports::{SequentialIdGenerator, VirtualClock};
use serde_json::{Value, json};
use std::{fs, path::Path, sync::Arc};

async fn server(home: &Path) -> Arc<AppServerState> {
    let dir = home.join("d");
    let env = HostEnv::from_lookup(|key| match key {
        keys::HOME => Some(home.to_string_lossy().into_owned()),
        keys::LODY_DATA_DIR => Some(dir.to_string_lossy().into_owned()),
        keys::LODY_PLATFORM => Some("local".to_owned()),
        keys::LODY_MCP_HTTP_DISABLED => Some("1".to_owned()),
        keys::USER => Some("tester".to_owned()),
        _ => None,
    })
    .expect("host env");
    let mut cfg = AppServerAssemblyConfig::new(
        dir.clone(),
        "host-next-doc".to_owned(),
        None,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
        Arc::new(SequentialIdGenerator::new(1)),
    );
    cfg.desktop_host_managed = true;
    cfg.daemon_config.desktop_host_managed = true;
    cfg.daemon_config.host_env = Some(env);
    cfg.daemon_config.enable_local_ipc = false;
    let state = build_assembled_server_state(cfg).await.expect("assemble");
    fs::write(
        dir.join("local-identity.json"),
        br#"{"userId":"local:owner"}"#,
    )
    .expect("owner");
    fs::write(
        dir.join("workspace-catalog.json"),
        br#"{"workspaces":[{"workspaceId":"lw_docs","role":"owner","state":"active","slug":"local"}]}"#,
    )
    .expect("workspace");
    state
        .ports
        .host_control
        .start_daemon(DaemonStartParams::default(), 1)
        .await
        .expect("start client");
    state
}

struct Window {
    state: Arc<AppServerState>,
    connection: Connection,
    window: Arc<DesktopWindow>,
    id: &'static str,
}

impl Window {
    async fn attach(state: &Arc<AppServerState>, id: &'static str) -> Self {
        let window = state
            .ports
            .client_port
            .clone()
            .open_desktop_window(Arc::new(|_| {}))
            .expect("window");
        let connection = Connection::default();
        let reply = connection
            .dispatch(
                state,
                window.clone(),
                Arc::new(|_| {}),
                DesktopNextAction::Attach,
                json!({}),
                id,
            )
            .await;
        assert_eq!(reply["value"]["workspaceId"], "lw_docs", "{reply}");
        Self {
            state: state.clone(),
            connection,
            window,
            id,
        }
    }

    async fn call(&self, data: Value) -> Value {
        self.connection
            .dispatch(
                &self.state,
                self.window.clone(),
                Arc::new(|_| {}),
                DesktopNextAction::Doc,
                json!({ "workspaceId": "lw_docs", "data": data }),
                self.id,
            )
            .await
    }

    async fn ok(&self, data: Value) -> Value {
        let mut result = self.call(data).await;
        assert!(result.get("value").is_some(), "{result}");
        result["value"].take()
    }

    async fn open(&self, date: &str) -> Value {
        self.ok(json!({"op":"open","binding":"dailyOutline","date":date}))
            .await["handle"]
            .clone()
    }

    async fn read(&self, handle: &Value) -> Value {
        self.ok(json!({"op":"read","handle":handle})).await
    }
}

impl Drop for Window {
    fn drop(&mut self) {
        self.connection.close();
        self.window.close();
    }
}

fn edit(handle: &Value, page: &Value, change: Value) -> Value {
    json!({
        "op":"edit", "handle":handle, "version":page["version"],
        "operationId":page["operationId"], "change":change,
    })
}

fn append(handle: &Value, page: &Value, text: &str) -> Value {
    edit(handle, page, json!({"kind":"append","text":text}))
}

const DAY: &str = "2026-02-28";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn abandoned_receipt_cannot_be_confirmed_by_the_next_identical_write() {
    let home = tempfile::tempdir().expect("isolated home");
    let state = server(home.path()).await;
    let ui = Window::attach(&state, "author").await;
    let handle = ui.open(DAY).await;
    let initial = ui.read(&handle).await;
    let warm = ui.ok(append(&handle, &initial, "first")).await;
    assert_eq!(warm["state"], "saved");
    let before = ui.read(&handle).await;
    let abandoned = append(&handle, &before, "same text");
    let lease_id = handle.as_str().expect("handle");
    let host = ui.connection.host.get().expect("attached");
    let lease = host.documents.get(lease_id).expect("active lease");
    let document = Arc::downgrade(&lease.document);

    // Stop exactly after the durable reservation and before import. A later
    // operation must not fill the abandoned writer's counters.
    let id = before["operationId"].as_str().expect("ticket");
    let version = before["version"].as_str().expect("version");
    let change = super::Change::Append {
        text: "same text".into(),
    };
    let fingerprint = super::receipts::fingerprint(lease_id, version, &change).expect("identity");
    assert!(lease.consume(id, version, &change).expect("unused"));
    let staged = lease
        .document
        .prepare(&ui.window, &lease.writer, version.into(), change)
        .await
        .expect("staged");
    lease
        .receipts
        .reserve(id, fingerprint, staged.anchor(), staged.evidence())
        .await
        .expect("reserved");
    drop(staged);
    drop(lease);

    let still_original = ui.read(&handle).await;
    assert_eq!(still_original["version"], version);
    let saved = ui.ok(append(&handle, &still_original, "same text")).await;
    assert_eq!(saved["state"], "saved");
    assert_eq!(ui.ok(abandoned).await["state"], "unknown");
    let page = ui
        .ok(json!({"op":"read","handle":handle,"operationIds":[id,saved["operationId"]]}))
        .await;
    assert_eq!(page["items"].as_array().expect("rows").len(), 2);
    assert_eq!(page["appliedOperationIds"], json!([saved["operationId"]]));
    ui.connection.close();
    assert!(
        document.upgrade().is_none(),
        "last view retained the replica"
    );
    drop(ui);
    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_windows_prove_only_the_imported_edit_and_keep_the_other_lease_alive() {
    let home = tempfile::tempdir().expect("isolated home");
    let state = server(home.path()).await;
    let left = Window::attach(&state, "left").await;
    let right = Window::attach(&state, "right").await;
    let a = left.open(DAY).await;
    let b = right.open(DAY).await;
    assert_ne!(a, b);
    let first = left.read(&a).await;
    let other = right.read(&b).await;
    assert_eq!(first["items"], json!([]));
    assert_eq!(first["registered"], false);
    assert_eq!(first["version"], other["version"]);
    let one = append(&a, &first, "one 🐾");
    let two = append(&b, &other, "one 🐾");
    let (one_result, two_result) = tokio::join!(left.ok(one.clone()), right.ok(two.clone()));
    let (saved, stale) = if one_result["state"] == "saved" {
        (one_result, two_result)
    } else {
        (two_result, one_result)
    };
    assert_eq!(saved["state"], "saved", "{saved}");
    assert_eq!(stale["state"], "conflict", "{stale}");
    for (window, mut duplicate) in [(&left, one), (&right, two)] {
        if duplicate["operationId"] == saved["operationId"] {
            assert_eq!(window.ok(duplicate.clone()).await, saved);
            duplicate["change"]["text"] = json!("different text");
        }
        assert_eq!(window.call(duplicate).await["error"], "stale");
    }
    let ids = json!([saved["operationId"], stale["operationId"]]);
    let check = |handle: &Value| json!({"op":"read","handle":handle,"operationIds":ids});
    let live = right.ok(check(&b)).await;
    assert_eq!(live["items"].as_array().expect("rows").len(), 1);
    assert_eq!(live["items"][0]["text"], "one 🐾");
    assert_eq!(live["items"][0]["anchor"], saved["anchor"]);
    assert_eq!(live["registered"], true);
    assert_eq!(live["appliedOperationIds"], json!([saved["operationId"]]));
    let (changed, next) = tokio::join!(
        left.ok(json!({"op":"wait","handle":a,"version":live["version"]})),
        right.ok(append(&b, &live, "second")),
    );
    assert_eq!(next["state"], "saved", "{next}");
    assert_eq!(changed["changed"], true);
    let old = json!({"op":"read","handle":a,"version":live["version"],"after":saved["anchor"]});
    assert_eq!(left.call(old).await["error"], "stale");
    let page = left.ok(json!({"op":"read","handle":a,"limit":1})).await;
    assert_eq!(page["next"], saved["anchor"]);
    let tail = left
        .ok(json!({"op":"read","handle":a,"after":page["next"],"version":page["version"]}))
        .await;
    assert_eq!(tail["items"][0]["text"], "second");
    assert!(tail["next"].is_null());
    let close = json!({"op":"close","handle":a});
    let (waiting, closed) = tokio::join!(
        biased;
        left.call(json!({"op":"wait","handle":a,"version":tail["version"]})),
        left.ok(close.clone()),
    );
    assert_eq!(waiting["error"], "closed");
    assert!(closed.is_null());
    assert!(left.ok(close).await.is_null());
    assert_eq!(right.read(&b).await["version"], page["version"]);
    drop(left);
    drop(right);
    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;
    drop(state);

    // Reopen the same directory after shutting down the entire runtime.
    // Neither the previous projection nor its engine can supply the receipt.
    let state = server(home.path()).await;
    let reopened = Window::attach(&state, "reopen").await;
    let fresh = reopened.open(DAY).await;
    let persisted = reopened.ok(check(&fresh)).await;
    assert_eq!(
        persisted["appliedOperationIds"],
        json!([saved["operationId"]])
    );
    assert_eq!(persisted["items"][0]["anchor"], saved["anchor"]);
    let different = reopened.open("2026-03-01").await;
    let blank = reopened.ok(check(&different)).await;
    assert_eq!(blank["items"], json!([]));
    assert_eq!(blank["appliedOperationIds"], json!([]));
    assert_eq!(blank["registered"], false);
    drop(reopened);
    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn page_capabilities_reject_other_targets_and_only_allow_complete_utf16_edits() {
    let home = tempfile::tempdir().expect("isolated home");
    let state = server(home.path()).await;
    let ui = Window::attach(&state, "writer").await;
    for request in [
        json!({"op":"open","binding":"dailyOutline","date":"2026-02-29"}),
        json!({"op":"open","binding":"dailyOutline","date":DAY,"userId":"other"}),
        json!({"op":"open","binding":"dailyOutline","date":DAY,"docId":"session-secret"}),
        json!({"op":"open","binding":"dailyOutline","date":DAY,"path":"/private"}),
    ] {
        assert_eq!(ui.call(request).await["error"], "invalidRequest");
    }
    let a = ui.open(DAY).await;
    let b = ui.open(DAY).await;
    let initial = ui.read(&a).await;
    assert_eq!(
        ui.call(append(&b, &initial, "wrong lease")).await["error"],
        "stale"
    );
    let inserted = ui.ok(append(&a, &initial, "a🚀b")).await;
    assert_eq!(inserted["state"], "saved");
    let anchor = inserted["anchor"].clone();
    let replace = |page: &Value, end: u32| {
        edit(
            &a,
            page,
            json!({"kind":"replace","anchor":anchor,"start":1,"end":end,"text":"🌱"}),
        )
    };
    let first = ui.read(&a).await;
    assert_eq!(ui.call(replace(&first, 2)).await["error"], "invalidRequest");
    let second = ui.read(&a).await;
    assert_eq!(second["version"], first["version"]);
    assert_eq!(ui.ok(replace(&second, 3)).await["state"], "saved");
    let current = ui.ok(json!({"op":"read","handle":b,"anchor":anchor})).await;
    assert_eq!(current["items"][0]["text"], "a🌱b");
    let mark = edit(
        &b,
        &current,
        json!({"kind":"setTodo","anchor":anchor,"state":"done"}),
    );
    assert_eq!(ui.ok(mark).await["state"], "saved");
    let marked = ui.read(&a).await;
    assert_eq!(marked["items"][0]["todo"], "done");
    assert_eq!(
        ui.call(json!({"op":"read","handle":a,"limit":41})).await["error"],
        "invalidRequest"
    );
    let pending = append(&a, &marked, "must not be imported");
    fs::write(
        state.data_dir.join("local-identity.json"),
        br#"{"userId":"local:other"}"#,
    )
    .expect("change local owner");
    assert_eq!(ui.call(pending).await["error"], "unauthorized");
    assert_eq!(
        ui.call(json!({"op":"read","handle":b})).await["error"],
        "closed"
    );
    drop(ui);
    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;
}
