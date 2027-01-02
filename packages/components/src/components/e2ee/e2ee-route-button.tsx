import * as stylex from '@stylexjs/stylex';
import { ChevronRight, type LucideIcon } from 'lucide-react';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { control, space, text } from '@lody/ui/tokens/scales.stylex';
import { E2eeNamedButton } from './e2ee-named-button';

const styles = stylex.create({
  route: {
    width: '100%',
    minHeight: `calc(${control.large} + ${space[2]})`,
    gap: space[2],
    textAlign: 'start',
    paddingInline: space[2],
  },
  label: { flex: 1 },
  method: {
    gap: space[3],
    paddingBlock: space[3],
    paddingInline: space[3],
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
  },
  detail: {
    display: 'block',
    marginTop: space[1],
    color: colors.secondaryLabel,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 400,
  },
  quiet: { fontWeight: 400 },
  note: { flexShrink: 0, color: colors.secondaryLabel, fontWeight: 400 },
  icon: { flexShrink: 0, color: colors.secondaryLabel },
});

export function E2eeRouteButton({
  icon: Icon,
  children,
  detail,
  note,
  onClick,
  testId,
}: {
  icon: LucideIcon;
  children: string;
  detail?: string;
  /** One quiet word at the end of the line. */
  note?: string;
  onClick: () => void;
  testId: string;
}) {
  return (
    <E2eeNamedButton
      variant="ghost"
      labelColor={colors.label}
      size="medium"
      xstyle={[styles.route, !!detail && styles.method]}
      data-testid={testId}
      onClick={onClick}
    >
      <Icon size={detail ? 20 : 16} aria-hidden="true" {...stylex.props(styles.icon)} />
      <span {...stylex.props(styles.label, !!note && styles.quiet)}>
        {children}
        {detail && <span {...stylex.props(styles.detail)}>{detail}</span>}
      </span>
      {note && <span {...stylex.props(styles.note)}>{note}</span>}
      <ChevronRight size={16} aria-hidden="true" {...stylex.props(styles.icon)} />
    </E2eeNamedButton>
  );
}
