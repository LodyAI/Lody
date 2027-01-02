//! One observed conversation per cloud scope. Editing an ordinary session
//! requires independent write authorization at the time of the operation.
#[path = "cloud_send.rs"]
pub(in crate::next::cloud) mod send;

use super::{Admission, Check, Directory, Error, Flight, Login, Scope, Window, reader_error, wire};
use crate::next::source::cloud_projection::HistoryProjection;
use async_trait::async_trait;
use lody_app_protocol::next::{Position, SessionId, WatchId, Window as Limits, check_size};
use lody_client::desktop_workspace::{NextCloudHistory, NextRoostPage};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::VecDeque, sync::Arc, time::Duration};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const MAX_TARGETS: usize = 512;
const MAX_CREATED_TARGETS: usize = 64;

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(in crate::next::cloud) enum Request {
    History {
        workspace_id: String,
        scope_id: String,
        session_id: String,
        at: Option<Position>,
        limit: Option<u16>,
        bytes: Option<u32>,
    },
    HistoryWait {
        workspace_id: String,
        scope_id: String,
        session_id: String,
        history_id: String,
    },
    HistoryClose {
        scope_id: String,
        history_id: String,
    },
    InputState(send::Target),
    InputSubmit {
        workspace_id: String,
        scope_id: String,
        session_id: String,
        history_id: String,
        target_id: String,
        input_id: String,
        text: String,
    },
    InputReceipt {
        workspace_id: String,
        scope_id: String,
        session_id: String,
        history_id: String,
        target_id: String,
        input_id: String,
    },
    TurnStop {
        workspace_id: String,
        scope_id: String,
        session_id: String,
        history_id: String,
        target_id: String,
        expected_turn_id: String,
    },
}

fn is_catching_up_error(error: &lody_ports::PortError) -> bool {
    error.code() == lody_ports::ErrorCode::RoostCatchingUp
}

#[derive(Debug, PartialEq)]
pub(in crate::next::cloud) enum HistoryStep {
    Page(NextRoostPage),
    CatchingUp,
}

#[async_trait]
pub(in crate::next::cloud) trait Stream: Send + Sync {
    fn sender(&self) -> Option<&dyn send::Sender> {
        None
    }
    fn current(&self) -> bool;
    fn tail_authorized(&self) -> bool {
        self.current()
    }
    async fn changed(&self);
    async fn verify(&self) -> Result<(), Error>;
    async fn page(
        &self,
        reverse: bool,
        boundary: Option<&str>,
        limit: usize,
    ) -> Result<NextRoostPage, Error>;
    /// Progress is distinct from a busy reader. Only the native Roost
    /// adapter can attest durable progress on a continuation.
    async fn page_step(
        &self,
        reverse: bool,
        boundary: Option<&str>,
        limit: usize,
    ) -> Result<HistoryStep, Error> {
        self.page(reverse, boundary, limit)
            .await
            .map(HistoryStep::Page)
    }
}

#[async_trait]
impl Stream for NextCloudHistory {
    fn sender(&self) -> Option<&dyn send::Sender> {
        Some(self)
    }

    fn current(&self) -> bool {
        NextCloudHistory::current(self)
    }
    fn tail_authorized(&self) -> bool {
        NextCloudHistory::tail_authorized(self)
    }
    async fn changed(&self) {
        NextCloudHistory::changed(self).await;
    }
    async fn verify(&self) -> Result<(), Error> {
        NextCloudHistory::verify(self).await.map_err(reader_error)
    }
    async fn page(
        &self,
        reverse: bool,
        boundary: Option<&str>,
        limit: usize,
    ) -> Result<NextRoostPage, Error> {
        NextCloudHistory::page(self, reverse, boundary, limit)
            .await
            .map_err(reader_error)
    }
    async fn page_step(
        &self,
        reverse: bool,
        boundary: Option<&str>,
        limit: usize,
    ) -> Result<HistoryStep, Error> {
        match NextCloudHistory::page(self, reverse, boundary, limit).await {
            Ok(page) => Ok(HistoryStep::Page(page)),
            Err(error) if boundary.is_some() && is_catching_up_error(&error) => {
                Ok(HistoryStep::CatchingUp)
            }
            Err(error) => Err(reader_error(error)),
        }
    }
}

struct Observation {
    watch_id: WatchId,
    id: String,
    session: String,
    machine: String,
    projection: HistoryProjection,
    stream: Arc<dyn Stream>,
    stop: CancellationToken,
    waiting: tokio::sync::Mutex<()>,
    input: send::Ticket,
}

impl Drop for Observation {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

impl Observation {
    fn publishable(&self, tail: bool) -> bool {
        !self.stop.is_cancelled()
            && if tail {
                self.stream.tail_authorized()
            } else {
                self.stream.current()
            }
    }
}

#[derive(Default)]
struct State {
    visibility: Option<[u8; 32]>,
    issued: VecDeque<(String, String)>,
    created: VecDeque<(String, String)>,
    current: Option<Arc<Observation>>,
}

impl State {
    fn retire(&mut self) {
        if let Some(previous) = self.current.take() {
            previous.stop.cancel();
        }
    }

    fn machine(&self, session: &str) -> Result<&str, Error> {
        self.issued
            .iter()
            .chain(self.created.iter())
            .find(|(id, _)| id == session)
            .map(|(_, machine)| machine.as_str())
            .ok_or(Error::Unauthorized)
    }
}

#[derive(Default)]
pub(in crate::next::cloud) struct Slot {
    state: Mutex<State>,
    reading: tokio::sync::Mutex<()>,
}

impl Slot {
    /// Only rows actually delivered by this window's paged list are eligible.
    pub(super) fn remember(&self, visibility: [u8; 32], titles: Vec<(String, String, String)>) {
        let mut state = self.state.lock();
        if state.visibility.replace(visibility) != Some(visibility) {
            state.retire();
            state.issued.clear();
            state.created.clear();
        }
        for (id, _, machine) in titles {
            state.issued.retain(|(old, _)| *old != id);
            state.created.retain(|(old, _)| *old != id);
            state.issued.push_back((id, machine));
            if state.issued.len() > MAX_TARGETS {
                state.issued.pop_front();
            }
        }
        if state
            .current
            .as_ref()
            .is_some_and(|o| state.machine(&o.session) != Ok(o.machine.as_str()))
        {
            state.retire();
        }
    }

    /// Returns the list visibility digest captured on this slot so async
    /// creation only records a temporary target within the same visibility.
    pub(super) fn visibility(&self) -> Option<[u8; 32]> {
        self.state.lock().visibility
    }

    /// Authorizes a single temporary history target strictly after the owning
    /// scope confirmed `createSubmit`/`createReceipt` as `accepted` via Rust's
    /// immutable creation proof, and only while list `visibility` matches
    /// `expected_visibility`. Leaves list visibility, `issued`, and cursors intact.
    pub(super) fn remember_created(
        &self,
        expected_visibility: Option<[u8; 32]>,
        session: String,
        machine: String,
    ) {
        if session.trim().is_empty() || machine.trim().is_empty() {
            return;
        }
        let mut state = self.state.lock();
        if state.visibility != expected_visibility {
            return;
        }
        if state.issued.iter().any(|(id, _)| id == &session) {
            return;
        }
        state.created.retain(|(old, _)| *old != session);
        state.created.push_back((session, machine));
        if state.created.len() > MAX_CREATED_TARGETS {
            state.created.pop_front();
        }
    }

    pub(in crate::next::cloud) fn resolve_watch(&self, raw_id: &str) -> Result<WatchId, Error> {
        let state = self.state.lock();
        state
            .current
            .as_ref()
            .filter(|o| o.id == raw_id)
            .map(|o| o.watch_id)
            .ok_or(Error::Stale)
    }

    fn close_wire(&self, raw_id: &str) -> Result<Value, Error> {
        let mut state = self.state.lock();
        if state.current.as_ref().is_some_and(|o| o.id != raw_id) {
            return Err(Error::Stale);
        }
        state.retire();
        wire(json!({"closed":true}))
    }

    fn close(&self, id: WatchId) -> Result<Value, Error> {
        let mut state = self.state.lock();
        if state.current.as_ref().is_some_and(|o| o.watch_id != id) {
            return Err(Error::Stale);
        }
        state.retire();
        wire(json!({"closed":true}))
    }

    fn existing(&self, session: &str) -> Result<Arc<Observation>, Error> {
        let state = self.state.lock();
        state
            .current
            .as_ref()
            .filter(|o| o.session == session)
            .cloned()
            .ok_or(Error::Stale)
    }
}

/// A deadline also drops the RPC future. Release just its own observation
/// on that path, even when the caller never gets a reply to close it.
struct ReleaseOnFailure<'a> {
    slot: &'a Slot,
    id: Option<WatchId>,
}

impl Drop for ReleaseOnFailure<'_> {
    fn drop(&mut self) {
        if let Some(id) = self.id {
            let _closed = self.slot.close(id);
        }
    }
}

impl Scope {
    pub(super) async fn authorized(&self, flight: &Flight) -> Result<(), Error> {
        if self.encrypted {
            // Every native history page and heartbeat renews the verified
            // device and machine grants. A plaintext role cannot replace it.
            flight.catalog()?;
            return if self.cancel.is_cancelled() {
                Err(Error::Closed)
            } else {
                Ok(())
            };
        }
        // An overlapping heartbeat may already be checking the same role.
        // Wait for its result instead of publishing or rejecting too early.
        let check = tokio::select! {
            biased;
            () = self.cancel.cancelled() => return Err(Error::Closed),
            check = flight.check(&self.workspace.0, true) => check?,
        };
        if self.cancel.is_cancelled() {
            return Err(Error::Closed);
        }
        if !matches!(check, Some(Check::Finished(_, Ok(Admission::Owner)))) {
            return Err(Error::Stale);
        }
        Ok(())
    }
}

impl Directory {
    async fn wait_history(
        self: &Arc<Self>,
        window: &Window,
        scope: &Scope,
        current: &Observation,
    ) -> Result<Value, Error> {
        let _waiting = current.waiting.try_lock().map_err(|_| Error::Busy)?;
        let mut release = ReleaseOnFailure {
            slot: &scope.history,
            id: Some(current.watch_id),
        };
        let flight = scope.flight.upgrade().ok_or(Error::Stale)?;
        let heartbeat = async {
            // Bound the lifetime of an idle screen even if no room event is
            // available for a change of account, ownership or machine sharing.
            tokio::time::sleep(Duration::from_secs(5)).await;
            let login = self.history_owner(window, scope, &flight).await?;
            current.stream.verify().await?;
            self.confirm(&login).await?;
            scope.authorized(&flight).await?;
            Ok(!current.stream.current())
        };
        // A seal can also arrive during the heartbeat. Invalidate just the
        // read generation and require a freshly authorized tail in that case.
        let changed = tokio::select! {
            biased;
            () = current.stop.cancelled() => Err(Error::Closed),
            () = flight.invalidated() => Err(Error::Stale),
            () = current.stream.changed() => Ok(true),
            result = heartbeat => result,
        }
        .inspect_err(|error| {
            lody_telemetry::tracing::warn!(
                ?error,
                stopped = current.stop.is_cancelled(),
                scope_closed = scope.cancel.is_cancelled(),
                retired = flight.stale(),
                "Next history wait ended"
            );
        })?;
        if !changed {
            release.id = None;
        }
        wire(json!({"changed":changed}))
    }

    async fn history_page(
        &self,
        scope: &Scope,
        current: &Observation,
        flight: &Flight,
        login: &Arc<Login>,
        mut limits: Limits,
    ) -> Result<Value, Error> {
        let tail = matches!(limits.at, Position::Tail);
        if !current.publishable(tail) {
            return Err(Error::Stale);
        }
        let mut result = json!({
            "scopeId":scope.id, "workspaceId":scope.workspace.0, "sessionId":current.session,
            "historyId":current.id, "page":null
        });
        // Charge the cloud envelope as well as the portable page and both
        // opaque edges. Keep the same UTF-8 truncation and sibling handling.
        let budget = limits.bytes;
        let overhead = serde_json::to_vec(&json!({"value":result}))
            .map_err(|_| Error::InvalidRequest)?
            .len()
            .saturating_sub(4);
        limits.bytes = budget
            .checked_sub(u32::try_from(overhead).map_err(|_| Error::BudgetTooSmall)?)
            .ok_or(Error::BudgetTooSmall)?;
        let rows = usize::from(limits.rows);
        let at = limits.at.clone();
        let seek = current.projection.seek(limits)?;
        let step = tokio::select! {
            biased;
            () = current.stop.cancelled() => return Err(Error::Closed),
            () = flight.invalidated() => return Err(Error::Stale),
            () = current.stream.changed(), if !tail => return Err(Error::Stale),
            read = current.stream.page_step(seek.reverse, seek.boundary.as_deref(), rows) => read?,
        };
        if matches!(step, HistoryStep::CatchingUp) {
            if tail {
                return Err(Error::Stale);
            }
            // A continuation keeps the displayed text and its live grant. Renew
            // the native reader's device/machine proof just as for a full page.
            tokio::select! {
                biased;
                () = current.stop.cancelled() => return Err(Error::Closed),
                () = flight.invalidated() => return Err(Error::Stale),
                () = current.stream.changed() => return Err(Error::Stale),
                verified = current.stream.verify() => verified?,
            }
        }
        self.confirm(login).await?;
        scope.authorized(flight).await?;
        if !current.publishable(tail) {
            return Err(Error::Stale);
        }
        let obj = result.as_object_mut().ok_or(Error::Unconfirmed)?;
        match step {
            HistoryStep::Page(raw) => {
                obj.insert(
                    "page".to_owned(),
                    wire(current.projection.page(seek, raw)?)?,
                );
            }
            // Echo the verified opaque edge only. Do not advance the projection
            // or disclose the Roost cursor, the index header or intermediate rows.
            HistoryStep::CatchingUp => {
                obj.insert("catchingUp".to_owned(), wire(at)?);
            }
        }
        check_size(&json!({"value":result}), budget)?;
        Ok(result)
    }

    pub(super) async fn history_owner(
        self: &Arc<Self>,
        window: &Window,
        scope: &Scope,
        flight: &Arc<Flight>,
    ) -> Result<Arc<Login>, Error> {
        let (login, session) = self.authenticate().await?;
        window.ensure_flight(&login, flight)?;
        if !scope.encrypted {
            self.check_owner(&login, flight, session, &scope.workspace)
                .await?;
        }
        scope.authorized(flight).await?;
        Ok(login)
    }

    pub(in crate::next::cloud) async fn history(
        self: &Arc<Self>,
        window: &Window,
        request: Request,
    ) -> Result<Value, Error> {
        let scope = window
            .selection
            .active
            .lock()
            .clone()
            .ok_or(Error::Closed)?;
        let (workspace, scope_id, session_id, at, rows, bytes) = match request {
            Request::InputState(target) => {
                return self
                    .input(window, &scope, target, send::Action::State)
                    .await;
            }
            Request::InputSubmit {
                workspace_id,
                scope_id,
                session_id,
                history_id,
                target_id,
                input_id,
                text,
            } => {
                return self
                    .input(
                        window,
                        &scope,
                        send::Target::new(workspace_id, scope_id, session_id, history_id),
                        send::Action::Submit {
                            target: target_id,
                            id: input_id,
                            text,
                        },
                    )
                    .await;
            }
            Request::InputReceipt {
                workspace_id,
                scope_id,
                session_id,
                history_id,
                target_id,
                input_id,
            } => {
                return self
                    .input(
                        window,
                        &scope,
                        send::Target::new(workspace_id, scope_id, session_id, history_id),
                        send::Action::Receipt {
                            target: target_id,
                            id: input_id,
                        },
                    )
                    .await;
            }
            Request::TurnStop {
                workspace_id,
                scope_id,
                session_id,
                history_id,
                target_id,
                expected_turn_id,
            } => {
                return self
                    .input(
                        window,
                        &scope,
                        send::Target::new(workspace_id, scope_id, session_id, history_id),
                        send::Action::Stop {
                            target: target_id,
                            expected: expected_turn_id,
                        },
                    )
                    .await;
            }
            Request::HistoryClose {
                scope_id,
                history_id,
            } => {
                scope.resolve_scope(&scope_id)?;
                return scope.history.close_wire(&history_id);
            }
            Request::HistoryWait {
                workspace_id,
                scope_id,
                session_id,
                history_id,
            } => {
                scope.matches(&workspace_id, &scope_id)?;
                let watch_id = scope.history.resolve_watch(&history_id)?;
                let current = scope.history.existing(&session_id)?;
                if current.watch_id != watch_id {
                    return Err(Error::Stale);
                }
                return self.wait_history(window, &scope, &current).await;
            }
            Request::History {
                workspace_id,
                scope_id,
                session_id,
                at,
                limit,
                bytes,
            } => (
                workspace_id,
                scope_id,
                session_id,
                at.unwrap_or(Position::Tail),
                limit.unwrap_or(25),
                bytes.unwrap_or(32768),
            ),
        };
        scope.matches(&workspace, &scope_id)?;
        if !(1..=40).contains(&rows)
            || !(1024..=49152).contains(&bytes)
            || !matches!(
                at,
                Position::Tail | Position::Before(_) | Position::After(_)
            )
        {
            return Err(Error::InvalidRequest);
        }
        let _reading = scope.history.reading.try_lock().map_err(|_| Error::Busy)?;
        let tail = matches!(at, Position::Tail);
        let machine = {
            let mut state = scope.history.state.lock();
            let machine = state.machine(&session_id)?.to_owned();
            if tail {
                state.retire();
            }
            machine
        };
        // Reject a delayed continuation before it can trigger a role check
        // or cancel the replacement observation for the same session.
        let previous = if tail {
            None
        } else {
            let current = scope.history.existing(&session_id)?;
            current.projection.check_position(&at)?;
            Some(current)
        };
        let mut release = ReleaseOnFailure {
            slot: &scope.history,
            id: previous.as_ref().map(|current| current.watch_id),
        };
        let flight = scope.flight.upgrade().ok_or(Error::Stale)?;
        let login = self.history_owner(window, &scope, &flight).await?;
        let current = if let Some(previous) = previous {
            previous
        } else {
            let stop = scope.cancel.child_token();
            let stream = tokio::select! {
                biased;
                () = stop.cancelled() => return Err(Error::Closed),
                () = flight.invalidated() => return Err(Error::Stale),
                read = scope.reader.history(&session_id, &machine, stop.clone()) => read?,
            };
            let watch_id = window.selection.next_watch_id()?;
            let projection = HistoryProjection::new(
                scope.scope_id,
                watch_id,
                scope.workspace.clone(),
                SessionId(session_id.clone()),
                stop.clone(),
            );
            Arc::new(Observation {
                watch_id,
                id: Uuid::new_v4().to_string(),
                session: session_id,
                machine,
                stream,
                projection,
                stop,
                waiting: Default::default(),
                input: Default::default(),
            })
        };
        let read = self
            .history_page(
                &scope,
                &current,
                &flight,
                &login,
                Limits { at, rows, bytes },
            )
            .await?;
        let mut state = scope.history.state.lock();
        if state.machine(&current.session)? != current.machine
            || !current.publishable(tail)
            || flight.stale()
        {
            return Err(Error::Stale);
        }
        if tail {
            state.current = Some(current);
        }
        release.id = None;
        Ok(read)
    }
}

#[cfg(test)]
mod tests {
    use super::{Error, Slot};

    #[test]
    fn remember_created_grants_single_target_until_visibility_changes_or_promoted() {
        let slot = Slot::default();
        let vis_a = [1u8; 32];
        let vis_b = [2u8; 32];
        let before_load = slot.visibility();
        slot.remember(vis_a, vec![("s-old".into(), "Old".into(), "m-1".into())]);
        assert_eq!(slot.state.lock().machine("s-new"), Err(Error::Unauthorized));

        // Creation started before list visibility loaded must not write into `vis_a`.
        slot.remember_created(before_load, "s-pre".into(), "m-9".into());
        assert_eq!(slot.state.lock().machine("s-pre"), Err(Error::Unauthorized));

        // Already-promoted sessions in `issued` are never overwritten or duplicated in `created`.
        slot.remember_created(Some(vis_a), "s-old".into(), "m-other".into());
        {
            let state = slot.state.lock();
            assert_eq!(state.machine("s-old"), Ok("m-1"));
            assert!(state.created.is_empty());
        }

        slot.remember_created(Some(vis_a), "s-new".into(), "m-2".into());
        {
            let state = slot.state.lock();
            assert_eq!(state.machine("s-old"), Ok("m-1"));
            assert_eq!(state.machine("s-new"), Ok("m-2"));
            assert_eq!(state.created.len(), 1);
        }

        // Same visibility promoting `s-new` into the paged list removes it from `created`.
        slot.remember(vis_a, vec![("s-new".into(), "New".into(), "m-2".into())]);
        {
            let state = slot.state.lock();
            assert_eq!(state.machine("s-new"), Ok("m-2"));
            assert!(state.created.is_empty());
        }

        // Visibility change clears temporary created targets and rejects late writes from old visibility.
        slot.remember_created(Some(vis_a), "s-temp".into(), "m-3".into());
        slot.remember(vis_b, vec![]);
        slot.remember_created(Some(vis_a), "s-late".into(), "m-4".into());
        let state = slot.state.lock();
        assert_eq!(state.machine("s-temp"), Err(Error::Unauthorized));
        assert_eq!(state.machine("s-late"), Err(Error::Unauthorized));
        assert!(state.created.is_empty());
        assert!(state.issued.is_empty());
    }

    #[test]
    fn only_cloud_roost_catching_up_keeps_observation_alive() {
        use lody_ports::{ErrorCode, PortError, PortErrorKind};
        assert!(super::is_catching_up_error(&PortError::with_code(
            ErrorCode::RoostCatchingUp,
            "cloud_roost_catching_up"
        )));
        assert!(!super::is_catching_up_error(&PortError::new(
            PortErrorKind::Unavailable,
            "cloud_roost_catching_up"
        )));
        assert!(!super::is_catching_up_error(&PortError::new(
            PortErrorKind::Unavailable,
            "cloud_reader_busy"
        )));
        assert!(!super::is_catching_up_error(&PortError::new(
            PortErrorKind::Conflict,
            "cloud_roost_catching_up"
        )));
        assert!(!super::is_catching_up_error(&PortError::new(
            PortErrorKind::Forbidden,
            "cloud_roost_catching_up"
        )));
    }

    #[tokio::test]
    async fn page_step_default_never_keeps_observation_and_release_preserves_only_when_disarmed() {
        use super::{
            HistoryProjection, NextRoostPage, Observation, ReleaseOnFailure, SessionId, Stream,
            WatchId,
        };
        use async_trait::async_trait;
        use lody_app_protocol::next::{ScopeId, WorkspaceId};
        use std::sync::Arc;
        use tokio_util::sync::CancellationToken;

        struct StallStream;

        #[async_trait]
        impl Stream for StallStream {
            fn current(&self) -> bool {
                true
            }
            async fn changed(&self) {
                std::future::pending::<()>().await;
            }
            async fn verify(&self) -> Result<(), Error> {
                Ok(())
            }
            async fn page(
                &self,
                _reverse: bool,
                _boundary: Option<&str>,
                _limit: usize,
            ) -> Result<NextRoostPage, Error> {
                Err(Error::Stale)
            }
        }

        let stream = StallStream;
        assert_eq!(
            Stream::page_step(&stream, true, None, 1).await,
            Err(Error::Stale)
        );

        let slot = Slot::default();
        slot.remember([1u8; 32], vec![("s-1".into(), "S1".into(), "m-1".into())]);
        let stop = CancellationToken::new();
        let obs = Arc::new(Observation {
            watch_id: WatchId(1),
            id: "1".into(),
            session: "s-1".into(),
            machine: "m-1".into(),
            projection: HistoryProjection::new(
                ScopeId(1),
                WatchId(1),
                WorkspaceId("ws-1".into()),
                SessionId("s-1".into()),
                stop.clone(),
            ),
            stream: Arc::new(stream),
            stop,
            waiting: Default::default(),
            input: Default::default(),
        });
        slot.state.lock().current = Some(Arc::clone(&obs));

        // Disarming `ReleaseOnFailure` on `cloud_roost_catching_up` keeps the live observation.
        {
            let mut release = ReleaseOnFailure {
                slot: &slot,
                id: Some(obs.watch_id),
            };
            release.id = None;
        }
        assert!(slot.existing("s-1").is_ok());
        assert!(!obs.stop.is_cancelled());

        // Dropping `ReleaseOnFailure` on non-progress errors closes and cancels it.
        {
            let _release = ReleaseOnFailure {
                slot: &slot,
                id: Some(obs.watch_id),
            };
        }
        assert_eq!(slot.existing("s-1").err(), Some(Error::Stale));
        assert!(obs.stop.is_cancelled());
    }
}
