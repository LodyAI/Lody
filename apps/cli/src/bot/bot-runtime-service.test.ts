import { describe, expect, it } from 'vitest';
import {
  getSessionRoomId,
  SessionStatusFactory,
  type MachineId,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import type { Logger } from '@/utils/logger';
import { BotRuntimeService } from './bot-runtime-service';

function createNoopLogger(): Logger {
  const noop = () => {};
  const logger: Logger = {
    debug: noop,
    trace: noop,
    info: noop,
    warn: noop,
    error: noop,
    success: noop,
    setLevel: noop,
    setDebug: noop,
    child: () => logger,
    close: async () => {},
  };
  return logger;
}

describe('BotRuntimeService.resolveTurnPromptHeaders', () => {
  it('skips reply-context and project-facts-delta prompt headers for background trigger context sessions', async () => {
    const workspaceId = 'workspace-1' as WorkspaceId;
    const machineId = 'machine-1' as MachineId;
    const triggerCtxId = 'trigger-ctx-headers' as SessionId;
    const meta: SessionMeta = {
      id: triggerCtxId,
      machineId,
      userId: 'user-owner',
      bot: { version: 1, contextKind: 'trigger', contextKey: 'trigger:trg_1' },
      status: SessionStatusFactory.idle(),
      isArchived: false,
    } as SessionMeta;

    let cursorStoreAccessed = false;
    const workspaceDocument = {
      repo: {
        getDocMeta: async (room: string) =>
          room === getSessionRoomId(triggerCtxId) ? { meta } : undefined,
      },
    } as unknown as LoroDocumentManager;

    const runtime = new BotRuntimeService({
      machineId,
      workspaceId,
      workspaceDocument,
      operationCoordinator: {
        getBotCursorStore: () => {
          cursorStoreAccessed = true;
          return undefined;
        },
      } as never,
      logger: createNoopLogger(),
      hasLocalActiveTurn: () => false,
      enqueueSessionCheck: () => {},
    });

    const headers = await runtime.resolveTurnPromptHeaders({
      workspaceId,
      sessionId: triggerCtxId,
      userTurnId: 'trigger-turn-1',
    });
    expect(headers).toEqual({});
    expect(cursorStoreAccessed).toBe(false);
  });
});
