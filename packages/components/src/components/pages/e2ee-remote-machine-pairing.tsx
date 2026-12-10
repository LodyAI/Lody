import { rememberE2eeDeviceApproval } from '@/lib/e2ee-device-notes';
import {
  isLocalStorageFailure,
  isRequestUnavailable,
  requestFailureCode,
} from '@/lib/e2ee-actionable-failure';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import { Button } from '@lody/ui/button';
import { Card } from '@lody/ui/card';
import { Collapsible } from '@lody/ui/collapsible';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Check, ChevronDown, Copy, Server } from 'lucide-react';
import { usePoll } from '@/hooks/use-poll';
import { copyTextToClipboard } from '@/lib/clipboard';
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
};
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
const isTerminal = (status: Preview['status']) =>
  ['cancelled', 'expired', 'conflict', 'ready'].includes(status);
const MONO = 'ui-monospace, SFMono-Regular, Menlo, monospace';
const styles = stylex.create({
  disclosure: { display: 'flex', flexDirection: 'column', gap: space[2] },
  dialog: { overflowY: 'auto', overscrollBehavior: 'contain' },
  body: { display: 'flex', flexDirection: 'column', gap: space[3] },
  actions: { display: 'flex', flexWrap: 'wrap', gap: space[2] },
  // One command line on dark ground, as it will look in the machine's terminal.
  command: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: space[2],
    paddingInlineStart: space[3],
    paddingInlineEnd: space[1],
    borderRadius: radius.medium,
    backgroundColor: '#1e1e1e',
    color: '#e8e8e8',
    fontFamily: MONO,
    fontSize: text.footnoteSize,
  },
  commandText: {
    flexGrow: 1,
    minWidth: 0,
    maxHeight: '9em',
    overflowY: 'auto',
    overflowWrap: 'anywhere',
    userSelect: 'all',
  },
  copy: { color: '#e8e8e8' },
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
});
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
function useE2eeRemoteMachinePairing(workspaceId: string, runtime: Runtime, visible: boolean) {
  const [session, setSession] = useState<{ pairingSessionId: string; command: string } | null>(
    null
  );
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
    if (!session) return;
    const currentGen = generation.current;
    void copyTextToClipboard(session.command).then(
      () => {
        if (generation.current === currentGen) setCopied(true);
      },
      // Denied clipboard: the command stays selectable.
      () => undefined
    );
  };
  const create = () =>
    void run(async (currentGen) => {
      const next = await begin(workspaceId);
      if (generation.current === currentGen) {
        setSession(next);
        setPreview(null);
        setCopied(false);
      }
    });
  /** Checking only reads, so the next successful refresh clears its failure. */
  const check = () => void run(refresh, setRefreshError);
  const approveMachine = () => {
    if (!session) return;
    const summary = preview?.summary ?? '';
    void run(async (currentGen) => {
      // The command carries no machine name; the machine adds its own after it joins.
      rememberE2eeDeviceApproval([{ workspaceId, deviceId: preview?.material?.deviceId }]);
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
  const cancelPairing = () => {
    if (!session) return;
    void run(async (currentGen) => {
      await cancel(workspaceId, session.pairingSessionId);
      if (generation.current === currentGen) {
        setSession(null);
        setPreview(null);
        setCopied(false);
      }
    });
  };
  return {
    session,
    preview,
    busy,
    copied,
    error: error ?? refreshError,
    copyCommand,
    create,
    check,
    approveMachine,
    cancelPairing,
  };
}

type PairingController = NonNullable<ReturnType<typeof useE2eeRemoteMachinePairing>>;

function E2eeRemoteMachinePairingBody({ controller }: { controller: PairingController }) {
  const { t } = useTranslation();
  const {
    session,
    preview,
    busy,
    copied,
    error,
    copyCommand,
    create,
    check,
    approveMachine,
    cancelPairing,
  } = controller;
  const terminal = preview && isTerminal(preview.status);
  const location =
    [preview?.location?.city, preview?.location?.country].filter(Boolean).join(', ') ||
    t('e2ee.remoteMachine.unknown');
  return (
    <div {...stylex.props(styles.body)}>
      {error && <p role="alert">{t(error)}</p>}
      {session && (
        <>
          <div {...stylex.props(styles.command)}>
            <span
              aria-label={t('e2ee.remoteMachine.command')}
              {...stylex.props(styles.commandText)}
            >
              {session.command}
            </span>
            <Button
              variant="ghost"
              size="small"
              icon
              aria-label={t(copied ? 'e2ee.verify.copied' : 'e2ee.remoteMachine.copyCommand')}
              onClick={copyCommand}
              {...stylex.props(styles.copy)}
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
            </Button>
          </div>
          <p {...stylex.props(styles.message)}>{t('e2ee.remoteMachine.commandHelp')}</p>
        </>
      )}
      {session && (
        <p role="status">
          {t(
            preview?.status === 'conflict' && preview.noAdmissionReserved
              ? 'e2ee.remoteMachine.status.claimedByAnotherMachine'
              : preview?.status === 'expired' || preview?.status === 'conflict'
                ? 'e2ee.remoteMachine.expiredOrConflict'
                : `e2ee.remoteMachine.status.${preview?.status ?? 'pending'}`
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
        {session && !terminal && (
          <Button variant="secondary" disabled={busy} onClick={check}>
            {t('e2ee.remoteMachine.check')}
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
        {session && (!preview || !['admitting', 'admitted'].includes(preview.status)) && (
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
          render={<Button variant="ghost" size="small" data-testid="e2ee-remote-machine-toggle" />}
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
