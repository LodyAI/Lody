use crate::cloud_link::{StreamBackoff, WorkspaceCloudLink, WorkspaceTokenRefresher};
use crate::loro_streams::{StreamsHttpClient, machine_monitor_stream_url};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_ports::{
    ClockPort, ErrorDisposition, LODY_MACHINE_MONITOR_STATE_TTL_MS, MachineMonitorObserverState,
    MachineMonitorSampler, MonitorLeaseEffect, MonitorLeaseMachine, PortErrorKind,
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
use tokio::sync::watch;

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

pub(crate) struct CloudMachineMonitor {
    machine_id: String,
    sampler: Option<Arc<dyn MachineMonitorSampler>>,
    clock: Arc<dyn ClockPort>,
    streams: StreamsHttpClient,
    states: Mutex<BTreeMap<String, WorkspaceMonitorState>>,
}

impl CloudMachineMonitor {
    pub(crate) fn new(
        machine_id: String,
        sampler: Option<Arc<dyn MachineMonitorSampler>>,
        clock: Arc<dyn ClockPort>,
        streams: StreamsHttpClient,
    ) -> Arc<Self> {
        Arc::new(Self {
            machine_id,
            sampler,
            clock,
            streams,
            states: Mutex::new(BTreeMap::new()),
        })
    }

    pub(crate) fn spawn_workspace_sse(
        self: &Arc<Self>,
        link: Arc<WorkspaceCloudLink>,
        refresher: Arc<dyn WorkspaceTokenRefresher>,
    ) {
        let monitor = Arc::clone(self);
        let ws = link.workspace_id.clone();
        let spawn_link = Arc::clone(&link);
        spawn_link.spawn(async move {
            let mut backoff = StreamBackoff::new(StreamBackoff::seed_for(
                0x4D4F_4E5F_5353_4531,
                &[&monitor.machine_id, &ws],
            ));
            let mut reconnect_rx = link.subscribe_reconnect();
            loop {
                if link.cancel.is_cancelled() || link.auth.is_revoked() {
                    return;
                }
                let snap = match link
                    .auth
                    .current_or_proactive_refresh(refresher.as_ref())
                    .await
                {
                    Ok(s) => s,
                    Err(err) if err.disposition.is_auth_revoked() => {
                        lody_telemetry::tracing::warn!(
                            workspace_id = %ws,
                            error_code = err.code.as_str(),
                            error = %err,
                            "cloud monitor sse auth revoked; stopping loop"
                        );
                        return;
                    }
                    Err(err) => {
                        let retry_after = match err.disposition {
                            ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
                            _ => None,
                        };
                        let now_mono = monitor.clock.now_monotonic_ms().as_u64();
                        let delay = backoff.on_connection_closed(None, now_mono, retry_after);
                        tokio::select! {
                            biased;
                            _ = link.cancel.cancelled() => return,
                            changed = reconnect_rx.changed() => {
                                if changed.is_err() || link.cancel.is_cancelled() || link.auth.is_revoked() {
                                    return;
                                }
                                backoff.reset();
                            }
                            _ = tokio::time::sleep(delay) => {}
                        }
                        continue;
                    }
                };

                let sse_url = format!(
                    "{}&live=sse",
                    machine_monitor_stream_url(&snap.gateway_base_url, &ws)
                );
                let established_at = Mutex::new(None::<u64>);
                let est_ref = &established_at;
                let clock_open = Arc::clone(&monitor.clock);
                let auth_open = Arc::clone(&link.auth);
                let used_gen = snap.generation;

                let m = Arc::clone(&monitor);
                let ws_ev = ws.clone();
                let link_ev = Arc::clone(&link);
                let ref_ev = Arc::clone(&refresher);
                let attempt_cancel = link.cancel.child_token();
                let res = {
                    let sse_fut = monitor.streams.open_sse_once(
                        &sse_url,
                        snap.token.expose_secret(),
                        &attempt_cancel,
                        move || {
                            auth_open.mark_auth_healthy(used_gen);
                            *est_ref.lock() = Some(clock_open.now_monotonic_ms().as_u64());
                        },
                        move |ev| {
                            let m = Arc::clone(&m);
                            let ws_ev = ws_ev.clone();
                            let link_ev = Arc::clone(&link_ev);
                            let ref_ev = Arc::clone(&ref_ev);
                            async move {
                                if (ev.event_type == "bootstrap" || ev.event_type == "data")
                                    && let Some(bytes) = ev.decode_base64()
                                    && !bytes.is_empty()
                                {
                                    m.handle_incoming_bytes(&ws_ev, &bytes, link_ev, ref_ev);
                                }
                                Ok(())
                            }
                        },
                    );
                    tokio::select! {
                        biased;
                        res = sse_fut => Some(res),
                        changed = reconnect_rx.changed() => {
                            attempt_cancel.cancel();
                            if changed.is_err() || link.cancel.is_cancelled() || link.auth.is_revoked() {
                                return;
                            }
                            backoff.reset();
                            None
                        }
                    }
                };
                let Some(res) = res else {
                    continue;
                };

                if link.cancel.is_cancelled() {
                    return;
                }

                let est = *established_at.lock();
                let now_mono = monitor.clock.now_monotonic_ms().as_u64();
                let delay = match res {
                    Ok(()) => backoff.on_connection_closed(est, now_mono, None),
                    Err(err) if err.kind == PortErrorKind::Forbidden => {
                        lody_telemetry::tracing::warn!(
                            workspace_id = %ws,
                            error_code = err.code.as_str(),
                            error = %err,
                            "cloud monitor sse forbidden; stopping single stream"
                        );
                        return;
                    }
                    Err(err) if err.kind == PortErrorKind::Unauthorized => {
                        match link
                            .auth
                            .on_gateway_unauthorized(
                                snap.generation,
                                &err.message,
                                refresher.as_ref(),
                            )
                            .await
                        {
                            Ok(_) => Duration::ZERO,
                            Err(auth_err) if auth_err.disposition.is_auth_revoked() => {
                                lody_telemetry::tracing::warn!(
                                    workspace_id = %ws,
                                    error = %auth_err,
                                    "cloud monitor sse auth revoked; stopping workspace streams"
                                );
                                return;
                            }
                            Err(_) => backoff.on_connection_closed(est, now_mono, None),
                        }
                    }
                    Err(err) => {
                        lody_telemetry::tracing::debug!(
                            op = "cloud_monitor.sse_stream",
                            error_code = err.code.as_str(),
                            error = %err,
                            "cloud monitor sse ended"
                        );
                        let retry_after = match err.disposition {
                            ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
                            _ => None,
                        };
                        backoff.on_connection_closed(est, now_mono, retry_after)
                    }
                };
                if !delay.is_zero() {
                    tokio::select! {
                        biased;
                        _ = link.cancel.cancelled() => return,
                        changed = reconnect_rx.changed() => {
                            if changed.is_err() || link.cancel.is_cancelled() || link.auth.is_revoked() {
                                return;
                            }
                            backoff.reset();
                        }
                        _ = tokio::time::sleep(delay) => {}
                    }
                }
            }
        });
    }

    fn handle_incoming_bytes(
        self: &Arc<Self>,
        workspace_id: &str,
        bytes: &[u8],
        link: Arc<WorkspaceCloudLink>,
        refresher: Arc<dyn WorkspaceTokenRefresher>,
    ) {
        if bytes.is_empty() || self.sampler.is_none() {
            return;
        }
        let now = self.clock.now_epoch_ms();
        let sample_interval_ms = platform_machine_monitor_sample_ms();
        let (should_spawn, force_rx) = {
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
                let next = state.force_tx.borrow().wrapping_add(1);
                state
                    .force_tx
                    .send(next)
                    .log_debug_if_err("cloud_monitor.force_send");
            }
            (start, state.force_tx.subscribe())
        };
        if should_spawn {
            let monitor = Arc::clone(self);
            let ws_owned = workspace_id.to_string();
            let spawn_link = Arc::clone(&link);
            spawn_link.spawn(async move {
                monitor
                    .run_sampling_loop(ws_owned, link, refresher, force_rx)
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
        link: &WorkspaceCloudLink,
        refresher: &dyn WorkspaceTokenRefresher,
    ) -> bool {
        let (s, ws) = (Arc::clone(sampler), workspace_id.to_string());
        let Ok(Ok(snapshot)) = tokio::task::spawn_blocking(move || s.sample(&ws)).await else {
            return true;
        };
        let Ok(val) = serde_json::to_value(&snapshot) else {
            return true;
        };
        let key = get_machine_monitor_snapshot_key(&snapshot.machine_id, &snapshot.instance_id);
        let Some(bytes) = self.encode_snapshot(workspace_id, &key, &val) else {
            return true;
        };
        let mut snap = match link.auth.current_or_proactive_refresh(refresher).await {
            Ok(s) => s,
            Err(_) => return !link.auth.is_revoked(),
        };
        for _attempt in 0..3 {
            let post_url = machine_monitor_stream_url(&snap.gateway_base_url, workspace_id);
            match self
                .streams
                .post_raw(&post_url, snap.token.expose_secret(), bytes.clone())
                .await
            {
                Ok(()) => {
                    link.auth.mark_auth_healthy(snap.generation);
                    lody_telemetry::emit_parity_event(
                        &lody_telemetry::ParityTraceEvent::MonitorSnapshotPublished {
                            workspace_id: workspace_id.to_string(),
                            machine_id: self.machine_id.clone(),
                            source: "cloud".to_string(),
                        },
                    );
                    return true;
                }
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %workspace_id,
                        error = %err,
                        "cloud monitor post forbidden; stopping sampler"
                    );
                    return false;
                }
                Err(err) if err.kind == PortErrorKind::Unauthorized => {
                    match link
                        .auth
                        .on_gateway_unauthorized(snap.generation, &err.message, refresher)
                        .await
                    {
                        Ok(fresh) => snap = fresh,
                        Err(auth_err) if auth_err.disposition.is_auth_revoked() => return false,
                        Err(_) => return true,
                    }
                }
                Err(err) => {
                    Err::<(), _>(err).warn_on_err("cloud_monitor.post_snapshot");
                    return true;
                }
            }
        }
        !link.auth.is_revoked()
    }

    async fn run_sampling_loop(
        self: Arc<Self>,
        workspace_id: String,
        link: Arc<WorkspaceCloudLink>,
        refresher: Arc<dyn WorkspaceTokenRefresher>,
        mut force_rx: watch::Receiver<u64>,
    ) {
        let Some(sampler) = self.sampler.clone() else {
            self.mark_stopped(&workspace_id);
            return;
        };
        let span = monitor_span("cloud_sampling_loop", &self.machine_id);
        span.in_scope(|| {
            lody_telemetry::tracing::debug!(workspace_id = %workspace_id, "starting cloud monitor sampling loop");
        });
        if !self
            .sample_and_post(&sampler, &workspace_id, &link, refresher.as_ref())
            .await
        {
            self.mark_stopped(&workspace_id);
            return;
        }
        loop {
            tokio::select! {
                _ = link.cancel.cancelled() => {
                    self.mark_stopped(&workspace_id);
                    return;
                }
                changed = force_rx.changed() => {
                    if changed.is_err() {
                        self.mark_stopped(&workspace_id);
                        return;
                    }
                    if !self.sample_and_post(&sampler, &workspace_id, &link, refresher.as_ref()).await {
                        self.mark_stopped(&workspace_id);
                        return;
                    }
                }
                _ = tokio::time::sleep(Duration::from_millis(MONITOR_LEASE_RECHECK_MS)) => {
                    let effects = self.tick_lease(&workspace_id);
                    if effects.contains(&MonitorLeaseEffect::StopSampling) {
                        return;
                    }
                    if effects.contains(&MonitorLeaseEffect::SampleNow)
                        && !self.sample_and_post(&sampler, &workspace_id, &link, refresher.as_ref()).await
                    {
                        self.mark_stopped(&workspace_id);
                        return;
                    }
                }
            }
        }
    }
}
