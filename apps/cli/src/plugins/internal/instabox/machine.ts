import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineMutation, defineQuery } from '@lody/plugin-sdk';
import { defineMachinePlugin } from '@lody/plugin-sdk/machine';
import { DEFAULT_RUNTIME_ARTIFACTS_BASE_URL } from '@lody/platform';
import {
  InstaboxAdoptInputSchema,
  InstaboxAwakeResultSchema,
  InstaboxEmptyInputSchema,
  InstaboxInstallResultSchema,
  InstaboxProvisionInputSchema,
  InstaboxSandboxSchema,
  InstaboxStatusResultSchema,
  InstaboxTemplatesResultSchema,
  INSTABOX_DESCRIPTOR_IDS,
  type InstaboxSandbox,
  type InstaboxTemplate,
} from '@lody/shared/plugins/instabox';
import { InstaboxApiError, InstaboxClient, type InstaboxMachine } from './instabox-client';

/**
 * The sandbox half of the `instabox` extension: it holds the API key, creates and
 * wakes InstaBox sandboxes, and starts the Lody daemon again when a wake could not
 * preserve the paused programs.
 *
 * The extension never owns the sandbox's Lody state: the daemon inside the sandbox
 * registers itself into the workspace like any other remote machine, and this side
 * only drives InstaBox's lifecycle API.
 */

const SANDBOX_STORAGE_KEY = 'sandbox';

/** `lody-` plus six hex: allowed by InstaBox (`a-z0-9-`) and visible in both lists. */
function defaultSandboxName(): string {
  return 'lody-' + randomUUID().replaceAll('-', '').slice(0, 6);
}

/** Finds a sandbox by the name/hostname the dashboard shows, paging a bounded number of times. */
async function findSandboxIdByName(client: InstaboxClient, name: string): Promise<string | null> {
  let cursor: string | undefined;
  for (let page = 0; page < 5; page += 1) {
    const listed = await client.listMachines({ limit: 50, ...(cursor ? { cursor } : {}) });
    const match = listed.machines.find((candidate) => candidate.name === name);
    if (match) return match.id;
    if (!listed.nextCursor) return null;
    cursor = listed.nextCursor;
  }
  return null;
}

function isNotFound(error: unknown): boolean {
  return error instanceof InstaboxApiError && error.status === 404;
}

type InstaboxConfig = {
  apiKey?: string;
  registrationToken?: string;
  templateId?: string;
  autoSuspendSeconds?: number;
  deleteAfterHours?: number;
  bootstrapCommand?: string;
  daemonStartCommand?: string;
};

function stringConfig(
  config: Readonly<Record<string, unknown>>,
  key: keyof InstaboxConfig
): string | undefined {
  const value = config[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function numberConfig(
  config: Readonly<Record<string, unknown>>,
  key: keyof InstaboxConfig
): number | undefined {
  const value = config[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readConfig(config: Readonly<Record<string, unknown>>): InstaboxConfig {
  return {
    apiKey: stringConfig(config, 'apiKey'),
    registrationToken: stringConfig(config, 'registrationToken'),
    templateId: stringConfig(config, 'templateId'),
    autoSuspendSeconds: numberConfig(config, 'autoSuspendSeconds'),
    deleteAfterHours: numberConfig(config, 'deleteAfterHours'),
    bootstrapCommand: stringConfig(config, 'bootstrapCommand'),
    daemonStartCommand: stringConfig(config, 'daemonStartCommand'),
  };
}

function requireApiKey(config: InstaboxConfig): string {
  if (!config.apiKey) throw new Error('Set the InstaBox API key in Settings → Extensions.');
  return config.apiKey;
}

function toSandbox(machine: InstaboxMachine): InstaboxSandbox {
  return InstaboxSandboxSchema.parse({
    sandboxId: machine.id,
    ...(machine.name === undefined ? {} : { name: machine.name }),
    state: machine.state,
    ...(machine.runtime?.ready === undefined ? {} : { ready: machine.runtime.ready }),
    ...(machine.runtime?.processesPreserved === undefined
      ? {}
      : { processesPreserved: machine.runtime.processesPreserved }),
    ...(machine.autoSuspendAfterSeconds === undefined
      ? {}
      : { autoSuspendSeconds: machine.autoSuspendAfterSeconds }),
    ...(machine.deleteAt === undefined ? {} : { deleteAt: machine.deleteAt }),
  });
}

/**
 * `bash -lc` through InstaBox's exec. The daemon is started in the background and
 * its output redirected: an exec returns when its command exits, so a daemon left
 * attached to exec's stdout would be broken the moment the request ends.
 */
function startDaemonCommand(config: InstaboxConfig): string {
  if (config.daemonStartCommand) return config.daemonStartCommand;
  return [
    'mkdir -p "$HOME/.lody"',
    'nohup lody daemon start >>"$HOME/.lody/extension-daemon.log" 2>&1 &',
    'sleep 2',
    'lody daemon status >>"$HOME/.lody/extension-daemon.log" 2>&1 || true',
  ].join('\n');
}

function bootstrapCommand(config: InstaboxConfig): string {
  if (config.bootstrapCommand) return config.bootstrapCommand;
  const installer = new URL('/install.sh', DEFAULT_RUNTIME_ARTIFACTS_BASE_URL).href;
  const auth = config.registrationToken ? ' --auth ' + shellQuote(config.registrationToken) : '';
  return 'curl -fsSL ' + shellQuote(installer) + " | sh -s -- --channel 'stable'" + auth;
}

/** POSIX single-quote escaping for a value interpolated into a shell command. */
function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function templatesDescriptor() {
  return defineQuery('machine', INSTABOX_DESCRIPTOR_IDS.templates, {
    input: InstaboxEmptyInputSchema,
    output: InstaboxTemplatesResultSchema,
  });
}

function statusDescriptor() {
  return defineQuery('machine', INSTABOX_DESCRIPTOR_IDS.status, {
    input: InstaboxEmptyInputSchema,
    output: InstaboxStatusResultSchema,
  });
}

export const instaboxMachine = defineMachinePlugin((machine) => {
  const clientFor = (ctx: { config: Readonly<Record<string, unknown>> }) =>
    new InstaboxClient({ apiKey: requireApiKey(readConfig(ctx.config)) });

  const readSandboxId = async (ctx: {
    storage: { get(key: string): Promise<unknown> };
  }): Promise<string | null> => {
    const stored = await ctx.storage.get(SANDBOX_STORAGE_KEY);
    if (stored && typeof stored === 'object' && 'sandboxId' in stored) {
      const sandboxId = (stored as { sandboxId?: unknown }).sandboxId;
      if (typeof sandboxId === 'string' && sandboxId) return sandboxId;
    }
    return null;
  };

  machine.query(templatesDescriptor(), async (ctx) => {
    const config = readConfig(ctx.config);
    if (!config.apiKey) return { configured: false, templates: [] };
    const client = clientFor(ctx);
    const response = await client.listTemplates();
    const templates: InstaboxTemplate[] = response.map((template) => ({
      id: template.id,
      ...(template.description === undefined ? {} : { description: template.description }),
      ...(template.default === undefined ? {} : { default: template.default }),
      ...(template.creatable === undefined ? {} : { creatable: template.creatable }),
      ...(template.hidden === undefined ? {} : { hidden: template.hidden }),
      ...(template.spec === undefined ? {} : { vcpus: template.spec.vcpus }),
      ...(template.spec === undefined ? {} : { memMib: template.spec.memMiB }),
    }));
    return { configured: true, templates };
  });

  machine.query(statusDescriptor(), async (ctx) => {
    const config = readConfig(ctx.config);
    const sandboxId = await readSandboxId(ctx);
    if (!config.apiKey || !sandboxId) return { configured: Boolean(config.apiKey), sandbox: null };
    const client = clientFor(ctx);
    const found = await client.getMachine(sandboxId).catch((error: unknown) => {
      // A deleted sandbox is a state the UI may show, not a failed query.
      if (isNotFound(error)) return null;
      throw error;
    });
    return {
      configured: true,
      sandbox: found ? toSandbox(found) : null,
    };
  });

  machine.mutation(
    defineMutation('machine', INSTABOX_DESCRIPTOR_IDS.provision, {
      input: InstaboxProvisionInputSchema,
      output: InstaboxStatusResultSchema,
    }),
    async (ctx, input) => {
      const config = readConfig(ctx.config);
      const client = clientFor(ctx);
      const deleteAfterHours = input.deleteAfterHours ?? config.deleteAfterHours ?? 12;
      const created = await client.createMachine({
        ...((input.templateId ?? config.templateId)
          ? { templateId: input.templateId ?? config.templateId }
          : {}),
        // The sandbox name becomes its hostname, and the Lody daemon registers
        // under its hostname: that string is how the client finds this sandbox's
        // Lody machine without guessing.
        name: input.name ?? defaultSandboxName(),
        ...((input.autoSuspendSeconds ?? config.autoSuspendSeconds)
          ? { autoSuspendAfterSeconds: input.autoSuspendSeconds ?? config.autoSuspendSeconds }
          : {}),
        // InstaBox deletes the sandbox by itself once this passes, so it cannot
        // outlive the desktop that owns it.
        deleteAfterSeconds: Math.min(86_400, Math.max(60, Math.round(deleteAfterHours * 3600))),
        desiredState: 'running',
      });
      const sandboxId = created.machineId;
      if (!sandboxId) throw new Error('InstaBox did not return the new sandbox id');
      await ctx.storage.set(SANDBOX_STORAGE_KEY, { sandboxId });
      if (created.id) await client.waitOperation(created.id);
      const running = await client.waitRunning(sandboxId);
      await client.exec(sandboxId, { cmd: bootstrapCommand(config), timeoutSeconds: 540 });
      return {
        configured: true,
        sandbox: toSandbox({ ...running, id: sandboxId }),
      } satisfies z.infer<typeof InstaboxStatusResultSchema>;
    }
  );

  machine.mutation(
    defineMutation('machine', INSTABOX_DESCRIPTOR_IDS.ensureAwake, {
      input: InstaboxEmptyInputSchema,
      output: InstaboxAwakeResultSchema,
    }),
    async (ctx) => {
      const config = readConfig(ctx.config);
      const client = clientFor(ctx);
      const sandboxId = await readSandboxId(ctx);
      if (!sandboxId) throw new Error('No InstaBox sandbox yet: create one first.');

      const before = await client.getMachine(sandboxId);
      let daemonRestarted = false;
      if (before.state === 'running') {
        // `wake` on a running sandbox only records activity. The client calls this
        // on every send, so doing that would reset InstaBox's idle timer forever and
        // the sandbox would never suspend. Answer the cheap question instead.
        return { sandbox: toSandbox(before), daemonRestarted: false };
      }
      if (before.state === 'deleted') throw new Error('This InstaBox sandbox was deleted.');
      if (before.state === 'stopped' || before.state === 'error') {
        await client.start(sandboxId);
        daemonRestarted = true;
      } else {
        await client.wake(sandboxId);
      }

      const running = await client.waitRunning(sandboxId);
      if (running.runtime?.processesPreserved === false) daemonRestarted = true;
      if (daemonRestarted) {
        await client.exec(sandboxId, { cmd: startDaemonCommand(config), timeoutSeconds: 300 });
      }
      return { sandbox: toSandbox(running), daemonRestarted };
    }
  );

  machine.mutation(
    defineMutation('machine', INSTABOX_DESCRIPTOR_IDS.adopt, {
      input: InstaboxAdoptInputSchema,
      output: InstaboxStatusResultSchema,
    }),
    async (ctx, input) => {
      const client = clientFor(ctx);
      let sandboxId: string | null = input.sandboxId ?? null;
      if (!sandboxId && input.name) {
        sandboxId = await findSandboxIdByName(client, input.name);
      }
      if (!sandboxId) throw new Error('Name a sandbox id or a sandbox name to adopt.');
      // Reading it back proves the key can reach this sandbox before anything
      // claims it; a wrong id must not become the stored sandbox.
      const found = await client.getMachine(sandboxId);
      await ctx.storage.set(SANDBOX_STORAGE_KEY, { sandboxId: found.id });
      return { configured: true, sandbox: toSandbox(found) };
    }
  );

  machine.mutation(
    defineMutation('machine', INSTABOX_DESCRIPTOR_IDS.installDaemon, {
      input: InstaboxEmptyInputSchema,
      output: InstaboxInstallResultSchema,
    }),
    async (ctx) => {
      const config = readConfig(ctx.config);
      const client = clientFor(ctx);
      const sandboxId = await readSandboxId(ctx);
      if (!sandboxId) throw new Error('No InstaBox sandbox yet: create or adopt one first.');
      const current = await client.getMachine(sandboxId);
      if (current.state !== 'running') {
        throw new Error('Wake the sandbox before installing the daemon');
      }
      const result = await client.exec(sandboxId, {
        cmd: bootstrapCommand(config),
        timeoutSeconds: 540,
      });
      const output = ((result.stdout ?? '') + (result.stderr ?? '')).slice(-2000);
      return { exitCode: result.exitCode ?? null, output };
    }
  );
  machine.mutation(
    defineMutation('machine', INSTABOX_DESCRIPTOR_IDS.sleep, {
      input: InstaboxEmptyInputSchema,
      output: InstaboxStatusResultSchema,
    }),
    async (ctx) => {
      const client = clientFor(ctx);
      const sandboxId = await readSandboxId(ctx);
      if (!sandboxId) throw new Error('No InstaBox sandbox yet: create one first.');
      await client.suspend(sandboxId);
      const machine = await client.getMachine(sandboxId);
      return { configured: true, sandbox: toSandbox(machine) };
    }
  );

  machine.mutation(
    defineMutation('machine', INSTABOX_DESCRIPTOR_IDS.destroy, {
      input: InstaboxEmptyInputSchema,
      output: InstaboxStatusResultSchema,
    }),
    async (ctx) => {
      const client = clientFor(ctx);
      const sandboxId = await readSandboxId(ctx);
      if (!sandboxId) return { configured: Boolean(readConfig(ctx.config).apiKey), sandbox: null };
      await client.deleteMachine(sandboxId).catch((error: unknown) => {
        if (isNotFound(error)) return null;
        throw error;
      });
      await ctx.storage.delete(SANDBOX_STORAGE_KEY);
      return { configured: true, sandbox: null };
    }
  );
});
