import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { Spinner } from '@/ui/spinner';

const styles = stylex.create({
  status: {
    display: 'flex',
    flexGrow: 1,
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[2],
    minHeight: 0,
    padding: space[8],
    textAlign: 'center',
    color: colors.secondaryLabel,
  },
  statusIcon: { width: '28px', height: '28px' },
  statusTitle: {
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 500,
    color: colors.label,
    textWrap: 'balance',
  },
  statusDescription: {
    maxWidth: '320px',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    textWrap: 'pretty',
  },
  statusAction: { marginTop: space[2] },
});

/** What the desktop folder picker shows in place of a list: loading, empty or failed. */
export function DirectoryStatusPanel({
  icon: Icon,
  spinning = false,
  title,
  description,
  action,
}: {
  icon: LucideIcon;
  /**
   * Rotates the icon: the panel is a loading state. Defaults to false, and
   * MUST keep a default here — `Spinner` treats an omitted `spinning` as a
   * loading indicator, so forwarding this prop while it is `undefined` would
   * spin the resting states' icons forever.
   */
  spinning?: boolean;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div {...stylex.props(styles.status)}>
      <Spinner icon={Icon} spinning={spinning} {...stylex.props(styles.statusIcon)} aria-hidden />
      <span {...stylex.props(styles.statusTitle)}>{title}</span>
      {description ? <span {...stylex.props(styles.statusDescription)}>{description}</span> : null}
      {action ? <div {...stylex.props(styles.statusAction)}>{action}</div> : null}
    </div>
  );
}
