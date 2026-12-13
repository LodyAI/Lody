use crate::auth::LodyAuthTokenProvider;
use crate::e2ee::{ClientE2eeEngine, ClientSessionGate};
use crate::encrypted_remote::EncryptedRemoteCoordinator;
use crate::error::map_client_err;
use crate::event_bus::ClientEventBus;
use crate::port::{ClientEventKind, E2eeState};
use async_trait::async_trait;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use loro_repo_client::loro_repo_types::{EncryptionPolicy, TxId};
use loro_repo_client::{
    DocHandle, DocRawBaseline, DocUpdatesDelta, NamespaceConfig, Observation, Observed, RepoClient,
};
use parking_lot::Mutex;
use std::collections::BTreeMap;
use std::sync::Arc;
use tokio::sync::broadcast;
use tokio::task::JoinHandle;

/// Raw-byte external CRDT document bridge.
///
/// All payloads cross the boundary strictly as opaque `Vec<u8>` snapshots/updates
/// so `lody-client` and `lody-mobile-uniffi` remain free of `loro*` dependencies.
#[async_trait]
pub trait ExternalDocBridgePort: Send + Sync {
    /// Opens `doc_id` and returns its initial opaque snapshot bytes.
    async fn open_doc(&self, doc_id: &str) -> PortResult<Vec<u8>>;

    /// Applies an opaque local update frame to `doc_id`.
    async fn apply_local_update(&self, doc_id: &str, update: Vec<u8>) -> PortResult<()>;

    /// Subscribes to opaque remote/merged update frames for `doc_id`.
    async fn subscribe_updates(&self, doc_id: &str) -> PortResult<broadcast::Receiver<Vec<u8>>>;

    /// Closes an active document subscription/handle for `doc_id`.
    async fn close_doc(&self, doc_id: &str) -> PortResult<()>;
}

const DOC_UPDATE_CHANNEL_CAPACITY: usize = 128;

struct OpenDocEntry {
    workspace_id: WorkspaceId,
    raw_doc_id: String,
    updates_tx: broadcast::Sender<Vec<u8>>,
    forwarder_task: JoinHandle<()>,
    last_tx_id: Option<TxId>,
}

struct DocBridgeState {
    active_workspace: Option<WorkspaceId>,
    remote_id: Option<String>,
    open_docs: BTreeMap<String, OpenDocEntry>,
    raw_pins: BTreeMap<String, WorkspaceId>,
}

/// Real [`ExternalDocBridgePort`] implementation backed by [`loro_repo_client::DocHandle`].
///
/// Enforces fail-closed anti-downgrade pinning via [`ClientE2eeEngine`] before any
/// document read, write, or subscription is opened, and exposes zero cryptographic
/// keys or network credentials across the bridge.
pub struct LodyExternalDocBridge {
    repo_client: Arc<RepoClient>,
    e2ee_engine: Arc<dyn ClientE2eeEngine>,
    event_bus: Arc<ClientEventBus>,
    auth_provider: Option<Arc<LodyAuthTokenProvider>>,
    remote_coordinator: Option<Arc<EncryptedRemoteCoordinator>>,
    state: Mutex<DocBridgeState>,
}

impl LodyExternalDocBridge {
    pub(crate) fn new(
        repo_client: Arc<RepoClient>,
        e2ee_engine: Arc<dyn ClientE2eeEngine>,
        event_bus: Arc<ClientEventBus>,
    ) -> Self {
        Self {
            repo_client,
            e2ee_engine,
            event_bus,
            auth_provider: None,
            remote_coordinator: None,
            state: Mutex::new(DocBridgeState {
                active_workspace: None,
                remote_id: None,
                open_docs: BTreeMap::new(),
                raw_pins: BTreeMap::new(),
            }),
        }
    }

    pub(crate) fn with_remote_coordinator(
        repo_client: Arc<RepoClient>,
        e2ee_engine: Arc<dyn ClientE2eeEngine>,
        event_bus: Arc<ClientEventBus>,
        auth_provider: Arc<LodyAuthTokenProvider>,
        remote_coordinator: Arc<EncryptedRemoteCoordinator>,
    ) -> Self {
        Self {
            repo_client,
            e2ee_engine,
            event_bus,
            auth_provider: Some(auth_provider),
            remote_coordinator: Some(remote_coordinator),
            state: Mutex::new(DocBridgeState {
                active_workspace: None,
                remote_id: None,
                open_docs: BTreeMap::new(),
                raw_pins: BTreeMap::new(),
            }),
        }
    }

    pub(crate) fn set_active_workspace(&self, workspace_id: Option<WorkspaceId>) {
        self.state.lock().active_workspace = workspace_id;
    }

    pub(crate) fn set_remote_id(&self, remote_id: Option<String>) {
        self.state.lock().remote_id = remote_id;
    }

    /// Closes all active external document subscriptions (e.g. during client shutdown).
    pub(crate) fn close_all(&self) {
        let drained = {
            let mut state = self.state.lock();
            state.raw_pins.clear();
            std::mem::take(&mut state.open_docs)
        };
        for (_key, entry) in drained {
            entry.forwarder_task.abort();
        }
    }

    /// Opens `doc_id` explicitly scoped to `workspace_id`, returning raw snapshot bytes.
    pub async fn open_doc_in_workspace(
        &self,
        workspace_id: &WorkspaceId,
        doc_id: &str,
    ) -> PortResult<Vec<u8>> {
        let raw = validate_raw_doc_id(doc_id)?;
        let clean_doc_id = raw;
        self.open_resolved(
            workspace_id,
            &clean_doc_id,
            &scoped_key(workspace_id, &clean_doc_id),
            false,
        )
        .await
    }

    /// Applies an opaque local update frame to `doc_id` and returns the committed [`TxId`].
    pub async fn apply_local_update_with_receipt(
        &self,
        doc_id: &str,
        update: Vec<u8>,
    ) -> PortResult<TxId> {
        let (ws_id, raw_doc_id, key) = self.resolve_doc_target(doc_id)?;
        let sealed = self.seal_outbound_checked(&ws_id, &update).await?;
        let handle = self.doc_handle_prepared(&ws_id, &raw_doc_id).await?;
        let ack = handle.import_raw(&sealed).await.map_err(map_client_err)?;
        let mut state = self.state.lock();
        if let Some(entry) = state.open_docs.get_mut(&key) {
            entry.last_tx_id = Some(ack.tx_id);
        }
        Ok(ack.tx_id)
    }

    /// Returns the most recently observed or committed [`TxId`] for `doc_id`, if open.
    pub fn last_tx_id(&self, doc_id: &str) -> Option<TxId> {
        let state = self.state.lock();
        if let Some(entry) = state.open_docs.get(doc_id) {
            return entry.last_tx_id;
        }
        if let Some(pinned_ws) = state.raw_pins.get(doc_id) {
            let key = scoped_key(pinned_ws, doc_id);
            return state.open_docs.get(&key).and_then(|e| e.last_tx_id);
        }
        if let Some(ws) = &state.active_workspace {
            let key = scoped_key(ws, doc_id);
            return state.open_docs.get(&key).and_then(|e| e.last_tx_id);
        }
        None
    }

    fn resolve_doc_target(&self, doc_id: &str) -> PortResult<(WorkspaceId, String, String)> {
        self.resolve_doc_target_inner(doc_id, false)
    }

    fn resolve_doc_target_inner(
        &self,
        doc_id: &str,
        opening_unscoped: bool,
    ) -> PortResult<(WorkspaceId, String, String)> {
        let trimmed = doc_id.trim();
        if trimmed.is_empty() || trimmed.contains("..") {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "doc_id must be non-empty and must not contain '..'",
            ));
        }
        if let Some(rest) = trimmed.strip_prefix("ws::") {
            let Some((ws_part, doc_part)) = rest.split_once("::") else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "scoped doc_id must follow 'ws::<workspace_id>::<doc_id>'",
                ));
            };
            let ws_clean = ws_part.trim();
            let doc_clean = validate_raw_doc_id(doc_part)?;
            if ws_clean.is_empty() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "workspace_id in scoped doc_id must not be empty",
                ));
            }
            let ws = WorkspaceId(ws_clean.to_string());
            let key = scoped_key(&ws, &doc_clean);
            return Ok((ws, doc_clean, key));
        }

        let state = self.state.lock();
        if let Some(entry) = state.open_docs.get(trimmed) {
            return Ok((
                entry.workspace_id.clone(),
                entry.raw_doc_id.clone(),
                trimmed.to_string(),
            ));
        }
        let raw = validate_raw_doc_id(trimmed)?;
        if let Some(pinned_ws) = state.raw_pins.get(&raw) {
            if opening_unscoped
                && state
                    .active_workspace
                    .as_ref()
                    .is_some_and(|active| active != pinned_ws)
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!(
                        "external doc '{}' is already pinned to workspace '{}' (close before reopening in another workspace)",
                        raw, pinned_ws.0
                    ),
                ));
            }
            let key = scoped_key(pinned_ws, &raw);
            return Ok((pinned_ws.clone(), raw, key));
        }
        let Some(active) = state.active_workspace.clone() else {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "no active workspace set for ExternalDocBridgePort",
            ));
        };
        let key = scoped_key(&active, &raw);
        Ok((active, raw, key))
    }

    fn doc_handle(&self, workspace_id: &WorkspaceId, raw_doc_id: &str) -> DocHandle {
        let mode = self.e2ee_engine.workspace_security_mode(workspace_id);
        let config = if let Some(ref coord) = self.remote_coordinator {
            coord.namespace_config_for(&mode)
        } else {
            let remote_id = self.state.lock().remote_id.clone();
            NamespaceConfig {
                encryption: match mode {
                    WorkspaceSecurityMode::Encrypted { .. } => EncryptionPolicy::Encrypted,
                    WorkspaceSecurityMode::Plaintext | WorkspaceSecurityMode::Unknown => {
                        EncryptionPolicy::Plaintext
                    }
                },
                writer: None,
                remote_id,
                ..NamespaceConfig::default()
            }
        };
        let ns = self.repo_client.namespace(&workspace_id.0, config);
        ns.doc(raw_doc_id, None)
    }

    async fn doc_handle_prepared(
        &self,
        workspace_id: &WorkspaceId,
        raw_doc_id: &str,
    ) -> PortResult<DocHandle> {
        let mode = self.e2ee_engine.workspace_security_mode(workspace_id);
        if let (Some(coord), Some(auth)) = (&self.remote_coordinator, &self.auth_provider) {
            let ns = coord
                .open_configured_namespace(&self.repo_client, auth, workspace_id, &mode, false)
                .await?;
            return Ok(ns.doc(raw_doc_id, None));
        }
        Ok(self.doc_handle(workspace_id, raw_doc_id))
    }

    async fn open_inbound_checked(
        &self,
        workspace_id: &WorkspaceId,
        bytes: &[u8],
    ) -> PortResult<Vec<u8>> {
        self.check_security_gate(workspace_id)?;
        match self
            .e2ee_engine
            .open_inbound_bytes(workspace_id, bytes)
            .await
        {
            Ok(plain) => Ok(plain),
            Err(err) => {
                self.emit_e2ee_block_event(workspace_id, &err);
                Err(err)
            }
        }
    }

    async fn seal_outbound_checked(
        &self,
        workspace_id: &WorkspaceId,
        plaintext: &[u8],
    ) -> PortResult<Vec<u8>> {
        self.check_security_gate(workspace_id)?;
        match self
            .e2ee_engine
            .seal_outbound_bytes(workspace_id, plaintext)
            .await
        {
            Ok(sealed) => Ok(sealed),
            Err(err) => {
                self.emit_e2ee_block_event(workspace_id, &err);
                Err(err)
            }
        }
    }

    fn check_security_gate(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        let mode = self.e2ee_engine.workspace_security_mode(workspace_id);
        match mode {
            WorkspaceSecurityMode::Plaintext => Ok(()),
            WorkspaceSecurityMode::Encrypted { .. } => {
                if let Some(ref coord) = self.remote_coordinator
                    && let Err(err) = coord.session_guard().reject_if_fenced()
                {
                    self.emit_e2ee_block_event(workspace_id, &err);
                    return Err(err);
                }
                if let Err(err) = self.e2ee_engine.verify_and_pin_mode(workspace_id, &mode) {
                    self.emit_e2ee_block_event(workspace_id, &err);
                    return Err(err);
                }
                Ok(())
            }
            WorkspaceSecurityMode::Unknown => Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "workspace '{}' security mode is unverified; external doc access blocked",
                    workspace_id.0
                ),
            )),
        }
    }

    fn emit_e2ee_block_event(&self, workspace_id: &WorkspaceId, err: &PortError) {
        let state = if err.kind == PortErrorKind::Forbidden {
            E2eeState::PinRejected {
                workspace_id: workspace_id.clone(),
                reason: err.message.clone(),
            }
        } else {
            E2eeState::Locked {
                workspace_id: workspace_id.clone(),
            }
        };
        drop(self.event_bus.emit(ClientEventKind::E2ee(state)));
    }

    async fn open_resolved(
        &self,
        workspace_id: &WorkspaceId,
        raw_doc_id: &str,
        key: &str,
        pin_raw_target: bool,
    ) -> PortResult<Vec<u8>> {
        drop(self.open_inbound_checked(workspace_id, &[]).await?);
        let handle = self.doc_handle_prepared(workspace_id, raw_doc_id).await?;

        // If already open & pinned under the same `(workspace_id, raw_doc_id)`, export current snapshot.
        let already_open = {
            let state = self.state.lock();
            if let Some(entry) = state.open_docs.get(key) {
                if &entry.workspace_id != workspace_id || entry.raw_doc_id != raw_doc_id {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        format!(
                            "external doc '{}' is pinned to ({}, {})",
                            key, entry.workspace_id.0, entry.raw_doc_id
                        ),
                    ));
                }
                true
            } else {
                false
            }
        };
        if already_open {
            let raw = handle.export_raw().await.map_err(map_client_err)?;
            let snapshot = self.open_inbound_checked(workspace_id, &raw.bytes).await?;
            let mut state = self.state.lock();
            if let Some(entry) = state.open_docs.get_mut(key) {
                entry.last_tx_id = Some(raw.tx_id);
            }
            return Ok(snapshot);
        }

        // Subscribe FIRST and consume the baseline snapshot + subsequent incremental updates
        // from the exact same `Observation`, eliminating any gap window between export and subscribe.
        let mut obs = handle.observe_updates(None);
        let mut buffered_deltas: Vec<DocUpdatesDelta> = Vec::new();
        let baseline = loop {
            match obs.next().await {
                Some(Observed::Snapshot(snap)) => break snap,
                Some(Observed::Delta(delta)) => buffered_deltas.push(delta),
                Some(Observed::Invalidated) => buffered_deltas.clear(),
                None => {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        format!(
                            "external doc '{raw_doc_id}' observation closed before initial baseline"
                        ),
                    ));
                }
            }
        };
        let DocRawBaseline {
            tx_id: initial_tx_id,
            bytes: baseline_bytes,
            ..
        } = baseline;
        let snapshot = if baseline_bytes.is_empty() {
            Vec::new()
        } else {
            self.open_inbound_checked(workspace_id, &baseline_bytes)
                .await?
        };

        self.install_forwarder_from_observation(
            workspace_id,
            raw_doc_id,
            key,
            pin_raw_target,
            obs,
            Some(initial_tx_id),
            buffered_deltas,
        );
        Ok(snapshot)
    }

    #[allow(clippy::too_many_arguments)]
    fn install_forwarder_from_observation(
        &self,
        workspace_id: &WorkspaceId,
        raw_doc_id: &str,
        key: &str,
        pin_raw_target: bool,
        mut obs: Observation<Observed<DocRawBaseline, DocUpdatesDelta>>,
        initial_tx_id: Option<TxId>,
        buffered_deltas: Vec<DocUpdatesDelta>,
    ) -> broadcast::Receiver<Vec<u8>> {
        let mut state = self.state.lock();
        if let Some(entry) = state.open_docs.get_mut(key) {
            if let Some(tx_id) = initial_tx_id {
                entry.last_tx_id = Some(tx_id);
            }
            let rx = entry.updates_tx.subscribe();
            if pin_raw_target {
                state
                    .raw_pins
                    .insert(raw_doc_id.to_string(), workspace_id.clone());
            }
            return rx;
        }

        let (updates_tx, rx) = broadcast::channel(DOC_UPDATE_CHANNEL_CAPACITY);
        let tx_clone = updates_tx.clone();
        let e2ee = Arc::clone(&self.e2ee_engine);
        let ws_clone = workspace_id.clone();
        let bus_clone = Arc::clone(&self.event_bus);
        let doc_label = raw_doc_id.to_string();

        let forwarder_task = tokio::spawn(async move {
            for delta in buffered_deltas {
                for frame in delta.updates {
                    match e2ee.open_inbound_bytes(&ws_clone, &frame).await {
                        Ok(bytes) => {
                            drop(tx_clone.send(bytes));
                        }
                        Err(err) => {
                            drop(bus_clone.emit(ClientEventKind::E2ee(E2eeState::Locked {
                                workspace_id: ws_clone.clone(),
                            })));
                            lody_telemetry::tracing::warn!(
                                doc_id = %doc_label,
                                error = %err,
                                "blocked buffered external doc delta due to E2EE gate"
                            );
                            return;
                        }
                    }
                }
            }
            let mut seen_initial = initial_tx_id.is_some();
            let mut reload_pending = false;
            while let Some(ev) = obs.next().await {
                match ev {
                    Observed::Invalidated => {
                        reload_pending = true;
                    }
                    Observed::Snapshot(baseline) => {
                        if !seen_initial && !reload_pending {
                            seen_initial = true;
                            if initial_tx_id.is_none()
                                && !baseline.bytes.is_empty()
                                && let Ok(bytes) =
                                    e2ee.open_inbound_bytes(&ws_clone, &baseline.bytes).await
                            {
                                drop(tx_clone.send(bytes));
                            }
                            continue;
                        }
                        seen_initial = true;
                        reload_pending = false;
                        if baseline.bytes.is_empty() {
                            continue;
                        }
                        match e2ee.open_inbound_bytes(&ws_clone, &baseline.bytes).await {
                            Ok(bytes) => {
                                if let Err(err) = tx_clone.send(bytes) {
                                    lody_telemetry::tracing::debug!(
                                        doc_id = %doc_label,
                                        error = %err,
                                        "no active external doc update subscribers"
                                    );
                                }
                            }
                            Err(err) => {
                                drop(bus_clone.emit(ClientEventKind::E2ee(E2eeState::Locked {
                                    workspace_id: ws_clone.clone(),
                                })));
                                lody_telemetry::tracing::warn!(
                                    doc_id = %doc_label,
                                    error = %err,
                                    "blocked external doc snapshot reload due to E2EE gate"
                                );
                                break;
                            }
                        }
                    }
                    Observed::Delta(delta) => {
                        seen_initial = true;
                        for frame in delta.updates {
                            match e2ee.open_inbound_bytes(&ws_clone, &frame).await {
                                Ok(bytes) => {
                                    if let Err(err) = tx_clone.send(bytes) {
                                        lody_telemetry::tracing::debug!(
                                            doc_id = %doc_label,
                                            error = %err,
                                            "no active external doc update subscribers"
                                        );
                                    }
                                }
                                Err(err) => {
                                    drop(bus_clone.emit(ClientEventKind::E2ee(
                                        E2eeState::Locked {
                                            workspace_id: ws_clone.clone(),
                                        },
                                    )));
                                    lody_telemetry::tracing::warn!(
                                        doc_id = %doc_label,
                                        error = %err,
                                        "blocked external doc delta due to E2EE gate"
                                    );
                                    return;
                                }
                            }
                        }
                    }
                }
            }
        });

        state.open_docs.insert(
            key.to_string(),
            OpenDocEntry {
                workspace_id: workspace_id.clone(),
                raw_doc_id: raw_doc_id.to_string(),
                updates_tx,
                forwarder_task,
                last_tx_id: initial_tx_id,
            },
        );
        if pin_raw_target {
            state
                .raw_pins
                .insert(raw_doc_id.to_string(), workspace_id.clone());
        }

        rx
    }

    fn ensure_forwarder_with_handle(
        &self,
        workspace_id: &WorkspaceId,
        raw_doc_id: &str,
        key: &str,
        pin_raw_target: bool,
        handle: DocHandle,
    ) -> broadcast::Receiver<Vec<u8>> {
        {
            let state = self.state.lock();
            if let Some(entry) = state.open_docs.get(key) {
                return entry.updates_tx.subscribe();
            }
        }
        let obs = handle.observe_updates(None);
        self.install_forwarder_from_observation(
            workspace_id,
            raw_doc_id,
            key,
            pin_raw_target,
            obs,
            None,
            Vec::new(),
        )
    }
}

#[async_trait]
impl ExternalDocBridgePort for LodyExternalDocBridge {
    async fn open_doc(&self, doc_id: &str) -> PortResult<Vec<u8>> {
        let is_unscoped = !doc_id.trim().starts_with("ws::");
        let (ws_id, raw_doc_id, key) = self.resolve_doc_target_inner(doc_id, is_unscoped)?;
        self.open_resolved(&ws_id, &raw_doc_id, &key, is_unscoped)
            .await
    }

    async fn apply_local_update(&self, doc_id: &str, update: Vec<u8>) -> PortResult<()> {
        let _tx = self.apply_local_update_with_receipt(doc_id, update).await?;
        Ok(())
    }

    async fn subscribe_updates(&self, doc_id: &str) -> PortResult<broadcast::Receiver<Vec<u8>>> {
        let is_unscoped = !doc_id.trim().starts_with("ws::");
        let (ws_id, raw_doc_id, key) = self.resolve_doc_target(doc_id)?;
        drop(self.open_inbound_checked(&ws_id, &[]).await?);
        let handle = self.doc_handle_prepared(&ws_id, &raw_doc_id).await?;
        Ok(self.ensure_forwarder_with_handle(&ws_id, &raw_doc_id, &key, is_unscoped, handle))
    }

    async fn close_doc(&self, doc_id: &str) -> PortResult<()> {
        let trimmed = doc_id.trim();
        if trimmed.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "doc_id must not be empty",
            ));
        }
        let entry = {
            let mut state = self.state.lock();
            if let Some(removed) = state.open_docs.remove(trimmed) {
                if state.raw_pins.get(&removed.raw_doc_id) == Some(&removed.workspace_id) {
                    state.raw_pins.remove(&removed.raw_doc_id);
                }
                Some(removed)
            } else if let Some(pinned_ws) = state.raw_pins.remove(trimmed) {
                let key = scoped_key(&pinned_ws, trimmed);
                state.open_docs.remove(&key)
            } else if let Some(ws) = state.active_workspace.clone() {
                let key = scoped_key(&ws, trimmed);
                state.open_docs.remove(&key)
            } else {
                None
            }
        };
        if let Some(entry) = entry {
            entry.forwarder_task.abort();
        }
        Ok(())
    }
}

fn validate_raw_doc_id(doc_id: &str) -> PortResult<String> {
    let trimmed = doc_id.trim();
    if trimmed.is_empty()
        || trimmed.contains("..")
        || trimmed.contains('/')
        || trimmed.contains('\\')
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid external doc_id '{doc_id}'"),
        ));
    }
    Ok(trimmed.to_string())
}

fn scoped_key(workspace_id: &WorkspaceId, raw_doc_id: &str) -> String {
    format!("ws::{}::{raw_doc_id}", workspace_id.0)
}
