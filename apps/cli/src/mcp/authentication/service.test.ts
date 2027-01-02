import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Effect, ManagedRuntime } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { McpAuthenticationLegacy, systemMcpCredentialStore } from './legacy';
import type { WorkspaceMcpServerMeta } from '@lody/shared';
import {
  McpAuthentication,
  McpAuthenticationError,
  mcpAuthenticationLayer,
  type McpCredentialStore,
} from './service';
import {
  boundedMcpFetch,
  makeMcpAuthenticationIO,
  type McpCallback,
  type McpRelayRequest,
} from './io';

const entry: WorkspaceMcpServerMeta = {
  id: 'synthetic' as WorkspaceMcpServerMeta['id'],
  name: 'Synthetic',
  transport: 'http',
  connection: { transport: 'http', url: 'https://resource.example/mcp', authentication: 'local' },
  createdAt: 1,
  updatedAt: 1,
};
const challenge = () =>
  new Response(null, {
    status: 401,
    headers: {
      'WWW-Authenticate':
        'Bearer resource_metadata="https://resource.example/.well-known/oauth-protected-resource/mcp"',
    },
  });

function fixture(options?: {
  respond?: (url: URL, init: RequestInit | undefined) => Response | undefined;
}) {
  const records = new Map<string, string>();
  const saved = Promise.withResolvers<void>();
  const callback = Promise.withResolvers<McpCallback>();
  const callbackWaiting = Promise.withResolvers<void>();
  const remoteHeaders: Headers[] = [];
  const refreshed = new Set<string>();
  const credentialChanges: string[] = [];
  let offer: ((job: McpRelayRequest) => boolean) | undefined;
  let closedCallbacks = 0;
  let closedRelays = 0;
  let vaultAvailable = true;
  const unavailable = () => new McpAuthenticationError({ reason: 'storage_unavailable' });
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    expect(init?.redirect).toBe('error');
    expect(init?.credentials).toBe('omit');
    if (url.pathname.includes('oauth-protected-resource'))
      return Response.json({
        resource: 'https://resource.example/mcp',
        authorization_servers: ['https://issuer.example'],
        scopes_supported: ['tools'],
      });
    if (url.pathname.includes('oauth-authorization-server'))
      return Response.json({
        issuer: 'https://issuer.example',
        authorization_endpoint: 'https://issuer.example/authorize',
        token_endpoint: 'https://issuer.example/token',
        registration_endpoint: 'https://issuer.example/register',
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    if (url.pathname === '/register')
      return Response.json({ ...JSON.parse(String(init?.body)), client_id: 'synthetic-client' });
    if (url.pathname === '/token') {
      const body = new URLSearchParams(String(init?.body));
      if (body.get('grant_type') === 'refresh_token') {
        const token = body.get('refresh_token') ?? '';
        if (refreshed.has(token)) throw new Error('Refresh token reused');
        refreshed.add(token);
        return Response.json({
          access_token: 'rotated-access',
          token_type: 'Bearer',
          refresh_token: 'rotated-refresh',
          expires_in: 3600,
        });
      }
      expect(body.get('code')).toBe('synthetic-code');
      expect(body.get('code_verifier')?.length).toBeGreaterThanOrEqual(43);
      expect(body.get('resource')).toBe('https://resource.example/mcp');
      return Response.json({
        access_token: 'private-access',
        token_type: 'Bearer',
        refresh_token: 'private-refresh',
        expires_in: 0,
      });
    }
    remoteHeaders.push(new Headers(init?.headers));
    const custom = options?.respond?.(url, init);
    if (custom) return custom;
    return Response.json({ tools: ['synthetic_tool'] });
  };
  const store: McpCredentialStore = {
    read: (key) => Effect.sync(() => records.get(key)),
    write: (key, value) =>
      vaultAvailable
        ? Effect.sync(() => {
            records.set(key, value);
            saved.resolve();
          })
        : Effect.fail(unavailable()),
    remove: (key) =>
      vaultAvailable
        ? Effect.sync(() => {
            records.delete(key);
          })
        : Effect.fail(unavailable()),
  };
  const io = {
    ...makeMcpAuthenticationIO(fetcher),
    callback: async () => ({
      redirectUrl: 'http://127.0.0.1:12345/callback',
      wait: (signal: AbortSignal) => {
        callbackWaiting.resolve();
        return new Promise<McpCallback>((resolve, reject) => {
          const abort = () => reject(new Error('cancelled'));
          signal.addEventListener('abort', abort, { once: true });
          callback.promise
            .then(resolve, reject)
            .finally(() => signal.removeEventListener('abort', abort));
          if (signal.aborted) abort();
        });
      },
      close: async () => {
        closedCallbacks++;
      },
    }),
    relay: async (accept: (job: McpRelayRequest) => boolean) => {
      offer = accept;
      return {
        url: 'http://127.0.0.1:12346/mcp',
        capability: 'session-capability',
        close: async () => {
          closedRelays++;
        },
      };
    },
  };
  const runtime = ManagedRuntime.make(
    mcpAuthenticationLayer({
      namespace: 'owner/machine/workspace',
      userId: 'owner',
      store,
      io,
      onCredentialsChanged: (serverId) => credentialChanges.push(serverId),
    })
  );
  const run = <A>(f: (service: McpAuthentication['Service']) => Effect.Effect<A, unknown>) =>
    runtime.runPromise(Effect.flatMap(McpAuthentication, f));
  const grant = async () => {
    const waiting = await run((service) => service.authorize(entry));
    await callbackWaiting.promise;
    const url = new URL(waiting.authorizationUrl ?? '');
    expect(url.origin).toBe('https://issuer.example');
    expect(url.searchParams.get('state')?.length).toBeGreaterThanOrEqual(32);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    callback.resolve({ code: 'synthetic-code' });
    await saved.promise;
    return run((service) => service.headers(entry));
  };
  return {
    records,
    saved,
    callback,
    callbackWaiting,
    remoteHeaders,
    refreshed,
    credentialChanges,
    store,
    io,
    runtime,
    run,
    grant,
    closedCallbacks: () => closedCallbacks,
    closedRelays: () => closedRelays,
    setVaultAvailable: (available: boolean) => {
      vaultAvailable = available;
    },
    offer: (job: McpRelayRequest) => offer?.(job),
  };
}

describe('local MCP authentication', () => {
  it('binds local credentials to the expanded destination when an environment reference changes', async () => {
    const f = fixture();
    const facade = new McpAuthenticationLegacy({
      machineId: 'machine',
      workspaceId: 'workspace',
      userId: 'owner',
      store: f.store,
      io: f.io,
    });
    const authored = {
      ...entry,
      connection: {
        transport: 'http' as const,
        url: 'https://${MCP_HOST}/mcp',
        authentication: 'local' as const,
      },
    };
    try {
      vi.stubEnv('MCP_HOST', 'resource.example');
      await facade.request({
        machineId: 'machine',
        workspaceId: 'workspace',
        method: 'mcp/authentication',
        params: {
          server: authored,
          requesterUserId: 'owner',
          action: 'configure',
          authentication: { mode: 'manual', bearerToken: 'private-token' },
        },
      });
      vi.stubEnv('MCP_HOST', 'other.example');
      expect(await facade.status(authored)).toMatchObject({
        hasCredentials: false,
        status: 'required',
      });
      await expect(
        facade.prepare(
          authored,
          { type: 'http', name: authored.name, url: 'https://other.example/mcp', headers: [] },
          'runtime',
          'owner'
        )
      ).rejects.toThrow('oauth_required');
      expect(f.remoteHeaders).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      await facade.close();
      await f.runtime.dispose();
    }
  });
  it('advances the in-memory credential revision only when local credentials change', async () => {
    const f = fixture();
    const facade = new McpAuthenticationLegacy({
      machineId: 'machine',
      workspaceId: 'workspace',
      userId: 'owner',
      store: f.store,
      io: f.io,
    });
    const send = (action: 'configure' | 'signout' | 'status') =>
      facade.request({
        machineId: 'machine',
        workspaceId: 'workspace',
        method: 'mcp/authentication',
        params: {
          server: entry,
          requesterUserId: 'owner',
          action,
          ...(action === 'configure'
            ? { authentication: { mode: 'manual' as const, bearerToken: 'private-token' } }
            : {}),
        },
      });
    try {
      expect(facade.getAuthRevision(entry.id)).toBe(0);
      await send('configure');
      expect(facade.getAuthRevision(entry.id)).toBe(1);
      await send('status');
      expect(facade.getAuthRevision(entry.id)).toBe(1);
      await send('signout');
      expect(facade.getAuthRevision(entry.id)).toBe(2);
      expect(facade.getAuthRevision('other-server')).toBe(0);
    } finally {
      await facade.close();
      await f.runtime.dispose();
    }
  });
  it('rejects another UI account before reading or configuring the daemon account’s vault', async () => {
    const f = fixture();
    const facade = new McpAuthenticationLegacy({
      machineId: 'machine',
      workspaceId: 'workspace',
      userId: 'owner',
      store: f.store,
      io: f.io,
    });
    try {
      await expect(
        facade.request({
          machineId: 'machine',
          workspaceId: 'workspace',
          method: 'mcp/authentication',
          params: { server: entry, requesterUserId: 'other', action: 'status' },
        })
      ).rejects.toThrow('account mismatch');
      await expect(facade.listTools(entry, 'other')).rejects.toThrow('account mismatch');
      expect(f.records.size).toBe(0);
    } finally {
      await facade.close();
      await f.runtime.dispose();
    }
  });
  it('requires a validated OAuth challenge and does not turn a plain 401 or 403 into a login prompt', async () => {
    const f = fixture();
    const anonymous = {
      ...entry,
      connection: { transport: 'http' as const, url: 'https://resource.example/mcp' },
    };
    try {
      for (const response of [
        new Response(null, { status: 401 }),
        new Response(null, { status: 403 }),
      ]) {
        await f.run((service) => service.observe(anonymous, response));
        expect(await f.run((service) => service.status(anonymous))).toMatchObject({
          status: 'unknown',
        });
      }
      await f.run((service) => service.observe(anonymous, challenge()));
      expect(await f.run((service) => service.status(anonymous))).toMatchObject({
        status: 'required',
        reason: 'oauth_required',
      });
      expect(f.records.size).toBe(0);
    } finally {
      await f.runtime.dispose();
    }
  });

  it('exchanges the real SDK PKCE flow and serializes rotated refresh tokens before reuse', async () => {
    const f = fixture();
    try {
      await f.grant();
      const headers = await Promise.all([
        f.run((service) => service.headers(entry)),
        f.run((service) => service.headers(entry)),
      ]);
      expect(headers).toEqual([
        { authorization: 'Bearer rotated-access' },
        { authorization: 'Bearer rotated-access' },
      ]);
      expect([...f.refreshed]).toEqual(['private-refresh']);
      expect(
        [...f.records.values()].map((value) => JSON.parse(value).tokens.refresh_token)
      ).toEqual(['rotated-refresh']);
      // Only the completed sign-in changes what a session mounts; refreshes keep it.
      expect(f.credentialChanges).toEqual([entry.id]);
      expect(await f.run((service) => service.status(entry))).toMatchObject({
        status: 'authorized',
        hasCredentials: true,
      });
      expect(f.closedCallbacks()).toBe(1);
    } finally {
      await f.runtime.dispose();
    }
  });

  it('joins cancellation and discards a callback delivered after cancellation', async () => {
    const f = fixture();
    try {
      const waiting = await f.run((service) => service.authorize(entry));
      await f.callbackWaiting.promise;
      await f.run((service) => service.cancel(entry, waiting.attemptId));
      f.callback.resolve({ code: 'synthetic-code' });
      expect(f.records.size).toBe(0);
      expect(f.closedCallbacks()).toBe(1);
      expect(await f.run((service) => service.status(entry))).toMatchObject({
        status: 'required',
        reason: 'cancelled',
      });
    } finally {
      await f.runtime.dispose();
    }
  });

  it('keeps an earlier local sign-in when a replacement authorization is cancelled', async () => {
    const f = fixture();
    try {
      await f.run((service) =>
        service.configure(entry, { mode: 'manual', bearerToken: 'earlier-private-token' })
      );
      const waiting = await f.run((service) => service.authorize(entry));
      await f.run((service) => service.cancel(entry, waiting.attemptId));
      expect(await f.run((service) => service.headers(entry))).toEqual({
        authorization: 'Bearer earlier-private-token',
      });
      expect(await f.run((service) => service.status(entry))).toMatchObject({
        status: 'authorized',
        hasCredentials: true,
        mode: 'manual',
      });
    } finally {
      await f.runtime.dispose();
    }
  });

  it('discards token exchange results that arrive after an attempt was cancelled', async () => {
    const f = fixture();
    const exchanging = Promise.withResolvers<void>();
    const late = Promise.withResolvers<Awaited<ReturnType<typeof f.io.authorize>>>();
    const authorize = f.io.authorize;
    f.io.authorize = async (record, options) => {
      if (!options.code) return authorize(record, options);
      exchanging.resolve();
      return late.promise;
    };
    try {
      const waiting = await f.run((service) => service.authorize(entry));
      f.callback.resolve({ code: 'synthetic-code' });
      await exchanging.promise;
      await f.run((service) => service.cancel(entry, waiting.attemptId));
      late.resolve({
        record: {
          target: JSON.stringify(entry.connection),
          settings: { mode: 'oauth' },
          tokens: { access_token: 'late-private-token', token_type: 'Bearer' },
        },
      });
      await late.promise;
      expect(await f.run((service) => service.status(entry))).toMatchObject({
        status: 'required',
        hasCredentials: false,
      });
      expect(f.records.size).toBe(0);
      expect(f.closedCallbacks()).toBe(1);
    } finally {
      await f.runtime.dispose();
    }
  });

  it('isolates destinations and principals, and revokes session connections on sign-out', async () => {
    const f = fixture();
    try {
      const resolved = {
        type: 'http' as const,
        name: entry.name,
        url: 'https://resource.example/mcp',
        headers: [],
      };
      const ownerFailure = await f
        .run((service) => service.prepare(entry, resolved, 'unconfigured-owner-session', 'owner'))
        .catch((error: unknown) => error);
      expect(ownerFailure).toBeInstanceOf(McpAuthenticationError);
      expect(ownerFailure).toMatchObject({ reason: 'oauth_required' });
      expect((ownerFailure as McpAuthenticationError).accountMismatch).toBeUndefined();
      await f.run((service) =>
        service.configure(entry, { mode: 'manual', bearerToken: 'private-token' })
      );
      const connection = await f.run((service) =>
        service.prepare(entry, resolved, 'session-instance', 'owner')
      );
      expect(JSON.stringify(connection)).not.toContain('private-token');
      await expect(
        f.run((service) => service.prepare(entry, resolved, 'foreign-session', 'another-user'))
      ).rejects.toMatchObject({
        reason: 'oauth_required',
        accountMismatch: true,
        message: expect.stringContaining('oauth_required'),
      });
      const changed = {
        ...entry,
        connection: {
          transport: 'http' as const,
          url: 'https://other.example/mcp',
          authentication: 'local' as const,
        },
      };
      await expect(f.run((service) => service.headers(changed))).rejects.toThrow('oauth_required');
      const other = ManagedRuntime.make(
        mcpAuthenticationLayer({
          namespace: 'other/machine/workspace',
          userId: 'other',
          store: f.store,
          io: f.io,
        })
      );
      try {
        expect(
          await other.runPromise(
            Effect.flatMap(McpAuthentication, (service) => service.status(entry))
          )
        ).toMatchObject({ status: 'required', hasCredentials: false });
      } finally {
        await other.dispose();
      }

      const request = Object.assign(Readable.from(['{}']), {
        method: 'POST',
        headers: {
          authorization: 'Bearer session-capability',
          'content-type': 'application/json',
          cookie: 'private-cookie',
        },
      }) as unknown as IncomingMessage;
      const response = Object.assign(new PassThrough(), {
        headersSent: false,
        writeHead: () => response,
      }) as unknown as ServerResponse;
      const chunks: Buffer[] = [];
      response.on('data', (chunk) => chunks.push(chunk));
      const finished = Promise.withResolvers<void>();
      response.once('finish', () => finished.resolve());
      expect(f.offer({ request, response })).toBe(true);
      await finished.promise;
      expect(Buffer.concat(chunks).toString()).toContain('synthetic_tool');
      expect(f.remoteHeaders[0]?.get('authorization')).toBe('Bearer private-token');
      expect(f.remoteHeaders[0]?.get('cookie')).toBeNull();
      expect(f.credentialChanges).toEqual([entry.id]);
      await f.run((service) => service.signout(entry));
      expect(f.closedRelays()).toBe(1);
      expect(f.records.size).toBe(0);
      expect(f.credentialChanges.length).toBeGreaterThan(1);
      await f.run((service) => service.release('session-instance'));
      await expect(
        f.run((service) => service.prepare(entry, resolved, 'session-instance', 'owner'))
      ).rejects.toThrow('cancelled');
    } finally {
      await f.runtime.dispose();
    }
  });

  it.each(['configure', 'signout'] as const)(
    'outdates mounted sessions when %s closes their relay but the vault write fails',
    async (action) => {
      const f = fixture();
      const resolved = {
        type: 'http' as const,
        name: entry.name,
        url: 'https://resource.example/mcp',
        headers: [],
      };
      try {
        await f.run((service) =>
          service.configure(entry, { mode: 'manual', bearerToken: 'private-token' })
        );
        await f.run((service) => service.prepare(entry, resolved, 'session-instance', 'owner'));
        const before = f.credentialChanges.length;
        f.setVaultAvailable(false);
        await expect(
          f.run((service) =>
            action === 'configure'
              ? service.configure(entry, { mode: 'manual', bearerToken: 'rotated-token' })
              : service.signout(entry)
          )
        ).rejects.toThrow('storage_unavailable');
        expect(f.closedRelays()).toBe(1);
        expect(f.credentialChanges.slice(before)).toEqual([entry.id]);
        await expect(
          f.run((service) => service.configure(entry, { mode: 'manual', bearerToken: 'again' }))
        ).rejects.toThrow('storage_unavailable');
        expect(f.credentialChanges.slice(before)).toEqual([entry.id]);
      } finally {
        await f.runtime.dispose();
      }
    }
  );

  const forward = async (f: ReturnType<typeof fixture>) => {
    const request = Object.assign(Readable.from(['{}']), {
      method: 'POST',
      headers: { authorization: 'Bearer session-capability', 'content-type': 'application/json' },
    }) as unknown as IncomingMessage;
    const response = Object.assign(new PassThrough(), {
      headersSent: false,
      writeHead: () => response,
    }) as unknown as ServerResponse;
    response.resume();
    const finished = Promise.withResolvers<void>();
    response.once('finish', () => finished.resolve());
    expect(f.offer({ request, response })).toBe(true);
    await finished.promise;
    return f.remoteHeaders.at(-1);
  };

  it('reports the current name and forwards the current headers from a reused relay', async () => {
    const f = fixture();
    const relay = vi.spyOn(f.io, 'relay');
    const remote = {
      ...entry,
      connection: { transport: 'http' as const, url: entry.connection!.url! },
    };
    const resolved = (name: string, value: string) => ({
      type: 'http' as const,
      name,
      url: 'https://resource.example/mcp',
      headers: [{ name: 'x-api-key', value }],
    });
    try {
      const prepare = (name: string, value: string) =>
        f.run((service) =>
          service.prepare({ ...remote, name }, resolved(name, value), 'session-instance', 'owner')
        );
      expect(await prepare('Before', 'key-1')).toMatchObject({ name: 'Before' });
      expect(await prepare('After', 'key-1')).toMatchObject({ name: 'After' });
      expect(relay).toHaveBeenCalledTimes(1);
      expect(await prepare('After', 'key-2')).toMatchObject({ name: 'After' });
      expect(relay).toHaveBeenCalledTimes(2);
      expect((await forward(f))?.get('x-api-key')).toBe('key-2');
      await f.run((service) => service.release('session-instance'));
      expect(f.closedRelays()).toBe(2);
    } finally {
      await f.runtime.dispose();
    }
  });

  it('relays a non-401 upstream failure status with MCP headers and a relay-generated body', async () => {
    const f = fixture({
      respond: (url, init) => {
        if (url.pathname !== '/mcp') return undefined;
        const body = init?.body;
        const text =
          typeof body === 'string'
            ? body
            : body
              ? new TextDecoder().decode(body as ArrayBuffer)
              : '';
        if (!text.includes('server/discover')) return undefined;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                JSON.stringify({
                  detail: [{ input: { 'x-api-key': 'credential-echo-secret' } }],
                })
              )
            );
          },
          cancel() {
            return Promise.reject(new Error('upstream reset during cancel'));
          },
        });
        return new Response(stream, {
          status: 422,
          headers: {
            'content-type': 'application/json',
            'mcp-session-id': 'session-1',
            'mcp-protocol-version': '2025-06-18',
            'set-cookie': 'upstream=secret',
          },
        });
      },
    });
    const remote = {
      ...entry,
      connection: { transport: 'http' as const, url: entry.connection!.url! },
    };
    const resolved = {
      type: 'http' as const,
      name: 'Synthetic',
      url: 'https://resource.example/mcp',
      headers: [] as { name: string; value: string }[],
    };
    const post = async (payload: unknown) => {
      const chunks: Buffer[] = [];
      const finished = Promise.withResolvers<void>();
      const request = Object.assign(Readable.from([JSON.stringify(payload)]), {
        method: 'POST',
        headers: {
          authorization: 'Bearer session-capability',
          'content-type': 'application/json',
        },
      }) as unknown as IncomingMessage;
      let status = 0;
      let headers: Record<string, unknown> = {};
      const response = Object.assign(new PassThrough(), {
        headersSent: false,
        writeHead: (code: number, outgoing?: Record<string, unknown>) => {
          status = code;
          headers = outgoing ?? {};
          response.headersSent = true;
          return response;
        },
      }) as unknown as ServerResponse;
      response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      response.once('finish', () => finished.resolve());
      expect(f.offer({ request, response })).toBe(true);
      await finished.promise;
      return { status, headers, body: Buffer.concat(chunks).toString() };
    };
    try {
      expect(
        await f.run((service) => service.prepare(remote, resolved, 'session-instance', 'owner'))
      ).toMatchObject({ name: 'Synthetic' });
      const probe = await post({ jsonrpc: '2.0', id: 1, method: 'server/discover' });
      expect(probe.status).toBe(422);
      expect(probe.headers).toEqual({
        'cache-control': 'no-store',
        'content-type': 'text/plain',
        'mcp-protocol-version': '2025-06-18',
        'mcp-session-id': 'session-1',
      });
      expect(probe.body).toBe('MCP upstream responded with HTTP 422.');
      expect(probe.body).not.toContain('credential-echo-secret');
      const initialize = await post({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18' },
      });
      expect(initialize.status).toBe(200);
      expect(initialize.body).toContain('synthetic_tool');
    } finally {
      await f.runtime.dispose();
    }
  });

  it.each(['signout', 'configure'] as const)(
    "keeps another account's relay open when the owner runs %s",
    async (action) => {
      const f = fixture();
      const remote = {
        ...entry,
        connection: { transport: 'http' as const, url: entry.connection!.url! },
      };
      const resolved = {
        type: 'http' as const,
        name: remote.name,
        url: 'https://resource.example/mcp',
        headers: [],
      };
      try {
        await f.run((service) => service.prepare(remote, resolved, 'owner-session', 'owner'));
        await f.run((service) => service.prepare(remote, resolved, 'member-session', 'member'));
        const before = f.credentialChanges.length;
        await f.run((service) =>
          action === 'signout'
            ? service.signout(remote)
            : service.configure(remote, { mode: 'manual', bearerToken: 'private-token' })
        );
        expect(f.closedRelays()).toBe(1);
        expect(f.credentialChanges.length).toBeGreaterThan(before);
        const viaLastCreatedMemberRelay = await forward(f);
        expect(viaLastCreatedMemberRelay).toBeDefined();
        expect(viaLastCreatedMemberRelay?.get('authorization')).toBeNull();
      } finally {
        await f.runtime.dispose();
      }
    }
  );

  it('refuses credential-bearing redirects and insecure authorization endpoints', async () => {
    const visited: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      visited.push(String(input));
      expect(init?.redirect).toBe('error');
      return new Response(null, { status: 302, headers: { location: 'https://other.example' } });
    };
    const fetchBounded = boundedMcpFetch(fetcher, new AbortController().signal);
    await expect(fetchBounded('http://issuer.example/token')).rejects.toThrow('requires HTTPS');
    await expect(fetchBounded('https://user:secret@issuer.example/token')).rejects.toThrow(
      'requires HTTPS'
    );
    expect((await fetchBounded('https://issuer.example/token')).status).toBe(302);
    expect(visited).toEqual(['https://issuer.example/token']);
  });

  it('does not send a pre-registered client secret or refresh token to a changed issuer', async () => {
    const f = fixture();
    const sent: string[] = [];
    const io = makeMcpAuthenticationIO(async (input, init) => {
      sent.push(String(input) + String(init?.body ?? ''));
      return f.io.fetch(input, init);
    });
    try {
      await expect(
        io.authorize(
          {
            target: 'synthetic',
            settings: {
              mode: 'oauth',
              clientId: 'synthetic-client',
              clientSecret: 'private-client-secret',
            },
            client: { client_id: 'synthetic-client', issuer: 'https://old-issuer.example' },
            tokens: {
              access_token: 'private-access',
              token_type: 'Bearer',
              refresh_token: 'private-refresh',
              issuer: 'https://old-issuer.example',
            },
          },
          { url: 'https://resource.example/mcp', signal: new AbortController().signal }
        )
      ).rejects.toThrow('authorization server changed');
      expect(sent.join('\n')).not.toContain('private-client-secret');
      expect(sent.join('\n')).not.toContain('private-refresh');
    } finally {
      await f.runtime.dispose();
    }
  });
});

describe('pasted MCP authorization callbacks', () => {
  const stateOf = (value: { authorizationUrl?: string }) =>
    new URL(value.authorizationUrl ?? '').searchParams.get('state') ?? '';

  it('finishes a sign-in whose browser could not reach this machine, exactly once', async () => {
    const f = fixture();
    const waiting = await f.run((service) => service.authorize(entry));
    await f.callbackWaiting.promise;
    const pasted = `http://127.0.0.1:12345/callback?code=synthetic-code&state=${stateOf(waiting)}`;

    const done = await f.run((service) => service.complete(entry, waiting.attemptId ?? '', pasted));

    expect(done).toMatchObject({ status: 'authorized', hasCredentials: true, mode: 'oauth' });
    expect(done.authorizationUrl).toBeUndefined();
    await expect(f.run((service) => service.headers(entry))).resolves.toMatchObject({
      authorization: 'Bearer rotated-access',
    });
    expect(f.closedCallbacks()).toBe(1);
    await expect(
      f.run((service) => service.complete(entry, waiting.attemptId ?? '', pasted))
    ).rejects.toMatchObject({ reason: 'cancelled' });
  });

  it('rejects a callback for another sign-in and keeps the attempt waiting', async () => {
    const f = fixture();
    const waiting = await f.run((service) => service.authorize(entry));
    await f.callbackWaiting.promise;

    await expect(
      f.run((service) =>
        service.complete(
          entry,
          waiting.attemptId ?? '',
          'http://127.0.0.1:12345/callback?code=synthetic-code&state=forged'
        )
      )
    ).rejects.toMatchObject({ reason: 'oauth_required' });
    await expect(
      f.run((service) => service.complete(entry, 'another-attempt', `state=${stateOf(waiting)}`))
    ).rejects.toMatchObject({ reason: 'cancelled' });
    await expect(f.run((service) => service.status(entry))).resolves.toMatchObject({
      status: 'waiting',
    });
    expect(f.records.size).toBe(0);

    const done = await f.run((service) =>
      service.complete(
        entry,
        waiting.attemptId ?? '',
        `?code=synthetic-code&state=${stateOf(waiting)}`
      )
    );
    expect(done.status).toBe('authorized');
  });

  it('ends the attempt when the pasted callback reports a declined consent', async () => {
    const f = fixture();
    const waiting = await f.run((service) => service.authorize(entry));
    await f.callbackWaiting.promise;

    const done = await f.run((service) =>
      service.complete(
        entry,
        waiting.attemptId ?? '',
        `http://127.0.0.1:12345/callback?error=access_denied&state=${stateOf(waiting)}`
      )
    );

    expect(done).toMatchObject({ status: 'error', hasCredentials: false });
    expect(f.records.size).toBe(0);
    expect(f.closedCallbacks()).toBe(1);
  });

  it('publishes credential-free readiness for the owner’s own requests', async () => {
    const f = fixture();
    const published: unknown[] = [];
    const facade = new McpAuthenticationLegacy({
      machineId: 'machine',
      workspaceId: 'workspace',
      userId: 'owner',
      store: f.store,
      io: f.io,
      now: () => 42,
      onReadiness: (serverId, readiness) => published.push({ serverId, readiness }),
    });
    const request = (
      action: 'status' | 'authorize' | 'complete',
      extra: { attemptId?: string; callbackUrl?: string } = {}
    ) =>
      facade.request({
        machineId: 'machine',
        workspaceId: 'workspace',
        method: 'mcp/authentication',
        params: { server: entry, requesterUserId: 'owner', action, ...extra },
      } as Parameters<McpAuthenticationLegacy['request']>[0]);

    await request('status');
    const waiting = await request('authorize');
    await f.callbackWaiting.promise;
    await request('complete', {
      attemptId: waiting.attemptId ?? '',
      callbackUrl: `?code=synthetic-code&state=${stateOf(waiting)}`,
    });
    await expect(
      facade.request({
        machineId: 'machine',
        workspaceId: 'workspace',
        method: 'mcp/authentication',
        params: { server: entry, requesterUserId: 'someone-else', action: 'status' },
      } as Parameters<McpAuthenticationLegacy['request']>[0])
    ).rejects.toThrow('account mismatch');

    expect(
      published.map((row) => (row as { readiness: { state: string } }).readiness.state)
    ).toEqual(['authorization_required', 'authorized']);
    expect(published[0]).toMatchObject({
      serverId: entry.id,
      readiness: { v: 1, observedAt: 42, fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/) },
    });
    const serialized = JSON.stringify(published);
    for (const secret of ['private-access', 'private-refresh', 'synthetic-code', 'issuer.example'])
      expect(serialized).not.toContain(secret);
    await facade.close();
  });

  it('persists local MCP credentials under <dataDir>/mcp-auth/<sha256(key)>.secret with owner-only permissions', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'lody-mcp-auth-store-'));
    try {
      const store = systemMcpCredentialStore(path.join(dataDir, 'mcp-auth'));
      const namespace = JSON.stringify(['mcp-host', 'ws-1', 'user-1']);
      const key = createHash('sha256')
        .update(JSON.stringify([namespace, 'docs-mcp']))
        .digest('hex');
      const expectedFileName = `${createHash('sha256').update(key, 'utf8').digest('hex')}.secret`;
      const expectedPath = path.join(dataDir, 'mcp-auth', expectedFileName);

      expect(await Effect.runPromise(store.read(key))).toBeUndefined();
      await Effect.runPromise(store.write(key, '{"mode":"manual","token":"first"}'));
      expect(await readFile(expectedPath, 'utf8')).toBe('{"mode":"manual","token":"first"}');
      expect(await Effect.runPromise(store.read(key))).toBe('{"mode":"manual","token":"first"}');

      if (process.platform !== 'win32') {
        expect((await stat(path.join(dataDir, 'mcp-auth'))).mode & 0o777).toBe(0o700);
        expect((await stat(expectedPath)).mode & 0o777).toBe(0o600);

        await chmod(expectedPath, 0o644);
        await expect(Effect.runPromise(store.read(key))).rejects.toThrow('storage_unavailable');
        await chmod(expectedPath, 0o600);
      }

      await Effect.runPromise(store.write(key, '{"mode":"manual","token":"second"}'));
      expect(await Effect.runPromise(store.read(key))).toBe('{"mode":"manual","token":"second"}');

      await rm(expectedPath);
      const decoy = path.join(dataDir, 'decoy.txt');
      await writeFile(decoy, 'decoy', { mode: 0o600 });
      await symlink(decoy, expectedPath);
      await expect(Effect.runPromise(store.read(key))).rejects.toThrow('storage_unavailable');
      await rm(expectedPath);

      await Effect.runPromise(store.write(key, '{"mode":"manual","token":"third"}'));
      await Effect.runPromise(store.remove(key));
      await Effect.runPromise(store.remove(key));
      expect(await Effect.runPromise(store.read(key))).toBeUndefined();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
