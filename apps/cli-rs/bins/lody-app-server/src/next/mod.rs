//! Experimental Desktop adapters. The sandbox receives projections only,
//! never a repository handle or host privileges.
mod agents;
mod attachments;
#[cfg(feature = "connected")]
pub(crate) mod cloud;
#[cfg(test)]
#[allow(dead_code)]
mod composer;
mod drafts;
mod local_file;
mod locate;
mod pending;
mod reconcile;
#[cfg(test)]
#[allow(dead_code)]
mod save;
pub(crate) use self::pending::NextPendingStore;
mod assets;
mod automation;
mod bots;
mod branch;
mod catalog;
#[cfg(test)]
#[allow(dead_code)]
mod diagnostics;
#[cfg(test)]
#[allow(dead_code)]
mod diff;
mod doc;
#[cfg(test)]
#[allow(dead_code)]
mod files;
mod goals;
#[cfg(test)]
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
#[cfg(test)]
#[allow(dead_code)]
mod relations;
#[cfg(test)]
#[allow(dead_code)]
mod repository;
mod rewrite;
mod schedule;
#[cfg(test)]
#[allow(dead_code)]
mod search;
#[cfg(test)]
#[allow(dead_code)]
mod terminal;
mod terminate;
#[cfg(test)]
#[path = "test_support.rs"]
mod test_support;
#[cfg(test)]
#[allow(dead_code)]
mod workflow;

mod navigation_source;
pub(crate) mod source;
mod status;
mod watch;

use lody_app_protocol::next::*;
use lody_app_service::{Access, Authority, LocalRange};
use lody_client::desktop_workspace::{DesktopWindow, NextMeta};
use lody_mobile_projection::next_message::{
    asset_chunk_to_range, asset_index_from_list, compare_roost_keys, range_asset_chunk_payload,
    range_asset_list_payload, slice_entry_range, summarize_session_facts,
};
use lody_ports::UserId;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

pub(crate) use self::source::ListRegistry;
use self::source::{Cursors, HistoryBackend};
use crate::router::AppServerState;
use crate::router_helpers::next_wire::{parse, port, port_read, wire};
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

fn isolated_dir_for_platform(
    env: &lody_env::HostEnv,
    dir: &std::path::Path,
    expected: lody_env::InstallationPlatform,
) -> bool {
    use lody_env::InstallationPlatform::{Cloud, Local};
    let Some(home) = env
        .home_dir
        .as_ref()
        .and_then(|home| home.canonicalize().ok())
    else {
        return false;
    };
    if env.platform != expected
        || env.is_default_data_dir
        || !dir.is_absolute()
        || dir != env.data_dir
    {
        return false;
    }
    let Ok(path) = dir.canonicalize() else {
        return false;
    };
    if path == home {
        return false;
    }
    let reserved_names = [
        Local.data_directory_name(),
        Cloud.data_directory_name(),
        ".lody-staging",
        ".lody-nightly",
        ".lody-canary",
    ];
    reserved_names.into_iter().all(|name| {
        let default = home.join(name);
        let reserved = default.canonicalize().unwrap_or(default);
        !path.starts_with(&reserved) && !reserved.starts_with(&path)
    })
}

/// Keep the opt-in experiment out of the regular installation even when
/// the caller supplies the default path explicitly through an environment variable.
pub(crate) fn isolated_local_dir(env: &lody_env::HostEnv, dir: &std::path::Path) -> bool {
    isolated_dir_for_platform(env, dir, lody_env::InstallationPlatform::Local)
}

/// Keep cloud canonical opt-in strictly on isolated data directories (never `~/.lody`).
pub(crate) fn isolated_cloud_dir(env: &lody_env::HostEnv, dir: &std::path::Path) -> bool {
    isolated_dir_for_platform(env, dir, lody_env::InstallationPlatform::Cloud)
}

#[derive(Default)]
pub(crate) struct Connection {
    host: Mutex<Option<Arc<Host>>>,
    cancel: CancellationToken,
    #[cfg(feature = "connected")]
    cloud: cloud::Window,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Owner {
    pub(crate) ws: WorkspaceId,
    pub(crate) user: UserId,
    pub(crate) machine: MachineId,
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
        .map_err(|_| Error::Internal)?
    }
    async fn resolve_for_workspace(
        server: &AppServerState,
        requested: Option<&WorkspaceId>,
    ) -> Result<(Self, bool), Error> {
        if !server.desktop_next_allowed {
            return Err(Error::Unauthorized);
        }
        let Some(ws) = requested else {
            return Ok((Self::resolve(server).await?, false));
        };
        validate_workspace_id(ws)?;
        let machine = server
            .agent_subsystem
            .active_machine_id()
            .ok_or(Error::Busy)?;
        let (dir, ws_cloned, machine_cloned) =
            (server.data_dir.clone(), ws.clone(), machine.clone());
        let user = tokio::task::spawn_blocking(move || {
            resolve_workspace_user_id(&dir, &machine_cloned, &ws_cloned)
        })
        .await
        .map_err(|_| Error::Internal)??;
        Ok((
            Self {
                ws: ws.clone(),
                user,
                machine: MachineId(machine),
            },
            true,
        ))
    }
}

pub(crate) struct AttachedScope {
    pub(crate) scope_id: ScopeId,
    pub(crate) workspace_id: WorkspaceId,
    pub(crate) machine_id: MachineId,
    pub(crate) user_id: UserId,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ScopeKind {
    Local,
    PlaintextCloud,
}

pub(crate) struct Host {
    connection_id: String,
    scope: ScopeId,
    kind: ScopeKind,
    pub(crate) owner: Owner,
    explicit_workspace: bool,
    window: Arc<DesktopWindow>,
    pub(crate) server: Arc<AppServerState>,
    canonical_sink: CanonicalNextSink,
    pub(crate) meta: NextMeta,
    pub(crate) cancel: CancellationToken,
    watches: Mutex<HashMap<u32, watch::Handle>>,
    cursors: Arc<Mutex<Cursors>>,
    documents: doc::Documents,
    drafts: drafts::DraftStore,
    #[cfg(test)]
    saves: save::SaveSessions,
    #[cfg(test)]
    terminals: terminal::TerminalState,
    provider_auth: provider::Auth,
    list_index: Mutex<Option<Arc<source::ListIndex>>>,
}

impl Connection {
    pub(crate) fn remove_watch(&self, id: u32) -> bool {
        self.current_host()
            .is_some_and(|h| h.watches.lock().remove(&id).is_some())
    }
    pub(crate) fn current_host(&self) -> Option<Arc<Host>> {
        self.host.lock().clone()
    }
    pub(crate) fn current_scope(&self) -> Option<ScopeId> {
        self.host.lock().as_ref().map(|h| h.scope)
    }
    pub(crate) fn require_host(&self) -> Result<Arc<Host>, Error> {
        self.current_host().ok_or(Error::Closed)
    }
    pub(crate) fn require_local_host(&self) -> Result<Arc<Host>, Error> {
        let host = self.require_host()?;
        if host.is_cloud() {
            return Err(Error::Unsupported);
        }
        Ok(host)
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
        canonical_sink: CanonicalNextSink,
        connection_id: &str,
        requested_ws: Option<&WorkspaceId>,
    ) -> Result<Arc<Host>, Error> {
        if let Some(existing) = self.current_host() {
            let same_workspace = match requested_ws {
                Some(ws) => ws == &existing.owner.ws,
                None => !existing.is_cloud(),
            };
            if same_workspace {
                existing.verify().await?;
                return Ok(existing);
            }
            if let Some(old) = self.host.lock().take() {
                Self::teardown_host(old);
            }
        }
        let is_cloud_ws = requested_ws.is_some_and(|ws| !lody_ports::names_local_workspace(&ws.0));
        let (owner, explicit_workspace, kind) = if is_cloud_ws {
            if !server.desktop_next_cloud_allowed {
                return Err(Error::Unsupported);
            }
            let ws = requested_ws.ok_or(Error::InvalidRequest)?;
            validate_workspace_id(ws)?;
            let user = window
                .next_plaintext_cloud_open(ws)
                .await
                .map_err(port_read)?;
            let machine = MachineId(
                server
                    .agent_subsystem
                    .active_machine_id()
                    .filter(|id| !id.trim().is_empty())
                    .unwrap_or_else(|| "cloud".to_owned()),
            );
            (
                Owner {
                    ws: ws.clone(),
                    user,
                    machine,
                },
                true,
                ScopeKind::PlaintextCloud,
            )
        } else {
            let (owner, explicit_workspace) =
                Owner::resolve_for_workspace(server, requested_ws).await?;
            window
                .execute("available", json!({"workspaceId": owner.ws}))
                .await
                .map_err(port_read)?;
            (owner, explicit_workspace, ScopeKind::Local)
        };
        let meta = window.next_meta(&owner.ws).await.map_err(port_read)?;
        let lists = server
            .next_lists
            .acquire(&owner, &meta, kind == ScopeKind::PlaintextCloud);
        let host = Arc::new(Host {
            connection_id: connection_id.to_owned(),
            scope: ScopeId(uuid::Uuid::new_v4().as_fields().0),
            kind,
            owner,
            explicit_workspace,
            window,
            server: server.clone(),
            canonical_sink,
            meta,
            cancel: self.cancel.child_token(),
            watches: Mutex::default(),
            cursors: Arc::default(),
            documents: doc::Documents::default(),
            drafts: drafts::DraftStore::default(),
            #[cfg(test)]
            saves: save::SaveSessions::default(),
            #[cfg(test)]
            terminals: terminal::TerminalState::default(),
            provider_auth: provider::Auth::default(),
            list_index: Mutex::new(Some(Arc::clone(&lists))),
        });
        if !lists.register(&host) {
            host.revoke();
            return Err(Error::Unauthorized);
        }
        host.verify().await?;
        let mut slot = self.host.lock();
        if let Some(existing) = slot.as_ref() {
            lists.unregister(&host);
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
        canonical_sink: CanonicalNextSink,
        connection_id: &str,
        params: WorkspaceAttachParams,
    ) -> Result<AttachedScope, Error> {
        params.validate()?;
        let h = self
            .attach_host(
                server,
                window,
                canonical_sink,
                connection_id,
                params.workspace_id.as_ref(),
            )
            .await?;
        Ok(AttachedScope {
            scope_id: h.scope,
            workspace_id: h.owner.ws.clone(),
            machine_id: h.owner.machine.clone(),
            user_id: h.owner.user.clone(),
        })
    }
    pub(crate) fn detach_canonical(&self, scope_id: ScopeId) -> Result<bool, Error> {
        let removed = {
            let mut slot = self.host.lock();
            match slot.as_ref() {
                None => return Ok(false),
                Some(h) if h.scope != scope_id => return Ok(false),
                Some(_) => slot.take(),
            }
        };
        if let Some(host) = removed {
            Self::teardown_host(host);
        }
        Ok(true)
    }
    pub(crate) fn ack_canonical(&self, ack: Ack) -> Result<(), Error> {
        self.require_host()?
            .control(ack.watch_id, watch::Control::Ack(ack))
    }
    pub(crate) async fn watch_canonical(
        &self,
        id: WatchId,
        watch: Watch,
        cancel: CancellationToken,
    ) -> Result<(Snapshot, oneshot::Sender<()>), Error> {
        let host = self.require_host()?;
        host.start_canonical(id, watch, cancel).await
    }
    pub(crate) async fn read_canonical(
        &self,
        id: u32,
        read: Read,
        read_cancel: CancellationToken,
    ) -> Result<(Value, Option<oneshot::Sender<()>>), Error> {
        let host = self.require_host()?;
        let run = async {
            host.verify().await?;
            match read {
                Read::Refresh(req) => host
                    .refresh_canonical(id, req)
                    .await
                    .and_then(|(r, g)| Ok((wire(r)?, Some(g)))),
                other => host.read_non_refresh(id, other).await.map(|v| (v, None)),
            }
        };
        tokio::select! {
            biased;
            () = read_cancel.cancelled() => Err(Error::Cancelled),
            () = host.cancel.cancelled() => Err(Error::Closed),
            res = tokio::time::timeout(DEADLINE, run) => res.unwrap_or(Err(Error::Unconfirmed)),
        }
    }
    pub(crate) async fn submit_canonical(
        &self,
        submit: Submit,
    ) -> Result<ScopedResult<InputKey, Receipt>, (Error, Option<&'static str>)> {
        let host = self.require_host().map_err(|e| (e, None))?;
        let (key, result) = host.exec_submit(submit).await?;
        Ok(ScopedResult {
            scope_id: host.scope,
            key,
            result,
        })
    }
    pub(crate) async fn stop_canonical(
        &self,
        stop: StopTurn,
    ) -> Result<ScopedResult<StopTurn, StopOutcome>, Error> {
        let host = self.require_host()?;
        let result = host.stop_turn(&stop).await?;
        Ok(ScopedResult {
            scope_id: host.scope,
            key: stop,
            result,
        })
    }
    pub(crate) async fn attachments_canonical(
        &self,
        ws: &WorkspaceId,
        data: Value,
    ) -> Result<Value, Error> {
        let host = self.current_host().ok_or(Error::Unauthorized)?;
        if host.owner.ws != *ws {
            return Err(Error::Unauthorized);
        }
        host.verify().await?;
        if host.is_cloud() {
            host.attachments_cloud(data).await
        } else {
            host.attachments(data).await
        }
    }
}

impl Host {
    pub(crate) fn is_cloud(&self) -> bool {
        self.kind == ScopeKind::PlaintextCloud
    }
    pub(crate) fn window(&self) -> &Arc<DesktopWindow> {
        &self.window
    }
    pub(crate) fn list_index(&self) -> Option<Arc<source::ListIndex>> {
        self.list_index.lock().clone()
    }
    pub(super) fn notify_canonical(&self, notice: Notice) {
        (self.canonical_sink)(notice);
    }

    fn release_views(&self) {
        self.documents.clear();
        self.drafts.clear_all();
        #[cfg(test)]
        self.saves.clear_all();
        #[cfg(test)]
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
            self.notify_canonical(notice);
        }
    }

    fn revoke_owner_group(&self) {
        let cache = self.list_index.lock().clone();
        if let Some(cache) = cache {
            cache.revoke_readers();
        }
        self.revoke();
    }

    pub(crate) async fn verify(&self) -> Result<(), Error> {
        if self.cancel.is_cancelled() {
            return Err(Error::Closed);
        }
        if self.is_cloud() {
            if !self.server.desktop_next_cloud_allowed {
                self.revoke_owner_group();
                return Err(Error::Unauthorized);
            }
            let res = self
                .window
                .next_plaintext_cloud_verify(&self.owner.ws, &self.owner.user)
                .await
                .map_err(port_read);
            if self.cancel.is_cancelled() {
                return Err(Error::Closed);
            }
            return match res {
                Ok(()) => Ok(()),
                Err(Error::Unauthorized) => {
                    self.revoke_owner_group();
                    Err(Error::Unauthorized)
                }
                Err(err) => Err(err),
            };
        }
        let resolved = Owner::resolve_for_workspace(
            &self.server,
            self.explicit_workspace.then_some(&self.owner.ws),
        )
        .await
        .map(|(owner, _)| owner);
        if self.cancel.is_cancelled() {
            return Err(Error::Closed);
        }
        let owner = match resolved {
            Ok(owner) if owner == self.owner => owner,
            Ok(_) | Err(Error::Unauthorized) => {
                self.revoke_owner_group();
                return Err(Error::Unauthorized);
            }
            Err(err) => return Err(err),
        };
        if self.explicit_workspace {
            let avail = self
                .window
                .execute("available", json!({"workspaceId": owner.ws}))
                .await
                .map_err(port_read);
            if self.cancel.is_cancelled() {
                return Err(Error::Closed);
            }
            if let Err(err) = avail {
                if err == Error::Unauthorized {
                    self.revoke_owner_group();
                }
                return Err(err);
            }
        }
        Ok(())
    }

    fn session(&self, id: &SessionId) -> Result<serde_json::Map<String, Value>, Error> {
        self.session_header(id).map(|(_, m)| m)
    }

    fn session_header_with(
        &self,
        id: &SessionId,
        allow: fn(&str, &serde_json::Map<String, Value>, &str, &str) -> bool,
    ) -> Result<(u64, serde_json::Map<String, Value>), Error> {
        let (revision, meta) = self.meta.session(&id.0).map_err(port_read)?;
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
        if self.is_cloud() {
            let (revision, meta) = self.meta.session(&id.0).map_err(port_read)?;
            let meta = meta.ok_or(Error::Unauthorized)?;
            if !list::visible_cloud_roost(&id.0, &meta, &self.owner.user.0) {
                return Err(Error::Unauthorized);
            }
            return Ok((revision, meta));
        }
        self.session_header_with(id, list::visible)
    }

    pub(crate) fn view_session_header(
        &self,
        id: &SessionId,
    ) -> Result<(u64, serde_json::Map<String, Value>), Error> {
        if self.is_cloud() {
            let (revision, meta) = self.meta.session(&id.0).map_err(port_read)?;
            let meta = meta.ok_or(Error::Unauthorized)?;
            if !list::visible_cloud_history(&id.0, &meta, &self.owner.user.0) {
                return Err(Error::Unauthorized);
            }
            return Ok((revision, meta));
        }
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
        if target.workspace_id != self.owner.ws {
            return Err(Error::Unauthorized);
        }
        if self.is_cloud() {
            if target.machine_id.0.trim().is_empty() {
                return Err(Error::Unauthorized);
            }
            return Ok(());
        }
        if target.machine_id != self.owner.machine {
            return Err(Error::Unauthorized);
        }
        Ok(())
    }

    async fn stop_turn(&self, request: &StopTurn) -> Result<StopOutcome, Error> {
        request.validate(CAPS)?;
        self.check_target(&request.target)?;
        let applied = self
            .stop_for_target(
                request.target.session_id.clone(),
                Some(request.target.machine_id.clone()),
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
        let receipt = self
            .lookup_for_target(sid, Some(&key.target.machine_id), &key.input_id.0, None)
            .await?;
        self.verify().await?;
        self.session(sid)?;
        if !self.is_cloud() {
            self.record_receipt(sid, &key.input_id, receipt).await;
        }
        self.verify().await?;
        Ok(receipt)
    }

    async fn exec_submit(
        &self,
        req: Submit,
    ) -> Result<(InputKey, Receipt), (Error, Option<&'static str>)> {
        req.validate(CAPS).map_err(|e| (e, None))?;
        self.check_target(&req.target).map_err(|e| (e, None))?;
        let key = req.key();
        Ok((key, self.send(req).await?))
    }

    async fn read_non_refresh(self: &Arc<Self>, id: u32, read: Read) -> Result<Value, Error> {
        match read {
            Read::Page(req) => {
                req.validate(CAPS)?;
                let snapshot = Box::pin(self.capture(&req.query, &req.window)).await?;
                let reply = lody_app_service::read(self.as_ref(), &snapshot, CAPS, id, &req)?;
                wire(reply.result)
            }
            Read::Range(req) => {
                let reply = Box::pin(self.read_range(id, req)).await?;
                wire(reply.result)
            }
            Read::Point(PointRead { query }) => {
                query.validate(CAPS)?;
                match query {
                    PointQuery::InputReceipt(key) => {
                        let result = Box::pin(self.input_receipt(&key)).await?;
                        wire(ScopedResult {
                            scope_id: self.scope,
                            key,
                            result,
                        })
                    }
                    PointQuery::TurnOrder {
                        workspace_id,
                        session_id,
                        left,
                        right,
                    } => wire(
                        Box::pin(self.turn_order(&workspace_id, &session_id, &left, &right))
                            .await?,
                    ),
                    PointQuery::SessionFacts {
                        workspace_id,
                        session_id,
                    } => wire(Box::pin(self.session_facts(&workspace_id, &session_id)).await?),
                }
            }
            Read::Refresh(_) => Err(Error::InvalidRequest),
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
        let Some(anchor_key) = optional_anchor_key(
            self.window.next_roost_anchor(ws, sid, target_id).await,
            port_read,
        )?
        else {
            return Ok(source::empty_around_frame(false));
        };
        let older_cap = (limit / 2).saturating_add(1);
        let newer_cap = limit.saturating_sub(older_cap);
        let older = self
            .window
            .next_roost_page(
                ws,
                sid,
                true,
                Some(&source::inclusive(&anchor_key, true)?),
                older_cap,
            )
            .await
            .map_err(port_read)?;
        let newer = if newer_cap > 0 {
            Some(
                self.window
                    .next_roost_page(ws, sid, false, Some(&anchor_key), newer_cap)
                    .await
                    .map_err(port_read)?,
            )
        } else {
            None
        };
        let (merged, after_cont) = merge_around_roost_pages(older, newer)?;
        let mut frame = source::history_with_projection(merged, true, None, projection)?;
        if let Some(key) = after_cont {
            source::set_frame_after(&mut frame, key);
        }
        Ok(frame)
    }

    pub(super) async fn read_range(
        &self,
        id: u32,
        req: RangeRead,
    ) -> Result<Reply<RangeResult>, Error> {
        req.validate(CAPS)?;
        if req.query.workspace_id != self.owner.ws {
            return Err(Error::Unauthorized);
        }
        let RangeStart::Offset(offset) = req.range.start else {
            return Err(Error::InvalidRequest);
        };
        if let FieldTarget::AssetBytes { asset_id } = &req.query.field {
            if self.is_cloud() {
                return Err(Error::Unsupported);
            }
            let list = self.assets(range_asset_list_payload(&req)).await?;
            let index = asset_index_from_list(&list, asset_id)?;
            let chunk = self
                .assets(range_asset_chunk_payload(&req, asset_id, index, offset))
                .await?;
            let result = asset_chunk_to_range(self.scope, &req, offset, &chunk);
            result.validate(id, &req.range)?;
            return Ok(Reply { id, result });
        }
        let (backend, entry) = self
            .read_blocks_entry(&req.query.session_id, &req.query.id.0, req.query.version)
            .await?;
        let entry = entry.ok_or(Error::Stale)?;
        struct Slice<'a>(&'a Value);
        impl LocalRange for Slice<'_> {
            fn slice(&self, r: &RangeRead, s: ScopeId) -> Result<RangeResult, Error> {
                slice_entry_range(s, self.0, r)
            }
        }
        let reply = lody_app_service::read_range(self, &Slice(&entry), CAPS, id, &req)?;
        self.recheck_blocks_backend(&req.query.session_id, backend)?;
        Ok(reply)
    }

    pub(super) async fn turn_order(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        left: &TurnId,
        right: &TurnId,
    ) -> Result<TurnOrderResult, Error> {
        if ws != &self.owner.ws {
            return Err(Error::Unauthorized);
        }
        let backend =
            source::history_backend_for(self.is_cloud(), &self.view_session_header(sid)?.1)?;
        let res = if backend == HistoryBackend::Roost {
            let lk = optional_anchor_key(
                self.window.next_roost_anchor(ws, sid, &left.0).await,
                port_read,
            )?;
            let rk = optional_anchor_key(
                self.window.next_roost_anchor(ws, sid, &right.0).await,
                port_read,
            )?;
            compare_roost_keys(lk.as_deref(), rk.as_deref())
        } else {
            TurnOrderResult {
                ordering: TurnOrdering::Unknown,
            }
        };
        self.verify().await?;
        source::validate_history_backend_for(
            self.is_cloud(),
            &self.view_session_header(sid)?.1,
            backend,
        )?;
        Ok(res)
    }

    pub(super) async fn session_facts(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> Result<SessionFactsResult, Error> {
        const SCAN_LIMIT: usize = 128;
        if ws != &self.owner.ws {
            return Err(Error::Unauthorized);
        }
        let backend =
            source::history_backend_for(self.is_cloud(), &self.view_session_header(sid)?.1)?;
        let (entries, newest_first, limited) = match backend {
            HistoryBackend::Roost => {
                let p = self
                    .window
                    .next_roost_page(ws, sid, true, None, SCAN_LIMIT)
                    .await
                    .map_err(port_read)?;
                (
                    p.entries
                        .into_iter()
                        .filter_map(|r| r.entry)
                        .collect::<Vec<_>>(),
                    true,
                    p.more || p.partial,
                )
            }
            HistoryBackend::Loro => {
                let w = self
                    .window
                    .next_loro_history_window(ws, sid, loro_facts_request(SCAN_LIMIT))
                    .await
                    .map_err(port_read)?;
                (w.rows, false, w.start > 0 || w.truncated)
            }
        };
        self.verify().await?;
        source::validate_history_backend_for(
            self.is_cloud(),
            &self.view_session_header(sid)?.1,
            backend,
        )?;
        Ok(summarize_session_facts(
            sid,
            &entries,
            newest_first,
            Sync::Local,
            if limited {
                Coverage::Limited
            } else {
                Coverage::Complete
            },
            limited.then(|| "bounded_scan".to_owned()),
        ))
    }

    pub(crate) async fn dispatch_session_domain(
        self: &Arc<Self>,
        domain: crate::router_helpers::session_commands::SessionDomain,
        payload: Value,
    ) -> Result<Value, Error> {
        if self.is_cloud() {
            return Err(Error::Unsupported);
        }
        use crate::router_helpers::session_commands::SessionDomain;
        match domain {
            SessionDomain::CheckSession => {
                let sid: SessionId = serde_json::from_value(
                    payload
                        .get("sessionId")
                        .cloned()
                        .ok_or(Error::InvalidRequest)?,
                )
                .map_err(|_| Error::InvalidRequest)?;
                self.session(&sid).map(|_| Value::Null)
            }
            SessionDomain::Rewrite => Box::pin(self.rewrite(payload)).await,
            SessionDomain::Branch => Box::pin(self.branch(payload)).await,
            SessionDomain::Goals => self.goals(payload).await,
            SessionDomain::Proposals => Box::pin(self.proposals(payload)).await,
            SessionDomain::Manage => self.manage(payload).await,
        }
    }
    pub(crate) async fn dispatch_doc(self: &Arc<Self>, payload: Value) -> Result<Value, Error> {
        if self.is_cloud() {
            return Err(Error::Unsupported);
        }
        self.doc(payload).await
    }
}

impl Authority for Host {
    fn check(&self, q: &Query) -> Access {
        if self.cancel.is_cancelled() {
            return Access::Denied;
        }
        match q {
            Query::Badge { workspace_id }
            | Query::Sessions { workspace_id, .. }
            | Query::Navigation { workspace_id, .. }
            | Query::RuntimeState { workspace_id }
            | Query::WorkspaceCatalog { workspace_id }
            | Query::MachineFlock { workspace_id, .. }
            | Query::Schedules { workspace_id }
            | Query::Bots { workspace_id }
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
            }
            | Query::Interactions {
                workspace_id,
                session_id,
            } if workspace_id == &self.owner.ws => match self.view_session_header(session_id) {
                Ok(_) => Access::Allowed(self.scope),
                Err(Error::Unauthorized | Error::NotFound | Error::Closed) => Access::Denied,
                Err(_) => Access::Unconfirmed,
            },
            _ => Access::Denied,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{isolated_cloud_dir, isolated_local_dir};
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
        let launch_cloud = |platform: &str, dir: Option<&std::path::Path>| {
            let env = HostEnv::from_lookup(|key| match key {
                keys::HOME => Some(home.path().to_string_lossy().into_owned()),
                keys::LODY_PLATFORM => Some(platform.to_string()),
                keys::LODY_DATA_DIR => dir.map(|p| p.to_string_lossy().into_owned()),
                _ => None,
            })
            .expect("host env");
            isolated_cloud_dir(&env, &env.data_dir)
        };
        let path = home.path().join("next");
        assert!(!launch("local", Some(&path)));
        assert!(!launch_cloud("cloud", Some(&path)));
        std::fs::create_dir(&path).expect("new workspace");
        assert!(launch("local", Some(&path)));
        assert!(!launch("cloud", Some(&path)));
        assert!(launch_cloud("cloud", Some(&path)));
        assert!(!launch_cloud("local", Some(&path)));
        assert!(!launch("local", None));
        assert!(!launch_cloud("cloud", None));
        assert!(!launch("local", Some(home.path())));
        assert!(!launch_cloud("cloud", Some(home.path())));
        for profile in [
            lody_env::InstallationPlatform::Local,
            lody_env::InstallationPlatform::Cloud,
        ] {
            let ordinary = home.path().join(profile.data_directory_name());
            std::fs::create_dir(&ordinary).expect("ordinary workspace");
            assert!(!launch("local", Some(&ordinary)));
            assert!(!launch_cloud("cloud", Some(&ordinary)));
            let child = ordinary.join("next");
            std::fs::create_dir(&child).expect("nested data directory");
            assert!(!launch("local", Some(&child)));
            assert!(!launch_cloud("cloud", Some(&child)));
            #[cfg(unix)]
            {
                let alias = home.path().join(profile.namespace());
                std::os::unix::fs::symlink(&ordinary, &alias).expect("ordinary alias");
                assert!(!launch("local", Some(&alias)));
                assert!(!launch_cloud("cloud", Some(&alias)));
            }
        }
    }

    #[tokio::test]
    async fn verify_and_authority_fail_closed_without_revoking_unexpected_errors() {
        use super::{Error, ScopeKind, test_support};
        use lody_app_protocol::next::{Notice, Projection, Query, SessionId};
        use lody_app_service::{Access, Authority};
        use std::sync::{Arc, Mutex};

        let home = tempfile::tempdir().expect("home");
        let dir = home.path().join("d");
        let state = test_support::server(home.path()).await;
        let ws = test_support::seed_session(&state, "s-verify");
        let invalidations = Arc::new(Mutex::new(0usize));
        let inv_sink = invalidations.clone();
        let window = state
            .ports
            .client_port
            .clone()
            .open_desktop_window(Arc::new(|_| {}))
            .expect("window");
        let conn = super::Connection::default();
        let host = conn
            .attach_host(
                &state,
                window.clone(),
                Arc::new(move |n| {
                    if matches!(n, Notice::Invalidated(_)) {
                        *inv_sink.lock().expect("lock") += 1;
                    }
                }),
                "conn-verify",
                Some(&ws),
            )
            .await
            .expect("attach host");
        assert_eq!(host.kind, ScopeKind::Local);

        // Corrupt JSON during identity read fails closed with Internal and preserves grant.
        let orig_identity = std::fs::read(dir.join("local-identity.json")).expect("read id");
        std::fs::write(dir.join("local-identity.json"), b"{corrupt").expect("corrupt id");
        assert_eq!(host.verify().await, Err(Error::Internal));
        assert!(!host.cancel.is_cancelled());
        assert_eq!(*invalidations.lock().expect("lock"), 0);

        // Recovery succeeds without re-attaching.
        std::fs::write(dir.join("local-identity.json"), &orig_identity).expect("restore id");
        assert_eq!(host.verify().await, Ok(()));
        assert!(!host.cancel.is_cancelled());

        // Missing session returns Access::Denied.
        assert_eq!(
            host.check(&Query::History {
                workspace_id: ws.clone(),
                session_id: SessionId("s-missing".into()),
                projection: Projection::Messages,
            }),
            Access::Denied
        );
        // Existing session is allowed while healthy.
        assert_eq!(
            host.check(&Query::History {
                workspace_id: ws.clone(),
                session_id: SessionId("s-verify".into()),
                projection: Projection::Messages,
            }),
            Access::Allowed(host.scope)
        );

        // Reverse test: switching account revokes immediately and emits Invalidation.
        std::fs::write(
            dir.join("local-identity.json"),
            br#"{"userId":"local:other-user"}"#,
        )
        .expect("switch account");
        assert_eq!(host.verify().await, Err(Error::Unauthorized));
        assert!(host.cancel.is_cancelled());
        assert_eq!(*invalidations.lock().expect("lock"), 1);
        conn.close();
        window.close();

        // Reverse test: signing out (deleting local-identity.json) revokes immediately.
        std::fs::write(dir.join("local-identity.json"), &orig_identity).expect("restore id");
        let invalidations2 = Arc::new(Mutex::new(0usize));
        let inv_sink2 = invalidations2.clone();
        let window2 = state
            .ports
            .client_port
            .clone()
            .open_desktop_window(Arc::new(|_| {}))
            .expect("window2");
        let conn2 = super::Connection::default();
        let host2 = conn2
            .attach_host(
                &state,
                window2.clone(),
                Arc::new(move |n| {
                    if matches!(n, Notice::Invalidated(_)) {
                        *inv_sink2.lock().expect("lock") += 1;
                    }
                }),
                "conn-verify-2",
                Some(&ws),
            )
            .await
            .expect("attach host2");
        std::fs::remove_file(dir.join("local-identity.json")).expect("sign out");
        assert_eq!(host2.verify().await, Err(Error::Unauthorized));
        assert!(host2.cancel.is_cancelled());
        assert_eq!(*invalidations2.lock().expect("lock"), 1);
        conn2.close();
        window2.close();
    }

    #[test]
    fn cloud_verify_revokes_only_on_explicit_auth_or_revocation_errors() {
        use super::{Error, port_read};
        use lody_ports::{ErrorCode, PortError, PortErrorKind};
        let should_revoke = |err: PortError| port_read(err) == Error::Unauthorized;

        // Reverse cases: member removed, device revoked, signed out, switched account MUST revoke.
        assert!(should_revoke(PortError::with_code(
            ErrorCode::E2eeMemberRemoved,
            "e2ee_member_removed"
        )));
        assert!(should_revoke(PortError::with_code(
            ErrorCode::E2eeDeviceRevoked,
            "e2ee_device_revoked"
        )));
        assert!(should_revoke(PortError::new(
            PortErrorKind::Unauthorized,
            "signed_out"
        )));
        assert!(should_revoke(PortError::new(
            PortErrorKind::Forbidden,
            "cloud user identity changed"
        )));

        // Non-auth/unexpected errors MUST NOT revoke (fail closed with original error).
        for (err, expected) in [
            (
                PortError::new(PortErrorKind::Internal, "boom"),
                Error::Internal,
            ),
            (
                PortError::new(PortErrorKind::Timeout, "timeout"),
                Error::Busy,
            ),
            (
                PortError::new(PortErrorKind::Unavailable, "offline"),
                Error::Busy,
            ),
            (
                PortError::new(PortErrorKind::NotFound, "missing"),
                Error::NotFound,
            ),
            (
                PortError::new(PortErrorKind::Conflict, "conflict"),
                Error::Stale,
            ),
        ] {
            let mapped = port_read(err);
            assert_eq!(mapped, expected);
            assert_ne!(mapped, Error::Unauthorized);
        }
    }
}
