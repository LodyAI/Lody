import { cn } from '@/lib/utils';
import { SessionFileImagePreview } from '../sessions/session-file-image-preview';
import { collectFileDownload } from '@/lib/file-download';
import { saveBytesAsFile } from '@/lib/download-file';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { localMachineIdAtom } from '@/atoms/local-probe';
import {
  createCoordinatorReplyRef,
  DEFAULT_BOT_NAME,
  formatCoordinatorAnchorId,
  isAgentSwitchedEntry,
  isCoordinatorSession,
  isHumanOrLegacyMessageAuthor,
  normalizeSessionTurnInputConfig,
  parseCoordinatorTriggerWakePrompt,
  parseCoordinatorWatchdogWakePrompt,
  readMessageAuthor,
  readSessionBotProfile,
  type AgentSwitchedMeta,
  type CoordinatorTriggerWakeHeader,
  type SessionBotProfile,
  type SessionLocalAttachment,
} from '@lody/shared';
import { ConnectorBrandLogo } from '../project-mode/coordinator-triggers-panel';
import { AgentRoleProposalNotice } from './agent-role-proposal-notice';
import type { AgentRoleProposalMeta } from '@lody/shared';
import {
  ExternalMessageAuthorIdentity,
  formatExternalAuthorOrigin,
  MessageAuthorIdentity,
} from './message-author-identity';
import { useSessionLinkNavigator } from './session-link-context';
import { resolveSenderDisplayName } from '@/lib/workspace-sender-identity';
import * as stylex from '@stylexjs/stylex';
import { tooltip } from '@lody/ui/tooltip/tooltip.tokens.stylex';
import { button as buttonTokens } from '@lody/ui/button/button.tokens.stylex';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { control, radius, space, text as textScale } from '@lody/ui/tokens/scales.stylex';
import {
  messageActionButtonTheme,
  messageActionInkTheme,
} from '../../style/message-action-button.stylex';
import { themeColors } from '../../style/theme-colors.stylex';
import {
  themeDuration,
  themeEasing,
  themeFontWeight,
  themeRadius,
  themeSpace,
} from '../../style/theme-scale.stylex';
import { writeTextToClipboard } from '@/lib/clipboard';
import {
  type ComponentPropsWithoutRef,
  type ComponentType,
  type ElementType,
  createContext,
  forwardRef,
  Fragment,
  type KeyboardEvent as ReactKeyboardEvent,
  memo,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { InteractionArmedProvider, useInteractionArm } from '@/ui/interaction-arm';
import {
  MessageSelectionContext,
  MessageSelectionOverlay,
  MessageSelectionRow,
} from './message-selection';
import {
  ZoomableImageViewer,
  type ImagePreviewPortalAnchorRef,
} from '@/components/shared/zoomable-image-viewer';
import { useIsMessageSendingVisible } from './message-send-status-context';
import {
  CONVERSATION_OVERSCAN,
  NativeTextSelectionHoldContext,
  useSelectionStableValue,
  useConversationTextSelection,
  type SelectableConversationRow,
} from '@/hooks/use-conversation-text-selection';
import type { ConversationView } from '@/lib/conversation-view';
import {
  extractTurnAttachmentMentionItems,
  getCopyTextFromMessageItems,
  getTextContentFromMessageItems,
  getMessageQuoteEditDraft,
  getUserTextRenderSlice,
  hasTextContentFromMessageItems,
} from './message-copy';
import { useComposerInlineAttachmentsPolicy } from '../../plugins/composer-contributions';
import type { PersistedMentionRange } from '@/components/mentions/mention-persistence';
import { useAtomValue, useStore } from 'jotai';
import { usePostHog } from '@/lib/posthog-context';
import { capturePostHogEvent, getAnalyticsFileKind } from '@/lib/posthog-analytics';
import { getRpcDeliveredTurnKey, rpcDeliveredTurnsAtom } from '@/atoms/session-dispatch-delivery';
import { selectAtom } from 'jotai/utils';
import {
  type AgentConfigCliType,
  type AcpCommandSummary,
  type ChatFailedCode,
  type ClientToServer,
  MODEL_THOUGHT_LEVEL_META_KEY,
  isAcpFastModeConfigId,
  isAcpThoughtLevelConfigOption,
  isAcpPlanModeConfigOption,
  isSessionHistoryDelivered,
  isSessionHistoryStatusAwaitingStart,
  resolveSessionHistoryStatus,
  type AcpConfigOptionValue,
  type MessageContent,
  type SessionHistoryParsed,
  type SessionId,
  type SessionInputBlock,
  type SessionTurnInputConfig,
  type SessionMeta,
  type SessionGoalCommand,
  type WorkspaceId,
  getSessionLaunchConfigLegacyFields,
  getSessionRoomId,
  machineSupportsAcpProtocolAuthentication,
  supportsAuthenticationWhenRequired,
  usesAcpProtocolAuthentication,
  type CommentReferencePayload,
  type VisualAnnotationReferencePayload,
  sanitizeGoalObjective,
  extractAskUserQuestionAnswersFromOutcome,
  parseAskUserQuestionPermissionMeta,
  SESSION_FILE_MAX_COUNT,
  LOCAL_WORKTREE_BASE_WARNING_SOURCES,
  formatGitRefLabel,
  type LocalWorktreeBaseWarningSource,
} from '@lody/shared';
import { AskUserQuestionCard } from '@/components/sessions/ask-user-question-card';
import { CommentReferenceCard } from './comment-reference-card';
import { VisualAnnotationReferenceCard } from './visual-annotation-reference-card';
import { currentWorkspaceIdAtom } from '@/atoms';
import { getAgentMetaByIdAtomFamily } from '@/atoms/agents';
import { sessionMetaAtomFamily } from '@/atoms/doc-meta';
import { authTokenAtom, runtimeAtom } from '@/atoms/runtime';
import { machineSupportsSubagentCancellation, machineSupportsSubagentEvents } from '@lody/shared';
import { scrollDebug } from '@/hooks/scroll-debug-log';
import { readSessionTurnTokenUsage, type SessionTurnTokenUsage } from '@lody/shared/session-data';
import { formatCompactNumber, formatUsdAmount } from '@/lib/format-compact-number';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import type { EngineRow, EntryAnchorRequest } from '@/lib/conversation-scroll/types';
import { EngineConversationScroller } from './conversation-list/engine-conversation-scroller';
import type {
  ConversationListHandle,
  ConversationRowComponentProps,
  ConversationScrollerState,
} from './conversation-list/types';
import { buildResendInputBlocks, isUndeliveredUserTurnEntry } from '@/lib/undelivered-user-turn';
import { ConversationOutlineRail } from './conversation-outline-rail';
import {
  collectStickyWorkGroups,
  resolveActiveStickyWorkGroup,
  resolveStickyCollapseTargetScreenY,
  type StickyWorkGroupRange,
} from './sticky-work-group';
import { useLatestRef } from '@/hooks/use-latest-ref';
import { observeResizeOnAnimationFrame } from '@/lib/resize-observer';
import {
  OUTLINE_MIN_USER_ROUNDS,
  buildConversationOutline,
  buildOutlineAnchors,
  countUserDrivenRounds,
  resolveActiveOutlineIndex,
  reuseConversationOutline,
  reuseOutlineAnchors,
  type ConversationOutlineAnchor,
  type ConversationOutlineEntry,
} from '@/lib/conversation-outline';
import {
  AlertCircle,
  CircleX,
  ArrowDown,
  BookOpen,
  Brain,
  BrushCleaning,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock3,
  Copy,
  CornerDownRight,
  CornerLeftUp,
  FileText,
  Globe,
  Info,
  ListChecks,
  MoveRight,
  PencilLine,
  Reply,
  Search,
  Sparkles,
  Target,
  Terminal,
  Trash2,
  TriangleAlert,
  Workflow,
  GitFork,
  Pin,
  PinOff,
  Wrench,
} from 'lucide-react';
import { Spinner } from '@/ui/spinner';
import { MarkdownRenderer } from './markdown-renderer';
import { CarbonInProgress } from '@/components/icons/carbon-in-progress';
import { getGoalStatusPresentation } from '@/lib/session-goal-status';
import { detectToolCallJsonText } from '@/lib/tool-call-json-text';
import { FileIcon } from '@/components/icons/file-icons';
import { AnthropicIcon } from '@/components/icons/anthropic-icon';
import { OpenAIIcon } from '@/components/icons/openai-icon';
import { AgentIcon } from '@/components/icons/agent-icon';
import { AssistantEditedFiles, type AssistantEditedFileEntry } from './assistant-edited-files';
import {
  SessionForkDestinationMenu,
  type SessionForkDestination,
  type SessionForkWorktreeAvailability,
} from '@/components/sessions/session-fork-destination-menu';
import {
  buildAssistantMessageRenderItems,
  type AssistantMessageRenderItem,
} from './assistant-message-render-items';
import {
  buildAssistantTurnRenderLayout,
  isCommandToolCall,
  type AssistantActivityRenderItem,
  type AssistantActivitySummary,
  type AssistantToolCallRenderItem,
  type AssistantTurnRenderBlock,
} from './assistant-turn-render-blocks';
import { SubagentTaskPanel, collectSubagentTasks, type SubagentTask } from './subagent-task-panel';
import { isRunning as isSubagentTaskRunning } from './subagent-task-state';
import { SubagentRunMessageList } from './subagent-run-history';
import { styles as subagentHistoryStyles } from './subagent-run-history.stylex';
import { SessionReadonlyContext } from './session-readonly-context';
import { PendingImageMarkupDialog } from '../sessions/pending-image-markup-dialog';
import type { DocumentSelection } from '@/lib/document-selection';
import { normalizeSessionLinksForExport } from '@lody/shared/session-link-export';
import { UserMessageEditor, type UserMessageEditorProps } from './user-message-editor';
import type { MentionProjectSource } from '@/components/mentions/mention-project-file-source';
import type { SkillMentionAgent } from '@/components/mentions/mention-skill-source';
import type { Mention as MentionRange } from '@/ui/mention/index';
import { resolvePermissionRecord } from './permission-record';
import {
  hasSeparatePlanItem,
  hasUnansweredPlanApproval,
  resolvePlanExitMarkdown,
} from './plan-surface';
import { conversationPanelStyles } from './conversation-panel';
import { TerminalComponent } from './terminal-component';
import { prepareTerminalOutputBlocksPreview } from './terminal-preview';
import {
  ToolCaptionSection,
  ToolCommandSection,
  ToolDetailSection,
  ToolDetailSheet,
  ToolOutputSection,
  ToolVerbatimSection,
} from './tool-call-detail';
import {
  extractFencedToolText,
  formatToolCommand,
  isToolCommandEcho,
  isToolSearchTitle,
} from './tool-call-command';
import { formatDurationCompact, getDurationUnitLabels } from '@/lib/format-duration';
import {
  resolveLiveSessionHistoryDurationMs,
  resolveSessionHistoryDurationMs,
} from '@/lib/session-history-duration';
import { withClassName } from '@/lib/stylex';
import { useTheme } from '@/theme-provider';
import { conversationSurface } from './surface';
import { conversation } from './conversation.tokens.stylex';
import {
  isMessageActionsToggleTap,
  toggleMobileMessageActions,
  useMobileMessageActionsRevealed,
} from './mobile-message-actions';
import { ConversationColumn } from '@/components/shared/conversation-column';
import type { TurnIndexRow } from '@/lib/conversation-view';
import { TurnPlaceholderRow, estimatePlaceholderHeight } from './turn-placeholder-row';
import {
  CoordinatorDispatchedSessionList,
  CreatedSessionList,
  getCoordinatorOperationProgressGroup,
  getOperationProgressGroup,
  getOperationProgressGroupKind,
  summarizeOperationOutput,
} from './created-session-list';
import { OperationReplyCard } from './operation-reply-card';
import type { SessionNavigationTarget } from '@/lib/session-navigation';
import { AcpAuthenticationPanel } from '@/components/settings/acp-authentication-panel';
import { formatConversationTimestamp } from '@/lib/format-conversation-timestamp';
import { toIntlLocale } from '@/lib/intl-locale';
import { useStableCallback } from '@/hooks/use-stable-callback';
import { normalizeWorktreePath, normalizeWorktreeTitle } from '@/lib/worktree-path';
import { Badge, type BadgeTone } from '@lody/ui/badge';
import { AlertDialog } from '@/ui/dialog';
import { Button } from '@lody/ui/button';
import { stripRecommended } from '@/components/shared/acp-selector-options';
import { DiffViewer } from '@/ui/diff-viewer/diff-viewer';
import { Skeleton } from '@lody/ui/skeleton';
import {
  getSessionImageBlobUrl,
  getSessionImageDataUrl,
  peekSessionImageUrl,
} from '@/lib/session-image-cache';
import { SessionFileCard, SessionFileCardList, SessionFileCardLayout } from './session-file-card';
import {
  SessionFileAttachmentPreviewDialog,
  useSessionFileDownload,
} from './session-file-attachment';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import { formatFileSize, isHtmlSessionFile } from '@/lib/session-file-presentation';
import type {
  MachineId,
  MessageTextSpan,
  SessionFilePayload,
  ScheduleEditProposalMeta,
  ScheduleProposalMeta,
} from '@lody/shared';
import type { ComposerInlineAttachmentChipDetail } from '@lody/plugin-sdk/client';
import {
  MessageTextWithChips,
  type MessageInlineAttachmentChipItem,
} from '@/components/mentions/message-text-chips';
import { getMentionKindIcon, MENTION_ICON_CLASS_NAME } from '@/components/mentions/mention-chips';
import {
  applyQuoteSourceHighlight,
  findQuoteSourceInMessages,
  resolveQuoteSourceFromView,
  type QuoteSourceCandidate,
  type QuoteSourceMatch,
} from './message-quote-navigation';
import {
  QuoteSourceNavigatorProvider,
  useQuoteExpandedTarget,
  type QuoteSourceNavigationRequest,
} from './quote-source-context';
import { isNativeIOSAppShell } from '@/lib/native-platform';
import { Popover, Tooltip } from '@/ui/armed-overlays';
import { UserAvatar } from '../user-avatar';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { toast } from '@/lib/toast';
import { SessionPlanBar } from '@/components/sessions/session-plan-bar';
import { ContainerQueryProvider } from './container-query-provider';
import {
  ScheduleEditProposalNotice,
  ScheduleProposalNotice,
} from '@/components/schedules/schedule-proposal-notice';
import { SessionLimitContinueAction } from '@/components/schedules/quota-continue-action';
import { isClaudeSessionLimitMessage } from '@/components/schedules/quota-continue';
import {
  isOperationSurfaceItem,
  readLocalWorktreeBaseWarningMeta,
  shouldRenderSystemRowItem,
  type LocalWorktreeBaseWarningMeta,
} from './message-content-guards';
import { useCoordinatorConversation } from '@/components/project-mode/coordinator-conversation';
import { resolveAssistantCausalTurnId } from '@/components/project-mode/coordinator-thread-model';
import { CoordinatorProactiveCard } from '@/components/project-mode/coordinator-action-bar';
import { seedCoordinatorAvatarStreamSnapshot } from '@/components/project-mode/coordinator-avatar-mood';
import { CoordinatorBubbleAvatar } from '@/components/project-mode/coordinator-bubble-avatar';
import { CoordinatorChildAttentionCards } from '@/components/project-mode/coordinator-child-attention-cards';
import {
  COORDINATOR_CARD_DISMISSED_ACTION_ID,
  buildLatestCoordinatorBubbleByTaskId,
  buildSupersededCoordinatorCardKeys,
  formatCoordinatorBubbleKey,
  resolveCoordinatorProactiveCard,
} from '@/components/project-mode/coordinator-action-engine';
import {
  CoordinatorBubbleSideActions,
  CoordinatorInlineQuoteChip,
  CoordinatorThreadReplyCountPill,
} from '@/components/project-mode/coordinator-reply-ui';
import {
  isCoordinatorReadGroupExpanded,
  toggleCoordinatorReadGroupExpanded,
} from '@/components/project-mode/coordinator-read-bubbles';
import {
  getOperationCompletionItems,
  hasVisibleOperationContent,
} from './operation-completion-visibility';
import { openExternalUrl } from '@/lib/native-browser';
import { getChatFailedDiagnosticCopy } from './chat-failed-diagnostic-copy';
import {
  buildChatFailedErrorReport,
  buildChatFailedNoticeDetail,
} from './chat-failed-error-report';
import { DEFAULT_CONVERSATION_FONT_SIZE, type ConversationFontSize } from '@/atoms/settings';
import {
  conversationTextFontSizeStyle,
  conversationReadingFontSizeStyle,
  userTextCollapsedStyle,
} from './conversation-font-size-classes';
import { useSessionPin } from '@/components/sessions/session-pin-context';
import { useIsMobile } from '@/hooks/use-mobile';
import { useStableNow } from '@/hooks/use-stable-now';
import {
  buildAssistantTurnTimingRows,
  formatSilenceCompact,
  formatTurnClockTime,
  resolveTurnLiveness,
  resolveTurnSilenceMs,
  type AssistantTurnTimingRow,
  type HistoryLiveWindow,
  type LiveTurnActivity,
  type TurnLiveness,
} from './assistant-turn-timing';
import {
  SEARCH_HIGHLIGHT_CONTAINER_ACTIVE_CLASS_NAME,
  SEARCH_HIGHLIGHT_CONTAINER_MATCHED_CLASS_NAME,
  SearchHighlightedText,
  useSessionSearch,
  useSessionSearchBlock,
  useSessionSearchBlockPrefix,
} from '@/components/sessions/session-search-context';
import {
  collectSessionImageGalleryEntries,
  createSessionImageGalleryEntry,
  findSessionImageGalleryEntryIndex,
  type SessionImageGalleryEntry,
} from '@/lib/session-image-gallery';
import {
  getCoordinatorMessageSearchBlockId,
  getMessageItemPrefix,
  getProposedPlanSearchBlockId,
  getTextSearchBlockId,
  getThoughtSearchBlockId,
} from '@/lib/session-chat-search';

import { PluginSessionActions } from '../../plugins/shell-surfaces';
import { fences, TranscriptMarkdown, TranscriptTool } from '../../plugins/transcript-surfaces';
import { eventRefs, toolFact } from '../../plugins/session-events';
import type { ObservedToolCall } from '@lody/plugin-sdk';
function useTranscriptTarget(sessionId: SessionId) {
  const workspaceId = useSessionCopyWorkspaceId();
  const meta = useAtomValue(sessionMetaAtomFamily(getSessionRoomId(sessionId)));
  return workspaceId && meta ? eventRefs(workspaceId, meta) : undefined;
}
function PluginTurnActions({ sessionId, turnId }: { sessionId: SessionId; turnId: string }) {
  const target = useTranscriptTarget(sessionId);
  return target ? <PluginSessionActions session={target.session} turnId={turnId} /> : null;
}
function PluginMarkdown({
  sessionId,
  turnId,
  ordinal,
  ...props
}: React.ComponentProps<typeof MarkdownBlock> & {
  sessionId: SessionId;
  turnId: string;
  ordinal: number;
}) {
  const target = useTranscriptTarget(sessionId);
  return (
    <TranscriptMarkdown
      target={target}
      turnId={turnId}
      ordinal={ordinal}
      streaming={!!props.isStreaming}
      text={props.text}
      render={(text, prose) => (
        <MarkdownBlock
          {...props}
          text={text}
          searchBlockId={prose ? props.searchBlockId : undefined}
        />
      )}
    />
  );
}
function PluginTool({
  sessionId,
  tool,
  children,
}: {
  sessionId: SessionId;
  tool: ToolCallMessage;
  children: ReactNode;
}) {
  const target = useTranscriptTarget(sessionId);
  const fact = toolFact(tool);
  const name = fact.toolName.split('__');
  return (
    <TranscriptTool
      target={target}
      call={{
        ...fact,
        mcpServer: name[0] === 'mcp' ? name[1] : undefined,
        rawInput: tool.rawInput as ObservedToolCall['rawInput'],
        rawOutput: tool.rawOutput as ObservedToolCall['rawOutput'],
        command: typeof tool.rawInput?.command === 'string' ? tool.rawInput.command : undefined,
        outputText:
          typeof tool.rawOutput === 'string' ? tool.rawOutput : JSON.stringify(tool.rawOutput),
      }}
      raw={children}
    />
  );
}
const EMPTY_GALLERY_ENTRIES: readonly SessionImageGalleryEntry[] = [];

/**
 * The conversation surface's own styles.
 *
 * Colours read the app theme's variables; sizes keep the existing scale.
 * Opacity declarations must match the locked compiler's exact HSL or color-mix
 * expression. Legacy conversions still need per-state visual verification;
 * `style/MIGRATION.md` owns that contract.
 *
 * Retained dark variants and child-spacing utilities preserve their current
 * theme selectors, DOM ownership and cascade until those contracts are migrated.
 *
 * A focus-scoped ring paints nothing at all in this app — the global focus
 * rule zeroes Tailwind's `--tw-ring-shadow` — so no ring was migrated. It also
 * erased the global inset focus ring on every element that carried one, so
 * those elements had NO focus indicator at all; the styles that own them now
 * restate that with `boxShadow: { default: null, ':focus-visible': 'none' }`.
 */
const pulseKeyframes = stylex.keyframes({
  '0%, 100%': { opacity: 1 },
  '50%': { opacity: 0.5 },
});

/** Tailwind's `transition-colors`, as the migration guide spells it. */
const TRANSITION_COLORS = {
  transitionProperty: 'color, background-color, border-color, text-decoration-color, fill, stroke',
  transitionDuration: '150ms',
  transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
} as const;

const viewStyles = stylex.create({
  userActionTransition: {
    transitionProperty: 'opacity',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
  },
  userActionDesktop: {
    opacity: {
      default: 0,
      ':focus-visible': 1,
      '@media (hover: hover)': {
        default: null,
        [stylex.when.ancestor(':is([class~="group/usermsg"]):hover')]: 1,
      },
    },
  },
  scrollLatest: {
    pointerEvents: 'auto',
    borderRadius: '9999px',
    borderWidth: 0.5,
    borderStyle: 'solid',
    borderColor: 'hsl(var(--border) / 1)',
    backgroundColor: {
      default: 'var(--color-white)',
      '@media (hover: hover)': { default: null, ':hover': 'var(--color-white)' },
    },
    color: 'hsl(var(--foreground) / 1)',
    boxShadow: '0 0.5px 1px 1px rgba(0, 0, 0, 0.04)',
  },
  scrollLatestDark: {
    backgroundColor: {
      default: 'hsl(var(--secondary) / 1)',
      '@media (hover: hover)': { default: null, ':hover': 'var(--color-white)' },
    },
    color: 'hsl(var(--secondary-foreground) / 1)',
    boxShadow: 'none',
  },
  profilePopup: { overflow: 'hidden' },
  terminalFailed: {
    borderColor: 'color-mix(in oklab, hsl(var(--destructive) / 1) 30%, transparent)',
  },
  footerAction: {
    lineHeight: textScale.footnoteLeading,
    gap: 'calc(var(--spacing) * 1.5)',
    borderRadius: 'var(--radius-md)',
    paddingInline: 'calc(var(--spacing) * 3)',
    ...TRANSITION_COLORS,
  },
  footerActionAccent: {
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: 'color-mix(in oklab, hsl(var(--primary) / 1) 40%, transparent)',
    backgroundColor: {
      default: 'color-mix(in oklab, hsl(var(--primary) / 1) 12%, transparent)',
      '@media (hover: hover)': {
        default: null,
        ':hover': 'color-mix(in oklab, hsl(var(--primary) / 1) 18%, transparent)',
      },
    },
    color: 'hsl(var(--primary) / 1)',
    boxShadow: '0 1px 2px 0 rgb(0 0 0 / 0.05)',
  },
  footerActionNeutral: {
    borderColor: 'color-mix(in oklab, hsl(var(--border) / 1) 60%, transparent)',
    backgroundColor: {
      default: 'color-mix(in oklab, hsl(var(--background) / 1) 60%, transparent)',
      '@media (hover: hover)': {
        default: null,
        ':hover': 'color-mix(in oklab, hsl(var(--muted) / 1) 55%, transparent)',
      },
    },
    color: {
      default: 'color-mix(in oklab, hsl(var(--foreground) / 1) 85%, transparent)',
      '@media (hover: hover)': { default: null, ':hover': 'hsl(var(--foreground) / 1)' },
    },
    boxShadow: 'none',
  },
  togglePadding: {
    lineHeight: textScale.footnoteLeading,
    paddingInline: 'calc(var(--spacing) * 2)',
  },
  editedFilesMobile: {
    borderRadius: 'var(--radius-lg)',
    borderColor: 'color-mix(in oklab, hsl(var(--border) / 1) 40%, transparent)',
    backgroundColor: 'color-mix(in oklab, hsl(var(--muted) / 1) 10%, transparent)',
  },
  stackTwo: {
    ':is(*) > :where(:not(:last-child))': {
      'margin-block-start': 0,
      'margin-block-end': 'calc(var(--spacing) * 2)',
    },
  },
  stackOneHalf: {
    ':is(*) > :where(:not(:last-child))': {
      'margin-block-start': 0,
      'margin-block-end': 'calc(var(--spacing) * 1.5)',
    },
  },
  stackTwoHalf: {
    ':is(*) > :where(:not(:last-child))': {
      'margin-block-start': 0,
      'margin-block-end': 'calc(var(--spacing) * 2.5)',
    },
  },
  noticeAlert: { marginBlockEnd: { default: 'calc(var(--spacing) * 2)', ':last-child': 0 } },

  // This private action contains plain text; no descendant reads the semantic label.
  userTextToggleInk: {
    [buttonTokens.ghostLabel]: 'hsl(var(--muted-foreground) / 1)',
    [colors.label]: {
      default: 'hsl(var(--muted-foreground) / 1)',
      '@media (hover: hover)': 'hsl(var(--foreground) / 1)',
    },
  },
  turnConfigTooltip: { [tooltip.maxWidth]: '20rem' },
  forkFooterSpacing: { marginRight: 'calc(var(--spacing) * 2)' },
  planCopySpacing: { marginRight: 'calc(var(--spacing) * -1)' },
  agentActivityRow: {
    paddingBottom: {
      default: themeSpace[2],
      '@media (min-width: 640px)': themeSpace[3],
    },
  },
  agentActivityProse: { maxWidth: '800px' },
  agentActivityStatus: {
    display: 'flex',
    width: '100%',
    alignItems: 'center',
    paddingInline: '4px',
    paddingBlock: themeSpace[0.5],
    color: themeColors.mutedForeground,
    userSelect: 'none',
  },
  agentActivityStatusMobile: { gap: themeSpace[1.5] },
  /** The collapsed group's label: it takes the rest of the row on mobile.
   *  `flex-initial` is the flex the label ends with on both layouts — the
   *  chevron follows the label rather than the column's far edge. */
  activityGroupLabelMobile: {
    minWidth: 0,
    flexGrow: 0,
    flexShrink: 1,
    flexBasis: 'auto',
  },
  activityGroupLabelDesktop: {
    minWidth: 0,
    flexGrow: 0,
    flexShrink: 1,
    flexBasis: 'auto',
    fontWeight: themeFontWeight.normal,
  },

  emptyState: {
    display: 'flex',
    justifyContent: 'center',
    paddingBlock: themeSpace[6],
    fontWeight: themeFontWeight.medium,
    color: themeColors.mutedForeground,
    textAlign: 'center',
  },
  emptyStateCentered: {
    display: 'flex',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    color: themeColors.mutedForeground,
  },

  streamRoot: {
    position: 'relative',
    backgroundColor: themeColors.background,
  },
  emptyStreamScroll: {
    display: 'flex',
    height: '100%',
    flexDirection: 'column',
    overflowY: 'auto',
  },
  conversationViewport: {
    position: 'relative',
    height: '100%',
    overflowX: 'hidden',
    paddingBottom: {
      default: themeSpace[5],
      '@media (min-width: 640px)': themeSpace[6],
    },
  },
  relative: { position: 'relative' },
  shrink0: { flexShrink: 0 },
  shrink0Pt2: { flexShrink: 0, paddingTop: themeSpace[2] },
  shrink0Pt1: { flexShrink: 0, paddingTop: themeSpace[1] },
  fill: {
    minHeight: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
  },
  fillInline: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
  },
  topFade: {
    pointerEvents: 'none',
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    height: themeSpace[12],
    backgroundImage:
      'linear-gradient(to bottom in oklab, hsl(var(--background)) 0%, transparent 100%)',
  },
  stickyWorkGroupClip: {
    pointerEvents: 'none',
    position: 'absolute',
    left: 0,
    right: 0,
    top: 'var(--conversation-top-inset, 0px)',
    zIndex: 5,
    overflow: 'hidden',
  },
  stickyWorkGroupInner: {
    willChange: 'transform',
  },
  stickyWorkGroupSurface: {
    backgroundColor: themeColors.background,
    paddingTop: conversation.proseGap,
    paddingBottom: themeSpace[1],
  },
  stickyWorkGroupFade: {
    pointerEvents: 'none',
    height: themeSpace[3],
    backgroundImage:
      'linear-gradient(to bottom in oklab, hsl(var(--background)) 0%, transparent 100%)',
  },
  stickyDisclosureButton: {
    pointerEvents: 'auto',
    width: 'fit-content',
    maxWidth: '100%',
  },
  bottomFade: {
    pointerEvents: 'none',
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: themeSpace[10],
    backgroundImage:
      'linear-gradient(to top in oklab, hsl(var(--background)) 0%, transparent 100%)',
  },
  scrollToLatestOverlay: {
    pointerEvents: 'none',
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: themeSpace[4],
  },
  justifyEnd: { display: 'flex', justifyContent: 'flex-end' },

  columnGap2: { display: 'flex', flexDirection: 'column', gap: themeSpace[2] },
  columnGap1_5: { display: 'flex', flexDirection: 'column', gap: themeSpace[1.5] },
  columnGap1: { display: 'flex', flexDirection: 'column', gap: themeSpace[1] },
  pt2: { paddingTop: themeSpace[2] },
  invisible: { visibility: 'hidden' },
  operationStatusCard: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: themeSpace[2.5],
    borderRadius: themeRadius.lg,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--border) / 0.7)',
    backgroundColor: 'hsl(var(--muted) / 0.25)',
    paddingInline: themeSpace[3],
    paddingBlock: themeSpace[2.5],
  },
  iconMd: {
    marginTop: themeSpace[0.5],
    height: themeSpace[4],
    width: themeSpace[4],
    flexShrink: 0,
  },
  iconMdPlain: {
    height: themeSpace[4],
    width: themeSpace[4],
  },
  fontSemibold: { fontWeight: themeFontWeight.semibold },
  fontMono: {
    fontFamily:
      'JetBrains Mono, SF Mono, Monaco, Inconsolata, Fira Code, Droid Sans Mono, Source Code Pro, monospace',
  },
  destructive: { color: themeColors.destructive },
  mutedForeground: { color: themeColors.mutedForeground },
  mutedForeground75: { color: 'hsl(var(--muted-foreground) / 0.75)' },
  foreground: { color: themeColors.foreground },
  primary: { color: themeColors.primary },
  fontMedium: { fontWeight: themeFontWeight.medium },
  mtHalf: { marginTop: themeSpace[0.5] },
  breakWords: { overflowWrap: 'break-word' },
  roundedMd: { borderRadius: themeRadius.md },
  resendSpinner: { width: 14, height: 14 },
  spinnerSm: {
    height: themeSpace[3],
    width: themeSpace[3],
    flexGrow: 0,
    flexShrink: 0,
  },
  dashedNoticeRule: {
    height: '1px',
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    opacity: 0.6,
  },

  noticeFrame: {
    width: '100%',
    overflow: 'hidden',
    borderRadius: themeRadius.lg,
  },
  iconSm: {
    height: themeSpace[3.5],
    width: themeSpace[3.5],
    flexShrink: 0,
  },
  /** The same glyph without a flex shrink rule, as the plain icons had. */
  iconSmPlain: {
    height: themeSpace[3.5],
    width: themeSpace[3.5],
  },
  noticeRow: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[3],
    paddingBlock: themeSpace[4],
  },
  noticeInlineRow: {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[3],
    paddingBlock: themeSpace[4],
  },
  noticeDivider: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    height: '1px',
    backgroundColor: themeColors.border,
  },
  noticeSourceRow: {
    display: 'flex',
    minWidth: 0,
    alignItems: 'baseline',
    gap: themeSpace[1],
  },
  noticeSourcePrefix: { flexShrink: 0 },
  noticeSourceButton: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: themeFontWeight.medium,
    color: themeColors.mutedForeground,
    textUnderlineOffset: '4px',
    ':hover': {
      color: themeColors.foreground,
      textDecorationLine: 'underline',
    },
  },
  noticeOriginLabel: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },

  retryButton: {
    position: 'relative',
    isolation: 'isolate',
    display: 'inline-grid',
    height: themeSpace[7],
    flexShrink: 0,
    placeItems: 'center',
    overflow: 'hidden',
    borderRadius: themeRadius.full,
    backgroundColor: 'hsl(var(--muted-foreground) / 0.04)',
    paddingInline: themeSpace[2.5],
    fontWeight: themeFontWeight.normal,
    fontVariantNumeric: 'tabular-nums',
    color: 'hsl(var(--foreground) / 0.8)',
    ...TRANSITION_COLORS,
    ':hover': { backgroundColor: 'hsl(var(--muted-foreground) / 0.07)' },
    ':disabled': { pointerEvents: 'none', opacity: control.disabledOpacity },
    /* The Tailwind `focus-visible:ring-1` this button used to carry declared a
       full box-shadow in the utilities layer, which erased the global inset
       focus ring. The button owned no ring of its own — it showed NO focus
       indicator — so keep that: no resting shadow, and no focus shadow. */
    boxShadow: { default: null, ':focus-visible': 'none' },
  },
  retryProgress: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    zIndex: -10,
    backgroundColor: 'hsl(var(--muted-foreground) / 0.08)',
    transitionProperty: 'width',
    transitionDuration: themeDuration[300],
    transitionTimingFunction: themeEasing.linear,
  },
  retryLabel: {
    position: 'relative',
    zIndex: 10,
    gridColumnStart: 1,
    gridRowStart: 1,
    visibility: {
      default: 'visible',
      [stylex.when.ancestor(':where(.group):hover')]: 'hidden',
      [stylex.when.ancestor(':where(.group):focus-visible')]: 'hidden',
      '@media (hover: none)': 'hidden',
    },
  },
  retryLabelAlternate: {
    position: 'relative',
    zIndex: 10,
    gridColumnStart: 1,
    gridRowStart: 1,
    visibility: {
      default: 'hidden',
      [stylex.when.ancestor(':where(.group):hover')]: 'visible',
      [stylex.when.ancestor(':where(.group):focus-visible')]: 'visible',
      '@media (hover: none)': 'visible',
    },
  },
  relativeZ10: { position: 'relative', zIndex: 10 },

  noticeStack: { paddingBlock: themeSpace[1] },
  /** A notice that sits on its own row is indented to sit apart from the
   *  conversation; inside a turn that same indent is a broken left edge. */
  noticeStackIndented: {
    default: null,
    '@container (min-width: 640px)': { paddingLeft: themeSpace[3] },
  },

  iconSmFlexNone: {
    height: themeSpace[3.5],
    width: themeSpace[3.5],
    flexGrow: 0,
    flexShrink: 0,
  },
  truncateMedium: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: themeFontWeight.medium,
  },

  userName: {
    maxWidth: 'calc(var(--spacing) * 40)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: themeFontWeight.medium,
  },
  tabular: { fontVariantNumeric: 'tabular-nums' },
  recoveryButton: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: themeSpace[1],
    borderRadius: themeRadius.sm,
    color: themeColors.destructive,
    textUnderlineOffset: '2px',
    ...TRANSITION_COLORS,
    ':hover': {
      color: 'hsl(var(--destructive) / 0.8)',
      textDecorationLine: 'underline',
    },
  },
  recoveryLabel: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: themeSpace[1],
    color: themeColors.destructive,
  },
  pendingLabel: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: themeSpace[1],
    color: themeColors.mutedForeground,
  },
  queuedBubbleFrame: {
    opacity: 0.78,
  },
  userRowEnd: {
    display: 'flex',
    width: '100%',
    minWidth: 0,
    alignItems: 'flex-start',
    justifyContent: 'flex-end',
  },
  userContentRow: {
    display: 'flex',
    width: '100%',
    minWidth: 0,
    justifyContent: 'flex-end',
    maxWidth: '100%',
  },
  userContentRowWide: { overflowX: 'auto' },
  userBubbleFrame: {
    position: 'relative',
    minWidth: 0,
    maxWidth: 'min(100%, 800px)',
  },
  userBubbleFrameEditing: { width: '100%' },
  userBubbleFrameFitted: { width: 'fit-content' },
  sendingSpinner: {
    display: { default: 'none', '@container (min-width: 520px)': 'block' },
    position: 'absolute',
    bottom: '13px',
    right: '100%',
    marginRight: themeSpace[1.5],
    height: themeSpace[4],
    width: themeSpace[4],
    color: themeColors.mutedForeground,
  },
  userTextFrame: {
    minWidth: 0,
    color: themeColors.foreground,
  },
  userTextFrameEditing: { width: '100%' },
  userTextFrameFitted: { width: 'fit-content' },
  userTextFrameWide: { minWidth: '480px' },
  // A window-width breakpoint must never lift the column bound: a narrow chat
  // pane in a wide window would let a quote chip (one unbreakable inline-flex
  // box) grow this fit-content frame past the column and onto the avatar.
  userTextFrameCapped: { maxWidth: 'min(100%, 800px)' },
  editingStack: {
    display: 'flex',
    minWidth: 0,
    maxWidth: '100%',
    flexDirection: 'column',
    alignItems: 'flex-end',
    gap: themeSpace[2],
  },

  /* ── The sender profile popover ───────────────────────────────────────── */
  avatarButton: {
    display: 'block',
    borderRadius: themeRadius.full,
    transitionProperty: 'opacity',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
    ':hover': { opacity: 0.85 },
    /* The Tailwind `focus-visible:ring-2 focus-visible:ring-offset-2` this
       button used to carry declared a full box-shadow in the utilities layer,
       which erased the global inset focus ring. It painted no ring of its own
       — the app forces Tailwind rings transparent — so the button showed NO
       focus indicator. Keep that: no resting shadow, and no focus shadow. */
    boxShadow: { default: null, ':focus-visible': 'none' },
  },
  profileBody: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[3.5],
    padding: themeSpace[4],
  },
  profileColumn: { minWidth: 0 },
  profileName: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: themeFontWeight.semibold,
    color: themeColors.foreground,
  },
  profileEmail: {
    marginTop: themeSpace[1],
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: themeColors.mutedForeground,
  },

  /* ── The turn's usage and timing panels ───────────────────────────────── */
  turnMetaPanel: {
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'hsl(var(--border) / 0.6)',
    paddingInline: themeSpace[3],
    paddingBlock: themeSpace[2.5],
  },
  turnMetaHeading: {
    marginBottom: themeSpace[1.5],
    fontWeight: themeFontWeight.medium,
    color: themeColors.foreground,
  },
  turnMetaRow: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: themeSpace[3],
    marginBlockStart: { default: null, ':not(:last-child)': 0 },
    marginBlockEnd: { default: null, ':not(:last-child)': themeSpace[1.5] },
  },
  turnConfigRows: { paddingInline: themeSpace[3], paddingBlock: themeSpace[2.5] },
  activityWarning: { color: themeColors.statusWarning },
  turnMetaLabel: {
    flexShrink: 0,
    color: themeColors.mutedForeground,
  },
  turnMetaValue: {
    minWidth: 0,
    textAlign: 'right',
    fontWeight: themeFontWeight.medium,
    fontVariantNumeric: 'tabular-nums',
    color: themeColors.foreground,
  },
  turnMetaValueWarning: {
    minWidth: 0,
    textAlign: 'right',
    fontWeight: themeFontWeight.medium,
    fontVariantNumeric: 'tabular-nums',
    color: themeColors.statusWarning,
  },
  /** The usage rows' value: the same shape, without the timing row's `min-w-0`. */
  usageValue: {
    textAlign: 'right',
    fontWeight: themeFontWeight.medium,
    fontVariantNumeric: 'tabular-nums',
    color: themeColors.foreground,
  },
  turnMetaHeadingBorder: {
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'hsl(var(--border) / 0.6)',
    paddingInline: themeSpace[3],
    paddingBlock: themeSpace[2],
  },
  turnConfigValue: {
    display: 'flex',
    minWidth: 0,
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: themeSpace[1.5],
    textAlign: 'right',
    fontWeight: themeFontWeight.medium,
    color: themeColors.foreground,
  },
  turnConfigValueText: { minWidth: 0, overflowWrap: 'break-word' },
  /** The turn-config trigger's own box: the size the footer gives it. */
  turnConfigButtonSize: {
    height: themeSpace[7],
    width: themeSpace[7],
  },

  /* ── The turn configuration button ────────────────────────────────────── */
  turnConfigButton: {
    display: 'inline-flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: themeRadius.sm,
    color: themeColors.mutedForeground,
    ...TRANSITION_COLORS,
    ':hover': {
      backgroundColor: 'hsl(var(--hover) / 0.5)',
      color: themeColors.foreground,
    },
    /* The Tailwind `focus-visible:ring-1` this button used to carry declared a
       full box-shadow in the utilities layer, which erased the global inset
       focus ring. The button owned no ring of its own — it showed NO focus
       indicator — so keep that: no resting shadow, and no focus shadow. */
    boxShadow: { default: null, ':focus-visible': 'none' },
  },

  /* ── The disclosure chevron ───────────────────────────────────────────── */
  chevron: {
    display: 'inline-flex',
    flexGrow: 0,
    flexShrink: 0,
    transformOrigin: 'center',
    color: themeColors.mutedForeground,
  },
  chevronHoverOnly: {
    opacity: 0,
    transitionProperty: 'opacity',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
    [stylex.when.ancestor(':where(.group):hover')]: { opacity: 1 },
    [stylex.when.ancestor(':where(.group):focus-visible')]: { opacity: 1 },
  },
  chevronInner: { display: 'inline-flex', transformOrigin: 'center' },
  chevronIconEm: { height: '1em', width: '1em' },
  processIcon: {
    height: themeSpace[3.5],
    width: themeSpace[3.5],
    flexShrink: 0,
    color: 'hsl(var(--muted-foreground) / 0.7)',
  },
  processIconEm: { height: '1em', width: '1em', flexShrink: 0 },

  /* ── The activity step ────────────────────────────────────────────────── */
  activityStepIcon: { display: 'inline-flex', flexShrink: 0 },
  activityStepBody: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
  },
  activityStepTitle: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    ...TRANSITION_COLORS,
    [stylex.when.ancestor(':where(.group):hover')]: { color: themeColors.foreground },
  },
  activityStepBodyText: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  /** The one-line process status: the group header's box and type. */
  processLineMobile: {
    columnGap: themeSpace[1.5],
    paddingRight: themeSpace[1],
  },

  /* ── The assistant turn's action bar ──────────────────────────────────── */
  actionBar: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'flex-start',
    color: themeColors.mutedForeground,
  },
  actionBarMobile: { minHeight: themeSpace[6], gap: themeSpace[1] },
  actionBarDesktop: { minHeight: themeSpace[7], gap: themeSpace[2] },
  actionBarHidden: {
    opacity: 0,
    transitionProperty: 'opacity',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
    ':focus-within': { opacity: 1 },
  },
  actionBarVisible: { opacity: 1 },
  actionBarLead: {
    flexShrink: 0,
    fontVariantNumeric: 'tabular-nums',
  },
  actionBarButtons: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[0.5],
    marginRight: '-7px',
  },
  actionButtons: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: themeSpace[2],
    paddingInline: themeSpace[2],
  },

  /* ── The assistant turn's shell ───────────────────────────────────────── */
  turnShell: { width: '100%' },
  turnShellWide: { overflowX: 'auto' },
  turnProse: {
    maxWidth: '800px',
    overflowWrap: 'break-word',
  },
  turnProseForeground: { color: themeColors.foreground },
  turnProseMuted: { color: themeColors.mutedForeground },
  turnProseWide: { minWidth: '480px' },
  turnStatusPad: { paddingBottom: themeSpace[2] },
  turnStatusPadTop: { paddingTop: themeSpace[1] },
  turnStatusPadTopWide: { paddingTop: themeSpace[3] },
  turnStatusPadBottom: { paddingBottom: themeSpace[1.5] },

  /* ── The image attachments ────────────────────────────────────────────── */
  imageRow: {
    display: 'flex',
    width: '100%',
    flexWrap: 'wrap',
    gap: themeSpace[2],
  },
  imageRowFull: { display: 'flex', width: '100%' },
  imageRowEnd: {
    justifyContent: 'flex-end',
    paddingInline: themeSpace[2],
    paddingTop: themeSpace[1],
  },
  imageRowStart: { justifyContent: 'flex-start' },
  imageBlock: {
    /* 12px: the shared radius of every top-level conversation card (file
       card, proposed plan, permission record). An 8px frame beside them
       read as a different family of object. */
    overflow: 'hidden',
    borderRadius: themeRadius.xl,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--border) / 0.7)',
    backgroundColor: 'hsl(var(--muted) / 0.2)',
  },
  imageBlockFull: {
    display: 'inline-flex',
    maxWidth: '100%',
    flexDirection: 'column',
  },
  imageFrameThumbnailLarge: {
    height: { default: '9rem', '@media (min-width: 640px)': '10rem' },
    width: { default: '9rem', '@media (min-width: 640px)': '10rem' },
    flexShrink: 0,
  },
  imageFrameThumbnailSmall: { height: '6rem', width: '6rem', flexShrink: 0 },
  imageFrameWidth: {
    width: {
      default: '14rem',
      '@media (min-width: 640px)': '18rem',
      '@media (min-width: 768px)': '20rem',
    },
    maxWidth: '100%',
  },
  imageFrameFullHeight: { height: '9rem' },
  imageErrorBox: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    paddingInline: themeSpace[3],
    paddingBlock: themeSpace[4],
    color: themeColors.mutedForeground,
  },
  imageErrorBoxThumbnail: { padding: themeSpace[2] },
  imageErrorBoxFull: { minHeight: themeSpace[24] },
  imageButtonThumbnail: { display: 'block' },
  imageButtonFull: { display: 'inline-flex', maxWidth: '100%' },
  imageThumbnail: { objectFit: 'cover' },
  imageFull: {
    display: 'block',
    maxHeight: '10.5rem',
    maxWidth: '100%',
    objectFit: 'contain',
  },

  fileOverflow: {
    paddingInline: themeSpace[1],
    color: themeColors.mutedForeground,
  },

  toolVerb: { color: 'color-mix(in oklab, hsl(var(--foreground) / 1) 90%, transparent)' },

  planCard: {
    borderRadius: themeRadius.lg,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--border) / 0.7)',
    backgroundColor: 'hsl(var(--background) / 0.8)',
    padding: themeSpace[2.5],
  },
  planHeading: {
    marginBlockEnd: 'calc(var(--spacing) * 2)',
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[2],
    fontWeight: themeFontWeight.semibold,
    textTransform: 'uppercase',
    letterSpacing: '0.025em',
    color: themeColors.mutedForeground,
  },
  planEntryCard: {
    marginBlockEnd: { default: 'calc(var(--spacing) * 1.5)', ':last-child': 0 },
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[1],
    borderRadius: themeRadius.md,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--border) / 0.6)',
    backgroundColor: 'hsl(var(--background) / 0.6)',
    padding: themeSpace[2.5],
  },
  planEntryHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: themeSpace[1.5],
  },
  planEntryTitle: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[1.5],
    fontWeight: themeFontWeight.medium,
  },
  planEntryText: { overflowWrap: 'break-word' },
  planStatusPending: { color: themeColors.mutedForeground },
  planStatusInProgress: { color: themeColors.statusInfo },
  planStatusCompleted: { color: themeColors.statusSuccess },

  /* ── The proposed plan panel ──────────────────────────────────────────── */
  planPanelHeader: {
    marginBlock: 'calc(var(--spacing) * -1)',
    marginLeft: 'calc(var(--spacing) * -1)',
    display: 'flex',
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    alignItems: 'center',
    gap: themeSpace[2],
    borderRadius: themeRadius.sm,
    paddingTop: themeSpace[1],
    paddingBottom: themeSpace[1],
    paddingLeft: themeSpace[1],
    textAlign: 'left',
  },
  planPanelChevron: {
    height: themeSpace[3.5],
    width: themeSpace[3.5],
    flexShrink: 0,
    color: themeColors.mutedForeground,
    transitionProperty: 'transform, translate, scale, rotate',
    transitionDuration: themeDuration[200],
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
  },
  planPanelChevronOpen: { transform: 'rotate(90deg)' },
  planPanelBody: { maxHeight: 'calc(var(--spacing) * 56)', overflow: 'hidden' },
  planPanelFade: {
    pointerEvents: 'none',
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: themeSpace[10],
    backgroundImage:
      'linear-gradient(to top in oklab, hsl(var(--background) / 0.95) 0%, transparent 100%)',
  },

  /* ── The goal marker ──────────────────────────────────────────────────── */
  goalRow: {
    display: 'flex',
    width: '100%',
    minWidth: 0,
    alignItems: 'center',
    gap: themeSpace[2],
    color: themeColors.mutedForeground,
  },
  goalIcon: {
    height: themeSpace[3],
    width: themeSpace[3],
    flexShrink: 0,
  },
  goalStatusIcon: {
    height: themeSpace[2.5],
    width: themeSpace[2.5],
    flexShrink: 0,
  },
  goalStatusPulse: {
    animationName: pulseKeyframes,
    animationDuration: '2s',
    animationTimingFunction: 'cubic-bezier(0.4, 0, 0.6, 1)',
    animationIterationCount: 'infinite',
  },
  goalObjective: {
    display: 'block',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  goalObjectiveCleared: { textDecorationLine: 'line-through' },

  /* ── The tool call card ───────────────────────────────────────────────── */
  toolCallHeader: {
    display: 'flex',
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    alignItems: 'flex-start',
    gap: themeSpace[1.5],
  },
  toolCallStatusDanger: { color: themeColors.statusDanger },
  toolCallTitleRow: {
    display: 'flex',
    minWidth: 0,
    alignItems: 'center',
    gap: '0.3em',
  },
  toolCallFileVerb: {
    flexShrink: 0,
    whiteSpace: 'nowrap',
  },
  toolCallFileVerbActivity: {
    ...TRANSITION_COLORS,
    [stylex.when.ancestor(':where(.group):hover')]: { color: themeColors.foreground },
  },
  toolCallFileLink: {
    display: 'inline-flex',
    minWidth: 0,
    maxWidth: 'min(100%, 20rem)',
    flexShrink: 1,
    alignItems: 'center',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  toolCallFileChip: {
    display: 'inline-flex',
    minWidth: 0,
    maxWidth: '240px',
    flexShrink: 1,
    alignItems: 'center',
    gap: themeSpace[1],
    borderRadius: themeRadius.md,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--border) / 0.6)',
    paddingInline: themeSpace[2],
    paddingBlock: themeSpace[0.5],
  },
  toolCallFileChipHover: { ':hover': { backgroundColor: 'hsl(var(--hover) / 0.6)' } },
  toolCallCursor: { cursor: 'pointer' },
  toolCallFileName: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  toolCallFileNameHover: {
    textUnderlineOffset: '2px',
    ...TRANSITION_COLORS,
    [stylex.when.ancestor(':where(.group):hover')]: { color: themeColors.foreground },
    ':hover': { textDecorationLine: 'underline' },
  },
  toolCallFileIcon: {
    height: themeSpace[3.5],
    width: themeSpace[3.5],
    flexShrink: 0,
    filter: 'grayscale(100%)',
  },
  toolTitle: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },

  /* ── The tool content ─────────────────────────────────────────────────── */
  toolContentLabel: {
    marginBlockStart: 0,
    marginBlockEnd: 'calc(var(--spacing) * 2)',
    fontWeight: themeFontWeight.medium,
    color: themeColors.mutedForeground,
  },
  toolImage: {
    maxHeight: 'calc(var(--spacing) * 80)',
    width: '100%',
    borderRadius: themeRadius.lg,
    objectFit: 'contain',
  },
  toolAudio: { width: '100%' },
  toolResourceCard: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[2],
    borderRadius: themeRadius.md,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--border) / 0.6)',
    backgroundColor: 'hsl(var(--muted) / 0.2)',
    padding: themeSpace[3],
    color: themeColors.mutedForeground,
  },
  toolResourceLink: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[2],
    borderRadius: themeRadius.md,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--border) / 0.6)',
    backgroundColor: 'hsl(var(--muted) / 0.2)',
    padding: themeSpace[3],
    color: themeColors.primary,
  },
  toolResourceDownload: { color: themeColors.primary },
  toolPermissionRow: {
    display: 'flex',
    minHeight: themeSpace[7],
    width: '100%',
    alignItems: 'flex-start',
    gap: themeSpace[1.5],
    paddingBlock: themeSpace[1],
  },
  toolPermissionLabel: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },

  /* ── The collapsible card ─────────────────────────────────────────────── */
  collapsibleContainer: { borderRadius: themeRadius.xl },
  collapsibleButton: TRANSITION_COLORS,
  collapsibleCursorPointer: { cursor: 'pointer' },
  collapsibleCursorDefault: { cursor: 'default' },
  collapsibleHeaderRow: {
    display: 'flex',
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    alignItems: 'center',
    gap: themeSpace[1.5],
  },
  collapsibleChevron: {
    height: themeSpace[3.5],
    width: themeSpace[3.5],
    flexGrow: 0,
    flexShrink: 0,
    color: 'currentcolor',
    transitionProperty: 'transform, translate, scale, rotate',
    transitionDuration: themeDuration[200],
    transitionTimingFunction: themeEasing.out,
  },
  collapsibleChevronOpen: { transform: 'rotate(90deg)' },
  collapsibleAside: { display: 'flex', alignItems: 'center', gap: themeSpace[2] },
  collapsibleBody: {
    paddingInline: themeSpace[2],
    paddingBottom: themeSpace[1],
  },
  worktreeScriptContainer: { width: '100%', maxWidth: '760px' },
  collapsibleBodyFlushInline: { paddingInline: 0 },
  activityToolContainer: { borderRadius: 'var(--radius-md)' },
  activityToolBody: {
    paddingInline: 0,
    paddingBottom: 'calc(var(--spacing) * 1.5)',
    paddingTop: 'calc(var(--spacing) * 1)',
  },
  toolBody: {
    paddingInline: 0,
    paddingBottom: 'calc(var(--spacing) * 1)',
    paddingTop: 'calc(var(--spacing) * 1.5)',
  },

  /* ── The thought card ─────────────────────────────────────────────────── */
  thoughtLabel: {
    fontWeight: themeFontWeight.semibold,
    color: themeColors.mutedForeground,
  },
  thoughtBody: { color: 'hsl(var(--muted-foreground) / 0.7)' },

  /** The visually hidden block Tailwind's `sr-only` compiles to. */
  visuallyHidden: {
    position: 'absolute',
    width: '1px',
    height: '1px',
    padding: 0,
    margin: '-1px',
    overflow: 'hidden',
    clip: 'rect(0, 0, 0, 0)',
    whiteSpace: 'nowrap',
    borderWidth: 0,
  },
});

function useSessionCopyWorkspaceId(): string | undefined {
  const readonlyPresentation = useContext(SessionReadonlyContext);
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  return readonlyPresentation ? undefined : (workspaceId ?? undefined);
}

// Survives virtual-scroll unmount/remount so expand/collapse state is not lost
// when the user scrolls a message out of the VList buffer and back.
export interface BubbleExpandState {
  /** Keyed by `AssistantTurnRenderSegment.key`: a turn can have more than one
   *  foldable region (plan, then the approved implementation). */
  readonly expandedWorkedGroups: Readonly<Record<string, boolean>>;
  readonly expandedGroups: Readonly<Record<string, boolean>>;
  readonly expandedByIndex: Readonly<Record<number, boolean>>;
  readonly planOpen: boolean;
}
export type SelectionTurnLayout = {
  finished: boolean;
  expandState: BubbleExpandState;
  activeSearchBlockId: string | null;
};
type SearchContainerProps = ComponentPropsWithoutRef<'div'> & {
  'data-search-block-id'?: string;
  'data-search-result-id'?: string;
};
const expandStateCache = new Map<string, BubbleExpandState>();
const MAX_EXPAND_CACHE = 500;

function getExpandState(messageId: string): BubbleExpandState {
  return (
    expandStateCache.get(messageId) ?? {
      expandedWorkedGroups: {},
      expandedGroups: {},
      expandedByIndex: {},
      planOpen: false,
    }
  );
}

function setExpandState(messageId: string, state: BubbleExpandState): void {
  expandStateCache.set(messageId, state);
  // Evict oldest entries if too large
  if (expandStateCache.size > MAX_EXPAND_CACHE) {
    const firstKey = expandStateCache.keys().next().value;
    if (firstKey !== undefined) {
      expandStateCache.delete(firstKey);
    }
  }
}

const getFileNameFromPath = (filePath: string): string => {
  const normalized = filePath.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? filePath;
};

export interface SessionMessageItem {
  type: 'message';
  sessionId: SessionId;
  message: SessionHistoryParsed;
  /** Absolute position of the turn in the conversation (`ConversationView` index). */
  turnIndex: number;
}

export interface EmptySessionItem {
  type: 'empty';
}

/**
 * A turn the view has not hydrated: renders as `TurnPlaceholderRow` under the
 * turn's id so hydration swaps content beneath a stable Virtua key.
 */
export interface PlaceholderSessionItem {
  type: 'placeholder';
  row: TurnIndexRow;
  turnIndex: number;
}

export type MessageFileDiffEntriesByTurn = Readonly<
  Record<string, readonly AssistantEditedFileEntry[]>
>;

const EMPTY_EDITED_FILE_ENTRIES: readonly AssistantEditedFileEntry[] = [];

export type ChatStreamItem = SessionMessageItem | EmptySessionItem | PlaceholderSessionItem;

type AssistantVirtualContent =
  | { kind: 'plan' }
  /** Coordinator conversation: one chat bubble per `lody_coordinator_send_message` call. */
  | {
      kind: 'coordinator_bubble';
      entry: Extract<MessageContent, { type: 'coordinator_message' }>;
      itemIndex: number;
      /** First bubble of this turn: carries the avatar, name and time. */
      isRunStart: boolean;
      /** Bubble was marked as read by the user and is currently shown inside an expanded read group. */
      isRead?: boolean;
    }
  /** Coordinator conversation: collapsible disclosure row for consecutive read Bot messages. */
  | {
      kind: 'coordinator_read_group_header';
      groupKey: string;
      bubbleKeys: readonly string[];
      count: number;
      expanded: boolean;
    }
  /** Coordinator conversation: standalone proactive next-step or decision card. */
  | {
      kind: 'coordinator_card';
      entry: Extract<MessageContent, { type: 'coordinator_message' }>;
      itemIndex: number;
    }
  /** Coordinator conversation: error/warning notice attached to a coordinator turn. */
  | {
      kind: 'coordinator_notice';
      notice: Extract<MessageContent, { type: 'system_notice' }>;
      itemIndex: number;
    }
  | {
      kind: 'worked_group_header';
      segmentKey: string;
      expanded: boolean;
      isLive: boolean;
      durationMs: number | null;
    }
  | { kind: 'content'; block: Extract<AssistantTurnRenderBlock, { kind: 'content' }> }
  | {
      kind: 'activity_group_header';
      block: Extract<AssistantTurnRenderBlock, { kind: 'activity_group' }>;
      segmentKey: string;
      expanded: boolean;
      isThinking: boolean;
    }
  | {
      kind: 'activity_detail';
      entry: AssistantActivityRenderItem;
      groupKey: string;
      showThoughtLabel: boolean;
      isThinking: boolean;
    }
  | { kind: 'subagent_tasks' }
  | {
      kind: 'footer';
      showDuration: boolean;
      /** The turn is the conversation's last one and has not ended, so an
       *  available streaming copy action stays visibly active. */
      isLive: boolean;
    };

type AssistantChatVirtualRow = {
  type: 'assistant';
  key: string;
  messageIndex: number;
  itemIndex?: number;
  item: SessionMessageItem;
  content: AssistantVirtualContent;
  isWorkedDetail?: boolean;
  isLastRowForMessage: boolean;
  isFirstRowForMessage?: boolean;
  endsRound?: boolean;
};

type StandardChatVirtualRow = {
  groupedItems?: SessionMessageItem[];
  type: 'standard';
  key: string;
  /** Absolute turn index (the `empty` item uses its list position). */
  messageIndex: number;
  item: SessionMessageItem | EmptySessionItem;
};

type PlaceholderChatVirtualRow = {
  type: 'placeholder';
  key: string;
  messageIndex: number;
  item: PlaceholderSessionItem;
};

type LocalUserChatVirtualRow = {
  type: 'local-user';
  key: string;
  /** -1 until the authoritative directory contains this input. */
  messageIndex: number;
  content: ReactNode;
};

type ChatVirtualRow =
  | AssistantChatVirtualRow
  | StandardChatVirtualRow
  | PlaceholderChatVirtualRow
  | LocalUserChatVirtualRow;

/** One row per placeholder item, identity-stable while the item is. */

export interface SessionChatStreamHandle {
  scrollToBottom: () => void;
  scrollToIndex: (index: number, smooth?: boolean) => void;
  /**
   * Hold the user message `messageId` at the top of the viewport, with room
   * reserved below it for the reply, as soon as its row is rendered.
   */
  anchorMessage: (messageId: string) => void;
}

export type SessionChatUser =
  | {
      name?: string | null;
      image?: string | null;
      email?: string | null;
    }
  | null
  | undefined;

/**
 * What the inline edit-and-resend editor reports on save: the raw text plus
 * the committed mention ranges measured against it, so the caller can run the
 * same before-send expansion a composer send does.
 */
export type UserMessageEditSubmission = {
  text: string;
  mentions: readonly MentionRange[];
  /** Transcript spans after expansion + trim; carried into the replacement
   *  turn's text block so the bubble can repaint the user's own wording. */
  spans?: MessageTextSpan[];
};

/**
 * The mention sources the session's composer resolves for the row's editor.
 * Surfaces without a composer (share page, tour) leave this unset and the
 * editor degrades to a plain textarea.
 */
export type UserMessageEditMentionContext = {
  sessionSource?: UserMessageEditorProps['sessionSource'];
  mentionSource?: MentionProjectSource;
  availableCommands?: AcpCommandSummary[];
  skillAgent?: SkillMentionAgent;
};

export interface AssistantMessageAction {
  id: string;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  icon?: ElementType<{ className?: string }>;
  tone?: 'default' | 'accent';
}

export interface CapacityRetryControl {
  noticeId: string;
  retryInSeconds: number | null;
  retryRemainingRatio: number | null;
  pending: boolean;
  canRetry: boolean;
  autoRetryEnabled: boolean;
  autoRetryExhausted: boolean;
  retry: () => void;
  stopAutoRetry: () => void;
}

// Exported for focused message/action binding tests.
export const resolveAssistantMessageActions = (
  messageId: string,
  actionsMessageId: string | null | undefined,
  actions: AssistantMessageAction[] | undefined
): AssistantMessageAction[] | undefined => (messageId === actionsMessageId ? actions : undefined);

export type GoalCommand = SessionGoalCommand;

export type VisibleTurnRange = { from: number; to: number };

/** Exposes row identity at the measurement boundary without inspecting message DOM. */
const NativeSelectionRowsContext = createContext<{
  rows: readonly SelectableConversationRow[];
  leading: number;
  held: ReadonlySet<string>;
}>({ rows: [], leading: 0, held: new Set() });
// Keys of the list rows that are not conversation rows (the engine keys every row).
const LEADING_ROW_KEY = '\u0000leading';
const AGENT_ACTIVITY_ROW_KEY = '\u0000agent-activity';
const TRAILING_ROW_KEY = '\u0000trailing';

function ConversationVirtualRow({ index, ...props }: ConversationRowComponentProps) {
  const { rows, leading, held } = useContext(NativeSelectionRowsContext);
  const row = rows[index - leading];
  // Row tooltips, popovers and context menus mount on the first hover or focus
  // (see `ui/interaction-arm.tsx`): they were over a third of a switch's mounts.
  const { armed, armHandlers } = useInteractionArm();
  return (
    <NativeTextSelectionHoldContext.Provider value={!!row && held.has(row.turnId)}>
      <InteractionArmedProvider value={armed}>
        <div
          {...props}
          {...armHandlers}
          data-virtual-index={index}
          data-conversation-row-key={row?.key}
          data-conversation-turn-id={row?.turnId}
        />
      </InteractionArmedProvider>
    </NativeTextSelectionHoldContext.Provider>
  );
}

export interface UnreadEntryAnchor {
  token: number;
  active: boolean;
  synced: boolean;
}

export interface SessionChatStreamViewProps {
  /** Optional for static readers; the connected stream supplies its windowed history. */
  conversationView?: ConversationView | null;
  initialWindowReady?: boolean;
  /**
   * The stream is on screen. A hidden surface kept mounted under
   * `display: none` passes false: its scroll engine pauses until shown.
   */
  isVisible?: boolean;
  unreadEntry?: UnreadEntryAnchor | null;
  items: ChatStreamItem[];
  sessionId: SessionId;
  /**
   * Reports the turn indexes currently inside the viewport (`[from, to)`), on
   * scroll and after the initial position restore. The connected stream turns
   * this into the hydrated window.
   */
  onVisibleTurnRangeChange?: (range: VisibleTurnRange) => void;
  onRetainedTurnIdsChange?: (ids: ReadonlySet<string>) => void;
  /** The outline hovered a round with no preview yet; hydrate it so one appears. */
  onOutlinePreviewRound?: (turnIndex: number) => void;
  className?: string;
  xstyle?: stylex.StyleXStyles;
  /** Scrolls as the first conversation row (for example, Session provenance). */
  leadingContent?: ReactNode;
  /** UI-only accepted inputs; never added to history, outline, export or dispatch facts. */
  localUserMessages?: readonly { id: string; content: ReactNode }[];
  /** Attachment preparation and action errors after the message rows. */
  trailingContent?: ReactNode;
  emptyState?: ReactNode;
  onAtBottomChange?: (atBottom: boolean) => void;
  showScrollToLatest?: boolean;
  sendMessage?: (message: ClientToServer) => void;
  renderMessageRow: (args: { message: SessionHistoryParsed; sessionId: SessionId }) => ReactNode;
  onFileDiffClick?: (turnId: string, filePath: string) => void;
  onFilePathClick?: (filePath: string, options?: { pathKind: 'canonical' }) => void;
  /** Returns true when an HTML attachment click was routed to a richer surface. */
  onOpenHtmlFile?: (file: SessionFilePayload) => boolean;
  /** Returns true when the host opened the attachment preview in its side panel. */
  onOpenFileAttachment?: (file: SessionFilePayload, sessionId: SessionId) => boolean;
  onAnnotateImage?: (selection: DocumentSelection) => boolean;
  lastAssistantMessageId?: string | null;
  lastCompletedAssistantMessageId?: string | null;
  messageFileDiffEntriesByTurn?: MessageFileDiffEntriesByTurn;
  assistantActions?: AssistantMessageAction[];
  assistantActionsMessageId?: string | null;
  onCopyContext?: (messageId: string) => void;
  onForkLastAssistant?: (turnId: string, destination?: SessionForkDestination) => void;
  forkWorktreeAvailability?: SessionForkWorktreeAvailability;
  onForkWorktreeMenuOpen?: () => void;
  forkingAssistantMessageId?: string | null;
  agentActivityLabel?: string | null;
  agentActivityTone?: AgentActivityTone;
  /** The status is live work (not waiting on the user): shimmer it. */
  agentActivityShimmer?: boolean;
  /**
   * What presence says the session is doing. Only a running session's newest
   * turn reports a running time and a last update; `null` when nothing runs.
   */
  liveTurnActivity?: LiveTurnActivity | null;
  /** Whether, and since when, this client receives the session's history live. */
  historyLive?: HistoryLiveWindow;
  /** Last output instant reported by the daemon via session presence (local clock ms). */
  presenceLastOutputAt?: number | null;
  conversationFontSize?: ConversationFontSize;
  /** Full-page overlay that keeps the conversation outline independent of composer height. */
  outlineOverlayRoot?: HTMLElement | null;
  /**
   * When true, prevents sticky auto-scroll from fighting programmatic scrolls
   * (e.g. during search result navigation).
   */
  suppressStickyAutoScrollRef?: React.RefObject<boolean>;
}

/* Exported so the turn footer can be driven through its real gate in tests: an
   UNFINISHED turn renders its action bar only when a copy-context handler
   exists, which is exactly the state whose leading duration slot this file
   fills. */
export const SessionChatActionContext = createContext<{
  sendMessage?: (message: ClientToServer) => void;
  openHtmlFile?: (file: SessionFilePayload) => boolean;
  /** Opens an attachment preview in the host's side panel; false when it has none. */
  openFileAttachment?: (file: SessionFilePayload, sessionId: SessionId) => boolean;
  openLocalFile?: (path: string, options?: { pathKind: 'canonical' }) => void;
  copyContext?: (messageId: string) => void;
}>({});
const SessionImagePreviewContext = createContext<{
  openImagePreview: (imageKey: string) => void;
} | null>(null);

/**
 * Everything the liveness labels need to judge a running turn. `clock` is the
 * stream's `ConversationView`, whose `lastUpdateAt` is an in-memory stamp read
 * on each label's own tick; the rest changes only with presence or sync state.
 */
type LiveTurnContextValue = {
  clock: Pick<ConversationView, 'lastUpdateAt'> | null;
  activity: LiveTurnActivity | null;
  live: HistoryLiveWindow;
  presenceLastOutputAt: number | null;
};

const LiveTurnContext = createContext<LiveTurnContextValue | null>(null);
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const QueuedUserTurnIdsContext = createContext<ReadonlySet<string>>(EMPTY_STRING_SET);

export function collectQueuedBehindActiveAssistantIds(
  items: readonly ChatStreamItem[]
): ReadonlySet<string> {
  const queued = new Set<string>();
  let hasUnfinishedAssistant = false;
  for (const item of items) {
    if (item.type === 'placeholder') {
      if (item.row.role === 'assistant') {
        hasUnfinishedAssistant = item.row.finished !== true && typeof item.row.endedAt !== 'number';
      }
      continue;
    }
    if (item.type !== 'message') continue;
    const { message } = item;
    if (message.role === 'assistant') {
      hasUnfinishedAssistant = message.finished !== true && typeof message.endedAt !== 'number';
      continue;
    }
    if (message.role !== 'user' || !hasUnfinishedAssistant) continue;
    if (message.inputConfig?._lodyDeliveryKind === 'steer') continue;
    if (isSessionHistoryStatusAwaitingStart(resolveSessionHistoryStatus(message))) {
      queued.add(message.id);
    }
  }
  return queued;
}

const isTrailingAwaitingUserRow = (row: ChatVirtualRow | undefined): boolean => {
  if (row?.type !== 'standard' || row.item.type !== 'message') return false;
  const { message } = row.item;
  if (message.role !== 'user') return false;
  if (message.inputConfig?._lodyDeliveryKind === 'steer') return false;
  const status = resolveSessionHistoryStatus(message);
  return status === 'pending_apply' || isSessionHistoryStatusAwaitingStart(status);
};

/** Callers that do not track live sync report no live window. */
const NOT_LIVE: HistoryLiveWindow = { sync: 'syncing', since: null };

/** The running turn's liveness at `nowMs`, or `null` when presence says nothing runs. */
const useRunningTurnLiveness = (nowMs: number): TurnLiveness | null => {
  const live = useContext(LiveTurnContext);
  if (!live?.activity) return null;
  return resolveTurnLiveness({
    activity: live.activity,
    sync: live.live.sync,
    liveSince: live.live.since,
    lastUpdateAt: live.clock?.lastUpdateAt ?? null,
    presenceLastOutputAt: live.presenceLastOutputAt,
    nowMs,
  });
};

/** Live work reads in the process tone; waiting on the user in the warning tone. */
export type AgentActivityTone = 'primary' | 'warning';

/**
 * The live status at the bottom of the conversation ("Thinking", "Working",
 * startup and permission states). It reads as the next collapsed activity-group
 * label (same rail, type and tone) and shimmers while work is in progress;
 * when the live turn already ends in a collapsed group, that label shimmers
 * instead and this row is not rendered.
 */
export const AgentActivityRow = ({
  label,
  tone = 'primary',
  shimmer,
  message,
  conversationFontSize = DEFAULT_CONVERSATION_FONT_SIZE,
}: AgentActivityStatusProps & {
  conversationFontSize?: ConversationFontSize;
}) => {
  return (
    <ConversationColumn
      className={stylex.props(viewStyles.agentActivityRow).className}
      data-agent-activity-row=""
    >
      <div
        {...stylex.props(viewStyles.agentActivityProse)}
        style={conversationTextFontSizeStyle(conversationFontSize)}
      >
        <AgentActivityStatus label={label} tone={tone} shimmer={shimmer} message={message} />
      </div>
    </ConversationColumn>
  );
};

type AgentActivityStatusProps = {
  label: string;
  tone?: AgentActivityTone;
  shimmer: boolean;
  /** The live turn the status belongs to: its running duration joins the label. */
  message?: LiveActivityMessage | null;
};

/** The status label itself, shaped like a collapsed activity-group label. */
const AgentActivityStatus = ({
  label,
  tone = 'primary',
  shimmer,
  message,
}: AgentActivityStatusProps) => {
  const isMobile = useIsMobile();
  return (
    <div
      role="status"
      aria-live="polite"
      data-agent-activity-status=""
      {...stylex.props(
        viewStyles.agentActivityStatus,
        isMobile && viewStyles.agentActivityStatusMobile
      )}
    >
      <span
        {...withClassName(
          stylex.props(
            isMobile ? viewStyles.activityGroupLabelMobile : viewStyles.activityGroupLabelDesktop,
            isMobile ? conversationSurface.processText : activityTypography.control,
            tone === 'warning' && viewStyles.activityWarning
          ),
          shimmer ? 'agent-shimmer' : undefined
        )}
      >
        {message && tone !== 'warning' ? (
          <LiveActivityLabel label={label} message={message} />
        ) : (
          label
        )}
      </span>
    </div>
  );
};

type ModelProvider = 'anthropic' | 'openai' | 'unknown';

const getModelProvider = (modelInfo?: { modelId?: string; name?: string }): ModelProvider => {
  if (!modelInfo) return 'anthropic';
  const modelId = modelInfo.modelId?.toLowerCase() ?? '';
  const name = modelInfo.name?.toLowerCase() ?? '';

  if (
    modelId.includes('gpt') ||
    modelId.includes('codex') ||
    name.includes('gpt') ||
    name.includes('codex')
  ) {
    return 'openai';
  }

  if (
    modelId.includes('claude') ||
    modelId.includes('sonnet') ||
    modelId.includes('haiku') ||
    modelId.includes('opus') ||
    name.includes('claude') ||
    name.includes('sonnet') ||
    name.includes('haiku') ||
    name.includes('opus')
  ) {
    return 'anthropic';
  }

  return 'anthropic';
};

/** Base model name only — no reasoning effort / mode suffix. */
const formatAssistantModelBaseName = (modelInfo: { name?: string }): string =>
  stripRecommended(modelInfo.name ?? '');

const humanizeConfigKey = (key: string): string => {
  const known: Record<string, string> = {
    reasoning_effort: 'Reasoning',
    effort: 'Reasoning',
    thought_level: 'Reasoning',
    'fast-mode': 'Fast mode',
    fast: 'Fast mode',
    collaboration_mode: 'Plan mode',
    mode: 'Mode',
  };
  if (known[key]) return known[key];
  return key
    .replace(/[-_]/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\b\w/g, (c) => c.toUpperCase());
};

const formatConfigValue = (value: AcpConfigOptionValue): string => {
  if (typeof value === 'boolean') return value ? 'On' : 'Off';
  const s = String(value).trim();
  if (!s) return '—';
  const lower = s.toLowerCase();
  if (lower === 'on' || lower === 'true') return 'On';
  if (lower === 'off' || lower === 'false') return 'Off';
  return s;
};

const humanizeModeId = (modeId: string): string => {
  if (modeId === 'default') return 'Default';
  if (modeId === 'plan') return 'Plan';
  if (modeId === 'acceptEdits') return 'Accept edits';
  return humanizeConfigKey(modeId);
};

export type AssistantTurnConfigRow = { label: string; value: string };

/**
 * Full run-config rows for an assistant turn header popover: mode, reasoning,
 * plan/fast toggles, and any other configOptionValues from the triggering
 * user turn — plus model + thought level recorded on modelInfo.
 */
export const buildAssistantTurnConfigRows = (
  modelInfo?: {
    name?: string;
    modelId?: string;
    _meta?: Record<string, unknown> | null;
  } | null,
  inputConfig?: SessionTurnInputConfig | null
): AssistantTurnConfigRow[] => {
  const rows: AssistantTurnConfigRow[] = [];
  const seen = new Set<string>();
  const push = (label: string, value: string | undefined | null) => {
    const v = value?.trim();
    if (!v) return;
    const key = label.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    rows.push({ label, value: v });
  };

  const modelName = modelInfo ? formatAssistantModelBaseName(modelInfo) : '';
  push('Model', modelName || undefined);

  if (inputConfig?.modeId) {
    push('Mode', humanizeModeId(inputConfig.modeId));
  }

  const thoughtMeta = modelInfo?._meta?.[MODEL_THOUGHT_LEVEL_META_KEY];
  if (typeof thoughtMeta === 'string') {
    push('Reasoning', thoughtMeta);
  }

  const cov = inputConfig?.configOptionValues;
  if (cov && typeof cov === 'object') {
    for (const [configId, raw] of Object.entries(cov)) {
      if (raw === undefined || raw === null) continue;
      if (
        isAcpThoughtLevelConfigOption({ id: configId, category: undefined }) ||
        configId === 'effort' ||
        configId === 'thought_level'
      ) {
        push('Reasoning', formatConfigValue(raw as AcpConfigOptionValue));
        continue;
      }
      if (isAcpFastModeConfigId(configId)) {
        push('Fast mode', formatConfigValue(raw as AcpConfigOptionValue));
        continue;
      }
      if (isAcpPlanModeConfigOption({ id: configId, category: configId })) {
        push('Plan mode', formatConfigValue(raw as AcpConfigOptionValue));
        continue;
      }
      // Surface every other config so the popover is complete.
      if (configId === 'model' || configId.endsWith('/model')) continue;
      push(humanizeConfigKey(configId), formatConfigValue(raw as AcpConfigOptionValue));
    }
  }

  // Plan expressed only as permission mode.
  if (inputConfig?.modeId === 'plan') {
    push('Plan mode', 'On');
  }

  return rows;
};

const AgentAvatar = ({
  className,
  modelInfo,
  cliType,
  agentType,
  env,
}: {
  className?: string;
  modelInfo?: { modelId?: string; name?: string; _meta?: Record<string, unknown> | null };
  cliType?: AgentConfigCliType;
  agentType?: string;
  env?: Record<string, string>;
}) => {
  // Prefer the agent's own logo whenever the session is bound to a known ACP.
  // Imported external-ACP sessions carry cliType/agentType but their per-turn
  // modelInfo isn't a reliable provider hint (often absent on replayed turns),
  // so the model-name fallback would silently mislabel e.g. an imported Codex
  // or Gemini session with the default Claude icon.
  if (cliType && agentType) {
    return <AgentIcon cliType={cliType} agentType={agentType} env={env} className={className} />;
  }

  const provider = getModelProvider(modelInfo);

  if (provider === 'openai') {
    return <OpenAIIcon className={className} />;
  }

  return <AnthropicIcon className={className} />;
};

type AgentAvatarSessionMeta = {
  readonly agentConfigId?: SessionMeta['agentConfigId'];
  readonly cliType?: AgentConfigCliType;
  readonly agentType?: string;
  readonly env?: Record<string, string>;
};

const selectAgentAvatarSessionMeta = (meta: SessionMeta | undefined): AgentAvatarSessionMeta => ({
  agentConfigId: meta?.agentConfigId,
  cliType: meta?.cliType,
  agentType: meta?.agentType,
  env: getSessionLaunchConfigLegacyFields(meta)?.env,
});

const agentAvatarSessionMetaEqual = (
  left: AgentAvatarSessionMeta,
  right: AgentAvatarSessionMeta
): boolean =>
  left.agentConfigId === right.agentConfigId &&
  left.cliType === right.cliType &&
  left.agentType === right.agentType &&
  (left.env === right.env || JSON.stringify(left.env) === JSON.stringify(right.env));

/**
 * Memoized item renderer to prevent unnecessary re-renders during scrolling.
 * Virtua recommends memoizing render functions for optimal performance.
 */
const ChatItem = memo(function ChatItem({
  item,
  renderMessageRow,
  noMessagesLabel,
  emptyState,
}: {
  item: ChatStreamItem;
  renderMessageRow: SessionChatStreamViewProps['renderMessageRow'];
  noMessagesLabel: string;
  emptyState?: React.ReactNode;
}) {
  const coordinator = useCoordinatorConversation();
  if (item.type === 'message') {
    const msg = item.message;
    if (msg.role === 'assistant' && !msg.items.length && !(msg.plan && msg.plan.length > 0)) {
      return null;
    }
    return (
      <ConversationColumn
        {...stylex.props(
          conversationSurface.message,
          msg.role === 'user' &&
            (coordinator ? coordinatorBubbleStyles.userMessage : conversationSurface.userMessage),
          msg.role === 'system' &&
            msg.items.some(isOperationSurfaceItem) &&
            (coordinator
              ? coordinatorBubbleStyles.systemStrip
              : conversationSurface.operationSurface)
        )}
      >
        {renderMessageRow({
          message: item.message,
          sessionId: item.sessionId,
        })}
      </ConversationColumn>
    );
  }
  if (emptyState) {
    return <>{emptyState}</>;
  }
  return (
    <div {...stylex.props(activityTypography.body, viewStyles.emptyState)}>{noMessagesLabel}</div>
  );
}, areChatItemsEqual);

function areChatItemsEqual(
  previous: Readonly<{
    item: ChatStreamItem;
    renderMessageRow: SessionChatStreamViewProps['renderMessageRow'];
    noMessagesLabel: string;
    emptyState?: React.ReactNode;
  }>,
  next: Readonly<{
    item: ChatStreamItem;
    renderMessageRow: SessionChatStreamViewProps['renderMessageRow'];
    noMessagesLabel: string;
    emptyState?: React.ReactNode;
  }>
): boolean {
  return (
    previous.item === next.item &&
    previous.renderMessageRow === next.renderMessageRow &&
    previous.noMessagesLabel === next.noMessagesLabel &&
    previous.emptyState === next.emptyState
  );
}

const assistantGroupHasActiveSearch = (
  messageId: string,
  entries: readonly { itemIndex: number }[],
  activeBlockId: string | null | undefined
): boolean => {
  if (!activeBlockId) return false;
  return entries.some((entry) => {
    const prefix = getMessageItemPrefix(messageId, entry.itemIndex);
    return activeBlockId === prefix || activeBlockId.startsWith(`${prefix}:`);
  });
};

const hasAssistantTurnConfigInfo = (message: SessionHistoryParsed): boolean =>
  readSessionTurnTokenUsage(message.tokenUsage) !== undefined ||
  Boolean(message.modelInfo?.name) ||
  Boolean(message.inputConfig?.modeId) ||
  Boolean(message.inputConfig?.configOptionValues) ||
  Boolean(message.modelInfo?._meta);

const shouldRenderAssistantFooter = ({
  message,
  renderEntries,
  fileDiffs,
  assistantActions,
  showDuration,
}: {
  message: SessionHistoryParsed;
  renderEntries: readonly AssistantMessageRenderItem[];
  fileDiffs: readonly AssistantEditedFileEntry[];
  assistantActions?: AssistantMessageAction[];
  showDuration: boolean;
}): boolean => {
  if ((assistantActions?.length ?? 0) > 0) return true;
  // The run config (model, mode, options) is recorded when the turn opens, so
  // its info button is available while the reply is still streaming.
  if (hasAssistantTurnConfigInfo(message)) return true;
  if (message.finished !== true) return false;
  const visibleContentItems = renderEntries.map((entry) => entry.content);
  return (
    getTextContentFromMessageItems(visibleContentItems).trim().length > 0 ||
    fileDiffs.length > 0 ||
    hasAssistantTurnConfigInfo(message) ||
    (typeof message.endedAt === 'number' && Number.isFinite(message.endedAt)) ||
    (showDuration && resolveSessionHistoryDurationMs(message) !== null)
  );
};

type AssistantTurnLayout = ReturnType<typeof buildAssistantTurnRenderLayout> & {
  subagentTasks: ReturnType<typeof collectSubagentTasks>;
};

const EMPTY_SUBAGENT_TASKS: ReturnType<typeof collectSubagentTasks> = [];

// Assistant-turn layout (block grouping + subagent-task collection) is derived
// from the message alone. `buildChatStreamItems`
// hands back a stable parsed-message object for unchanged turns and a fresh one
// whenever the turn changes. Keying the cache by that reference lets only the
// streaming turn recompute; without it, each streamed token re-runs these
// O(items) passes for every turn in the whole conversation.
const assistantTurnLayoutCache = new WeakMap<SessionHistoryParsed, AssistantTurnLayout>();

const getAssistantTurnLayout = (message: SessionHistoryParsed): AssistantTurnLayout => {
  const cached = assistantTurnLayoutCache.get(message);
  if (cached) return cached;
  const layout: AssistantTurnLayout = {
    ...buildAssistantTurnRenderLayout(message.id, message.items, message.finished === true),
    subagentTasks: collectSubagentTasks(message.items),
  };
  assistantTurnLayoutCache.set(message, layout);
  return layout;
};

// Per-turn row cache. `buildChatVirtualRows` runs on every streaming delta, and
// `AssistantChatItem` is memo()'d — but memo only helps if unchanged turns hand
// back the *same* row objects. Keyed by the SessionMessageItem wrapper, which
// `buildChatStreamItems` keeps reference-stable for unchanged turns; the deps
// snapshot covers every other input that shapes this turn's rows. Without this,
// each streamed token re-allocates every row, the shallow prop compare fails
// for the whole mounted window, and long sessions freeze the renderer.
type AssistantTurnRowsCacheEntry = {
  selectionLayout?: SelectionTurnLayout;
  rows: AssistantChatVirtualRow[];
  messageIndex: number;
  isLastAssistantMessage: boolean;
  fileDiffs: readonly AssistantEditedFileEntry[];
  scopedAssistantActions: AssistantMessageAction[] | undefined;
  activeSearchBlockId: string | null | undefined;
  expansionVersion: number;
  copyContextAvailable: boolean;
  nextIsUser: boolean;
};
const assistantTurnRowsCache = new WeakMap<SessionMessageItem, AssistantTurnRowsCacheEntry>();

export type CoordinatorUserReaction = {
  readonly emoji: string;
  readonly source: 'explicit' | 'dispatch';
};

const DEFAULT_COORDINATOR_DISPATCH_REACTION_EMOJI = '🫡';

/**
 * Resolves lightweight emoji reactions shown on user message bubbles in a
 * coordinator conversation. Explicit `lody_coordinator_react` items always win;
 * otherwise a direct dispatch round (`operation_progress`) automatically adds
 * a salute acknowledgement onto the triggering user bubble.
 */
export function buildCoordinatorUserReactionsByTurnId(
  items: readonly ChatStreamItem[]
): ReadonlyMap<string, CoordinatorUserReaction> {
  const reactions = new Map<string, CoordinatorUserReaction>();
  let activeUserTurnId: string | null = null;

  for (const item of items) {
    if (item.type !== 'message') continue;
    const msg = item.message;
    if (msg.role === 'user') {
      const userText = getTextContentFromMessageItems(msg.items);
      const isSyntheticWake =
        Boolean(parseCoordinatorTriggerWakePrompt(userText)) ||
        Boolean(parseCoordinatorWatchdogWakePrompt(userText));
      activeUserTurnId = isSyntheticWake ? null : msg.id;
      continue;
    }
    if (msg.role === 'assistant') {
      for (const entry of msg.items) {
        if (entry.type !== 'coordinator_reaction') continue;
        const emoji = entry.emoji.trim();
        if (!emoji) continue;
        const targetTurnId =
          entry.targetTurnId?.trim() ||
          resolveAssistantCausalTurnId(msg.id, msg.userTurnId) ||
          activeUserTurnId;
        if (!targetTurnId) continue;
        reactions.set(targetTurnId, { emoji, source: 'explicit' });
      }
      continue;
    }
    if (msg.role === 'system') {
      let hasWakeReceipt = false;
      let hasDispatchProgress = false;
      for (const entry of msg.items) {
        if (entry.type === 'operation_completion' || entry.type === 'operation_completion_batch') {
          hasWakeReceipt = true;
        } else if (entry.type === 'operation_progress' && entry.items.length > 0) {
          hasDispatchProgress = true;
        }
      }
      if (hasWakeReceipt) {
        activeUserTurnId = null;
      } else if (hasDispatchProgress && activeUserTurnId && !reactions.has(activeUserTurnId)) {
        reactions.set(activeUserTurnId, {
          emoji: DEFAULT_COORDINATOR_DISPATCH_REACTION_EMOJI,
          source: 'dispatch',
        });
      }
    }
  }

  return reactions;
}

const isHiddenCoordinatorSystemMessage = (message: SessionHistoryParsed): boolean => {
  let sawHiddenOperationItem = false;
  for (const entry of message.items) {
    if (entry.type === 'operation_completion' || entry.type === 'operation_completion_batch') {
      sawHiddenOperationItem = true;
      continue;
    }
    if (shouldRenderSystemRowItem(entry) && hasVisibleOperationContent(entry)) {
      return false;
    }
  }
  return sawHiddenOperationItem;
};

// Exported for tests only (chat-virtual-rows-identity.test.ts).
function getReadCoordinatorBubbleKeyForRow(
  row: ChatVirtualRow | undefined,
  readKeys: ReadonlySet<string>
): string | null {
  if (!row || row.type !== 'assistant') return null;
  if (row.content.kind !== 'coordinator_bubble' && row.content.kind !== 'coordinator_card') {
    return null;
  }
  const key = formatCoordinatorBubbleKey(row.item.message.id, row.content.entry.id);
  return readKeys.has(key) ? key : null;
}

function resolveCoordinatorBubbleRunStart(
  row: ChatVirtualRow,
  prevEmittedRow: ChatVirtualRow | undefined,
  readKeys: ReadonlySet<string>
): ChatVirtualRow {
  if (row.type !== 'assistant' || row.content.kind !== 'coordinator_bubble') {
    return row;
  }
  const isRead = row.content.isRead === true;
  let prevMatchesRun = false;
  if (
    prevEmittedRow?.type === 'assistant' &&
    prevEmittedRow.item.message.id === row.item.message.id
  ) {
    if (prevEmittedRow.content.kind === 'coordinator_bubble') {
      prevMatchesRun = (prevEmittedRow.content.isRead === true) === isRead;
    } else if (prevEmittedRow.content.kind === 'coordinator_card') {
      prevMatchesRun =
        readKeys.has(
          formatCoordinatorBubbleKey(
            prevEmittedRow.item.message.id,
            prevEmittedRow.content.entry.id
          )
        ) === isRead;
    }
  }
  const nextIsRunStart = !prevMatchesRun;
  if (row.content.isRunStart === nextIsRunStart) {
    return row;
  }
  return {
    ...row,
    content: {
      ...row.content,
      isRunStart: nextIsRunStart,
    },
  };
}

function foldReadCoordinatorRows(
  rows: readonly ChatVirtualRow[],
  readKeys: ReadonlySet<string>,
  expandedKeys: ReadonlySet<string> | undefined,
  activeSearchBlockId: string | null | undefined
): ChatVirtualRow[] {
  const out: ChatVirtualRow[] = [];
  let index = 0;

  while (index < rows.length) {
    const row = rows[index]!;
    if (!getReadCoordinatorBubbleKeyForRow(row, readKeys)) {
      out.push(resolveCoordinatorBubbleRunStart(row, out[out.length - 1], readKeys));
      index += 1;
      continue;
    }

    const runRows: AssistantChatVirtualRow[] = [];
    const bubbleKeys: string[] = [];
    const seenBubbleKeys = new Set<string>();
    while (index < rows.length) {
      const candidate = rows[index]!;
      const bubbleKey = getReadCoordinatorBubbleKeyForRow(candidate, readKeys);
      if (!bubbleKey || candidate.type !== 'assistant') break;
      runRows.push(candidate);
      if (candidate.content.kind === 'coordinator_bubble' && !seenBubbleKeys.has(bubbleKey)) {
        seenBubbleKeys.add(bubbleKey);
        bubbleKeys.push(bubbleKey);
      }
      index += 1;
    }

    if (bubbleKeys.length === 0) {
      for (const runRow of runRows) {
        out.push(runRow);
      }
      continue;
    }

    const firstRow = runRows[0]!;
    const lastRow = runRows[runRows.length - 1]!;
    const groupKey = bubbleKeys[0]!;
    const matchesActiveSearch = Boolean(
      activeSearchBlockId &&
      runRows.some(
        (runRow) =>
          runRow.content.kind === 'coordinator_bubble' &&
          getCoordinatorMessageSearchBlockId(runRow.item.message.id, runRow.content.itemIndex) ===
            activeSearchBlockId
      )
    );
    const expanded =
      matchesActiveSearch || isCoordinatorReadGroupExpanded(bubbleKeys, expandedKeys);

    out.push({
      type: 'assistant',
      key: `coordinator-read-group:${groupKey}`,
      messageIndex: firstRow.messageIndex,
      item: firstRow.item,
      content: {
        kind: 'coordinator_read_group_header',
        groupKey,
        bubbleKeys,
        count: bubbleKeys.length,
        expanded,
      },
      isFirstRowForMessage: firstRow.isFirstRowForMessage,
      isLastRowForMessage: !expanded && lastRow.isLastRowForMessage,
      endsRound: !expanded && lastRow.endsRound,
    });

    if (expanded) {
      for (const runRow of runRows) {
        if (runRow.content.kind === 'coordinator_bubble') {
          const readRow: AssistantChatVirtualRow = {
            ...runRow,
            content: {
              ...runRow.content,
              isRead: true,
            },
          };
          out.push(resolveCoordinatorBubbleRunStart(readRow, out[out.length - 1], readKeys));
        } else {
          out.push(runRow);
        }
      }
    }
  }

  return out;
}

export const buildChatVirtualRows = ({
  items,
  lastAssistantMessageId,
  messageFileDiffEntriesByTurn,
  assistantActions,
  assistantActionsMessageId,
  activeSearchBlockId,
  expansionVersion,
  copyContextAvailable = false,
  groupCreatedSessions = true,
  coordinatorBubbles = false,
  readCoordinatorBubbleKeys,
  expandedReadCoordinatorBubbleKeys,
  selectionLayouts,
}: {
  selectionLayouts?: ReadonlyMap<string, SelectionTurnLayout>;
  items: ChatStreamItem[];
  lastAssistantMessageId: string | null;
  messageFileDiffEntriesByTurn?: MessageFileDiffEntriesByTurn;
  assistantActions?: AssistantMessageAction[];
  assistantActionsMessageId?: string | null;
  activeSearchBlockId?: string | null;
  expansionVersion: number;
  copyContextAvailable?: boolean;
  groupCreatedSessions?: boolean;
  /** Coordinator conversation: one reply bubble per coordinator_message, without work or duration. */
  coordinatorBubbles?: boolean;
  readCoordinatorBubbleKeys?: ReadonlySet<string>;
  expandedReadCoordinatorBubbleKeys?: ReadonlySet<string>;
}): ChatVirtualRow[] => {
  const rows: ChatVirtualRow[] = [];

  for (let position = 0; position < items.length; position += 1) {
    const item = items[position];
    // Empty presentation must not seed Virtua's size cache for the first row.
    if (!item || item.type === 'empty') continue;
    if (item.type === 'placeholder') {
      // No per-row cache: `TurnPlaceholderRow` is memoized on `item.row`, which
      // `buildChatStreamItems` already keeps stable, so the row object is never
      // compared by identity (unlike an assistant row, which is passed whole).
      rows.push({ type: 'placeholder', key: item.row.id, messageIndex: item.turnIndex, item });
      continue;
    }
    // Rows speak in absolute turn indexes so outline anchors and scroll
    // targets are independent of which turns happen to be hydrated.
    const messageIndex = item.turnIndex;
    if (
      item.message.role === 'user' &&
      coordinatorBubbles &&
      parseCoordinatorWatchdogWakePrompt(getTextContentFromMessageItems(item.message.items))
    )
      continue;
    if (
      item.message.role === 'system' &&
      ((item.message.items.length > 0 && !item.message.items.some(hasVisibleOperationContent)) ||
        (coordinatorBubbles && isHiddenCoordinatorSystemMessage(item.message)))
    )
      continue;
    if (item.message.role !== 'assistant') {
      const groupedItems = [item];
      const readProgressGroup = coordinatorBubbles
        ? getCoordinatorOperationProgressGroup
        : getOperationProgressGroup;
      const progressGroup = groupCreatedSessions ? readProgressGroup(item.message) : null;
      if (progressGroup) {
        while (position + 1 < items.length) {
          const next = items[position + 1];
          if (
            next?.type !== 'message' ||
            next.sessionId !== item.sessionId ||
            readProgressGroup(next.message)?.kind !== progressGroup.kind
          )
            break;
          groupedItems.push(next);
          position += 1;
        }
      }
      rows.push({
        type: 'standard',
        key: item.message.id,
        messageIndex,
        groupedItems: groupedItems.length > 1 ? groupedItems : undefined,
        item:
          groupedItems.length === 1
            ? item
            : {
                ...item,
                message: {
                  ...item.message,
                  items: groupedItems.flatMap((entry) => entry.message.items),
                },
              },
      });
      continue;
    }

    const message = item.message;
    const nextItem = items[position + 1];
    const nextIsUser =
      nextItem?.type === 'message'
        ? nextItem.message.role === 'user'
        : nextItem?.type === 'placeholder' && nextItem.row.role === 'user';
    const fileDiffs =
      messageFileDiffEntriesByTurn === undefined
        ? (message.fileDiff ?? EMPTY_EDITED_FILE_ENTRIES)
        : (messageFileDiffEntriesByTurn[message.id] ?? EMPTY_EDITED_FILE_ENTRIES);
    const isLastAssistantMessage = message.id === lastAssistantMessageId;
    const scopedAssistantActions = resolveAssistantMessageActions(
      message.id,
      assistantActionsMessageId,
      assistantActions
    );
    const selectionLayout = selectionLayouts?.get(message.id);
    const selectionSearchBlockId = selectionLayout
      ? selectionLayout.activeSearchBlockId
      : activeSearchBlockId;
    if (coordinatorBubbles) {
      const coordinatorEntries: Array<{
        key: string;
        itemIndex: number;
        content: Extract<
          AssistantVirtualContent,
          { kind: 'coordinator_bubble' | 'coordinator_card' | 'coordinator_notice' }
        >;
      }> = [];
      let hasRunStart = false;
      message.items.forEach((entry, itemIndex) => {
        if (entry.type === 'coordinator_message') {
          const hasBubbleBody =
            entry.body.trim().length > 0 ||
            (entry.images?.length ?? 0) > 0 ||
            (entry.files?.length ?? 0) > 0;
          const hasCardPayload = Boolean(entry.card) || (entry.actions?.length ?? 0) > 0;
          if (hasBubbleBody) {
            coordinatorEntries.push({
              key: `assistant:${message.id}:bubble:${entry.id}`,
              itemIndex,
              content: { kind: 'coordinator_bubble', entry, itemIndex, isRunStart: !hasRunStart },
            });
            hasRunStart = true;
          }
          if (hasCardPayload) {
            coordinatorEntries.push({
              key: `assistant:${message.id}:card:${entry.id}`,
              itemIndex,
              content: { kind: 'coordinator_card', entry, itemIndex },
            });
          }
        } else if (entry.type === 'system_notice') {
          coordinatorEntries.push({
            key: `assistant:${message.id}:notice:${itemIndex}`,
            itemIndex,
            content: { kind: 'coordinator_notice', notice: entry, itemIndex },
          });
        }
      });
      coordinatorEntries.forEach((entry, index) => {
        const isLast = index === coordinatorEntries.length - 1;
        rows.push({
          type: 'assistant',
          key: entry.key,
          messageIndex,
          item,
          itemIndex: entry.itemIndex,
          content: entry.content,
          isFirstRowForMessage: index === 0,
          isLastRowForMessage: isLast,
          endsRound: isLast && nextIsUser,
        });
      });
      continue;
    }
    const cachedRows = assistantTurnRowsCache.get(item);
    if (
      cachedRows &&
      cachedRows.selectionLayout === selectionLayout &&
      cachedRows.messageIndex === messageIndex &&
      cachedRows.isLastAssistantMessage === isLastAssistantMessage &&
      cachedRows.fileDiffs === fileDiffs &&
      cachedRows.scopedAssistantActions === scopedAssistantActions &&
      cachedRows.activeSearchBlockId === activeSearchBlockId &&
      cachedRows.copyContextAvailable === copyContextAvailable &&
      cachedRows.nextIsUser === nextIsUser &&
      cachedRows.expansionVersion === expansionVersion
    ) {
      rows.push(...cachedRows.rows);
      continue;
    }

    const { blocks, segments, entries, subagentTasks } = getAssistantTurnLayout(message);
    const cachedState = selectionLayout?.expandState ?? getExpandState(message.id);
    const cachedExpansion = cachedState.expandedGroups;
    // Collapse into a "Worked for …" summary ONLY when the turn both finished and
    // produced a genuine final answer to show. `hasVisibleFinalContent` = there is at
    // least one block NOT folded into the worked group (the visible answer/result tail).
    // Why: activity groups are unconditionally added to `workBlockKeys`
    // (see assistant-turn-render-blocks.ts), so an interrupted/cancelled turn that ends
    // mid-tool with no final text would otherwise fold EVERYTHING and render an empty
    // "Worked for …" row with nothing beneath it. Requiring a visible tail keeps such
    // turns fully expanded. `message.finished` alone is not enough: it is set on every
    // teardown/cancel path too, not just on a completed answer. Do not relax this back to
    // `finished && workBlockKeys.size > 0` — see AGENTS.md "Worked for …" invariants.
    //
    // Evaluated PER SEGMENT: a plan-approval turn has two regions and each needs
    // its own verdict, or the implementation would fold into the plan's row.
    const isTurnFinished = selectionLayout?.finished ?? message.finished === true;
    // Subagent tasks are message-scoped, so they ride the LAST segment.
    const lastSegmentIndex = segments.length - 1;
    const assistantRows: AssistantChatVirtualRow[] = [];

    if ((message.plan?.length ?? 0) > 0) {
      assistantRows.push({
        type: 'assistant',
        key: `assistant:${message.id}:plan`,
        messageIndex,
        item,
        content: { kind: 'plan' },
        isLastRowForMessage: false,
      });
    }

    const appendBlockRows = (
      target: AssistantChatVirtualRow[],
      block: AssistantTurnRenderBlock,
      blockIndex: number,
      isWorkedDetail: boolean,
      segmentKey: string
    ) => {
      if (block.kind === 'content') {
        target.push({
          type: 'assistant',
          key: `assistant:${message.id}:${block.key}`,
          messageIndex,
          itemIndex: block.entry.itemIndex,
          item,
          content: { kind: 'content', block },
          isWorkedDetail,
          isLastRowForMessage: false,
        });
        return;
      }

      const isSearchExpanded = assistantGroupHasActiveSearch(
        message.id,
        block.entries,
        selectionSearchBlockId
      );
      const expanded = isSearchExpanded || (cachedExpansion[block.key] ?? false);
      const isActive =
        isLastAssistantMessage && message.finished !== true && blockIndex === blocks.length - 1;
      const lastEntry = block.entries[block.entries.length - 1];
      const isThinking = Boolean(
        isActive &&
        lastEntry &&
        (lastEntry.content.type === 'thought' || lastEntry.content.kind === 'think')
      );

      const visibleEntries = block.entries.filter(
        (entry) => entry.content.type === 'thought' || entry.content.kind !== 'think'
      );
      if (visibleEntries.length === 0) return;

      target.push({
        type: 'assistant',
        key: `assistant:${message.id}:${block.key}:header`,
        messageIndex,
        item,
        content: { kind: 'activity_group_header', block, segmentKey, expanded, isThinking },
        isWorkedDetail,
        isLastRowForMessage: false,
      });
      if (expanded) {
        for (const entry of visibleEntries) {
          const entrySuffix =
            entry.content.type === 'tool_call' ? entry.content.toolCallId : 'thought';
          target.push({
            type: 'assistant',
            key: `assistant:${message.id}:${block.key}:item:${entry.itemIndex}:${entrySuffix}`,
            messageIndex,
            itemIndex: entry.itemIndex,
            item,
            content: {
              kind: 'activity_detail',
              entry,
              groupKey: block.key,
              showThoughtLabel: false,
              isThinking: isThinking && entry === lastEntry,
            },
            isWorkedDetail,
            isLastRowForMessage: false,
          });
        }
      }
    };

    const appendSubagentTasksRow = (target: AssistantChatVirtualRow[], isWorkedDetail: boolean) => {
      target.push({
        type: 'assistant',
        key: `assistant:${message.id}:subagent-tasks`,
        messageIndex,
        item,
        content: { kind: 'subagent_tasks' },
        isWorkedDetail,
        isLastRowForMessage: false,
      });
    };

    let anySegmentUsesWorkedGroup = false;
    for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
      const segment = segments[segmentIndex];
      if (!segment) continue;
      const [segmentStart, segmentEnd] = segment.blockRange;
      const isLastSegment = segmentIndex === lastSegmentIndex;
      const segmentSubagentTasks = isLastSegment ? subagentTasks : EMPTY_SUBAGENT_TASKS;
      const hasRunningSubagentTasks = segmentSubagentTasks.some(isSubagentTaskRunning);

      let hasVisibleFinalContent = false;
      for (let blockIndex = segmentStart; blockIndex < segmentEnd; blockIndex += 1) {
        const block = blocks[blockIndex];
        if (block && !segment.workBlockKeys.has(block.key)) {
          hasVisibleFinalContent = true;
          break;
        }
      }
      const shouldUseWorkedGroup =
        (segment.workBlockKeys.size > 0 || (isTurnFinished && segmentSubagentTasks.length > 0)) &&
        (!isTurnFinished || hasVisibleFinalContent);

      const workedSearchEntries: { itemIndex: number }[] = [];
      for (let blockIndex = segmentStart; blockIndex < segmentEnd; blockIndex += 1) {
        const block = blocks[blockIndex];
        if (!block || !segment.workBlockKeys.has(block.key)) continue;
        if (block.kind === 'content') {
          workedSearchEntries.push(block.entry);
        } else {
          workedSearchEntries.push(...block.entries);
        }
      }
      if (isLastSegment) {
        for (let itemIndex = 0; itemIndex < message.items.length; itemIndex += 1) {
          if (message.items[itemIndex]?.type === 'subagent_task') {
            workedSearchEntries.push({ itemIndex });
          }
        }
      }
      const isWorkedSearchExpanded = assistantGroupHasActiveSearch(
        message.id,
        workedSearchEntries,
        selectionSearchBlockId
      );
      const isWorkedGroupExpanded =
        shouldUseWorkedGroup &&
        (isWorkedSearchExpanded ||
          (cachedState.expandedWorkedGroups[segment.key] ?? !isTurnFinished));
      anySegmentUsesWorkedGroup ||= shouldUseWorkedGroup && isTurnFinished;

      if (!shouldUseWorkedGroup) {
        for (let blockIndex = segmentStart; blockIndex < segmentEnd; blockIndex += 1) {
          const block = blocks[blockIndex];
          if (block) appendBlockRows(assistantRows, block, blockIndex, false, segment.key);
        }
        if (segmentSubagentTasks.length > 0) {
          appendSubagentTasksRow(assistantRows, false);
        }
        continue;
      }

      // A collapsed group renders no detail rows. Expanded details stay where
      // they happened, including around visible text between work steps.
      const insertWorkedGroup = () => {
        assistantRows.push({
          type: 'assistant',
          key: `assistant:${message.id}:${segment.key}:worked-header`,
          messageIndex,
          item,
          content: {
            kind: 'worked_group_header',
            segmentKey: segment.key,
            expanded: isWorkedGroupExpanded,
            isLive: !isTurnFinished,
            // The turn's duration covers ALL its segments, so only the last one
            // may claim it; earlier regions fall back to "Finished working".
            durationMs: isLastSegment ? resolveSessionHistoryDurationMs(message) : null,
          },
          isLastRowForMessage: false,
        });
      };

      const insertionBlockIndex =
        segment.firstWorkBlockIndex === -1 ? segmentStart : segment.firstWorkBlockIndex;
      let didInsertWorkedGroup = false;
      for (let blockIndex = segmentStart; blockIndex < segmentEnd; blockIndex += 1) {
        const block = blocks[blockIndex];
        if (!block) continue;
        if (!didInsertWorkedGroup && blockIndex === insertionBlockIndex) {
          insertWorkedGroup();
          didInsertWorkedGroup = true;
        }
        if (segment.workBlockKeys.has(block.key)) {
          if (isWorkedGroupExpanded)
            appendBlockRows(assistantRows, block, blockIndex, true, segment.key);
          continue;
        }
        appendBlockRows(assistantRows, block, blockIndex, false, segment.key);
      }
      if (!didInsertWorkedGroup) {
        insertWorkedGroup();
      }
      if (
        isTurnFinished &&
        isWorkedGroupExpanded &&
        segmentSubagentTasks.length > 0 &&
        !hasRunningSubagentTasks
      ) {
        appendSubagentTasksRow(assistantRows, true);
      }
      if ((!isTurnFinished && segmentSubagentTasks.length > 0) || hasRunningSubagentTasks) {
        appendSubagentTasksRow(assistantRows, false);
      }
    }

    const showDurationInFooter = !anySegmentUsesWorkedGroup;
    if (
      copyContextAvailable ||
      shouldRenderAssistantFooter({
        message,
        renderEntries: entries,
        fileDiffs,
        assistantActions: scopedAssistantActions,
        showDuration: showDurationInFooter,
      })
    ) {
      assistantRows.push({
        type: 'assistant',
        key: `assistant:${message.id}:footer`,
        messageIndex,
        item,
        content: {
          kind: 'footer',
          showDuration: showDurationInFooter,
          isLive: isLastAssistantMessage && message.finished !== true,
        },
        isLastRowForMessage: false,
      });
    }

    const lastRow = assistantRows[assistantRows.length - 1];
    if (assistantRows[0]) assistantRows[0].isFirstRowForMessage = true;
    if (lastRow) {
      lastRow.isLastRowForMessage = true;
      lastRow.endsRound = nextIsUser;
    }
    assistantTurnRowsCache.set(item, {
      selectionLayout,
      rows: assistantRows,
      messageIndex,
      isLastAssistantMessage,
      fileDiffs,
      scopedAssistantActions,
      activeSearchBlockId,
      expansionVersion,
      copyContextAvailable,
      nextIsUser,
    });
    rows.push(...assistantRows);
  }

  if (coordinatorBubbles && readCoordinatorBubbleKeys && readCoordinatorBubbleKeys.size > 0) {
    return foldReadCoordinatorRows(
      rows,
      readCoordinatorBubbleKeys,
      expandedReadCoordinatorBubbleKeys,
      activeSearchBlockId
    );
  }

  return rows;
};

/** Heights the scroll engine assumes for a row it has not measured yet. */
const ENGINE_ROW_ESTIMATE_PX = {
  standard: 88,
  content: 72,
  compact: 36,
  footer: 40,
  plan: 120,
  subagentTasks: 64,
  leading: 48,
  activity: 36,
  // Pending messages: usually none, so the row is usually empty.
  trailing: 0,
} as const;

const toolCallIdOf = (content: unknown): string | null =>
  content &&
  typeof content === 'object' &&
  (content as { type?: unknown }).type === 'tool_call' &&
  typeof (content as { toolCallId?: unknown }).toolCallId === 'string'
    ? (content as { toolCallId: string }).toolCallId
    : null;

/**
 * What the conversation scroll engine knows about a row: its turn, the item
 * it renders (for reading anchors that survive row-key changes) and a size to
 * assume before measuring it.
 */
const engineRowOf = (row: ChatVirtualRow): EngineRow => {
  const base = {
    key: row.key,
    turnIndex: row.messageIndex,
    itemIndex: null,
    itemIdentity: null,
    firstItemIndex: null,
    placeholder: false,
    fixed: null,
  };
  if (row.type === 'local-user') {
    return { ...base, turnId: row.key, estimate: ENGINE_ROW_ESTIMATE_PX.standard };
  }
  if (row.type === 'placeholder') {
    return {
      ...base,
      turnId: row.item.row.id,
      placeholder: true,
      // The placeholder's block plus its column's vertical padding.
      estimate: estimatePlaceholderHeight(row.item.row) + 20,
    };
  }
  if (row.type === 'standard') {
    return {
      ...base,
      turnId: row.item.type === 'message' ? row.item.message.id : null,
      groupTurnIds: row.groupedItems?.slice(1).map((entry) => entry.message.id),
      estimate: ENGINE_ROW_ESTIMATE_PX.standard,
    };
  }
  const turnId = row.item.message.id;
  const content = row.content;
  switch (content.kind) {
    case 'content':
      return {
        ...base,
        turnId,
        itemIndex: row.itemIndex ?? null,
        itemIdentity: toolCallIdOf(content.block.entry.content),
        firstItemIndex: row.itemIndex ?? null,
        estimate: ENGINE_ROW_ESTIMATE_PX.content,
      };
    case 'activity_detail':
      return {
        ...base,
        turnId,
        itemIndex: row.itemIndex ?? null,
        itemIdentity: toolCallIdOf(content.entry.content),
        firstItemIndex: row.itemIndex ?? null,
        estimate: ENGINE_ROW_ESTIMATE_PX.compact,
      };
    case 'activity_group_header':
      return {
        ...base,
        turnId,
        firstItemIndex: content.block.entries[0]?.itemIndex ?? null,
        estimate: ENGINE_ROW_ESTIMATE_PX.compact,
      };
    case 'worked_group_header':
      return { ...base, turnId, estimate: ENGINE_ROW_ESTIMATE_PX.compact };
    case 'coordinator_bubble':
      return {
        ...base,
        turnId,
        itemIndex: content.itemIndex,
        itemIdentity: content.entry.id,
        firstItemIndex: content.itemIndex,
        estimate: ENGINE_ROW_ESTIMATE_PX.content,
      };
    case 'coordinator_read_group_header':
      return {
        ...base,
        turnId,
        estimate: ENGINE_ROW_ESTIMATE_PX.compact,
      };
    case 'coordinator_notice':
      return {
        ...base,
        turnId,
        itemIndex: content.itemIndex,
        firstItemIndex: content.itemIndex,
        estimate: ENGINE_ROW_ESTIMATE_PX.compact,
      };
    case 'plan':
      return { ...base, turnId, estimate: ENGINE_ROW_ESTIMATE_PX.plan };
    case 'subagent_tasks':
      return { ...base, turnId, estimate: ENGINE_ROW_ESTIMATE_PX.subagentTasks };
    case 'footer':
      return { ...base, turnId, estimate: ENGINE_ROW_ESTIMATE_PX.footer };
  }
  return { ...base, turnId, estimate: ENGINE_ROW_ESTIMATE_PX.content };
};

const LEADING_ENGINE_ROW: EngineRow = {
  key: LEADING_ROW_KEY,
  turnId: null,
  turnIndex: -1,
  itemIndex: null,
  itemIdentity: null,
  firstItemIndex: null,
  placeholder: false,
  fixed: 'leading',
  estimate: ENGINE_ROW_ESTIMATE_PX.leading,
};

const AGENT_ACTIVITY_ENGINE_ROW: EngineRow = {
  key: AGENT_ACTIVITY_ROW_KEY,
  turnId: null,
  turnIndex: -1,
  itemIndex: null,
  itemIdentity: null,
  firstItemIndex: null,
  placeholder: false,
  fixed: 'agent-activity',
  estimate: ENGINE_ROW_ESTIMATE_PX.activity,
};

const TRAILING_ENGINE_ROW: EngineRow = {
  key: TRAILING_ROW_KEY,
  turnId: null,
  turnIndex: -1,
  itemIndex: null,
  itemIdentity: null,
  firstItemIndex: null,
  placeholder: false,
  fixed: 'trailing',
  estimate: ENGINE_ROW_ESTIMATE_PX.trailing,
};

/**
 * The conversation viewport's own style, shared by both scroller
 * implementations. Browser scroll anchoring is off for the whole scroller, not
 * only the rows container: the reply-room spacer and the selection overlay
 * are its children too, and a browser anchoring on them would be a third
 * writer of `scrollTop`.
 */
const CONVERSATION_VIEWPORT_STYLE = {
  display: 'block',
  overflowY: 'auto',
  overflowAnchor: 'none',
  contain: 'strict',
  width: '100%',
  height: '100%',
  paddingTop: 'calc(var(--conversation-top-inset, 0px) + 1.5rem)',
} as const;

const INITIAL_SCROLLER_STATE: ConversationScrollerState = {
  scrollElement: null,
  revealed: false,
  isSticky: true,
};

const scrollToLatestStyles = stylex.create({
  icon: { width: space[4], height: space[4] },
  workingSpinner: {
    display: {
      default: 'inline-flex',
      [stylex.when.ancestor(':where([data-scroll-to-latest]):hover')]: 'none',
      [stylex.when.ancestor(':where([data-scroll-to-latest]):focus-visible')]: 'none',
    },
  },
  workingArrow: {
    display: {
      default: 'none',
      [stylex.when.ancestor(':where([data-scroll-to-latest]):hover')]: 'block',
      [stylex.when.ancestor(':where([data-scroll-to-latest]):focus-visible')]: 'block',
    },
  },
});

/**
 * The conversation: a virtualized list of keyed rows, rendered and scrolled by
 * the conversation scroll engine (`lib/conversation-scroll`,
 * `conversation-list/engine-conversation-scroller.tsx`). The engine follows
 * the end, restores the reading position by row and holds a sent message at
 * the top; this view talks to it only through `ConversationListHandle`.
 */
export const SessionChatStreamView = forwardRef<
  SessionChatStreamHandle,
  SessionChatStreamViewProps
>(
  (
    {
      items,
      sessionId,
      conversationView,
      initialWindowReady = true,
      isVisible = true,
      unreadEntry = null,
      className,
      xstyle,
      leadingContent,
      localUserMessages,
      trailingContent,
      emptyState,
      onAtBottomChange,
      showScrollToLatest = true,
      sendMessage,
      renderMessageRow,
      onFileDiffClick,
      onFilePathClick,
      onOpenHtmlFile,
      onOpenFileAttachment,
      onAnnotateImage,
      lastAssistantMessageId = null,
      lastCompletedAssistantMessageId = null,
      messageFileDiffEntriesByTurn,
      assistantActions,
      assistantActionsMessageId = null,
      onForkLastAssistant,
      onCopyContext,
      forkWorktreeAvailability = 'hidden',
      onForkWorktreeMenuOpen,
      forkingAssistantMessageId,
      agentActivityLabel = null,
      agentActivityTone = 'primary',
      // Waiting on the user (warning tone) is not work in progress.
      agentActivityShimmer = agentActivityTone !== 'warning',
      liveTurnActivity = null,
      historyLive = NOT_LIVE,
      presenceLastOutputAt = null,
      conversationFontSize = DEFAULT_CONVERSATION_FONT_SIZE,
      suppressStickyAutoScrollRef,
      outlineOverlayRoot,
      onVisibleTurnRangeChange,
      onRetainedTurnIdsChange,
      onOutlinePreviewRound,
    },
    ref
  ) => {
    const coordinatorSessionAtom = useMemo(
      () =>
        selectAtom(sessionMetaAtomFamily(getSessionRoomId(sessionId)), (meta) =>
          isCoordinatorSession(meta)
        ),
      [sessionId]
    );
    const isMetaCoordinator = useAtomValue(coordinatorSessionAtom);
    const listRef = useRef<ConversationListHandle>(null);
    const messageSelection = useContext(MessageSelectionContext);
    const nativeTextSelectionActiveRef = useRef(false);
    const selectionLayoutsRef = useRef(new Map<string, SelectionTurnLayout>());
    const [, setSelectionVersion] = useState(0);
    const scrollRootRef = useRef<HTMLDivElement>(null);
    const { t } = useTranslation();
    const { resolvedTheme } = useTheme();
    const search = useSessionSearch();
    const activeSearchBlockId = search?.activeBlockId ?? null;
    const shouldShowAgentActivity = Boolean(agentActivityLabel);
    const liveAgentActivityMessage = useMemo(
      () =>
        items.find(
          (item): item is SessionMessageItem =>
            item.type === 'message' &&
            item.message.id === lastAssistantMessageId &&
            item.message.role === 'assistant' &&
            item.message.finished !== true
        )?.message ?? null,
      [items, lastAssistantMessageId]
    );
    // Keyed on the window's fields: callers rebuild its object every render.
    const { sync: liveSync, since: liveSince } = historyLive;
    const liveTurnContextValue = useMemo<LiveTurnContextValue>(
      () => ({
        clock: conversationView ?? null,
        activity: liveTurnActivity,
        live: { sync: liveSync, since: liveSince },
        presenceLastOutputAt,
      }),
      [conversationView, liveSince, liveSync, liveTurnActivity, presenceLastOutputAt]
    );
    const [assistantExpansionVersion, setAssistantExpansionVersion] = useState(0);
    const [hoveredAssistantMessageId, setHoveredAssistantMessageId] = useState<string | null>(null);
    const [activeQuoteJump, setActiveQuoteJump] = useState<
      (QuoteSourceMatch & { jumpId: number; snapshot: string }) | null
    >(null);
    const quoteJumpCounterRef = useRef(0);
    const quoteNavRequestRef = useRef(0);
    const quoteMountedRef = useRef(true);
    const quoteHighlightCleanupRef = useRef<(() => void) | null>(null);
    const quoteHydrationLeaseRef = useRef<{ release: () => void } | null>(null);
    const itemsRef = useRef(items);
    itemsRef.current = items;
    const sessionIdRef = useRef(sessionId);
    sessionIdRef.current = sessionId;
    const conversationViewRef = useRef(conversationView);
    conversationViewRef.current = conversationView;
    /**
     * Every reason this component has to stop follow-output: native text
     * selection and message selection. A jump needs none: it sets the engine's
     * reading intent, which already releases follow.
     */
    const autoScrollSuppressedRef = useMemo(
      () => ({
        get current() {
          return (
            nativeTextSelectionActiveRef.current ||
            messageSelection !== null ||
            Boolean(suppressStickyAutoScrollRef?.current)
          );
        },
      }),
      [suppressStickyAutoScrollRef, messageSelection]
    );
    const handleAssistantGroupExpandedChange = useCallback(
      (messageId: string, groupKey: string, expanded: boolean, segmentKey: string) => {
        const cached = getExpandState(messageId);
        const keepWorkedGroupOpen =
          expanded && cached.expandedWorkedGroups[segmentKey] === undefined;
        setExpandState(messageId, {
          ...cached,
          expandedGroups: {
            ...cached.expandedGroups,
            [groupKey]: expanded,
          },
          ...(keepWorkedGroupOpen
            ? {
                expandedWorkedGroups: {
                  ...cached.expandedWorkedGroups,
                  [segmentKey]: true,
                },
              }
            : {}),
        });
        // The disclosure marker lets the scroll engine hold the clicked header
        // before these rows change, including when the reader was following.
        setAssistantExpansionVersion((version) => version + 1);
      },
      []
    );
    const handleAssistantWorkedGroupExpandedChange = useCallback(
      (messageId: string, segmentKey: string, expanded: boolean) => {
        const cached = getExpandState(messageId);
        setExpandState(messageId, {
          ...cached,
          expandedWorkedGroups: {
            ...cached.expandedWorkedGroups,
            [segmentKey]: expanded,
          },
        });
        setAssistantExpansionVersion((version) => version + 1);
      },
      []
    );
    const handleAssistantTurnHoverChange = useCallback((messageId: string, hovered: boolean) => {
      setHoveredAssistantMessageId((current) => {
        if (hovered) return messageId;
        return current === messageId ? null : current;
      });
    }, []);

    const copyContextAvailable = onCopyContext !== undefined;
    const selectionLayouts = selectionLayoutsRef.current;
    const coordinatorContext = useCoordinatorConversation();
    const coordinatorBubbles = isMetaCoordinator || coordinatorContext !== null;
    const hasChildAttentionCards = useMemo(() => {
      if (!coordinatorContext || coordinatorContext.activeThreadRootId) return false;
      if ((coordinatorContext.previewChildAttention?.length ?? 0) > 0) return true;
      for (const row of coordinatorContext.tasks.values()) {
        if (row.bucket === 'needsYou') return true;
      }
      return false;
    }, [coordinatorContext]);
    const effectiveTrailingContent = useMemo(
      () =>
        hasChildAttentionCards ? (
          <>
            {trailingContent}
            <CoordinatorChildAttentionCards />
          </>
        ) : (
          trailingContent
        ),
      [hasChildAttentionCards, trailingContent]
    );
    const latestCoordinatorBubbleByTaskId = useMemo(
      () => (coordinatorBubbles ? buildLatestCoordinatorBubbleByTaskId(items) : undefined),
      [coordinatorBubbles, items]
    );
    const supersededCoordinatorCardKeys = useMemo(
      () =>
        coordinatorBubbles
          ? buildSupersededCoordinatorCardKeys({
              items,
              tasksById: coordinatorContext?.tasks,
              hasPendingLocalUserMessage: (localUserMessages?.length ?? 0) > 0,
            })
          : undefined,
      [coordinatorBubbles, coordinatorContext?.tasks, items, localUserMessages?.length]
    );
    const coordinatorUserReactions = useMemo(
      () => (coordinatorBubbles ? buildCoordinatorUserReactionsByTurnId(items) : undefined),
      [coordinatorBubbles, items]
    );
    const coordinatorAvatarScopeKey = coordinatorContext?.activeThreadRootId
      ? `${sessionId}:thread:${coordinatorContext.activeThreadRootId}`
      : `${sessionId}:main`;
    useMemo(() => {
      if (!coordinatorBubbles) return;
      seedCoordinatorAvatarStreamSnapshot(
        coordinatorAvatarScopeKey,
        items.flatMap((entry) => (entry.type === 'message' ? [entry.message] : [])),
        initialWindowReady
      );
    }, [coordinatorAvatarScopeKey, coordinatorBubbles, initialWindowReady, items]);
    const [expandedReadCoordinatorBubbleKeys, setExpandedReadCoordinatorBubbleKeys] = useState<
      ReadonlySet<string>
    >(() => new Set());
    const [expandedReadScopeSessionId, setExpandedReadScopeSessionId] = useState(sessionId);
    if (expandedReadScopeSessionId !== sessionId) {
      setExpandedReadScopeSessionId(sessionId);
      if (expandedReadCoordinatorBubbleKeys.size > 0) {
        setExpandedReadCoordinatorBubbleKeys(new Set());
      }
    }
    const handleCoordinatorReadGroupExpandedChange = useCallback(
      (bubbleKeys: readonly string[], nextExpanded: boolean) => {
        setExpandedReadCoordinatorBubbleKeys((prev) =>
          toggleCoordinatorReadGroupExpanded(prev, bubbleKeys, nextExpanded)
        );
      },
      []
    );
    const coordinatorToggleBubbleRead = coordinatorContext?.onToggleBubbleRead;
    const handleCoordinatorBubbleToggleRead = useCallback(
      (bubbleKey: string) => {
        setExpandedReadCoordinatorBubbleKeys((prev) => {
          if (!prev.has(bubbleKey)) return prev;
          const next = new Set(prev);
          next.delete(bubbleKey);
          return next;
        });
        coordinatorToggleBubbleRead?.(bubbleKey);
      },
      [coordinatorToggleBubbleRead]
    );
    const virtualRows = useMemo(() => {
      // Expansion lives in the module cache so virtualized child rows retain
      // their state after unmounting; this counter is its React invalidation
      // signal and also busts the per-turn row cache.
      const rows = buildChatVirtualRows({
        items,
        lastAssistantMessageId,
        messageFileDiffEntriesByTurn,
        assistantActions,
        assistantActionsMessageId,
        activeSearchBlockId,
        expansionVersion: assistantExpansionVersion,
        copyContextAvailable,
        selectionLayouts,
        groupCreatedSessions: messageSelection === null,
        coordinatorBubbles,
        readCoordinatorBubbleKeys: coordinatorContext?.readBubbleKeys,
        expandedReadCoordinatorBubbleKeys,
      });
      if (!localUserMessages?.length) return rows;
      const local = new Map(localUserMessages.map((message) => [message.id, message]));
      // Keep the exact turn key through directory-only and hydrated history.
      // A placeholder must not evict the only available body of a local input.
      const merged = rows.map((row): ChatVirtualRow => {
        const message = local.get(row.key);
        local.delete(row.key);
        return message && row.type === 'placeholder'
          ? {
              type: 'local-user',
              key: row.key,
              messageIndex: row.messageIndex,
              content: message.content,
            }
          : row;
      });
      for (const message of local.values()) {
        merged.push({
          type: 'local-user',
          key: message.id,
          messageIndex: -1,
          content: message.content,
        });
      }
      return merged;
    }, [
      coordinatorBubbles,
      coordinatorContext?.readBubbleKeys,
      expandedReadCoordinatorBubbleKeys,
      messageSelection,
      selectionLayouts,
      activeSearchBlockId,
      assistantActions,
      assistantActionsMessageId,
      assistantExpansionVersion,
      copyContextAvailable,
      items,
      localUserMessages,
      lastAssistantMessageId,
      messageFileDiffEntriesByTurn,
    ]);
    const lastAgentSwitchedTurnIndex = useMemo(() => {
      for (let i = items.length - 1; i >= 0; i -= 1) {
        const item = items[i];
        if (item?.type === 'message' && isAgentSwitchedEntry(item.message)) {
          return item.turnIndex;
        }
        if (item?.type === 'placeholder' && isAgentSwitchedEntry(item.row)) {
          return item.turnIndex;
        }
      }
      return -1;
    }, [items]);
    const queuedBehindActiveTurnKey = useMemo(() => {
      const ids = collectQueuedBehindActiveAssistantIds(items);
      return ids.size === 0 ? '' : [...ids].join('\n');
    }, [items]);
    const queuedBehindActiveTurnIds = useMemo<ReadonlySet<string>>(
      () =>
        queuedBehindActiveTurnKey
          ? new Set(queuedBehindActiveTurnKey.split('\n'))
          : EMPTY_STRING_SET,
      [queuedBehindActiveTurnKey]
    );
    const entryAnchor = useMemo<EntryAnchorRequest | null>(() => {
      if (!unreadEntry?.active || unreadEntry.token <= 0) return null;
      let rowKey: string | null = null;
      for (let i = virtualRows.length - 1; i >= 0; i -= 1) {
        const row = virtualRows[i]!;
        if (
          row.type === 'standard' &&
          row.item.type === 'message' &&
          row.item.message.role === 'user'
        ) {
          if (queuedBehindActiveTurnIds.has(row.item.message.id)) {
            continue;
          }
          rowKey = row.key;
          break;
        }
        if (row.type === 'placeholder' && row.item.row.role === 'user') {
          if (queuedBehindActiveTurnIds.has(row.item.row.id)) {
            continue;
          }
          rowKey = row.key;
          break;
        }
      }
      return {
        token: unreadEntry.token,
        rowKey,
        synced: unreadEntry.synced,
      };
    }, [queuedBehindActiveTurnIds, unreadEntry, virtualRows]);
    const lastLiveAnchorRowIndex = useMemo(() => {
      let index = virtualRows.length - 1;
      while (index >= 0 && isTrailingAwaitingUserRow(virtualRows[index])) {
        index -= 1;
      }
      return index;
    }, [virtualRows]);
    // While work is in progress, a live turn whose bottom (past its footer) is
    // a collapsed activity group carries the status itself: that label
    // shimmers and no separate status row is added below it.
    const liveGroupHeaderRowKey = useMemo(() => {
      if (coordinatorBubbles || !agentActivityLabel || !agentActivityShimmer) return null;
      for (let index = lastLiveAnchorRowIndex; index >= 0; index -= 1) {
        const row = virtualRows[index];
        if (row?.type !== 'assistant') return null;
        if (row.content.kind === 'footer') continue;
        return row.item.message.finished !== true &&
          row.content.kind === 'activity_group_header' &&
          !row.content.expanded
          ? row.key
          : null;
      }
      return null;
    }, [
      agentActivityLabel,
      agentActivityShimmer,
      coordinatorBubbles,
      lastLiveAnchorRowIndex,
      virtualRows,
    ]);
    // Keep the live status inside the final expanding assistant row's measurement
    // boundary. Streaming Markdown can grow between list commits; a separate
    // absolute status row would retain the previous offset until ResizeObserver
    // catches up and paint over the new line. Footer actions and subagent summaries
    // remain later siblings, so the status still precedes both. Empty turns fall
    // back to those specialized rows. A collapsed live activity group owns the
    // label itself above.
    const liveStatusRowKey = useMemo(() => {
      if (coordinatorBubbles || !agentActivityLabel || liveGroupHeaderRowKey !== null) return null;
      const lastIndex = lastLiveAnchorRowIndex;
      const last = virtualRows[lastIndex];
      if (last?.type !== 'assistant' || last.item.message.finished === true) return null;

      let attachmentIndex = lastIndex;
      if (last.content.kind === 'footer') attachmentIndex -= 1;
      const beforeTrailingFooter = virtualRows[attachmentIndex];
      if (
        beforeTrailingFooter?.type === 'assistant' &&
        beforeTrailingFooter.item === last.item &&
        beforeTrailingFooter.content.kind === 'subagent_tasks'
      ) {
        attachmentIndex -= 1;
      }
      const attachment = virtualRows[attachmentIndex];
      if (attachment?.type === 'assistant' && attachment.item === last.item) {
        return attachment.key;
      }
      if (beforeTrailingFooter?.type === 'assistant' && beforeTrailingFooter.item === last.item) {
        return beforeTrailingFooter.key;
      }
      return last.key;
    }, [
      agentActivityLabel,
      coordinatorBubbles,
      lastLiveAnchorRowIndex,
      liveGroupHeaderRowKey,
      virtualRows,
    ]);
    const liveTurnStatus = useMemo<AgentActivityStatusProps | null>(
      () =>
        !coordinatorBubbles && agentActivityLabel
          ? { label: agentActivityLabel, tone: agentActivityTone, shimmer: agentActivityShimmer }
          : null,
      [agentActivityLabel, agentActivityShimmer, agentActivityTone, coordinatorBubbles]
    );
    const shouldShowAgentActivityRow =
      shouldShowAgentActivity && liveGroupHeaderRowKey === null && liveStatusRowKey === null;
    const coordinatorDefaultWorkingLabel = t(
      'projectMode.coordinator.defaultStatus',
      'Looking into it…'
    );
    const activeCoordinatorStatus = useMemo(
      () =>
        coordinatorBubbles
          ? resolveActiveCoordinatorStatus({
              items,
              localUserMessagesCount: localUserMessages?.length ?? 0,
              agentActivityLabel,
              agentActivityTone,
              defaultWorkingLabel: coordinatorDefaultWorkingLabel,
            })
          : null,
      [
        agentActivityLabel,
        agentActivityTone,
        coordinatorBubbles,
        coordinatorDefaultWorkingLabel,
        items,
        localUserMessages?.length,
      ]
    );
    const hasActivityRow = coordinatorBubbles
      ? activeCoordinatorStatus !== null
      : Boolean(shouldShowAgentActivityRow && agentActivityLabel);
    const isScrollToLatestWorking = coordinatorBubbles
      ? Boolean(activeCoordinatorStatus && activeCoordinatorStatus.tone !== 'warning')
      : Boolean(agentActivityLabel && agentActivityShimmer);
    const leadingRowCount = leadingContent == null ? 0 : 1;

    /**
     * Put a row's top at the viewport's top edge.
     *
     * THE one place that turns a row index into a scroll, so every jump in this
     * component lands in the same coordinate space that
     * `resolveActiveOutlineIndex` reads positions back out of. Without the
     * `offset` compensation a jump settles a padding's worth low, and the
     * outline rail then reports the round BEFORE the one that was asked for.
     * Bottom following uses the DOM extent, which already includes padding.
     */
    const scrollRowToTop = useCallback(
      (rowIndex: number, smooth = false) => {
        listRef.current?.scrollRowToTop(rowIndex + leadingRowCount, {
          smooth,
          offset: listRef.current?.contentOffset ?? 0,
        });
      },
      [leadingRowCount]
    );

    const placeholderRowCount = useMemo(
      () => virtualRows.reduce((count, row) => count + (row.type === 'placeholder' ? 1 : 0), 0),
      [virtualRows]
    );
    // Placeholder turns turning into several body rows is the prime suspect for
    // repeated open flicker; the scroll debug timeline records each change.
    useEffect(() => {
      scrollDebug('rows', {
        total: virtualRows.length,
        placeholders: placeholderRowCount,
        leading: leadingContent != null,
      });
    }, [leadingContent, placeholderRowCount, virtualRows.length]);

    // The viewport's scroll owner is the conversation scroll engine; everything
    // below talks to it through `listRef` (see `conversation-list/types.ts`).
    const [listState, setListState] = useState(INITIAL_SCROLLER_STATE);
    const handleListStateChange = useCallback((next: ConversationScrollerState) => {
      setListState((current) =>
        current.scrollElement === next.scrollElement &&
        current.revealed === next.revealed &&
        current.isSticky === next.isSticky
          ? current
          : next
      );
    }, []);
    const {
      scrollElement: scrollViewportElement,
      isSticky,
      revealed: initialScrollRestored,
    } = listState;
    const scrollViewportElementRef = useRef<HTMLDivElement | null>(null);
    scrollViewportElementRef.current = scrollViewportElement;
    const scrollStreamToBottom = useCallback(() => listRef.current?.scrollToBottom(), []);
    const anchorToRow = useCallback((index: number) => listRef.current?.anchorToRow(index), []);
    const retargetAnchor = useCallback(
      (index: number) => listRef.current?.retargetAnchor(index),
      []
    );
    const engineRowMeta = useMemo(() => {
      const meta = virtualRows.map(engineRowOf);
      if (leadingContent != null) meta.unshift(LEADING_ENGINE_ROW);
      if (hasActivityRow) meta.push(AGENT_ACTIVITY_ENGINE_ROW);
      if (effectiveTrailingContent != null) meta.push(TRAILING_ENGINE_ROW);
      return meta;
    }, [effectiveTrailingContent, hasActivityRow, leadingContent, virtualRows]);

    /**
     * A sent message waiting for its row. The send path learns the turn id
     * before the conversation view renders it, so the anchor is resolved in
     * the layout effect of the commit that first contains the row.
     */
    const pendingAnchorMessageIdRef = useRef<string | null>(null);
    /**
     * The message currently held. The hook holds a Virtua index, so rows
     * inserted or removed above it (the provenance row, a work group folding,
     * a placeholder splitting) re-resolve the index from this id.
     */
    const anchoredMessageIdRef = useRef<string | null>(null);
    const findMessageRowIndex = useCallback(
      (messageId: string) => {
        const rowIndex = virtualRows.findIndex(
          (row) =>
            (row.type === 'local-user' && row.key === messageId) ||
            (row.type === 'placeholder' && row.key === messageId) ||
            (row.type === 'standard' &&
              row.item.type === 'message' &&
              (row.item.message.id === messageId ||
                row.groupedItems?.some((entry) => entry.message.id === messageId)))
        );
        return rowIndex === -1 ? -1 : rowIndex + leadingRowCount;
      },
      [leadingRowCount, virtualRows]
    );
    const resolvePendingAnchor = useCallback(() => {
      const messageId = pendingAnchorMessageIdRef.current;
      if (messageId === null) {
        const anchored = anchoredMessageIdRef.current;
        if (anchored !== null) retargetAnchor(findMessageRowIndex(anchored));
        return;
      }
      const index = findMessageRowIndex(messageId);
      if (index === -1) return;
      pendingAnchorMessageIdRef.current = null;
      anchoredMessageIdRef.current = messageId;
      anchorToRow(index);
    }, [anchorToRow, findMessageRowIndex, retargetAnchor]);
    useLayoutEffect(resolvePendingAnchor, [resolvePendingAnchor]);
    const anchorMessage = useCallback(
      (messageId: string) => {
        pendingAnchorMessageIdRef.current = messageId;
        resolvePendingAnchor();
      },
      [resolvePendingAnchor]
    );
    const scrollToBottom = useCallback(() => {
      pendingAnchorMessageIdRef.current = null;
      anchoredMessageIdRef.current = null;
      scrollStreamToBottom();
    }, [scrollStreamToBottom]);
    const selectableRows = useMemo(
      () =>
        virtualRows.map((row) => ({
          key: row.key,
          turnId:
            row.type === 'local-user'
              ? row.key
              : row.type === 'placeholder'
                ? row.item.row.id
                : row.item.type === 'message'
                  ? row.item.message.id
                  : row.key,
          turnIndex: row.messageIndex,
          ready: row.type !== 'placeholder',
          local: row.type === 'local-user',
        })),
      [virtualRows]
    );
    const nativeTextSelection = useConversationTextSelection({
      sessionId,
      view: conversationView,
      viewport: scrollViewportElement,
      virtualizer: listRef,
      rows: selectableRows,
      leadingRowCount,
      activeRef: nativeTextSelectionActiveRef,
      captureTurn: (id) => {
        const item = items.find(
          (candidate) => candidate.type === 'message' && candidate.message.id === id
        );
        if (item?.type !== 'message') return undefined;
        const layout = {
          finished: item.message.finished === true,
          expandState: getExpandState(id),
          activeSearchBlockId,
        };
        selectionLayoutsRef.current = new Map(selectionLayoutsRef.current).set(id, layout);
        return layout;
      },
      onChange: (ids) => {
        onRetainedTurnIdsChange?.(ids);
        setSelectionVersion((version) => version + 1);
      },
      onRelease: () => {
        onRetainedTurnIdsChange?.(new Set());
        selectionLayoutsRef.current = new Map();
      },
      onCopyUnavailable: () =>
        toast.error(
          t(
            'sessions.selectionCopyUnavailable',
            'The selected text is still loading or could not be loaded. Wait and try copying again.'
          )
        ),
    });
    // Every row reads this context. `holds` is a fresh Map per render, so key the
    // held set by its ids: a new set per render re-rendered every row, ~10 times
    // per session switch.
    const heldTurnIdsKey = [...nativeTextSelection.holds.keys()].join('\0');
    const heldTurnIds = useMemo(
      () => new Set(heldTurnIdsKey === '' ? [] : heldTurnIdsKey.split('\0')),
      [heldTurnIdsKey]
    );
    const nativeSelectionRows = useMemo(
      () => ({ rows: selectableRows, leading: leadingRowCount, held: heldTurnIds }),
      [selectableRows, leadingRowCount, heldTurnIds]
    );

    // ---- Outline rail ------------------------------------------------------
    // The left table of contents. Everything here is derived from `items` and
    // from Virtua's index math; the rail never inspects the DOM of the message
    // rows, because virtualization means most rounds have no DOM at all.
    const isMobile = useIsMobile();
    const previousOutlineRef = useRef<readonly ConversationOutlineEntry[] | undefined>(undefined);
    const outlineEntries = useMemo(() => {
      // `items` gets a new identity on every streamed delta, so this runs at
      // token rate. `buildConversationOutline` is per-message memoized and
      // `reuseConversationOutline` hands back the previous ARRAY when nothing
      // visible changed, which is what keeps the tick list from re-rendering.
      const next = reuseConversationOutline(
        previousOutlineRef.current,
        buildConversationOutline(items)
      );
      previousOutlineRef.current = next;
      return next;
    }, [items]);
    // Below the threshold a table of contents decorates rather than navigates,
    // so the rail — and its arrival-intent listeners — stays unmounted until
    // the conversation is long enough to need one.
    const showOutlineRail = useMemo(
      () => countUserDrivenRounds(outlineEntries) >= OUTLINE_MIN_USER_ROUNDS,
      [outlineEntries]
    );
    const previousAnchorsRef = useRef<readonly ConversationOutlineAnchor[] | undefined>(undefined);
    const outlineAnchors = useMemo(() => {
      // `virtualRows` is rebuilt per delta, so this runs at token rate too;
      // reusing the array keeps everything derived from it identity-stable.
      const next = reuseOutlineAnchors(
        previousAnchorsRef.current,
        buildOutlineAnchors(virtualRows, outlineEntries)
      );
      previousAnchorsRef.current = next;
      return next;
    }, [outlineEntries, virtualRows]);
    const [activeOutlineIndex, setActiveOutlineIndex] = useState(-1);

    const syncActiveOutlineIndex = useCallback(() => {
      const vlist = listRef.current;
      if (!initialScrollRestored || !vlist || outlineAnchors.length === 0) {
        setActiveOutlineIndex(-1);
        return;
      }
      // `scrollSize` / `viewportSize` are the scroller's own cached
      // scrollHeight / offsetHeight, so this costs no layout read.
      const maxScrollOffset = vlist.scrollSize - vlist.viewportSize;
      const isAtEnd = maxScrollOffset > 0 && vlist.scrollOffset >= maxScrollOffset - 2;
      // O(log rounds) offset lookups, and setState bails out when the round is
      // unchanged — which it is for the overwhelming majority of scroll events.
      const next = resolveActiveOutlineIndex(
        outlineAnchors,
        (rowIndex) => vlist.getItemOffset(rowIndex + leadingRowCount),
        vlist.scrollOffset - vlist.contentOffset,
        isAtEnd
      );
      setActiveOutlineIndex(next);
    }, [initialScrollRestored, leadingRowCount, outlineAnchors]);

    // The handle owns the unshifted content origin. Observe viewport resizes
    // through a stable callback instead of sampling shifted DOM rectangles.
    const syncActiveOutlineIndexRef = useLatestRef(syncActiveOutlineIndex);
    useEffect(() => {
      if (!scrollViewportElement) return undefined;
      const remeasure = () => {
        syncActiveOutlineIndexRef.current();
      };
      remeasure();
      return observeResizeOnAnimationFrame(scrollViewportElement, remeasure);
    }, [initialScrollRestored, scrollViewportElement, syncActiveOutlineIndexRef]);

    /**
     * Jump to a round. The engine holds the round's row at the top as the rows
     * around it are measured and hydrated, so one jump lands; no correction
     * pass re-issues it (a stored row index goes stale as placeholders expand).
     */
    const handleOutlineJump = useCallback(
      (outlineIndex: number) => {
        const anchor = outlineAnchors.find((item) => item.outlineIndex === outlineIndex);
        if (!anchor) return;
        scrollRowToTop(anchor.rowIndex);
        setActiveOutlineIndex(outlineIndex);
      },
      [outlineAnchors, scrollRowToTop]
    );

    // Desktop-only top fade: shown only when content has scrolled under the top
    // edge, so it reads as "more conversation above" without dimming the first
    // message while the list sits at its start. setState with an unchanged
    // boolean bails out, so per-scroll-event updates are effectively free.
    const [isScrolledFromTop, setIsScrolledFromTop] = useState(false);

    // Which turns are in the viewport, from the engine's item-space offsets; the only
    // input the hydration window has. Read through refs so a report never
    // re-creates the scroll handler, and deduplicated so a settled viewport
    // stops producing updates.
    const virtualRowsRef = useLatestRef(virtualRows);
    const onVisibleTurnRangeChangeRef = useLatestRef(onVisibleTurnRangeChange);
    const lastVisibleRangeRef = useRef<VisibleTurnRange | null>(null);
    const reportVisibleTurnRange = useCallback(() => {
      const vlist = listRef.current;
      const report = onVisibleTurnRangeChangeRef.current;
      if (!vlist || !report) return;
      const rows = virtualRowsRef.current;
      if (rows.length === 0) return;
      const clampRow = (index: number) => Math.max(0, Math.min(rows.length - 1, index));
      const itemOffset = vlist.scrollOffset - vlist.contentOffset;
      const startRow = clampRow(vlist.findItemIndex(itemOffset) - leadingRowCount);
      const endRow = clampRow(
        vlist.findItemIndex(itemOffset + vlist.viewportSize) - leadingRowCount
      );
      // Local rows have no history index. They must not request a bogus
      // hydration range when the viewport contains only accepted inputs.
      const historyRows = rows.slice(startRow, endRow + 1).filter((row) => row.messageIndex >= 0);
      const from = historyRows[0]?.messageIndex;
      const end = historyRows.at(-1);
      const to =
        end?.type === 'standard'
          ? (end.groupedItems?.at(-1)?.turnIndex ?? end.messageIndex)
          : end?.messageIndex;
      if (from === undefined || to === undefined) return;
      const next = { from: Math.min(from, to), to: Math.max(from, to) + 1 };
      const last = lastVisibleRangeRef.current;
      if (last && last.from === next.from && last.to === next.to) return;
      lastVisibleRangeRef.current = next;
      report(next);
    }, [leadingRowCount, onVisibleTurnRangeChangeRef, virtualRowsRef]);
    useEffect(() => {
      if (!initialScrollRestored) return;
      reportVisibleTurnRange();
    }, [initialScrollRestored, reportVisibleTurnRange, virtualRows]);

    // The top fade's bottom counterpart, above the info bar: shown while
    // conversation content continues past the bottom edge. The reply room under
    // an anchored message is blank space, not content, so it does not count.
    const [hasContentBelow, setHasContentBelow] = useState(false);
    const syncHasContentBelow = useCallback(() => {
      const viewport = scrollViewportElement;
      if (!viewport) return;
      const replyRoom = viewport.querySelector<HTMLElement>(
        ':scope > [data-conversation-reply-room]'
      );
      const below =
        viewport.scrollHeight -
        viewport.scrollTop -
        viewport.clientHeight -
        (replyRoom?.offsetHeight ?? 0);
      setHasContentBelow(below > 1);
    }, [scrollViewportElement]);

    // Sticky summary bar for expanded work groups ("Working" / "Worked for …" and
    // expanded tool/thought activity groups). Computed purely from row metadata
    // and the scroll engine's item-space geometry so headers remain pinned even
    // after virtualization unmounts the original row.
    const stickyWorkGroups = useMemo(() => collectStickyWorkGroups(virtualRows), [virtualRows]);
    const stickyWorkGroupsRef = useLatestRef(stickyWorkGroups);
    const [activeStickyGroupKey, setActiveStickyGroupKey] = useState<string | null>(null);
    const stickyInnerRef = useRef<HTMLDivElement>(null);
    const stickySurfaceRef = useRef<HTMLDivElement>(null);
    const stickyPushOffsetRef = useRef(0);
    const stickyBarHeightRef = useRef(0);
    const rootFontSizeRef = useRef(16);
    const [scrollbarInsetPx, setScrollbarInsetPx] = useState(0);
    const pendingStickyCollapseFocusIdRef = useRef<string | null>(null);

    const resolveTopInsetPx = useCallback((contentOffset: number) => {
      return Math.max(0, contentOffset - rootFontSizeRef.current * 1.5);
    }, []);

    const applyStickyPushTransform = useCallback((pushOffsetPx: number) => {
      stickyPushOffsetRef.current = pushOffsetPx;
      const inner = stickyInnerRef.current;
      if (!inner) return;
      const nextTransform = pushOffsetPx === 0 ? '' : `translateY(${pushOffsetPx}px)`;
      if (inner.style.transform !== nextTransform) {
        inner.style.transform = nextTransform;
      }
    }, []);

    const syncStickyWorkGroup = useCallback(() => {
      const vlist = listRef.current;
      const groups = stickyWorkGroupsRef.current;
      if (!initialScrollRestored || !vlist || messageSelection !== null || groups.length === 0) {
        applyStickyPushTransform(0);
        setActiveStickyGroupKey(null);
        return;
      }
      const next = resolveActiveStickyWorkGroup({
        groups,
        leadingRowCount,
        scrollOffset: vlist.scrollOffset,
        contentOffset: vlist.contentOffset,
        topInsetPx: resolveTopInsetPx(vlist.contentOffset),
        stickyBarHeight: stickyBarHeightRef.current,
        getItemOffset: (listIndex) => vlist.getItemOffset(listIndex),
        getItemSize: (listIndex) => vlist.getItemSize(listIndex),
      });
      if (!next) {
        applyStickyPushTransform(0);
        setActiveStickyGroupKey(null);
        return;
      }
      applyStickyPushTransform(next.pushOffsetPx);
      setActiveStickyGroupKey(next.group.rowKey);
    }, [
      applyStickyPushTransform,
      initialScrollRestored,
      leadingRowCount,
      messageSelection,
      resolveTopInsetPx,
      stickyWorkGroupsRef,
    ]);

    const activeStickyEntry = useMemo(() => {
      if (!activeStickyGroupKey || messageSelection !== null) return null;
      const group = stickyWorkGroups.find((candidate) => candidate.rowKey === activeStickyGroupKey);
      if (!group) return null;
      const row = virtualRows[group.headerRowIndex];
      if (!row || row.type !== 'assistant') return null;
      if (row.content.kind === 'worked_group_header' && row.content.expanded) {
        return {
          group,
          row,
          headerId: `${row.item.message.id}:${row.content.segmentKey}:worked`,
        };
      }
      if (row.content.kind === 'activity_group_header' && row.content.expanded) {
        return {
          group,
          row,
          headerId: `${row.item.message.id}:${row.content.block.key}`,
        };
      }
      return null;
    }, [activeStickyGroupKey, messageSelection, stickyWorkGroups, virtualRows]);

    const handleStickyCollapse = useCallback(
      (
        group: StickyWorkGroupRange,
        row: Extract<ChatVirtualRow, { type: 'assistant' }>,
        headerId: string
      ) => {
        const activeEl = scrollRootRef.current?.ownerDocument.activeElement;
        const shouldRestoreFocus =
          activeEl instanceof HTMLElement &&
          Boolean(activeEl.closest('[data-sticky-work-group-header]'));
        const vlist = listRef.current;
        if (vlist) {
          const topInsetPx = resolveTopInsetPx(vlist.contentOffset);
          const targetScreenY = resolveStickyCollapseTargetScreenY({
            group,
            leadingRowCount,
            topInsetPx,
            stickyBarHeight: stickyBarHeightRef.current,
            getItemOffset: (listIndex) => vlist.getItemOffset(listIndex),
          });
          vlist.preserveDisclosure(group.rowKey, 0, targetScreenY);
        }
        if (shouldRestoreFocus) {
          pendingStickyCollapseFocusIdRef.current = headerId;
        }
        if (row.content.kind === 'worked_group_header') {
          handleAssistantWorkedGroupExpandedChange(
            row.item.message.id,
            row.content.segmentKey,
            false
          );
        } else if (row.content.kind === 'activity_group_header') {
          handleAssistantGroupExpandedChange(
            row.item.message.id,
            row.content.block.key,
            false,
            row.content.segmentKey
          );
        }
      },
      [
        handleAssistantGroupExpandedChange,
        handleAssistantWorkedGroupExpandedChange,
        leadingRowCount,
        resolveTopInsetPx,
      ]
    );

    const flushPendingStickyCollapseFocus = useCallback(() => {
      const pendingFocusId = pendingStickyCollapseFocusIdRef.current;
      if (!pendingFocusId || !scrollViewportElement) return;
      const candidates = scrollViewportElement.querySelectorAll<HTMLElement>(
        '[data-work-group-header-id]'
      );
      for (const candidate of candidates) {
        if (candidate.getAttribute('data-work-group-header-id') === pendingFocusId) {
          pendingStickyCollapseFocusIdRef.current = null;
          candidate.focus({ preventScroll: true });
          return;
        }
      }
    }, [scrollViewportElement]);

    useLayoutEffect(() => {
      const surfaceHeight = stickySurfaceRef.current?.offsetHeight ?? 0;
      if (surfaceHeight > 0 && surfaceHeight !== stickyBarHeightRef.current) {
        stickyBarHeightRef.current = surfaceHeight;
        syncStickyWorkGroup();
        return;
      }
      applyStickyPushTransform(stickyPushOffsetRef.current);
    }, [activeStickyEntry, applyStickyPushTransform, conversationFontSize, syncStickyWorkGroup]);

    useLayoutEffect(() => {
      syncStickyWorkGroup();
      flushPendingStickyCollapseFocus();
    }, [
      conversationFontSize,
      flushPendingStickyCollapseFocus,
      stickyWorkGroups,
      syncStickyWorkGroup,
    ]);

    const handleStreamScroll = useCallback(
      (offset: number) => {
        setIsScrolledFromTop(offset > 0);
        syncHasContentBelow();
        syncActiveOutlineIndex();
        reportVisibleTurnRange();
        syncStickyWorkGroup();
        flushPendingStickyCollapseFocus();
      },
      [
        flushPendingStickyCollapseFocus,
        reportVisibleTurnRange,
        syncActiveOutlineIndex,
        syncHasContentBelow,
        syncStickyWorkGroup,
      ]
    );

    const syncStickyWorkGroupRef = useLatestRef(syncStickyWorkGroup);
    useEffect(() => {
      if (!scrollViewportElement) return undefined;
      const syncMetrics = () => {
        if (typeof window !== 'undefined') {
          const parsedRoot = parseFloat(getComputedStyle(document.documentElement).fontSize);
          if (Number.isFinite(parsedRoot) && parsedRoot > 0) {
            rootFontSizeRef.current = parsedRoot;
          }
        }
        const inset = Math.max(
          0,
          scrollViewportElement.offsetWidth - scrollViewportElement.clientWidth
        );
        setScrollbarInsetPx((current) => (current === inset ? current : inset));
        syncStickyWorkGroupRef.current();
      };
      syncMetrics();
      const observer = new ResizeObserver(syncMetrics);
      observer.observe(scrollViewportElement);
      const content = scrollViewportElement.firstElementChild;
      if (content) observer.observe(content);
      return () => observer.disconnect();
    }, [scrollViewportElement, syncStickyWorkGroupRef]);

    // Content also grows or shrinks without a scroll (a streaming reply under
    // an anchored message, a resized window); re-measure on those too.
    useEffect(() => {
      if (isMobile || !scrollViewportElement) return undefined;
      const observer = new ResizeObserver(syncHasContentBelow);
      observer.observe(scrollViewportElement);
      const content = scrollViewportElement.firstElementChild;
      if (content) observer.observe(content);
      return () => observer.disconnect();
    }, [isMobile, scrollViewportElement, syncHasContentBelow]);

    const handleOutlinePreview = useCallback(
      (outlineIndex: number) => {
        const entry = outlineEntries[outlineIndex];
        if (!entry || entry.preview) return;
        onOutlinePreviewRound?.(entry.messageIndex);
      },
      [onOutlinePreviewRound, outlineEntries]
    );

    const scrollToIndex = useCallback(
      (messageIndex: number, smooth?: boolean) => {
        // `messageIndex` is an absolute turn index; a placeholder row exists for
        // every non-hydrated turn, so a target is always addressable.
        const messageItem = items.find(
          (candidate) => candidate.type === 'message' && candidate.turnIndex === messageIndex
        );
        let virtualIndex = -1;
        if (messageItem?.type === 'message' && activeSearchBlockId) {
          const prefix = getMessageItemPrefix(messageItem.message.id, 0).slice(0, -1);
          if (activeSearchBlockId.startsWith(prefix)) {
            const itemIndexText = activeSearchBlockId.slice(prefix.length).split(':', 1)[0];
            const itemIndex = Number(itemIndexText);
            if (Number.isInteger(itemIndex)) {
              virtualIndex = virtualRows.findIndex(
                (row) =>
                  row.type === 'assistant' &&
                  row.messageIndex === messageIndex &&
                  row.itemIndex === itemIndex
              );
            }
          }
        }
        if (virtualIndex === -1) {
          virtualIndex = virtualRows.findIndex(
            (row) =>
              row.messageIndex === messageIndex ||
              (row.type === 'standard' &&
                row.groupedItems?.some((entry) => entry.turnIndex === messageIndex))
          );
        }
        if (virtualIndex === -1) return;
        scrollRowToTop(virtualIndex, smooth ?? true);
      },
      [activeSearchBlockId, items, scrollRowToTop, virtualRows]
    );

    useImperativeHandle(ref, () => ({ scrollToBottom, scrollToIndex, anchorMessage }), [
      scrollToBottom,
      scrollToIndex,
      anchorMessage,
    ]);

    const scrollRowToTopRef = useRef(scrollRowToTop);
    scrollRowToTopRef.current = scrollRowToTop;

    const ensureAssistantQuoteTargetExpanded = useCallback(
      (message: SessionHistoryParsed, itemIndices: readonly number[]) => {
        if (message.role !== 'assistant') return;
        const { blocks, segments } = getAssistantTurnLayout(message);
        const wanted = new Set(itemIndices);
        const cached = getExpandState(message.id);
        let nextWorked = cached.expandedWorkedGroups;
        let nextGroups = cached.expandedGroups;
        let changed = false;
        for (const segment of segments) {
          const [start, end] = segment.blockRange;
          for (let blockIndex = start; blockIndex < end; blockIndex += 1) {
            const block = blocks[blockIndex];
            if (!block) continue;
            const hit =
              block.kind === 'content'
                ? wanted.has(block.entry.itemIndex)
                : block.entries.some((entry) => wanted.has(entry.itemIndex));
            if (!hit) continue;
            if (segment.workBlockKeys.has(block.key) && nextWorked[segment.key] !== true) {
              nextWorked = { ...nextWorked, [segment.key]: true };
              changed = true;
            }
            if (block.kind !== 'content' && nextGroups[block.key] !== true) {
              nextGroups = { ...nextGroups, [block.key]: true };
              changed = true;
            }
          }
        }
        if (changed) {
          setExpandState(message.id, {
            ...cached,
            expandedWorkedGroups: nextWorked,
            expandedGroups: nextGroups,
          });
          setAssistantExpansionVersion((version) => version + 1);
        }
      },
      []
    );

    const navigateToQuoteSource = useCallback(
      ({ snapshot, fromMessageId }: QuoteSourceNavigationRequest): boolean | Promise<boolean> => {
        const requestToken = ++quoteNavRequestRef.current;
        const requestSessionId = sessionIdRef.current;

        const commitMatch = (
          match: QuoteSourceMatch,
          matchedMessage: SessionHistoryParsed | undefined,
          lease?: { release: () => void }
        ): true => {
          quoteHighlightCleanupRef.current?.();
          quoteHighlightCleanupRef.current = null;
          quoteHydrationLeaseRef.current?.release();
          quoteHydrationLeaseRef.current = lease ?? null;
          if (matchedMessage) {
            ensureAssistantQuoteTargetExpanded(matchedMessage, match.itemIndices);
          }
          setActiveQuoteJump({
            ...match,
            jumpId: ++quoteJumpCounterRef.current,
            snapshot,
          });
          return true;
        };

        const view = conversationViewRef.current;
        if (!view || view.turnCount === 0) {
          const hydratedCandidates: QuoteSourceCandidate[] = [];
          const hydratedById = new Map<string, SessionHistoryParsed>();
          for (const item of itemsRef.current) {
            if (item.type !== 'message') continue;
            hydratedById.set(item.message.id, item.message);
            hydratedCandidates.push({
              id: item.message.id,
              turnIndex: item.turnIndex,
              role: item.message.role,
              items: item.message.items,
            });
          }
          const immediate = findQuoteSourceInMessages(hydratedCandidates, snapshot, fromMessageId);
          return immediate ? commitMatch(immediate, hydratedById.get(immediate.messageId)) : false;
        }

        const isCancelled = () =>
          !quoteMountedRef.current ||
          sessionIdRef.current !== requestSessionId ||
          quoteNavRequestRef.current !== requestToken ||
          conversationViewRef.current !== view;

        const applyResolution = (
          resolution: Awaited<ReturnType<typeof resolveQuoteSourceFromView>>
        ): boolean => {
          if (resolution.status === 'cancelled') return true;
          if (resolution.status === 'not-found') return false;
          if (isCancelled()) {
            resolution.lease?.release();
            return true;
          }
          const parsed = {
            ...resolution.turn,
            items: Array.isArray(resolution.turn.items) ? resolution.turn.items : [],
            read: resolution.turn.read ?? false,
          } as SessionHistoryParsed;
          return commitMatch(resolution.match, parsed, resolution.lease);
        };

        const resolved = resolveQuoteSourceFromView(view, snapshot, {
          fromMessageId,
          isCancelled,
        });
        if (resolved && typeof resolved === 'object' && 'then' in resolved) {
          return resolved.then(applyResolution);
        }
        return applyResolution(resolved);
      },
      [ensureAssistantQuoteTargetExpanded]
    );

    useEffect(() => {
      if (!activeQuoteJump) return undefined;

      let cancelled = false;
      let attempts = 0;
      const maxAttempts = 16;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      let rafId: number | undefined;
      let lastScrolledRowKey: string | null = null;
      let highlighted = false;

      const findTargetRoots = (root: HTMLElement): HTMLElement[] => {
        const wantedIds = new Set(
          activeQuoteJump.itemIndices.map((itemIndex) =>
            getTextSearchBlockId(activeQuoteJump.messageId, itemIndex)
          )
        );
        const byBlock = Array.from(
          root.querySelectorAll<HTMLElement>('[data-search-block-id]')
        ).filter((node) => {
          const id = node.dataset.searchBlockId;
          return id !== undefined && wantedIds.has(id);
        });
        if (byBlock.length > 0) return byBlock;
        const turnNodes = Array.from(
          root.querySelectorAll<HTMLElement>('[data-conversation-turn-id]')
        ).filter((node) => node.dataset.conversationTurnId === activeQuoteJump.messageId);
        return turnNodes
          .map((node) => node.querySelector<HTMLElement>('[data-message-quote-text]'))
          .filter((node): node is HTMLElement => node !== null);
      };

      const resolveTargetRow = (): { index: number; key: string } | null => {
        const rows = virtualRowsRef.current;
        const firstItemIndex = activeQuoteJump.itemIndices[0];
        if (firstItemIndex !== undefined) {
          const exact = rows.findIndex(
            (row) =>
              row.type === 'assistant' &&
              row.messageIndex === activeQuoteJump.turnIndex &&
              row.itemIndex === firstItemIndex
          );
          if (exact >= 0) return { index: exact, key: rows[exact]!.key };
        }
        const fallback = rows.findIndex(
          (row) =>
            row.messageIndex === activeQuoteJump.turnIndex ||
            (row.type === 'standard' &&
              row.groupedItems?.some((entry) => entry.turnIndex === activeQuoteJump.turnIndex))
        );
        return fallback >= 0 ? { index: fallback, key: rows[fallback]!.key } : null;
      };

      const isVisibleInViewport = (el: HTMLElement): boolean => {
        const viewport =
          scrollViewportElementRef.current ??
          scrollRootRef.current?.querySelector<HTMLElement>('.chat-scrollbar');
        if (!viewport) return true;
        const viewportRect = viewport.getBoundingClientRect();
        const rect = el.getBoundingClientRect();
        if (viewportRect.height === 0 || rect.height === 0) return true;
        return rect.top >= viewportRect.top + 16 && rect.bottom <= viewportRect.bottom - 16;
      };

      const highlightTargets = (roots: HTMLElement[]) => {
        if (highlighted) return;
        highlighted = true;
        quoteHighlightCleanupRef.current?.();
        const jumpId = activeQuoteJump.jumpId;
        const { clear } = applyQuoteSourceHighlight(roots, activeQuoteJump.snapshot, {
          onClear: () => {
            if (quoteJumpCounterRef.current === jumpId) {
              quoteHydrationLeaseRef.current?.release();
              quoteHydrationLeaseRef.current = null;
            }
            if (quoteMountedRef.current) {
              setActiveQuoteJump((current) => (current?.jumpId === jumpId ? null : current));
            }
          },
        });
        quoteHighlightCleanupRef.current = clear;
      };

      const tryReveal = () => {
        if (cancelled) return;
        const root = scrollRootRef.current;
        if (!root) return;
        const targets = findTargetRoots(root);
        const allTargetsMounted = targets.length >= activeQuoteJump.itemIndices.length;

        if (allTargetsMounted) {
          const targetRow = resolveTargetRow();
          if (lastScrolledRowKey === null && !isVisibleInViewport(targets[0]!) && targetRow) {
            lastScrolledRowKey = targetRow.key;
            scrollRowToTopRef.current(targetRow.index, true);
          }
          highlightTargets(targets);
          return;
        }

        const targetRow = resolveTargetRow();
        if (targetRow && targetRow.key !== lastScrolledRowKey) {
          lastScrolledRowKey = targetRow.key;
          scrollRowToTopRef.current(targetRow.index, false);
        }

        if (attempts >= maxAttempts) {
          if (targets.length > 0) {
            highlightTargets(targets);
          } else {
            quoteHydrationLeaseRef.current?.release();
            quoteHydrationLeaseRef.current = null;
            setActiveQuoteJump((current) =>
              current?.jumpId === activeQuoteJump.jumpId ? null : current
            );
          }
          return;
        }
        attempts += 1;
        retryTimer = setTimeout(() => {
          rafId = requestAnimationFrame(tryReveal);
        }, 50);
      };

      tryReveal();

      return () => {
        cancelled = true;
        if (retryTimer !== undefined) clearTimeout(retryTimer);
        if (rafId !== undefined) cancelAnimationFrame(rafId);
      };
    }, [activeQuoteJump]);

    useEffect(() => {
      quoteNavRequestRef.current += 1;
      quoteHighlightCleanupRef.current?.();
      quoteHighlightCleanupRef.current = null;
      quoteHydrationLeaseRef.current?.release();
      quoteHydrationLeaseRef.current = null;
      setActiveQuoteJump(null);
    }, [sessionId]);

    useEffect(() => {
      quoteMountedRef.current = true;
      return () => {
        quoteMountedRef.current = false;
        quoteNavRequestRef.current += 1;
        quoteHighlightCleanupRef.current?.();
        quoteHighlightCleanupRef.current = null;
        quoteHydrationLeaseRef.current?.release();
        quoteHydrationLeaseRef.current = null;
      };
    }, []);

    const quoteExpandedTarget = useMemo(
      () =>
        activeQuoteJump
          ? {
              blockIds: activeQuoteJump.itemIndices.map((itemIndex) =>
                getTextSearchBlockId(activeQuoteJump.messageId, itemIndex)
              ),
              jumpId: activeQuoteJump.jumpId,
            }
          : null,
      [activeQuoteJump]
    );

    const noMessagesLabel = t('sessions.noMessages');
    const galleryEntries = useMemo(
      () =>
        collectSessionImageGalleryEntries(
          items.flatMap((item) => (item.type === 'message' ? [item.message] : [])),
          sessionId
        ),
      [items, sessionId]
    );
    const [activeImageKey, setActiveImageKey] = useState<string | null>(null);
    const activeGalleryEntries = useMemo(() => {
      if (!activeImageKey) return EMPTY_GALLERY_ENTRIES;

      const activeEntry = galleryEntries.find((e) => e.key === activeImageKey);
      if (!activeEntry) return EMPTY_GALLERY_ENTRIES;

      return galleryEntries.filter((e) => e.galleryGroupId === activeEntry.galleryGroupId);
    }, [activeImageKey, galleryEntries]);

    useEffect(() => {
      if (!activeImageKey) {
        return;
      }
      if (findSessionImageGalleryEntryIndex(activeGalleryEntries, activeImageKey) !== -1) {
        return;
      }
      setActiveImageKey(null);
    }, [activeGalleryEntries, activeImageKey]);

    const imagePreviewContextValue = useMemo(
      () => ({
        openImagePreview: (imageKey: string) => {
          setActiveImageKey(imageKey);
        },
      }),
      []
    );
    const chatActionContextValue = useMemo(
      () => ({
        copyContext: onCopyContext,
        openLocalFile: onFilePathClick,
        ...(sendMessage ? { sendMessage } : {}),
        ...(onOpenHtmlFile ? { openHtmlFile: onOpenHtmlFile } : {}),
        ...(onOpenFileAttachment ? { openFileAttachment: onOpenFileAttachment } : {}),
      }),
      [onCopyContext, onOpenFileAttachment, onOpenHtmlFile, onFilePathClick, sendMessage]
    );
    const hasOnlyEmptyItem = items.length === 1 && items[0]?.type === 'empty';

    // A non-null leading Fragment may render no DOM. Keep the entire empty
    // state outside Virtua even then, and mount it only with real messages.
    if ((!items.length || hasOnlyEmptyItem) && !localUserMessages?.length) {
      return (
        <SessionChatActionContext.Provider value={chatActionContextValue}>
          <SessionImagePreviewContext.Provider value={imagePreviewContextValue}>
            <ContainerQueryProvider
              ref={scrollRootRef}
              {...withClassName(stylex.props(viewStyles.streamRoot, xstyle), className)}
            >
              <div
                {...stylex.props(viewStyles.emptyStreamScroll)}
                data-window-session-stream-ready={initialWindowReady ? sessionId : undefined}
                style={{ paddingTop: 'calc(var(--conversation-top-inset, 0px) + 1.5rem)' }}
              >
                {leadingContent == null ? null : (
                  <div {...stylex.props(viewStyles.shrink0)} data-conversation-leading-content="">
                    {leadingContent}
                  </div>
                )}
                {coordinatorBubbles ? (
                  activeCoordinatorStatus ? (
                    <div {...stylex.props(viewStyles.shrink0Pt2)}>
                      <CoordinatorWorkingRow
                        label={activeCoordinatorStatus.label}
                        tone={activeCoordinatorStatus.tone}
                        conversationFontSize={conversationFontSize}
                      />
                    </div>
                  ) : null
                ) : (
                  agentActivityLabel && (
                    <div {...stylex.props(viewStyles.shrink0Pt2)}>
                      <AgentActivityRow
                        label={agentActivityLabel}
                        tone={agentActivityTone}
                        shimmer={agentActivityShimmer}
                        conversationFontSize={conversationFontSize}
                      />
                    </div>
                  )
                )}
                <div {...stylex.props(viewStyles.fill)}>
                  {emptyState ?? (
                    <div {...stylex.props(activityTypography.body, viewStyles.emptyStateCentered)}>
                      {noMessagesLabel}
                    </div>
                  )}
                </div>
                {effectiveTrailingContent == null ? null : (
                  <div {...stylex.props(viewStyles.shrink0)} data-conversation-trailing-content="">
                    {effectiveTrailingContent}
                  </div>
                )}
              </div>
            </ContainerQueryProvider>
          </SessionImagePreviewContext.Provider>
        </SessionChatActionContext.Provider>
      );
    }

    // Keyed rows in list order: the leading row, the conversation, the activity
    // row, and attachment preparation/action errors.
    const listRows = [
      leadingContent == null ? null : (
        <div key={LEADING_ROW_KEY} data-conversation-leading-content="">
          {leadingContent}
        </div>
      ),
      ...virtualRows.map((row, rowIndex) => {
        if (row.type === 'local-user') {
          return <div key={row.key}>{row.content}</div>;
        }
        if (row.type === 'placeholder') {
          return <TurnPlaceholderRow key={row.key} row={row.item.row} />;
        }
        if (row.type === 'standard') {
          // Standard rows are only ever system or user messages
          // (assistant turns are flattened into `assistant` rows below),
          // so they carry no per-turn file diffs or last-assistant
          // quick actions.
          return (
            <MessageSelectionRow
              key={row.key}
              id={row.item.type === 'message' ? row.item.message.id : undefined}
              first
            >
              <ChatItem
                item={row.item}
                renderMessageRow={renderMessageRow}
                noMessagesLabel={noMessagesLabel}
                emptyState={emptyState}
              />
            </MessageSelectionRow>
          );
        }

        const canForkAssistantMessage =
          row.item.message.finished === true &&
          row.messageIndex > lastAgentSwitchedTurnIndex &&
          (row.item.message.id === lastCompletedAssistantMessageId ||
            Boolean(row.item.message.acpTurnId));
        const fileDiffOverride =
          messageFileDiffEntriesByTurn === undefined
            ? undefined
            : (messageFileDiffEntriesByTurn[row.item.message.id] ?? EMPTY_EDITED_FILE_ENTRIES);
        return (
          <MessageSelectionRow
            key={row.key}
            id={row.item.message.id}
            first={virtualRows[rowIndex - 1]?.messageIndex !== row.messageIndex}
          >
            <AssistantChatItem
              row={row}
              fileDiffOverride={fileDiffOverride}
              assistantActions={resolveAssistantMessageActions(
                row.item.message.id,
                assistantActionsMessageId,
                assistantActions
              )}
              onFork={canForkAssistantMessage ? onForkLastAssistant : undefined}
              forkWorktreeAvailability={forkWorktreeAvailability}
              onForkWorktreeMenuOpen={onForkWorktreeMenuOpen}
              isForking={forkingAssistantMessageId === row.item.message.id}
              onFileDiffClick={onFileDiffClick}
              onFilePathClick={onFilePathClick}
              onGroupExpandedChange={handleAssistantGroupExpandedChange}
              onWorkedGroupExpandedChange={handleAssistantWorkedGroupExpandedChange}
              onCoordinatorReadGroupExpandedChange={handleCoordinatorReadGroupExpandedChange}
              onCoordinatorBubbleToggleRead={
                coordinatorToggleBubbleRead ? handleCoordinatorBubbleToggleRead : undefined
              }
              isTurnHovered={hoveredAssistantMessageId === row.item.message.id}
              onTurnHoverChange={handleAssistantTurnHoverChange}
              isLatestTurn={row.item.message.id === lastAssistantMessageId}
              conversationFontSize={conversationFontSize}
              shimmerGroupHeader={row.key === liveGroupHeaderRowKey}
              liveStatus={row.key === liveStatusRowKey ? liveTurnStatus : null}
              liveStatusFollowsSurface={
                row.key === liveStatusRowKey &&
                assistantRowPaintsSurface(
                  row.content.kind === 'footer' || row.content.kind === 'subagent_tasks'
                    ? virtualRows[rowIndex - 1]
                    : row
                )
              }
            />
          </MessageSelectionRow>
        );
      }),
      hasActivityRow ? (
        <div
          key={AGENT_ACTIVITY_ROW_KEY}
          {...stylex.props(viewStyles.shrink0Pt1)}
          data-agent-activity-row-spacer=""
        >
          {coordinatorBubbles && activeCoordinatorStatus ? (
            <CoordinatorWorkingRow
              label={activeCoordinatorStatus.label}
              tone={activeCoordinatorStatus.tone}
              conversationFontSize={conversationFontSize}
            />
          ) : (
            <AgentActivityRow
              label={agentActivityLabel!}
              tone={agentActivityTone}
              shimmer={agentActivityShimmer}
              message={liveAgentActivityMessage}
              conversationFontSize={conversationFontSize}
            />
          )}
        </div>
      ) : null,
      effectiveTrailingContent == null ? null : (
        <div key={TRAILING_ROW_KEY} data-conversation-trailing-content="">
          {effectiveTrailingContent}
        </div>
      ),
    ].filter((row): row is ReactElement => row != null);

    return (
      <CoordinatorStreamLatestBubbleContext.Provider value={latestCoordinatorBubbleByTaskId}>
        <CoordinatorSupersededCardsContext.Provider value={supersededCoordinatorCardKeys}>
          <CoordinatorUserReactionsContext.Provider value={coordinatorUserReactions}>
            <SessionChatActionContext.Provider value={chatActionContextValue}>
              <SessionImagePreviewContext.Provider value={imagePreviewContextValue}>
                <LiveTurnContext.Provider value={liveTurnContextValue}>
                  <QueuedUserTurnIdsContext.Provider value={queuedBehindActiveTurnIds}>
                    <QuoteSourceNavigatorProvider
                      navigator={navigateToQuoteSource}
                      expandedTarget={quoteExpandedTarget}
                    >
                      <ContainerQueryProvider
                        ref={scrollRootRef}
                        {...withClassName(stylex.props(viewStyles.streamRoot, xstyle), className)}
                      >
                        <NativeSelectionRowsContext.Provider value={nativeSelectionRows}>
                          <EngineConversationScroller
                            sessionId={sessionId}
                            rows={listRows}
                            rowMeta={engineRowMeta}
                            item={ConversationVirtualRow}
                            keepMounted={nativeTextSelection.keepMounted}
                            initialWindowReady={initialWindowReady}
                            hidden={!isVisible}
                            entryAnchor={entryAnchor}
                            suppressAutoScrollRef={autoScrollSuppressedRef}
                            onAtBottomChange={onAtBottomChange}
                            onScroll={handleStreamScroll}
                            onStateChange={handleListStateChange}
                            layoutKey={String(conversationFontSize)}
                            // Keep x overflow explicit: overflow-y:auto otherwise computes
                            // the untouched x axis to auto too, letting any wide row pan the
                            // entire conversation instead of its own nested scroller.
                            // Mobile session page floats a frosted header over the list;
                            // `--conversation-top-inset` (set by session-detail's mobile
                            // branch) pads the scroll content so the first message clears the
                            // header at rest while later content scrolls under it and blurs.
                            // Unset elsewhere → falls back to py-6's 1.5rem, a no-op.
                            viewportClassName={cn(
                              'chat-scrollbar',
                              stylex.props(viewStyles.conversationViewport).className
                            )}
                            viewportStyle={CONVERSATION_VIEWPORT_STYLE}
                            trailing={<MessageSelectionOverlay />}
                            // Pre-render extra items outside the viewport to reduce blank areas
                            // during fast scrolling (especially on mobile). This is 4x Virtua's
                            // default (200px) — generous, but deliberately not the previous 2000px:
                            // an oversized buffer keeps a huge set of still-resizing rows mounted,
                            // which widens the window where Virtua's offsets are mid-recompute and
                            // rows can transiently overlap. 800 keeps ~2 viewports of headroom.
                            bufferSize={CONVERSATION_OVERSCAN}
                            handleRef={listRef}
                          />
                        </NativeSelectionRowsContext.Provider>
                        {/* Top fade into the bg-background canvas above (desktop only),
                          hinting that the conversation continues past the top edge. */}
                        {!isMobile && isScrolledFromTop ? (
                          <div {...stylex.props(viewStyles.topFade)} />
                        ) : null}
                        {activeStickyEntry ? (
                          <div
                            data-sticky-work-group-header=""
                            data-sticky-work-group-kind={activeStickyEntry.row.content.kind}
                            data-sticky-work-group-key={activeStickyEntry.group.rowKey}
                            {...stylex.props(viewStyles.stickyWorkGroupClip)}
                            style={
                              scrollbarInsetPx > 0 ? { right: `${scrollbarInsetPx}px` } : undefined
                            }
                          >
                            <div
                              ref={stickyInnerRef}
                              {...stylex.props(viewStyles.stickyWorkGroupInner)}
                            >
                              <div
                                ref={stickySurfaceRef}
                                {...stylex.props(viewStyles.stickyWorkGroupSurface)}
                              >
                                <ConversationColumn>
                                  <div {...stylex.props(viewStyles.turnShell)}>
                                    <div
                                      {...stylex.props(
                                        viewStyles.turnProse,
                                        viewStyles.turnProseMuted
                                      )}
                                      style={conversationTextFontSizeStyle(conversationFontSize)}
                                    >
                                      {activeStickyEntry.row.content.kind ===
                                      'worked_group_header' ? (
                                        <WorkedGroupHeader
                                          id={activeStickyEntry.headerId}
                                          durationMs={activeStickyEntry.row.content.durationMs}
                                          expanded
                                          isLive={activeStickyEntry.row.content.isLive}
                                          sticky
                                          onExpandedChange={() =>
                                            handleStickyCollapse(
                                              activeStickyEntry.group,
                                              activeStickyEntry.row,
                                              activeStickyEntry.headerId
                                            )
                                          }
                                        />
                                      ) : activeStickyEntry.row.content.kind ===
                                        'activity_group_header' ? (
                                        <ActivityGroupHeader
                                          id={activeStickyEntry.headerId}
                                          summary={activeStickyEntry.row.content.block.summary}
                                          expanded
                                          sticky
                                          onExpandedChange={() =>
                                            handleStickyCollapse(
                                              activeStickyEntry.group,
                                              activeStickyEntry.row,
                                              activeStickyEntry.headerId
                                            )
                                          }
                                        />
                                      ) : null}
                                    </div>
                                  </div>
                                </ConversationColumn>
                              </div>
                              <div
                                aria-hidden="true"
                                {...stylex.props(viewStyles.stickyWorkGroupFade)}
                              />
                            </div>
                          </div>
                        ) : null}
                        {/* Bottom fade into the same canvas over the last 40px above the
                          info bar (desktop only): more conversation below. */}
                        {!isMobile && hasContentBelow ? (
                          <div
                            data-conversation-bottom-fade=""
                            {...stylex.props(viewStyles.bottomFade)}
                          />
                        ) : null}
                        {/* Round outline. Its visual layer portals to the full-page overlay
                          when supplied, so composer growth cannot move its centre. It is
                          never a Virtua row or a child of the viewport: sticky scroll
                          takes the content element from that div's `firstElementChild`.
                          Touch has no hover, so mobile is excluded rather than shipped
                          without its preview card. */}
                        {isMobile || !showOutlineRail ? null : (
                          <ConversationOutlineRail
                            entries={outlineEntries}
                            activeIndex={activeOutlineIndex}
                            onJumpToRound={handleOutlineJump}
                            onPreviewRound={handleOutlinePreview}
                            overlayRoot={outlineOverlayRoot}
                            enableArrivalIntent
                          />
                        )}
                        {showScrollToLatest && !isSticky && (
                          /* Full-bleed overlay; ConversationColumn carries the shared
                           horizontal gutter so the button lines up with the composer. */
                          <div {...stylex.props(viewStyles.scrollToLatestOverlay)}>
                            <ConversationColumn
                              className={stylex.props(viewStyles.justifyEnd).className}
                            >
                              <Button
                                variant="secondary"
                                icon
                                data-scroll-to-latest=""
                                xstyle={[
                                  stylex.defaultMarker(),
                                  viewStyles.scrollLatest,
                                  resolvedTheme === 'dark' && viewStyles.scrollLatestDark,
                                ]}
                                onClick={scrollToBottom}
                                aria-label={t('sessions.scrollToLatest')}
                              >
                                {isScrollToLatestWorking ? (
                                  <Spinner
                                    {...stylex.props(
                                      scrollToLatestStyles.icon,
                                      scrollToLatestStyles.workingSpinner
                                    )}
                                    aria-hidden="true"
                                  />
                                ) : null}
                                <ArrowDown
                                  {...stylex.props(
                                    scrollToLatestStyles.icon,
                                    isScrollToLatestWorking && scrollToLatestStyles.workingArrow
                                  )}
                                  aria-hidden="true"
                                />
                              </Button>
                            </ConversationColumn>
                          </div>
                        )}
                        <ImagePreviewDialog
                          open={
                            findSessionImageGalleryEntryIndex(
                              activeGalleryEntries,
                              activeImageKey
                            ) !== -1
                          }
                          onOpenChange={(open) => {
                            if (!open) {
                              setActiveImageKey(null);
                            }
                          }}
                          activeImageKey={activeImageKey}
                          onActiveImageKeyChange={setActiveImageKey}
                          entries={activeGalleryEntries}
                          onAnnotateImage={onAnnotateImage}
                          portalAnchorRef={scrollRootRef}
                        />
                      </ContainerQueryProvider>
                    </QuoteSourceNavigatorProvider>
                  </QueuedUserTurnIdsContext.Provider>
                </LiveTurnContext.Provider>
              </SessionImagePreviewContext.Provider>
            </SessionChatActionContext.Provider>
          </CoordinatorUserReactionsContext.Provider>
        </CoordinatorSupersededCardsContext.Provider>
      </CoordinatorStreamLatestBubbleContext.Provider>
    );
  }
);

SessionChatStreamView.displayName = 'SessionChatStreamView';

export const MessageRowView = memo(function MessageRowView({
  message,
  sessionId,
  user,
  showSenderIdentity = false,
  onNavigateSession,
  onEdit,
  onResendUndelivered,
  capacityRetry,
  conversationFontSize = DEFAULT_CONVERSATION_FONT_SIZE,
  editMentionContext,
}: {
  message: SessionHistoryParsed;
  sessionId: SessionId;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
  onEdit?: (message: SessionHistoryParsed, edit: UserMessageEditSubmission) => Promise<boolean>;
  onResendUndelivered?: (userTurnId: string, inputBlocks: SessionInputBlock[]) => Promise<boolean>;
  capacityRetry?: CapacityRetryControl;
  user?: SessionChatUser;
  showSenderIdentity?: boolean;
  conversationFontSize?: ConversationFontSize;
  editMentionContext?: UserMessageEditMentionContext;
}) {
  const { i18n } = useTranslation();
  const timestampLabel = formatConversationTimestamp(message.timestamp, {
    locale: toIntlLocale(i18n?.resolvedLanguage ?? i18n?.language),
  });
  const hasWideContent = message.items.some((entry) => {
    if (entry.type === 'tool_call') {
      return Boolean(entry.content?.some((block) => block.type === 'diff'));
    }
    return false;
  });

  if (message.role === 'system') {
    return (
      <SystemMessageRowView
        message={message}
        sessionId={sessionId}
        onNavigateSession={onNavigateSession}
        capacityRetry={capacityRetry}
      />
    );
  }

  if (message.role === 'user') {
    return (
      <UserMessageRowView
        message={message}
        sessionId={sessionId}
        user={user}
        showSenderIdentity={showSenderIdentity}
        timestampLabel={timestampLabel}
        hasWideContent={hasWideContent}
        conversationFontSize={conversationFontSize}
        onNavigateSession={onNavigateSession}
        onEdit={onEdit}
        onResendUndelivered={onResendUndelivered}
        editMentionContext={editMentionContext}
      />
    );
  }

  // Assistant turns are rendered by `AssistantChatItem` (the `assistant` virtual
  // rows), never through `renderMessageRow`/`MessageRowView`, so a standard row
  // is only ever a system or user message.
  return null;
});

/**
 * Renders system messages (e.g., system notices like resume_from_external_chat_history)
 */
const SystemMessageRowView = ({
  message,
  sessionId,
  onNavigateSession,
  capacityRetry,
}: {
  message: SessionHistoryParsed;
  sessionId: SessionId;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
  capacityRetry?: CapacityRetryControl;
}) => (
  <SystemMessageRowContent
    message={message}
    sessionId={sessionId}
    onNavigateSession={onNavigateSession}
    capacityRetry={capacityRetry}
  />
);

const SystemMessageRowContent = ({
  message,
  sessionId,
  onNavigateSession,
  capacityRetry,
}: {
  message: SessionHistoryParsed;
  sessionId: SessionId;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
  capacityRetry?: CapacityRetryControl;
}) => {
  const coordinator = useCoordinatorConversation();
  const coordinatorProgressGroup = coordinator
    ? getCoordinatorOperationProgressGroup(message)
    : null;
  if (coordinator && coordinatorProgressGroup) {
    return (
      <CoordinatorDispatchedSessionList
        cards={coordinatorProgressGroup.cards}
        kind={coordinatorProgressGroup.kind}
        onOpenTask={coordinator.openTask}
        onNavigateSession={onNavigateSession}
      />
    );
  }
  const progressGroup = coordinator ? null : getOperationProgressGroup(message);
  if (progressGroup) {
    return (
      <CreatedSessionList
        cards={progressGroup.cards}
        kind={progressGroup.kind}
        onNavigateSession={onNavigateSession}
      />
    );
  }
  const systemItems = message.items.flatMap((item, itemIndex) =>
    shouldRenderSystemRowItem(item) &&
    hasVisibleOperationContent(item) &&
    !(
      coordinator &&
      (item.type === 'operation_completion' || item.type === 'operation_completion_batch')
    )
      ? [{ item, itemIndex }]
      : []
  );

  if (systemItems.length === 0) {
    return null;
  }

  return (
    <div {...stylex.props(viewStyles.columnGap2)}>
      {systemItems.map(({ item, itemIndex }) =>
        item.type === 'system_notice' && item.name === 'agent_role_proposal' && item.meta ? (
          <AgentRoleProposalNotice
            key={`role-proposal-${itemIndex}`}
            meta={item.meta as AgentRoleProposalMeta}
            sessionId={sessionId}
            entryId={message.id}
            itemIndex={itemIndex}
          />
        ) : item.type === 'system_notice' && item.name === 'schedule_proposal' && item.meta ? (
          <ScheduleProposalNotice
            key={`schedule-proposal-${itemIndex}`}
            meta={item.meta as ScheduleProposalMeta}
            sessionId={sessionId}
            entryId={message.id}
            itemIndex={itemIndex}
          />
        ) : item.type === 'system_notice' && item.name === 'schedule_edit_proposal' && item.meta ? (
          <ScheduleEditProposalNotice
            key={`schedule-edit-proposal-${itemIndex}`}
            meta={item.meta as ScheduleEditProposalMeta}
            sessionId={sessionId}
            entryId={message.id}
            itemIndex={itemIndex}
          />
        ) : item.type === 'system_notice' ? (
          <SystemNoticeView
            key={`${item.name}-${itemIndex}`}
            notice={item}
            entryId={message.id}
            sessionId={sessionId}
            onNavigateSession={onNavigateSession}
            capacityRetry={capacityRetry}
          />
        ) : item.type === 'worktree_script' ? (
          <WorktreeScriptNoticeView
            key={`worktree-script-${item.phase}-${itemIndex}`}
            script={item}
          />
        ) : item.type === 'operation_completion_batch' ? (
          <OperationCompletionBatchView
            key={item.batchId}
            batch={item}
            onNavigateSession={onNavigateSession}
          />
        ) : item.type === 'operation_progress' ? (
          coordinator ? (
            <CoordinatorDispatchedSessionList
              key={item.operationId}
              kind={getOperationProgressGroupKind(item.operationKind)}
              cards={item.items.map((target) => ({
                sessionId: target.target.sessionId,
                fallbackTitle: target.label,
                status: target.status,
              }))}
              onOpenTask={coordinator.openTask}
              onNavigateSession={onNavigateSession}
            />
          ) : (
            <CreatedSessionList
              key={item.operationId}
              kind={getOperationProgressGroupKind(item.operationKind)}
              cards={item.items.map((target) => ({
                sessionId: target.target.sessionId,
                fallbackTitle: target.label,
                status: target.status,
              }))}
              onNavigateSession={onNavigateSession}
            />
          )
        ) : (
          <OperationCompletionView
            key={`${item.deliveryId}-${itemIndex}`}
            completion={item}
            onNavigateSession={onNavigateSession}
          />
        )
      )}
    </div>
  );
};

const OperationCompletionBatchView = ({
  batch,
  onNavigateSession,
}: {
  batch: Extract<MessageContent, { type: 'operation_completion_batch' }>;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
}) => {
  const { t } = useTranslation();
  if (!hasVisibleOperationContent(batch)) return null;
  return (
    <div {...stylex.props(viewStyles.columnGap1_5)}>
      <div>
        {t(
          batch.deliveryStatus === 'unknown'
            ? 'orchestration.batchResultsUnknown'
            : 'orchestration.batchResults',
          {
            defaultValue:
              batch.deliveryStatus === 'unknown'
                ? '{{count}} task results saved; model delivery is uncertain'
                : '{{count}} completed task results',
            count: batch.memberCount,
          }
        )}
      </div>
      {(batch.members ?? []).filter(hasVisibleOperationContent).map((member) => (
        <OperationCompletionView
          key={member.deliveryId}
          completion={member}
          onNavigateSession={onNavigateSession}
        />
      ))}
    </div>
  );
};

const OperationCompletionView = ({
  completion,
  onNavigateSession,
}: {
  completion: Extract<MessageContent, { type: 'operation_completion' }>;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
}) => {
  const { t } = useTranslation();
  if (!hasVisibleOperationContent(completion)) return null;
  const targetCards = getOperationCompletionItems(completion);
  // Progress suppresses duplicate cards, but the summary still counts every result.
  const results =
    completion.completion.type === 'result'
      ? completion.completion.value.items
      : completion.completion.type === 'cancelled'
        ? (completion.completion.partial?.items ?? [])
        : [];
  const failed = results.filter((item) => item.status === 'failed').length;
  const cancelled = results.filter((item) => item.status === 'cancelled').length;
  const succeeded = results.filter((item) => item.status === 'succeeded').length;
  const failedCompletion =
    completion.completion.type === 'error' ||
    (completion.completion.type === 'result' && failed > 0 && failed === results.length);
  const cancelledCompletion =
    completion.completion.type === 'cancelled' ||
    (completion.completion.type === 'result' && cancelled > 0 && cancelled === results.length);
  const partialCompletion = !failedCompletion && !cancelledCompletion && failed + cancelled > 0;
  const StatusIcon =
    failedCompletion || failed > 0 ? AlertCircle : cancelledCompletion ? Circle : CheckCircle2;
  const createsSessions =
    completion.operationKind === 'session_create' ||
    completion.operationKind === 'session_create_many';
  const cards = targetCards.flatMap((item) =>
    item.target
      ? [
          {
            sessionId: item.target.sessionId,
            fallbackTitle: item.label,
            status: item.status === 'active' ? ('running' as const) : item.status,
            // The reply preview (or the failure) says what happened at a glance;
            // the card itself opens the Session for the rest.
            reply: item.status === 'succeeded' ? item.output?.text : undefined,
            error: item.status === 'failed' ? item.error.message : undefined,
            detail:
              item.status === 'succeeded'
                ? summarizeOperationOutput(item.output?.text)
                : item.status === 'failed'
                  ? item.error.message
                  : undefined,
          },
        ]
      : []
  );
  const untargetedProblems = targetCards.flatMap((item) =>
    !item.target && (item.status === 'failed' || item.status === 'cancelled')
      ? [
          {
            label: item.label,
            message:
              item.status === 'failed'
                ? item.error.message
                : t('sessions.openedBy.status.cancelled', 'Cancelled'),
          },
        ]
      : []
  );
  // The status card carries only what the cards cannot: a whole-Operation
  // failure, cancellation or mixed outcomes, or targetless problems.
  const showStatusCard =
    failedCompletion || cancelledCompletion || partialCompletion || untargetedProblems.length > 0;

  return (
    <div
      {...stylex.props(viewStyles.columnGap2)}
      data-operation-completion={completion.operationKind}
    >
      {createsSessions ? (
        <CreatedSessionList cards={cards} onNavigateSession={onNavigateSession} />
      ) : (
        cards.map((card) => (
          // A message Operation reads from the sender's side: the target replied.
          <OperationReplyCard
            key={card.sessionId}
            sessionId={card.sessionId}
            fallbackTitle={card.fallbackTitle}
            onNavigateSession={onNavigateSession}
            {...(card.status === 'succeeded'
              ? { status: 'succeeded' as const, reply: card.reply }
              : card.status === 'failed'
                ? { status: 'failed' as const, error: card.error ?? '' }
                : card.status === 'cancelled'
                  ? { status: 'cancelled' as const }
                  : { status: 'running' as const })}
          />
        ))
      )}
      {showStatusCard ? (
        <div
          {...stylex.props(activityTypography.body, viewStyles.operationStatusCard)}
          title={completion.operationId}
        >
          <StatusIcon
            {...stylex.props(
              viewStyles.iconMd,
              failedCompletion || failed > 0 ? viewStyles.destructive : viewStyles.mutedForeground
            )}
            aria-hidden="true"
          />
          <div {...stylex.props(viewStyles.fillInline)}>
            <div {...stylex.props(viewStyles.fontMedium, viewStyles.foreground)}>
              {t(
                failedCompletion
                  ? 'orchestration.operationFailed'
                  : cancelledCompletion
                    ? 'orchestration.operationCancelled'
                    : partialCompletion
                      ? 'orchestration.operationPartialResult'
                      : 'orchestration.operationCompleted',
                { succeeded, failed, cancelled }
              )}
            </div>
            {completion.completion.type === 'error' ? (
              <div
                {...stylex.props(
                  activityTypography.footnote,
                  viewStyles.mtHalf,
                  viewStyles.breakWords,
                  viewStyles.mutedForeground
                )}
              >
                {completion.completion.error.message}
              </div>
            ) : null}
            {untargetedProblems.map((problem, index) => (
              <div
                key={`${problem.label ?? 'item'}-${index}`}
                {...stylex.props(
                  activityTypography.footnote,
                  viewStyles.mtHalf,
                  viewStyles.breakWords,
                  viewStyles.mutedForeground
                )}
              >
                {problem.label ? `${problem.label}: ${problem.message}` : problem.message}
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
};

const DashedNoticeRule = () => (
  <div
    {...stylex.props(viewStyles.dashedNoticeRule)}
    style={{
      backgroundImage:
        'repeating-linear-gradient(to right, hsl(var(--border)) 0 4px, transparent 4px 7px)',
    }}
  />
);

const NOTICE_DARK_SCOPE =
  ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))';

const noticeStyles = stylex.create({
  warningAccent: {
    color: {
      default: 'var(--color-amber-600)',
      [NOTICE_DARK_SCOPE]: 'var(--color-amber-400)',
    },
  },
  // One header row: glyph, label, and at most one trailing owner (retry or
  // copy). `alignItems: center` keeps the 14px glyph on the label's optical
  // line instead of relying on a hand-tuned top margin.
  header: {
    display: 'flex',
    alignItems: 'center',
    columnGap: space[2],
    paddingInline: space[3],
    paddingTop: space[2],
    paddingBottom: space[1],
  },
  headerOnly: {
    paddingBottom: space[3],
  },
  label: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    minWidth: 0,
    fontSize: textScale.subheadlineSize,
    lineHeight: textScale.subheadlineLeading,
    fontWeight: 500,
  },
  trailing: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[1],
  },
  detail: {
    minWidth: 0,
    paddingInline: space[3],
    paddingBottom: space[3],
  },
  // The follow-up row brings its own hairline and top padding, so the detail
  // above it closes with the same space[2] the row opens with.
  detailBeforeAfterDetail: {
    paddingBottom: space[2],
  },
  detailText: {
    display: 'block',
    minWidth: 0,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    fontSize: textScale.subheadlineSize,
    lineHeight: textScale.bodyLeading,
    color: 'hsl(var(--muted-foreground))',
  },
  footer: {
    paddingInline: space[3],
    paddingBottom: space[3],
  },
  // Its own block under the detail, not a header flex child: inside the header
  // it took the full row width and squeezed the label into a one-glyph column.
  afterDetail: {
    minWidth: 0,
    paddingInline: space[3],
    paddingBottom: space[3],
  },
});

/**
 * The one banner an agent notice takes, whatever its tone.
 *
 * A soft well, not an outlined alert: every other surface in the conversation
 * is a fill without a border, and a hairline ring made the notice read as
 * chrome dropped on top of the prose. The body starts at the well's leading
 * edge, under the glyph, so agent text is not pushed into a narrower column.
 *
 * Always open and the full width of the column. A notice is a short aside, so
 * hiding it behind a disclosure asked for a click to read two lines, and a
 * fit-content card left a ragged right edge against the column's otherwise
 * straight rail.
 *
 * Tone is carried by the glyph and the label: amber is warning and red is
 * failure, by convention, over a ~4.5% fill that stays out of the way.
 */
export const AgentNoticeBanner = ({
  tone,
  label,
  detail,
  action,
  footer,
  afterDetail,
}: {
  tone: 'error' | 'warning' | 'muted';
  label: string;
  detail?: string;
  action?: ReactNode;
  footer?: ReactNode;
  /** A full-width row under the detail, for a follow-up action the detail explains. */
  afterDetail?: ReactNode;
}) => {
  // Error is a cross, warning a triangle, muted an info circle — an octagon
  // with an exclamation inside still read as "notice" at 14px.
  const Icon = tone === 'error' ? CircleX : tone === 'warning' ? TriangleAlert : AlertCircle;

  // `--status-warning` resolves to a brown (24.9 58.9% 41%) in this theme and
  // reads as neither warning nor anything else at 14px, so warning uses amber —
  // the convention; failure keeps the semantic `--destructive`.
  const accentStyle =
    tone === 'error'
      ? viewStyles.destructive
      : tone === 'warning'
        ? noticeStyles.warningAccent
        : viewStyles.mutedForeground;

  // The tone only tints the well. There is no ring: a notice sits in the
  // conversation as a block of the same material as a user bubble or code
  // block, not as a bordered component.
  const toneColor =
    tone === 'error'
      ? 'hsl(var(--destructive))'
      : tone === 'warning'
        ? 'rgb(245 158 11)'
        : 'hsl(var(--muted-foreground))';
  const fillColor = `color-mix(in srgb, ${toneColor} 4.5%, transparent)`;
  // Only lift copy into the header when it would be the sole trailing control.
  // A capacity retry action already owns that edge, and moving copy beside it
  // wraps a short title into a tall column on phones.
  const copyRidesHeader = !action;
  const headerTrailing = action ?? (copyRidesHeader ? footer : undefined);
  const bodyFooter = copyRidesHeader ? null : footer;
  const hasBody = Boolean(detail || afterDetail || bodyFooter);

  return (
    <div style={{ background: fillColor }} {...stylex.props(viewStyles.noticeFrame)}>
      <div {...stylex.props(noticeStyles.header, !hasBody && noticeStyles.headerOnly)}>
        <Icon {...stylex.props(viewStyles.iconSm, accentStyle)} aria-hidden="true" />
        <span {...stylex.props(noticeStyles.label, accentStyle)}>{label}</span>
        {headerTrailing ? (
          <div {...stylex.props(noticeStyles.trailing)}>{headerTrailing}</div>
        ) : null}
      </div>
      {detail ? (
        <div
          {...stylex.props(
            noticeStyles.detail,
            afterDetail ? noticeStyles.detailBeforeAfterDetail : null
          )}
        >
          <span {...stylex.props(noticeStyles.detailText)} data-text-selectable>
            {detail}
          </span>
        </div>
      ) : null}
      {afterDetail ? <div {...stylex.props(noticeStyles.afterDetail)}>{afterDetail}</div> : null}
      {bodyFooter ? <div {...stylex.props(noticeStyles.footer)}>{bodyFooter}</div> : null}
    </div>
  );
};

function InlineNoticeDividerRow({
  message,
  isAgentSwitched = false,
}: {
  message: string;
  isAgentSwitched?: boolean;
}) {
  return (
    <div
      {...stylex.props(viewStyles.noticeInlineRow)}
      {...(isAgentSwitched ? { 'data-agent-switched-notice': '' } : {})}
    >
      <div {...stylex.props(viewStyles.noticeDivider)} />
      <span {...stylex.props(activityTypography.footnote, viewStyles.mutedForeground)}>
        {message}
      </span>
      <div {...stylex.props(viewStyles.noticeDivider)} />
    </div>
  );
}

const SystemNoticeView = ({
  notice,
  entryId,
  sessionId,
  onNavigateSession,
  capacityRetry,
  inTurn = false,
}: {
  notice: Extract<MessageContent, { type: 'system_notice' }>;
  entryId: string;
  sessionId: SessionId;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
  capacityRetry?: CapacityRetryControl;
  /**
   * The notice was folded onto the turn that emitted it, so it is already on
   * the turn's content rail. A system ROW indents itself to sit apart from the
   * conversation; inside a turn that same indent is just a broken left edge.
   */
  inTurn?: boolean;
}) => {
  const { t } = useTranslation();

  switch (notice.name) {
    case 'chat_failed':
      return (
        <ChatFailedNoticeView
          notice={notice}
          entryId={entryId}
          sessionId={sessionId}
          capacityRetry={capacityRetry}
          inTurn={inTurn}
        />
      );
    case 'agent_warning':
      return <AgentWarningNoticeView notice={notice} sessionId={sessionId} inTurn={inTurn} />;
    case 'agent_switched': {
      const switchMeta = notice.meta as AgentSwitchedMeta | undefined;
      const fromLabel = switchMeta?.fromAgentName || switchMeta?.fromAgentType;
      const toLabel = switchMeta?.toAgentName || switchMeta?.toAgentType;
      let switchMessage =
        fromLabel && toLabel
          ? t('sessions.systemNotices.agentSwitched.message', 'Switched agent: {{from}} → {{to}}', {
              from: fromLabel,
              to: toLabel,
            })
          : toLabel
            ? t('sessions.systemNotices.agentSwitched.messageToOnly', 'Switched agent to {{to}}', {
                to: toLabel,
              })
            : t('sessions.systemNotices.agentSwitched.messageFallback', 'Switched agent');
      if (switchMeta?.truncated) {
        switchMessage += ` ${t(
          'sessions.systemNotices.agentSwitched.truncatedSuffix',
          '(Earlier history summarized/truncated due to length)'
        )}`;
      }
      return <InlineNoticeDividerRow message={switchMessage} isAgentSwitched />;
    }
    case 'resume_from_external_chat_history':
      break;
    case 'session_fork_origin': {
      const meta = notice.meta as
        | { sourceSessionId: SessionId; sourceTurnId: string; sourceTitle: string }
        | undefined;
      if (!meta) return null;
      return (
        <div
          {...stylex.props(
            activityTypography.footnote,
            viewStyles.noticeRow,
            viewStyles.mutedForeground75
          )}
        >
          <DashedNoticeRule />
          {/* min-w-0 on the wrapper + truncate on the button: a long source
              title ellipsizes inside the column instead of pushing past it and
              clipping at the pane edge. Truncation must live on the button —
              on the wrapper the whole button is one atomic inline box, so the
              ellipsis would replace the entire title. */}
          <span {...stylex.props(viewStyles.noticeSourceRow)}>
            <span {...stylex.props(viewStyles.noticeSourcePrefix)}>
              {t('sessions.systemNotices.forkOrigin.prefix', 'This conversation was forked from')}
            </span>
            <button
              type="button"
              title={meta.sourceTitle}
              {...stylex.props(viewStyles.noticeSourceButton)}
              onClick={() => onNavigateSession?.({ sessionId: meta.sourceSessionId })}
            >
              {meta.sourceTitle}
            </button>
          </span>
          <DashedNoticeRule />
        </div>
      );
    }
    default:
      return null;
  }

  const meta = notice.meta as { truncated?: boolean } | undefined;

  // Build the main message
  let mainMessage = t(
    'sessions.systemNotices.resumeFromExternalChatHistory.message',
    'Resuming conversation from chat history. Some context may be limited.'
  );

  // Add suffix if truncated
  if (meta?.truncated) {
    mainMessage += ` ${t(
      'sessions.systemNotices.resumeFromExternalChatHistory.truncatedSuffix',
      '(History truncated due to length)'
    )}`;
  }

  return <InlineNoticeDividerRow message={mainMessage} />;
};

/**
 * Renders a chat_failed system notice as an error message
 */
const ChatFailedNoticeView = ({
  notice,
  entryId,
  sessionId,
  capacityRetry,
  inTurn = false,
}: {
  notice: Extract<MessageContent, { type: 'system_notice' }>;
  entryId: string;
  sessionId: SessionId;
  capacityRetry?: CapacityRetryControl;
  inTurn?: boolean;
}) => {
  const { t } = useTranslation();
  const sessionMeta = useAtomValue(sessionMetaAtomFamily(getSessionRoomId(sessionId)));
  const agentConfig = useAtomValue(getAgentMetaByIdAtomFamily(sessionMeta?.agentConfigId));
  const sessionLaunch = getSessionLaunchConfigLegacyFields(sessionMeta);
  const sessionMachineMeta = useAtomValue(getMachineMetaByIdAtomFamily(sessionMeta?.machineId));
  // The ACP `authenticate` exchange runs entirely on the daemon, so a machine
  // that predates it answers "Authentication is not supported": offering a
  // sign-in button there would only ever fail. Builtin providers keep their
  // long-standing login flow and need no negotiation.
  const canAuthenticateSessionAgent =
    !!sessionMeta &&
    supportsAuthenticationWhenRequired({
      cliType: sessionMeta.cliType,
      agentType: sessionMeta.agentType,
    }) &&
    (!usesAcpProtocolAuthentication(sessionMeta.cliType, sessionMeta.agentType) ||
      machineSupportsAcpProtocolAuthentication(sessionMachineMeta));

  const meta = notice.meta as
    | {
        reason?: string;
        code?: ChatFailedCode;
        message?: string;
      }
    | undefined;

  const diagnosticCopy = getChatFailedDiagnosticCopy(meta?.code, meta?.message);

  // Map reason codes to user-friendly messages
  const getReasonMessage = (reason?: string): string => {
    if (diagnosticCopy) {
      return t(diagnosticCopy.titleKey, diagnosticCopy.title);
    }
    switch (reason) {
      case 'session_archived':
        return t('sessions.systemNotices.chatFailed.sessionArchived', 'Session is archived');
      case 'agent_type_mismatch':
        return t(
          'sessions.systemNotices.chatFailed.agentTypeMismatch',
          'Agent type mismatch - cannot resume with different agent'
        );
      case 'session_init_failed':
        return t(
          'sessions.systemNotices.chatFailed.sessionInitFailed',
          'Session initialization failed'
        );
      case 'session_restore_failed':
        return t(
          'sessions.systemNotices.chatFailed.sessionRestoreFailed',
          'Failed to restore session'
        );
      case 'session_not_found':
        return t('sessions.systemNotices.chatFailed.sessionNotFound', 'Session not found');
      case 'acp_not_ready':
        return t(
          'sessions.systemNotices.chatFailed.acpNotReady',
          'Agent session was not ready. Please try again.'
        );
      case 'agent_disconnected':
        return t(
          'sessions.systemNotices.chatFailed.agentDisconnected',
          'Agent disconnected unexpectedly'
        );
      case 'agent_no_output':
        return t(
          'sessions.systemNotices.chatFailed.agentNoOutput',
          'The agent ended the turn without producing any output — you can retry your message'
        );
      case 'turn_pre_prompt_failed':
        return t(
          'sessions.systemNotices.chatFailed.turnPrePromptFailed',
          'Failed before the agent could start'
        );
      case 'message_delivery_failed':
        return t(
          'sessions.systemNotices.chatFailed.messageDeliveryFailed',
          'Message delivery failed - please resend after sync recovers'
        );
      case 'machine_access_denied':
        return t('sessions.systemNotices.chatFailed.machineAccessDenied', 'Machine access denied');
      case 'memory_pressure':
        return t(
          'sessions.systemNotices.chatFailed.memoryPressure',
          'The machine is low on memory - free some memory and retry'
        );
      case 'acp_auth_required':
        return t('sessions.systemNotices.chatFailed.acpAuthRequired', 'Authentication required');
      case 'acp_internal_error':
        return t('sessions.systemNotices.chatFailed.acpInternalError', 'Agent internal error');
      case 'acp_upstream_api_error':
        return t(
          'sessions.systemNotices.chatFailed.acpUpstreamApiError',
          'Upstream API error — you can retry your message'
        );
      case 'acp_provider_overloaded':
        return t(
          'sessions.systemNotices.chatFailed.acpProviderOverloaded',
          'Selected model is at capacity. Please try a different model.'
        );
      case 'acp_session_storage_incompatible':
        return t(
          'sessions.systemNotices.chatFailed.acpSessionStorageIncompatible',
          'DeepSeek session storage uses incompatible compression — keep one format or use a separate DSH_HOME'
        );
      case 'acp_resource_not_found':
        return t(
          'sessions.systemNotices.chatFailed.acpResourceNotFound',
          'Agent resource not found'
        );
      case 'acp_request_cancelled':
        return t('sessions.systemNotices.chatFailed.acpRequestCancelled', 'Request was cancelled');
      case 'acp_method_not_found':
        return t(
          'sessions.systemNotices.chatFailed.acpMethodNotFound',
          'Agent protocol method not found'
        );
      case 'acp_invalid_params':
        return t(
          'sessions.systemNotices.chatFailed.acpInvalidParams',
          'Invalid request parameters'
        );
      case 'acp_invalid_request':
        return t('sessions.systemNotices.chatFailed.acpInvalidRequest', 'Invalid request');
      case 'acp_parse_error':
        return t('sessions.systemNotices.chatFailed.acpParseError', 'Failed to parse request');
      case 'acp_unknown_error':
        return t('sessions.systemNotices.chatFailed.acpUnknownError', 'Agent error');
      default:
        return t('sessions.systemNotices.chatFailed.unknown', 'Failed to process message');
    }
  };

  const reasonMessage = getReasonMessage(meta?.reason);
  const installUrl = diagnosticCopy?.installUrl;
  const actionMessage = diagnosticCopy
    ? t(diagnosticCopy.actionKey, diagnosticCopy.action)
    : undefined;
  const rawMessage = meta?.message?.trim() ? meta.message : undefined;
  const isProviderOverloaded = meta?.reason === 'acp_provider_overloaded';
  // Mount the quota leaf only for a message that can carry the shortcut. The
  // leaf still proves the terminal failure and exhausted 5h reset from history
  // and provider quota before rendering; this gate only avoids a subscription
  // for every unrelated chat_failed banner.
  const quotaContinue =
    sessionMeta && isClaudeSessionLimitMessage(rawMessage) ? (
      <SessionLimitContinueAction session={sessionMeta} entryId={entryId} />
    ) : null;

  const retryInSeconds = capacityRetry?.retryInSeconds ?? null;
  const isRetryCountdown = retryInSeconds !== null;
  const stopAutoRetryLabel = t(
    'sessions.systemNotices.chatFailed.stopAutoRetry',
    'Stop auto-retry'
  );
  const retryAction =
    isProviderOverloaded && capacityRetry ? (
      <button
        type="button"
        aria-label={isRetryCountdown ? stopAutoRetryLabel : undefined}
        {...withClassName(
          stylex.props(activityTypography.footnote, stylex.defaultMarker(), viewStyles.retryButton),
          'group'
        )}
        disabled={capacityRetry.pending || !capacityRetry.canRetry}
        onClick={isRetryCountdown ? capacityRetry.stopAutoRetry : capacityRetry.retry}
      >
        {capacityRetry.retryRemainingRatio !== null ? (
          <span
            aria-hidden="true"
            {...stylex.props(viewStyles.retryProgress)}
            style={{ width: `${capacityRetry.retryRemainingRatio * 100}%` }}
          />
        ) : null}
        {isRetryCountdown ? (
          <>
            <span {...stylex.props(viewStyles.retryLabel)}>
              {t('sessions.systemNotices.chatFailed.retryIn', 'Retry in {{seconds}}s', {
                seconds: retryInSeconds,
              })}
            </span>
            <span {...stylex.props(viewStyles.retryLabelAlternate)}>{stopAutoRetryLabel}</span>
          </>
        ) : (
          <span {...stylex.props(viewStyles.relativeZ10)}>
            {capacityRetry.pending
              ? t('sessions.systemNotices.chatFailed.retrying', 'Retrying…')
              : capacityRetry.autoRetryExhausted
                ? t('sessions.systemNotices.chatFailed.retryAgain', 'Retry again')
                : capacityRetry.autoRetryEnabled
                  ? t('sessions.systemNotices.chatFailed.retryNow', 'Retry now')
                  : t(
                      'sessions.systemNotices.chatFailed.retryAndEnableAuto',
                      'Retry and auto-retry'
                    )}
          </span>
        )}
      </button>
    ) : null;

  const handleCopyError = async () => {
    const report = buildChatFailedErrorReport({
      title: reasonMessage,
      action: actionMessage,
      reason: meta?.reason,
      code: meta?.code,
      message: rawMessage,
      sessionId,
      agentType: sessionMeta?.agentType,
      machineId: sessionMeta?.machineId,
    });
    if (await writeTextToClipboard(report)) {
      toast.success(t('common.copied', 'Copied'));
    } else {
      toast.error(t('sessions.systemNotices.chatFailed.copyFailed', 'Failed to copy error'));
    }
  };

  // Keep copy visible on touch screens, separately from the capacity retry action.
  const noticeRow = (
    <AgentNoticeBanner
      tone={isProviderOverloaded ? 'muted' : 'error'}
      label={reasonMessage}
      detail={buildChatFailedNoticeDetail({
        title: reasonMessage,
        action: actionMessage,
        message: rawMessage,
      })}
      action={retryAction}
      afterDetail={quotaContinue}
      footer={
        <>
          {installUrl ? (
            <Button variant="ghost" size="small" onClick={() => void openExternalUrl(installUrl)}>
              {t('sessions.systemNotices.chatFailed.installNode', 'Download Node.js')}
            </Button>
          ) : null}
          <Button variant="ghost" size="small" onClick={() => void handleCopyError()}>
            <Copy size={14} aria-hidden="true" />
            {t('sessions.systemNotices.chatFailed.copyError', 'Copy error')}
          </Button>
        </>
      }
    />
  );

  return (
    <div {...stylex.props(viewStyles.noticeStack, !inTurn && viewStyles.noticeStackIndented)}>
      {/* The full provider payload unfolds inside the banner itself, so there
          is no dialog to open and nothing to reach only by hover — which is
          what made the old tooltip unusable on touch in the first place. */}
      <div role="alert" {...stylex.props(viewStyles.noticeAlert)}>
        {noticeRow}
      </div>
      {meta?.reason === 'acp_auth_required' && sessionMeta && canAuthenticateSessionAgent ? (
        <AcpAuthenticationPanel
          machineId={sessionMeta.machineId}
          configId={sessionMeta.agentConfigId}
          cliType={sessionMeta.cliType}
          agentType={sessionMeta.agentType}
          providerName={agentConfig?.name}
          customAcp={agentConfig?.customAcp ?? sessionLaunch?.customAcp}
          runtimeOverrides={agentConfig?.runtimeOverrides ?? sessionLaunch?.runtimeOverrides}
          env={agentConfig?.env ?? sessionLaunch?.env}
          compact
        />
      ) : null}
    </div>
  );
};

const AgentWarningNoticeView = ({
  notice,
  sessionId,
  inTurn = false,
}: {
  notice: Extract<MessageContent, { type: 'system_notice' }>;
  sessionId: SessionId;
  inTurn?: boolean;
}) => {
  const meta = notice.meta as { message?: string; source?: string } | undefined;
  const worktreeBase = readLocalWorktreeBaseWarningMeta(meta);
  if (worktreeBase) {
    return <LocalWorktreeBaseNoticeView notice={worktreeBase} sessionId={sessionId} />;
  }
  if (!meta?.message) {
    return null;
  }

  return <AgentWarningNoticeBody message={meta.message} source={meta.source} inTurn={inTurn} />;
};

/** Every local worktree base source must have copy: a missing key fails to compile. */
const LOCAL_WORKTREE_BASE_COPY: Record<
  LocalWorktreeBaseWarningSource,
  (t: TFunction) => { label: string; guidance: string }
> = {
  [LOCAL_WORKTREE_BASE_WARNING_SOURCES.remoteAhead]: (t) => ({
    label: t(
      'sessions.systemNotices.agentWarning.localWorktreeBaseFromRemote',
      'Started from the newer remote branch'
    ),
    guidance: t(
      'sessions.systemNotices.agentWarning.localWorktreeBaseFromRemoteGuidance',
      'Your local branch was behind its remote, so this worktree starts from the remote version. Your local branch was not changed.'
    ),
  }),
  [LOCAL_WORKTREE_BASE_WARNING_SOURCES.localAhead]: (t) => ({
    label: t(
      'sessions.systemNotices.agentWarning.localWorktreeBaseLocalAhead',
      'Started from your local branch'
    ),
    guidance: t(
      'sessions.systemNotices.agentWarning.localWorktreeBaseLocalAheadGuidance',
      'Your local branch has commits that are not on the remote yet, so this worktree starts from the local version.'
    ),
  }),
  [LOCAL_WORKTREE_BASE_WARNING_SOURCES.diverged]: (t) => ({
    label: t(
      'sessions.systemNotices.agentWarning.localWorktreeBaseDiverged',
      'Local and remote branches differ'
    ),
    guidance: t(
      'sessions.systemNotices.agentWarning.localWorktreeBaseDivergedGuidance',
      'Your local branch and its remote each have commits the other does not. This worktree starts from the local version; pull or rebase if you need the remote changes.'
    ),
  }),
  [LOCAL_WORKTREE_BASE_WARNING_SOURCES.localUnused]: (t) => ({
    label: t(
      'sessions.systemNotices.agentWarning.localWorktreeBaseLocalUnused',
      'Started from the remote branch you selected'
    ),
    guidance: t(
      'sessions.systemNotices.agentWarning.localWorktreeBaseLocalUnusedGuidance',
      'Your local branch of the same name has commits that are not on this remote branch, so they are not in this worktree.'
    ),
  }),
  [LOCAL_WORKTREE_BASE_WARNING_SOURCES.fetchFailed]: (t) => ({
    label: t(
      'sessions.systemNotices.agentWarning.localWorktreeBaseFetchFailed',
      'Could not get the latest remote version'
    ),
    guidance: t(
      'sessions.systemNotices.agentWarning.localWorktreeBaseFetchFailedGuidance',
      'Lody could not fetch the remote branch, so this worktree starts from the version already on this machine and may be out of date.'
    ),
  }),
};

/**
 * A worktree base notice is conversation provenance, not a turn result: it opens
 * the conversation as a quiet rule instead of a warning box above the composer.
 */
function LocalWorktreeBaseNoticeView({
  notice,
  sessionId,
}: {
  notice: LocalWorktreeBaseWarningMeta;
  sessionId: SessionId;
}) {
  const { t } = useTranslation();
  // Notices written before the payload carried a branch still know the session's
  // base ref; prefer it over dropping the origin line back to a generic label.
  const sessionMeta = useAtomValue(sessionMetaAtomFamily(getSessionRoomId(sessionId)));
  const copy = LOCAL_WORKTREE_BASE_COPY[notice.source](t);
  const baseRef = notice.branch ?? sessionMeta?.baseBranch;
  const branch = baseRef ? formatGitRefLabel(baseRef) : '';
  const line = branch
    ? t(
        'sessions.systemNotices.agentWarning.localWorktreeBaseOrigin',
        'This conversation was checked out from {{branch}}',
        { branch }
      )
    : copy.label;
  const detail = [copy.guidance, notice.message].filter(Boolean).join('\n\n');

  return (
    <div
      data-local-worktree-base-notice=""
      {...stylex.props(
        activityTypography.footnote,
        viewStyles.noticeRow,
        viewStyles.mutedForeground75
      )}
    >
      <DashedNoticeRule />
      <span title={detail || undefined} {...stylex.props(viewStyles.noticeOriginLabel)}>
        {line}
      </span>
      <DashedNoticeRule />
    </div>
  );
}

/** Label and optional guidance for an `agent_warning` notice, by its source. */
function agentWarningCopy(
  source: string | undefined,
  t: TFunction
): { label: string; guidance?: string } {
  switch (source) {
    case 'sessionCancelFailed':
      return {
        label: t('sessions.systemNotices.agentWarning.stopRequestFailed', 'Stop request failed'),
        guidance: t(
          'sessions.systemNotices.agentWarning.stopRequestFailedGuidance',
          'The agent could not process the Stop request. Lody will keep trying to end the task.'
        ),
      };
    case 'sessionStopTimedOut':
      return {
        label: t('sessions.systemNotices.agentWarning.stopTimedOut', 'Stopping took too long'),
        guidance: t(
          'sessions.systemNotices.agentWarning.stopTimedOutGuidance',
          'The task has not stopped yet. Lody is trying to force it to end.'
        ),
      };
    case 'sessionTerminationFailed':
      return {
        label: t(
          'sessions.systemNotices.agentWarning.stopTerminationFailed',
          'Could not stop the task'
        ),
        guidance: t(
          'sessions.systemNotices.agentWarning.stopTerminationFailedGuidance',
          'The task may still be running. Try restarting Lody’s background service on this machine.'
        ),
      };
    case 'nativeWorkInterrupted':
      return {
        label: t(
          'sessions.systemNotices.agentWarning.nativeWorkInterrupted',
          'Background work was interrupted'
        ),
        guidance: t(
          'sessions.systemNotices.agentWarning.nativeWorkInterruptedGuidance',
          'The agent stopped before its background tasks finished, so their results may be missing.'
        ),
      };
    case 'delegationChainResultsHeld':
      return {
        label: t(
          'sessions.systemNotices.agentWarning.delegationChainLimit',
          'Delegation chain limit reached'
        ),
        guidance: t(
          'sessions.systemNotices.agentWarning.delegationChainResultsHeldGuidance',
          'Some delegated results were not handed to the agent automatically. They will be included with your next message.'
        ),
      };
    case 'delegationChainDispatchRejected':
      return {
        label: t(
          'sessions.systemNotices.agentWarning.delegationChainLimit',
          'Delegation chain limit reached'
        ),
        guidance: t(
          'sessions.systemNotices.agentWarning.delegationChainDispatchRejectedGuidance',
          'The agent could not delegate further from this turn. Send a new message to start a fresh chain.'
        ),
      };
    default:
      return source && Object.hasOwn(LOCAL_WORKTREE_BASE_COPY, source)
        ? LOCAL_WORKTREE_BASE_COPY[source as LocalWorktreeBaseWarningSource](t)
        : { label: t('sessions.systemNotices.agentWarning.title', 'Agent warning') };
  }
}

/**
 * One line by default, opened on demand.
 *
 * A warning IS genuine status, so it keeps a colour — but only on the triangle.
 * A filled, tinted, tint-bordered box made an amber slab of a conversation whose
 * own language is a compact transparent timeline where even execute calls are
 * not cards. And the message is arbitrary agent text: left expanded it can run
 * for paragraphs between two turns, which is why it collapses to its first line
 * and the reader opens it if it matters.
 */
const AgentWarningNoticeBody = ({
  message,
  source,
  inTurn = false,
}: {
  message: string;
  source?: string;
  inTurn?: boolean;
}) => {
  const { t } = useTranslation();
  const { label, guidance } = agentWarningCopy(source, t);
  return (
    <div
      {...stylex.props(viewStyles.noticeStack, !inTurn && viewStyles.noticeStackIndented)}
      role="alert"
    >
      <AgentNoticeBanner
        tone="warning"
        label={label}
        detail={guidance ? `${guidance}\n\n${message}` : message}
      />
    </div>
  );
};

const WorktreeScriptNoticeView = ({
  script,
}: {
  script: Extract<MessageContent, { type: 'worktree_script' }>;
}) => {
  const { t } = useTranslation();
  const isRunning = script.status === 'in_progress';
  const isFailed = script.status === 'failed';
  const hasSteps = script.steps.length > 0;
  const hasOutput = script.steps.some((step) => step.output.length > 0);
  const stepStatusKey = script.steps.map((step) => step.status).join('|');
  const [isOutputOpen, setIsOutputOpen] = useState(isRunning || isFailed);
  const [openTerminalSteps, setOpenTerminalSteps] = useState<Set<number>>(
    () => new Set(getDefaultOpenWorktreeScriptStepIndexes(script.status, stepStatusKey))
  );
  const previousStatusRef = useRef(script.status);

  useEffect(() => {
    if (previousStatusRef.current === script.status) {
      return;
    }
    previousStatusRef.current = script.status;
    // Open while running / on failure (keep the error visible); collapse only
    // once it completes cleanly.
    setIsOutputOpen(script.status !== 'completed');
  }, [script.status]);

  useEffect(() => {
    setOpenTerminalSteps(
      new Set(getDefaultOpenWorktreeScriptStepIndexes(script.status, stepStatusKey))
    );
  }, [script.status, script.steps.length, stepStatusKey]);

  const PhaseIcon = script.phase === 'cleanup' ? BrushCleaning : Wrench;
  const title =
    script.phase === 'setup'
      ? t('sessions.worktreeScript.setup', 'worktree setup')
      : t('sessions.worktreeScript.cleanup', 'worktree cleanup');
  const waitingOutput = t('sessions.worktreeScript.waitingOutput', 'Waiting for script output…');
  const canToggle = hasSteps || hasOutput || isRunning;

  return (
    <CollapsibleCard
      isCollapsible={canToggle}
      showDisclosureIcon
      expanded={canToggle ? isOutputOpen : undefined}
      onExpandedChange={setIsOutputOpen}
      containerStyles={viewStyles.worktreeScriptContainer}
      bodyStyles={viewStyles.collapsibleBodyFlushInline}
      left={
        <Fragment>
          <PhaseIcon
            {...stylex.props(
              viewStyles.iconSmFlexNone,
              isFailed ? viewStyles.destructive : viewStyles.mutedForeground
            )}
          />
          <span
            {...stylex.props(
              activityTypography.control,
              viewStyles.truncateMedium,
              isFailed ? viewStyles.destructive : viewStyles.mutedForeground
            )}
          >
            {title}
          </span>
          {isRunning ? (
            <Spinner {...stylex.props(viewStyles.spinnerSm, viewStyles.mutedForeground)} />
          ) : null}
        </Fragment>
      }
    >
      {canToggle ? (
        <div {...stylex.props(viewStyles.columnGap2)}>
          {script.steps.map((step, stepIndex) => {
            const isStepOpen = openTerminalSteps.has(stepIndex);
            const output =
              step.output.length > 0 || step.status !== 'in_progress' ? step.output : waitingOutput;
            return (
              <TerminalComponent
                key={`${stepIndex}-${step.command}`}
                title={step.command}
                command=""
                output={output}
                xstyle={step.status === 'failed' ? viewStyles.terminalFailed : undefined}
                showHeader
                showBorder
                bodyVisible={isStepOpen}
                onHeaderClick={() =>
                  setOpenTerminalSteps((current) => {
                    const next = new Set(current);
                    if (next.has(stepIndex)) {
                      next.delete(stepIndex);
                    } else {
                      next.add(stepIndex);
                    }
                    return next;
                  })
                }
                headerExpanded={isStepOpen}
              />
            );
          })}
        </div>
      ) : null}
    </CollapsibleCard>
  );
};

function getDefaultOpenWorktreeScriptStepIndexes(
  scriptStatus: 'in_progress' | 'completed' | 'failed',
  stepStatusKey: string
): number[] {
  const stepStatuses = stepStatusKey ? stepStatusKey.split('|') : [];
  for (let index = stepStatuses.length - 1; index >= 0; index -= 1) {
    if (stepStatuses[index] === 'in_progress') {
      return [index];
    }
  }
  if (scriptStatus === 'failed') {
    for (let index = stepStatuses.length - 1; index >= 0; index -= 1) {
      if (stepStatuses[index] === 'failed') {
        return [index];
      }
    }
  }
  return [];
}

const selectSourceSessionTitle = (session: SessionMeta | null | undefined): string | null =>
  session?.title?.trim() || null;

const selectSourceSessionBotProfile = (
  session: SessionMeta | null | undefined
): SessionBotProfile | null => readSessionBotProfile(session);

const isSameBotProfile = (a: SessionBotProfile | null, b: SessionBotProfile | null): boolean =>
  a === b || (a !== null && b !== null && a.name === b.name && a.avatarUrl === b.avatarUrl);

function useSourceSessionBotProfile(sourceSessionId: SessionId | null): SessionBotProfile | null {
  const botProfileAtom = useMemo(
    () =>
      selectAtom(
        sessionMetaAtomFamily(sourceSessionId ? getSessionRoomId(sourceSessionId) : ''),
        selectSourceSessionBotProfile,
        isSameBotProfile
      ),
    [sourceSessionId]
  );
  return useAtomValue(botProfileAtom);
}

const MessageAuthorSourceLink = memo(function MessageAuthorSourceLink({
  sourceSessionId,
  displayNameOverride,
  showSeparator = true,
  isMobile,
  onNavigate,
}: {
  sourceSessionId: SessionId;
  displayNameOverride?: string | null;
  showSeparator?: boolean;
  isMobile: boolean;
  onNavigate: (target: SessionNavigationTarget) => void;
}) {
  const { t } = useTranslation();
  const titleAtom = useMemo(
    () =>
      selectAtom(
        sessionMetaAtomFamily(getSessionRoomId(sourceSessionId)),
        selectSourceSessionTitle
      ),
    [sourceSessionId]
  );
  const sourceTitle = useAtomValue(titleAtom);
  const openSourceLabel = t('sessions.messageAuthor.source', 'Open source conversation');
  const resolvedName = displayNameOverride?.trim() || sourceTitle;
  const displayLabel = resolvedName ?? openSourceLabel;
  const accessibleLabel = resolvedName ? `${openSourceLabel}: ${resolvedName}` : openSourceLabel;

  return (
    <>
      {showSeparator ? (
        <span {...stylex.props(conversationSurface.metadataSeparator)} aria-hidden="true">
          ·
        </span>
      ) : null}
      <button
        type="button"
        {...stylex.props(
          conversationSurface.metadataSourceLink,
          isMobile && conversationSurface.mobileMetadataSourceLink
        )}
        onClick={(event) => {
          event.stopPropagation();
          onNavigate({ sessionId: sourceSessionId });
        }}
        title={accessibleLabel}
        aria-label={accessibleLabel}
        data-testid="user-message-source-session-link"
      >
        <CornerLeftUp
          {...stylex.props(conversationSurface.metadataSourceIcon)}
          strokeWidth={2}
          aria-hidden="true"
        />
        <span {...stylex.props(conversationSurface.metadataSourceTitle)}>{displayLabel}</span>
      </button>
    </>
  );
});

export function UserMessageAuthorSlot({
  author,
  user,
  isMobile,
  showSenderIdentity,
  onNavigateSession,
}: {
  author?: SessionHistoryParsed['author'];
  user?: SessionChatUser;
  isMobile: boolean;
  showSenderIdentity: boolean;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
}) {
  const sessionLinkNavigate = useSessionLinkNavigator();
  const navigateSourceSession = onNavigateSession ?? sessionLinkNavigate ?? undefined;
  const parsedAuthor = readMessageAuthor(author);
  const agentSourceSessionId =
    parsedAuthor?.kind === 'agent' && parsedAuthor.sessionId
      ? (parsedAuthor.sessionId as SessionId)
      : null;
  const sourceBotProfile = useSourceSessionBotProfile(agentSourceSessionId);
  return (
    <div {...stylex.props(conversationSurface.author)}>
      {parsedAuthor?.kind === 'agent' ? (
        <MessageAuthorIdentity
          author={parsedAuthor}
          botProfile={sourceBotProfile}
          onNavigateSession={navigateSourceSession}
        />
      ) : parsedAuthor?.kind === 'external' ? (
        <ExternalMessageAuthorIdentity author={parsedAuthor} />
      ) : isHumanOrLegacyMessageAuthor(author) ? (
        <UserMessageAuthorAvatar user={user} isMobile={isMobile} showProfile={showSenderIdentity} />
      ) : null}
    </div>
  );
}

export function UserMessageMetadataAuthor({
  author,
  sessionId,
  user,
  showSenderIdentity,
  isMobile,
  onNavigateSession,
}: {
  author?: SessionHistoryParsed['author'];
  sessionId: SessionId;
  user?: SessionChatUser;
  showSenderIdentity: boolean;
  isMobile: boolean;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
}) {
  const { t } = useTranslation();
  const sessionLinkNavigate = useSessionLinkNavigator();
  const navigateSourceSession = onNavigateSession ?? sessionLinkNavigate ?? undefined;
  const parsedAuthor = readMessageAuthor(author);
  const sourceSessionId =
    parsedAuthor?.kind === 'agent' && parsedAuthor.sessionId && parsedAuthor.sessionId !== sessionId
      ? (parsedAuthor.sessionId as SessionId)
      : null;
  const agentSourceSessionId =
    parsedAuthor?.kind === 'agent' && parsedAuthor.sessionId
      ? (parsedAuthor.sessionId as SessionId)
      : null;
  const sourceBotProfile = useSourceSessionBotProfile(agentSourceSessionId);
  const senderDisplayName = resolveSenderDisplayName(user);

  if (parsedAuthor?.kind === 'agent') {
    if (sourceBotProfile) {
      if (sourceSessionId && navigateSourceSession) {
        return (
          <MessageAuthorSourceLink
            sourceSessionId={sourceSessionId}
            displayNameOverride={sourceBotProfile.name}
            showSeparator={false}
            isMobile={isMobile}
            onNavigate={navigateSourceSession}
          />
        );
      }
      return (
        <span
          {...stylex.props(conversationSurface.metadataSenderName)}
          title={sourceBotProfile.name}
        >
          {sourceBotProfile.name}
        </span>
      );
    }
    const agentLabel = parsedAuthor.role?.name ?? parsedAuthor.name;
    return (
      <>
        <span title={agentLabel}>{agentLabel}</span>
        {sourceSessionId && navigateSourceSession ? (
          <MessageAuthorSourceLink
            sourceSessionId={sourceSessionId}
            isMobile={isMobile}
            onNavigate={navigateSourceSession}
          />
        ) : null}
      </>
    );
  }

  if (parsedAuthor?.kind === 'external') {
    const { originLabel, originWithArtifact } = formatExternalAuthorOrigin(t, parsedAuthor);
    return (
      <span {...stylex.props(conversationSurface.metadataSenderName)} title={originWithArtifact}>
        {originLabel}
      </span>
    );
  }

  if (showSenderIdentity && senderDisplayName && isHumanOrLegacyMessageAuthor(author)) {
    return (
      <span {...stylex.props(conversationSurface.metadataSenderName)} title={senderDisplayName}>
        {senderDisplayName}
      </span>
    );
  }

  return null;
}

const triggerWakeStyles = stylex.create({
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    width: '100%',
    paddingBlock: 10,
    paddingInline: space[3],
    borderRadius: radius.large,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
  },
  topRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    minWidth: 0,
  },
  leftGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    flex: 1,
  },
  iconBox: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 24,
    height: 24,
    borderRadius: radius.medium,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 6%)`,
    flexShrink: 0,
  },
  titleText: {
    fontSize: textScale.footnoteSize,
    lineHeight: textScale.footnoteLeading,
    fontWeight: 600,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  metaGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  badge: {
    display: 'inline-flex',
    alignItems: 'center',
    height: 20,
    paddingInline: 7,
    borderRadius: radius.full,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 6%)`,
    color: colors.secondaryLabel,
    fontSize: 11,
    fontWeight: 500,
  },
  badgeDelegate: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.accent} 14%)`,
    color: colors.accent,
  },
  timeLabel: {
    fontSize: 11,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  eventsList: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: 6,
  },
  eventChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    maxWidth: '100%',
    paddingBlock: 3,
    paddingInline: 8,
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: {
      default: 'transparent',
      ':hover': `color-mix(in oklab, transparent, ${colors.label} 6%)`,
    },
    color: colors.label,
    fontSize: 12,
    cursor: 'pointer',
  },
  eventChipText: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    maxWidth: 360,
  },
});

function CoordinatorTriggerWakeBanner({
  header,
  timestampLabel,
}: {
  header: CoordinatorTriggerWakeHeader;
  timestampLabel?: string;
}) {
  const { t } = useTranslation();
  const isDelegate = header.policyMode === 'auto_delegate';
  return (
    <div {...stylex.props(triggerWakeStyles.card)} data-testid="coordinator-trigger-wake-banner">
      <div {...stylex.props(triggerWakeStyles.topRow)}>
        <div {...stylex.props(triggerWakeStyles.leftGroup)}>
          <span {...stylex.props(triggerWakeStyles.iconBox)}>
            <ConnectorBrandLogo pluginId={header.pluginId} size={14} />
          </span>
          <span {...stylex.props(triggerWakeStyles.titleText)}>{header.title}</span>
          <span {...stylex.props(triggerWakeStyles.badge)}>
            {t('projectMode.triggers.wakeEventCount', '{{count}} event(s)', {
              count: header.eventCount,
            })}
          </span>
        </div>
        <div {...stylex.props(triggerWakeStyles.metaGroup)}>
          <span
            {...stylex.props(
              triggerWakeStyles.badge,
              isDelegate && triggerWakeStyles.badgeDelegate
            )}
          >
            {isDelegate
              ? t('projectMode.triggers.policy.badgeDelegate', 'Auto-delegate')
              : t('projectMode.triggers.policy.badgeNotify', 'Notify only')}
          </span>
          {timestampLabel ? (
            <span {...stylex.props(triggerWakeStyles.timeLabel)}>{timestampLabel}</span>
          ) : null}
        </div>
      </div>
      {header.events.length > 0 ? (
        <div {...stylex.props(triggerWakeStyles.eventsList)}>
          {header.events.map((ev, idx) => (
            <button
              key={`${ev.eventKind}:${idx}`}
              type="button"
              onClick={() => {
                if (ev.url) void openExternalUrl(ev.url);
              }}
              {...stylex.props(triggerWakeStyles.eventChip)}
            >
              <span {...stylex.props(triggerWakeStyles.eventChipText)}>
                {ev.label ? `${ev.label} · ${ev.title}` : ev.title}
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

const UserMessageRowView = ({
  message,
  sessionId,
  user,
  showSenderIdentity,
  timestampLabel,
  hasWideContent,
  conversationFontSize,
  onNavigateSession,
  onEdit,
  onResendUndelivered,
  editMentionContext,
}: {
  message: SessionHistoryParsed;
  sessionId: SessionId;
  user?: SessionChatUser;
  showSenderIdentity: boolean;
  timestampLabel: string;
  hasWideContent: boolean;
  conversationFontSize: ConversationFontSize;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
  onEdit?: (message: SessionHistoryParsed, edit: UserMessageEditSubmission) => Promise<boolean>;
  onResendUndelivered?: (userTurnId: string, inputBlocks: SessionInputBlock[]) => Promise<boolean>;
  /** Composer-equivalent mention wiring for the inline editor; absent on
   *  surfaces that cannot resolve mentions (share page, tour). */
  editMentionContext?: UserMessageEditMentionContext;
}) => {
  const { t } = useTranslation();
  const { copyContext } = useContext(SessionChatActionContext);
  const copyWorkspaceId = useSessionCopyWorkspaceId();
  const inlineAttachmentsPolicy = useComposerInlineAttachmentsPolicy(copyWorkspaceId);
  const isMobile = useIsMobile();
  const mobileActionsRevealed = useMobileMessageActionsRevealed(message.id);
  // The RPC fast-path ACK overlays "delivered" before the entry's CRDT status
  // flip syncs back (the machine may run the whole turn before it can see the
  // entry to flip it).
  const rpcDeliveredTurns = useAtomValue(rpcDeliveredTurnsAtom);
  const rpcDelivered = rpcDeliveredTurns.has(getRpcDeliveredTurnKey(sessionId, message.id));
  const queuedBehindActiveTurnIds = useContext(QueuedUserTurnIdsContext);
  const isPendingApply = message.status === 'pending_apply' && !rpcDelivered;
  const isDeliveryUnknown = message.status === 'delivery_unknown';
  // A forced machine update cancelled this turn; Continue resends it as a new
  // message instead of replaying it automatically.
  const isUpdateInterrupted =
    message.status === 'canceled' && message.cancellationReason === 'machine_update';
  const recoveryLabel = isUpdateInterrupted
    ? t('sessions.messageStatus.interruptedByUpdate', 'Interrupted by update')
    : isDeliveryUnknown
      ? t('sessions.messageStatus.deliveryUnknown', 'Application unknown')
      : t('sessions.messageStatus.notDelivered', 'Not delivered');
  // Missing-history recovery negatively acknowledged this exact turn
  // (`SessionMeta.lastMissingHistoryUserMsgId`): the entry is visible but kept
  // out of every dispatch path permanently, so it renders as a terminal "not
  // delivered" label instead of an endless "sending" one. The label is the
  // recovery entry point: clicking it opens a confirmation dialog that resends
  // the SAME content as a NEW message — the old turn never revives.
  const sessionMeta = useAtomValue(sessionMetaAtomFamily(getSessionRoomId(sessionId)));
  const isUndelivered = isUndeliveredUserTurnEntry(
    sessionMeta?.lastMissingHistoryUserMsgId,
    message,
    sessionMeta?.missingHistoryUserMsgIds
  );
  const isQueuedBehindActiveTurn =
    !isPendingApply &&
    !isDeliveryUnknown &&
    !isUndelivered &&
    !isUpdateInterrupted &&
    queuedBehindActiveTurnIds.has(message.id);
  const isSteered =
    !isPendingApply &&
    !isQueuedBehindActiveTurn &&
    !isDeliveryUnknown &&
    !isUndelivered &&
    !isUpdateInterrupted &&
    message.inputConfig?._lodyDeliveryKind === 'steer';
  const isDelivered =
    !isPendingApply &&
    !isQueuedBehindActiveTurn &&
    (isSessionHistoryDelivered(message) || rpcDelivered);
  const pinCtx = useSessionPin();
  const showSendingSpinner =
    useIsMessageSendingVisible(message.id) &&
    !isDelivered &&
    !isQueuedBehindActiveTurn &&
    !isUndelivered &&
    !isDeliveryUnknown;

  const hasTextContent = hasTextContentFromMessageItems(message.items);
  const [didCopy, setDidCopy] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [isSavingEdit, setIsSavingEdit] = useState(false);
  const [resendDialogOpen, setResendDialogOpen] = useState(false);
  const [isResending, setIsResending] = useState(false);
  const [editText, setEditText] = useState(() => getTextContentFromMessageItems(message.items));
  const [editQuoteDrafts, setEditQuoteDrafts] = useState(
    () => getMessageQuoteEditDraft(message.items).drafts
  );
  const [editAttachmentMentions, setEditAttachmentMentions] = useState<
    PersistedMentionRange[] | undefined
  >(undefined);
  const editAttachmentItems = useMemo(
    () => (inlineAttachmentsPolicy ? extractTurnAttachmentMentionItems(message.items) : undefined),
    [inlineAttachmentsPolicy, message.items]
  );
  const [didCopyMessageId, setDidCopyMessageId] = useState(message.id);
  if (didCopyMessageId !== message.id) {
    setDidCopyMessageId(message.id);
    setDidCopy(false);
  }

  const isPinned = pinCtx?.pinnedHistoryId === message.id;
  const coordinator = useCoordinatorConversation();
  const coordinatorUserReactions = useContext(CoordinatorUserReactionsContext);
  const userReaction = coordinator ? coordinatorUserReactions?.get(message.id) : undefined;
  const userReplyTo = useMemo(
    () => normalizeSessionTurnInputConfig(message.inputConfig)?.replyTo,
    [message.inputConfig]
  );
  const userAnchorId = useMemo(
    () => formatCoordinatorAnchorId({ kind: 'user_turn', turnId: message.id }),
    [message.id]
  );
  const userReplyCount = coordinator?.activeThreadRootId
    ? 0
    : (coordinator?.replyCountByRootId?.get(userAnchorId) ?? 0);
  const showUserInlineQuote =
    Boolean(userReplyTo) &&
    (!coordinator?.activeThreadRootId ||
      formatCoordinatorAnchorId(userReplyTo!.target) !== coordinator.activeThreadRootId);

  const handleCopy = useCallback(async () => {
    if (!hasTextContent) return;

    // The chip form, not the rewritten instruction the agent received.
    const textContent = getCopyTextFromMessageItems(message.items, copyWorkspaceId);
    const ok = await writeTextToClipboard(textContent);
    if (!ok) return;

    setDidCopy(true);
    window.setTimeout(() => setDidCopy(false), 1200);
  }, [hasTextContent, message.items, copyWorkspaceId]);

  const handlePin = useCallback(() => {
    if (!pinCtx) return;
    pinCtx.onPin(isPinned ? null : message.id);
  }, [pinCtx, isPinned, message.id]);

  const handleConfirmResend = useCallback(async () => {
    if (!onResendUndelivered || isResending) {
      return;
    }
    const inputBlocks = buildResendInputBlocks(message);
    if (inputBlocks.length === 0) {
      return;
    }
    setIsResending(true);
    try {
      const accepted = await onResendUndelivered(message.id, inputBlocks);
      if (!accepted) {
        toast.error(t('sessions.resendUndelivered.failed', 'Failed to resend the message'));
      }
    } catch (error) {
      console.warn('Failed to resend undelivered user turn', {
        sessionId,
        userTurnId: message.id,
        error,
      });
      toast.error(t('sessions.resendUndelivered.failed', 'Failed to resend the message'));
    } finally {
      setIsResending(false);
      setResendDialogOpen(false);
    }
  }, [isResending, message, onResendUndelivered, sessionId, t]);

  const handleSaveEdit = useCallback(
    async (submission: UserMessageEditSubmission) => {
      if (!onEdit || isSavingEdit || !submission.text.trim()) return;
      setIsSavingEdit(true);
      try {
        if (await onEdit(message, submission)) {
          setIsEditing(false);
        }
      } finally {
        setIsSavingEdit(false);
      }
    },
    [isSavingEdit, message, onEdit]
  );

  const triggerWakeHeader = useMemo(
    () => parseCoordinatorTriggerWakePrompt(getTextContentFromMessageItems(message.items)),
    [message.items]
  );

  const watchdogWakeHeader = useMemo(
    () => parseCoordinatorWatchdogWakePrompt(getTextContentFromMessageItems(message.items)),
    [message.items]
  );

  if (watchdogWakeHeader) {
    return null;
  }

  if (triggerWakeHeader) {
    return (
      <CoordinatorTriggerWakeBanner header={triggerWakeHeader} timestampLabel={timestampLabel} />
    );
  }

  return (
    <div
      {...stylex.props(conversationSurface.userRow, isMobile && conversationSurface.mobileUserRow)}
    >
      <UserMessageAuthorSlot
        author={message.author}
        user={user}
        isMobile={isMobile}
        showSenderIdentity={showSenderIdentity}
        onNavigateSession={onNavigateSession}
      />
      <div
        {...withClassName(
          stylex.props(
            stylex.defaultMarker(),
            conversationSurface.userStack,
            isMobile && conversationSurface.mobileUserStack
          ),
          'group/usermsg'
        )}
        onClick={
          isMobile
            ? (event) => {
                if (isMessageActionsToggleTap(event.target)) toggleMobileMessageActions(message.id);
              }
            : undefined
        }
      >
        <div {...stylex.props(conversationSurface.metadata)} data-testid="user-message-metadata">
          <UserMessageMetadataAuthor
            author={message.author}
            sessionId={sessionId}
            user={user}
            showSenderIdentity={showSenderIdentity}
            isMobile={isMobile}
            onNavigateSession={onNavigateSession}
          />
          {timestampLabel ? (
            <span {...stylex.props(conversationSurface.metadataTimestamp)}>{timestampLabel}</span>
          ) : null}
          {isUndelivered || isDeliveryUnknown || isUpdateInterrupted ? (
            onResendUndelivered ? (
              <button
                type="button"
                {...stylex.props(viewStyles.recoveryButton)}
                onClick={() => setResendDialogOpen(true)}
                aria-label={recoveryLabel}
              >
                <AlertCircle {...stylex.props(viewStyles.iconSmPlain)} strokeWidth={2} />
                {!isMobile ? recoveryLabel : null}
              </button>
            ) : (
              <span {...stylex.props(viewStyles.recoveryLabel)} title={recoveryLabel}>
                <AlertCircle {...stylex.props(viewStyles.iconSmPlain)} strokeWidth={2} />
                {!isMobile ? recoveryLabel : null}
              </span>
            )
          ) : isPendingApply ? (
            <span {...stylex.props(viewStyles.pendingLabel)}>
              <Clock3 {...stylex.props(viewStyles.iconSmPlain)} strokeWidth={2} />
              {!isMobile ? t('sessions.messageStatus.pendingApply', 'Steering') : null}
            </span>
          ) : isQueuedBehindActiveTurn ? (
            <span
              {...stylex.props(viewStyles.pendingLabel)}
              title={t(
                'sessions.messageStatus.queuedHint',
                'Waiting for the current response to finish'
              )}
              data-testid="user-message-queued-status"
            >
              <Clock3 {...stylex.props(viewStyles.iconSmPlain)} strokeWidth={2} />
              {!isMobile ? t('sessions.messageStatus.queued', 'Queued') : null}
            </span>
          ) : isSteered ? (
            <span
              {...stylex.props(viewStyles.pendingLabel)}
              title={t('sessions.messageStatus.steeredHint', 'Redirected the active response')}
              data-testid="user-message-steered-status"
            >
              <CornerDownRight {...stylex.props(viewStyles.iconSmPlain)} strokeWidth={2} />
              {!isMobile ? t('sessions.messageStatus.steered', 'Steered') : null}
            </span>
          ) : (
            <span title={isDelivered ? 'Delivered' : 'Sending'}>
              {isDelivered ? (
                <CheckCircle2
                  {...stylex.props(viewStyles.iconSmPlain, viewStyles.primary)}
                  strokeWidth={2}
                />
              ) : (
                <Circle
                  {...stylex.props(viewStyles.iconSmPlain, viewStyles.mutedForeground)}
                  strokeWidth={2}
                />
              )}
            </span>
          )}
        </div>
        <div {...stylex.props(viewStyles.userRowEnd)}>
          <div
            {...withClassName(
              stylex.props(
                viewStyles.userContentRow,
                hasWideContent && viewStyles.userContentRowWide
              ),
              hasWideContent ? 'scrollbar-pro' : ''
            )}
          >
            {/* min-w-0: this is the flex item wrapping the content stack. Without it the flex
                item's `min-width:auto` resolves to the content's min-content, which WebKit
                (Safari / iOS Capacitor WebView) computes WITHOUT honoring the inner
                `overflow-wrap:anywhere`. The item then refuses to shrink below a long
                unbreakable line, the content grows to its 800px cap, and being
                right-aligned (`justify-end`) it overflows the column on the left. Chromium
                honors overflow-wrap here so it doesn't repro there — hence "only sometimes". */}
            <div
              {...stylex.props(
                viewStyles.userBubbleFrame,
                isEditing ? viewStyles.userBubbleFrameEditing : viewStyles.userBubbleFrameFitted,
                isQueuedBehindActiveTurn && !isEditing && viewStyles.queuedBubbleFrame
              )}
            >
              {showSendingSpinner && (
                <Spinner className={stylex.props(viewStyles.sendingSpinner).className} />
              )}
              <div
                {...stylex.props(
                  viewStyles.userTextFrame,
                  isEditing && conversationSurface.userEditContent,
                  isEditing ? viewStyles.userTextFrameEditing : viewStyles.userTextFrameFitted,
                  hasWideContent && viewStyles.userTextFrameWide,
                  viewStyles.userTextFrameCapped
                )}
                data-text-selectable
              >
                {isEditing ? (
                  <div {...stylex.props(viewStyles.editingStack)}>
                    <UserChatBubble
                      sessionId={sessionId}
                      message={message}
                      conversationFontSize={conversationFontSize}
                      variant="attachments"
                    />
                    <UserMessageEditor
                      value={editText}
                      onChange={setEditText}
                      quoteDrafts={editQuoteDrafts}
                      onQuoteDraftsChange={setEditQuoteDrafts}
                      onCancel={() => setIsEditing(false)}
                      onSave={(submission) => void handleSaveEdit(submission)}
                      isSaving={isSavingEdit}
                      conversationFontSize={conversationFontSize}
                      mentionSource={editMentionContext?.mentionSource}
                      sessionSource={editMentionContext?.sessionSource}
                      availableCommands={editMentionContext?.availableCommands}
                      skillAgent={editMentionContext?.skillAgent}
                      currentSessionId={sessionId}
                      attachmentItems={editAttachmentItems}
                      persistedMentions={editAttachmentMentions}
                    />
                  </div>
                ) : (
                  <div {...stylex.props(coordinatorBubbleStyles.userBubbleStack)}>
                    {showUserInlineQuote && userReplyTo ? (
                      <CoordinatorInlineQuoteChip
                        replyTo={userReplyTo}
                        onOpenThread={
                          coordinator?.activeThreadRootId === userReplyTo.threadRootId
                            ? undefined
                            : coordinator?.onOpenThread
                        }
                      />
                    ) : null}
                    <UserChatBubble
                      sessionId={sessionId}
                      message={message}
                      conversationFontSize={conversationFontSize}
                      reactionBadge={
                        coordinator && userReaction ? (
                          <div
                            data-coordinator-user-reaction-row=""
                            {...stylex.props(
                              coordinatorBubbleStyles.userReactionRow,
                              !hasWideContent && coordinatorBubbleStyles.userReactionRowOverlapStart
                            )}
                          >
                            <span
                              role="status"
                              data-coordinator-user-reaction={userReaction.emoji}
                              data-coordinator-user-reaction-source={userReaction.source}
                              title={t('projectMode.reaction.acknowledgedBy', {
                                name: coordinator.botName ?? DEFAULT_BOT_NAME,
                                defaultValue: '{{name}} acknowledged',
                              })}
                              {...stylex.props(
                                coordinatorBubbleStyles.userReactionPill,
                                Boolean(coordinator.botAvatarUrl) &&
                                  coordinatorBubbleStyles.userReactionPillWithAvatar
                              )}
                            >
                              {coordinator.botAvatarUrl ? (
                                <img
                                  src={coordinator.botAvatarUrl}
                                  alt=""
                                  aria-hidden="true"
                                  {...stylex.props(coordinatorBubbleStyles.userReactionAvatar)}
                                />
                              ) : null}
                              <span
                                aria-hidden="true"
                                {...stylex.props(coordinatorBubbleStyles.userReactionEmoji)}
                              >
                                {userReaction.emoji}
                              </span>
                            </span>
                          </div>
                        ) : undefined
                      }
                    />
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
        {coordinator && !isEditing ? (
          userReplyCount > 0 && coordinator.onOpenThread ? (
            <div {...stylex.props(coordinatorBubbleStyles.userReplyPillRow)}>
              <CoordinatorThreadReplyCountPill
                count={userReplyCount}
                onClick={() =>
                  coordinator.onOpenThread!(
                    userAnchorId,
                    getCopyTextFromMessageItems(message.items, copyWorkspaceId)
                  )
                }
              />
            </div>
          ) : null
        ) : (hasTextContent ||
            copyContext ||
            Boolean(coordinator?.onReplyToBubble) ||
            userReplyCount > 0) &&
          !isEditing ? (
          <div
            {...stylex.props(
              conversationSurface.userActions,
              /* Touch has no hover: a tap on the message reveals its actions. */
              isMobile && !mobileActionsRevealed && userReplyCount === 0 && viewStyles.invisible
            )}
            data-user-message-actions=""
            data-mobile-actions-hidden={
              isMobile && !mobileActionsRevealed && userReplyCount === 0 ? '' : undefined
            }
          >
            {userReplyCount > 0 && coordinator?.onOpenThread ? (
              <CoordinatorThreadReplyCountPill
                count={userReplyCount}
                onClick={() =>
                  coordinator.onOpenThread!(
                    userAnchorId,
                    getCopyTextFromMessageItems(message.items, copyWorkspaceId)
                  )
                }
              />
            ) : null}
            {copyContext && (
              <AssistantForkButton
                turnId={message.id}
                worktreeAvailability="hidden"
                xstyle={[
                  viewStyles.userActionTransition,
                  !isMobile && viewStyles.userActionDesktop,
                ]}
              />
            )}
            {onEdit ? (
              <Tooltip.Provider>
                <Tooltip.Root>
                  <Tooltip.Trigger
                    delay={500}
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        icon
                        height="calc(var(--spacing) * 7)"
                        width="calc(var(--spacing) * 7)"
                        className={
                          stylex.props(messageActionButtonTheme, messageActionInkTheme).className
                        }
                        xstyle={[
                          viewStyles.userActionTransition,
                          !isMobile && viewStyles.userActionDesktop,
                        ]}
                        onClick={() => {
                          const draft = getMessageQuoteEditDraft(message.items, {
                            restoreInlineAttachments: Boolean(inlineAttachmentsPolicy),
                          });
                          setEditText(draft.text);
                          setEditQuoteDrafts(draft.drafts);
                          setEditAttachmentMentions(draft.attachmentMentions);
                          setIsEditing(true);
                        }}
                        aria-label={t('sessions.editMessage', 'Edit message')}
                      >
                        <PencilLine {...stylex.props(viewStyles.iconSmPlain)} />
                      </Button>
                    }
                  />
                  <Tooltip.Content>{t('sessions.editMessage', 'Edit message')}</Tooltip.Content>
                </Tooltip.Root>
              </Tooltip.Provider>
            ) : null}
            {pinCtx ? (
              <Tooltip.Provider>
                <Tooltip.Root>
                  <Tooltip.Trigger
                    delay={500}
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        icon
                        height="calc(var(--spacing) * 7)"
                        width="calc(var(--spacing) * 7)"
                        className={
                          stylex.props(messageActionButtonTheme, messageActionInkTheme).className
                        }
                        xstyle={[
                          viewStyles.userActionTransition,
                          !isMobile && viewStyles.userActionDesktop,
                        ]}
                        onClick={handlePin}
                        aria-label={
                          isPinned
                            ? t('sessions.pin.unpin', 'Unpin message')
                            : t('sessions.pin.pin', 'Pin this message')
                        }
                      >
                        {isPinned ? (
                          <PinOff {...stylex.props(viewStyles.iconSmPlain)} />
                        ) : (
                          <Pin {...stylex.props(viewStyles.iconSmPlain)} />
                        )}
                      </Button>
                    }
                  />
                  <Tooltip.Content>
                    {isPinned
                      ? t('sessions.pin.unpin', 'Unpin message')
                      : t('sessions.pin.pin', 'Pin this message')}
                  </Tooltip.Content>
                </Tooltip.Root>
              </Tooltip.Provider>
            ) : null}
            <Tooltip.Provider>
              <Tooltip.Root>
                <Tooltip.Trigger
                  delay={500}
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      icon
                      height="calc(var(--spacing) * 7)"
                      width="calc(var(--spacing) * 7)"
                      className={
                        stylex.props(messageActionButtonTheme, messageActionInkTheme).className
                      }
                      xstyle={[
                        viewStyles.userActionTransition,
                        !isMobile && viewStyles.userActionDesktop,
                      ]}
                      onClick={() => {
                        void handleCopy();
                      }}
                      aria-label="Copy message"
                    >
                      {didCopy ? (
                        <Check {...stylex.props(viewStyles.iconSmPlain)} />
                      ) : (
                        <Copy {...stylex.props(viewStyles.iconSmPlain)} />
                      )}
                    </Button>
                  }
                />
                <Tooltip.Content>{didCopy ? 'Copied' : 'Copy message'}</Tooltip.Content>
              </Tooltip.Root>
            </Tooltip.Provider>
            {coordinator?.onReplyToBubble ? (
              <Tooltip.Provider>
                <Tooltip.Root>
                  <Tooltip.Trigger
                    delay={500}
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        icon
                        height="calc(var(--spacing) * 7)"
                        width="calc(var(--spacing) * 7)"
                        className={
                          stylex.props(messageActionButtonTheme, messageActionInkTheme).className
                        }
                        xstyle={[
                          viewStyles.userActionTransition,
                          !isMobile && viewStyles.userActionDesktop,
                        ]}
                        onClick={() => {
                          coordinator.onReplyToBubble!(
                            createCoordinatorReplyRef({
                              target: { kind: 'user_turn', turnId: message.id },
                              existingThreadRootId:
                                coordinator.activeThreadRootId ?? userReplyTo?.threadRootId,
                              author: 'user',
                              text: getCopyTextFromMessageItems(message.items, copyWorkspaceId),
                            })
                          );
                        }}
                        aria-label={t('projectMode.reply.action', 'Reply')}
                        data-user-message-reply=""
                      >
                        <Reply {...stylex.props(viewStyles.iconSmPlain)} />
                      </Button>
                    }
                  />
                  <Tooltip.Content>{t('projectMode.reply.action', 'Reply')}</Tooltip.Content>
                </Tooltip.Root>
              </Tooltip.Provider>
            ) : null}
          </div>
        ) : null}
      </div>
      {onResendUndelivered ? (
        <ResendUndeliveredDialog
          deliveryUnknown={isDeliveryUnknown}
          updateInterrupted={isUpdateInterrupted}
          open={resendDialogOpen}
          onOpenChange={setResendDialogOpen}
          isResending={isResending}
          onConfirm={() => {
            void handleConfirmResend();
          }}
        />
      ) : null}
    </div>
  );
};

function UserMessageAuthorAvatar({
  user,
  isMobile,
  showProfile,
}: {
  user?: SessionChatUser;
  isMobile: boolean;
  showProfile: boolean;
}) {
  const { t } = useTranslation();
  const displayName = resolveSenderDisplayName(user);
  // One rung on both shells: the 28/32 split was a size that had drifted rather
  // than a decision, and `@lody/ui`'s ladder has nothing between them.
  const avatar = <UserAvatar user={user} size="large" showIcon />;

  if (isMobile || !showProfile || !displayName) {
    return avatar;
  }

  return (
    <Popover.Root>
      <Popover.Trigger
        render={
          <button
            type="button"
            {...stylex.props(viewStyles.avatarButton)}
            aria-label={t('sessions.openSenderProfile', 'View profile for {{name}}', {
              name: displayName,
            })}
          >
            {avatar}
          </button>
        }
      />
      <Popover.Content
        side="left"
        align="start"
        sideOffset={10}
        padding="none"
        width="calc(var(--spacing) * 72)"
        xstyle={viewStyles.profilePopup}
        aria-label={t('sessions.senderProfile', 'Sender profile')}
      >
        <div {...stylex.props(viewStyles.profileBody)}>
          <UserAvatar user={user} size="xlarge" />
          <div {...stylex.props(viewStyles.profileColumn)}>
            <div {...stylex.props(activityTypography.body, viewStyles.profileName)}>
              {user?.name?.trim() || displayName}
            </div>
            {user?.email ? (
              <div
                {...stylex.props(activityTypography.footnote, viewStyles.profileEmail)}
                title={user.email}
              >
                {user.email}
              </div>
            ) : null}
          </div>
        </div>
      </Popover.Content>
    </Popover.Root>
  );
}

/**
 * Confirmation dialog behind the "Not delivered" label: resends the
 * undelivered turn's exact content as a NEW message (the old turn is never
 * revived). The row's label is the only entry point.
 */
const ResendUndeliveredDialog = ({
  open,
  onOpenChange,
  isResending,
  onConfirm,
  deliveryUnknown = false,
  updateInterrupted = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isResending: boolean;
  onConfirm: () => void;
  deliveryUnknown?: boolean;
  updateInterrupted?: boolean;
}) => {
  const { t } = useTranslation();
  if (updateInterrupted)
    return (
      <AlertDialog.Root open={open} onOpenChange={onOpenChange}>
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>
              {t('sessions.messageStatus.interruptedByUpdate', 'Interrupted by update')}
            </AlertDialog.Title>
            <AlertDialog.Description>
              {t(
                'sessions.resendUndelivered.updateDescription',
                'A machine update interrupted this message. Work it already did is kept. Continue sends the same content as a new message.'
              )}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel disabled={isResending}>
              {t('common.cancel', 'Cancel')}
            </AlertDialog.Cancel>
            <AlertDialog.Action disabled={isResending} onClick={onConfirm}>
              {isResending ? (
                <Spinner {...stylex.props(viewStyles.resendSpinner)} strokeWidth={2} />
              ) : null}
              {t('sessions.resendUndelivered.continue', 'Continue')}
            </AlertDialog.Action>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
    );
  return (
    <AlertDialog.Root open={open} onOpenChange={onOpenChange}>
      <AlertDialog.Content>
        <AlertDialog.Header>
          <AlertDialog.Title>
            {deliveryUnknown
              ? t('sessions.messageStatus.deliveryUnknown', 'Application unknown')
              : t('sessions.resendUndelivered.title', 'Message not delivered')}
          </AlertDialog.Title>
          <AlertDialog.Description>
            {deliveryUnknown
              ? t(
                  'sessions.resendUndelivered.unknownDescription',
                  'The agent may already have applied this guidance. Sending it as a new message could repeat work. Send again?'
                )
              : t(
                  'sessions.resendUndelivered.description',
                  'This message never reached the agent, so it did not run. Resend the same content as a new message?'
                )}
          </AlertDialog.Description>
        </AlertDialog.Header>
        <AlertDialog.Footer>
          <AlertDialog.Cancel disabled={isResending}>
            {t('common.cancel', 'Cancel')}
          </AlertDialog.Cancel>
          <AlertDialog.Action disabled={isResending} onClick={onConfirm}>
            {isResending ? (
              <Spinner {...stylex.props(viewStyles.iconSmPlain)} strokeWidth={2} />
            ) : null}
            {t('sessions.resendUndelivered.action', 'Resend message')}
          </AlertDialog.Action>
        </AlertDialog.Footer>
      </AlertDialog.Content>
    </AlertDialog.Root>
  );
};

type AssistantTurnUsageRow = {
  key: string;
  label: string;
  value: number;
  detail?: string;
  /** Preformatted value for rows whose unit is not a compact token count. */
  display?: string;
  title?: string;
};

/** Tokens and estimated cost this turn consumed, in compact product-language units. */
const AssistantTurnUsageRows = ({ usage }: { usage: SessionTurnTokenUsage }) => {
  const { t, i18n } = useTranslation();
  const locale = toIntlLocaleOrEn(i18n.resolvedLanguage ?? i18n.language);
  const exact = new Intl.NumberFormat(locale);
  const costUSD = usage.costUSD;
  /* Per-turn costs are small enough that cents hide the number; keep two
     fraction digits and spend more only where they carry information. */
  const formatCost = (value: number): string => {
    const abs = Math.abs(value);
    return formatUsdAmount(value, locale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: abs > 0 && abs < 0.01 ? 8 : abs < 1 ? 4 : 2,
    });
  };
  const rows: AssistantTurnUsageRow[] = [
    {
      key: 'input',
      label: t('sessions.turnConfig.inputTokens', 'Input'),
      value: usage.inputTokens,
      detail: undefined,
    },
    {
      key: 'output',
      label: t('sessions.turnConfig.outputTokens', 'Output'),
      // Stored output excludes reasoning; the turn's output is both.
      value: usage.outputTokens + usage.reasoningOutputTokens,
      detail:
        usage.reasoningOutputTokens > 0
          ? t('sessions.turnConfig.outputDetail', 'Reasoning {{reasoning}}', {
              reasoning: exact.format(usage.reasoningOutputTokens),
            })
          : undefined,
    },
    {
      key: 'cache',
      label: t('sessions.turnConfig.cacheTokens', 'Cache'),
      value: usage.cacheReadInputTokens + usage.cacheCreationInputTokens,
      detail: t('sessions.turnConfig.cacheDetail', 'Read {{read}} · Write {{write}}', {
        read: exact.format(usage.cacheReadInputTokens),
        write: exact.format(usage.cacheCreationInputTokens),
      }),
    },
    ...(typeof costUSD === 'number'
      ? [
          {
            key: 'cost',
            label: t('sessions.turnConfig.costEstimate', 'Cost estimate'),
            value: costUSD,
            display: formatCost(costUSD),
            title: t(
              'sessions.turnConfig.costHint',
              "Estimated from the provider's reported usage, not an invoice."
            ),
          },
        ]
      : []),
  ];
  return (
    <div {...stylex.props(viewStyles.turnMetaPanel)}>
      <div {...stylex.props(activityTypography.caption, viewStyles.turnMetaHeading)}>
        {t('sessions.turnConfig.tokens', 'Tokens')}
      </div>
      <dl>
        {rows.map((row) => (
          <div
            key={row.key}
            data-turn-cost={row.key === 'cost' ? '' : undefined}
            {...stylex.props(activityTypography.caption, viewStyles.turnMetaRow)}
          >
            <dt {...stylex.props(viewStyles.turnMetaLabel)}>{row.label}</dt>
            <dd
              {...stylex.props(viewStyles.usageValue)}
              title={row.title ?? [exact.format(row.value), row.detail].filter(Boolean).join(' · ')}
            >
              {row.display ?? formatCompactNumber(row.value, locale)}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
};

/** Ticks once a second while the popover is open; a closed popover mounts none of this. */
const TURN_TIMING_SAMPLE_MS = 1_000;

/**
 * When the turn started, how long it has run or took, and — while it is live —
 * how long since the conversation last received an update, so a user can tell
 * a busy turn from a stuck one.
 */
const AssistantTurnTimingRows = ({
  message,
  isLive,
}: {
  message: SessionHistoryParsed;
  isLive: boolean;
}) => {
  const { t, i18n } = useTranslation();
  const nowMs = useStableNow(TURN_TIMING_SAMPLE_MS).getTime();
  const runningLiveness = useRunningTurnLiveness(nowMs);
  const rows = buildAssistantTurnTimingRows(message, {
    liveness: isLive ? runningLiveness : null,
    nowMs,
  });
  if (rows.length === 0) return null;
  const locale = toIntlLocale(i18n.resolvedLanguage ?? i18n.language);
  const durationUnitLabels = getDurationUnitLabels(t);
  const formatDuration = (ms: number) => formatDurationCompact(ms, durationUnitLabels);
  /* Only `updated` carries a time. Every other state says why there is none
     instead of guessing, so a catch-up import or a permission wait never reads
     as fresh output or as a stuck agent. */
  const displayLiveness = (
    liveness: TurnLiveness
  ): { value: string; title?: string; warning?: boolean } => {
    switch (liveness.kind) {
      case 'offline':
        return {
          value: t('sessions.turnTiming.offline', 'Disconnected'),
          title: t(
            'sessions.turnTiming.offlineHint',
            "This device isn't receiving updates, so it can't tell whether the agent is still working."
          ),
          warning: true,
        };
      case 'awaitingUser':
        return {
          value: t('sessions.turnTiming.awaitingUser', 'Waiting for you'),
          title: t(
            'sessions.turnTiming.awaitingUserHint',
            'The agent is waiting for your decision, not stuck.'
          ),
        };
      case 'syncing':
        return {
          value: '—',
          title: t('sessions.turnTiming.syncingHint', 'Catching up with this conversation.'),
        };
      case 'noUpdateYet':
        return {
          value: '—',
          title: t(
            'sessions.turnTiming.noUpdateYet',
            'No new output has arrived since live updates started on this device.'
          ),
        };
      case 'updated':
        break;
    }
    return {
      value: t('sessions.turnTiming.ago', {
        duration: formatDuration(liveness.sinceMs),
        defaultValue: '{{duration}} ago',
      }),
      title: liveness.stale
        ? t(
            'sessions.turnTiming.staleHint',
            'No update for a while. The agent may be running a long command, or it may be stuck.'
          )
        : undefined,
      warning: liveness.stale,
    };
  };
  const display = (
    row: AssistantTurnTimingRow
  ): { label: string; value: string; title?: string; warning?: boolean } => {
    switch (row.kind) {
      case 'started': {
        const clock = formatTurnClockTime(row.atMs, { locale, nowMs });
        const running = row.runningMs === null ? '' : formatDuration(row.runningMs);
        return {
          label: t('sessions.turnTiming.started', 'Started'),
          value: running
            ? t('sessions.turnTiming.startedRunning', {
                time: clock.short,
                duration: running,
                defaultValue: '{{time}} · running {{duration}}',
              })
            : clock.short,
          title: clock.full,
        };
      }
      case 'ended': {
        const clock = formatTurnClockTime(row.atMs, { locale, nowMs });
        return {
          label: t('sessions.turnTiming.ended', 'Ended'),
          value: clock.short,
          title: clock.full,
        };
      }
      case 'duration':
        return {
          label: t('sessions.turnTiming.duration', 'Duration'),
          value: formatDuration(row.durationMs),
        };
      case 'lastUpdate':
        break;
    }
    return {
      label: t('sessions.turnTiming.lastUpdate', 'Last update'),
      ...displayLiveness(row.liveness),
    };
  };
  return (
    <div {...stylex.props(viewStyles.turnMetaPanel)} data-turn-timing="">
      <div {...stylex.props(activityTypography.caption, viewStyles.turnMetaHeading)}>
        {t('sessions.turnTiming.title', 'Timing')}
      </div>
      <dl>
        {rows.map((row) => {
          const { label, value, title, warning } = display(row);
          return (
            <div
              key={row.kind}
              {...stylex.props(activityTypography.caption, viewStyles.turnMetaRow)}
            >
              <dt {...stylex.props(viewStyles.turnMetaLabel)}>{label}</dt>
              <dd
                {...stylex.props(
                  warning ? viewStyles.turnMetaValueWarning : viewStyles.turnMetaValue
                )}
                title={title}
                data-stale={warning ? '' : undefined}
              >
                {value}
              </dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
};

/** Hover tooltip + click popover for turn model / run-config. */
const AssistantTurnConfigInfoButton = ({
  message,
  sessionId,
  isLive = false,
  className,
  iconClassName,
}: {
  message: SessionHistoryParsed;
  sessionId: SessionId;
  /** The newest, unfinished turn: its timing counts up and reports liveness. */
  isLive?: boolean;
  className?: string;
  iconClassName?: string;
}) => {
  const { t } = useTranslation();
  const [configOpen, setConfigOpen] = useState(false);
  const avatarMetaAtom = useMemo(
    () =>
      selectAtom(
        sessionMetaAtomFamily(getSessionRoomId(sessionId)),
        selectAgentAvatarSessionMeta,
        agentAvatarSessionMetaEqual
      ),
    [sessionId]
  );
  const sessionAvatarMeta = useAtomValue(avatarMetaAtom);
  const avatarAgentConfig = useAtomValue(
    getAgentMetaByIdAtomFamily(sessionAvatarMeta.agentConfigId)
  );
  const configRows = useMemo(
    () => buildAssistantTurnConfigRows(message.modelInfo, message.inputConfig),
    [message.modelInfo, message.inputConfig]
  );
  const modelBaseName = message.modelInfo ? formatAssistantModelBaseName(message.modelInfo) : '';
  const tokenUsage = useMemo(
    () => readSessionTurnTokenUsage(message.tokenUsage),
    [message.tokenUsage]
  );
  if (configRows.length === 0 && !modelBaseName && !tokenUsage) {
    return null;
  }
  const tooltipPreview = (() => {
    if (configRows.length === 0) {
      return t('sessions.turnConfig.tooltipEmpty', 'No run configuration recorded for this turn');
    }
    const bits = configRows
      .filter((row) => row.label !== 'Model')
      .slice(0, 3)
      .map((row) => `${row.label}: ${row.value}`);
    if (bits.length === 0) {
      return modelBaseName || t('sessions.turnConfig.tooltip', 'View turn configuration');
    }
    return bits.join(' · ');
  })();

  return (
    <Popover.Root open={configOpen} onOpenChange={setConfigOpen}>
      <Tooltip.Provider>
        <Tooltip.Root>
          <Tooltip.Trigger
            render={
              <Popover.Trigger
                render={
                  <button
                    type="button"
                    {...withClassName(stylex.props(viewStyles.turnConfigButton), className)}
                    aria-label={t('sessions.turnConfig.open', 'Turn configuration')}
                    aria-expanded={configOpen}
                  >
                    <Info
                      {...withClassName(stylex.props(viewStyles.iconSmPlain), iconClassName)}
                      strokeWidth={2}
                    />
                  </button>
                }
              />
            }
          />
          {!configOpen ? (
            <Tooltip.Content
              side="top"
              className={stylex.props(viewStyles.turnConfigTooltip).className}
            >
              {tooltipPreview}
            </Tooltip.Content>
          ) : null}
        </Tooltip.Root>
      </Tooltip.Provider>
      <Popover.Content
        align="start"
        side="bottom"
        sideOffset={6}
        padding="none"
        gap="none"
        width="calc(var(--spacing) * 64)"
      >
        <div {...stylex.props(viewStyles.turnMetaHeadingBorder)}>
          <div
            {...stylex.props(
              activityTypography.caption,
              viewStyles.fontMedium,
              viewStyles.foreground
            )}
          >
            {t('sessions.turnConfig.title', 'Turn configuration')}
          </div>
        </div>
        <dl {...stylex.props(viewStyles.turnConfigRows)}>
          {configRows.map((row) => (
            <div
              key={row.label}
              {...stylex.props(activityTypography.caption, viewStyles.turnMetaRow)}
            >
              <dt {...stylex.props(viewStyles.turnMetaLabel)}>{row.label}</dt>
              <dd {...stylex.props(viewStyles.turnConfigValue)}>
                {row.label === 'Model' ? (
                  <AgentAvatar
                    {...stylex.props(viewStyles.iconSm)}
                    modelInfo={message.modelInfo}
                    cliType={sessionAvatarMeta.cliType}
                    agentType={sessionAvatarMeta.agentType}
                    env={avatarAgentConfig?.env ?? sessionAvatarMeta.env}
                  />
                ) : null}
                <span {...stylex.props(viewStyles.turnConfigValueText)}>{row.value}</span>
              </dd>
            </div>
          ))}
          {configRows.length === 0 && !tokenUsage ? (
            <p {...stylex.props(activityTypography.caption, viewStyles.mutedForeground)}>
              {t('sessions.turnConfig.empty', 'No configuration recorded for this turn.')}
            </p>
          ) : null}
        </dl>
        <AssistantTurnTimingRows message={message} isLive={isLive} />
        {tokenUsage ? <AssistantTurnUsageRows usage={tokenUsage} /> : null}
      </Popover.Content>
    </Popover.Root>
  );
};

/* The reply uses body text; group summaries and steps share the secondary
   control role at regular weight. Steps carry no glyphs: the verb already says
   what kind of step it is, and a column of icons was a second list beside it. */
const activityTypography = stylex.create({
  control: { fontSize: textScale.subheadlineSize, lineHeight: textScale.subheadlineLeading },
  body: { fontSize: textScale.bodySize, lineHeight: textScale.bodyLeading },
  footnote: { fontSize: textScale.footnoteSize, lineHeight: textScale.footnoteLeading },
  caption: { fontSize: textScale.captionSize, lineHeight: textScale.captionLeading },
});
const ACTIVITY_PROCESS_TEXT_CLASS = cn(stylex.props(conversationSurface.processText).className);
const ACTIVITY_STEP_BODY_CLASS = cn(stylex.props(conversationSurface.processText).className);

/* The collapsed activity group's label type; the live status row reuses it so
   "Working" reads as the next group label, not a separate widget. */
/** A one-line process status ("Context compacted"): the group header's box and type. */
const PROCESS_STATUS_LINE_CLASS = (isMobile: boolean) =>
  cn(
    stylex.props(conversationSurface.processLine).className,
    isMobile
      ? cn(stylex.props(viewStyles.processLineMobile).className, ACTIVITY_PROCESS_TEXT_CLASS)
      : stylex.props(activityTypography.body).className
  );

/** Last intended rotate after a click. Survives Virtua remounting the row. */
const pendingDisclosureRotate = new Map<string, boolean>();

function ProcessDisclosureButton({
  id,
  label,
  expanded,
  onExpandedChange,
  shimmer = false,
  liveMessage,
  sticky = false,
}: {
  id: string;
  label: string;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  /** The group is the live bottom of a working turn: its label shimmers. */
  shimmer?: boolean;
  /** Set while the label carries the live status: it shows the running duration. */
  liveMessage?: LiveActivityMessage;
  /** Rendered in the pinned work-group overlay at the top of the viewport. */
  sticky?: boolean;
}) {
  const isMobile = useIsMobile();
  const chevronRef = useRef<HTMLSpanElement>(null);

  const applyRotate = (next: boolean, animate: boolean) => {
    const el = chevronRef.current;
    if (!el) return;
    el.style.transition = animate ? 'transform 200ms ease-out' : 'none';
    el.style.transform = next ? 'rotate(90deg)' : 'rotate(0deg)';
  };

  useLayoutEffect(() => {
    const pending = pendingDisclosureRotate.get(id);
    const target = expanded ? 'rotate(90deg)' : 'rotate(0deg)';
    if (pending === expanded) {
      pendingDisclosureRotate.delete(id);
      if (chevronRef.current?.style.transform === target) return undefined;
      applyRotate(!expanded, false);
      const frame = requestAnimationFrame(() => applyRotate(expanded, true));
      return () => cancelAnimationFrame(frame);
    }
    applyRotate(expanded, false);
    return undefined;
  }, [id, expanded]);

  const chevron = (
    <span {...stylex.props(viewStyles.chevron, !isMobile && viewStyles.chevronHoverOnly)}>
      <span ref={chevronRef} {...stylex.props(viewStyles.chevronInner)}>
        <ChevronRight
          {...stylex.props(isMobile ? viewStyles.processIcon : viewStyles.chevronIconEm)}
        />
      </span>
    </span>
  );
  const title = (
    <span
      {...withClassName(
        stylex.props(
          isMobile ? viewStyles.activityGroupLabelMobile : viewStyles.activityGroupLabelDesktop,
          isMobile ? conversationSurface.processText : activityTypography.control
        ),
        shimmer ? 'agent-shimmer' : undefined
      )}
    >
      {liveMessage ? <LiveActivityLabel label={label} message={liveMessage} /> : label}
    </span>
  );
  return (
    <button
      type="button"
      {...withClassName(
        stylex.props(
          stylex.defaultMarker(),
          conversationSurface.disclosure,
          isMobile && conversationSurface.mobileDisclosure,
          sticky && viewStyles.stickyDisclosureButton
        ),
        cn('group', isMobile ? ACTIVITY_PROCESS_TEXT_CLASS : undefined)
      )}
      onClick={() => {
        const next = !expanded;
        pendingDisclosureRotate.set(id, next);
        applyRotate(next, true);
        onExpandedChange(next);
      }}
      aria-expanded={expanded}
      data-conversation-disclosure={sticky ? undefined : 'group'}
      data-work-group-header-id={sticky ? undefined : id}
      data-sticky-work-group-button={sticky ? id : undefined}
    >
      {/* Label first on every layout: it starts on the prose rail, and the
          chevron (always shown on touch, hover-only on desktop) trails it. */}
      {title}
      {chevron}
    </button>
  );
}

const ActivityGroupHeader = ({
  id,
  summary,
  expanded,
  onExpandedChange,
  shimmer,
  liveMessage,
  sticky,
}: {
  id: string;
  summary: AssistantActivitySummary;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  shimmer?: boolean;
  liveMessage?: LiveActivityMessage;
  sticky?: boolean;
}) => {
  const { t } = useTranslation();
  const parts: string[] = [];
  if (summary.commandCount > 0) {
    parts.push(t('sessions.toolActivity.commands', { count: summary.commandCount }));
  }
  if (summary.readFileCount > 0) {
    parts.push(t('sessions.toolActivity.readFiles', { count: summary.readFileCount }));
  }
  if (summary.editFileCount > 0) {
    parts.push(t('sessions.toolActivity.editedFiles', { count: summary.editFileCount }));
  }
  if (summary.searchCount > 0) {
    parts.push(t('sessions.toolActivity.searches', { count: summary.searchCount }));
  }
  if (summary.fetchCount > 0) {
    parts.push(t('sessions.toolActivity.fetches', { count: summary.fetchCount }));
  }
  if (summary.otherCount > 0) {
    parts.push(t('sessions.toolActivity.tools', { count: summary.otherCount }));
  }
  const label =
    parts.join(' · ') || (summary.hasThought ? t('sessions.toolActivity.thought', 'Thought') : '');
  if (!label) return null;
  return (
    <ProcessDisclosureButton
      id={id}
      label={label}
      expanded={expanded}
      onExpandedChange={onExpandedChange}
      shimmer={shimmer}
      liveMessage={liveMessage}
      sticky={sticky}
    />
  );
};

const WorkedGroupHeader = ({
  id,
  durationMs,
  expanded,
  isLive,
  onExpandedChange,
  sticky,
}: {
  id: string;
  durationMs: number | null;
  expanded: boolean;
  isLive: boolean;
  onExpandedChange: (expanded: boolean) => void;
  sticky?: boolean;
}) => {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const durationUnitLabels = getDurationUnitLabels(t);
  /* Mobile moves the turn duration to the footer action bar, where it also
     keeps the copy button clear of the session drawer's left-edge back-swipe
     strip. Both rows read the same `resolveSessionHistoryDurationMs(message)`,
     so keeping it here too would print the same "Worked for 12s" twice, a few
     rows apart. The header falls back to its existing no-duration copy. */
  const effectiveDurationMs = isMobile ? null : durationMs;
  const durationLabel =
    effectiveDurationMs === null
      ? ''
      : formatDurationCompact(effectiveDurationMs, durationUnitLabels);
  const label = isLive
    ? t('sessions.working', 'Working')
    : durationLabel
      ? t('sessions.workedFor', {
          duration: durationLabel,
          defaultValue: 'Worked for {{duration}}',
        })
      : t('sessions.finishedWorking', 'Finished working');

  return (
    <ProcessDisclosureButton
      id={id}
      label={label}
      expanded={expanded}
      onExpandedChange={onExpandedChange}
      sticky={sticky}
    />
  );
};

/** Icon + body shell shared by thought / tool steps in a process group. */
function ActivityProcessStep({
  icon,
  children,
  className,
  flush = false,
}: {
  icon?: ReactNode;
  children: ReactNode;
  className?: string;
  flush?: boolean;
}) {
  return (
    <div
      {...withClassName(
        stylex.props(conversationSurface.processStep, flush && conversationSurface.thoughtStep),
        cn(ACTIVITY_PROCESS_TEXT_CLASS, className)
      )}
    >
      {icon ? <span {...stylex.props(viewStyles.activityStepIcon)}>{icon}</span> : null}
      <div {...stylex.props(viewStyles.activityStepBody)}>{children}</div>
    </div>
  );
}

const AssistantToolCallVirtualRow = memo(
  function AssistantToolCallVirtualRow({
    messageId,
    entry,
    onFilePathClick,
    fontSize,
  }: {
    messageId: string;
    entry: AssistantToolCallRenderItem;
    onFilePathClick?: (filePath: string) => void;
    fontSize: ConversationFontSize;
  }) {
    const cachedExpanded = getExpandState(messageId).expandedByIndex[entry.itemIndex];
    const [expanded, setExpandedState] = useState(cachedExpanded ?? false);
    const setExpanded = useCallback(
      (next: boolean) => {
        setExpandedState(next);
        const cached = getExpandState(messageId);
        setExpandState(messageId, {
          ...cached,
          expandedByIndex: {
            ...cached.expandedByIndex,
            [entry.itemIndex]: next,
          },
        });
      },
      [entry.itemIndex, messageId]
    );

    return (
      <ToolCallCard
        toolCall={entry.content}
        expanded={expanded}
        onExpandedChange={setExpanded}
        onFilePathClick={onFilePathClick}
        inlineOutput
        fontSize={fontSize}
      />
    );
  },
  // The streaming turn's layout is recomputed per delta, so `entry` wrappers are
  // fresh objects even for tool calls that did not change — but `entry.content`
  // is the parsed history item, whose identity loro-mirror preserves for
  // unchanged sub-trees. Comparing it keeps completed tool calls (and their
  // terminal-preview scans) out of the per-token render path.
  (prev, next) =>
    prev.messageId === next.messageId &&
    prev.entry.content === next.entry.content &&
    prev.entry.itemIndex === next.entry.itemIndex &&
    prev.onFilePathClick === next.onFilePathClick &&
    prev.fontSize === next.fontSize
);

/** Uses the parent conversation's content and activity renderers without search registration. */
export const SubagentRunHistory = ({
  task,
  fontSize,
  onFilePathClick,
}: {
  task: SubagentTask;
  fontSize: ConversationFontSize;
  onFilePathClick?: (filePath: string) => void;
}) => {
  const { t } = useTranslation();
  if (!task.run) return null;
  return (
    <SubagentRunMessageList
      key={task.taskId}
      task={task}
      renderActivityHeader={(props) => <ActivityGroupHeader {...props} />}
      renderItem={(item, streaming) => {
        switch (item.type) {
          case 'text':
            return (
              <MarkdownBlock
                text={item.text}
                size={fontSize}
                isStreaming={streaming}
                onFilePathClick={onFilePathClick}
              />
            );
          case 'thought':
            return (
              <ActivityProcessStep>
                <span {...stylex.props(subagentHistoryStyles.thoughtLabel)}>
                  {streaming
                    ? t('sessions.toolActivity.thinking', 'Thinking…')
                    : t('sessions.toolActivity.thought', 'Thought')}
                </span>
                <MarkdownRenderer
                  text={item.text}
                  size={fontSize}
                  compact
                  className={ACTIVITY_STEP_BODY_CLASS}
                  isStreaming={streaming}
                  onAgentFileLinkClick={onFilePathClick}
                />
              </ActivityProcessStep>
            );
          case 'tool_call':
            return (
              <ToolCallCard
                toolCall={item}
                fontSize={fontSize}
                inlineOutput
                onFilePathClick={onFilePathClick}
              />
            );
          case 'plan':
            return <PlanBlock entries={item.entries} fontSize={fontSize} />;
          default:
            return null;
        }
      }}
    />
  );
};

const AssistantSubagentTasksRow = ({
  message,
  sessionId,
  fontSize,
  onFilePathClick,
}: {
  message: SessionHistoryParsed;
  sessionId: SessionId;
  fontSize: ConversationFontSize;
  onFilePathClick?: (filePath: string) => void;
}) => {
  const tasks = useMemo(() => collectSubagentTasks(message.items), [message.items]);
  const renderHistory = useCallback(
    (task: SubagentTask) => (
      <SubagentRunHistory task={task} fontSize={fontSize} onFilePathClick={onFilePathClick} />
    ),
    [fontSize, onFilePathClick]
  );
  const runtime = useAtomValue(runtimeAtom);
  const session = useAtomValue(sessionMetaAtomFamily(getSessionRoomId(sessionId)));
  const machine = useAtomValue(getMachineMetaByIdAtomFamily(session?.machineId));
  const { t } = useTranslation();
  const onCancel =
    runtime && session?.machineId && machineSupportsSubagentCancellation(machine)
      ? async (taskId: string) => {
          const response = await runtime.requestSessionCancel(
            session.machineId,
            sessionId,
            message.id,
            {
              subagentTaskId: taskId,
              timeoutMs: 30_000,
            }
          );
          if (!response?.success)
            throw new Error(response?.error || t('sessions.subagentTasks.cancelFailed'));
        }
      : undefined;
  return (
    <SubagentTaskPanel
      tasks={tasks}
      fontSize={fontSize}
      onCancel={onCancel}
      runCancellation={machineSupportsSubagentEvents(machine)}
      renderHistory={renderHistory}
    />
  );
};

/**
 * Does this top-level block paint a surface (card, attachment, plan) rather than
 * flow as prose? Surfaces are separate objects and take `cardSiblingGap`; prose
 * takes the tighter `turnSiblingGap` because its leading already separates it.
 */
const CARD_CONTENT_TYPES = new Set<MessageContent['type']>([
  'tool_call',
  'proposed_plan',
  'plan',
  'image',
  'image_group',
  'file',
]);

/** Tool calls that render as a one-line process status (no card surface). */
const isProcessStatusToolCall = (content: MessageContent): boolean =>
  content.type === 'tool_call' &&
  (content.activityKind === 'context_compaction' || content.activityKind === 'codex_retry');

const isCardContentBlock = (block: AssistantTurnRenderBlock): boolean =>
  block.kind === 'content' &&
  CARD_CONTENT_TYPES.has(block.entry.content.type) &&
  // "Context compacted" / "Retrying…" sit in the process rhythm, spaced like
  // the "Ran N commands" headers around them.
  !isProcessStatusToolCall(block.entry.content);

const isAssistantToolCallActivityEntry = (
  entry: AssistantActivityRenderItem
): entry is AssistantToolCallRenderItem => entry.content.type === 'tool_call';

/** Whether a live status below this row needs the same gap used between cards. */
const assistantRowPaintsSurface = (row: ChatVirtualRow | undefined): boolean => {
  if (row?.type !== 'assistant') return false;
  switch (row.content.kind) {
    case 'plan':
    case 'subagent_tasks':
    case 'coordinator_bubble':
    case 'coordinator_notice':
      return true;
    case 'content':
      return isCardContentBlock(row.content.block);
    case 'activity_detail':
      return isAssistantToolCallActivityEntry(row.content.entry);
    default:
      return false;
  }
};

// All props are primitives, so plain memo() keeps finished thoughts inside a
// still-streaming turn from re-rendering on every delta.
const AssistantThoughtVirtualRow = memo(function AssistantThoughtVirtualRow({
  messageId,
  itemIndex,
  text,
  showLabel: _showLabel,
  isThinking,
  isStreaming,
  fontSize,
}: {
  messageId: string;
  itemIndex: number;
  text: string;
  showLabel: boolean;
  isThinking: boolean;
  isStreaming: boolean;
  fontSize: ConversationFontSize;
}) {
  const { t } = useTranslation();
  // Thoughts keep answer typography and their original search identity inside
  // the shared activity group; its summary describes the adjacent tool calls.
  return (
    <ActivityProcessStep flush>
      <span {...stylex.props(viewStyles.visuallyHidden)}>
        {isThinking
          ? t('sessions.toolActivity.thinking', 'Thinking…')
          : t('sessions.toolActivity.thought', 'Thought')}
      </span>
      <MarkdownRenderer
        text={text}
        size={fontSize}
        isStreaming={isStreaming}
        muted
        searchBlockId={getThoughtSearchBlockId(messageId, itemIndex)}
      />
    </ActivityProcessStep>
  );
});

/**
 * Width reserved before the mobile assistant-turn action buttons, so the copy
 * button always clears the session drawer's left-edge back-swipe strip
 * (`EDGE_ZONE_PX` in `../mobile/mobile-edge-back-swipe`). The turn duration
 * renders inside it; the reserved width is what makes the guarantee hold even
 * when the duration is unknown.
 *
 * Kept as a local number rather than importing `EDGE_ZONE_PX`, which would pull
 * the gesture module into the conversation renderer's import graph.
 * `tests/assistant-turn-action-inset.test.ts` asserts the two stay in sync.
 */
export const MOBILE_TURN_ACTION_LEADING_INSET_PX = 48;

/**
 * The live counterpart of the mobile footer's "Worked for {duration}" label.
 * The live duration belongs in the active status itself (for example,
 * "Exploring (Worked for 35s)") rather than in a separate desktop footer row.
 * Mobile retains the explanatory label in its reserved action slot.
 *
 * While the turn runs, that leading slot used to stand empty — the slot is
 * reserved unconditionally (it is what pushes the copy button clear of the
 * back-swipe strip), so an in-flight turn showed two icons floating beside a
 * blank gutter. It now counts up from the turn's own `timestamp`, which is the
 * same anchor the finished label resolves from, so for a turn with no permission
 * wait the number stops at the end rather than jumping.
 *
 * KNOWN GAP: a turn that DID wait on permission steps down at finalization by
 * the length of that wait. The CLI accumulates the wait in its transient store
 * and writes `permissionWaitMs` onto the entry only through `finish-assistant`,
 * so while the turn is live the field is absent here and the live number
 * includes the user's own thinking time. Closing it needs the live wait state
 * published from the machine; see the note linked from `README.md`.
 *
 * Its own leaf component so that the tick re-renders this span alone: the
 * shared `useStableNow` ticker is subscribed here, never by the footer (which
 * every visible turn mounts) or by a finished turn (which has nothing to tick).
 */
/** Sample period for the live label; see the comment at its `useStableNow` call. */
const LIVE_TURN_DURATION_SAMPLE_MS = 300;

const LiveTurnDurationLabel = ({
  message,
}: {
  message: Pick<SessionHistoryParsed, 'timestamp' | 'permissionWaitMs'>;
}) => {
  const { t } = useTranslation();
  /* Sampled faster than it is displayed. The shared ticker's phase is set by
     whoever mounts first, not by this turn's start, so a 1s sample lands up to
     a full second away from the instant the elapsed span crosses a whole second
     — the digit would change at a visibly arbitrary moment and read as stale.
     Sampling at 300ms bounds that error to 300ms; the rendered string still
     changes once a second, so the extra samples cost a leaf re-render each and
     no DOM write. */
  const now = useStableNow(LIVE_TURN_DURATION_SAMPLE_MS);
  const durationMs = resolveLiveSessionHistoryDurationMs(message, now.getTime());
  if (durationMs === null) return null;
  const duration = formatDurationCompact(durationMs, getDurationUnitLabels(t));
  if (!duration) return null;
  return <>{t('sessions.workedFor', { duration, defaultValue: 'Worked for {{duration}}' })}</>;
};

type LiveActivityMessage = Pick<SessionHistoryParsed, 'timestamp' | 'permissionWaitMs'>;

/**
 * A live status label with the turn's running duration, e.g. "Exploring
 * (Worked for 35s)". Only this text re-renders on each tick.
 */
const LiveActivityLabel = ({ label, message }: { label: string; message: LiveActivityMessage }) => {
  const { t } = useTranslation();
  const now = useStableNow(LIVE_TURN_DURATION_SAMPLE_MS);
  const liveness = useRunningTurnLiveness(now.getTime());
  const durationUnitLabels = getDurationUnitLabels(t);
  const durationMs = resolveLiveSessionHistoryDurationMs(message, now.getTime());
  const duration = durationMs === null ? '' : formatDurationCompact(durationMs, durationUnitLabels);
  if (!duration) return <>{label}</>;
  /* A long quiet stretch is not proof of a stuck turn (a lint gate can run
     for minutes), so this only states the fact; the turn popover carries the
     detail and the warning tone. */
  const silenceMs = liveness ? resolveTurnSilenceMs(liveness) : null;
  if (silenceMs !== null) {
    return (
      <>
        {t('sessions.activityWithDurationSilent', {
          label,
          duration,
          silence: formatSilenceCompact(silenceMs, durationUnitLabels),
          defaultValue: '{{label}} (Worked for {{duration}} · no output for {{silence}})',
        })}
      </>
    );
  }
  return (
    <>
      {t('sessions.activityWithDuration', {
        label,
        duration,
        defaultValue: '{{label}} (Worked for {{duration}})',
      })}
    </>
  );
};

const AssistantForkButton = ({
  turnId,
  xstyle,
  isForking,
  worktreeAvailability,
  onFork,
  onWorktreeMenuOpen,
}: {
  turnId: string;
  xstyle?: stylex.StyleXStyles;
  isForking?: boolean;
  worktreeAvailability: SessionForkWorktreeAvailability;
  onFork?: (turnId: string, destination?: SessionForkDestination) => void;
  onWorktreeMenuOpen?: () => void;
}) => {
  const { t } = useTranslation();
  const [menuOpen, setMenuOpen] = useState(false);
  const { copyContext } = useContext(SessionChatActionContext);
  const button = (
    <Button
      type="button"
      variant="ghost"
      icon
      height="calc(var(--spacing) * 7)"
      width="calc(var(--spacing) * 7)"
      className={stylex.props(messageActionButtonTheme, messageActionInkTheme).className}
      xstyle={xstyle}
      aria-label={t('sessions.forkSession', 'Fork session')}
    >
      {isForking ? (
        <Spinner {...stylex.props(viewStyles.iconSmPlain)} />
      ) : (
        <GitFork {...stylex.props(viewStyles.iconSmPlain)} />
      )}
    </Button>
  );

  return (
    <SessionForkDestinationMenu
      open={menuOpen}
      onOpenChange={(open) => {
        setMenuOpen(open);
        if (open) onWorktreeMenuOpen?.();
      }}
      worktreeAvailability={worktreeAvailability}
      nativeForkAvailable={!!onFork && !isForking}
      onCopyContext={copyContext ? () => copyContext(turnId) : undefined}
      onSelect={(destination) => onFork?.(turnId, destination)}
    >
      {button}
    </SessionForkDestinationMenu>
  );
};

export const AssistantTurnFooter = ({
  message,
  sessionId,
  fileDiffOverride,
  assistantActions,
  onFileDiffClick,
  showDuration,
  isLive = false,
  isTurnHovered,
  isLatestTurn = false,
  onFork,
  forkWorktreeAvailability = 'hidden',
  onForkWorktreeMenuOpen,
  isForking,
}: {
  message: SessionHistoryParsed;
  sessionId: SessionId;
  fileDiffOverride?: readonly AssistantEditedFileEntry[];
  assistantActions?: AssistantMessageAction[];
  onFileDiffClick?: (turnId: string, filePath: string) => void;
  showDuration: boolean;
  /** This turn is the live one: its duration slot counts up. */
  isLive?: boolean;
  isTurnHovered: boolean;
  /** The conversation's newest assistant turn: on mobile its actions rest visible. */
  isLatestTurn?: boolean;
  onFork?: (turnId: string, destination?: SessionForkDestination) => void;
  forkWorktreeAvailability?: SessionForkWorktreeAvailability;
  onForkWorktreeMenuOpen?: () => void;
  isForking?: boolean;
}) => {
  const { t, i18n } = useTranslation();
  const { copyContext } = useContext(SessionChatActionContext);
  const isMobile = useIsMobile();
  const mobileActionsRevealed = useMobileMessageActionsRevealed(message.id);
  const [didCopy, setDidCopy] = useState(false);
  const textContent = useMemo(
    () =>
      getTextContentFromMessageItems(
        buildAssistantMessageRenderItems(message.items).map((entry) => entry.content)
      ),
    [message.items]
  );
  const hasCopyableText = textContent.trim().length > 0;
  const copyWorkspaceId = useSessionCopyWorkspaceId();
  const fileDiffs = fileDiffOverride ?? message.fileDiff ?? EMPTY_EDITED_FILE_ENTRIES;
  const durationUnitLabels = getDurationUnitLabels(t);
  const durationMs = resolveSessionHistoryDurationMs(message);
  const durationLabel =
    durationMs === null ? '' : formatDurationCompact(durationMs, durationUnitLabels);
  const showFinishedMetadata = message.finished === true;
  const showStreamingContextCopy = !showFinishedMetadata && !!copyContext;
  /* Mobile: no completion timestamp — model meta + Worked-for already carry
     enough chrome; the stamp only adds a second clock under the answer. */
  const completionTimestampLabel = isMobile
    ? ''
    : formatConversationTimestamp(message.endedAt, {
        locale: toIntlLocale(i18n.resolvedLanguage ?? i18n.language),
      });
  const hasTurnConfigInfo = hasAssistantTurnConfigInfo(message);
  /* Mobile shows the duration here for EVERY finished turn, ignoring
     `showDuration`: `WorkedGroupHeader` drops it on mobile (it would otherwise
     print the identical `resolveSessionHistoryDurationMs` value twice per turn),
     so this footer is the single place the turn duration appears. */
  const mobileDurationLabel =
    isMobile && durationLabel
      ? t('sessions.workedFor', {
          duration: durationLabel,
          defaultValue: 'Worked for {{duration}}',
        })
      : '';
  const hasActionBarContent =
    hasCopyableText ||
    completionTimestampLabel.length > 0 ||
    (durationLabel.length > 0 && (isMobile || showDuration)) ||
    hasTurnConfigInfo;
  const showActionBar = hasActionBarContent || onFork !== undefined || !!copyContext;
  /* Touch has no hover: only the newest turn's buttons rest visible, and a tap
     on an older turn reveals its own. The duration slot always stays. */
  const mobileButtonsHidden =
    isMobile && !isLatestTurn && !mobileActionsRevealed && !(showFinishedMetadata && isForking);

  const handleCopy = useCallback(async () => {
    if (!hasCopyableText) return;
    const ok = await writeTextToClipboard(
      normalizeSessionLinksForExport(textContent, copyWorkspaceId)
    );
    if (!ok) return;
    setDidCopy(true);
    window.setTimeout(() => setDidCopy(false), 1200);
  }, [hasCopyableText, textContent, copyWorkspaceId]);

  return (
    <div {...stylex.props(viewStyles.columnGap1)}>
      {showFinishedMetadata && fileDiffs.length > 0 ? (
        <AssistantEditedFiles
          files={fileDiffs}
          /* Mobile: quieter surface so the file card does not outrank the answer. */
          className={stylex.props(viewStyles.pt2).className}
          cardXstyle={isMobile ? viewStyles.editedFilesMobile : undefined}
          onFileClick={
            onFileDiffClick ? (filePath) => onFileDiffClick(message.id, filePath) : undefined
          }
        />
      ) : null}
      {(showFinishedMetadata || !!copyContext || hasTurnConfigInfo) && showActionBar ? (
        <div
          {...withClassName(
            stylex.props(
              activityTypography.caption,
              viewStyles.actionBar,
              isMobile ? viewStyles.actionBarMobile : viewStyles.actionBarDesktop,
              !isMobile && viewStyles.actionBarHidden,
              !isMobile &&
                (isTurnHovered || (showFinishedMetadata && isForking)) &&
                viewStyles.actionBarVisible,
              isMobile && conversationSurface.mobileTurnActions
            ),
            undefined
          )}
          data-assistant-turn-actions
          /* Whether the bar is showing: its opacity is the component's own
             StyleX style, and a stylesheet is not in the jsdom document a test
             renders in. */
          data-assistant-turn-actions-visible={
            isTurnHovered || (showFinishedMetadata && isForking) ? '' : undefined
          }
        >
          {/* Mobile leads with the turn duration, and that is load-bearing: the
             native session drawer owns a left-edge back-swipe strip, and no row
             inside the conversation `VList` can paint above it (virtua sets
             `contain: strict`, so the list is its own stacking context and the
             composer's `z-40` trick does not reach here). A leading copy button
             lands inside that strip and is all but untappable, so this label is
             what pushes the cluster clear of it. The reserved min-width holds
             even when the duration is unknown and the text is empty.
             Desktop keeps the duration AFTER the buttons (see below). */}
          {isMobile ? (
            <span
              {...stylex.props(viewStyles.actionBarLead)}
              style={{ minWidth: MOBILE_TURN_ACTION_LEADING_INSET_PX }}
            >
              {showFinishedMetadata ? (
                mobileDurationLabel
              ) : isLive ? (
                <LiveTurnDurationLabel message={message} />
              ) : (
                ''
              )}
            </span>
          ) : null}
          {/* Keep the leading button inside the column; only the trailing hover
             area bleeds into the metadata gap. Mobile retains its leading slot. */}
          {hasCopyableText || hasTurnConfigInfo || onFork || copyContext ? (
            <div
              {...stylex.props(
                viewStyles.actionBarButtons,
                mobileButtonsHidden && viewStyles.invisible
              )}
              data-mobile-actions-hidden={mobileButtonsHidden ? '' : undefined}
            >
              {showStreamingContextCopy ? (
                <Tooltip.Provider>
                  <Tooltip.Root>
                    <Tooltip.Trigger
                      delay={500}
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          icon
                          height="calc(var(--spacing) * 7)"
                          width="calc(var(--spacing) * 7)"
                          className={
                            stylex.props(messageActionButtonTheme, messageActionInkTheme).className
                          }
                          onClick={() => copyContext?.(message.id)}
                          aria-label={t('sessions.copyContextMarkdown', 'Copy context as Markdown')}
                        >
                          <Copy {...stylex.props(viewStyles.iconSmPlain)} />
                        </Button>
                      }
                    />
                    <Tooltip.Content>
                      {t('sessions.copyContextMarkdown', 'Copy context as Markdown')}
                    </Tooltip.Content>
                  </Tooltip.Root>
                </Tooltip.Provider>
              ) : showFinishedMetadata && hasCopyableText ? (
                <Tooltip.Provider>
                  <Tooltip.Root>
                    <Tooltip.Trigger
                      delay={500}
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          icon
                          height="calc(var(--spacing) * 7)"
                          width="calc(var(--spacing) * 7)"
                          className={
                            stylex.props(messageActionButtonTheme, messageActionInkTheme).className
                          }
                          onClick={() => {
                            void handleCopy();
                          }}
                          aria-label={t('sessions.copyResponse', 'Copy response')}
                        >
                          {didCopy ? (
                            <Check {...stylex.props(viewStyles.iconSmPlain)} />
                          ) : (
                            <Copy {...stylex.props(viewStyles.iconSmPlain)} />
                          )}
                        </Button>
                      }
                    />
                    <Tooltip.Content>
                      {didCopy
                        ? t('common.copied', 'Copied')
                        : t('sessions.copyResponse', 'Copy response')}
                    </Tooltip.Content>
                  </Tooltip.Root>
                </Tooltip.Provider>
              ) : null}
              {/* The turn config lives below the output on every layout, and is
                  known from the moment the turn opens: no need to wait for it to end. */}
              {hasTurnConfigInfo ? (
                <AssistantTurnConfigInfoButton
                  message={message}
                  sessionId={sessionId}
                  isLive={isLive}
                  className={stylex.props(viewStyles.turnConfigButtonSize).className}
                />
              ) : null}
              {showFinishedMetadata && (onFork || copyContext) ? (
                <AssistantForkButton
                  turnId={message.id}
                  xstyle={viewStyles.forkFooterSpacing}
                  isForking={isForking}
                  worktreeAvailability={forkWorktreeAvailability}
                  onFork={showFinishedMetadata ? onFork : undefined}
                  onWorktreeMenuOpen={onForkWorktreeMenuOpen}
                />
              ) : null}
            </div>
          ) : null}
          {showFinishedMetadata && completionTimestampLabel ? (
            <span {...stylex.props(viewStyles.tabular)}>{completionTimestampLabel}</span>
          ) : null}
          {showFinishedMetadata && !isMobile && showDuration && durationLabel ? (
            <>
              {completionTimestampLabel ? <span aria-hidden="true">·</span> : null}
              <span {...stylex.props(viewStyles.tabular)}>{durationLabel}</span>
            </>
          ) : null}
        </div>
      ) : null}
      {(assistantActions?.length ?? 0) > 0 ? (
        <div {...stylex.props(viewStyles.actionButtons)}>
          {assistantActions?.map((action) => {
            const Icon = action.icon;
            const isAccent = action.tone === 'accent';
            return (
              <Button
                key={action.id}
                type="button"
                variant={isAccent ? 'primary' : 'secondary'}
                size="small"
                height="calc(var(--spacing) * 8)"
                fontWeight="var(--font-weight-medium)"
                xstyle={[
                  viewStyles.footerAction,
                  isAccent ? viewStyles.footerActionAccent : viewStyles.footerActionNeutral,
                ]}
                onClick={action.onClick}
                disabled={action.disabled}
              >
                {Icon ? <Icon {...stylex.props(viewStyles.iconSmPlain)} /> : null}
                {action.label}
              </Button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
};

const AssistantPlanVirtualRow = ({
  messageId,
  entries,
}: {
  messageId: string;
  entries: PlanEntryItem[];
}) => {
  const [open, setOpenState] = useState(getExpandState(messageId).planOpen);
  const setOpen = useCallback(
    (next: boolean) => {
      setOpenState(next);
      setExpandState(messageId, { ...getExpandState(messageId), planOpen: next });
    },
    [messageId]
  );
  return <SessionPlanBar entries={entries} open={open} onOpenChange={setOpen} />;
};

interface AssistantChatItemProps {
  row: AssistantChatVirtualRow;
  fileDiffOverride?: readonly AssistantEditedFileEntry[];
  assistantActions?: AssistantMessageAction[];
  onFork?: (turnId: string, destination?: SessionForkDestination) => void;
  forkWorktreeAvailability?: SessionForkWorktreeAvailability;
  onForkWorktreeMenuOpen?: () => void;
  isForking?: boolean;
  onFileDiffClick?: (turnId: string, filePath: string) => void;
  onFilePathClick?: (filePath: string) => void;
  onGroupExpandedChange: (
    messageId: string,
    groupKey: string,
    expanded: boolean,
    segmentKey: string
  ) => void;
  onWorkedGroupExpandedChange: (messageId: string, segmentKey: string, expanded: boolean) => void;
  onCoordinatorReadGroupExpandedChange?: (bubbleKeys: readonly string[], expanded: boolean) => void;
  onCoordinatorBubbleToggleRead?: (bubbleKey: string) => void;
  isTurnHovered: boolean;
  onTurnHoverChange: (messageId: string, hovered: boolean) => void;
  /** The conversation's newest assistant turn: on mobile its actions rest visible. */
  isLatestTurn: boolean;
  conversationFontSize: ConversationFontSize;
  /** This row is the live turn's collapsed bottom group: shimmer its label. */
  shimmerGroupHeader?: boolean;
  /** This row is the live turn's footer: the status sits above its actions. */
  liveStatus?: AgentActivityStatusProps | null;
  /** A bordered/card row above the status needs the wider object gap. */
  liveStatusFollowsSurface?: boolean;
}

// Rows for unchanged turns are reference-stable via `assistantTurnRowsCache`,
// but a global rebuild (expansion toggle, search change, new turn) re-allocates
// them. The `block`/`entry` refs inside still come from `assistantTurnLayoutCache`
// keyed on the (unchanged) message, so comparing those refs plus the scalar
// flags is exact — never compare `content` objects themselves by identity here.
const areAssistantVirtualContentsEqual = (
  a: AssistantVirtualContent,
  b: AssistantVirtualContent
): boolean => {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'plan':
    case 'subagent_tasks':
      return true;
    case 'coordinator_bubble':
      return (
        b.kind === 'coordinator_bubble' &&
        a.itemIndex === b.itemIndex &&
        a.isRunStart === b.isRunStart &&
        Boolean(a.isRead) === Boolean(b.isRead) &&
        a.entry.id === b.entry.id &&
        a.entry.body === b.entry.body &&
        a.entry.images === b.entry.images &&
        a.entry.files === b.entry.files
      );
    case 'coordinator_read_group_header':
      return (
        b.kind === 'coordinator_read_group_header' &&
        a.groupKey === b.groupKey &&
        a.count === b.count &&
        a.expanded === b.expanded &&
        a.bubbleKeys.length === b.bubbleKeys.length &&
        a.bubbleKeys.every((key, idx) => key === b.bubbleKeys[idx])
      );
    case 'coordinator_card':
      return (
        b.kind === 'coordinator_card' &&
        a.itemIndex === b.itemIndex &&
        a.entry.id === b.entry.id &&
        a.entry.card === b.entry.card &&
        a.entry.actions === b.entry.actions &&
        a.entry.actionResolutions === b.entry.actionResolutions &&
        a.entry.linkedSessionIds === b.entry.linkedSessionIds
      );
    case 'coordinator_notice':
      return (
        b.kind === 'coordinator_notice' && a.itemIndex === b.itemIndex && a.notice === b.notice
      );
    case 'worked_group_header':
      return (
        b.kind === 'worked_group_header' &&
        a.segmentKey === b.segmentKey &&
        a.expanded === b.expanded &&
        a.isLive === b.isLive &&
        a.durationMs === b.durationMs
      );
    case 'content':
      return b.kind === 'content' && a.block === b.block;
    case 'activity_group_header':
      return (
        b.kind === 'activity_group_header' &&
        a.block === b.block &&
        a.segmentKey === b.segmentKey &&
        a.expanded === b.expanded &&
        a.isThinking === b.isThinking
      );
    case 'activity_detail':
      return (
        b.kind === 'activity_detail' &&
        a.entry === b.entry &&
        a.groupKey === b.groupKey &&
        a.showThoughtLabel === b.showThoughtLabel &&
        a.isThinking === b.isThinking
      );
    case 'footer':
      /* `isLive` must be compared: when a newer turn displaces an abandoned
         unfinished one, the displaced turn's rebuilt row is identical except
         for this flag, and skipping the re-render would leave its counter
         running next to the new turn's — exactly the one-row bound the flag
         exists to enforce. */
      return b.kind === 'footer' && a.showDuration === b.showDuration && a.isLive === b.isLive;
    default:
      return false;
  }
};

/* Exported for `tests/chat-virtual-rows-identity.test.ts`: the memo's equality is
   the thing under test, and driving it through real rebuilt rows is a stronger
   check than restating the comparison over hand-built content. */
export const areAssistantChatVirtualRowsEqual = (
  a: AssistantChatVirtualRow,
  b: AssistantChatVirtualRow
): boolean =>
  a === b ||
  (a.item === b.item &&
    a.key === b.key &&
    a.messageIndex === b.messageIndex &&
    a.itemIndex === b.itemIndex &&
    a.isWorkedDetail === b.isWorkedDetail &&
    a.isLastRowForMessage === b.isLastRowForMessage &&
    a.isFirstRowForMessage === b.isFirstRowForMessage &&
    a.endsRound === b.endsRound &&
    areAssistantVirtualContentsEqual(a.content, b.content));

const areAssistantChatItemPropsEqual = (
  prev: AssistantChatItemProps,
  next: AssistantChatItemProps
): boolean =>
  areAssistantChatVirtualRowsEqual(prev.row, next.row) &&
  prev.fileDiffOverride === next.fileDiffOverride &&
  prev.assistantActions === next.assistantActions &&
  prev.onFileDiffClick === next.onFileDiffClick &&
  prev.onFilePathClick === next.onFilePathClick &&
  prev.onGroupExpandedChange === next.onGroupExpandedChange &&
  prev.onWorkedGroupExpandedChange === next.onWorkedGroupExpandedChange &&
  prev.onCoordinatorReadGroupExpandedChange === next.onCoordinatorReadGroupExpandedChange &&
  prev.onCoordinatorBubbleToggleRead === next.onCoordinatorBubbleToggleRead &&
  prev.onFork === next.onFork &&
  prev.forkWorktreeAvailability === next.forkWorktreeAvailability &&
  prev.onForkWorktreeMenuOpen === next.onForkWorktreeMenuOpen &&
  prev.isForking === next.isForking &&
  prev.isTurnHovered === next.isTurnHovered &&
  prev.onTurnHoverChange === next.onTurnHoverChange &&
  prev.isLatestTurn === next.isLatestTurn &&
  prev.conversationFontSize === next.conversationFontSize &&
  prev.shimmerGroupHeader === next.shimmerGroupHeader &&
  prev.liveStatusFollowsSurface === next.liveStatusFollowsSurface &&
  prev.liveStatus?.label === next.liveStatus?.label &&
  prev.liveStatus?.tone === next.liveStatus?.tone &&
  prev.liveStatus?.shimmer === next.liveStatus?.shimmer;

const AssistantChatItem = memo(function AssistantChatItem({
  row,
  fileDiffOverride,
  assistantActions,
  onFork,
  forkWorktreeAvailability,
  onForkWorktreeMenuOpen,
  isForking,
  onFileDiffClick,
  onFilePathClick,
  onGroupExpandedChange,
  onWorkedGroupExpandedChange,
  onCoordinatorReadGroupExpandedChange,
  onCoordinatorBubbleToggleRead,
  isTurnHovered,
  onTurnHoverChange,
  isLatestTurn,
  conversationFontSize,
  shimmerGroupHeader = false,
  liveStatus = null,
  liveStatusFollowsSurface = false,
}: AssistantChatItemProps) {
  const message = row.item.message;
  const { content } = row;
  const isMobile = useIsMobile();
  const handleMouseLeave = (event: ReactMouseEvent<HTMLDivElement>) => {
    const nextTurn =
      event.relatedTarget instanceof Element
        ? event.relatedTarget
            .closest('[data-assistant-turn-id]')
            ?.getAttribute('data-assistant-turn-id')
        : null;
    if (nextTurn !== message.id) onTurnHoverChange(message.id, false);
  };

  const hasWideContent =
    content.kind === 'activity_detail' &&
    content.entry.content.type === 'tool_call' &&
    content.entry.content.content?.some((block) => block.type === 'diff');
  const isWorkedDetail = row.isWorkedDetail === true;
  const rowBody = (() => {
    switch (content.kind) {
      case 'coordinator_bubble':
        return (
          <CoordinatorReplyBubble
            messageId={message.id}
            entry={content.entry}
            itemIndex={content.itemIndex}
            isRunStart={content.isRunStart}
            isRead={content.isRead === true}
            onToggleRead={onCoordinatorBubbleToggleRead}
            fallbackTimestamp={message.timestamp}
            sessionId={row.item.sessionId}
            onFilePathClick={onFilePathClick}
            conversationFontSize={conversationFontSize}
          />
        );
      case 'coordinator_read_group_header':
        return (
          <CoordinatorReadGroupRow
            groupKey={content.groupKey}
            count={content.count}
            expanded={content.expanded}
            onToggleExpanded={() =>
              onCoordinatorReadGroupExpandedChange?.(content.bubbleKeys, !content.expanded)
            }
          />
        );
      case 'coordinator_card':
        return <CoordinatorProactiveCardRow messageId={message.id} entry={content.entry} />;
      case 'coordinator_notice':
        return (
          <SystemNoticeView
            notice={content.notice}
            entryId={message.id}
            sessionId={row.item.sessionId}
            inTurn
          />
        );
      case 'plan':
        return message.plan ? (
          <AssistantPlanVirtualRow messageId={message.id} entries={message.plan} />
        ) : null;
      case 'worked_group_header':
        return (
          <WorkedGroupHeader
            id={`${message.id}:${content.segmentKey}:worked`}
            durationMs={content.durationMs}
            expanded={content.expanded}
            isLive={content.isLive}
            onExpandedChange={(expanded) =>
              onWorkedGroupExpandedChange(message.id, content.segmentKey, expanded)
            }
          />
        );
      case 'content': {
        const { entry } = content.block;
        return renderAssistantContent(entry.content, row.item.sessionId, {
          messageId: message.id,
          ordinal: (message.items ?? [])
            .slice(0, entry.itemIndex)
            .reduce((n, i) => n + (i.type === 'text' ? fences(i.text).length : 0), 0),
          itemIndex: entry.itemIndex,
          isStreaming: message.finished !== true,
          onFilePathClick,
          conversationFontSize,
          planAwaitingDecision: hasUnansweredPlanApproval(message.items),
          planRenderedSeparately: hasSeparatePlanItem(message.items),
        });
      }
      case 'activity_group_header':
        return (
          <ActivityGroupHeader
            id={`${message.id}:${content.block.key}`}
            summary={content.block.summary}
            expanded={content.expanded}
            onExpandedChange={(expanded) =>
              onGroupExpandedChange(message.id, content.block.key, expanded, content.segmentKey)
            }
            shimmer={shimmerGroupHeader}
            liveMessage={shimmerGroupHeader ? message : undefined}
          />
        );
      case 'activity_detail': {
        const { entry } = content;
        /* No indent: expanding a region must not shift its contents off the
           rail. The disclosure chevron and the group header carry the
           hierarchy — see `cardSiblingGap` above and `ai-gui/AGENTS.md`. */
        return isAssistantToolCallActivityEntry(entry) ? (
          <PluginTool tool={entry.content} sessionId={row.item.sessionId}>
            <AssistantToolCallVirtualRow
              messageId={message.id}
              entry={entry}
              onFilePathClick={onFilePathClick}
              fontSize={conversationFontSize}
            />
          </PluginTool>
        ) : (
          <AssistantThoughtVirtualRow
            messageId={message.id}
            itemIndex={entry.itemIndex}
            text={entry.content.text}
            showLabel={content.showThoughtLabel}
            isThinking={content.isThinking}
            isStreaming={message.finished !== true}
            fontSize={conversationFontSize}
          />
        );
      }
      case 'subagent_tasks':
        return (
          <>
            {liveStatus ? (
              <div {...stylex.props(viewStyles.turnStatusPad)} data-agent-activity-row="">
                <AgentActivityStatus {...liveStatus} message={message} />
              </div>
            ) : null}
            <AssistantSubagentTasksRow
              message={message}
              sessionId={row.item.sessionId}
              fontSize={conversationFontSize}
              onFilePathClick={onFilePathClick}
            />
          </>
        );
      case 'footer':
        return (
          <>
            {/* Inside the turn, above its copy/fork actions: the status reads as
                the turn's next step rather than something after it. The footer
                row itself suppresses top padding, so restore the normal prose
                gap or the wider surface gap used after a bordered card. */}
            {liveStatus ? (
              <div
                data-agent-activity-row=""
                {...stylex.props(
                  viewStyles.turnStatusPadBottom,
                  liveStatusFollowsSurface
                    ? viewStyles.turnStatusPadTopWide
                    : viewStyles.turnStatusPadTop
                )}
              >
                <AgentActivityStatus {...liveStatus} message={message} />
              </div>
            ) : null}
            <PluginTurnActions sessionId={row.item.sessionId} turnId={message.id} />
            <AssistantTurnFooter
              message={message}
              sessionId={row.item.sessionId}
              fileDiffOverride={fileDiffOverride}
              assistantActions={assistantActions}
              onFileDiffClick={onFileDiffClick}
              showDuration={content.showDuration}
              isLive={content.isLive}
              isTurnHovered={isTurnHovered}
              isLatestTurn={isLatestTurn}
              onFork={onFork}
              forkWorktreeAvailability={forkWorktreeAvailability}
              onForkWorktreeMenuOpen={onForkWorktreeMenuOpen}
              isForking={isForking}
            />
          </>
        );
      default:
        return null;
    }
  })();

  const rowBodyWithLiveStatus = (
    <>
      {rowBody}
      {liveStatus && content.kind !== 'subagent_tasks' && content.kind !== 'footer' ? (
        <div
          data-agent-activity-row=""
          {...stylex.props(
            viewStyles.turnStatusPadBottom,
            liveStatusFollowsSurface ? viewStyles.turnStatusPadTopWide : viewStyles.turnStatusPadTop
          )}
        >
          <AgentActivityStatus {...liveStatus} message={message} />
        </div>
      ) : null}
    </>
  );

  const supersededCoordinatorCards = useContext(CoordinatorSupersededCardsContext);
  const isSupersededCoordinatorCard =
    content.kind === 'coordinator_card' &&
    (Boolean(
      supersededCoordinatorCards?.has(formatCoordinatorBubbleKey(message.id, content.entry.id))
    ) ||
      content.entry.actionResolutions?.[COORDINATOR_CARD_DISMISSED_ACTION_ID]?.status ===
        'dismissed');

  const turnSiblingGap = conversationSurface.proseRow;
  const cardSiblingGap = conversationSurface.surfaceRow;
  const verticalClass = (() => {
    switch (content.kind) {
      case 'content':
        return isCardContentBlock(content.block) ? cardSiblingGap : turnSiblingGap;
      case 'coordinator_bubble':
        return coordinatorBubbleStyles.siblingGap;
      case 'coordinator_read_group_header':
        return coordinatorBubbleStyles.readGroupGap;
      case 'coordinator_card':
        return isSupersededCoordinatorCard
          ? coordinatorBubbleStyles.supersededCardGap
          : coordinatorBubbleStyles.cardGap;
      case 'coordinator_notice':
        return coordinatorBubbleStyles.cardGap;
      case 'plan':
        return cardSiblingGap;
      case 'worked_group_header':
      case 'activity_group_header':
        return turnSiblingGap;
      case 'subagent_tasks':
        return turnSiblingGap;
      case 'footer':
        /* No top pad: answer markdown already has leading below the last line.
           A full turnSiblingGap here reads as a large empty band. This holds
           only for the footer's TEXT chrome (the action bar); the edited-files
           card is a bordered surface and carries its own `pt-2` in
           `AssistantTurnFooter` — do not move that pad up here, it would
           re-open the empty band whenever the turn edited no files. */
        return conversationSurface.footerRow;
      case 'activity_detail':
        return conversationSurface.processRow;
      default:
        return turnSiblingGap;
    }
  })();

  const isFinalAnswer = content.kind === 'content' && !isWorkedDetail;
  const isProcessCluster =
    isWorkedDetail ||
    content.kind === 'worked_group_header' ||
    content.kind === 'activity_group_header' ||
    content.kind === 'activity_detail';

  const isCoordinatorRow =
    content.kind === 'coordinator_bubble' ||
    content.kind === 'coordinator_read_group_header' ||
    content.kind === 'coordinator_card' ||
    content.kind === 'coordinator_notice';

  return (
    <ConversationColumn
      {...stylex.props(
        verticalClass,
        row.isFirstRowForMessage &&
          (isCoordinatorRow ? coordinatorBubbleStyles.firstRow : conversationSurface.firstRow),
        row.isLastRowForMessage &&
          (isCoordinatorRow ? coordinatorBubbleStyles.lastRow : conversationSurface.lastRow),
        row.endsRound &&
          (isCoordinatorRow
            ? coordinatorBubbleStyles.roundLastRow
            : content.kind === 'footer' && !isMobile
              ? conversationSurface.roundFooterRow
              : conversationSurface.roundLastRow)
      )}
      data-assistant-turn-id={message.id}
      onMouseEnter={() => onTurnHoverChange(message.id, true)}
      onMouseLeave={handleMouseLeave}
      onClick={
        isMobile
          ? (event) => {
              if (isMessageActionsToggleTap(event.target)) toggleMobileMessageActions(message.id);
            }
          : undefined
      }
    >
      <div
        {...withClassName(
          stylex.props(viewStyles.turnShell, hasWideContent && viewStyles.turnShellWide),
          hasWideContent ? 'scrollbar-pro' : ''
        )}
      >
        <div
          {...stylex.props(
            viewStyles.turnProse,
            /* A folded region's contents stay on the rail: expanding "Worked
               for 12s" must reveal rows, not shift them right. Tone below is
               what separates process from answer. */
            /* L4 result: full contrast. Process: muted so answer pops. */
            isFinalAnswer || content.kind === 'footer'
              ? viewStyles.turnProseForeground
              : isProcessCluster
                ? viewStyles.turnProseMuted
                : viewStyles.turnProseForeground,
            hasWideContent && viewStyles.turnProseWide
          )}
          style={conversationTextFontSizeStyle(conversationFontSize)}
          data-text-selectable
          data-message-quote-text={
            content.kind === 'content' && content.block.entry.content.type === 'text'
              ? ''
              : undefined
          }
        >
          {/* Desktop footer actions rest hidden, so they may sit inside the round
              reserve. Mobile always shows the footer: the reserve goes below it
              (`roundLastRow` above) or the next round reads as crowded. */}
          {row.endsRound && content.kind === 'footer' && !isMobile ? (
            <div {...stylex.props(conversationSurface.roundFooter)}>{rowBodyWithLiveStatus}</div>
          ) : (
            rowBodyWithLiveStatus
          )}
        </div>
      </div>
    </ConversationColumn>
  );
}, areAssistantChatItemPropsEqual);

const inlineAttachmentThumbStyles = stylex.create({
  thumb: {
    display: 'inline-block',
    width: '1.05em',
    height: '1.05em',
    borderRadius: '3px',
    objectFit: 'cover',
    verticalAlign: '-0.16em',
  },
});

const InlineSessionImageThumb = ({
  entry,
  fallbackName,
}: {
  entry: SessionImageGalleryEntry;
  fallbackName: string;
}) => {
  const readonly = useContext(SessionReadonlyContext);
  const workspaceId = useAtomValue(currentWorkspaceIdAtom) as WorkspaceId | null;
  const authToken = useAtomValue(authTokenAtom);
  const attachmentRuntime = useAtomValue(runtimeAtom);
  const useNativeIOSShareSafeImageUrl = isNativeIOSAppShell();
  const cachedUrl =
    !readonly && workspaceId && (authToken || entry.transport === 'local' || entry.localImageId)
      ? peekSessionImageUrl(
          { workspaceId, ...entry, transport: entry.transport, machineId: entry.machineId },
          useNativeIOSShareSafeImageUrl
        )
      : null;
  const [loadedUrl, setLoadedUrl] = useState<string | null>(cachedUrl);
  useEffect(() => {
    if (readonly || cachedUrl) {
      setLoadedUrl(cachedUrl);
      return undefined;
    }
    if (!workspaceId || (!authToken && entry.transport !== 'local' && !entry.localImageId)) {
      setLoadedUrl(null);
      return undefined;
    }
    let active = true;
    const loadImageUrl = useNativeIOSShareSafeImageUrl
      ? getSessionImageDataUrl
      : getSessionImageBlobUrl;
    void loadImageUrl({
      workspaceId,
      ...entry,
      mimeType: entry.mimeType,
      sizeBytes: entry.sizeBytes,
      transport: entry.transport,
      machineId: entry.machineId,
      encryption: entry.encryption,
      attachmentToken:
        attachmentRuntime?.workspaceId === workspaceId
          ? attachmentRuntime.attachmentToken
          : undefined,
      token: authToken ?? '',
      variant: 'thumbnail',
      thumbnailWidth: IMAGE_THUMBNAIL_SIZE,
      thumbnailHeight: IMAGE_THUMBNAIL_SIZE,
      thumbnailFit: 'cover',
      thumbnailQuality: 85,
    })
      .then((url) => {
        if (active) setLoadedUrl(url);
      })
      .catch(() => {
        if (active) setLoadedUrl(null);
      });
    return () => {
      active = false;
    };
  }, [
    attachmentRuntime,
    authToken,
    cachedUrl,
    entry,
    readonly,
    useNativeIOSShareSafeImageUrl,
    workspaceId,
  ]);

  const url = cachedUrl ?? loadedUrl;
  if (!url) {
    return getMentionKindIcon('attachment', {
      path: fallbackName,
      className: MENTION_ICON_CLASS_NAME,
    });
  }
  return <img src={url} alt="" {...stylex.props(inlineAttachmentThumbStyles.thumb)} />;
};

const InlineFilePreviewDialogHost = ({
  file,
  sessionId,
  onClose,
}: {
  file: SessionFilePayload;
  sessionId: SessionId;
  onClose: () => void;
}) => {
  const readonlyPresentation = useContext(SessionReadonlyContext);
  const { download, downloadingId } = useSessionFileDownload(sessionId);
  return (
    <SessionFileAttachmentPreviewDialog
      key={file.fileId}
      file={file}
      sessionId={sessionId}
      onClose={onClose}
      onDownload={readonlyPresentation ? undefined : download}
      isDownloading={downloadingId === file.fileId}
    />
  );
};

export const UserChatBubble = ({
  message,
  sessionId,
  conversationFontSize,
  /**
   * `attachments` drops the text bubble and keeps only images/files. Editing the
   * message replaces the text in place but resends the other blocks untouched,
   * so they must stay visible above the editor instead of silently disappearing.
   */
  variant = 'full',
  reactionBadge,
}: {
  message: Pick<SessionHistoryParsed, 'id' | 'items'>;
  sessionId: SessionId;
  conversationFontSize: ConversationFontSize;
  variant?: 'full' | 'attachments';
  reactionBadge?: ReactNode;
}) => {
  const stableItems = useSelectionStableValue(message.items);
  message = { ...message, items: stableItems };
  const sessionImagePreview = useContext(SessionImagePreviewContext);
  const { openHtmlFile, openFileAttachment } = useContext(SessionChatActionContext);
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const inlineAttachmentsPolicy = useComposerInlineAttachmentsPolicy(workspaceId);
  const [inlinePreviewFile, setInlinePreviewFile] = useState<SessionFilePayload | null>(null);
  const [inlinePreviewImageEntry, setInlinePreviewImageEntry] =
    useState<SessionImageGalleryEntry | null>(null);

  const hasInlineAttachmentSpans =
    variant === 'full' &&
    stableItems.some(
      (item) => item?.type === 'text' && item.spans?.some((span) => span.kind === 'attachment')
    );

  const inlineAttachments = useMemo<MessageInlineAttachmentChipItem[] | undefined>(() => {
    if (!hasInlineAttachmentSpans) return undefined;
    const list: MessageInlineAttachmentChipItem[] = [];
    for (let itemIndex = 0; itemIndex < stableItems.length; itemIndex += 1) {
      const item = stableItems[itemIndex];
      if (!item) continue;
      if (item.type === 'image') {
        const ordinal = list.length + 1;
        const name = item.fileName ?? `image-${ordinal}.png`;
        const entry = createSessionImageGalleryEntry({
          sessionId,
          messageId: message.id,
          itemIndex,
          imageIndex: 0,
          image: item,
        });
        list.push({
          kind: 'image',
          name,
          sizeLabel: formatFileSize(item.sizeBytes),
          ordinal,
          icon: <InlineSessionImageThumb entry={entry} fallbackName={name} />,
          onActivate: () => {
            if (sessionImagePreview) {
              sessionImagePreview.openImagePreview(entry.key);
            } else {
              setInlinePreviewImageEntry(entry);
            }
          },
        });
      } else if (item.type === 'image_group') {
        item.images.forEach((img, imageIndex) => {
          const ordinal = list.length + 1;
          const name = img.fileName ?? `image-${ordinal}.png`;
          const entry = createSessionImageGalleryEntry({
            sessionId,
            messageId: message.id,
            itemIndex,
            imageIndex,
            image: img,
          });
          list.push({
            kind: 'image',
            name,
            sizeLabel: formatFileSize(img.sizeBytes),
            ordinal,
            icon: <InlineSessionImageThumb entry={entry} fallbackName={name} />,
            onActivate: () => {
              if (sessionImagePreview) {
                sessionImagePreview.openImagePreview(entry.key);
              } else {
                setInlinePreviewImageEntry(entry);
              }
            },
          });
        });
      } else if (item.type === 'file') {
        const ordinal = list.length + 1;
        list.push({
          kind: 'file',
          name: item.fileName,
          sizeLabel: formatFileSize(item.sizeBytes),
          ordinal,
          onActivate: () => {
            if (isHtmlSessionFile(item) && openHtmlFile?.(item)) return;
            if (openFileAttachment?.(item, sessionId)) return;
            setInlinePreviewFile(item);
          },
        });
      } else if (item.type === 'local_attachment') {
        const ordinal = list.length + 1;
        list.push({
          kind: item.kind,
          name: item.fileName,
          sizeLabel: formatFileSize(item.sizeBytes),
          ordinal,
        });
      }
    }
    return list.length > 0 ? list : undefined;
  }, [
    hasInlineAttachmentSpans,
    message.id,
    openFileAttachment,
    openHtmlFile,
    sessionId,
    sessionImagePreview,
    stableItems,
  ]);

  if (!message.items.length) {
    return variant === 'attachments' ? null : (
      <span {...stylex.props(activityTypography.footnote, viewStyles.mutedForeground)}>
        No Message
      </span>
    );
  }

  type UserImageGroup = {
    kind: 'images';
    images: Array<{ entry: SessionImageGalleryEntry; itemIndex: number }>;
    key: string;
  };
  type UserRenderGroup =
    | { kind: 'files'; files: SessionFilePayload[]; key: string }
    | UserImageGroup
    | { kind: 'other'; content: MessageContent; itemIndex: number; key: string };

  // Attachments are shown above the typed prompt, matching native chat UIs and
  // keeping file/image previews out of the text bubble.
  const attachmentGroups: UserRenderGroup[] = [];
  const textGroups: UserRenderGroup[] = [];
  for (let itemIndex = 0; itemIndex < message.items.length; itemIndex += 1) {
    const content = message.items[itemIndex];
    if (!content) continue;

    if (content.type === 'text') {
      textGroups.push({ kind: 'other', content, itemIndex, key: `text-${itemIndex}` });
      continue;
    }

    if (content.type === 'file') {
      const last = attachmentGroups[attachmentGroups.length - 1];
      if (last && last.kind === 'files') {
        last.files.push(content);
      } else {
        attachmentGroups.push({ kind: 'files', files: [content], key: `files-${itemIndex}` });
      }
      continue;
    }

    if (content.type === 'image') {
      const entry = createSessionImageGalleryEntry({
        sessionId,
        messageId: message.id,
        itemIndex,
        imageIndex: 0,
        image: content,
      });
      const last = attachmentGroups[attachmentGroups.length - 1];
      if (last && last.kind === 'images') {
        last.images.push({ entry, itemIndex });
      } else {
        attachmentGroups.push({
          kind: 'images',
          images: [{ entry, itemIndex }],
          key: `images-${itemIndex}`,
        });
      }
      continue;
    }

    attachmentGroups.push({
      kind: 'other',
      content,
      itemIndex,
      key: `${content.type}-${itemIndex}`,
    });
  }

  const renderGroup = (group: UserRenderGroup) => {
    if (group.kind === 'files') {
      return (
        <SessionFileGroup key={group.key} files={group.files} sessionId={sessionId} align="end" />
      );
    }
    if (group.kind === 'images') {
      const hasSingleImage = group.images.length === 1;
      return (
        <div key={group.key} {...stylex.props(viewStyles.imageRow, viewStyles.imageRowEnd)}>
          {hasSingleImage ? (
            <UserImageBlock entry={group.images[0]!.entry} variant="full" />
          ) : (
            group.images.map(({ entry }, index) => (
              <UserImageBlock
                key={`image-${entry.imageId}-${index}`}
                entry={entry}
                variant="thumbnail"
                thumbnailSize="large"
              />
            ))
          )}
        </div>
      );
    }
    return (
      <Fragment key={group.key}>
        {renderUserContent(group.content, sessionId, {
          messageId: message.id,
          itemIndex: group.itemIndex,
          conversationFontSize,
          thumbnailSize: 'large',
          inlineAttachments,
          inlineAttachmentChipDetail: inlineAttachmentsPolicy?.chipDetail,
        })}
      </Fragment>
    );
  };

  if (variant === 'attachments') {
    if (attachmentGroups.length === 0) return null;
    return (
      <div {...stylex.props(conversationSurface.attachments)} data-text-selectable>
        {attachmentGroups.map(renderGroup)}
      </div>
    );
  }

  const allGroups = [...attachmentGroups, ...textGroups];
  const lastGroupIndex = allGroups.length - 1;

  return (
    <div {...stylex.props(conversationSurface.attachments)} data-text-selectable>
      {allGroups.map((group, index) => {
        const rendered = renderGroup(group);
        if (!reactionBadge || index !== lastGroupIndex) {
          return rendered;
        }
        return (
          <div key={group.key} {...stylex.props(coordinatorBubbleStyles.userBubbleReactionAnchor)}>
            {rendered}
            {reactionBadge}
          </div>
        );
      })}
      {inlinePreviewImageEntry ? (
        <ImagePreviewDialog
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setInlinePreviewImageEntry(null);
          }}
          activeImageKey={inlinePreviewImageEntry.key}
          onActiveImageKeyChange={(nextKey) => {
            if (!nextKey) setInlinePreviewImageEntry(null);
          }}
          entries={[inlinePreviewImageEntry]}
        />
      ) : null}
      {inlinePreviewFile ? (
        <InlineFilePreviewDialogHost
          file={inlinePreviewFile}
          sessionId={sessionId}
          onClose={() => setInlinePreviewFile(null)}
        />
      ) : null}
    </div>
  );
};

type ToolCallMessage = Extract<MessageContent, { type: 'tool_call' }>;
type ToolCallContentBlock = NonNullable<ToolCallMessage['content']>[number];
type StandardToolContent = Extract<ToolCallContentBlock, { type: 'content' }>['content'];
type PlanEntryItem = Extract<MessageContent, { type: 'plan' }>['entries'][number];
type ProposedPlanMessage = Extract<MessageContent, { type: 'proposed_plan' }>;
type GoalMessage = Extract<MessageContent, { type: 'goal' }>;

const formatJsonValue = (value: unknown) => {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
};

const coordinatorDotWave = stylex.keyframes({
  '0%, 80%, 100%': { opacity: 0.3, transform: 'scale(0.85)' },
  '40%': { opacity: 1, transform: 'scale(1.12)' },
});

/**
 * Coordinator conversation: each `lody_coordinator_send_message` call renders as
 * its own reply bubble on the left rail. Plain assistant text, thoughts, tool
 * calls, and duration stay hidden.
 */
const CoordinatorStreamLatestBubbleContext = createContext<ReadonlyMap<string, string> | undefined>(
  undefined
);

const CoordinatorSupersededCardsContext = createContext<ReadonlySet<string> | undefined>(undefined);

export const CoordinatorUserReactionsContext = createContext<
  ReadonlyMap<string, CoordinatorUserReaction> | undefined
>(undefined);

function CoordinatorReadGroupRow({
  groupKey,
  count,
  expanded,
  onToggleExpanded,
}: {
  groupKey: string;
  count: number;
  expanded: boolean;
  onToggleExpanded: () => void;
}) {
  const { t } = useTranslation();
  const label =
    count === 1
      ? t('projectMode.reply.readGroupCountOne', {
          count,
          defaultValue: '{{count}} read message',
        })
      : t('projectMode.reply.readGroupCountMany', {
          count,
          defaultValue: '{{count}} read messages',
        });

  return (
    <div {...stylex.props(coordinatorBubbleStyles.readGroupRail)}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggleExpanded}
        data-coordinator-read-group-header={groupKey}
        data-coordinator-read-group-count={String(count)}
        {...stylex.props(coordinatorBubbleStyles.readGroupButton)}
      >
        <CheckCheck size={13} aria-hidden="true" />
        <span>{label}</span>
        {expanded ? (
          <ChevronDown size={13} aria-hidden="true" />
        ) : (
          <ChevronRight size={13} aria-hidden="true" />
        )}
      </button>
    </div>
  );
}

function CoordinatorReplyBubble({
  messageId,
  entry,
  itemIndex,
  isRunStart,
  isRead = false,
  onToggleRead,
  fallbackTimestamp,
  sessionId,
  onFilePathClick,
  conversationFontSize,
}: {
  messageId: string;
  entry: Extract<MessageContent, { type: 'coordinator_message' }>;
  itemIndex: number;
  isRunStart: boolean;
  isRead?: boolean;
  onToggleRead?: (bubbleKey: string) => void;
  fallbackTimestamp?: string;
  sessionId: SessionId;
  onFilePathClick?: (filePath: string) => void;
  conversationFontSize: ConversationFontSize;
}) {
  const coordinator = useCoordinatorConversation();
  const { i18n } = useTranslation();
  const isMobile = useIsMobile();
  const [isBubbleHovered, setIsBubbleHovered] = useState(false);
  const timestampLabel = isRunStart
    ? formatConversationTimestamp(entry.createdAt ?? fallbackTimestamp, {
        locale: toIntlLocale(i18n?.resolvedLanguage ?? i18n?.language),
      })
    : null;
  const bubbleRef = useRef<HTMLDivElement>(null);
  const sideActionsRef = useRef<HTMLDivElement>(null);
  const hasBody = entry.body.trim().length > 0;
  const hasImages = (entry.images?.length ?? 0) > 0;
  const hasFiles = (entry.files?.length ?? 0) > 0;
  const hasCardPayload = Boolean(entry.card) || (entry.actions?.length ?? 0) > 0;
  const anchorId = useMemo(
    () =>
      formatCoordinatorAnchorId({
        kind: 'coordinator_bubble',
        turnId: messageId,
        bubbleId: entry.id,
      }),
    [entry.id, messageId]
  );
  const mobileActionsRevealed = useMobileMessageActionsRevealed(anchorId);
  const replyCount = coordinator?.activeThreadRootId
    ? 0
    : (coordinator?.replyCountByRootId?.get(anchorId) ?? 0);
  const showInlineQuote =
    Boolean(entry.replyTo) &&
    (!coordinator?.activeThreadRootId ||
      formatCoordinatorAnchorId(entry.replyTo!.target) !== coordinator.activeThreadRootId);

  const handleInteractiveEnter = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== 'touch') setIsBubbleHovered(true);
  };
  const handleInteractiveLeave = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch') return;
    const nextTarget = event.relatedTarget as Node | null;
    if (
      nextTarget &&
      (bubbleRef.current?.contains(nextTarget) || sideActionsRef.current?.contains(nextTarget))
    ) {
      return;
    }
    setIsBubbleHovered(false);
  };

  const avatarScopeKey = coordinator?.activeThreadRootId
    ? `${sessionId}:thread:${coordinator.activeThreadRootId}`
    : `${sessionId}:main`;
  const bubbleKey = formatCoordinatorBubbleKey(messageId, entry.id);

  return (
    <div
      {...stylex.props(coordinatorBubbleStyles.column)}
      data-coordinator-reply-bubble=""
      data-coordinator-anchor-id={anchorId}
      onClick={
        isMobile
          ? (event) => {
              if (isMessageActionsToggleTap(event.target)) toggleMobileMessageActions(anchorId);
            }
          : undefined
      }
    >
      <div {...stylex.props(coordinatorBubbleStyles.row)}>
        {isRunStart ? (
          <CoordinatorBubbleAvatar
            scopeKey={avatarScopeKey}
            bubbleKey={bubbleKey}
            entry={entry}
            createdAt={entry.createdAt}
            avatarUrl={coordinator?.botAvatarUrl}
          />
        ) : (
          <span {...stylex.props(coordinatorBubbleStyles.avatarSpacer)} aria-hidden="true" />
        )}
        <div {...stylex.props(coordinatorBubbleStyles.contentColumn)}>
          {isRunStart ? (
            <div {...stylex.props(coordinatorBubbleStyles.runMeta)}>
              <span {...stylex.props(coordinatorBubbleStyles.runName)}>
                {coordinator?.botName ?? DEFAULT_BOT_NAME}
              </span>
              {timestampLabel ? (
                <span {...stylex.props(coordinatorBubbleStyles.runTime)}>{timestampLabel}</span>
              ) : null}
            </div>
          ) : null}
          <div {...stylex.props(coordinatorBubbleStyles.bubbleRow)}>
            <div
              ref={bubbleRef}
              onPointerEnter={handleInteractiveEnter}
              onPointerLeave={handleInteractiveLeave}
              data-coordinator-bubble-read={isRead ? '' : undefined}
              {...stylex.props(
                conversationSurface.bubble,
                coordinatorBubbleStyles.bubble,
                isRead && coordinatorBubbleStyles.bubbleRead,
                isRunStart && coordinatorBubbleStyles.bubbleRunStart,
                hasCardPayload && coordinatorBubbleStyles.bubbleWithOptions
              )}
            >
              <div {...stylex.props(coordinatorBubbleStyles.bubbleInnerStack)}>
                {showInlineQuote && entry.replyTo ? (
                  <CoordinatorInlineQuoteChip
                    replyTo={entry.replyTo}
                    onOpenThread={
                      coordinator?.activeThreadRootId === entry.replyTo.threadRootId
                        ? undefined
                        : coordinator?.onOpenThread
                    }
                  />
                ) : null}
                {hasBody ? (
                  <MarkdownBlock
                    text={entry.body}
                    size={conversationFontSize}
                    isStreaming={false}
                    onFilePathClick={onFilePathClick}
                    searchBlockId={getCoordinatorMessageSearchBlockId(messageId, itemIndex)}
                  />
                ) : null}
                {hasImages ? (
                  <ImageGroupBubble
                    content={{ type: 'image_group', images: entry.images! }}
                    sessionId={sessionId}
                    messageId={messageId}
                    itemIndex={itemIndex}
                    align="start"
                  />
                ) : null}
                {hasFiles ? (
                  <SessionFileGroup files={entry.files!} sessionId={sessionId} align="start" />
                ) : null}
              </div>
            </div>
            <div
              ref={sideActionsRef}
              onPointerEnter={handleInteractiveEnter}
              onPointerLeave={handleInteractiveLeave}
              {...stylex.props(coordinatorBubbleStyles.sideActionsSlot)}
            >
              <CoordinatorBubbleSideActions
                copyText={entry.body}
                isHovered={isBubbleHovered}
                alwaysRevealActions={isMobile && mobileActionsRevealed}
                isRead={isRead}
                onToggleRead={onToggleRead ? () => onToggleRead(bubbleKey) : undefined}
                onReply={
                  coordinator?.onReplyToBubble
                    ? () =>
                        coordinator.onReplyToBubble!(
                          createCoordinatorReplyRef({
                            target: {
                              kind: 'coordinator_bubble',
                              turnId: messageId,
                              bubbleId: entry.id,
                            },
                            existingThreadRootId:
                              coordinator.activeThreadRootId ?? entry.replyTo?.threadRootId,
                            author: 'coordinator',
                            text: entry.body,
                          })
                        )
                    : undefined
                }
              />
            </div>
          </div>
          {replyCount > 0 && coordinator?.onOpenThread ? (
            <div {...stylex.props(coordinatorBubbleStyles.replyPillRow)}>
              <CoordinatorThreadReplyCountPill
                count={replyCount}
                onClick={() => coordinator.onOpenThread!(anchorId, entry.body)}
              />
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function CoordinatorProactiveCardRow({
  messageId,
  entry,
}: {
  messageId: string;
  entry: Extract<MessageContent, { type: 'coordinator_message' }>;
}) {
  const { t } = useTranslation();
  const coordinator = useCoordinatorConversation();
  const supersededCards = useContext(CoordinatorSupersededCardsContext);
  const isSuperseded = Boolean(
    supersededCards?.has(formatCoordinatorBubbleKey(messageId, entry.id))
  );
  const resolvedCard = useMemo(
    () =>
      resolveCoordinatorProactiveCard({
        entry,
        tasksById: coordinator?.tasks ?? new Map(),
        supportedCommands: coordinator?.supportedActionCommands,
        translate: (key, fallback, options) =>
          String(t(key as never, { defaultValue: fallback, ...options } as never)),
      }),
    [coordinator?.supportedActionCommands, coordinator?.tasks, entry, t]
  );

  if (!resolvedCard) return null;

  const hasBubbleBody =
    entry.body.trim().length > 0 ||
    (entry.images?.length ?? 0) > 0 ||
    (entry.files?.length ?? 0) > 0;

  return (
    <div {...stylex.props(coordinatorBubbleStyles.avatarAlignedSlot)}>
      <CoordinatorProactiveCard
        card={resolvedCard}
        hasBubbleBody={hasBubbleBody}
        superseded={isSuperseded}
        onOpenTask={coordinator?.openTask}
        onOpenPr={coordinator?.openPr}
        onDismiss={
          coordinator?.onDismissBubbleCard
            ? () =>
                coordinator.onDismissBubbleCard!({
                  turnId: messageId,
                  bubbleId: entry.id,
                })
            : undefined
        }
        onExecuteAction={
          coordinator?.onExecuteBubbleAction
            ? (action) =>
                coordinator.onExecuteBubbleAction!({
                  turnId: messageId,
                  bubbleId: entry.id,
                  bubbleBody: entry.body || resolvedCard.title,
                  bubbleReplyTo: entry.replyTo,
                  activeThreadRootId: coordinator.activeThreadRootId,
                  cardKind: resolvedCard.kind,
                  action,
                })
            : undefined
        }
      />
    </div>
  );
}

export type ActiveCoordinatorStatus = {
  readonly label: string;
  readonly tone: AgentActivityTone;
};

/**
 * Resolves the coordinator's live working pill.
 *
 * - Before the coordinator emits its first bubble or explicit status in an
 *   active round (optimistic send, pending dispatch, ACP startup/resume, or
 *   initial model reasoning), immediately show `defaultWorkingLabel` so the
 *   user gets instant feedback without mechanical harness jargon.
 * - Once `lody_coordinator_set_status` sets a non-empty phrase, show that phrase.
 * - Once the coordinator has emitted at least one visible bubble and has no
 *   active explicit status (or cleared it), hide the pill; also stay hidden
 *   after the assistant turn finishes while presence drains, even if a passive
 *   `operation_progress` row sits at the tail of history.
 */
export function resolveActiveCoordinatorStatus({
  items,
  localUserMessagesCount = 0,
  agentActivityLabel,
  agentActivityTone = 'primary',
  defaultWorkingLabel,
}: {
  items: readonly ChatStreamItem[];
  localUserMessagesCount?: number;
  agentActivityLabel?: string | null;
  agentActivityTone?: AgentActivityTone;
  defaultWorkingLabel: string;
}): ActiveCoordinatorStatus | null {
  if (agentActivityTone === 'warning' && agentActivityLabel) {
    return { label: agentActivityLabel, tone: 'warning' };
  }
  if (!agentActivityLabel) {
    return null;
  }
  if (localUserMessagesCount > 0) {
    return { label: defaultWorkingLabel, tone: agentActivityTone };
  }

  let unfinishedAssistant: SessionHistoryParsed | null = null;
  let sawFinishedAssistant = false;
  let sawWakeAfterFinishedAssistant = false;

  for (let i = items.length - 1; i >= 0; i -= 1) {
    const candidate = items[i];
    if (!candidate || candidate.type !== 'message') continue;
    const msg = candidate.message;
    if (msg.role === 'user') {
      break;
    }
    if (msg.role === 'assistant') {
      if (msg.finished !== true && typeof msg.endedAt !== 'number') {
        unfinishedAssistant = msg;
      } else {
        sawFinishedAssistant = true;
      }
      break;
    }
    if (msg.role === 'system') {
      const isWakeReceipt = msg.items.some(
        (item) => item.type === 'operation_completion' || item.type === 'operation_completion_batch'
      );
      if (isWakeReceipt) {
        sawWakeAfterFinishedAssistant = true;
      }
    }
  }

  if (!unfinishedAssistant) {
    if (sawFinishedAssistant && !sawWakeAfterFinishedAssistant) {
      return null;
    }
    return { label: defaultWorkingLabel, tone: agentActivityTone };
  }

  let explicitStatus: string | null = null;
  let hasStatusEntry = false;
  let hasVisibleCoordinatorMessage = false;
  for (let i = unfinishedAssistant.items.length - 1; i >= 0; i -= 1) {
    const entry = unfinishedAssistant.items[i];
    if (!entry) continue;
    if (!hasStatusEntry && entry.type === 'coordinator_status') {
      hasStatusEntry = true;
      explicitStatus = entry.status.trim() || null;
    }
    if (
      !hasVisibleCoordinatorMessage &&
      entry.type === 'coordinator_message' &&
      (entry.body.trim().length > 0 ||
        (entry.images?.length ?? 0) > 0 ||
        (entry.files?.length ?? 0) > 0 ||
        Boolean(entry.card) ||
        (entry.actions?.length ?? 0) > 0)
    ) {
      hasVisibleCoordinatorMessage = true;
    }
  }

  if (explicitStatus) {
    return { label: explicitStatus, tone: agentActivityTone };
  }
  if (!hasVisibleCoordinatorMessage) {
    return { label: defaultWorkingLabel, tone: agentActivityTone };
  }
  return null;
}

/**
 * Live working state emitted via `lody_coordinator_set_status` (or while the
 * coordinator's turn starts up). Sits on the coordinator's left rail as a soft
 * dynamic pill until the turn finishes.
 */
function CoordinatorWorkingRow({
  label,
  tone = 'primary',
  conversationFontSize = DEFAULT_CONVERSATION_FONT_SIZE,
}: {
  label: string;
  tone?: AgentActivityTone;
  conversationFontSize?: ConversationFontSize;
}) {
  const isWarning = tone === 'warning';
  return (
    <ConversationColumn
      className={stylex.props(viewStyles.agentActivityRow).className}
      data-coordinator-working-row=""
    >
      <div
        style={conversationTextFontSizeStyle(conversationFontSize)}
        {...stylex.props(coordinatorBubbleStyles.workingRail)}
      >
        <div
          role="status"
          aria-live="polite"
          data-coordinator-working-status=""
          {...stylex.props(coordinatorBubbleStyles.statusPill)}
        >
          <span {...stylex.props(coordinatorBubbleStyles.dots)} aria-hidden="true">
            <span
              {...stylex.props(
                coordinatorBubbleStyles.dot,
                isWarning ? coordinatorBubbleStyles.dotWarning : coordinatorBubbleStyles.dotPrimary
              )}
            />
            <span
              {...stylex.props(
                coordinatorBubbleStyles.dot,
                isWarning ? coordinatorBubbleStyles.dotWarning : coordinatorBubbleStyles.dotPrimary,
                coordinatorBubbleStyles.dotDelay1
              )}
            />
            <span
              {...stylex.props(
                coordinatorBubbleStyles.dot,
                isWarning ? coordinatorBubbleStyles.dotWarning : coordinatorBubbleStyles.dotPrimary,
                coordinatorBubbleStyles.dotDelay2
              )}
            />
          </span>
          <span
            {...withClassName(
              stylex.props(
                coordinatorBubbleStyles.statusLabel,
                isWarning && viewStyles.activityWarning
              ),
              isWarning ? undefined : 'agent-shimmer'
            )}
          >
            {label}
          </span>
        </div>
      </div>
    </ConversationColumn>
  );
}

const coordinatorBubbleStyles = stylex.create({
  userBubbleStack: {
    display: 'flex',
    minWidth: 0,
    maxWidth: '100%',
    flexDirection: 'column',
    alignItems: 'flex-end',
    gap: space[1],
  },
  bubbleInnerStack: {
    display: 'flex',
    minWidth: 0,
    maxWidth: '100%',
    flexDirection: 'column',
    gap: space[2],
  },
  siblingGap: {
    paddingTop: 6,
    paddingBottom: 0,
  },
  readGroupGap: {
    paddingTop: 4,
    paddingBottom: 0,
  },
  readGroupRail: {
    display: 'flex',
    alignItems: 'center',
    paddingInlineStart: 42,
  },
  readGroupButton: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    marginInlineStart: -8,
    paddingBlock: 4,
    paddingInline: 8,
    borderWidth: 0,
    borderRadius: radius.medium,
    backgroundColor: {
      default: 'transparent',
      ':hover': colors.hoverFill,
    },
    color: {
      default: colors.tertiaryLabel,
      ':hover': colors.secondaryLabel,
    },
    fontFamily: 'inherit',
    fontSize: textScale.footnoteSize,
    lineHeight: textScale.footnoteLeading,
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    transitionProperty: 'background-color, color',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing.pro,
  },
  cardGap: {
    paddingTop: space[2],
    paddingBottom: 0,
  },
  supersededCardGap: {
    paddingBlock: 0,
  },
  firstRow: {
    paddingTop: space[3],
  },
  lastRow: {
    paddingBottom: space[2],
  },
  roundLastRow: {
    paddingBottom: 20,
  },
  userMessage: {
    paddingTop: space[3],
    paddingBottom: space[3],
  },
  userReplyPillRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 6,
    paddingTop: 4,
  },
  userBubbleReactionAnchor: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-end',
    width: 'fit-content',
    minWidth: 0,
    maxWidth: '100%',
  },
  userReactionRow: {
    position: 'relative',
    zIndex: 1,
    alignSelf: 'flex-start',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-start',
    marginTop: -9,
    pointerEvents: 'none',
  },
  userReactionRowOverlapStart: {
    marginInlineStart: -10,
  },
  userReactionPill: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    height: 22,
    paddingInline: 7,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.full,
    backgroundColor: colors.elevatedBackground,
    boxShadow: `0 0 0 2px ${colors.background}, ${shadow.card}`,
    pointerEvents: 'auto',
    userSelect: 'none',
  },
  userReactionPillWithAvatar: {
    paddingInlineStart: 4,
    paddingInlineEnd: 7,
  },
  userReactionAvatar: {
    width: 14,
    height: 14,
    borderRadius: radius.full,
    objectFit: 'cover',
    flexShrink: 0,
  },
  userReactionEmoji: {
    fontSize: 13,
    lineHeight: 1,
  },
  systemStrip: {
    paddingBlock: 6,
  },
  column: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 4,
    width: '100%',
  },
  row: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'flex-start',
    gap: 10,
    width: '100%',
  },
  avatarSpacer: {
    width: 32,
    flexShrink: 0,
  },
  contentColumn: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 4,
    minWidth: 0,
    flex: '1 1 0%',
  },
  runMeta: {
    display: 'flex',
    alignItems: 'baseline',
    gap: space[1.5],
    minHeight: 18,
    paddingInlineStart: 2,
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    color: colors.secondaryLabel,
  },
  runName: {
    fontWeight: 500,
    color: colors.label,
  },
  runTime: {
    fontVariantNumeric: 'tabular-nums',
    color: colors.tertiaryLabel,
  },
  bubbleRow: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'flex-start',
    width: '100%',
  },
  avatarAlignedSlot: {
    boxSizing: 'border-box',
    width: '100%',
    paddingInlineStart: 42,
    paddingInlineEnd: {
      default: 0,
      '@media (min-width: 640px)': 101,
    },
  },
  bubble: {
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
  },
  bubbleRead: {
    backgroundColor: colors.wellBackground,
    boxShadow: 'none',
  },
  bubbleRunStart: {
    borderStartStartRadius: radius.mini,
  },
  bubbleWithOptions: {
    flex: '1 1 0%',
  },
  sideActionsSlot: {
    boxSizing: 'border-box',
    display: 'flex',
    justifyContent: 'flex-end',
    flexShrink: 0,
    minWidth: {
      default: 0,
      '@media (min-width: 640px)': 101,
    },
    paddingInlineStart: space[2],
  },
  replyPillRow: {
    display: 'flex',
    alignItems: 'center',
    paddingInline: 2,
  },
  workingRail: {
    paddingInlineStart: 42,
  },
  statusPill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[2],
    maxWidth: '88%',
    paddingBlock: 4,
    paddingInline: 2,
  },
  dots: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    flexShrink: 0,
  },
  dot: {
    width: 5,
    height: 5,
    borderRadius: radius.full,
    animationName: coordinatorDotWave,
    animationDuration: '1.3s',
    animationIterationCount: 'infinite',
    animationTimingFunction: 'ease-in-out',
    '@media (prefers-reduced-motion: reduce)': {
      animationPlayState: 'paused',
      opacity: 0.75,
      transform: 'none',
    },
  },
  dotPrimary: {
    backgroundColor: colors.accent,
  },
  dotWarning: {
    backgroundColor: colors.warning,
  },
  dotDelay1: {
    animationDelay: '0.18s',
  },
  dotDelay2: {
    animationDelay: '0.36s',
  },
  statusLabel: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: textScale.subheadlineSize,
    lineHeight: textScale.subheadlineLeading,
    color: colors.secondaryLabel,
  },
});

const renderAssistantContent = (
  content: MessageContent,
  sessionId: SessionId,
  options?: {
    messageId: string;
    itemIndex: number;
    ordinal?: number;
    isStreaming?: boolean;
    onFilePathClick?: (filePath: string) => void;
    conversationFontSize?: ConversationFontSize;
    /** This turn's plan approval is still unanswered — see `PlanPanel`. */
    planAwaitingDecision?: boolean;
    /** This turn renders the plan as its own row, so the card must not repeat it. */
    planRenderedSeparately?: boolean;
  }
) => {
  const messageId = options?.messageId ?? 'assistant';
  const itemIndex = options?.itemIndex ?? 0;
  const conversationFontSize = options?.conversationFontSize ?? DEFAULT_CONVERSATION_FONT_SIZE;

  switch (content.type) {
    case 'text':
      return (
        <PluginMarkdown
          turnId={messageId}
          sessionId={sessionId}
          ordinal={options?.ordinal ?? 0}
          text={content.text}
          size={conversationFontSize}
          isStreaming={options?.isStreaming}
          onFilePathClick={options?.onFilePathClick}
          searchBlockId={getTextSearchBlockId(messageId, itemIndex)}
        />
      );
    case 'image':
      return (
        <div {...stylex.props(viewStyles.imageRowFull)}>
          <UserImageBlock
            entry={createSessionImageGalleryEntry({
              sessionId,
              messageId: options?.messageId ?? 'assistant-image',
              itemIndex: options?.itemIndex ?? 0,
              imageIndex: 0,
              image: content,
            })}
          />
        </div>
      );
    case 'image_group':
      return (
        <ImageGroupBubble
          content={content}
          sessionId={sessionId}
          messageId={options?.messageId ?? 'assistant-image-group'}
          itemIndex={options?.itemIndex ?? 0}
          align="start"
        />
      );
    case 'local_attachment':
      return <LocalAttachmentCard attachment={content} sessionId={sessionId} />;
    case 'file':
      return <SessionFileGroup files={[content]} sessionId={sessionId} align="start" />;
    case 'thought':
      return (
        <ThoughtCard
          text={content.text}
          fontSize={conversationFontSize}
          isStreaming={options?.isStreaming}
          searchBlockId={getThoughtSearchBlockId(messageId, itemIndex)}
        />
      );
    case 'plan':
      return <PlanBlock entries={content.entries} fontSize={conversationFontSize} />;
    case 'proposed_plan':
      return (
        <ProposedPlanBlock
          plan={content}
          messageId={messageId}
          itemIndex={itemIndex}
          sessionId={sessionId}
          onFilePathClick={options?.onFilePathClick}
          fontSize={conversationFontSize}
          awaitingDecision={options?.planAwaitingDecision}
        />
      );
    case 'goal':
      return <GoalBlock goal={content} />;
    case 'tool_call':
      /* The plan-approval card has no title of its own to show: the plan is
         right above it (Codex's `proposed_plan`, moved next to its approval) or
         inside it (Claude's `content`), and "Implement this plan?" directly over
         "Yes, implement this plan" asked and answered the same question twice.
         What is left is the decision. */
      return content.kind === 'switch_mode' ? (
        <PlanExitBlock
          sessionId={sessionId}
          toolCall={content}
          onFilePathClick={options?.onFilePathClick}
          fontSize={conversationFontSize}
          messageId={messageId}
          itemIndex={itemIndex}
          awaitingDecision={options?.planAwaitingDecision}
          planRenderedSeparately={options?.planRenderedSeparately}
        />
      ) : (
        <PluginTool sessionId={sessionId} tool={content}>
          <ToolCallCard
            toolCall={content}
            onFilePathClick={options?.onFilePathClick}
            fontSize={conversationFontSize}
          />
        </PluginTool>
      );
    case 'available_commands':
    case 'coordinator_status':
    case 'coordinator_reaction':
      return null;
    case 'coordinator_message':
      return (
        <div className="flex flex-col gap-2.5">
          {content.body.trim().length > 0 ? (
            <MarkdownBlock
              text={content.body}
              size={conversationFontSize}
              isStreaming={false}
              onFilePathClick={options?.onFilePathClick}
              searchBlockId={getCoordinatorMessageSearchBlockId(messageId, itemIndex)}
            />
          ) : null}
          {content.images?.length ? (
            <ImageGroupBubble
              content={{ type: 'image_group', images: content.images }}
              sessionId={sessionId}
              messageId={messageId}
              itemIndex={itemIndex}
              align="start"
            />
          ) : null}
          {content.files?.length ? (
            <SessionFileGroup files={content.files} sessionId={sessionId} align="start" />
          ) : null}
        </div>
      );
    // A warning/failure the stream folded back onto its emitting turn. Only the
    // agent's own notices arrive here; `buildChatStreamItems` leaves every other
    // kind on its own system row, where `SystemMessageItems` renders it.
    case 'system_notice':
      return <SystemNoticeView notice={content} entryId={messageId} sessionId={sessionId} inTurn />;
    default:
      return null;
  }
};

const IMAGE_THUMBNAIL_SIZE = 192;
const IMAGE_ATTACHMENT_THUMBNAIL_SIZE = 320;
const IMAGE_INLINE_PREVIEW_MAX_WIDTH = 768;

export type ImageBubbleAlign = 'start' | 'end';
type ImageThumbnailSize = 'compact' | 'large';

/**
 * A group of image attachments is ONE wrapping row, never a fixed column count.
 * The thumbnails are fixed squares, so a `grid-cols-2` parked thirteen of them
 * in a two-wide tower that used a quarter of the conversation column and scrolled
 * for screens; wrapping lays them along the width the column actually has and
 * keeps the turn readable. The row fills its parent and the tiles hug the side
 * the speaker is on, so a short group still reads as that speaker's attachment.
 *
 * The row itself is `viewStyles.imageRow`.
 */

/**
 * Hook to manage blob URLs for image gallery entries.
 * Loads original images for visible entries and pre-fetches adjacent ones.
 */
function useImageBlobUrls(
  entries: ReadonlyArray<SessionImageGalleryEntry>,
  activeIndex: number,
  open: boolean
) {
  const workspaceId = useAtomValue(currentWorkspaceIdAtom) as WorkspaceId | null;
  const authToken = useAtomValue(authTokenAtom);
  const attachmentRuntime = useAtomValue(runtimeAtom);
  const [blobUrls, setBlobUrls] = useState<Map<string, string>>(new Map());

  useEffect(() => {
    if (!open) {
      setBlobUrls(new Map());
      return undefined;
    }
    return undefined;
  }, [open]);

  useEffect(() => {
    if (!open || activeIndex === -1 || !workspaceId) {
      return undefined;
    }

    const indicesToLoad = [activeIndex - 1, activeIndex, activeIndex + 1].filter(
      (i) => i >= 0 && i < entries.length
    );

    let active = true;
    indicesToLoad.forEach((i) => {
      const entry = entries[i];
      if (!entry || (!authToken && entry.transport !== 'local' && !entry.localImageId)) {
        return;
      }

      void getSessionImageBlobUrl({
        workspaceId,
        ...entry,
        mimeType: entry.mimeType,
        sizeBytes: entry.sizeBytes,
        transport: entry.transport,
        machineId: entry.machineId,
        encryption: entry.encryption,
        attachmentToken:
          attachmentRuntime?.workspaceId === workspaceId
            ? attachmentRuntime.attachmentToken
            : undefined,
        token: authToken ?? '',
        variant: 'original',
      })
        .then((url) => {
          if (!active) {
            return;
          }
          setBlobUrls((prev) => {
            if (prev.get(entry.key) === url) {
              return prev;
            }
            const next = new Map(prev);
            next.set(entry.key, url);
            return next;
          });
        })
        .catch(() => undefined);
    });

    return () => {
      active = false;
    };
  }, [activeIndex, authToken, entries, open, workspaceId, attachmentRuntime]);

  return blobUrls;
}

const ImagePreviewDialog = ({
  open,
  onOpenChange,
  activeImageKey,
  onActiveImageKeyChange,
  entries,
  portalAnchorRef,
  onAnnotateImage,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeImageKey: string | null;
  onActiveImageKeyChange: (imageKey: string | null) => void;
  entries: ReadonlyArray<SessionImageGalleryEntry>;
  portalAnchorRef?: ImagePreviewPortalAnchorRef;
  onAnnotateImage?: (selection: DocumentSelection) => boolean;
}) => {
  const { t } = useTranslation();
  const [markupFile, setMarkupFile] = useState<File | null>(null);
  const markupRequest = useRef(0);
  useEffect(
    () => () => {
      markupRequest.current += 1;
    },
    []
  );
  useEffect(() => {
    markupRequest.current += 1;
  }, [open, activeImageKey]);
  const activeIndex = useMemo(
    () => findSessionImageGalleryEntryIndex(entries, activeImageKey),
    [activeImageKey, entries]
  );

  const blobUrls = useImageBlobUrls(entries, activeIndex, open);
  const images = useMemo(
    () =>
      entries.map((entry) => ({
        key: entry.key,
        src: blobUrls.get(entry.key),
        fileName: entry.fileName,
      })),
    [entries, blobUrls]
  );

  const handleIndexChange = useCallback(
    (index: number) => {
      markupRequest.current += 1;
      const entry = entries[index];
      if (entry) {
        onActiveImageKeyChange(entry.key);
      }
    },
    [entries, onActiveImageKeyChange]
  );

  const readonlyPresentation = useContext(SessionReadonlyContext);
  const handleClose = useCallback(() => {
    markupRequest.current += 1;
    onOpenChange(false);
  }, [onOpenChange]);

  return (
    <>
      <ZoomableImageViewer
        allowExport={!readonlyPresentation}
        open={open && !markupFile}
        onClose={handleClose}
        images={images}
        index={activeIndex}
        onIndexChange={handleIndexChange}
        onAnnotate={
          onAnnotateImage
            ? (item) => {
                const request = ++markupRequest.current;
                if (!item.src) return;
                void fetch(item.src)
                  .then((response) => {
                    if (!response.ok) throw new Error('Image unavailable');
                    return response.blob();
                  })
                  .then((blob) => {
                    if (request !== markupRequest.current) return;
                    setMarkupFile(
                      new File([blob], item.fileName || 'image.png', { type: blob.type })
                    );
                  })
                  .catch(() => {
                    if (request === markupRequest.current)
                      toast.error(
                        t(
                          'sessions.fileViewer.selection.imageFailed',
                          'Could not open this image for markup. Your attachment is unchanged.'
                        )
                      );
                  });
              }
            : undefined
        }
        {...(portalAnchorRef ? { portalAnchorRef } : {})}
      />
      {markupFile && onAnnotateImage && (
        <PendingImageMarkupDialog
          file={markupFile}
          portalAnchorRef={portalAnchorRef}
          onClose={() => setMarkupFile(null)}
          onAdd={(selection) => {
            if (!onAnnotateImage(selection)) return false;
            setMarkupFile(null);
            onOpenChange(false);
            return true;
          }}
        />
      )}
    </>
  );
};

const UserImageBlock = (props: Parameters<typeof WorkspaceUserImageBlock>[0]) => {
  const readonly = useContext(SessionReadonlyContext);
  return readonly ? (
    <>{readonly.renderImage(props.entry)}</>
  ) : (
    <WorkspaceUserImageBlock {...props} />
  );
};

export const WorkspaceUserImageBlock = ({
  entry,
  onPreviewRequest,
  variant = 'full',
  thumbnailSize = 'compact',
}: {
  entry: SessionImageGalleryEntry;
  onPreviewRequest?: (imageKey: string) => void;
  variant?: 'full' | 'thumbnail';
  thumbnailSize?: ImageThumbnailSize;
}) => {
  const { t } = useTranslation();
  const sessionImagePreview = useContext(SessionImagePreviewContext);
  const inMessageSelection = useContext(MessageSelectionContext) !== null;
  const previewPortalAnchorRef = useRef<HTMLDivElement>(null);
  const workspaceId = useAtomValue(currentWorkspaceIdAtom) as WorkspaceId | null;
  const authToken = useAtomValue(authTokenAtom);
  const attachmentRuntime = useAtomValue(runtimeAtom);
  const [thumbnailBlobUrl, setThumbnailBlobUrl] = useState<string | null>(null);
  const [thumbnailLoadingError, setThumbnailLoadingError] = useState<string | null>(null);
  const [isThumbnailLoading, setIsThumbnailLoading] = useState(true);
  const [retryNonce, setRetryNonce] = useState(0);
  const [localActiveImageKey, setLocalActiveImageKey] = useState<string | null>(null);
  const isThumbnail = variant === 'thumbnail';
  const isLargeThumbnail = isThumbnail && thumbnailSize === 'large';
  const thumbnailEdge = isLargeThumbnail ? IMAGE_ATTACHMENT_THUMBNAIL_SIZE : IMAGE_THUMBNAIL_SIZE;
  const thumbnailWidth = isThumbnail ? thumbnailEdge : IMAGE_INLINE_PREVIEW_MAX_WIDTH;
  const thumbnailHeight = isThumbnail ? thumbnailEdge : undefined;
  // iOS WKWebView shares `blob:` image URLs as text from the native long-press menu.
  const useNativeIOSShareSafeImageUrl = isNativeIOSAppShell();
  /* The frames' sizes: the full frame is a responsive width, the thumbnail a
     fixed square that grows one step on a wide screen. */
  const thumbnailFrameStyle = isLargeThumbnail
    ? viewStyles.imageFrameThumbnailLarge
    : viewStyles.imageFrameThumbnailSmall;
  const previewImageAlt =
    entry.fileName || entry.alt || t('sessions.uploadedImage', 'Uploaded image');
  const imageLoadUnavailableLabel = t('sessions.imageLoadUnavailable', 'Unable to load image');
  const imageLoadFailedLabel = t('sessions.imageLoadFailed', 'Failed to load image');
  const cachedThumbnailUrl =
    workspaceId && (authToken || entry.transport === 'local' || entry.localImageId)
      ? peekSessionImageUrl(
          { workspaceId, ...entry, transport: entry.transport, machineId: entry.machineId },
          useNativeIOSShareSafeImageUrl
        )
      : null;
  const displayedThumbnailUrl = cachedThumbnailUrl ?? thumbnailBlobUrl;

  useEffect(() => {
    let active = true;

    setLocalActiveImageKey(null);

    if (!workspaceId || (!authToken && entry.transport !== 'local' && !entry.localImageId)) {
      setThumbnailBlobUrl(null);
      setIsThumbnailLoading(false);
      setThumbnailLoadingError(imageLoadUnavailableLabel);
      return () => {
        active = false;
      };
    }

    const cachedUrl = peekSessionImageUrl(
      { workspaceId, ...entry, transport: entry.transport, machineId: entry.machineId },
      useNativeIOSShareSafeImageUrl
    );
    if (cachedUrl) {
      setThumbnailBlobUrl(cachedUrl);
      setThumbnailLoadingError(null);
      setIsThumbnailLoading(false);
      return () => {
        active = false;
      };
    }

    setIsThumbnailLoading(true);
    setThumbnailLoadingError(null);

    const loadImageUrl = useNativeIOSShareSafeImageUrl
      ? getSessionImageDataUrl
      : getSessionImageBlobUrl;

    void loadImageUrl({
      workspaceId,
      ...entry,
      mimeType: entry.mimeType,
      sizeBytes: entry.sizeBytes,
      transport: entry.transport,
      machineId: entry.machineId,
      encryption: entry.encryption,
      attachmentToken:
        attachmentRuntime?.workspaceId === workspaceId
          ? attachmentRuntime.attachmentToken
          : undefined,
      token: authToken ?? '',
      variant: 'thumbnail',
      thumbnailWidth,
      thumbnailHeight,
      thumbnailFit: isThumbnail ? 'cover' : 'scale-down',
      thumbnailQuality: 85,
    })
      .then((url) => {
        if (!active) return;
        setThumbnailBlobUrl(url);
      })
      .catch((error: unknown) => {
        if (!active) return;
        setThumbnailBlobUrl(null);
        setThumbnailLoadingError(error instanceof Error ? error.message : imageLoadFailedLabel);
      })
      .finally(() => {
        if (!active) return;
        setIsThumbnailLoading(false);
      });

    return () => {
      active = false;
    };
  }, [
    authToken,
    entry.imageId,
    entry.mimeType,
    entry.sizeBytes,
    entry.localImageId,
    entry.storageSessionId,
    entry.transport,
    entry.machineId,
    entry.encryption,
    attachmentRuntime,
    entry.sessionId,
    imageLoadFailedLabel,
    imageLoadUnavailableLabel,
    isThumbnail,
    thumbnailHeight,
    thumbnailWidth,
    useNativeIOSShareSafeImageUrl,
    workspaceId,
    retryNonce,
  ]);

  return (
    <div
      ref={previewPortalAnchorRef}
      {...stylex.props(
        viewStyles.imageBlock,
        isThumbnail ? thumbnailFrameStyle : viewStyles.imageBlockFull
      )}
    >
      {!cachedThumbnailUrl && isThumbnailLoading && (
        <Skeleton
          shape="block"
          className={
            stylex.props(
              isThumbnail ? thumbnailFrameStyle : viewStyles.imageFrameFullHeight,
              isThumbnail ? false : viewStyles.imageFrameWidth
            ).className
          }
        />
      )}
      {!cachedThumbnailUrl && !isThumbnailLoading && thumbnailLoadingError && (
        <div
          {...stylex.props(
            activityTypography.footnote,
            viewStyles.imageErrorBox,
            isThumbnail ? viewStyles.imageErrorBoxThumbnail : viewStyles.imageErrorBoxFull,
            isThumbnail ? thumbnailFrameStyle : viewStyles.imageFrameWidth
          )}
        >
          <span>{thumbnailLoadingError}</span>
          <button
            type="button"
            onClick={() => setRetryNonce((nonce) => nonce + 1)}
            style={{
              marginTop: 4,
              textDecoration: 'underline',
              cursor: 'pointer',
              background: 'none',
              border: 'none',
              color: 'inherit',
              font: 'inherit',
              padding: 0,
            }}
          >
            {t('common.retry', 'Retry')}
          </button>
        </div>
      )}
      {(cachedThumbnailUrl || (!isThumbnailLoading && !thumbnailLoadingError)) &&
        displayedThumbnailUrl && (
          <>
            <button
              type="button"
              data-message-selection-pass={inMessageSelection ? '' : undefined}
              {...stylex.props(
                isThumbnail ? viewStyles.imageButtonThumbnail : viewStyles.imageButtonFull,
                isThumbnail && thumbnailFrameStyle
              )}
              onClick={() => {
                if (inMessageSelection) return;
                if (onPreviewRequest) {
                  onPreviewRequest(entry.key);
                  return;
                }
                if (sessionImagePreview) {
                  sessionImagePreview.openImagePreview(entry.key);
                  return;
                }
                setLocalActiveImageKey(entry.key);
              }}
            >
              <img
                src={displayedThumbnailUrl}
                alt={previewImageAlt}
                {...stylex.props(
                  isThumbnail ? viewStyles.imageThumbnail : viewStyles.imageFull,
                  isThumbnail && thumbnailFrameStyle
                )}
              />
            </button>
          </>
        )}
      {!sessionImagePreview && !onPreviewRequest ? (
        <ImagePreviewDialog
          open={localActiveImageKey !== null}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              setLocalActiveImageKey(null);
            }
          }}
          activeImageKey={localActiveImageKey}
          onActiveImageKeyChange={setLocalActiveImageKey}
          entries={[entry]}
          portalAnchorRef={previewPortalAnchorRef}
        />
      ) : null}
    </div>
  );
};

export const ImageGroupBubble = ({
  content,
  sessionId,
  messageId,
  itemIndex,
  align = 'start',
  thumbnailSize = 'compact',
}: {
  content: Extract<MessageContent, { type: 'image_group' }>;
  sessionId: SessionId;
  messageId: string;
  itemIndex: number;
  align?: ImageBubbleAlign;
  thumbnailSize?: ImageThumbnailSize;
}) => {
  const sessionImagePreview = useContext(SessionImagePreviewContext);
  const previewPortalAnchorRef = useRef<HTMLDivElement>(null);
  const [localActiveImageKey, setLocalActiveImageKey] = useState<string | null>(null);
  /* An assistant attachment (`align="start"`) is a top-level row on the turn's
     left rail: no horizontal pad (the gutter belongs to `ConversationColumn`)
     and no top pad (the row gap belongs to `cardSiblingGap`). The user's own
     attachments keep hugging the right edge exactly as they did. */
  const rowStyle = align === 'end' ? viewStyles.imageRowEnd : viewStyles.imageRowStart;
  const entries = useMemo(
    () =>
      content.images.map((image, imageIndex) =>
        createSessionImageGalleryEntry({
          sessionId,
          messageId,
          itemIndex,
          imageIndex,
          image,
        })
      ),
    [content.images, itemIndex, messageId, sessionId]
  );
  const handlePreviewRequest = useCallback(
    (imageKey: string) => {
      if (sessionImagePreview) {
        sessionImagePreview.openImagePreview(imageKey);
        return;
      }
      setLocalActiveImageKey(imageKey);
    },
    [sessionImagePreview]
  );

  if (entries.length === 1) {
    const entry = entries[0]!;

    return (
      <>
        <div ref={previewPortalAnchorRef} {...stylex.props(viewStyles.imageRowFull, rowStyle)}>
          <UserImageBlock entry={entry} onPreviewRequest={handlePreviewRequest} variant="full" />
        </div>
        {!sessionImagePreview ? (
          <ImagePreviewDialog
            open={localActiveImageKey !== null}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) {
                setLocalActiveImageKey(null);
              }
            }}
            activeImageKey={localActiveImageKey}
            onActiveImageKeyChange={setLocalActiveImageKey}
            entries={entries}
            portalAnchorRef={previewPortalAnchorRef}
          />
        ) : null}
      </>
    );
  }

  return (
    <>
      <div ref={previewPortalAnchorRef} {...stylex.props(viewStyles.imageRow, rowStyle)}>
        {entries.map((entry, index) => (
          <UserImageBlock
            key={`${entry.imageId}-${index}`}
            entry={entry}
            onPreviewRequest={handlePreviewRequest}
            variant="thumbnail"
            thumbnailSize={thumbnailSize}
          />
        ))}
      </div>
      {!sessionImagePreview ? (
        <ImagePreviewDialog
          open={localActiveImageKey !== null}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              setLocalActiveImageKey(null);
            }
          }}
          activeImageKey={localActiveImageKey}
          onActiveImageKeyChange={setLocalActiveImageKey}
          entries={entries}
          portalAnchorRef={previewPortalAnchorRef}
        />
      ) : null}
    </>
  );
};

/**
 * Container for a run of adjacent `file` blocks. Owns the workspace/token
 * atoms, machine-name resolution, download, and the in-app preview dialog, then
 * renders the pure `SessionFileCard`s. Adjacent file blocks are aggregated into
 * one list (decision #3) at the call site; this component handles however many
 * it is handed.
 */
const localAttachmentStyles = stylex.create({
  actionGlyph: { width: space[4], height: space[4] },
});

const localAttachmentImageStyles = stylex.create({
  frame: { width: 320, maxWidth: '100%', height: 320 },
});

function LocalAttachmentImage({
  attachment,
  workspaceId,
  sessionId,
}: {
  attachment: SessionLocalAttachment;
  workspaceId: string;
  sessionId: SessionId;
}) {
  const { t } = useTranslation();
  // The parent keys this owner by the complete reference and workspace scope.
  const attachmentRef = useRef(attachment);
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setUrl(null);
    setFailed(false);
    void (async () => {
      try {
        const ipc = getIpcServices();
        if (!ipc) throw new Error('Local attachment unavailable');
        const preview = await ipc.machineRpc.previewFile({
          machineId: attachmentRef.current.machineId,
          path: attachmentRef.current.path,
          workspaceRoot: null,
        });
        if (!active) return;
        if (preview?.status !== 'resource' || preview.kind !== 'binary')
          throw new Error('Local image preview unavailable');
        setUrl(preview.url);
      } catch {
        if (active) setFailed(true);
      }
    })();
    return () => {
      active = false;
    };
  }, [workspaceId, sessionId, attempt]);

  if (url)
    return (
      <div
        {...stylex.props(localAttachmentImageStyles.frame)}
        onErrorCapture={() => {
          setUrl(null);
          setFailed(true);
        }}
      >
        <SessionFileImagePreview path={attachment.fileName} url={url} />
      </div>
    );
  return (
    <SessionFileCardLayout
      fileName={attachment.fileName}
      mimeType={attachment.mimeType}
      subtitle={
        failed
          ? t('sessions.localAttachmentUnavailable', 'Local attachment unavailable')
          : t('sessions.markdownImage.loading', 'Loading image…')
      }
      actionIcon={
        failed ? null : (
          <Spinner className={stylex.props(localAttachmentStyles.actionGlyph).className} />
        )
      }
      failed={failed}
      isInteractive={failed}
      onClick={() => setAttempt((value) => value + 1)}
    />
  );
}

export const LocalAttachmentCard = ({
  attachment,
  sessionId,
}: {
  attachment: SessionLocalAttachment;
  sessionId: SessionId;
}) => {
  const { t } = useTranslation();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const machineId = useAtomValue(localMachineIdAtom);
  const runtime = useAtomValue(runtimeAtom);
  const session = useAtomValue(sessionMetaAtomFamily(getSessionRoomId(sessionId)));
  const readonly = useContext(SessionReadonlyContext);
  const { openLocalFile } = useContext(SessionChatActionContext);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const binding = JSON.stringify([
    workspaceId,
    sessionId,
    attachment.machineId,
    attachment.path,
    machineId,
  ]);
  const currentBinding = useRef<string | null>(binding);
  currentBinding.current = binding;
  useEffect(
    () => () => {
      currentBinding.current = null;
    },
    []
  );
  const remote = machineId !== attachment.machineId;
  const available = !readonly && !!workspaceId && (remote ? !!runtime : !!openLocalFile);
  if (!readonly && !remote && workspaceId && attachment.kind === 'image') {
    return (
      <LocalAttachmentImage
        key={JSON.stringify([workspaceId, sessionId, attachment])}
        attachment={attachment}
        workspaceId={workspaceId}
        sessionId={sessionId}
      />
    );
  }
  return (
    <SessionFileCardLayout
      fileName={attachment.fileName}
      mimeType={attachment.mimeType}
      subtitle={
        error ??
        (opening && remote
          ? t('sessions.localAttachmentDownloading', 'Downloading from original computer…')
          : remote
            ? available
              ? t('sessions.localAttachmentDownload', 'Download from original computer')
              : t('sessions.localAttachmentOnly', 'Available only on the original computer')
            : undefined)
      }
      actionIcon={
        remote && (available || opening) ? (
          opening ? (
            <Spinner className={stylex.props(localAttachmentStyles.actionGlyph).className} />
          ) : (
            <ArrowDown {...stylex.props(localAttachmentStyles.actionGlyph)} />
          )
        ) : null
      }
      failed={!!error}
      isInteractive={available && !opening}
      onClick={() => {
        if (!available || !workspaceId) return;
        setOpening(true);
        setError(null);
        if (remote && runtime) {
          void collectFileDownload((range) =>
            runtime.requestFileDownloadChunk(
              attachment.machineId as MachineId,
              {
                sessionId,
                path: attachment.path,
                attachment,
                ...range,
              },
              session?.parentSessionId ?? sessionId
            )
          )
            .then(async (bytes) => {
              if (currentBinding.current !== binding) return;
              if (!bytes) throw new Error('Attachment download unavailable');
              await saveBytesAsFile(attachment.fileName, bytes);
            })
            .catch(() => {
              if (currentBinding.current === binding)
                setError(
                  t(
                    'sessions.localAttachmentDownloadFailed',
                    'Cannot download. Check that the original computer is online and the file still exists.'
                  )
                );
            })
            .finally(() => {
              if (currentBinding.current === binding) setOpening(false);
            });
          return;
        }
        openLocalFile?.(attachment.path, { pathKind: 'canonical' });
        setOpening(false);
      }}
    />
  );
};

/**
 * Container for a run of adjacent `file` blocks. Owns the workspace/token
 * atoms, machine-name resolution, download, and the in-app preview dialog, then
 * renders the pure `SessionFileCard`s. Adjacent file blocks are aggregated into
 * one list (decision #3) at the call site; this component handles however many
 * it is handed.
 */
export const SessionFileGroup = (props: Parameters<typeof WorkspaceSessionFileGroup>[0]) => {
  const readonly = useContext(SessionReadonlyContext);
  return readonly ? (
    <>{readonly.renderFiles(props.files, props.sessionId)}</>
  ) : (
    <WorkspaceSessionFileGroup {...props} />
  );
};

export const WorkspaceSessionFileGroup = ({
  files,
  sessionId,
  align = 'start',
}: {
  files: SessionFilePayload[];
  sessionId: SessionId;
  align?: 'start' | 'end';
}) => {
  const { t } = useTranslation();
  const readonlyPresentation = useContext(SessionReadonlyContext);
  const { openHtmlFile, openFileAttachment } = useContext(SessionChatActionContext);
  const postHog = usePostHog();
  const [previewFile, setPreviewFile] = useState<SessionFilePayload | null>(null);
  const { download: handleDownload, downloadingId } = useSessionFileDownload(sessionId);

  const handlePreview = useCallback(
    (file: SessionFilePayload) => {
      capturePostHogEvent(postHog, 'file_preview/opened', {
        file_kind: getAnalyticsFileKind(file.fileName),
        source: 'attachment',
      });
      if (isHtmlSessionFile(file) && openHtmlFile?.(file)) {
        return;
      }
      // A desktop Session opens the attachment as a side-panel tab; hosts with
      // no side panel (mobile, history readers) keep the Drawer / Dialog.
      if (openFileAttachment?.(file, sessionId)) {
        return;
      }
      setPreviewFile(file);
    },
    [openFileAttachment, openHtmlFile, postHog, sessionId]
  );

  // The send path caps at 8 files/message, but a block list synced from another
  // client isn't bound by that input-path check; cap the render so a malformed
  // message can't spawn an unbounded number of cards/download buttons.
  const visibleFiles = files.slice(0, SESSION_FILE_MAX_COUNT);
  const overflowCount = files.length - visibleFiles.length;

  return (
    <>
      <SessionFileCardList align={align}>
        {visibleFiles.map((file, index) => (
          <SessionFileBlockCard
            // sha256 is the stable identity: fileId is rewritten when a
            // local-transport block is backfilled to r2, which would otherwise
            // remount the card and drop in-flight download/preview state.
            key={`${file.sha256}-${index}`}
            file={file}
            onPreview={handlePreview}
            onDownload={readonlyPresentation ? undefined : handleDownload}
            isDownloading={downloadingId === file.fileId}
          />
        ))}
        {overflowCount > 0 ? (
          <span {...stylex.props(activityTypography.footnote, viewStyles.fileOverflow)}>
            {t('sessions.fileGroupOverflow', '+{{count}} more files', { count: overflowCount })}
          </span>
        ) : null}
      </SessionFileCardList>
      {previewFile ? (
        <SessionFileAttachmentPreviewDialog
          key={previewFile.fileId}
          file={previewFile}
          sessionId={sessionId}
          onClose={() => setPreviewFile(null)}
          onDownload={readonlyPresentation ? undefined : handleDownload}
          isDownloading={downloadingId === previewFile.fileId}
        />
      ) : null}
    </>
  );
};

/** One card, resolving the pending machine name when transport is local. */
const SessionFileBlockCard = ({
  file,
  onPreview,
  onDownload,
  isDownloading,
}: {
  file: SessionFilePayload;
  onPreview: (file: SessionFilePayload) => void;
  onDownload?: (file: SessionFilePayload) => void;
  isDownloading: boolean;
}) => {
  const machineMeta = useAtomValue(
    getMachineMetaByIdAtomFamily(
      file.transport === 'local' ? (file.machineId as MachineId | undefined) : undefined
    )
  );
  return (
    <SessionFileCard
      file={file}
      pendingMachineName={machineMeta?.name ?? file.machineId}
      onPreview={onPreview}
      onDownload={onDownload}
      isDownloading={isDownloading}
    />
  );
};

const renderUserContent = (
  content: MessageContent,
  sessionId: SessionId,
  options: {
    messageId: string;
    itemIndex: number;
    conversationFontSize: ConversationFontSize;
    thumbnailSize?: ImageThumbnailSize;
    inlineAttachments?: readonly MessageInlineAttachmentChipItem[];
    inlineAttachmentChipDetail?: ComposerInlineAttachmentChipDetail;
  }
) => {
  switch (content.type) {
    case 'text':
      return (
        <UserPlainTextBlock
          messageId={options.messageId}
          text={content.text}
          spans={content.spans}
          fontSize={options.conversationFontSize}
          searchBlockId={getTextSearchBlockId(options.messageId, options.itemIndex)}
          inlineAttachments={options.inlineAttachments}
          inlineAttachmentChipDetail={options.inlineAttachmentChipDetail}
        />
      );
    case 'image':
      return (
        <div {...stylex.props(viewStyles.imageRowFull, viewStyles.imageRowEnd)}>
          <UserImageBlock
            entry={createSessionImageGalleryEntry({
              sessionId,
              messageId: options.messageId,
              itemIndex: options.itemIndex,
              imageIndex: 0,
              image: content,
            })}
            thumbnailSize={options.thumbnailSize}
          />
        </div>
      );
    case 'image_group':
      return (
        <ImageGroupBubble
          content={content}
          sessionId={sessionId}
          messageId={options.messageId}
          itemIndex={options.itemIndex}
          align="end"
          thumbnailSize={options.thumbnailSize}
        />
      );
    case 'local_attachment':
      return <LocalAttachmentCard attachment={content} sessionId={sessionId} />;
    case 'file':
      return <SessionFileGroup files={[content]} sessionId={sessionId} align="end" />;
    case 'thought':
      return (
        <ThoughtCard
          text={content.text}
          fontSize={options.conversationFontSize}
          searchBlockId={getThoughtSearchBlockId(options.messageId, options.itemIndex)}
        />
      );
    case 'plan':
      return <PlanBlock entries={content.entries} fontSize={options.conversationFontSize} />;
    case 'proposed_plan':
      return (
        <ProposedPlanBlock
          plan={content}
          messageId={options.messageId}
          itemIndex={options.itemIndex}
          sessionId={sessionId}
          fontSize={options.conversationFontSize}
        />
      );
    case 'goal':
      return <GoalBlock goal={content} />;
    case 'tool_call':
      return <ToolCallCard toolCall={content} fontSize={options.conversationFontSize} />;
    case 'comment_reference':
      return (
        <div {...stylex.props(viewStyles.imageRowFull, viewStyles.imageRowEnd)}>
          <CommentReferenceCard reference={content as CommentReferencePayload} />
        </div>
      );
    case 'visual_annotation_reference':
      return (
        <div {...stylex.props(viewStyles.imageRowFull, viewStyles.imageRowEnd)}>
          <VisualAnnotationReferenceCard reference={content as VisualAnnotationReferencePayload} />
        </div>
      );
    case 'available_commands':
    case 'coordinator_status':
    case 'coordinator_reaction':
      return null;
    case 'coordinator_message':
      return (
        <div className="flex flex-col gap-2.5">
          {content.body.trim().length > 0 ? (
            <MarkdownBlock
              text={content.body}
              size={options.conversationFontSize}
              searchBlockId={getCoordinatorMessageSearchBlockId(
                options.messageId,
                options.itemIndex
              )}
            />
          ) : null}
          {content.images?.length ? (
            <ImageGroupBubble
              content={{ type: 'image_group', images: content.images }}
              sessionId={sessionId}
              messageId={options.messageId}
              itemIndex={options.itemIndex}
              align="start"
            />
          ) : null}
          {content.files?.length ? (
            <SessionFileGroup files={content.files} sessionId={sessionId} align="start" />
          ) : null}
        </div>
      );
    default:
      return null;
  }
};

const sanitizeToolTitle = (title: string) => normalizeWorktreeTitle(title).trim().replace(/`/g, '');

const extractFilePathFromTitle = (title: string, label: string) => {
  const sanitized = sanitizeToolTitle(title);
  const prefix = `${label} `;
  if (!sanitized.startsWith(prefix)) return null;
  const rest = sanitized.slice(prefix.length).trim();
  const rangeIndex = rest.indexOf(' (');
  const path = rangeIndex === -1 ? rest : rest.slice(0, rangeIndex);
  return path.trim() || null;
};

/**
 * The action a tool title opens with, as a verb with tense: in progress while
 * the tool runs ("Searching"), done once it has ("Searched"). The verb is the
 * one word that changes as the step happens, so it is the brightened word, and
 * it shimmers while it is still going.
 */
const TOOL_VERB_FORMS: Record<string, { running: string; done: string }> = {
  Read: { running: 'Reading', done: 'Read' },
  Edit: { running: 'Editing', done: 'Edited' },
  Write: { running: 'Writing', done: 'Wrote' },
  Delete: { running: 'Deleting', done: 'Deleted' },
  Move: { running: 'Moving', done: 'Moved' },
  Search: { running: 'Searching', done: 'Searched' },
  Grep: { running: 'Searching', done: 'Searched' },
  Find: { running: 'Finding', done: 'Found' },
  Glob: { running: 'Finding', done: 'Found' },
  List: { running: 'Listing', done: 'Listed' },
  Fetch: { running: 'Fetching', done: 'Fetched' },
  Run: { running: 'Running', done: 'Ran' },
  Execute: { running: 'Running', done: 'Ran' },
  Bash: { running: 'Running', done: 'Ran' },
};

const TOOL_TITLE_LEADING_WORD = /^([A-Z][a-z]+)(?=[\s:(])/;

type ToolVerbStatus = 'running' | 'done';

const toolVerbStatus = (status: ToolCallMessage['status']): ToolVerbStatus =>
  status === 'pending' || status === 'in_progress' ? 'running' : 'done';

/** The verb, brightened, shimmering while the step runs. */
const ToolVerb = ({ word, status }: { word: string; status: ToolVerbStatus }) => (
  <span
    {...withClassName(
      stylex.props(viewStyles.toolVerb),
      status === 'running' ? 'agent-shimmer' : undefined
    )}
  >
    {TOOL_VERB_FORMS[word]?.[status] ?? word}
  </span>
);

/**
 * A tool title whose opening verb, when it has one, follows the step's tense.
 * `verb` supplies one when the agent's title is a bare target — raw commands
 * open lowercase or with punctuation, so a command step reads "Ran `sed -n …`"
 * the way a file step reads "Read session-list.tsx". A title already opening
 * with a capitalized word ("Shell: cat x") is an authored label and keeps it.
 */
const ToolTitleWithHighlight = ({
  title,
  status,
  className,
  verb,
}: {
  title: string;
  status: ToolVerbStatus;
  className?: string;
  verb?: string;
}) => {
  const match = TOOL_TITLE_LEADING_WORD.exec(title);
  if (match && TOOL_VERB_FORMS[match[1]!]) {
    const word = match[1]!;
    return (
      <span className={className} title={title}>
        <ToolVerb word={word} status={status} />
        {title.slice(word.length)}
      </span>
    );
  }
  if (verb && TOOL_VERB_FORMS[verb] && !match) {
    return (
      <span className={className} title={title}>
        <ToolVerb word={verb} status={status} /> {title}
      </span>
    );
  }
  return (
    <span className={className} title={title}>
      {title}
    </span>
  );
};

// Exported for idle-rerender tests: this is the live memo boundary for assistant
// markdown (used by `renderAssistantContent`), guarding both callback-identity
// stability (via `useStableCallback`) and non-reaction to unrelated state.
export const MarkdownBlock = memo(function MarkdownBlock({
  text,
  size = DEFAULT_CONVERSATION_FONT_SIZE,
  isStreaming = false,
  onFilePathClick,
  searchBlockId,
}: {
  text: string;
  size?: ConversationFontSize;
  isStreaming?: boolean;
  onFilePathClick?: (filePath: string) => void;
  searchBlockId?: string;
}) {
  const handleAgentFileLinkClick = useStableCallback((href: string) => {
    onFilePathClick?.(href);
  });

  /* No horizontal pad and no wrapper: assistant prose shares the turn's left
     rail with the activity/worked chevrons, the subagent card, and the footer.
     See the "one left rail" note in AGENTS.md. */
  return (
    <MarkdownRenderer
      text={text}
      size={size}
      isStreaming={isStreaming}
      onAgentFileLinkClick={onFilePathClick ? handleAgentFileLinkClick : undefined}
      searchBlockId={searchBlockId}
    />
  );
});

const UserPlainTextBlock = ({
  messageId,
  text,
  spans,
  fontSize,
  searchBlockId,
  inlineAttachments,
  inlineAttachmentChipDetail,
}: {
  messageId?: string;
  text: string;
  spans?: MessageTextSpan[];
  fontSize: ConversationFontSize;
  searchBlockId?: string;
  inlineAttachments?: readonly MessageInlineAttachmentChipItem[];
  inlineAttachmentChipDetail?: ComposerInlineAttachmentChipDetail;
}) => {
  const renderSlice = useMemo(() => getUserTextRenderSlice(text, spans), [spans, text]);
  const isLong = renderSlice.isTruncated;
  const [isExpanded, setIsExpanded] = useState(false);
  const [prevText, setPrevText] = useState(text);
  if (prevText !== text) {
    setPrevText(text);
    setIsExpanded(false);
  }
  const quoteExpandedTarget = useQuoteExpandedTarget();
  const [lastQuoteJumpId, setLastQuoteJumpId] = useState(0);
  if (
    searchBlockId &&
    quoteExpandedTarget &&
    quoteExpandedTarget.blockIds.includes(searchBlockId) &&
    quoteExpandedTarget.jumpId !== lastQuoteJumpId
  ) {
    setLastQuoteJumpId(quoteExpandedTarget.jumpId);
    if (!isExpanded) setIsExpanded(true);
  }
  const searchMatch = useSessionSearchBlock(searchBlockId ?? '');
  const isSearchActive = Boolean(searchMatch?.activeResultId);
  const isFullTextVisible = !isLong || isExpanded || isSearchActive;
  const renderedText = isFullTextVisible ? text : renderSlice.text;
  // The slice remaps its spans onto the text it produced; the full text keeps
  // the originals.
  const renderedSpans = isFullTextVisible ? spans : renderSlice.spans;

  return (
    <div {...stylex.props(conversationSurface.bubbleRow)}>
      <div {...stylex.props(conversationSurface.bubble)} data-user-message-bubble="">
        <div
          {...stylex.props(
            // overflow-wrap:anywhere (not break-words) is load-bearing: only `anywhere`
            // reduces the min-content width so the w-fit bubble can shrink below a long
            // unbreakable token (e.g. a pasted log URL). `break-words`/`overflow-wrap:break-word`
            // wraps visually but does NOT shrink min-content, so it must not be set here —
            // it would win by source order and let the bubble overflow its column on every engine.
            conversationSurface.userText,
            isLong && !isFullTextVisible && conversationSurface.collapsed
          )}
          style={{
            ...conversationReadingFontSizeStyle(fontSize),
            ...(isLong && !isFullTextVisible ? userTextCollapsedStyle(fontSize) : {}),
          }}
          data-search-block-id={searchBlockId}
          data-message-quote-text=""
        >
          {/* Search wins over chips: both want to split the same string, and a
              match that lands inside a chip has nowhere to paint. Chips come
              back the moment the search closes. */}
          {isSearchActive || !renderedSpans?.length ? (
            searchBlockId ? (
              <SearchHighlightedText blockId={searchBlockId} text={renderedText} />
            ) : (
              renderedText
            )
          ) : (
            <MessageTextWithChips
              text={renderedText}
              spans={renderedSpans}
              inlineAttachments={inlineAttachments}
              inlineAttachmentChipDetail={inlineAttachmentChipDetail}
              messageId={messageId}
            />
          )}
        </div>
        {isLong ? (
          <div {...stylex.props(conversationSurface.expand)}>
            <Button
              type="button"
              variant="ghost"
              size="small"
              height="calc(var(--spacing) * 7)"
              xstyle={[viewStyles.userTextToggleInk, viewStyles.togglePadding]}
              onClick={() => setIsExpanded((prev) => !prev)}
            >
              {isExpanded ? 'Show less' : 'Show more'}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
};

const CollapsibleCard = ({
  left,
  right,
  children,
  defaultExpanded = false,
  isCollapsible = true,
  expanded,
  onExpandedChange,
  showDisclosureIcon = false,
  containerClassName,
  containerStyles,
  containerProps,
  buttonClassName,
  buttonStyles,
  bodyStyles,
  bodySpacing = 2,
  onActivate,
}: {
  left: ReactNode;
  right?: ReactNode;
  children?: ReactNode;
  defaultExpanded?: boolean;
  isCollapsible?: boolean;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  showDisclosureIcon?: boolean;
  containerClassName?: string;
  containerStyles?: stylex.StyleXStyles;
  containerProps?: SearchContainerProps;
  buttonClassName?: string;
  buttonStyles?: stylex.StyleXStyles;
  bodyStyles?: stylex.StyleXStyles;
  bodySpacing?: 1.5 | 2 | 2.5;
  /** What pressing the header does when there is no body to open. */
  onActivate?: () => void;
}) => {
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(defaultExpanded);
  const hasBody = children !== null && children !== undefined;
  const canToggle = Boolean(isCollapsible && hasBody);
  const isControlled = expanded !== undefined;
  const isExpanded = isControlled ? expanded : uncontrolledExpanded;
  const shouldRenderBody = canToggle ? isExpanded : hasBody;

  const setExpanded = (next: boolean) => {
    if (!isControlled) {
      setUncontrolledExpanded(next);
    }
    onExpandedChange?.(next);
  };

  return (
    <div
      {...containerProps}
      {...withClassName(
        stylex.props(viewStyles.collapsibleContainer, containerStyles),
        cn(containerClassName, containerProps?.className)
      )}
    >
      <button
        type="button"
        {...withClassName(
          stylex.props(
            stylex.defaultMarker(),
            conversationSurface.collapsible,
            buttonStyles,
            viewStyles.collapsibleButton,
            canToggle || onActivate
              ? viewStyles.collapsibleCursorPointer
              : viewStyles.collapsibleCursorDefault
          ),
          cn('group', buttonClassName)
        )}
        onClick={canToggle ? () => setExpanded(!isExpanded) : onActivate}
        aria-expanded={canToggle ? isExpanded : undefined}
        data-conversation-disclosure={canToggle ? 'inline' : undefined}
      >
        <div {...stylex.props(viewStyles.collapsibleHeaderRow)}>
          {canToggle && showDisclosureIcon ? (
            <ChevronRight
              {...stylex.props(
                viewStyles.collapsibleChevron,
                isExpanded && viewStyles.collapsibleChevronOpen
              )}
            />
          ) : null}
          {left}
        </div>
        {right ? <div {...stylex.props(viewStyles.collapsibleAside)}>{right}</div> : null}
      </button>

      {shouldRenderBody ? (
        <div
          {...stylex.props(
            viewStyles.collapsibleBody,
            bodySpacing === 1.5
              ? viewStyles.stackOneHalf
              : bodySpacing === 2.5
                ? viewStyles.stackTwoHalf
                : viewStyles.stackTwo,
            bodyStyles
          )}
        >
          {children}
        </div>
      ) : null}
    </div>
  );
};

const ThoughtCard = ({
  text,
  fontSize,
  expanded,
  onExpandedChange,
  searchBlockId,
  isStreaming = false,
}: {
  text: string;
  fontSize: ConversationFontSize;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  searchBlockId?: string;
  isStreaming?: boolean;
}) => {
  const searchState = useSessionSearchBlockPrefix(searchBlockId ?? '');
  return (
    <CollapsibleCard
      isCollapsible
      expanded={searchState.hasActive ? true : expanded}
      onExpandedChange={onExpandedChange}
      containerClassName={cn(
        searchState.hasMatched && SEARCH_HIGHLIGHT_CONTAINER_MATCHED_CLASS_NAME,
        searchState.hasActive && SEARCH_HIGHLIGHT_CONTAINER_ACTIVE_CLASS_NAME
      )}
      containerProps={{ 'data-search-block-id': searchBlockId }}
      left={
        <Fragment>
          <Sparkles {...stylex.props(viewStyles.iconSmFlexNone, viewStyles.mutedForeground)} />
          <span {...stylex.props(activityTypography.control, viewStyles.thoughtLabel)}>
            Agent thinking
          </span>
        </Fragment>
      }
    >
      <div {...stylex.props(viewStyles.thoughtBody)}>
        <MarkdownRenderer
          text={text}
          size={fontSize}
          isStreaming={isStreaming}
          muted
          searchBlockId={searchBlockId}
        />
      </div>
    </CollapsibleCard>
  );
};

const PlanBlock = ({
  entries,
  fontSize,
}: {
  entries: PlanEntryItem[];
  fontSize: ConversationFontSize;
}) => (
  <div {...stylex.props(viewStyles.planCard)}>
    <div {...stylex.props(activityTypography.footnote, viewStyles.planHeading)}>
      <ListChecks {...stylex.props(viewStyles.iconMdPlain)} />
      Plan
    </div>
    <div>
      {entries.map((entry, index) => (
        <PlanEntryRow key={`${entry.content}-${index}`} entry={entry} fontSize={fontSize} />
      ))}
    </div>
  </div>
);

/**
 * The ONE plan surface. Every agent's plan reaches it, whatever carrier the
 * adapter used (`plan-surface.ts`): Codex's separate `proposed_plan` item and
 * Claude's / Kimi's card-carried `content` render the same panel, clamp the
 * same way, and open the same way while a decision is pending. Rendering the
 * card-carried ones as bare markdown was why a Claude plan looked nothing like
 * a Codex one.
 */
const PlanPanel = ({
  markdown,
  searchBlockId,
  messageId,
  itemIndex,
  sessionId,
  onFilePathClick,
  fontSize = DEFAULT_CONVERSATION_FONT_SIZE,
  awaitingDecision = false,
  isStreaming = false,
}: {
  markdown: string;
  /** Analytics only: resolves whether the plan belongs to a child (sub-agent) session. */
  sessionId?: SessionId;
  searchBlockId: string;
  messageId: string;
  itemIndex: number;
  onFilePathClick?: (filePath: string) => void;
  fontSize?: ConversationFontSize;
  /** The approval below this plan is still unanswered. */
  awaitingDecision?: boolean;
  /** The plan is still being written. */
  isStreaming?: boolean;
}) => {
  const plan = { markdown, status: isStreaming ? ('delta' as const) : ('completed' as const) };
  const copyWorkspaceId = useSessionCopyWorkspaceId();
  const handleAgentFileLinkClick = useCallback(
    (href: string) => {
      onFilePathClick?.(href);
    },
    [onFilePathClick]
  );
  const [didCopy, setDidCopy] = useState(false);
  const handleCopy = useCallback(async () => {
    const ok = await writeTextToClipboard(
      normalizeSessionLinksForExport(plan.markdown, copyWorkspaceId)
    );
    if (!ok) return;
    setDidCopy(true);
    window.setTimeout(() => setDidCopy(false), 1200);
  }, [plan.markdown, copyWorkspaceId]);

  /* A plan is long by nature and it now sits near the TOP of its turn, above the
     work it produced — unclamped it would push everything that happened after it
     off the screen. So it clamps ONCE IT IS HISTORY. While the plan is still
     being written, or while its approval is unanswered, it opens in full: a
     reader asked to approve or reject has to see the whole thing, and hiding
     two thirds of it behind a chevron is the one moment that is unacceptable.
     Collapsing then happens on the next render after the decision, never under
     the reader who just made it (`useState` keeps the mounted value).
     The toggle only appears when there is actually more to show, so a
     three-line plan keeps no chrome. */
  const defaultExpanded = awaitingDecision || plan.status === 'delta';
  const cachedExpanded = getExpandState(messageId).expandedByIndex[itemIndex];
  const [expanded, setExpandedState] = useState(cachedExpanded ?? defaultExpanded);
  // Persisted so Virtua unmounting the row while it scrolls away does not throw
  // away a reader's manual expansion.
  const setExpanded = useCallback(
    (next: boolean) => {
      setExpandedState(next);
      const cached = getExpandState(messageId);
      setExpandState(messageId, {
        ...cached,
        expandedByIndex: { ...cached.expandedByIndex, [itemIndex]: next },
      });
    },
    [itemIndex, messageId]
  );
  const postHog = usePostHog();
  const jotaiStore = useStore();
  const toggleExpanded = useCallback(
    (next: boolean) => {
      if (next) {
        // Read at click time so plan rows never subscribe to session meta.
        const parentSessionId = sessionId
          ? jotaiStore.get(sessionMetaAtomFamily(getSessionRoomId(sessionId)))?.parentSessionId
          : null;
        capturePostHogEvent(postHog, 'plan_panel/opened', {
          is_subagent: Boolean(parentSessionId),
        });
      }
      setExpanded(next);
    },
    [jotaiStore, postHog, sessionId, setExpanded]
  );
  const [overflows, setOverflows] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const searchState = useSessionSearchBlockPrefix(searchBlockId);
  const forceOpen = searchState.hasActive;
  const isOpen = expanded || forceOpen;
  useEffect(() => {
    const element = bodyRef.current;
    if (!element) return undefined;
    const check = () => setOverflows(element.scrollHeight > element.clientHeight + 1);
    check();
    return observeResizeOnAnimationFrame(element, check);
  }, [plan.markdown, isOpen]);

  if (!plan.markdown.trim()) {
    return null;
  }

  /* The plan is the same kind of object as the command block and the tool
     output beside it, so it wears the same panel: lighter header, plain body,
     no accent. The tinted border/fill made one ordinary panel in the turn look
     like the turn's alert, and the status pill restated what the surrounding
     turn already shows (a drafting plan is visibly still growing). */
  return (
    <div {...stylex.props(conversationPanelStyles.frame)}>
      <div {...stylex.props(conversationPanelStyles.header, conversationPanelStyles.headerRule)}>
        {/* The whole header toggles, matching `TerminalComponent`. The chevron is
            the affordance; it only exists when the body is actually clipped. */}
        <button
          type="button"
          {...stylex.props(viewStyles.planPanelHeader)}
          onClick={overflows || isOpen ? () => toggleExpanded(!isOpen) : undefined}
          aria-expanded={overflows || isOpen ? isOpen : undefined}
          disabled={!overflows && !isOpen}
        >
          {overflows || isOpen ? (
            <ChevronRight
              {...stylex.props(
                viewStyles.planPanelChevron,
                isOpen && viewStyles.planPanelChevronOpen
              )}
            />
          ) : (
            <FileText {...stylex.props(viewStyles.iconSm, viewStyles.mutedForeground)} />
          )}
          <span {...stylex.props(conversationPanelStyles.title)}>Proposed Plan</span>
        </button>
        <Tooltip.Provider>
          <Tooltip.Root>
            <Tooltip.Trigger
              delay={500}
              render={
                <Button
                  type="button"
                  variant="ghost"
                  icon
                  height="calc(var(--spacing) * 6)"
                  width="calc(var(--spacing) * 6)"
                  className={
                    stylex.props(messageActionButtonTheme, messageActionInkTheme).className
                  }
                  xstyle={viewStyles.planCopySpacing}
                  onClick={() => {
                    void handleCopy();
                  }}
                  aria-label="Copy plan"
                >
                  {didCopy ? (
                    <Check {...stylex.props(viewStyles.iconSmPlain)} />
                  ) : (
                    <Copy {...stylex.props(viewStyles.iconSmPlain)} />
                  )}
                </Button>
              }
            />
            <Tooltip.Content>{didCopy ? 'Copied' : 'Copy plan'}</Tooltip.Content>
          </Tooltip.Root>
        </Tooltip.Provider>
      </div>
      <div {...stylex.props(viewStyles.relative)}>
        <div
          ref={bodyRef}
          {...stylex.props(conversationPanelStyles.body, !isOpen && viewStyles.planPanelBody)}
        >
          <MarkdownRenderer
            text={plan.markdown}
            size={fontSize}
            onAgentFileLinkClick={onFilePathClick ? handleAgentFileLinkClick : undefined}
            searchBlockId={searchBlockId}
          />
        </div>
        {!isOpen && overflows ? (
          <div aria-hidden {...stylex.props(viewStyles.planPanelFade)} />
        ) : null}
      </div>
    </div>
  );
};

export const ProposedPlanBlock = ({
  plan,
  messageId,
  itemIndex,
  sessionId,
  onFilePathClick,
  fontSize = DEFAULT_CONVERSATION_FONT_SIZE,
  awaitingDecision = false,
}: {
  plan: ProposedPlanMessage;
  messageId: string;
  itemIndex: number;
  sessionId?: SessionId;
  onFilePathClick?: (filePath: string) => void;
  fontSize?: ConversationFontSize;
  awaitingDecision?: boolean;
}) => (
  <PlanPanel
    markdown={plan.markdown}
    searchBlockId={getProposedPlanSearchBlockId(messageId, itemIndex)}
    messageId={messageId}
    itemIndex={itemIndex}
    sessionId={sessionId}
    onFilePathClick={onFilePathClick}
    fontSize={fontSize}
    awaitingDecision={awaitingDecision}
    isStreaming={plan.status === 'delta'}
  />
);

// Inline marker so the user can locate where the goal entered the timeline.
// Rich controls and metrics live in the sticky `SessionGoalBanner`.
const GoalBlock = ({ goal }: { goal: GoalMessage }) => {
  const objective = sanitizeGoalObjective(goal.objective);
  const meta = getGoalStatusPresentation(goal.status);
  const StatusIcon = meta.Icon;

  return (
    <div {...stylex.props(activityTypography.caption, viewStyles.goalRow)}>
      <Target {...stylex.props(viewStyles.goalIcon)} aria-hidden="true" />
      <StatusIcon
        {...stylex.props(
          viewStyles.goalStatusIcon,
          meta.textStyle,
          meta.pulse && viewStyles.goalStatusPulse
        )}
        aria-hidden="true"
      />
      <span
        {...stylex.props(
          viewStyles.goalObjective,
          goal.status === 'cleared' && viewStyles.goalObjectiveCleared
        )}
      >
        {objective}
      </span>
    </div>
  );
};

const PLAN_STATUS_META: Record<
  PlanEntryItem['status'],
  {
    label: string;
    icon: ComponentType<{ className?: string }>;
    style: stylex.StyleXStyles;
  }
> = {
  pending: {
    label: 'Pending',
    icon: Circle,
    style: viewStyles.planStatusPending,
  },
  in_progress: {
    label: 'In progress',
    icon: CarbonInProgress,
    style: viewStyles.planStatusInProgress,
  },
  completed: {
    label: 'Completed',
    icon: CheckCircle2,
    style: viewStyles.planStatusCompleted,
  },
};

/**
 * How urgent a plan entry is, as one of the tones the Badge already has: the
 * three colours this table used to name by hand are those three outcomes.
 */
const PRIORITY_META: Record<PlanEntryItem['priority'], { label: string; tone: BadgeTone }> = {
  high: { label: 'High', tone: 'danger' },
  medium: { label: 'Medium', tone: 'warning' },
  low: { label: 'Low', tone: 'success' },
};

const PlanEntryRow = ({
  entry,
  fontSize,
}: {
  entry: PlanEntryItem;
  fontSize: ConversationFontSize;
}) => {
  const statusMeta =
    PLAN_STATUS_META[String(entry.status) as keyof typeof PLAN_STATUS_META] ??
    PLAN_STATUS_META.pending;
  const StatusIcon = statusMeta.icon;
  const priorityMeta =
    PRIORITY_META[String(entry.priority) as keyof typeof PRIORITY_META] ?? PRIORITY_META.medium;

  return (
    <div {...stylex.props(viewStyles.planEntryCard)}>
      <div {...stylex.props(viewStyles.planEntryHeader)}>
        <div
          {...stylex.props(viewStyles.planEntryTitle)}
          style={conversationTextFontSizeStyle(fontSize)}
        >
          <StatusIcon {...stylex.props(viewStyles.iconMdPlain, statusMeta.style)} />
          <span {...stylex.props(viewStyles.planEntryText)}>{entry.content}</span>
        </div>
        <Badge tone={priorityMeta.tone}>{priorityMeta.label}</Badge>
      </div>
    </div>
  );
};

// memo matters here: this is the heaviest leaf in the chat stream (diffs,
// terminals, permission blocks), and during streaming its parents re-render
// per delta. `toolCall` identity is preserved by loro-mirror for unchanged
// items, so a shallow compare skips completed tool calls entirely.
const ToolCallCard = memo(function ToolCallCard({
  toolCall,
  fontSize,
  expanded,
  onExpandedChange,
  onFilePathClick,
  inlineOutput = false,
}: {
  toolCall: ToolCallMessage;
  fontSize: ConversationFontSize;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  onFilePathClick?: (filePath: string) => void;
  inlineOutput?: boolean;
}) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  if (toolCall.activityKind === 'codex_retry') {
    if (toolCall.status !== 'pending' && toolCall.status !== 'in_progress') return null;
    return (
      <div className={PROCESS_STATUS_LINE_CLASS(isMobile)}>
        <Spinner {...stylex.props(viewStyles.processIconEm)} aria-hidden="true" />
        <span>{t('sessions.activity.retrying', 'Retrying…')}</span>
      </div>
    );
  }
  if (toolCall.activityKind === 'context_compaction') {
    const isCompacting = toolCall.status === 'pending' || toolCall.status === 'in_progress';
    return (
      <div className={PROCESS_STATUS_LINE_CLASS(isMobile)}>
        {isCompacting ? (
          <Spinner {...stylex.props(viewStyles.processIconEm)} aria-hidden="true" />
        ) : null}
        <span>
          {isCompacting
            ? t('sessions.activity.compactingContext', 'Compacting context')
            : toolCall.status === 'failed'
              ? t('sessions.activity.contextCompactionFailed', 'Context compaction failed')
              : t('sessions.activity.contextCompacted', 'Context compacted')}
        </span>
      </div>
    );
  }
  const kindMeta = toolCall.kind ? TOOL_KIND_META[toolCall.kind] : undefined;
  const isActivityRow = inlineOutput;

  const hasDiffContent = Boolean(toolCall.content?.some((block) => block.type === 'diff'));
  const hasTerminalContent = Boolean(
    toolCall.content?.some(
      (block) => block.type === 'terminal_command' || block.type === 'terminal_output'
    )
  );
  const contentBlocks = toolCall.content?.filter((block) => {
    if (!hasDiffContent) return true;
    return block.type !== 'terminal' && block.type !== 'terminal_output';
  });

  const hasOutput = Boolean(toolCall.rawOutput);
  /* A cancelled request records nothing, so it must not count towards the body:
     otherwise the card stays collapsible and opens onto empty padding. */
  const hasPermission =
    Boolean(toolCall.permissionRequest) &&
    toolCall.permissionRequest?.outcome?.outcome !== 'cancelled';
  const commandLines = (contentBlocks ?? []).flatMap((block) =>
    block.type === 'terminal_command' ? [formatToolCommand(block)] : []
  );
  const isShellCommand = isCommandToolCall(toolCall);

  const title = toolCall.title
    ? sanitizeToolTitle(toolCall.title)
    : (kindMeta?.label ?? 'Tool call');

  const isFailed = toolCall.status === 'failed';
  const isRunning = toolCall.status === 'in_progress';
  const titleColorStyle = isFailed ? viewStyles.toolCallStatusDanger : false;

  const isFileAction = toolCall.kind === 'read' || toolCall.kind === 'edit';
  const isReadOnly = toolCall.kind === 'read';
  const isTerminalExecuteToolCall = toolCall.kind === 'execute' && hasTerminalContent;
  const filePath =
    (isFileAction && toolCall.locations?.[0]?.path) ||
    (isFileAction && toolCall.title && kindMeta?.label
      ? extractFilePathFromTitle(toolCall.title, kindMeta.label)
      : null);
  const normalizedFilePath = filePath ? normalizeWorktreePath(filePath) : null;
  const fileName = normalizedFilePath ? getFileNameFromPath(normalizedFilePath) : null;
  const isFilePathClickable = Boolean(filePath && onFilePathClick);
  const triggerFilePathClick = () => {
    if (filePath && onFilePathClick) {
      // Display shortening must not change the file's identity. The owning
      // session decides whether a host path needs portable-worktree mapping.
      onFilePathClick(filePath);
    }
  };
  const handleFilePathClick = (event: ReactMouseEvent<HTMLSpanElement>) => {
    event.preventDefault();
    event.stopPropagation();
    triggerFilePathClick();
  };
  const handleFilePathKeyDown = (event: ReactKeyboardEvent<HTMLSpanElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      triggerFilePathClick();
    }
  };

  /* An execute step's one-line text block is its description ("List the
     worktree"): it becomes the row's title and leaves the body. */
  let terminalTitleBlockIndex: number | null = null;
  let terminalTitleFromContent: string | null = null;
  if (isTerminalExecuteToolCall && contentBlocks) {
    for (let index = 0; index < contentBlocks.length; index += 1) {
      const block = contentBlocks[index];
      if (!block) continue;
      if (block.type !== 'content') continue;
      if (block.content.type !== 'text') continue;
      const text = block.content.text.trim();
      if (!text) continue;
      if (text.includes('\n')) continue;
      if (text.length > 96) continue;
      if (isToolCommandEcho(text, commandLines)) continue;
      terminalTitleBlockIndex = index;
      terminalTitleFromContent = text;
      break;
    }
  }

  const displayTitle = isTerminalExecuteToolCall ? (terminalTitleFromContent ?? title) : title;
  const isToolSearch = isToolSearchTitle(toolCall.title);
  const commandVerb = isCommandToolCall(toolCall) ? 'Run' : undefined;
  /* The tense verb is the running signal: a shimmering "Running …" needs no
     spinner. Keep it only where the step's own wording carries no tense
     (authored labels like "Shell: …"). */
  const stepVerb =
    isFileAction && fileName
      ? kindMeta?.label
      : (TOOL_TITLE_LEADING_WORD.exec(displayTitle)?.[1] ?? commandVerb);
  const runningIndicator =
    isRunning && !(stepVerb && TOOL_VERB_FORMS[stepVerb]) ? (
      <Spinner {...stylex.props(viewStyles.iconMdPlain, viewStyles.mutedForeground)} />
    ) : null;

  /* Everything the step did and got back, in order, as sections of one sheet
     (`tool-call-detail.tsx`). A diff is its own surface, so it closes the
     sheet before it and opens a new one after. */
  const renderDetail = () => {
    const nodes: ReactNode[] = [];
    let sections: ReactNode[] = [];
    const flushSheet = () => {
      if (sections.length === 0) return;
      nodes.push(<ToolDetailSheet key={`sheet-${nodes.length}`}>{sections}</ToolDetailSheet>);
      sections = [];
    };
    const pushOutput = (key: string, outputs: TerminalOutputBlockType[]) => {
      const preview = prepareTerminalOutputBlocksPreview(outputs);
      sections.push(
        <ToolOutputSection
          key={key}
          output={preview.text}
          limited={preview.wasLimited || outputs.some((output) => output.truncated === true)}
          exitCode={outputs[outputs.length - 1]?.exitStatus?.exitCode}
          fontSize={fontSize}
        />
      );
    };

    const blocks = contentBlocks ?? [];
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index];
      if (!block || index === terminalTitleBlockIndex) continue;

      if (block.type === 'terminal_command' || block.type === 'terminal_output') {
        const outputs: TerminalOutputBlockType[] = [];
        let next = block.type === 'terminal_command' ? index + 1 : index;
        while (next < blocks.length) {
          const nextBlock = blocks[next];
          if (next === terminalTitleBlockIndex || nextBlock?.type === 'terminal') {
            next += 1;
            continue;
          }
          if (nextBlock?.type !== 'terminal_output') break;
          outputs.push(nextBlock);
          next += 1;
        }
        if (block.type === 'terminal_command') {
          sections.push(
            <ToolCommandSection
              key={`command-${index}`}
              command={formatToolCommand(block)}
              shell={isShellCommand}
              running={isRunning}
              fontSize={fontSize}
            />
          );
        }
        if (outputs.length > 0) pushOutput(`output-${index}`, outputs);
        index = next - 1;
        continue;
      }

      if (block.type === 'terminal') {
        if (hasTerminalContent) continue;
        sections.push(
          <ToolCaptionSection key={`terminal-${index}`}>
            Terminal output is streaming in your CLI
          </ToolCaptionSection>
        );
        continue;
      }

      if (block.type === 'diff') {
        flushSheet();
        nodes.push(<DiffBlockRenderer key={`diff-${index}`} block={block} />);
        continue;
      }

      if (block.type !== 'content') continue;
      const { content } = block;
      if (content.type === 'text') {
        if (isToolCommandEcho(content.text, commandLines)) continue;
        // Raw tool input arrives as serialized JSON text; keep it out of the
        // Markdown pipeline so single-`$` math cannot eat fragments like `$(...)`.
        const verbatim =
          detectToolCallJsonText(content.text) ?? extractFencedToolText(content.text);
        // A shell step's plain text is what the program printed (Pi histories stored
        // it so); Markdown would fold its line breaks into one paragraph.
        if (verbatim === null && toolCall.kind === 'execute') {
          pushOutput(`text-${index}`, [
            { type: 'terminal_output', output: content.text, stream: 'combined' },
          ]);
          continue;
        }
        sections.push(
          isToolSearch || verbatim !== null ? (
            <ToolVerbatimSection
              key={`text-${index}`}
              value={verbatim ?? content.text}
              fontSize={fontSize}
            />
          ) : (
            <ToolDetailSection key={`text-${index}`}>
              <MarkdownRenderer
                text={content.text}
                size={fontSize}
                compact
                className={ACTIVITY_STEP_BODY_CLASS}
                onAgentFileLinkClick={onFilePathClick}
              />
            </ToolDetailSection>
          )
        );
        continue;
      }
      sections.push(
        <ToolDetailSection key={`content-${index}`}>
          <StandardToolContentBlock
            content={content}
            onFilePathClick={onFilePathClick}
            fontSize={fontSize}
          />
        </ToolDetailSection>
      );
    }

    if (hasOutput) {
      sections.push(
        <ToolVerbatimSection
          key="raw-output"
          value={formatJsonValue(toolCall.rawOutput)}
          fontSize={fontSize}
        />
      );
    }
    flushSheet();
    return nodes;
  };

  const detailNodes = isReadOnly ? [] : renderDetail();
  const hasDetails = detailNodes.length > 0 || hasPermission;

  return (
    <CollapsibleCard
      isCollapsible={hasDetails && !isReadOnly}
      defaultExpanded={isRunning || hasTerminalContent || isFailed || hasPermission}
      expanded={expanded}
      onExpandedChange={onExpandedChange}
      containerStyles={isActivityRow ? viewStyles.activityToolContainer : undefined}
      buttonClassName={isActivityRow ? ACTIVITY_PROCESS_TEXT_CLASS : undefined}
      // Top-level tool cards share the turn rail, without the step's inset.
      buttonStyles={isActivityRow ? conversationSurface.step : conversationSurface.flushCollapsible}
      /* An expanded body starts on the rail, like every other collapsible
         region in a turn. It still needs air under the title — they were 0px
         apart — but not an indent. */
      bodySpacing={isActivityRow ? 1.5 : 2.5}
      bodyStyles={isActivityRow ? viewStyles.activityToolBody : viewStyles.toolBody}
      right={runningIndicator}
      /* A file step with nothing to open (a read) is the file: pressing the
         row opens it. A step that unfolds keeps the row for that, and its
         file name is the link. */
      onActivate={isFilePathClickable ? triggerFilePathClick : undefined}
      left={
        <div
          {...stylex.props(
            viewStyles.toolCallHeader,
            /* The header and expanded body share the same rail. */
            titleColorStyle
          )}
        >
          {isFileAction && fileName ? (
            /* One word space between the verb and its file, not a 6px gap. */
            <div {...stylex.props(viewStyles.toolCallTitleRow)}>
              <span
                {...stylex.props(
                  viewStyles.toolCallFileVerb,
                  isActivityRow ? conversationSurface.processText : activityTypography.control,
                  isActivityRow ? viewStyles.toolCallFileVerbActivity : viewStyles.fontSemibold
                )}
              >
                {kindMeta?.label && TOOL_VERB_FORMS[kindMeta.label] ? (
                  <ToolVerb word={kindMeta.label} status={toolVerbStatus(toolCall.status)} />
                ) : (
                  (kindMeta?.label ?? title)
                )}
              </span>
              <Tooltip.Provider>
                <Tooltip.Root>
                  <Tooltip.Trigger
                    render={
                      <span
                        role={isFilePathClickable ? 'button' : undefined}
                        tabIndex={isFilePathClickable ? 0 : undefined}
                        onClick={isFilePathClickable ? handleFilePathClick : undefined}
                        onKeyDown={isFilePathClickable ? handleFilePathKeyDown : undefined}
                        {...stylex.props(
                          isActivityRow ? viewStyles.toolCallFileLink : viewStyles.toolCallFileChip,
                          isActivityRow
                            ? conversationSurface.processText
                            : activityTypography.caption,
                          isFilePathClickable && viewStyles.toolCallCursor,
                          isFilePathClickable && !isActivityRow && viewStyles.toolCallFileChipHover
                        )}
                      >
                        {normalizedFilePath && !isActivityRow ? (
                          <FileIcon
                            filePath={normalizedFilePath}
                            {...stylex.props(viewStyles.toolCallFileIcon)}
                          />
                        ) : null}
                        <span
                          {...stylex.props(
                            viewStyles.toolCallFileName,
                            isActivityRow
                              ? conversationSurface.processText
                              : activityTypography.footnote,
                            isActivityRow ? viewStyles.toolCallFileNameHover : viewStyles.fontMono
                          )}
                        >
                          {fileName}
                        </span>
                      </span>
                    }
                  />
                  {normalizedFilePath ? (
                    <Tooltip.Content>{normalizedFilePath}</Tooltip.Content>
                  ) : null}
                </Tooltip.Root>
              </Tooltip.Provider>
            </div>
          ) : (
            <ToolTitleWithHighlight
              title={displayTitle}
              status={toolVerbStatus(toolCall.status)}
              verb={commandVerb}
              className={
                stylex.props(
                  viewStyles.toolTitle,
                  isActivityRow ? viewStyles.activityStepTitle : activityTypography.control,
                  isActivityRow ? conversationSurface.processText : viewStyles.fontSemibold
                ).className
              }
            />
          )}
        </div>
      }
    >
      {hasDetails && !isReadOnly ? (
        <Fragment>
          {detailNodes}
          {hasPermission && <PermissionRequestBlock toolCall={toolCall} />}
        </Fragment>
      ) : null}
    </CollapsibleCard>
  );
});

const TOOL_KIND_META: Record<
  NonNullable<ToolCallMessage['kind']>,
  { label: string; icon: ComponentType<{ className?: string }> }
> = {
  read: { label: 'Read', icon: BookOpen },
  edit: { label: 'Edit', icon: PencilLine },
  delete: { label: 'Delete', icon: Trash2 },
  move: { label: 'Move', icon: MoveRight },
  search: { label: 'Search', icon: Search },
  execute: { label: 'Execute', icon: Terminal },
  bash: { label: 'Bash', icon: Terminal },
  computer: { label: 'Computer', icon: Info },
  write: { label: 'Write', icon: FileText },
  mcp: { label: 'MCP', icon: Wrench },
  think: { label: 'Think', icon: Brain },
  fetch: { label: 'Fetch', icon: Globe },
  switch_mode: { label: 'Switch mode', icon: Workflow },
  other: { label: 'Tool', icon: Wrench },
};

type DiffBlockType = Extract<ToolCallContentBlock, { type: 'diff' }>;
type TerminalOutputBlockType = Extract<ToolCallContentBlock, { type: 'terminal_output' }>;

/**
 * Renders a diff block using the content directly from the block.
 */
const DiffBlockRenderer = ({ block }: { block: DiffBlockType }) => (
  <DiffViewer path={block.path} oldText={block.oldText ?? ''} newText={block.newText ?? ''} />
);

// MCP tool content (`resource_link`, `resource`, `image`) carries URIs supplied
// by the agent and arbitrary upstream MCP servers. Untrusted strings reach `<a
// href>` and `<source src>` sinks here; React doesn't strip `javascript:`
// hrefs, so we filter the scheme to `http(s):`/`mailto:`/`tel:` (plus same-origin
// paths) before rendering.
const SAFE_TOOL_HREF_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'tel:']);

function sanitizeToolContentHref(value: string | undefined | null): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  // Permit plain paths and fragments (relative to the current document).
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('?') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../')
  ) {
    if (trimmed.startsWith('//')) return undefined; // protocol-relative → reject
    return trimmed;
  }
  if (typeof window === 'undefined') return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed, window.location.origin);
  } catch {
    return undefined;
  }
  if (!SAFE_TOOL_HREF_SCHEMES.has(parsed.protocol)) return undefined;
  return parsed.toString();
}

// MIME types in MCP responses are agent-controlled, so refuse anything that
// isn't a single `type/subtype` token before splicing into a `data:` URL.
// base64 payloads must be valid base64 alphabet only.
const SAFE_MIME_PATTERN = /^[a-z0-9][a-z0-9!#$&^_+\-.]*\/[a-z0-9][a-z0-9!#$&^_+\-.]*$/i;
const BASE64_PATTERN = /^[A-Za-z0-9+/=\s]*$/;

function buildSafeBase64DataUrl(
  mimeType: string | undefined,
  data: string | undefined
): string | undefined {
  if (typeof mimeType !== 'string' || !SAFE_MIME_PATTERN.test(mimeType)) return undefined;
  if (typeof data !== 'string' || !BASE64_PATTERN.test(data)) return undefined;
  return `data:${mimeType};base64,${data.replace(/\s+/g, '')}`;
}

const StandardToolContentBlock = ({
  content,
  onFilePathClick,
  fontSize,
}: {
  content: StandardToolContent;
  onFilePathClick?: (filePath: string) => void;
  fontSize: ConversationFontSize;
}) => {
  const readonly = useContext(SessionReadonlyContext);
  switch (content.type) {
    // Text is laid out by `ToolCallCard`, which owns the verbatim/Markdown split.
    case 'image': {
      const src =
        content.uri && !readonly
          ? sanitizeToolContentHref(content.uri)
          : buildSafeBase64DataUrl(content.mimeType, content.data);
      if (!src) return null;
      return (
        <div>
          <div {...stylex.props(activityTypography.footnote, viewStyles.toolContentLabel)}>
            Image
          </div>
          <img
            src={src}
            alt={content.annotations?.audience ? 'Shared image' : 'Generated image'}
            {...stylex.props(viewStyles.toolImage)}
          />
        </div>
      );
    }
    case 'audio': {
      const src = buildSafeBase64DataUrl(content.mimeType, content.data);
      if (!src) return null;
      return (
        <div>
          <div {...stylex.props(activityTypography.footnote, viewStyles.toolContentLabel)}>
            Audio
          </div>
          <audio controls {...stylex.props(viewStyles.toolAudio)}>
            <source src={src} />
          </audio>
        </div>
      );
    }
    case 'resource_link': {
      const href = readonly ? undefined : sanitizeToolContentHref(content.uri);
      if (!href) {
        return (
          <div
            {...stylex.props(viewStyles.toolResourceCard)}
            style={conversationTextFontSizeStyle(fontSize)}
          >
            <FileText {...stylex.props(viewStyles.iconMdPlain)} />
            {content.title || content.name}
          </div>
        );
      }
      return (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          {...stylex.props(viewStyles.toolResourceLink)}
          style={conversationTextFontSizeStyle(fontSize)}
        >
          <FileText {...stylex.props(viewStyles.iconMdPlain)} />
          {content.title || content.name}
        </a>
      );
    }
    case 'resource': {
      if ('text' in content.resource) {
        return (
          <MarkdownBlock
            text={content.resource.text}
            size={fontSize}
            onFilePathClick={onFilePathClick}
          />
        );
      }
      const href = readonly ? undefined : sanitizeToolContentHref(content.resource.uri);
      if (!href) return null;
      return (
        <div>
          <div {...stylex.props(activityTypography.footnote, viewStyles.toolContentLabel)}>
            Resource
          </div>
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            {...stylex.props(viewStyles.toolResourceDownload)}
            style={conversationTextFontSizeStyle(fontSize)}
          >
            Download blob
          </a>
        </div>
      );
    }
    default:
      return null;
  }
};

/**
 * A plan exit (`switch_mode`) renders as the DECISION, nothing else.
 *
 * Claude's `ExitPlanMode` carries the plan as a `content` text block, so that
 * still renders here; Codex puts the plan in `rawInput` (never displayed) and
 * emits a separate `proposed_plan`, which `buildAssistantMessageRenderItems`
 * moves directly above this row. Either way the reader gets plan-then-decision,
 * with no title restating the question the outcome already answers.
 */
const PlanExitBlock = ({
  toolCall,
  fontSize,
  onFilePathClick,
  messageId,
  itemIndex,
  sessionId,
  awaitingDecision = false,
  planRenderedSeparately = false,
}: {
  toolCall: ToolCallMessage;
  /** Analytics only: resolves whether the plan belongs to a child (sub-agent) session. */
  sessionId?: SessionId;
  fontSize: ConversationFontSize;
  onFilePathClick?: (filePath: string) => void;
  messageId: string;
  itemIndex: number;
  awaitingDecision?: boolean;
  /** The turn renders the plan as its own `proposed_plan` row (Codex). */
  planRenderedSeparately?: boolean;
}) => {
  /* Claude and Kimi carry the plan in the card; Codex renders it as its own row
     just above. Take it from the card only when nobody else is showing it, or
     the plan prints twice. */
  const carriedMarkdown = planRenderedSeparately ? null : resolvePlanExitMarkdown(toolCall);
  return (
    <div {...stylex.props(viewStyles.stackTwo)}>
      {carriedMarkdown ? (
        <PlanPanel
          markdown={carriedMarkdown}
          searchBlockId={getProposedPlanSearchBlockId(messageId, itemIndex)}
          messageId={messageId}
          itemIndex={itemIndex}
          sessionId={sessionId}
          onFilePathClick={onFilePathClick}
          fontSize={fontSize}
          awaitingDecision={awaitingDecision}
        />
      ) : null}
      <PermissionRequestBlock toolCall={toolCall} />
    </div>
  );
};

/**
 * A permission request's place in the turn. While it is pending the answer is
 * given in the prompt that stands in for the composer — the one live surface —
 * so this line only says the turn is waiting there. Once answered it is the
 * record: what was chosen, on one line.
 */
const PermissionRequestBlock = ({ toolCall }: { toolCall: ToolCallMessage }) => {
  const readonly = useContext(SessionReadonlyContext);
  const permission = toolCall.permissionRequest;
  const { t } = useTranslation();

  const askQuestionMeta = useMemo(
    () => (permission ? parseAskUserQuestionPermissionMeta(permission._meta) : null),
    [permission]
  );
  const readonlyAnswers = useMemo(
    () =>
      askQuestionMeta && permission
        ? extractAskUserQuestionAnswersFromOutcome(askQuestionMeta, permission.outcome)
        : null,
    [askQuestionMeta, permission]
  );

  if (!permission) {
    return null;
  }

  if (askQuestionMeta && readonlyAnswers) {
    return (
      <AskUserQuestionCard
        meta={askQuestionMeta}
        mode={{ kind: 'readonly', answers: readonlyAnswers }}
      />
    );
  }

  const record = resolvePermissionRecord(permission);

  // `ToolCallCard` also drops the body for a withdrawn request, so this is the
  // second gate rather than the only one.
  if (record.kind === 'withdrawn') {
    return null;
  }

  if (record.kind === 'pending') {
    return (
      <div
        {...withClassName(stylex.props(viewStyles.toolPermissionRow), ACTIVITY_PROCESS_TEXT_CLASS)}
      >
        <span {...stylex.props(viewStyles.toolPermissionLabel)}>
          {readonly
            ? t('sharing.permissionPending', 'Waiting for the author')
            : t('sessions.permission.waitingInline', 'Waiting for your answer')}
        </span>
      </div>
    );
  }

  const label =
    record.optionName ??
    (record.allowed
      ? t('sessions.permissionApproved', 'Permission Approved')
      : t('sessions.permissionDenied', 'Permission Denied'));
  return (
    <div
      {...withClassName(stylex.props(viewStyles.toolPermissionRow), ACTIVITY_PROCESS_TEXT_CLASS)}
    >
      {/* Truncated like every other process row: an `allow_always` name runs
          to a full sentence, and the record must stay one line. */}
      <span {...stylex.props(viewStyles.toolPermissionLabel)} title={label}>
        {label}
      </span>
    </div>
  );
};
