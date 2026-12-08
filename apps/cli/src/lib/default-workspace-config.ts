import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { atomicJson } from './fs-atomic';

type CliPreferencesFile = {
  version: 1;
  defaultWorkspaceByAccount: Record<string, string>;
};

const PREFERENCES_FILENAME = 'cli-preferences.json';

export function getCliPreferencesPath(dataDir = getLodyDataDir()): string {
  return path.join(dataDir, PREFERENCES_FILENAME);
}

function readPreferencesFile(filePath: string): CliPreferencesFile {
  if (!existsSync(filePath)) {
    return { version: 1, defaultWorkspaceByAccount: {} };
  }
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object') {
      return { version: 1, defaultWorkspaceByAccount: {} };
    }
    const record = raw as Record<string, unknown>;
    const map = record.defaultWorkspaceByAccount;
    const defaultWorkspaceByAccount: Record<string, string> = {};
    if (map && typeof map === 'object') {
      for (const [key, value] of Object.entries(map as Record<string, unknown>)) {
        if (typeof value === 'string' && value.trim()) {
          defaultWorkspaceByAccount[key] = value.trim();
        }
      }
    }
    return { version: 1, defaultWorkspaceByAccount };
  } catch {
    return { version: 1, defaultWorkspaceByAccount: {} };
  }
}

export function readDefaultWorkspaceId(
  accountId: string,
  dataDir = getLodyDataDir()
): string | undefined {
  const key = accountId.trim();
  if (!key) return undefined;
  const prefs = readPreferencesFile(getCliPreferencesPath(dataDir));
  return prefs.defaultWorkspaceByAccount[key];
}

export async function writeDefaultWorkspaceId(
  accountId: string,
  workspaceId: string | null,
  dataDir = getLodyDataDir()
): Promise<void> {
  const key = accountId.trim();
  if (!key) throw new Error('Account ID is required to store a default workspace.');
  const filePath = getCliPreferencesPath(dataDir);
  const prefs = readPreferencesFile(filePath);
  if (workspaceId === null) {
    delete prefs.defaultWorkspaceByAccount[key];
  } else {
    const normalized = workspaceId.trim();
    if (!normalized) throw new Error('Workspace ID cannot be empty.');
    prefs.defaultWorkspaceByAccount[key] = normalized;
  }
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await atomicJson(filePath, prefs);
}
