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

pub(super) struct PreparedUpgradeTrigger {
    pub upgrade: super::daemon_upgrade::PreparedManagedUpgrade,
    pub prepare_upgrade: super::auth_reload::PrepareManagedUpgradeHook,
    pub pending_restart: Arc<std::sync::atomic::AtomicBool>,
    pub expires_at_ms: u64,
    pub verify_url: String,
    pub verify_body: Value,
    pub expected_requester_user_id: String,
}

impl CloudCoordinator {
    pub(super) async fn handle_machine_status(
        self: &Arc<Self>,
        link: &WorkspaceCloudLink,
        params: &Value,
    ) -> Value {
        let mid = &self.ctx.machine_id;
        let lifecycle = self.machine_lifecycle_capability(Some(&link.workspace_id));
        let mut status = json!({
            "type": "machine/status_response",
            "machineId": mid,
            "success": true,
            "lifecycle": lifecycle,
        });
        if let Some(mut r) = self.machine_resources().await {
            status["resources"] = r["resources"].take();
            if params["includeDisk"] == true && r.get("disk").is_some() {
                status["disk"] = r["disk"].take();
            }
        }
        // Match TS `readMachineStatus`: omit `daemonUpdate` unless requested and plaintext.
        if params["includeDaemonUpdate"] == true
            && !self.hosts_encrypted_workspace(Some(&link.workspace_id))
        {
            let (read_status, _, cli_version) = self.session.remote_upgrade_status_hooks();
            if let Some(read_status) = read_status {
                let version = cli_version.as_deref().unwrap_or(&self.ctx.cli_version);
                if let Some(daemon_update) = read_status(mid, version) {
                    status["daemonUpdate"] = daemon_update.unwrap_or(Value::Null);
                }
            }
        }
        status
    }

    pub(super) async fn execute_prepared_upgrade_trigger(
        self: &Arc<Self>,
        cancel: &tokio_util::sync::CancellationToken,
        trigger: PreparedUpgradeTrigger,
        poll_interval: Duration,
    ) {
        let (_, record_phase, _) = self.session.remote_upgrade_status_hooks();
        let op_id = trigger.upgrade.operation_id.clone();
        let target_ver = trigger.upgrade.version.clone();
        let record = |phase: &str, reason: Option<String>| {
            if let Some(ref cb) = record_phase {
                lody_telemetry::ResultObserveExt::log_debug_if_err(
                    cb(&op_id, phase, &target_ver, reason),
                    "daemon_upgrade.record_phase",
                );
            }
        };
        if trigger.upgrade.switch_policy != "immediate" {
            record("waiting", None);
            loop {
                if cancel.is_cancelled() {
                    record(
                        "failed",
                        Some("Upgrade cancelled before switching.".to_string()),
                    );
                    trigger
                        .pending_restart
                        .store(false, std::sync::atomic::Ordering::SeqCst);
                    return;
                }
                if self.ctx.clock.now_epoch_ms().as_u64() >= trigger.expires_at_ms {
                    lody_telemetry::tracing::warn!(
                        operation_id = %op_id,
                        "prepared daemon upgrade expired while waiting for active sessions; old daemon remains running"
                    );
                    record(
                        "failed",
                        Some(
                            "Prepared upgrade expired while waiting for active sessions."
                                .to_string(),
                        ),
                    );
                    trigger
                        .pending_restart
                        .store(false, std::sync::atomic::Ordering::SeqCst);
                    return;
                }
                if self.active_session_presence.lock().is_empty() {
                    break;
                }
                tokio::select! {
                    () = cancel.cancelled() => {
                        record("failed", Some("Upgrade cancelled before switching.".to_string()));
                        trigger
                            .pending_restart
                            .store(false, std::sync::atomic::Ordering::SeqCst);
                        return;
                    }
                    () = tokio::time::sleep(poll_interval) => {}
                }
            }
        }
        if let Err(err) = self
            .revalidate_upgrade_authorization(
                &trigger.verify_url,
                &trigger.verify_body,
                &trigger.expected_requester_user_id,
            )
            .await
        {
            lody_telemetry::tracing::warn!(
                operation_id = %op_id,
                error = %err,
                "upgrade authorization expired or was revoked before switching; old daemon remains running"
            );
            record("failed", Some(err));
            trigger
                .pending_restart
                .store(false, std::sync::atomic::Ordering::SeqCst);
            return;
        }
        if let Err(err) = (trigger.prepare_upgrade)(trigger.upgrade) {
            record(
                "failed",
                Some(format!("Could not persist upgrade intent: {err}")),
            );
            trigger
                .pending_restart
                .store(false, std::sync::atomic::Ordering::SeqCst);
            lody_telemetry::tracing::error!(
                operation_id = %op_id,
                error = %err,
                "could not persist prepared daemon upgrade intent; old daemon remains running"
            );
        }
    }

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

    pub(super) fn hosts_encrypted_workspace(&self, active_workspace_id: Option<&str>) -> bool {
        if let Some(ws) = active_workspace_id
            && self.workspace_stream_mode(ws) == crate::cloud_link::WorkspaceStreamMode::Encrypted
        {
            return true;
        }
        let known: Vec<String> = self.known_cloud_workspaces.lock().keys().cloned().collect();
        known.iter().any(|ws| {
            self.workspace_stream_mode(ws) == crate::cloud_link::WorkspaceStreamMode::Encrypted
        })
    }

    pub(super) fn machine_lifecycle_capability(
        &self,
        active_workspace_id: Option<&str>,
    ) -> lody_ports::MachineLifecycleCapability {
        let (launch_mode, prepare_upgrade, _, _, _, _) = self.session.remote_upgrade_config();
        let can_upgrade = launch_mode == "daemon"
            && prepare_upgrade.is_some()
            && super::daemon_upgrade::current_rust_daemon_platform().is_some()
            && !self.hosts_encrypted_workspace(active_workspace_id);
        let mut cap = lody_ports::MachineLifecycleCapability::unsupported_for_mode(&launch_mode);
        if can_upgrade {
            cap.can_remote_upgrade = true;
            cap.reason = None;
        }
        cap
    }

    pub(super) async fn handle_machine_upgrade(
        self: &Arc<Self>,
        link: &WorkspaceCloudLink,
        params: &Value,
    ) -> (Value, Option<PreparedUpgradeTrigger>) {
        let mid = &self.ctx.machine_id;
        let request_id = params["requestId"].as_str().unwrap_or("");
        let fail = |disposition: &str, err: &str, target_version: Option<&str>| {
            let mut body = json!({
                "type": "machine/upgrade_response",
                "machineId": mid,
                "requestId": request_id,
                "success": false,
                "accepted": false,
                "disposition": disposition,
                "error": err,
            });
            if let Some(tv) = target_version {
                body["targetVersion"] = json!(tv);
            }
            (body, None)
        };
        let machine_user_id = self.cloud_user_id.lock().clone();
        if params["requesterUserId"].as_str() != Some(machine_user_id.as_str()) {
            return fail(
                "unauthorized",
                "Only the machine owner can update this daemon.",
                None,
            );
        }
        let target_version = match super::daemon_upgrade::normalize_upgrade_target_version(
            params.get("targetVersion").and_then(Value::as_str),
        ) {
            Ok(tv) => tv,
            Err(err) => return fail("invalid_target", &err, None),
        };
        let (launch_mode, prepare_upgrade, cli_version, base_url, pending_restart, allow_insecure) =
            self.session.remote_upgrade_config();
        if launch_mode == "electron" {
            return fail(
                "unsupported_launch_mode",
                "Machine upgrade is not available for the Electron-managed CLI.",
                Some(&target_version),
            );
        }
        if launch_mode != "daemon" {
            return fail(
                "unsupported_launch_mode",
                "Machine upgrade requires the CLI to be launched with `lody daemon start`.",
                Some(&target_version),
            );
        }
        if self.hosts_encrypted_workspace(Some(&link.workspace_id)) {
            return fail(
                "unsupported_install",
                "Remote upgrade is not supported on machines hosting encrypted workspaces.",
                Some(&target_version),
            );
        }
        let Some(prepare_upgrade) = prepare_upgrade else {
            return fail(
                "unsupported_install",
                "Managed remote daemon upgrade is not available in this process.",
                Some(&target_version),
            );
        };
        let Some(platform) = super::daemon_upgrade::current_rust_daemon_platform() else {
            return fail(
                "unsupported_install",
                "Managed remote daemon upgrade is not supported on this platform.",
                Some(&target_version),
            );
        };
        let Some(request_token) = params["requestToken"].as_str().filter(|s| !s.is_empty()) else {
            return fail("error", "Missing requestToken.", Some(&target_version));
        };
        if request_id.is_empty() {
            return fail("error", "Missing requestId.", Some(&target_version));
        }
        let upgrade_opts = params.get("upgrade").filter(|v| v.is_object());
        let expected_channel = upgrade_opts
            .and_then(|u| u.get("channel"))
            .and_then(Value::as_str);
        let confirm_channel_change = upgrade_opts
            .and_then(|u| u.get("confirmChannelChange"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let confirm_downgrade = upgrade_opts
            .and_then(|u| u.get("confirmDowngrade"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let switch_policy = upgrade_opts
            .and_then(|u| u.get("switchPolicy"))
            .and_then(Value::as_str)
            .unwrap_or("when-idle");
        if pending_restart.swap(true, std::sync::atomic::Ordering::SeqCst) {
            return fail(
                "already_pending",
                "A machine lifecycle operation is already pending.",
                Some(&target_version),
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
            "action": "upgrade",
            "requesterUserId": machine_user_id,
            "requestId": request_id,
            "requestToken": request_token,
            "targetVersion": target_version,
        });
        if let Some(u) = upgrade_opts {
            verify_body["upgrade"] = u.clone();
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
                return fail("error", &err.to_string(), Some(&target_version));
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
                Some(&target_version),
            );
        }
        let Ok(parsed) = resp.json::<Value>().await else {
            pending_restart.store(false, std::sync::atomic::Ordering::SeqCst);
            return fail(
                "error",
                "Machine lifecycle verification returned an invalid response.",
                Some(&target_version),
            );
        };
        if parsed["valid"] != true
            || parsed["requesterUserId"].as_str() != Some(machine_user_id.as_str())
        {
            pending_restart.store(false, std::sync::atomic::Ordering::SeqCst);
            return fail(
                "error",
                "Machine lifecycle verification returned an invalid response.",
                Some(&target_version),
            );
        }
        let releases_dir = self.ctx.data_dir.join("rust").join("releases");
        let policy = super::daemon_upgrade::UpgradePolicy {
            current_version: cli_version
                .clone()
                .or_else(|| Some(self.ctx.cli_version.clone())),
            authorized_channel: expected_channel.map(ToOwned::to_owned),
            confirm_channel_change,
            confirm_downgrade,
        };
        let staged = match super::daemon_upgrade::resolve_and_stage_rust_daemon_release_inner(
            &base_url,
            &releases_dir,
            platform,
            &target_version,
            &policy,
            allow_insecure,
        )
        .await
        {
            Ok(s) => s,
            Err(err) => {
                pending_restart.store(false, std::sync::atomic::Ordering::SeqCst);
                return fail("error", &err, Some(&target_version));
            }
        };
        let resolved_version = staged.version.clone();
        let execution_token = parsed["executionToken"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(request_token);
        let mut recheck_body = verify_body;
        recheck_body["requestToken"] = json!(execution_token);
        let expires_at_ms = parsed["executionExpiresAtMs"]
            .as_u64()
            .filter(|&v| v > 0)
            .unwrap_or_else(|| {
                self.ctx
                    .clock
                    .now_epoch_ms()
                    .as_u64()
                    .saturating_add(120_000)
            });
        let trigger = PreparedUpgradeTrigger {
            upgrade: super::daemon_upgrade::PreparedManagedUpgrade {
                operation_id: request_id.to_string(),
                version: staged.version,
                executable_path: staged.executable_path,
                sha256_hex: staged.sha256_hex,
                switch_policy: switch_policy.to_string(),
            },
            prepare_upgrade,
            pending_restart,
            expires_at_ms,
            verify_url: format!(
                "{}/api/machine-lifecycle/verify",
                cfg.auth_base_url.trim_end_matches('/')
            ),
            verify_body: recheck_body,
            expected_requester_user_id: machine_user_id,
        };
        let mut ok_body = json!({
            "type": "machine/upgrade_response",
            "machineId": mid,
            "requestId": request_id,
            "success": true,
            "accepted": true,
            "disposition": "accepted",
            "targetVersion": resolved_version,
        });
        if let Some(cv) = cli_version {
            ok_body["currentVersion"] = json!(cv);
        }
        (ok_body, Some(trigger))
    }

    async fn revalidate_upgrade_authorization(
        self: &Arc<Self>,
        url: &str,
        verify_body: &Value,
        expected_requester_user_id: &str,
    ) -> Result<(), String> {
        let cfg = self.session.current_config();
        let resp = self
            .current_convex()
            .http_client()
            .post(url)
            .bearer_auth(&cfg.credentials.token)
            .json(verify_body)
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .map_err(|e| format!("Update authorization re-check failed: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!(
                "Update authorization expired or was revoked (status {}).",
                resp.status().as_u16()
            ));
        }
        let parsed = resp
            .json::<Value>()
            .await
            .map_err(|_| "Update authorization re-check returned invalid JSON.".to_string())?;
        if parsed["valid"] != true
            || parsed["requesterUserId"].as_str() != Some(expected_requester_user_id)
        {
            return Err("Update authorization expired or was revoked.".to_string());
        }
        Ok(())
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
                on_workspace_access_revoked: None,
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
            on_working_presence_heartbeat: Arc::new(parking_lot::RwLock::new(None)),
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
        let (el_upgrade, el_up_trigger) = coord
            .handle_machine_upgrade(
                &link,
                &json!({
                    "requestId": "u_el",
                    "requesterUserId": "u_owner",
                }),
            )
            .await;
        assert_eq!(el_upgrade["disposition"], "unsupported_launch_mode");
        assert!(el_up_trigger.is_none());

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

        // 5. Standalone daemon mode without upgrade hook honestly reports unsupported_install.
        let (daemon_upgrade, daemon_up_trigger) = coord
            .handle_machine_upgrade(
                &link,
                &json!({
                    "requestId": "u_daemon",
                    "requesterUserId": "u_owner",
                }),
            )
            .await;
        assert_eq!(daemon_upgrade["disposition"], "unsupported_install");
        assert!(daemon_up_trigger.is_none());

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

    struct FixedStreamModeProvider(String);
    #[async_trait::async_trait]
    impl crate::cloud_link::E2eeWorkspaceAccessProvider for FixedStreamModeProvider {
        fn workspace_stream_mode(
            &self,
            workspace_id: &str,
        ) -> crate::cloud_link::WorkspaceStreamMode {
            if workspace_id == self.0 {
                crate::cloud_link::WorkspaceStreamMode::Encrypted
            } else {
                crate::cloud_link::WorkspaceStreamMode::Plaintext
            }
        }
        fn allows_remote_pulls(&self, _workspace_id: &str) -> PortResult<bool> {
            Ok(true)
        }
        fn allows_remote_writes(&self, _workspace_id: &str) -> PortResult<bool> {
            Ok(true)
        }
        async fn fetch_e2ee_content_streams_token(
            &self,
            _workspace_id: &str,
        ) -> PortResult<crate::convex_client::LoroStreamsAuthToken> {
            Err(lody_ports::PortError::capability_unavailable("unused"))
        }
    }

    #[tokio::test]
    async fn machine_upgrade_enforces_encrypted_workspace_verify_and_staging() {
        use axum::routing::get;
        use flate2::Compression;
        use flate2::write::GzEncoder;
        use sha2::{Digest, Sha256};
        use std::io::Write as _;

        let Some(platform) = super::super::daemon_upgrade::current_rust_daemon_platform() else {
            return;
        };
        let script = b"#!/bin/sh\nexit 0\n";
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(script).unwrap();
        let gz = enc.finish().unwrap();
        let archive_sha = hex::encode(Sha256::digest(&gz));
        let content_sha = hex::encode(Sha256::digest(script));
        let manifest = json!({
            "format": 1,
            "product": "lody-cloud",
            "distribution": "lody-rs-daemon",
            "version": "0.125.0-nightly.1",
            "channel": "nightly",
            "platform": platform,
            "source": "a".repeat(40),
            "binary": {
                "file": "lody.gz",
                "sha256": archive_sha,
                "size": gz.len(),
                "contentSha256": content_sha,
                "contentSize": script.len()
            }
        });

        let verify_status = Arc::new(Mutex::new(StatusCode::FORBIDDEN));
        let verify_srv = Arc::clone(&verify_status);
        let verify_tokens = Arc::new(Mutex::new(Vec::<String>::new()));
        let verify_tokens_srv = Arc::clone(&verify_tokens);
        let gz_srv = gz.clone();
        let manifest_path =
            format!("/api/runtimes/lody-rs-daemon/channels/{platform}/nightly.json");
        let archive_path =
            format!("/api/runtimes/lody-rs-daemon/0.125.0-nightly.1/{platform}/lody.gz");
        let app = Router::new()
            .route(
                "/api/machine-lifecycle/verify",
                post(move |Json(body): Json<Value>| {
                    let st = *verify_srv.lock();
                    if let Some(tok) = body["requestToken"].as_str() {
                        verify_tokens_srv.lock().push(tok.to_string());
                    }
                    async move {
                        if st == StatusCode::OK {
                            (
                                st,
                                Json(json!({
                                    "valid": true,
                                    "requesterUserId": body["requesterUserId"],
                                    "executionToken": "exec_tok_recheck",
                                })),
                            )
                        } else {
                            (st, Json(json!({ "error": "denied" })))
                        }
                    }
                }),
            )
            .route(
                &manifest_path,
                get(move || {
                    let m = manifest.to_string();
                    async move { m }
                }),
            )
            .route(
                &archive_path,
                get(move || {
                    let b = gz_srv.clone();
                    async move { b }
                }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://{addr}");
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let tmp = tempfile::tempdir().unwrap();
        let cfg = CloudSessionConfig {
            auth_base_url: origin.clone(),
            convex_base_url: origin.clone(),
            api_base_url: origin.clone(),
            ws_enabled: false,
            credentials: CloudCredentials {
                token: "tok".to_string(),
                user_id: Some("u_owner".to_string()),
                machine_id: Some("m_1".to_string()),
                machine_name: None,
            },
            network: BackendNetworkPolicy::default(),
        };
        let sync_port: Arc<dyn DataPlaneSyncPort> = Arc::new(NoopSync);
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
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
                on_workspace_access_revoked: None,
                preview_control: None,
                provider_check: None,
                code_collab_rpc: None,
                code_collab_streams_auth: None,
                data_dir: tmp.path().to_path_buf(),
                machine_id: "m_1".to_string(),
                default_machine_name: "Host".to_string(),
                cli_version: "0.124.0-nightly.1".to_string(),
                os: "linux".to_string(),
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
            e2ee_provider: Arc::new(parking_lot::RwLock::new(Some(Arc::new(
                FixedStreamModeProvider("ws_enc".to_string()),
            )))),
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
            known_cloud_workspaces: Mutex::new(BTreeMap::from([(
                "ws_enc".to_string(),
                "owner".to_string(),
            )])),
            e2ee_workspace_roles: Arc::new(parking_lot::RwLock::new(BTreeMap::new())),
            active_session_presence: Mutex::new(BTreeMap::new()),
            on_working_presence_heartbeat: Arc::new(parking_lot::RwLock::new(None)),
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
            "ws_plain",
            TokenSnapshot {
                token: SecretString::new("tok".to_string()),
                gateway_base_url: origin.clone(),
                generation: 1,
                exp_ms: 9_999_999_999_999,
            },
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            &root_cancel,
        );
        let queued = Arc::new(Mutex::new(Vec::<
            super::super::daemon_upgrade::PreparedManagedUpgrade,
        >::new()));
        let queued_cb = Arc::clone(&queued);
        let phase_log = Arc::new(Mutex::new(None::<Value>));
        let phase_read = Arc::clone(&phase_log);
        let phase_write = Arc::clone(&phase_log);
        coord.session.set_remote_lifecycle("daemon", None);
        coord.session.set_remote_upgrade_hook_for_test(
            Some(Arc::new(move |prep| {
                queued_cb.lock().push(prep);
                Ok(())
            })),
            Some("0.124.0-nightly.1".to_string()),
            Some(origin),
            true,
        );
        coord.session.set_remote_upgrade_status_hooks_for_test(
            Some(Arc::new(move |_mid, _ver| Some(phase_read.lock().clone()))),
            Some(Arc::new(move |op_id, phase, target_ver, _reason| {
                *phase_write.lock() = Some(json!({
                    "serviceInstanceId": "m_1",
                    "requestId": op_id,
                    "phase": phase,
                    "targetVersion": target_ver,
                    "previousVersion": "0.124.0-nightly.1",
                }));
                Ok(())
            })),
        );

        // Hosting any encrypted workspace disables remote upgrade machine-wide and omits daemonUpdate.
        let enc_cap = coord.machine_lifecycle_capability(Some("ws_plain"));
        assert!(!enc_cap.can_remote_upgrade);
        assert_eq!(enc_cap.reason.as_deref(), Some("unsupported_install"));
        let enc_status = coord
            .handle_machine_status(&link, &json!({ "includeDaemonUpdate": true }))
            .await;
        assert!(enc_status.get("daemonUpdate").is_none());
        let (enc_res, enc_trigger) = coord
            .handle_machine_upgrade(
                &link,
                &json!({
                    "requestId": "u_enc",
                    "requesterUserId": "u_owner",
                    "requestToken": "rt_enc",
                    "targetVersion": "latest",
                    "upgrade": { "channel": "nightly" },
                }),
            )
            .await;
        assert_eq!(enc_res["disposition"], "unsupported_install");
        assert!(enc_trigger.is_none());
        assert!(queued.lock().is_empty());

        // Plaintext-only machine advertises capability, omits daemonUpdate when unrequested,
        // enforces verify 403, then stages + accepts.
        coord.known_cloud_workspaces.lock().clear();
        let plain_cap = coord.machine_lifecycle_capability(Some("ws_plain"));
        assert!(plain_cap.can_remote_upgrade);
        assert!(plain_cap.reason.is_none());
        let unreq_status = coord.handle_machine_status(&link, &json!({})).await;
        assert!(unreq_status.get("daemonUpdate").is_none());
        let null_status = coord
            .handle_machine_status(&link, &json!({ "includeDaemonUpdate": true }))
            .await;
        assert_eq!(null_status.get("daemonUpdate"), Some(&Value::Null));

        let (denied, denied_trigger) = coord
            .handle_machine_upgrade(
                &link,
                &json!({
                    "requestId": "u_403",
                    "requesterUserId": "u_owner",
                    "requestToken": "rt_bad",
                    "targetVersion": "latest",
                    "upgrade": { "channel": "nightly" },
                }),
            )
            .await;
        assert_eq!(denied["disposition"], "unauthorized");
        assert!(denied_trigger.is_none());

        *verify_status.lock() = StatusCode::OK;
        // 1. Immediate upgrade queues even while an active session is present.
        coord.active_session_presence.lock().insert(
            ("ws_plain".to_string(), "sess_1".to_string()),
            json!({ "status": "running" }),
        );
        let (accepted, trigger) = coord
            .handle_machine_upgrade(
                &link,
                &json!({
                    "requestId": "u_ok",
                    "requesterUserId": "u_owner",
                    "requestToken": "rt_ok",
                    "targetVersion": "latest",
                    "upgrade": { "switchPolicy": "immediate", "channel": "nightly" }
                }),
            )
            .await;
        assert_eq!(accepted["success"], true);
        assert_eq!(accepted["accepted"], true);
        assert_eq!(accepted["disposition"], "accepted");
        assert_eq!(accepted["currentVersion"], "0.124.0-nightly.1");
        assert_eq!(accepted["targetVersion"], "0.125.0-nightly.1");
        assert!(
            queued.lock().is_empty(),
            "must send response before queueing"
        );
        let trigger = trigger.expect("upgrade trigger");

        let (dup, dup_trigger) = coord
            .handle_machine_upgrade(
                &link,
                &json!({
                    "requestId": "u_dup",
                    "requesterUserId": "u_owner",
                    "requestToken": "rt_dup",
                    "targetVersion": "latest",
                    "upgrade": { "channel": "nightly" },
                }),
            )
            .await;
        assert_eq!(dup["disposition"], "already_pending");
        assert!(dup_trigger.is_none());

        coord
            .execute_prepared_upgrade_trigger(&root_cancel, trigger, Duration::from_millis(10))
            .await;
        {
            let items = queued.lock();
            assert_eq!(items.len(), 1);
            assert_eq!(items[0].operation_id, "u_ok");
            assert_eq!(items[0].sha256_hex, content_sha);
            assert_eq!(items[0].switch_policy, "immediate");
        }
        // Reset pending_restart (in production, the restarted daemon starts with false).
        coord
            .session
            .remote_upgrade_config()
            .4
            .store(false, Ordering::SeqCst);

        // 2. When-idle upgrade records `waiting`, then `failed` on expiry, visible via machine/status.
        let (idle_exp_res, idle_exp_trigger) = coord
            .handle_machine_upgrade(
                &link,
                &json!({
                    "requestId": "u_idle_exp",
                    "requesterUserId": "u_owner",
                    "requestToken": "rt_idle_exp",
                    "targetVersion": "latest",
                    "upgrade": { "switchPolicy": "when-idle", "channel": "nightly" }
                }),
            )
            .await;
        assert_eq!(idle_exp_res["disposition"], "accepted");
        let mut expired_trigger = idle_exp_trigger.expect("when-idle trigger");
        expired_trigger.expires_at_ms = clock.now_epoch_ms().as_u64();
        coord
            .execute_prepared_upgrade_trigger(
                &root_cancel,
                expired_trigger,
                Duration::from_millis(10),
            )
            .await;
        assert_eq!(queued.lock().len(), 1, "expired when-idle must not queue");
        assert!(
            !coord
                .session
                .remote_upgrade_config()
                .4
                .load(Ordering::SeqCst),
            "expired when-idle must clear pending_restart"
        );
        let failed_status = coord
            .handle_machine_status(&link, &json!({ "includeDaemonUpdate": true }))
            .await;
        assert_eq!(failed_status["daemonUpdate"]["phase"], "failed");
        assert_eq!(failed_status["daemonUpdate"]["requestId"], "u_idle_exp");

        // 3. When-idle upgrade exposes `waiting` while busy, then proceeds once idle.
        let (idle_res, idle_trigger) = coord
            .handle_machine_upgrade(
                &link,
                &json!({
                    "requestId": "u_idle_ok",
                    "requesterUserId": "u_owner",
                    "requestToken": "rt_idle_ok",
                    "targetVersion": "latest",
                    "upgrade": { "switchPolicy": "when-idle", "channel": "nightly" }
                }),
            )
            .await;
        assert_eq!(idle_res["disposition"], "accepted");
        let coord_wait = Arc::clone(&coord);
        let cancel_wait = root_cancel.clone();
        let waiter = tokio::spawn(async move {
            coord_wait
                .execute_prepared_upgrade_trigger(
                    &cancel_wait,
                    idle_trigger.expect("when-idle ok trigger"),
                    Duration::from_millis(10),
                )
                .await;
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(
            queued.lock().len(),
            1,
            "when-idle must wait while session is active"
        );
        let waiting_status = coord
            .handle_machine_status(&link, &json!({ "includeDaemonUpdate": true }))
            .await;
        assert_eq!(waiting_status["daemonUpdate"]["phase"], "waiting");
        assert_eq!(waiting_status["daemonUpdate"]["requestId"], "u_idle_ok");
        coord.active_session_presence.lock().clear();
        waiter.await.unwrap();
        assert_eq!(queued.lock().len(), 2);
        assert_eq!(queued.lock()[1].operation_id, "u_idle_ok");

        // 4. Streams machine/status surfaces `rolled-back` and `applied` from runner status hook.
        for phase in ["rolled-back", "applied"] {
            *phase_log.lock() = Some(json!({
                "serviceInstanceId": "m_1",
                "requestId": "u_idle_ok",
                "phase": phase,
                "targetVersion": "0.125.0-nightly.1",
                "previousVersion": "0.124.0-nightly.1",
            }));
            let st = coord
                .handle_machine_status(&link, &json!({ "includeDaemonUpdate": true }))
                .await;
            assert_eq!(st["daemonUpdate"]["phase"], phase);
        }

        // 5. Refused re-check before switch (using executionToken) keeps old daemon, clears
        //    pending_restart, and records `failed`.
        coord
            .session
            .remote_upgrade_config()
            .4
            .store(false, Ordering::SeqCst);
        verify_tokens.lock().clear();
        let (recheck_res, recheck_trigger) = coord
            .handle_machine_upgrade(
                &link,
                &json!({
                    "requestId": "u_recheck_denied",
                    "requesterUserId": "u_owner",
                    "requestToken": "rt_initial",
                    "targetVersion": "latest",
                    "upgrade": { "switchPolicy": "immediate", "channel": "nightly" }
                }),
            )
            .await;
        assert_eq!(recheck_res["disposition"], "accepted");
        *verify_status.lock() = StatusCode::FORBIDDEN;
        coord
            .execute_prepared_upgrade_trigger(
                &root_cancel,
                recheck_trigger.expect("recheck trigger"),
                Duration::from_millis(10),
            )
            .await;
        assert_eq!(
            queued.lock().len(),
            2,
            "refused re-check must not queue upgrade"
        );
        assert!(
            !coord
                .session
                .remote_upgrade_config()
                .4
                .load(Ordering::SeqCst),
            "refused re-check must clear pending_restart"
        );
        assert_eq!(
            *verify_tokens.lock(),
            vec!["rt_initial".to_string(), "exec_tok_recheck".to_string()],
            "re-check must send executionToken from initial verify response"
        );
        let recheck_status = coord
            .handle_machine_status(&link, &json!({ "includeDaemonUpdate": true }))
            .await;
        assert_eq!(recheck_status["daemonUpdate"]["phase"], "failed");
        assert_eq!(
            recheck_status["daemonUpdate"]["requestId"],
            "u_recheck_denied"
        );

        root_cancel.cancel();
        server.abort();
    }
}
