use crate::loro_streams::{StreamsHttpClient, machine_monitor_stream_url};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_ports::{
    ClockPort, ErrorDisposition, LODY_MACHINE_MONITOR_STATE_TTL_MS, MachineMonitorObserverState,
    MachineMonitorSampler, get_machine_monitor_snapshot_key, platform_machine_monitor_sample_ms,
};
use lody_telemetry::{ResultObserveExt as _, monitor_span};
use loro::LoroValue;
use loro::awareness::EphemeralStore;
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Notify;

const SSE_RECONNECT_DELAY: Duration = Duration::from_millis(500);
const MONITOR_LEASE_RECHECK_MS: u64 = 1_000;

fn json_to_loro_value(val: &Value) -> LoroValue {
    match val {
        Value::Null => LoroValue::Null,
        Value::Bool(b) => LoroValue::Bool(*b),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                LoroValue::I64(i)
            } else if let Some(u) = n.as_u64() {
                if let Ok(i) = i64::try_from(u) {
                    LoroValue::I64(i)
                } else {
                    LoroValue::Double(u as f64)
                }
            } else {
                LoroValue::Double(n.as_f64().unwrap_or(0.0))
            }
        }
        Value::String(s) => LoroValue::String(s.clone().into()),
        Value::Array(arr) => LoroValue::List(arr.iter().map(json_to_loro_value).collect()),
        Value::Object(obj) => {
            let mut map = HashMap::with_capacity(obj.len());
            for (k, v) in obj {
                map.insert(k.clone(), json_to_loro_value(v));
            }
            LoroValue::Map(map.into())
        }
    }
}

fn loro_to_json(val: &LoroValue) -> Value {
    match val {
        LoroValue::Null => Value::Null,
        LoroValue::Bool(b) => Value::Bool(*b),
        LoroValue::I64(i) => serde_json::json!(i),
        LoroValue::Double(f) => serde_json::json!(f),
        LoroValue::String(s) => Value::String(s.to_string()),
        LoroValue::Binary(b) => Value::String(STANDARD.encode(b.as_slice())),
        LoroValue::List(arr) => Value::Array(arr.iter().map(loro_to_json).collect()),
        LoroValue::Map(map) => {
            let mut obj = serde_json::Map::new();
            for (k, v) in map.iter() {
                obj.insert(k.clone(), loro_to_json(v));
            }
            Value::Object(obj)
        }
        LoroValue::Container(_) => Value::Null,
    }
}

fn resolve_active_observers(
    store: &EphemeralStore,
    machine_id: &str,
    now_ms: u64,
    last_force: u64,
) -> (bool, u64) {
    let mut has_observer = false;
    let mut newest_force = last_force;
    for val in store.get_all_states().values() {
        let json_val = loro_to_json(val);
        let Ok(obs) = serde_json::from_value::<MachineMonitorObserverState>(json_val) else {
            continue;
        };
        if obs.kind != "observer" || obs.protocol_version != 1 || obs.machine_id != machine_id {
            continue;
        }
        if obs.expires_at_ms <= now_ms {
            continue;
        }
        has_observer = true;
        if let Some(force_at) = obs.force_sample_at_ms {
            newest_force = newest_force.max(force_at);
        }
    }
    (has_observer, newest_force)
}

struct WorkspaceMonitorState {
    store: EphemeralStore,
    last_force_sample_at_ms: u64,
    sampler_running: bool,
    force_notify: Arc<Notify>,
}

impl WorkspaceMonitorState {
    fn new() -> Self {
        Self {
            store: EphemeralStore::new(LODY_MACHINE_MONITOR_STATE_TTL_MS),
            last_force_sample_at_ms: 0,
            sampler_running: false,
            force_notify: Arc::new(Notify::new()),
        }
    }
}

pub(crate) struct CloudMachineMonitor {
    machine_id: String,
    sampler: Option<Arc<dyn MachineMonitorSampler>>,
    clock: Arc<dyn ClockPort>,
    streams: StreamsHttpClient,
    shutdown: Arc<Notify>,
    states: Mutex<BTreeMap<String, WorkspaceMonitorState>>,
}

impl CloudMachineMonitor {
    pub(crate) fn new(
        machine_id: String,
        sampler: Option<Arc<dyn MachineMonitorSampler>>,
        clock: Arc<dyn ClockPort>,
        streams: StreamsHttpClient,
        shutdown: Arc<Notify>,
    ) -> Arc<Self> {
        Arc::new(Self {
            machine_id,
            sampler,
            clock,
            streams,
            shutdown,
            states: Mutex::new(BTreeMap::new()),
        })
    }

    pub(crate) fn spawn_workspace_sse(
        self: &Arc<Self>,
        workspace_id: String,
        token: String,
        gateway: String,
    ) {
        let monitor = Arc::clone(self);
        tokio::spawn(async move {
            let sse_url = format!(
                "{}&live=sse",
                machine_monitor_stream_url(&gateway, &workspace_id)
            );
            loop {
                let m = Arc::clone(&monitor);
                let ws = workspace_id.clone();
                let tok = token.clone();
                let gw = gateway.clone();
                let delay = match monitor
                    .streams
                    .open_sse_once(&sse_url, &token, &monitor.shutdown, move |ev| {
                        let m = Arc::clone(&m);
                        let ws = ws.clone();
                        let tok = tok.clone();
                        let gw = gw.clone();
                        async move {
                            if (ev.event_type == "bootstrap" || ev.event_type == "data")
                                && let Some(bytes) = ev.decode_base64()
                                && !bytes.is_empty()
                            {
                                m.handle_incoming_bytes(&ws, &bytes, &tok, &gw);
                            }
                        }
                    })
                    .await
                {
                    Ok(()) => SSE_RECONNECT_DELAY,
                    Err(err) if err.disposition.is_auth_revoked() => {
                        lody_telemetry::tracing::warn!(
                            workspace_id = %workspace_id,
                            error_code = err.code.as_str(),
                            error = %err,
                            "cloud monitor sse auth revoked; stopping loop"
                        );
                        return;
                    }
                    Err(err) => {
                        lody_telemetry::tracing::debug!(
                            op = "cloud_monitor.sse_stream",
                            error_code = err.code.as_str(),
                            error = %err,
                            "cloud monitor sse ended"
                        );
                        match err.disposition {
                            ErrorDisposition::Retryable {
                                retry_after_ms: Some(ms),
                            } => Duration::from_millis(ms.max(100)),
                            _ => SSE_RECONNECT_DELAY,
                        }
                    }
                };
                tokio::select! {
                    _ = monitor.shutdown.notified() => return,
                    _ = tokio::time::sleep(delay) => {}
                }
            }
        });
    }

    fn handle_incoming_bytes(
        self: &Arc<Self>,
        workspace_id: &str,
        bytes: &[u8],
        token: &str,
        gateway: &str,
    ) {
        if bytes.is_empty() || self.sampler.is_none() {
            return;
        }
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let (should_spawn, force_notify) = {
            let mut map = self.states.lock();
            let state = map
                .entry(workspace_id.to_string())
                .or_insert_with(WorkspaceMonitorState::new);
            if state.store.apply(bytes).is_err() {
                return;
            }
            let (has_observer, newest_force) = resolve_active_observers(
                &state.store,
                &self.machine_id,
                now_ms,
                state.last_force_sample_at_ms,
            );
            if !has_observer {
                return;
            }
            let force_triggered = newest_force > state.last_force_sample_at_ms;
            if force_triggered {
                state.last_force_sample_at_ms = newest_force;
            }
            if !state.sampler_running {
                state.sampler_running = true;
                (true, Arc::clone(&state.force_notify))
            } else {
                if force_triggered {
                    state.force_notify.notify_one();
                }
                (false, Arc::clone(&state.force_notify))
            }
        };
        if should_spawn {
            let monitor = Arc::clone(self);
            let ws_owned = workspace_id.to_string();
            let tok_owned = token.to_string();
            let gw_owned = gateway.to_string();
            tokio::spawn(async move {
                monitor
                    .run_sampling_loop(ws_owned, tok_owned, gw_owned, force_notify)
                    .await;
            });
        }
    }

    fn has_active_observer(&self, workspace_id: &str) -> bool {
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let map = self.states.lock();
        let Some(state) = map.get(workspace_id) else {
            return false;
        };
        let (has_obs, _) = resolve_active_observers(
            &state.store,
            &self.machine_id,
            now_ms,
            state.last_force_sample_at_ms,
        );
        has_obs
    }

    fn mark_stopped(&self, workspace_id: &str) {
        let mut map = self.states.lock();
        if let Some(state) = map.get_mut(workspace_id) {
            state.sampler_running = false;
        }
    }

    fn encode_snapshot(&self, workspace_id: &str, key: &str, val: &Value) -> Option<Vec<u8>> {
        let mut map = self.states.lock();
        let state = map
            .entry(workspace_id.to_string())
            .or_insert_with(WorkspaceMonitorState::new);
        state.store.set(key, json_to_loro_value(val));
        let encoded = state.store.encode_all();
        (!encoded.is_empty()).then_some(encoded)
    }

    async fn run_sampling_loop(
        self: Arc<Self>,
        workspace_id: String,
        token: String,
        gateway: String,
        force_notify: Arc<Notify>,
    ) {
        let Some(sampler) = self.sampler.clone() else {
            self.mark_stopped(&workspace_id);
            return;
        };
        let span = monitor_span("cloud_sampling_loop", &self.machine_id);
        span.in_scope(|| {
            lody_telemetry::tracing::debug!(workspace_id = %workspace_id, "starting cloud monitor sampling loop");
        });
        let post_url = machine_monitor_stream_url(&gateway, &workspace_id);
        let sample_interval_ms = platform_machine_monitor_sample_ms();
        loop {
            if !self.has_active_observer(&workspace_id) {
                self.mark_stopped(&workspace_id);
                return;
            }
            let s = Arc::clone(&sampler);
            if let Ok(Ok(snapshot)) = tokio::task::spawn_blocking(move || s.sample()).await
                && let Ok(val) = serde_json::to_value(&snapshot)
            {
                let key =
                    get_machine_monitor_snapshot_key(&snapshot.machine_id, &snapshot.instance_id);
                if let Some(bytes) = self.encode_snapshot(&workspace_id, &key, &val)
                    && self
                        .streams
                        .post_raw(&post_url, &token, bytes)
                        .await
                        .warn_on_err("cloud_monitor.post_snapshot")
                        .is_some()
                {
                    lody_telemetry::emit_parity_event(
                        &lody_telemetry::ParityTraceEvent::MonitorSnapshotPublished {
                            workspace_id: workspace_id.clone(),
                            machine_id: self.machine_id.clone(),
                            source: "cloud".to_string(),
                        },
                    );
                }
            }
            let deadline = self.clock.now_monotonic_ms().add_ms(sample_interval_ms);
            loop {
                let remaining_ms = deadline.elapsed_since(self.clock.now_monotonic_ms());
                if remaining_ms == 0 {
                    break;
                }
                let step = Duration::from_millis(remaining_ms.min(MONITOR_LEASE_RECHECK_MS));
                tokio::select! {
                    _ = self.shutdown.notified() => {
                        self.mark_stopped(&workspace_id);
                        return;
                    }
                    _ = force_notify.notified() => {
                        break;
                    }
                    _ = tokio::time::sleep(step) => {
                        if !self.has_active_observer(&workspace_id) {
                            self.mark_stopped(&workspace_id);
                            return;
                        }
                    }
                }
            }
        }
    }
}
