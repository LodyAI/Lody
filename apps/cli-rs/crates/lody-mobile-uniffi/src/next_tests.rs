use super::*;
use lody_app_protocol::next as wire;

const SCOPE: u32 = 42;
const WORKSPACE: &str = "lw_mobile_next";
const MACHINE: &str = "m_mobile_1";
const SESSION: &str = "s_mobile_1";

const CAPS: MobileNextCapabilities = MobileNextCapabilities {
    history: true,
    input_submit: true,
    input_receipt: true,
    turn_stop: true,
    view_delta: Some(1),
};

fn through_ffi<T>(value: T) -> T
where
    T: uniffi::Lower<crate::UniFfiTag> + uniffi::Lift<crate::UniFfiTag>,
{
    let mut bytes = Vec::new();
    <T as uniffi::Lower<crate::UniFfiTag>>::write(value, &mut bytes);
    let mut cursor = bytes.as_slice();
    let result = <T as uniffi::Lift<crate::UniFfiTag>>::try_read(&mut cursor).unwrap();
    assert!(cursor.is_empty());
    result
}

fn frame(value: &impl serde::Serialize) -> Vec<u8> {
    wire::encode(value, wire::MESSAGE_BYTES).unwrap()
}

fn page_info() -> wire::PageInfo {
    wire::PageInfo {
        before: None,
        after: None,
        consistency: wire::Consistency::Snapshot,
        coverage: wire::Coverage::Complete,
        sync: wire::Sync::Local,
        coverage_reason: None,
        anchor: None,
        sync_detail: None,
    }
}

fn single_row_page(revision: u32, id: &str, version: u32, detail: wire::RowDetail) -> wire::Page {
    wire::Page {
        revision: wire::Revision(revision),
        items: vec![wire::Message {
            id: wire::TurnId(id.to_owned()),
            version: wire::Revision(version),
            body: String::new(),
            detail: Some(detail),
        }],
        info: page_info(),
    }
}

fn snapshot_reply(id: u32, page: wire::Page, push: Option<wire::Push>) -> Vec<u8> {
    frame(&wire::Reply {
        id,
        result: wire::Snapshot {
            scope_id: wire::ScopeId(SCOPE),
            push,
            page,
        },
    })
}

fn nav_list() -> Box<wire::NavigationList> {
    Box::new(wire::NavigationList::Active {
        scope: wire::NavigationScope::Mine,
        owners: None,
        machines: None,
        projects: None,
        group_by: wire::NavigationGroupBy::Status,
        zone: "UTC".to_owned(),
        search: None,
    })
}

fn sample_nav_group() -> wire::NavGroupDetail {
    wire::NavGroupDetail {
        key: "focus".to_owned(),
        kind: wire::NavGroupKind::Focus,
        label: "Focus".to_owned(),
        count: 3,
        count_kind: wire::NavCountKind::Exact,
        collapsed_by_default: Some(false),
        machine_id: None,
        local_project_id: None,
        repo_full_name: None,
        pin_section_id: None,
        order_key: Some("a0".to_owned()),
        has_waiting_permission: Some(true),
        has_unread: Some(false),
        can_manage: Some(true),
    }
}

fn sample_nav_session() -> wire::NavSessionDetail {
    wire::NavSessionDetail {
        id: SESSION.to_owned(),
        kind: wire::NavSidebarItemKind::Local,
        title: "Refactor protocol".to_owned(),
        group_key: "focus".to_owned(),
        section_label: None,
        subtitle: Some("lody".to_owned()),
        repo_full_name: None,
        repo_provider: None,
        branch_name: Some("lody-next".to_owned()),
        machine_id: Some(MACHINE.to_owned()),
        machine_name: Some("dev".to_owned()),
        local_project_id: None,
        history_backend: Some(wire::NavHistoryBackend::Loro),
        latest_message_at: 1_700_000_000_000,
        opened_by_session_id: None,
        opener_root_session_id: None,
        opened_by_row_session_id: None,
        has_children: false,
        child_count: None,
        child_count_kind: None,
        is_pinned: Some(true),
        follows_parent: None,
        placeholder_for_id: None,
        placeholder_parent_row_id: None,
        order_key: None,
        snoozed_until: None,
        settled_at: None,
        focus_restored_at: None,
        last_read_at: None,
        is_working: Some(false),
        has_unread_messages: Some(true),
        is_offline: None,
        is_waiting_permission: Some(false),
        has_failed_turn: None,
        delivery_stalled: None,
        woken: None,
        idle: Some(true),
        tab_summary: None,
        folded_activity: None,
        pr: None,
        diff_stats: None,
        owner: None,
        is_worktree: None,
        external_history_provider: None,
        sharing: None,
        project_group: None,
        can_manage: Some(true),
        can_prefer: None,
        read_only: Some(false),
    }
}

fn sample_nav_locate() -> wire::NavLocateDetail {
    wire::NavLocateDetail {
        session_id: SESSION.to_owned(),
        group_key: "focus".to_owned(),
        parent_id: None,
        layout_revision: 7,
        is_placeholder: Some(false),
    }
}

fn sample_runtime_state() -> wire::RuntimeStateRow {
    wire::RuntimeStateRow {
        agent: wire::RuntimeAgentPhase::Running,
        access: wire::RuntimeAccessState::Owner,
        meta: wire::RuntimeMetaState::Ready,
        permissions: wire::RuntimePermissionState::ReadWrite,
        cloud: wire::RuntimeCloudState::Connected,
    }
}

fn sample_interaction() -> wire::InteractionRow {
    wire::InteractionRow {
        request_id: "req-1".to_owned(),
        binding_token: "tok-opaque-mac-99".to_owned(),
        turn_id: Some("asst-1".to_owned()),
        title: Some("Allow command".to_owned()),
        kind: Some("permission".to_owned()),
        options: vec![wire::InteractionOptionRow {
            option_id: "allow".to_owned(),
            name: "Allow once".to_owned(),
            kind: "allow_once".to_owned(),
        }],
        requested_at_ms: 1_700_000_001_000,
        deadline_ms: Some(1_700_000_061_000),
        context_complete: true,
        tool_call: None,
    }
}

fn sample_workspace_catalog() -> wire::WorkspaceCatalogRow {
    wire::WorkspaceCatalogRow::PinSection {
        id: "pin-1".to_owned(),
        label: "Pinned".to_owned(),
        order_key: Some("00".to_owned()),
        collapsed_by_default: false,
        revision: 4,
    }
}

fn sample_machine_flock() -> wire::MachineFlockRow {
    wire::MachineFlockRow::AgentConfig {
        id: "cfg-1".to_owned(),
        machine_id: wire::MachineId(MACHINE.to_owned()),
        name: "Codex".to_owned(),
        agent_type: "codex".to_owned(),
        cli_type: "codex".to_owned(),
        model_id: Some("gpt-5".to_owned()),
        mode_id: Some("default".to_owned()),
        enabled: true,
        has_auth: true,
        capability_flags: vec!["streaming".to_owned()],
        updated_at_ms: 1_700_000_002_000,
        revision: 2,
    }
}

fn sample_schedule() -> wire::ScheduleRow {
    wire::ScheduleRow {
        schedule_id: "sched-1".to_owned(),
        title: "Nightly check".to_owned(),
        machine_id: wire::MachineId(MACHINE.to_owned()),
        owner_id: "u1".to_owned(),
        enabled: true,
        status: "active".to_owned(),
        trigger_kind: "cron".to_owned(),
        time_zone: Some("UTC".to_owned()),
        next_run_at_ms: Some(1_700_003_600_000),
        last_run_at_ms: None,
        last_run_status: None,
        destination_session_id: Some(wire::SessionId(SESSION.to_owned())),
        content_revision: 3,
        activation_id: "act-1".to_owned(),
        definition_fingerprint: "0".repeat(64),
        updated_at_ms: 1_700_000_003_000,
    }
}

fn sample_bot() -> wire::BotRow {
    wire::BotRow {
        id: "bot-1".to_owned(),
        bot_kind: wire::BotKind::Specialist,
        visibility: wire::BotVisibility::Workspace,
        owner_user_id: "u1".to_owned(),
        name: "Triage".to_owned(),
        description: Some("Reviews issues".to_owned()),
        machine_id: wire::MachineId(MACHINE.to_owned()),
        is_owner: true,
        can_direct_chat: true,
        can_manage: true,
        session_status: wire::BotSessionStatus::Idle,
        active_session_id: None,
        has_avatar: false,
        has_memory: true,
        has_run_config: false,
        mcp_server_count: 1,
        skill_count: 2,
        work_items: vec![wire::BotWorkItemSummary {
            id: "wi-1".to_owned(),
            status: "open".to_owned(),
            updated_at_ms: 1_700_000_004_000,
            title: Some("Check CI".to_owned()),
        }],
        created_at_ms: 1_700_000_000_000,
        updated_at_ms: 1_700_000_004_000,
        revision: 5,
    }
}

#[test]
fn all_canonical_phase_3d_3e_views_round_trip_as_structured_details_through_ffi() {
    let client = MobileNextClient::new(SCOPE, through_ffi(CAPS));

    let nav_group = sample_nav_group();
    let nav_session = sample_nav_session();
    let nav_locate = sample_nav_locate();
    let runtime_state = sample_runtime_state();
    let interaction = sample_interaction();
    let catalog = sample_workspace_catalog();
    let flock = sample_machine_flock();
    let schedule = sample_schedule();
    let bot = sample_bot();

    let cases: Vec<(wire::Query, u16, &str, wire::RowDetail, serde_json::Value)> = vec![
        (
            wire::Query::Navigation {
                workspace_id: wire::WorkspaceId(WORKSPACE.to_owned()),
                list: nav_list(),
                part: Box::new(wire::NavigationPart::Groups {}),
            },
            10,
            "navGroup",
            wire::RowDetail::NavGroup(Box::new(nav_group.clone())),
            serde_json::to_value(&nav_group).unwrap(),
        ),
        (
            wire::Query::Navigation {
                workspace_id: wire::WorkspaceId(WORKSPACE.to_owned()),
                list: nav_list(),
                part: Box::new(wire::NavigationPart::Roots {
                    group: "focus".to_owned(),
                    layout: 1,
                }),
            },
            10,
            "navSession",
            wire::RowDetail::NavSession(Box::new(nav_session.clone())),
            serde_json::to_value(&nav_session).unwrap(),
        ),
        (
            wire::Query::Navigation {
                workspace_id: wire::WorkspaceId(WORKSPACE.to_owned()),
                list: nav_list(),
                part: Box::new(wire::NavigationPart::Locate {
                    session_id: SESSION.to_owned(),
                    layout: Some(7),
                }),
            },
            1,
            "navLocate",
            wire::RowDetail::NavLocate(Box::new(nav_locate.clone())),
            serde_json::to_value(&nav_locate).unwrap(),
        ),
        (
            wire::Query::RuntimeState {
                workspace_id: wire::WorkspaceId(WORKSPACE.to_owned()),
            },
            1,
            "runtimeState",
            wire::RowDetail::RuntimeState(Box::new(runtime_state)),
            serde_json::to_value(runtime_state).unwrap(),
        ),
        (
            wire::Query::Interactions {
                workspace_id: wire::WorkspaceId(WORKSPACE.to_owned()),
                session_id: wire::SessionId(SESSION.to_owned()),
            },
            10,
            "interaction",
            wire::RowDetail::Interaction(Box::new(interaction.clone())),
            serde_json::to_value(&interaction).unwrap(),
        ),
        (
            wire::Query::WorkspaceCatalog {
                workspace_id: wire::WorkspaceId(WORKSPACE.to_owned()),
            },
            10,
            "workspaceCatalog",
            wire::RowDetail::WorkspaceCatalog(Box::new(catalog.clone())),
            serde_json::to_value(&catalog).unwrap(),
        ),
        (
            wire::Query::MachineFlock {
                workspace_id: wire::WorkspaceId(WORKSPACE.to_owned()),
                machine_id: wire::MachineId(MACHINE.to_owned()),
                families: Some(vec!["agentConfig".to_owned()]),
            },
            10,
            "machineFlock",
            wire::RowDetail::MachineFlock(Box::new(flock.clone())),
            serde_json::to_value(&flock).unwrap(),
        ),
        (
            wire::Query::Schedules {
                workspace_id: wire::WorkspaceId(WORKSPACE.to_owned()),
            },
            10,
            "schedule",
            wire::RowDetail::Schedule(Box::new(schedule.clone())),
            serde_json::to_value(&schedule).unwrap(),
        ),
        (
            wire::Query::Bots {
                workspace_id: wire::WorkspaceId(WORKSPACE.to_owned()),
            },
            10,
            "bot",
            wire::RowDetail::Bot(Box::new(bot.clone())),
            serde_json::to_value(&bot).unwrap(),
        ),
    ];

    for (index, (query, rows, expected_kind, detail, expected_json)) in
        cases.into_iter().enumerate()
    {
        let request = frame(&wire::PageRequest {
            query,
            window: wire::Window::tail(rows, wire::MESSAGE_BYTES),
        });
        let call = through_ffi(client.read(request).unwrap());
        let row_id = format!("row-{index}");
        let reply = snapshot_reply(call.id, single_row_page(1, &row_id, 1, detail), None);
        let page = through_ffi(client.receive(call.id, reply).unwrap());
        assert_eq!(page.items.len(), 1);
        let Some(MobileNextDetail::Structured { kind, json }) = page.items[0].detail.clone() else {
            panic!("expected MobileNextDetail::Structured for {expected_kind}");
        };
        assert_eq!(kind, expected_kind);
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed, expected_json);
        if expected_kind == "interaction" {
            assert_eq!(
                parsed
                    .get("bindingToken")
                    .and_then(serde_json::Value::as_str),
                Some("tok-opaque-mac-99")
            );
        }
    }

    client.release();
}

#[test]
fn badge_is_rejected_and_read_only_session_stays_unavailable() {
    let client = MobileNextClient::new(SCOPE, CAPS);

    let badge_read = frame(&wire::PageRequest {
        query: wire::Query::Badge {
            workspace_id: wire::WorkspaceId(WORKSPACE.to_owned()),
        },
        window: wire::Window::tail(1, 4_096),
    });
    assert_eq!(client.read(badge_read), Err(MobileNextError::Unsupported));

    let badge_watch = frame(&wire::Watch {
        query: wire::Query::Badge {
            workspace_id: wire::WorkspaceId(WORKSPACE.to_owned()),
        },
        window: wire::Window::tail(1, 4_096),
        push: Some(wire::Push {
            frames: 2,
            bytes: 4_096,
            replace: false,
        }),
        replace: None,
    });
    assert_eq!(client.watch(badge_watch), Err(MobileNextError::Unsupported));

    let badge_detail: MobileNextDetail = wire::RowDetail::Badge {
        unread: 2,
        waiting: 1,
    }
    .into();
    assert_eq!(badge_detail, MobileNextDetail::Unavailable);

    let read_only_session: MobileNextDetail = wire::RowDetail::Session {
        machine_id: MACHINE.to_owned(),
        project_id: None,
        project_name: None,
        updated_at: 10,
        created_at: 5,
        status: "idle".to_owned(),
        archived: false,
        active_turn_id: None,
        is_pinned: false,
        unread: false,
        failed_user_msg_id: None,
        read_only: true,
    }
    .into();
    assert_eq!(read_only_session, MobileNextDetail::Unavailable);

    client.release();
}

#[test]
fn watch_drives_replace_row_and_closed_notices_for_canonical_views() {
    let client = MobileNextClient::new(SCOPE, CAPS);
    let push = Some(wire::Push {
        frames: 2,
        bytes: 8_192,
        replace: false,
    });
    let watch = frame(&wire::Watch {
        query: wire::Query::Schedules {
            workspace_id: wire::WorkspaceId(WORKSPACE.to_owned()),
        },
        window: wire::Window::tail(10, 16_384),
        push,
        replace: None,
    });
    let call = client.watch(watch).unwrap();
    let initial = single_row_page(
        1,
        "sched-1",
        1,
        wire::RowDetail::Schedule(Box::new(sample_schedule())),
    );
    let page = client
        .receive(call.id, snapshot_reply(call.id, initial, push))
        .unwrap();
    assert!(matches!(
        page.items[0].detail,
        Some(MobileNextDetail::Structured { ref kind, .. }) if kind == "schedule"
    ));

    let mut updated_schedule = sample_schedule();
    updated_schedule.status = "paused".to_owned();
    updated_schedule.enabled = false;
    updated_schedule.content_revision = 4;

    let replace_row = frame(&wire::Notice::Changed(wire::Changed {
        watch_id: wire::WatchId(call.id),
        seq: 1,
        change: wire::Change::ReplaceRow {
            base: wire::Revision(1),
            revision: wire::Revision(2),
            id: wire::TurnId("sched-1".to_owned()),
            item: Box::new(wire::Message {
                id: wire::TurnId("sched-1".to_owned()),
                version: wire::Revision(2),
                body: String::new(),
                detail: Some(wire::RowDetail::Schedule(Box::new(updated_schedule))),
            }),
            info: page_info(),
        },
    }));
    let notice = through_ffi(client.notice(replace_row).unwrap());
    let MobileNextNotice::Applied {
        watch_id,
        ack,
        wake,
    } = notice
    else {
        panic!("expected Applied notice for ReplaceRow");
    };
    assert_eq!(watch_id, call.id);
    assert!(wake);
    assert_eq!(
        ack,
        frame(&wire::Notice::Ack(wire::Ack {
            watch_id: wire::WatchId(call.id),
            seen_seq: 1,
            revision: wire::Revision(2),
        }))
    );

    let update = through_ffi(client.take(call.id).unwrap().unwrap());
    let MobileNextUpdate::Replace { page: replaced } = update else {
        panic!("expected Replace update after ReplaceRow");
    };
    assert_eq!(replaced.revision, 2);
    let Some(MobileNextDetail::Structured { kind, json }) = replaced.items[0].detail.clone() else {
        panic!("expected Structured schedule detail");
    };
    assert_eq!(kind, "schedule");
    let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(
        parsed.get("status").and_then(serde_json::Value::as_str),
        Some("paused")
    );
    assert_eq!(
        parsed.get("enabled").and_then(serde_json::Value::as_bool),
        Some(false)
    );
    assert!(client.take(call.id).unwrap().is_none());

    let closed_notice = frame(&wire::Notice::Changed(wire::Changed {
        watch_id: wire::WatchId(call.id),
        seq: 2,
        change: wire::Change::Closed,
    }));
    assert_eq!(
        through_ffi(client.notice(closed_notice).unwrap()),
        MobileNextNotice::Invalidated
    );
    assert_eq!(client.take(call.id), Err(MobileNextError::Stale));

    client.close_watch(call.id).unwrap();
    client.release();
    assert_eq!(client.take(call.id), Err(MobileNextError::Closed));
}
