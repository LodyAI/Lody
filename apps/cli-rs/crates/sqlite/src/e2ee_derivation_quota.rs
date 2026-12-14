#![forbid(unsafe_code)]

use crate::{map_sql_err, restrict_private_db_files};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use parking_lot::Mutex;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

/// Matches `MAX_DERIVED_TURNS_PER_ORIGIN = 20` in TS `derivation-limits.ts` and `runtime::e2ee_trust`.
pub const DEFAULT_MEMBER_DERIVATION_CAP: usize = 20;
const DERIVATION_QUOTA_SCHEMA_VERSION: i64 = 1;

const DERIVATION_QUOTA_SCHEMA_SQL: &str = "
CREATE TABLE IF NOT EXISTS e2ee_member_derivation_reservations (
  workspace_id TEXT NOT NULL,
  genesis_hex TEXT NOT NULL,
  root_turn_id TEXT NOT NULL,
  member_user_id TEXT NOT NULL,
  reservation_id TEXT NOT NULL,
  root_session_id TEXT NOT NULL DEFAULT '',
  target_machine_id TEXT NOT NULL DEFAULT '',
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, genesis_hex, root_turn_id, member_user_id, reservation_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS e2ee_member_derivation_workspace_idx
  ON e2ee_member_derivation_reservations(workspace_id);
";

/// Durable quota bucket identity for a shared member's signed human root turn.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct MemberDerivationScope {
    pub workspace_id: WorkspaceId,
    pub genesis_hex: String,
    pub root_turn_id: String,
    pub member_user_id: String,
}

impl MemberDerivationScope {
    pub fn new(
        workspace_id: WorkspaceId,
        genesis_hex: impl Into<String>,
        root_turn_id: impl Into<String>,
        member_user_id: impl Into<String>,
    ) -> Self {
        Self {
            workspace_id,
            genesis_hex: genesis_hex.into(),
            root_turn_id: root_turn_id.into(),
            member_user_id: member_user_id.into(),
        }
    }

    pub fn from_genesis_bytes(
        workspace_id: WorkspaceId,
        genesis: &[u8; 32],
        root_turn_id: impl Into<String>,
        member_user_id: impl Into<String>,
    ) -> Self {
        Self::new(
            workspace_id,
            hex::encode(genesis),
            root_turn_id,
            member_user_id,
        )
    }
}

/// One durable reservation entry against a shared member's derivation quota.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct MemberDerivationQuotaReservation {
    pub scope: MemberDerivationScope,
    pub reservation_id: String,
    pub root_session_id: String,
    pub target_machine_id: String,
    pub created_at_ms: u64,
}

impl MemberDerivationQuotaReservation {
    pub fn new(
        scope: MemberDerivationScope,
        reservation_id: impl Into<String>,
        created_at_ms: u64,
    ) -> Self {
        Self {
            scope,
            reservation_id: reservation_id.into(),
            root_session_id: String::new(),
            target_machine_id: String::new(),
            created_at_ms,
        }
    }

    pub fn with_root_session_id(mut self, root_session_id: impl Into<String>) -> Self {
        self.root_session_id = root_session_id.into();
        self
    }

    pub fn with_target_machine_id(mut self, target_machine_id: impl Into<String>) -> Self {
        self.target_machine_id = target_machine_id.into();
        self
    }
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

fn validate_scope(scope: &MemberDerivationScope) -> PortResult<()> {
    if scope.workspace_id.0.trim().is_empty()
        || scope.genesis_hex.trim().is_empty()
        || scope.root_turn_id.trim().is_empty()
        || scope.member_user_id.trim().is_empty()
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_derivation_scope_invalid: workspace_id, genesis_hex, root_turn_id, and member_user_id are required",
        ));
    }
    Ok(())
}

fn validate_reservation(res: &MemberDerivationQuotaReservation) -> PortResult<i64> {
    validate_scope(&res.scope)?;
    if res.reservation_id.trim().is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_derivation_reservation_invalid: reservation_id must not be empty",
        ));
    }
    i64::try_from(res.created_at_ms).map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_derivation_reservation_invalid: created_at_ms exceeds i64::MAX",
        )
    })
}

/// Durable SQLite store enforcing the 20-derivation quota per shared member root turn.
pub struct SqliteMemberDerivationQuotaStore {
    db_path: PathBuf,
    conn: Mutex<Connection>,
}

impl SqliteMemberDerivationQuotaStore {
    /// Opens or initializes the quota database with `0o600` permissions, WAL mode,
    /// `synchronous = FULL`, and `BEGIN IMMEDIATE` schema creation.
    pub fn open(db_path: impl AsRef<Path>) -> PortResult<Self> {
        let db_path = db_path.as_ref().to_path_buf();
        if let Some(parent) = db_path.parent() {
            fs::create_dir_all(parent).map_err(map_io_unavailable)?;
            #[cfg(unix)]
            {
                use lody_telemetry::ResultObserveExt as _;
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
                    .log_debug_if_err("e2ee_derivation_quota.chmod_dir");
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
        if version > DERIVATION_QUOTA_SCHEMA_VERSION {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_derivation_unsupported_schema: quota database requires a newer CLI",
            ));
        }
        tx.execute_batch(DERIVATION_QUOTA_SCHEMA_SQL)
            .map_err(map_sql_err)?;
        tx.execute_batch(&format!(
            "PRAGMA user_version = {DERIVATION_QUOTA_SCHEMA_VERSION};"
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

    /// Reserves a single derivation slot using the default cap of 20.
    pub fn reserve_default(
        &self,
        reservation: &MemberDerivationQuotaReservation,
    ) -> PortResult<()> {
        self.reserve(reservation, DEFAULT_MEMBER_DERIVATION_CAP)
    }

    /// Atomically reserves a single derivation slot under `cap`.
    pub fn reserve(
        &self,
        reservation: &MemberDerivationQuotaReservation,
        cap: usize,
    ) -> PortResult<()> {
        self.reserve_many(std::slice::from_ref(reservation), cap)
    }

    /// Atomically checks and inserts all `reservations` inside one `BEGIN IMMEDIATE` transaction.
    ///
    /// Existing reservations with matching identity metadata succeed idempotently; exceeding `cap`
    /// rolls back the entire batch and returns `PortErrorKind::Forbidden`.
    pub fn reserve_many(
        &self,
        reservations: &[MemberDerivationQuotaReservation],
        cap: usize,
    ) -> PortResult<()> {
        if reservations.is_empty() {
            return Ok(());
        }
        let mut validated = Vec::with_capacity(reservations.len());
        for res in reservations {
            let created_at_ms = validate_reservation(res)?;
            validated.push((res, created_at_ms));
        }

        let mut conn = self.conn.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;

        for (res, created_at_ms) in validated {
            let existing: Option<(String, String)> = tx
                .query_row(
                    "SELECT root_session_id, target_machine_id
                     FROM e2ee_member_derivation_reservations
                     WHERE workspace_id = ?1 AND genesis_hex = ?2 AND root_turn_id = ?3
                       AND member_user_id = ?4 AND reservation_id = ?5",
                    params![
                        &res.scope.workspace_id.0,
                        &res.scope.genesis_hex,
                        &res.scope.root_turn_id,
                        &res.scope.member_user_id,
                        &res.reservation_id,
                    ],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(map_sql_err)?;

            if let Some((existing_session, existing_machine)) = existing {
                if existing_session != res.root_session_id
                    || existing_machine != res.target_machine_id
                {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "e2ee_derivation_identity_conflict: reservation ID is already bound to another session or machine",
                    ));
                }
                continue;
            }

            let count_i64: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM e2ee_member_derivation_reservations
                     WHERE workspace_id = ?1 AND genesis_hex = ?2
                       AND root_turn_id = ?3 AND member_user_id = ?4",
                    params![
                        &res.scope.workspace_id.0,
                        &res.scope.genesis_hex,
                        &res.scope.root_turn_id,
                        &res.scope.member_user_id,
                    ],
                    |row| row.get(0),
                )
                .map_err(map_sql_err)?;
            let count = usize::try_from(count_i64).map_err(|_| {
                PortError::new(
                    PortErrorKind::Internal,
                    "e2ee_derivation_quota_corrupt: negative reservation count",
                )
            })?;

            if count >= cap {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    format!(
                        "e2ee_derivation_quota_exceeded: a shared member root is limited to {cap} active reservations"
                    ),
                ));
            }

            tx.execute(
                "INSERT INTO e2ee_member_derivation_reservations (
                   workspace_id, genesis_hex, root_turn_id, member_user_id,
                   reservation_id, root_session_id, target_machine_id, created_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    &res.scope.workspace_id.0,
                    &res.scope.genesis_hex,
                    &res.scope.root_turn_id,
                    &res.scope.member_user_id,
                    &res.reservation_id,
                    &res.root_session_id,
                    &res.target_machine_id,
                    created_at_ms,
                ],
            )
            .map_err(map_sql_err)?;
        }

        tx.commit().map_err(map_sql_err)?;
        restrict_private_db_files(&self.db_path);
        Ok(())
    }

    /// Releases a reservation by scope and `reservation_id`.
    pub fn release(&self, scope: &MemberDerivationScope, reservation_id: &str) -> PortResult<bool> {
        validate_scope(scope)?;
        if reservation_id.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_derivation_reservation_invalid: reservation_id must not be empty",
            ));
        }

        let mut conn = self.conn.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;
        let changed = tx
            .execute(
                "DELETE FROM e2ee_member_derivation_reservations
                 WHERE workspace_id = ?1 AND genesis_hex = ?2 AND root_turn_id = ?3
                   AND member_user_id = ?4 AND reservation_id = ?5",
                params![
                    &scope.workspace_id.0,
                    &scope.genesis_hex,
                    &scope.root_turn_id,
                    &scope.member_user_id,
                    reservation_id,
                ],
            )
            .map_err(map_sql_err)?;
        tx.commit().map_err(map_sql_err)?;
        restrict_private_db_files(&self.db_path);
        Ok(changed > 0)
    }

    /// Releases a reservation only when its recorded `target_machine_id` also matches.
    pub fn release_matching_target(
        &self,
        scope: &MemberDerivationScope,
        reservation_id: &str,
        target_machine_id: &str,
    ) -> PortResult<bool> {
        validate_scope(scope)?;
        if reservation_id.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_derivation_reservation_invalid: reservation_id must not be empty",
            ));
        }

        let mut conn = self.conn.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;
        let changed = tx
            .execute(
                "DELETE FROM e2ee_member_derivation_reservations
                 WHERE workspace_id = ?1 AND genesis_hex = ?2 AND root_turn_id = ?3
                   AND member_user_id = ?4 AND reservation_id = ?5 AND target_machine_id = ?6",
                params![
                    &scope.workspace_id.0,
                    &scope.genesis_hex,
                    &scope.root_turn_id,
                    &scope.member_user_id,
                    reservation_id,
                    target_machine_id,
                ],
            )
            .map_err(map_sql_err)?;
        tx.commit().map_err(map_sql_err)?;
        restrict_private_db_files(&self.db_path);
        Ok(changed > 0)
    }

    /// Returns the number of active reservations for `scope`.
    pub fn count(&self, scope: &MemberDerivationScope) -> PortResult<usize> {
        validate_scope(scope)?;
        let conn = self.conn.lock();
        let count_i64: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM e2ee_member_derivation_reservations
                 WHERE workspace_id = ?1 AND genesis_hex = ?2
                   AND root_turn_id = ?3 AND member_user_id = ?4",
                params![
                    &scope.workspace_id.0,
                    &scope.genesis_hex,
                    &scope.root_turn_id,
                    &scope.member_user_id,
                ],
                |row| row.get(0),
            )
            .map_err(map_sql_err)?;
        usize::try_from(count_i64).map_err(|_| {
            PortError::new(
                PortErrorKind::Internal,
                "e2ee_derivation_quota_corrupt: negative reservation count",
            )
        })
    }

    /// Deletes all reservation rows belonging to `workspace_id` without affecting other workspaces.
    pub fn purge_workspace(&self, workspace_id: &WorkspaceId) -> PortResult<usize> {
        if workspace_id.0.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_derivation_scope_invalid: workspace_id must not be empty",
            ));
        }
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;
        let deleted = tx
            .execute(
                "DELETE FROM e2ee_member_derivation_reservations WHERE workspace_id = ?1",
                params![&workspace_id.0],
            )
            .map_err(map_sql_err)?;
        tx.commit().map_err(map_sql_err)?;
        restrict_private_db_files(&self.db_path);
        Ok(deleted)
    }
}
