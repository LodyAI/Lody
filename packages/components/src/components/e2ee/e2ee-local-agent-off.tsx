import { Bot } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { E2eeSetupRow } from './e2ee-setup-row';

/** The person turned agents off on this computer, and no other machine runs any. */
export function E2eeLocalAgentOff() {
  const { t } = useTranslation();
  const { openSettings } = useOpenSettings();
  return (
    <E2eeSetupRow
      icon={Bot}
      title={t('localAgent.disabled.title')}
      action={
        <Button
          size="small"
          variant="secondary"
          data-testid="e2ee-local-agent-off-settings"
          onClick={() => openSettings('preferences')}
        >
          {t('localAgent.enable.openSettings')}
        </Button>
      }
    />
  );
}
