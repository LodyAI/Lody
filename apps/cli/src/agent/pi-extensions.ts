import os from 'node:os';
import path from 'node:path';
import { getCliNodeExecutable } from '@/lib/managed-daemon-release';
import { toShared } from '@/platform/process-options';
import {
  isValidPiExtensionPath,
  PiExtensionDiscoverySchema,
  type PiExtensionDiscovery,
} from '@lody/shared';
import { runCommandTextLegacy } from '@lody/shared/node/process';

import { getManagedAgentRuntimeManager, PI_EXTENSIONS_SUPPORTED } from './managed-agent-runtime';

/**
 * Expands leading `~/` or `~\` against `homeDir` and resolves an absolute Pi
 * extension path per `specs/builtin-pi.md`. Rejects relative paths, CLI flags,
 * and NUL bytes so session `cwd` can never change which extension runs.
 */
export function resolvePiExtensionPath(rawPath: string, homeDir: string = os.homedir()): string {
  const trimmed = rawPath.trim();
  if (!isValidPiExtensionPath(trimmed)) {
    throw new Error(`Invalid Pi extension path: ${rawPath}`);
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.resolve(homeDir, trimmed.slice(2).replace(/\\/g, path.sep));
  }
  if (/^[A-Za-z]:[\\/]/u.test(trimmed) || trimmed.startsWith('\\\\')) {
    return trimmed;
  }
  return path.resolve(trimmed);
}

const SCAN_ENV_KEYS = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'SystemRoot',
  'SYSTEMROOT',
  'TEMP',
  'TMP',
  'TMPDIR',
  'ELECTRON_RUN_AS_NODE',
] as const;

const PROVIDER_ENV_OVERRIDES = [
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'PI_CODING_AGENT_DIR',
] as const;

export async function discoverManagedPiExtensions(
  providerEnv?: Record<string, string>
): Promise<PiExtensionDiscovery> {
  if (!PI_EXTENSIONS_SUPPORTED) {
    throw new Error(
      'This Pi runtime does not support extension listing. Update the managed runtime.'
    );
  }
  const runtime = await getManagedAgentRuntimeManager().ensureCurrentRuntime('pi', {
    signal: AbortSignal.timeout(120_000),
  });
  const env: Record<string, string> = {};
  for (const key of SCAN_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  if (process.env.PI_CODING_AGENT_DIR !== undefined) {
    env.PI_CODING_AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
  }
  for (const key of PROVIDER_ENV_OVERRIDES) {
    const value = providerEnv?.[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  try {
    const { stdout } = await runCommandTextLegacy(
      {
        command: getCliNodeExecutable(),
        args: [runtime.command, '--list-extensions'],
        timeout: 30_000,
        maxOutputBytes: 2 * 1024 * 1024,
        env,
        check: 'exit-0',
      },
      toShared()
    );
    const parsed = PiExtensionDiscoverySchema.parse(JSON.parse(stdout));
    const effectiveHome = env.HOME || env.USERPROFILE || os.homedir();
    return {
      ...parsed,
      extensions: parsed.extensions.map((ext) => ({
        ...ext,
        path:
          ext.path.startsWith('~/') || ext.path.startsWith('~\\')
            ? resolvePiExtensionPath(ext.path, effectiveHome)
            : ext.path,
      })),
    };
  } catch {
    throw new Error(
      'Pi extension scan failed. Check the saved Pi profile on the execution machine.'
    );
  }
}
