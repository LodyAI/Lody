import * as stylex from '@stylexjs/stylex';
import { MonitorSmartphone } from 'lucide-react';
import type { ReactNode } from 'react';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { useRequestedDeviceName } from './e2ee-device-note';

const styles = stylex.create({
  root: {
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr)',
    alignItems: 'center',
    columnGap: space[3],
    overflowWrap: 'anywhere',
  },
  icon: { color: colors.secondaryLabel },
  name: {
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 600,
    color: colors.label,
  },
  details: {
    display: 'flex',
    flexDirection: 'column',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
  },
});

/** The device that asks to be let in, by the name it gave itself. */
export function E2eeRequestingDevice({
  deviceName,
  testId,
  children,
}: {
  deviceName: string;
  testId?: string;
  /** Where the name comes from, then what else is known, one element per line. */
  children: ReactNode;
}) {
  const requestedName = useRequestedDeviceName();
  return (
    <div {...stylex.props(styles.root)}>
      <MonitorSmartphone size={24} aria-hidden="true" {...stylex.props(styles.icon)} />
      <div>
        <div data-testid={testId} {...stylex.props(styles.name)}>
          {requestedName(deviceName)}
        </div>
        <div {...stylex.props(styles.details)}>{children}</div>
      </div>
    </div>
  );
}
