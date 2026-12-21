import * as stylex from '@stylexjs/stylex';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldAlert } from 'lucide-react';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import type { E2eeManagementState } from '@lody/platform';
import { shortE2eeDeviceId } from '@lody/shared/e2ee-device-notes';
import { useE2eeDeviceNotes } from '@/hooks/use-e2ee-device-notes';
import { safeStorage } from '@/lib/e2ee-actionable-failure';
import {
  dismissE2eeDeviceAlerts,
  newE2eeDeviceAlerts,
  type NewDeviceAlert,
} from '@/lib/e2ee-new-device-alert';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { subscribeE2eeLedgerChanges } from '../providers/e2ee-runtime-notifications';

/** Non-blocking notice for devices newly admitted in the verified ledger that this device
 * did not approve. Nothing the server names is used: the list comes from the ledger. */
export function E2eeNewDeviceNotice({
  workspaceId,
  accountId,
  runtime,
  onReview,
}: {
  workspaceId: string;
  accountId: string;
  runtime?: { managementState?(workspaceId: string): Promise<E2eeManagementState> };
  onReview: () => void;
}) {
  const { t, i18n } = useTranslation();
  const notes = useE2eeDeviceNotes(workspaceId);
  const [devices, setDevices] = useState<E2eeManagementState['devices']>();
  const [revision, setRevision] = useState(0);
  const read = runtime?.managementState;
  useEffect(() => {
    if (!read) return undefined;
    let active = true;
    const load = () =>
      void read
        .call(runtime, workspaceId)
        .then((state) => active && setDevices(state.devices))
        .catch(() => undefined);
    load();
    window.addEventListener('focus', load);
    const stop = subscribeE2eeLedgerChanges(accountId, workspaceId, load);
    return () => {
      active = false;
      window.removeEventListener('focus', load);
      stop();
    };
  }, [read, runtime, accountId, workspaceId]);
  const [alerts, setAlerts] = useState<NewDeviceAlert[]>([]);
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    setDismissedIds(new Set());
  }, [accountId, workspaceId]);
  // The first look writes the baseline, so this is an effect rather than a render read.
  useEffect(() => {
    setAlerts(devices ? newE2eeDeviceAlerts(safeStorage(), accountId, workspaceId, devices) : []);
  }, [devices, accountId, workspaceId, revision]);
  const visibleAlerts = alerts.filter((alert) => !dismissedIds.has(alert.deviceId));
  const dismiss = useCallback(() => {
    const ids = visibleAlerts.map((alert) => alert.deviceId);
    dismissE2eeDeviceAlerts(safeStorage(), accountId, workspaceId, ids);
    setDismissedIds((prev) => new Set([...prev, ...ids]));
    setRevision((n) => n + 1);
  }, [visibleAlerts, accountId, workspaceId]);
  const first = visibleAlerts[0];
  if (!first) return null;
  const note = notes.get(first.deviceId);
  const time = note?.approvedAt
    ? new Intl.DateTimeFormat(toIntlLocaleOrEn(i18n.language), {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(note.approvedAt)
    : undefined;
  const detail = [note?.label ?? shortE2eeDeviceId(first.deviceId), time]
    .filter(Boolean)
    .join(' · ');
  return (
    <section
      role="status"
      aria-labelledby="e2ee-new-device-notice-title"
      data-testid="e2ee-new-device-notice"
      {...stylex.props(styles.card)}
    >
      <ShieldAlert size={24} aria-hidden="true" {...stylex.props(styles.icon)} />
      <div {...stylex.props(styles.body)}>
        <div {...stylex.props(styles.copy)}>
          <p id="e2ee-new-device-notice-title" {...stylex.props(styles.title)}>
            {t(first.own ? 'e2ee.newDevice.titleOwn' : 'e2ee.newDevice.titleOther')}
          </p>
          <p {...stylex.props(styles.message)}>
            {detail}
            {visibleAlerts.length > 1
              ? ` · ${t('e2ee.newDevice.more', { count: visibleAlerts.length - 1 })}`
              : ''}
          </p>
        </div>
        <Button
          size="small"
          variant="secondary"
          shape="pill"
          data-testid="e2ee-new-device-notice-ok"
          onClick={dismiss}
        >
          {t('e2ee.newDevice.ack')}
        </Button>
        <Button
          size="small"
          variant="ghost"
          shape="pill"
          data-testid="e2ee-new-device-notice-review"
          onClick={() => {
            dismiss();
            onReview();
          }}
        >
          {t('e2ee.newDevice.review')}
        </Button>
      </div>
    </section>
  );
}

const styles = stylex.create({
  card: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: space[4],
    padding: space[4],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    color: colors.label,
  },
  icon: { flexShrink: 0, color: colors.secondaryLabel },
  body: {
    display: 'flex',
    flexGrow: 1,
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space[3],
    rowGap: space[2],
    minWidth: 0,
  },
  copy: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    flexGrow: 1,
    flexBasis: '16rem',
    minWidth: 0,
  },
  title: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 500,
  },
  message: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
});
