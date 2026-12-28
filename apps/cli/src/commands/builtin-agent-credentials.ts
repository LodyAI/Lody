import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEEPSEEK_HARNESS_API_KEY_ENV } from '@lody/shared';

function resolveDshHome(homeDir: string, env: NodeJS.ProcessEnv): string {
  const configured = env.DSH_HOME?.trim();
  if (!configured) return join(homeDir, '.dsh');
  if (configured === '~') return resolve(homeDir);
  if (configured.startsWith('~/') || configured.startsWith('~\\')) {
    return resolve(homeDir, configured.slice(2));
  }
  return resolve(configured);
}

/** Check only for local agent credentials/config, without reading file contents. */
export function hasBuiltinAgentCredentials(
  type: 'kimi' | 'grok' | 'deepseek',
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (type === 'deepseek') {
    if (env[DEEPSEEK_HARNESS_API_KEY_ENV]?.trim()) {
      return true;
    }
    const file = join(resolveDshHome(homeDir, env), 'settings.yaml');
    try {
      return statSync(file).isFile();
    } catch {
      return false;
    }
  }
  const directory =
    type === 'kimi'
      ? env.KIMI_CODE_HOME || join(homeDir, '.kimi-code')
      : env.GROK_HOME || join(homeDir, '.grok');
  const file =
    type === 'kimi'
      ? join(directory, 'credentials', 'kimi-code.json')
      : join(directory, 'auth.json');
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}
