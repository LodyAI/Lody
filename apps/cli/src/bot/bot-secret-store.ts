import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { BotId, WorkspaceId } from '@lody/shared';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { writePrivateCredentialFile } from '@/lib/private-credential-file';

const SECRET_VARIABLE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

export interface BotSecretMetadata {
  readonly variable: string;
  readonly handle: string;
  readonly mcpServer?: string;
  readonly scopes?: readonly string[];
  readonly purpose?: string;
  readonly grantedAt: number;
  readonly updatedAt: number;
}

interface StoredBotSecretEntry extends BotSecretMetadata {
  readonly value: string;
}

interface StoredBotSecretFile {
  readonly v: 1;
  readonly secrets: Record<string, StoredBotSecretEntry>;
}

export function validateBotSecretRequest(input: {
  readonly variable: string;
  readonly purpose: string;
  readonly mcpServer?: string;
  readonly scopes?: readonly string[];
}): {
  readonly variable: string;
  readonly purpose: string;
  readonly mcpServer?: string;
  readonly scopes?: readonly string[];
} {
  const variable = input.variable.trim();
  if (!variable) {
    throw new Error('variable is required');
  }
  if (!SECRET_VARIABLE_RE.test(variable)) {
    throw new Error(
      'variable must be upper snake case (2-64 chars, e.g. DEPLOY_API_KEY or MCP_LINEAR_TOKEN)'
    );
  }
  const mcpServer = input.mcpServer?.trim() || undefined;
  if (mcpServer && !variable.startsWith('MCP_')) {
    throw new Error('when mcpServer is set, variable must start with MCP_');
  }
  const purpose = input.purpose.trim();
  if (!purpose) {
    throw new Error('purpose is required');
  }
  const scopes = input.scopes
    ?.map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 16);
  return {
    variable,
    purpose: purpose.slice(0, 500),
    ...(mcpServer ? { mcpServer: mcpServer.slice(0, 128) } : {}),
    ...(scopes?.length ? { scopes } : {}),
  };
}

export function formatBotSecretHandle(botId: string, variable: string): string {
  return `secret:${botId}:${variable}`;
}

function getBotSecretFilePath(
  workspaceId: WorkspaceId,
  botId: BotId | string,
  dataDir: string = getLodyDataDir()
): string {
  const wsHash = createHash('sha256').update(workspaceId).digest('hex').slice(0, 24);
  const botHash = createHash('sha256').update(botId).digest('hex').slice(0, 24);
  return path.join(dataDir, 'bot-secrets', wsHash, `${botHash}.json`);
}

function readSecretFile(filePath: string): StoredBotSecretFile {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<StoredBotSecretFile>;
    if (parsed && parsed.v === 1 && parsed.secrets && typeof parsed.secrets === 'object') {
      return { v: 1, secrets: { ...parsed.secrets } };
    }
  } catch {
    // Missing or unreadable file treated as empty.
  }
  return { v: 1, secrets: {} };
}

/**
 * Stores a granted secret on the hosting machine with `0600` permissions.
 * Secret values are never written to Loro CRDT, chat history, or MCP outputs.
 */
export function setBotSecret(args: {
  readonly workspaceId: WorkspaceId;
  readonly botId: BotId | string;
  readonly variable: string;
  readonly value: string;
  readonly purpose?: string;
  readonly mcpServer?: string;
  readonly scopes?: readonly string[];
  readonly now?: number;
  readonly dataDir?: string;
}): BotSecretMetadata {
  const variable = args.variable.trim();
  if (!SECRET_VARIABLE_RE.test(variable)) {
    throw new Error('variable must be upper snake case');
  }
  if (!args.value) {
    throw new Error('secret value must not be empty');
  }
  const now = args.now ?? Date.now();
  const filePath = getBotSecretFilePath(args.workspaceId, args.botId, args.dataDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const file = readSecretFile(filePath);
  const existing = file.secrets[variable];
  const entry: StoredBotSecretEntry = {
    variable,
    handle: formatBotSecretHandle(args.botId, variable),
    ...(args.mcpServer ? { mcpServer: args.mcpServer } : {}),
    ...(args.scopes?.length ? { scopes: [...args.scopes] } : {}),
    ...(args.purpose ? { purpose: args.purpose } : {}),
    grantedAt: existing?.grantedAt ?? now,
    updatedAt: now,
    value: args.value,
  };
  file.secrets[variable] = entry;
  writePrivateCredentialFile(filePath, JSON.stringify(file, null, 2));
  const { value: _redacted, ...metadata } = entry;
  return metadata;
}

/** Lists stored secret metadata (handles and variable names only — never values). */
export function listBotSecretMetadata(args: {
  readonly workspaceId: WorkspaceId;
  readonly botId: BotId | string;
  readonly dataDir?: string;
}): BotSecretMetadata[] {
  const filePath = getBotSecretFilePath(args.workspaceId, args.botId, args.dataDir);
  const file = readSecretFile(filePath);
  return Object.values(file.secrets).map(({ value: _redacted, ...meta }) => meta);
}

export function hasBotSecret(args: {
  readonly workspaceId: WorkspaceId;
  readonly botId: BotId | string;
  readonly variable: string;
  readonly dataDir?: string;
}): boolean {
  const filePath = getBotSecretFilePath(args.workspaceId, args.botId, args.dataDir);
  const file = readSecretFile(filePath);
  return Boolean(file.secrets[args.variable.trim()]?.value);
}

export function deleteBotSecret(args: {
  readonly workspaceId: WorkspaceId;
  readonly botId: BotId | string;
  readonly variable: string;
  readonly dataDir?: string;
}): boolean {
  const filePath = getBotSecretFilePath(args.workspaceId, args.botId, args.dataDir);
  const file = readSecretFile(filePath);
  const variable = args.variable.trim();
  if (!Object.prototype.hasOwnProperty.call(file.secrets, variable)) return false;
  delete file.secrets[variable];
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  writePrivateCredentialFile(filePath, JSON.stringify(file, null, 2));
  return true;
}
