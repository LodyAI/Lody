import { z } from 'zod';
import type { MemoryAgent, MemoryAgentIntegration, MemoryAgentNotice } from '@lody/shared';
import type { MemoryAgentsSnapshot, MemoryProvider } from './memory-providers';
import {
  runPowercontext,
  runPowercontextSetup,
  type MemoryCommandRunner,
} from './memory-command-runner';

/**
 * Lody agentType -> PowerContext host. `hook` only where recall and capture ran
 * automatically under Lody itself. Codex needs its hooks trusted in Codex's own
 * TUI, Kimi needs POWERCONTEXT_KIMI_TOKEN in the agent's environment, and Lody's
 * Pi runs only the extensions selected in its provider, so those promise only the
 * tools. `claude-p` drives the user's own Claude Code and reads the same config.
 * Setup never creates a Scope and Lody has none to name, so Kimi resolves the
 * workspace binding, then the Server's default Scope.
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
  setup?: readonly string[];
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
    integration: 'mcp',
    aliases: ['kimi-code'],
    command: 'kimi_code',
    registration: 'plugin',
    setup: ['--workspace-scope'],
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
    integration: 'mcp',
    command: 'pi',
    registration: 'package',
  },
];
const HOSTS = POWERCONTEXT_AGENTS.map((entry) => entry.host);

/** Doctor's envelope, read by check name and status; check details are free text. */
const DoctorSchema = z.object({
  hosts: z.record(
    z.string(),
    z.object({ checks: z.record(z.string(), z.object({ status: z.string() })).optional() })
  ),
});
type DoctorChecks = Record<string, { status: string }>;

const passed = (checks: DoctorChecks | undefined, name: string) =>
  checks?.[name]?.status === 'ok' || checks?.[name]?.status === 'degraded';

export function createPowerContextMemoryProvider(
  run: MemoryCommandRunner = runPowercontext,
  runSetup: MemoryCommandRunner = runPowercontextSetup
): MemoryProvider {
  const resolve = (target: string) =>
    POWERCONTEXT_AGENTS.find((entry) => entry.id === target || entry.aliases?.includes(target));

  /** The newest doctor result per host, so the read after a probe costs no second run. */
  let checks = new Map<string, DoctorChecks | undefined>();
  let agentJob: { running: boolean; failed: boolean; agents?: MemoryAgent[] } | undefined;
  let lastAgents: MemoryAgent[] | undefined;

  /** Doctor exits 1 whenever any check fails, so only its envelope decides. */
  const doctor = async (hosts: readonly string[]) => {
    const result = await run(['doctor', ...hosts, '--json']);
    if (result.code === 'ENOENT') return undefined;
    const parsed = DoctorSchema.parse(JSON.parse(result.stdout));
    return new Map(hosts.map((host) => [host, parsed.hosts[host]?.checks]));
  };

  const toAgents = (notes: Map<string, MemoryAgentNotice>, mode?: 'connect' | 'disconnect') =>
    POWERCONTEXT_AGENTS.map((entry): MemoryAgent => {
      const row = checks.get(entry.host);
      const connected = passed(row, entry.registration);
      const note =
        mode !== undefined && (mode === 'connect') === connected
          ? undefined
          : notes.get(entry.host);
      const notice =
        note ?? (row?.[entry.command]?.status === 'failed' ? 'absent_on_machine' : undefined);
      return {
        id: entry.id,
        displayName: entry.displayName,
        integration: entry.integration,
        supported: true,
        connectable: passed(row, entry.command),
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
  const apply = async (targets: readonly string[], mode: 'connect' | 'disconnect') => {
    const notes = new Map<string, MemoryAgentNotice>();
    const attempted = new Set<string>();
    for (const target of targets) {
      const entry = resolve(target);
      if (!entry || attempted.has(entry.host)) continue;
      const row = checks.get(entry.host);
      if (!passed(row, entry.command) || (mode === 'connect') === passed(row, entry.registration))
        continue;
      attempted.add(entry.host);
      const result = await runSetup(
        mode === 'connect'
          ? ['setup', entry.host, '--json', ...(entry.setup ?? [])]
          : ['setup', entry.host, '--remove', '--json']
      );
      if (result.code === undefined) continue;
      const outdated =
        mode === 'disconnect' && result.code === 2 && /--remove/.test(result.stderr ?? '');
      notes.set(entry.host, outdated ? 'provider_outdated' : `${mode}_failed`);
    }
    const fresh = attempted.size ? await doctor([...attempted]) : undefined;
    for (const [host, row] of fresh ?? []) checks.set(host, row);
    return toAgents(notes, mode);
  };

  const agentsSnapshot = (): MemoryAgentsSnapshot => {
    if (!agentJob) return { job: { status: 'failed' } };
    const status = agentJob.running ? 'running' : agentJob.failed ? 'failed' : 'done';
    const agents = agentJob.agents ?? lastAgents;
    return { job: { status }, ...(agents ? { agents } : {}) };
  };

  /** A second click while a batch runs rejoins it. */
  const startAgentJob = (targets: readonly string[], mode: 'connect' | 'disconnect') => {
    if (agentJob?.running) return agentsSnapshot();
    const started: NonNullable<typeof agentJob> = { running: true, failed: false };
    agentJob = started;
    void apply(targets, mode)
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
    /** Kimi reports readiness as `server`; the other hosts report `server_liveness`. */
    async probe() {
      let fresh;
      try {
        fresh = await doctor(HOSTS);
      } catch {
        return 'error';
      }
      if (!fresh) return 'not_installed';
      checks = fresh;
      return [...fresh.values()].some(
        (row) => passed(row, 'server_liveness') || passed(row, 'server')
      )
        ? 'ready'
        : 'not_running';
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
    connect: async (targets) => startAgentJob(targets, 'connect'),
    disconnect: async (targets) => startAgentJob(targets, 'disconnect'),
    connectPoll: async () => agentsSnapshot(),
    /** Connections live in each agent's own configuration; nothing is injected. */
    environment: () => ({}),
  };
}
