import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import type { E2eeWaitingDevice } from '../pages/e2ee-device-requests';
import { E2eeNoticeCard } from './e2ee-notice-card';

/** One device waiting for this one, with every answer its question has. */
export function E2eeDeviceRequestCard({
  device,
  layout = 'panel',
  testId,
}: {
  device: E2eeWaitingDevice;
  layout?: 'home' | 'panel';
  testId?: string;
}) {
  const { t } = useTranslation();
  const { phone, checked, workspaceName: workspace, review, scan, type, refuse } = device;
  const shape = layout === 'panel' ? 'pill' : 'default';
  const quiet = { size: 'small', variant: 'ghost', shape } as const;
  return (
    <E2eeNoticeCard
      layout={layout}
      role="status"
      testId={testId}
      title={
        checked
          ? t('e2ee.letIn.waiting', { name: checked.name })
          : t(phone ? 'e2ee.letIn.askedPhone' : 'e2ee.letIn.askedComputer', { workspace })
      }
      text={
        checked
          ? t('e2ee.letIn.waitingFor', { workspaces: checked.workspaces })
          : t(
              phone ? 'e2ee.letIn.waitingPhone' : scan ? 'e2ee.letIn.scanTo' : 'e2ee.letIn.typeTo',
              { workspace }
            )
      }
      actions={
        <>
          <Button
            size="small"
            variant="secondary"
            shape={shape}
            data-testid="e2ee-device-request-review"
            onClick={scan ?? review}
          >
            {t(
              checked
                ? 'e2ee.joinRequest.review'
                : phone
                  ? 'e2ee.letIn.show'
                  : scan
                    ? 'e2ee.letIn.scan'
                    : 'e2ee.letIn.typeCode'
            )}
          </Button>
          {type && (
            <Button {...quiet} data-testid="e2ee-device-request-type" onClick={type}>
              {t('e2ee.letIn.type')}
            </Button>
          )}
          {refuse && (
            <Button {...quiet} data-testid="e2ee-device-request-not-mine" onClick={refuse}>
              {t('e2ee.newDevice.review')}
            </Button>
          )}
        </>
      }
    />
  );
}
