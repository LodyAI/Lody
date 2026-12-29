import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEEPSEEK_HARNESS_API_KEY_ENV } from '@lody/shared';

function resolveAgentHome(
  override: string | undefined,
  homeDir: string,
  defaultDir: string
): string {
  const configured = override?.trim();
  if (!configured) return join(homeDir, defaultDir);
  if (configured === '~') return resolve(homeDir);
  if (configured.startsWith('~/') || configured.startsWith('~\\')) {
    return resolve(homeDir, configured.slice(2));
  }
  return resolve(configured);
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Devin ignores XDG_DATA_HOME on Windows and stores its login under %APPDATA%. */
function resolveDevinDataDir(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): string {
  if (platform === 'win32') {
    return join(env.APPDATA || join(homeDir, 'AppData', 'Roaming'), 'devin');
  }
  return join(env.XDG_DATA_HOME || join(homeDir, '.local', 'share'), 'devin');
}

/** Check only for local agent credentials/config, without reading file contents. */
export function hasBuiltinAgentCredentials(
  type: 'kimi' | 'grok' | 'deepseek' | 'antigravity' | 'devin' | 'pi',
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (type === 'antigravity') {
    // The login itself lives in the OS keychain; this directory is what the CLI leaves on disk.
    return isDirectory(join(homeDir, '.gemini', 'antigravity-cli'));
  }
  if (type === 'devin') {
    return isFile(join(resolveDevinDataDir(homeDir, env, platform), 'credentials.toml'));
  }
  if (type === 'pi') {
    // Pi also runs on API keys from the environment, so a login file is not required.
    return isDirectory(resolveAgentHome(env.PI_CODING_AGENT_DIR, homeDir, join('.pi', 'agent')));
  }
  if (type === 'deepseek') {
    if (env[DEEPSEEK_HARNESS_API_KEY_ENV]?.trim()) {
      return true;
    }
    return isFile(join(resolveAgentHome(env.DSH_HOME, homeDir, '.dsh'), 'settings.yaml'));
  }
  const directory =
    type === 'kimi'
      ? env.KIMI_CODE_HOME || join(homeDir, '.kimi-code')
      : env.GROK_HOME || join(homeDir, '.grok');
  const file =
    type === 'kimi'
      ? join(directory, 'credentials', 'kimi-code.json')
      : join(directory, 'auth.json');
  return isFile(file);
}
