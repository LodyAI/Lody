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
use lody_app_service::{Access, Authority};
use lody_client::desktop_workspace::{
    DesktopChannel, DesktopEvent, DesktopEventSink, DesktopWindow, NextMeta,
};
use lody_ports::{PortError, PortErrorKind, UserId};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::sync::OnceCell;
use tokio_util::sync::CancellationToken;

use self::source::Cursors;
pub(crate) use self::source::ListRegistry;
use crate::router::AppServerState;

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
    host: OnceCell<Arc<Host>>,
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
}

struct Host {
    connection_id: String,
    scope: ScopeId,
    owner: Owner,
    window: Arc<DesktopWindow>,
    server: Arc<AppServerState>,
    sink: DesktopEventSink,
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
    pub(crate) fn close(&self) {
        self.cancel.cancel();
        #[cfg(feature = "connected")]
        self.cloud.clear();
        if let Some(host) = self.host.get() {
            let cache = host.list_index.lock().clone();
            if let Some(cache) = cache {
                cache.unregister(host);
            }
            host.release_views();
        }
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
                let host = self
                    .host
                    .get_or_try_init(|| async {
                        let owner = Owner::resolve(server).await?;
                        window
                            .execute("available", json!({"workspaceId":owner.ws}))
                            .await
                            .map_err(port)?;
                        let meta = window.next_meta(&owner.ws).await.map_err(port)?;
                        let lists = server.next_lists.acquire(&owner, &meta);
                        let host = Arc::new(Host {
                            connection_id: connection_id.to_owned(),
                            scope: ScopeId(uuid::Uuid::new_v4().as_fields().0),
                            owner,
                            window,
                            server: server.clone(),
                            sink,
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
                        if !lists.register(&host) {
                            host.revoke();
                            return Err(Error::Unauthorized);
                        }
                        host.verify().await?;
                        Ok::<_, Error>(host)
                    })
                    .await?;
                host.verify().await?;
                return Ok(json!({
                    "scopeId":host.scope, "workspaceId":host.owner.ws,
                    "machineId":host.owner.machine, "userId":host.owner.user,
                    "pageReplace":true, "turnStop":CAPS.turn_stop, "inputSubmit":CAPS.submit,
                    "inputReceipt":CAPS.input_receipt,
                }));
            }
            let host = self.host.get().ok_or(Error::Closed)?;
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

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Control {
    #[serde(rename = "workspaceId")]
    _workspace_id: WorkspaceId,
    watch_id: WatchId,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Envelope<T> {
    #[serde(rename = "workspaceId")]
    _workspace_id: WorkspaceId,
    data: T,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Stop {
    session_id: SessionId,
    turn_id: TurnId,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Choices {
    kind: String,
    after: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct NewSession {
    session_id: SessionId,
    title: String,
    project_id: String,
    agent_config_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Lookup {
    session_id: SessionId,
    input_id: InputId,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Chunk {
    session_id: SessionId,
    id: String,
    offset: u32,
    version: Revision,
}

fn parse<T: DeserializeOwned>(v: Value) -> Result<T, Error> {
    serde_json::from_value(v).map_err(|_| Error::InvalidRequest)
}

fn data<T: DeserializeOwned>(v: Value) -> Result<T, Error> {
    Ok(parse::<Envelope<T>>(v)?.data)
}

fn wire(v: impl Serialize) -> Result<Value, Error> {
    check_size(&v, MESSAGE_BYTES)?;
    serde_json::to_value(v).map_err(|_| Error::InvalidRequest)
}

fn port(e: PortError) -> Error {
    lody_telemetry::tracing::debug!(kind=?e.kind,"Next local storage operation failed");
    match e.kind {
        PortErrorKind::Forbidden => Error::Unauthorized,
        PortErrorKind::InvalidInput => Error::InvalidRequest,
        PortErrorKind::Unavailable | PortErrorKind::Conflict => Error::Busy,
        _ => Error::Unconfirmed,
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
            self.notify(Notice::Invalidated(Invalidation {
                scope_id: self.scope,
            }));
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
        let resolved = Owner::resolve(&self.server).await;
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
                    Request::Watch(w) => self.start(WatchId(call.id), w).await,
                    Request::Read(Read::Refresh(req)) => self.refresh(call.id, req).await,
                    Request::Read(Read::Page(req)) => {
                        req.validate(CAPS)?;
                        let snapshot = self.capture(&req.query, &req.window).await?;
                        wire(lody_app_service::read(
                            self.as_ref(),
                            &snapshot,
                            CAPS,
                            call.id,
                            &req,
                        )?)
                    }
                    Request::Submit(req) => {
                        req.validate(CAPS)?;
                        self.check_target(&req.target)?;
                        let key = req.key();
                        let result = self.send(req).await?;
                        wire(CommandReply {
                            id: call.id,
                            scope_id: self.scope,
                            key,
                            result,
                        })
                    }
                    Request::Read(Read::Point(PointRead {
                        query: PointQuery::InputReceipt(key),
                    })) => wire(CommandReply {
                        id: call.id,
                        scope_id: self.scope,
                        result: self.input_receipt(&key).await?,
                        key,
                    }),
                    Request::StopTurn(key) => wire(CommandReply {
                        id: call.id,
                        scope_id: self.scope,
                        result: self.stop_turn(&key).await?,
                        key,
                    }),
                }
            }
            Action::Status => self.status(payload).await,
            Action::Blocks => self.blocks(payload).await,
            Action::Composer
            | Action::Pending
            | Action::Drafts
            | Action::Manage
            | Action::Queue
            | Action::Projects
            | Action::Attachments
            | Action::Agents
            | Action::Provider
            | Action::Goals
            | Action::Schedule
            | Action::Interaction
            | Action::Terminal
            | Action::Diff
            | Action::Branch
            | Action::Repository
            | Action::Preferences
            | Action::Catalog
            | Action::Search
            | Action::Inbox
            | Action::Proposals
            | Action::Automation
            | Action::Diagnostics
            | Action::Assets
            | Action::Relations
            | Action::Rewrite
            | Action::Doc
            | Action::Bots
            | Action::Workflow
            | Action::Files => {
                let request: Value = data(payload)?;
                self.verify().await?;
                let result = match action {
                    Action::Pending => self.pending(request).await,
                    Action::Drafts => self.drafts(request).await,
                    Action::Composer => self.composer(request).await,
                    Action::Manage => self.manage(request).await,
                    Action::Queue => self.queue(request).await,
                    Action::Projects
                        if request.get("action").and_then(Value::as_str)
                            == Some("addFromDialog") =>
                    {
                        self.project_dialog(request).await
                    }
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
        }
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
