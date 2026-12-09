import { describe, expect, it } from 'vitest';
import type { MachinePluginRegistry } from '@lody/plugin-sdk/machine';
import { INSTABOX_DESCRIPTOR_IDS } from '@lody/shared/plugins/instabox';
import { instaboxMachine } from './machine';

/**
 * The wake decision is the part worth pinning: a sandbox whose paused programs
 * were not preserved has to start the Lody daemon again, while a running one only
 * records activity. Both run through the real adapter against a stubbed `fetch`,
 * so the assertion is on the request sequence the plugin actually issues.
 */

type Handler = (ctx: unknown, input: unknown) => Promise<unknown>;
type MachineBody = { body: unknown; status?: number };

function registerMachinePlugin() {
  const handlers = new Map<string, Handler>();
  const registry = {
    query: (descriptor: { id: string }, handler: Handler) => {
      handlers.set('query:' + descriptor.id, handler);
    },
    mutation: (descriptor: { id: string }, handler: Handler) => {
      handlers.set('mutation:' + descriptor.id, handler);
    },
    tool: () => {},
    attachmentSource: () => {},
    service: () => {},
    onUpgrade: () => {},
    onUninstall: () => {},
    onStart: () => {},
    events: { on: () => {} },
  } as unknown as MachinePluginRegistry;
  const cleanup = instaboxMachine.register(registry);
  if (typeof cleanup === 'function') cleanup();
  return handlers;
}

function context(config: Record<string, unknown>, sandboxId?: string) {
  const store = new Map<string, unknown>();
  if (sandboxId) store.set('sandbox', { sandboxId });
  return {
    config,
    storage: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => void store.set(key, value),
      delete: async (key: string) => void store.delete(key),
      update: async () => false,
    },
  };
}

function toResponse(entry: MachineBody): Response {
  const status = entry.status ?? 200;
  if (status === 204) return new Response(null, { status });
  return new Response(JSON.stringify(entry.body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function handlerFor(name: string): Handler {
  const handler = registerMachinePlugin().get('mutation:' + name);
  if (!handler) throw new Error(name + ' is not registered');
  return handler;
}

describe('instabox machine plugin', () => {
  it('starts the daemon again when a wake could not preserve the paused programs', async () => {
    const calls: string[] = [];
    let reads = 0;
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push(method + ' ' + url);
      if (url.endsWith('/v1/machines/sbx_1') && method === 'GET') {
        reads += 1;
        return toResponse({
          body:
            reads === 1
              ? { id: 'sbx_1', state: 'suspended', runtime: { processesPreserved: false } }
              : { id: 'sbx_1', state: 'running', runtime: { processesPreserved: false } },
        });
      }
      if (url.endsWith('/wake') && method === 'POST') {
        return toResponse({ body: { id: 'op_1', succeeded: true } });
      }
      if (url.endsWith('/exec') && method === 'POST') {
        return toResponse({ body: { exitCode: 0 } });
      }
      throw new Error('unexpected request ' + method + ' ' + url);
    };
    try {
      const result = (await handlerFor(INSTABOX_DESCRIPTOR_IDS.ensureAwake)(
        context({ apiKey: 'ibk_test' }, 'sbx_1'),
        {}
      )) as { daemonRestarted: boolean; sandbox: { state: string } };
      expect(result.daemonRestarted).toBe(true);
      expect(result.sandbox.state).toBe('running');
      expect(
        calls.filter((call) => call.startsWith('POST') && call.endsWith('/exec'))
      ).toHaveLength(1);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('leaves a running sandbox alone instead of resetting its idle timer', async () => {
    const calls: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push(method + ' ' + url);
      if (url.endsWith('/v1/machines/sbx_1') && method === 'GET') {
        return toResponse({
          body: { id: 'sbx_1', state: 'running', runtime: { processesPreserved: true } },
        });
      }
      throw new Error('unexpected request ' + method + ' ' + url);
    };
    try {
      const result = (await handlerFor(INSTABOX_DESCRIPTOR_IDS.ensureAwake)(
        context({ apiKey: 'ibk_test' }, 'sbx_1'),
        {}
      )) as { daemonRestarted: boolean };
      expect(result.daemonRestarted).toBe(false);
      // `wake` on a running sandbox only records activity; calling it per send would
      // keep the sandbox awake forever.
      expect(calls).toHaveLength(1);
      expect(calls[0]).toBe('GET https://api.instabox.sh/v1/machines/sbx_1');
    } finally {
      globalThis.fetch = original;
    }
  });
  it('takes over an existing sandbox by its name and remembers the id', async () => {
    const calls: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push(method + ' ' + url);
      if (url.includes('/v1/machines?') && method === 'GET') {
        return toResponse({
          body: {
            machines: [
              { id: 'sbx_other', name: 'brave-otter-4821', state: 'running' },
              { id: 'sbx_1', name: 'lody-a1b2c3', state: 'suspended' },
            ],
            nextCursor: null,
          },
        });
      }
      if (url.endsWith('/v1/machines/sbx_1') && method === 'GET') {
        return toResponse({ body: { id: 'sbx_1', name: 'lody-a1b2c3', state: 'suspended' } });
      }
      throw new Error('unexpected request ' + method + ' ' + url);
    };
    const store = new Map<string, unknown>();
    try {
      const result = (await handlerFor(INSTABOX_DESCRIPTOR_IDS.adopt)(
        {
          config: { apiKey: 'ibk_test' },
          storage: {
            get: async (key: string) => store.get(key),
            set: async (key: string, value: unknown) => void store.set(key, value),
            delete: async (key: string) => void store.delete(key),
            update: async () => false,
          },
        },
        { name: 'lody-a1b2c3' }
      )) as { sandbox: { sandboxId: string; name?: string } };
      expect(result.sandbox.sandboxId).toBe('sbx_1');
      expect(store.get('sandbox')).toEqual({ sandboxId: 'sbx_1' });
    } finally {
      globalThis.fetch = original;
    }
  });

  it('reports an unknown sandbox name instead of claiming one', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/v1/machines?') && (init?.method ?? 'GET') === 'GET') {
        return toResponse({ body: { machines: [], nextCursor: null } });
      }
      throw new Error('unexpected request to ' + url);
    };
    try {
      await expect(
        handlerFor(INSTABOX_DESCRIPTOR_IDS.adopt)(context({ apiKey: 'ibk_test' }), {
          name: 'nope',
        })
      ).rejects.toThrow(/Name a sandbox id or a sandbox name/u);
    } finally {
      globalThis.fetch = original;
    }
  });
  it('refuses to wake before a sandbox exists', async () => {
    await expect(
      handlerFor(INSTABOX_DESCRIPTOR_IDS.ensureAwake)(context({ apiKey: 'ibk_test' }), {})
    ).rejects.toThrow(/create one first/u);
  });

  it('starts a stopped sandbox and restarts its daemon', async () => {
    const calls: string[] = [];
    let reads = 0;
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push(method + ' ' + url);
      if (url.endsWith('/v1/machines/sbx_1') && method === 'GET') {
        reads += 1;
        return toResponse({
          body:
            reads === 1
              ? { id: 'sbx_1', state: 'stopped' }
              : { id: 'sbx_1', state: 'running', runtime: { processesPreserved: false } },
        });
      }
      if (url.endsWith('/start') && method === 'POST') {
        return toResponse({ body: { id: 'op_1', succeeded: true } });
      }
      if (url.endsWith('/exec') && method === 'POST') {
        return toResponse({ body: { exitCode: 0 } });
      }
      throw new Error('unexpected request ' + method + ' ' + url);
    };
    try {
      const result = (await handlerFor(INSTABOX_DESCRIPTOR_IDS.ensureAwake)(
        context({ apiKey: 'ibk_test' }, 'sbx_1'),
        {}
      )) as { daemonRestarted: boolean };
      expect(result.daemonRestarted).toBe(true);
      expect(calls.some((call) => call.endsWith('/start'))).toBe(true);
    } finally {
      globalThis.fetch = original;
    }
  });
});
