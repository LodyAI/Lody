import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import * as S from '@lody/shared';
import { activeWorkspaceRuntimeAtom, userAtom } from '@/atoms';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import { machineOnlineStatusAtomFamily } from '@/atoms/presence';
import { toast } from '@/lib/toast';
import { useWindowClipboard } from '@/lib/popup-window-context';
import { isElectronRenderer } from '@/lib/electron';
import { getPublicBrowserBridge } from '@/lib/electron-ipc-client';
import { openExternalUrl } from '@/lib/native-browser';
import { usePopupWindow } from '@/lib/popup-window-portal';
import { exitPreviewFocus, usePreviewFocusCaptured } from '@/lib/commands/preview-focus-capture';
import { useSessionDoc } from '@/hooks/use-session-doc';
import { useStableCallback } from '@/hooks/use-stable-callback';
import { verifyRemotePreviewStatus } from '@/lib/preview-health-probe';
import { protectedPreviewControlDeniedMessage } from '@/lib/workspace-feature';
import * as Url from '@/lib/session-browser-url';
import { ManagedPreviewSurface } from './managed-preview-surface';
import { PublicBrowserSurface } from './public-browser-surface';
import * as Resume from './session-browser-resume-state';
import * as Cache from './managed-preview-frame-cache';
import { SessionBrowserPanelView, type ManagedNavigationPhase } from './session-browser-panel-view';

export const toBrowserInstanceKey = (sessionId: S.SessionId, instanceId?: string): string =>
  !instanceId || instanceId === 'browser' ? sessionId : `${sessionId}:${instanceId}`;

export const toPublicBrowserId = (sessionId: S.SessionId, instanceId?: string): string =>
  !instanceId || instanceId === 'browser'
    ? `session-browser-${sessionId}`
    : `session-browser-${sessionId}-${instanceId}`;

export type SessionBrowserUrlNavigationRequest = {
  readonly id: number;
  readonly url: string;
  /**
   * Chat links are agent/page-authored rather than typed into the address bar,
   * so `fromPage` defaults to true (private LAN refused; remote loopback
   * requires explicit Enter approval before opening a tunnel).
   */
  readonly fromPage?: boolean;
};

type PanelProps = Pick<
  React.ComponentProps<typeof ManagedPreviewSurface>,
  'visualAnnotationReferenceKeys' | 'onAddVisualAnnotationToChat' | 'onToggleVisualAnnotationInChat'
> & {
  session: S.SessionMeta;
  instanceId?: string;
  active?: boolean;
  className?: string;
  leadingSlot?: React.ReactNode;
  candidateNavigationRequestId?: number;
  onCandidateNavigationRequestHandled?: (id: number) => void;
  urlNavigationRequest?: SessionBrowserUrlNavigationRequest | null;
  onUrlNavigationRequestHandled?: (id: number) => void;
  onTabLabelChange?: (label: string | null) => void;
};
type ManagedAddr = S.BrowserAddress & { engine: 'managed-preview'; target: S.PreviewTarget };
type PubReq = { id: number; url: string };
type OpenOpts = { approved?: boolean; idx?: number; restore?: boolean; fromPage?: boolean };
type State = {
  address: string;
  history: Resume.SessionBrowserNavigationHistory;
  checking: boolean;
  cur?: S.BrowserAddress;
  viewerUrl?: string;
  localEp?: S.SessionPreviewEndpoint;
  plane?: 'local' | 'cloud';
  conn?: S.PreviewConnection;
  expiresAt?: number;
  statusErr?: string;
  busy?: boolean;
  sharing?: boolean;
  navPhase?: ManagedNavigationPhase;
  error?: string;
  annotOn?: boolean;
  annotAvail?: boolean;
  mgdLoad?: boolean;
  mgdSt?: S.ManagedBrowserStateMessage['payload'];
  mgdCmd?: { id: number; action: S.ManagedBrowserCommand };
  pubSt?: S.ElectronPublicBrowserState;
  pubReq?: PubReq;
};

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sameOrg = Url.samePreviewTargetOrigin;
const hasUrl = Url.hasUsableManagedPreviewUrl;
const activeRem = (c?: S.PreviewConnection, exp?: number, t?: S.PreviewTarget) =>
  t && hasUrl(c) && (!exp || exp > Date.now()) && sameOrg(c.target, t) ? c.publicUrl : undefined;
const resolveViewer = (id: string, base: string, t: S.PreviewTarget, url?: string) => {
  const c = Cache.getCachedManagedPreviewFrameUrl(id);
  if (c && Url.sameManagedCapabilityEndpoint(c, base)) return c;
  try {
    if (url) return Url.buildManagedViewerUrlForLogicalUrl(base, url);
  } catch {
    /* fallback */
  }
  return Url.buildManagedViewerUrl(base, t);
};
const pushHist = (h: Resume.SessionBrowserNavigationHistory, url: string, idx?: number) => {
  if (idx !== undefined) return { ...h, index: idx };
  const i = h.index;
  if (h.entries[i] === url) return h;
  if (h.entries[i - 1] === url) return { ...h, index: i - 1 };
  if (i >= 0 && h.entries[i + 1] === url) return { ...h, index: i + 1 };
  const entries = [...h.entries.slice(0, i + 1), url].slice(-50);
  return { entries, index: entries.length - 1 };
};
const hydrateInitial = (id: string, suggested: string) => {
  const {
    currentAddress: sv,
    history = { entries: [], index: -1 },
    machinePlane,
    localEndpoint: le,
    remotePreview: c,
  } = Resume.readSessionBrowserResumeState(id) ?? {};
  const el = isElectronRenderer();
  const plane = el ? machinePlane : ('cloud' as const);
  const ok = Resume.isCachedRemotePreviewValid(c, Date.now());
  const exp = Boolean(c && !ok);
  const conn: S.PreviewConnection | undefined = ok
    ? c.connection
    : exp
      ? { ...c!.connection, status: 'closed', closedReason: 'idle_timeout', publicUrl: undefined }
      : undefined;
  const mgd = sv?.engine === 'managed-preview' && sv.target ? (sv as ManagedAddr) : undefined;
  const ep =
    el && plane === 'local' && mgd && le && sameOrg(le.target, mgd.target) ? le : undefined;
  const rem =
    !ep && plane !== 'local' && mgd && ok && sameOrg(c!.connection.target, mgd.target)
      ? c!.connection.publicUrl
      : undefined;
  const base = ep?.viewerUrl ?? rem;
  const keep =
    sv?.engine === 'public-web' || Boolean(base) || Boolean(mgd && plane !== 'local' && exp);
  const state: State = {
    address: sv?.engine === 'public-web' || mgd ? sv!.logicalUrl : suggested,
    history,
    plane,
    conn,
    expiresAt: ok ? c.expiresAt : undefined,
    checking: true,
    cur: keep ? sv : undefined,
    localEp: ep,
    viewerUrl: base ? resolveViewer(id, base, mgd!.target, mgd!.logicalUrl) : undefined,
  };
  return { state, resumeAddr: mgd && !keep ? mgd : undefined, verifyLocal: Boolean(ep) };
};

export function SessionBrowserPanel(props: PanelProps) {
  return (
    <SessionBrowserPanelController
      key={toBrowserInstanceKey(props.session.id, props.instanceId)}
      {...props}
    />
  );
}

function SessionBrowserPanelController(props: PanelProps) {
  const { writeTextToClipboard } = useWindowClipboard();
  const {
    session,
    instanceId,
    active = true,
    candidateNavigationRequestId: candReqId = 0,
    urlNavigationRequest: urlNavReq = null,
    onTabLabelChange,
  } = props;
  const onCand = props.onCandidateNavigationRequestHandled;
  const onUrlNav = props.onUrlNavigationRequestHandled;
  const { id: sid, machineId: mid } = session;
  const browserKey = toBrowserInstanceKey(sid, instanceId);
  const publicBrowserId = toPublicBrowserId(sid, instanceId);
  const popupWindow = usePopupWindow();
  const ownerDocument =
    popupWindow?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
  const { t } = useTranslation();
  const rt = useAtomValue(activeWorkspaceRuntimeAtom);
  const roleSrc = rt?.contentMode === 'e2ee' ? rt.protectedCodeCollabRole : undefined;
  const subRole = React.useCallback(
    (f: () => void) => roleSrc?.subscribe(f) ?? (() => {}),
    [roleSrc]
  );
  const getRole = () => roleSrc?.get() ?? null;
  const role = React.useSyncExternalStore(subRole, getRole, getRole);
  const uid = useAtomValue(userAtom)?.id;
  const machine = useAtomValue(getMachineMetaByIdAtomFamily(mid));
  const online = useAtomValue(machineOnlineStatusAtomFamily(mid));
  const { doc: sDoc, ready, synced } = useSessionDoc(sid);
  const pDoc = sDoc.preview as S.SessionPreviewDocState | undefined;
  const candTgt = pDoc?.candidate?.status === 'available' ? pDoc.candidate.target : undefined;
  const suggested = candTgt ? S.formatPreviewTargetUrl(candTgt) : '';
  const metaCand = session.previewCandidate?.status === 'available';
  const initRef = useRef<ReturnType<typeof hydrateInitial> | null>(null);
  const init = (initRef.current ??= hydrateInitial(browserKey, suggested));
  const [s, setS] = useState(init.state);
  const patch = (p: Partial<State>) => setS((c) => ({ ...c, ...p }));
  const setErr = (error?: string | null) => patch({ error: error ?? undefined });
  const ctrl = useRef({
    epoch: 0,
    inFlight: false,
    navSeq: 0,
    pubSeq: 0,
    restoreKey: '',
    handledReq: 0,
    handledUrlReq: 0,
    localEp: init.state.localEp,
    resumeAddr: init.resumeAddr,
    verifyLocal: init.verifyLocal,
  }).current;
  const isLocal = isElectronRenderer() && s.plane === 'local';
  const docConn = pDoc?.connection;
  const docTgt = docConn?.target;
  const isPub = s.cur?.engine === 'public-web';
  const isMgd = s.cur?.engine === 'managed-preview';
  const fgId = !isLocal && isMgd && s.viewerUrl ? s.conn?.endpointId : undefined;
  const liveRef = useRef({ s, docConn, online, fgId, onCand, onUrlNav });
  liveRef.current = { s, docConn, online, fgId, onCand, onUrlNav };
  const E = {
    timeout: t('sessions.browser.errors.timeout', 'Remote preview request timed out.'),
    noRt: t('sessions.browser.errors.runtimeUnavailable', 'The session runtime is unavailable.'),
    local: t('sessions.browser.errors.localPreviewFailed', 'Local preview could not be opened.'),
    badLocal: t(
      'sessions.browser.errors.invalidLocalEndpoint',
      'The local preview endpoint did not provide the required annotation capability.'
    ),
    tunnel: t('sessions.browser.errors.tunnelFailed', 'Remote preview could not be created.'),
    badUrl: t(
      'sessions.browser.errors.invalidTunnelResponse',
      'Remote preview returned no trusted viewer URL.'
    ),
    privBlk: t(
      'sessions.browser.errors.pagePrivateNetworkBlocked',
      'The page asked to open a private network address. Only you can enter one, from the address bar.'
    ),
    approve: t(
      'sessions.browser.errors.pageTargetNeedsApproval',
      'The page requested another local service. Press Enter to authorize that address.'
    ),
    nav: t('sessions.browser.errors.navigationFailed', 'Page could not be opened'),
    stop: t('sessions.browser.errors.stopProcessFailed', 'Preview server could not be stopped.'),
    revoke: t('sessions.browser.errors.revokeFailed', 'Sharing could not be stopped.'),
    badAddr: t('sessions.browser.errors.invalidAddress', 'Enter a valid HTTP(S) URL.'),
    localOnly: t(
      'sessions.browser.errors.localOnly',
      'Local preview endpoints are only available on this machine.'
    ),
    noTarget: t(
      'sessions.browser.errors.managedTargetMissing',
      'Managed preview address did not include a target.'
    ),
  };
  const withCtrl = async <T,>(fn: () => Promise<T>): Promise<T> => {
    ((ctrl.epoch += 1), (ctrl.inFlight = true));
    try {
      return await fn();
    } finally {
      ((ctrl.inFlight = false), (ctrl.epoch += 1));
    }
  };
  const runBusy = async (fn: () => Promise<void>, onErr = setErr, sharing?: boolean) => {
    patch(sharing ? { busy: true, sharing: true } : { busy: true });
    try {
      await fn();
    } catch (e) {
      onErr(errMsg(e));
    } finally {
      patch(sharing ? { busy: false, sharing: false } : { busy: false });
    }
  };
  const clearViewer = () => (
    Cache.clearManagedPreviewFrame(browserKey),
    patch({ viewerUrl: undefined, annotOn: false, annotAvail: false })
  );
  const clearLocalState = () => (
    (ctrl.localEp = undefined),
    patch({ localEp: undefined }),
    Resume.rememberSessionBrowserResumeState(browserKey, { localEndpoint: undefined })
  );
  const relEp = (id: string) => rt?.requestSessionPreviewEndpointRelease(mid, sid, id);
  const syncViewer = (base: string, cur: ManagedAddr) => {
    const vu = liveRef.current.s.viewerUrl;
    if (!vu || !Url.sameManagedCapabilityEndpoint(vu, base))
      patch({ viewerUrl: resolveViewer(browserKey, base, cur.target, cur.logicalUrl) });
  };
  const releaseLocal = async () => {
    const ep = ctrl.localEp;
    clearLocalState();
    if (!ep) return;
    const res = await relEp(ep.endpointId);
    if (!res?.success)
      console.error('Failed to release managed preview endpoint', ep.endpointId, res);
  };
  const acquireLocal = useStableCallback(
    async (target: S.PreviewTarget, seq: number, silent = false) => {
      if (!rt || !uid) return null;
      const prev = ctrl.localEp;
      const res = await rt.requestSessionPreviewEndpointAcquire(mid, sid, uid, target);
      const ep = res?.success ? res.endpoint : undefined;
      if (seq !== ctrl.navSeq)
        return (ep && ep.endpointId !== prev?.endpointId && void relEp(ep.endpointId), null);
      if (
        ep?.kind !== 'local-proxy' ||
        !sameOrg(ep.target, target) ||
        ep.capabilities.visualAnnotation !== true
      ) {
        if (ep && !silent) void relEp(ep.endpointId);
        if (!silent) {
          setErr(
            ep
              ? E.badLocal
              : !res
                ? E.timeout
                : res.error === 'session_mismatch'
                  ? E.localOnly
                  : res.error === 'internal_error'
                    ? E.local
                    : (res.message ?? E.local)
          );
        }
        return null;
      }
      ((ctrl.localEp = ep), patch({ localEp: ep }));
      if (prev && prev.endpointId !== ep.endpointId) void relEp(prev.endpointId);
      return ep;
    }
  );
  const readyToRefresh = ready || hasUrl(s.conn);
  useEffect(() => {
    if (!active || !rt || !uid || !readyToRefresh) return;
    let dead = false;
    let reqSeq = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let activeAbort: AbortController | undefined;
    const stop = () => (clearTimeout(timer), activeAbort?.abort());
    const refresh = async (renew: boolean) => {
      if (dead || ownerDocument?.hidden) return;
      if (ctrl.inFlight) return void (timer = setTimeout(() => void refresh(true), 60_000));
      const seq = ++reqSeq;
      const epoch = ctrl.epoch;
      const ac = (activeAbort = new AbortController());
      if (!renew) patch({ checking: true });
      try {
        const { s: st, docConn: dcDoc, online: on, fgId: fg } = liveRef.current;
        const dc = [st.conn, dcDoc].find(hasUrl);
        const renewEndpointId = renew ? fg : undefined;
        const res = await verifyRemotePreviewStatus({
          directCandidate: dc,
          renewDirect: renew && Boolean(fg && fg === dc?.endpointId),
          signal: ac.signal,
          machineOffline: on === 'offline',
          requestStatus: () => rt.requestSessionPreviewStatus(mid, sid, uid, { renewEndpointId }),
          timeoutMessage: E.timeout,
        });
        if (dead || seq !== reqSeq || epoch !== ctrl.epoch) return;
        if (res.kind === 'error') return patch({ statusErr: errMsg(res.error) });
        if (res.kind !== 'ok') return;
        const conn = res.connection;
        const pubUrl = hasUrl(conn) ? conn.publicUrl : undefined;
        const expiresAt =
          conn && pubUrl ? Resume.resolveRemotePreviewExpiresAt(conn, res.expiresAt) : undefined;
        (patch({ conn, expiresAt, statusErr: undefined }),
          Resume.rememberSessionRemotePreview(browserKey, conn, expiresAt ?? res.expiresAt));
        const cur = liveRef.current.s.cur;
        if (ctrl.localEp || cur?.engine !== 'managed-preview') return;
        if (cur.target && conn && pubUrl && sameOrg(conn.target, cur.target))
          syncViewer(pubUrl, cur as ManagedAddr);
        else patch({ viewerUrl: undefined });
      } finally {
        if (activeAbort === ac) activeAbort = undefined;
        if (!dead && seq === reqSeq)
          (patch({ checking: false }),
            !ownerDocument?.hidden && (timer = setTimeout(() => void refresh(true), 60_000)));
      }
    };
    const onVis = () => (stop(), (reqSeq += 1), !ownerDocument?.hidden && void refresh(false));
    ownerDocument?.addEventListener('visibilitychange', onVis);
    void refresh(false);
    return () => (
      (dead = true),
      stop(),
      ownerDocument?.removeEventListener('visibilitychange', onVis)
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    active,
    browserKey,
    docConn?.updatedAt,
    E.timeout,
    online,
    ownerDocument,
    readyToRefresh,
    rt,
    sid,
    mid,
    uid,
  ]);
  useEffect(() => {
    if (s.cur && !s.viewerUrl) Cache.clearManagedPreviewFrame(browserKey);
    if (s.cur)
      Resume.rememberSessionBrowserResumeState(browserKey, {
        currentAddress: s.cur,
        history: s.history,
        ...(s.plane ? { machinePlane: s.plane } : {}),
        ...(s.localEp ? { localEndpoint: s.localEp } : {}),
      });
    else if (suggested && !s.address) patch({ address: suggested });
  }, [browserKey, s, suggested]);
  useEffect(() => {
    if (!onTabLabelChange) return;
    const rawTitle = (isPub ? s.pubSt?.title : isMgd ? s.mgdSt?.title : undefined)?.trim();
    if (rawTitle) {
      onTabLabelChange(rawTitle);
      return;
    }
    if (s.cur?.logicalUrl) {
      try {
        const parsed = new URL(s.cur.logicalUrl);
        onTabLabelChange(parsed.host || s.cur.logicalUrl);
        return;
      } catch {
        onTabLabelChange(s.cur.logicalUrl);
        return;
      }
    }
    onTabLabelChange(null);
  }, [isMgd, isPub, onTabLabelChange, s.cur?.logicalUrl, s.mgdSt?.title, s.pubSt?.title]);
  useEffect(() => {
    if (!isElectronRenderer()) return patch({ plane: 'cloud' });
    if (!rt) return patch({ plane: undefined });
    let dead = false;
    void rt.resolveMachineTargetPlane(mid).then(
      (plane) =>
        !dead &&
        (patch({ plane }),
        Resume.rememberSessionBrowserResumeState(browserKey, { machinePlane: plane })),
      () => !dead && patch({ plane: undefined })
    );
    return () => void (dead = true);
  }, [browserKey, rt, mid]);

  const commitOpened = (cur: S.BrowserAddress, viewerUrl?: string, idx?: number) =>
    setS((c) => ({
      ...c,
      cur,
      address: cur.logicalUrl,
      viewerUrl,
      history: pushHist(c.history, cur.logicalUrl, idx),
      annotOn: false,
      annotAvail: false,
      mgdSt: undefined,
      error: undefined,
    }));
  const findReusable = (t: S.PreviewTarget, url: string, local: boolean, restore?: boolean) => {
    const ep = ctrl.localEp;
    const base = local
      ? ep && sameOrg(ep.target, t)
        ? ep.viewerUrl
        : undefined
      : activeRem(liveRef.current.s.conn, liveRef.current.s.expiresAt, t);
    if (!base) return;
    if (restore) return resolveViewer(browserKey, base, t, url);
    return local
      ? Url.buildManagedViewerUrlForLogicalUrl(base, url)
      : Url.buildManagedViewerUrl(base, t);
  };
  const createRemote = async (
    next: ManagedAddr,
    source: S.PreviewTargetApproval['source'],
    opts: { idx?: number; activate?: boolean; restart?: boolean }
  ) => {
    if (!rt || !uid) return (setErr(E.noRt), null);
    patch({ statusErr: undefined });
    const approval: S.PreviewTargetApproval = {
      source,
      targetClass: 'loopback',
      target: next.target,
      confirmedByUserId: uid,
      confirmedAt: S.getServerNow(),
    };
    const res = await withCtrl(() =>
      rt.requestSessionPreviewCreate(mid, sid, uid, next.target, approval, {
        restart: opts.restart,
      })
    );
    if (!res?.success) {
      const msg = res ? (res.message ?? E.tunnel) : E.timeout;
      patch(
        res
          ? { conn: res.connection, expiresAt: undefined, statusErr: msg, error: msg }
          : { error: msg }
      );
      if (res) Resume.rememberSessionRemotePreview(browserKey, undefined);
      return null;
    }
    if (!hasUrl(res.connection) || !sameOrg(res.connection.target, next.target))
      return (setErr(E.badUrl), null);
    const expiresAt = Resume.resolveRemotePreviewExpiresAt(res.connection);
    const viewerUrl = Url.buildManagedViewerUrl(res.connection.publicUrl, next.target);
    (patch({ conn: res.connection, expiresAt }),
      Resume.rememberSessionRemotePreview(browserKey, res.connection, expiresAt));
    if (opts.activate !== false) commitOpened(next, viewerUrl, opts.idx);
    return { publicUrl: res.connection.publicUrl, viewerUrl };
  };
  const openAddress = useStableCallback(async (next: S.BrowserAddress, opts?: OpenOpts) => {
    const seq = ++ctrl.navSeq;
    const dropLocal = async () => (await releaseLocal(), seq === ctrl.navSeq);
    setErr(undefined);
    if (opts?.fromPage && next.targetClass === 'private-lan') return setErr(E.privBlk);
    if (next.engine === 'public-web') {
      if (!(await dropLocal())) return;
      commitOpened(next, undefined, opts?.idx);
      return patch({
        pubReq: opts?.restore ? undefined : { id: ++ctrl.pubSeq, url: next.logicalUrl },
      });
    }
    if (!next.target) return setErr(E.noTarget);
    if (!rt || !uid) return setErr(E.noRt);
    const mgd = next as ManagedAddr;
    try {
      let plane = isElectronRenderer() ? liveRef.current.s.plane : ('cloud' as const);
      if (!plane) {
        patch({ navPhase: 'resolving-machine' });
        plane = await rt.resolveMachineTargetPlane(mid).catch((e) => {
          const msg = t(
            'sessions.browser.errors.machineIdentityUnavailable',
            'The desktop client could not resolve the session machine route: {{error}}',
            { error: errMsg(e) }
          );
          return (setErr(msg), undefined);
        });
        if (!plane || seq !== ctrl.navSeq) return;
        patch({ plane });
      }
      const useLocal = isElectronRenderer() && plane === 'local';
      const reusable = findReusable(mgd.target, mgd.logicalUrl, useLocal, opts?.restore);
      if (reusable)
        return !useLocal && !(await dropLocal())
          ? undefined
          : commitOpened(mgd, reusable, opts?.idx);
      if (!useLocal && opts?.restore) return commitOpened(mgd, undefined, opts?.idx);
      if (!useLocal && !opts?.approved) return patch({ address: mgd.logicalUrl, error: E.approve });
      patch({ busy: true, navPhase: useLocal ? 'opening-local' : 'creating-tunnel' });
      if (!useLocal) {
        if (!(await dropLocal())) return;
        commitOpened(mgd, undefined, opts?.idx);
        return void (await createRemote(mgd, 'browser_address', { idx: opts?.idx }));
      }
      const ep = await acquireLocal(mgd.target, seq);
      if (ep) commitOpened(mgd, ep.viewerUrl, opts?.idx);
    } catch (e) {
      if (seq === ctrl.navSeq) setErr(`${E.nav}: ${errMsg(e)}`);
    } finally {
      if (seq === ctrl.navSeq) patch({ navPhase: undefined, busy: false });
    }
  });
  const tryOpen = (url: string, opts?: OpenOpts, badAddrErr?: string) => {
    try {
      void openAddress(S.parseBrowserAddress(url), opts);
    } catch (e) {
      setErr(badAddrErr && !(e instanceof S.BrowserAddressError) ? badAddrErr : errMsg(e));
    }
  };
  const isOpenOn = (t: S.PreviewTarget) =>
    isMgd && sameOrg(s.cur!.target, t) && Boolean(s.viewerUrl);
  const asManaged = (addr: S.BrowserAddress | null): ManagedAddr | null =>
    addr?.engine === 'managed-preview' && addr.target ? (addr as ManagedAddr) : null;
  const isReusableManaged = (mgd: ManagedAddr | null): boolean =>
    Boolean(mgd && (isOpenOn(mgd.target) || findReusable(mgd.target, mgd.logicalUrl, isLocal)));
  let candAddr: S.BrowserAddress | null = null;
  if (suggested) {
    try {
      candAddr = S.parseBrowserAddress(suggested);
    } catch {
      /* ignore */
    }
  }
  const candMgd = asManaged(candAddr);
  const candReuse = suggested
    ? isReusableManaged(candMgd)
    : !metaCand && isMgd && Boolean(s.viewerUrl);
  const urlNavReqId = urlNavReq?.id ?? 0;
  const urlNavReqUrl = urlNavReq?.url ?? '';
  const urlNavReqFromPage = urlNavReq?.fromPage !== false;
  let urlAddr: S.BrowserAddress | null = null;
  let urlParseErr: unknown;
  if (urlNavReqId > ctrl.handledUrlReq) {
    try {
      urlAddr = S.parseBrowserAddress(urlNavReqUrl);
    } catch (e) {
      urlParseErr = e;
    }
  }
  const urlMgd = asManaged(urlAddr);
  const urlReuse = isReusableManaged(urlMgd);

  useEffect(() => {
    if (!active) return;
    if (ctrl.verifyLocal && rt && uid && isMgd && s.cur?.target && ctrl.localEp) {
      ctrl.verifyLocal = false;
      const cur = s.cur as ManagedAddr;
      const seq = ctrl.navSeq;
      void acquireLocal(cur.target, seq, true).then(
        (ep) => ep && seq === ctrl.navSeq && syncViewer(ep.viewerUrl, cur),
        () => {}
      );
    }
    if (s.busy || s.navPhase) return;
    if (urlNavReqId > ctrl.handledUrlReq) {
      if (!isLocal && urlMgd && !urlReuse && s.checking) return;
      ctrl.handledUrlReq = urlNavReqId;
      ctrl.resumeAddr = undefined;
      liveRef.current.onUrlNav?.(urlNavReqId);
      if (!urlAddr) {
        return setErr(
          urlParseErr instanceof S.BrowserAddressError ? errMsg(urlParseErr) : E.badAddr
        );
      }
      return void openAddress(urlAddr, { fromPage: urlNavReqFromPage });
    }
    if (candReqId > ctrl.handledReq) {
      if (!isLocal && !candReuse && s.checking) return;
      if (!suggested)
        return void (
          ready &&
          !(metaCand && !synced) &&
          ((ctrl.handledReq = candReqId), liveRef.current.onCand?.(candReqId))
        );
      ((ctrl.handledReq = candReqId), liveRef.current.onCand?.(candReqId));
      if (candMgd && isOpenOn(candMgd.target)) return;
      return tryOpen(suggested, { approved: candAddr?.targetClass === 'loopback' });
    }
    if ((!isLocal && s.checking) || s.cur || s.error) return;
    let next: S.BrowserAddress | undefined = ctrl.resumeAddr;
    let src = 'renderer';
    const tgt = s.conn?.target ?? docTgt;
    if (!next && tgt) {
      try {
        ((next = S.parseBrowserAddress(S.formatPreviewTargetUrl(tgt))),
          (src = s.conn?.endpointId ?? 'remote-preview'));
      } catch (e) {
        return setErr(errMsg(e));
      }
    }
    if (!next) return;
    const key = `${sid}:${src}:${next.logicalUrl}`;
    if (ctrl.restoreKey === key) return;
    ((ctrl.restoreKey = key),
      (ctrl.resumeAddr = undefined),
      void openAddress(next, { restore: true }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    active,
    candReqId,
    candReuse,
    docTgt,
    isLocal,
    metaCand,
    rt,
    s,
    sid,
    ready,
    synced,
    suggested,
    uid,
    urlNavReqId,
    urlNavReqUrl,
    urlNavReqFromPage,
  ]);

  const runPub = (m: 'back' | 'forward' | 'reload' | 'stop') => {
    const b = getPublicBrowserBridge();
    if (!b) return false;
    void b[m](publicBrowserId).then(
      (r) => !r.ok && setErr(r.error),
      (e: unknown) => setErr(errMsg(e))
    );
    return true;
  };
  const sendMgd = (action: S.ManagedBrowserCommand) =>
    setS((c) => ({ ...c, mgdCmd: { id: (c.mgdCmd?.id ?? 0) + 1, action } }));
  const shareUrl = isMgd ? activeRem(s.conn, s.expiresAt, s.cur?.target) : undefined;
  const stepHist = (dir: 'back' | 'forward') => {
    if (isPub && (dir === 'back' ? s.pubSt?.canGoBack : s.pubSt?.canGoForward) && runPub(dir))
      return;
    if (isMgd && (dir === 'back' ? s.mgdSt?.canGoBack : s.mgdSt?.canGoForward)) return sendMgd(dir);
    const idx = s.history.index + (dir === 'back' ? -1 : 1);
    if (s.history.entries[idx]) tryOpen(s.history.entries[idx], { idx, approved: true });
  };
  const copyUrl = async (url: string) =>
    (await writeTextToClipboard(url))
      ? void toast.success(t('sessions.browser.copied', 'Copied URL'))
      : void toast.error(t('sessions.browser.copyFailed', 'Failed to copy URL'));
  const handleShare = async () => {
    if (!s.cur) return;
    if (isPub) return copyUrl(s.cur.logicalUrl);
    if (!s.cur.target) return;
    if (shareUrl) return copyUrl(Url.buildManagedViewerUrl(shareUrl, s.cur.target));
    await runBusy(
      async () => {
        const r = await createRemote(s.cur as ManagedAddr, 'share_action', {
          activate: !(isLocal && ctrl.localEp),
        });
        if (r) await copyUrl(r.viewerUrl);
      },
      setErr,
      true
    );
  };
  const restorePreview = () => {
    if (!isMgd || !s.cur?.target) return;
    const restoredMsg = t(
      'sessions.browser.connection.restored',
      'Preview restored. The share link has changed.'
    );
    const copyLabel = t('sessions.browser.connection.copyNewLink', 'Copy new link');
    return runBusy(
      async () => {
        const r = await createRemote(s.cur as ManagedAddr, 'share_action', {
          restart: true,
          activate: !isLocal,
        });
        if (r)
          toast.success(restoredMsg, {
            action: { label: copyLabel, onClick: () => void copyUrl(r.viewerUrl) },
          });
      },
      (statusErr) => patch({ statusErr: statusErr ?? undefined })
    );
  };
  const revokePreview = (stopProcess: boolean) => {
    if (!rt || !uid) return setErr(E.noRt);
    return runBusy(() =>
      withCtrl(async () => {
        const opts = stopProcess
          ? { reason: 'user_revoked' as const, stopProcess: true }
          : { reason: 'user_revoked' as const };
        const res = await rt.requestSessionPreviewRevoke(mid, sid, uid, opts);
        if (!res?.success) return setErr(res?.message ?? (stopProcess ? E.stop : E.revoke));
        (patch({ conn: res.connection, expiresAt: undefined }),
          Resume.rememberSessionRemotePreview(browserKey, undefined));
        if (!stopProcess && s.localEp)
          return patch({ localEp: (ctrl.localEp = { ...s.localEp, shareUrl: undefined }) });
        if (stopProcess) clearLocalState();
        clearViewer();
      })
    );
  };
  const applyObserved = (url: string, exp: S.BrowserAddress['engine']) => {
    patch({ address: url });
    try {
      const cur = S.parseBrowserAddress(url);
      if (cur.engine !== exp) {
        const b =
          exp === 'public-web'
            ? 'Public browser attempted to navigate outside its public-network boundary.'
            : 'Managed preview attempted to navigate outside its private-network boundary.';
        return (setErr(b), false);
      }
      return (setS((c) => ({ ...c, cur, history: pushHist(c.history, cur.logicalUrl) })), true);
    } catch (e) {
      return (setErr(errMsg(e)), false);
    }
  };
  const onPubState = useStableCallback((st: S.ElectronPublicBrowserState) => {
    patch({ pubSt: st });
    if (!st.url || applyObserved(st.url, 'public-web')) setErr(st.error);
  });
  const onPubConsumed = useStableCallback((r: PubReq) =>
    setS((c) => (c.pubReq?.id === r.id && c.pubReq.url === r.url ? { ...c, pubReq: undefined } : c))
  );

  const awaitingCand = active && !candReuse && candReqId > ctrl.handledReq;
  const awaitingUrl =
    active && !isLocal && Boolean(urlMgd) && !urlReuse && urlNavReqId > ctrl.handledUrlReq;
  const navBusy = Boolean(s.busy || s.navPhase || awaitingCand || awaitingUrl);
  const onDiscOnly = () =>
    void (shareUrl
      ? revokePreview(false)
      : runBusy(() => withCtrl(async () => (await releaseLocal(), clearViewer()))));
  const onDiscStop = S.machineSupportsPreviewStopProcess(machine)
    ? () => void revokePreview(true)
    : undefined;
  const unavail = session.isArchived
    ? t(
        'sessions.browser.connection.sessionEnded',
        'This session is archived. Restore the session first.'
      )
    : rt?.contentMode === 'e2ee' && role !== null && role !== 'write'
      ? protectedPreviewControlDeniedMessage(t)
      : online === 'offline'
        ? t(
            'sessions.browser.connection.machineOffline',
            'The session machine is offline. Bring it online to restore preview.'
          )
        : undefined;
  const st = isPub ? s.pubSt : isMgd ? s.mgdSt : undefined;
  const h = s.history;
  const canBack = Boolean(st?.canGoBack || h.index > 0);
  const canFwd = Boolean(st?.canGoForward || (h.index >= 0 && h.index < h.entries.length - 1));
  const onReload = () => {
    if (isPub && runPub('reload')) return;
    if (s.viewerUrl) return (patch({ mgdLoad: true }), sendMgd('reload'));
    if (isMgd && s.cur?.target)
      void openAddress(s.cur, { approved: s.cur.targetClass === 'loopback' });
  };
  const onStop = () => {
    if (isPub && runPub('stop')) return;
    if (isMgd && s.annotAvail) (sendMgd('stop'), patch({ mgdLoad: false }));
  };
  const onOpenExternal =
    isElectronRenderer() && isPub && s.cur?.logicalUrl
      ? () => {
          const targetUrl = s.cur?.logicalUrl;
          if (targetUrl) void openExternalUrl(targetUrl);
        }
      : undefined;
  const publicBrowserSession =
    isElectronRenderer() && isPub && s.cur?.logicalUrl
      ? { browserId: publicBrowserId, url: s.cur.logicalUrl }
      : undefined;
  const panelRootRef = useRef<HTMLDivElement | null>(null);
  const focusCaptureId =
    popupWindow === null &&
    active &&
    !s.error &&
    !s.annotOn &&
    (isPub || (isMgd && Boolean(s.viewerUrl)))
      ? `session-browser-focus:${browserKey}`
      : undefined;
  const focusCapture = useMemo(
    () => (focusCaptureId ? { id: focusCaptureId, returnFocusTo: panelRootRef } : undefined),
    [focusCaptureId]
  );
  const previewFocused = usePreviewFocusCaptured(focusCaptureId);
  const handleExitPreviewFocus = () => {
    if (focusCaptureId) exitPreviewFocus(focusCaptureId);
  };

  const previewStatus = isMgd
    ? {
        local: isLocal,
        connection: s.conn,
        checking: s.checking,
        unconfirmed: Boolean(s.statusErr && s.viewerUrl && !isLocal),
        busy: navBusy,
        unavailableReason: unavail,
        error: s.statusErr ?? null,
        remoteMachineName: s.plane === 'cloud' ? machine?.name?.trim() || mid : undefined,
        hasShareUrl: Boolean(shareUrl),
        onRestore: () => void restorePreview(),
        onStopSharing: onDiscOnly,
        onStopAndKillProcess: onDiscStop,
      }
    : undefined;
  return (
    <SessionBrowserPanelView
      panelRootRef={panelRootRef}
      className={props.className}
      previewFocused={previewFocused}
      onExitPreviewFocus={handleExitPreviewFocus}
      tunnelDisclosure={rt?.contentMode === 'e2ee' && !isLocal}
      toolbar={{
        leadingSlot: props.leadingSlot,
        focusAddress: active && !s.cur && !navBusy,
        address: s.address,
        canGoBack: canBack,
        canGoForward: canFwd,
        loading: isPub ? s.pubSt?.phase === 'loading' : Boolean(s.mgdLoad),
        annotationEnabled: Boolean(s.annotOn),
        annotationAvailable: Boolean(s.annotAvail),
        sharing: Boolean(s.sharing),
        shareAvailable: Boolean(s.cur),
        hasShareUrl: Boolean(shareUrl),
        hasLocalPreview: isMgd && Boolean(s.localEp),
        publicBrowserSession,
        onOpenExternal,
        busy: navBusy,
        onAddressChange: (address) => patch({ address }),
        onRestoreAddress: () => patch({ address: s.cur?.logicalUrl ?? suggested }),
        onNavigate: () => tryOpen(s.address, { approved: true }, E.badAddr),
        onBack: () => stepHist('back'),
        onForward: () => stepHist('forward'),
        onReload,
        onStop,
        onToggleAnnotation: () => setS((c) => ({ ...c, annotOn: !c.annotOn })),
        onShare: () => void handleShare(),
        onStopSharing: onDiscOnly,
        onStopPreviewAndProcess: onDiscStop,
      }}
      previewStatus={previewStatus}
      error={s.error ?? null}
      onDismissError={() => setErr(undefined)}
      navigationPhase={s.navPhase ?? (awaitingCand || awaitingUrl ? 'resolving-machine' : null)}
      suggestedAddress={suggested}
    >
      {isPub ? (
        <PublicBrowserSurface
          browserId={publicBrowserId}
          navigationRequest={s.pubReq ?? null}
          active={active && !s.error}
          onStateChange={onPubState}
          onNavigationRequestConsumed={onPubConsumed}
          focusCapture={focusCapture}
        />
      ) : isMgd && s.viewerUrl ? (
        <ManagedPreviewSurface
          session={session}
          cacheKey={browserKey}
          viewerUrl={s.viewerUrl}
          annotationEnabled={Boolean(s.annotOn)}
          logicalUrl={s.cur!.logicalUrl}
          command={s.mgdCmd}
          visualAnnotationReferenceKeys={props.visualAnnotationReferenceKeys}
          onAnnotationAvailabilityChange={(annotAvail) => patch({ annotAvail })}
          onRuntimeError={setErr}
          onLoadingChange={(mgdLoad) => patch({ mgdLoad })}
          onBrowserStateChange={(m) => (
            patch({ mgdSt: m }),
            applyObserved(m.url, 'managed-preview') && setErr(undefined)
          )}
          onNavigationRequest={(url) => tryOpen(url, { fromPage: true })}
          onAddVisualAnnotationToChat={props.onAddVisualAnnotationToChat}
          onToggleVisualAnnotationInChat={props.onToggleVisualAnnotationInChat}
          focusCapture={focusCapture}
        />
      ) : null}
    </SessionBrowserPanelView>
  );
}
