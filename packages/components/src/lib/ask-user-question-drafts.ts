import type { AskUserQuestionPermissionMeta, SessionId } from '@lody/shared';
import type { AskUserQuestionDraft } from '@lody/views/ask-user-question-card';

export type StoredAskUserQuestionDraft = {
  sessionId: SessionId;
  requestId: string;
  meta: AskUserQuestionPermissionMeta;
  drafts: AskUserQuestionDraft[];
  pageIndex: number;
  engaged: boolean;
};

const MAX_STORED_DRAFTS = 64;
const storedDrafts = new Map<string, StoredAskUserQuestionDraft>();

const draftKey = (sessionId: SessionId, requestId: string): string => `${sessionId}:${requestId}`;

const cloneDrafts = (drafts: readonly AskUserQuestionDraft[]): AskUserQuestionDraft[] =>
  drafts.map((entry) => ({
    selectedLabels: [...entry.selectedLabels],
    customAnswer: entry.customAnswer,
    ...(entry.note !== undefined ? { note: entry.note } : {}),
  }));

export function getAskUserQuestionDraft(
  sessionId: SessionId,
  requestId: string
): StoredAskUserQuestionDraft | undefined {
  return storedDrafts.get(draftKey(sessionId, requestId));
}

export function setAskUserQuestionDraft(
  sessionId: SessionId,
  requestId: string,
  value: StoredAskUserQuestionDraft
): void {
  const key = draftKey(sessionId, requestId);
  if (storedDrafts.has(key)) {
    storedDrafts.delete(key);
  }
  storedDrafts.set(key, {
    ...value,
    sessionId,
    requestId,
    drafts: cloneDrafts(value.drafts),
  });
  while (storedDrafts.size > MAX_STORED_DRAFTS) {
    const oldest = storedDrafts.keys().next().value;
    if (oldest === undefined) break;
    storedDrafts.delete(oldest);
  }
}

export function markAskUserQuestionDraftEngaged(
  sessionId: SessionId,
  requestId: string,
  meta: AskUserQuestionPermissionMeta
): void {
  const key = draftKey(sessionId, requestId);
  const existing = storedDrafts.get(key);
  if (existing) {
    if (existing.engaged && existing.meta === meta) return;
    setAskUserQuestionDraft(sessionId, requestId, { ...existing, meta, engaged: true });
    return;
  }
  setAskUserQuestionDraft(sessionId, requestId, {
    sessionId,
    requestId,
    meta,
    drafts: meta.questions.map(() => ({ selectedLabels: [], customAnswer: '', note: '' })),
    pageIndex: 0,
    engaged: true,
  });
}

export function clearAskUserQuestionDraft(sessionId: SessionId, requestId: string): void {
  storedDrafts.delete(draftKey(sessionId, requestId));
}

export function clearAllAskUserQuestionDraftsForTest(): void {
  storedDrafts.clear();
}

export function hasRecoverableQuestionDraftText(
  meta: AskUserQuestionPermissionMeta,
  drafts: readonly AskUserQuestionDraft[]
): boolean {
  return meta.questions.some((question, index) => {
    const draft = drafts[index];
    if (!draft) return false;
    const hasCustom = !question.isSecret && draft.customAnswer.trim().length > 0;
    const hasNote =
      Boolean(question.note) && !question.note?.isSecret && (draft.note?.trim().length ?? 0) > 0;
    return hasCustom || hasNote;
  });
}

/**
 * Format non-secret free-text answers and notes for recovery into the message
 * composer when a question closes before the user submits or cancels.
 */
export function formatRecoveredQuestionDraftText(
  meta: AskUserQuestionPermissionMeta,
  drafts: readonly AskUserQuestionDraft[]
): string {
  const entries: Array<{ label: string; parts: string[] }> = [];
  for (const [index, question] of meta.questions.entries()) {
    const draft = drafts[index];
    if (!draft) continue;
    const parts: string[] = [];
    if (!question.isSecret) {
      const custom = draft.customAnswer.trim();
      if (custom) parts.push(custom);
    }
    if (question.note && !question.note.isSecret) {
      const note = draft.note?.trim();
      if (note) parts.push(note);
    }
    if (parts.length === 0) continue;
    entries.push({
      label: question.header.trim() || question.question.trim(),
      parts,
    });
  }
  if (entries.length === 0) return '';
  if (entries.length === 1) return entries[0]!.parts.join('\n\n');
  return entries.map((entry) => `${entry.label}: ${entry.parts.join('\n')}`).join('\n\n');
}
