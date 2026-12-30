//! Controls are children of an already authorized history observation.
//! Nothing here opens a new target, chooses a machine, or resubmits a command.

use super::{Directory, Error, Observation, Scope, Window, reader_error, wire};
use async_trait::async_trait;
use lody_client::desktop_workspace::NextCloudHistory;
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::next::cloud) struct Target {
    pub(super) workspace_id: String,
    pub(super) scope_id: String,
    pub(super) session_id: String,
    pub(super) history_id: String,
}

pub(super) enum Action {
    State,
    Submit {
        target: String,
        id: String,
        text: String,
    },
    Receipt {
        target: String,
        id: String,
    },
    Stop {
        target: String,
        expected: String,
    },
}

#[async_trait]
pub(in crate::next::cloud) trait Sender: Send + Sync {
    fn encrypted(&self) -> bool;
    fn target_id(&self) -> Result<String, Error>;
    async fn availability(&self) -> Result<(bool, Option<String>), Error>;
    async fn submit(&self, id: &str, text: &str) -> Result<bool, Error>;
    async fn receipt(&self, id: &str) -> Result<bool, Error>;
    async fn stop(&self, expected: &str) -> Result<bool, Error>;
}

#[async_trait]
impl Sender for NextCloudHistory {
    fn encrypted(&self) -> bool {
        self.encrypted_input()
    }

    fn target_id(&self) -> Result<String, Error> {
        self.cloud_target_id().map_err(reader_error)
    }

    async fn availability(&self) -> Result<(bool, Option<String>), Error> {
        self.cloud_input_state().await.map_err(reader_error)
    }

    async fn submit(&self, id: &str, text: &str) -> Result<bool, Error> {
        self.cloud_submit(id, text).await.map_err(reader_error)
    }

    async fn receipt(&self, id: &str) -> Result<bool, Error> {
        self.cloud_receipt(id).await.map_err(reader_error)
    }

    async fn stop(&self, expected: &str) -> Result<bool, Error> {
        self.cloud_stop(expected).await.map_err(reader_error)
    }
}

#[derive(Default)]
struct Grant {
    input: Option<String>,
    turn: Option<String>,
}

/// One connection, one history generation. An input ID is no longer a send
/// capability once consumed, even if the caller never gets the reply.
#[derive(Default)]
pub(super) struct Ticket(Mutex<Grant>);

impl Ticket {
    async fn execute(&self, sender: &dyn Sender, action: Action) -> Result<Value, Error> {
        let target_id = sender.target_id()?;
        match &action {
            Action::State => {}
            Action::Submit { target, .. }
            | Action::Receipt { target, .. }
            | Action::Stop { target, .. }
                if target != &target_id =>
            {
                return Err(Error::Stale);
            }
            _ => {}
        }
        let receipt = |id: &str, result: Result<bool, Error>| {
            let state = match result {
                Ok(true) => "accepted",
                Ok(false) | Err(Error::Unconfirmed) => "unknown",
                Err(Error::Stale) => "conflict",
                Err(err) => return Err(err),
            };
            wire(json!({"targetId":target_id,"inputId":id,"state":state}))
        };
        match action {
            Action::State => {
                let (can_send, turn) = sender.availability().await?;
                let mut grant = self.0.lock();
                if can_send {
                    grant
                        .input
                        .get_or_insert_with(|| Uuid::new_v4().to_string());
                } else {
                    grant.input = None;
                }
                grant.turn = turn;
                wire(json!({
                    "targetId": target_id, "inputId": grant.input,
                    "canSend": can_send, "activeTurnId": grant.turn, "canStop": grant.turn.is_some(),
                }))
            }
            Action::Submit { id, text, .. } => {
                if text.len() > 8192 || text.trim().is_empty() {
                    return Err(Error::InvalidRequest);
                }
                {
                    let mut grant = self.0.lock();
                    if grant.input.as_deref() != Some(id.as_str()) {
                        return Err(Error::Stale);
                    }
                    grant.input = None;
                }
                receipt(&id, sender.submit(&id, &text).await)
            }
            Action::Receipt { id, .. } => {
                if !Uuid::parse_str(&id).is_ok_and(|v| v.to_string() == id) {
                    return Err(Error::InvalidRequest);
                }
                receipt(&id, sender.receipt(&id).await)
            }
            Action::Stop { expected, .. } => {
                {
                    let mut grant = self.0.lock();
                    if grant.turn.as_deref() != Some(expected.as_str()) {
                        return Err(Error::Stale);
                    }
                    grant.turn = None;
                }
                let state = match sender.stop(&expected).await {
                    Ok(true) => "acknowledged",
                    Ok(false) | Err(Error::Unconfirmed) => "unknown",
                    Err(Error::Stale) => "conflict",
                    Err(err) => return Err(err),
                };
                wire(json!({"state":state}))
            }
        }
    }
}

impl Directory {
    pub(super) async fn input(
        self: &Arc<Self>,
        window: &Window,
        scope: &Scope,
        target: Target,
        action: Action,
    ) -> Result<Value, Error> {
        if scope.cancel.is_cancelled() {
            return Err(Error::Closed);
        }
        if scope.workspace.0 != target.workspace_id || scope.id != target.scope_id {
            return Err(Error::Stale);
        }
        let current: Arc<Observation> = scope.history.existing(&target.session_id)?;
        if current.id != target.history_id
            || current.stop.is_cancelled()
            || !current.stream.current()
        {
            return Err(Error::Stale);
        }
        let sender = current.stream.sender().ok_or(Error::Unsupported)?;
        if sender.encrypted() != scope.encrypted {
            return Err(Error::Unauthorized);
        }
        let flight = scope.flight.upgrade().ok_or(Error::Stale)?;
        let login = self.history_owner(window, scope, &flight).await?;
        // Sealing this very turn wakes historyWait and retires its read
        // generation. Do not cut off the control receipt, upload and activation
        // on that event. The native command checks the observation immediately
        // before admission. Loss of the workspace or login still cancels it.
        let command = matches!(action, Action::Submit { .. } | Action::Stop { .. });
        let value = tokio::select! {
            biased;
            () = scope.cancel.cancelled() => return Err(Error::Closed),
            () = current.stop.cancelled(), if !command => return Err(Error::Stale),
            () = flight.invalidated() => return Err(Error::Stale),
            value = current.input.execute(sender, action) => value.inspect_err(|error| {
                lody_telemetry::tracing::warn!(?error, command, "Next input action did not complete");
            })?,
        };
        self.confirm(&login).await?;
        if flight.stale()
            || scope.cancel.is_cancelled()
            || (!command && current.stop.is_cancelled())
        {
            return Err(Error::Stale);
        }
        wire(value)
    }
}
