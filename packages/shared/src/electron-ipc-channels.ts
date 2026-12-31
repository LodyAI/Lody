import type {
  LocalLoroDataPlaneClientMessage,
  LocalLoroDataPlaneServerMessage,
} from './local-loro-data-plane';
import type { TerminalDataEvent, TerminalExitEvent, TerminalTitleEvent } from './terminal-protocol';
import type {
  AppServerBridgeRecoveryEvent,
  ElectronCliState,
  ElectronLoginState,
  ElectronLocalSessionControlResponseEvent,
  ElectronPublicBrowserState,
  ElectronPublicBrowserInteraction,
  ElectronPublicBrowserFocusEvent,
  ElectronStorageGuardState,
  ElectronUpdaterState,
  ElectronWindowTarget,
  PreparedWindowTarget,
  GlobalShortcutTriggeredPayload,
  SessionCompletionNotificationClickPayload,
  ElectronPowerState,
} from './electron-ipc';

export type IpcPushMap = {
  'terminal.event':
    | TerminalDataEvent
    | TerminalExitEvent
    | TerminalTitleEvent
    | { type: 'error'; code: string; message: string };
  'loro.event': LocalLoroDataPlaneServerMessage;
  'loro.status': boolean;
  'nativeWorkspaceMeta.update': import('./native-workspace-meta-ipc').NativeMetaEvent;
  'nativeWorkspaceMeta.flock': import('./native-workspace-meta-ipc').NativeFlockEvent;
  'nativeWorkspaceMeta.doc': import('./native-workspace-meta-ipc').NativeDocEvent;
  'nativeWorkspaceMeta.docPaths': import('./native-workspace-meta-ipc').NativeDocPathsEvent;
  'nativeWorkspaceMeta.fileIndex': import('./native-workspace-meta-ipc').NativeFileIndexEvent;
  'nativeWorkspaceMeta.roost': import('./native-workspace-meta-ipc').NativeRoostEvent;
  'cli.state': ElectronCliState;
  'updater.state': ElectronUpdaterState;
  'storageGuard.state': ElectronStorageGuardState;
  'publicBrowser.state': ElectronPublicBrowserState;
  'publicBrowser.interaction': ElectronPublicBrowserInteraction;
  'publicBrowser.focus': ElectronPublicBrowserFocusEvent;
  'sessionControl.response': ElectronLocalSessionControlResponseEvent;
  'app.deepLink': string;
  'auth.loginState': ElectronLoginState;
  'app.menuAction': string;
  'app.previewFocusExit': null;
  'app.fullscreen': boolean;
  'app.windowVisible': { revision: number; visible: boolean };
  'app.nextSessionTarget': { workspaceId: string | null; sessionId: string };
  'app.companionFullscreen': { name: string; fullscreen: boolean };
  'app.nativeTheme': 'light' | 'dark';
  'app.globalShortcut': GlobalShortcutTriggeredPayload;
  'app.sessionCompletionClick': SessionCompletionNotificationClickPayload;
  'app.windowTarget': ElectronWindowTarget;
  'app.prepareWindowTarget': PreparedWindowTarget;
  'app.activatePreparedWindow': PreparedWindowTarget;
  /** The parked Today window's next day to show, or null to park (leave its workspace). */
  'app.todayWindowTarget': { member?: string; date?: string; bindingId: number } | null;
  /** Re-read hint only: the renderer learns the exact reason from its own refresh.
   * `reader-dropped`: the window's reader closed with its account owner; open it again. */
  'e2ee.accessLost': { workspaceId: string; reason?: 'reader-dropped' };
  /** Native engine keyring transitioned into or out of sealing held due to a missing current key. */
  'e2ee.sealingHeld': { workspaceId: string; held: boolean };
  /** OS sleep/lock transitions; lock events exist on macOS and Windows only. */
  'app.powerState': ElectronPowerState;
  /** Rust `app-server-bridge` circuit-breaker / fatal recovery state, or null once recovered. */
  'app.appServerRecovery': AppServerBridgeRecoveryEvent | null;
  /** Only the requesting document receives these adopted, non-secret outcomes. */
  'e2ee.recoveryProgress': {
    operationId: string;
    result: { workspaceId: string; name: string; outcome: string; partialEpochKey?: boolean };
  };
};

export type IpcSendMap = {
  'terminal.attach': { terminalId: string; cols: number; rows: number };
  'terminal.input': { terminalId: string; data: string };
  'terminal.resize': { terminalId: string; cols: number; rows: number };
  'terminal.close': { terminalId: string };
  'terminal.closeSession': { sessionId: string };
  'loro.send': LocalLoroDataPlaneClientMessage;
  'loro.subscribe': null;
  'cli.subscribe': null;
  'app.windowReady': null;
  'app.windowContentReady': ElectronWindowTarget;
  'app.preparedWindowState': PreparedWindowTarget & { ready: boolean };
  'app.editableHistory': { active: boolean; canUndo: boolean; canRedo: boolean };
};

export const IPC_PUSH_CHANNELS = {
  terminalEvent: 'terminal.event',
  loroEvent: 'loro.event',
  loroStatus: 'loro.status',
  nativeWorkspaceMeta: 'nativeWorkspaceMeta.update',
  nativeFlockDoc: 'nativeWorkspaceMeta.flock',
  nativeDoc: 'nativeWorkspaceMeta.doc',
  nativeDocPaths: 'nativeWorkspaceMeta.docPaths',
  nativeFileIndex: 'nativeWorkspaceMeta.fileIndex',
  nativeRoost: 'nativeWorkspaceMeta.roost',
  cliState: 'cli.state',
  updaterState: 'updater.state',
  storageGuardState: 'storageGuard.state',
  publicBrowserState: 'publicBrowser.state',
  publicBrowserInteraction: 'publicBrowser.interaction',
  publicBrowserFocus: 'publicBrowser.focus',
  sessionControlResponse: 'sessionControl.response',
  appDeepLink: 'app.deepLink',
  authLoginState: 'auth.loginState',
  appMenuAction: 'app.menuAction',
  appPreviewFocusExit: 'app.previewFocusExit',
  appFullscreen: 'app.fullscreen',
  appWindowVisible: 'app.windowVisible',
  appNextSessionTarget: 'app.nextSessionTarget',
  appCompanionFullscreen: 'app.companionFullscreen',
  appNativeTheme: 'app.nativeTheme',
  appGlobalShortcut: 'app.globalShortcut',
  appSessionCompletionClick: 'app.sessionCompletionClick',
  appWindowTarget: 'app.windowTarget',
  appPrepareWindowTarget: 'app.prepareWindowTarget',
  appActivatePreparedWindow: 'app.activatePreparedWindow',
  appTodayWindowTarget: 'app.todayWindowTarget',
  e2eeAccessLost: 'e2ee.accessLost',
  e2eeSealingHeld: 'e2ee.sealingHeld',
  appPowerState: 'app.powerState',
  appServerRecovery: 'app.appServerRecovery',
  e2eeRecoveryProgress: 'e2ee.recoveryProgress',
} as const satisfies { [K: string]: keyof IpcPushMap };

export const IPC_SEND_CHANNELS = {
  terminalAttach: 'terminal.attach',
  terminalInput: 'terminal.input',
  terminalResize: 'terminal.resize',
  terminalClose: 'terminal.close',
  terminalCloseSession: 'terminal.closeSession',
  loroSend: 'loro.send',
  loroSubscribe: 'loro.subscribe',
  cliSubscribe: 'cli.subscribe',
  appWindowReady: 'app.windowReady',
  appWindowContentReady: 'app.windowContentReady',
  appPreparedWindowState: 'app.preparedWindowState',
  appEditableHistory: 'app.editableHistory',
} as const satisfies { [K: string]: keyof IpcSendMap };

/**
 * E2E-only client-loss probe. Main registers both channels, and preload admits them,
 * only when an unpackaged `LODY_E2E=1` main passes `argument` to the window.
 */
export const E2EE_CLIENT_LOSS_PROBE = {
  argument: '--lody-e2ee-client-loss-probe',
  inspect: 'e2ee.inspectClientLoss',
  effects: 'e2ee.clientLossEffects',
} as const;

export const NATIVE_WORKSPACE_META_IPC_ARGUMENT = '--lody-native-workspace-meta-ipc';
/** Set in a cloud build that runs the Rust engine: local workspaces open next to cloud ones. */
export const LOCAL_WORKSPACES_ARGUMENT = '--lody-local-workspaces';
/** Set when Electron main holds a stored cloud auth session at window creation time. */
export const DESKTOP_SIGNED_IN_ARGUMENT = '--lody-desktop-signed-in';

const PUSH_CHANNEL_VALUES: readonly string[] = Object.values(IPC_PUSH_CHANNELS);
const SEND_CHANNEL_VALUES: readonly string[] = Object.values(IPC_SEND_CHANNELS);

export function isIpcPushChannel(channel: string): channel is keyof IpcPushMap {
  return PUSH_CHANNEL_VALUES.includes(channel);
}

export function isIpcSendChannel(channel: string): channel is keyof IpcSendMap {
  return SEND_CHANNEL_VALUES.includes(channel);
}
