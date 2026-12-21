import { useRequestedDeviceName } from '@/components/e2ee/e2ee-device-note';
import { rememberE2eeDeviceApproval } from '@/lib/e2ee-device-notes';
import { isRequestUnavailable, requestFailureCode } from '@/lib/e2ee-actionable-failure';
import * as stylex from '@stylexjs/stylex';
import { Result } from 'effect';
import { Check, Copy, ScanLine } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  derivePairingKeys,
  disposePairingKeys,
  PAIRING_URL_PREFIX,
  parsePairingString,
} from '@lody/e2ee-core/protocol';
import {
  accountPairingErrorCode,
  type E2eeAccountPairingApproval,
  type E2eeAccountPairingPreview,
  type E2eeAccountPairingRequestState,
  type E2eeWorkspaceRuntime,
} from '@lody/platform';
import { Alert } from '@lody/ui/alert';
import { Button } from '@lody/ui/button';
import { Card } from '@lody/ui/card';
import { Checkbox } from '@lody/ui/checkbox';
import { Spinner } from '@lody/ui/spinner';
import { Textarea } from '@lody/ui/textarea';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text as type } from '@lody/ui/tokens/scales.stylex';
import { copyTextToClipboard } from '@/lib/clipboard';
import { classifyE2eeControlFailure, custodyFailureMessage } from '@/lib/e2ee-control-failure';
import { useIsHandheldScanner } from '@/hooks/use-mobile';
import { usePoll } from '@/hooks/use-poll';
import { LedgerQrCode, useQrCamera } from './e2ee-ledger-verification';
import { isWebE2eeShell } from './e2ee-pairing-shared';
import { E2eeDevicePairArt } from '../e2ee/e2ee-illustrations';

/** A card of its own, or a plain column inside the card that hosts it. */
function Surface({
  embedded,
  children,
  ...rest
}: {
  embedded: boolean;
  children: ReactNode;
  'data-testid': string;
  'data-e2ee-pairing-surface': string;
}) {
  return embedded ? (
    <div {...rest} {...stylex.props(styles.embedded)}>
      {children}
    </div>
  ) : (
    <Card.Root {...rest}>{children}</Card.Root>
  );
}

const styles = stylex.create({
  embedded: { display: 'flex', flexDirection: 'column', gap: space[3] },
  retryAlert: {
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    paddingInline: space[4],
    paddingBlock: space[2],
    fontSize: 'var(--text-sm)',
    lineHeight: 'var(--text-sm--line-height)',
  },
  actions: { display: 'flex', flexWrap: 'wrap', gap: space[2] },
  code: {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    fontSize: type.titleSize,
    letterSpacing: '0.04em',
    userSelect: 'all',
    margin: 0,
  },
  qr: { backgroundColor: '#ffffff', padding: space[2], alignSelf: 'flex-start' },
  muted: { color: colors.secondaryLabel, margin: 0 },
  art: { display: 'flex', justifyContent: 'center', paddingBlock: space[2] },
  list: { margin: 0, paddingInlineStart: 0, listStyle: 'none', display: 'grid', gap: space[2] },
  row: { display: 'flex', alignItems: 'center', gap: space[2] },
  facts: { margin: 0, display: 'grid', gridTemplateColumns: 'auto 1fr', gap: space[2] },
  term: { color: colors.secondaryLabel },
  detail: { margin: 0 },
  video: { width: '100%', maxWidth: 320 },
});

const POLL_MS = 3000;
const time = (value: number) =>
  new Date(value).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
/** QR payload of a host-supplied, possibly grouped pairing string. */
export const qrPayload = (pairingString: string) =>
  PAIRING_URL_PREFIX + pairingString.replace(/[\s-]/g, '');
/** Checks a typed or scanned code locally, before any network request; the host
 * parses it again and owns the secret. The decoded bytes are wiped at once. */
export function localCodeError(input: string): string | null {
  const parsed = parsePairingString(input);
  if (Result.isSuccess(parsed)) {
    parsed.success.fill(0);
    return null;
  }
  return `e2ee.accountPair.code.${parsed.failure.code}`;
}
/** The public request identity of a code, for cancelling exactly the request sent under it. */
export function pairingLookupId(input: string): string | null {
  const secret = parsePairingString(input);
  if (Result.isFailure(secret)) return null;
  const keys = derivePairingKeys(secret.success);
  secret.success.fill(0);
  if (Result.isFailure(keys)) return null;
  const id = Array.from(keys.success.lookupId, (byte) => byte.toString(16).padStart(2, '0'));
  disposePairingKeys(keys.success);
  return id.join('');
}
/** Host refusals become specific messages; anything else keeps the custody wording. */
export function failureKey(error: unknown) {
  const code =
    accountPairingErrorCode(error) ?? accountPairingErrorCode({ code: requestFailureCode(error) });
  if (code) return `e2ee.accountPair.error.${code}`;
  const custody = custodyFailureMessage(classifyE2eeControlFailure(error).kind);
  if (custody) return custody;
  return isRequestUnavailable(error)
    ? 'e2ee.accountPair.error.unavailable'
    : 'e2ee.accountPair.error.failed';
}
export function CopyCodeButton({ value }: { value: string }) {
  const { t } = useTranslation();
  const live = useLive();
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <>
      <Button
        variant="secondary"
        size="small"
        onClick={() => {
          clearTimeout(timer.current);
          void copyTextToClipboard(value).then(
            () => {
              if (!live.current) return;
              setStatus('copied');
              timer.current = setTimeout(() => {
                if (live.current) setStatus('idle');
              }, 2000);
            },
            () => {
              if (live.current) setStatus('failed');
            }
          );
        }}
      >
        {status === 'copied' ? (
          <Check size={14} aria-hidden="true" />
        ) : (
          <Copy size={14} aria-hidden="true" />
        )}
        {t(status === 'copied' ? 'e2ee.accountPair.copied' : 'e2ee.accountPair.copyCode')}
      </Button>
      {status === 'failed' && (
        <p role="status" {...stylex.props(styles.muted)}>
          {t('e2ee.accountPair.copyFailed')}
        </p>
      )}
    </>
  );
}
function useLive() {
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  return live;
}

type RequestRuntime = Pick<
  E2eeWorkspaceRuntime,
  | 'requestAccountPairing'
  | 'accountPairingRequest'
  | 'subscribeAccountPairingRequest'
  | 'cancelAccountPairing'
  | 'openBrowserRecovery'
  | 'requirePersonalComputer'
>;

/**
 * New-device side. Desktop and mobile start on mount (`autoStart`); Web asks first,
 * because a browser is often shared. Shows this device's code until another of the
 * user's devices approves it, or accepts a code that device shows instead.
 */
export function E2eeAccountPairingRequest(props: {
  runtime: RequestRuntime;
  autoStart: boolean;
  /** Called once the whole request joined, or once `workspaceId` itself joined:
   * workspaces join independently while others may stay pending. */
  onJoined: () => void;
  workspaceId?: string;
  pollMs?: number;
  /** Consent-first browser choice; approval then uses the existing automatic flow. */
  onRequestApproval?: () => void;
}) {
  const { runtime } = props;
  const { t } = useTranslation();
  const live = useLive();
  const [state, setState] = useState<E2eeAccountPairingRequestState | null>(null);
  const [phase, setPhase] = useState<'loading' | 'idle' | 'busy' | 'ready'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [entering, setEntering] = useState(false);
  const [personalComputer, setPersonalComputer] = useState(false);
  const personalRequired = Boolean(runtime.requirePersonalComputer || runtime.openBrowserRecovery);
  const [input, setInput] = useState('');
  const [camera, setCamera] = useState(false);
  // Phones scan the code another device shows; computers paste it.
  const canScan =
    useIsHandheldScanner() &&
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function';
  const joined = useRef(false);
  const accept = (next: E2eeAccountPairingRequestState | null) => {
    if (!live.current) return;
    setState(next);
    setPhase(next ? 'ready' : 'idle');
    const workspaceJoined = next?.workspaces.some(
      (workspace) => workspace.workspaceId === props.workspaceId && workspace.state === 'joined'
    );
    if ((next?.status === 'joined' || workspaceJoined) && !joined.current) {
      joined.current = true;
      props.onJoined();
    }
  };
  const run = async (operation: () => Promise<void>) => {
    setPhase('busy');
    setError(null);
    try {
      await operation();
    } catch (failure) {
      if (!live.current) return;
      setError(failureKey(failure));
      setPhase((current) => (current === 'busy' ? (state ? 'ready' : 'idle') : current));
    }
  };
  const start = (pairingString?: string) => {
    if (personalRequired && !personalComputer) return Promise.resolve();
    if (props.onRequestApproval) {
      props.onRequestApproval();
      return Promise.resolve();
    }
    return run(async () => accept(await runtime.requestAccountPairing!({ pairingString })));
  };
  useEffect(() => {
    if (props.onRequestApproval) {
      setPhase('idle');
      return undefined;
    }
    // Approver-only portable hosts must not start an unsupported requester.
    if (!runtime.requestAccountPairing) return undefined;
    let cancelled = false;
    void (async () => {
      try {
        const retained = (await runtime.accountPairingRequest?.()) ?? null;
        if (cancelled) return;
        if (
          retained?.status === 'waiting' ||
          retained?.status === 'upgrade-required' ||
          !props.autoStart
        )
          accept(retained);
        else await start();
      } catch (failure) {
        if (cancelled) return;
        setError(failureKey(failure));
        setPhase('idle');
      }
    })();
    return () => {
      cancelled = true;
    };
    // Recovery and automatic start happen once per mounted host.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtime]);
  const lookupId = state?.status === 'waiting' ? state.lookupId : undefined;
  const subscribeRequest = useMemo(
    () =>
      lookupId && runtime.subscribeAccountPairingRequest
        ? (changed: () => void) => runtime.subscribeAccountPairingRequest!(lookupId, changed)
        : undefined,
    [lookupId, runtime]
  );
  usePoll(
    phase === 'ready' && state?.status === 'waiting' && Boolean(runtime.accountPairingRequest),
    props.pollMs ?? POLL_MS,
    async () => {
      try {
        const next = await runtime.accountPairingRequest!();
        if (next) accept(next);
      } catch (failure) {
        if (live.current) setError(failureKey(failure));
      }
    },
    subscribeRequest,
    true
  );
  const restart = () =>
    run(async () => {
      await runtime.cancelAccountPairing?.();
      accept(await runtime.requestAccountPairing!({}));
    });
  const enterCode = () => {
    const local = localCodeError(input);
    if (local) return setError(local);
    setEntering(false);
    void start(input.trim());
  };
  // A scanned code is submitted at once: the host parses it again and checks the account.
  const { video, state: cameraState } = useQrCamera(camera, (scanned) => {
    setCamera(false);
    const value = scanned.trim();
    const wrong = localCodeError(value);
    if (wrong) return setError(wrong);
    setEntering(false);
    setInput('');
    void start(value);
  });
  if (!runtime.requestAccountPairing) return null;
  const terminal = state && state.status !== 'waiting' && state.status !== 'joined';
  return (
    <Card.Root data-testid="e2ee-account-pairing-request" data-e2ee-pairing-surface="">
      {phase === 'idle' && !state && (
        <div {...stylex.props(styles.art)}>
          <E2eeDevicePairArt width={152} />
        </div>
      )}
      <Card.Title>{t('e2ee.accountPair.request.title')}</Card.Title>
      {phase === 'idle' && !state && (
        <p {...stylex.props(styles.muted)}>
          {t(personalRequired ? 'e2ee.browserUnlock.help' : 'e2ee.accountPair.request.web')}
        </p>
      )}
      {personalRequired && state?.status !== 'joined' && (
        <>
          <label {...stylex.props(styles.actions)}>
            <Checkbox
              checked={personalComputer}
              aria-label={t('e2ee.browserUnlock.personal')}
              onCheckedChange={(checked) => setPersonalComputer(checked === true)}
            />
            {t('e2ee.browserUnlock.personal')}
          </label>
          <p {...stylex.props(styles.muted)}>{t('e2ee.browserUnlock.risk')}</p>
        </>
      )}
      {phase === 'idle' && !state && (
        <div {...stylex.props(styles.actions)}>
          <Button disabled={personalRequired && !personalComputer} onClick={() => void start()}>
            {t('e2ee.accountPair.request.start')}
          </Button>
          {personalRequired && runtime.openBrowserRecovery && props.workspaceId && (
            <Button
              variant="secondary"
              disabled={!personalComputer}
              onClick={() =>
                void run(async () => {
                  if (
                    props.workspaceId &&
                    (await runtime.openBrowserRecovery!(props.workspaceId))
                  ) {
                    if (live.current && !joined.current) {
                      joined.current = true;
                      props.onJoined();
                    }
                  }
                  if (live.current) setPhase(state ? 'ready' : 'idle');
                })
              }
            >
              {t('e2ee.browserUnlock.open')}
            </Button>
          )}
        </div>
      )}
      {personalRequired &&
        state &&
        state.status !== 'joined' &&
        runtime.openBrowserRecovery &&
        props.workspaceId && (
          <div {...stylex.props(styles.actions)}>
            <Button
              variant="secondary"
              disabled={!personalComputer || phase === 'busy' || phase === 'loading'}
              onClick={() =>
                void run(async () => {
                  if (
                    props.workspaceId &&
                    (await runtime.openBrowserRecovery!(props.workspaceId))
                  ) {
                    if (live.current && !joined.current) {
                      joined.current = true;
                      props.onJoined();
                    }
                  }
                  if (live.current) setPhase(state ? 'ready' : 'idle');
                })
              }
            >
              {t('e2ee.browserUnlock.open')}
            </Button>
          </div>
        )}
      {state?.status === 'waiting' && state.pairingString && (
        <>
          <p>{t('e2ee.accountPair.request.show')}</p>
          <div {...stylex.props(styles.qr)}>
            <LedgerQrCode
              payload={qrPayload(state.pairingString)}
              size={200}
              label={t('e2ee.accountPair.code.label')}
            />
          </div>
          <div {...stylex.props(styles.actions)}>
            <p data-testid="e2ee-account-pairing-string" {...stylex.props(styles.code)}>
              {state.pairingString}
            </p>
            <CopyCodeButton value={state.pairingString} />
          </div>
          <p {...stylex.props(styles.muted)}>{t('e2ee.accountPair.request.private')}</p>
        </>
      )}
      {state?.status === 'waiting' && !state.pairingString && (
        <p>{t('e2ee.accountPair.request.answered')}</p>
      )}
      {state?.status === 'waiting' && (
        <p role="status" {...stylex.props(styles.muted)}>
          {t('e2ee.accountPair.request.waiting', { time: time(state.expiresAt) })}
        </p>
      )}
      {state?.status === 'joined' && <p role="status">{t('e2ee.accountPair.request.joined')}</p>}
      {state && state.workspaces.some((workspace) => workspace.state === 'blocked') && (
        <p role="status" {...stylex.props(styles.muted)}>
          {t('e2ee.accountPair.request.blocked', {
            names: state.workspaces
              .filter((workspace) => workspace.state === 'blocked')
              .map((workspace) => workspace.name)
              .join(', '),
          })}
        </p>
      )}

      {terminal && (
        <>
          <p role="status">
            {state.status === 'upgrade-required'
              ? t(
                  isWebE2eeShell()
                    ? 'e2ee.accountPair.upgrade.web'
                    : 'e2ee.accountPair.upgrade.help'
                )
              : t(`e2ee.accountPair.request.${state.status}`)}
          </p>
          {state.status === 'upgrade-required' && isWebE2eeShell() && (
            <div {...stylex.props(styles.actions)}>
              <Button onClick={() => window.location.reload()}>{t('common.refresh')}</Button>
            </div>
          )}
        </>
      )}
      {entering && (
        <>
          {canScan &&
            (camera ? (
              <>
                <video ref={video} muted playsInline {...stylex.props(styles.video)} />
                <div {...stylex.props(styles.actions)}>
                  <Button variant="ghost" onClick={() => setCamera(false)}>
                    {t('common.cancel')}
                  </Button>
                </div>
              </>
            ) : (
              <Button
                disabled={phase === 'busy' || (personalRequired && !personalComputer)}
                onClick={() => {
                  setError(null);
                  setCamera(true);
                }}
              >
                <ScanLine size={16} aria-hidden="true" />
                {t('e2ee.accountPair.request.scan')}
              </Button>
            ))}
          {(cameraState === 'denied' || cameraState === 'unavailable') && (
            <p {...stylex.props(styles.muted)}>
              {t(
                cameraState === 'denied'
                  ? 'e2ee.pairing.cameraDenied'
                  : 'e2ee.scanJoin.cameraUnavailable'
              )}
            </p>
          )}
          <Textarea
            aria-label={t('e2ee.accountPair.code.label')}
            placeholder={t('e2ee.accountPair.code.placeholder')}
            value={input}
            maxLength={200}
            onChange={(event) => {
              setInput(event.target.value);
              setError(null);
            }}
          />
          <div {...stylex.props(styles.actions)}>
            <Button
              disabled={
                !input.trim() || phase === 'busy' || (personalRequired && !personalComputer)
              }
              onClick={enterCode}
            >
              {phase === 'busy' && <Spinner size="small" />}
              {t('e2ee.accountPair.request.useCode')}
            </Button>
            <Button
              variant="ghost"
              disabled={phase === 'busy'}
              onClick={() => {
                setEntering(false);
                setCamera(false);
                setInput('');
                setError(null);
              }}
            >
              {t('common.cancel')}
            </Button>
          </div>
        </>
      )}
      <div {...stylex.props(styles.actions)}>
        {state && state.status !== 'joined' && (
          <Button
            variant="secondary"
            disabled={phase === 'busy' || (personalRequired && !personalComputer)}
            onClick={() => void restart()}
          >
            {t('e2ee.accountPair.request.restart')}
          </Button>
        )}
        {!props.onRequestApproval && !entering && state?.status !== 'joined' && (
          <Button variant="ghost" disabled={phase === 'busy'} onClick={() => setEntering(true)}>
            {t('e2ee.accountPair.request.haveCode')}
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" {...stylex.props(styles.muted)}>
          {t(error)}
        </p>
      )}
    </Card.Root>
  );
}

/** The key request after a join failed: says so, and asks again only when the user does. */
export function E2eeAccountPairingKeyRetry(props: { onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <div role="alert" {...stylex.props(styles.retryAlert)}>
      <span>{t('e2ee.accountPair.request.keyFailed')}</span>
      <Button variant="secondary" size="small" onClick={props.onRetry}>
        {t('e2ee.accountPair.request.keyRetry')}
      </Button>
    </div>
  );
}

type ApproveRuntime = Pick<
  E2eeWorkspaceRuntime,
  'inspectAccountPairing' | 'approveAccountPairing' | 'declineAccountPairing'
>;
type ApprovePhase =
  | { kind: 'enter' }
  | { kind: 'confirm'; pairingString: string; preview: E2eeAccountPairingPreview }
  | { kind: 'done'; result: E2eeAccountPairingApproval; preview: E2eeAccountPairingPreview }
  | { kind: 'declined' };

/**
 * Approving side, on an already approved personal device. The host verifies the
 * request before anything is shown; the user then reads the fixed warning, sees the
 * named target and its scope, and may deselect any workspace before approving.
 */
export function E2eeAccountPairingApprove(props: {
  runtime: ApproveRuntime;
  /** Inside another card, under that card's own heading: no card or title of its own. */
  embedded?: boolean;
}) {
  const { runtime } = props;
  const { t } = useTranslation();
  const requestedName = useRequestedDeviceName();
  const live = useLive();
  const [phase, setPhase] = useState<ApprovePhase>({ kind: 'enter' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [camera, setCamera] = useState(false);
  const cameraSupported =
    typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function';
  const run = async (operation: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await operation();
    } catch (failure) {
      if (live.current) setError(failureKey(failure));
    } finally {
      if (live.current) setBusy(false);
    }
  };
  const confirm = (pairingString: string, preview: E2eeAccountPairingPreview) => {
    setSelected(new Set(preview.workspaces.map((workspace) => workspace.workspaceId)));
    setPhase({ kind: 'confirm', pairingString, preview });
  };
  const check = (code: string) => {
    const local = localCodeError(code);
    if (local) return setError(local);
    const pairingString = code.trim();
    void run(async () => {
      const preview = await runtime.inspectAccountPairing!(pairingString);
      if (!live.current) return;
      if (!preview) setError('e2ee.accountPair.approve.notFound');
      else confirm(pairingString, preview);
    });
  };
  const { video, state: cameraState } = useQrCamera(camera, (scanned) => {
    setCamera(false);
    setInput(scanned);
    check(scanned);
  });
  if (!runtime.inspectAccountPairing || !runtime.approveAccountPairing) return null;
  const reset = () => {
    setPhase({ kind: 'enter' });
    setInput('');
    setError(null);
  };
  return (
    <Surface
      embedded={props.embedded === true}
      data-testid="e2ee-account-pairing-approve"
      data-e2ee-pairing-surface=""
    >
      {!props.embedded && <Card.Title>{t('e2ee.accountPair.approve.title')}</Card.Title>}
      {phase.kind === 'enter' && (
        <>
          <p {...stylex.props(styles.muted)}>{t('e2ee.accountPair.approve.lead')}</p>
          {cameraSupported &&
            (camera ? (
              <>
                <video ref={video} muted playsInline {...stylex.props(styles.video)} />
                <div {...stylex.props(styles.actions)}>
                  <Button variant="ghost" onClick={() => setCamera(false)}>
                    {t('common.cancel')}
                  </Button>
                </div>
              </>
            ) : (
              <Button variant="secondary" onClick={() => setCamera(true)}>
                <ScanLine size={16} aria-hidden="true" />
                {t('e2ee.accountPair.approve.scan')}
              </Button>
            ))}
          {(cameraState === 'denied' || cameraState === 'unavailable') && (
            <p {...stylex.props(styles.muted)}>
              {t(
                cameraState === 'denied'
                  ? 'e2ee.pairing.cameraDenied'
                  : 'e2ee.scanJoin.cameraUnavailable'
              )}
            </p>
          )}
          <Textarea
            aria-label={t('e2ee.accountPair.code.label')}
            placeholder={t('e2ee.accountPair.code.placeholder')}
            value={input}
            maxLength={200}
            onChange={(event) => {
              setInput(event.target.value);
              setError(null);
            }}
          />
          <div {...stylex.props(styles.actions)}>
            <Button disabled={!input.trim() || busy} onClick={() => check(input)}>
              {busy && <Spinner size="small" />}
              {t('e2ee.accountPair.approve.check')}
            </Button>
          </div>
        </>
      )}
      {phase.kind === 'confirm' && (
        <>
          <Alert.Root tone="warning">
            <Alert.Title>{t('e2ee.accountPair.approve.warningTitle')}</Alert.Title>
            <Alert.Description>{t('e2ee.accountPair.approve.warning')}</Alert.Description>
          </Alert.Root>
          <dl {...stylex.props(styles.facts)}>
            <dt {...stylex.props(styles.term)}>{t('e2ee.accountPair.approve.device')}</dt>
            <dd {...stylex.props(styles.detail)}>
              <span data-testid="e2ee-account-pairing-device">
                {requestedName(phase.preview.deviceName)}
              </span>
              <p {...stylex.props(styles.muted)}>{t('e2ee.addPhone.confirm.device')}</p>
            </dd>
            <dt {...stylex.props(styles.term)}>{t('e2ee.accountPair.approve.location')}</dt>
            <dd {...stylex.props(styles.detail)}>
              {phase.preview.approximateLocation ?? t('e2ee.accountPair.approve.locationUnknown')}
            </dd>
            <dt {...stylex.props(styles.term)}>{t('e2ee.accountPair.approve.requestedAt')}</dt>
            <dd {...stylex.props(styles.detail)}>{time(phase.preview.requestedAt)}</dd>
          </dl>
          <p>
            {t('e2ee.accountPair.approve.scope', {
              count: selected.size,
              total: phase.preview.workspaces.length,
            })}
          </p>
          <ul {...stylex.props(styles.list)}>
            {phase.preview.workspaces.map((workspace) => (
              <li key={workspace.workspaceId} {...stylex.props(styles.row)}>
                <Checkbox
                  checked={selected.has(workspace.workspaceId)}
                  aria-label={workspace.name}
                  data-workspace-id={workspace.workspaceId}
                  onCheckedChange={(checked) =>
                    setSelected((current) => {
                      const next = new Set(current);
                      if (checked) next.add(workspace.workspaceId);
                      else next.delete(workspace.workspaceId);
                      return next;
                    })
                  }
                />
                <span>{workspace.name}</span>
              </li>
            ))}
          </ul>
          {phase.preview.unavailable.length > 0 && (
            <p {...stylex.props(styles.muted)}>
              {t('e2ee.accountPair.approve.unavailable', {
                names: phase.preview.unavailable.map((workspace) => workspace.name).join(', '),
              })}
            </p>
          )}
          <div {...stylex.props(styles.actions)}>
            <Button
              disabled={busy || selected.size === 0}
              onClick={() =>
                void run(async () => {
                  rememberE2eeDeviceApproval(
                    phase.preview.workspaces.filter((item) => selected.has(item.workspaceId)),
                    phase.preview.deviceName
                  );
                  const result = await runtime.approveAccountPairing!({
                    pairingString: phase.pairingString,
                    requestId: phase.preview.requestId,
                    // Keep the host's order; only the user's choice changes the set.
                    workspaceIds: phase.preview.workspaces
                      .map((workspace) => workspace.workspaceId)
                      .filter((id) => selected.has(id)),
                  });
                  if (live.current) setPhase({ kind: 'done', result, preview: phase.preview });
                })
              }
            >
              {t('e2ee.accountPair.approve.approve', {
                device: requestedName(phase.preview.deviceName),
              })}
            </Button>
            {runtime.declineAccountPairing && (
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await runtime.declineAccountPairing!({
                      pairingString: phase.pairingString,
                      requestId: phase.preview.requestId,
                    });
                    if (live.current) setPhase({ kind: 'declined' });
                  })
                }
              >
                {t('e2ee.accountPair.approve.decline')}
              </Button>
            )}
            <Button variant="ghost" disabled={busy} onClick={reset}>
              {t('common.cancel')}
            </Button>
          </div>
        </>
      )}
      {phase.kind === 'done' && (
        <>
          <ul {...stylex.props(styles.list)} aria-live="polite">
            {phase.result.workspaces.map((item) => (
              <li key={item.workspaceId} data-outcome={item.outcome}>
                {t(`e2ee.accountPair.outcome.${item.outcome}`, {
                  name:
                    phase.preview.workspaces.find(
                      (workspace) => workspace.workspaceId === item.workspaceId
                    )?.name ?? item.workspaceId,
                })}
              </li>
            ))}
          </ul>
          <div {...stylex.props(styles.actions)}>
            <Button variant="secondary" onClick={reset}>
              {t('e2ee.accountPair.approve.another')}
            </Button>
          </div>
        </>
      )}
      {phase.kind === 'declined' && (
        <>
          <p role="status">{t('e2ee.accountPair.approve.declined')}</p>
          <div {...stylex.props(styles.actions)}>
            <Button variant="secondary" onClick={reset}>
              {t('e2ee.accountPair.approve.another')}
            </Button>
          </div>
        </>
      )}
      {error && (
        <p role="alert" {...stylex.props(styles.muted)}>
          {t(error)}
        </p>
      )}
    </Surface>
  );
}
