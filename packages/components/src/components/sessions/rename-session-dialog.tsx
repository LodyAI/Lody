import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { dialog } from '@lody/ui/dialog/dialog.tokens.stylex';
import { field as fieldTokens } from '@lody/ui/field/field.tokens.stylex';
import { Loader2, Sparkles } from 'lucide-react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import {
  getSessionRoomId,
  machineSupportsSessionTitleRegeneration,
  type SessionGenerateTitleErrorCode,
  type SessionId,
} from '@lody/shared';
import { Dialog } from '@/ui/dialog';
import { Button } from '@lody/ui/button';
import { Textarea } from '@lody/ui/textarea';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { sessionMetaAtomFamily } from '@/atoms/doc-meta';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import { useMachineOnlineStatus } from '@/hooks/use-machine-online-status';
import { useSessionActions } from '@/hooks/use-session-actions';
import { isImeComposingKeyboardEvent } from '@/lib/ime';
import { observeResizeOnAnimationFrame } from '@/lib/resize-observer';
import { themeColors } from '../../style/theme-colors.stylex';
import { themeRadius, themeSpace } from '../../style/theme-scale.stylex';

const spin = stylex.keyframes({
  to: { transform: 'rotate(360deg)' },
});

const styles = stylex.create({
  titleFieldLayout: {
    [fieldTokens.textareaMinHeight]: 'calc(var(--spacing) * 9)',
    [fieldTokens.paddingBlock]: 'calc(var(--spacing) * 2)',
  },
  titleTypography: {
    [dialog.titleSize]: 'var(--text-base)',
    [dialog.titleLeading]: 'var(--text-base--line-height)',
  },
  content: { overflow: 'hidden', maxWidth: '24rem' },
  description: { lineHeight: 'calc(var(--spacing) * 5)' },
  fieldWrap: {
    position: 'relative',
  },
  field: {
    lineHeight: 'calc(var(--spacing) * 5)',
    boxShadow: {
      default: '0 1px 2px 0 rgb(0 0 0 / 0.05)',
      ':focus-visible': '0 1px 2px 0 rgb(0 0 0 / 0.05)',
      ':focus-within': '0 1px 2px 0 rgb(0 0 0 / 0.05)',
    },
  },
  fieldWithTrailingAction: {
    paddingRight: themeSpace[9],
  },
  aiButton: {
    position: 'absolute',
    top: themeSpace[1],
    right: themeSpace[1],
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: themeSpace[7],
    height: themeSpace[7],
    borderWidth: 0,
    borderRadius: themeRadius.md,
    backgroundColor: {
      default: 'transparent',
      ':hover': themeColors.hover,
      ':disabled': 'transparent',
    },
    color: {
      default: themeColors.mutedForeground,
      ':hover': themeColors.hoverForeground,
      ':disabled': themeColors.mutedForeground,
    },
    cursor: {
      default: 'pointer',
      ':disabled': 'not-allowed',
    },
    opacity: {
      default: 1,
      ':disabled': 0.45,
    },
    transitionProperty: 'color, background-color, opacity',
    transitionDuration: '150ms',
  },
  aiSpinner: {
    animationName: spin,
    animationDuration: '1s',
    animationTimingFunction: 'linear',
    animationIterationCount: 'infinite',
  },
  header: {
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderColor: 'color-mix(in oklab, hsl(var(--border) / 1) 70%, transparent)',
    paddingLeft: { default: themeSpace[4], '@media (min-width: 40rem)': themeSpace[5] },
    paddingRight: themeSpace[12],
    paddingBlock: themeSpace[4],
    textAlign: 'left',
  },
  body: {
    paddingInline: { default: themeSpace[4], '@media (min-width: 640px)': themeSpace[5] },
    paddingBlock: themeSpace[4],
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

const MAX_VISIBLE_TITLE_LINES = 4;
const MAX_TITLE_LENGTH = 200;

const normalizePlainTextTitle = (value: string) => {
  return value.replace(/[\r\n]+/g, ' ').trim().slice(0, MAX_TITLE_LENGTH);
};

const resizeTitleTextarea = (textarea: HTMLTextAreaElement) => {
  const computed = window.getComputedStyle(textarea);
  const lineHeight = Number.parseFloat(computed.lineHeight) || 20;
  const paddingTop = Number.parseFloat(computed.paddingTop) || 0;
  const paddingBottom = Number.parseFloat(computed.paddingBottom) || 0;
  const borderTop = Number.parseFloat(computed.borderTopWidth) || 0;
  const borderBottom = Number.parseFloat(computed.borderBottomWidth) || 0;
  const chromeHeight = paddingTop + paddingBottom + borderTop + borderBottom;
  const minHeight = lineHeight + chromeHeight;
  const maxHeight = lineHeight * MAX_VISIBLE_TITLE_LINES + chromeHeight;

  textarea.style.height = `${minHeight}px`;
  const scrollHeight = textarea.scrollHeight + borderTop + borderBottom;
  const nextHeight = textarea.value
    ? Math.max(minHeight, Math.min(scrollHeight, maxHeight))
    : minHeight;

  textarea.style.height = `${nextHeight}px`;
  textarea.style.overflowY = textarea.value && scrollHeight > maxHeight ? 'auto' : 'hidden';
};

export type RenameSessionDialogTarget = {
  sessionId: SessionId;
  initialTitle: string;
};

export type RenameSessionAiTitleAction =
  | {
      status: 'available';
      onGenerate: (sessionId: SessionId) => Promise<string>;
    }
  | {
      status: 'unavailable';
      reason: string;
    };

export type RenameSessionDialogProps = {
  target: RenameSessionDialogTarget | null;
  onClose: () => void;
  onRename?: (sessionId: SessionId, nextTitle: string) => void | Promise<void>;
};

export type RenameSessionDialogViewProps = {
  target: RenameSessionDialogTarget | null;
  onClose: () => void;
  onRename: (sessionId: SessionId, nextTitle: string) => void | Promise<void>;
  aiTitleAction?: RenameSessionAiTitleAction;
};

type DialogPhase =
  | { kind: 'idle' }
  | { kind: 'generating'; requestId: number }
  | { kind: 'saving' };

export function RenameSessionDialogView({
  target,
  onClose,
  onRename,
  aiTitleAction,
}: RenameSessionDialogViewProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState('');
  const [phase, setPhase] = useState<DialogPhase>({ kind: 'idle' });
  // The field is held as state rather than in a ref so that measuring and
  // observing follow the element itself: the dialog content can remount under
  // us, and an effect keyed on anything else would keep working on the node it
  // first saw.
  const [titleField, setTitleField] = useState<HTMLTextAreaElement | null>(null);
  const measuredWidthRef = useRef<number | null>(null);
  const generateRequestIdRef = useRef(0);

  const resizeTitle = useCallback((field: HTMLTextAreaElement | null) => {
    if (!field) return;
    resizeTitleTextarea(field);
    measuredWidthRef.current = field.clientWidth;
  }, []);

  useEffect(() => {
    generateRequestIdRef.current += 1;
    setPhase({ kind: 'idle' });
    if (target) {
      setDraft(target.initialTitle);
    }
  }, [target]);

  useEffect(() => {
    return () => {
      generateRequestIdRef.current += 1;
    };
  }, []);

  useLayoutEffect(() => {
    resizeTitle(titleField);
  }, [draft, titleField, resizeTitle]);

  // How many lines a title wraps to is only knowable once the field has its
  // real width, and the measurement above can run before the portalled dialog
  // panel has been laid out. Without this the field keeps the one-line height
  // that first measurement produced and clips a wrapped title. Width is the
  // only input that changes here — the heights written back never alter it —
  // so re-measuring on an unchanged width would be pure churn.
  useEffect(() => {
    if (!titleField) return undefined;
    return observeResizeOnAnimationFrame(titleField, () => {
      if (titleField.clientWidth === measuredWidthRef.current) return;
      resizeTitle(titleField);
    });
  }, [titleField, resizeTitle]);

  const saving = phase.kind === 'saving';
  const generating = phase.kind === 'generating';

  const handleOpenChange = (open: boolean) => {
    if (!open && !saving) {
      generateRequestIdRef.current += 1;
      setPhase({ kind: 'idle' });
      onClose();
    }
  };

  const handleSubmit = async () => {
    if (!target || phase.kind !== 'idle') return;
    const nextTitle = normalizePlainTextTitle(draft);
    if (!nextTitle || nextTitle === target.initialTitle.trim()) {
      onClose();
      return;
    }
    try {
      setPhase({ kind: 'saving' });
      await onRename(target.sessionId, nextTitle);
      onClose();
    } catch (error: unknown) {
      toast.error(String(error instanceof Error ? error.message : error));
    } finally {
      setPhase((current) => (current.kind === 'saving' ? { kind: 'idle' } : current));
    }
  };

  const handleGenerateTitle = async () => {
    if (!target || phase.kind !== 'idle' || aiTitleAction?.status !== 'available') return;
    const requestId = ++generateRequestIdRef.current;
    try {
      setPhase({ kind: 'generating', requestId });
      const generated = await aiTitleAction.onGenerate(target.sessionId);
      if (generateRequestIdRef.current !== requestId) return;
      const normalized = normalizePlainTextTitle(generated);
      if (!normalized) {
        toast.error(
          t('sidebar.renameChat.aiGenerateFailed', 'Could not generate a title for this chat.')
        );
        return;
      }
      setDraft(normalized);
      queueMicrotask(() => {
        if (generateRequestIdRef.current !== requestId) return;
        titleField?.focus();
        titleField?.select();
      });
    } catch (error: unknown) {
      if (generateRequestIdRef.current !== requestId) return;
      toast.error(
        error instanceof Error && error.message.trim()
          ? error.message
          : t('sidebar.renameChat.aiGenerateFailed', 'Could not generate a title for this chat.')
      );
    } finally {
      setPhase((current) =>
        current.kind === 'generating' && current.requestId === requestId
          ? { kind: 'idle' }
          : current
      );
    }
  };

  const hasAiAction = aiTitleAction != null;
  const aiActionDisabled = phase.kind !== 'idle' || aiTitleAction?.status !== 'available';
  const aiButtonLabel = generating
    ? t('sidebar.renameChat.aiGenerating', 'Generating title…')
    : t('sidebar.renameChat.aiGenerate', 'Generate title with AI');
  const aiButtonTooltip =
    aiTitleAction?.status === 'unavailable' ? aiTitleAction.reason : aiButtonLabel;

  return (
    <Dialog.Root open={target != null} onOpenChange={handleOpenChange}>
      <Dialog.Content padding="none" gap="none" xstyle={styles.content}>
        <Dialog.Header xstyle={styles.header}>
          <Dialog.Title xstyle={styles.titleTypography}>
            {t('sidebar.renameChat.title', 'Rename Chat')}
          </Dialog.Title>
          <Dialog.Description xstyle={styles.description}>
            {t('sidebar.renameChat.description', 'Enter a new name for this chat.')}
          </Dialog.Description>
        </Dialog.Header>

        <div {...stylex.props(styles.body)}>
          <div {...stylex.props(styles.fieldWrap)}>
            <Textarea
              ref={setTitleField}
              autoFocus
              rows={1}
              value={draft}
              disabled={phase.kind !== 'idle'}
              resize="none"
              style={{ overflowY: 'hidden' }}
              xstyle={[
                styles.titleFieldLayout,
                styles.field,
                hasAiAction && styles.fieldWithTrailingAction,
              ]}
              onChange={(e) => {
                generateRequestIdRef.current += 1;
                setDraft(e.target.value.replace(/[\r\n]+/g, ' '));
              }}
              onFocus={(e) => e.currentTarget.select()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !isImeComposingKeyboardEvent(e)) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
            />
            {hasAiAction ? (
              <button
                type="button"
                data-testid="rename-session-generate-title"
                aria-label={aiButtonLabel}
                title={aiButtonTooltip}
                disabled={aiActionDisabled}
                onClick={() => {
                  void handleGenerateTitle();
                }}
                {...stylex.props(styles.aiButton)}
              >
                {generating ? (
                  <Loader2 size={14} {...stylex.props(styles.aiSpinner)} aria-hidden="true" />
                ) : (
                  <Sparkles size={14} aria-hidden="true" />
                )}
              </button>
            ) : null}
          </div>
        </div>

        <Dialog.Footer xstyle={styles.footer}>
          <Button
            variant="secondary"
            size="small"
            onClick={() => handleOpenChange(false)}
            disabled={saving}
          >
            {t('common.cancel', 'Cancel')}
          </Button>
          <Button
            size="small"
            onClick={() => {
              void handleSubmit();
            }}
            disabled={phase.kind !== 'idle' || normalizePlainTextTitle(draft).length === 0}
          >
            {t('common.save', 'Save')}
          </Button>
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog.Root>
  );
}

export const formatGenerateTitleError = (
  code: SessionGenerateTitleErrorCode,
  t: ReturnType<typeof useTranslation>['t']
): string => {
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
};

function OpenRenameSessionDialog({
  target,
  onClose,
  onRename,
}: {
  target: RenameSessionDialogTarget;
  onClose: () => void;
  onRename: (sessionId: SessionId, nextTitle: string) => void | Promise<void>;
}) {
  const { t } = useTranslation();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const sessionMeta = useAtomValue(sessionMetaAtomFamily(getSessionRoomId(target.sessionId)));
  const machineMeta = useAtomValue(getMachineMetaByIdAtomFamily(sessionMeta?.machineId));
  const machineOnlineStatus = useMachineOnlineStatus(sessionMeta?.machineId);
  const machineId = sessionMeta?.machineId;
  const requestedByUserId = runtime?.accountId ?? sessionMeta?.userId;

  let aiTitleAction: RenameSessionAiTitleAction | undefined;
  if (runtime) {
    if (!machineId || !requestedByUserId || sessionMeta?.isArchived) {
      aiTitleAction = {
        status: 'unavailable',
        reason: t(
          'sidebar.renameChat.aiUnavailable',
          'AI title generation is unavailable for this chat.'
        ),
      };
    } else if (machineOnlineStatus === 'offline') {
      aiTitleAction = {
        status: 'unavailable',
        reason: t('sidebar.renameChat.aiUnavailableOffline', 'Machine is offline.'),
      };
    } else if (machineMeta && !machineSupportsSessionTitleRegeneration(machineMeta)) {
      aiTitleAction = {
        status: 'unavailable',
        reason: t(
          'sidebar.renameChat.aiUnavailableUpdate',
          'Update Lody on this machine to generate titles.'
        ),
      };
    } else {
      aiTitleAction = {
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
          return response.title;
        },
      };
    }
  }

  return (
    <RenameSessionDialogView
      target={target}
      onClose={onClose}
      onRename={onRename}
      aiTitleAction={aiTitleAction}
    />
  );
}

function OpenRenameSessionDialogWithDefaultSave({
  target,
  onClose,
}: {
  target: RenameSessionDialogTarget;
  onClose: () => void;
}) {
  const { updateSessionTitle } = useSessionActions();
  return <OpenRenameSessionDialog target={target} onClose={onClose} onRename={updateSessionTitle} />;
}

/**
 * Conversation rename dialog with AI title regeneration. Mounts zero runtime,
 * session-meta, or presence subscriptions while closed (`target == null`), so
 * sidebar lists can render one instance per row safely.
 */
export function RenameSessionDialog({ target, onClose, onRename }: RenameSessionDialogProps) {
  if (!target) return null;
  if (onRename) {
    return <OpenRenameSessionDialog target={target} onClose={onClose} onRename={onRename} />;
  }
  return <OpenRenameSessionDialogWithDefaultSave target={target} onClose={onClose} />;
}
