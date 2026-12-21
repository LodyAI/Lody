import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { normalizeCodexEndpoint } from '@lody/shared';
import { Agent, getGlobalDispatcher } from 'undici';
import { isPlainRecord } from '@/agent/drivers/shared/wire-codecs';
import type { Logger } from '@/utils/logger';
import { fetchWithUndiciDispatcher } from '@/utils/undici-fetch-compat';
import codexRuntimeManifestJson from './codex-runtime-manifest.json';

export type CodexCredentialBroker = {
  baseUrl: string;
  capability: string;
  close(): Promise<void>;
};

export const CODEX_MODELS_DISCOVERY_TIMEOUT_MS = 4_000;

const ALLOWED_FORWARDED_REQUEST_HEADERS = [
  'accept',
  'content-encoding',
  'openai-beta',
  'originator',
  'session-id',
  'thread-id',
  'user-agent',
  'x-client-request-id',
  'x-codex-beta-features',
  'x-codex-turn-state',
  'x-codex-window-id',
] as const;

const ALLOWED_FORWARDED_RESPONSE_HEADERS = [
  'x-codex-turn-state',
  'x-request-id',
  'openai-processing-ms',
] as const;

type AllowedForwardedRequestHeader = (typeof ALLOWED_FORWARDED_REQUEST_HEADERS)[number];
type AllowedForwardedResponseHeader = (typeof ALLOWED_FORWARDED_RESPONSE_HEADERS)[number];

// Compile-time invariants: credentials, framing, cookies, and redirects must never pass through.
type AssertNever<T extends never> = T;
type _NoForbiddenRequestHeaders = AssertNever<
  Extract<
    AllowedForwardedRequestHeader,
    | 'authorization'
    | 'host'
    | 'cookie'
    | 'content-type'
    | 'content-length'
    | 'transfer-encoding'
    | 'x-api-key'
  >
>;
type _NoForbiddenResponseHeaders = AssertNever<
  Extract<AllowedForwardedResponseHeader, 'set-cookie' | 'location'>
>;

type AllowedBrokerRequest =
  | { readonly method: 'POST'; readonly path: '/responses' | '/responses/compact' }
  | { readonly method: 'GET'; readonly path: '/models' | `/models?client_version=${string}` };

type CodexBrokerErrorCode =
  | 'redirect_not_allowed'
  | 'upstream_rejected'
  | 'upstream_request_failed';

const BROKER_ERROR_MESSAGES: Record<CodexBrokerErrorCode, string> = {
  redirect_not_allowed: 'Codex endpoint redirected the request',
  upstream_rejected: 'Codex endpoint rejected the request',
  upstream_request_failed: 'Codex endpoint request failed',
};

const MODELS_CLIENT_VERSION_QUERY_RE = /^\/models\?client_version=([0-9A-Za-z._-]{1,64})$/;
const CODEX_VERIFY_MAX_BODY_BYTES = 262_144;
const CODEX_VERIFY_MAX_CANDIDATE_MODELS = 4;
const CODEX_VERIFY_FALLBACK_MODELS = ['gpt-5.4'] as const;
const CODEX_NON_RESPONSES_MODEL_RE =
  /^(whisper|tts|dall-e|text-embedding|omni-moderation|babbage|davinci|sora|gpt-image|gpt-audio)|-(embedding|transcribe|tts|realtime|image|audio|moderation)\b/i;
const CODEX_PREFERRED_ENDPOINT_MODEL_RE = /codex|^(openai\/)?gpt-[456]|^(openai\/)?o[1-9]/i;
const CODEX_FAILED_RESPONSE_STATUSES = new Set(['failed', 'cancelled']);

function parseAllowedBrokerRequest(
  method: string | undefined,
  rawUrl: string | undefined
): AllowedBrokerRequest | undefined {
  if (!rawUrl) return undefined;
  if (method === 'POST' && (rawUrl === '/responses' || rawUrl === '/responses/compact')) {
    return { method: 'POST', path: rawUrl };
  }
  if (method === 'GET') {
    if (rawUrl === '/models') return { method: 'GET', path: '/models' };
    if (MODELS_CLIENT_VERSION_QUERY_RE.test(rawUrl)) {
      return { method: 'GET', path: rawUrl as `/models?client_version=${string}` };
    }
  }
  return undefined;
}

function isCodexBrokerErrorCode(value: unknown): value is CodexBrokerErrorCode {
  return typeof value === 'string' && value in BROKER_ERROR_MESSAGES;
}

function sendBrokerError(
  response: ServerResponse,
  status: number,
  code: CodexBrokerErrorCode
): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response
    .writeHead(status, { 'content-type': 'application/json' })
    .end(JSON.stringify({ error: { code, message: BROKER_ERROR_MESSAGES[code] } }));
}

function isRedirectError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth++) {
    if (current instanceof Error) {
      if (/redirect/i.test(current.message)) return true;
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return false;
}

/** The native client's redirect policy must never receive the upstream credential. */
export async function startCodexCredentialBroker(options: {
  baseUrl: string;
  apiKey: string;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}): Promise<CodexCredentialBroker> {
  options.signal?.throwIfAborted();
  const upstream = normalizeCodexEndpoint(options.baseUrl);
  const capability = randomBytes(32).toString('base64url');
  const expected = Buffer.from(`Bearer ${capability}`);
  const controller = new AbortController();
  // Use the active undici dispatcher directly so daemon proxy routing applies without
  // globalThis.fetch's withCliUserAgent rewriting Codex's User-Agent.
  const forward: typeof fetch =
    options.fetch ??
    ((input, init) => fetchWithUndiciDispatcher(input, init, getGlobalDispatcher()));

  const handleRequest = async (request: IncomingMessage, response: ServerResponse) => {
    const supplied = Buffer.from(request.headers.authorization ?? '');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      response.writeHead(401).end();
      return;
    }
    const allowed = parseAllowedBrokerRequest(request.method, request.url);
    if (!allowed) {
      response.writeHead(404).end();
      return;
    }
    const aborted = new AbortController();
    const abort = () => aborted.abort();
    controller.signal.addEventListener('abort', abort, { once: true });
    response.once('close', abort);
    try {
      const headers: Record<string, string> = {
        authorization: `Bearer ${options.apiKey}`,
      };
      if (allowed.method === 'POST') {
        headers['content-type'] = 'application/json';
      }
      for (const name of ALLOWED_FORWARDED_REQUEST_HEADERS) {
        const value = request.headers[name];
        if (typeof value === 'string' && value.length <= 4096) headers[name] = value;
      }
      // No incoming Host, provider-specific auth headers, cookies, or redirect policy is forwarded.
      const result = await forward(`${upstream}${allowed.path}`, {
        method: allowed.method,
        headers,
        body: allowed.method === 'POST' ? request : undefined,
        duplex: 'half',
        redirect: 'error',
        signal: aborted.signal,
      } as RequestInit);
      if (!result.ok) {
        await result.body?.cancel().catch(() => {});
        if (result.status >= 300 && result.status < 400) {
          sendBrokerError(response, 502, 'redirect_not_allowed');
          return;
        }
        sendBrokerError(
          response,
          result.status >= 400 && result.status < 600 ? result.status : 502,
          'upstream_rejected'
        );
        return;
      }
      const responseHeaders: Record<string, string> = {
        'content-type': result.headers.get('content-type') ?? 'application/json',
        'cache-control': 'no-store',
      };
      for (const name of ALLOWED_FORWARDED_RESPONSE_HEADERS) {
        const value = result.headers.get(name);
        if (value && value.length <= 4096) responseHeaders[name] = value;
      }
      response.writeHead(result.status, responseHeaders);
      if (result.body) await pipeline(Readable.fromWeb(result.body as never), response);
      else response.end();
    } catch (error) {
      sendBrokerError(
        response,
        502,
        isRedirectError(error) ? 'redirect_not_allowed' : 'upstream_request_failed'
      );
    } finally {
      controller.signal.removeEventListener('abort', abort);
      response.removeListener('close', abort);
    }
  };

  const server = createServer((request, response) => {
    void handleRequest(request, response).catch(() => response.destroy());
  });
  server.requestTimeout = 120_000;
  server.headersTimeout = 10_000;
  server.maxHeadersCount = 32;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Codex endpoint bridge could not start');
  }
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= new Promise<void>((resolve) => {
      controller.abort();
      server.close(() => resolve());
      server.closeAllConnections();
      options.signal?.removeEventListener('abort', onAbort);
    }));
  const onAbort = () => {
    void close();
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.signal?.aborted) {
    await close();
    options.signal.throwIfAborted();
  }
  return { baseUrl: `http://127.0.0.1:${address.port}`, capability, close };
}

type SseVerificationState =
  | { readonly status: 'pending'; readonly sawCompletedOutput: boolean }
  | { readonly status: 'verified' }
  | { readonly status: 'rejected' };

type VerificationBodyOutcome = 'verified' | 'rejected' | 'invalid-format';

type CodexVerificationFailure =
  | { readonly kind: 'http'; readonly status: number; readonly brokerCode?: CodexBrokerErrorCode }
  | { readonly kind: 'response_failed' };

function normalizeUniqueModels(models: readonly string[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of models) {
    const normalized = raw.replace(/\[[^\]]+\]$/, '').trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    unique.push(normalized);
  }
  return unique;
}

function parseEndpointModelIds(raw: unknown): string[] {
  if (!isPlainRecord(raw)) return [];
  const ids: string[] = [];
  if (Array.isArray(raw.data)) {
    for (const item of raw.data) {
      if (isPlainRecord(item) && typeof item.id === 'string') ids.push(item.id);
    }
  }
  if (Array.isArray(raw.models)) {
    for (const item of raw.models) {
      if (!isPlainRecord(item)) continue;
      const id =
        typeof item.slug === 'string'
          ? item.slug
          : typeof item.id === 'string'
            ? item.id
            : typeof item.model === 'string'
              ? item.model
              : undefined;
      if (id) ids.push(id);
    }
  }
  return normalizeUniqueModels(ids);
}

function selectCodexVerificationModels(
  advertisedModels: readonly string[],
  endpointModels: readonly string[]
): string[] {
  const advertised = normalizeUniqueModels(advertisedModels);
  const endpoint = normalizeUniqueModels(endpointModels);
  if (endpoint.length > 0) {
    const endpointSet = new Set(endpoint);
    const intersection = advertised.filter((model) => endpointSet.has(model));
    const filtered = endpoint.filter((model) => !CODEX_NON_RESPONSES_MODEL_RE.test(model));
    const pool = filtered.length > 0 ? filtered : endpoint;
    const preferred = pool.filter((model) => CODEX_PREFERRED_ENDPOINT_MODEL_RE.test(model));
    const rest = pool.filter((model) => !CODEX_PREFERRED_ENDPOINT_MODEL_RE.test(model));
    return normalizeUniqueModels([...intersection, ...preferred, ...rest, ...advertised]).slice(
      0,
      CODEX_VERIFY_MAX_CANDIDATE_MODELS
    );
  }
  if (advertised.length === 0) return [];
  const candidates: string[] = [advertised[0]!];
  if (advertised.length > 1) candidates.push(advertised[advertised.length - 1]!);
  if (advertised.length > 2) candidates.push(advertised[Math.floor(advertised.length / 2)]!);
  candidates.push(...CODEX_VERIFY_FALLBACK_MODELS);
  return normalizeUniqueModels(candidates).slice(0, CODEX_VERIFY_MAX_CANDIDATE_MODELS);
}

function isFailedRecord(record: Record<string, unknown>): boolean {
  const hasError = record.error !== undefined && record.error !== null;
  const failedStatus =
    typeof record.status === 'string' && CODEX_FAILED_RESPONSE_STATUSES.has(record.status);
  return hasError || failedStatus;
}

function isFailedPayload(record: Record<string, unknown>): boolean {
  if (isFailedRecord(record)) return true;
  return isPlainRecord(record.response) && isFailedRecord(record.response);
}

function isValidResponseObject(value: unknown, requireOutput: boolean): boolean {
  if (!isPlainRecord(value) || isFailedRecord(value)) return false;
  const hasId = typeof value.id === 'string' && value.id.length > 0;
  if (!requireOutput) return value.object === 'response' || hasId;
  const validType = value.object === 'response' || (hasId && typeof value.status === 'string');
  return validType && Array.isArray(value.output);
}

function isCompletedOutputEvent(type: string, record: Record<string, unknown>): boolean {
  if (type === 'response.output_item.done') {
    return isPlainRecord(record.item) && !isFailedRecord(record.item);
  }
  if (type === 'response.output_text.delta') {
    return typeof record.delta === 'string' && record.delta.length > 0;
  }
  if (type === 'response.output_text.done') {
    return typeof record.text === 'string' && record.text.length > 0;
  }
  return type === 'response.content_part.done' && isPlainRecord(record.part);
}

function reduceSseEventBlock(state: SseVerificationState, block: string): SseVerificationState {
  if (state.status !== 'pending') return state;
  let eventName = '';
  const dataLines: string[] = [];
  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue;
    if (rawLine.startsWith('event:')) eventName = rawLine.slice(6).trim();
    else if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).trimStart());
  }
  const data = dataLines.join('\n').trim();
  if (!data || data === '[DONE]') return state;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return state;
  }
  if (!isPlainRecord(parsed)) return state;
  const type = typeof parsed.type === 'string' ? parsed.type : eventName;
  if (type === 'error' || type === 'response.failed' || isFailedPayload(parsed)) {
    return { status: 'rejected' };
  }
  if (isCompletedOutputEvent(type, parsed)) {
    return { status: 'pending', sawCompletedOutput: true };
  }
  if (type === 'response.completed' || type === 'response.incomplete' || type === 'response.done') {
    const payload = isPlainRecord(parsed.response) ? parsed.response : parsed;
    if (
      isValidResponseObject(payload, true) ||
      (state.sawCompletedOutput && isValidResponseObject(payload, false))
    ) {
      return { status: 'verified' };
    }
  }
  return state;
}

function toSseOutcome(state: SseVerificationState): VerificationBodyOutcome {
  return state.status === 'pending' ? 'invalid-format' : state.status;
}

async function readBoundedChunks(
  response: Response,
  maxBytes: number,
  onChunk: (chunk: string) => boolean
): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > maxBytes) throw new Error('Codex verification response is too large');
      if (!onChunk(decoder.decode(part.value, { stream: true }))) return;
    }
    const tail = decoder.decode();
    if (tail) onChunk(tail);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  let text = '';
  await readBoundedChunks(response, maxBytes, (chunk) => {
    text += chunk;
    return true;
  });
  return text;
}

async function validateCodexVerificationResponse(
  response: Response
): Promise<VerificationBodyOutcome> {
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.includes('text/event-stream')) {
    let state: SseVerificationState = { status: 'pending', sawCompletedOutput: false };
    let buffer = '';
    await readBoundedChunks(response, CODEX_VERIFY_MAX_BODY_BYTES, (chunk) => {
      buffer += chunk;
      for (;;) {
        const match = /\r?\n\r?\n/.exec(buffer);
        if (!match) break;
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        state = reduceSseEventBlock(state, block);
        if (state.status !== 'pending') return false;
      }
      return true;
    });
    if (state.status === 'pending' && buffer.trim()) {
      state = reduceSseEventBlock(state, buffer);
    }
    return toSseOutcome(state);
  }

  const text = await readBoundedText(response, CODEX_VERIFY_MAX_BODY_BYTES);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // Some relays stream SSE without setting Content-Type: text/event-stream.
    if (/^data:/m.test(text)) {
      let state: SseVerificationState = { status: 'pending', sawCompletedOutput: false };
      for (const block of text.split(/\r?\n\r?\n/)) {
        if (!block.trim()) continue;
        state = reduceSseEventBlock(state, block);
        if (state.status !== 'pending') break;
      }
      return toSseOutcome(state);
    }
    return 'invalid-format';
  }
  if (isPlainRecord(value) && isFailedPayload(value)) return 'rejected';
  return isValidResponseObject(value, true) ? 'verified' : 'invalid-format';
}

async function readBrokerErrorCode(response: Response): Promise<CodexBrokerErrorCode | undefined> {
  try {
    const parsed = JSON.parse(await readBoundedText(response, 4096));
    if (isPlainRecord(parsed) && isPlainRecord(parsed.error)) {
      return isCodexBrokerErrorCode(parsed.error.code) ? parsed.error.code : undefined;
    }
  } catch {
    // Ignore non-JSON broker error bodies; fall back to HTTP status classification.
  }
  return undefined;
}

function formatCodexVerificationError(failure: CodexVerificationFailure | undefined): Error {
  if (!failure || failure.kind === 'response_failed') {
    return new Error('Codex endpoint could not verify this API Key');
  }
  if (failure.brokerCode === 'redirect_not_allowed') {
    return new Error(
      'Codex endpoint could not verify this API Key (endpoint redirected the request; use the final Base URL)'
    );
  }
  if (failure.brokerCode === 'upstream_request_failed') {
    return new Error('Codex endpoint could not verify this API Key (could not reach endpoint)');
  }
  if (failure.status === 429) {
    return new Error('Codex endpoint could not verify this API Key (HTTP 429 — rate limited)');
  }
  if (failure.status === 404) {
    return new Error(
      'Codex endpoint could not verify this API Key (HTTP 404 — check the Base URL and supported models)'
    );
  }
  return new Error(`Codex endpoint could not verify this API Key (HTTP ${failure.status})`);
}

// Excludes untrusted upstream model IDs and credentials by construction.
function logVerificationAttempt(
  logger: Logger | undefined,
  details: {
    readonly candidateIndex: number;
    readonly totalCandidates: number;
    readonly failure: CodexVerificationFailure;
  }
): void {
  const position = `${details.candidateIndex + 1}/${details.totalCandidates}`;
  if (details.failure.kind === 'response_failed') {
    logger?.debug(`[codex-broker] Verification response reported failure candidate=${position}`);
    return;
  }
  logger?.debug(
    `[codex-broker] Verification failed status=${details.failure.status} code=${details.failure.brokerCode ?? 'none'} candidate=${position}`
  );
}

/** Verifies a candidate Codex API key with a tools-free synthetic Responses request through the broker. */
export async function verifyCodexApiKeyEndpoint(options: {
  baseUrl: string;
  apiKey: string;
  advertisedModels: readonly string[];
  signal?: AbortSignal;
  logger?: Logger;
  brokerFetch?: typeof fetch;
}): Promise<void> {
  const broker = await startCodexCredentialBroker({
    baseUrl: options.baseUrl,
    apiKey: options.apiKey,
    signal: options.signal,
    fetch: options.brokerFetch,
  });
  let loopbackDispatcher: Agent | undefined;
  try {
    // Keep the loopback hop direct so proxy environment variables cannot intercept 127.0.0.1.
    loopbackDispatcher = new Agent();
    const dispatcher = loopbackDispatcher;
    const brokerRequest = (pathname: string, init: RequestInit) =>
      fetchWithUndiciDispatcher(`${broker.baseUrl}${pathname}`, init, dispatcher);
    const commonHeaders = {
      authorization: `Bearer ${broker.capability}`,
      originator: 'codex_cli_rs',
      'user-agent': `codex_cli_rs/${codexRuntimeManifestJson.version}`,
    };

    let endpointModels: string[] = [];
    const discoveryController = new AbortController();
    const discoveryTimer = setTimeout(
      () => discoveryController.abort(),
      CODEX_MODELS_DISCOVERY_TIMEOUT_MS
    );
    discoveryTimer.unref?.();
    const discoverySignal = options.signal
      ? AbortSignal.any([options.signal, discoveryController.signal])
      : discoveryController.signal;
    try {
      const modelsResponse = await brokerRequest('/models', {
        method: 'GET',
        headers: { ...commonHeaders, accept: 'application/json' },
        redirect: 'error',
        signal: discoverySignal,
      });
      if (modelsResponse.ok) {
        const modelsText = await readBoundedText(modelsResponse, CODEX_VERIFY_MAX_BODY_BYTES);
        endpointModels = parseEndpointModelIds(JSON.parse(modelsText));
      } else {
        await modelsResponse.body?.cancel().catch(() => {});
      }
    } catch {
      options.signal?.throwIfAborted();
      // Best-effort discovery: Responses-only or slow /models endpoints fall back to Codex models.
    } finally {
      clearTimeout(discoveryTimer);
    }

    const candidates = selectCodexVerificationModels(options.advertisedModels, endpointModels);
    if (candidates.length === 0) {
      throw new Error('Codex endpoint did not advertise a model');
    }

    let lastFailure: CodexVerificationFailure | undefined;
    for (let index = 0; index < candidates.length; index++) {
      const model = candidates[index]!;
      const response = await brokerRequest('/responses', {
        method: 'POST',
        headers: {
          ...commonHeaders,
          'content-type': 'application/json',
          accept: 'text/event-stream, application/json',
        },
        body: JSON.stringify({
          model,
          instructions: 'Reply with OK only.',
          input: [
            {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: 'Reply with OK only.' }],
            },
          ],
          tools: [],
          store: false,
          stream: true,
        }),
        redirect: 'error',
        signal: options.signal,
      });

      if (response.ok) {
        const outcome = await validateCodexVerificationResponse(response);
        if (outcome === 'verified') return;
        if (outcome === 'invalid-format') {
          throw new Error('Codex endpoint did not return a Responses result');
        }
        lastFailure = { kind: 'response_failed' };
        logVerificationAttempt(options.logger, {
          candidateIndex: index,
          totalCandidates: candidates.length,
          failure: lastFailure,
        });
        continue;
      }

      const brokerCode = await readBrokerErrorCode(response);
      lastFailure = { kind: 'http', status: response.status, brokerCode };
      logVerificationAttempt(options.logger, {
        candidateIndex: index,
        totalCandidates: candidates.length,
        failure: lastFailure,
      });
      const retryableModelRejection =
        (response.status === 400 || response.status === 404 || response.status === 422) &&
        index + 1 < candidates.length;
      if (!retryableModelRejection) {
        throw formatCodexVerificationError(lastFailure);
      }
    }

    throw formatCodexVerificationError(lastFailure);
  } finally {
    await Promise.allSettled([broker.close(), loopbackDispatcher?.close()]);
  }
}
