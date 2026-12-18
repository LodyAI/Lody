#!/usr/bin/env node

import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';
const EXCLUDED_REMOTE_REGISTRY_AGENT_IDS = [
  'antigravity-acp',
  'claude-acp',
  'claude-p',
  'codex-acp',
  'grok-build',
  'pi-acp',
  'devin',
  'dimcode',
  'kimi',
  'kimi-code',
  'minimax-code',
];
const EXCLUDED_REMOTE_REGISTRY_AGENT_ID_SET = new Set(EXCLUDED_REMOTE_REGISTRY_AGENT_IDS);
const OFFICIAL_NPM_REGISTRY = 'https://registry.npmjs.org/';
const SVG_11_DOCTYPE =
  '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">';
const MAX_REGISTRY_ICON_BYTES = 256 * 1024;
const EXTRA_REMOTE_REGISTRY_ICON_IDS = [
  'antigravity-acp',
  'grok-build',
  'pi-acp',
  'devin',
  'dimcode',
  'kimi',
  'minimax-code',
];
const LOCAL_ONLY_REGISTRY_ICON_IDS = ['reasonix'];
const INTERACTIVE_CLAUDE_ACP_VERSION = '0.1.5';
const INTERACTIVE_CLAUDE_REGISTRY_AGENT = {
  id: 'claude-p',
  name: 'Interactive Claude',
  version: INTERACTIVE_CLAUDE_ACP_VERSION,
  description: 'Interactive Claude Code ACP runtime',
  distribution: {
    npx: {
      package: `acp-extension-claude-pty@${INTERACTIVE_CLAUDE_ACP_VERSION}`,
      registry: OFFICIAL_NPM_REGISTRY,
      platformPackages: {
        darwin: {
          arm64: `acp-extension-claude-pty-darwin-arm64@${INTERACTIVE_CLAUDE_ACP_VERSION}`,
          x64: `acp-extension-claude-pty-darwin-x64@${INTERACTIVE_CLAUDE_ACP_VERSION}`,
        },
        linux: {
          arm64: `acp-extension-claude-pty-linux-arm64@${INTERACTIVE_CLAUDE_ACP_VERSION}`,
          x64: `acp-extension-claude-pty-linux-x64@${INTERACTIVE_CLAUDE_ACP_VERSION}`,
        },
        win32: {
          arm64: `acp-extension-claude-pty-win32-arm64@${INTERACTIVE_CLAUDE_ACP_VERSION}`,
          x64: `acp-extension-claude-pty-win32-x64@${INTERACTIVE_CLAUDE_ACP_VERSION}`,
        },
      },
    },
  },
};

// Keep existing providers and stored turns runnable until their owner chooses
// migration. These compatibility entries are deliberately absent from the catalog.
export const COMPAT_REGISTRY_ACP_AGENTS = [
  {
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
  },
  {
    id: 'pi-acp',
    name: 'Pi ACP (legacy)',
    version: '0.0.33',
    distribution: { npx: { package: 'pi-acp@0.0.33' } },
  },
  {
    id: 'kimi',
    name: 'Kimi CLI',
    version: 'local',
    distribution: { local: { command: 'kimi', args: ['acp'], versionArgs: ['-V'] } },
  },
  {
    id: 'kimi-code',
    name: 'Kimi Code CLI',
    version: 'local',
    distribution: { local: { command: 'kimi', args: ['acp'], versionArgs: ['-V'] } },
  },
  {
    id: 'dimcode',
    name: 'DimCode',
    version: '0.5.12',
    distribution: { npx: { package: 'dimcode@0.5.12', args: ['acp'] } },
  },
  {
    id: 'minimax-code',
    name: 'MiniMax Code',
    version: '0.7.9',
    distribution: { npx: { package: '@minimax-ai/code-acp@0.7.9', args: ['acp'] } },
  },
  {
    id: 'devin',
    name: 'Devin',
    version: '3000.12.28',
    distribution: {
      binary: Object.fromEntries(
        [
          ['darwin-aarch64', 'aarch64-apple-darwin'],
          ['darwin-x86_64', 'x86_64-apple-darwin'],
          ['linux-aarch64', 'aarch64-unknown-linux'],
          ['linux-x86_64', 'x86_64-unknown-linux'],
          ['windows-aarch64', 'aarch64-pc-windows'],
          ['windows-x86_64', 'x86_64-pc-windows'],
        ].map(([platform, target]) => [
          platform,
          {
            archive: `https://static.devin.ai/cli/3000.12.28/devin-3000.12.28-${target}.${platform.startsWith('windows-') ? 'zip' : 'tar.gz'}`,
            cmd: platform.startsWith('windows-') ? './bin/devin.exe' : './bin/devin',
            args: ['acp'],
          },
        ])
      ),
    },
  },
];

const LOCAL_REGISTRY_AGENTS = {
  cursor: {
    command: 'cursor-agent',
    args: ['acp'],
    versionArgs: ['--version'],
  },
  goose: {
    command: 'goose',
    args: ['--acp=true'],
    versionArgs: ['--version'],
  },
  junie: {
    command: 'junie',
    args: ['--acp=true'],
    versionArgs: ['--version'],
  },
  'minion-code': {
    command: 'minion-code',
    args: ['acp'],
    versionArgs: ['--version'],
  },
  'mistral-vibe': {
    command: 'vibe-acp',
    args: [],
    versionArgs: ['--version'],
  },
  stakpak: {
    command: 'stakpak',
    args: ['acp'],
    versionArgs: ['--version'],
  },
  opencode: {
    command: 'opencode',
    args: ['acp'],
    versionArgs: ['-v'],
  },
  reasonix: {
    npx: {
      package: 'reasonix@1.7.0-rc.1',
      args: ['acp'],
    },
  },
};
const LOCAL_REGISTRY_AGENT_IDS = new Set(Object.keys(LOCAL_REGISTRY_AGENTS));
const LOCAL_REGISTRY_AGENT_FALLBACKS = {
  opencode: {
    name: 'OpenCode',
  },
  reasonix: {
    name: 'DeepSeek Reasonix',
    version: '1.7.0-rc.1',
    description:
      'DeepSeek-native coding agent: cache-first loop, flash-first cost control, tool-call repair.',
  },
};

const REQUIRED_BUILTIN_AGENT_TYPES = [
  'antigravity',
  'kimi',
  'pi',
  'codex',
  'claude',
  'grok',
  'devin',
  'deepseek',
  'minimax',
  'sorbet',
  'bub',
  'dimcode',
];

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const outputJsonPath = path.join(repoRoot, 'packages/shared/src/acp/registry-generated.json');
const outputTsPath = path.join(repoRoot, 'packages/shared/src/acp/registry-generated.ts');
const builtinJsonPath = path.join(repoRoot, 'packages/shared/src/acp/builtin-acp-launch.json');
const registryIconDirectory = path.join(
  repoRoot,
  'packages/components/src/components/icons/registry-assets'
);
const registryIconModulePath = path.join(
  repoRoot,
  'packages/components/src/components/icons/registry-agent-icons.ts'
);

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripUndefined(value) {
  if (Array.isArray(value)) {
    return value.map(stripUndefined);
  }
  if (isRecord(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        out[k] = stripUndefined(v);
      }
    }
    return out;
  }
  return value;
}

function toStringArray(value) {
  if (!Array.isArray(value)) return undefined;
  const result = value.filter((item) => typeof item === 'string').map((item) => item.trim());
  return result.length > 0 ? result : undefined;
}

function toStringRecord(value) {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value).filter(([, v]) => typeof v === 'string');
  if (entries.length === 0) return undefined;
  return Object.fromEntries(entries.map(([k, v]) => [k, String(v)]));
}

function normalizeLauncher(value) {
  if (!isRecord(value)) return undefined;
  const pkg = typeof value.package === 'string' ? value.package.trim() : '';
  if (!pkg) return undefined;
  return {
    package: pkg,
    args: toStringArray(value.args),
    env: toStringRecord(value.env),
  };
}

function normalizeBinaryEntry(value) {
  if (!isRecord(value)) return undefined;
  const archive = typeof value.archive === 'string' ? value.archive.trim() : '';
  const cmd = typeof value.cmd === 'string' ? value.cmd.trim() : '';
  if (!archive || !cmd) return undefined;
  return {
    archive,
    cmd,
    args: toStringArray(value.args),
    env: toStringRecord(value.env),
  };
}

function normalizeBinaryDistribution(value) {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value)
    .map(([platform, entry]) => [platform.trim(), normalizeBinaryEntry(entry)])
    .filter(([platform, entry]) => !!platform && entry !== undefined);
  if (entries.length === 0) return undefined;
  return Object.fromEntries(entries);
}

function normalizeDistribution(value) {
  if (!isRecord(value)) return null;

  const distribution = {
    npx: normalizeLauncher(value.npx),
    uvx: normalizeLauncher(value.uvx),
    binary: normalizeBinaryDistribution(value.binary),
  };

  return Object.values(distribution).some((launcher) => launcher !== undefined)
    ? distribution
    : null;
}

function normalizeRegistryAgent(agent) {
  if (!isRecord(agent)) return null;
  const id = typeof agent.id === 'string' ? agent.id.trim() : '';
  const name = typeof agent.name === 'string' ? agent.name.trim() : '';
  const version = typeof agent.version === 'string' ? agent.version.trim() : '';
  if (
    !id ||
    !name ||
    !version ||
    EXCLUDED_REMOTE_REGISTRY_AGENT_ID_SET.has(id) ||
    LOCAL_REGISTRY_AGENT_IDS.has(id)
  ) {
    return null;
  }

  const distribution = normalizeDistribution(agent.distribution);
  if (!distribution) {
    console.log(`Skipping agent '${id}' due to invalid or missing supported distribution`);
    return null;
  }

  if (id === 'factory-droid' && distribution.npx?.args) {
    distribution.npx.args = distribution.npx.args.map((arg) =>
      arg === 'acp-daemon' ? 'acp' : arg
    );
  }

  return {
    id,
    name,
    version,
    description: typeof agent.description === 'string' ? agent.description : undefined,
    icon: typeof agent.icon === 'string' ? agent.icon : undefined,
    distribution,
  };
}

function normalizeLocalAgent(raw, id) {
  const launcher = LOCAL_REGISTRY_AGENTS[id];
  if (!launcher) return null;

  const rawRecord = isRecord(raw) ? raw : {};
  const rawName = typeof rawRecord.name === 'string' ? rawRecord.name.trim() : '';
  const rawVersion = typeof rawRecord.version === 'string' ? rawRecord.version.trim() : '';
  const fallback = LOCAL_REGISTRY_AGENT_FALLBACKS[id] ?? { name: id };

  const distribution = launcher.npx
    ? {
        npx: {
          package: launcher.npx.package,
          args: launcher.npx.args,
          env: launcher.npx.env,
        },
      }
    : {
        local: {
          command: launcher.command,
          args: launcher.args,
          versionArgs: launcher.versionArgs,
        },
      };

  return {
    id,
    name: rawName || fallback.name,
    version: rawVersion || fallback.version || 'local',
    description:
      typeof rawRecord.description === 'string' ? rawRecord.description : fallback.description,
    icon: typeof rawRecord.icon === 'string' ? rawRecord.icon : fallback.icon,
    distribution,
  };
}

function toTsPropertyKey(value) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? value : `'${value.replace(/'/g, "\\'")}'`;
}

function toIconImportIdentifier(id) {
  const words = id.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const [first = 'registry', ...rest] = words;
  const identifier = [
    first.toLowerCase(),
    ...rest.map((word) => `${word[0].toUpperCase()}${word.slice(1)}`),
  ].join('');
  return `${/^\d/.test(identifier) ? `agent${identifier}` : identifier}Svg`;
}

function assertSafeRegistryIconId(id) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) {
    throw new Error(`Cannot generate a local icon filename for registry agent '${id}'`);
  }
}

export function validateRegistryIconSvg(raw, id) {
  const byteLength = Buffer.byteLength(raw, 'utf8');
  if (byteLength > MAX_REGISTRY_ICON_BYTES) {
    throw new Error(`Registry icon '${id}' exceeds ${MAX_REGISTRY_ICON_BYTES} bytes`);
  }

  const document = raw
    .trim()
    .replace(/^<\?xml\s+version=["'][^"']+["'](?:\s+standalone=["'](?:yes|no)["'])?\s*\?>\s*/i, '');
  const svg = document.startsWith(SVG_11_DOCTYPE)
    ? document.slice(SVG_11_DOCTYPE.length).trimStart()
    : document;
  if (!/^<svg(?:\s|>)/i.test(svg) || !/<\/svg>$/i.test(svg)) {
    throw new Error(`Registry icon '${id}' is not a standalone SVG`);
  }

  const forbiddenMarkup =
    /<!doctype|<\?xml-stylesheet|<(?:script|style|foreignObject|iframe|object|embed|image|audio|video|link|meta|a|use|set|animate|animateMotion|animateTransform|feImage)\b|\son[a-z][\w:-]*\s*=|\s(?:href|xlink:href|style)\s*=|url\s*\(|javascript\s*:|data\s*:/i;
  if (forbiddenMarkup.test(svg)) {
    throw new Error(`Registry icon '${id}' contains unsafe active or external content`);
  }

  for (const match of svg.matchAll(/(?:^|\s)(?:fill|stroke)\s*=\s*(["'])(.*?)\1/gi)) {
    if (match[2] !== 'none' && match[2] !== 'currentColor') {
      throw new Error(`Registry icon '${id}' must use currentColor (found '${match[2]}' instead)`);
    }
  }

  return `${svg}\n`;
}

function registryIconModuleContent(iconSourceByAgentId) {
  const sourceIds = [...new Set(iconSourceByAgentId.values())].sort((a, b) => a.localeCompare(b));
  const importIdentifiers = new Map();
  const usedIdentifiers = new Set();

  for (const sourceId of sourceIds) {
    const identifier = toIconImportIdentifier(sourceId);
    if (usedIdentifiers.has(identifier)) {
      throw new Error(`Registry icon import identifier collision for '${sourceId}'`);
    }
    usedIdentifiers.add(identifier);
    importIdentifiers.set(sourceId, identifier);
  }

  const imports = sourceIds
    .map(
      (sourceId) =>
        `import ${importIdentifiers.get(sourceId)} from './registry-assets/${sourceId}.svg?raw';`
    )
    .join('\n');
  const entries = [...iconSourceByAgentId]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([agentId, sourceId]) => `  ${toTsPropertyKey(agentId)}: ${importIdentifiers.get(sourceId)},`
    )
    .join('\n');

  return `// This file is auto-generated by scripts/generate-acp-registry.mjs.
// Registry SVGs are validated at generation time and bundled for offline rendering.

${imports}

export const REGISTRY_AGENT_ICON_SVGS: Partial<Record<string, string>> = {
${entries}
};
`;
}

export async function buildRegistryIconArtifacts(iconAgents, fetchImpl = fetch) {
  const iconUrlByAgentId = new Map();
  for (const agent of iconAgents) {
    if (!isRecord(agent)) continue;
    const id = typeof agent.id === 'string' ? agent.id.trim() : '';
    const icon = typeof agent.icon === 'string' ? agent.icon.trim() : '';
    if (!id || !icon) continue;
    assertSafeRegistryIconId(id);
    const iconUrl = new URL(icon);
    if (iconUrl.protocol !== 'https:') {
      throw new Error(`Registry icon '${id}' must use HTTPS`);
    }
    iconUrlByAgentId.set(id, iconUrl.href);
  }

  const iconSourceByAgentId = new Map();
  const sourceIdByUrl = new Map();
  for (const [id, iconUrl] of [...iconUrlByAgentId].sort(([a], [b]) => a.localeCompare(b))) {
    const sourceId = sourceIdByUrl.get(iconUrl) ?? id;
    sourceIdByUrl.set(iconUrl, sourceId);
    iconSourceByAgentId.set(id, sourceId);
  }
  for (const id of LOCAL_ONLY_REGISTRY_ICON_IDS) {
    assertSafeRegistryIconId(id);
    iconSourceByAgentId.set(id, id);
  }

  const remoteSources = [...sourceIdByUrl].map(([iconUrl, sourceId]) => ({ iconUrl, sourceId }));
  const assets = new Map(
    await Promise.all(
      remoteSources.map(async ({ iconUrl, sourceId }) => {
        const response = await fetchImpl(iconUrl);
        if (!response.ok) {
          throw new Error(`Failed to fetch registry icon '${sourceId}': HTTP ${response.status}`);
        }
        return [sourceId, validateRegistryIconSvg(await response.text(), sourceId)];
      })
    )
  );

  return {
    assets,
    moduleContent: registryIconModuleContent(iconSourceByAgentId),
  };
}

export function normalizeRegistryAgents(agentsRaw) {
  const agentsById = new Map(agentsRaw.filter(isRecord).map((agent) => [agent.id, agent]));
  const normalizedRemote = agentsRaw
    .map((agent) => normalizeRegistryAgent(agent))
    .filter((agent) => agent !== null);

  const normalizedLocal = Array.from(LOCAL_REGISTRY_AGENT_IDS)
    .map((id) => normalizeLocalAgent(agentsById.get(id), id))
    .filter((agent) => agent !== null);

  return [...normalizedRemote, ...normalizedLocal].sort((a, b) => a.id.localeCompare(b.id));
}

export function buildRegistryJsonPayload({ generatedAt, remoteAgents }) {
  return stripUndefined({
    sourceUrl: REGISTRY_URL,
    generatedAt,
    excludedRemoteRegistryAgentIds: [...EXCLUDED_REMOTE_REGISTRY_AGENT_IDS],
    hardcodedAgents: [INTERACTIVE_CLAUDE_REGISTRY_AGENT],
    remoteAgents,
    compatAgents: COMPAT_REGISTRY_ACP_AGENTS,
  });
}

export function renderRegistryTsWrapper() {
  return `/* eslint-disable */
// This file is auto-generated by scripts/generate-acp-registry.mjs
// Single source of truth: ./registry-generated.json

import type { RegistryAcpAgent } from '../ai';
import registryData from './registry-generated.json' with { type: 'json' };

export const ACP_REGISTRY_SOURCE_URL = registryData.sourceUrl;
export const ACP_REGISTRY_GENERATED_AT = registryData.generatedAt;
export const EXCLUDED_REMOTE_REGISTRY_AGENT_IDS = ${JSON.stringify(EXCLUDED_REMOTE_REGISTRY_AGENT_IDS)} as const;

export const HARDCODED_REGISTRY_ACP_AGENTS: RegistryAcpAgent[] =
  registryData.hardcodedAgents as RegistryAcpAgent[];

const REMOTE_REGISTRY_ACP_AGENTS: RegistryAcpAgent[] =
  registryData.remoteAgents as RegistryAcpAgent[];

export const COMPAT_REGISTRY_ACP_AGENTS: RegistryAcpAgent[] =
  registryData.compatAgents as RegistryAcpAgent[];

export const REGISTRY_ACP_AGENTS: RegistryAcpAgent[] = [
  ...HARDCODED_REGISTRY_ACP_AGENTS,
  ...REMOTE_REGISTRY_ACP_AGENTS,
];
`;
}

function hasValidDistribution(dist) {
  if (!isRecord(dist)) return false;
  return (
    (isRecord(dist.local) && typeof dist.local.command === 'string' && dist.local.command.length > 0) ||
    (isRecord(dist.npx) && typeof dist.npx.package === 'string' && dist.npx.package.length > 0) ||
    (isRecord(dist.uvx) && typeof dist.uvx.package === 'string' && dist.uvx.package.length > 0) ||
    (isRecord(dist.binary) && Object.keys(dist.binary).length > 0)
  );
}

export async function verifyAcpLaunchSingleSourceOfTruth({
  registryJsonPath = outputJsonPath,
  registryTsPath = outputTsPath,
  builtinPath = builtinJsonPath,
} = {}) {
  const [registryJsonRaw, registryTsRaw, builtinJsonRaw] = await Promise.all([
    readFile(registryJsonPath, 'utf8'),
    readFile(registryTsPath, 'utf8'),
    readFile(builtinPath, 'utf8'),
  ]);

  const registryJson = JSON.parse(registryJsonRaw);
  if (!isRecord(registryJson)) {
    throw new Error('registry-generated.json must be a JSON object');
  }
  if (registryJson.sourceUrl !== REGISTRY_URL) {
    throw new Error(`registry-generated.json sourceUrl mismatch: ${String(registryJson.sourceUrl)}`);
  }
  if (typeof registryJson.generatedAt !== 'string' || !registryJson.generatedAt.trim()) {
    throw new Error('registry-generated.json generatedAt must be a non-empty string');
  }
  if (
    JSON.stringify(registryJson.excludedRemoteRegistryAgentIds) !==
    JSON.stringify(EXCLUDED_REMOTE_REGISTRY_AGENT_IDS)
  ) {
    throw new Error('registry-generated.json excludedRemoteRegistryAgentIds drifted from generator');
  }
  if (
    JSON.stringify(registryJson.hardcodedAgents) !==
    JSON.stringify([stripUndefined(INTERACTIVE_CLAUDE_REGISTRY_AGENT)])
  ) {
    throw new Error('registry-generated.json hardcodedAgents drifted from generator');
  }
  if (
    JSON.stringify(registryJson.compatAgents) !==
    JSON.stringify(stripUndefined(COMPAT_REGISTRY_ACP_AGENTS))
  ) {
    throw new Error('registry-generated.json compatAgents drifted from generator');
  }

  if (!Array.isArray(registryJson.remoteAgents) || registryJson.remoteAgents.length === 0) {
    throw new Error('registry-generated.json remoteAgents must be a non-empty array');
  }

  const seenRemote = new Set();
  let previousId = '';
  for (const agent of registryJson.remoteAgents) {
    if (!isRecord(agent) || typeof agent.id !== 'string' || !agent.id.trim()) {
      throw new Error('registry-generated.json remoteAgents contains an invalid entry');
    }
    if (seenRemote.has(agent.id)) {
      throw new Error(`registry-generated.json contains duplicate remote agent '${agent.id}'`);
    }
    if (EXCLUDED_REMOTE_REGISTRY_AGENT_ID_SET.has(agent.id)) {
      throw new Error(`registry-generated.json remoteAgents contains excluded agent '${agent.id}'`);
    }
    if (previousId && previousId.localeCompare(agent.id) > 0) {
      throw new Error(`registry-generated.json remoteAgents is not sorted at '${agent.id}'`);
    }
    if (!hasValidDistribution(agent.distribution)) {
      throw new Error(`registry-generated.json agent '${agent.id}' has invalid distribution`);
    }
    seenRemote.add(agent.id);
    previousId = agent.id;
  }

  const expectedWrapper = renderRegistryTsWrapper();
  if (registryTsRaw !== expectedWrapper) {
    throw new Error('registry-generated.ts drifted from scripts/generate-acp-registry.mjs wrapper');
  }

  const builtinJson = JSON.parse(builtinJsonRaw);
  if (!isRecord(builtinJson) || !Array.isArray(builtinJson.builtins)) {
    throw new Error('builtin-acp-launch.json must contain a builtins array');
  }
  const seenBuiltin = new Set();
  for (const entry of builtinJson.builtins) {
    if (!isRecord(entry) || typeof entry.agentType !== 'string' || !entry.agentType.trim()) {
      throw new Error('builtin-acp-launch.json contains an entry without agentType');
    }
    if (seenBuiltin.has(entry.agentType)) {
      throw new Error(`builtin-acp-launch.json contains duplicate '${entry.agentType}'`);
    }
    seenBuiltin.add(entry.agentType);
  }
  for (const required of REQUIRED_BUILTIN_AGENT_TYPES) {
    if (!seenBuiltin.has(required)) {
      throw new Error(`builtin-acp-launch.json is missing required builtin '${required}'`);
    }
  }
}

async function main({ iconsOnly = false, check = false } = {}) {
  if (check) {
    await verifyAcpLaunchSingleSourceOfTruth();
    process.stdout.write(
      'Verified registry-generated.json, registry-generated.ts, and builtin-acp-launch.json\n'
    );
    return;
  }

  const response = await fetch(REGISTRY_URL);
  if (!response.ok) {
    throw new Error(`Failed to fetch ACP registry: HTTP ${response.status}`);
  }

  const payload = await response.json();
  const agentsRaw = Array.isArray(payload?.agents) ? payload.agents : [];
  const agentsById = new Map(
    agentsRaw
      .filter((agent) => isRecord(agent))
      .map((agent) => [typeof agent.id === 'string' ? agent.id.trim() : '', agent])
      .filter(([id]) => !!id)
  );

  const normalized = normalizeRegistryAgents(agentsRaw);

  const extraIconAgents = EXTRA_REMOTE_REGISTRY_ICON_IDS.map((id) => agentsById.get(id)).filter(
    (agent) => agent !== undefined
  );
  const { assets, moduleContent } = await buildRegistryIconArtifacts([
    ...normalized,
    ...extraIconAgents,
  ]);
  await Promise.all(
    LOCAL_ONLY_REGISTRY_ICON_IDS.map(async (id) => {
      try {
        await access(path.join(registryIconDirectory, `${id}.svg`));
      } catch {
        throw new Error(`Missing local-only registry icon '${id}.svg'`);
      }
    })
  );
  await mkdir(registryIconDirectory, { recursive: true });
  await Promise.all(
    [...assets].map(([id, svg]) =>
      writeFile(path.join(registryIconDirectory, `${id}.svg`), svg, 'utf8')
    )
  );
  await writeFile(registryIconModulePath, moduleContent, 'utf8');
  process.stdout.write(
    `Generated ${registryIconModulePath} with ${assets.size} bundled SVG assets\n`
  );

  if (iconsOnly) return;

  const generatedAt = new Date().toISOString();
  const jsonPayload = buildRegistryJsonPayload({ generatedAt, remoteAgents: normalized });
  await writeFile(outputJsonPath, `${JSON.stringify(jsonPayload, null, 2)}\n`, 'utf8');
  await writeFile(outputTsPath, renderRegistryTsWrapper(), 'utf8');
  process.stdout.write(
    `Generated ${outputJsonPath} and ${outputTsPath} with ${normalized.length} remote agents\n`
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const args = process.argv.slice(2);
  const unknownArgs = args.filter((arg) => arg !== '--icons-only' && arg !== '--check');
  if (unknownArgs.length > 0) {
    process.stderr.write(`Unknown argument(s): ${unknownArgs.join(', ')}\n`);
    process.exitCode = 1;
  } else {
    main({
      iconsOnly: args.includes('--icons-only'),
      check: args.includes('--check'),
    }).catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
  }
}
