import { describe, expect, it } from 'vitest';
import type { MachinePluginRegistry } from '@lody/plugin-sdk/machine';
import { INSTABOX_DESCRIPTOR_IDS } from '@lody/shared/plugins/instabox';
import { instaboxMachine } from './machine';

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
  const invalidations: string[] = [];
  return {
    store,
    invalidations,
    ctx: {
      config,
      invalidate: (descriptor: { id: string }) => {
        invalidations.push(descriptor.id);
      },
      storage: {
        get: async (key: string) => store.get(key),
        set: async (key: string, value: unknown) => void store.set(key, value),
        delete: async (key: string) => void store.delete(key),
        update: async () => false,
      },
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

function mutationFor(name: string): Handler {
  const handler = registerMachinePlugin().get('mutation:' + name);
  if (!handler) throw new Error(name + ' is not registered');
  return handler;
}

function queryFor(name: string): Handler {
  const handler = registerMachinePlugin().get('query:' + name);
  if (!handler) throw new Error(name + ' is not registered');
  return handler;
}

describe('instabox machine plugin', () => {
  it('collapses per-version template entries into one creatable Linux entry per id', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/templates') && (init?.method ?? 'GET') === 'GET') {
        return toResponse({
          body: {
            templates: [
              { id: 'agent-browser', version: '2026-09-01.1', creatable: false },
              {
                id: 'agent-browser',
                version: '2026-10-15.4',
                creatable: true,
                latest: true,
                default: true,
                description: 'Browser and coding agents',
                defaultSpec: { vcpus: 4, memMiB: 8192 },
              },
              {
                id: 'agent-browser',
                version: '2026-10-20.1',
                creatable: true,
                staged: true,
              },
              { id: 'android', version: '2026-09-01.1', creatable: false },
              {
                id: 'android',
                version: '2026-10-10.1',
                creatable: true,
                latest: true,
                defaultSpec: { vcpus: 4, memMiB: 8192 },
              },
              { id: 'retired', version: '2026-01-01.1', hidden: true, creatable: false },
              { id: 'gpu', version: '2026-10-01.1', creatable: true, latest: true, gpu: true },
              {
                id: 'macos',
                version: '2026-10-01.1',
                creatable: true,
                latest: true,
                os: 'macos',
                minimumLease: { hours: 24 },
              },
            ],
          },
        });
      }
      throw new Error('unexpected request ' + url);
    };
    try {
      const { ctx } = context({ apiKey: 'ibk_test', templateId: 'android' });
      const result = (await queryFor(INSTABOX_DESCRIPTOR_IDS.templates)(ctx, {})) as {
        configured: boolean;
        configuredTemplateId?: string;
        templates: Array<{
          id: string;
          version?: string;
          default?: boolean;
          vcpus?: number;
          memMib?: number;
        }>;
      };
      expect(result.configured).toBe(true);
      expect(result.configuredTemplateId).toBe('android');
      expect(result.templates.map((item) => item.id)).toEqual(['agent-browser', 'android']);
      expect(result.templates[0]).toMatchObject({
        id: 'agent-browser',
        version: '2026-10-15.4',
        default: true,
        vcpus: 4,
        memMib: 8192,
      });
    } finally {
      globalThis.fetch = original;
    }
  });

  it('provisions a sandbox, settles on Operation.state, launches detached bootstrap, and invalidates status', async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      if (url.endsWith('/v1/machines') && method === 'POST') {
        return toResponse({
          status: 202,
          body: {
            id: 'op_create_1',
            machineId: 'm_0123456789abcdefghjkmnpqrs',
            type: 'create',
            state: 'queued',
            error: null,
          },
        });
      }
      if (url.endsWith('/v1/operations/op_create_1') && method === 'GET') {
        return toResponse({
          body: {
            id: 'op_create_1',
            machineId: 'm_0123456789abcdefghjkmnpqrs',
            type: 'create',
            state: 'succeeded',
            error: null,
            machine: {
              id: 'm_0123456789abcdefghjkmnpqrs',
              name: 'lody-abc123',
              state: 'running',
              runtime: { ready: true },
            },
          },
        });
      }
      if (url.endsWith('/v1/machines/m_0123456789abcdefghjkmnpqrs/exec') && method === 'POST') {
        return toResponse({ body: { exitCode: 0, stdout: '' } });
      }
      throw new Error('unexpected request ' + method + ' ' + url);
    };
    try {
      const env = context({
        apiKey: 'ibk_test',
        registrationToken: 'lody_pair_secret_token',
        templateId: 'agent-browser',
        autoSuspendSeconds: 1800,
      });
      const result = (await mutationFor(INSTABOX_DESCRIPTOR_IDS.provision)(env.ctx, {
        templateId: 'agent-browser',
      })) as { sandbox: { sandboxId: string; state: string } };
      expect(result.sandbox).toMatchObject({
        sandboxId: 'm_0123456789abcdefghjkmnpqrs',
        state: 'running',
      });
      expect(env.store.get('sandbox')).toEqual({ sandboxId: 'm_0123456789abcdefghjkmnpqrs' });
      expect(env.invalidations).toContain(INSTABOX_DESCRIPTOR_IDS.status);
      const execCall = calls.find((call) => call.url.endsWith('/exec'));
      expect(execCall).toBeDefined();
      const execBody = execCall!.body as {
        cmd: string;
        timeoutSeconds: number;
        envs?: Record<string, string>;
      };
      expect(execBody.timeoutSeconds).toBeLessThanOrEqual(15);
      expect(execBody.cmd).toContain('nohup bash -lc');
      expect(execBody.cmd).not.toContain('lody_pair_secret_token');
      expect(execBody.envs).toEqual({ LODY_BOOTSTRAP_AUTH: 'lody_pair_secret_token' });
    } finally {
      globalThis.fetch = original;
    }
  });

  it('resumes a suspended sandbox via /resume and restarts the daemon when processes were not preserved', async () => {
    const calls: string[] = [];
    let reads = 0;
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push(method + ' ' + url);
      if (url.endsWith('/v1/machines/m_1') && method === 'GET') {
        reads += 1;
        return toResponse({
          body:
            reads === 1
              ? { id: 'm_1', state: 'suspended', runtime: { processesPreserved: false } }
              : {
                  id: 'm_1',
                  state: 'running',
                  runtime: { ready: true, processesPreserved: false },
                },
        });
      }
      if (url.endsWith('/resume') && method === 'POST') {
        return toResponse({ status: 202, body: { id: 'op_1', state: 'succeeded', error: null } });
      }
      if (url.endsWith('/exec') && method === 'POST') {
        return toResponse({ body: { exitCode: 0 } });
      }
      throw new Error('unexpected request ' + method + ' ' + url);
    };
    try {
      const env = context({ apiKey: 'ibk_test' }, 'm_1');
      const result = (await mutationFor(INSTABOX_DESCRIPTOR_IDS.ensureAwake)(env.ctx, {})) as {
        daemonRestarted: boolean;
        sandbox: { state: string };
      };
      expect(result.daemonRestarted).toBe(true);
      expect(result.sandbox.state).toBe('running');
      expect(calls.some((call) => call.endsWith('/resume'))).toBe(true);
      expect(calls.some((call) => call.endsWith('/wake'))).toBe(false);
      expect(
        calls.filter((call) => call.startsWith('POST') && call.endsWith('/exec'))
      ).toHaveLength(1);
      expect(env.invalidations).toContain(INSTABOX_DESCRIPTOR_IDS.status);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('leaves a running ready sandbox alone instead of resetting its idle timer', async () => {
    const calls: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push(method + ' ' + url);
      if (url.endsWith('/v1/machines/m_1') && method === 'GET') {
        return toResponse({
          body: { id: 'm_1', state: 'running', runtime: { ready: true, processesPreserved: true } },
        });
      }
      throw new Error('unexpected request ' + method + ' ' + url);
    };
    try {
      const { ctx } = context({ apiKey: 'ibk_test' }, 'm_1');
      const result = (await mutationFor(INSTABOX_DESCRIPTOR_IDS.ensureAwake)(ctx, {})) as {
        daemonRestarted: boolean;
      };
      expect(result.daemonRestarted).toBe(false);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toBe('GET https://api.instabox.sh/v1/machines/m_1');
    } finally {
      globalThis.fetch = original;
    }
  });

  it('takes over an existing sandbox by case-insensitive name or m_ id and invalidates status', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/v1/machines?') && method === 'GET') {
        return toResponse({
          body: {
            machines: [
              { id: 'm_other', name: 'brave-otter-4821', state: 'running' },
              { id: 'm_target', name: 'lody-a1b2c3', state: 'suspended' },
            ],
            nextCursor: null,
          },
        });
      }
      if (url.endsWith('/v1/machines/m_target') && method === 'GET') {
        return toResponse({ body: { id: 'm_target', name: 'lody-a1b2c3', state: 'suspended' } });
      }
      throw new Error('unexpected request ' + method + ' ' + url);
    };
    try {
      const env = context({ apiKey: 'ibk_test' });
      const result = (await mutationFor(INSTABOX_DESCRIPTOR_IDS.adopt)(env.ctx, {
        name: 'LODY-A1B2C3',
      })) as { sandbox: { sandboxId: string; name?: string } };
      expect(result.sandbox.sandboxId).toBe('m_target');
      expect(env.store.get('sandbox')).toEqual({ sandboxId: 'm_target' });
      expect(env.invalidations).toContain(INSTABOX_DESCRIPTOR_IDS.status);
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
      const { ctx } = context({ apiKey: 'ibk_test' });
      await expect(
        mutationFor(INSTABOX_DESCRIPTOR_IDS.adopt)(ctx, { name: 'nope' })
      ).rejects.toThrow(/Name a sandbox id or a sandbox name/u);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('refuses to wake before a sandbox exists', async () => {
    const { ctx } = context({ apiKey: 'ibk_test' });
    await expect(mutationFor(INSTABOX_DESCRIPTOR_IDS.ensureAwake)(ctx, {})).rejects.toThrow(
      /create one first/u
    );
  });

  it('starts a stopped sandbox and restarts its daemon', async () => {
    const calls: string[] = [];
    let reads = 0;
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push(method + ' ' + url);
      if (url.endsWith('/v1/machines/m_1') && method === 'GET') {
        reads += 1;
        return toResponse({
          body:
            reads === 1
              ? { id: 'm_1', state: 'stopped' }
              : {
                  id: 'm_1',
                  state: 'running',
                  runtime: { ready: true, processesPreserved: false },
                },
        });
      }
      if (url.endsWith('/start') && method === 'POST') {
        return toResponse({ status: 202, body: { id: 'op_1', state: 'succeeded', error: null } });
      }
      if (url.endsWith('/exec') && method === 'POST') {
        return toResponse({ body: { exitCode: 0 } });
      }
      throw new Error('unexpected request ' + method + ' ' + url);
    };
    try {
      const { ctx } = context({ apiKey: 'ibk_test' }, 'm_1');
      const result = (await mutationFor(INSTABOX_DESCRIPTOR_IDS.ensureAwake)(ctx, {})) as {
        daemonRestarted: boolean;
      };
      expect(result.daemonRestarted).toBe(true);
      expect(calls.some((call) => call.endsWith('/start'))).toBe(true);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('reports detached installDaemon progress cleanly without exceeding the mutation deadline', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/v1/machines/m_1') && method === 'GET') {
        return toResponse({ body: { id: 'm_1', state: 'running', runtime: { ready: true } } });
      }
      if (url.endsWith('/v1/machines/m_1/exec') && method === 'POST') {
        return toResponse({
          body: {
            exitCode: 0,
            stdout: '__LODY_BOOTSTRAP_RUNNING__\nDownloading Lody 0.1.1 for linux-x64...\n',
          },
        });
      }
      throw new Error('unexpected request ' + method + ' ' + url);
    };
    try {
      const { ctx } = context({ apiKey: 'ibk_test' }, 'm_1');
      const result = (await mutationFor(INSTABOX_DESCRIPTOR_IDS.installDaemon)(ctx, {})) as {
        exitCode: number | null;
        output: string;
      };
      expect(result.exitCode).toBeNull();
      expect(result.output).toContain('Downloading Lody 0.1.1');
      expect(result.output).toContain('Installing in the background');
    } finally {
      globalThis.fetch = original;
    }
  });

  it('passes an ephemeral registrationToken from provision and installDaemon input without requiring stored config', async () => {
    const execBodies: Array<{ cmd: string; envs?: Record<string, string> }> = [];
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (url.endsWith('/v1/machines') && method === 'POST') {
        return toResponse({
          status: 202,
          body: {
            id: 'op_create_ephemeral',
            machineId: 'm_ephemeral',
            type: 'create',
            state: 'succeeded',
            error: null,
            machine: {
              id: 'm_ephemeral',
              name: 'lody-eph123',
              state: 'running',
              runtime: { ready: true },
            },
          },
        });
      }
      if (url.endsWith('/v1/machines/m_ephemeral') && method === 'GET') {
        return toResponse({
          body: {
            id: 'm_ephemeral',
            name: 'lody-eph123',
            state: 'running',
            runtime: { ready: true },
          },
        });
      }
      if (url.endsWith('/v1/machines/m_ephemeral/exec') && method === 'POST') {
        execBodies.push(body as { cmd: string; envs?: Record<string, string> });
        return toResponse({ body: { exitCode: 0, stdout: 'Daemon connected.' } });
      }
      throw new Error('unexpected request ' + method + ' ' + url);
    };
    try {
      const env = context({ apiKey: 'ibk_test' });
      await mutationFor(INSTABOX_DESCRIPTOR_IDS.provision)(env.ctx, {
        templateId: 'agent-browser',
        registrationToken: 'lody_pair_ephemeral_create',
      });
      await mutationFor(INSTABOX_DESCRIPTOR_IDS.installDaemon)(env.ctx, {
        registrationToken: 'lody_pair_ephemeral_reinstall',
      });
      expect(execBodies).toHaveLength(2);
      expect(execBodies[0]!.envs).toEqual({ LODY_BOOTSTRAP_AUTH: 'lody_pair_ephemeral_create' });
      expect(execBodies[0]!.cmd).toContain('--auth "$LODY_BOOTSTRAP_AUTH"');
      expect(execBodies[1]!.envs).toEqual({
        LODY_BOOTSTRAP_AUTH: 'lody_pair_ephemeral_reinstall',
      });
    } finally {
      globalThis.fetch = original;
    }
  });

  it('inspects bootstrap output in attachOnly mode without starting a second install', async () => {
    const execBodies: Array<{ cmd: string }> = [];
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (url.endsWith('/v1/machines/m_1') && method === 'GET') {
        return toResponse({ body: { id: 'm_1', state: 'running', runtime: { ready: true } } });
      }
      if (url.endsWith('/v1/machines/m_1/exec') && method === 'POST') {
        execBodies.push(body as { cmd: string });
        return toResponse({ body: { exitCode: 1, stdout: 'Installed, but sign-in failed' } });
      }
      throw new Error('unexpected request ' + method + ' ' + url);
    };
    try {
      const { ctx } = context({ apiKey: 'ibk_test' }, 'm_1');
      const result = (await mutationFor(INSTABOX_DESCRIPTOR_IDS.installDaemon)(ctx, {
        attachOnly: true,
      })) as { exitCode: number | null; output: string };
      expect(result.exitCode).toBe(1);
      expect(result.output).toContain('sign-in failed');
      expect(execBodies).toHaveLength(1);
      expect(execBodies[0]!.cmd).not.toContain('nohup bash -lc');
    } finally {
      globalThis.fetch = original;
    }
  });

  it('treats a deleted sandbox as cleared in status queries', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async (input) => {
      if (String(input).endsWith('/v1/machines/m_deleted')) {
        return toResponse({ body: { id: 'm_deleted', state: 'deleted' } });
      }
      throw new Error('unexpected request ' + String(input));
    };
    try {
      const { ctx } = context({ apiKey: 'ibk_test' }, 'm_deleted');
      const result = (await queryFor(INSTABOX_DESCRIPTOR_IDS.status)(ctx, {})) as {
        configured: boolean;
        sandbox: unknown;
      };
      expect(result).toEqual({ configured: true, sandbox: null });
    } finally {
      globalThis.fetch = original;
    }
  });
});
