import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { once } from 'node:events';
import { useTestDataDirectory } from './temporary-installation';

let tempDir: string | undefined;
let server: Server;
let bodies: unknown[];

describe('CLI exception ingestion using the real SDK', () => {
  beforeEach(async () => {
    vi.resetModules();
    bodies = [];
    server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const bytes = Buffer.concat(chunks);
        bodies.push(
          JSON.parse(
            (request.headers['content-encoding'] === 'gzip' ? gunzipSync(bytes) : bytes).toString()
          )
        );
        response.setHeader('content-type', 'application/json');
        response.end('{}');
      })().catch((error: Error) => response.destroy(error));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing listener');
    tempDir = await mkdtemp(join(tmpdir(), 'lody-sharing-'));
    useTestDataDirectory(tempDir);
    vi.stubEnv('LODY_ELECTRON_BOOTSTRAP', undefined);
    vi.stubEnv('LODY_REQUIRE_USAGE_SHARING_CHOICE', undefined);
    vi.stubEnv('LODY_ENV', 'production');
    vi.stubEnv('LODY_PLATFORM', 'cloud');
    vi.stubEnv('LODY_POSTHOG_KEY', 'synthetic-key');
    vi.stubEnv('POSTHOG_HOST', `http://127.0.0.1:${address.port}`);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  });

  it('is enabled by default on cloud CLI and honors unified account usage sharing opt-out', async () => {
    const { syncAccountUsageSharing, writeUsageSharing } =
      await import('@lody/shared/node/usage-sharing');
    const { captureCli, initCliAnalytics, flushCliAnalytics } =
      await import('../src/lib/analytics/posthog');
    const { captureException, isErrorReportingEnabled } = await import('../src/instrument');
    initCliAnalytics();
    expect(isErrorReportingEnabled()).toBe(true);

    captureCli('app/active');
    syncAccountUsageSharing(false);
    expect(isErrorReportingEnabled()).toBe(false);
    await captureException(new Error('off'));
    captureCli('cli/diagnostic');
    await flushCliAnalytics();
    expect(bodies).toEqual([]);

    writeUsageSharing(true);
    expect(isErrorReportingEnabled()).toBe(true);
    captureCli('app/launch');
    await flushCliAnalytics();
    expect(bodies).toMatchObject([{ batch: [{ event: 'app/launch' }] }]);
  });

  it('sends only the fixed error vocabulary, excluding original errors and extra fields', async () => {
    const { writeUsageSharing } = await import('@lody/shared/node/usage-sharing');
    writeUsageSharing(true);
    const { captureException, isErrorReportingEnabled } = await import('../src/instrument');
    expect(isErrorReportingEnabled()).toBe(true);
    await captureException(new TypeError('PRIVATE_ATTACHMENT_NAME'), {
      component: 'PRIVATE_PATH',
      extra: { error_code: 'e2ee_feature_unavailable', nested: { path: 'PRIVATE_CODE' } },
    });
    expect(bodies.length).toBeGreaterThan(0);
    const wire = JSON.stringify(bodies);
    expect(wire).not.toContain('PRIVATE_');
    expect(wire).toContain('e2ee_feature_unavailable');
    expect(wire).toContain('$exception');
    expect(wire).toContain('TypeError');
    expect(wire).not.toContain('machine_id');
    await captureException('OTHER_PRIVATE_ERROR', {
      extra: { error_code: 'PRIVATE_UNRECOGNIZED_CODE' },
    });
    expect(JSON.stringify(bodies)).not.toContain('PRIVATE_');
    expect(JSON.stringify(bodies)).toContain('redacted_exception');
  });

  it('uploads every CLI event with its properties except denylisted and SDK-reserved keys', async () => {
    const { writeUsageSharing } = await import('@lody/shared/node/usage-sharing');
    writeUsageSharing(true);
    const { initCliAnalytics, captureCli, flushCliAnalytics } =
      await import('../src/lib/analytics/posthog');
    initCliAnalytics();
    captureCli('session/init_completed', {
      session_id: 'synthetic_session',
      total_init_ms: 42,
      error_message: 'PRIVATE_PATH',
      path: 'PRIVATE_PATH',
      $lib: 'PRIVATE_SDK_OVERRIDE',
      platform: 'PRIVATE_PLATFORM',
    });
    captureCli(
      'acp/agent_config_used',
      { cli_type: 'custom', agent_type: 'my-agent', nested: { ok: true } },
      { tier: 'A' }
    );
    await flushCliAnalytics();
    expect(bodies).toHaveLength(1);
    expect(JSON.stringify(bodies)).not.toContain('PRIVATE_');
    expect(bodies[0]).toMatchObject({
      batch: [
        {
          event: 'session/init_completed',
          properties: {
            $lib: 'lody-cli',
            $process_person_profile: false,
            platform: 'cli',
            session_id: 'synthetic_session',
            total_init_ms: 42,
          },
        },
        {
          event: 'acp/agent_config_used',
          properties: {
            $lib: 'lody-cli',
            platform: 'cli',
            cli_type: 'custom',
            agent_type: 'my-agent',
            nested: { ok: true },
          },
        },
      ],
    });
  });

  it('reports a received Session create with its dispatch source and no status transitions', async () => {
    const { writeUsageSharing } = await import('@lody/shared/node/usage-sharing');
    writeUsageSharing(true);
    const { initCliAnalytics, flushCliAnalytics } = await import('../src/lib/analytics/posthog');
    initCliAnalytics();
    const { runSilentPromptTurn } = await import('./session-execution-service-helpers');
    await runSilentPromptTurn({
      sessionId: 'synthetic-create',
      hasPromptEventsForTurn: true,
      prepared: true,
      create: true,
      dispatchSource: 'crdt',
    });
    await flushCliAnalytics();
    const events = bodies.flatMap(
      (body) =>
        (body as { batch: Array<{ event: string; properties: Record<string, unknown> }> }).batch
    );
    expect(events.filter((event) => event.event === 'session/create_received')).toEqual([
      expect.objectContaining({
        properties: expect.objectContaining({
          session_id: 'synthetic-create',
          dispatch_source: 'crdt',
          cli_type: 'builtin',
          agent_type: 'codex',
          project_kind: 'none',
        }),
      }),
    ]);
    expect(events.map((event) => event.event)).not.toContain('session/status_changed');
  });

  it('honors DO_NOT_TRACK=1 for standalone cloud CLI telemetry', async () => {
    vi.stubEnv('DO_NOT_TRACK', '1');
    const { syncAccountUsageSharing } = await import('@lody/shared/node/usage-sharing');
    syncAccountUsageSharing(true);
    const { initCliAnalytics, captureCli, flushCliAnalytics } =
      await import('../src/lib/analytics/posthog');
    const { captureException, isErrorReportingEnabled } = await import('../src/instrument');
    initCliAnalytics();
    expect(isErrorReportingEnabled()).toBe(false);
    captureCli('app/launch', {}, { tier: 'A' });
    await captureException(new Error('PRIVATE_DNT'));
    await flushCliAnalytics();
    expect(bodies).toEqual([]);
  });

  it('keeps local OSS telemetry disabled despite inherited cloud variables', async () => {
    vi.stubEnv('LODY_PLATFORM', 'local');
    const { captureException, isErrorReportingEnabled } = await import('../src/instrument');
    expect(isErrorReportingEnabled()).toBe(false);
    await captureException(new Error('PRIVATE_LOCAL'));
    expect(bodies).toEqual([]);
  });

  it('binds opaque account user_id for cross-platform DAU deduplication and emits daily active once per UTC day', async () => {
    const { writeUsageSharing } = await import('@lody/shared/node/usage-sharing');
    writeUsageSharing(true);
    const { initCliAnalytics, setCliAnalyticsUserId, clearCliAnalyticsBuffer, flushCliAnalytics } =
      await import('../src/lib/analytics/posthog');
    const { createCliDailyActiveTracker } = await import('../src/commands/analytics-events');

    let nowMs = Date.UTC(2026, 11, 5, 10, 0, 0);
    setCliAnalyticsUserId('user_opaque_42');
    initCliAnalytics();
    const daily = createCliDailyActiveTracker(() => nowMs);

    expect(daily.recordIfNewDay({ auth_method: 'existing_credentials' })).toBe(true);
    expect(daily.recordIfNewDay({ auth_method: 'existing_credentials' })).toBe(false);
    nowMs = Date.UTC(2026, 11, 6, 0, 1, 0);
    expect(daily.recordIfNewDay({ auth_method: 'existing_credentials' })).toBe(true);
    await flushCliAnalytics();

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({
      batch: [
        {
          event: 'app/active',
          distinct_id: 'user_opaque_42',
          properties: {
            $lib: 'lody-cli',
            $process_person_profile: false,
            platform: 'cli',
            user_id: 'user_opaque_42',
          },
        },
        {
          event: 'app/active',
          distinct_id: 'user_opaque_42',
          properties: {
            $lib: 'lody-cli',
            $process_person_profile: false,
            platform: 'cli',
            user_id: 'user_opaque_42',
          },
        },
      ],
    });

    // Reject malformed/local synthetic IDs and clear buffered events on opt-out or account clear.
    nowMs = Date.UTC(2026, 11, 7, 1, 0, 0);
    expect(daily.recordIfNewDay()).toBe(true);
    clearCliAnalyticsBuffer();
    await flushCliAnalytics();
    expect(bodies).toHaveLength(1);

    setCliAnalyticsUserId('local:synthetic-id');
    nowMs = Date.UTC(2026, 11, 8, 1, 0, 0);
    expect(daily.recordIfNewDay()).toBe(true);
    await flushCliAnalytics();
    expect(bodies).toHaveLength(2);
    const secondBatch = (
      bodies[1] as { batch: Array<{ distinct_id: string; properties: Record<string, unknown> }> }
    ).batch;
    expect(secondBatch[0].distinct_id).not.toContain('local:');
    expect(secondBatch[0].properties.user_id).toBeUndefined();
  });

  it('keeps development telemetry disabled', async () => {
    vi.stubEnv('LODY_ENV', 'dev');
    const { captureException, isErrorReportingEnabled } = await import('../src/instrument');
    expect(isErrorReportingEnabled()).toBe(false);
    await captureException(new Error('PRIVATE_DEV'));
    expect(bodies).toEqual([]);
  });
});
