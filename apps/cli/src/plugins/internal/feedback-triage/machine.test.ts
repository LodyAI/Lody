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
  renderIntakePrompt,
  renderTriagePrompt,
  triageIntakeNeedsRepo,
  type TriageGetDeckOutput,
  type TriageSettings,
} from '@lody/shared/plugins/feedback-triage';
import { makePluginRuntime, Registry } from '../../plugin-runtime';
import { bindPluginToolMcp } from '../../workflow/plugin-tool-mcp';
import type { SessionBackend } from '../../../session/session-backend';
import { FeedbackTriageStore } from './store';

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'lody-feedback-triage-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeMemorySessionBackend(sessionId: string, turnId: string): SessionBackend {
  const items: Array<{ type: 'text'; text: string }> = [];
  return {
    getMetaState: async () => ({ id: sessionId, isArchived: false }),
    readTurn: async (id: string) =>
      id === turnId
        ? {
            state: 'ready' as const,
            turn: { id: turnId, role: 'assistant' as const, finished: false, items },
          }
        : { state: 'missing' as const },
    applyAgentBatch: async () => {},
    flushLocalWrites: async () => {},
  } as unknown as SessionBackend;
}

describe('feedback-triage machine plugin and store', () => {
  it('pulls only from a repository or project the user chose', () => {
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

  it('deduplicates canonical source keys across GitHub issues, PRs, and user feedback', async () => {
    await withTempDir(async (dir) => {
      const store = new FeedbackTriageStore(dir);
      try {
        expect(
          buildTriageSourceKey({
            sourceKind: 'github_issue',
            sourceId: '#5565',
            repo: 'https://github.com/LodyAI/Lody/',
          })
        ).toBe('github:issue:lodyai/lody#5565');
        expect(
          buildTriageSourceKey({
            sourceKind: 'github_pr',
            sourceId: '5572',
            repo: 'LodyAI/Lody',
          })
        ).toBe('github:pr:lodyai/lody#5572');
        expect(
          buildTriageSourceKey({
            sourceKind: 'lody_feedback',
            sourceId: 'fb_991',
          })
        ).toBe('lody:feedback:fb_991');

        const first = store.upsertCard(
          {
            sourceKind: 'github_issue',
            sourceId: '#5565',
            repo: 'LodyAI/Lody',
            url: 'https://github.com/LodyAI/Lody/issues/5565',
            author: 'alice',
            priority: 'p1',
            labels: ['bug'],
            title: 'Auto-scroll stalls on active chat',
            summary: 'Streaming messages stop sticking to bottom after resize.',
            background: 'Occurs when virtual list height recalculates mid-turn.',
            nextSteps: 'Check `useStickToBottom` threshold in chat view.',
          },
          { createdBySessionId: 'sess-analyzer', now: 1_000 }
        );
        expect(first.created).toBe(true);
        expect(first.deduplicated).toBe(false);
        expect(first.sourceKey).toBe('github:issue:lodyai/lody#5565');

        // Re-inserting same issue without `#` and with different repo casing deduplicates.
        const duplicate = store.upsertCard(
          {
            sourceKind: 'github_issue',
            sourceId: '5565',
            repo: 'lodyai/lody',
            title: 'Different duplicate title',
            summary: 'Should not overwrite when overwrite is false.',
            background: '',
            nextSteps: '',
          },
          { now: 2_000 }
        );
        expect(duplicate.created).toBe(false);
        expect(duplicate.deduplicated).toBe(true);
        expect(duplicate.card.title).toBe('Auto-scroll stalls on active chat');

        // Assigning then overwriting preserves assignee and triage status while updating analysis.
        store.applyAction(
          {
            kind: 'assign',
            sourceKey: first.sourceKey,
            assigneeUserId: 'user-bob',
            assigneeName: 'Bob',
          },
          2_500
        );
        const refreshed = store.upsertCard(
          {
            sourceKind: 'github_issue',
            sourceId: '5565',
            repo: 'LodyAI/Lody',
            title: 'Auto-scroll stalls on active chat (updated)',
            summary: 'Updated root-cause analysis.',
            background: 'Confirmed in `session-chat-interface.tsx`.',
            nextSteps: 'Fix observer disconnect on layout shift.',
            overwrite: true,
          },
          { createdBySessionId: 'sess-analyzer-2', now: 3_000 }
        );
        expect(refreshed.created).toBe(false);
        expect(refreshed.deduplicated).toBe(false);
        expect(refreshed.card.assigneeUserId).toBe('user-bob');
        expect(refreshed.card.status).toBe('pending');
        expect(refreshed.card.summary).toBe('Updated root-cause analysis.');

        // Priority sorting places P0 ahead of P1 in pending deck.
        store.upsertCard(
          {
            sourceKind: 'lody_feedback',
            sourceId: 'fb_urgent',
            priority: 'p0',
            title: 'Daemon crash on startup',
            summary: 'Immediate crash on fresh macOS install.',
            background: 'Missing runtime check.',
            nextSteps: 'Reproduce with fresh profile.',
          },
          { now: 4_000 }
        );

        const deck = store.getDeck({ status: 'pending' });
        expect(deck.cards.map((c) => c.sourceKey)).toEqual([
          'lody:feedback:fb_urgent',
          'github:issue:lodyai/lody#5565',
        ]);
        expect(deck.counts.pending).toBe(2);
        expect(deck.counts.github_issue).toBe(1);
        expect(deck.counts.lody_feedback).toBe(1);

        // Prompt template interpolation includes card context and custom reply cleanly.
        const prompt = renderTriagePrompt(
          DEFAULT_TRIAGE_SETTINGS.customReplyTemplate,
          refreshed.card,
          {
            reply: 'Please check mobile Safari too.',
          }
        );
        expect(prompt).toContain('Please check mobile Safari too.');
        expect(prompt).toContain('github:issue:lodyai/lody#5565');
        expect(prompt).toContain('Updated root-cause analysis.');
      } finally {
        store.close();
      }
    });
  });

  it('persists settings normalization and supports skip, dispatch, restore, and delete transitions', async () => {
    await withTempDir(async (dir) => {
      const store = new FeedbackTriageStore(dir);
      try {
        const customSettings: TriageSettings = {
          ...DEFAULT_TRIAGE_SETTINGS,
          defaultRoleId: 'role-reviewer',
          leftAction: {
            id: 'not-planned',
            label: 'Close as duplicate',
            promptTemplate: 'Close duplicate:\n\n{{card}}',
          },
          rightActions: [
            {
              id: 'deep-dive',
              label: 'Deep dive',
              promptTemplate: 'Deep dive:\n\n{{card}}',
            },
          ],
          // Pointing defaultRightActionId at a removed id normalizes back to first rightAction.
          defaultRightActionId: 'deleted-id',
        };
        const saved = store.saveSettings(customSettings, 1_000);
        expect(saved.defaultRoleId).toBe('role-reviewer');
        expect(saved.defaultRightActionId).toBe('deep-dive');
        expect(store.getSettings().leftAction.label).toBe('Close as duplicate');

        const { sourceKey } = store.upsertCard(
          {
            sourceKind: 'github_pr',
            sourceId: '5572',
            repo: 'LodyAI/Lody',
            url: 'https://github.com/LodyAI/Lody/pull/5572',
            title: 'Preload composer skill catalog',
            summary: 'Coalesces skill loads.',
            background: 'Removes latency on first `/` open.',
            nextSteps: 'Review race condition on workspace switch.',
          },
          { now: 2_000 }
        );

        const skipped = store.applyAction({ kind: 'skip', sourceKey }, 2_100);
        expect(skipped.status).toBe('skipped');
        expect(store.getDeck({ status: 'pending' }).cards).toHaveLength(0);
        expect(store.getDeck({ status: 'skipped' }).cards).toHaveLength(1);

        const restored = store.applyAction({ kind: 'restore', sourceKey }, 2_200);
        expect(restored.status).toBe('pending');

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
        expect(dispatched.dispatchedSessionId).toBe('sess-spawned');
        expect(store.getDeck({ status: 'dispatched' }).counts.dispatched).toBe(1);

        expect(store.deleteCard(sourceKey)).toBe(true);
        expect(store.deleteCard(sourceKey)).toBe(false);
        expect(store.getDeck({ status: 'all' }).cards).toHaveLength(0);
      } finally {
        store.close();
      }
    });
  });

  it('orders deck cards by explicit sortBy modes and persisted defaultSortBy', async () => {
    await withTempDir(async (dir) => {
      const store = new FeedbackTriageStore(dir);
      try {
        const t1 = Date.parse('2026-12-01T00:00:00Z');
        const t2 = Date.parse('2026-12-02T00:00:00Z');
        const t3 = Date.parse('2026-12-03T00:00:00Z');

        // Card A: created first, no priority, newest sourceCreatedAt, then touched last (highest updatedAt)
        const cardA = store.upsertCard(
          {
            sourceKind: 'github_issue',
            sourceId: '101',
            repo: 'LodyAI/Lody',
            sourceCreatedAt: '2026-12-10T12:00:00Z',
            title: 'Card A',
            summary: 'No priority, newest source.',
            background: '',
            nextSteps: '',
          },
          { now: t1 }
        );
        // Card B: created second, P2 priority, no sourceCreatedAt (falls back to createdAt = Dec 2)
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
        // Card C: created third (newest createdAt), P0 priority, oldest sourceCreatedAt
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
        // Touch Card A so updatedAt order is A > C > B
        store.applyAction(
          {
            kind: 'assign',
            sourceKey: cardA.sourceKey,
            assigneeUserId: 'user-alice',
            assigneeName: 'Alice',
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

        // Persisted defaultSortBy drives pending deck order when sortBy is omitted,
        // while an explicit sortBy parameter still overrides it.
        store.saveSettings({ ...DEFAULT_TRIAGE_SETTINGS, defaultSortBy: 'oldest' }, t3 + 1_000);
        expect(keys()).toEqual([cardA.sourceKey, cardB.sourceKey, cardC.sourceKey]);
        expect(keys('source_newest')).toEqual([cardA.sourceKey, cardB.sourceKey, cardC.sourceKey]);
      } finally {
        store.close();
      }
    });
  });

  it('exposes MCP card tools over lody-plugin-tools and updates machine queries via invalidation', async () => {
    await withTempDir(async (root) => {
      const workspaceId = 'ws-triage';
      const machineId = 'machine-local';
      const runtime = makePluginRuntime(root, workspaceId, machineId, () => {});
      let binding: Awaited<ReturnType<typeof bindPluginToolMcp>> | undefined;
      try {
        await runtime.runPromise(
          Effect.flatMap(Registry, (r) =>
            r.dispatch({ action: 'enable', pluginId: FEEDBACK_TRIAGE_PLUGIN_ID, changes: {} })
          )
        );

        // Verify bundled skill is published and MCP tools are registered.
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

        // Mount real HTTP MCP server and invoke tools/list + tools/call.
        binding = await bindPluginToolMcp(
          runtime,
          {
            sessionId: 'sess-intake',
            userId: 'user-owner',
            isCurrent: () => true,
            executeHostCall: async () => {
              throw new Error('unexpected host call');
            },
          },
          async (toolCallId, signal) => ({
            documents: { pluginResultRepository: root },
            history: makeMemorySessionBackend('sess-intake', 'turn-1'),
            sessionId: 'sess-intake',
            turnId: 'turn-1',
            toolCallId,
            signal,
            authorize: async () => {},
          })
        );

        const mcpCall = async (id: number, method: string, params: Record<string, unknown>) => {
          const response = await fetch(binding!.entry.url, {
            method: 'POST',
            headers: {
              authorization: binding!.entry.headers[0]!.value,
              'Content-Type': 'application/json',
              Accept: 'application/json, text/event-stream',
            },
            body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
          });
          expect(response.status).toBe(200);
          return (await response.json()) as {
            result: { tools?: Array<{ name: string }>; content?: Array<{ text: string }> };
          };
        };

        const listedTools = await mcpCall(1, 'tools/list', {});
        expect(listedTools.result.tools?.map((t) => t.name)).toEqual(
          expect.arrayContaining([
            'plugin__feedback-triage__upsert_card',
            'plugin__feedback-triage__list_cards',
            'plugin__feedback-triage__update_card',
          ])
        );

        const createdResp = await mcpCall(2, 'tools/call', {
          name: 'plugin__feedback-triage__upsert_card',
          arguments: {
            sourceKind: 'lody_feedback',
            sourceId: 'fb_mcp_42',
            title: 'Keyboard shortcut conflict in sidebar',
            summary: 'Cmd+K conflicts with custom shortcut.',
            background: 'Reported via `lody_feedback` MCP tool on macOS.',
            nextSteps: 'Audit shortcut registration priority.',
            priority: 'p1',
            suggestedAction: 'right',
            suggestedReason: 'Reproducible UX regression.',
          },
        });
        const createdPayload = JSON.parse(createdResp.result.content![0]!.text) as {
          created: boolean;
          deduplicated: boolean;
          sourceKey: string;
          card: { createdBySessionId?: string };
        };
        expect(createdPayload.created).toBe(true);
        expect(createdPayload.deduplicated).toBe(false);
        expect(createdPayload.sourceKey).toBe('lody:feedback:fb_mcp_42');
        expect(createdPayload.card.createdBySessionId).toBe('sess-intake');

        const listResp = await mcpCall(3, 'tools/call', {
          name: 'plugin__feedback-triage__list_cards',
          arguments: {},
        });
        const listPayload = JSON.parse(listResp.result.content![0]!.text) as {
          total: number;
          sourceKeys: string[];
        };
        expect(listPayload.total).toBe(1);
        expect(listPayload.sourceKeys).toEqual(['lody:feedback:fb_mcp_42']);

        // Client query over machineRpc sees the card created by MCP tool and incremented invalidations.
        const catalogRes = await runtime.runPromise(
          Effect.flatMap(Registry, (r) =>
            r.machineRpc(
              { method: 'plugin/catalog', workspaceId, machineId, params: {} },
              { userId: 'user-owner', machineOwner: true }
            )
          )
        );
        expect(catalogRes.type).toBe('plugin/catalog');
        if (catalogRes.type === 'plugin/catalog') {
          const entry = catalogRes.installations.find(
            (item) => item.manifest.id === FEEDBACK_TRIAGE_PLUGIN_ID
          );
          expect(entry?.enabled).toBe(true);
          expect((entry?.invalidations ?? 0) >= 1).toBe(true);
        }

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
          expect(deck.cards).toHaveLength(1);
          expect(deck.cards[0]!.sourceKey).toBe('lody:feedback:fb_mcp_42');
        }

        // Removing with purgeData cleans up triage.sqlite cleanly.
        const sqlitePath = join(root, 'data', FEEDBACK_TRIAGE_PLUGIN_ID, 'triage.sqlite');
        expect(existsSync(sqlitePath)).toBe(true);
        await binding.release();
        binding = undefined;
        await runtime.runPromise(
          Effect.flatMap(Registry, (r) =>
            r.dispatch({
              action: 'remove',
              pluginId: FEEDBACK_TRIAGE_PLUGIN_ID,
              purgeData: true,
            })
          )
        );
        expect(existsSync(sqlitePath)).toBe(false);
      } finally {
        await binding?.release();
        await runtime.dispose();
      }
    });
  });
});
