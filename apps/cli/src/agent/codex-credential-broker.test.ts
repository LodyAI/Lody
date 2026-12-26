import { createServer } from 'node:http';
import { once } from 'node:events';
import { fetch as undiciFetch } from 'undici';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '@/utils/logger';
import {
  CODEX_MODELS_DISCOVERY_TIMEOUT_MS,
  startCodexCredentialBroker,
  verifyCodexApiKeyEndpoint,
  type CodexCredentialBroker,
} from './codex-credential-broker';

const brokers: CodexCredentialBroker[] = [];
afterEach(async () => {
  await Promise.all(brokers.splice(0).map((broker) => broker.close()));
});

const createSilentLogger = (): Logger => ({
  info: () => {},
  warn: () => {},
  error: () => {},
  success: () => {},
  debug: () => {},
  trace: () => {},
});

const sseCompleted = (id = 'resp_1') =>
  [
    `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id, object: 'response', status: 'in_progress', output: [] } })}`,
    `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'OK' })}`,
    `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id, object: 'response', status: 'completed', output: [] } })}`,
  ].join('\n\n') + '\n\n';

describe('user-side Codex credential broker', () => {
  it('freezes the destination, replaces authorization, and streams only allowed paths', async () => {
    const requests: Array<{
      url: string;
      method?: string;
      headers: Headers;
      redirect?: RequestRedirect;
      body: string;
    }> = [];
    const broker = await startCodexCredentialBroker({
      baseUrl: 'https://relay.example.invalid/v1',
      apiKey: 'synthetic-upstream',
      fetch: async (url, init) => {
        requests.push({
          url: String(url),
          method: init?.method,
          headers: new Headers(init?.headers),
          redirect: init?.redirect,
          body: init?.body ? await new Response(init.body as BodyInit).text() : '',
        });
        return new Response('data: synthetic\n\n', {
          headers: {
            'content-type': 'text/event-stream',
            'set-cookie': 'must-not-forward',
            'x-codex-turn-state': 'synthetic-state',
          },
        });
      },
    });
    brokers.push(broker);
    expect(broker.capability).not.toContain('synthetic-upstream');
    const response = await undiciFetch(`${broker.baseUrl}/responses/compact`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${broker.capability}`,
        cookie: 'must-not-forward',
        'openai-beta': 'responses=experimental',
        originator: 'codex_cli_rs',
        'user-agent': 'codex_cli_rs/0.177.3',
        'x-codex-beta-features': 'remote_compaction_v2',
        'x-custom-secret': 'must-not-forward',
      },
      body: '{"synthetic":true}',
    });
    expect(await response.text()).toBe('data: synthetic\n\n');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('x-codex-turn-state')).toBe('synthetic-state');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('https://relay.example.invalid/v1/responses/compact');
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer synthetic-upstream');
    expect(requests[0]?.headers.get('cookie')).toBeNull();
    expect(requests[0]?.headers.get('x-custom-secret')).toBeNull();
    expect(requests[0]?.headers.get('originator')).toBe('codex_cli_rs');
    expect(requests[0]?.headers.get('user-agent')).toBe('codex_cli_rs/0.177.3');
    expect(requests[0]?.headers.get('x-codex-beta-features')).toBe('remote_compaction_v2');
    expect(requests[0]?.redirect).toBe('error');
    expect(requests[0]?.body).toBe('{"synthetic":true}');
    expect((await undiciFetch(`${broker.baseUrl}/responses`, { method: 'POST' })).status).toBe(401);
    expect(
      (
        await undiciFetch(`${broker.baseUrl}/responses?url=https://other.invalid`, {
          method: 'POST',
          headers: { authorization: `Bearer ${broker.capability}` },
        })
      ).status
    ).toBe(404);
    expect(
      (
        await undiciFetch(`${broker.baseUrl}/models?url=https://other.invalid`, {
          headers: { authorization: `Bearer ${broker.capability}` },
        })
      ).status
    ).toBe(404);
    expect(requests).toHaveLength(1);
    const models = await undiciFetch(`${broker.baseUrl}/models?client_version=0.177.3`, {
      headers: { authorization: `Bearer ${broker.capability}` },
    });
    expect(models.status).toBe(200);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.url).toBe('https://relay.example.invalid/v1/models?client_version=0.177.3');
    expect(requests[1]?.headers.get('content-type')).toBeNull();
  });

  it('preserves Codex User-Agent and streams POST /responses over default transport even when globalThis.fetch rewrites it', async () => {
    const observed: Array<{
      method?: string;
      url?: string;
      userAgent?: string;
      originator?: string;
      auth?: string;
      body: string;
    }> = [];
    const upstream = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        observed.push({
          method: request.method,
          url: request.url,
          userAgent: request.headers['user-agent'],
          originator:
            typeof request.headers.originator === 'string' ? request.headers.originator : undefined,
          auth: request.headers.authorization,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        if (request.url === '/v1/responses') {
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.end('event: response.completed\ndata: {"type":"response.completed"}\n\n');
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }));
      });
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const address = upstream.address();
    if (!address || typeof address === 'string') throw new Error('upstream did not bind');
    const previousFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set('user-agent', 'lody-cli/0.0.0 (daemon)');
      return previousFetch(input, { ...init, headers });
    }) as typeof fetch;
    try {
      const broker = await startCodexCredentialBroker({
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        apiKey: 'synthetic-upstream-key',
      });
      brokers.push(broker);
      const modelsResponse = await undiciFetch(`${broker.baseUrl}/models`, {
        headers: {
          authorization: `Bearer ${broker.capability}`,
          originator: 'codex_cli_rs',
          'user-agent': 'codex_cli_rs/0.177.3',
        },
      });
      expect(modelsResponse.status).toBe(200);
      const responsesResponse = await undiciFetch(`${broker.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${broker.capability}`,
          'content-type': 'application/json',
          accept: 'text/event-stream',
          originator: 'codex_cli_rs',
          'user-agent': 'codex_cli_rs/0.177.3',
        },
        body: JSON.stringify({ model: 'gpt-5.4', stream: true }),
      });
      expect(responsesResponse.status).toBe(200);
      expect(await responsesResponse.text()).toContain('response.completed');
      expect(observed).toEqual([
        {
          method: 'GET',
          url: '/v1/models',
          userAgent: 'codex_cli_rs/0.177.3',
          originator: 'codex_cli_rs',
          auth: 'Bearer synthetic-upstream-key',
          body: '',
        },
        {
          method: 'POST',
          url: '/v1/responses',
          userAgent: 'codex_cli_rs/0.177.3',
          originator: 'codex_cli_rs',
          auth: 'Bearer synthetic-upstream-key',
          body: '{"model":"gpt-5.4","stream":true}',
        },
      ]);
      await broker.close();
    } finally {
      globalThis.fetch = previousFetch;
      await new Promise<void>((resolve) => {
        upstream.close(() => resolve());
        upstream.closeAllConnections();
      });
    }
  });

  it('does not expose upstream error bodies or redirect locations', async () => {
    let replyStatus = 307;
    const broker = await startCodexCredentialBroker({
      baseUrl: 'https://relay.example.invalid/v1',
      apiKey: 'synthetic-secret',
      fetch: async () =>
        new Response('synthetic-secret', {
          status: replyStatus,
          headers: replyStatus === 307 ? { location: 'http://leak.example.invalid' } : {},
        }),
    });
    brokers.push(broker);
    const redirectResponse = await undiciFetch(`${broker.baseUrl}/models`, {
      headers: { authorization: `Bearer ${broker.capability}` },
    });
    expect(redirectResponse.status).toBe(502);
    expect(redirectResponse.headers.get('location')).toBeNull();
    const redirectBody = await redirectResponse.text();
    expect(redirectBody).not.toContain('synthetic-secret');
    expect(JSON.parse(redirectBody)).toMatchObject({ error: { code: 'redirect_not_allowed' } });

    replyStatus = 403;
    const errorResponse = await undiciFetch(`${broker.baseUrl}/models`, {
      headers: { authorization: `Bearer ${broker.capability}` },
    });
    expect(errorResponse.status).toBe(403);
    const errorBody = await errorResponse.text();
    expect(errorBody).not.toContain('synthetic-secret');
    expect(JSON.parse(errorBody)).toMatchObject({ error: { code: 'upstream_rejected' } });
  });

  it('aborts an in-flight upstream request when its process closes and rejects pre-aborted starts', async () => {
    const preAborted = new AbortController();
    preAborted.abort(new Error('cancelled'));
    await expect(
      startCodexCredentialBroker({
        baseUrl: 'https://relay.example.invalid/v1',
        apiKey: 'synthetic-secret',
        signal: preAborted.signal,
      })
    ).rejects.toThrow('cancelled');

    const entered = Promise.withResolvers<AbortSignal>();
    const broker = await startCodexCredentialBroker({
      baseUrl: 'https://relay.example.invalid/v1',
      apiKey: 'synthetic-secret',
      fetch: async (_url, init) => {
        const signal = init?.signal as AbortSignal;
        entered.resolve(signal);
        return await new Promise<Response>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
        );
      },
    });
    brokers.push(broker);
    const response = undiciFetch(`${broker.baseUrl}/models`, {
      headers: { authorization: `Bearer ${broker.capability}` },
    }).catch(() => undefined);
    const signal = await entered.promise;
    await broker.close();
    expect(signal.aborted).toBe(true);
    await response;
  });
});

describe('verifyCodexApiKeyEndpoint', () => {
  it('verifies a strict Codex relay requiring streaming SSE, list input, instructions, Codex headers, and model fallback', async () => {
    const requestedModels: string[] = [];
    await verifyCodexApiKeyEndpoint({
      baseUrl: 'https://relay.example.invalid/v1',
      apiKey: 'sk-synthetic-relay',
      advertisedModels: ['gpt-6.3-astra', 'gpt-5.6-sol', 'gpt-5.5'],
      logger: createSilentLogger(),
      brokerFetch: async (url, init) => {
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe('Bearer sk-synthetic-relay');
        expect(headers.get('user-agent')).toMatch(/^codex_cli_rs\//);
        expect(headers.get('originator')).toBe('codex_cli_rs');
        if (String(url).endsWith('/models')) {
          return new Response('not found', { status: 404 });
        }
        const body = JSON.parse(await new Response(init?.body as BodyInit).text()) as Record<
          string,
          unknown
        >;
        expect(body.stream).toBe(true);
        expect(body.store).toBe(false);
        expect(body.tools).toEqual([]);
        expect(typeof body.instructions).toBe('string');
        expect(Array.isArray(body.input)).toBe(true);
        expect(body.max_output_tokens).toBeUndefined();
        requestedModels.push(String(body.model));
        if (body.model !== 'gpt-5.5') {
          return new Response(JSON.stringify({ error: { message: 'unsupported model' } }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(sseCompleted(), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });
    expect(requestedModels).toEqual(['gpt-6.3-astra', 'gpt-5.5']);
  });

  it('discovers endpoint models via GET /models and accepts JSON responses with error: null', async () => {
    const requestedModels: string[] = [];
    await verifyCodexApiKeyEndpoint({
      baseUrl: 'https://gateway.example.invalid/v1',
      apiKey: 'sk-synthetic-gateway',
      advertisedModels: ['gpt-6.3-astra[high]', 'gpt-5.5'],
      logger: createSilentLogger(),
      brokerFetch: async (url, init) => {
        if (String(url).endsWith('/models')) {
          return new Response(
            JSON.stringify({
              object: 'list',
              data: [{ id: 'text-embedding-3-small' }, { id: 'whisper-1' }, { id: 'gpt-5.4' }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        const body = JSON.parse(await new Response(init?.body as BodyInit).text()) as {
          model: string;
        };
        requestedModels.push(body.model);
        return new Response(
          JSON.stringify({
            id: 'resp_json',
            object: 'response',
            status: 'completed',
            error: null,
            output: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      },
    });
    expect(requestedModels).toEqual(['gpt-5.4']);
  });

  it('accepts compatible SSE variants (text/plain header, minimal response.completed paired with output_item.done)', async () => {
    for (const variant of [
      { contentType: 'text/plain', body: sseCompleted() },
      {
        contentType: 'text/event-stream',
        body:
          [
            `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'OK' }] } })}`,
            `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_min' } })}`,
          ].join('\n\n') + '\n\n',
      },
    ]) {
      await verifyCodexApiKeyEndpoint({
        baseUrl: 'https://relay.example.invalid/v1',
        apiKey: 'sk-synthetic',
        advertisedModels: ['gpt-5.4'],
        logger: createSilentLogger(),
        brokerFetch: async (url) => {
          if (String(url).endsWith('/models')) return new Response('', { status: 404 });
          return new Response(variant.body, {
            status: 200,
            headers: { 'content-type': variant.contentType },
          });
        },
      });
    }
  });

  it('fast-fails without retrying models on HTTP 401 and redirect rejections', async () => {
    for (const scenario of [
      {
        reply: () => new Response('{"error":"bad key"}', { status: 401 }),
        expected: 'Codex endpoint could not verify this API Key (HTTP 401)',
      },
      {
        reply: () => {
          throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
        },
        expected:
          'Codex endpoint could not verify this API Key (endpoint redirected the request; use the final Base URL)',
      },
    ]) {
      let responsesCalls = 0;
      await expect(
        verifyCodexApiKeyEndpoint({
          baseUrl: 'https://relay.example.invalid/v1',
          apiKey: 'sk-secret',
          advertisedModels: ['gpt-6.3-astra', 'gpt-5.5'],
          logger: createSilentLogger(),
          brokerFetch: async (url) => {
            if (String(url).endsWith('/models')) return new Response('', { status: 404 });
            responsesCalls++;
            return scenario.reply();
          },
        })
      ).rejects.toThrow(scenario.expected);
      expect(responsesCalls).toBe(1);
    }
  });

  it('rejects invalid and failed responses and retries semantic failures across candidates', async () => {
    const truncatedSse =
      [
        `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_trunc', object: 'response', status: 'in_progress', output: [] } })}`,
        `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } })}`,
      ].join('\n\n') + '\n\n';
    for (const scenario of [
      {
        contentType: 'text/html',
        body: '<html>login</html>',
        expected: 'Codex endpoint did not return a Responses result',
      },
      {
        contentType: 'text/event-stream',
        body: truncatedSse,
        expected: 'Codex endpoint did not return a Responses result',
      },
      {
        contentType: 'application/json',
        body: JSON.stringify({
          id: 'resp_fail',
          object: 'response',
          status: 'failed',
          error: { code: 'invalid_key', message: 'rejected' },
          output: [],
        }),
        expected: 'Codex endpoint could not verify this API Key',
      },
      {
        contentType: 'text/event-stream',
        body: `event: response.done\ndata: ${JSON.stringify({ type: 'response.done', response: { id: 'resp_done_fail', object: 'response', status: 'failed', output: [] } })}\n\n`,
        expected: 'Codex endpoint could not verify this API Key',
      },
    ]) {
      await expect(
        verifyCodexApiKeyEndpoint({
          baseUrl: 'https://relay.example.invalid/v1',
          apiKey: 'sk-secret',
          advertisedModels: ['gpt-5.4'],
          logger: createSilentLogger(),
          brokerFetch: async (url) => {
            if (String(url).endsWith('/models')) return new Response('', { status: 404 });
            return new Response(scenario.body, {
              status: 200,
              headers: { 'content-type': scenario.contentType },
            });
          },
        })
      ).rejects.toThrow(scenario.expected);
    }

    // Semantic response failure on the first candidate still falls back to a working candidate.
    const attempted: string[] = [];
    await verifyCodexApiKeyEndpoint({
      baseUrl: 'https://relay.example.invalid/v1',
      apiKey: 'sk-secret',
      advertisedModels: ['gpt-6.3-astra', 'gpt-5.5'],
      logger: createSilentLogger(),
      brokerFetch: async (url, init) => {
        if (String(url).endsWith('/models')) return new Response('', { status: 404 });
        const body = JSON.parse(await new Response(init?.body as BodyInit).text()) as {
          model: string;
        };
        attempted.push(body.model);
        if (body.model === 'gpt-6.3-astra') {
          return new Response(
            `event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', response: { status: 'failed' } })}\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } }
          );
        }
        return new Response(sseCompleted(), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });
    expect(attempted).toEqual(['gpt-6.3-astra', 'gpt-5.5']);
  });

  it('never logs untrusted model IDs and bounds stalled GET /models without swallowing caller cancellation', async () => {
    const logged: string[] = [];
    const logger: Logger = {
      ...createSilentLogger(),
      debug: (...args) => logged.push(args.map(String).join(' ')),
      warn: (...args) => logged.push(args.map(String).join(' ')),
      info: (...args) => logged.push(args.map(String).join(' ')),
      error: (...args) => logged.push(args.map(String).join(' ')),
    };
    const echoedKey = 'sk-synthetic-echoed-secret';
    await expect(
      verifyCodexApiKeyEndpoint({
        baseUrl: 'https://relay.example.invalid/v1',
        apiKey: echoedKey,
        advertisedModels: ['gpt-5.4'],
        logger,
        brokerFetch: async (url) => {
          if (String(url).endsWith('/models')) {
            return new Response(JSON.stringify({ data: [{ id: `gpt-5.4-${echoedKey}` }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response('{"error":"unauthorized"}', { status: 401 });
        },
      })
    ).rejects.toThrow('Codex endpoint could not verify this API Key (HTTP 401)');
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join('\n')).not.toContain(echoedKey);

    // 1. Stalled GET /models aborts on the independent timeout and proceeds to /responses.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stalledDiscovery = Promise.withResolvers<AbortSignal>();
    let responsesCalled = false;
    try {
      const pending = verifyCodexApiKeyEndpoint({
        baseUrl: 'https://relay.example.invalid/v1',
        apiKey: 'sk-secret',
        advertisedModels: ['gpt-5.4'],
        logger: createSilentLogger(),
        brokerFetch: async (url, init) => {
          if (String(url).endsWith('/models')) {
            const signal = init?.signal as AbortSignal;
            stalledDiscovery.resolve(signal);
            return await new Promise<Response>((_resolve, reject) =>
              signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
            );
          }
          responsesCalled = true;
          return new Response(sseCompleted(), {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        },
      });
      const modelsSignal = await stalledDiscovery.promise;
      expect(modelsSignal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(CODEX_MODELS_DISCOVERY_TIMEOUT_MS);
      await pending;
      expect(modelsSignal.aborted).toBe(true);
      expect(responsesCalled).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    // 2. Caller cancellation during stalled GET /models aborts verification without calling /responses.
    const callerAbort = new AbortController();
    const enteredCancel = Promise.withResolvers<AbortSignal>();
    let responsesAfterCancel = false;
    const cancelledPending = verifyCodexApiKeyEndpoint({
      baseUrl: 'https://relay.example.invalid/v1',
      apiKey: 'sk-secret',
      advertisedModels: ['gpt-5.4'],
      signal: callerAbort.signal,
      logger: createSilentLogger(),
      brokerFetch: async (url, init) => {
        if (String(url).endsWith('/models')) {
          const signal = init?.signal as AbortSignal;
          enteredCancel.resolve(signal);
          return await new Promise<Response>((_resolve, reject) =>
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          );
        }
        responsesAfterCancel = true;
        return new Response(sseCompleted(), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });
    await enteredCancel.promise;
    callerAbort.abort(new Error('user cancelled'));
    await expect(cancelledPending).rejects.toThrow('user cancelled');
    expect(responsesAfterCancel).toBe(false);
  });
});
