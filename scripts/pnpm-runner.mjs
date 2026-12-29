import { accessSync, constants } from 'node:fs';
import path from 'node:path';

function hasExecutableInPath(name, env = process.env, platform = process.platform) {
  const pathValue = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1];
  if (!pathValue) return false;
  const extensions =
    platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean) : [''];
  for (const dir of pathValue.split(path.delimiter).filter(Boolean)) {
    for (const ext of extensions) {
      const candidate = path.join(dir, `${name}${ext}`);
      try {
        accessSync(candidate, platform === 'win32' ? constants.F_OK : constants.X_OK);
        return true;
      } catch {}
    }
  }
  return false;
}

/**
 * Resolve how repository scripts launch pnpm without requiring a corepack shim.
 * Prefers `npm_execpath` when already launched through pnpm, then `pnpm` on PATH,
 * and falls back to `corepack pnpm`.
 */
export function resolvePnpmInvocation(options = {}) {
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const env = options.env ?? process.env;
  const npmExecPath = 'npmExecPath' in options ? options.npmExecPath : env.npm_execpath;
  const hasCommand = options.hasCommand ?? ((name) => hasExecutableInPath(name, env, platform));
  const executableName = npmExecPath?.split(/[\\/]/u).at(-1)?.toLowerCase();

  if (executableName && /^pnpm\.(?:c|m)?js$/u.test(executableName)) {
    return { command: execPath, args: [npmExecPath], shell: false };
  }

  if (executableName === 'pnpm' || executableName === 'pnpm.exe') {
    return { command: npmExecPath, args: [], shell: false };
  }

  if (hasCommand('pnpm')) {
    return { command: 'pnpm', args: [], shell: platform === 'win32' };
  }

  return { command: 'corepack', args: ['pnpm'], shell: platform === 'win32' };
}
