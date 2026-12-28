import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { DevicePreviewControl, IosSimulatorExterior } from '@lody/shared';
import * as stylex from '@stylexjs/stylex';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, space } from '@lody/ui/tokens/scales.stylex';
import * as M from '@/lib/ios-simulator/ios-simulator-model';
import { usePopupWindow } from '@/lib/popup-window-portal';
import * as cache from './device-preview-cache';

const s = stylex.create({
  fill: { display: 'block', width: '100%', height: '100%', borderWidth: 0 },
  noSel: { userSelect: 'none', WebkitUserSelect: 'none', WebkitTouchCallout: 'none' },
  stage: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexGrow: 1,
    minHeight: 0,
    minWidth: 0,
    padding: space[4],
    containerType: 'size',
  },
  fs: { backgroundColor: colors.background, padding: space[6] },
  dev: { position: 'relative', flexShrink: 0, containerType: 'size' },
  abs: { position: 'absolute' },
  chassis: {
    left: '50%',
    top: '50%',
    pointerEvents: 'none',
    transitionProperty: 'transform',
    transitionDuration: duration.slow,
  },
  scr: { overflow: 'hidden', backgroundColor: colors.background, cornerShape: corner.round },
  alone: { boxShadow: shadow.card },
  trans: { backgroundColor: 'transparent' },
  btn: {
    padding: 0,
    margin: 0,
    border: 0,
    backgroundColor: 'transparent',
    pointerEvents: 'auto',
    cursor: 'pointer',
  },
});
const pct = (n: number) => `${n * 100}%`;

type FrameProps = {
  exterior?: { geometry: IosSimulatorExterior; imageUrl: string };
  screenAspect: number;
  turns: M.SimTurns;
  bezel: boolean;
  fullscreen?: boolean;
  onPress?: (b: M.SimButton) => void;
  isPressAvailable?: (b: M.SimButton) => boolean;
  buttonLabel?: (b: M.SimButton) => string;
  children: ReactNode;
};

export const IosSimulatorDeviceFrame = forwardRef<HTMLDivElement, FrameProps>(
  function IosSimulatorDeviceFrame(p, ref) {
    const { turns, bezel, onPress, buttonLabel, children } = p;
    const native = bezel ? p.exterior : undefined;
    const g = native
      ? M.getIosSimulatorExteriorGeometry(native.geometry, turns)
      : {
          width: p.screenAspect,
          height: 1,
          screen: { left: 0, top: 0, right: 0, bottom: 0 },
          portrait: { width: p.screenAspect, height: 1 },
        };
    const sw = turns % 2 === 1;
    const { width: pw, height: ph } = g.portrait;
    return (
      <div
        ref={ref}
        {...stylex.props(s.stage, s.noSel, p.fullscreen && s.fs)}
        data-testid="ios-simulator-viewer"
      >
        <div
          {...stylex.props(s.dev)}
          style={{
            width: `min(100cqw, calc(100cqh * ${g.width / g.height}))`,
            aspectRatio: `${g.width} / ${g.height}`,
          }}
          data-testid="ios-simulator-device"
          data-turns={turns}
          data-bezel={bezel ? 'on' : 'off'}
        >
          {native && (
            <div
              {...stylex.props(s.abs, s.chassis)}
              style={{
                width: sw ? '100cqh' : '100cqw',
                height: sw ? '100cqw' : '100cqh',
                transform: `translate(-50%, -50%) rotate(${turns * 90}deg)`,
              }}
              aria-hidden={!onPress}
            >
              <img
                {...stylex.props(s.abs, s.fill, s.noSel)}
                style={{ inset: 0, pointerEvents: 'none' }}
                src={native.imageUrl}
                alt=""
                draggable={false}
              />
              {native.geometry.buttons.map((b, i) => (
                <button
                  key={i}
                  type="button"
                  {...stylex.props(s.abs, s.btn)}
                  style={{
                    left: pct(b.x / pw),
                    top: pct(b.y / ph),
                    width: pct(b.width / pw),
                    height: pct(b.height / ph),
                  }}
                  aria-label={buttonLabel?.(b.button) ?? b.button}
                  disabled={!onPress || !(p.isPressAvailable?.(b.button) ?? true)}
                  data-hardware-button={b.button}
                  onClick={() => onPress?.(b.button)}
                />
              ))}
            </div>
          )}
          <div
            {...stylex.props(s.abs, s.scr, native ? s.trans : s.alone)}
            style={{
              left: pct(g.screen.left / g.width),
              right: pct(g.screen.right / g.width),
              top: pct(g.screen.top / g.height),
              bottom: pct(g.screen.bottom / g.height),
              borderRadius: native
                ? `calc(100cqw * ${native.geometry.screen.radius / g.width})`
                : 0,
            }}
          >
            {children}
          </div>
        </div>
      </div>
    );
  }
);

export type IosSimulatorViewerHandle = {
  capture: () => Promise<NonNullable<ReturnType<typeof M.parseIosSimulatorCaptureResult>>>;
  control: (
    c: DevicePreviewControl
  ) => Promise<NonNullable<ReturnType<typeof M.parseIosSimulatorControlResult>>>;
  toggleFullscreen: () => void;
};
type ViewerProps = {
  cacheKey?: string;
  viewerUrl: string;
  viewerOrigin: string;
  operationId: string;
  title: string;
  family?: M.SimFamily;
  turns: M.SimTurns;
  bezel: boolean;
  rotateWithDevice?: boolean;
  visible: boolean;
  alreadyReady?: boolean;
  onStateChange: (s: M.SimViewerState, d?: M.SimDiagnostics | null) => void;
  onRotationChange?: (turns: M.SimTurns) => void;
  onFullscreenChange?: (fs: boolean) => void;
  onPressButton?: (b: M.SimButton) => void;
  isPressAvailable?: (b: M.SimButton) => boolean;
  buttonLabel: (b: M.SimButton) => string;
};

export const IosSimulatorViewer = forwardRef<IosSimulatorViewerHandle, ViewerProps>(
  function IosSimulatorViewer(p, ref) {
    const popupWindow = usePopupWindow();
    const ownerWindow = popupWindow?.ownerWindow ?? (typeof window !== 'undefined' ? window : null);
    const ownerDocument =
      popupWindow?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
    const rot = p.rotateWithDevice ?? true;
    const stageRef = useRef<HTMLDivElement>(null);
    const hostRef = useRef<HTMLDivElement>(null);
    const r = useRef({
      entry: null as cache.DevicePreviewFrameEntry | null,
      port: null as MessagePort | null,
      receive: (() => {}) as (e: MessageEvent) => void,
      sentVis: null as boolean | null,
      timer: undefined as ReturnType<typeof setTimeout> | undefined,
      pending: new Set<() => void>(),
      busy: false,
      loaded: false,
      docVis: true,
      interVis: true,
      rot,
      p,
      ownerWindow,
      ownerDocument,
    });
    const [ui, setUi] = useState(() => ({
      loaded: false,
      exterior: undefined as cache.DevicePreviewExterior | undefined,
      aspect: null as number | null,
      fs: false,
      docVis: !ownerDocument || ownerDocument.visibilityState !== 'hidden',
    }));
    const interVis = p.visible && ui.docVis;
    Object.assign(r.current, {
      p,
      loaded: ui.loaded,
      docVis: ui.docVis,
      interVis,
      rot,
      ownerWindow,
      ownerDocument,
    });

    const post = (msg: Record<string, unknown>) =>
      r.current.port
        ? r.current.port.postMessage(msg)
        : r.current.entry?.iframe.contentWindow?.postMessage(msg, r.current.p.viewerOrigin);
    const bindPort = (port: MessagePort) => {
      r.current.port = port;
      port.onmessage = (e) => r.current.port === port && r.current.receive(e);
    };

    useLayoutEffect(() => {
      const host = hostRef.current;
      if (!host) return undefined;
      const { entry, reused } = cache.acquireDevicePreviewFrame({
        key: p.cacheKey,
        host,
        viewerUrl: p.viewerUrl,
        viewerOrigin: p.viewerOrigin,
        operationId: p.operationId,
        title: r.current.p.title,
        cls: stylex.props(s.fill, s.noSel).className,
      });
      r.current.entry = entry;
      const onLoad = () => {
        for (const cancel of [...r.current.pending]) cancel();
        const visible = r.current.docVis;
        r.current.sentVis = visible;
        r.current.port?.close();
        r.current.port = null;
        const win = entry.iframe.contentWindow;
        if (!win) return;
        const init = {
          type: `${M.VIEWER_MSG}init`,
          operationId: p.operationId,
          visible,
          rotateWithDevice: r.current.rot,
        };
        const winObj = r.current.ownerWindow ?? window;
        if (
          winObj.location.protocol === 'file:' ||
          winObj.origin === 'null' ||
          winObj.location.href === 'about:blank'
        ) {
          const MessageChannelCtor =
            (winObj as Window & typeof globalThis).MessageChannel ?? MessageChannel;
          const ch = new MessageChannelCtor();
          bindPort(ch.port1);
          win.postMessage(init, p.viewerOrigin, [ch.port2]);
        } else win.postMessage(init, p.viewerOrigin);
        Object.assign(entry, { loaded: true, parentPort: r.current.port, sentVisible: visible });
        r.current.loaded = true;
        setUi((u) => ({ ...u, loaded: true }));
      };
      entry.iframe.addEventListener('load', onLoad);
      if (reused && entry.parentPort) bindPort(entry.parentPort);
      else r.current.port = null;
      Object.assign(r.current, { sentVis: reused ? entry.sentVisible : null, loaded: reused });
      setUi((u) => ({
        ...u,
        loaded: reused,
        aspect: reused ? entry.screenAspect : null,
        exterior: reused ? entry.exterior : undefined,
      }));
      return () => {
        entry.iframe.removeEventListener('load', onLoad);
        for (const cancel of [...r.current.pending]) cancel();
        Object.assign(entry, {
          parentPort: r.current.port,
          sentVisible: r.current.sentVis,
          loaded: r.current.loaded,
        });
        cache.releaseDevicePreviewFrame(p.cacheKey, entry);
        Object.assign(r.current, { port: null, entry: null, loaded: false });
      };
    }, [p.cacheKey, p.operationId, p.viewerOrigin, p.viewerUrl]);

    useEffect(() => {
      const doc = ownerDocument;
      const win = ownerWindow;
      if (!doc || !win) return undefined;
      const onVis = () => setUi((u) => ({ ...u, docVis: doc.visibilityState !== 'hidden' }));
      const onFs = () => {
        const fs = Boolean(stageRef.current) && doc.fullscreenElement === stageRef.current;
        setUi((u) => ({ ...u, fs }));
        r.current.p.onFullscreenChange?.(fs);
      };
      const receive = (e: MessageEvent) => {
        const ext = M.matchViewerMessage(e.data, 'exterior', p.operationId);
        if (ext) {
          const next = cache.parseExteriorObjectUrl(ext.geometry, ext.png);
          if (!next) return;
          if (r.current.entry?.exterior) URL.revokeObjectURL(r.current.entry.exterior.imageUrl);
          if (r.current.entry) r.current.entry.exterior = next;
          return setUi((u) => ({ ...u, exterior: next }));
        }
        const state = M.parseIosSimulatorViewerState(e.data, p.operationId);
        if (!state) return;
        if (state !== 'connecting') clearTimeout(r.current.timer);
        const { width: w, height: h, rotation } = e.data;
        if (
          state === 'ready' &&
          Number.isInteger(w) &&
          Number.isInteger(h) &&
          w > 0 &&
          h > 0 &&
          w <= 16384 &&
          h <= 16384
        ) {
          if (r.current.entry) r.current.entry.screenAspect = w / h;
          setUi((u) => ({ ...u, aspect: w / h }));
          if (rotation === 0 || rotation === 90 || rotation === 180 || rotation === 270)
            r.current.p.onRotationChange?.((rotation / 90) as M.SimTurns);
        }
        r.current.p.onStateChange(state, M.parseIosSimulatorViewerDiagnostics(e.data));
      };
      r.current.receive = receive;
      const onWin = (e: MessageEvent) =>
        !r.current.port &&
        e.source === r.current.entry?.iframe.contentWindow &&
        e.origin === p.viewerOrigin &&
        receive(e);
      doc.addEventListener('visibilitychange', onVis);
      doc.addEventListener('fullscreenchange', onFs);
      win.addEventListener('message', onWin);
      return () => {
        r.current.receive = () => {};
        doc.removeEventListener('visibilitychange', onVis);
        doc.removeEventListener('fullscreenchange', onFs);
        win.removeEventListener('message', onWin);
      };
    }, [ownerDocument, ownerWindow, p.operationId, p.viewerOrigin]);

    useEffect(() => {
      if (r.current.entry) r.current.entry.iframe.title = p.title;
      if (ui.loaded && r.current.sentVis !== ui.docVis) {
        r.current.sentVis = ui.docVis;
        if (r.current.entry) r.current.entry.sentVisible = ui.docVis;
        post({ type: `${M.VIEWER_MSG}visibility`, operationId: p.operationId, visible: ui.docVis });
      }
    }, [p.title, ui.docVis, ui.loaded, p.operationId]);

    useEffect(() => {
      if (!interVis || r.current.p.alreadyReady) return undefined;
      r.current.timer = setTimeout(() => r.current.p.onStateChange('error'), 25_000);
      return () => clearTimeout(r.current.timer);
    }, [interVis, p.viewerUrl, p.operationId]);

    const req = <R,>(
      suffix: string,
      payload: Record<string, unknown>,
      parse: (d: unknown, op: string, id: string) => R | null,
      ms: number
    ) =>
      new Promise<R | 'unavailable' | 'timeout'>((resolve) => {
        const win = r.current.entry?.iframe.contentWindow;
        if (!win || !r.current.loaded || !r.current.interVis) return resolve('unavailable');
        const { port, p: cur } = r.current;
        const requestId = crypto.randomUUID();
        let done = false;
        const finish = (res: R | 'unavailable' | 'timeout') => {
          if (done) return;
          done = true;
          clearTimeout(t);
          const targetWin = r.current.ownerWindow ?? window;
          (port ?? targetWin).removeEventListener('message', onMsg as EventListener);
          r.current.pending.delete(cancel);
          resolve(res);
        };
        const onMsg = (e: MessageEvent) => {
          if (port ? r.current.port !== port : e.source !== win || e.origin !== cur.viewerOrigin)
            return;
          const res = parse(e.data, cur.operationId, requestId);
          if (res !== null) finish(res);
        };
        const cancel = () => finish('unavailable');
        r.current.pending.add(cancel);
        const t = setTimeout(() => finish('timeout'), ms);
        (port ?? r.current.ownerWindow ?? window).addEventListener(
          'message',
          onMsg as EventListener
        );
        try {
          post({
            type: `${M.VIEWER_MSG}${suffix}`,
            operationId: cur.operationId,
            requestId,
            ...payload,
          });
        } catch {
          finish('unavailable');
        }
      });

    useImperativeHandle(
      ref,
      () => ({
        capture: async () => {
          const res = await req('capture', {}, M.parseIosSimulatorCaptureResult, 10_000);
          return typeof res === 'string' ? { ok: false, error: res } : res;
        },
        control: async (control) => {
          if (r.current.busy) return { success: false, error: 'busy' };
          r.current.busy = true;
          try {
            const res = await req('control', { control }, M.parseIosSimulatorControlResult, 15_000);
            return typeof res === 'string' ? { success: false, error: res } : res;
          } finally {
            r.current.busy = false;
          }
        },
        toggleFullscreen: () => {
          const el = stageRef.current;
          const doc = r.current.ownerDocument ?? document;
          if (el)
            void (doc.fullscreenElement === el ? doc.exitFullscreen() : el.requestFullscreen?.());
        },
      }),
      []
    );

    return (
      <IosSimulatorDeviceFrame
        ref={stageRef}
        exterior={ui.exterior}
        screenAspect={ui.aspect ?? M.getIosSimulatorAspectRatio(p.family)}
        turns={rot ? p.turns : 0}
        bezel={p.bezel && !!ui.exterior}
        fullscreen={ui.fs}
        onPress={p.onPressButton}
        isPressAvailable={p.isPressAvailable}
        buttonLabel={p.buttonLabel}
      >
        <div ref={hostRef} {...stylex.props(s.fill)} />
      </IosSimulatorDeviceFrame>
    );
  }
);
