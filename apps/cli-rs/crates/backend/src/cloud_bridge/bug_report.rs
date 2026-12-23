use super::{CloudCoordinator, WorkspaceCloudLink};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;

const LOG_TAIL_MAX_BYTES: usize = 4 * 1024 * 1024;
const CLIENT_LOG_MAX_COMPRESSED_BYTES: usize = 1024 * 1024;
const CLIENT_LOG_MAX_RAW_BYTES: usize = 2 * 1024 * 1024;
const CLIENT_LOG_MAX_DATA_LEN: usize = CLIENT_LOG_MAX_COMPRESSED_BYTES.div_ceil(3) * 4;
const TRUNCATION_MARKER: &str = "...[truncated: only the tail of this log file is included]\n";

fn decode_client_log(val: &Value) -> (String, String, bool) {
    let failed = |reason: &str| {
        (
            "client.log".to_string(),
            format!("[client log could not be decoded: {reason}]\n"),
            false,
        )
    };
    if val["encoding"].as_str() != Some("gzip-base64") {
        return failed("unsupported encoding");
    }
    let Some(data) = val["data"].as_str() else {
        return failed("missing data");
    };
    let Some(compressed_bytes) = val["compressedBytes"].as_u64() else {
        return failed("compressed size mismatch");
    };
    let Some(raw_bytes) = val["rawBytes"].as_u64() else {
        return failed("raw size mismatch");
    };
    if data.len() > CLIENT_LOG_MAX_DATA_LEN {
        return failed("compressed size mismatch");
    }
    let Ok(compressed) = STANDARD.decode(data) else {
        return failed("compressed size mismatch");
    };
    if compressed.len() as u64 != compressed_bytes
        || compressed.len() > CLIENT_LOG_MAX_COMPRESSED_BYTES
    {
        return failed("compressed size mismatch");
    }
    let Ok(raw) = lody_telemetry::read_gunzip_bounded(&compressed, CLIENT_LOG_MAX_RAW_BYTES) else {
        return failed("not a gzip stream within the size limit");
    };
    if raw.len() as u64 != raw_bytes {
        return failed("raw size mismatch");
    }
    match String::from_utf8(raw) {
        Ok(text) => ("client.log".to_string(), text, false),
        Err(_) => failed("not UTF-8 text"),
    }
}

impl CloudCoordinator {
    pub(super) async fn handle_bug_report(
        self: &Arc<Self>,
        link: &WorkspaceCloudLink,
        params: &Value,
    ) -> Value {
        let mid = &self.ctx.machine_id;
        let fail = |err: &str| {
            json!({
                "type": "machine/bug-report_response",
                "machineId": mid,
                "success": false,
                "error": err,
            })
        };
        let Some(description) = params["description"].as_str() else {
            return fail("Missing bug report description.");
        };
        let Some(reporter_user_id) = params["reporterUserId"].as_str().filter(|s| !s.is_empty())
        else {
            return fail("Missing reporterUserId.");
        };
        let Some(request_token) = params["requestToken"].as_str().filter(|s| !s.is_empty()) else {
            return fail("Missing requestToken.");
        };
        let machine_user_id = self.cloud_user_id.lock().clone();
        if reporter_user_id != machine_user_id {
            match self
                .current_convex()
                .can_use_machine(&link.workspace_id, mid, reporter_user_id)
                .await
            {
                Ok(lody_ports::MachineAccessDecision::Allowed) => {}
                Ok(_) => {
                    return fail("This user is not allowed to request logs from this machine.");
                }
                Err(_) => return fail("Could not verify machine access for this request."),
            }
        }
        let log_dir = self.ctx.data_dir.join("logs");
        let now_ms = self.ctx.clock.now_epoch_ms().as_u64() as i64;
        let mut parts = tokio::task::spawn_blocking(move || {
            lody_telemetry::collect_bug_report_logs(&log_dir, now_ms, LOG_TAIL_MAX_BYTES)
        })
        .await
        .unwrap_or_default();
        if let Some(client_log) = params.get("clientLog").filter(|v| v.is_object()) {
            parts.push(decode_client_log(client_log));
        }
        let log_content = parts
            .iter()
            .map(|(name, content, truncated)| {
                format!(
                    "===== {name} =====\n{}{content}",
                    if *truncated { TRUNCATION_MARKER } else { "" }
                )
            })
            .collect::<Vec<_>>()
            .join("\n\n");
        let cfg = self.session.current_config();
        let mut body = json!({
            "workspaceId": link.workspace_id,
            "machineId": mid,
            "description": description,
            "requestToken": request_token,
        });
        if !log_content.is_empty() {
            body["logContent"] = json!(log_content);
        }
        if !parts.is_empty() {
            let names: Vec<&str> = parts.iter().map(|(n, _, _)| n.as_str()).collect();
            body["logFileNames"] = json!(names);
        }
        let url = format!(
            "{}/api/bug-reports/create",
            cfg.auth_base_url.trim_end_matches('/')
        );
        let resp = match self
            .current_convex()
            .http_client()
            .post(url)
            .bearer_auth(&cfg.credentials.token)
            .json(&body)
            .timeout(Duration::from_secs(30))
            .send()
            .await
        {
            Ok(resp) => resp,
            Err(err) => return fail(&err.to_string()),
        };
        if !resp.status().is_success() {
            return fail(&format!(
                "Bug report upload failed with status {}.",
                resp.status().as_u16()
            ));
        }
        let Ok(parsed) = resp.json::<Value>().await else {
            return fail("Bug report upload returned an invalid response.");
        };
        let Some(bug_report_id) = parsed["bugReportId"].as_str().filter(|s| !s.is_empty()) else {
            return fail("Bug report upload returned an invalid response.");
        };
        json!({
            "type": "machine/bug-report_response",
            "machineId": mid,
            "success": true,
            "bugReportId": bug_report_id,
        })
    }

    pub(super) async fn handle_machine_restart(
        self: &Arc<Self>,
        link: &WorkspaceCloudLink,
        params: &Value,
    ) -> (Value, Option<super::auth_reload::RemoteRestartHook>) {
        let mid = &self.ctx.machine_id;
        let request_id = params["requestId"].as_str().unwrap_or("");
        let fail = |disposition: &str, err: &str| {
            (
                json!({
                    "type": "machine/restart_response",
                    "machineId": mid,
                    "requestId": request_id,
                    "success": false,
                    "accepted": false,
                    "disposition": disposition,
                    "error": err,
                }),
                None,
            )
        };
        let (launch_mode, on_restart, pending_restart) = self.session.remote_lifecycle();
        let cap = lody_ports::MachineLifecycleCapability::unsupported_for_mode(&launch_mode);
        if !cap.can_remote_restart {
            let msg = match cap.reason.as_deref() {
                Some("electron") => {
                    "Machine restart is not available for the Electron-managed CLI."
                }
                Some("not_daemon") => {
                    "Machine restart requires the CLI to be launched with `lody daemon start`."
                }
                _ => "Machine restart is not available in this process.",
            };
            return fail("unsupported_launch_mode", msg);
        }
        let Some(on_restart) = on_restart else {
            return fail("error", "Machine restart is not available in this process.");
        };
        let restore_machine_id = params
            .get("restoreMachineId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let Some(requester_user_id) = params["requesterUserId"].as_str().filter(|s| !s.is_empty())
        else {
            return fail("error", "Missing requesterUserId.");
        };
        let Some(request_token) = params["requestToken"].as_str().filter(|s| !s.is_empty()) else {
            return fail("error", "Missing requestToken.");
        };
        if request_id.is_empty() {
            return fail("error", "Missing requestId.");
        }
        if let Some(target_mid) = restore_machine_id {
            if requester_user_id != self.cloud_user_id.lock().as_str() {
                return fail(
                    "unauthorized",
                    "Only the signed-in daemon owner can restore its machine identity.",
                );
            }
            if target_mid == mid.as_str() {
                return fail("error", "Choose a different machine identity.");
            }
            if !self.active_session_presence.lock().is_empty() {
                return fail(
                    "error",
                    "Stop all tasks on this daemon before restoring its identity.",
                );
            }
        }
        if pending_restart.swap(true, std::sync::atomic::Ordering::SeqCst) {
            return fail(
                "already_pending",
                "A machine lifecycle operation is already pending.",
            );
        }
        let cfg = self.session.current_config();
        let url = format!(
            "{}/api/machine-lifecycle/verify",
            cfg.auth_base_url.trim_end_matches('/')
        );
        let mut verify_body = json!({
            "workspaceId": link.workspace_id,
            "machineId": mid,
            "action": "restart",
            "requesterUserId": requester_user_id,
            "requestId": request_id,
            "requestToken": request_token,
        });
        if let Some(target_mid) = restore_machine_id {
            verify_body["restoreMachineId"] = Value::String(target_mid.to_string());
        }
        let resp = match self
            .current_convex()
            .http_client()
            .post(url)
            .bearer_auth(&cfg.credentials.token)
            .json(&verify_body)
            .timeout(Duration::from_secs(15))
            .send()
            .await
        {
            Ok(resp) => resp,
            Err(err) => {
                pending_restart.store(false, std::sync::atomic::Ordering::SeqCst);
                return fail("error", &err.to_string());
            }
        };
        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            pending_restart.store(false, std::sync::atomic::Ordering::SeqCst);
            let disp = if status == 401 || status == 403 {
                "unauthorized"
            } else {
                "error"
            };
            return fail(
                disp,
                &format!("Machine lifecycle verification failed with status {status}"),
            );
        }
        let Ok(parsed) = resp.json::<Value>().await else {
            pending_restart.store(false, std::sync::atomic::Ordering::SeqCst);
            return fail(
                "error",
                "Machine lifecycle verification returned an invalid response.",
            );
        };
        if parsed["valid"] != true || parsed["requesterUserId"].as_str() != Some(requester_user_id)
        {
            pending_restart.store(false, std::sync::atomic::Ordering::SeqCst);
            return fail(
                "error",
                "Machine lifecycle verification returned an invalid response.",
            );
        }
        if let Some(target_mid) = restore_machine_id {
            if parsed["requestId"].as_str() != Some(request_id)
                || parsed["restoreMachineId"].as_str() != Some(target_mid)
            {
                pending_restart.store(false, std::sync::atomic::Ordering::SeqCst);
                return fail(
                    "error",
                    "The server did not confirm this identity restore reservation.",
                );
            }
            if !self.active_session_presence.lock().is_empty() {
                pending_restart.store(false, std::sync::atomic::Ordering::SeqCst);
                return fail(
                    "error",
                    "Stop all tasks on this daemon before restoring its identity.",
                );
            }
            let intent = crate::identity_restore::MachineIdentityRestoreIntent {
                workspace_id: link.workspace_id.clone(),
                source_machine_id: mid.clone(),
                target_machine_id: target_mid.to_string(),
                request_id: request_id.to_string(),
                requester_user_id: requester_user_id.to_string(),
            };
            let data_dir = self.ctx.data_dir.clone();
            let prepared = tokio::task::spawn_blocking(move || {
                crate::identity_restore::prepare_machine_identity_restore(&data_dir, &intent)
            })
            .await;
            match prepared {
                Ok(Ok(true)) => {}
                Ok(Ok(false)) => {
                    pending_restart.store(false, std::sync::atomic::Ordering::SeqCst);
                    return fail(
                        "already_pending",
                        "This identity restore is already pending.",
                    );
                }
                Ok(Err(err)) => {
                    pending_restart.store(false, std::sync::atomic::Ordering::SeqCst);
                    return fail("error", &err);
                }
                Err(err) => {
                    pending_restart.store(false, std::sync::atomic::Ordering::SeqCst);
                    return fail("error", &err.to_string());
                }
            }
            if !self.active_session_presence.lock().is_empty() {
                let data_dir = self.ctx.data_dir.clone();
                let req_id = request_id.to_string();
                if let Err(err) = tokio::task::spawn_blocking(move || {
                    crate::identity_restore::cancel_prepared_machine_identity_restore(
                        &data_dir, &req_id,
                    )
                })
                .await
                {
                    lody_telemetry::tracing::warn!(
                        error = %err,
                        "failed to join restore intent cancellation task"
                    );
                }
                pending_restart.store(false, std::sync::atomic::Ordering::SeqCst);
                return fail(
                    "error",
                    "The daemon started another task. Stop all tasks and retry recovery.",
                );
            }
        }
        (
            json!({
                "type": "machine/restart_response",
                "machineId": mid,
                "requestId": request_id,
                "success": true,
                "accepted": true,
                "disposition": "accepted",
            }),
            Some(on_restart),
        )
    }

    pub(super) fn handle_machine_upgrade(&self, params: &Value) -> Value {
        let mid = &self.ctx.machine_id;
        let request_id = params["requestId"].as_str().unwrap_or("");
        let machine_user_id = self.cloud_user_id.lock().clone();
        let (launch_mode, _, _) = self.session.remote_lifecycle();
        let (disposition, err) = if params["requesterUserId"].as_str()
            != Some(machine_user_id.as_str())
        {
            (
                "unauthorized",
                "Only the machine owner can update this daemon.",
            )
        } else if launch_mode == "electron" {
            (
                "unsupported_launch_mode",
                "Machine upgrade is not available for the Electron-managed CLI.",
            )
        } else if launch_mode != "daemon" {
            (
                "unsupported_launch_mode",
                "Machine upgrade requires the CLI to be launched with `lody daemon start`.",
            )
        } else {
            (
                "unsupported_install",
                "Managed remote daemon upgrade is not yet supported for the standalone Rust runtime.",
            )
        };
        json!({
            "type": "machine/upgrade_response",
            "machineId": mid,
            "requestId": request_id,
            "success": false,
            "accepted": false,
            "disposition": disposition,
            "error": err,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud_bridge::auth_reload::CloudSessionRuntime;
    use crate::cloud_config::{CloudCredentials, CloudSessionConfig};
    use crate::cloud_link::{SecretString, TokenSnapshot};
    use crate::cloud_monitor::CloudMachineMonitor;
    use crate::convex_client::ConvexAsyncClient;
    use crate::loro_streams::StreamsHttpClient;
    use crate::roost_transport::RoostTransportCoordinator;
    use axum::extract::State;
    use axum::http::StatusCode;
    use axum::routing::post;
    use axum::{Json, Router};
    use lody_ports::{
        BackendNetworkPolicy, ClockPort, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort,
        DataPlaneSyncResult, PortResult, RemoteCatalogBootstrap, RemoteSyncContext,
        RoomChangedNotifier, SequentialIdGenerator, VirtualClock, WorkspaceId,
    };
    use parking_lot::Mutex;
    use std::collections::{BTreeMap, BTreeSet};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use tokio::net::TcpListener;
    use tokio_util::sync::CancellationToken;

    struct NoopSync;
    impl DataPlaneSyncPort for NoopSync {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
            })
        }
        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: lody_ports::DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }
    }
    struct NoopSink;
    impl DataPlanePushSink for NoopSink {
        fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {}
        fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
    }

    type BugReportMockState = (Arc<Mutex<Vec<Value>>>, Arc<Mutex<StatusCode>>);

    #[tokio::test]
    async fn bug_report_and_machine_lifecycle_rpcs_enforce_auth_and_mode() {
        let uploaded = Arc::new(Mutex::new(Vec::<Value>::new()));
        let verify_status = Arc::new(Mutex::new(StatusCode::FORBIDDEN));
        let uploaded_srv = Arc::clone(&uploaded);
        let verify_srv = Arc::clone(&verify_status);
        let app = Router::new()
            .route(
                "/api/bug-reports/create",
                post(
                    |State((up, _)): State<BugReportMockState>, Json(body): Json<Value>| async move {
                        up.lock().push(body);
                        Json(json!({ "bugReportId": "br_123" }))
                    },
                ),
            )
            .route(
                "/api/query",
                post(|Json(_body): Json<Value>| async move {
                    Json(json!({ "status": "success", "value": { "allowed": false, "reason": "not_owner" } }))
                }),
            )
            .route(
                "/api/machine-lifecycle/verify",
                post(
                    |State((_, st)): State<BugReportMockState>, Json(body): Json<Value>| async move {
                        let status = *st.lock();
                        if status != StatusCode::OK {
                            return (status, Json(json!({ "error": "denied" })));
                        }
                        let mut resp = json!({
                            "valid": true,
                            "requesterUserId": body["requesterUserId"],
                        });
                        if let Some(restore_id) = body.get("restoreMachineId") {
                            resp["requestId"] = body["requestId"].clone();
                            resp["restoreMachineId"] = restore_id.clone();
                        }
                        (StatusCode::OK, Json(resp))
                    },
                ),
            )
            .with_state((uploaded_srv, verify_srv));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let tmp = tempfile::tempdir().unwrap();
        let now_ms = 1_800_000_000_000_i64;
        let today = lody_telemetry::format_local_log_date(now_ms);
        std::fs::create_dir_all(tmp.path().join("logs")).unwrap();
        std::fs::write(
            tmp.path().join("logs").join(format!("{today}.log")),
            "daemon-log-entry\n",
        )
        .unwrap();

        let cfg = CloudSessionConfig {
            auth_base_url: origin.clone(),
            convex_base_url: origin.clone(),
            api_base_url: origin.clone(),
            ws_enabled: false,
            credentials: CloudCredentials {
                token: "tok_bug".to_string(),
                user_id: Some("u_owner".to_string()),
                machine_id: Some("m_1".to_string()),
                machine_name: None,
            },
            network: BackendNetworkPolicy::default(),
        };
        let sync_port: Arc<dyn DataPlaneSyncPort> = Arc::new(NoopSync);
        let clock = Arc::new(VirtualClock::new(now_ms as u64));
        let notifier: RoomChangedNotifier = Arc::new(|_, _| {});
        let convex = Arc::new(ConvexAsyncClient::new(cfg.clone()).unwrap());
        let streams = StreamsHttpClient::new(&cfg.network).unwrap();
        let root_cancel = CancellationToken::new();
        let roost = Arc::new(
            RoostTransportCoordinator::new(
                Arc::clone(&sync_port),
                Arc::clone(&clock) as Arc<dyn ClockPort>,
                notifier.clone(),
                Arc::new(NoopSink),
                streams.clone(),
                &cfg.network,
                Arc::clone(&convex),
                "m_1".to_string(),
            )
            .unwrap(),
        );
        let (registration_wakeup_tx, _registration_wakeup_rx) = tokio::sync::watch::channel(0_u64);
        let (catalog_wakeup_tx, _catalog_wakeup_rx) = tokio::sync::watch::channel(0_u64);
        let (link_ready_tx, _link_ready_rx) = tokio::sync::watch::channel(0_u64);
        let coord = Arc::new(CloudCoordinator {
            ctx: RemoteSyncContext {
                host_type: lody_ports::MachineHostType::User,
                session_control: None,
                preview_control: None,
                provider_check: None,
                code_collab_rpc: None,
                code_collab_streams_auth: None,
                data_dir: tmp.path().to_path_buf(),
                machine_id: "m_1".to_string(),
                default_machine_name: "Host".to_string(),
                cli_version: "0.1.0".to_string(),
                os: "macos".to_string(),
                bootstrap: RemoteCatalogBootstrap {
                    user_id: "u_owner".to_string(),
                    machine_name: None,
                    workspaces: Vec::new(),
                },
                sync_port,
                local_push_sink: Arc::new(NoopSink),
                room_changed_notifier: notifier,
                machine_monitor_sampler: None,
                clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
                ids: Arc::new(SequentialIdGenerator::new(1)),
            },
            session: CloudSessionRuntime::new(convex, cfg, None, None, tmp.path().to_path_buf()),
            streams,
            roost,
            monitor: CloudMachineMonitor::new(
                "m_1".to_string(),
                None,
                Arc::clone(&clock) as Arc<dyn ClockPort>,
                StreamsHttpClient::new(&BackendNetworkPolicy::default()).unwrap(),
            ),
            presence_instance_id: "inst_1".to_string(),
            root_cancel: root_cancel.clone(),
            auth_revoked: Arc::new(AtomicBool::new(false)),
            e2ee_provider: Arc::new(parking_lot::RwLock::new(None)),
            cloud_user_id: Mutex::new("u_owner".to_string()),
            workspace_links: Mutex::new(BTreeMap::new()),
            sync_machines: Mutex::new(BTreeMap::new()),
            rooms: Mutex::new(BTreeMap::new()),
            synced_schedules: Mutex::new(BTreeSet::new()),
            room_sync_generations: Mutex::new(BTreeMap::new()),
            synced_remote_flocks: Mutex::new(BTreeSet::new()),
            session_watchers: Mutex::new(BTreeMap::new()),
            pending_offline_rooms: Mutex::new(BTreeMap::new()),
            retained_observers: Mutex::new(BTreeMap::new()),
            bootstrap_inflight: Mutex::new(BTreeSet::new()),
            known_cloud_workspaces: Mutex::new(BTreeMap::new()),
            e2ee_workspace_roles: Arc::new(parking_lot::RwLock::new(BTreeMap::new())),
            active_session_presence: Mutex::new(BTreeMap::new()),
            presence_states: Mutex::new(BTreeMap::new()),
            registration: crate::cloud_bridge::registration::CloudRegistrationTracker::default(),
            registration_wakeup_tx,
            _registration_wakeup_rx,
            catalog_wakeup_tx,
            _catalog_wakeup_rx,
            link_ready_tx,
            _link_ready_rx,
        });
        let link = WorkspaceCloudLink::new(
            "ws_1",
            TokenSnapshot {
                token: SecretString::new("tok".to_string()),
                gateway_base_url: origin,
                generation: 1,
                exp_ms: 9_999_999_999_999,
            },
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            &root_cancel,
        );

        // 1. Unauthorized foreign reporter is denied before reading logs.
        let denied = coord
            .handle_bug_report(
                &link,
                &json!({
                    "description": "bug",
                    "reporterUserId": "u_foreign",
                    "requestToken": "rt_1",
                }),
            )
            .await;
        assert_eq!(denied["success"], false);
        assert!(uploaded.lock().is_empty());

        // 2. Owner bug report uploads daily log + decoded gzipped client log.
        let ok = coord
            .handle_bug_report(
                &link,
                &json!({
                    "description": "real bug",
                    "reporterUserId": "u_owner",
                    "requestToken": "rt_2",
                    "clientLog": {
                        "encoding": "gzip-base64",
                        "data": "H4sIAAAAAAAAE0vOyUzNK9HNyU/XzcnMS+UCADOH0BkQAAAA",
                        "compressedBytes": 36,
                        "rawBytes": 16,
                    }
                }),
            )
            .await;
        assert_eq!(ok["success"], true);
        assert_eq!(ok["bugReportId"], "br_123");
        let body = uploaded.lock().pop().unwrap();
        let content = body["logContent"].as_str().unwrap();
        assert!(content.contains("daemon-log-entry"));
        assert!(content.contains("===== client.log =====\nclient-log-line\n"));

        // 3. Electron mode refuses both machine/restart and machine/upgrade.
        coord.session.set_remote_lifecycle("electron", None);
        let (el_restart, el_hook) = coord
            .handle_machine_restart(
                &link,
                &json!({
                    "requestId": "r_el",
                    "requesterUserId": "u_owner",
                    "requestToken": "rt_el",
                }),
            )
            .await;
        assert_eq!(el_restart["disposition"], "unsupported_launch_mode");
        assert!(el_hook.is_none());
        let el_upgrade = coord.handle_machine_upgrade(&json!({
            "requestId": "u_el",
            "requesterUserId": "u_owner",
        }));
        assert_eq!(el_upgrade["disposition"], "unsupported_launch_mode");

        // 4. Standalone daemon mode verifies machine/restart, handles 403, then accepts once.
        let restart_calls = Arc::new(AtomicUsize::new(0));
        let restart_calls_cb = Arc::clone(&restart_calls);
        coord.session.set_remote_lifecycle(
            "daemon",
            Some(Arc::new(move || {
                restart_calls_cb.fetch_add(1, Ordering::SeqCst);
            })),
        );
        let (unauth, unauth_hook) = coord
            .handle_machine_restart(
                &link,
                &json!({
                    "requestId": "r_403",
                    "requesterUserId": "u_owner",
                    "requestToken": "rt_bad",
                }),
            )
            .await;
        assert_eq!(unauth["disposition"], "unauthorized");
        assert!(unauth_hook.is_none());

        *verify_status.lock() = StatusCode::OK;
        let (accepted, hook) = coord
            .handle_machine_restart(
                &link,
                &json!({
                    "requestId": "r_ok",
                    "requesterUserId": "u_owner",
                    "requestToken": "rt_ok",
                }),
            )
            .await;
        assert_eq!(accepted["success"], true);
        assert_eq!(accepted["accepted"], true);
        assert_eq!(accepted["disposition"], "accepted");
        hook.expect("restart hook")();
        assert_eq!(restart_calls.load(Ordering::SeqCst), 1);

        let (dup, dup_hook) = coord
            .handle_machine_restart(
                &link,
                &json!({
                    "requestId": "r_dup",
                    "requesterUserId": "u_owner",
                    "requestToken": "rt_dup",
                }),
            )
            .await;
        assert_eq!(dup["disposition"], "already_pending");
        assert!(dup_hook.is_none());

        // 5. Standalone daemon mode honestly reports unsupported_install for machine/upgrade.
        let daemon_upgrade = coord.handle_machine_upgrade(&json!({
            "requestId": "u_daemon",
            "requesterUserId": "u_owner",
        }));
        assert_eq!(daemon_upgrade["disposition"], "unsupported_install");

        // 6. Machine identity restore writes intent, refuses active session/foreign user, and restarts.
        std::fs::write(
            tmp.path().join("credentials.json"),
            serde_json::to_string_pretty(&json!({
                "version": 3,
                "token": "tok_bug",
                "user": { "id": "u_owner" },
                "machine": { "machineId": "m_1", "machineName": "Host" },
            }))
            .unwrap(),
        )
        .unwrap();
        coord
            .session
            .remote_lifecycle()
            .2
            .store(false, Ordering::SeqCst);
        coord
            .session
            .set_remote_lifecycle("daemon", Some(Arc::new(|| {})));
        // Foreign requester refused.
        let (foreign_restore, foreign_hook) = coord
            .handle_machine_restart(
                &link,
                &json!({
                    "requestId": "r-restore-foreign",
                    "requesterUserId": "u_other",
                    "requestToken": "rt_f",
                    "restoreMachineId": "m_old",
                }),
            )
            .await;
        assert_eq!(foreign_restore["disposition"], "unauthorized");
        assert!(foreign_hook.is_none());

        // Active session refused.
        coord.active_session_presence.lock().insert(
            ("ws_1".to_string(), "s_1".to_string()),
            json!({ "type": "running" }),
        );
        let (busy_restore, busy_hook) = coord
            .handle_machine_restart(
                &link,
                &json!({
                    "requestId": "r-restore-busy",
                    "requesterUserId": "u_owner",
                    "requestToken": "rt_b",
                    "restoreMachineId": "m_old",
                }),
            )
            .await;
        assert_eq!(busy_restore["success"], false);
        assert!(busy_hook.is_none());
        coord.active_session_presence.lock().clear();

        // Owner with idle daemon writes machine-identity-restore.json and returns restart hook.
        let (restore_ok, restore_hook) = coord
            .handle_machine_restart(
                &link,
                &json!({
                    "requestId": "r-restore-ok",
                    "requesterUserId": "u_owner",
                    "requestToken": "rt_ok",
                    "restoreMachineId": "m_old",
                }),
            )
            .await;
        assert_eq!(restore_ok["success"], true, "restore_ok={restore_ok}");
        assert_eq!(restore_ok["disposition"], "accepted");
        assert!(restore_hook.is_some());
        let intent: Value = serde_json::from_str(
            &std::fs::read_to_string(tmp.path().join("machine-identity-restore.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(
            intent,
            json!({
                "workspaceId": "ws_1",
                "sourceMachineId": "m_1",
                "targetMachineId": "m_old",
                "requestId": "r-restore-ok",
                "requesterUserId": "u_owner",
            })
        );

        root_cancel.cancel();
        server.abort();
    }
}
