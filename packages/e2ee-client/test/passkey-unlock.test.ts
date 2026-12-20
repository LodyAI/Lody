import { createHmac } from 'node:crypto';
import { Effect, Result } from 'effect';
import { describe, expect, it } from 'vitest';
import { vaultIdFromPasskeyUserHandle } from '@lody/e2ee-core/protocol';
import { E2eePasskeyCancelled } from '@lody/platform/e2ee-passkey';
import { browserPasskeyPort } from '../src/passkey-browser';
import {
  createVaultWithPasskey,
  enrollVaultPasskey,
  unlockVaultWithPasskey,
  type E2eePasskeyPort,
} from '../src/passkey-unlock';
import type { RecoveryVault } from '@lody/e2ee-core';

const fakePasskeyPort = (options?: {
  readonly prfEnabled?: boolean;
  readonly onRegister?: (userName: string) => void;
  readonly onSignalUnknown?: (request: { rpId: string; credentialId: string }) => Promise<void>;
}): E2eePasskeyPort => {
  let savedHandle: Uint8Array | null = null;
  let savedCredentialId = 'AQIDBAUGBwgJCgsMDQ4PEA';
  const prfEnabled = options?.prfEnabled ?? true;
  return {
    available: async () => true,
    register: async (request) => {
      options?.onRegister?.(request.userName);
      savedHandle = new Uint8Array(request.userHandle);
      return {
        credentialId: savedCredentialId,
        prfEnabled,
      };
    },
    authenticate: async (request) => {
      const prfFirst = prfEnabled
        ? new Uint8Array(
            createHmac('sha256', Buffer.alloc(32, 9)).update(request.prfInput).digest()
          )
        : null;
      return {
        credentialId: savedCredentialId,
        userHandle: savedHandle ? new Uint8Array(savedHandle) : null,
        userVerified: true,
        prfFirst,
      };
    },
    ...(options?.onSignalUnknown ? { signalUnknown: options.onSignalUnknown } : {}),
  };
};

describe('createVaultWithPasskey', () => {
  it('registers with a fresh vault userHandle, verifies PRF, invokes create, and unlocks the same vaultId', async () => {
    const port = fakePasskeyPort({ prfEnabled: true });
    let createdVaultId = '';
    const result = await Effect.runPromise(
      createVaultWithPasskey({
        port,
        label: 'MacBook Touch ID',
        create: ({ vaultId, registration, assertion, label }) =>
          Effect.sync(() => {
            createdVaultId = vaultId;
            expect(registration.credentialId).toBe(assertion.credentialId);
            expect(label).toBe('MacBook Touch ID');
            return { vaultId };
          }),
      })
    );
    expect(result.vaultId).toMatch(/^[0-9a-f]{64}$/);
    expect(result.vaultId).toBe(createdVaultId);

    const unlockedVaultId = await Effect.runPromise(
      unlockVaultWithPasskey({
        port,
        open: ({ vaultId }) => Effect.succeed(vaultId),
      })
    );
    expect(unlockedVaultId).toBe(createdVaultId);
    const decodedHandle = await Effect.runPromise(
      vaultIdFromPasskeyUserHandle(Buffer.from(createdVaultId, 'hex'))
    );
    expect(decodedHandle).toBe(createdVaultId);
  });

  it('aborts with prf-unavailable before calling create when the authenticator lacks PRF', async () => {
    const signaled: Array<{ rpId: string; credentialId: string }> = [];
    const userNames: string[] = [];
    const port = fakePasskeyPort({
      prfEnabled: false,
      onRegister: (name) => userNames.push(name),
      onSignalUnknown: async (req) => {
        signaled.push(req);
      },
    });
    let createCalled = false;
    const outcome = await Effect.runPromise(
      Effect.result(
        createVaultWithPasskey({
          port,
          label: 'Legacy Key',
          create: () =>
            Effect.sync(() => {
              createCalled = true;
              return null;
            }),
        })
      )
    );
    expect(createCalled).toBe(false);
    expect(userNames[0]).toMatch(/^Lody recovery vault · \d{4}-\d{2}-\d{2}$/);
    expect(signaled).toEqual([{ rpId: 'lody.ai', credentialId: 'AQIDBAUGBwgJCgsMDQ4PEA' }]);
    expect(Result.isFailure(outcome) ? outcome.failure : null).toMatchObject({
      code: 'prf-unavailable',
    });
  });

  it('signals unknown credential on enroll failure and missing discoverable unlock, ignoring signal errors', async () => {
    const signaled: Array<{ rpId: string; credentialId: string }> = [];
    const port = fakePasskeyPort({
      prfEnabled: true,
      onSignalUnknown: async (req) => {
        signaled.push(req);
        throw new Error('signal unsupported');
      },
    });
    const vault = {
      vaultId: 'ab'.repeat(32),
      listPasskeys: () => Effect.succeed([]),
      addPasskey: () => Effect.fail({ code: 'invalid-input' }),
    } as unknown as RecoveryVault;

    const enrollOutcome = await Effect.runPromise(
      Effect.result(enrollVaultPasskey({ port, vault, label: 'Phone' }))
    );
    expect(Result.isFailure(enrollOutcome) ? enrollOutcome.failure : null).toEqual({
      code: 'invalid-input',
    });
    expect(signaled).toEqual([{ rpId: 'lody.ai', credentialId: 'AQIDBAUGBwgJCgsMDQ4PEA' }]);

    await Effect.runPromise(
      createVaultWithPasskey({
        port,
        label: 'Mac',
        create: ({ vaultId }) => Effect.succeed(vaultId),
      })
    );
    const unlockOutcome = await Effect.runPromise(
      Effect.result(
        unlockVaultWithPasskey({
          port,
          open: () => Effect.fail({ code: 'missing' }),
        })
      )
    );
    expect(Result.isFailure(unlockOutcome) ? unlockOutcome.failure : null).toEqual({
      code: 'missing',
    });
    expect(signaled).toHaveLength(2);
    expect(signaled[1]).toEqual({ rpId: 'lody.ai', credentialId: 'AQIDBAUGBwgJCgsMDQ4PEA' });

    const authOutcome = await Effect.runPromise(
      Effect.result(
        unlockVaultWithPasskey({
          port,
          open: () => Effect.fail({ code: 'authentication' }),
        })
      )
    );
    expect(Result.isFailure(authOutcome) ? authOutcome.failure : null).toEqual({
      code: 'authentication',
    });
    expect(signaled).toHaveLength(2);
  });

  it('does not signal unknown credential on uncertain/network/storage remote commit failures', async () => {
    const signaled: Array<{ rpId: string; credentialId: string }> = [];
    const port = fakePasskeyPort({
      prfEnabled: true,
      onSignalUnknown: async (req) => {
        signaled.push(req);
      },
    });

    const uncertainErrors: unknown[] = [
      new Error('Failed to fetch'),
      new Error('HTTP 503 Service Unavailable'),
      new Error('e2ee_recovery_unavailable'),
      new Error('e2ee_recovery_storage'),
      new Error('e2ee_recovery_conflict'),
      { code: 'conflict' },
      { code: 'storage' },
      { _tag: 'BackendError', message: 'timeout' },
      { _tag: 'LocalStoreError', message: 'disk busy' },
    ];

    for (const err of uncertainErrors) {
      const createOutcome = await Effect.runPromise(
        Effect.result(
          createVaultWithPasskey({
            port,
            label: 'MacBook',
            create: () => Effect.fail(err),
          })
        )
      );
      expect(Result.isFailure(createOutcome)).toBe(true);

      const vault = {
        vaultId: 'ab'.repeat(32),
        listPasskeys: () => Effect.succeed([]),
        addPasskey: () => Effect.fail(err),
      } as unknown as RecoveryVault;
      const enrollOutcome = await Effect.runPromise(
        Effect.result(enrollVaultPasskey({ port, vault, label: 'Phone' }))
      );
      expect(Result.isFailure(enrollOutcome)).toBe(true);
    }

    expect(signaled).toEqual([]);
  });

  it('signals unknown credential on pre-write authenticate failure and definitive create rejection', async () => {
    const signaled: Array<{ rpId: string; credentialId: string }> = [];
    const cancellingPort: E2eePasskeyPort = {
      ...fakePasskeyPort({
        prfEnabled: true,
        onSignalUnknown: async (req) => {
          signaled.push(req);
        },
      }),
      authenticate: async () => {
        throw new E2eePasskeyCancelled();
      },
    };
    const cancelledOutcome = await Effect.runPromise(
      Effect.result(
        createVaultWithPasskey({
          port: cancellingPort,
          label: 'MacBook',
          create: () => Effect.succeed('never-called'),
        })
      )
    );
    expect(Result.isFailure(cancelledOutcome) ? cancelledOutcome.failure : null).toBeInstanceOf(
      E2eePasskeyCancelled
    );
    expect(signaled).toEqual([{ rpId: 'lody.ai', credentialId: 'AQIDBAUGBwgJCgsMDQ4PEA' }]);

    const port = fakePasskeyPort({
      prfEnabled: true,
      onSignalUnknown: async (req) => {
        signaled.push(req);
      },
    });
    const existsOutcome = await Effect.runPromise(
      Effect.result(
        createVaultWithPasskey({
          port,
          label: 'MacBook',
          create: () => Effect.fail({ code: 'exists' }),
        })
      )
    );
    expect(Result.isFailure(existsOutcome) ? existsOutcome.failure : null).toEqual({
      code: 'exists',
    });
    expect(signaled).toHaveLength(2);
    expect(signaled[1]).toEqual({ rpId: 'lody.ai', credentialId: 'AQIDBAUGBwgJCgsMDQ4PEA' });
  });
});

describe('browserPasskeyPort cancellation handling', () => {
  it.each(['NotAllowedError', 'AbortError'] as const)(
    'maps %s from navigator.credentials to E2eePasskeyCancelled',
    async (errorName) => {
      const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          credentials: {
            get: async () => {
              throw new DOMException('cancelled', errorName);
            },
            create: async () => {
              throw new DOMException('cancelled', errorName);
            },
          },
        },
      });
      try {
        const port = browserPasskeyPort();
        await expect(
          port.authenticate({
            rpId: 'lody.ai',
            allowCredentialIds: [],
            prfInput: new Uint8Array([1, 2, 3]),
          })
        ).rejects.toBeInstanceOf(E2eePasskeyCancelled);
      } finally {
        if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
      }
    }
  );

  it.each([
    ['InvalidStateError', 'e2ee_recovery_exists'],
    ['SecurityError', 'e2ee_recovery_prf-unavailable'],
    ['NotSupportedError', 'e2ee_recovery_prf-unavailable'],
  ] as const)('maps %s from navigator.credentials to %s', async (errorName, expected) => {
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        credentials: {
          get: async () => {
            throw new DOMException('ceremony error', errorName);
          },
          create: async () => {
            throw new DOMException('ceremony error', errorName);
          },
        },
      },
    });
    try {
      const port = browserPasskeyPort();
      await expect(
        port.register({
          rpId: 'lody.ai',
          userHandle: new Uint8Array(32),
          userName: 'test',
          prfInput: new Uint8Array([1, 2, 3]),
          excludeCredentialIds: [],
        })
      ).rejects.toThrow(expected);
      await expect(
        port.authenticate({
          rpId: 'lody.ai',
          allowCredentialIds: [],
          prfInput: new Uint8Array([1, 2, 3]),
        })
      ).rejects.toThrow(expected);
    } finally {
      if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
  });

  it('forwards signalUnknown to PublicKeyCredential.signalUnknownCredential and swallows errors', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'PublicKeyCredential');
    const calls: unknown[] = [];
    Object.defineProperty(globalThis, 'PublicKeyCredential', {
      configurable: true,
      value: {
        signalUnknownCredential: async (opts: unknown) => {
          calls.push(opts);
          throw new Error('ignored');
        },
      },
    });
    try {
      const port = browserPasskeyPort();
      await port.signalUnknown?.({ rpId: 'lody.ai', credentialId: 'cred-1' });
      expect(calls).toEqual([{ rpId: 'lody.ai', credentialId: 'cred-1' }]);
    } finally {
      if (original) Object.defineProperty(globalThis, 'PublicKeyCredential', original);
      else Reflect.deleteProperty(globalThis, 'PublicKeyCredential');
    }
  });
});
