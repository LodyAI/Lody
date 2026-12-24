use lody_app::{
    AppCommand, AppQuery, MachineId, PortErrorKind, ProfileId, SessionId, UserId,
    VerifiedPrincipal, WorkspaceId, enforce_command_policy, enforce_query_policy,
};
use serde_json::json;
use std::path::PathBuf;

#[test]
fn remote_principal_cannot_register_local_projects_or_mutate_backend_profile() {
    let remote_caller = VerifiedPrincipal::ConnectedMember {
        profile_id: ProfileId("corp".to_string()),
        user_id: UserId("u_bob".to_string()),
    };
    let register = AppCommand::RegisterProject {
        name: "demo".to_string(),
        root_path: PathBuf::from("/srv/repo"),
    };
    let err = enforce_command_policy(&remote_caller, &register).unwrap_err();
    assert_eq!(err.kind, PortErrorKind::Forbidden);

    let restore_id = AppCommand::RestoreMachineId {
        target_machine_id: "m_hijack".to_string(),
        active_host_pid: None,
    };
    let restore_err = enforce_command_policy(&remote_caller, &restore_id).unwrap_err();
    assert_eq!(restore_err.kind, PortErrorKind::Forbidden);

    let mcp_caller = VerifiedPrincipal::AgentSession {
        workspace_id: WorkspaceId("ws_1".to_string()),
        session_id: SessionId("sess_caller".to_string()),
        machine_id: MachineId("m_local".to_string()),
        account_id: None,
    };
    for caller in [&remote_caller, &mcp_caller] {
        assert_eq!(
            enforce_query_policy(caller, &AppQuery::ListProjectCatalog { requested: None })
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden,
            "only the local host can enumerate projects across workspaces"
        );
    }
    assert_eq!(
        enforce_command_policy(&mcp_caller, &register)
            .unwrap_err()
            .kind,
        PortErrorKind::Forbidden
    );
    assert_eq!(
        enforce_command_policy(
            &mcp_caller,
            &AppCommand::ProposeSchedule {
                workspace_id: WorkspaceId("ws_other".to_string()),
                invoking_session_id: SessionId("sess_caller".to_string()),
                request_id: "req_1".to_string(),
                title: "Daily".to_string(),
                prompt_text: "run".to_string(),
                rule: json!({ "kind": "daily", "hour": 9, "minute": 0 }),
            },
        )
        .unwrap_err()
        .kind,
        PortErrorKind::Forbidden
    );
    assert_eq!(
        enforce_command_policy(
            &mcp_caller,
            &AppCommand::ProposeSchedule {
                workspace_id: WorkspaceId("ws_1".to_string()),
                invoking_session_id: SessionId("sess_spoofed".to_string()),
                request_id: "req_1".to_string(),
                title: "Daily".to_string(),
                prompt_text: "run".to_string(),
                rule: json!({ "kind": "daily", "hour": 9, "minute": 0 }),
            },
        )
        .unwrap_err()
        .kind,
        PortErrorKind::Forbidden
    );
    assert_eq!(
        enforce_query_policy(
            &mcp_caller,
            &AppQuery::ListSchedules {
                workspace_id: WorkspaceId("ws_1".to_string()),
                invoking_session_id: None,
                filter_query: None,
                limit: 10,
                offset: 0,
            }
        )
        .unwrap_err()
        .kind,
        PortErrorKind::Forbidden
    );
}

#[test]
fn x10_requires_local_host_authority_uses_explicit_allowlist_and_blocks_remote_sensitive_ops() {
    let local_only_cmds = [
        AppCommand::ClearBackendProfile,
        AppCommand::RestoreMachineId {
            target_machine_id: "m_1".to_string(),
            active_host_pid: None,
        },
        AppCommand::AttachWorkspace {
            workspace_id: WorkspaceId("ws_1".to_string()),
            security_mode: None,
        },
        AppCommand::DetachWorkspace {
            workspace_id: WorkspaceId("ws_1".to_string()),
            erase_local_state: true,
        },
        AppCommand::DeleteProject {
            workspace_id: WorkspaceId("ws_1".to_string()),
            local_project_id: lody_app::LocalProjectId("p_1".to_string()),
        },
        AppCommand::TerminalClose {
            terminal_id: "t_1".to_string(),
        },
    ];
    for cmd in &local_only_cmds {
        assert!(
            cmd.requires_local_host_authority(),
            "{cmd:?} must require local host authority"
        );
    }

    let remote_caller = VerifiedPrincipal::ConnectedMember {
        profile_id: ProfileId("corp".to_string()),
        user_id: UserId("u_remote".to_string()),
    };
    let detach = AppCommand::DetachWorkspace {
        workspace_id: WorkspaceId("ws_1".to_string()),
        erase_local_state: true,
    };
    assert_eq!(
        enforce_command_policy(&remote_caller, &detach)
            .unwrap_err()
            .kind,
        PortErrorKind::Forbidden
    );

    let agent_allowed = AppCommand::CancelSession {
        workspace_id: WorkspaceId("ws_1".to_string()),
        session_id: SessionId("s_1".to_string()),
        turn_id: None,
        subagent_task_id: None,
        cancel_id: None,
        pause_inbox: false,
    };
    assert!(!agent_allowed.requires_local_host_authority());

    let mcp_cancel_allowed = AppCommand::McpCancelSession {
        workspace_id: WorkspaceId("ws_1".to_string()),
        invoking_session_id: Some(SessionId("sess_caller".to_string())),
        session_id: "current".to_string(),
        turn_id: None,
        subagent_task_id: None,
    };
    assert!(!mcp_cancel_allowed.requires_local_host_authority());
    let mcp_caller = VerifiedPrincipal::AgentSession {
        workspace_id: WorkspaceId("ws_1".to_string()),
        session_id: SessionId("sess_caller".to_string()),
        machine_id: MachineId("m_local".to_string()),
        account_id: None,
    };
    assert!(enforce_command_policy(&mcp_caller, &mcp_cancel_allowed).is_ok());
    assert_eq!(
        enforce_command_policy(
            &mcp_caller,
            &AppCommand::McpCancelSession {
                workspace_id: WorkspaceId("ws_other".to_string()),
                invoking_session_id: Some(SessionId("sess_caller".to_string())),
                session_id: "current".to_string(),
                turn_id: None,
                subagent_task_id: None,
            },
        )
        .unwrap_err()
        .kind,
        PortErrorKind::Forbidden
    );
    assert_eq!(
        enforce_command_policy(
            &mcp_caller,
            &AppCommand::McpCancelSession {
                workspace_id: WorkspaceId("ws_1".to_string()),
                invoking_session_id: Some(SessionId("sess_spoofed".to_string())),
                session_id: "current".to_string(),
                turn_id: None,
                subagent_task_id: None,
            },
        )
        .unwrap_err()
        .kind,
        PortErrorKind::Forbidden
    );
}
