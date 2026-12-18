import * as React from 'react';
import { createPortal } from 'react-dom';
import * as stylex from '@stylexjs/stylex';
import {
  AlarmClock,
  Archive,
  ArchiveRestore,
  ArrowUpCircle,
  Bot,
  Box,
  Brain,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleDot,
  CircleSlash2,
  Clock,
  Cloud,
  Copy,
  CornerLeftUp,
  Ellipsis,
  Folder,
  FolderOpen,
  Folders,
  Gauge,
  GitBranch,
  GitBranchPlus,
  GitFork,
  Github,
  Image,
  Info,
  Lightbulb,
  Link,
  Mail,
  Monitor,
  Moon,
  MoveHorizontal,
  Paperclip,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plug,
  Power,
  RefreshCw,
  Rocket,
  ScrollText,
  Search,
  Share2,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Trash2,
  Unlink,
  User,
  Wand2,
  X,
  Zap,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { AcpCommandSummary, LodyMachinePresenceResources } from '@lody/shared';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { popup } from '@lody/ui/popup/popup.tokens.stylex';
import { corner, space } from '@lody/ui/tokens/scales.stylex';
import { themeColors } from '../../style/theme-colors.stylex';
import { AgentIcon } from '@/components/icons/agent-icon';
import { GitLabIcon } from '@/lib/git-host-presentation';
import {
  AgentQuotaHoverCard,
  AgentWeeklyQuotaChip,
} from '@/components/sessions/agent-quota-indicator';
import type { MentionCategorySources } from '@/components/mentions/mention-registry';
import { matchedRuns } from '@/components/mentions/mention-two-level-menu';
import { getCommandKeybindings, useCommand } from '@/lib/commands';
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
  SLASH_HUB_WHATS_NEW_ENABLED,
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

const MENU_MAX_HEIGHT_PX = 344;
const MENU_GAP_PX = 6;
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
    borderRadius: popup.radius,
    cornerShape: corner.shape,
    backgroundColor: colors.raisedBackground,
    boxShadow: shadow.popover,
    padding: '4px',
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
    WebkitMaskImage: 'linear-gradient(to bottom, black 86%, transparent 100%)',
    maskImage: 'linear-gradient(to bottom, black 86%, transparent 100%)',
  },

  subHead: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    height: '26px',
    paddingTop: 0,
    paddingInline: '8px',
    paddingBottom: '3px',
    marginBottom: '3px',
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
    fontSize: '12.5px',
    lineHeight: '16px',
    fontWeight: 500,
    color: themeColors.foregroundStrong,
    display: 'inline-flex',
    alignItems: 'center',
    whiteSpace: 'nowrap',
  },
  subHeadRight: {
    marginInlineStart: 'auto',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    fontSize: '11.5px',
    lineHeight: '16px',
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0,
  },

  row: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    height: '29px',
    paddingInline: '8px',
    borderRadius: popup.itemRadius,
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
    gap: '2px',
    paddingBlock: '5px',
    paddingInline: '8px',
    borderRadius: popup.itemRadius,
    cornerShape: corner.shape,
    userSelect: 'none',
    cursor: 'default',
    flexShrink: 0,
  },
  rowHi: {
    backgroundColor: popup.highlight,
  },
  rowDim: {
    opacity: 0.45,
    pointerEvents: 'none',
  },
  rowTop: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    height: '18px',
    minWidth: 0,
  },
  rowText: {
    display: 'flex',
    alignItems: 'baseline',
    gap: '6px',
    minWidth: 0,
    flex: '1 1 auto',
    height: '18px',
    lineHeight: '18px',
  },

  ico: {
    width: '15px',
    height: '15px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: colors.secondaryLabel,
    flexShrink: 0,
  },
  icoHi: {
    color: themeColors.foregroundStrong,
  },
  emoji: {
    fontSize: '13px',
    lineHeight: '15px',
  },
  name: {
    fontSize: '13px',
    lineHeight: '18px',
    fontWeight: 400,
    color: `color-mix(in srgb, ${themeColors.foregroundStrong} 82%, transparent)`,
    whiteSpace: 'nowrap',
    flexShrink: 0,
  },
  nameHi: {
    color: themeColors.foregroundStrong,
    fontWeight: 400,
  },
  desc: {
    fontSize: '12.5px',
    lineHeight: '18px',
    fontWeight: 400,
    color: colors.secondaryLabel,
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    minWidth: 0,
    paddingBlock: '1px',
    marginBlock: '-1px',
  },
  descHi: {
    color: `color-mix(in srgb, ${themeColors.foregroundStrong} 86%, transparent)`,
  },
  matchDim: {
    color: colors.secondaryLabel,
    fontWeight: 400,
  },
  matchDimHi: {
    color: `color-mix(in srgb, ${themeColors.foregroundStrong} 76%, transparent)`,
    fontWeight: 400,
  },
  matchHit: {
    color: themeColors.foregroundStrong,
    fontWeight: 400,
  },
  matchHitHi: {
    color: themeColors.foregroundStrong,
    fontWeight: 400,
    textDecorationLine: 'underline',
    textUnderlineOffset: '2px',
  },

  end: {
    marginInlineStart: 'auto',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    height: '18px',
    flexShrink: 0,
    fontSize: '11.5px',
    lineHeight: '18px',
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  endHi: {
    color: `color-mix(in srgb, ${themeColors.foregroundStrong} 86%, transparent)`,
  },
  chev: {
    width: '13px',
    height: '13px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: colors.tertiaryLabel,
    flexShrink: 0,
  },
  chevHi: {
    color: `color-mix(in srgb, ${themeColors.foregroundStrong} 86%, transparent)`,
  },
  checkSlot: {
    width: '14px',
    height: '14px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    color: themeColors.foregroundStrong,
  },
  dotAccent: {
    width: '6px',
    height: '6px',
    borderRadius: '999px',
    backgroundColor: colors.accent,
    flexShrink: 0,
  },
  dismissBtn: {
    width: '18px',
    height: '18px',
    padding: 0,
    borderWidth: 0,
    borderRadius: '4px',
    backgroundColor: {
      default: 'transparent',
      ':hover': popup.highlight,
    },
    color: {
      default: colors.secondaryLabel,
      ':hover': colors.label,
    },
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
    flexShrink: 0,
  },

  rowSub: {
    paddingInlineStart: '23px',
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    height: '16px',
    fontSize: '11px',
    lineHeight: '16px',
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
    overflow: 'hidden',
  },
  rowSubHi: {
    color: `color-mix(in srgb, ${colors.label} 82%, transparent)`,
  },
  mStat: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    height: '16px',
    lineHeight: '16px',
    whiteSpace: 'nowrap',
  },
  mLbl: {
    fontSize: '11px',
    lineHeight: '16px',
    color: colors.secondaryLabel,
  },
  mBar: {
    width: '22px',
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
    backgroundColor: colors.secondaryLabel,
  },
  mBarFillWidth: (width: string) => ({ width }),
  mBarWarn: { backgroundColor: colors.warning },
  mBarCrit: { backgroundColor: colors.destructive },

  toneWarn: { color: colors.warning },
  toneCrit: { color: colors.destructive },

  empty: {
    paddingBlock: space[1.5],
    paddingInline: '8px',
    fontSize: '12.5px',
    lineHeight: '18px',
    color: colors.secondaryLabel,
    userSelect: 'none',
  },

  floatingHoverCard: {
    position: 'fixed',
    zIndex: 61,
    pointerEvents: 'none',
  },
});

function renderItemIcon(item: SlashHubMenuItem): React.ReactNode {
  if (item.kind === 'role' && item.iconEmoji) {
    return (
      <span {...stylex.props(styles.emoji)} aria-hidden="true">
        {item.iconEmoji}
      </span>
    );
  }
  if (item.kind === 'agent') {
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
    github: <Github {...iconProps} />,
    gitlab: <GitLabIcon {...iconProps} />,
    'project-group': <Folders {...iconProps} />,
    'project-none': <CircleSlash2 {...iconProps} />,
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
    actions: <Ellipsis {...iconProps} />,
    info: <Info {...iconProps} />,
    'full-width': <MoveHorizontal {...iconProps} />,
    pin: <Pin {...iconProps} />,
    unpin: <PinOff {...iconProps} />,
    unread: <Mail {...iconProps} />,
    search: <Search {...iconProps} />,
    fork: <GitFork {...iconProps} />,
    share: <Share2 {...iconProps} />,
    image: <Image {...iconProps} />,
    link: <Link {...iconProps} />,
    'external-open': <FolderOpen {...iconProps} />,
    relation: <CornerLeftUp {...iconProps} />,
    trash: <Trash2 {...iconProps} />,
    settle: <CheckCircle2 {...iconProps} />,
    focus: <ArrowUpCircle {...iconProps} />,
    snooze: <AlarmClock {...iconProps} />,
    status: <CircleDot {...iconProps} />,
    parent: <GitBranchPlus {...iconProps} />,
    unlink: <Unlink {...iconProps} />,
    copy: <Copy {...iconProps} />,
    archive: <Archive {...iconProps} />,
    unarchive: <ArchiveRestore {...iconProps} />,
    rename: <Pencil {...iconProps} />,
    'ai-rename': <Wand2 {...iconProps} />,
    'auto-delivery': <Rocket {...iconProps} />,
    'power-wake': <Play {...iconProps} />,
    'power-sleep': <Moon {...iconProps} />,
    'power-stop': <Power {...iconProps} />,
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
  globalShortcutEnabled?: boolean;
};

export type DesktopSlashCommandHubHandle = {
  handleKeyDown: (event: React.KeyboardEvent<ComposerInputElement>) => boolean;
  syncSelection: () => void;
  openViaShortcut: () => boolean;
  isOpen: () => boolean;
};

function isComposerAcceptingGlobalSlash(element: ComposerInputElement | null): boolean {
  if (!element || !element.isConnected) return false;
  if (element.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  if (
    element instanceof HTMLTextAreaElement
      ? element.disabled || element.readOnly
      : element.hasAttribute('data-disabled') || element.getAttribute('aria-disabled') === 'true'
  ) {
    return false;
  }
  if (typeof element.checkVisibility === 'function') {
    return element.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true });
  }
  return true;
}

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
    globalShortcutEnabled = true,
  },
  forwardedRef
) {
  const { t } = useTranslation();

  const [caret, setCaret] = React.useState<number>(promptValue.length);
  const [activeScope, setActiveScope] = React.useState<SlashHubScope | null>(null);
  const [dismissedTriggerKey, setDismissedTriggerKey] = React.useState<string | null>(null);
  const [openedViaShortcut, setOpenedViaShortcut] = React.useState(false);
  const [whatsNewUnread, setWhatsNewUnread] = React.useState(
    () => SLASH_HUB_WHATS_NEW_ENABLED && isWhatsNewUnread()
  );

  const lastConfigUndoRef = React.useRef<{
    restore: () => void;
    expectedText: string;
  } | null>(null);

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

  const triggerMatch: SlashTriggerMatch | null = React.useMemo(() => {
    if (disabled) return null;
    return detectSlashHubTrigger(promptValue, caret, activeScope);
  }, [activeScope, caret, disabled, promptValue]);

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

  const parentScopeRef = React.useRef<SlashHubScope | null>(null);

  const enterScope = React.useCallback(
    (scope: SlashHubScope) => {
      if (!triggerMatch) return;
      parentScopeRef.current = effectiveScope;
      if (scope === 'whats-new' && whatsNewUnread) {
        markWhatsNewSeen();
        setWhatsNewUnread(false);
      }
      if (scope === 'usage') {
        void controller.usage?.onRefresh?.();
      }
      if (
        scope === 'fork' &&
        controller.surface === 'session' &&
        controller.sessionActions &&
        !controller.sessionActions.isArchived
      ) {
        controller.sessionActions.fork?.onPrepare?.();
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
    [applyRewrite, controller, effectiveScope, promptValue, triggerMatch, whatsNewUnread]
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
        t,
      }),
    [
      availableCommands,
      controller,
      effectiveQuery,
      effectiveScope,
      promptShortcutSource,
      t,
      triggerMatch?.hasBodyText,
      whatsNewUnread,
    ]
  );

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

  const defaultCandidateIndex = React.useMemo(() => {
    if (effectiveScope === null && effectiveQuery.length === 0) {
      const firstNormal = view.items.findIndex(
        (item) => !item.disabled && item.id !== 'cat:whats-new'
      );
      if (firstNormal !== -1) return firstNormal;
    }
    return view.items.findIndex((item) => !item.disabled);
  }, [effectiveQuery.length, effectiveScope, view.items]);

  const defaultHighlightIndex = React.useMemo(() => {
    if (defaultCandidateIndex === -1) return -1;
    const shouldHighlight = shouldDefaultHighlightSlashMatch({
      isMidSentence: triggerMatch?.isMidSentence ?? false,
      query: effectiveQuery,
      topMatchTier: view.topMatchTier,
      inSubScope: effectiveScope !== null,
    });
    return shouldHighlight ? defaultCandidateIndex : -1;
  }, [
    defaultCandidateIndex,
    effectiveQuery,
    effectiveScope,
    triggerMatch?.isMidSentence,
    view.topMatchTier,
  ]);

  const [highlightedIndex, setHighlightedIndex] = React.useState<number>(defaultHighlightIndex);

  React.useEffect(() => {
    setHighlightedIndex(defaultHighlightIndex);
  }, [defaultHighlightIndex, effectiveQuery, effectiveScope, open]);

  const highlightedItem =
    highlightedIndex >= 0 && highlightedIndex < view.items.length
      ? (view.items[highlightedIndex] ?? null)
      : null;

  const dismissWhatsNew = React.useCallback(() => {
    markWhatsNewSeen();
    setWhatsNewUnread(false);
  }, []);

  React.useEffect(() => {
    if (open && effectiveScope === 'whats-new' && whatsNewUnread) {
      dismissWhatsNew();
    }
  }, [dismissWhatsNew, effectiveScope, open, whatsNewUnread]);

  const executeItem = React.useCallback(
    (
      item: SlashHubMenuItem,
      options?: { keepInRoot?: boolean; finishMcp?: boolean; altMention?: boolean }
    ) => {
      if (!triggerMatch || item.disabled) return;

      if (options?.altMention && item.kind === 'role') {
        if (onInsertAgentRoleMention?.(item.roleItem, triggerMatch.triggerIndex, triggerMatch.replaceEnd)) {
          setActiveScope(null);
          setOpenedViaShortcut(false);
          return;
        }
      }

      if (item.kind === 'scope') {
        if (item.targetScope) enterScope(item.targetScope);
        return;
      }

      if (item.kind === 'whats-new-entry') {
        if (item.entry.ctaScope) {
          enterScope(item.entry.ctaScope);
        }
        return;
      }

      if (item.kind === 'command') {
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

      if (item.kind === 'prompt') {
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

      const isConfigMutation = Boolean(item.isConfigMutation);
      const keepOpenOnEnter =
        item.kind === 'toggle' ||
        item.kind === 'action' ||
        item.kind === 'option' ||
        item.kind === 'mcp-server' ||
        item.kind === 'mcp-preset'
          ? Boolean(item.keepOpenOnEnter)
          : false;
      const undoFn = isConfigMutation ? controller.captureUndoSnapshot?.() : undefined;

      if (item.kind === 'role') {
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

      if (keepOpenOnEnter && !options?.finishMcp && !options?.keepInRoot) {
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

      if (options?.keepInRoot && isConfigMutation) {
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
    const parentScope =
      parentScopeRef.current && parentScopeRef.current !== effectiveScope
        ? parentScopeRef.current
        : null;
    parentScopeRef.current = null;
    setActiveScope(parentScope);
    const replacement = parentScope
      ? `${triggerMatch.trigger}${getScopeSlashToken(parentScope)} `
      : triggerMatch.trigger;
    const { nextValue, nextCaret } = replaceSlashTriggerSpan(
      promptValue,
      triggerMatch.triggerIndex,
      triggerMatch.replaceEnd,
      replacement
    );
    applyRewrite(nextValue, nextCaret);
    return true;
  }, [applyRewrite, effectiveScope, promptValue, triggerMatch]);

  const handleEscape = React.useCallback(() => {
    if (!triggerMatch) return;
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
    const isFocused = Boolean(promptElement && promptElement.ownerDocument?.activeElement === promptElement);
    const insertAtStart = isFocused ? sel.start : currentText.length;
    const insertAtEnd = isFocused ? sel.end : currentText.length;
    const before = currentText.slice(0, insertAtStart);
    const after = currentText.slice(insertAtEnd);
    const needsLeadingSpace = before.length > 0 && !/\s$/.test(before);
    const inserted = needsLeadingSpace ? ' /' : '/';
    const nextValue = before + inserted + after;
    const nextCaret = before.length + inserted.length;
    promptElement?.focus({ preventScroll: true });
    setDismissedTriggerKey(null);
    setActiveScope(null);
    setOpenedViaShortcut(true);
    applyRewrite(nextValue, nextCaret);
    return true;
  }, [applyRewrite, disabled, promptElement, promptValue]);

  useCommand(
    {
      id: 'session.openSlashHub',
      title: t('commands.session.openSlashHub', 'Open Slash Command Hub'),
      category: 'Editor',
      keybindings: getCommandKeybindings('session.openSlashHub'),
      when: () => isComposerAcceptingGlobalSlash(promptElement),
      run: () => {
        openViaShortcut();
      },
    },
    !disabled && globalShortcutEnabled
  );

  const handleKeyDown = React.useCallback(
    (event: React.KeyboardEvent<ComposerInputElement>): boolean => {
      if (disabled || isImeComposingKeyboardEvent(event)) return false;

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
        return true;
      }

      if (event.key === 'Enter') {
        if (!highlightedItem || highlightedItem.disabled) {
          setDismissedTriggerKey(triggerKey);
          return false;
        }

        if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && highlightedItem.kind === 'role') {
          event.preventDefault();
          executeItem(highlightedItem, { altMention: true });
          return true;
        }

        if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
          if (effectiveScope === 'mcp') {
            event.preventDefault();
            executeItem(highlightedItem, { finishMcp: true });
            return true;
          }
          return false;
        }

        if (event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
          if ('isConfigMutation' in highlightedItem && highlightedItem.isConfigMutation) {
            event.preventDefault();
            executeItem(highlightedItem, { keepInRoot: true });
            return true;
          }
          return false;
        }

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
      openViaShortcut,
      isOpen: () => open,
    }),
    [handleKeyDown, open, openViaShortcut, syncSelection]
  );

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

  const hoverAgentOption =
    effectiveScope === 'agent' &&
    highlightedItem?.kind === 'agent' &&
    highlightedItem.agentOption.quotaSummary?.windows.length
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
                  item.machineOption.online &&
                  item.machineOption.resources != null;
                const isRoleExpanded =
                  item.kind === 'role' &&
                  isHighlighted &&
                  item.roleItem.selectable &&
                  item.roleItem.machineResources != null;
                const isTwoLine = isMachineWithResources || isRoleExpanded;
                const hasChevron =
                  (item.kind === 'scope' && !item.disabled && Boolean(item.targetScope)) ||
                  (item.kind === 'whats-new-entry' && Boolean(item.entry.ctaScope));

                const roleFiveHourSuffix =
                  isRoleExpanded && item.roleItem.quotaSummary?.fiveHour
                    ? `· ${t('sessions.usage.fiveHourShort', '5h')} ${Math.round(
                        item.roleItem.quotaSummary.fiveHour.usedPercent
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
                      {item.kind === 'scope' && item.unreadDot ? (
                        <span
                          {...stylex.props(styles.dotAccent)}
                          data-testid="whats-new-unread-dot"
                          aria-hidden="true"
                        />
                      ) : null}
                      {item.kind === 'scope' && item.dismissibleWhatsNew ? (
                        <button
                          type="button"
                          data-testid="whats-new-dismiss"
                          aria-label={t('slashHub.whatsNew.dismiss', "Dismiss What's New")}
                          title={t('slashHub.whatsNew.dismiss', "Dismiss What's New")}
                          {...stylex.props(styles.dismissBtn)}
                          onMouseDown={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                          }}
                          onClick={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            dismissWhatsNew();
                          }}
                        >
                          <X size={12} strokeWidth={1.8} aria-hidden="true" />
                        </button>
                      ) : null}
                      {item.weeklyQuota ? (
                        <AgentWeeklyQuotaChip
                          usedPercent={item.weeklyQuota.usedPercent}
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
                      {hasChevron ? (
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
                        {isMachineWithResources && item.machineOption.resources ? (
                          <MachineMicroBars
                            resources={item.machineOption.resources}
                            highlighted={isHighlighted}
                          />
                        ) : null}
                        {isRoleExpanded && item.roleItem.machineResources ? (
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
