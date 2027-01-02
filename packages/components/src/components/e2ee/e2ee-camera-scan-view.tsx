import type { ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Keyboard } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { dialog as dialogTokens } from '@lody/ui/dialog/dialog.tokens.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text as type } from '@lody/ui/tokens/scales.stylex';
import { useIsHandheldScanner } from '@/hooks/use-mobile';
import { E2eeCodeCamera } from './e2ee-code-camera';
import { E2eeCameraPermissionArt } from './e2ee-illustrations';
import { E2eeProblemLine } from './e2ee-problem-line';
import { E2eeStep } from './e2ee-step';
import { E2eeWaitingLine } from './e2ee-waiting-line';
import type { useCodeCamera } from './use-code-camera';

const styles = stylex.create({
  art: { display: 'grid', justifyItems: 'center', marginBlock: 'auto' },
  // A retry shares the error's row, so the alternatives stay under the same finger.
  status: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minHeight: `calc(3 * ${type.subheadlineLeading})`,
  },
  // On a short screen it would start below the fold, and the camera looks as if nothing
  // happened. There it lies over the end of the picture.
  inView: {
    position: 'sticky',
    bottom: 0,
    zIndex: 1,
    backgroundColor: colors.background,
  },
  onDialog: {
    backgroundColor: dialogTokens.background,
    minHeight: type.subheadlineLeading,
    color: colors.secondaryLabel,
    fontSize: type.subheadlineSize,
    lineHeight: type.subheadlineLeading,
  },
});

/** Shared camera scanning step used on full pages and inside approval dialogs. */
export function E2eeCameraScanView({
  camera,
  dialog = false,
  busy,
  problem,
  onType,
  typeTestId,
  cameraTestId,
  onAgain,
  againTestId,
  leadingLinks,
  trailingLinks,
}: {
  camera: ReturnType<typeof useCodeCamera>;
  dialog?: boolean;
  busy: boolean;
  problem?: string | null;
  onType: () => void;
  typeTestId: string;
  cameraTestId?: string;
  onAgain?: () => void;
  againTestId: string;
  leadingLinks?: ReactNode;
  trailingLinks?: ReactNode;
}) {
  const { t } = useTranslation();
  const { state, blocked } = camera;
  const handheld = useIsHandheldScanner();
  const actionSize = dialog ? undefined : ('large' as const);
  const status = busy ? (
    <E2eeWaitingLine>{t('e2ee.letIn.checking')}</E2eeWaitingLine>
  ) : problem ? (
    <E2eeProblemLine>{problem}</E2eeProblemLine>
  ) : null;
  return (
    <E2eeStep
      dialog={dialog}
      title={t(
        blocked
          ? 'e2ee.letIn.camera.title'
          : handheld
            ? 'e2ee.letIn.point'
            : 'e2ee.letIn.camera.computer.point'
      )}
      text={
        blocked &&
        t(handheld ? `e2ee.letIn.camera.${state}` : `e2ee.letIn.camera.computer.${state}`)
      }
      actions={
        blocked && (
          <Button size={actionSize} data-testid={typeTestId} onClick={onType}>
            <Keyboard size={16} aria-hidden="true" />
            {t('e2ee.letIn.camera.typeInstead')}
          </Button>
        )
      }
      links={
        <>
          {leadingLinks}
          {blocked && !handheld && (
            <Button
              variant="ghost"
              size="medium"
              data-testid="e2ee-camera-retry"
              onClick={camera.retry}
            >
              {t('e2ee.letIn.partial.again')}
            </Button>
          )}
          {!blocked && (
            <Button variant="ghost" size="medium" data-testid={typeTestId} onClick={onType}>
              {t('e2ee.letIn.type')}
            </Button>
          )}
          {trailingLinks}
        </>
      }
    >
      <E2eeCodeCamera camera={camera} testId={cameraTestId} />
      {!dialog && state === 'denied' && (
        <div {...stylex.props(styles.art)}>
          <E2eeCameraPermissionArt />
        </div>
      )}
      {blocked ? (
        status
      ) : (
        <div
          {...stylex.props(
            styles.status,
            status !== null && styles.inView,
            dialog && styles.onDialog
          )}
        >
          {status ?? (dialog && t('e2ee.codeEntry.help'))}
          {onAgain && !busy && (
            <Button data-testid={againTestId} onClick={onAgain}>
              {t('e2ee.letIn.partial.again')}
            </Button>
          )}
        </div>
      )}
    </E2eeStep>
  );
}
