import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BotProactiveCardSpecSchema,
  BotTriggerDocSchema,
  createSpecialistBotId,
  formatBotTriggerWakePrompt,
  parseBotTriggerWakePrompt,
  verifyWorkspaceBot,
} from '@lody/shared';
import { OrchestrationConnection } from '@/orchestration/platform/database';
import { BOT_CONNECTOR_SCHEMA_VERSION, initBotConnectorSchema } from './schema';
import { automationIdentity } from '../storage/ledger';

type RustInteropArtifacts = {
  machineId: string;
  workspaceId: string;
  primarySessionId: string;
  rustDbPath: string;
  dataDir: string;
  rustBot: unknown;
  rustTriggerDoc: unknown;
  rustCard: unknown;
  wakePrompt: string;
  tsBotOutPath: string;
  slotBaseMs: number;
};

describe('Stable TS <-> Next Rust Bot storage interoperability', () => {
  it('initializes v1 connector schema and round-trips wake prompt & specialist bot ownership', () => {
    const conn = new OrchestrationConnection({ kind: 'memory' });
    try {
      initBotConnectorSchema(conn);
      const uv = Number(conn.raw.pragma('user_version', { simple: true }));
      expect(uv).toBe(BOT_CONNECTOR_SCHEMA_VERSION);
      const tables = (
        conn.raw
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'bot_%'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(tables).toContain('bot_triggers');
      expect(tables).toContain('bot_trigger_turns');
      expect(tables).toContain('bot_trigger_contexts');
    } finally {
      conn.close();
    }

    const botId = createSpecialistBotId('alice', 'sample-1');
    const verified = verifyWorkspaceBot(
      {
        v: 1,
        id: botId,
        kind: 'specialist',
        ownerUserId: 'alice',
        visibility: 'workspace',
        name: 'Sample Specialist',
        activeSessionId: 's-sample-1',
        machineId: 'm-1',
        createdAt: 1_767_312_000_000,
        updatedAt: 1_767_312_000_000,
        revision: 1,
      },
      'ws-1'
    );
    expect(verified?.id).toBe(botId);

    const prompt = formatBotTriggerWakePrompt({
      triggerId: 'trg_sample',
      pluginId: 'schedule',
      title: 'Sample Digest',
      instruction: 'Summarize status',
      policy: { mode: 'summarize_and_notify', maxChildrenPerRun: 2 },
      events: [
        {
          dedupKey: 'schedule:trg_sample:1',
          eventKind: 'schedule.tick',
          title: 'Scheduled run',
          occurredAt: 1_767_312_060_000,
        },
      ],
    });
    const parsed = parseBotTriggerWakePrompt(prompt);
    expect(parsed?.triggerId).toBe('trg_sample');
    expect(parsed?.pluginId).toBe('schedule');
    expect(parsed?.eventCount).toBe(1);
  });

  const artifactsPath = process.env.LODY_BOT_INTEROP_ARTIFACTS;
  it.runIf(Boolean(artifactsPath))(
    'reads Rust-authored Bot SQLite/Bot/Card/Wake and writes TS Bot & Trigger for Rust',
    () => {
      const artifacts = JSON.parse(fs.readFileSync(artifactsPath!, 'utf8')) as RustInteropArtifacts;

      // 1. Exact SQLite filename parity between Stable TS and Next Rust
      const expectedHash = automationIdentity(artifacts.machineId, artifacts.workspaceId).slice(
        0,
        24
      );
      const expectedPath = path.join(
        artifacts.dataDir,
        'automations',
        `bot-triggers-${expectedHash}.sqlite`
      );
      expect(artifacts.rustDbPath).toBe(expectedPath);

      // 2. Stable TS opens Rust's SQLite DB cleanly and reads Rust's rows
      const conn = new OrchestrationConnection({ kind: 'disk', path: expectedPath });
      try {
        initBotConnectorSchema(conn);
        const uv = Number(conn.raw.pragma('user_version', { simple: true }));
        expect(uv).toBe(BOT_CONNECTOR_SCHEMA_VERSION);
        const rows = conn.raw
          .prepare('SELECT id, plugin_id, title FROM bot_triggers')
          .all() as Array<{ id: string; plugin_id: string; title: string }>;
        expect(rows).toHaveLength(1);
        expect(rows[0]!.id).toBe('trg_rust_sched');
        expect(rows[0]!.plugin_id).toBe('schedule');
        const turnRows = conn.raw
          .prepare('SELECT trigger_id FROM bot_trigger_turns')
          .all() as Array<{ trigger_id: string }>;
        expect(turnRows).toHaveLength(1);
        expect(turnRows[0]!.trigger_id).toBe('trg_rust_sched');

        // 3. Validate Rust-authored WorkspaceBot, BotTriggerDoc, Card, and <bot_trigger_wake>
        const verifiedRustBot = verifyWorkspaceBot(artifacts.rustBot, artifacts.workspaceId);
        expect(verifiedRustBot).not.toBeNull();
        expect(verifiedRustBot!.name).toBe('Rust Specialist');

        const parsedDoc = BotTriggerDocSchema.parse(artifacts.rustTriggerDoc);
        expect(parsedDoc.id).toBe('trg_rust_sched');

        const parsedCard = BotProactiveCardSpecSchema.parse(artifacts.rustCard);
        expect(parsedCard.title).toBe('Publish v2?');
        expect(parsedCard.actions).toHaveLength(1);

        const parsedWake = parseBotTriggerWakePrompt(artifacts.wakePrompt);
        expect(parsedWake).not.toBeNull();
        expect(parsedWake!.triggerId).toBe('trg_rust_sched');
        expect(parsedWake!.pluginId).toBe('schedule');
        expect(parsedWake!.eventCount).toBe(1);

        // 4. Write TS-authored Specialist Bot JSON + TS-authored trigger into the SAME SQLite DB
        const tsBotId = createSpecialistBotId('alice', 'ts-spec-1');
        const tsBot = {
          v: 1,
          id: tsBotId,
          kind: 'specialist',
          ownerUserId: 'alice',
          visibility: 'workspace',
          name: 'TS Specialist',
          description: 'Created by Stable TS',
          activeSessionId: 's-ts-spec-1',
          machineId: artifacts.machineId,
          agentConfigId: 'agent-sorbet',
          createdAt: artifacts.slotBaseMs,
          updatedAt: artifacts.slotBaseMs,
          revision: 1,
        };
        fs.writeFileSync(artifacts.tsBotOutPath, JSON.stringify(tsBot));

        const slotBase = artifacts.slotBaseMs;
        conn.withImmediate(() => {
          conn.raw
            .prepare(
              `
              INSERT INTO bot_triggers (
                id, bot_id, bot_session_id, owner_user_id, plugin_id, schedule_id, title,
                enabled, config_json, instruction, policy_json, cursor_json,
                pending_events_json, coalesce_due_at, next_poll_at, last_check_at,
                last_triggered_at, last_error, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, NULL, ?, 1, ?, ?, ?, ?, '[]', 0, ?, NULL, NULL, NULL, ?, ?)
            `
            )
            .run(
              'trg_ts_sched',
              null,
              artifacts.primarySessionId,
              'alice',
              'schedule',
              'TS Authored Schedule',
              JSON.stringify({
                pluginId: 'schedule',
                trigger: { kind: 'interval', everyMs: 60000, anchorAt: '2026-01-02T00:00:00.000Z' },
              }),
              'Run TS check',
              JSON.stringify({ mode: 'summarize_and_notify', maxChildrenPerRun: 2 }),
              JSON.stringify({ activeFrom: slotBase + 120000, lastSlotMs: slotBase + 119999 }),
              slotBase + 120000,
              slotBase,
              slotBase
            );
        });
      } finally {
        conn.close();
      }
    }
  );
});
