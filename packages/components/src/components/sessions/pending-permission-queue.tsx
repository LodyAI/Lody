import { useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import {
  parseAskUserQuestionPermissionMeta,
  type AskUserQuestionPermissionMeta,
  type MessageContent,
  type SessionDoc,
  type SessionHistory,
  type SessionStatus,
} from '@lody/shared';
import type { PermissionRequest } from '@/lib/permission-request-presentation';

/**
 * Write-free pending-request extraction and queue navigation shared by the
 * interactive composer surface (`FloatingPermissionRequest`) and read-only
 * viewers (`SessionHistoryReader`).
 *
 * Invariant: this module never imports `usePermissionResponse`, `runtime.writer`,
 * `PermissionPrompt`, or machine RPCs, preserving `specs/session-access.md`
 * isolation for read-only sessions.
 */

type ToolCallContent = Extract<MessageContent, { type: 'tool_call' }>;
export type PendingPermissionHistorySource =
  | readonly SessionHistory[]
  | SessionDoc['history']
  | undefined;

export interface PendingPermission {
  interactionId?: string;
  /** Opaque server-issued MAC token for canonical `interaction/respond`. */
  bindingToken?: string;
  /** The turn the request lives on, so responding addresses it directly. */
  turnId: string;
  toolCall: ToolCallContent;
  permission: PermissionRequest;
  /** Parsed once during extraction; non-null identifies an `ask_question` prompt. */
  askQuestionMeta: AskUserQuestionPermissionMeta | null;
}

export interface PendingAskUserQuestion extends PendingPermission {
  askQuestionMeta: AskUserQuestionPermissionMeta;
}

export interface RequestPosition {
  /** Zero-based. */
  index: number;
  total: number;
  onPrevious: () => void;
  onNext: () => void;
}

export function isSessionActiveForPendingRequests(
  sessionStatus: SessionStatus | null | undefined
): boolean {
  return sessionStatus?.type === 'requestPermission' || sessionStatus?.type === 'running';
}

/**
 * Fresh live presence owns active status; durable `awaitingUserSince` only
 * applies when presence is absent (for example while the owning machine sleeps
 * mid-question).
 */
export function isSessionAwaitingPendingQuestions(
  liveSessionStatus: SessionStatus | null | undefined,
  awaitingUserSince: number | undefined
): boolean {
  if (liveSessionStatus != null) {
    return isSessionActiveForPendingRequests(liveSessionStatus);
  }
  return (
    typeof awaitingUserSince === 'number' &&
    Number.isFinite(awaitingUserSince) &&
    awaitingUserSince > 0
  );
}

export function findPendingPermissions(
  history: PendingPermissionHistorySource
): PendingPermission[] {
  if (!history?.length) return [];

  const results: PendingPermission[] = [];
  for (let i = 0; i < history.length; i++) {
    const entry = history[i] as SessionHistory | undefined;
    if (!entry) continue;
    const items = (entry.items ?? []) as unknown as MessageContent[];
    for (let j = 0; j < items.length; j++) {
      const item = items[j];
      if (item?.type !== 'tool_call') continue;
      const tc = item as ToolCallContent;
      const permission = tc.permissionRequest;
      if (!permission || permission.outcome !== undefined) continue;
      results.push({
        turnId: entry.id,
        toolCall: tc,
        permission,
        askQuestionMeta: parseAskUserQuestionPermissionMeta(permission._meta),
      });
    }
  }
  return results;
}

export function findPendingAskUserQuestions(
  history: PendingPermissionHistorySource
): PendingAskUserQuestion[] {
  return findPendingPermissions(history).filter(
    (entry): entry is PendingAskUserQuestion => entry.askQuestionMeta !== null
  );
}

export function findPendingAsyncAskUserQuestions(
  history: PendingPermissionHistorySource
): PendingAskUserQuestion[] {
  return findPendingAskUserQuestions(history).filter(
    (entry) => entry.askQuestionMeta.delivery === 'async'
  );
}

export function hasPendingAskUserQuestion(
  sessionStatus: SessionStatus | undefined,
  sessionHistory: PendingPermissionHistorySource
): boolean {
  if (isSessionActiveForPendingRequests(sessionStatus)) {
    return findPendingAskUserQuestions(sessionHistory).length > 0;
  }
  return (
    sessionStatus?.type === 'idle' && findPendingAsyncAskUserQuestions(sessionHistory).length > 0
  );
}

export function hasPendingPermissionRequest(
  sessionStatus: SessionStatus | undefined,
  sessionHistory: PendingPermissionHistorySource
): boolean {
  if (isSessionActiveForPendingRequests(sessionStatus)) {
    return findPendingPermissions(sessionHistory).length > 0;
  }
  return (
    sessionStatus?.type === 'idle' && findPendingAsyncAskUserQuestions(sessionHistory).length > 0
  );
}

/**
 * Tracks the active item in a dynamic pending queue: keeps the user's explicit
 * selection while present, and once it resolves, advances to the item that took
 * its slot rather than snapping back to index 0.
 */
export function usePendingRequestQueue<T>(
  items: readonly T[],
  getRequestId: (item: T) => string
): { current: T | undefined; position: RequestPosition | undefined } {
  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null);
  const lastIndexRef = useRef(0);

  const selectedIndex = items.findIndex((item) => getRequestId(item) === selectedRequestId);
  const index =
    selectedIndex !== -1
      ? selectedIndex
      : Math.min(lastIndexRef.current, Math.max(0, items.length - 1));
  lastIndexRef.current = index;
  const current = items[index];

  const position: RequestPosition | undefined =
    items.length > 1
      ? {
          index,
          total: items.length,
          onPrevious: () =>
            setSelectedRequestId(getRequestId(items[(index - 1 + items.length) % items.length]!)),
          onNext: () => setSelectedRequestId(getRequestId(items[(index + 1) % items.length]!)),
        }
      : undefined;

  return { current, position };
}

const styles = stylex.create({
  queueStrip: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: '2px',
    marginBottom: space[1],
    fontSize: text.footnoteSize,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  positionLabel: { paddingInline: '2px' },
});

export function RequestPositionControl({ position }: { position: RequestPosition }) {
  const { t } = useTranslation();
  return (
    <>
      <Button
        variant="ghost"
        size="small"
        icon
        aria-label={t('sessions.permission.previous', 'Previous request')}
        onClick={position.onPrevious}
      >
        <ChevronLeft aria-hidden="true" />
      </Button>
      <span {...stylex.props(styles.positionLabel)}>
        {t('sessions.permission.position', '{{index}}/{{total}}', {
          index: position.index + 1,
          total: position.total,
        })}
      </span>
      <Button
        variant="ghost"
        size="small"
        icon
        aria-label={t('sessions.permission.next', 'Next request')}
        onClick={position.onNext}
      >
        <ChevronRight aria-hidden="true" />
      </Button>
    </>
  );
}

export function RequestQueueStrip({ position }: { position: RequestPosition | undefined }) {
  if (!position) return null;
  return (
    <div {...stylex.props(styles.queueStrip)}>
      <RequestPositionControl position={position} />
    </div>
  );
}
