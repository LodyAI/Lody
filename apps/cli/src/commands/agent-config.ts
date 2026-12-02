import { Command } from 'commander';
import { createHash } from 'node:crypto';
import { fileLocksLegacy } from '@/utils/file-lock';
import {
  assertMagpieImportMachine,
  importMagpieProviders,
  resolveMagpieImport,
} from './magpie-import';
import { discoveryListCommand, discoveryGetCommand } from './discovery';
import { promises as fs } from 'node:fs';
import { v4 as uuidV4 } from 'uuid';
import { z } from 'zod';
import {
  MachineAcpCapabilitiesRefreshResponseSchema,
  getMachineFlockDocId,
  getServerNow,
  isMachineDocRoomId,
  machineSupportsCustomLaunchCommand,
  negotiatedAcpCapabilitiesRefreshForce,
  parseCustomAcpCommandLine,
  type AgentConfigCliType,
  type AgentConfigId,
  type AgentConfigMeta,
  type BuiltinRuntimeOverrides,
  type CustomAcpLaunchSpec,
  type TitleGenerationConfig,
  type LocalSessionControlResponse,
  type MachineId,
  type MachineMeta,
  type WorkspaceId,
} from '@lody/shared';
import {
  dispatchLocalControl,
  ensureWorkspaceMetaSynced,
  getAuthContextOrThrow,
  listAliveDocMetas,
  normalizeCliValue,
  printJson,
  resolveStructuredOutputMode,
  resolveWorkspaceOrThrow,
  runOneShotCommand,
  withWorkspaceManager,
  type CommonCommandOptions,
} from '@/lib/command-runtime';
import { toAgentConfigOutput, type AgentConfigOutput } from './agent-config-output';
import { readMachinePresence } from './session-machine-presence';
import { renderTerminalTable } from '@/lib/terminal-table';
import { formatErrorMessage } from '@/utils/format-error';
import {
  deleteMachineAgentConfig,
  listMergedAgentConfigs,
  upsertMachineAgentConfig,
} from '@/lib/agent-config-machine-flock';

type AgentConfigCommandOptions = CommonCommandOptions;
type AgentConfigShowOptions = AgentConfigCommandOptions & { showSecrets?: boolean };

type AgentConfigCreateOptions = AgentConfigCommandOptions & {
  name?: string;
  description?: string;
  agentType: string;
  machine?: string;
  launchCommand?: string;
  env?: string[];
  envFile?: string;
  prompt?: string;
  promptFile?: string;
  titleConfigOption?: string[];
};

type AgentConfigUpdateOptions = AgentConfigCommandOptions & {
  name?: string;
  description?: string;
  launchCommand?: string;
  clearLaunchCommand?: boolean;
  env?: string[];
  envFile?: string;
  unsetEnv?: string[];
  prompt?: string;
  promptFile?: string;
  titleConfigOption?: string[];
  clearTitleGeneration?: boolean;
};

type AgentConfigRefreshOptions = CommonCommandOptions & {
  machine?: string;
};

export function sortAgentConfigs(configs: AgentConfigMeta[]): AgentConfigMeta[] {
  return [...configs].sort((left, right) => {
    const nameCompare = left.name.localeCompare(right.name);
    if (nameCompare !== 0) {
      return nameCompare;
    }
    return left.id.localeCompare(right.id);
  });
}

function formatAgentConfigCandidates(configs: AgentConfigMeta[]): string {
  return sortAgentConfigs(configs)
    .map((config) => `${config.name} (${config.id})`)
    .join(', ');
}

function selectUniqueByIdOrName<T extends { id: string; name: string }>(
  entries: T[],
  selector: string,
  options: {
    label: string;
    candidates: string;
  }
): T {
  const normalizedSelector = normalizeCliValue(selector);
  if (!normalizedSelector) {
    throw new Error(`Missing ${options.label} selector.`);
  }

  const idMatch = entries.find((entry) => entry.id === normalizedSelector);
  if (idMatch) {
    return idMatch;
  }

  const nameMatches = entries.filter(
    (entry) => normalizeCliValue(entry.name) === normalizedSelector
  );
  if (nameMatches.length === 1) {
    return nameMatches[0]!;
  }
  if (nameMatches.length > 1) {
    throw new Error(
      `${options.label} selector is ambiguous: ${normalizedSelector}. Use an id instead. Candidates: ${options.candidates}`
    );
  }

  throw new Error(
    `${options.label} not found: ${normalizedSelector}. Candidates: ${options.candidates}`
  );
}

export function resolveAgentConfigSelector(
  configs: AgentConfigMeta[],
  options: {
    selector?: string;
    envSelector?: string;
  } = {}
): AgentConfigMeta {
  const selector = normalizeCliValue(options.selector) ?? normalizeCliValue(options.envSelector);
  if (selector) {
    return selectUniqueByIdOrName(configs, selector, {
      label: 'Agent config',
      candidates: formatAgentConfigCandidates(configs),
    });
  }

  if (configs.length === 1) {
    return configs[0]!;
  }
  if (configs.length === 0) {
    throw new Error('No agent configs found in the target workspace.');
  }

  throw new Error(
    `Multiple agent configs are available; pass an id or name. Candidates: ${formatAgentConfigCandidates(configs)}`
  );
}

// CLI inference predates explicit cliType. Keep the historical Claude/Codex
// aliases and the unambiguous built-in Grok/Bub/Dimcode aliases here; `kimi` continues
// to mean the registry agent for backward compatibility.
const LEGACY_BUILTIN_AGENT_TYPES = new Set(['claude', 'codex', 'grok', 'bub', 'dimcode', 'sorbet']);

export function inferAgentConfigCliType(agentType: string): AgentConfigCliType {
  const normalized = normalizeCliValue(agentType)?.toLowerCase();
  return normalized && LEGACY_BUILTIN_AGENT_TYPES.has(normalized) ? 'builtin' : 'registry';
}

export function parseEnvAssignments(entries: string[] | undefined): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const [index, entry] of (entries ?? []).entries()) {
    const normalizedEntry = normalizeCliValue(entry);
    if (!normalizedEntry) {
      continue;
    }
    const separatorIndex = normalizedEntry.indexOf('=');
    if (separatorIndex <= 0) {
      throw new Error(`Invalid assignment at entry ${index + 1}. Expected KEY=VALUE.`);
    }
    const key = normalizedEntry.slice(0, separatorIndex).trim();
    if (!key) {
      throw new Error(`Invalid assignment at entry ${index + 1}. Expected KEY=VALUE.`);
    }
    parsed[key] = normalizedEntry.slice(separatorIndex + 1);
  }
  return parsed;
}

export function parseEnvFileText(text: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const [index, rawLine] of text.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }

    const separatorIndex = line.indexOf('=');
    if (separatorIndex <= 0) {
      throw new Error(`Invalid env file entry at line ${index + 1}. Expected KEY=VALUE.`);
    }

    const key = line.slice(0, separatorIndex).trim();
    if (!key) {
      throw new Error(`Invalid env file entry at line ${index + 1}. Expected KEY=VALUE.`);
    }

    parsed[key] = line.slice(separatorIndex + 1);
  }
  return parsed;
}

export function applyEnvUpdates(
  baseEnv: Record<string, string>,
  fileEnv: Record<string, string>,
  inlineEnv: Record<string, string>,
  unsetEnv: string[] = []
): Record<string, string> {
  const nextEnv = {
    ...baseEnv,
    ...fileEnv,
    ...inlineEnv,
  };

  for (const key of unsetEnv) {
    const normalizedKey = normalizeCliValue(key);
    if (!normalizedKey) {
      continue;
    }
    delete nextEnv[normalizedKey];
  }

  return nextEnv;
}

function parseUnsetEnvKeys(entries: string[] | undefined): string[] {
  const keys: string[] = [];
  for (const entry of entries ?? []) {
    const normalized = normalizeCliValue(entry);
    if (!normalized) {
      throw new Error('Invalid --unset-env entry: expected a non-empty key.');
    }
    keys.push(normalized);
  }
  return keys;
}

async function readOptionalTextInput(options: {
  text?: string;
  filePath?: string;
}): Promise<string | undefined> {
  if (options.text !== undefined) {
    return normalizeCliValue(options.text);
  }

  const filePath = options.filePath;
  if (filePath === undefined) {
    return undefined;
  }

  const rawText =
    filePath === '-'
      ? await readStdinText()
      : await fs.readFile(filePath, 'utf8').catch((error: unknown) => {
          const message = formatErrorMessage(error);
          throw new Error(`Failed to read file ${filePath}: ${message}`);
        });
  return normalizeCliValue(rawText);
}

async function readStdinText(): Promise<string | undefined> {
  if (process.stdin.isTTY) {
    return undefined;
  }

  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return normalizeCliValue(raw);
}

type RefreshCapabilitiesOutput = Omit<
  z.infer<typeof MachineAcpCapabilitiesRefreshResponseSchema>,
  'cliType'
>;

function toRefreshCapabilitiesOutput(
  response: z.infer<typeof MachineAcpCapabilitiesRefreshResponseSchema>
): RefreshCapabilitiesOutput {
  const { cliType: _cliType, ...rest } = response;
  return rest;
}

function printHumanAgentConfig(config: AgentConfigOutput): void {
  console.log(`id: ${config.id}`);
  console.log(`name: ${config.name}`);
  console.log(`agentType: ${config.agentType}`);
  console.log(`description: ${normalizeCliValue(config.description) ?? '-'}`);
  console.log(`prompt: ${normalizeCliValue(config.prompt) ?? '-'}`);
  if (config.envKeys.length === 0) {
    console.log('env: -');
  } else {
    console.log('env:');
    for (const key of config.envKeys) {
      console.log(`  ${key}=${config.env ? config.env[key] : '[configured]'}`);
    }
  }

  const tc = config.titleGeneration;
  if (!tc) {
    console.log('titleGeneration: -');
  } else {
    console.log('titleGeneration:');
    if (tc.configOptionValues) {
      console.log('  configOptions:');
      for (const [key, value] of Object.entries(tc.configOptionValues)) {
        console.log(`    ${key}=${value}`);
      }
    }
  }
}

function printHumanRefreshSummary(input: {
  config: AgentConfigMeta;
  machine: MachineMeta;
  response: z.infer<typeof MachineAcpCapabilitiesRefreshResponseSchema>;
}): void {
  console.log(`agentConfig: ${input.config.name} (${input.config.id})`);
  console.log(`agent: ${input.config.agentType}`);
  console.log(`machine: ${input.machine.name} (${input.machine.id})`);
  console.log(`modes: ${input.response.modes?.length ?? 0}`);
  console.log(`models: ${input.response.models?.length ?? 0}`);
  console.log(`configOptions: ${input.response.configOptions?.length ?? 0}`);

  if (input.response.modes?.length) {
    console.log('');
    console.log(
      renderTerminalTable(
        [{ header: 'Mode ID' }, { header: 'Name' }, { header: 'Description' }],
        input.response.modes.map((mode) => [mode.id, mode.name, mode.description])
      )
    );
  }

  if (input.response.models?.length) {
    console.log('');
    console.log(
      renderTerminalTable(
        [{ header: 'Model ID' }, { header: 'Name' }, { header: 'Description' }],
        input.response.models.map((model) => [model.modelId, model.name, model.description])
      )
    );
  }

  if (input.response.configOptions?.length) {
    console.log('');
    console.log(
      renderTerminalTable(
        [{ header: 'Option ID' }, { header: 'Name' }, { header: 'Category' }, { header: 'Values' }],
        input.response.configOptions.map((option) => [
          option.id,
          option.name,
          option.category,
          String(option.optionCount),
        ])
      )
    );
  }
}

async function listAgentConfigsForWorkspace(
  manager: import('@/lib/loro/doc').LoroDocumentManager,
  workspaceId: WorkspaceId
): Promise<AgentConfigMeta[]> {
  const machines = await listMachineMetasForWorkspace(manager);
  const configs = await listMergedAgentConfigs(
    manager.repo,
    workspaceId,
    machines.map((machine) => machine.id)
  );
  return sortAgentConfigs(configs);
}

async function listMachineMetasForWorkspace(
  manager: import('@/lib/loro/doc').LoroDocumentManager
): Promise<MachineMeta[]> {
  return (await listAliveDocMetas<MachineMeta>(manager, isMachineDocRoomId)).map(
    (entry) => entry.meta
  );
}

function formatMachineCandidates(machines: MachineMeta[]): string {
  return machines
    .map((machine) => `${machine.name} (${machine.id})`)
    .sort((left, right) => left.localeCompare(right))
    .join(', ');
}

export function resolveMachineOrThrow(
  machines: MachineMeta[],
  options: {
    selector?: string;
    envSelector?: string;
    authMachineId: MachineId;
  }
): MachineMeta {
  const selector =
    normalizeCliValue(options.selector) ??
    normalizeCliValue(options.envSelector) ??
    options.authMachineId;
  return selectUniqueByIdOrName(machines, selector, {
    label: 'Machine',
    candidates: formatMachineCandidates(machines),
  });
}

function extractRefreshResponse(
  responses: LocalSessionControlResponse[]
): z.infer<typeof MachineAcpCapabilitiesRefreshResponseSchema> {
  const target = responses.find(
    (response) => response.type === 'machine/acp-capabilities-refresh_response'
  );
  if (!target) {
    throw new Error('Missing machine/acp-capabilities-refresh_response from local CLI daemon.');
  }
  return MachineAcpCapabilitiesRefreshResponseSchema.parse(target);
}

function collectListOption(value: string, previous: string[] = []): string[] {
  previous.push(value);
  return previous;
}

function buildTitleGenerationConfig(options: {
  titleConfigOption?: string[];
}): TitleGenerationConfig | undefined {
  const configOptionValues = parseEnvAssignments(options.titleConfigOption);
  if (Object.keys(configOptionValues).length === 0) {
    return undefined;
  }
  return { configOptionValues };
}

const agentConfigListCommand = discoveryListCommand('agent_config');

const agentConfigShowCommand = new Command('show')
  .description('Show an agent config; environment values are hidden by default')
  .option('--show-secrets', 'Include raw environment values in output; may expose credentials')
  .option('--workspace <selector>', 'Target workspace id, slug, or name')
  .option('--json', 'Print JSON output')
  .option('--debug', 'Enable debug output')
  .argument('[idOrName]', 'Agent config id or name; falls back to LODY_AGENT_CONFIG_ID')
  .action(async (selector: string | undefined, options: AgentConfigShowOptions) => {
    await runOneShotCommand('agent-config', options, async () => {
      const auth = getAuthContextOrThrow('agent-config');
      const workspace = await resolveWorkspaceOrThrow(auth, options.workspace);

      await withWorkspaceManager(auth, workspace, 'agent-config', async (manager) => {
        const config = resolveAgentConfigSelector(
          await listAgentConfigsForWorkspace(manager, workspace.id as WorkspaceId),
          {
            selector,
            envSelector: process.env.LODY_AGENT_CONFIG_ID,
          }
        );

        const output = toAgentConfigOutput(config, options.showSecrets === true);
        if (options.json) {
          printJson({
            ok: true,
            workspaceId: workspace.id,
            agentConfig: output,
          });
          return;
        }

        printHumanAgentConfig(output);
      });
    });
  });

const agentConfigRefreshCapabilitiesCommand = new Command('refresh-capabilities')
  .description('Refresh ACP capabilities for an agent config on the current machine')
  .option('--workspace <selector>', 'Target workspace id, slug, or name')
  .option('--machine <idOrName>', 'Machine id or name; defaults to the current machine')
  .option('--json', 'Print JSON output')
  .option('--jsonl', 'Print JSON Lines output')
  .option('--debug', 'Enable debug output')
  .argument('[idOrName]', 'Agent config id or name; falls back to LODY_AGENT_CONFIG_ID')
  .action(async (selector: string | undefined, options: AgentConfigRefreshOptions) => {
    await runOneShotCommand('agent-config', options, async () => {
      const outputMode = resolveStructuredOutputMode(options);
      const auth = getAuthContextOrThrow('agent-config');
      const workspace = await resolveWorkspaceOrThrow(auth, options.workspace);

      await withWorkspaceManager(auth, workspace, 'agent-config', async (manager) => {
        const config = resolveAgentConfigSelector(
          await listAgentConfigsForWorkspace(manager, workspace.id as WorkspaceId),
          {
            selector,
            envSelector: process.env.LODY_AGENT_CONFIG_ID,
          }
        );
        const machines = await listMachineMetasForWorkspace(manager);
        const machine = resolveMachineOrThrow(machines, {
          selector: options.machine,
          envSelector: process.env.LODY_MACHINE_ID,
          authMachineId: auth.machineId,
        });

        if (machine.id !== auth.machineId) {
          throw new Error(
            `Remote machine capability refresh is not implemented in CLI yet. Current machine: ${auth.machineId}`
          );
        }
        // Presence-based liveness; unknown (presence room not joined) falls
        // through to the local dispatch, which fails with its own error if the
        // daemon is actually down.
        if ((await readMachinePresence(manager, machine.id)) === 'offline') {
          throw new Error(`Machine ${machine.id} appears offline. Run \`lody start\` first.`);
        }

        const response = extractRefreshResponse(
          await dispatchLocalControl({
            type: 'machine/acp-capabilities-refresh',
            machineId: machine.id,
            workspaceId: workspace.id as WorkspaceId,
            configId: config.id,
            // This command exists to pick up changes Lody cannot see in the launch
            // inputs, so it must start the agent instead of accepting the stored
            // entry. Negotiated because the CLI binary can be newer than the
            // running daemon, which would reject an unknown field outright.
            ...negotiatedAcpCapabilitiesRefreshForce(machine, true),
          })
        );

        if (!response.success) {
          throw new Error(
            response.error ??
              `Failed to refresh capabilities for ${config.name} on machine ${machine.id}.`
          );
        }

        if (outputMode === 'json') {
          printJson({
            ok: true,
            workspaceId: workspace.id,
            machineId: machine.id,
            agentConfigId: config.id,
            response: toRefreshCapabilitiesOutput(response),
          });
          return;
        }

        if (outputMode === 'jsonl') {
          printJson({
            event: 'response',
            workspaceId: workspace.id,
            agentConfigId: config.id,
            ...toRefreshCapabilitiesOutput(response),
          });
          return;
        }

        printHumanRefreshSummary({ config, machine, response });
      });
    });
  });

export function parseLaunchCommandOption(raw: string): CustomAcpLaunchSpec {
  const parsed = parseCustomAcpCommandLine(raw);
  if (!parsed) {
    throw new Error(
      'Invalid --launch-command: expected a non-empty command line without unclosed quotes.'
    );
  }
  return parsed;
}

export function applyLaunchCommandUpdate(
  config: AgentConfigMeta,
  options: { launchCommand?: string; clearLaunchCommand?: boolean },
  targetMachine?: MachineMeta
): Pick<AgentConfigMeta, 'customAcp' | 'runtimeOverrides'> {
  if (options.launchCommand !== undefined && options.clearLaunchCommand) {
    throw new Error('Cannot pass both --launch-command and --clear-launch-command.');
  }
  if (options.launchCommand === undefined && !options.clearLaunchCommand) {
    return { customAcp: config.customAcp, runtimeOverrides: config.runtimeOverrides };
  }
  if (config.cliType === 'custom') {
    if (options.clearLaunchCommand) {
      throw new Error('Custom ACP agent configs require a launch command.');
    }
    return {
      customAcp: parseLaunchCommandOption(options.launchCommand!),
      runtimeOverrides: config.runtimeOverrides,
    };
  }
  if (config.cliType === 'builtin' && config.agentType === 'deepseek') {
    throw new Error('DeepSeek Harness does not support custom startup commands.');
  }
  if (config.codexAuth) {
    throw new Error('Codex account profiles require the managed Codex runtime.');
  }
  if (options.clearLaunchCommand) {
    const nextOverrides: BuiltinRuntimeOverrides = { ...(config.runtimeOverrides ?? {}) };
    delete nextOverrides.launchCommand;
    return {
      customAcp: config.customAcp,
      runtimeOverrides: Object.keys(nextOverrides).length > 0 ? nextOverrides : undefined,
    };
  }
  if (targetMachine && !machineSupportsCustomLaunchCommand(targetMachine)) {
    throw new Error(
      `Target machine ${targetMachine.name} (${targetMachine.id}) does not support custom startup commands. Update Lody on that machine first.`
    );
  }
  const launchCommand = parseLaunchCommandOption(options.launchCommand!);
  return {
    customAcp: config.customAcp,
    runtimeOverrides: { ...(config.runtimeOverrides ?? {}), launchCommand },
  };
}

const agentConfigCreateCommand = new Command('create')
  .description('Create a new agent config')
  .requiredOption('--agent-type <type>', 'Agent type identifier')
  .option('--workspace <selector>', 'Target workspace id, slug, or name')
  .option('--machine <idOrName>', 'Machine id or name; defaults to the current machine')
  .option('--name <name>', 'Agent config name')
  .option('--description <text>', 'Agent config description')
  .option(
    '--launch-command <commandLine>',
    'Custom startup command (use {} as placeholder to wrap Lody default launch)'
  )
  .option(
    '--env <keyValue>',
    'Environment variable in KEY=VALUE form; repeatable',
    collectListOption,
    []
  )
  .option('--env-file <path>', 'Read environment variables from a file')
  .option('--prompt <text>', 'Default prompt prefix')
  .option('--prompt-file <path|->', 'Read default prompt prefix from file or stdin')
  .option(
    '--title-config-option <keyValue>',
    'Title generation config option in KEY=VALUE form; repeatable',
    collectListOption,
    []
  )
  .option('--json', 'Print JSON output')
  .option('--debug', 'Enable debug output')
  .action(async (options: AgentConfigCreateOptions) => {
    await runOneShotCommand('agent-config', options, async () => {
      const auth = getAuthContextOrThrow('agent-config');
      const workspace = await resolveWorkspaceOrThrow(auth, options.workspace);

      const agentType = normalizeCliValue(options.agentType);
      if (!agentType) {
        throw new Error('Missing --agent-type.');
      }
      const cliType = inferAgentConfigCliType(agentType);

      const fileEnv = options.envFile
        ? parseEnvFileText(await fs.readFile(options.envFile, 'utf8'))
        : {};
      const inlineEnv = parseEnvAssignments(options.env);
      const prompt = await readOptionalTextInput({
        text: options.prompt,
        filePath: options.promptFile,
      });
      const titleGeneration = buildTitleGenerationConfig(options);

      await withWorkspaceManager(auth, workspace, 'agent-config', async (manager) => {
        const machines = await listMachineMetasForWorkspace(manager);
        const machine = resolveMachineOrThrow(machines, {
          selector: options.machine,
          envSelector: process.env.LODY_MACHINE_ID,
          authMachineId: auth.machineId,
        });

        const configId = uuidV4() as AgentConfigId;
        const baseConfig: AgentConfigMeta = {
          id: configId,
          machineId: machine.id,
          name: normalizeCliValue(options.name) ?? agentType,
          description: normalizeCliValue(options.description),
          cliType,
          agentType,
          env: applyEnvUpdates({}, fileEnv, inlineEnv),
          ...(prompt ? { prompt } : {}),
          ...(titleGeneration ? { titleGeneration } : {}),
        };
        const launchFields = applyLaunchCommandUpdate(
          baseConfig,
          { launchCommand: options.launchCommand },
          machine
        );
        const config: AgentConfigMeta = {
          ...baseConfig,
          ...(launchFields.customAcp ? { customAcp: launchFields.customAcp } : {}),
          ...(launchFields.runtimeOverrides
            ? { runtimeOverrides: launchFields.runtimeOverrides }
            : {}),
        };

        await upsertMachineAgentConfig(manager.repo, workspace.id as WorkspaceId, config);
        await ensureWorkspaceMetaSynced(manager, `agent-config.create:${config.id}`);

        if (options.json) {
          printJson({
            ok: true,
            workspaceId: workspace.id,
            agentConfigId: config.id,
            changedFields: [
              'name',
              'agentType',
              'machineId',
              'env',
              ...(config.description !== undefined ? ['description'] : []),
              ...(options.launchCommand !== undefined ? ['launchCommand'] : []),
              ...(config.prompt !== undefined ? ['prompt'] : []),
              ...(config.titleGeneration !== undefined ? ['titleGeneration'] : []),
            ],
          });
          return;
        }

        console.log(configId);
      });
    });
  });

const agentConfigUpdateCommand = new Command('update')
  .description('Update an existing agent config')
  .option('--workspace <selector>', 'Target workspace id, slug, or name')
  .option('--name <name>', 'Updated agent config name')
  .option('--description <text>', 'Updated agent config description; pass empty to clear')
  .option(
    '--launch-command <commandLine>',
    'Custom startup command (use {} as placeholder to wrap Lody default launch)'
  )
  .option('--clear-launch-command', 'Remove custom startup command')
  .option(
    '--env <keyValue>',
    'Environment variable in KEY=VALUE form; repeatable',
    collectListOption,
    []
  )
  .option('--env-file <path>', 'Read environment variables from a file')
  .option('--unset-env <key>', 'Remove an environment variable; repeatable', collectListOption, [])
  .option('--prompt <text>', 'Updated default prompt prefix; pass empty to clear')
  .option('--prompt-file <path|->', 'Read default prompt prefix from file or stdin')
  .option(
    '--title-config-option <keyValue>',
    'Title generation config option in KEY=VALUE form; repeatable',
    collectListOption,
    []
  )
  .option('--clear-title-generation', 'Remove title generation settings')
  .option('--json', 'Print JSON output')
  .option('--debug', 'Enable debug output')
  .argument('[idOrName]', 'Agent config id or name; falls back to LODY_AGENT_CONFIG_ID')
  .action(async (selector: string | undefined, options: AgentConfigUpdateOptions) => {
    await runOneShotCommand('agent-config', options, async () => {
      const auth = getAuthContextOrThrow('agent-config');
      const workspace = await resolveWorkspaceOrThrow(auth, options.workspace);

      const requestedEnvUpdate =
        !!options.envFile || (options.env?.length ?? 0) > 0 || (options.unsetEnv?.length ?? 0) > 0;
      const requestedPromptUpdate =
        options.prompt !== undefined || options.promptFile !== undefined;
      const requestedNameUpdate = options.name !== undefined;
      const requestedDescriptionUpdate = options.description !== undefined;
      const requestedTitleUpdate =
        (options.titleConfigOption?.length ?? 0) > 0 || !!options.clearTitleGeneration;
      const requestedLaunchCommandUpdate =
        options.launchCommand !== undefined || !!options.clearLaunchCommand;

      if (
        !requestedEnvUpdate &&
        !requestedPromptUpdate &&
        !requestedNameUpdate &&
        !requestedDescriptionUpdate &&
        !requestedTitleUpdate &&
        !requestedLaunchCommandUpdate
      ) {
        throw new Error('No updates specified.');
      }

      const fileEnv = options.envFile
        ? parseEnvFileText(await fs.readFile(options.envFile, 'utf8'))
        : {};
      const inlineEnv = parseEnvAssignments(options.env);
      const unsetEnv = parseUnsetEnvKeys(options.unsetEnv);
      const prompt = requestedPromptUpdate
        ? await readOptionalTextInput({
            text: options.prompt,
            filePath: options.promptFile,
          })
        : undefined;

      let titleGeneration: TitleGenerationConfig | undefined;
      if (requestedTitleUpdate) {
        titleGeneration = options.clearTitleGeneration
          ? undefined
          : buildTitleGenerationConfig(options);
      }

      await withWorkspaceManager(auth, workspace, 'agent-config', async (manager) => {
        const current = resolveAgentConfigSelector(
          await listAgentConfigsForWorkspace(manager, workspace.id as WorkspaceId),
          {
            selector,
            envSelector: process.env.LODY_AGENT_CONFIG_ID,
          }
        );

        const nextName = requestedNameUpdate ? normalizeCliValue(options.name) : current.name;
        if (!nextName) {
          throw new Error('Updated name must be non-empty.');
        }

        const targetMachine = requestedLaunchCommandUpdate
          ? (await listMachineMetasForWorkspace(manager)).find(
              (machine) => machine.id === current.machineId
            )
          : undefined;
        const launchFields = applyLaunchCommandUpdate(current, options, targetMachine);

        const nextConfig: AgentConfigMeta = {
          ...current,
          name: nextName,
          description: requestedDescriptionUpdate
            ? normalizeCliValue(options.description)
            : current.description,
          customAcp: launchFields.customAcp,
          runtimeOverrides: launchFields.runtimeOverrides,
          env: requestedEnvUpdate
            ? applyEnvUpdates(current.env, fileEnv, inlineEnv, unsetEnv)
            : current.env,
          prompt: requestedPromptUpdate ? prompt : current.prompt,
          titleGeneration: requestedTitleUpdate ? titleGeneration : current.titleGeneration,
        };

        await upsertMachineAgentConfig(manager.repo, workspace.id as WorkspaceId, nextConfig);
        await ensureWorkspaceMetaSynced(manager, `agent-config.update:${current.id}`);

        if (options.json) {
          printJson({
            ok: true,
            workspaceId: workspace.id,
            agentConfigId: nextConfig.id,
            changedFields: [
              ...(requestedNameUpdate ? ['name'] : []),
              ...(requestedDescriptionUpdate ? ['description'] : []),
              ...(requestedLaunchCommandUpdate ? ['launchCommand'] : []),
              ...(requestedEnvUpdate ? ['env'] : []),
              ...(requestedPromptUpdate ? ['prompt'] : []),
              ...(requestedTitleUpdate ? ['titleGeneration'] : []),
            ],
          });
          return;
        }

        console.log(`Updated ${current.id}`);
      });
    });
  });

const agentConfigDeleteCommand = new Command('delete')
  .description('Delete an agent config')
  .option('--workspace <selector>', 'Target workspace id, slug, or name')
  .option('--json', 'Print JSON output')
  .option('--debug', 'Enable debug output')
  .argument('[idOrName]', 'Agent config id or name; falls back to LODY_AGENT_CONFIG_ID')
  .action(async (selector: string | undefined, options: AgentConfigCommandOptions) => {
    await runOneShotCommand('agent-config', options, async () => {
      const auth = getAuthContextOrThrow('agent-config');
      const workspace = await resolveWorkspaceOrThrow(auth, options.workspace);

      await withWorkspaceManager(auth, workspace, 'agent-config', async (manager) => {
        const config = resolveAgentConfigSelector(
          await listAgentConfigsForWorkspace(manager, workspace.id as WorkspaceId),
          {
            selector,
            envSelector: process.env.LODY_AGENT_CONFIG_ID,
          }
        );

        await deleteMachineAgentConfig(manager.repo, workspace.id as WorkspaceId, config);
        await ensureWorkspaceMetaSynced(manager, `agent-config.delete:${config.id}`);

        if (options.json) {
          printJson({
            ok: true,
            workspaceId: workspace.id,
            agentConfigId: config.id,
          });
          return;
        }

        console.log(`Deleted ${config.id}`);
      });
    });
  });

const agentConfigImportMagpieCommand = new Command('import-magpie')
  .description('Import Magpie providers on this machine without a desktop confirmation dialog')
  .option('--workspace <selector>', 'Target workspace id, slug, or name')
  .option('--gateway <url>', 'Local Magpie origin (default: http://127.0.0.1:3425)')
  .option('--link <url>', 'Import a Magpie lody://provider/import link instead of a gateway')
  .option(
    '--targets <types>',
    'Comma-separated claude,codex,pi,dsh,kimi,grok,bub (default: all offered)'
  )
  .option('--json', 'Print JSON output')
  .option('--debug', 'Enable debug output')
  .action(
    async (
      options: CommonCommandOptions & { gateway?: string; link?: string; targets?: string }
    ) => {
      await runOneShotCommand('agent-config', options, async () => {
        const request = resolveMagpieImport(options);
        const auth = getAuthContextOrThrow('agent-config');
        const workspace = await resolveWorkspaceOrThrow(auth, options.workspace);
        const workspaceId = workspace.id as WorkspaceId;
        // Serialize this machine's CLI imports before opening their workspace replica.
        const lock = `magpie-import-${createHash('sha256')
          .update(JSON.stringify([workspaceId, auth.machineId]))
          .digest('hex')}`;
        await fileLocksLegacy.withLock(lock, async () => {
          await withWorkspaceManager(auth, workspace, 'agent-config', async (manager) => {
            const machine = (await listMachineMetasForWorkspace(manager)).find(
              (m) => m.id === auth.machineId
            );
            if (!machine)
              throw new Error(
                'Current machine is not registered in this workspace. Run lody start first.'
              );
            assertMagpieImportMachine(machine, request);
            if ((await readMachinePresence(manager, machine.id)) === 'offline')
              throw new Error('Current machine is offline. Run lody start first.');
            if (
              !(await manager.syncMachineFlockDoc(machine.id, { reason: 'magpie-import:prewrite' }))
            )
              throw new Error(
                'Cannot synchronize existing providers; no changes were written. Retry after checking connectivity.'
              );
            const handle = await manager.repo.openFlockDoc(
              getMachineFlockDocId(workspaceId, machine.id)
            );
            const existing = await listMergedAgentConfigs(manager.repo, workspaceId, [machine.id]);
            const providers = importMagpieProviders({
              flock: handle.flock,
              machine,
              request,
              existing,
              newId: () => uuidV4() as AgentConfigId,
              now: getServerNow(),
            });
            await manager.repo.flush();
            manager.markMachineFlockDocDirty(machine.id, { reason: 'magpie-import' });
            const priorSynced = await manager.syncMachineFlockDoc(machine.id, {
              reason: 'magpie-import:publish',
            });
            // The first waiter may have joined a sync started before our flush.
            const synced =
              priorSynced &&
              (await manager.syncMachineFlockDoc(machine.id, {
                reason: 'magpie-import:confirm',
              }));
            if (options.json)
              printJson({
                ok: true,
                workspaceId,
                machineId: machine.id,
                gatewayUrl: request.gatewayUrl,
                providers,
                synced,
              });
            else {
              for (const provider of providers)
                console.log(`${provider.target}: ${provider.status} (${provider.agentConfigId})`);
              console.log(
                'Configuration saved. Queued providers are prepared by the daemon; this does not verify model inference.'
              );
              if (!synced)
                console.warn(
                  'Saved locally, but workspace sync is unconfirmed. Retry this command to publish without duplicating providers.'
                );
            }
          });
        });
      });
    }
  );

export const agentConfigCommand = new Command('agent-config')
  .description('Manage agent configs')
  .addCommand(agentConfigListCommand)
  .addCommand(discoveryGetCommand('agent_config'))
  .addCommand(agentConfigShowCommand)
  .addCommand(agentConfigRefreshCapabilitiesCommand)
  .addCommand(agentConfigCreateCommand)
  .addCommand(agentConfigImportMagpieCommand)
  .addCommand(agentConfigUpdateCommand)
  .addCommand(agentConfigDeleteCommand);
