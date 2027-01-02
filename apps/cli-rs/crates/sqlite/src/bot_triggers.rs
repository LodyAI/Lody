#![forbid(unsafe_code)]

//! Host-local SQLite persistence for Bot Triggers (`bot-triggers-<hash>.sqlite`, schema v1).
//!
//! Mirrors `apps/cli/src/automations/connectors/schema.ts` and
//! `apps/cli/src/automations/connectors/service.ts` table-for-table and column-for-column so
//! Stable TS and Lody Next Rust can open, read, and write the exact same SQLite file cleanly.

use crate::{SqliteDataLayout, map_sql_err};
use lody_ports::{
    BotTriggerStorePort, BotTriggerStoreScope, PortError, PortErrorKind, PortResult,
    StoredBotTriggerContextRow, StoredBotTriggerRow, StoredBotTriggerTurnRow,
};
use parking_lot::Mutex;
use rusqlite::{Connection, OptionalExtension, Row, Transaction, TransactionBehavior, params};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

pub const BOT_CONNECTOR_SCHEMA_VERSION: i32 = 1;
const SETTLED_TRIGGER_TURNS_RETENTION: i64 = 2_000;

/// Exact 12-table / 16-index DDL matching `apps/cli/src/automations/connectors/schema.ts`.
const BOT_CONNECTOR_DDL: &str = r#"
  CREATE TABLE IF NOT EXISTS bot_triggers (
    id TEXT PRIMARY KEY,
    bot_id TEXT,
    bot_session_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    plugin_id TEXT NOT NULL,
    schedule_id TEXT,
    title TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    config_json TEXT,
    instruction TEXT NOT NULL,
    policy_json TEXT NOT NULL,
    cursor_json TEXT,
    pending_events_json TEXT NOT NULL DEFAULT '[]',
    coalesce_due_at INTEGER NOT NULL DEFAULT 0,
    next_poll_at INTEGER NOT NULL DEFAULT 0,
    last_check_at INTEGER,
    last_triggered_at INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS bot_triggers_session
    ON bot_triggers(bot_session_id);
  CREATE INDEX IF NOT EXISTS bot_triggers_due
    ON bot_triggers(enabled, next_poll_at);
  CREATE INDEX IF NOT EXISTS bot_triggers_coalesce
    ON bot_triggers(enabled, coalesce_due_at);
  CREATE INDEX IF NOT EXISTS bot_triggers_bot
    ON bot_triggers(bot_id);

  CREATE TABLE IF NOT EXISTS bot_trigger_turns (
    user_turn_id TEXT PRIMARY KEY,
    bot_id TEXT,
    bot_session_id TEXT NOT NULL,
    primary_session_id TEXT,
    trigger_id TEXT NOT NULL,
    subject_key TEXT,
    ephemeral_context INTEGER NOT NULL DEFAULT 0,
    work_item_id TEXT,
    plugin_id TEXT,
    trigger_title TEXT,
    event_count INTEGER NOT NULL DEFAULT 0,
    external_refs_json TEXT,
    policy_json TEXT NOT NULL,
    dispatched_children INTEGER NOT NULL DEFAULT 0,
    settled_at INTEGER,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (trigger_id) REFERENCES bot_triggers(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS bot_trigger_turns_active
    ON bot_trigger_turns(trigger_id, settled_at);

  CREATE TABLE IF NOT EXISTS bot_trigger_contexts (
    trigger_id TEXT NOT NULL,
    subject_key TEXT NOT NULL,
    context_session_id TEXT NOT NULL,
    turn_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    PRIMARY KEY (trigger_id, subject_key),
    FOREIGN KEY (trigger_id) REFERENCES bot_triggers(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS bot_trigger_contexts_used
    ON bot_trigger_contexts(trigger_id, last_used_at);

  CREATE TABLE IF NOT EXISTS bot_connections (
    id TEXT PRIMARY KEY,
    bot_id TEXT,
    bot_session_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    plugin_id TEXT NOT NULL,
    title TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    config_json TEXT NOT NULL,
    remote_bot_name TEXT,
    remote_bot_id TEXT,
    last_connected_at INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS bot_connections_bot
    ON bot_connections(bot_id);
  CREATE INDEX IF NOT EXISTS bot_connections_session
    ON bot_connections(bot_session_id);

  CREATE TABLE IF NOT EXISTS bot_connector_identities (
    connection_id TEXT NOT NULL,
    tenant_key TEXT NOT NULL DEFAULT '',
    external_user_id TEXT NOT NULL,
    plugin_id TEXT NOT NULL,
    lody_user_id TEXT NOT NULL,
    display_name TEXT,
    dm_chat_id TEXT,
    bound_at INTEGER NOT NULL,
    PRIMARY KEY (connection_id, tenant_key, external_user_id),
    FOREIGN KEY (connection_id) REFERENCES bot_connections(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS bot_connector_pairings (
    pairing_id TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL,
    plugin_id TEXT NOT NULL,
    tenant_key TEXT NOT NULL DEFAULT '',
    external_user_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    code TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (connection_id) REFERENCES bot_connections(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS bot_connector_pairings_conn
    ON bot_connector_pairings(connection_id, expires_at);

  CREATE TABLE IF NOT EXISTS bot_connector_seen_events (
    connection_id TEXT NOT NULL,
    event_key TEXT NOT NULL,
    seen_at INTEGER NOT NULL,
    PRIMARY KEY (connection_id, event_key),
    FOREIGN KEY (connection_id) REFERENCES bot_connections(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS bot_connector_seen_events_at
    ON bot_connector_seen_events(connection_id, seen_at);

  CREATE TABLE IF NOT EXISTS bot_channel_contexts (
    connection_id TEXT NOT NULL,
    conversation_key TEXT NOT NULL,
    context_session_id TEXT NOT NULL UNIQUE,
    bot_id TEXT,
    primary_session_id TEXT NOT NULL,
    plugin_id TEXT NOT NULL,
    tenant_key TEXT NOT NULL DEFAULT '',
    chat_id TEXT NOT NULL,
    group_scope_id TEXT,
    chat_type TEXT NOT NULL DEFAULT 'p2p',
    thread_id TEXT,
    external_user_id TEXT NOT NULL,
    title TEXT NOT NULL,
    last_inbound_message_id TEXT,
    last_inbound_user_turn_id TEXT,
    work_item_id TEXT,
    turn_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    PRIMARY KEY (connection_id, conversation_key),
    FOREIGN KEY (connection_id) REFERENCES bot_connections(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS bot_channel_contexts_session
    ON bot_channel_contexts(context_session_id);
  CREATE INDEX IF NOT EXISTS bot_channel_contexts_bot
    ON bot_channel_contexts(bot_id);

  CREATE TABLE IF NOT EXISTS bot_channel_deliveries (
    context_session_id TEXT NOT NULL,
    assistant_turn_id TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    remote_message_id TEXT,
    status TEXT NOT NULL,
    error TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (context_session_id, assistant_turn_id),
    FOREIGN KEY (connection_id) REFERENCES bot_connections(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS bot_channel_deliveries_conn
    ON bot_channel_deliveries(connection_id, created_at);

  CREATE TABLE IF NOT EXISTS bot_channel_inbound_turns (
    context_session_id TEXT NOT NULL,
    user_turn_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    thread_id TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (context_session_id, user_turn_id),
    FOREIGN KEY (context_session_id) REFERENCES bot_channel_contexts(context_session_id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS bot_channel_inbound_turns_created
    ON bot_channel_inbound_turns(context_session_id, created_at);

  CREATE TABLE IF NOT EXISTS bot_connector_groups (
    connection_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    tenant_key TEXT NOT NULL DEFAULT '',
    title TEXT,
    last_seen_at INTEGER NOT NULL,
    PRIMARY KEY (connection_id, chat_id),
    FOREIGN KEY (connection_id) REFERENCES bot_connections(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS bot_connector_groups_seen
    ON bot_connector_groups(connection_id, last_seen_at);

  CREATE TABLE IF NOT EXISTS bot_channel_card_actions (
    token TEXT PRIMARY KEY,
    card_group_id TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    context_session_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    group_scope_id TEXT,
    chat_type TEXT NOT NULL DEFAULT 'p2p',
    anchor_message_id TEXT,
    action_id TEXT NOT NULL,
    label TEXT NOT NULL,
    intent_json TEXT NOT NULL,
    card_json TEXT NOT NULL,
    resolved_at INTEGER,
    resolved_by_external_user_id TEXT,
    resolved_action_label TEXT,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (connection_id) REFERENCES bot_connections(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS bot_channel_card_actions_group
    ON bot_channel_card_actions(card_group_id);
  CREATE INDEX IF NOT EXISTS bot_channel_card_actions_conn
    ON bot_channel_card_actions(connection_id, created_at);
"#;

fn ensure_private_dir(dir: &Path) -> PortResult<()> {
    fs::create_dir_all(dir)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    #[cfg(unix)]
    {
        use lody_telemetry::ResultObserveExt as _;
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .log_debug_if_err("bot_triggers_db.chmod_dir");
    }
    Ok(())
}

#[cfg_attr(not(unix), allow(unused_variables))]
fn restrict_private_file(path: &Path) {
    #[cfg(unix)]
    {
        use lody_telemetry::ResultObserveExt as _;
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .log_debug_if_err("bot_triggers_db.chmod_file");
    }
}

fn table_has_column(tx: &Transaction<'_>, table: &str, column: &str) -> PortResult<bool> {
    let mut stmt = tx
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(map_sql_err)?;
    let mut rows = stmt.query([]).map_err(map_sql_err)?;
    while let Some(row) = rows.next().map_err(map_sql_err)? {
        let name: String = row.get(1).map_err(map_sql_err)?;
        if name == column {
            return Ok(true);
        }
    }
    Ok(false)
}

fn ensure_column(
    tx: &Transaction<'_>,
    table: &str,
    column: &str,
    ddl_type: &str,
) -> PortResult<()> {
    if !table_has_column(tx, table, column)? {
        tx.execute_batch(&format!(
            "ALTER TABLE {table} ADD COLUMN {column} {ddl_type};"
        ))
        .map_err(map_sql_err)?;
    }
    Ok(())
}

fn open_bot_triggers_connection(path: &Path) -> PortResult<Connection> {
    if let Some(parent) = path.parent() {
        ensure_private_dir(parent)?;
    }
    let mut conn = Connection::open(path).map_err(map_sql_err)?;
    restrict_private_file(path);
    conn.pragma_update(None, "journal_mode", "WAL")
        .map_err(map_sql_err)?;
    conn.pragma_update(None, "busy_timeout", 5_000i64)
        .map_err(map_sql_err)?;
    conn.pragma_update(None, "foreign_keys", "ON")
        .map_err(map_sql_err)?;

    let version: i32 = conn
        .query_row("PRAGMA user_version;", [], |row| row.get(0))
        .map_err(map_sql_err)?;
    if version > BOT_CONNECTOR_SCHEMA_VERSION {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "BOT_CONNECTOR_DATABASE_VERSION_UNSUPPORTED",
        ));
    }

    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    if version < BOT_CONNECTOR_SCHEMA_VERSION {
        tx.execute_batch(BOT_CONNECTOR_DDL).map_err(map_sql_err)?;
        tx.pragma_update(None, "user_version", BOT_CONNECTOR_SCHEMA_VERSION)
            .map_err(map_sql_err)?;
    } else {
        ensure_column(&tx, "bot_channel_contexts", "group_scope_id", "TEXT")?;
        ensure_column(&tx, "bot_channel_card_actions", "group_scope_id", "TEXT")?;
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(conn)
}

fn parse_trigger_row(row: &Row<'_>) -> rusqlite::Result<StoredBotTriggerRow> {
    let enabled_int: i64 = row.get(7)?;
    Ok(StoredBotTriggerRow {
        id: row.get(0)?,
        bot_id: row.get(1)?,
        bot_session_id: row.get(2)?,
        owner_user_id: row.get(3)?,
        plugin_id: row.get(4)?,
        schedule_id: row.get(5)?,
        title: row.get(6)?,
        enabled: enabled_int != 0,
        config_json: row.get(8)?,
        instruction: row.get(9)?,
        policy_json: row.get(10)?,
        cursor_json: row.get(11)?,
        pending_events_json: row.get(12)?,
        coalesce_due_at: row.get(13)?,
        next_poll_at: row.get(14)?,
        last_check_at: row.get(15)?,
        last_triggered_at: row.get(16)?,
        last_error: row.get(17)?,
        created_at: row.get(18)?,
        updated_at: row.get(19)?,
    })
}

fn parse_turn_row(row: &Row<'_>) -> rusqlite::Result<StoredBotTriggerTurnRow> {
    let eph_int: i64 = row.get(6)?;
    Ok(StoredBotTriggerTurnRow {
        user_turn_id: row.get(0)?,
        bot_id: row.get(1)?,
        bot_session_id: row.get(2)?,
        primary_session_id: row.get(3)?,
        trigger_id: row.get(4)?,
        subject_key: row.get(5)?,
        ephemeral_context: eph_int != 0,
        work_item_id: row.get(7)?,
        plugin_id: row.get(8)?,
        trigger_title: row.get(9)?,
        event_count: row.get(10)?,
        external_refs_json: row.get(11)?,
        policy_json: row.get(12)?,
        dispatched_children: row.get(13)?,
        settled_at: row.get(14)?,
        created_at: row.get(15)?,
    })
}

fn parse_context_row(row: &Row<'_>) -> rusqlite::Result<StoredBotTriggerContextRow> {
    Ok(StoredBotTriggerContextRow {
        trigger_id: row.get(0)?,
        subject_key: row.get(1)?,
        context_session_id: row.get(2)?,
        turn_count: row.get(3)?,
        created_at: row.get(4)?,
        last_used_at: row.get(5)?,
    })
}

const SELECT_TRIGGER_COLS: &str = "
  id, bot_id, bot_session_id, owner_user_id, plugin_id, schedule_id, title,
  enabled, config_json, instruction, policy_json, cursor_json, pending_events_json,
  coalesce_due_at, next_poll_at, last_check_at, last_triggered_at, last_error,
  created_at, updated_at
";

const SELECT_TURN_COLS: &str = "
  user_turn_id, bot_id, bot_session_id, primary_session_id, trigger_id,
  subject_key, ephemeral_context, work_item_id, plugin_id, trigger_title,
  event_count, external_refs_json, policy_json, dispatched_children,
  settled_at, created_at
";

fn prune_settled_trigger_turns_tx(tx: &Transaction<'_>) -> PortResult<()> {
    let count: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM bot_trigger_turns WHERE settled_at IS NOT NULL",
            [],
            |row| row.get(0),
        )
        .map_err(map_sql_err)?;
    if count <= SETTLED_TRIGGER_TURNS_RETENTION {
        return Ok(());
    }
    tx.execute(
        "DELETE FROM bot_trigger_turns
         WHERE settled_at IS NOT NULL
           AND user_turn_id NOT IN (
             SELECT user_turn_id FROM bot_trigger_turns
             WHERE settled_at IS NOT NULL
             ORDER BY settled_at DESC, created_at DESC
             LIMIT ?1
           )",
        params![SETTLED_TRIGGER_TURNS_RETENTION],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

pub struct SqliteBotTriggerStore {
    layout: SqliteDataLayout,
    conns: Mutex<HashMap<PathBuf, Connection>>,
}

impl SqliteBotTriggerStore {
    pub fn new(layout: SqliteDataLayout) -> Self {
        Self {
            layout,
            conns: Mutex::new(HashMap::new()),
        }
    }

    pub fn db_path(&self, scope: &BotTriggerStoreScope) -> PathBuf {
        self.layout
            .bot_triggers_db_for_workspace(&scope.machine_id.0, &scope.workspace_id.0)
    }

    fn with_conn<T>(
        &self,
        scope: &BotTriggerStoreScope,
        f: impl FnOnce(&mut Connection) -> PortResult<T>,
    ) -> PortResult<T> {
        let path = self.db_path(scope);
        let mut guard = self.conns.lock();
        if !guard.contains_key(&path) {
            let conn = open_bot_triggers_connection(&path)?;
            guard.insert(path.clone(), conn);
        }
        let Some(conn) = guard.get_mut(&path) else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "bot triggers SQLite handle missing after open",
            ));
        };
        f(conn)
    }
}

impl BotTriggerStorePort for SqliteBotTriggerStore {
    fn list_triggers(&self, scope: &BotTriggerStoreScope) -> PortResult<Vec<StoredBotTriggerRow>> {
        self.with_conn(scope, |conn| {
            let sql =
                format!("SELECT {SELECT_TRIGGER_COLS} FROM bot_triggers ORDER BY created_at ASC");
            let mut stmt = conn.prepare(&sql).map_err(map_sql_err)?;
            let mut rows = stmt.query([]).map_err(map_sql_err)?;
            let mut out = Vec::new();
            while let Some(row) = rows.next().map_err(map_sql_err)? {
                out.push(parse_trigger_row(row).map_err(map_sql_err)?);
            }
            Ok(out)
        })
    }

    fn get_trigger(
        &self,
        scope: &BotTriggerStoreScope,
        trigger_id: &str,
    ) -> PortResult<Option<StoredBotTriggerRow>> {
        self.with_conn(scope, |conn| {
            let sql = format!("SELECT {SELECT_TRIGGER_COLS} FROM bot_triggers WHERE id = ?1");
            conn.query_row(&sql, params![trigger_id], parse_trigger_row)
                .optional()
                .map_err(map_sql_err)
        })
    }

    fn upsert_trigger(
        &self,
        scope: &BotTriggerStoreScope,
        row: &StoredBotTriggerRow,
    ) -> PortResult<()> {
        self.with_conn(scope, |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(map_sql_err)?;
            tx.execute(
                "INSERT INTO bot_triggers (
                  id, bot_id, bot_session_id,
                  owner_user_id, plugin_id, schedule_id, title,
                  enabled, config_json, instruction, policy_json, cursor_json,
                  pending_events_json, coalesce_due_at, next_poll_at, last_check_at,
                  last_triggered_at, last_error, created_at, updated_at
                ) VALUES (
                  ?1, ?2, ?3,
                  ?4, ?5, ?6, ?7,
                  ?8, ?9, ?10, ?11, ?12,
                  ?13, ?14, ?15, ?16,
                  ?17, ?18, ?19, ?20
                )
                ON CONFLICT(id) DO UPDATE SET
                  bot_id = COALESCE(excluded.bot_id, bot_triggers.bot_id),
                  bot_session_id = excluded.bot_session_id,
                  title = excluded.title,
                  enabled = excluded.enabled,
                  config_json = excluded.config_json,
                  instruction = excluded.instruction,
                  policy_json = excluded.policy_json,
                  cursor_json = excluded.cursor_json,
                  pending_events_json = excluded.pending_events_json,
                  coalesce_due_at = excluded.coalesce_due_at,
                  next_poll_at = excluded.next_poll_at,
                  last_check_at = excluded.last_check_at,
                  last_triggered_at = excluded.last_triggered_at,
                  last_error = excluded.last_error,
                  updated_at = excluded.updated_at",
                params![
                    row.id,
                    row.bot_id,
                    row.bot_session_id,
                    row.owner_user_id,
                    row.plugin_id,
                    row.schedule_id,
                    row.title,
                    i64::from(row.enabled),
                    row.config_json,
                    row.instruction,
                    row.policy_json,
                    row.cursor_json,
                    row.pending_events_json,
                    row.coalesce_due_at,
                    row.next_poll_at,
                    row.last_check_at,
                    row.last_triggered_at,
                    row.last_error,
                    row.created_at,
                    row.updated_at,
                ],
            )
            .map_err(map_sql_err)?;
            tx.commit().map_err(map_sql_err)?;
            Ok(())
        })
    }

    fn delete_trigger(
        &self,
        scope: &BotTriggerStoreScope,
        trigger_id: &str,
    ) -> PortResult<Vec<String>> {
        self.with_conn(scope, |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(map_sql_err)?;
            let mut context_ids = Vec::new();
            {
                let mut stmt = tx
                    .prepare(
                        "SELECT context_session_id FROM bot_trigger_contexts WHERE trigger_id = ?1",
                    )
                    .map_err(map_sql_err)?;
                let mut rows = stmt.query(params![trigger_id]).map_err(map_sql_err)?;
                while let Some(row) = rows.next().map_err(map_sql_err)? {
                    let sid: String = row.get(0).map_err(map_sql_err)?;
                    if !sid.is_empty() && !context_ids.contains(&sid) {
                        context_ids.push(sid);
                    }
                }
            }
            tx.execute(
                "DELETE FROM bot_trigger_turns WHERE trigger_id = ?1",
                params![trigger_id],
            )
            .map_err(map_sql_err)?;
            tx.execute(
                "DELETE FROM bot_trigger_contexts WHERE trigger_id = ?1",
                params![trigger_id],
            )
            .map_err(map_sql_err)?;
            tx.execute(
                "DELETE FROM bot_triggers WHERE id = ?1",
                params![trigger_id],
            )
            .map_err(map_sql_err)?;
            tx.commit().map_err(map_sql_err)?;
            Ok(context_ids)
        })
    }

    fn list_due_poll_triggers(
        &self,
        scope: &BotTriggerStoreScope,
        now_ms: i64,
    ) -> PortResult<Vec<StoredBotTriggerRow>> {
        self.with_conn(scope, |conn| {
            let sql = format!(
                "SELECT {SELECT_TRIGGER_COLS} FROM bot_triggers
                 WHERE enabled = 1 AND next_poll_at > 0 AND next_poll_at <= ?1
                 ORDER BY next_poll_at ASC
                 LIMIT 16"
            );
            let mut stmt = conn.prepare(&sql).map_err(map_sql_err)?;
            let mut rows = stmt.query(params![now_ms]).map_err(map_sql_err)?;
            let mut out = Vec::new();
            while let Some(row) = rows.next().map_err(map_sql_err)? {
                out.push(parse_trigger_row(row).map_err(map_sql_err)?);
            }
            Ok(out)
        })
    }

    fn list_due_coalesce_triggers(
        &self,
        scope: &BotTriggerStoreScope,
        now_ms: i64,
    ) -> PortResult<Vec<StoredBotTriggerRow>> {
        self.with_conn(scope, |conn| {
            let sql = format!(
                "SELECT {SELECT_TRIGGER_COLS} FROM bot_triggers
                 WHERE enabled = 1 AND coalesce_due_at > 0 AND coalesce_due_at <= ?1
                 ORDER BY coalesce_due_at ASC
                 LIMIT 16"
            );
            let mut stmt = conn.prepare(&sql).map_err(map_sql_err)?;
            let mut rows = stmt.query(params![now_ms]).map_err(map_sql_err)?;
            let mut out = Vec::new();
            while let Some(row) = rows.next().map_err(map_sql_err)? {
                out.push(parse_trigger_row(row).map_err(map_sql_err)?);
            }
            Ok(out)
        })
    }

    fn next_due_deadline_ms(&self, scope: &BotTriggerStoreScope) -> PortResult<Option<i64>> {
        let path = self.db_path(scope);
        {
            let guard = self.conns.lock();
            if !guard.contains_key(&path) && !path.exists() {
                return Ok(None);
            }
        }
        self.with_conn(scope, |conn| {
            let next_poll: Option<i64> = conn
                .query_row(
                    "SELECT MIN(next_poll_at) FROM bot_triggers WHERE enabled = 1 AND next_poll_at > 0",
                    [],
                    |row| row.get(0),
                )
                .map_err(map_sql_err)?;
            let next_coalesce: Option<i64> = conn
                .query_row(
                    "SELECT MIN(coalesce_due_at) FROM bot_triggers WHERE enabled = 1 AND coalesce_due_at > 0",
                    [],
                    |row| row.get(0),
                )
                .map_err(map_sql_err)?;
            Ok([next_poll, next_coalesce]
                .into_iter()
                .flatten()
                .filter(|v| *v > 0)
                .min())
        })
    }

    fn active_subject_keys(
        &self,
        scope: &BotTriggerStoreScope,
        trigger_id: &str,
        default_subject_key: &str,
    ) -> PortResult<Vec<String>> {
        self.with_conn(scope, |conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT DISTINCT COALESCE(subject_key, ?1)
                     FROM bot_trigger_turns
                     WHERE trigger_id = ?2 AND settled_at IS NULL",
                )
                .map_err(map_sql_err)?;
            let mut rows = stmt
                .query(params![default_subject_key, trigger_id])
                .map_err(map_sql_err)?;
            let mut out = Vec::new();
            while let Some(row) = rows.next().map_err(map_sql_err)? {
                out.push(row.get::<_, String>(0).map_err(map_sql_err)?);
            }
            Ok(out)
        })
    }

    fn get_trigger_context(
        &self,
        scope: &BotTriggerStoreScope,
        trigger_id: &str,
        subject_key: &str,
    ) -> PortResult<Option<StoredBotTriggerContextRow>> {
        self.with_conn(scope, |conn| {
            conn.query_row(
                "SELECT trigger_id, subject_key, context_session_id, turn_count, created_at, last_used_at
                 FROM bot_trigger_contexts
                 WHERE trigger_id = ?1 AND subject_key = ?2",
                params![trigger_id, subject_key],
                parse_context_row,
            )
            .optional()
            .map_err(map_sql_err)
        })
    }

    fn upsert_trigger_context(
        &self,
        scope: &BotTriggerStoreScope,
        row: &StoredBotTriggerContextRow,
    ) -> PortResult<()> {
        self.with_conn(scope, |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(map_sql_err)?;
            tx.execute(
                "INSERT INTO bot_trigger_contexts (
                  trigger_id, subject_key, context_session_id, turn_count, created_at, last_used_at
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                ON CONFLICT(trigger_id, subject_key) DO UPDATE SET
                  context_session_id = excluded.context_session_id,
                  turn_count = excluded.turn_count,
                  created_at = excluded.created_at,
                  last_used_at = excluded.last_used_at",
                params![
                    row.trigger_id,
                    row.subject_key,
                    row.context_session_id,
                    row.turn_count,
                    row.created_at,
                    row.last_used_at,
                ],
            )
            .map_err(map_sql_err)?;
            tx.commit().map_err(map_sql_err)?;
            Ok(())
        })
    }

    fn increment_trigger_context_turn(
        &self,
        scope: &BotTriggerStoreScope,
        trigger_id: &str,
        subject_key: &str,
        now_ms: i64,
    ) -> PortResult<()> {
        self.with_conn(scope, |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(map_sql_err)?;
            tx.execute(
                "UPDATE bot_trigger_contexts
                 SET turn_count = turn_count + 1, last_used_at = ?1
                 WHERE trigger_id = ?2 AND subject_key = ?3",
                params![now_ms, trigger_id, subject_key],
            )
            .map_err(map_sql_err)?;
            tx.commit().map_err(map_sql_err)?;
            Ok(())
        })
    }

    fn prune_excess_idle_contexts(
        &self,
        scope: &BotTriggerStoreScope,
        trigger_id: &str,
        keep_subject_key: &str,
        max_idle: usize,
    ) -> PortResult<Vec<String>> {
        self.with_conn(scope, |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(map_sql_err)?;
            let mut contexts = Vec::new();
            {
                let mut stmt = tx
                    .prepare(
                        "SELECT trigger_id, subject_key, context_session_id, turn_count, created_at, last_used_at
                         FROM bot_trigger_contexts
                         WHERE trigger_id = ?1
                         ORDER BY last_used_at ASC",
                    )
                    .map_err(map_sql_err)?;
                let mut rows = stmt.query(params![trigger_id]).map_err(map_sql_err)?;
                while let Some(row) = rows.next().map_err(map_sql_err)? {
                    contexts.push(parse_context_row(row).map_err(map_sql_err)?);
                }
            }
            if contexts.len() <= max_idle {
                tx.commit().map_err(map_sql_err)?;
                return Ok(Vec::new());
            }
            let mut active: HashSet<String> = HashSet::new();
            active.insert(keep_subject_key.to_string());
            {
                let mut stmt = tx
                    .prepare(
                        "SELECT DISTINCT COALESCE(subject_key, 'default')
                         FROM bot_trigger_turns
                         WHERE trigger_id = ?1 AND settled_at IS NULL",
                    )
                    .map_err(map_sql_err)?;
                let mut rows = stmt.query(params![trigger_id]).map_err(map_sql_err)?;
                while let Some(row) = rows.next().map_err(map_sql_err)? {
                    active.insert(row.get::<_, String>(0).map_err(map_sql_err)?);
                }
            }
            let mut excess = contexts.len().saturating_sub(max_idle);
            let mut removed_sessions = Vec::new();
            for ctx in contexts {
                if excess == 0 {
                    break;
                }
                if active.contains(&ctx.subject_key) {
                    continue;
                }
                tx.execute(
                    "DELETE FROM bot_trigger_contexts WHERE trigger_id = ?1 AND subject_key = ?2",
                    params![trigger_id, ctx.subject_key],
                )
                .map_err(map_sql_err)?;
                removed_sessions.push(ctx.context_session_id);
                excess -= 1;
            }
            tx.commit().map_err(map_sql_err)?;
            Ok(removed_sessions)
        })
    }

    fn insert_trigger_turn(
        &self,
        scope: &BotTriggerStoreScope,
        row: &StoredBotTriggerTurnRow,
    ) -> PortResult<()> {
        self.with_conn(scope, |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(map_sql_err)?;
            tx.execute(
                "INSERT OR REPLACE INTO bot_trigger_turns (
                  user_turn_id, bot_id, bot_session_id, primary_session_id, trigger_id,
                  subject_key, ephemeral_context, work_item_id, plugin_id, trigger_title,
                  event_count, external_refs_json, policy_json, dispatched_children,
                  settled_at, created_at
                ) VALUES (
                  ?1, ?2, ?3, ?4, ?5,
                  ?6, ?7, ?8, ?9, ?10,
                  ?11, ?12, ?13, ?14,
                  ?15, ?16
                )",
                params![
                    row.user_turn_id,
                    row.bot_id,
                    row.bot_session_id,
                    row.primary_session_id,
                    row.trigger_id,
                    row.subject_key,
                    i64::from(row.ephemeral_context),
                    row.work_item_id,
                    row.plugin_id,
                    row.trigger_title,
                    row.event_count,
                    row.external_refs_json,
                    row.policy_json,
                    row.dispatched_children,
                    row.settled_at,
                    row.created_at,
                ],
            )
            .map_err(map_sql_err)?;
            prune_settled_trigger_turns_tx(&tx)?;
            tx.commit().map_err(map_sql_err)?;
            Ok(())
        })
    }

    fn delete_trigger_turn(
        &self,
        scope: &BotTriggerStoreScope,
        user_turn_id: &str,
    ) -> PortResult<()> {
        self.with_conn(scope, |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(map_sql_err)?;
            tx.execute(
                "DELETE FROM bot_trigger_turns WHERE user_turn_id = ?1",
                params![user_turn_id],
            )
            .map_err(map_sql_err)?;
            tx.commit().map_err(map_sql_err)?;
            Ok(())
        })
    }

    fn get_trigger_turn(
        &self,
        scope: &BotTriggerStoreScope,
        user_turn_id: &str,
        bot_session_id: &str,
    ) -> PortResult<Option<StoredBotTriggerTurnRow>> {
        self.with_conn(scope, |conn| {
            let sql = format!(
                "SELECT {SELECT_TURN_COLS} FROM bot_trigger_turns
                 WHERE user_turn_id = ?1 AND bot_session_id = ?2"
            );
            conn.query_row(&sql, params![user_turn_id, bot_session_id], parse_turn_row)
                .optional()
                .map_err(map_sql_err)
        })
    }

    fn claim_turn_settlement(
        &self,
        scope: &BotTriggerStoreScope,
        user_turn_id: &str,
        bot_session_id: &str,
        now_ms: i64,
    ) -> PortResult<Option<StoredBotTriggerTurnRow>> {
        let path = self.db_path(scope);
        {
            let guard = self.conns.lock();
            if !guard.contains_key(&path) && !path.exists() {
                return Ok(None);
            }
        }
        self.with_conn(scope, |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(map_sql_err)?;
            let sql = format!(
                "SELECT {SELECT_TURN_COLS} FROM bot_trigger_turns
                 WHERE user_turn_id = ?1
                   AND bot_session_id = ?2
                   AND settled_at IS NULL
                   AND primary_session_id IS NOT NULL"
            );
            let existing = tx
                .query_row(&sql, params![user_turn_id, bot_session_id], parse_turn_row)
                .optional()
                .map_err(map_sql_err)?;
            let Some(mut row) = existing else {
                tx.commit().map_err(map_sql_err)?;
                return Ok(None);
            };
            let changed = tx
                .execute(
                    "UPDATE bot_trigger_turns
                     SET settled_at = ?1
                     WHERE user_turn_id = ?2 AND settled_at IS NULL",
                    params![now_ms, user_turn_id],
                )
                .map_err(map_sql_err)?;
            tx.commit().map_err(map_sql_err)?;
            if changed == 0 {
                return Ok(None);
            }
            row.settled_at = Some(now_ms);
            Ok(Some(row))
        })
    }

    fn try_reserve_delegation_budget(
        &self,
        scope: &BotTriggerStoreScope,
        user_turn_id: &str,
        bot_session_id: &str,
        requested: i64,
        max_children: i64,
    ) -> PortResult<(bool, i64)> {
        self.with_conn(scope, |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(map_sql_err)?;
            let current: Option<i64> = tx
                .query_row(
                    "SELECT dispatched_children FROM bot_trigger_turns
                     WHERE user_turn_id = ?1 AND bot_session_id = ?2",
                    params![user_turn_id, bot_session_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(map_sql_err)?;
            let prev = current.unwrap_or(0);
            if prev.saturating_add(requested) > max_children {
                tx.commit().map_err(map_sql_err)?;
                return Ok((false, prev));
            }
            if requested > 0 && current.is_some() {
                tx.execute(
                    "UPDATE bot_trigger_turns
                     SET dispatched_children = dispatched_children + ?1
                     WHERE user_turn_id = ?2 AND bot_session_id = ?3",
                    params![requested, user_turn_id, bot_session_id],
                )
                .map_err(map_sql_err)?;
            }
            tx.commit().map_err(map_sql_err)?;
            Ok((true, prev))
        })
    }

    fn erase_workspace_store(&self, scope: &BotTriggerStoreScope) -> PortResult<()> {
        let path = self.db_path(scope);
        {
            let mut guard = self.conns.lock();
            guard.remove(&path);
        }
        for suffix in ["", "-wal", "-shm"] {
            let candidate = PathBuf::from(format!("{}{suffix}", path.display()));
            if candidate.exists() {
                fs::remove_file(&candidate)
                    .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{MachineId, WorkspaceId};

    fn test_scope() -> BotTriggerStoreScope {
        BotTriggerStoreScope {
            workspace_id: WorkspaceId("ws-bot-trig".to_string()),
            machine_id: MachineId("m-bot-trig".to_string()),
        }
    }

    fn sample_trigger(id: &str) -> StoredBotTriggerRow {
        StoredBotTriggerRow {
            id: id.to_string(),
            bot_id: Some("bot:primary:ws-bot-trig:alice".to_string()),
            bot_session_id: "s-primary".to_string(),
            owner_user_id: "alice".to_string(),
            plugin_id: "schedule".to_string(),
            schedule_id: None,
            title: "Morning Standup".to_string(),
            enabled: true,
            config_json: Some(
                r#"{"pluginId":"schedule","trigger":{"kind":"interval","everyMs":60000,"anchorAt":"2027-01-02T00:00:00.000Z"}}"#
                    .to_string(),
            ),
            instruction: "Summarize PRs".to_string(),
            policy_json: r#"{"mode":"auto_delegate","maxChildrenPerRun":2}"#.to_string(),
            cursor_json: Some(r#"{"activeFrom":1000,"lastSlotMs":999}"#.to_string()),
            pending_events_json: "[]".to_string(),
            coalesce_due_at: 0,
            next_poll_at: 61_000,
            last_check_at: None,
            last_triggered_at: None,
            last_error: None,
            created_at: 1_000,
            updated_at: 1_000,
        }
    }

    #[test]
    fn sqlite_bot_trigger_schema_v1_persistence_claim_budget_and_version_gate() {
        let dir = tempfile::tempdir().expect("tempdir");
        let layout = SqliteDataLayout::with_machine_id(dir.path(), "m-bot-trig");
        let scope = test_scope();

        let store = SqliteBotTriggerStore::new(layout.clone());
        let row = sample_trigger("trg_001");
        store.upsert_trigger(&scope, &row).expect("upsert trigger");

        // Verify exact 12 tables and user_version = 1 directly on disk
        let db_path = store.db_path(&scope);
        assert!(db_path.exists());
        {
            let raw = Connection::open(&db_path).expect("raw open");
            let uv: i32 = raw
                .query_row("PRAGMA user_version;", [], |r| r.get(0))
                .expect("user_version");
            assert_eq!(uv, 1);
            let mut stmt = raw
                .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'bot_%' ORDER BY name")
                .expect("tables");
            let tables: Vec<String> = stmt
                .query_map([], |r| r.get(0))
                .expect("query")
                .map(|r| r.expect("row"))
                .collect();
            assert_eq!(
                tables,
                vec![
                    "bot_channel_card_actions",
                    "bot_channel_contexts",
                    "bot_channel_deliveries",
                    "bot_channel_inbound_turns",
                    "bot_connections",
                    "bot_connector_groups",
                    "bot_connector_identities",
                    "bot_connector_pairings",
                    "bot_connector_seen_events",
                    "bot_trigger_contexts",
                    "bot_trigger_turns",
                    "bot_triggers",
                ]
            );
        }

        // Reopen across simulated restart and confirm persistence
        drop(store);
        let reopened = SqliteBotTriggerStore::new(layout.clone());
        let loaded = reopened
            .get_trigger(&scope, "trg_001")
            .expect("get")
            .expect("exists");
        assert_eq!(loaded.title, "Morning Standup");
        assert_eq!(
            reopened.next_due_deadline_ms(&scope).expect("due"),
            Some(61_000)
        );

        // Insert turn, test atomic budget reservation and atomic settlement claim
        let turn = StoredBotTriggerTurnRow {
            user_turn_id: "u-turn-1".to_string(),
            bot_id: row.bot_id.clone(),
            bot_session_id: "s-ctx-1".to_string(),
            primary_session_id: Some("s-primary".to_string()),
            trigger_id: "trg_001".to_string(),
            subject_key: Some("run:61000".to_string()),
            ephemeral_context: true,
            work_item_id: Some("trg_001_u1".to_string()),
            plugin_id: Some("schedule".to_string()),
            trigger_title: Some("Morning Standup".to_string()),
            event_count: 1,
            external_refs_json: None,
            policy_json: row.policy_json.clone(),
            dispatched_children: 0,
            settled_at: None,
            created_at: 61_000,
        };
        reopened
            .insert_trigger_turn(&scope, &turn)
            .expect("insert turn");

        assert_eq!(
            reopened
                .try_reserve_delegation_budget(&scope, "u-turn-1", "s-ctx-1", 1, 2)
                .expect("reserve 1"),
            (true, 0)
        );
        assert_eq!(
            reopened
                .try_reserve_delegation_budget(&scope, "u-turn-1", "s-ctx-1", 1, 2)
                .expect("reserve 2"),
            (true, 1)
        );
        assert_eq!(
            reopened
                .try_reserve_delegation_budget(&scope, "u-turn-1", "s-ctx-1", 1, 2)
                .expect("reserve 3 overflows"),
            (false, 2)
        );

        let first_claim = reopened
            .claim_turn_settlement(&scope, "u-turn-1", "s-ctx-1", 65_000)
            .expect("claim 1");
        assert!(first_claim.is_some());
        let second_claim = reopened
            .claim_turn_settlement(&scope, "u-turn-1", "s-ctx-1", 66_000)
            .expect("claim 2");
        assert!(second_claim.is_none(), "second settlement claim must lose");

        // Context pruning and cascade delete
        for i in 0..4 {
            reopened
                .upsert_trigger_context(
                    &scope,
                    &StoredBotTriggerContextRow {
                        trigger_id: "trg_001".to_string(),
                        subject_key: format!("sub-{i}"),
                        context_session_id: format!("s-ctx-{i}"),
                        turn_count: 1,
                        created_at: 100 + i,
                        last_used_at: 100 + i,
                    },
                )
                .expect("upsert ctx");
        }
        let pruned = reopened
            .prune_excess_idle_contexts(&scope, "trg_001", "sub-0", 2)
            .expect("prune");
        assert_eq!(pruned, vec!["s-ctx-1".to_string(), "s-ctx-2".to_string()]);

        let deleted_ctxs = reopened.delete_trigger(&scope, "trg_001").expect("delete");
        assert_eq!(deleted_ctxs.len(), 2);
        assert!(
            reopened
                .get_trigger(&scope, "trg_001")
                .expect("gone")
                .is_none()
        );

        // Unsupported future schema version fails closed
        drop(reopened);
        {
            let raw = Connection::open(&db_path).expect("raw open");
            raw.pragma_update(None, "user_version", 99)
                .expect("bump version");
        }
        let future_store = SqliteBotTriggerStore::new(layout);
        let err = future_store
            .list_triggers(&scope)
            .expect_err("future schema version must fail closed");
        assert!(
            err.message()
                .contains("BOT_CONNECTOR_DATABASE_VERSION_UNSUPPORTED")
        );
    }
}
