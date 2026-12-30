import {
  McpSendAttentionDialog,
  type McpSendAttentionRequest,
} from '@/components/chat/mcp-send-attention';
import type { McpSendAttention } from '@/hooks/use-session-mcp-selection';
import {
  hasComposerTransforms,
  prepareComposerText,
  confirmPluginPrompt,
} from '../../plugins/composer-before-send';
import { buildAgentPrompt } from '@/lib';
import {
  hydrateSessionDraft,
  sessionDraftsCache,
  type PendingFile,
  sessionFileDraftsCache,
  sessionPastedTextDraftsCache,
  sessionQuoteDraftKeys,
  getSessionFileDrafts,
  setSessionFileDrafts,
  sessionMentionRangesCache,
  getSessionMentionRanges,
  setSessionMentionRanges,
} from '../../lib/session-composer-drafts';
import { pluginAttachmentFile } from '../../plugins/workspace-drafts';
import type { DraftItem } from '@lody/plugin-sdk/client';
import {
  getComposerInlineAttachmentsPolicy,
  slashContributions,
} from '../../plugins/composer-contributions';
import {
  isPureAttachmentMentionDraft,
  type ComposerAttachmentAddSource,
  type ComposerAttachmentMentionItem,
} from '@/components/mentions/mention-attachment-source';
import { PluginComposerActions } from '../../plugins/shell-surfaces';
import { eventRefs } from '../../plugins/session-events';
import { composerDraftChanged, messageSubmitted } from '../../plugins/session-events';
import { registerPluginDraftComposer } from '../../plugins/workspace-navigation';
import { SessionMetaIdentityMarker } from './automation/session-meta-identity-marker';
import { setSessionChatInputTextDraft } from '../../lib/session-text-draft-cache';
export { setSessionChatInputTextDraft };

import { McpDefaultsRecovery } from '../chat/mcp-defaults-recovery';
import { getSessionChatInputAreaShellClassName } from '@/components/chat/composer-surface';
export { getSessionChatInputAreaShellClassName } from '@/components/chat/composer-surface';
import { getKeptAttachmentMentionId } from './message-queue/queued-message-edit';
import { useScheduledMessage } from '../schedules/use-scheduled-message';
import { formatKeyBinding } from '@/lib/commands';
import { useLatestRef } from '@/hooks/use-latest-ref';
import type { ConversationView } from '@/lib/conversation-view/types';
import { useComposerMessageRecall } from './composer-message-recall';
import { ScheduledMessageTimeDialog } from '../schedules/scheduled-message-time';
import { describeScheduledSend } from '../schedules/schedule-format';
import type { AgentConfigMeta } from '@lody/shared';
import {
  resolveRunConfigAgentLock,
  type AgentLockMode,
  type ComposerAgentState,
  type PendingSwitchNotice,
} from '@/lib/session-agent-switch';
import {
  canShowSubscriptionRateLimits,
  getContextWindowUsageData,
  resolveAgentQuotaSummary,
} from '@/lib/session-usage';
import { canShowCodexResetForecast } from '@/lib/codex-reset-forecast';
import {
  canOpenDesktopSlashHubForElement,
  openDesktopSlashHubForElement,
} from '@/components/mentions/desktop-slash-command-hub';
import {
  buildSlashHubAgentOptions,
  buildSlashHubRoleItems,
  buildSlashHubRunConfigParts,
} from '@/components/mentions/slash-hub-controller-helpers';
import type {
  SlashHubCloudMachinePower,
  SlashHubController,
  SlashHubSessionActions,
} from '@/components/mentions/slash-hub-types';
import { getMachineMetaMapAtom } from '@/atoms/machines';
import { onlineMachineResourcesAtom } from '@/atoms/presence';
import { useProviderQuotaRefresh } from '@/hooks/use-provider-quota-refresh';
import { useResolvedMachineMeta } from '@/hooks/use-resolved-machine-meta';
import { useSessionPromptSuggestion } from '@/hooks/use-session-prompt-suggestion';
import {
  isBotSession,
  snapshotAgentRole,
  machineSupportsInlineAttachments,
  machineSupportsMessageQuotes,
  stripInlineAttachmentSpansFromInputBlocks,
} from '@lody/shared';
import {
  conversationQuoteDraftKey,
  saveConversationQuoteDraft,
} from '@/lib/conversation-quote-draft';
import { formatMessageQuoteExcerpt } from '@/components/ai-gui/message-quote-markdown';
import { useDraftQuoteHighlights } from '@/components/ai-gui/quote-draft-highlight';
import type { QuoteSourceNavigator } from '@/components/ai-gui/quote-source-context';
import type { QuoteSource } from '@/lib/quote-source';
import { useSessionMentionSource } from '@/hooks/use-session-mention-source';
import * as stylex from '@stylexjs/stylex';
import { composerActionButtonTheme } from '../chat/composer-action-button.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text as textScale } from '@lody/ui/tokens/scales.stylex';
import {
  snapshotAttachmentDrafts,
  type SessionAttachmentDraft,
} from '@/lib/session-attachment-draft';
import type { PendingImage } from '@/atoms/chat-landing-draft';
import {
  mergeRestoredTextAndMentions,
  type RestoredPendingSendDraft,
} from '@/lib/pending-send-draft-restore';
import {
  useState,
  useCallback,
  useEffect,
  useRef,
  useMemo,
  useLayoutEffect,
  memo,
  forwardRef,
  useImperativeHandle,
  type ReactNode,
} from 'react';
import { useAtomValue } from 'jotai';
import {
  ArrowUp,
  Check,
  CornerDownRight,
  File as FileIcon,
  ListPlus,
  MessageSquareQuote,
  Pencil,
  Trash2,
  Undo2,
  X,
  Zap,
} from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import { Button } from '@lody/ui/button';
import { Tooltip } from '@lody/ui/tooltip';
import { AlertDialog } from '@/ui/dialog';
import type { AcpSessionSelectOption } from '@/components/shared/acp-session-select';
import { useSessionAgentRole, type SessionAgentRoleControl } from '@/hooks/use-session-agent-role';
import { buildAgentRoleFormValueFromRunConfig } from '@/lib/agent-role-form';
import {
  isPermissionModePinnedByRole,
  resolveTurnAgentRoleForRunConfig,
  type ComposerRunConfigOverrides,
  type SessionTurnAgentRoleSelection as ComposerTurnAgentRoleSelection,
} from '@/lib/composer-agent-roles';
import { resolvePermissionModeFace } from '@/lib/permission-mode-face';
import {
  AgentRoleEditorDialog,
  openAgentRoleEditorForCreate,
  type AgentRoleEditorState,
} from '@/components/settings/agent-role-editor-dialog';
import { useWorkspaceAgentRoles } from '@/hooks/use-workspace-agent-roles';
import {
  DesktopPermissionModeButton,
  DesktopRunConfigMenu,
} from '@/components/sessions/desktop-run-config-menu';
import {
  ChatComposer,
  type ChatComposerFileItem,
  type ChatComposerImageItem,
} from '@/components/chat/chat-composer';
import type { CombinedMentionTextareaHandle } from '@/components/mentions/combined-mention-textarea';
import type { AttachmentAddMenuMcp } from '@/components/chat/attachment-add-menu';
import { useComposerSubmission } from '@/components/chat/submission/use-composer-submission';
import { focusComposerAfterNavigation } from '@/components/chat/submission/use-composer-navigation-focus';
import { dismissComposerKeyboardAfterPaint } from '@/components/chat/submission/composer-keyboard-dismissal';
import { MobileSessionRunConfig } from '@/components/mobile/mobile-session-run-config';
import { useRunConfigFace } from '@/components/mobile/mobile-run-config-button';
import {
  useMentionPromptExpansion,
  type ExpandedMentionPrompt,
  type MentionPromptExpansionArgs,
} from '@/components/mentions/mention-expansion';
import { reanchorMessageTextSpansForTrim } from '@lody/shared';
import type { Mention as MentionRange } from '@/ui/mention/index';
import {
  toPersistedMentionRanges,
  arePersistedMentionRangesEqual,
  type PersistedMentionRange,
} from '@/components/mentions/mention-persistence';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { QueuedImagePreview } from '@/components/sessions/message-queue/queued-image-preview';
import { usePostHog } from '@/lib/posthog-context';
import { capturePostHogEvent } from '@/lib/posthog-analytics';
import { captureAgentRoleMentionsApplied } from '@/lib/agent-role-analytics';
import type {
  AcpCommandSummary,
  AgentRole,
  AgentRoleId,
  CommentReferencePayload,
  BotReplyRef,
  SessionMeta,
  SessionId,
  SessionInputBlock,
  SessionImagePayload,
  WorkspaceId,
  VisualAnnotationReferencePayload,
} from '@lody/shared';
import type { CommentReferenceChipItem } from '@/components/chat/comment-reference-chip';
import type { VisualAnnotationReferenceChipItem } from '@/components/chat/visual-annotation-reference-chip';
import {
  addCommentReferenceItem,
  toggleCommentReferenceItem,
} from '@/components/chat/comment-reference-state';
import {
  addVisualAnnotationReferenceItem,
  toggleVisualAnnotationReferenceItem,
} from '@/components/chat/visual-annotation-reference-state';
import { SESSION_IMAGE_MAX_COUNT } from '@lody/shared';
import { ConversationColumn } from '@/components/shared/conversation-column';
import { useIsMobile } from '@/hooks/use-mobile';
import type {
  AcpConfigOptionSelector,
  AcpConfigOptionValue,
} from '@/components/shared/acp-selector-options';
import {
  currentWorkspaceIdAtom,
  currentWorkspaceSlugAtom,
  mobileKeyboardActionAtom,
} from '@/atoms';
import { getAgentConfigsByMachineAtomFamily } from '@/atoms/agents';
import { getDroppedFileLocalPath, toPathMentionInsertion } from '@/lib/dropped-local-path';
import { isImeComposingKeyboardEvent } from '@/lib/ime';
import { toast } from '@/lib/toast';
import {
  validateSessionImageDraftFile,
  validateSessionImageFile,
} from '@/lib/session-image-upload';
import { formatDocumentSelection, type DocumentSelection } from '@/lib/document-selection';
import { PendingImageMarkupDialog } from './pending-image-markup-dialog';
import { SESSION_FILE_MAX_SIZE_MB, validateSessionFile } from '@/lib/session-file-upload';
import { formatFileSize } from '@/lib/session-file-presentation';
import { getSessionImageDraftMaxBytes, SESSION_FILE_MAX_COUNT } from '@lody/shared';
import type { McpServerId, SessionFilePayload } from '@lody/shared';
import {
  arePastedTextDraftsEqual,
  createPastedTextFile,
  getPastedTextCharacterCount,
  insertPastedTextDraft,
  isPastedTextTooLarge,
  normalizePastedTextDraft,
  shouldCapturePastedTextDraft,
  toPastedTextMentionMeta,
  type PastedTextDraft,
} from '@/lib/pasted-text-draft';
import { wrapPastedTextChipLabel } from '@/components/mentions/mention-chips';
import { toIntlLocale } from '@/lib/intl-locale';
import { isNativeAppShell } from '@/lib/native-platform';
import {
  resolveMobileKeyboardEnterKeyHint,
  shouldSubmitOnEnterForMobileKeyboardAction,
} from '@/lib/mobile-keyboard-action';
import { selectPastedClipboardFiles, splitImageAndFileAttachments } from '@/lib/file-drop';
import { isPlainLinkPasteShortcut, readPastedWorkspaceSessionLink } from '@/lib/session-app-url';
import { learnAgentStartDefaults } from '@/lib/local-storage-cache';
import { useAgentPermissionDefault } from '@/hooks/use-agent-permission-default';
import {
  describeRunConfigSelection,
  recordRecentRunConfig,
  sanitizeConfigOptionValues,
} from '@/lib/recent-run-configs';
import { SessionUsagePopover } from './session-usage-popover';
import { useDesktopComposerFooterBudget } from './use-desktop-composer-footer-budget';
import type { MachineRateLimits } from '@/lib/session-usage';
import {
  type ComposerInputElement,
  getComposerSelection,
  getComposerText,
  setComposerSelection,
} from '@/ui/mention/composer-input';

const styles = stylex.create({
  mobileUsage: { height: 'calc(var(--spacing) * 8)' },
  primaryAction: {
    boxShadow: {
      default: '0 1px 2px 0 rgb(0 0 0 / 0.05)',
      ':focus-visible': '0 1px 2px 0 rgb(0 0 0 / 0.05)',
      ':active': '0 1px 2px 0 rgb(0 0 0 / 0.05)',
    },
    transitionProperty: 'all',
    transitionDuration: 'var(--default-transition-duration, 150ms)',
    transitionTimingFunction:
      'var(--default-transition-timing-function, cubic-bezier(0.4, 0, 0.2, 1))',
    translate: { default: null, ':active': '0 1px' },
  },
  shell: {
    position: 'relative',
    flexShrink: 0,
    paddingTop: 0,
    marginBottom: 'var(--native-keyboard-height, 0px)',
    paddingBottom:
      'calc(0.5rem + max(0px, env(safe-area-inset-bottom, 0px) - var(--native-keyboard-height, 0px)))',
    backgroundColor: colors.background,
    transitionProperty: 'margin-bottom',
    transitionDuration: '250ms',
    transitionTimingFunction: 'var(--ease-out, cubic-bezier(0, 0, 0.2, 1))',
  },
  shellEdgeBackLayer: { zIndex: 40 },
  footerSelectors: {
    display: 'flex',
    minWidth: 0,
    flex: '1 1 0%',
    flexWrap: 'nowrap',
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 1.5)',
    overflow: 'hidden',
  },
  footerSelectorMobile: { minWidth: 0, flex: '1 1 0%', overflow: 'hidden' },
  footerSelectorDesktop: {
    display: 'flex',
    minWidth: 0,
    flex: '1 1 0%',
    flexWrap: 'nowrap',
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 1.5)',
    overflow: 'hidden',
  },
  externalSync: {
    display: 'inline-flex',
    maxWidth: '100%',
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 1.5)',
    marginBottom: 'calc(var(--spacing) * 2)',
    paddingBlock: 'calc(var(--spacing) * 1)',
    paddingInline: 'calc(var(--spacing) * 2)',
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: 'hsl(var(--border) / 0.6)',
    borderRadius: 'var(--radius-md)',
    backgroundColor: 'hsl(var(--muted) / 0.6)',
    color: colors.secondaryLabel,
    fontSize: '0.75rem',
    lineHeight: '1rem',
  },
  amberBannerSurface: {
    display: 'flex',
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor:
      'color-mix(in oklab, var(--color-amber-500, oklch(76.9% 0.188 70.08)) 32%, transparent)',
    backgroundColor:
      'color-mix(in oklab, var(--color-amber-500, oklch(76.9% 0.188 70.08)) 10%, transparent)',
    color: {
      default: 'var(--color-amber-950, oklch(27.9% 0.077 45.635))',
      ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))':
        'var(--color-amber-100, oklch(96.2% 0.059 95.617))',
    },
  },
  amberBannerLink: {
    color: {
      default: 'var(--color-amber-700, oklch(55.5% 0.163 48.998))',
      ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))':
        'var(--color-amber-200, oklch(92.4% 0.12 95.746))',
      '@media (hover: hover)': {
        ':hover': 'var(--color-amber-800, oklch(47.3% 0.137 46.201))',
        ':hover:where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))':
          'var(--color-amber-100, oklch(96.2% 0.059 95.617))',
      },
    },
    textDecorationLine: 'underline',
    textUnderlineOffset: '2px',
    cursor: 'pointer',
  },
  stopGlyph: {
    borderRadius: '3px',
    backgroundColor: 'currentColor',
  },
  stopGlyphMobile: { width: 'calc(var(--spacing) * 3)', height: 'calc(var(--spacing) * 3)' },
  stopGlyphDesktop: { width: 'calc(var(--spacing) * 2.5)', height: 'calc(var(--spacing) * 2.5)' },
  sendIconMobile: { width: 'calc(var(--spacing) * 5)', height: 'calc(var(--spacing) * 5)' },
  sendIconDesktop: { width: 'calc(var(--spacing) * 4)', height: 'calc(var(--spacing) * 4)' },
  topSpacer: { height: 'calc(var(--spacing) * 1)' },
  hiddenInput: { display: 'none' },
  externalSyncLabel: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  queueEditActions: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 1.5)',
  },
  // A strip inside the input card: the card stays glued under the info bar.
  queueEditBanner: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    columnGap: 'calc(var(--spacing) * 1.5)',
    rowGap: 'calc(var(--spacing) * 1.5)',
    paddingBottom: 'calc(var(--spacing) * 1.5)',
    marginBottom: 'calc(var(--spacing) * 1)',
    borderBottomWidth: '0.5px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'color-mix(in oklab, hsl(var(--foreground) / 1) 10%, transparent)',
    fontSize: textScale.footnoteSize,
    lineHeight: textScale.footnoteLeading,
    color: colors.secondaryLabel,
  },
  queueEditGlyph: { flexShrink: 0, color: colors.accent },
  queueEditTitle: { fontWeight: 500, color: colors.secondaryLabel, marginInlineEnd: 'auto' },
  // Touch keyboards have no Escape; the Cancel button is the way out there.
  queueEditHint: {
    whiteSpace: 'nowrap',
    display: { default: 'inline', '@media (pointer: coarse), (max-width: 600px)': 'none' },
  },
  queueEditKept: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 1)',
    width: '100%',
  },
  queueEditChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 1)',
    maxWidth: '220px',
    height: '26px',
    paddingInlineStart: 'calc(var(--spacing) * 1)',
    paddingInlineEnd: 'calc(var(--spacing) * 0.5)',
    borderRadius: '6px',
    backgroundColor: 'hsl(var(--foreground) / 0.06)',
    color: colors.label,
  },
  queueEditChipLabel: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  queueEditChipRemove: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '20px',
    height: '20px',
    borderWidth: 0,
    borderRadius: '4px',
    backgroundColor: { default: 'transparent', ':hover': 'hsl(var(--foreground) / 0.08)' },
    color: colors.secondaryLabel,
    cursor: 'pointer',
  },
  agentSwitchBanner: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    columnGap: space[1],
    paddingInline: space[1],
    color: colors.secondaryLabel,
    fontSize: textScale.footnoteSize,
    lineHeight: textScale.footnoteLeading,
    overflowWrap: 'anywhere',
  },
});

function AgentSwitchBanner({ switchInfo }: { switchInfo: PendingSwitchNotice }) {
  const { t } = useTranslation();
  return (
    <div {...stylex.props(styles.agentSwitchBanner)} role="status" data-agent-switch-banner="">
      <span>
        {t('sessions.agentSwitch.bannerTitle', 'Next message goes to {{to}}', {
          to: switchInfo.toName,
        })}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="mini"
        data-agent-switch-revert=""
        onClick={switchInfo.onRevert}
      >
        <Undo2 size={13} strokeWidth={1.5} aria-hidden="true" />
        {t('sessions.agentSwitch.revert', 'Revert')}
      </Button>
    </div>
  );
}

/** Above the composer while it edits a queued message: what is edited, and what it still carries. */
function QueueEditBanner({
  sessionId,
  edit,
  onDelete,
  disabled,
}: {
  sessionId: SessionId;
  edit: SessionComposerQueueEdit;
  onDelete?: () => Promise<void>;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const mobile = useIsMobile();
  return (
    <div {...stylex.props(styles.queueEditBanner)} role="status" data-queue-edit-banner="">
      <Pencil
        size={12}
        strokeWidth={2}
        aria-hidden="true"
        {...stylex.props(styles.queueEditGlyph)}
      />
      <span {...stylex.props(styles.queueEditTitle)}>
        {t('sessions.messageQueue.editBanner', 'Editing queued message {{position}}', {
          position: edit.position,
        })}
      </span>
      <span {...stylex.props(styles.queueEditHint)}>
        {t('sessions.messageQueue.editBannerHint', 'Esc to cancel')}
      </span>
      {onDelete && (
        <>
          <Button
            type="button"
            variant="ghost"
            size={mobile ? 'medium' : 'small'}
            disabled={disabled || deleting || !edit.position}
            aria-haspopup="dialog"
            onClick={() => setConfirming(true)}
          >
            <Trash2 size={14} aria-hidden="true" />
            {t('common.delete', 'Delete')}
          </Button>
          <AlertDialog.Root open={confirming} onOpenChange={setConfirming}>
            <AlertDialog.Content width={400}>
              <AlertDialog.Header>
                <AlertDialog.Title>
                  {t('sessions.messageQueue.deleteTitle', 'Delete queued message {{position}}?', {
                    position: edit.position,
                  })}
                </AlertDialog.Title>
                <AlertDialog.Description>
                  {t(
                    'sessions.messageQueue.deleteDescription',
                    'This will remove the message from the queue and discard your edits. You cannot undo this.'
                  )}
                </AlertDialog.Description>
              </AlertDialog.Header>
              <AlertDialog.Footer>
                <AlertDialog.Cancel>{t('common.cancel', 'Cancel')}</AlertDialog.Cancel>
                <Button
                  type="button"
                  variant="destructive"
                  disabled={disabled || !edit.position}
                  onClick={async () => {
                    setConfirming(false);
                    setDeleting(true);
                    try {
                      await onDelete();
                    } finally {
                      setDeleting(false);
                    }
                  }}
                >
                  {t('common.delete', 'Delete')}
                </Button>
              </AlertDialog.Footer>
            </AlertDialog.Content>
          </AlertDialog.Root>
        </>
      )}
      {edit.keptBlocks.length > 0 ? (
        <div {...stylex.props(styles.queueEditKept)}>
          {edit.keptBlocks.map((block, index) => (
            <span key={index} {...stylex.props(styles.queueEditChip)}>
              {block.type === 'image' ? (
                <QueuedImagePreview sessionId={sessionId} image={block} size={20} />
              ) : block.type === 'file' || block.type === 'local_attachment' ? (
                <FileIcon size={14} strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <MessageSquareQuote size={14} strokeWidth={1.75} aria-hidden="true" />
              )}
              <span {...stylex.props(styles.queueEditChipLabel)}>{keptBlockLabel(block, t)}</span>
              <button
                type="button"
                {...stylex.props(styles.queueEditChipRemove)}
                aria-label={t('sessions.messageQueue.removeAttachment', 'Remove from this message')}
                onClick={() => edit.onRemoveKeptBlock(index)}
              >
                <X size={12} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function keptBlockLabel(block: SessionInputBlock, t: TFunction) {
  if (block.type === 'image') return t('sessions.messageQueue.keptImage', 'Image');
  if (block.type === 'file' || block.type === 'local_attachment')
    return 'fileName' in block && typeof block.fileName === 'string'
      ? block.fileName
      : t('sessions.messageQueue.keptFile', 'File');
  if (block.type === 'comment_reference')
    return t('sessions.messageQueue.keptComment', 'Comment reference');
  if (block.type === 'visual_annotation_reference')
    return t('sessions.messageQueue.keptAnnotation', 'Annotation');
  return t('sessions.messageQueue.keptReference', 'Reference');
}

const sessionImageDraftsCache = new Map<SessionId, PendingImage[]>();
const sessionCommentReferencesCache = new Map<SessionId, CommentReferenceChipItem[]>();
const sessionVisualAnnotationReferencesCache = new Map<
  SessionId,
  VisualAnnotationReferenceChipItem[]
>();

/** Debounce keystroke persistence to localStorage; blur/unmount/pagehide/clear flush immediately. */
const DRAFT_PERSIST_DEBOUNCE_MS = 300;

const getSessionImageDrafts = (sessionId: SessionId): PendingImage[] => [
  ...(sessionImageDraftsCache.get(sessionId) ?? []),
];

const getSessionCommentReferences = (sessionId: SessionId): CommentReferenceChipItem[] => [
  ...(sessionCommentReferencesCache.get(sessionId) ?? []),
];

const setSessionCommentReferencesCache = (
  sessionId: SessionId,
  items: readonly CommentReferenceChipItem[]
): CommentReferenceChipItem[] => {
  const next = [...items];
  if (next.length === 0) {
    sessionCommentReferencesCache.delete(sessionId);
  } else {
    sessionCommentReferencesCache.set(sessionId, next);
  }
  return next;
};

const getSessionVisualAnnotationReferences = (
  sessionId: SessionId
): VisualAnnotationReferenceChipItem[] => [
  ...(sessionVisualAnnotationReferencesCache.get(sessionId) ?? []),
];

const setSessionVisualAnnotationReferencesCache = (
  sessionId: SessionId,
  items: readonly VisualAnnotationReferenceChipItem[]
): VisualAnnotationReferenceChipItem[] => {
  const next = [...items];
  if (next.length === 0) {
    sessionVisualAnnotationReferencesCache.delete(sessionId);
  } else {
    sessionVisualAnnotationReferencesCache.set(sessionId, next);
  }
  return next;
};

const abortPendingFileUploads = (files: readonly PendingFile[]): void => {
  for (const file of files) {
    file.abort?.abort();
  }
};

const getSessionPastedTextDrafts = (sessionId: SessionId): PastedTextDraft[] => [
  ...(sessionPastedTextDraftsCache.get(sessionId) ?? []),
];

const setSessionImageDrafts = (
  sessionId: SessionId,
  images: readonly PendingImage[]
): PendingImage[] => {
  const next = [...images];
  if (next.length === 0) {
    sessionImageDraftsCache.delete(sessionId);
  } else {
    sessionImageDraftsCache.set(sessionId, next);
  }
  return next;
};

const setSessionPastedTextDrafts = (
  sessionId: SessionId,
  drafts: readonly PastedTextDraft[]
): PastedTextDraft[] => {
  const next = [...drafts];
  if (next.length === 0) {
    sessionPastedTextDraftsCache.delete(sessionId);
  } else {
    sessionPastedTextDraftsCache.set(sessionId, next);
  }
  return next;
};

const revokeImagePreviewUrls = (
  images: readonly Pick<PendingImage, 'previewUrl' | 'ownsPreviewUrl' | 'abort'>[]
): void => {
  for (const image of images) {
    image.abort?.abort();
    if (image.ownsPreviewUrl !== false && image.previewUrl) {
      URL.revokeObjectURL(image.previewUrl);
    }
  }
};

export type PendingSendRestoreLimitCheck = { ok: true } | { ok: false; reason: 'images' | 'files' };

export const checkPendingSendRestoreCapacity = (
  sessionId: SessionId,
  draft: Pick<RestoredPendingSendDraft, 'images' | 'files'>
): PendingSendRestoreLimitCheck => {
  if (getSessionImageDrafts(sessionId).length + draft.images.length > SESSION_IMAGE_MAX_COUNT) {
    return { ok: false, reason: 'images' };
  }
  if (getSessionFileDrafts(sessionId).length + draft.files.length > SESSION_FILE_MAX_COUNT) {
    return { ok: false, reason: 'files' };
  }
  return { ok: true };
};

/**
 * Restore a failed pending send directly into the session's in-memory draft
 * caches when the composer is temporarily unmounted (e.g. replaced by a
 * permission card). Existing draft content is preserved after the restored send.
 */
export const restorePendingSendDraftToSessionCaches = (
  sessionId: SessionId,
  draft: RestoredPendingSendDraft
): void => {
  const existingText = sessionDraftsCache.get(sessionId) ?? '';
  const existingMentions = getSessionMentionRanges(sessionId);
  const merged = mergeRestoredTextAndMentions({
    restoredText: draft.text,
    restoredMentions: draft.mentions,
    existingText,
    existingMentions,
  });
  setSessionChatInputTextDraft(sessionId, merged.text);
  setSessionMentionRanges(sessionId, merged.mentions);
  if (draft.images.length > 0) {
    setSessionImageDrafts(sessionId, [...draft.images, ...getSessionImageDrafts(sessionId)]);
  }
  if (draft.files.length > 0) {
    setSessionFileDrafts(sessionId, [...draft.files, ...getSessionFileDrafts(sessionId)]);
  }
  if (draft.commentReferences.length > 0) {
    let nextComments = getSessionCommentReferences(sessionId);
    for (const reference of draft.commentReferences) {
      nextComments = addCommentReferenceItem(nextComments, reference, createLocalFileId).items;
    }
    setSessionCommentReferencesCache(sessionId, nextComments);
  }
  if (draft.visualAnnotationReferences.length > 0) {
    let nextAnnotations = getSessionVisualAnnotationReferences(sessionId);
    for (const reference of draft.visualAnnotationReferences) {
      nextAnnotations = addVisualAnnotationReferenceItem(
        nextAnnotations,
        reference,
        createLocalFileId
      ).items;
    }
    setSessionVisualAnnotationReferencesCache(sessionId, nextAnnotations);
  }
};

/** Evict only in-memory composer draft caches in tests to simulate a cold reload. */
export const evictSessionChatInputMemoryDraftsForTest = (sessionId: SessionId): void => {
  sessionQuoteDraftKeys.delete(sessionId);
  sessionDraftsCache.delete(sessionId);
  sessionPastedTextDraftsCache.delete(sessionId);
  sessionMentionRangesCache.delete(sessionId);
};

/**
 * The draft a composer held when a queued-message edit took it over. Same
 * lifetime as the draft caches: it survives leaving the Session and returns
 * when the edit ends. Comment and annotation chips are component state, so
 * they ride along here too.
 */
type QueueEditDraftStash = {
  text: string | undefined;
  images: PendingImage[];
  files: PendingFile[];
  pastedText: PastedTextDraft[];
  mentions: PersistedMentionRange[];
  comments: CommentReferenceChipItem[];
  annotations: VisualAnnotationReferenceChipItem[];
};
const sessionQueueEditStash = new Map<SessionId, QueueEditDraftStash>();

/**
 * End a queued-message edit's hold on this Session's draft caches.
 * `restore` discards the edit's content (aborting its uploads) and brings back
 * the stashed draft; `keep` turns the edit's content into the ordinary draft,
 * followed by the stashed one. Returns the chips the mounted composer restores.
 */
export const finishQueuedMessageEditDraft = (
  sessionId: SessionId,
  mode: 'restore' | 'keep'
): Pick<QueueEditDraftStash, 'comments' | 'annotations'> | null => {
  const stash = sessionQueueEditStash.get(sessionId);
  if (!stash) return null;
  sessionQueueEditStash.delete(sessionId);
  if (mode === 'restore') {
    revokeImagePreviewUrls(getSessionImageDrafts(sessionId));
    abortPendingFileUploads(getSessionFileDrafts(sessionId));
    setSessionChatInputTextDraft(sessionId, stash.text ?? '');
    setSessionImageDrafts(sessionId, stash.images);
    setSessionFileDrafts(sessionId, stash.files);
    setSessionPastedTextDrafts(sessionId, stash.pastedText);
    setSessionMentionRanges(sessionId, stash.mentions);
    setSessionCommentReferencesCache(sessionId, stash.comments);
    setSessionVisualAnnotationReferencesCache(sessionId, stash.annotations);
    return { comments: stash.comments, annotations: stash.annotations };
  }
  const current = sessionDraftsCache.get(sessionId)?.trim() ?? '';
  const stashed = stash.text?.trim() ?? '';
  // The stashed ranges sit at offsets of a text that now follows another one.
  if (stashed)
    setSessionChatInputTextDraft(sessionId, current ? `${current}\n\n${stashed}` : stashed);
  setSessionImageDrafts(sessionId, [...getSessionImageDrafts(sessionId), ...stash.images]);
  setSessionFileDrafts(sessionId, [...getSessionFileDrafts(sessionId), ...stash.files]);
  setSessionPastedTextDrafts(sessionId, [
    ...getSessionPastedTextDrafts(sessionId),
    ...stash.pastedText,
  ]);
  setSessionCommentReferencesCache(sessionId, [
    ...getSessionCommentReferences(sessionId),
    ...stash.comments,
  ]);
  setSessionVisualAnnotationReferencesCache(sessionId, [
    ...getSessionVisualAnnotationReferences(sessionId),
    ...stash.annotations,
  ]);
  return { comments: stash.comments, annotations: stash.annotations };
};

export const clearSessionChatInputDrafts = (sessionId: SessionId): void => {
  const quoteKey = sessionQuoteDraftKeys.get(sessionId);
  try {
    if (quoteKey) localStorage.removeItem(quoteKey);
  } catch {
    /* Preserve the existing in-memory cleanup. */
  }
  sessionQuoteDraftKeys.delete(sessionId);
  const images = getSessionImageDrafts(sessionId);
  const files = getSessionFileDrafts(sessionId);
  sessionDraftsCache.delete(sessionId);
  sessionImageDraftsCache.delete(sessionId);
  sessionFileDraftsCache.delete(sessionId);
  sessionPastedTextDraftsCache.delete(sessionId);
  sessionCommentReferencesCache.delete(sessionId);
  sessionVisualAnnotationReferencesCache.delete(sessionId);
  // The ranges belong to the text that was just cleared. Left behind, they land
  // on whatever the user types next at the old offsets.
  sessionMentionRangesCache.delete(sessionId);
  revokeImagePreviewUrls(images);
  abortPendingFileUploads(files);
};

const toImageInputBlock = (image: SessionImagePayload): SessionInputBlock => ({
  ...image,
  type: 'image',
});

const toFileInputBlock = (file: SessionFilePayload): SessionInputBlock => ({
  type: 'file',
  fileId: file.fileId,
  fileName: file.fileName,
  mimeType: file.mimeType,
  sizeBytes: file.sizeBytes,
  sha256: file.sha256,
  textPreview: file.textPreview,
  transport: file.transport,
  ...(file.machineId === undefined ? {} : { machineId: file.machineId }),
  uploadedAt: file.uploadedAt,
});

const createLocalFileId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
};

const createLocalImageId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
};

/** A queued message being edited in this composer. */
export type SessionComposerQueueEdit = {
  cid: string;
  /** 1-based position of the row in the queue. */
  position: number;
  /** Images, files and references the edited message still carries. */
  keptBlocks: readonly SessionInputBlock[];
  onRemoveKeptBlock: (index: number) => void;
};

export interface SessionChatInputAreaProps {
  /** The conversation this composer quotes from; its draft's quotes are highlighted there. */
  quoteRoot?: HTMLElement | null;
  onNavigateToQuote?: QuoteSourceNavigator;
  /**
   * Set while a queued message is edited here: Send saves the edit, and the
   * cancel button or Escape ends it without changing the queue.
   */
  queueEdit?: SessionComposerQueueEdit | null;
  onQueueEditDelete?: () => Promise<void>;
  onQueueEditCancel?: () => void;
  /**
   * Keys the explicit Role choice. A queue edit passes its own scope so the
   * Session's unsent choice survives the edit.
   */
  agentRoleSelectionScope?: string;
  /** Claims a one-shot navigation focus request; absent for ordinary session visits. */
  claimNavigationFocus?: () => boolean;
  session: SessionMeta;
  isVisible?: boolean;
  sessionLocalProjectRootPath: string | null;
  isMachineRemoved: boolean;
  isAgentBusy: boolean;
  canStopAgent?: boolean;
  /** True while a stop request for the active turn is still in flight. */
  isStoppingAgent?: boolean;
  /** Expected submission route while the agent is busy, used to label the Send action. */
  busySubmitRoute?: 'queue' | 'guide' | 'interrupt_and_queue' | null;
  /** True when Mod+Shift+Enter can invert the configured busy-send route (queue <-> steer). */
  canInvertBusySubmit?: boolean;
  isExternalHistoryRefreshing?: boolean;
  externalHistorySyncLabel?: string;
  isDark: boolean;
  isEmptyConversation: boolean;
  selectedModeId?: string | null;
  selectedModelId: string | null;
  /** Role identity restored from the latest accepted/queued Turn. */
  durableAgentRoleId?: AgentRoleId | null;
  durableAgentRoleRevision?: number;
  durableAgentRoleSourceTurnKey?: string;
  durableAgentRoleKnownTurnKeys?: readonly string[];
  /** False while this Session's durable document is still hydrating. */
  durableAgentRoleReady?: boolean;
  /** False while the MCP selection still waits on project defaults that are not read. */
  mcpSelectionReady?: boolean;
  mcpDefaultsFailed?: boolean;
  onRetryMcpDefaults?: () => void;
  /** Asks before a send whose selected MCP servers the execution machine cannot use. */
  mcpAttention?: McpSendAttention;
  /** True when the composer run config differs through an unsent user edit. */
  runConfigHasUserEdits?: boolean;
  modeOptions?: AcpSessionSelectOption[];
  modelOptions: AcpSessionSelectOption[];
  /** Subscription limits already resolved from this session's machine Flock data. */
  rateLimits?: MachineRateLimits;
  quotaConfig?: AgentConfigMeta;
  isContextCompacting?: boolean;
  /** Dynamic config option selectors from the agent's configOptions. */
  configOptionSelectors?: AcpConfigOptionSelector[];
  /** Current values for each configOption (configId → value). */
  configOptionValues?: Record<string, AcpConfigOptionValue>;
  /** Whether the session's repo is public (for #mention feature) */
  isRepoPublic?: boolean;
  isRepoLinked?: boolean;
  /** Available slash commands from the ACP agent. */
  availableCommands?: AcpCommandSummary[];
  /** False while this retained composer is hidden behind another session tab. */
  commandsEnabled?: boolean;
  /** Per-turn MCP selection, rendered inside the composer's "+" menu. */
  mcp?: AttachmentAddMenuMcp;
  /**
   * The host owns the gap above the composer (the session page's info bar,
   * which may stack the queue directly on the composer), so skip the spacer.
   */
  hideTopSpacer?: boolean;
  firstTurnPromptPrefix?: string;
  onModeChange?: (value: string) => void;
  onModelChange: (value: string, options?: { preserveUnlisted?: boolean }) => void;
  onConfigOptionChange?: (
    configId: string,
    value: AcpConfigOptionValue,
    options?: { preserveUnlisted?: boolean }
  ) => void;
  onSendMessage: (
    inputBlocks: SessionInputBlock[],
    agentRole: SessionTurnAgentRoleSelection,
    options?: SessionSendMessageOptions
  ) => Promise<boolean>;
  onStop: () => void | Promise<void>;
  /** Restore the archived workspace using the host's existing lifecycle action. */
  onRestoreSession?: () => void | Promise<void>;
  onRemoveQueueItem: (itemId: string) => Promise<void>;
  /** Consolidated agent target and switch state; defaults to locked/unlocked committed session agent. */
  composerAgent?: ComposerAgentState;
  /**
   * Hides Agent Role selection, creation, and Slash Hub role entries (used by
   * Bot chats, which own their own identity and never take on an Agent Role).
   */
  disableAgentRole?: boolean;
  /**
   * Keeps the run-config button visible as read-only info while disabling
   * changes (e.g. non-owner teammates viewing a shared Bot).
   */
  runConfigDisabledReason?: string;
  /**
   * New-Session surfaces may provide complete Role semantics. Existing
   * Sessions omit this and keep the same-agent-type run-config-only behavior.
   */
  agentRoleControl?: SessionAgentRoleControl;
  /** Receives durable Role editor saves owned by a new-Session surface. */
  onAgentRoleSaved?: (role: AgentRole, meta: { created: boolean }) => void;
  initialInputText?: string;
  onInputValueChange?: (value: string) => void;
  /** This session's turns; Up/Down in an empty composer steps through its sent messages. */
  messageHistory?: ConversationView | null;
  disableImageUpload?: boolean;
  /** Called when a comment reference chip is clicked to navigate to the comment */
  onNavigateToComment?: (reference: CommentReferencePayload) => void;
  /** Called whenever comment references currently attached to the input change. */
  onCommentReferencesChange?: (references: CommentReferencePayload[]) => void;
  /** Called whenever visual annotation references currently attached to the input change. */
  onVisualAnnotationReferencesChange?: (references: VisualAnnotationReferencePayload[]) => void;
  /** Called after a send containing visual annotation references is accepted. */
  onVisualAnnotationReferencesSubmitted?: (
    references: VisualAnnotationReferencePayload[]
  ) => void | Promise<void>;
  /** Optional banner rendered above the prompt input (e.g. a reply target chip). */
  replyBanner?: ReactNode;
  /** Optional reply reference forwarded into the submitted turn options. */
  replyTo?: BotReplyRef | null;
  /** Called after an immediate send carrying `replyTo` is accepted. */
  onReplySubmitted?: (submittedReplyTo: BotReplyRef) => void;
  /** Controls which Bots appear in `@` mentions: `'direct'` (own + shared Team Bots) or `'all'` (also colleague Primary Bots). */
  botMentionScope?: import('@lody/shared').BotMentionScope;
  excludeBotId?: import('@lody/shared').BotId | null;
  slashHubSessionActions?: SlashHubSessionActions;
  slashHubCloudMachine?: SlashHubCloudMachinePower;
}

export type SessionTurnAgentRoleSelection = ComposerTurnAgentRoleSelection;

export type SessionSendMessageOptions = {
  attachments?: SessionAttachmentDraft[];
  effectivePrompt?: string;
  /** Swaps the configured busy-send behavior (queue <-> steer) for this send. */
  invertSubmitBehavior?: boolean;
  /**
   * The MCP selection shown when the user pressed send. A send that resolves
   * later dispatches this, not whatever the selection became in between.
   */
  mcpServerIds?: readonly McpServerId[];
  /** Local UI intent; never part of the durable input config. */
  skipMcpOnce?: boolean;
  replyTo?: BotReplyRef;
  /** The user already saw which selected MCP servers cannot load and chose to continue. */
  mcpAttentionAcknowledged?: boolean;
};

export type SessionChatInputAreaHandle = {
  /** Insert a quote at the saved composer caret and return focus to the composer. */
  addMessageQuote: (text: string, source?: QuoteSource) => boolean;
  addDocumentSelection: (selection: DocumentSelection) => boolean;
  setInputText: (text: string) => void;
  focusInput: () => void;
  canOpenSlashHub: () => boolean;
  openSlashHub: () => boolean;
  addCommentReference: (reference: CommentReferencePayload) => boolean;
  toggleCommentReference: (reference: CommentReferencePayload) => boolean;
  addVisualAnnotationReference: (reference: VisualAnnotationReferencePayload) => boolean;
  toggleVisualAnnotationReference: (reference: VisualAnnotationReferencePayload) => boolean;
  handleImageDrop: (files: File[]) => void;
  /** Folders dropped from the OS; each becomes a `@<absolute path>` mention. */
  handleDirectoryDrop: (directories: File[]) => void;
  /**
   * Mention another conversation in this draft. Returns false when nothing was
   * written (archived draft, unknown/own session, already mentioned), so the
   * caller can leave the gesture unacknowledged instead of implying a change.
   */
  insertSessionMention: (
    sessionId: string,
    options?: { at?: number; replaceEnd?: number }
  ) => boolean;
  /** Stash the current draft and load a queued message's text (and optional unsaved attachments) for editing. */
  beginQueueEdit: (
    text: string,
    mentions?: readonly PersistedMentionRange[],
    extra?: Pick<
      RestoredPendingSendDraft,
      'images' | 'files' | 'commentReferences' | 'visualAnnotationReferences'
    >
  ) => void;
  /** End the edit's hold on the draft; see `finishQueuedMessageEditDraft`. */
  finishQueueEdit: (mode: 'restore' | 'keep') => void;
  /** Restore a failed pending send back into the composer for editing. */
  restorePendingSendDraft: (draft: RestoredPendingSendDraft) => boolean;
  /** Role identity committed in the currently rendered composer. */
  getAgentRoleSelection: (
    runConfigOverrides?: ComposerRunConfigOverrides
  ) => SessionTurnAgentRoleSelection;
};

const EMPTY_MODE_OPTIONS: AcpSessionSelectOption[] = [];
const NOOP_MODE_CHANGE = () => {};
const NO_PASTED_TEXT_DRAFTS: PastedTextDraft[] = [];

export const SessionChatInputArea = memo(
  forwardRef<SessionChatInputAreaHandle, SessionChatInputAreaProps>(function SessionChatInputArea(
    {
      session,
      quoteRoot,
      onNavigateToQuote,
      queueEdit = null,
      onQueueEditCancel,
      onQueueEditDelete,
      agentRoleSelectionScope,
      isVisible = true,
      claimNavigationFocus,
      sessionLocalProjectRootPath,
      isMachineRemoved,
      isAgentBusy,
      canStopAgent = false,
      isStoppingAgent = false,
      busySubmitRoute = null,
      canInvertBusySubmit = false,
      isExternalHistoryRefreshing = false,
      externalHistorySyncLabel,
      isDark,
      isEmptyConversation,
      selectedModeId = null,
      selectedModelId,
      durableAgentRoleId,
      durableAgentRoleRevision,
      durableAgentRoleSourceTurnKey,
      durableAgentRoleKnownTurnKeys,
      durableAgentRoleReady,
      mcpSelectionReady,
      mcpDefaultsFailed,
      onRetryMcpDefaults,
      mcpAttention,
      runConfigHasUserEdits,
      modeOptions = EMPTY_MODE_OPTIONS,
      modelOptions,
      rateLimits,
      quotaConfig,
      isContextCompacting = false,
      configOptionSelectors,
      configOptionValues,
      isRepoPublic,
      isRepoLinked,
      availableCommands,
      commandsEnabled = true,
      hideTopSpacer = false,
      firstTurnPromptPrefix,
      mcp,
      onModeChange = NOOP_MODE_CHANGE,
      onModelChange,
      onConfigOptionChange,
      onSendMessage,
      onStop,
      onRestoreSession,
      onRemoveQueueItem: _onRemoveQueueItem,
      composerAgent,
      disableAgentRole = false,
      runConfigDisabledReason,
      agentRoleControl,
      onAgentRoleSaved,
      initialInputText,
      onInputValueChange,
      messageHistory,
      disableImageUpload = false,
      onNavigateToComment,
      onCommentReferencesChange,
      onVisualAnnotationReferencesChange,
      onVisualAnnotationReferencesSubmitted,
      replyBanner = null,
      replyTo = null,
      onReplySubmitted,
      botMentionScope = 'none',
      excludeBotId = null,
      slashHubSessionActions,
      slashHubCloudMachine,
    }: SessionChatInputAreaProps,
    ref: React.ForwardedRef<SessionChatInputAreaHandle>
  ) {
    const { t, i18n } = useTranslation();
    const [restoring, setRestoring] = useState(false);
    const restoringRef = useRef(false);
    const replyToRef = useRef(replyTo);
    replyToRef.current = replyTo;
    const handleRestore = useCallback(async () => {
      if (!onRestoreSession || restoringRef.current) return;
      restoringRef.current = true;
      setRestoring(true);
      try {
        await onRestoreSession();
      } catch (error) {
        console.error('Failed to restore archived conversation', error);
        toast.error(t('archive.restoreFailed', 'Failed to restore conversation.'));
      } finally {
        restoringRef.current = false;
        setRestoring(false);
      }
    }, [onRestoreSession, t]);
    const intlLocale = useMemo(
      () => toIntlLocale(i18n.resolvedLanguage ?? i18n.language),
      [i18n.language, i18n.resolvedLanguage]
    );
    const isMobile = useIsMobile();
    const mobileKeyboardAction = useAtomValue(mobileKeyboardActionAtom);
    const usesMobileKeyboardAction = isMobile || isNativeAppShell();
    const promptEnterKeyHint = resolveMobileKeyboardEnterKeyHint(
      mobileKeyboardAction,
      usesMobileKeyboardAction
    );
    const numberFormatter = useMemo(() => new Intl.NumberFormat(intlLocale), [intlLocale]);
    const workspaceId = useAtomValue(currentWorkspaceIdAtom) as WorkspaceId | null;
    const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
    const storageDraftKey = workspaceId ? conversationQuoteDraftKey(workspaceId, session.id) : null;
    useMemo(() => {
      if (workspaceId) hydrateSessionDraft(workspaceId, session.id);
    }, [workspaceId, session.id]);
    const postHog = usePostHog();
    const isArchived = session.isArchived === true;
    // Scoped by this composer's session id; the hook resolves its machine and
    // workspace and returns null when there is nothing displayable.
    const { text: promptSuggestion, markAnswered: markPromptSuggestionAnswered } =
      useSessionPromptSuggestion(session.id);
    const promptSuggestionRef = useRef({ text: promptSuggestion, markPromptSuggestionAnswered });
    promptSuggestionRef.current = { text: promptSuggestion, markPromptSuggestionAnswered };
    const textareaRef = useRef<ComposerInputElement>(null);
    const quoteCaretRef = useRef<{ sessionId: SessionId; position: number } | null>(null);
    useEffect(() => {
      quoteCaretRef.current = null;
      const input = textareaRef.current;
      if (!input) return undefined;
      const remember = () => {
        quoteCaretRef.current = {
          sessionId: session.id,
          position: getComposerSelection(input).end,
        };
      };
      const select = () => {
        if (input.ownerDocument.activeElement === input) remember();
      };
      input.addEventListener('focus', remember);
      input.addEventListener('blur', remember);
      input.addEventListener('select', select);
      input.addEventListener('input', remember);
      // The mention editor's caret moves without `select`; the document reports it.
      input.ownerDocument.addEventListener('selectionchange', select);
      return () => {
        input.removeEventListener('focus', remember);
        input.removeEventListener('blur', remember);
        input.removeEventListener('select', select);
        input.removeEventListener('input', remember);
        input.ownerDocument.removeEventListener('selectionchange', select);
      };
    }, [session.id]);
    const cancelNavigationDismissal = useRef<(() => void) | undefined>(undefined);
    useLayoutEffect(() => () => cancelNavigationDismissal.current?.(), [session.id]);
    useLayoutEffect(() => {
      if (
        claimNavigationFocus?.() &&
        focusComposerAfterNavigation(textareaRef.current, usesMobileKeyboardAction) &&
        usesMobileKeyboardAction &&
        textareaRef.current
      ) {
        cancelNavigationDismissal.current?.();
        cancelNavigationDismissal.current = dismissComposerKeyboardAfterPaint(textareaRef.current);
      }
    }, [claimNavigationFocus, usesMobileKeyboardAction]);
    const resolvedComposerAgent: ComposerAgentState = composerAgent ?? {
      target: {
        agentConfigId: session.agentConfigId,
        cliType: session.cliType,
        agentType: session.agentType,
      },
      mode: { kind: isEmptyConversation ? 'unlocked' : 'locked' },
    };
    const activeAgentConfigId = resolvedComposerAgent.target.agentConfigId ?? session.agentConfigId;
    const activeCliType = resolvedComposerAgent.target.cliType;
    const activeAgentType = resolvedComposerAgent.target.agentType;
    const effectiveQuotaConfig = resolvedComposerAgent.target.agentConfig ?? quotaConfig;
    const targetAgentConfigId = composerAgent
      ? composerAgent.target.agentConfigId
      : session.agentConfigId;
    const showCodexResetForecast = canShowCodexResetForecast({
      cliType: activeCliType,
      agentType: activeAgentType,
      agentConfigId: targetAgentConfigId,
      config: effectiveQuotaConfig,
    });
    const resolvedAgentLockMode: AgentLockMode = resolvedComposerAgent.mode.kind;
    const resolvedOnAgentConfigChange =
      resolvedComposerAgent.mode.kind !== 'locked'
        ? resolvedComposerAgent.mode.onSelectAgent
        : undefined;
    const pendingAgentSwitch =
      resolvedComposerAgent.mode.kind === 'switch-only'
        ? resolvedComposerAgent.mode.pendingSwitch
        : null;
    const composerAgentModeRef = useLatestRef(resolvedComposerAgent.mode);
    const permissionDefault = useAgentPermissionDefault(activeAgentConfigId);
    const agentRoleTurnSelectionRef = useRef<SessionTurnAgentRoleSelection>(undefined);
    const selectedAgentRoleRef = useRef<AgentRole | undefined>(undefined);
    /** Readable Roles, for attributing accepted `@Role` mentions in analytics. */
    const workspaceAgentRolesRef = useRef<readonly AgentRole[]>([]);
    const agentRoleRunConfigRef = useRef({
      modeId: selectedModeId,
      modelId: selectedModelId,
      configOptionValues: configOptionValues ?? {},
    });
    const attachmentInputRef = useRef<HTMLInputElement>(null);
    const activeSessionIdRef = useRef(session.id);
    activeSessionIdRef.current = session.id;
    const [pendingImages, setPendingImages] = useState<PendingImage[]>(() =>
      getSessionImageDrafts(session.id)
    );
    const [pendingFiles, setPendingFiles] = useState<PendingFile[]>(() =>
      getSessionFileDrafts(session.id)
    );
    const [pastedTextDrafts, setPastedTextDrafts] = useState<PastedTextDraft[]>(() =>
      getSessionPastedTextDrafts(session.id)
    );
    const [commentReferences, setCommentReferences] = useState<CommentReferenceChipItem[]>(() =>
      getSessionCommentReferences(session.id)
    );
    const commentReferencesRef = useRef<CommentReferenceChipItem[]>(commentReferences);
    const commentRefIdCounter = useRef(0);
    const [visualAnnotationReferences, setVisualAnnotationReferences] = useState<
      VisualAnnotationReferenceChipItem[]
    >(() => getSessionVisualAnnotationReferences(session.id));
    const visualAnnotationReferencesRef = useRef<VisualAnnotationReferenceChipItem[]>(
      visualAnnotationReferences
    );
    const visualAnnotationRefIdCounter = useRef(0);

    const publishCommentReferences = useCallback(
      (items: CommentReferenceChipItem[]) => {
        const next = setSessionCommentReferencesCache(session.id, items);
        commentReferencesRef.current = next;
        setCommentReferences(next);
        onCommentReferencesChange?.(next.map((item) => item.reference));
      },
      [onCommentReferencesChange, session.id]
    );

    const createCommentReferenceLocalId = useCallback(
      () => `cref-${++commentRefIdCounter.current}`,
      []
    );

    const publishVisualAnnotationReferences = useCallback(
      (items: VisualAnnotationReferenceChipItem[]) => {
        const next = setSessionVisualAnnotationReferencesCache(session.id, items);
        visualAnnotationReferencesRef.current = next;
        setVisualAnnotationReferences(next);
        onVisualAnnotationReferencesChange?.(next.map((item) => item.reference));
      },
      [onVisualAnnotationReferencesChange, session.id]
    );

    const createVisualAnnotationReferenceLocalId = useCallback(
      () => `vref-${++visualAnnotationRefIdCounter.current}`,
      []
    );

    const addCommentReference = useCallback(
      (reference: CommentReferencePayload) => {
        if (isArchived) {
          return false;
        }
        const result = addCommentReferenceItem(
          commentReferencesRef.current,
          reference,
          createCommentReferenceLocalId
        );
        if (result.changed) {
          publishCommentReferences(result.items);
        }
        return result.selected;
      },
      [createCommentReferenceLocalId, isArchived, publishCommentReferences]
    );

    const toggleCommentReference = useCallback(
      (reference: CommentReferencePayload) => {
        if (isArchived) {
          return false;
        }
        const result = toggleCommentReferenceItem(
          commentReferencesRef.current,
          reference,
          createCommentReferenceLocalId
        );
        publishCommentReferences(result.items);
        return result.selected;
      },
      [createCommentReferenceLocalId, isArchived, publishCommentReferences]
    );

    const removeCommentReference = useCallback(
      (localId: string) => {
        publishCommentReferences(
          commentReferencesRef.current.filter((item) => item.localId !== localId)
        );
      },
      [publishCommentReferences]
    );

    const addVisualAnnotationReference = useCallback(
      (reference: VisualAnnotationReferencePayload) => {
        if (isArchived) {
          return false;
        }
        const result = addVisualAnnotationReferenceItem(
          visualAnnotationReferencesRef.current,
          reference,
          createVisualAnnotationReferenceLocalId
        );
        if (result.changed) {
          publishVisualAnnotationReferences(result.items);
        }
        return result.selected;
      },
      [createVisualAnnotationReferenceLocalId, isArchived, publishVisualAnnotationReferences]
    );

    const toggleVisualAnnotationReference = useCallback(
      (reference: VisualAnnotationReferencePayload) => {
        if (isArchived) {
          return false;
        }
        const result = toggleVisualAnnotationReferenceItem(
          visualAnnotationReferencesRef.current,
          reference,
          createVisualAnnotationReferenceLocalId
        );
        publishVisualAnnotationReferences(result.items);
        return result.selected;
      },
      [createVisualAnnotationReferenceLocalId, isArchived, publishVisualAnnotationReferences]
    );

    const removeVisualAnnotationReference = useCallback(
      (localId: string) => {
        publishVisualAnnotationReferences(
          visualAnnotationReferencesRef.current.filter((item) => item.localId !== localId)
        );
      },
      [publishVisualAnnotationReferences]
    );

    const imageCountLimitLabel = t(
      'sessions.imageCountLimit',
      'At most {{count}} images are allowed',
      { count: SESSION_IMAGE_MAX_COUNT }
    );
    const imageSelectionSkippedLabel = t(
      'sessions.imageSelectionSkipped',
      'Some images were not added'
    );
    const showImageSelectionIssues = useCallback(
      (issues: string[]) => {
        if (issues.length === 0) {
          return;
        }

        const uniqueIssues = Array.from(new Set(issues));
        if (uniqueIssues.length === 1) {
          const [issue] = uniqueIssues;
          if (issue) {
            toast.error(issue);
          }
          return;
        }

        toast.error(imageSelectionSkippedLabel, {
          description: uniqueIssues.join(' · '),
        });
      },
      [imageSelectionSkippedLabel]
    );
    const sessionProjectKind =
      session.project?.kind === 'local'
        ? 'local'
        : session.project?.kind === 'gitlab'
          ? 'gitlab'
          : session.project?.kind === 'github' || session.repoFullName
            ? 'github'
            : null;
    const sessionLocalProjectId =
      session.project?.kind === 'local' ? session.project.localProjectId : null;

    // Use local state with cache sync for draft persistence
    const [userInput, setUserInputState] = useState(
      () => sessionDraftsCache.get(session.id) ?? initialInputText ?? ''
    );
    useEffect(() => {
      if (!workspaceId) return;
      composerDraftChanged(workspaceId, session, userInput.trim().length > 0);
    }, [session, userInput, workspaceId]);
    // The visible draft can move into an in-flight submission immediately while
    // its actual state stays intact until the durable writer accepts it. A
    // rejected send simply reveals the preserved draft again.
    const { submissionPending, beginSubmission } = useComposerSubmission(session.id, textareaRef);
    const visiblePastedTextDrafts = submissionPending ? NO_PASTED_TEXT_DRAFTS : pastedTextDrafts;
    useDraftQuoteHighlights(isVisible ? quoteRoot : null, visiblePastedTextDrafts);
    const expandPromptMentionsRef = useRef<
      (args: MentionPromptExpansionArgs) => ExpandedMentionPrompt
    >(({ text }) => ({ text }));
    // Committed mention ranges, kept for the before-send rewrite. `@path` and
    // `#123` survive into the sent text unchanged, so the range is the only
    // record that the region was ever a mention.
    /**
     * A ref, not state, and the only copy the send path reads.
     *
     * It was state as well, which gave `sendMessage` a second source to close
     * over and get wrong two ways: the closure did not list it as a dependency,
     * so restoring a draft — where the ranges change but the text does not —
     * refreshed nothing and sent the pre-restore ranges; and switching sessions
     * reset the persisted seed without resetting it, so one session's ranges
     * could ride along into another's message. A ref has neither failure: it is
     * current by construction and costs `sendMessage` no re-creation, matching
     * `expandPromptMentionsRef` beside it.
     */
    const mentionRangesRef = useRef<MentionRange[]>([]);
    const { machine: quotaMachine } = useResolvedMachineMeta(session.machineId);
    const quoteMachineRef = useLatestRef(quotaMachine);
    const scheduled = useScheduledMessage(session, quotaMachine);
    // The hook returns fresh closures each render; keep sendMessage stable while typing.
    const scheduledSaveRef = useLatestRef(scheduled.save);
    const refreshQuota = useProviderQuotaRefresh(
      session.machineId,
      activeAgentConfigId,
      isVisible &&
        !!effectiveQuotaConfig &&
        !!activeAgentConfigId &&
        quotaMachine?.acpCapabilities?.[activeAgentConfigId]?.rateLimits?.query === true &&
        canShowSubscriptionRateLimits({
          cliType: effectiveQuotaConfig.cliType,
          agentType: effectiveQuotaConfig.agentType,
          config: effectiveQuotaConfig,
          capability: quotaMachine?.acpCapabilities?.[activeAgentConfigId]?.rateLimits,
        })
    );
    // Handle into the composer's mention machinery, for mentions that originate
    // outside it (a sidebar session dropped on the conversation).
    const mentionActionsRef = useRef<CombinedMentionTextareaHandle | null>(null);
    const [persistedMentionRanges, setPersistedMentionRanges] = useState<PersistedMentionRange[]>(
      () => getSessionMentionRanges(session.id)
    );
    const [draftMentionRevision, setDraftMentionRevision] = useState(0);
    const handleMentionRangesChange = useCallback(
      (ranges: MentionRange[]) => {
        if (submissionPending) return;
        mentionRangesRef.current = ranges;
        const next = toPersistedMentionRanges(ranges);
        if (!arePersistedMentionRangesEqual(getSessionMentionRanges(session.id), next)) {
          setSessionMentionRanges(session.id, next);
          setDraftMentionRevision((revision) => revision + 1);
        }
        if (next.length === 0) {
          setPersistedMentionRanges((current) => (current.length === 0 ? current : []));
        }
      },
      [session.id, submissionPending]
    );
    useEffect(() => {
      if (submissionPending)
        setPersistedMentionRanges((current) => {
          const next = getSessionMentionRanges(session.id);
          return arePersistedMentionRangesEqual(current, next) ? current : next;
        });
    }, [session.id, submissionPending]);

    const [prevSessionId, setPrevSessionId] = useState(session.id);
    const [hydratedDraftKey, setHydratedDraftKey] = useState<string | null>(storageDraftKey);
    if (prevSessionId !== session.id) {
      setPrevSessionId(session.id);
      setHydratedDraftKey(storageDraftKey);
      const cached = sessionDraftsCache.get(session.id) ?? initialInputText ?? '';
      setUserInputState(cached);
      setPendingImages(getSessionImageDrafts(session.id));
      setPendingFiles(getSessionFileDrafts(session.id));
      setPastedTextDrafts(getSessionPastedTextDrafts(session.id));
      setPersistedMentionRanges(getSessionMentionRanges(session.id));
      setDraftMentionRevision(0);
      mentionRangesRef.current = [];
      const cachedComments = getSessionCommentReferences(session.id);
      commentReferencesRef.current = cachedComments;
      setCommentReferences(cachedComments);
      const cachedAnnotations = getSessionVisualAnnotationReferences(session.id);
      visualAnnotationReferencesRef.current = cachedAnnotations;
      setVisualAnnotationReferences(cachedAnnotations);
    } else if (storageDraftKey && hydratedDraftKey !== storageDraftKey) {
      setHydratedDraftKey(storageDraftKey);
      if (
        (userInput === '' || userInput === (initialInputText ?? '')) &&
        pastedTextDrafts.length === 0 &&
        sessionDraftsCache.has(session.id)
      ) {
        setUserInputState(sessionDraftsCache.get(session.id) ?? '');
        setPastedTextDrafts(getSessionPastedTextDrafts(session.id));
        setPersistedMentionRanges(getSessionMentionRanges(session.id));
        setDraftMentionRevision((revision) => revision + 1);
      }
    }

    useEffect(() => {
      onCommentReferencesChange?.(commentReferencesRef.current.map((item) => item.reference));
      onVisualAnnotationReferencesChange?.(
        visualAnnotationReferencesRef.current.map((item) => item.reference)
      );
    }, [onCommentReferencesChange, onVisualAnnotationReferencesChange, session.id]);

    // Update both state and cache - use session.id from props (safe: callbacks
    // are re-created when session.id changes, so stale closures from a previous
    // session cannot write into the new session's cache entry)
    const setUserInput = useCallback(
      (value: string) => {
        setUserInputState(value);
        onInputValueChange?.(value);
        setSessionChatInputTextDraft(session.id, value);
      },
      [onInputValueChange, session.id]
    );

    const clearInput = useCallback(() => {
      setUserInput('');
      // Retire the accepted draft's hydration seed as well as its visible text.
      mentionRangesRef.current = [];
      setSessionMentionRanges(session.id, []);
      setPersistedMentionRanges([]);
      setDraftMentionRevision((revision) => revision + 1);
    }, [session.id, setUserInput]);

    const quoteStorageWarning = useRef<string | null>(null);
    const draftPersistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const pendingQuoteDraftSaveRef = useRef<{
      key: string;
      sessionId: SessionId;
      userInput: string;
      pastedTextDrafts: PastedTextDraft[];
    } | null>(null);
    const flushPendingQuoteDraftSave = useCallback(() => {
      if (draftPersistTimerRef.current !== null) {
        clearTimeout(draftPersistTimerRef.current);
        draftPersistTimerRef.current = null;
      }
      const pending = pendingQuoteDraftSaveRef.current;
      if (!pending) return;
      pendingQuoteDraftSaveRef.current = null;
      if (sessionQueueEditStash.has(pending.sessionId)) return;
      let saved = false;
      try {
        saved = saveConversationQuoteDraft(
          localStorage,
          pending.key,
          pending.userInput,
          pending.pastedTextDrafts,
          getSessionMentionRanges(pending.sessionId)
        );
      } catch {
        /* No browser storage. */
      }
      if (
        !saved &&
        pending.pastedTextDrafts.some((draft) => draft.kind === 'message_quote') &&
        quoteStorageWarning.current !== pending.key
      ) {
        quoteStorageWarning.current = pending.key;
        toast.error(
          t(
            'composer.messageQuoteDraftStorageFailed',
            'This quote draft could not be saved on this device. Copy or send it before closing.'
          )
        );
      }
    }, [t]);

    useEffect(() => {
      if (typeof window === 'undefined') return () => flushPendingQuoteDraftSave();
      window.addEventListener('pagehide', flushPendingQuoteDraftSave);
      return () => {
        window.removeEventListener('pagehide', flushPendingQuoteDraftSave);
        flushPendingQuoteDraftSave();
      };
    }, [flushPendingQuoteDraftSave]);

    useEffect(() => {
      const nextKey = workspaceId ? conversationQuoteDraftKey(workspaceId, session.id) : null;
      if (pendingQuoteDraftSaveRef.current && pendingQuoteDraftSaveRef.current.key !== nextKey) {
        flushPendingQuoteDraftSave();
      }
      if (!nextKey) return undefined;
      // An edit's text is not the Session's draft; the stored draft stays as it was.
      if (sessionQueueEditStash.has(session.id)) return undefined;
      pendingQuoteDraftSaveRef.current = {
        key: nextKey,
        sessionId: session.id,
        userInput,
        pastedTextDrafts,
      };
      // Clearing a draft (including post-send retirement) writes immediately so a
      // quick reload never resurrects a submitted message.
      if (userInput === '' && pastedTextDrafts.length === 0) {
        flushPendingQuoteDraftSave();
        return undefined;
      }
      if (draftPersistTimerRef.current !== null) {
        clearTimeout(draftPersistTimerRef.current);
      }
      draftPersistTimerRef.current = setTimeout(() => {
        flushPendingQuoteDraftSave();
      }, DRAFT_PERSIST_DEBOUNCE_MS);
      return () => {
        if (draftPersistTimerRef.current !== null) {
          clearTimeout(draftPersistTimerRef.current);
          draftPersistTimerRef.current = null;
        }
      };
    }, [
      draftMentionRevision,
      flushPendingQuoteDraftSave,
      pastedTextDrafts,
      session.id,
      userInput,
      workspaceId,
    ]);

    const clearPendingImages = useCallback(() => {
      const images = getSessionImageDrafts(session.id);
      sessionImageDraftsCache.delete(session.id);
      revokeImagePreviewUrls(images);
      if (activeSessionIdRef.current === session.id) {
        setPendingImages([]);
      }
    }, [session.id]);

    const updatePendingImagesForSession = useCallback(
      (
        targetSessionId: SessionId,
        updater: (images: readonly PendingImage[]) => PendingImage[]
      ) => {
        const next = setSessionImageDrafts(
          targetSessionId,
          updater(getSessionImageDrafts(targetSessionId))
        );
        if (activeSessionIdRef.current === targetSessionId) {
          setPendingImages(next);
        }
        return next;
      },
      []
    );

    const clearPendingFiles = useCallback(() => {
      const files = getSessionFileDrafts(session.id);
      sessionFileDraftsCache.delete(session.id);
      abortPendingFileUploads(files);
      if (activeSessionIdRef.current === session.id) {
        setPendingFiles([]);
      }
    }, [session.id]);

    const updatePendingFilesForSession = useCallback(
      (targetSessionId: SessionId, updater: (files: readonly PendingFile[]) => PendingFile[]) => {
        const next = setSessionFileDrafts(
          targetSessionId,
          updater(getSessionFileDrafts(targetSessionId))
        );
        if (activeSessionIdRef.current === targetSessionId) {
          setPendingFiles(next);
        }
        return next;
      },
      []
    );

    const updatePendingFile = useCallback(
      (
        targetSessionId: SessionId,
        localId: string,
        updater: (file: PendingFile) => PendingFile
      ) => {
        updatePendingFilesForSession(targetSessionId, (prev) =>
          prev.map((file) => (file.localId === localId ? updater(file) : file))
        );
      },
      [updatePendingFilesForSession]
    );

    const updatePastedTextDraftsForSession = useCallback(
      (
        targetSessionId: SessionId,
        updater: (drafts: readonly PastedTextDraft[]) => PastedTextDraft[]
      ) => {
        const next = setSessionPastedTextDrafts(
          targetSessionId,
          updater(getSessionPastedTextDrafts(targetSessionId))
        );
        if (activeSessionIdRef.current === targetSessionId) {
          setPastedTextDrafts(next);
        }
        return next;
      },
      []
    );
    const [imageMarkup, setImageMarkup] = useState<{
      sessionId: SessionId;
      id: string;
      file: File;
    } | null>(null);
    useEffect(() => {
      if (
        imageMarkup &&
        (imageMarkup.sessionId !== session.id ||
          !pendingImages.some(
            (image) => image.localId === imageMarkup.id && image.file === imageMarkup.file
          ))
      )
        setImageMarkup(null);
    }, [session.id, pendingImages, imageMarkup]);
    const setInputText = useCallback(
      (value: string) => {
        if (isArchived) {
          return;
        }
        setUserInput(value);
        updatePastedTextDraftsForSession(session.id, () => []);
        mentionRangesRef.current = [];
        setSessionMentionRanges(session.id, []);
        setPersistedMentionRanges([]);
        setDraftMentionRevision((revision) => revision + 1);
      },
      [isArchived, session.id, setUserInput, updatePastedTextDraftsForSession]
    );

    const updatePendingImage = useCallback(
      (
        targetSessionId: SessionId,
        localId: string,
        updater: (image: PendingImage) => PendingImage
      ) => {
        updatePendingImagesForSession(targetSessionId, (prev) =>
          prev.map((image) => (image.localId === localId ? updater(image) : image))
        );
      },
      [updatePendingImagesForSession]
    );

    /** Enqueue a batch of non-image (or oversize-image) files as attachments. */
    const enqueueFileAttachments = useCallback(
      (files: File[], source?: ComposerAttachmentAddSource) => {
        if (isArchived || files.length === 0) {
          return;
        }
        const issues: string[] = [];
        const nextEntries: PendingFile[] = [];
        let currentCount = getSessionFileDrafts(session.id).length;
        for (const file of files) {
          if (currentCount >= SESSION_FILE_MAX_COUNT) {
            issues.push(
              t('sessions.fileCountLimit', 'At most {{count}} files are allowed', {
                count: SESSION_FILE_MAX_COUNT,
              })
            );
            continue;
          }
          const validationError = validateSessionFile(file);
          if (validationError) {
            issues.push(
              validationError === 'empty'
                ? t('sessions.fileEmpty', 'File is empty: {{name}}', { name: file.name })
                : t('sessions.fileTooLarge', 'File must be \u2264 {{max}}MB: {{name}}', {
                    max: SESSION_FILE_MAX_SIZE_MB,
                    name: file.name,
                  })
            );
            continue;
          }
          nextEntries.push({
            localId: createLocalFileId(),
            file,
            source,
            status: 'draft',
            progress: 0,
          });
          currentCount += 1;
        }
        if (issues.length > 0) {
          toast.error(issues[0]!);
        }
        if (nextEntries.length === 0) {
          return;
        }
        updatePendingFilesForSession(session.id, (prev) => [...prev, ...nextEntries]);
      },
      [isArchived, session.id, t, updatePendingFilesForSession]
    );

    const appendPluginDraft = useCallback(
      (item: DraftItem) => {
        if (item.kind === 'attachment')
          enqueueFileAttachments([pluginAttachmentFile(item.snapshot)]);
        else setUserInput((sessionDraftsCache.get(session.id) ?? userInput) + item.text);
      },
      [enqueueFileAttachments, session.id, userInput, setUserInput]
    );
    useEffect(() => {
      if (workspaceId && !isArchived)
        return registerPluginDraftComposer(workspaceId, session.id, appendPluginDraft);
    }, [workspaceId, isArchived, session.id, appendPluginDraft]);
    const handleAddFiles = useCallback(
      (files: File[], source: 'file_input' | 'electron_picker' | 'paste' | 'drop') => {
        if (isArchived) {
          return;
        }
        if (files.length === 0) {
          return;
        }

        const nextEntries: PendingImage[] = [];
        // Oversize images (>5 MiB) auto-degrade to file attachments rather than
        // being rejected (decision #2); they're collected and routed below.
        const oversizeImageFiles: File[] = [];
        const issues: string[] = [];
        let invalidCount = 0;
        let currentCount = pendingImages.length;

        for (const file of files) {
          if (currentCount >= SESSION_IMAGE_MAX_COUNT) {
            issues.push(imageCountLimitLabel);
            continue;
          }

          const mimeType = file.type.trim().toLowerCase();
          const isImage = mimeType.startsWith('image/');
          if (isImage && file.size > getSessionImageDraftMaxBytes(mimeType)) {
            oversizeImageFiles.push(file);
            continue;
          }

          const validationError = validateSessionImageDraftFile(file);
          if (validationError) {
            invalidCount += 1;
            issues.push(validationError);
            continue;
          }

          const entry: PendingImage = {
            localId: createLocalImageId(),
            previewUrl: URL.createObjectURL(file),
            file,
            source: source === 'paste' || source === 'drop' ? source : 'picker',
            status: 'draft',
            progress: 0,
          };
          nextEntries.push(entry);
          currentCount += 1;
        }

        if (oversizeImageFiles.length > 0) {
          toast.info(
            t(
              'sessions.imageDegradedToFile',
              '{{count}} large image(s) were added as file attachments',
              { count: oversizeImageFiles.length }
            )
          );
          enqueueFileAttachments(
            oversizeImageFiles,
            source === 'paste' || source === 'drop' ? source : 'picker'
          );
        }

        if (nextEntries.length === 0) {
          capturePostHogEvent(postHog, 'session/image_files_selected', {
            entrypoint: 'session_chat',
            source,
            workspace_id: workspaceId ?? null,
            session_id: session.id,
            project_kind: sessionProjectKind,
            local_project_id: sessionLocalProjectId,
            requested_count: files.length,
            accepted_count: 0,
            invalid_count: invalidCount,
            skipped_by_limit: issues.includes(imageCountLimitLabel),
            pending_image_count_before: pendingImages.length,
          });
          showImageSelectionIssues(issues);
          return;
        }

        showImageSelectionIssues(issues);

        capturePostHogEvent(postHog, 'session/image_files_selected', {
          entrypoint: 'session_chat',
          source,
          workspace_id: workspaceId ?? null,
          session_id: session.id,
          project_kind: sessionProjectKind,
          local_project_id: sessionLocalProjectId,
          requested_count: files.length,
          accepted_count: nextEntries.length,
          invalid_count: invalidCount,
          skipped_by_limit: issues.includes(imageCountLimitLabel),
          pending_image_count_before: pendingImages.length,
        });
        updatePendingImagesForSession(session.id, (prev) => [...prev, ...nextEntries]);
      },
      [
        enqueueFileAttachments,
        imageCountLimitLabel,
        isArchived,
        pendingImages.length,
        postHog,
        session.id,
        sessionLocalProjectId,
        sessionProjectKind,
        showImageSelectionIssues,
        t,
        updatePendingImagesForSession,
        workspaceId,
      ]
    );

    const handleRemoveImage = useCallback(
      (localId: string) => {
        if (isArchived) {
          return;
        }
        const target = getSessionImageDrafts(session.id).find((item) => item.localId === localId);
        if (target) {
          capturePostHogEvent(postHog, 'session/image_draft_removed', {
            entrypoint: 'session_chat',
            workspace_id: workspaceId ?? null,
            session_id: session.id,
            project_kind: sessionProjectKind,
            local_project_id: sessionLocalProjectId,
            status: target.status,
          });
        }
        updatePendingImagesForSession(session.id, (prev) => {
          if (target) {
            revokeImagePreviewUrls([target]);
          }
          return prev.filter((item) => item.localId !== localId);
        });
      },
      [
        isArchived,
        postHog,
        session.id,
        sessionLocalProjectId,
        sessionProjectKind,
        updatePendingImagesForSession,
        workspaceId,
      ]
    );

    const handleRetryImage = useCallback(
      (localId: string) => {
        if (isArchived) {
          return;
        }
        const target = pendingImages.find((image) => image.localId === localId);
        if (!target) {
          return;
        }
        capturePostHogEvent(postHog, 'session/image_upload_retry_requested', {
          entrypoint: 'session_chat',
          workspace_id: workspaceId ?? null,
          session_id: session.id,
          project_kind: sessionProjectKind,
          local_project_id: sessionLocalProjectId,
          total_size_bytes: target.file.size,
        });
        updatePendingImage(session.id, localId, (item) => ({
          ...item,
          status: 'draft',
          error: undefined,
        }));
      },
      [
        updatePendingImage,
        isArchived,
        pendingImages,
        postHog,
        session.id,
        sessionLocalProjectId,
        sessionProjectKind,
        workspaceId,
      ]
    );

    const handleAttachmentInputChange = useCallback(
      (event: React.ChangeEvent<HTMLInputElement>) => {
        const files = Array.from(event.target.files ?? []);
        if (files.length > 0) {
          const { images: selectedImages, attachments: selectedAttachments } =
            splitImageAndFileAttachments(files);
          const images = disableImageUpload ? [] : selectedImages;
          const attachments = disableImageUpload ? files : selectedAttachments;
          if (images.length > 0) {
            handleAddFiles(images, 'file_input');
          }
          if (attachments.length > 0) {
            enqueueFileAttachments(attachments, 'picker');
          }
        }
        event.target.value = '';
      },
      [disableImageUpload, enqueueFileAttachments, handleAddFiles]
    );

    const handleAttachmentAddClick = useCallback(() => {
      if (isArchived) {
        return;
      }
      attachmentInputRef.current?.click();
    }, [isArchived]);

    const handleRemoveFile = useCallback(
      (localId: string) => {
        if (isArchived) {
          return;
        }
        updatePendingFilesForSession(session.id, (prev) => {
          const target = prev.find((file) => file.localId === localId);
          target?.abort?.abort();
          return prev.filter((file) => file.localId !== localId);
        });
      },
      [isArchived, session.id, updatePendingFilesForSession]
    );

    const handleRetryFile = useCallback(
      (localId: string) => {
        if (isArchived) {
          return;
        }
        const target = getSessionFileDrafts(session.id).find((file) => file.localId === localId);
        if (!target) {
          return;
        }
        updatePendingFile(session.id, localId, (item) => ({
          ...item,
          status: 'draft',
          error: undefined,
        }));
      },
      [isArchived, session.id, updatePendingFile]
    );

    const insertLargePastedTextAtSelection = useCallback(
      (
        text: string,
        options?: {
          label: string;
          append?: boolean;
          kind?: 'message_quote';
          source?: QuoteSource;
        }
      ) => {
        if (isArchived) {
          return false;
        }
        const normalizedText =
          options?.kind === 'message_quote'
            ? normalizePastedTextDraft(text)
            : normalizePastedTextDraft(text).trim();
        if (!normalizedText.trim()) {
          return false;
        }

        const rawValue = textareaRef.current ? getComposerText(textareaRef.current) : userInput;
        // A quote is spliced against the input's own value, so it takes no
        // separator that the textarea would not also receive.
        const appendPrefix =
          options?.append &&
          options.kind !== 'message_quote' &&
          rawValue &&
          !rawValue.endsWith('\n\n')
            ? '\n\n'
            : '';
        const currentValue = appendPrefix ? `${rawValue}${appendPrefix}` : rawValue;
        const selectionStart = options?.append
          ? currentValue.length
          : options?.kind === 'message_quote'
            ? // While the composer has focus its caret is live; once focus left
              // for the conversation, the caret it last had is remembered.
              textareaRef.current &&
              textareaRef.current.ownerDocument.activeElement === textareaRef.current
              ? getComposerSelection(textareaRef.current).end
              : quoteCaretRef.current?.sessionId === session.id
                ? quoteCaretRef.current.position
                : currentValue.length
            : textareaRef.current
              ? getComposerSelection(textareaRef.current).start
              : null;
        const selectionEnd = options?.append
          ? currentValue.length
          : options?.kind === 'message_quote'
            ? selectionStart
            : textareaRef.current
              ? getComposerSelection(textareaRef.current).end
              : null;
        const result = insertPastedTextDraft({
          currentValue,
          drafts: getSessionPastedTextDrafts(session.id),
          pastedText: normalizedText,
          displayText: wrapPastedTextChipLabel(
            options?.label ??
              t('composer.pastedTextInlineLabel', '[Pasted {{charCount}} chars]', {
                charCount: numberFormatter.format(getPastedTextCharacterCount(normalizedText)),
              })
          ),
          selectionStart,
          selectionEnd,
          kind: options?.kind,
          source: options?.source,
        });

        if (!result) {
          return false;
        }

        const editEnd = Math.max(
          result.draft.start,
          Math.min(selectionEnd ?? result.draft.start, currentValue.length)
        );
        const insertedInEditor = Boolean(
          mentionActionsRef.current?.insertExternalMention({
            text: result.draft.displayText,
            id: result.draft.id,
            at: appendPrefix ? rawValue.length : result.draft.start,
            replaceEnd: appendPrefix ? rawValue.length : editEnd,
            prefix: appendPrefix || undefined,
            suffix: result.suffix || undefined,
            meta: toPastedTextMentionMeta(result.draft),
          })
        );
        if (options?.kind === 'message_quote') {
          if (!insertedInEditor) return false;
          quoteCaretRef.current = {
            sessionId: session.id,
            position: result.caret,
          };
        } else if (!insertedInEditor) {
          setUserInput(result.nextValue);
          updatePastedTextDraftsForSession(session.id, () => result.nextDrafts);
        }

        requestAnimationFrame(() => {
          if (
            activeSessionIdRef.current !== session.id ||
            !textareaRef.current ||
            getComposerText(textareaRef.current) !== result.nextValue
          )
            return;
          textareaRef.current.focus({ preventScroll: true });
          setComposerSelection(textareaRef.current, result.caret, result.caret);
        });

        return true;
      },
      [
        isArchived,
        numberFormatter,
        session.id,
        setUserInput,
        t,
        updatePastedTextDraftsForSession,
        userInput,
      ]
    );
    const attachPastedFiles = useCallback(
      (files: File[]) => {
        // Images route through the image path (which auto-degrades oversize
        // ones); everything else is a file attachment.
        const { images: pastedImages, attachments: pastedAttachments } =
          splitImageAndFileAttachments(files);
        const images = disableImageUpload ? [] : pastedImages;
        const attachments = disableImageUpload ? files : pastedAttachments;
        if (images.length > 0) {
          handleAddFiles(images, 'paste');
        }
        if (attachments.length > 0) {
          enqueueFileAttachments(attachments, 'paste');
        }
      },
      [disableImageUpload, enqueueFileAttachments, handleAddFiles]
    );
    const insertSessionMention = useCallback(
      (sessionId: string, options?: { at?: number; replaceEnd?: number }) => {
        if (isArchived) {
          return false;
        }
        return mentionActionsRef.current?.insertSessionMention(sessionId, options) ?? false;
      },
      [isArchived]
    );
    const handlePaste = useCallback(
      (event: React.ClipboardEvent<ComposerInputElement>) => {
        if (isArchived) {
          return;
        }
        const text = event.clipboardData.getData('text/plain');

        // Cmd/Ctrl+Shift+V keeps a conversation URL as a plain link.
        const sessionUrl = text
          ? readPastedWorkspaceSessionLink(text, { workspaceId, workspaceSlug })
          : null;
        if (sessionUrl) {
          if (isPlainLinkPasteShortcut(event)) {
            capturePostHogEvent(postHog, 'mention/session_link_pasted', {
              converted: false,
              surface: 'session_chat',
            });
          } else {
            const target = event.currentTarget;
            const { start: at, end: replaceEnd } = getComposerSelection(target);
            if (insertSessionMention(sessionUrl.sessionId, { at, replaceEnd })) {
              capturePostHogEvent(postHog, 'mention/session_link_pasted', {
                converted: true,
                surface: 'session_chat',
              });
              event.preventDefault();
              return;
            }
          }
        }

        const pastedTextFile =
          text && isPastedTextTooLarge(text) ? createPastedTextFile(text) : null;

        if (pastedTextFile) {
          event.preventDefault();
        } else if (text && shouldCapturePastedTextDraft(text)) {
          event.preventDefault();
          insertLargePastedTextAtSelection(text);
        }

        const clipboardFiles = Array.from(event.clipboardData.items)
          .filter((item) => item.kind === 'file')
          .map((item) => item.getAsFile())
          .filter((item): item is File => item !== null);
        // A Word or PowerPoint copy carries a picture of the selection beside
        // the text, so attaching every clipboard file turned those pastes into
        // a screenshot of themselves.
        const { files: pastedFiles, renderedImages } = selectPastedClipboardFiles({
          text,
          files: clipboardFiles,
        });

        if (renderedImages.length > 0) {
          toast(t('composer.pastedRichTextAsText', 'Pasted as text'), {
            // One id, so pasting repeatedly replaces the hint instead of stacking it.
            id: 'composer-pasted-rich-text-as-text',
            action: {
              label: t('composer.pastedRichTextAttachImage', 'Attach image'),
              onClick: () => attachPastedFiles(renderedImages),
            },
          });
        }

        const filesToAttach = pastedTextFile ? [pastedTextFile, ...pastedFiles] : pastedFiles;
        if (filesToAttach.length > 0) {
          event.preventDefault();
          attachPastedFiles(filesToAttach);
          return;
        }

        if (pastedTextFile) return;
      },
      [
        attachPastedFiles,
        insertLargePastedTextAtSelection,
        insertSessionMention,
        isArchived,
        workspaceId,
        workspaceSlug,
        postHog,
        t,
      ]
    );
    const handleImageDrop = useCallback(
      (files: File[]) => {
        if (isArchived) {
          return;
        }
        const { images: droppedImages, attachments: droppedAttachments } =
          splitImageAndFileAttachments(files);
        const images = disableImageUpload ? [] : droppedImages;
        const attachments = disableImageUpload ? files : droppedAttachments;
        if (images.length > 0) {
          handleAddFiles(images, 'drop');
        }
        if (attachments.length > 0) {
          enqueueFileAttachments(attachments, 'drop');
        }
      },
      [disableImageUpload, enqueueFileAttachments, handleAddFiles, isArchived]
    );
    const handleDirectoryDrop = useCallback(
      (directories: File[]) => {
        if (isArchived) {
          return;
        }
        const insertions = directories.flatMap((directory) => {
          const localPath = getDroppedFileLocalPath(directory);
          return localPath ? [toPathMentionInsertion(localPath, 'dir')] : [];
        });
        mentionActionsRef.current?.insertPathMentions(insertions);
      },
      [isArchived]
    );

    const addDocumentSelection = useCallback(
      (selection: DocumentSelection) => {
        if (isArchived || submissionPending) return false;
        if (
          selection.image &&
          (disableImageUpload ||
            pendingImages.length >= SESSION_IMAGE_MAX_COUNT ||
            validateSessionImageFile(selection.image))
        )
          return false;
        let text: string;
        try {
          text = formatDocumentSelection(selection);
        } catch {
          return false;
        }
        if (
          !insertLargePastedTextAtSelection(text, {
            label: `${selection.path.split(/[\\/]/).at(-1)} · ${selection.location}`,
            append: true,
          })
        )
          return false;
        if (selection.image) handleAddFiles([selection.image], 'drop');
        return true;
      },
      [
        isArchived,
        submissionPending,
        disableImageUpload,
        pendingImages.length,
        insertLargePastedTextAtSelection,
        handleAddFiles,
      ]
    );

    /** Reload component state from the draft caches after an edit transition. */
    const syncDraftFromCaches = useCallback(
      (
        chips: Pick<QueueEditDraftStash, 'comments' | 'annotations'> | null,
        mode: 'restore' | 'keep'
      ) => {
        const id = session.id;
        setUserInputState(sessionDraftsCache.get(id) ?? '');
        onInputValueChange?.(sessionDraftsCache.get(id) ?? '');
        setPendingImages(getSessionImageDrafts(id));
        setPendingFiles(getSessionFileDrafts(id));
        setPastedTextDrafts(getSessionPastedTextDrafts(id));
        if (mode === 'restore') {
          mentionRangesRef.current = [];
          setPersistedMentionRanges(getSessionMentionRanges(id));
          setDraftMentionRevision((revision) => revision + 1);
          mentionActionsRef.current?.resetMentionsForDraftSwap();
        }
        if (chips) {
          publishCommentReferences(
            mode === 'restore'
              ? chips.comments
              : [...commentReferencesRef.current, ...chips.comments]
          );
          publishVisualAnnotationReferences(
            mode === 'restore'
              ? chips.annotations
              : [...visualAnnotationReferencesRef.current, ...chips.annotations]
          );
        }
      },
      [onInputValueChange, publishCommentReferences, publishVisualAnnotationReferences, session.id]
    );

    const beginQueueEdit = useCallback(
      (
        text: string,
        mentions?: readonly PersistedMentionRange[],
        extra?: Pick<
          RestoredPendingSendDraft,
          'images' | 'files' | 'commentReferences' | 'visualAnnotationReferences'
        >
      ) => {
        const id = session.id;
        // One edit at a time: a second begin keeps the original stash.
        if (!sessionQueueEditStash.has(id))
          sessionQueueEditStash.set(id, {
            // The visible text, which a seeded draft may not have cached yet.
            text: textareaRef.current
              ? getComposerText(textareaRef.current)
              : sessionDraftsCache.get(id),
            images: getSessionImageDrafts(id),
            files: getSessionFileDrafts(id),
            pastedText: getSessionPastedTextDrafts(id),
            mentions: getSessionMentionRanges(id),
            comments: commentReferencesRef.current,
            annotations: visualAnnotationReferencesRef.current,
          });
        // The stash owns these resources now: drop them without revoking.
        const nextImages = extra?.images ? [...extra.images] : [];
        const nextFiles = extra?.files ? [...extra.files] : [];
        setSessionImageDrafts(id, nextImages);
        setSessionFileDrafts(id, nextFiles);
        setPendingImages(nextImages);
        setPendingFiles(nextFiles);
        publishCommentReferences(
          (extra?.commentReferences ?? []).map((reference) => ({
            localId: createLocalFileId(),
            reference,
          }))
        );
        publishVisualAnnotationReferences(
          (extra?.visualAnnotationReferences ?? []).map((reference) => ({
            localId: createLocalFileId(),
            reference,
          }))
        );
        setInputText(text);
        if (mentions && mentions.length > 0) {
          const seeded = [...mentions];
          setSessionMentionRanges(id, seeded);
          setPersistedMentionRanges(seeded);
          setDraftMentionRevision((revision) => revision + 1);
        }
        mentionActionsRef.current?.resetMentionsForDraftSwap();
        const input = textareaRef.current;
        if (input) {
          input.focus();
          const end = getComposerText(input).length;
          setComposerSelection(input, end, end);
        }
      },
      [publishCommentReferences, publishVisualAnnotationReferences, session.id, setInputText]
    );

    const restorePendingSendDraft = useCallback(
      (draft: RestoredPendingSendDraft): boolean => {
        if (isArchived || submissionPending) return false;
        const id = session.id;
        const existingImages = getSessionImageDrafts(id);
        const existingFiles = getSessionFileDrafts(id);
        if (
          existingImages.length + draft.images.length > SESSION_IMAGE_MAX_COUNT ||
          existingFiles.length + draft.files.length > SESSION_FILE_MAX_COUNT
        ) {
          return false;
        }
        const existingText = textareaRef.current
          ? getComposerText(textareaRef.current)
          : (sessionDraftsCache.get(id) ?? '');
        const existingMentions = toPersistedMentionRanges(mentionRangesRef.current);
        const merged = mergeRestoredTextAndMentions({
          restoredText: draft.text,
          restoredMentions: draft.mentions,
          existingText,
          existingMentions:
            existingMentions.length > 0 ? existingMentions : getSessionMentionRanges(id),
        });
        if (draft.images.length > 0) {
          const nextImages = [...draft.images, ...existingImages];
          setSessionImageDrafts(id, nextImages);
          setPendingImages(nextImages);
        }
        if (draft.files.length > 0) {
          const nextFiles = [...draft.files, ...existingFiles];
          setSessionFileDrafts(id, nextFiles);
          setPendingFiles(nextFiles);
        }
        if (draft.commentReferences.length > 0) {
          let nextComments = commentReferencesRef.current;
          for (const reference of draft.commentReferences) {
            nextComments = addCommentReferenceItem(
              nextComments,
              reference,
              createLocalFileId
            ).items;
          }
          publishCommentReferences(nextComments);
        }
        if (draft.visualAnnotationReferences.length > 0) {
          let nextAnnotations = visualAnnotationReferencesRef.current;
          for (const reference of draft.visualAnnotationReferences) {
            nextAnnotations = addVisualAnnotationReferenceItem(
              nextAnnotations,
              reference,
              createLocalFileId
            ).items;
          }
          publishVisualAnnotationReferences(nextAnnotations);
        }
        setUserInput(merged.text);
        mentionRangesRef.current = [];
        setSessionMentionRanges(id, merged.mentions);
        setPersistedMentionRanges(merged.mentions);
        setDraftMentionRevision((revision) => revision + 1);
        mentionActionsRef.current?.resetMentionsForDraftSwap();
        requestAnimationFrame(() => {
          const input = textareaRef.current;
          if (!input) return;
          input.focus();
          const end = getComposerText(input).length;
          setComposerSelection(input, end, end);
        });
        return true;
      },
      [
        isArchived,
        publishCommentReferences,
        publishVisualAnnotationReferences,
        session.id,
        setUserInput,
        submissionPending,
      ]
    );

    const finishQueueEdit = useCallback(
      (mode: 'restore' | 'keep') => {
        const chips = finishQueuedMessageEditDraft(session.id, mode);
        syncDraftFromCaches(chips, mode);
      },
      [session.id, syncDraftFromCaches]
    );

    const cancelQueueEdit = useCallback(() => {
      onQueueEditCancel?.();
      finishQueueEdit('restore');
    }, [finishQueueEdit, onQueueEditCancel]);

    useImperativeHandle(
      ref,
      () => ({
        beginQueueEdit,
        finishQueueEdit,
        restorePendingSendDraft,
        addMessageQuote: (text, source) => {
          if (isArchived || submissionPending || !text.trim()) return false;
          if (!machineSupportsMessageQuotes(quoteMachineRef.current)) {
            toast.error(
              t(
                'composer.messageQuotesUpgrade',
                'Update the target machine to use message quotes. Your draft is preserved.'
              )
            );
            return false;
          }
          const excerpt = formatMessageQuoteExcerpt(text);
          return insertLargePastedTextAtSelection(text, {
            kind: 'message_quote',
            label: t('composer.messageQuoteInlineLabel', '[{{text}}]', { text: excerpt }),
            source,
          });
        },
        addDocumentSelection,
        setInputText,
        focusInput: () => {
          textareaRef.current?.focus();
        },
        canOpenSlashHub: () => canOpenDesktopSlashHubForElement(textareaRef.current),
        openSlashHub: () => openDesktopSlashHubForElement(textareaRef.current),
        addCommentReference,
        toggleCommentReference,
        addVisualAnnotationReference,
        toggleVisualAnnotationReference,
        handleImageDrop,
        handleDirectoryDrop,
        insertSessionMention,
        getAgentRoleSelection: (runConfigOverrides) =>
          resolveTurnAgentRoleForRunConfig({
            turnSelection: agentRoleTurnSelectionRef.current,
            role: selectedAgentRoleRef.current,
            current: agentRoleRunConfigRef.current,
            overrides: runConfigOverrides,
          }),
      }),
      [
        beginQueueEdit,
        finishQueueEdit,
        restorePendingSendDraft,
        isArchived,
        submissionPending,
        quoteMachineRef,
        session.id,
        t,
        insertLargePastedTextAtSelection,
        addDocumentSelection,
        setInputText,
        addCommentReference,
        toggleCommentReference,
        addVisualAnnotationReference,
        toggleVisualAnnotationReference,
        handleImageDrop,
        handleDirectoryDrop,
        insertSessionMention,
      ]
    );

    const showRecalledText = useCallback(
      (value: string) => {
        setUserInputState(value);
        onInputValueChange?.(value);
      },
      [onInputValueChange]
    );
    const { absorbChange: absorbRecallChange } = useComposerMessageRecall({
      sessionId: session.id,
      view: isArchived || queueEdit ? null : messageHistory,
      inputRef: textareaRef,
      value: userInput,
      canStart:
        !submissionPending &&
        userInput === '' &&
        pendingImages.length === 0 &&
        pendingFiles.length === 0 &&
        pastedTextDrafts.length === 0 &&
        commentReferences.length === 0 &&
        visualAnnotationReferences.length === 0,
      showText: showRecalledText,
      commitText: setUserInput,
    });

    const handleInputChange = useCallback(
      (nextValue: string) => {
        if (isArchived) {
          return;
        }
        if (absorbRecallChange(nextValue)) return;
        setUserInput(nextValue);
      },
      [absorbRecallChange, isArchived, setUserInput]
    );
    const handlePastedTextDraftsChange = useCallback(
      (drafts: PastedTextDraft[]) => {
        updatePastedTextDraftsForSession(session.id, () =>
          arePastedTextDraftsEqual(pastedTextDrafts, drafts) ? pastedTextDrafts : drafts
        );
      },
      [pastedTextDrafts, session.id, updatePastedTextDraftsForSession]
    );

    const queueEditRef = useLatestRef(queueEdit);
    const [mcpAttentionRequest, setMcpAttentionRequest] = useState<
      (McpSendAttentionRequest & { options: SessionSendMessageOptions }) | null
    >(null);
    const preparing = useRef<AbortController | null>(null);
    useEffect(() => () => preparing.current?.abort(), [workspaceId, session.id, isVisible]);
    const sendMessage = useCallback(
      async (options?: SessionSendMessageOptions) => {
        if (!isVisible) return;
        // An edit saves through the host; scheduling and busy routing do not apply.
        const editing = queueEditRef.current !== null;
        const scheduledAt = editing ? null : scheduled.at;
        if (isArchived) {
          capturePostHogEvent(postHog, 'session/input_blocked', {
            reason: 'session_archived',
            entrypoint: 'session_chat',
            project_kind: sessionProjectKind,
            has_pending_images: pendingImages.length > 0,
            workspace_id: workspaceId ?? null,
            session_id: session.id,
          });
          return;
        }
        if (
          durableAgentRoleReady === false ||
          (mcpSelectionReady === false && options?.mcpServerIds === undefined)
        ) {
          return;
        }
        if (mcpAttention && !options?.mcpAttentionAcknowledged) {
          const mcpServerIds = [...(options?.mcpServerIds ?? mcp?.selectedIds ?? [])];
          const issues = mcpAttention.issuesFor(mcpServerIds);
          if (issues.length > 0) {
            setMcpAttentionRequest({
              machineName: mcpAttention.machineName,
              remote: mcpAttention.remote,
              issues,
              options: { ...options, mcpServerIds },
            });
            return;
          }
        }
        if (isMachineRemoved) {
          capturePostHogEvent(postHog, 'session/input_blocked', {
            reason: 'machine_removed',
            entrypoint: 'session_chat',
            project_kind: sessionProjectKind,
            has_pending_images: pendingImages.length > 0,
            workspace_id: workspaceId ?? null,
            session_id: session.id,
          });
          return;
        }
        if (isExternalHistoryRefreshing) {
          capturePostHogEvent(postHog, 'session/input_blocked', {
            reason: 'external_history_syncing',
            entrypoint: 'session_chat',
            project_kind: sessionProjectKind,
            has_pending_images: pendingImages.length > 0,
            workspace_id: workspaceId ?? null,
            session_id: session.id,
          });
          return;
        }
        const currentPastedTextDrafts = getSessionPastedTextDrafts(session.id);
        if (
          currentPastedTextDrafts.some((draft) => draft.kind === 'message_quote') &&
          !machineSupportsMessageQuotes(quoteMachineRef.current)
        ) {
          toast.error(
            t(
              'composer.messageQuotesUpgrade',
              'Update the target machine to use message quotes. Your draft is preserved.'
            )
          );
          return;
        }
        const currentValue = textareaRef.current ? getComposerText(textareaRef.current) : userInput;
        const inlinePolicy = getComposerInlineAttachmentsPolicy(workspaceId);
        const keptAttachmentBlocks = editing
          ? (queueEditRef.current?.keptBlocks ?? []).filter(
              (
                block
              ): block is Extract<
                SessionInputBlock,
                { type: 'image' | 'file' | 'local_attachment' }
              > =>
                block.type === 'image' || block.type === 'file' || block.type === 'local_attachment'
            )
          : [];
        const sendAttachmentItems: ComposerAttachmentMentionItem[] | undefined = inlinePolicy
          ? (() => {
              const items: ComposerAttachmentMentionItem[] = [];
              keptAttachmentBlocks.forEach((block) => {
                const attachmentIndex = items.length;
                const isImage =
                  block.type === 'image' ||
                  (block.type === 'local_attachment' && block.kind === 'image');
                items.push({
                  id: getKeptAttachmentMentionId(block),
                  kind: isImage ? 'image' : 'file',
                  name: block.fileName ?? `image-${attachmentIndex + 1}.png`,
                  sizeLabel: formatFileSize(block.sizeBytes),
                  ordinal: attachmentIndex + 1,
                  attachmentIndex,
                  source: 'restored',
                });
              });
              for (const image of pendingImages) {
                const attachmentIndex = items.length;
                items.push({
                  id: image.localId,
                  kind: 'image',
                  name: image.file.name || `image-${attachmentIndex + 1}.png`,
                  sizeLabel: formatFileSize(image.file.size),
                  previewUrl: image.previewUrl,
                  ordinal: attachmentIndex + 1,
                  attachmentIndex,
                });
              }
              for (const file of pendingFiles) {
                const attachmentIndex = items.length;
                items.push({
                  id: file.localId,
                  kind: 'file',
                  name: file.file.name || `file-${attachmentIndex + 1}`,
                  sizeLabel: formatFileSize(file.file.size),
                  ordinal: attachmentIndex + 1,
                  attachmentIndex,
                });
              }
              return items;
            })()
          : undefined;
        const pureAttachmentDraft =
          Boolean(inlinePolicy) &&
          (sendAttachmentItems?.length ?? 0) > 0 &&
          isPureAttachmentMentionDraft(currentValue, mentionRangesRef.current);
        // One pass: pasted placeholders, `$skill`, `@session:`, and the mentions
        // that need no rewrite all resolve against the same original text, and
        // the spans record where each landed.
        const expandedPrompt = pureAttachmentDraft
          ? { text: '', spans: undefined }
          : expandPromptMentionsRef.current({
              text: currentValue,
              mentions: mentionRangesRef.current,
              pastedTextDrafts: currentPastedTextDrafts,
              attachmentItems: sendAttachmentItems,
            });
        let trimmedPrompt = expandedPrompt.text.trim();
        // The trim moves every character left; re-anchor before the offsets ship.
        let trimmedSpans = reanchorMessageTextSpansForTrim(
          expandedPrompt.text,
          trimmedPrompt,
          expandedPrompt.spans
        );
        let effectivePrompt = buildAgentPrompt(trimmedPrompt, firstTurnPromptPrefix);
        if (preparing.current) return;
        const match = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(currentValue);
        const command =
          workspaceId && match
            ? slashContributions(workspaceId).find((c) => c.name === match[1])
            : undefined;
        // A schedule signs its declaration; it is not an interactive memberInput.
        if (workspaceId && (command || (!scheduled.at && hasComposerTransforms(workspaceId)))) {
          const controller = new AbortController();
          preparing.current = controller;
          const cancel = (e: KeyboardEvent) => {
            if (e.key === 'Escape') controller.abort();
          };
          window.addEventListener('keydown', cancel);
          try {
            const isCurrent = () =>
              !controller.signal.aborted &&
              (!textareaRef.current || getComposerText(textareaRef.current) === currentValue);
            if (command) {
              const result = await command.run(match?.[2] ?? '');
              if (isCurrent()) setUserInput(result ?? '');
              return;
            }
            const result = await prepareComposerText(
              workspaceId,
              effectivePrompt,
              controller.signal,
              isCurrent,
              confirmPluginPrompt
            );
            if (!result) return;
            if (result.changed) {
              effectivePrompt = trimmedPrompt = result.text;
              trimmedSpans = undefined;
            }
          } catch (error) {
            if (!controller.signal.aborted)
              toast.error(error instanceof Error ? error.message : 'Plugin action failed');
            return;
          } finally {
            window.removeEventListener('keydown', cancel);
            preparing.current = null;
          }
        }
        const textBlocks: SessionInputBlock[] = trimmedPrompt
          ? [
              {
                type: 'text',
                text: trimmedPrompt,
                ...(trimmedSpans ? { spans: trimmedSpans } : {}),
              },
            ]
          : [];
        const attachments = snapshotAttachmentDrafts(pendingImages, pendingFiles);
        const selectedMcpIds = options?.mcpServerIds ?? mcp?.selectedIds;
        const mcpServerIds = selectedMcpIds ? [...selectedMcpIds] : undefined;
        const commentRefBlocks: SessionInputBlock[] = commentReferencesRef.current.map((item) => ({
          type: 'comment_reference' as const,
          ...item.reference,
        }));
        const visualAnnotationRefBlocks: SessionInputBlock[] =
          visualAnnotationReferencesRef.current.map((item) => ({
            type: 'visual_annotation_reference' as const,
            ...item.reference,
          }));
        const submittedVisualAnnotationReferences = visualAnnotationReferencesRef.current.map(
          (item) => item.reference
        );

        if (
          textBlocks.length === 0 &&
          pendingImages.length === 0 &&
          pendingFiles.length === 0 &&
          commentRefBlocks.length === 0 &&
          visualAnnotationRefBlocks.length === 0 &&
          !(editing && (queueEditRef.current?.keptBlocks.length ?? 0) > 0)
        ) {
          capturePostHogEvent(postHog, 'session/input_blocked', {
            reason: 'empty_input',
            entrypoint: 'session_chat',
            project_kind: sessionProjectKind,
            has_pending_images: false,
            workspace_id: workspaceId ?? null,
            session_id: session.id,
          });
          return;
        }

        const submittedDraft = {
          text: sessionDraftsCache.get(session.id),
          images: sessionImageDraftsCache.get(session.id),
          files: sessionFileDraftsCache.get(session.id),
          pastedText: sessionPastedTextDraftsCache.get(session.id),
          comments: commentReferencesRef.current,
          cachedComments: sessionCommentReferencesCache.get(session.id),
          annotations: visualAnnotationReferencesRef.current,
          cachedAnnotations: sessionVisualAnnotationReferencesCache.get(session.id),
        };
        const submission = beginSubmission({ restoreFocusOnComplete: !usesMobileKeyboardAction });
        if (!submission) return;
        const shownPromptSuggestion = promptSuggestionRef.current.text;
        let accepted = false;
        try {
          const images = pendingImages;
          const files = pendingFiles;
          const rawInputBlocks: SessionInputBlock[] = [
            ...commentRefBlocks,
            ...visualAnnotationRefBlocks,
            ...images.flatMap((image) =>
              image.status === 'uploaded' && image.uploaded
                ? [toImageInputBlock(image.uploaded)]
                : image.status === 'uploaded' && image.localAttachment
                  ? [image.localAttachment]
                  : []
            ),
            ...files.flatMap((file) =>
              file.status === 'uploaded' && file.uploaded
                ? [toFileInputBlock(file.uploaded)]
                : file.status === 'uploaded' && file.localAttachment
                  ? [file.localAttachment]
                  : []
            ),
            ...textBlocks,
          ];
          const inputBlocks = !machineSupportsInlineAttachments(quoteMachineRef.current)
            ? stripInlineAttachmentSpansFromInputBlocks(rawInputBlocks)
            : rawInputBlocks;
          submittedDraft.images = sessionImageDraftsCache.get(session.id);
          submittedDraft.files = sessionFileDraftsCache.get(session.id);
          // Use the committed callback and Role after waiting: routing and run
          // config must come from the same current composer state.
          const role = agentRoleTurnSelectionRef.current;
          const submittedReplyTo = replyToRef.current ?? undefined;
          accepted = scheduledAt
            ? await scheduledSaveRef.current({
                inputBlocks,
                attachments,
                agent: {
                  agentConfigId: activeAgentConfigId ?? '',
                  ...(selectedModeId ? { modeId: selectedModeId } : {}),
                  ...(selectedModelId ? { modelId: selectedModelId } : {}),
                  ...(configOptionValues ? { configOptionValues } : {}),
                  ...(role?.memory ? { memory: role.memory } : {}),
                },
                message: {
                  ...(mcpServerIds ? { mcpServerIds } : {}),
                  ...(role
                    ? {
                        agentRoleId: role.agentRoleId,
                        agentRoleRevision: role.agentRoleRevision,
                        agentRoleSnapshot: role.agentRoleSnapshot,
                        rolePromptPrefix: selectedAgentRoleRef.current?.promptPrefix,
                      }
                    : {}),
                },
              })
            : await onSendMessage(inputBlocks, role, {
                ...(editing ? {} : options),
                effectivePrompt,
                attachments,
                ...(mcpServerIds ? { mcpServerIds } : {}),
                ...(submittedReplyTo ? { replyTo: submittedReplyTo } : {}),
              });
          if (accepted) {
            if (!scheduled.at && submittedReplyTo && replyToRef.current === submittedReplyTo) {
              onReplySubmitted?.(submittedReplyTo);
            }
            if (scheduledAt && composerAgentModeRef.current.kind === 'switch-only') {
              composerAgentModeRef.current.pendingSwitch?.onRevert();
            }
            if (!scheduled.at && workspaceId) messageSubmitted(workspaceId, session);
            // A sent message answers the prediction shown before it; the next turn
            // publishes its own suggestion.
            if (!scheduledAt && !editing)
              promptSuggestionRef.current.markPromptSuggestionAnswered(shownPromptSuggestion);
            // A configuration picked inside an ordinary conversation is what the
            // person wants next time too. A Role's values belong to the Role,
            // and a Bot's values live on `WorkspaceBot.runConfig` rather than
            // personal `localStorage` start defaults.
            if (
              !scheduledAt &&
              !editing &&
              !role &&
              activeAgentConfigId &&
              !isBotSession(session)
            ) {
              const sent = agentRoleRunConfigRef.current;
              learnAgentStartDefaults(activeAgentConfigId, {
                modeId: sent.modeId,
                modelId: modelOptions.length > 0 ? sent.modelId : null,
                configOptionValues: sent.configOptionValues,
              });
              const face = describeRunConfigSelection({
                modelOptions,
                selectedModelId: sent.modelId,
                configOptionSelectors: configOptionSelectors ?? [],
                configOptionValues: sent.configOptionValues,
              });
              recordRecentRunConfig(
                workspaceId,
                {
                  agentId: activeAgentConfigId,
                  machineId: session.machineId,
                  modelId: face.modelId,
                  modelLabel: face.modelLabel,
                  reasoningLabel: face.reasoningLabel,
                  planOn: face.planOn,
                  fastOn: face.fastOn,
                  configOptionValues: sanitizeConfigOptionValues(sent.configOptionValues),
                  agentRoleId: null,
                },
                Date.now()
              );
            }
            captureAgentRoleMentionsApplied(postHog, {
              spans: trimmedSpans,
              roles: workspaceAgentRolesRef.current,
              executionMachineId: session.machineId,
            });
            if (submission.isCurrent()) {
              // External actions can replace a disabled draft while acceptance is pending.
              // Retire only the fields that still belong to this accepted submission.
              if (sessionDraftsCache.get(session.id) === submittedDraft.text) clearInput();
              if (sessionImageDraftsCache.get(session.id) === submittedDraft.images)
                clearPendingImages();
              if (sessionFileDraftsCache.get(session.id) === submittedDraft.files)
                clearPendingFiles();
              if (sessionPastedTextDraftsCache.get(session.id) === submittedDraft.pastedText)
                updatePastedTextDraftsForSession(session.id, () => []);
              if (commentReferencesRef.current === submittedDraft.comments)
                publishCommentReferences([]);
              if (visualAnnotationReferencesRef.current === submittedDraft.annotations)
                publishVisualAnnotationReferences([]);
            } else if (
              sessionDraftsCache.get(session.id) === submittedDraft.text &&
              sessionImageDraftsCache.get(session.id) === submittedDraft.images &&
              sessionFileDraftsCache.get(session.id) === submittedDraft.files &&
              sessionPastedTextDraftsCache.get(session.id) === submittedDraft.pastedText &&
              sessionCommentReferencesCache.get(session.id) === submittedDraft.cachedComments &&
              sessionVisualAnnotationReferencesCache.get(session.id) ===
                submittedDraft.cachedAnnotations
            ) {
              // Acceptance retires the original cached draft even after unmount.
              // A later edit owns a different snapshot and must survive. Never
              // write component state from a retired submission.
              clearSessionChatInputDrafts(session.id);
            }
            if (!scheduledAt && submittedVisualAnnotationReferences.length > 0) {
              void onVisualAnnotationReferencesSubmitted?.(submittedVisualAnnotationReferences);
            }
            // The saved edit hands the composer back to the draft it stashed.
            if (editing) {
              if (submission.isCurrent()) finishQueueEdit('restore');
              else finishQueuedMessageEditDraft(session.id, 'restore');
            }
          }
        } finally {
          submission.finish({ dismissKeyboard: accepted && usesMobileKeyboardAction });
        }
      },
      [
        beginSubmission,
        onSendMessage,
        clearInput,
        clearPendingImages,
        clearPendingFiles,
        isArchived,
        durableAgentRoleReady,
        mcp,
        mcpAttention,
        mcpSelectionReady,
        firstTurnPromptPrefix,
        scheduled.at,
        scheduledSaveRef,
        queueEditRef,
        finishQueueEdit,
        selectedModeId,
        selectedModelId,
        configOptionValues,
        configOptionSelectors,
        modelOptions,
        workspaceId,
        isExternalHistoryRefreshing,
        isMachineRemoved,
        isVisible,
        onReplySubmitted,
        onVisualAnnotationReferencesSubmitted,
        pendingFiles,
        pendingImages,
        publishCommentReferences,
        publishVisualAnnotationReferences,
        postHog,
        session.id,
        activeAgentConfigId,
        session.machineId,
        sessionProjectKind,
        updatePastedTextDraftsForSession,
        userInput,
        usesMobileKeyboardAction,
        workspaceId,
        quoteMachineRef,
        t,
      ]
    );

    const handleKeyDown = useCallback(
      (e: React.KeyboardEvent<ComposerInputElement>) => {
        // Escape ends an edit only once nothing inside the composer (a mention
        // or command menu, an IME candidate) claimed it first.
        if (
          e.key === 'Escape' &&
          queueEditRef.current &&
          !e.defaultPrevented &&
          !isImeComposingKeyboardEvent(e)
        ) {
          e.preventDefault();
          cancelQueueEdit();
          return;
        }
        if (e.key !== 'Enter' || isImeComposingKeyboardEvent(e)) {
          return;
        }
        // Mod+Shift+Enter sends through the opposite busy-send behavior:
        // a queue default steers, a steer default queues.
        if (e.shiftKey && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          void sendMessage({ invertSubmitBehavior: true });
          return;
        }
        if (
          !shouldSubmitOnEnterForMobileKeyboardAction({
            action: mobileKeyboardAction,
            isMobile: usesMobileKeyboardAction,
            shiftKey: e.shiftKey,
          })
        ) {
          return;
        }
        e.preventDefault();
        void sendMessage();
      },
      [cancelQueueEdit, mobileKeyboardAction, queueEditRef, sendMessage, usesMobileKeyboardAction]
    );

    const hasDraft =
      userInput.trim().length > 0 ||
      pendingImages.length > 0 ||
      pendingFiles.length > 0 ||
      commentReferences.length > 0 ||
      visualAnnotationReferences.length > 0;

    const hasUploadedImages = pendingImages.length > 0;
    const hasUploadedFiles = pendingFiles.length > 0;
    const hasSendableContent =
      (queueEdit?.keptBlocks.length ?? 0) > 0 ||
      userInput.trim().length > 0 ||
      hasUploadedImages ||
      hasUploadedFiles ||
      commentReferences.length > 0 ||
      visualAnnotationReferences.length > 0;
    const showStopButton = canStopAgent && !hasDraft && !isArchived && !scheduled.at && !queueEdit;
    const showCompactStopAlongsideSend =
      canStopAgent && hasDraft && !isArchived && !scheduled.at && !queueEdit;
    const activeBusyRoute =
      isAgentBusy && !isArchived && !scheduled.at && !queueEdit && hasSendableContent
        ? busySubmitRoute
        : null;
    const invertShortcutLabel = formatKeyBinding('Mod+Shift+Enter');
    const sendActionLabel =
      isExternalHistoryRefreshing && externalHistorySyncLabel
        ? externalHistorySyncLabel
        : activeBusyRoute === 'queue'
          ? t('sessions.composer.queueMessage', 'Queue message')
          : activeBusyRoute === 'guide'
            ? t('sessions.composer.steerMessage', 'Steer response')
            : activeBusyRoute === 'interrupt_and_queue'
              ? t('sessions.composer.interruptAndSend', 'Interrupt and send')
              : t('sessions.send');
    const sendActionTooltip =
      activeBusyRoute === 'queue'
        ? canInvertBusySubmit
          ? t('sessions.composer.queueWithSteerShortcut', 'Queue message ({{shortcut}} to steer)', {
              shortcut: invertShortcutLabel,
            })
          : sendActionLabel
        : activeBusyRoute === 'guide'
          ? canInvertBusySubmit
            ? t(
                'sessions.composer.steerWithQueueShortcut',
                'Steer response ({{shortcut}} to queue)',
                { shortcut: invertShortcutLabel }
              )
            : sendActionLabel
          : activeBusyRoute === 'interrupt_and_queue'
            ? sendActionLabel
            : null;
    const stopActionLabel = isStoppingAgent
      ? t('sessions.stopping', 'Stopping…')
      : t('sessions.stop');
    const isSendActionDisabled =
      !isVisible ||
      submissionPending ||
      isMachineRemoved ||
      isArchived ||
      isExternalHistoryRefreshing ||
      durableAgentRoleReady === false ||
      mcpSelectionReady === false;
    const attachmentAddEnabled = !isArchived;
    const mentionSource = useSessionMentionSource({
      session,
      sessionLocalProjectRootPath,
      isRepoPublic,
      isRepoLinked,
      // No index is borrowed until someone could actually type `@`.
      enableCodeCollabProvider: userInput.includes('@'),
      debugLabel: 'session-chat-input:mention-provider',
    });
    const skillAgent = useMemo(
      () =>
        !isArchived && activeCliType && activeAgentType
          ? {
              magpieGatewayUrl: effectiveQuotaConfig?.magpieGatewayUrl,
              cliType: activeCliType,
              agentType: activeAgentType,
              machineId: session.machineId,
            }
          : undefined,
      [
        activeAgentType,
        activeCliType,
        effectiveQuotaConfig?.magpieGatewayUrl,
        isArchived,
        session.machineId,
      ]
    );
    const { expand: expandPromptMentions } = useMentionPromptExpansion({
      source: isArchived ? undefined : mentionSource,
      skillAgent,
      promptValue: userInput,
      currentSessionId: session.id,
      botMentionScope,
      excludeBotId,
    });
    expandPromptMentionsRef.current = expandPromptMentions;

    const tone = isDark ? 'dark' : 'light';
    // For non-archived sessions, ChatComposer auto-resolves the placeholder from
    // mentionSource + availableCommands; we only override when archived.
    const promptPlaceholder = isArchived ? t('sessions.archivedInputDisabled') : undefined;
    const imageItems = useMemo<ChatComposerImageItem[]>(
      () =>
        pendingImages.map((image) => ({
          id: image.localId,
          name: image.file.name,
          previewUrl: image.previewUrl,
          sizeLabel: formatFileSize(
            image.uploaded?.sizeBytes ?? image.localAttachment?.sizeBytes ?? image.file.size
          ),
          source: image.source,
          status: image.status,
          progress: image.progress,
          error: image.error,
        })),
      [pendingImages]
    );
    const fileItems = useMemo<ChatComposerFileItem[]>(
      () =>
        pendingFiles.map((file) => ({
          id: file.localId,
          name: file.file.name,
          sizeLabel: formatFileSize(
            file.uploaded?.sizeBytes ?? file.localAttachment?.sizeBytes ?? file.file.size
          ),
          source: file.source,
          status: file.status,
          progress: file.progress,
          error: file.error,
        })),
      [pendingFiles]
    );
    const queueEditExtraAttachmentItems = useMemo<
      ComposerAttachmentMentionItem[] | undefined
    >(() => {
      if (!queueEdit) return undefined;
      const items: ComposerAttachmentMentionItem[] = [];
      for (const block of queueEdit.keptBlocks) {
        if (block.type !== 'image' && block.type !== 'file' && block.type !== 'local_attachment') {
          continue;
        }
        const attachmentIndex = items.length;
        const isImage =
          block.type === 'image' || (block.type === 'local_attachment' && block.kind === 'image');
        items.push({
          id: getKeptAttachmentMentionId(block),
          kind: isImage ? 'image' : 'file',
          name: block.fileName ?? `image-${attachmentIndex + 1}.png`,
          sizeLabel: formatFileSize(block.sizeBytes),
          ordinal: attachmentIndex + 1,
          attachmentIndex,
          source: 'restored',
        });
      }
      return items.length > 0 ? items : undefined;
    }, [queueEdit]);
    const queueEditWithInlineCleanup = useMemo<SessionComposerQueueEdit | null>(() => {
      if (!queueEdit) return null;
      return {
        ...queueEdit,
        onRemoveKeptBlock: (index: number) => {
          const removed = queueEdit.keptBlocks[index];
          if (
            removed &&
            (removed.type === 'image' ||
              removed.type === 'file' ||
              removed.type === 'local_attachment')
          ) {
            mentionActionsRef.current?.removeAttachmentMentions(
              getKeptAttachmentMentionId(removed)
            );
          }
          queueEdit.onRemoveKeptBlock(index);
        },
      };
    }, [queueEdit]);
    /* Mobile consolidates every run knob (model / reasoning / permission
       mode / agent / Plan / Fast) into ONE compact button that opens the
       run-config sheet — the footer just holds that button next to the +
       menu. Same control is used by the mobile new-chat sheet. */
    const composerAgentSelection =
      activeAgentConfigId && session.machineId
        ? { agentId: activeAgentConfigId, machineId: session.machineId }
        : null;
    const allowedAgentMachineIds = useMemo(
      () => (session.machineId ? [session.machineId] : []),
      [session.machineId]
    );
    /* Existing Sessions use their exact machine/provider, run-config-only Role control.
       A not-yet-created child-tab draft supplies its own complete new-Session
       control instead. The row is NOT gated on `isEmptyConversation`: these
       values stay changeable every turn in an existing conversation too. */
    const [agentRoleEditor, setAgentRoleEditor] = useState<AgentRoleEditorState | null>(null);
    const { roles: accessibleAgentRoles } = useWorkspaceAgentRoles();
    const sessionMachineMetaMap = useAtomValue(getMachineMetaMapAtom);
    const sessionOnlineMachineResources = useAtomValue(onlineMachineResourcesAtom);
    workspaceAgentRolesRef.current = accessibleAgentRoles;
    const sessionAgentRole = useSessionAgentRole({
      enabled: !disableAgentRole && !agentRoleControl,
      sessionId: session.id,
      selectionScope: agentRoleSelectionScope,
      provenanceRoleId: session.agentRoleId,
      provenanceRoleRevision: session.agentRoleRevision,
      durableRoleId: durableAgentRoleId,
      durableRoleRevision: durableAgentRoleRevision,
      durableSourceTurnKey: durableAgentRoleSourceTurnKey,
      durableKnownSourceTurnKeys: durableAgentRoleKnownTurnKeys,
      durableRoleReady: durableAgentRoleReady,
      machineId: session.machineId,
      agentConfigId: activeAgentConfigId,
      selectedModelId,
      onModelChange,
      modeOptions,
      selectedModeId,
      onModeChange,
      configOptionSelectors: configOptionSelectors ?? [],
      configOptionValues,
      runConfigHasUserEdits,
      onConfigOptionChange,
    });
    const activeAgentRoleControl: SessionAgentRoleControl | null = disableAgentRole
      ? null
      : (agentRoleControl ?? sessionAgentRole);
    const selectedAgentRoleItem = activeAgentRoleControl?.selectedRoleId
      ? activeAgentRoleControl.items.find(
          (item) => item.role.id === activeAgentRoleControl.selectedRoleId
        )
      : undefined;
    const machineAgentConfigs = useAtomValue(getAgentConfigsByMachineAtomFamily(session.machineId));
    const compactPlaceholderName =
      selectedAgentRoleItem?.role.name ??
      resolvedComposerAgent.target.agentConfig?.name ??
      machineAgentConfigs.find((config) => config.id === activeAgentConfigId)?.name ??
      null;
    const selectedAgentRoleItemId = selectedAgentRoleItem?.role.id;
    const selectedAgentRoleItemRevision = selectedAgentRoleItem?.role.revision;
    const agentRoleTurnSelection = useMemo<SessionTurnAgentRoleSelection>(
      () =>
        !activeAgentRoleControl
          ? undefined
          : agentRoleControl
            ? selectedAgentRoleItemId && selectedAgentRoleItemRevision !== undefined
              ? {
                  agentRoleId: selectedAgentRoleItemId,
                  agentRoleRevision: selectedAgentRoleItemRevision,
                  memory: selectedAgentRoleItem?.role.runConfig.memory,
                  agentRoleSnapshot: selectedAgentRoleItem
                    ? snapshotAgentRole(selectedAgentRoleItem.role)
                    : undefined,
                }
              : null
            : activeAgentRoleControl.turnSelection,
      [
        activeAgentRoleControl,
        agentRoleControl,
        selectedAgentRoleItemId,
        selectedAgentRoleItemRevision,
        selectedAgentRoleItem,
      ]
    );
    useLayoutEffect(() => {
      agentRoleTurnSelectionRef.current = agentRoleTurnSelection;
      selectedAgentRoleRef.current = selectedAgentRoleItem?.role;
      agentRoleRunConfigRef.current = {
        modeId: selectedModeId,
        modelId: selectedModelId,
        configOptionValues: configOptionValues ?? {},
      };
    }, [
      agentRoleTurnSelection,
      configOptionValues,
      selectedAgentRoleItem?.role,
      selectedModeId,
      selectedModelId,
    ]);
    const agentRolesProp = useMemo(
      () =>
        activeAgentRoleControl
          ? {
              items: activeAgentRoleControl.items,
              selectedRoleId: activeAgentRoleControl.selectedRoleId,
              onSelect: activeAgentRoleControl.onSelect,
              onCreate: () =>
                setAgentRoleEditor(
                  openAgentRoleEditorForCreate(
                    buildAgentRoleFormValueFromRunConfig({
                      machineId: session.machineId,
                      agentConfigId: activeAgentConfigId,
                      modeId: selectedModeId,
                      modelId: modelOptions.length > 0 ? selectedModelId : null,
                      configOptionValues,
                    })
                  )
                ),
            }
          : undefined,
      [
        activeAgentRoleControl,
        configOptionValues,
        modelOptions.length,
        selectedModelId,
        selectedModeId,
        activeAgentConfigId,
        session.machineId,
      ]
    );
    const hasPermissionModeControl = useMemo(
      () =>
        resolvePermissionModeFace({
          modeOptions,
          selectedModeId,
          configOptionSelectors,
          configOptionValues,
        }).options.length > 0,
      [configOptionSelectors, configOptionValues, modeOptions, selectedModeId]
    );
    const selectedAgentRolePinsPermissionMode = useMemo(() => {
      if (!activeAgentRoleControl?.selectedRoleId) return false;
      const selectedRole = activeAgentRoleControl.items.find(
        (item) => item.role.id === activeAgentRoleControl.selectedRoleId
      )?.role;
      return isPermissionModePinnedByRole(selectedRole, {
        modeOptions,
        selectedModeId,
        configOptionSelectors,
        configOptionValues,
      });
    }, [
      activeAgentRoleControl,
      configOptionSelectors,
      configOptionValues,
      modeOptions,
      selectedModeId,
    ]);
    const mobileFooterSelectorNode = isMobile ? (
      <MobileSessionRunConfig
        disabled={submissionPending || Boolean(runConfigDisabledReason)}
        agentSelection={composerAgentSelection}
        allowedMachineIds={allowedAgentMachineIds}
        agentLockMode={resolvedAgentLockMode}
        onAgentConfigChange={resolvedOnAgentConfigChange}
        modelOptions={modelOptions}
        selectedModelId={selectedModelId}
        onModelChange={onModelChange}
        modeOptions={modeOptions}
        selectedModeId={selectedModeId}
        onModeChange={onModeChange}
        configOptionSelectors={configOptionSelectors}
        configOptionValues={configOptionValues}
        onConfigOptionChange={onConfigOptionChange}
        fallbackAgent={{ cliType: activeCliType, agentType: activeAgentType }}
        agentRoles={agentRolesProp}
      />
    ) : null;
    /* Desktop mirrors the mobile consolidation with TWO buttons: one
       run-config dropdown (agent/model/reasoning submenus + Plan/Fast
       toggles) and a standalone permission-mode button showing the full
       mode name. The old bottom bar (machine chip + workdir + mode
       selectors) is gone — machine/workdir identity moved to the header
       "…" menu, so the composer is a single footer row. */
    const desktopFooterSelectorNode = !isMobile ? (
      <>
        <DesktopRunConfigMenu
          disabledReason={
            submissionPending
              ? t('sessions.sendConfigLocked', 'Configuration is locked while sending')
              : runConfigDisabledReason
          }
          agentSelection={composerAgentSelection}
          allowedMachineIds={allowedAgentMachineIds}
          agentLockMode={resolvedAgentLockMode}
          fallbackAgent={{ cliType: activeCliType, agentType: activeAgentType }}
          onAgentConfigChange={resolvedOnAgentConfigChange}
          modelOptions={modelOptions}
          selectedModelId={selectedModelId}
          onModelChange={onModelChange}
          configOptionSelectors={configOptionSelectors}
          configOptionValues={configOptionValues}
          onConfigOptionChange={onConfigOptionChange}
          modeOptions={modeOptions}
          selectedModeId={selectedModeId}
          agentRoles={agentRolesProp}
        />
        {!hasPermissionModeControl || selectedAgentRolePinsPermissionMode ? null : (
          <DesktopPermissionModeButton
            disabled={submissionPending}
            modeOptions={modeOptions}
            selectedModeId={selectedModeId}
            onModeChange={onModeChange}
            configOptionSelectors={configOptionSelectors}
            configOptionValues={configOptionValues}
            onConfigOptionChange={onConfigOptionChange}
            permissionDefault={permissionDefault}
          />
        )}
      </>
    ) : null;
    const { modelLabel: selectedModelLabel } = useRunConfigFace({
      modelOptions,
      selectedModelId,
      modeOptions,
      selectedModeId,
      configOptionSelectors,
      configOptionValues,
    });
    const desktopFooterBudget = useDesktopComposerFooterBudget(!isMobile);
    const footerSelectorNode = (
      <div
        ref={isMobile ? undefined : desktopFooterBudget.rowRef}
        {...stylex.props(styles.footerSelectors)}
      >
        {/* Mobile: run-config button is w-full inside this flex-1 slot so the
            model label can shrink. Desktop: two trigger buttons sit natural-
            width with gap (fragment children of this flex row). */}
        <div
          ref={isMobile ? undefined : desktopFooterBudget.controlsRef}
          {...stylex.props(isMobile ? styles.footerSelectorMobile : styles.footerSelectorDesktop)}
        >
          {mobileFooterSelectorNode ?? desktopFooterSelectorNode}
        </div>
        <SessionUsagePopover
          onRefreshQuota={refreshQuota}
          contextWindowUsage={session.contextWindowUsage}
          rateLimits={rateLimits}
          agentType={activeAgentType}
          agentConfigId={activeAgentConfigId}
          modelId={selectedModelId}
          modelLabel={selectedModelLabel}
          isContextCompacting={isContextCompacting}
          showRateLimitWithoutContext
          showCodexResetForecast={showCodexResetForecast}
          displayMode={isMobile ? 'compact' : 'desktop-strip'}
          stripLayoutBudget={isMobile ? undefined : desktopFooterBudget.budget}
          xstyle={isMobile && styles.mobileUsage}
        />
      </div>
    );
    const bottomBarNode = null;
    const externalHistorySyncNode =
      isExternalHistoryRefreshing && externalHistorySyncLabel ? (
        <div {...stylex.props(styles.externalSync)}>
          <Spinner diameter="calc(var(--spacing) * 3.5)" aria-hidden="true" />
          <span {...stylex.props(styles.externalSyncLabel)}>{externalHistorySyncLabel}</span>
        </div>
      ) : null;
    /* Keep desktop actions compact while preserving the mobile touch target. */
    const primaryActionNode = queueEdit ? (
      <span {...stylex.props(styles.queueEditActions)}>
        <Button
          data-testid="composer-queue-edit-cancel"
          type="button"
          variant="secondary"
          size={isMobile ? 'medium' : 'small'}
          shape="pill"
          onClick={cancelQueueEdit}
          onMouseDown={(event) => event.preventDefault()}
          disabled={submissionPending}
        >
          {t('common.cancel', 'Cancel')}
        </Button>
        <Button
          data-testid="composer-queue-edit-save"
          type="button"
          icon
          variant="solid"
          size={isMobile ? 'medium' : 'small'}
          shape="pill"
          onClick={() => {
            void sendMessage();
          }}
          onMouseDown={(event) => event.preventDefault()}
          disabled={!hasSendableContent || isSendActionDisabled}
          aria-label={t('sessions.messageQueue.saveEdit', 'Save changes (Enter)')}
          className={stylex.props(composerActionButtonTheme).className}
          xstyle={styles.primaryAction}
        >
          {submissionPending ? (
            <Spinner size={isMobile ? 'medium' : 'small'} />
          ) : (
            <Check {...stylex.props(isMobile ? styles.sendIconMobile : styles.sendIconDesktop)} />
          )}
        </Button>
      </span>
    ) : isArchived && onRestoreSession ? (
      <Button
        type="button"
        variant="secondary"
        size={isMobile ? 'medium' : 'small'}
        disabled={restoring}
        onClick={() => void handleRestore()}
      >
        {restoring ? <Spinner size="small" /> : null}
        {t('archive.restore', 'Restore session')}
      </Button>
    ) : showStopButton ? (
      <Button
        data-testid="composer-stop"
        onClick={() => {
          void onStop();
        }}
        disabled={isStoppingAgent}
        aria-busy={isStoppingAgent}
        variant="solid"
        size={isMobile ? 'medium' : 'small'}
        shape="pill"
        icon
        aria-label={stopActionLabel}
        title={stopActionLabel}
        className={stylex.props(composerActionButtonTheme).className}
        xstyle={styles.primaryAction}
      >
        {isStoppingAgent ? (
          <Spinner size={isMobile ? 'medium' : 'small'} />
        ) : (
          <span
            {...stylex.props(
              styles.stopGlyph,
              isMobile ? styles.stopGlyphMobile : styles.stopGlyphDesktop
            )}
            aria-hidden="true"
          />
        )}
      </Button>
    ) : (
      (() => {
        const iconProps = stylex.props(isMobile ? styles.sendIconMobile : styles.sendIconDesktop);
        const sendGlyph =
          submissionPending || isExternalHistoryRefreshing ? (
            <Spinner size={isMobile ? 'medium' : 'small'} />
          ) : activeBusyRoute === 'queue' ? (
            <ListPlus {...iconProps} />
          ) : activeBusyRoute === 'guide' ? (
            <CornerDownRight {...iconProps} />
          ) : activeBusyRoute === 'interrupt_and_queue' ? (
            <Zap {...iconProps} />
          ) : (
            <ArrowUp {...iconProps} />
          );
        const sendButton = (
          <Button
            data-testid="composer-send"
            data-busy-route={activeBusyRoute ?? undefined}
            type="button"
            icon
            variant="solid"
            size={isMobile ? 'medium' : 'small'}
            shape="pill"
            onClick={() => {
              void sendMessage();
            }}
            onMouseDown={(event) => event.preventDefault()}
            disabled={!hasSendableContent || isSendActionDisabled}
            aria-label={sendActionLabel}
            className={stylex.props(composerActionButtonTheme).className}
            xstyle={styles.primaryAction}
          >
            {sendGlyph}
          </Button>
        );
        const sendAction =
          !isMobile && sendActionTooltip ? (
            <Tooltip.Root>
              <Tooltip.Trigger delay={250} render={sendButton} />
              <Tooltip.Content side="top">{sendActionTooltip}</Tooltip.Content>
            </Tooltip.Root>
          ) : (
            sendButton
          );
        if (!showCompactStopAlongsideSend) return sendAction;
        return (
          <span {...stylex.props(styles.queueEditActions)}>
            <Button
              data-testid="composer-stop"
              type="button"
              variant="secondary"
              size={isMobile ? 'medium' : 'small'}
              shape="pill"
              icon
              disabled={isStoppingAgent}
              aria-busy={isStoppingAgent}
              aria-label={stopActionLabel}
              title={stopActionLabel}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                void onStop();
              }}
            >
              {isStoppingAgent ? (
                <Spinner size={isMobile ? 'medium' : 'small'} />
              ) : (
                <span
                  {...stylex.props(
                    styles.stopGlyph,
                    isMobile ? styles.stopGlyphMobile : styles.stopGlyphDesktop
                  )}
                  aria-hidden="true"
                />
              )}
            </Button>
            {sendAction}
          </span>
        );
      })()
    );

    const scheduledAction =
      scheduled.at && scheduled.available && !isArchived && !submissionPending && !queueEdit
        ? {
            label: describeScheduledSend(
              { at: scheduled.at, repeat: scheduled.repeat },
              scheduled.timeZone,
              Date.now(),
              t,
              i18n.language
            ),
            onClick: scheduled.openPicker,
            disabled: scheduled.saving,
          }
        : undefined;

    /* Mobile no longer inlines run-config pickers into the composer
       footer — that footer now holds a single `MobileSessionRunConfig`
       button that opens the run-config sheet (which owns its own picker
       coordinator). So the composer renders the same on both platforms. */
    const desktopSlashHubController = useMemo<SlashHubController | undefined>(() => {
      if (isMobile || isArchived || submissionPending) return undefined;

      const { agentLocked, presetLocked } = resolveRunConfigAgentLock({
        agentLockMode: resolvedAgentLockMode,
        hasChangeHandler: resolvedOnAgentConfigChange != null,
        optionCount: machineAgentConfigs.length,
      });

      const runConfigParts = runConfigDisabledReason
        ? {}
        : buildSlashHubRunConfigParts({
            modelOptions,
            selectedModelId,
            onModelChange,
            modeOptions,
            selectedModeId,
            onModeChange,
            configOptionSelectors: configOptionSelectors ?? [],
            configOptionValues,
            onConfigOptionChange,
            permissionLockedByRole: selectedAgentRolePinsPermissionMode,
            presetLocked,
          });

      const agentOptions = buildSlashHubAgentOptions({
        agentConfigs: machineAgentConfigs,
        agentSelection: composerAgentSelection,
        machineMetaMap: sessionMachineMetaMap,
        onlineMachineResources: sessionOnlineMachineResources,
        selectedModelId,
      });

      const currentAgentConfig =
        resolvedComposerAgent.target.agentConfig ??
        machineAgentConfigs.find((cfg) => cfg.id === activeAgentConfigId) ??
        null;

      const sessionRoleAvailabilityById = new Map(
        (activeAgentRoleControl?.items ?? []).map((item) => [item.role.id, item.availability])
      );
      const roleItems = activeAgentRoleControl
        ? buildSlashHubRoleItems({
            surface: 'session',
            roles: accessibleAgentRoles,
            currentMachineId: session.machineId,
            agentConfigs: machineAgentConfigs,
            machineMetaMap: sessionMachineMetaMap,
            onlineMachineResources: sessionOnlineMachineResources,
            resolveAvailability: (role) =>
              sessionRoleAvailabilityById.get(role.id) ?? {
                kind: 'unavailable',
                reason: 'machine_offline',
              },
            t,
          })
        : [];

      const usageSummary = resolveAgentQuotaSummary({
        rateLimits,
        agentType: activeAgentType,
        agentConfigId: activeAgentConfigId,
        modelId: selectedModelId,
      });
      const contextData = getContextWindowUsageData(session.contextWindowUsage);

      const captureUndoSnapshot = () => {
        const prevAgent = composerAgentSelection;
        const prevModelId = selectedModelId;
        const prevModeId = selectedModeId;
        const prevConfigValues = { ...(configOptionValues ?? {}) };
        const prevRoleId = activeAgentRoleControl?.selectedRoleId ?? null;
        const prevMcpIds = mcp ? [...mcp.selectedIds] : null;
        return () => {
          if (prevAgent && resolvedOnAgentConfigChange) {
            resolvedOnAgentConfigChange(prevAgent);
          }
          if (activeAgentRoleControl && prevRoleId) {
            activeAgentRoleControl.onSelect(prevRoleId);
          } else {
            activeAgentRoleControl?.onSelect(null);
            if (!runConfigDisabledReason) {
              if (prevModelId) onModelChange?.(prevModelId);
              if (prevModeId) onModeChange?.(prevModeId);
              for (const [cfgId, cfgVal] of Object.entries(prevConfigValues)) {
                onConfigOptionChange?.(cfgId, cfgVal);
              }
            }
          }
          if (prevMcpIds && mcp) {
            mcp.onSelectedIdsChange(prevMcpIds);
          }
        };
      };

      const sessionMachineMeta = sessionMachineMetaMap.get(session.machineId);

      return {
        surface: 'session',
        currentMachineId: session.machineId,
        currentMachineName: sessionMachineMeta?.name ?? null,
        currentMachineResources: sessionOnlineMachineResources.get(session.machineId) ?? null,
        agent: {
          currentConfig: currentAgentConfig,
          locked: agentLocked,
          options: agentOptions,
          onSelect: (selection) => resolvedOnAgentConfigChange?.(selection),
        },
        ...runConfigParts,
        usage: {
          summary: usageSummary,
          contextUsedPercent: contextData?.usedPercentage ?? null,
          onRefresh: refreshQuota,
        },
        ...(activeAgentRoleControl
          ? {
              roles: {
                activeRoleId: activeAgentRoleControl.selectedRoleId,
                activeRoleName: selectedAgentRoleItem?.role.name ?? null,
                items: roleItems,
                onSelectRole: (roleItem) => {
                  if (!roleItem.selectable) return;
                  activeAgentRoleControl.onSelect(roleItem.role.id);
                },
              },
            }
          : {}),
        mcp,
        sessionActions: slashHubSessionActions,
        cloudMachine: slashHubCloudMachine,
        onAttach: attachmentAddEnabled ? handleAttachmentAddClick : undefined,
        schedule:
          (scheduled.available || scheduled.featureUnavailable) && !isArchived && !queueEdit
            ? scheduled.disabledReason
              ? { status: 'unavailable', reason: scheduled.disabledReason }
              : { status: 'available', onRun: scheduled.openPicker }
            : undefined,
        captureUndoSnapshot,
      };
    }, [
      accessibleAgentRoles,
      activeAgentConfigId,
      activeAgentRoleControl,
      activeAgentType,
      attachmentAddEnabled,
      composerAgentSelection,
      configOptionSelectors,
      configOptionValues,
      handleAttachmentAddClick,
      isArchived,
      isMobile,
      machineAgentConfigs,
      mcp,
      modeOptions,
      modelOptions,
      onConfigOptionChange,
      onModeChange,
      onModelChange,
      queueEdit,
      rateLimits,
      refreshQuota,
      resolvedAgentLockMode,
      resolvedComposerAgent.target.agentConfig,
      resolvedOnAgentConfigChange,
      runConfigDisabledReason,
      scheduled.available,
      scheduled.disabledReason,
      scheduled.featureUnavailable,
      scheduled.openPicker,
      selectedAgentRoleItem?.role.name,
      selectedAgentRolePinsPermissionMode,
      selectedModeId,
      selectedModelId,
      session.contextWindowUsage,
      session.machineId,
      sessionMachineMetaMap,
      sessionOnlineMachineResources,
      slashHubCloudMachine,
      slashHubSessionActions,
      submissionPending,
      t,
    ]);

    const composerNode = (
      <ChatComposer
        tone={tone}
        variant="session"
        mentionSource={isArchived ? undefined : mentionSource}
        availableCommands={isArchived ? undefined : availableCommands}
        commandsEnabled={commandsEnabled}
        skillAgent={skillAgent}
        currentSessionId={session.id}
        botMentionScope={botMentionScope}
        excludeBotId={excludeBotId}
        promptRef={textareaRef}
        promptValue={submissionPending ? '' : userInput}
        onPromptChange={handleInputChange}
        onPromptKeyDown={handleKeyDown}
        promptSuggestion={submissionPending || isArchived ? null : promptSuggestion}
        onPromptPaste={handlePaste}
        onImageDrop={!submissionPending && attachmentAddEnabled ? handleImageDrop : undefined}
        onDirectoryDrop={handleDirectoryDrop}
        // The dropzone accepts files AND images, so it must NOT inherit the
        // image-only disable (which trips at 8 pending images). Per-type count
        // limits are enforced inside handleImageDrop's handlers. Drops are only
        // blocked when the session is archived or the machine was removed;
        // a merely offline machine still accepts input (deferred execution).
        imageDropDisabled={submissionPending || isArchived || isMachineRemoved}
        promptPlaceholder={promptPlaceholder}
        compactPlaceholderName={compactPlaceholderName}
        promptDisabled={submissionPending || isArchived}
        preservePromptFocus={usesMobileKeyboardAction && submissionPending && !isArchived}
        promptRows={2}
        promptEnterKeyHint={promptEnterKeyHint}
        replyBanner={!submissionPending ? replyBanner : null}
        commentReferenceItems={submissionPending ? [] : commentReferences}
        onCommentReferenceRemove={
          submissionPending || isArchived ? undefined : removeCommentReference
        }
        onCommentReferenceClick={onNavigateToComment}
        revealCommentReferenceRemoveOnClick={isMobile}
        visualAnnotationReferenceItems={submissionPending ? [] : visualAnnotationReferences}
        onVisualAnnotationReferenceRemove={
          submissionPending || isArchived ? undefined : removeVisualAnnotationReference
        }
        pastedTextDrafts={visiblePastedTextDrafts}
        onNavigateToQuote={onNavigateToQuote}
        onPastedTextDraftsChange={submissionPending ? undefined : handlePastedTextDraftsChange}
        onMentionRangesChange={handleMentionRangesChange}
        mentionActionsRef={mentionActionsRef}
        persistedMentions={persistedMentionRanges}
        // This composer switches sessions in place, so the draft's identity has
        // to travel with its text — otherwise the previous session's ranges stay
        // committed over the incoming draft.
        draftKey={session.id}
        imageItems={submissionPending ? [] : imageItems}
        attachmentAddDisabled={
          submissionPending ||
          isArchived ||
          isMachineRemoved ||
          (pendingFiles.length >= SESSION_FILE_MAX_COUNT &&
            (disableImageUpload || pendingImages.length >= SESSION_IMAGE_MAX_COUNT))
        }
        onAttachmentAddClick={attachmentAddEnabled ? handleAttachmentAddClick : undefined}
        onImageRemove={submissionPending || isArchived ? undefined : handleRemoveImage}
        onImageAnnotate={
          submissionPending || isArchived
            ? undefined
            : (id) => {
                const image = pendingImages.find((entry) => entry.localId === id);
                if (image && image.status !== 'uploading' && image.file.size > 0)
                  setImageMarkup({ sessionId: session.id, id, file: image.file });
              }
        }
        onImageRetry={submissionPending || isArchived ? undefined : handleRetryImage}
        fileItems={submissionPending ? [] : fileItems}
        extraAttachmentMentionItems={submissionPending ? undefined : queueEditExtraAttachmentItems}
        mcp={mcp}
        slashHub={desktopSlashHubController}
        onScheduleSend={
          (scheduled.available || scheduled.featureUnavailable) && !isArchived && !queueEdit
            ? scheduled.openPicker
            : undefined
        }
        scheduleDisabledReason={scheduled.disabledReason}
        secondaryAction={scheduledAction}
        statusMessage={
          submissionPending && scheduled.progress !== null
            ? t('scheduledMessage.preparing', { progress: scheduled.progress })
            : mcpSelectionReady === false && !mcpDefaultsFailed
              ? t('chat.validation.mcpDefaultsLoading')
              : undefined
        }
        onFileRemove={submissionPending || isArchived ? undefined : handleRemoveFile}
        onFileRetry={submissionPending || isArchived ? undefined : handleRetryFile}
        footerSelector={footerSelectorNode}
        bottomBar={bottomBarNode}
        primaryAction={primaryActionNode}
        autoResize
        maxRows={11}
        focusOnContainerClick
        headerStrip={
          queueEditWithInlineCleanup ? (
            <QueueEditBanner
              sessionId={session.id}
              edit={queueEditWithInlineCleanup}
              key={queueEditWithInlineCleanup.cid}
              onDelete={onQueueEditDelete}
              disabled={submissionPending}
            />
          ) : pendingAgentSwitch ? (
            <AgentSwitchBanner switchInfo={pendingAgentSwitch} />
          ) : undefined
        }
      />
    );

    return (
      <div
        className={getSessionChatInputAreaShellClassName({
          protectFromEdgeBackZone: isMobile,
          liftAboveKeyboard: isMobile,
        })}
        onMouseDown={(event) => {
          // Keep the restored shell-owned bottom spacing focusable without
          // stealing focus from selectors, attachments, or the prompt itself.
          if (event.button === 0 && event.target === event.currentTarget) {
            event.preventDefault();
            textareaRef.current?.focus({ preventScroll: true });
          }
        }}
        onBlurCapture={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            flushPendingQuoteDraftSave();
          }
        }}
      >
        {workspaceId && isVisible && !isArchived && (
          <PluginComposerActions
            {...eventRefs(workspaceId, session)}
            appendToDraft={appendPluginDraft}
          />
        )}
        <SessionMetaIdentityMarker sessionId={session.id} isVisible={isVisible} />
        {/* The Role editor is a Dialog, so it is hosted OUT here rather than
            inside the run-config menu or the mobile drawer, where it would
            unmount with them the moment it opened. Mounted only while OPEN:
            it reads machine visibility, and the composer must stay renderable
            in hosts that do not provide that context. */}
        {isVisible && scheduled.pickerOpen && !submissionPending ? (
          <ScheduledMessageTimeDialog
            at={scheduled.at}
            repeat={scheduled.repeat}
            allowRepeat
            targetIsCloudMachine={scheduled.targetIsCloudMachine}
            timeZone={scheduled.timeZone}
            onApply={scheduled.apply}
            onClose={scheduled.closePicker}
            onRemoveTime={scheduled.at ? scheduled.cancel : undefined}
            finalFocus={usesMobileKeyboardAction ? false : textareaRef}
          />
        ) : null}
        {!disableAgentRole && agentRoleEditor && !submissionPending ? (
          <AgentRoleEditorDialog
            editor={agentRoleEditor}
            accessibleRoles={accessibleAgentRoles}
            onChange={setAgentRoleEditor}
            onClose={() => setAgentRoleEditor(null)}
            onSaved={onAgentRoleSaved}
            source="session_composer"
          />
        ) : null}
        <ConversationColumn>
          {hideTopSpacer ? null : <div aria-hidden="true" {...stylex.props(styles.topSpacer)} />}
          {externalHistorySyncNode}
          {attachmentAddEnabled ? (
            <input
              ref={attachmentInputRef}
              type="file"
              multiple
              {...stylex.props(styles.hiddenInput)}
              onChange={handleAttachmentInputChange}
            />
          ) : null}
          {mcpDefaultsFailed && onRetryMcpDefaults ? (
            <McpDefaultsRecovery
              onRetry={onRetryMcpDefaults}
              onSendWithoutMcp={() => void sendMessage({ mcpServerIds: [], skipMcpOnce: true })}
              disabled={submissionPending || isArchived || isMachineRemoved}
            />
          ) : null}
          {composerNode}
          {mcpAttention ? (
            <McpSendAttentionDialog
              request={mcpAttentionRequest}
              onCancel={() => setMcpAttentionRequest(null)}
              onOpenSettings={(serverId) => {
                setMcpAttentionRequest(null);
                mcpAttention.openSettings(serverId as McpServerId);
              }}
              onWithout={() => {
                const request = mcpAttentionRequest;
                setMcpAttentionRequest(null);
                if (!request) return;
                const blocked = new Set(request.issues.map((issue) => issue.serverId));
                void sendMessage({
                  ...request.options,
                  mcpServerIds: (request.options.mcpServerIds ?? []).filter(
                    (id) => !blocked.has(id)
                  ),
                  mcpAttentionAcknowledged: true,
                });
              }}
              onContinue={() => {
                const request = mcpAttentionRequest;
                setMcpAttentionRequest(null);
                if (request)
                  void sendMessage({ ...request.options, mcpAttentionAcknowledged: true });
              }}
            />
          ) : null}
          {imageMarkup?.sessionId === session.id && !isArchived && !submissionPending ? (
            <PendingImageMarkupDialog
              key={imageMarkup.id}
              file={imageMarkup.file}
              onClose={() => setImageMarkup(null)}
              onAdd={(selection) => {
                const original = getSessionImageDrafts(session.id).find(
                  (image) => image.localId === imageMarkup.id && image.file === imageMarkup.file
                );
                if (
                  activeSessionIdRef.current !== session.id ||
                  !original ||
                  original.status === 'uploading' ||
                  !selection.image ||
                  validateSessionImageFile(selection.image)
                )
                  return false;
                const previewUrl = URL.createObjectURL(selection.image);
                if (selection.comment?.trim()) {
                  const text = formatDocumentSelection(selection);
                  if (
                    !insertLargePastedTextAtSelection(text, { label: selection.path, append: true })
                  ) {
                    URL.revokeObjectURL(previewUrl);
                    return false;
                  }
                }
                updatePendingImagesForSession(session.id, (images) =>
                  images.map((image) =>
                    image.localId === original.localId
                      ? {
                          ...image,
                          file: selection.image!,
                          previewUrl,
                          ownsPreviewUrl: true,
                          status: 'draft',
                          progress: 0,
                          error: undefined,
                          uploaded: undefined,
                          localAttachment: undefined,
                        }
                      : image
                  )
                );
                if (original.ownsPreviewUrl !== false && original.previewUrl) {
                  URL.revokeObjectURL(original.previewUrl);
                }
                setImageMarkup(null);
                return true;
              }}
            />
          ) : null}
        </ConversationColumn>
      </div>
    );
  })
);

SessionChatInputArea.displayName = 'SessionChatInputArea';
