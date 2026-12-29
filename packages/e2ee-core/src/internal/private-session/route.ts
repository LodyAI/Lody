import { Result } from 'effect';
import { keyId } from '../foundation/identifiers';
import { concat } from '../foundation/concat';
import { bytes, canonicalId, validOwner, random, failure, type Pair } from './keys';

const encode = (data: Uint8Array) =>
  btoa(String.fromCharCode(...data))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
/** Immutable routing hints only. The ledger and authenticated content establish authority. */
export function newSessionId(pair: Pair) {
  if (!validOwner(pair) || !canonicalId(pair.machine, 32)) return failure('invalid-private-route');
  return Result.map(
    random(16),
    (salt) =>
      'ps1_' + pair.member + encode(concat([bytes(pair.version), bytes(pair.machine), salt]))
  );
}
/** Decode only canonical private ids. A malformed reserved id is never a workspace room. */
export function parseSessionId(session: string) {
  if (!/^ps1_[0-9a-f]{32}[A-Za-z0-9_-]{86}$/.test(session)) return failure('invalid-private-route');
  const rest = session.slice(36);
  const raw = Uint8Array.from(atob(rest.replaceAll('-', '+').replaceAll('_', '/') + '=='), (c) =>
    c.charCodeAt(0)
  );
  if (encode(raw) !== rest) return failure('invalid-private-route');
  return Result.succeed({
    session,
    member: session.slice(4, 36),
    version: keyId(raw.subarray(0, 16)),
    machine: keyId(raw.subarray(16, 48)),
  });
}
/** Both the queue/control document and Roost history are private for this route. */
export function privateRoom(resource: string): string | undefined {
  return /^(?:doc:session-|roost:[^:]+:sh:)(ps1_[\s\S]*)$/.exec(resource)?.[1];
}
