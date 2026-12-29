import { unexpectedE2eeWorkspaceOperation } from './fixtures/e2ee-workspaces';
import { describe, expect, it } from 'vitest';
import { Result } from 'effect';
import { ClientCustodyError } from '@lody/e2ee-core/services';
import { PersonalHostError } from '@lody/e2ee-client';
import {
  RECORD_SIGNATURE_CONTEXT,
  encodeCbor,
  hashRecordBytes,
  type CborValue,
} from '@lody/e2ee-core/protocol';
import { testDevice } from '../../e2ee-core/test/ledger-devices';
import type { E2eeWorkspaceHistoryPage } from '@lody/cloud-api';
import type { PlatformE2eeWorkspaces } from '@lody/platform';
import {
  appendLedgerHistory,
  bytesToHex,
  ledgerRecordFields,
} from '../src/lib/e2ee-ledger-history';
import {
  createPreparedE2eeWorkspace,
  e2eeCreationErrorCode,
  isE2eeCreationNotEnabled,
} from '../src/lib/create-e2ee-workspace';
import {
  listPendingE2eeWorkspaces,
  readE2eeGenesisPin,
  readObservedLedgerTip,
  readPendingE2eeWorkspace,
  readWorkspaceModeProof,
  repairUnreadableE2eeCaches,
  resetObservedLedgerProgress,
  retainObservedLedgerTip,
  retainWorkspaceModeProof,
  saveE2eeGenesisPin,
  savePendingE2eeWorkspace,
} from '../src/lib/e2ee-workspace-storage';
import {
  classifyE2eeControlFailure,
  e2eeControlDiagnostics,
} from '../src/lib/e2ee-control-failure';
import { decodeE2eeIpcError, encodeE2eeIpcError } from '@lody/shared/e2ee-ipc-error';
import { withAccountPairingCode } from '../src/lib/e2ee-account-pairing-ipc';
import { requestFailureCode } from '../src/lib/e2ee-actionable-failure';
import { createCloudE2eeWorkspaces } from '../src/providers/cloud-e2ee-workspaces';

class MemoryStorage implements Storage {
  data = new Map<string, string>();
  get length() {
    return this.data.size;
  }
  clear() {
    this.data.clear();
  }
  getItem(key: string) {
    return this.data.get(key) ?? null;
  }
  key(index: number) {
    return [...this.data.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.data.delete(key);
  }
  setItem(key: string, value: string) {
    this.data.set(key, value);
  }
}

const fill = (size: number, value: number) => new Uint8Array(size).fill(value);
function historyFixture(commitment = 6) {
  // A synthetic owner device; ledger v2 records name it by deviceId and carry its
  // composite control signature (formats-v1 §4.1).
  const owner = testDevice(1);
  const publicKey = owner.deviceId.toBytes();
  const signed = (body: CborValue) => {
    const bytes = Result.getOrThrow(encodeCbor(body));
    return Result.getOrThrow(encodeCbor([body, owner.control(RECORD_SIGNATURE_CONTEXT, bytes)]));
  };
  const genesis = signed([
    2,
    1,
    [
      owner.bundle.controlPublicKey,
      owner.bundle.signingPublicKey,
      owner.bundle.encryptionPublicKey,
      owner.bundle.transportPublicKey,
    ],
    fill(32, 2),
    fill(16, 3),
    fill(32, 5),
  ]);
  const genesisHash = bytesToHex(hashRecordBytes(genesis).toBytes());
  // Every ledger declares [1, 2] at position 1 (formats-v1 §4.5).
  const initial = signed([hashRecordBytes(genesis).toBytes(), publicKey, [9, [1, 2]]]);
  const second = signed([
    hashRecordBytes(initial).toBytes(),
    publicKey,
    [7, 1, fill(32, commitment), fill(72, 7)],
  ]);
  const third = signed([
    hashRecordBytes(second).toBytes(),
    publicKey,
    [7, 2, fill(32, 10), fill(72, 11)],
  ]);
  // A genuine Owner capability declaration that this client version cannot verify past.
  const declaration = signed([hashRecordBytes(second).toBytes(), publicKey, [9, [3]]]);
  const checkpoint = { headHash: bytesToHex(hashRecordBytes(second).toBytes()), length: 3 };
  const firstPage: E2eeWorkspaceHistoryPage = {
    workspaceId: 'workspace-1',
    genesisHash,
    checkpoint,
    startIndex: 0,
    recordsHex: [bytesToHex(genesis)],
    position: 'p1:workspace-1:1:offset:0',
    nextCursor: 'next',
  };
  const secondPage: E2eeWorkspaceHistoryPage = {
    ...firstPage,
    startIndex: 1,
    recordsHex: [bytesToHex(initial), bytesToHex(second)],
    nextCursor: null,
  };
  return {
    genesisHash,
    firstPage,
    secondPage,
    third,
    declaration,
    expected: { workspaceId: 'workspace-1', genesisHash, localPin: genesisHash },
  };
}

describe('encrypted workspace history', () => {
  it('verifies every signed record from genesis across pages and explains decoded events', () => {
    const fixture = historyFixture();
    const prefix = appendLedgerHistory(null, fixture.firstPage, fixture.expected);
    expect(prefix.records[0]?.body.type).toBe('genesis');
    expect(prefix.locallyPinned).toBe(true);
    const complete = appendLedgerHistory(prefix, fixture.secondPage, fixture.expected);
    expect(complete.view.length).toBe(3);
    expect(complete.page.nextCursor).toBeNull();
    expect(complete.view.inspectState().epoch.number).toBe(1);
    expect(ledgerRecordFields(complete.records[2]!.body)).toMatchObject({
      epoch: 1,
      commitment: bytesToHex(fill(32, 6)),
    });
    expect(prefix.view.length).toBe(1);
  });

  it('distinguishes a server-only genesis from an independently retained pin', () => {
    const fixture = historyFixture();
    expect(
      appendLedgerHistory(null, fixture.firstPage, { ...fixture.expected, localPin: null })
        .locallyPinned
    ).toBe(false);
    expect(() =>
      appendLedgerHistory(null, fixture.firstPage, {
        ...fixture.expected,
        localPin: '00'.repeat(32),
      })
    ).toThrow();
  });

  it('rejects skipped history, premature completion, changed boundaries and corrupt signatures', () => {
    const fixture = historyFixture();
    const prefix = appendLedgerHistory(null, fixture.firstPage, fixture.expected);
    expect(() => appendLedgerHistory(null, fixture.secondPage, fixture.expected)).toThrow();
    expect(() =>
      appendLedgerHistory(null, { ...fixture.firstPage, nextCursor: null }, fixture.expected)
    ).toThrow();
    expect(() =>
      appendLedgerHistory(
        prefix,
        { ...fixture.secondPage, checkpoint: { ...fixture.secondPage.checkpoint, length: 4 } },
        fixture.expected
      )
    ).toThrow();
    const corrupt = Uint8Array.from(Buffer.from(fixture.firstPage.recordsHex[0]!, 'hex'));
    corrupt[corrupt.length - 1]! ^= 1;
    const changedGenesis = bytesToHex(hashRecordBytes(corrupt).toBytes());
    expect(() =>
      appendLedgerHistory(
        null,
        {
          ...fixture.firstPage,
          genesisHash: changedGenesis,
          checkpoint: { headHash: changedGenesis, length: 1 },
          recordsHex: [bytesToHex(corrupt)],
          nextCursor: null,
        },
        { ...fixture.expected, genesisHash: changedGenesis, localPin: null }
      )
    ).toThrow('bad-signature');
    expect(prefix.records).toHaveLength(1);
  });

  it('rejects rollback and forks across refresh, and only advances an observed checkpoint after verifying its continuation', () => {
    const fixture = historyFixture();
    const storage = new MemoryStorage();
    const prefix = appendLedgerHistory(null, fixture.firstPage, fixture.expected);
    retainObservedLedgerTip(storage, 'account', 'workspace-1', prefix);
    expect(readObservedLedgerTip(storage, 'account', 'workspace-1')?.length).toBe(1);
    const complete = appendLedgerHistory(prefix, fixture.secondPage, fixture.expected);
    retainObservedLedgerTip(storage, 'account', 'workspace-1', complete);
    const observed = readObservedLedgerTip(storage, 'account', 'workspace-1')!;
    const expected = { ...fixture.expected, observed };
    expect(() =>
      appendLedgerHistory(
        null,
        {
          ...fixture.firstPage,
          checkpoint: { headHash: fixture.genesisHash, length: 1 },
          nextCursor: null,
        },
        expected
      )
    ).toThrow('rolled-back');
    const fork = historyFixture(8);
    const forkPrefix = appendLedgerHistory(null, fork.firstPage, expected);
    expect(forkPrefix.continuityPending).toBe(true);
    expect(() => appendLedgerHistory(forkPrefix, fork.secondPage, expected)).toThrow('changed');
    expect(readObservedLedgerTip(storage, 'account', 'workspace-1')).toEqual(observed);
    const checkpoint = {
      headHash: bytesToHex(hashRecordBytes(fixture.third).toBytes()),
      length: 4,
    };
    const refreshedPrefix = appendLedgerHistory(
      null,
      { ...fixture.firstPage, checkpoint },
      expected
    );
    expect(retainObservedLedgerTip(storage, 'account', 'workspace-1', refreshedPrefix)).toBe(false);
    const longer = appendLedgerHistory(
      refreshedPrefix,
      {
        ...fixture.secondPage,
        checkpoint,
        recordsHex: [...fixture.secondPage.recordsHex, bytesToHex(fixture.third)],
      },
      expected
    );
    expect(retainObservedLedgerTip(storage, 'account', 'workspace-1', longer)).toBe(true);
    expect(readObservedLedgerTip(storage, 'account', 'workspace-1')?.length).toBe(4);
    expect(retainObservedLedgerTip(storage, 'account', 'workspace-1', refreshedPrefix)).toBe(false);
    expect(readObservedLedgerTip(storage, 'account', 'workspace-1')?.length).toBe(4);
  });
});

describe('encrypted workspace creation recovery', () => {
  const pending = {
    accountId: 'account-1',
    requestId: 'request-1',
    name: 'Synthetic',
    slug: 'synthetic',
  };
  const genesisHash = '12'.repeat(32);
  const result = {
    workspaceId: 'workspace-1',
    name: pending.name,
    slug: pending.slug,
    contentMode: 'e2ee' as const,
    contentModeVersion: 1 as const,
    cryptoOrgId: genesisHash,
    genesisHash,
    activation: 'control-only' as const,
  };
  function port(create: PlatformE2eeWorkspaces['create']): PlatformE2eeWorkspaces {
    return {
      prepareCreation: async (input) => ({
        ...input,
        genesisRecordHex: 'ab',
        deviceCredentialHash: 'cc'.repeat(32),
        genesisHashHex: genesisHash,
      }),
      deleteWorkspace: unexpectedE2eeWorkspaceOperation,
      create,
      describe: async () => result,
      history: async () => {
        throw new Error('unused');
      },
    };
  }

  it('preserves the exact request after an unknown result and pins only its reconciled success', async () => {
    const storage = new MemoryStorage();
    savePendingE2eeWorkspace(storage, pending);
    const requests: unknown[] = [];
    let responseLost = true;
    const service = port(async (request) => {
      requests.push(request);
      if (responseLost) {
        responseLost = false;
        throw new Error('Response lost after commit');
      }
      return result;
    });
    await expect(createPreparedE2eeWorkspace(service, storage, pending)).rejects.toThrow(
      'Response lost'
    );
    expect(readPendingE2eeWorkspace(storage, pending.accountId)).toEqual(pending);
    expect(readE2eeGenesisPin(storage, pending.accountId, result.workspaceId)).toBeNull();
    expect(
      await createPreparedE2eeWorkspace(
        service,
        storage,
        readPendingE2eeWorkspace(storage, pending.accountId)!
      )
    ).toEqual(result);
    expect(requests[0]).toEqual(requests[1]);
    expect(requests[0]).toMatchObject({ accountId: pending.accountId });
    expect(readPendingE2eeWorkspace(storage, pending.accountId)).toBeNull();
    expect(readE2eeGenesisPin(storage, pending.accountId, result.workspaceId)).toBe(genesisHash);
    expect(readE2eeGenesisPin(storage, 'other-account', result.workspaceId)).toBeNull();
  });

  it('keeps the pending request when a receipt belongs to a different genesis', async () => {
    const storage = new MemoryStorage();
    savePendingE2eeWorkspace(storage, pending);
    await expect(
      createPreparedE2eeWorkspace(
        port(async () => ({ ...result, genesisHash: '34'.repeat(32) })),
        storage,
        pending
      )
    ).rejects.toThrow();
    expect(readPendingE2eeWorkspace(storage, pending.accountId)).toEqual(pending);
    expect(readE2eeGenesisPin(storage, pending.accountId, result.workspaceId)).toBeNull();
  });

  it('preserves an unknown request from one window when another request completes', async () => {
    const storage = new MemoryStorage();
    const second = { ...pending, requestId: 'request-2', name: 'Second', slug: 'second' };
    savePendingE2eeWorkspace(storage, pending);
    savePendingE2eeWorkspace(storage, second);
    expect(listPendingE2eeWorkspaces(storage, pending.accountId)).toEqual([pending, second]);
    await createPreparedE2eeWorkspace(
      port(async () => ({
        ...result,
        name: second.name,
        slug: second.slug,
        workspaceId: 'second',
      })),
      storage,
      second
    );
    expect(listPendingE2eeWorkspaces(storage, pending.accountId)).toEqual([pending]);
    await expect(
      createPreparedE2eeWorkspace(
        port(async () => {
          throw new Error('Unknown');
        }),
        storage,
        pending
      )
    ).rejects.toThrow();
    expect(readPendingE2eeWorkspace(storage, pending.accountId)).toEqual(pending);
  });

  it('retains known encrypted mode without accepting a malformed response or downgrade', () => {
    const storage = new MemoryStorage();
    expect(() =>
      retainWorkspaceModeProof(storage, pending.accountId, pending.slug, {
        ...result,
        genesisHash: 'invalid',
      })
    ).toThrow();
    expect(
      readWorkspaceModeProof(storage, pending.accountId, result.workspaceId, pending.slug)
    ).toBeNull();
    retainWorkspaceModeProof(storage, pending.accountId, pending.slug, result);
    expect(() =>
      retainWorkspaceModeProof(storage, pending.accountId, pending.slug, {
        workspaceId: result.workspaceId,
        contentMode: 'plaintext',
        contentModeVersion: 1,
      })
    ).toThrow();
    expect(
      readWorkspaceModeProof(storage, pending.accountId, result.workspaceId, pending.slug)
    ).toEqual(result);
  });
});

const failureOf = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return classifyE2eeControlFailure(error);
  }
  throw new Error('expected a failure');
};
it('a portable host halted after upgrade-required asks for an update, as desktop does', () => {
  expect(classifyE2eeControlFailure(new PersonalHostError({ code: 'upgrade-required' }))).toEqual({
    kind: 'upgrade',
    code: 'upgrade-required',
  });
  expect(classifyE2eeControlFailure(new Error('e2ee_upgrade-required'))).toEqual({
    kind: 'upgrade',
    code: 'upgrade-required',
  });
});
it('does not infer custody recovery from an error message or unwrap a mixed runtime failure', () => {
  expect(classifyE2eeControlFailure(new Error('LOCKED indeterminate'))).toMatchObject({
    kind: 'network',
  });
  expect(
    classifyE2eeControlFailure({
      _tag: 'PersonalRuntimeFailure',
      code: 'runtime-failed',
      cause: { reasons: [new ClientCustodyError({ reason: 'locked' }), new Error('close failed')] },
    })
  ).toMatchObject({ kind: 'network' });
});

describe('encrypted workspace recovery classification', () => {
  it('shows the verified prefix and stops at a capability declaration instead of reporting corruption', () => {
    const fixture = historyFixture();
    const checkpoint = {
      headHash: bytesToHex(hashRecordBytes(fixture.declaration).toBytes()),
      length: 4,
    };
    const single = appendLedgerHistory(
      null,
      {
        ...fixture.firstPage,
        checkpoint,
        recordsHex: [
          ...fixture.firstPage.recordsHex,
          ...fixture.secondPage.recordsHex,
          bytesToHex(fixture.declaration),
        ],
        nextCursor: null,
      },
      fixture.expected
    );
    expect(single.upgradeRequiredAt).toBe(3);
    expect(single.view.length).toBe(3);
    expect(single.records.map((record) => record.index)).toEqual([0, 1, 2]);
    const storage = new MemoryStorage();
    expect(retainObservedLedgerTip(storage, 'account', 'workspace-1', single)).toBe(true);
    expect(readObservedLedgerTip(storage, 'account', 'workspace-1')?.length).toBe(3);

    const first = appendLedgerHistory(
      null,
      {
        ...fixture.firstPage,
        checkpoint,
        recordsHex: [...fixture.firstPage.recordsHex, ...fixture.secondPage.recordsHex],
      },
      fixture.expected
    );
    const paged = appendLedgerHistory(
      first,
      {
        ...fixture.secondPage,
        checkpoint,
        startIndex: 3,
        recordsHex: [bytesToHex(fixture.declaration)],
      },
      fixture.expected
    );
    expect(paged.upgradeRequiredAt).toBe(3);
    expect(paged.records).toHaveLength(3);
    expect(paged.view).toBe(first.view);
  });

  it('treats a briefly unavailable ledger store as unreachable, not as records that failed verification', () => {
    // Seen on a local stack whose storage database went down: the members tab said the
    // records did not match. The workspace is only unreachable for now.
    const convexError = Object.assign(new Error('[CONVEX] Uncaught ConvexError'), {
      data: { code: 'e2ee_ledger_unavailable' },
    });
    expect(classifyE2eeControlFailure(convexError)).toEqual({
      kind: 'network',
      code: 'e2ee_ledger_unavailable',
    });
    expect(classifyE2eeControlFailure(new Error('e2ee_ledger_unavailable'))).toEqual({
      kind: 'network',
      code: 'e2ee_ledger_unavailable',
    });
    // Records that genuinely fail verification still stop management.
    expect(
      classifyE2eeControlFailure(
        Object.assign(new Error('[CONVEX] Uncaught ConvexError'), {
          data: { code: 'e2ee_invalid_record' },
        })
      )
    ).toEqual({ kind: 'server', code: 'e2ee_invalid_record' });
  });

  it('separates identity conflicts, rollbacks and invalid server history', () => {
    const fixture = historyFixture();
    expect(classifyE2eeControlFailure(new Error('e2ee_conflict'))).toEqual({
      kind: 'identity-conflict',
      code: 'pin-mismatch',
    });
    expect(
      failureOf(() =>
        appendLedgerHistory(null, fixture.firstPage, {
          ...fixture.expected,
          localPin: 'ab'.repeat(32),
        })
      )
    ).toEqual({ kind: 'identity-conflict', code: 'pin-mismatch' });
    const prefix = appendLedgerHistory(null, fixture.firstPage, fixture.expected);
    expect(
      failureOf(() =>
        appendLedgerHistory(
          prefix,
          { ...fixture.secondPage, recordsHex: [bytesToHex(fixture.third)] },
          fixture.expected
        )
      )
    ).toMatchObject({ kind: 'server' });
    const storage = new MemoryStorage();
    saveE2eeGenesisPin(storage, 'account', 'workspace-1', fixture.genesisHash);
    expect(
      failureOf(() => saveE2eeGenesisPin(storage, 'account', 'workspace-1', 'cd'.repeat(32)))
    ).toEqual({
      kind: 'identity-conflict',
      code: 'Genesis pin changed',
    });
  });

  it('repairs only unreadable optional caches and keeps identity evidence and conflicts', () => {
    const fixture = historyFixture();
    const storage = new MemoryStorage();
    saveE2eeGenesisPin(storage, 'account', 'encrypted', fixture.genesisHash);
    storage.setItem('lody-e2ee-known-mode:account:encrypted', fixture.genesisHash);
    storage.setItem('lody-workspace-mode-proof:account:encrypted', '{broken');
    storage.setItem('lody-workspace-mode-proof:account:plain', '{broken');
    // A valid proof that contradicts sticky evidence is a downgrade signal, not a cache.
    storage.setItem('lody-e2ee-known-mode:account:downgraded', fixture.genesisHash);
    storage.setItem(
      'lody-workspace-mode-proof:account:downgraded',
      JSON.stringify({
        accountId: 'account',
        workspaceSlug: 'downgraded',
        descriptor: { workspaceId: 'downgraded', contentMode: 'plaintext', contentModeVersion: 1 },
      })
    );
    storage.setItem('lody-e2ee-observed-ledger:account:encrypted:1:x', 'not json');
    storage.setItem('lody-workspace-mode-proof:other:plain', '{broken');
    savePendingE2eeWorkspace(storage, {
      accountId: 'account',
      requestId: 'r',
      name: 'n',
      slug: 's',
    });
    expect(
      failureOf(() => readWorkspaceModeProof(storage, 'account', 'plain', 'plain'))
    ).toMatchObject({
      kind: 'local-corrupt',
    });

    expect(repairUnreadableE2eeCaches(storage, 'account')).toBe(3);
    expect(storage.getItem('lody-workspace-mode-proof:account:plain')).toBeNull();
    expect(storage.getItem('lody-workspace-mode-proof:account:encrypted')).toBeNull();
    expect(storage.getItem('lody-e2ee-observed-ledger:account:encrypted:1:x')).toBeNull();
    expect(readE2eeGenesisPin(storage, 'account', 'encrypted')).toBe(fixture.genesisHash);
    expect(storage.getItem('lody-e2ee-known-mode:account:encrypted')).toBe(fixture.genesisHash);
    expect(storage.getItem('lody-workspace-mode-proof:account:downgraded')).not.toBeNull();
    expect(storage.getItem('lody-workspace-mode-proof:other:plain')).toBe('{broken');
    expect(readPendingE2eeWorkspace(storage, 'account')?.requestId).toBe('r');

    // A corrupt pin is identity evidence: classified for support, never deleted.
    storage.setItem('lody-e2ee-genesis-pin:account:encrypted', 'garbage');
    expect(failureOf(() => readE2eeGenesisPin(storage, 'account', 'encrypted'))).toMatchObject({
      kind: 'identity-conflict',
    });
    repairUnreadableE2eeCaches(storage, 'account');
    expect(storage.getItem('lody-e2ee-genesis-pin:account:encrypted')).toBe('garbage');
  });

  it('resets observed progress for one workspace only after an explicit request', () => {
    const fixture = historyFixture();
    const storage = new MemoryStorage();
    const prefix = appendLedgerHistory(null, fixture.firstPage, fixture.expected);
    retainObservedLedgerTip(storage, 'account', 'workspace-1', prefix);
    retainObservedLedgerTip(storage, 'account', 'workspace-2', {
      ...prefix,
      page: { ...prefix.page, workspaceId: 'workspace-2' },
    });
    saveE2eeGenesisPin(storage, 'account', 'workspace-1', fixture.genesisHash);
    expect(resetObservedLedgerProgress(storage, 'account', 'workspace-1')).toBe(1);
    expect(readObservedLedgerTip(storage, 'account', 'workspace-1')).toBeNull();
    expect(readObservedLedgerTip(storage, 'account', 'workspace-2')?.length).toBe(1);
    expect(readE2eeGenesisPin(storage, 'account', 'workspace-1')).toBe(fixture.genesisHash);
  });

  it('builds diagnostics without account identifiers or record bodies', () => {
    const fixture = historyFixture();
    const history = appendLedgerHistory(null, fixture.firstPage, fixture.expected);
    const report = e2eeControlDiagnostics({
      workspaceId: 'workspace-1',
      genesisHash: fixture.genesisHash,
      localPin: fixture.genesisHash,
      observed: { length: 1, headHash: fixture.genesisHash },
      history,
      failure: { kind: 'progress-conflict', code: 'rolled-back' },
      now: new Date('2026-10-17T00:00:00Z'),
    });
    const parsed = JSON.parse(report) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      workspaceId: 'workspace-1',
      server: { verifiedLength: 1, checkpoint: fixture.firstPage.checkpoint },
      failure: { kind: 'progress-conflict' },
    });
    expect(report).not.toContain(fixture.firstPage.recordsHex[0]!);
    expect(report).not.toContain('account');
  });

  it('asks for an update when the server describes a newer mode or activation', async () => {
    const service = (descriptor: unknown) =>
      createCloudE2eeWorkspaces({
        session: () => ({
          status: 'authenticated',
          user: { id: 'account', email: 'a@example.invalid', name: 'A', image: null },
        }),
        remote: {
          deleteWorkspace: unexpectedE2eeWorkspaceOperation,
          create: () => Promise.reject(new Error('unused')),
          describe: () => Promise.resolve(descriptor as never),
          history: () => Promise.reject(new Error('unused')),
        },
        refreshWorkspaces: () => Promise.resolve(),
      });
    const hash = 'ab'.repeat(32);
    for (const descriptor of [
      {
        workspaceId: 'w',
        contentMode: 'e2ee',
        contentModeVersion: 2,
        cryptoOrgId: hash,
        genesisHash: hash,
      },
      {
        workspaceId: 'w',
        contentMode: 'e2ee',
        contentModeVersion: 1,
        cryptoOrgId: hash,
        genesisHash: hash,
        activation: 'content',
      },
    ]) {
      const error = await service(descriptor)
        .describe({ workspaceId: 'w' })
        .catch((reason: unknown) => reason);
      expect(classifyE2eeControlFailure(error)).toMatchObject({ kind: 'upgrade' });
    }
    const malformed = await service({
      workspaceId: 'w',
      contentMode: 'e2ee',
      contentModeVersion: 1,
      activation: 7,
    })
      .describe({ workspaceId: 'w' })
      .catch((reason: unknown) => reason);
    expect(classifyE2eeControlFailure(malformed)).toMatchObject({ kind: 'mode' });
  });
});

describe('saved creation requests after a server refusal', () => {
  const pending = { accountId: 'account', requestId: 'request-1', name: 'n', slug: 's' };
  const refusing = (failure: unknown) =>
    ({
      prepareCreation: async () => ({
        ...pending,
        genesisRecordHex: 'aa',
        deviceCredentialHash: 'cc'.repeat(32),
        genesisHashHex: 'bb'.repeat(32),
      }),
      deleteWorkspace: unexpectedE2eeWorkspaceOperation,
      create: async () => {
        throw failure;
      },
      describe: async () => {
        throw new Error('unused');
      },
      history: async () => {
        throw new Error('unused');
      },
    }) satisfies PlatformE2eeWorkspaces;
  const refusal = (code: string) => Object.assign(new Error(code), { data: { code } });

  it.each([
    'e2ee_creation_not_enabled',
    'e2ee_creation_deleted',
    'e2ee_genesis_already_bound',
    'e2ee_account_identity_conflict',
    'workspace_slug_taken',
  ])(
    'removes a request the server proved unreserved (%s) and rethrows the refusal',
    async (code) => {
      const storage = new MemoryStorage();
      const other = { ...pending, requestId: 'request-2', slug: 'other' };
      savePendingE2eeWorkspace(storage, pending);
      savePendingE2eeWorkspace(storage, other);
      const error = await createPreparedE2eeWorkspace(
        refusing(refusal(code)),
        storage,
        pending
      ).catch((reason: unknown) => reason);
      expect(e2eeCreationErrorCode(error)).toBe(code);
      expect(isE2eeCreationNotEnabled(error)).toBe(code === 'e2ee_creation_not_enabled');
      expect(listPendingE2eeWorkspaces(storage, 'account')).toEqual([other]);
    }
  );

  it.each([
    ['an unknown outcome', new Error('reply lost')],
    ['a reserved conflicting request', refusal('e2ee_creation_conflict')],
    ['a code only in the message', new Error('e2ee_creation_not_enabled')],
  ])('keeps the request after %s', async (_label, failure) => {
    const storage = new MemoryStorage();
    savePendingE2eeWorkspace(storage, pending);
    await expect(createPreparedE2eeWorkspace(refusing(failure), storage, pending)).rejects.toBe(
      failure
    );
    expect(readPendingE2eeWorkspace(storage, 'account')).toEqual(pending);
  });
});

it('keeps the prepared credential hash immutable before invoking the cloud creation boundary', async () => {
  const request = {
    accountId: 'account',
    requestId: 'credential-request',
    name: 'Synthetic',
    slug: 'synthetic',
  };
  const received: unknown[] = [];
  const port = createCloudE2eeWorkspaces({
    session: () => ({
      status: 'authenticated',
      user: { id: 'account', email: 'a@example.invalid', name: 'A', image: null },
    }),
    prepareCreation: async (input) => ({
      ...input,
      genesisRecordHex: 'ab',
      genesisHashHex: '12'.repeat(32),
      deviceCredentialHash: 'cc'.repeat(32),
    }),
    remote: {
      deleteWorkspace: unexpectedE2eeWorkspaceOperation,
      create: async (input) => {
        received.push(input);
        throw new Error('synthetic temporary outage');
      },
      describe: async () => {
        throw new Error('unused');
      },
      history: async () => {
        throw new Error('unused');
      },
    },
    refreshWorkspaces: async () => {},
  });
  const prepared = await port.prepareCreation!(request);
  await expect(
    port.create({
      ...request,
      genesisRecordHex: prepared.genesisRecordHex,
      deviceCredentialHash: 'dd'.repeat(32),
      developerMode: true,
    })
  ).rejects.toThrow('e2ee_preparation_required');
  expect(received).toEqual([]);
  const original = {
    ...request,
    genesisRecordHex: prepared.genesisRecordHex,
    deviceCredentialHash: prepared.deviceCredentialHash,
    developerMode: true as const,
  };
  await expect(port.create(original)).rejects.toThrow('synthetic temporary outage');
  await expect(port.create(original)).rejects.toThrow('synthetic temporary outage');
  expect(received).toEqual([original, original]);
});

it('checks observed checkpoints against the verified view when native originals are sparse', () => {
  const fixture = historyFixture();
  const storage = new MemoryStorage();
  const prefix = appendLedgerHistory(null, fixture.firstPage, fixture.expected);
  const before = appendLedgerHistory(prefix, fixture.secondPage, fixture.expected);
  retainObservedLedgerTip(storage, 'account', 'workspace-1', before);
  const extended = appendLedgerHistory(
    null,
    {
      ...fixture.firstPage,
      recordsHex: [
        ...fixture.firstPage.recordsHex,
        ...fixture.secondPage.recordsHex,
        bytesToHex(fixture.third),
      ],
      checkpoint: { length: 4, headHash: bytesToHex(hashRecordBytes(fixture.third).toBytes()) },
      nextCursor: null,
    },
    fixture.expected
  );
  // Native snapshot origins intentionally omit raw records; the genuine view
  // still proves the same prefix after qualification from signed originals.
  expect(
    retainObservedLedgerTip(storage, 'account', 'workspace-1', { ...extended, records: [] })
  ).toBe(true);
  expect(readObservedLedgerTip(storage, 'account', 'workspace-1')?.length).toBe(4);
  const fork = historyFixture(8);
  const forked = appendLedgerHistory(
    null,
    {
      ...fork.firstPage,
      recordsHex: [
        ...fork.firstPage.recordsHex,
        ...fork.secondPage.recordsHex,
        bytesToHex(fork.third),
      ],
      checkpoint: { length: 4, headHash: bytesToHex(hashRecordBytes(fork.third).toBytes()) },
      nextCursor: null,
    },
    fork.expected
  );
  expect(() =>
    retainObservedLedgerTip(storage, 'account', 'workspace-1', { ...forked, records: [] })
  ).toThrow('Ledger history changed');
  expect(() =>
    retainObservedLedgerTip(storage, 'account', 'workspace-1', { ...prefix, records: [] })
  ).toThrow('Ledger history rolled back');
  resetObservedLedgerProgress(storage, 'account', 'workspace-1');
  expect(
    retainObservedLedgerTip(storage, 'account', 'workspace-1', { ...extended, records: [] })
  ).toBe(true);
  expect(readObservedLedgerTip(storage, 'account', 'workspace-1')?.length).toBe(4);
});

it('shows a portable continuity conflict as stopped verification rather than a network failure', () => {
  expect(classifyE2eeControlFailure(new PersonalHostError({ code: 'history-conflict' }))).toEqual({
    kind: 'progress-conflict',
    code: 'history-conflict',
  });
});
it.each([
  ['invalid-input', 'server', 'invalid-input'],
  ['corrupt', 'local-identity', 'e2ee_corrupt'],
  ['storage', 'storage', 'e2ee_storage'],
  ['protection-unavailable', 'protection-unavailable', 'e2ee_protection-unavailable'],
  ['restart-required', 'restart-required', 'e2ee_restart-required'],
  ['unsupported', 'upgrade', 'unsupported'],
  ['unauthorized', 'auth', 'unauthorized'],
  ['revoked', 'approval-required', 'revoked'],
  // Only a host failure that says so is an availability problem.
  ['network', 'network', undefined],
  ['closed', 'network', undefined],
  ['wasm-unavailable', 'wasm-unavailable', 'e2ee_wasm_unavailable'],
] as const)(
  'shows a portable %s failure as %s, never as offline unless it is',
  (code, kind, shown) => {
    expect(classifyE2eeControlFailure(new PersonalHostError({ code }))).toMatchObject({
      kind,
      ...(shown ? { code: shown } : {}),
    });
  }
);

it('round-trips structured E2EE IPC errors and classifies desktop storage/custody-locked failures', async () => {
  expect(classifyE2eeControlFailure(new Error('e2ee_storage'))).toEqual({
    kind: 'storage',
    code: 'e2ee_storage',
  });
  expect(classifyE2eeControlFailure(new Error('e2ee_identity-busy'))).toEqual({
    kind: 'identity-busy',
    code: 'e2ee_identity-busy',
  });
  expect(classifyE2eeControlFailure(new Error('e2ee_permissions'))).toEqual({
    kind: 'permissions',
    code: 'e2ee_permissions',
  });
  expect(classifyE2eeControlFailure(new Error('e2ee_protection-unavailable'))).toEqual({
    kind: 'protection-unavailable',
    code: 'e2ee_protection-unavailable',
  });
  expect(classifyE2eeControlFailure(new Error('e2ee_restart-required'))).toEqual({
    kind: 'restart-required',
    code: 'e2ee_restart-required',
  });
  const quotaErr = Object.assign(new Error('disk quota exceeded'), { name: 'QuotaExceededError' });
  expect(classifyE2eeControlFailure(quotaErr)).toEqual({
    kind: 'storage',
    code: 'QuotaExceededError',
  });
  expect(classifyE2eeControlFailure({ _tag: 'LocalStoreError', message: 'io failed' })).toEqual({
    kind: 'storage',
    code: 'storage',
  });
  expect(
    classifyE2eeControlFailure(
      new Error("Error invoking remote method 'e2ee.open': Error: e2ee_custody_locked")
    )
  ).toEqual({ kind: 'custody-locked', code: 'e2ee_custody_locked' });
  const rateLimited = encodeE2eeIpcError({
    kind: 'self-service-rate-limited',
    code: 'self_service_rate_limited',
    retryAt: 1_800_000_000_000,
  });
  expect(requestFailureCode(new Error(`Error invoking remote: Error: ${rateLimited}`))).toBe(
    'e2ee_self_service_rate_limited'
  );
  expect(decodeE2eeIpcError(rateLimited)).toEqual({
    kind: 'self-service-rate-limited',
    code: 'self_service_rate_limited',
    retryAt: 1_800_000_000_000,
  });
  const mismatch = encodeE2eeIpcError({ kind: 'code', code: 'pairing-code-mismatch' });
  const err = await withAccountPairingCode(
    Promise.reject(new Error(`Error invoking remote: Error: ${mismatch}`))
  ).catch((cause: unknown) => cause);
  expect(err).toMatchObject({ code: 'pairing-code-mismatch' });
  expect(classifyE2eeControlFailure(new Error('e2ee_wasm_unavailable'))).toEqual({
    kind: 'wasm-unavailable',
    code: 'e2ee_wasm_unavailable',
  });
  expect(classifyE2eeControlFailure({ _tag: 'ContentError', code: 'wasm-unavailable' })).toEqual({
    kind: 'wasm-unavailable',
    code: 'e2ee_wasm_unavailable',
  });
  expect(
    classifyE2eeControlFailure({ _tag: 'RecoveryVaultError', code: 'wasm-unavailable' })
  ).toEqual({
    kind: 'wasm-unavailable',
    code: 'e2ee_wasm_unavailable',
  });
  expect(
    classifyE2eeControlFailure({ _tag: 'NodeE2eeCustodyError', code: 'wasm-unavailable' })
  ).toEqual({
    kind: 'wasm-unavailable',
    code: 'e2ee_wasm_unavailable',
  });
});
