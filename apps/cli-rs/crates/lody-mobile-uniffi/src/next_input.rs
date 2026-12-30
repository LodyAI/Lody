//! Send, verify or interrupt from the exact history delivered to this scene.
//! Rust owns the target, credentials and expected processing turn. A user
//! intent consumes one ID. A missing acknowledgement is never a retry signal.

use super::{Error, HistoryState, MobileNextSession, NextCloudHistory, port, validate_session_id};
use crate::MobileLodyClient;
use std::{collections::VecDeque, sync::Arc, time::Duration};
use tokio::sync::oneshot;
use uuid::Uuid;

/// Copy only these fields from the page returned by take_history.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct MobileNextInputTarget {
    pub session_id: String,
    pub history_id: u64,
    pub epoch: u64,
    pub source_revision: u64,
    pub revision: u32,
}

/// Absence disables that action. Never substitute an active or latest turn.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct MobileNextInputState {
    pub input_id: Option<String>,
    pub stop_id: Option<String>,
}

/// Accepted refers to a proven input. Acknowledged is the exact cancel RPC
/// reply, not a prediction that the session is now idle.
#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum MobileNextInputOutcome {
    Accepted,
    Acknowledged,
    Unknown,
    Conflict,
}

use MobileNextInputOutcome as Outcome;

enum Request {
    State,
    Submit { id: String, text: String },
    Receipt { id: String },
    Stop { id: String },
}

enum Operation {
    State,
    Submit { id: String, text: String },
    Receipt { id: String },
    Stop { expected: String },
}

enum Reply<S> {
    State(S),
    Outcome(Outcome),
}

impl<S> Reply<S> {
    fn outcome(self) -> Result<Outcome, Error> {
        match self {
            Self::Outcome(outcome) => Ok(outcome),
            Self::State(..) => Err(Error::Unconfirmed),
        }
    }
}

#[derive(Default)]
pub(super) struct Input {
    delivered: Option<u32>,
    pending: Option<oneshot::Sender<()>>,
    submit: Option<String>,
    stop: Option<(String, String)>,
    // Retain only IDs and the native target fingerprint. A new observation of
    // this same session may prove a write after its own seal woke the reader.
    attempts: VecDeque<(String, String)>,
}

impl Input {
    pub(super) fn retire(&mut self) {
        self.delivered = None;
        // Releasing the history can leave its scene alive. Drop pending work
        // even when a remote preflight still holds a reference to the reader.
        self.pending = None;
        self.submit = None;
        self.stop = None;
    }

    pub(super) fn present(&mut self, revision: u32) {
        self.retire();
        self.delivered = Some(revision);
    }

    fn offer(&mut self, can_send: bool, active: Option<String>) -> MobileNextInputState {
        if can_send && active.is_none() {
            self.submit
                .get_or_insert_with(|| Uuid::new_v4().to_string());
        } else {
            self.submit = None;
        }
        if self.stop.as_ref().map(|(_, turn)| turn) != active.as_ref() {
            self.stop = active.map(|turn| (Uuid::new_v4().to_string(), turn));
        }
        MobileNextInputState {
            input_id: self.submit.clone(),
            stop_id: self.stop.as_ref().map(|(id, _)| id.clone()),
        }
    }

    fn consume(&mut self, target: &str, action: Request) -> Result<Operation, Error> {
        match action {
            Request::State => Ok(Operation::State),
            Request::Submit { id, text } => {
                if text.len() > 8192 || text.trim().is_empty() {
                    return Err(Error::InvalidRequest);
                }
                if self.submit.as_ref() != Some(&id) {
                    return Err(Error::Stale);
                }
                self.submit = None;
                if self.attempts.len() >= 32 {
                    self.attempts.pop_front();
                }
                self.attempts.push_back((target.to_owned(), id.clone()));
                Ok(Operation::Submit { id, text })
            }
            Request::Receipt { id } => {
                if !self
                    .attempts
                    .iter()
                    .any(|(key, prior)| key == target && prior == &id)
                {
                    return Err(Error::Stale);
                }
                Ok(Operation::Receipt { id })
            }
            Request::Stop { id } => {
                if self.stop.as_ref().map(|(key, _)| key) != Some(&id) {
                    return Err(Error::Stale);
                }
                let (_, expected) = self.stop.take().ok_or(Error::Stale)?;
                Ok(Operation::Stop { expected })
            }
        }
    }
}

impl HistoryState {
    fn displayed(&self, target: &MobileNextInputTarget) -> Result<Arc<NextCloudHistory>, Error> {
        let cursor = self.cursor.as_ref().ok_or(Error::Stale)?;
        let active = self.active.as_ref().ok_or(Error::Stale)?;
        if self.input.delivered != Some(target.revision)
            || self.request != target.revision
            || self.ready.is_some()
            || cursor.session_id != target.session_id
            || cursor.history_id != target.history_id
            || cursor.epoch != target.epoch
            || cursor.source_revision != target.source_revision
            || active.session_id != cursor.session_id
            || active.history_id != cursor.history_id
            || active.epoch != cursor.epoch
            || active.machine_id != cursor.machine_id
            || !self.matches_shown(
                &cursor.session_id,
                &cursor.machine_id,
                cursor.shown_revision,
                &cursor.shown_visibility,
            )
            || !active.handle.current()
        {
            return Err(Error::Stale);
        }
        if active.handle.encrypted_input() {
            return Err(Error::Unsupported);
        }
        Ok(Arc::clone(&active.handle))
    }
}

impl MobileNextSession {
    async fn perform_input(
        &self,
        owner: &MobileLodyClient,
        target: &MobileNextInputTarget,
        history: &Arc<NextCloudHistory>,
        operation: Operation,
    ) -> Result<Reply<(bool, Option<String>)>, Error> {
        if owner.read_only_offline {
            return Err(Error::Unsupported);
        }
        let runtime = owner.require_client_runtime().map_err(|_| Error::Closed)?;
        self.check_mode(&runtime)?;
        let backend = owner
            .mobile_backend
            .read()
            .map_err(|_| Error::Closed)?
            .clone()
            .ok_or(Error::Closed)?;
        let host = owner
            .host_bridge_adapter()
            .map_err(|_| Error::Closed)?
            .ok_or(Error::Closed)?;
        if host.remote_machine_rpc().is_none() {
            return Err(Error::Unsupported);
        }
        let token = self.session_token(host.as_ref(), owner).await?;
        self.authorize(&backend).await?;
        if self.session_token(host.as_ref(), owner).await? != token {
            return Err(Error::Unauthorized);
        }
        self.check_mode(&runtime)?;
        self.owner()?;
        {
            let guard = self.lock()?;
            let state = guard.as_ref().ok_or(Error::Closed)?;
            state.check_access()?;
            if !Arc::ptr_eq(&state.history.displayed(target)?, history) {
                return Err(Error::Stale);
            }
        }

        let reply = match operation {
            Operation::State => {
                let (enabled, active) = history.cloud_input_state().await.map_err(port)?;
                Reply::State((enabled, active))
            }
            Operation::Submit { id, text } => {
                let confirmed = Box::pin(history.cloud_submit(&id, &text))
                    .await
                    .map_err(port)?;
                Reply::Outcome(if confirmed {
                    Outcome::Accepted
                } else {
                    Outcome::Unknown
                })
            }
            Operation::Receipt { id } => {
                let confirmed = history.cloud_receipt(&id).await.map_err(port)?;
                Reply::Outcome(if confirmed {
                    Outcome::Accepted
                } else {
                    Outcome::Unknown
                })
            }
            Operation::Stop { expected } => {
                let confirmed = history.cloud_stop(&expected).await.map_err(port)?;
                Reply::Outcome(if confirmed {
                    Outcome::Acknowledged
                } else {
                    Outcome::Unknown
                })
            }
        };
        self.authorize(&backend).await?;
        if self.session_token(host.as_ref(), owner).await? != token {
            return Err(Error::Unauthorized);
        }
        self.check_mode(&runtime)?;
        Ok(reply)
    }

    fn input(
        &self,
        target: MobileNextInputTarget,
        action: Request,
    ) -> Result<Reply<MobileNextInputState>, Error> {
        validate_session_id(&target.session_id)?;
        let owner = self.owner()?;
        let mut closed = self.closed.subscribe();
        let (history, operation, mut access, retired) = {
            let mut guard = self.lock()?;
            let state = guard.as_mut().ok_or(Error::Closed)?;
            state.check_access()?;
            if state.history.busy || state.busy {
                return Err(Error::Busy);
            }
            let history = state.history.displayed(&target)?;
            let key = history.cloud_target_id().map_err(port)?;
            let access = state.access.clone().ok_or(Error::Unauthorized)?;
            let operation = state.history.input.consume(&key, action)?;
            let (pending, retired) = oneshot::channel();
            state.history.input.pending = Some(pending);
            state.history.busy = true;
            (history, operation, access, retired)
        };
        let write = matches!(operation, Operation::Submit { .. } | Operation::Stop { .. });
        let result = owner
            .block_on_runtime(async {
                tokio::select! {
                    biased;
                    _ = closed.wait_for(|v| *v) => Err(Error::Closed),
                    _ = access.changed() => Err(Error::Unauthorized),
                    _ = retired => Err(Error::Stale),
                    result = tokio::time::timeout(
                        Duration::from_secs(30),
                        Box::pin(self.perform_input(&owner, &target, &history, operation)),
                    ) => result.unwrap_or(Err(Error::Unconfirmed)),
                }
            })
            .unwrap_or(Err(Error::Unconfirmed));
        if let Err(error @ (Error::Unauthorized | Error::Closed)) = &result {
            return Err(*error);
        }
        self.owner()?;
        let mut guard = self.lock()?;
        let state = guard.as_mut().ok_or(Error::Closed)?;
        state.check_access()?;
        if state.history.request != target.revision || !state.history.busy {
            return Err(Error::Stale);
        }
        state.history.busy = false;
        state.history.input.pending = None;
        // An accepted turn invalidates its own observation. Only reads need the
        // old observation to remain current after finishing the operation.
        if !write && !Arc::ptr_eq(&state.history.displayed(&target)?, &history) {
            return Err(Error::Stale);
        }
        match result {
            Ok(Reply::State((can_send, active))) => {
                Ok(Reply::State(state.history.input.offer(can_send, active)))
            }
            Ok(Reply::Outcome(outcome)) => Ok(Reply::Outcome(outcome)),
            Err(Error::Unconfirmed) if write => Ok(Reply::Outcome(Outcome::Unknown)),
            Err(Error::Stale) if write => Ok(Reply::Outcome(Outcome::Conflict)),
            Err(error) => Err(error),
        }
    }
}

#[uniffi::export]
impl MobileNextSession {
    /// All four calls run on the host worker dispatcher.
    pub fn input_state(
        &self,
        target: MobileNextInputTarget,
    ) -> Result<MobileNextInputState, Error> {
        self.guarded(|| match self.input(target, Request::State)? {
            Reply::State(state) => Ok(state),
            Reply::Outcome(_) => Err(Error::Unconfirmed),
        })
    }

    /// Retain input_id on an unknown result. Only input_receipt can confirm it.
    pub fn submit_input(
        &self,
        target: MobileNextInputTarget,
        input_id: String,
        text: String,
    ) -> Result<MobileNextInputOutcome, Error> {
        self.guarded(|| {
            self.input(target, Request::Submit { id: input_id, text })?
                .outcome()
        })
    }

    /// On a stale observation take a fresh tail in the same scene before
    /// checking the original ID. This path cannot publish or activate input.
    pub fn input_receipt(
        &self,
        target: MobileNextInputTarget,
        input_id: String,
    ) -> Result<MobileNextInputOutcome, Error> {
        self.guarded(|| {
            self.input(target, Request::Receipt { id: input_id })?
                .outcome()
        })
    }

    /// Interrupt only the processing turn captured when stop_id was issued.
    pub fn stop_turn(
        &self,
        target: MobileNextInputTarget,
        stop_id: String,
    ) -> Result<MobileNextInputOutcome, Error> {
        self.guarded(|| self.input(target, Request::Stop { id: stop_id })?.outcome())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn consumed_input_can_be_proved_on_the_original_target_but_never_replayed() {
        let mut input = Input::default();
        input.present(1);
        let id = input.offer(true, None).input_id.unwrap();
        assert_eq!(input.offer(true, None).input_id.as_ref(), Some(&id));
        let submit = |text: &str| Request::Submit {
            id: id.clone(),
            text: text.to_owned(),
        };
        assert!(matches!(
            input.consume("a", submit(&"中".repeat(2731))),
            Err(Error::InvalidRequest)
        ));
        assert!(matches!(
            input.consume("a", submit("send once")),
            Ok(Operation::Submit { .. })
        ));
        // No reply reached the scene. Reopening replaces the observation.
        let (pending, mut retired) = oneshot::channel();
        input.pending = Some(pending);
        input.present(2);
        assert!(matches!(
            retired.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
        assert_ne!(input.offer(true, None).input_id.as_ref(), Some(&id));
        assert!(matches!(
            input.consume("a", submit("again")),
            Err(Error::Stale)
        ));
        let receipt = || Request::Receipt { id: id.clone() };
        assert!(matches!(input.consume("b", receipt()), Err(Error::Stale)));
        assert!(matches!(
            input.consume("a", receipt()),
            Ok(Operation::Receipt { .. })
        ));
        let mut replacement = Input::default();
        assert!(matches!(
            replacement.consume("a", receipt()),
            Err(Error::Stale)
        ));
    }

    #[test]
    fn stop_never_follows_an_active_turn_change_or_a_reopened_view() {
        let mut input = Input::default();
        input.present(10);
        let first = input.offer(false, Some("first".into())).stop_id.unwrap();
        let second = input.offer(false, Some("second".into())).stop_id.unwrap();
        let stop = |id: &String| Request::Stop { id: id.clone() };
        assert!(matches!(
            input.consume("a", stop(&first)),
            Err(Error::Stale)
        ));
        assert!(matches!(
            input.consume("a", stop(&second)),
            Ok(Operation::Stop { expected }) if expected == "second"
        ));
        assert!(matches!(
            input.consume("a", stop(&second)),
            Err(Error::Stale)
        ));
        let old = input.offer(false, Some("second".into())).stop_id.unwrap();
        input.present(11);
        assert!(matches!(input.consume("a", stop(&old)), Err(Error::Stale)));
    }
}
