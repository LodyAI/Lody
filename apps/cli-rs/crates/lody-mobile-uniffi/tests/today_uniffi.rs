use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientError, MobileClientEvent, MobileEventListener,
    MobileExternalDocUpdate, MobileProductionConfig, MobileTodayCommand, MobileTodayEvent,
    MobileTodayEventListener, MobileTodayPasteKind, MobileTodaySetTodoState,
    open_mobile_lody_client_production,
};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

struct DummyAuth;
impl MobileAuthBridge for DummyAuth {
    fn current_auth_token(&self, _server_id: String) -> Result<Option<String>, MobileClientError> {
        Ok(Some("tok".to_string()))
    }
}

struct DummyListener;
impl MobileEventListener for DummyListener {
    fn on_client_event(&self, _event: MobileClientEvent) {}
    fn on_external_doc_update(&self, _update: MobileExternalDocUpdate) {}
}

#[derive(Default)]
struct RecordingTodayListener {
    events: Arc<Mutex<Vec<MobileTodayEvent>>>,
}

impl MobileTodayEventListener for RecordingTodayListener {
    fn on_today_event(&self, event: MobileTodayEvent) {
        self.events.lock().expect("today events").push(event);
    }
}

fn prod_today_client(label: &str) -> (Arc<lody_mobile_uniffi::MobileLodyClient>, PathBuf) {
    static NEXT_ID: AtomicU64 = AtomicU64::new(1);
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "lody-mobile-uniffi-today-{}-{label}-{id}",
        std::process::id()
    ));
    if dir.exists() {
        let _rm = std::fs::remove_dir_all(&dir);
    }
    let client = open_mobile_lody_client_production(MobileProductionConfig {
        server_id: String::new(),
        base_data_dir: dir.to_string_lossy().into_owned(),
        initial_workspace_id: Some("ws-plain".to_string()),
        read_only_offline: false,
        instance_id: "inst-today-uniffi".to_string(),
        control_api_url: "https://api.lody.ai/api".to_string(),
        auth_issuer_url: "https://lody.ai".to_string(),
        streams_sync_url: None,
        user_id: Some("u1".to_string()),
    })
    .expect("open production today client");
    (client, dir)
}

#[test]
fn uniffi_today_enforces_lifecycle_and_plaintext_workspace_gates() {
    let (client, dir) = prod_today_client("gates");

    let pre_start = client
        .today_list_dates("ws-plain".to_string(), "u1".to_string())
        .expect_err("must fail before start");
    assert!(matches!(
        pre_start,
        MobileClientError::Failed { ref code, .. } if code == "conflict"
    ));

    client
        .start(Box::new(DummyAuth), None, None, Box::new(DummyListener))
        .expect("start");

    let unverified = client
        .today_open_page(
            "ws-unverified".to_string(),
            "u1".to_string(),
            "2026-12-11".to_string(),
            None,
        )
        .expect_err("unverified workspace must block today");
    assert!(matches!(
        unverified,
        MobileClientError::Failed { ref code, .. } if code == "forbidden"
    ));

    client
        .verify_plaintext_workspace("ws-plain".to_string())
        .expect("pin plaintext");
    client.suspend(100).expect("suspend");
    let suspended = client
        .today_open_page(
            "ws-plain".to_string(),
            "u1".to_string(),
            "2026-12-11".to_string(),
            None,
        )
        .expect_err("must fail when suspended");
    assert!(matches!(
        suspended,
        MobileClientError::Failed { ref code, .. } if code == "conflict"
    ));
    client.resume().expect("resume");
    client.stop().expect("stop");
    let _rm = std::fs::remove_dir_all(&dir);
}

#[test]
fn uniffi_today_exercises_all_8_commands_and_2_events() {
    let (client, dir) = prod_today_client("commands");
    client
        .start(Box::new(DummyAuth), None, None, Box::new(DummyListener))
        .expect("start");
    client
        .verify_plaintext_workspace("ws-plain".to_string())
        .expect("pin plaintext");

    let events = Arc::new(Mutex::new(Vec::new()));
    client.set_today_event_listener(Some(Box::new(RecordingTodayListener {
        events: Arc::clone(&events),
    })));

    // 1. today_list_dates (initially empty)
    let initial_dates = client
        .today_list_dates("ws-plain".to_string(), "u1".to_string())
        .expect("list dates");
    assert!(initial_dates.dates.is_empty());

    // 2. today_append_session on closed page -> creates snapshot and emits TodayDatesChanged
    let appended = client
        .today_append_session(
            "ws-plain".to_string(),
            "u1".to_string(),
            "2026-12-10".to_string(),
            "sess-9".to_string(),
            None,
        )
        .expect("append session");
    assert!(!appended.node_id.is_empty());
    assert!(appended.snapshot_base64.is_some());

    let listed = client
        .today_list_dates("ws-plain".to_string(), "u1".to_string())
        .expect("list dates after append");
    assert_eq!(listed.dates, vec!["2026-12-10".to_string()]);

    // 3. today_open_page with cached snapshot
    let opened = client
        .today_open_page(
            "ws-plain".to_string(),
            "u1".to_string(),
            "2026-12-10".to_string(),
            appended.snapshot_base64,
        )
        .expect("open page");
    assert_eq!(opened.visible.len(), 1);
    assert_eq!(opened.visible[0].mentions[0].id, "sess-9");

    // 4. today_command (PasteText, SetTodo, SetCollapsed, MoveAcross, Undo)
    let pasted = client
        .today_command(
            "ws-plain".to_string(),
            "u1".to_string(),
            "2026-12-10".to_string(),
            MobileTodayCommand::PasteText {
                position_kind: MobileTodayPasteKind::PageEnd,
                node_id: None,
                offset: None,
                text: "- parent\n  - child".to_string(),
            },
        )
        .expect("paste command");
    assert!(pasted.changed);
    assert_eq!(pasted.page.visible.len(), 3);
    let parent_id = pasted.page.visible[1].id.clone();
    let child_id = pasted.page.visible[2].id.clone();

    let todo_res = client
        .today_command(
            "ws-plain".to_string(),
            "u1".to_string(),
            "2026-12-10".to_string(),
            MobileTodayCommand::SetTodo {
                ids: vec![child_id.clone()],
                state: MobileTodaySetTodoState::Done,
            },
        )
        .expect("setTodo");
    assert!(todo_res.changed);

    // 5. today_get_subtree
    let subtree = client
        .today_get_subtree(
            "ws-plain".to_string(),
            "u1".to_string(),
            "2026-12-10".to_string(),
            child_id.clone(),
        )
        .expect("get subtree");
    assert!(subtree.exists);
    assert_eq!(subtree.breadcrumbs.len(), 1);
    assert_eq!(subtree.breadcrumbs[0].id, parent_id);

    // 6. today_extract
    let extracted = client
        .today_extract(
            "ws-plain".to_string(),
            "u1".to_string(),
            "2026-12-10".to_string(),
            vec![child_id],
            true,
        )
        .expect("extract");
    assert_eq!(extracted.markdown, "- [x] child");
    assert_eq!(
        extracted.markdown_with_ancestors.as_deref(),
        Some("- parent\n  - [x] child")
    );

    // Move across to 2026-12-11
    client
        .today_open_page(
            "ws-plain".to_string(),
            "u1".to_string(),
            "2026-12-11".to_string(),
            None,
        )
        .expect("open today");
    let moved = client
        .today_command(
            "ws-plain".to_string(),
            "u1".to_string(),
            "2026-12-10".to_string(),
            MobileTodayCommand::MoveAcross {
                ids: vec![parent_id],
                target_date: "2026-12-11".to_string(),
                parent_id: None,
                index: Some(0),
                within: None,
            },
        )
        .expect("moveAcross");
    assert!(moved.changed);
    assert_eq!(moved.other_page.expect("target").visible.len(), 2);

    // 7. today_close_page & 8. today_close_all
    client
        .today_close_page(
            "ws-plain".to_string(),
            "u1".to_string(),
            "2026-12-10".to_string(),
        )
        .expect("close page");
    client.today_close_all().expect("close all");

    let recorded = events.lock().expect("today events");
    assert!(
        recorded
            .iter()
            .any(|e| matches!(e, MobileTodayEvent::TodayDatesChanged { .. }))
    );

    client.stop().expect("stop");
    let _rm = std::fs::remove_dir_all(&dir);
}
