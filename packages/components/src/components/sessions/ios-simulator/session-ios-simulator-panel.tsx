import { DevicePreviewPlatformContext } from './device-preview-platform';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import {
  machineSupportsIosSimulatorControls,
  machineSupportsIosSimulatorShutdown,
  machineSupportsAndroidEmulatorProtocol,
  machineSupportsAndroidEmulatorQuality,
  machineSupportsAndroidEmulatorShutdown,
  type AndroidEmulatorQuality,
  machineSupportsIosSimulatorExterior,
  IosSimulatorExteriorAssetSchema,
  isIosSimulatorBezelPng,
  type IosSimulatorExterior,
  type IosSimulatorCommand,
  type DevicePreviewControl as IosSimulatorDeviceControl,
  type IosSimulatorResponse,
  type SessionMeta,
} from '@lody/shared';
import { activeWorkspaceRuntimeAtom, userAtom } from '@/atoms';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import { machineOnlineStatusAtomFamily } from '@/atoms/presence';
import { writeTextToClipboard } from '@/lib/clipboard';
import { saveBytesAsFile } from '@/lib/download-file';
import {
  getIosSimulatorScreenshotFileName,
  type IosSimulatorCaptureError,
} from '@/lib/ios-simulator/ios-simulator-controls';
import {
  getIosSimulatorControlAvailability,
  getIosSimulatorHardware,
  type IosSimulatorControlId,
  type IosSimulatorQuarterTurns,
} from '@/lib/ios-simulator/ios-simulator-hardware';
import { toast } from '@/lib/toast';
import {
  androidEmulatorResponseForPanel,
  IOS_SIMULATOR_PREPARING_MAX_POLLS,
  IOS_SIMULATOR_PREPARING_POLL_MS,
  buildIosSimulatorDiagnostics,
  getIosSimulatorOperationId,
  getIosSimulatorPanelAvailability,
  getIosSimulatorStatusUdid,
  readIosSimulatorSelectedDevice,
  resolveIosSimulatorSelection,
  toIosSimulatorCatalog,
  toIosSimulatorPanelStatus,
  writeIosSimulatorSelectedDevice,
  type IosSimulatorPreferenceScope,
} from '@/lib/ios-simulator/ios-simulator-model';
import type {
  IosSimulatorDeviceEntry,
  IosSimulatorPanelStatus,
  IosSimulatorViewerState,
  IosSimulatorViewerDiagnostics,
} from '@/lib/ios-simulator/ios-simulator-types';
import type { IosSimulatorPendingAction } from './ios-simulator-connection-status';
import type { IosSimulatorScreenshotTarget, IosSimulatorViewMode } from './ios-simulator-controls';
import { IosSimulatorInputDialog, type IosSimulatorInputKind } from './ios-simulator-input-dialog';
import {
  clearDevicePreviewFrame,
  devicePreviewCacheKey,
  readDevicePreviewSnapshot,
  rememberDevicePreviewSnapshot,
} from './device-preview-cache';
import type { IosSimulatorViewerHandle } from './ios-simulator-viewer';
import {
  IosSimulatorPanelView,
  type IosSimulatorCatalogState,
  type IosSimulatorPanelBlocker,
} from './ios-simulator-panel-view';

type SessionIosSimulatorPanelProps = {
  platform?: 'ios' | 'android';
  session: Pick<SessionMeta, 'id' | 'machineId'>;
  /** Optional per-tab instance identifier when multiple device panels are open. */
  instanceId?: string;
  /**
   * Whether initial mount should attach to an existing session-level operation
   * without an explicit operationId (true for the primary/legacy tab, false for
   * additional multi-instance tabs so they open cleanly to the device picker).
   */
  autoAttachExisting?: boolean;
  /** Reports a dynamic device label (e.g. "iPhone 16 Pro · iOS 18") for the tab pill. */
  onTabLabelChange?: (label: string | null) => void;
  /** On screen: the only state in which it polls; the viewer is told otherwise. */
  active?: boolean;
  leadingSlot?: ReactNode;
  /** `menu` on mobile: every simulator control lives in one More menu. */
  controlsLayout?: 'toolbar' | 'menu';
  /**
   * Adds a screenshot to the current Session's composer as an attachment.
   * Returns false when there is no composer to take it. Never sends.
   */
  onAttachScreenshot?: (file: File) => boolean;
};

const controlIdOf = (control: IosSimulatorDeviceControl): IosSimulatorControlId => {
  switch (control.kind) {
    case 'button':
      return control.button;
    case 'rotate':
      return control.direction === 'left' ? 'rotate-left' : 'rotate-right';
    default:
      return control.kind;
  }
};

const IDLE: IosSimulatorPanelStatus = { phase: 'idle' };

const appOrigin = (): string => (typeof window === 'undefined' ? '' : window.location.origin);

/**
 * The iOS Simulator side panel for one Session. Its state is its own — never
 * the Browser's — and it is keyed by Session and machine so nothing carries
 * across an in-place switch. Unmounting never stops a preview: panel mount is
 * not preview ownership.
 */
export function SessionDevicePreviewPanel(props: SessionIosSimulatorPanelProps) {
  const user = useAtomValue(userAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const instanceSuffix =
    props.instanceId &&
    props.instanceId !== 'ios-simulator' &&
    props.instanceId !== 'android-emulator'
      ? `:${props.instanceId}`
      : '';
  return (
    <DevicePreviewPlatformContext.Provider value={props.platform ?? 'ios'}>
      <SessionIosSimulatorPanelController
        key={`${props.platform ?? 'ios'}:${user?.id}:${runtime?.workspaceId}:${props.session.id}:${props.session.machineId}${instanceSuffix}`}
        {...props}
      />
    </DevicePreviewPlatformContext.Provider>
  );
}

function SessionIosSimulatorPanelController({
  session,
  platform = 'ios',
  instanceId,
  autoAttachExisting = true,
  onTabLabelChange,
  active = true,
  leadingSlot,
  controlsLayout = 'toolbar',
  onAttachScreenshot,
}: SessionIosSimulatorPanelProps) {
  const { t } = useTranslation();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const user = useAtomValue(userAtom);
  const machine = useAtomValue(getMachineMetaByIdAtomFamily(session.machineId));
  const machineOnline = useAtomValue(machineOnlineStatusAtomFamily(session.machineId));
  const localMachineId = useAtomValue(localMachineIdAtom);
  const isLocalMachine = localMachineId === session.machineId;
  const availability =
    platform === 'android'
      ? machineSupportsAndroidEmulatorProtocol(machine)
        ? 'available'
        : 'upgrade-required'
      : getIosSimulatorPanelAvailability(machine, runtime?.contentMode);
  // Same-machine Electron talks to the local daemon directly, so cloud presence
  // going offline does not cut it off.
  const blocker: IosSimulatorPanelBlocker | null =
    availability === 'upgrade-required'
      ? 'upgrade-required'
      : machineOnline === 'offline' && !isLocalMachine
        ? 'offline'
        : null;

  const preferenceScope = useMemo<IosSimulatorPreferenceScope | null>(
    () =>
      runtime
        ? {
            accountId: user?.id,
            workspaceId: runtime.workspaceId,
            machineId: session.machineId,
            sessionId:
              instanceId && instanceId !== 'ios-simulator' && instanceId !== 'android-emulator'
                ? `${platform}:${session.id}:${instanceId}`
                : platform === 'android'
                  ? `android:${session.id}`
                  : session.id,
          }
        : null,
    [instanceId, platform, runtime, session.id, session.machineId, user?.id]
  );

  const cacheKey = useMemo(
    () =>
      devicePreviewCacheKey({
        platform,
        userId: user?.id,
        workspaceId: runtime?.workspaceId,
        sessionId: session.id,
        machineId: session.machineId,
        instanceId,
      }),
    [instanceId, platform, runtime?.workspaceId, session.id, session.machineId, user?.id]
  );
  const [initialSnapshot] = useState(() => readDevicePreviewSnapshot(cacheKey));
  const defaultQuality: AndroidEmulatorQuality = isLocalMachine ? 'clear' : 'balanced';
  const supportsQuality = platform === 'android' && machineSupportsAndroidEmulatorQuality(machine);
  const [catalog, setCatalog] = useState<IosSimulatorCatalogState>(
    () => initialSnapshot?.catalog ?? { phase: 'loading' }
  );
  const [refreshing, setRefreshing] = useState(false);
  const [status, setStatus] = useState<IosSimulatorPanelStatus>(
    () => initialSnapshot?.status ?? IDLE
  );
  const statusRef = useRef(status);
  statusRef.current = status;
  const [viewerState, setViewerState] = useState<IosSimulatorViewerState | null>(
    () => initialSnapshot?.viewerState ?? null
  );
  const [viewerDiagnostics, setViewerDiagnostics] = useState<IosSimulatorViewerDiagnostics | null>(
    () => initialSnapshot?.viewerDiagnostics ?? null
  );
  const [viewerReloadKey, setViewerReloadKey] = useState(0);
  const [pendingAction, setPendingAction] = useState<IosSimulatorPendingAction>(null);
  const [bootExpected, setBootExpected] = useState(false);
  const [chosenUdid, setChosenUdid] = useState<string | null>(
    () => initialSnapshot?.chosenUdid ?? null
  );
  const [preferredUdid] = useState(() => readIosSimulatorSelectedDevice(preferenceScope));

  // Every status read takes a ticket; an answer to an older ticket is stale.
  // Actions bump it too, so a poll that raced an action loses to it.
  const statusEpoch = useRef(0);
  const actionEpoch = useRef(0);
  const catalogEpoch = useRef(0);

  const requesterUserId = user?.id ?? null;
  const request = useCallback(
    async (
      command: IosSimulatorCommand,
      requestedQuality: AndroidEmulatorQuality = defaultQuality
    ): Promise<IosSimulatorResponse | null> => {
      if (!runtime || !requesterUserId) return null;
      if (platform === 'android') {
        if (command.action === 'exterior') return null;
        const result = await runtime.requestAndroidEmulatorControl({
          machineId: session.machineId,
          sessionId: session.id,
          requestedByUserId: requesterUserId,
          command:
            command.action === 'start'
              ? {
                  action: 'start',
                  id: command.udid,
                  ...(supportsQuality ? { quality: requestedQuality } : {}),
                }
              : command,
        });
        return androidEmulatorResponseForPanel(result);
      }
      return runtime.requestIosSimulatorControl({
        machineId: session.machineId,
        sessionId: session.id,
        requestedByUserId: requesterUserId,
        command,
        timeoutMs: command.action === 'exterior' ? 45000 : undefined,
      });
    },
    [
      defaultQuality,
      platform,
      requesterUserId,
      runtime,
      session.id,
      session.machineId,
      supportsQuality,
    ]
  );

  const refreshCatalog = useCallback(async () => {
    const epoch = ++catalogEpoch.current;
    setRefreshing(true);
    try {
      const response = await request({ action: 'list' });
      if (!response || epoch !== catalogEpoch.current) return;
      setCatalog(
        response.success
          ? { phase: 'ready', ...toIosSimulatorCatalog(response.devices ?? []) }
          : {
              phase: 'error',
              error: { code: response.error ?? 'failed', message: response.message },
            }
      );
    } finally {
      if (epoch === catalogEpoch.current) setRefreshing(false);
    }
  }, [request]);

  const refreshStatus = useCallback(
    async (operationId?: string) => {
      const epoch = ++statusEpoch.current;
      const current = statusRef.current;
      // Recovery discovers the session's current operation, including agent starts.
      // Only preparation polls bind the operation already on screen.
      const response = await request({ action: 'status', operationId });
      if (!response || epoch !== statusEpoch.current) return;
      // A status read that did not reach the machine keeps what is on screen;
      // only an authoritative answer changes the preview's phase.
      if (!response.success && response.error === 'failed') return;
      if (
        !operationId &&
        response.success &&
        response.preview &&
        response.preview.operationId !== getIosSimulatorOperationId(current)
      ) {
        // An external replacement supersedes the prior operation's device choice.
        setChosenUdid(null);
      }
      setStatus(
        toIosSimulatorPanelStatus(response, {
          udid: getIosSimulatorStatusUdid(current) ?? undefined,
          appOrigin: appOrigin(),
        })
      );
    },
    [request]
  );

  const connected = Boolean(runtime && requesterUserId);
  const live = active && availability !== 'hidden' && blocker === null && connected;
  const loadedRef = useRef(initialSnapshot?.catalog.phase === 'ready');
  useEffect(() => {
    if (!live) return;
    if (!loadedRef.current) {
      loadedRef.current = true;
      void refreshCatalog();
    }
    if (autoAttachExisting) {
      void refreshStatus();
    } else {
      const boundOperationId = getIosSimulatorOperationId(statusRef.current);
      if (boundOperationId) {
        void refreshStatus(boundOperationId);
      }
    }
  }, [autoAttachExisting, live, refreshCatalog, refreshStatus]);

  // Preparing is polled, and only so long. Polls count per operation.
  const operationId = getIosSimulatorOperationId(status);
  // Re-arms the poll even when an answer leaves the status unchanged.
  const [pollTick, setPollTick] = useState(0);
  const pollCount = useRef<{ operationId: string | null; count: number }>({
    operationId: null,
    count: 0,
  });
  const polling =
    live && pendingAction === null && status.phase === 'preparing' && operationId !== null;
  useEffect(() => {
    if (!polling || !operationId) return undefined;
    if (pollCount.current.operationId !== operationId) {
      pollCount.current = { operationId, count: 0 };
    }
    if (pollCount.current.count >= IOS_SIMULATOR_PREPARING_MAX_POLLS) {
      statusEpoch.current += 1;
      setStatus((current) =>
        current.phase === 'preparing' && current.operationId === operationId
          ? { phase: 'failed', udid: current.udid, operationId, error: { code: 'timeout' } }
          : current
      );
      return undefined;
    }
    const timer = setTimeout(() => {
      pollCount.current.count += 1;
      void refreshStatus(operationId).finally(() => setPollTick((tick) => tick + 1));
    }, IOS_SIMULATOR_PREPARING_POLL_MS);
    return () => clearTimeout(timer);
  }, [operationId, pollTick, polling, refreshStatus]);

  // Only a genuinely new operation resets viewer state; resuming a cached
  // operation keeps its live viewer state and orientation intact.
  const previousOperationIdRef = useRef<string | null>(operationId);
  useEffect(() => {
    if (previousOperationIdRef.current === operationId) return;
    previousOperationIdRef.current = operationId;
    setViewerState(null);
    setViewerDiagnostics(null);
    setTurns(0);
    controlTicket.current = null;
    setPendingControl(null);
  }, [operationId]);

  // Any non-ready phase (explicit stop, close, failure, or idle) tears down a
  // parked viewer frame so stopped previews never linger in memory.
  useEffect(() => {
    if (status.phase !== 'ready') {
      clearDevicePreviewFrame(cacheKey);
    }
  }, [cacheKey, status.phase]);

  // A preview that settles changes what the list says (booted, held by us).
  const previousPhase = useRef(status.phase);
  useEffect(() => {
    const was = previousPhase.current;
    previousPhase.current = status.phase;
    if (was === 'preparing' && status.phase !== 'preparing' && live) void refreshCatalog();
  }, [live, refreshCatalog, status.phase]);

  const devices = useMemo(() => (catalog.phase === 'ready' ? catalog.devices : []), [catalog]);
  const selectedUdid = resolveIosSimulatorSelection(devices, {
    chosenUdid,
    preferredUdid,
    status,
  });

  const activeDeviceLabel = useMemo(() => {
    const activeUdid = getIosSimulatorStatusUdid(status);
    if (!activeUdid) return null;
    const device = devices.find((candidate) => candidate.udid === activeUdid);
    if (!device) return null;
    const runtimeName =
      catalog.phase === 'ready'
        ? catalog.runtimes.find((runtime) => runtime.key === device.runtimeKey)?.name
        : undefined;
    return runtimeName ? `${device.name} (${runtimeName})` : device.name;
  }, [catalog, devices, status]);

  useEffect(() => {
    onTabLabelChange?.(activeDeviceLabel);
  }, [activeDeviceLabel, onTabLabelChange]);

  const [deviceExterior, setDeviceExterior] = useState<{
    udid: string;
    geometry: IosSimulatorExterior;
    imageUrl: string;
  }>();
  const exteriorUdid = selectedUdid;
  const supportsExterior = platform === 'ios' && machineSupportsIosSimulatorExterior(machine);
  const supportsShutdown =
    platform === 'android'
      ? machineSupportsAndroidEmulatorShutdown(machine)
      : machineSupportsIosSimulatorShutdown(machine);
  useEffect(() => {
    if (!live || !exteriorUdid || !supportsExterior) return undefined;
    let cancelled = false;
    let imageUrl: string | undefined;
    void request({ action: 'exterior', udid: exteriorUdid })
      .then((response) => {
        if (cancelled || !response?.success) return;
        const parsed = IosSimulatorExteriorAssetSchema.safeParse(response.exterior);
        if (!parsed.success) return;
        const bytes = Uint8Array.from(atob(parsed.data.pngBase64), (char) => char.charCodeAt(0));
        if (!isIosSimulatorBezelPng(bytes, parsed.data.geometry)) return;
        imageUrl = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
        setDeviceExterior({ udid: exteriorUdid, geometry: parsed.data.geometry, imageUrl });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      if (imageUrl) URL.revokeObjectURL(imageUrl);
      setDeviceExterior(undefined);
    };
  }, [exteriorUdid, live, request, supportsExterior]);

  const handleSelectDevice = useCallback(
    (udid: string) => {
      setChosenUdid(udid);
      writeIosSimulatorSelectedDevice(preferenceScope, udid);
    },
    [preferenceScope]
  );

  const runAction = useCallback(
    async (
      kind: Exclude<IosSimulatorPendingAction, null>,
      udid: string | undefined,
      command: IosSimulatorCommand,
      requestedQuality: AndroidEmulatorQuality = defaultQuality
    ) => {
      // Only a newer action supersedes this one. A poll never does: it would
      // drop the answer and leave the action pending forever.
      const actionId = ++actionEpoch.current;
      statusEpoch.current += 1;
      setPendingAction(kind);
      try {
        const response = await request(command, requestedQuality);
        if (!response || actionId !== actionEpoch.current) return;
        // Polls issued before this answer are older than it.
        statusEpoch.current += 1;
        setStatus(
          command.action === 'stop' && response.success
            ? IDLE
            : toIosSimulatorPanelStatus(response, { udid, appOrigin: appOrigin() })
        );
      } finally {
        if (actionId === actionEpoch.current) setPendingAction(null);
        void refreshCatalog();
      }
    },
    [defaultQuality, refreshCatalog, request]
  );

  const startPreview = useCallback(
    (device: IosSimulatorDeviceEntry) => {
      const previousOpId = getIosSimulatorOperationId(statusRef.current);
      const previousUdid = getIosSimulatorStatusUdid(statusRef.current);
      setBootExpected(device.state !== 'booted' && device.state !== 'booting');
      handleSelectDevice(device.udid);
      setStatus({ phase: 'preparing', udid: device.udid, stage: 'preparing' });
      void (async () => {
        if (previousOpId && previousUdid && previousUdid !== device.udid) {
          await request({ action: 'stop', operationId: previousOpId }).catch(() => {});
        }
        await runAction('start', device.udid, { action: 'start', udid: device.udid });
      })();
    },
    [handleSelectDevice, request, runAction]
  );

  const statusUdid = getIosSimulatorStatusUdid(status) ?? undefined;
  const changeQuality = useCallback(
    (next: AndroidEmulatorQuality) => {
      if (!supportsQuality || pendingAction || status.phase !== 'ready' || !statusUdid) return;
      setBootExpected(false);
      setStatus({ phase: 'preparing', udid: statusUdid, stage: 'connecting' });
      void runAction('start', statusUdid, { action: 'start', udid: statusUdid }, next);
    },
    [supportsQuality, pendingAction, status.phase, statusUdid, runAction]
  );

  const stopOperation = useCallback(
    (kind: 'cancel' | 'stop', options?: { shutdownDevice?: boolean }) => {
      if (!operationId) return;
      const shutdownDevice = options?.shutdownDevice === true && supportsShutdown;
      void runAction(kind, statusUdid, {
        action: 'stop',
        operationId,
        ...(shutdownDevice ? { shutdownDevice: true } : {}),
      });
    },
    [operationId, runAction, statusUdid, supportsShutdown]
  );

  const startAgain = useCallback(
    (udid: string) => {
      const device = devices.find((candidate) => candidate.udid === udid);
      if (device) {
        startPreview(device);
        return;
      }
      setBootExpected(false);
      void runAction('start', udid, { action: 'start', udid });
    },
    [devices, runAction, startPreview]
  );

  const handleRestore = useCallback(() => {
    clearDevicePreviewFrame(cacheKey);
    if (status.phase === 'ready') {
      // The stream dropped but the preview may still stand: reload the viewer
      // page and ask the machine where things are.
      setViewerState(null);
      setViewerDiagnostics(null);
      setViewerReloadKey((key) => key + 1);
      void refreshStatus();
      return;
    }
    if (statusUdid) startAgain(statusUdid);
  }, [cacheKey, refreshStatus, startAgain, status.phase, statusUdid]);

  const handleRetry = useCallback(() => {
    if (statusUdid) {
      startAgain(statusUdid);
      return;
    }
    void refreshCatalog();
    void refreshStatus();
  }, [refreshCatalog, refreshStatus, startAgain, statusUdid]);

  const handleViewerStateChange = useCallback(
    (next: IosSimulatorViewerState, diagnostics?: IosSimulatorViewerDiagnostics | null) => {
      setViewerState(next);
      if (diagnostics !== undefined) setViewerDiagnostics(diagnostics);
      // A dropped stream may mean the preview itself ended; ask once.
      if (next === 'disconnected' || next === 'error') void refreshStatus();
    },
    [refreshStatus]
  );

  const handlePickerOpenChange = useCallback(
    (open: boolean) => {
      if (open && live) void refreshCatalog();
    },
    [live, refreshCatalog]
  );

  // Native controls, screenshots and the view. All of it acts on this Session's
  // ready preview, through its exact operation.

  const viewerRef = useRef<IosSimulatorViewerHandle>(null);
  const [turns, setTurns] = useState<IosSimulatorQuarterTurns>(() => initialSnapshot?.turns ?? 0);
  const [viewMode, setViewMode] = useState<IosSimulatorViewMode>(
    () => initialSnapshot?.viewMode ?? (platform === 'android' ? 'screen' : 'device')
  );
  const [fullscreen, setFullscreen] = useState(false);
  const controlTicket = useRef<object | null>(null);
  const [pendingControl, setPendingControl] = useState<IosSimulatorControlId | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [inputKind, setInputKind] = useState<IosSimulatorInputKind | null>(null);
  const machineName = machine?.name ?? t('sessions.devicePreview.thisMachine', 'this machine');

  useEffect(
    () => () => {
      controlTicket.current = null;
    },
    []
  );

  useEffect(() => {
    rememberDevicePreviewSnapshot(cacheKey, {
      catalog,
      status,
      viewerState,
      viewerDiagnostics,
      chosenUdid,
      turns,
      viewMode,
    });
  }, [cacheKey, catalog, chosenUdid, status, turns, viewMode, viewerDiagnostics, viewerState]);

  const readyOperationId = status.phase === 'ready' ? status.operationId : null;
  const statusDevice = statusUdid
    ? (devices.find((candidate) => candidate.udid === statusUdid) ?? null)
    : null;
  const hardware = useMemo(
    () =>
      getIosSimulatorHardware(
        statusDevice?.family ?? 'iphone',
        statusDevice?.deviceType ?? '',
        statusDevice?.name ?? ''
      ),
    [statusDevice?.deviceType, statusDevice?.family, statusDevice?.name]
  );
  const controlsSupported =
    platform === 'android'
      ? machineSupportsAndroidEmulatorProtocol(machine)
      : machineSupportsIosSimulatorControls(machine);

  const sendControl = useCallback(
    async (control: IosSimulatorDeviceControl): Promise<boolean> => {
      const viewer = viewerRef.current;
      if (!readyOperationId || !viewer || !controlsSupported || controlTicket.current) return false;
      const ticket = {};
      controlTicket.current = ticket;
      const id = controlIdOf(control);
      setPendingControl(id);
      try {
        const response = await viewer.control(control);
        if (controlTicket.current !== ticket || viewerRef.current !== viewer) return false;
        if (response.success) return true;
        toast.error(
          response.error === 'unavailable'
            ? t(
                'sessions.iosSimulator.controls.errorUnavailable',
                'This simulator doesn’t have that control.'
              )
            : response.error === 'unsupported'
              ? t(
                  'sessions.iosSimulator.controls.errorUnsupported',
                  'Update Lody on {{machine}} to use simulator controls.',
                  { machine: machineName }
                )
              : t(
                  'sessions.iosSimulator.controls.errorFailed',
                  'The simulator didn’t respond. Try again.'
                )
        );
        return false;
      } finally {
        if (controlTicket.current === ticket) {
          controlTicket.current = null;
          setPendingControl(null);
        }
      }
    },
    [controlsSupported, machineName, readyOperationId, t]
  );

  const captureErrorMessage = useCallback(
    (error: IosSimulatorCaptureError) =>
      error === 'too-large'
        ? t(
            'sessions.iosSimulator.screenshot.tooLarge',
            'The screenshot is too large to bring over.'
          )
        : error === 'timeout'
          ? t(
              'sessions.iosSimulator.screenshot.timeout',
              'The simulator took too long to take a screenshot.'
            )
          : error === 'unavailable'
            ? t(
                'sessions.iosSimulator.screenshot.unavailable',
                'Screenshots aren’t available until the screen is showing.'
              )
            : t('sessions.iosSimulator.screenshot.failed', 'The screenshot couldn’t be taken.'),
    [t]
  );

  const takeScreenshot = useCallback(
    async (target: IosSimulatorScreenshotTarget) => {
      const viewer = viewerRef.current;
      if (!viewer) return;
      setCapturing(true);
      try {
        const result = await viewer.capture();
        if (viewerRef.current !== viewer) return;
        if (!result.ok) {
          toast.error(captureErrorMessage(result.error));
          return;
        }
        const fileName = getIosSimulatorScreenshotFileName(
          statusDevice?.name ?? 'Simulator',
          new Date()
        );
        if (target === 'save') {
          await saveBytesAsFile(fileName, new Uint8Array(result.bytes));
          return;
        }
        const file = new File([result.bytes], fileName, { type: 'image/png' });
        if (onAttachScreenshot?.(file)) {
          toast.success(
            t('sessions.iosSimulator.screenshot.attached', 'Screenshot added to your message'),
            {
              description: t(
                'sessions.iosSimulator.screenshot.attachedDetail',
                'It is sent only when you send the message.'
              ),
            }
          );
        } else {
          toast.error(
            t(
              'sessions.iosSimulator.screenshot.noComposer',
              'Open the session chat to attach a screenshot.'
            )
          );
        }
      } catch {
        toast.error(t('sessions.fileActions.downloadFailed', 'Could not download that file.'));
      } finally {
        setCapturing(false);
      }
    },
    [captureErrorMessage, onAttachScreenshot, statusDevice?.name, t]
  );

  const showingPreview = status.phase === 'ready' && statusUdid === selectedUdid;
  const controls = showingPreview
    ? {
        controlsSupported,
        unsupportedHint: t(
          'sessions.iosSimulator.controls.updateHint',
          'Update Lody on {{machine}} to use simulator controls',
          { machine: machineName }
        ),
        availability:
          platform === 'android'
            ? {
                home: true,
                back: true,
                'app-switcher': true,
                lock: false,
                'rotate-left': false,
                'rotate-right': true,
                shake: false,
                'volume-up': false,
                'volume-down': false,
                'software-keyboard': false,
                action: false,
                text: true,
                appearance: true,
                'open-url': false,
              }
            : getIosSimulatorControlAvailability(
                hardware,
                !!statusDevice && machineSupportsIosSimulatorControls(machine, 2)
              ),
        pendingControl,
        capturing,
        canAttach: Boolean(onAttachScreenshot),
        viewMode,
        fullscreen,
        canFullscreen: typeof document !== 'undefined' && document.fullscreenEnabled === true,
        onControl: (control: IosSimulatorDeviceControl) => void sendControl(control),
        onTypeText: () => setInputKind('text'),
        onOpenUrl: () => setInputKind('url'),
        onScreenshot: (target: IosSimulatorScreenshotTarget) => void takeScreenshot(target),
        onViewModeChange: setViewMode,
        onToggleFullscreen: () => viewerRef.current?.toggleFullscreen(),
      }
    : null;

  const handleCopyDiagnostics = useCallback(async () => {
    const device =
      devices.find((candidate) => candidate.udid === (statusUdid ?? selectedUdid)) ?? null;
    const runtimeEntry =
      device && catalog.phase === 'ready'
        ? (catalog.runtimes.find((candidate) => candidate.key === device.runtimeKey) ?? null)
        : null;
    const text = buildIosSimulatorDiagnostics({
      now: new Date(),
      machine: {
        os: machine?.os,
        cliVersion: machine?.cliVersion,
        online: machineOnline,
        local: isLocalMachine,
      },
      availability,
      status,
      viewerState,
      viewerDiagnostics,
      client: {
        online: navigator.onLine,
        visible: document.visibilityState === 'visible',
        webRtc: typeof RTCPeerConnection !== 'undefined',
        webCodecs: typeof VideoDecoder !== 'undefined',
      },
      device,
      runtime: runtimeEntry,
      catalog:
        catalog.phase === 'ready'
          ? { phase: 'ready', deviceCount: catalog.devices.length }
          : catalog.phase === 'error'
            ? {
                phase: 'error',
                errorCode: catalog.error.code,
                errorMessage: catalog.error.message,
              }
            : { phase: blocker ?? 'loading' },
    });
    if (await writeTextToClipboard(text)) {
      toast.success(t('sessions.iosSimulator.diagnosticsCopied', 'Diagnostics copied'));
    } else {
      toast.error(t('sessions.iosSimulator.diagnosticsCopyFailed', 'Couldn’t copy diagnostics'));
    }
  }, [
    availability,
    blocker,
    catalog,
    devices,
    isLocalMachine,
    machine?.cliVersion,
    machine?.os,
    machineOnline,
    selectedUdid,
    status,
    statusUdid,
    t,
    viewerState,
    viewerDiagnostics,
  ]);

  if (availability === 'hidden') return null;

  return (
    <>
      <IosSimulatorPanelView
        quality={supportsQuality ? { onChange: changeQuality } : undefined}
        deviceExterior={deviceExterior}
        machineName={machineName}
        blocker={blocker}
        catalog={catalog}
        refreshing={refreshing}
        selectedUdid={selectedUdid}
        status={status}
        viewerState={viewerState}
        viewerReloadKey={viewerReloadKey}
        pendingAction={pendingAction}
        bootExpected={bootExpected}
        cacheKey={cacheKey}
        active={active}
        leadingSlot={leadingSlot}
        onSelectDevice={handleSelectDevice}
        onPickerOpenChange={handlePickerOpenChange}
        onRefresh={() => {
          void refreshCatalog();
          void refreshStatus();
        }}
        onStart={startPreview}
        onCancel={() => stopOperation('cancel')}
        onStop={() => stopOperation('stop')}
        onStopAndShutdown={
          supportsShutdown ? () => stopOperation('stop', { shutdownDevice: true }) : undefined
        }
        onRestore={handleRestore}
        onRetry={handleRetry}
        onCopyDiagnostics={() => void handleCopyDiagnostics()}
        onViewerStateChange={handleViewerStateChange}
        controls={controls}
        controlsLayout={controlsLayout}
        turns={turns}
        viewerRef={viewerRef}
        onRotationChange={setTurns}
        onFullscreenChange={setFullscreen}
      />
      <IosSimulatorInputDialog
        kind={showingPreview ? inputKind : null}
        deviceName={
          statusDevice?.name ?? t('sessions.iosSimulator.connection.thisDevice', 'the simulator')
        }
        busy={pendingControl === 'text' || pendingControl === 'open-url'}
        onOpenChange={(open) => {
          if (!open) setInputKind(null);
        }}
        onSubmit={(kind, value) =>
          sendControl(
            kind === 'url' ? { kind: 'open-url', url: value } : { kind: 'text', text: value }
          )
        }
      />
    </>
  );
}

export function SessionIosSimulatorPanel(props: SessionIosSimulatorPanelProps) {
  return <SessionDevicePreviewPanel {...props} platform="ios" />;
}
