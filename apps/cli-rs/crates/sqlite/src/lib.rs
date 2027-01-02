#![forbid(unsafe_code)]

pub mod automation;
pub mod bot_triggers;
pub mod e2ee_derivation_quota;
pub mod e2ee_realtime_journal;
pub mod e2ee_wipe_fence;
pub mod identity;
pub mod lease;
mod operations;
pub mod pr_poller;
pub mod schedule;

pub use automation::{
    AUTOMATION_SCHEMA_VERSION, SqliteAutomationStore, automation_identity_json,
    automation_workspace_storage_key,
};
pub use bot_triggers::{BOT_CONNECTOR_SCHEMA_VERSION, SqliteBotTriggerStore};
pub use e2ee_derivation_quota::{
    DEFAULT_MEMBER_DERIVATION_CAP, MemberDerivationQuotaReservation, MemberDerivationScope,
    SqliteMemberDerivationQuotaStore,
};
pub use e2ee_realtime_journal::{
    REALTIME_CLOCK_SKEW_LIMIT_MS, REALTIME_JOURNAL_SCHEMA_VERSION, RealtimeJournalClaimOutcome,
    RealtimeJournalClaimRequest, RealtimeJournalEntry, RealtimeJournalEntryState,
    RealtimeJournalKey, SqliteRealtimeJournalStore,
};
pub use e2ee_wipe_fence::{E2eeWipeFenceStore, PendingWipeRecord, RemovedTombstone};
pub use identity::{
    HardwareProbeFn, HardwareProbeResult, LocalMachineIdentityStore, MachineIdentityConfig,
    compute_host_fingerprint_hash, generate_random_uuid_v4, normalize_hardware_id,
    parse_macos_platform_uuid, parse_windows_machine_guid, resolve_linux_machine_id,
};
pub use lease::FileStorageLease;
use lody_ports::{
    AdmissionVerdict, AdmittedTurnInput, CustomCommandSpec, DelegatedResultRecord, InboxCategory,
    InboxStorePort, OperationItemStatus, PortError, PortErrorKind, PortResult, SessionId,
    SubmissionStage, TurnId, UnreadCompletedItemSummary, UserId, WorkspaceId, format_iso_millis,
};
use parking_lot::Mutex;
pub use pr_poller::SqlitePrPollerStore;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
pub use schedule::SqliteScheduleLedgerStore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

pub fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

#[derive(Debug, Clone)]
pub struct SqliteDataLayout {
    pub data_dir: PathBuf,
    pub machine_id: String,
}

impl SqliteDataLayout {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self::with_machine_id(data_dir, "local")
    }

    pub fn with_machine_id(data_dir: impl Into<PathBuf>, machine_id: impl Into<String>) -> Self {
        Self {
            data_dir: data_dir.into(),
            machine_id: machine_id.into(),
        }
    }

    pub fn operations_db(&self) -> PathBuf {
        let machine_key = &sha256_hex(&self.machine_id)[..24];
        self.data_dir
            .join("orchestration")
            .join(machine_key)
            .join("operations.sqlite3")
    }

    pub fn schedules_db(&self) -> PathBuf {
        self.data_dir.join("schedules.sqlite")
    }

    pub fn pr_poller_db(&self) -> PathBuf {
        self.data_dir.join("pr-poller-state.sqlite3")
    }

    pub fn automation_workspace_db(&self, workspace_storage_key: &str) -> PathBuf {
        self.data_dir
            .join("automations")
            .join(format!("{workspace_storage_key}.sqlite"))
    }

    pub fn automation_db_for_workspace(&self, machine_id: &str, workspace_id: &str) -> PathBuf {
        let key = automation_workspace_storage_key(machine_id, workspace_id);
        self.automation_workspace_db(&key)
    }

    pub fn bot_triggers_db_for_workspace(&self, machine_id: &str, workspace_id: &str) -> PathBuf {
        let key = automation_workspace_storage_key(machine_id, workspace_id);
        let prefix = &key[..24.min(key.len())];
        self.data_dir
            .join("automations")
            .join(format!("bot-triggers-{prefix}.sqlite"))
    }

    pub fn automation_run_logs_dir(&self, machine_id: &str, workspace_id: &str) -> PathBuf {
        let key = automation_workspace_storage_key(machine_id, workspace_id);
        self.data_dir.join("automations").join("runs").join(key)
    }

    pub fn e2ee_dir(&self) -> PathBuf {
        self.data_dir.join("e2ee")
    }

    pub fn e2ee_realtime_journal_db(&self) -> PathBuf {
        self.e2ee_dir().join("realtime-journal.sqlite3")
    }

    pub fn e2ee_derivation_quota_db(&self) -> PathBuf {
        self.e2ee_dir().join("derivation-quota.sqlite3")
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredBatchConfigWrite<'a> {
    prompt: &'a str,
    agent_type: &'a str,
    adapter_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    custom_acp: &'a Option<CustomCommandSpec>,
    #[serde(skip_serializing_if = "<[String]>::is_empty")]
    mcp_server_ids: &'a [String],
    chain_depth: i64,
    signed_intent_verified: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    signature_hex: &'a Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct StoredBatchConfigRead {
    prompt: Option<String>,
    prompt_text: Option<String>,
    #[serde(rename = "agentType")]
    agent_type: Option<String>,
    #[serde(rename = "adapterId")]
    adapter_id_camel: Option<String>,
    adapter_id: Option<String>,
    #[serde(rename = "agentConfigId")]
    agent_config_id: Option<String>,
    #[serde(rename = "customAcp")]
    custom_acp_camel: Option<CustomCommandSpec>,
    custom_acp: Option<CustomCommandSpec>,
    #[serde(rename = "mcpServerIds")]
    mcp_server_ids: Vec<String>,
    #[serde(rename = "signedIntentVerified")]
    signed_intent_verified_camel: Option<bool>,
    signed_intent_verified: Option<bool>,
    #[serde(rename = "signatureHex")]
    signature_hex_camel: Option<String>,
    signature_hex: Option<String>,
}

impl StoredBatchConfigRead {
    fn into_parts(
        self,
    ) -> (
        String,
        String,
        Option<CustomCommandSpec>,
        bool,
        Option<String>,
    ) {
        let prompt_text = self.prompt.or(self.prompt_text).unwrap_or_default();
        let adapter_id = self
            .adapter_id_camel
            .or(self.agent_type)
            .or(self.adapter_id)
            .or(self.agent_config_id)
            .unwrap_or_else(|| "default".to_string());
        let custom_acp = self.custom_acp_camel.or(self.custom_acp);
        let signed_intent_verified = self
            .signed_intent_verified_camel
            .or(self.signed_intent_verified)
            .unwrap_or(false);
        let signature_hex = self.signature_hex_camel.or(self.signature_hex);
        (
            prompt_text,
            adapter_id,
            custom_acp,
            signed_intent_verified,
            signature_hex,
        )
    }
}

const SYNTHETIC_TURN_RESULT_OP_PREFIX: &str = "__lody_turn:";

pub struct SqliteStore {
    layout: SqliteDataLayout,
    conn: Mutex<Connection>,
    clock: Option<std::sync::Arc<dyn lody_ports::ClockPort>>,
}

impl SqliteStore {
    pub fn with_clock(mut self, clock: std::sync::Arc<dyn lody_ports::ClockPort>) -> Self {
        self.clock = Some(clock);
        self
    }

    fn current_epoch_ms(&self, conn: &Connection) -> PortResult<i64> {
        if let Some(clock) = &self.clock {
            return Ok(i64::try_from(clock.now_epoch_ms().as_u64()).unwrap_or(i64::MAX));
        }
        sql_epoch_ms(conn)
    }
}

fn sql_epoch_ms(conn: &Connection) -> PortResult<i64> {
    conn.query_row(
        "SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER)",
        [],
        |r| r.get(0),
    )
    .map_err(map_sql_err)
}

#[cfg_attr(not(unix), allow(unused_variables))]
pub(crate) fn restrict_private_db_files(db_path: &Path) {
    #[cfg(unix)]
    {
        use lody_telemetry::ResultObserveExt as _;
        use std::os::unix::fs::PermissionsExt;
        if let Some(parent) = db_path.parent() {
            fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
                .log_debug_if_err("sqlite_db.chmod_dir");
        }
        fs::set_permissions(db_path, fs::Permissions::from_mode(0o600))
            .log_debug_if_err("sqlite_db.chmod_file");
        let base = db_path.as_os_str();
        for suffix in ["-wal", "-shm", "-journal"] {
            let mut sidecar = base.to_os_string();
            sidecar.push(suffix);
            let sidecar_path = PathBuf::from(sidecar);
            if sidecar_path.exists() {
                fs::set_permissions(&sidecar_path, fs::Permissions::from_mode(0o600))
                    .log_debug_if_err("sqlite_db.chmod_sidecar");
            }
        }
    }
}

struct InterruptedBatchRow {
    batch_id: String,
    workspace_id: String,
    session_id: String,
    input_id: String,
    state: String,
    uncertain_fenced_or_external: bool,
}

struct ActiveSessionRow {
    workspace_id: String,
    session_id: String,
    user_id: String,
    active_execution: Option<String>,
    active_input: Option<String>,
}

fn recover_interrupted_inbox_batches(conn: &mut Connection) -> PortResult<()> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let interrupted: Vec<InterruptedBatchRow> = {
        let mut stmt = tx
            .prepare(
                "SELECT b.batch_id,
                        b.workspace_id,
                        b.session_id,
                        b.input_id,
                        b.state,
                        (
                            EXISTS(
                                SELECT 1 FROM inbox_sessions s
                                WHERE s.workspace_id = b.workspace_id
                                  AND s.session_id = b.session_id
                                  AND (
                                      s.blocked != 0
                                      OR (
                                          s.active_execution IS NOT NULL
                                          AND (
                                              s.active_input = b.input_id
                                              OR s.active_input IS NULL
                                              OR b.kind = 'automatic'
                                          )
                                      )
                                  )
                            )
                            OR EXISTS(
                                SELECT 1 FROM inbox_resources r
                                WHERE r.workspace_id = b.workspace_id
                                  AND r.session_id = b.session_id
                                  AND r.state = 'active'
                            )
                            OR EXISTS(
                                SELECT 1 FROM inbox_intents t
                                WHERE t.batch_id = b.batch_id
                                  AND t.state IN ('pending', 'prepared')
                            )
                            -- TS `deactivate()` sets `inbox_modes.owner = ''` without clearing ownership;
                            -- only Rust's own `'lodyd'` fallback batch (matching `batch:<ws>:<sid>:<input>`
                            -- and an active matching `inbox_inputs` row, including native Schedule `'automatic'`)
                            -- may recover across a deactivated empty owner.
                            OR EXISTS(
                                SELECT 1 FROM inbox_modes m
                                WHERE m.workspace_id = b.workspace_id
                                  AND (
                                      b.owner = ''
                                      OR (
                                          m.owner <> b.owner
                                          AND NOT (
                                              m.owner = ''
                                              AND b.owner = 'lodyd'
                                              AND b.batch_id = (
                                                  'batch:' || b.workspace_id || ':' || b.session_id || ':' || b.input_id
                                              )
                                              AND b.kind IN ('human', 'task', 'automatic', 'automation')
                                              AND i.kind = b.kind
                                          )
                                      )
                                  )
                            )
                        ) AS uncertain_fenced_or_external
                 FROM inbox_batches b
                 LEFT JOIN inbox_inputs i
                   ON i.workspace_id = b.workspace_id
                  AND i.session_id = b.session_id
                  AND i.input_id = b.input_id
                 WHERE b.state IN ('submitting', 'submitted')
                   AND COALESCE(i.canceled, 0) = 0
                   AND COALESCE(i.finished, 0) = 0",
            )
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map([], |r| {
                Ok(InterruptedBatchRow {
                    batch_id: r.get(0)?,
                    workspace_id: r.get(1)?,
                    session_id: r.get(2)?,
                    input_id: r.get(3)?,
                    state: r.get(4)?,
                    uncertain_fenced_or_external: r.get::<_, i64>(5)? != 0,
                })
            })
            .map_err(map_sql_err)?;
        let mut collected = Vec::new();
        for row in rows {
            collected.push(row.map_err(map_sql_err)?);
        }
        collected
    };

    for row in interrupted {
        if row.state == "submitting" && !row.uncertain_fenced_or_external {
            tx.execute(
                "UPDATE inbox_batches SET state = 'prepared'
                 WHERE batch_id = ?1 AND state = 'submitting'",
                params![&row.batch_id],
            )
            .map_err(map_sql_err)?;
        } else {
            tx.execute(
                "UPDATE inbox_batches
                 SET state = 'unknown',
                     cause = COALESCE(cause, 'Previous owner exited without a final receipt')
                 WHERE batch_id = ?1 AND state = ?2",
                params![&row.batch_id, &row.state],
            )
            .map_err(map_sql_err)?;
            tx.execute(
                "UPDATE inbox_inputs SET finished = 1
                 WHERE workspace_id = ?1 AND session_id = ?2 AND input_id = ?3 AND finished = 0",
                params![&row.workspace_id, &row.session_id, &row.input_id],
            )
            .map_err(map_sql_err)?;
            tx.execute(
                "UPDATE inbox_results
                 SET consumed = 1,
                     consumed_at = COALESCE(consumed_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                 WHERE claim = ?1 AND consumed = 0",
                params![&row.batch_id],
            )
            .map_err(map_sql_err)?;
            tx.execute(
                "UPDATE inbox_intents
                 SET state = 'settled'
                 WHERE batch_id = ?1 AND state = 'prepared'",
                params![&row.batch_id],
            )
            .map_err(map_sql_err)?;
        }
    }

    // Mirror TS `activate()` cleanup for interrupted active executions on `inbox_sessions`.
    let active_sessions: Vec<ActiveSessionRow> = {
        let mut stmt = tx
            .prepare(
                "SELECT workspace_id, session_id, user_id, active_execution, active_input
                 FROM inbox_sessions
                 WHERE active_execution IS NOT NULL OR blocked != 0",
            )
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map([], |r| {
                Ok(ActiveSessionRow {
                    workspace_id: r.get(0)?,
                    session_id: r.get(1)?,
                    user_id: r.get(2)?,
                    active_execution: r.get(3)?,
                    active_input: r.get(4)?,
                })
            })
            .map_err(map_sql_err)?;
        let mut collected = Vec::new();
        for row in rows {
            collected.push(row.map_err(map_sql_err)?);
        }
        collected
    };

    for row in active_sessions {
        let workspace_id = row.workspace_id;
        let session_id = row.session_id;
        let user_id = row.user_id;
        let active_execution = row.active_execution;
        let active_input = row.active_input;
        if let Some(ref input_id) = active_input {
            tx.execute(
                "UPDATE inbox_results
                 SET claim = NULL
                 WHERE claim IN (
                     SELECT batch_id FROM inbox_batches
                     WHERE workspace_id = ?1 AND session_id = ?2 AND input_id = ?3 AND state = 'prepared'
                 )",
                params![&workspace_id, &session_id, input_id],
            )
            .map_err(map_sql_err)?;
            tx.execute(
                "UPDATE inbox_batches
                 SET state = 'superseded'
                 WHERE workspace_id = ?1 AND session_id = ?2 AND input_id = ?3 AND state = 'prepared'",
                params![&workspace_id, &session_id, input_id],
            )
            .map_err(map_sql_err)?;
            tx.execute(
                "UPDATE inbox_intents
                 SET state = 'superseded'
                 WHERE batch_id IN (
                     SELECT batch_id FROM inbox_batches
                     WHERE workspace_id = ?1 AND session_id = ?2 AND input_id = ?3 AND state = 'superseded'
                 ) AND state = 'prepared'",
                params![&workspace_id, &session_id, input_id],
            )
            .map_err(map_sql_err)?;
            tx.execute(
                "UPDATE inbox_inputs SET finished = 1
                 WHERE workspace_id = ?1 AND session_id = ?2 AND input_id = ?3 AND finished = 0",
                params![&workspace_id, &session_id, input_id],
            )
            .map_err(map_sql_err)?;
        }
        if let Some(ref exec_id) = active_execution {
            let wm: i64 = tx
                .query_row(
                    "SELECT COALESCE(MAX(sequence), 0)
                     FROM inbox_results
                     WHERE workspace_id = ?1 AND session_id = ?2 AND user_id = ?3",
                    params![&workspace_id, &session_id, &user_id],
                    |r| r.get(0),
                )
                .map_err(map_sql_err)?;
            tx.execute(
                "INSERT OR IGNORE INTO inbox_releases
                 (workspace_id, session_id, user_id, execution_id, outcome, watermark)
                 VALUES (?1, ?2, ?3, ?4, 'failed', ?5)",
                params![&workspace_id, &session_id, &user_id, exec_id, wm],
            )
            .map_err(map_sql_err)?;
        }
        tx.execute(
            "UPDATE inbox_sessions
             SET blocked = 0, active_execution = NULL, active_input = NULL, revision = revision + 1
             WHERE workspace_id = ?1 AND session_id = ?2 AND user_id = ?3
               AND (active_execution IS NOT NULL OR blocked != 0)",
            params![&workspace_id, &session_id, &user_id],
        )
        .map_err(map_sql_err)?;
    }

    tx.commit().map_err(map_sql_err)?;
    Ok(())
}

fn ensure_sqlite_column(
    conn: &Connection,
    table: &str,
    column: &str,
    definition: &str,
) -> PortResult<()> {
    let pragma = format!("PRAGMA table_info({table});");
    let mut stmt = conn.prepare(&pragma).map_err(map_sql_err)?;
    let exists = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(map_sql_err)?
        .any(|r| r.is_ok_and(|name| name == column));
    drop(stmt);
    if !exists {
        let alter = format!("ALTER TABLE {table} ADD COLUMN {column} {definition};");
        conn.execute_batch(&alter).map_err(map_sql_err)?;
    }
    Ok(())
}

pub(crate) fn allocate_inbox_result_sequence(tx: &rusqlite::Transaction<'_>) -> PortResult<i64> {
    let max_result_seq: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(sequence), 0) FROM inbox_results",
            [],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    let has_meta: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'orchestration_meta'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    let meta_seq: i64 = if has_meta.is_some() {
        tx.query_row(
            "SELECT COALESCE(CAST(value AS INTEGER), 0)
             FROM orchestration_meta WHERE key = 'inbox_sequence'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?
        .unwrap_or(0)
    } else {
        0
    };
    let next_seq = max_result_seq.max(meta_seq).saturating_add(1);
    if has_meta.is_some() {
        tx.execute(
            "INSERT INTO orchestration_meta(key, value) VALUES ('inbox_sequence', ?1)
             ON CONFLICT(key) DO UPDATE SET value = CAST(?2 AS TEXT)",
            params![next_seq.to_string(), next_seq],
        )
        .map_err(map_sql_err)?;
    }
    Ok(next_seq)
}

fn ensure_inbox_session_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    session_id: &str,
    user_id: &str,
) -> PortResult<(i64, i64)> {
    tx.execute(
        "INSERT OR IGNORE INTO inbox_sessions
         (workspace_id, session_id, user_id, paused, last_chain_depth)
         SELECT ?1, ?2, ?3, COALESCE(MAX(paused), 0), COALESCE(MAX(last_chain_depth), 0)
         FROM inbox_sessions
         WHERE workspace_id = ?1 AND session_id = ?2",
        params![workspace_id, session_id, user_id],
    )
    .map_err(map_sql_err)?;
    tx.query_row(
        "SELECT revision, last_chain_depth
         FROM inbox_sessions
         WHERE workspace_id = ?1 AND session_id = ?2 AND user_id = ?3",
        params![workspace_id, session_id, user_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .map_err(map_sql_err)
}

fn release_superseded_batch_claims(
    tx: &rusqlite::Transaction<'_>,
    batch_id: &str,
) -> PortResult<()> {
    tx.execute(
        "UPDATE inbox_results SET claim = NULL
         WHERE claim = ?1 AND consumed = 0 AND automatic_eligible = 1",
        params![batch_id],
    )
    .map_err(map_sql_err)?;
    tx.execute(
        "UPDATE inbox_results
         SET consumed = 1,
             consumed_at = COALESCE(consumed_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         WHERE claim = ?1 AND automatic_eligible = 0 AND consumed = 0",
        params![batch_id],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

impl SqliteStore {
    pub fn open(layout: SqliteDataLayout) -> PortResult<Self> {
        let db_path = layout.operations_db();
        if let Some(parent) = db_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
        }
        let mut conn = Connection::open(&db_path).map_err(map_sql_err)?;
        restrict_private_db_files(&db_path);
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA busy_timeout = 5000;
             PRAGMA foreign_keys = ON;
             CREATE TABLE IF NOT EXISTS inbox_recoveries(
                 workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, snapshot_token TEXT NOT NULL,
                 execution_id TEXT, recovered_at TEXT NOT NULL,
                 PRIMARY KEY(workspace_id,session_id,snapshot_token));
             CREATE TABLE IF NOT EXISTS inbox_stops(
                 workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, cancel_id TEXT NOT NULL,
                 execution_id TEXT NOT NULL, user_id TEXT NOT NULL, revision INTEGER NOT NULL,
                 PRIMARY KEY(workspace_id,session_id,cancel_id));
             CREATE TABLE IF NOT EXISTS inbox_resources(
                 workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, user_id TEXT NOT NULL,
                 execution_id TEXT NOT NULL, identity_json TEXT, state TEXT NOT NULL DEFAULT 'active',
                 cause TEXT, generation INTEGER NOT NULL DEFAULT 0,
                 PRIMARY KEY(workspace_id,session_id,execution_id));
             CREATE TABLE IF NOT EXISTS inbox_modes(
                 workspace_id TEXT PRIMARY KEY, owner TEXT NOT NULL,
                 protocol INTEGER NOT NULL CHECK(protocol=2));
             CREATE TABLE IF NOT EXISTS inbox_sessions(
                 workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, user_id TEXT NOT NULL,
                 revision INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0,
                 blocked INTEGER NOT NULL DEFAULT 0, active_execution TEXT, active_input TEXT,
                 last_chain_depth INTEGER NOT NULL DEFAULT 0, config_json TEXT,
                 PRIMARY KEY(workspace_id,session_id,user_id));
             CREATE TABLE IF NOT EXISTS inbox_results(
                 sequence INTEGER PRIMARY KEY, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL,
                 user_id TEXT NOT NULL, operation_id TEXT NOT NULL, operation_kind TEXT NOT NULL,
                 source_turn_id TEXT, created_at TEXT, completed_at TEXT, chain_depth INTEGER NOT NULL,
                 completion_json TEXT NOT NULL, automatic_eligible INTEGER NOT NULL DEFAULT 1,
                 claim TEXT, consumed INTEGER NOT NULL DEFAULT 0, consumed_at TEXT,
                 UNIQUE(session_id,operation_id));
             CREATE TABLE IF NOT EXISTS inbox_inputs(
                 workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, user_id TEXT NOT NULL,
                 input_id TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL,
                 canceled INTEGER NOT NULL DEFAULT 0, finished INTEGER NOT NULL DEFAULT 0,
                 cancellation_reason TEXT,
                 PRIMARY KEY(workspace_id,session_id,input_id));
             CREATE TABLE IF NOT EXISTS inbox_releases(
                 workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, user_id TEXT NOT NULL,
                 execution_id TEXT NOT NULL, outcome TEXT NOT NULL, watermark INTEGER NOT NULL,
                 PRIMARY KEY(workspace_id,session_id,execution_id));
             CREATE TABLE IF NOT EXISTS inbox_intents(
                 intent_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL,
                 user_id TEXT NOT NULL, execution_id TEXT NOT NULL, watermark INTEGER NOT NULL,
                 input_json TEXT NOT NULL, batch_id TEXT, state TEXT NOT NULL DEFAULT 'pending',
                 UNIQUE(workspace_id,session_id,execution_id));
             CREATE TABLE IF NOT EXISTS inbox_batches(
                 batch_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL,
                 user_id TEXT NOT NULL, input_id TEXT NOT NULL, kind TEXT NOT NULL,
                 config_json TEXT NOT NULL, revision INTEGER NOT NULL, owner TEXT NOT NULL,
                 watermark INTEGER NOT NULL, member_count INTEGER NOT NULL CHECK(member_count>0),
                 chain_depth INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'prepared', cause TEXT);
             CREATE UNIQUE INDEX IF NOT EXISTS inbox_live_input
                 ON inbox_batches(workspace_id,session_id,input_id)
                 WHERE state IN ('prepared','submitting','submitted','unknown');
             CREATE TABLE IF NOT EXISTS inbox_members(
                 batch_id TEXT NOT NULL REFERENCES inbox_batches(batch_id),
                 sequence INTEGER NOT NULL REFERENCES inbox_results(sequence),
                 PRIMARY KEY(batch_id,sequence));
             CREATE TABLE IF NOT EXISTS inbox_read_turns(
                 workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, user_id TEXT NOT NULL,
                 target_session_id TEXT NOT NULL, assistant_turn_id TEXT NOT NULL,
                 PRIMARY KEY(workspace_id,session_id,user_id,target_session_id,assistant_turn_id));",
        )
        .map_err(map_sql_err)?;
        conn.execute_batch(operations::OPERATIONS_DDL)
            .map_err(map_sql_err)?;
        ensure_sqlite_column(&conn, "inbox_sessions", "active_input", "TEXT")?;
        ensure_sqlite_column(
            &conn,
            "inbox_sessions",
            "last_chain_depth",
            "INTEGER NOT NULL DEFAULT 0",
        )?;
        ensure_sqlite_column(
            &conn,
            "inbox_resources",
            "generation",
            "INTEGER NOT NULL DEFAULT 0",
        )?;
        ensure_sqlite_column(&conn, "inbox_results", "consumed_at", "TEXT")?;
        ensure_sqlite_column(&conn, "inbox_inputs", "cancellation_reason", "TEXT")?;
        restrict_private_db_files(&db_path);
        // Match Stable OperationStore: prune previously expired rows before
        // recovering interrupted batches so a freshly recovered `unknown` batch
        // stays observable until the next 24h maintenance window.
        let now_ms = sql_epoch_ms(&conn)?;
        operations::cleanup_expired_operations(&mut conn, now_ms, false)?;
        recover_interrupted_inbox_batches(&mut conn)?;

        Ok(Self {
            layout,
            conn: Mutex::new(conn),
            clock: None,
        })
    }

    pub fn layout(&self) -> &SqliteDataLayout {
        &self.layout
    }
}

pub type SqliteInboxStore = SqliteStore;

pub(crate) fn map_sql_err(err: rusqlite::Error) -> PortError {
    PortError::new(PortErrorKind::Internal, err.to_string())
}

fn category_to_wire(cat: InboxCategory) -> &'static str {
    match cat {
        InboxCategory::Human => "human",
        InboxCategory::DelegatedReceiptBatch => "task",
        InboxCategory::Schedule => "automatic",
        InboxCategory::Automation => "automation",
    }
}

fn category_from_wire(raw: &str) -> InboxCategory {
    match raw {
        "task" => InboxCategory::DelegatedReceiptBatch,
        "automatic" => InboxCategory::Schedule,
        "automation" => InboxCategory::Automation,
        _ => InboxCategory::Human,
    }
}

fn stage_to_wire(stage: SubmissionStage) -> &'static str {
    match stage {
        SubmissionStage::Prepared => "prepared",
        SubmissionStage::Submitting => "submitting",
        SubmissionStage::Submitted => "submitted",
        SubmissionStage::Unknown => "unknown",
        SubmissionStage::Settled => "settled",
        SubmissionStage::Retired => "superseded",
    }
}

fn decode_delegated_completion_json(comp_json: &str) -> (String, bool, String) {
    let val: serde_json::Value =
        serde_json::from_str(comp_json).unwrap_or_else(|_| serde_json::json!({}));
    if val.get("type").and_then(serde_json::Value::as_str) == Some("result")
        && let Some(item) = val
            .get("value")
            .and_then(|v| v.get("items"))
            .and_then(serde_json::Value::as_array)
            .and_then(|items| items.first())
    {
        let child_sid = item
            .get("target")
            .and_then(|t| t.get("sessionId"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .to_string();
        let status = item
            .get("status")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        let succeeded = status == "succeeded";
        let summary_preview = if succeeded {
            item.get("output")
                .and_then(|o| o.get("text"))
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .to_string()
        } else {
            item.get("error")
                .and_then(|e| e.get("message"))
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .to_string()
        };
        return (child_sid, succeeded, summary_preview);
    }
    let child_sid = val
        .get("childSessionId")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .to_string();
    let succeeded = val
        .get("succeeded")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let summary_preview = val
        .get("summaryPreview")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .to_string();
    (child_sid, succeeded, summary_preview)
}

fn decode_unread_completion_items(
    operation_id: &str,
    completed_at: Option<&str>,
    comp_json: &str,
) -> (bool, Vec<UnreadCompletedItemSummary>) {
    let val: serde_json::Value =
        serde_json::from_str(comp_json).unwrap_or_else(|_| serde_json::json!({}));
    let ctype = val.get("type").and_then(serde_json::Value::as_str);
    let items_val = match ctype {
        Some("result") => val.get("value").and_then(|v| v.get("items")),
        Some("cancelled") => val.get("partial").and_then(|v| v.get("items")),
        _ => None,
    };
    if let Some(items) = items_val.and_then(serde_json::Value::as_array) {
        let mut out = Vec::with_capacity(items.len());
        for item in items {
            let Some(target_sid) = item
                .get("target")
                .and_then(|t| t.get("sessionId"))
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let status_raw = item
                .get("status")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("failed");
            let status = OperationItemStatus::from_wire_str(status_raw)
                .unwrap_or(OperationItemStatus::Failed);
            let assistant_turn_id = if status == OperationItemStatus::Succeeded {
                item.get("assistantTurnId")
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
            } else {
                None
            };
            out.push(UnreadCompletedItemSummary {
                operation_id: operation_id.to_string(),
                target_session_id: target_sid.to_string(),
                status,
                assistant_turn_id,
                completed_at: completed_at.map(ToOwned::to_owned),
            });
        }
        return (ctype == Some("result") && !items.is_empty(), out);
    }

    if let Some(child_sid) = val
        .get("childSessionId")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let status = if val.get("succeeded").and_then(serde_json::Value::as_bool) == Some(true) {
            OperationItemStatus::Succeeded
        } else {
            OperationItemStatus::Failed
        };
        return (
            false,
            vec![UnreadCompletedItemSummary {
                operation_id: operation_id.to_string(),
                target_session_id: child_sid.to_string(),
                status,
                assistant_turn_id: None,
                completed_at: completed_at.map(ToOwned::to_owned),
            }],
        );
    }
    (false, Vec::new())
}

fn admit_batch_for_input_tx(
    tx: &rusqlite::Transaction<'_>,
    input: &AdmittedTurnInput,
    kind_str: &str,
    revision: i64,
    session_last_chain_depth: i64,
) -> PortResult<bool> {
    let batch_id = format!(
        "batch:{}:{}:{}",
        input.workspace_id.0, input.session_id.0, input.turn_id.0
    );

    let available: Vec<(i64, i64)> = {
        let mut stmt = tx
            .prepare(
                "SELECT sequence, chain_depth
                 FROM inbox_results
                 WHERE workspace_id = ?1 AND session_id = ?2 AND user_id = ?3
                   AND claim IS NULL AND consumed = 0
                 ORDER BY sequence ASC",
            )
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map(
                params![
                    &input.workspace_id.0,
                    &input.session_id.0,
                    &input.verified_requester.0,
                ],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
            )
            .map_err(map_sql_err)?;
        let mut collected = Vec::new();
        for row in rows {
            collected.push(row.map_err(map_sql_err)?);
        }
        collected
    };

    let (claimed_sequences, watermark, batch_chain_depth) = if !available.is_empty() {
        let max_member_depth = available.iter().map(|(_, d)| *d).max().unwrap_or(0);
        let depth = if matches!(input.category, InboxCategory::Human) {
            0
        } else {
            session_last_chain_depth.max(max_member_depth)
        };
        let seqs: Vec<i64> = available.iter().map(|(s, _)| *s).collect();
        let wm = *seqs.last().unwrap_or(&0);
        (seqs, wm, depth)
    } else {
        let depth = if matches!(input.category, InboxCategory::Human) {
            0
        } else {
            session_last_chain_depth
        };
        let seq = allocate_inbox_result_sequence(tx)?;
        let op_id = format!(
            "{SYNTHETIC_TURN_RESULT_OP_PREFIX}{}:{}",
            input.workspace_id.0, input.turn_id.0
        );
        let completion_json = serde_json::to_string(&serde_json::json!({
            "type": "result",
            "value": {
                "items": [{
                    "status": "succeeded",
                    "target": {
                        "sessionId": input.session_id.0,
                        "userTurnId": input.turn_id.0,
                    },
                    "assistantTurnId": "",
                    "output": {
                        "text": "",
                    },
                }],
            },
        }))
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        tx.execute(
            "INSERT INTO inbox_results
             (sequence, workspace_id, session_id, user_id, operation_id, operation_kind,
              source_turn_id, chain_depth, completion_json, automatic_eligible, claim, consumed)
             VALUES (?1, ?2, ?3, ?4, ?5, 'session_chat', ?6, ?7, ?8, 0, ?9, 0)",
            params![
                seq,
                &input.workspace_id.0,
                &input.session_id.0,
                &input.verified_requester.0,
                &op_id,
                &input.turn_id.0,
                depth,
                &completion_json,
                &batch_id,
            ],
        )
        .map_err(map_sql_err)?;
        (vec![seq], seq, depth)
    };

    if matches!(input.category, InboxCategory::Human) {
        tx.execute(
            "UPDATE inbox_sessions SET last_chain_depth = ?3
             WHERE workspace_id = ?1 AND session_id = ?2",
            params![
                &input.workspace_id.0,
                &input.session_id.0,
                batch_chain_depth,
            ],
        )
        .map_err(map_sql_err)?;
    } else {
        tx.execute(
            "UPDATE inbox_sessions SET last_chain_depth = MAX(last_chain_depth, ?3)
             WHERE workspace_id = ?1 AND session_id = ?2",
            params![
                &input.workspace_id.0,
                &input.session_id.0,
                batch_chain_depth,
            ],
        )
        .map_err(map_sql_err)?;
    }

    let cfg = StoredBatchConfigWrite {
        prompt: &input.prompt_text,
        agent_type: &input.adapter_id,
        adapter_id: &input.adapter_id,
        custom_acp: &input.custom_acp,
        mcp_server_ids: &input.mcp_server_ids,
        chain_depth: batch_chain_depth,
        signed_intent_verified: input.signed_intent_verified,
        signature_hex: &input.signature_hex,
    };
    let cfg_json = serde_json::to_string(&cfg)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;

    let owner: String = tx
        .query_row(
            "SELECT owner FROM inbox_modes WHERE workspace_id = ?1",
            params![&input.workspace_id.0],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(map_sql_err)?
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "lodyd".to_string());

    let member_count = i64::try_from(claimed_sequences.len()).unwrap_or(1);
    let batch_inserted = tx
        .execute(
            "INSERT OR IGNORE INTO inbox_batches
             (batch_id, workspace_id, session_id, user_id, input_id, kind, config_json,
              revision, owner, watermark, member_count, chain_depth, state)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'prepared')",
            params![
                &batch_id,
                &input.workspace_id.0,
                &input.session_id.0,
                &input.verified_requester.0,
                &input.turn_id.0,
                kind_str,
                &cfg_json,
                revision,
                &owner,
                watermark,
                member_count,
                batch_chain_depth,
            ],
        )
        .map_err(map_sql_err)?;

    if batch_inserted > 0 {
        for seq in claimed_sequences {
            tx.execute(
                "INSERT OR IGNORE INTO inbox_members (batch_id, sequence) VALUES (?1, ?2)",
                params![&batch_id, seq],
            )
            .map_err(map_sql_err)?;
            tx.execute(
                "UPDATE inbox_results SET claim = ?1
                 WHERE sequence = ?2 AND claim IS NULL AND consumed = 0",
                params![&batch_id, seq],
            )
            .map_err(map_sql_err)?;
        }
    }
    Ok(batch_inserted > 0)
}

impl InboxStorePort for SqliteStore {
    fn admit_turn(&self, input: &AdmittedTurnInput) -> PortResult<AdmissionVerdict> {
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;

        let (current_revision, session_last_chain_depth) = ensure_inbox_session_tx(
            &tx,
            &input.workspace_id.0,
            &input.session_id.0,
            &input.verified_requester.0,
        )?;
        let next_revision = current_revision.saturating_add(1);

        let kind_str = category_to_wire(input.category);
        let inserted = tx
            .execute(
                "INSERT OR IGNORE INTO inbox_inputs
                 (workspace_id, session_id, user_id, input_id, kind, revision, canceled, finished)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, 0)",
                params![
                    &input.workspace_id.0,
                    &input.session_id.0,
                    &input.verified_requester.0,
                    &input.turn_id.0,
                    kind_str,
                    next_revision,
                ],
            )
            .map_err(map_sql_err)?;

        let admitted = if inserted > 0 {
            tx.execute(
                "UPDATE inbox_sessions SET revision = revision + 1
                 WHERE workspace_id = ?1 AND session_id = ?2 AND user_id <> ?3",
                params![
                    &input.workspace_id.0,
                    &input.session_id.0,
                    &input.verified_requester.0,
                ],
            )
            .map_err(map_sql_err)?;
            tx.execute(
                "UPDATE inbox_sessions SET revision = ?4
                 WHERE workspace_id = ?1 AND session_id = ?2 AND user_id = ?3",
                params![
                    &input.workspace_id.0,
                    &input.session_id.0,
                    &input.verified_requester.0,
                    next_revision,
                ],
            )
            .map_err(map_sql_err)?;
            if matches!(input.category, InboxCategory::Human) {
                tx.execute(
                    "UPDATE inbox_sessions SET paused = 0
                     WHERE workspace_id = ?1 AND session_id = ?2",
                    params![&input.workspace_id.0, &input.session_id.0],
                )
                .map_err(map_sql_err)?;
            }

            admit_batch_for_input_tx(
                &tx,
                input,
                kind_str,
                next_revision,
                session_last_chain_depth,
            )?
        } else {
            false
        };

        tx.commit().map_err(map_sql_err)?;
        Ok(if admitted {
            AdmissionVerdict::Admitted
        } else {
            AdmissionVerdict::DuplicateIgnored
        })
    }

    fn claim_next_runnable(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<Option<AdmittedTurnInput>> {
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;

        tx.execute(
            "UPDATE inbox_results
             SET consumed = 1,
                 consumed_at = COALESCE(consumed_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
             WHERE consumed = 0
               AND claim IN (
                 SELECT b.batch_id FROM inbox_batches b
                 JOIN inbox_inputs i
                   ON i.workspace_id = b.workspace_id
                  AND i.session_id = b.session_id
                  AND i.input_id = b.input_id
                 WHERE b.workspace_id = ?1 AND b.session_id = ?2 AND b.state = 'prepared'
                   AND (i.canceled != 0 OR i.finished != 0)
               )",
            params![&workspace_id.0, &session_id.0],
        )
        .map_err(map_sql_err)?;
        tx.execute(
            "UPDATE inbox_batches
             SET state = 'settled'
             WHERE workspace_id = ?1 AND session_id = ?2 AND state = 'prepared'
               AND EXISTS (
                 SELECT 1 FROM inbox_inputs i
                 WHERE i.workspace_id = inbox_batches.workspace_id
                   AND i.session_id = inbox_batches.session_id
                   AND i.input_id = inbox_batches.input_id
                   AND (i.canceled != 0 OR i.finished != 0)
               )",
            params![&workspace_id.0, &session_id.0],
        )
        .map_err(map_sql_err)?;

        let paused: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(paused), 0) FROM inbox_sessions
                 WHERE workspace_id = ?1 AND session_id = ?2",
                params![&workspace_id.0, &session_id.0],
                |r| r.get(0),
            )
            .optional()
            .map_err(map_sql_err)?
            .unwrap_or(0);

        if paused != 0 {
            tx.commit().map_err(map_sql_err)?;
            return Ok(None);
        }

        let row: Option<(String, String, String, String, String)> = tx
            .query_row(
                "SELECT batch_id, input_id, kind, user_id, config_json
                 FROM inbox_batches
                 WHERE workspace_id = ?1 AND session_id = ?2 AND state = 'prepared'
                 ORDER BY CASE kind
                     WHEN 'human' THEN 0
                     WHEN 'task' THEN 1
                     WHEN 'automatic' THEN 2
                     ELSE 3
                 END ASC, rowid ASC
                 LIMIT 1",
                params![&workspace_id.0, &session_id.0],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()
            .map_err(map_sql_err)?;

        let Some((batch_id, turn_id, kind_raw, requester, cfg_json)) = row else {
            tx.commit().map_err(map_sql_err)?;
            return Ok(None);
        };

        tx.execute(
            "UPDATE inbox_batches SET state = 'submitting' WHERE batch_id = ?1",
            params![&batch_id],
        )
        .map_err(map_sql_err)?;

        tx.commit().map_err(map_sql_err)?;

        let mut cfg: StoredBatchConfigRead = serde_json::from_str(&cfg_json)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let mcp_server_ids = std::mem::take(&mut cfg.mcp_server_ids);
        let (prompt_text, adapter_id, custom_acp, signed_intent_verified, signature_hex) =
            cfg.into_parts();

        Ok(Some(AdmittedTurnInput {
            workspace_id: workspace_id.clone(),
            session_id: session_id.clone(),
            turn_id: TurnId(turn_id),
            category: category_from_wire(&kind_raw),
            verified_requester: UserId(requester),
            prompt_text,
            adapter_id,
            custom_acp,
            mcp_server_ids,
            signed_intent_verified,
            signature_hex,
        }))
    }

    fn update_submission_stage(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn_id: &TurnId,
        stage: SubmissionStage,
    ) -> PortResult<()> {
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;
        let current_row: Option<(String, String)> = tx
            .query_row(
                "SELECT batch_id, state FROM inbox_batches
                 WHERE workspace_id = ?1 AND session_id = ?2 AND input_id = ?3
                 ORDER BY rowid DESC LIMIT 1",
                params![&workspace_id.0, &session_id.0, &turn_id.0],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(map_sql_err)?;

        let Some((batch_id, prev)) = current_row else {
            tx.commit().map_err(map_sql_err)?;
            return Ok(());
        };
        let target = stage_to_wire(stage);
        if prev == target {
            if matches!(stage, SubmissionStage::Settled) {
                tx.execute(
                    "UPDATE inbox_inputs SET finished = 1
                     WHERE workspace_id = ?1 AND session_id = ?2 AND input_id = ?3",
                    params![&workspace_id.0, &session_id.0, &turn_id.0],
                )
                .map_err(map_sql_err)?;
                tx.execute(
                    "UPDATE inbox_results
                     SET consumed = 1,
                         consumed_at = COALESCE(consumed_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                     WHERE claim = ?1 AND consumed = 0",
                    params![&batch_id],
                )
                .map_err(map_sql_err)?;
            }
            tx.commit().map_err(map_sql_err)?;
            return Ok(());
        }

        let allowed = match stage {
            SubmissionStage::Prepared => prev == "submitting",
            SubmissionStage::Submitting => prev == "prepared",
            SubmissionStage::Submitted => prev == "submitting",
            SubmissionStage::Unknown => matches!(prev.as_str(), "submitting" | "submitted"),
            SubmissionStage::Settled => {
                matches!(prev.as_str(), "prepared" | "submitting" | "submitted")
            }
            SubmissionStage::Retired => matches!(prev.as_str(), "prepared" | "submitting"),
        };
        if !allowed {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!("invalid inbox batch stage transition from '{prev}' to '{target}'"),
            ));
        }

        let updated = tx
            .execute(
                "UPDATE inbox_batches SET state = ?1
                 WHERE workspace_id = ?2 AND session_id = ?3 AND input_id = ?4 AND state = ?5",
                params![target, &workspace_id.0, &session_id.0, &turn_id.0, &prev],
            )
            .map_err(map_sql_err)?;
        if updated != 1 {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!("concurrent inbox batch stage transition away from '{prev}'"),
            ));
        }
        if matches!(stage, SubmissionStage::Settled) {
            tx.execute(
                "UPDATE inbox_inputs SET finished = 1
                 WHERE workspace_id = ?1 AND session_id = ?2 AND input_id = ?3",
                params![&workspace_id.0, &session_id.0, &turn_id.0],
            )
            .map_err(map_sql_err)?;
            tx.execute(
                "UPDATE inbox_results
                 SET consumed = 1,
                     consumed_at = COALESCE(consumed_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                 WHERE claim = ?1 AND consumed = 0",
                params![&batch_id],
            )
            .map_err(map_sql_err)?;
        } else if matches!(stage, SubmissionStage::Retired) {
            release_superseded_batch_claims(&tx, &batch_id)?;
        }
        tx.commit().map_err(map_sql_err)?;
        Ok(())
    }

    fn set_inbox_paused(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        paused: bool,
    ) -> PortResult<()> {
        let conn = self.conn.lock();
        if paused {
            conn.execute(
                "INSERT INTO inbox_sessions (workspace_id, session_id, user_id, paused)
                 VALUES (?1, ?2, 'host', 1)
                 ON CONFLICT(workspace_id, session_id, user_id) DO UPDATE SET paused = 1",
                params![&workspace_id.0, &session_id.0],
            )
            .map_err(map_sql_err)?;
        } else {
            conn.execute(
                "UPDATE inbox_sessions SET paused = 0
                 WHERE workspace_id = ?1 AND session_id = ?2",
                params![&workspace_id.0, &session_id.0],
            )
            .map_err(map_sql_err)?;
            conn.execute(
                "INSERT INTO inbox_sessions (workspace_id, session_id, user_id, paused)
                 VALUES (?1, ?2, 'host', 0)
                 ON CONFLICT(workspace_id, session_id, user_id) DO UPDATE SET paused = 0",
                params![&workspace_id.0, &session_id.0],
            )
            .map_err(map_sql_err)?;
        }
        Ok(())
    }

    fn is_inbox_paused(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<bool> {
        let conn = self.conn.lock();
        let paused: Option<i64> = conn
            .query_row(
                "SELECT paused FROM inbox_sessions
                 WHERE workspace_id = ?1 AND session_id = ?2 AND paused != 0
                 LIMIT 1",
                params![&workspace_id.0, &session_id.0],
                |r| r.get(0),
            )
            .optional()
            .map_err(map_sql_err)?;
        Ok(paused.is_some())
    }

    fn record_completed_human_input(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn_id: &TurnId,
        requester: &UserId,
    ) -> PortResult<()> {
        // Unlike admit_turn, this must not unpause the queue, advance its
        // revision or allocate a batch. Preserve any existing Stop/withdrawal.
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;
        let recorded = tx
            .execute(
                "INSERT INTO inbox_inputs
                 (workspace_id, session_id, input_id, user_id, kind, revision, finished)
                 VALUES (?1, ?2, ?3, ?4, 'human', COALESCE((
                     SELECT revision FROM inbox_sessions
                     WHERE workspace_id=?1 AND session_id=?2 AND user_id=?4
                 ), 0), 1)
                 ON CONFLICT(workspace_id, session_id, input_id) DO UPDATE SET finished=1
                 WHERE user_id=excluded.user_id AND kind='human' AND canceled=0 AND finished=0",
                params![&workspace_id.0, &session_id.0, &turn_id.0, &requester.0],
            )
            .map_err(map_sql_err)?;
        // The input fence alone also describes an interrupted execution. Keep
        // positive proof under the Rust assistant's actual history identity.
        if recorded == 0 {
            return tx.commit().map_err(map_sql_err);
        }
        let release = tx.execute(
            "INSERT INTO inbox_releases
                 (workspace_id, session_id, user_id, execution_id, outcome, watermark)
                 SELECT ?1, ?2, ?3, ?4, 'normal', COALESCE(MAX(sequence), 0)
                 FROM inbox_results WHERE workspace_id=?1 AND session_id=?2 AND user_id=?3
                 ON CONFLICT(workspace_id, session_id, execution_id) DO NOTHING",
            params![
                &workspace_id.0,
                &session_id.0,
                &requester.0,
                format!("assistant-{}", turn_id.0)
            ],
        );
        // A rejected receipt must not undo the no-replay fence. Report the
        // error after committing any surviving input write, as Node does.
        tx.commit().map_err(map_sql_err)?;
        release.map(|_| ()).map_err(map_sql_err)
    }

    fn is_input_ended(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn_id: &TurnId,
    ) -> PortResult<bool> {
        let conn = self.conn.lock();
        let ended: Option<i64> = conn
            .query_row(
                "SELECT (canceled != 0 OR finished != 0)
                 FROM inbox_inputs
                 WHERE workspace_id = ?1 AND session_id = ?2 AND input_id = ?3",
                params![&workspace_id.0, &session_id.0, &turn_id.0],
                |r| r.get(0),
            )
            .optional()
            .map_err(map_sql_err)?;
        Ok(ended.unwrap_or(0) != 0)
    }

    fn input_presence(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn_id: &TurnId,
    ) -> PortResult<Option<lody_ports::InboxInputPresence>> {
        let conn = self.conn.lock();
        let row: Option<(i64, i64, i64, i64)> = conn
            .query_row(
                "SELECT
                     i.canceled,
                     i.finished,
                     EXISTS(
                         SELECT 1 FROM inbox_batches b
                         WHERE b.workspace_id = i.workspace_id
                           AND b.session_id = i.session_id
                           AND b.input_id = i.input_id
                           AND b.state IN ('submitting', 'submitted')
                     ),
                     EXISTS(
                         SELECT 1 FROM inbox_batches b
                         WHERE b.workspace_id = i.workspace_id
                           AND b.session_id = i.session_id
                           AND b.input_id = i.input_id
                           AND b.state = 'prepared'
                     )
                 FROM inbox_inputs i
                 WHERE i.workspace_id = ?1 AND i.session_id = ?2 AND i.input_id = ?3",
                params![&workspace_id.0, &session_id.0, &turn_id.0],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .map_err(map_sql_err)?;
        Ok(match row {
            None => None,
            Some((canceled, _, _, _)) if canceled != 0 => {
                Some(lody_ports::InboxInputPresence::Canceled)
            }
            Some((_, finished, _, _)) if finished != 0 => {
                Some(lody_ports::InboxInputPresence::Finished)
            }
            Some((_, _, in_flight, _)) if in_flight != 0 => {
                Some(lody_ports::InboxInputPresence::InFlight)
            }
            Some((_, _, _, prepared)) if prepared != 0 => {
                Some(lody_ports::InboxInputPresence::Pending)
            }
            Some(_) => Some(lody_ports::InboxInputPresence::InFlight),
        })
    }

    fn find_ended_active_claims(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<Vec<TurnId>> {
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;
        let mut out = Vec::new();
        {
            let mut stmt = tx
                .prepare(
                    "SELECT b.input_id
                     FROM inbox_batches b
                     JOIN inbox_inputs i
                       ON i.workspace_id = b.workspace_id
                      AND i.session_id = b.session_id
                      AND i.input_id = b.input_id
                     WHERE b.workspace_id = ?1
                       AND b.session_id = ?2
                       AND b.state IN ('prepared', 'submitting', 'submitted')
                       AND (i.canceled != 0 OR i.finished != 0)",
                )
                .map_err(map_sql_err)?;
            let rows = stmt
                .query_map(params![&workspace_id.0, &session_id.0], |r| {
                    r.get::<_, String>(0)
                })
                .map_err(map_sql_err)?;
            for item in rows {
                out.push(TurnId(item.map_err(map_sql_err)?));
            }
        }
        if !out.is_empty() {
            for tid in &out {
                tx.execute(
                    "UPDATE inbox_results
                     SET consumed = 1,
                         consumed_at = COALESCE(consumed_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                     WHERE consumed = 0
                       AND claim IN (
                         SELECT batch_id FROM inbox_batches
                         WHERE workspace_id = ?1 AND session_id = ?2 AND input_id = ?3
                       )",
                    params![&workspace_id.0, &session_id.0, &tid.0],
                )
                .map_err(map_sql_err)?;
                tx.execute(
                    "UPDATE inbox_batches SET state = 'settled'
                     WHERE workspace_id = ?1 AND session_id = ?2 AND input_id = ?3",
                    params![&workspace_id.0, &session_id.0, &tid.0],
                )
                .map_err(map_sql_err)?;
            }
        }
        tx.commit().map_err(map_sql_err)?;
        Ok(out)
    }

    fn record_delegated_result(&self, record: &DelegatedResultRecord) -> PortResult<bool> {
        let user_turn_id = record
            .source_turn_id
            .as_ref()
            .map(|t| t.0.as_str())
            .unwrap_or("");
        let item_json = if record.succeeded {
            serde_json::json!({
                "status": "succeeded",
                "target": {
                    "sessionId": record.child_session_id.0,
                    "userTurnId": user_turn_id,
                },
                "assistantTurnId": "",
                "output": {
                    "text": record.summary_preview,
                },
            })
        } else {
            serde_json::json!({
                "status": "failed",
                "target": {
                    "sessionId": record.child_session_id.0,
                    "userTurnId": user_turn_id,
                },
                "error": {
                    "code": "DELEGATED_TURN_FAILED",
                    "message": record.summary_preview,
                    "retryable": false,
                },
            })
        };
        let completion_json = serde_json::to_string(&serde_json::json!({
            "type": "result",
            "value": {
                "items": [item_json],
            },
        }))
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;

        let mut conn = self.conn.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;
        let existing: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM inbox_results WHERE session_id = ?1 AND operation_id = ?2",
                params![&record.parent_session_id.0, &record.operation_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(map_sql_err)?;
        if existing.is_some() {
            tx.commit().map_err(map_sql_err)?;
            return Ok(false);
        }
        let seq = allocate_inbox_result_sequence(&tx)?;
        let inserted = tx
            .execute(
                "INSERT OR IGNORE INTO inbox_results
                 (sequence, workspace_id, session_id, user_id, operation_id, operation_kind, source_turn_id,
                  chain_depth, completion_json, automatic_eligible, consumed)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'session_create', ?6, ?7, ?8, 1, 0)",
                params![
                    seq,
                    &record.workspace_id.0,
                    &record.parent_session_id.0,
                    &record.user_id.0,
                    &record.operation_id,
                    record.source_turn_id.as_ref().map(|t| t.0.as_str()),
                    i64::from(record.chain_depth),
                    &completion_json,
                ],
            )
            .map_err(map_sql_err)?;
        tx.commit().map_err(map_sql_err)?;
        Ok(inserted > 0)
    }

    fn list_pending_inbox_inputs(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<Vec<lody_ports::PendingInboxInputSummary>> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare(
                "SELECT i.input_id, i.kind, i.user_id, b.config_json
                 FROM inbox_inputs i
                 JOIN inbox_batches b
                   ON b.workspace_id = i.workspace_id
                  AND b.session_id = i.session_id
                  AND b.input_id = i.input_id
                 WHERE i.workspace_id = ?1
                   AND i.session_id = ?2
                   AND i.canceled = 0
                   AND i.finished = 0
                   AND b.state = 'prepared'
                 ORDER BY i.rowid ASC",
            )
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map(params![&workspace_id.0, &session_id.0], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })
            .map_err(map_sql_err)?;
        let mut out = Vec::new();
        for item in rows {
            let (input_id, kind_raw, uid, cfg_json) = item.map_err(map_sql_err)?;
            let (prompt_text, adapter_id, _, _, _) =
                serde_json::from_str::<StoredBatchConfigRead>(&cfg_json)
                    .unwrap_or_default()
                    .into_parts();
            let preview: String = prompt_text.chars().take(160).collect();
            out.push(lody_ports::PendingInboxInputSummary {
                turn_id: TurnId(input_id),
                category: category_from_wire(&kind_raw),
                requester: UserId(uid),
                prompt_preview: preview,
                adapter_id,
            });
        }
        Ok(out)
    }

    fn withdraw_pending_inbox_input(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn_id: &TurnId,
    ) -> PortResult<bool> {
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;
        let prepared_batch_ids: Vec<String> = {
            let mut stmt = tx
                .prepare(
                    "SELECT batch_id FROM inbox_batches
                     WHERE workspace_id = ?1 AND session_id = ?2 AND input_id = ?3 AND state = 'prepared'",
                )
                .map_err(map_sql_err)?;
            let rows = stmt
                .query_map(params![&workspace_id.0, &session_id.0, &turn_id.0], |r| {
                    r.get::<_, String>(0)
                })
                .map_err(map_sql_err)?;
            let mut collected = Vec::new();
            for row in rows {
                collected.push(row.map_err(map_sql_err)?);
            }
            collected
        };
        let updated = tx
            .execute(
                "UPDATE inbox_batches SET state = 'superseded', cause = 'withdrawn'
                 WHERE workspace_id = ?1 AND session_id = ?2 AND input_id = ?3 AND state = 'prepared'",
                params![&workspace_id.0, &session_id.0, &turn_id.0],
            )
            .map_err(map_sql_err)?;
        if updated > 0 {
            for batch_id in &prepared_batch_ids {
                release_superseded_batch_claims(&tx, batch_id)?;
            }
            tx.execute(
                "UPDATE inbox_inputs SET canceled = 1, cancellation_reason = 'withdrawn'
                 WHERE workspace_id = ?1 AND session_id = ?2 AND input_id = ?3",
                params![&workspace_id.0, &session_id.0, &turn_id.0],
            )
            .map_err(map_sql_err)?;
        }
        tx.commit().map_err(map_sql_err)?;
        Ok(updated > 0)
    }

    fn list_delegated_results(
        &self,
        workspace_id: &WorkspaceId,
        parent_session_id: Option<&SessionId>,
        limit: usize,
    ) -> PortResult<Vec<DelegatedResultRecord>> {
        let conn = self.conn.lock();
        let bounded = limit.clamp(1, 100) as i64;
        let mut out = Vec::new();
        let mut collect_row = |ws: String,
                               parent_sid: String,
                               uid: String,
                               op_id: String,
                               src_turn: Option<String>,
                               depth: i64,
                               comp_json: String| {
            let (child_sid, succeeded, summary_preview) =
                decode_delegated_completion_json(&comp_json);
            out.push(DelegatedResultRecord {
                workspace_id: WorkspaceId(ws),
                parent_session_id: SessionId(parent_sid),
                user_id: UserId(uid),
                operation_id: op_id,
                child_session_id: SessionId(child_sid),
                source_turn_id: src_turn.map(TurnId),
                chain_depth: u8::try_from(depth.max(0)).unwrap_or(u8::MAX),
                succeeded,
                summary_preview,
            });
        };

        if let Some(parent_sid) = parent_session_id {
            let mut stmt = conn
                .prepare(
                    "SELECT workspace_id, session_id, user_id, operation_id, source_turn_id, chain_depth, completion_json
                     FROM inbox_results
                     WHERE workspace_id = ?1 AND session_id = ?2
                       AND consumed = 0 AND claim IS NULL
                       AND operation_id NOT LIKE '__lody_turn:%'
                     ORDER BY rowid DESC LIMIT ?3",
                )
                .map_err(map_sql_err)?;
            let rows = stmt
                .query_map(params![&workspace_id.0, &parent_sid.0, bounded], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, i64>(5)?,
                        r.get::<_, String>(6)?,
                    ))
                })
                .map_err(map_sql_err)?;
            for item in rows {
                let (ws, ps, u, op, st, d, cj) = item.map_err(map_sql_err)?;
                collect_row(ws, ps, u, op, st, d, cj);
            }
        } else {
            let mut stmt = conn
                .prepare(
                    "SELECT workspace_id, session_id, user_id, operation_id, source_turn_id, chain_depth, completion_json
                     FROM inbox_results
                     WHERE workspace_id = ?1
                       AND consumed = 0 AND claim IS NULL
                       AND operation_id NOT LIKE '__lody_turn:%'
                     ORDER BY rowid DESC LIMIT ?2",
                )
                .map_err(map_sql_err)?;
            let rows = stmt
                .query_map(params![&workspace_id.0, bounded], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, i64>(5)?,
                        r.get::<_, String>(6)?,
                    ))
                })
                .map_err(map_sql_err)?;
            for item in rows {
                let (ws, ps, u, op, st, d, cj) = item.map_err(map_sql_err)?;
                collect_row(ws, ps, u, op, st, d, cj);
            }
        }
        Ok(out)
    }

    fn is_unbatched_automation_orphan_candidate(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn_id: &TurnId,
    ) -> PortResult<bool> {
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;
        let (has_input, has_any_batch, session_blocked_or_active): (i64, i64, i64) = tx
            .query_row(
                "SELECT
                     EXISTS(
                         SELECT 1 FROM inbox_inputs i
                         WHERE i.workspace_id = ?1 AND i.session_id = ?2 AND i.input_id = ?3
                           AND i.kind = 'automation' AND i.canceled = 0 AND i.finished = 0
                     ),
                     EXISTS(
                         SELECT 1 FROM inbox_batches b
                         WHERE b.workspace_id = ?1 AND b.session_id = ?2 AND b.input_id = ?3
                     ),
                     EXISTS(
                         SELECT 1 FROM inbox_sessions s
                         WHERE s.workspace_id = ?1 AND s.session_id = ?2
                           AND (s.paused != 0 OR s.blocked != 0
                                OR s.active_execution IS NOT NULL OR s.active_input IS NOT NULL)
                     )",
                params![&workspace_id.0, &session_id.0, &turn_id.0],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .map_err(map_sql_err)?;
        tx.commit().map_err(map_sql_err)?;
        Ok(has_input != 0 && has_any_batch == 0 && session_blocked_or_active == 0)
    }

    fn adopt_unbatched_automation_turn(
        &self,
        input: &AdmittedTurnInput,
    ) -> PortResult<AdmissionVerdict> {
        if !matches!(input.category, InboxCategory::Automation) {
            return Ok(AdmissionVerdict::DuplicateIgnored);
        }
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;

        let existing_revision: Option<i64> = tx
            .query_row(
                "SELECT revision FROM inbox_inputs
                 WHERE workspace_id = ?1 AND session_id = ?2 AND user_id = ?3 AND input_id = ?4
                   AND kind = 'automation' AND canceled = 0 AND finished = 0",
                params![
                    &input.workspace_id.0,
                    &input.session_id.0,
                    &input.verified_requester.0,
                    &input.turn_id.0,
                ],
                |r| r.get(0),
            )
            .optional()
            .map_err(map_sql_err)?;

        let Some(revision) = existing_revision else {
            return Ok(AdmissionVerdict::DuplicateIgnored);
        };

        let (has_any_batch, session_blocked_or_active): (i64, i64) = tx
            .query_row(
                "SELECT
                     EXISTS(
                         SELECT 1 FROM inbox_batches b
                         WHERE b.workspace_id = ?1 AND b.session_id = ?2 AND b.input_id = ?3
                     ),
                     EXISTS(
                         SELECT 1 FROM inbox_sessions s
                         WHERE s.workspace_id = ?1 AND s.session_id = ?2
                           AND (s.paused != 0 OR s.blocked != 0
                                OR s.active_execution IS NOT NULL OR s.active_input IS NOT NULL)
                     )",
                params![&input.workspace_id.0, &input.session_id.0, &input.turn_id.0],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(map_sql_err)?;

        if has_any_batch != 0 || session_blocked_or_active != 0 {
            return Ok(AdmissionVerdict::DuplicateIgnored);
        }

        let session_last_chain_depth: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(last_chain_depth), 0)
                 FROM inbox_sessions WHERE workspace_id = ?1 AND session_id = ?2",
                params![&input.workspace_id.0, &input.session_id.0],
                |r| r.get(0),
            )
            .map_err(map_sql_err)?;

        let admitted =
            admit_batch_for_input_tx(&tx, input, "automation", revision, session_last_chain_depth)?;
        tx.commit().map_err(map_sql_err)?;
        Ok(if admitted {
            AdmissionVerdict::Admitted
        } else {
            AdmissionVerdict::DuplicateIgnored
        })
    }

    fn accept_or_match_operation(
        &self,
        req: &lody_ports::AcceptOperationRequest,
    ) -> PortResult<lody_ports::AcceptOperationOutcome> {
        let mut conn = self.conn.lock();
        let now_ms = self.current_epoch_ms(&conn)?;
        let accepted = operations::accept_or_match_operation(&mut conn, req)?;
        operations::cleanup_expired_operations(&mut conn, now_ms, false)?;
        Ok(accepted)
    }

    fn get_operation_for_requester(
        &self,
        requester_session_id: &str,
        operation_id: &str,
    ) -> PortResult<Option<lody_ports::StoredOperationRecord>> {
        let mut conn = self.conn.lock();
        let now_ms = self.current_epoch_ms(&conn)?;
        operations::cleanup_expired_operations(&mut conn, now_ms, false)?;
        operations::get_operation_for_requester(&mut conn, requester_session_id, operation_id)
    }

    fn list_operations_for_requester(
        &self,
        requester_session_id: &str,
        state: Option<lody_ports::OperationState>,
        limit: usize,
        cursor: Option<&str>,
    ) -> PortResult<(Vec<lody_ports::StoredOperationRecord>, Option<String>)> {
        let conn = self.conn.lock();
        operations::list_operations_for_requester(&conn, requester_session_id, state, limit, cursor)
    }

    #[allow(clippy::too_many_arguments)]
    fn update_operation_item_target(
        &self,
        requester_session_id: &str,
        operation_id: &str,
        item_index: u32,
        target_session_id: Option<&str>,
        user_turn_id: Option<&str>,
        input_durable: bool,
        _now_ms: i64,
    ) -> PortResult<Option<lody_ports::StoredOperationRecord>> {
        let mut conn = self.conn.lock();
        operations::update_operation_item_target(
            &mut conn,
            requester_session_id,
            operation_id,
            item_index,
            target_session_id,
            user_turn_id,
            input_durable,
        )
    }

    fn settle_operation_by_target(
        &self,
        target_session_id: &str,
        user_turn_id: &str,
        status: lody_ports::OperationItemStatus,
        assistant_turn_id: Option<&str>,
        output_text: Option<&str>,
        error: Option<&lody_ports::OperationItemError>,
        skip_receipt: bool,
        now_ms: i64,
    ) -> PortResult<Vec<lody_ports::SettledOperationNotice>> {
        let mut conn = self.conn.lock();
        operations::settle_operation_by_target(
            &mut conn,
            target_session_id,
            user_turn_id,
            status,
            assistant_turn_id,
            output_text,
            error,
            skip_receipt,
            now_ms,
        )
    }

    fn settle_operation_direct(
        &self,
        requester_session_id: &str,
        operation_id: &str,
        status: lody_ports::OperationItemStatus,
        target_session_id: Option<&str>,
        user_turn_id: Option<&str>,
        assistant_turn_id: Option<&str>,
        output_text: Option<&str>,
        error: Option<&lody_ports::OperationItemError>,
        standalone: bool,
        skip_receipt: bool,
        now_ms: i64,
    ) -> PortResult<Option<lody_ports::StoredOperationRecord>> {
        let mut conn = self.conn.lock();
        operations::settle_operation_direct(
            &mut conn,
            requester_session_id,
            operation_id,
            status,
            target_session_id,
            user_turn_id,
            assistant_turn_id,
            output_text,
            error,
            standalone,
            skip_receipt,
            now_ms,
        )
    }

    fn acknowledge_operation_receipt(
        &self,
        requester_session_id: &str,
        operation_id: &str,
        now_ms: i64,
    ) -> PortResult<()> {
        let mut conn = self.conn.lock();
        operations::acknowledge_operation_receipt(
            &mut conn,
            requester_session_id,
            operation_id,
            now_ms,
        )
    }

    fn list_unread_completed_items(
        &self,
        workspace_id: &WorkspaceId,
        requester_session_id: &SessionId,
        user_id: &UserId,
        limit: usize,
    ) -> PortResult<Vec<UnreadCompletedItemSummary>> {
        let conn = self.conn.lock();
        let bounded = limit.clamp(1, 200) as i64;
        let mut stmt = conn
            .prepare(
                "SELECT operation_id, completed_at, completion_json
                 FROM inbox_results
                 WHERE workspace_id = ?1 AND session_id = ?2 AND user_id = ?3
                   AND consumed = 0 AND claim IS NULL
                   AND operation_id NOT LIKE '__lody_turn:%'
                 ORDER BY sequence ASC LIMIT ?4",
            )
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map(
                params![
                    &workspace_id.0,
                    &requester_session_id.0,
                    &user_id.0,
                    bounded
                ],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                },
            )
            .map_err(map_sql_err)?;
        let mut out = Vec::new();
        for row in rows {
            let (op_id, completed_at, comp_json) = row.map_err(map_sql_err)?;
            let (_, mut items) = decode_unread_completion_items(
                &op_id,
                completed_at.as_deref().filter(|s| !s.trim().is_empty()),
                &comp_json,
            );
            out.append(&mut items);
        }
        Ok(out)
    }

    fn acknowledge_read_assistant_turns(
        &self,
        workspace_id: &WorkspaceId,
        requester_session_id: &SessionId,
        user_id: &UserId,
        target_session_id: &str,
        assistant_turn_ids: &[String],
        now_ms: i64,
    ) -> PortResult<Vec<String>> {
        if assistant_turn_ids.is_empty() {
            return Ok(Vec::new());
        }
        let target_sid = target_session_id.trim();
        if target_sid.is_empty() {
            return Ok(Vec::new());
        }
        let now_iso = format_iso_millis(now_ms);
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;
        let unread_rows: Vec<(i64, String, String)> = {
            let mut stmt = tx
                .prepare(
                    "SELECT sequence, operation_id, completion_json
                     FROM inbox_results
                     WHERE workspace_id = ?1 AND session_id = ?2 AND user_id = ?3
                       AND consumed = 0 AND claim IS NULL
                       AND operation_id NOT LIKE '__lody_turn:%'
                     ORDER BY sequence ASC LIMIT 100",
                )
                .map_err(map_sql_err)?;
            let mapped = stmt
                .query_map(
                    params![&workspace_id.0, &requester_session_id.0, &user_id.0],
                    |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                        ))
                    },
                )
                .map_err(map_sql_err)?;
            let mut collected = Vec::new();
            for item in mapped {
                collected.push(item.map_err(map_sql_err)?);
            }
            collected
        };
        if unread_rows.is_empty() {
            tx.execute(
                "DELETE FROM inbox_read_turns WHERE workspace_id = ?1 AND session_id = ?2 AND user_id = ?3",
                params![&workspace_id.0, &requester_session_id.0, &user_id.0],
            )
            .map_err(map_sql_err)?;
            tx.commit().map_err(map_sql_err)?;
            return Ok(Vec::new());
        }

        let mut decoded_rows = Vec::with_capacity(unread_rows.len());
        let mut relevant_targets = std::collections::HashSet::new();
        for (seq, op_id, comp_json) in unread_rows {
            let (is_result_non_empty, items) =
                decode_unread_completion_items(&op_id, None, &comp_json);
            if is_result_non_empty {
                for item in &items {
                    if item.status == OperationItemStatus::Succeeded
                        && let Some(aid) = item.assistant_turn_id.as_deref()
                    {
                        relevant_targets.insert((item.target_session_id.clone(), aid.to_string()));
                    }
                }
            }
            decoded_rows.push((seq, op_id, is_result_non_empty, items));
        }

        let incoming: std::collections::BTreeSet<String> = assistant_turn_ids
            .iter()
            .map(|id| id.trim().to_string())
            .filter(|id| {
                !id.is_empty() && relevant_targets.contains(&(target_sid.to_string(), id.clone()))
            })
            .collect();
        if incoming.is_empty() {
            tx.commit().map_err(map_sql_err)?;
            return Ok(Vec::new());
        }

        for turn_id in &incoming {
            tx.execute(
                "INSERT OR IGNORE INTO inbox_read_turns(workspace_id, session_id, user_id, target_session_id, assistant_turn_id)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    &workspace_id.0,
                    &requester_session_id.0,
                    &user_id.0,
                    target_sid,
                    turn_id,
                ],
            )
            .map_err(map_sql_err)?;
        }

        let read_keys: std::collections::HashSet<(String, String)> = {
            let mut stmt = tx
                .prepare(
                    "SELECT target_session_id, assistant_turn_id
                     FROM inbox_read_turns
                     WHERE workspace_id = ?1 AND session_id = ?2 AND user_id = ?3",
                )
                .map_err(map_sql_err)?;
            let mapped = stmt
                .query_map(
                    params![&workspace_id.0, &requester_session_id.0, &user_id.0],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                )
                .map_err(map_sql_err)?;
            let mut collected = std::collections::HashSet::new();
            for item in mapped {
                collected.insert(item.map_err(map_sql_err)?);
            }
            collected
        };

        let mut acknowledged = Vec::new();
        let mut remaining_keys = std::collections::HashSet::new();
        for (seq, op_id, is_result_non_empty, items) in decoded_rows {
            if is_result_non_empty
                && items.iter().all(|item| {
                    item.status == OperationItemStatus::Succeeded
                        && item.assistant_turn_id.as_deref().is_some_and(|aid| {
                            read_keys.contains(&(item.target_session_id.clone(), aid.to_string()))
                        })
                })
            {
                let updated = tx
                    .execute(
                        "UPDATE inbox_results
                         SET consumed = 1, consumed_at = COALESCE(consumed_at, ?1)
                         WHERE sequence = ?2 AND consumed = 0 AND claim IS NULL",
                        params![&now_iso, seq],
                    )
                    .map_err(map_sql_err)?;
                if updated > 0 {
                    acknowledged.push(op_id);
                    continue;
                }
            }
            for item in items {
                if item.status == OperationItemStatus::Succeeded
                    && let Some(aid) = item.assistant_turn_id
                {
                    remaining_keys.insert((item.target_session_id, aid));
                }
            }
        }

        if !acknowledged.is_empty() {
            for (t_sid, a_tid) in &read_keys {
                if remaining_keys.contains(&(t_sid.clone(), a_tid.clone())) {
                    continue;
                }
                tx.execute(
                    "DELETE FROM inbox_read_turns
                     WHERE workspace_id = ?1 AND session_id = ?2 AND user_id = ?3
                       AND target_session_id = ?4 AND assistant_turn_id = ?5",
                    params![
                        &workspace_id.0,
                        &requester_session_id.0,
                        &user_id.0,
                        t_sid,
                        a_tid,
                    ],
                )
                .map_err(map_sql_err)?;
            }
        }
        tx.commit().map_err(map_sql_err)?;
        Ok(acknowledged)
    }

    fn cancel_operation_for_requester(
        &self,
        requester_session_id: &str,
        operation_id: &str,
        now_ms: i64,
    ) -> PortResult<Option<(lody_ports::StoredOperationRecord, bool)>> {
        let mut conn = self.conn.lock();
        operations::cancel_operation_for_requester(
            &mut conn,
            requester_session_id,
            operation_id,
            now_ms,
        )
    }

    fn expire_overdue_operations(&self, now_ms: i64) -> PortResult<usize> {
        let mut conn = self.conn.lock();
        operations::expire_overdue_operations(&mut conn, now_ms)
    }

    fn pending_operation_receipts(
        &self,
        workspace_id: &WorkspaceId,
        owner_machine_id: &str,
    ) -> PortResult<Vec<lody_ports::StoredOperationRecord>> {
        operations::pending_operation_receipts(&self.conn.lock(), &workspace_id.0, owner_machine_id)
    }

    fn list_active_operations(&self) -> PortResult<Vec<lody_ports::StoredOperationRecord>> {
        let conn = self.conn.lock();
        operations::list_active_operations(&conn)
    }

    fn delete_requester_session_operations(&self, requester_session_id: &str) -> PortResult<usize> {
        let mut conn = self.conn.lock();
        operations::delete_requester_session_operations(&mut conn, requester_session_id)
    }

    fn find_session_workspace(&self, session_id: &SessionId) -> PortResult<Option<WorkspaceId>> {
        if session_id.0.trim().is_empty() {
            return Ok(None);
        }
        let conn = self.conn.lock();
        let from_sessions: Option<String> = conn
            .query_row(
                "SELECT workspace_id FROM inbox_sessions
                 WHERE session_id = ?1 AND trim(workspace_id) != '' AND workspace_id != '*'
                 LIMIT 1",
                params![&session_id.0],
                |row| row.get(0),
            )
            .optional()
            .map_err(map_sql_err)?;
        if let Some(ws) = from_sessions {
            return Ok(Some(WorkspaceId(ws)));
        }
        let from_inputs: Option<String> = conn
            .query_row(
                "SELECT workspace_id FROM inbox_inputs
                 WHERE session_id = ?1 AND trim(workspace_id) != '' AND workspace_id != '*'
                 LIMIT 1",
                params![&session_id.0],
                |row| row.get(0),
            )
            .optional()
            .map_err(map_sql_err)?;
        Ok(from_inputs.map(WorkspaceId))
    }

    fn erase_workspace_inbox(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;
        for table in [
            "inbox_members",
            "inbox_batches",
            "inbox_read_turns",
            "inbox_intents",
            "inbox_releases",
            "inbox_inputs",
            "inbox_results",
            "inbox_sessions",
            "inbox_resources",
            "inbox_modes",
            "inbox_stops",
            "inbox_recoveries",
            "operations",
        ] {
            if table == "inbox_members" {
                tx.execute(
                    "DELETE FROM inbox_members WHERE batch_id IN
                     (SELECT batch_id FROM inbox_batches WHERE workspace_id = ?1)",
                    params![&workspace_id.0],
                )
                .map_err(map_sql_err)?;
            } else {
                let sql = format!("DELETE FROM {table} WHERE workspace_id = ?1");
                tx.execute(&sql, params![&workspace_id.0])
                    .map_err(map_sql_err)?;
            }
        }
        tx.commit().map_err(map_sql_err)?;
        Ok(())
    }
}
