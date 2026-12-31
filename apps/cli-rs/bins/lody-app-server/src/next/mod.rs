//! Experimental Desktop adapters. The sandbox receives projections only,
//! never a repository handle or host privileges.
mod agents;
mod attachments;
mod blocks;
#[cfg(feature = "connected")]
pub(crate) mod cloud;
mod composer;
mod drafts;
mod local_file;
mod locate;
mod pending;
mod reconcile;
mod save;
pub(crate) use self::pending::NextPendingStore;
mod assets;
mod automation;
mod bots;
mod branch;
mod catalog;
mod diagnostics;
mod diff;
mod doc;
mod files;
mod goals;
mod inbox;
mod input;
mod interaction;
mod list;
mod manage;
mod message;
mod preferences;
mod project_dialog;
mod projects;
mod proposals;
mod provider;
mod queue;
mod relations;
mod repository;
mod rewrite;
mod schedule;
mod search;
mod terminal;
mod terminate;
#[cfg(test)]
#[path = "test_support.rs"]
mod test_support;
mod workflow;

mod source;
mod status;
mod watch;

use lody_app_protocol::next::*;
use lody_app_service::{Access, Authority, LocalRange};
use lody_client::desktop_workspace::{
    DesktopChannel, DesktopEvent, DesktopEventSink, DesktopWindow, NextMeta,
};
use lody_mobile_projection::next_message::{
    asset_chunk_to_range, asset_index_from_list, compare_roost_keys, range_asset_chunk_payload,
    range_asset_list_payload, slice_entry_range, summarize_session_facts,
};
use lody_ports::UserId;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use self::source::{Cursors, HistoryBackend};
pub(crate) use self::source::ListRegistry;
use crate::router::AppServerState;
use crate::router_helpers::next_wire::{
    Choices, Chunk, Control, Lookup, NewSession, Stop, data, parse, port, wire,
};
use crate::router_helpers::{
    CanonicalNextSink, loro_facts_request, merge_around_roost_pages, optional_anchor_key,
    resolve_workspace_user_id, validate_workspace_id,
};

const CAPS: Capabilities = Capabilities {
    role: ClientRole::UiClient,
    history: true,
    submit: true,
    input_receipt: true,
    turn_stop: true,
    view_delta: Some(1),
};
const DEADLINE: Duration = Duration::from_secs(12);

/// Keep the opt-in experiment out of the regular installation even when
/// the caller supplies the default path explicitly through an environment variable.
pub(crate) fn isolated_local_dir(env: &lody_env::HostEnv, dir: &std::path::Path) -> bool {
    use lody_env::InstallationPlatform::{Cloud, Local};
    let Some(home) = env
        .home_dir
        .as_ref()
        .and_then(|home| home.canonicalize().ok())
    else {
        return false;
    };
    if env.platform != Local || env.is_default_data_dir || !dir.is_absolute() || dir != env.data_dir
    {
        return false;
    }
    let Ok(path) = dir.canonicalize() else {
        return false;
    };
    [Local, Cloud].into_iter().all(|platform| {
        let default = home.join(platform.data_directory_name());
        let reserved = default.canonicalize().unwrap_or(default);
        !path.starts_with(&reserved) && !reserved.starts_with(&path)
    })
}

#[derive(Default)]
pub(crate) struct Connection {
    host: Mutex<Option<Arc<Host>>>,
    canonical_sink: Mutex<Option<CanonicalNextSink>>,
    cancel: CancellationToken,
    #[cfg(feature = "connected")]
    cloud: cloud::Window,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Owner {
    ws: WorkspaceId,
    user: UserId,
    machine: MachineId,
}

impl Owner {
    /// Only the daemon's verified data-directory workspace is eligible. Never
    /// derive an owner from a slug, an lw_ prefix or an input supplied by a UI.
    async fn resolve(server: &AppServerState) -> Result<Self, Error> {
        let machine = server
            .agent_subsystem
            .active_machine_id()
            .ok_or(Error::Busy)?;
        let dir = server.data_dir.clone();
        tokio::task::spawn_blocking(move || {
            let (ws, user) =
                lody_entry::default_session_scope(&dir, &machine).ok_or(Error::Unauthorized)?;
            Ok(Self {
                ws,
                user,
                machine: MachineId(machine),
            })
        })
        .await
        .map_err(|_| Error::Unconfirmed)?
    }
    async fn resolve_for_workspace(
        server: &AppServerState,
        requested: Option<&WorkspaceId>,
        allow_implicit_local: bool,
    ) -> Result<(Self, bool), Error> {
        let Some(ws) = requested else {
            return if allow_implicit_local {
                Ok((Self::resolve(server).await?, false))
            } else {
                Err(Error::Unauthorized)
            };
        };
        validate_workspace_id(ws)?;
        let machine = server.agent_subsystem.active_machine_id().ok_or(Error::Busy)?;
        let (dir, ws_cloned, machine_cloned) =
            (server.data_dir.clone(), ws.clone(), machine.clone());
        let user = tokio::task::spawn_blocking(move || {
            resolve_workspace_user_id(&dir, &machine_cloned, &ws_cloned)
        })
        .await
        .map_err(|_| Error::Unconfirmed)??;
        Ok((Self { ws: ws.clone(), user, machine: MachineId(machine) }, true))
    }
}

pub(crate) struct AttachedScope {
    pub(crate) scope_id: ScopeId,
    pub(crate) workspace_id: WorkspaceId,
    pub(crate) machine_id: MachineId,
    pub(crate) user_id: UserId,
}

pub(super) struct Host {
    connection_id: String,
    scope: ScopeId,
    owner: Owner,
    explicit_workspace: bool,
    canonical: AtomicBool,
    window: Arc<DesktopWindow>,
    server: Arc<AppServerState>,
    sink: DesktopEventSink,
    canonical_sink: CanonicalNextSink,
    meta: NextMeta,
    cancel: CancellationToken,
    watches: Mutex<HashMap<u32, watch::Handle>>,
    cursors: Arc<Mutex<Cursors>>,
    documents: doc::Documents,
    drafts: drafts::DraftStore,
    saves: save::SaveSessions,
    terminals: terminal::TerminalState,
    provider_auth: provider::Auth,
    list_index: Mutex<Option<Arc<source::ListIndex>>>,
}

impl Connection {
    pub(crate) fn remove_watch(&self, id: u32) -> bool {
        self.current_host().is_some_and(|h| h.watches.lock().remove(&id).is_some())
    }
    pub(super) fn current_host(&self) -> Option<Arc<Host>> {
        self.host.lock().clone()
    }
    pub(crate) fn set_canonical_sink(&self, sink: CanonicalNextSink) {
        *self.canonical_sink.lock() = Some(sink);
    }
    fn require_host(&self) -> Result<Arc<Host>, Error> {
        self.current_host().ok_or(Error::Closed)
    }
    fn teardown_host(host: Arc<Host>) {
        if let Some(cache) = host.list_index.lock().clone() {
            cache.unregister(&host);
        }
        host.release_views();
    }
    pub(crate) fn close(&self) {
        self.cancel.cancel();
        #[cfg(feature = "connected")]
        self.cloud.clear();
        if let Some(host) = self.host.lock().take() {
            Self::teardown_host(host);
        }
    }
    #[allow(clippy::too_many_arguments)]
    async fn attach_host(
        &self,
        server: &Arc<AppServerState>,
        window: Arc<DesktopWindow>,
        sink: DesktopEventSink,
        canonical_sink: CanonicalNextSink,
        connection_id: &str,
        requested_ws: Option<&WorkspaceId>,
        canonical: bool,
    ) -> Result<Arc<Host>, Error> {
        if let Some(existing) = self.current_host() {
            if requested_ws.is_some_and(|ws| ws != &existing.owner.ws) {
                return Err(Error::InvalidRequest);
            }
            if canonical { existing.canonical.store(true, Ordering::Release); }
            existing.verify().await?;
            return Ok(existing);
        }
        let (owner, explicit_workspace) =
            Owner::resolve_for_workspace(server, requested_ws, server.desktop_next_allowed).await?;
        window.execute("available", json!({"workspaceId": owner.ws})).await.map_err(port)?;
        let meta = window.next_meta(&owner.ws).await.map_err(port)?;
        let lists = server.next_lists.acquire(&owner, &meta);
        let host = Arc::new(Host {
            connection_id: connection_id.to_owned(),
            scope: ScopeId(uuid::Uuid::new_v4().as_fields().0),
            owner,
            explicit_workspace,
            canonical: AtomicBool::new(canonical),
            window,
            server: server.clone(),
            sink,
            canonical_sink,
            meta,
            cancel: self.cancel.child_token(),
            watches: Mutex::default(),
            cursors: Arc::default(),
            documents: doc::Documents::default(),
            drafts: drafts::DraftStore::default(),
            saves: save::SaveSessions::default(),
            terminals: terminal::TerminalState::default(),
            provider_auth: provider::Auth::default(),
            list_index: Mutex::new(Some(Arc::clone(&lists))),
        });
        if !lists.register(&host) { host.revoke(); return Err(Error::Unauthorized); }
        host.verify().await?;
        let mut slot = self.host.lock();
        if let Some(existing) = slot.as_ref() {
            lists.unregister(&host);
            if canonical { existing.canonical.store(true, Ordering::Release); }
            return Ok(Arc::clone(existing));
        }
        *slot = Some(Arc::clone(&host));
        Ok(host)
    }
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn attach_canonical(
        &self,
        server: &Arc<AppServerState>,
        window: Arc<DesktopWindow>,
        sink: DesktopEventSink,
        canonical_sink: CanonicalNextSink,
        connection_id: &str,
        params: WorkspaceAttachParams,
    ) -> Result<AttachedScope, Error> {
        params.validate()?;
        let h = self.attach_host(server, window, sink, canonical_sink, connection_id, params.workspace_id.as_ref(), true).await?;
        Ok(AttachedScope { scope_id: h.scope, workspace_id: h.owner.ws.clone(), machine_id: h.owner.machine.clone(), user_id: h.owner.user.clone() })
    }
    pub(crate) fn detach_canonical(&self, scope_id: ScopeId) -> Result<bool, Error> {
        let removed = {
            let mut slot = self.host.lock();
            match slot.as_ref() {
                None => return Ok(false),
                Some(h) if h.scope != scope_id => return Err(Error::Unauthorized),
                Some(_) => slot.take(),
            }
        };
        if let Some(host) = removed { Self::teardown_host(host); }
        Ok(true)
    }
    pub(crate) fn ack_canonical(&self, ack: Ack) -> Result<(), Error> {
        self.require_host()?.control(ack.watch_id, watch::Control::Ack(ack))
    }
    pub(crate) async fn watch_canonical(&self, id: WatchId, watch: Watch, cancel: CancellationToken) -> Result<(Snapshot, oneshot::Sender<()>), Error> {
        let host = self.require_host()?;
        host.canonical.store(true, Ordering::Release);
        host.start_canonical(id, watch, cancel).await
    }
    pub(crate) async fn read_canonical(&self, id: u32, read: Read, read_cancel: CancellationToken) -> Result<(Value, Option<oneshot::Sender<()>>), Error> {
        let host = self.require_host()?;
        host.canonical.store(true, Ordering::Release);
        let run = async {
            host.verify().await?;
            match read {
                Read::Refresh(req) => host.refresh_canonical(id, req).await.and_then(|(r, g)| Ok((wire(r)?, Some(g)))),
                other => host.read_non_refresh(id, other, true).await.map(|v| (v, None)),
            }
        };
        tokio::select! {
            biased;
            () = read_cancel.cancelled() => Err(Error::Cancelled),
            () = host.cancel.cancelled() => Err(Error::Closed),
            res = tokio::time::timeout(DEADLINE, run) => res.unwrap_or(Err(Error::Unconfirmed)),
        }
    }
    pub(crate) async fn submit_canonical(&self, submit: Submit) -> Result<ScopedResult<InputKey, Receipt>, Error> {
        let host = self.require_host()?;
        let (key, result) = host.exec_submit(submit).await?;
        Ok(ScopedResult { scope_id: host.scope, key, result })
    }
    pub(crate) async fn stop_canonical(&self, stop: StopTurn) -> Result<ScopedResult<StopTurn, StopOutcome>, Error> {
        let host = self.require_host()?;
        let result = host.stop_turn(&stop).await?;
        Ok(ScopedResult { scope_id: host.scope, key: stop, result })
    }
    pub(crate) async fn attachments_canonical(&self, ws: &WorkspaceId, data: Value) -> Result<Value, Error> {
        let host = self.current_host().ok_or(Error::Unauthorized)?;
        if host.owner.ws != *ws || !host.canonical.load(Ordering::Acquire) {
            return Err(Error::Unauthorized);
        }
        host.verify().await?;
        host.attachments(data).await
    }
    pub(crate) async fn dispatch(
        &self,
        server: &Arc<AppServerState>,
        window: Arc<DesktopWindow>,
        sink: DesktopEventSink,
        action: DesktopNextAction,
        payload: Value,
        connection_id: &str,
    ) -> Value {
        let run = async {
            if action == DesktopNextAction::Attach {
                if !payload.as_object().is_some_and(|v| v.is_empty()) {
                    return Err(Error::InvalidRequest);
                }
                let canonical_sink = self
                    .canonical_sink
                    .lock()
                    .clone()
                    .unwrap_or_else(|| Arc::new(|_| {}));
                let host = Box::pin(self.attach_host(
                    server,
                    window,
                    sink,
                    canonical_sink,
                    connection_id,
                    None,
                    false,
                ))
                .await?;
                return Ok(json!({
                    "scopeId":host.scope, "workspaceId":host.owner.ws,
                    "machineId":host.owner.machine, "userId":host.owner.user,
                    "pageReplace":true, "turnStop":CAPS.turn_stop, "inputSubmit":CAPS.submit,
                    "inputReceipt":CAPS.input_receipt,
                }));
            }
            let host = self.require_host()?;
            if payload.get("workspaceId").and_then(Value::as_str) != Some(host.owner.ws.0.as_str())
            {
                return Err(Error::Unauthorized);
            }
            check_size(&payload, MESSAGE_BYTES + 1024)?;
            if action == DesktopNextAction::Close {
                let ctl: Control = parse(payload)?;
                host.watches.lock().remove(&ctl.watch_id.0);
                return Ok(Value::Null);
            }
            if host.cancel.is_cancelled() {
                return Err(Error::Closed);
            }
            Box::pin(host.run(action, payload)).await
        };
        let result = tokio::select! {
            biased;
            ()=self.cancel.cancelled()=>Err(Error::Closed),
            value=tokio::time::timeout(DEADLINE,run)=>value.unwrap_or(Err(Error::Unconfirmed)),
        };
        match result {
            Ok(v) if !self.cancel.is_cancelled() => json!({"value":v}),
            Ok(_) => json!({"error":Error::Closed}),
            Err(e) => {
                lody_telemetry::tracing::warn!(reason=?e,"Desktop Next request incomplete");
                json!({"error":e})
            }
        }
    }
}

impl Host {
    fn notify(&self, notice: Notice) {
        (self.sink)(DesktopEvent {
            channel: DesktopChannel::Next,
            payload: json!({
                "workspaceId":self.owner.ws,"scopeId":self.scope,"notice":notice,
            }),
        });
    }

    pub(super) fn notify_canonical(&self, notice: Notice) {
        (self.canonical_sink)(notice);
    }

    fn release_views(&self) {
        self.documents.clear();
        self.drafts.clear_all();
        self.saves.clear_all();
        self.terminals.clear();
        self.provider_auth.close();
        self.watches.lock().clear();
        self.cursors.lock().clear();
        self.list_index.lock().take();
    }

    fn revoke(&self) {
        if !self.cancel.is_cancelled() {
            self.cancel.cancel();
            self.release_views();
            let notice = Notice::Invalidated(Invalidation {
                scope_id: self.scope,
            });
            if self.canonical.load(Ordering::Acquire) {
                self.notify_canonical(notice);
            } else {
                self.notify(notice);
            }
        }
    }

    fn revoke_owner_group(&self) {
        let cache = self.list_index.lock().clone();
        if let Some(cache) = cache {
            cache.revoke_readers();
        }
        self.revoke();
    }

    async fn verify(&self) -> Result<(), Error> {
        if self.cancel.is_cancelled() {
            return Err(Error::Closed);
        }
        let resolved = Owner::resolve_for_workspace(
            &self.server,
            self.explicit_workspace.then_some(&self.owner.ws),
            !self.explicit_workspace,
        )
        .await
        .map(|(owner, _)| owner);
        if resolved.is_ok() && self.explicit_workspace {
            self.window.execute("available", json!({"workspaceId": self.owner.ws})).await.map_err(port)?;
        }
        if self.cancel.is_cancelled() {
            return Err(Error::Closed);
        }
        match resolved {
            Ok(owner) if owner == self.owner => Ok(()),
            Err(e @ (Error::Busy | Error::Unconfirmed)) => Err(e),
            Ok(_) | Err(Error::Unauthorized) => {
                self.revoke_owner_group();
                Err(Error::Unauthorized)
            }
            Err(_) => {
                self.revoke();
                Err(Error::Unauthorized)
            }
        }
    }

    fn session(&self, id: &SessionId) -> Result<serde_json::Map<String, Value>, Error> {
        self.session_header(id).map(|(_, m)| m)
    }

    fn session_header_with(
        &self,
        id: &SessionId,
        allow: fn(&str, &serde_json::Map<String, Value>, &str, &str) -> bool,
    ) -> Result<(u64, serde_json::Map<String, Value>), Error> {
        let (revision, meta) = self.meta.session(&id.0).map_err(port)?;
        let meta = meta.ok_or(Error::Unauthorized)?;
        if !allow(&id.0, &meta, &self.owner.user.0, &self.owner.machine.0) {
            return Err(Error::Unauthorized);
        }
        Ok((revision, meta))
    }

    fn session_header(
        &self,
        id: &SessionId,
    ) -> Result<(u64, serde_json::Map<String, Value>), Error> {
        self.session_header_with(id, list::visible)
    }

    fn view_session_header(
        &self,
        id: &SessionId,
    ) -> Result<(u64, serde_json::Map<String, Value>), Error> {
        self.session_header_with(id, list::visible_history)
    }

    fn target(&self, sid: SessionId) -> Target {
        Target {
            workspace_id: self.owner.ws.clone(),
            session_id: sid,
            machine_id: self.owner.machine.clone(),
        }
    }

    fn check_target(&self, target: &Target) -> Result<(), Error> {
        if target.workspace_id != self.owner.ws || target.machine_id != self.owner.machine {
            return Err(Error::Unauthorized);
        }
        Ok(())
    }

    async fn stop_turn(&self, request: &StopTurn) -> Result<StopOutcome, Error> {
        request.validate(CAPS)?;
        self.check_target(&request.target)?;
        let applied = self
            .stop(
                request.target.session_id.clone(),
                request.expected_turn_id.clone(),
            )
            .await?;
        self.verify().await?;
        Ok(if applied {
            StopOutcome::Applied
        } else {
            StopOutcome::Stale
        })
    }

    async fn input_receipt(&self, key: &InputKey) -> Result<Receipt, Error> {
        key.validate(CAPS)?;
        self.check_target(&key.target)?;
        let sid = &key.target.session_id;
        let receipt = self.lookup(sid, &key.input_id.0, None).await?;
        self.verify().await?;
        self.session(sid)?;
        self.record_receipt(sid, &key.input_id, receipt).await;
        self.verify().await?;
        Ok(receipt)
    }

    async fn exec_submit(&self, req: Submit) -> Result<(InputKey, Receipt), Error> {
        req.validate(CAPS)?;
        self.check_target(&req.target)?;
        let key = req.key();
        Ok((key, self.send(req).await?))
    }

    async fn read_non_refresh(self: &Arc<Self>, id: u32, read: Read, unwrap_result: bool) -> Result<Value, Error> {
        match read {
            Read::Page(req) => {
                req.validate(CAPS)?;
                let snapshot = Box::pin(self.capture(&req.query, &req.window)).await?;
                let reply = lody_app_service::read(self.as_ref(), &snapshot, CAPS, id, &req)?;
                if unwrap_result { wire(reply.result) } else { wire(reply) }
            }
            Read::Range(req) => {
                let reply = Box::pin(self.read_range(id, req)).await?;
                if unwrap_result { wire(reply.result) } else { wire(reply) }
            }
            Read::Point(PointRead { query }) => {
                query.validate(CAPS)?;
                match query {
                    PointQuery::InputReceipt(key) => {
                        let result = Box::pin(self.input_receipt(&key)).await?;
                        if unwrap_result {
                            wire(ScopedResult { scope_id: self.scope, key, result })
                        } else {
                            wire(CommandReply { id, scope_id: self.scope, key, result })
                        }
                    }
                    PointQuery::TurnOrder { workspace_id, session_id, left, right } => {
                        wire(Box::pin(self.turn_order(&workspace_id, &session_id, &left, &right)).await?)
                    }
                    PointQuery::SessionFacts { workspace_id, session_id } => {
                        wire(Box::pin(self.session_facts(&workspace_id, &session_id)).await?)
                    }
                }
            }
            Read::Refresh(_) => Err(Error::InvalidRequest),
        }
    }

    async fn run(
        self: &Arc<Self>,
        action: DesktopNextAction,
        payload: Value,
    ) -> Result<Value, Error> {
        use DesktopNextAction as Action;
        match action {
            Action::Ready => {
                self.control(parse::<Control>(payload)?.watch_id, watch::Control::Ready)?;
                Ok(Value::Null)
            }
            Action::Ack => {
                let Notice::Ack(ack) = data(payload)? else {
                    return Err(Error::InvalidRequest);
                };
                self.control(ack.watch_id, watch::Control::Ack(ack))?;
                Ok(Value::Null)
            }
            Action::Call => {
                let call: Call = data(payload)?;
                check_size(&call, MESSAGE_BYTES)?;
                self.verify().await?;
                match call.request {
                    Request::Watch(w) => Box::pin(self.start(WatchId(call.id), w)).await,
                    Request::Read(Read::Refresh(req)) => Box::pin(self.refresh(call.id, req)).await,
                    Request::Read(read) => Box::pin(self.read_non_refresh(call.id, read, false)).await,
                    Request::WatchClose(p) => {
                        p.validate()?;
                        wire(WatchCloseResult { closed: self.watches.lock().remove(&p.watch_id.0).is_some() })
                    }
                    Request::CallCancel(_) => Err(Error::Unsupported),
                    Request::Submit(req) => {
                        let (key, result) = Box::pin(self.exec_submit(req)).await?;
                        wire(CommandReply { id: call.id, scope_id: self.scope, key, result })
                    }
                    Request::StopTurn(key) => wire(CommandReply {
                        id: call.id,
                        scope_id: self.scope,
                        result: Box::pin(self.stop_turn(&key)).await?,
                        key,
                    }),
                }
            }
            Action::Status => self.status(payload).await,
            Action::Blocks => self.blocks(payload).await,
            Action::Choices | Action::New => {
                self.verify().await?;
                let runtime = self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .ok_or(Error::Busy)?;
                let host = self.clone();
                if action == Action::New {
                    let req: NewSession = data(payload)?;
                    let sid = tokio::task::spawn_blocking(move || {
                        if host.cancel.is_cancelled() {
                            return Err(Error::Closed);
                        }
                        runtime
                            .create_local_roost(
                                &host.caller(),
                                &host.owner.machine,
                                &host.owner.ws,
                                &req.title,
                                &req.project_id,
                                &req.agent_config_id,
                                &req.session_id,
                            )
                            .map_err(port)
                    })
                    .await
                    .map_err(|_| Error::Unconfirmed)??;
                    // Creating the room and projecting Meta are separate commits. Do not
                    // let the first watch or send race the shared projection. The outer
                    // deadline and cancellation bound this wait even on a failed source.
                    loop {
                        let (rev, session) = self.meta.session(&sid.0).map_err(port)?;
                        if session.is_some() {
                            break;
                        }
                        self.meta.changed(rev).await.map_err(port)?;
                    }
                    self.verify().await?;
                    self.session(&sid)?;
                    wire(sid)
                } else {
                    let req: Choices = data(payload)?;
                    let result = tokio::task::spawn_blocking(move || {
                        if host.cancel.is_cancelled() {
                            return Err(Error::Closed);
                        }
                        runtime
                            .local_roost_choices(
                                &host.caller(),
                                &host.owner.machine,
                                &host.owner.ws,
                                &req.kind,
                                req.after.as_deref(),
                            )
                            .map_err(port)
                    })
                    .await
                    .map_err(|_| Error::Unconfirmed)??;
                    self.verify().await?;
                    wire(result)
                }
            }
            Action::Stop => {
                let req: Stop = data(payload)?;
                self.verify().await?;
                let key = StopTurn {
                    target: self.target(req.session_id),
                    expected_turn_id: req.turn_id,
                };
                wire(self.stop_turn(&key).await? == StopOutcome::Applied)
            }
            Action::Lookup => {
                let req: Lookup = data(payload)?;
                self.verify().await?;
                let key = InputKey {
                    target: self.target(req.session_id),
                    input_id: req.input_id,
                };
                wire(self.input_receipt(&key).await?)
            }
            Action::Body => {
                let req: Chunk = data(payload)?;
                self.verify().await?;
                let (text, more) = self
                    .read_body_chunk(&req.session_id, &req.id, req.offset, req.version)
                    .await?;
        wire(json!({"text":text,"more":more}))
            }
            Action::Cloud | Action::Attach | Action::Close => Err(Error::InvalidRequest),
            other => {
                let request: Value = data(payload)?;
                self.verify().await?;
                let result = match other {
                    Action::Pending => self.pending(request).await,
                    Action::Drafts => self.drafts(request).await,
                    Action::Composer => self.composer(request).await,
                    Action::Manage => self.manage(request).await,
                    Action::Queue => self.queue(request).await,
                    Action::Projects if request.get("action").and_then(Value::as_str) == Some("addFromDialog") => self.project_dialog(request).await,
                    Action::Projects => self.projects(request).await,
                    Action::Attachments => self.attachments(request).await,
                    Action::Agents => self.agents(request).await,
                    Action::Provider => self.provider(request).await,
                    Action::Goals => self.goals(request).await,
                    Action::Schedule => self.schedule(request).await,
                    Action::Interaction => self.interaction(request).await,
                    Action::Terminal => self.terminal(request).await,
                    Action::Diff => self.diff(request).await,
                    Action::Branch => self.branch(request).await,
                    Action::Repository => Box::pin(self.repository(request)).await,
                    Action::Preferences => self.preferences(request).await,
                    Action::Catalog => self.catalog(request).await,
                    Action::Search => self.search(request).await,
                    Action::Relations => Box::pin(self.relations(request)).await,
                    Action::Rewrite => Box::pin(self.rewrite(request)).await,
                    Action::Assets => Box::pin(self.assets(request)).await,
                    Action::Automation => Box::pin(self.automation(request)).await,
                    Action::Diagnostics => self.diagnostics(request),
                    Action::Proposals => Box::pin(self.proposals(request)).await,
                    Action::Inbox => self.inbox(request).await,
                    Action::Doc => self.doc(request).await,
                    Action::Bots => Box::pin(self.bots(request)).await,
                    Action::Workflow => Box::pin(self.workflow(request)).await,
                    Action::Files => self.files(request).await,
                    _ => return Err(Error::Unsupported),
                };
                self.verify().await?;
                wire(result?)
            }
        }
    }

    pub(in crate::next) async fn around_history_frame(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        target_id: &str,
        limit: usize,
        projection: Projection,
    ) -> Result<source::Frame, Error> {
        let Some(anchor_key) = optional_anchor_key(self.window.next_roost_anchor(ws, sid, target_id).await, port)? else {
            return Ok(source::empty_around_frame(false));
        };
        let older_cap = (limit / 2).saturating_add(1);
        let newer_cap = limit.saturating_sub(older_cap);
        let older = self.window.next_roost_page(ws, sid, true, Some(&source::inclusive(&anchor_key, true)?), older_cap).await.map_err(port)?;
        let newer = if newer_cap > 0 {
            Some(self.window.next_roost_page(ws, sid, false, Some(&anchor_key), newer_cap).await.map_err(port)?)
        } else {
            None
        };
        let (merged, after_cont) = merge_around_roost_pages(older, newer)?;
        let mut frame = source::history_with_projection(merged, true, None, projection)?;
        if let Some(key) = after_cont { source::set_frame_after(&mut frame, key); }
        Ok(frame)
    }

    pub(super) async fn read_range(&self, id: u32, req: RangeRead) -> Result<Reply<RangeResult>, Error> {
        req.validate(CAPS)?;
        if req.query.workspace_id != self.owner.ws { return Err(Error::Unauthorized); }
        let RangeStart::Offset(offset) = req.range.start else { return Err(Error::InvalidRequest); };
        if let FieldTarget::AssetBytes { asset_id } = &req.query.field {
            let list = self.assets(range_asset_list_payload(&req)).await?;
            let index = asset_index_from_list(&list, asset_id)?;
            let chunk = self.assets(range_asset_chunk_payload(&req, asset_id, index, offset)).await?;
            let result = asset_chunk_to_range(self.scope, &req, offset, &chunk);
            result.validate(id, &req.range)?;
            return Ok(Reply { id, result });
        }
        let (backend, entry) = self.read_blocks_entry(&req.query.session_id, &req.query.id.0, req.query.version).await?;
        let entry = entry.ok_or(Error::Stale)?;
        struct Slice<'a>(&'a Value);
        impl LocalRange for Slice<'_> {
            fn slice(&self, r: &RangeRead, s: ScopeId) -> Result<RangeResult, Error> { slice_entry_range(s, self.0, r) }
        }
        let reply = lody_app_service::read_range(self, &Slice(&entry), CAPS, id, &req)?;
        self.recheck_blocks_backend(&req.query.session_id, backend)?;
        Ok(reply)
    }

    pub(super) async fn turn_order(&self, ws: &WorkspaceId, sid: &SessionId, left: &TurnId, right: &TurnId) -> Result<TurnOrderResult, Error> {
        if ws != &self.owner.ws { return Err(Error::Unauthorized); }
        let backend = source::history_backend(&self.view_session_header(sid)?.1)?;
        let res = if backend == HistoryBackend::Roost {
            let lk = optional_anchor_key(self.window.next_roost_anchor(ws, sid, &left.0).await, port)?;
            let rk = optional_anchor_key(self.window.next_roost_anchor(ws, sid, &right.0).await, port)?;
            compare_roost_keys(lk.as_deref(), rk.as_deref())
        } else {
            TurnOrderResult { ordering: TurnOrdering::Unknown }
        };
        self.verify().await?;
        source::validate_history_backend(&self.view_session_header(sid)?.1, backend)?;
        Ok(res)
    }

    pub(super) async fn session_facts(&self, ws: &WorkspaceId, sid: &SessionId) -> Result<SessionFactsResult, Error> {
        const SCAN_LIMIT: usize = 128;
        if ws != &self.owner.ws { return Err(Error::Unauthorized); }
        let backend = source::history_backend(&self.view_session_header(sid)?.1)?;
        let (entries, newest_first, limited) = match backend {
            HistoryBackend::Roost => {
                let p = self.window.next_roost_page(ws, sid, true, None, SCAN_LIMIT).await.map_err(port)?;
                (p.entries.into_iter().filter_map(|r| r.entry).collect::<Vec<_>>(), true, p.more || p.partial)
            }
            HistoryBackend::Loro => {
                let w = self.window.next_loro_history_window(ws, sid, loro_facts_request(SCAN_LIMIT)).await.map_err(port)?;
                (w.rows, false, w.start > 0 || w.truncated)
            }
        };
        self.verify().await?;
        source::validate_history_backend(&self.view_session_header(sid)?.1, backend)?;
        Ok(summarize_session_facts(sid, &entries, newest_first, Sync::Local, if limited { Coverage::Limited } else { Coverage::Complete }, limited.then(|| "bounded_scan".to_owned())))
    }
}

impl Authority for Host {
    fn check(&self, q: &Query) -> Access {
        if self.cancel.is_cancelled() {
            return Access::Denied;
        }
        match q {
            Query::Badge { workspace_id } | Query::Sessions { workspace_id, .. }
                if workspace_id == &self.owner.ws =>
            {
                Access::Allowed(self.scope)
            }
            Query::Session {
                workspace_id,
                session_id,
            }
            | Query::History {
                workspace_id,
                session_id,
                ..
            } if workspace_id == &self.owner.ws => match self.view_session_header(session_id) {
                Ok(_) => Access::Allowed(self.scope),
                Err(Error::Busy | Error::Unconfirmed) => Access::Unconfirmed,
                Err(_) => Access::Denied,
            },
            _ => Access::Denied,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::isolated_local_dir;
    use lody_env::{HostEnv, keys};

    #[test]
    fn next_rejects_ordinary_profiles_and_cloud_launches() {
        let home = tempfile::tempdir().expect("home");
        let launch = |platform: &str, dir: Option<&std::path::Path>| {
            let env = HostEnv::from_lookup(|key| match key {
                keys::HOME => Some(home.path().to_string_lossy().into_owned()),
                keys::LODY_PLATFORM => Some(platform.to_string()),
                keys::LODY_DATA_DIR => dir.map(|p| p.to_string_lossy().into_owned()),
                _ => None,
            })
            .expect("host env");
            isolated_local_dir(&env, &env.data_dir)
        };
        let path = home.path().join("next");
        assert!(!launch("local", Some(&path)));
        std::fs::create_dir(&path).expect("new workspace");
        assert!(launch("local", Some(&path)));
        assert!(!launch("cloud", Some(&path)));
        assert!(!launch("local", None));
        assert!(!launch("local", Some(home.path())));
        for profile in [
            lody_env::InstallationPlatform::Local,
            lody_env::InstallationPlatform::Cloud,
        ] {
            let ordinary = home.path().join(profile.data_directory_name());
            std::fs::create_dir(&ordinary).expect("ordinary workspace");
            assert!(!launch("local", Some(&ordinary)));
            let child = ordinary.join("next");
            std::fs::create_dir(&child).expect("nested data directory");
            assert!(!launch("local", Some(&child)));
            #[cfg(unix)]
            {
                let alias = home.path().join(profile.namespace());
                std::os::unix::fs::symlink(&ordinary, &alias).expect("ordinary alias");
                assert!(!launch("local", Some(&alias)));
            }
        }
    }
}
