import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LoroRepo } from 'loro-repo';
import {
  getSessionRoomId,
  readMessageAuthor,
  SESSION_INBOX_UNSUBSCRIBE_EXIT_CODE,
  type MachineId,
  type SessionHistoryInput,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { executeSessionInboxDeliver } from '@/commands/session-inbox';
import { createLocalSessionControlRequestHandler } from '@/lib/local-session-control';
import { SessionDocument, type LoroDocumentManager } from '@/lib/loro/doc';
import { createSessionBackend } from '@/session/session-backend';
import { createLogger } from '@/utils/logger';
import { deliverSessionInboxMessage, type SessionInboxDeliverDeps } from './session-inbox-deliver';

const MACHINE_ID = 'machine-owner-1' as MachineId;
const OWNER_USER_ID = 'user-owner-1';

async function createSessionFixture(
  options: {
    sessionId?: SessionId;
    meta?: Partial<SessionMeta>;
    deleted?: boolean;
    revoked?: boolean;
    canEdit?: 'yes' | 'no' | 'unknown';
    encrypted?: boolean;
    signedIntent?: string | undefined;
    initialHistory?: SessionHistoryInput[];
    startupSyncPending?: boolean;
  } = {}
) {
  const sessionId = options.sessionId ?? ('session-ryugi-1' as SessionId);
  const roomId = getSessionRoomId(sessionId);
  const repo = await LoroRepo.create({});
  const sessionDoc = new SessionDocument(repo, sessionId, async () => undefined);
  await sessionDoc.initOffline(undefined, { historyBackend: 'loro' });

  const baseMeta: SessionMeta = {
    id: sessionId,
    machineId: MACHINE_ID,
    userId: OWNER_USER_ID,
    cliType: 'builtin',
    agentType: 'pi',
    historyBackend: 'loro',
    createdAt: 1_700_000_000_000,
    ...options.meta,
  } as SessionMeta;

  await repo.upsertDocMeta(roomId, baseMeta);
  if (options.deleted) {
    await repo.deleteDoc(roomId);
  }

  for (const turn of options.initialHistory ?? []) {
    await sessionDoc.sessionData.commands.appendTurn(turn);
  }

  const manager = {
    repo,
    getOrCreateSessionDoc: async (id: SessionId) => {
      if (id !== sessionId) throw new Error(`unexpected session ${id}`);
      return sessionDoc;
    },
    isEncryptedWorkspace: () => Boolean(options.encrypted),
    signMachineInput: vi.fn(async () => options.signedIntent),
  } as unknown as LoroDocumentManager;

  const deps: SessionInboxDeliverDeps = {
    machineId: MACHINE_ID,
    ownerUserId: OWNER_USER_ID,
    getWorkspaces: () => [
      {
        workspaceId: 'workspace-1',
        manager,
        revoked: options.revoked,
        canEdit: vi.fn(async () => options.canEdit ?? 'yes'),
      },
    ],
    isStartupSyncPending: () => Boolean(options.startupSyncPending),
  };

  return { repo, sessionDoc, sessionId, roomId, deps };
}

describe('session inbox deliver', () => {
  it('delivers end-to-end over a Unix control socket, preserves defaults, deduplicates retries, unsubscribes archived sessions, and retries on unavailable daemon', async () => {
    const active = await createSessionFixture({
      sessionId: 'session-active' as SessionId,
      initialHistory: [
        {
          id: 'turn-initial',
          role: 'user',
          timestamp: '2026-11-25T00:00:00.000Z',
          userId: OWNER_USER_ID,
          status: 'handled',
          items: [{ type: 'text', text: 'Design the layout' }],
          inputConfig: {
            prompt: 'Design the layout',
            cliType: 'builtin',
            agentType: 'pi',
            modelId: 'claude-sonnet-4-6',
            modeId: 'code',
            mcpServerIds: ['mcp-1'],
          },
        },
      ],
    });
    const archived = await createSessionFixture({
      sessionId: 'session-archived' as SessionId,
      meta: { isArchived: true },
    });

    const combinedDeps: SessionInboxDeliverDeps = {
      machineId: MACHINE_ID,
      ownerUserId: OWNER_USER_ID,
      getWorkspaces: () => [...active.deps.getWorkspaces(), ...archived.deps.getWorkspaces()],
      isStartupSyncPending: () => false,
    };

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-ryugi-ipc-'));
    const socketPath = path.join(tmpDir, 'control.sock');
    const server = http.createServer(
      createLocalSessionControlRequestHandler({
        machineId: MACHINE_ID,
        logger: createLogger('test'),
        dispatchSession: async () => [],
        dispatchProject: async () => {
          throw new Error('unused');
        },
        dispatchSessionInboxDeliver: (req) => deliverSessionInboxMessage(req, combinedDeps),
      })
    );
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });

    try {
      const wakeMessage =
        'Artideck comment on document/spec:\n- Tighten spacing\n- Keep header fixed';
      const first = await executeSessionInboxDeliver(
        { source: 'artideck', socket: socketPath },
        {
          readStdin: async () =>
            JSON.stringify({
              protocol: 1,
              host: 'lody',
              session: active.sessionId,
              artifact: 'document/spec',
              type: 'ryugi-comments',
              wakeMessage,
              event: { b: 2, a: 1 },
            }),
          env: {},
        }
      );

      expect(first.exitCode).toBe(0);
      const firstReceipt = JSON.parse(first.stdout ?? '') as {
        status: string;
        sessionId: string;
        userTurnId: string;
        deduplicated?: boolean;
      };
      expect(firstReceipt.status).toBe('queued');
      expect(firstReceipt.sessionId).toBe(active.sessionId);
      expect(firstReceipt.deduplicated).toBeUndefined();

      const queue = await active.sessionDoc.getMessageQueue();
      expect(queue).toHaveLength(1);
      expect(queue[0]?.task).toBe(wakeMessage);
      expect(queue[0]?.userId).toBe(OWNER_USER_ID);
      expect(queue[0]?.userTurnId).toBe(firstReceipt.userTurnId);
      expect(queue[0]?.acpSessionConfig?.prompt).toBe(wakeMessage);
      expect(queue[0]?.acpSessionConfig?.modelId).toBe('claude-sonnet-4-6');
      expect(queue[0]?.acpSessionConfig?.modeId).toBe('code');
      expect(queue[0]?.acpSessionConfig?.mcpServerIds).toEqual(['mcp-1']);
      expect(readMessageAuthor(queue[0]?.author)).toEqual({
        v: 1,
        kind: 'external',
        source: 'artideck',
        artifact: 'document/spec',
        eventType: 'ryugi-comments',
      });

      const meta = (await active.repo.getDocMeta(active.roomId))?.meta as SessionMeta | undefined;
      expect(meta?.messageQueueUpdatedAt).toBeGreaterThan(0);
      expect(meta?.messageQueueUpdateVersion?.updatedAt).toBe(meta?.messageQueueUpdatedAt);

      const retryQueued = await executeSessionInboxDeliver(
        { source: 'artideck', socket: socketPath },
        {
          readStdin: async () =>
            JSON.stringify({
              protocol: 1,
              session: active.sessionId,
              artifact: 'document/spec',
              type: 'ryugi-comments',
              wakeMessage,
              event: { a: 1, b: 2 },
            }),
          env: {},
        }
      );
      expect(retryQueued.exitCode).toBe(0);
      expect(JSON.parse(retryQueued.stdout ?? '')).toEqual({
        status: 'queued',
        sessionId: active.sessionId,
        userTurnId: firstReceipt.userTurnId,
        deduplicated: true,
      });
      expect(await active.sessionDoc.getMessageQueue()).toHaveLength(1);

      const backend = await createSessionBackend(active.sessionDoc);
      await active.sessionDoc.sessionData.commands.appendTurn({
        id: firstReceipt.userTurnId,
        role: 'user',
        timestamp: '2026-11-25T00:01:00.000Z',
        userId: OWNER_USER_ID,
        author: readMessageAuthor(queue[0]?.author),
        status: 'pending',
        items: [{ type: 'text', text: wakeMessage }],
      });
      await backend.removeMessageQueueItem(queue[0]!.$cid);

      const retryPromoted = await executeSessionInboxDeliver(
        { source: 'artideck', socket: socketPath },
        {
          readStdin: async () =>
            JSON.stringify({
              protocol: 1,
              session: active.sessionId,
              artifact: 'document/spec',
              type: 'ryugi-comments',
              wakeMessage,
              event: { a: 1, b: 2 },
            }),
          env: {},
        }
      );
      expect(retryPromoted.exitCode).toBe(0);
      expect(JSON.parse(retryPromoted.stdout ?? '')).toEqual({
        status: 'queued',
        sessionId: active.sessionId,
        userTurnId: firstReceipt.userTurnId,
        deduplicated: true,
      });
      expect(await active.sessionDoc.getMessageQueue()).toHaveLength(0);

      // Caller-supplied label (--label takes precedence over payload.label), arbitrary lowercase
      // source slugs, LODY_SESSION_ID fallback, and no reliance on third-party env vars.
      const labeled = await executeSessionInboxDeliver(
        { source: 'review-bot', label: 'Review Bot', socket: socketPath },
        {
          readStdin: async () =>
            JSON.stringify({
              protocol: 1,
              label: 'Payload Label',
              artifact: 'document/review',
              type: 'review-comments',
              wakeMessage: 'Labeled comment',
            }),
          env: {
            LODY_SESSION_ID: active.sessionId,
          },
        }
      );
      expect(labeled.exitCode).toBe(0);
      const payloadLabeled = await executeSessionInboxDeliver(
        { socket: socketPath },
        {
          readStdin: async () =>
            JSON.stringify({
              session: active.sessionId,
              label: 'Artideck',
              message: 'Payload label comment',
            }),
          env: {},
        }
      );
      expect(payloadLabeled.exitCode).toBe(0);
      const legacySource = await executeSessionInboxDeliver(
        { source: 'ryugi', socket: socketPath },
        {
          readStdin: async () =>
            JSON.stringify({
              protocol: 1,
              session: active.sessionId,
              wakeMessage: 'Legacy worker comment',
            }),
          env: {},
        }
      );
      expect(legacySource.exitCode).toBe(0);

      // Receiver rejects invalid source slugs and ignores third-party env vars.
      const invalidSource = await executeSessionInboxDeliver(
        { source: '../bad', socket: socketPath },
        {
          readStdin: async () =>
            JSON.stringify({ session: active.sessionId, message: 'Bad source' }),
          env: {},
        }
      );
      expect(invalidSource.exitCode).toBe(1);
      expect(invalidSource.stderr).toContain('Invalid delivery source');

      const thirdPartyEnvOnly = await executeSessionInboxDeliver(
        { socket: socketPath },
        {
          readStdin: async () => JSON.stringify({ wakeMessage: 'No session in payload' }),
          env: {
            RYUGI_SESSION: active.sessionId,
            ARTIDECK_SESSION: active.sessionId,
          },
        }
      );
      expect(thirdPartyEnvOnly.exitCode).toBe(1);
      expect(thirdPartyEnvOnly.stderr).toContain('Missing session ID');

      const labeledQueue = await active.sessionDoc.getMessageQueue();
      expect(labeledQueue.map((item) => readMessageAuthor(item.author))).toEqual([
        {
          v: 1,
          kind: 'external',
          source: 'review-bot',
          label: 'Review Bot',
          artifact: 'document/review',
          eventType: 'review-comments',
        },
        {
          v: 1,
          kind: 'external',
          source: 'external',
          label: 'Artideck',
        },
        {
          v: 1,
          kind: 'external',
          source: 'ryugi',
        },
      ]);

      const unsubscribed = await executeSessionInboxDeliver(
        { source: 'artideck', socket: socketPath },
        {
          readStdin: async () =>
            JSON.stringify({
              protocol: 1,
              session: archived.sessionId,
              wakeMessage: 'Late comment on archived session',
            }),
          env: {},
        }
      );
      expect(unsubscribed.exitCode).toBe(SESSION_INBOX_UNSUBSCRIBE_EXIT_CODE);
      expect(JSON.parse(unsubscribed.stdout ?? '')).toEqual({
        status: 'unsubscribe',
        reason: 'session_archived',
      });

      const unavailable = await executeSessionInboxDeliver(
        { source: 'artideck', socket: path.join(tmpDir, 'missing.sock') },
        {
          readStdin: async () =>
            JSON.stringify({
              protocol: 1,
              session: active.sessionId,
              wakeMessage: 'Comment while daemon is down',
            }),
          env: {},
        }
      );
      expect(unavailable.exitCode).toBe(1);
      expect(JSON.parse(unavailable.stdout ?? '')).toEqual({
        status: 'retry',
        reason: 'daemon_unavailable',
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces unsubscribe vs retry admission policies and E2EE fail-closed signing', async () => {
    const cases: Array<{
      name: string;
      fixture: Parameters<typeof createSessionFixture>[0];
      sessionIdOverride?: string;
      expected: { status: 'unsubscribe' | 'retry'; reason: string };
    }> = [
      {
        name: 'deleted',
        fixture: { deleted: true },
        expected: { status: 'unsubscribe', reason: 'session_deleted' },
      },
      {
        name: 'missing',
        fixture: {},
        sessionIdOverride: 'does-not-exist',
        expected: { status: 'unsubscribe', reason: 'session_not_found' },
      },
      {
        name: 'unowned',
        fixture: { meta: { machineId: 'other-machine' as MachineId } },
        expected: { status: 'unsubscribe', reason: 'session_not_owned' },
      },
      {
        name: 'stopped',
        fixture: { meta: { collaborationStopped: true } },
        expected: { status: 'unsubscribe', reason: 'session_stopped' },
      },
      {
        name: 'denied',
        fixture: { canEdit: 'no' },
        expected: { status: 'unsubscribe', reason: 'permission_denied' },
      },
      {
        name: 'revoked',
        fixture: { revoked: true },
        expected: { status: 'unsubscribe', reason: 'workspace_unavailable' },
      },
      {
        name: 'startup sync pending',
        fixture: { startupSyncPending: true },
        sessionIdOverride: 'not-loaded-yet',
        expected: { status: 'retry', reason: 'workspace_syncing' },
      },
      {
        name: 'access unconfirmed',
        fixture: { canEdit: 'unknown' },
        expected: { status: 'retry', reason: 'permission_unconfirmed' },
      },
    ];

    for (const testCase of cases) {
      const fixture = await createSessionFixture(testCase.fixture);
      expect(
        await deliverSessionInboxMessage(
          {
            source: 'ryugi',
            sessionId: testCase.sessionIdOverride ?? fixture.sessionId,
            message: `case:${testCase.name}`,
          },
          fixture.deps
        )
      ).toEqual(testCase.expected);
    }

    const signedIntent = 'A'.repeat(131);
    const encrypted = await createSessionFixture({ encrypted: true, signedIntent });
    const queued = await deliverSessionInboxMessage(
      { source: 'ryugi', sessionId: encrypted.sessionId, message: 'Signed Ryugi comment' },
      encrypted.deps
    );
    expect(queued.status).toBe('queued');
    expect((await encrypted.sessionDoc.getMessageQueue())[0]?.e2eeIntent).toBe(signedIntent);

    const unsigned = await createSessionFixture({ encrypted: true, signedIntent: undefined });
    expect(
      await deliverSessionInboxMessage(
        { source: 'ryugi', sessionId: unsigned.sessionId, message: 'Unsigned attempt' },
        unsigned.deps
      )
    ).toEqual({ status: 'retry', reason: 'encrypted_signing_unavailable' });
    expect(await unsigned.sessionDoc.getMessageQueue()).toHaveLength(0);
  });
});
