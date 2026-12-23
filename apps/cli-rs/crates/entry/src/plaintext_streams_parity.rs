//! Plaintext Streams RPC parity handlers reusing existing local `lody-entry` implementations.

use lody_app::{
    PortError, PortErrorKind, PortResult, ProfileId, SessionForkErrorCode, SessionForkResponse,
    SessionForkSpec, SessionGenerateTitleErrorCode, SessionGenerateTitleOutcome,
    SessionGoalDisposition, SessionGoalOutcome, SessionId, UserId, VerifiedPrincipal, WorkspaceId,
};
use serde_json::Value;
use std::sync::Arc;

pub(crate) fn is_plaintext_streams_parity_method(method: &str) -> bool {
    matches!(
        method,
        "session/fork"
            | "session/generate-title"
            | "session/goal"
            | "code-collab/list-dir"
            | "code-collab/search-files"
            | "code-collab/check-paths"
            | "code-collab/open-diff-manifest"
            | "code-collab/read-blob"
            | "code-collab/open-text"
            | "code-collab/refresh-text"
            | "code-collab/save-text"
            | "code-collab/init-directory"
    )
}

fn require_owner_field(params: &Value, key: &str, local_user_id: &str) -> PortResult<()> {
    let raw = params
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, format!("missing params.{key}"))
        })?;
    if raw != local_user_id {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("{key} does not match local machine owner"),
        ));
    }
    Ok(())
}

fn reject_mismatched_optional_owner(
    params: &Value,
    key: &str,
    local_user_id: &str,
) -> PortResult<()> {
    if let Some(raw) = params.get(key)
        && !raw.is_null()
    {
        let uid = raw.as_str().map(str::trim).ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("params.{key} must be a string"),
            )
        })?;
        if !uid.is_empty() && uid != local_user_id {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!("{key} does not match local machine owner"),
            ));
        }
    }
    Ok(())
}

fn to_value<T: serde::Serialize>(val: T) -> PortResult<Value> {
    serde_json::to_value(val)
        .map_err(|e| PortError::from_source(PortErrorKind::Internal, "wire serialize failed", e))
}

fn requester_has_session_access(
    service: &Arc<dyn lody_app::ApplicationService>,
    ws: &WorkspaceId,
    session_id: &str,
    requester_user_id: &str,
    local_user_id: &str,
) -> bool {
    if requester_user_id == local_user_id {
        return true;
    }
    matches!(
        service.verify_session_machine_access(
            ws,
            &SessionId(session_id.to_string()),
            requester_user_id,
        ),
        Ok(true)
    )
}

pub(crate) fn dispatch_plaintext_streams_parity_rpc(
    rt_handle: &tokio::runtime::Handle,
    service: Arc<dyn lody_app::ApplicationService>,
    caller: VerifiedPrincipal,
    local_user_id: &str,
    ws: &WorkspaceId,
    method: &str,
    params: &Value,
) -> PortResult<Value> {
    match method {
        "session/fork" => {
            // `SessionForkSpec::parse` requires non-empty `requestedByUserId` (matching TS).
            let spec = SessionForkSpec::parse(params).map_err(|msg| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("invalid session/fork params: {msg}"),
                )
            })?;
            if !requester_has_session_access(
                &service,
                ws,
                &spec.source_session_id,
                &spec.requested_by_user_id,
                local_user_id,
            ) {
                return to_value(SessionForkResponse::failure(
                    &spec.source_session_id,
                    &spec.target_session_id,
                    SessionForkErrorCode::MachineAccessDenied,
                    "Fork access verification denied.",
                ));
            }
            let Some(port) = service.session_fork() else {
                return to_value(SessionForkResponse::failure(
                    &spec.source_session_id,
                    &spec.target_session_id,
                    SessionForkErrorCode::ForkUnavailable,
                    "Session fork is unavailable on this machine.",
                ));
            };
            let requester_caller = VerifiedPrincipal::ConnectedMember {
                profile_id: ProfileId("cloud".into()),
                user_id: UserId(spec.requested_by_user_id.clone()),
            };
            let fork_spec = spec.clone();
            let ws_owned = ws.clone();
            match port.fork_session(&requester_caller, &ws_owned, &fork_spec) {
                Ok(resp) => to_value(resp),
                Err(err) => to_value(SessionForkResponse::failure(
                    &spec.source_session_id,
                    &spec.target_session_id,
                    SessionForkErrorCode::InternalError,
                    err.message().to_string(),
                )),
            }
        }
        "session/generate-title" => {
            let req =
                crate::session_title_goal_ipc::parse_generate_title_request(ws.clone(), params)?;
            let session_id = req.session_id.0.clone();
            if !requester_has_session_access(
                &service,
                ws,
                &session_id,
                &req.requested_by_user_id,
                local_user_id,
            ) {
                return Ok(SessionGenerateTitleOutcome::err(
                    session_id,
                    SessionGenerateTitleErrorCode::MachineAccessDenied,
                    "Title generation access verification denied.",
                )
                .to_wire_json());
            }
            let Some(port) = service.session_title_goal() else {
                return Ok(SessionGenerateTitleOutcome::err(
                    session_id,
                    SessionGenerateTitleErrorCode::Unsupported,
                    "Session title generation is unavailable.",
                )
                .to_wire_json());
            };
            Ok(port.generate_session_title(req)?.to_wire_json())
        }
        "session/goal" => {
            let req =
                crate::session_title_goal_ipc::parse_session_goal_request(ws.clone(), params)?;
            let session_id = req.session_id.0.clone();
            let action = req.action.clone();
            if !requester_has_session_access(&service, ws, &session_id, &req.user_id, local_user_id)
            {
                return Ok(SessionGoalOutcome::with_disposition(
                    session_id,
                    action,
                    SessionGoalDisposition::Error,
                    Some("Goal access verification denied.".to_string()),
                )
                .to_wire_json());
            }
            let Some(port) = service.session_title_goal() else {
                return Ok(SessionGoalOutcome::with_disposition(
                    session_id,
                    action,
                    SessionGoalDisposition::Unsupported,
                    Some("Session goal control is unavailable.".to_string()),
                )
                .to_wire_json());
            };
            Ok(port.control_session_goal(req)?.to_wire_json())
        }
        m if m.starts_with("code-collab/") => {
            let owner_session_id = params
                .get("ownerSessionId")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let inner = params.get("params").unwrap_or(params);
            reject_mismatched_optional_owner(inner, "requestedByUserId", local_user_id)?;
            if m == "code-collab/save-text" {
                require_owner_field(inner, "requestedByUserId", local_user_id)?;
            }
            let Some(rpc) = service.code_collab_rpc() else {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "code_collab_unavailable",
                ));
            };
            rt_handle.block_on(crate::code_collab_ipc::execute_code_collab_value(
                rpc,
                caller,
                ws.clone(),
                owner_session_id,
                m,
                inner,
            ))
        }
        _ => Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            format!("unsupported streams RPC method: {method}"),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_app::{
        AppCommand, AppQuery, AppResponse, ApplicationService, ClockPort, IdGeneratorPort,
        ProfileId, SequentialIdGenerator, SessionForkPort, UserId, VirtualClock,
    };
    use parking_lot::Mutex;
    use serde_json::json;

    #[derive(Clone, Copy)]
    enum AccessMode {
        Allow,
        Deny,
        Error,
    }

    struct RecordingForkPort {
        captured: Arc<Mutex<Option<(VerifiedPrincipal, SessionForkSpec)>>>,
    }

    impl SessionForkPort for RecordingForkPort {
        fn fork_session(
            &self,
            caller: &VerifiedPrincipal,
            _ws: &WorkspaceId,
            spec: &SessionForkSpec,
        ) -> PortResult<SessionForkResponse> {
            *self.captured.lock() = Some((caller.clone(), spec.clone()));
            Ok(SessionForkResponse::failure(
                &spec.source_session_id,
                &spec.target_session_id,
                SessionForkErrorCode::ForkUnavailable,
                "recorded",
            ))
        }
    }

    struct StubService {
        clock: Arc<VirtualClock>,
        ids: Arc<SequentialIdGenerator>,
        access: Arc<Mutex<AccessMode>>,
        fork_port: Option<Arc<dyn SessionForkPort>>,
    }

    impl ApplicationService for StubService {
        fn verify_session_machine_access(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &str,
        ) -> PortResult<bool> {
            match *self.access.lock() {
                AccessMode::Allow => Ok(true),
                AccessMode::Deny => Ok(false),
                AccessMode::Error => Err(PortError::new(PortErrorKind::Unavailable, "offline")),
            }
        }

        fn session_fork(&self) -> Option<Arc<dyn SessionForkPort>> {
            self.fork_port.clone()
        }

        fn pair_remote_machine_offer(&self, _: &str, _: bool) -> PortResult<Value> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }

        fn execute(&self, _: &VerifiedPrincipal, _: AppCommand) -> PortResult<AppResponse> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }

        fn query(&self, _: &VerifiedPrincipal, _: AppQuery) -> PortResult<AppResponse> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }

        fn clock(&self) -> Arc<dyn ClockPort> {
            Arc::clone(&self.clock) as Arc<dyn ClockPort>
        }

        fn ids(&self) -> Arc<dyn IdGeneratorPort> {
            Arc::clone(&self.ids) as Arc<dyn IdGeneratorPort>
        }
    }

    fn owner_principal() -> VerifiedPrincipal {
        VerifiedPrincipal::ConnectedMember {
            profile_id: ProfileId("cloud".into()),
            user_id: UserId("u_owner".into()),
        }
    }

    #[test]
    fn parity_dispatch_enforces_owner_and_verified_member_access() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let ws = WorkspaceId("ws_1".into());
        let access = Arc::new(Mutex::new(AccessMode::Deny));
        let captured = Arc::new(Mutex::new(None));
        let svc: Arc<dyn ApplicationService> = Arc::new(StubService {
            clock: Arc::new(VirtualClock::new(1_800_000_000_000)),
            ids: Arc::new(SequentialIdGenerator::new(1)),
            access: Arc::clone(&access),
            fork_port: Some(Arc::new(RecordingForkPort {
                captured: Arc::clone(&captured),
            })),
        });

        // Missing requestedByUserId on fork is an error, never treated as owner.
        let fork_missing = dispatch_plaintext_streams_parity_rpc(
            rt.handle(),
            Arc::clone(&svc),
            owner_principal(),
            "u_owner",
            &ws,
            "session/fork",
            &json!({
                "sourceSessionId": "s_src",
                "sourceTurnId": "t_1",
                "targetSessionId": "s_dst"
            }),
        )
        .unwrap_err();
        assert_eq!(fork_missing.kind, PortErrorKind::InvalidInput);

        // Non-owner denied when access check returns Denied or Error.
        for mode in [AccessMode::Deny, AccessMode::Error] {
            *access.lock() = mode;
            let fork_bad = dispatch_plaintext_streams_parity_rpc(
                rt.handle(),
                Arc::clone(&svc),
                owner_principal(),
                "u_owner",
                &ws,
                "session/fork",
                &json!({
                    "sourceSessionId": "s_src",
                    "sourceTurnId": "t_1",
                    "targetSessionId": "s_dst",
                    "requestedByUserId": "u_member"
                }),
            )
            .unwrap();
            assert_eq!(fork_bad["error"]["code"], "MACHINE_ACCESS_DENIED");
            assert!(captured.lock().is_none());

            let title_bad = dispatch_plaintext_streams_parity_rpc(
                rt.handle(),
                Arc::clone(&svc),
                owner_principal(),
                "u_owner",
                &ws,
                "session/generate-title",
                &json!({ "sessionId": "s_1", "requestedByUserId": "u_member" }),
            )
            .unwrap();
            assert_eq!(title_bad["error"]["code"], "MACHINE_ACCESS_DENIED");

            let goal_bad = dispatch_plaintext_streams_parity_rpc(
                rt.handle(),
                Arc::clone(&svc),
                owner_principal(),
                "u_owner",
                &ws,
                "session/goal",
                &json!({ "sessionId": "s_1", "action": "pause", "userId": "u_member" }),
            )
            .unwrap();
            assert_eq!(goal_bad["disposition"], "error");
        }

        // Non-owner allowed when verify_session_machine_access returns Ok(true), and fork runs
        // as the real requester (not the machine owner).
        *access.lock() = AccessMode::Allow;
        let fork_member = dispatch_plaintext_streams_parity_rpc(
            rt.handle(),
            Arc::clone(&svc),
            owner_principal(),
            "u_owner",
            &ws,
            "session/fork",
            &json!({
                "sourceSessionId": "s_src",
                "sourceTurnId": "t_1",
                "targetSessionId": "s_dst",
                "requestedByUserId": "u_member"
            }),
        )
        .unwrap();
        assert_eq!(fork_member["error"]["code"], "FORK_UNAVAILABLE");
        let (fork_caller, fork_spec) = captured.lock().take().expect("fork recorded");
        assert_eq!(
            fork_caller.effective_user_id().map(|u| u.0.as_str()),
            Some("u_member")
        );
        assert_eq!(fork_spec.requested_by_user_id, "u_member");

        let title_member = dispatch_plaintext_streams_parity_rpc(
            rt.handle(),
            Arc::clone(&svc),
            owner_principal(),
            "u_owner",
            &ws,
            "session/generate-title",
            &json!({ "sessionId": "s_1", "requestedByUserId": "u_member" }),
        )
        .unwrap();
        assert_eq!(title_member["error"]["code"], "UNSUPPORTED");

        let goal_member = dispatch_plaintext_streams_parity_rpc(
            rt.handle(),
            Arc::clone(&svc),
            owner_principal(),
            "u_owner",
            &ws,
            "session/goal",
            &json!({ "sessionId": "s_1", "action": "pause", "userId": "u_member" }),
        )
        .unwrap();
        assert_eq!(goal_member["disposition"], "unsupported");

        let title_missing = dispatch_plaintext_streams_parity_rpc(
            rt.handle(),
            Arc::clone(&svc),
            owner_principal(),
            "u_owner",
            &ws,
            "session/generate-title",
            &json!({ "sessionId": "s_1" }),
        )
        .unwrap_err();
        assert_eq!(title_missing.kind, PortErrorKind::InvalidInput);

        let save_missing = dispatch_plaintext_streams_parity_rpc(
            rt.handle(),
            Arc::clone(&svc),
            owner_principal(),
            "u_owner",
            &ws,
            "code-collab/save-text",
            &json!({ "ownerSessionId": "s_1", "params": { "sessionId": "s_1" } }),
        )
        .unwrap_err();
        assert_eq!(save_missing.kind, PortErrorKind::InvalidInput);

        let list_bad = dispatch_plaintext_streams_parity_rpc(
            rt.handle(),
            Arc::clone(&svc),
            owner_principal(),
            "u_owner",
            &ws,
            "code-collab/list-dir",
            &json!({ "ownerSessionId": "s_1", "params": { "sessionId": "s_1", "requestedByUserId": "u_other" } }),
        )
        .unwrap_err();
        assert_eq!(list_bad.kind, PortErrorKind::Forbidden);
    }
}
