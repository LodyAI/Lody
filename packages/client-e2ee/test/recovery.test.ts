import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ledgerSignerFor } from './ledger-signer';
import { Cause, Effect, Exit, Layer, ManagedRuntime, Result } from 'effect';
import { TestClock } from 'effect/testing';
import { ConvexHttpClient } from 'convex/browser';
import { ConvexError } from 'convex/values';
import { IDBDatabase, IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { clientRecoveryJournal } from '../src/recovery-journal';
import { makeClientRecovery, recoveryFailure } from '../src/recovery';
import { makeRecoveryWorkspaces, type RecoveryWorkspaceProgress } from '../src/recovery-workspaces';
import type { RecoveryVaultCiphertextDto } from '@lody/cloud-api';
import { RecoveryVaults } from '@lody/e2ee-core';
import { RecoveryVaultLocalStore, RecoveryVaultStore } from '@lody/e2ee-core/services';
import { decodeRecoveryVaultCiphertext, encodeRecoveryVaultCiphertext } from '@lody/e2ee-core/host';
import { Bytes, parseRecoveryFile, signGenesisRecord } from '@lody/e2ee-core/protocol';
import { importBrowserDevice } from '@lody/e2ee-core/adapters/browser-crypto';
import { personalEntryPins } from '../src/entry-pins';
import { recoveryWorkspacesPort } from '../src/recovery-port';
import type { E2eePasskeyPort } from '@lody/platform/e2ee-passkey';
import { createHmac } from 'node:crypto';

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  vi.stubGlobal('location', { origin: 'https://lody.ai' });
});
afterEach(() => vi.unstubAllGlobals());
function fixture() {
  const entries = new Map<string, RecoveryVaultCiphertextDto>();
  let index: RecoveryVaultCiphertextDto | null = null;
  let vaultId: string | null = null;
  let intercept: ((path: string) => Promise<unknown> | undefined) | undefined;
  let current: { accountId: string; sessionId: string } | null = {
    accountId: 'abc',
    sessionId: 'login',
  };
  const paths: string[] = [];
  const client = new ConvexHttpClient('https://synthetic.test', {
    fetch: async (_url, init) => {
      const {
        path,
        args: [args],
      } = JSON.parse(String(init?.body));
      paths.push(path);
      const intercepted = intercept?.(path);
      let value: unknown;
      if (intercepted) value = await intercepted;
      else if (path === 'e2eeMembers:workspaces')
        value = [{ id: 'w1', name: 'Alpha', genesisHash: 'a'.repeat(64) }];
      else if (path === 'e2eeRecoveryVault:hasAccountVault') value = { exists: vaultId !== null };
      else if (path === 'e2eeRecoveryVault:replacementState')
        value = { current: vaultId, replacing: null };
      else if (path === 'e2eeRecoveryVault:putImmutable') {
        vaultId = args.vaultId;
        entries.set(args.entry.entryId, args.entry);
        value = { ok: true };
      } else if (path === 'e2eeRecoveryVault:readEntry') value = entries.get(args.entryId) ?? null;
      else if (path === 'e2eeRecoveryVault:readEntries') {
        const ids = args.entryIds as string[];
        if (ids.length > 8) throw new Error('e2ee_recovery_vault_invalid');
        value = ids.map((id) => entries.get(id) ?? null);
      } else if (path === 'e2eeRecoveryVault:deleteUnreferenced') {
        entries.delete(args.entryId);
        value = { ok: true };
      } else if (path === 'e2eeRecoveryVault:readIndex') value = index;
      else if (path === 'e2eeRecoveryVault:compareAndSwapIndex') {
        index = args.next;
        value = { outcome: 'Committed' };
      } else throw new Error('unexpected synthetic operation: ' + path);
      return new Response(JSON.stringify({ status: 'success', value }), {
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const options = {
    platform: 'web' as const,
    accountId: 'abc',
    sessionId: 'login',
    currentSession: () => current,
    enabled: () => true,
    client,
  };
  const service = makeClientRecovery(options);
  const journal = new Map<string, Uint8Array>();
  /** Another host's vault on the same account: core writes the file with that host's locator. */
  const seedVault = (locator: string) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const created = yield* (yield* RecoveryVaults).create({ locator });
          vaultId = created.vault.vaultId;
          return created.recoveryFile.slice();
        })
      ).pipe(
        Effect.provide(
          RecoveryVaults.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(RecoveryVaultStore, {
                  putImmutable: (_vault, entry) =>
                    Effect.sync(() => {
                      entries.set(entry.entryId, encodeRecoveryVaultCiphertext(entry));
                    }),
                  readEntry: (_vault, entryId) => {
                    const stored = entries.get(entryId);
                    return stored
                      ? Effect.fromResult(decodeRecoveryVaultCiphertext(stored))
                      : Effect.succeed(null);
                  },
                  readIndex: () => Effect.succeed(null),
                  compareAndSwapIndex: () => Effect.succeed('Conflict' as const),
                  deleteUnreferenced: () => Effect.void,
                }),
                Layer.succeed(RecoveryVaultLocalStore, {
                  read: (key) => Effect.succeed(journal.get(key) ?? null),
                  list: () => Effect.succeed([]),
                  compareAndSwap: (key, _expected, next) =>
                    Effect.sync(() => {
                      journal.set(key, next.slice());
                      return 'Committed' as const;
                    }),
                })
              )
            )
          )
        )
      )
    );
  return {
    options,
    service,
    entries,
    paths,
    seedVault,
    vaultId: () => vaultId,
    setIntercept: (next?: (path: string) => Promise<unknown> | undefined) => {
      intercept = next;
    },
    logout: () => {
      current = null;
    },
  };
}
it.each([
  [new ConvexError({ code: 'e2ee_recovery_conflict' }), 'e2ee_recovery_conflict'],
  [new ConvexError({ code: 'authentication' }), 'e2ee_recovery_authentication'],
  [new TypeError('Failed to fetch'), 'e2ee_recovery_unavailable'],
])(
  'reports the recovery service failure without requesting a backup file',
  async (failure, code) => {
    const f = fixture();
    f.setIntercept((path) =>
      path === 'e2eeRecoveryVault:hasAccountVault' ? Promise.reject(failure) : undefined
    );
    await expect(
      Effect.runPromise(
        f.service.create(async () => {
          throw new Error('should not ask the user to save a file');
        })
      )
    ).rejects.toThrow(code);
    expect(f.paths).toEqual(['e2eeRecoveryVault:hasAccountVault']);
  }
);

it('reads the recovery status in two round trips, each sent as one concurrent group', async () => {
  const f = fixture();
  await f.seedVault('https://lody.ai');
  f.paths.length = 0;
  const unexpected = async () => {
    throw new Error('unexpected command');
  };
  const workspaces = makeRecoveryWorkspaces({
    ...f.options,
    commands: {
      restore: unexpected,
      setup: unexpected,
      revokeOtherRecoveryDevices: unexpected,
      ledgerDevices: async () => [],
      abandonRecovery: unexpected,
    },
  });
  const groups = [
    ['e2eeRecoveryVault:replacementState', 'e2eeMembers:workspaces'],
    ['e2eeRecoveryVault:readEntry', 'e2eeRecoveryVault:readEntries', 'e2eeRecoveryVault:readIndex'],
  ].map((paths) => ({ waiting: new Set(paths), all: Promise.withResolvers<void>(), paths }));
  const replies: Record<string, () => unknown> = {
    'e2eeRecoveryVault:replacementState': () => ({ current: f.vaultId(), replacing: null }),
    'e2eeMembers:workspaces': () => [{ id: 'w1', name: 'Alpha', genesisHash: 'a'.repeat(64) }],
    'e2eeRecoveryVault:readEntry': () => f.entries.get(f.vaultId()!) ?? null,
    'e2eeRecoveryVault:readEntries': () => Array(8).fill(null),
    'e2eeRecoveryVault:readIndex': () => null,
  };
  f.setIntercept((path) => {
    const group = groups.find(({ paths }) => paths.includes(path))!;
    group.waiting.delete(path);
    if (group.waiting.size === 0) group.all.resolve();
    return group.all.promise.then(replies[path]);
  });
  await expect(Effect.runPromise(workspaces.plan())).resolves.toMatchObject({
    hasVault: true,
    methods: { hasFile: true, hasPassword: false },
    uncovered: [{ id: 'w1', name: 'Alpha' }],
  });
});

for (const surface of ['vault', 'workspaces'] as const) {
  it.each([
    ['transient', null, undefined],
    ['logout', null, 'e2ee_recovery_cancelled'],
    ['403', new Error('HTTP 403'), 'e2ee_recovery_failed'],
    ['ConvexError', new ConvexError('HTTP 503 business refusal'), 'e2ee_recovery_failed'],
    ['560', new Error('HTTP 560'), 'e2ee_recovery_failed'],
    ['exhausted', null, 'e2ee_recovery_unavailable'],
    [
      'unavailable',
      new ConvexError({ code: 'e2ee_recovery_unavailable' }),
      'e2ee_recovery_unavailable',
    ],
    ['conflict', new ConvexError({ code: 'e2ee_recovery_conflict' }), 'e2ee_recovery_conflict'],
  ] as const)(`${surface} handles %s in Web recovery`, async (scenario, refusal, code) => {
    const f = fixture();
    const workspaces = makeRecoveryWorkspaces({
      ...f.options,
      commands: {
        restore: async () => {
          throw new Error('unexpected restore');
        },
        setup: async () => {
          throw new Error('unexpected setup');
        },
        revokeOtherRecoveryDevices: async () => {
          throw new Error('unexpected revoke');
        },
        ledgerDevices: async () => [],
        abandonRecovery: async () => {
          throw new Error('unexpected abandon');
        },
      },
    });
    const clock = ManagedRuntime.make(TestClock.layer({ warningDelay: '1 hour' }));
    try {
      await clock.context();
      const started = Promise.withResolvers<void>();
      const path =
        surface === 'vault'
          ? 'e2eeRecoveryVault:hasAccountVault'
          : 'e2eeRecoveryVault:replacementState';
      let attempts = 0;
      f.setIntercept((requested) => {
        if (requested !== path) return undefined;
        if (++attempts > 2 && scenario !== 'exhausted') return undefined;
        started.resolve();
        return Promise.reject(refusal ?? new Error('HTTP 503'));
      });
      let fileSaved = false;
      const work: Effect.Effect<unknown, unknown> =
        surface === 'vault'
          ? f.service.create(async (bytes) => {
              fileSaved = true;
              return bytes.slice();
            })
          : workspaces.plan();
      const pending = clock.runPromiseExit(work);
      await started.promise;
      if (scenario === 'logout') f.logout();
      await clock.runPromise(TestClock.adjust(1200));
      const exit = await pending;
      if (code) {
        if (Exit.isSuccess(exit)) throw new Error('expected recovery to fail');
        expect(Cause.squash(exit.cause)).toMatchObject({ message: code });
        expect(attempts).toBe(scenario === 'exhausted' ? 4 : 1);
        expect(fileSaved).toBe(false);
      } else {
        expect(exit).toMatchObject({
          _tag: 'Success',
          value:
            surface === 'vault'
              ? { workspaces: 0, vaultId: expect.any(String) }
              : { hasVault: false, uncovered: [{ id: 'w1', name: 'Alpha' }] },
        });
        expect(attempts).toBe(3);
        expect(fileSaved).toBe(surface === 'vault');
      }
    } finally {
      await clock.dispose();
    }
  });
}

it('first browser login creates an empty vault after file readback, and the saved file reopens it', async () => {
  const f = fixture();
  let file = new Uint8Array();
  let borrowed: Uint8Array | undefined;
  expect(
    await Effect.runPromise(
      f.service.create(async (bytes) => {
        expect(f.entries.size).toBe(0);
        borrowed = bytes;
        file = bytes.slice();
        return bytes.slice();
      })
    )
  ).toEqual({ workspaces: 0, passkeys: [], vaultId: expect.any(String) });
  expect(borrowed!.every((value) => value === 0)).toBe(true);
  expect(await Effect.runPromise(f.service.list({ file }))).toEqual({
    workspaces: 0,
    passkeys: [],
  });
  const originalEntries = [...f.entries];
  await expect(
    Effect.runPromise(f.service.create(async (bytes) => bytes.slice()))
  ).rejects.toBeDefined();
  expect([...f.entries]).toEqual(originalEntries);
  file.fill(0);
});
it.each(['mismatched-file', 'logout'] as const)(
  'does not upload a new vault after %s during file confirmation',
  async (reason) => {
    const f = fixture();
    await expect(
      Effect.runPromise(
        f.service.create(async (bytes) => {
          if (reason === 'logout') f.logout();
          const read = bytes.slice();
          if (reason === 'mismatched-file') read[read.length - 1] ^= 1;
          return read;
        })
      )
    ).rejects.toBeDefined();
    expect([...f.entries]).toEqual([]);
  }
);
it('bounds hung vault and workspace recovery RPCs at 90s while preserving 30s Unconfirmed slow relays', async () => {
  const f = fixture();
  let file = new Uint8Array();
  await Effect.runPromise(
    f.service.create(async (bytes) => {
      file = bytes.slice();
      return bytes.slice();
    })
  );
  const clock = ManagedRuntime.make(TestClock.layer({ warningDelay: '1 hour' }));
  try {
    await clock.context();
    // 1. A permanently hung vault read fails at 90s and releases the serial command permit.
    let listEntered!: () => void;
    const listStarted = new Promise<void>((resolve) => {
      listEntered = resolve;
    });
    f.setIntercept((path) => {
      if (path !== 'e2eeRecoveryVault:readIndex') return undefined;
      listEntered();
      return new Promise(() => {});
    });
    const hungList = clock.runPromise(f.service.list({ file }));
    hungList.catch(() => undefined);
    await listStarted;
    await clock.runPromise(TestClock.adjust(89_999));
    const early = await Promise.race([
      hungList.then(
        () => 'settled',
        () => 'settled'
      ),
      new Promise((resolve) => setTimeout(resolve, 0)).then(() => 'waiting'),
    ]);
    expect(early).toBe('waiting');
    await clock.runPromise(TestClock.adjust(1));
    await expect(hungList).rejects.toThrow('e2ee_recovery_unavailable');

    f.setIntercept(undefined);
    expect(await clock.runPromise(f.service.list({ file }))).toEqual({
      workspaces: 0,
      passkeys: [],
    });

    // 2. In makeRecoveryWorkspaces, a slow 45s RPC reports Unconfirmed at 30s and still succeeds,
    // while a permanently hung 90s RPC settles as Failed and releases the active session.
    const workspaces = makeRecoveryWorkspaces({
      ...f.options,
      commands: {
        restore: async () => {
          throw new Error('unused');
        },
        setup: async () => ({ outcome: 'Committed', recoverable: true }),
        revokeOtherRecoveryDevices: async () => ({ outcome: 'Committed' }),
        ledgerDevices: async () => [],
        abandonRecovery: async () => ({ outcome: 'Committed' }),
      },
    });
    let resolveSlow!: (value: unknown) => void;
    const slowStarted = new Promise<void>((resolve) => {
      f.setIntercept((path) =>
        path === 'e2eeRecoveryVault:replacementState'
          ? new Promise((r) => {
              resolveSlow = r;
              resolve();
            })
          : undefined
      );
    });
    const observed: RecoveryWorkspaceProgress[] = [];
    const slowBatch = clock.runPromise(
      workspaces.setup({ file }, ['w1'], (next) => observed.push(next))
    );
    await slowStarted;
    await clock.runPromise(TestClock.adjust(30_000));
    expect(observed.at(-1)).toEqual({
      results: [{ workspaceId: 'w1', name: 'Alpha', outcome: 'Unconfirmed' }],
      waiting: false,
      pending: true,
    });
    await clock.runPromise(TestClock.adjust(15_000));
    resolveSlow({ current: f.vaultId(), replacing: null });
    expect(await slowBatch).toEqual([
      { workspaceId: 'w1', name: 'Alpha', outcome: 'not-admitted' },
    ]);

    let hungEntered!: () => void;
    const hungStarted = new Promise<void>((resolve) => {
      hungEntered = resolve;
    });
    f.setIntercept((path) => {
      if (path !== 'e2eeRecoveryVault:replacementState') return undefined;
      hungEntered();
      return new Promise(() => {});
    });
    const hungBatch = clock.runPromise(workspaces.setup({ file }, ['w1']));
    await hungStarted;
    await clock.runPromise(TestClock.adjust(90_000));
    expect(await hungBatch).toEqual([
      { workspaceId: 'w1', name: 'Alpha', outcome: 'Failed', code: 'e2ee_recovery_unavailable' },
    ]);

    f.setIntercept(undefined);
    expect(await clock.runPromise(workspaces.setup({ file }, ['w1']))).toEqual([
      { workspaceId: 'w1', name: 'Alpha', outcome: 'not-admitted' },
    ]);
  } finally {
    file.fill(0);
    await clock.dispose();
  }
});
it('sets, rotates and removes the vault password wrap from a browser login, keeping the file', async () => {
  const f = fixture();
  let file = new Uint8Array();
  const { vaultId } = await Effect.runPromise(
    f.service.create(async (bytes) => {
      file = bytes.slice();
      return bytes.slice();
    })
  );
  try {
    const first = 'correct horse battery';
    const second = 'staple orbit lantern';
    await Effect.runPromise(f.service.setPassword({ file }, first));
    const clock = ManagedRuntime.make(TestClock.layer({ warningDelay: '1 hour' }));
    try {
      await clock.context();
      const started = Promise.withResolvers<void>();
      let interrupted = false;
      const lookupStart = f.paths.length;
      f.setIntercept((path) => {
        if (path === 'e2eeRecoveryVault:readEntries')
          return Promise.reject(
            new ConvexError('Could not find public function e2eeRecoveryVault:readEntries')
          );
        if (path === 'e2eeRecoveryVault:readEntry' && !interrupted) {
          interrupted = true;
          started.resolve();
          return Promise.reject(new Error('HTTP 503'));
        }
        return undefined;
      });
      const opened = clock.runPromiseExit(f.service.list({ password: first }));
      await started.promise;
      await clock.runPromise(TestClock.adjust(100));
      const exit = await opened;
      expect(Exit.isSuccess(exit) && exit.value.workspaces).toBe(0);
      expect(
        f.paths.slice(lookupStart).filter((path) => path === 'e2eeRecoveryVault:readEntries')
      ).toHaveLength(1);
    } finally {
      f.setIntercept(undefined);
      await clock.dispose();
    }
    expect(await Effect.runPromise(f.service.methods(vaultId))).toMatchObject({
      hasFile: true,
      hasPassword: true,
    });
    await Effect.runPromise(f.service.setPassword({ password: first }, second));
    await expect(Effect.runPromise(f.service.list({ password: first }))).rejects.toBeDefined();
    expect(await Effect.runPromise(f.service.list({ password: second }))).toMatchObject({
      workspaces: 0,
    });
    expect(await Effect.runPromise(f.service.removePassword({ file }))).toEqual({
      removed: true,
      pending: false,
    });
    await expect(Effect.runPromise(f.service.list({ password: second }))).rejects.toBeDefined();
    expect(await Effect.runPromise(f.service.list({ file }))).toMatchObject({ workspaces: 0 });
  } finally {
    file.fill(0);
  }
}, 120_000);

it('one Lody Cloud recovery file opens on Web, mobile and desktop-shaped hosts of the same site', async () => {
  const web = fixture();
  let file = new Uint8Array();
  await Effect.runPromise(
    web.service.create(async (bytes) => {
      file = bytes.slice();
      return bytes.slice();
    })
  );
  const written = parseRecoveryFile(file);
  written.unlock.fill(0);
  expect(written.locator).toBe('https://lody.ai');
  vi.stubGlobal('location', { origin: 'capacitor://localhost' });
  const mobile = makeClientRecovery({
    ...web.options,
    platform: 'mobile',
    serviceLocator: 'https://LODY.ai/',
  });
  expect(await Effect.runPromise(mobile.list({ file }))).toEqual({ workspaces: 0, passkeys: [] });
  file.fill(0);
  const desktop = fixture();
  const desktopFile = await desktop.seedVault('https://lody.ai');
  const desktopMobile = makeClientRecovery({
    ...desktop.options,
    platform: 'mobile',
    serviceLocator: 'https://lody.ai',
  });
  expect(await Effect.runPromise(desktopMobile.list({ file: desktopFile }))).toEqual({
    workspaces: 0,
    passkeys: [],
  });
  desktopFile.fill(0);
});
it.each([
  ['another service', 'https://staging.example'],
  ['a legacy account-ID locator', 'abc'],
  ['a legacy Convex deployment locator', 'https://synthetic.convex.cloud'],
])('a recovery file from %s fails closed before any vault read', async (_name, locator) => {
  const f = fixture();
  const file = await f.seedVault(locator);
  const before = f.paths.length;
  await expect(Effect.runPromise(f.service.list({ file }))).rejects.toThrow(
    'e2ee_recovery_authentication'
  );
  expect(f.paths.slice(before)).toEqual([]);
  file.fill(0);
});
it('a host without an HTTP(S) site origin refuses recovery before cloud or journal access', async () => {
  vi.stubGlobal('location', { origin: 'capacitor://localhost' });
  const f = fixture();
  await expect(Effect.runPromise(f.service.list({ file: new Uint8Array(8) }))).rejects.toThrow(
    'e2ee_recovery_disabled'
  );
  expect(f.paths).toEqual([]);
  expect(await indexedDB.databases()).toEqual([]);
});

it('createWithPassword skips redundant reopen, methods batches slot reads, and SecurityError maps to storage', async () => {
  expect(recoveryFailure(new DOMException('Storage blocked', 'SecurityError')).message).toBe(
    'e2ee_recovery_storage'
  );
  const f = fixture();
  const created = await Effect.runPromise(f.service.createWithPassword('correct horse battery'));
  expect(created.vaultId).toMatch(/^[0-9a-f]{64}$/);
  expect(f.paths.filter((path) => path === 'e2eeRecoveryVault:putImmutable')).toHaveLength(1);
  expect(f.paths.filter((path) => path === 'e2eeRecoveryVault:readEntry')).toHaveLength(2);
  expect(f.paths.filter((path) => path === 'e2eeRecoveryVault:readEntries')).toHaveLength(0);
  expect(f.paths.filter((path) => path === 'e2eeRecoveryVault:readIndex')).toHaveLength(1);
  expect(f.paths.filter((path) => path === 'e2eeRecoveryVault:compareAndSwapIndex')).toHaveLength(
    1
  );

  const beforeMethods = f.paths.length;
  const methods = await Effect.runPromise(f.service.methods(created.vaultId));
  expect(methods).toEqual({ hasFile: false, hasPassword: true, hasPasskey: false });
  const methodPaths = f.paths.slice(beforeMethods);
  expect(methodPaths.filter((path) => path === 'e2eeRecoveryVault:readEntries')).toHaveLength(1);
  expect(methodPaths.filter((path) => path === 'e2eeRecoveryVault:readEntry')).toHaveLength(1);
  expect(methodPaths.filter((path) => path === 'e2eeRecoveryVault:readIndex')).toHaveLength(1);
}, 30_000);

function syntheticPasskeyPort(): E2eePasskeyPort {
  const credentials: { id: string; userHandle: Uint8Array; secret: Buffer }[] = [];
  return {
    available: async () => true,
    register: async (input) => {
      const id = Buffer.alloc(16, credentials.length + 1).toString('base64url');
      credentials.push({
        id,
        userHandle: new Uint8Array(input.userHandle),
        secret: Buffer.alloc(32, credentials.length + 5),
      });
      return { credentialId: id, prfEnabled: true };
    },
    authenticate: async (input) => {
      const chosen =
        input.allowCredentialIds.length > 0
          ? credentials.find((c) => input.allowCredentialIds.includes(c.id))
          : credentials.at(-1);
      if (!chosen) throw new Error('missing synthetic passkey');
      const prf = createHmac('sha256', chosen.secret).update(input.prfInput).digest();
      return {
        credentialId: chosen.id,
        userHandle: new Uint8Array(chosen.userHandle),
        userVerified: true,
        prfFirst: new Uint8Array(prf),
      };
    },
  };
}

function replacementFixture(options?: { readonly passkey?: E2eePasskeyPort }) {
  const entriesByVault = new Map<string, Map<string, RecoveryVaultCiphertextDto>>();
  const indexByVault = new Map<string, RecoveryVaultCiphertextDto | null>();
  let currentVault: string | null = null;
  let replacingVault: string | null = null;
  let listed = [{ id: 'w1', name: 'Alpha', genesisHash: 'a'.repeat(64) }];
  const vaultEntries = (id: string) => {
    let map = entriesByVault.get(id);
    if (!map) {
      map = new Map();
      entriesByVault.set(id, map);
    }
    return map;
  };
  const mutations: string[] = [];
  const client = new ConvexHttpClient('https://synthetic.test', {
    fetch: async (_url, init) => {
      const {
        path,
        args: [args],
      } = JSON.parse(String(init?.body));
      mutations.push(path);
      let value: unknown;
      if (path === 'e2eeMembers:workspaces') value = listed;
      else if (path === 'e2eeRecoveryVault:hasAccountVault')
        value = { exists: currentVault !== null };
      else if (path === 'e2eeRecoveryVault:replacementState')
        value = { current: currentVault, replacing: replacingVault };
      else if (path === 'e2eeRecoveryVault:reserveReplacementVault') {
        if (!currentVault) throw new Error('e2ee_recovery_missing');
        if (replacingVault) throw new Error('e2ee_recovery_replacing');
        replacingVault = String(args.vaultId);
        value = { ok: true };
      } else if (path === 'e2eeRecoveryVault:finishReplacement') {
        if (
          currentVault !== args.oldVaultId ||
          replacingVault !== args.newVaultId ||
          !indexByVault.get(String(args.newVaultId))
        )
          throw new Error('e2ee_recovery_conflict');
        currentVault = String(args.newVaultId);
        replacingVault = null;
        value = { ok: true };
      } else if (path === 'e2eeRecoveryVault:abandonReplacement') {
        if (replacingVault !== args.vaultId) throw new Error('e2ee_recovery_conflict');
        replacingVault = null;
        value = { ok: true };
      } else if (path === 'e2eeRecoveryVault:putImmutable') {
        const id = String(args.vaultId);
        if (!currentVault && !replacingVault) currentVault = id;
        vaultEntries(id).set(args.entry.entryId, args.entry);
        value = { ok: true };
      } else if (path === 'e2eeRecoveryVault:readEntry') {
        value = vaultEntries(String(args.vaultId)).get(String(args.entryId)) ?? null;
      } else if (path === 'e2eeRecoveryVault:readEntries') {
        const map = vaultEntries(String(args.vaultId));
        value = (args.entryIds as string[]).map((id) => map.get(id) ?? null);
      } else if (path === 'e2eeRecoveryVault:readIndex') {
        value = indexByVault.get(String(args.vaultId)) ?? null;
      } else if (path === 'e2eeRecoveryVault:compareAndSwapIndex') {
        indexByVault.set(String(args.vaultId), args.next);
        value = { outcome: 'Committed' };
      } else if (path === 'e2eeRecoveryVault:deleteUnreferenced') {
        vaultEntries(String(args.vaultId)).delete(String(args.entryId));
        value = { ok: true };
      } else throw new Error('unexpected synthetic operation: ' + path);
      return new Response(JSON.stringify({ status: 'success', value }), {
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  return {
    client,
    mutations,
    state: () => ({ current: currentVault, replacing: replacingVault }),
    setState: (next: { current: string | null; replacing: string | null }) => {
      currentVault = next.current;
      replacingVault = next.replacing;
    },
    /** What the service says from now on that this account has. */
    list: (next: typeof listed) => {
      listed = next;
    },
    entriesByVault,
    indexByVault,
    passkey: options?.passkey,
  };
}

async function seedReadyPin(accountId: string, workspaceId: string) {
  const pins = personalEntryPins('lody-e2ee:web:v1:entry-pins');
  const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
  const offer = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const device = yield* importBrowserDevice({
          signingPrivate: new Uint8Array(32).fill(7),
          encryptionPrivate: new Uint8Array(32).fill(8),
        });
        const signed = yield* signGenesisRecord({
          signer: yield* ledgerSignerFor(device),
          initialKey: Result.getOrThrow(Bytes.epochKey(new Uint8Array(32).fill(9))),
          membershipId: Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(7))),
          userId: Result.getOrThrow(Bytes.userId(new Uint8Array(32).fill(8))),
        });
        return {
          version: 1 as const,
          workspaceId,
          genesisHash: toHex(signed.genesis.toBytes()),
          genesisRecordHex: toHex(signed.record),
          endorser: toHex(device.publicKey.toBytes()),
          membershipId: toHex(new Uint8Array(16).fill(7)),
          pairingSessionId: toHex(new Uint8Array(16).fill(10)),
        };
      })
    )
  );
  try {
    await Effect.runPromise(pins.prepare(accountId, offer));
    await Effect.runPromise(pins.finish(accountId, offer, 'ready'));
  } finally {
    pins.close();
  }
}

it('one-step replaces vaults across file->password->passkey->file and resumes mid-way Pending crash on state.replacing only', async () => {
  const passkey = syntheticPasskeyPort();
  const f = replacementFixture({ passkey });
  await seedReadyPin('abc', 'w1');
  let setupOutcome: 'Committed' | 'Pending' = 'Committed';
  const calls: string[] = [];
  const engine = makeRecoveryWorkspaces({
    platform: 'web',
    accountId: 'abc',
    sessionId: 'login',
    currentSession: () => ({ accountId: 'abc', sessionId: 'login' }),
    enabled: () => true,
    client: f.client,
    passkey,
    commands: {
      restore: async () => {
        throw new Error('unused');
      },
      setup: async (_ws, input) => {
        calls.push(`setup:${input.vault.vaultId}`);
        return { outcome: setupOutcome, recoverable: setupOutcome === 'Committed' };
      },
      revokeOtherRecoveryDevices: async (_ws, input) => {
        calls.push(`revoke:${input.vault.vaultId}`);
        return { outcome: 'Committed' };
      },
      ledgerDevices: async () => [],
      abandonRecovery: async (_ws, input) => {
        calls.push(`abandon:${input.vaultId}`);
        return { outcome: 'Committed' };
      },
    },
  });
  let file1 = new Uint8Array();
  let file2 = new Uint8Array();
  const created = await Effect.runPromise(
    engine.create(async (bytes) => {
      file1 = bytes.slice();
      return bytes.slice();
    })
  );
  const v1 = created.vaultId;
  expect(f.state()).toEqual({ current: v1, replacing: null });

  const r1 = await Effect.runPromise(
    engine.replaceVault({
      create: { method: 'password', password: 'new-vault-passphrase-1' },
      compromised: false,
    })
  );
  expect(r1).toEqual({ outcome: 'Committed', proven: ['w1'] });
  const v2 = f.state().current!;
  expect(v2).not.toBe(v1);
  expect(f.state().replacing).toBeNull();
  expect((await Effect.runPromise(engine.plan())).methods).toEqual({
    hasFile: false,
    hasPassword: true,
    hasPasskey: false,
  });

  const r2 = await Effect.runPromise(
    engine.replaceVault({
      create: { method: 'passkey', label: 'YubiKey' },
      compromised: false,
    })
  );
  expect(r2).toEqual({ outcome: 'Committed', proven: ['w1'] });
  const v3 = f.state().current!;
  expect(v3).not.toBe(v2);
  expect((await Effect.runPromise(engine.plan())).methods).toEqual({
    hasFile: false,
    hasPassword: false,
    hasPasskey: true,
  });

  setupOutcome = 'Pending';
  const pending = await Effect.runPromise(
    engine.replaceVault({
      create: {
        method: 'file',
        saveAndRead: async (bytes) => {
          file2 = bytes.slice();
          return bytes.slice();
        },
      },
      compromised: false,
    })
  );
  expect(pending).toEqual({ outcome: 'Pending', step: 'setup', workspace: 'Alpha' });
  const v4 = f.state().replacing!;
  expect(v4).toMatch(/^[0-9a-f]{64}$/);
  expect(f.state().current).toBe(v3);

  const planMid = await Effect.runPromise(engine.plan());
  expect(planMid.replacing).toBe(true);
  expect(planMid.replacingMethods).toEqual({
    hasFile: true,
    hasPassword: false,
    hasPasskey: false,
  });

  setupOutcome = 'Committed';
  await expect(
    Effect.runPromise(
      engine.continueReplacement({ unlock: { file: file1.slice() }, compromised: false })
    )
  ).rejects.toThrow('e2ee_recovery_authentication');

  const unwiredPort = recoveryWorkspacesPort({
    engine: async () => engine,
    run: (program) => Effect.runPromise(program),
    chooseFile: () => Promise.resolve(null),
    defaultLabel: async () => 'Browser',
    saveFile: async (bytes) => bytes.slice(),
  });
  expect(unwiredPort.replacement).toBeNull();

  let chooseCalledSync = false;
  const port = recoveryWorkspacesPort({
    engine: async () => engine,
    run: (program) => Effect.runPromise(program),
    chooseFile: () => {
      chooseCalledSync = true;
      return Promise.resolve(file2.slice());
    },
    defaultLabel: async () => 'Browser',
    saveFile: async (bytes) => bytes.slice(),
    supportsReplacement: true,
  });
  const continuePromise = port.replacement!.continue({ compromised: false, method: 'file' });
  expect(chooseCalledSync).toBe(true);
  expect(await continuePromise).toEqual({ outcome: 'Committed', proven: ['w1'] });
  expect(f.state()).toEqual({ current: v4, replacing: null });

  file1.fill(0);
  file2.fill(0);
  engine.dispose();
}, 60_000);

it('reports shell-vault replacingMethods all-false for abandon, infers passkey rev-0, and fails closed on corrupt pins or non-access-loss errors', async () => {
  const f = replacementFixture();
  await seedReadyPin('abc', 'w1');
  let failSetupWith: unknown = null;
  const abandonedVaults: string[] = [];
  const engine = makeRecoveryWorkspaces({
    platform: 'web',
    accountId: 'abc',
    sessionId: 'login',
    currentSession: () => ({ accountId: 'abc', sessionId: 'login' }),
    enabled: () => true,
    client: f.client,
    commands: {
      restore: async () => {
        throw new Error('unused');
      },
      setup: async () => {
        if (failSetupWith) throw failSetupWith;
        return { outcome: 'Committed', recoverable: true };
      },
      revokeOtherRecoveryDevices: async () => ({ outcome: 'Committed' }),
      ledgerDevices: async () => [],
      abandonRecovery: async (_ws, input) => {
        abandonedVaults.push(input.vaultId);
        return { outcome: 'Committed' };
      },
    },
  });

  const v1 = (await Effect.runPromise(engine.create(async (b) => b.slice()))).vaultId;
  const shellId = '1'.repeat(64);
  f.setState({ current: v1, replacing: shellId });

  const shellPlan = await Effect.runPromise(engine.plan());
  expect(shellPlan.replacing).toBe(true);
  expect(shellPlan.replacingMethods).toEqual({
    hasFile: false,
    hasPassword: false,
    hasPasskey: false,
  });

  f.indexByVault.set(shellId, {
    ...f.entriesByVault.get(v1)!.get(v1)!,
    entryId: 'a'.repeat(64),
    revision: 0,
  });
  const inferredPlan = await Effect.runPromise(engine.plan());
  expect(inferredPlan.replacingMethods).toEqual({
    hasFile: false,
    hasPassword: false,
    hasPasskey: true,
  });
  f.indexByVault.delete(shellId);

  expect(await Effect.runPromise(engine.abandonReplacement())).toEqual({ outcome: 'Committed' });
  expect(abandonedVaults).toEqual([shellId]);
  expect(f.state()).toEqual({ current: v1, replacing: null });

  failSetupWith = new Error('transient_disk_error');
  const finishBefore = f.mutations.filter(
    (m) => m === 'e2eeRecoveryVault:finishReplacement'
  ).length;
  await expect(
    Effect.runPromise(
      engine.replaceVault({
        create: { method: 'file', saveAndRead: async (b) => b.slice() },
        compromised: false,
      })
    )
  ).rejects.toThrow('e2ee_recovery_failed');
  expect(f.mutations.filter((m) => m === 'e2eeRecoveryVault:finishReplacement')).toHaveLength(
    finishBefore
  );
  failSetupWith = null;
  await Effect.runPromise(engine.abandonReplacement());

  const dbReq = indexedDB.open('lody-e2ee:web:v1:entry-pins', 1);
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    dbReq.onsuccess = () => resolve(dbReq.result);
    dbReq.onerror = () => reject(dbReq.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('pins', 'readwrite');
    tx.objectStore('pins').put({ broken: true }, JSON.stringify(['abc', 'w-corrupt']));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();

  await expect(
    Effect.runPromise(
      engine.replaceVault({
        create: { method: 'file', saveAndRead: async (b) => b.slice() },
        compromised: false,
      })
    )
  ).rejects.toThrow('e2ee_recovery_storage');
  expect(f.state().replacing).toBeNull();
  expect(f.mutations.filter((m) => m === 'e2eeRecoveryVault:finishReplacement')).toHaveLength(
    finishBefore
  );
  engine.dispose();
}, 60_000);

it('commits an empty rev-0 index on 0-covered-workspaces file replacement so Convex finishReplacement succeeds', async () => {
  const f = replacementFixture();
  const engine = makeRecoveryWorkspaces({
    platform: 'web',
    accountId: 'abc',
    sessionId: 'login',
    currentSession: () => ({ accountId: 'abc', sessionId: 'login' }),
    enabled: () => true,
    client: f.client,
    commands: {
      restore: async () => {
        throw new Error('unused');
      },
      setup: async () => ({ outcome: 'Committed', recoverable: true }),
      revokeOtherRecoveryDevices: async () => ({ outcome: 'Committed' }),
      ledgerDevices: async () => [],
      abandonRecovery: async () => ({ outcome: 'Committed' }),
    },
  });
  const v1 = (await Effect.runPromise(engine.create(async (b) => b.slice()))).vaultId;
  const replaced = await Effect.runPromise(
    engine.replaceVault({
      create: { method: 'file', saveAndRead: async (b) => b.slice() },
      compromised: false,
    })
  );
  expect(replaced).toEqual({ outcome: 'Committed', proven: [] });
  expect(f.state().current).not.toBe(v1);
  expect(f.state().replacing).toBeNull();
  expect(f.indexByVault.get(f.state().current!)).toBeTruthy();
  engine.dispose();
});

it('does not name a workspace as proven that the service drops from its list for the replacement', async () => {
  const f = replacementFixture();
  const both = ['w1', 'w2'].map((id) => ({ id, name: id, genesisHash: 'a'.repeat(64) }));
  for (const { id } of both) await seedReadyPin('abc', id);
  f.list(both);
  const engine = makeRecoveryWorkspaces({
    platform: 'web',
    accountId: 'abc',
    sessionId: 'login',
    currentSession: () => ({ accountId: 'abc', sessionId: 'login' }),
    enabled: () => true,
    client: f.client,
    commands: {
      restore: async () => {
        throw new Error('unused');
      },
      setup: async () => ({ outcome: 'Committed', recoverable: true }),
      revokeOtherRecoveryDevices: async () => ({ outcome: 'Committed' }),
      ledgerDevices: async () => [],
      abandonRecovery: async () => ({ outcome: 'Committed' }),
    },
  });
  const replace = () =>
    Effect.runPromise(
      engine.replaceVault({
        create: { method: 'file', saveAndRead: async (b) => b.slice() },
        compromised: false,
      })
    );
  const old = (await Effect.runPromise(engine.create(async (b) => b.slice()))).vaultId;
  const plan = await Effect.runPromise(engine.plan());
  expect(plan.covered.map(({ id }) => id)).toEqual(['w1', 'w2']);

  f.list(both.slice(1));
  expect(await replace()).toEqual({ outcome: 'Committed', proven: ['w2'] });
  expect(f.state()).toEqual({ current: expect.not.stringContaining(old), replacing: null });

  f.list(both);
  expect(await replace()).toEqual({ outcome: 'Committed', proven: ['w1', 'w2'] });
  engine.dispose();
});

it.each([
  ['InvalidStateError', 'e2ee_recovery_exists'],
  ['SecurityError', 'e2ee_recovery_prf-unavailable'],
  ['NotSupportedError', 'e2ee_recovery_prf-unavailable'],
] as const)(
  'translates passkey %s to %s without turning it into storage failure',
  async (errorName, expected) => {
    const f = fixture();
    const passkey: E2eePasskeyPort = {
      available: async () => true,
      register: async () => {
        throw new DOMException('passkey error', errorName);
      },
      authenticate: async () => {
        throw new DOMException('passkey error', errorName);
      },
    };
    const service = makeClientRecovery({ ...f.options, passkey });
    await expect(Effect.runPromise(service.createWithPasskey('Test'))).rejects.toThrow(expected);
  }
);

it('creates the first passkey vault and uses it in the same command with only two passkey prompts', async () => {
  const f = fixture();
  const synthetic = syntheticPasskeyPort();
  const prompts: string[] = [];
  const passkey: E2eePasskeyPort = {
    available: synthetic.available,
    register: (input) => {
      prompts.push('register');
      return synthetic.register(input);
    },
    authenticate: (input) => {
      prompts.push('authenticate');
      return synthetic.authenticate(input);
    },
  };
  const service = makeClientRecovery({ ...f.options, passkey });
  let announced: string | undefined;
  const used = await Effect.runPromise(
    service.withVault(
      {
        createPasskey: '  Work   Mac ',
        onCreated: (vaultId) => {
          announced = vaultId;
        },
      },
      true,
      (vault) => Effect.map(vault.listPasskeys(), (rows) => ({ vaultId: vault.vaultId, rows }))
    )
  );
  // Registration, then the assertion that proves PRF; no third prompt to reopen the vault.
  expect(prompts).toEqual(['register', 'authenticate']);
  expect(used.vaultId).toBe(f.vaultId());
  expect(announced).toBe(used.vaultId);
  expect(used.rows.map((row) => row.label)).toEqual(['Work Mac']);
  // A later unlock opens that same vault with the passkey just registered.
  prompts.length = 0;
  const reopened = await Effect.runPromise(
    service.withVault('passkey', false, (vault) => Effect.succeed(vault.vaultId))
  );
  expect(reopened).toBe(used.vaultId);
  expect(prompts).toEqual(['authenticate']);
  // An account that already has a vault is refused before any prompt.
  prompts.length = 0;
  await expect(
    Effect.runPromise(
      service.withVault({ createPasskey: 'Another' }, false, () => Effect.succeed(null))
    )
  ).rejects.toThrow('e2ee_recovery_exists');
  expect(prompts).toEqual([]);
});

it('forwards passkey signalUnknown through makeClientRecovery on pre-write failure', async () => {
  const f = fixture();
  const signaled: Array<{ rpId: string; credentialId: string }> = [];
  const passkey: E2eePasskeyPort = {
    available: async () => true,
    register: async () => ({ credentialId: 'AQIDBAUGBwgJCgsMDQ4PEA', prfEnabled: false }),
    authenticate: async () => {
      throw new Error('authenticate should not be called');
    },
    signalUnknown: async (req) => {
      signaled.push(req);
    },
  };
  const service = makeClientRecovery({ ...f.options, passkey });
  await expect(Effect.runPromise(service.createWithPasskey('Test'))).rejects.toThrow(
    'e2ee_recovery_prf-unavailable'
  );
  expect(signaled).toEqual([{ rpId: 'lody.ai', credentialId: 'AQIDBAUGBwgJCgsMDQ4PEA' }]);
});

it('allows recovery journal writes when IDBTransaction.durability is undefined and rejects downgraded durability', async () => {
  const original = IDBDatabase.prototype.transaction;
  let mode: 'undefined' | 'default' = 'undefined';
  const spy = vi
    .spyOn(IDBDatabase.prototype, 'transaction')
    .mockImplementation(function (this: IDBDatabase, storeNames, txMode, options) {
      const tx = original.call(this, storeNames, txMode, options);
      Object.defineProperty(tx, 'durability', {
        configurable: true,
        get: () => (mode === 'undefined' ? undefined : 'default'),
      });
      return tx;
    });
  try {
    const runCas = () =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const journal = yield* clientRecoveryJournal('acc-durability', () => {}, 'web');
            return yield* journal.compareAndSwap('k', null, new Uint8Array([1, 2, 3]));
          })
        )
      );
    await expect(runCas()).resolves.toBe('Committed');
    mode = 'default';
    await expect(runCas()).rejects.toThrow();
  } finally {
    spy.mockRestore();
  }
});

it('fails plan with e2ee_recovery_storage when local entry pins cannot be read', async () => {
  const f = fixture();
  const original = IDBDatabase.prototype.transaction;
  const spy = vi
    .spyOn(IDBDatabase.prototype, 'transaction')
    .mockImplementation(function (this: IDBDatabase, storeNames, txMode, options) {
      if (this.name.includes('entry-pins') && txMode === 'readonly') {
        throw new DOMException('blocked', 'SecurityError');
      }
      return original.call(this, storeNames, txMode, options);
    });
  try {
    const workspaces = makeRecoveryWorkspaces({
      ...f.options,
      commands: {
        restore: async () => {
          throw new Error('unused');
        },
        setup: async () => {
          throw new Error('unused');
        },
        revokeOtherRecoveryDevices: async () => {
          throw new Error('unused');
        },
        ledgerDevices: async () => [],
        abandonRecovery: async () => {
          throw new Error('unused');
        },
      },
    });
    await expect(Effect.runPromise(workspaces.plan())).rejects.toThrow('e2ee_recovery_storage');
  } finally {
    spy.mockRestore();
  }
});

it('keeps a passkey vault the port created when the backup step that follows cannot run', async () => {
  // The vault exists once both prompts finished; a later failure (here the workspace list)
  // must not report the creation as failed, or a retry would only hit `exists`.
  const engine = {
    createWithPasskeyAndSetup: (
      _label: string,
      _ids: readonly string[],
      _observe: unknown,
      onCreated?: (vaultId: string) => void
    ) =>
      Effect.flatMap(
        Effect.sync(() => onCreated?.('vault-1')),
        () => Effect.fail(new Error('e2ee_recovery_unavailable'))
      ),
  };
  const port = recoveryWorkspacesPort({
    engine: async () => engine as never,
    run: (program) => Effect.runPromise(program),
    chooseFile: () => Promise.resolve(null),
    defaultLabel: async () => 'Browser',
    saveFile: async (bytes) => bytes.slice(),
  });
  expect(await port.createWithPasskey!('Work Mac', 'here')).toEqual({
    outcome: 'created',
    vaultId: 'vault-1',
    backup: { outcome: 'Failed', recoverable: false },
  });
  // Before the vault exists, a failure is still the person's error to see.
  const failing = recoveryWorkspacesPort({
    engine: async () =>
      ({
        createWithPasskeyAndSetup: () => Effect.fail(new Error('e2ee_recovery_unavailable')),
      }) as never,
    run: (program) => Effect.runPromise(program),
    chooseFile: () => Promise.resolve(null),
    defaultLabel: async () => 'Browser',
    saveFile: async (bytes) => bytes.slice(),
  });
  await expect(failing.createWithPasskey!('Work Mac', 'here')).rejects.toThrow(
    'e2ee_recovery_unavailable'
  );
});
