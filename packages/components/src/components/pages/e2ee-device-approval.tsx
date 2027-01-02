import * as stylex from '@stylexjs/stylex';
import { ClipboardPaste, QrCode } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { PAIRING_REQUEST_MAX_LIFETIME_MS } from '@lody/e2ee-core/protocol';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import type {
  E2eeAccountPairingApprovableWorkspace,
  E2eeAccountPairingApproval,
  E2eeAutomaticPairingReview,
  E2eeWorkspaceRuntime,
} from '@lody/platform';
import { Button } from '@lody/ui/button';
import { Drawer } from '@lody/ui/drawer';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { formatE2eeApprovalTime, useRequestedDeviceName } from '@/components/e2ee/e2ee-device-note';
import { useDeviceLetInToast } from '@/hooks/use-device-let-in-toast';
import { useKnowsPhone } from '@/hooks/use-knows-phone';
import { useHasCamera } from '@/hooks/use-has-camera';
import { useIsHandheldScanner, useIsMobile } from '@/hooks/use-mobile';
import { useNameList } from '@/hooks/use-name-list';
import { useSmoothPanelHeight } from '@/hooks/use-smooth-panel-height';
import { useStableCallback } from '@/hooks/use-stable-callback';
import { cameraSupported } from '@/lib/camera-supported';
import { rememberE2eeDeviceApproval } from '@/lib/e2ee-device-notes';
import { pairingFailureKey } from '@/lib/e2ee-pairing-failure-key';
import { refusalOf } from '@/lib/e2ee-pairing-refusal';
import { hasVisibleSurface } from '@/lib/has-visible-surface';
import { namesPhone } from '@/lib/names-phone';
import { isAndroidRuntimeEnvironment } from '@/lib/native-platform';
import { phoneToasts } from '@/lib/phone-toasts';
import { useStableValue } from '@/lib/sidebar-row-identity';
import { toast } from '@/lib/toast';
import { Dialog } from '@/ui/dialog';
import { notifyE2eeLedgerChanged } from '../../providers/e2ee-runtime-notifications';
import { E2eeAllowDevice } from '../e2ee/e2ee-allow-device';
import { E2eeAskForCode, type CodePurpose } from '../e2ee/e2ee-ask-for-code';
import { E2eeBackToApp } from '../e2ee/e2ee-back-to-app';
import type { DeviceCodeMode } from '../e2ee/e2ee-device-code-step';
import { E2eeDeviceNotLetIn } from '../e2ee/e2ee-device-not-let-in';
import { E2eeDevicePartlyLetIn } from '../e2ee/e2ee-device-partly-let-in';
import { E2eeDeviceRequestCard } from '../e2ee/e2ee-device-request-card';
import { E2eeInstallLodyStep } from '../e2ee/e2ee-install-lody-step';
import { E2eeNamedButton } from '../e2ee/e2ee-named-button';
import { E2eeRequestOver } from '../e2ee/e2ee-request-over';
import { E2eeRouteButton } from '../e2ee/e2ee-route-button';
import { E2eeSendingKeys } from '../e2ee/e2ee-sending-keys';
import { E2eeStep } from '../e2ee/e2ee-step';
import { PhoneToastViewport } from '../phone-toast-viewport';
import {
  canAddPhone,
  toggleExcludedWorkspace,
  unadmittedWorkspaces,
  useAddPhone,
  type AddPhoneRuntime,
} from './e2ee-add-phone';
import { E2eeAddPhoneSteps } from './e2ee-add-phone-steps';
import { type E2eeDeviceRequestsUi, type E2eeWaitingDevice } from './e2ee-device-requests';
import { findRequest } from './e2ee-find-request';
import { isWebE2eeShell, PrivatePairingSurface } from './e2ee-pairing-shared';

const POLL_MS = 2000;

export type NamedWorkspace = { workspaceId: string; name: string };
const NO_RUNTIME: AddPhoneRuntime = {};

/** The device that announced itself, where the window opened for one, and what it wants. */
type Announced = { request?: string; workspaceName?: string };
/** What the window asks for, until an answer replaces it. */
type View =
  /** “Add a phone”: this device's code where a phone is known, else how to get Lody. */
  | { kind: 'add-phone' }
  | { kind: 'install' }
  | { kind: 'choose'; request: string; workspaceName: string }
  /** A new code of this device, or the `kept` question of the phone that used the last one. */
  | ({ kind: 'show'; kept?: boolean } & Announced)
  | ({ kind: 'enter'; purpose: CodePurpose; mode?: DeviceCodeMode; getApp?: boolean } & Announced);

/** A request the host verified under the code the person entered here. */
type Asked = {
  /** Its announcement, through which it is answered. An older app makes none. */
  announced?: string;
  requestId?: string;
  code?: string;
  /** Let in whatever else is ticked: the workspace the announcement is for. */
  includedId?: string;
  purpose: CodePurpose;
  phone: boolean;
  deviceName: string;
  requestedAt: number;
  expiresAt: number;
  place?: string | null;
  workspaces: readonly E2eeAccountPairingApprovableWorkspace[];
  unavailable: number;
};

/** Allowed, but not every key got there. `result` names all workspaces that were ticked:
 * the host takes a retry only for the same ones. */
type PartlyLetIn = {
  kind: 'partial';
  asked: Asked;
  result: E2eeAccountPairingApproval;
  error?: string;
};
/** What the window shows once the person answered; the request may be gone by then. */
type Answer =
  | { kind: 'sending' }
  | PartlyLetIn
  /** Moving to the app on this very phone: that is the next screen to look at. */
  | { kind: 'app'; workspaces: string }
  | { kind: 'refused'; purpose: CodePurpose }
  | { kind: 'over'; purpose: CodePurpose; reason: string };

type Found = Readonly<Partial<Record<CodePurpose, Asked | undefined>>>;
/** The same object while none of them expired. */
const unexpired = (all: Found) =>
  Object.values(all).reduce<Found>(
    (rest, item) =>
      item && item.expiresAt <= Date.now() ? { ...rest, [item.purpose]: undefined } : rest,
    all
  );

type DeviceWindow = { open: boolean; view: View; answer: Answer | null };
const CLOSED: DeviceWindow = { open: false, view: { kind: 'add-phone' }, answer: null };

/** What was entered for one request, or for one kind of device while no request is known. */
type Entry = {
  text: string;
  /** The host is checking its code. */
  checking?: boolean;
  /** `again`: the code may be right, only the answer to it did not arrive. */
  error?: { text: string; again?: string };
  /** Unticked workspaces; every other one is let in. */
  excluded: ReadonlySet<string>;
};
const EMPTY_ENTRY: Entry = { text: '', error: undefined, excluded: new Set() };
const entryOwner = (view: View) =>
  view.kind === 'enter' ? (view.request ?? view.purpose) : view.kind;

/** One waiting device in plain facts, so that a poll without news changes nothing. */
type Waiting = {
  id: string;
  phone: boolean;
  checked?: { name: string; workspaces: string };
  workspaceName: string;
  /** Its question is on screen. */
  asking: boolean;
  refusable: boolean;
};
/** Ids of the waiting devices that no announcement stands for. */
const SHOWN_CODE = 'shown-code';
const enteredCode = ({ purpose }: Asked) => `entered-code:${purpose}`;
const PARTLY_IN = 'partly-in';

/** The request behind these is over; a new one has to be made on the other device. */
const TERMINAL: readonly unknown[] = [
  'pairing-expired',
  'pairing-used',
  'pairing-tampered',
  'pairing-elsewhere',
  'pairing-update-required',
];

const announcedAsked = (row: E2eeAutomaticPairingReview, purpose: CodePurpose): Asked | null =>
  // Workspaces are known only once the host verified the request under the entered code.
  row.workspaces?.length
    ? {
        announced: row.id,
        requestId: row.requestId,
        includedId: row.workspaceId,
        purpose,
        phone: namesPhone(row.deviceName),
        deviceName: row.deviceName,
        requestedAt: row.requestedAt ?? row.expiresAt - PAIRING_REQUEST_MAX_LIFETIME_MS,
        expiresAt: row.expiresAt,
        place: row.approximateLocation,
        workspaces: row.workspaces,
        unavailable: row.unavailable?.length ?? 0,
      }
    : null;

/** Asks about the devices that want in, one window at a time, and tells the rest of the app
 * what waits. */
export function E2eeAutomaticPairingInboxHost({
  accountKey,
  runtime,
  email: signedInAs,
  opens,
  onRequestsUiChange,
}: {
  accountKey: string;
  runtime?: E2eeWorkspaceRuntime;
  email?: string;
  opens: readonly NamedWorkspace[];
  onRequestsUiChange: (ui: E2eeDeviceRequestsUi) => void;
}) {
  const { t, i18n } = useTranslation();
  const isMobile = useIsMobile();
  const requestedName = useRequestedDeviceName();
  const listed = useNameList();
  const reportLetIn = useDeviceLetInToast(isMobile ? phoneToasts : undefined);
  const reportUnfinished = (deviceName: string, onReview?: () => void) =>
    toast.error(
      t('e2ee.letIn.unfinished', { name: requestedName(deviceName) }),
      onReview ? { action: { label: t('e2ee.joinRequest.review'), onClick: onReview } } : undefined
    );
  const workspace = useAtomValue(activeWorkspaceRuntimeAtom);
  const handheld = useIsHandheldScanner();
  const hasCamera = useHasCamera();
  // Many computers have no camera, and those start with typing.
  const canScan = handheld ? cameraSupported() : hasCamera;
  const firstMode: DeviceCodeMode = canScan ? 'ask' : 'type';
  const canShowCode = canAddPhone(runtime);
  const canTakeCode = Boolean(runtime?.inspectAccountPairing && runtime.approveAccountPairing);
  const letsIn = opens.length > 0 && canTakeCode;
  const canMoveToApp = letsIn && isWebE2eeShell() && !isAndroidRuntimeEnvironment();
  const email = signedInAs || t('e2ee.letIn.sameAccount');
  const home =
    (opens.find((item) => item.workspaceId === workspace?.workspaceId) ?? opens[0])?.name ?? '';
  const [requests, setRequests] = useState<E2eeAutomaticPairingReview[]>([]);
  /** `requests` as of now, for whatever goes on after an await. */
  const requestsRef = useRef(requests);
  const updateRequests = useCallback(
    (change: (rows: E2eeAutomaticPairingReview[]) => E2eeAutomaticPairingReview[]) => {
      requestsRef.current = change(requestsRef.current);
      setRequests(requestsRef.current);
    },
    []
  );
  const [inbox, setInbox] = useState(false);
  const [shown, setShown] = useState(CLOSED);
  /** `shown` as of now. A late answer compares itself with it before it changes the window. */
  const onScreen = useRef(shown);
  const turn = useCallback((change: Partial<DeviceWindow>) => {
    onScreen.current = { ...onScreen.current, ...change };
    setShown(onScreen.current);
  }, []);
  const { open, view, answer } = shown;
  /** By `entryOwner`: a late answer about one device never touches what was entered for another. */
  const [entries, setEntries] = useState<Readonly<Record<string, Entry>>>({});
  const edit = (owner: string, change: Partial<Entry>) =>
    setEntries((all) => ({ ...all, [owner]: { ...(all[owner] ?? EMPTY_ENTRY), ...change } }));
  const subject = entryOwner(view);
  const entered = entries[subject] ?? EMPTY_ENTRY;
  /** Requests nobody announced, each found under the code entered for its purpose. */
  const [found, setFound] = useState<Found>({});
  const forget = (purpose: CodePurpose) => setFound((all) => ({ ...all, [purpose]: undefined }));
  /** An approval that did not get everywhere, after the window went on to something else. */
  const [leftOver, setLeftOver] = useState<PartlyLetIn | null>(null);
  /** Announcements that had their turn: they never open the window by themselves again. */
  const deferred = useRef(new Set<string>());
  /** Announcements whose question the person closed. */
  const closed = useRef(new Set<string>());
  /** Monotonic set of request IDs that have reached a terminal outcome in this session
   * (approved or declined); never cleared by transient poll gaps. */
  const settled = useRef(new Set<string>());
  /** The codes announced requests were verified under, for a retry of what was signed. */
  const codes = useRef(new Map<string, string>());
  /** Allowed, but the host has not finished the announced request; it goes on by itself. */
  const unfinished = useRef<PartlyLetIn | null>(null);
  /** Another object once the host changed or the inbox is gone. */
  const actionOwner = useRef({});
  useLayoutEffect(
    () => () => {
      actionOwner.current = {};
    },
    [runtime]
  );
  const panel = useRef<HTMLDivElement>(null);
  const smoothPanel = useSmoothPanelHeight(panel);

  const show = (next: View) => {
    setInbox(false);
    if (onScreen.current.answer?.kind === 'partial') setLeftOver(onScreen.current.answer);
    turn({ open: true, view: next, answer: null });
  };
  const askForCode = (purpose: CodePurpose) =>
    show({ kind: 'enter', purpose, mode: purpose === 'app' ? 'type' : undefined });
  /** A mobile browser can't tell whether the requesting app is on this same phone. */
  const openRequest = (row: E2eeAutomaticPairingReview, mode?: DeviceCodeMode) => {
    const announced = { request: row.id, workspaceName: row.workspaceName };
    const phone = namesPhone(row.deviceName);
    show(
      phone && canShowCode && !row.workspaces?.length
        ? { kind: handheld && canMoveToApp ? 'choose' : 'show', ...announced }
        : { kind: 'enter', purpose: phone ? 'phone' : 'computer', mode, ...announced }
    );
  };
  const settle = (request: string | undefined) => {
    if (!request) return;
    settled.current.add(request);
    updateRequests((rows) => rows.filter((row) => row.id !== request));
  };
  /** Waiting requests of the kind the window is about, unless it is about a single one. */
  const concerned = (at: View) => {
    const single = 'request' in at && at.request;
    const phones =
      at.kind !== 'enter' || at.purpose === 'phone' || (at.purpose === 'app' && handheld);
    return requestsRef.current.filter((row) =>
      single ? row.id === single : namesPhone(row.deviceName) === phones
    );
  };
  /** What the person closed waits on Home and never opens itself again. */
  const close = () => {
    for (const { id } of concerned(onScreen.current.view)) closed.current.add(id);
    turn({ open: false });
  };

  /** The ledger has the device by now, so Home counts it from the moment the window closes. */
  const tellHome = (workspaces: readonly { workspaceId: string }[]) => {
    for (const { workspaceId } of workspaces) notifyE2eeLedgerChanged(accountKey, workspaceId);
  };
  /** Signs and sends the keys. `left` goes on with an approval that did not get everywhere. */
  const letIn = async (asked: Asked, ids: string[], left?: PartlyLetIn) => {
    if (!runtime) return;
    const owner = actionOwner.current;
    const sending: Answer = { kind: 'sending' };
    // Going on by itself never takes over a window that shows something else by now.
    if (!left || onScreen.current.answer === left) turn({ answer: sending });
    const following = () => onScreen.current.answer === sending;
    const { announced, purpose } = asked;
    if (announced) deferred.current.add(announced);
    if (unfinished.current === left) unfinished.current = null;
    let next: PartlyLetIn | Extract<Answer, { kind: 'over' }>;
    try {
      const pairingString = asked.code ?? (announced && codes.current.get(announced));
      const result =
        announced && !(left && pairingString && asked.requestId)
          ? await runtime.approveAutomaticPairing!(announced, ids)
          : await runtime.approveAccountPairing!({
              pairingString: pairingString!,
              requestId: asked.requestId!,
              workspaceIds: ids,
            });
      if (owner !== actionOwner.current) return;
      if (left) setLeftOver((value) => (value === left ? null : value));
      if (result?.workspaces.every((item) => item.outcome === 'admitted')) {
        settle(announced);
        const workspaces = asked.workspaces.filter((item) => ids.includes(item.workspaceId));
        tellHome(workspaces);
        if (purpose === 'app' && handheld && following() && onScreen.current.open)
          return turn({ answer: { kind: 'app', workspaces: listed(workspaces) } });
        reportLetIn(asked.deviceName, workspaces);
        if (following()) turn({ open: false });
        return;
      }
      next = result
        ? { kind: 'partial', asked, result }
        : { kind: 'over', purpose, reason: t('e2ee.accountPair.error.pairing-expired') };
    } catch (cause) {
      if (owner !== actionOwner.current) return;
      next = TERMINAL.includes(refusalOf(cause))
        ? { kind: 'over', purpose, reason: t(pairingFailureKey(cause)) }
        : {
            kind: 'partial',
            asked,
            // The host may have signed: only the same workspaces can be tried again.
            result: {
              workspaces: ids.map((workspaceId) => ({ workspaceId, outcome: 'not-admitted' })),
            },
            error: t(pairingFailureKey(cause)),
          };
    }
    if (next.kind === 'over') settle(announced);
    else if (
      announced &&
      // Without its announcement nothing goes on by itself, so this is how it ended.
      requestsRef.current.some((row) => row.id === announced) &&
      next.result.workspaces.some(
        (item) => item.workspaceId === asked.includedId && item.outcome !== 'admitted'
      )
    )
      unfinished.current = next;
    const here = following();
    if (here) turn({ answer: next });
    // It waits on Home: nothing else would bring it back.
    else if (next.kind === 'partial') setLeftOver(next);
    if (here && onScreen.current.open) return;
    reportUnfinished(
      asked.deviceName,
      here ? () => onScreen.current.answer === next && turn({ open: true }) : undefined
    );
  };
  const refuse = async (purpose: CodePurpose, request: string | undefined, asked?: Asked) => {
    if (!runtime) return;
    const owner = actionOwner.current;
    const refused: Answer = { kind: 'refused', purpose };
    turn({ answer: refused });
    if (request) deferred.current.add(request);
    try {
      if (request) await runtime.declineAutomaticPairing!(request);
      else if (asked?.code && asked.requestId)
        await runtime.declineAccountPairing?.({
          pairingString: asked.code,
          requestId: asked.requestId,
        });
      if (owner !== actionOwner.current) return;
      settle(request);
      if (!request) forget(purpose);
    } catch (cause) {
      if (owner !== actionOwner.current) return;
      const reason = refusalOf(cause);
      const over = TERMINAL.includes(reason);
      if (over) {
        settle(request);
        if (!request) forget(purpose);
      } else toast.error(t(pairingFailureKey(cause)));
      // An expired request let nobody in either. One that was already signed for did.
      if (onScreen.current.answer !== refused || (over && reason !== 'pairing-used')) return;
      turn({
        answer: over ? { kind: 'over', purpose, reason: t('e2ee.letIn.alreadyAllowed') } : null,
      });
    }
  };

  /** Checks what the person entered. A code decides itself which request it is for. */
  const check = async (code: string) => {
    if (view.kind !== 'enter' || !runtime || entered.checking) return;
    const from = subject;
    const { purpose, request } = view;
    const owner = actionOwner.current;
    const dead = { text: t(`e2ee.letIn.noRequest.${purpose}`, { email }) };
    edit(from, { checking: true, error: undefined });
    try {
      const match = await findRequest(runtime, requestsRef.current, request, code);
      if (owner !== actionOwner.current) return;
      if (!match) return edit(from, { error: dead });
      if ('row' in match) {
        const { row } = match;
        codes.current.set(row.id, code);
        updateRequests((rows) => rows.map((item) => (item.id === row.id ? row : item)));
      } else {
        const { preview } = match;
        edit(purpose, EMPTY_ENTRY);
        const asked: Asked = {
          requestId: preview.requestId,
          code,
          purpose,
          phone:
            purpose === 'phone' ||
            (purpose === 'app' && handheld) ||
            namesPhone(preview.deviceName),
          deviceName: preview.deviceName,
          requestedAt: preview.requestedAt,
          expiresAt: preview.expiresAt,
          place: preview.approximateLocation,
          workspaces: preview.workspaces,
          unavailable: preview.unavailable.length,
        };
        setFound((all) => ({ ...all, [purpose]: asked }));
      }
      const now = onScreen.current.view;
      const next = 'row' in match ? match.row.id : undefined;
      // The code turned out to be another request's.
      if (next !== request) edit(from, { text: '' });
      if (now.kind === 'enter' && entryOwner(now) === from && next !== request)
        turn({ view: { ...now, request: next } });
    } catch (cause) {
      if (owner !== actionOwner.current) return;
      const reason = refusalOf(cause);
      edit(from, {
        error:
          reason === 'pairing-expired' || reason === 'pairing-used'
            ? dead
            : { text: t(pairingFailureKey(cause)), ...(reason ? {} : { again: code }) },
      });
    } finally {
      if (owner === actionOwner.current) edit(from, { checking: false });
    }
  };

  const knowsPhone = useKnowsPhone(runtime, accountKey, open && view.kind === 'add-phone');
  const showsCode = view.kind === 'show' || (view.kind === 'add-phone' && knowsPhone === true);
  const phone = useAddPhone({
    runtime: runtime ?? NO_RUNTIME,
    open: open && !answer && showsCode && canShowCode,
    resume: view.kind === 'show' && view.kept,
    expected:
      view.kind !== 'show' || !view.request || requests.some((row) => row.id === view.request),
    onClose: close,
    // The announced phone had its turn. If another one used the code, it waits on Home.
    onAsked: () => view.kind === 'show' && view.request && deferred.current.add(view.request),
    onAllowed: (deviceName, workspaces, live) => {
      const { view: at, answer: other } = onScreen.current;
      if (live && !other && (at.kind === 'show' || at.kind === 'add-phone')) turn({ open: false });
      tellHome(workspaces);
      reportLetIn(deviceName, workspaces);
    },
    onUnfinished: (deviceName, live) =>
      reportUnfinished(deviceName, live ? () => show({ kind: 'show', kept: true }) : undefined),
  });
  /** A phone used this device's code and still has no final answer. */
  const phoneAsks = phone.phase.kind === 'confirm' || phone.phase.kind === 'partial';

  /** Brings the window in line with a new reading of the announced requests. */
  const reconcile = useStableCallback((rows: readonly E2eeAutomaticPairingReview[]) => {
    const has = (id: string | undefined) => rows.some((row) => row.id === id);
    // A device renews its announcement while it asks. What was closed stays closed, and what
    // is open goes on for the new one.
    for (const { id, replaces } of rows) {
      if (!replaces) continue;
      if (closed.current.has(replaces)) closed.current.add(id);
      const { view: from, answer: given } = onScreen.current;
      if (!given && 'request' in from && from.request === replaces)
        turn({ view: { ...from, request: id } });
    }
    const left = unfinished.current;
    // The host is done with it: read how that ended.
    if (left && !has(left.asked.announced))
      void letIn(
        left.asked,
        left.result.workspaces.map((item) => item.workspaceId),
        left
      );
    const at = onScreen.current;
    if (at.answer?.kind === 'partial' && !at.open && at.answer.asked.expiresAt <= Date.now())
      turn({ answer: null });
    if (
      at.open &&
      !at.answer &&
      (at.view.kind === 'enter' || at.view.kind === 'choose') &&
      at.view.request
    )
      if (!has(at.view.request)) turn({ open: false });
    const waiting = rows.filter(
      (row) =>
        row.phase === 'waiting' &&
        !deferred.current.has(row.id) &&
        !closed.current.has(row.id) &&
        // One phone after the other: this device shows one code at a time.
        !(phoneAsks && namesPhone(row.deviceName))
    );
    if (onScreen.current.open) {
      // “Add a phone” goes on by itself once its phone is signed in.
      const unused = phone.phase.kind === 'creating' || phone.phase.kind === 'showing';
      const asks = waiting.find((row) => namesPhone(row.deviceName));
      if (
        asks &&
        !at.answer &&
        (at.view.kind === 'install' ||
          (unused && at.view.kind !== 'enter' && !('request' in at.view && at.view.request)))
      )
        openRequest(asks);
      return;
    }
    // A visible window presents even without keyboard focus (another app or a
    // second screen); a hidden one leaves the request to the system notification.
    // It opens over Settings, but never over another pairing surface.
    if (
      waiting[0] &&
      !inbox &&
      document.visibilityState === 'visible' &&
      !hasVisibleSurface('[data-e2ee-pairing-surface], [role="alertdialog"]')
    )
      openRequest(waiting[0]);
  });

  const prevRuntime = useRef(runtime);
  useEffect(() => {
    let alive = true,
      running = false,
      queued = false;
    if (prevRuntime.current !== runtime) {
      prevRuntime.current = runtime;
      updateRequests(() => []);
      setEntries({});
      setFound({});
      setLeftOver(null);
      turn({ open: false, answer: null });
      deferred.current.clear();
      closed.current.clear();
      settled.current.clear();
      codes.current.clear();
      unfinished.current = null;
    }
    if (!runtime?.pendingAutomaticPairing) return;
    const tick = async () => {
      if (!alive) return;
      if (running) {
        queued = true;
        return;
      }
      running = true;
      updateRequests((previous) => previous.filter((row) => row.expiresAt > Date.now()));
      setFound(unexpired);
      setLeftOver((value) => (value && value.asked.expiresAt > Date.now() ? value : null));
      try {
        do {
          queued = false;
          const rawRows = await runtime.pendingAutomaticPairing!();
          if (!alive) return;
          const rows = rawRows.filter((row) => !settled.current.has(row.id));
          updateRequests(() => rows);
          reconcile(rows);
        } while (queued && alive);
      } catch {
        /* An inbox outage never gates an existing workspace or clears known requests. */
      } finally {
        running = false;
      }
    };
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = runtime.subscribeAutomaticPairing?.(() => void tick());
    } catch {
      /* Live discovery is optional; scoped polling still verifies the same originals. */
    }
    void tick();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void tick();
    }, POLL_MS);
    // Restoring a minimized window presents a waiting request at once.
    const wake = () => {
      if (document.visibilityState === 'visible') void tick();
    };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    return () => {
      alive = false;
      unsubscribe?.();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
    };
  }, [reconcile, runtime, turn, updateRequests]);

  const row = 'request' in view ? requests.find((item) => item.id === view.request) : undefined;
  const asked =
    view.kind !== 'enter'
      ? null
      : row
        ? announcedAsked(row, view.purpose)
        : !view.request
          ? (found[view.purpose] ?? null)
          : null;
  const partial = answer?.kind === 'partial' ? answer : null;
  /** Waits on Home: the one pushed aside first, then the one that was closed. */
  const partlyIn = leftOver ?? (open ? null : partial);
  const checkedOf = (deviceName: string, workspaces: readonly { name: string }[]) => ({
    name: requestedName(deviceName),
    workspaces: listed(workspaces),
  });
  /** While a phone's question is on screen, the announcement its code was shown for counts as
   * that phone's: it withdraws it now. One that is still listed afterwards is another phone's. */
  const announcedAs = open && phoneAsks && view.kind === 'show' ? view.request : undefined;
  const devices = useStableValue<Waiting[]>(
    [
      ...(phone.kept
        ? [
            {
              id: SHOWN_CODE,
              phone: true,
              checked: checkedOf(phone.kept.deviceName, phone.kept.workspaces),
              workspaceName: home,
              asking: false,
              refusable: phone.kept.refusable,
            },
          ]
        : []),
      ...(partlyIn
        ? [
            {
              id: PARTLY_IN,
              phone: partlyIn.asked.phone,
              checked: checkedOf(
                partlyIn.asked.deviceName,
                unadmittedWorkspaces(partlyIn.asked.workspaces, partlyIn.result)
              ),
              workspaceName: home,
              asking: false,
              refusable: false,
            },
          ]
        : []),
      ...Object.values(found).flatMap((item) =>
        item && !(answer && view.kind === 'enter' && item.purpose === view.purpose)
          ? [
              {
                id: enteredCode(item),
                phone: item.phone,
                checked: checkedOf(item.deviceName, item.workspaces),
                workspaceName: home,
                asking: open && asked === item,
                refusable: true,
              },
            ]
          : []
      ),
      ...requests
        .filter(
          (item) =>
            item.phase === 'waiting' &&
            item.id !== partial?.asked.announced &&
            item.id !== leftOver?.asked.announced &&
            item.id !== announcedAs
        )
        .map((item) => ({
          id: item.id,
          phone: namesPhone(item.deviceName),
          checked: item.workspaces?.length
            ? checkedOf(item.deviceName, item.workspaces)
            : undefined,
          workspaceName: item.workspaceName,
          asking: open && 'request' in view && view.request === item.id,
          refusable: Boolean(runtime?.declineAutomaticPairing),
        })),
    ],
    (before, after) => JSON.stringify(before) === JSON.stringify(after)
  );
  // The list ends with its last device, and the next one does not bring it back.
  if (inbox && devices.length === 0) setInbox(false);

  const foundBy = (id: string) =>
    Object.values(found).find((item) => item && enteredCode(item) === id);

  const review = useStableCallback((id: string, mode?: DeviceCodeMode) => {
    const waiting = requestsRef.current.find((item) => item.id === id);
    if (waiting) openRequest(waiting, mode);
    else if (id === SHOWN_CODE) show({ kind: 'show', kept: true });
    else if (id === PARTLY_IN) {
      setInbox(false);
      setLeftOver(leftOver && partial);
      turn({ open: true, answer: partlyIn });
    } else {
      const item = foundBy(id);
      if (item) askForCode(item.purpose);
    }
  });
  const refuseWaiting = useStableCallback((id: string) => {
    review(id);
    const waiting = requestsRef.current.find((item) => item.id === id);
    if (waiting) void refuse(namesPhone(waiting.deviceName) ? 'phone' : 'computer', id);
    else if (id === SHOWN_CODE) void phone.refuse();
    else {
      const item = foundBy(id);
      if (item) void refuse(item.purpose, undefined, item);
    }
  });
  const addPhone = useStableCallback(() => {
    const asks = requestsRef.current.find(
      (item) => item.phase === 'waiting' && namesPhone(item.deviceName)
    );
    if (phoneAsks) show({ kind: 'show', kept: true });
    else if (asks) openRequest(asks);
    else show({ kind: 'add-phone' });
  });
  const addComputer = useStableCallback(() => {
    const asks = requestsRef.current.find(
      (item) => item.phase === 'waiting' && !namesPhone(item.deviceName)
    );
    if (asks) openRequest(asks);
    else askForCode('computer');
  });
  const moveToApp = useStableCallback(() =>
    show({ kind: 'enter', purpose: 'app', mode: 'type', getApp: true })
  );
  const waitingDevices = useMemo(
    () =>
      devices.map(({ id, checked, refusable, asking, ...device }) => ({
        id,
        asking,
        device: {
          ...device,
          checked,
          review: () => review(id),
          ...(canScan && !checked && !device.phone
            ? { scan: () => review(id, 'scan'), type: () => review(id, 'type') }
            : {}),
          ...(refusable ? { refuse: () => refuseWaiting(id) } : {}),
        } satisfies E2eeWaitingDevice,
      })),
    [canScan, devices, refuseWaiting, review]
  );
  const requestsUi = useMemo((): E2eeDeviceRequestsUi => {
    const next = waitingDevices.find((item) => !item.asking);
    return {
      count: waitingDevices.length,
      review: () => (waitingDevices.length === 1 ? review(waitingDevices[0]!.id) : setInbox(true)),
      ...(next ? { waiting: next.device } : {}),
      ...(letsIn && canShowCode ? { addPhone } : {}),
      ...(letsIn ? { addComputer } : {}),
      ...(canMoveToApp ? { moveToApp } : {}),
    };
  }, [addComputer, addPhone, canMoveToApp, canShowCode, letsIn, moveToApp, review, waitingDevices]);
  useLayoutEffect(() => {
    onRequestsUiChange(requestsUi);
  }, [onRequestsUiChange, requestsUi]);

  /** After a refusal or a request that ended: the matching question, for a new code. */
  const again = (purpose: CodePurpose) =>
    purpose === 'phone' && canShowCode ? show({ kind: 'show' }) : askForCode(purpose);
  const notNow = (
    <Button variant="ghost" size="small" onClick={close}>
      {t('e2ee.recoverySetup.notNow')}
    </Button>
  );
  const content = () => {
    if (answer?.kind === 'sending') return <E2eeSendingKeys />;
    if (answer?.kind === 'app')
      return <E2eeBackToApp workspaces={answer.workspaces} onClose={close} />;
    if (answer?.kind === 'refused')
      return (
        <E2eeDeviceNotLetIn email={email} onAgain={() => again(answer.purpose)} onClose={close} />
      );
    if (answer?.kind === 'over')
      return (
        <E2eeRequestOver
          reason={answer.reason}
          onAgain={() => again(answer.purpose)}
          onClose={close}
        />
      );
    if (partial)
      return (
        <E2eeDevicePartlyLetIn
          deviceName={partial.asked.deviceName}
          workspaces={partial.asked.workspaces}
          result={partial.result}
          error={partial.error}
          onAgain={() =>
            void letIn(
              partial.asked,
              partial.result.workspaces.map((item) => item.workspaceId),
              partial
            )
          }
          onClose={close}
        />
      );
    if (asked)
      return (
        <E2eeAllowDevice
          phone={asked.phone}
          deviceName={asked.deviceName}
          requestedAt={asked.requestedAt}
          expiresAt={asked.expiresAt}
          place={asked.place}
          workspaces={asked.workspaces}
          includedId={asked.includedId}
          excluded={entered.excluded}
          onToggle={(workspaceId, ticked) =>
            edit(subject, {
              excluded: toggleExcludedWorkspace(entered.excluded, workspaceId, ticked),
            })
          }
          unavailable={asked.unavailable}
          onAllow={(chosen) => {
            rememberE2eeDeviceApproval(chosen, asked.deviceName);
            void letIn(
              asked,
              chosen.map((item) => item.workspaceId)
            );
            if (found[asked.purpose] === asked) forget(asked.purpose);
          }}
          onRefuse={() => void refuse(asked.purpose, asked.announced, asked)}
          testId="e2ee-approval"
          allowTestId="e2ee-approval-authorize"
        />
      );
    if (view.kind === 'enter') {
      const { purpose, request, workspaceName } = view;
      return (
        <E2eeAskForCode
          key={subject}
          purpose={purpose}
          asked={Boolean(request)}
          getApp={view.getApp}
          handheld={handheld}
          canShowCode={canShowCode}
          workspaceName={workspaceName ?? home}
          email={email}
          mode={view.mode ?? firstMode}
          onMode={(mode) => turn({ view: { ...view, mode } })}
          canScan={canScan && (handheld || purpose === 'computer')}
          code={entered.text}
          onEdit={(value) => {
            edit(subject, { text: value, error: undefined });
            // A camera found by now no longer takes the field away.
            if (!view.mode) turn({ view: { ...view, mode: 'type' } });
          }}
          onCode={(code) => void check(code)}
          onAgain={entered.error?.again ? () => void check(entered.error?.again ?? '') : undefined}
          busy={entered.checking ?? false}
          error={entered.error?.text}
          links={
            <>
              {request ? (
                <E2eeNamedButton
                  variant="ghost"
                  size="medium"
                  data-testid="e2ee-approval-not-mine"
                  onClick={() => void refuse(purpose, request)}
                >
                  {t('e2ee.letIn.decline')}
                </E2eeNamedButton>
              ) : (
                notNow
              )}
              {(purpose === 'phone' || (purpose === 'app' && handheld && !view.getApp)) &&
                canShowCode && (
                  <E2eeNamedButton
                    variant="secondary"
                    size="medium"
                    data-testid="e2ee-approval-show-code"
                    onClick={() => show({ kind: 'show', request, workspaceName })}
                  >
                    {t(
                      purpose === 'app' ? 'e2ee.letIn.anotherPhone' : 'e2ee.letIn.showCodeInstead'
                    )}
                  </E2eeNamedButton>
                )}
            </>
          }
        />
      );
    }
    const { request, workspaceName }: Announced = 'request' in view ? view : {};
    // A phone that stopped asking can still show a code of its own.
    const announcement = row ? { request, workspaceName } : {};
    const onPasteFromApp =
      handheld && canMoveToApp
        ? () => show({ kind: 'enter', purpose: 'app', mode: 'type', ...announcement })
        : undefined;
    if (view.kind === 'choose') {
      if (!row)
        return (
          <E2eeRequestOver
            reason={t('e2ee.accountPair.error.pairing-expired')}
            onAgain={() => again('phone')}
            onClose={close}
          />
        );
      return (
        <E2eeStep
          dialog
          title={t('e2ee.letIn.showTo', { workspace: row.workspaceName })}
          text={t('e2ee.letIn.checkPhone')}
          links={
            <E2eeNamedButton
              variant="ghost"
              size="large"
              data-testid="e2ee-approval-not-mine"
              onClick={() => void refuse('phone', row.id)}
            >
              {t('e2ee.letIn.decline')}
            </E2eeNamedButton>
          }
        >
          <div {...stylex.props(styles.request)}>
            <bdi {...stylex.props(styles.name)}>{requestedName(row.deviceName)}</bdi>
            <span>{t('e2ee.letIn.nameSource')}</span>
            {t('e2ee.letIn.expires', {
              time: formatE2eeApprovalTime(row.expiresAt, i18n?.language),
            })}
          </div>
          <div>
            {onPasteFromApp && (
              <E2eeRouteButton
                icon={ClipboardPaste}
                testId="e2ee-paste-from-app"
                onClick={onPasteFromApp}
              >
                {t('e2ee.moveToApp.phone.enter')}
              </E2eeRouteButton>
            )}
            <E2eeRouteButton
              icon={QrCode}
              testId="e2ee-approval-show-code"
              onClick={() => show({ kind: 'show', ...announcement })}
            >
              {t('e2ee.letIn.anotherPhone')}
            </E2eeRouteButton>
          </div>
        </E2eeStep>
      );
    }
    if (showsCode) {
      return (
        <E2eeAddPhoneSteps
          phone={phone}
          asked={Boolean(request)}
          workspaceName={workspaceName ?? home}
          email={email}
          onPasteFromApp={onPasteFromApp}
          onNoLody={() => show({ kind: 'install' })}
          onTheirCode={() =>
            show({ kind: 'enter', purpose: 'phone', mode: 'type', ...announcement })
          }
          onNotMine={() => void refuse('phone', request)}
          onClose={close}
        />
      );
    }
    // Until the notes say whether a phone is known.
    if (view.kind === 'add-phone' && knowsPhone === undefined)
      return (
        <E2eeStep dialog title={t('e2ee.addPhone.action')}>
          <div {...stylex.props(styles.reading)}>
            <Spinner />
          </div>
        </E2eeStep>
      );
    return (
      <E2eeInstallLodyStep
        email={email}
        onPasteFromApp={onPasteFromApp}
        onHasLody={() => show({ kind: 'show' })}
      />
    );
  };
  return (
    <>
      <Drawer.Root open={inbox} onOpenChange={setInbox}>
        <Drawer.Content side="end" xstyle={styles.drawer}>
          <PrivatePairingSurface>
            <Drawer.Title>{t('e2ee.auto.inbox')}</Drawer.Title>
            <div {...stylex.props(styles.list)}>
              {waitingDevices.map(({ id, device }) => (
                <E2eeDeviceRequestCard key={id} device={device} />
              ))}
            </div>
          </PrivatePairingSurface>
        </Drawer.Content>
      </Drawer.Root>
      <Dialog.Root open={open} onOpenChange={(next) => !next && close()}>
        <Dialog.Content
          ref={smoothPanel}
          initialFocus={panel}
          tabIndex={-1}
          // One width for every step, so only the height moves between them.
          width={384}
          xstyle={styles.window}
          closeLabel={t('common.close')}
          data-e2ee-pairing-surface=""
          data-testid={!answer && showsCode ? 'e2ee-add-phone-dialog' : 'e2ee-device-dialog'}
          data-phase={!answer && showsCode ? phone.phase.kind : (answer?.kind ?? view.kind)}
        >
          <PrivatePairingSurface>{content()}</PrivatePairingSurface>
        </Dialog.Content>
      </Dialog.Root>
      <PhoneToastViewport />
    </>
  );
}

const styles = stylex.create({
  request: {
    display: 'grid',
    gap: space[1],
    padding: space[3],
    borderRadius: radius.medium,
    backgroundColor: colors.secondaryBackground,
    color: colors.secondaryLabel,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    overflowWrap: 'anywhere',
  },
  name: { color: colors.label, fontSize: text.bodySize, fontWeight: 500 },
  drawer: { width: '100%', maxWidth: { default: null, '@media (min-width: 640px)': '24rem' } },
  list: { marginTop: space[4], display: 'flex', flexDirection: 'column', gap: space[3] },
  // The code and every way on from it are taller than a small phone.
  window: { overflowY: 'auto', overscrollBehavior: 'contain' },
  reading: { display: 'grid', placeItems: 'center', minHeight: '10rem' },
});
