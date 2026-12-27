import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { z } from 'zod';
import { automationSettingsSchema, type AutomationCommand } from '@lody/shared/automations';
import {
  IPC_PUSH_CHANNELS,
  IPC_SEND_CHANNELS,
  type CliRuntimeState,
  type ElectronCliState,
  type ElectronLocalPlatformSnapshot,
  type SendSessionFileLocalInput,
  type SendSessionFileLocalResult,
  type SessionControlSendInput,
} from '@lody/shared/electron-ipc';
import type { MachineId, SessionId, WorkspaceId } from '@lody/shared/ids';
import { LocalLoroDataPlaneClientMessageSchema } from '@lody/shared/local-loro-data-plane';
import {
  LocalMachineRpcRequestSchema,
  type LocalMachineRpcRequest,
} from '@lody/shared/local-machine-rpc';
import type {
  LocalProjectControlRequest,
  LocalSessionControlRequest,
  SessionFileSendLocalResponse,
} from '@lody/shared/message';
import {
  LocalProjectHistoryProviderSchema,
  SessionAttachmentPrepareRequestSchema,
  SessionIdSchema,
  SessionImagePrepareLocalRequestSchema,
  SessionImageResolveLocalRequestSchema,
  TodayAssetResolveLocalRequestSchema,
  TodayAssetStoreLocalRequestSchema,
} from '@lody/shared/message-schemas';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import {
  getLocalDaemonRunFilePath,
  getLocalLoroDataPlaneSocketPath,
  makeLocalControlClientAuto,
  makeLocalProbeClientAuto,
  readLocalDaemonRunFile,
  type LocalControlClientService,
  type LocalProbeClientService,
} from '@lody/shared/node/local-ipc';
import { getLocalTerminalSocketPath } from '@lody/shared/node/local-terminal';
import { getLocalWorkspaceCatalogPath } from '@lody/shared/node/local-workspace-catalog';
import { LOCAL_USER_ID_PREFIX, LOCAL_WORKSPACE_ID_PREFIX } from '@lody/shared/platform-kind';
import type { LocalProjectHistoryProvider, LocalProjectId } from '@lody/shared/project';
import {
  TerminalClientMessageSchema,
  type TerminalOpenParams,
} from '@lody/shared/terminal-protocol';
import { version as cliVersion } from '@/pkg';
import type { WebRelayClient } from './ipc-wire';
import {
  LocalFilePreviewRequestSchema,
  WebLocalFileService,
  type LocalFilePreviewRequest,
} from './local-file-service';
import { WebLoroDataPlaneRelay } from './loro-relay';
import { WebTerminalRelay } from './terminal-relay';

const CLI_POLL_INTERVAL_MS = 1_500;
const SESSION_FILE_SEND_LOCAL_MAX_COUNT = 8;
const SESSION_FILE_SEND_LOCAL_MAX_SIZE_BYTES = 100 * 1024 * 1024;

type LocalWebPreferences = {
  onboardingCompleted: boolean;
  language?: string;
  themeSource?: 'dark' | 'light' | 'system';
};

type LocalAttachmentSource = { path: string } | { bytes: ArrayBuffer };

type LocalProjectControlRequestWithoutMachine = LocalProjectControlRequest extends infer T
  ? T extends { machineId: unknown }
    ? Omit<T, 'machineId'>
    : never
  : never;

const identitySchema = z.string().min(1).max(512);
const automationInputSchema = z
  .object({
    workspaceId: identitySchema,
    machineId: identitySchema,
    sessionId: identitySchema,
    command: z.discriminatedUnion('type', [
      z.object({ type: z.literal('list') }).strict(),
      z.object({ type: z.literal('settings') }).strict(),
      z.object({ type: z.literal('configure'), settings: automationSettingsSchema }).strict(),
      z.object({ type: z.literal('cancel'), id: identitySchema }).strict(),
    ]),
  })
  .strict();

const publicWaitSchema = z.object({
  id: identitySchema,
  sessionId: identitySchema,
  reason: z.string().optional(),
  state: z.enum(['waiting', 'checking', 'matched', 'cancelled', 'expired', 'failed']),
  nextCheckAt: z.number(),
  expiresAt: z.number().optional(),
  continuation: z.object({ state: z.string(), reason: z.string().optional() }).optional(),
});

function formatUnknownError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error ?? 'unknown_error');
}

export function parseLocalPlatformSnapshot(decoded: unknown): ElectronLocalPlatformSnapshot {
  if (!decoded || typeof decoded !== 'object') {
    throw new Error('Local platform catalog must be an object');
  }
  const catalog = decoded as Record<string, unknown>;
  const identity = catalog.identity;
  if (!identity || typeof identity !== 'object') {
    throw new Error('Local platform catalog is missing identity');
  }
  const userId = (identity as Record<string, unknown>).userId;
  if (typeof userId !== 'string' || !userId.startsWith(LOCAL_USER_ID_PREFIX)) {
    throw new Error('Local platform catalog has an invalid local user id');
  }
  if (!Array.isArray(catalog.workspaces)) {
    throw new Error('Local platform catalog is missing workspaces');
  }
  const activeWorkspaces = catalog.workspaces.filter(
    (entry): entry is Record<string, unknown> =>
      Boolean(entry) &&
      typeof entry === 'object' &&
      (entry as Record<string, unknown>).state === 'active'
  );
  if (activeWorkspaces.length !== 1) {
    throw new Error(
      `Local platform catalog must contain exactly one active workspace; found ${activeWorkspaces.length}`
    );
  }
  const workspace = activeWorkspaces[0]!;
  if (
    typeof workspace.workspaceId !== 'string' ||
    !workspace.workspaceId.startsWith(LOCAL_WORKSPACE_ID_PREFIX) ||
    typeof workspace.name !== 'string' ||
    typeof workspace.role !== 'string' ||
    (workspace.slug !== null && typeof workspace.slug !== 'string')
  ) {
    throw new Error('Local platform catalog has an invalid active workspace');
  }
  return {
    userId,
    workspace: {
      workspaceId: workspace.workspaceId,
      name: workspace.name,
      slug: workspace.slug,
      role: workspace.role,
    },
  };
}

function parseSendSessionFileLocalInput(payload: unknown): SendSessionFileLocalInput | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  const { workspaceId, sessionId, machineId, files } = record;
  if (
    typeof workspaceId !== 'string' ||
    !workspaceId.trim() ||
    typeof sessionId !== 'string' ||
    !sessionId.trim() ||
    typeof machineId !== 'string' ||
    !machineId.trim() ||
    !Array.isArray(files) ||
    files.length === 0 ||
    files.length > SESSION_FILE_SEND_LOCAL_MAX_COUNT
  ) {
    return null;
  }
  const parsedFiles: SendSessionFileLocalInput['files'] = [];
  for (const file of files) {
    if (!file || typeof file !== 'object') return null;
    const fileRecord = file as Record<string, unknown>;
    const fileName = fileRecord.fileName;
    const bytes = fileRecord.bytes;
    if (typeof fileName !== 'string' || !fileName.trim() || !(bytes instanceof ArrayBuffer)) {
      return null;
    }
    if (bytes.byteLength <= 0 || bytes.byteLength > SESSION_FILE_SEND_LOCAL_MAX_SIZE_BYTES) {
      return null;
    }
    parsedFiles.push({ fileName, bytes });
  }
  return { workspaceId, sessionId, machineId, files: parsedFiles };
}

async function withLocalAttachmentSource<T>(
  source: LocalAttachmentSource | undefined,
  prepare: (sourcePath: string) => Promise<T>
): Promise<T | { ok: false; error: string }> {
  let staging: string | undefined;
  try {
    if (!source || typeof source !== 'object') throw new Error('invalid_request');
    let sourcePath: string;
    if ('bytes' in source) {
      const bytes = source.bytes;
      if (!(bytes instanceof ArrayBuffer) || bytes.byteLength > SESSION_FILE_SEND_LOCAL_MAX_SIZE_BYTES) {
        throw new Error('invalid_attachment_bytes');
      }
      staging = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-web-attachment-'));
      sourcePath = path.join(staging, 'source');
      await fs.writeFile(sourcePath, Buffer.from(bytes), { mode: 0o600 });
    } else {
      sourcePath = source.path;
      if (typeof sourcePath !== 'string' || !path.isAbsolute(sourcePath)) {
        throw new Error('invalid_attachment_path');
      }
    }
    return await prepare(sourcePath);
  } catch (error) {
    return { ok: false, error: formatUnknownError(error) };
  } finally {
    if (staging) {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export type LocalIpcDispatcherOptions = {
  probeClient?: LocalProbeClientService;
  controlClient?: LocalControlClientService;
  loroRelay?: WebLoroDataPlaneRelay;
  terminalRelay?: WebTerminalRelay;
  fileService?: WebLocalFileService;
  dataDir?: string;
  catalogPath?: string;
  onEnsureDaemon?: () => Promise<boolean>;
};

export class LocalWebIpcDispatcher {
  private readonly probeClient: LocalProbeClientService;
  private readonly controlClient: LocalControlClientService;
  readonly loroRelay: WebLoroDataPlaneRelay;
  readonly terminalRelay: WebTerminalRelay;
  readonly fileService: WebLocalFileService;
  private readonly dataDir: string;
  private readonly catalogPath: string;
  private readonly onEnsureDaemon?: () => Promise<boolean>;
  private readonly cliSubscribers = new Set<WebRelayClient>();
  private cliPollTimer: NodeJS.Timeout | null = null;
  private lastCliStateJson = '';
  private cachedCliState: ElectronCliState;
  private cachedMachineId: string | null = null;

  constructor(options: LocalIpcDispatcherOptions = {}) {
    const runFilePath = getLocalDaemonRunFilePath('local');
    this.probeClient = options.probeClient ?? makeLocalProbeClientAuto({ runFilePath });
    this.controlClient = options.controlClient ?? makeLocalControlClientAuto({ runFilePath });
    this.dataDir = options.dataDir ?? getLodyDataDir('local');
    this.catalogPath = options.catalogPath ?? getLocalWorkspaceCatalogPath('local');
    this.onEnsureDaemon = options.onEnsureDaemon;
    this.fileService = options.fileService ?? new WebLocalFileService();

    this.loroRelay =
      options.loroRelay ??
      new WebLoroDataPlaneRelay(() => {
        const runFile = readLocalDaemonRunFile(runFilePath);
        return {
          socketPath:
            runFile.dataPlaneSocketPath ?? getLocalLoroDataPlaneSocketPath('local'),
          token: runFile.token ?? '',
        };
      });

    this.terminalRelay =
      options.terminalRelay ??
      new WebTerminalRelay(() => {
        try {
          const runFile = readLocalDaemonRunFile(runFilePath);
          if (runFile.terminalSocketPath) return runFile.terminalSocketPath;
        } catch {
          // Fall back to well-known socket path
        }
        return getLocalTerminalSocketPath('local');
      });

    this.cachedCliState = {
      phase: 'starting',
      desiredState: 'running',
      localAgentEnabled: true,
      updatedAtMs: Date.now(),
      preventSleepEnabled: false,
      runtimeOwnership: 'external',
    };
  }

  detachClient(client: WebRelayClient): void {
    this.cliSubscribers.delete(client);
    if (this.cliSubscribers.size === 0 && this.cliPollTimer) {
      clearInterval(this.cliPollTimer);
      this.cliPollTimer = null;
    }
    this.loroRelay.detachClient(client);
    this.terminalRelay.detachClient(client);
    this.fileService.releaseOwner(client.id);
  }

  destroy(): void {
    if (this.cliPollTimer) {
      clearInterval(this.cliPollTimer);
      this.cliPollTimer = null;
    }
    this.cliSubscribers.clear();
    this.loroRelay.destroy();
    this.terminalRelay.destroy();
  }

  async getLocalMachineId(options?: { forceRefresh?: boolean }): Promise<string | null> {
    if (!options?.forceRefresh && this.cachedMachineId) return this.cachedMachineId;
    try {
      const health = await Effect.runPromise(this.probeClient.health({ timeoutMs: 2_000 }));
      this.cachedMachineId = health.machineId;
      return health.machineId;
    } catch {
      if (options?.forceRefresh) this.cachedMachineId = null;
      return null;
    }
  }

  async refreshCliState(): Promise<ElectronCliState> {
    try {
      const runtime: CliRuntimeState = await Effect.runPromise(
        this.probeClient.state({ timeoutMs: 2_000 })
      );
      if (runtime.machineId) {
        this.cachedMachineId = runtime.machineId;
      }
      this.cachedCliState = {
        phase: runtime.phase,
        desiredState: 'running',
        localAgentEnabled: true,
        updatedAtMs: Date.now(),
        preventSleepEnabled: false,
        startupStage: runtime.startupStage,
        connectivity: runtime.connectivity,
        runtime,
        runtimeOwnership: 'external',
      };
    } catch (error) {
      this.cachedCliState = {
        phase: 'offline',
        desiredState: 'running',
        localAgentEnabled: true,
        updatedAtMs: Date.now(),
        preventSleepEnabled: false,
        runtimeOwnership: 'external',
        probeUnavailable: true,
        message: formatUnknownError(error),
      };
    }
    return this.cachedCliState;
  }

  private ensureCliPolling(): void {
    if (this.cliPollTimer || this.cliSubscribers.size === 0) return;
    this.cliPollTimer = setInterval(() => {
      void this.refreshCliState().then((state) => {
        const serialized = JSON.stringify({
          phase: state.phase,
          startupStage: state.startupStage,
          machineId: state.runtime?.machineId,
          probeUnavailable: state.probeUnavailable,
          activeSessionCount: state.runtime?.activeSessionCount,
        });
        if (serialized !== this.lastCliStateJson) {
          this.lastCliStateJson = serialized;
          for (const client of this.cliSubscribers) {
            client.push(IPC_PUSH_CHANNELS.cliState, state);
          }
          if (state.phase === 'running' && !this.loroRelay.isConnected()) {
            this.loroRelay.wake();
          }
        }
      });
    }, CLI_POLL_INTERVAL_MS);
    this.cliPollTimer.unref?.();
  }

  handleSend(channel: string, payload: unknown, client: WebRelayClient): void {
    switch (channel) {
      case IPC_SEND_CHANNELS.cliSubscribe:
        this.cliSubscribers.add(client);
        this.ensureCliPolling();
        void this.refreshCliState().then((state) => {
          client.push(IPC_PUSH_CHANNELS.cliState, state);
        });
        return;

      case IPC_SEND_CHANNELS.loroSubscribe:
        this.loroRelay.attachClient(client);
        return;

      case IPC_SEND_CHANNELS.loroSend: {
        const parsed = LocalLoroDataPlaneClientMessageSchema.safeParse(payload);
        if (parsed.success) {
          this.loroRelay.send(parsed.data, client);
        }
        return;
      }

      case IPC_SEND_CHANNELS.terminalAttach:
        this.forwardTerminalSend('attach', payload, client);
        return;
      case IPC_SEND_CHANNELS.terminalInput:
        this.forwardTerminalSend('input', payload, client);
        return;
      case IPC_SEND_CHANNELS.terminalResize:
        this.forwardTerminalSend('resize', payload, client);
        return;
      case IPC_SEND_CHANNELS.terminalClose:
        this.forwardTerminalSend('close', payload, client);
        return;
      case IPC_SEND_CHANNELS.terminalCloseSession:
        this.forwardTerminalSend('close_session', payload, client);
        return;

      default:
        // Desktop-only fire-and-forget channels (windowReady, editableHistory, etc.)
        return;
    }
  }

  private forwardTerminalSend(
    type: 'attach' | 'input' | 'resize' | 'close' | 'close_session',
    payload: unknown,
    client: WebRelayClient
  ): void {
    const parsed = TerminalClientMessageSchema.safeParse({
      ...(payload && typeof payload === 'object' ? payload : {}),
      type,
    });
    if (!parsed.success) {
      client.push(IPC_PUSH_CHANNELS.terminalEvent, {
        type: 'error',
        code: 'invalid_request',
        message: parsed.error.message,
      });
      return;
    }
    this.terminalRelay.send(parsed.data, client);
  }

  async handleInvoke(channel: string, args: unknown[], client: WebRelayClient): Promise<unknown> {
    switch (channel) {
      // ---- Local Platform & Workspaces ----
      case 'localPlatform.getSnapshot':
        return await this.readLocalPlatformSnapshot();
      case 'localWorkspaces.list':
        return null;

      // ---- Loro Data Plane ----
      case 'loro.isConnected':
        return this.loroRelay.isConnected();

      // ---- CLI Daemon State ----
      case 'cli.getState':
        this.cliSubscribers.add(client);
        this.ensureCliPolling();
        return await this.refreshCliState();
      case 'cli.getOutputBacklog':
        return [];
      case 'cli.getAutoStartEnabled':
        return { enabled: true };
      case 'cli.getDisabledLocalMachineId':
        return null;
      case 'cli.getIncompatibleE2eeWorkspaces':
        return [];
      case 'cli.restart':
        if (this.onEnsureDaemon) {
          const started = await this.onEnsureDaemon();
          this.loroRelay.wake();
          return { ok: started };
        }
        this.loroRelay.wake();
        return { ok: true };
      case 'cli.terminate':
        return { ok: false, error: 'Use `lody daemon stop` from the terminal to stop the daemon.' };
      case 'cli.setAutoStartEnabled':
        return { ok: true, enabled: true };

      // ---- Session Control ----
      case 'sessionControl.send':
        return await this.handleSessionControlSend(args[0] as SessionControlSendInput, client);
      case 'sessionControl.remote':
        return await this.handleSessionControlRemote(args[0]);
      case 'sessionControl.automation':
        return await this.handleSessionControlAutomation(args[0]);

      // ---- Machine RPC & Local File Preview ----
      case 'machineRpc.send':
        return await this.sendMachineRpc(args[0] as LocalMachineRpcRequest);
      case 'machineRpc.isLocalFileMachine': {
        const machineId = args[0];
        if (typeof machineId !== 'string' || !machineId) return false;
        const localId = await this.getLocalMachineId();
        return localId !== null && machineId === localId;
      }
      case 'machineRpc.previewFile': {
        const parsed = LocalFilePreviewRequestSchema.parse(args[0] as LocalFilePreviewRequest);
        const localId = await this.getLocalMachineId();
        return await this.fileService.previewFile(client.id, parsed, localId);
      }
      case 'machineRpc.openHtmlPreview':
        return null;

      // ---- Terminal ----
      case 'terminal.list': {
        const sessionId = args[0];
        if (typeof sessionId !== 'string' || !sessionId.trim()) {
          throw new Error('invalid_session_id');
        }
        return await this.terminalRelay.list(sessionId, client);
      }
      case 'terminal.open': {
        const payload = args[0] as TerminalOpenParams;
        const parsed = TerminalClientMessageSchema.parse({
          ...(payload && typeof payload === 'object' ? payload : {}),
          type: 'open',
        });
        if (parsed.type !== 'open') throw new Error('invalid_terminal_open_request');
        return await this.terminalRelay.open(parsed, client);
      }
      case 'terminal.readClipboardText':
        return '';
      case 'terminal.writeClipboardText':
        return undefined;

      // ---- Local Projects ----
      case 'localProjects.control':
        return await this.sendProjectControl(args[0] as LocalProjectControlRequest);
      case 'localProjects.getGitState':
        return await this.handleProjectRpc(
          {
            type: 'local-project/git-state',
            workspaceId: args[0] as WorkspaceId,
            localProjectId: args[1] as LocalProjectId,
          },
          'local-project/git-state'
        );
      case 'localProjects.listBranches': {
        const opts = (args[2] ?? {}) as { query?: string; limit?: number; cursor?: string };
        return await this.handleProjectRpc(
          {
            type: 'local-project/list-branches',
            workspaceId: args[0] as WorkspaceId,
            localProjectId: args[1] as LocalProjectId,
            ...(opts.query ? { query: opts.query } : {}),
            ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
            ...(opts.cursor ? { cursor: opts.cursor } : {}),
          },
          'local-project/list-branches'
        );
      }
      case 'localProjects.listFiles': {
        const opts = (args[2] ?? {}) as { maxFiles?: number };
        const res = await this.sendProjectControl({
          type: 'local-project/list-files',
          workspaceId: args[0] as WorkspaceId,
          localProjectId: args[1] as LocalProjectId,
          maxFiles: opts.maxFiles,
        });
        if (!res.ok) throw new Error(res.message ?? 'Failed to list project files');
        if (res.type !== 'local-project/list-files') {
          throw new Error(`Unexpected response type: ${res.type}`);
        }
        return res.result;
      }
      case 'localProjects.listDir': {
        const opts = (args[3] ?? {}) as { limit?: number };
        const res = await this.sendProjectControl({
          type: 'local-project/list-dir',
          workspaceId: args[0] as WorkspaceId,
          localProjectId: args[1] as LocalProjectId,
          relativePath: String(args[2] ?? ''),
          limit: opts.limit,
        });
        if (!res.ok) throw new Error(res.message ?? 'Failed to list project directory');
        if (res.type !== 'local-project/list-dir') {
          throw new Error(`Unexpected response type: ${res.type}`);
        }
        return res.result;
      }
      case 'localProjects.readFile': {
        const opts = (args[3] ?? {}) as { maxBytes?: number };
        const res = await this.sendProjectControl({
          type: 'local-project/read-file',
          workspaceId: args[0] as WorkspaceId,
          localProjectId: args[1] as LocalProjectId,
          relativePath: String(args[2] ?? ''),
          maxBytes: opts.maxBytes,
        });
        if (!res.ok || res.type !== 'local-project/read-file') return null;
        return res.result;
      }
      case 'localProjects.listSessionWorktreeFiles': {
        const opts = (args[2] ?? {}) as { maxFiles?: number };
        const res = await this.sendProjectControl({
          type: 'worktree/list-files',
          repoFullName: String(args[0] ?? ''),
          sessionId: SessionIdSchema.parse(args[1]),
          maxFiles: opts.maxFiles,
        });
        if (!res.ok) throw new Error(res.message ?? 'Failed to list worktree files');
        if (res.type !== 'worktree/list-files') {
          throw new Error(`Unexpected response type: ${res.type}`);
        }
        return res.result;
      }
      case 'localProjects.readSessionWorktreeFile': {
        const opts = (args[3] ?? {}) as { maxBytes?: number };
        const res = await this.sendProjectControl({
          type: 'worktree/read-file',
          repoFullName: String(args[0] ?? ''),
          sessionId: SessionIdSchema.parse(args[1]),
          relativePath: String(args[2] ?? ''),
          maxBytes: opts.maxBytes,
        });
        if (!res.ok || res.type !== 'worktree/read-file') return null;
        return res.result;
      }
      case 'localProjects.checkoutBranch': {
        const res = await this.sendProjectControl({
          type: 'local-project/checkout-branch',
          workspaceId: args[0] as WorkspaceId,
          localProjectId: args[1] as LocalProjectId,
          branchName: String(args[2] ?? ''),
        });
        if (!res.ok) return { success: false as const, error: res.message };
        if (res.type !== 'local-project/checkout-branch') {
          return { success: false as const, error: `Unexpected response type: ${res.type}` };
        }
        return res.result;
      }
      case 'localProjects.syncHistory':
        return await this.handleLocalHistoryControl('local-project/sync-history', args);
      case 'localProjects.importHistory':
        return await this.handleLocalHistoryControl('local-project/import-history', args);
      case 'localProjects.resolveHistoryConflict':
        return await this.handleLocalHistoryControl('local-project/resolve-history-conflict', args);
      case 'localProjects.prepareLocalImage':
        return await this.handlePrepareLocalImage(args[0]);
      case 'localProjects.resolveLocalImage':
        return await this.handleResolveLocalImage(args[0]);
      case 'localProjects.storeTodayAsset':
        return await this.handleStoreTodayAsset(args[0]);
      case 'localProjects.resolveTodayAsset':
        return await this.handleResolveTodayAsset(args[0]);
      case 'localProjects.prepareLocalAttachment':
        return await this.handlePrepareLocalAttachment(args[0]);
      case 'localProjects.sendSessionFileLocal':
        return await this.handleSendSessionFileLocal(args[0]);

      // ---- App Shell & Preferences ----
      case 'app.getDevbarConfig':
        return { enabled: false, available: false, control: 'auto' };
      case 'app.getFullscreen':
        // Report fullscreen=true so macOS titlebar traffic-light inset collapses cleanly in browsers.
        return true;
      case 'app.isOnboardingCompleted':
        return (await this.readPreferences()).onboardingCompleted;
      case 'app.completeOnboarding':
        await this.updatePreferences({ onboardingCompleted: true });
        return { ok: true as const };
      case 'app.restartOnboarding':
        await this.updatePreferences({ onboardingCompleted: false });
        return { ok: true as const };
      case 'app.setLanguage':
        if (typeof args[0] === 'string') {
          await this.updatePreferences({ language: args[0] });
        }
        return undefined;
      case 'app.setNativeTheme':
      case 'app.setStartupThemeSource':
        if (args[0] === 'dark' || args[0] === 'light' || args[0] === 'system') {
          await this.updatePreferences({ themeSource: args[0] });
        }
        return undefined;
      case 'app.getAutoLaunchStatus':
        return { supported: false, enabled: false, hideWindowOnAutoLaunch: false };
      case 'app.getGlobalShortcuts':
        return { supported: false, shortcuts: {} };
      case 'app.getDefaultLinkHandler':
        return { isDefault: false };
      case 'app.getLinkInstallations':
        return [];
      case 'app.getAppIconState':
        return { supported: false, current: 'default', available: ['default'] };
      case 'app.getWindowWarmup':
        return { enabled: false };
      case 'app.getNativeEngineSwitch':
      case 'app.getAppServerCutoverSwitch':
        return {
          enabled: false,
          source: 'default',
          setting: null,
          settingAvailable: false,
          nextSource: 'default',
          restartRequired: false,
        };
      case 'app.consumePendingLocalClear':
        return null;
      case 'app.prepareCacheClear':
        return { ok: true };
      case 'app.notifyRendererMounted':
      case 'app.reportRendererFatalError':
      case 'app.setActiveTodayWorkspace':
      case 'app.setGlobalShortcutsSuspended':
      case 'app.setWindowBadge':
      case 'app.setPreventSleepEnabled':
      case 'app.setPreviewShortcutPassthrough':
      case 'app.updateTodayCompanion':
      case 'app.revealTodayWindow':
        return undefined;
      case 'app.openExternalUrl':
        return { opened: true, url: typeof args[0] === 'string' ? args[0] : undefined };
      case 'app.revealLocalPath':
      case 'app.openLocalPath':
        return { opened: false, error: 'desktop_shell_only' };
      case 'app.probePathLaunchers':
        return { launchers: [] };
      case 'app.collectNativeDiagnostics':
        return null;

      // ---- Desktop-only Services (safe no-op defaults in local web) ----
      case 'updater.getState':
        return { phase: 'disabled', currentVersion: cliVersion };
      case 'storageGuard.getState':
        return { blocked: false };
      case 'notifications.getPermission':
        return { status: 'unsupported' };
      case 'notifications.showSessionCompletion':
        return { shown: false };
      case 'auth.getLoginState':
        return {
          revision: 0,
          attemptId: null,
          phase: 'idle',
          session: null,
          error: null,
          errorDetail: null,
        };
      case 'syncLogs.listRecent':
        return [];
      case 'image.showPreviewMenu':
        return { action: null };

      default:
        throw new Error(`Unsupported local-web IPC channel: ${channel}`);
    }
  }

  private async readLocalPlatformSnapshot(): Promise<ElectronLocalPlatformSnapshot | null> {
    let raw: string;
    try {
      raw = await fs.readFile(this.catalogPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      throw error;
    }
    const decoded: unknown = JSON.parse(raw);
    return parseLocalPlatformSnapshot(decoded);
  }

  private async handleSessionControlSend(
    payload: SessionControlSendInput,
    client: WebRelayClient
  ) {
    if (!payload || typeof payload !== 'object') {
      return { ok: false as const, error: 'invalid_request' };
    }
    const { requestId, message } = payload;
    if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 128) {
      return { ok: false as const, error: 'invalid_request' };
    }
    try {
      const responses = await Effect.runPromise(
        this.controlClient.sessionControl(message, {
          onResponse: (response) => {
            client.push(IPC_PUSH_CHANNELS.sessionControlResponse, {
              requestId,
              response,
            });
          },
        })
      );
      return { ok: true as const, responses };
    } catch (error) {
      return { ok: false as const, error: formatUnknownError(error) };
    }
  }

  private async handleSessionControlRemote(input: unknown) {
    const request = LocalMachineRpcRequestSchema.parse(input);
    if (
      (request.method !== 'session/cancel' && request.method !== 'session/steer') ||
      request.ownerSessionId !== undefined ||
      request.timeoutMs !== undefined
    ) {
      throw new Error('invalid_session_control');
    }
    return await this.sendMachineRpc(request);
  }

  private async handleSessionControlAutomation(input: unknown) {
    const { workspaceId, machineId, sessionId, command } = automationInputSchema.parse(input);
    const localMachineId = await this.getLocalMachineId();
    if (!localMachineId || machineId !== localMachineId) {
      throw new Error('automation_machine_unavailable');
    }
    const send = async (operation: AutomationCommand) => {
      const response = await Effect.runPromise(
        this.controlClient.automationControl({
          workspaceId,
          machineId,
          command: operation,
        })
      );
      if (!response.ok) throw new Error(response.error);
      return response.result;
    };
    if (command.type === 'list') {
      const waits = z.array(publicWaitSchema).parse(await send({ type: 'list', sessionId }));
      if (waits.some((wait) => wait.sessionId !== sessionId)) {
        throw new Error('automation_scope_mismatch');
      }
      return { type: 'list' as const, waits };
    }
    if (command.type === 'cancel') {
      const waits = z.array(publicWaitSchema).parse(await send({ type: 'list', sessionId }));
      if (!waits.some((wait) => wait.id === command.id && wait.sessionId === sessionId)) {
        throw new Error('automation_not_found');
      }
      await send({ type: 'cancel', id: command.id });
      return { type: 'cancel' as const };
    }
    const result = await send(
      command.type === 'settings'
        ? { type: 'settings', sessionId }
        : { type: 'configure', sessionId, settings: command.settings }
    );
    return { type: 'settings' as const, settings: automationSettingsSchema.parse(result) };
  }

  private async sendMachineRpc(request: LocalMachineRpcRequest) {
    try {
      return await Effect.runPromise(this.controlClient.machineRpc(request));
    } catch (error) {
      return {
        ok: false as const,
        error: 'daemon_unavailable',
        message: formatUnknownError(error),
      };
    }
  }

  private async sendProjectControl(
    request: LocalProjectControlRequest | LocalProjectControlRequestWithoutMachine
  ) {
    const knownMachineId =
      'machineId' in request && typeof request.machineId === 'string' && request.machineId
        ? request.machineId
        : undefined;
    const machineId = knownMachineId ?? (await this.getLocalMachineId());
    if (!machineId) {
      return {
        ok: false as const,
        type: request.type,
        error: 'daemon_unavailable' as const,
        message: 'The local agent is not running yet. Try again in a moment.',
      };
    }

    const sendWithMachineId = async (targetMachineId: string) => {
      try {
        return await Effect.runPromise(
          this.controlClient.projectControl({
            ...request,
            machineId: targetMachineId as MachineId,
          } as LocalProjectControlRequest)
        );
      } catch (error) {
        return {
          ok: false as const,
          type: request.type,
          error: 'daemon_unavailable' as const,
          message: formatUnknownError(error),
        };
      }
    };

    const response = await sendWithMachineId(machineId);
    if (response.ok || response.error !== 'machine_mismatch') {
      return response;
    }

    const refreshedMachineId = await this.getLocalMachineId({ forceRefresh: true });
    if (!refreshedMachineId || refreshedMachineId === machineId) {
      return response;
    }
    return await sendWithMachineId(refreshedMachineId);
  }

  private async handleProjectRpc(
    request: LocalProjectControlRequest | LocalProjectControlRequestWithoutMachine,
    expectedType: LocalProjectControlRequest['type']
  ) {
    const response = await this.sendProjectControl(request);
    if (!response.ok) return { error: response.message };
    if (response.type !== expectedType) {
      return { error: `Unexpected response type: ${response.type}` };
    }
    return response.result;
  }

  private async handleLocalHistoryControl(
    type:
      | 'local-project/sync-history'
      | 'local-project/import-history'
      | 'local-project/resolve-history-conflict',
    args: unknown[]
  ) {
    const provider = args[0] as LocalProjectHistoryProvider;
    if (!LocalProjectHistoryProviderSchema.safeParse(provider).success) {
      return { error: `Invalid history provider: ${String(provider)}` };
    }
    const base = {
      provider,
      workspaceId: args[1] as WorkspaceId,
      localProjectId: args[2] as LocalProjectId,
    };
    const request: LocalProjectControlRequestWithoutMachine =
      type === 'local-project/sync-history'
        ? { type, ...base }
        : type === 'local-project/import-history'
          ? { type, ...base, acpSessionIds: (args[3] as string[]) ?? [] }
          : {
              type,
              ...base,
              sessionId: args[3] as SessionId,
              acpSessionId: String(args[4] ?? ''),
            };
    return await this.handleProjectRpc(request, type);
  }

  private async handlePrepareLocalImage(raw: unknown) {
    try {
      const payload = raw as {
        workspaceId: string;
        sessionId: string;
        machineId: string;
        imageId: string;
        fileName: string;
        mimeType: string;
        source: LocalAttachmentSource;
      };
      const source = payload?.source;
      if (!source || typeof source !== 'object') throw new Error('invalid_image_source');
      if (
        'bytes' in source &&
        (!(source.bytes instanceof ArrayBuffer) ||
          source.bytes.byteLength === 0 ||
          source.bytes.byteLength > 20 * 1024 * 1024)
      ) {
        throw new Error('invalid_image_bytes');
      }
      const request = SessionImagePrepareLocalRequestSchema.parse({
        type: 'session/image-prepare-local',
        workspaceId: payload.workspaceId,
        sessionId: payload.sessionId,
        machineId: payload.machineId,
        imageId: payload.imageId,
        fileName: payload.fileName,
        mimeType: payload.mimeType,
        source:
          'bytes' in source ? { base64: Buffer.from(source.bytes).toString('base64') } : source,
      });
      const responses = await Effect.runPromise(
        this.controlClient.sessionControl({
          ...request,
          machineId: request.machineId as MachineId,
          workspaceId: request.workspaceId as WorkspaceId,
        })
      );
      const response = responses.find((item) => item.type === 'session/image-prepare-local_response');
      if (!response?.success || !response.image) {
        return { ok: false as const, error: response?.error ?? 'local_image_not_supported' };
      }
      return { ok: true as const, image: response.image };
    } catch (error) {
      return { ok: false as const, error: formatUnknownError(error) };
    }
  }

  private async handleResolveLocalImage(raw: unknown) {
    const request = SessionImageResolveLocalRequestSchema.parse({
      ...(raw && typeof raw === 'object' ? raw : {}),
      type: 'session/image-resolve-local',
    });
    const responses = await Effect.runPromise(
      this.controlClient.sessionControl({
        ...request,
        machineId: request.machineId as MachineId,
        workspaceId: request.workspaceId as WorkspaceId,
      })
    );
    const response = responses.find((item) => item.type === 'session/image-resolve-local_response');
    if (!response?.success || !response.path) {
      throw new Error(response?.error ?? 'local_image_unavailable');
    }
    return response.path;
  }

  private async handleStoreTodayAsset(raw: unknown) {
    try {
      const payload = raw as {
        workspaceId: string;
        machineId: string;
        assetId: string;
        mime: string;
        bytes: ArrayBuffer;
      };
      if (!(payload?.bytes instanceof ArrayBuffer) || payload.bytes.byteLength === 0) {
        throw new Error('invalid_image_bytes');
      }
      const request = TodayAssetStoreLocalRequestSchema.parse({
        type: 'today/asset-store-local',
        workspaceId: payload.workspaceId,
        machineId: payload.machineId,
        assetId: payload.assetId,
        mime: payload.mime,
        base64: Buffer.from(payload.bytes).toString('base64'),
      });
      const responses = await Effect.runPromise(
        this.controlClient.sessionControl({
          ...request,
          machineId: request.machineId as MachineId,
          workspaceId: request.workspaceId as WorkspaceId,
        })
      );
      const response = responses.find((item) => item.type === 'today/asset-store-local_response');
      if (!response?.success) {
        return { ok: false as const, error: response?.error ?? 'today_asset_not_supported' };
      }
      return { ok: true as const };
    } catch (error) {
      return { ok: false as const, error: formatUnknownError(error) };
    }
  }

  private async handleResolveTodayAsset(raw: unknown) {
    const payload = raw as { workspaceId: string; machineId: string; assetId: string };
    const request = TodayAssetResolveLocalRequestSchema.parse({
      type: 'today/asset-resolve-local',
      workspaceId: payload?.workspaceId,
      machineId: payload?.machineId,
      assetId: payload?.assetId,
    });
    const responses = await Effect.runPromise(
      this.controlClient.sessionControl({
        ...request,
        machineId: request.machineId as MachineId,
        workspaceId: request.workspaceId as WorkspaceId,
      })
    );
    const response = responses.find((item) => item.type === 'today/asset-resolve-local_response');
    if (!response?.success || !response.path) {
      throw new Error(response?.error ?? 'today_asset_unavailable');
    }
    return response.path;
  }

  private async handlePrepareLocalAttachment(raw: unknown) {
    const payload = raw as {
      workspaceId: string;
      sessionId: string;
      machineId: string;
      kind: 'file' | 'image';
      fileName: string;
      mimeType: string;
      source: { bytes: ArrayBuffer };
    };
    if (!payload?.source || typeof payload.source !== 'object' || !('bytes' in payload.source)) {
      return { ok: false as const, error: 'invalid_attachment_bytes' };
    }
    return withLocalAttachmentSource(payload.source, async (sourcePath) => {
      const request = SessionAttachmentPrepareRequestSchema.parse({
        type: 'session/attachment-prepare',
        workspaceId: payload.workspaceId,
        sessionId: payload.sessionId,
        machineId: payload.machineId,
        kind: payload.kind,
        fileName: payload.fileName,
        mimeType: payload.mimeType,
        path: sourcePath,
      });
      const responses = await Effect.runPromise(
        this.controlClient.sessionControl({
          ...request,
          machineId: request.machineId as MachineId,
          workspaceId: request.workspaceId as WorkspaceId,
        })
      );
      const response = responses.find((item) => item.type === 'session/attachment-prepare_response');
      if (!response?.success || !response.attachment) {
        return { ok: false as const, error: response?.error ?? 'local_attachment_not_supported' };
      }
      return { ok: true as const, attachment: response.attachment };
    });
  }

  private async handleSendSessionFileLocal(raw: unknown): Promise<SendSessionFileLocalResult> {
    const input = parseSendSessionFileLocalInput(raw);
    if (!input) {
      return { ok: false, error: 'invalid_request' };
    }
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-web-file-send-'));
    const tempPaths: string[] = [];
    try {
      for (const [index, file] of input.files.entries()) {
        const base = path
          .basename(file.fileName)
          .split('')
          .map((ch) => (ch === '/' || ch === '\\' || ch.charCodeAt(0) < 32 ? '_' : ch))
          .join('')
          .trim();
        const safeName = !base || base === '.' || base === '..' ? 'file' : base.slice(0, 255);
        const tempPath = path.join(tempDir, `${index}-${safeName}`);
        await fs.writeFile(tempPath, Buffer.from(file.bytes));
        tempPaths.push(tempPath);
      }
      const responses = await Effect.runPromise(
        this.controlClient.sessionControl({
          type: 'session/file-send-local',
          machineId: input.machineId,
          sessionId: input.sessionId as SessionId,
          workspaceId: input.workspaceId as WorkspaceId,
          paths: tempPaths,
        } as LocalSessionControlRequest)
      );
      const response = responses.find(
        (item): item is SessionFileSendLocalResponse =>
          item.type === 'session/file-send-local_response'
      );
      if (!response) return { ok: false, error: 'invalid_response' };
      if (!response.success) {
        return { ok: false, error: response.error ?? 'local_handoff_failed' };
      }
      return {
        ok: true,
        files: response.files ?? [],
        ...(response.message ? { message: response.message } : {}),
      };
    } catch (error) {
      return { ok: false, error: formatUnknownError(error) };
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private preferencesFilePath(): string {
    return path.join(this.dataDir, 'local-web-preferences.json');
  }

  private async readPreferences(): Promise<LocalWebPreferences> {
    try {
      const raw = await fs.readFile(this.preferencesFilePath(), 'utf8');
      const parsed = JSON.parse(raw) as Partial<LocalWebPreferences>;
      return {
        onboardingCompleted: Boolean(parsed.onboardingCompleted),
        ...(typeof parsed.language === 'string' ? { language: parsed.language } : {}),
        ...(parsed.themeSource === 'dark' ||
        parsed.themeSource === 'light' ||
        parsed.themeSource === 'system'
          ? { themeSource: parsed.themeSource }
          : {}),
      };
    } catch {
      return { onboardingCompleted: false };
    }
  }

  private async updatePreferences(patch: Partial<LocalWebPreferences>): Promise<void> {
    const current = await this.readPreferences();
    const next = { ...current, ...patch };
    await fs.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(this.preferencesFilePath(), `${JSON.stringify(next, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
  }
}
