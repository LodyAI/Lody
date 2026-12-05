use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_app::{
    ClockPort, LODY_MACHINE_MONITOR_STATE_TTL_MS, MachineMonitorObserverState,
    MachineMonitorSampler, get_machine_monitor_snapshot_key, platform_machine_monitor_sample_ms,
};
use loro::LoroValue;
use loro::awareness::EphemeralStore;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Notify;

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

fn resolve_active_observers(
    store: &EphemeralStore,
    machine_id: &str,
    now_ms: u64,
    last_force_sample_at_ms: u64,
) -> (bool, u64) {
    let mut has_observer = false;
    let mut newest_force = last_force_sample_at_ms;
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
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let (should_spawn, force_notify) = {
            let mut map = self.workspaces.lock().expect("mm plane lock");
            let state = map
                .entry(workspace_id.to_string())
                .or_insert_with(WorkspaceMonitorState::new);
            if state.store.apply(&bytes).is_err() {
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
            let plane = Arc::clone(self);
            let ws_id = workspace_id.to_string();
            tokio::spawn(async move {
                plane.run_workspace_sampling_loop(ws_id, force_notify).await;
            });
        }
    }

    fn has_active_observer(&self, workspace_id: &str) -> bool {
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let map = self.workspaces.lock().expect("mm plane lock");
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

    fn mark_sampler_stopped(&self, workspace_id: &str) {
        let mut map = self.workspaces.lock().expect("mm plane lock");
        if let Some(state) = map.get_mut(workspace_id) {
            state.sampler_running = false;
        }
    }

    fn store_snapshot_and_encode(
        &self,
        workspace_id: &str,
        key: &str,
        snapshot_val: &Value,
    ) -> Option<String> {
        let mut map = self.workspaces.lock().expect("mm plane lock");
        let state = map
            .entry(workspace_id.to_string())
            .or_insert_with(WorkspaceMonitorState::new);
        state.store.set(key, json_to_loro_value(snapshot_val));
        let encoded = state.store.encode_all();
        (!encoded.is_empty()).then(|| STANDARD.encode(encoded))
    }

    async fn run_workspace_sampling_loop(
        self: Arc<Self>,
        workspace_id: String,
        force_notify: Arc<Notify>,
    ) {
        let span = lody_telemetry::monitor_span("local_sampling_loop", &self.machine_id);
        span.in_scope(|| {
            lody_telemetry::tracing::debug!(workspace_id = %workspace_id, "starting local monitor sampling loop");
        });
        let sample_interval_ms = platform_machine_monitor_sample_ms();
        loop {
            if !self.has_active_observer(&workspace_id) {
                self.mark_sampler_stopped(&workspace_id);
                return;
            }

            let sampler = Arc::clone(&self.sampler);
            if let Ok(Ok(snapshot)) = tokio::task::spawn_blocking(move || sampler.sample()).await
                && let Ok(val) = serde_json::to_value(&snapshot)
            {
                let key =
                    get_machine_monitor_snapshot_key(&snapshot.machine_id, &snapshot.instance_id);
                if let Some(data_b64) = self.store_snapshot_and_encode(&workspace_id, &key, &val) {
                    (self.broadcast)(&workspace_id, &data_b64);
                    lody_telemetry::emit_parity_event(
                        &lody_telemetry::ParityTraceEvent::MonitorSnapshotPublished {
                            workspace_id: workspace_id.clone(),
                            machine_id: self.machine_id.clone(),
                            source: "local".to_string(),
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
                let step = Duration::from_millis(remaining_ms.min(LEASE_RECHECK_INTERVAL_MS));
                tokio::select! {
                    _ = self.shutdown.notified() => {
                        self.mark_sampler_stopped(&workspace_id);
                        return;
                    }
                    _ = force_notify.notified() => {
                        break;
                    }
                    _ = tokio::time::sleep(step) => {
                        if !self.has_active_observer(&workspace_id) {
                            self.mark_sampler_stopped(&workspace_id);
                            return;
                        }
                    }
                }
            }
        }
    }
}
