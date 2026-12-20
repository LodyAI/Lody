/** Enroll and use a recovery-vault passkey through the platform port. This holds the
 * Spec's ceremony contract, so every platform judges a result the same way. */
import { Effect } from 'effect';
import { E2EE_PASSKEY_RP_ID, type E2eePasskeyPort } from '@lody/platform/e2ee-passkey';
import type { RecoveryVault } from '@lody/e2ee-core';
import {
  disposePrf,
  generateRecoveryVaultId,
  passkeyUserHandle,
  vaultIdFromPasskeyUserHandle,
  vaultPrfInput,
  verifiedPasskeyPrf,
  verifiedPasskeyRegistration,
  type VerifiedPasskeyPrf,
  type VerifiedPasskeyRegistration,
} from '@lody/e2ee-core/protocol';

export { E2eePasskeyCancelled, type E2eePasskeyPort } from '@lody/platform/e2ee-passkey';

const PASSKEY_USER_NAME = 'Lody recovery vault';
const passkeyUserName = (now: Date = new Date()) =>
  `${PASSKEY_USER_NAME} · ${now.toISOString().slice(0, 10)}`;

const ceremony = <A>(work: () => Promise<A>) => Effect.tryPromise({ try: work, catch: (e) => e });

const signalUnknownCredential = (port: E2eePasskeyPort, credentialId: string) =>
  port.signalUnknown
    ? Effect.ignore(
        Effect.tryPromise({
          try: () => port.signalUnknown!({ rpId: E2EE_PASSKEY_RP_ID, credentialId }),
          catch: () => undefined,
        })
      )
    : Effect.void;

const isMissingVaultError = (error: unknown): boolean => {
  if (typeof error === 'object' && error !== null && 'code' in error)
    return (error as { code?: unknown }).code === 'missing';
  return error instanceof Error && error.message.includes('e2ee_recovery_missing');
};

/**
 * Only signal unknown credential after a remote write attempt when we know the server
 * definitively did NOT commit the passkey. Never signal on network, timeout, storage,
 * backend, 5xx, interrupt, or unknown failures where the vault/passkey may have committed.
 */
const DEFINITIVE_WRITE_REJECTION_CODES = new Set([
  'invalid-input',
  'prf-unavailable',
  'exists',
  'replacing',
  'conflict',
  'authentication',
  'rollback',
  'disabled',
  'closed',
  'unauthorized',
  'random-unavailable',
]);

const isDefinitiveWriteRejection = (error: unknown): boolean => {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' && DEFINITIVE_WRITE_REJECTION_CODES.has(code);
  }
  if (error instanceof Error) {
    const match = /^e2ee_recovery_([a-z-]+)$/.exec(error.message);
    return match !== null && DEFINITIVE_WRITE_REJECTION_CODES.has(match[1]!);
  }
  return false;
};

/** Copy into a fresh ArrayBuffer for core, and wipe the host's copy either way. */
const verifiedAssertion = (assertion: {
  readonly credentialId: string;
  readonly userVerified: boolean;
  readonly prfFirst: Uint8Array | null;
}) => {
  const first = assertion.prfFirst;
  const copied = first ? first.slice().buffer : new ArrayBuffer(0);
  first?.fill(0);
  return verifiedPasskeyPrf({
    credentialId: assertion.credentialId,
    userVerified: assertion.userVerified,
    extension: { results: { first: copied } },
  }).pipe(Effect.ensuring(Effect.sync(() => new Uint8Array(copied).fill(0))));
};

/**
 * Create a brand new recovery vault wrapped directly by a passkey PRF ceremony.
 * Registration must report PRF and a real assertion of that credential must evaluate PRF
 * before `create` writes anything to the backend.
 */
export const createVaultWithPasskey = Effect.fnUntraced(function* <A, E, R>(input: {
  readonly port: E2eePasskeyPort;
  readonly label: string;
  readonly create: (request: {
    readonly vaultId: string;
    readonly registration: VerifiedPasskeyRegistration;
    readonly assertion: VerifiedPasskeyPrf;
    readonly label: string;
  }) => Effect.Effect<A, E, R>;
}) {
  const vaultId = yield* generateRecoveryVaultId();
  const prfInput = vaultPrfInput();
  const created = yield* ceremony(() =>
    input.port.register({
      rpId: E2EE_PASSKEY_RP_ID,
      userHandle: passkeyUserHandle(vaultId),
      userName: passkeyUserName(),
      prfInput,
      excludeCredentialIds: [],
    })
  );
  const prepared = yield* Effect.gen(function* () {
    const registration = yield* verifiedPasskeyRegistration({
      credentialId: created.credentialId,
      extension: { enabled: created.prfEnabled },
    });
    const assertion = yield* ceremony(() =>
      input.port.authenticate({
        rpId: E2EE_PASSKEY_RP_ID,
        prfInput,
        allowCredentialIds: [created.credentialId],
      })
    );
    return { registration, assertion };
  }).pipe(Effect.onError(() => signalUnknownCredential(input.port, created.credentialId)));

  return yield* Effect.acquireUseRelease(
    verifiedAssertion(prepared.assertion).pipe(
      Effect.onError(() => signalUnknownCredential(input.port, created.credentialId))
    ),
    (prf) =>
      input
        .create({
          vaultId,
          registration: prepared.registration,
          assertion: prf,
          label: input.label,
        })
        .pipe(
          Effect.tapError((error) =>
            isDefinitiveWriteRejection(error)
              ? signalUnknownCredential(input.port, created.credentialId)
              : Effect.void
          )
        ),
    (prf) => Effect.sync(() => disposePrf(prf))
  );
});

/**
 * Enroll a passkey on an open vault. Registration must report PRF, and a real assertion
 * of that same credential must then produce the wrap, proving the path a later unlock
 * uses. A passkey without PRF stops with `prf-unavailable`, and nothing is written.
 */
export const enrollVaultPasskey = Effect.fnUntraced(function* (input: {
  readonly port: E2eePasskeyPort;
  readonly vault: RecoveryVault;
  readonly label: string;
}) {
  const known = yield* input.vault.listPasskeys();
  const prfInput = vaultPrfInput();
  const created = yield* ceremony(() =>
    input.port.register({
      rpId: E2EE_PASSKEY_RP_ID,
      userHandle: passkeyUserHandle(input.vault.vaultId),
      userName: passkeyUserName(),
      prfInput,
      excludeCredentialIds: known.map((row) => row.credentialId),
    })
  );
  const prepared = yield* Effect.gen(function* () {
    const registration = yield* verifiedPasskeyRegistration({
      credentialId: created.credentialId,
      extension: { enabled: created.prfEnabled },
    });
    const assertion = yield* ceremony(() =>
      input.port.authenticate({
        rpId: E2EE_PASSKEY_RP_ID,
        prfInput,
        allowCredentialIds: [created.credentialId],
      })
    );
    return { registration, assertion };
  }).pipe(Effect.onError(() => signalUnknownCredential(input.port, created.credentialId)));

  return yield* Effect.acquireUseRelease(
    verifiedAssertion(prepared.assertion).pipe(
      Effect.onError(() => signalUnknownCredential(input.port, created.credentialId))
    ),
    (prf) =>
      input.vault
        .addPasskey({
          registration: prepared.registration,
          assertion: prf,
          label: input.label,
        })
        .pipe(
          Effect.tapError((error) =>
            isDefinitiveWriteRejection(error)
              ? signalUnknownCredential(input.port, created.credentialId)
              : Effect.void
          )
        ),
    (prf) => Effect.sync(() => disposePrf(prf))
  );
});

/**
 * Run a discoverable ceremony and open the vault it names. The user handle is only a
 * hint: `open` must decrypt, which is what proves the vault.
 */
export const unlockVaultWithPasskey = Effect.fnUntraced(function* <A, E, R>(input: {
  readonly port: E2eePasskeyPort;
  readonly open: (request: {
    readonly vaultId: string;
    readonly credential: VerifiedPasskeyPrf;
  }) => Effect.Effect<A, E, R>;
}) {
  const assertion = yield* ceremony(() =>
    input.port.authenticate({
      rpId: E2EE_PASSKEY_RP_ID,
      prfInput: vaultPrfInput(),
      allowCredentialIds: [],
    })
  );
  const vaultId = yield* vaultIdFromPasskeyUserHandle(assertion.userHandle ?? new Uint8Array());
  return yield* Effect.acquireUseRelease(
    verifiedAssertion(assertion),
    (credential) => input.open({ vaultId, credential }),
    (credential) => Effect.sync(() => disposePrf(credential))
  ).pipe(
    Effect.tapError((error) =>
      isMissingVaultError(error)
        ? signalUnknownCredential(input.port, assertion.credentialId)
        : Effect.void
    )
  );
});
