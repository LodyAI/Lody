import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type {
  RequestPermissionRequest,
  SessionConfigOption,
} from '@agentclientprotocol/sdk/unstable';
import type { AcpSessionNotification } from '@lody/shared';
import {
  V1AntigravityPlanTracker,
  V1CodexRetryTracker,
  getBuiltinToolPermissionOutcome,
  normalizeV1AntigravityToolNotification,
  shouldDropV1DevinSubagentInternalUpdate,
} from './v1-provider-quirks';

const FIXTURES_DIR = path.resolve(
  __dirname,
  '../../../../../../../packages/shared/src/acp/__fixtures__/provider-quirks'
);

interface FixtureRow {
  in: Record<string, unknown>;
  out: Record<string, unknown>[];
}

const loadFixtureRows = (filename: string): FixtureRow[] => {
  const raw = fs.readFileSync(path.join(FIXTURES_DIR, filename), 'utf8');
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FixtureRow);
};

describe('provider-quirks synthetic jsonl cross-language fixtures', () => {
  it('replays devin.jsonl', () => {
    const rows = loadFixtureRows('devin.jsonl');
    const trackedTaskIds = new Set<string>();
    for (const row of rows) {
      const notification = row.in as unknown as AcpSessionNotification;
      const dropped = shouldDropV1DevinSubagentInternalUpdate(
        notification.update as unknown as {
          readonly sessionUpdate: string;
          readonly toolCallId?: unknown;
          readonly _meta?: Record<string, unknown> | null;
        },
        trackedTaskIds
      );
      const actual = dropped ? [] : [notification];
      expect(actual).toEqual(row.out);
    }
  });

  it('replays antigravity.jsonl', () => {
    const rows = loadFixtureRows('antigravity.jsonl');
    const tracker = new V1AntigravityPlanTracker();
    for (const row of rows) {
      const normalized = normalizeV1AntigravityToolNotification(
        row.in as unknown as AcpSessionNotification,
        true
      );
      const translated = tracker.translate(normalized, true);
      const actual =
        translated.kind === 'drop'
          ? []
          : translated.kind === 'replace'
            ? [translated.notification]
            : [normalized];
      expect(actual).toEqual(row.out);
    }
  });

  it('replays codex.jsonl', () => {
    const rows = loadFixtureRows('codex.jsonl');
    let emitted: AcpSessionNotification[] = [];
    const tracker = new V1CodexRetryTracker(
      () => true,
      (synthetic) => {
        emitted.push(synthetic);
      }
    );
    for (const row of rows) {
      emitted = [];
      const notification = row.in as unknown as AcpSessionNotification;
      if (tracker.handleSessionInfoRetry(notification)) {
        expect(emitted).toEqual(row.out);
        continue;
      }
      tracker.checkRecovery(notification);
      emitted.push(notification);
      expect(emitted).toEqual(row.out);
    }
  });

  it('replays grok.jsonl', () => {
    const rows = loadFixtureRows('grok.jsonl');
    for (const row of rows) {
      const input = row.in as {
        configOptions: SessionConfigOption[];
        pending: boolean;
        request: RequestPermissionRequest;
      };
      const outcome = getBuiltinToolPermissionOutcome({
        agentConfig: { cliType: 'builtin', agentType: 'grok' },
        configOptions: input.configOptions,
        request: input.request,
        pending: input.pending,
      });
      const actual = outcome ? [outcome] : [];
      expect(actual).toEqual(row.out);
    }
  });
});
