import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MachineId, WorkspaceId } from '@lody/shared';
import {
  NATIVE_REMOTE_ERROR_CLASSES,
  NativeEngineDiagnosticsSchema,
} from '@lody/cloud-api/native-engine-diagnostics';
import type { RepoClient } from '@loro-dev/loro-repo-client';
import {
  classifyRemoteError,
  collectNativeEngineDiagnostics,
  recordNativeEvent,
  recordNativeNamespace,
} from '@lody/shared/node/native-diagnostics';
import {
  BUG_REPORT_CLIENT_LOG_FILE_NAME,
  collectBugReportLogs,
  submitBugReportFromMachine,
} from './bug-report';

describe('collectBugReportLogs', () => {
  const tempDirs: string[] = [];

  const createTempLogDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-bug-report-'));
    tempDirs.push(dir);
    return dir;
  };

  const writeLog = (dir: string, name: string, content: string): void => {
    fs.writeFileSync(path.join(dir, name), name.endsWith('.gz') ? zlib.gzipSync(content) : content);
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const now = new Date(2026, 7, 7, 16, 54);

  it('collects a day that has rolled past `<date>.log`', async () => {
    const dir = createTempLogDir();
    // The regression: a busy machine has no `<date>.log` at all, so the report
    // shipped nothing for the day the user is reporting about.
    writeLog(dir, '2026-08-07.log.gz', 'today archived\n');
    writeLog(dir, '2026-08-07.log.1', 'today live\n');

    const parts = await collectBugReportLogs(now, dir);

    expect(parts.map((part) => part.fileName)).toEqual(['2026-08-07.log.gz', '2026-08-07.log.1']);
    expect(parts.map((part) => part.content)).toEqual(['today archived\n', 'today live\n']);
  });

  it('includes yesterday before today and skips days with no files', async () => {
    const dir = createTempLogDir();
    writeLog(dir, '2026-08-05.log', 'two days ago\n');
    writeLog(dir, '2026-08-06.log.gz', 'yesterday\n');
    writeLog(dir, '2026-08-07.log', 'today\n');

    const parts = await collectBugReportLogs(now, dir);

    expect(parts.map((part) => part.fileName)).toEqual(['2026-08-06.log.gz', '2026-08-07.log']);
  });

  it('spends the day budget on the newest rotations first', async () => {
    const dir = createTempLogDir();
    writeLog(dir, '2026-08-07.log.gz', 'x'.repeat(6 * 1024 * 1024));
    writeLog(dir, '2026-08-07.log.1', 'y'.repeat(3 * 1024 * 1024));

    const parts = await collectBugReportLogs(now, dir);
    const budget = 4 * 1024 * 1024;

    // The live rotation arrives whole; the archive only fills what is left, and
    // the day as a whole stays inside the budget the upload cap is derived from.
    expect(parts.map((part) => part.fileName)).toEqual(['2026-08-07.log.gz', '2026-08-07.log.1']);
    const live = parts[1];
    expect(live?.truncated).toBe(false);
    expect(live?.content.length).toBe(3 * 1024 * 1024);
    const archived = parts[0];
    expect(archived?.truncated).toBe(true);
    expect(archived?.content.length).toBe(budget - 3 * 1024 * 1024);
    expect(
      parts.reduce((total, part) => total + Buffer.byteLength(part.content, 'utf8'), 0)
    ).toBeLessThanOrEqual(budget);
  });
});

describe('submitBugReportFromMachine machine-access gate', () => {
  const baseArgs = {
    workspaceId: 'ws_1' as WorkspaceId,
    machineId: 'machine_1' as MachineId,
    description: 'something broke',
    requestToken: 'token',
    machineUserId: 'owner_user',
    token: 'cli-token',
    siteUrl: 'https://auth.example.test',
    logger: { info: () => {}, warn: () => {} },
    checkMachineAccess: vi.fn().mockResolvedValue({ allowed: true }),
  };

  it('denies non-owner requesters that fail the machine-access check', async () => {
    const checkMachineAccess = vi.fn().mockResolvedValue({ allowed: false, reason: 'not_visible' });
    const response = await submitBugReportFromMachine({
      ...baseArgs,
      reporterUserId: 'other_user',
      checkMachineAccess,
    });
    expect(response.success).toBe(false);
    expect(response.error).toContain('not allowed');
    expect(checkMachineAccess).toHaveBeenCalledWith({
      token: 'cli-token',
      workspaceId: 'ws_1',
      machineId: 'machine_1',
      requesterUserId: 'other_user',
    });
  });

  it('fails closed when the machine-access check errors', async () => {
    const checkMachineAccess = vi.fn().mockRejectedValue(new Error('convex unreachable'));
    const response = await submitBugReportFromMachine({
      ...baseArgs,
      reporterUserId: 'other_user',
      checkMachineAccess,
    });
    expect(response.success).toBe(false);
    expect(response.error).toContain('Could not verify machine access');
  });
});

describe('submitBugReportFromMachine client log', () => {
  const baseArgs = {
    workspaceId: 'ws_1' as WorkspaceId,
    machineId: 'machine_1' as MachineId,
    description: 'opening the diff reloads the app',
    requestToken: 'token',
    reporterUserId: 'owner_user',
    machineUserId: 'owner_user',
    token: 'cli-token',
    siteUrl: 'https://auth.example.test',
    logger: { info: () => {}, warn: () => {} },
    checkMachineAccess: vi.fn(),
  };

  const encode = (text: string) => {
    const compressed = zlib.gzipSync(Buffer.from(text, 'utf8'));
    return {
      encoding: 'gzip-base64' as const,
      data: compressed.toString('base64'),
      rawBytes: Buffer.byteLength(text, 'utf8'),
      compressedBytes: compressed.byteLength,
    };
  };

  /** Submit with an accepting backend and return the JSON body it received. */
  const submitAndCaptureBody = async (
    clientLog: Parameters<typeof submitBugReportFromMachine>[0]['clientLog']
  ): Promise<{ logContent?: string; logFileNames?: string[] }> => {
    let body: string | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body: string }) => {
        body = init.body;
        return { ok: true, status: 200, json: async () => ({ bugReportId: 'bug_1' }) };
      })
    );
    try {
      const response = await submitBugReportFromMachine({ ...baseArgs, clientLog });
      expect(response).toMatchObject({ success: true, bugReportId: 'bug_1' });
    } finally {
      vi.unstubAllGlobals();
    }
    return JSON.parse(body ?? '{}') as { logContent?: string; logFileNames?: string[] };
  };

  it('uploads the client log as its own section of the same report', async () => {
    const body = await submitAndCaptureBody(
      encode('2026-10-16T14:22:13.000Z ERROR error_boundary RootOutlet TypeError\n')
    );

    expect(body.logFileNames).toContain(BUG_REPORT_CLIENT_LOG_FILE_NAME);
    expect(body.logContent).toContain(
      `===== ${BUG_REPORT_CLIENT_LOG_FILE_NAME} =====\n2026-10-16T14:22:13.000Z ERROR error_boundary`
    );
  });

  it('adds no native engine section for a workspace that does not run on the engine', async () => {
    vi.stubEnv('LODY_NATIVE_WORKSPACE_META', '0');
    vi.stubEnv('LODY_NATIVE_E2EE', '0');
    try {
      const body = await submitAndCaptureBody(undefined);
      expect(body.logFileNames ?? []).not.toContain('native-engine.json');
      expect(body.logContent ?? '').not.toContain('native-engine.json');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('adds the native engine section, with its switch, for a workspace on the engine', async () => {
    vi.stubEnv('LODY_NATIVE_WORKSPACE_META', '1');
    vi.stubEnv('LODY_NATIVE_E2EE', '0');
    vi.stubEnv('LODY_NATIVE_ENGINE_SOURCE', 'setting');
    recordNativeNamespace('ws_1', 'none');
    try {
      const body = await submitAndCaptureBody(undefined);
      expect(body.logFileNames).toContain('native-engine.json');
      const section = body.logContent!.split('===== native-engine.json =====\n')[1]!;
      const parsed = NativeEngineDiagnosticsSchema.parse(JSON.parse(section.split('\n=====')[0]!));
      expect(parsed).toMatchObject({
        version: 1,
        switch: { workspaceMeta: true, encrypted: false, source: 'setting' },
        workspace: { attached: true },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('accepts every remote error class the device reports, and no free text', () => {
    const remote = {
      health: 'retrying',
      pendingOutbox: 1,
      unsealedOutbox: 0,
      sealedOutbox: 1,
      blockedRooms: 0,
      blockedOpen: 0,
      blockedSeal: 0,
      openFailures: 0,
    };
    const report = (lastErrorClass: unknown) => ({
      version: 1,
      switch: { workspaceMeta: true, encrypted: true, source: 'environment' },
      events: {},
      workspace: { attached: true, remotes: [{ ...remote, lastErrorClass }] },
      hostLog: [],
    });
    const samples = [
      'network error: error sending request for url (https://gw.test/x): invalid peer certificate: UnknownIssuer',
      'network error: error sending request for url (https://gw.test/x)',
      'unauthorized: token expired',
      'unknown: HTTP 503',
      'protocol error: unexpected frame',
    ];
    const classes = samples.map(classifyRemoteError);
    expect([...classes].sort()).toEqual([...NATIVE_REMOTE_ERROR_CLASSES].sort());
    for (const each of classes)
      expect(NativeEngineDiagnosticsSchema.safeParse(report(each)).success).toBe(true);
    expect(NativeEngineDiagnosticsSchema.safeParse(report(samples[0])).success).toBe(false);
  });

  it("accepts the engine's sync counts and every lifecycle event the device reports, and no IDs or absolute times", async () => {
    const now = Date.parse('2026-12-04T12:00:00.000Z');
    recordNativeNamespace('ws_sync', 'sse');
    recordNativeEvent('hostStall', now - 60_000);
    const client = {
      connectionState: 'connected',
      engineInfo: async () => ({
        protocolVersion: 2,
        version: '0.2.0-next.2',
        build: 'b',
        capabilities: ['diagnostics'],
      }),
      getRemoteStatus: async () => [
        {
          namespace: 'ws_sync',
          remoteId: 'cloud',
          health: 'current',
          pendingOutbox: 0,
          unsealedOutbox: 0,
          sealedOutbox: 0,
          blockedRooms: [],
        },
      ],
      getDiagnostics: async () => ({
        namespace: 'ws_sync',
        engineStartedAtMs: now - 3_600_000,
        liveTransport: 'sse',
        remotes: [
          {
            remoteId: 'cloud',
            liveRooms: { websocket: 0, sse: 3, longPoll: 1 },
            websocketFallbacks: 1,
            websocketReconnects: 2,
            lastPullAtMs: now - 120_000,
            lastPushAtMs: null,
          },
        ],
        openFailures: {
          decryptFailed: 1,
          badSignature: 0,
          unadmittedWriter: 0,
          missingKey: 0,
          noProvider: 0,
        },
      }),
    } as unknown as RepoClient;
    const report = await collectNativeEngineDiagnostics({
      switch: { workspaceMeta: true, encrypted: true, source: 'environment' },
      dataDir: path.join(os.tmpdir(), 'lody-bug-report-no-engine'),
      workspaceId: 'ws_sync',
      client,
      now,
    });
    const [remote] = report.workspace.remotes;
    expect(remote).toMatchObject({ lastPullMinutesAgo: 2, lastPushMinutesAgo: null });
    expect(report.events.hostStall).toEqual({ count: 1, minutesAgo: [1] });
    expect(NativeEngineDiagnosticsSchema.safeParse(report).success).toBe(true);
    const withRemote = (fields: Record<string, unknown>) => ({
      ...report,
      workspace: { ...report.workspace, remotes: [{ ...remote, ...fields }] },
    });
    expect(NativeEngineDiagnosticsSchema.safeParse(withRemote({ remoteId: 'cloud' })).success).toBe(
      false
    );
    expect(
      NativeEngineDiagnosticsSchema.safeParse(withRemote({ lastPullMinutesAgo: now - 120_000 }))
        .success
    ).toBe(false);
  });

  it('keeps the report when the client log does not decode, and says so', async () => {
    const valid = encode('client text');
    const body = await submitAndCaptureBody({ ...valid, rawBytes: valid.rawBytes + 1 });

    expect(body.logContent).toContain('[client log could not be decoded: raw size mismatch]');
  });
});
