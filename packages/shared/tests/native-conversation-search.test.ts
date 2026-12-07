import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { LoroDoc } from 'loro-crdt';
import { createHistoryWriter } from '../src/history-writer';
import { connectNativeRepo, REQUIRED_NATIVE_ENGINE_CAPABILITIES } from '../src/node/native-repo';
import { commitDocUpdates, createDocRoom } from '../src/node/native-docs';
import { createNativeWorkspaceMeta } from '../src/node/native-workspace-meta';
import {
  CONVERSATION_SEARCH_INDEX_NAME,
  conversationSearchPendingDropMarker,
  dropAllConversationSearchIndices,
  dropConversationSearchIndex,
  ensureConversationSearchIndex,
  finishPendingConversationSearchDrops,
  listConversationSearchWorkspaces,
  queryConversationSearch,
  readConversationSearchEnabled,
  readConversationSearchStatus,
  scheduleConversationSearchDrop,
  writeConversationSearchEnabled,
} from '../src/node/native-conversation-search';
import type { SessionHistory } from '../src/schema';

const hostScript = fileURLToPath(new URL('./fixtures/native-repo-host.mjs', import.meta.url));

const tempDirs: string[] = [];
const hostPids: number[] = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'lody-conv-search-'));
  tempDirs.push(dir);
  return dir;
}

async function stopHost(dataDir: string) {
  const raw = await readFile(join(dataDir, 'engine.json'), 'utf8').catch(() => null);
  if (!raw) return;
  const { pid } = JSON.parse(raw) as { pid?: number };
  if (!pid) return;
  hostPids.push(pid);
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await new Promise((r) => setTimeout(r, 25));
    } catch {
      return;
    }
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {}
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await stopHost(dir);
    await rm(dir, { recursive: true, force: true });
  }
});

function buildSessionSnapshot(entries: SessionHistory[]): Uint8Array {
  const doc = new LoroDoc();
  const writer = createHistoryWriter(doc);
  for (const entry of entries) {
    writer.append(entry);
  }
  return doc.export({ mode: 'snapshot' });
}

async function openTestRepo(dataDir: string) {
  return connectNativeRepo({
    dataDir,
    launcher: () => ({ command: process.execPath, args: [hostScript] }),
  });
}

describe('native conversation search (real engine)', () => {
  it('requires the text_index capability on native engine hosts', () => {
    expect(REQUIRED_NATIVE_ENGINE_CAPABILITIES).toContain('text_index');
  });

  it('extracts user, assistant, and plan content while strictly excluding thought and tool calls (C1)', async () => {
    const dataDir = await makeTempDir();
    const workspaceId = 'ws-c1-test';
    const conn = await openTestRepo(dataDir);
    try {
      const { client } = conn;
      expect(await ensureConversationSearchIndex(client, dataDir, workspaceId)).toBe(true);

      const snapshot = buildSessionSnapshot([
        {
          id: 'turn-user-1',
          role: 'user',
          timestamp: '2026-11-05T10:00:00.000Z',
          items: [{ type: 'text', text: 'Please investigate whenVisible and 繁體中文測試' }],
          finished: true,
        },
        {
          id: 'turn-assistant-1',
          role: 'assistant',
          timestamp: '2026-11-05T10:01:00.000Z',
          items: [
            { type: 'thought', text: 'SECRET_THOUGHT_TOKEN should never be indexed' },
            {
              type: 'tool_call',
              toolCallId: 'tc-1',
              title: 'SECRET_TOOL_TITLE_TOKEN',
              status: 'completed',
              rawInput: { cmd: 'SECRET_TOOL_INPUT_TOKEN' },
              rawOutput: { stdout: 'SECRET_TOOL_OUTPUT_TOKEN' },
              content: [
                { type: 'content', content: { type: 'text', text: 'SECRET_TOOL_CONTENT' } },
              ],
            },
            { type: 'text', text: 'We fixed room_expiry handling in the daemon.' },
            {
              type: 'proposed_plan',
              turnId: 'turn-assistant-1',
              markdown: 'Plan step: migrate ProposedPlanMarker carefully.',
              status: 'completed',
              isLatest: true,
            },
            {
              type: 'plan',
              entries: [
                { content: 'ChecklistPlanMarker item', status: 'pending', priority: 'high' },
              ],
            },
          ],
          plan: [
            { content: 'TurnLevelPlanMarker entry', status: 'in_progress', priority: 'medium' },
          ],
          finished: true,
        },
      ]);

      await createDocRoom(client, workspaceId, 'session-s1');
      await commitDocUpdates(client, workspaceId, 'session-s1', [snapshot]);
      await client.textIndexFlush(workspaceId, CONVERSATION_SEARCH_INDEX_NAME);

      const allow = new Set(['s1']);

      const camelRes = await queryConversationSearch(client, dataDir, workspaceId, allow, {
        query: 'whenVisible',
      });
      expect(camelRes.groups).toHaveLength(1);
      expect(camelRes.groups[0].sessionId).toBe('s1');
      expect(camelRes.groups[0].hits[0].messageId).toBe('turn-user-1');
      expect(camelRes.groups[0].hits[0].source).toBe('user');
      expect(camelRes.groups[0].hits[0].snippet?.highlights.length).toBeGreaterThan(0);
      expect('room' in camelRes.groups[0]).toBe(false);

      const zhRes = await queryConversationSearch(client, dataDir, workspaceId, allow, {
        query: '繁体中文',
      });
      expect(zhRes.groups).toHaveLength(1);
      expect(zhRes.groups[0].hits[0].messageId).toBe('turn-user-1');

      const singleCharRes = await queryConversationSearch(client, dataDir, workspaceId, allow, {
        query: '测',
      });
      expect(singleCharRes.groups).toHaveLength(1);

      const assistantRes = await queryConversationSearch(client, dataDir, workspaceId, allow, {
        query: 'room_expiry',
      });
      expect(assistantRes.groups).toHaveLength(1);
      expect(assistantRes.groups[0].hits[0].messageId).toBe('turn-assistant-1');
      expect(assistantRes.groups[0].hits[0].source).toBe('assistant');

      for (const marker of ['ProposedPlanMarker', 'ChecklistPlanMarker', 'TurnLevelPlanMarker']) {
        const planRes = await queryConversationSearch(client, dataDir, workspaceId, allow, {
          query: marker,
        });
        expect(planRes.groups, `expected plan hit for ${marker}`).toHaveLength(1);
        expect(planRes.groups[0].hits[0].source).toBe('plan');
      }

      for (const secret of [
        'SECRET_THOUGHT_TOKEN',
        'SECRET_TOOL_TITLE_TOKEN',
        'SECRET_TOOL_INPUT_TOKEN',
        'SECRET_TOOL_OUTPUT_TOKEN',
        'SECRET_TOOL_CONTENT',
      ]) {
        const res = await queryConversationSearch(client, dataDir, workspaceId, allow, {
          query: secret,
        });
        expect(res.groups, `C1 violation: ${secret} should not be indexed`).toHaveLength(0);
      }
    } finally {
      await conn.close();
    }
  });

  it('enforces session allow-list, supports recent vs relevant ordering, and reports status', async () => {
    const dataDir = await makeTempDir();
    const workspaceId = 'ws-order-acl';
    const conn = await openTestRepo(dataDir);
    try {
      const { client } = conn;
      await ensureConversationSearchIndex(client, dataDir, workspaceId);

      await createDocRoom(client, workspaceId, 'session-s-older');
      await commitDocUpdates(client, workspaceId, 'session-s-older', [
        buildSessionSnapshot([
          {
            id: 'm-user',
            role: 'user',
            timestamp: '2026-11-01T10:00:00.000Z',
            items: [{ type: 'text', text: 'Deployment rollback policy rollback rollback' }],
            finished: true,
          },
        ]),
      ]);

      await createDocRoom(client, workspaceId, 'session-s-newer');
      await commitDocUpdates(client, workspaceId, 'session-s-newer', [
        buildSessionSnapshot([
          {
            id: 'm-asst',
            role: 'assistant',
            timestamp: '2026-11-10T10:00:00.000Z',
            items: [{ type: 'text', text: 'Checking rollback details.' }],
            finished: true,
          },
        ]),
      ]);

      await createDocRoom(client, workspaceId, 'session-s-forbidden');
      await commitDocUpdates(client, workspaceId, 'session-s-forbidden', [
        buildSessionSnapshot([
          {
            id: 'm-secret',
            role: 'user',
            timestamp: '2026-11-15T10:00:00.000Z',
            items: [{ type: 'text', text: 'Confidential rollback credentials' }],
            finished: true,
          },
        ]),
      ]);

      await client.textIndexFlush(workspaceId, CONVERSATION_SEARCH_INDEX_NAME);

      const allow = new Set(['s-older', 's-newer']);
      const recent = await queryConversationSearch(client, dataDir, workspaceId, allow, {
        query: 'rollback',
        order: 'recent',
      });
      expect(recent.groups.map((g) => g.sessionId)).toEqual(['s-newer', 's-older']);
      expect(recent.groups.some((g) => g.sessionId === 's-forbidden')).toBe(false);

      const relevant = await queryConversationSearch(client, dataDir, workspaceId, allow, {
        query: 'rollback',
        order: 'relevant',
      });
      expect(relevant.groups).toHaveLength(2);
      expect(relevant.groups.some((g) => g.sessionId === 's-forbidden')).toBe(false);

      const status = await readConversationSearchStatus(client, dataDir, workspaceId, 5);
      expect(status.enabled).toBe(true);
      expect(status.totalReadableSessions).toBe(5);
      expect(status.totalLocalSessions).toBe(3);
      expect(status.unsyncedSessions).toBe(2);
      expect(status.indexedSessions).toBe(3);
    } finally {
      await conn.close();
    }
  });

  it('persists durable pending-drop markers, resumes after restart, and deletes index when disabled', async () => {
    const dataDir = await makeTempDir();
    const workspaceId = 'ws-drop-test';
    const conn = await openTestRepo(dataDir);
    try {
      const { client } = conn;
      await ensureConversationSearchIndex(client, dataDir, workspaceId);
      await createDocRoom(client, workspaceId, 'session-s1');
      await commitDocUpdates(client, workspaceId, 'session-s1', [
        buildSessionSnapshot([
          {
            id: 'm1',
            role: 'user',
            timestamp: '2026-11-05T10:00:00.000Z',
            items: [{ type: 'text', text: 'DeletableSearchPhrase' }],
            finished: true,
          },
        ]),
      ]);
      await client.textIndexFlush(workspaceId, CONVERSATION_SEARCH_INDEX_NAME);

      expect(await listConversationSearchWorkspaces(dataDir)).toEqual([workspaceId]);

      await scheduleConversationSearchDrop(dataDir, workspaceId);
      expect(await conversationSearchPendingDropMarker(dataDir, workspaceId).read()).toBe(true);

      await finishPendingConversationSearchDrops(client, dataDir);
      expect(await conversationSearchPendingDropMarker(dataDir, workspaceId).read()).toBe(false);
      expect(await listConversationSearchWorkspaces(dataDir)).toEqual([]);

      await ensureConversationSearchIndex(client, dataDir, workspaceId);
      await client.textIndexFlush(workspaceId, CONVERSATION_SEARCH_INDEX_NAME);
      expect(readConversationSearchEnabled(dataDir)).toBe(true);

      writeConversationSearchEnabled(dataDir, false);
      expect(readConversationSearchEnabled(dataDir)).toBe(false);
      await dropAllConversationSearchIndices(dataDir, { connect: async () => conn });
      expect(await listConversationSearchWorkspaces(dataDir)).toEqual([]);

      const disabledRes = await queryConversationSearch(
        client,
        dataDir,
        workspaceId,
        new Set(['s1']),
        { query: 'DeletableSearchPhrase' }
      );
      expect(disabledRes.groups).toEqual([]);
      expect(disabledRes.status.enabled).toBe(false);

      await dropConversationSearchIndex(client, dataDir, workspaceId);
      expect(await conversationSearchPendingDropMarker(dataDir, workspaceId).read()).toBe(false);
    } finally {
      await conn.close();
    }
  });

  it('handles concurrent ensureConversationSearchIndex calls and purges indexed session tokens on delete-doc', async () => {
    const dataDir = await makeTempDir();
    const workspaceId = 'ws-concurrent-delete';
    const conn = await openTestRepo(dataDir);
    const meta = createNativeWorkspaceMeta(conn.client, workspaceId, (reason) => new Error(reason));
    try {
      const { client } = conn;
      const ensured = await Promise.all([
        ensureConversationSearchIndex(client, dataDir, workspaceId),
        ensureConversationSearchIndex(client, dataDir, workspaceId),
        ensureConversationSearchIndex(client, dataDir, workspaceId),
      ]);
      expect(ensured).toEqual([true, true, true]);

      await meta.commit({
        kind: 'upsert-doc',
        docId: 'session-del-1',
        patch: { title: 'To be deleted' },
      });
      await createDocRoom(client, workspaceId, 'session-del-1');
      await commitDocUpdates(client, workspaceId, 'session-del-1', [
        buildSessionSnapshot([
          {
            id: 'm-del',
            role: 'user',
            timestamp: '2026-11-05T10:00:00.000Z',
            items: [{ type: 'text', text: 'SoftDeletedUniqueSecretToken' }],
            finished: true,
          },
        ]),
      ]);
      await client.textIndexFlush(workspaceId, CONVERSATION_SEARCH_INDEX_NAME);

      const before = await queryConversationSearch(client, dataDir, workspaceId, new Set(['del-1']), {
        query: 'SoftDeletedUniqueSecretToken',
      });
      expect(before.groups).toHaveLength(1);

      await meta.commit({ kind: 'delete-doc', docId: 'session-del-1' });
      await client.textIndexFlush(workspaceId, CONVERSATION_SEARCH_INDEX_NAME);

      const after = await queryConversationSearch(client, dataDir, workspaceId, new Set(['del-1']), {
        query: 'SoftDeletedUniqueSecretToken',
      });
      expect(after.groups).toEqual([]);
      expect(after.status.indexedSessions).toBe(0);
    } finally {
      await meta.close();
      await conn.close();
    }
  });
});
