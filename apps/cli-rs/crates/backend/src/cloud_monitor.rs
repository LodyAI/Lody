use crate::loro_streams::{StreamsHttpClient, machine_monitor_stream_url};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_ports::{
    ClockPort, ErrorDisposition, LODY_MACHINE_MONITOR_STATE_TTL_MS, MachineMonitorObserverState,
    MachineMonitorSampler, MonitorLeaseEffect, MonitorLeaseMachine,
    get_machine_monitor_snapshot_key, platform_machine_monitor_sample_ms,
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

fn decode_observers(store: &EphemeralStore) -> Vec<MachineMonitorObserverState> {
    store
        .get_all_states()
        .values()
        .filter_map(|val| {
            serde_json::from_value::<MachineMonitorObserverState>(loro_to_json(val)).ok()
        })
        .collect()
}

struct WorkspaceMonitorState {
    store: EphemeralStore,
    lease: MonitorLeaseMachine,
    force_notify: Arc<Notify>,
}

impl WorkspaceMonitorState {
    fn new(machine_id: &str, sample_interval_ms: u64) -> Self {
        Self {
            store: EphemeralStore::new(LODY_MACHINE_MONITOR_STATE_TTL_MS),
            lease: MonitorLeaseMachine::new(machine_id, sample_interval_ms),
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
        let now = self.clock.now_epoch_ms();
        let sample_interval_ms = platform_machine_monitor_sample_ms();
        let (should_spawn, force_notify) = {
            let mut map = self.states.lock();
            let state = map.entry(workspace_id.to_string()).or_insert_with(|| {
                WorkspaceMonitorState::new(&self.machine_id, sample_interval_ms)
            });
            if state.store.apply(bytes).is_err() {
                return;
            }
            let observers = decode_observers(&state.store);
            let effects = state.lease.on_observers_updated(&observers, now);
            let start = effects.contains(&MonitorLeaseEffect::StartSampling);
            let sample_now = effects.contains(&MonitorLeaseEffect::SampleNow);
            if !start && sample_now {
                state.force_notify.notify_one();
            }
            (start, Arc::clone(&state.force_notify))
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

    fn tick_lease(&self, workspace_id: &str) -> Vec<MonitorLeaseEffect> {
        let now = self.clock.now_epoch_ms();
        let mut map = self.states.lock();
        let Some(state) = map.get_mut(workspace_id) else {
            return vec![MonitorLeaseEffect::StopSampling];
        };
        state.lease.on_tick(now)
    }

    fn mark_stopped(&self, workspace_id: &str) {
        let mut map = self.states.lock();
        if let Some(state) = map.get_mut(workspace_id) {
            state.lease.mark_stopped();
        }
    }

    fn encode_snapshot(&self, workspace_id: &str, key: &str, val: &Value) -> Option<Vec<u8>> {
        let sample_interval_ms = platform_machine_monitor_sample_ms();
        let mut map = self.states.lock();
        let state = map
            .entry(workspace_id.to_string())
            .or_insert_with(|| WorkspaceMonitorState::new(&self.machine_id, sample_interval_ms));
        state.store.set(key, json_to_loro_value(val));
        let encoded = state.store.encode_all();
        (!encoded.is_empty()).then_some(encoded)
    }

    async fn sample_and_post(
        &self,
        sampler: &Arc<dyn MachineMonitorSampler>,
        workspace_id: &str,
        post_url: &str,
        token: &str,
    ) {
        let s = Arc::clone(sampler);
        if let Ok(Ok(snapshot)) = tokio::task::spawn_blocking(move || s.sample()).await
            && let Ok(val) = serde_json::to_value(&snapshot)
        {
            let key = get_machine_monitor_snapshot_key(&snapshot.machine_id, &snapshot.instance_id);
            if let Some(bytes) = self.encode_snapshot(workspace_id, &key, &val)
                && self
                    .streams
                    .post_raw(post_url, token, bytes)
                    .await
                    .warn_on_err("cloud_monitor.post_snapshot")
                    .is_some()
            {
                lody_telemetry::emit_parity_event(
                    &lody_telemetry::ParityTraceEvent::MonitorSnapshotPublished {
                        workspace_id: workspace_id.to_string(),
                        machine_id: self.machine_id.clone(),
                        source: "cloud".to_string(),
                    },
                );
            }
        }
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
        self.sample_and_post(&sampler, &workspace_id, &post_url, &token)
            .await;
        loop {
            tokio::select! {
                _ = self.shutdown.notified() => {
                    self.mark_stopped(&workspace_id);
                    return;
                }
                _ = force_notify.notified() => {
                    self.sample_and_post(&sampler, &workspace_id, &post_url, &token)
                        .await;
                }
                _ = tokio::time::sleep(Duration::from_millis(MONITOR_LEASE_RECHECK_MS)) => {
                    let effects = self.tick_lease(&workspace_id);
                    if effects.contains(&MonitorLeaseEffect::StopSampling) {
                        return;
                    }
                    if effects.contains(&MonitorLeaseEffect::SampleNow) {
                        self.sample_and_post(&sampler, &workspace_id, &post_url, &token)
                            .await;
                    }
                }
            }
        }
    }
}
