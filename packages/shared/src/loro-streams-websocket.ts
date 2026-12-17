/** Connection auth context from the loro-ds-v1 multiplexer (`connect`) and Repo shim (`initial`). */
export type LoroStreamsWebSocketAuthContext = {
  readonly reason: 'connect' | 'initial' | 'reauth' | 'renew';
  readonly previousToken?: string;
};

/** Only an explicit true/1 enables WS. Explicit false overrides the environment. */
export const isLoroStreamsWebSocketEnabled = (explicit?: boolean, environment?: unknown): boolean =>
  explicit ?? (environment === '1' || environment === 'true');

export const loroStreamsWebSocketAuthPoolKey = (
  workspaceId: string,
  accountId?: string | null
): string => (accountId ? `${workspaceId}:${accountId}` : workspaceId);

/**
 * The native engine's live transport under the same switch: an explicitly disabled
 * value selects SSE, while an unset switch keeps the engine's WebSocket default.
 */
export const isNativeLoroStreamsWebSocketEnabled = (environment?: unknown): boolean =>
  environment === undefined ||
  environment === '' ||
  isLoroStreamsWebSocketEnabled(undefined, environment);

/** WebSocket transport options shared across @loro-dev/streams-crdt and loro-repo. */
export type LoroStreamsWebSocketOptions = {
  readonly enabled: true;
  readonly url: string;
  readonly authPoolKey: string;
  readonly auth?: (context: LoroStreamsWebSocketAuthContext) => string | Promise<string>;
};

export type LoroStreamsWebSocketTokenSource = (context: {
  readonly reason: 'request' | 'unauthorized';
  readonly previousToken?: string;
}) => string | undefined | Promise<string | undefined>;

export const createLoroStreamsWebSocketAuth = (
  source: LoroStreamsWebSocketTokenSource,
  emptyTokenErrorMessage = 'loro_streams_websocket_token_unavailable'
): NonNullable<LoroStreamsWebSocketOptions['auth']> => {
  let lastToken: string | undefined;
  return async ({ reason, previousToken }) => {
    const priorToken = previousToken ?? lastToken;
    const resolveToken = async (
      mappedReason: 'request' | 'unauthorized',
      rejectedToken?: string
    ): Promise<string> => {
      const token = await source({
        reason: mappedReason,
        ...(rejectedToken === undefined ? {} : { previousToken: rejectedToken }),
      });
      if (!token?.trim()) throw new Error(emptyTokenErrorMessage);
      return token;
    };

    if (reason === 'reauth') {
      const token = await resolveToken('unauthorized', priorToken);
      lastToken = token;
      return token;
    }

    let token = await resolveToken('request', previousToken);
    if (reason === 'renew' && priorToken !== undefined && token === priorToken) {
      token = await resolveToken('unauthorized', priorToken);
    }
    lastToken = token;
    return token;
  };
};

/** Keep the key absent for legacy SDKs and HTTP-only callers unless opted in. */
export const loroStreamsWebSocketOptions = (
  enabled: boolean,
  url: string,
  authPoolKey: string,
  auth?: LoroStreamsWebSocketOptions['auth']
): { webSocket?: LoroStreamsWebSocketOptions } =>
  enabled ? { webSocket: { enabled: true, url, authPoolKey, ...(auth ? { auth } : {}) } } : {};
