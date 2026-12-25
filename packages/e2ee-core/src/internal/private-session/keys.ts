import { Result } from 'effect';
import { expand, extract } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ContentError } from '../foundation/errors';
import { concat } from '../foundation/concat';
import { keyId } from '../foundation/identifiers';

const encoder = new TextEncoder();
export const domain = (name: string) => encoder.encode('lody-private-session/' + name + '/v1\0');
const salt = domain('hkdf');
export const failure = (code: string) => Result.fail(new ContentError({ code }));
export const canonicalId = (value: string, size: number) =>
  typeof value === 'string' && value.length === size * 2 && /^[0-9a-f]+$/.test(value);
export const bytes = (hex: string) =>
  Uint8Array.from(hex.match(/../g)!, (pair) => Number.parseInt(pair, 16));
export const random = (size: number) =>
  Result.try({
    try: () => globalThis.crypto.getRandomValues(new Uint8Array(size)),
    catch: () => new ContentError({ code: 'content-random-unavailable' }),
  });

/** A membership instance, never an account id. IDs are canonical lowercase hex. */
export interface Owner {
  readonly genesis: string;
  readonly member: string;
  readonly version: string;
}
/** The target is the complete machine device fingerprint, independent of who owns it. */
export interface Pair extends Owner {
  readonly machine: string;
}
/** The application supplies the verified, immutable session identity and accepted cut. */
export interface Scope extends Pair {
  readonly session: string;
  readonly cut: string;
}
/** First cut requires no control-plane transaction. Later cuts use fresh 128-bit IDs. */
export const INITIAL_CUT = '0'.repeat(32);

export function validOwner(s: Owner) {
  return canonicalId(s.genesis, 32) && canonicalId(s.member, 16) && canonicalId(s.version, 16);
}
export function validScope(s: Scope) {
  return (
    validOwner(s) &&
    canonicalId(s.machine, 32) &&
    canonicalId(s.cut, 16) &&
    typeof s.session === 'string' &&
    /^[\x21-\x7e]{1,128}$/.test(s.session)
  );
}
export const ownerContext = (s: Owner) =>
  concat([bytes(s.genesis), bytes(s.member), bytes(s.version)]);
export const pairContext = (s: Pair) => concat([ownerContext(s), bytes(s.machine)]);
export const readContext = (s: Scope) =>
  concat([
    pairContext(s),
    Uint8Array.of(s.session.length),
    encoder.encode(s.session),
    bytes(s.cut),
  ]);

export function derive(secret: Uint8Array, label: string, context: Uint8Array) {
  const prk = extract(sha256, secret, salt);
  try {
    return expand(sha256, prk, concat([domain(label), context]), 32);
  } finally {
    prk.fill(0);
  }
}

declare const brand: unique symbol;
type Secret<K extends string, T> = Readonly<{
  readonly [brand]: K;
  readonly kind: K;
  readonly scope: Readonly<T>;
}>;
/** Opaque, owned per-membership secret. Dispose it when the host closes. */
export type UserSecret = Secret<'user', Owner>;
/** Opaque machine branch. Cannot be used to derive sibling machine branches. */
export type PairSecret = Secret<'pair', Pair>;
/** Opaque access to exactly one conversation cut. Does not confer authorship. */
export type ReadingSecret = Secret<'read', Scope>;

type Handle = UserSecret | PairSecret | ReadingSecret;
const secrets = new WeakMap<Handle, { kind: 'user' | 'pair' | 'read'; material: Uint8Array }>();

// Only authenticated receive and derivation paths create handles. Never export these
// helpers through the package entries or expose a generic key-to-bytes capability.
export function retain<K extends Handle>(
  kind: K[typeof brand],
  scope: K['scope'],
  material: Uint8Array
): K {
  const key = Object.freeze({ kind, scope: Object.freeze({ ...scope }) }) as unknown as K;
  secrets.set(key, { kind, material });
  return key;
}
export function borrow<K extends Handle>(kind: K[typeof brand], key: K) {
  const state = secrets.get(key);
  return state?.kind === kind ? state.material : undefined;
}
/** Wipe this handle only. Independent derived handles have their own lifetime. */
export function dispose(key: Handle): void {
  secrets.get(key)?.material.fill(0);
  secrets.delete(key);
}

/** Create an independent secret for one approved membership. Protect it before use. */
export function createUserSecret(
  genesis: string,
  member: string
): Result.Result<UserSecret, ContentError> {
  if (!canonicalId(genesis, 32) || !canonicalId(member, 16))
    return failure('invalid-private-owner');
  return Result.map(random(48), (raw) => {
    try {
      return retain<UserSecret>(
        'user',
        { genesis, member, version: keyId(raw.subarray(0, 16)) },
        raw.slice(16)
      );
    } finally {
      raw.fill(0);
    }
  });
}
/** Derive the same machine branch offline across all approved devices holding this user version. */
export function forMachine(
  user: UserSecret,
  machine: string
): Result.Result<PairSecret, ContentError> {
  const raw = borrow('user', user);
  if (!raw || !canonicalId(machine, 32)) return failure('invalid-private-pair');
  const scope = { ...user.scope, machine };
  return Result.succeed(retain<PairSecret>('pair', scope, derive(raw, 'pair', pairContext(scope))));
}
const controls = new WeakSet<ReadingSecret>();
export const isControl = (key: ReadingSecret) => controls.has(key);
/** The queue and runtime state never use a grantable reading secret. */
export function forControl(pair: PairSecret, session: string) {
  const raw = borrow('pair', pair);
  const scope = { ...pair.scope, session, cut: INITIAL_CUT };
  if (!raw || !validScope(scope)) return failure('invalid-private-scope');
  const key = retain<ReadingSecret>('read', scope, derive(raw, 'control', readContext(scope)));
  controls.add(key);
  return Result.succeed(key);
}
/** Derive one reading secret. Only pass a verified session identity and accepted cut. */
export function forSession(
  pair: PairSecret,
  session: string,
  cut = INITIAL_CUT
): Result.Result<ReadingSecret, ContentError> {
  const raw = borrow('pair', pair);
  if (!raw) return failure('invalid-private-pair');
  const scope = { ...pair.scope, session, cut };
  if (!validScope(scope)) return failure('invalid-private-scope');
  return Result.succeed(
    retain<ReadingSecret>('read', scope, derive(raw, 'read', readContext(scope)))
  );
}
