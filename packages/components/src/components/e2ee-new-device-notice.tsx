import * as stylex from '@stylexjs/stylex';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldAlert } from 'lucide-react';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import type { E2eeManagementState } from '@lody/platform';
import type { E2eeWorkspaceMemberProfiles } from '@lody/cloud-api';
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
  memberProfiles,
  onReview,
}: {
  workspaceId: string;
  accountId: string;
  runtime?: { managementState?(workspaceId: string): Promise<E2eeManagementState> };
  /** Optional display names for another member's devices; never decides what is alerted. */
  memberProfiles?: (input: { workspaceId: string }) => Promise<E2eeWorkspaceMemberProfiles>;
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
  const waiting = alerts.filter((alert) => !dismissedIds.has(alert.deviceId));
  // One kind at a time, the viewer's own devices first: "That's me" answers only for those,
  // and another member's devices are acknowledged on their own.
  const own = waiting.some((alert) => alert.own);
  const visibleAlerts = waiting.filter((alert) => alert.own === own);
  const dismiss = useCallback(() => {
    const ids = visibleAlerts.map((alert) => alert.deviceId);
    dismissE2eeDeviceAlerts(safeStorage(), accountId, workspaceId, ids);
    setDismissedIds((prev) => new Set([...prev, ...ids]));
    setRevision((n) => n + 1);
  }, [visibleAlerts, accountId, workspaceId]);
  // The members behind the waiting alerts, from the verified ledger rows.
  const ownerIds = [
    ...new Set(
      visibleAlerts.flatMap((alert) => {
        const user = devices?.find((device) => device.deviceId === alert.deviceId)?.cryptoUserId;
        return user ? [user] : [];
      })
    ),
  ];
  // Names are fetched only when another member's devices are waiting: an admin sees who
  // added them, while the viewer's own alerts need no server read. A member who appears
  // later (a new burst while the notice shows) triggers another read.
  const ownerKey = own ? '' : ownerIds.join(',');
  const [names, setNames] = useState<{ scope: string; value: Map<string, string> }>();
  const scope = `${accountId}:${workspaceId}`;
  useEffect(() => {
    if (!ownerKey || !memberProfiles) return undefined;
    let active = true;
    memberProfiles({ workspaceId }).then(
      (reply) => {
        if (!active || reply.workspaceId !== workspaceId) return;
        const value = new Map<string, string>();
        for (const profile of reply.profiles) {
          const name = profile.name?.trim();
          if (name) value.set(profile.cryptoUserId, name);
        }
        setNames({ scope, value });
      },
      () => {
        /* Names are optional; the notice still stands on ledger facts. */
      }
    );
    return () => {
      active = false;
    };
  }, [ownerKey, memberProfiles, workspaceId, scope]);
  const first = visibleAlerts[0];
  if (!first) return null;
  const count = visibleAlerts.length;
  const note = notes.get(first.deviceId);
  const time = note?.approvedAt
    ? new Intl.DateTimeFormat(toIntlLocaleOrEn(i18n.language), {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(note.approvedAt)
    : undefined;
  const deviceDetail = [note?.label ?? shortE2eeDeviceId(first.deviceId), time]
    .filter(Boolean)
    .join(' · ');
  // Another member's devices are named by their owners so a burst reads as one line.
  // Up to three members are named; beyond that two are named and the rest, including any
  // member whose name is unknown, are counted, so nobody silently drops out of the line.
  const known = names?.scope === scope ? names.value : undefined;
  const named = ownerIds.flatMap((user) => {
    const name = known?.get(user);
    return name ? [name] : [];
  });
  const listed =
    named.length === ownerIds.length && ownerIds.length <= 3 ? named : named.slice(0, 2);
  const rest = ownerIds.length - listed.length;
  const memberDetail =
    !first.own && listed.length > 0
      ? new Intl.ListFormat(toIntlLocaleOrEn(i18n.language), {
          style: 'long',
          type: 'conjunction',
        }).format(rest > 0 ? [...listed, t('e2ee.newDevice.moreMembers', { count: rest })] : listed)
      : undefined;
  // A single device keeps its own label and time after the member's name.
  const detail =
    memberDetail && count === 1
      ? `${memberDetail} · ${deviceDetail}`
      : (memberDetail ?? deviceDetail);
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
            {count > 1
              ? t(first.own ? 'e2ee.newDevice.titleOwnMany' : 'e2ee.newDevice.titleOtherMany', {
                  count,
                })
              : t(first.own ? 'e2ee.newDevice.titleOwn' : 'e2ee.newDevice.titleOther')}
          </p>
          <p {...stylex.props(styles.message)}>
            {detail}
            {count > 1 && !memberDetail
              ? ` · ${t('e2ee.newDevice.more', { count: count - 1 })}`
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
          {/* Only the viewer's own device can be confirmed as "me"; another member's is
              acknowledged, and reviewed in the device list. */}
          {t(first.own ? 'e2ee.newDevice.ack' : 'e2ee.newDevice.ackOther')}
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
          {t(first.own ? 'e2ee.newDevice.review' : 'e2ee.newDevice.reviewOther')}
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
