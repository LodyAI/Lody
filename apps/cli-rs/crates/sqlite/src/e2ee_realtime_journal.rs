#![forbid(unsafe_code)]

use crate::{map_sql_err, restrict_private_db_files};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use parking_lot::Mutex;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub const REALTIME_JOURNAL_SCHEMA_VERSION: i64 = 3;
pub const REALTIME_CLOCK_SKEW_LIMIT_MS: u64 = 600_000;

const REALTIME_JOURNAL_SCHEMA_SQL: &str = "
CREATE TABLE IF NOT EXISTS e2ee_realtime_journal (
  workspace_id TEXT NOT NULL,
  genesis_hex TEXT NOT NULL,
  target_machine_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('received', 'pending', 'completed')),
  requester_device_id TEXT NOT NULL,
  sealed_request_bytes BLOB NOT NULL,
  request_digest TEXT NOT NULL,
  claim_id TEXT,
  sealed_response_bytes BLOB,
  response_digest TEXT,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, genesis_hex, target_machine_id, request_id),
  CHECK (
    (state = 'received' AND claim_id IS NULL AND sealed_response_bytes IS NULL AND response_digest IS NULL)
    OR (state = 'pending' AND claim_id IS NOT NULL AND sealed_response_bytes IS NULL AND response_digest IS NULL)
    OR (state = 'completed' AND claim_id IS NOT NULL AND sealed_response_bytes IS NOT NULL AND response_digest IS NOT NULL)
  )
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS e2ee_realtime_journal_expires
  ON e2ee_realtime_journal(expires_at_ms) WHERE expires_at_ms > 0;
CREATE TABLE IF NOT EXISTS e2ee_realtime_clock (
  workspace_id TEXT NOT NULL,
  genesis_hex TEXT NOT NULL,
  observed_at_ms INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, genesis_hex)
) WITHOUT ROWID;
";

/// Stable journal identity shared by Streams and Iroh transports.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct RealtimeJournalKey {
    pub workspace_id: WorkspaceId,
    pub genesis_hex: String,
    pub target_machine_id: String,
    pub request_id: String,
}

impl RealtimeJournalKey {
    pub fn new(
        workspace_id: WorkspaceId,
        genesis_hex: impl Into<String>,
        target_machine_id: impl Into<String>,
        request_id: impl Into<String>,
    ) -> Self {
        Self {
            workspace_id,
            genesis_hex: genesis_hex.into(),
            target_machine_id: target_machine_id.into(),
            request_id: request_id.into(),
        }
    }

    pub fn from_genesis_bytes(
        workspace_id: WorkspaceId,
        genesis: &[u8; 32],
        target_machine_id: impl Into<String>,
        request_id: impl Into<String>,
    ) -> Self {
        Self::new(
            workspace_id,
            hex::encode(genesis),
            target_machine_id,
            request_id,
        )
    }
}

/// Persisted request state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RealtimeJournalEntryState {
    Received,
    Pending,
    Completed,
}

impl RealtimeJournalEntryState {
    fn from_wire_str(raw: &str) -> Option<Self> {
        match raw {
            "received" => Some(Self::Received),
            "pending" => Some(Self::Pending),
            "completed" => Some(Self::Completed),
            _ => None,
        }
    }
}

/// Authenticated opaque encrypted RPC request to retain in the journal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RealtimeJournalClaimRequest {
    pub key: RealtimeJournalKey,
    pub requester_device_id: String,
    /// Opaque encrypted request bytes; plaintext must never be passed or persisted here.
    pub sealed_request_bytes: Vec<u8>,
    pub created_at_ms: u64,
    /// Zero identifies a durable execution input and skips every clock/expiry check.
    pub expires_at_ms: u64,
}

/// Durable journal record verified against SHA-256 frame digests.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RealtimeJournalEntry {
    pub key: RealtimeJournalKey,
    pub state: RealtimeJournalEntryState,
    pub requester_device_id: String,
    pub sealed_request_bytes: Vec<u8>,
    pub request_digest: [u8; 32],
    pub claim_id: Option<String>,
    pub sealed_response_bytes: Option<Vec<u8>>,
    pub created_at_ms: u64,
    pub expires_at_ms: u64,
}

impl RealtimeJournalEntry {
    pub fn request_digest_hex(&self) -> String {
        hex::encode(self.request_digest)
    }
}

/// Result of an atomic `claim_or_load` or `claim_received` call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RealtimeJournalClaimOutcome {
    /// Newly claimed for execution (`state == Pending`).
    Claimed(RealtimeJournalEntry),
    /// Previously claimed (`state == Pending`), including across daemon restart; never re-dispatch.
    Pending(RealtimeJournalEntry),
    /// Already completed (`state == Completed`); return retained `sealed_response_bytes`.
    Completed(RealtimeJournalEntry),
    /// Request expired before claim and was not dispatched.
    Expired(RealtimeJournalEntry),
}

struct StoredRow {
    state: RealtimeJournalEntryState,
    requester_device_id: String,
    sealed_request_bytes: Vec<u8>,
    request_digest_hex: String,
    claim_id: Option<String>,
    sealed_response_bytes: Option<Vec<u8>>,
    response_digest_hex: Option<String>,
    created_at_ms: i64,
    expires_at_ms: i64,
}

fn sha256_bytes(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

fn to_sqlite_i64(value: u64, field: &str) -> PortResult<i64> {
    i64::try_from(value).map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("e2ee_realtime_request_invalid: {field} exceeds i64::MAX"),
        )
    })
}

fn from_sqlite_u64(value: i64, field: &str) -> PortResult<u64> {
    u64::try_from(value).map_err(|_| {
        PortError::new(
            PortErrorKind::Conflict,
            format!("e2ee_realtime_corrupt_evidence: negative {field} in storage"),
        )
    })
}

fn validate_key(key: &RealtimeJournalKey) -> PortResult<()> {
    if key.workspace_id.0.trim().is_empty()
        || key.genesis_hex.trim().is_empty()
        || key.target_machine_id.trim().is_empty()
        || key.request_id.trim().is_empty()
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_realtime_request_invalid: workspace_id, genesis_hex, target_machine_id, and request_id are required",
        ));
    }
    Ok(())
}

fn validate_claim_request(req: &RealtimeJournalClaimRequest) -> PortResult<(i64, i64)> {
    validate_key(&req.key)?;
    if req.requester_device_id.trim().is_empty() || req.sealed_request_bytes.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_realtime_request_invalid: requester_device_id and non-empty sealed_request_bytes are required",
        ));
    }
    let created_at_ms = to_sqlite_i64(req.created_at_ms, "created_at_ms")?;
    let expires_at_ms = to_sqlite_i64(req.expires_at_ms, "expires_at_ms")?;
    Ok((created_at_ms, expires_at_ms))
}

fn map_io_unavailable(err: std::io::Error) -> PortError {
    PortError::new(PortErrorKind::Unavailable, err.to_string())
}

fn precreate_private_file(db_path: &Path) -> PortResult<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(db_path)
        {
            Ok(_file) => {}
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(err) => return Err(map_io_unavailable(err)),
        }
    }
    #[cfg(not(unix))]
    {
        drop(db_path);
    }
    Ok(())
}

fn query_row(
    conn: &Connection,
    key: &RealtimeJournalKey,
) -> PortResult<Option<RealtimeJournalEntry>> {
    let raw: Option<StoredRow> = conn
        .query_row(
            "SELECT state, requester_device_id, sealed_request_bytes, request_digest,
                    claim_id, sealed_response_bytes, response_digest, created_at_ms, expires_at_ms
             FROM e2ee_realtime_journal
             WHERE workspace_id = ?1 AND genesis_hex = ?2 AND target_machine_id = ?3 AND request_id = ?4",
            params![
                &key.workspace_id.0,
                &key.genesis_hex,
                &key.target_machine_id,
                &key.request_id,
            ],
            |row| {
                let state_raw: String = row.get(0)?;
                let state = RealtimeJournalEntryState::from_wire_str(&state_raw).ok_or_else(|| {
                    rusqlite::Error::FromSqlConversionFailure(
                        0,
                        rusqlite::types::Type::Text,
                        format!("invalid realtime journal state: {state_raw}").into(),
                    )
                })?;
                Ok(StoredRow {
                    state,
                    requester_device_id: row.get(1)?,
                    sealed_request_bytes: row.get(2)?,
                    request_digest_hex: row.get(3)?,
                    claim_id: row.get(4)?,
                    sealed_response_bytes: row.get(5)?,
                    response_digest_hex: row.get(6)?,
                    created_at_ms: row.get(7)?,
                    expires_at_ms: row.get(8)?,
                })
            },
        )
        .optional()
        .map_err(map_sql_err)?;

    let Some(row) = raw else {
        return Ok(None);
    };

    verify_and_convert_row(key, row).map(Some)
}

fn verify_and_convert_row(
    key: &RealtimeJournalKey,
    row: StoredRow,
) -> PortResult<RealtimeJournalEntry> {
    if row.sealed_request_bytes.is_empty() {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "e2ee_realtime_corrupt_evidence: empty sealed_request_bytes",
        ));
    }
    let request_digest = sha256_bytes(&row.sealed_request_bytes);
    if hex::encode(request_digest) != row.request_digest_hex {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "e2ee_realtime_corrupt_evidence: sealed_request_bytes digest mismatch",
        ));
    }

    match row.state {
        RealtimeJournalEntryState::Received => {
            if row.claim_id.is_some()
                || row.sealed_response_bytes.is_some()
                || row.response_digest_hex.is_some()
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_realtime_corrupt_evidence: received row has claim or response",
                ));
            }
        }
        RealtimeJournalEntryState::Pending => {
            if row.claim_id.is_none()
                || row.sealed_response_bytes.is_some()
                || row.response_digest_hex.is_some()
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_realtime_corrupt_evidence: pending row missing claim or has response",
                ));
            }
        }
        RealtimeJournalEntryState::Completed => {
            let (Some(resp), Some(resp_digest_hex)) = (
                row.sealed_response_bytes.as_ref(),
                row.response_digest_hex.as_ref(),
            ) else {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_realtime_corrupt_evidence: completed row missing response",
                ));
            };
            if row.claim_id.is_none() {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_realtime_corrupt_evidence: completed row missing claim_id",
                ));
            }
            if hex::encode(sha256_bytes(resp)) != *resp_digest_hex {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_realtime_corrupt_evidence: sealed_response_bytes digest mismatch",
                ));
            }
        }
    }

    Ok(RealtimeJournalEntry {
        key: key.clone(),
        state: row.state,
        requester_device_id: row.requester_device_id,
        sealed_request_bytes: row.sealed_request_bytes,
        request_digest,
        claim_id: row.claim_id,
        sealed_response_bytes: row.sealed_response_bytes,
        created_at_ms: from_sqlite_u64(row.created_at_ms, "created_at_ms")?,
        expires_at_ms: from_sqlite_u64(row.expires_at_ms, "expires_at_ms")?,
    })
}

fn ensure_matching_request(
    existing: &RealtimeJournalEntry,
    req: &RealtimeJournalClaimRequest,
    req_digest: [u8; 32],
) -> PortResult<()> {
    if existing.requester_device_id != req.requester_device_id
        || existing.sealed_request_bytes != req.sealed_request_bytes
        || existing.request_digest != req_digest
        || existing.expires_at_ms != req.expires_at_ms
    {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "e2ee_realtime_identity_conflict: request identity already has different original bytes or metadata",
        ));
    }
    Ok(())
}

fn check_and_update_clock_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &RealtimeJournalKey,
    expires_at_ms: u64,
    local_now_ms: u64,
    authenticated_now_ms: Option<u64>,
) -> PortResult<bool> {
    if expires_at_ms == 0 {
        return Ok(false);
    }

    let previous_i64: Option<i64> = tx
        .query_row(
            "SELECT observed_at_ms FROM e2ee_realtime_clock
             WHERE workspace_id = ?1 AND genesis_hex = ?2",
            params![&key.workspace_id.0, &key.genesis_hex],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    let previous = previous_i64
        .map(|v| from_sqlite_u64(v, "observed_at_ms"))
        .transpose()?
        .unwrap_or(0);

    if authenticated_now_ms.is_some_and(|trusted| {
        local_now_ms.saturating_sub(trusted) > REALTIME_CLOCK_SKEW_LIMIT_MS
            || previous.saturating_sub(trusted) > REALTIME_CLOCK_SKEW_LIMIT_MS
    }) {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "e2ee_realtime_clock_skew: local time or retained time is more than 10 minutes ahead of authenticated time",
        ));
    }

    let accepted_now = authenticated_now_ms
        .map(|trusted| trusted.max(previous))
        .unwrap_or(local_now_ms);
    let accepted_now_i64 = to_sqlite_i64(accepted_now, "observed_at_ms")?;
    tx.execute(
        "INSERT INTO e2ee_realtime_clock (workspace_id, genesis_hex, observed_at_ms)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(workspace_id, genesis_hex) DO UPDATE SET observed_at_ms = excluded.observed_at_ms",
        params![&key.workspace_id.0, &key.genesis_hex, accepted_now_i64],
    )
    .map_err(map_sql_err)?;

    Ok(expires_at_ms <= accepted_now)
}

/// Durable SQLite persistence for E2EE realtime RPC idempotency logs.
pub struct SqliteRealtimeJournalStore {
    db_path: PathBuf,
    conn: Mutex<Connection>,
}

impl SqliteRealtimeJournalStore {
    /// Opens or initializes the E2EE realtime journal SQLite database with `0o600`
    /// permissions, WAL mode, `synchronous = FULL`, and `BEGIN IMMEDIATE` schema setup.
    pub fn open(db_path: impl AsRef<Path>) -> PortResult<Self> {
        let db_path = db_path.as_ref().to_path_buf();
        if let Some(parent) = db_path.parent() {
            fs::create_dir_all(parent).map_err(map_io_unavailable)?;
            #[cfg(unix)]
            {
                use lody_telemetry::ResultObserveExt as _;
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
                    .log_debug_if_err("e2ee_realtime_journal.chmod_dir");
            }
        }
        precreate_private_file(&db_path)?;

        let mut conn = Connection::open(&db_path).map_err(map_sql_err)?;
        restrict_private_db_files(&db_path);
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = FULL;
             PRAGMA busy_timeout = 10000;
             PRAGMA foreign_keys = ON;",
        )
        .map_err(map_sql_err)?;

        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;
        let version: i64 = tx
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .map_err(map_sql_err)?;
        if version > REALTIME_JOURNAL_SCHEMA_VERSION {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_realtime_unsupported_schema: realtime journal requires a newer CLI",
            ));
        }
        tx.execute_batch(REALTIME_JOURNAL_SCHEMA_SQL)
            .map_err(map_sql_err)?;
        tx.execute_batch(&format!(
            "PRAGMA user_version = {REALTIME_JOURNAL_SCHEMA_VERSION};"
        ))
        .map_err(map_sql_err)?;
        tx.commit().map_err(map_sql_err)?;

        restrict_private_db_files(&db_path);
        Ok(Self {
            db_path,
            conn: Mutex::new(conn),
        })
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    /// Atomically retains and claims a request, or returns an existing `Pending` / `Completed` record.
    ///
    /// After a crash/reopen, previously `Pending` rows always return `Pending` and never re-claim.
    pub fn claim_or_load(
        &self,
        request: &RealtimeJournalClaimRequest,
        now_ms: u64,
    ) -> PortResult<RealtimeJournalClaimOutcome> {
        self.claim_or_load_with_clock(request, now_ms, None)
    }

    /// Atomically retains and claims a request using an optional authenticated clock reference.
    pub fn claim_or_load_with_clock(
        &self,
        request: &RealtimeJournalClaimRequest,
        local_now_ms: u64,
        authenticated_now_ms: Option<u64>,
    ) -> PortResult<RealtimeJournalClaimOutcome> {
        let (created_at_ms, expires_at_ms) = validate_claim_request(request)?;
        let req_digest = sha256_bytes(&request.sealed_request_bytes);
        let req_digest_hex = hex::encode(req_digest);

        let mut conn = self.conn.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;

        if let Some(existing) = query_row(&tx, &request.key)? {
            ensure_matching_request(&existing, request, req_digest)?;
            match existing.state {
                RealtimeJournalEntryState::Completed => {
                    tx.commit().map_err(map_sql_err)?;
                    return Ok(RealtimeJournalClaimOutcome::Completed(existing));
                }
                RealtimeJournalEntryState::Pending => {
                    tx.commit().map_err(map_sql_err)?;
                    return Ok(RealtimeJournalClaimOutcome::Pending(existing));
                }
                RealtimeJournalEntryState::Received => {
                    if check_and_update_clock_tx(
                        &tx,
                        &request.key,
                        existing.expires_at_ms,
                        local_now_ms,
                        authenticated_now_ms,
                    )? {
                        tx.commit().map_err(map_sql_err)?;
                        return Ok(RealtimeJournalClaimOutcome::Expired(existing));
                    }
                    let claim_id = Uuid::new_v4().to_string();
                    tx.execute(
                        "UPDATE e2ee_realtime_journal
                         SET state = 'pending', claim_id = ?1
                         WHERE workspace_id = ?2 AND genesis_hex = ?3
                           AND target_machine_id = ?4 AND request_id = ?5
                           AND state = 'received'",
                        params![
                            &claim_id,
                            &request.key.workspace_id.0,
                            &request.key.genesis_hex,
                            &request.key.target_machine_id,
                            &request.key.request_id,
                        ],
                    )
                    .map_err(map_sql_err)?;
                    let updated = query_row(&tx, &request.key)?.ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::Internal,
                            "e2ee_realtime_claim_missing: claimed row vanished",
                        )
                    })?;
                    tx.commit().map_err(map_sql_err)?;
                    restrict_private_db_files(&self.db_path);
                    return Ok(RealtimeJournalClaimOutcome::Claimed(updated));
                }
            }
        }

        if check_and_update_clock_tx(
            &tx,
            &request.key,
            request.expires_at_ms,
            local_now_ms,
            authenticated_now_ms,
        )? {
            tx.commit().map_err(map_sql_err)?;
            return Ok(RealtimeJournalClaimOutcome::Expired(RealtimeJournalEntry {
                key: request.key.clone(),
                state: RealtimeJournalEntryState::Received,
                requester_device_id: request.requester_device_id.clone(),
                sealed_request_bytes: request.sealed_request_bytes.clone(),
                request_digest: req_digest,
                claim_id: None,
                sealed_response_bytes: None,
                created_at_ms: request.created_at_ms,
                expires_at_ms: request.expires_at_ms,
            }));
        }

        let claim_id = Uuid::new_v4().to_string();
        tx.execute(
            "INSERT INTO e2ee_realtime_journal (
               workspace_id, genesis_hex, target_machine_id, request_id,
               state, requester_device_id, sealed_request_bytes, request_digest,
               claim_id, sealed_response_bytes, response_digest, created_at_ms, expires_at_ms
             ) VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?6, ?7, ?8, NULL, NULL, ?9, ?10)",
            params![
                &request.key.workspace_id.0,
                &request.key.genesis_hex,
                &request.key.target_machine_id,
                &request.key.request_id,
                &request.requester_device_id,
                &request.sealed_request_bytes,
                &req_digest_hex,
                &claim_id,
                created_at_ms,
                expires_at_ms,
            ],
        )
        .map_err(map_sql_err)?;

        let inserted = query_row(&tx, &request.key)?.ok_or_else(|| {
            PortError::new(
                PortErrorKind::Internal,
                "e2ee_realtime_insert_missing: inserted row vanished",
            )
        })?;
        tx.commit().map_err(map_sql_err)?;
        restrict_private_db_files(&self.db_path);
        Ok(RealtimeJournalClaimOutcome::Claimed(inserted))
    }

    /// Two-step durability helper: retains an authenticated request in `Received` state.
    pub fn receive(
        &self,
        request: &RealtimeJournalClaimRequest,
    ) -> PortResult<RealtimeJournalEntry> {
        let (created_at_ms, expires_at_ms) = validate_claim_request(request)?;
        let req_digest = sha256_bytes(&request.sealed_request_bytes);
        let req_digest_hex = hex::encode(req_digest);

        let mut conn = self.conn.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;

        if let Some(existing) = query_row(&tx, &request.key)? {
            ensure_matching_request(&existing, request, req_digest)?;
            tx.commit().map_err(map_sql_err)?;
            return Ok(existing);
        }

        tx.execute(
            "INSERT INTO e2ee_realtime_journal (
               workspace_id, genesis_hex, target_machine_id, request_id,
               state, requester_device_id, sealed_request_bytes, request_digest,
               claim_id, sealed_response_bytes, response_digest, created_at_ms, expires_at_ms
             ) VALUES (?1, ?2, ?3, ?4, 'received', ?5, ?6, ?7, NULL, NULL, NULL, ?8, ?9)",
            params![
                &request.key.workspace_id.0,
                &request.key.genesis_hex,
                &request.key.target_machine_id,
                &request.key.request_id,
                &request.requester_device_id,
                &request.sealed_request_bytes,
                &req_digest_hex,
                created_at_ms,
                expires_at_ms,
            ],
        )
        .map_err(map_sql_err)?;

        let inserted = query_row(&tx, &request.key)?.ok_or_else(|| {
            PortError::new(
                PortErrorKind::Internal,
                "e2ee_realtime_receive_missing: received row vanished",
            )
        })?;
        tx.commit().map_err(map_sql_err)?;
        restrict_private_db_files(&self.db_path);
        Ok(inserted)
    }

    /// Two-step durability helper: atomically checks expiry and transitions `Received` to `Pending`.
    pub fn claim_received(
        &self,
        key: &RealtimeJournalKey,
        claim_id: &str,
        local_now_ms: u64,
        authenticated_now_ms: Option<u64>,
    ) -> PortResult<RealtimeJournalClaimOutcome> {
        validate_key(key)?;
        if claim_id.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_realtime_request_invalid: claim_id must not be empty",
            ));
        }

        let mut conn = self.conn.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;

        let Some(existing) = query_row(&tx, key)? else {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "e2ee_realtime_request_missing: receive must commit before claim",
            ));
        };

        match existing.state {
            RealtimeJournalEntryState::Completed => {
                tx.commit().map_err(map_sql_err)?;
                Ok(RealtimeJournalClaimOutcome::Completed(existing))
            }
            RealtimeJournalEntryState::Pending => {
                tx.commit().map_err(map_sql_err)?;
                Ok(RealtimeJournalClaimOutcome::Pending(existing))
            }
            RealtimeJournalEntryState::Received => {
                if check_and_update_clock_tx(
                    &tx,
                    key,
                    existing.expires_at_ms,
                    local_now_ms,
                    authenticated_now_ms,
                )? {
                    tx.commit().map_err(map_sql_err)?;
                    return Ok(RealtimeJournalClaimOutcome::Expired(existing));
                }
                tx.execute(
                    "UPDATE e2ee_realtime_journal
                     SET state = 'pending', claim_id = ?1
                     WHERE workspace_id = ?2 AND genesis_hex = ?3
                       AND target_machine_id = ?4 AND request_id = ?5
                       AND state = 'received'",
                    params![
                        claim_id,
                        &key.workspace_id.0,
                        &key.genesis_hex,
                        &key.target_machine_id,
                        &key.request_id,
                    ],
                )
                .map_err(map_sql_err)?;
                let updated = query_row(&tx, key)?.ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Internal,
                        "e2ee_realtime_claim_missing: claimed row vanished",
                    )
                })?;
                tx.commit().map_err(map_sql_err)?;
                restrict_private_db_files(&self.db_path);
                Ok(RealtimeJournalClaimOutcome::Claimed(updated))
            }
        }
    }

    /// Commits the opaque encrypted response bytes for a `Pending` journal entry.
    ///
    /// Repeating `complete` with identical `sealed_response_bytes` is idempotent;
    /// passing different bytes returns `PortErrorKind::Conflict`.
    pub fn complete(
        &self,
        key: &RealtimeJournalKey,
        sealed_response_bytes: &[u8],
    ) -> PortResult<RealtimeJournalEntry> {
        self.complete_inner(key, None, sealed_response_bytes)
    }

    /// Commits the opaque encrypted response bytes only if the persisted `claim_id` matches.
    pub fn complete_with_claim(
        &self,
        key: &RealtimeJournalKey,
        claim_id: &str,
        sealed_response_bytes: &[u8],
    ) -> PortResult<RealtimeJournalEntry> {
        if claim_id.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_realtime_request_invalid: claim_id must not be empty",
            ));
        }
        self.complete_inner(key, Some(claim_id), sealed_response_bytes)
    }

    fn complete_inner(
        &self,
        key: &RealtimeJournalKey,
        expected_claim_id: Option<&str>,
        sealed_response_bytes: &[u8],
    ) -> PortResult<RealtimeJournalEntry> {
        validate_key(key)?;
        let resp_digest_hex = hex::encode(sha256_bytes(sealed_response_bytes));

        let mut conn = self.conn.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;

        let Some(existing) = query_row(&tx, key)? else {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "e2ee_realtime_request_missing: journal entry does not exist",
            ));
        };

        if let Some(expected_claim) = expected_claim_id
            && existing.claim_id.as_deref() != Some(expected_claim)
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_realtime_permit_invalid: only the original live claimant may finish",
            ));
        }

        match existing.state {
            RealtimeJournalEntryState::Completed => {
                if existing.sealed_response_bytes.as_deref() != Some(sealed_response_bytes) {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "e2ee_realtime_outcome_conflict: the first outcome is immutable",
                    ));
                }
                tx.commit().map_err(map_sql_err)?;
                Ok(existing)
            }
            RealtimeJournalEntryState::Pending => {
                tx.execute(
                    "UPDATE e2ee_realtime_journal
                     SET state = 'completed',
                         sealed_response_bytes = ?1,
                         response_digest = ?2
                     WHERE workspace_id = ?3 AND genesis_hex = ?4
                       AND target_machine_id = ?5 AND request_id = ?6
                       AND state = 'pending'",
                    params![
                        sealed_response_bytes,
                        &resp_digest_hex,
                        &key.workspace_id.0,
                        &key.genesis_hex,
                        &key.target_machine_id,
                        &key.request_id,
                    ],
                )
                .map_err(map_sql_err)?;
                let completed = query_row(&tx, key)?.ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Internal,
                        "e2ee_realtime_complete_missing: completed row vanished",
                    )
                })?;
                tx.commit().map_err(map_sql_err)?;
                restrict_private_db_files(&self.db_path);
                Ok(completed)
            }
            RealtimeJournalEntryState::Received => Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_realtime_permit_invalid: request has not been claimed",
            )),
        }
    }

    /// Deletes an unfinished (`Pending` or `Received`) entry; refuses to delete `Completed` entries.
    pub fn delete_pending(&self, key: &RealtimeJournalKey) -> PortResult<bool> {
        validate_key(key)?;
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;

        let Some(existing) = query_row(&tx, key)? else {
            tx.commit().map_err(map_sql_err)?;
            return Ok(false);
        };
        if existing.state == RealtimeJournalEntryState::Completed {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_realtime_completed_immutable: cannot delete completed journal entry",
            ));
        }
        let changed = tx
            .execute(
                "DELETE FROM e2ee_realtime_journal
                 WHERE workspace_id = ?1 AND genesis_hex = ?2
                   AND target_machine_id = ?3 AND request_id = ?4
                   AND state IN ('received', 'pending')",
                params![
                    &key.workspace_id.0,
                    &key.genesis_hex,
                    &key.target_machine_id,
                    &key.request_id,
                ],
            )
            .map_err(map_sql_err)?;
        tx.commit().map_err(map_sql_err)?;
        restrict_private_db_files(&self.db_path);
        Ok(changed > 0)
    }

    /// Removes expired entries (`expires_at_ms > 0 && expires_at_ms <= now_ms`), preserving `expires_at_ms == 0`.
    pub fn prune_expired(&self, now_ms: u64) -> PortResult<usize> {
        let now_i64 = to_sqlite_i64(now_ms, "now_ms")?;
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;
        let deleted = tx
            .execute(
                "DELETE FROM e2ee_realtime_journal
                 WHERE expires_at_ms > 0 AND expires_at_ms <= ?1",
                params![now_i64],
            )
            .map_err(map_sql_err)?;
        tx.commit().map_err(map_sql_err)?;
        restrict_private_db_files(&self.db_path);
        Ok(deleted)
    }

    /// Loads committed journal evidence without claiming execution.
    pub fn load(&self, key: &RealtimeJournalKey) -> PortResult<Option<RealtimeJournalEntry>> {
        validate_key(key)?;
        let conn = self.conn.lock();
        query_row(&conn, key)
    }

    /// Purges all journal and clock records belonging to `workspace_id` without affecting others.
    pub fn purge_workspace(&self, workspace_id: &WorkspaceId) -> PortResult<usize> {
        if workspace_id.0.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_realtime_request_invalid: workspace_id must not be empty",
            ));
        }
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;
        let deleted = tx
            .execute(
                "DELETE FROM e2ee_realtime_journal WHERE workspace_id = ?1",
                params![&workspace_id.0],
            )
            .map_err(map_sql_err)?;
        tx.execute(
            "DELETE FROM e2ee_realtime_clock WHERE workspace_id = ?1",
            params![&workspace_id.0],
        )
        .map_err(map_sql_err)?;
        tx.commit().map_err(map_sql_err)?;
        restrict_private_db_files(&self.db_path);
        Ok(deleted)
    }
}
