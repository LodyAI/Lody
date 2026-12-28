import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { CliType, SUPPORTED_CLI_TYPES } from '@lody/shared';
import type { ManagedAgentRuntimeManager } from '@/agent/managed-agent-runtime';
import { withTimeout } from '@/lib/loro/timeout-utils';

// Discovery is read-only. A PATH match signals interest in the provider, never
// permission to run an arbitrary executable with the daemon's credentials.
export async function detectAntigravity(
  manager: Pick<ManagedAgentRuntimeManager, 'getRuntimeStatus'>,
  searchPath = process.env.PATH ?? ''
): Promise<'managed-runtime' | 'agy on PATH' | false> {
  // A stale network mount in PATH must not hold up unrelated providers.
  try {
    return await withTimeout(
      probeAntigravity(manager, searchPath),
      1000,
      'Antigravity discovery timed out'
    );
  } catch {
    return false;
  }
}

async function probeAntigravity(
  manager: Pick<ManagedAgentRuntimeManager, 'getRuntimeStatus'>,
  searchPath: string
): Promise<'managed-runtime' | 'agy on PATH' | false> {
  const status = await manager.getRuntimeStatus('antigravity');
  if (status.kind === 'installed') return 'managed-runtime';
  if (status.kind !== 'not-installed' || status.warning) return false;
  for (const dir of searchPath.split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy');
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      return 'agy on PATH';
    } catch {
      // Missing or inaccessible entry. Keep looking in later directories.
    }
  }
  return false;
}

export type CliAvailability = Record<CliType, string | false>;

export type ResolveCliTypesSelectionParams = {
  requestedCliTypes?: CliType[];
  availability: CliAvailability;
};

export function resolveCliTypesSelection(params: ResolveCliTypesSelectionParams): {
  configuredCliTypes: CliType[];
  cliTypes: CliType[];
  missing: CliType[];
  invalid: string[];
  isDefaultSelection: boolean;
} {
  const hasRequestedCliTypes = !!params.requestedCliTypes && params.requestedCliTypes.length > 0;
  const requestedCliTypes = [...(params.requestedCliTypes ?? [])] as string[];
  const invalid = hasRequestedCliTypes
    ? requestedCliTypes.filter((type) => !isSupportedCliType(type))
    : [];
  const configuredCliTypes: CliType[] = hasRequestedCliTypes
    ? requestedCliTypes.filter(isSupportedCliType)
    : getDefaultCliTypes(params.availability);
  const missing = configuredCliTypes.filter((type) => !params.availability[type]);
  const cliTypes = configuredCliTypes.filter((type) => !!params.availability[type]);
  return {
    configuredCliTypes,
    cliTypes,
    missing,
    invalid,
    isDefaultSelection: !hasRequestedCliTypes,
  };
}

function getDefaultCliTypes(availability: CliAvailability): CliType[] {
  const installedCliTypes = SUPPORTED_CLI_TYPES.filter((type) => !!availability[type]);
  return installedCliTypes;
}

function isSupportedCliType(value: string): value is CliType {
  return SUPPORTED_CLI_TYPES.includes(value as CliType);
}
