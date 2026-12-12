import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isSyncDiagnosticsRemoteDisabled,
  isValidSyncLogDate,
  SYNC_LOG_DEDUPE_WINDOW_MS,
  SYNC_LOG_MAX_UPLOAD_BYTES,
  SYNC_LOG_RATE_LIMIT_WINDOW_MS,
  validateSyncLogUploadCompletion,
  validateSyncLogUploadRequestCreation,
  validateSyncLogUploadUrlIssuance,
  type CompleteSyncLogUploadInput,
  type RequestSyncLogUploadUrlInput,
  type SyncLogRequestActorContext,
  type SyncLogUploadRequest,
} from '../src/sync-diagnostics';
import {
  createSyncLogOnDemandUploader,
  readSyncDiagnosticsOptIn,
  resolveSafeSyncLogPayload,
  SyncLogPathSecurityError,
  writeSyncDiagnosticsOptIn,
  type SyncLogUploadClient,
} from '../src/node/sync-diagnostics';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'sync-diag-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeRequest(overrides: Partial<SyncLogUploadRequest> = {}): SyncLogUploadRequest {
  const now = 1_700_000_000_000;
  return {
    requestId: 'req-1',
    workspaceId: 'ws-1',
    date: '2026-12-11',
    status: 'pending',
    createdAt: now - 1_000,
    expiresAt: now + 3_600_000,
    maxBytes: SYNC_LOG_MAX_UPLOAD_BYTES,
    ...overrides,
  };
}

function makeFakeClient(
  requests: SyncLogUploadRequest[] | (() => Promise<SyncLogUploadRequest[]>),
  overrides: Partial<SyncLogUploadClient> = {}
) {
  const urlCalls: RequestSyncLogUploadUrlInput[] = [];
  const uploadedPayloads: Array<{ url: string; body: Uint8Array }> = [];
  const completionCalls: CompleteSyncLogUploadInput[] = [];

  const client: SyncLogUploadClient = {
    listPendingRequests: async () => (typeof requests === 'function' ? requests() : requests),
    requestUploadUrl: async (input) => {
      urlCalls.push(input);
      return {
        uploadUrl: `https://uploads.example.test/${input.requestId}`,
        expiresAt: 1_700_000_600_000,
        headers: { 'Content-Type': 'application/zstd' },
        maxBytes: SYNC_LOG_MAX_UPLOAD_BYTES,
      };
    },
    uploadBytes: async ({ url, body }) => {
      uploadedPayloads.push({ url, body });
    },
    completeRequest: async (input) => {
      completionCalls.push(input);
    },
    ...overrides,
  };

  return { client, urlCalls, uploadedPayloads, completionCalls };
}

describe('sync-diagnostics shared protocol & validation', () => {
  it('validates YYYY-MM-DD dates strictly and rejects traversal or invalid calendar dates', () => {
    expect(isValidSyncLogDate('2026-12-11')).toBe(true);
    expect(isValidSyncLogDate('2024-02-29')).toBe(true);
    expect(isValidSyncLogDate('2026-02-30')).toBe(false);
    expect(isValidSyncLogDate('../2026-12-11')).toBe(false);
    expect(isValidSyncLogDate('2026-12-11/..')).toBe(false);
    expect(isValidSyncLogDate('2026-12-11\\secret')).toBe(false);
    expect(isValidSyncLogDate('2026-12-11.jsonl')).toBe(false);
  });

  it('hard-disables remote diagnostics in local and selfhost deployment modes', () => {
    expect(isSyncDiagnosticsRemoteDisabled({ platform: 'local' })).toBe(true);
    expect(isSyncDiagnosticsRemoteDisabled({ platform: 'cloud', deploymentMode: 'selfhost' })).toBe(
      true
    );
    expect(isSyncDiagnosticsRemoteDisabled({ platform: 'cloud', selfhostBuild: true })).toBe(true);
    expect(
      isSyncDiagnosticsRemoteDisabled({ platform: 'cloud', env: { LODY_SELFHOST: '1' } })
    ).toBe(true);
    expect(
      isSyncDiagnosticsRemoteDisabled({
        platform: 'cloud',
        env: { VITE_LODY_DEPLOYMENT_MODE: 'lody-selfhost' },
      })
    ).toBe(true);
    expect(isSyncDiagnosticsRemoteDisabled({ platform: 'cloud' })).toBe(false);
  });

  it('validates request creation, presigned URL issuance, and completion authorization', () => {
    const admin: SyncLogRequestActorContext = {
      userId: 'user-admin',
      isWorkspaceMember: true,
      isWorkspaceAdminOrOperator: true,
      deviceId: 'dev-1',
    };
    const member: SyncLogRequestActorContext = {
      userId: 'user-1',
      isWorkspaceMember: true,
      isWorkspaceAdminOrOperator: false,
      deviceId: 'dev-1',
    };
    const outsider: SyncLogRequestActorContext = {
      userId: 'user-out',
      isWorkspaceMember: false,
      isWorkspaceAdminOrOperator: false,
    };

    expect(
      validateSyncLogUploadRequestCreation({ workspaceId: 'ws-1', date: '2026-12-11' }, member)
    ).toMatchObject({ ok: false, code: 'unauthorized_operator_required' });
    expect(
      validateSyncLogUploadRequestCreation({ workspaceId: 'ws-1', date: '../2026-12-11' }, admin)
    ).toMatchObject({ ok: false, code: 'invalid_input' });
    const created = validateSyncLogUploadRequestCreation(
      { workspaceId: 'ws-1', date: '2026-12-11', targetUserId: 'user-1' },
      admin,
      1_700_000_000_000
    );
    expect(created.ok).toBe(true);

    const request = makeRequest({ targetUserId: 'user-1', targetDeviceId: 'dev-1' });
    expect(
      validateSyncLogUploadUrlIssuance(
        request,
        { requestId: 'req-1', workspaceId: 'ws-1', contentLengthBytes: 512 },
        outsider,
        1_700_000_000_000
      )
    ).toMatchObject({ ok: false, code: 'unauthorized_not_member' });

    expect(
      validateSyncLogUploadUrlIssuance(
        request,
        { requestId: 'req-1', workspaceId: 'ws-1', contentLengthBytes: 512 },
        { ...member, userId: 'user-2' },
        1_700_000_000_000
      )
    ).toMatchObject({ ok: false, code: 'unauthorized_target_mismatch' });

    expect(
      validateSyncLogUploadUrlIssuance(
        request,
        {
          requestId: 'req-1',
          workspaceId: 'ws-1',
          contentLengthBytes: SYNC_LOG_MAX_UPLOAD_BYTES + 1,
        },
        member,
        1_700_000_000_000
      )
    ).toMatchObject({ ok: false, code: 'oversize' });

    expect(
      validateSyncLogUploadUrlIssuance(
        request,
        { requestId: 'req-1', workspaceId: 'ws-1', contentLengthBytes: 512 },
        member,
        request.expiresAt + 1
      )
    ).toMatchObject({ ok: false, code: 'request_expired' });

    expect(
      validateSyncLogUploadUrlIssuance(
        request,
        { requestId: 'req-1', workspaceId: 'ws-1', contentLengthBytes: 512 },
        member,
        1_700_000_000_000
      )
    ).toMatchObject({ ok: true });

    expect(
      validateSyncLogUploadCompletion(
        { ...request, status: 'completed' },
        { requestId: 'req-1', workspaceId: 'ws-1', status: 'completed', uploadedBytes: 512 },
        member
      )
    ).toMatchObject({ ok: false, code: 'invalid_request_state' });

    expect(
      validateSyncLogUploadCompletion(
        request,
        {
          requestId: 'req-1',
          workspaceId: 'ws-1',
          status: 'rejected_oversize',
          uploadedBytes: SYNC_LOG_MAX_UPLOAD_BYTES + 100,
        },
        member
      )
    ).toMatchObject({ ok: true });
  });
});

describe('sync-diagnostics Node opt-in store', () => {
  it('defaults strictly to false and isolates from usage-sharing state', () => {
    const dataDir = makeTempDir();
    fs.writeFileSync(
      path.join(dataDir, 'usage-sharing'),
      'on:11111111-1111-1111-1111-111111111111'
    );
    expect(readSyncDiagnosticsOptIn({ dataDir, platform: 'cloud', env: {} })).toBe(false);

    writeSyncDiagnosticsOptIn(true, { dataDir, platform: 'cloud', env: {} });
    expect(readSyncDiagnosticsOptIn({ dataDir, platform: 'cloud', env: {} })).toBe(true);

    writeSyncDiagnosticsOptIn(false, { dataDir, platform: 'cloud', env: {} });
    expect(readSyncDiagnosticsOptIn({ dataDir, platform: 'cloud', env: {} })).toBe(false);
  });

  it('physically refuses opt-in in local and selfhost modes', () => {
    const dataDir = makeTempDir();
    writeSyncDiagnosticsOptIn(true, { dataDir, platform: 'cloud', env: {} });

    expect(readSyncDiagnosticsOptIn({ dataDir, platform: 'local', env: {} })).toBe(false);
    expect(
      readSyncDiagnosticsOptIn({ dataDir, platform: 'cloud', deploymentMode: 'selfhost', env: {} })
    ).toBe(false);
    expect(
      readSyncDiagnosticsOptIn({ dataDir, platform: 'cloud', env: { LODY_SELFHOST: '1' } })
    ).toBe(false);

    expect(() =>
      writeSyncDiagnosticsOptIn(true, { dataDir, platform: 'local', env: {} })
    ).toThrow();
    expect(() =>
      writeSyncDiagnosticsOptIn(true, {
        dataDir,
        platform: 'cloud',
        deploymentMode: 'selfhost',
        env: {},
      })
    ).toThrow();
  });
});

describe('SyncLogOnDemandUploader 6 frozen guardrails', () => {
  it('Guardrail 1: no-ops with zero network calls when opt-in is false or local/selfhost', async () => {
    const rootDir = makeTempDir();
    const syncLogDir = path.join(rootDir, 'sync-logs');
    const stateFilePath = path.join(rootDir, 'state.json');
    fs.mkdirSync(syncLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(syncLogDir, '2026-12-11.jsonl.zst'),
      zlib.zstdCompressSync(Buffer.from('{"v":1}\n'))
    );

    const listSpy = vi.fn(async () => [makeRequest()]);
    const { client, urlCalls, uploadedPayloads, completionCalls } = makeFakeClient(listSpy);

    const uploaderDefaultOff = createSyncLogOnDemandUploader({
      workspaceId: 'ws-1',
      syncLogDir,
      stateFilePath,
      platform: 'cloud',
      env: {},
      isOptedIn: () => false,
      client,
    });
    expect(await uploaderDefaultOff.pollAndProcessOnce()).toEqual({
      skipped: 'not_opted_in',
      results: [],
    });

    const uploaderLocal = createSyncLogOnDemandUploader({
      workspaceId: 'ws-1',
      syncLogDir,
      stateFilePath,
      platform: 'local',
      env: {},
      isOptedIn: () => true,
      client,
    });
    expect(await uploaderLocal.pollAndProcessOnce()).toEqual({
      skipped: 'remote_disabled',
      results: [],
    });

    const uploaderSelfhost = createSyncLogOnDemandUploader({
      workspaceId: 'ws-1',
      syncLogDir,
      stateFilePath,
      platform: 'cloud',
      deploymentMode: 'selfhost',
      env: {},
      isOptedIn: () => true,
      client,
    });
    expect(await uploaderSelfhost.pollAndProcessOnce()).toEqual({
      skipped: 'remote_disabled',
      results: [],
    });

    expect(listSpy).not.toHaveBeenCalled();
    expect(urlCalls).toHaveLength(0);
    expect(uploadedPayloads).toHaveLength(0);
    expect(completionCalls).toHaveLength(0);
  });

  it('Guardrail 2: resolves valid date files and rejects path traversal and symlinks', async () => {
    const rootDir = makeTempDir();
    const syncLogDir = path.join(rootDir, 'sync-logs');
    const outsideDir = path.join(rootDir, 'outside');
    const stateFilePath = path.join(rootDir, 'state.json');
    fs.mkdirSync(syncLogDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const secretFile = path.join(outsideDir, 'secret.jsonl.zst');
    fs.writeFileSync(secretFile, Buffer.from('secret'));
    fs.symlinkSync(secretFile, path.join(syncLogDir, '2026-12-10.jsonl.zst'));

    await expect(resolveSafeSyncLogPayload(syncLogDir, '../2026-12-11')).rejects.toBeInstanceOf(
      SyncLogPathSecurityError
    );
    await expect(resolveSafeSyncLogPayload(syncLogDir, '2026-12-10')).rejects.toMatchObject({
      code: 'symlink_rejected',
    });

    fs.writeFileSync(path.join(syncLogDir, '2026-12-11.jsonl'), '{"v":1,"ev":"pull_ok"}\n');

    const { client, urlCalls, uploadedPayloads, completionCalls } = makeFakeClient([
      makeRequest({ requestId: 'req-bad-date', date: '../outside' as string }),
      makeRequest({ requestId: 'req-symlink', date: '2026-12-10' }),
      makeRequest({ requestId: 'req-good-raw', date: '2026-12-11' }),
    ]);

    const uploader = createSyncLogOnDemandUploader({
      workspaceId: 'ws-1',
      syncLogDir,
      stateFilePath,
      platform: 'cloud',
      env: {},
      isOptedIn: () => true,
      now: () => 1_700_000_000_000,
      client,
    });

    const outcome = await uploader.pollAndProcessOnce();
    expect(outcome.results).toEqual([
      { requestId: 'req-bad-date', status: 'rejected_invalid_path' },
      { requestId: 'req-symlink', status: 'rejected_invalid_path' },
      {
        requestId: 'req-good-raw',
        status: 'completed',
        uploadedBytes: uploadedPayloads[0]!.body.byteLength,
      },
    ]);
    expect(urlCalls).toHaveLength(1);
    expect(uploadedPayloads).toHaveLength(1);
    expect(zlib.zstdDecompressSync(uploadedPayloads[0]!.body).toString('utf8')).toBe(
      '{"v":1,"ev":"pull_ok"}\n'
    );
    expect(completionCalls.map((c) => [c.requestId, c.status])).toEqual([
      ['req-bad-date', 'failed'],
      ['req-symlink', 'failed'],
      ['req-good-raw', 'completed'],
    ]);
  });

  it('Guardrail 3: enforces <= 10 MiB limit and reports rejected_oversize without requesting upload URL', async () => {
    const rootDir = makeTempDir();
    const syncLogDir = path.join(rootDir, 'sync-logs');
    const stateFilePath = path.join(rootDir, 'state.json');
    fs.mkdirSync(syncLogDir, { recursive: true });

    const exactLimitBytes = Buffer.alloc(SYNC_LOG_MAX_UPLOAD_BYTES, 0x61);
    const overLimitBytes = Buffer.alloc(SYNC_LOG_MAX_UPLOAD_BYTES + 1, 0x62);
    fs.writeFileSync(path.join(syncLogDir, '2026-12-10.jsonl.zst'), exactLimitBytes);
    fs.writeFileSync(path.join(syncLogDir, '2026-12-11.jsonl.zst'), overLimitBytes);

    const { client, urlCalls, uploadedPayloads, completionCalls } = makeFakeClient([
      makeRequest({ requestId: 'req-oversize', date: '2026-12-11' }),
      makeRequest({ requestId: 'req-exact', date: '2026-12-10' }),
    ]);

    const uploader = createSyncLogOnDemandUploader({
      workspaceId: 'ws-1',
      syncLogDir,
      stateFilePath,
      platform: 'cloud',
      env: {},
      isOptedIn: () => true,
      now: () => 1_700_000_000_000,
      client,
    });

    const outcome = await uploader.pollAndProcessOnce();
    expect(outcome.results).toEqual([
      {
        requestId: 'req-oversize',
        status: 'rejected_oversize',
        byteLength: SYNC_LOG_MAX_UPLOAD_BYTES + 1,
      },
      {
        requestId: 'req-exact',
        status: 'completed',
        uploadedBytes: SYNC_LOG_MAX_UPLOAD_BYTES,
      },
    ]);
    expect(urlCalls).toHaveLength(1);
    expect(urlCalls[0]?.requestId).toBe('req-exact');
    expect(uploadedPayloads).toHaveLength(1);
    expect(completionCalls).toEqual([
      {
        requestId: 'req-oversize',
        workspaceId: 'ws-1',
        status: 'rejected_oversize',
        uploadedBytes: SYNC_LOG_MAX_UPLOAD_BYTES + 1,
        errorCode: 'oversize',
      },
      {
        requestId: 'req-exact',
        workspaceId: 'ws-1',
        status: 'completed',
        uploadedBytes: SYNC_LOG_MAX_UPLOAD_BYTES,
      },
    ]);
  });

  it('Guardrail 4: persists 14-day requestId deduplication across instances', async () => {
    const rootDir = makeTempDir();
    const syncLogDir = path.join(rootDir, 'sync-logs');
    const stateFilePath = path.join(rootDir, 'state.json');
    fs.mkdirSync(syncLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(syncLogDir, '2026-12-11.jsonl.zst'),
      zlib.zstdCompressSync(Buffer.from('{"v":1}\n'))
    );

    let clock = 1_700_000_000_000;
    const { client, urlCalls, uploadedPayloads } = makeFakeClient([
      makeRequest({ requestId: 'req-dup', expiresAt: clock + 30 * 24 * 60 * 60 * 1000 }),
    ]);

    const firstRun = createSyncLogOnDemandUploader({
      workspaceId: 'ws-1',
      syncLogDir,
      stateFilePath,
      platform: 'cloud',
      env: {},
      isOptedIn: () => true,
      now: () => clock,
      client,
    });
    expect((await firstRun.pollAndProcessOnce()).results[0]?.status).toBe('completed');
    expect(uploadedPayloads).toHaveLength(1);

    clock += SYNC_LOG_DEDUPE_WINDOW_MS - 1;
    const secondRun = createSyncLogOnDemandUploader({
      workspaceId: 'ws-1',
      syncLogDir,
      stateFilePath,
      platform: 'cloud',
      env: {},
      isOptedIn: () => true,
      now: () => clock,
      client,
    });
    expect((await secondRun.pollAndProcessOnce()).results).toEqual([
      { requestId: 'req-dup', status: 'skipped_duplicate' },
    ]);
    expect(urlCalls).toHaveLength(1);
    expect(uploadedPayloads).toHaveLength(1);

    clock += 2;
    const afterWindow = createSyncLogOnDemandUploader({
      workspaceId: 'ws-1',
      syncLogDir,
      stateFilePath,
      platform: 'cloud',
      env: {},
      isOptedIn: () => true,
      now: () => clock,
      client,
    });
    expect((await afterWindow.pollAndProcessOnce()).results[0]?.status).toBe('completed');
    expect(uploadedPayloads).toHaveLength(2);
  });

  it('Guardrail 5: limits device to <= 2 uploads per 24h and silently skips the 3rd', async () => {
    const rootDir = makeTempDir();
    const syncLogDir = path.join(rootDir, 'sync-logs');
    const stateFilePath = path.join(rootDir, 'state.json');
    fs.mkdirSync(syncLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(syncLogDir, '2026-12-11.jsonl.zst'),
      zlib.zstdCompressSync(Buffer.from('{"v":1}\n'))
    );

    let clock = 1_700_000_000_000;
    const { client, urlCalls, uploadedPayloads, completionCalls } = makeFakeClient([
      makeRequest({ requestId: 'req-1', expiresAt: clock + 10 * 24 * 60 * 60 * 1000 }),
      makeRequest({ requestId: 'req-2', expiresAt: clock + 10 * 24 * 60 * 60 * 1000 }),
      makeRequest({ requestId: 'req-3', expiresAt: clock + 10 * 24 * 60 * 60 * 1000 }),
    ]);

    const uploader = createSyncLogOnDemandUploader({
      workspaceId: 'ws-1',
      syncLogDir,
      stateFilePath,
      platform: 'cloud',
      env: {},
      isOptedIn: () => true,
      now: () => clock,
      client,
    });

    const first = await uploader.pollAndProcessOnce();
    expect(first.results.map((r) => [r.requestId, r.status])).toEqual([
      ['req-1', 'completed'],
      ['req-2', 'completed'],
      ['req-3', 'skipped_rate_limited'],
    ]);
    expect(urlCalls).toHaveLength(2);
    expect(uploadedPayloads).toHaveLength(2);
    expect(completionCalls.map((c) => c.requestId)).toEqual(['req-1', 'req-2']);

    clock += SYNC_LOG_RATE_LIMIT_WINDOW_MS + 1;
    const after24h = await uploader.pollAndProcessOnce();
    expect(after24h.results).toEqual([
      { requestId: 'req-1', status: 'skipped_duplicate' },
      { requestId: 'req-2', status: 'skipped_duplicate' },
      {
        requestId: 'req-3',
        status: 'completed',
        uploadedBytes: uploadedPayloads[2]!.body.byteLength,
      },
    ]);
  });

  it('Guardrail 6: retries upload at most once with backoff, then abandons with zero writes to sync-logs/', async () => {
    const rootDir = makeTempDir();
    const syncLogDir = path.join(rootDir, 'sync-logs');
    const stateFilePath = path.join(rootDir, 'state.json');
    fs.mkdirSync(syncLogDir, { recursive: true });
    const logPath = path.join(syncLogDir, '2026-12-11.jsonl.zst');
    fs.writeFileSync(logPath, zlib.zstdCompressSync(Buffer.from('{"v":1}\n')));

    expect(() =>
      createSyncLogOnDemandUploader({
        workspaceId: 'ws-1',
        syncLogDir,
        stateFilePath: path.join(syncLogDir, 'upload-state.json'),
        platform: 'cloud',
        env: {},
        client: makeFakeClient([]).client,
      })
    ).toThrow();

    const sleepCalls: number[] = [];
    let attemptCount = 0;
    const { client: flakyClient, completionCalls: flakyCompletions } = makeFakeClient(
      [makeRequest({ requestId: 'req-flaky' })],
      {
        uploadBytes: async () => {
          attemptCount += 1;
          if (attemptCount === 1) {
            throw new Error('transient network error');
          }
        },
      }
    );

    const flakyUploader = createSyncLogOnDemandUploader({
      workspaceId: 'ws-1',
      syncLogDir,
      stateFilePath,
      platform: 'cloud',
      env: {},
      isOptedIn: () => true,
      now: () => 1_700_000_000_000,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      retryBackoffMs: 250,
      client: flakyClient,
    });
    const flakyResult = await flakyUploader.pollAndProcessOnce();
    expect(flakyResult.results[0]?.status).toBe('completed');
    expect(attemptCount).toBe(2);
    expect(sleepCalls).toEqual([250]);
    expect(flakyCompletions).toHaveLength(1);

    const hardFailSleeps: number[] = [];
    let hardFailUploads = 0;
    const { client: failClient, completionCalls: failCompletions } = makeFakeClient(
      [makeRequest({ requestId: 'req-hard-fail' })],
      {
        uploadBytes: async () => {
          hardFailUploads += 1;
          throw new Error('persistent 500');
        },
      }
    );
    const failUploader = createSyncLogOnDemandUploader({
      workspaceId: 'ws-1',
      syncLogDir,
      stateFilePath,
      platform: 'cloud',
      env: {},
      isOptedIn: () => true,
      now: () => 1_700_000_001_000,
      sleep: async (ms) => {
        hardFailSleeps.push(ms);
      },
      retryBackoffMs: 500,
      client: failClient,
    });
    const failOutcome = await failUploader.pollAndProcessOnce();
    expect(failOutcome.results).toEqual([{ requestId: 'req-hard-fail', status: 'failed' }]);
    expect(hardFailUploads).toBe(2);
    expect(hardFailSleeps).toEqual([500]);
    expect(failCompletions).toEqual([
      {
        requestId: 'req-hard-fail',
        workspaceId: 'ws-1',
        status: 'failed',
        errorCode: 'upload_failed',
      },
    ]);
    expect(fs.readdirSync(syncLogDir)).toEqual(['2026-12-11.jsonl.zst']);
  });
});
