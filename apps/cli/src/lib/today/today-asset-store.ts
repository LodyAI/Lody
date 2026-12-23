/**
 * Local-only workspaces keep Today image bytes on the machine that inserted
 * them: `<lodyDataDir>/today-assets/<workspaceId>/<assetId>`, with no retention
 * sweep (contract §3 of .agents/docs/today-rich-nodes.md). The renderer reads
 * a stored asset through the ordinary local file preview.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { isTodayAssetId, TODAY_IMAGE_MAX_BYTES } from '@lody/shared';

export const TODAY_ASSETS_DIR_NAME = 'today-assets';
const WORKSPACE_ID = /^[A-Za-z0-9_-]{1,128}$/;

const mkdirPrivate = async (dir: string): Promise<void> => {
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.promises.chmod(dir, 0o700);
};

export function todayAssetPath(args: {
  workspaceId: string;
  assetId: string;
  homeDir?: string;
}): string {
  if (!WORKSPACE_ID.test(args.workspaceId)) throw new Error('Invalid workspace id');
  if (!isTodayAssetId(args.assetId)) throw new Error('Invalid Today asset id');
  return path.join(
    getLodyDataDir(undefined, args.homeDir),
    TODAY_ASSETS_DIR_NAME,
    args.workspaceId,
    args.assetId
  );
}

/** Idempotent per asset id: an existing asset keeps its first bytes. */
export async function storeTodayAsset(args: {
  workspaceId: string;
  assetId: string;
  bytes: Buffer;
  homeDir?: string;
}): Promise<string> {
  if (args.bytes.length === 0 || args.bytes.length > TODAY_IMAGE_MAX_BYTES)
    throw new Error('Invalid Today image size');
  const destination = todayAssetPath(args);
  const existing = await fs.promises.lstat(destination).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (existing) {
    if (!existing.isFile()) throw new Error('Today asset path is not a file');
    return destination;
  }
  await mkdirPrivate(path.dirname(path.dirname(destination)));
  await mkdirPrivate(path.dirname(destination));
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(temporary, args.bytes, { mode: 0o600, flag: 'wx' });
    await fs.promises.rename(temporary, destination);
  } catch (error) {
    await fs.promises.rm(temporary, { force: true });
    throw error;
  }
  return destination;
}

/** The stored file's path, or an error when this machine does not hold it. */
export async function resolveTodayAsset(args: {
  workspaceId: string;
  assetId: string;
  homeDir?: string;
}): Promise<string> {
  const target = todayAssetPath(args);
  const stat = await fs.promises.lstat(target);
  if (!stat.isFile() || stat.size <= 0 || stat.size > TODAY_IMAGE_MAX_BYTES)
    throw new Error('Today asset unavailable');
  return target;
}
