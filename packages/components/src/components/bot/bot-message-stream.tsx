import * as stylex from '@stylexjs/stylex';
import {
  createBotReplyRef,
  DEFAULT_BOT_NAME,
  formatBotAnchorId,
  hasBotBubbleBody,
  isHumanOrLegacyMessageAuthor,
  parseBotTriggerWakePrompt,
  type AgentRoleProposalMeta,
  type BotCollabRequestNoticeMeta,
  type BotInboxCardDoc,
  type BotTriggerReceiptMeta,
  type BotTriggerWakeHeader,
  type MessageContent,
  type ScheduleEditProposalMeta,
  type ScheduleProposalMeta,
  type SessionHistoryParsed,
  type SessionId,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { ScrollToLatestButton } from '../shared/scroll-to-latest-button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text as textScale } from '@lody/ui/tokens/scales.stylex';
import { useAtomValue } from 'jotai';
import {
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Copy,
  Inbox,
} from 'lucide-react';
import {
  createContext,
  forwardRef,
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { getRpcDeliveredTurnKey, rpcDeliveredTurnsAtom } from '@/atoms/session-dispatch-delivery';
import { DEFAULT_CONVERSATION_FONT_SIZE, type ConversationFontSize } from '@/atoms/settings';
import { AgentRoleProposalNotice } from '@/components/ai-gui/agent-role-proposal-notice';
import { ContainerQueryProvider } from '@/components/ai-gui/container-query-provider';
import { conversationTextFontSizeStyle } from '@/components/ai-gui/conversation-font-size-classes';
import { EngineConversationScroller } from '@/components/ai-gui/conversation-list/engine-conversation-scroller';
import type {
  ConversationListHandle,
  ConversationRowComponentProps,
  ConversationScrollerState,
} from '@/components/ai-gui/conversation-list/types';
import { getCopyTextFromMessageItems } from '@/components/ai-gui/message-copy';
import {
  isMessageActionsToggleTap,
  toggleMobileMessageActions,
  useMobileMessageActionsRevealed,
} from '@/components/ai-gui/mobile-message-actions';
import { hasVisibleOperationContent } from '@/components/ai-gui/operation-completion-visibility';
import { shouldRenderSystemRowItem } from '@/components/ai-gui/message-content-guards';
import {
  ScheduleEditProposalNotice,
  ScheduleProposalNotice,
} from '@/components/schedules/schedule-proposal-notice';
import { conversation } from '@lody/views/conversation/tokens.stylex';
import { conversationSurface } from '@/components/ai-gui/surface';
import {
  estimatePlaceholderHeight,
  TurnPlaceholderRow,
} from '@/components/ai-gui/turn-placeholder-row';
import {
  ImagePreviewDialog,
  SessionImagePreviewContext,
  SystemNoticeView,
  UserChatBubble,
  UserMessageAuthorSlot,
  UserMessageMetadataAuthor,
  type AgentActivityTone,
  type ChatStreamItem,
  type SessionChatUser,
  type UnreadEntryAnchor,
  type VisibleTurnRange,
} from '@/components/ai-gui/view';
import { useSessionSearch } from '@/components/sessions/session-search-context';
import { ConversationColumn } from '@/components/shared/conversation-column';
import { currentWorkspaceIdAtom } from '@/atoms';
import { useBotInboxCards } from '@/hooks/use-bot-inbox-cards';
import { useIsMobile } from '@/hooks/use-mobile';
import { useWorkspaceSenderProfile } from '@/hooks/use-workspace-sender-profile';
import { writeTextToClipboard } from '@/lib/clipboard';
import type { EngineRow, EntryAnchorRequest } from '@/lib/conversation-scroll/types';
import { formatConversationTimestamp } from '@/lib/format-conversation-timestamp';
import { toIntlLocale } from '@/lib/intl-locale';
import { openExternalUrl } from '@/lib/native-browser';
import { getBotMessageSearchBlockId } from '@/lib/session-chat-search';
import {
  collectSessionImageGalleryEntries,
  findSessionImageGalleryEntryIndex,
  type SessionImageGalleryEntry,
} from '@/lib/session-image-gallery';
import type { SessionNavigationTarget } from '@/lib/session-navigation';
import { withClassName } from '@/lib/stylex';
import { cn } from '@/lib/utils';
import { useTheme } from '@/theme-provider';
import { Tooltip } from '@/ui/armed-overlays';
import {
  messageActionButtonTheme,
  messageActionInkTheme,
} from '../../style/message-action-button.stylex';
import { themeColors } from '../../style/theme-colors.stylex';
import { themeDuration, themeEasing } from '../../style/theme-scale.stylex';
import { BotProactiveCard } from './bot-action-bar';
import {
  BotBudgetProposalCard,
  BotMetricProposalCard,
  type BotBudgetProposalNoticeMeta,
  type BotMetricCardNoticeMeta,
} from './bot-metric-card';
import { BotReportBlockerCard, type BotReportBlockerNoticeMeta } from './bot-report-blocker-card';
import { BotSkillNoticeRow, type BotSkillNoticeMeta } from './bot-skill-notice-row';
import {
  BOT_CARD_DISMISSED_ACTION_ID,
  BOT_CUSTOM_FEEDBACK_ACTION_ID,
  buildSupersededBotCardKeys,
  formatBotBubbleKey,
  resolveBotProactiveCard,
} from './bot-action-engine';
import { isBotAvatarStreamSeeded, seedBotAvatarStreamSnapshot } from './bot-avatar-mood';
import { BotBubbleAvatar } from './bot-bubble-avatar';
import { BotQuestionCard } from './bot-question-card';
import { useBotConversation } from './bot-conversation';
import { BotMessageBody } from './bot-message-body';
import { toggleBotReadGroupExpanded } from './bot-read-bubbles';
import { BotBubbleSideActions, BotInlineQuoteChip, BotThreadReplyCountPill } from './bot-reply-ui';
import {
  buildBotUserReactionsByTurnId,
  buildBotVirtualRows,
  getTextContentFromMessageItems,
  isHiddenBotSystemItem,
  isHiddenBotUserTurn,
  resolveActiveBotStatus,
  type BotUserReaction,
  type BotVirtualRow,
} from './bot-stream-model';
import { BotCollabRequestCard } from './bot-collab-request-card';
import { BotTriggerReceiptRow } from './bot-trigger-receipt-row';
import { ConnectorBrandLogo } from './connector-brand-logo';

const CONVERSATION_OVERSCAN = 800;
const SCROLL_EDGE_THRESHOLD_PX = 8;
const EMPTY_GALLERY_ENTRIES: readonly SessionImageGalleryEntry[] = [];
const CONVERSATION_VIEWPORT_STYLE: CSSProperties = {
  paddingTop: 'calc(var(--conversation-top-inset, 0px) + 1.5rem)',
  paddingBottom: '1.5rem',
  paddingLeft: '0px',
  paddingRight: '0px',
};

const CoordinatorSupersededCardsContext = createContext<ReadonlySet<string> | undefined>(undefined);
export const BotUserReactionsContext = createContext<
  ReadonlyMap<string, BotUserReaction> | undefined
>(undefined);

const coordinatorDotWave = stylex.keyframes({
  '0%, 80%, 100%': { opacity: 0.3, transform: 'scale(0.85)' },
  '40%': { opacity: 1, transform: 'scale(1.12)' },
});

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
    fontSize: textScale.captionSize,
    fontWeight: 500,
  },
  badgeDelegate: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.accent} 14%)`,
    color: colors.accent,
  },
  timeLabel: {
    fontSize: textScale.captionSize,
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
    fontSize: textScale.footnoteSize,
    cursor: 'pointer',
  },
  eventChipStatic: {
    backgroundColor: 'transparent',
    cursor: 'default',
  },
  eventChipText: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    maxWidth: 360,
  },
});

// Both senders use the same desktop bubble geometry. The bubble itself
// supplies the prose inset, including the first paragraph of a Bot reply.
const desktopBubbleTheme = stylex.createTheme(conversation, {
  bubblePaddingInline: space[3],
  bubblePaddingBlock: space[2],
  bubbleRadius: radius.small,
  railInset: '0px',
  paragraphGap: space[2],
});

const NARROW_REPLY = '@container bot-reply (width < 440px)';

const styles = stylex.create({
  streamRoot: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    flex: '1 1 0%',
    minHeight: 0,
    minWidth: 0,
    overflow: 'hidden',
  },
  emptyStreamScroll: {
    flex: '1 1 0%',
    minHeight: 0,
    overflowY: 'auto',
    display: 'flex',
    flexDirection: 'column',
  },
  conversationViewport: {
    height: '100%',
    width: '100%',
    overflowY: 'auto',
    overflowX: 'hidden',
  },
  topFade: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: 24,
    pointerEvents: 'none',
    backgroundImage: `linear-gradient(to bottom, ${colors.background}, transparent)`,
    zIndex: 4,
  },
  bottomFade: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    height: 36,
    pointerEvents: 'none',
    backgroundImage: `linear-gradient(to top, ${colors.background}, transparent)`,
    zIndex: 4,
  },
  scrollToLatestWrap: {
    position: 'absolute',
    bottom: space[3],
    left: 0,
    right: 0,
    zIndex: 10,
    pointerEvents: 'none',
  },
  scrollToLatestInner: {
    display: 'flex',
    justifyContent: 'center',
  },
  rowMessageWrap: {
    minWidth: 0,
  },
  columnGap2: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
  },
  userRowEnd: {
    display: 'flex',
    justifyContent: 'flex-end',
    width: '100%',
    minWidth: 0,
  },
  userCopySlot: {
    flexShrink: 0,
    paddingInlineEnd: space[1],
    paddingTop: space[1.5],
  },
  userBubbleStack: {
    display: 'flex',
    minWidth: 0,
    maxWidth: '100%',
    flexDirection: 'column',
    alignItems: 'flex-end',
    gap: space[1],
  },
  userActionsRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 4,
    paddingTop: 4,
  },
  userActionDesktop: {
    opacity: {
      default: 0,
      ':focus-visible': 1,
      [stylex.when.ancestor(':is([data-bot-user-message]):hover')]: 1,
    },
    transitionProperty: 'opacity',
    transitionDuration: themeDuration[150],
  },
  userReactionRow: {
    position: 'relative',
    zIndex: 1,
    alignSelf: 'flex-start',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-start',
    marginTop: -9,
    marginInlineStart: -10,
    pointerEvents: 'none',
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
    fontSize: textScale.subheadlineSize,
    lineHeight: 1,
  },
  iconSm: {
    width: 13,
    height: 13,
    flexShrink: 0,
  },
  iconPrimary: {
    color: themeColors.primary,
  },
  iconMuted: {
    color: themeColors.mutedForeground,
  },
  userMessagePad: {
    paddingTop: space[3],
    paddingBottom: space[3],
  },
  systemStripPad: {
    paddingBlock: 6,
  },
  consecutiveBubbleGap: { paddingTop: space[1], paddingBottom: 0 },
  siblingGap: {
    paddingTop: 6,
    paddingBottom: 0,
  },
  readGroupGap: {
    paddingTop: 4,
    paddingBottom: 0,
  },
  cardGap: {
    paddingTop: space[2],
    paddingBottom: 0,
  },
  firstRow: {
    paddingTop: space[3],
  },
  lastRow: {
    paddingBottom: space[2],
  },
  mobileRoundLastRow: {
    paddingBottom: 20,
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
  desktopReply: { containerType: 'inline-size', containerName: 'bot-reply' },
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
    flexDirection: { default: 'row', [NARROW_REPLY]: 'column' },
    alignItems: 'flex-start',
    justifyContent: 'flex-start',
    width: '100%',
  },
  bubbleInnerStack: {
    display: 'flex',
    minWidth: 0,
    maxWidth: '100%',
    flexDirection: 'column',
    gap: space[2],
  },
  bubble: {
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
  },
  // Outer lists share the bubble's padding. Nested list spacing stays intact.
  bubbleProse: {
    ':is(*) [data-text-selectable] > :is(ul, ol):first-child': { marginTop: 0 },
    ':is(*) [data-text-selectable] > :is(ul, ol):last-child': { marginBottom: 0 },
  },
  desktopBubble: {
    backgroundColor: colors.trayBackground,
    boxShadow: 'none',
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
  inboxRefPill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    maxWidth: 'min(80%, 28rem)',
    paddingBlock: 4,
    paddingInline: 12,
    borderRadius: 16,
    borderWidth: 1.5,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: {
      default: 'transparent',
      ':hover': colors.secondaryBackground,
    },
    color: colors.secondaryLabel,
    fontFamily: 'inherit',
    fontSize: textScale.footnoteSize,
    lineHeight: textScale.footnoteLeading,
    textAlign: 'left',
    cursor: 'pointer',
  },
  inboxRefPillText: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  inboxDecisionHeader: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
  },
  inboxDecisionStatus: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    fontWeight: 500,
    color: colors.label,
    whiteSpace: 'nowrap',
  },
  inboxDecisionDot: {
    width: 8,
    height: 8,
    borderRadius: radius.full,
    flexShrink: 0,
  },
  inboxDecisionDotHandled: {
    backgroundColor: colors.success,
  },
  inboxDecisionDotActive: {
    backgroundColor: colors.warning,
  },
  inboxDecisionChip: {
    appearance: 'none',
    borderWidth: 0,
    backgroundColor: 'transparent',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    padding: 0,
    maxWidth: '100%',
    color: {
      default: colors.secondaryLabel,
      ':hover': colors.label,
    },
    fontFamily: 'inherit',
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    textDecoration: {
      default: 'none',
      ':hover': 'underline',
    },
    cursor: 'pointer',
  },
  inboxDecisionChipText: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  unlinkedInboxWrap: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
    paddingBlock: 6,
    paddingInlineStart: 38,
    paddingInlineEnd: 12,
  },
  unlinkedInboxPill: {
    appearance: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    maxWidth: 'min(100%, 28rem)',
    paddingBlock: 5,
    paddingInline: 10,
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: {
      default: colors.secondaryBackground,
      ':hover': `color-mix(in oklab, ${colors.secondaryBackground}, ${colors.label} 5%)`,
    },
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    cursor: 'pointer',
    textAlign: 'left',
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
    paddingInlineStart: { default: space[2], [NARROW_REPLY]: 0 },
  },
  replyPillRow: {
    display: 'flex',
    alignItems: 'center',
    paddingInline: 2,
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
  workingRow: {
    paddingTop: space[2],
    paddingBottom: space[3],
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
  statusPillButton: {
    appearance: 'none',
    backgroundColor: 'transparent',
    borderWidth: 0,
    fontFamily: 'inherit',
    fontSize: 'inherit',
    cursor: 'pointer',
    textAlign: 'left',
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
  statusWarning: {
    color: colors.warning,
  },
  channelUserRow: {
    flexDirection: 'row',
    justifyContent: 'flex-start',
    alignItems: 'flex-start',
    gap: 10,
  },
  channelUserStack: {
    alignItems: 'flex-start',
  },
  channelUserRowEnd: {
    flexDirection: 'row-reverse',
    justifyContent: 'flex-end',
  },
});

export function BotTriggerWakeBanner({
  header,
  timestampLabel,
}: {
  header: BotTriggerWakeHeader;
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
            {t('bot.triggers.wakeEventCount', '{{count}} event(s)', {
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
              ? t('bot.triggers.policy.badgeDelegate', 'Auto-delegate')
              : t('bot.triggers.policy.badgeNotify', 'Notify only')}
          </span>
          {timestampLabel ? (
            <span {...stylex.props(triggerWakeStyles.timeLabel)}>{timestampLabel}</span>
          ) : null}
        </div>
      </div>
      {header.events.length > 0 ? (
        <div {...stylex.props(triggerWakeStyles.eventsList)}>
          {header.events.map((ev, idx) => {
            const label = ev.label ? `${ev.label} · ${ev.title}` : ev.title;
            const url = ev.url;
            return url ? (
              <button
                key={`${ev.eventKind}:${idx}`}
                type="button"
                onClick={() => {
                  void openExternalUrl(url);
                }}
                {...stylex.props(triggerWakeStyles.eventChip)}
              >
                <span {...stylex.props(triggerWakeStyles.eventChipText)}>{label}</span>
              </button>
            ) : (
              <div
                key={`${ev.eventKind}:${idx}`}
                {...stylex.props(triggerWakeStyles.eventChip, triggerWakeStyles.eventChipStatic)}
              >
                <span {...stylex.props(triggerWakeStyles.eventChipText)}>{label}</span>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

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
      ? t('bot.reply.readGroupCountOne', {
          count,
          defaultValue: '{{count}} read message',
        })
      : t('bot.reply.readGroupCountMany', {
          count,
          defaultValue: '{{count}} read messages',
        });

  return (
    <div {...stylex.props(styles.readGroupRail)}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggleExpanded}
        data-coordinator-read-group-header={groupKey}
        data-coordinator-read-group-count={String(count)}
        {...stylex.props(styles.readGroupButton)}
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

export function collectBubbleLinkedInboxIds(
  entry: Extract<MessageContent, { type: 'bot_message' }>,
  messageId: string,
  inboxCards: Readonly<Record<string, BotInboxCardDoc>>
): string[] {
  const ids = new Set<string>();
  if (entry.inboxItemIds) {
    for (const id of entry.inboxItemIds) {
      if (id.trim()) ids.add(id.trim());
    }
  }
  if (entry.inboxCardId?.trim()) {
    ids.add(entry.inboxCardId.trim());
  }
  const bodyText = entry.body ?? '';
  if (bodyText) {
    for (const match of bodyText.matchAll(/(?:\binbox:|(?:\?|&)inbox=)([A-Za-z0-9_.:-]{2,128})/g)) {
      const matchedId = match[1]?.trim();
      if (matchedId) ids.add(matchedId);
    }
  }
  const normalizedBodyLower = bodyText.toLowerCase();
  for (const card of Object.values(inboxCards)) {
    if (card.sourceTurnId && card.sourceTurnId === messageId) {
      ids.add(card.id);
      continue;
    }
    if (
      normalizedBodyLower &&
      card.subject?.kind === 'pr' &&
      card.subject.url &&
      normalizedBodyLower.includes(card.subject.url.toLowerCase())
    ) {
      ids.add(card.id);
    }
  }
  return Array.from(ids);
}

function BotReplyBubble({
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
  entry: Extract<MessageContent, { type: 'bot_message' }>;
  itemIndex: number;
  isRunStart: boolean;
  isRead?: boolean;
  onToggleRead?: (bubbleKey: string) => void;
  fallbackTimestamp?: string;
  sessionId: SessionId;
  onFilePathClick?: (filePath: string) => void;
  conversationFontSize: ConversationFontSize;
}) {
  const coordinator = useBotConversation();
  const { i18n, t } = useTranslation();
  const { cards: inboxCards } = useBotInboxCards({ enabled: true });
  const isMobile = useIsMobile();
  const [isBubbleHovered, setIsBubbleHovered] = useState(false);
  const timestampLabel = isRunStart
    ? formatConversationTimestamp(entry.createdAt ?? fallbackTimestamp, {
        locale: toIntlLocale(i18n?.resolvedLanguage ?? i18n?.language),
      })
    : null;
  const bubbleRef = useRef<HTMLDivElement>(null);
  const sideActionsRef = useRef<HTMLDivElement>(null);
  const hasCardPayload = Boolean(entry.card);
  const anchorId = useMemo(
    () =>
      formatBotAnchorId({
        kind: 'bot_bubble',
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
      formatBotAnchorId(entry.replyTo!.target) !== coordinator.activeThreadRootId);

  const handleInteractiveEnter = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== 'touch') setIsBubbleHovered(true);
  };
  const handleInteractiveLeave = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch') return;
    const nextTarget = event.relatedTarget;
    if (
      nextTarget instanceof Node &&
      (bubbleRef.current?.contains(nextTarget) || sideActionsRef.current?.contains(nextTarget))
    ) {
      return;
    }
    setIsBubbleHovered(false);
  };

  const avatarScopeKey = coordinator?.activeThreadRootId
    ? `${sessionId}:thread:${coordinator.activeThreadRootId}`
    : `${sessionId}:main`;
  const bubbleKey = formatBotBubbleKey(messageId, entry.id);
  const linkedInboxIds = useMemo(
    () => collectBubbleLinkedInboxIds(entry, messageId, inboxCards),
    [entry, inboxCards, messageId]
  );
  const linkedInboxCards = useMemo(
    () =>
      linkedInboxIds
        .map((id) => ({ id, card: inboxCards[id] }))
        .filter((item) => Boolean(item.card)),
    [inboxCards, linkedInboxIds]
  );
  const hasInboxDecisionHeader = linkedInboxCards.length > 0;
  const allLinkedInboxHandled =
    hasInboxDecisionHeader &&
    linkedInboxCards.every(({ card }) => card && card.status !== 'active');

  return (
    <div
      {...stylex.props(
        styles.column,
        !isMobile && styles.desktopReply,
        !isMobile && [desktopBubbleTheme, styles.bubbleProse]
      )}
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
      <div {...stylex.props(styles.row)}>
        {isRunStart ? (
          <BotBubbleAvatar
            scopeKey={avatarScopeKey}
            bubbleKey={bubbleKey}
            entry={entry}
            createdAt={entry.createdAt}
            avatarUrl={coordinator?.botAvatarUrl}
          />
        ) : (
          <span {...stylex.props(styles.avatarSpacer)} aria-hidden="true" />
        )}
        <div {...stylex.props(styles.contentColumn)}>
          {isRunStart ? (
            <div {...stylex.props(styles.runMeta)}>
              <span {...stylex.props(styles.runName)}>
                {coordinator?.botName ?? DEFAULT_BOT_NAME}
              </span>
              {timestampLabel ? (
                <span {...stylex.props(styles.runTime)}>{timestampLabel}</span>
              ) : null}
            </div>
          ) : null}
          <div {...stylex.props(styles.bubbleRow)}>
            <div
              ref={bubbleRef}
              onPointerEnter={handleInteractiveEnter}
              onPointerLeave={handleInteractiveLeave}
              data-coordinator-bubble-read={isRead ? '' : undefined}
              {...stylex.props(
                conversationSurface.bubble,
                styles.bubble,
                !isMobile && styles.desktopBubble,
                isRead && styles.bubbleRead,
                isMobile && isRunStart && styles.bubbleRunStart,
                hasCardPayload && styles.bubbleWithOptions
              )}
            >
              <BotMessageBody
                content={entry}
                sessionId={sessionId}
                messageId={messageId}
                itemIndex={itemIndex}
                size={conversationFontSize}
                onFilePathClick={onFilePathClick}
                xstyle={styles.bubbleInnerStack}
                leading={
                  <>
                    {hasInboxDecisionHeader ? (
                      <div
                        data-testid="transcript-inbox-decision"
                        {...stylex.props(styles.inboxDecisionHeader)}
                      >
                        <span {...stylex.props(styles.inboxDecisionStatus)}>
                          <span
                            aria-hidden="true"
                            data-testid="transcript-needs-you-dot"
                            data-handled={allLinkedInboxHandled ? 'true' : 'false'}
                            {...stylex.props(
                              styles.inboxDecisionDot,
                              allLinkedInboxHandled
                                ? styles.inboxDecisionDotHandled
                                : styles.inboxDecisionDotActive
                            )}
                          />
                          <span>
                            {allLinkedInboxHandled
                              ? t('inbox.bot.addressed', 'Addressed')
                              : t('inbox.bot.needsYou', 'Needs you')}
                          </span>
                        </span>
                        {linkedInboxCards.map(({ id, card }) => (
                          <button
                            key={id}
                            type="button"
                            onClick={() => coordinator?.openInboxCard?.(id)}
                            {...stylex.props(styles.inboxDecisionChip)}
                          >
                            <Inbox size={12} aria-hidden="true" />
                            <span {...stylex.props(styles.inboxDecisionChipText)}>
                              {card!.title}
                            </span>
                          </button>
                        ))}
                      </div>
                    ) : null}
                    {showInlineQuote && entry.replyTo ? (
                      <BotInlineQuoteChip
                        replyTo={entry.replyTo}
                        onOpenThread={
                          coordinator?.activeThreadRootId === entry.replyTo.threadRootId
                            ? undefined
                            : coordinator?.onOpenThread
                        }
                      />
                    ) : null}
                  </>
                }
              />
            </div>
            <div
              ref={sideActionsRef}
              onPointerEnter={handleInteractiveEnter}
              onPointerLeave={handleInteractiveLeave}
              {...stylex.props(styles.sideActionsSlot)}
            >
              <BotBubbleSideActions
                copyText={entry.body}
                isHovered={isBubbleHovered}
                alwaysRevealActions={isMobile && mobileActionsRevealed}
                isRead={isRead}
                onToggleRead={onToggleRead ? () => onToggleRead(bubbleKey) : undefined}
                onReply={
                  coordinator?.onReplyToBubble
                    ? () =>
                        coordinator.onReplyToBubble!(
                          createBotReplyRef({
                            target: {
                              kind: 'bot_bubble',
                              turnId: messageId,
                              bubbleId: entry.id,
                            },
                            existingThreadRootId:
                              coordinator.activeThreadRootId ?? entry.replyTo?.threadRootId,
                            author: 'bot',
                            text: entry.body,
                          })
                        )
                    : undefined
                }
              />
            </div>
          </div>
          {replyCount > 0 && coordinator?.onOpenThread ? (
            <div {...stylex.props(styles.replyPillRow)}>
              <BotThreadReplyCountPill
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

function BotProactiveCardRow({
  messageId,
  entry,
  sessionId,
}: {
  messageId: string;
  entry: Extract<MessageContent, { type: 'bot_message' }>;
  sessionId: SessionId;
}) {
  const { t } = useTranslation();
  const coordinator = useBotConversation();
  const { cards: inboxCards } = useBotInboxCards({ enabled: true });
  const supersededCards = useContext(CoordinatorSupersededCardsContext);
  const isSuperseded = Boolean(supersededCards?.has(formatBotBubbleKey(messageId, entry.id)));
  const storeCard = entry.inboxCardId ? inboxCards[entry.inboxCardId] : undefined;
  const effectiveEntry = useMemo(() => {
    if (!storeCard) return entry;
    const actionResolutions = { ...(entry.actionResolutions ?? {}) };
    if (storeCard.resolution?.optionId) {
      actionResolutions[storeCard.resolution.optionId] = {
        status: 'executed',
        resolvedAt: storeCard.resolution.resolvedAt,
        ...(storeCard.resolution.note ? { summary: storeCard.resolution.note } : {}),
      };
    } else if (storeCard.status === 'closed') {
      actionResolutions[BOT_CARD_DISMISSED_ACTION_ID] = {
        status: 'dismissed',
        resolvedAt: storeCard.resolution?.resolvedAt ?? storeCard.resolvedAt ?? storeCard.updatedAt,
      };
    } else if (storeCard.status === 'resolved' && storeCard.resolution?.note) {
      actionResolutions[BOT_CUSTOM_FEEDBACK_ACTION_ID] = {
        status: 'executed',
        resolvedAt: storeCard.resolution.resolvedAt,
        summary: storeCard.resolution.note,
      };
    }
    return { ...entry, actionResolutions };
  }, [entry, storeCard]);
  const resolvedCard = useMemo(
    () =>
      resolveBotProactiveCard({
        entry: effectiveEntry,
        tasksById: coordinator?.tasks ?? new Map(),
        supportedCommands: coordinator?.supportedActionCommands,
        translate: (key, fallback, options) =>
          String(t(key as never, { defaultValue: fallback, ...options } as never)),
      }),
    [coordinator?.supportedActionCommands, coordinator?.tasks, effectiveEntry, t]
  );

  if (!resolvedCard) return null;

  return (
    <div {...stylex.props(styles.avatarAlignedSlot)}>
      <BotProactiveCard
        card={resolvedCard}
        attachments={storeCard?.attachments}
        sessionId={sessionId}
        hasBubbleBody={hasBotBubbleBody(entry)}
        superseded={isSuperseded}
        onCustomReply={
          coordinator?.onReplyToBubble
            ? () =>
                coordinator.onReplyToBubble!(
                  createBotReplyRef({
                    target: {
                      kind: 'bot_bubble',
                      turnId: messageId,
                      bubbleId: entry.id,
                    },
                    existingThreadRootId:
                      coordinator.activeThreadRootId ?? entry.replyTo?.threadRootId,
                    author: 'bot',
                    text: entry.body || resolvedCard.title,
                  })
                )
            : undefined
        }
        onDismiss={
          coordinator?.onDismissBubbleCard
            ? () =>
                coordinator.onDismissBubbleCard!({
                  ...(entry.inboxCardId ? { inboxCardId: entry.inboxCardId } : {}),
                  turnId: messageId,
                  bubbleId: entry.id,
                })
            : undefined
        }
        onExecuteAction={
          coordinator?.onExecuteBubbleAction
            ? (action) =>
                coordinator.onExecuteBubbleAction!({
                  ...(entry.inboxCardId ? { inboxCardId: entry.inboxCardId } : {}),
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

function CoordinatorWorkingRow({
  label,
  tone = 'primary',
  conversationFontSize = DEFAULT_CONVERSATION_FONT_SIZE,
  onClick,
}: {
  label: string;
  tone?: AgentActivityTone;
  conversationFontSize?: ConversationFontSize;
  onClick?: () => void;
}) {
  const isWarning = tone === 'warning';
  const inner = (
    <>
      <span {...stylex.props(styles.dots)} aria-hidden="true">
        <span {...stylex.props(styles.dot, isWarning ? styles.dotWarning : styles.dotPrimary)} />
        <span
          {...stylex.props(
            styles.dot,
            isWarning ? styles.dotWarning : styles.dotPrimary,
            styles.dotDelay1
          )}
        />
        <span
          {...stylex.props(
            styles.dot,
            isWarning ? styles.dotWarning : styles.dotPrimary,
            styles.dotDelay2
          )}
        />
      </span>
      <span
        {...withClassName(
          stylex.props(styles.statusLabel, isWarning && styles.statusWarning),
          isWarning ? undefined : 'agent-shimmer'
        )}
      >
        {label}
      </span>
    </>
  );
  return (
    <ConversationColumn
      className={stylex.props(styles.workingRow).className}
      data-coordinator-working-row=""
    >
      <div
        style={conversationTextFontSizeStyle(conversationFontSize)}
        {...stylex.props(styles.workingRail)}
      >
        {onClick ? (
          <button
            type="button"
            role="status"
            aria-live="polite"
            data-coordinator-working-status=""
            onClick={onClick}
            {...stylex.props(styles.statusPill, styles.statusPillButton)}
          >
            {inner}
          </button>
        ) : (
          <div
            role="status"
            aria-live="polite"
            data-coordinator-working-status=""
            {...stylex.props(styles.statusPill)}
          >
            {inner}
          </div>
        )}
      </div>
    </ConversationColumn>
  );
}

export const BotUserMessageRow = memo(function BotUserMessageRow({
  message,
  sessionId,
  user,
  showSenderIdentity = false,
  messageLayout = 'bubbles',
  conversationFontSize = DEFAULT_CONVERSATION_FONT_SIZE,
  onNavigateSession,
}: {
  message: SessionHistoryParsed;
  sessionId: SessionId;
  user?: SessionChatUser;
  showSenderIdentity?: boolean;
  messageLayout?: 'bubbles' | 'rows';
  conversationFontSize?: ConversationFontSize;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
}) {
  const { t, i18n } = useTranslation();
  const isMobile = useIsMobile();
  const coordinator = useBotConversation();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const copyWorkspaceId = workspaceId ?? undefined;
  const resolvedSender = useWorkspaceSenderProfile({
    userId: message.userId,
    workspaceId,
    enabled:
      user === undefined && message.role === 'user' && isHumanOrLegacyMessageAuthor(message.author),
  });
  const resolvedUser = user ?? resolvedSender;
  const coordinatorUserReactions = useContext(BotUserReactionsContext);
  const rpcDeliveredTurns = useAtomValue(rpcDeliveredTurnsAtom);
  const [didCopy, setDidCopy] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    },
    []
  );

  const timestampLabel = formatConversationTimestamp(message.timestamp, {
    locale: toIntlLocale(i18n?.resolvedLanguage ?? i18n?.language),
  });
  const rawText = useMemo(() => getTextContentFromMessageItems(message.items), [message.items]);
  const triggerWakeHeader = useMemo(() => parseBotTriggerWakePrompt(rawText), [rawText]);

  if (isHiddenBotUserTurn(message)) return null;
  if (triggerWakeHeader) {
    return <BotTriggerWakeBanner header={triggerWakeHeader} timestampLabel={timestampLabel} />;
  }

  const rpcDelivered = rpcDeliveredTurns.has(getRpcDeliveredTurnKey(sessionId, message.id));
  const isDelivered =
    message.status === 'seen' ||
    message.status === 'processing' ||
    message.status === 'handled' ||
    rpcDelivered ||
    message.finished === true;
  const userReaction = coordinatorUserReactions?.get(message.id);
  const userReplyTo = message.inputConfig?.replyTo;
  const userAnchorId = formatBotAnchorId({ kind: 'user_turn', turnId: message.id });
  const userReplyCount = coordinator?.activeThreadRootId
    ? 0
    : (coordinator?.replyCountByRootId?.get(userAnchorId) ?? 0);
  const showUserInlineQuote =
    Boolean(userReplyTo) &&
    (!coordinator?.activeThreadRootId ||
      formatBotAnchorId(userReplyTo!.target) !== coordinator.activeThreadRootId);

  const handleCopy = async () => {
    const text = getCopyTextFromMessageItems(message.items, copyWorkspaceId);
    if (!text) return;
    const ok = await writeTextToClipboard(text);
    if (!ok) return;
    setDidCopy(true);
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setDidCopy(false);
    }, 1500);
  };

  const replyCountPill =
    userReplyCount > 0 && coordinator?.onOpenThread ? (
      <BotThreadReplyCountPill
        count={userReplyCount}
        onClick={() =>
          coordinator.onOpenThread!(
            userAnchorId,
            getCopyTextFromMessageItems(message.items, copyWorkspaceId)
          )
        }
      />
    ) : null;
  const copyButton = (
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
              className={stylex.props(messageActionButtonTheme, messageActionInkTheme).className}
              xstyle={!isMobile ? styles.userActionDesktop : undefined}
              onClick={() => void handleCopy()}
              aria-label="Copy message"
            >
              {didCopy ? (
                <Check {...stylex.props(styles.iconSm)} />
              ) : (
                <Copy {...stylex.props(styles.iconSm)} />
              )}
            </Button>
          }
        />
        <Tooltip.Content>{didCopy ? t('common.copied', 'Copied') : 'Copy message'}</Tooltip.Content>
      </Tooltip.Root>
    </Tooltip.Provider>
  );

  const isChannelRow = messageLayout === 'rows';
  const effectiveShowSender = showSenderIdentity || isChannelRow;

  return (
    <div
      {...stylex.props(
        conversationSurface.userRow,
        isMobile && conversationSurface.mobileUserRow,
        isChannelRow && styles.channelUserRow,
        !isMobile && [desktopBubbleTheme, styles.bubbleProse]
      )}
      data-coordinator-anchor-id={userAnchorId}
      data-bot-message-layout={messageLayout}
    >
      <UserMessageAuthorSlot
        author={message.author}
        user={resolvedUser}
        isMobile={isMobile}
        showSenderIdentity={effectiveShowSender}
        onNavigateSession={onNavigateSession}
      />
      <div
        data-bot-user-message=""
        {...stylex.props(
          stylex.defaultMarker(),
          conversationSurface.userStack,
          isMobile && conversationSurface.mobileUserStack,
          isChannelRow && styles.channelUserStack
        )}
      >
        <div {...stylex.props(conversationSurface.metadata)} data-testid="user-message-metadata">
          <UserMessageMetadataAuthor
            author={message.author}
            sessionId={sessionId}
            user={resolvedUser}
            showSenderIdentity={effectiveShowSender}
            isMobile={isMobile}
            onNavigateSession={onNavigateSession}
          />
          {timestampLabel ? (
            <span {...stylex.props(conversationSurface.metadataTimestamp)}>{timestampLabel}</span>
          ) : null}
          <span
            title={
              isDelivered
                ? t('sessions.sendStatus.delivered', 'Delivered')
                : t('sessions.sendStatus.sendingWithoutSize', 'Sending')
            }
          >
            {isDelivered ? (
              <CheckCircle2 {...stylex.props(styles.iconSm, styles.iconPrimary)} strokeWidth={2} />
            ) : (
              <Circle {...stylex.props(styles.iconSm, styles.iconMuted)} strokeWidth={2} />
            )}
          </span>
        </div>

        <div {...stylex.props(styles.userRowEnd, isChannelRow && styles.channelUserRowEnd)}>
          {!isMobile ? <div {...stylex.props(styles.userCopySlot)}>{copyButton}</div> : null}
          <div {...stylex.props(styles.userBubbleStack)}>
            {userReplyTo?.target.kind === 'inbox_card' ? (
              <button
                type="button"
                data-testid="transcript-inbox-reference"
                onClick={() => {
                  if (userReplyTo.target.kind === 'inbox_card') {
                    coordinator?.openInboxCard?.(userReplyTo.target.cardId);
                  }
                }}
                {...stylex.props(styles.inboxRefPill)}
              >
                <Inbox size={14} aria-hidden="true" />
                <span {...stylex.props(styles.inboxRefPillText)}>
                  {userReplyTo.previewText || t('inbox.bot.needsYou', 'Needs you')}
                </span>
              </button>
            ) : showUserInlineQuote && userReplyTo ? (
              <BotInlineQuoteChip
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
                    {...stylex.props(styles.userReactionRow)}
                  >
                    <span
                      role="status"
                      data-coordinator-user-reaction={userReaction.emoji}
                      data-coordinator-user-reaction-source={userReaction.source}
                      title={t('bot.reaction.acknowledgedBy', {
                        name: coordinator.botName ?? DEFAULT_BOT_NAME,
                        defaultValue: '{{name}} acknowledged',
                      })}
                      {...stylex.props(
                        styles.userReactionPill,
                        Boolean(coordinator.botAvatarUrl) && styles.userReactionPillWithAvatar
                      )}
                    >
                      {coordinator.botAvatarUrl ? (
                        <img
                          src={coordinator.botAvatarUrl}
                          alt=""
                          aria-hidden="true"
                          {...stylex.props(styles.userReactionAvatar)}
                        />
                      ) : null}
                      <span aria-hidden="true" {...stylex.props(styles.userReactionEmoji)}>
                        {userReaction.emoji}
                      </span>
                    </span>
                  </div>
                ) : undefined
              }
            />
          </div>
        </div>

        {isMobile || replyCountPill ? (
          <div {...stylex.props(styles.userActionsRow)}>
            {replyCountPill}
            {isMobile ? copyButton : null}
          </div>
        ) : null}
      </div>
    </div>
  );
});

function renderBotSystemNotice({
  notice,
  turnId,
  sessionId,
  itemIndex,
  inTurn = false,
  onOpenTask,
  onNavigateSession,
}: {
  notice: Extract<MessageContent, { type: 'system_notice' }>;
  turnId: string;
  sessionId: SessionId;
  itemIndex: number;
  inTurn?: boolean;
  onOpenTask?: (sessionId: string) => void;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
}): ReactNode {
  if (!inTurn && notice.meta) {
    if (notice.name === 'agent_role_proposal') {
      return (
        <AgentRoleProposalNotice
          meta={notice.meta as AgentRoleProposalMeta}
          sessionId={sessionId}
          entryId={turnId}
          itemIndex={itemIndex}
        />
      );
    }
    if (notice.name === 'schedule_proposal') {
      return (
        <ScheduleProposalNotice
          meta={notice.meta as ScheduleProposalMeta}
          sessionId={sessionId}
          entryId={turnId}
          itemIndex={itemIndex}
        />
      );
    }
    if (notice.name === 'schedule_edit_proposal') {
      return (
        <ScheduleEditProposalNotice
          meta={notice.meta as ScheduleEditProposalMeta}
          sessionId={sessionId}
          entryId={turnId}
          itemIndex={itemIndex}
        />
      );
    }
  }
  if (notice.name === 'bot_trigger_receipt' && notice.meta) {
    return (
      <BotTriggerReceiptRow
        meta={notice.meta as BotTriggerReceiptMeta}
        turnId={turnId}
        onOpenTask={onOpenTask}
        onNavigateSession={onNavigateSession}
      />
    );
  }
  if (notice.name === 'bot_collab_request' && notice.meta) {
    const card = <BotCollabRequestCard meta={notice.meta as BotCollabRequestNoticeMeta} />;
    return inTurn ? <div {...stylex.props(styles.avatarAlignedSlot)}>{card}</div> : card;
  }
  if (notice.name === 'bot_metric_card' && notice.meta) {
    const card = (
      <BotMetricProposalCard meta={notice.meta as BotMetricCardNoticeMeta} sessionId={sessionId} />
    );
    return inTurn ? <div {...stylex.props(styles.avatarAlignedSlot)}>{card}</div> : card;
  }
  if (notice.name === 'bot_budget_proposal' && notice.meta) {
    const card = (
      <BotBudgetProposalCard
        meta={notice.meta as BotBudgetProposalNoticeMeta}
        sessionId={sessionId}
      />
    );
    return inTurn ? <div {...stylex.props(styles.avatarAlignedSlot)}>{card}</div> : card;
  }
  if (notice.name === 'bot_report_blocker' && notice.meta) {
    const card = <BotReportBlockerCard meta={notice.meta as BotReportBlockerNoticeMeta} />;
    return inTurn ? <div {...stylex.props(styles.avatarAlignedSlot)}>{card}</div> : card;
  }
  if (
    (notice.name === 'bot_skill_searched' ||
      notice.name === 'bot_skills_listed' ||
      notice.name === 'bot_skill_activated') &&
    notice.meta
  ) {
    const row = <BotSkillNoticeRow kind={notice.name} meta={notice.meta as BotSkillNoticeMeta} />;
    return inTurn ? <div {...stylex.props(styles.avatarAlignedSlot)}>{row}</div> : row;
  }
  return inTurn ? (
    <SystemNoticeView notice={notice} entryId={turnId} sessionId={sessionId} inTurn />
  ) : (
    <SystemNoticeView
      notice={notice}
      entryId={turnId}
      sessionId={sessionId}
      onNavigateSession={onNavigateSession}
    />
  );
}

export function BotSystemMessageRow({
  message,
  sessionId,
  onNavigateSession,
}: {
  message: SessionHistoryParsed;
  sessionId: SessionId;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
}) {
  const coordinator = useBotConversation();
  const systemItems = message.items.flatMap((item, itemIndex) =>
    !isHiddenBotSystemItem(item) &&
    shouldRenderSystemRowItem(item) &&
    hasVisibleOperationContent(item)
      ? [{ item, itemIndex }]
      : []
  );
  if (systemItems.length === 0) return null;

  return (
    <div {...stylex.props(styles.columnGap2)}>
      {systemItems.map(({ item, itemIndex }) =>
        item.type === 'system_notice' ? (
          <Fragment key={`${item.name}-${itemIndex}`}>
            {renderBotSystemNotice({
              notice: item,
              turnId: message.id,
              sessionId,
              itemIndex,
              onOpenTask: coordinator?.openTask,
              onNavigateSession,
            })}
          </Fragment>
        ) : null
      )}
    </div>
  );
}

const BotVirtualRowShell = forwardRef<HTMLDivElement, ConversationRowComponentProps>(
  function BotVirtualRowShell({ style, children }, ref) {
    return (
      <div ref={ref} style={style}>
        {children}
      </div>
    );
  }
);

const botEngineRowOf = (row: BotVirtualRow): EngineRow => {
  const base = {
    key: row.key,
    turnIndex: row.messageIndex,
    itemIndex: null,
    itemIdentity: null,
    firstItemIndex: null,
    placeholder: false,
    fixed: null,
  };
  switch (row.type) {
    case 'placeholder':
      return {
        ...base,
        turnId: row.item.row.id,
        placeholder: true,
        estimate: estimatePlaceholderHeight(row.item.row) + 20,
      };
    case 'local-user':
      return {
        ...base,
        turnId: row.key,
        estimate: 88,
      };
    case 'message':
      return {
        ...base,
        turnId: row.item.message.id,
        estimate: row.item.message.role === 'user' ? 88 : 56,
      };
    case 'assistant': {
      const turnId = row.item.message.id;
      const { content } = row;
      switch (content.kind) {
        case 'bot_bubble':
          return {
            ...base,
            turnId,
            itemIndex: content.itemIndex,
            itemIdentity: content.entry.id,
            firstItemIndex: content.itemIndex,
            estimate: 72,
          };
        case 'bot_read_group_header':
          return {
            ...base,
            turnId,
            estimate: 36,
          };
        case 'bot_card':
          return {
            ...base,
            turnId,
            itemIndex: content.itemIndex,
            itemIdentity: content.entry.id,
            firstItemIndex: content.itemIndex,
            estimate: 120,
          };
        case 'bot_question':
          return {
            ...base,
            turnId,
            itemIndex: content.itemIndex,
            itemIdentity: content.entry.id,
            firstItemIndex: content.itemIndex,
            estimate: 160,
          };
        case 'bot_notice':
          return {
            ...base,
            turnId,
            itemIndex: content.itemIndex,
            firstItemIndex: content.itemIndex,
            estimate:
              content.notice.name === 'bot_collab_request' ||
              content.notice.name === 'bot_metric_card' ||
              content.notice.name === 'bot_budget_proposal'
                ? 148
                : content.notice.name === 'bot_report_blocker'
                  ? 84
                  : 36,
          };
      }
    }
  }
};

const UNLINKED_INBOX_ENGINE_ROW: EngineRow = {
  key: '__bot_unlinked_inbox__',
  turnId: null,
  turnIndex: -1,
  itemIndex: null,
  itemIdentity: null,
  firstItemIndex: null,
  placeholder: false,
  fixed: 'trailing',
  estimate: 40,
};

const WORKING_ENGINE_ROW: EngineRow = {
  key: '__bot_working__',
  turnId: null,
  turnIndex: -1,
  itemIndex: null,
  itemIdentity: null,
  firstItemIndex: null,
  placeholder: false,
  fixed: 'agent-activity',
  estimate: 36,
};

const TRAILING_ENGINE_ROW: EngineRow = {
  key: '__bot_trailing__',
  turnId: null,
  turnIndex: -1,
  itemIndex: null,
  itemIdentity: null,
  firstItemIndex: null,
  placeholder: false,
  fixed: 'trailing',
  estimate: 0,
};

export interface BotMessageStreamHandle {
  scrollToBottom: () => void;
  scrollToMessage: (messageId: string) => void;
  scrollToBlock: (blockId: string) => void;
  scrollBy: (deltaX: number, deltaY: number) => void;
  anchorMessage: (messageId: string) => void;
  isAtBottom: () => boolean;
}

interface BotMessageStreamProps {
  sessionId: SessionId;
  /** Optional scroller key (e.g. thread sub-stream ID) distinct from the Bot's sessionId. */
  streamKey?: SessionId;
  items: readonly ChatStreamItem[];
  initialWindowReady?: boolean;
  isVisible?: boolean;
  unreadEntry?: UnreadEntryAnchor | null;
  localUserMessages?: readonly { id: string; content: ReactNode }[];
  trailingContent?: ReactNode;
  emptyState?: ReactNode;
  showSenderIdentity?: boolean;
  messageLayout?: 'bubbles' | 'rows';
  agentActivityLabel?: string | null;
  agentActivityTone?: AgentActivityTone;
  conversationFontSize?: ConversationFontSize;
  className?: string;
  xstyle?: stylex.StyleXStyles;
  showScrollToLatest?: boolean;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
  onFilePathClick?: (filePath: string) => void;
  onVisibleTurnRangeChange?: (range: VisibleTurnRange) => void;
}

/**
 * Dedicated IM-style conversation stream for Bot sessions and Bot threads.
 * Owns bubbles, cards, emoji reactions, read-group folding, trigger wake
 * banners, dispatched task lists, and live working indicators independently
 * from the coding-session `SessionChatStreamView`.
 */
export const BotMessageStream = forwardRef<BotMessageStreamHandle, BotMessageStreamProps>(
  function BotMessageStream(
    {
      sessionId,
      streamKey,
      items,
      initialWindowReady = true,
      isVisible = true,
      unreadEntry = null,
      localUserMessages,
      trailingContent,
      emptyState,
      showSenderIdentity = false,
      messageLayout = 'bubbles',
      agentActivityLabel = null,
      agentActivityTone = 'primary',
      conversationFontSize = DEFAULT_CONVERSATION_FONT_SIZE,
      className,
      xstyle,
      showScrollToLatest = true,
      onNavigateSession,
      onFilePathClick,
      onVisibleTurnRangeChange,
    },
    ref
  ) {
    const { t } = useTranslation();
    const { resolvedTheme } = useTheme();
    const isMobile = useIsMobile();
    const coordinator = useBotConversation();
    const { cards: inboxCards } = useBotInboxCards({ enabled: Boolean(coordinator?.botId) });
    const search = useSessionSearch();
    const activeSearchBlockId = search?.activeBlockId ?? null;
    const scrollerSessionId = streamKey ?? sessionId;

    const listRef = useRef<ConversationListHandle>(null);
    const scrollRootRef = useRef<HTMLDivElement>(null);
    const scrollElementRef = useRef<HTMLDivElement | null>(null);
    const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);
    const [isSticky, setIsSticky] = useState(true);
    const isStickyRef = useRef(true);
    const [isScrolledFromTop, setIsScrolledFromTop] = useState(false);
    const [hasContentBelow, setHasContentBelow] = useState(false);
    const isAtBottomRef = useRef(true);

    const effectiveTrailingContent = trailingContent;

    const supersededCoordinatorCardKeys = useMemo(
      () =>
        buildSupersededBotCardKeys({
          items,
          tasksById: coordinator?.tasks,
          hasPendingLocalUserMessage: (localUserMessages?.length ?? 0) > 0,
        }),
      [coordinator?.tasks, items, localUserMessages?.length]
    );
    const coordinatorUserReactions = useMemo(() => buildBotUserReactionsByTurnId(items), [items]);

    const avatarScopeKey = coordinator?.activeThreadRootId
      ? `${sessionId}:thread:${coordinator.activeThreadRootId}`
      : `${sessionId}:main`;
    useEffect(() => {
      if (isBotAvatarStreamSeeded(avatarScopeKey)) {
        return;
      }
      seedBotAvatarStreamSnapshot(
        avatarScopeKey,
        items.flatMap((entry) => (entry.type === 'message' ? [entry.message] : [])),
        initialWindowReady
      );
    }, [avatarScopeKey, initialWindowReady, items]);

    const [expandedReadKeys, setExpandedReadKeys] = useState<ReadonlySet<string>>(() => new Set());
    const [expandedScopeId, setExpandedScopeId] = useState(scrollerSessionId);
    if (expandedScopeId !== scrollerSessionId) {
      setExpandedScopeId(scrollerSessionId);
      if (expandedReadKeys.size > 0) setExpandedReadKeys(new Set());
    }

    const handleReadGroupToggle = useCallback(
      (bubbleKeys: readonly string[], nextExpanded: boolean) => {
        setExpandedReadKeys((prev) => toggleBotReadGroupExpanded(prev, bubbleKeys, nextExpanded));
      },
      []
    );
    const coordinatorToggleRead = coordinator?.onToggleBubbleRead;
    const handleBubbleToggleRead = useCallback(
      (bubbleKey: string) => {
        setExpandedReadKeys((prev) => {
          if (!prev.has(bubbleKey)) return prev;
          const next = new Set(prev);
          next.delete(bubbleKey);
          return next;
        });
        coordinatorToggleRead?.(bubbleKey);
      },
      [coordinatorToggleRead]
    );

    const virtualRows = useMemo(() => {
      const rows = buildBotVirtualRows({
        items,
        activeSearchBlockId,
        readCoordinatorBubbleKeys: coordinator?.readBubbleKeys,
        expandedReadCoordinatorBubbleKeys: expandedReadKeys,
      });
      if (!localUserMessages?.length) return rows;
      const local = new Map(localUserMessages.map((m) => [m.id, m]));
      const merged = rows.map((row): BotVirtualRow => {
        const localMsg = local.get(row.key);
        local.delete(row.key);
        return localMsg && row.type === 'placeholder'
          ? {
              type: 'local-user',
              key: row.key,
              messageIndex: row.messageIndex,
              content: localMsg.content,
            }
          : row;
      });
      if (local.size === 0) return merged;
      let nextIndex = items.length;
      for (const localMsg of local.values()) {
        merged.push({
          type: 'local-user',
          key: localMsg.id,
          messageIndex: nextIndex++,
          content: localMsg.content,
        });
      }
      return merged;
    }, [
      activeSearchBlockId,
      coordinator?.readBubbleKeys,
      expandedReadKeys,
      items,
      localUserMessages,
    ]);

    const defaultWorkingLabel = t('bot.coordinator.defaultStatus', 'Looking into it…');
    const fallbackBackgroundWorkingLabel = t(
      'bot.coordinator.workingInBackground',
      'Working in the background'
    );
    const activeWorkingChildren = useMemo(() => {
      if (coordinator?.activeThreadRootId || !coordinator?.tasks) return [];
      const active: Array<{ readonly id: string; readonly title: string }> = [];
      for (const task of coordinator.tasks.values()) {
        if (!task.isWorking || task.isIgnored) continue;
        const targetSessionId = task.session?.id ?? task.contextSessionId ?? null;
        if (!targetSessionId) continue;
        const title = (task.workItemTitle ?? task.session?.title ?? '').trim();
        active.push({ id: targetSessionId, title });
      }
      return active;
    }, [coordinator?.activeThreadRootId, coordinator?.tasks]);
    const unlinkedActiveInboxCards = useMemo(() => {
      const botId = coordinator?.botId;
      if (!botId || coordinator?.activeThreadRootId) return [];
      const alreadyLinked = new Set<string>();
      for (const item of items) {
        if (item.type !== 'message' || item.message.role !== 'assistant') continue;
        for (const entry of item.message.items) {
          if (entry.type !== 'bot_message') continue;
          for (const id of collectBubbleLinkedInboxIds(entry, item.message.id, inboxCards)) {
            alreadyLinked.add(id);
          }
        }
      }
      return Object.values(inboxCards)
        .filter(
          (card) => card.botId === botId && card.status === 'active' && !alreadyLinked.has(card.id)
        )
        .sort((a, b) => (a.engagedAt ?? a.createdAt) - (b.engagedAt ?? b.createdAt));
    }, [coordinator?.activeThreadRootId, coordinator?.botId, inboxCards, items]);
    const activeChildCount = activeWorkingChildren.length;
    const backgroundWorkingLabel = useMemo(() => {
      const firstTitle = activeWorkingChildren[0]?.title;
      if (!firstTitle) return fallbackBackgroundWorkingLabel;
      if (activeWorkingChildren.length === 1) return firstTitle;
      return `${firstTitle} · +${activeWorkingChildren.length - 1}`;
    }, [activeWorkingChildren, fallbackBackgroundWorkingLabel]);
    const onClickBackgroundWorkingChild =
      activeWorkingChildren.length > 0 && coordinator?.openTask
        ? () => coordinator.openTask(activeWorkingChildren[0]!.id)
        : undefined;
    const activeCoordinatorStatus = useMemo(
      () =>
        resolveActiveBotStatus({
          items,
          localUserMessagesCount: localUserMessages?.length ?? 0,
          agentActivityLabel,
          agentActivityTone,
          defaultWorkingLabel,
          activeChildCount,
          backgroundWorkingLabel,
        }),
      [
        activeChildCount,
        agentActivityLabel,
        agentActivityTone,
        backgroundWorkingLabel,
        defaultWorkingLabel,
        items,
        localUserMessages?.length,
      ]
    );

    // Returning to an unread Bot IM conversation (e.g. from a notification or Needs-You toast)
    // lands directly at the latest messages at the bottom in `follow` mode, superseding any
    // stale scrolled-up position without jumping back to earlier bubbles at the top.
    const entryAnchor = useMemo<EntryAnchorRequest | null>(() => {
      if (!unreadEntry?.active || unreadEntry.token <= 0) return null;
      return {
        token: unreadEntry.token,
        rowKey: null,
        synced: unreadEntry.synced,
        mode: 'follow',
      };
    }, [unreadEntry]);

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
      const active = galleryEntries.find((e) => e.key === activeImageKey);
      if (!active) return EMPTY_GALLERY_ENTRIES;
      return galleryEntries.filter((e) => e.galleryGroupId === active.galleryGroupId);
    }, [activeImageKey, galleryEntries]);

    useEffect(() => {
      if (
        activeImageKey &&
        findSessionImageGalleryEntryIndex(activeGalleryEntries, activeImageKey) === -1
      ) {
        setActiveImageKey(null);
      }
    }, [activeGalleryEntries, activeImageKey]);

    const imagePreviewContextValue = useMemo(
      () => ({
        openImagePreview: (imageKey: string) => setActiveImageKey(imageKey),
      }),
      []
    );

    const scrollToBottom = useCallback(() => {
      listRef.current?.scrollToBottom();
    }, []);

    const scrollToMessage = useCallback(
      (messageId: string) => {
        const idx = virtualRows.findIndex(
          (row) =>
            (row.type === 'message' && row.item.message.id === messageId) ||
            (row.type === 'assistant' && row.item.message.id === messageId)
        );
        if (idx >= 0) {
          listRef.current?.scrollRowToTop(idx, {
            smooth: true,
            offset: listRef.current?.contentOffset ?? 0,
          });
        }
      },
      [virtualRows]
    );

    const scrollToBlock = useCallback(
      (blockId: string) => {
        const idx = virtualRows.findIndex(
          (row) =>
            row.type === 'assistant' &&
            row.content.kind === 'bot_bubble' &&
            getBotMessageSearchBlockId(row.item.message.id, row.content.itemIndex) === blockId
        );
        if (idx >= 0) {
          listRef.current?.scrollRowToTop(idx, {
            smooth: true,
            offset: listRef.current?.contentOffset ?? 0,
          });
        }
      },
      [virtualRows]
    );

    const scrollBy = useCallback((deltaX: number, deltaY: number) => {
      const el = scrollElementRef.current;
      if (!el) return;
      el.scrollBy({ left: deltaX, top: deltaY });
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        scrollToBottom,
        scrollToMessage,
        scrollToBlock,
        scrollBy,
        anchorMessage: scrollToBottom,
        isAtBottom: () => isAtBottomRef.current,
      }),
      [scrollBy, scrollToBlock, scrollToBottom, scrollToMessage]
    );

    const syncBottomState = useCallback((stickyOverride?: boolean) => {
      const sticky = stickyOverride ?? isStickyRef.current;
      isStickyRef.current = sticky;
      if (sticky) {
        isAtBottomRef.current = true;
        setHasContentBelow(false);
        return;
      }
      const el = scrollElementRef.current;
      let distance: number | null = null;
      if (el && el.clientHeight > 0) {
        distance = Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop);
      } else {
        const handle = listRef.current;
        if (handle && handle.viewportSize > 0) {
          distance = Math.max(0, handle.scrollSize - handle.viewportSize - handle.scrollOffset);
        }
      }
      if (distance === null) return;
      const atBottom = distance <= SCROLL_EDGE_THRESHOLD_PX;
      isAtBottomRef.current = atBottom;
      setHasContentBelow(!atBottom);
    }, []);

    const handleAtBottomChange = useCallback(
      (atBottom: boolean) => {
        isStickyRef.current = atBottom;
        setIsSticky(atBottom);
        syncBottomState(atBottom);
      },
      [syncBottomState]
    );

    const handleScroll = useCallback(
      (offset: number) => {
        setIsScrolledFromTop(offset > SCROLL_EDGE_THRESHOLD_PX);
        if (!isStickyRef.current) {
          syncBottomState(false);
        }
        const handle = listRef.current;
        if (handle && onVisibleTurnRangeChange && virtualRows.length > 0) {
          const contentStart = Math.max(0, offset - handle.contentOffset);
          const firstIdx = Math.max(0, handle.findItemIndex(contentStart));
          const lastIdx = Math.min(
            virtualRows.length - 1,
            handle.findItemIndex(contentStart + handle.viewportSize)
          );
          const firstRow = virtualRows[firstIdx];
          const lastRow = virtualRows[lastIdx];
          if (firstRow && lastRow) {
            onVisibleTurnRangeChange({
              from: firstRow.messageIndex,
              to: lastRow.messageIndex + 1,
            });
          }
        }
      },
      [onVisibleTurnRangeChange, syncBottomState, virtualRows]
    );

    const handleStateChange = useCallback(
      (state: ConversationScrollerState) => {
        scrollElementRef.current = state.scrollElement;
        setScrollElement(state.scrollElement);
        isStickyRef.current = state.isSticky;
        setIsSticky(state.isSticky);
        syncBottomState(state.isSticky);
      },
      [syncBottomState]
    );

    const hasOnlyEmptyItem = items.length === 1 && items[0]?.type === 'empty';
    const isEmptyStream = (!items.length || hasOnlyEmptyItem) && !localUserMessages?.length;

    useLayoutEffect(() => {
      if (isEmptyStream) {
        scrollElementRef.current = null;
        setScrollElement(null);
        isStickyRef.current = true;
        setIsSticky(true);
        isAtBottomRef.current = true;
        setHasContentBelow(false);
        setIsScrolledFromTop(false);
        return;
      }
      if (!isSticky && isVisible) {
        syncBottomState(false);
      }
    }, [
      activeCoordinatorStatus,
      conversationFontSize,
      effectiveTrailingContent,
      isEmptyStream,
      isSticky,
      isVisible,
      scrollerSessionId,
      syncBottomState,
      virtualRows,
    ]);

    useEffect(() => {
      if (isEmptyStream || isSticky || !isVisible || !scrollElement) return;
      if (typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(() => {
        syncBottomState(false);
      });
      observer.observe(scrollElement);
      for (const child of scrollElement.children) {
        observer.observe(child);
      }
      return () => {
        observer.disconnect();
      };
    }, [isEmptyStream, isSticky, isVisible, scrollElement, syncBottomState]);

    if (isEmptyStream) {
      return (
        <SessionImagePreviewContext.Provider value={imagePreviewContextValue}>
          <ContainerQueryProvider
            ref={scrollRootRef}
            {...withClassName(stylex.props(styles.streamRoot, xstyle), className)}
          >
            <div
              {...stylex.props(styles.emptyStreamScroll)}
              data-window-session-stream-ready={initialWindowReady ? sessionId : undefined}
            >
              {emptyState ?? null}
              {unlinkedActiveInboxCards.length > 0 ? (
                <ConversationColumn>
                  <div
                    data-testid="transcript-inbox-decision"
                    {...stylex.props(styles.unlinkedInboxWrap)}
                  >
                    <span {...stylex.props(styles.inboxDecisionStatus)}>
                      <span
                        aria-hidden="true"
                        data-testid="transcript-needs-you-dot"
                        data-handled="false"
                        {...stylex.props(styles.inboxDecisionDot, styles.inboxDecisionDotActive)}
                      />
                      <span>{t('inbox.bot.needsYou', 'Needs you')}</span>
                    </span>
                    {unlinkedActiveInboxCards.map((card) => (
                      <button
                        key={card.id}
                        type="button"
                        onClick={() => coordinator?.openInboxCard?.(card.id)}
                        {...stylex.props(styles.unlinkedInboxPill)}
                      >
                        <Inbox size={12} aria-hidden="true" />
                        <span {...stylex.props(styles.inboxDecisionChipText)}>{card.title}</span>
                      </button>
                    ))}
                  </div>
                </ConversationColumn>
              ) : null}
              {activeCoordinatorStatus ? (
                <CoordinatorWorkingRow
                  label={activeCoordinatorStatus.label}
                  tone={activeCoordinatorStatus.tone}
                  conversationFontSize={conversationFontSize}
                  onClick={
                    activeCoordinatorStatus.label === backgroundWorkingLabel
                      ? onClickBackgroundWorkingChild
                      : undefined
                  }
                />
              ) : null}
              {effectiveTrailingContent ? (
                <ConversationColumn>{effectiveTrailingContent}</ConversationColumn>
              ) : null}
            </div>
          </ContainerQueryProvider>
        </SessionImagePreviewContext.Provider>
      );
    }

    const engineRowMeta: EngineRow[] = virtualRows.map(botEngineRowOf);
    const unlinkedInboxRowIndex = unlinkedActiveInboxCards.length > 0 ? engineRowMeta.length : -1;
    if (unlinkedActiveInboxCards.length > 0) {
      engineRowMeta.push(UNLINKED_INBOX_ENGINE_ROW);
    }
    const workingRowIndex = activeCoordinatorStatus ? engineRowMeta.length : -1;
    if (activeCoordinatorStatus) {
      engineRowMeta.push(WORKING_ENGINE_ROW);
    }
    const trailingRowIndex = effectiveTrailingContent ? engineRowMeta.length : -1;
    if (effectiveTrailingContent) {
      engineRowMeta.push(TRAILING_ENGINE_ROW);
    }

    const renderRow = (rowIndex: number): ReactElement | null => {
      if (rowIndex < virtualRows.length) {
        const row = virtualRows[rowIndex];
        if (!row) return null;
        if (row.type === 'placeholder') {
          return <TurnPlaceholderRow key={row.key} row={row.item.row} />;
        }
        if (row.type === 'local-user') {
          return (
            <ConversationColumn
              key={row.key}
              className={stylex.props(styles.userMessagePad).className}
            >
              {row.content}
            </ConversationColumn>
          );
        }
        if (row.type === 'message') {
          const msg = row.item.message;
          const isUser = msg.role === 'user';
          return (
            <div key={row.key} {...stylex.props(styles.rowMessageWrap)}>
              <ConversationColumn
                className={
                  stylex.props(
                    conversationSurface.message,
                    isUser ? styles.userMessagePad : styles.systemStripPad
                  ).className
                }
              >
                {isUser ? (
                  <BotUserMessageRow
                    message={msg}
                    sessionId={sessionId}
                    showSenderIdentity={showSenderIdentity}
                    messageLayout={messageLayout}
                    conversationFontSize={conversationFontSize}
                    onNavigateSession={onNavigateSession}
                  />
                ) : (
                  <BotSystemMessageRow
                    message={msg}
                    sessionId={sessionId}
                    onNavigateSession={onNavigateSession}
                  />
                )}
              </ConversationColumn>
            </div>
          );
        }

        const { content } = row;
        const gapStyle =
          content.kind === 'bot_read_group_header'
            ? styles.readGroupGap
            : content.kind === 'bot_card'
              ? styles.cardGap
              : row.isFirstRowForMessage
                ? styles.firstRow
                : !isMobile && content.kind === 'bot_bubble' && !content.isRunStart
                  ? styles.consecutiveBubbleGap
                  : styles.siblingGap;
        const endStyle =
          isMobile && row.endsRound
            ? styles.mobileRoundLastRow
            : row.isLastRowForMessage
              ? styles.lastRow
              : undefined;

        return (
          <ConversationColumn key={row.key} className={stylex.props(gapStyle, endStyle).className}>
            {content.kind === 'bot_bubble' ? (
              <BotReplyBubble
                messageId={row.item.message.id}
                entry={content.entry}
                itemIndex={content.itemIndex}
                isRunStart={content.isRunStart}
                isRead={content.isRead === true}
                onToggleRead={handleBubbleToggleRead}
                fallbackTimestamp={row.item.message.timestamp}
                sessionId={sessionId}
                onFilePathClick={onFilePathClick}
                conversationFontSize={conversationFontSize}
              />
            ) : content.kind === 'bot_read_group_header' ? (
              <CoordinatorReadGroupRow
                groupKey={content.groupKey}
                count={content.count}
                expanded={content.expanded}
                onToggleExpanded={() =>
                  handleReadGroupToggle(content.bubbleKeys, !content.expanded)
                }
              />
            ) : content.kind === 'bot_card' ? (
              <BotProactiveCardRow
                messageId={row.item.message.id}
                entry={content.entry}
                sessionId={sessionId}
              />
            ) : content.kind === 'bot_question' ? (
              <BotQuestionCard
                question={{
                  v: 1,
                  id: content.entry.id,
                  sessionId,
                  status: content.settled?.status ?? 'open',
                  questions: content.entry.questions,
                  ...(content.entry.attachments?.length
                    ? { attachments: content.entry.attachments }
                    : {}),
                  createdAt:
                    content.entry.createdAt ?? (Date.parse(row.item.message.timestamp) || 0),
                  updatedAt:
                    content.settled?.settledAt ??
                    content.entry.createdAt ??
                    (Date.parse(row.item.message.timestamp) || 0),
                  ...(content.settled?.answers ? { answers: content.settled.answers } : {}),
                  ...(content.settled?.note ? { note: content.settled.note } : {}),
                  ...(content.settled ? { settledAt: content.settled.settledAt } : {}),
                }}
                sessionId={sessionId}
              />
            ) : (
              renderBotSystemNotice({
                notice: content.notice,
                turnId: row.item.message.id,
                sessionId,
                itemIndex: content.itemIndex,
                inTurn: true,
                onOpenTask: coordinator?.openTask,
                onNavigateSession,
              })
            )}
          </ConversationColumn>
        );
      }

      if (rowIndex === unlinkedInboxRowIndex && unlinkedActiveInboxCards.length > 0) {
        return (
          <ConversationColumn key={UNLINKED_INBOX_ENGINE_ROW.key}>
            <div
              data-testid="transcript-inbox-decision"
              {...stylex.props(styles.unlinkedInboxWrap)}
            >
              <span {...stylex.props(styles.inboxDecisionStatus)}>
                <span
                  aria-hidden="true"
                  data-testid="transcript-needs-you-dot"
                  data-handled="false"
                  {...stylex.props(styles.inboxDecisionDot, styles.inboxDecisionDotActive)}
                />
                <span>{t('inbox.bot.needsYou', 'Needs you')}</span>
              </span>
              {unlinkedActiveInboxCards.map((card) => (
                <button
                  key={card.id}
                  type="button"
                  onClick={() => coordinator?.openInboxCard?.(card.id)}
                  {...stylex.props(styles.unlinkedInboxPill)}
                >
                  <Inbox size={12} aria-hidden="true" />
                  <span {...stylex.props(styles.inboxDecisionChipText)}>{card.title}</span>
                </button>
              ))}
            </div>
          </ConversationColumn>
        );
      }

      if (rowIndex === workingRowIndex && activeCoordinatorStatus) {
        return (
          <CoordinatorWorkingRow
            key={WORKING_ENGINE_ROW.key}
            label={activeCoordinatorStatus.label}
            tone={activeCoordinatorStatus.tone}
            conversationFontSize={conversationFontSize}
            onClick={
              activeCoordinatorStatus.label === backgroundWorkingLabel
                ? onClickBackgroundWorkingChild
                : undefined
            }
          />
        );
      }

      if (rowIndex === trailingRowIndex && effectiveTrailingContent) {
        return (
          <ConversationColumn key={TRAILING_ENGINE_ROW.key}>
            {effectiveTrailingContent}
          </ConversationColumn>
        );
      }

      return null;
    };

    const isWorking = Boolean(
      activeCoordinatorStatus && activeCoordinatorStatus.tone !== 'warning'
    );

    return (
      <CoordinatorSupersededCardsContext.Provider value={supersededCoordinatorCardKeys}>
        <BotUserReactionsContext.Provider value={coordinatorUserReactions}>
          <SessionImagePreviewContext.Provider value={imagePreviewContextValue}>
            <ContainerQueryProvider
              ref={scrollRootRef}
              {...withClassName(stylex.props(styles.streamRoot, xstyle), className)}
            >
              <EngineConversationScroller
                key={scrollerSessionId}
                sessionId={scrollerSessionId}
                renderRow={renderRow}
                rowMeta={engineRowMeta}
                item={BotVirtualRowShell}
                initialWindowReady={initialWindowReady}
                hidden={!isVisible}
                entryAnchor={entryAnchor}
                onAtBottomChange={handleAtBottomChange}
                onScroll={handleScroll}
                onStateChange={handleStateChange}
                layoutKey={String(conversationFontSize)}
                viewportClassName={cn(
                  'chat-scrollbar',
                  stylex.props(styles.conversationViewport).className
                )}
                viewportStyle={CONVERSATION_VIEWPORT_STYLE}
                bufferSize={CONVERSATION_OVERSCAN}
                handleRef={listRef}
              />
              {!isMobile && isScrolledFromTop ? <div {...stylex.props(styles.topFade)} /> : null}
              {!isMobile && hasContentBelow ? <div {...stylex.props(styles.bottomFade)} /> : null}
              {showScrollToLatest && hasContentBelow ? (
                <div {...stylex.props(styles.scrollToLatestWrap)}>
                  <ConversationColumn
                    className={stylex.props(styles.scrollToLatestInner).className}
                  >
                    <ScrollToLatestButton
                      visible
                      size="small"
                      isDark={resolvedTheme === 'dark'}
                      working={isWorking}
                      ariaLabel={
                        isWorking
                          ? t(
                              'sessions.scrollToLatestWorking',
                              'Scroll to latest message (working)'
                            )
                          : t('sessions.scrollToLatest')
                      }
                      onClick={scrollToBottom}
                    />
                  </ConversationColumn>
                </div>
              ) : null}
              <ImagePreviewDialog
                open={
                  findSessionImageGalleryEntryIndex(activeGalleryEntries, activeImageKey) !== -1
                }
                onOpenChange={(open) => {
                  if (!open) setActiveImageKey(null);
                }}
                activeImageKey={activeImageKey}
                onActiveImageKeyChange={setActiveImageKey}
                entries={activeGalleryEntries}
                portalAnchorRef={scrollRootRef}
              />
            </ContainerQueryProvider>
          </SessionImagePreviewContext.Provider>
        </BotUserReactionsContext.Provider>
      </CoordinatorSupersededCardsContext.Provider>
    );
  }
);
