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
  type SorbetCustomProviderInput,
} from '@lody/shared/local-machine-rpc';
import { runLocalSorbetProviderOperation } from './acp-runner';
import {
  getHandshakeCapabilitiesMeta,
  withStandaloneNegotiatedConnection,
} from './drivers/negotiate-connection';

const capability = z.object({
  customProviders: z.object({ version: z.literal(SORBET_CUSTOM_PROVIDERS_VERSION) }),
});
// Sorbet may return richer model metadata than the public machine RPC exposes.
const response = z.object({
  provider: SorbetCustomProviderSchema.strip()
    .extend({
      models: z.array(SorbetCustomProviderSchema.shape.models.element.strip()),
    })
    .pipe(SorbetCustomProviderSchema),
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
  provider: SorbetCustomProviderUpdateRequest & {
    authMode?: SorbetCustomProviderInput['authMode'];
    kind?: SorbetCustomProviderInput['kind'];
    presetId?: string;
  },
  signal?: AbortSignal
) {
  return response.parse(
    await mutateProvider(SORBET_CUSTOM_PROVIDERS_UPDATE_METHOD, provider, signal)
  ).provider;
}
export async function deleteLocalSorbetProvider(providerId: string, signal?: AbortSignal) {
  await mutateProvider(SORBET_CUSTOM_PROVIDERS_DELETE_METHOD, { providerId }, signal);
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
