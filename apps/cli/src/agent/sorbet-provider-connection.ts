import { z } from 'zod';
import {
  SORBET_CUSTOM_PROVIDERS_CREATE_METHOD,
  SORBET_CUSTOM_PROVIDERS_UPDATE_METHOD,
  SORBET_CUSTOM_PROVIDERS_DELETE_METHOD,
  type SorbetCustomProviderUpdateRequest,
  SORBET_CUSTOM_PROVIDERS_VERSION,
} from '@sorbetai/acp/extensions';
import {
  SorbetCustomProviderSchema,
  SorbetProviderAccountSchema,
  type SorbetCustomProviderInput,
  type SorbetProviderAccount,
  type SorbetProviderAccountInput,
} from '@lody/shared/local-machine-rpc';
import { runLocalSorbetProviderOperation } from './acp-runner';
import {
  getHandshakeCapabilitiesMeta,
  withStandaloneNegotiatedConnection,
} from './drivers/negotiate-connection';

const SORBET_PROVIDER_ACCOUNTS_CREATE_METHOD = '_sorbet/providers/accounts/create' as const;
const SORBET_PROVIDER_ACCOUNTS_UPDATE_METHOD = '_sorbet/providers/accounts/update' as const;
const SORBET_PROVIDER_ACCOUNTS_DELETE_METHOD = '_sorbet/providers/accounts/delete' as const;
const SORBET_PROVIDER_ACCOUNTS_VERSION = 1 as const;

const capability = z.object({
  customProviders: z.object({ version: z.literal(SORBET_CUSTOM_PROVIDERS_VERSION) }),
});
const accountCapability = z.object({
  providerAccounts: z.object({ version: z.literal(SORBET_PROVIDER_ACCOUNTS_VERSION) }),
});
// Sorbet may return richer model metadata than the public machine RPC exposes.
const response = z.object({
  provider: SorbetCustomProviderSchema.strip()
    .extend({
      models: z.array(SorbetCustomProviderSchema.shape.models.element.strip()),
    })
    .pipe(SorbetCustomProviderSchema),
});
const accountResponse = z.object({
  account: SorbetProviderAccountSchema.strip().pipe(SorbetProviderAccountSchema),
});

export async function createLocalSorbetProvider(
  provider: SorbetCustomProviderInput,
  signal?: AbortSignal
) {
  return response.parse(
    await mutateProvider(SORBET_CUSTOM_PROVIDERS_CREATE_METHOD, provider, signal)
  ).provider;
}
export async function updateLocalSorbetProvider(
  provider: SorbetCustomProviderUpdateRequest,
  signal?: AbortSignal
) {
  return response.parse(
    await mutateProvider(SORBET_CUSTOM_PROVIDERS_UPDATE_METHOD, provider, signal)
  ).provider;
}
export async function deleteLocalSorbetProvider(providerId: string, signal?: AbortSignal) {
  await mutateProvider(SORBET_CUSTOM_PROVIDERS_DELETE_METHOD, { providerId }, signal);
}

export async function createLocalSorbetProviderAccount(
  account: SorbetProviderAccountInput,
  signal?: AbortSignal
): Promise<SorbetProviderAccount> {
  return accountResponse.parse(
    await mutateProviderAccount(SORBET_PROVIDER_ACCOUNTS_CREATE_METHOD, account, signal)
  ).account;
}

export async function updateLocalSorbetProviderAccount(
  input: { providerId: string; name: string },
  signal?: AbortSignal
): Promise<SorbetProviderAccount> {
  return accountResponse.parse(
    await mutateProviderAccount(SORBET_PROVIDER_ACCOUNTS_UPDATE_METHOD, input, signal)
  ).account;
}

export async function deleteLocalSorbetProviderAccount(
  providerId: string,
  signal?: AbortSignal
): Promise<void> {
  await mutateProviderAccount(SORBET_PROVIDER_ACCOUNTS_DELETE_METHOD, { providerId }, signal);
}
/** A separate Control process cannot update the shared service's live registry. */
async function mutateProvider(
  method: string,
  params: SorbetCustomProviderInput | SorbetCustomProviderUpdateRequest | { providerId: string },
  requestSignal?: AbortSignal
) {
  const timeout = AbortSignal.timeout(30_000);
  const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout;
  signal.throwIfAborted();
  return runLocalSorbetProviderOperation(signal, (stream) =>
    withStandaloneNegotiatedConnection(
      stream,
      'lody-sorbet-provider',
      async (handshake) => {
        if (!capability.safeParse(getHandshakeCapabilitiesMeta(handshake)?.['sorbet.dev']).success)
          throw new Error('Sorbet custom provider management unavailable');
        signal.throwIfAborted();
        return handshake.connection.rawRequest(method, params, { signal });
      },
      { signal }
    )
  );
}

async function mutateProviderAccount(
  method: string,
  params:
    | SorbetProviderAccountInput
    | { providerId: string; name: string }
    | { providerId: string },
  requestSignal?: AbortSignal
) {
  const timeout = AbortSignal.timeout(30_000);
  const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout;
  signal.throwIfAborted();
  return runLocalSorbetProviderOperation(signal, (stream) =>
    withStandaloneNegotiatedConnection(
      stream,
      'lody-sorbet-provider-account',
      async (handshake) => {
        if (
          !accountCapability.safeParse(getHandshakeCapabilitiesMeta(handshake)?.['sorbet.dev'])
            .success
        ) {
          throw new Error('Sorbet provider account management unavailable');
        }
        signal.throwIfAborted();
        return handshake.connection.rawRequest(method, params, { signal });
      },
      { signal }
    )
  );
}
