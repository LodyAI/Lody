import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ACPSessionId } from '@lody/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as loginShell from '../src/agent/login-shell-env';
import { loadHistorySessionReplay } from '../src/lib/history-session-catalog-client';
import { materializeReplay } from '../src/lib/local-project-history-sync-service';
import type { Logger } from '../src/utils/logger';

/**
 * The Rust engine imports the same conversations and must produce the same turns, ids and
 * hashes, or importing once with each engine would create conflicts. This test keeps the
 * recorded results equal to this importer; `apps/cli-rs` compares itself with the same files.
 * Record again with `UPDATE_HISTORY_GOLDENS=1` after an intended change here.
 */
const FIXTURES = path.resolve(
  import.meta.dirname,
  '../../cli-rs/crates/runtime/tests/fixtures/history_import'
);
const FAKE_AGENT = path.join(FIXTURES, 'fake-agent.mjs');
const NOW = new Date('2026-05-02T03:04:05.678Z');
const logger = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger;

describe('history import goldens shared with the Rust engine', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    vi.spyOn(loginShell, 'getLoginShellEnvLegacy').mockResolvedValue({});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(readdirSync(FIXTURES).filter((name) => name.endsWith('.json')))('%s', async (name) => {
    const file = path.join(FIXTURES, name);
    const fixture = JSON.parse(readFileSync(file, 'utf8'));
    const acpSessionId = fixture.acpSessionId as ACPSessionId;
    const { notifications, runtimeConfig } = await loadHistorySessionReplay({
      provider: {
        cliType: 'custom',
        agentType: 'fixture',
        customAcp: { command: process.execPath, args: [FAKE_AGENT, file] },
      },
      rootPath: FIXTURES,
      acpSessionId,
      logger,
    });
    const { history, turnHashes, replayDigest, droppedNotifications, hashVersion } =
      materializeReplay({
        provider: fixture.provider,
        acpSessionId,
        replayNotifications: notifications,
        userId: 'user-1',
      });
    for (const item of history.flatMap((turn) => turn.items as { schedulingTimeZone?: string }[])) {
      // This machine's zone; the Rust engine leaves it out.
      delete item.schedulingTimeZone;
    }
    const expected = JSON.parse(
      JSON.stringify({
        runtimeConfig: runtimeConfig ?? null,
        history,
        turnHashes,
        replayDigest,
        incomplete: droppedNotifications > 0,
        hashVersion,
      })
    );
    if (process.env.UPDATE_HISTORY_GOLDENS === '1') {
      writeFileSync(file, `${JSON.stringify({ ...fixture, expected }, null, 1)}\n`);
      return;
    }
    expect(expected).toEqual(fixture.expected);
  });
});
