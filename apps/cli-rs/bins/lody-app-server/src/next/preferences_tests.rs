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

    // Workspace scope now exposes self-only `workspace.gitIdentity` with CAS.
    let ws_scope = PreferenceScope::Workspace {};
    assert_eq!(
        validate_changes(
            &ws_scope,
            vec![PreferenceChange::Set {
                key: PreferenceKey::ConversationSearchEnabled,
                value: json!(true),
                expected_version: None,
            }],
        ),
        Err(Error::InvalidRequest)
    );
    assert_eq!(
        validate_changes(
            &ws_scope,
            vec![PreferenceChange::Set {
                key: PreferenceKey::WorkspaceGitIdentity,
                value: json!({ "mode": "auto" }),
                expected_version: None,
            }],
        ),
        Err(Error::InvalidRequest)
    );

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

#[test]
fn project_and_machine_default_mcp_real_storage_cas_precedence_and_unknown_fields() {
    let hub = LoroEngineHub::in_memory(lody_ports::MachineId("m-1".into()));
    let ws = WorkspaceId("lw_pref".into());
    let wf_room = workspace_flock_room(&ws);
    let mf_room = machine_flock_room(&ws, "m-1");
    let proj_key = local_project_mcp_key("m-1", "p-1").expect("project key");
    assert_eq!(proj_key, r#"["v1","local","m-1","p-1"]"#);

    hub.flock_put(
        &ws,
        &wf_room,
        &["mcpServer", "m1"],
        &json!({ "id": "m1", "name": "One", "enabledByDefault": true }),
    )
    .expect("seed m1");
    hub.flock_put(
        &ws,
        &wf_room,
        &["mcpServer", "m2"],
        &json!({ "id": "m2", "name": "Two", "enabledByDefault": false }),
    )
    .expect("seed m2");

    // 1. Default precedence falls back to enabledByDefault (["m1"]).
    let initial_machine = build_mcp_default_entry(&hub, &ws, "m-1", None).expect("machine init");
    assert_eq!(initial_machine.explicit, None);
    assert_eq!(initial_machine.effective, json!(["m1"]));
    assert_eq!(initial_machine.source, "default");
    let m_ver0 = initial_machine.version.expect("machine version");

    // 2. Reject unknown MCP server IDs without writing.
    let bad_change = ValidatedChange {
        key: PreferenceKey::MachineDefaultMcpServerIds,
        op: NormalizedOp::Set(json!(["ghost"])),
        expected_version: Some(m_ver0.clone()),
    };
    assert_eq!(
        apply_mcp_default_cas(McpDefaultWrite {
            hub: &hub,
            ws: &ws,
            machine_id: "m-1",
            project_id: None,
            change: &bad_change,
        }),
        Err(Error::InvalidRequest)
    );

    // 3. Machine override applies via CAS and is inherited by project scope.
    let set_machine = ValidatedChange {
        key: PreferenceKey::MachineDefaultMcpServerIds,
        op: NormalizedOp::Set(json!(["m2"])),
        expected_version: Some(m_ver0.clone()),
    };
    assert_eq!(
        apply_mcp_default_cas(McpDefaultWrite {
            hub: &hub,
            ws: &ws,
            machine_id: "m-1",
            project_id: None,
            change: &set_machine,
        })
        .expect("set machine"),
        "applied"
    );
    let inherited = build_mcp_default_entry(&hub, &ws, "m-1", Some("p-1")).expect("proj inherit");
    assert_eq!(inherited.explicit, None);
    assert_eq!(inherited.effective, json!(["m2"]));
    assert_eq!(inherited.source, "machine");
    let p_ver0 = inherited.version.expect("project version");

    // Stale machine write returns conflict without clobbering.
    assert_eq!(
        apply_mcp_default_cas(McpDefaultWrite {
            hub: &hub,
            ws: &ws,
            machine_id: "m-1",
            project_id: None,
            change: &set_machine,
        })
        .expect("stale machine"),
        "conflict"
    );

    // 4. Preserve unknown fields on project override update.
    hub.flock_put(
        &ws,
        &wf_room,
        &["projectMcpDefault", &proj_key],
        &json!({ "ids": ["m1"], "futureField": { "keep": 7 } }),
    )
    .expect("seed futureField");
    let stale_proj = ValidatedChange {
        key: PreferenceKey::ProjectDefaultMcpServerIds,
        op: NormalizedOp::Set(json!(["m2"])),
        expected_version: Some(p_ver0),
    };
    assert_eq!(
        apply_mcp_default_cas(McpDefaultWrite {
            hub: &hub,
            ws: &ws,
            machine_id: "m-1",
            project_id: Some("p-1"),
            change: &stale_proj,
        })
        .expect("stale project"),
        "conflict"
    );
    let cur_proj = build_mcp_default_entry(&hub, &ws, "m-1", Some("p-1")).expect("cur proj");
    let p_ver1 = cur_proj.version.expect("proj ver1");
    let set_proj = ValidatedChange {
        key: PreferenceKey::ProjectDefaultMcpServerIds,
        op: NormalizedOp::Set(json!(["m1", "m2"])),
        expected_version: Some(p_ver1),
    };
    assert_eq!(
        apply_mcp_default_cas(McpDefaultWrite {
            hub: &hub,
            ws: &ws,
            machine_id: "m-1",
            project_id: Some("p-1"),
            change: &set_proj,
        })
        .expect("update proj"),
        "applied"
    );
    let stored = hub
        .flock_get_optional(&ws, &wf_room, &["projectMcpDefault", &proj_key])
        .expect("read stored")
        .expect("exists");
    assert_eq!(stored["ids"], json!(["m1", "m2"]));
    assert_eq!(stored["futureField"]["keep"], json!(7));

    // 5. Clear removes only `ids`, preserves unknown sibling fields, and restores inheritance.
    let updated_proj = build_mcp_default_entry(&hub, &ws, "m-1", Some("p-1")).expect("after upd");
    let clear_proj = ValidatedChange {
        key: PreferenceKey::ProjectDefaultMcpServerIds,
        op: NormalizedOp::Clear,
        expected_version: updated_proj.version,
    };
    assert_eq!(
        apply_mcp_default_cas(McpDefaultWrite {
            hub: &hub,
            ws: &ws,
            machine_id: "m-1",
            project_id: Some("p-1"),
            change: &clear_proj,
        })
        .expect("clear proj"),
        "applied"
    );
    let after_clear = hub
        .flock_get_optional(&ws, &wf_room, &["projectMcpDefault", &proj_key])
        .expect("after clear")
        .expect("unknown fields retained");
    assert!(after_clear.get("ids").is_none());
    assert_eq!(after_clear["futureField"]["keep"], json!(7));
    assert!(
        hub.flock_get_optional(&ws, &mf_room, &["mcpDefault"])
            .expect("machine still present")
            .is_some()
    );
    let restored = build_mcp_default_entry(&hub, &ws, "m-1", Some("p-1")).expect("restored");
    assert_eq!(restored.explicit, None);
    assert_eq!(restored.effective, json!(["m2"]));
    assert_eq!(restored.source, "machine");

    // Clearing a machine record that only stores `ids` deletes the key cleanly.
    let cur_machine = build_mcp_default_entry(&hub, &ws, "m-1", None).expect("cur machine");
    let clear_machine = ValidatedChange {
        key: PreferenceKey::MachineDefaultMcpServerIds,
        op: NormalizedOp::Clear,
        expected_version: cur_machine.version,
    };
    assert_eq!(
        apply_mcp_default_cas(McpDefaultWrite {
            hub: &hub,
            ws: &ws,
            machine_id: "m-1",
            project_id: None,
            change: &clear_machine,
        })
        .expect("clear machine"),
        "applied"
    );
    assert!(
        hub.flock_get_optional(&ws, &mf_room, &["mcpDefault"])
            .expect("machine cleared")
            .is_none()
    );
}

#[test]
fn project_query_error_isolates_auth_and_inactive_workspace_errors() {
    assert_eq!(
        project_query_error(PortError::new(
            PortErrorKind::NotFound,
            "inactive workspace"
        )),
        Error::Unauthorized
    );
    assert_eq!(
        project_query_error(PortError::new(PortErrorKind::Unauthorized, "revoked")),
        Error::Unauthorized
    );
    assert_eq!(
        project_query_error(PortError::new(PortErrorKind::Forbidden, "denied")),
        Error::Unauthorized
    );
    assert_eq!(
        project_query_error(PortError::new(PortErrorKind::EntitlementReadOnly, "ro")),
        Error::Unauthorized
    );
    assert_eq!(
        project_query_error(PortError::new(PortErrorKind::InvalidInput, "bad")),
        Error::InvalidRequest
    );
    assert_eq!(
        project_query_error(PortError::new(PortErrorKind::Unavailable, "down")),
        Error::Busy
    );
    assert_eq!(
        project_query_error(PortError::new(PortErrorKind::Conflict, "conflict")),
        Error::Busy
    );
    assert_eq!(
        project_query_error(PortError::new(PortErrorKind::Internal, "boom")),
        Error::Unconfirmed
    );
    assert_eq!(
        project_query_error(PortError::new(PortErrorKind::Timeout, "timeout")),
        Error::Unconfirmed
    );
}

#[test]
fn verify_project_registered_in_hub_rejects_unloaded_missing_mismatched_and_deleted() {
    let hub = LoroEngineHub::in_memory(lody_ports::MachineId("m-1".into()));
    let ws = WorkspaceId("lw_proj_auth".into());
    let mf_room = machine_flock_room(&ws, "m-1");

    // Unloaded namespace fails closed without creating storage.
    assert_eq!(
        verify_project_registered_in_hub(&hub, &ws, "m-1", "p-1"),
        Err(Error::Unauthorized)
    );
    assert!(!hub.has_namespace_loaded_or_on_disk(&ws));

    // Loaded namespace without matching localProject row fails closed.
    hub.flock_put(
        &ws,
        &mf_room,
        &["localProject", "p-other"],
        &json!({
            "id": "p-other",
            "name": "Other",
            "rootPath": "/tmp/other"
        }),
    )
    .expect("seed other");
    assert_eq!(
        verify_project_registered_in_hub(&hub, &ws, "m-1", "p-1"),
        Err(Error::Unauthorized)
    );

    // Malformed or mismatched project id rows fail closed.
    hub.flock_put(
        &ws,
        &mf_room,
        &["localProject", "p-bad"],
        &json!({ "name": "Bad" }),
    )
    .expect("seed malformed");
    assert_eq!(
        verify_project_registered_in_hub(&hub, &ws, "m-1", "p-bad"),
        Err(Error::Unauthorized)
    );
    hub.flock_put(
        &ws,
        &mf_room,
        &["localProject", "p-mismatch"],
        &json!({ "id": "p-other", "name": "Mismatch", "rootPath": "/tmp/m" }),
    )
    .expect("seed mismatch");
    assert_eq!(
        verify_project_registered_in_hub(&hub, &ws, "m-1", "p-mismatch"),
        Err(Error::Unauthorized)
    );

    // Valid registered project passes until removed.
    hub.flock_put(
        &ws,
        &mf_room,
        &["localProject", "p-1"],
        &json!({ "id": "p-1", "name": "Repo", "rootPath": "/tmp/repo" }),
    )
    .expect("seed p-1");
    assert_eq!(
        verify_project_registered_in_hub(&hub, &ws, "m-1", "p-1"),
        Ok(())
    );
    hub.flock_delete(&ws, &mf_room, &["localProject", "p-1"])
        .expect("delete p-1");
    assert_eq!(
        verify_project_registered_in_hub(&hub, &ws, "m-1", "p-1"),
        Err(Error::Unauthorized)
    );
}

#[test]
fn scan_workspace_mcp_servers_enforces_row_and_byte_budgets() {
    let hub = LoroEngineHub::in_memory(lody_ports::MachineId("m-1".into()));
    let ws = WorkspaceId("lw_mcp_bound".into());
    let wf_room = workspace_flock_room(&ws);
    for (id, enabled) in [("s1", true), ("s2", false)] {
        hub.flock_put(
            &ws,
            &wf_room,
            &["mcpServer", id],
            &json!({ "id": id, "enabledByDefault": enabled }),
        )
        .expect("seed mcp server");
    }
    let (avail, defaults) =
        scan_workspace_mcp_servers_bounded(&hub, &ws, 2, 1024).expect("exact limit succeeds");
    assert_eq!(avail.len(), 2);
    assert_eq!(defaults, vec!["s1".to_owned()]);
    assert_eq!(
        scan_workspace_mcp_servers_bounded(&hub, &ws, 1, 1024).err(),
        Some(Error::Busy)
    );
    assert_eq!(
        scan_workspace_mcp_servers_bounded(&hub, &ws, 10, 32).err(),
        Some(Error::Busy)
    );
}

#[test]
fn verify_local_namespace_loaded_rejects_unloaded_without_creating_storage() {
    let hub = LoroEngineHub::in_memory(lody_ports::MachineId("m-1".into()));
    let ws = WorkspaceId("lw_unloaded_machine".into());
    assert_eq!(
        verify_local_namespace_loaded(&hub, &ws),
        Err(Error::Unauthorized)
    );
    assert!(!hub.has_namespace_loaded_or_on_disk(&ws));
}

#[test]
fn workspace_git_identity_validation_isolation_cas_compat_and_clear() {
    let ws_scope = PreferenceScope::Workspace {};
    let ver0 = field_version(PreferenceKey::WorkspaceGitIdentity, &Value::Null).expect("ver0");

    // Reject forged userId, unknown fields, non-custom customName/Email, and bad custom fields.
    for bad in [
        json!({ "mode": "auto", "userId": "other" }),
        json!({ "mode": "d" }),
        json!({ "mode": "account", "customName": "Alice" }),
        json!({ "mode": "github_noreply", "customEmail": "a@example.com" }),
        json!({ "mode": "custom", "customName": "Alice" }),
        json!({ "mode": "custom", "customName": "Alice", "customEmail": "local@lody.local" }),
        json!({ "mode": "custom", "customName": "Alice", "customEmail": "a@missing-email.lody.invalid" }),
        json!({ "mode": "custom", "customName": "Bad\nName", "customEmail": "a@example.com" }),
        json!({ "mode": "custom", "customName": "Alice", "customEmail": "bad\temail@example.com" }),
        json!({ "mode": "custom", "customName": "a".repeat(257), "customEmail": "a@example.com" }),
    ] {
        assert_eq!(
            validate_changes(
                &ws_scope,
                vec![PreferenceChange::Set {
                    key: PreferenceKey::WorkspaceGitIdentity,
                    value: bad,
                    expected_version: Some(ver0.clone()),
                }],
            ),
            Err(Error::InvalidRequest)
        );
    }

    let hub = LoroEngineHub::in_memory(lody_ports::MachineId("m-1".into()));
    let ws = WorkspaceId("lw_git_id".into());
    let wf_room = workspace_flock_room(&ws);

    // Invalid owner userId fails closed without touching storage.
    assert_eq!(
        build_git_identity_entry(&hub, &ws, " u_bad"),
        Err(Error::Unauthorized)
    );
    assert_eq!(
        apply_git_identity_cas(
            &hub,
            &ws,
            "",
            &ValidatedChange {
                key: PreferenceKey::WorkspaceGitIdentity,
                op: NormalizedOp::Clear,
                expected_version: Some(ver0.clone()),
            },
            100,
        ),
        Err(Error::Unauthorized)
    );

    // Default state when unset; stale set returns conflict without creating a room.
    let init = build_git_identity_entry(&hub, &ws, "u-self").expect("init");
    assert_eq!(init.explicit, None);
    assert_eq!(init.source, "default");
    assert_eq!(
        init.effective,
        json!({ "mode": "auto", "overrideMyMachine": false, "updatedAt": 0 })
    );
    assert_eq!(init.version.as_deref(), Some(ver0.as_str()));
    assert_eq!(init.persistence, "workspaceFlock");
    assert_eq!(init.sync, "workspaceFlock");
    assert_eq!(init.effect, "nextTurn");

    let custom_val = validate_git_identity_input(&json!({
        "mode": "custom",
        "overrideMyMachine": true,
        "customName": "  Alice  ",
        "customEmail": "  alice@example.com  ",
    }))
    .expect("valid custom");
    let stale_change = ValidatedChange {
        key: PreferenceKey::WorkspaceGitIdentity,
        op: NormalizedOp::Set(custom_val.clone()),
        expected_version: Some("0".repeat(64)),
    };
    assert_eq!(
        apply_git_identity_cas(&hub, &ws, "u-self", &stale_change, 1_000).expect("stale"),
        "conflict"
    );
    assert!(
        hub.flock_get_optional(&ws, &wf_room, &["gitId", "u-self"])
            .is_err()
            || hub
                .flock_get_optional(&ws, &wf_room, &["gitId", "u-self"])
                .expect("read")
                .is_none()
    );

    // Seed another member's row to verify isolation.
    hub.flock_put(
        &ws,
        &wf_room,
        &["gitId", "u-other"],
        &json!({ "m": "a", "u": 42 }),
    )
    .expect("seed other");

    // Seed existing compact TS row with unknown sibling field for self.
    hub.flock_put(
        &ws,
        &wf_room,
        &["gitId", "u-self"],
        &json!({ "m": "gh", "u": 50, "futureField": { "keep": true } }),
    )
    .expect("seed self");
    let loaded = build_git_identity_entry(&hub, &ws, "u-self").expect("loaded");
    assert_eq!(loaded.source, "explicit");
    assert_eq!(
        loaded.effective,
        json!({ "mode": "github_noreply", "overrideMyMachine": false, "updatedAt": 50 })
    );
    let ver1 = loaded.version.expect("ver1");

    // Set custom identity with matching CAS: writes compact format and keeps unknown field.
    let set_custom = ValidatedChange {
        key: PreferenceKey::WorkspaceGitIdentity,
        op: NormalizedOp::Set(custom_val),
        expected_version: Some(ver1),
    };
    assert_eq!(
        apply_git_identity_cas(&hub, &ws, "u-self", &set_custom, 1_234).expect("set custom"),
        "applied"
    );
    let stored = hub
        .flock_get_optional(&ws, &wf_room, &["gitId", "u-self"])
        .expect("read stored")
        .expect("exists");
    assert_eq!(
        stored,
        json!({
            "m": "c",
            "o": true,
            "n": "Alice",
            "e": "alice@example.com",
            "u": 1_234,
            "futureField": { "keep": true },
        })
    );
    let parsed_back =
        normalize_member_git_identity_preference(&stored).expect("runtime parses row");
    assert_eq!(parsed_back.mode, GitCommitIdentityMode::Custom);
    assert!(parsed_back.override_my_machine);
    assert_eq!(parsed_back.custom_name.as_deref(), Some("Alice"));
    assert_eq!(
        parsed_back.custom_email.as_deref(),
        Some("alice@example.com")
    );
    assert_eq!(parsed_back.updated_at, 1_234);

    // Repeating identical semantic values returns unchanged without bumping timestamp.
    let after_set = build_git_identity_entry(&hub, &ws, "u-self").expect("after set");
    let ver2 = after_set.version.expect("ver2");
    assert_eq!(
        apply_git_identity_cas(
            &hub,
            &ws,
            "u-self",
            &ValidatedChange {
                key: PreferenceKey::WorkspaceGitIdentity,
                op: NormalizedOp::Set(json!({
                    "mode": "custom",
                    "overrideMyMachine": true,
                    "customName": "Alice",
                    "customEmail": "alice@example.com",
                })),
                expected_version: Some(ver2.clone()),
            },
            9_999,
        )
        .expect("unchanged"),
        "unchanged"
    );
    assert_eq!(
        hub.flock_get_optional(&ws, &wf_room, &["gitId", "u-self"])
            .expect("read after unchanged")
            .expect("exists")["u"],
        json!(1_234)
    );

    // Clear removes self row cleanly, restores default, and leaves other member untouched.
    assert_eq!(
        apply_git_identity_cas(
            &hub,
            &ws,
            "u-self",
            &ValidatedChange {
                key: PreferenceKey::WorkspaceGitIdentity,
                op: NormalizedOp::Clear,
                expected_version: Some(ver2),
            },
            2_000,
        )
        .expect("clear"),
        "applied"
    );
    assert!(
        hub.flock_get_optional(&ws, &wf_room, &["gitId", "u-self"])
            .expect("read cleared")
            .is_none()
    );
    assert_eq!(
        hub.flock_get_optional(&ws, &wf_room, &["gitId", "u-other"])
            .expect("other untouched"),
        Some(json!({ "m": "a", "u": 42 }))
    );
    let reset = build_git_identity_entry(&hub, &ws, "u-self").expect("reset");
    assert_eq!(reset.explicit, None);
    assert_eq!(reset.source, "default");
    assert_eq!(reset.version.as_deref(), Some(ver0.as_str()));

    // Corrupt stored row falls back to default on read while retaining raw hash for CAS recovery.
    hub.flock_put(&ws, &wf_room, &["gitId", "u-self"], &json!("corrupt"))
        .expect("seed corrupt");
    let corrupt_entry = build_git_identity_entry(&hub, &ws, "u-self").expect("corrupt read");
    assert_eq!(corrupt_entry.explicit, None);
    assert_eq!(corrupt_entry.source, "default");
    assert_eq!(
        corrupt_entry.version.as_deref(),
        Some(
            field_version(PreferenceKey::WorkspaceGitIdentity, &json!("corrupt"))
                .expect("corrupt ver")
                .as_str()
        )
    );
    assert_eq!(
        apply_git_identity_cas(
            &hub,
            &ws,
            "u-self",
            &ValidatedChange {
                key: PreferenceKey::WorkspaceGitIdentity,
                op: NormalizedOp::Clear,
                expected_version: corrupt_entry.version,
            },
            3_000,
        )
        .expect("clear corrupt"),
        "applied"
    );
    assert!(
        hub.flock_get_optional(&ws, &wf_room, &["gitId", "u-self"])
            .expect("cleared corrupt")
            .is_none()
    );
}
