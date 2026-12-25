use crate::e2ee_machine_controller::store::atomic_write_private_file;
use lody_ports::BackendNetworkPolicy;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

pub const MACHINE_IDENTITY_RESTORE_INTENT_FILE: &str = "machine-identity-restore.json";
pub const IDENTITY_RESTORE_BACKUPS_DIR: &str = "identity-restore-backups";
pub const CLI_EXIT_CODE_AUTH_FAILURE: i32 = 2;
pub const CLI_EXIT_CODE_RETRYABLE_STARTUP: i32 = 44;

const RESTORE_TIMEOUT: Duration = Duration::from_secs(15);
static INTENT_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MachineIdentityRestoreIntent {
    pub workspace_id: String,
    pub source_machine_id: String,
    pub target_machine_id: String,
    pub request_id: String,
    pub requester_user_id: String,
}

#[derive(Debug)]
pub struct MachineIdentityRestoreError {
    pub message: String,
    pub retryable: bool,
}

impl MachineIdentityRestoreError {
    fn new(message: impl Into<String>, retryable: bool) -> Self {
        Self {
            message: format!(
                "{} The restore intent and original backup were retained.",
                message.into()
            ),
            retryable,
        }
    }

    pub fn startup_exit_code(&self) -> i32 {
        if self.retryable {
            CLI_EXIT_CODE_RETRYABLE_STARTUP
        } else {
            CLI_EXIT_CODE_AUTH_FAILURE
        }
    }
}

impl std::fmt::Display for MachineIdentityRestoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for MachineIdentityRestoreError {}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RestoreConfirmResponse {
    request_id: String,
    machine_id: String,
}

fn is_valid_request_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 100
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn is_valid_machine_id(value: &str) -> bool {
    !value.is_empty()
        && value.trim() == value
        && value.len() <= 128
        && !value.contains('/')
        && !value.contains('\\')
        && !value.contains("..")
        && !value.chars().any(char::is_control)
}

fn validate_intent(intent: &MachineIdentityRestoreIntent) -> Result<(), String> {
    if intent.workspace_id.is_empty() {
        return Err("Invalid identity restore workspaceId.".to_string());
    }
    if intent.requester_user_id.is_empty() {
        return Err("Invalid identity restore requesterUserId.".to_string());
    }
    if !is_valid_request_id(&intent.request_id) {
        return Err("Invalid identity restore requestId.".to_string());
    }
    if !is_valid_machine_id(&intent.source_machine_id)
        || !is_valid_machine_id(&intent.target_machine_id)
    {
        return Err("Invalid identity restore machineId.".to_string());
    }
    if intent.source_machine_id == intent.target_machine_id {
        return Err("Choose a different machine identity.".to_string());
    }
    Ok(())
}

fn read_optional(path: &Path) -> io::Result<Option<String>> {
    match fs::read_to_string(path) {
        Ok(raw) => Ok(Some(raw)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

fn create_private_dir(dir: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(dir)?;
    }
    Ok(())
}

fn read_credentials_v3_value(
    data_dir: &Path,
) -> Result<(String, Value, String, String, String), String> {
    let raw = fs::read_to_string(data_dir.join("credentials.json"))
        .map_err(|err| format!("Could not read credentials.json: {err}"))?;
    let value: Value =
        serde_json::from_str(&raw).map_err(|err| format!("Invalid credentials.json: {err}"))?;
    let version = value.get("version").and_then(Value::as_u64);
    let token = value
        .get("token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let user_id = value
        .pointer("/user/id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let machine_id = value
        .pointer("/machine/machineId")
        .and_then(Value::as_str)
        .filter(|s| is_valid_machine_id(s))
        .map(ToOwned::to_owned);
    if version != Some(3) {
        return Err("credentials.json must be version 3.".to_string());
    }
    match (token, user_id, machine_id) {
        (Some(token), Some(user_id), Some(machine_id)) => {
            Ok((raw, value, token, user_id, machine_id))
        }
        _ => Err(
            "credentials.json is missing required token, user.id, or machine.machineId."
                .to_string(),
        ),
    }
}

fn parse_intent(raw: &str) -> Result<MachineIdentityRestoreIntent, String> {
    let intent: MachineIdentityRestoreIntent = serde_json::from_str(raw)
        .map_err(|err| format!("Invalid identity restore intent: {err}"))?;
    validate_intent(&intent)?;
    Ok(intent)
}

pub fn intent_file_path(data_dir: &Path) -> PathBuf {
    data_dir.join(MACHINE_IDENTITY_RESTORE_INTENT_FILE)
}

/// Exclusively publishes an identity restore intent for the next daemon start.
/// Returns `Ok(true)` when newly written, `Ok(false)` when the identical intent is already pending.
pub fn prepare_machine_identity_restore(
    data_dir: &Path,
    intent: &MachineIdentityRestoreIntent,
) -> Result<bool, String> {
    validate_intent(intent)?;
    let (_, _, _, user_id, machine_id) = read_credentials_v3_value(data_dir)?;
    if user_id != intent.requester_user_id || machine_id != intent.source_machine_id {
        return Err("The signed-in machine identity changed.".to_string());
    }
    let file = intent_file_path(data_dir);
    if let Some(existing_raw) = read_optional(&file)
        .map_err(|err| format!("Could not read pending restore intent: {err}"))?
    {
        let existing = parse_intent(&existing_raw)?;
        if &existing != intent {
            return Err(
                "Another machine identity restore is pending. Restart the daemon to finish it."
                    .to_string(),
            );
        }
        return Ok(false);
    }

    let encoded = serde_json::to_vec(intent)
        .map_err(|err| format!("Could not encode identity restore intent: {err}"))?;
    let temp = data_dir.join(format!(
        "{MACHINE_IDENTITY_RESTORE_INTENT_FILE}.{}-{}.tmp",
        std::process::id(),
        INTENT_TMP_SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    atomic_write_private_file(&temp, &encoded)
        .map_err(|err| format!("Could not write temporary restore intent: {err}"))?;

    let link_res = fs::hard_link(&temp, &file);
    if let Err(err) = fs::remove_file(&temp) {
        lody_telemetry::tracing::debug!(error = %err, "failed to remove temporary restore intent");
    }
    match link_res {
        Ok(()) => Ok(true),
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
            if let Some(winner_raw) = read_optional(&file)
                .map_err(|read_err| format!("Could not read pending restore intent: {read_err}"))?
            {
                let winner = parse_intent(&winner_raw)?;
                if &winner == intent {
                    return Ok(false);
                }
                return Err(
                    "Another machine identity restore is pending. Restart the daemon to finish it."
                        .to_string(),
                );
            }
            Err(format!("Could not publish identity restore intent: {err}"))
        }
        Err(err) => Err(format!("Could not publish identity restore intent: {err}")),
    }
}

/// Removes only the intent owned by `request_id` when a session raced the final check.
pub fn cancel_prepared_machine_identity_restore(
    data_dir: &Path,
    request_id: &str,
) -> Result<(), String> {
    let file = intent_file_path(data_dir);
    let Some(raw) = read_optional(&file)
        .map_err(|err| format!("Could not read pending restore intent: {err}"))?
    else {
        return Ok(());
    };
    let existing = parse_intent(&raw)?;
    if existing.request_id != request_id {
        return Err("Another restore owns this intent.".to_string());
    }
    fs::remove_file(&file).map_err(|err| format!("Could not remove restore intent: {err}"))
}

fn write_backup_if_missing(
    backup_dir: &Path,
    data_dir: &Path,
    raw_credentials: &str,
    current_machine_id: &str,
    source_machine_id: &str,
) -> Result<(), MachineIdentityRestoreError> {
    let backup_credentials = backup_dir.join("credentials.json");
    let has_backup = read_optional(&backup_credentials)
        .map_err(|err| {
            MachineIdentityRestoreError::new(
                format!("Could not inspect identity restore backup: {err}"),
                false,
            )
        })?
        .is_some();
    if has_backup {
        return Ok(());
    }
    if current_machine_id != source_machine_id {
        return Err(MachineIdentityRestoreError::new(
            "Identity restore backup is missing.",
            false,
        ));
    }
    create_private_dir(backup_dir).map_err(|err| {
        MachineIdentityRestoreError::new(
            format!("Could not create identity restore backup directory: {err}"),
            false,
        )
    })?;
    atomic_write_private_file(&backup_credentials, raw_credentials.as_bytes()).map_err(|err| {
        MachineIdentityRestoreError::new(
            format!("Could not write credentials backup: {err}"),
            false,
        )
    })?;
    if let Ok(Some(raw_machine_id)) = read_optional(&data_dir.join("machine-id")) {
        atomic_write_private_file(&backup_dir.join("machine-id"), raw_machine_id.as_bytes())
            .map_err(|err| {
                MachineIdentityRestoreError::new(
                    format!("Could not write machine-id backup: {err}"),
                    false,
                )
            })?;
    }
    Ok(())
}

/// Applies any pending `machine-identity-restore.json` before auth or workspace startup.
/// Returns `Ok(Some(target_machine_id))` when a restore completed, or `Ok(None)` when none was pending.
pub fn apply_pending_machine_identity_restore(
    data_dir: &Path,
    site_url: Option<&str>,
    network: &BackendNetworkPolicy,
    read_only: bool,
) -> Result<Option<String>, MachineIdentityRestoreError> {
    let file = intent_file_path(data_dir);
    let Some(raw_intent) = read_optional(&file).map_err(|err| {
        MachineIdentityRestoreError::new(
            format!("Could not read pending restore intent: {err}"),
            false,
        )
    })?
    else {
        return Ok(None);
    };
    if read_only {
        return Err(MachineIdentityRestoreError::new(
            "A pending machine identity restore must finish before a managed update.",
            false,
        ));
    }
    let intent =
        parse_intent(&raw_intent).map_err(|err| MachineIdentityRestoreError::new(err, false))?;
    let (raw_credentials, mut credentials_value, token, user_id, machine_id) =
        read_credentials_v3_value(data_dir)
            .map_err(|err| MachineIdentityRestoreError::new(err, false))?;
    if user_id != intent.requester_user_id
        || (machine_id != intent.source_machine_id && machine_id != intent.target_machine_id)
    {
        return Err(MachineIdentityRestoreError::new(
            "Pending identity restore belongs to another signed-in machine.",
            false,
        ));
    }
    let site_url = site_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            MachineIdentityRestoreError::new(
                "Machine identity restore requires the cloud auth service.",
                false,
            )
        })?;

    let backup_dir = data_dir
        .join(IDENTITY_RESTORE_BACKUPS_DIR)
        .join(&intent.request_id);
    write_backup_if_missing(
        &backup_dir,
        data_dir,
        &raw_credentials,
        &machine_id,
        &intent.source_machine_id,
    )?;

    let client = crate::build_http_client(network).map_err(|err| {
        MachineIdentityRestoreError::new(
            format!("Identity restore HTTP client unavailable: {}", err.message),
            true,
        )
    })?;
    let url = format!(
        "{}/api/machine-lifecycle/restore-identity",
        site_url.trim_end_matches('/')
    );
    let response = client
        .post(url)
        .bearer_auth(&token)
        .timeout(RESTORE_TIMEOUT)
        .json(&intent)
        .send()
        .map_err(|_| {
            MachineIdentityRestoreError::new(
                "Identity restore confirmation is temporarily unavailable.",
                true,
            )
        })?;
    let status = response.status().as_u16();
    if !response.status().is_success() {
        let retryable = status >= 500 || status == 408 || status == 429;
        return Err(MachineIdentityRestoreError::new(
            format!("Machine identity restore was not confirmed ({status})."),
            retryable,
        ));
    }
    let committed: RestoreConfirmResponse = response.json().map_err(|_| {
        MachineIdentityRestoreError::new("Identity restore confirmation was unreadable.", true)
    })?;
    if committed.request_id != intent.request_id || committed.machine_id != intent.target_machine_id
    {
        return Err(MachineIdentityRestoreError::new(
            "Machine identity restore response did not match the accepted request.",
            false,
        ));
    }

    let Some(machine_obj) = credentials_value
        .get_mut("machine")
        .and_then(Value::as_object_mut)
    else {
        return Err(MachineIdentityRestoreError::new(
            "credentials.json is missing machine object.",
            false,
        ));
    };
    machine_obj.insert(
        "machineId".to_string(),
        Value::String(intent.target_machine_id.clone()),
    );
    let updated_credentials = serde_json::to_vec_pretty(&credentials_value).map_err(|err| {
        MachineIdentityRestoreError::new(format!("Could not encode credentials.json: {err}"), false)
    })?;
    atomic_write_private_file(&data_dir.join("credentials.json"), &updated_credentials).map_err(
        |err| {
            MachineIdentityRestoreError::new(
                format!("Could not write updated credentials.json: {err}"),
                false,
            )
        },
    )?;
    atomic_write_private_file(
        &data_dir.join("machine-id"),
        intent.target_machine_id.as_bytes(),
    )
    .map_err(|err| {
        MachineIdentityRestoreError::new(
            format!("Could not write updated machine-id: {err}"),
            false,
        )
    })?;
    fs::rename(&file, backup_dir.join("completed.json")).map_err(|err| {
        MachineIdentityRestoreError::new(
            format!("Could not archive completed restore intent: {err}"),
            false,
        )
    })?;
    Ok(Some(intent.target_machine_id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::post;
    use axum::{Json, Router};
    use reqwest::StatusCode;
    use serde_json::json;
    use std::sync::Arc;
    use std::sync::atomic::AtomicU16;
    use tokio::net::TcpListener;

    fn write_creds(dir: &Path, user_id: &str, machine_id: &str, token: &str) -> String {
        let raw = serde_json::to_string_pretty(&json!({
            "version": 3,
            "token": token,
            "user": { "id": user_id, "email": "owner@example.com" },
            "machine": { "machineId": machine_id, "machineName": "Desk" },
            "extraField": "keep-me",
        }))
        .unwrap();
        fs::write(dir.join("credentials.json"), &raw).unwrap();
        fs::write(dir.join("machine-id"), machine_id).unwrap();
        raw
    }

    fn sample_intent(req_id: &str) -> MachineIdentityRestoreIntent {
        MachineIdentityRestoreIntent {
            workspace_id: "ws_1".to_string(),
            source_machine_id: "m_old".to_string(),
            target_machine_id: "m_new".to_string(),
            request_id: req_id.to_string(),
            requester_user_id: "u_owner".to_string(),
        }
    }

    fn spawn_restore_server(
        status: Arc<AtomicU16>,
        echo_target: Arc<parking_lot::Mutex<Option<String>>>,
    ) -> (String, std::thread::JoinHandle<()>) {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let handle = std::thread::spawn(move || {
            rt.block_on(async move {
                let app = Router::new().route(
                    "/api/machine-lifecycle/restore-identity",
                    post(move |Json(body): Json<Value>| {
                        let status = Arc::clone(&status);
                        let echo_target = Arc::clone(&echo_target);
                        async move {
                            let code = StatusCode::from_u16(status.load(Ordering::SeqCst)).unwrap();
                            if !code.is_success() {
                                return (code, Json(json!({ "error": "nope" })));
                            }
                            let mid = echo_target.lock().clone().unwrap_or_else(|| {
                                body["targetMachineId"].as_str().unwrap_or("").to_string()
                            });
                            (
                                code,
                                Json(json!({
                                    "requestId": body["requestId"],
                                    "machineId": mid,
                                })),
                            )
                        }
                    }),
                );
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let addr = listener.local_addr().unwrap();
                tx.send(format!("http://{addr}")).unwrap();
                drop(axum::serve(listener, app).await);
            });
        });
        (rx.recv().unwrap(), handle)
    }

    #[test]
    fn network_failure_keeps_intent_and_backup_then_retry_succeeds() {
        let tmp = tempfile::tempdir().unwrap();
        let raw_before = write_creds(tmp.path(), "u_owner", "m_old", "tok_1");
        let intent = sample_intent("req-retry-1");

        assert!(prepare_machine_identity_restore(tmp.path(), &intent).unwrap());
        assert!(!prepare_machine_identity_restore(tmp.path(), &intent).unwrap());

        // 1. Unreachable port simulates dropped network -> retryable exit 44, intent & backup kept.
        let dead_url = "http://127.0.0.1:1";
        let err = apply_pending_machine_identity_restore(
            tmp.path(),
            Some(dead_url),
            &BackendNetworkPolicy::default(),
            false,
        )
        .unwrap_err();
        assert!(err.retryable);
        assert_eq!(err.startup_exit_code(), CLI_EXIT_CODE_RETRYABLE_STARTUP);
        assert!(intent_file_path(tmp.path()).exists());
        let backup_dir = tmp
            .path()
            .join(IDENTITY_RESTORE_BACKUPS_DIR)
            .join(&intent.request_id);
        assert_eq!(
            fs::read_to_string(backup_dir.join("credentials.json")).unwrap(),
            raw_before
        );
        assert_eq!(
            fs::read_to_string(backup_dir.join("machine-id")).unwrap(),
            "m_old"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&backup_dir).unwrap().permissions().mode() & 0o777,
                0o700
            );
            assert_eq!(
                fs::metadata(backup_dir.join("credentials.json"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }

        // 2. Retry against live mock server succeeds, switches both files, preserves extra fields.
        let status = Arc::new(AtomicU16::new(200));
        let echo_target = Arc::new(parking_lot::Mutex::new(None));
        let (origin, _srv) = spawn_restore_server(status, echo_target);

        let restored = apply_pending_machine_identity_restore(
            tmp.path(),
            Some(&origin),
            &BackendNetworkPolicy::default(),
            false,
        )
        .unwrap();
        assert_eq!(restored.as_deref(), Some("m_new"));
        let updated: Value =
            serde_json::from_str(&fs::read_to_string(tmp.path().join("credentials.json")).unwrap())
                .unwrap();
        assert_eq!(updated["machine"]["machineId"], "m_new");
        assert_eq!(updated["extraField"], "keep-me");
        assert_eq!(
            fs::read_to_string(tmp.path().join("machine-id")).unwrap(),
            "m_new"
        );
        assert!(!intent_file_path(tmp.path()).exists());
        assert!(backup_dir.join("completed.json").exists());
        // Original backup stays intact.
        assert_eq!(
            fs::read_to_string(backup_dir.join("credentials.json")).unwrap(),
            raw_before
        );
    }

    #[test]
    fn refuses_changed_account_changed_machine_mismatch_response_and_readonly() {
        let tmp = tempfile::tempdir().unwrap();
        write_creds(tmp.path(), "u_owner", "m_old", "tok_1");
        let intent = sample_intent("req-refuse-1");
        assert!(prepare_machine_identity_restore(tmp.path(), &intent).unwrap());

        // Read-only candidate health check refuses without mutating.
        let err = apply_pending_machine_identity_restore(
            tmp.path(),
            Some("http://127.0.0.1:1"),
            &BackendNetworkPolicy::default(),
            true,
        )
        .unwrap_err();
        assert!(!err.retryable);
        assert_eq!(err.startup_exit_code(), CLI_EXIT_CODE_AUTH_FAILURE);

        // Changed signed-in account is refused.
        write_creds(tmp.path(), "u_other", "m_old", "tok_2");
        let err = apply_pending_machine_identity_restore(
            tmp.path(),
            Some("http://127.0.0.1:1"),
            &BackendNetworkPolicy::default(),
            false,
        )
        .unwrap_err();
        assert!(!err.retryable);
        assert_eq!(err.startup_exit_code(), CLI_EXIT_CODE_AUTH_FAILURE);
        assert!(intent_file_path(tmp.path()).exists());

        // Changed current machine id is refused.
        write_creds(tmp.path(), "u_owner", "m_third", "tok_1");
        let err = apply_pending_machine_identity_restore(
            tmp.path(),
            Some("http://127.0.0.1:1"),
            &BackendNetworkPolicy::default(),
            false,
        )
        .unwrap_err();
        assert!(!err.retryable);
        assert!(intent_file_path(tmp.path()).exists());

        // Mismatched response machineId is refused as non-retryable.
        write_creds(tmp.path(), "u_owner", "m_old", "tok_1");
        let status = Arc::new(AtomicU16::new(200));
        let echo_target = Arc::new(parking_lot::Mutex::new(Some("m_wrong".to_string())));
        let (origin, _srv) = spawn_restore_server(Arc::clone(&status), echo_target);
        let err = apply_pending_machine_identity_restore(
            tmp.path(),
            Some(&origin),
            &BackendNetworkPolicy::default(),
            false,
        )
        .unwrap_err();
        assert!(!err.retryable);
        assert_eq!(err.startup_exit_code(), CLI_EXIT_CODE_AUTH_FAILURE);
        assert_eq!(
            fs::read_to_string(tmp.path().join("machine-id")).unwrap(),
            "m_old"
        );
        assert!(intent_file_path(tmp.path()).exists());

        // Explicit HTTP 403 is non-retryable; 503 is retryable.
        status.store(403, Ordering::SeqCst);
        let err = apply_pending_machine_identity_restore(
            tmp.path(),
            Some(&origin),
            &BackendNetworkPolicy::default(),
            false,
        )
        .unwrap_err();
        assert!(!err.retryable);
        assert_eq!(err.startup_exit_code(), CLI_EXIT_CODE_AUTH_FAILURE);

        status.store(503, Ordering::SeqCst);
        let err = apply_pending_machine_identity_restore(
            tmp.path(),
            Some(&origin),
            &BackendNetworkPolicy::default(),
            false,
        )
        .unwrap_err();
        assert!(err.retryable);
        assert_eq!(err.startup_exit_code(), CLI_EXIT_CODE_RETRYABLE_STARTUP);
    }

    #[test]
    fn refuses_conflicting_intent_and_cancels_matching_intent_only() {
        let tmp = tempfile::tempdir().unwrap();
        write_creds(tmp.path(), "u_owner", "m_old", "tok_1");
        let first = sample_intent("req-1");
        let second = sample_intent("req-2");
        assert!(prepare_machine_identity_restore(tmp.path(), &first).unwrap());
        assert!(prepare_machine_identity_restore(tmp.path(), &second).is_err());
        assert!(cancel_prepared_machine_identity_restore(tmp.path(), "req-other").is_err());
        assert!(intent_file_path(tmp.path()).exists());
        cancel_prepared_machine_identity_restore(tmp.path(), "req-1").unwrap();
        assert!(!intent_file_path(tmp.path()).exists());
    }
}
