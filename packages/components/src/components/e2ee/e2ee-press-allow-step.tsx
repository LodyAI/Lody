import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { space, text as type } from '@lody/ui/tokens/scales.stylex';
import { E2eeOtherScreenArt } from './e2ee-illustrations';
import { E2eeStep } from './e2ee-step';
import { E2eeWaitingLine } from './e2ee-waiting-line';

const styles = stylex.create({
  art: { marginBlock: 'auto', display: 'grid', justifyItems: 'center', gap: space[3] },
  // A failed read takes the waiting line's place, so the picture stays where it is.
  status: { minHeight: `calc(2 * ${type.subheadlineLeading})`, textAlign: 'center' },
});

/** The other device has the request, so the next press is there. Nothing here says that the
 * code expired: no service tells that the other device dropped it, so a long wait proves
 * nothing. */
export function E2eePressAllowStep({
  onlyWorkspace,
  problem,
  onNothing,
}: {
  /** The one workspace it asks for: then there is nothing to tick. */
  onlyWorkspace?: string;
  problem?: ReactNode;
  onNothing: () => void;
}) {
  const { t } = useTranslation();
  return (
    <E2eeStep
      testId="e2ee-press-allow"
      title={t('e2ee.openHere.allow.title')}
      text={
        onlyWorkspace
          ? t('e2ee.openHere.allow.textOne', { workspace: onlyWorkspace })
          : t('e2ee.openHere.allow.text')
      }
      links={
        <Button
          variant="ghost"
          size="medium"
          data-testid="e2ee-press-allow-nothing"
          onClick={onNothing}
        >
          {t('e2ee.openHere.nothingThere')}
        </Button>
      }
    >
      <div {...stylex.props(styles.art)}>
        <E2eeOtherScreenArt showing="allow" />
        <div {...stylex.props(styles.status)}>
          {problem || <E2eeWaitingLine>{t('e2ee.openHere.allow.waiting')}</E2eeWaitingLine>}
        </div>
      </div>
    </E2eeStep>
  );
}
