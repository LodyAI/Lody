import { cleanE2eeDeviceLabel, type E2eeDeviceNotes } from '@lody/shared/e2ee-device-notes';
import { formatE2eeApprovalTime } from '../e2ee/e2ee-device-note';
import { managementFailureKind } from '@/lib/e2ee-actionable-failure';
import { E2eeDiagnosticCode } from '@/components/e2ee-diagnostic-code';
import { usePageFailure } from '@/hooks/use-page-failure';
import { E2eeMemberActions, type E2eeMemberManagement } from './e2ee-member-actions';
import * as stylex from '@stylexjs/stylex';
import { Accordion } from '@lody/ui/accordion';
import { Alert } from '@lody/ui/alert';
import { Avatar } from '@lody/ui/avatar';
import { CachedAvatarImage } from '@/components/cached-avatar-img';
import { Button } from '@lody/ui/button';
import { Collapsible } from '@lody/ui/collapsible';
import { Spinner } from '@lody/ui/spinner';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text as type } from '@lody/ui/tokens/scales.stylex';
import {
  Children,
  Fragment,
  isValidElement,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronLeft, RefreshCw } from 'lucide-react';
import type { TFunction } from 'i18next';
import { ledgerRecordFields, type VerifiedLedgerHistory } from '@/lib/e2ee-ledger-history';
import {
  ledgerOverview,
  shortId,
  type LedgerEventSummary,
  type LedgerMemberLabel,
  type LedgerOverview,
} from '@/lib/e2ee-ledger-overview';
import { custodyFailureMessages, type E2eeControlFailure } from '@/lib/e2ee-control-failure';
import { LedgerVerificationCard } from './e2ee-ledger-verification';
import { E2eeConsoleSection, type E2eeConsoleTab } from '@/components/pages/e2ee-console-section';
import { copyTextToClipboard } from '@/lib/clipboard';
import { CompactSection } from '../settings/compact-layout';
import { useKeyReplacement } from '../settings/e2ee/key-replacement';
import { SettingsPageActions } from '../settings/settings-page-header';
import { settingsSurface as surface } from '../settings/surface';

const MONO = 'ui-monospace, SFMono-Regular, Menlo, monospace';

const styles = stylex.create({
  helpIds: {
    display: 'grid',
    gridTemplateColumns: 'max-content minmax(0, 1fr)',
    columnGap: space[3],
    rowGap: space[1],
    marginTop: space[2],
    fontSize: type.footnoteSize,
  },
  id: {
    margin: 0,
    fontFamily: MONO,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
    userSelect: 'text',
  },
  section: { display: 'flex', flexDirection: 'column', gap: space[2] },
  history: {
    paddingInline: space[4],
    borderRadius: radius.large,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
  },
  eventRow: { display: 'flex', alignItems: 'baseline', gap: space[3], minWidth: 0 },
  eventIndex: {
    color: colors.tertiaryLabel,
    fontSize: type.footnoteSize,
    fontVariantNumeric: 'tabular-nums',
    minWidth: '1.6em',
  },
  eventText: {
    flexGrow: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    textAlign: 'start',
    fontWeight: 400,
  },
  omittedRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    flexWrap: 'wrap',
    paddingBlock: space[3],
    boxShadow: {
      default: `inset 0 -1px 0 ${colors.separator}`,
      ':last-child': 'none',
    },
  },
  omittedText: {
    flexGrow: 1,
    minWidth: 0,
    color: colors.tertiaryLabel,
    fontSize: type.footnoteSize,
    lineHeight: type.footnoteLeading,
  },
  fields: {
    display: 'grid',
    gridTemplateColumns: {
      default: 'minmax(96px, max-content) minmax(0, 1fr)',
      '@media (max-width: 520px)': 'minmax(0, 1fr)',
    },
    columnGap: space[4],
    rowGap: space[1.5],
    alignItems: 'baseline',
    margin: 0,
    fontSize: type.footnoteSize,
  },
  fieldName: { color: colors.tertiaryLabel },
  value: {
    margin: 0,
    overflowWrap: 'anywhere',
    fontFamily: MONO,
    fontSize: type.captionSize,
    lineHeight: type.footnoteLeading,
    userSelect: 'text',
  },
  fieldPair: { display: 'contents' },
  raw: {
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    padding: space[3],
    marginTop: space[2],
    borderRadius: radius.small,
    backgroundColor: colors.secondaryBackground,
    fontFamily: MONO,
    fontSize: type.captionSize,
    color: colors.secondaryLabel,
  },
  rawToggle: { color: colors.tertiaryLabel, fontSize: type.footnoteSize, cursor: 'pointer' },
  panel: { display: 'flex', flexDirection: 'column', gap: space[3], paddingBottom: space[2] },
  footer: {
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    paddingInline: space[1],
    color: colors.tertiaryLabel,
    fontSize: type.footnoteSize,
  },
  quiet: { color: colors.tertiaryLabel, fontSize: type.footnoteSize },
  loadingRow: { display: 'flex', alignItems: 'center', gap: space[2] },
  muted: { color: colors.secondaryLabel },
  page: {
    boxSizing: 'border-box',
    height: { default: '100vh', '@supports (height: 100dvh)': '100dvh' },
    overflowY: 'auto',
    backgroundColor: colors.background,
    color: colors.label,
    paddingTop: `max(${space[6]}, env(safe-area-inset-top))`,
    paddingBottom: `max(${space[6]}, env(safe-area-inset-bottom))`,
    paddingInline: { default: space[6], '@media (max-width: 520px)': space[4] },
    fontSize: type.bodySize,
    lineHeight: 1.45,
  },
  column: {
    maxWidth: 640,
    marginInline: 'auto',
    display: 'flex',
    flexDirection: 'column',
    gap: space[6],
  },
  pageHeader: { display: 'flex', alignItems: 'center', gap: space[2] },
  pageTitle: {
    flexGrow: 1,
    minWidth: 0,
    margin: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: type.titleSize,
    lineHeight: type.titleLeading,
    fontWeight: 600,
  },
  sections: { display: 'flex', flexDirection: 'column', gap: space[6], minWidth: 0 },
  group: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    minWidth: 0,
    paddingTop: space[3],
  },
  /** Name, role and menu stay on one line at every width. */
  memberRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    paddingInline: space[4],
    paddingBlock: space[2],
  },
  memberText: { flexGrow: 1, minWidth: 0, overflowWrap: 'anywhere' },
  groupTitle: {
    margin: 0,
    fontSize: type.headlineSize,
    lineHeight: type.headlineLeading,
    fontWeight: 600,
    color: colors.label,
  },
});

/** Splits host children by their `E2eeConsoleSection` tab; unmarked children stay on Overview. */
function sectionsByTab(children: ReactNode) {
  const byTab = new Map<E2eeConsoleTab, ReactNode[]>();
  const visit = (nodes: ReactNode) =>
    Children.forEach(nodes, (child) => {
      if (child === null || child === undefined || child === false) return;
      // Hosts group sections in fragments; React does not flatten those for us.
      if (isValidElement<{ children?: ReactNode }>(child) && child.type === Fragment) {
        visit(child.props.children);
        return;
      }
      place(child);
    });
  const place = (child: ReactNode) => {
    const tab =
      isValidElement<{ tab?: E2eeConsoleTab }>(child) && child.type === E2eeConsoleSection
        ? (child.props.tab ?? 'overview')
        : 'overview';
    byTab.set(tab, [...(byTab.get(tab) ?? []), child]);
  };
  visit(children);
  return byTab;
}

type FailureAction = 'refresh' | 'devices' | 'recovery' | 'security' | 'repair' | 'update';

/** One card per failure: a conclusion, one reason that says what is still safe, and
 * the single next step. Diagnostics stay available but secondary. */
const failureCards: Record<
  E2eeControlFailure['kind'],
  { title: string; body: string; action?: FailureAction; secondary?: FailureAction }
> = {
  'approval-required': {
    title: 'e2ee.pair.desktopApprovalRequired',
    body: 'e2ee.pair.help',
    action: 'devices',
  },
  'local-identity': {
    title: 'e2ee.failure.identity.title',
    body: 'e2ee.failure.identity.body',
    action: 'devices',
    secondary: 'recovery',
  },
  storage: {
    title: 'e2ee.failure.storage.title',
    body: 'e2ee.failure.storage.body',
    action: 'refresh',
  },
  'identity-busy': {
    title: 'e2ee.failure.identityBusy.title',
    body: 'e2ee.failure.identityBusy.body',
    action: 'refresh',
  },
  permissions: {
    title: 'e2ee.identity.permissionsTitle',
    body: 'e2ee.identity.permissionsHelp',
    action: 'refresh',
  },
  'protection-unavailable': {
    title: 'e2ee.failure.protectionUnavailable.title',
    body: 'e2ee.failure.protectionUnavailable.body',
    action: 'refresh',
  },
  'restart-required': {
    title: 'e2ee.identity.restartTitle',
    body: 'e2ee.identity.restartHelp',
  },
  'custody-locked': {
    title: 'e2ee.custody.locked.title',
    body: custodyFailureMessages['custody-locked'],
    action: 'refresh',
  },
  'custody-indeterminate': {
    title: 'e2ee.custody.indeterminate.title',
    body: custodyFailureMessages['custody-indeterminate'],
    action: 'refresh',
  },
  'custody-unavailable': {
    title: 'e2ee.custody.unavailable.title',
    body: custodyFailureMessages['custody-unavailable'],
    action: 'update',
  },
  network: {
    title: 'e2ee.control.status.unreachable',
    body: 'e2ee.control.failure.network',
    action: 'refresh',
  },
  auth: { title: 'e2ee.failure.auth.title', body: 'e2ee.control.failure.auth' },
  server: {
    title: 'e2ee.failure.server.title',
    body: 'e2ee.control.failure.server',
    action: 'refresh',
  },
  mode: {
    title: 'e2ee.control.status.stopped',
    body: 'e2ee.control.failure.mode',
    action: 'refresh',
  },
  upgrade: {
    title: 'e2ee.failure.upgrade.title',
    body: 'e2ee.control.failure.upgrade',
    action: 'update',
  },
  'wasm-unavailable': {
    title: 'e2ee.failure.wasmUnavailable.title',
    body: 'e2ee.failure.wasmUnavailable.body',
  },
  'identity-conflict': {
    title: 'e2ee.failure.identityConflict.title',
    body: 'e2ee.control.failure.identityConflict',
    action: 'security',
  },
  'progress-conflict': {
    title: 'e2ee.failure.progressConflict.title',
    body: 'e2ee.control.failure.progressConflict',
  },
  'local-corrupt': {
    title: 'e2ee.failure.localCorrupt.title',
    body: 'e2ee.control.failure.localCorrupt',
    action: 'repair',
  },
};

const failureActionLabel: Record<FailureAction, string> = {
  refresh: 'e2ee.failure.action.refresh',
  devices: 'e2ee.failure.action.devices',
  recovery: 'e2ee.failure.action.recovery',
  security: 'e2ee.failure.action.security',
  repair: 'e2ee.control.repairLocal',
  update: 'e2ee.failure.action.update',
};

/** Network and sign-in problems clear on their own; the rest stop verification. */
const failureTone = (kind: E2eeControlFailure['kind']) =>
  kind === 'network' ||
  kind === 'auth' ||
  kind === 'approval-required' ||
  kind === 'custody-locked' ||
  kind === 'storage' ||
  kind === 'identity-busy' ||
  kind === 'permissions' ||
  kind === 'protection-unavailable' ||
  kind === 'restart-required'
    ? 'warning'
    : 'danger';

function FailurePanel(props: {
  failure: E2eeControlFailure;
  diagnostics: () => string;
  onRepairLocal: () => void;
  onResetProgress: () => void;
  onRefresh: () => void;
  /** Undefined for a section this surface can neither show nor open. */
  navigate: (tab: E2eeConsoleTab) => (() => void) | undefined;
  /** Pairs this device; the device list cannot. Undefined where nothing here can start it. */
  onAuthorizeDevice?: () => void;
  /** Absent where the host cannot check for app updates; the card then has no update button. */
  onCheckForUpdates?: () => void;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState<'idle' | 'copied' | 'shown'>('idle');
  const [confirmReset, setConfirmReset] = useState(false);
  const [report, setReport] = useState<string | null>(null);
  const card = failureCards[props.failure.kind];
  const copy = async () => {
    const text = props.diagnostics();
    setReport(text);
    try {
      await copyTextToClipboard(text);
      setCopied('copied');
    } catch {
      // Clipboard access can be denied; the report stays selectable below.
      setCopied('shown');
    }
  };
  const handlers: Record<FailureAction, (() => void) | undefined> = {
    refresh: props.onRefresh,
    devices: props.onAuthorizeDevice,
    recovery: props.navigate('recovery'),
    security: props.navigate('security'),
    repair: props.onRepairLocal,
    update: props.onCheckForUpdates,
  };
  // Only actions that do something are shown.
  const actionButton = (action: FailureAction | undefined, variant: 'primary' | 'secondary') => {
    const run = action ? handlers[action] : undefined;
    return action && run ? (
      <Button variant={variant} data-failure-action={action} onClick={run}>
        {t(failureActionLabel[action])}
      </Button>
    ) : null;
  };
  return (
    <Alert.Root tone={failureTone(props.failure.kind)} data-failure-kind={props.failure.kind}>
      <Alert.Title>{t(card.title)}</Alert.Title>
      <Alert.Description>{t(card.body)}</Alert.Description>
      {confirmReset && (
        <Alert.Description>{t('e2ee.control.resetProgressWarning')}</Alert.Description>
      )}
      <Alert.Actions>
        {confirmReset ? (
          <>
            <Button variant="destructive" onClick={props.onResetProgress}>
              {t('e2ee.control.resetProgressConfirm')}
            </Button>
            <Button variant="ghost" onClick={() => setConfirmReset(false)}>
              {t('common.cancel')}
            </Button>
          </>
        ) : (
          <>
            {actionButton(card.action, 'primary')}
            {actionButton(card.secondary, 'secondary')}
            <Button
              variant={card.action && handlers[card.action] ? 'ghost' : 'secondary'}
              onClick={() => void copy()}
            >
              {copied === 'copied'
                ? t('e2ee.control.diagnosticsCopied')
                : t('e2ee.control.copyDiagnostics')}
            </Button>
            {props.failure.kind === 'progress-conflict' && (
              <Button variant="ghost" onClick={() => setConfirmReset(true)}>
                {t('e2ee.control.resetProgress')}
              </Button>
            )}
          </>
        )}
      </Alert.Actions>
      {props.failure.kind === 'server' && <E2eeDiagnosticCode code={props.failure.code} />}
      {report !== null && (
        <details open={copied === 'shown'}>
          <summary>{t('e2ee.control.diagnostics')}</summary>
          <p {...stylex.props(styles.muted)}>{t('e2ee.control.diagnosticsHelp')}</p>
          <pre {...stylex.props(styles.raw)}>{report}</pre>
        </details>
      )}
    </Alert.Root>
  );
}

/** Display identity for a member. Names come from account profiles, never from the ledger. */
export interface E2eeMemberProfile {
  name: string;
  image?: string | null;
}

type ResolveMember = (member: LedgerMemberLabel | null) => string;

function useMemberNames(
  history: VerifiedLedgerHistory | null,
  overview: LedgerOverview | null,
  profiles: ReadonlyMap<string, E2eeMemberProfile> | undefined,
  you: E2eeMemberProfile | undefined
) {
  const { t } = useTranslation();
  return useMemo(() => {
    const merged = new Map<string, E2eeMemberProfile>();
    for (const member of overview?.members ?? []) {
      const profile = profiles?.get(member.userId);
      if (profile) merged.set(member.membershipId, profile);
    }
    let self: string | null = null;
    // Only a creation pin on this device ties the genesis member to this account.
    const genesis = overview?.events[0];
    if (
      profiles === undefined &&
      history?.locallyPinned === true &&
      you &&
      genesis?.type === 'genesis'
    ) {
      self = genesis.actor.membershipId;
      merged.set(self, you);
    }
    const fallback = (member: LedgerMemberLabel) =>
      member.ordinal === null
        ? t('e2ee.summary.memberById', { id: shortId(member.membershipId) })
        : t('e2ee.summary.member', { number: member.ordinal });
    const name: ResolveMember = (member) =>
      member === null
        ? t('e2ee.summary.unknownSigner')
        : (cleanE2eeDeviceLabel(merged.get(member.membershipId)?.name) ?? fallback(member));
    return { name, profile: (id: string) => merged.get(id), self, fallback };
  }, [history, overview, profiles, you, t]);
}

const noteLabel = (label: string | undefined, t: TFunction) =>
  label && `${label} (${t('e2ee.deviceIdentity.noteMarker')})`;

function eventSentence(
  t: TFunction,
  name: ResolveMember,
  notes: E2eeDeviceNotes | undefined,
  event: LedgerEventSummary
): string {
  const actor = name(event.actor);
  const device = (id: string) => {
    const label = notes?.get(id)?.label;
    return label ? `${label} · ${shortId(id)}` : shortId(id);
  };
  switch (event.type) {
    case 'genesis':
      return t('e2ee.summary.genesis', { actor });
    case 'admitMember':
      return t('e2ee.summary.admitMember', { actor, member: name(event.member) });
    case 'setRole':
      return t('e2ee.summary.setRole', {
        actor,
        member: name(event.member),
        role: t(`e2ee.values.${event.role}`),
      });
    case 'admitDevice':
      if (event.kind === 'personal' && notes?.get(event.device)?.label)
        return t('e2ee.summary.admitNamedDevice', { actor, device: device(event.device) });
      return t('e2ee.summary.admitDevice', {
        actor,
        device: device(event.device),
        kind: t(`e2ee.values.${event.kind}`),
      });
    case 'revokeDevice':
      return event.owner === null
        ? t('e2ee.summary.revokeUnknownDevice', { actor, device: device(event.device) })
        : t('e2ee.summary.revokeDevice', {
            actor,
            owner: name(event.owner),
            device: device(event.device),
          });
    case 'transferOwner':
      return t('e2ee.summary.transferOwner', { actor, member: name(event.member) });
    case 'abandonEpoch':
      return t('e2ee.summary.abandonEpoch', {
        actor,
        epoch: event.epoch,
        baseEpoch: event.baseEpoch,
      });
    case 'publishEpoch':
      return t('e2ee.summary.publishEpoch', { actor, epoch: event.epoch });
    case 'removeMember':
      return t('e2ee.summary.removeMember', { actor, member: name(event.member) });
    case 'admitCloudMachine':
      return t(event.rekey ? 'e2ee.summary.rekeyCloudMachine' : 'e2ee.summary.admitCloudMachine', {
        actor,
        machine: event.machineId,
        device: device(event.machine),
      });
    case 'revokeCloudMachine':
      return t('e2ee.summary.revokeCloudMachine', { actor, device: device(event.machine) });
    case 'revokeCloudMachineAndPublishEpoch':
      return t('e2ee.summary.revokeCloudMachineAndPublishEpoch', {
        actor,
        device: device(event.machine),
      });
    case 'removeMemberAndPublishEpoch':
      return t('e2ee.summary.removeMemberAndPublishEpoch', {
        actor,
        member: name(event.member),
        epoch: event.epoch,
      });
    case 'revokeDeviceAndPublishEpoch':
      return event.owner === null
        ? t('e2ee.summary.revokeUnknownDeviceAndPublishEpoch', {
            actor,
            device: device(event.device),
          })
        : t('e2ee.summary.revokeDeviceAndPublishEpoch', {
            actor,
            owner: name(event.owner),
            device: device(event.device),
          });
    case 'checkpoint':
      return t('e2ee.summary.checkpoint', { actor, position: event.parentPosition });
    case 'declareCapabilities':
    default:
      return t('e2ee.summary.declareCapabilities', { actor, capabilities: event.capabilities });
  }
}

/** The device a record is about, in the order its note is worth showing. */
const eventDevice = (event: LedgerEventSummary): string | undefined =>
  'device' in event ? event.device : 'machine' in event ? event.machine : undefined;
/** Only records that add a device happened at its approval time. */
const addsDevice = (event: LedgerEventSummary) =>
  event.type === 'admitDevice' ||
  event.type === 'admitMember' ||
  event.type === 'admitCloudMachine';

function MembersSection(props: {
  overview: LedgerOverview;
  workspaceName?: string | undefined;
  deviceNotes?: E2eeDeviceNotes | undefined;
  names: ReturnType<typeof useMemberNames>;
  management?: E2eeMemberManagement;
  description?: string;
  replaceKey: (rotate: () => Promise<void>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const { names } = props;
  const [actionError, setActionError] = useState<string>();
  const reportFailure = usePageFailure();
  return (
    <div data-testid="e2ee-members" {...stylex.props(styles.group)}>
      {actionError && (
        <Alert.Root tone="warning" data-testid="e2ee-member-action-error">
          <Alert.Description>{t(actionError)}</Alert.Description>
        </Alert.Root>
      )}
      <CompactSection
        title={t('workspace.members.title')}
        {...(props.description ? { description: props.description } : {})}
      >
        {props.overview.members.map((member) => {
          const profile = names.profile(member.membershipId);
          const name = names.name(member);
          const role = t(`e2ee.values.${member.role}`);
          // The machine that runs agents and the recovery device are not devices to a person.
          const devices = member.devices.filter((device) => device.kind === 'personal');
          return (
            <div
              data-testid="e2ee-member"
              data-membership-id={member.membershipId}
              key={member.membershipId}
              {...stylex.props(styles.memberRow)}
            >
              <Avatar.Root size="medium">
                <CachedAvatarImage src={profile?.image} alt="" />
                <Avatar.Fallback>
                  {profile ? name.slice(0, 1).toUpperCase() : (member.ordinal ?? '?')}
                </Avatar.Fallback>
              </Avatar.Root>
              <div {...stylex.props(styles.memberText)}>
                <p {...stylex.props(surface.rowLabel)}>
                  {names.self === member.membershipId ? `${name}${t('e2ee.control.you')}` : name}
                </p>
                <p
                  title={devices
                    .map((device) =>
                      [noteLabel(props.deviceNotes?.get(device.key)?.label, t), shortId(device.key)]
                        .filter(Boolean)
                        .join(' · ')
                    )
                    .join('\n')}
                  {...stylex.props(surface.rowHelper)}
                >
                  {t('e2ee.control.deviceCount', { count: devices.length })}
                </p>
              </div>
              <span {...stylex.props(styles.muted)}>{role}</span>
              {props.management && (
                <E2eeMemberActions
                  member={member}
                  name={name}
                  workspaceName={props.workspaceName}
                  management={props.management}
                  replaceKey={props.replaceKey}
                  onError={(message) =>
                    message
                      ? reportFailure(() => setActionError(message), t(message), name)
                      : setActionError(undefined)
                  }
                />
              )}
            </div>
          );
        })}
      </CompactSection>
    </div>
  );
}

export type E2eeControlPresentation = 'page' | 'encryption' | 'members';

export interface E2eeWorkspaceControlPageProps {
  memberManagement?: E2eeMemberManagement;
  accountId?: string | null;
  workspaceId: string;
  /** Display name for the title; the ledger never carries one. */
  workspaceName?: string;
  /** `page` fills the window for a workspace that cannot be opened; `encryption` and
   * `members` are the bodies of the Settings pages of the same name. */
  presentation?: E2eeControlPresentation;
  /** The section to bring into view once the ledger has loaded. */
  initialSection?: E2eeConsoleTab;
  /** Opens a section this presentation does not draw; undefined where nothing can. */
  openSection?: (tab: E2eeConsoleTab) => (() => void) | undefined;
  /** Shown instead of the verified member list while there is no ledger to read. */
  membersFallback?: ReactNode;
  /** This device's verified role, when the host has opened it. Display only. */
  memberRole?: 'owner' | 'admin' | 'member' | 'guest' | null;
  genesisHash?: string;
  history: VerifiedLedgerHistory | null;
  loading: boolean;
  failure: E2eeControlFailure | null;
  unavailable?: boolean;
  /** The signed-in account; shown on the genesis member only when this device holds the creation pin. */
  you?: E2eeMemberProfile;
  /** Server-provided display profiles by crypto user ID. Display only: verify with the ledger code. */
  memberProfiles?: ReadonlyMap<string, E2eeMemberProfile>;
  /** Device notes from the open workspace's encrypted content. Display only; absent or
   * empty when the workspace is not open, and rows then show device IDs. */
  deviceNotes?: E2eeDeviceNotes;
  /** Builds the support report on demand; it contains no keys or record bodies. */
  diagnostics: () => string;
  /** Deletes only unreadable optional caches, then refreshes. */
  onRepairLocal: () => void;
  /** User-confirmed: forget this device's observed history position, then refresh. */
  onResetProgress: () => void;
  onLoadMore: () => void;
  /** Loads and verifies the full history from the server when local records are compacted. */
  onLoadFullHistory?: () => void;
  loadingFullHistory?: boolean;
  fullHistoryError?: string | null;
  onRefresh: () => void;
  /** Leaves the full-screen page for another workspace. */
  onBack?: () => void;
  /** Present only after the owning host accepted this device's read-open. */
  onOpen?: () => void;
  /** Disables the Open workspace button while route metadata is still settling. */
  openDisabled?: boolean;
  /** Additional status notices rendered inside the main scroll body. */
  notices?: ReactNode;
  /** Present where the host can check for app updates (desktop). */
  onCheckForUpdates?: () => void;
  /** Host-owned content; wrap it in `E2eeConsoleSection` to place it in a section. */
  children?: ReactNode;
}

/** The verified ledger's views: Settings > Encryption, the member list of Settings >
 * Members, and the full-screen page for a workspace this device cannot open. It never
 * mounts a workspace document or execution runtime. */
export function E2eeWorkspaceControlPage(props: E2eeWorkspaceControlPageProps) {
  const { t, i18n } = useTranslation();
  const { history } = props;
  const overview = useMemo(() => (history ? ledgerOverview(history) : null), [history]);
  const names = useMemberNames(history, overview, props.memberProfiles, props.you);
  const sections = sectionsByTab(props.children);
  const total = history?.page.checkpoint.length ?? 0;
  const presentation = props.presentation ?? 'page';
  const anchors = useRef(new Map<E2eeConsoleTab, HTMLElement>());
  const anchor = (tab: E2eeConsoleTab) => (element: HTMLElement | null) => {
    if (element) anchors.current.set(tab, element);
    else anchors.current.delete(tab);
  };
  const show = (tab: E2eeConsoleTab) =>
    anchors.current.get(tab)?.scrollIntoView?.({ block: 'start' });
  const drawn: Record<E2eeConsoleTab, boolean> = {
    overview: false,
    members: false,
    devices: presentation === 'encryption' && sections.has('devices'),
    recovery: presentation !== 'members' && sections.has('recovery'),
    security: presentation !== 'members' && history !== null,
  };
  const navigate = (tab: E2eeConsoleTab) =>
    drawn[tab] ? () => show(tab) : props.openSection?.(tab);
  const settled = !props.loading;
  useEffect(() => {
    if (settled && props.initialSection) show(props.initialSection);
  }, [settled, props.initialSection]);
  const mayManage =
    props.memberManagement !== undefined ||
    props.memberRole === 'owner' ||
    props.memberRole === 'admin';
  const rotationRequired = history?.view.inspectState().epoch.rotationRequired === true;
  const rotate = props.memberManagement?.rotate;
  const replacement = useKeyReplacement(props.accountId, props.workspaceId, rotationRequired);
  const reportFailure = usePageFailure();
  const replaceKeyAfterRemoval = (work: () => Promise<void>) =>
    replacement.run(async () => {
      try {
        await work();
      } catch (error) {
        // The page was left before the replacement started; the ledger still asks for it.
        if (error instanceof Error && error.message === 'e2ee_not_open') return;
        // The page shows the kept failure itself, now or when it opens again.
        reportFailure(() => {}, t('e2ee.members.rotateFailed'));
        throw error;
      }
    }, true);
  const failureKind = replacement.failure && managementFailureKind(replacement.failure.error);
  const keyUpdateMessage = replacement.running
    ? 'e2ee.members.rotateRetrying'
    : replacement.failure?.afterRemoval
      ? 'e2ee.members.rotateFailed'
      : failureKind === 'generic'
        ? 'e2ee.members.rotateRetryFailed'
        : failureKind && `e2ee.members.rotateError.${failureKind}`;

  const loadingStatus = props.loading && !history && (
    <p role="status" {...stylex.props(styles.quiet, styles.loadingRow)}>
      <Spinner size="small" />
      {t('e2ee.control.loading')}
    </p>
  );
  const statusNotices = (
    <>
      {props.unavailable === true && (
        <Alert.Root tone="neutral">
          <Alert.Description>{t('e2ee.control.unavailable')}</Alert.Description>
        </Alert.Root>
      )}
      {props.failure && (
        <FailurePanel
          failure={props.failure}
          diagnostics={props.diagnostics}
          onRepairLocal={props.onRepairLocal}
          onResetProgress={props.onResetProgress}
          onRefresh={props.onRefresh}
          navigate={navigate}
          onAuthorizeDevice={props.openSection?.('devices')}
          {...(props.onCheckForUpdates ? { onCheckForUpdates: props.onCheckForUpdates } : {})}
        />
      )}
      {history?.upgradeRequiredAt !== undefined && (
        <Alert.Root tone="warning">
          <Alert.Description>
            {t('e2ee.control.upgradeStop', { position: history.upgradeRequiredAt })}
          </Alert.Description>
        </Alert.Root>
      )}
      {props.notices}
      {presentation !== 'members' && loadingStatus}
      {presentation === 'members' && keyUpdateMessage && (
        <Alert.Root
          tone={replacement.running ? 'neutral' : 'warning'}
          data-testid="e2ee-member-rotate-failed"
        >
          <Alert.Description role="status">{t(keyUpdateMessage)}</Alert.Description>
          <Alert.Actions>
            <Button
              data-testid="e2ee-member-rotate-retry"
              size="small"
              disabled={!rotate || replacement.running}
              onClick={() => {
                if (rotate) void replacement.run(rotate);
              }}
            >
              {replacement.running ? (
                <>
                  <Spinner size="small" />
                  {t('e2ee.security.complete')}
                </>
              ) : (
                t('e2ee.members.rotateRetry')
              )}
            </Button>
          </Alert.Actions>
        </Alert.Root>
      )}
      {presentation === 'members' && !keyUpdateMessage && rotationRequired && (
        <Alert.Root tone="warning">
          <Alert.Description>{t('e2ee.members.rotationHint')}</Alert.Description>
          {rotate && (
            <Alert.Actions>
              <Button
                variant="primary"
                size="small"
                data-testid="e2ee-rotation-required-rotate"
                onClick={() => void replacement.run(rotate)}
              >
                {t('e2ee.security.complete')}
              </Button>
            </Alert.Actions>
          )}
        </Alert.Root>
      )}
    </>
  );

  // The full record, with hashes and fields, is for auditing: closed until asked for.
  // It stays mounted so its loaded pages and open rows survive closing it.
  const shownCount = history?.records.length ?? 0;
  const renderOmittedRow = (fromIndex: number, toIndex: number) => {
    const from = fromIndex + 1;
    const to = toIndex + 1;
    const count = toIndex - fromIndex + 1;
    const range = from === to ? String(from) : `${from}–${to}`;
    return (
      <div
        key={`omitted-${fromIndex}-${toIndex}`}
        data-testid="e2ee-history-omitted"
        data-omitted-range={range}
        {...stylex.props(styles.omittedRow)}
      >
        <span {...stylex.props(styles.eventRow)}>
          <span {...stylex.props(styles.eventIndex)}>{range}</span>
          <span {...stylex.props(styles.omittedText)}>
            {t('e2ee.control.omittedRecords', { count })}
          </span>
        </span>
        {props.onLoadFullHistory && (
          <Button
            size="small"
            variant="ghost"
            data-testid="e2ee-history-load-full"
            disabled={props.loadingFullHistory}
            onClick={props.onLoadFullHistory}
          >
            {props.loadingFullHistory ? (
              <>
                <Spinner size="small" />
                {t('e2ee.control.loadingFullHistory')}
              </>
            ) : (
              t('e2ee.control.loadFullHistory')
            )}
          </Button>
        )}
      </div>
    );
  };
  const historyRows =
    history && overview
      ? (() => {
          const items: ReactNode[] = [];
          let expectedIndex = 0;
          history.records.forEach((record, position) => {
            if (record.index > expectedIndex) {
              items.push(renderOmittedRow(expectedIndex, record.index - 1));
            }
            const event = overview.events[position];
            const note = props.deviceNotes?.get(eventDevice(event) ?? '');
            const approvedAt = addsDevice(event) ? note?.approvedAt : undefined;
            items.push(
              <Accordion.Item key={record.hash} value={record.hash}>
                <Accordion.Trigger>
                  <span {...stylex.props(styles.eventRow)}>
                    <span {...stylex.props(styles.eventIndex)}>{record.index + 1}</span>
                    <span {...stylex.props(styles.eventText)}>
                      {eventSentence(t, names.name, props.deviceNotes, event)}
                      {approvedAt !== undefined && (
                        <span {...stylex.props(styles.muted)}>
                          {' · '}
                          <time dateTime={new Date(approvedAt).toISOString()}>
                            {formatE2eeApprovalTime(approvedAt, i18n?.language)}
                          </time>
                        </span>
                      )}
                    </span>
                  </span>
                </Accordion.Trigger>
                <Accordion.Panel>
                  <div {...stylex.props(styles.panel)}>
                    <dl {...stylex.props(styles.fields)}>
                      <dt {...stylex.props(styles.fieldName)}>{t('e2ee.control.operation')}</dt>
                      <dd {...stylex.props(styles.muted)}>{t(`e2ee.events.${event.type}`)}</dd>
                      {note?.label && (
                        <div {...stylex.props(styles.fieldPair)}>
                          <dt {...stylex.props(styles.fieldName)}>
                            {t('e2ee.deviceIdentity.note')}
                          </dt>
                          <dd dir="auto" {...stylex.props(styles.muted)}>
                            {note.label}
                          </dd>
                        </div>
                      )}
                      <dt {...stylex.props(styles.fieldName)}>{t('e2ee.fields.hash')}</dt>
                      <dd {...stylex.props(styles.value)}>{record.hash}</dd>
                      {Object.entries(ledgerRecordFields(record.body)).map(([key, value]) => (
                        <div key={key} {...stylex.props(styles.fieldPair)}>
                          <dt {...stylex.props(styles.fieldName)}>{t(`e2ee.fields.${key}`)}</dt>
                          <dd {...stylex.props(styles.value)}>
                            {value === null
                              ? t('e2ee.fields.noExpiry')
                              : key === 'role' || key === 'kind'
                                ? t(`e2ee.values.${value}`)
                                : value}
                          </dd>
                        </div>
                      ))}
                    </dl>
                    <details>
                      <summary {...stylex.props(styles.rawToggle)}>{t('e2ee.control.raw')}</summary>
                      <pre {...stylex.props(styles.raw)}>{record.rawHex}</pre>
                    </details>
                  </div>
                </Accordion.Panel>
              </Accordion.Item>
            );
            expectedIndex = record.index + 1;
          });
          if (expectedIndex < history.view.length) {
            items.push(renderOmittedRow(expectedIndex, history.view.length - 1));
          }
          return items;
        })()
      : null;
  const historySection = history && overview && (
    <section aria-label={t('e2ee.control.history')} {...stylex.props(styles.section)}>
      <Collapsible.Root>
        <Collapsible.Trigger
          render={<Button variant="ghost" size="small" data-testid="e2ee-history-toggle" />}
        >
          {t('e2ee.control.historyToggle', {
            shown: shownCount < total ? `${shownCount} / ${total}` : total,
          })}
          <ChevronDown size={14} aria-hidden="true" />
        </Collapsible.Trigger>
        <Collapsible.Panel keepMounted>
          <div {...stylex.props(styles.history)}>
            <Accordion.Root multiple>{historyRows}</Accordion.Root>
          </div>
          {props.fullHistoryError && (
            <p role="alert" {...stylex.props(styles.footer)}>
              {props.fullHistoryError}
            </p>
          )}
          {history.page.nextCursor !== null && history.upgradeRequiredAt === undefined && (
            <div {...stylex.props(styles.footer)}>
              <Button
                size="small"
                variant="secondary"
                disabled={props.loading}
                onClick={props.onLoadMore}
              >
                {t('e2ee.control.loadMore')}
              </Button>
              {history.continuityPending && <span>{t('e2ee.control.continuityPending')}</span>}
            </div>
          )}
        </Collapsible.Panel>
      </Collapsible.Root>
    </section>
  );

  const supportIds = (
    <details>
      <summary {...stylex.props(styles.rawToggle)}>{t('e2ee.control.supportIds')}</summary>
      <dl {...stylex.props(styles.helpIds)}>
        <dt>{t('e2ee.control.workspace')}</dt>
        <dd {...stylex.props(styles.id)}>{props.workspaceId}</dd>
        {props.genesisHash !== undefined && (
          <>
            <dt>{t('e2ee.control.genesis')}</dt>
            <dd {...stylex.props(styles.id)}>{props.genesisHash}</dd>
          </>
        )}
      </dl>
    </details>
  );
  const refreshButton = (
    <Button
      variant="ghost"
      size="small"
      icon
      aria-label={t('e2ee.control.refresh')}
      title={t('e2ee.control.refresh')}
      disabled={props.loading}
      onClick={props.onRefresh}
    >
      <RefreshCw size={16} aria-hidden="true" />
    </Button>
  );
  const group = (tab: E2eeConsoleTab, content: ReactNode) => (
    <section
      ref={anchor(tab)}
      data-e2ee-section={tab}
      aria-label={t(`e2ee.console.tabs.${tab}`)}
      {...stylex.props(styles.group)}
    >
      <h2 {...stylex.props(styles.groupTitle)}>{t(`e2ee.console.tabs.${tab}`)}</h2>
      {content}
    </section>
  );
  const recovery = sections.has('recovery')
    ? group('recovery', sections.get('recovery'))
    : presentation === 'encryption' &&
      group(
        'recovery',
        <p {...stylex.props(styles.quiet)}>{t('e2ee.console.recoveryUnavailable')}</p>
      );

  if (presentation === 'members')
    return (
      <div data-testid="e2ee-members-settings" {...stylex.props(styles.sections)}>
        {statusNotices}
        {history && overview ? (
          <MembersSection
            overview={overview}
            workspaceName={props.workspaceName}
            deviceNotes={props.deviceNotes}
            names={names}
            management={props.memberManagement}
            replaceKey={replaceKeyAfterRemoval}
            {...(mayManage ? {} : { description: t('e2ee.console.adminRequired') })}
          />
        ) : (
          props.membersFallback
        )}
        {loadingStatus}
        {sections.get('members')}
      </div>
    );

  if (presentation === 'encryption')
    return (
      <div data-testid="e2ee-encryption-settings" {...stylex.props(surface.container)}>
        <SettingsPageActions>{refreshButton}</SettingsPageActions>
        {statusNotices}
        {sections.get('overview')}
        {sections.has('devices') && group('devices', sections.get('devices'))}
        {recovery}
        {group(
          'security',
          <>
            {history && <LedgerVerificationCard history={history} />}
            {historySection}
            {sections.get('security')}
            {supportIds}
          </>
        )}
      </div>
    );

  return (
    <main data-testid="e2ee-workspace-page" {...stylex.props(styles.page)}>
      <div {...stylex.props(styles.column)}>
        <header {...stylex.props(styles.pageHeader)}>
          {props.onBack && (
            <Button
              variant="ghost"
              size="small"
              icon
              aria-label={t('e2ee.control.back')}
              onClick={props.onBack}
            >
              <ChevronLeft size={16} aria-hidden="true" />
            </Button>
          )}
          <h1 data-testid="e2ee-workspace-control" {...stylex.props(styles.pageTitle)}>
            {props.workspaceName ?? t('e2ee.control.title')}
          </h1>
          {refreshButton}
          {props.onOpen && (
            <Button
              variant="primary"
              disabled={props.loading || Boolean(props.failure) || props.openDisabled}
              onClick={props.onOpen}
            >
              {t('e2ee.control.openWorkspace')}
            </Button>
          )}
        </header>
        {statusNotices}
        {recovery}
        {history && group('security', <LedgerVerificationCard history={history} />)}
        {supportIds}
      </div>
    </main>
  );
}
