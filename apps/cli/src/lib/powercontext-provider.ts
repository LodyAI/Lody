import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { MemoryAgent, MemoryAgentIntegration, MemoryAgentNotice } from '@lody/shared';
import type { MemoryAgentsSnapshot, MemoryProvider, MemoryProviderHost } from './memory-providers';
import {
  runPowercontext,
  runPowercontextSetup,
  type MemoryCommandRunner,
} from './memory-command-runner';

/**
 * Lody agentType -> PowerContext host. `hook` where the provider runs on every
 * turn under Lody: Kimi's hooks and its MCP entry share POWERCONTEXT_KIMI_TOKEN,
 * which Lody passes on from the login shell, and Pi's tools are native ones its
 * extension registers. Codex runs its hooks only once trusted in Codex's own
 * TUI, so it promises only the tools. `claude-p` drives the user's own Claude
 * Code and reads the same config.
 */
const POWERCONTEXT_AGENTS: readonly {
  id: string;
  displayName: string;
  host: string;
  integration: MemoryAgentIntegration;
  aliases?: readonly string[];
  /** Doctor's check for the host's own command; without it setup cannot register. */
  command: string;
  /** Doctor's check for what setup registered in the host. */
  registration: string;
  /**
   * Setup arguments for when this check failed, i.e. nothing is saved yet.
   * Kimi's setup refuses to run without a Scope and Lody has none to name, so a
   * first setup resolves the workspace binding, then the Server's default
   * Scope; a later one keeps the choice the user saved.
   */
  unsaved?: { check: string; args: readonly string[] };
  /** Shown on a connected row while nothing more pressing is. */
  reminder?: MemoryAgentNotice;
  /**
   * Lody hands the agent each extension its settings select by path, and Pi
   * refuses to start with one that no longer exists, so removing the host
   * unselects the extensions the removal deleted.
   */
  selectedExtensions?: true;
}[] = [
  {
    id: 'claude',
    displayName: 'Claude Code',
    host: 'claude-code',
    integration: 'hook',
    aliases: ['claude-p'],
    command: 'claude_code',
    registration: 'plugin',
  },
  {
    id: 'codex',
    displayName: 'Codex',
    host: 'codex',
    integration: 'mcp',
    command: 'codex',
    registration: 'plugin',
  },
  {
    id: 'kimi',
    displayName: 'Kimi Code',
    host: 'kimi-code',
    integration: 'hook',
    aliases: ['kimi-code'],
    command: 'kimi_code',
    registration: 'plugin',
    unsaved: { check: 'configuration', args: ['--workspace-scope'] },
  },
  {
    id: 'opencode',
    displayName: 'OpenCode',
    host: 'opencode',
    integration: 'hook',
    command: 'opencode',
    registration: 'plugin',
  },
  {
    id: 'pi',
    displayName: 'Pi',
    host: 'pi',
    integration: 'hook',
    command: 'pi',
    registration: 'package',
    /** Lody's Pi loads only the extensions selected in that agent's settings. */
    reminder: 'select_extension',
    selectedExtensions: true,
  },
];
const HOSTS = POWERCONTEXT_AGENTS.map((entry) => entry.host);

/**
 * Doctor's envelope, read by check name and status; check details are free
 * text. A host's own `status` is `failed` when any of its checks failed.
 */
const DoctorSchema = z.object({
  hosts: z.record(
    z.string(),
    z.object({
      status: z.string().optional(),
      checks: z.record(z.string(), z.object({ status: z.string() })).optional(),
    })
  ),
});
type DoctorRow = z.infer<typeof DoctorSchema>['hosts'][string] | undefined;
type DoctorChecks = NonNullable<DoctorRow>['checks'];
type Readiness = Awaited<ReturnType<MemoryProvider['probe']>>;
/**
 * A five-host doctor took 19s offline, nearly all of it OpenCode's activation
 * probe, and the panel asks again every 30s and on every focus. A state that is
 * not ready yet is read again sooner, so a Server just started shows up.
 */
const READY_TTL_MS = 5 * 60_000;
const UNREADY_TTL_MS = 60_000;

const passed = (checks: DoctorChecks | undefined, name: string) =>
  checks?.[name]?.status === 'ok' || checks?.[name]?.status === 'degraded';

/** Resolved as Lody's Pi adapter resolves a selection, with `~` for the home directory. */
const extensionExists = (selection: string) => {
  const path = selection.trim();
  return existsSync(
    path === '~' ? homedir() : /^~[/\\]/.test(path) ? join(homedir(), path.slice(2)) : path
  );
};

export function createPowerContextMemoryProvider(
  run: MemoryCommandRunner = runPowercontext,
  runSetup: MemoryCommandRunner = runPowercontextSetup
): MemoryProvider {
  const resolve = (target: string) =>
    POWERCONTEXT_AGENTS.find((entry) => entry.id === target || entry.aliases?.includes(target));

  /** The newest doctor row per host; a job refreshes only the hosts it touched. */
  let rows = new Map<string, DoctorRow>();
  let cached: { at: number; status: Readiness } | undefined;
  /** One read at a time: focus, interval and click reads share it. */
  let reading: Promise<Readiness> | undefined;
  /** Hosts a job re-read while the shared read was out; its older rows lose. */
  const rereadDuring = new Set<string>();
  let agentJob: { running: boolean; failed: boolean; agents?: MemoryAgent[] } | undefined;
  let lastAgents: MemoryAgent[] | undefined;

  /** Doctor exits 1 whenever any check fails, so only its envelope decides. */
  const doctor = async (hosts: readonly string[]) => {
    const result = await run(['doctor', ...hosts, '--json']);
    if (result.code === 'ENOENT') return undefined;
    const parsed = DoctorSchema.parse(JSON.parse(result.stdout));
    return new Map(hosts.map((host): [string, DoctorRow] => [host, parsed.hosts[host]]));
  };

  const read = async (): Promise<Readiness> => {
    rereadDuring.clear();
    let fresh;
    try {
      fresh = await doctor(HOSTS);
    } catch {
      return 'error';
    }
    if (!fresh) return 'not_installed';
    for (const [host, row] of fresh) if (!rereadDuring.has(host)) rows.set(host, row);
    return [...fresh.values()].some(
      (row) => passed(row?.checks, 'server_liveness') || passed(row?.checks, 'server')
    )
      ? 'ready'
      : 'not_running';
  };

  const toAgents = (notes: Map<string, MemoryAgentNotice>, mode?: 'connect' | 'disconnect') =>
    POWERCONTEXT_AGENTS.map((entry): MemoryAgent => {
      const row = rows.get(entry.host);
      const connected = passed(row?.checks, entry.registration);
      const note =
        mode !== undefined && (mode === 'connect') === connected
          ? undefined
          : notes.get(entry.host);
      /** The job's own outcome first, then what blocks the row, then its health. */
      const notice =
        note ??
        (row?.checks?.[entry.command]?.status === 'failed'
          ? 'absent_on_machine'
          : !connected
            ? undefined
            : row?.status === 'failed'
              ? 'check_failed'
              : entry.reminder);
      return {
        id: entry.id,
        displayName: entry.displayName,
        integration: entry.integration,
        supported: true,
        connectable: passed(row?.checks, entry.command),
        connected,
        ...(entry.aliases ? { aliases: [...entry.aliases] } : {}),
        ...(notice ? { notice } : {}),
      };
    });

  /**
   * Serial, one host per call, skipping a host already in the asked-for state;
   * only the hosts it touched are read again. A PowerContext from before
   * `setup --remove` rejects that option as a usage error (exit 2).
   */
  const apply = async (
    targets: readonly string[],
    mode: 'connect' | 'disconnect',
    host: MemoryProviderHost | undefined
  ) => {
    const notes = new Map<string, MemoryAgentNotice>();
    const attempted = new Set<string>();
    for (const target of targets) {
      const entry = resolve(target);
      if (!entry || attempted.has(entry.host)) continue;
      let checks = rows.get(entry.host)?.checks;
      const unsavedIn = (current: DoctorChecks | undefined) =>
        mode === 'connect' &&
        entry.unsaved !== undefined &&
        current?.[entry.unsaved.check]?.status === 'failed';
      if (unsavedIn(checks)) {
        /** The cache may predate a choice saved in a terminal, which the flag would replace. */
        let row;
        try {
          row = (await doctor([entry.host]))?.get(entry.host);
        } catch {
          notes.set(entry.host, 'connect_failed');
          continue;
        }
        rows.set(entry.host, row);
        rereadDuring.add(entry.host);
        checks = row?.checks;
      }
      if (
        !passed(checks, entry.command) ||
        (mode === 'connect') === passed(checks, entry.registration)
      )
        continue;
      attempted.add(entry.host);
      const unsaved = unsavedIn(checks);
      const selected =
        mode === 'disconnect' && entry.selectedExtensions && host
          ? (await host.piExtensionSelections()).filter(extensionExists)
          : [];
      const result = await runSetup(
        mode === 'connect'
          ? ['setup', entry.host, '--json', ...(unsaved ? (entry.unsaved?.args ?? []) : [])]
          : ['setup', entry.host, '--remove', '--json']
      );
      /** A removal can fail after deleting the extension, and Pi refuses to start with a path that is gone. */
      const removed = selected.filter((path) => !extensionExists(path));
      if (removed.length && host) {
        try {
          await host.unselectPiExtensions(removed);
        } catch (error) {
          /** The host changed; the cached rows must not outlive the failed job. */
          cached = undefined;
          throw error;
        }
      }
      if (result.code === undefined) continue;
      const outdated =
        mode === 'disconnect' &&
        result.code === 2 &&
        /No such option: --remove\b/.test(result.stderr ?? '');
      notes.set(entry.host, outdated ? 'provider_outdated' : `${mode}_failed`);
    }
    /** Setup may have changed these hosts, so an unread result must not stay cached. */
    let fresh;
    try {
      fresh = attempted.size ? await doctor([...attempted]) : undefined;
    } catch (error) {
      cached = undefined;
      throw error;
    }
    if (attempted.size && !fresh) cached = undefined;
    for (const [host, row] of fresh ?? []) {
      rows.set(host, row);
      rereadDuring.add(host);
    }
    return toAgents(notes, mode);
  };

  const agentsSnapshot = (): MemoryAgentsSnapshot => {
    if (!agentJob) return { job: { status: 'failed' } };
    const status = agentJob.running ? 'running' : agentJob.failed ? 'failed' : 'done';
    const agents = agentJob.agents ?? lastAgents;
    return { job: { status }, ...(agents ? { agents } : {}) };
  };

  /** A second click while a batch runs rejoins it. */
  const startAgentJob = (
    targets: readonly string[],
    mode: 'connect' | 'disconnect',
    host: MemoryProviderHost | undefined
  ) => {
    if (agentJob?.running) return agentsSnapshot();
    const started: NonNullable<typeof agentJob> = { running: true, failed: false };
    agentJob = started;
    void apply(targets, mode, host)
      .then(
        (agents) => {
          started.agents = agents;
          lastAgents = agents;
        },
        () => {
          started.failed = true;
        }
      )
      .finally(() => {
        started.running = false;
      });
    return agentsSnapshot();
  };

  return {
    id: 'powercontext',
    /**
     * Cached, so the gate before a job reuses the last readiness; a Server that
     * died since then fails the setup visibly instead. An explicit refresh asks
     * with `fresh` and skips the cache, still sharing a read already running.
     * Kimi reports readiness as `server`, the other hosts as `server_liveness`.
     */
    async probe(options) {
      const now = Date.now();
      const ttl = cached?.status === 'ready' ? READY_TTL_MS : UNREADY_TTL_MS;
      if (!options?.fresh && cached && now - cached.at < ttl) return cached.status;
      reading ??= read()
        .then((status) => {
          /** A missing CLI answers at once, and installing it is usually followed by a focus. */
          cached = status === 'not_installed' ? undefined : { at: now, status };
          return status;
        })
        .finally(() => {
          reading = undefined;
        });
      return reading;
    },
    /** PowerContext keeps memory per Scope on its own Server; Lody picks no identity. */
    list: async () => [],
    create: async () => {
      throw new Error('PowerContext memories are created in PowerContext, not in Lody.');
    },
    update: async () => {
      throw new Error('PowerContext memories are edited in PowerContext, not in Lody.');
    },
    agents: async () => {
      lastAgents = toAgents(new Map());
      return lastAgents;
    },
    connect: async (targets, host) => startAgentJob(targets, 'connect', host),
    disconnect: async (targets, host) => startAgentJob(targets, 'disconnect', host),
    connectPoll: async () => agentsSnapshot(),
    /** Connections live in each agent's own configuration; nothing is injected. */
    environment: () => ({}),
  };
}
