import { getCliNodeExecutable } from '@/lib/managed-daemon-release';
import { existsSync } from 'node:fs';
import { prepareMagpieRuntime } from './magpie-runtime';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { delimiter, dirname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import minimaxPackageJson from '../../../../packages/acp-extension-minimax-code/package.json';
import builtinAcpLaunchJson from '../../../../packages/shared/src/acp/builtin-acp-launch.json';

import {
  type AgentConfigCliType,
  COMPAT_REGISTRY_ACP_AGENTS,
  DEEPSEEK_HARNESS_BASE_URL_ENV,
  type BuiltinRuntimeOverrides,
  type CliType,
  type CustomAcpLaunchSpec,
  getBuiltinRuntimeOverrideSourceVersionSuffix,
  getRegistryAcpLaunchKind,
  getManagedBuiltinRuntimeByAgentType,
  isBuiltinAgentType,
  isManagedBuiltinAgentType,
  type ManagedBuiltinAgentType,
  REGISTRY_ACP_AGENTS,
  type RegistryAcpAgent,
  type RegistryNpxDistribution,
  serializeCustomAcpLaunchSpec,
} from '@lody/shared';

import { getAcpBinaryManager } from '@/agent/acp-binary-manager';
import { resolvePiExtensionPath } from '@/agent/pi-extensions';
import {
  BUILTIN_CLAUDE_CAPABILITY_SOURCE_VERSION,
  BUILTIN_CODEX_CAPABILITY_SOURCE_VERSION,
  formatBuiltinCodexCapabilitySourceVersion,
  BUILTIN_GROK_CAPABILITY_SOURCE_VERSION,
  BUILTIN_KIMI_CAPABILITY_SOURCE_VERSION,
  CLAUDE_ACP_ADAPTER_VERSION,
  CLAUDE_AGENT_SDK_VERSION,
  ANTIGRAVITY_RUNTIME_VERSION,
  CODEX_ACP_ADAPTER_VERSION,
  getManagedAgentRuntimeManager,
  GROK_ACP_ADAPTER_VERSION,
  DEVIN_ACP_ADAPTER_VERSION,
  DEVIN_RUNTIME_VERSION,
  KIMI_CODE_VERSION,
  PI_EXTENSIONS_SUPPORTED,
  PI_RUNTIME_VERSION,
  type ManagedRuntimeLaunch,
  type ManagedRuntimeName,
  type ManagedRuntimeProgressCallback,
} from '@/agent/managed-agent-runtime';
import { getManagedRuntimeUpdateCoordinator } from '@/agent/managed-runtime-update-coordinator';
import { getGhShimSessionBinRoot } from '@/lib/gh-shim-script';
import { getLogger } from '@/utils/logger';
import {
  DEEPSEEK_HARNESS_CAPABILITY_SOURCE_VERSION,
  resolveDeepSeekHarnessProcessLaunch,
  type DeepSeekHarnessCatalogModel,
} from '@/agent/deepseek-harness-runtime';

export interface ACPSetting {
  packageName: string;
  version: string;
  /**
   * Executable name when installed globally.
   */
  binName: string;
  /**
   * Args forwarded to the ACP agent binary itself.
   */
  args?: string[];
}

export type ResolveACPSettingInput = {
  cliType: AgentConfigCliType;
  agentType: string;
  /**
   * Launch spec for `cliType: 'custom'` agents. Builtin/registry launches are
   * resolved from static tables keyed by `agentType`; custom launches are
   * user-defined per agent config, so callers must thread the spec through
   * (it travels with the session/config the same way `env` does).
   */
  customAcp?: CustomAcpLaunchSpec;
  runtimeOverrides?: BuiltinRuntimeOverrides;
  agentConfigId?: string;
  magpieGatewayUrl?: string;
  /** Environment values that can alter an agent's advertised capabilities. */
  env?: NodeJS.ProcessEnv;
};

export type ResolvedACPSetting = {
  /**
   * What we report to the UI.
   */
  status: {
    agent: string;
    command: string;
  };
  /**
   * What we actually execute.
   */
  exec: {
    command: string;
    args: string[];
    env?: Record<string, string>;
  };
};

export type ResolveACPProcessLaunchInput = ResolveACPSettingInput & {
  /**
   * Args appended after the ACP agent's configured launch args.
   */
  extraArgs?: string[];
  /** Reports managed-runtime download/extract progress for builtin agents. */
  onManagedRuntimeProgress?: ManagedRuntimeProgressCallback;
  signal?: AbortSignal;
};

export type ResolvedACPProcessLaunch = {
  command: string;
  /** A local CLI required by the bundled adapter, resolved after merging the login shell PATH. */
  requiredUserCli?: string;
  args: string[];
  capabilitySourceVersion?: string;
  /**
   * Environment overlay required by this ACP launch. Callers that spawn a
   * process directly should merge this over their base environment.
   */
  env?: Record<string, string>;
};

export type BuiltinAuthenticationAction = 'login' | 'status';

export type ResolveBuiltinAuthenticationProcessLaunchInput = ResolveACPSettingInput & {
  action: BuiltinAuthenticationAction;
  /** Reports managed-runtime download/extract progress for builtin agents. */
  onManagedRuntimeProgress?: ManagedRuntimeProgressCallback;
  signal?: AbortSignal;
};

type BuiltinLaunchSpec = {
  agentType: string;
  kind: string;
  adapterFile: string | null;
  runtimeName: string | null;
  overrideKey: string | null;
  exeEnvKey: string | null;
  command?: string;
  packageName?: string;
  packageVersion?: string;
  defaultArgs: readonly string[];
  staticEnv: Readonly<Record<string, string>>;
  authArgs: { login: readonly string[] | null; status: readonly string[] | null } | null;
};

type RawBuiltinLaunchEntry = (typeof builtinAcpLaunchJson.builtins)[number];

function parseBuiltinStaticEnv(
  raw: Readonly<Record<string, string | undefined>>,
  agentType: string
): Readonly<Record<string, string>> {
  const staticEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (typeof value !== 'string') {
      throw new Error(`Invalid staticEnv entry '${key}' for builtin '${agentType}'`);
    }
    staticEnv[key] = value;
  }
  return staticEnv;
}

function toBuiltinLaunchSpec(entry: RawBuiltinLaunchEntry): BuiltinLaunchSpec {
  return {
    ...entry,
    staticEnv: parseBuiltinStaticEnv(entry.staticEnv, entry.agentType),
  };
}

const builtinLaunchByType: Record<string, BuiltinLaunchSpec> = Object.fromEntries(
  builtinAcpLaunchJson.builtins.map((entry): [string, BuiltinLaunchSpec] => {
    const spec = toBuiltinLaunchSpec(entry);
    return [spec.agentType, spec];
  })
);

function getBuiltinLaunchSpec(agentType: string): BuiltinLaunchSpec {
  const spec = builtinLaunchByType[agentType];
  if (!spec) {
    throw new Error(`Missing builtin ACP launch spec for '${agentType}'`);
  }
  return spec;
}

export const BuiltinACPSetting: Record<CliType, ACPSetting> = {
  antigravity: { packageName: 'antigravity', version: ANTIGRAVITY_RUNTIME_VERSION, binName: 'agy' },
  devin: {
    packageName: 'acp-extension-devin',
    version: DEVIN_ACP_ADAPTER_VERSION,
    binName: 'devin',
  },
  pi: {
    packageName: 'acp-extension-pi',
    version: PI_RUNTIME_VERSION,
    binName: 'acp-extension-pi',
  },
  kimi: {
    packageName: '@moonshot-ai/kimi-code',
    version: KIMI_CODE_VERSION,
    binName: 'kimi',
  },
  grok: {
    packageName: 'acp-extension-grok',
    version: GROK_ACP_ADAPTER_VERSION,
    binName: 'grok',
  },
  claude: {
    packageName: 'acp-extension-claude',
    version: CLAUDE_ACP_ADAPTER_VERSION,
    binName: 'acp-extension-claude',
  },
  codex: {
    packageName: 'acp-extension-codex',
    version: CODEX_ACP_ADAPTER_VERSION,
    binName: 'acp-extension-codex',
    args: [...getBuiltinLaunchSpec('codex').defaultArgs],
  },
};

/**
 * Capability-cache source version for Bub. Bub is a user-installed CLI
 * (`bub acp`) that Lody does not manage or version; the static key keeps
 * a capability probe valid until the next explicit refresh.
 */
const BUILTIN_BUB_CAPABILITY_SOURCE_VERSION = 'builtin-bub:acp';

// User-managed version; refresh capabilities explicitly after upgrading.
const BUILTIN_DIMCODE_CAPABILITY_SOURCE_VERSION = 'builtin-dimcode:local-acp';
export const MINIMAX_ACP_ADAPTER_VERSION = minimaxPackageJson.version;
const BUILTIN_MINIMAX_CAPABILITY_SOURCE_VERSION = `builtin-minimax-acp:${MINIMAX_ACP_ADAPTER_VERSION}+local-mcode`;
// This identifies the delivered connector; ACP initialize identifies the running service.
const sorbetLaunchSpec = getBuiltinLaunchSpec('sorbet');
if (!sorbetLaunchSpec.packageName || !sorbetLaunchSpec.packageVersion) {
  throw new Error("Missing packageName or packageVersion in builtin ACP launch spec for 'sorbet'");
}
const SORBET_ACP_PACKAGE_NAME = sorbetLaunchSpec.packageName;
const SORBET_ACP_VERSION = sorbetLaunchSpec.packageVersion;

// Serve npx launches from the local cache when the package is already
// installed; go to the registry only on a cache miss. Registry agent specs are
// exact-version pinned, so a cache hit is immutable and integrity-checked —
// there is nothing to revalidate online. The previous '--prefer-online' forced
// a registry round-trip on EVERY launch, which offline hung ACP startup until
// the 300s cold-npx timeout ×3 attempts (~15min of "Starting ACP";
// specs/local-first-two-plane.md: local tasks must not block on the cloud).
// Broken/poisoned caches are handled by runNpxStartupWithRecovery: it purges
// the offending _npx dir(s) and retries, and a purged cache re-downloads from
// the registry regardless of this flag.
const NPX_CACHE_MODE_ARG = '--prefer-offline';

export function resolveRegistryNpxPackage(
  distribution: RegistryNpxDistribution,
  platform: string = process.platform,
  arch: string = process.arch
): string {
  return distribution.platformPackages?.[platform]?.[arch] ?? distribution.package;
}

const DEFAULT_ACP_PATH_RELATIVE_DIRS = ['.local/bin', 'bin', '.claude/local'] as const;
const KIMI_CODE_ACP_PATH_RELATIVE_DIR = '.kimi-code/bin';

const registryAgentsById: Record<string, RegistryAcpAgent> = Object.fromEntries(
  [...REGISTRY_ACP_AGENTS, ...COMPAT_REGISTRY_ACP_AGENTS].map((agent) => [agent.id, agent])
);

export function resolveBuiltinACPSetting(agentType: string): ResolvedACPSetting {
  if (!isBuiltinAgentType(agentType)) {
    throw new Error(`Unsupported builtin ACP type: ${agentType}`);
  }

  const builtinType = agentType;
  throw new Error(
    `Builtin ${builtinType} requires resolveACPProcessLaunchAsync because launch preparation is asynchronous`
  );
}

function resolveSorbetInstalledAcpVersion(): string {
  return SORBET_ACP_VERSION;
}

function resolveSorbetStdioEntry(): string {
  try {
    const entry = fileURLToPath(new URL('./stdio-cli.js', import.meta.resolve('@sorbetai/acp')));
    if (existsSync(entry)) return entry;
  } catch {
    // Report the installation failure below; never download a substitute runtime.
  }
  throw new Error(
    `Bundled Lody Agent runtime is missing (${SORBET_ACP_PACKAGE_NAME}@${SORBET_ACP_VERSION}). Reinstall this Lody version to restore it.`
  );
}

export function getAcpCapabilitySourceVersion(
  input: ResolveACPSettingInput,
  managedRuntimeVersion?: string,
  /** The delivered Sorbet connector version, not the live service identity. */
  sorbetInstalledVersion?: string
): string {
  if (input.cliType === 'builtin' && input.magpieGatewayUrl) {
    const { magpieGatewayUrl: gateway, ...nativeInput } = input;
    const base = getAcpCapabilitySourceVersion(
      nativeInput,
      managedRuntimeVersion,
      sorbetInstalledVersion
    );
    const suffix = getBuiltinRuntimeOverrideSourceVersionSuffix(input.runtimeOverrides);
    const prefix = suffix && base.endsWith(suffix) ? base.slice(0, -suffix.length) : base;
    // v2: a gateway launch now carries the catalog into the Harness profile, so
    // probes cached under v1 recorded model capabilities those launches never
    // announced (image prompts included).
    return `${prefix}+magpie-v2:${createHash('sha256').update(gateway).digest('hex').slice(0, 12)}${suffix}`;
  }
  if (input.cliType === 'custom') {
    // Derive from the launch spec itself so editing the command invalidates
    // cached capabilities; there is no package version to key on.
    return input.customAcp
      ? `custom:${serializeCustomAcpLaunchSpec(input.customAcp)}`
      : `custom:${input.agentType}:unknown`;
  }
  if (input.cliType === 'builtin') {
    if (isBuiltinAgentType(input.agentType)) {
      const runtimeOverrideSuffix = getBuiltinRuntimeOverrideSourceVersionSuffix(
        input.runtimeOverrides
      );
      if (input.agentType === 'antigravity') {
        return `builtin-antigravity:${managedRuntimeVersion ?? ANTIGRAVITY_RUNTIME_VERSION}${runtimeOverrideSuffix}`;
      }
      if (input.agentType === 'codex') {
        return managedRuntimeVersion
          ? formatBuiltinCodexCapabilitySourceVersion(managedRuntimeVersion)
          : `${BUILTIN_CODEX_CAPABILITY_SOURCE_VERSION}${runtimeOverrideSuffix}`;
      }
      if (input.agentType === 'claude') {
        return managedRuntimeVersion
          ? `builtin-claude-acp:${CLAUDE_ACP_ADAPTER_VERSION}+agent-sdk:${CLAUDE_AGENT_SDK_VERSION}+claude-code:${managedRuntimeVersion}`
          : `${BUILTIN_CLAUDE_CAPABILITY_SOURCE_VERSION}${runtimeOverrideSuffix}`;
      }
      if (input.agentType === 'kimi') {
        return managedRuntimeVersion
          ? `builtin-kimi:${managedRuntimeVersion}`
          : `${BUILTIN_KIMI_CAPABILITY_SOURCE_VERSION}${runtimeOverrideSuffix}`;
      }
      if (input.agentType === 'pi') {
        return `builtin-pi:${managedRuntimeVersion ?? PI_RUNTIME_VERSION}${runtimeOverrideSuffix}`;
      }
      if (input.agentType === 'devin') {
        return `builtin-devin-acp:${DEVIN_ACP_ADAPTER_VERSION}+official-devin:${managedRuntimeVersion ?? DEVIN_RUNTIME_VERSION}${runtimeOverrideSuffix}`;
      }
      if (input.agentType === 'grok') {
        return managedRuntimeVersion
          ? `builtin-grok-acp:${GROK_ACP_ADAPTER_VERSION}+official-grok:${managedRuntimeVersion}`
          : `${BUILTIN_GROK_CAPABILITY_SOURCE_VERSION}${runtimeOverrideSuffix}`;
      }
      if (input.agentType === 'deepseek') {
        const baseUrl = input.env?.[DEEPSEEK_HARNESS_BASE_URL_ENV];
        return baseUrl?.trim()
          ? `${DEEPSEEK_HARNESS_CAPABILITY_SOURCE_VERSION}+endpoint:${createHash('sha256').update(baseUrl).digest('hex').slice(0, 12)}`
          : DEEPSEEK_HARNESS_CAPABILITY_SOURCE_VERSION;
      }
      if (input.agentType === 'sorbet') {
        return `builtin-sorbet:${SORBET_ACP_PACKAGE_NAME}@${sorbetInstalledVersion ?? SORBET_ACP_VERSION}+auth-discovery:1`;
      }
      if (input.agentType === 'dimcode') {
        return BUILTIN_DIMCODE_CAPABILITY_SOURCE_VERSION;
      }
      if (input.agentType === 'minimax') {
        return BUILTIN_MINIMAX_CAPABILITY_SOURCE_VERSION;
      }
      if (input.agentType === 'omp') {
        const spec = getBuiltinLaunchSpec('omp');
        return `builtin-omp-acp:${spec.packageVersion}+local-${spec.command}`;
      }
      if (input.agentType === 'bub') {
        // Bub is a user-installed CLI whose version Lody does not own, so the
        // cache key is static. A manual refresh re-probes after an upgrade.
        return BUILTIN_BUB_CAPABILITY_SOURCE_VERSION;
      }
    }
    return `builtin:${input.agentType}:unknown`;
  }

  const agent = registryAgentsById[input.agentType];
  if (!agent) {
    return `registry:${input.agentType}:unknown`;
  }

  return `${agent.id}@${agent.version}`;
}

/**
 * Runtime-override path that replaces each managed builtin runtime, or `null`
 * when the builtin has none. Declared exhaustively so a new managed builtin
 * fails to compile until someone decides here how its overrides change the
 * launched binary, because an unconsidered override would silently keep
 * answering capability refreshes from the managed runtime's cached entry.
 */
const MANAGED_BUILTIN_RUNTIME_OVERRIDE_PATH_KEYS = {
  antigravity: 'antigravityPath',
  kimi: 'kimiPath',
  grok: 'grokPath',
  devin: 'devinPath',
  claude: 'claudeCodeExecutable',
  codex: 'codexPath',
  // Pi keeps its managed adapter binary; piPath overrides the CLI the adapter
  // spawns via LODY_PI_PATH and takes part in the override cache suffix.
  pi: null,
} as const satisfies Record<ManagedBuiltinAgentType, keyof BuiltinRuntimeOverrides | null>;

/**
 * The `capabilitySourceVersion` a real probe would stamp, resolved without
 * starting an agent, downloading a runtime, or touching the network.
 *
 * `undefined` means the version cannot be named without doing that work — a
 * managed runtime that is not installed yet has no version to key on, and
 * substituting the bundled target version would let a cached entry outlive an
 * install that never happened. Callers must treat `undefined` as "probe".
 */
export async function resolveExpectedAcpCapabilitySourceVersion(
  input: ResolveACPSettingInput
): Promise<string | undefined> {
  if (input.cliType === 'builtin' && input.agentType === 'sorbet') {
    // The tag may move without changing the launch spec, and the build stamped into a
    // cached entry is provenance only. Always probe on refresh.
    return undefined;
  }
  if (input.cliType !== 'builtin' || !isManagedBuiltinAgentType(input.agentType)) {
    return getAcpCapabilitySourceVersion(input);
  }
  const overrideKey = MANAGED_BUILTIN_RUNTIME_OVERRIDE_PATH_KEYS[input.agentType];
  if (overrideKey && trimRuntimeOverride(input.runtimeOverrides?.[overrideKey])) {
    // An override launches the user's own binary; the launcher stamps the static
    // adapter version plus the override suffix, never a managed runtime version.
    return getAcpCapabilitySourceVersion(input);
  }
  const runtime = getManagedBuiltinRuntimeByAgentType(input.agentType);
  if (!runtime) {
    return undefined;
  }
  const status = await getManagedAgentRuntimeManager().getRuntimeStatus(runtime.runtimeName);
  if (status.kind !== 'installed') {
    return undefined;
  }
  if (
    input.agentType === 'pi' &&
    (input.runtimeOverrides?.piExtensions?.length ?? 0) > 0 &&
    status.version !== status.targetVersion
  ) {
    // With extensions the launcher calls ensureCurrentRuntime, which installs the
    // target version before starting; an older installed version is not what a
    // probe would run, so it cannot name the version a probe would stamp.
    return undefined;
  }
  if (status.updateAvailable) {
    // Mirror resolveManagedRuntimeForLaunch: discovering a newer runtime is the
    // launch path's job today, and answering from the cache must not be the
    // reason a managed runtime stops updating on an otherwise idle machine.
    scheduleManagedRuntimeUpdate(runtime.runtimeName);
  }
  return getAcpCapabilitySourceVersion(input, status.version);
}

export function resolveRegistryAgentACPSetting(agent: RegistryAcpAgent): ResolvedACPSetting {
  if (agent.distribution.local?.command) {
    const args = [...(agent.distribution.local.args ?? [])];
    return {
      status: {
        agent: `${agent.name}@${agent.version}`,
        command: agent.distribution.local.command,
      },
      exec: {
        command: agent.distribution.local.command,
        args,
        env: agent.distribution.local.env,
      },
    };
  }

  if (agent.distribution.npx?.package) {
    const npxDistribution = agent.distribution.npx;
    const packageSpec = resolveRegistryNpxPackage(npxDistribution);
    const args = [
      ...(npxDistribution.registry ? [`--registry=${npxDistribution.registry}`] : []),
      NPX_CACHE_MODE_ARG,
      '-y',
      packageSpec,
      ...(npxDistribution.args ?? []),
    ];
    return {
      status: { agent: `${agent.name}@${agent.version}`, command: 'npx' },
      exec: {
        command: 'npx',
        args,
        env: npxDistribution.env,
      },
    };
  }

  if (agent.distribution.uvx?.package) {
    const args = [agent.distribution.uvx.package, ...(agent.distribution.uvx.args ?? [])];
    return {
      status: { agent: `${agent.name}@${agent.version}`, command: 'uvx' },
      exec: {
        command: 'uvx',
        args,
        env: agent.distribution.uvx.env,
      },
    };
  }

  if (agent.distribution.binary && Object.keys(agent.distribution.binary).length > 0) {
    // Binary distributions require an async download/unpack step; the caller must
    // go through resolveACPProcessLaunchAsync (which routes to the binary manager)
    // rather than this synchronous resolver.
    throw new Error(
      `Registry ACP ${agent.id} ships only a binary distribution; resolve it via resolveACPProcessLaunchAsync`
    );
  }

  throw new Error(`Registry ACP ${agent.id} has no supported launcher`);
}

function resolveRegistryACPSetting(agentType: string): ResolvedACPSetting {
  const agent = registryAgentsById[agentType];
  if (!agent) {
    throw new Error(`Unknown registry ACP type: ${agentType}`);
  }
  return resolveRegistryAgentACPSetting(agent);
}

export function resolveCustomACPSetting(
  agentType: string,
  customAcp: CustomAcpLaunchSpec | undefined
): ResolvedACPSetting {
  const configured = customAcp?.command.trim();
  if (!configured) {
    throw new Error(`Custom ACP ${agentType} has no launch command configured`);
  }
  // The launch command is typed by a human, so it can start with `~`. spawn()
  // does not expand it and the agent would fail to start with ENOENT.
  const command = expandHomePath(configured);
  return {
    status: { agent: `custom:${agentType}`, command },
    exec: { command, args: [...(customAcp?.args ?? [])] },
  };
}

export function resolveACPSetting(input: ResolveACPSettingInput): ResolvedACPSetting {
  if (input.cliType === 'builtin') {
    return resolveBuiltinACPSetting(input.agentType);
  }
  if (input.cliType === 'registry') {
    return resolveRegistryACPSetting(input.agentType);
  }
  if (input.cliType === 'custom') {
    return resolveCustomACPSetting(input.agentType, input.customAcp);
  }
  throw new Error(`Unsupported ACP cliType: ${input.cliType as string}`);
}

export function expandHomePath(pathValue: string, homeDir = homedir()): string {
  if (!homeDir) return pathValue;
  if (pathValue === '~' || pathValue === '$HOME' || pathValue === '${HOME}') {
    return homeDir;
  }
  if (pathValue.startsWith('~/') || pathValue.startsWith('~\\')) {
    return join(homeDir, pathValue.slice(2));
  }
  if (pathValue.startsWith('$HOME/') || pathValue.startsWith('$HOME\\')) {
    return join(homeDir, pathValue.slice('$HOME/'.length));
  }
  if (pathValue.startsWith('${HOME}/') || pathValue.startsWith('${HOME}\\')) {
    return join(homeDir, pathValue.slice('${HOME}/'.length));
  }
  return pathValue;
}

const AGENT_HOME_PATH_ENV_KEYS = [
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_EXECUTABLE',
  'CLAUDE_CODE_HOST_CREDS_FILE',
  'CODEX_HOME',
  'GROK_HOME',
  'GROK_CONFIG',
  'KIMI_CODE_HOME',
  'PI_CODING_AGENT_DIR',
  'MINIMAX_DATA_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
] as const;

/**
 * Expands leading `~`, `$HOME`, and `${HOME}` in filesystem-path environment
 * variables configured in Lody's Agent Config UI. Unlike a terminal shell,
 * JSON/UI environment maps do not undergo shell word expansion before `spawn()`,
 * and downstream SDKs (such as `@anthropic-ai/claude-agent-sdk` reading
 * `CLAUDE_CONFIG_DIR`) treat unexpanded `$HOME/...` or `~/.claude-...` as
 * non-absolute paths.
 */
export function normalizeAgentProcessEnv(
  env: NodeJS.ProcessEnv,
  homeDir = env.HOME?.trim() || homedir()
): NodeJS.ProcessEnv {
  let out: NodeJS.ProcessEnv | undefined;
  for (const key of AGENT_HOME_PATH_ENV_KEYS) {
    const raw = env[key];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) {
      if (key === 'CLAUDE_CONFIG_DIR') {
        out ??= { ...env };
        delete out[key];
      }
      continue;
    }
    const expanded = expandHomePath(trimmed, homeDir);
    const normalized = key === 'CLAUDE_CONFIG_DIR' ? resolve(expanded) : expanded;
    if (normalized !== raw) {
      out ??= { ...env };
      out[key] = normalized;
    }
  }
  return out ?? env;
}

function trimRuntimeOverride(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? resolve(expandHomePath(trimmed)) : undefined;
}

function scheduleManagedRuntimeUpdate(name: ManagedRuntimeName): void {
  try {
    getManagedRuntimeUpdateCoordinator().enqueue(name);
  } catch (error) {
    try {
      getLogger('managed-runtime').warn(
        `Skipping background update schedule for ${name}: ${error instanceof Error ? error.message : String(error)}`
      );
    } catch {}
  }
}

async function resolveManagedRuntimeForLaunch(
  name: ManagedRuntimeName,
  input: Pick<ResolveACPProcessLaunchInput, 'onManagedRuntimeProgress' | 'signal'>
): Promise<ManagedRuntimeLaunch> {
  const launch = await getManagedAgentRuntimeManager().resolveRuntimeForLaunch(name, {
    onProgress: input.onManagedRuntimeProgress,
    signal: input.signal,
  });
  if (launch.updateAvailable) {
    scheduleManagedRuntimeUpdate(name);
  }
  return launch;
}

export function resolveCliAdapterEntry(
  adapter:
    | 'claude-acp'
    | 'codex-acp'
    | 'deepseek-acp'
    | 'grok-acp'
    | 'devin-acp'
    | 'minimax-acp'
    | 'omp-acp'
): [string] {
  const argvEntry = process.argv[1] ? resolve(process.argv[1]) : undefined;
  const candidates: string[] = [];
  if (argvEntry) {
    candidates.push(resolve(dirname(argvEntry), `${adapter}.js`));
  }
  const importDir = dirname(fileURLToPath(import.meta.url));
  candidates.push(resolve(importDir, `${adapter}.js`));
  candidates.push(resolve(importDir, '..', `${adapter}.js`));

  const entry = candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
  if (!entry) {
    throw new Error(`Unable to resolve bundled ${adapter} entry`);
  }
  return [entry];
}

async function resolveBuiltinACPProcessLaunch(
  input: ResolveACPProcessLaunchInput,
  modelCatalog?: readonly DeepSeekHarnessCatalogModel[]
): Promise<ResolvedACPProcessLaunch> {
  if (!isBuiltinAgentType(input.agentType)) {
    throw new Error(`Unsupported builtin ACP type: ${input.agentType}`);
  }
  if (input.agentType === 'deepseek') {
    const [adapterPath] = resolveCliAdapterEntry('deepseek-acp');
    const launch = await resolveDeepSeekHarnessProcessLaunch({
      adapterPath,
      providerId: input.agentConfigId,
      extraArgs: input.extraArgs,
      modelCatalog,
    });
    return {
      ...launch,
      capabilitySourceVersion: getAcpCapabilitySourceVersion(input),
    };
  }
  if (input.agentType === 'sorbet') {
    const sorbetSpec = getBuiltinLaunchSpec('sorbet');
    return {
      command: getCliNodeExecutable(),
      args: [resolveSorbetStdioEntry(), ...sorbetSpec.defaultArgs, ...(input.extraArgs ?? [])],
      // Sorbet owns its store: `SORBET_DATA_DIR`, then `~/.sorbet`. Lody never
      // supplies a custom data directory and only reaches the store through
      // bounded credentials operations; never parse, rewrite, export or preview it.
      env: { ...sorbetSpec.staticEnv },
      capabilitySourceVersion: getAcpCapabilitySourceVersion(
        input,
        undefined,
        resolveSorbetInstalledAcpVersion()
      ),
    };
  }
  if (input.agentType === 'dimcode') {
    const dimcodeSpec = getBuiltinLaunchSpec('dimcode');
    return {
      command: dimcodeSpec.command ?? 'dimcode',
      args: [...dimcodeSpec.defaultArgs, ...(input.extraArgs ?? [])],
      // Version changes belong to the user, including standalone installations.
      env: { ...dimcodeSpec.staticEnv },
      capabilitySourceVersion: getAcpCapabilitySourceVersion(input),
    };
  }
  if (input.agentType === 'omp') {
    const spec = getBuiltinLaunchSpec('omp');
    return {
      command: getCliNodeExecutable(),
      args: [...resolveCliAdapterEntry('omp-acp'), ...spec.defaultArgs, ...(input.extraArgs ?? [])],
      requiredUserCli: spec.command,
      capabilitySourceVersion: getAcpCapabilitySourceVersion(input),
    };
  }
  if (input.agentType === 'minimax') {
    return {
      command: getCliNodeExecutable(),
      args: [...resolveCliAdapterEntry('minimax-acp'), ...(input.extraArgs ?? [])],
      capabilitySourceVersion: getAcpCapabilitySourceVersion(input),
    };
  }
  if (input.agentType === 'bub') {
    const bubSpec = getBuiltinLaunchSpec('bub');
    // Bub ships its own `bub acp` ACP server and is installed by the user
    // (`bub install bub-acp-server`). Lody neither downloads nor versions it;
    // when the command is missing the spawn fails and the UI points at the
    // install guide. `bub` is resolved from the same augmented PATH as other
    // user-installed local ACP agents.
    return {
      command: bubSpec.command ?? 'bub',
      args: [...bubSpec.defaultArgs, ...(input.extraArgs ?? [])],
      capabilitySourceVersion: getAcpCapabilitySourceVersion(input),
    };
  }
  if (!isManagedBuiltinAgentType(input.agentType)) {
    throw new Error(`Unsupported managed builtin ACP type: ${input.agentType}`);
  }
  if (input.agentType === 'antigravity') {
    const spec = getBuiltinLaunchSpec('antigravity');
    const overridePath = trimRuntimeOverride(input.runtimeOverrides?.antigravityPath);
    const runtime = overridePath
      ? { command: overridePath, version: undefined }
      : await resolveManagedRuntimeForLaunch('antigravity', input);
    return {
      command: runtime.command,
      args: [
        ...spec.defaultArgs,
        ...(input.runtimeOverrides?.antigravitySkipPermissions === true
          ? ['--dangerously-skip-permissions']
          : []),
        ...(input.extraArgs ?? []),
      ],
      env: { ...spec.staticEnv },
      capabilitySourceVersion: getAcpCapabilitySourceVersion(input, runtime.version),
    };
  }
  if (input.agentType === 'pi') {
    const spec = getBuiltinLaunchSpec('pi');
    const extensions = (input.runtimeOverrides?.piExtensions ?? []).map((extPath) =>
      resolvePiExtensionPath(extPath)
    );
    if (extensions.length && !PI_EXTENSIONS_SUPPORTED) {
      throw new Error(
        'This Pi runtime does not support selected extensions. Update the managed runtime.'
      );
    }
    const runtime = extensions.length
      ? await getManagedAgentRuntimeManager().ensureCurrentRuntime('pi', {
          onProgress: input.onManagedRuntimeProgress,
          signal: input.signal,
        })
      : await resolveManagedRuntimeForLaunch('pi', input);
    // The managed runtime is the Pi ACP adapter; piPath overrides the Pi CLI
    // the adapter spawns via LODY_PI_PATH. The empty string intentionally
    // shadows inherited values; the adapter's trim-falsy check treats it as
    // unset, so do not revert to a conditional undefined env.
    const piPath = trimRuntimeOverride(input.runtimeOverrides?.piPath);
    const exeEnvKey = spec.exeEnvKey ?? 'LODY_PI_PATH';
    return {
      command: getCliNodeExecutable(),
      args: [
        runtime.command,
        ...extensions.flatMap((path) => ['-e', path]),
        ...(input.extraArgs ?? []),
      ],
      env: { [exeEnvKey]: piPath ?? '' },
      capabilitySourceVersion: getAcpCapabilitySourceVersion(input, runtime.version),
    };
  }
  if (input.agentType === 'kimi') {
    const spec = getBuiltinLaunchSpec('kimi');
    const overridePath = trimRuntimeOverride(input.runtimeOverrides?.kimiPath);
    const runtime = overridePath
      ? { command: overridePath, version: undefined }
      : await resolveManagedRuntimeForLaunch('kimi-code', input);
    return {
      command: overridePath ? runtime.command : getCliNodeExecutable(),
      args: overridePath
        ? [...spec.defaultArgs, ...(input.extraArgs ?? [])]
        : [runtime.command, ...spec.defaultArgs, ...(input.extraArgs ?? [])],
      env: { ...spec.staticEnv },
      capabilitySourceVersion: getAcpCapabilitySourceVersion(input, runtime.version),
    };
  }
  const agentType = input.agentType;
  const spec = getBuiltinLaunchSpec(agentType);
  const runtimeName = spec.runtimeName as ManagedRuntimeName;
  const executableEnv = spec.exeEnvKey!;
  const overridePath = trimRuntimeOverride(
    input.runtimeOverrides?.[MANAGED_BUILTIN_RUNTIME_OVERRIDE_PATH_KEYS[agentType]]
  );
  const runtime = overridePath
    ? { command: overridePath, version: undefined }
    : await resolveManagedRuntimeForLaunch(runtimeName, input);
  return {
    command: getCliNodeExecutable(),
    args: [
      ...resolveCliAdapterEntry(`${agentType}-acp`),
      ...spec.defaultArgs,
      ...(input.extraArgs ?? []),
    ],
    env: {
      [executableEnv]: runtime.command,
      ...spec.staticEnv,
    },
    capabilitySourceVersion: getAcpCapabilitySourceVersion(input, runtime.version),
  };
}

/**
 * Resolves the trusted provider CLI used for builtin authentication. Claude and
 * Codex keep credentials in their own stores, so authentication runs their
 * official managed binaries directly instead of going through the ACP adapter.
 * Kimi exposes login through its ACP entry point. Kimi and Grok have no
 * separate status command that Lody can probe.
 */
export async function resolveBuiltinAuthenticationProcessLaunch(
  input: ResolveBuiltinAuthenticationProcessLaunchInput
): Promise<ResolvedACPProcessLaunch | null> {
  if (input.cliType !== 'builtin' || !isManagedBuiltinAgentType(input.agentType)) {
    throw new Error(`Unsupported builtin authentication type: ${input.agentType}`);
  }

  if (input.agentType === 'devin') {
    if (input.action === 'status') return null;
    throw new Error(`${input.agentType} authentication uses the ACP authentication flow.`);
  }
  if (input.agentType === 'pi') {
    if (input.action === 'status') return null;
    throw new Error(
      'Configure Pi credentials through provider environment variables or Pi settings.'
    );
  }

  if (input.agentType === 'antigravity') {
    if (input.action === 'status') return null;
    const spec = getBuiltinLaunchSpec('antigravity');
    const overridePath = trimRuntimeOverride(input.runtimeOverrides?.antigravityPath);
    const runtime = overridePath
      ? { command: overridePath }
      : await resolveManagedRuntimeForLaunch('antigravity', input);
    return {
      command: runtime.command,
      args: [...(spec.authArgs?.login ?? ['acp', '--login', '--disable-telemetry'])],
      env: { ...spec.staticEnv },
    };
  }

  if (input.agentType === 'kimi') {
    if (input.action === 'status') return null;
    const { capabilitySourceVersion: _capabilitySourceVersion, ...launch } =
      await resolveBuiltinACPProcessLaunch({
        ...input,
        extraArgs: ['--login'],
      });
    return launch;
  }

  if (input.agentType === 'codex') {
    const spec = getBuiltinLaunchSpec('codex');
    const overridePath = trimRuntimeOverride(input.runtimeOverrides?.codexPath);
    const codexPath =
      overridePath ?? (await resolveManagedRuntimeForLaunch('codex', input)).command;
    const args =
      input.action === 'login'
        ? [...(spec.authArgs?.login ?? ['login', '--device-auth'])]
        : [...(spec.authArgs?.status ?? ['login', 'status'])];
    return { command: codexPath, args };
  }
  if (input.agentType === 'grok') {
    if (input.action === 'status') return null;
    const spec = getBuiltinLaunchSpec('grok');
    const overridePath = trimRuntimeOverride(input.runtimeOverrides?.grokPath);
    const grokPath =
      overridePath ?? (await resolveManagedRuntimeForLaunch('grok-build', input)).command;
    return {
      command: grokPath,
      args: [...(spec.authArgs?.login ?? ['login', '--device-auth'])],
      env: { ...spec.staticEnv },
    };
  }

  const claudeSpec = getBuiltinLaunchSpec('claude');
  const overridePath = trimRuntimeOverride(input.runtimeOverrides?.claudeCodeExecutable);
  const claudePath =
    overridePath ?? (await resolveManagedRuntimeForLaunch('claude-code', input)).command;
  return {
    command: claudePath,
    args:
      input.action === 'login'
        ? [...(claudeSpec.authArgs?.login ?? ['auth', 'login', '--claudeai'])]
        : [...(claudeSpec.authArgs?.status ?? ['auth', 'status', '--json'])],
  };
}

export function resolveACPProcessLaunch(
  input: ResolveACPProcessLaunchInput
): ResolvedACPProcessLaunch {
  const setting = resolveACPSetting(input);
  return {
    command: setting.exec.command,
    args: [...setting.exec.args, ...(input.extraArgs ?? [])],
    env: setting.exec.env,
    capabilitySourceVersion: getAcpCapabilitySourceVersion(input),
  };
}

/**
 * Async launch resolution. Identical to {@link resolveACPProcessLaunch} for
 * builtin/npx/uvx/local agents, but for a registry agent whose only launcher is
 * a `binary` distribution it first ensures the platform binary is downloaded and
 * unpacked (via the ACP binary manager), then returns the resolved executable.
 *
 * All process-spawning paths must use this; the synchronous resolver throws for
 * binary-only agents because the download cannot happen synchronously.
 */
export async function resolveACPProcessLaunchAsync(
  input: ResolveACPProcessLaunchInput
): Promise<ResolvedACPProcessLaunch> {
  if (input.cliType === 'builtin') {
    const gateway = input.magpieGatewayUrl;
    // The DeepSeek Harness composes its profile from the launch inputs, so its
    // gateway catalog must be known before the launch resolves. Other builtins
    // keep resolving their runtime first and receive the same env afterwards.
    const earlyMagpie =
      gateway && input.agentType === 'deepseek'
        ? await prepareMagpieRuntime(input.agentType, gateway, input.signal)
        : undefined;
    const launch = await resolveBuiltinACPProcessLaunch(input, earlyMagpie?.modelCatalog);
    if (!gateway) return launch;
    const magpie =
      earlyMagpie ?? (await prepareMagpieRuntime(input.agentType, gateway, input.signal));
    return {
      ...launch,
      env: { ...launch.env, ...magpie.env },
      args: [...launch.args, ...magpie.args],
    };
  }
  if (input.cliType === 'registry') {
    const agent = registryAgentsById[input.agentType];
    if (agent && getRegistryAcpLaunchKind(agent.distribution) === 'binary') {
      const launch = await getAcpBinaryManager().ensureBinary(agent, { signal: input.signal });
      return {
        command: launch.command,
        args: [...launch.args, ...(input.extraArgs ?? [])],
        env: launch.env,
        capabilitySourceVersion: getAcpCapabilitySourceVersion(input),
      };
    }
  }
  return resolveACPProcessLaunch(input);
}

export function mergeACPProcessEnv(
  launch: Pick<ResolvedACPProcessLaunch, 'env'>,
  baseEnv: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  return launch.env ? { ...baseEnv, ...launch.env } : baseEnv;
}

function getPathEnvKey(env: NodeJS.ProcessEnv): string {
  if (process.platform !== 'win32') {
    return 'PATH';
  }
  return Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'Path';
}

function normalizePathEntry(entry: string): string {
  const normalized = normalize(entry);
  return normalized.length > 1 ? normalized.replace(/[\\/]+$/, '') : normalized;
}

/**
 * Returns the base PATH's first entry when it is a `gh` shim dir. The shim (and its
 * sibling `git` transport) is what selects per-command GitHub credentials; a native
 * `gh` found earlier in PATH runs without them. Agent shells (Claude Code's shell
 * snapshot) inherit this order verbatim, so `BASH_ENV` alone cannot restore it.
 * Only a LEADING entry counts: `prependGhShimBinDirToPath` puts the session's own
 * dir first, while a shim dir elsewhere may be another workspace's, inherited by a
 * daemon started inside a Lody agent, and must never be promoted.
 */
function getLeadingGhShimBinDir(parts: string[]): string | undefined {
  const first = parts[0];
  if (first === undefined) {
    return undefined;
  }
  return dirname(normalizePathEntry(first)) === normalizePathEntry(getGhShimSessionBinRoot())
    ? first
    : undefined;
}

function withLeadingEntry(parts: string[], leading: string | undefined): string[] {
  if (leading === undefined) {
    return parts;
  }
  const normalized = normalizePathEntry(leading);
  return [leading, ...parts.filter((entry) => normalizePathEntry(entry) !== normalized)];
}

export function getDefaultAcpPathEntries(homeDir = homedir(), agentType?: string): string[] {
  if (!homeDir) {
    return [];
  }
  const relativeDirs =
    agentType === 'kimi' || agentType === 'kimi-code'
      ? [KIMI_CODE_ACP_PATH_RELATIVE_DIR, ...DEFAULT_ACP_PATH_RELATIVE_DIRS]
      : DEFAULT_ACP_PATH_RELATIVE_DIRS;
  return relativeDirs.map((relativeDir) => join(homeDir, relativeDir));
}

export function withDefaultAcpPathEntries(
  env: NodeJS.ProcessEnv,
  agentType?: string
): NodeJS.ProcessEnv {
  const normalizedEnv = normalizeAgentProcessEnv(env);
  const defaultEntries = getDefaultAcpPathEntries(homedir(), agentType);
  if (defaultEntries.length === 0) {
    return normalizedEnv;
  }

  const pathKey = getPathEnvKey(normalizedEnv);
  const currentParts = (normalizedEnv[pathKey] ?? '').split(delimiter).filter(Boolean);
  const defaultEntrySet = new Set(defaultEntries.map(normalizePathEntry));
  const currentWithoutDefaults = currentParts.filter(
    (entry) => !defaultEntrySet.has(normalizePathEntry(entry))
  );
  const nextPath = withLeadingEntry(
    [...defaultEntries, ...currentWithoutDefaults],
    getLeadingGhShimBinDir(currentParts)
  ).join(delimiter);

  if (normalizedEnv[pathKey] === nextPath) {
    return normalizedEnv;
  }

  return {
    ...normalizedEnv,
    [pathKey]: nextPath,
  };
}

/**
 * Overlay a login-shell environment (see `getLoginShellEnvLegacy`) onto a base env when
 * spawning ACP agents.
 *
 * - Non-PATH vars: base wins. The base carries lody-injected values (e.g.
 *   `CODEX_HOME`, `LODY_*`) that must not be clobbered; the shell env only fills
 *   in vars the base process never had.
 * - PATH: union with the shell entries first, so user-installed agent binaries
 *   resolve from wherever the user actually put them (homebrew/cargo/volta/asdf/
 *   `~/.local/bin`/...). A GUI/daemon launch inherits a minimal PATH, so without
 *   this `opencode acp` & friends fail with ENOENT. Base-only entries (e.g.
 *   runtime-injected `node_modules/.bin`) are appended so nothing is lost. The
 *   one exception is a `gh` shim dir leading the base PATH, which stays first
 *   (`getLeadingGhShimBinDir`).
 *
 * Hardcoding a few dirs (see `withDefaultAcpPathEntries`) was rejected: it cannot
 * cover the open-ended set of locations different users install tools into.
 */
export function mergeLoginShellEnv(
  base: NodeJS.ProcessEnv,
  shellEnv: NodeJS.ProcessEnv | null | undefined
): NodeJS.ProcessEnv {
  if (!shellEnv || Object.keys(shellEnv).length === 0) {
    return normalizeAgentProcessEnv(base);
  }

  const merged: NodeJS.ProcessEnv = { ...shellEnv, ...base };

  const pathKey = getPathEnvKey(base);
  const shellPathKey = getPathEnvKey(shellEnv);
  const shellParts = (shellEnv[shellPathKey] ?? '').split(delimiter).filter(Boolean);
  const baseParts = (base[pathKey] ?? '').split(delimiter).filter(Boolean);

  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const entry of [...shellParts, ...baseParts]) {
    const normalized = normalizePathEntry(entry);
    if (seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    ordered.push(entry);
  }

  if (ordered.length > 0) {
    merged[pathKey] = withLeadingEntry(ordered, getLeadingGhShimBinDir(baseParts)).join(delimiter);
  }

  return normalizeAgentProcessEnv(merged);
}
