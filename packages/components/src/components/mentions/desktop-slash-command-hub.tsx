import * as React from 'react';
import { createPortal } from 'react-dom';
import * as stylex from '@stylexjs/stylex';
import {
  Bot,
  Box,
  Brain,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Cloud,
  Folder,
  Gauge,
  GitBranch,
  Lightbulb,
  Monitor,
  Paperclip,
  Plug,
  RefreshCw,
  ScrollText,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  User,
  Zap,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { AcpCommandSummary, LodyMachinePresenceResources } from '@lody/shared';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { popup } from '@lody/ui/popup/popup.tokens.stylex';
import { corner, radius, space } from '@lody/ui/tokens/scales.stylex';
import { AgentIcon } from '@/components/icons/agent-icon';
import {
  AgentQuotaHoverCard,
  AgentWeeklyQuotaChip,
} from '@/components/sessions/agent-quota-indicator';
import type { MentionCategorySources } from '@/components/mentions/mention-registry';
import { matchedRuns } from '@/components/mentions/mention-two-level-menu';
import {
  detectSlashHubTrigger,
  getScopeSlashToken,
  replaceSlashTriggerSpan,
  shouldAutoDismissZeroMatches,
  shouldDefaultHighlightSlashMatch,
  stripSlashTriggerSpan,
  type SlashHubScope,
  type SlashTriggerMatch,
} from '@/lib/slash-hub-trigger';
import {
  isWhatsNewUnread,
  markWhatsNewSeen,
  WHATS_NEW_DWELL_MS,
} from '@/lib/slash-hub-whats-new';
import { isImeComposingKeyboardEvent } from '@/lib/ime';
import { toast } from '@/lib/toast';
import {
  getComposerSelection,
  getComposerText,
  setComposerSelection,
  type ComposerInputElement,
} from '@/ui/mention/composer-input';
import {
  resolveSlashHubView,
  type SlashHubItemIcon,
  type SlashHubMenuItem,
} from './slash-hub-items';
import type { SlashHubController, SlashHubRoleItem } from './slash-hub-types';

const MENU_MAX_HEIGHT_PX = 432;
const MENU_GAP_PX = 7;
const VIEWPORT_PADDING_PX = 16;
const HOVER_CARD_WIDTH_PX = 228;
const HOVER_CARD_GAP_PX = 10;

const styles = stylex.create({
  portal: {
    position: 'fixed',
    zIndex: 60,
    pointerEvents: 'auto',
  },
  menu: {
    boxSizing: 'border-box',
    width: '100%',
    borderRadius: '15px',
    cornerShape: corner.shape,
    backgroundColor: colors.raisedBackground,
    boxShadow: shadow.popover,
    padding: '5px',
    display: 'flex',
    flexDirection: 'column',
    position: 'relative',
    color: colors.label,
    outlineStyle: 'none',
  },
  scroll: {
    display: 'flex',
    flexDirection: 'column',
    gap: '1px',
    overflowY: 'auto',
    overflowX: 'hidden',
    overscrollBehavior: 'contain',
    scrollbarWidth: 'none',
    '::-webkit-scrollbar': { display: 'none' },
  },
  scrollFadeBottom: {
    WebkitMaskImage: 'linear-gradient(to bottom, #000 84%, transparent 100%)',
    maskImage: 'linear-gradient(to bottom, #000 84%, transparent 100%)',
  },

  /* Sub-menu header: optically centered between menu top edge and bottom hairline;
     back chevron (16px) left-aligns with the 16px row icon column below. */
  subHead: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    height: '30px',
    paddingTop: 0,
    paddingInline: '10px',
    paddingBottom: '3px',
    marginBottom: '4px',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    flexShrink: 0,
    userSelect: 'none',
  },
  subHeadBack: {
    width: '16px',
    height: '16px',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: colors.secondaryLabel,
    flexShrink: 0,
    cursor: 'pointer',
    transform: 'translateY(0.5px)',
  },
  subHeadTitle: {
    fontSize: '13px',
    lineHeight: '16px',
    fontWeight: 560,
    color: colors.label,
    display: 'inline-flex',
    alignItems: 'center',
    whiteSpace: 'nowrap',
  },
  subHeadRight: {
    marginInlineStart: 'auto',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '8px',
    fontSize: '11.5px',
    lineHeight: '16px',
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0,
  },

  /* Single-line row: uniform 13px / 20px baseline prevents vertical drift or descender clipping. */
  row: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    height: '36px',
    paddingInline: '10px',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    userSelect: 'none',
    cursor: 'default',
    flexShrink: 0,
  },
  rowStack: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'center',
    gap: '3px',
    paddingBlock: '7px',
    paddingInline: '10px',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    userSelect: 'none',
    cursor: 'default',
    flexShrink: 0,
  },
  rowHi: {
    backgroundColor: popup.highlight,
  },
  rowDim: {
    opacity: 0.42,
    pointerEvents: 'none',
  },
  rowTop: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    height: '20px',
    minWidth: 0,
  },
  rowText: {
    display: 'flex',
    alignItems: 'baseline',
    gap: '8px',
    minWidth: 0,
    flex: '1 1 auto',
    height: '20px',
    lineHeight: '20px',
  },

  /* Strict two-tier contrast: unselected rows stay quiet; highlighted row pops. */
  ico: {
    width: '16px',
    height: '16px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: colors.tertiaryLabel,
    flexShrink: 0,
  },
  icoHi: {
    color: colors.label,
  },
  emoji: {
    fontSize: '13px',
    lineHeight: '16px',
  },
  name: {
    fontSize: '13px',
    lineHeight: '20px',
    fontWeight: 470,
    color: colors.secondaryLabel,
    whiteSpace: 'nowrap',
    flexShrink: 0,
  },
  nameHi: {
    color: colors.label,
    fontWeight: 520,
  },
  desc: {
    fontSize: '13px',
    lineHeight: '20px',
    fontWeight: 400,
    color: colors.tertiaryLabel,
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    minWidth: 0,
    paddingBlock: '1px',
    marginBlock: '-1px',
  },
  descHi: {
    color: colors.secondaryLabel,
  },
  matchDim: {
    color: colors.tertiaryLabel,
    fontWeight: 430,
  },
  matchDimHi: {
    color: colors.secondaryLabel,
  },
  matchHit: {
    color: colors.secondaryLabel,
    fontWeight: 560,
  },
  matchHitHi: {
    color: colors.label,
    fontWeight: 600,
  },

  end: {
    marginInlineStart: 'auto',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '8px',
    height: '20px',
    flexShrink: 0,
    fontSize: '12px',
    lineHeight: '20px',
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  endHi: {
    color: colors.label,
  },
  chev: {
    width: '14px',
    height: '14px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: colors.tertiaryLabel,
    opacity: 0.65,
    flexShrink: 0,
  },
  chevHi: {
    color: colors.secondaryLabel,
    opacity: 1,
  },
  checkSlot: {
    width: '14px',
    height: '14px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    color: colors.label,
  },
  dotAccent: {
    width: '6px',
    height: '6px',
    borderRadius: '999px',
    backgroundColor: colors.accent,
    flexShrink: 0,
  },

  /* Second line (resource metrics) — strict 18px flex axis indented under text. */
  rowSub: {
    paddingInlineStart: '26px',
    display: 'flex',
    alignItems: 'center',
    gap: '12px',
    height: '18px',
    fontSize: '11.5px',
    lineHeight: '18px',
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
    overflow: 'hidden',
  },
  rowSubHi: {
    color: colors.secondaryLabel,
  },
  mStat: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
    height: '18px',
    lineHeight: '18px',
    whiteSpace: 'nowrap',
  },
  mLbl: {
    fontSize: '11px',
    lineHeight: '18px',
    color: colors.tertiaryLabel,
  },
  mBar: {
    width: '24px',
    height: '4px',
    borderRadius: '999px',
    backgroundColor: colors.trayBackground,
    overflow: 'hidden',
    position: 'relative',
    flexShrink: 0,
  },
  mBarFill: {
    position: 'absolute',
    insetBlock: 0,
    insetInlineStart: 0,
    borderRadius: '999px',
    backgroundColor: colors.tertiaryLabel,
  },
  mBarFillWidth: (width: string) => ({ width }),
  mBarWarn: { backgroundColor: colors.warning },
  mBarCrit: { backgroundColor: colors.destructive },

  toneWarn: { color: colors.warning },
  toneCrit: { color: colors.destructive },

  empty: {
    paddingBlock: space[2],
    paddingInline: '10px',
    fontSize: '12.5px',
    lineHeight: '20px',
    color: colors.tertiaryLabel,
    userSelect: 'none',
  },

  floatingHoverCard: {
    position: 'fixed',
    zIndex: 61,
    pointerEvents: 'none',
  },
});

function renderItemIcon(item: SlashHubMenuItem): React.ReactNode {
  if (item.iconEmoji) {
    return (
      <span {...stylex.props(styles.emoji)} aria-hidden="true">
        {item.iconEmoji}
      </span>
    );
  }
  if (item.agentOption) {
    const { config } = item.agentOption;
    return (
      <AgentIcon
        cliType={config.cliType}
        agentType={config.agentType}
        brandId={config.brandId}
        env={config.env}
        className=""
      />
    );
  }
  const iconProps = { size: 15, strokeWidth: 1.7, 'aria-hidden': true as const };
  const map: Record<SlashHubItemIcon, React.ReactNode> = {
    sparkle: <Sparkles {...iconProps} />,
    role: <User {...iconProps} />,
    agent: <Bot {...iconProps} />,
    model: <Box {...iconProps} />,
    reasoning: <Brain {...iconProps} />,
    usage: <Gauge {...iconProps} />,
    machine: <Monitor {...iconProps} />,
    cloud: <Cloud {...iconProps} />,
    project: <Folder {...iconProps} />,
    branch: <GitBranch {...iconProps} />,
    permission: <Shield {...iconProps} />,
    mcp: <Plug {...iconProps} />,
    attach: <Paperclip {...iconProps} />,
    plan: <Lightbulb {...iconProps} />,
    fast: <Zap {...iconProps} />,
    schedule: <Clock {...iconProps} />,
    prompt: <ScrollText {...iconProps} />,
    command: <Terminal {...iconProps} />,
    refresh: <RefreshCw {...iconProps} />,
    config: <SlidersHorizontal {...iconProps} />,
  };
  return map[item.icon] ?? <SlidersHorizontal {...iconProps} />;
}

function getCpuTone(cpuPercent: number, logicalCores: number): 'normal' | 'warning' | 'critical' {
  const ratio = cpuPercent / (Math.max(1, logicalCores) * 100);
  if (ratio >= 0.95) return 'critical';
  if (ratio >= 0.85) return 'warning';
  return 'normal';
}

function getMemTone(usedTenths: number, totalTenths: number): 'normal' | 'warning' | 'critical' {
  if (totalTenths <= 0) return 'normal';
  const ratio = usedTenths / totalTenths;
  if (ratio >= 0.95) return 'critical';
  if (ratio >= 0.85) return 'warning';
  return 'normal';
}

function getDiskTone(freeTenths: number, totalTenths: number): 'normal' | 'warning' | 'critical' {
  if (totalTenths <= 0) return 'normal';
  const freeRatio = freeTenths / totalTenths;
  if (freeRatio <= 0.05 || freeTenths < 50) return 'critical';
  if (freeRatio <= 0.1 || freeTenths < 150) return 'warning';
  return 'normal';
}

function formatTenthsG(tenthsGiB: number): string {
  const val = Math.max(0, tenthsGiB) / 10;
  if (val >= 100) return `${Math.round(val)}`;
  const rounded = Math.round(val * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}` : rounded.toFixed(1);
}

function MachineMicroBars({
  resources,
  highlighted,
  extraSuffix,
}: {
  resources: LodyMachinePresenceResources;
  highlighted: boolean;
  extraSuffix?: string | null;
}) {
  const { t } = useTranslation();
  const cpuCores = Math.max(1, Math.round(resources.cc));
  const cpuPct = Math.round(
    Math.min(100, Math.max(0, (Math.max(0, resources.cp) / (cpuCores * 100)) * 100))
  );
  const cpuTone = getCpuTone(Math.max(0, resources.cp), cpuCores);

  const memPct =
    resources.mt > 0
      ? Math.round(Math.min(100, Math.max(0, (resources.mu / resources.mt) * 100)))
      : 0;
  const memTone = getMemTone(resources.mu, resources.mt);
  const memText = `${formatTenthsG(resources.mu)}/${formatTenthsG(resources.mt)}G`;

  const hasDisk =
    typeof resources.df === 'number' && typeof resources.dt === 'number' && resources.dt > 0;
  const diskUsedPct = hasDisk
    ? Math.round(Math.min(100, Math.max(0, (1 - resources.df! / resources.dt!) * 100)))
    : 0;
  const diskTone = hasDisk ? getDiskTone(resources.df!, resources.dt!) : 'normal';
  const diskFreeText = hasDisk
    ? `${formatTenthsG(resources.df!)}G ${t('chat.machineSelector.diskFreeSuffix', 'free')}`
    : null;

  return (
    <div {...stylex.props(styles.rowSub, highlighted && styles.rowSubHi)}>
      <span {...stylex.props(styles.mStat)}>
        <span {...stylex.props(styles.mLbl)}>CPU</span>
        <span {...stylex.props(styles.mBar)} aria-hidden="true">
          <span
            {...stylex.props(
              styles.mBarFill,
              cpuTone === 'warning' && styles.mBarWarn,
              cpuTone === 'critical' && styles.mBarCrit,
              styles.mBarFillWidth(`${cpuPct}%`)
            )}
          />
        </span>
        <span
          {...stylex.props(
            cpuTone === 'warning' && styles.toneWarn,
            cpuTone === 'critical' && styles.toneCrit
          )}
        >
          {cpuPct}%
        </span>
      </span>

      <span {...stylex.props(styles.mStat)}>
        <span {...stylex.props(styles.mLbl)}>RAM</span>
        <span {...stylex.props(styles.mBar)} aria-hidden="true">
          <span
            {...stylex.props(
              styles.mBarFill,
              memTone === 'warning' && styles.mBarWarn,
              memTone === 'critical' && styles.mBarCrit,
              styles.mBarFillWidth(`${memPct}%`)
            )}
          />
        </span>
        <span
          {...stylex.props(
            memTone === 'warning' && styles.toneWarn,
            memTone === 'critical' && styles.toneCrit
          )}
        >
          {memText}
        </span>
      </span>

      {diskFreeText ? (
        <span {...stylex.props(styles.mStat)}>
          <span {...stylex.props(styles.mLbl)}>Disk</span>
          <span {...stylex.props(styles.mBar)} aria-hidden="true">
            <span
              {...stylex.props(
                styles.mBarFill,
                diskTone === 'warning' && styles.mBarWarn,
                diskTone === 'critical' && styles.mBarCrit,
                styles.mBarFillWidth(`${diskUsedPct}%`)
              )}
            />
          </span>
          <span
            {...stylex.props(
              diskTone === 'warning' && styles.toneWarn,
              diskTone === 'critical' && styles.toneCrit
            )}
          >
            {diskFreeText}
          </span>
        </span>
      ) : null}

      {extraSuffix ? <span>{extraSuffix}</span> : null}
    </div>
  );
}

function HighlightedLabel({
  label,
  query,
  highlighted,
}: {
  label: string;
  query: string;
  highlighted: boolean;
}) {
  const runs = query ? matchedRuns(label, query) : null;
  if (!runs) {
    return <span {...stylex.props(styles.name, highlighted && styles.nameHi)}>{label}</span>;
  }
  return (
    <span {...stylex.props(styles.name, highlighted && styles.nameHi)}>
      {runs.map((run, index) => (
        <span
          key={index}
          {...stylex.props(
            run.matched
              ? [styles.matchHit, highlighted && styles.matchHitHi]
              : [styles.matchDim, highlighted && styles.matchDimHi]
          )}
        >
          {run.text}
        </span>
      ))}
    </span>
  );
}

export type DesktopSlashCommandHubProps = {
  controller: SlashHubController;
  promptValue: string;
  onPromptChange: (nextValue: string) => void;
  promptElement: ComposerInputElement | null;
  availableCommands?: readonly AcpCommandSummary[];
  promptShortcutSource?: MentionCategorySources['promptShortcut'];
  onInsertAgentRoleMention?: (item: SlashHubRoleItem, replaceStart: number, replaceEnd: number) => boolean;
  onInsertCommandMention?: (commandToken: string, replaceStart: number, replaceEnd: number) => boolean;
  disabled?: boolean;
};

export type DesktopSlashCommandHubHandle = {
  /** Handles keyboard events from the composer input. Returns true when handled. */
  handleKeyDown: (event: React.KeyboardEvent<ComposerInputElement>) => boolean;
  /** Re-evaluates caret position after clicks / focus / selection changes. */
  syncSelection: () => void;
  /** True while the Slash Hub menu is open. */
  isOpen: () => boolean;
};

export const DesktopSlashCommandHub = React.forwardRef<
  DesktopSlashCommandHubHandle,
  DesktopSlashCommandHubProps
>(function DesktopSlashCommandHub(
  {
    controller,
    promptValue,
    onPromptChange,
    promptElement,
    availableCommands,
    promptShortcutSource,
    onInsertAgentRoleMention,
    onInsertCommandMention,
    disabled = false,
  },
  forwardedRef
) {
  const { t } = useTranslation();

  // Caret tracking synced from the composer input.
  const [caret, setCaret] = React.useState<number>(promptValue.length);
  const [activeScope, setActiveScope] = React.useState<SlashHubScope | null>(null);
  const [dismissedTriggerKey, setDismissedTriggerKey] = React.useState<string | null>(null);
  const [openedViaShortcut, setOpenedViaShortcut] = React.useState(false);
  const [whatsNewUnread, setWhatsNewUnread] = React.useState(() => isWhatsNewUnread());

  // Undo snapshot for ⌘Z right after applying a Slash Hub config change.
  const lastConfigUndoRef = React.useRef<{
    restore: () => void;
    expectedText: string;
  } | null>(null);

  // Clear pending config undo as soon as the user manually edits the text to something else.
  const prevPromptValueRef = React.useRef(promptValue);
  React.useEffect(() => {
    if (prevPromptValueRef.current !== promptValue) {
      prevPromptValueRef.current = promptValue;
      if (
        lastConfigUndoRef.current &&
        lastConfigUndoRef.current.expectedText !== promptValue
      ) {
        lastConfigUndoRef.current = null;
      }
    }
  }, [promptValue]);

  // Pending caret restoration after we programmatically rewrite `promptValue`.
  const pendingCaretRef = React.useRef<{ value: string; position: number } | null>(null);
  React.useLayoutEffect(() => {
    const pending = pendingCaretRef.current;
    if (!pending) return;
    if (promptValue !== pending.value) return;
    pendingCaretRef.current = null;
    if (promptElement) {
      promptElement.focus({ preventScroll: true });
      setComposerSelection(promptElement, pending.position, pending.position);
      setCaret(pending.position);
    }
  }, [promptElement, promptValue]);

  const syncSelection = React.useCallback(() => {
    if (!promptElement) return;
    const sel = getComposerSelection(promptElement);
    setCaret(sel.start);
  }, [promptElement]);

  // Keep caret in sync when `promptValue` changes from typing.
  React.useLayoutEffect(() => {
    if (!promptElement) {
      setCaret(promptValue.length);
      return;
    }
    const isFocused = promptElement.ownerDocument?.activeElement === promptElement;
    const sel = getComposerSelection(promptElement);
    if (!isFocused && sel.start === 0 && promptValue.length > 0) {
      setCaret(promptValue.length);
      return;
    }
    setCaret(Math.min(sel.start, promptValue.length));
  }, [promptElement, promptValue]);

  // Detect active `/` or `、` trigger.
  const triggerMatch: SlashTriggerMatch | null = React.useMemo(() => {
    if (disabled) return null;
    return detectSlashHubTrigger(promptValue, caret, activeScope);
  }, [activeScope, caret, disabled, promptValue]);

  // Reset dismissed key once trigger disappears or moves to a different index.
  const triggerKey = triggerMatch ? `${triggerMatch.triggerIndex}:${triggerMatch.trigger}` : null;
  React.useEffect(() => {
    if (!triggerKey) {
      setDismissedTriggerKey(null);
      setActiveScope(null);
      setOpenedViaShortcut(false);
    } else if (dismissedTriggerKey && dismissedTriggerKey !== triggerKey) {
      setDismissedTriggerKey(null);
    }
  }, [dismissedTriggerKey, triggerKey]);

  const effectiveScope = triggerMatch?.inlineScope ?? activeScope;
  const effectiveQuery = triggerMatch?.query ?? '';

  const applyRewrite = React.useCallback(
    (nextValue: string, nextCaret: number) => {
      pendingCaretRef.current = { value: nextValue, position: nextCaret };
      setCaret(nextCaret);
      onPromptChange(nextValue);
    },
    [onPromptChange]
  );

  const enterScope = React.useCallback(
    (scope: SlashHubScope) => {
      if (!triggerMatch) return;
      if (scope === 'whats-new' && whatsNewUnread) {
        markWhatsNewSeen();
        setWhatsNewUnread(false);
      }
      if (scope === 'usage') {
        void controller.usage?.onRefresh?.();
      }
      setActiveScope(scope);
      const token = getScopeSlashToken(scope);
      const { nextValue, nextCaret } = replaceSlashTriggerSpan(
        promptValue,
        triggerMatch.triggerIndex,
        triggerMatch.replaceEnd,
        `${triggerMatch.trigger}${token} `
      );
      applyRewrite(nextValue, nextCaret);
    },
    [applyRewrite, controller.usage, promptValue, triggerMatch, whatsNewUnread]
  );

  const view = React.useMemo(
    () =>
      resolveSlashHubView({
        scope: effectiveScope,
        query: effectiveQuery,
        controller,
        availableCommands,
        promptShortcutSource,
        hasBodyText: triggerMatch?.hasBodyText ?? false,
        whatsNewUnread,
        onNavigateScope: enterScope,
        onRefreshUsage: () => {
          void controller.usage?.onRefresh?.();
        },
        t,
      }),
    [
      availableCommands,
      controller,
      effectiveQuery,
      effectiveScope,
      enterScope,
      promptShortcutSource,
      t,
      triggerMatch?.hasBodyText,
      whatsNewUnread,
    ]
  );

  // Track consecutive zero-match characters for auto-dismiss (> 2 chars).
  const zeroMatchStartLenRef = React.useRef<number | null>(null);
  const zeroMatchTriggerKeyRef = React.useRef<string | null>(null);
  let consecutiveZeroMatchChars = 0;
  if (!triggerMatch || effectiveScope !== null || view.items.length > 0 || effectiveQuery.length === 0) {
    zeroMatchStartLenRef.current = null;
    zeroMatchTriggerKeyRef.current = triggerKey;
  } else {
    if (
      zeroMatchTriggerKeyRef.current !== triggerKey ||
      zeroMatchStartLenRef.current === null ||
      effectiveQuery.length < zeroMatchStartLenRef.current
    ) {
      zeroMatchStartLenRef.current = effectiveQuery.length;
      zeroMatchTriggerKeyRef.current = triggerKey;
    }
    consecutiveZeroMatchChars = effectiveQuery.length - zeroMatchStartLenRef.current + 1;
  }

  const autoDismissedByZeroMatch =
    effectiveScope === null &&
    view.items.length === 0 &&
    shouldAutoDismissZeroMatches(consecutiveZeroMatchChars);

  const open =
    !disabled &&
    triggerMatch !== null &&
    dismissedTriggerKey !== triggerKey &&
    !autoDismissedByZeroMatch;

  // Highlight state with mid-sentence anti-hijack rule.
  const firstEnabledIndex = React.useMemo(
    () => view.items.findIndex((item) => !item.disabled),
    [view.items]
  );

  const defaultHighlightIndex = React.useMemo(() => {
    if (firstEnabledIndex === -1) return -1;
    const shouldHighlight = shouldDefaultHighlightSlashMatch({
      isMidSentence: triggerMatch?.isMidSentence ?? false,
      query: effectiveQuery,
      topMatchTier: view.topMatchTier,
      inSubScope: effectiveScope !== null,
    });
    return shouldHighlight ? firstEnabledIndex : -1;
  }, [
    effectiveQuery,
    effectiveScope,
    firstEnabledIndex,
    triggerMatch?.isMidSentence,
    view.topMatchTier,
  ]);

  const [highlightedIndex, setHighlightedIndex] = React.useState<number>(defaultHighlightIndex);

  // Reset highlight whenever view query/scope changes or menu opens.
  React.useEffect(() => {
    setHighlightedIndex(defaultHighlightIndex);
  }, [defaultHighlightIndex, effectiveQuery, effectiveScope, open]);

  const highlightedItem =
    highlightedIndex >= 0 && highlightedIndex < view.items.length
      ? (view.items[highlightedIndex] ?? null)
      : null;

  // What's New dwell read-tracking (≥ 1.5s while open & highlighted on root empty `/`).
  React.useEffect(() => {
    if (
      !open ||
      !whatsNewUnread ||
      effectiveScope !== null ||
      effectiveQuery.length > 0 ||
      highlightedItem?.id !== 'cat:whats-new'
    ) {
      return undefined;
    }
    const timer = window.setTimeout(() => {
      markWhatsNewSeen();
      setWhatsNewUnread(false);
    }, WHATS_NEW_DWELL_MS);
    return () => window.clearTimeout(timer);
  }, [effectiveQuery.length, effectiveScope, highlightedItem?.id, open, whatsNewUnread]);

  // Execute a menu item (`keepInRoot` for ⇧Enter, `finishMcp` for ⌘Enter).
  const executeItem = React.useCallback(
    (
      item: SlashHubMenuItem,
      options?: { keepInRoot?: boolean; finishMcp?: boolean; altMention?: boolean }
    ) => {
      if (!triggerMatch || item.disabled) return;

      // ⌥Enter on Role: insert `@role` mention instead of switching composer config.
      if (options?.altMention && item.kind === 'role' && item.roleItem) {
        if (onInsertAgentRoleMention?.(item.roleItem, triggerMatch.triggerIndex, triggerMatch.replaceEnd)) {
          setActiveScope(null);
          setOpenedViaShortcut(false);
          return;
        }
      }

      // Drill-down scope item.
      if (item.kind === 'scope' && item.targetScope) {
        enterScope(item.targetScope);
        return;
      }

      // What's New entry CTA navigation.
      if (item.kind === 'whats-new-entry') {
        if (item.whatsNewEntry?.ctaScope) {
          enterScope(item.whatsNewEntry.ctaScope);
        }
        return;
      }

      // ACP Command insertion (commit as a real `command` mention range when supported).
      if (item.kind === 'command' && item.commandSummary) {
        const token = item.commandSummary.name.replace(/^\/+/, '');
        setActiveScope(null);
        setOpenedViaShortcut(false);
        if (onInsertCommandMention?.(token, triggerMatch.triggerIndex, triggerMatch.replaceEnd)) {
          return;
        }
        const { nextValue, nextCaret } = replaceSlashTriggerSpan(
          promptValue,
          triggerMatch.triggerIndex,
          triggerMatch.replaceEnd,
          `/${token} `
        );
        applyRewrite(nextValue, nextCaret);
        return;
      }

      // Prompt Shortcut insertion.
      if (item.kind === 'prompt' && item.promptCandidate) {
        const candidate = item.promptCandidate;
        if (candidate.onPrepare) {
          const controllerAbort = new AbortController();
          void candidate
            .onPrepare({
              signal: controllerAbort.signal,
              generation: 1,
              text: promptValue,
              start: triggerMatch.triggerIndex,
              end: triggerMatch.replaceEnd,
            })
            .then((prepared) => {
              if (!prepared) return;
              const { nextValue, nextCaret } = replaceSlashTriggerSpan(
                promptValue,
                triggerMatch.triggerIndex,
                triggerMatch.replaceEnd,
                prepared.text
              );
              setActiveScope(null);
              setOpenedViaShortcut(false);
              applyRewrite(nextValue, nextCaret);
            })
            .catch(() => {});
          return;
        }
        const { nextValue, nextCaret } = replaceSlashTriggerSpan(
          promptValue,
          triggerMatch.triggerIndex,
          triggerMatch.replaceEnd,
          `${candidate.insertText} `
        );
        setActiveScope(null);
        setOpenedViaShortcut(false);
        applyRewrite(nextValue, nextCaret);
        return;
      }

      // Capture undo snapshot before config mutation.
      const undoFn = item.isConfigMutation ? controller.captureUndoSnapshot?.() : undefined;

      // Special Role handling (to detect cross-machine cleared local project for toast).
      if (item.kind === 'role' && item.roleItem) {
        const result = controller.roles?.onSelectRole(item.roleItem);
        if (result?.clearedLocalProject) {
          toast.info(
            t(
              'slashHub.role.crossMachineClearedProject',
              'Switched to {{role}} on {{machine}} · Cleared previous local folder (⌘Z to undo)',
              {
                role: item.roleItem.role.name,
                machine: result.machineName ?? item.roleItem.machineName,
              }
            )
          );
        }
      } else {
        item.onExecute?.();
      }

      // MCP multi-select: Enter toggles in place & clears sub-query; ⌘Enter toggles & finishes.
      if (item.keepOpenOnEnter && !options?.finishMcp && !options?.keepInRoot) {
        if (effectiveScope === 'mcp') {
          const { nextValue, nextCaret } = replaceSlashTriggerSpan(
            promptValue,
            triggerMatch.triggerIndex,
            triggerMatch.replaceEnd,
            `${triggerMatch.trigger}mcp `
          );
          if (undoFn) {
            lastConfigUndoRef.current = { restore: undoFn, expectedText: nextValue };
          }
          applyRewrite(nextValue, nextCaret);
        } else if (undoFn) {
          lastConfigUndoRef.current = { restore: undoFn, expectedText: promptValue };
        }
        return;
      }

      // ⇧Enter: apply config & remain in root `/` for chained configuration.
      if (options?.keepInRoot && item.isConfigMutation) {
        const { nextValue, nextCaret } = replaceSlashTriggerSpan(
          promptValue,
          triggerMatch.triggerIndex,
          triggerMatch.replaceEnd,
          triggerMatch.trigger
        );
        setActiveScope(null);
        if (undoFn) {
          lastConfigUndoRef.current = { restore: undoFn, expectedText: nextValue };
        }
        applyRewrite(nextValue, nextCaret);
        return;
      }

      // Normal Enter / ⌘Enter: clean up `/...` trigger span, close menu, keep focus in Composer.
      const { nextValue, nextCaret } = stripSlashTriggerSpan(
        promptValue,
        triggerMatch.triggerIndex,
        triggerMatch.replaceEnd
      );
      setActiveScope(null);
      setOpenedViaShortcut(false);
      if (undoFn) {
        lastConfigUndoRef.current = { restore: undoFn, expectedText: nextValue };
      }
      applyRewrite(nextValue, nextCaret);
    },
    [
      applyRewrite,
      controller,
      effectiveScope,
      enterScope,
      onInsertAgentRoleMention,
      onInsertCommandMention,
      promptValue,
      t,
      triggerMatch,
    ]
  );

  const navigateBackToRoot = React.useCallback(() => {
    if (!triggerMatch || effectiveScope === null) return false;
    setActiveScope(null);
    const { nextValue, nextCaret } = replaceSlashTriggerSpan(
      promptValue,
      triggerMatch.triggerIndex,
      triggerMatch.replaceEnd,
      triggerMatch.trigger
    );
    applyRewrite(nextValue, nextCaret);
    return true;
  }, [applyRewrite, effectiveScope, promptValue, triggerMatch]);

  const handleEscape = React.useCallback(() => {
    if (!triggerMatch) return;
    // Sub-level, MCP multi-select, or ⌘/-opened: clean up temporary trigger text on Esc.
    if (effectiveScope !== null || openedViaShortcut) {
      const { nextValue, nextCaret } = stripSlashTriggerSpan(
        promptValue,
        triggerMatch.triggerIndex,
        triggerMatch.replaceEnd
      );
      setActiveScope(null);
      setOpenedViaShortcut(false);
      applyRewrite(nextValue, nextCaret);
      return;
    }
    // Root level (unexecuted): close menu and preserve user's typed text.
    setDismissedTriggerKey(triggerKey);
  }, [applyRewrite, effectiveScope, openedViaShortcut, promptValue, triggerKey, triggerMatch]);

  const moveHighlight = React.useCallback(
    (direction: 'next' | 'prev') => {
      const enabledIndices: number[] = [];
      for (let i = 0; i < view.items.length; i += 1) {
        if (!view.items[i]?.disabled) enabledIndices.push(i);
      }
      if (enabledIndices.length === 0) return;

      setHighlightedIndex((current) => {
        if (current === -1) {
          return direction === 'next' ? enabledIndices[0]! : enabledIndices[enabledIndices.length - 1]!;
        }
        const pos = enabledIndices.indexOf(current);
        if (pos === -1) {
          return direction === 'next' ? enabledIndices[0]! : enabledIndices[enabledIndices.length - 1]!;
        }
        const nextPos =
          direction === 'next'
            ? (pos + 1) % enabledIndices.length
            : (pos - 1 + enabledIndices.length) % enabledIndices.length;
        return enabledIndices[nextPos]!;
      });
    },
    [view.items]
  );

  const openViaShortcut = React.useCallback(() => {
    if (disabled) return false;
    const currentText = promptElement ? getComposerText(promptElement) : promptValue;
    const sel = promptElement
      ? getComposerSelection(promptElement)
      : { start: currentText.length, end: currentText.length };
    const before = currentText.slice(0, sel.start);
    const after = currentText.slice(sel.end);
    const needsLeadingSpace = before.length > 0 && !/\s$/.test(before);
    const inserted = needsLeadingSpace ? ' /' : '/';
    const nextValue = before + inserted + after;
    const nextCaret = before.length + inserted.length;
    setDismissedTriggerKey(null);
    setActiveScope(null);
    setOpenedViaShortcut(true);
    applyRewrite(nextValue, nextCaret);
    return true;
  }, [applyRewrite, disabled, promptElement, promptValue]);

  const handleKeyDown = React.useCallback(
    (event: React.KeyboardEvent<ComposerInputElement>): boolean => {
      if (disabled || isImeComposingKeyboardEvent(event)) return false;

      // ⌘/ (macOS) or Ctrl+/ opens the Slash Command Hub.
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key === '/'
      ) {
        event.preventDefault();
        if (open) {
          handleEscape();
        } else {
          openViaShortcut();
        }
        return true;
      }

      // ⌘Z / Ctrl+Z immediately undoes the last Slash Hub configuration change.
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'z' &&
        lastConfigUndoRef.current &&
        lastConfigUndoRef.current.expectedText === promptValue
      ) {
        event.preventDefault();
        const { restore } = lastConfigUndoRef.current;
        lastConfigUndoRef.current = null;
        restore();
        toast.info(t('slashHub.undo.restored', 'Undid configuration change'));
        return true;
      }

      if (!open || !triggerMatch) return false;

      if (event.key === 'ArrowDown') {
        event.preventDefault();
        moveHighlight('next');
        return true;
      }

      if (event.key === 'ArrowUp') {
        event.preventDefault();
        moveHighlight('prev');
        return true;
      }

      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        handleEscape();
        return true;
      }

      // ← / Backspace returns to `/` root when in sub-scope with empty sub-query.
      if (
        (event.key === 'ArrowLeft' || event.key === 'Backspace') &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        effectiveScope !== null &&
        effectiveQuery === ''
      ) {
        event.preventDefault();
        navigateBackToRoot();
        return true;
      }

      // → enters highlighted scope item.
      if (
        event.key === 'ArrowRight' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        highlightedItem?.kind === 'scope' &&
        highlightedItem.targetScope
      ) {
        event.preventDefault();
        enterScope(highlightedItem.targetScope);
        return true;
      }

      // Tab: safe completion / enter scope ONLY (never triggers side-effectful config changes).
      if (event.key === 'Tab' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        if (!highlightedItem || highlightedItem.disabled) return true;
        if (highlightedItem.kind === 'scope' && highlightedItem.targetScope) {
          enterScope(highlightedItem.targetScope);
          return true;
        }
        if (highlightedItem.kind === 'command' && highlightedItem.commandSummary) {
          const token = highlightedItem.commandSummary.name.replace(/^\/+/, '');
          const { nextValue, nextCaret } = replaceSlashTriggerSpan(
            promptValue,
            triggerMatch.triggerIndex,
            triggerMatch.replaceEnd,
            `/${token} `
          );
          setActiveScope(null);
          applyRewrite(nextValue, nextCaret);
          return true;
        }
        // Safe no-op for side-effectful config items.
        return true;
      }

      // Enter variants:
      if (event.key === 'Enter') {
        // Mid-sentence pure fuzzy match (no default highlight): never hijack Enter!
        if (!highlightedItem || highlightedItem.disabled) {
          setDismissedTriggerKey(triggerKey);
          return false;
        }

        // ⌥Enter on Role row -> insert `@role` mention.
        if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && highlightedItem.kind === 'role') {
          event.preventDefault();
          executeItem(highlightedItem, { altMention: true });
          return true;
        }

        // ⌘Enter / Ctrl+Enter inside MCP multi-select -> toggle & finish.
        if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
          if (effectiveScope === 'mcp') {
            event.preventDefault();
            executeItem(highlightedItem, { finishMcp: true });
            return true;
          }
          // Otherwise let composer's Cmd+Enter send pass through.
          return false;
        }

        // ⇧Enter -> apply config & stay in `/` root for chained configuration.
        if (event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
          if (highlightedItem.isConfigMutation) {
            event.preventDefault();
            executeItem(highlightedItem, { keepInRoot: true });
            return true;
          }
          return false;
        }

        // Plain Enter.
        if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
          event.preventDefault();
          executeItem(highlightedItem);
          return true;
        }
      }

      return false;
    },
    [
      applyRewrite,
      disabled,
      effectiveQuery,
      effectiveScope,
      enterScope,
      executeItem,
      handleEscape,
      highlightedItem,
      moveHighlight,
      navigateBackToRoot,
      open,
      openViaShortcut,
      promptValue,
      t,
      triggerKey,
      triggerMatch,
    ]
  );

  React.useImperativeHandle(
    forwardedRef,
    () => ({
      handleKeyDown,
      syncSelection,
      isOpen: () => open,
    }),
    [handleKeyDown, open, syncSelection]
  );

  // Measure composer frame (`[data-mention-frame]`) for `positionAnchor="composer"` placement.
  const menuRef = React.useRef<HTMLDivElement | null>(null);
  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const [frameBox, setFrameBox] = React.useState<{
    left: number;
    top: number;
    bottom: number;
    width: number;
    roomAbove: number;
    roomBelow: number;
  } | null>(null);
  const [hasBottomFade, setHasBottomFade] = React.useState(false);

  const measureFrame = React.useCallback(() => {
    if (!open || !promptElement || typeof window === 'undefined') {
      setFrameBox(null);
      return;
    }
    const frame =
      promptElement.closest<HTMLElement>('[data-mention-frame]') ??
      promptElement.parentElement ??
      promptElement;
    const rect = frame.getBoundingClientRect();
    const vh = window.visualViewport?.height ?? window.innerHeight;
    setFrameBox({
      left: rect.left,
      top: rect.top,
      bottom: rect.bottom,
      width: rect.width,
      roomAbove: Math.max(0, rect.top - VIEWPORT_PADDING_PX - MENU_GAP_PX),
      roomBelow: Math.max(0, vh - rect.bottom - VIEWPORT_PADDING_PX - MENU_GAP_PX),
    });
  }, [open, promptElement]);

  React.useLayoutEffect(() => {
    if (!open) return undefined;
    measureFrame();
    const onRelayout = () => measureFrame();
    window.addEventListener('resize', onRelayout);
    window.addEventListener('scroll', onRelayout, true);
    return () => {
      window.removeEventListener('resize', onRelayout);
      window.removeEventListener('scroll', onRelayout, true);
    };
  }, [measureFrame, open, view.items.length, effectiveScope]);

  // Dismiss on outside pointerdown.
  React.useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target)) return;
      if (promptElement?.contains(target)) return;
      handleEscape();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [handleEscape, open, promptElement]);

  // Update bottom fade mask and scroll highlighted row into view.
  const updateFadeMask = React.useCallback(() => {
    const el = scrollRef.current;
    if (!el) {
      setHasBottomFade(false);
      return;
    }
    setHasBottomFade(el.scrollHeight > el.clientHeight + 2 && el.scrollTop + el.clientHeight < el.scrollHeight - 2);
  }, []);

  React.useLayoutEffect(() => {
    if (!open) return;
    updateFadeMask();
    const el = scrollRef.current;
    if (!el || highlightedIndex < 0) return;
    const row = el.querySelector<HTMLElement>(`[data-slash-index="${highlightedIndex}"]`);
    row?.scrollIntoView?.({ block: 'nearest' });
  }, [highlightedIndex, open, updateFadeMask, view.items.length, effectiveScope]);

  if (!open || typeof document === 'undefined') return null;

  const portalTarget =
    promptElement?.closest<HTMLElement>('[data-lody-dialog-content]') ?? document.body;

  const openAbove = !frameBox || frameBox.roomAbove >= 140 || frameBox.roomAbove >= frameBox.roomBelow;
  const maxListHeight = frameBox
    ? Math.max(96, Math.min(MENU_MAX_HEIGHT_PX, (openAbove ? frameBox.roomAbove : frameBox.roomBelow) - 44))
    : MENU_MAX_HEIGHT_PX;

  const positionStyle: React.CSSProperties = frameBox
    ? {
        left: `${frameBox.left}px`,
        width: `${frameBox.width}px`,
        ...(openAbove
          ? { bottom: `${window.innerHeight - frameBox.top + MENU_GAP_PX}px` }
          : { top: `${frameBox.bottom + MENU_GAP_PX}px` }),
      }
    : {
        left: '0px',
        bottom: '0px',
        width: '100%',
      };

  // Floating Agent quota hover card when in `/agent` scope and highlighted row has quota.
  const hoverAgentOption =
    effectiveScope === 'agent' && highlightedItem?.agentOption?.quotaSummary?.windows.length
      ? highlightedItem.agentOption
      : null;

  const hoverCardStyle: React.CSSProperties | null =
    hoverAgentOption && frameBox
      ? (() => {
          const vw = window.innerWidth;
          const fitsRight = frameBox.left + frameBox.width + HOVER_CARD_GAP_PX + HOVER_CARD_WIDTH_PX <= vw - VIEWPORT_PADDING_PX;
          const left = fitsRight
            ? frameBox.left + frameBox.width + HOVER_CARD_GAP_PX
            : Math.max(VIEWPORT_PADDING_PX, frameBox.left - HOVER_CARD_WIDTH_PX - HOVER_CARD_GAP_PX);
          return openAbove
            ? { left: `${left}px`, bottom: `${window.innerHeight - frameBox.top + MENU_GAP_PX}px` }
            : { left: `${left}px`, top: `${frameBox.bottom + MENU_GAP_PX}px` };
        })()
      : null;

  return createPortal(
    <>
      <div
        ref={menuRef}
        role="listbox"
        aria-label={view.title ?? t('slashHub.ariaLabel', 'Slash command menu')}
        data-testid="desktop-slash-command-hub"
        data-slash-scope={effectiveScope ?? 'root'}
        style={positionStyle}
        {...stylex.props(styles.portal)}
        onMouseDown={(event) => {
          // Keep focus in the Composer input when clicking menu items!
          event.preventDefault();
        }}
      >
        <div {...stylex.props(styles.menu)}>
          {view.scope !== null && view.title ? (
            <div {...stylex.props(styles.subHead)} data-testid="slash-hub-sub-header">
              <button
                type="button"
                aria-label={t('common.back', 'Back')}
                {...stylex.props(styles.subHeadBack)}
                onClick={navigateBackToRoot}
              >
                <ChevronLeft size={14} strokeWidth={1.8} aria-hidden="true" />
              </button>
              <span {...stylex.props(styles.subHeadTitle)}>{view.title}</span>
              {view.headerRight ? (
                <span {...stylex.props(styles.subHeadRight)}>{view.headerRight}</span>
              ) : null}
            </div>
          ) : null}

          <div
            ref={scrollRef}
            onScroll={updateFadeMask}
            style={{ maxHeight: `${maxListHeight}px` }}
            {...stylex.props(styles.scroll, hasBottomFade && styles.scrollFadeBottom)}
          >
            {view.items.length === 0 ? (
              <div {...stylex.props(styles.empty)}>
                {t('slashHub.empty', 'No matching options')}
              </div>
            ) : (
              view.items.map((item, index) => {
                const isHighlighted = index === highlightedIndex && !item.disabled;
                const isMachineWithResources =
                  item.kind === 'machine' &&
                  item.machineOption?.online &&
                  item.machineOption.resources != null;
                const isRoleExpanded =
                  item.kind === 'role' &&
                  isHighlighted &&
                  item.roleItem?.selectable &&
                  item.roleItem.machineResources != null;
                const isTwoLine = isMachineWithResources || isRoleExpanded;

                const roleFiveHourSuffix =
                  isRoleExpanded && item.roleItem?.quotaSummary?.fiveHour
                    ? `· ${t('sessions.usage.fiveHourShort', '5h')} ${Math.round(
                        item.roleItem.quotaSummary.fiveHour.remainingPercent
                      )}%`
                    : null;

                const rowContent = (
                  <>
                    <span {...stylex.props(styles.ico, isHighlighted && styles.icoHi)}>
                      {renderItemIcon(item)}
                    </span>
                    <span {...stylex.props(styles.rowText)}>
                      <HighlightedLabel
                        label={item.label}
                        query={effectiveQuery}
                        highlighted={isHighlighted}
                      />
                      {item.description ? (
                        <span
                          {...stylex.props(
                            styles.desc,
                            isHighlighted && styles.descHi,
                            item.descriptionTone === 'warning' && styles.toneWarn,
                            item.descriptionTone === 'critical' && styles.toneCrit
                          )}
                        >
                          {item.description}
                        </span>
                      ) : null}
                    </span>
                    <span {...stylex.props(styles.end, isHighlighted && styles.endHi)}>
                      {item.unreadDot ? (
                        <span
                          {...stylex.props(styles.dotAccent)}
                          data-testid="whats-new-unread-dot"
                          aria-hidden="true"
                        />
                      ) : null}
                      {item.weeklyQuota ? (
                        <AgentWeeklyQuotaChip
                          remainingPercent={item.weeklyQuota.remainingPercent}
                          tone={item.weeklyQuota.tone}
                          highlighted={isHighlighted}
                        />
                      ) : null}
                      {item.trailingText ? <span>{item.trailingText}</span> : null}
                      {item.reserveCheckSlot || item.selected ? (
                        <span {...stylex.props(styles.checkSlot)}>
                          {item.selected ? (
                            <Check size={13} strokeWidth={2.1} aria-hidden="true" />
                          ) : null}
                        </span>
                      ) : null}
                      {item.hasChevron ? (
                        <span {...stylex.props(styles.chev, isHighlighted && styles.chevHi)}>
                          <ChevronRight size={13} strokeWidth={1.8} aria-hidden="true" />
                        </span>
                      ) : null}
                    </span>
                  </>
                );

                return (
                  <div
                    key={item.id}
                    role="option"
                    aria-selected={isHighlighted}
                    aria-disabled={item.disabled || undefined}
                    data-slash-index={index}
                    data-slash-item-id={item.id}
                    data-highlighted={isHighlighted ? '' : undefined}
                    onMouseEnter={() => {
                      if (!item.disabled) setHighlightedIndex(index);
                    }}
                    onClick={() => {
                      if (!item.disabled) executeItem(item);
                    }}
                    {...stylex.props(
                      isTwoLine ? styles.rowStack : styles.row,
                      isHighlighted && styles.rowHi,
                      item.disabled && styles.rowDim
                    )}
                  >
                    {isTwoLine ? (
                      <>
                        <div {...stylex.props(styles.rowTop)}>{rowContent}</div>
                        {isMachineWithResources && item.machineOption?.resources ? (
                          <MachineMicroBars
                            resources={item.machineOption.resources}
                            highlighted={isHighlighted}
                          />
                        ) : null}
                        {isRoleExpanded && item.roleItem?.machineResources ? (
                          <MachineMicroBars
                            resources={item.roleItem.machineResources}
                            highlighted={isHighlighted}
                            extraSuffix={roleFiveHourSuffix}
                          />
                        ) : null}
                      </>
                    ) : (
                      rowContent
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      {hoverAgentOption && hoverAgentOption.quotaSummary && hoverCardStyle ? (
        <div style={hoverCardStyle} {...stylex.props(styles.floatingHoverCard)}>
          <AgentQuotaHoverCard
            agentName={hoverAgentOption.config.name}
            summary={hoverAgentOption.quotaSummary}
            machineName={hoverAgentOption.machineName}
            machineResources={hoverAgentOption.machineResources}
          />
        </div>
      ) : null}
    </>,
    portalTarget
  );
});
