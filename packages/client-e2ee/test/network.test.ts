import { expect, it, vi } from 'vitest';
import { ledgerSignerFor } from './ledger-signer';
import { Cause, Effect, Exit, Fiber, ManagedRuntime, Result } from 'effect';
import { TestClock } from 'effect/testing';
import { getFunctionName } from 'convex/server';
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import {
  Bytes,
  accountUserId,
  encodeCbor,
  hashRecordBytes,
  prepareMemberJoin,
  prepareLedgerCommand,
  signDeviceCredentialBinding,
  signGenesisRecord,
  signLedgerRecord,
  verifyLedger,
  snapshotDownloadBudget,
} from '@lody/e2ee-core/protocol';
import { importBrowserDevice } from '@lody/e2ee-core/adapters/browser-crypto';
import { encodeEpochStagedGroup } from '@lody/e2ee-core/host';
import { encodeMemberKeyPackage, signMemberOffer } from '@lody/e2ee-client/member';
import {
  BackendRefusal,
  E2eeAccessRefusal,
  makePersonalCloudNetwork,
  type PersonalCloudConnection,
} from '../src/network';
import vector from '../../e2ee-core/test/ledger-v2-vector.json';

const hash = '11'.repeat(32);
const scope = {
  accountId: 'account-A',
  workspaceId: 'workspace-A',
  genesis: Result.getOrThrow(Bytes.genesisHash(new Uint8Array(32).fill(17))),
};
const request = {
  version: 1 as const,
  action: 'claim' as const,
  accountId: scope.accountId,
  workspaceId: scope.workspaceId,
  genesisHash: hash,
  pairingSessionId: '22'.repeat(16),
  requestHex: '7b7d',
};
function fixture(
  work: (name: string, args: unknown) => Promise<unknown>,
  networkScope = scope,
  options: Pick<
    Parameters<typeof makePersonalCloudNetwork>[0],
    'genesisRecordHex' | 'retryBackoffMs' | 'requestTimeoutMs' | 'snapshotRoutes'
  > = {}
) {
  let account: string | null = scope.accountId;
  const invoke = (ref: Parameters<typeof getFunctionName>[0], args: unknown) =>
    work(getFunctionName(ref), args);
  const client = {
    query: invoke,
    mutation: invoke,
    action: invoke,
  } as unknown as PersonalCloudConnection['client'];
  const network = makePersonalCloudNetwork({
    scope: networkScope,
    ...options,
    client,
    currentAccount: () => Effect.succeed(account),
  });
  return {
    network,
    switchAccount: (next: string | null) => {
      account = next;
    },
  };
}
it('bounds the wait for a live login without sending the request or reporting access loss', async () => {
  const sent: string[] = [];
  const call = async (ref: Parameters<typeof getFunctionName>[0]) => {
    sent.push(getFunctionName(ref));
  };
  const network = makePersonalCloudNetwork({
    scope,
    client: {
      query: call,
      mutation: call,
      action: call,
    } as unknown as PersonalCloudConnection['client'],
    currentAccount: () => Effect.never,
  });
  vi.useFakeTimers();
  try {
    const pending = Effect.runPromise(Effect.result(network.remote.exchange(request)));
    await vi.advanceTimersByTimeAsync(30_000);
    const outcome = await pending;
    expect(Result.isFailure(outcome) && outcome.failure).toMatchObject({ reason: 'unavailable' });
    expect(sent).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});
it.each(['exchange', 'history'] as const)(
  'rejects an account switch while an actual %s response is outstanding',
  async (operation) => {
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { network, switchAccount } = fixture(async () => {
      started();
      await waiting;
      if (operation === 'history')
        return {
          workspaceId: scope.workspaceId,
          genesisHash: hash,
          checkpoint: { length: 1, headHash: hash },
          startIndex: 0,
          recordsHex: ['aa'],
          position: 'opaque/1',
          nextCursor: null,
        };
      return {
        ...request,
        status: 'pending',
        signingPublicKey: hash,
        credentialHash: hash,
        invitationHex: null,
        publisher: null,
      };
    });
    const pending = Effect.runPromise(
      Effect.result(
        operation === 'exchange'
          ? network.remote.exchange(request).pipe(Effect.asVoid)
          : network.remote.history!(new Uint8Array(32).fill(0xab)).pipe(Effect.asVoid)
      )
    );
    await entered;
    switchAccount('account-B');
    release();
    const outcome = await pending;
    expect(Result.isFailure(outcome) && outcome.failure).toMatchObject({ reason: 'unauthorized' });
  }
);
it('rejects cross-binding mailbox status and never uses ordinary credentials as a content grant', async () => {
  const { network } = fixture(async (name) =>
    name === 'e2eeMailbox:status'
      ? {
          genesis: '33'.repeat(32),
          epoch: 0,
          recipient: hash,
          revision: 1,
          status: 'EnvelopeStored',
        }
      : {
          token: 'ordinary',
          bucketId: 'lody',
          gatewayBaseUrl: 'https://streams.example.test',
          expiresAt: 1000,
          expiresIn: 900,
        }
  );
  const mailbox = network.mailbox('ab'.repeat(32));
  expect(
    Exit.isFailure(
      await Effect.runPromiseExit(mailbox.status({ genesis: hash, epoch: 0, recipient: hash }))
    )
  ).toBe(true);
  expect(
    Exit.isFailure(await Effect.runPromiseExit(network.contentToken('ab'.repeat(32), {})))
  ).toBe(true);
});
it('requires contiguous bounded history with an unchanged endpoint and exact workspace/genesis', async () => {
  for (const corrupt of ['scope', 'checkpoint', 'gap', 'repeat']) {
    let page = 0;
    const { network } = fixture(async () => {
      page++;
      return {
        workspaceId: corrupt === 'scope' ? 'workspace-B' : scope.workspaceId,
        genesisHash: hash,
        checkpoint: {
          headHash: corrupt === 'checkpoint' && page > 1 ? '33'.repeat(32) : hash,
          length: 2,
        },
        startIndex: corrupt === 'gap' ? 2 : page - 1,
        recordsHex: ['aa'],
        position: 'opaque/' + page,
        nextCursor: corrupt === 'repeat' ? 'again' : page === 1 ? 'next' : null,
      };
    });
    expect(
      Exit.isFailure(
        await Effect.runPromiseExit(network.remote.history!(new Uint8Array(32).fill(0xab)))
      )
    ).toBe(true);
  }
});
it('begins and reads back a v2 pairing request at its schema maximum', async () => {
  const pairing = {
    version: 1,
    workspaceId: scope.workspaceId,
    genesisHash: hash,
    genesisRecordHex: 'ab'.repeat(8192),
    endorser: '22'.repeat(32),
    membershipId: '33'.repeat(16),
    pairingSessionId: request.pairingSessionId,
    deviceId: '44'.repeat(32),
    signingPublicKey: hash,
    encryptionPublicKey: '55'.repeat(1216),
    credentialHash: hash,
    possessionEvidence: 'cd'.repeat(16384),
    bindingSignature: '66'.repeat(96),
    protection: 'web-crypto',
  };
  const requestHex = Buffer.from(JSON.stringify(pairing)).toString('hex');
  expect(requestHex.length).toBeGreaterThan(104_000);
  expect(requestHex.length).toBeLessThanOrEqual(131_072);
  const { network } = fixture(async (name, args) => {
    expect(name).toBe('e2eeJoinMailbox:begin');
    return { ...(args as object), accountId: scope.accountId, status: 'pending' };
  });
  expect(
    await Effect.runPromise(network.remote.exchange({ ...request, action: 'begin', requestHex }))
  ).toMatchObject({ status: 'pending', requestHex });
});
it('maps an admitted relay hint without invitationHex to approved for checkpoint verification', async () => {
  const { network } = fixture(async () => ({
    ...request,
    signingPublicKey: hash,
    credentialHash: hash,
    status: 'admitted',
    invitationHex: null,
    publisher: null,
  }));
  expect(await Effect.runPromise(network.remote.exchange(request))).toMatchObject({
    status: 'approved',
  });
});
it('keeps SDK failure payloads out of the host failure channel', async () => {
  const secret = 'synthetic-private-error-body';
  const { network } = fixture(async () => {
    throw { token: secret, body: secret };
  });
  const result = await Effect.runPromiseExit(network.remote.exchange(request));
  expect(Exit.isFailure(result)).toBe(true);
  expect(JSON.stringify(result)).not.toContain(secret);
});

it('qualifies an approved snapshot through complete history bound to the borrowed device credential', async () => {
  const seen: unknown[] = [];
  const { network, switchAccount } = fixture(async (name, args) => {
    expect(name).toBe('e2eeWorkspaces:history');
    seen.push(args);
    const input = args as { cursor?: string };
    return {
      workspaceId: scope.workspaceId,
      genesisHash: hash,
      checkpoint: { headHash: hash, length: 2 },
      startIndex: input.cursor ? 1 : 0,
      recordsHex: [input.cursor ? 'bb' : 'aa'],
      position: input.cursor ? 'opaque/2' : 'opaque/1',
      nextCursor: input.cursor ? null : 'next',
    };
  });
  const credential = new Uint8Array(32).fill(0xab);
  const proof = network.remote.history!(credential);
  credential.fill(0);
  const pages = await Effect.runPromise(proof);
  expect(pages.flatMap((page) => page.recordsHex)).toEqual(['aa', 'bb']);
  expect(seen).toEqual([
    { workspaceId: scope.workspaceId, credential: 'ab'.repeat(32), fromIndex: 0, limit: 129 },
    { workspaceId: scope.workspaceId, credential: 'ab'.repeat(32), cursor: 'next' },
  ]);
  switchAccount('account-B');
  expect(Exit.isFailure(await Effect.runPromiseExit(proof))).toBe(true);
});

it('sends the session credential to the member relay and refuses replies for another workspace', async () => {
  const calls: { name: string; args: unknown }[] = [];
  const item = {
    id: 'relay-1',
    workspaceId: scope.workspaceId,
    accountId: 'applicant',
    keyPackageHex: 'aa',
    signingPublicKey: hash,
    requestId: '33'.repeat(16),
    source: 'link',
    state: 'pending',
    expiresAt: 1,
    offer: {
      version: 1,
      workspaceId: scope.workspaceId,
      genesisHash: hash,
      genesisRecordHex: 'abcd',
      endorser: hash,
      token: '44'.repeat(32),
      mode: 'link',
      expiresAt: 1,
      signature: '55'.repeat(64),
    },
  };
  let readWorkspace = scope.workspaceId;
  const { network } = fixture(async (name, args) => {
    calls.push({ name, args });
    if (name.endsWith(':pending'))
      return {
        invitations: [],
        items: [
          {
            ...item,
            applicantName: 'Riley',
            applicantEmail: 'r@example.test',
            memberLimitReached: true,
          },
        ],
        hasMore: false,
        seatPreview: { status: 'not_billed', reason: 'free' },
      };
    if (name.endsWith(':read')) return { ...item, workspaceId: readWorkspace };
    throw new Error('unexpected ' + name);
  });
  const access = { workspaceId: scope.workspaceId, credential: 'cc'.repeat(32) };
  const pending = await Effect.runPromise(network.members.pending(access));
  expect(pending.items.map((row) => row.requestId)).toEqual([item.requestId]);
  // The relay's full-workspace hint reaches the approver.
  expect(pending.items[0]).toMatchObject({ memberLimitReached: true });
  expect(calls[0]).toEqual({
    name: 'e2eeMembers:pending',
    args: { workspaceId: scope.workspaceId, credential: access.credential },
  });
  // Another workspace's access never reaches the relay.
  const before = calls.length;
  expect(
    Exit.isFailure(
      await Effect.runPromiseExit(
        network.members.pending({ ...access, workspaceId: 'workspace-B' })
      )
    )
  ).toBe(true);
  expect(calls.length).toBe(before);
  // The relay's invitation copy reaches the session intact: automatic admission verifies
  // it there, so dropping it would silently turn every email invitation explicit.
  expect((await Effect.runPromise(network.members.read(access, item.requestId))).offer).toEqual(
    item.offer
  );
  // A reply naming another workspace is refused before the host sees it.
  readWorkspace = 'workspace-B';
  expect(
    Exit.isFailure(await Effect.runPromiseExit(network.members.read(access, item.requestId)))
  ).toBe(true);
});

it.each(['method_required', 'payment_required', 'refresh'] as const)(
  'keeps the %s action and cost details so encrypted member approval can recover payment',
  async (paymentAction) => {
    const seatPreview = {
      status: 'billed',
      interval: 'month',
      unitAmount: 1000,
      proratedAmount: 500,
      currentPeriodEnd: null,
      seatCount: 1,
      nextSeatCount: 2,
      nextRenewalAmount: 2000,
      currency: 'usd',
      paymentAction,
      addedSeats: 1,
      invoiceAt: null,
    };
    const { network } = fixture(async () => ({
      invitations: [],
      items: [],
      hasMore: false,
      seatPreview,
    }));
    const result = await Effect.runPromise(
      network.members.pending({
        workspaceId: scope.workspaceId,
        credential: 'cc'.repeat(32),
      })
    );
    expect(result.seatPreview).toEqual(seatPreview);
  }
);

it.each([{ paymentAction: 'unknown' }, { addedSeats: 'one' }, { invoiceAt: 'tomorrow' }])(
  'refuses an invalid payment preview before presenting member approval: %j',
  async (invalid) => {
    const { network } = fixture(async () => ({
      invitations: [],
      items: [],
      hasMore: false,
      seatPreview: {
        status: 'billed',
        interval: 'month',
        unitAmount: 1000,
        proratedAmount: 500,
        currentPeriodEnd: null,
        seatCount: 1,
        nextSeatCount: 2,
        nextRenewalAmount: 2000,
        ...invalid,
      },
    }));
    const result = await Effect.runPromiseExit(
      network.members.pending({
        workspaceId: scope.workspaceId,
        credential: 'cc'.repeat(32),
      })
    );
    expect(Exit.isFailure(result)).toBe(true);
  }
);

it('keeps the member list usable when it holds an unsigned or unreadable invitation', async () => {
  const offer = {
    version: 2,
    workspaceId: scope.workspaceId,
    genesisHash: hash,
    genesisRecordHex: 'abcd',
    endorser: hash,
    token: '44'.repeat(32),
    mode: 'email',
    expiresAt: 1,
    checkpointPosition: 0,
    checkpointHash: hash,
  };
  const legacy = { ...offer, token: '45'.repeat(32) };
  const item = {
    id: 'relay-1',
    workspaceId: scope.workspaceId,
    accountId: 'applicant',
    keyPackageHex: 'aa',
    signingPublicKey: hash,
    requestId: '33'.repeat(16),
    source: 'email',
    state: 'pending',
    expiresAt: 1,
    offer: { ...offer, signature: '55'.repeat(64) },
    applicantName: 'Riley',
    applicantEmail: 'r@example.test',
  };
  const { network } = fixture(async () => ({
    invitations: [offer, legacy, { token: 'not-an-offer' }],
    unsignedInvitations: [{ token: legacy.token, email: 'legacy@synthetic.test' }],
    items: [item],
    hasMore: false,
    seatPreview: { status: 'not_billed', reason: 'free' },
  }));
  const pending = await Effect.runPromise(
    network.members.pending({ workspaceId: scope.workspaceId, credential: 'cc'.repeat(32) })
  );
  // The applicant stays approvable, the unsigned invitation stays revocable by token and
  // is marked for re-sending, and only the unreadable entry is left out.
  expect(pending.items.map((row) => row.requestId)).toEqual([item.requestId]);
  expect(pending.invitations).toEqual([
    offer,
    { ...legacy, needsReissue: true, email: 'legacy@synthetic.test' },
  ]);
});

it('keeps the code of an invitation refused for a still-waiting applicant', async () => {
  const { network } = fixture(async () => {
    throw Object.assign(new Error('synthetic-private-cause'), {
      data: { code: 'e2ee_member_invitation_request_pending' },
    });
  });
  const exit = await Effect.runPromiseExit(
    network.members.createInvitation(
      { workspaceId: scope.workspaceId, credential: 'cc'.repeat(32) },
      { offer: { version: 1 } as never, email: 'legacy@synthetic.test' }
    )
  );
  expect(Exit.isFailure(exit)).toBe(true);
  const failure = Exit.isFailure(exit) ? Cause.squash(exit.cause) : null;
  expect(failure).toMatchObject({ code: 'e2ee_member_invitation_request_pending' });
  expect(JSON.stringify(failure)).not.toContain('synthetic-private-cause');
});

it('sends the endorser-signed invitation offer to the relay unchanged and keeps its signature', async () => {
  // The relay requires the endorsement to create an invitation (#4287) and returns it to
  // approvers, who verify it before any automatic admission; neither direction may drop it.
  const endorser = await Effect.runPromise(
    Effect.scoped(
      importBrowserDevice({
        signingPrivate: new Uint8Array(32).fill(61),
        encryptionPrivate: new Uint8Array(32).fill(62),
      }).pipe(
        Effect.flatMap(ledgerSignerFor),
        Effect.flatMap((device) =>
          signMemberOffer(
            {
              version: 2,
              workspaceId: scope.workspaceId,
              genesisHash: hash,
              genesisRecordHex: 'abcd',
              endorser: Array.from(device.deviceId, (b) => b.toString(16).padStart(2, '0')).join(
                ''
              ),
              token: '33'.repeat(32),
              mode: 'email',
              expiresAt: 2_000_000_000_000,
              checkpointPosition: 0,
              checkpointHash: hash,
            },
            device
          )
        )
      )
    )
  );
  expect(endorser.signature).toMatch(/^[0-9a-f]{6810}$/);
  const sent: unknown[] = [];
  const { network } = fixture(async (name, args) => {
    if (name !== 'e2eeMembers:createInvitation') throw new Error('unexpected ' + name);
    sent.push(args);
    return { offer: (args as { offer: unknown }).offer };
  });
  const created = await Effect.runPromise(
    network.members.createInvitation(
      { workspaceId: scope.workspaceId, credential: 'cc'.repeat(32) },
      { offer: endorser, email: 'teammate@example.test' }
    )
  );
  expect(sent).toEqual([
    {
      workspaceId: scope.workspaceId,
      credential: 'cc'.repeat(32),
      offer: endorser,
      email: 'teammate@example.test',
    },
  ]);
  expect(created.offer).toEqual(endorser);
});

// A refused mailbox store stays retryable for core (`unavailable` keeps the task pending and
// resends its original), and still says which refusal it was, never the server's message.
it('keeps the server refusal code of a mailbox call while it stays retryable', async () => {
  const { network } = fixture(async () => {
    throw Object.assign(new Error('synthetic-private-cause'), {
      data: { code: 'e2ee_mailbox_ledger_stale' },
    });
  });
  const exit = await Effect.runPromiseExit(
    network.mailbox('ab'.repeat(32)).put('cd'.repeat(16), new Uint8Array(8))
  );
  expect(Exit.isFailure(exit)).toBe(true);
  const failure = Exit.isFailure(exit) ? Cause.squash(exit.cause) : null;
  expect(failure).toMatchObject({
    _tag: 'BackendError',
    reason: 'unavailable',
    cause: { code: 'e2ee_mailbox_ledger_stale' },
  });
  expect(JSON.stringify(failure)).not.toContain('synthetic-private-cause');
  expect(String((failure as { cause?: unknown }).cause)).not.toContain('synthetic-private-cause');
});

it('joins under the account login only, retires an ended request for a new invitation, and refuses another workspace', async () => {
  const calls: { name: string; args: unknown }[] = [];
  const item = {
    id: 'relay-2',
    workspaceId: scope.workspaceId,
    accountId: 'teammate',
    keyPackageHex: 'bb',
    signingPublicKey: hash,
    requestId: '44'.repeat(16),
    source: 'link',
    state: 'pending',
    expiresAt: 1,
    offer: {
      version: 1,
      workspaceId: scope.workspaceId,
      genesisHash: hash,
      genesisRecordHex: 'abcd',
      endorser: hash,
      token: 'dd'.repeat(32),
      mode: 'link',
      expiresAt: 1,
    },
  };
  let replyWorkspace = scope.workspaceId;
  const { network } = fixture(async (name, args) => {
    calls.push({ name, args });
    if (name.endsWith(':submit') || name.endsWith(':claim'))
      return { ...item, workspaceId: replyWorkspace };
    if (name.endsWith(':retire')) return { state: retireState };
    throw new Error('unexpected ' + name);
  });
  let retireState: string = 'cancelled';
  const submitted = await Effect.runPromise(
    network.members.submit({ token: 'dd'.repeat(32), keyPackageHex: 'bb' })
  );
  expect(submitted.requestId).toBe(item.requestId);
  // No device credential exists before admission; none is sent.
  expect(calls).toEqual([
    { name: 'e2eeMembers:submit', args: { token: 'dd'.repeat(32), keyPackageHex: 'bb' } },
  ]);
  await Effect.runPromise(
    network.members.claim({ workspaceId: scope.workspaceId, requestId: item.requestId })
  );
  expect(calls[1]).toEqual({
    name: 'e2eeMembers:claim',
    args: { workspaceId: scope.workspaceId, requestId: item.requestId },
  });
  // After a refused or expired join, a new invitation first retires the old request.
  // The relay is reached with the login only and its state is reported unchanged.
  await expect(
    Effect.runPromise(network.members.retire({ token: 'dd'.repeat(32), keyPackageHex: 'bb' }))
  ).resolves.toEqual({ state: 'cancelled' });
  expect(calls[2]).toEqual({
    name: 'e2eeMembers:retire',
    args: { token: 'dd'.repeat(32), keyPackageHex: 'bb' },
  });
  // An unknown relay state is refused rather than read as settled.
  retireState = 'settled';
  expect(
    Exit.isFailure(
      await Effect.runPromiseExit(
        network.members.retire({ token: 'dd'.repeat(32), keyPackageHex: 'bb' })
      )
    )
  ).toBe(true);
  const before = calls.length;
  expect(
    Exit.isFailure(
      await Effect.runPromiseExit(
        network.members.claim({ workspaceId: 'workspace-B', requestId: item.requestId })
      )
    )
  ).toBe(true);
  expect(calls.length).toBe(before);
  replyWorkspace = 'workspace-B';
  expect(
    Exit.isFailure(
      await Effect.runPromiseExit(
        network.members.submit({ token: 'dd'.repeat(32), keyPackageHex: 'bb' })
      )
    )
  ).toBe(true);
});

it('binds an approved member to the credential of the package the session listed', async () => {
  const hexOf = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
  const signed = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* importBrowserDevice({
          signingPrivate: new Uint8Array(32).fill(10),
          encryptionPrivate: new Uint8Array(32).fill(9),
        });
        const applicant = yield* importBrowserDevice({
          signingPrivate: new Uint8Array(32).fill(41),
          encryptionPrivate: new Uint8Array(32).fill(42),
        });
        const ownerLedger = yield* ledgerSignerFor(owner);
        const genesis = yield* signGenesisRecord({
          signer: ownerLedger,
          initialKey: Result.getOrThrow(Bytes.epochKey(new Uint8Array(32).fill(7))),
          membershipId: Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(10))),
          userId: Result.getOrThrow(accountUserId('abc')),
        });
        const joined = yield* prepareMemberJoin({
          genesis: genesis.genesis,
          requestId: Result.getOrThrow(Bytes.requestId(new Uint8Array(16).fill(0x51))),
          userId: Result.getOrThrow(accountUserId('teammate')),
          expiresAt: Date.now() + 3_600_000,
          signer: yield* ledgerSignerFor(applicant),
        });
        const join = joined.request;
        const credentialHash = '33'.repeat(32);
        const binding = yield* signDeviceCredentialBinding({
          genesis: genesis.genesis,
          pairingSessionId: join.requestId.toBytes(),
          credentialHash: Buffer.from(credentialHash, 'hex'),
          signer: yield* ledgerSignerFor(applicant),
        });
        const ownerId = Result.getOrThrow(Bytes.deviceId(ownerLedger.deviceId));
        const declaration = yield* signLedgerRecord(
          Result.getOrThrow(
            prepareLedgerCommand(
              Result.getOrThrow(
                verifyLedger({
                  anchor: genesis.genesis,
                  records: [genesis.record],
                  checkpoint: { length: 1, head: hashRecordBytes(genesis.record) },
                })
              ),
              ownerId,
              { _tag: 'DeclareCapabilities', capabilities: [1, 2] }
            )
          ),
          ownerLedger
        );
        const view = Result.getOrThrow(
          verifyLedger({
            anchor: genesis.genesis,
            records: [genesis.record, declaration],
            checkpoint: { length: 2, head: hashRecordBytes(declaration) },
          })
        );
        const proposal = Result.getOrThrow(
          prepareLedgerCommand(view, ownerId, {
            _tag: 'AdmitMember',
            membershipId: Result.getOrThrow(Bytes.membershipId(join.requestId.toBytes())),
            request: join,
          })
        );
        return {
          genesis,
          declaration,
          admit: yield* signLedgerRecord(proposal, ownerLedger),
          keyPackageHex: encodeMemberKeyPackage({
            evidence: joined.evidence,
            credentialHash,
            bindingSignature: binding,
          }),
          credentialHash,
          evidence: joined.evidence,
          requestId: hexOf(join.requestId.toBytes()),
          signingPublicKey: hexOf(applicant.publicKey.toBytes()),
        };
      })
    )
  );
  const appended: unknown[] = [];
  const memberScope = { ...scope, genesis: signed.genesis.genesis };
  const invoke = async (name: string, args: unknown) => {
    if (name === 'e2eeWorkspaces:history')
      return {
        workspaceId: scope.workspaceId,
        genesisHash: hexOf(signed.genesis.genesis.toBytes()),
        checkpoint: {
          length: 2,
          headHash: hexOf(hashRecordBytes(signed.declaration).toBytes()),
        },
        startIndex: 0,
        recordsHex: [hexOf(signed.genesis.record), hexOf(signed.declaration)],
        position: 'p/2',
        nextCursor: null,
      };
    if (name === 'e2eeMembers:pending')
      return {
        invitations: [],
        items: [
          {
            id: 'relay-1',
            workspaceId: scope.workspaceId,
            accountId: 'teammate',
            keyPackageHex: signed.keyPackageHex,
            signingPublicKey: signed.signingPublicKey,
            requestId: signed.requestId,
            source: 'link',
            state: 'pending',
            expiresAt: 1,
            offer: {
              version: 1,
              workspaceId: scope.workspaceId,
              genesisHash: hexOf(signed.genesis.genesis.toBytes()),
              genesisRecordHex: hexOf(signed.genesis.record),
              endorser: hash,
              token: 'dd'.repeat(32),
              mode: 'link',
              expiresAt: 1,
            },
            applicantName: 'Riley',
            applicantEmail: 'r@example.test',
          },
        ],
        hasMore: false,
        seatPreview: { status: 'not_billed', reason: 'free' },
      };
    if (name === 'e2eeWorkspaces:appendRecord') {
      appended.push(args);
      return {
        status: 'committed',
        recordHash: hexOf(hashRecordBytes(signed.admit).toBytes()),
      };
    }
    throw new Error('unexpected ' + name);
  };
  const client = {
    query: (ref: Parameters<typeof getFunctionName>[0], args: unknown) =>
      invoke(getFunctionName(ref), args),
    mutation: (ref: Parameters<typeof getFunctionName>[0], args: unknown) =>
      invoke(getFunctionName(ref), args),
    action: (ref: Parameters<typeof getFunctionName>[0], args: unknown) =>
      invoke(getFunctionName(ref), args),
  } as unknown as PersonalCloudConnection['client'];
  const network = makePersonalCloudNetwork({
    scope: memberScope,
    client,
    currentAccount: () => Effect.succeed(scope.accountId),
  });
  const append = () =>
    Effect.runPromiseExit(
      network
        .ledger('cc'.repeat(32))
        .log.appendCas(
          signed.genesis.genesis,
          { length: 2, head: hashRecordBytes(signed.declaration) },
          signed.admit,
          signed.evidence
        )
    );
  // Never listed by the relay: no credential is known, so nothing is appended unbound.
  expect(Exit.isFailure(await append())).toBe(true);
  expect(appended).toEqual([]);
  await Effect.runPromise(
    network.members.pending({ workspaceId: scope.workspaceId, credential: 'cc'.repeat(32) })
  );
  expect(Exit.isSuccess(await append())).toBe(true);
  expect(appended).toEqual([
    expect.objectContaining({
      workspaceId: scope.workspaceId,
      recordHex: hexOf(signed.admit),
      evidenceHex: hexOf(signed.evidence),
      credentialHash: signed.credentialHash,
    }),
  ]);
});

/** The backend's ConvexError shape: the SDK exposes `errorData` as `data`. */
const refusal = (code: string) =>
  Object.assign(new Error('synthetic-private-message'), { data: { code } });
const page = (recordsHex: string[]) => ({
  workspaceId: scope.workspaceId,
  genesisHash: hash,
  checkpoint: { length: recordsHex.length, headHash: hash },
  startIndex: 0,
  recordsHex,
  position: 'opaque/1',
  nextCursor: null,
});
const failureOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? Cause.squash(exit.cause) : null;
const causeOf = (exit: Exit.Exit<unknown, unknown>) =>
  (failureOf(exit) as { cause?: unknown } | null)?.cause;

it('a revoked credential fails with its refusal and never re-reads the ledger under the account login', async () => {
  const seen: unknown[] = [];
  const { network } = fixture(async (name, args) => {
    expect(name).toBe('e2eeWorkspaces:history');
    seen.push(args);
    if ((args as { credential?: string }).credential) throw refusal('e2ee_device_revoked');
    return page(['aa', 'bb']);
  });
  const ledger = network.ledger('ab'.repeat(32));
  const feed = await Effect.runPromiseExit(ledger.source.readAfter('opaque/0'));
  expect(failureOf(feed)).toMatchObject({ _tag: 'LedgerFeedError' });
  expect(causeOf(feed)).toBeInstanceOf(E2eeAccessRefusal);
  expect(causeOf(feed)).toMatchObject({ code: 'e2ee_device_revoked' });
  expect(seen).toEqual([
    { workspaceId: scope.workspaceId, credential: 'ab'.repeat(32), after: 'opaque/0', limit: 129 },
  ]);
  seen.length = 0;
  expect(Exit.isFailure(await Effect.runPromiseExit(ledger.log.read(scope.genesis)))).toBe(true);
  const join = await Effect.runPromiseExit(ledger.join.readRecords(0, 129));
  expect(failureOf(join)).toMatchObject({ _tag: 'LedgerLogError' });
  expect(causeOf(join)).toBeInstanceOf(E2eeAccessRefusal);
  expect(seen).toEqual([
    { workspaceId: scope.workspaceId, credential: 'ab'.repeat(32), fromIndex: 0, limit: 129 },
    { workspaceId: scope.workspaceId, credential: 'ab'.repeat(32), fromIndex: 0, limit: 129 },
  ]);
});

it.each([
  ['a removed membership', 'e2ee_member_removed', true],
  ['a non-terminal refusal', 'e2ee_mailbox_ledger_stale', false],
] as const)(
  '%s never falls back to the account login and keeps only an access refusal as its cause',
  async (_label, code, access) => {
    const seen: unknown[] = [];
    const { network } = fixture(async (_name, args) => {
      seen.push(args);
      throw refusal(code);
    });
    const exit = await Effect.runPromiseExit(
      network.ledger('ab'.repeat(32)).source.readAfter('-1')
    );
    expect(seen).toHaveLength(1);
    expect(failureOf(exit)).toMatchObject({ _tag: 'LedgerFeedError', code: 'native-unavailable' });
    expect(causeOf(exit) instanceof E2eeAccessRefusal).toBe(access);
  }
);

it('only a credential-bound call types its refusal as access loss, and only for the same account', async () => {
  let fail = refusal('e2ee_device_revoked');
  const { network, switchAccount } = fixture(async () => {
    throw fail;
  });
  const grant = () => Effect.runPromiseExit(network.contentToken('ab'.repeat(32), {}));
  const bound = await grant();
  expect(failureOf(bound)).toMatchObject({ _tag: 'BackendError', reason: 'unavailable' });
  expect(causeOf(bound)).toBeInstanceOf(E2eeAccessRefusal);
  const mailbox = await Effect.runPromiseExit(
    network.mailbox('ab'.repeat(32)).read('cd'.repeat(16))
  );
  expect(causeOf(mailbox)).toBeInstanceOf(E2eeAccessRefusal);
  // The same code from an account-login endpoint is a plain refusal.
  const join = await Effect.runPromiseExit(network.remote.exchange(request));
  expect(causeOf(join)).toBeInstanceOf(BackendRefusal);
  expect(causeOf(join)).not.toBeInstanceOf(E2eeAccessRefusal);
  const history = await Effect.runPromiseExit(network.allHistory());
  expect(causeOf(history)).not.toBeInstanceOf(E2eeAccessRefusal);
  // A message that merely says so is not a parsed refusal.
  fail = new Error('e2ee_device_revoked') as typeof fail;
  expect(causeOf(await grant())).toBeUndefined();
  // A login switch while the refusal arrives proves nothing about this device.
  fail = refusal('e2ee_device_revoked');
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const switching = fixture(async () => {
    await held;
    throw fail;
  });
  const pending = Effect.runPromiseExit(switching.network.contentToken('ab'.repeat(32), {}));
  switching.switchAccount('account-B');
  release();
  const switched = await pending;
  expect(failureOf(switched)).toMatchObject({ reason: 'unauthorized' });
  expect(causeOf(switched)).toBeUndefined();
  switchAccount(scope.accountId);
});

it.each(['query', 'mutation', 'action'] as const)(
  'an unanswered %s fails as retryable unavailable within thirty seconds and the retry succeeds',
  async (kind) => {
    const clock = ManagedRuntime.make(TestClock.layer({ warningDelay: '1 hour' }));
    try {
      await clock.context();
      let hang = true,
        entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const answer = async (): Promise<unknown> => {
        if (!hang) return kind === 'action' ? page(['aa']) : null;
        entered();
        return new Promise(() => {});
      };
      const client = {
        query: answer,
        mutation: answer,
        action: answer,
      } as unknown as PersonalCloudConnection['client'];
      const network = makePersonalCloudNetwork({
        scope,
        client,
        currentAccount: () => Effect.succeed(scope.accountId),
      });
      const call = () =>
        kind === 'query'
          ? network.mailbox('ab'.repeat(32)).read('cd'.repeat(16))
          : kind === 'mutation'
            ? network.mailbox('ab'.repeat(32)).put('cd'.repeat(16), new Uint8Array(8))
            : network.allHistory('ab'.repeat(32));
      const pending = clock.runPromiseExit(call());
      await started;
      await clock.runPromise(TestClock.adjust(29_999));
      // Still waiting just short of the bound: give an early timeout a full task turn to land.
      const early = await Promise.race([
        pending.then(() => 'settled'),
        new Promise((resolve) => setTimeout(resolve, 0)).then(() => 'waiting'),
      ]);
      expect(early).toBe('waiting');
      await clock.runPromise(TestClock.adjust(1));
      const exit = await pending;
      expect(failureOf(exit)).toMatchObject({ _tag: 'BackendError', reason: 'unavailable' });
      // Outcome unknown: never access loss, so the pairing and originals stay as they were.
      expect(causeOf(exit)).toBeUndefined();
      hang = false;
      expect(Exit.isSuccess(await clock.runPromiseExit(call()))).toBe(true);
    } finally {
      await clock.dispose();
    }
  }
);

/** Real signed originals keep this transport test at the public ledger boundary. */
async function appendOriginal() {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* importBrowserDevice({
          signingPrivate: new Uint8Array(32).fill(10),
          encryptionPrivate: new Uint8Array(32).fill(9),
        });
        const ownerLedger = yield* ledgerSignerFor(owner);
        const genesis = yield* signGenesisRecord({
          signer: ownerLedger,
          initialKey: Result.getOrThrow(Bytes.epochKey(new Uint8Array(32).fill(7))),
          membershipId: Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(10))),
          userId: Result.getOrThrow(accountUserId('abc')),
        });
        const expected = { length: 1, head: hashRecordBytes(genesis.record) };
        const view = Result.getOrThrow(
          verifyLedger({ anchor: genesis.genesis, records: [genesis.record], checkpoint: expected })
        );
        const proposal = Result.getOrThrow(
          prepareLedgerCommand(view, Result.getOrThrow(Bytes.deviceId(ownerLedger.deviceId)), {
            _tag: 'DeclareCapabilities',
            capabilities: [1, 2],
          })
        );
        const record = yield* signLedgerRecord(proposal, ownerLedger);
        const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
        return {
          scope: { ...scope, genesis: genesis.genesis },
          expected,
          record,
          genesisRecord: genesis.record,
          genesisRecordHex: hex(genesis.record),
          id: hex(hashRecordBytes(record).toBytes()),
          inline: {
            workspaceId: scope.workspaceId,
            genesisHash: hex(genesis.genesis.toBytes()),
            checkpoint: { length: 2, headHash: hex(hashRecordBytes(record).toBytes()) },
            startIndex: 1,
            recordsHex: [hex(record)],
            position: `p1:${scope.workspaceId}:2:tail:0`,
            nextCursor: null,
            ledgerCapacity: { limitBytes: 8388608 },
          },
        };
      })
    )
  );
}

it.each([true, false])(
  'governance verifies only the suffix after its feed checkpoint and reuses the append page (inline=%s)',
  async (inline) => {
    const f = await appendOriginal();
    const calls: Array<{ name: string; args: unknown }> = [];
    let appended = false;
    const position = `p1:${scope.workspaceId}:1:genesis-tail:0`;
    const { network, switchAccount } = fixture(async (name, args) => {
      calls.push({ name, args });
      if (name === 'e2eeWorkspaces:appendRecord') {
        appended = true;
        return {
          status: 'committed',
          recordHash: f.id,
          ...(inline ? { historyPage: f.inline } : {}),
        };
      }
      if (appended) {
        expect(args).toMatchObject({ after: position });
        return f.inline;
      }
      return {
        ...f.inline,
        startIndex: 0,
        recordsHex: [f.genesisRecordHex],
        position,
        checkpoint: { length: 1, headHash: Buffer.from(f.expected.head.toBytes()).toString('hex') },
      };
    }, f.scope);
    const ledger = network.ledger('cc'.repeat(32));
    await Effect.runPromise(ledger.source.readAfter('-1'));
    const base = Result.getOrThrow(
      verifyLedger({ anchor: f.scope.genesis, records: [f.genesisRecord], checkpoint: f.expected })
    );
    await Effect.runPromise(ledger.log.appendCas(f.scope.genesis, f.expected, f.record, null));
    const suffix = await Effect.runPromise(ledger.log.readFrom!(f.scope.genesis, base));
    const verified = Result.getOrThrow(
      verifyLedger({
        anchor: f.scope.genesis,
        records: [f.genesisRecord, ...suffix.records],
        checkpoint: suffix.checkpoint,
      })
    );
    expect(verified.length).toBe(2);
    expect(verified.head.equals(hashRecordBytes(f.record))).toBe(true);
    const fed = await Effect.runPromise(ledger.source.readAfter(position));
    expect(fed.records).toEqual([f.record]);
    expect(calls).toHaveLength(inline ? 2 : 3);
    switchAccount('account-B');
    expect(
      Exit.isFailure(await Effect.runPromiseExit(ledger.log.readFrom!(f.scope.genesis, base)))
    ).toBe(true);
  }
);

it.each([
  [1_800_000_000_000, { reason: 'self-service-rate-limited', retryAt: 1_800_000_000_000 }],
  ['soon', {}],
] as const)(
  'maps the ledger self-service quota refusal to its core reason (retryAt=%j)',
  async (retryAt, expected) => {
    const f = await appendOriginal();
    const calls: string[] = [];
    const { network } = fixture(async (name) => {
      calls.push(name);
      throw Object.assign(new Error('synthetic-private-cause'), {
        data: { code: 'e2ee_self_service_rate_limited', retryAt },
      });
    }, f.scope);
    const exit = await Effect.runPromiseExit(
      network.ledger('cc'.repeat(32)).log.appendCas(f.scope.genesis, f.expected, f.record, null)
    );
    const failure = failureOf(exit) as { _tag?: string; reason?: string; retryAt?: number };
    expect(failure._tag).toBe('LedgerLogError');
    expect({ reason: failure.reason, retryAt: failure.retryAt }).toEqual({
      reason: undefined,
      retryAt: undefined,
      ...expected,
    });
    expect(calls).toEqual(['e2eeWorkspaces:appendRecord']);
  }
);

it.each(['workspace_transfer_active_subscription', 'workspace_transfer_payment_required'])(
  'retains only the safe transfer refusal code through ledger submission: %s',
  async (code) => {
    const f = await appendOriginal();
    const { network } = fixture(async () => {
      throw Object.assign(new Error('synthetic-private-cause'), {
        data: { code, secret: 'private' },
      });
    }, f.scope);
    const exit = await Effect.runPromiseExit(
      network.ledger('cc'.repeat(32)).log.appendCas(f.scope.genesis, f.expected, f.record, null)
    );
    const failure = failureOf(exit) as { cause?: BackendRefusal };
    expect(failure.cause).toBeInstanceOf(BackendRefusal);
    expect(failure.cause?.code).toBe(code);
    expect(JSON.stringify(failure)).not.toContain('private');
  }
);

it.each(['committed', 'conflict'] as const)(
  '%s append skips the genesis prefetch and supplies one signed inline page to the next matching feed read',
  async (status) => {
    const f = await appendOriginal();
    const calls: { name: string; args: unknown }[] = [];
    const { network } = fixture(async (name, args) => {
      calls.push({ name, args });
      if (name === 'e2eeWorkspaces:appendRecord')
        return { status, recordHash: f.id, historyPage: f.inline };
      return { ...f.inline, startIndex: 2, recordsHex: [], position: 'remote-tail' };
    }, f.scope);
    const ledger = network.ledger('cc'.repeat(32));
    const appended = await Effect.runPromiseExit(
      ledger.log.appendCas(f.scope.genesis, f.expected, f.record, null)
    );
    expect(Exit.isSuccess(appended)).toBe(status === 'committed');
    if (status === 'conflict')
      expect(failureOf(appended)).toMatchObject({ _tag: 'LedgerLogError' });
    expect(calls.map((call) => call.name)).toEqual(['e2eeWorkspaces:appendRecord']);
    const offset = `p1:${scope.workspaceId}:1:original-tail:0`;
    const inline = await Effect.runPromise(ledger.source.readAfter(offset));
    expect(inline).toMatchObject({
      requestOffset: offset,
      nextOffset: f.inline.position,
      records: [f.record],
      upToDate: true,
      startIndex: f.inline.startIndex,
    });
    expect(calls).toHaveLength(1);
    // Consumed pages are not replayed, even if the caller asks for the same position.
    const remote = await Effect.runPromise(ledger.source.readAfter(offset));
    expect(remote.nextOffset).toBe('remote-tail');
    expect(calls[1]).toEqual({
      name: 'e2eeWorkspaces:history',
      args: {
        workspaceId: scope.workspaceId,
        credential: 'cc'.repeat(32),
        after: offset,
        limit: 129,
      },
    });
  }
);

it.each([
  'missing',
  'malformed',
  'workspace',
  'genesis',
  'empty',
  'start',
  'offset',
  'recordHash',
] as const)(
  'an unusable %s inline hint preserves the append verdict and falls back to credential-bound history',
  async (variant) => {
    const f = await appendOriginal();
    const inline =
      variant === 'missing'
        ? undefined
        : variant === 'malformed'
          ? { ...f.inline, recordsHex: ['zz'] }
          : variant === 'workspace'
            ? { ...f.inline, workspaceId: 'workspace-B' }
            : variant === 'genesis'
              ? { ...f.inline, genesisHash: 'ff'.repeat(32) }
              : variant === 'empty'
                ? { ...f.inline, recordsHex: [] }
                : variant === 'start'
                  ? { ...f.inline, startIndex: 0 }
                  : f.inline;
    const calls: string[] = [];
    const { network } = fixture(async (name) => {
      calls.push(name);
      return name === 'e2eeWorkspaces:appendRecord'
        ? {
            status: 'committed',
            recordHash: variant === 'recordHash' ? 'ff'.repeat(32) : f.id,
            historyPage: inline,
          }
        : { ...f.inline, position: 'remote-tail' };
    }, f.scope);
    const ledger = network.ledger('cc'.repeat(32));
    const appended = await Effect.runPromiseExit(
      ledger.log.appendCas(f.scope.genesis, f.expected, f.record, null)
    );
    expect(Exit.isSuccess(appended)).toBe(variant !== 'recordHash');
    const offset = `p1:${scope.workspaceId}:${variant === 'offset' ? 0 : 1}:original-tail:0`;
    const read = await Effect.runPromise(ledger.source.readAfter(offset));
    expect(read.nextOffset).toBe('remote-tail');
    expect(calls).toEqual(['e2eeWorkspaces:appendRecord', 'e2eeWorkspaces:history']);
    if (variant === 'offset') {
      // A mismatch consumes the hint too; it cannot leak into a later matching read.
      await Effect.runPromise(ledger.source.readAfter(`p1:${scope.workspaceId}:1:original-tail:0`));
      expect(calls).toHaveLength(3);
    }
  }
);

it('cached inline history still rejects an account switch before any record leaves the transport', async () => {
  const f = await appendOriginal();
  const { network, switchAccount } = fixture(
    async () => ({ status: 'committed', recordHash: f.id, historyPage: f.inline }),
    f.scope
  );
  const ledger = network.ledger('cc'.repeat(32));
  await Effect.runPromise(ledger.log.appendCas(f.scope.genesis, f.expected, f.record, null));
  switchAccount('account-B');
  const read = await Effect.runPromiseExit(
    ledger.source.readAfter(`p1:${scope.workspaceId}:1:original-tail:0`)
  );
  expect(failureOf(read)).toMatchObject({ _tag: 'LedgerFeedError', code: 'native-unavailable' });
});

function syntheticStagedGroup() {
  const privateKey = createPrivateKey({
    key: Buffer.concat([
      Buffer.from('302e020100300506032b657004220420', 'hex'),
      Buffer.alloc(32, 17),
    ]),
    format: 'der',
    type: 'pkcs8',
  });
  const signer = new Uint8Array(
    createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32)
  );
  const commitment = '44'.repeat(32);
  const body = [
    new Uint8Array(32).fill(2),
    signer,
    [7, 1, new Uint8Array(32).fill(0x44), new Uint8Array(72).fill(5)],
  ];
  const record = Result.getOrThrow(encodeCbor([body, new Uint8Array(3405).fill(3)]));
  const aad = Result.getOrThrow(encodeCbor([new Uint8Array(32).fill(0x11), 1, signer, signer]));
  const envelope = Buffer.concat([aad, Buffer.alloc(1168, 6)]);
  const frame = new Uint8Array(
    Buffer.concat([
      envelope,
      sign(null, Buffer.concat([Buffer.from('lody-e2ee/epoch-env/v2\0'), envelope]), privateKey),
    ])
  );
  return {
    genesis: hash,
    epoch: 1,
    commitment,
    recordHash: Buffer.from(hashRecordBytes(record).toBytes()).toString('hex'),
    record,
    envelopes: [{ recipient: Buffer.from(signer).toString('hex'), frame }],
  };
}

it('consumes inline mailbox put and epoch staging readbacks once, falls back on older backends, and still guards account switches', async () => {
  const group = syntheticStagedGroup();
  const dto = encodeEpochStagedGroup(group);
  const frame = new Uint8Array([1, 2, 3, 4]);
  const frameHex = '01020304';
  const id = 'ab'.repeat(16);
  const target = { genesis: hash, epoch: 0, recipient: '22'.repeat(32) };

  for (const deployed of [true, false]) {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const { network, switchAccount } = fixture(async (name, rawArgs) => {
      const args = rawArgs as Record<string, unknown>;
      calls.push({ name, args });
      if (name === 'e2eeMailbox:put') {
        if (args.includeReceipt && !deployed)
          throw new Error(
            'ArgumentValidationError: Object contains extra field `includeReceipt` that is not in the validator.'
          );
        return deployed
          ? { frameHex, slot: { ...target, revision: 0, status: 'EnvelopeStored' } }
          : null;
      }
      if (name === 'e2eeMailbox:read') return frameHex;
      if (name === 'e2eeMailbox:status')
        return { ...target, revision: 0, status: 'EnvelopeStored' };
      if (name === 'e2eeEpochStaging:stageGroup') {
        if (args.includeReadback && !deployed)
          throw new Error(
            'ArgumentValidationError: Object contains extra field `includeReadback` that is not in the validator.'
          );
        return deployed ? { ok: true, group: dto } : { ok: true };
      }
      if (name === 'e2eeEpochStaging:readGroup') return dto;
      throw new Error(`unexpected call ${name}`);
    });

    const mailbox = network.mailbox('cc'.repeat(32));
    await Effect.runPromise(mailbox.put(id, frame));
    expect(await Effect.runPromise(mailbox.read(id))).toEqual(frame);
    expect(await Effect.runPromise(mailbox.status(target))).toEqual({
      ...target,
      revision: 0,
      status: 'EnvelopeStored',
    });
    // Single-use inline read goes back to the server; status populates withinRoundCache.
    expect(await Effect.runPromise(mailbox.read(id))).toEqual(frame);
    expect(await Effect.runPromise(mailbox.status(target))).toEqual({
      ...target,
      revision: 0,
      status: 'EnvelopeStored',
    });
    await Effect.runPromise(mailbox.put(id, frame));

    await Effect.runPromise(network.staging('cc'.repeat(32)).stageGroup(group));
    const read1 = await Effect.runPromise(network.staging('cc'.repeat(32)).readGroup(dto));
    expect(read1 && encodeEpochStagedGroup(read1)).toEqual(dto);
    const read2 = await Effect.runPromise(network.staging('cc'.repeat(32)).readGroup(dto));
    expect(read2 && encodeEpochStagedGroup(read2)).toEqual(dto);
    await Effect.runPromise(network.staging('cc'.repeat(32)).stageGroup(group));

    if (deployed) {
      expect(calls.map((c) => c.name)).toEqual([
        'e2eeMailbox:put',
        'e2eeMailbox:read',
        'e2eeMailbox:put',
        'e2eeEpochStaging:stageGroup',
        'e2eeEpochStaging:readGroup',
        'e2eeEpochStaging:stageGroup',
      ]);
      // Cached receipt from the second put still enforces the account guard.
      switchAccount('account-B');
      const guardedRead = await Effect.runPromiseExit(mailbox.read(id));
      expect(failureOf(guardedRead)).toMatchObject({ reason: 'unauthorized' });
    } else {
      expect(
        calls.filter((c) => c.name === 'e2eeMailbox:put').map((c) => c.args.includeReceipt ?? null)
      ).toEqual([true, null, null]);
      expect(
        calls
          .filter((c) => c.name === 'e2eeEpochStaging:stageGroup')
          .map((c) => c.args.includeReadback ?? null)
      ).toEqual([true, null, null]);
    }
  }
});

it('primes self mailbox status from fetch inline slot, invalidates on report/repair/put, and ignores invalid slots', async () => {
  const selfSlot = { genesis: hash, epoch: 1, recipient: '22'.repeat(32) };
  const otherGenesisSlot = { genesis: '99'.repeat(32), epoch: 1, recipient: '22'.repeat(32) };
  const wrongEpochSlot = { genesis: hash, epoch: 2, recipient: '22'.repeat(32) };
  const id = 'ab'.repeat(16);
  const frame = new Uint8Array([1, 2, 3, 4]);
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let fetchMode: 'valid' | 'malformed' | 'wrong-epoch' | 'wrong-genesis' | 'unsupported' = 'valid';
  let statusCalls = 0;

  const { network, switchAccount } = fixture(async (name, rawArgs) => {
    const args = rawArgs as Record<string, unknown>;
    calls.push({ name, args });
    if (name === 'e2eeMailbox:fetch') {
      if (fetchMode === 'unsupported' && args.includeSlot) {
        throw new Error(
          'ArgumentValidationError: Object contains extra field `includeSlot` that is not in the validator.'
        );
      }
      if (fetchMode === 'malformed') {
        return { items: [], next: null, slot: { invalid: true } };
      }
      if (fetchMode === 'wrong-epoch') {
        return {
          items: [],
          next: null,
          slot: { ...wrongEpochSlot, revision: 0, status: 'NeedsEnvelope' },
        };
      }
      if (fetchMode === 'wrong-genesis') {
        return {
          items: [],
          next: null,
          slot: { ...otherGenesisSlot, revision: 0, status: 'NeedsEnvelope' },
        };
      }
      return {
        items: [{ sender: '11'.repeat(32), frameHex: '01020304' }],
        next: null,
        ...(args.includeSlot
          ? { slot: { ...selfSlot, revision: 3, status: 'EnvelopeStored' } }
          : {}),
      };
    }
    if (name === 'e2eeMailbox:status') {
      statusCalls += 1;
      return { ...selfSlot, revision: 3 + statusCalls, status: 'EnvelopeStored' };
    }
    if (name === 'e2eeMailbox:report') return null;
    if (name === 'e2eeMailbox:repair') return null;
    if (name === 'e2eeMailbox:put') return null;
    throw new Error(`unexpected call ${name}`);
  });

  const mailbox = network.mailbox('cc'.repeat(32));

  // Malformed, wrong-epoch, and wrong-genesis inline slots are ignored without failing fetch.
  for (const mode of ['malformed', 'wrong-epoch', 'wrong-genesis'] as const) {
    fetchMode = mode;
    await Effect.runPromise(mailbox.fetch(1, null, 10));
  }
  const missAfterInvalid = await Effect.runPromise(mailbox.status(selfSlot));
  expect(missAfterInvalid.revision).toBe(4);
  expect(statusCalls).toBe(1);

  // Put (null receipt) invalidates cache.
  await Effect.runPromise(mailbox.put(id, frame));

  // Valid fetch primes selfStatusCache: status hits cache with 0 server queries.
  fetchMode = 'valid';
  const fetched = await Effect.runPromise(mailbox.fetch(1, null, 10));
  expect(fetched.items).toHaveLength(1);
  expect(await Effect.runPromise(mailbox.status(selfSlot))).toEqual({
    ...selfSlot,
    revision: 3,
    status: 'EnvelopeStored',
  });
  expect(statusCalls).toBe(1);

  // Account switch still blocks cached status.
  switchAccount('account-B');
  const blocked = await Effect.runPromiseExit(mailbox.status(selfSlot));
  expect(failureOf(blocked)).toMatchObject({ reason: 'unauthorized' });
  switchAccount('account-A');

  // Report invalidates selfStatusCache.
  await Effect.runPromise(mailbox.report(new Uint8Array([9, 9])));
  const afterReport = await Effect.runPromise(mailbox.status(selfSlot));
  expect(afterReport.revision).toBe(5);
  expect(statusCalls).toBe(2);

  // Repair invalidates selfStatusCache / withinRoundCache.
  await Effect.runPromise(mailbox.fetch(1, null, 10));
  expect((await Effect.runPromise(mailbox.status(selfSlot))).revision).toBe(3);
  await Effect.runPromise(mailbox.repair(selfSlot, id));
  const afterRepair = await Effect.runPromise(mailbox.status(selfSlot));
  expect(afterRepair.revision).toBe(6);
  expect(statusCalls).toBe(3);

  // Older backends rejecting includeSlot fall back cleanly and remember unsupported.
  fetchMode = 'unsupported';
  await Effect.runPromise(mailbox.fetch(1, null, 10));
  await Effect.runPromise(mailbox.fetch(1, null, 10));
  const fetchArgs = calls
    .filter((c) => c.name === 'e2eeMailbox:fetch')
    .map((c) => c.args.includeSlot ?? null);
  expect(fetchArgs.slice(-3)).toEqual([true, null, null]);
});

it('coalesces concurrent mailbox status calls via batchStatus, preserves errors, and falls back when unsupported', async () => {
  const targetA = { genesis: hash, epoch: 1, recipient: '22'.repeat(32) };
  const targetB = { genesis: hash, epoch: 1, recipient: '33'.repeat(32) };
  const targetC = { genesis: hash, epoch: 1, recipient: '44'.repeat(32) };

  // Supported backend: concurrent calls batch, single call uses status.
  {
    const calls: string[] = [];
    const { network } = fixture(async (name, rawArgs) => {
      calls.push(name);
      const args = rawArgs as Record<string, unknown>;
      if (name === 'e2eeMailbox:batchStatus') {
        const slots = args.slots as Array<typeof targetA>;
        return slots.map((s, index) => ({ ...s, revision: index + 1, status: 'NeedsEnvelope' }));
      }
      if (name === 'e2eeMailbox:status') {
        const s = args.slot as typeof targetC;
        return { ...s, revision: 9, status: 'NeedsEnvelope' };
      }
      throw new Error(`unexpected call ${name}`);
    });
    const mailbox = network.mailbox('cc'.repeat(32));
    const [resA, resB] = await Promise.all([
      Effect.runPromise(mailbox.status(targetA)),
      Effect.runPromise(mailbox.status(targetB)),
    ]);
    expect(resA).toEqual({ ...targetA, revision: 1, status: 'NeedsEnvelope' });
    expect(resB).toEqual({ ...targetB, revision: 2, status: 'NeedsEnvelope' });
    const resC = await Effect.runPromise(mailbox.status(targetC));
    expect(resC).toEqual({ ...targetC, revision: 9, status: 'NeedsEnvelope' });
    expect(calls).toEqual(['e2eeMailbox:batchStatus', 'e2eeMailbox:status']);
  }

  // Access refusal from batchStatus preserves E2eeAccessRefusal instead of falling back.
  {
    const calls: string[] = [];
    const { network } = fixture(async (name) => {
      calls.push(name);
      if (name === 'e2eeMailbox:batchStatus') {
        throw Object.assign(new Error('device revoked'), { data: { code: 'e2ee_device_revoked' } });
      }
      throw new Error(`unexpected call ${name}`);
    });
    const mailbox = network.mailbox('cc'.repeat(32));
    const [exitA, exitB] = await Promise.all([
      Effect.runPromiseExit(mailbox.status(targetA)),
      Effect.runPromiseExit(mailbox.status(targetB)),
    ]);
    expect(failureOf(exitA)).toMatchObject({
      reason: 'unavailable',
      cause: { code: 'e2ee_device_revoked' },
    });
    expect(failureOf(exitB)).toMatchObject({
      reason: 'unavailable',
      cause: { code: 'e2ee_device_revoked' },
    });
    expect(calls).toEqual(['e2eeMailbox:batchStatus']);
  }

  // Unsupported backend: batchStatus is tried once then subsequent concurrent calls use status directly.
  {
    const calls: string[] = [];
    const { network } = fixture(async (name, rawArgs) => {
      calls.push(name);
      const args = rawArgs as Record<string, unknown>;
      if (name === 'e2eeMailbox:batchStatus') {
        throw new Error(
          '[Request ID: 1] Could not find public function for e2eeMailbox:batchStatus'
        );
      }
      if (name === 'e2eeMailbox:status') {
        const s = args.slot as typeof targetA;
        return { ...s, revision: 7, status: 'NeedsEnvelope' };
      }
      throw new Error(`unexpected call ${name}`);
    });
    const mailbox = network.mailbox('cc'.repeat(32));
    const [r1, r2] = await Promise.all([
      Effect.runPromise(mailbox.status(targetA)),
      Effect.runPromise(mailbox.status(targetB)),
    ]);
    expect(r1.revision).toBe(7);
    expect(r2.revision).toBe(7);
    await Promise.all([
      Effect.runPromise(mailbox.status(targetA)),
      Effect.runPromise(mailbox.status(targetC)),
    ]);
    expect(calls).toEqual([
      'e2eeMailbox:batchStatus',
      'e2eeMailbox:status',
      'e2eeMailbox:status',
      'e2eeMailbox:status',
    ]);
  }
});

it('accepts https and loopback http content gateway URLs while rejecting remote plain http', async () => {
  for (const [gatewayBaseUrl, ok] of [
    ['https://streams.example.test', true],
    ['http://127.0.0.1:25081', true],
    ['http://localhost:8787', true],
    ['http://[::1]:8787', true],
    ['http://streams.example.test', false],
  ] as const) {
    const { network } = fixture(async () => ({
      token: 'ordinary',
      bucketId: 'ws-bucket-1',
      gatewayBaseUrl,
      expiresAt: 1000,
      expiresIn: 900,
    }));
    const exit = await Effect.runPromiseExit(network.contentToken('ab'.repeat(32), {}));
    expect(Exit.isSuccess(exit)).toBe(ok);
  }
});

it('keeps the server route switch on an encrypted content grant', async () => {
  const { network } = fixture(async () => ({
    token: 'ordinary',
    bucketId: 'ws-bucket-1',
    gatewayBaseUrl: 'https://streams.example.test',
    routeCandidates: ['tokyo'],
    expiresAt: 1000,
    expiresIn: 900,
  }));
  const grant = await Effect.runPromise(network.contentToken('ab'.repeat(32), {}));
  expect(grant.routeCandidates).toEqual(['tokyo']);
});

it('after workspace creation, appendCas then readAfter(-1) consumes inline record 1 with pinned genesis without a history action', async () => {
  const f = await appendOriginal();
  const calls: string[] = [];
  const { network } = fixture(
    async (name) => {
      calls.push(name);
      return { status: 'committed', recordHash: f.id, historyPage: f.inline };
    },
    f.scope,
    { genesisRecordHex: f.genesisRecordHex }
  );
  const ledger = network.ledger('cc'.repeat(32));
  await Effect.runPromise(ledger.log.appendCas(f.scope.genesis, f.expected, f.record, null));
  const page = await Effect.runPromise(ledger.source.readAfter('-1'));
  expect(page.records).toEqual([f.genesisRecord, f.record]);
  expect(page.requestOffset).toBe('-1');
  expect(page.nextOffset).toBe(f.inline.position);
  expect(
    Result.isSuccess(
      verifyLedger({
        anchor: f.scope.genesis,
        records: page.records,
        checkpoint: { length: 2, head: hashRecordBytes(f.record) },
      })
    )
  ).toBe(true);
  expect(calls).toEqual(['e2eeWorkspaces:appendRecord']);
});

it.each([undefined, 'zz', 'ordinary', 'wrong-pin'])(
  'missing or invalid pinned genesis %s keeps bootstrap history fallback',
  async (genesisRecordHex) => {
    const f = await appendOriginal();
    const calls: string[] = [];
    const { network } = fixture(
      async (name) => {
        calls.push(name);
        return name === 'e2eeWorkspaces:appendRecord'
          ? { status: 'committed', recordHash: f.id, historyPage: f.inline }
          : {
              ...f.inline,
              startIndex: 0,
              recordsHex: [f.genesisRecordHex, ...f.inline.recordsHex],
            };
      },
      f.scope,
      {
        genesisRecordHex:
          genesisRecordHex === 'ordinary'
            ? Buffer.from(f.record).toString('hex')
            : genesisRecordHex === 'wrong-pin'
              ? // A body byte: the v2 record hash covers the body, never the signature.
                f.genesisRecordHex.slice(0, 40) +
                (f.genesisRecordHex.slice(40, 42) === '00' ? '01' : '00') +
                f.genesisRecordHex.slice(42)
              : genesisRecordHex,
      }
    );
    const ledger = network.ledger('cc'.repeat(32));
    await Effect.runPromise(ledger.log.appendCas(f.scope.genesis, f.expected, f.record, null));
    expect((await Effect.runPromise(ledger.source.readAfter('-1'))).records).toEqual([
      f.genesisRecord,
      f.record,
    ]);
    expect(calls).toEqual(['e2eeWorkspaces:appendRecord', 'e2eeWorkspaces:history']);
  }
);

it('populates withinRoundCache when consuming inlineMailboxStatuses after put', async () => {
  const target = { genesis: hash, epoch: 1, recipient: '77'.repeat(32) };
  const frameHex = 'ab'.repeat(32);
  const calls: string[] = [];
  const { network } = fixture(async (name) => {
    calls.push(name);
    if (name === 'e2eeMailbox:put') {
      return {
        frameHex,
        slot: { ...target, revision: 2, status: 'EnvelopeStored' as const },
      };
    }
    throw new Error(`unexpected call ${name}`);
  });
  const mailbox = network.mailbox('cc'.repeat(32));
  await Effect.runPromise(mailbox.put('ee'.repeat(16), new Uint8Array(32).fill(0xab)));
  const first = await Effect.runPromise(mailbox.status(target));
  const second = await Effect.runPromise(mailbox.status(target));
  expect(first).toEqual({ ...target, revision: 2, status: 'EnvelopeStored' });
  expect(second).toEqual(first);
  expect(calls).toEqual(['e2eeMailbox:put']);
});

it('caches batchStatus results and invalidates only the target device slot on mailbox.put', async () => {
  const targetA = { genesis: hash, epoch: 1, recipient: '11'.repeat(32) };
  const targetB = { genesis: hash, epoch: 1, recipient: '22'.repeat(32) };
  const calls: string[] = [];
  let revA = 1;
  const { network } = fixture(async (name, args) => {
    calls.push(name);
    if (name === 'e2eeMailbox:batchStatus') {
      const slots = (
        args as { slots: Array<{ genesis: string; epoch: number; recipient: string }> }
      ).slots;
      return slots.map((s) => ({
        ...s,
        revision: s.recipient === targetA.recipient ? revA : 1,
        status: 'NeedsEnvelope' as const,
      }));
    }
    if (name === 'e2eeMailbox:put') {
      revA = 2;
      return {
        frameHex: 'ab'.repeat(32),
        slot: { ...targetA, revision: revA, status: 'EnvelopeStored' as const },
      };
    }
    throw new Error(`unexpected call ${name}`);
  });
  const mailbox = network.mailbox('cc'.repeat(32));
  const [statusA1, statusB1] = await Promise.all([
    Effect.runPromise(mailbox.status(targetA)),
    Effect.runPromise(mailbox.status(targetB)),
  ]);
  expect(statusA1.status).toBe('NeedsEnvelope');
  expect(statusB1.status).toBe('NeedsEnvelope');
  expect(calls).toEqual(['e2eeMailbox:batchStatus']);

  // Second read of B hits withinRoundCache without a network call.
  expect(await Effect.runPromise(mailbox.status(targetB))).toEqual(statusB1);
  expect(calls).toEqual(['e2eeMailbox:batchStatus']);

  // Putting to A invalidates only A; B remains cached with zero extra network queries.
  await Effect.runPromise(mailbox.put('ee'.repeat(16), new Uint8Array(32).fill(0xab)));
  expect(await Effect.runPromise(mailbox.status(targetB))).toEqual(statusB1);
  expect(await Effect.runPromise(mailbox.status(targetA))).toEqual({
    ...targetA,
    revision: 2,
    status: 'EnvelopeStored',
  });
  expect(calls).toEqual(['e2eeMailbox:batchStatus', 'e2eeMailbox:put']);
});

it('pages every feed read in position mode: genesis from index 0, a stored offset by after', async () => {
  const seen: unknown[] = [];
  const { network } = fixture(async (_name, args) => {
    seen.push(args);
    return page(['aa']);
  });
  const ledger = network.ledger('ab'.repeat(32));
  await Effect.runPromise(ledger.source.readAfter('-1'));
  await Effect.runPromise(ledger.source.readAfter('opaque/7'));
  expect(seen).toEqual([
    { workspaceId: scope.workspaceId, credential: 'ab'.repeat(32), fromIndex: 0, limit: 129 },
    { workspaceId: scope.workspaceId, credential: 'ab'.repeat(32), after: 'opaque/7', limit: 129 },
  ]);
});

it('accepts a full 129-record page of a ledger past 16,384 records and refuses 130', async () => {
  let records = 129;
  const seen: unknown[] = [];
  const { network } = fixture(async (_name, args) => {
    seen.push(args);
    return {
      ...page(Array.from({ length: records }, () => 'aa')),
      startIndex: 20_000,
      checkpoint: { length: 40_000, headHash: '22'.repeat(32) },
      position: 'opaque/20129',
      nextCursor: 'more',
    };
  });
  const join = network.ledger('ab'.repeat(32)).join;
  const read = await Effect.runPromise(join.readRecords(20_000, 129));
  expect(read.records).toHaveLength(129);
  expect(read.tip.length).toBe(40_000);
  expect(Buffer.from(read.tip.head.toBytes()).toString('hex')).toBe('22'.repeat(32));
  expect(read.nextOffset).toBe('opaque/20129');
  expect(seen).toEqual([
    { workspaceId: scope.workspaceId, credential: 'ab'.repeat(32), fromIndex: 20_000, limit: 129 },
  ]);
  records = 130;
  expect(failureOf(await Effect.runPromiseExit(join.readRecords(20_000, 129)))).toMatchObject({
    _tag: 'LedgerLogError',
  });
});

it('refuses a join page that does not start at the requested index or names another genesis', async () => {
  let reply: object = { ...page(['aa']), startIndex: 1 };
  const { network } = fixture(async () => reply);
  const join = network.ledger('ab'.repeat(32)).join;
  expect(Exit.isFailure(await Effect.runPromiseExit(join.readRecords(0, 129)))).toBe(true);
  reply = { ...page(['aa']), genesisHash: '33'.repeat(32) };
  expect(Exit.isFailure(await Effect.runPromiseExit(join.readRecords(0, 129)))).toBe(true);
  reply = page(['aa']);
  expect((await Effect.runPromise(join.readRecords(0, 129))).records).toHaveLength(1);
});

const snapshotVector = vector.snapshotV7;
const snapshotRoutes = (account: () => string | null = () => 'session') => {
  const seen: { path: string; headers: Headers }[] = [];
  const fromHex = (value: string) => new Uint8Array(Buffer.from(value, 'hex'));
  const bodies: Record<string, Uint8Array<ArrayBuffer>> = {
    [`/e2ee/workspaces/${scope.workspaceId}/snapshots/${snapshotVector.stateDigest}/manifest`]:
      fromHex(snapshotVector.manifestHex),
    [`/e2ee/workspaces/${scope.workspaceId}/snapshots/${snapshotVector.stateDigest}/chunks/0`]:
      fromHex(snapshotVector.snapshotHex),
  };
  const fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    seen.push({ path: url.pathname, headers: new Headers(init?.headers) });
    const body = bodies[url.pathname];
    return body
      ? new Response(body, { status: 200, headers: { 'content-length': String(body.length) } })
      : new Response(JSON.stringify({ code: 'e2ee_device_revoked' }), { status: 403 });
  }) as typeof globalThis.fetch;
  return {
    seen,
    routes: {
      origin: 'https://deployment.example',
      sessionToken: () => Effect.succeed(account()),
      fetch,
    },
  };
};
const digestOf = (value: string) =>
  Result.getOrThrow(Bytes.stateDigest(new Uint8Array(Buffer.from(value, 'hex'))));
const snapshotBudget = Result.getOrThrow(snapshotDownloadBudget(129));

it('reads a checkpoint snapshot over the streamed routes with the session token and device credential', async () => {
  const { routes, seen } = snapshotRoutes();
  const { network } = fixture(
    async () => {
      throw new Error('no RPC');
    },
    scope,
    { snapshotRoutes: routes }
  );
  const bytes = await Effect.runPromise(
    network
      .ledger('ab'.repeat(32))
      .join.readSnapshot(digestOf(snapshotVector.stateDigest), snapshotBudget)
  );
  expect(Buffer.from(bytes).toString('hex')).toBe(snapshotVector.snapshotHex);
  expect(seen.map((row) => row.path.split('/').at(-1))).toEqual(['manifest', '0']);
  expect(seen[0]!.headers.get('authorization')).toBe('Bearer session');
  expect(seen[0]!.headers.get('x-lody-e2ee-credential')).toBe('ab'.repeat(32));
});

it('fails a snapshot read with its refusal, or at all without configured routes', async () => {
  const { routes } = snapshotRoutes();
  const { network } = fixture(
    async () => {
      throw new Error('no RPC');
    },
    scope,
    { snapshotRoutes: routes }
  );
  const refused = await Effect.runPromiseExit(
    network.ledger('ab'.repeat(32)).join.readSnapshot(digestOf('44'.repeat(32)), snapshotBudget)
  );
  expect(failureOf(refused)).toMatchObject({ _tag: 'LedgerLogError' });
  expect(causeOf(refused)).toMatchObject({
    _tag: 'SnapshotReadError',
    code: 'refused',
    detail: 'e2ee_device_revoked',
  });
  const unconfigured = fixture(async () => page(['aa'])).network;
  expect(
    failureOf(
      await Effect.runPromiseExit(
        unconfigured
          .ledger('ab'.repeat(32))
          .join.readSnapshot(digestOf(snapshotVector.stateDigest), snapshotBudget)
      )
    )
  ).toMatchObject({ _tag: 'LedgerLogError' });
});

it('uses the retained nextCursor alone on feed continuation pages and starts fresh after upToDate', async () => {
  const calls: unknown[] = [];
  const cp = { length: 2, headHash: '22'.repeat(32) };
  const { network } = fixture(async (_name, args) => {
    calls.push(args);
    if (calls.length === 1)
      return {
        ...page(['aa']),
        checkpoint: cp,
        startIndex: 0,
        position: 'pos-1',
        nextCursor: 'cur-1',
      };
    if (calls.length === 2)
      return {
        ...page(['bb']),
        checkpoint: cp,
        startIndex: 1,
        position: 'pos-2',
        nextCursor: null,
      };
    return { ...page([]), checkpoint: cp, startIndex: 2, position: 'pos-2', nextCursor: null };
  });
  const source = network.ledger('ab'.repeat(32)).source;
  const first = await Effect.runPromise(source.readAfter('-1'));
  expect(first.upToDate).toBe(false);
  expect(first.nextOffset).toBe('pos-1');
  const second = await Effect.runPromise(source.readAfter(first.nextOffset));
  expect(second.upToDate).toBe(true);
  expect(second.nextOffset).toBe('pos-2');
  await Effect.runPromise(source.readAfter(second.nextOffset));
  expect(calls).toEqual([
    { workspaceId: scope.workspaceId, credential: 'ab'.repeat(32), fromIndex: 0, limit: 129 },
    { workspaceId: scope.workspaceId, credential: 'ab'.repeat(32), cursor: 'cur-1' },
    { workspaceId: scope.workspaceId, credential: 'ab'.repeat(32), after: 'pos-2', limit: 129 },
  ]);
});

it('retains snapshot download budget across retries so failed chunk bytes are never refunded', async () => {
  const fromHex = (value: string) => new Uint8Array(Buffer.from(value, 'hex'));
  const manifestBytes = fromHex(snapshotVector.manifestHex);
  const badChunk = fromHex(snapshotVector.snapshotHex);
  badChunk[badChunk.length - 1]! ^= 1;
  const goodChunk = fromHex(snapshotVector.snapshotHex);
  let chunkCalls = 0;
  const routes = {
    origin: 'https://deployment.example',
    sessionToken: () => Effect.succeed('session'),
    fetch: (async (input: URL | RequestInfo) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/manifest')) {
        return new Response(manifestBytes, {
          status: 200,
          headers: { 'content-length': String(manifestBytes.length) },
        });
      }
      chunkCalls++;
      const body = chunkCalls === 1 ? badChunk : goodChunk;
      return new Response(body, {
        status: 200,
        headers: { 'content-length': String(body.length) },
      });
    }) as typeof globalThis.fetch,
  };
  const { network } = fixture(
    async () => {
      throw new Error('no RPC');
    },
    scope,
    { snapshotRoutes: routes }
  );
  const join = network.ledger('ab'.repeat(32)).join;
  const first = await Effect.runPromiseExit(
    join.readSnapshot(digestOf(snapshotVector.stateDigest), snapshotBudget)
  );
  expect(Exit.isFailure(first)).toBe(true);
  expect(chunkCalls).toBe(1);
  const retry = await Effect.runPromise(
    join.readSnapshot(digestOf(snapshotVector.stateDigest), snapshotBudget)
  );
  expect(Buffer.from(retry).toString('hex')).toBe(snapshotVector.snapshotHex);
  expect(chunkCalls).toBe(2);
});

it('coalesces concurrent snapshot reads on one download and tightens feed limit by maxRecords', async () => {
  const fromHex = (value: string) => new Uint8Array(Buffer.from(value, 'hex'));
  const manifestBytes = fromHex(snapshotVector.manifestHex);
  const chunkBytes = fromHex(snapshotVector.snapshotHex);
  let manifestCalls = 0;
  let chunkCalls = 0;
  let releaseChunk!: () => void;
  const chunkGate = new Promise<void>((resolve) => {
    releaseChunk = resolve;
  });
  let chunkEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    chunkEntered = resolve;
  });
  const routes = {
    origin: 'https://deployment.example',
    sessionToken: () => Effect.succeed('session'),
    fetch: (async (input: URL | RequestInfo) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/manifest')) {
        manifestCalls++;
        return new Response(manifestBytes, {
          status: 200,
          headers: { 'content-length': String(manifestBytes.length) },
        });
      }
      chunkCalls++;
      chunkEntered();
      await chunkGate;
      return new Response(chunkBytes, {
        status: 200,
        headers: { 'content-length': String(chunkBytes.length) },
      });
    }) as typeof globalThis.fetch,
  };
  const calls: unknown[] = [];
  let failContinuationOnce = true;
  const cp = { length: 2, headHash: '22'.repeat(32) };
  const { network } = fixture(
    async (_name, args) => {
      calls.push(args);
      if (calls.length === 1)
        return {
          ...page(['aa']),
          checkpoint: cp,
          startIndex: 0,
          position: 'pos-1',
          nextCursor: 'cur-1',
        };
      if (failContinuationOnce) {
        failContinuationOnce = false;
        throw new Error('transient');
      }
      return {
        ...page(['bb']),
        checkpoint: cp,
        startIndex: 1,
        position: 'pos-2',
        nextCursor: null,
      };
    },
    scope,
    { snapshotRoutes: routes }
  );
  const ledger = network.ledger('ab'.repeat(32));

  const p1 = Effect.runPromise(
    ledger.join.readSnapshot(digestOf(snapshotVector.stateDigest), snapshotBudget * 2)
  );
  await entered;
  const p2 = Effect.runPromise(
    ledger.join.readSnapshot(digestOf(snapshotVector.stateDigest), snapshotBudget)
  );
  releaseChunk();
  const [b1, b2] = await Promise.all([p1, p2]);
  expect(Buffer.from(b1).toString('hex')).toBe(snapshotVector.snapshotHex);
  expect(Buffer.from(b2).toString('hex')).toBe(snapshotVector.snapshotHex);
  expect(manifestCalls).toBe(1);
  expect(chunkCalls).toBe(1);

  const first = await Effect.runPromise(ledger.source.readAfter('-1', { maxRecords: 50 }));
  expect(first.nextOffset).toBe('pos-1');
  const failed = await Effect.runPromiseExit(ledger.source.readAfter('pos-1', { maxRecords: 49 }));
  expect(Exit.isFailure(failed)).toBe(true);
  const retried = await Effect.runPromise(ledger.source.readAfter('pos-1', { maxRecords: 49 }));
  expect(retried.nextOffset).toBe('pos-2');
  expect(calls).toEqual([
    { workspaceId: scope.workspaceId, credential: 'ab'.repeat(32), fromIndex: 0, limit: 50 },
    { workspaceId: scope.workspaceId, credential: 'ab'.repeat(32), cursor: 'cur-1', limit: 49 },
    { workspaceId: scope.workspaceId, credential: 'ab'.repeat(32), cursor: 'cur-1', limit: 49 },
  ]);
});

it('cleans up in-flight snapshot state and wakes waiters when a download is interrupted', async () => {
  const fromHex = (value: string) => new Uint8Array(Buffer.from(value, 'hex'));
  const manifestBytes = fromHex(snapshotVector.manifestHex);
  const chunkBytes = fromHex(snapshotVector.snapshotHex);
  let releaseFirstChunk!: () => void;
  let firstChunkBlocked = true;
  const firstChunkGate = new Promise<void>((resolve) => {
    releaseFirstChunk = resolve;
  });
  let chunkEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    chunkEntered = resolve;
  });
  const routes = {
    origin: 'https://deployment.example',
    sessionToken: () => Effect.succeed('session'),
    fetch: (async (input: URL | RequestInfo, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/manifest')) {
        return new Response(manifestBytes, {
          status: 200,
          headers: { 'content-length': String(manifestBytes.length) },
        });
      }
      if (firstChunkBlocked) {
        firstChunkBlocked = false;
        chunkEntered();
        await new Promise<void>((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
          firstChunkGate.then(resolve);
        });
      }
      return new Response(chunkBytes, {
        status: 200,
        headers: { 'content-length': String(chunkBytes.length) },
      });
    }) as typeof globalThis.fetch,
  };
  const { network } = fixture(async () => page([]), scope, { snapshotRoutes: routes });
  const ledger = network.ledger('ab'.repeat(32));
  const digest = digestOf(snapshotVector.stateDigest);

  await Effect.runPromise(
    Effect.gen(function* () {
      const leader = yield* Effect.forkChild(ledger.join.readSnapshot(digest, snapshotBudget));
      yield* Effect.promise(() => entered);
      const waiter = yield* Effect.forkChild(ledger.join.readSnapshot(digest, snapshotBudget));
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(leader);
      const waiterExit = yield* Fiber.await(waiter);
      expect(Exit.isFailure(waiterExit)).toBe(true);
      releaseFirstChunk();
      const retried = yield* ledger.join.readSnapshot(digest, snapshotBudget);
      expect(Buffer.from(retried).toString('hex')).toBe(snapshotVector.snapshotHex);
    })
  );
});

it('preserves verified snapshot chunks across a tighter concurrent budget and rejects over-limit feed pages without advancing cursor', async () => {
  const fromHex = (value: string) => new Uint8Array(Buffer.from(value, 'hex'));
  const manifestBytes = fromHex(snapshotVector.manifestHex);
  const chunkBytes = fromHex(snapshotVector.snapshotHex);
  let manifestCalls = 0;
  let chunkCalls = 0;
  let releaseChunk!: () => void;
  const chunkGate = new Promise<void>((resolve) => {
    releaseChunk = resolve;
  });
  let chunkEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    chunkEntered = resolve;
  });
  const routes = {
    origin: 'https://deployment.example',
    sessionToken: () => Effect.succeed('session'),
    fetch: (async (input: URL | RequestInfo) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/manifest')) {
        manifestCalls++;
        return new Response(manifestBytes, {
          status: 200,
          headers: { 'content-length': String(manifestBytes.length) },
        });
      }
      chunkCalls++;
      chunkEntered();
      await chunkGate;
      return new Response(chunkBytes, {
        status: 200,
        headers: { 'content-length': String(chunkBytes.length) },
      });
    }) as typeof globalThis.fetch,
  };
  const calls: unknown[] = [];
  let overLimitOnce = true;
  const cp = { length: 2, headHash: '22'.repeat(32) };
  const { network } = fixture(
    async (_name, args) => {
      calls.push(args);
      if (calls.length === 1)
        return {
          ...page(['aa']),
          checkpoint: cp,
          startIndex: 0,
          position: 'pos-1',
          nextCursor: 'cur-1',
        };
      if (overLimitOnce) {
        overLimitOnce = false;
        return {
          ...page(['bb', 'cc']),
          checkpoint: cp,
          startIndex: 1,
          position: 'pos-3',
          nextCursor: 'cur-2',
        };
      }
      return {
        ...page(['bb']),
        checkpoint: cp,
        startIndex: 1,
        position: 'pos-2',
        nextCursor: null,
      };
    },
    scope,
    { snapshotRoutes: routes }
  );
  const ledger = network.ledger('ab'.repeat(32));
  const digest = digestOf(snapshotVector.stateDigest);

  const p1 = Effect.runPromiseExit(ledger.join.readSnapshot(digest, snapshotBudget));
  await entered;
  const p2 = Effect.runPromiseExit(ledger.join.readSnapshot(digest, 1));
  releaseChunk();
  const [e1, e2] = await Promise.all([p1, p2]);
  expect(Exit.isSuccess(e1)).toBe(true);
  if (Exit.isSuccess(e1)) {
    expect(Buffer.from(e1.value).toString('hex')).toBe(snapshotVector.snapshotHex);
  }
  expect(Exit.isFailure(e2)).toBe(true);
  expect(manifestCalls).toBe(1);
  expect(chunkCalls).toBe(1);

  const first = await Effect.runPromise(ledger.source.readAfter('-1', { maxRecords: 1 }));
  expect(first.nextOffset).toBe('pos-1');
  const overLimit = await Effect.runPromiseExit(
    ledger.source.readAfter('pos-1', { maxRecords: 1 })
  );
  expect(Exit.isFailure(overLimit)).toBe(true);
  const retry = await Effect.runPromise(ledger.source.readAfter('pos-1', { maxRecords: 1 }));
  expect(retry.nextOffset).toBe('pos-2');
  expect(calls).toEqual([
    { workspaceId: scope.workspaceId, credential: 'ab'.repeat(32), fromIndex: 0, limit: 1 },
    { workspaceId: scope.workspaceId, credential: 'ab'.repeat(32), cursor: 'cur-1', limit: 1 },
    { workspaceId: scope.workspaceId, credential: 'ab'.repeat(32), cursor: 'cur-1', limit: 1 },
  ]);
});

it('shares snapshot download state and in-flight coalescing across repeated remote.joinSource calls', async () => {
  const fromHex = (value: string) => new Uint8Array(Buffer.from(value, 'hex'));
  const manifestBytes = fromHex(snapshotVector.manifestHex);
  const chunkBytes = fromHex(snapshotVector.snapshotHex);
  let manifestCalls = 0;
  let chunkCalls = 0;
  let releaseChunk!: () => void;
  let markEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  const chunkGate = new Promise<void>((resolve) => {
    releaseChunk = resolve;
  });
  const routes = {
    origin: 'https://snapshots.example.test',
    sessionToken: () => Effect.succeed('session-tok'),
    fetch: async (url: string | URL | Request) => {
      const target = String(url);
      if (target.endsWith('/manifest')) {
        manifestCalls++;
        return new Response(manifestBytes, {
          status: 200,
          headers: { 'content-length': String(manifestBytes.length) },
        });
      }
      chunkCalls++;
      markEntered();
      await chunkGate;
      return new Response(chunkBytes, {
        status: 200,
        headers: { 'content-length': String(chunkBytes.length) },
      });
    },
  };
  const { network } = fixture(async () => ({}), scope, { snapshotRoutes: routes });
  const cred = new Uint8Array(32).fill(0xab);
  const digest = digestOf(snapshotVector.stateDigest);
  const p1 = Effect.runPromise(
    network.remote.joinSource!(cred).readSnapshot(digest, snapshotBudget)
  );
  await entered;
  const p2 = Effect.runPromise(
    network.remote.joinSource!(cred).readSnapshot(digest, snapshotBudget)
  );
  releaseChunk();
  const [b1, b2] = await Promise.all([p1, p2]);
  expect(Buffer.from(b1).toString('hex')).toBe(snapshotVector.snapshotHex);
  expect(Buffer.from(b2).toString('hex')).toBe(snapshotVector.snapshotHex);
  expect(manifestCalls).toBe(1);
  expect(chunkCalls).toBe(1);
});

it('retains and loads >72 MiB chunked approval evidence through IndexedDB ClientApprovalEvidenceStore', async () => {
  const { Layer } = await import('effect');
  const { IDBFactory, IDBKeyRange } = await import('fake-indexeddb');
  const { indexedDbClientApprovalEvidence } = await import('@lody/e2ee-core/adapters/indexeddb');
  const { ClientApprovalEvidenceStore, DeviceIdentity, WorkspaceScope } =
    await import('@lody/e2ee-core/services');
  const prevIdb = globalThis.indexedDB;
  const prevRange = globalThis.IDBKeyRange;
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  try {
    const pair = (await crypto.subtle.generateKey('Ed25519', true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    const pubKey = Result.getOrThrow(Bytes.signingPublicKey(rawPub));
    const binding = {
      accountId: 'acc',
      workspaceId: 'ws-big',
      genesis: scope.genesis,
      installationId: '11'.repeat(32),
      device: pubKey,
      deviceId: Result.getOrThrow(Bytes.deviceId(new Uint8Array(32).fill(7))),
    };
    const layer = indexedDbClientApprovalEvidence({
      databaseName: 'test-big-approval-evidence',
      binding,
      mode: 'create-or-open',
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(WorkspaceScope, { genesis: scope.genesis }),
          Layer.succeed(DeviceIdentity, {
            signer: { publicKey: pubKey },
          } as never)
        )
      )
    );
    const pages = Array.from({ length: 50 }, (_, i) => new Uint8Array(1_500_000).fill(i & 0xff));
    const retained = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* ClientApprovalEvidenceStore;
          const saved = yield* store.retain('aa'.repeat(16), pages);
          const loaded = yield* store.load('aa'.repeat(16));
          return { savedCount: saved.length, loadedCount: loaded?.length ?? 0 };
        }).pipe(Effect.provide(layer))
      )
    );
    expect(retained).toEqual({ savedCount: 50, loadedCount: 50 });
  } finally {
    globalThis.indexedDB = prevIdb;
    globalThis.IDBKeyRange = prevRange;
  }
});

it('5D P1-1: allows concurrent checkpoint advance during continuation, while rejecting startIndex jumps and short terminal pages', async () => {
  const cp1 = { length: 3, headHash: '11'.repeat(32) };
  const cp2 = { length: 4, headHash: '22'.repeat(32) };
  let mode: 'advance-checkpoint' | 'jump-start' | 'short-terminal' = 'advance-checkpoint';
  let call = 0;
  const { network } = fixture(async () => {
    call++;
    if (mode === 'short-terminal') {
      return {
        ...page(['aa']),
        checkpoint: cp1,
        startIndex: 0,
        position: 'pos-1',
        nextCursor: null,
      };
    }
    if (call === 1) {
      return {
        ...page(['aa']),
        checkpoint: cp1,
        startIndex: 0,
        position: 'pos-1',
        nextCursor: 'cur-1',
      };
    }
    if (mode === 'advance-checkpoint') {
      return {
        ...page(['bb', 'cc', 'dd']),
        checkpoint: cp2,
        startIndex: 1,
        position: 'pos-4',
        nextCursor: null,
      };
    }
    return {
      ...page(['cc']),
      checkpoint: cp1,
      startIndex: 2,
      position: 'pos-3',
      nextCursor: null,
    };
  }, scope);

  const ledger1 = network.ledger('ab'.repeat(32));
  await Effect.runPromise(ledger1.source.readAfter('-1'));
  const advanced = await Effect.runPromiseExit(ledger1.source.readAfter('pos-1'));
  expect(Exit.isSuccess(advanced)).toBe(true);

  mode = 'jump-start';
  call = 0;
  const ledger2 = network.ledger('ab'.repeat(32));
  await Effect.runPromise(ledger2.source.readAfter('-1'));
  const jumped = await Effect.runPromiseExit(ledger2.source.readAfter('pos-1'));
  expect(Exit.isFailure(jumped)).toBe(true);

  mode = 'short-terminal';
  call = 0;
  const ledger3 = network.ledger('ab'.repeat(32));
  const shortTerm = await Effect.runPromiseExit(ledger3.source.readAfter('-1'));
  expect(Exit.isFailure(shortTerm)).toBe(true);
});

it('isolates snapshot download budgets and in-flight coalescing across distinct device credentials', async () => {
  const vector = snapshotVector;
  const manifestBytes = new Uint8Array(Buffer.from(vector.manifestHex, 'hex'));
  const chunkBytes = new Uint8Array(Buffer.from(vector.snapshotHex, 'hex'));
  const digest = digestOf(vector.stateDigest);
  const seenCredentials: string[] = [];
  let releaseFirst!: () => void;
  let markFirstEntered!: () => void;
  const firstEntered = new Promise<void>((resolve) => {
    markFirstEntered = resolve;
  });
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let failCredA = false;
  const routes = {
    origin: 'https://snapshots.example.test',
    sessionToken: () => Effect.succeed('session-tok'),
    fetch: async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      const headers = new Headers(init?.headers);
      const cred = headers.get('x-lody-e2ee-credential') ?? '';
      if (target.endsWith('/manifest')) {
        seenCredentials.push(cred);
        return new Response(manifestBytes, {
          status: 200,
          headers: { 'content-length': String(manifestBytes.length) },
        });
      }
      if (cred === 'aa'.repeat(32) && failCredA) {
        return new Response(chunkBytes.subarray(0, Math.max(1, chunkBytes.length - 1)), {
          status: 200,
          headers: { 'content-length': String(chunkBytes.length) },
        });
      }
      if (cred === 'aa'.repeat(32)) {
        markFirstEntered();
        await firstGate;
      }
      return new Response(chunkBytes, {
        status: 200,
        headers: { 'content-length': String(chunkBytes.length) },
      });
    },
  };
  const { network } = fixture(async () => ({}), scope, { snapshotRoutes: routes });
  const credA = new Uint8Array(32).fill(0xaa);
  const credB = new Uint8Array(32).fill(0xbb);
  const readA = Effect.runPromise(
    network.remote.joinSource!(credA).readSnapshot(digest, snapshotBudget)
  );
  await firstEntered;
  const readB = await Effect.runPromise(
    network.remote.joinSource!(credB).readSnapshot(digest, snapshotBudget)
  );
  releaseFirst();
  const doneA = await readA;
  expect(doneA).toEqual(chunkBytes);
  expect(readB).toEqual(chunkBytes);
  expect(seenCredentials).toEqual(['aa'.repeat(32), 'bb'.repeat(32)]);

  failCredA = true;
  const exhausted = await Effect.runPromiseExit(
    network.remote.joinSource!(credA).readSnapshot(digest, chunkBytes.length)
  );
  expect(Exit.isFailure(exhausted)).toBe(true);
  const stillWorksForB = await Effect.runPromise(
    network.remote.joinSource!(credB).readSnapshot(digest, chunkBytes.length)
  );
  expect(stillWorksForB).toEqual(chunkBytes);
});

it('contentStreamGcToken sends device credential and optional rejectedToken, rejects lody bucket, and preserves GC refusal codes', async () => {
  const seenCalls: Array<{ name: string; args: unknown }> = [];
  const { network } = fixture(async (name, args) => {
    seenCalls.push({ name, args });
    return {
      token: 'gc-jwt',
      bucketId: 'lody-ec',
      gatewayBaseUrl: 'https://streams.example.test',
      shardHostSuffix: 'streams.example.test',
      expiresIn: 300,
      expiresAt: 1000,
    };
  });
  const grant = await Effect.runPromise(
    network.contentStreamGcToken('ab'.repeat(32), { rejectedToken: 'old-gc-jwt' })
  );
  expect(grant).toMatchObject({
    token: 'gc-jwt',
    bucketId: 'lody-ec',
    gatewayBaseUrl: 'https://streams.example.test',
    shardHostSuffix: 'streams.example.test',
    expiresIn: 300,
    expiresAt: 1000,
  });
  expect(seenCalls).toEqual([
    {
      name: 'e2eeContent:contentStreamGcToken',
      args: {
        workspaceId: 'workspace-A',
        credential: 'ab'.repeat(32),
        rejectedToken: 'old-gc-jwt',
      },
    },
  ]);

  // Rejects ordinary bucket 'lody'
  const { network: lodyBucketNet } = fixture(async () => ({
    token: 'gc-jwt',
    bucketId: 'lody',
    gatewayBaseUrl: 'https://streams.example.test',
    expiresIn: 300,
    expiresAt: 1000,
  }));
  const badBucketExit = await Effect.runPromiseExit(
    lodyBucketNet.contentStreamGcToken('ab'.repeat(32), {})
  );
  expect(Exit.isFailure(badBucketExit)).toBe(true);

  // Preserves stream_gc_not_enabled and e2ee_stream_gc_forbidden refusal codes
  for (const code of ['stream_gc_not_enabled', 'e2ee_stream_gc_forbidden'] as const) {
    const { network: errNet } = fixture(async () => {
      throw Object.assign(new Error(code), { data: { code } });
    });
    const exit = await Effect.runPromiseExit(errNet.contentStreamGcToken('ab'.repeat(32), {}));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err = Cause.squash(exit.cause) as { cause?: { code?: string } };
      expect(err?.cause?.code).toBe(code);
    }
  }

  // Older backend missing e2eeContent:contentStreamGcToken maps quietly to stream_gc_not_enabled
  const { network: missingActionNet } = fixture(async () => {
    throw new Error('Could not find public function for e2eeContent:contentStreamGcToken');
  });
  const missingExit = await Effect.runPromiseExit(
    missingActionNet.contentStreamGcToken('ab'.repeat(32), {})
  );
  expect(Exit.isFailure(missingExit)).toBe(true);
  if (Exit.isFailure(missingExit)) {
    const err = Cause.squash(missingExit.cause) as { cause?: { code?: string } };
    expect(err?.cause?.code).toBe('stream_gc_not_enabled');
  }
});
