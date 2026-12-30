//! The local observer registers before its first read. One control mailbox
//! and one coalesced storage wake-up per view bound work even if a tab stops.
use super::{CAPS, DEADLINE, Host, port, source::Source, wire};
use lody_app_protocol::next::*;
use lody_app_service::{Access, Authority, Observation, RefreshError};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::sync::{mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;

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

impl Drop for SlotGuard {
    fn drop(&mut self) {
        remove_watch_if_owner(&self.host, self.id, &self.instance);
    }
}

fn remove_watch_if_owner(host: &Host, id: u32, instance: &Arc<()>) {
    let mut watches = host.watches.lock();
    if watches
        .get(&id)
        .is_some_and(|handle| Arc::ptr_eq(&handle.instance, instance))
    {
        watches.remove(&id);
    }
}

pub(super) enum Control {
    Ready,
    Ack(Ack),
    Refresh(
        u32,
        Refresh,
        oneshot::Sender<Result<Reply<Snapshot>, Error>>,
    ),
}

impl Host {
    pub(super) fn control(&self, id: WatchId, command: Control) -> Result<(), Error> {
        self.watches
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

    pub(super) async fn refresh(&self, id: u32, req: Refresh) -> Result<Value, Error> {
        let (tx, rx) = oneshot::channel();
        self.control(req.watch_id, Control::Refresh(id, req, tx))?;
        wire(rx.await.map_err(|_| Error::Closed)??)
    }

    pub(super) async fn start(
        self: &Arc<Self>,
        id: WatchId,
        request: Watch,
    ) -> Result<Value, Error> {
        request.validate(CAPS)?;
        // Scrolled pages are one-shot reads. Only the live edge consumes push credit.
        if request.window.at != Position::Tail || request.push.is_some_and(|p| p.frames != 1) {
            return Err(Error::InvalidRequest);
        }
        if self.check(&request.query) != Access::Allowed(self.scope) {
            return Err(Error::Unauthorized);
        }
        // Reserve the watch slot before awaiting storage registration or capture
        // so concurrent calls cannot bypass the per-connection watch limit.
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
            if cancel.is_cancelled() {
                return Err(Error::Closed);
            }
            if watches.contains_key(&id.0) {
                return Err(Error::InvalidRequest);
            }
            if watches.len() >= 8 {
                return Err(Error::Busy);
            }
            watches.insert(id.0, handle);
        }
        let slot = SlotGuard {
            host: Arc::clone(self),
            id: id.0,
            instance,
        };
        let mut revision = self.meta.revision();
        let mut events = None;
        if let Query::History {
            workspace_id,
            session_id,
            ..
        } = &request.query
        {
            let (tx, notices) = watch::channel(());
            self.window
                .next_roost_watch(workspace_id, session_id, tx, cancel.clone())
                .await
                .map_err(port)?;
            events = Some(notices);
        }
        let source = self.capture(&request.query, &request.window).await?;
        let (observation, reply) =
            lody_app_service::open(self.as_ref(), &source, CAPS, id, request.clone())?;
        let result = wire(reply)?;
        if cancel.is_cancelled() {
            return Err(Error::Closed);
        }
        let host = Arc::clone(self);
        drop(tokio::spawn(async move {
            let _slot = slot;
            let mut task = Task {
                host: &host,
                request,
                observation,
                source,
                commands: rx,
            };
            let outcome = tokio::select! {
                biased;
                () = cancel.cancelled() => return,
                result = task.run(&mut revision, events) => result,
            };
            // A dropped source belongs to this view, not the entire connection.
            if let Err(e) = outcome
                && !cancel.is_cancelled()
            {
                lody_telemetry::tracing::warn!(reason = ?e, watch = id.0, "Desktop Next observation ended");
                (host.sink)(lody_client::desktop_workspace::DesktopEvent {
                    channel: lody_client::desktop_workspace::DesktopChannel::Next,
                    payload: json!({
                        "workspaceId": host.owner.ws,
                        "scopeId": host.scope,
                        "watchId": id,
                        "error": e,
                    }),
                });
            }
        }));
        Ok(result)
    }
}

struct Task<'a> {
    host: &'a Host,
    request: Watch,
    observation: Observation<Source>,
    source: Source,
    commands: mpsc::Receiver<Control>,
}

impl Task<'_> {
    async fn reload(&self) -> Result<u64, Error> {
        let meta_rev = self.host.meta.revision();
        // Streaming updates use the same bounded tail seek as the initial
        // page. Neither acknowledging a snapshot nor awaiting changes may
        // rebuild the whole index for an otherwise idle conversation.
        let prepared = tokio::time::timeout(
            DEADLINE,
            self.host.capture(&self.request.query, &self.request.window),
        )
        .await
        .map_err(|_| Error::Unconfirmed)??;
        self.source.replace(prepared);
        Ok(meta_rev)
    }

    async fn run(
        &mut self,
        revision: &mut u64,
        mut events: Option<watch::Receiver<()>>,
    ) -> Result<(), Error> {
        // Ready arrives after the peer has consumed the initial/refresh reply.
        // A patch unlocks only after the SDK applies and acknowledges it.
        let mut ready = false;
        let mut verify = tokio::time::interval(Duration::from_secs(5));
        verify.reset();
        verify.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            let refresh_view = tokio::select! {
                biased;
                command = self.commands.recv() => match command {
                    None => return Ok(()),
                    Some(Control::Ready) => {
                        ready = true;
                        false
                    }
                    Some(Control::Ack(ack)) => {
                        if !self.observation.acknowledge(ack) {
                            return Err(Error::Stale);
                        }
                        ready = true;
                        false
                    }
                    Some(Control::Refresh(id, req, reply)) => {
                        let result=match self.reload().await {
                            Ok(meta_rev) => self.observation.refresh(self.host,id,req)
                                .inspect(|_| *revision=meta_rev)
                                .map_err(|e| match e {
                                    RefreshError::Failed(e) => e,
                                    RefreshError::Invalidated(_) => Error::Unauthorized,
                                }),
                            Err(e) => Err(e),
                        };
                        let failed=result.is_err();
                        if reply.send(result).is_err() || failed {return Ok(());}
                        false
                    }
                },
                _ = verify.tick() => {
                    self.host.verify().await?;
                    if self.host.check(&self.request.query) != Access::Allowed(self.host.scope) {
                        return Err(Error::Unauthorized);
                    }
                    false
                },
                meta_change = self.host.meta.changed(*revision), if ready => {
                    meta_change.map_err(port)?;
                    let target = match &self.request.query {
                        Query::Session { session_id, .. }
                        | Query::History { session_id, .. } => Some(session_id.0.as_str()),
                        Query::Sessions { .. } => None,
                    };
                    let (next_rev, changed) = self
                        .host
                        .meta
                        .session_changed_since(*revision, target)
                        .map_err(port)?;
                    if self.host.check(&self.request.query) != Access::Allowed(self.host.scope) {
                        return Err(Error::Unauthorized);
                    }
                    *revision = next_rev;
                    changed && events.is_none()
                },
                event = async {
                    match events.as_mut() {
                        Some(rx) => rx.changed().await.map_err(|_| Error::Closed),
                        None => std::future::pending().await,
                    }
                }, if ready => {
                    event?;
                    true
                }
            };
            if !refresh_view {
                continue;
            }
            *revision = self.reload().await?;
            self.observation.changed();
            if let Some(notice) = self.observation.poll(self.host)? {
                self.host.notify(notice);
                ready = false;
            }
        }
    }
}
