use super::*;
use serde_json::json;

#[test]
fn simulator_and_emulator_capabilities_never_project_available_in_rust() {
    let meta_rows = vec![
        FlockRow {
            key: vec![json!("e"), json!("machine-mac")],
            value: Some(json!(true)),
        },
        FlockRow {
            key: vec![json!("m"), json!("machine-mac")],
            value: Some(json!({
                "name": "Mac",
                "os": "darwin",
                "protocolCapabilities": {
                    "iosSimulator": 1,
                    "androidEmulator": 1,
                }
            })),
        },
    ];
    let cat = project_rows(&meta_rows, "meta", &CatalogLabels::default());
    assert_ne!(
        cat.machine_simulators
            .as_ref()
            .and_then(|m| m.get("machine-mac"))
            .map(String::as_str),
        Some("available"),
        "machine_simulators must not project available before Rust supports iosSimulatorControl"
    );
    assert_ne!(
        cat.machine_emulators
            .as_ref()
            .and_then(|m| m.get("machine-mac"))
            .map(String::as_str),
        Some("available"),
        "machine_emulators must not project available before Rust supports androidEmulatorControl"
    );
}

#[test]
fn status_view_matches_shared_layout_golden_vectors() {
    let raw = include_str!("../../../../../../packages/shared/src/status-view/vectors/layout.json");
    let parsed: Value = serde_json::from_str(raw).expect("parse layout.json");
    let cases = parsed["cases"].as_array().expect("cases array");
    assert!(!cases.is_empty());

    for case in cases {
        let name = case["name"].as_str().unwrap_or("<unnamed>");
        let input = &case["input"];
        let sections: Vec<PinSection> = input
            .get("sections")
            .cloned()
            .map(|v| serde_json::from_value(v).expect("sections"))
            .unwrap_or_default();
        let sections_loaded = input["sectionsLoaded"].as_bool().unwrap_or(true);
        let can_manage_sections = input["canManageSections"].as_bool().unwrap_or(false);
        let now_ms = input["nowMs"].as_f64().expect("nowMs");
        let scope_hidden_counts: BTreeMap<String, usize> = input
            .get("scopeHiddenCounts")
            .and_then(|v| v.as_object())
            .map(|obj| {
                obj.iter()
                    .filter_map(|(k, v)| v.as_u64().map(|n| (k.clone(), n as usize)))
                    .collect()
            })
            .unwrap_or_default();
        let sessions: Vec<StatusViewSessionInput> = input["sessions"]
            .as_array()
            .expect("sessions array")
            .iter()
            .map(|s| {
                let last_message_at = s.get("lastMessageAt").and_then(|v| v.as_f64());
                let unread_message_at = match s.get("unreadMessageAt") {
                    Some(Value::Null) => Some(None),
                    Some(v) => Some(v.as_f64()),
                    None => None,
                };
                let activity_at = s
                    .get("activityAt")
                    .and_then(|v| v.as_f64())
                    .or(last_message_at)
                    .unwrap_or(0.0);
                StatusViewSessionInput {
                    id: s["id"].as_str().expect("id").to_string(),
                    title: s
                        .get("title")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_string(),
                    last_message_at,
                    unread_message_at,
                    activity_at,
                    last_read_at: s.get("lastReadAt").and_then(|v| v.as_f64()),
                    is_pinned: s.get("isPinned").and_then(|v| v.as_bool()).unwrap_or(false),
                    pin_section_id: s
                        .get("pinSectionId")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    order_key: s
                        .get("orderKey")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    snoozed_until: s.get("snoozedUntil").and_then(|v| v.as_f64()),
                    settled_at: s.get("settledAt").and_then(|v| v.as_f64()),
                    focus_restored_at: s.get("focusRestoredAt").and_then(|v| v.as_f64()),
                    opened_by_id: s
                        .get("openedById")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    is_working: s
                        .get("isWorking")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                    is_waiting_permission: s
                        .get("isWaitingPermission")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                    can_manage: s
                        .get("canManage")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                    can_prefer: s
                        .get("canPrefer")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                }
            })
            .collect();
        let actual = build_status_view_layout_for_scope(
            &sessions,
            &sections,
            sections_loaded,
            can_manage_sections,
            &scope_hidden_counts,
            now_ms,
        );
        let actual_json = serde_json::to_value(&actual).expect("serialize layout");
        let expected = &case["expected"];
        fn normalize_json_numbers(value: Value) -> Value {
            match value {
                Value::Number(n) => {
                    if let Some(f) = n.as_f64()
                        && f.is_finite()
                        && f.fract() == 0.0
                        && f >= i64::MIN as f64
                        && f <= i64::MAX as f64
                    {
                        Value::Number(Number::from(f as i64))
                    } else {
                        Value::Number(n)
                    }
                }
                Value::Array(items) => {
                    Value::Array(items.into_iter().map(normalize_json_numbers).collect())
                }
                Value::Object(map) => Value::Object(
                    map.into_iter()
                        .map(|(k, v)| (k, normalize_json_numbers(v)))
                        .collect(),
                ),
                other => other,
            }
        }
        assert_eq!(
            normalize_json_numbers(actual_json),
            normalize_json_numbers(expected.clone()),
            "layout golden vector mismatch for case '{name}'"
        );
    }
}

#[test]
fn status_view_rolls_up_tab_activity_and_scope_hidden_counts() {
    let make = |id: &str, user_id: Option<&str>, status: &str| -> Session {
        serde_json::from_value(json!({
            "id": id,
            "cliType": "builtin",
            "agentType": "claude",
            "resume": "r",
            "machineId": "m1",
            "title": id,
            "status": status,
            "archived": false,
            "pinned": false,
            "userId": user_id,
            "projectId": "m1:repo:a",
            "createdAt": "2026-11-01T00:00:00Z"
        }))
        .expect("session fixture")
    };
    let mut root_waiting = make("root-wait", Some("alice"), "idle");
    let mut tab_wait = make("tab-wait", Some("alice"), "idle");
    tab_wait.parent_session_id = Some("root-wait".to_string());
    tab_wait.awaiting_user_since = Some(Number::from(5_000));
    tab_wait.created_at = "2026-11-02T00:00:00Z".to_string();
    root_waiting.snoozed_until = Some(Number::from(99_999_999_999_999i64));

    let mut root_working = make("root-work", Some("alice"), "processing");
    root_working.last_message_at = None;
    let mut tab_newer = make("tab-newer", Some("alice"), "queued");
    tab_newer.parent_session_id = Some("root-work".to_string());
    tab_newer.last_message_at = Some(Number::from(2_000));

    let mut bob_pin = make("bob-pin", Some("bob"), "idle");
    bob_pin.pinned = true;
    let mut alice_follow = make("alice-follow", Some("alice"), "idle");
    alice_follow.opened_by_session_id = Some("bob-pin".to_string());
    let mut bob_follow = make("bob-follow", Some("bob"), "idle");
    bob_follow.opened_by_session_id = Some("bob-pin".to_string());
    let no_owner = make("no-owner", None, "idle");

    let catalog = Catalog {
        sessions: vec![
            root_waiting,
            tab_wait,
            root_working,
            tab_newer,
            bob_pin,
            alice_follow,
            bob_follow,
            no_owner,
        ],
        ..Catalog::default()
    };
    let view = build_catalog_status_view(
        &catalog,
        &StatusViewContext {
            now_ms: 1_800_000_000_000,
            current_user_id: Some("alice"),
            sections_loaded: true,
            can_manage_workspace: true,
            can_prefer: true,
            presence_entries: &[],
        },
    );
    // Tab awaiting_user_since promotes snoozed root to Focus.
    assert!(view.team.focus.iter().any(|r| r.id == "root-wait"));
    // "processing" counts as working and tab max combines with root createdAt fallback.
    let work_row = view
        .team
        .focus
        .iter()
        .find(|r| r.id == "root-work")
        .unwrap();
    assert!(work_row.activity_at > 2_000.0);
    // Missing userId is NOT mine.
    assert!(!view.mine.focus.iter().any(|r| r.id == "no-owner"));
    // scopeHiddenCounts counts bob-pin and bob-follow from resolved team layout.
    assert_eq!(view.mine.pinned.first().map(|s| s.hidden_count), Some(2));
}
