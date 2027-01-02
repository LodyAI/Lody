//! The local observer registers before its first read. One control mailbox
//! and one coalesced storage wake-up per view bound work even if a tab stops.
#[cfg(test)]
use super::source::{history_backend, validate_history_backend};
use super::{
    CAPS, DEADLINE, Host, port,
    source::{HistoryBackend, Source, history_backend_for, validate_history_backend_for},
};
use lody_app_protocol::next::*;
use lody_app_service::{Access, Authority, Observation, RefreshError};
use parking_lot::Mutex;
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::sync::{mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;

const MAX_WATCHES_PER_CONNECTION: usize = 64;

pub(super) struct Handle {
    commands: mpsc::Sender<Control>,
    cancel: CancellationToken,
    instance: Arc<()>,
}

impl Drop for Handle {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

struct SlotGuard {
    host: Arc<Host>,
    id: u32,
    instance: Arc<()>,
}

fn remove_watch_if_owner(watches: &Mutex<HashMap<u32, Handle>>, id: u32, instance: &Arc<()>) {
    let mut watches = watches.lock();
    if watches
        .get(&id)
        .is_some_and(|handle| Arc::ptr_eq(&handle.instance, instance))
    {
        watches.remove(&id);
    }
}

fn send_watch_control(
    watches: &Mutex<HashMap<u32, Handle>>,
    id: WatchId,
    command: Control,
) -> Result<(), Error> {
    watches
        .lock()
        .get(&id.0)
        .ok_or(Error::Closed)?
        .commands
        .try_send(command)
        .map_err(|e| match e {
            mpsc::error::TrySendError::Closed(_) => Error::Closed,
            mpsc::error::TrySendError::Full(_) => Error::Busy,
        })
}

fn check_watch_access(
    host: &Host,
    query: &Query,
    expected_backend: Option<HistoryBackend>,
) -> Result<(), Error> {
    if let (
        Query::History {
            workspace_id,
            session_id,
            ..
        },
        Some(expected),
    ) = (query, expected_backend)
    {
        if host.cancel.is_cancelled() || workspace_id != &host.owner.ws {
            return Err(Error::Unauthorized);
        }
        let (_, meta) = host.view_session_header(session_id)?;
        return validate_history_backend_for(host.is_cloud(), &meta, expected);
    }
    if host.check(query) != Access::Allowed(host.scope) {
        return Err(Error::Unauthorized);
    }
    Ok(())
}

fn refresh_outcome(send_failed: bool, err: Option<Error>) -> Result<bool, Error> {
    if let Some(err) = err {
        // Always terminate and notify the client on refresh error so the server
        // and client never diverge after a failed `view/read` refresh.
        return Err(err);
    }
    if send_failed {
        // The refresh caller timed out or disconnected before receiving the
        // reply. Surface an error so the spawned task notifies the view sink
        // instead of ending silently with a desynchronized observation.
        return Err(Error::Stale);
    }
    Ok(true)
}

impl Drop for SlotGuard {
    fn drop(&mut self) {
        remove_watch_if_owner(&self.host.watches, self.id, &self.instance);
    }
}

type RefreshReply = oneshot::Sender<Result<(RefreshResult, oneshot::Sender<()>), Error>>;

pub(super) enum Control {
    Ack(Ack),
    Refresh(u32, Refresh, RefreshReply),
}

fn try_insert_watch(
    watches: &mut HashMap<u32, Handle>,
    id: u32,
    handle: Handle,
) -> Result<(), Error> {
    if watches.contains_key(&id) {
        return Err(Error::InvalidRequest);
    }
    if watches.len() >= MAX_WATCHES_PER_CONNECTION {
        return Err(Error::Busy);
    }
    watches.insert(id, handle);
    Ok(())
}

impl Host {
    pub(super) fn control(&self, id: WatchId, command: Control) -> Result<(), Error> {
        send_watch_control(&self.watches, id, command)
    }

    pub(super) async fn refresh_canonical(
        &self,
        id: u32,
        req: Refresh,
    ) -> Result<(RefreshResult, oneshot::Sender<()>), Error> {
        let (tx, rx) = oneshot::channel();
        self.control(req.watch_id, Control::Refresh(id, req, tx))?;
        rx.await.map_err(|_| Error::Closed)?
    }

    pub(super) async fn start_canonical(
        self: &Arc<Self>,
        id: WatchId,
        request: Watch,
        open_cancel: CancellationToken,
    ) -> Result<(Snapshot, oneshot::Sender<()>), Error> {
        request.validate(CAPS)?;
        if self.check(&request.query) != Access::Allowed(self.scope) {
            return Err(Error::Unauthorized);
        }
        let check_open = || {
            if self.cancel.is_cancelled() || open_cancel.is_cancelled() {
                Err(Error::Closed)
            } else {
                Ok(())
            }
        };
        check_open()?;
        let cancel = self.cancel.child_token();
        let instance = Arc::new(());
        let (commands, rx) = mpsc::channel(4);
        let handle = Handle {
            commands,
            cancel: cancel.clone(),
            instance: Arc::clone(&instance),
        };
        {
            let mut watches = self.watches.lock();
            check_open()?;
            try_insert_watch(&mut watches, id.0, handle)?;
        }
        let slot = SlotGuard {
            host: Arc::clone(self),
            id: id.0,
            instance,
        };
        let mut revision = self.meta.revision();
        let mut history_backend_kind = None;
        let mut events = None;
        if let Query::History {
            workspace_id,
            session_id,
            ..
        } = &request.query
        {
            let (header_rev, meta) = self.view_session_header(session_id)?;
            let backend = history_backend_for(self.is_cloud(), &meta)?;
            revision = header_rev;
            let (tx, notices) = watch::channel(());
            match backend {
                HistoryBackend::Loro => {
                    if self.is_cloud() {
                        return Err(Error::Unsupported);
                    }
                    self.window
                        .next_loro_history_watch(workspace_id, session_id, tx, cancel.clone())
                        .await
                        .map_err(port)?;
                }
                HistoryBackend::Roost => {
                    self.window
                        .next_roost_watch(workspace_id, session_id, tx, cancel.clone())
                        .await
                        .map_err(port)?;
                }
            }
            let (_, current) = self.view_session_header(session_id)?;
            validate_history_backend_for(self.is_cloud(), &current, backend)?;
            history_backend_kind = Some(backend);
            events = Some(notices);
        } else if let Query::Navigation { workspace_id, .. } = &request.query {
            let (tx, notices) = watch::channel(());
            match self
                .window
                .next_pin_sections_watch(workspace_id, tx, cancel.clone())
                .await
            {
                Ok(()) => events = Some(notices),
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        reason = ?err,
                        workspace = %workspace_id.0,
                        "Next navigation pinSection watch unavailable"
                    );
                }
            }
        } else if let Query::Interactions {
            workspace_id,
            session_id,
        } = &request.query
        {
            if self.is_cloud() {
                let (header_rev, meta) = self.view_session_header(session_id)?;
                let backend = history_backend_for(true, &meta)?;
                if backend != HistoryBackend::Roost {
                    return Err(Error::Unsupported);
                }
                revision = header_rev;
                let (tx, notices) = watch::channel(());
                self.window
                    .next_roost_watch(workspace_id, session_id, tx, cancel.clone())
                    .await
                    .map_err(port)?;
                events = Some(notices);
            } else if let Ok((header_rev, meta)) = self.session_header(session_id)
                && history_backend_for(false, &meta).ok() == Some(HistoryBackend::Roost)
            {
                revision = header_rev;
                let (tx, notices) = watch::channel(());
                if self
                    .window
                    .next_roost_watch(workspace_id, session_id, tx, cancel.clone())
                    .await
                    .is_ok()
                {
                    events = Some(notices);
                }
            }
        }
        let source = self
            .capture_with_backend(&request.query, &request.window, history_backend_kind)
            .await?;
        check_open()?;
        check_watch_access(self, &request.query, history_backend_kind)?;
        let (observation, reply) =
            lody_app_service::open(self.as_ref(), &source, CAPS, id, request.clone())?;
        check_open()?;
        if let Some(old_id) = request.replace
            && old_id != id
        {
            self.watches.lock().remove(&old_id.0);
        }
        let (start_tx, start_rx) = oneshot::channel();
        let host = Arc::clone(self);
        lody_task_scope::spawn_named("app_server.next_watch", async move {
            let _slot = slot;
            let mut task = Task {
                host: &host,
                request,
                history_backend: history_backend_kind,
                observation,
                source,
                commands: rx,
            };
            let outcome =
                futures_util::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(async {
                    tokio::select! {
                        biased;
                        () = cancel.cancelled() => None,
                        result = task.run(revision, events, start_rx) => Some(result),
                    }
                }))
                .await;
            handle_watch_outcome(id, &cancel, &mut task.observation, outcome, |obs| {
                host.notify_canonical(obs);
            });
        });
        Ok((reply.result, start_tx))
    }
}

fn handle_watch_outcome(
    id: WatchId,
    cancel: &CancellationToken,
    observation: &mut Observation<Source>,
    outcome: Result<Option<Result<(), Error>>, Box<dyn std::any::Any + Send>>,
    notify: impl FnOnce(Notice),
) {
    let abnormal = match outcome {
        Ok(None) | Ok(Some(Ok(()))) => return,
        Ok(Some(Err(e))) => {
            if !cancel.is_cancelled() {
                lody_telemetry::tracing::warn!(reason = ?e, watch = id.0, "Desktop Next observation ended");
            }
            true
        }
        Err(payload) => {
            let reason = crate::router::panic_payload_message(&*payload);
            lody_telemetry::tracing::error!(
                reason,
                watch = id.0,
                "Desktop Next observation panicked"
            );
            true
        }
    };
    if abnormal
        && !cancel.is_cancelled()
        && let Ok(closed) = observation.terminate()
    {
        notify(Notice::Changed(closed));
    }
}

struct Task<'a> {
    host: &'a Host,
    request: Watch,
    history_backend: Option<HistoryBackend>,
    observation: Observation<Source>,
    source: Source,
    commands: mpsc::Receiver<Control>,
}

/// Tracks the last checked Meta revision and coalesces one deferred refresh
/// while a slow client has not sent Ready/Ack.
struct MetaGate {
    revision: u64,
    pending: bool,
}

impl MetaGate {
    fn new(revision: u64) -> Self {
        Self {
            revision,
            pending: false,
        }
    }

    fn reset(&mut self, revision: u64) {
        self.revision = revision;
        self.pending = false;
    }

    fn flush(&mut self) -> bool {
        std::mem::take(&mut self.pending)
    }

    /// Checks access immediately (before `verify` so `Busy`/`Unconfirmed` cannot
    /// freeze revocation), advances `revision` to avoid busy-looping, and either
    /// reloads now or remembers one deferred refresh until Ready/Ack.
    async fn on_change<V, VF, C>(
        &mut self,
        ready: bool,
        has_events: bool,
        mut ensure_access: impl FnMut() -> Result<(), Error>,
        verify: V,
        changed_since: C,
    ) -> Result<bool, Error>
    where
        V: FnOnce() -> VF,
        VF: std::future::Future<Output = Result<(), Error>>,
        C: FnOnce(u64) -> Result<(u64, bool), Error>,
    {
        ensure_access()?;
        verify().await?;
        let (next_rev, changed) = changed_since(self.revision)?;
        ensure_access()?;
        self.revision = next_rev;
        if changed && !has_events {
            if ready {
                return Ok(true);
            }
            self.pending = true;
        }
        Ok(false)
    }
}

impl Task<'_> {
    fn ensure_access(&self) -> Result<(), Error> {
        check_watch_access(self.host, &self.request.query, self.history_backend)
    }

    async fn reload(&self) -> Result<u64, Error> {
        self.ensure_access()?;
        let meta_rev = self.host.meta.revision();
        // Streaming updates use the same bounded tail seek as the initial
        // page. Neither acknowledging a snapshot nor awaiting changes may
        // rebuild the whole index for an otherwise idle conversation.
        let prepared = tokio::time::timeout(
            DEADLINE,
            self.host.capture_with_backend(
                &self.request.query,
                &self.request.window,
                self.history_backend,
            ),
        )
        .await
        .map_err(|_| Error::Unconfirmed)??;
        self.ensure_access()?;
        self.source.replace(prepared);
        Ok(meta_rev)
    }

    async fn reload_refresh<T>(
        &mut self,
        meta: &mut MetaGate,
        op: impl FnOnce(&mut Observation<Source>) -> Result<T, RefreshError>,
    ) -> Option<Result<T, Error>> {
        if self.host.cancel.is_cancelled() {
            return None;
        }
        let res = match self.reload().await {
            Ok(_) if self.host.cancel.is_cancelled() => Err(Error::Closed),
            Ok(meta_rev) => op(&mut self.observation)
                .inspect(|_| meta.reset(meta_rev))
                .map_err(|e| match e {
                    RefreshError::Failed(e) => e,
                    RefreshError::Invalidated(_) => Error::Unauthorized,
                }),
            Err(e) => Err(e),
        };
        (!self.host.cancel.is_cancelled()).then_some(res)
    }

    async fn run(
        &mut self,
        revision: u64,
        mut events: Option<watch::Receiver<()>>,
        start_rx: oneshot::Receiver<()>,
    ) -> Result<(), Error> {
        if start_rx.await.is_err() {
            return Ok(());
        }
        let mut meta = MetaGate::new(revision);
        let mut verify = tokio::time::interval(Duration::from_secs(5));
        verify.reset();
        verify.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let target = match &self.request.query {
            Query::Session { session_id, .. }
            | Query::History { session_id, .. }
            | Query::Interactions { session_id, .. } => Some(session_id.0.clone()),
            Query::Sessions { .. }
            | Query::Badge { .. }
            | Query::Navigation { .. }
            | Query::RuntimeState { .. }
            | Query::WorkspaceCatalog { .. }
            | Query::MachineFlock { .. }
            | Query::Schedules { .. }
            | Query::Bots { .. } => None,
        };
        let target_ref = target.as_deref();
        let is_interactions = matches!(self.request.query, Query::Interactions { .. });
        let events_suppress_meta = events.is_some()
            && target_ref.is_some()
            && !matches!(self.request.query, Query::Interactions { .. });
        let mut interaction_poll = tokio::time::interval(Duration::from_secs(3));
        interaction_poll.reset();
        interaction_poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            let refresh_view = tokio::select! {
                biased;
                command = self.commands.recv() => match command {
                    None => return Ok(()),
                    Some(Control::Ack(ack)) => {
                        if !self.observation.acknowledge(ack) {
                            return Err(Error::Stale);
                        }
                        meta.flush() || self.observation.has_pending()
                    }
                    Some(Control::Refresh(id, req, tx)) => {
                        let (gate_tx, gate_rx) = oneshot::channel();
                        let Some(res) = self.reload_refresh(&mut meta, |o| o.refresh_result(self.host, id, req).map(|r| (r.result, gate_tx))).await else {
                            drop(tx.send(Err(Error::Closed)));
                            return Ok(());
                        };
                        let err = res.as_ref().err().copied();
                        if !refresh_outcome(tx.send(res).is_err(), err)? || gate_rx.await.is_err() { return Ok(()); }
                        meta.flush()
                    }
                },
                _ = verify.tick() => {
                    self.ensure_access()?;
                    self.host.verify().await?;
                    self.ensure_access()?;
                    false
                },
                _ = async {
                    if is_interactions {
                        interaction_poll.tick().await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                } => {
                    self.ensure_access()?;
                    self.host.verify().await?;
                    self.ensure_access()?;
                    true
                },
                meta_change = self.host.meta.changed(meta.revision) => {
                    meta_change.map_err(port)?;
                    meta.on_change(
                        true,
                        events_suppress_meta,
                        || self.ensure_access(),
                        || self.host.verify(),
                        |since| {
                            self.host
                                .meta
                                .session_changed_since(since, target_ref)
                                .map_err(port)
                        },
                    )
                    .await?
                },
                event = async {
                    match events.as_mut() {
                        Some(rx) => rx.changed().await.map_err(|_| Error::Closed),
                        None => std::future::pending().await,
                    }
                } => {
                    event?;
                    self.ensure_access()?;
                    self.host.verify().await?;
                    self.ensure_access()?;
                    true
                }
            };
            if !refresh_view {
                continue;
            }
            if self.host.cancel.is_cancelled() {
                return Ok(());
            }
            meta.reset(self.reload().await?);
            if self.host.cancel.is_cancelled() {
                return Ok(());
            }
            self.observation.changed();
            if let Some(notice) = self.observation.poll(self.host)? {
                if self.host.cancel.is_cancelled() {
                    return Ok(());
                }
                self.host.notify_canonical(notice);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn make_handle() -> (Handle, mpsc::Receiver<Control>, CancellationToken, Arc<()>) {
        let (commands, rx) = mpsc::channel(4);
        let cancel = CancellationToken::new();
        let instance = Arc::new(());
        let handle = Handle {
            commands,
            cancel: cancel.clone(),
            instance: Arc::clone(&instance),
        };
        (handle, rx, cancel, instance)
    }

    #[test]
    fn old_slot_drop_and_duplicate_close_never_evict_replacement_handle() {
        let watches = Mutex::new(HashMap::new());
        let (h1, _rx1, c1, i1) = make_handle();
        let (h2, _rx2, c2, i2) = make_handle();

        watches.lock().insert(7, h1);
        let replaced = watches.lock().insert(7, h2);
        drop(replaced);
        assert!(c1.is_cancelled());
        assert!(!c2.is_cancelled());

        // Late cleanup for the old instance leaves the replacement active.
        remove_watch_if_owner(&watches, 7, &i1);
        assert!(watches.lock().contains_key(&7));
        assert!(!c2.is_cancelled());

        // First removal cancels the replacement; duplicate removal is a safe no-op.
        remove_watch_if_owner(&watches, 7, &i2);
        assert!(c2.is_cancelled());
        assert!(watches.lock().is_empty());
        remove_watch_if_owner(&watches, 7, &i2);
        assert!(watches.lock().is_empty());
    }

    #[test]
    fn control_mailbox_is_bounded_and_fails_closed_when_removed() {
        let watches = Mutex::new(HashMap::new());
        let (h, _rx, cancel, _instance) = make_handle();
        watches.lock().insert(3, h);

        let ack = Ack {
            watch_id: WatchId(3),
            seen_seq: 0,
            revision: Revision(1),
        };
        for _ in 0..4 {
            assert_eq!(
                send_watch_control(&watches, WatchId(3), Control::Ack(ack)),
                Ok(())
            );
        }
        assert_eq!(
            send_watch_control(&watches, WatchId(3), Control::Ack(ack)),
            Err(Error::Busy)
        );
        // Removing the watch succeeds even when its control mailbox is full.
        watches.lock().remove(&3);
        assert!(cancel.is_cancelled());
        assert_eq!(
            send_watch_control(&watches, WatchId(3), Control::Ack(ack)),
            Err(Error::Closed)
        );
    }

    #[test]
    fn history_backend_requires_explicit_value_and_rejects_switches() {
        let row = |val: Option<Value>| {
            let mut m = serde_json::Map::new();
            if let Some(v) = val {
                m.insert("historyBackend".to_owned(), v);
            }
            m
        };
        let roost = row(Some(json!("roost")));
        let loro = row(Some(json!("loro")));
        assert_eq!(history_backend(&roost), Ok(HistoryBackend::Roost));
        assert_eq!(history_backend(&loro), Ok(HistoryBackend::Loro));
        assert_eq!(history_backend(&row(None)), Err(Error::Unauthorized));
        assert_eq!(
            history_backend(&row(Some(Value::Null))),
            Err(Error::Unauthorized)
        );
        assert_eq!(
            history_backend(&row(Some(json!("other")))),
            Err(Error::Unauthorized)
        );
        assert_eq!(
            history_backend(&row(Some(json!(1)))),
            Err(Error::Unauthorized)
        );

        assert_eq!(
            validate_history_backend(&roost, HistoryBackend::Roost),
            Ok(())
        );
        assert_eq!(
            validate_history_backend(&loro, HistoryBackend::Loro),
            Ok(())
        );
        assert_eq!(
            validate_history_backend(&loro, HistoryBackend::Roost),
            Err(Error::Stale)
        );
        assert_eq!(
            validate_history_backend(&roost, HistoryBackend::Loro),
            Err(Error::Stale)
        );
        assert_eq!(
            validate_history_backend(&row(None), HistoryBackend::Loro),
            Err(Error::Unauthorized)
        );
    }

    #[test]
    fn refresh_outcome_always_terminates_watch_on_error_so_client_is_notified() {
        assert_eq!(refresh_outcome(true, None), Err(Error::Stale));
        assert_eq!(
            refresh_outcome(true, Some(Error::Unauthorized)),
            Err(Error::Unauthorized)
        );
        assert_eq!(
            refresh_outcome(false, Some(Error::Stale)),
            Err(Error::Stale)
        );
        assert_eq!(refresh_outcome(false, Some(Error::Busy)), Err(Error::Busy));
        assert_eq!(
            refresh_outcome(false, Some(Error::Unauthorized)),
            Err(Error::Unauthorized)
        );
        assert_eq!(refresh_outcome(false, None), Ok(true));
    }

    #[tokio::test]
    async fn meta_gate_revokes_while_not_ready_without_freezing_on_unconfirmed() {
        let mut gate = MetaGate::new(1);
        for err in [Error::Unauthorized, Error::Stale] {
            let res = gate
                .on_change(
                    false,
                    false,
                    || Err(err),
                    || async { Err(Error::Unconfirmed) },
                    |rev| Ok((rev + 1, true)),
                )
                .await;
            assert_eq!(res, Err(err));
            assert_eq!(gate.revision, 1);
            assert!(!gate.flush());
        }
    }

    #[tokio::test]
    async fn meta_gate_coalesces_while_blocked_avoids_busy_loop_and_skips_history_reload() {
        // Slow peer (!ready): advance revision, coalesce relevant change, do not reload yet.
        let mut gate = MetaGate::new(10);
        assert_eq!(
            gate.on_change(
                false,
                false,
                || Ok(()),
                || async { Ok(()) },
                |since| {
                    assert_eq!(since, 10);
                    Ok((11, true))
                },
            )
            .await,
            Ok(false)
        );
        assert_eq!(gate.revision, 11);
        // Subsequent unrelated change advances revision without clearing pending.
        assert_eq!(
            gate.on_change(
                false,
                false,
                || Ok(()),
                || async { Ok(()) },
                |since| {
                    assert_eq!(since, 11);
                    Ok((12, false))
                },
            )
            .await,
            Ok(false)
        );
        assert_eq!(gate.revision, 12);
        assert!(gate.flush());
        assert!(!gate.flush());

        // Ready peer: unrelated change does not refresh; relevant change refreshes immediately.
        assert_eq!(
            gate.on_change(
                true,
                false,
                || Ok(()),
                || async { Ok(()) },
                |_| Ok((13, false)),
            )
            .await,
            Ok(false)
        );
        assert_eq!(
            gate.on_change(
                true,
                false,
                || Ok(()),
                || async { Ok(()) },
                |_| Ok((14, true)),
            )
            .await,
            Ok(true)
        );

        // History watch (has_events = true) advances revision without queuing extra refresh.
        assert_eq!(
            gate.on_change(
                false,
                true,
                || Ok(()),
                || async { Ok(()) },
                |_| Ok((15, true)),
            )
            .await,
            Ok(false)
        );
        assert_eq!(gate.revision, 15);
        assert!(!gate.flush());

        // Refresh reset clears any queued pending bit at the new snapshot revision.
        assert_eq!(
            gate.on_change(
                false,
                false,
                || Ok(()),
                || async { Ok(()) },
                |_| Ok((16, true)),
            )
            .await,
            Ok(false)
        );
        gate.reset(16);
        assert_eq!(gate.revision, 16);
        assert!(!gate.flush());

        // Post-verify revocation still fails closed without advancing revision.
        let mut checks = 0;
        assert_eq!(
            gate.on_change(
                false,
                false,
                || {
                    checks += 1;
                    if checks == 1 {
                        Ok(())
                    } else {
                        Err(Error::Unauthorized)
                    }
                },
                || async { Ok(()) },
                |_| Ok((17, true)),
            )
            .await,
            Err(Error::Unauthorized)
        );
        assert_eq!(gate.revision, 16);
        assert!(!gate.flush());
    }

    #[test]
    fn badge_watch_coalesces_unchanged_replaces_changes_and_revokes() {
        use std::sync::atomic::{AtomicBool, Ordering};

        struct ToggleAuth(AtomicBool);
        impl Authority for ToggleAuth {
            fn check(&self, q: &Query) -> Access {
                if self.0.load(Ordering::SeqCst)
                    && matches!(q, Query::Badge { workspace_id } if workspace_id.0 == "ws-1")
                {
                    Access::Allowed(ScopeId(9))
                } else {
                    Access::Denied
                }
            }
        }

        let auth = ToggleAuth(AtomicBool::new(true));
        let source = crate::next::source::badge_source_for_test(10, 2, 1);
        let watch = Watch {
            query: Query::Badge {
                workspace_id: WorkspaceId("ws-1".to_owned()),
            },
            window: Window::tail(1, MESSAGE_BYTES),
            push: Some(Push {
                frames: 1,
                bytes: MESSAGE_BYTES,
                replace: true,
            }),
            replace: None,
        };
        let (mut obs, reply) =
            lody_app_service::open(&auth, &source, CAPS, WatchId(5), watch).expect("open badge");
        assert_eq!(reply.result.page.revision, Revision(10));
        assert_eq!(reply.result.page.items.len(), 1);
        assert_eq!(
            reply.result.page.items[0].id,
            TurnId(crate::next::source::BADGE_ROW_ID.to_owned())
        );
        assert!(reply.result.page.items[0].body.is_empty());
        assert_eq!(
            reply.result.page.items[0].detail,
            Some(RowDetail::Badge {
                unread: 2,
                waiting: 1
            })
        );

        // Unchanged counts with the same revision emit no notification.
        source.replace(crate::next::source::badge_source_for_test(10, 2, 1));
        obs.changed();
        assert_eq!(obs.poll(&auth), Ok(None));

        // Changed counts with a newer revision emit a single ReplaceRow frame.
        source.replace(crate::next::source::badge_source_for_test(11, 0, 3));
        obs.changed();
        let Some(Notice::Changed(changed)) = obs.poll(&auth).expect("poll replace") else {
            panic!("expected Change::ReplaceRow notice");
        };
        assert_eq!(changed.watch_id, WatchId(5));
        assert_eq!(changed.seq, 1);
        let Change::ReplaceRow {
            base,
            revision,
            item,
            ..
        } = changed.change
        else {
            panic!("expected ReplaceRow");
        };
        assert_eq!(base, Revision(10));
        assert_eq!(revision, Revision(11));
        assert_eq!(
            item.detail,
            Some(RowDetail::Badge {
                unread: 0,
                waiting: 3
            })
        );
        assert!(obs.acknowledge(Ack {
            watch_id: WatchId(5),
            seen_seq: 1,
            revision: Revision(11),
        }));

        // Filling the 1-frame push window leaves a subsequent mutation pending until Ack frees credit.
        source.replace(crate::next::source::badge_source_for_test(12, 1, 2));
        obs.changed();
        assert!(matches!(obs.poll(&auth), Ok(Some(Notice::Changed(_)))));
        source.replace(crate::next::source::badge_source_for_test(13, 2, 2));
        obs.changed();
        assert_eq!(obs.poll(&auth), Ok(None));
        assert!(obs.has_pending());
        assert!(obs.acknowledge(Ack {
            watch_id: WatchId(5),
            seen_seq: 2,
            revision: Revision(12),
        }));
        assert!(obs.has_pending());
        let Some(Notice::Changed(flushed)) = obs.poll(&auth).expect("poll flushed after ack")
        else {
            panic!("expected flushed ReplaceRow after ack freed credit");
        };
        assert_eq!(flushed.seq, 3);
        assert!(!obs.has_pending());

        // Revocation invalidates the scope instead of leaking new counts.
        auth.0.store(false, Ordering::SeqCst);
        source.replace(crate::next::source::badge_source_for_test(14, 9, 9));
        obs.changed();
        assert_eq!(
            obs.poll(&auth),
            Ok(Some(Notice::Invalidated(Invalidation {
                scope_id: ScopeId(9),
            })))
        );
        assert_eq!(obs.poll(&auth), Err(Error::Closed));
    }

    #[test]
    fn watch_cap_allows_64_simultaneous_watches_and_rejects_65th_with_busy() {
        let mut watches = HashMap::new();
        for id in 1..=MAX_WATCHES_PER_CONNECTION as u32 {
            let (h, _rx, _cancel, _instance) = make_handle();
            assert_eq!(try_insert_watch(&mut watches, id, h), Ok(()));
        }
        assert_eq!(watches.len(), 64);
        assert!(watches.len() > 8);

        let (dup, _rx, _cancel, _instance) = make_handle();
        assert_eq!(
            try_insert_watch(&mut watches, 1, dup),
            Err(Error::InvalidRequest)
        );

        let (overflow, _rx, _cancel, _instance) = make_handle();
        assert_eq!(
            try_insert_watch(
                &mut watches,
                MAX_WATCHES_PER_CONNECTION as u32 + 1,
                overflow
            ),
            Err(Error::Busy)
        );

        // Removing one frees a slot for the 65th watch.
        watches.remove(&1);
        let (replacement, _rx, _cancel, _instance) = make_handle();
        assert_eq!(
            try_insert_watch(
                &mut watches,
                MAX_WATCHES_PER_CONNECTION as u32 + 1,
                replacement
            ),
            Ok(())
        );
        assert_eq!(watches.len(), 64);
    }

    #[tokio::test]
    async fn watch_task_panic_emits_closed_notice_for_client_reconnect() {
        struct AllowAllAuth;
        impl Authority for AllowAllAuth {
            fn check(&self, q: &Query) -> Access {
                match q {
                    Query::Badge { workspace_id } if workspace_id.0 == "ws-1" => {
                        Access::Allowed(ScopeId(7))
                    }
                    _ => Access::Denied,
                }
            }
        }
        let auth = AllowAllAuth;
        let source = crate::next::source::badge_source_for_test(1, 0, 0);
        let watch = Watch {
            query: Query::Badge {
                workspace_id: WorkspaceId("ws-1".to_owned()),
            },
            window: Window::tail(1, MESSAGE_BYTES),
            push: Some(Push {
                frames: 1,
                bytes: MESSAGE_BYTES,
                replace: true,
            }),
            replace: None,
        };
        let (mut obs, _) =
            lody_app_service::open(&auth, &source, CAPS, WatchId(42), watch).expect("open badge");
        let cancel = CancellationToken::new();
        let mut notices = Vec::new();
        let outcome = futures_util::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(async {
            panic!("injected watch loop panic");
        }))
        .await;
        handle_watch_outcome(WatchId(42), &cancel, &mut obs, outcome, |n| notices.push(n));
        assert_eq!(notices.len(), 1);
        assert!(matches!(
            &notices[0],
            Notice::Changed(Changed {
                watch_id: WatchId(42),
                change: Change::Closed,
                ..
            })
        ));
    }
}
