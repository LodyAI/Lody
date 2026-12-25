import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineMutation, defineQuery } from '@lody/plugin-sdk';
import { defineMachinePlugin } from '@lody/plugin-sdk/machine';
import { DEFAULT_RUNTIME_ARTIFACTS_BASE_URL } from '@lody/platform';
import {
  InstaboxAdoptInputSchema,
  InstaboxAwakeResultSchema,
  InstaboxEmptyInputSchema,
  InstaboxInstallDaemonInputSchema,
  InstaboxInstallResultSchema,
  InstaboxProvisionInputSchema,
  InstaboxSandboxSchema,
  InstaboxStatusResultSchema,
  InstaboxTemplatesResultSchema,
  INSTABOX_DESCRIPTOR_IDS,
  type InstaboxSandbox,
  type InstaboxTemplate,
} from '@lody/shared/plugins/instabox';
import {
  InstaboxApiError,
  InstaboxClient,
  type InstaboxMachine,
  type InstaboxTemplate as RawInstaboxTemplate,
} from './instabox-client';

/**
 * The sandbox half of the `instabox` extension: it holds the API key, creates and
 * wakes InstaBox sandboxes, and starts the Lody daemon again when a wake could not
 * preserve the paused programs.
 *
 * The extension never owns the sandbox's Lody state: the daemon inside the sandbox
 * registers itself into the workspace like any other remote machine, and this side
 * only drives InstaBox's lifecycle API.
 *
 * Three decisions here are load-bearing:
 * - A wake on a running sandbox only records activity, so `ensureAwake` answers
 *   that case with a read (`GET /v1/machines/{id}`): the client calls it on every
 *   send, and waking or running `exec` would reset InstaBox's idle timer so the
 *   sandbox could never suspend.
 * - Plugin mutations share a 30s RPC deadline, so `provision`, `ensureAwake` and
 *   `installDaemon` keep waits bounded inside that budget and launch the Lody
 *   installer detached inside the sandbox instead of holding an `exec` open while
 *   downloading binaries.
 * - A `deleteAfterSeconds` bounds the sandbox lifetime so it cannot outlive the
 *   desktop that created it.
 */

const SANDBOX_STORAGE_KEY = 'sandbox';
const MUTATION_WAIT_BUDGET_MS = 18_000;
const INSTALL_WAIT_SECONDS = 15;
const BOOTSTRAP_RUNNING_MARKER = '__LODY_BOOTSTRAP_RUNNING__';

/** `lody-` plus six hex: allowed by InstaBox (`a-z0-9-`) and visible in both lists. */
function defaultSandboxName(): string {
  return 'lody-' + randomUUID().replaceAll('-', '').slice(0, 6);
}

/** Finds a sandbox by id or case-insensitive name, paging a bounded number of times. */
async function findSandboxIdByName(client: InstaboxClient, name: string): Promise<string | null> {
  const normalized = name.trim().toLowerCase();
  let cursor: string | undefined;
  for (let page = 0; page < 5; page += 1) {
    const listed = await client.listMachines({ limit: 50, ...(cursor ? { cursor } : {}) });
    const match = listed.machines.find(
      (candidate) =>
        candidate.id === name ||
        (candidate.name !== undefined && candidate.name.toLowerCase() === normalized)
    );
    if (match) return match.id;
    if (!listed.nextCursor) return null;
    cursor = listed.nextCursor;
  }
  return null;
}

function isNotFound(error: unknown): boolean {
  return error instanceof InstaboxApiError && error.status === 404;
}

function isWaitTimeout(error: unknown): boolean {
  return (
    error instanceof InstaboxApiError &&
    (error.code === 'operation_timeout' || error.code === 'machine_timeout')
  );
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

function normalizeAutoSuspendSeconds(seconds: number | undefined): number | undefined {
  if (seconds === undefined) return undefined;
  const rounded = Math.round(seconds / 60) * 60;
  return Math.min(1800, Math.max(300, rounded));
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
 * `GET /v1/templates` lists every historical version of each template with the
 * same `id`. Collapse to one creatable Linux entry per `id`, choosing `latest`
 * (or the last listed creatable version on older servers) and omitting templates
 * whose create request requires GPU or Mac lease parameters this plugin does not send.
 */
export function collapseTemplates(raw: readonly RawInstaboxTemplate[]): InstaboxTemplate[] {
  const grouped = new Map<string, RawInstaboxTemplate[]>();
  for (const entry of raw) {
    const bucket = grouped.get(entry.id);
    if (bucket) bucket.push(entry);
    else grouped.set(entry.id, [entry]);
  }
  const collapsed: InstaboxTemplate[] = [];
  for (const versions of grouped.values()) {
    const supported = versions.filter(
      (entry) =>
        entry.hidden !== true &&
        (entry.creatable ?? !entry.hidden) !== false &&
        entry.gpu !== true &&
        entry.minimumLease === undefined &&
        (entry.os ?? 'linux') === 'linux'
    );
    if (supported.length === 0) continue;
    const stable = supported.filter((entry) => entry.staged !== true);
    const pool = stable.length > 0 ? stable : supported;
    const chosen =
      pool.find((entry) => entry.latest === true) ??
      pool.find((entry) => entry.default === true) ??
      pool[pool.length - 1]!;
    const spec = chosen.defaultSpec ?? chosen.spec;
    collapsed.push({
      id: chosen.id,
      ...(chosen.version === undefined ? {} : { version: chosen.version }),
      ...(chosen.description === undefined ? {} : { description: chosen.description }),
      ...(chosen.default === undefined ? {} : { default: chosen.default }),
      creatable: true,
      ...(spec?.vcpus === undefined ? {} : { vcpus: spec.vcpus }),
      ...(spec?.memMiB === undefined ? {} : { memMib: spec.memMiB }),
    });
  }
  return collapsed;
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
    'LODY_BIN="$(command -v lody || true)"',
    'if [ -z "$LODY_BIN" ] && [ -x "$HOME/.lody/daemon-managed/service" ]; then LODY_BIN="$HOME/.lody/daemon-managed/service"; fi',
    'if [ -z "$LODY_BIN" ]; then echo "lody binary not found" >>"$HOME/.lody/extension-daemon.log"; exit 127; fi',
    'nohup "$LODY_BIN" daemon start >>"$HOME/.lody/extension-daemon.log" 2>&1 </dev/null &',
    'sleep 2',
    '"$LODY_BIN" daemon status >>"$HOME/.lody/extension-daemon.log" 2>&1 || true',
  ].join('\n');
}

function bootstrapPayload(
  config: InstaboxConfig,
  overrideToken?: string
): {
  cmd: string;
  envs?: Readonly<Record<string, string>>;
} {
  if (config.bootstrapCommand) return { cmd: config.bootstrapCommand };
  const installer = new URL('/install.sh', DEFAULT_RUNTIME_ARTIFACTS_BASE_URL).href;
  const token = overrideToken?.trim() || config.registrationToken;
  if (token) {
    return {
      cmd:
        'curl -fsSL ' +
        shellQuote(installer) +
        ' | sh -s -- --channel \'stable\' --auth "$LODY_BOOTSTRAP_AUTH"',
      envs: { LODY_BOOTSTRAP_AUTH: token },
    };
  }
  return {
    cmd: 'curl -fsSL ' + shellQuote(installer) + " | sh -s -- --channel 'stable'",
  };
}

/**
 * Launches bootstrap detached inside the sandbox so downloading and pairing the
 * Lody daemon never exceeds the plugin host's 30s mutation timeout. If a previous
 * bootstrap is still running, reattaches to its log instead of spawning a second
 * concurrent install.
 */
function detachedBootstrapCommand(
  innerCmd: string,
  waitSeconds: number,
  options: { attachOnly?: boolean } = {}
): string {
  const lines = [
    'mkdir -p "$HOME/.lody"',
    'LOG="$HOME/.lody/extension-bootstrap.log"',
    'EXIT_FILE="$HOME/.lody/extension-bootstrap.exit"',
    'PID_FILE="$HOME/.lody/extension-bootstrap.pid"',
  ];
  if (!options.attachOnly) {
    const runner =
      '( ' + innerCmd + ' ); rc=$?; printf "%s\\n" "$rc" > "$HOME/.lody/extension-bootstrap.exit"';
    lines.push(
      'if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE" 2>/dev/null)" 2>/dev/null; then',
      '  :',
      'else',
      '  rm -f "$EXIT_FILE"',
      `  nohup bash -lc ${shellQuote(runner)} >"$LOG" 2>&1 </dev/null &`,
      '  printf "%s\\n" "$!" > "$PID_FILE"',
      'fi'
    );
  }
  if (waitSeconds > 0) {
    lines.push(
      `i=0; while [ "$i" -lt ${waitSeconds} ] && [ ! -f "$EXIT_FILE" ] && [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE" 2>/dev/null)" 2>/dev/null; do sleep 1; i=$((i + 1)); done`,
      'if [ -f "$EXIT_FILE" ]; then',
      '  rc="$(cat "$EXIT_FILE" 2>/dev/null || echo 1)"',
      '  tail -c 2000 "$LOG" 2>/dev/null || true',
      '  exit "$rc"',
      'fi',
      'if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE" 2>/dev/null)" 2>/dev/null; then',
      `  printf '%s\\n' ${shellQuote(BOOTSTRAP_RUNNING_MARKER)}`,
      '  tail -c 2000 "$LOG" 2>/dev/null || true',
      '  exit 0',
      'fi',
      'tail -c 2000 "$LOG" 2>/dev/null || true',
      'exit 0'
    );
  }
  return lines.join('\n');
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

function isMachineReady(machine: InstaboxMachine): boolean {
  return (
    machine.state === 'running' &&
    machine.runtime?.hostUnreachable !== true &&
    machine.runtime?.ready !== false
  );
}

export const instaboxMachine = defineMachinePlugin((machine) => {
  const clientFor = (ctx: { config: Readonly<Record<string, unknown>>; signal?: AbortSignal }) =>
    new InstaboxClient({
      apiKey: requireApiKey(readConfig(ctx.config)),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });

  const invalidateStatus = (ctx: {
    invalidate?: (descriptor: ReturnType<typeof statusDescriptor>) => void;
  }) => {
    ctx.invalidate?.(statusDescriptor());
  };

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
    if (!config.apiKey) {
      return {
        configured: false,
        ...(config.templateId ? { configuredTemplateId: config.templateId } : {}),
        templates: [],
      };
    }
    const client = clientFor(ctx);
    const response = await client.listTemplates();
    return {
      configured: true,
      ...(config.templateId ? { configuredTemplateId: config.templateId } : {}),
      templates: collapseTemplates(response),
    };
  });

  machine.query(statusDescriptor(), async (ctx) => {
    const config = readConfig(ctx.config);
    const sandboxId = await readSandboxId(ctx);
    if (!config.apiKey || !sandboxId) return { configured: Boolean(config.apiKey), sandbox: null };
    const client = clientFor(ctx);
    const found = await client.getMachine(sandboxId).catch((error: unknown) => {
      if (isNotFound(error)) return null;
      throw error;
    });
    if (!found || found.state === 'deleted') {
      return { configured: true, sandbox: null };
    }
    return {
      configured: true,
      sandbox: toSandbox(found),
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
      const autoSuspendAfterSeconds = normalizeAutoSuspendSeconds(
        input.autoSuspendSeconds ?? config.autoSuspendSeconds
      );
      const created = await client.createMachine({
        ...((input.templateId ?? config.templateId)
          ? { templateId: input.templateId ?? config.templateId }
          : {}),
        name: input.name ?? defaultSandboxName(),
        ...(autoSuspendAfterSeconds ? { autoSuspendAfterSeconds } : {}),
        deleteAfterSeconds: Math.min(86_400, Math.max(60, Math.round(deleteAfterHours * 3600))),
        desiredState: 'running',
      });
      const sandboxId = created.machineId;
      if (!sandboxId) throw new Error('InstaBox did not return the new sandbox id');
      await ctx.storage.set(SANDBOX_STORAGE_KEY, { sandboxId });
      invalidateStatus(ctx);

      const startedAt = Date.now();
      const remainingMs = () => Math.max(1_000, MUTATION_WAIT_BUDGET_MS - (Date.now() - startedAt));
      let machineState: InstaboxMachine | null = created.machine ?? null;
      try {
        if (created.id && created.state !== 'succeeded' && created.succeeded !== true) {
          const settled = await client.waitOperation(created.id, { timeoutMs: remainingMs() });
          if (settled.machine) machineState = settled.machine;
        }
        if (!machineState || !isMachineReady(machineState)) {
          machineState = await client.waitRunning(sandboxId, { timeoutMs: remainingMs() });
        }
      } catch (error) {
        if (!isWaitTimeout(error)) throw error;
        machineState = await client.getMachine(sandboxId).catch(() => machineState);
      }

      if (machineState && isMachineReady(machineState)) {
        const payload = bootstrapPayload(config, input.registrationToken);
        await client.exec(sandboxId, {
          cmd: detachedBootstrapCommand(payload.cmd, 0),
          timeoutSeconds: 15,
          ...(payload.envs ? { envs: payload.envs } : {}),
        });
      }

      invalidateStatus(ctx);
      const finalMachine: InstaboxMachine = machineState ?? {
        id: sandboxId,
        state: 'creating',
      };
      return {
        configured: true,
        sandbox: toSandbox({ ...finalMachine, id: sandboxId }),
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
      if (isMachineReady(before)) {
        return { sandbox: toSandbox(before), daemonRestarted: false };
      }
      if (before.state === 'deleted' || before.state === 'deleting') {
        throw new Error('This InstaBox sandbox was deleted.');
      }

      let daemonRestarted = false;
      let opId: string | undefined;
      if (before.state === 'stopped' || before.state === 'error') {
        const op = await client.start(sandboxId);
        opId = op.state === 'succeeded' || op.succeeded === true ? undefined : op.id;
        daemonRestarted = true;
      } else if (before.state === 'suspended') {
        const op = await client.resume(sandboxId);
        opId = op.state === 'succeeded' || op.succeeded === true ? undefined : op.id;
      } else if (before.state === 'stopping' || before.state === 'suspending') {
        throw new Error(`InstaBox sandbox is currently ${before.state}; try again in a moment.`);
      }
      // `creating`, `starting`, `resuming`, or `running` with `ready: false`:
      // an operation is already bringing it up, so wait without issuing a conflicting call.

      const startedAt = Date.now();
      const remainingMs = () => Math.max(1_000, MUTATION_WAIT_BUDGET_MS - (Date.now() - startedAt));
      let running: InstaboxMachine | null = null;
      try {
        if (opId) {
          const settled = await client.waitOperation(opId, { timeoutMs: remainingMs() });
          if (settled.machine && isMachineReady(settled.machine)) running = settled.machine;
        }
        if (!running) {
          running = await client.waitRunning(sandboxId, { timeoutMs: remainingMs() });
        }
      } catch (error) {
        if (!isWaitTimeout(error)) throw error;
        const current = await client.getMachine(sandboxId);
        invalidateStatus(ctx);
        return { sandbox: toSandbox(current), daemonRestarted: false };
      }

      if (running.runtime?.processesPreserved === false) daemonRestarted = true;
      if (daemonRestarted) {
        await client.exec(sandboxId, { cmd: startDaemonCommand(config), timeoutSeconds: 15 });
      }
      invalidateStatus(ctx);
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
      const found = await client.getMachine(sandboxId);
      await ctx.storage.set(SANDBOX_STORAGE_KEY, { sandboxId: found.id });
      invalidateStatus(ctx);
      return { configured: true, sandbox: toSandbox(found) };
    }
  );

  machine.mutation(
    defineMutation('machine', INSTABOX_DESCRIPTOR_IDS.installDaemon, {
      input: InstaboxInstallDaemonInputSchema,
      output: InstaboxInstallResultSchema,
    }),
    async (ctx, input) => {
      const config = readConfig(ctx.config);
      const client = clientFor(ctx);
      const sandboxId = await readSandboxId(ctx);
      if (!sandboxId) throw new Error('No InstaBox sandbox yet: create or adopt one first.');
      const current = await client.getMachine(sandboxId);
      if (!isMachineReady(current)) {
        throw new Error('Wake the sandbox before installing the daemon');
      }
      const attachOnly = input.attachOnly === true;
      const payload = bootstrapPayload(config, input.registrationToken);
      const result = await client.exec(sandboxId, {
        cmd: detachedBootstrapCommand(payload.cmd, INSTALL_WAIT_SECONDS, { attachOnly }),
        timeoutSeconds: INSTALL_WAIT_SECONDS + 10,
        ...(!attachOnly && payload.envs ? { envs: payload.envs } : {}),
      });
      const combined = (result.stdout ?? '') + (result.stderr ?? '');
      if (combined.startsWith(BOOTSTRAP_RUNNING_MARKER)) {
        const partial = combined
          .slice(BOOTSTRAP_RUNNING_MARKER.length)
          .replace(/^\r?\n/u, '')
          .slice(-1800);
        const note =
          'Installing in the background (~/.lody/extension-bootstrap.log). Click again in a moment to check progress.';
        return {
          exitCode: null,
          output: partial ? `${partial}\n\n${note}` : note,
        };
      }
      return { exitCode: result.exitCode ?? null, output: combined.slice(-2000) };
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
      const before = await client.getMachine(sandboxId);
      if (before.state === 'suspended' || before.state === 'stopped') {
        return { configured: true, sandbox: toSandbox(before) };
      }
      await client.suspend(sandboxId);
      const after = await client.getMachine(sandboxId);
      invalidateStatus(ctx);
      return { configured: true, sandbox: toSandbox(after) };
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
      invalidateStatus(ctx);
      return { configured: true, sandbox: null };
    }
  );
});
