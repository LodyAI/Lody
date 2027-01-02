//! Desktop window ephemeral channels (`presence`, `prompt-suggestions`, `machine-monitor`)
//! served directly from the shared engine so the renderer opens no Loro Streams connections.

use super::access::WorkspaceAccessMode;
use super::{DesktopChannel, DesktopWindow, ObservationId, params, unsupported, validate_id};
use crate::rooms::{PresenceRows, wire_value_from_json};
use crate::runtime::{DEFAULT_REMOTE_ID, LodyClientRuntime};
use lody_ports::{
    PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode, is_local_workspace_id,
};
use loro_repo_client::loro_repo_types::{RemoteHealthState, RemoteStatus, RoomKey};
use loro_repo_client::{EphemeralSetOpts, Namespace, Observation, Observed};
use parking_lot::Mutex;
use percent_encoding::percent_decode_str;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::{Arc, OnceLock, Weak};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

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

// ---------------------------------------------------------------------------
// Shared per-workspace remote sync state & ephemeral observers (across windows)
// ---------------------------------------------------------------------------

type RemoteSyncRegistryKey = (usize, String);
type EphemeralRegistryKey = (usize, String, String);

fn remote_sync_registry()
-> &'static Mutex<HashMap<RemoteSyncRegistryKey, Weak<SharedWorkspaceRemoteSyncState>>> {
    static REGISTRY: OnceLock<
        Mutex<HashMap<RemoteSyncRegistryKey, Weak<SharedWorkspaceRemoteSyncState>>>,
    > = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn ephemeral_registry()
-> &'static Mutex<HashMap<EphemeralRegistryKey, Weak<SharedWorkspaceEphemeral>>> {
    static REGISTRY: OnceLock<
        Mutex<HashMap<EphemeralRegistryKey, Weak<SharedWorkspaceEphemeral>>>,
    > = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

struct SharedWorkspaceRemoteSyncState {
    _runtime: Arc<LodyClientRuntime>,
    key: RemoteSyncRegistryKey,
    cancel: CancellationToken,
    state_tx: watch::Sender<&'static str>,
}

impl Drop for SharedWorkspaceRemoteSyncState {
    fn drop(&mut self) {
        self.cancel.cancel();
        let mut reg = remote_sync_registry().lock();
        if reg
            .get(&self.key)
            .is_some_and(|weak| weak.strong_count() == 0)
        {
            reg.remove(&self.key);
        }
    }
}

impl SharedWorkspaceRemoteSyncState {
    fn subscribe(&self) -> watch::Receiver<&'static str> {
        self.state_tx.subscribe()
    }

    fn remove_from_registry(&self, weak: &Weak<Self>) {
        let mut reg = remote_sync_registry().lock();
        if reg
            .get(&self.key)
            .is_some_and(|entry| Weak::ptr_eq(entry, weak))
        {
            reg.remove(&self.key);
        }
    }
}

async fn acquire_shared_remote_sync(
    runtime: &Arc<LodyClientRuntime>,
    ws: &WorkspaceId,
    ns: &Namespace,
) -> Option<Arc<SharedWorkspaceRemoteSyncState>> {
    if is_local_workspace_id(&ws.0) {
        return None;
    }
    let key = (Arc::as_ptr(runtime) as usize, ws.0.clone());
    if let Some(existing) = remote_sync_registry()
        .lock()
        .get(&key)
        .and_then(Weak::upgrade)
    {
        return Some(existing);
    }

    let mut obs = ns
        .subscribe_remote_status(Some(DEFAULT_REMOTE_ID))
        .await
        .ok()?;
    let initial_statuses = obs.next().await?;
    let initial_state = map_remote_sync_state(&initial_statuses, false);

    let mut reg = remote_sync_registry().lock();
    if let Some(existing) = reg.get(&key).and_then(Weak::upgrade) {
        return Some(existing);
    }

    let cancel = CancellationToken::new();
    let (state_tx, _) = watch::channel(initial_state);
    let shared = Arc::new(SharedWorkspaceRemoteSyncState {
        _runtime: Arc::clone(runtime),
        key: key.clone(),
        cancel: cancel.clone(),
        state_tx,
    });
    reg.insert(key, Arc::downgrade(&shared));
    drop(reg);

    let weak = Arc::downgrade(&shared);
    lody_task_scope::spawn_named("desktop_workspace.remote_sync_observe", async move {
        cancel
            .run_until_cancelled(run_remote_sync_observation(weak, obs))
            .await;
    });
    Some(shared)
}

async fn run_remote_sync_observation(
    weak: Weak<SharedWorkspaceRemoteSyncState>,
    mut obs: Observation<Vec<RemoteStatus>>,
) {
    while let Some(statuses) = obs.next().await {
        let Some(shared) = weak.upgrade() else {
            return;
        };
        let next_state = map_remote_sync_state(&statuses, is_local_workspace_id(&shared.key.1));
        shared.state_tx.send_if_modified(|cur| {
            if *cur == next_state {
                false
            } else {
                *cur = next_state;
                true
            }
        });
    }
    if let Some(shared) = weak.upgrade() {
        shared.remove_from_registry(&weak);
    }
}

#[derive(Clone)]
enum EphemeralUpdate {
    Entries(Arc<Value>),
    Invalidated,
}

#[derive(Default)]
struct SharedEphemeralState {
    rows: PresenceRows,
    initialized: bool,
    invalidated: bool,
    failed: Option<String>,
    next_sub_id: u64,
    subscribers: HashMap<u64, watch::Sender<Option<EphemeralUpdate>>>,
}

struct SharedWorkspaceEphemeral {
    _runtime: Arc<LodyClientRuntime>,
    key: EphemeralRegistryKey,
    cancel: CancellationToken,
    state: Mutex<SharedEphemeralState>,
    ready_tx: watch::Sender<u64>,
}

struct EphemeralSubscriberGuard {
    shared: Arc<SharedWorkspaceEphemeral>,
    sub_id: u64,
}

impl Drop for EphemeralSubscriberGuard {
    fn drop(&mut self) {
        self.shared.state.lock().subscribers.remove(&self.sub_id);
    }
}

impl Drop for SharedWorkspaceEphemeral {
    fn drop(&mut self) {
        self.cancel.cancel();
        let mut reg = ephemeral_registry().lock();
        if reg
            .get(&self.key)
            .is_some_and(|weak| weak.strong_count() == 0)
        {
            reg.remove(&self.key);
        }
    }
}

type EphemeralSubscription = (
    EphemeralSubscriberGuard,
    Map<String, Value>,
    watch::Receiver<Option<EphemeralUpdate>>,
);

impl SharedWorkspaceEphemeral {
    fn notify_progress(&self) {
        self.ready_tx.send_modify(|n| *n = n.wrapping_add(1));
    }

    fn remove_from_registry(&self, weak: &Weak<Self>) {
        let mut reg = ephemeral_registry().lock();
        if reg
            .get(&self.key)
            .is_some_and(|entry| Weak::ptr_eq(entry, weak))
        {
            reg.remove(&self.key);
        }
    }

    async fn wait_ready(&self) -> PortResult<()> {
        let mut rx = self.ready_tx.subscribe();
        loop {
            {
                let st = self.state.lock();
                if st.initialized {
                    return Ok(());
                }
                if let Some(err) = &st.failed {
                    return Err(PortError::new(PortErrorKind::Unavailable, err.clone()));
                }
                if st.invalidated {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "ephemeral_invalidated",
                    ));
                }
            }
            tokio::select! {
                res = rx.changed() => {
                    if res.is_err() {
                        return Err(PortError::new(
                            PortErrorKind::Unavailable,
                            "ephemeral_closed",
                        ));
                    }
                }
                () = self.cancel.cancelled() => {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "ephemeral_closed",
                    ));
                }
            }
        }
    }

    fn subscribe(self: &Arc<Self>) -> Option<EphemeralSubscription> {
        let mut st = self.state.lock();
        if st.invalidated || st.failed.is_some() {
            return None;
        }
        let (tx, rx) = watch::channel(None);
        st.next_sub_id = st.next_sub_id.wrapping_add(1);
        let sub_id = st.next_sub_id;
        st.subscribers.insert(sub_id, tx);
        let snapshot = st.rows.snapshot_map();
        drop(st);
        Some((
            EphemeralSubscriberGuard {
                shared: Arc::clone(self),
                sub_id,
            },
            snapshot,
            rx,
        ))
    }
}

fn acquire_shared_ephemeral(
    runtime: &Arc<LodyClientRuntime>,
    ws: &WorkspaceId,
    channel: &str,
    ns: &Namespace,
) -> Arc<SharedWorkspaceEphemeral> {
    let key = (
        Arc::as_ptr(runtime) as usize,
        ws.0.clone(),
        channel.to_owned(),
    );
    let mut reg = ephemeral_registry().lock();
    if let Some(existing) = reg.get(&key).and_then(Weak::upgrade) {
        return existing;
    }

    let cancel = CancellationToken::new();
    let (ready_tx, _) = watch::channel(0_u64);
    let shared = Arc::new(SharedWorkspaceEphemeral {
        _runtime: Arc::clone(runtime),
        key: key.clone(),
        cancel: cancel.clone(),
        state: Mutex::new(SharedEphemeralState::default()),
        ready_tx,
    });
    reg.insert(key, Arc::downgrade(&shared));
    drop(reg);

    let weak = Arc::downgrade(&shared);
    let ns_owned = ns.clone();
    let channel_owned = channel.to_owned();
    lody_task_scope::spawn_named("desktop_workspace.ephemeral_observe", async move {
        cancel
            .run_until_cancelled(run_ephemeral_observation(weak, ns_owned, channel_owned))
            .await;
    });
    shared
}

async fn run_ephemeral_observation(
    weak: Weak<SharedWorkspaceEphemeral>,
    ns: Namespace,
    channel: String,
) {
    let mut obs = ns.ephemeral(RoomKey::meta(), &channel).observe();
    if let Err(err) = obs.ready().await {
        if let Some(shared) = weak.upgrade() {
            shared.state.lock().failed = Some(err.to_string());
            shared.remove_from_registry(&weak);
            shared.notify_progress();
        }
        return;
    }

    while let Some(ev) = obs.next().await {
        let Some(shared) = weak.upgrade() else {
            return;
        };
        if matches!(ev, Observed::Invalidated) {
            let mut st = shared.state.lock();
            st.invalidated = true;
            let subs = std::mem::take(&mut st.subscribers);
            drop(st);
            shared.remove_from_registry(&weak);
            for (_, tx) in subs {
                tx.send_replace(Some(EphemeralUpdate::Invalidated));
            }
            shared.notify_progress();
            return;
        }
        let is_snapshot = matches!(ev, Observed::Snapshot(_));
        let should_notify = {
            let mut st = shared.state.lock();
            if st.rows.apply_entries(ev) {
                let was_initialized = st.initialized;
                if is_snapshot {
                    st.initialized = true;
                }
                if !st.subscribers.is_empty() {
                    let payload = Arc::new(Value::Object(st.rows.snapshot_map()));
                    st.subscribers.retain(|_, tx| {
                        if tx.is_closed() {
                            false
                        } else {
                            tx.send_replace(Some(EphemeralUpdate::Entries(Arc::clone(&payload))));
                            true
                        }
                    });
                }
                is_snapshot && !was_initialized
            } else {
                false
            }
        };
        if should_notify {
            shared.notify_progress();
        }
    }

    if let Some(shared) = weak.upgrade() {
        let mut st = shared.state.lock();
        st.invalidated = true;
        let subs = std::mem::take(&mut st.subscribers);
        drop(st);
        shared.remove_from_registry(&weak);
        for (_, tx) in subs {
            tx.send_replace(Some(EphemeralUpdate::Invalidated));
        }
        shared.notify_progress();
    }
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
    let (sub_guard, initial_entries, mut eph_rx) = {
        let mut attempt = 0_u8;
        loop {
            let shared = acquire_shared_ephemeral(window.runtime(), &ws, &channel, &ns);
            shared.wait_ready().await?;
            if let Some(subscribed) = shared.subscribe() {
                break subscribed;
            }
            attempt = attempt.saturating_add(1);
            if attempt >= 2 {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "ephemeral_invalidated",
                ));
            }
        }
    };

    let (remote_sync, mut sync_rx, initial_sync_state) = if is_local {
        (None, None, "synced")
    } else if let Some(rs) = acquire_shared_remote_sync(window.runtime(), &ws, &ns).await {
        let mut rx = rs.subscribe();
        let state = *rx.borrow_and_update();
        (Some(rs), Some(rx), state)
    } else {
        let statuses = ns
            .remote_status(Some(DEFAULT_REMOTE_ID))
            .await
            .unwrap_or_default();
        (None, None, map_remote_sync_state(&statuses, false))
    };

    let window_for_task = Arc::clone(window);
    let ws_for_allowed = ws.clone();

    if cancel.is_cancelled() {
        drop(sub_guard);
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
            let _sub_guard = sub_guard;
            let _remote_sync = remote_sync;
            let mut last_sync_state = initial_sync_state;
            loop {
                tokio::select! {
                    ev = eph_rx.changed() => {
                        let update = if ev.is_ok() {
                            eph_rx.borrow_and_update().clone()
                        } else {
                            None
                        };
                        match update {
                            Some(EphemeralUpdate::Entries(entries)) => {
                                let entries_val = Arc::unwrap_or_clone(entries);
                                let mut event = Map::new();
                                event.insert(
                                    "event".to_owned(),
                                    json!({
                                        "kind": "entries",
                                        "entries": entries_val,
                                        "syncState": last_sync_state,
                                    }),
                                );
                                window_for_task.push(DesktopChannel::Ephemeral, obs_id.as_str(), event);
                            }
                            Some(EphemeralUpdate::Invalidated) | None => {
                                let mut event = Map::new();
                                event.insert("event".to_owned(), json!({ "kind": "invalidated" }));
                                window_for_task.push(DesktopChannel::Ephemeral, obs_id.as_str(), event);
                                return;
                            }
                        }
                    }
                    changed = async {
                        match sync_rx.as_mut() {
                            Some(rx) => rx.changed().await,
                            None => std::future::pending().await,
                        }
                    } => {
                        if changed.is_err() {
                            sync_rx = None;
                            continue;
                        }
                        let Some(rx) = sync_rx.as_mut() else {
                            continue;
                        };
                        let next_state = *rx.borrow_and_update();
                        if next_state != last_sync_state {
                            last_sync_state = next_state;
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
    use crate::desktop_workspace::test_support::{
        StubControlBackend, StubHostBridge, TestAccess, spawn_duplex_repo_server,
        test_server_profile,
    };
    use crate::port::{ClientStartConfig, LodyClientPort};
    use crate::runtime::LodyClientRuntime;
    use async_trait::async_trait;
    use lody_ports::VirtualClock;
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, EngineIdentity, EphemeralEntryWire, EphemeralOrigin,
        RepoError, RpcResult, ServerMessage, TxId,
    };
    use parking_lot::Mutex;
    use std::collections::{HashMap, HashSet};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::Duration;
    use tokio::sync::mpsc;
    use tokio::task::JoinHandle;

    const OBS_1: &str = "11111111-1111-4111-8111-111111111111";

    #[derive(Default)]
    struct EphEngineState {
        entries: HashMap<String, Vec<EphemeralEntryWire>>,
        writes: Vec<(String, String, Option<Value>, u64)>,
        eph_subs: HashMap<u64, String>,
        status_subs: Vec<u64>,
        health: Option<RemoteHealthState>,
        fail_eph_channel: Option<String>,
        sub_tx: Option<tokio::sync::watch::Sender<usize>>,
        unsub_tx: Option<tokio::sync::watch::Sender<usize>>,
        unsub_count: usize,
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
            let eng_srv = Arc::clone(&engine);
            let mut next_sub = 1_u64;
            let duplex_srv = spawn_duplex_repo_server(256 * 1024, move |env, out_tx| {
                let reply = handle_eph_request(&eng_srv, &mut next_sub, env);
                drop(out_tx.send(reply));
            });

            let profile = test_server_profile("inst-eph-tests", None);
            let e2ee = Arc::new(StubE2ee(Mutex::new(mode.clone())));
            let ws = WorkspaceId(ws_id.to_owned());
            let runtime = Arc::new(LodyClientRuntime::new(
                duplex_srv.repo_client,
                Arc::new(StubControlBackend::new(profile.clone(), "user-1")),
                Arc::new(StubHostBridge),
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
                push_tx: duplex_srv.push_tx,
                runtime,
                ws,
                _server: duplex_srv.server_task,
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
                let mut st = eng.lock();
                if st.fail_eph_channel.as_deref() == Some(channel.as_str()) {
                    return ServerMessage::Err {
                        req_id,
                        error: RepoError::Unsupported("ephemeral revoked".to_owned()),
                    };
                }
                let sub_id = *next_sub;
                *next_sub += 1;
                st.eph_subs.insert(sub_id, channel.clone());
                let sub_count = st.eph_subs.len();
                if let Some(tx) = &st.sub_tx {
                    tx.send_replace(sub_count);
                }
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
                let removed_eph = st.eph_subs.remove(&sub_id).is_some();
                let prev_status_len = st.status_subs.len();
                st.status_subs.retain(|&id| id != sub_id);
                if removed_eph || st.status_subs.len() < prev_status_len {
                    st.unsub_count += 1;
                    let count = st.unsub_count;
                    if let Some(tx) = &st.unsub_tx {
                        tx.send_replace(count);
                    }
                }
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

    async fn wait_for_catalog_eph_subs(h: &EphHarness) -> (HashSet<u64>, HashSet<u64>) {
        let (sub_tx, mut sub_rx) = tokio::sync::watch::channel(h.engine.lock().eph_subs.len());
        h.engine.lock().sub_tx = Some(sub_tx);
        tokio::time::timeout(Duration::from_secs(2), async {
            drop(sub_rx.wait_for(|&count| count >= 2).await);
        })
        .await
        .expect("catalog_sync initial ephemeral subscriptions");
        let st = h.engine.lock();
        (
            st.eph_subs.keys().copied().collect(),
            st.status_subs.iter().copied().collect(),
        )
    }

    #[tokio::test]
    async fn two_windows_share_ephemeral_observer_and_drop_on_last_close() {
        let h = EphHarness::start("ws-eph-share", WorkspaceSecurityMode::Plaintext).await;
        let (unsub_tx, mut unsub_rx) = tokio::sync::watch::channel(0_usize);
        h.engine.lock().unsub_tx = Some(unsub_tx);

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

        let (base_eph, base_status) = wait_for_catalog_eph_subs(&h).await;
        let (win1, _acc1, mut rx1) = h.window();
        let (win2, _acc2, mut rx2) = h.window();

        let init1 = win1
            .execute(
                "observeEphemeral",
                json!({
                    "workspaceId": h.ws.0,
                    "observationId": OBS_1,
                    "channel": "presence"
                }),
            )
            .await
            .expect("win1 observe");
        let init2 = win2
            .execute(
                "observeEphemeral",
                json!({
                    "workspaceId": h.ws.0,
                    "observationId": "22222222-2222-4222-8222-222222222222",
                    "channel": "presence"
                }),
            )
            .await
            .expect("win2 observe");
        assert_eq!(init1["entries"]["desktop:user-2:inst-2"], initial_val);
        assert_eq!(init2["entries"]["desktop:user-2:inst-2"], initial_val);

        let sub_id = {
            let st = h.engine.lock();
            let added_eph: Vec<u64> = st
                .eph_subs
                .keys()
                .copied()
                .filter(|id| !base_eph.contains(id))
                .collect();
            let added_status: Vec<u64> = st
                .status_subs
                .iter()
                .copied()
                .filter(|id| !base_status.contains(id))
                .collect();
            assert_eq!(
                added_eph.len(),
                1,
                "two windows must share one ephemeral subscription"
            );
            assert_eq!(
                added_status.len(),
                1,
                "two windows must share one remote_status subscription"
            );
            added_eph[0]
        };

        let delta1 = json!({
            "kind": "desktop-foreground",
            "userId": "user-3",
            "instanceId": "inst-3",
            "updatedAt": 2
        });
        drop(h.push_tx.send(ServerMessage::EphemeralPatch {
            sub_id,
            replace: false,
            entries: vec![EphemeralEntryWire {
                key: "desktop:user-3:inst-3".to_owned(),
                origin: EphemeralOrigin::Remote {
                    remote_id: DEFAULT_REMOTE_ID.to_owned(),
                },
                value: Some(wire_value_from_json(&delta1).expect("wire")),
            }],
        }));

        for rx in [&mut rx1, &mut rx2] {
            tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    let ev = rx.recv().await.expect("event");
                    if ev.channel == DesktopChannel::Ephemeral
                        && ev.payload["event"]["kind"] == "entries"
                        && ev.payload["event"]["entries"]["desktop:user-3:inst-3"] == delta1
                    {
                        break;
                    }
                }
            })
            .await
            .expect("both windows receive delta1");
        }

        // Closing Window 1 keeps shared observer alive for Window 2.
        win1.close();
        let delta2 = json!({
            "kind": "desktop-foreground",
            "userId": "user-4",
            "instanceId": "inst-4",
            "updatedAt": 3
        });
        drop(h.push_tx.send(ServerMessage::EphemeralPatch {
            sub_id,
            replace: false,
            entries: vec![EphemeralEntryWire {
                key: "desktop:user-4:inst-4".to_owned(),
                origin: EphemeralOrigin::Remote {
                    remote_id: DEFAULT_REMOTE_ID.to_owned(),
                },
                value: Some(wire_value_from_json(&delta2).expect("wire")),
            }],
        }));
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let ev = rx2.recv().await.expect("event");
                if ev.channel == DesktopChannel::Ephemeral
                    && ev.payload["event"]["kind"] == "entries"
                    && ev.payload["event"]["entries"]["desktop:user-4:inst-4"] == delta2
                {
                    break;
                }
            }
        })
        .await
        .expect("win2 still receives delta2 after win1 closes");
        assert_eq!(
            h.engine
                .lock()
                .eph_subs
                .keys()
                .filter(|id| !base_eph.contains(id))
                .count(),
            1
        );

        // Closing Window 2 drops both shared observers and clears registry slots.
        win2.close();
        tokio::time::timeout(Duration::from_secs(2), async {
            drop(unsub_rx.wait_for(|&count| count >= 2).await);
        })
        .await
        .expect("engine unsubscribes both ephemeral and remote status on last close");
        let st = h.engine.lock();
        assert_eq!(
            st.eph_subs
                .keys()
                .filter(|id| !base_eph.contains(id))
                .count(),
            0
        );
        assert_eq!(
            st.status_subs
                .iter()
                .filter(|id| !base_status.contains(id))
                .count(),
            0
        );
        drop(st);
        let rt_ptr = Arc::as_ptr(&h.runtime) as usize;
        assert!(
            ephemeral_registry()
                .lock()
                .get(&(rt_ptr, h.ws.0.clone(), "presence".to_owned()))
                .and_then(Weak::upgrade)
                .is_none()
        );
        assert!(
            remote_sync_registry()
                .lock()
                .get(&(rt_ptr, h.ws.0.clone()))
                .and_then(Weak::upgrade)
                .is_none()
        );
    }

    #[tokio::test]
    async fn three_channels_across_two_windows_share_one_remote_status_subscription() {
        let h = EphHarness::start("ws-eph-3ch", WorkspaceSecurityMode::Plaintext).await;
        let (base_eph, base_status) = wait_for_catalog_eph_subs(&h).await;
        let (win1, _acc1, mut rx1) = h.window();
        let (win2, _acc2, mut rx2) = h.window();

        let obs_ids = [
            ("presence", "11111111-1111-4111-8111-111111111111"),
            ("prompt-suggestions", "22222222-2222-4222-8222-222222222222"),
            ("machine-monitor", "33333333-3333-4333-8333-333333333333"),
        ];
        let obs_ids2 = [
            ("presence", "44444444-4444-4444-8444-444444444444"),
            ("prompt-suggestions", "55555555-5555-4555-8555-555555555555"),
            ("machine-monitor", "66666666-6666-4666-8666-666666666666"),
        ];
        for (ch, oid) in obs_ids {
            drop(
                win1.execute(
                    "observeEphemeral",
                    json!({ "workspaceId": h.ws.0, "observationId": oid, "channel": ch }),
                )
                .await
                .expect("win1 observe"),
            );
        }
        for (ch, oid) in obs_ids2 {
            drop(
                win2.execute(
                    "observeEphemeral",
                    json!({ "workspaceId": h.ws.0, "observationId": oid, "channel": ch }),
                )
                .await
                .expect("win2 observe"),
            );
        }

        let status_sub = {
            let st = h.engine.lock();
            let added_eph_count = st
                .eph_subs
                .keys()
                .filter(|id| !base_eph.contains(id))
                .count();
            let added_status: Vec<u64> = st
                .status_subs
                .iter()
                .copied()
                .filter(|id| !base_status.contains(id))
                .collect();
            assert_eq!(added_eph_count, 3, "one ephemeral sub per channel");
            assert_eq!(
                added_status.len(),
                1,
                "single remote_status sub shared across all 3 channels and both windows"
            );
            added_status[0]
        };

        drop(h.push_tx.send(ServerMessage::RemoteStatusPatch {
            sub_id: status_sub,
            statuses: status_vec(&h.ws.0, RemoteHealthState::Retrying, false),
        }));

        for (rx, expected) in [(&mut rx1, obs_ids), (&mut rx2, obs_ids2)] {
            let mut seen = HashSet::new();
            tokio::time::timeout(Duration::from_secs(2), async {
                while seen.len() < 3 {
                    let ev = rx.recv().await.expect("event");
                    if ev.channel == DesktopChannel::Ephemeral
                        && ev.payload["event"]["kind"] == "syncState"
                        && ev.payload["event"]["syncState"] == "reconnecting"
                        && let Some(oid) = ev.payload["observationId"].as_str()
                    {
                        seen.insert(oid.to_owned());
                    }
                }
            })
            .await
            .expect("all 3 channels receive reconnecting");
            for (_, oid) in expected {
                assert!(seen.contains(oid));
            }
        }
    }

    #[tokio::test]
    async fn invalidated_shared_ephemeral_cleans_registry_and_resubscribes() {
        let h = EphHarness::start("ws-eph-inv", WorkspaceSecurityMode::Plaintext).await;
        let (base_eph, _base_status) = wait_for_catalog_eph_subs(&h).await;
        let (win1, _acc1, mut rx1) = h.window();
        let (win2, _acc2, _rx2) = h.window();

        drop(
            win1.execute(
                "observeEphemeral",
                json!({
                    "workspaceId": h.ws.0,
                    "observationId": OBS_1,
                    "channel": "presence"
                }),
            )
            .await
            .expect("win1 observe"),
        );
        let first_sub = *h
            .engine
            .lock()
            .eph_subs
            .keys()
            .find(|id| !base_eph.contains(id))
            .unwrap();

        // Fail resubscribe on the gap triggered by SubError so loro-repo-client emits Observed::Invalidated.
        h.engine.lock().fail_eph_channel = Some("presence".to_owned());
        drop(h.push_tx.send(ServerMessage::SubError {
            sub_id: first_sub,
            tx_id: TxId::ZERO,
            room_tx_id: TxId::ZERO,
            error: RepoError::Storage("ephemeral reset".to_owned()),
        }));
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let ev = rx1.recv().await.expect("event");
                if ev.channel == DesktopChannel::Ephemeral
                    && ev.payload["event"]["kind"] == "invalidated"
                {
                    break;
                }
            }
        })
        .await
        .expect("win1 receives invalidated");

        let rt_ptr = Arc::as_ptr(&h.runtime) as usize;
        assert!(
            ephemeral_registry()
                .lock()
                .get(&(rt_ptr, h.ws.0.clone(), "presence".to_owned()))
                .and_then(Weak::upgrade)
                .is_none(),
            "invalidated shared ephemeral must remove its registry slot"
        );

        h.engine.lock().fail_eph_channel = None;
        drop(
            win2.execute(
                "observeEphemeral",
                json!({
                    "workspaceId": h.ws.0,
                    "observationId": "22222222-2222-4222-8222-222222222222",
                    "channel": "presence"
                }),
            )
            .await
            .expect("win2 resubscribes cleanly"),
        );
        let second_sub = *h
            .engine
            .lock()
            .eph_subs
            .keys()
            .find(|id| !base_eph.contains(id) && **id != first_sub)
            .unwrap();
        assert_ne!(
            first_sub, second_sub,
            "subsequent observer must spawn fresh sub"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn ephemeral_watch_coalesces_snapshots_and_preserves_invalidation() {
        let (tx, mut rx) = watch::channel::<Option<EphemeralUpdate>>(None);
        tx.send_replace(Some(EphemeralUpdate::Entries(Arc::new(json!({ "v": 1 })))));
        tx.send_replace(Some(EphemeralUpdate::Entries(Arc::new(json!({ "v": 2 })))));
        assert!(rx.changed().await.is_ok());
        let first = rx.borrow_and_update().clone();
        assert!(matches!(
            first,
            Some(EphemeralUpdate::Entries(ref val)) if **val == json!({ "v": 2 })
        ));
        tx.send_replace(Some(EphemeralUpdate::Invalidated));
        drop(tx);
        assert!(rx.changed().await.is_ok());
        assert!(matches!(
            rx.borrow_and_update().as_ref(),
            Some(EphemeralUpdate::Invalidated)
        ));
    }
}
