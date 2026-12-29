import type { TFunction } from 'i18next';
import {
  machineSupportsSessionTitleRegeneration,
  type MachineId,
  type MachineViewMeta,
  type SessionGenerateTitleErrorCode,
  type SessionId,
} from '@lody/shared';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import type { MachineOnlineStatus } from '@/atoms/presence';

export const MAX_SESSION_TITLE_LENGTH = 200;

export function normalizeSessionTitle(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, MAX_SESSION_TITLE_LENGTH);
}

export function formatGenerateTitleError(
  code: SessionGenerateTitleErrorCode,
  t: TFunction
): string {
  switch (code) {
    case 'UNSUPPORTED':
      return t(
        'sidebar.renameChat.aiUnavailableUpdate',
        'Update Lody on this machine to generate titles.'
      );
    case 'SESSION_ARCHIVED':
    case 'SESSION_NOT_FOUND':
    case 'MACHINE_ACCESS_DENIED':
    case 'PROVIDER_UNAVAILABLE':
      return t(
        'sidebar.renameChat.aiUnavailable',
        'AI title generation is unavailable for this chat.'
      );
    case 'EMPTY_HISTORY':
    case 'TIMEOUT':
    case 'CANCELLED':
    case 'GENERATION_FAILED':
    case 'INTERNAL_ERROR':
      return t('sidebar.renameChat.aiGenerateFailed', 'Could not generate a title for this chat.');
  }
}

export function formatAiTitleCatchError(error: unknown, t: TFunction): string {
  const message = error instanceof Error ? error.message.trim() : '';
  return (
    message || t('sidebar.renameChat.aiGenerateFailed', 'Could not generate a title for this chat.')
  );
}

export type SessionAiTitleAction =
  | {
      status: 'available';
      onGenerate: (sessionId: SessionId) => Promise<string>;
    }
  | {
      status: 'unavailable';
      reason: string;
    };

export function resolveSessionAiTitleAction({
  runtime,
  machineId,
  machineMeta,
  machineOnlineStatus,
  fallbackUserId,
  isArchived = false,
  t,
}: {
  runtime: Pick<WorkspaceRuntime, 'accountId' | 'requestSessionGenerateTitle'> | null | undefined;
  machineId: MachineId | undefined;
  machineMeta: Pick<MachineViewMeta, 'protocolCapabilities'> | null | undefined;
  machineOnlineStatus: MachineOnlineStatus;
  fallbackUserId: string | undefined;
  isArchived?: boolean;
  t: TFunction;
}): SessionAiTitleAction | undefined {
  if (!runtime) return undefined;
  const requestedByUserId = runtime.accountId ?? fallbackUserId;
  if (!machineId || !requestedByUserId || isArchived) {
    return {
      status: 'unavailable',
      reason: t(
        'sidebar.renameChat.aiUnavailable',
        'AI title generation is unavailable for this chat.'
      ),
    };
  }
  if (machineOnlineStatus === 'offline') {
    return {
      status: 'unavailable',
      reason: t('sidebar.renameChat.aiUnavailableOffline', 'Machine is offline.'),
    };
  }
  if (machineMeta && !machineSupportsSessionTitleRegeneration(machineMeta)) {
    return {
      status: 'unavailable',
      reason: t(
        'sidebar.renameChat.aiUnavailableUpdate',
        'Update Lody on this machine to generate titles.'
      ),
    };
  }
  return {
    status: 'available',
    onGenerate: async (sessionId) => {
      const response = await runtime.requestSessionGenerateTitle(machineId, {
        sessionId,
        requestedByUserId,
      });
      if (!response) {
        throw new Error(
          t('sidebar.renameChat.aiGenerateFailed', 'Could not generate a title for this chat.')
        );
      }
      if (!response.success) {
        throw new Error(formatGenerateTitleError(response.error.code, t));
      }
      const nextTitle = normalizeSessionTitle(response.title);
      if (!nextTitle) {
        throw new Error(
          t('sidebar.renameChat.aiGenerateFailed', 'Could not generate a title for this chat.')
        );
      }
      return nextTitle;
    },
  };
}
