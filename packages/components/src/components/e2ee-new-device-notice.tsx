import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import type { E2eeManagementState } from '@lody/platform';
import type { E2eeWorkspaceMemberProfiles } from '@lody/cloud-api';
import { shortE2eeDeviceId } from '@lody/shared/e2ee-device-notes';
import { useE2eeDeviceNotes } from '@/hooks/use-e2ee-device-notes';
import { useNameList } from '@/hooks/use-name-list';
import { safeStorage } from '@/lib/e2ee-actionable-failure';
import {
  dismissE2eeDeviceAlerts,
  newE2eeDeviceAlerts,
  type NewDeviceAlert,
} from '@/lib/e2ee-new-device-alert';
import { formatLocalizedRelativeTime } from '@/lib/format-relative-time';
import { useWaitsForFirstAnswer } from './e2ee/e2ee-first-answer-context';
import { E2eeNoticeCard } from './e2ee/e2ee-notice-card';

/** Non-blocking notice for devices newly admitted in the verified ledger that this device
 * did not approve. Nothing the server names is used: the list comes from the ledger.
 * `children` is the next prompt. It shows below, because another device may be sending the
 * person to it. Key it by account and workspace. */
export function E2eeNewDeviceNotice({
  workspaceId,
  accountId,
  workspaceName,
  devices,
  memberProfiles,
  onReview,
  children,
}: {
  workspaceId: string;
  accountId: string;
  workspaceName: string;
  /** From the verified ledger: `undefined` until it is read, `null` where it cannot be. */
  devices: E2eeManagementState['devices'] | null | undefined;
  /** Optional display names for another member's devices; never decides what is alerted. */
  memberProfiles?: (input: { workspaceId: string }) => Promise<E2eeWorkspaceMemberProfiles>;
  onReview: () => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const nameList = useNameList();
  const waits = useWaitsForFirstAnswer();
  const notes = useE2eeDeviceNotes(workspaceId);
  const [alerts, setAlerts] = useState<NewDeviceAlert[]>();
  // Holds for this visit even where the dismissal cannot be stored.
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(() => new Set());
  // The first look writes the baseline, so this is an effect rather than a render read.
  useEffect(() => {
    if (devices) setAlerts(newE2eeDeviceAlerts(safeStorage(), accountId, workspaceId, devices));
  }, [devices, accountId, workspaceId]);
  const waiting = (alerts ?? []).filter((alert) => !dismissedIds.has(alert.deviceId));
  // One kind at a time, the viewer's own devices first: "It was me" answers only for those,
  // and another member's devices are acknowledged on their own.
  const own = waiting.some((alert) => alert.own);
  const visibleAlerts = waiting.filter((alert) => alert.own === own);
  const first = visibleAlerts[0];
  const note = first && notes.get(first.deviceId);
  const dismiss = () => {
    const ids = visibleAlerts.map((alert) => alert.deviceId);
    dismissE2eeDeviceAlerts(safeStorage(), accountId, workspaceId, ids);
    setDismissedIds((prev) => new Set([...prev, ...ids]));
  };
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
  const [names, setNames] = useState<Map<string, string>>();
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
        setNames(value);
      },
      () => {
        /* Names are optional; the notice still stands on ledger facts. */
      }
    );
    return () => {
      active = false;
    };
  }, [ownerKey, memberProfiles, workspaceId]);
  // Wait for the answer: the next prompt must not appear and then be moved by this one.
  if (waits && (devices === undefined || (devices && !alerts))) return null;
  // The same place as below the notice, so what comes next stays mounted when that goes.
  if (!first)
    return (
      <>
        {null}
        {children}
      </>
    );
  const count = visibleAlerts.length;
  // Turning on agents admits a machine beside the computer the person already knows.
  const machine = devices?.find((item) => item.deviceId === first.deviceId)?.kind === 'machine';
  const identifier = `${t('e2ee.deviceIdentity.identifier')} ${shortE2eeDeviceId(first.deviceId)}`;
  const device = note?.label
    ? `${t('e2ee.newDevice.named', { device: note.label })} · ${identifier}`
    : identifier;
  const deviceDetail = note?.approvedAt
    ? t('e2ee.newDevice.when', { device, time: formatLocalizedRelativeTime(note.approvedAt, t) })
    : device;
  // Another member's devices are named by their owners so a burst reads as one line.
  // Up to three members are named; beyond that two are named and the rest, including any
  // member whose name is unknown, are counted, so nobody silently drops out of the line.
  const named = ownerIds.flatMap((user) => {
    const name = names?.get(user);
    return name ? [{ name }] : [];
  });
  const listed =
    named.length === ownerIds.length && ownerIds.length <= 3 ? named : named.slice(0, 2);
  const rest = ownerIds.length - listed.length;
  const others = rest > 0 ? [{ name: t('e2ee.newDevice.moreMembers', { count: rest }) }] : [];
  const memberDetail =
    !first.own && listed.length > 0 ? nameList([...listed, ...others]) : undefined;
  // A single device keeps its own label and time after the member's name.
  const detail =
    memberDetail && count === 1
      ? `${memberDetail} · ${deviceDetail}`
      : (memberDetail ?? deviceDetail);
  return (
    <>
      <E2eeNoticeCard
        role="status"
        testId="e2ee-new-device-notice"
        title={
          first.own
            ? count > 1
              ? t('e2ee.newDevice.titleOwnMany', { count, workspace: workspaceName })
              : t(machine ? 'e2ee.newDevice.titleOwnMachine' : 'e2ee.newDevice.titleOwn', {
                  workspace: workspaceName,
                })
            : count > 1
              ? t('e2ee.newDevice.titleOtherMany', { count })
              : t('e2ee.newDevice.titleOther')
        }
        text={
          count > 1 && !memberDetail
            ? `${detail} · ${t('e2ee.newDevice.more', { count: count - 1 })}`
            : detail
        }
        actions={
          <>
            <Button
              size="small"
              variant="secondary"
              data-testid="e2ee-new-device-notice-review"
              onClick={() => {
                // Opening the list removes nothing: an own device that is not theirs keeps
                // the notice until the ledger drops it.
                if (!first.own) dismiss();
                onReview();
              }}
            >
              {t('e2ee.newDevice.reviewOther')}
            </Button>
            <Button
              size="small"
              variant="ghost"
              data-testid="e2ee-new-device-notice-ok"
              onClick={dismiss}
            >
              {/* Only the viewer's own device can be confirmed as "me"; another member's is
                  acknowledged, and reviewed in the device list. */}
              {t(first.own ? 'e2ee.newDevice.ack' : 'e2ee.newDevice.ackOther')}
            </Button>
          </>
        }
      />
      {children}
    </>
  );
}
