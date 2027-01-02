import * as stylex from '@stylexjs/stylex';
import { Smartphone } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useE2eeDeviceRequests } from './e2ee-device-requests';

const styles = stylex.create({
  count: {
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.secondaryBackground,
    paddingInline: space[1.5],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontVariantNumeric: 'tabular-nums',
  },
});

/** Persistent application chrome entry for requests a person chose to handle later. */
export function E2eeDeviceRequestsButton({ xstyle }: { xstyle?: stylex.StyleXStyles }) {
  const ui = useE2eeDeviceRequests();
  const { t } = useTranslation();
  if (!ui?.count) return null;
  return (
    <Button variant="secondary" xstyle={xstyle} onClick={ui.review}>
      <Smartphone size={15} />
      {t('e2ee.auto.inbox')}
      <span {...stylex.props(styles.count)}>{ui.count}</span>
    </Button>
  );
}
