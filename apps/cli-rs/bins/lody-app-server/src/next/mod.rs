//! Experimental local Desktop adapter. The sandbox receives a projection of
//! the verified owner workspace, never a repository handle or host privileges.
mod agents;
mod attachments;
mod blocks;
mod composer;
mod drafts;
mod local_file;
mod locate;
mod pending;
mod reconcile;
mod save;
pub(crate) use self::pending::NextPendingStore;
mod files;
mod input;
mod list;
mod manage;
mod message;
mod project_dialog;
mod projects;
mod provider;
mod queue;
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
    drafts: drafts::DraftStore,
    saves: save::SaveSessions,
    provider_auth: provider::Auth,
    list_index: Mutex<Option<Arc<source::ListIndex>>>,
}

impl Connection {
    pub(crate) fn close(&self) {
        self.cancel.cancel();
        if let Some(host) = self.host.get() {
            host.release_views();
        }
    }

    pub(crate) async fn dispatch(
        &self,
        server: &Arc<AppServerState>,
        window: Arc<DesktopWindow>,
        sink: DesktopEventSink,
        action: &str,
        payload: Value,
        connection_id: &str,
    ) -> Value {
        let run = async {
            if action == "nextAttach" {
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
                            drafts: drafts::DraftStore::default(),
                            saves: save::SaveSessions::default(),
                            provider_auth: provider::Auth::default(),
                            list_index: Mutex::new(Some(lists)),
                        });
                        host.verify().await?;
                        Ok::<_, Error>(host)
                    })
                    .await?;
                host.verify().await?;
                return Ok(
                    json!({"scopeId":host.scope,"workspaceId":host.owner.ws,"machineId":host.owner.machine,"userId":host.owner.user,"pageReplace":true}),
                );
            }
            let host = self.host.get().ok_or(Error::Closed)?;
            if payload.get("workspaceId").and_then(Value::as_str) != Some(host.owner.ws.0.as_str())
            {
                return Err(Error::Unauthorized);
            }
            check_size(&payload, MESSAGE_BYTES + 1024)?;
            if action == "nextClose" {
                let ctl: Control = parse(payload)?;
                host.watches.lock().remove(&ctl.watch_id.0);
                return Ok(Value::Null);
            }
            if host.cancel.is_cancelled() {
                return Err(Error::Closed);
            }
            host.run(action, payload).await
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
        self.drafts.clear_all();
        self.saves.clear_all();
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

    async fn verify(&self) -> Result<(), Error> {
        if self.cancel.is_cancelled() {
            return Err(Error::Closed);
        }
        match Owner::resolve(&self.server).await {
            Ok(owner) if owner == self.owner => Ok(()),
            Err(e @ (Error::Busy | Error::Unconfirmed)) => Err(e),
            _ => {
                self.revoke();
                Err(Error::Unauthorized)
            }
        }
    }

    fn session(&self, id: &SessionId) -> Result<serde_json::Map<String, Value>, Error> {
        self.session_header(id).map(|(_, m)| m)
    }

    fn session_header(
        &self,
        id: &SessionId,
    ) -> Result<(u64, serde_json::Map<String, Value>), Error> {
        let (revision, meta) = self.meta.session(&id.0).map_err(port)?;
        let meta = meta.ok_or(Error::Unauthorized)?;
        if !list::visible(&id.0, &meta, &self.owner.user.0, &self.owner.machine.0) {
            return Err(Error::Unauthorized);
        }
        Ok((revision, meta))
    }

    fn target(&self, sid: SessionId) -> Target {
        Target {
            workspace_id: self.owner.ws.clone(),
            session_id: sid,
            machine_id: self.owner.machine.clone(),
        }
    }

    async fn run(self: &Arc<Self>, action: &str, payload: Value) -> Result<Value, Error> {
        match action {
            "nextReady" => {
                self.control(parse::<Control>(payload)?.watch_id, watch::Control::Ready)?;
                Ok(Value::Null)
            }
            "nextAck" => {
                let Notice::Ack(ack) = data(payload)? else {
                    return Err(Error::InvalidRequest);
                };
                self.control(ack.watch_id, watch::Control::Ack(ack))?;
                Ok(Value::Null)
            }
            "nextCall" => {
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
                        if req.target != self.target(req.target.session_id.clone()) {
                            return Err(Error::Unauthorized);
                        }
                        let result = self.send(req).await?;
                        wire(Reply {
                            id: call.id,
                            result,
                        })
                    }
                }
            }
            "nextStatus" => self.status(payload).await,
            "nextBlocks" => self.blocks(payload).await,
            "nextComposer" | "nextPending" | "nextDrafts" | "nextManage" | "nextQueue"
            | "nextProjects" | "nextAttachments" | "nextAgents" | "nextProvider" | "nextFiles" => {
                let request: Value = data(payload)?;
                self.verify().await?;
                let result = match action {
                    "nextPending" => self.pending(request).await,
                    "nextDrafts" => self.drafts(request).await,
                    "nextComposer" => self.composer(request).await,
                    "nextManage" => self.manage(request).await,
                    "nextQueue" => self.queue(request).await,
                    "nextProjects"
                        if request.get("action").and_then(Value::as_str)
                            == Some("addFromDialog") =>
                    {
                        self.project_dialog(request).await
                    }
                    "nextProjects" => self.projects(request).await,
                    "nextAttachments" => self.attachments(request).await,
                    "nextAgents" => self.agents(request).await,
                    "nextProvider" => self.provider(request).await,
                    "nextFiles" => self.files(request).await,
                    _ => return Err(Error::Unsupported),
                };
                self.verify().await?;
                wire(result?)
            }
            "nextChoices" | "nextNew" => {
                self.verify().await?;
                let runtime = self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .ok_or(Error::Busy)?;
                let host = self.clone();
                if action == "nextNew" {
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
            "nextStop" => {
                let req: Stop = data(payload)?;
                self.verify().await?;
                wire(self.stop(req.session_id, req.turn_id).await?)
            }
            "nextLookup" => {
                let req: Lookup = data(payload)?;
                self.verify().await?;
                let receipt = self.lookup(&req.session_id, &req.input_id.0, None).await?;
                self.record_receipt(&req.session_id, &req.input_id, receipt)
                    .await;
                self.verify().await?;
                wire(receipt)
            }
            "nextBody" => {
                let req: Chunk = data(payload)?;
                self.verify().await?;
                let row = self
                    .turn(&req.session_id, &req.id)
                    .await?
                    .ok_or(Error::Stale)?;
                let (text, more) = message::body_chunk(&row, &req.id, req.offset, req.version)?;
                wire(json!({"text":text,"more":more}))
            }
            _ => Err(Error::Unsupported),
        }
    }
}

impl Authority for Host {
    fn check(&self, q: &Query) -> Access {
        if self.cancel.is_cancelled() {
            return Access::Denied;
        }
        match q {
            Query::Sessions { workspace_id, .. } if workspace_id == &self.owner.ws => {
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
            } if workspace_id == &self.owner.ws => match self.session(session_id) {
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
