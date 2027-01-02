import type { OrchestrationConnection } from '@/orchestration/platform/database';

export const BOT_CONNECTOR_SCHEMA_VERSION = 1;

export type StoredTriggerRow = {
  id: string;
  bot_id: string | null;
  bot_session_id: string;
  owner_user_id: string;
  plugin_id: string;
  schedule_id: string | null;
  title: string;
  enabled: number;
  config_json: string | null;
  instruction: string;
  policy_json: string;
  cursor_json: string | null;
  pending_events_json: string;
  coalesce_due_at: number;
  next_poll_at: number;
  last_check_at: number | null;
  last_triggered_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
};

export type StoredTurnPolicyRow = {
  user_turn_id: string;
  bot_id: string | null;
  bot_session_id: string;
  primary_session_id: string | null;
  trigger_id: string;
  subject_key: string | null;
  ephemeral_context: number;
  work_item_id: string | null;
  plugin_id: string | null;
  trigger_title: string | null;
  event_count: number;
  external_refs_json: string | null;
  policy_json: string;
  dispatched_children: number;
  settled_at: number | null;
  created_at: number;
};

export type StoredTriggerContextRow = {
  trigger_id: string;
  subject_key: string;
  context_session_id: string;
  turn_count: number;
  created_at: number;
  last_used_at: number;
};

export type StoredConnectionRow = {
  id: string;
  bot_id: string | null;
  bot_session_id: string;
  owner_user_id: string;
  plugin_id: string;
  title: string;
  enabled: number;
  config_json: string;
  remote_bot_name: string | null;
  remote_bot_id: string | null;
  last_connected_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
};

export type StoredIdentityRow = {
  connection_id: string;
  tenant_key: string;
  external_user_id: string;
  plugin_id: string;
  lody_user_id: string;
  display_name: string | null;
  dm_chat_id: string | null;
  bound_at: number;
};

export type StoredPairingRow = {
  pairing_id: string;
  connection_id: string;
  plugin_id: string;
  tenant_key: string;
  external_user_id: string;
  chat_id: string;
  code: string;
  attempts: number;
  expires_at: number;
  created_at: number;
};

export type StoredGroupRow = {
  connection_id: string;
  chat_id: string;
  tenant_key: string;
  title: string | null;
  last_seen_at: number;
};

export type StoredChannelContextRow = {
  connection_id: string;
  conversation_key: string;
  context_session_id: string;
  bot_id: string | null;
  primary_session_id: string;
  plugin_id: string;
  tenant_key: string;
  chat_id: string;
  group_scope_id: string | null;
  chat_type: 'p2p' | 'group';
  thread_id: string | null;
  external_user_id: string;
  title: string;
  last_inbound_message_id: string | null;
  last_inbound_user_turn_id: string | null;
  work_item_id: string | null;
  turn_count: number;
  created_at: number;
  last_used_at: number;
};

export type StoredCardActionRow = {
  token: string;
  card_group_id: string;
  connection_id: string;
  context_session_id: string;
  chat_id: string;
  group_scope_id: string | null;
  chat_type: 'p2p' | 'group';
  anchor_message_id: string | null;
  action_id: string;
  label: string;
  intent_json: string;
  card_json: string;
  resolved_at: number | null;
  resolved_by_external_user_id: string | null;
  resolved_action_label: string | null;
  created_at: number;
};

const BOT_CONNECTOR_DDL = `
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

  -- Proactive trigger deliveries use a synthetic context_session_id (trigger-delivery:<id>),
  -- so only connection_id references a parent table here.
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

  CREATE TABLE IF NOT EXISTS bot_trigger_preflight_state (
    trigger_id TEXT PRIMARY KEY,
    state_json TEXT NOT NULL DEFAULT '{}',
    seen_items_json TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (trigger_id) REFERENCES bot_triggers(id) ON DELETE CASCADE
  );
`;

const CONNECTION_CHILD_TABLES = [
  'bot_connector_pairings',
  'bot_connector_identities',
  'bot_connector_seen_events',
  'bot_channel_deliveries',
  'bot_connector_groups',
  'bot_channel_card_actions',
  'bot_channel_contexts',
] as const;

/**
 * Deletes a connection and all dependent rows, returning the removed channel context session IDs.
 * Explicit child deletes keep pre-v1 databases (created without FK CASCADE) free of orphan rows.
 */
export function deleteConnectionRecords(
  connection: OrchestrationConnection,
  connectionId: string
): string[] {
  const deletedContextSessionIds: string[] = [];
  connection.withImmediate(() => {
    const contextRows = connection.raw
      .prepare(`SELECT context_session_id FROM bot_channel_contexts WHERE connection_id = ?`)
      .all(connectionId) as Array<{ context_session_id: string }>;
    for (const ctxRow of contextRows) {
      if (ctxRow.context_session_id) deletedContextSessionIds.push(ctxRow.context_session_id);
    }
    connection.raw
      .prepare(
        `DELETE FROM bot_channel_inbound_turns
         WHERE context_session_id IN (
           SELECT context_session_id FROM bot_channel_contexts WHERE connection_id = ?
         )`
      )
      .run(connectionId);
    for (const table of CONNECTION_CHILD_TABLES) {
      connection.raw.prepare(`DELETE FROM ${table} WHERE connection_id = ?`).run(connectionId);
    }
    connection.raw.prepare(`DELETE FROM bot_connections WHERE id = ?`).run(connectionId);
  });
  return deletedContextSessionIds;
}

export function initBotConnectorSchema(connection: OrchestrationConnection): void {
  const db = connection.raw;
  const version = Number(db.pragma('user_version', { simple: true }));
  if (version > BOT_CONNECTOR_SCHEMA_VERSION) {
    throw new Error('BOT_CONNECTOR_DATABASE_VERSION_UNSUPPORTED');
  }
  if (version < BOT_CONNECTOR_SCHEMA_VERSION) {
    db.exec(BOT_CONNECTOR_DDL);
    db.pragma(`user_version = ${BOT_CONNECTOR_SCHEMA_VERSION}`);
    return;
  }
  // Ensure optional scope columns exist on existing local v1 SQLite files without requiring manual wipe.
  const ensureColumn = (table: string, column: string, ddlType: string) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddlType}`);
    }
  };
  ensureColumn('bot_channel_contexts', 'group_scope_id', 'TEXT');
  ensureColumn('bot_channel_card_actions', 'group_scope_id', 'TEXT');
}
