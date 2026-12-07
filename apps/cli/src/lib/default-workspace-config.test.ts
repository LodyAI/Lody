import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readDefaultWorkspaceId, writeDefaultWorkspaceId } from './default-workspace-config';

describe('default-workspace-config', () => {
  const dirs: string[] = [];
  const makeDir = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'lody-default-ws-'));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('persists default workspace per account and supports clearing', async () => {
    const dir = makeDir();
    expect(readDefaultWorkspaceId('user-a', dir)).toBeUndefined();

    await writeDefaultWorkspaceId('user-a', 'ws-1', dir);
    await writeDefaultWorkspaceId('user-b', 'ws-2', dir);
    expect(readDefaultWorkspaceId('user-a', dir)).toBe('ws-1');
    expect(readDefaultWorkspaceId('user-b', dir)).toBe('ws-2');

    await writeDefaultWorkspaceId('user-a', null, dir);
    expect(readDefaultWorkspaceId('user-a', dir)).toBeUndefined();
    expect(readDefaultWorkspaceId('user-b', dir)).toBe('ws-2');
  });
});
