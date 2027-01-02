import { prepareInteractivePrompt } from './composer-before-send';
import type { LodyClient } from '@lody/plugin-sdk/client';
import type { SessionRef } from '@lody/plugin-sdk';
import {
  buildPluginInitialHistoryEntry,
  composePluginInitialPrompts,
  pluginCreateTurnId,
  type SessionId,
} from '@lody/shared';
import type { WorkspaceRuntime } from '../atoms/runtime';
import type { PluginSessionCreateReceipt } from '@lody/shared/plugins/machine-rpc';
import { acceptSessionUserTurn } from '../lib/session-send-admission';

type Create = LodyClient['sessions']['create'];
export type ReserveClientSession = (
  target: Parameters<Create>[0],
  input: Parameters<Create>[1],
  signal: AbortSignal
) => Promise<PluginSessionCreateReceipt>;
const pendingInitialTurns = new WeakMap<WorkspaceRuntime, Map<string, Promise<void>>>();
export function bindClientSessionCreate(
  runtime: WorkspaceRuntime | null | undefined,
  userId: string | undefined,
  workspaceId: string,
  machineId: string,
  signal: AbortSignal,
  reserve?: ReserveClientSession,
  check = () => signal.throwIfAborted()
): Create {
  return async (target, input) => {
    check();
    if (
      !userId ||
      !runtime ||
      runtime.workspaceId !== workspaceId ||
      target.workspaceId !== workspaceId ||
      target.machineId !== machineId ||
      !reserve
    )
      throw Error('Plugin session create forbidden');
    const r = await reserve(target, input, signal);
    check();
    if (r.userId !== userId) throw Error('Plugin session receipt owner mismatch');
    const sessionId = r.sessionId as SessionId;
    if (!r.archived) {
      const pending = pendingInitialTurns.get(runtime) ?? new Map<string, Promise<void>>();
      pendingInitialTurns.set(runtime, pending);
      const key = JSON.stringify([userId, sessionId]);
      const existing = pending.get(key);
      if (existing) await existing;
      else {
        const write = (async () => {
          const turnId = pluginCreateTurnId(sessionId);
          const found = await runtime.sendResources.withSessionStore(sessionId, async (store) =>
            store.sessionData.history.readTurn(turnId)
          );
          check();
          if (found.state === 'ready') return;
          if (found.state !== 'missing') throw Error('Initial turn unavailable');
          const prompts = composePluginInitialPrompts(input, r);
          const prepared = await prepareInteractivePrompt(workspaceId, prompts.execution, signal);
          check();
          if (!prepared?.text) throw Error('Session create cancelled');
          const entry = buildPluginInitialHistoryEntry({
            userId,
            receipt: r,
            authored: prepared.changed ? prepared.text : prompts.authored,
            execution: prepared.text,
          });
          if (!entry) throw Error('Invalid first turn');
          await acceptSessionUserTurn(runtime, sessionId, entry, { kind: 'dispatch' });
        })();
        pending.set(key, write);
        try {
          await write;
        } finally {
          pending.delete(key);
        }
      }
    }
    return {
      workspaceId,
      machineId,
      sessionId: String(sessionId),
      ...('projectId' in target ? { projectId: target.projectId } : {}),
    } as SessionRef;
  };
}
