import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { dialog } from '@lody/ui/dialog/dialog.tokens.stylex';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { useModalContainer, type PopupContainer } from '@lody/ui/popup-container';
import { Check, Search, Unlink } from 'lucide-react';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import {
  filterValidParentConversationCandidates,
  getSessionLaunchConfigLegacyFields,
  resolveProjectGitHubRepo,
  resolveSessionLogicalParentId,
  resolveSessionRootConversationId,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { Dialog } from '@/ui/dialog';
import { allActiveSessionsAtom } from '@/atoms/doc-meta';
import { getAgentMetaByIdAtomFamily } from '@/atoms/agents';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { AgentIcon } from '@/components/icons/agent-icon';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useVisibleSessionMetas } from '@/hooks/use-visible-session-metas';
import { toast } from '@/lib/toast';
import { themeColors } from '../../style/theme-colors.stylex';
import {
  themeFontSize,
  themeFontWeight,
  themeLineHeight,
  themeRadius,
  themeSpace,
} from '../../style/theme-scale.stylex';

const styles = stylex.create({
  titleTypography: {
    [dialog.titleSize]: 'var(--text-base)',
    [dialog.titleLeading]: 'var(--text-base--line-height)',
  },
  content: { overflow: 'hidden', maxWidth: '28rem' },
  header: {
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderColor: 'color-mix(in oklab, hsl(var(--border) / 1) 70%, transparent)',
    paddingLeft: { default: themeSpace[4], '@media (min-width: 40rem)': themeSpace[5] },
    paddingRight: themeSpace[12],
    paddingBlock: themeSpace[4],
    textAlign: 'left',
  },
  description: {
    lineHeight: 'calc(var(--spacing) * 5)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  body: {
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[3],
    paddingInline: { default: themeSpace[4], '@media (min-width: 40rem)': themeSpace[5] },
    paddingBlock: themeSpace[4],
  },
  searchWrap: {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
  },
  searchIcon: {
    position: 'absolute',
    left: themeSpace[2.5],
    width: themeSpace[3.5],
    height: themeSpace[3.5],
    color: themeColors.mutedForeground,
    pointerEvents: 'none',
  },
  searchInput: {
    width: '100%',
    paddingLeft: themeSpace[8],
  },
  list: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    maxHeight: '18rem',
    overflowY: 'auto',
    marginInline: `calc(${themeSpace[1]} * -1)`,
    paddingInline: themeSpace[1],
  },
  row: {
    display: 'flex',
    width: '100%',
    minWidth: 0,
    alignItems: 'center',
    gap: themeSpace[2],
    borderRadius: themeRadius.md,
    borderWidth: 0,
    paddingInline: themeSpace[2.5],
    paddingBlock: themeSpace[2],
    textAlign: 'left',
    backgroundColor: {
      default: 'transparent',
      ':hover': themeColors.hover,
      ':disabled': 'transparent',
    },
    color: themeColors.foreground,
    cursor: { default: 'pointer', ':disabled': 'not-allowed' },
    opacity: { default: 1, ':disabled': 0.5 },
    transitionProperty: 'background-color, color',
    transitionDuration: '120ms',
  },
  rowSelected: {
    backgroundColor: 'hsl(var(--foreground) / 0.08)',
  },
  detachRow: {
    color: themeColors.mutedForeground,
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: 'color-mix(in oklab, hsl(var(--border) / 1) 60%, transparent)',
    borderRadius: 0,
    paddingBottom: themeSpace[2.5],
    marginBottom: themeSpace[1],
  },
  rowText: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    flex: '1 1 0%',
    gap: '1px',
  },
  rowTitle: {
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
    fontWeight: themeFontWeight.normal,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  rowTitleSelected: {
    fontWeight: themeFontWeight.medium,
  },
  rowMeta: {
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: themeColors.mutedForeground,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  glyph: {
    width: themeSpace[4],
    height: themeSpace[4],
    flexShrink: 0,
    color: themeColors.mutedForeground,
  },
  check: {
    width: themeSpace[3.5],
    height: themeSpace[3.5],
    flexShrink: 0,
    color: themeColors.primary,
  },
  empty: {
    paddingBlock: themeSpace[6],
    textAlign: 'center',
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: themeColors.mutedForeground,
  },
  error: {
    margin: 0,
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: themeColors.destructive,
  },
  footer: {
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderColor: 'color-mix(in oklab, hsl(var(--border) / 1) 70%, transparent)',
    backgroundColor: 'color-mix(in oklab, hsl(var(--muted) / 1) 30%, transparent)',
    paddingInline: { default: themeSpace[4], '@media (min-width: 40rem)': themeSpace[5] },
    paddingBlock: themeSpace[3],
  },
});

export type ParentConversationPickerTarget = {
  sessionId: SessionId;
  sessionTitle: string;
  onSelectParent?: (sessionId: SessionId, parentConversationId: SessionId | null) => Promise<void>;
  /**
   * Captures the triggering surface's `useModalContainer()` (e.g. a mobile Vaul
   * drawer container) so the workspace-singleton host portals inside Vaul's
   * pointer-events and focus scope instead of `document.body`.
   */
  portalContainer?: PopupContainer;
};

export type ParentConversationPickerViewTarget = {
  sessionId: SessionId;
  sessionTitle: string;
  currentParentId: SessionId | null;
};

export type ParentConversationPickerDialogProps = {
  target: ParentConversationPickerTarget | null;
  onClose: () => void;
  onSelectParent?: (sessionId: SessionId, parentConversationId: SessionId | null) => Promise<void>;
};

export type ParentConversationPickerDialogViewProps = {
  target: ParentConversationPickerViewTarget;
  candidates: readonly SessionMeta[];
  onClose: () => void;
  onSelectParent: (sessionId: SessionId, parentConversationId: SessionId | null) => Promise<void>;
  portalContainer?: PopupContainer;
};

const parentConversationPickerTargetAtom = atom<ParentConversationPickerTarget | null>(null);

/**
 * Imperative trigger for the workspace-singleton parent conversation picker host
 * (`ParentConversationPickerHost`). Adds zero Jotai subscriptions to calling rows
 * or menus, and captures `useModalContainer()` so mobile Vaul drawers keep the
 * dialog interactive inside their focus/pointer scope.
 */
export function useOpenParentConversationPicker() {
  const setTarget = useSetAtom(parentConversationPickerTargetAtom);
  const modalContainer = useModalContainer();
  return useCallback(
    (target: ParentConversationPickerTarget) => {
      setTarget({
        ...target,
        portalContainer: target.portalContainer ?? modalContainer,
      });
    },
    [modalContainer, setTarget]
  );
}

/** Runs an inline menu detach action with single-owner error toast and no unhandled rejection. */
export function detachSessionParentWithToast(
  detach: (() => void | Promise<void>) | undefined
): void {
  if (!detach) return;
  void Promise.resolve(detach()).catch((error: unknown) => {
    toast.error(error instanceof Error && error.message ? error.message : String(error));
  });
}

function candidateActivityMs(session: SessionMeta): number {
  if (typeof session.lastMessageAt === 'number' && Number.isFinite(session.lastMessageAt)) {
    return session.lastMessageAt;
  }
  const created = Date.parse(session.createdAt ?? '');
  return Number.isFinite(created) ? created : 0;
}

function candidateContextLabel(session: SessionMeta): string | null {
  const repo = resolveProjectGitHubRepo(session.project) ?? session.repoFullName?.trim() ?? '';
  const branch = session.branchName?.trim() ?? '';
  const parts = [repo, branch].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : null;
}

function CandidateRow({
  session,
  isCurrent,
  disabled,
  defaultTitle,
  onSelect,
}: {
  session: SessionMeta;
  isCurrent: boolean;
  disabled: boolean;
  defaultTitle: string;
  onSelect: () => void;
}) {
  const agentConfig = useAtomValue(getAgentMetaByIdAtomFamily(session.agentConfigId));
  const title = session.title?.trim() || defaultTitle;
  const context = candidateContextLabel(session);
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={isCurrent}
      data-parent-candidate-id={session.id}
      onClick={onSelect}
      {...stylex.props(styles.row, isCurrent && styles.rowSelected)}
    >
      <AgentIcon
        cliType={session.cliType}
        agentType={session.agentType}
        env={agentConfig?.env ?? getSessionLaunchConfigLegacyFields(session)?.env}
        {...stylex.props(styles.glyph)}
      />
      <span {...stylex.props(styles.rowText)}>
        <span {...stylex.props(styles.rowTitle, isCurrent && styles.rowTitleSelected)}>
          {title}
        </span>
        {context ? <span {...stylex.props(styles.rowMeta)}>{context}</span> : null}
      </span>
      {isCurrent ? <Check aria-hidden="true" {...stylex.props(styles.check)} /> : null}
    </button>
  );
}

export function ParentConversationPickerDialogView({
  target,
  candidates,
  onClose,
  onSelectParent,
  portalContainer,
}: ParentConversationPickerDialogViewProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const defaultTitle = t('sessions.untitled', 'Untitled session');

  useEffect(() => {
    setQuery('');
    setSaving(false);
    setError(null);
  }, [target.sessionId]);

  const filteredCandidates = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    const list = normalized
      ? candidates.filter((candidate) => {
          const title = (candidate.title ?? '').toLowerCase();
          const context = (candidateContextLabel(candidate) ?? '').toLowerCase();
          return (
            title.includes(normalized) ||
            context.includes(normalized) ||
            candidate.id.toLowerCase().includes(normalized)
          );
        })
      : [...candidates];
    list.sort((left, right) => {
      const leftCurrent = left.id === target.currentParentId ? 1 : 0;
      const rightCurrent = right.id === target.currentParentId ? 1 : 0;
      if (leftCurrent !== rightCurrent) return rightCurrent - leftCurrent;
      return candidateActivityMs(right) - candidateActivityMs(left);
    });
    return list;
  }, [candidates, query, target.currentParentId]);

  const handleChoose = async (nextParentId: SessionId | null) => {
    if (saving) return;
    if (nextParentId === target.currentParentId) {
      onClose();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSelectParent(target.sessionId, nextParentId);
      onClose();
    } catch (err) {
      const message =
        err instanceof Error && err.message
          ? err.message
          : t('sessions.parentPicker.saveFailed', 'Could not update parent conversation.');
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

  const hasCurrentParent = target.currentParentId !== null;
  const dialogTitle = hasCurrentParent
    ? t('sessions.parentPicker.changeTitle', 'Change parent conversation')
    : t('sessions.parentPicker.setTitle', 'Set parent conversation');

  const resolvedElement =
    portalContainer instanceof HTMLElement
      ? portalContainer
      : portalContainer && 'current' in portalContainer
        ? portalContainer.current
        : null;
  const resolvedPortalContainer: PopupContainer =
    resolvedElement && resolvedElement.isConnected ? resolvedElement : undefined;

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <Dialog.Content
        container={resolvedPortalContainer}
        xstyle={[styles.content, styles.titleTypography]}
      >
        <Dialog.Header xstyle={styles.header}>
          <Dialog.Title>{dialogTitle}</Dialog.Title>
          <Dialog.Description xstyle={styles.description}>
            {target.sessionTitle || defaultTitle}
          </Dialog.Description>
        </Dialog.Header>

        <div {...stylex.props(styles.body)}>
          <div {...stylex.props(styles.searchWrap)}>
            <Search aria-hidden="true" {...stylex.props(styles.searchIcon)} />
            <Input
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('sessions.parentPicker.searchPlaceholder', 'Search conversations…')}
              aria-label={t('sessions.parentPicker.searchPlaceholder', 'Search conversations…')}
              xstyle={styles.searchInput}
            />
          </div>

          {error ? (
            <p role="alert" {...stylex.props(styles.error)}>
              {error}
            </p>
          ) : null}

          <div {...stylex.props(styles.list)} role="listbox" aria-label={dialogTitle}>
            {hasCurrentParent ? (
              <button
                type="button"
                disabled={saving}
                data-parent-detach=""
                onClick={() => void handleChoose(null)}
                {...stylex.props(styles.row, styles.detachRow)}
              >
                <Unlink aria-hidden="true" {...stylex.props(styles.glyph)} />
                <span {...stylex.props(styles.rowText)}>
                  <span {...stylex.props(styles.rowTitle)}>
                    {t('sessions.contextMenu.detachFromParent', 'Detach as standalone')}
                  </span>
                </span>
              </button>
            ) : null}

            {filteredCandidates.length > 0 ? (
              filteredCandidates.map((candidate) => (
                <CandidateRow
                  key={candidate.id}
                  session={candidate}
                  isCurrent={candidate.id === target.currentParentId}
                  disabled={saving}
                  defaultTitle={defaultTitle}
                  onSelect={() => void handleChoose(candidate.id)}
                />
              ))
            ) : (
              <div {...stylex.props(styles.empty)}>
                {query.trim()
                  ? t('sessions.parentPicker.noMatches', 'No matching conversations')
                  : t('sessions.parentPicker.empty', 'No eligible parent conversations')}
              </div>
            )}
          </div>
        </div>

        <Dialog.Footer xstyle={styles.footer}>
          <Button variant="secondary" disabled={saving} onClick={onClose}>
            {t('common.cancel', 'Cancel')}
          </Button>
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog.Root>
  );
}

function OpenParentConversationPickerDialog({
  target,
  onClose,
  onSelectParent,
}: {
  target: ParentConversationPickerTarget;
  onClose: () => void;
  onSelectParent: (sessionId: SessionId, parentConversationId: SessionId | null) => Promise<void>;
}) {
  const allSessions = useAtomValue(allActiveSessionsAtom);
  const { allActiveSessions: visibleActiveSessions, historyOnlySessionIds } =
    useVisibleSessionMetas();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const initialRuntimeRef = useRef(runtime);

  useEffect(() => {
    if (runtime !== initialRuntimeRef.current) {
      onClose();
    }
  }, [runtime, onClose]);

  const { candidates, resolvedCurrentParentId } = useMemo(() => {
    const sessionsById = new Map<SessionId, SessionMeta>();
    for (const session of allSessions) sessionsById.set(session.id, session);
    const visibleIds = new Set<string>(visibleActiveSessions.map((session) => session.id));
    // Compute cycle/root exclusion over the complete active graph so hidden hops
    // cannot mask a cycle, then restrict rendered candidates to visible sessions
    // the user can actually manage (plus the current visible parent for highlight).
    const eligible = filterValidParentConversationCandidates(target.sessionId, allSessions);
    const targetMeta = sessionsById.get(target.sessionId);
    const logicalParent = targetMeta ? resolveSessionLogicalParentId(targetMeta) : undefined;
    const resolvedCurrent = logicalParent
      ? (resolveSessionRootConversationId(logicalParent, sessionsById) ?? logicalParent)
      : null;
    const visibleCandidates = eligible.filter(
      (candidate) =>
        visibleIds.has(candidate.id) &&
        (!historyOnlySessionIds.has(candidate.id) || candidate.id === resolvedCurrent)
    );
    return { candidates: visibleCandidates, resolvedCurrentParentId: resolvedCurrent };
  }, [allSessions, historyOnlySessionIds, target.sessionId, visibleActiveSessions]);

  const resolvedTarget = useMemo<ParentConversationPickerViewTarget>(
    () => ({
      sessionId: target.sessionId,
      sessionTitle: target.sessionTitle,
      currentParentId: resolvedCurrentParentId,
    }),
    [resolvedCurrentParentId, target.sessionId, target.sessionTitle]
  );

  return (
    <ParentConversationPickerDialogView
      target={resolvedTarget}
      candidates={candidates}
      onClose={onClose}
      onSelectParent={onSelectParent}
      portalContainer={target.portalContainer}
    />
  );
}

function OpenParentConversationPickerDialogWithDefaultSave({
  target,
  onClose,
}: {
  target: ParentConversationPickerTarget;
  onClose: () => void;
}) {
  const { setSessionParentConversation } = useSessionActions();
  return (
    <OpenParentConversationPickerDialog
      target={target}
      onClose={onClose}
      onSelectParent={setSessionParentConversation}
    />
  );
}

/**
 * Searchable dialog for attaching, reparenting, or detaching a root
 * conversation's logical parent (`SessionMeta.parentConversationId`).
 * Mounts zero hooks or subscriptions when closed (`target == null`).
 */
export function ParentConversationPickerDialog({
  target,
  onClose,
  onSelectParent,
}: ParentConversationPickerDialogProps) {
  if (!target) return null;
  if (onSelectParent) {
    return (
      <OpenParentConversationPickerDialog
        target={target}
        onClose={onClose}
        onSelectParent={onSelectParent}
      />
    );
  }
  return <OpenParentConversationPickerDialogWithDefaultSave target={target} onClose={onClose} />;
}

/**
 * Workspace-singleton host mounted once in `AuthenticatedWorkspaceContent`.
 * Subscribes only to the open-target atom when closed; opens `OpenParentConversationPickerDialog`
 * on demand so sidebar rows, headers, mobile menus, and relation chips never duplicate dialog state.
 */
export function ParentConversationPickerHost() {
  const target = useAtomValue(parentConversationPickerTargetAtom);
  const setTarget = useSetAtom(parentConversationPickerTargetAtom);
  const handleClose = useCallback(() => setTarget(null), [setTarget]);
  useEffect(() => () => setTarget(null), [setTarget]);
  if (!target) return null;
  return (
    <ParentConversationPickerDialog
      target={target}
      onClose={handleClose}
      onSelectParent={target.onSelectParent}
    />
  );
}
