use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_app::{
    ClockPort, LODY_MACHINE_MONITOR_STATE_TTL_MS, MachineMonitorObserverState,
    MachineMonitorSampler, MonitorLeaseEffect, MonitorLeaseMachine,
    get_machine_monitor_snapshot_key, platform_machine_monitor_sample_ms,
};
use loro::LoroValue;
use loro::awareness::EphemeralStore;
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Notify, watch};

const LEASE_RECHECK_INTERVAL_MS: u64 = 1_000;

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
    force_tx: watch::Sender<u64>,
}

impl WorkspaceMonitorState {
    fn new(machine_id: &str, sample_interval_ms: u64) -> Self {
        let (force_tx, _) = watch::channel(0u64);
        Self {
            store: EphemeralStore::new(LODY_MACHINE_MONITOR_STATE_TTL_MS),
            lease: MonitorLeaseMachine::new(machine_id, sample_interval_ms),
            force_tx,
        }
    }
}

pub type MachineMonitorBroadcastFn = Arc<dyn Fn(&str, &str) + Send + Sync>;

pub struct MachineMonitorPlane {
    machine_id: String,
    sampler: Arc<dyn MachineMonitorSampler>,
    clock: Arc<dyn ClockPort>,
    shutdown: Arc<Notify>,
    broadcast: MachineMonitorBroadcastFn,
    workspaces: Mutex<BTreeMap<String, WorkspaceMonitorState>>,
}

impl MachineMonitorPlane {
    pub fn new(
        machine_id: String,
        sampler: Arc<dyn MachineMonitorSampler>,
        clock: Arc<dyn ClockPort>,
        shutdown: Arc<Notify>,
        broadcast: MachineMonitorBroadcastFn,
    ) -> Arc<Self> {
        Arc::new(Self {
            machine_id,
            sampler,
            clock,
            shutdown,
            broadcast,
            workspaces: Mutex::new(BTreeMap::new()),
        })
    }

    pub fn handle_incoming(self: &Arc<Self>, workspace_id: &str, data_base64: &str) {
        let Ok(bytes) = STANDARD.decode(data_base64) else {
            return;
        };
        let now = self.clock.now_epoch_ms();
        let sample_interval_ms = platform_machine_monitor_sample_ms();
        let (should_spawn, force_rx) = {
            let mut map = self.workspaces.lock();
            let state = map.entry(workspace_id.to_string()).or_insert_with(|| {
                WorkspaceMonitorState::new(&self.machine_id, sample_interval_ms)
            });
            if state.store.apply(&bytes).is_err() {
                return;
            }
            let observers = decode_observers(&state.store);
            let effects = state.lease.on_observers_updated(&observers, now);
            let start = effects.contains(&MonitorLeaseEffect::StartSampling);
            let sample_now = effects.contains(&MonitorLeaseEffect::SampleNow);
            if !start && sample_now {
                let next = state.force_tx.borrow().wrapping_add(1);
                if let Err(err) = state.force_tx.send(next) {
                    lody_telemetry::tracing::debug!(error = %err, "machine_monitor.force_send");
                }
            }
            (start, state.force_tx.subscribe())
        };

        if should_spawn {
            let plane = Arc::clone(self);
            let ws_id = workspace_id.to_string();
            lody_task_scope::spawn_named("entry.machine_monitor_sampler", async move {
                plane.run_workspace_sampling_loop(ws_id, force_rx).await;
            });
        }
    }

    fn tick_lease(&self, workspace_id: &str) -> Vec<MonitorLeaseEffect> {
        let now = self.clock.now_epoch_ms();
        let mut map = self.workspaces.lock();
        let Some(state) = map.get_mut(workspace_id) else {
            return vec![MonitorLeaseEffect::StopSampling];
        };
        state.lease.on_tick(now)
    }

    fn mark_sampler_stopped(&self, workspace_id: &str) {
        let mut map = self.workspaces.lock();
        if let Some(state) = map.get_mut(workspace_id) {
            state.lease.mark_stopped();
        }
    }

    fn store_snapshot_and_encode(
        &self,
        workspace_id: &str,
        key: &str,
        snapshot_val: &Value,
    ) -> Option<String> {
        let sample_interval_ms = platform_machine_monitor_sample_ms();
        let mut map = self.workspaces.lock();
        let state = map
            .entry(workspace_id.to_string())
            .or_insert_with(|| WorkspaceMonitorState::new(&self.machine_id, sample_interval_ms));
        state.store.set(key, json_to_loro_value(snapshot_val));
        let encoded = state.store.encode_all();
        (!encoded.is_empty()).then(|| STANDARD.encode(encoded))
    }

    async fn sample_and_publish(&self, workspace_id: &str) {
        let (sampler, ws) = (Arc::clone(&self.sampler), workspace_id.to_string());
        if let Ok(Ok(snapshot)) = tokio::task::spawn_blocking(move || sampler.sample(&ws)).await
            && let Ok(val) = serde_json::to_value(&snapshot)
        {
            let key = get_machine_monitor_snapshot_key(&snapshot.machine_id, &snapshot.instance_id);
            if let Some(data_b64) = self.store_snapshot_and_encode(workspace_id, &key, &val) {
                (self.broadcast)(workspace_id, &data_b64);
                lody_telemetry::emit_parity_event(
                    &lody_telemetry::ParityTraceEvent::MonitorSnapshotPublished {
                        workspace_id: workspace_id.to_string(),
                        machine_id: self.machine_id.clone(),
                        source: "local".to_string(),
                    },
                );
            }
        }
    }

    async fn run_workspace_sampling_loop(
        self: Arc<Self>,
        workspace_id: String,
        mut force_rx: watch::Receiver<u64>,
    ) {
        struct SamplerStopGuard {
            plane: Arc<MachineMonitorPlane>,
            workspace_id: String,
        }
        impl Drop for SamplerStopGuard {
            fn drop(&mut self) {
                self.plane.mark_sampler_stopped(&self.workspace_id);
            }
        }
        let _stop_guard = SamplerStopGuard {
            plane: Arc::clone(&self),
            workspace_id: workspace_id.clone(),
        };
        let span = lody_telemetry::monitor_span("local_sampling_loop", &self.machine_id);
        span.in_scope(|| {
            lody_telemetry::tracing::debug!(workspace_id = %workspace_id, "starting local monitor sampling loop");
        });
        self.sample_and_publish(&workspace_id).await;
        loop {
            tokio::select! {
                _ = self.shutdown.notified() => {
                    self.mark_sampler_stopped(&workspace_id);
                    return;
                }
                changed = force_rx.changed() => {
                    if changed.is_err() {
                        self.mark_sampler_stopped(&workspace_id);
                        return;
                    }
                    self.sample_and_publish(&workspace_id).await;
                }
                _ = tokio::time::sleep(Duration::from_millis(LEASE_RECHECK_INTERVAL_MS)) => {
                    let effects = self.tick_lease(&workspace_id);
                    if effects.contains(&MonitorLeaseEffect::StopSampling) {
                        return;
                    }
                    if effects.contains(&MonitorLeaseEffect::SampleNow) {
                        self.sample_and_publish(&workspace_id).await;
                    }
                }
            }
        }
    }
}
