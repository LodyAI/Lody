import { Effect } from 'effect';
import { DeviceIdentity } from '../../services/workspace';
import { VerifiedLedger } from '../ledger/verified-ledger';
import { historicalDeviceIdentity, historicalDeviceSigningKey } from '../ledger/replay-view';
import { captureDeviceKeySigner } from '../crypto/device-signer';
import { verifyDeviceSignatureEffect } from '../crypto/p384';
import { ContentError } from '../foundation/errors';
import { deviceIdHex } from '../ledger/policy';
import { deviceId } from '../foundation/bytes';
import { keyId } from '../foundation/identifiers';
import { bytes, canonicalId, domain, INITIAL_CUT, random } from './keys';
import { parseSessionId } from './route';

/** One signed snapshot per session with explicit sharing. The initial private
 * state needs no network record. Audience entries are membership instances. */
export type Policy = {
  revision: number;
  previous: string;
  request: string;
  audience: string[];
  cuts: string[];
  sender: string;
  signature: string;
};
/** One authenticated packet per reading cut for this recipient or the workspace. */
export type Grant = { sender: string; frames: string[] };
const tag = domain('policy');
const invalid = () => new ContentError({ code: 'invalid-private-policy' });
const payload = (genesis: string, session: string, p: Omit<Policy, 'signature'>) =>
  new TextEncoder().encode(
    JSON.stringify([
      genesis,
      session,
      p.revision,
      p.previous,
      p.request,
      p.audience,
      p.cuts,
      p.sender,
    ])
  );
const validAudience = (member: string, a: string[]) =>
  a.length <= 128 &&
  a.every((id, i) =>
    id === 'workspace'
      ? a.length === 1
      : canonicalId(id, 16) && member !== id && (i === 0 || a[i - 1]! < id)
  );

/** Validate the whole snapshot before installation, including any pinned local prefix. */
export const verifyPolicy = Effect.fnUntraced(function* (
  session: string,
  input: Policy,
  previous?: Policy
) {
  const p = { ...input, cuts: [...input.cuts], audience: [...input.audience] };
  const route = yield* Effect.fromResult(parseSessionId(session));
  if (
    !Number.isSafeInteger(p.revision) ||
    p.revision < 1 ||
    !canonicalId(p.previous, 16) ||
    !canonicalId(p.request, 16) ||
    p.request === INITIAL_CUT ||
    !canonicalId(p.sender, 32) ||
    !canonicalId(p.signature, 96) ||
    !validAudience(route.member, p.audience) ||
    p.cuts[0] !== INITIAL_CUT ||
    p.cuts.length > Math.min(128, p.revision + 1) ||
    new Set(p.cuts).size !== p.cuts.length ||
    p.cuts.some((c) => !canonicalId(c, 16)) ||
    (previous &&
      (previous.revision > p.revision ||
        (previous.revision === p.revision && previous.signature !== p.signature) ||
        (previous.revision + 1 === p.revision && previous.request !== p.previous) ||
        previous.cuts.some((c, i) => c !== p.cuts[i])))
  )
    return yield* invalid();
  const view = yield* (yield* VerifiedLedger).current();
  const sender = yield* Effect.fromResult(deviceId(bytes(p.sender)));
  const author = yield* Effect.fromResult(historicalDeviceIdentity(view, sender));
  if (author.kind !== 'personal' || keyId(author.memberInstance.toBytes()) !== route.member)
    return yield* invalid();
  const pk = yield* Effect.fromResult(historicalDeviceSigningKey(view, sender));
  yield* verifyDeviceSignatureEffect(
    pk,
    tag,
    payload(keyId(view.genesis.toBytes()), session, p),
    bytes(p.signature)
  );
  return p;
});
/** Removing any reader requires a unique new cut. Broadening to the whole
 * workspace keeps the same cut, even after many workspace rotations. */
export const preparePolicy = Effect.fnUntraced(function* (
  session: string,
  members: readonly string[],
  current?: Policy
) {
  const audience = [...members].sort();
  const old = current ? yield* verifyPolicy(session, current) : undefined;
  const route = yield* Effect.fromResult(parseSessionId(session));
  const view = yield* (yield* VerifiedLedger).current();
  const signer = captureDeviceKeySigner((yield* DeviceIdentity).ledgerSigner);
  const sender = keyId(signer.deviceId);
  const state = view.inspectState();
  const self = state.devices.get(deviceIdHex(yield* Effect.fromResult(deviceId(signer.deviceId))));
  if (
    !self ||
    self.kind !== 'personal' ||
    keyId(self.membershipId.toBytes()) !== route.member ||
    !validAudience(route.member, audience) ||
    audience.some((id) => id !== 'workspace' && !state.members.has(id))
  )
    return yield* invalid();
  const request = keyId(yield* Effect.fromResult(random(16)));
  const cuts = [...(old?.cuts ?? [INITIAL_CUT])];
  if (!audience.includes('workspace') && old?.audience.some((id) => !audience.includes(id)))
    cuts.push(request);
  const next = {
    revision: (old?.revision ?? 0) + 1,
    previous: old?.request ?? INITIAL_CUT,
    request,
    audience,
    cuts,
    sender,
  };
  const signature = keyId(
    yield* signer.signDevice(tag, payload(keyId(view.genesis.toBytes()), session, next))
  );
  return yield* verifyPolicy(session, { ...next, signature }, old);
});
