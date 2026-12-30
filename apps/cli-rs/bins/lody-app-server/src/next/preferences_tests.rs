use super::*;
use serde_json::json;

fn session_scope(id: &str) -> PreferenceScope {
    PreferenceScope::Session {
        session_id: SessionId(id.to_owned()),
    }
}

fn sample_meta() -> Map<String, Value> {
    json!({
        "title": "Auto title",
        "titleSource": "agent",
        "isPinned": false,
        "isArchived": false,
    })
    .as_object()
    .expect("meta map")
    .clone()
}

#[test]
fn rejects_unknown_keys_credentials_and_forged_ownership() {
    for raw in [
        json!({ "op": "list", "scope": { "kind": "host" }, "workspaceId": "lw_other" }),
        json!({ "op": "list", "scope": { "kind": "host" }, "keys": ["apiKey"] }),
        json!({ "op": "list", "scope": { "kind": "host" }, "keys": ["auth.token"] }),
        json!({ "op": "list", "scope": { "kind": "host" }, "keys": ["setting.arbitrary"] }),
        json!({ "op": "list", "scope": { "kind": "host" }, "limit": 0 }),
        json!({ "op": "list", "scope": { "kind": "host" }, "limit": 51 }),
        json!({ "op": "list", "scope": { "kind": "session", "sessionId": " s1" } }),
        json!({ "op": "list", "scope": { "kind": "project", "projectId": "p\u{0000}1" } }),
        json!({
            "op": "change",
            "scope": { "kind": "host" },
            "changes": [{ "key": "conversationSearch.enabled", "mode": "set", "value": true, "secret": "x" }]
        }),
        json!({
            "op": "change",
            "scope": { "kind": "session", "sessionId": "s1" },
            "machineId": "other",
            "changes": []
        }),
    ] {
        assert!(
            parse::<PreferenceRequest>(raw.clone()).is_err() || {
                let parsed: PreferenceRequest = parse(raw).expect("parsed");
                match parsed {
                    PreferenceRequest::List { scope, limit, .. } => {
                        scope.validate().is_err()
                            || limit.is_some_and(|n| !(1..=MAX_LIMIT).contains(&usize::from(n)))
                    }
                    PreferenceRequest::Change { scope, changes } => {
                        scope.validate().is_err() || validate_changes(&scope, changes).is_err()
                    }
                }
            }
        );
    }
}

#[test]
fn enforces_scope_matching_readonly_cas_requirements_and_value_bounds() {
    let meta = sample_meta();
    let title_ver = field_version(
        PreferenceKey::SessionTitle,
        &session_field_state(PreferenceKey::SessionTitle, &meta),
    )
    .expect("title version");
    let pin_ver = field_version(
        PreferenceKey::SessionIsPinned,
        &session_field_state(PreferenceKey::SessionIsPinned, &meta),
    )
    .expect("pin version");

    // Host key forbids expectedVersion because search.rs writes unconditionally.
    assert_eq!(
        validate_changes(
            &PreferenceScope::Host {},
            vec![PreferenceChange::Set {
                key: PreferenceKey::ConversationSearchEnabled,
                value: json!(false),
                expected_version: Some(title_ver.clone()),
            }],
        ),
        Err(Error::InvalidRequest)
    );
    assert!(
        validate_changes(
            &PreferenceScope::Host {},
            vec![PreferenceChange::Clear {
                key: PreferenceKey::ConversationSearchEnabled,
                expected_version: None,
            }],
        )
        .is_ok()
    );

    // Unsupported scopes fail explicitly with Unsupported.
    for scope in [
        PreferenceScope::Workspace {},
        PreferenceScope::Machine {},
        PreferenceScope::Project {
            project_id: "p1".to_owned(),
        },
    ] {
        assert_eq!(
            validate_changes(
                &scope,
                vec![PreferenceChange::Set {
                    key: PreferenceKey::ConversationSearchEnabled,
                    value: json!(true),
                    expected_version: None,
                }],
            ),
            Err(Error::Unsupported)
        );
        assert!(scope_gap(&scope).is_some());
    }

    // Session keys require CAS version, reject read-only, reject cross-scope, reject bad titles.
    let sscope = session_scope("s1");
    assert_eq!(
        validate_changes(
            &sscope,
            vec![PreferenceChange::Set {
                key: PreferenceKey::SessionTitle,
                value: json!("New"),
                expected_version: None,
            }],
        ),
        Err(Error::InvalidRequest)
    );
    assert_eq!(
        validate_changes(
            &sscope,
            vec![PreferenceChange::Clear {
                key: PreferenceKey::SessionTitle,
                expected_version: Some(title_ver.clone()),
            }],
        ),
        Err(Error::InvalidRequest)
    );
    assert_eq!(
        validate_changes(
            &sscope,
            vec![PreferenceChange::Set {
                key: PreferenceKey::SessionIsArchived,
                value: json!(true),
                expected_version: Some(pin_ver.clone()),
            }],
        ),
        Err(Error::InvalidRequest)
    );
    assert_eq!(
        validate_changes(
            &sscope,
            vec![PreferenceChange::Set {
                key: PreferenceKey::SessionTitleSource,
                value: json!("user"),
                expected_version: Some(pin_ver.clone()),
            }],
        ),
        Err(Error::InvalidRequest)
    );
    assert_eq!(
        validate_changes(
            &sscope,
            vec![PreferenceChange::Set {
                key: PreferenceKey::ConversationSearchEnabled,
                value: json!(false),
                expected_version: None,
            }],
        ),
        Err(Error::InvalidRequest)
    );
    for bad_title in [
        "   ".to_owned(),
        "a".repeat(201),
        "中".repeat(86),
        "bad\ntitle".to_owned(),
    ] {
        assert_eq!(
            validate_changes(
                &sscope,
                vec![PreferenceChange::Set {
                    key: PreferenceKey::SessionTitle,
                    value: json!(bad_title),
                    expected_version: Some(title_ver.clone()),
                }],
            ),
            Err(Error::InvalidRequest)
        );
    }

    // Duplicate key in a single atomic batch is rejected.
    assert_eq!(
        validate_changes(
            &sscope,
            vec![
                PreferenceChange::Set {
                    key: PreferenceKey::SessionIsPinned,
                    value: json!(true),
                    expected_version: Some(pin_ver.clone()),
                },
                PreferenceChange::Clear {
                    key: PreferenceKey::SessionIsPinned,
                    expected_version: Some(pin_ver),
                },
            ],
        ),
        Err(Error::InvalidRequest)
    );
}

#[test]
fn cursor_binds_scope_and_selected_keys_and_session_patch_enforces_cas() {
    let sscope = session_scope("s1");
    let all = select_keys(&sscope, None).expect("all keys");
    let subset = select_keys(&sscope, Some(&[PreferenceKey::SessionTitle])).expect("subset");
    let d_all = scope_fingerprint(&sscope, &all).expect("digest all");
    let cursor = encode_cursor(&d_all, 2);
    assert_eq!(decode_cursor(&cursor, &d_all, all.len()), Ok(2));

    let d_other_scope = scope_fingerprint(&session_scope("s2"), &all).expect("digest s2");
    assert_eq!(
        decode_cursor(&cursor, &d_other_scope, all.len()),
        Err(Error::Stale)
    );
    let d_subset = scope_fingerprint(&sscope, &subset).expect("digest subset");
    assert_eq!(
        decode_cursor(&cursor, &d_subset, subset.len()),
        Err(Error::Stale)
    );
    assert_eq!(
        decode_cursor("p1:nothex:0", &d_all, all.len()),
        Err(Error::InvalidRequest)
    );

    // Matching CAS builds minimal patch; stale CAS returns conflict with no patch.
    let meta = sample_meta();
    let title_ver = field_version(
        PreferenceKey::SessionTitle,
        &session_field_state(PreferenceKey::SessionTitle, &meta),
    )
    .expect("title ver");
    let pin_ver = field_version(
        PreferenceKey::SessionIsPinned,
        &session_field_state(PreferenceKey::SessionIsPinned, &meta),
    )
    .expect("pin ver");

    let changes = validate_changes(
        &sscope,
        vec![
            PreferenceChange::Set {
                key: PreferenceKey::SessionTitle,
                value: json!("  Auto title  "),
                expected_version: Some(title_ver.clone()),
            },
            PreferenceChange::Set {
                key: PreferenceKey::SessionIsPinned,
                value: json!(true),
                expected_version: Some(pin_ver.clone()),
            },
        ],
    )
    .expect("valid changes");
    let (conflict, patch) = compute_session_patch(&meta, &changes).expect("patch");
    assert!(!conflict);
    assert_eq!(patch.get("title"), None);
    assert_eq!(patch.get("titleSource"), Some(&json!("user")));
    assert_eq!(patch.get("isPinned"), Some(&json!(true)));

    let mut mutated = meta;
    mutated.insert("isPinned".to_owned(), json!(true));
    let (conflict, patch) = compute_session_patch(&mutated, &changes).expect("stale patch");
    assert!(conflict);
    assert!(patch.is_empty());

    // Host entry reports unconditional local store honestly.
    let host_entry = build_host_search_entry(false);
    assert_eq!(host_entry.explicit, None);
    assert_eq!(host_entry.effective, json!(false));
    assert!(!host_entry.cas_supported);
    assert_eq!(host_entry.version, None);
    assert_eq!(host_entry.sync, "localOnly");
    assert_eq!(host_entry.source, "hostStore");
}
