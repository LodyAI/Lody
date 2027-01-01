import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { useOrganization } from '@/hooks/useOrganization';
import { useLatestBootRequestFailure } from '@/lib/boot-request-failures';
import { useWorkspaceRouteTargetSlug } from '../../providers/workspace-route-target';

const styles = stylex.create({
  row: { display: 'flex', alignItems: 'center', gap: space[3] },
  message: { margin: 0, fontSize: text.footnoteSize, color: colors.secondaryLabel },
});

/**
 * For a page that waits for the routed workspace to become active. A failed switch is never
 * retried on its own, so without this the page would hold its placeholders forever.
 */
export function WorkspaceSwitchRecovery() {
  const { t } = useTranslation();
  const routeSlug = useWorkspaceRouteTargetSlug();
  const failure = useLatestBootRequestFailure();
  const { organizations, switchOrganization, refetchOrganizations, refetchActiveOrganization } =
    useOrganization();
  const [retrying, setRetrying] = useState(false);
  if (!failure) return null;

  const retry = async () => {
    setRetrying(true);
    try {
      const target = organizations?.find((organization) => organization.slug === routeSlug);
      if (target) await switchOrganization(target.id);
      else await refetchOrganizations();
      // The switch can have succeeded with only the read after it failing.
      await refetchActiveOrganization();
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div role="alert" {...stylex.props(styles.row)}>
      <p {...stylex.props(styles.message)}>{t('onboarding.workspace.switchFailed')}</p>
      <Button size="small" variant="secondary" disabled={retrying} onClick={() => void retry()}>
        {t('common.retry', 'Retry')}
      </Button>
    </div>
  );
}
