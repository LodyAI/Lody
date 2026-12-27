//! Desktop window ephemeral channels (`presence`, `prompt-suggestions`, `machine-monitor`)
//! served directly from the shared engine so the renderer opens no Loro Streams connections.

use super::access::WorkspaceAccessMode;
use super::{DesktopChannel, DesktopWindow, ObservationId, params, unsupported, validate_id};
use crate::rooms::{PresenceRows, wire_value_from_json};
use crate::runtime::DEFAULT_REMOTE_ID;
use lody_ports::{
    PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode, is_local_workspace_id,
};
use loro_repo_client::loro_repo_types::{RemoteHealthState, RemoteStatus, RoomKey};
use loro_repo_client::{EphemeralSetOpts, Observed};
use percent_encoding::percent_decode_str;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::sync::Arc;

const DEFAULT_TTL_MS: u64 = 90_000;
const MIN_TTL_MS: u64 = 5_000;
const MAX_TTL_MS: u64 = 300_000;
const MAX_KEY_BYTES: usize = 256;

const ALLOWED_CHANNELS: &[&str] = &["presence", "prompt-suggestions", "machine-monitor"];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ObserveEphemeralParams {
    workspace_id: String,
    observation_id: String,
    channel: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetEphemeralParams {
    workspace_id: String,
    channel: String,
    key: String,
    #[serde(default)]
    value: Value,
    #[serde(default)]
    ttl_ms: Option<u64>,
}

pub(super) async fn execute(
    window: &Arc<DesktopWindow>,
    action: &str,
    payload: Value,
) -> PortResult<Value> {
    match action {
        "observeEphemeral" => observe_ephemeral(window, payload).await,
        "setEphemeral" => set_ephemeral(window, payload).await,
        _ => Err(unsupported(action)),
    }
}

fn validate_channel(channel: &str) -> PortResult<()> {
    if ALLOWED_CHANNELS.contains(&channel) {
        Ok(())
    } else {
        Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("unsupported ephemeral channel: {channel}"),
        ))
    }
}

fn validate_channel_for_mode(channel: &str, mode: &WorkspaceSecurityMode) -> PortResult<()> {
    if matches!(mode, WorkspaceSecurityMode::Encrypted { .. }) && channel != "presence" {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_ephemeral_channel_forbidden",
        ));
    }
    Ok(())
}

fn map_remote_sync_state(statuses: &[RemoteStatus], is_local: bool) -> &'static str {
    if is_local {
        return "synced";
    }
    let Some(status) = statuses.first() else {
        return "connecting";
    };
    if status.paused {
        return "disconnected";
    }
    match status.health {
        RemoteHealthState::Current
        | RemoteHealthState::Idle
        | RemoteHealthState::CatchingUp
        | RemoteHealthState::WriteDenied
        | RemoteHealthState::ProtectionBlocked => "synced",
        RemoteHealthState::Retrying => "reconnecting",
        RemoteHealthState::AuthRequired | RemoteHealthState::Paused => "disconnected",
    }
}

fn entries_to_map(entries: Vec<(String, Value)>) -> Map<String, Value> {
    let mut map = Map::new();
    for (k, v) in entries {
        map.insert(k, v);
    }
    map
}

fn is_valid_minimal_id(value: Option<&Value>) -> bool {
    value
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty() && s.len() <= 256)
}

fn is_finite_number(value: Option<&Value>) -> bool {
    value.and_then(Value::as_f64).is_some_and(f64::is_finite)
}

fn validate_presence_write(
    key: &str,
    value: &Value,
    acting_user: &str,
    encrypted: bool,
) -> PortResult<()> {
    let (expected_kind, rest) = if let Some(rest) = key.strip_prefix("viewing:") {
        ("session-viewing", rest)
    } else if let Some(rest) = key.strip_prefix("desktop:") {
        ("desktop-foreground", rest)
    } else {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "ephemeral_presence_key_forbidden",
        ));
    };
    let Some((encoded_user, encoded_instance)) = rest.split_once(':') else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "ephemeral_presence_key_invalid",
        ));
    };
    if encoded_user.is_empty() || encoded_instance.is_empty() || encoded_instance.contains(':') {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "ephemeral_presence_key_invalid",
        ));
    }
    let decoded_user = percent_decode_str(encoded_user)
        .decode_utf8()
        .map_err(|_| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "ephemeral_presence_key_invalid",
            )
        })?;
    if decoded_user != acting_user {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "ephemeral_presence_user_mismatch",
        ));
    }
    if value.is_null() {
        return Ok(());
    }
    let Some(obj) = value.as_object() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "ephemeral_presence_value_invalid",
        ));
    };
    if obj.get("userId").and_then(Value::as_str) != Some(acting_user) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "ephemeral_presence_user_mismatch",
        ));
    }
    if obj.get("kind").and_then(Value::as_str) != Some(expected_kind) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "ephemeral_presence_kind_mismatch",
        ));
    }
    if encrypted {
        let allowed_keys: &[&str] = if expected_kind == "session-viewing" {
            &[
                "kind",
                "userId",
                "instanceId",
                "sessionId",
                "since",
                "updatedAt",
            ]
        } else {
            &["kind", "userId", "instanceId", "updatedAt"]
        };
        if obj.keys().any(|k| !allowed_keys.contains(&k.as_str())) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_presence_extra_field_forbidden",
            ));
        }
        let valid_common = is_valid_minimal_id(obj.get("userId"))
            && is_valid_minimal_id(obj.get("instanceId"))
            && is_finite_number(obj.get("updatedAt"));
        let valid_kind = if expected_kind == "session-viewing" {
            is_valid_minimal_id(obj.get("sessionId")) && is_finite_number(obj.get("since"))
        } else {
            true
        };
        if !valid_common || !valid_kind {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_presence_value_invalid",
            ));
        }
    }
    Ok(())
}

async fn authorize_ephemeral_read(window: &Arc<DesktopWindow>, ws: &WorkspaceId) -> PortResult<()> {
    #[cfg(test)]
    if let Some(hook) = &window.test_access {
        return hook.authorize_ephemeral_read();
    }
    match window.resolve_workspace_access_mode(ws).await? {
        WorkspaceAccessMode::LocalOnly | WorkspaceAccessMode::PlaintextCloud { .. } => Ok(()),
        WorkspaceAccessMode::Encrypted {
            upgrade_required, ..
        } => {
            if upgrade_required {
                Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_upgrade-required",
                ))
            } else {
                Ok(())
            }
        }
    }
}

async fn observe_ephemeral(window: &Arc<DesktopWindow>, payload: Value) -> PortResult<Value> {
    let input: ObserveEphemeralParams = params(payload)?;
    validate_id(&input.workspace_id, "workspaceId")?;
    let obs_id = ObservationId::parse_uuid(&input.observation_id)?;
    validate_channel(&input.channel)?;

    let ws = WorkspaceId(input.workspace_id);
    window.require_attached(&ws)?;
    let mode = window.runtime().e2ee_engine().workspace_security_mode(&ws);
    validate_channel_for_mode(&input.channel, &mode)?;
    let is_local = is_local_workspace_id(&ws.0);
    if !is_local {
        authorize_ephemeral_read(window, &ws).await?;
    }

    let guard = window.register_observation(obs_id.clone())?;
    let cancel = guard.token().clone();

    let ns = window.runtime().open_namespace(&ws).await?;
    let channel = input.channel;
    let mut obs = ns.ephemeral(RoomKey::meta(), &channel).observe();
    let initial_entries = ns
        .ephemeral(RoomKey::meta(), &channel)
        .read()
        .await
        .map(|entries| entries_to_map(PresenceRows::from_wire_entries(&entries)))
        .unwrap_or_default();
    let initial_sync_state = if is_local {
        "synced"
    } else {
        let statuses = ns
            .remote_status(Some(DEFAULT_REMOTE_ID))
            .await
            .unwrap_or_default();
        map_remote_sync_state(&statuses, false)
    };

    let window_for_task = Arc::clone(window);
    let ws_for_allowed = ws.clone();
    let ws_for_task = ws.clone();
    let initial_state = initial_sync_state.to_owned();
    let mut status_rx = if is_local {
        None
    } else {
        ns.subscribe_remote_status(Some(DEFAULT_REMOTE_ID))
            .await
            .ok()
    };

    if cancel.is_cancelled() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "desktop window closed",
        ));
    }

    window.spawn_observation_while_allowed(
        guard,
        DesktopChannel::Ephemeral,
        move |win| {
            let ws = ws_for_allowed.clone();
            async move {
                if is_local_workspace_id(&ws.0) {
                    Ok(())
                } else {
                    authorize_ephemeral_read(&win, &ws).await
                }
            }
        },
        async move {
            let mut rows = PresenceRows::default();
            let mut last_sync_state = initial_state;
            loop {
                tokio::select! {
                    ev = obs.next() => {
                        let Some(ev) = ev else {
                            let mut event = Map::new();
                            event.insert("event".to_owned(), json!({ "kind": "invalidated" }));
                            window_for_task.push(DesktopChannel::Ephemeral, obs_id.as_str(), event);
                            return;
                        };
                        if matches!(ev, Observed::Invalidated) {
                            let mut event = Map::new();
                            event.insert("event".to_owned(), json!({ "kind": "invalidated" }));
                            window_for_task.push(DesktopChannel::Ephemeral, obs_id.as_str(), event);
                            return;
                        }
                        if let Some(entries) = rows.apply(ev) {
                            let mut event = Map::new();
                            event.insert(
                                "event".to_owned(),
                                json!({
                                    "kind": "entries",
                                    "entries": Value::Object(entries_to_map(entries)),
                                    "syncState": last_sync_state,
                                }),
                            );
                            window_for_task.push(DesktopChannel::Ephemeral, obs_id.as_str(), event);
                        }
                    }
                    changed = async {
                        match status_rx.as_mut() {
                            Some(rx) => rx.next().await,
                            None => std::future::pending().await,
                        }
                    } => {
                        let Some(statuses) = changed else {
                            status_rx = None;
                            continue;
                        };
                        let next_state = map_remote_sync_state(&statuses, is_local_workspace_id(&ws_for_task.0));
                        if next_state != last_sync_state {
                            last_sync_state = next_state.to_owned();
                            let mut event = Map::new();
                            event.insert(
                                "event".to_owned(),
                                json!({
                                    "kind": "syncState",
                                    "syncState": next_state,
                                }),
                            );
                            window_for_task.push(DesktopChannel::Ephemeral, obs_id.as_str(), event);
                        }
                    }
                }
            }
        },
    );

    Ok(json!({
        "entries": Value::Object(initial_entries),
        "syncState": initial_sync_state,
    }))
}

async fn set_ephemeral(window: &Arc<DesktopWindow>, payload: Value) -> PortResult<Value> {
    let input: SetEphemeralParams = params(payload)?;
    validate_id(&input.workspace_id, "workspaceId")?;
    validate_channel(&input.channel)?;
    if input.key.is_empty() || input.key.len() > MAX_KEY_BYTES || input.key.contains('\0') {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid ephemeral key",
        ));
    }

    let ws = WorkspaceId(input.workspace_id);
    window.require_attached(&ws)?;
    let mode = window.runtime().e2ee_engine().workspace_security_mode(&ws);
    validate_channel_for_mode(&input.channel, &mode)?;
    let encrypted = matches!(mode, WorkspaceSecurityMode::Encrypted { .. });

    match input.channel.as_str() {
        "presence" => {
            if !is_local_workspace_id(&ws.0) {
                authorize_ephemeral_read(window, &ws).await?;
            }
            let acting_user = window.acting_user_id(&ws).await.ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Forbidden,
                    "ephemeral_presence_unauthenticated",
                )
            })?;
            validate_presence_write(&input.key, &input.value, &acting_user, encrypted)?;
        }
        "machine-monitor" => {
            if !input.key.starts_with("observer:") {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "ephemeral_monitor_key_forbidden",
                ));
            }
            if !is_local_workspace_id(&ws.0) {
                authorize_ephemeral_read(window, &ws).await?;
            }
        }
        _ => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "ephemeral_channel_read_only",
            ));
        }
    }

    let wire_value = if input.value.is_null() {
        None
    } else {
        Some(wire_value_from_json(&input.value)?.0)
    };
    let ttl_ms = input
        .ttl_ms
        .unwrap_or(DEFAULT_TTL_MS)
        .clamp(MIN_TTL_MS, MAX_TTL_MS);
    let ns = window.runtime().open_namespace(&ws).await?;
    ns.ephemeral(RoomKey::meta(), &input.channel)
        .set(
            &input.key,
            wire_value,
            EphemeralSetOpts {
                connection_bound: true,
                ttl_ms,
            },
        )
        .await
        .map_err(crate::error::map_client_err)?;
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::desktop_workspace::DesktopEvent;
    use crate::desktop_workspace::test_support::TestAccess;
    use crate::host_bridge::ClientHostBridge;
    use crate::port::{ClientStartConfig, LodyClientPort};
    use crate::runtime::LodyClientRuntime;
    use async_trait::async_trait;
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
        ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, StreamsSyncToken, UserId, VirtualClock,
    };
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, EngineIdentity, EphemeralEntryWire, EphemeralOrigin,
        RepoError, RpcResult, ServerMessage, TxId, decode_json_body, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
    use parking_lot::Mutex;
    use std::collections::{HashMap, HashSet};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};
    use tokio::sync::mpsc;
    use tokio::task::JoinHandle;

    const OBS_1: &str = "11111111-1111-4111-8111-111111111111";

    struct StubBackend(ServerProfile);

    #[async_trait]
    impl AuthAndAccessPort for StubBackend {
        async fn verify_machine_access(
            &self,
            _check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        async fn verify_delegated_machine_access(
            &self,
            _check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        async fn register_machine(
            &self,
            _ws: &WorkspaceId,
            _m: &lody_ports::MachineId,
        ) -> PortResult<()> {
            Ok(())
        }
        async fn current_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(Some(UserId("user-1".to_owned())))
        }
    }

    #[async_trait]
    impl StreamsTokenPort for StubBackend {
        async fn mint_streams_sync_token(&self, _ws: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
        async fn mint_streams_sync_token_with_host_auth(
            &self,
            _ws: &WorkspaceId,
            _t: &str,
        ) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
    }

    impl LodyControlBackend for StubBackend {
        fn profile(&self) -> &ServerProfile {
            &self.0
        }
        fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
            self
        }
        fn streams_tokens(&self) -> &dyn StreamsTokenPort {
            self
        }
    }

    struct StubBridge;

    #[async_trait]
    impl ClientHostBridge for StubBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            Ok(None)
        }
    }

    #[derive(Default)]
    struct EphEngineState {
        entries: HashMap<String, Vec<EphemeralEntryWire>>,
        writes: Vec<(String, String, Option<Value>, u64)>,
        eph_subs: HashMap<u64, String>,
        status_subs: Vec<u64>,
        health: Option<RemoteHealthState>,
    }

    struct EphHarness {
        engine: Arc<Mutex<EphEngineState>>,
        push_tx: mpsc::UnboundedSender<ServerMessage>,
        runtime: Arc<LodyClientRuntime>,
        ws: WorkspaceId,
        _server: JoinHandle<()>,
    }

    struct StubE2ee(Mutex<WorkspaceSecurityMode>);

    #[async_trait]
    impl crate::e2ee::ClientE2eeEngine for StubE2ee {
        fn pinned_mode(&self, _ws: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
            Some(self.0.lock().clone())
        }
        fn verify_and_pin_mode(
            &self,
            _ws: &WorkspaceId,
            next_mode: &WorkspaceSecurityMode,
        ) -> PortResult<()> {
            *self.0.lock() = next_mode.clone();
            Ok(())
        }
        async fn seal_outbound_bytes(&self, _ws: &WorkspaceId, p: &[u8]) -> PortResult<Vec<u8>> {
            Ok(p.to_vec())
        }
        async fn open_inbound_bytes(&self, _ws: &WorkspaceId, p: &[u8]) -> PortResult<Vec<u8>> {
            Ok(p.to_vec())
        }
    }

    impl EphHarness {
        async fn start(ws_id: &str, mode: WorkspaceSecurityMode) -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(1);
            let id = COUNTER.fetch_add(1, Ordering::Relaxed);
            let dir =
                std::env::temp_dir().join(format!("lody-eph-test-{}-{id}", std::process::id()));
            drop(std::fs::create_dir_all(&dir));

            let engine = Arc::new(Mutex::new(EphEngineState {
                health: Some(RemoteHealthState::Current),
                ..EphEngineState::default()
            }));
            let (push_tx, mut push_rx) = mpsc::unbounded_channel::<ServerMessage>();
            let (client_io, server_io) = duplex(256 * 1024);
            let eng_srv = Arc::clone(&engine);
            let server = tokio::spawn(async move {
                let (mut reader, mut writer) = tokio::io::split(server_io);
                let mut next_sub = 1_u64;
                let mut len_buf = [0u8; 4];
                loop {
                    tokio::select! {
                        biased;
                        Some(msg) = push_rx.recv() => {
                            if let Ok(frame) = encode_length_prefixed(&msg) {
                                drop(writer.write_all(&frame).await);
                            }
                        }
                        res = reader.read_exact(&mut len_buf) => {
                            if res.is_err() {
                                break;
                            }
                            let len = u32::from_be_bytes(len_buf) as usize;
                            let mut body = vec![0u8; len];
                            if reader.read_exact(&mut body).await.is_err() {
                                break;
                            }
                            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                                continue;
                            };
                            let reply = handle_eph_request(&eng_srv, &mut next_sub, env);
                            if let Ok(frame) = encode_length_prefixed(&reply) {
                                drop(writer.write_all(&frame).await);
                            }
                        }
                    }
                }
            });

            let repo_client = RepoClient::new(
                Box::new(FramedStreamTransport::new(client_io)),
                ClientOptions::default(),
            );
            let profile = ServerProfile {
                server_id: ServerId::official_cloud(),
                server_origin: "https://api.lody.ai".to_owned(),
                discovery: WellKnownDiscoveryDoc {
                    schema_version: 1,
                    instance_id: "inst-eph-tests".to_owned(),
                    control_api_url: "https://api.lody.ai/api".to_owned(),
                    auth_issuer_url: "https://api.lody.ai".to_owned(),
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
            let e2ee = Arc::new(StubE2ee(Mutex::new(mode.clone())));
            let ws = WorkspaceId(ws_id.to_owned());
            let runtime = Arc::new(LodyClientRuntime::new(
                repo_client,
                Arc::new(StubBackend(profile.clone())),
                Arc::new(StubBridge),
                e2ee,
                Arc::new(VirtualClock::new(1_760_000_000_000 + id)),
            ));
            runtime
                .start(ClientStartConfig {
                    server_profile: profile,
                    base_data_dir: dir,
                    initial_workspace_id: None,
                    read_only_offline: false,
                })
                .await
                .expect("start runtime");
            runtime
                .attach_workspace(&ws, Some(mode))
                .await
                .expect("attach workspace");
            Self {
                engine,
                push_tx,
                runtime,
                ws,
                _server: server,
            }
        }

        fn window(
            &self,
        ) -> (
            Arc<DesktopWindow>,
            Arc<TestAccess>,
            mpsc::UnboundedReceiver<DesktopEvent>,
        ) {
            let (tx, rx) = mpsc::unbounded_channel();
            let access = Arc::new(TestAccess::allowing("user-1", HashSet::new(), true));
            let win = Arc::new(DesktopWindow::with_test_access(
                Arc::clone(&self.runtime),
                Arc::new(move |ev| {
                    drop(tx.send(ev));
                }),
                Arc::clone(&access),
            ));
            (win, access, rx)
        }
    }

    fn status_vec(ns: &str, health: RemoteHealthState, paused: bool) -> Vec<RemoteStatus> {
        vec![RemoteStatus {
            namespace: ns.to_owned(),
            remote_id: DEFAULT_REMOTE_ID.to_owned(),
            health,
            paused,
            pending_outbox: 0,
            unsealed_outbox: 0,
            sealed_outbox: 0,
            blocked_rooms: Vec::new(),
            last_error: None,
            upload_failures: Vec::new(),
        }]
    }

    fn handle_eph_request(
        eng: &Arc<Mutex<EphEngineState>>,
        next_sub: &mut u64,
        env: ClientEnvelope,
    ) -> ServerMessage {
        let req_id = env.req_id;
        let data = match env.request {
            ClientRequest::EngineInfo => RpcResult::EngineInfo {
                identity: EngineIdentity {
                    protocol_version: 1,
                    version: "0.1.0-test".to_owned(),
                    build: "test".to_owned(),
                    capabilities: Vec::new(),
                },
            },
            ClientRequest::EphemeralRead { channel, .. } => {
                let entries = eng
                    .lock()
                    .entries
                    .get(&channel)
                    .cloned()
                    .unwrap_or_default();
                RpcResult::EphemeralSnapshot { entries }
            }
            ClientRequest::EphemeralSubscribe { channel, .. } => {
                let sub_id = *next_sub;
                *next_sub += 1;
                let mut st = eng.lock();
                st.eph_subs.insert(sub_id, channel.clone());
                let entries = st.entries.get(&channel).cloned().unwrap_or_default();
                RpcResult::EphemeralSubscribed { sub_id, entries }
            }
            ClientRequest::EphemeralSet {
                channel,
                key,
                value,
                ttl_ms,
                ..
            } => {
                let decoded = value.and_then(|w| crate::rooms::json_from_wire_value(w).ok());
                eng.lock().writes.push((channel, key, decoded, ttl_ms));
                RpcResult::ack(TxId::ZERO, TxId::ZERO)
            }
            ClientRequest::GetRemoteStatus { namespace, .. } => {
                let health = eng.lock().health;
                let statuses = health
                    .map(|h| status_vec(&namespace, h, false))
                    .unwrap_or_default();
                RpcResult::RemoteStatusSnapshot { statuses }
            }
            ClientRequest::SubscribeRemoteStatus { namespace, .. } => {
                let sub_id = *next_sub;
                *next_sub += 1;
                let mut st = eng.lock();
                st.status_subs.push(sub_id);
                let statuses = st
                    .health
                    .map(|h| status_vec(&namespace, h, false))
                    .unwrap_or_default();
                RpcResult::RemoteStatusSubscribed { sub_id, statuses }
            }
            ClientRequest::Unsubscribe { sub_id } => {
                let mut st = eng.lock();
                st.eph_subs.remove(&sub_id);
                st.status_subs.retain(|&id| id != sub_id);
                RpcResult::ack(TxId::ZERO, TxId::ZERO)
            }
            ClientRequest::CreateRoom { .. }
            | ClientRequest::RegisterAuthProvider { .. }
            | ClientRequest::RoomInterest { .. } => RpcResult::ack(TxId::ZERO, TxId::ZERO),
            other => {
                return ServerMessage::Err {
                    req_id,
                    error: RepoError::Unsupported(format!("unhandled test request: {other:?}")),
                };
            }
        };
        ServerMessage::Ok { req_id, data }
    }

    #[test]
    fn maps_remote_health_states_to_sync_state() {
        assert_eq!(map_remote_sync_state(&[], true), "synced");
        assert_eq!(map_remote_sync_state(&[], false), "connecting");
        for h in [
            RemoteHealthState::Current,
            RemoteHealthState::Idle,
            RemoteHealthState::CatchingUp,
            RemoteHealthState::WriteDenied,
            RemoteHealthState::ProtectionBlocked,
        ] {
            assert_eq!(
                map_remote_sync_state(&status_vec("ws", h, false), false),
                "synced"
            );
        }
        assert_eq!(
            map_remote_sync_state(&status_vec("ws", RemoteHealthState::Retrying, false), false),
            "reconnecting"
        );
        for h in [RemoteHealthState::AuthRequired, RemoteHealthState::Paused] {
            assert_eq!(
                map_remote_sync_state(&status_vec("ws", h, false), false),
                "disconnected"
            );
        }
        assert_eq!(
            map_remote_sync_state(&status_vec("ws", RemoteHealthState::Current, true), false),
            "disconnected"
        );
    }

    #[tokio::test]
    async fn observe_delivers_snapshot_deltas_sync_state_and_revocation() {
        let h = EphHarness::start("ws-eph-1", WorkspaceSecurityMode::Plaintext).await;
        let initial_val = json!({
            "kind": "desktop-foreground",
            "userId": "user-2",
            "instanceId": "inst-2",
            "updatedAt": 1
        });
        h.engine.lock().entries.insert(
            "presence".to_owned(),
            vec![EphemeralEntryWire {
                key: "desktop:user-2:inst-2".to_owned(),
                origin: EphemeralOrigin::Remote {
                    remote_id: DEFAULT_REMOTE_ID.to_owned(),
                },
                value: Some(wire_value_from_json(&initial_val).expect("wire")),
            }],
        );
        let (win, access, mut rx) = h.window();
        let initial = win
            .execute(
                "observeEphemeral",
                json!({
                    "workspaceId": h.ws.0,
                    "observationId": OBS_1,
                    "channel": "presence"
                }),
            )
            .await
            .expect("observe");
        assert_eq!(initial["syncState"], json!("synced"));
        assert_eq!(initial["entries"]["desktop:user-2:inst-2"], initial_val);

        let (eph_subs, status_subs) = {
            let st = h.engine.lock();
            let eph: Vec<u64> = st
                .eph_subs
                .iter()
                .filter(|(_, ch)| ch.as_str() == "presence")
                .map(|(id, _)| *id)
                .collect();
            let status = st.status_subs.clone();
            (eph, status)
        };
        assert!(!eph_subs.is_empty(), "expected presence subscription");
        assert!(!status_subs.is_empty(), "expected status subscription");

        let delta_val = json!({
            "kind": "desktop-foreground",
            "userId": "user-3",
            "instanceId": "inst-3",
            "updatedAt": 2
        });
        for eph_sub in eph_subs {
            drop(h.push_tx.send(ServerMessage::EphemeralPatch {
                sub_id: eph_sub,
                replace: false,
                entries: vec![EphemeralEntryWire {
                    key: "desktop:user-3:inst-3".to_owned(),
                    origin: EphemeralOrigin::Remote {
                        remote_id: DEFAULT_REMOTE_ID.to_owned(),
                    },
                    value: Some(wire_value_from_json(&delta_val).expect("wire")),
                }],
            }));
        }

        let entries_ev = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let ev = rx.recv().await.expect("event");
                if ev.channel == DesktopChannel::Ephemeral
                    && ev.payload["event"]["kind"] == "entries"
                    && ev.payload["event"]["entries"]["desktop:user-3:inst-3"] == delta_val
                {
                    break ev;
                }
            }
        })
        .await
        .expect("delta event");
        assert_eq!(entries_ev.payload["observationId"], json!(OBS_1));
        assert_eq!(
            entries_ev.payload["event"]["entries"]["desktop:user-2:inst-2"],
            initial_val
        );

        for status_sub in status_subs {
            drop(h.push_tx.send(ServerMessage::RemoteStatusPatch {
                sub_id: status_sub,
                statuses: status_vec(&h.ws.0, RemoteHealthState::Retrying, false),
            }));
        }
        let retrying_ev = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let ev = rx.recv().await.expect("event");
                if ev.channel == DesktopChannel::Ephemeral
                    && ev.payload["event"]["kind"] == "syncState"
                    && ev.payload["event"]["syncState"] == "reconnecting"
                {
                    break ev;
                }
            }
        })
        .await
        .expect("reconnecting event");
        assert_eq!(retrying_ev.payload["observationId"], json!(OBS_1));

        access.revoke_ephemeral_read();
        win.access.invalidate_workspace(&h.ws);
        let invalidated_ev = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let ev = rx.recv().await.expect("event");
                if ev.channel == DesktopChannel::Ephemeral
                    && ev.payload["event"]["kind"] == "invalidated"
                {
                    break ev;
                }
            }
        })
        .await
        .expect("invalidated event");
        assert_eq!(invalidated_ev.payload["observationId"], json!(OBS_1));
    }

    #[tokio::test]
    async fn local_workspace_reports_synced_without_remote_status() {
        let h = EphHarness::start("lw_eph_local", WorkspaceSecurityMode::Plaintext).await;
        let (win, _access, _rx) = h.window();
        let initial = win
            .execute(
                "observeEphemeral",
                json!({
                    "workspaceId": h.ws.0,
                    "observationId": OBS_1,
                    "channel": "presence"
                }),
            )
            .await
            .expect("observe local");
        assert_eq!(initial["syncState"], json!("synced"));
    }

    #[tokio::test]
    async fn encrypted_workspace_restricts_channels_and_presence_schema() {
        let genesis = "a".repeat(64);
        let h = EphHarness::start(
            "ws-eph-e2ee",
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: genesis,
            },
        )
        .await;
        let (win, _access, _rx) = h.window();

        for forbidden_channel in ["prompt-suggestions", "machine-monitor"] {
            let err = win
                .execute(
                    "observeEphemeral",
                    json!({
                        "workspaceId": h.ws.0,
                        "observationId": OBS_1,
                        "channel": forbidden_channel
                    }),
                )
                .await
                .expect_err("forbidden channel");
            assert_eq!(err.kind, PortErrorKind::Forbidden);
            assert_eq!(err.message, "e2ee_ephemeral_channel_forbidden");
        }

        // Valid minimal viewing presence passes.
        win.execute(
            "setEphemeral",
            json!({
                "workspaceId": h.ws.0,
                "channel": "presence",
                "key": "viewing:user-1:inst-1",
                "value": {
                    "kind": "session-viewing",
                    "userId": "user-1",
                    "instanceId": "inst-1",
                    "sessionId": "sess-1",
                    "since": 100,
                    "updatedAt": 101
                }
            }),
        )
        .await
        .expect("valid viewing presence");

        // Extra fields rejected in encrypted mode.
        let extra = win
            .execute(
                "setEphemeral",
                json!({
                    "workspaceId": h.ws.0,
                    "channel": "presence",
                    "key": "desktop:user-1:inst-1",
                    "value": {
                        "kind": "desktop-foreground",
                        "userId": "user-1",
                        "instanceId": "inst-1",
                        "updatedAt": 101,
                        "extra": "secret"
                    }
                }),
            )
            .await
            .expect_err("extra field rejected");
        assert_eq!(extra.kind, PortErrorKind::Forbidden);
        assert_eq!(extra.message, "e2ee_presence_extra_field_forbidden");

        // Null clear succeeds for own key.
        win.execute(
            "setEphemeral",
            json!({
                "workspaceId": h.ws.0,
                "channel": "presence",
                "key": "desktop:user-1:inst-1",
                "value": null
            }),
        )
        .await
        .expect("clear own presence");
        assert_eq!(h.engine.lock().writes.len(), 2);
    }

    #[tokio::test]
    async fn set_ephemeral_enforces_key_and_user_allowlists() {
        let h = EphHarness::start("ws-eph-allow", WorkspaceSecurityMode::Plaintext).await;
        let (win, _access, _rx) = h.window();

        let machine_err = win
            .execute(
                "setEphemeral",
                json!({
                    "workspaceId": h.ws.0,
                    "channel": "presence",
                    "key": "machine:m1",
                    "value": { "kind": "machine" }
                }),
            )
            .await
            .expect_err("machine key rejected");
        assert_eq!(machine_err.message, "ephemeral_presence_key_forbidden");

        let wrong_user = win
            .execute(
                "setEphemeral",
                json!({
                    "workspaceId": h.ws.0,
                    "channel": "presence",
                    "key": "desktop:user-2:inst-1",
                    "value": {
                        "kind": "desktop-foreground",
                        "userId": "user-2",
                        "instanceId": "inst-1",
                        "updatedAt": 1
                    }
                }),
            )
            .await
            .expect_err("wrong user rejected");
        assert_eq!(wrong_user.message, "ephemeral_presence_user_mismatch");

        let wrong_kind = win
            .execute(
                "setEphemeral",
                json!({
                    "workspaceId": h.ws.0,
                    "channel": "presence",
                    "key": "viewing:user-1:inst-1",
                    "value": {
                        "kind": "desktop-foreground",
                        "userId": "user-1",
                        "instanceId": "inst-1",
                        "updatedAt": 1
                    }
                }),
            )
            .await
            .expect_err("wrong kind rejected");
        assert_eq!(wrong_kind.message, "ephemeral_presence_kind_mismatch");

        let mon_err = win
            .execute(
                "setEphemeral",
                json!({
                    "workspaceId": h.ws.0,
                    "channel": "machine-monitor",
                    "key": "machine:m1",
                    "value": { "ok": true }
                }),
            )
            .await
            .expect_err("non-observer key rejected");
        assert_eq!(mon_err.message, "ephemeral_monitor_key_forbidden");

        win.execute(
            "setEphemeral",
            json!({
                "workspaceId": h.ws.0,
                "channel": "machine-monitor",
                "key": "observer:m1:obs1",
                "value": { "watching": true }
            }),
        )
        .await
        .expect("observer key allowed");

        let ro_err = win
            .execute(
                "setEphemeral",
                json!({
                    "workspaceId": h.ws.0,
                    "channel": "prompt-suggestions",
                    "key": "s1",
                    "value": { "text": "hi" }
                }),
            )
            .await
            .expect_err("prompt-suggestions read-only");
        assert_eq!(ro_err.message, "ephemeral_channel_read_only");
    }
}
