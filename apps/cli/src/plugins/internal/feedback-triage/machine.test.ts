import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  buildTriageSourceKey,
  DEFAULT_TRIAGE_SETTINGS,
  FEEDBACK_TRIAGE_DESCRIPTOR_IDS,
  FEEDBACK_TRIAGE_PLUGIN_ID,
  MAX_TRIAGE_HISTORY_ENTRIES,
  parseTriageTimestamp,
  renderIntakePrompt,
  renderTriagePrompt,
  TRIAGE_UNASSIGNED_FILTER,
  triageIntakeNeedsRepo,
  type TriageGetDeckOutput,
  type TriageSettings,
} from '@lody/shared/plugins/feedback-triage';
import { makePluginRuntime, Registry } from '../../plugin-runtime';
import { FeedbackTriageStore } from './store';

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'lody-feedback-triage-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('feedback-triage shared contract', () => {
  it('normalizes canonical source keys and parses ISO/epoch timestamps', () => {
    expect(
      buildTriageSourceKey({
        sourceKind: 'github_issue',
        sourceId: ' #5565 ',
        repo: 'https://github.com/LodyAI/Lody/',
      })
    ).toBe('github:issue:lodyai/lody#5565');
    expect(
      buildTriageSourceKey({ sourceKind: 'github_pr', sourceId: '5572', repo: 'LodyAI/Lody' })
    ).toBe('github:pr:lodyai/lody#5572');
    expect(buildTriageSourceKey({ sourceKind: 'github_issue', sourceId: '#9' })).toBe(
      'github:issue:9'
    );
    expect(buildTriageSourceKey({ sourceKind: 'lody_feedback', sourceId: ' fb_991 ' })).toBe(
      'lody:feedback:fb_991'
    );
    expect(buildTriageSourceKey({ sourceKind: 'custom', sourceId: 'ext-1' })).toBe('custom:ext-1');

    expect(parseTriageTimestamp('1700000000')).toBe(1_700_000_000_000);
    expect(parseTriageTimestamp('1700000000123')).toBe(1_700_000_000_123);
    expect(parseTriageTimestamp('2026-12-30T00:00:00Z')).toBe(Date.parse('2026-12-30T00:00:00Z'));
    expect(parseTriageTimestamp('not-a-date')).toBeNull();
  });

  it('applies prompt template fallbacks for missing reply/card tokens and blank repo', () => {
    const card = {
      sourceKey: 'github:issue:lodyai/lody#5565',
      sourceKind: 'github_issue' as const,
      sourceId: '#5565',
      repo: 'LodyAI/Lody',
      labels: [],
      title: 'Auto-scroll stalls',
      summary: 'Streaming stops sticking to bottom.',
      background: 'Virtual list recalculation.',
      nextSteps: 'Check threshold.',
      status: 'pending' as const,
      history: [],
      createdAt: 1_000,
      updatedAt: 1_000,
    };

    const rendered = renderTriagePrompt('Investigate {{unknownToken}}', card, {
      reply: 'Check mobile Safari too.',
    });
    expect(rendered.startsWith('Check mobile Safari too.')).toBe(true);
    expect(rendered).toContain('{{unknownToken}}');
    expect(rendered).toContain('github:issue:lodyai/lody#5565');
    expect(rendered).toContain('Streaming stops sticking to bottom.');

    expect(triageIntakeNeedsRepo(DEFAULT_TRIAGE_SETTINGS)).toBe(true);
    const repo = { ...DEFAULT_TRIAGE_SETTINGS, defaultRepo: 'acme/studio' };
    expect(triageIntakeNeedsRepo(repo)).toBe(false);
    expect(renderIntakePrompt(repo)).toContain('pull requests from acme/studio.');
    const project = { ...DEFAULT_TRIAGE_SETTINGS, targetProjectId: 'project-1' };
    expect(triageIntakeNeedsRepo(project)).toBe(false);
    expect(renderIntakePrompt(project)).toContain("the current project's GitHub repository");
    // A prompt that names its own source needs neither.
    expect(
      triageIntakeNeedsRepo({ ...DEFAULT_TRIAGE_SETTINGS, intakePromptTemplate: 'Read the inbox.' })
    ).toBe(false);
  });
});

describe('feedback-triage SQLite store invariants', () => {
  it('deduplicates canonical keys and preserves workflow state on overwrite', async () => {
    await withTempDir(async (dir) => {
      const store = new FeedbackTriageStore(dir);
      try {
        const first = store.upsertCard(
          {
            sourceKind: 'github_issue',
            sourceId: '#5565',
            repo: 'LodyAI/Lody',
            title: 'Auto-scroll stalls on active chat',
            summary: 'Streaming messages stop sticking to bottom after resize.',
            background: 'Virtual list height recalculates mid-turn.',
            nextSteps: 'Check threshold.',
          },
          { createdBySessionId: 'sess-analyzer', now: 1_000 }
        );
        expect(first.created).toBe(true);
        expect(first.deduplicated).toBe(false);

        const duplicate = store.upsertCard(
          {
            sourceKind: 'github_issue',
            sourceId: '5565',
            repo: 'lodyai/lody',
            title: 'Ignored duplicate title',
            summary: 'Ignored.',
            background: '',
            nextSteps: '',
          },
          { now: 2_000 }
        );
        expect(duplicate.created).toBe(false);
        expect(duplicate.deduplicated).toBe(true);
        expect(duplicate.card.title).toBe('Auto-scroll stalls on active chat');
        expect(duplicate.card.updatedAt).toBe(1_000);

        store.applyAction(
          {
            kind: 'assign',
            sourceKey: first.sourceKey,
            assignee: { userId: 'user-bob', name: 'Bob' },
          },
          2_500
        );
        const refreshed = store.upsertCard(
          {
            sourceKind: 'github_issue',
            sourceId: '5565',
            repo: 'LodyAI/Lody',
            title: 'Auto-scroll stalls (updated)',
            summary: 'Updated root-cause analysis.',
            background: 'Confirmed in chat view.',
            nextSteps: 'Fix observer disconnect.',
            overwrite: true,
          },
          { createdBySessionId: 'sess-analyzer-2', now: 3_000 }
        );
        expect(refreshed.created).toBe(false);
        expect(refreshed.deduplicated).toBe(false);
        expect(refreshed.card.assignee).toEqual({ userId: 'user-bob', name: 'Bob' });
        expect(refreshed.card.status).toBe('pending');
        expect(refreshed.card.createdAt).toBe(1_000);
        expect(refreshed.card.createdBySessionId).toBe('sess-analyzer');
      } finally {
        store.close();
      }
    });
  });

  it('enforces settings normalization, paired assignee updates, unfiltered sourceKeys, active source counts, bounded history, and closed fencing', async () => {
    await withTempDir(async (dir) => {
      const store = new FeedbackTriageStore(dir);
      try {
        const customSettings: TriageSettings = {
          ...DEFAULT_TRIAGE_SETTINGS,
          defaultRightActionId: 'deleted-id',
          rightActions: [
            { id: 'deep-dive', label: 'Deep dive', promptTemplate: 'Deep dive:\n\n{{card}}' },
          ],
        };
        const saved = store.saveSettings(customSettings, 1_000);
        expect(saved.defaultRightActionId).toBe('deep-dive');
        expect(store.getSettings().defaultRightActionId).toBe('deep-dive');

        const { sourceKey } = store.upsertCard(
          {
            sourceKind: 'github_pr',
            sourceId: '5572',
            repo: 'LodyAI/Lody',
            title: 'Preload composer skill catalog',
            summary: 'Coalesces skill loads.',
            background: '',
            nextSteps: '',
            assigneeUserId: 'user-alice',
            assigneeName: 'Alice',
          },
          { now: 2_000 }
        );
        const { sourceKey: secondKey } = store.upsertCard(
          {
            sourceKind: 'lody_feedback',
            sourceId: 'fb_2',
            title: 'Second item',
            summary: 'Summary.',
            background: '',
            nextSteps: '',
          },
          { now: 2_050 }
        );

        // Switching assignee without assigneeName must drop the previous user's display name.
        const reassigned = store.updateCardForTool(
          { sourceKey, assigneeUserId: 'user-bob' },
          { now: 2_100 }
        );
        expect(reassigned.updated).toBe(true);
        expect(reassigned.card?.assignee).toEqual({ userId: 'user-bob' });

        // Clearing assigneeUserId with null clears the whole assignee pair.
        const unassigned = store.updateCardForTool(
          { sourceKey, assigneeUserId: null },
          { now: 2_150 }
        );
        expect(unassigned.card?.assignee).toBeUndefined();
        expect(
          store.getDeck({ status: 'pending', assigneeUserId: TRIAGE_UNASSIGNED_FILTER }).cards
        ).toHaveLength(2);

        // Missing card semantics differ: updateCardForTool returns updated=false, applyAction throws.
        expect(store.updateCardForTool({ sourceKey: 'custom:missing' })).toEqual({
          updated: false,
          card: null,
        });
        expect(() => store.applyAction({ kind: 'skip', sourceKey: 'custom:missing' })).toThrow(
          /Card not found/
        );

        // Skip sets skippedAt; restore clears it back to pending.
        const skipped = store.applyAction({ kind: 'skip', sourceKey }, 2_200);
        expect(skipped.status).toBe('skipped');
        if (skipped.status === 'skipped') expect(skipped.skippedAt).toBe(2_200);

        const restored = store.applyAction({ kind: 'restore', sourceKey }, 2_250);
        expect(restored.status).toBe('pending');
        expect('skippedAt' in restored).toBe(false);

        // Dispatch moves card out of active sourceKind counts, while listCardsForTool still returns all sourceKeys.
        const dispatched = store.applyAction(
          {
            kind: 'dispatch',
            sourceKey,
            direction: 'right',
            actionLabel: 'Deep dive',
            prompt: 'Deep dive prompt',
            sessionId: 'sess-spawned',
          },
          2_300
        );
        expect(dispatched.status).toBe('dispatched');
        const deckAfterDispatch = store.getDeck({ status: 'pending' });
        expect(deckAfterDispatch.counts.dispatched).toBe(1);
        expect(deckAfterDispatch.counts.github_pr).toBe(0);
        expect(deckAfterDispatch.counts.lody_feedback).toBe(1);

        const listed = store.listCardsForTool({ status: 'pending', limit: 1 });
        expect(listed.items).toHaveLength(1);
        expect(listed.sourceKeys.sort()).toEqual([sourceKey, secondKey].sort());

        // History caps cleanly at MAX_TRIAGE_HISTORY_ENTRIES without failing schema validation.
        for (let i = 0; i < MAX_TRIAGE_HISTORY_ENTRIES + 5; i += 1) {
          store.applyAction(
            {
              kind: 'assign',
              sourceKey: secondKey,
              assignee: { userId: `u-${i}` },
            },
            3_000 + i
          );
        }
        const capped = store.getDeck({ status: 'pending' }).cards[0]!;
        expect(capped.history).toHaveLength(MAX_TRIAGE_HISTORY_ENTRIES);
      } finally {
        store.close();
      }

      // Closed stores refuse further access instead of resurrecting an unowned handle.
      expect(() => store.getDeck({})).toThrow(/closed/i);
    });
  });

  it('orders deck cards by explicit sortBy modes and persisted defaultSortBy', async () => {
    await withTempDir(async (dir) => {
      const store = new FeedbackTriageStore(dir);
      try {
        const t1 = Date.parse('2026-12-01T00:00:00Z');
        const t2 = Date.parse('2026-12-02T00:00:00Z');
        const t3 = Date.parse('2026-12-03T00:00:00Z');

        const cardA = store.upsertCard(
          {
            sourceKind: 'github_issue',
            sourceId: '101',
            repo: 'LodyAI/Lody',
            sourceCreatedAt: String(Math.floor(Date.parse('2026-12-10T12:00:00Z') / 1000)),
            title: 'Card A',
            summary: 'No priority, newest source (unix seconds).',
            background: '',
            nextSteps: '',
          },
          { now: t1 }
        );
        const cardB = store.upsertCard(
          {
            sourceKind: 'lody_feedback',
            sourceId: 'fb_202',
            priority: 'p2',
            title: 'Card B',
            summary: 'P2, fallback source timestamp.',
            background: '',
            nextSteps: '',
          },
          { now: t2 }
        );
        const cardC = store.upsertCard(
          {
            sourceKind: 'github_pr',
            sourceId: '303',
            repo: 'LodyAI/Lody',
            priority: 'p0',
            sourceCreatedAt: '2026-11-20T08:00:00Z',
            title: 'Card C',
            summary: 'P0, oldest source.',
            background: '',
            nextSteps: '',
          },
          { now: t3 }
        );
        store.applyAction(
          {
            kind: 'assign',
            sourceKey: cardA.sourceKey,
            assignee: { userId: 'user-alice', name: 'Alice' },
          },
          Date.parse('2026-12-05T00:00:00Z')
        );

        const keys = (sortBy?: Parameters<typeof store.getDeck>[0]['sortBy']) =>
          store
            .getDeck({ status: 'pending', ...(sortBy ? { sortBy } : {}) })
            .cards.map((c) => c.sourceKey);

        expect(keys('priority')).toEqual([cardC.sourceKey, cardB.sourceKey, cardA.sourceKey]);
        expect(keys('newest')).toEqual([cardC.sourceKey, cardB.sourceKey, cardA.sourceKey]);
        expect(keys('oldest')).toEqual([cardA.sourceKey, cardB.sourceKey, cardC.sourceKey]);
        expect(keys('source_newest')).toEqual([cardA.sourceKey, cardB.sourceKey, cardC.sourceKey]);
        expect(keys('source_oldest')).toEqual([cardC.sourceKey, cardB.sourceKey, cardA.sourceKey]);
        expect(keys('updated')).toEqual([cardA.sourceKey, cardC.sourceKey, cardB.sourceKey]);

        // defaultSortBy drives pending order when sortBy is omitted; non-pending defaults to updated.
        store.saveSettings({ ...DEFAULT_TRIAGE_SETTINGS, defaultSortBy: 'oldest' }, t3 + 1_000);
        expect(keys()).toEqual([cardA.sourceKey, cardB.sourceKey, cardC.sourceKey]);
        expect(keys('source_newest')).toEqual([cardA.sourceKey, cardB.sourceKey, cardC.sourceKey]);

        store.applyAction(
          {
            kind: 'dispatch',
            sourceKey: cardA.sourceKey,
            direction: 'right',
            actionLabel: 'Review it',
            prompt: 'Review A',
          },
          t3 + 2_000
        );
        store.applyAction(
          {
            kind: 'dispatch',
            sourceKey: cardB.sourceKey,
            direction: 'right',
            actionLabel: 'Review it',
            prompt: 'Review B',
          },
          t3 + 3_000
        );
        expect(store.getDeck({ status: 'dispatched' }).cards.map((c) => c.sourceKey)).toEqual([
          cardB.sourceKey,
          cardA.sourceKey,
        ]);
      } finally {
        store.close();
      }
    });
  });
});

describe('feedback-triage plugin registry & lifecycle boundary', () => {
  it('registers MCP tools + skill, invalidates selectively, and honors purgeData on remove', async () => {
    await withTempDir(async (root) => {
      const workspaceId = 'ws-triage';
      const machineId = 'machine-local';
      const runtime = makePluginRuntime(root, workspaceId, machineId, () => {});
      const turn = {
        sessionId: 'sess-intake',
        userId: 'user-owner',
        isCurrent: () => true,
        executeHostCall: async () => {
          throw new Error('unexpected host call');
        },
      };
      const getInvalidations = async () => {
        const res = await runtime.runPromise(
          Effect.flatMap(Registry, (r) =>
            r.machineRpc(
              { method: 'plugin/catalog', workspaceId, machineId, params: {} },
              { userId: 'user-owner', machineOwner: true }
            )
          )
        );
        if (res.type !== 'plugin/catalog') throw new Error('expected plugin/catalog');
        return (
          res.installations.find((item) => item.manifest.id === FEEDBACK_TRIAGE_PLUGIN_ID)
            ?.invalidations ?? 0
        );
      };

      try {
        await runtime.runPromise(
          Effect.flatMap(Registry, (r) =>
            r.dispatch({ action: 'enable', pluginId: FEEDBACK_TRIAGE_PLUGIN_ID, changes: {} })
          )
        );

        const [tools, workflows] = await runtime.runPromise(
          Effect.flatMap(Registry, (r) =>
            Effect.succeed([r.sessionTools(), r.workflow.catalog()] as const)
          )
        );
        expect(tools.map((t) => t.name).sort()).toEqual([
          'plugin__feedback-triage__list_cards',
          'plugin__feedback-triage__update_card',
          'plugin__feedback-triage__upsert_card',
        ]);
        expect(workflows.some((w) => w.skills.has('plugin:feedback-triage:feedback-triage'))).toBe(
          true
        );

        const beforeCreate = await getInvalidations();
        const created = (await runtime.runPromise(
          Effect.flatMap(Registry, (r) =>
            r.invokeSessionTool(
              'plugin__feedback-triage__upsert_card',
              {
                sourceKind: 'lody_feedback',
                sourceId: 'fb_mcp_42',
                title: 'Keyboard shortcut conflict in sidebar',
                summary: 'Cmd+K conflicts with custom shortcut.',
                background: 'Reported via `lody_feedback`.',
                nextSteps: 'Audit shortcut registration priority.',
                priority: 'p1',
                suggestedAction: 'right',
                suggestedReason: 'Reproducible UX regression.',
              },
              turn
            )
          )
        )) as { created: boolean; deduplicated: boolean; card: { createdBySessionId?: string } };
        expect(created.created).toBe(true);
        expect(created.card.createdBySessionId).toBe('sess-intake');

        const afterCreate = await getInvalidations();
        expect(afterCreate).toBe(beforeCreate + 1);

        // Deduplicated upsert_card must NOT trigger query invalidation.
        const dedup = (await runtime.runPromise(
          Effect.flatMap(Registry, (r) =>
            r.invokeSessionTool(
              'plugin__feedback-triage__upsert_card',
              {
                sourceKind: 'lody_feedback',
                sourceId: 'fb_mcp_42',
                title: 'Duplicate',
                summary: 'Duplicate.',
              },
              turn
            )
          )
        )) as { deduplicated: boolean };
        expect(dedup.deduplicated).toBe(true);
        expect(await getInvalidations()).toBe(afterCreate);

        const deckRes = await runtime.runPromise(
          Effect.flatMap(Registry, (r) =>
            r.machineRpc(
              {
                method: 'plugin/query',
                workspaceId,
                machineId,
                params: {
                  pluginId: FEEDBACK_TRIAGE_PLUGIN_ID,
                  descriptorId: FEEDBACK_TRIAGE_DESCRIPTOR_IDS.getDeck,
                  scope: 'machine',
                  target: { workspaceId, machineId },
                  input: { status: 'pending' },
                },
              },
              { userId: 'user-owner', machineOwner: true }
            )
          )
        );
        expect(deckRes.type).toBe('plugin/query');
        if (deckRes.type === 'plugin/query') {
          const deck = deckRes.data as TriageGetDeckOutput;
          expect(deck.cards.map((c) => c.sourceKey)).toEqual(['lody:feedback:fb_mcp_42']);
        }

        // Remove WITHOUT purgeData closes SQLite cleanly while preserving triage.sqlite.
        const sqlitePath = join(root, 'data', FEEDBACK_TRIAGE_PLUGIN_ID, 'triage.sqlite');
        expect(existsSync(sqlitePath)).toBe(true);
        await runtime.runPromise(
          Effect.flatMap(Registry, (r) =>
            r.dispatch({
              action: 'remove',
              pluginId: FEEDBACK_TRIAGE_PLUGIN_ID,
            })
          )
        );
        expect(existsSync(sqlitePath)).toBe(true);
      } finally {
        await runtime.dispose();
      }

      // On a subsequent runtime boot, re-enabling sees the preserved card,
      // and remove WITH purgeData: true deletes triage.sqlite.
      const restarted = makePluginRuntime(root, workspaceId, machineId, () => {});
      try {
        await restarted.runPromise(
          Effect.flatMap(Registry, (r) =>
            r.dispatch({ action: 'enable', pluginId: FEEDBACK_TRIAGE_PLUGIN_ID, changes: {} })
          )
        );
        const preserved = await restarted.runPromise(
          Effect.flatMap(Registry, (r) =>
            r.machineRpc(
              {
                method: 'plugin/query',
                workspaceId,
                machineId,
                params: {
                  pluginId: FEEDBACK_TRIAGE_PLUGIN_ID,
                  descriptorId: FEEDBACK_TRIAGE_DESCRIPTOR_IDS.getDeck,
                  scope: 'machine',
                  target: { workspaceId, machineId },
                  input: { status: 'pending' },
                },
              },
              { userId: 'user-owner', machineOwner: true }
            )
          )
        );
        expect(preserved.type).toBe('plugin/query');
        if (preserved.type === 'plugin/query') {
          expect((preserved.data as TriageGetDeckOutput).cards.map((c) => c.sourceKey)).toEqual([
            'lody:feedback:fb_mcp_42',
          ]);
        }

        await restarted.runPromise(
          Effect.flatMap(Registry, (r) =>
            r.dispatch({
              action: 'remove',
              pluginId: FEEDBACK_TRIAGE_PLUGIN_ID,
              purgeData: true,
            })
          )
        );
        expect(existsSync(join(root, 'data', FEEDBACK_TRIAGE_PLUGIN_ID, 'triage.sqlite'))).toBe(
          false
        );
      } finally {
        await restarted.dispose();
      }
    });
  });
});
