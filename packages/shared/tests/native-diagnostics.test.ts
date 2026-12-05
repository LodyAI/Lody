import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NamespaceDiagnostics, RemoteStatus, RepoClient } from '@loro-dev/loro-repo-client';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyRemoteError,
  collectNativeEngineDiagnostics,
  recordNativeEvent,
  recordNativeNamespace,
  resetNativeDiagnosticsForTest,
} from '../src/node/native-diagnostics';
import { createDocRoom } from '../src/node/native-docs';
import { connectNativeRepo } from '../src/node/native-repo';

const hostScript = fileURLToPath(new URL('./fixtures/native-repo-host.mjs', import.meta.url));
const launcher = () => ({ command: process.execPath, args: [hostScript] });

const PLAINTEXT = 'CANARY-PLAINTEXT-4f1c';
const TOKEN = 'eyJhbGciOiJFZERTQSJ9.CANARY-TOKEN-9a2e';
const KEY = 'CANARY-KEY-7d0b';
const PATH = '/home/CANARY-USER/secret';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  resetNativeDiagnosticsForTest();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {});
});

describe('native engine diagnostics', () => {
  it('report counts, times and states, and never key material, plaintext, tokens or paths', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'lody-native-diag-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const connection = await connectNativeRepo({ launcher, dataDir });
    cleanups.push(async () => {
      const { pid } = JSON.parse(await readFile(join(dataDir, 'engine.json'), 'utf8')) as {
        pid: number;
      };
      await connection.close();
      process.kill(pid, 'SIGTERM');
    });
    const { client } = connection;
    const ns = 'ws-diagnostics';
    await createDocRoom(client, ns, 'session-canary');
    await client.applyDocPatch(ns, { kind: 'loro_doc', id: 'session-canary' }, [
      { op: 'set', path: ['title'], value: `${PLAINTEXT} ${TOKEN} ${KEY}` },
    ]);
    recordNativeNamespace(ns, 'sse');
    // Another workspace on this device stays out of this workspace's report.
    recordNativeNamespace(`ws-OTHER-${PLAINTEXT}`, 'engine-default');
    const now = Date.parse('2026-11-30T12:00:00.000Z');
    recordNativeEvent('migrationFailure', now - 90 * 60_000);
    // A future host.log field must not reach the report unless it is allowlisted.
    await appendFile(
      join(dataDir, 'host.log'),
      `${JSON.stringify({
        at: '2026-11-30T11:30:00.000Z',
        event: 'start',
        pid: 4242,
        closedDescriptors: 3,
        hardening: {
          coreDumpsDisabled: true,
          platform: 'linux',
          seed: KEY,
          limitations: ['ptrace_scope_unavailable', `could not read ${PATH}`],
        },
        token: TOKEN,
        dataDir: PATH,
      })}\n`
    );
    // What the engine reports about a remote: its free text can carry anything.
    const blocked = (direction: 'seal' | 'open', openFailures: number) => ({
      room: { kind: 'loro_doc' as const, id: `session-${PLAINTEXT}` },
      direction,
      writer: `machine:${KEY}`,
      kind: 'decrypt_failed' as never,
      message: `cannot open ${PLAINTEXT} with ${KEY}`,
      openFailures,
    });
    const remote: RemoteStatus = {
      namespace: ns,
      remoteId: `https://streams.example/${TOKEN}`,
      health: 'protection_blocked',
      pendingOutbox: 7,
      unsealedOutbox: 2,
      sealedOutbox: 5,
      blockedRooms: [blocked('open', 3), blocked('seal', 0)],
      lastError: `401 Bearer ${TOKEN} at ${PATH}`,
    };
    /** What the engine counts for that remote, and for one this report does not list. */
    const activity = (remoteId: string, lastPullAtMs: number | null) => ({
      remoteId,
      liveRooms: { websocket: 1, sse: 4, longPoll: 2 },
      websocketFallbacks: 3,
      websocketReconnects: 5,
      lastPullAtMs,
      lastPushAtMs: null,
    });
    const reporting = new Proxy(client, {
      get: (target, property, receiver) =>
        property === 'getRemoteStatus'
          ? async (namespace: string) => [
              ...(await target.getRemoteStatus(namespace)),
              ...(namespace === ns ? [remote] : []),
            ]
          : property === 'getDiagnostics'
            ? async (namespace: string): Promise<NamespaceDiagnostics> => {
                const engine = await target.getDiagnostics(namespace);
                return {
                  ...engine,
                  remotes: [
                    ...engine.remotes,
                    activity(remote.remoteId, now - 3 * 60_000),
                    activity(`wss://${KEY}.example/${TOKEN}`, now),
                  ],
                  openFailures: {
                    ...engine.openFailures,
                    decryptFailed: 6,
                    missingKey: 2,
                    [`future-${PLAINTEXT}`]: 9,
                  } as NamespaceDiagnostics['openFailures'],
                };
              }
            : Reflect.get(target, property, receiver),
    }) as RepoClient;

    const diagnostics = await collectNativeEngineDiagnostics({
      switch: { workspaceMeta: true, encrypted: true, source: 'remote' },
      dataDir,
      workspaceId: ns,
      client: reporting,
      now,
    });
    const report = JSON.stringify(diagnostics);

    for (const secret of [
      PLAINTEXT,
      'CANARY-TOKEN',
      'eyJ',
      KEY,
      'CANARY-USER',
      'streams.example',
      ns,
      'OTHER',
      '2026-11-30',
      'pid',
    ])
      expect(report).not.toContain(secret);
    expect(diagnostics).toMatchObject({
      version: 1,
      switch: { source: 'remote' },
      connection: 'connected',
      engine: { version: expect.any(String) },
      events: {
        hostLaunch: { count: expect.any(Number) },
        migrationFailure: { count: 1, minutesAgo: [90] },
      },
      workspace: {
        attached: true,
        liveTransport: 'sse',
        remotes: [
          {
            health: 'protection_blocked',
            pendingOutbox: 7,
            unsealedOutbox: 2,
            sealedOutbox: 5,
            blockedRooms: 2,
            blockedOpen: 1,
            blockedSeal: 1,
            openFailures: 3,
            lastErrorClass: 'auth',
            liveRooms: { websocket: 1, sse: 4, longPoll: 2 },
            websocketFallbacks: 3,
            websocketReconnects: 5,
            lastPullMinutesAgo: 3,
            lastPushMinutesAgo: null,
          },
        ],
        openFailures: {
          decryptFailed: 6,
          badSignature: 0,
          unadmittedWriter: 0,
          missingKey: 2,
          noProvider: 0,
        },
      },
    });
    expect(diagnostics.workspace.remotes).toHaveLength(1);
    expect(report).not.toContain('Bearer');
    expect(diagnostics.hostLog.at(-1)).toEqual({
      minutesAgo: 30,
      event: 'start',
      closedDescriptors: 3,
      hardening: {
        coreDumpsDisabled: true,
        platform: 'linux',
        limitations: ['ptrace_scope_unavailable'],
      },
    });
  });

  it('still reports remotes when the engine cannot say what its sync has done', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'lody-native-diag-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const remote: RemoteStatus = {
      namespace: 'ws-diagnostics',
      remoteId: 'cloud',
      health: 'current',
      pendingOutbox: 1,
      unsealedOutbox: 0,
      sealedOutbox: 1,
      blockedRooms: [],
    };
    const engine = (capabilities: string[], getDiagnostics: () => Promise<never>) =>
      ({
        connectionState: 'connected',
        engineInfo: async () => ({
          protocolVersion: 2,
          version: '0.2.0',
          build: 'b',
          capabilities,
        }),
        getRemoteStatus: async () => [remote],
        getDiagnostics,
      }) as unknown as RepoClient;
    recordNativeNamespace('ws-diagnostics', 'engine-default');
    for (const client of [
      engine(['doc_list_fields'], () => {
        throw new Error('an engine without the capability is never asked');
      }),
      engine(['diagnostics'], () => Promise.reject(new Error('get_diagnostics failed'))),
    ]) {
      const diagnostics = await collectNativeEngineDiagnostics({
        switch: { workspaceMeta: true, encrypted: true, source: 'environment' },
        dataDir,
        workspaceId: 'ws-diagnostics',
        client,
      });
      expect(diagnostics.workspace).toEqual({
        attached: true,
        liveTransport: 'engine-default',
        remotes: [
          {
            health: 'current',
            pendingOutbox: 1,
            unsealedOutbox: 0,
            sealedOutbox: 1,
            blockedRooms: 0,
            blockedOpen: 0,
            blockedSeal: 0,
            openFailures: 0,
          },
        ],
      });
    }
  });

  it("names the class of a remote's last error, never its text", () => {
    const cases: Array<[string, string]> = [
      [
        'network error: error sending request for url (https://gw.test/ds/b/s/bootstrap): client error (Connect): invalid peer certificate: UnknownIssuer',
        'tls_untrusted',
      ],
      [
        'error sending request for url (https://gw.test/ds/b/ws%3Ameta/bootstrap): client error (Connect): invalid peer certificate: UnknownIssuer',
        'tls_untrusted',
      ],
      [
        'network error: error sending request for url (https://gw.test/ds/b/s/bootstrap)',
        'network',
      ],
      ['timeout (Connect): operation timed out', 'network'],
      ['protocol error: synthetic_offline', 'network'],
      ['unauthorized: token expired', 'auth'],
      ['unknown: HTTP 503 Service Unavailable', 'server'],
      ['protocol error: unexpected frame', 'other'],
    ];
    for (const [text, expected] of cases) expect(classifyRemoteError(text)).toBe(expected);
  });
});
