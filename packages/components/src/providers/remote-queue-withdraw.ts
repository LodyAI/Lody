import { isHumanOrLegacyMessageAuthor, type MachineId, type SessionId } from '@lody/shared';
import { SessionWithdrawInputResponseSchema } from '@lody/shared/local-machine-rpc';
import type { SessionDocStore } from '../atoms/runtime';
import type { WorkspaceMachineRpcFacadeDeps } from './workspace-machine-rpc-facade';
import type { WorkspaceWriter } from './workspace-writer';

type Withdrawal = Pick<
  WorkspaceMachineRpcFacadeDeps,
  'workspaceId' | 'getMachineProtocolCapabilities'
> & {
  machineId: MachineId;
  sessionId: SessionId;
  queueItemId: string;
  userId: string | null | undefined;
  store: Pick<SessionDocStore, 'getState' | 'waitUntilSynced'>;
  writer: Pick<WorkspaceWriter, 'removeSessionMessage'>;
  requestEncryptedFeature: WorkspaceMachineRpcFacadeDeps['requestEncryptedFeature'];
};

export async function withdrawRemoteQueueItem(input: Withdrawal) {
  const { machineId, sessionId, workspaceId, queueItemId, store, userId, requestEncryptedFeature } =
    input;
  const current = () => store.getState().mq?.find((item) => item.$cid === queueItemId);
  const row = current();
  if (!row) throw new Error('Queued message is no longer available.');
  // Paused drafts cannot auto-promote. Preserve local cleanup for those and
  // the existing Agent/external queue controls.
  if (row.paused || !isHumanOrLegacyMessageAuthor(row.author)) {
    return input.writer.removeSessionMessage(sessionId, queueItemId);
  }
  const userTurnId = row.userTurnId;
  const caps = await input.getMachineProtocolCapabilities(machineId);
  if (
    !requestEncryptedFeature ||
    !userId ||
    !userTurnId ||
    (caps?.sessionInputWithdraw ?? 0) < 2 ||
    !caps?.e2eeRemoteControl
  ) {
    throw new Error('This machine cannot confirm queue removal. Check its connection and version.');
  }
  // Let the insert reach the stream first. Sync alone does not tell us
  // whether the machine promoted the draft before seeing our request.
  const signal = AbortSignal.timeout(5_000);
  await store.waitUntilSynced(signal);
  signal.throwIfAborted();
  const response = await requestEncryptedFeature({
    machineId,
    workspaceId,
    method: 'session/withdraw-input',
    params: { sessionId, userId, userTurnId, queueItemId },
    timeoutMs: 10_000,
  });
  if (!response.ok) throw new Error(response.error);
  const receipt = SessionWithdrawInputResponseSchema.parse(response.result);
  if (receipt.sessionId !== sessionId || receipt.userTurnId !== userTurnId) {
    throw new Error('Queue removal response did not match this message.');
  }
  if (receipt.outcome === 'already_started') throw new Error('This message has already started.');
  if (receipt.outcome !== 'withdrawn')
    throw new Error('The machine could not confirm queue removal.');
  // The machine's deletion may already have arrived over the subscription.
  if (current()?.userTurnId === userTurnId) {
    await input.writer.removeSessionMessage(sessionId, queueItemId);
  }
}
