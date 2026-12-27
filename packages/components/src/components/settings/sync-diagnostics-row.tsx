import { useId, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Download } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { Switch } from '@lody/ui/switch';
import { usePlatform, usePlatformCapability } from '@lody/platform/react';
import type { SyncDiagnosticsDeploymentMode } from '@lody/shared/sync-diagnostics';
import {
  getSyncDiagnosticsLocalExporter,
  isSyncDiagnosticsRemoteDisabledClient,
  readDeviceSyncDiagnosticsOptIn,
  subscribeSyncDiagnosticsLocalExporter,
  subscribeSyncDiagnosticsOptIn,
  writeDeviceSyncDiagnosticsOptIn,
} from '@/lib/sync-diagnostics';
import { toast } from '@/lib/toast';
import { MobileSettingsRow, MobileSettingsRowGroup } from '../mobile/mobile-settings-row';
import { CompactRow } from './compact-layout';

const styles = stylex.create({
  icon: { width: '14px', height: '14px', flexShrink: 0 },
});

export interface SyncDiagnosticsRowProps {
  readonly mobile?: boolean;
  readonly deploymentMode?: SyncDiagnosticsDeploymentMode;
  readonly onExportLocal?: () => Promise<void> | void;
  readonly onOptInChange?: (enabled: boolean) => Promise<void> | void;
}

/**
 * Standalone opt-in row for on-demand sync diagnostics plus a local `.jsonl.zst`
 * export hook. Physically hard-disables remote opt-in in `local` (OSS) and
 * `lody-selfhost` modes while keeping local export available when wired.
 */
export function SyncDiagnosticsRow({
  mobile = false,
  deploymentMode,
  onExportLocal,
  onOptInChange,
}: SyncDiagnosticsRowProps) {
  const { t } = useTranslation();
  const platform = usePlatform();
  const hasTelemetry = usePlatformCapability('telemetry');
  const gateOptions = {
    platformKind: platform.kind,
    hasTelemetryCapability: hasTelemetry,
    deploymentMode,
  };
  const remoteDisabled = isSyncDiagnosticsRemoteDisabledClient(gateOptions);

  const optedIn = useSyncExternalStore(
    subscribeSyncDiagnosticsOptIn,
    () => readDeviceSyncDiagnosticsOptIn(gateOptions),
    () => false
  );
  const registeredExporter = useSyncExternalStore(
    subscribeSyncDiagnosticsLocalExporter,
    getSyncDiagnosticsLocalExporter,
    () => null
  );
  const localExporter = onExportLocal ?? registeredExporter;

  const [exporting, setExporting] = useState(false);
  const descriptionId = useId();
  const exportDescriptionId = useId();

  if (remoteDisabled && !localExporter) {
    return null;
  }

  function handleOptInToggle(next: boolean) {
    if (remoteDisabled) return;
    const saved = writeDeviceSyncDiagnosticsOptIn(next, gateOptions);
    if (onOptInChange) {
      void Promise.resolve(onOptInChange(saved)).catch(() => {});
    }
  }

  async function handleExportLocal() {
    if (!localExporter || exporting) return;
    setExporting(true);
    try {
      await localExporter();
    } catch {
      toast.error(
        t('settings.about.syncDiagnostics.exportFailed', 'Failed to export local sync logs.')
      );
    } finally {
      setExporting(false);
    }
  }

  const optInLabel = t('settings.about.syncDiagnostics.label', 'On-demand sync diagnostics');
  const optInHelper = (
    <span id={descriptionId}>
      {t(
        'settings.about.syncDiagnostics.helper',
        'Off by default with zero automatic uploads. Only when enabled and investigating abnormal workspace sync traffic will redacted causal sync logs for a requested date be uploaded on demand (containing opaque stream IDs, never document content, titles, file paths, or secrets).'
      )}
    </span>
  );
  const optInControl = (
    <Switch
      aria-label={optInLabel}
      aria-describedby={descriptionId}
      checked={optedIn}
      disabled={remoteDisabled}
      onCheckedChange={handleOptInToggle}
    />
  );

  const exportLabel = t('settings.about.syncDiagnostics.exportLabel', 'Export local sync logs');
  const exportHelper = (
    <span id={exportDescriptionId}>
      {t(
        'settings.about.syncDiagnostics.exportHelper',
        'Save compressed local sync trace logs (.jsonl.zst) for offline inspection without uploading.'
      )}
    </span>
  );
  const exportControl = (
    <Button
      variant="secondary"
      size="small"
      aria-describedby={exportDescriptionId}
      disabled={exporting}
      onClick={() => {
        void handleExportLocal();
      }}
    >
      {exporting ? <Spinner size="small" /> : <Download {...stylex.props(styles.icon)} />}
      {t('settings.about.syncDiagnostics.exportAction', 'Export logs')}
    </Button>
  );

  if (mobile) {
    return (
      <MobileSettingsRowGroup>
        {!remoteDisabled ? (
          <MobileSettingsRow label={optInLabel} helper={optInHelper}>
            {optInControl}
          </MobileSettingsRow>
        ) : null}
        {localExporter ? (
          <MobileSettingsRow label={exportLabel} helper={exportHelper}>
            {exportControl}
          </MobileSettingsRow>
        ) : null}
      </MobileSettingsRowGroup>
    );
  }

  return (
    <>
      {!remoteDisabled ? (
        <CompactRow searchId="about-sync-diagnostics" label={optInLabel} helper={optInHelper}>
          {optInControl}
        </CompactRow>
      ) : null}
      {localExporter ? (
        <CompactRow
          searchId={remoteDisabled ? 'about-sync-diagnostics' : undefined}
          label={exportLabel}
          helper={exportHelper}
        >
          {exportControl}
        </CompactRow>
      ) : null}
    </>
  );
}
