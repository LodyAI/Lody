import type { Stats } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { ManagedAccountProfileAgentType } from '@lody/shared';

export type SharedAssetAgentType = 'codex' | ManagedAccountProfileAgentType;

type SharedAssetEntrySpec = {
  targetRelPath: string;
  sourcePath: string;
  entryType: 'file' | 'dir';
};

type SharedAssetMarker = {
  kind: 'symlink' | 'junction' | 'copy';
  targetRelPath: string;
  sourcePath: string;
  sha256?: string;
  sourceMtimeMs?: number;
  sourceSize?: number;
};

export interface SyncAgentProfileSharedAssetsOptions {
  agentType: SharedAssetAgentType;
  profileHome: string;
  profileDir: string;
  enabled: boolean;
  hostHomeDir?: string;
  platform?: NodeJS.Platform;
  /** @internal Test hook to simulate platform symlink restrictions (e.g. Windows EPERM). */
  createSymlink?: typeof symlink;
}

const MARKERS_DIR_NAME = 'shared-asset-markers';

async function ifPresent<T>(operation: Promise<T>): Promise<T | undefined> {
  try {
    return await operation;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

function isWithinDirectory(rootDir: string, candidatePath: string): boolean {
  const rel = relative(resolve(rootDir), resolve(candidatePath));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function markerFilePath(markersDir: string, targetRelPath: string): string {
  const digest = createHash('sha256').update(targetRelPath).digest('hex');
  return join(markersDir, `${digest}.json`);
}

async function sha256File(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

async function writeMarkerFile(path: string, marker: SharedAssetMarker): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(marker), { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readMarkerFile(path: string): Promise<SharedAssetMarker | undefined> {
  const raw = await ifPresent(readFile(path, 'utf8'));
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<SharedAssetMarker>;
    if (
      (parsed.kind !== 'symlink' && parsed.kind !== 'junction' && parsed.kind !== 'copy') ||
      typeof parsed.targetRelPath !== 'string' ||
      typeof parsed.sourcePath !== 'string'
    ) {
      return undefined;
    }
    return {
      kind: parsed.kind,
      targetRelPath: parsed.targetRelPath,
      sourcePath: parsed.sourcePath,
      ...(typeof parsed.sha256 === 'string' ? { sha256: parsed.sha256 } : {}),
      ...(typeof parsed.sourceMtimeMs === 'number' ? { sourceMtimeMs: parsed.sourceMtimeMs } : {}),
      ...(typeof parsed.sourceSize === 'number' ? { sourceSize: parsed.sourceSize } : {}),
    };
  } catch {
    return undefined;
  }
}

async function resolveSafePath(targetPath: string): Promise<string> {
  return (await ifPresent(realpath(targetPath))) ?? resolve(targetPath);
}

async function ensureNotSymlinkDir(dirPath: string): Promise<void> {
  const existing = await ifPresent(lstat(dirPath));
  if (existing?.isSymbolicLink()) {
    throw new Error(`Refusing symbolic link on isolated profile directory: ${dirPath}`);
  }
}

function resolveTargetInsideHome(profileHome: string, targetRelPath: string): string {
  const destination = resolve(profileHome, targetRelPath);
  if (!isWithinDirectory(profileHome, destination) || destination === resolve(profileHome)) {
    throw new Error(`Invalid shared asset destination outside profile home: ${targetRelPath}`);
  }
  return destination;
}

async function collectAllowedEntries(
  agentType: SharedAssetAgentType,
  hostHomeDir: string
): Promise<SharedAssetEntrySpec[]> {
  switch (agentType) {
    case 'codex': {
      const codexHost = join(hostHomeDir, '.codex');
      const entries: SharedAssetEntrySpec[] = [
        {
          targetRelPath: 'AGENTS.md',
          sourcePath: join(codexHost, 'AGENTS.md'),
          entryType: 'file',
        },
      ];
      const skillsRoot = join(codexHost, 'skills');
      const skillItems = await ifPresent(readdir(skillsRoot, { withFileTypes: true }));
      if (skillItems) {
        for (const item of skillItems) {
          if (item.name === '.system' || item.name.startsWith('.')) continue;
          const sourcePath = join(skillsRoot, item.name);
          const resolvedStat = await ifPresent(stat(sourcePath));
          if (!resolvedStat?.isDirectory()) continue;
          entries.push({
            targetRelPath: join('skills', item.name),
            sourcePath,
            entryType: 'dir',
          });
        }
      }
      return entries;
    }
    case 'claude': {
      const claudeHost = join(hostHomeDir, '.claude');
      return [
        {
          targetRelPath: 'CLAUDE.md',
          sourcePath: join(claudeHost, 'CLAUDE.md'),
          entryType: 'file',
        },
        {
          targetRelPath: 'skills',
          sourcePath: join(claudeHost, 'skills'),
          entryType: 'dir',
        },
        {
          targetRelPath: 'agents',
          sourcePath: join(claudeHost, 'agents'),
          entryType: 'dir',
        },
        {
          targetRelPath: 'commands',
          sourcePath: join(claudeHost, 'commands'),
          entryType: 'dir',
        },
      ];
    }
    case 'grok': {
      const grokHost = join(hostHomeDir, '.grok');
      return [
        {
          targetRelPath: 'AGENTS.md',
          sourcePath: join(grokHost, 'AGENTS.md'),
          entryType: 'file',
        },
        {
          targetRelPath: 'skills',
          sourcePath: join(grokHost, 'skills'),
          entryType: 'dir',
        },
      ];
    }
    case 'minimax': {
      const minimaxHost = join(hostHomeDir, '.minimax');
      return [
        {
          targetRelPath: 'AGENTS.md',
          sourcePath: join(minimaxHost, 'AGENTS.md'),
          entryType: 'file',
        },
        {
          targetRelPath: 'skills',
          sourcePath: join(minimaxHost, 'skills'),
          entryType: 'dir',
        },
      ];
    }
  }
}

async function matchesManagedDestination(
  destination: string,
  existing: Stats,
  marker: SharedAssetMarker
): Promise<boolean> {
  if (marker.kind === 'copy') {
    if (!existing.isFile() || existing.isSymbolicLink() || !marker.sha256) return false;
    return (await sha256File(destination)) === marker.sha256;
  }
  if (!existing.isSymbolicLink()) return false;
  const linkTarget = await ifPresent(readlink(destination));
  if (!linkTarget) return false;
  const normalizedTarget = resolve(dirname(destination), linkTarget);
  return normalizedTarget === resolve(marker.sourcePath);
}

async function pruneEmptyParents(destination: string, profileHome: string): Promise<void> {
  const stopAt = resolve(profileHome);
  let cursor = dirname(destination);
  while (cursor !== stopAt && isWithinDirectory(stopAt, cursor)) {
    try {
      await rmdir(cursor);
    } catch {
      break;
    }
    cursor = dirname(cursor);
  }
}

async function removeManagedEntry(
  profileHome: string,
  markerPath: string,
  marker: SharedAssetMarker
): Promise<void> {
  const destination = resolveTargetInsideHome(profileHome, marker.targetRelPath);
  const existing = await ifPresent(lstat(destination));
  if (existing && (await matchesManagedDestination(destination, existing, marker))) {
    await rm(destination, { force: true, recursive: existing.isDirectory() });
    await pruneEmptyParents(destination, profileHome);
  }
  await rm(markerPath, { force: true });
}

async function readAllMarkers(
  markersDir: string
): Promise<Array<{ markerPath: string; marker: SharedAssetMarker }>> {
  const entries = await ifPresent(readdir(markersDir, { withFileTypes: true }));
  if (!entries) return [];
  const results: Array<{ markerPath: string; marker: SharedAssetMarker }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const markerPath = join(markersDir, entry.name);
    const marker = await readMarkerFile(markerPath);
    if (marker) results.push({ markerPath, marker });
  }
  return results;
}

async function materializeEntry(options: {
  entry: SharedAssetEntrySpec;
  destination: string;
  markerPath: string;
  platform: NodeJS.Platform;
  symlinkImpl: typeof symlink;
}): Promise<void> {
  const { entry, destination, markerPath, platform, symlinkImpl } = options;
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  if (entry.entryType === 'dir') {
    const linkKind = platform === 'win32' ? 'junction' : 'dir';
    try {
      await symlinkImpl(entry.sourcePath, destination, linkKind);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return;
      if (platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) return;
      throw error;
    }
    const created = await ifPresent(lstat(destination));
    if (created?.isSymbolicLink()) {
      await writeMarkerFile(markerPath, {
        kind: platform === 'win32' ? 'junction' : 'symlink',
        targetRelPath: entry.targetRelPath,
        sourcePath: entry.sourcePath,
      });
    }
    return;
  }

  try {
    await symlinkImpl(entry.sourcePath, destination, 'file');
    const created = await ifPresent(lstat(destination));
    if (created?.isSymbolicLink()) {
      await writeMarkerFile(markerPath, {
        kind: 'symlink',
        targetRelPath: entry.targetRelPath,
        sourcePath: entry.sourcePath,
      });
    }
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return;
    if (code !== 'EPERM' && code !== 'EACCES') throw error;
  }

  const sourceStats = await ifPresent(stat(entry.sourcePath));
  if (!sourceStats?.isFile()) return;
  const sourceHash = await sha256File(entry.sourcePath);
  await copyFile(entry.sourcePath, destination);
  await writeMarkerFile(markerPath, {
    kind: 'copy',
    targetRelPath: entry.targetRelPath,
    sourcePath: entry.sourcePath,
    sha256: sourceHash,
    sourceMtimeMs: sourceStats.mtimeMs,
    sourceSize: sourceStats.size,
  });
}

/**
 * Synchronizes allowlisted read-only host skills and instruction files into an
 * isolated profile home while tracking Lody ownership markers outside `profileHome`.
 */
export async function syncAgentProfileSharedAssets(
  options: SyncAgentProfileSharedAssetsOptions
): Promise<void> {
  const profileHome = resolve(options.profileHome);
  const profileDir = resolve(options.profileDir);
  await ensureNotSymlinkDir(profileDir);
  await ensureNotSymlinkDir(profileHome);

  const markersDir = join(profileDir, MARKERS_DIR_NAME);
  await ensureNotSymlinkDir(markersDir);

  if (!options.enabled) {
    const existingMarkers = await readAllMarkers(markersDir);
    for (const { markerPath, marker } of existingMarkers) {
      await removeManagedEntry(profileHome, markerPath, marker);
    }
    return;
  }

  const platform = options.platform ?? process.platform;
  const symlinkImpl = options.createSymlink ?? symlink;
  const hostHomeDir = resolve(options.hostHomeDir ?? homedir());
  const resolvedProfileDir = await resolveSafePath(profileDir);
  const candidates = await collectAllowedEntries(options.agentType, hostHomeDir);

  const activeEntries = new Map<string, SharedAssetEntrySpec>();
  for (const entry of candidates) {
    const sourceStats = await ifPresent(stat(entry.sourcePath));
    if (!sourceStats) continue;
    if (entry.entryType === 'file' && !sourceStats.isFile()) continue;
    if (entry.entryType === 'dir' && !sourceStats.isDirectory()) continue;

    const resolvedSource = await resolveSafePath(entry.sourcePath);
    if (
      isWithinDirectory(profileDir, resolvedSource) ||
      isWithinDirectory(resolvedProfileDir, resolvedSource)
    ) {
      continue;
    }
    activeEntries.set(entry.targetRelPath, {
      ...entry,
      sourcePath: resolve(entry.sourcePath),
    });
  }

  const existingMarkers = await readAllMarkers(markersDir);
  const existingMarkerByRelPath = new Map(
    existingMarkers.map((item) => [item.marker.targetRelPath, item])
  );

  for (const { markerPath, marker } of existingMarkers) {
    const active = activeEntries.get(marker.targetRelPath);
    if (!active || active.sourcePath !== marker.sourcePath) {
      await removeManagedEntry(profileHome, markerPath, marker);
      existingMarkerByRelPath.delete(marker.targetRelPath);
    }
  }

  if (activeEntries.size === 0) return;

  await mkdir(profileHome, { recursive: true, mode: 0o700 });
  await mkdir(markersDir, { recursive: true, mode: 0o700 });

  for (const entry of activeEntries.values()) {
    const destination = resolveTargetInsideHome(profileHome, entry.targetRelPath);
    const markerPath = markerFilePath(markersDir, entry.targetRelPath);
    const markerRecord = existingMarkerByRelPath.get(entry.targetRelPath);
    const existing = await ifPresent(lstat(destination));

    if (!markerRecord) {
      if (existing) {
        // Never overwrite native or user-created files/directories without a Lody marker.
        continue;
      }
      await materializeEntry({ entry, destination, markerPath, platform, symlinkImpl });
      continue;
    }

    if (!existing) {
      await materializeEntry({ entry, destination, markerPath, platform, symlinkImpl });
      continue;
    }

    if (markerRecord.marker.kind === 'copy' && entry.entryType === 'file') {
      const sourceStats = await ifPresent(stat(entry.sourcePath));
      if (!sourceStats?.isFile()) continue;
      if (
        markerRecord.marker.sourceMtimeMs === sourceStats.mtimeMs &&
        markerRecord.marker.sourceSize === sourceStats.size
      ) {
        continue;
      }
      if (!(await matchesManagedDestination(destination, existing, markerRecord.marker))) {
        // Destination copy was modified locally inside the profile; leave it untouched.
        continue;
      }
      const nextHash = await sha256File(entry.sourcePath);
      await copyFile(entry.sourcePath, destination);
      await writeMarkerFile(markerPath, {
        kind: 'copy',
        targetRelPath: entry.targetRelPath,
        sourcePath: entry.sourcePath,
        sha256: nextHash,
        sourceMtimeMs: sourceStats.mtimeMs,
        sourceSize: sourceStats.size,
      });
    }
  }
}
