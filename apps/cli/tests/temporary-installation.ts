import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';

export function assertInsideTestDirectory(root: string, target: string): string {
  const relative = path.relative(root, target);
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') {
    throw new Error(`Test path is outside its temporary directory: ${target}`);
  }

  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`Test path traverses a symlink: ${current}`);
    }
  }
  return target;
}

export function useTestDataDirectory(root: string, dataDir = path.join(root, 'data')): string {
  vi.stubEnv('LODY_DATA_DIR', assertInsideTestDirectory(root, dataDir));
  return assertInsideTestDirectory(root, getLodyDataDir());
}

export function useDefaultTestInstallation(homeDir: string) {
  vi.spyOn(os, 'homedir').mockReturnValue(homeDir);
  vi.stubEnv('HOME', homeDir);
  vi.stubEnv('USERPROFILE', homeDir);
  vi.stubEnv('LODY_DATA_DIR', undefined);
  const stateDir = path.join(homeDir, 'state');
  vi.stubEnv('XDG_STATE_HOME', stateDir);
  vi.stubEnv('LOCALAPPDATA', stateDir);
  return { dataDir: assertInsideTestDirectory(homeDir, getLodyDataDir()), stateDir };
}
