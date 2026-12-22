import {
  cleanE2eeDeviceLabel,
  formatE2eeDeviceLabel,
  shortE2eeDeviceId,
  type E2eeDeviceNote,
  type E2eeDeviceNotes,
} from '@lody/shared/e2ee-device-notes';
import {
  E2eeDeviceNoteIdentity,
  E2eeNoteMarker,
  formatE2eeApprovalTime,
} from '@/components/e2ee/e2ee-device-note';
import {
  isLocalStorageFailure,
  managementFailureKind,
  requestFailureCode,
} from '@/lib/e2ee-actionable-failure';
import { e2eeAccessLoss } from '@/lib/e2ee-member-removal';
import type { E2eeWorkspaceMemberProfiles } from '@lody/cloud-api';
import type { E2eeManagementState } from '@lody/platform';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Collapsible } from '@lody/ui/collapsible';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Field as UiField } from '@lody/ui/field';
import { Input } from '@lody/ui/input';
import { Avatar } from '@lody/ui/avatar';
import { CachedAvatarImage } from '@/components/cached-avatar-img';
import { avatar } from '@lody/ui/avatar/avatar.tokens.stylex';
import { settingsType } from '../type.stylex';
import { Alert } from '@lody/ui/alert';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Info, KeyRound, ShieldCheck, ShieldQuestion, UserPlus, UserRound } from 'lucide-react';
import { Tooltip } from '@lody/ui/tooltip';
import { useState, type ReactNode } from 'react';
import { Dialog } from '@lody/ui/dialog';
import { CompactSection, CompactRow } from '../compact-layout';
import { E2eeWaitingRequestsCallout } from '@/components/pages/e2ee-instant-qr';

const MONO = 'ui-monospace, SFMono-Regular, Menlo, monospace';

const styles = stylex.create({
  deviceRow: {
    display: { default: 'flex', '@media (min-width: 640px)': 'grid' },
    flexDirection: 'column',
    gridTemplateColumns: { default: null, '@media (min-width: 640px)': 'minmax(0, 1fr) auto' },
    alignItems: { default: 'stretch', '@media (min-width: 640px)': 'center' },
    gap: { default: space[2], '@media (min-width: 640px)': space[4] },
    paddingInline: space[4],
    paddingBlock: space[3],
  },
  deviceIdentity: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[3],
    minWidth: 0,
  },
  deviceAvatar: {
    display: 'flex',
    flexShrink: 0,
    alignSelf: 'flex-start',
    paddingBlockStart: `calc((1em * ${settingsType.leading} - ${avatar.sizeMini}) / 2)`,
  },
  deviceBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: '3px',
    minWidth: 0,
    flexGrow: 1,
  },
  deviceTitleRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space[2],
    rowGap: space[1],
    minWidth: 0,
  },
  deviceTitle: {
    margin: 0,
    fontSize: text.bodySize,
    fontWeight: 500,
    lineHeight: settingsType.leading,
    color: colors.label,
    overflowWrap: 'anywhere',
  },
  identifiers: { maxWidth: '100%', minWidth: 0 },
  deviceMetaLine: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space[1.5],
    rowGap: '2px',
    fontSize: text.footnoteSize,
    lineHeight: settingsType.leading,
    color: colors.secondaryLabel,
  },
  deviceMetaDot: {
    color: colors.tertiaryLabel,
    userSelect: 'none',
  },
  deviceActions: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: { default: 'flex-start', '@media (min-width: 640px)': 'flex-end' },
    marginInlineStart: {
      default: `calc(${avatar.sizeMini} + ${space[3]})`,
      '@media (min-width: 640px)': 0,
    },
  },
  revokeButton: {
    paddingInline: { default: 0, '@media (min-width: 640px)': space[2] },
    color: {
      default: colors.secondaryLabel,
      ':hover': colors.destructive,
      ':focus-visible': colors.destructive,
    },
    backgroundColor: {
      default: 'transparent',
      ':hover': `color-mix(in oklab, ${colors.destructive} 10%, transparent)`,
      ':focus-visible': `color-mix(in oklab, ${colors.destructive} 10%, transparent)`,
    },
  },
  panel: { display: 'flex', flexDirection: 'column', gap: space[4] },
  glyph: {
    display: 'inline-grid',
    placeItems: 'center',
    flexShrink: 0,
    width: 28,
    height: 28,
    borderRadius: radius.medium,
    backgroundColor: colors.secondaryBackground,
    color: colors.secondaryLabel,
  },
  glyphSecure: { color: colors.success },
  glyphAttention: { color: colors.warning },
  error: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: space[3],
    paddingBlock: space[2],
  },
  detail: { display: 'block', overflowWrap: 'anywhere' },
  identifierTriggerButton: {
    minHeight: '20px',
    fontWeight: 400,
    color: { default: colors.tertiaryLabel, ':hover': colors.secondaryLabel },
  },
  identifierTrigger: {
    fontSize: text.footnoteSize,
    fontWeight: 400,
    fontVariantNumeric: 'tabular-nums',
    letterSpacing: 'normal',
    lineHeight: settingsType.leading,
    textAlign: 'start',
    whiteSpace: 'normal',
    overflowWrap: 'anywhere',
  },
  identifierDetails: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    paddingBlockStart: space[1.5],
  },
  key: {
    fontFamily: MONO,
    fontVariantNumeric: 'tabular-nums',
    color: colors.tertiaryLabel,
    fontSize: text.captionSize,
    overflowWrap: 'anywhere',
  },
  confirmField: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
  },
});

function Glyph(props: { children: ReactNode; tone?: 'secure' | 'attention' }) {
  return (
    <span
      aria-hidden="true"
      {...stylex.props(
        styles.glyph,
        props.tone === 'secure' && styles.glyphSecure,
        props.tone === 'attention' && styles.glyphAttention
      )}
    >
      {props.children}
    </span>
  );
}

type ErrorAction = 'retry' | 'settings' | 'authorize';
/** One card per failure: a conclusion, the reason with what is still safe, and the one
 * next step that does something. Restart and operator work have no button here. */
function errorCard(error: unknown): { kind: string; action?: ErrorAction } {
  const cause = typeof error === 'string' ? new Error(error) : error;
  const code = requestFailureCode(cause);
  if (e2eeAccessLoss(cause) || code === 'e2ee_device_revoked' || code === 'e2ee_member_removed')
    return { kind: 'revoked' };
  if (code === 'e2ee_restart-required' || code === 'restart-required') return { kind: 'restart' };
  if (code === 'e2ee_local-history-recovery-required' || code === 'e2ee_trusted-pin-unavailable')
    return { kind: 'localRecovery', action: 'settings' };
  if (code === 'e2ee_management_operator_required') return { kind: 'operator' };
  if (/^e2ee_(?:missing-binding|account_unavailable|not_open|account_mismatch)$/.test(code ?? ''))
    return { kind: 'identity', action: 'authorize' };
  if (code === 'e2ee_rotation_candidate_unavailable') return { kind: 'candidate', action: 'retry' };
  if (code === 'e2ee_invalid-input' || code === 'invalid-input')
    return { kind: 'invalid', action: 'retry' };
  if (isLocalStorageFailure(cause)) return { kind: 'storage', action: 'retry' };
  switch (managementFailureKind(cause)) {
    case 'unauthorized':
      return { kind: 'manager' };
    case 'conflict':
      return { kind: 'conflict', action: 'retry' };
    case 'network':
      return { kind: 'network', action: 'retry' };
    default:
      return { kind: 'retry', action: 'retry' };
  }
}

interface PanelState {
  state?: E2eeManagementState;
  busy?: boolean;
  error?: unknown;
  /** A link join request waits for this manager's approval. */
  joinRequests?: boolean;
}

/** What needs a decision now: key update and waiting join requests. */
export function E2eeAttentionRows({
  state,
  busy,
  joinRequests = false,
  onUpdate,
  onReview,
}: PanelState & { onUpdate: () => void; onReview?: () => void }) {
  const { t } = useTranslation();
  const needsUpdate = state?.rotationRequired || state?.updatePending;
  // Another window's command is running: show it busy, not a button that would refuse.
  const updating = busy || !!state?.updateInProgress;
  return (
    <>
      {needsUpdate && (
        <CompactRow
          leading={
            <Glyph tone="attention">
              <KeyRound size={16} />
            </Glyph>
          }
          label={t('e2ee.security.attention')}
          helper={t(state?.mayRotate ? 'e2ee.security.required' : 'e2ee.security.useManager')}
        >
          {state?.mayRotate && (
            <Button variant="primary" disabled={updating} onClick={onUpdate}>
              {t(updating ? 'e2ee.security.updating' : 'e2ee.security.complete')}
            </Button>
          )}
        </CompactRow>
      )}
      {joinRequests && (
        <CompactRow
          leading={
            <Glyph tone="attention">
              <UserPlus size={16} />
            </Glyph>
          }
          label={t('e2ee.security.joinRequests')}
          helper={t('e2ee.security.joinRequestsHelp')}
        >
          {onReview && (
            <Button variant="primary" disabled={busy} onClick={onReview}>
              {t('e2ee.security.review')}
            </Button>
          )}
        </CompactRow>
      )}
    </>
  );
}

interface ErrorSteps {
  onRetry: () => void;
  /** General only: opens the encryption settings. */
  onOpenSettings?: () => void;
  /** Encryption settings only: opens the page where this device is authorized again. */
  onAuthorize?: () => void;
}

function ErrorRow(props: ErrorSteps & { error: unknown; busy?: boolean }) {
  const { t } = useTranslation();
  const card = errorCard(props.error);
  const step =
    card.action === undefined
      ? undefined
      : card.action === 'authorize' && props.onAuthorize
        ? { run: props.onAuthorize, label: 'e2ee.failure.action.devices', primary: true }
        : card.action !== 'retry' && props.onOpenSettings
          ? { run: props.onOpenSettings, label: 'e2ee.security.openSettings', primary: true }
          : { run: props.onRetry, label: 'e2ee.failure.action.refresh', primary: false };
  return (
    <div {...stylex.props(styles.error)}>
      <Alert.Root tone="warning" data-security-error={card.kind}>
        <Alert.Title>{t(`e2ee.security.error.${card.kind}.title`)}</Alert.Title>
        <Alert.Description>{t(`e2ee.security.error.${card.kind}.body`)}</Alert.Description>
        {step && (
          <Alert.Actions>
            <Button
              {...(step.primary ? {} : { variant: 'secondary' as const })}
              disabled={props.busy}
              onClick={step.run}
            >
              {t(step.label)}
            </Button>
          </Alert.Actions>
        )}
      </Alert.Root>
    </div>
  );
}

const effectiveError = (state: E2eeManagementState | undefined, error: unknown) =>
  error ?? (state?.recoveryIssue ? 'e2ee_rotation_candidate_unavailable' : undefined);

/** Settings entry for an encrypted workspace: one status line, the work that needs a
 * decision now, and the way into the encryption settings. Native facts only. */
export function E2eeSecurityPanel({
  state,
  busy,
  error: actionError,
  joinRequests = false,
  onUpdate,
  onRetry,
  onOpen,
}: PanelState & {
  onUpdate: () => void;
  onRetry: () => void;
  /** Opens the encryption settings, at their devices, or the member settings. */
  onOpen?: (target: 'encryption' | 'devices' | 'members') => void;
}) {
  const { t } = useTranslation();
  const error = effectiveError(state, actionError);
  // When the failure card's one step opens the encryption settings, the status row neither
  // repeats the explanation nor offers a second button for them.
  const cardAction = error ? errorCard(error).action : undefined;
  const cardOpens = !!onOpen && (cardAction === 'settings' || cardAction === 'authorize');
  const hasAttention = Boolean(state?.rotationRequired || state?.updatePending || joinRequests);
  return (
    <div {...stylex.props(styles.panel)}>
      <CompactSection title={t('e2ee.security.title')}>
        <CompactRow
          leading={
            <Glyph tone={cardOpens ? 'attention' : 'secure'}>
              {cardOpens ? <ShieldQuestion size={16} /> : <ShieldCheck size={16} />}
            </Glyph>
          }
          label={t('e2ee.security.current')}
        >
          {/* The primary step leads, so a wrapped row on a phone never strands the
              help icon in the glyph column. */}
          {/* Adding a device is the everyday task; everything else is one step further. */}
          {onOpen && !cardOpens && (
            <Button
              variant={hasAttention ? 'secondary' : 'primary'}
              data-testid="e2ee-security-add-device"
              disabled={busy}
              onClick={() => onOpen('devices')}
            >
              {t('e2ee.security.addDevice')}
            </Button>
          )}
          {onOpen && !cardOpens && (
            <Button
              variant="secondary"
              data-testid="e2ee-security-open-settings"
              disabled={busy}
              onClick={() => onOpen('encryption')}
            >
              {t('e2ee.security.openSettings')}
            </Button>
          )}
          {!cardOpens && (
            <Tooltip.Root>
              <Tooltip.Trigger
                render={
                  <Button variant="ghost" size="small" icon aria-label={t('e2ee.security.about')}>
                    <Info size={15} aria-hidden="true" />
                  </Button>
                }
              />
              <Tooltip.Content side="left">{t('e2ee.security.aboutHelp')}</Tooltip.Content>
            </Tooltip.Root>
          )}
        </CompactRow>
        <E2eeAttentionRows
          state={state}
          busy={busy}
          joinRequests={joinRequests}
          onUpdate={onUpdate}
          onReview={onOpen && (() => onOpen('members'))}
        />
        <E2eeWaitingRequestsCallout />
        {error != null && (
          <ErrorRow
            error={error}
            busy={busy}
            onRetry={onRetry}
            {...(onOpen ? { onOpenSettings: () => onOpen('encryption') } : {})}
          />
        )}
      </CompactSection>
    </div>
  );
}

/** The first card of Settings > Encryption: what is protected, the workspace key, and
 * waiting join requests. The key row always answers whether a replacement is due. */
export function E2eeEncryptionStatus({
  state,
  busy,
  error: actionError,
  joinRequests = false,
  onUpdate,
  onReview,
  ...steps
}: PanelState & { onUpdate: () => void; onReview: () => void } & ErrorSteps) {
  const { t } = useTranslation();
  const error = effectiveError(state, actionError);
  const needsUpdate = state?.rotationRequired || state?.updatePending;
  return (
    <CompactSection>
      <CompactRow
        leading={
          <Glyph tone="secure">
            <ShieldCheck size={16} />
          </Glyph>
        }
        label={t('e2ee.security.current')}
        helper={t('e2ee.security.aboutHelp')}
      />
      {state && !needsUpdate && (
        <CompactRow
          leading={
            <Glyph>
              <KeyRound size={16} />
            </Glyph>
          }
          label={t('e2ee.security.key')}
          helper={t('e2ee.security.keyCurrent')}
        />
      )}
      <E2eeAttentionRows
        state={state}
        busy={busy}
        joinRequests={joinRequests}
        onUpdate={onUpdate}
        onReview={onReview}
      />
      {error != null && <ErrorRow {...steps} error={error} busy={busy} />}
    </CompactSection>
  );
}

/** Display name and facts a machine already publishes in the workspace machine directory. */
export type E2eeDeviceMachineLabel = { name?: string; os?: string; cliVersion?: string };
const MACHINE_OS: Readonly<Record<string, string>> = {
  darwin: 'macOS',
  linux: 'Linux',
  win32: 'Windows',
};

/**
 * The text naming one ledger device, or undefined to show its type and ID. Only workspace
 * content and this host's own facts count: server-stored device labels never name a device
 * someone may be about to revoke.
 */
export function e2eeDeviceLabel(
  device: E2eeManagementState['devices'][number],
  note: E2eeDeviceNote | undefined,
  localLabel: string | undefined,
  machine: E2eeDeviceMachineLabel | undefined
): string | undefined {
  if (note?.label) return note.label;
  if (device.self && device.kind === 'personal') return localLabel;
  if (device.kind !== 'machine' || !machine?.name?.trim()) return undefined;
  return formatE2eeDeviceLabel({
    name: machine.name,
    os: machine.os && (MACHINE_OS[machine.os] ?? machine.os),
  });
}

/** Every authorized device and machine, with revoke. The key update a revoke leaves
 * behind is in the status card. Native facts only; main rechecks each action. */
export function E2eeDevicesPanel({
  state,
  directory,
  notes,
  localLabel,
  machines,
  workspaceId,
  workspaceName,
  busy,
  error,
  onRevoke,
  onRevokeAndRotate,
  onOpenRecovery,
  onRetry,
  onAuthorize,
}: Omit<PanelState, 'joinRequests'> & {
  /** Account names and avatars of device owners; its device labels are not used. */
  directory?: E2eeWorkspaceMemberProfiles;
  /** Device notes from the open workspace's encrypted content. */
  notes?: E2eeDeviceNotes;
  /** This host's own label, used only for the row marked as this device. */
  localLabel?: string;
  /** Workspace machine directory keyed by machine ID, used only for machine rows. */
  machines?: ReadonlyMap<string, E2eeDeviceMachineLabel>;
  /** Fallback target to confirm irreversible last-device revocation when name is empty. */
  workspaceId?: string;
  /** Workspace display name required to confirm irreversible last-device revocation. */
  workspaceName?: string;
  onRevoke: (key: string, confirmation?: { confirmedRecoveryOnly: true }) => void | Promise<void>;
  /** Revoke a device of this member and publish a new key in one record (tag 12). */
  onRevokeAndRotate?: (key: string) => void | Promise<void>;
  /** Opens recovery setup when revoking the last personal device without a backup. */
  onOpenRecovery?: () => void;
  onRetry: () => void;
  onAuthorize?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [confirmKey, setConfirmKey] = useState<string | null>(null);
  const [confirmingIrreversible, setConfirmingIrreversible] = useState(false);
  const [typedWorkspaceName, setTypedWorkspaceName] = useState('');
  const [revoking, setRevoking] = useState(false);
  const updating = busy || revoking || !!state?.updateInProgress;
  const confirmDevice = confirmKey
    ? state?.devices.find((device) => device.key === confirmKey)
    : undefined;
  const lastPersonalWithoutRecovery = Boolean(
    confirmDevice?.requiresRecoveryConfirmation && confirmDevice.recoveryDeviceAvailable !== true
  );
  const confirmTarget = (workspaceName ?? '').trim() || (workspaceId ?? '').trim();
  const workspaceNameMatches = confirmTarget.length > 0 && typedWorkspaceName === confirmTarget;
  const noteOf = (device: E2eeManagementState['devices'][number]) =>
    device.deviceId ? notes?.get(device.deviceId) : undefined;
  const labelOf = (device: E2eeManagementState['devices'][number]) =>
    e2eeDeviceLabel(
      device,
      noteOf(device),
      localLabel,
      device.machineId ? machines?.get(device.machineId) : undefined
    );
  const mayRevokeAndRotate =
    !!onRevokeAndRotate &&
    !!confirmDevice?.mayRevokeAndRotate &&
    !confirmDevice.self &&
    !lastPersonalWithoutRecovery;
  const closeConfirm = () => {
    setConfirmKey(null);
    setConfirmingIrreversible(false);
    setTypedWorkspaceName('');
  };
  const run = (action: () => void | Promise<void>) => {
    setRevoking(true);
    void Promise.resolve(action()).finally(() => {
      setRevoking(false);
      closeConfirm();
    });
  };
  return (
    <div {...stylex.props(styles.panel)}>
      {error != null && (
        <ErrorRow error={error} busy={busy} onRetry={onRetry} onAuthorize={onAuthorize} />
      )}
      {state && state.devices.length > 0 && (
        <CompactSection title={t('e2ee.security.devices')} boxed>
          {state.devices.map((device) => {
            const ownerProfile = directory?.profiles.find(
              (entry) => entry.cryptoUserId === device.cryptoUserId
            );
            const owner = cleanE2eeDeviceLabel(ownerProfile?.name);
            const label = labelOf(device);
            const approvedAt = noteOf(device)?.approvedAt;
            const type = t(`e2ee.deviceIdentity.${device.kind}`);
            const info = [
              label ? type : '',
              approvedAt
                ? t('e2ee.deviceIdentity.approvedAt', {
                    time: formatE2eeApprovalTime(approvedAt, i18n?.language),
                  })
                : '',
            ]
              .filter(Boolean)
              .join(' · ');
            return (
              <div key={device.key} {...stylex.props(styles.deviceRow)}>
                <div {...stylex.props(styles.deviceIdentity)}>
                  <span {...stylex.props(styles.deviceAvatar)}>
                    <Avatar.Root
                      size="mini"
                      aria-hidden="true"
                      data-testid="e2ee-device-owner-avatar"
                    >
                      <CachedAvatarImage src={ownerProfile?.image} alt="" />
                      <Avatar.Fallback>
                        {owner ? owner.slice(0, 1).toUpperCase() : <UserRound size={12} />}
                      </Avatar.Fallback>
                    </Avatar.Root>
                  </span>
                  <div {...stylex.props(styles.deviceBody)}>
                    <div {...stylex.props(styles.deviceTitleRow)}>
                      <p {...stylex.props(styles.deviceTitle)}>
                        <bdi>{owner ?? t('e2ee.deviceIdentity.ownerUnknown')}</bdi>
                        {' · '}
                        <bdi>{label ?? type}</bdi>
                        {noteOf(device)?.label && <E2eeNoteMarker />}
                      </p>
                      {device.self && <Badge tone="success">{t('e2ee.security.thisDevice')}</Badge>}
                    </div>
                    <Collapsible.Root {...stylex.props(styles.identifiers)}>
                      <div {...stylex.props(styles.deviceMetaLine)}>
                        {info && <span {...stylex.props(styles.detail)}>{info}</span>}
                        {info && (
                          <span aria-hidden="true" {...stylex.props(styles.deviceMetaDot)}>
                            ·
                          </span>
                        )}
                        <Collapsible.Trigger
                          render={
                            <Button
                              variant="link"
                              size="small"
                              xstyle={styles.identifierTriggerButton}
                              data-testid="e2ee-device-details"
                              data-device-key={device.key}
                            />
                          }
                        >
                          <span {...stylex.props(styles.identifierTrigger)}>
                            {t('e2ee.deviceIdentity.identifier')}
                            {device.deviceId && ` · ${shortE2eeDeviceId(device.deviceId)}`}
                          </span>
                        </Collapsible.Trigger>
                      </div>
                      <Collapsible.Panel>
                        <div {...stylex.props(styles.identifierDetails)}>
                          {!label && (
                            <span {...stylex.props(styles.detail)}>
                              {t('e2ee.deviceIdentity.detailsUnavailable')}
                            </span>
                          )}
                          {device.deviceId && (
                            <span {...stylex.props(styles.detail, styles.key)}>
                              {device.deviceId}
                            </span>
                          )}
                          {device.machineId && (
                            <span {...stylex.props(styles.detail, styles.key)}>
                              {device.machineId}
                            </span>
                          )}
                        </div>
                      </Collapsible.Panel>
                    </Collapsible.Root>
                  </div>
                </div>
                {device.mayRevoke && (
                  <span {...stylex.props(styles.deviceActions)}>
                    <Button
                      data-testid="e2ee-device-revoke"
                      data-device-key={device.key}
                      variant="ghost"
                      size="small"
                      xstyle={styles.revokeButton}
                      disabled={updating}
                      onClick={() => {
                        setConfirmingIrreversible(false);
                        setTypedWorkspaceName('');
                        setConfirmKey(device.key);
                      }}
                    >
                      {t('e2ee.security.revoke')}
                    </Button>
                  </span>
                )}
              </div>
            );
          })}
        </CompactSection>
      )}
      <Dialog.Root
        open={confirmKey !== null}
        onOpenChange={(open) => {
          if (!open && !updating) closeConfirm();
        }}
      >
        <Dialog.Content
          data-testid={
            confirmDevice?.requiresRecoveryConfirmation
              ? 'e2ee-last-personal-confirm'
              : 'e2ee-device-revoke-confirm'
          }
          width={440}
        >
          <Dialog.Header>
            <Dialog.Title>
              {t(
                confirmDevice?.requiresRecoveryConfirmation
                  ? 'e2ee.security.lastPersonalTitle'
                  : 'e2ee.security.revokeConfirmTitle'
              )}
            </Dialog.Title>
            <Dialog.Description>
              {t(
                confirmDevice?.requiresRecoveryConfirmation
                  ? lastPersonalWithoutRecovery
                    ? 'e2ee.security.lastPersonalNoRecovery'
                    : 'e2ee.security.lastPersonalWarning'
                  : 'e2ee.security.revokeConfirmBody'
              )}
            </Dialog.Description>
          </Dialog.Header>
          {confirmDevice && (
            <E2eeDeviceNoteIdentity
              deviceId={confirmDevice.deviceId}
              kind={confirmDevice.kind}
              note={noteOf(confirmDevice)}
              fallbackLabel={labelOf(confirmDevice)}
            />
          )}
          {confirmDevice?.self && (
            <Alert.Root tone="danger" data-testid="e2ee-revoke-self-warning">
              <Alert.Description>{t('e2ee.security.revokeSelfWarning')}</Alert.Description>
            </Alert.Root>
          )}
          {lastPersonalWithoutRecovery && confirmingIrreversible && (
            <>
              <Alert.Root tone="danger" data-testid="e2ee-last-personal-irreversible-warning">
                <Alert.Description>{t('e2ee.security.lastPersonalIrreversible')}</Alert.Description>
              </Alert.Root>
              <div {...stylex.props(styles.confirmField)}>
                <UiField.Label htmlFor="e2ee-last-personal-workspace-name">
                  {t('e2ee.security.lastPersonalTypeToConfirm', {
                    workspace: confirmTarget,
                  })}
                </UiField.Label>
                <Input
                  id="e2ee-last-personal-workspace-name"
                  data-testid="e2ee-last-personal-workspace-input"
                  value={typedWorkspaceName}
                  disabled={updating}
                  onChange={(event) => setTypedWorkspaceName(event.target.value)}
                  placeholder={t('workspace.danger.deleteWorkspace.inputPlaceholder')}
                />
              </div>
            </>
          )}
          {mayRevokeAndRotate && (
            <Alert.Root tone="neutral" data-testid="e2ee-revoke-rotate-hint">
              <Alert.Description>{t('e2ee.security.revokeAndRotateHint')}</Alert.Description>
            </Alert.Root>
          )}
          <Dialog.Footer>
            <Button variant="ghost" disabled={updating} onClick={closeConfirm}>
              {t('common.cancel')}
            </Button>
            {lastPersonalWithoutRecovery && !confirmingIrreversible ? (
              <>
                <Button
                  variant="secondary"
                  tone="destructive"
                  disabled={updating}
                  data-testid="e2ee-last-personal-proceed"
                  onClick={() => {
                    setTypedWorkspaceName('');
                    setConfirmingIrreversible(true);
                  }}
                >
                  {t('e2ee.security.revokeAnyway')}
                </Button>
                {onOpenRecovery && (
                  <Button
                    variant="primary"
                    disabled={updating}
                    data-testid="e2ee-last-personal-setup-recovery"
                    onClick={() => {
                      closeConfirm();
                      onOpenRecovery();
                    }}
                  >
                    {t('e2ee.security.setupRecoveryFirst')}
                  </Button>
                )}
              </>
            ) : (
              <Button
                tone="destructive"
                disabled={updating || (lastPersonalWithoutRecovery && !workspaceNameMatches)}
                data-testid={
                  confirmDevice?.requiresRecoveryConfirmation
                    ? 'e2ee-last-personal-revoke'
                    : 'e2ee-device-revoke-confirm-action'
                }
                onClick={() => {
                  if (!confirmKey || updating) return;
                  if (lastPersonalWithoutRecovery && !workspaceNameMatches) return;
                  const keyToRevoke = confirmKey;
                  const confirmation = confirmDevice?.requiresRecoveryConfirmation
                    ? ({ confirmedRecoveryOnly: true } as const)
                    : undefined;
                  run(() => onRevoke(keyToRevoke, confirmation));
                }}
              >
                {t('e2ee.security.revoke')}
              </Button>
            )}
            {mayRevokeAndRotate && (
              <Button
                tone="destructive"
                disabled={updating}
                data-testid="e2ee-device-revoke-rotate-action"
                onClick={() => {
                  if (!confirmKey || updating) return;
                  const keyToRevoke = confirmKey;
                  run(() => onRevokeAndRotate!(keyToRevoke));
                }}
              >
                {t('e2ee.security.revokeAndRotate')}
              </Button>
            )}
          </Dialog.Footer>
        </Dialog.Content>
      </Dialog.Root>
    </div>
  );
}
