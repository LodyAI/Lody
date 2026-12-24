import { Effect } from 'effect';
import { PrivateSessions as P, VerifiedLedger } from '@lody/e2ee-core';
import { DeviceIdentity } from '@lody/e2ee-core/services';
import type { DeviceIdHex } from '@lody/e2ee-core/protocol';
import { fromHex, toHex } from './bytes';
import { fail } from './errors';

/** Only signed HPKE ciphertext and its public route may be retained. */
export type PrivateKeyOriginal = Readonly<{ version: string; sender: string; frameHex: string }>;

/** One account/workspace/genesis/installation. Retain atomically returns the
 * first committed original. A failed read must never be interpreted as absence. */
export type PrivateRoom = {
  ring: P.PrivateSessionKeyring;
  count: number;
  owner: boolean;
  request?: string;
};
export type PrivateState = { policy: P.Policy; grant: P.Grant | null };
export interface PrivateKeyPorts {
  directory?(
    after: string
  ): Effect.Effect<{ heads: { session: string; request: string }[]; next: string | null }, unknown>;
  /** Discovery hints only. Each read still requires a verified grant. */
  retainedSessions?(): Effect.Effect<string[], unknown>;
  localState?(session: string, next?: PrivateState): Effect.Effect<PrivateState | null, unknown>;
  policy?(session: string): Effect.Effect<PrivateState | null, unknown>;
  change?(session: string, policy: P.Policy): Effect.Effect<boolean, unknown>;
  release?(
    session: string,
    request: string,
    recipient: string,
    frames: string[]
  ): Effect.Effect<boolean, unknown>;
  readLocal(slot: string): Effect.Effect<PrivateKeyOriginal | null, unknown>;
  retain(slot: string, original: PrivateKeyOriginal): Effect.Effect<PrivateKeyOriginal, unknown>;
  read(membershipId: string): Effect.Effect<
    {
      version: string;
      delivery: { sender: string; frameHex: string } | null;
    } | null,
    unknown
  >;
  put(input: {
    recipient: string;
    version: string;
    frameHex: string;
    expectedVersion?: null;
  }): Effect.Effect<
    { status: 'stored' | 'replayed' | 'conflict'; current: string | null },
    unknown
  >;
}

const validVersion = (id: string) => /^[0-9a-f]{32}$/.test(id);
const validDevice = (id: string) => /^[0-9a-f]{64}$/.test(id);
// Bound untrusted input before hex decoding. The core checks exact sizes per route.
const validOriginal = (hex: string) => hex.length <= 2850 && /^(?:[0-9a-f]{2})+$/.test(hex);
const wipe = (secret: P.UserSecret | P.PairSecret | P.ReadingSecret) =>
  Effect.sync(() => P.dispose(secret));

/** One trusted personal session. The three entry points separate network work
 * from local reads, including on the very first open after a process restart. */
export function privateSessions(ports: PrivateKeyPorts) {
  const identity = Effect.gen(function* () {
    const self = toHex((yield* DeviceIdentity).ledgerSigner.deviceId);
    const view = yield* (yield* VerifiedLedger).current();
    const state = view.inspectState();
    const device = state.devices.get(self as DeviceIdHex);
    if (!device || device.kind !== 'personal') return yield* fail('unauthorized');
    const member = toHex(device.membershipId.toBytes());
    const entry = state.members.get(member);
    if (!entry) return yield* fail('unauthorized');
    return { self, member, genesis: toHex(view.genesis.toBytes()), guest: entry.role === 'guest' };
  });
  const owner = Effect.gen(function* () {
    const me = yield* identity;
    if (me.guest) return yield* fail('unauthorized');
    return me;
  });
  type Owner = Effect.Success<typeof owner>;
  const openUser = Effect.fnUntraced(function* (me: Owner, row: PrivateKeyOriginal) {
    const { sender, frameHex, version } = row;
    if (!validVersion(version) || !validDevice(sender) || !validOriginal(frameHex))
      return yield* fail('corrupt');
    const scope = { member: me.member, genesis: me.genesis, version };
    const secret = yield* P.receiveDelivery({ kind: 'user', scope }, sender, fromHex(frameHex));
    if (secret.kind !== 'user') {
      P.dispose(secret);
      return yield* fail('corrupt');
    }
    return secret;
  });
  const wrap = Effect.fnUntraced(function* (
    me: Owner,
    key: P.UserSecret | P.PairSecret,
    recipient: string
  ) {
    return {
      sender: me.self,
      version: key.scope.version,
      frameHex: toHex(yield* P.prepareDelivery(key, recipient)),
    };
  });
  const withUser = <A, E, R>(
    me: Owner,
    version: string,
    use: (user: P.UserSecret) => Effect.Effect<A, E, R>
  ) =>
    Effect.gen(function* () {
      if (!validVersion(version)) return yield* fail('invalid-input');
      const row = yield* ports.readLocal('installed:' + version);
      if (!row) return yield* fail('key-pending');
      if (row.version !== version || row.sender !== me.self) return yield* fail('corrupt');
      return yield* Effect.acquireUseRelease(openUser(me, row), use, wipe);
    });

  // A mailbox hint is never used as a key, nor as a selector for an existing
  // conversation. Keep historical installations addressable by their original version.
  const initialize = Effect.fnUntraced(function* () {
    const me = yield* owner;
    const head = yield* ports.read(me.member);
    let row: PrivateKeyOriginal;
    if (head) {
      if (!validVersion(head.version)) return yield* fail('corrupt');
      if (!head.delivery) return yield* fail('key-pending');
      row = { ...head.delivery, version: head.version };
    } else {
      const pending = yield* ports.readLocal('initial');
      row =
        pending ??
        (yield* Effect.acquireUseRelease(
          Effect.suspend(() => Effect.fromResult(P.createUserSecret(me.genesis, me.member))),
          (user) =>
            wrap(me, user, me.self).pipe(
              Effect.flatMap((original) => ports.retain('initial', original))
            ),
          wipe
        ));
      if (row.sender !== me.self) return yield* fail('corrupt');
      yield* Effect.acquireUseRelease(openUser(me, row), () => Effect.void, wipe);
      const receipt = yield* ports.put({
        recipient: me.self,
        version: row.version,
        frameHex: row.frameHex,
        expectedVersion: null,
      });
      if (receipt.status === 'conflict' || receipt.current !== row.version)
        return yield* fail('conflict');
    }
    // Rewrap a peer's verified delivery to self. Later revocation of that peer
    // cannot strand the local installation or invalidate the personal history.
    const local = yield* Effect.acquireUseRelease(
      openUser(me, row),
      (user) => (row.sender === me.self ? Effect.succeed(row) : wrap(me, user, me.self)),
      wipe
    );
    yield* ports.retain('installed:' + local.version, local);
    return yield* withUser(me, local.version, () => Effect.succeed(local.version));
  });

  // Only call for an independently approved device. Core checks its current
  // ledger role and, for a personal delivery, the exact membership instance.
  const deliver = Effect.fnUntraced(function* (
    version: string,
    recipient: string,
    kind: 'personal' | 'machine',
    stageOnly = false
  ) {
    const me = yield* owner;
    if (
      !validDevice(recipient) ||
      recipient === me.self ||
      !validVersion(version) ||
      (kind !== 'personal' && kind !== 'machine')
    )
      return yield* fail('invalid-input');
    const slot = kind + ':' + version + ':' + recipient;
    const existing = yield* ports.readLocal(slot);
    const row =
      existing ??
      (yield* withUser(me, version, (user) =>
        Effect.gen(function* () {
          const original =
            kind === 'personal'
              ? yield* wrap(me, user, recipient)
              : yield* Effect.acquireUseRelease(
                  Effect.suspend(() => Effect.fromResult(P.forMachine(user, recipient))),
                  (pair) => wrap(me, pair, recipient),
                  wipe
                );
          return yield* ports.retain(slot, original);
        })
      ));
    const { frameHex } = row;
    if (row.sender !== me.self || row.version !== version || !validOriginal(frameHex))
      return yield* fail('corrupt');
    const scope = { genesis: me.genesis, member: me.member, version };
    yield* P.verifyOutgoing(
      kind === 'personal'
        ? { kind: 'user', scope }
        : { kind: 'pair', scope: { ...scope, machine: recipient } },
      recipient,
      fromHex(frameHex)
    );
    if (stageOnly) return;
    if ((yield* ports.readLocal('receipt:' + slot))?.frameHex === frameHex) return;
    const receipt = yield* ports.put({ recipient, version, frameHex });
    if (receipt.status === 'conflict' || receipt.current !== version)
      return yield* fail('conflict');
    yield* ports.retain('receipt:' + slot, row);
  });

  // Derive from an explicitly pinned initial version. A received frame never
  // selects an owner, machine or cut. The host owns cleanup through binding close.
  const localRing = Effect.fnUntraced(function* (
    version: string,
    machine: string,
    session: string,
    control = false
  ) {
    const me = yield* owner;
    const key = yield* Effect.acquireRelease(
      withUser(me, version, (user) =>
        Effect.acquireUseRelease(
          Effect.suspend(() => Effect.fromResult(P.forMachine(user, machine))),
          (pair) =>
            Effect.fromResult(control ? P.forControl(pair, session) : P.forSession(pair, session)),
          wipe
        )
      ),
      wipe
    );
    return yield* Effect.fromResult(P.keyring(key, 0));
  });
  const resume = Effect.fnUntraced(function* () {
    const me = yield* owner;
    const current = yield* ports.readLocal('confirmed');
    if (current) return yield* withUser(me, current.version, () => Effect.succeed(current.version));
    const version = yield* initialize();
    const row = yield* ports.readLocal('installed:' + version);
    if (!row) return yield* fail('key-pending');
    yield* ports.retain('confirmed', row);
    return version;
  });

  const state = Effect.fnUntraced(function* (session: string, remote: boolean) {
    const pinned = yield* ports.localState?.(session) ?? Effect.succeed(null);
    if (pinned) yield* P.verifyPolicy(session, pinned.policy);
    if (!remote || !ports.policy) return pinned;
    const latest = yield* ports.policy(session);
    if (!latest) {
      if (pinned) return yield* fail('conflict');
      return null;
    }
    yield* P.verifyPolicy(session, latest.policy, pinned?.policy);
    if (!ports.localState) return yield* fail('unsupported');
    // Never pin an unopened remote envelope. A malformed packet or a
    // temporary gap in delivery must not replace usable offline history.
    if ((yield* identity).member !== session.slice(4, 36)) return latest;
    const stored = yield* ports.localState(session, latest);
    if (!stored || stored.policy.signature !== latest.policy.signature)
      return yield* fail('conflict');
    return stored;
  });
  const derive = Effect.fnUntraced(function* (
    me: Owner,
    route: { machine: string; version: string; session: string },
    cut: string
  ) {
    return yield* withUser(me, route.version, (user) =>
      Effect.acquireUseRelease(
        Effect.suspend(() => Effect.fromResult(P.forMachine(user, route.machine))),
        (pair) => Effect.fromResult(P.forSession(pair, route.session, cut)),
        wipe
      )
    );
  });

  // The local document and its refresh fiber share one keyring. Persist a
  // verified policy before changing the writer. Never reset to the initial cut.
  const sync = Effect.fnUntraced(function* (
    session: string,
    remote: boolean,
    active?: PrivateRoom
  ) {
    const me = yield* identity;
    const route = yield* Effect.fromResult(P.parseSessionId(session));
    const writer = me.member === route.member;
    if (writer && me.guest) return yield* fail('unauthorized');
    let source = yield* state(session, remote);
    if (!writer && !remote && !source?.grant) source = yield* state(session, true);
    const grant = source?.grant;
    const cuts = source?.policy.cuts ?? [P.INITIAL_CUT];
    const workspace = source?.policy.audience.includes('workspace');
    if (
      !writer &&
      (!grant ||
        grant.frames.length !== cuts.length ||
        (!workspace && !source?.policy.audience.includes(me.member)))
    )
      return yield* fail('unauthorized');
    let result = active;
    // Verify every envelope before replacing a cached grant, even for old cuts.
    for (let i = writer ? (active?.count ?? 0) : 0; i < cuts.length; i++) {
      const cut = cuts[i]!;
      const read = Effect.gen(function* () {
        if (writer) return yield* derive(me, route, cut);
        const frame = grant!.frames[i]!;
        if (frame.length > 4096 || !/^(?:[0-9a-f]{2})+$/.test(frame)) return yield* fail('corrupt');
        const scope = { ...route, cut, genesis: me.genesis };
        if (workspace) return yield* P.openWorkspaceShare(scope, fromHex(frame));
        const key = yield* P.receiveDelivery(
          { kind: 'read', scope },
          grant!.sender,
          fromHex(frame)
        );
        if (key.kind !== 'read') {
          P.dispose(key);
          return yield* fail('corrupt');
        }
        return key;
      });
      const key = yield* Effect.acquireRelease(read, wipe);
      if (result && i < result.count) continue;
      if (result) yield* Effect.fromResult(P.install(result.ring, key, i));
      else result = { ring: yield* Effect.fromResult(P.keyring(key, i)), count: 0, owner: writer };
      result.count = i + 1;
    }
    if (!result) return yield* fail('key-pending');
    if (!writer && source && ports.localState) {
      const pinned = yield* ports.localState(session, source);
      if (pinned?.policy.signature !== source.policy.signature) return yield* fail('conflict');
    }
    result.request = source?.policy.request;
    return result;
  });
  const describe = Effect.fnUntraced(function* (session: string) {
    const me = yield* owner;
    const route = yield* Effect.fromResult(P.parseSessionId(session));
    if (me.member !== route.member) return yield* fail('unauthorized');
    const current = yield* state(session, true);
    const ledger = (yield* (yield* VerifiedLedger).current()).inspectState();
    const members = [...ledger.members.entries()]
      .filter(([id]) => id !== me.member)
      .map(([membershipId, row]) => ({ membershipId, cryptoUserId: toHex(row.userId.toBytes()) }));
    return {
      audience: current?.policy.audience ?? [],
      request: current?.policy.request ?? P.INITIAL_CUT,
      members,
    };
  });
  const share = Effect.fnUntraced(function* (
    session: string,
    expected: string,
    members: readonly string[],
    active?: PrivateRoom
  ) {
    const me = yield* owner;
    const route = yield* Effect.fromResult(P.parseSessionId(session));
    if (!ports.change || !ports.release || !ports.localState || !ports.policy)
      return yield* fail('unsupported');
    if (me.member !== route.member) return yield* fail('unauthorized');
    const audience = [...members].sort();
    const old = (yield* state(session, true))?.policy;
    if ((old?.request ?? P.INITIAL_CUT) !== expected) return yield* fail('conflict');
    const view = (yield* (yield* VerifiedLedger).current()).inspectState();
    if (
      audience.some((id) =>
        id === 'workspace' ? view.epoch.rotationRequired : !view.members.has(id)
      )
    )
      return yield* fail('conflict');
    const policy =
      old && JSON.stringify(old.audience) === JSON.stringify(audience)
        ? old
        : yield* P.preparePolicy(session, audience, old);
    if (policy !== old && !(yield* ports.change(session, policy))) return yield* fail('conflict');
    // Resume a partially delivered policy by selecting the same audience again.
    // No grant construction before confirmed compare-and-set.
    const stored = yield* ports.localState(session, { policy, grant: null });
    if (stored?.policy.signature !== policy.signature) return yield* fail('conflict');
    if (active) yield* sync(session, false, active);
    const release = ports.release;
    let failed = false;
    for (const member of audience) {
      const destinations =
        member === 'workspace'
          ? ['workspace']
          : [...view.devices.entries()]
              .filter(
                ([, d]) => d.kind === 'personal' && toHex(d.membershipId.toBytes()) === member
              )
              .map(([id]) => id);
      if (!destinations.length) failed = true;
      for (const recipient of destinations) {
        const released = yield* Effect.result(
          Effect.gen(function* () {
            const frames: string[] = [];
            for (const cut of policy.cuts) {
              const packet = yield* Effect.acquireUseRelease(
                derive(me, route, cut),
                (key) =>
                  recipient === 'workspace'
                    ? P.prepareWorkspaceShare(key)
                    : P.prepareDelivery(key, recipient),
                wipe
              );
              frames.push(toHex(packet));
            }
            return yield* release(session, policy.request, recipient, frames);
          })
        );
        if (released._tag === 'Failure' || !released.success) failed = true;
      }
    }
    if (failed) return yield* fail('key-pending');
    return policy.request;
  });
  const directory = Effect.fnUntraced(function* () {
    const me = yield* identity;
    const heads = new Map<string, string>();
    if (ports.directory) {
      let cursor = '';
      while (true) {
        const page = yield* ports.directory(cursor);
        for (const item of page.heads) heads.set(item.session, item.request);
        if (!page.next) break;
        if (page.next <= cursor) return yield* fail('corrupt');
        cursor = page.next;
      }
    }
    // Removing a reader stops future updates, but their previous history is
    // still discoverable on this installation. Never invent a remote head.
    const retained = ports.retainedSessions
      ? yield* ports.retainedSessions().pipe(Effect.orElseSucceed(() => []))
      : [];
    return { member: me.member, heads, sessions: [...new Set([...heads.keys(), ...retained])] };
  });
  // Restore only targets selected locally. Directory entries are never authority
  // to send a branch to a machine.
  const deliveryTargets = Effect.gen(function* () {
    const confirmed = yield* ports.readLocal('confirmed');
    if (!confirmed) return;
    const machines: string[] = [];
    const { version } = confirmed;
    const view = yield* (yield* VerifiedLedger).current();
    for (const [id, d] of view.inspectState().devices) {
      if (d.kind === 'machine' && (yield* ports.readLocal('machine:' + version + ':' + id)))
        machines.push(id);
    }
    return { version, machines };
  });
  const ensureInstalled = Effect.fnUntraced(function* (version: string) {
    if (yield* ports.readLocal('installed:' + version)) return;
    if ((yield* initialize()) !== version) return yield* fail('key-pending');
  });
  return {
    initialize,
    deliver,
    deliveryTargets,
    localRing,
    resume,
    sync,
    describe,
    share,
    directory,
    ensureInstalled,
  };
}
