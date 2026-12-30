import {
  getSessionRoomId,
  toAskUserQuestionMeta,
  type BotQuestionDoc,
  type SessionMeta,
  type SessionId,
} from '@lody/shared';
import { useAtomValue } from 'jotai';
import { useState } from 'react';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { sessionMetaAtomFamily } from '@/atoms/doc-meta';
import { sendBotQuestionAction } from '@/lib/bot-question-client';
import { AskUserQuestionCard } from '@/components/sessions/ask-user-question-card';

export function BotQuestionCard({
  question,
  sessionId,
}: {
  question: BotQuestionDoc;
  sessionId: SessionId;
}) {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const meta = useAtomValue(sessionMetaAtomFamily(getSessionRoomId(sessionId))) as
    | SessionMeta
    | undefined;
  const [settled, setSettled] = useState<BotQuestionDoc | null>(
    question.status === 'open' ? null : question
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = settled ?? question;

  if (current.status === 'withdrawn') return null;

  const send = async (
    action:
      | {
          kind: 'answer';
          questionId: string;
          answers: Record<string, string | string[]>;
        }
      | { kind: 'skip'; questionId: string }
  ) => {
    if (pending) return;
    if (!runtime?.workspaceId || !meta?.machineId) {
      setError('Session machine is unavailable');
      return;
    }
    setPending(true);
    setError(null);
    const result = await sendBotQuestionAction({
      machineId: meta.machineId,
      workspaceId: runtime.workspaceId,
      sessionId,
      action,
    });
    setPending(false);
    if (!result.ok) {
      setError(result.error ?? 'Could not answer the question');
      return;
    }
    if (result.response.question) setSettled(result.response.question);
  };

  const mode =
    current.status === 'open'
      ? runtime?.workspaceId && meta?.machineId
        ? {
            kind: 'interactive' as const,
            isReady: !pending,
            isPendingSubmit: pending,
            isPendingCancel: false,
            disabled: pending,
            error,
            onSubmit: (answers: Record<string, string | string[]>) => {
              void send({ kind: 'answer', questionId: current.id, answers });
            },
            onCancel: () => {
              void send({ kind: 'skip', questionId: current.id });
            },
          }
        : { kind: 'readonly_pending' as const }
      : {
          kind: 'readonly' as const,
          answers: current.answers ?? {},
        };

  return <AskUserQuestionCard meta={toAskUserQuestionMeta(current)} mode={mode} />;
}
