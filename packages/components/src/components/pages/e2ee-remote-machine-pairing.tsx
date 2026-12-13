import { rememberE2eeFirstApproval } from '@/lib/e2ee-device-notes';
import {
  isLocalStorageFailure,
  isRequestUnavailable,
  requestFailureCode,
} from '@/lib/e2ee-actionable-failure';
import { useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import { Button } from '@lody/ui/button';
import { Card } from '@lody/ui/card';
import { Collapsible } from '@lody/ui/collapsible';
import { Toggle } from '@lody/ui/toggle';
import { ToggleGroup } from '@lody/ui/toggle-group';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Check, ChevronDown, Copy, Server } from 'lucide-react';
import { usePoll } from '@/hooks/use-poll';
import { copyTextToClipboard } from '@/lib/clipboard';
import { buildDaemonInstallCommands } from '@/lib/daemon-installation';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { Dialog } from '@/ui/dialog';
type Runtime = Pick<
  E2eeWorkspaceRuntime,
  | 'beginRemoteMachinePairing'
  | 'inspectRemoteMachinePairing'
  | 'approveRemoteMachinePairing'
  | 'cancelRemoteMachinePairing'
>;
export type CompleteE2eeRemoteMachinePairingRuntime = {
  [K in keyof Runtime]-?: NonNullable<Runtime[K]>;
} & Pick<E2eeWorkspaceRuntime, 'managementState'>;
type Preview = Awaited<ReturnType<NonNullable<Runtime['inspectRemoteMachinePairing']>>>;
export function hasE2eeRemoteMachinePairing(
  runtime: Runtime | null | undefined
): runtime is CompleteE2eeRemoteMachinePairingRuntime {
  return Boolean(
    runtime?.beginRemoteMachinePairing &&
    runtime.inspectRemoteMachinePairing &&
    runtime.approveRemoteMachinePairing &&
    runtime.cancelRemoteMachinePairing
  );
}
const REFRESH_MS = 2_000;
/** Consecutive failed refreshes before the view says so; a single one is routine. */
const REFRESH_FAILURES_SHOWN = 3;
type CommandForm = 'unix' | 'windows' | 'installed';
const isTerminal = (status: Preview['status']) =>
  ['cancelled', 'expired', 'conflict', 'ready'].includes(status);
const MONO = 'ui-monospace, SFMono-Regular, Menlo, monospace';
const styles = stylex.create({
  disclosure: { display: 'flex', flexDirection: 'column', gap: space[2] },
  disclosureTrigger: { alignSelf: 'flex-start' },
  dialog: { overflowY: 'auto', overscrollBehavior: 'contain' },
  body: { display: 'flex', flexDirection: 'column', gap: space[3] },
  actions: { display: 'flex', flexWrap: 'wrap', gap: space[2] },
  // One command line on dark ground, as it will look in the machine's terminal.
  command: {
    maxHeight: '9em',
    overflowY: 'auto',
    overflowWrap: 'anywhere',
    paddingBlock: space[2],
    paddingInline: space[3],
    borderRadius: radius.medium,
    backgroundColor: '#1e1e1e',
    color: '#e8e8e8',
    fontFamily: MONO,
    fontSize: text.footnoteSize,
    userSelect: 'all',
  },
  countdown: { fontVariantNumeric: 'tabular-nums' },
  machine: { display: 'flex', alignItems: 'center', gap: space[2] },
  machineName: { fontWeight: 600 },
  code: {
    fontFamily: MONO,
    fontSize: text.headlineSize,
    letterSpacing: '0.04em',
    overflowWrap: 'anywhere',
    userSelect: 'all',
  },
  message: { margin: 0, color: colors.secondaryLabel, fontSize: text.footnoteSize },
  reported: { display: 'flex', flexDirection: 'column', gap: space[1] },
  reportedFields: {
    display: 'grid',
    gridTemplateColumns: 'max-content minmax(0, 1fr)',
    columnGap: space[3],
    rowGap: space[1],
    margin: 0,
    fontSize: text.footnoteSize,
  },
  reportedName: { color: colors.secondaryLabel },
  reportedValue: { margin: 0, overflowWrap: 'anywhere' },
});
/** "Frankfurt, Hesse, Germany": the edge's coarse fields for the claiming request, with a
 * two-letter country code named in the interface language and repeated names dropped. */
function formatApproximateLocation(location: Preview['location'], language: string) {
  let country = location?.country ?? null;
  if (country && /^[A-Z]{2}$/.test(country)) {
    try {
      country =
        new Intl.DisplayNames(toIntlLocaleOrEn(language), { type: 'region' }).of(country) ??
        country;
    } catch {
      // A runtime without region names keeps the code itself.
    }
  }
  return [location?.city, location?.region, country]
    .filter((part, index, parts): part is string => !!part && parts.indexOf(part) === index)
    .join(', ');
}
/** "3 minutes ago" in the interface language, for the time since this device made the command. */
function formatElapsed(since: number, language: string) {
  const seconds = Math.max(0, Math.floor((Date.now() - since) / 1_000));
  const format = new Intl.RelativeTimeFormat(toIntlLocaleOrEn(language), { numeric: 'always' });
  if (seconds < 60) return format.format(-seconds, 'second');
  const minutes = Math.floor(seconds / 60);
  return minutes < 60
    ? format.format(-minutes, 'minute')
    : format.format(-Math.floor(minutes / 60), 'hour');
}
function remotePairingFailureKey(cause: unknown) {
  const code = requestFailureCode(cause);
  if (code === 'e2ee_pairing_mac_invalid') return 'e2ee.remoteMachine.macInvalid';
  if (code === 'e2ee_pairing_key_revoked') return 'e2ee.remoteMachine.keyRevoked';
  if (/^(?:e2ee_(?:pairing_)?)?(?:expired|conflict)(?:_create_new_command)?$/.test(code ?? ''))
    return 'e2ee.remoteMachine.expiredOrConflict';
  if (/^(?:e2ee_(?:pairing_|management_)?)?(?:forbidden|unauthorized)$/.test(code ?? ''))
    return 'e2ee.remoteMachine.forbidden';
  if (isLocalStorageFailure(cause)) return 'e2ee.custody.unavailable.help';
  if (isRequestUnavailable(cause)) return 'e2ee.accountPair.error.unavailable';
  return 'e2ee.remoteMachine.error';
}
const formatCountdown = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
/** Whole seconds until `deadline`, counted on this device's clock; null without one. */
function useSecondsLeft(deadline: number | null): number | null {
  const [, tick] = useReducer((count: number) => count + 1, 0);
  const left = deadline === null ? null : Math.max(0, Math.ceil((deadline - Date.now()) / 1_000));
  const running = left !== null && left > 0;
  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(tick, 1_000);
    return () => clearInterval(timer);
  }, [running]);
  return left;
}
function useE2eeRemoteMachinePairing(workspaceId: string, runtime: Runtime, visible: boolean) {
  const [session, setSession] = useState<{
    pairingSessionId: string;
    command: string;
    payload: string;
    expiresAt: number;
    createdAt: number;
  } | null>(null);
  const [form, setForm] = useState<CommandForm>('unix');
  /** The installer installs Lody and pairs in one line; `command` is for an existing install. */
  const commands = useMemo(() => {
    if (!session) return null;
    const install = buildDaemonInstallCommands({ e2eeOffer: session.payload });
    return { unix: install.command, windows: install.windowsCommand, installed: session.command };
  }, [session]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  // A revoked identity cannot be readmitted; the machine must create a new one.
  const [error, setError] = useState<ReturnType<typeof remotePairingFailureKey> | null>(null);
  const [refreshError, setRefreshError] = useState<typeof error>(null);
  const generation = useRef(0);
  const acting = useRef(false);
  const actions = useRef(0);
  const refreshFailures = useRef(0);
  useEffect(() => {
    generation.current += 1;
    acting.current = false;
    refreshFailures.current = 0;
    setSession(null);
    setPreview(null);
    setBusy(false);
    setCopied(false);
    setError(null);
    setRefreshError(null);
    return () => {
      generation.current += 1;
    };
  }, [workspaceId]);
  usePoll(
    visible && session !== null && !(preview && isTerminal(preview.status)),
    REFRESH_MS,
    async () => {
      const read = runtime.inspectRemoteMachinePairing;
      if (!read || !session || acting.current) return;
      const currentGen = generation.current;
      const action = actions.current;
      /** An answer from before the user's action must not undo what it showed. */
      const superseded = () => generation.current !== currentGen || actions.current !== action;
      try {
        const next = await read(workspaceId, session.pairingSessionId);
        if (superseded()) return;
        refreshFailures.current = 0;
        setRefreshError(null);
        if (preview && next.status !== preview.status) setError(null);
        setPreview(next);
      } catch (cause) {
        if (superseded()) return;
        refreshFailures.current += 1;
        if (refreshFailures.current >= REFRESH_FAILURES_SHOWN)
          setRefreshError(remotePairingFailureKey(cause));
      }
    },
    undefined,
    true
  );
  // Only an unused or unapproved command runs out; a started admission still settles.
  const status = preview?.status ?? 'pending';
  const secondsLeft = useSecondsLeft(
    visible && session !== null && (status === 'pending' || status === 'claimed')
      ? (preview ?? session).expiresAt
      : null
  );
  // This device set the deadline, so its clock may end an unused command before the relay
  // answers. Once a machine has claimed it, only the relay decides.
  const expired = status === 'expired' || (status === 'pending' && secondsLeft === 0);
  if (!hasE2eeRemoteMachinePairing(runtime)) return null;
  const begin = runtime.beginRemoteMachinePairing;
  const inspect = runtime.inspectRemoteMachinePairing;
  const approve = runtime.approveRemoteMachinePairing;
  const cancel = runtime.cancelRemoteMachinePairing;
  const run = async (work: (currentGen: number) => Promise<void>, fail = setError) => {
    if (busy) return;
    const currentGen = generation.current;
    acting.current = true;
    actions.current += 1;
    refreshFailures.current = 0;
    setBusy(true);
    setError(null);
    setRefreshError(null);
    try {
      await work(currentGen);
    } catch (cause) {
      if (generation.current === currentGen) fail(remotePairingFailureKey(cause));
    } finally {
      if (generation.current === currentGen) {
        acting.current = false;
        setBusy(false);
      }
    }
  };
  const refresh = async (currentGen: number) => {
    if (!session) return;
    const next = await inspect(workspaceId, session.pairingSessionId);
    if (generation.current === currentGen) setPreview(next);
  };
  const copyCommand = () => {
    if (!commands) return;
    const currentGen = generation.current;
    void copyTextToClipboard(commands[form]).then(
      () => {
        if (generation.current === currentGen) setCopied(true);
      },
      // Denied clipboard: the command stays selectable.
      () => undefined
    );
  };
  const start = async (currentGen: number) => {
    const next = await begin(workspaceId);
    if (generation.current === currentGen) {
      setSession(next);
      setPreview(null);
      setCopied(false);
    }
  };
  const create = () => void run(start);
  /** Checking only reads, so the next successful refresh clears its failure. */
  const check = () => void run(refresh, setRefreshError);
  const approveMachine = () => {
    if (!session) return;
    const summary = preview?.summary ?? '';
    void run(async (currentGen) => {
      // The command carries no machine name; the machine adds its own after it joins.
      void rememberE2eeFirstApproval(runtime, workspaceId, preview?.material?.deviceId);
      try {
        await approve(workspaceId, session.pairingSessionId, summary);
      } catch (cause) {
        // Show why approval stopped (e.g. another machine used the command);
        // a failed refresh never replaces the original error.
        await refresh(currentGen).catch(() => undefined);
        throw cause;
      }
      await refresh(currentGen);
    });
  };
  const retire = async (currentGen: number) => {
    if (!session) return;
    await cancel(workspaceId, session.pairingSessionId);
    if (generation.current === currentGen) {
      setSession(null);
      setPreview(null);
      setCopied(false);
    }
  };
  const cancelPairing = () => void run(retire);
  /** The host returns an unretired command again, so the expired one is retired first. */
  const renew = () =>
    void run(async (currentGen) => {
      await retire(currentGen);
      if (generation.current === currentGen) await start(currentGen);
    });
  const chooseForm = (next: CommandForm) => {
    setForm(next);
    setCopied(false);
  };
  return {
    session,
    commands,
    form,
    chooseForm,
    preview,
    busy,
    copied,
    secondsLeft,
    expired,
    error: error ?? refreshError,
    copyCommand,
    create,
    check,
    approveMachine,
    cancelPairing,
    renew,
  };
}

type PairingController = NonNullable<ReturnType<typeof useE2eeRemoteMachinePairing>>;

function E2eeRemoteMachinePairingBody({ controller }: { controller: PairingController }) {
  const { t, i18n } = useTranslation();
  const {
    session,
    commands,
    form,
    chooseForm,
    preview,
    busy,
    copied,
    secondsLeft,
    expired,
    error,
    copyCommand,
    create,
    check,
    approveMachine,
    cancelPairing,
    renew,
  } = controller;
  const terminal = preview && isTerminal(preview.status);
  const commandUsable = session && !terminal && !expired;
  const location =
    formatApproximateLocation(preview?.location ?? null, i18n.language) ||
    t('e2ee.remoteMachine.unknown');
  const reported = preview?.reported ?? null;
  return (
    <div {...stylex.props(styles.body)}>
      {error && <p role="alert">{t(error)}</p>}
      {commandUsable && commands && (
        <>
          <ToggleGroup<CommandForm>
            size="small"
            value={[form]}
            onValueChange={(next) => {
              const [chosen] = next;
              if (chosen) chooseForm(chosen);
            }}
          >
            <Toggle value="unix">{t('machinePairing.unixShell', 'macOS / Linux')}</Toggle>
            <Toggle value="windows">
              {t('machinePairing.windowsShell', 'Windows (PowerShell)')}
            </Toggle>
            <Toggle value="installed">{t('e2ee.remoteMachine.alreadyInstalled')}</Toggle>
          </ToggleGroup>
          <p {...stylex.props(styles.message)}>
            {t(
              form === 'installed'
                ? 'e2ee.remoteMachine.installedHint'
                : 'e2ee.remoteMachine.installHint'
            )}
          </p>
          <div aria-label={t('e2ee.remoteMachine.command')} {...stylex.props(styles.command)}>
            {commands[form]}
          </div>
          {secondsLeft !== null && secondsLeft > 0 && (
            <p role="timer" {...stylex.props(styles.message, styles.countdown)}>
              {t('e2ee.remoteMachine.expiresIn', { time: formatCountdown(secondsLeft) })}
            </p>
          )}
          <p {...stylex.props(styles.message)}>{t('e2ee.remoteMachine.commandReuse')}</p>
        </>
      )}
      {session && (
        <p role="status">
          {t(
            preview?.status === 'conflict' && preview.noAdmissionReserved
              ? 'e2ee.remoteMachine.status.claimedByAnotherMachine'
              : preview?.status === 'conflict'
                ? 'e2ee.remoteMachine.expiredOrConflict'
                : `e2ee.remoteMachine.status.${expired ? 'expired' : (preview?.status ?? 'pending')}`
          )}
        </p>
      )}
      {preview?.status === 'claimed' && preview.macVerified === false && (
        <p role="alert">{t('e2ee.remoteMachine.macInvalid')}</p>
      )}
      {preview?.summary && (
        <>
          <div {...stylex.props(styles.machine)}>
            <Server size={16} aria-hidden="true" />
            <span {...stylex.props(styles.machineName)}>
              {t('e2ee.remoteMachine.machine', { id: preview.material?.machineId })}
            </span>
          </div>
          {preview.macVerified && (
            <p {...stylex.props(styles.message)}>{t('e2ee.remoteMachine.macVerified')}</p>
          )}
          <p {...stylex.props(styles.message)}>
            {t('e2ee.remoteMachine.location', { location })} ·{' '}
            {t(
              preview.material?.protection === 'file'
                ? 'e2ee.localAgent.fileProtection'
                : 'e2ee.remoteMachine.osProtection'
            )}
          </p>
          {reported && (
            <div data-testid="e2ee-remote-machine-reported" {...stylex.props(styles.reported)}>
              <p {...stylex.props(styles.message)}>
                {t('e2ee.remoteMachine.reportedUnverified')}
              </p>
              <dl {...stylex.props(styles.reportedFields)}>
                <dt {...stylex.props(styles.reportedName)}>{t('e2ee.remoteMachine.hostname')}</dt>
                <dd {...stylex.props(styles.reportedValue)}>
                  <bdi>{reported.hostname ?? t('e2ee.remoteMachine.unknown')}</bdi>
                </dd>
                <dt {...stylex.props(styles.reportedName)}>
                  {t('e2ee.remoteMachine.operatingSystem')}
                </dt>
                <dd {...stylex.props(styles.reportedValue)}>
                  <bdi>{reported.os ?? t('e2ee.remoteMachine.unknown')}</bdi>
                </dd>
              </dl>
            </div>
          )}
          {preview.status === 'claimed' && (
            <>
              {session && Number.isFinite(session.createdAt) && (
                <p {...stylex.props(styles.message)}>
                  {t('e2ee.remoteMachine.createdAgo', {
                    ago: formatElapsed(session.createdAt, i18n.language),
                  })}
                </p>
              )}
              <p role="note">{t('e2ee.remoteMachine.approveWarning')}</p>
            </>
          )}
          {preview.status === 'claimed' && <p>{t('e2ee.remoteMachine.compare')}</p>}
          <p data-testid="e2ee-remote-machine-summary" {...stylex.props(styles.code)}>
            {preview.summary}
          </p>
          <p {...stylex.props(styles.message)}>{t('e2ee.remoteMachine.locationHelp')}</p>
        </>
      )}
      <div {...stylex.props(styles.actions)}>
        {!session && (
          <Button disabled={busy} onClick={create}>
            {t('e2ee.remoteMachine.create')}
          </Button>
        )}
        {commandUsable && (
          <>
            <Button variant={preview?.summary ? 'secondary' : 'primary'} onClick={copyCommand}>
              {copied ? (
                <Check size={14} aria-hidden="true" />
              ) : (
                <Copy size={14} aria-hidden="true" />
              )}
              {t(copied ? 'e2ee.verify.copied' : 'e2ee.remoteMachine.copyCommand')}
            </Button>
            <Button variant="secondary" disabled={busy} onClick={check}>
              {t('e2ee.remoteMachine.check')}
            </Button>
          </>
        )}
        {session && expired && (
          <Button disabled={busy} onClick={renew}>
            {t('e2ee.remoteMachine.renew')}
          </Button>
        )}
        {session &&
          preview?.summary &&
          preview.macVerified !== false &&
          ['claimed', 'admitting', 'admitted'].includes(preview.status) && (
            <Button disabled={busy} onClick={approveMachine}>
              {t(
                preview.status === 'claimed'
                  ? 'e2ee.remoteMachine.allow'
                  : 'e2ee.remoteMachine.resume'
              )}
            </Button>
          )}
        {session &&
          !expired &&
          (!preview || !['admitting', 'admitted'].includes(preview.status)) && (
            <Button variant="secondary" disabled={busy} onClick={cancelPairing}>
              {t(terminal ? 'e2ee.remoteMachine.newCommand' : 'common.cancel')}
            </Button>
          )}
      </div>
    </div>
  );
}

/** An expiring command transfers pins. A separate, material-bound click grants consent. */
export function E2eeRemoteMachinePairing({
  workspaceId,
  runtime,
  visible = true,
}: {
  workspaceId: string;
  runtime: Runtime;
  /** False while a host keeps this mounted out of sight, such as a closed disclosure. */
  visible?: boolean;
}) {
  const { t } = useTranslation();
  const controller = useE2eeRemoteMachinePairing(workspaceId, runtime, visible);
  if (!controller) return null;
  return (
    <Card.Root>
      <Card.Header>
        <Card.Title>{t('e2ee.remoteMachine.title')}</Card.Title>
        <Card.Description>{t('e2ee.remoteMachine.description')}</Card.Description>
      </Card.Header>
      <E2eeRemoteMachinePairingBody controller={controller} />
    </Card.Root>
  );
}

/** Dialog presentation for encrypted-workspace machine pairing; keeps in-progress state across close/reopen. */
export function E2eeRemoteMachinePairingDialog({
  open,
  onOpenChange,
  workspaceId,
  runtime,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId: string;
  runtime: Runtime;
}) {
  const { t } = useTranslation();
  const controller = useE2eeRemoteMachinePairing(workspaceId, runtime, open);
  if (!controller) return null;
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content
        width="36rem"
        xstyle={styles.dialog}
        closeLabel={t('common.close', 'Close')}
        data-testid="e2ee-remote-machine-pairing-dialog"
      >
        <Dialog.Header>
          <Dialog.Title>{t('e2ee.remoteMachine.title')}</Dialog.Title>
          <Dialog.Description>{t('e2ee.remoteMachine.description')}</Dialog.Description>
        </Dialog.Header>
        <E2eeRemoteMachinePairingBody controller={controller} />
      </Dialog.Content>
    </Dialog.Root>
  );
}

/** Remote machines are a rarer task than adding a phone: closed until asked for. The
 * panel stays mounted, so a pairing in progress survives closing it; `children` learns
 * whether it is open. */
export function E2eeRemoteMachineDisclosure(props: { children: (open: boolean) => ReactNode }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen}>
      <div {...stylex.props(styles.disclosure)}>
        <Collapsible.Trigger
          render={
            <Button
              variant="ghost"
              size="small"
              xstyle={styles.disclosureTrigger}
              data-testid="e2ee-remote-machine-toggle"
            />
          }
        >
          <Server size={14} aria-hidden="true" />
          {t('e2ee.remoteMachine.disclosure')}
          <ChevronDown size={14} aria-hidden="true" />
        </Collapsible.Trigger>
        <Collapsible.Panel keepMounted>{props.children(open)}</Collapsible.Panel>
      </div>
    </Collapsible.Root>
  );
}
