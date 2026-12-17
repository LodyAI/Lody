import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTodayAssetId, TODAY_IMAGE_MAX_BYTES } from '@lody/shared';
import { resolveTodayAsset, storeTodayAsset, todayAssetPath } from './today-asset-store';

describe('local Today asset store', () => {
  let dataDir: string;
  const previous = process.env.LODY_DATA_DIR;
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-today-assets-'));
    process.env.LODY_DATA_DIR = dataDir;
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.LODY_DATA_DIR;
    else process.env.LODY_DATA_DIR = previous;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('stores under <dataDir>/today-assets/<ws>/<assetId>, keeps the first bytes, and resolves it', async () => {
    const assetId = createTodayAssetId(1);
    const stored = await storeTodayAsset({
      workspaceId: 'lw_1',
      assetId,
      bytes: Buffer.from('first'),
    });
    expect(stored).toBe(path.join(dataDir, 'today-assets', 'lw_1', assetId));
    await storeTodayAsset({ workspaceId: 'lw_1', assetId, bytes: Buffer.from('second') });
    expect(fs.readFileSync(stored, 'utf8')).toBe('first');
    if (process.platform !== 'win32') expect(fs.statSync(stored).mode & 0o777).toBe(0o600);
    expect(await resolveTodayAsset({ workspaceId: 'lw_1', assetId })).toBe(stored);
    expect(fs.readdirSync(path.dirname(stored))).toEqual([assetId]);
  });

  it('refuses ids that could leave the store, oversize bytes, and assets it does not hold', async () => {
    const assetId = createTodayAssetId(2);
    expect(() => todayAssetPath({ workspaceId: '../x', assetId })).toThrow();
    expect(() => todayAssetPath({ workspaceId: 'lw_1', assetId: '../../etc/passwd' })).toThrow();
    await expect(
      storeTodayAsset({
        workspaceId: 'lw_1',
        assetId,
        bytes: Buffer.alloc(TODAY_IMAGE_MAX_BYTES + 1),
      })
    ).rejects.toThrow('Invalid Today image size');
    await expect(resolveTodayAsset({ workspaceId: 'lw_1', assetId })).rejects.toThrow();
  });
});
