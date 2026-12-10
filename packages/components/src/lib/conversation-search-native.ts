import type {
  ConversationSearchResult,
  ConversationSearchStatus,
} from '@lody/shared/native-workspace-meta-ipc';
import { getIpcServices } from './electron-ipc-client';

export type {
  ConversationSearchGroup,
  ConversationSearchHit,
  ConversationSearchResult,
  ConversationSearchSnippet,
  ConversationSearchSource,
  ConversationSearchStatus,
} from '@lody/shared/native-workspace-meta-ipc';

/**
 * Conversation content search is available only in desktop windows backed by
 * the native engine (specs/conversation-search.md). Web and mobile webview
 * never expose the native engine IPC bridge.
 */
export function isConversationSearchAvailable(): boolean {
  if (typeof window === 'undefined' || window.ipc?.nativeWorkspaceMeta !== true) {
    return false;
  }
  const api = getIpcServices()?.nativeWorkspaceMeta;
  return Boolean(api && typeof api.searchConversations === 'function');
}

export async function checkWorkspaceConversationSearchAvailable(
  workspaceId: string
): Promise<boolean> {
  if (!isConversationSearchAvailable()) return false;
  const api = getIpcServices()?.nativeWorkspaceMeta;
  if (!api) return false;
  if (typeof api.available !== 'function') return true;
  return api.available({ workspaceId }).catch(() => false);
}

export interface SearchWorkspaceConversationsInput {
  readonly workspaceId: string;
  readonly query: string;
  readonly queryId?: string;
  readonly order?: 'recent' | 'relevant';
  readonly typing?: boolean;
  readonly limit?: number;
  readonly cursor?: string;
  readonly snippetsPerSession?: number;
}

export async function searchWorkspaceConversations(
  input: SearchWorkspaceConversationsInput
): Promise<ConversationSearchResult | null> {
  if (!isConversationSearchAvailable()) return null;
  const api = getIpcServices()?.nativeWorkspaceMeta;
  if (!api) return null;
  return api.searchConversations(input);
}

export async function cancelWorkspaceConversationSearch(
  workspaceId: string,
  queryId: string
): Promise<void> {
  if (!isConversationSearchAvailable()) return;
  const api = getIpcServices()?.nativeWorkspaceMeta;
  if (!api) return;
  await api.cancelConversationSearch({ workspaceId, queryId }).catch(() => {});
}

export async function getWorkspaceConversationSearchStatus(
  workspaceId: string
): Promise<ConversationSearchStatus | null> {
  if (!isConversationSearchAvailable()) return null;
  const api = getIpcServices()?.nativeWorkspaceMeta;
  if (!api) return null;
  return api.conversationSearchStatus({ workspaceId });
}

export async function getConversationSearchEnabled(): Promise<boolean> {
  if (!isConversationSearchAvailable()) return false;
  const api = getIpcServices()?.nativeWorkspaceMeta;
  if (!api) return false;
  const result = await api.getConversationSearchEnabled();
  return result.enabled;
}

export async function setConversationSearchEnabled(enabled: boolean): Promise<boolean> {
  if (!isConversationSearchAvailable()) return false;
  const api = getIpcServices()?.nativeWorkspaceMeta;
  if (!api) return false;
  const result = await api.setConversationSearchEnabled({ enabled });
  return result.enabled;
}
