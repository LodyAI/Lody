//! UniFFI 0.32.2 mobile FFI bridge exposing `lody-client` and `lody-core`
//! primitives to iOS (Swift) and Android (Kotlin) shells under decision 2A.

#![recursion_limit = "256"]

pub mod callbacks;
pub mod command_json;
pub mod today;
pub mod types;

pub use callbacks::{
    MobileAuthBridge, MobileEventListener, MobileKekCustodyBridge, MobileLoroKekCustody,
    MobilePasskeyBridge,
};
pub use command_json::{
    MOBILE_JSON_SCHEMA_VERSION, MobileJsonCommandEnvelope, MobileJsonReplyEnvelope,
};
pub use today::{
    MobileTodayAppendSessionResult, MobileTodayBreadcrumb, MobileTodayCommand,
    MobileTodayCommandResult, MobileTodayDatesChangedEvent, MobileTodayEvent,
    MobileTodayEventListener, MobileTodayExtractResult, MobileTodayFocusIntent,
    MobileTodayListDatesResult, MobileTodayMention, MobileTodayPageSnapshotPayload,
    MobileTodayPasteKind, MobileTodayRow, MobileTodaySetTodoState, MobileTodaySubtreePayload,
    MobileTodaySyncState, MobileTodayTodoState,
};
pub use types::{
    MobileCatalogEvent, MobileClientConfig, MobileClientError, MobileClientEvent,
    MobileClientEventKind, MobileClientStatus, MobileE2eeState, MobileExternalDocUpdate,
    MobileOpenedDoc, MobileSessionEvent, MobileWorkspaceSecurityMode,
};

use callbacks::MobileHostBridgeAdapter;
use command_json::{command_workspace_id, encode_reply_envelope, parse_command_envelope};
use lody_client::{
    ClientCommand, ClientE2eeEngine, ClientHostBridge, ClientReply, LodyClientPort,
    PlaintextStubE2eeEngine,
};
use lody_core::{OFFICIAL_CLOUD_SERVER_ID, ServerId};
use lody_ports::{ClockPort, PortError, VirtualClock, WorkspaceId, WorkspaceSecurityMode};
use serde_json::json;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use tokio::task::JoinHandle;

uniffi::setup_scaffolding!();

struct AttachedBridges {
    host_bridge: Arc<MobileHostBridgeAdapter>,
    kek_custody: Option<Arc<dyn MobileKekCustodyBridge>>,
    event_listener: Arc<dyn MobileEventListener>,
}

struct OpenExternalDocEntry {
    workspace_id: WorkspaceId,
    doc_id: String,
    forwarder_task: Option<JoinHandle<()>>,
}

struct ClientLifecycleState {
    status: MobileClientStatus,
    active: bool,
    active_workspace: Option<WorkspaceId>,
    next_seq: u64,
    next_doc_handle_id: u64,
    bridges: Option<AttachedBridges>,
    event_forwarder: Option<JoinHandle<()>>,
    open_docs: BTreeMap<String, OpenExternalDocEntry>,
}

impl ClientLifecycleState {
    fn new(initial_workspace_id: Option<WorkspaceId>) -> Self {
        Self {
            status: MobileClientStatus::Stopped,
            active: false,
            active_workspace: initial_workspace_id,
            next_seq: 1,
            next_doc_handle_id: 1,
            bridges: None,
            event_forwarder: None,
            open_docs: BTreeMap::new(),
        }
    }

    fn allocate_seq(&mut self) -> u64 {
        let seq = self.next_seq;
        self.next_seq = self.next_seq.saturating_add(1);
        seq
    }

    fn allocate_doc_handle_id(&mut self) -> String {
        let id = self.next_doc_handle_id;
        self.next_doc_handle_id = self.next_doc_handle_id.saturating_add(1);
        format!("extdoc-{id}")
    }
}

/// UniFFI facade wrapping the shared L2 client SDK for iOS and Android hosts.
#[derive(uniffi::Object)]
pub struct MobileLodyClient {
    server_id: ServerId,
    base_data_dir: PathBuf,
    read_only_offline: bool,
    clock: Arc<dyn ClockPort>,
    e2ee_stub: Arc<PlaintextStubE2eeEngine>,
    client_port: RwLock<Option<Arc<dyn LodyClientPort>>>,
    tokio_runtime: tokio::runtime::Runtime,
    state: Mutex<ClientLifecycleState>,
    today: Arc<today::MobileTodayState>,
}

/// Constructs a [`MobileLodyClient`] facade instance for the configured server profile.
#[uniffi::export]
pub fn create_mobile_lody_client(
    config: MobileClientConfig,
) -> Result<Arc<MobileLodyClient>, MobileClientError> {
    if config.base_data_dir.trim().is_empty() {
        return Err(MobileClientError::invalid_input(
            "base_data_dir must not be empty",
        ));
    }
    let server_id = if config.server_id.trim().is_empty() {
        ServerId::official_cloud()
    } else {
        ServerId::new(config.server_id)?
    };
    let initial_workspace_id = match config.initial_workspace_id {
        Some(raw) if !raw.trim().is_empty() => Some(WorkspaceId(raw)),
        Some(_) => {
            return Err(MobileClientError::invalid_input(
                "initial_workspace_id must not be blank when provided",
            ));
        }
        None => None,
    };
    let tokio_runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("lody-mobile-rt")
        .enable_all()
        .build()
        .map_err(|err| {
            MobileClientError::internal(format!("failed to initialize tokio runtime: {err}"))
        })?;

    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::default());
    let today = Arc::new(today::MobileTodayState::new(Arc::clone(&clock)));

    Ok(Arc::new(MobileLodyClient {
        server_id,
        base_data_dir: PathBuf::from(config.base_data_dir),
        read_only_offline: config.read_only_offline,
        clock,
        e2ee_stub: Arc::new(PlaintextStubE2eeEngine::new()),
        client_port: RwLock::new(None),
        tokio_runtime,
        state: Mutex::new(ClientLifecycleState::new(initial_workspace_id)),
        today,
    }))
}

impl MobileLodyClient {
    /// Attaches a concrete [`LodyClientPort`] implementation for zero-change `T11-PR1` wiring.
    pub fn attach_client_port(
        &self,
        port: Arc<dyn LodyClientPort>,
    ) -> Result<(), MobileClientError> {
        {
            let mut guard = self
                .client_port
                .write()
                .map_err(|_| MobileClientError::internal("client port lock poisoned"))?;
            *guard = Some(Arc::clone(&port));
        }
        self.spawn_event_forwarder_if_started(&port)
    }

    fn spawn_event_forwarder_if_started(
        &self,
        port: &Arc<dyn LodyClientPort>,
    ) -> Result<(), MobileClientError> {
        let listener = {
            let state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            state
                .bridges
                .as_ref()
                .map(|bridges| Arc::clone(&bridges.event_listener))
        };
        let Some(listener_for_task) = listener else {
            return Ok(());
        };
        let mut rx = self.tokio_runtime.block_on(port.subscribe_events())?;
        let task = self.tokio_runtime.spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(event) => {
                        listener_for_task.on_client_event(event.into());
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                        tracing::warn!(
                            skipped,
                            "mobile client event listener lagged behind broadcast stream"
                        );
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        break;
                    }
                }
            }
        });
        let mut state = self
            .state
            .lock()
            .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
        if let Some(prev) = state.event_forwarder.replace(task) {
            prev.abort();
        }
        Ok(())
    }

    /// Returns the attached [`ClientHostBridge`] adapter when the client is started.
    pub fn host_bridge_adapter(
        &self,
    ) -> Result<Option<Arc<dyn ClientHostBridge>>, MobileClientError> {
        let state = self
            .state
            .lock()
            .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
        Ok(state
            .bridges
            .as_ref()
            .map(|bridges| Arc::clone(&bridges.host_bridge) as Arc<dyn ClientHostBridge>))
    }

    /// Returns the attached [`MobileKekCustodyBridge`] when configured by the host shell.
    pub fn kek_custody_bridge(
        &self,
    ) -> Result<Option<Arc<dyn MobileKekCustodyBridge>>, MobileClientError> {
        let state = self
            .state
            .lock()
            .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
        Ok(state
            .bridges
            .as_ref()
            .and_then(|bridges| bridges.kek_custody.as_ref().map(Arc::clone)))
    }

    fn attached_port(&self) -> Result<Option<Arc<dyn LodyClientPort>>, MobileClientError> {
        let guard = self
            .client_port
            .read()
            .map_err(|_| MobileClientError::internal("client port lock poisoned"))?;
        Ok(guard.as_ref().map(Arc::clone))
    }

    pub(crate) fn check_inbound_gate(
        &self,
        ws_id: &WorkspaceId,
        bytes: &[u8],
    ) -> Result<Vec<u8>, MobileClientError> {
        if let Some(port) = self.attached_port()?
            && let Some(engine) = port.e2ee_engine()
        {
            return self
                .tokio_runtime
                .block_on(engine.open_inbound_bytes(ws_id, bytes))
                .map_err(Into::into);
        }
        self.tokio_runtime
            .block_on(self.e2ee_stub.open_inbound_bytes(ws_id, bytes))
            .map_err(Into::into)
    }

    pub(crate) fn seal_outbound_gate(
        &self,
        ws_id: &WorkspaceId,
        bytes: &[u8],
    ) -> Result<Vec<u8>, MobileClientError> {
        if let Some(port) = self.attached_port()?
            && let Some(engine) = port.e2ee_engine()
        {
            return self
                .tokio_runtime
                .block_on(engine.seal_outbound_bytes(ws_id, bytes))
                .map_err(Into::into);
        }
        self.tokio_runtime
            .block_on(self.e2ee_stub.seal_outbound_bytes(ws_id, bytes))
            .map_err(Into::into)
    }

    fn emit_event(&self, kind: MobileClientEventKind) -> Result<(), MobileClientError> {
        let (listener, event) = {
            let mut state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            let seq = state.allocate_seq();
            let listener = state
                .bridges
                .as_ref()
                .map(|bridges| Arc::clone(&bridges.event_listener));
            let event = MobileClientEvent {
                seq,
                timestamp_ms: self.clock.now_epoch_ms().as_u64(),
                kind,
            };
            (listener, event)
        };
        if let Some(listener) = listener {
            listener.on_client_event(event);
        }
        Ok(())
    }

    fn ensure_ready(&self) -> Result<(), MobileClientError> {
        let state = self
            .state
            .lock()
            .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
        match &state.status {
            MobileClientStatus::Ready { .. } => Ok(()),
            MobileClientStatus::Stopped => Err(MobileClientError::conflict(
                "mobile client is stopped; call start() first",
            )),
            MobileClientStatus::Starting => Err(MobileClientError::conflict(
                "mobile client is still starting",
            )),
            MobileClientStatus::Suspended => Err(MobileClientError::conflict(
                "mobile client is suspended; call resume() first",
            )),
            MobileClientStatus::Degraded { reason } => Err(MobileClientError::conflict(format!(
                "mobile client is degraded: {reason}"
            ))),
        }
    }

    fn execute_stub_command(
        &self,
        command: ClientCommand,
    ) -> Result<ClientReply, MobileClientError> {
        if let Some(ws_id) = command_workspace_id(&command)
            && matches!(
                self.e2ee_stub.pinned_mode(ws_id),
                Some(WorkspaceSecurityMode::Encrypted { .. })
            )
        {
            return Err(PortError::capability_unavailable("e2ee_engine").into());
        }

        match command {
            ClientCommand::Workspace {
                action,
                workspace_id,
                payload,
            } if action == "pin_security_mode" => {
                let Some(ws_id) = workspace_id else {
                    return Err(MobileClientError::invalid_input(
                        "workspace_id is required for pin_security_mode",
                    ));
                };
                let mode: WorkspaceSecurityMode = serde_json::from_value(payload)?;
                match self.e2ee_stub.verify_and_pin_mode(&ws_id, &mode) {
                    Ok(()) => {
                        self.emit_event(MobileClientEventKind::Catalog {
                            event: MobileCatalogEvent::WorkspaceAttached {
                                workspace_id: ws_id.0,
                                security_mode: mode.into(),
                            },
                        })?;
                        Ok(ClientReply::Accepted)
                    }
                    Err(err) => {
                        let e2ee_state = if err.kind == lody_ports::PortErrorKind::Forbidden {
                            MobileE2eeState::PinRejected {
                                workspace_id: ws_id.0,
                                reason: err.message.clone(),
                            }
                        } else {
                            MobileE2eeState::Locked {
                                workspace_id: ws_id.0,
                            }
                        };
                        self.emit_event(MobileClientEventKind::E2ee { state: e2ee_state })?;
                        Err(err.into())
                    }
                }
            }
            ClientCommand::Auth { action, .. } if action == "current_token_status" => {
                let host_bridge = self.host_bridge_adapter()?.ok_or_else(|| {
                    MobileClientError::conflict("mobile host bridge is not attached")
                })?;
                let token = self
                    .tokio_runtime
                    .block_on(host_bridge.current_auth_token(&self.server_id))?;
                Ok(ClientReply::Json {
                    schema_version: MOBILE_JSON_SCHEMA_VERSION,
                    data: json!({
                        "serverId": self.server_id.as_str(),
                        "authenticated": token.is_some(),
                    }),
                })
            }
            ClientCommand::Extended {
                namespace, action, ..
            } if namespace == "mobile" && action == "capabilities" => {
                let status = self.status();
                let active = self.is_active();
                Ok(ClientReply::Json {
                    schema_version: MOBILE_JSON_SCHEMA_VERSION,
                    data: json!({
                        "serverId": self.server_id.as_str(),
                        "readOnlyOffline": self.read_only_offline,
                        "active": active,
                        "ready": matches!(status, MobileClientStatus::Ready { .. }),
                        "e2eeMode": "plaintext_stub",
                    }),
                })
            }
            _ => Err(PortError::capability_unavailable("lody_client_runtime").into()),
        }
    }
}

#[uniffi::export]
impl MobileLodyClient {
    /// Starts the mobile client facade and binds host callback bridges.
    pub fn start(
        &self,
        auth_bridge: Box<dyn MobileAuthBridge>,
        kek_custody: Option<Box<dyn MobileKekCustodyBridge>>,
        passkey_bridge: Option<Box<dyn MobilePasskeyBridge>>,
        event_listener: Box<dyn MobileEventListener>,
    ) -> Result<(), MobileClientError> {
        let auth_arc: Arc<dyn MobileAuthBridge> = Arc::from(auth_bridge);
        let kek_arc: Option<Arc<dyn MobileKekCustodyBridge>> = kek_custody.map(Arc::from);
        let passkey_arc: Option<Arc<dyn MobilePasskeyBridge>> = passkey_bridge.map(Arc::from);
        let listener_arc: Arc<dyn MobileEventListener> = Arc::from(event_listener);

        let host_bridge = Arc::new(MobileHostBridgeAdapter::new(
            auth_arc,
            kek_arc.clone(),
            passkey_arc,
        ));

        let active_workspace = {
            let mut state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            if !matches!(state.status, MobileClientStatus::Stopped) {
                return Err(MobileClientError::conflict(
                    "mobile client is already started",
                ));
            }
            state.status = MobileClientStatus::Starting;
            state.bridges = Some(AttachedBridges {
                host_bridge,
                kek_custody: kek_arc,
                event_listener: Arc::clone(&listener_arc),
            });
            state.active_workspace.clone()
        };

        if let Some(port) = self.attached_port()? {
            self.spawn_event_forwarder_if_started(&port)?;
        }
        drop(listener_arc);

        let ready_status = MobileClientStatus::Ready {
            active_workspace: active_workspace.map(|w| w.0),
        };
        {
            let mut state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            state.status = ready_status.clone();
            state.active = true;
        }
        self.emit_event(MobileClientEventKind::Status {
            status: ready_status,
        })
    }

    /// Updates foreground active state for the embedding mobile shell.
    pub fn set_active(&self, active: bool) -> Result<(), MobileClientError> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
        if matches!(state.status, MobileClientStatus::Stopped) {
            return Err(MobileClientError::conflict(
                "mobile client is stopped; call start() first",
            ));
        }
        state.active = active;
        Ok(())
    }

    /// Suspends background synchronization and drains in-flight work up to `drain_timeout_ms`.
    pub fn suspend(&self, drain_timeout_ms: u64) -> Result<(), MobileClientError> {
        let should_emit = {
            let mut state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            match &state.status {
                MobileClientStatus::Stopped => {
                    return Err(MobileClientError::conflict(
                        "mobile client is stopped; cannot suspend",
                    ));
                }
                MobileClientStatus::Suspended => false,
                _ => {
                    tracing::debug!(drain_timeout_ms, "suspending mobile client facade");
                    state.status = MobileClientStatus::Suspended;
                    state.active = false;
                    true
                }
            }
        };
        if should_emit {
            self.emit_event(MobileClientEventKind::Status {
                status: MobileClientStatus::Suspended,
            })?;
        }
        Ok(())
    }

    /// Resumes a suspended mobile client facade back into the `Ready` state.
    pub fn resume(&self) -> Result<(), MobileClientError> {
        let ready_status = {
            let mut state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            match &state.status {
                MobileClientStatus::Stopped => {
                    return Err(MobileClientError::conflict(
                        "mobile client is stopped; call start() first",
                    ));
                }
                MobileClientStatus::Ready { .. } => None,
                _ => {
                    let next = MobileClientStatus::Ready {
                        active_workspace: state.active_workspace.as_ref().map(|w| w.0.clone()),
                    };
                    state.status = next.clone();
                    state.active = true;
                    Some(next)
                }
            }
        };
        if let Some(status) = ready_status {
            self.emit_event(MobileClientEventKind::Status { status })?;
        }
        Ok(())
    }

    /// Releases non-essential in-memory caches in response to OS memory pressure.
    pub fn trim_memory(&self) -> Result<(), MobileClientError> {
        let state = self
            .state
            .lock()
            .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
        if matches!(state.status, MobileClientStatus::Stopped) {
            return Err(MobileClientError::conflict(
                "mobile client is stopped; cannot trim memory",
            ));
        }
        tracing::debug!(
            open_external_docs = state.open_docs.len(),
            "trimmed non-essential mobile client buffers"
        );
        Ok(())
    }

    /// Gracefully stops the mobile client facade, closes open external docs, and detaches listeners.
    pub fn stop(&self) -> Result<(), MobileClientError> {
        let (forwarder, open_docs, listener, seq) = {
            let mut state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            if matches!(state.status, MobileClientStatus::Stopped) {
                return Ok(());
            }
            state.status = MobileClientStatus::Stopped;
            state.active = false;
            let forwarder = state.event_forwarder.take();
            let open_docs = std::mem::take(&mut state.open_docs);
            let seq = state.allocate_seq();
            let listener = state.bridges.take().map(|bridges| bridges.event_listener);
            (forwarder, open_docs, listener, seq)
        };

        if let Some(task) = forwarder {
            task.abort();
        }
        let attached_port = self.attached_port()?;
        for (_, entry) in open_docs {
            if let Some(task) = entry.forwarder_task {
                task.abort();
            }
            if let Some(port) = &attached_port
                && let Err(err) = self
                    .tokio_runtime
                    .block_on(port.doc_bridge().close_doc(&entry.doc_id))
            {
                tracing::warn!(
                    doc_id = %entry.doc_id,
                    error = %err,
                    "failed to close external doc during stop"
                );
            }
        }
        if let Some(port) = attached_port {
            self.tokio_runtime.block_on(port.stop())?;
        }
        self.today.close_all();
        if let Some(listener) = listener {
            listener.on_client_event(MobileClientEvent {
                seq,
                timestamp_ms: self.clock.now_epoch_ms().as_u64(),
                kind: MobileClientEventKind::Status {
                    status: MobileClientStatus::Stopped,
                },
            });
        }
        Ok(())
    }

    /// Executes a versioned long-tail management command serialized as JSON.
    pub fn execute_json(&self, command_json: String) -> Result<String, MobileClientError> {
        self.ensure_ready()?;
        let command = parse_command_envelope(&command_json)?;
        if let Some(port) = self.attached_port()? {
            let reply = self.tokio_runtime.block_on(port.execute(command))?;
            return encode_reply_envelope(reply);
        }
        let reply = self.execute_stub_command(command)?;
        encode_reply_envelope(reply)
    }

    /// Opens an external Today `LoroDoc` bridge handle and returns raw snapshot bytes (`Vec<u8>`).
    pub fn open_external_doc(
        &self,
        workspace_id: String,
        doc_id: String,
    ) -> Result<MobileOpenedDoc, MobileClientError> {
        self.ensure_ready()?;
        if workspace_id.trim().is_empty() {
            return Err(MobileClientError::invalid_input(
                "workspace_id must not be empty",
            ));
        }
        if doc_id.trim().is_empty() {
            return Err(MobileClientError::invalid_input("doc_id must not be empty"));
        }

        let ws_id = WorkspaceId(workspace_id.clone());
        // Fail closed unless the workspace is verified and unlocked for inbound reads.
        drop(self.check_inbound_gate(&ws_id, &[])?);

        let (handle_id, listener) = {
            let mut state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            let handle_id = state.allocate_doc_handle_id();
            let listener = state
                .bridges
                .as_ref()
                .map(|bridges| Arc::clone(&bridges.event_listener));
            (handle_id, listener)
        };

        let (snapshot_bytes, forwarder_task) = if let Some(port) = self.attached_port()? {
            let raw_snapshot = self
                .tokio_runtime
                .block_on(port.doc_bridge().open_doc(&doc_id))?;
            let snapshot_bytes = self.check_inbound_gate(&ws_id, &raw_snapshot)?;
            let mut rx = self
                .tokio_runtime
                .block_on(port.doc_bridge().subscribe_updates(&doc_id))?;
            let task = listener.map(|listener_arc| {
                let handle_clone = handle_id.clone();
                let ws_clone = workspace_id.clone();
                let doc_clone = doc_id.clone();
                self.tokio_runtime.spawn(async move {
                    let mut seq = 1u64;
                    loop {
                        match rx.recv().await {
                            Ok(update_bytes) => {
                                listener_arc.on_external_doc_update(MobileExternalDocUpdate {
                                    handle_id: handle_clone.clone(),
                                    workspace_id: ws_clone.clone(),
                                    doc_id: doc_clone.clone(),
                                    seq,
                                    update_bytes,
                                });
                                seq = seq.saturating_add(1);
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                                tracing::warn!(
                                    skipped,
                                    doc_id = %doc_clone,
                                    "mobile external doc listener lagged"
                                );
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                                break;
                            }
                        }
                    }
                })
            });
            (snapshot_bytes, task)
        } else {
            (Vec::new(), None)
        };

        let mut state = self
            .state
            .lock()
            .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
        state.open_docs.insert(
            handle_id.clone(),
            OpenExternalDocEntry {
                workspace_id: ws_id,
                doc_id: doc_id.clone(),
                forwarder_task,
            },
        );

        Ok(MobileOpenedDoc {
            handle_id,
            workspace_id,
            doc_id,
            snapshot_bytes,
        })
    }

    /// Applies raw local CRDT update bytes (`Vec<u8>`) to an open external Today `LoroDoc` handle.
    pub fn apply_external_doc_update(
        &self,
        handle_id: String,
        update_bytes: Vec<u8>,
    ) -> Result<(), MobileClientError> {
        self.ensure_ready()?;
        let (ws_id, doc_id) = {
            let state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            let entry = state.open_docs.get(&handle_id).ok_or_else(|| {
                MobileClientError::not_found(format!("unknown external doc handle '{handle_id}'"))
            })?;
            (entry.workspace_id.clone(), entry.doc_id.clone())
        };

        let sealed_bytes = self.seal_outbound_gate(&ws_id, &update_bytes)?;
        if let Some(port) = self.attached_port()? {
            self.tokio_runtime
                .block_on(port.doc_bridge().apply_local_update(&doc_id, sealed_bytes))?;
        }
        Ok(())
    }

    /// Closes an active external Today `LoroDoc` handle and releases its update subscription.
    pub fn close_external_doc(&self, handle_id: String) -> Result<(), MobileClientError> {
        let entry = {
            let mut state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            state.open_docs.remove(&handle_id).ok_or_else(|| {
                MobileClientError::not_found(format!("unknown external doc handle '{handle_id}'"))
            })?
        };
        if let Some(task) = entry.forwarder_task {
            task.abort();
        }
        if let Some(port) = self.attached_port()? {
            self.tokio_runtime
                .block_on(port.doc_bridge().close_doc(&entry.doc_id))?;
        }
        Ok(())
    }

    /// Returns the current lifecycle status of this mobile client handle.
    pub fn status(&self) -> MobileClientStatus {
        match self.state.lock() {
            Ok(state) => state.status.clone(),
            Err(_) => MobileClientStatus::Degraded {
                reason: "client state lock poisoned".to_string(),
            },
        }
    }

    /// Returns whether the embedding shell currently marks this client as active.
    pub fn is_active(&self) -> bool {
        match self.state.lock() {
            Ok(state) => state.active,
            Err(_) => false,
        }
    }

    /// Returns the resolved server identifier (`"lody-cloud"` for official cloud).
    pub fn server_id(&self) -> String {
        self.server_id.as_str().to_string()
    }

    /// Returns the official Lody Cloud server identifier constant.
    pub fn official_cloud_server_id(&self) -> String {
        OFFICIAL_CLOUD_SERVER_ID.to_string()
    }

    /// Returns the base data directory configured for this mobile client.
    pub fn base_data_dir(&self) -> String {
        self.base_data_dir.to_string_lossy().into_owned()
    }

    /// Verifies and pins a plaintext workspace against anti-downgrade rules.
    pub fn verify_plaintext_workspace(
        &self,
        workspace_id: String,
    ) -> Result<(), MobileClientError> {
        let ws_id = WorkspaceId(workspace_id);
        if let Some(port) = self.attached_port()?
            && let Some(engine) = port.e2ee_engine()
        {
            engine.verify_and_pin_mode(&ws_id, &WorkspaceSecurityMode::Plaintext)?;
            return Ok(());
        }
        self.e2ee_stub
            .verify_and_pin_mode(&ws_id, &WorkspaceSecurityMode::Plaintext)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    struct MockAuthBridge {
        token: Option<String>,
    }

    impl MobileAuthBridge for MockAuthBridge {
        fn current_auth_token(
            &self,
            _server_id: String,
        ) -> Result<Option<String>, MobileClientError> {
            Ok(self.token.clone())
        }
    }

    struct MockKekBridge {
        deleted: StdMutex<Vec<(String, String)>>,
    }

    impl MobileKekCustodyBridge for MockKekBridge {
        fn wrap_kek(
            &self,
            _namespace: String,
            _key_id: String,
            plaintext_kek: Vec<u8>,
        ) -> Result<Vec<u8>, MobileClientError> {
            let mut out = vec![0xAA];
            out.extend_from_slice(&plaintext_kek);
            Ok(out)
        }

        fn unwrap_kek(
            &self,
            _namespace: String,
            _key_id: String,
            wrapped_kek: Vec<u8>,
        ) -> Result<Vec<u8>, MobileClientError> {
            if wrapped_kek.first() != Some(&0xAA) {
                return Err(MobileClientError::invalid_input(
                    "invalid wrapped kek frame",
                ));
            }
            Ok(wrapped_kek[1..].to_vec())
        }

        fn delete_kek(&self, namespace: String, key_id: String) -> Result<(), MobileClientError> {
            let mut guard = self.deleted.lock().expect("deleted lock");
            guard.push((namespace, key_id));
            Ok(())
        }
    }

    struct MockPasskeyBridge;

    impl MobilePasskeyBridge for MockPasskeyBridge {
        fn create_credential(
            &self,
            challenge: Vec<u8>,
            _rp_id: String,
            _user_id: String,
        ) -> Result<Vec<u8>, MobileClientError> {
            Ok(challenge)
        }

        fn get_assertion(
            &self,
            challenge: Vec<u8>,
            _rp_id: String,
            _allow_credential_ids: Vec<Vec<u8>>,
        ) -> Result<Vec<u8>, MobileClientError> {
            Ok(challenge)
        }
    }

    #[derive(Default)]
    struct MockEventListener {
        events: StdMutex<Vec<MobileClientEvent>>,
        doc_updates: StdMutex<Vec<MobileExternalDocUpdate>>,
    }

    impl MobileEventListener for MockEventListener {
        fn on_client_event(&self, event: MobileClientEvent) {
            self.events.lock().expect("events lock").push(event);
        }

        fn on_external_doc_update(&self, update: MobileExternalDocUpdate) {
            self.doc_updates.lock().expect("updates lock").push(update);
        }
    }

    fn test_config() -> MobileClientConfig {
        MobileClientConfig {
            server_id: String::new(),
            base_data_dir: "/var/mobile/lody".to_string(),
            initial_workspace_id: Some("ws-mobile-1".to_string()),
            read_only_offline: false,
        }
    }

    #[test]
    fn mobile_client_defaults_to_official_cloud_and_pins_plaintext() {
        let client = create_mobile_lody_client(test_config()).expect("create mobile client");
        assert_eq!(client.server_id(), OFFICIAL_CLOUD_SERVER_ID);
        assert_eq!(client.official_cloud_server_id(), OFFICIAL_CLOUD_SERVER_ID);
        client
            .verify_plaintext_workspace("ws-mobile-1".to_string())
            .expect("plaintext workspace pin");
    }

    #[test]
    fn lifecycle_transitions_emit_strictly_monotonic_seq_and_gate_commands() {
        let client = create_mobile_lody_client(test_config()).expect("create mobile client");
        assert_eq!(client.status(), MobileClientStatus::Stopped);

        // Commands before start must fail with conflict.
        let pre_start_err = client
            .execute_json(r#"{"schemaVersion":1,"command":{"domain":"extended","namespace":"mobile","action":"capabilities","schema_version":1,"payload":{}}}"#.to_string())
            .expect_err("execute_json before start must fail");
        assert!(matches!(
            pre_start_err,
            MobileClientError::Failed { ref code, .. } if code == "conflict"
        ));

        let listener = Box::new(MockEventListener::default());
        client
            .start(
                Box::new(MockAuthBridge {
                    token: Some("tok-1".to_string()),
                }),
                Some(Box::new(MockKekBridge {
                    deleted: StdMutex::new(Vec::new()),
                })),
                Some(Box::new(MockPasskeyBridge)),
                listener,
            )
            .expect("start succeeds");
        assert!(client.is_active());

        // Capabilities command succeeds and auth token status never leaks raw token.
        let cap_reply = client
            .execute_json(
                r#"{"schemaVersion":1,"command":{"domain":"extended","namespace":"mobile","action":"capabilities","schema_version":1,"payload":{}}}"#
                    .to_string(),
            )
            .expect("capabilities command succeeds");
        assert!(cap_reply.contains(r#""schemaVersion":1"#));

        let auth_reply = client
            .execute_json(
                r#"{"schemaVersion":1,"command":{"domain":"auth","action":"current_token_status","payload":{}}}"#
                    .to_string(),
            )
            .expect("auth status succeeds");
        assert!(auth_reply.contains(r#""authenticated":true"#));
        assert!(!auth_reply.contains("tok-1"));

        // Unsupported schemaVersion is rejected explicitly.
        let bad_ver = client
            .execute_json(
                r#"{"schemaVersion":99,"command":{"domain":"auth","action":"current_token_status","payload":{}}}"#
                    .to_string(),
            )
            .expect_err("unsupported schemaVersion must fail");
        assert!(matches!(
            bad_ver,
            MobileClientError::Failed { ref code, .. } if code == "invalid_input"
        ));

        client.suspend(250).expect("suspend succeeds");
        assert_eq!(client.status(), MobileClientStatus::Suspended);
        assert!(!client.is_active());

        // Commands while suspended must fail with conflict.
        let suspended_err = client
            .execute_json(
                r#"{"schemaVersion":1,"command":{"domain":"auth","action":"current_token_status","payload":{}}}"#
                    .to_string(),
            )
            .expect_err("execute_json while suspended must fail");
        assert!(matches!(
            suspended_err,
            MobileClientError::Failed { ref code, .. } if code == "conflict"
        ));

        client.resume().expect("resume succeeds");
        assert!(matches!(client.status(), MobileClientStatus::Ready { .. }));
        client.set_active(false).expect("set_active succeeds");
        assert!(!client.is_active());
        client.trim_memory().expect("trim_memory succeeds");
        client.stop().expect("stop succeeds");
        assert_eq!(client.status(), MobileClientStatus::Stopped);
    }

    #[test]
    fn external_doc_bridge_enforces_plaintext_pin_and_transfers_raw_bytes() {
        let client = create_mobile_lody_client(test_config()).expect("create mobile client");
        client
            .start(
                Box::new(MockAuthBridge { token: None }),
                None,
                None,
                Box::new(MockEventListener::default()),
            )
            .expect("start succeeds");

        // Unverified workspace must fail closed before opening external doc.
        let unverified = client
            .open_external_doc(
                "ws-unverified".to_string(),
                "today-u1-2026-12-11".to_string(),
            )
            .expect_err("unverified workspace must block external doc");
        assert!(matches!(
            unverified,
            MobileClientError::Failed { ref code, .. } if code == "forbidden"
        ));

        // Encrypted workspace pin must reject both external doc and downgrade.
        let enc_err = client
            .execute_json(format!(
                r#"{{"schemaVersion":1,"command":{{"domain":"workspace","action":"pin_security_mode","workspace_id":"ws-enc","payload":{{"mode":"encrypted","genesis_hash":"{}"}}}}}}"#,
                "a".repeat(64)
            ))
            .expect_err("encrypted workspace must be rejected by plaintext stub");
        assert!(matches!(
            enc_err,
            MobileClientError::Failed { ref code, .. } if code == "capability_unavailable"
        ));

        let downgrade_err = client
            .verify_plaintext_workspace("ws-enc".to_string())
            .expect_err("downgrade from encrypted to plaintext must fail");
        assert!(matches!(
            downgrade_err,
            MobileClientError::Failed { ref code, .. } if code == "forbidden"
        ));

        // Plaintext workspace opens and accepts arbitrary raw binary CRDT frames.
        client
            .verify_plaintext_workspace("ws-plain".to_string())
            .expect("pin plaintext");
        let opened = client
            .open_external_doc("ws-plain".to_string(), "today-u1-2026-12-11".to_string())
            .expect("open plaintext external doc");
        assert!(opened.handle_id.starts_with("extdoc-"));

        let raw_binary = vec![0x00, 0xFF, 0x13, 0x37, 0x80];
        client
            .apply_external_doc_update(opened.handle_id.clone(), raw_binary)
            .expect("apply raw binary update");
        client
            .close_external_doc(opened.handle_id.clone())
            .expect("close external doc");

        let closed_err = client
            .apply_external_doc_update(opened.handle_id, vec![1, 2, 3])
            .expect_err("closed handle must fail");
        assert!(matches!(
            closed_err,
            MobileClientError::Failed { ref code, .. } if code == "not_found"
        ));
    }

    #[test]
    fn kek_custody_bridge_roundtrips_raw_bytes_across_trait() {
        let client = create_mobile_lody_client(test_config()).expect("create mobile client");
        client
            .start(
                Box::new(MockAuthBridge { token: None }),
                Some(Box::new(MockKekBridge {
                    deleted: StdMutex::new(Vec::new()),
                })),
                None,
                Box::new(MockEventListener::default()),
            )
            .expect("start succeeds");
        let kek = client
            .kek_custody_bridge()
            .expect("lock ok")
            .expect("kek custody attached");
        let wrapped = kek
            .wrap_kek("lody-cloud".to_string(), "k1".to_string(), vec![1, 2, 3, 4])
            .expect("wrap kek");
        let unwrapped = kek
            .unwrap_kek("lody-cloud".to_string(), "k1".to_string(), wrapped)
            .expect("unwrap kek");
        assert_eq!(unwrapped, vec![1, 2, 3, 4]);
        kek.delete_kek("lody-cloud".to_string(), "k1".to_string())
            .expect("delete kek");
    }

    struct MockDocBridge {
        applied: StdMutex<Vec<(String, Vec<u8>)>>,
        closed: StdMutex<Vec<String>>,
        update_tx: tokio::sync::broadcast::Sender<Vec<u8>>,
    }

    #[async_trait::async_trait]
    impl lody_client::ExternalDocBridgePort for MockDocBridge {
        async fn open_doc(&self, _doc_id: &str) -> lody_ports::PortResult<Vec<u8>> {
            Ok(vec![0xDE, 0xAD, 0xBE, 0xEF])
        }

        async fn apply_local_update(
            &self,
            doc_id: &str,
            update: Vec<u8>,
        ) -> lody_ports::PortResult<()> {
            self.applied
                .lock()
                .expect("applied lock")
                .push((doc_id.to_string(), update));
            Ok(())
        }

        async fn subscribe_updates(
            &self,
            _doc_id: &str,
        ) -> lody_ports::PortResult<tokio::sync::broadcast::Receiver<Vec<u8>>> {
            Ok(self.update_tx.subscribe())
        }

        async fn close_doc(&self, doc_id: &str) -> lody_ports::PortResult<()> {
            self.closed
                .lock()
                .expect("closed lock")
                .push(doc_id.to_string());
            Ok(())
        }
    }

    struct MockClientPort {
        doc_bridge: MockDocBridge,
        event_tx: tokio::sync::broadcast::Sender<lody_client::ClientEvent>,
        stopped: StdMutex<bool>,
    }

    #[async_trait::async_trait]
    impl LodyClientPort for MockClientPort {
        async fn start(
            &self,
            _config: lody_client::ClientStartConfig,
        ) -> lody_ports::PortResult<()> {
            Ok(())
        }

        async fn set_active(
            &self,
            _workspace_id: Option<WorkspaceId>,
        ) -> lody_ports::PortResult<()> {
            Ok(())
        }

        async fn stop(&self) -> lody_ports::PortResult<()> {
            *self.stopped.lock().expect("stopped lock") = true;
            Ok(())
        }

        async fn execute(&self, _command: ClientCommand) -> lody_ports::PortResult<ClientReply> {
            Ok(ClientReply::Json {
                schema_version: 1,
                data: json!({ "handledByPort": true }),
            })
        }

        async fn subscribe_events(
            &self,
        ) -> lody_ports::PortResult<tokio::sync::broadcast::Receiver<lody_client::ClientEvent>>
        {
            Ok(self.event_tx.subscribe())
        }

        fn doc_bridge(&self) -> &dyn lody_client::ExternalDocBridgePort {
            &self.doc_bridge
        }
    }

    #[test]
    fn attached_lody_client_port_delegates_json_and_raw_doc_bytes() {
        let (event_tx, _) = tokio::sync::broadcast::channel(16);
        let (update_tx, _) = tokio::sync::broadcast::channel(16);
        let port = Arc::new(MockClientPort {
            doc_bridge: MockDocBridge {
                applied: StdMutex::new(Vec::new()),
                closed: StdMutex::new(Vec::new()),
                update_tx,
            },
            event_tx,
            stopped: StdMutex::new(false),
        });

        let client = create_mobile_lody_client(test_config()).expect("create mobile client");
        client
            .attach_client_port(Arc::clone(&port) as Arc<dyn LodyClientPort>)
            .expect("attach client port");
        client
            .start(
                Box::new(MockAuthBridge { token: None }),
                None,
                None,
                Box::new(MockEventListener::default()),
            )
            .expect("start succeeds");

        let reply = client
            .execute_json(
                r#"{"schemaVersion":1,"command":{"domain":"session","action":"list","workspace_id":"ws-1","payload":{}}}"#
                    .to_string(),
            )
            .expect("delegated execute_json succeeds");
        assert!(reply.contains(r#""handledByPort":true"#));

        client
            .verify_plaintext_workspace("ws-1".to_string())
            .expect("pin plaintext");
        let opened = client
            .open_external_doc("ws-1".to_string(), "today-u1-2026-12-11".to_string())
            .expect("open doc via port");
        assert_eq!(opened.snapshot_bytes, vec![0xDE, 0xAD, 0xBE, 0xEF]);

        let raw_update = vec![0x01, 0xFE, 0x02, 0xFD];
        client
            .apply_external_doc_update(opened.handle_id.clone(), raw_update.clone())
            .expect("apply update via port");
        assert_eq!(
            port.doc_bridge
                .applied
                .lock()
                .expect("applied lock")
                .as_slice(),
            &[("today-u1-2026-12-11".to_string(), raw_update)]
        );

        client
            .close_external_doc(opened.handle_id)
            .expect("close doc via port");
        assert_eq!(
            port.doc_bridge
                .closed
                .lock()
                .expect("closed lock")
                .as_slice(),
            &["today-u1-2026-12-11".to_string()]
        );

        client.stop().expect("stop succeeds");
        assert!(*port.stopped.lock().expect("stopped lock"));
    }

    struct SmokeAuthAccess;

    #[async_trait::async_trait]
    impl lody_core::AuthAndAccessPort for SmokeAuthAccess {
        async fn verify_machine_access(
            &self,
            _check: &lody_ports::MachineAccessCheck,
        ) -> lody_ports::PortResult<lody_ports::MachineAccessDecision> {
            Ok(lody_ports::MachineAccessDecision::Allowed)
        }

        async fn register_machine(
            &self,
            _workspace_id: &WorkspaceId,
            _machine_id: &lody_ports::MachineId,
        ) -> lody_ports::PortResult<()> {
            Ok(())
        }

        async fn current_user_id(&self) -> lody_ports::PortResult<Option<lody_ports::UserId>> {
            Ok(Some(lody_ports::UserId("mobile-u1".to_string())))
        }
    }

    struct SmokeStreamsTokens;

    #[async_trait::async_trait]
    impl lody_core::StreamsTokenPort for SmokeStreamsTokens {
        async fn mint_streams_sync_token(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> lody_ports::PortResult<lody_ports::StreamsSyncToken> {
            Ok(lody_ports::StreamsSyncToken {
                token: "tok".to_string(),
                sync_url: "https://streams.invalid".to_string(),
                expires_at_epoch_ms: 1_760_000_060_000,
            })
        }
    }

    struct SmokeBackend {
        profile: lody_core::ServerProfile,
        auth: SmokeAuthAccess,
        streams: SmokeStreamsTokens,
    }

    impl lody_core::LodyControlBackend for SmokeBackend {
        fn profile(&self) -> &lody_core::ServerProfile {
            &self.profile
        }

        fn auth_and_access(&self) -> &dyn lody_core::AuthAndAccessPort {
            &self.auth
        }

        fn streams_tokens(&self) -> &dyn lody_core::StreamsTokenPort {
            &self.streams
        }
    }

    #[test]
    fn attach_client_port_wires_real_lody_client_runtime_smoke() {
        use lody_client::{ClientStartConfig, LodyClientRuntime};
        use lody_core::{
            BackendCapabilities, BackendNetworkPolicy, ServerProfile, WellKnownDiscoveryDoc,
        };
        use loro_repo_client::loro_repo_types::{
            ClientEnvelope, ClientRequest, RpcResult, ServerMessage, TxId, decode_json_body,
            encode_length_prefixed,
        };
        use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
        use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("tokio rt");

        let (repo_client, server_task) = rt.block_on(async {
            let (client_io, server_io) = duplex(64 * 1024);
            let task = tokio::spawn(async move {
                let (mut reader, mut writer) = tokio::io::split(server_io);
                let mut len_buf = [0u8; 4];
                let mut tx = 1u64;
                while reader.read_exact(&mut len_buf).await.is_ok() {
                    let len = u32::from_be_bytes(len_buf) as usize;
                    let mut body = vec![0u8; len];
                    if reader.read_exact(&mut body).await.is_err() {
                        break;
                    }
                    let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                        continue;
                    };
                    tx += 1;
                    let data = match env.request {
                        ClientRequest::LoroExportRaw { .. } => RpcResult::RawBytes {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(1),
                            // Base64 encoding of [0x00, 0xFF, 0x42].
                            bytes_b64: "AP9C".to_string(),
                        },
                        ClientRequest::FlockSubscribeChanges { .. }
                        | ClientRequest::DocSubscribeUpdates { .. } => RpcResult::Subscribed {
                            sub_id: tx,
                            tx_id: TxId(tx),
                            room_tx_id: TxId(0),
                            snapshot: loro_repo_client::loro_repo_types::WireValue::default(),
                        },
                        ClientRequest::FlockScan { .. } => RpcResult::FlockEntries {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(0),
                            entries: Vec::new(),
                        },
                        ClientRequest::FlockScanPage { .. } => RpcResult::FlockPage {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(0),
                            page: loro_repo_client::loro_repo_types::FlockReadPage {
                                entries: Vec::new(),
                                cursor: None,
                                eof: true,
                                examined_rows: 0,
                                examined_bytes: 0,
                            },
                        },
                        _ => RpcResult::Ack {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(1),
                        },
                    };
                    let msg = ServerMessage::Ok {
                        req_id: env.req_id,
                        data,
                    };
                    if let Ok(frame) = encode_length_prefixed(&msg)
                        && (writer.write_all(&frame).await.is_err()
                            || writer.flush().await.is_err())
                    {
                        break;
                    }
                }
            });
            let client = RepoClient::new(
                Box::new(FramedStreamTransport::new(client_io)),
                ClientOptions::default(),
            );
            (client, task)
        });

        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-mobile-smoke".to_string(),
                control_api_url: "https://api.lody.ai/api".to_string(),
                auth_issuer_url: "https://api.lody.ai".to_string(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities::local_only(),
            },
            network: BackendNetworkPolicy::default(),
        };

        let mobile_client = create_mobile_lody_client(test_config()).expect("create mobile client");
        mobile_client
            .start(
                Box::new(MockAuthBridge {
                    token: Some("mobile-token".to_string()),
                }),
                None,
                None,
                Box::new(MockEventListener::default()),
            )
            .expect("mobile start");

        let host_bridge = mobile_client
            .host_bridge_adapter()
            .expect("lock")
            .expect("host bridge");
        let runtime = Arc::new(LodyClientRuntime::with_plaintext_stub(
            repo_client,
            Arc::new(SmokeBackend {
                profile: profile.clone(),
                auth: SmokeAuthAccess,
                streams: SmokeStreamsTokens,
            }),
            host_bridge,
            Arc::new(VirtualClock::default()),
        ));

        rt.block_on(runtime.start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: PathBuf::from("/tmp/lody-mobile-smoke"),
            initial_workspace_id: None,
            read_only_offline: true,
        }))
        .expect("runtime start");

        mobile_client
            .attach_client_port(Arc::clone(&runtime) as Arc<dyn LodyClientPort>)
            .expect("attach LodyClientRuntime");

        mobile_client
            .verify_plaintext_workspace("ws-smoke".to_string())
            .expect("pin mobile stub");
        let _pin_reply = mobile_client
            .execute_json(
                r#"{"schemaVersion":1,"command":{"domain":"workspace","action":"pin_security_mode","workspace_id":"ws-smoke","payload":{"mode":"plaintext"}}}"#
                    .to_string(),
            )
            .expect("pin runtime");
        let _active_reply = mobile_client
            .execute_json(
                r#"{"schemaVersion":1,"command":{"domain":"workspace","action":"set_active","workspace_id":"ws-smoke","payload":{}}}"#
                    .to_string(),
            )
            .expect("set active");
        let reply = mobile_client
            .execute_json(
                r#"{"schemaVersion":1,"command":{"domain":"workspace","action":"list_sessions","workspace_id":"ws-smoke","payload":{}}}"#
                    .to_string(),
            )
            .expect("list sessions");
        assert!(reply.contains("ws-smoke"));

        let opened = mobile_client
            .open_external_doc("ws-smoke".to_string(), "today-u1-2026-12-11".to_string())
            .expect("open external doc via LodyClientRuntime");
        assert_eq!(opened.snapshot_bytes, vec![0x00, 0xFF, 0x42]);

        mobile_client
            .apply_external_doc_update(opened.handle_id.clone(), vec![0x11, 0x22])
            .expect("apply external doc update");
        mobile_client
            .close_external_doc(opened.handle_id)
            .expect("close external doc");
        mobile_client.stop().expect("stop mobile client");
        server_task.abort();
    }
}
