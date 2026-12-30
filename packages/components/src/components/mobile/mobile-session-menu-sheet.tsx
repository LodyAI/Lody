import { control } from '@lody/ui/tokens/scales.stylex';
import * as stylex from '@stylexjs/stylex';
import { useEffect, useState, type ReactNode } from 'react';
import { Check, ChevronDown, Copy, UserRoundCog } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { UserAvatar } from '@/components/user-avatar';
import { themeColors } from '../../style/theme-colors.stylex';
import {
  themeFontSize,
  themeFontWeight,
  themeLineHeight,
  themeRadius,
  themeSpace,
} from '../../style/theme-scale.stylex';
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from '@/ui/drawer';
import { sheetSurface } from './sheet-surface';
import { useFoldAwareSheetHeight } from './use-vertical-division';

/**
 * Bottom sheet that replaces the mobile session header "…" dropdown. A dropdown
 * with a nested Copy submenu overflowed narrow screens, so this presents the
 * same options as a flat sheet: a read-only info block (machine, base/current
 * branch, project path — tap to copy) on top, then the flat action list
 * (find / fork / rename / copy / archive / restore / delete).
 *
 * Pure component — the caller (`session-detail.tsx`) resolves the rows/actions.
 */
export type MobileSessionMenuInfoRow = {
  id: string;
  icon: ReactNode;
  label: string;
  value: string;
  /** Allow long values such as file paths to wrap instead of being truncated. */
  wrapValue?: boolean;
  /** Tap-to-copy; renders a copy affordance when provided. */
  onCopy?: () => void;
  /** Trailing node (e.g. an online dot for the machine row). */
  trailing?: ReactNode;
};

export type MobileSessionMenuAction = {
  id: string;
  icon: ReactNode;
  label: string;
  onClick: () => void;
  destructive?: boolean;
  disabled?: boolean;
  /** Draw a divider above this action (groups copy vs archive, etc.). */
  separatorBefore?: boolean;
};

/**
 * Owner transfer. The sheet is deliberately flat, so this renders as a single
 * disclosure row (current owner + chevron) that expands the member list in
 * place — a workspace with many members must not push the actions off screen.
 * Only passed on multi-member workspaces.
 */
export type MobileSessionMenuOwner = {
  members: { userId: string; name: string; image?: string | null }[];
  /** Current `SessionMeta.userId`; may name someone who already left. */
  ownerUserId: string;
  onSelect: (userId: string) => void;
  getDisabledReason?: (userId: string) => string | null;
};

export type MobileSessionMenuSheetProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
  infoRows: MobileSessionMenuInfoRow[];
  actions: MobileSessionMenuAction[];
  owner?: MobileSessionMenuOwner;
};

/** Tailwind's `transition-colors`: colour properties only, 150ms, standard ease. */
const TRANSITION_COLORS = {
  transitionProperty: 'color, background-color, border-color, text-decoration-color, fill, stroke',
  transitionDuration: '150ms',
  transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
} as const;

const styles = stylex.create({
  sheet: { height: 'auto', maxHeight: '85dvh' },
  /** The card of information rows. */
  infoCard: { marginBottom: themeSpace[3] },
  /** The card that holds the owner disclosure. */
  ownerCard: {
    marginBottom: themeSpace[3],
    overflow: 'hidden',
  },

  /** A row that copies its value when tapped. */
  infoRowCopyable: {
    backgroundColor: { default: null, ':hover': 'hsl(var(--muted) / 0.6)' },
    ...TRANSITION_COLORS,
  },
  /** A row that only reads. */
  infoRowPlain: { cursor: 'default' },
  /** Inline single-line key-value row (short attributes like Machine, Base). */
  infoRowInline: {
    minHeight: '44px',
    alignItems: 'center',
  },
  /** Multi-line stacked row (long values like Branch or wrapped paths): top-align leading icon. */
  infoRowStacked: {
    alignItems: 'flex-start',
  },

  /** Fixed 20px icon slot shared across info rows, Owner row, and bottom actions (0px horizontal drift). */
  rowGlyph: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    width: themeSpace[5],
    height: themeSpace[5],
    color: themeColors.mutedForeground,
  },
  /** Top-align optical offset when paired with a multi-line stacked metadata row. */
  rowGlyphTop: {
    marginTop: '2px',
  },
  /** Key label on a single-line inline key-value row. */
  inlineLabel: {
    flexShrink: 0,
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
    color: themeColors.mutedForeground,
  },
  /** Right-aligned value + trailing cluster on a single-line key-value row. */
  inlineValueCluster: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: themeSpace[1.5],
    marginInlineStart: 'auto',
    minWidth: 0,
  },
  /** The row's text column (used for stacked multi-line rows). */
  rowText: {
    display: 'flex',
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    flexDirection: 'column',
    gap: themeSpace[0.5],
  },
  /** The row's name, above its value on stacked rows. */
  rowLabel: {
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    fontWeight: themeFontWeight.normal,
    color: themeColors.mutedForeground,
  },
  /** The row's value, beside its trailing node. */
  rowValueLine: {
    display: 'flex',
    minWidth: 0,
    alignItems: 'center',
    gap: themeSpace[1.5],
  },
  /** The row's value. */
  rowValue: {
    minWidth: 0,
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
    color: themeColors.foreground,
  },
  /** A value that wraps instead of being truncated. */
  rowValueWrap: { wordBreak: 'break-all' },
  /** A value that is clipped to its column. */
  rowValueTruncate: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  /** The copy affordance at the end of a copyable row. */
  rowCopyGlyph: {
    width: themeSpace[3.5],
    height: themeSpace[3.5],
    flexShrink: 0,
    color: 'hsl(var(--muted-foreground) / 0.6)',
  },
  rowCopyGlyphTop: {
    marginTop: '3px',
  },

  /** The owner disclosure row: single-line key-value sharing the 14px inset and 20px icon axis. */
  ownerRow: {
    display: 'flex',
    width: '100%',
    minHeight: '44px',
    alignItems: 'center',
    userSelect: 'none',
    gap: themeSpace[3],
    paddingInline: themeSpace[3.5],
    paddingTop: themeSpace[2.5],
    paddingBottom: themeSpace[2.5],
    textAlign: 'left',
    backgroundColor: { default: null, ':hover': 'hsl(var(--muted) / 0.6)' },
    ...TRANSITION_COLORS,
  },
  /** The list of members, under the disclosure row. */
  ownerList: {
    display: 'flex',
    maxHeight: '16rem',
    flexDirection: 'column',
    overflowY: 'auto',
    paddingTop: themeSpace[1],
  },
  /** One member of the list. */
  memberRow: {
    display: 'flex',
    width: '100%',
    alignItems: 'center',
    userSelect: 'none',
    gap: themeSpace[3],
    paddingInline: themeSpace[3.5],
    paddingTop: themeSpace[2.5],
    paddingBottom: themeSpace[2.5],
    textAlign: 'left',
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
    backgroundColor: { default: null, ':hover': 'hsl(var(--muted) / 0.6)' },
    ...TRANSITION_COLORS,
  },
  /** A member's name. */
  memberName: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: themeColors.foreground,
  },
  /** The check beside the owner. */
  ownerCheck: {
    width: themeSpace[3.5],
    height: themeSpace[3.5],
    flexShrink: 0,
    color: themeColors.mutedForeground,
  },
  /** The owner's glyph (unified 16px icon size). */
  ownerGlyph: {
    width: themeSpace[4],
    height: themeSpace[4],
  },
  /** The chevron that opens the member list. */
  ownerChevron: {
    width: themeSpace[3.5],
    height: themeSpace[3.5],
    flexShrink: 0,
    color: 'hsl(var(--muted-foreground) / 0.6)',
    rotate: '0deg',
    transitionProperty: 'transform',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
  },
  ownerChevronOpen: { rotate: '180deg' },

  /** The stack of actions. */
  actions: {
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[0.5],
  },
  /** Vertical breathing room that groups actions without a horizontal rule. */
  actionSeparator: {
    height: themeSpace[3],
  },
  /** One action: shares the exact 14px horizontal inset, 20px icon slot, and 12px gap with top cards. */
  action: {
    display: 'flex',
    width: '100%',
    minHeight: '44px',
    alignItems: 'center',
    userSelect: 'none',
    gap: themeSpace[3],
    paddingInline: themeSpace[3.5],
    paddingTop: themeSpace[2.5],
    paddingBottom: themeSpace[2.5],
    textAlign: 'left',
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
    borderRadius: themeRadius.lg,
    cursor: { default: null, ':disabled': 'not-allowed' },
    opacity: { default: 1, ':disabled': control.disabledOpacity },
    ...TRANSITION_COLORS,
  },
  /** The glyph column of an action (matches `rowGlyph` 20px slot). */
  actionGlyph: {
    display: 'flex',
    width: themeSpace[5],
    height: themeSpace[5],
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** An action's label. */
  actionLabel: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  /** An ordinary action. */
  actionIdle: {
    color: themeColors.foreground,
    backgroundColor: { default: null, ':hover': 'hsl(var(--muted) / 0.6)' },
  },
  /** An action that destroys something. */
  actionDestructive: {
    color: themeColors.destructive,
    backgroundColor: { default: null, ':hover': 'hsl(var(--destructive) / 0.1)' },
  },
});

export function MobileSessionMenuSheet({
  open,
  onOpenChange,
  title,
  infoRows,
  actions,
  owner,
}: MobileSessionMenuSheetProps) {
  const { t } = useTranslation();
  const maxHeight = useFoldAwareSheetHeight();
  const heading = title ?? t('sessions.moreActions', 'More actions');
  const [ownerListOpen, setOwnerListOpen] = useState(false);
  // Reopening the sheet should start from the collapsed row again.
  useEffect(() => {
    if (!open) setOwnerListOpen(false);
  }, [open]);
  const ownerName =
    owner?.members.find((member) => member.userId === owner.ownerUserId)?.name ?? null;

  const run = (fn: () => void) => {
    fn();
    onOpenChange(false);
  };

  return (
    <Drawer open={open} onOpenChange={onOpenChange} repositionInputs={false}>
      <DrawerContent style={{ maxHeight }} xstyle={styles.sheet}>
        <DrawerTitle {...stylex.props(sheetSurface.srOnly)}>{heading}</DrawerTitle>
        <DrawerDescription {...stylex.props(sheetSurface.srOnly)}>{heading}</DrawerDescription>
        <div {...stylex.props(sheetSurface.body)}>
          {infoRows.length > 0 ? (
            /* Short attributes collapse to single-line key-value rows (icon centred on the line);
               long or wrapped values stack with the leading icon top-aligned to the first line. */
            <div {...stylex.props(sheetSurface.card, styles.infoCard)}>
              {infoRows.map((row) => {
                const stacked = Boolean(row.wrapValue) || row.value.length > 22;
                return (
                  <button
                    key={row.id}
                    type="button"
                    onClick={row.onCopy ? () => run(row.onCopy!) : undefined}
                    disabled={!row.onCopy}
                    {...stylex.props(
                      sheetSurface.cardRow,
                      stacked ? styles.infoRowStacked : styles.infoRowInline,
                      row.onCopy ? styles.infoRowCopyable : styles.infoRowPlain
                    )}
                  >
                    <span {...stylex.props(styles.rowGlyph, stacked && styles.rowGlyphTop)}>
                      {row.icon}
                    </span>
                    {stacked ? (
                      <>
                        <span {...stylex.props(styles.rowText)}>
                          <span {...stylex.props(styles.rowLabel)}>{row.label}</span>
                          <span {...stylex.props(styles.rowValueLine)}>
                            <span
                              {...stylex.props(
                                styles.rowValue,
                                row.wrapValue ? styles.rowValueWrap : styles.rowValueTruncate
                              )}
                            >
                              {row.value}
                            </span>
                            {row.trailing}
                          </span>
                        </span>
                        {row.onCopy ? (
                          <Copy
                            {...stylex.props(styles.rowCopyGlyph, styles.rowCopyGlyphTop)}
                            aria-hidden="true"
                          />
                        ) : null}
                      </>
                    ) : (
                      <>
                        <span {...stylex.props(styles.inlineLabel)}>{row.label}</span>
                        <span {...stylex.props(styles.inlineValueCluster)}>
                          <span {...stylex.props(styles.rowValue, styles.rowValueTruncate)}>
                            {row.value}
                          </span>
                          {row.trailing}
                          {row.onCopy ? (
                            <Copy {...stylex.props(styles.rowCopyGlyph)} aria-hidden="true" />
                          ) : null}
                        </span>
                      </>
                    )}
                  </button>
                );
              })}
            </div>
          ) : null}

          {owner ? (
            <div {...stylex.props(sheetSurface.card, styles.ownerCard)}>
              <button
                type="button"
                onClick={() => setOwnerListOpen((value) => !value)}
                aria-expanded={ownerListOpen}
                {...stylex.props(styles.ownerRow)}
              >
                <span {...stylex.props(styles.rowGlyph)}>
                  <UserRoundCog {...stylex.props(styles.ownerGlyph)} />
                </span>
                <span {...stylex.props(styles.inlineLabel)}>
                  {t('sessions.owner.label', 'Owner')}
                </span>
                <span {...stylex.props(styles.inlineValueCluster)}>
                  <span {...stylex.props(styles.rowValue, styles.rowValueTruncate)}>
                    {ownerName ?? t('sessions.owner.unknown', 'Unknown')}
                  </span>
                  <ChevronDown
                    {...stylex.props(styles.ownerChevron, ownerListOpen && styles.ownerChevronOpen)}
                    aria-hidden="true"
                  />
                </span>
              </button>
              {ownerListOpen ? (
                <div {...stylex.props(styles.ownerList)}>
                  {owner.members.map((member) => {
                    const isOwner = member.userId === owner.ownerUserId;
                    const disabledReason = owner.getDisabledReason?.(member.userId);
                    return (
                      <button
                        key={member.userId}
                        type="button"
                        disabled={!!disabledReason}
                        title={disabledReason ?? undefined}
                        onClick={() => {
                          if (disabledReason) return;
                          if (!isOwner) run(() => owner.onSelect(member.userId));
                          else onOpenChange(false);
                        }}
                        {...stylex.props(
                          styles.memberRow,
                          Boolean(disabledReason) && ownerStyles.disabled
                        )}
                      >
                        <UserAvatar
                          user={{ id: member.userId, name: member.name, image: member.image }}
                          size="small"
                          {...stylex.props(sheetSurface.shrink0)}
                        />
                        <span {...stylex.props(styles.memberName)}>
                          {member.name}
                          {disabledReason ? <span> — {disabledReason}</span> : null}
                        </span>
                        {isOwner ? (
                          <Check {...stylex.props(styles.ownerCheck)} aria-hidden="true" />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : null}

          <div {...stylex.props(styles.actions)}>
            {actions.map((action) => (
              <div key={action.id}>
                {action.separatorBefore ? <div {...stylex.props(styles.actionSeparator)} /> : null}
                <button
                  type="button"
                  onClick={() => run(action.onClick)}
                  disabled={action.disabled}
                  {...stylex.props(
                    styles.action,
                    action.destructive ? styles.actionDestructive : styles.actionIdle
                  )}
                >
                  <span {...stylex.props(styles.actionGlyph)}>{action.icon}</span>
                  <span {...stylex.props(styles.actionLabel)}>{action.label}</span>
                </button>
              </div>
            ))}
          </div>
        </div>
      </DrawerContent>
    </Drawer>
  );
}

const ownerStyles = stylex.create({ disabled: { opacity: 0.5 } });
