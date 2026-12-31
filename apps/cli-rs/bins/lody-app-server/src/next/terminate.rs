//! Targeted runtime-instance terminate for Desktop Next.
//!
//! The `nextManage` endpoint requires the exact
//! `(runtimeId, agentInstanceId, activeTurnId)` snapshot observed by the authenticated local
//! window and atomically refuses stale instances, restarted runtimes, turn rollover, or another
//! user's active turn under `SessionSlot::lock`.

use super::{Error, Host, SessionId, parse, port, wire};
use lody_runtime::{LocalSessionRuntimeInstance, LocalTerminateOutcome};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

const MAX_ID_BYTES: usize = 128;
const MAX_TURN_ID_BYTES: usize = 256;

pub(super) fn is_action(request: &Value) -> bool {
    matches!(
        request.get("action").and_then(Value::as_str),
        Some("terminate" | "terminateTarget")
    )
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    deny_unknown_fields,
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Action {
    TerminateTarget {
        session_id: SessionId,
    },
    Terminate {
        session_id: SessionId,
        expected_runtime_id: String,
        expected_agent_instance_id: String,
        // An idle observation is an explicit null. A missing observation is invalid.
        #[serde(deserialize_with = "Option::deserialize")]
        expected_turn_id: Option<String>,
    },
}

fn valid_token(id: &str, max_bytes: usize) -> bool {
    !id.is_empty() && id.len() <= max_bytes && id.trim() == id && !id.chars().any(char::is_control)
}

impl Action {
    fn validate(&self) -> Result<(), Error> {
        match self {
            Self::TerminateTarget { session_id } => {
                if !valid_token(&session_id.0, MAX_ID_BYTES) {
                    return Err(Error::InvalidRequest);
                }
            }
            Self::Terminate {
                session_id,
                expected_runtime_id,
                expected_agent_instance_id,
                expected_turn_id,
            } => {
                if !valid_token(&session_id.0, MAX_ID_BYTES)
                    || !valid_token(expected_runtime_id, MAX_ID_BYTES)
                    || !valid_token(expected_agent_instance_id, MAX_ID_BYTES)
                    || expected_turn_id
                        .as_deref()
                        .is_some_and(|turn| !valid_token(turn, MAX_TURN_ID_BYTES))
                {
                    return Err(Error::InvalidRequest);
                }
            }
        }
        Ok(())
    }
}

fn project_target(session_id: &str, target: Option<LocalSessionRuntimeInstance>) -> Value {
    json!({
        "sessionId": session_id,
        "target": target.map(|inst| json!({
            "runtimeId": inst.runtime_id,
            "agentInstanceId": inst.agent_instance_id,
            "activeTurnId": inst.active_turn_id,
            "stopping": inst.stopping,
        })),
    })
}

fn project_outcome(session_id: &str, outcome: LocalTerminateOutcome) -> Result<Value, Error> {
    match outcome {
        LocalTerminateOutcome::Stopped => Ok(json!({
            "sessionId": session_id,
            "terminated": true,
        })),
        LocalTerminateOutcome::StaleOrMismatch => Err(Error::Stale),
        LocalTerminateOutcome::Busy => Err(Error::Busy),
    }
}

impl Host {
    pub(super) async fn terminate(&self, data: Value) -> Result<Value, Error> {
        let action: Action = parse(data)?;
        action.validate()?;
        let runtime = self
            .server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)?;
        self.verify().await?;
        if !self
            .server
            .agent_subsystem
            .active_runtime()
            .is_some_and(|current| Arc::ptr_eq(&current, &runtime))
        {
            return Err(Error::Unauthorized);
        }
        let caller = self.caller();
        match action {
            Action::TerminateTarget { session_id } => {
                self.session(&session_id)?;
                let target = runtime
                    .local_session_runtime_instance(
                        &caller,
                        &self.owner.machine,
                        &self.owner.ws,
                        &session_id,
                    )
                    .map_err(port)?;
                self.verify().await?;
                if !self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .is_some_and(|active| Arc::ptr_eq(&active, &runtime))
                {
                    return Err(Error::Busy);
                }
                self.session(&session_id)?;
                wire(project_target(&session_id.0, target))
            }
            Action::Terminate {
                session_id,
                expected_runtime_id,
                expected_agent_instance_id,
                expected_turn_id,
            } => {
                self.session(&session_id)?;
                let outcome = runtime
                    .terminate_local_session_instance(
                        &caller,
                        self.cancel.clone(),
                        &self.owner.machine,
                        &self.owner.ws,
                        &session_id,
                        &expected_runtime_id,
                        &expected_agent_instance_id,
                        expected_turn_id.as_deref(),
                    )
                    .await
                    .map_err(port)?;
                self.verify().await?;
                if !self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .is_some_and(|active| Arc::ptr_eq(&active, &runtime))
                {
                    return Err(Error::Unconfirmed);
                }
                self.session(&session_id)?;
                wire(project_outcome(&session_id.0, outcome)?)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn local_management_rechecks_the_failure_and_the_target_before_writing() {
        use crate::next::{
            DesktopNextAction::Manage,
            test_support::{Window, seed_session, server},
        };
        use lody_ports::DataPlaneSyncPort as _;
        use std::collections::BTreeMap;

        let home = tempfile::tempdir().unwrap();
        let state = server(home.path()).await;
        let sid = "manage-session";
        let ws = seed_session(&state, sid);
        let hub = state.owned_engine_hub.as_ref().unwrap();
        hub.update_loro_session_meta_fields(
            &ws,
            sid,
            &BTreeMap::from([
                ("lastFailedUserMsgId".into(), json!("f2")),
                ("lastReadAt".into(), json!(101)),
            ]),
        )
        .unwrap();
        let window = Window::attach(&state, "manage-window").await;
        let inspect = json!({"action":"terminateTarget","sessionId":sid});
        let target = window.request(Manage, inspect.clone()).await;
        assert_eq!(
            target["value"],
            json!({"sessionId":sid,"target":null}),
            "{target}"
        );
        let stale = window
            .request(
                Manage,
                json!({
                    "action":"terminate","sessionId":sid,"expectedRuntimeId":"old",
                    "expectedAgentInstanceId":"old-warm","expectedTurnId":"old-turn"
                }),
            )
            .await;
        assert_eq!(stale["error"], "stale", "{stale}");

        let ack = |id: &str| {
            json!({
                "action":"acknowledgeFailure","sessionId":sid,"failedUserMsgId":id
            })
        };
        let row = || hub.read_session_meta_fields_map(&ws, sid).unwrap().unwrap();
        assert_eq!(window.request(Manage, ack("f1")).await["error"], "stale");
        assert!(!row().contains_key("lastSeenFailedUserMsgId"));
        let saved = window.request(Manage, ack("f2")).await;
        assert_eq!(saved["value"], true, "{saved}");
        let current = row();
        assert_eq!(current["lastSeenFailedUserMsgId"], "f2");
        assert_eq!(current["lastReadAt"], 101);
        std::fs::write(
            state.data_dir.join("local-identity.json"),
            br#"{"userId":"local:other"}"#,
        )
        .unwrap();
        assert_eq!(
            window.request(Manage, inspect).await["error"],
            "unauthorized"
        );
        // Revocation invalidates the Host even while the connection is still
        // alive. A delayed job cannot use its old local principal to act.
        let host = window.connection.current_host().unwrap();
        let runtime = state.agent_subsystem.active_runtime().unwrap();
        let denied = runtime
            .terminate_local_session_instance(
                &host.caller(),
                host.cancel.clone(),
                &host.owner.machine,
                &ws,
                &SessionId(sid.into()),
                "old",
                "old-warm",
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(denied.kind, lody_ports::PortErrorKind::Forbidden);
        drop(runtime);
        drop(window);
        state.agent_subsystem.shutdown().await;
        state.shutdown_storage().await;
    }

    #[test]
    fn terminate_parses_and_rejects_forged_scope_or_revision() {
        let target: Action = parse(json!({"action":"terminateTarget","sessionId":"s1"})).unwrap();
        assert!(target.validate().is_ok());

        let cmd = json!({
            "action": "terminate",
            "sessionId": "s1",
            "expectedRuntimeId": "rt-1",
            "expectedAgentInstanceId": "loro-warm-1",
            "expectedTurnId": "t-1",
        });
        let action: Action = parse(cmd.clone()).unwrap();
        assert!(action.validate().is_ok());

        let idle_cmd = json!({
            "action": "terminate",
            "sessionId": "s1",
            "expectedRuntimeId": "rt-1",
            "expectedAgentInstanceId": "loro-warm-1",
        });
        assert!(parse::<Action>(idle_cmd).is_err());
        assert!(
            parse::<Action>(json!({
                "action": "terminate",
                "sessionId": "s1",
                "expectedRuntimeId": "rt-1",
                "expectedAgentInstanceId": "loro-warm-1",
                "expectedTurnId": null,
            }))
            .unwrap()
            .validate()
            .is_ok()
        );
        assert!(is_action(&cmd));
        assert!(is_action(
            &json!({"action":"terminateTarget","sessionId":"s1"})
        ));
        assert!(!is_action(
            &json!({"action":"acknowledgeFailure","sessionId":"s1"})
        ));
        assert!(matches!(
            parse::<Action>(json!({
                "action": "terminate",
                "sessionId": "s1",
                "expectedRuntimeId": "rt-1",
                "expectedAgentInstanceId": "loro-warm-1",
                "expectedTurnId": "",
            }))
            .unwrap()
            .validate(),
            Err(Error::InvalidRequest)
        ));

        for key in ["userId", "machineId", "workspaceId", "expectedRevision"] {
            let mut forged = cmd.clone();
            forged[key] = json!("other");
            assert!(parse::<Action>(forged).is_err());
        }
        assert!(
            parse::<Action>(json!({
                "action": "terminate",
                "sessionId": "s1",
                "expectedAgentInstanceId": "loro-warm-1",
            }))
            .is_err()
        );
    }

    #[test]
    fn terminate_validates_tokens_and_projects_results() {
        for bad in [
            "",
            "  ",
            " s1",
            "s1 ",
            "bad\0id",
            &"a".repeat(MAX_ID_BYTES + 1),
        ] {
            let action = Action::Terminate {
                session_id: SessionId("s1".into()),
                expected_runtime_id: bad.into(),
                expected_agent_instance_id: "loro-warm-1".into(),
                expected_turn_id: None,
            };
            assert!(matches!(action.validate(), Err(Error::InvalidRequest)));
        }

        assert_eq!(
            project_target("s1", None),
            json!({"sessionId":"s1","target":null})
        );
        assert_eq!(
            project_target(
                "s1",
                Some(LocalSessionRuntimeInstance {
                    runtime_id: "rt-1".into(),
                    agent_instance_id: "loro-warm-2".into(),
                    active_turn_id: Some("t-9".into()),
                    stopping: false,
                })
            ),
            json!({
                "sessionId": "s1",
                "target": {
                    "runtimeId": "rt-1",
                    "agentInstanceId": "loro-warm-2",
                    "activeTurnId": "t-9",
                    "stopping": false,
                }
            })
        );

        assert_eq!(
            project_outcome("s1", LocalTerminateOutcome::Stopped).unwrap(),
            json!({"sessionId":"s1","terminated":true})
        );
        assert!(matches!(
            project_outcome("s1", LocalTerminateOutcome::StaleOrMismatch),
            Err(Error::Stale)
        ));
        assert!(matches!(
            project_outcome("s1", LocalTerminateOutcome::Busy),
            Err(Error::Busy)
        ));
    }
}
