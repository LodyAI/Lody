import { createServer } from 'node:http';
import { once } from 'node:events';
import { fetch as undiciFetch } from 'undici';
import { afterEach, describe, expect, it } from 'vitest';
import { startCodexCredentialBroker, type CodexCredentialBroker } from './codex-credential-broker';

const brokers: CodexCredentialBroker[] = [];
afterEach(async () => {
  await Promise.all(brokers.splice(0).map((broker) => broker.close()));
});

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
    expect((await fetch(`${broker.baseUrl}/responses`, { method: 'POST' })).status).toBe(401);
    expect(
      (
        await fetch(`${broker.baseUrl}/responses?url=https://other.invalid`, {
          method: 'POST',
          headers: { authorization: `Bearer ${broker.capability}` },
        })
      ).status
    ).toBe(404);
    expect(
      (
        await fetch(`${broker.baseUrl}/models?url=https://other.invalid`, {
          headers: { authorization: `Bearer ${broker.capability}` },
        })
      ).status
    ).toBe(404);
    expect(requests).toHaveLength(1);
    const models = await fetch(`${broker.baseUrl}/models?client_version=0.177.3`, {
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
    } finally {
      globalThis.fetch = previousFetch;
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('does not expose upstream error bodies or redirect locations', async () => {
    const broker = await startCodexCredentialBroker({
      baseUrl: 'https://relay.example.invalid/v1',
      apiKey: 'synthetic-secret',
      fetch: async () =>
        new Response('synthetic-secret', {
          status: 307,
          headers: { location: 'http://leak.example.invalid' },
        }),
    });
    brokers.push(broker);
    const response = await fetch(`${broker.baseUrl}/models`, {
      headers: { authorization: `Bearer ${broker.capability}` },
    });
    expect(response.status).toBe(502);
    expect(response.headers.get('location')).toBeNull();
    const bodyText = await response.text();
    expect(bodyText).not.toContain('synthetic-secret');
    expect(JSON.parse(bodyText)).toMatchObject({ error: { code: 'redirect_not_allowed' } });
  });

  it('aborts an in-flight upstream request when its process closes', async () => {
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
    const response = fetch(`${broker.baseUrl}/models`, {
      headers: { authorization: `Bearer ${broker.capability}` },
    }).catch(() => undefined);
    const signal = await entered.promise;
    await broker.close();
    expect(signal.aborted).toBe(true);
    await response;
  });
});
