import { type ReactNode, useId, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Trash2 } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { botModeFeatureEnabledAtom } from '@/atoms/settings';
import { SettingsPageActions, SettingsPageLead } from './settings-page-header';
import { colors } from '@lody/ui/tokens/colors.stylex';
import {
  corner,
  duration,
  ease,
  focus,
  radius,
  space,
  text as uiText,
} from '@lody/ui/tokens/scales.stylex';
import {
  globalShortcutBindingHasModifier,
  type GlobalShortcutBinding,
  type GlobalShortcutId,
  type GlobalShortcutSetError,
  type SetGlobalShortcutResult,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Kbd as KbdPrimitive, KbdGroup } from '@lody/ui/kbd';
import {
  canonicalizeBinding,
  commands,
  formatKeyBinding,
  formatKeyParts,
  getRuntime,
  GLOBAL_SHORTCUTS,
  useCommands,
  useKeyCapture,
  type Command,
  type CommandCategory,
} from '@/lib/commands';
import { useGlobalShortcuts } from '@/hooks/use-global-shortcuts';
import { Kbd } from '@/components/commands/kbd';
import { CompactSection } from './compact-layout';
import { SettingsInfo } from './settings-info';
import { settingsSurface as surface } from './surface';

const CATEGORY_ORDER: CommandCategory[] = [
  'Navigation',
  'Session',
  'Editor',
  'View',
  'Workspace',
  'Help',
  'Other',
];

const WIDE = '@media (min-width: 640px)';
const FINE_HOVER = '@media (hover: hover) and (pointer: fine)';
const REDUCED_MOTION = '@media (prefers-reduced-motion: reduce)';

const pulse = stylex.keyframes({
  '0%': { opacity: 1 },
  '50%': { opacity: 0.35 },
  '100%': { opacity: 1 },
});

const styles = stylex.create({
  list: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
  },
  rangeGroup: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    overflow: 'hidden',
  },
  error: { color: colors.destructive },
  /**
   * Row shell sits inset 6px from the bled card edge (`-16px + 6px = -10px`)
   * with 10px inner inline padding, so labels start at `0px` and the right
   * action column ends flush at `W` (matching the section dividers and the
   * header's `Reset all` button) with symmetric 10px hover-pill margins on
   * both sides.
   */
  rowShell: {
    position: 'relative',
    minWidth: 0,
    marginInline: '6px',
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: {
      default: 'transparent',
      [FINE_HOVER]: {
        ':hover': `color-mix(in oklab, transparent, ${colors.label} 4%)`,
      },
    },
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  rowShellRecording: {
    backgroundColor: {
      default: `color-mix(in oklab, transparent, ${colors.label} 2.5%)`,
      [FINE_HOVER]: {
        ':hover': `color-mix(in oklab, transparent, ${colors.label} 2.5%)`,
      },
    },
  },
  /**
   * Expanded sub-rows keep the exact same `6px` right margin as top-level rows
   * so their hover pill, keycap rail, and 24px trailing trash slot share one
   * identical right-side grid with every top-level row.
   */
  nestedRowShell: {
    marginInlineStart: '30px',
    marginInlineEnd: '6px',
  },
  /** Quiet inset hairline; aligns pixel-for-pixel with section dividers and fades on hover. */
  hairline: {
    position: 'absolute',
    insetBlockStart: 0,
    insetInline: '10px',
    height: '1px',
    pointerEvents: 'none',
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 5%)`,
    opacity: {
      default: 1,
      [stylex.when.ancestor(':hover')]: 0,
    },
    transitionProperty: 'opacity',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  nestedHairline: {
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 4.5%)`,
  },
  hairlineHidden: {
    opacity: 0,
  },
  /** Composed directly with `surface.row` so padding overrides are deterministic in StyleX. */
  rowBody: {
    paddingInline: '10px',
  },
  rowCompact: {
    minHeight: '40px',
    paddingBlock: space[1.5],
  },
  rowWithHelper: {
    minHeight: '46px',
    paddingBlock: space[2],
  },
  nestedRowCompact: {
    minHeight: '36px',
    paddingBlock: space[1],
  },
  nestedRowWithHelper: {
    minHeight: '44px',
    paddingBlock: space[1.5],
  },
  /** Range-specific overrides layered on top of `surface.linkRow`. */
  rangeTrigger: {
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: 'transparent',
    touchAction: 'manipulation',
  },
  labelLine: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
  },
  rangeLabelLine: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
  },
  tabular: {
    fontVariantNumeric: 'tabular-nums',
  },
  block: {
    display: 'block',
  },
  /** Expanded children sit under one quiet vertical guide rail aligned to the parent copy. */
  nestedPanel: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    paddingBottom: space[1],
  },
  nestedRail: {
    position: 'absolute',
    insetInlineStart: '24px',
    insetBlockStart: space[1],
    insetBlockEnd: '12px',
    width: '1px',
    pointerEvents: 'none',
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 9%)`,
  },
  /**
   * Shared right-side column grid across every row (top-level, nested, range, global):
   *   [shortcutSlot (right-aligned)] — 8px — [actionSlot (fixed 24px)]
   *
   * Every keycap, Unbound chip, active capture slot, and range summary locks to
   * the exact same right X coordinate; editable rows place `Trash2` (14px) in the
   * 24px trailing slot while the range row keeps it as an empty spacer so its
   * inline `ChevronRight` stays beside the title without shifting `⌘ 1–9`.
   */
  controls: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
  },
  shortcutSlot: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: { default: 'flex-start', [WIDE]: 'flex-end' },
    minHeight: '24px',
    flexShrink: 0,
  },
  actionSlot: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    flexShrink: 0,
  },
  /**
   * Interactive keycap hit area for bound shortcuts. Keeps only 4px concentric
   * hover halo around the 20px `<Kbd>` chips and pulls its right edge back by
   * `-4px` so the visible keycap aligns flush with Unbound, Recording, and
   * Switch to Session 1–9 caps with zero dead padding gap.
   */
  keyTrigger: {
    boxSizing: 'border-box',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    height: '26px',
    margin: 0,
    marginInlineEnd: { default: 0, [WIDE]: '-4px' },
    paddingInline: '4px',
    paddingBlock: 0,
    borderWidth: 0,
    borderStyle: 'none',
    borderRadius: '6px',
    cornerShape: corner.round,
    backgroundColor: {
      default: 'transparent',
      [FINE_HOVER]: {
        ':hover': colors.hoverFill,
      },
    },
    color: 'inherit',
    fontFamily: 'inherit',
    cursor: 'pointer',
    outlineStyle: 'none',
    touchAction: 'manipulation',
    boxShadow: {
      default: 'none',
      ':focus-visible': `0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    transitionProperty: 'background-color, box-shadow',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  /**
   * Mutes `<Kbd>` for an empty/unbound key slot so it belongs natively to the
   * keycap column (same 20px borderless chip material, zero button chrome) while
   * reading quietly one step below bound shortcuts.
   */
  unboundKeycap: {
    display: 'inline-flex',
    alignItems: 'center',
    opacity: {
      default: 0.52,
      [stylex.when.ancestor(':hover')]: 0.85,
      [stylex.when.ancestor(':focus-within')]: 0.85,
    },
    transitionProperty: 'opacity',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  /**
   * Active keycap capture chip: same compact geometry and `radius.mini` corners as
   * `<Kbd>` (22px idle, 24px with live keycaps), lit by a crisp 1.5px `accent` ring
   * over a clean surface tint (`RULES.md`: `accent` marks the active state the eye
   * should find). Zero button shadow or muddy gray border.
   */
  recordingSlot: {
    boxSizing: 'border-box',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[1.5],
    height: '22px',
    margin: 0,
    paddingInline: space[2],
    paddingBlock: 0,
    borderWidth: 0,
    borderStyle: 'none',
    borderRadius: radius.mini,
    cornerShape: corner.round,
    backgroundColor: {
      default: `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.accent} 6%)`,
      [FINE_HOVER]: {
        ':hover': `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.accent} 10%)`,
      },
    },
    boxShadow: `inset 0 0 0 1.5px ${colors.accent}`,
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    fontWeight: 500,
    letterSpacing: uiText.controlTracking,
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    outlineStyle: 'none',
    touchAction: 'manipulation',
    transitionProperty: 'background-color, box-shadow',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  recordingSlotWithPreview: {
    height: '24px',
    paddingInline: space[1],
  },
  /** Compact summary text on the collapsed range row when individual 1–9 slots are customized. */
  customRangeSummary: {
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    fontWeight: 500,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  helperWithAction: {
    display: 'inline-flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    gap: space[1.5],
  },
  helperSep: {
    color: colors.tertiaryLabel,
    userSelect: 'none',
  },
  inlineResetButton: {
    margin: 0,
    padding: 0,
    borderWidth: 0,
    borderStyle: 'none',
    backgroundColor: 'transparent',
    fontFamily: 'inherit',
    fontSize: 'inherit',
    lineHeight: 'inherit',
    fontWeight: 500,
    color: {
      default: colors.secondaryLabel,
      ':hover': colors.label,
      ':focus-visible': colors.label,
    },
    textDecoration: {
      default: 'none',
      ':hover': 'underline',
      ':focus-visible': 'underline',
    },
    textUnderlineOffset: '2px',
    cursor: 'pointer',
    outlineStyle: 'none',
    borderRadius: '3px',
    boxShadow: {
      default: 'none',
      ':focus-visible': `0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    transitionProperty: 'color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  expandChevron: {
    width: '14px',
    height: '14px',
    flexShrink: 0,
    color: {
      default: colors.tertiaryLabel,
      [stylex.when.ancestor(':hover')]: colors.secondaryLabel,
      [stylex.when.ancestor(':focus-within')]: colors.secondaryLabel,
    },
    transform: 'rotate(0deg)',
    transitionProperty: 'transform, color',
    transitionDuration: { default: duration.fast, [REDUCED_MOTION]: '0ms' },
    transitionTimingFunction: ease.standard,
  },
  expandChevronOpen: {
    color: colors.secondaryLabel,
    transform: 'rotate(90deg)',
  },
  /**
   * Unbinding is the row's secondary action, so it waits for pointer or keyboard
   * focus on hover-capable devices while staying visible on touch-only devices.
   */
  reveal: {
    opacity: {
      default: 0,
      [stylex.when.ancestor(':hover')]: 1,
      [stylex.when.ancestor(':focus-within')]: 1,
      '@media (hover: none)': 1,
    },
    pointerEvents: {
      default: 'none',
      [stylex.when.ancestor(':hover')]: 'auto',
      [stylex.when.ancestor(':focus-within')]: 'auto',
      '@media (hover: none)': 'auto',
    },
    transitionProperty: 'opacity',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  /** Sized to 14px so Trash2 matches the optical weight of the inline disclosure chevron. */
  trashGlyph: {
    width: '14px',
    height: '14px',
  },
  /** The capture is live, so its mark is the accent, and it breathes while it listens. */
  recordingDot: {
    width: '5px',
    height: '5px',
    flexShrink: 0,
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.accent,
    animationName: { default: pulse, [REDUCED_MOTION]: 'none' },
    animationDuration: '1.8s',
    animationTimingFunction: 'cubic-bezier(0.4, 0, 0.6, 1)',
    animationIterationCount: 'infinite',
  },
});

const SESSION_SWITCH_ID_RE = /^session\.switchToVisible([1-9])$/;

function bindingsEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return a === b;
  const canonicalA = canonicalizeBinding(a);
  const canonicalB = canonicalizeBinding(b);
  return canonicalA !== null && canonicalB !== null ? canonicalA === canonicalB : a === b;
}

type ShortcutCategoryEntry =
  | { kind: 'single'; command: Command }
  | { kind: 'session-range'; commands: Command[]; digits: number[] };

/**
 * Collapses the repetitive `session.switchToVisible1..9` commands into a single
 * scannable range entry while preserving their original position in the category.
 */
function collapseSessionSwitchCommands(items: readonly Command[]): ShortcutCategoryEntry[] {
  const switchSlots: Array<{ command: Command; digit: number }> = [];
  for (const cmd of items) {
    const match = SESSION_SWITCH_ID_RE.exec(cmd.id);
    if (match) {
      switchSlots.push({ command: cmd, digit: Number(match[1]) });
    }
  }
  if (switchSlots.length < 2) {
    return items.map((command) => ({ kind: 'single', command }));
  }
  switchSlots.sort((a, b) => a.digit - b.digit);
  const groupedIds = new Set(switchSlots.map((slot) => slot.command.id));
  const entries: ShortcutCategoryEntry[] = [];
  let insertedGroup = false;
  for (const cmd of items) {
    if (groupedIds.has(cmd.id)) {
      if (!insertedGroup) {
        entries.push({
          kind: 'session-range',
          commands: switchSlots.map((slot) => slot.command),
          digits: switchSlots.map((slot) => slot.digit),
        });
        insertedGroup = true;
      }
      continue;
    }
    entries.push({ kind: 'single', command: cmd });
  }
  return entries;
}

export function KeyboardShortcutsSetting() {
  const { t } = useTranslation();
  const botModeEnabled = useAtomValue(botModeFeatureEnabledAtom);
  const all = useCommands();

  const grouped = useMemo(() => {
    const groups = new Map<CommandCategory, Command[]>();
    for (const cmd of all) {
      if (cmd.hidden) continue;
      if (cmd.id === 'inbox.toggle' && !botModeEnabled) continue;
      const cat = cmd.category ?? 'Other';
      const list = groups.get(cat);
      if (list) list.push(cmd);
      else groups.set(cat, [cmd]);
    }
    return [...groups.entries()].sort(
      ([a], [b]) => CATEGORY_ORDER.indexOf(a) - CATEGORY_ORDER.indexOf(b)
    );
  }, [all, botModeEnabled]);

  const anyOverridden = useMemo(() => all.some((cmd) => commands.hasUserOverride(cmd.id)), [all]);

  // Global (OS-level) shortcuts are registered in the Electron main process and only
  // exist on the desktop app — hide the section entirely on web/mobile.
  const showGlobalShortcuts = getRuntime() === 'electron' && GLOBAL_SHORTCUTS.length > 0;
  const { shortcuts: globalBindings, setBinding: setGlobalBinding } = useGlobalShortcuts();

  const handleResetAll = () => {
    commands.resetAllUserKeybindings();
  };

  // A combo that matches an OS global shortcut can't be bound to an in-app command —
  // surface which global shortcut occupies it so recording rejects it instead of saving.
  const findGlobalConflictTitle = (binding: string): string | null => {
    const canonical = canonicalizeBinding(binding);
    if (!canonical) return null;
    const hit = globalBindings.find(
      (entry: GlobalShortcutBinding) =>
        entry.binding !== null && canonicalizeBinding(entry.binding) === canonical
    );
    if (!hit) return null;
    const mirror = GLOBAL_SHORTCUTS.find((shortcut) => shortcut.id === hit.id);
    return mirror ? t(mirror.titleKey, { defaultValue: mirror.defaultTitle }) : hit.id;
  };

  return (
    <div {...stylex.props(surface.container)}>
      <SettingsPageLead>{t('settings.keyboardShortcuts.description')}</SettingsPageLead>
      <SettingsPageActions>
        <Button variant="secondary" size="small" disabled={!anyOverridden} onClick={handleResetAll}>
          {t('settings.keyboardShortcuts.resetAll')}
        </Button>
      </SettingsPageActions>

      {grouped.length === 0 && (
        <CompactSection>
          <p {...stylex.props(surface.cardNote)}>{t('settings.keyboardShortcuts.empty')}</p>
        </CompactSection>
      )}

      {grouped.map(([category, items]) => {
        const entries = collapseSessionSwitchCommands(items);
        return (
          <CompactSection
            key={category}
            title={t(`settings.keyboardShortcuts.category.${category}`, { defaultValue: category })}
          >
            <div {...stylex.props(styles.list)}>
              {entries.map((entry, index) =>
                entry.kind === 'session-range' ? (
                  <SessionSwitchRangeRow
                    key="session.switchToVisibleRange"
                    commands={entry.commands}
                    digits={entry.digits}
                    ruled={index > 0}
                    findGlobalConflictTitle={findGlobalConflictTitle}
                  />
                ) : (
                  <ShortcutRow
                    key={entry.command.id}
                    command={entry.command}
                    ruled={index > 0}
                    findGlobalConflictTitle={findGlobalConflictTitle}
                  />
                )
              )}
            </div>
          </CompactSection>
        );
      })}

      {showGlobalShortcuts && (
        <CompactSection title={t('settings.keyboardShortcuts.globalSection')}>
          <div {...stylex.props(styles.list)}>
            {GLOBAL_SHORTCUTS.map((shortcut, index) => {
              const live = globalBindings.find((entry) => entry.id === shortcut.id);
              return (
                <GlobalShortcutRow
                  key={shortcut.id}
                  id={shortcut.id}
                  label={t(shortcut.titleKey, shortcut.defaultTitle)}
                  binding={live ? live.binding : shortcut.binding}
                  defaultBinding={live ? live.defaultBinding : shortcut.binding}
                  ruled={index > 0}
                  onSet={setGlobalBinding}
                />
              );
            })}
          </div>
        </CompactSection>
      )}
    </div>
  );
}

function ShortcutRowFrame({
  label,
  helper,
  info,
  ruled,
  nested = false,
  recording = false,
  tabular = false,
  children,
}: {
  label: string;
  helper?: ReactNode;
  info?: ReactNode;
  ruled: boolean;
  nested?: boolean;
  recording?: boolean;
  tabular?: boolean;
  children: ReactNode;
}) {
  const hasHelper = helper != null;

  return (
    <div
      {...stylex.props(
        stylex.defaultMarker(),
        styles.rowShell,
        recording && styles.rowShellRecording,
        nested && styles.nestedRowShell
      )}
    >
      {ruled ? (
        <span
          aria-hidden="true"
          {...stylex.props(
            styles.hairline,
            nested && styles.nestedHairline,
            recording && styles.hairlineHidden
          )}
        />
      ) : null}
      <div
        data-shortcut-row=""
        {...stylex.props(
          surface.row,
          styles.rowBody,
          !nested && !hasHelper && styles.rowCompact,
          !nested && hasHelper && styles.rowWithHelper,
          nested && !hasHelper && styles.nestedRowCompact,
          nested && hasHelper && styles.nestedRowWithHelper
        )}
      >
        <div {...stylex.props(surface.rowText, hasHelper && surface.rowTextCapped)}>
          <div {...stylex.props(styles.labelLine)}>
            <p {...stylex.props(surface.rowLabel, tabular && styles.tabular)}>{label}</p>
            {info != null ? <SettingsInfo label={label}>{info}</SettingsInfo> : null}
          </div>
          {hasHelper ? <p {...stylex.props(surface.rowHelper, styles.tabular)}>{helper}</p> : null}
        </div>
        <div {...stylex.props(surface.rowControl)}>{children}</div>
      </div>
    </div>
  );
}

function SessionSwitchRangeRow({
  commands: rangeCommands,
  digits,
  ruled,
  findGlobalConflictTitle,
}: {
  commands: readonly Command[];
  digits: readonly number[];
  ruled: boolean;
  findGlobalConflictTitle: (binding: string) => string | null;
}) {
  const { t } = useTranslation();
  const panelId = useId();
  const overriddenCount = rangeCommands.reduce(
    (count, cmd) => (commands.hasUserOverride(cmd.id) ? count + 1 : count),
    0
  );
  const [expanded, setExpanded] = useState(overriddenCount > 0);
  const firstDigit = digits[0] ?? 1;
  const lastDigit = digits[digits.length - 1] ?? 9;
  const rangeLabel = `${firstDigit}–${lastDigit}`;

  // Derive the shared prefix (e.g. `⌘` or `Ctrl`) when all slots follow `<prefix>+<digit>`.
  const firstBinding = commands.getKeybindingsFor(rangeCommands[0]!.id)[0] ?? null;
  const firstParts = firstBinding ? formatKeyParts(firstBinding) : [];
  const prefixParts =
    firstParts.length > 0 && firstParts[firstParts.length - 1] === String(firstDigit)
      ? firstParts.slice(0, -1)
      : null;
  const isUniformRange =
    prefixParts !== null &&
    rangeCommands.every((cmd, idx) => {
      const binding = commands.getKeybindingsFor(cmd.id)[0];
      if (!binding) return false;
      const parts = formatKeyParts(binding);
      return (
        parts.length === prefixParts.length + 1 &&
        parts[parts.length - 1] === String(digits[idx]) &&
        prefixParts.every((part, partIdx) => parts[partIdx] === part)
      );
    });
  const allUnbound = rangeCommands.every((cmd) => commands.getKeybindingsFor(cmd.id).length === 0);

  const rangeTitle = t('settings.keyboardShortcuts.switchToSessionRange', {
    defaultValue: 'Switch to Session {{range}}',
    range: rangeLabel,
  });
  const toggleLabel = expanded
    ? t('settings.keyboardShortcuts.collapseSessionRange', 'Hide individual session shortcuts')
    : t('settings.keyboardShortcuts.expandSessionRange', 'Show individual session shortcuts');
  const customCountLabel =
    overriddenCount > 0
      ? t('settings.keyboardShortcuts.customRangeCount', {
          count: overriddenCount,
          defaultValue: '{{count}} customized',
        })
      : null;
  // Uniform customized range (e.g. all 9 rebound to ⌥ 1–9) keeps the keycaps on the
  // right and surfaces the override count quietly below; mixed overrides surface the
  // count cleanly in the right slot so the collapsed row stays a crisp single line.
  const helper = isUniformRange && customCountLabel ? customCountLabel : undefined;
  const hasHelper = helper != null;

  let rangeSummary: ReactNode;
  if (isUniformRange) {
    rangeSummary = (
      <KbdGroup>
        {prefixParts.map((part, idx) => (
          <KbdPrimitive key={`${part}-${idx}`} size="medium">
            {part}
          </KbdPrimitive>
        ))}
        <KbdPrimitive size="medium">{rangeLabel}</KbdPrimitive>
      </KbdGroup>
    );
  } else if (customCountLabel) {
    rangeSummary = <span {...stylex.props(styles.customRangeSummary)}>{customCountLabel}</span>;
  } else if (allUnbound) {
    rangeSummary = <UnboundKeycap label={t('settings.keyboardShortcuts.unbound')} />;
  } else {
    rangeSummary = (
      <span {...stylex.props(styles.customRangeSummary)}>
        {t('settings.keyboardShortcuts.customRange', 'Custom')}
      </span>
    );
  }

  return (
    <div {...stylex.props(styles.rangeGroup)} data-expanded={expanded ? 'true' : 'false'}>
      <div {...stylex.props(stylex.defaultMarker(), styles.rowShell)}>
        {ruled ? <span aria-hidden="true" {...stylex.props(styles.hairline)} /> : null}
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={panelId}
          title={toggleLabel}
          onClick={() => setExpanded((current) => !current)}
          {...stylex.props(
            surface.row,
            surface.linkRow,
            styles.rowBody,
            hasHelper ? styles.rowWithHelper : styles.rowCompact,
            styles.rangeTrigger
          )}
        >
          <span {...stylex.props(surface.rowText, hasHelper && surface.rowTextCapped)}>
            <span {...stylex.props(styles.rangeLabelLine)}>
              <span {...stylex.props(surface.rowLabel, styles.tabular)}>{rangeTitle}</span>
              <ChevronRight
                aria-hidden="true"
                {...stylex.props(styles.expandChevron, expanded && styles.expandChevronOpen)}
              />
            </span>
            {hasHelper ? (
              <span {...stylex.props(surface.rowHelper, styles.tabular, styles.block)}>
                {helper}
              </span>
            ) : null}
          </span>
          <span {...stylex.props(surface.rowControl)}>
            <span {...stylex.props(styles.controls)}>
              <span {...stylex.props(styles.shortcutSlot)}>{rangeSummary}</span>
              <span aria-hidden="true" {...stylex.props(styles.actionSlot)} />
            </span>
          </span>
        </button>
      </div>
      {expanded ? (
        <div
          id={panelId}
          role="region"
          aria-label={rangeTitle}
          {...stylex.props(styles.nestedPanel)}
        >
          <span aria-hidden="true" {...stylex.props(styles.nestedRail)} />
          {rangeCommands.map((cmd, idx) => (
            <ShortcutRow
              key={cmd.id}
              command={cmd}
              ruled={idx > 0}
              nested
              tabular
              findGlobalConflictTitle={findGlobalConflictTitle}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Editable row for an OS-level global shortcut. Records a new combo (click → useKeyCapture),
 * persists it through the main process over IPC, and surfaces failures: combos without a
 * primary modifier are refused locally (Shift-only can still swallow normal typing OS-wide);
 * an OS/app collision comes back from the main process as `conflict`. The trash button
 * leaves the shortcut unbound.
 */
function GlobalShortcutRow({
  id,
  label,
  binding,
  defaultBinding,
  ruled = false,
  onSet,
}: {
  id: GlobalShortcutId;
  label: string;
  binding: string | null;
  defaultBinding: string | null;
  ruled?: boolean;
  onSet: (id: GlobalShortcutId, binding: string | null) => Promise<SetGlobalShortcutResult>;
}) {
  const { t } = useTranslation();
  const [error, setError] = useState<GlobalShortcutSetError | null>(null);

  const applyBinding = (next: string | null) => {
    void onSet(id, next).then((result) => {
      setError(result.ok ? null : result.error);
    });
  };

  const { status, preview, start, cancel } = useKeyCapture({
    onCapture: (captured) => {
      if (!globalShortcutBindingHasModifier(captured)) {
        // Global accelerators need a primary modifier; Shift-only still captures normal typing.
        setError('invalid');
        return false; // keep recording so the user can add a modifier
      }
      const next =
        defaultBinding !== null && bindingsEqual(captured, defaultBinding)
          ? defaultBinding
          : captured;
      applyBinding(next);
      return true;
    },
    onCancel: () => setError(null),
  });

  const recording = status === 'recording';
  const isOverridden = !bindingsEqual(binding, defaultBinding);

  const handleReset = () => {
    setError(null);
    applyBinding(defaultBinding);
  };

  let helper: ReactNode;
  const info = t('settings.keyboardShortcuts.globalHint');
  if (error === 'conflict') {
    helper = (
      <span role="status" aria-live="polite" {...stylex.props(styles.error)}>
        {t('settings.keyboardShortcuts.globalConflict')}
      </span>
    );
  } else if (error === 'invalid') {
    helper = (
      <span role="status" aria-live="polite" {...stylex.props(styles.error)}>
        {t('settings.keyboardShortcuts.globalNeedsModifier')}
      </span>
    );
  } else if (isOverridden) {
    const defaultCopy =
      defaultBinding === null
        ? t('settings.keyboardShortcuts.noDefaultHint')
        : t('settings.keyboardShortcuts.defaultHint', {
            binding: formatKeyBinding(defaultBinding),
          });
    helper = <DefaultHintWithReset hint={defaultCopy} onReset={handleReset} />;
  }

  return (
    <ShortcutRowFrame label={label} helper={helper} info={info} ruled={ruled} recording={recording}>
      <EditableShortcutControls
        primary={binding}
        recording={recording}
        preview={preview}
        onStart={() => {
          setError(null);
          start();
        }}
        onCancel={cancel}
        onUnbind={() => {
          setError(null);
          applyBinding(null);
        }}
      />
    </ShortcutRowFrame>
  );
}

function ShortcutRow({
  command,
  ruled = false,
  nested = false,
  tabular = false,
  findGlobalConflictTitle,
}: {
  command: Command;
  ruled?: boolean;
  nested?: boolean;
  tabular?: boolean;
  findGlobalConflictTitle: (binding: string) => string | null;
}) {
  const { t } = useTranslation();
  // Resolve a command's display label: prefer its i18n key (set by built-in placeholders),
  // fall back to the already-translated/static `title`. Keeps labels correct across languages
  // and consistent between the row, the conflict notes, and the command palette.
  const resolveTitle = (cmd: Command | undefined, fallback: string): string => {
    if (!cmd) return fallback;
    return cmd.titleKey ? t(cmd.titleKey, { defaultValue: cmd.title }) : cmd.title;
  };

  const currentBindings = commands.getKeybindingsFor(command.id);
  const defaultBindings = commands.getDefaultKeybindingsFor(command.id);
  const isOverridden = commands.hasUserOverride(command.id);
  const primary = currentBindings[0] ?? null;

  const conflictTargetId = primary ? commands.findCommandBoundTo(primary, command.id) : null;
  const conflictTargetTitle = conflictTargetId
    ? resolveTitle(commands.get(conflictTargetId), conflictTargetId)
    : null;

  // Transient "we refused to save that combo" feedback — distinct from the saved-binding
  // conflict above; lives only until the user retries or cancels.
  const [rejected, setRejected] = useState<{ binding: string; otherTitle: string } | null>(null);

  const { status, preview, start, cancel } = useKeyCapture({
    onCapture: (binding) => {
      const collidingId = commands.findCommandBoundTo(binding, command.id);
      if (collidingId) {
        setRejected({ binding, otherTitle: resolveTitle(commands.get(collidingId), collidingId) });
        return false;
      }
      // An OS global shortcut occupies this combo app-wide — refuse it (the combo can't
      // reach an in-app command) rather than silently shadowing the global shortcut.
      const globalConflictTitle = findGlobalConflictTitle(binding);
      if (globalConflictTitle) {
        setRejected({ binding, otherTitle: globalConflictTitle });
        return false;
      }
      const matchesDefault =
        defaultBindings.length === 1 && bindingsEqual(defaultBindings[0], binding);
      commands.setUserKeybindings(command.id, matchesDefault ? null : [binding]);
      setRejected(null);
      return true;
    },
    onCancel: () => {
      setRejected(null);
    },
  });

  const handleUnbind = () => {
    commands.setUserKeybindings(command.id, defaultBindings.length === 0 ? null : []);
    setRejected(null);
  };

  const handleReset = () => {
    commands.setUserKeybindings(command.id, null);
    setRejected(null);
  };

  const handleClickPrimary = () => {
    setRejected(null);
    start();
  };

  const recording = status === 'recording';
  const defaultPrimary = defaultBindings[0] ?? null;
  const showDefaultReset = isOverridden && !bindingsEqual(defaultPrimary, primary);

  // Helper cascade by urgency: just-rejected attempt > live collision on saved
  // binding > passive "Default: X" / "No default" reminder with inline Reset when overridden.
  let helper: ReactNode = undefined;
  if (rejected) {
    helper = (
      <span role="status" aria-live="polite" {...stylex.props(styles.error)}>
        {t('settings.keyboardShortcuts.alreadyUsed', {
          binding: formatKeyBinding(rejected.binding),
          command: rejected.otherTitle,
        })}
      </span>
    );
  } else if (conflictTargetTitle) {
    helper = (
      <span role="status" aria-live="polite" {...stylex.props(styles.error)}>
        {t('settings.keyboardShortcuts.conflict', { command: conflictTargetTitle })}
      </span>
    );
  } else if (showDefaultReset) {
    const defaultCopy = defaultPrimary
      ? t('settings.keyboardShortcuts.defaultHint', {
          binding: formatKeyBinding(defaultPrimary),
        })
      : t('settings.keyboardShortcuts.noDefaultHint');
    helper = <DefaultHintWithReset hint={defaultCopy} onReset={handleReset} />;
  }

  return (
    <ShortcutRowFrame
      label={resolveTitle(command, command.title)}
      helper={helper}
      ruled={ruled}
      nested={nested}
      recording={recording}
      tabular={tabular}
    >
      <EditableShortcutControls
        primary={primary}
        recording={recording}
        preview={preview}
        onStart={handleClickPrimary}
        onCancel={cancel}
        onUnbind={handleUnbind}
      />
    </ShortcutRowFrame>
  );
}

/**
 * Shared right-side control rail for editable shortcut rows. Keeping a single
 * `<button>` element across `idle ↔ recording` preserves keyboard focus when a
 * user starts or cancels recording.
 */
function EditableShortcutControls({
  primary,
  recording,
  preview,
  onStart,
  onCancel,
  onUnbind,
}: {
  primary: string | null;
  recording: boolean;
  preview: string | null;
  onStart: () => void;
  onCancel: () => void;
  onUnbind: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div {...stylex.props(styles.controls)}>
      <div {...stylex.props(styles.shortcutSlot)}>
        <button
          type="button"
          onClick={recording ? onCancel : onStart}
          title={
            recording
              ? t('settings.keyboardShortcuts.recordingCancelTooltip')
              : t('settings.keyboardShortcuts.editTooltip')
          }
          {...stylex.props(
            recording ? styles.recordingSlot : styles.keyTrigger,
            recording && preview != null && styles.recordingSlotWithPreview
          )}
        >
          {recording ? (
            <>
              <span aria-hidden="true" {...stylex.props(styles.recordingDot)} />
              {preview ? (
                <Kbd binding={preview} size="medium" />
              ) : (
                <span>{t('settings.keyboardShortcuts.recording')}</span>
              )}
            </>
          ) : primary ? (
            <Kbd binding={primary} size="medium" />
          ) : (
            <UnboundKeycap label={t('settings.keyboardShortcuts.unbound')} />
          )}
        </button>
      </div>
      <div {...stylex.props(styles.actionSlot, styles.reveal)}>
        {!recording && primary && <UnbindButton onUnbind={onUnbind} />}
      </div>
    </div>
  );
}

function UnboundKeycap({ label }: { label: string }) {
  return (
    <span {...stylex.props(styles.unboundKeycap)}>
      <KbdPrimitive size="medium">{label}</KbdPrimitive>
    </span>
  );
}

/** Pairs the overridden default hint with a quiet single-row Reset action on the same baseline. */
function DefaultHintWithReset({ hint, onReset }: { hint: string; onReset: () => void }) {
  const { t } = useTranslation();
  const label = t('settings.keyboardShortcuts.resetTooltip', 'Reset to default');
  return (
    <span {...stylex.props(styles.helperWithAction)}>
      <span>{hint}</span>
      <span aria-hidden="true" {...stylex.props(styles.helperSep)}>
        ·
      </span>
      <button
        type="button"
        onClick={onReset}
        aria-label={label}
        {...stylex.props(styles.inlineResetButton)}
      >
        {t('settings.keyboardShortcuts.reset', 'Reset')}
      </button>
    </span>
  );
}

/**
 * Removes a row's binding. Sized to `mini` (24px box, 14px glyph) to match the
 * disclosure chevron's optical weight, turning destructive only when directly
 * hovered or focused.
 */
function UnbindButton({ onUnbind }: { onUnbind: () => void }) {
  const { t } = useTranslation();
  const [armed, setArmed] = useState(false);
  const label = t('settings.keyboardShortcuts.unbindTooltip');
  return (
    <Button
      type="button"
      variant="ghost"
      size="mini"
      icon
      tone={armed ? 'destructive' : 'neutral'}
      onPointerEnter={() => setArmed(true)}
      onPointerLeave={() => setArmed(false)}
      onFocus={() => setArmed(true)}
      onBlur={() => setArmed(false)}
      onClick={onUnbind}
      aria-label={label}
      title={label}
    >
      <Trash2 aria-hidden="true" {...stylex.props(styles.trashGlyph)} />
    </Button>
  );
}
