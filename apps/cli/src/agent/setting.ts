import { getCliNodeExecutable } from '@/lib/managed-daemon-release';
import { existsSync } from 'node:fs';
import { prepareMagpieRuntime } from './magpie-runtime';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { delimiter, dirname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { inspectNpxInstallState } from './npx-cache';

import {
  type AgentConfigCliType,
  DEEPSEEK_HARNESS_BASE_URL_ENV,
  type BuiltinRuntimeOverrides,
  type CliType,
  type CustomAcpLaunchSpec,
  getBuiltinRuntimeOverrideSourceVersionSuffix,
  getRegistryAcpLaunchKind,
  getManagedBuiltinRuntimeByAgentType,
  hasDirectLaunchCommandOverride,
  isBuiltinAgentType,
  isLaunchCommandWrapper,
  isManagedBuiltinAgentType,
  LAUNCH_COMMAND_PLACEHOLDER,
  type ManagedBuiltinAgentType,
  REGISTRY_ACP_AGENTS,
  type RegistryAcpAgent,
  type RegistryNpxDistribution,
  serializeCustomAcpLaunchSpec,
} from '@lody/shared';

import { getAcpBinaryManager } from '@/agent/acp-binary-manager';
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
import {
  DEEPSEEK_HARNESS_CAPABILITY_SOURCE_VERSION,
  resolveDeepSeekHarnessProcessLaunch,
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
    args: [
      '-c',
      'shell_environment_policy.ignore_default_excludes=true',
      '-c',
      'features.goals=true',
    ],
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
/**
 * Sorbet ships runtime fixes on its own cadence, so Lody launches the dist-tag and never
 * pins a version. The tag names the requested install, not the build that runs: the
 * capability source version below reports the installed version when the npx cache can
 * name it and falls back to this tag when it cannot.
 */
const SORBET_ACP_PACKAGE_NAME = '@sorbetai/acp';
const SORBET_ACP_DIST_TAG = 'alpha';
const SORBET_ACP_PACKAGE = `${SORBET_ACP_PACKAGE_NAME}@${SORBET_ACP_DIST_TAG}`;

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
  REGISTRY_ACP_AGENTS.map((agent) => [agent.id, agent])
);
// Keep existing providers and stored turns runnable until their owner chooses
// migration. This compatibility entry is deliberately absent from the catalog.
registryAgentsById['antigravity-acp'] = {
  id: 'antigravity-acp',
  name: 'Antigravity ACP (Legacy)',
  version: '1.5.0',
  description: 'Google’s AI coding agent',
  icon: 'https://cdn.agentclientprotocol.com/registry/v1/latest/antigravity-acp.svg',
  distribution: {
    binary: {
      'darwin-aarch64': {
        archive:
          'https://dl.google.com/agy-extensions/releases/macos/agy-acp-server-1.5.0-darwin-arm64.zip',
        cmd: './agy_acp_server.par',
      },
      'darwin-x86_64': {
        archive:
          'https://dl.google.com/agy-extensions/releases/macos/agy-acp-server-1.5.0-darwin-x86_64.zip',
        cmd: './agy_acp_server.par',
      },
      'linux-x86_64': {
        archive:
          'https://dl.google.com/agy-extensions/releases/linux/agy-acp-server-1.5.0-linux-x86_64.zip',
        cmd: './agy_acp_server.par',
        args: ['--uid='],
      },
      'linux-aarch64': {
        archive:
          'https://dl.google.com/agy-extensions/releases/linux/agy-acp-server-1.5.0-linux-arm64.zip',
        cmd: './agy_acp_server.par',
        args: ['--uid='],
      },
      'windows-x86_64': {
        archive:
          'https://dl.google.com/agy-extensions/releases/windows/agy-acp-server-1.5.0-windows-x86_64.zip',
        cmd: './agy_acp_server.exe',
      },
      'windows-aarch64': {
        archive:
          'https://dl.google.com/agy-extensions/releases/windows/agy-acp-server-1.5.0-windows-arm64.zip',
        cmd: './agy_acp_server.exe',
      },
    },
  },
};
registryAgentsById['pi-acp'] = {
  id: 'pi-acp',
  name: 'Pi ACP (legacy)',
  version: '0.0.33',
  distribution: { npx: { package: 'pi-acp@0.0.33' } },
};

// Removed from discovery only: persisted registry providers retain their launch contract.
for (const id of ['kimi', 'kimi-code']) {
  registryAgentsById[id] = {
    id,
    name: id === 'kimi' ? 'Kimi CLI' : 'Kimi Code CLI',
    version: 'local',
    distribution: { local: { command: 'kimi', args: ['acp'], versionArgs: ['-V'] } },
  };
}
registryAgentsById.dimcode = {
  id: 'dimcode',
  name: 'DimCode',
  version: '0.5.12',
  distribution: { npx: { package: 'dimcode@0.5.12', args: ['acp'] } },
};
registryAgentsById.devin = {
  id: 'devin',
  name: 'Devin',
  version: '3000.12.28',
  distribution: {
    binary: Object.fromEntries(
      (
        [
          ['darwin-aarch64', 'aarch64-apple-darwin'],
          ['darwin-x86_64', 'x86_64-apple-darwin'],
          ['linux-aarch64', 'aarch64-unknown-linux'],
          ['linux-x86_64', 'x86_64-unknown-linux'],
          ['windows-aarch64', 'aarch64-pc-windows'],
          ['windows-x86_64', 'x86_64-pc-windows'],
        ] as const
      ).map(([platform, target]) => [
        platform,
        {
          archive: `https://static.devin.ai/cli/3000.12.28/devin-3000.12.28-${target}.${platform.startsWith('windows-') ? 'zip' : 'tar.gz'}`,
          cmd: platform.startsWith('windows-') ? './bin/devin.exe' : './bin/devin',
          args: ['acp'],
        },
      ])
    ),
  },
};

export function resolveBuiltinACPSetting(agentType: string): ResolvedACPSetting {
  if (!isBuiltinAgentType(agentType)) {
    throw new Error(`Unsupported builtin ACP type: ${agentType}`);
  }

  const builtinType = agentType;
  throw new Error(
    `Builtin ${builtinType} requires resolveACPProcessLaunchAsync because launch preparation is asynchronous`
  );
}

/**
 * The Sorbet build an npx launch would run, when the local cache can name it.
 *
 * `@sorbetai/acp@alpha` names the requested install, so a capability entry stamped
 * with the tag cannot say which build produced it. Reading the installed
 * `package.json` version fixes that for provenance and for future targeted
 * invalidations, while a cold or ambiguous cache falls back to the tag instead of
 * asserting a build Lody has not observed. Nothing keys a cache hit on this value:
 * `resolveExpectedAcpCapabilitySourceVersion` always re-probes Sorbet.
 */
function resolveSorbetInstalledAcpVersion(): string | undefined {
  const state = inspectNpxInstallState(SORBET_ACP_PACKAGE_NAME, SORBET_ACP_DIST_TAG);
  return state.kind === 'ready' ? state.resolvedVersion : undefined;
}

export function getAcpCapabilitySourceVersion(
  input: ResolveACPSettingInput,
  managedRuntimeVersion?: string,
  /** The Sorbet build the npx cache would run; omitted when it cannot be named. */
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
    return `${prefix}+magpie-v1:${createHash('sha256').update(gateway).digest('hex').slice(0, 12)}${suffix}`;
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
          ? `${formatBuiltinCodexCapabilitySourceVersion(managedRuntimeVersion)}${runtimeOverrideSuffix}`
          : `${BUILTIN_CODEX_CAPABILITY_SOURCE_VERSION}${runtimeOverrideSuffix}`;
      }
      if (input.agentType === 'claude') {
        return managedRuntimeVersion
          ? `builtin-claude-acp:${CLAUDE_ACP_ADAPTER_VERSION}+agent-sdk:${CLAUDE_AGENT_SDK_VERSION}+claude-code:${managedRuntimeVersion}${runtimeOverrideSuffix}`
          : `${BUILTIN_CLAUDE_CAPABILITY_SOURCE_VERSION}${runtimeOverrideSuffix}`;
      }
      if (input.agentType === 'kimi') {
        return managedRuntimeVersion
          ? `builtin-kimi:${managedRuntimeVersion}${runtimeOverrideSuffix}`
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
          ? `builtin-grok-acp:${GROK_ACP_ADAPTER_VERSION}+official-grok:${managedRuntimeVersion}${runtimeOverrideSuffix}`
          : `${BUILTIN_GROK_CAPABILITY_SOURCE_VERSION}${runtimeOverrideSuffix}`;
      }
      if (input.agentType === 'deepseek') {
        const baseUrl = input.env?.[DEEPSEEK_HARNESS_BASE_URL_ENV];
        return baseUrl?.trim()
          ? `${DEEPSEEK_HARNESS_CAPABILITY_SOURCE_VERSION}+endpoint:${createHash('sha256').update(baseUrl).digest('hex').slice(0, 12)}`
          : DEEPSEEK_HARNESS_CAPABILITY_SOURCE_VERSION;
      }
      if (input.agentType === 'sorbet') {
        return `builtin-sorbet:${SORBET_ACP_PACKAGE_NAME}@${sorbetInstalledVersion ?? SORBET_ACP_DIST_TAG}+auth-discovery:1${runtimeOverrideSuffix}`;
      }
      if (input.agentType === 'dimcode') {
        return `${BUILTIN_DIMCODE_CAPABILITY_SOURCE_VERSION}${runtimeOverrideSuffix}`;
      }
      if (input.agentType === 'bub') {
        // Bub is a user-installed CLI whose version Lody does not own, so the
        // cache key is static. A manual refresh re-probes after an upgrade.
        return `${BUILTIN_BUB_CAPABILITY_SOURCE_VERSION}${runtimeOverrideSuffix}`;
      }
    }
    return `builtin:${input.agentType}:unknown`;
  }

  const agent = registryAgentsById[input.agentType];
  if (!agent) {
    return `registry:${input.agentType}:unknown`;
  }

  return `${agent.id}@${agent.version}${getBuiltinRuntimeOverrideSourceVersionSuffix(input.runtimeOverrides)}`;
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
  if (
    hasDirectLaunchCommandOverride(input.runtimeOverrides) ||
    (overrideKey && trimRuntimeOverride(input.runtimeOverrides?.[overrideKey]))
  ) {
    // An override launches the user's own binary/command; the launcher stamps the static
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
    getManagedRuntimeUpdateCoordinator().enqueue(runtime.runtimeName);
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
  'XDG_CONFIG_HOME',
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
    if (expanded !== raw) {
      out ??= { ...env };
      out[key] = expanded;
    }
  }
  return out ?? env;
}

function trimRuntimeOverride(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? resolve(expandHomePath(trimmed)) : undefined;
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
    getManagedRuntimeUpdateCoordinator().enqueue(name);
  }
  return launch;
}

export function resolveCliAdapterEntry(
  adapter: 'claude-acp' | 'codex-acp' | 'deepseek-acp' | 'grok-acp' | 'devin-acp'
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
  input: ResolveACPProcessLaunchInput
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
    });
    return {
      ...launch,
      capabilitySourceVersion: getAcpCapabilitySourceVersion(input),
    };
  }
  if (input.agentType === 'sorbet') {
    return {
      command: 'npx',
      args: ['-y', SORBET_ACP_PACKAGE, '--no-session-title', ...(input.extraArgs ?? [])],
      env: {
        // Bound npm's registry requests; npm can use cached metadata when offline.
        npm_config_fetch_retries: '0',
        npm_config_fetch_timeout: '5000',
        // Third-party state: the agent owns this store's format, atomicity and migration.
        // Lody only passes the path, and only reaches it through the bounded credentials
        // operations. Never parse, rewrite, export or preview it from Lody.
        SORBET_DATA_DIR: join(getLodyDataDir(), 'sorbet'),
        SORBET_OBSERVABILITY_RECORDING: 'false',
        SORBET_OBSERVABILITY_CONFIG: '',
      },
      capabilitySourceVersion: getAcpCapabilitySourceVersion(
        input,
        undefined,
        resolveSorbetInstalledAcpVersion()
      ),
    };
  }
  if (input.agentType === 'dimcode') {
    return {
      command: 'dimcode',
      args: ['acp', ...(input.extraArgs ?? [])],
      // Version changes belong to the user, including standalone installations.
      env: { DIMCODE_DISABLE_AUTOUPDATE: '1', DIMCODE_AUTOUPDATE: '0' },
      capabilitySourceVersion: getAcpCapabilitySourceVersion(input),
    };
  }
  if (input.agentType === 'bub') {
    // Bub ships its own `bub acp` ACP server and is installed by the user
    // (`bub install bub-acp-server`). Lody neither downloads nor versions it;
    // when the command is missing the spawn fails and the UI points at the
    // install guide. `bub` is resolved from the same augmented PATH as other
    // user-installed local ACP agents.
    return {
      command: 'bub',
      args: ['acp', ...(input.extraArgs ?? [])],
      capabilitySourceVersion: getAcpCapabilitySourceVersion(input),
    };
  }
  if (!isManagedBuiltinAgentType(input.agentType)) {
    throw new Error(`Unsupported managed builtin ACP type: ${input.agentType}`);
  }
  if (input.agentType === 'antigravity') {
    const overridePath = trimRuntimeOverride(input.runtimeOverrides?.antigravityPath);
    const runtime = overridePath
      ? { command: overridePath, version: undefined }
      : await resolveManagedRuntimeForLaunch('antigravity', input);
    return {
      command: runtime.command,
      args: [
        'acp',
        '--process-per-session',
        '--disable-telemetry',
        ...(input.runtimeOverrides?.antigravitySkipPermissions === true
          ? ['--dangerously-skip-permissions']
          : []),
        ...(input.extraArgs ?? []),
      ],
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
      capabilitySourceVersion: getAcpCapabilitySourceVersion(input, runtime.version),
    };
  }
  if (input.agentType === 'pi') {
    const extensions = input.runtimeOverrides?.piExtensions ?? [];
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
    return {
      command: getCliNodeExecutable(),
      args: [
        runtime.command,
        ...extensions.flatMap((path) => ['-e', path]),
        ...(input.extraArgs ?? []),
      ],
      env: { LODY_PI_PATH: piPath ?? '' },
      capabilitySourceVersion: getAcpCapabilitySourceVersion(input, runtime.version),
    };
  }
  if (input.agentType === 'kimi') {
    const overridePath = trimRuntimeOverride(input.runtimeOverrides?.kimiPath);
    const runtime = overridePath
      ? { command: overridePath, version: undefined }
      : await resolveManagedRuntimeForLaunch('kimi-code', input);
    return {
      command: overridePath ? runtime.command : getCliNodeExecutable(),
      args: overridePath
        ? ['acp', ...(input.extraArgs ?? [])]
        : [runtime.command, 'acp', ...(input.extraArgs ?? [])],
      env: {
        KIMI_CODE_NO_AUTO_UPDATE: '1',
      },
      capabilitySourceVersion: getAcpCapabilitySourceVersion(input, runtime.version),
    };
  }
  const agentType = input.agentType;
  const nativeRuntime = {
    codex: ['codex', 'CODEX_PATH'],
    devin: ['devin', 'DEVIN_PATH'],
    grok: ['grok-build', 'GROK_PATH'],
    claude: ['claude-code', 'CLAUDE_CODE_EXECUTABLE'],
  } as const;
  const [runtimeName, executableEnv] = nativeRuntime[agentType];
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
      ...(BuiltinACPSetting[agentType].args ?? []),
      ...(input.extraArgs ?? []),
    ],
    env: {
      [executableEnv]: runtime.command,
      ...(agentType === 'grok' ? { GROK_DISABLE_AUTOUPDATER: '1' } : {}),
    },
    capabilitySourceVersion: getAcpCapabilitySourceVersion(input, runtime.version),
  };
}

function resolveEffectiveLaunchCommand(
  input: Pick<ResolveACPSettingInput, 'cliType' | 'agentType' | 'runtimeOverrides'>
): CustomAcpLaunchSpec | undefined {
  const spec = input.runtimeOverrides?.launchCommand;
  if (!spec?.command.trim()) return undefined;
  if (input.cliType === 'registry') return spec;
  if (input.cliType === 'builtin' && input.agentType !== 'deepseek') return spec;
  return undefined;
}

function resolveDirectLaunchCommand(
  spec: CustomAcpLaunchSpec,
  input: ResolveACPProcessLaunchInput
): ResolvedACPProcessLaunch {
  return {
    command: expandHomePath(spec.command.trim()),
    args: [...(spec.args ?? []), ...(input.extraArgs ?? [])],
    capabilitySourceVersion: getAcpCapabilitySourceVersion(input),
  };
}

function applyWrapperLaunchCommand(
  wrapper: CustomAcpLaunchSpec,
  inner: ResolvedACPProcessLaunch
): ResolvedACPProcessLaunch {
  const rawTokens = [wrapper.command.trim(), ...(wrapper.args ?? [])];
  const expandedTokens: string[] = [];
  for (const token of rawTokens) {
    if (token === LAUNCH_COMMAND_PLACEHOLDER) {
      expandedTokens.push(inner.command, ...inner.args);
    } else {
      expandedTokens.push(token);
    }
  }
  const [command, ...args] = expandedTokens;
  if (!command) {
    return inner;
  }
  return {
    ...inner,
    command: expandHomePath(command),
    args,
  };
}

function applyWrapperPrefixToAuthLaunch(
  wrapper: CustomAcpLaunchSpec | undefined,
  inner: ResolvedACPProcessLaunch
): ResolvedACPProcessLaunch {
  if (!wrapper || !isLaunchCommandWrapper(wrapper)) {
    return inner;
  }
  const rawTokens = [wrapper.command.trim(), ...(wrapper.args ?? [])];
  const placeholderIndex = rawTokens.indexOf(LAUNCH_COMMAND_PLACEHOLDER);
  if (placeholderIndex <= 0) {
    return inner;
  }
  const [prefixCommand, ...prefixArgs] = rawTokens.slice(0, placeholderIndex);
  if (!prefixCommand) {
    return inner;
  }
  return {
    ...inner,
    command: expandHomePath(prefixCommand),
    args: [...prefixArgs, inner.command, ...inner.args],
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

  const launchCommand = resolveEffectiveLaunchCommand(input);
  const directLaunchOverride =
    launchCommand !== undefined && !isLaunchCommandWrapper(launchCommand);

  if (input.agentType === 'kimi') {
    if (input.action === 'status') return null;
    const { capabilitySourceVersion: _capabilitySourceVersion, ...launch } =
      await resolveACPProcessLaunchAsync({
        ...input,
        extraArgs: ['--login'],
      });
    return launch;
  }

  if (directLaunchOverride) {
    if (input.action === 'status') return null;
    throw new Error(
      'Custom startup command does not support builtin CLI login; authenticate inside your custom launch environment.'
    );
  }

  if (input.agentType === 'antigravity') {
    if (input.action === 'status') return null;
    const overridePath = trimRuntimeOverride(input.runtimeOverrides?.antigravityPath);
    const runtime = overridePath
      ? { command: overridePath }
      : await resolveManagedRuntimeForLaunch('antigravity', input);
    return applyWrapperPrefixToAuthLaunch(launchCommand, {
      command: runtime.command,
      args: ['acp', '--login', '--disable-telemetry'],
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    });
  }

  if (input.agentType === 'codex') {
    const overridePath = trimRuntimeOverride(input.runtimeOverrides?.codexPath);
    const codexPath =
      overridePath ?? (await resolveManagedRuntimeForLaunch('codex', input)).command;
    return applyWrapperPrefixToAuthLaunch(launchCommand, {
      command: codexPath,
      args: input.action === 'login' ? ['login', '--device-auth'] : ['login', 'status'],
    });
  }
  if (input.agentType === 'grok') {
    if (input.action === 'status') return null;
    const overridePath = trimRuntimeOverride(input.runtimeOverrides?.grokPath);
    const grokPath =
      overridePath ?? (await resolveManagedRuntimeForLaunch('grok-build', input)).command;
    return applyWrapperPrefixToAuthLaunch(launchCommand, {
      command: grokPath,
      args: ['login', '--device-auth'],
      env: { GROK_DISABLE_AUTOUPDATER: '1' },
    });
  }

  const overridePath = trimRuntimeOverride(input.runtimeOverrides?.claudeCodeExecutable);
  const claudePath =
    overridePath ?? (await resolveManagedRuntimeForLaunch('claude-code', input)).command;
  return applyWrapperPrefixToAuthLaunch(launchCommand, {
    command: claudePath,
    args: input.action === 'login' ? ['auth', 'login', '--claudeai'] : ['auth', 'status', '--json'],
  });
}

export function resolveACPProcessLaunch(
  input: ResolveACPProcessLaunchInput
): ResolvedACPProcessLaunch {
  const launchCommand = resolveEffectiveLaunchCommand(input);
  if (launchCommand && !isLaunchCommandWrapper(launchCommand)) {
    return resolveDirectLaunchCommand(launchCommand, input);
  }
  const setting = resolveACPSetting(input);
  const launch: ResolvedACPProcessLaunch = {
    command: setting.exec.command,
    args: [...setting.exec.args, ...(input.extraArgs ?? [])],
    env: setting.exec.env,
    capabilitySourceVersion: getAcpCapabilitySourceVersion(input),
  };
  return launchCommand ? applyWrapperLaunchCommand(launchCommand, launch) : launch;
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
  const launchCommand = resolveEffectiveLaunchCommand(input);
  if (input.cliType === 'builtin') {
    const baseLaunch =
      launchCommand && !isLaunchCommandWrapper(launchCommand)
        ? resolveDirectLaunchCommand(launchCommand, input)
        : await resolveBuiltinACPProcessLaunch(input);
    const gateway = input.magpieGatewayUrl;
    const withGateway = gateway
      ? await (async () => {
          const magpie = await prepareMagpieRuntime(input.agentType, gateway, input.signal);
          return {
            ...baseLaunch,
            env: { ...baseLaunch.env, ...magpie.env },
            args: [...baseLaunch.args, ...magpie.args],
          };
        })()
      : baseLaunch;
    return launchCommand && isLaunchCommandWrapper(launchCommand)
      ? applyWrapperLaunchCommand(launchCommand, withGateway)
      : withGateway;
  }
  if (input.cliType === 'registry') {
    if (launchCommand && !isLaunchCommandWrapper(launchCommand)) {
      return resolveDirectLaunchCommand(launchCommand, input);
    }
    const agent = registryAgentsById[input.agentType];
    if (agent && getRegistryAcpLaunchKind(agent.distribution) === 'binary') {
      const launch = await getAcpBinaryManager().ensureBinary(agent, { signal: input.signal });
      const resolved: ResolvedACPProcessLaunch = {
        command: launch.command,
        args: [...launch.args, ...(input.extraArgs ?? [])],
        env: launch.env,
        capabilitySourceVersion: getAcpCapabilitySourceVersion(input),
      };
      return launchCommand ? applyWrapperLaunchCommand(launchCommand, resolved) : resolved;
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
