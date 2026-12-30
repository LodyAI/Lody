import * as React from 'react';
import { createPortal } from 'react-dom';
import * as stylex from '@stylexjs/stylex';
import { Check, ChevronLeft, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { AcpCommandSummary, LodyMachinePresenceResources } from '@lody/shared';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { popup } from '@lody/ui/popup/popup.tokens.stylex';
import { corner, space, text } from '@lody/ui/tokens/scales.stylex';
import { themeColors } from '../../style/theme-colors.stylex';
import { AgentIcon } from '@/components/icons/agent-icon';
import {
  AgentQuotaHoverCard,
  AgentWeeklyQuotaChip,
} from '@/components/sessions/agent-quota-indicator';
import { summarizeMachineResources } from '@/components/shared/machine-resource-summary';
import type { MentionCategorySources } from '@/components/mentions/mention-registry';
import { scoreFuzzy } from '@/components/mentions/vscode-fuzzy-score';
import type { PreparedMention } from '@/ui/mention/index';
import {
  detectSlashHubTrigger,
  getScopeSlashToken,
  replaceSlashTriggerSpan,
  shouldOpenMidSentenceRootMatch,
  stripSlashTriggerSpan,
  type SlashHubScope,
  type SlashTriggerMatch,
} from '@/lib/slash-hub-trigger';
import { isImeComposingKeyboardEvent } from '@/lib/ime';
import {
  computeSlashHubUsageScores,
  readSlashHubUsage,
  recordSlashHubUsage,
} from '@/lib/slash-hub-usage';
import { toast } from '@/lib/toast';
import { observeResizeOnAnimationFrame } from '@/lib/resize-observer';
import { getTextDiff } from '@/ui/mention/mention-input-core';
import {
  getComposerSelection,
  getComposerText,
  setComposerSelection,
  type ComposerInputElement,
} from '@/ui/mention/composer-input';
import {
  invokeSlashHubScopeEnter,
  isSelectableSlashHubMenuItem,
  resolveSlashHubView,
  type NonEmptyReadonlyArray,
  type SelectableSlashHubEntry,
  type SelectableSlashHubMenuItem,
  type SlashHubMenuItem,
  type SlashHubViewResult,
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
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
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
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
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
    fontSize: text.subheadlineSize,
    lineHeight: '15px',
  },
  name: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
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
    fontSize: text.footnoteSize,
    lineHeight: text.subheadlineLeading,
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
    fontSize: text.captionSize,
    lineHeight: text.subheadlineLeading,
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

  rowSub: {
    paddingInlineStart: '23px',
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    height: '16px',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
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
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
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
    fontSize: text.footnoteSize,
    lineHeight: text.subheadlineLeading,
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
  const Icon = item.icon;
  return <Icon size={15} strokeWidth={1.7} aria-hidden="true" />;
}

function MicroBarStat({
  label,
  percent,
  tone,
  valueText,
}: {
  label: string;
  percent: number;
  tone: 'normal' | 'warning' | 'critical';
  valueText: string;
}) {
  return (
    <span {...stylex.props(styles.mStat)}>
      <span {...stylex.props(styles.mLbl)}>{label}</span>
      <span {...stylex.props(styles.mBar)} aria-hidden="true">
        <span
          {...stylex.props(
            styles.mBarFill,
            tone === 'warning' && styles.mBarWarn,
            tone === 'critical' && styles.mBarCrit,
            styles.mBarFillWidth(`${percent}%`)
          )}
        />
      </span>
      <span
        {...stylex.props(
          tone === 'warning' && styles.toneWarn,
          tone === 'critical' && styles.toneCrit
        )}
      >
        {valueText}
      </span>
    </span>
  );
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
  const summary = summarizeMachineResources(resources);

  return (
    <div {...stylex.props(styles.rowSub, highlighted && styles.rowSubHi)}>
      <MicroBarStat
        label="CPU"
        percent={summary.cpuPct}
        tone={summary.cpuTone}
        valueText={`${summary.cpuPct}%`}
      />
      <MicroBarStat
        label="RAM"
        percent={summary.memPct}
        tone={summary.memTone}
        valueText={summary.memText}
      />
      {summary.disk ? (
        <MicroBarStat
          label={t('chat.machineSelector.diskLabel', 'Disk')}
          percent={summary.disk.usedPct}
          tone={summary.disk.tone}
          valueText={`${summary.disk.freeText} ${t('chat.machineSelector.diskFreeSuffix', 'free')}`}
        />
      ) : null}
      {extraSuffix ? <span>{extraSuffix}</span> : null}
    </div>
  );
}

function slashMatchedRuns(
  label: string,
  rawQuery: string
): Array<{ text: string; matched: boolean }> | null {
  const query = rawQuery.trim();
  if (!query || !label) return null;
  const queryLower = query.toLowerCase();
  const fuzzyQuery = query.length === queryLower.length ? query : queryLower;
  const labelLower = label.toLowerCase();
  const fuzzyLabel = label.length === labelLower.length ? label : labelLower;
  const [score, positions] = scoreFuzzy(fuzzyLabel, fuzzyQuery, queryLower, true);
  if (score <= 0 || positions.length === 0) return null;
  const lit = new Set(positions);
  const runs: Array<{ text: string; matched: boolean }> = [];
  for (let index = 0; index < label.length; index += 1) {
    const matched = lit.has(index);
    const last = runs[runs.length - 1];
    if (last && last.matched === matched) last.text += label[index];
    else runs.push({ text: label[index] ?? '', matched });
  }
  return runs;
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
  const runs = query ? slashMatchedRuns(label, query) : null;
  if (!runs) {
    return <span {...stylex.props(styles.name, highlighted && styles.nameHi)}>{label}</span>;
  }
  return (
    <span {...stylex.props(styles.name, highlighted && styles.nameHi)}>
      {runs.map((run, index) => (
        <span
          key={index}
          data-slash-match={run.matched ? 'hit' : 'dim'}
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
  /** Reactive committed mention ranges from the composer (including pre-hydration persisted ranges). */
  committedMentionRanges?: ReadonlyArray<{ start: number; end: number }>;
  promptShortcutSource?: MentionCategorySources['promptShortcut'];
  onInsertAgentRoleMention?: (
    item: SlashHubRoleItem,
    replaceStart: number,
    replaceEnd: number
  ) => boolean;
  onInsertCommandMention?: (
    commandToken: string,
    replaceStart: number,
    replaceEnd: number
  ) => boolean;
  /** Writes a prepared Prompt body with its mention ranges; false falls back to plain text. */
  onInsertPreparedPrompt?: (
    prepared: PreparedMention,
    replaceStart: number,
    replaceEnd: number
  ) => boolean;
  /** Route plain text span rewrites through the editor's single undo transaction. */
  onReplaceRange?: (start: number, end: number, text: string) => boolean;
  /** Mirrors hub visibility so the composer input keeps `aria-expanded` in sync. */
  onOpenChange?: (open: boolean) => void;
  disabled?: boolean;
};

export type DesktopSlashCommandHubHandle = {
  handleKeyDown: (event: React.KeyboardEvent<ComposerInputElement>) => boolean;
  syncSelection: () => void;
  openViaShortcut: () => boolean;
  isOpen: () => boolean;
};

export type SlashHubHighlightOverride = {
  readonly contextKey: string;
  readonly itemId: string;
};

declare const SLASH_HUB_STATE_BRAND: unique symbol;

type BrandedSlashHubState<T> = T & { readonly [SLASH_HUB_STATE_BRAND]: true };

export type SlashHubStateDescriptor =
  | { readonly status: 'closed' }
  | {
      readonly status: 'open-selectable';
      readonly triggerMatch: SlashTriggerMatch;
      readonly triggerKey: string;
      readonly contextKey: string;
      readonly view: Extract<SlashHubViewResult, { hasSelectable: true }>;
      readonly highlighted: SelectableSlashHubEntry;
    }
  | {
      readonly status: 'open-empty';
      readonly triggerMatch: SlashTriggerMatch;
      readonly triggerKey: string;
      readonly contextKey: string;
      readonly view: Extract<SlashHubViewResult, { hasSelectable: false }>;
    };

/**
 * Branded so external callers can only obtain a `SlashHubState` through
 * `resolveSlashHubState`, guaranteeing `highlighted` is always drawn from
 * `view.selectableEntries` rather than fabricated out of bounds.
 */
export type SlashHubState =
  | BrandedSlashHubState<Extract<SlashHubStateDescriptor, { status: 'closed' }>>
  | BrandedSlashHubState<Extract<SlashHubStateDescriptor, { status: 'open-selectable' }>>
  | BrandedSlashHubState<Extract<SlashHubStateDescriptor, { status: 'open-empty' }>>;

function brandSlashHubState<T extends SlashHubStateDescriptor>(state: T): BrandedSlashHubState<T> {
  return state as BrandedSlashHubState<T>;
}

export function resolveSlashHubState({
  disabled,
  triggerMatch,
  triggerKey,
  dismissedTriggerKey,
  explicitScope,
  effectiveScope,
  effectiveQuery,
  view,
  highlightOverride,
}: {
  disabled: boolean;
  triggerMatch: SlashTriggerMatch | null;
  triggerKey: string | null;
  dismissedTriggerKey: string | null;
  /** Scope explicitly entered via the menu (null when only typed inline). */
  explicitScope: SlashHubScope | null;
  effectiveScope: SlashHubScope | null;
  effectiveQuery: string;
  view: SlashHubViewResult;
  highlightOverride: SlashHubHighlightOverride | null;
}): SlashHubState {
  if (disabled || !triggerMatch || !triggerKey || dismissedTriggerKey === triggerKey) {
    return brandSlashHubState({ status: 'closed' });
  }

  const contextKey = `${triggerKey}\0${effectiveScope ?? ''}\0${effectiveQuery}`;

  if (view.hasSelectable) {
    if (
      triggerMatch.isMidSentence &&
      effectiveScope === null &&
      effectiveQuery.trim().length > 0 &&
      !shouldOpenMidSentenceRootMatch(view.topMatchTier)
    ) {
      return brandSlashHubState({ status: 'closed' });
    }
    const [firstSelectable] = view.selectableEntries;
    const matchedOverride =
      highlightOverride?.contextKey === contextKey
        ? view.selectableEntries.find((entry) => entry.item.id === highlightOverride.itemId)
        : undefined;
    return brandSlashHubState({
      status: 'open-selectable',
      triggerMatch,
      triggerKey,
      contextKey,
      view,
      highlighted: matchedOverride ?? firstSelectable,
    });
  }

  // Inline-typed root or scope queries with zero matches, or mid-sentence root
  // queries that match only disabled items (e.g. `fix the script in /tmp`),
  // close immediately so ordinary prose and paths send on Enter.
  if (
    (explicitScope === null && effectiveQuery.length > 0 && view.items.length === 0) ||
    (triggerMatch.isMidSentence && effectiveScope === null && effectiveQuery.trim().length > 0)
  ) {
    return brandSlashHubState({ status: 'closed' });
  }

  return brandSlashHubState({
    status: 'open-empty',
    triggerMatch,
    triggerKey,
    contextKey,
    view,
  });
}

export function stepSlashHubHighlight(
  selectableEntries: NonEmptyReadonlyArray<SelectableSlashHubEntry>,
  current: SelectableSlashHubEntry,
  direction: 'next' | 'prev'
): SelectableSlashHubEntry {
  const pos = selectableEntries.findIndex((entry) => entry.item.id === current.item.id);
  if (pos === -1) {
    return direction === 'next'
      ? selectableEntries[0]
      : selectableEntries[selectableEntries.length - 1]!;
  }
  const nextPos =
    direction === 'next'
      ? (pos + 1) % selectableEntries.length
      : (pos - 1 + selectableEntries.length) % selectableEntries.length;
  return selectableEntries[nextPos] ?? selectableEntries[0];
}

const slashHubByElement = new WeakMap<
  ComposerInputElement,
  { canOpen: () => boolean; open: () => boolean }
>();

function isComposerAcceptingGlobalSlash(element: ComposerInputElement | null): boolean {
  if (!element || !element.isConnected) return false;
  if (typeof document !== 'undefined' && element.ownerDocument !== document) return false;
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

export function canOpenDesktopSlashHubForElement(element: ComposerInputElement | null): boolean {
  if (!isComposerAcceptingGlobalSlash(element)) return false;
  return Boolean(element && slashHubByElement.get(element)?.canOpen());
}

export function openDesktopSlashHubForElement(element: ComposerInputElement | null): boolean {
  if (!canOpenDesktopSlashHubForElement(element) || !element) return false;
  return slashHubByElement.get(element)?.open() ?? false;
}

function readCommittedMentionRanges(
  element: ComposerInputElement | null
): Array<{ start: number; end: number }> {
  if (!element || typeof element.querySelectorAll !== 'function') return [];
  const ranges: Array<{ start: number; end: number }> = [];
  for (const node of element.querySelectorAll<HTMLElement>(
    '[data-mention-start][data-mention-end]'
  )) {
    const start = Number(node.getAttribute('data-mention-start'));
    const end = Number(node.getAttribute('data-mention-end'));
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      ranges.push({ start, end });
    }
  }
  return ranges;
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
    committedMentionRanges,
    promptShortcutSource,
    onInsertAgentRoleMention,
    onInsertCommandMention,
    onInsertPreparedPrompt,
    onReplaceRange,
    onOpenChange,
    disabled = false,
  },
  forwardedRef
) {
  const { t } = useTranslation();

  const [caret, setCaret] = React.useState<number>(promptValue.length);
  const [activeScope, setActiveScope] = React.useState<SlashHubScope | null>(null);
  const [dismissedTriggerKey, setDismissedTriggerKey] = React.useState<string | null>(null);
  const [openedViaShortcut, setOpenedViaShortcut] = React.useState(false);
  const [highlightOverride, setHighlightOverride] =
    React.useState<SlashHubHighlightOverride | null>(null);

  const lastConfigUndoRef = React.useRef<{
    restore: () => void;
    expectedText: string;
  } | null>(null);
  const prepareAbortRef = React.useRef<AbortController | null>(null);

  const prevPromptValueRef = React.useRef(promptValue);
  React.useEffect(() => {
    if (prevPromptValueRef.current !== promptValue) {
      prevPromptValueRef.current = promptValue;
      prepareAbortRef.current?.abort();
      prepareAbortRef.current = null;
      if (lastConfigUndoRef.current && lastConfigUndoRef.current.expectedText !== promptValue) {
        lastConfigUndoRef.current = null;
      }
    }
  }, [promptValue]);

  React.useEffect(
    () => () => {
      prepareAbortRef.current?.abort();
      prepareAbortRef.current = null;
    },
    []
  );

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

  const blockedInlineTokens = React.useMemo(() => {
    const tokens = new Set<string>();
    for (const cmd of availableCommands ?? []) {
      const normalized = cmd.name.replace(/^\/+/, '').trim().toLowerCase();
      if (normalized) tokens.add(normalized);
    }
    return tokens;
  }, [availableCommands]);

  const triggerMatch: SlashTriggerMatch | null = React.useMemo(() => {
    if (disabled) return null;
    const blockedRanges = committedMentionRanges ?? readCommittedMentionRanges(promptElement);
    return detectSlashHubTrigger(promptValue, caret, activeScope, {
      blockedRanges,
      blockedInlineTokens,
    });
  }, [
    activeScope,
    blockedInlineTokens,
    caret,
    committedMentionRanges,
    disabled,
    promptElement,
    promptValue,
  ]);

  const scopeStackRef = React.useRef<SlashHubScope[]>([]);

  const triggerKey = triggerMatch ? `${triggerMatch.triggerIndex}:${triggerMatch.trigger}` : null;
  React.useEffect(() => {
    if (!triggerKey) {
      setDismissedTriggerKey(null);
      setActiveScope(null);
      setOpenedViaShortcut(false);
      scopeStackRef.current = [];
    } else if (dismissedTriggerKey && dismissedTriggerKey !== triggerKey) {
      setDismissedTriggerKey(null);
    }
  }, [dismissedTriggerKey, triggerKey]);

  const effectiveScope = triggerMatch?.inlineScope ?? activeScope;
  const effectiveQuery = triggerMatch?.query ?? '';

  const applyRewrite = React.useCallback(
    (nextValue: string, nextCaret: number) => {
      const currentText = promptElement ? getComposerText(promptElement) : promptValue;
      const diff = getTextDiff(currentText, nextValue);
      if (
        diff &&
        onReplaceRange?.(diff.start, diff.prevEnd, nextValue.slice(diff.start, diff.nextEnd))
      ) {
        setCaret(nextCaret);
        if (nextCaret !== diff.nextEnd) {
          pendingCaretRef.current = { value: nextValue, position: nextCaret };
        }
        return;
      }
      pendingCaretRef.current = { value: nextValue, position: nextCaret };
      setCaret(nextCaret);
      onPromptChange(nextValue);
    },
    [onPromptChange, onReplaceRange, promptElement, promptValue]
  );

  const enterScope = React.useCallback(
    (scope: SlashHubScope) => {
      if (!triggerMatch) return;
      if (effectiveScope && effectiveScope !== scope) {
        scopeStackRef.current.push(effectiveScope);
      }
      setActiveScope(scope);
      setHighlightOverride(null);
      const token = getScopeSlashToken(scope);
      const { nextValue, nextCaret } = replaceSlashTriggerSpan(
        promptValue,
        triggerMatch.triggerIndex,
        triggerMatch.replaceEnd,
        `${triggerMatch.trigger}${token} `
      );
      applyRewrite(nextValue, nextCaret);
    },
    [applyRewrite, effectiveScope, promptValue, triggerMatch]
  );

  // Read once per trigger: rows must not reshuffle under the pointer while the menu is open.
  const usageScores = React.useMemo(
    () => (triggerKey ? computeSlashHubUsageScores(readSlashHubUsage(), Date.now()) : undefined),
    [triggerKey]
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
        usageScores,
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
      usageScores,
    ]
  );

  const hubState = React.useMemo(
    () =>
      resolveSlashHubState({
        disabled,
        triggerMatch,
        triggerKey,
        dismissedTriggerKey,
        explicitScope: activeScope,
        effectiveScope,
        effectiveQuery,
        view,
        highlightOverride,
      }),
    [
      activeScope,
      disabled,
      dismissedTriggerKey,
      effectiveQuery,
      effectiveScope,
      highlightOverride,
      triggerKey,
      triggerMatch,
      view,
    ]
  );

  const open = hubState.status !== 'closed';
  const highlightedIndex =
    hubState.status === 'open-selectable' ? hubState.highlighted.index : null;
  const highlightedItem = hubState.status === 'open-selectable' ? hubState.highlighted.item : null;

  const onOpenChangeRef = React.useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const reportedOpenRef = React.useRef(false);

  React.useLayoutEffect(() => {
    if (reportedOpenRef.current !== open) {
      reportedOpenRef.current = open;
      onOpenChangeRef.current?.(open);
    }
    if (promptElement) {
      if (open) {
        promptElement.setAttribute('data-slash-hub-open', 'true');
      } else {
        promptElement.removeAttribute('data-slash-hub-open');
      }
    }
    return () => {
      promptElement?.removeAttribute('data-slash-hub-open');
    };
  }, [open, promptElement]);

  React.useLayoutEffect(() => {
    return () => {
      if (reportedOpenRef.current) {
        reportedOpenRef.current = false;
        onOpenChangeRef.current?.(false);
      }
    };
  }, []);

  React.useEffect(() => {
    if (hubState.status === 'closed') {
      setHighlightOverride(null);
    }
  }, [hubState.status]);

  const lastEnteredScopeKeyRef = React.useRef<string | null>(null);
  const controllerRef = React.useRef(controller);
  controllerRef.current = controller;
  React.useEffect(() => {
    if (!open || !effectiveScope) {
      lastEnteredScopeKeyRef.current = null;
      return;
    }
    const scopeKey = `${triggerKey ?? ''}:${effectiveScope}`;
    if (lastEnteredScopeKeyRef.current === scopeKey) return;
    lastEnteredScopeKeyRef.current = scopeKey;
    invokeSlashHubScopeEnter(effectiveScope, controllerRef.current);
  }, [effectiveScope, open, triggerKey]);

  const executeItem = React.useCallback(
    (
      item: SelectableSlashHubMenuItem,
      options?: { keepInRoot?: boolean; finishMcp?: boolean; altMention?: boolean }
    ) => {
      if (!triggerMatch) return;
      recordSlashHubUsage(item.id, Date.now());

      if (options?.altMention && item.kind === 'role') {
        if (
          onInsertAgentRoleMention?.(
            item.roleItem,
            triggerMatch.triggerIndex,
            triggerMatch.replaceEnd
          )
        ) {
          setActiveScope(null);
          setOpenedViaShortcut(false);
          setHighlightOverride(null);
          return;
        }
      }

      if (item.kind === 'scope') {
        enterScope(item.targetScope);
        return;
      }

      if (item.kind === 'command') {
        const token = item.commandSummary.name.replace(/^\/+/, '');
        setActiveScope(null);
        setOpenedViaShortcut(false);
        setHighlightOverride(null);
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
          prepareAbortRef.current?.abort();
          const controllerAbort = new AbortController();
          prepareAbortRef.current = controllerAbort;
          const capturedPrompt = promptValue;
          const capturedStart = triggerMatch.triggerIndex;
          const capturedEnd = triggerMatch.replaceEnd;
          void candidate
            .onPrepare({
              signal: controllerAbort.signal,
              generation: 1,
              text: capturedPrompt,
              start: capturedStart,
              end: capturedEnd,
            })
            .then((prepared) => {
              if (controllerAbort.signal.aborted || !prepared) return;
              if (prepareAbortRef.current === controllerAbort) {
                prepareAbortRef.current = null;
              }
              setActiveScope(null);
              setOpenedViaShortcut(false);
              setHighlightOverride(null);
              if (onInsertPreparedPrompt?.(prepared, capturedStart, capturedEnd)) return;
              const { nextValue, nextCaret } = replaceSlashTriggerSpan(
                capturedPrompt,
                capturedStart,
                capturedEnd,
                prepared.text
              );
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
        setHighlightOverride(null);
        applyRewrite(nextValue, nextCaret);
        return;
      }

      const isConfigMutation = Boolean(item.isConfigMutation);
      const keepOpenOnEnter = item.kind === 'action' ? Boolean(item.keepOpenOnEnter) : false;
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
        item.onExecute();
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
        setHighlightOverride(null);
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
      setHighlightOverride(null);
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
      onInsertPreparedPrompt,
      promptValue,
      t,
      triggerMatch,
    ]
  );

  const navigateBackToRoot = React.useCallback(() => {
    if (!triggerMatch || effectiveScope === null) return false;
    let parentScope: SlashHubScope | null = null;
    while (scopeStackRef.current.length > 0) {
      const candidate = scopeStackRef.current.pop() ?? null;
      if (candidate && candidate !== effectiveScope) {
        parentScope = candidate;
        break;
      }
    }
    setActiveScope(parentScope);
    setHighlightOverride(null);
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
    setHighlightOverride(null);
    // Strip only menu-inserted tokens (`/model `, shortcut-inserted `/`) when
    // the user hasn't typed a query; never delete typed message text on dismiss.
    if (effectiveQuery === '' && (activeScope !== null || openedViaShortcut)) {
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
    setActiveScope(null);
    setOpenedViaShortcut(false);
    setDismissedTriggerKey(triggerKey);
  }, [
    activeScope,
    applyRewrite,
    effectiveQuery,
    openedViaShortcut,
    promptValue,
    triggerKey,
    triggerMatch,
  ]);

  const moveHighlight = React.useCallback(
    (direction: 'next' | 'prev') => {
      if (hubState.status !== 'open-selectable') return;
      const next = stepSlashHubHighlight(
        hubState.view.selectableEntries,
        hubState.highlighted,
        direction
      );
      setHighlightOverride({ contextKey: hubState.contextKey, itemId: next.item.id });
    },
    [hubState]
  );

  const openViaShortcut = React.useCallback(() => {
    if (disabled) return false;
    const currentText = promptElement ? getComposerText(promptElement) : promptValue;
    const sel = promptElement
      ? getComposerSelection(promptElement)
      : { start: currentText.length, end: currentText.length };
    const isFocused = Boolean(
      promptElement && promptElement.ownerDocument?.activeElement === promptElement
    );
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
    setHighlightOverride(null);
    applyRewrite(nextValue, nextCaret);
    return true;
  }, [applyRewrite, disabled, promptElement, promptValue]);

  React.useLayoutEffect(() => {
    if (!promptElement) return undefined;
    const entry = {
      canOpen: () => !disabled,
      open: openViaShortcut,
    };
    slashHubByElement.set(promptElement, entry);
    return () => {
      if (slashHubByElement.get(promptElement) === entry) {
        slashHubByElement.delete(promptElement);
      }
    };
  }, [disabled, openViaShortcut, promptElement]);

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

      if (hubState.status === 'closed') return false;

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
        hubState.status === 'open-selectable' &&
        hubState.highlighted.item.kind === 'scope'
      ) {
        event.preventDefault();
        enterScope(hubState.highlighted.item.targetScope);
        return true;
      }

      if (
        event.key === 'Tab' &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        event.preventDefault();
        if (hubState.status !== 'open-selectable') return true;
        const activeItem = hubState.highlighted.item;
        if (activeItem.kind === 'scope') {
          enterScope(activeItem.targetScope);
          return true;
        }
        if (activeItem.kind === 'command') {
          const token = activeItem.commandSummary.name.replace(/^\/+/, '');
          const { nextValue, nextCaret } = replaceSlashTriggerSpan(
            promptValue,
            hubState.triggerMatch.triggerIndex,
            hubState.triggerMatch.replaceEnd,
            `/${token} `
          );
          setActiveScope(null);
          setHighlightOverride(null);
          applyRewrite(nextValue, nextCaret);
          return true;
        }
        return true;
      }

      if (event.key === 'Enter') {
        if (event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
          if (
            hubState.status === 'open-selectable' &&
            'isConfigMutation' in hubState.highlighted.item &&
            hubState.highlighted.item.isConfigMutation
          ) {
            event.preventDefault();
            executeItem(hubState.highlighted.item, { keepInRoot: true });
            return true;
          }
          return false;
        }

        event.preventDefault();

        if (hubState.status === 'open-empty') {
          return true;
        }

        const activeItem = hubState.highlighted.item;

        if (
          event.altKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.shiftKey &&
          activeItem.kind === 'role'
        ) {
          executeItem(activeItem, { altMention: true });
          return true;
        }

        if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
          executeItem(activeItem, effectiveScope === 'mcp' ? { finishMcp: true } : undefined);
          return true;
        }

        if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
          executeItem(activeItem);
          return true;
        }

        return true;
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
      hubState,
      moveHighlight,
      navigateBackToRoot,
      open,
      openViaShortcut,
      promptValue,
      t,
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
    const frame =
      promptElement?.closest<HTMLElement>('[data-mention-frame]') ??
      promptElement?.parentElement ??
      promptElement;
    const onRelayout = () => measureFrame();
    const cleanupFrameObserver = frame
      ? observeResizeOnAnimationFrame(frame, onRelayout)
      : undefined;
    window.addEventListener('resize', onRelayout);
    window.addEventListener('scroll', onRelayout, true);
    window.visualViewport?.addEventListener('resize', onRelayout);
    window.visualViewport?.addEventListener('scroll', onRelayout);
    return () => {
      cleanupFrameObserver?.();
      window.removeEventListener('resize', onRelayout);
      window.removeEventListener('scroll', onRelayout, true);
      window.visualViewport?.removeEventListener('resize', onRelayout);
      window.visualViewport?.removeEventListener('scroll', onRelayout);
    };
  }, [measureFrame, open, promptElement, view.items.length, effectiveScope]);

  React.useEffect(() => {
    if (!open) return undefined;
    const dismissWithoutTextEdit = () => {
      setHighlightOverride(null);
      setActiveScope(null);
      setOpenedViaShortcut(false);
      setDismissedTriggerKey(triggerKey);
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target)) return;
      if (promptElement?.contains(target)) return;
      handleEscape();
    };
    let effectActive = true;
    const onFocusOut = (event: Event) => {
      const nextTarget =
        event instanceof FocusEvent && event.relatedTarget instanceof Node
          ? event.relatedTarget
          : null;
      if (
        nextTarget &&
        (menuRef.current?.contains(nextTarget) || promptElement?.contains(nextTarget))
      ) {
        return;
      }
      queueMicrotask(() => {
        if (!effectActive) return;
        const active = promptElement?.ownerDocument?.activeElement;
        if (active && (menuRef.current?.contains(active) || promptElement?.contains(active))) {
          return;
        }
        dismissWithoutTextEdit();
      });
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    promptElement?.addEventListener('focusout', onFocusOut);
    return () => {
      effectActive = false;
      document.removeEventListener('pointerdown', onPointerDown, true);
      promptElement?.removeEventListener('focusout', onFocusOut);
    };
  }, [handleEscape, open, promptElement, triggerKey]);

  const updateFadeMask = React.useCallback(() => {
    const el = scrollRef.current;
    if (!el) {
      setHasBottomFade(false);
      return;
    }
    setHasBottomFade(
      el.scrollHeight > el.clientHeight + 2 && el.scrollTop + el.clientHeight < el.scrollHeight - 2
    );
  }, []);

  React.useLayoutEffect(() => {
    if (!open) return;
    updateFadeMask();
    const el = scrollRef.current;
    if (!el || highlightedIndex === null) return;
    const row = el.querySelector<HTMLElement>(`[data-slash-index="${highlightedIndex}"]`);
    row?.scrollIntoView?.({ block: 'nearest' });
  }, [highlightedIndex, open, updateFadeMask, view.items.length, effectiveScope]);

  if (hubState.status === 'closed' || typeof document === 'undefined') return null;

  const portalTarget =
    promptElement?.closest<HTMLElement>('[data-lody-dialog-content]') ?? document.body;

  const openAbove =
    !frameBox || frameBox.roomAbove >= 140 || frameBox.roomAbove >= frameBox.roomBelow;
  const maxListHeight = frameBox
    ? Math.max(
        96,
        Math.min(MENU_MAX_HEIGHT_PX, (openAbove ? frameBox.roomAbove : frameBox.roomBelow) - 44)
      )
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
          const fitsRight =
            frameBox.left + frameBox.width + HOVER_CARD_GAP_PX + HOVER_CARD_WIDTH_PX <=
            vw - VIEWPORT_PADDING_PX;
          const left = fitsRight
            ? frameBox.left + frameBox.width + HOVER_CARD_GAP_PX
            : Math.max(
                VIEWPORT_PADDING_PX,
                frameBox.left - HOVER_CARD_WIDTH_PX - HOVER_CARD_GAP_PX
              );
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
            {hubState.view.items.length === 0 ? (
              <div {...stylex.props(styles.empty)}>
                {t('slashHub.empty', 'No matching options')}
              </div>
            ) : (
              hubState.view.items.map((item, index) => {
                const isHighlighted =
                  hubState.status === 'open-selectable' && index === hubState.highlighted.index;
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
                const hasChevron = item.kind === 'scope' && !item.disabled;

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
                      if (
                        hubState.status === 'open-selectable' &&
                        isSelectableSlashHubMenuItem(item)
                      ) {
                        setHighlightOverride({
                          contextKey: hubState.contextKey,
                          itemId: item.id,
                        });
                      }
                    }}
                    onClick={() => {
                      if (isSelectableSlashHubMenuItem(item)) executeItem(item);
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
