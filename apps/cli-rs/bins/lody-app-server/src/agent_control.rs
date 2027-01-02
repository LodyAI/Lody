//! Local execution control bound to a negotiated DesktopHost and process.
//! The host owns the preference. Every start, stop or restart carries a newer
//! intent in the current epoch. No UI request can supply the trusted epoch.

use super::{AgentSubsystemController, SubsystemState};
use crate::host_lifecycle::{HostLifecycle, conflict, invalid, parse};
use crate::router::AppServerState;
use lody_app_protocol::{
    METHOD_AGENT_RESTART, METHOD_AGENT_START, METHOD_AGENT_STATUS, METHOD_AGENT_STOP,
};
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AgentStatusParams {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AgentStartParams {
    seq: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AgentStopParams {
    seq: u64,
    drain_timeout_ms: Option<u64>,
}

impl AgentSubsystemController {
    pub(crate) fn server_instance_id(&self) -> &str {
        &self.server_instance_id
    }

    /// Unknown activity is not idle. Do not report zero when a daemon is
    /// temporarily unavailable during startup or retirement.
    pub(crate) async fn checked_active_agent_turns(&self) -> PortResult<u32> {
        let runtime = match &*self.state.read() {
            SubsystemState::Disabled => None,
            SubsystemState::Enabled(entry) => Some(entry.runtime.clone().ok_or_else(conflict)?),
            _ => return Err(conflict()),
        };
        let turns = match runtime {
            None => 0,
            Some(runtime) => {
                tokio::time::timeout(Duration::from_secs(3), runtime.checked_active_agent_turns())
                    .await
                    .map_err(|_| {
                        PortError::new(
                            PortErrorKind::Timeout,
                            "Agent activity could not be confirmed",
                        )
                    })??
            }
        };
        Ok(turns.saturating_add(*self.test_active_turns.borrow()))
    }
}

pub(crate) async fn handle(
    lifecycle: &HostLifecycle,
    server: &AppServerState,
    epoch: u64,
    method: &str,
    params: Value,
) -> PortResult<Value> {
    let (seq, drain) = match method {
        METHOD_AGENT_STATUS => {
            let _: AgentStatusParams = parse(params)?;
            (None, None)
        }
        METHOD_AGENT_START => {
            let AgentStartParams { seq } = parse(params)?;
            (Some(seq), None)
        }
        METHOD_AGENT_STOP | METHOD_AGENT_RESTART => {
            let AgentStopParams {
                seq,
                drain_timeout_ms,
            } = parse(params)?;
            if drain_timeout_ms.is_some_and(|ms| ms > 60_000) {
                return Err(invalid());
            }
            (
                Some(seq),
                drain_timeout_ms
                    .filter(|&ms| ms > 0)
                    .map(Duration::from_millis),
            )
        }
        _ => return Err(invalid()),
    };
    if let Some(seq) = seq {
        lifecycle.reserve_agent(epoch, seq)?;
    }

    let agent = &server.agent_subsystem;
    let _transition = server.shutdown.lock_shutdown_transition().await;
    let _guard = agent.transition_lock.lock().await;
    let starts = matches!(method, METHOD_AGENT_START | METHOD_AGENT_RESTART);
    let check = || {
        lifecycle.verify(server, epoch)?;
        if let Some(seq) = seq {
            lifecycle.check_agent(epoch, seq)?;
        }
        if starts {
            lifecycle.verify_running()?;
        }
        Ok(())
    };
    check()?;
    if starts {
        // Only daemon/start establishes the personal client configuration.
        // Agent toggles must never start, rebind or stop that client.
        if !server
            .ports
            .host_control
            .daemon_status(epoch)
            .await?
            .running
        {
            return Err(conflict());
        }
        lifecycle.verify_machine(server).await?;
        check()?;
    }
    if matches!(method, METHOD_AGENT_STOP | METHOD_AGENT_RESTART) {
        let turns = agent.checked_active_agent_turns().await?;
        check()?;
        if turns != 0 {
            return Err(conflict());
        }
        if !agent.disable_locked(false, drain).await {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Agent IPC retirement could not be confirmed",
            ));
        }
        // In particular, re-read the latest intent after teardown and
        // before starting a replacement. A lost reply is never replayed.
        check()?;
        if starts {
            lifecycle.verify_machine(server).await?;
            check()?;
        }
    }

    let launching = starts && !agent.is_enabled();
    if launching {
        agent.enable_locked(Some(&check)).await?;
    }
    let turns = agent.checked_active_agent_turns().await;
    let identity = if launching {
        lifecycle.verify_machine(server).await
    } else {
        Ok(())
    };
    if let Err(error) = identity.and_then(|()| check()) {
        // A replacement host may already be waiting. Only undo the daemon
        // this request started. Never tear down a pre-existing process.
        if launching {
            agent.disable_locked(false, None).await;
        }
        return Err(error);
    }
    let status = agent.status_snapshot(epoch, turns?)?;
    let mut result = serde_json::to_value(status)
        .map_err(|_| PortError::new(PortErrorKind::Internal, "invalid Agent status"))?;
    let obj = result
        .as_object_mut()
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "invalid Agent status"))?;
    obj.insert(
        "serverInstanceId".to_owned(),
        json!(agent.server_instance_id()),
    );
    if let Some(seq) = seq {
        obj.insert("seq".to_owned(), json!(seq));
    }
    Ok(result)
}

#[cfg(test)]
#[path = "agent_control_tests.rs"]
mod tests;
