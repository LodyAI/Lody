import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  IosSimulatorExteriorSchema,
  IOS_SIMULATOR_BEZEL_MAX_BYTES,
  isIosSimulatorBezelPng,
  type IosSimulatorExterior,
  type DevicePreviewControl as IosSimulatorDeviceControl,
} from '@lody/shared';
import * as stylex from '@stylexjs/stylex';
import {
  IOS_SIMULATOR_VIEWER_INIT,
  IOS_SIMULATOR_VIEWER_VISIBILITY,
  getIosSimulatorAspectRatio,
  parseIosSimulatorViewerState,
  parseIosSimulatorViewerDiagnostics,
} from '@/lib/ios-simulator/ios-simulator-model';
import {
  IOS_SIMULATOR_CAPTURE_TIMEOUT_MS,
  IOS_SIMULATOR_CONTROL_TIMEOUT_MS,
  IOS_SIMULATOR_VIEWER_CONTROL,
  parseIosSimulatorControlResult,
  type IosSimulatorControlResult,
  IOS_SIMULATOR_VIEWER_CAPTURE,
  parseIosSimulatorCaptureResult,
  type IosSimulatorCaptureResult,
} from '@/lib/ios-simulator/ios-simulator-controls';
import type {
  IosSimulatorButtonName,
  IosSimulatorHardware,
  IosSimulatorHardwareButton,
  IosSimulatorQuarterTurns,
} from '@/lib/ios-simulator/ios-simulator-hardware';
import type {
  IosSimulatorViewerState,
  IosSimulatorViewerDiagnostics,
} from '@/lib/ios-simulator/ios-simulator-types';
import {
  acquireDevicePreviewFrame,
  releaseDevicePreviewFrame,
  type DevicePreviewFrameEntry,
} from './device-preview-cache';
import { IosSimulatorDeviceFrame } from './ios-simulator-device-frame';
import { usePopupWindow } from '@/lib/popup-window-portal';
import { supportsStatePreservingMove } from '@/lib/state-preserving-iframe-host';

const styles = stylex.create({
  frameHost: {
    display: 'block',
    width: '100%',
    height: '100%',
  },
  frame: {
    display: 'block',
    width: '100%',
    height: '100%',
    borderWidth: 0,
    userSelect: 'none',
    WebkitUserSelect: 'none',
    WebkitTouchCallout: 'none',
  },
});

export type IosSimulatorViewerHandle = {
  /** Asks the viewer for the pixels it is showing now. Never rejects. */
  capture: () => Promise<IosSimulatorCaptureResult>;
  control: (control: IosSimulatorDeviceControl) => Promise<IosSimulatorControlResult>;
  toggleFullscreen: () => void;
};

export type IosSimulatorViewerProps = {
  /** Cache key used to keep the live viewer iframe alive across session switches. */
  cacheKey?: string;
  viewerUrl: string;
  /** Exact origin of `viewerUrl`, already checked not to be the app's own. */
  viewerOrigin: string;
  operationId: string;
  title: string;
  hardware: IosSimulatorHardware;
  turns: IosSimulatorQuarterTurns;
  bezel: boolean;
  /** Mobile keeps the hardware upright while the guest interface changes orientation. */
  rotateWithDevice?: boolean;
  /** The panel is on screen. Combined with the document's own visibility. */
  visible: boolean;
  /** True when the viewer stream has already painted a frame (e.g. resumed from cache). */
  alreadyReady?: boolean;
  onStateChange: (
    state: IosSimulatorViewerState,
    diagnostics?: IosSimulatorViewerDiagnostics | null
  ) => void;
  /** The stream's shape changed, e.g. after the device turned. */
  onRotationChange?: (turns: IosSimulatorQuarterTurns) => void;
  onFullscreenChange?: (fullscreen: boolean) => void;
  onPressButton?: (button: IosSimulatorButtonName) => void;
  isPressAvailable?: (button: IosSimulatorButtonName) => boolean;
  buttonLabel: (button: IosSimulatorHardwareButton) => string;
};

function useDocumentVisible(ownerDocument?: Document | null): boolean {
  const doc = ownerDocument ?? (typeof document !== 'undefined' ? document : null);
  const [visible, setVisible] = useState(() => !doc || doc.visibilityState !== 'hidden');
  useEffect(() => {
    if (!doc) return undefined;
    const update = () => setVisible(doc.visibilityState !== 'hidden');
    update();
    doc.addEventListener('visibilitychange', update);
    return () => doc.removeEventListener('visibilitychange', update);
  }, [doc]);
  return visible;
}

/**
 * The simulator's screen inside its device, fitted whole inside the panel. The
 * page inside is the machine's dedicated viewer, which draws frames and forwards
 * input itself; this frame sizes it and runs the handshake.
 *
 * After each load the panel sends `init` to the frame's exact origin, and from
 * then on accepts `state` and `capture-result` only from that frame's window,
 * that origin and that operation. Switching conversations or side-panel tabs
 * keeps the live stream alive in memory (via atomic `moveBefore` parking when
 * supported) until explicitly stopped or the browser document itself hides.
 */
export const IosSimulatorViewer = forwardRef<IosSimulatorViewerHandle, IosSimulatorViewerProps>(
  function IosSimulatorViewer(
    {
      cacheKey,
      viewerUrl,
      viewerOrigin,
      operationId,
      title,
      hardware,
      turns,
      bezel,
      rotateWithDevice = true,
      visible,
      alreadyReady = false,
      onStateChange,
      onRotationChange,
      onFullscreenChange,
      onPressButton,
      isPressAvailable,
      buttonLabel,
    },
    ref
  ) {
    const popupWindow = usePopupWindow();
    const ownerWindow =
      popupWindow?.ownerWindow ?? (typeof window !== 'undefined' ? window : null);
    const ownerDocument =
      popupWindow?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
    const useCachedFrame = Boolean(cacheKey) && supportsStatePreservingMove();
    const stageRef = useRef<HTMLDivElement>(null);
    const hostRef = useRef<HTMLDivElement>(null);
    const frameRef = useRef<HTMLIFrameElement | null>(null);
    const cachedEntryRef = useRef<DevicePreviewFrameEntry | null>(null);
    const parentPort = useRef<MessagePort | null>(null);
    const receivePort = useRef<(event: MessageEvent) => void>(() => {});
    const [loaded, setLoaded] = useState(false);
    const loadedRef = useRef(false);
    loadedRef.current = loaded;
    const [exterior, setExterior] = useState<{
      geometry: IosSimulatorExterior;
      imageUrl: string;
    }>();
    const exteriorUrl = useRef<string | undefined>(undefined);
    const [screenAspect, setScreenAspect] = useState<number | null>(null);
    const [fullscreen, setFullscreen] = useState(false);
    const firstFrameTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const sentVisibleRef = useRef<boolean | null>(null);
    const documentVisible = useDocumentVisible(ownerDocument);
    const documentVisibleRef = useRef(documentVisible);
    documentVisibleRef.current = documentVisible;
    // Interactive controls & capture require the panel to be on screen AND the document visible.
    const interactiveVisible = visible && documentVisible;
    const interactiveVisibleRef = useRef(interactiveVisible);
    interactiveVisibleRef.current = interactiveVisible;
    const alreadyReadyRef = useRef(alreadyReady);
    alreadyReadyRef.current = alreadyReady;
    const onStateChangeRef = useRef(onStateChange);
    onStateChangeRef.current = onStateChange;
    const onRotationChangeRef = useRef(onRotationChange);
    onRotationChangeRef.current = onRotationChange;
    const onFullscreenChangeRef = useRef(onFullscreenChange);
    onFullscreenChangeRef.current = onFullscreenChange;

    const pendingReplies = useRef(new Set<() => void>());
    const controlPending = useRef(false);

    const handleLoad = useCallback(() => {
      for (const cancel of [...pendingReplies.current]) cancel();
      const targetVisible = documentVisibleRef.current;
      sentVisibleRef.current = targetVisible;
      parentPort.current?.close();
      parentPort.current = null;
      const frameWindow = frameRef.current?.contentWindow;
      if (!frameWindow) return;
      const init = {
        type: IOS_SIMULATOR_VIEWER_INIT,
        operationId,
        visible: targetVisible,
        rotateWithDevice,
      };
      // file:// and detached about:blank companion windows use an explicit
      // MessageChannel so the viewer replies directly over the transferred port.
      const targetWindow = ownerWindow ?? window;
      if (
        targetWindow.location.protocol === 'file:' ||
        targetWindow.origin === 'null' ||
        targetWindow !== window
      ) {
        const channel = new MessageChannel();
        parentPort.current = channel.port1;
        channel.port1.onmessage = (event) => {
          if (parentPort.current === channel.port1) receivePort.current(event);
        };
        frameWindow.postMessage(init, viewerOrigin, [channel.port2]);
      } else frameWindow.postMessage(init, viewerOrigin);
      loadedRef.current = true;
      if (cachedEntryRef.current) {
        cachedEntryRef.current.loaded = true;
        cachedEntryRef.current.parentPort = parentPort.current;
        cachedEntryRef.current.sentVisible = targetVisible;
      }
      setLoaded(true);
    }, [operationId, ownerWindow, rotateWithDevice, viewerOrigin]);

    const handleLoadRef = useRef(handleLoad);
    handleLoadRef.current = handleLoad;

    useLayoutEffect(() => {
      if (!useCachedFrame || !cacheKey) return undefined;
      const host = hostRef.current;
      if (!host) return undefined;
      const frameClassName = stylex.props(styles.frame).className;
      const { entry, reused } = acquireDevicePreviewFrame({
        cacheKey,
        viewerUrl,
        viewerOrigin,
        operationId,
        title,
        frameClassName,
        host,
      });
      cachedEntryRef.current = entry;
      frameRef.current = entry.iframe;
      const onFrameLoad = () => handleLoadRef.current();
      entry.iframe.addEventListener('load', onFrameLoad);
      if (reused) {
        parentPort.current = entry.parentPort;
        if (entry.parentPort) {
          const port = entry.parentPort;
          port.onmessage = (event) => {
            if (parentPort.current === port) receivePort.current(event);
          };
        }
        sentVisibleRef.current = entry.sentVisible;
        loadedRef.current = true;
        setLoaded(true);
        if (entry.screenAspect !== null) setScreenAspect(entry.screenAspect);
        if (entry.exterior) {
          exteriorUrl.current = entry.exterior.imageUrl;
          setExterior(entry.exterior);
        }
      } else {
        parentPort.current = null;
        sentVisibleRef.current = null;
        loadedRef.current = false;
        setLoaded(false);
        setScreenAspect(null);
        setExterior(undefined);
        exteriorUrl.current = undefined;
      }

      return () => {
        entry.iframe.removeEventListener('load', onFrameLoad);
        for (const cancel of [...pendingReplies.current]) cancel();
        entry.parentPort = parentPort.current;
        entry.sentVisible = sentVisibleRef.current;
        entry.loaded = loadedRef.current;
        const parked = releaseDevicePreviewFrame(cacheKey, entry.iframe);
        if (!parked) {
          parentPort.current?.close();
          if (exteriorUrl.current) URL.revokeObjectURL(exteriorUrl.current);
        }
        parentPort.current = null;
        exteriorUrl.current = undefined;
        cachedEntryRef.current = null;
        frameRef.current = null;
        loadedRef.current = false;
      };
    }, [cacheKey, operationId, title, useCachedFrame, viewerOrigin, viewerUrl]);

    useEffect(
      () => () => {
        if (useCachedFrame) return;
        if (exteriorUrl.current) URL.revokeObjectURL(exteriorUrl.current);
        exteriorUrl.current = undefined;
      },
      [operationId, useCachedFrame, viewerUrl]
    );

    useEffect(() => {
      const receive = (event: MessageEvent) => {
        if (
          event.data?.type === 'lody:ios-simulator:exterior' &&
          event.data.operationId === operationId
        ) {
          const parsed = IosSimulatorExteriorSchema.safeParse(event.data.geometry);
          const png: unknown = event.data.png;
          if (
            !parsed.success ||
            !(png instanceof ArrayBuffer) ||
            png.byteLength > IOS_SIMULATOR_BEZEL_MAX_BYTES ||
            png.byteLength < 8
          )
            return;
          if (!isIosSimulatorBezelPng(new Uint8Array(png), parsed.data)) return;
          if (exteriorUrl.current) URL.revokeObjectURL(exteriorUrl.current);
          const imageUrl = URL.createObjectURL(new Blob([png], { type: 'image/png' }));
          exteriorUrl.current = imageUrl;
          const nextExterior = { geometry: parsed.data, imageUrl };
          if (cachedEntryRef.current) cachedEntryRef.current.exterior = nextExterior;
          setExterior(nextExterior);
          return;
        }
        const state = parseIosSimulatorViewerState(event.data, operationId);
        if (!state) return;
        if (state !== 'connecting') clearTimeout(firstFrameTimer.current);
        const { width, height } = event.data;
        if (
          state === 'ready' &&
          Number.isInteger(width) &&
          Number.isInteger(height) &&
          width > 0 &&
          height > 0 &&
          width <= 16384 &&
          height <= 16384
        ) {
          const aspect = width / height;
          if (cachedEntryRef.current) cachedEntryRef.current.screenAspect = aspect;
          setScreenAspect(aspect);
          const rotation: unknown = event.data.rotation;
          if (rotation === 0 || rotation === 90 || rotation === 180 || rotation === 270) {
            onRotationChangeRef.current?.(
              rotation === 90 ? 1 : rotation === 180 ? 2 : rotation === 270 ? 3 : 0
            );
          }
        }
        onStateChangeRef.current(state, parseIosSimulatorViewerDiagnostics(event.data));
      };
      receivePort.current = receive;
      const receiveWindow = (event: MessageEvent) => {
        if (
          parentPort.current ||
          event.source !== frameRef.current?.contentWindow ||
          event.origin !== viewerOrigin
        )
          return;
        receive(event);
      };
      const targetWindow = ownerWindow ?? window;
      targetWindow.addEventListener('message', receiveWindow);
      return () => {
        receivePort.current = () => {};
        targetWindow.removeEventListener('message', receiveWindow);
      };
    }, [operationId, ownerWindow, viewerOrigin]);

    // A failed iframe navigation may never send a state. Offer Restore instead of
    // leaving a blank screen indefinitely, unless a resumed cached stream is
    // already ready on screen.
    useEffect(() => {
      if (!interactiveVisible || alreadyReadyRef.current) return undefined;
      firstFrameTimer.current = setTimeout(() => onStateChangeRef.current('error'), 25_000);
      return () => clearTimeout(firstFrameTimer.current);
    }, [interactiveVisible, viewerUrl, operationId]);

    // A new address is a new document: it has to be greeted again.
    const previousViewerUrlRef = useRef(viewerUrl);
    useEffect(() => {
      if (previousViewerUrlRef.current === viewerUrl) return;
      previousViewerUrlRef.current = viewerUrl;
      if (useCachedFrame) return;
      setLoaded(false);
      setScreenAspect(null);
      setExterior(undefined);
    }, [useCachedFrame, viewerUrl]);

    // Keep the stream connected while switching conversations or side-panel tabs
    // inside the app; only pause/resume the viewer when the browser/app document
    // itself becomes hidden or visible again.
    useEffect(() => {
      if (!loaded || sentVisibleRef.current === documentVisible) return;
      sentVisibleRef.current = documentVisible;
      if (cachedEntryRef.current) cachedEntryRef.current.sentVisible = documentVisible;
      const message = {
        type: IOS_SIMULATOR_VIEWER_VISIBILITY,
        operationId,
        visible: documentVisible,
      };
      if (parentPort.current) parentPort.current.postMessage(message);
      else frameRef.current?.contentWindow?.postMessage(message, viewerOrigin);
    }, [documentVisible, loaded, operationId, viewerOrigin]);

    useEffect(() => {
      if (!ownerDocument) return undefined;
      const update = () => {
        const next =
          Boolean(stageRef.current) && ownerDocument.fullscreenElement === stageRef.current;
        setFullscreen(next);
        onFullscreenChangeRef.current?.(next);
      };
      ownerDocument.addEventListener('fullscreenchange', update);
      return () => ownerDocument.removeEventListener('fullscreenchange', update);
    }, [ownerDocument]);

    useEffect(
      () => () => {
        if (useCachedFrame) return;
        for (const cancel of [...pendingReplies.current]) cancel();
        parentPort.current?.close();
        parentPort.current = null;
        loadedRef.current = false;
      },
      [operationId, useCachedFrame, viewerOrigin, viewerUrl]
    );

    const requestReply = useCallback(
      <Result,>(
        type: string,
        payload: Record<string, unknown>,
        parse: (data: unknown, operation: string, request: string) => Result | null,
        unavailable: Result,
        timeoutResult: Result,
        timeoutMs: number
      ) =>
        new Promise<Result>((resolve) => {
          const frameWindow = frameRef.current?.contentWindow;
          if (!frameWindow || !loadedRef.current || !interactiveVisibleRef.current) {
            resolve(unavailable);
            return;
          }
          const port = parentPort.current;
          const requestId = crypto.randomUUID();
          let timer: ReturnType<typeof setTimeout> | undefined;
          let settled = false;
          const receive = (event: MessageEvent) => {
            if (
              port
                ? parentPort.current !== port
                : event.source !== frameWindow || event.origin !== viewerOrigin
            )
              return;
            const result = parse(event.data, operationId, requestId);
            if (result !== null) finish(result);
          };
          const finish = (result: Result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (port) port.removeEventListener('message', receive);
            else ownerWindow?.removeEventListener('message', receive);
            pendingReplies.current.delete(cancel);
            resolve(result);
          };
          const cancel = () => finish(unavailable);
          pendingReplies.current.add(cancel);
          timer = setTimeout(() => finish(timeoutResult), timeoutMs);
          if (port) port.addEventListener('message', receive);
          else ownerWindow?.addEventListener('message', receive);
          try {
            const message = { type, operationId, requestId, ...payload };
            if (port) port.postMessage(message);
            else frameWindow.postMessage(message, viewerOrigin);
          } catch {
            finish(unavailable);
          }
        }),
      [operationId, ownerWindow, viewerOrigin]
    );

    const capture = useCallback(
      () =>
        requestReply<IosSimulatorCaptureResult>(
          IOS_SIMULATOR_VIEWER_CAPTURE,
          {},
          parseIosSimulatorCaptureResult,
          { ok: false, error: 'unavailable' },
          { ok: false, error: 'timeout' },
          IOS_SIMULATOR_CAPTURE_TIMEOUT_MS
        ),
      [requestReply]
    );
    const control = useCallback(
      async (value: IosSimulatorDeviceControl): Promise<IosSimulatorControlResult> => {
        if (controlPending.current) return { success: false, error: 'busy' };
        controlPending.current = true;
        try {
          return await requestReply<IosSimulatorControlResult>(
            IOS_SIMULATOR_VIEWER_CONTROL,
            { control: value },
            parseIosSimulatorControlResult,
            { success: false, error: 'unavailable' },
            { success: false, error: 'timeout' },
            IOS_SIMULATOR_CONTROL_TIMEOUT_MS
          );
        } finally {
          controlPending.current = false;
        }
      },
      [requestReply]
    );

    useImperativeHandle(
      ref,
      () => ({
        capture,
        control,
        toggleFullscreen: () => {
          const stage = stageRef.current;
          if (!stage || !ownerDocument) return;
          if (ownerDocument.fullscreenElement === stage) void ownerDocument.exitFullscreen();
          else void stage.requestFullscreen?.();
        },
      }),
      [capture, control, ownerDocument]
    );

    return (
      <IosSimulatorDeviceFrame
        ref={stageRef}
        hardware={hardware}
        exterior={exterior}
        screenAspect={screenAspect ?? getIosSimulatorAspectRatio(hardware.family)}
        turns={rotateWithDevice ? turns : 0}
        bezel={bezel && !!exterior}
        fullscreen={fullscreen}
        onPress={onPressButton}
        isPressAvailable={isPressAvailable}
        buttonLabel={buttonLabel}
      >
        {useCachedFrame ? (
          <div ref={hostRef} {...stylex.props(styles.frameHost)} />
        ) : (
          <iframe
            ref={frameRef}
            {...stylex.props(styles.frame)}
            src={viewerUrl}
            title={title}
            draggable={false}
            referrerPolicy="no-referrer"
            // The handshake names the viewer's exact origin, so the frame keeps it.
            // That is safe only because `getIosSimulatorViewerOrigin` rejects a
            // viewer on the app's own origin; everything else stays sandboxed.
            // oxlint-disable-next-line react/iframe-missing-sandbox
            sandbox="allow-scripts allow-same-origin"
            onLoad={handleLoad}
          />
        )}
      </IosSimulatorDeviceFrame>
    );
  }
);
