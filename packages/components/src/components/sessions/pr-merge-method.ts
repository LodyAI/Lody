import { useSyncExternalStore } from 'react';
import type { TFunction } from 'i18next';
import type { GitHostKind, GitHubMergeMethod } from '@lody/shared';
import type { PrAutoMergeOutcome } from '@/hooks/use-github-pr-details';
import { getGitHostPresentation } from '@/lib/git-host-presentation';
import { toast } from '@/lib/toast';

const MERGE_METHOD_STORAGE_KEY = 'lody:pr-tab:last-merge-method';

let currentMethod: GitHubMergeMethod | undefined;
const listeners = new Set<() => void>();

function readStoredMergeMethod(): GitHubMergeMethod {
  if (typeof window === 'undefined') return 'merge';
  try {
    const raw = window.localStorage.getItem(MERGE_METHOD_STORAGE_KEY);
    if (raw === 'merge' || raw === 'squash' || raw === 'rebase') return raw;
  } catch {
    // Storage is an optional preference; merge still works with the default.
  }
  return 'merge';
}

function getSnapshot(): GitHubMergeMethod {
  currentMethod ??= readStoredMergeMethod();
  return currentMethod;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setPreferredPrMergeMethod(method: GitHubMergeMethod): void {
  if (currentMethod === method) return;
  currentMethod = method;
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(MERGE_METHOD_STORAGE_KEY, method);
    }
  } catch {
    // Keep the in-memory preference when storage is unavailable.
  }
  for (const listener of listeners) listener();
}

/** One merge-method preference shared by the Info Bar and PR side panel. */
export function usePreferredPrMergeMethod(): GitHubMergeMethod {
  return useSyncExternalStore(subscribe, getSnapshot, () => 'merge');
}

export function notifyPrAutoMergeOutcome(
  result: PrAutoMergeOutcome | false,
  mergeQueueEnabled: boolean,
  t: TFunction
): void {
  if (result === 'enqueued') {
    toast.success(t('sessions.prTab.mergeEnqueued', 'Added to the merge queue'));
    return;
  }
  if (result === 'auto-merge-enabled') {
    toast.success(
      mergeQueueEnabled
        ? t('sessions.prTab.autoMergeEnabledToast', 'Will merge when ready')
        : t('sessions.prTab.standardAutoMergeEnabledToast', 'Auto-merge enabled')
    );
  }
}

export function notifyPrMergeError(
  provider: GitHostKind,
  prNumber: number | null | undefined,
  err: unknown,
  t: TFunction
): void {
  const message = err instanceof Error ? err.message : String(err);
  const presentation = getGitHostPresentation(provider);
  toast.error(
    prNumber
      ? provider === 'gitlab'
        ? t('sessions.prMergeStatus.failedNumberGitLab', 'Failed to merge {{ref}}', {
            ref: presentation.formatShortRef(prNumber),
          })
        : t('sessions.prMergeStatus.failedNumber', 'Failed to merge PR #{{number}}', {
            number: prNumber,
          })
      : t('sessions.prTab.mergeError', 'Failed to merge'),
    { description: message }
  );
}
