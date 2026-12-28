import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const ALLOWED_PLACEHOLDER_ENTRIES = new Set([
  '.DS_Store',
  '.gitignore',
  '.gitkeep',
  'Thumbs.db',
  'desktop.ini',
]);

export type ExportPermissionOptions = {
  encrypted?: boolean;
  rootDir?: string;
};

export async function ensureExportDir(
  dirPath: string,
  options?: ExportPermissionOptions
): Promise<void> {
  const encrypted = options?.encrypted === true;
  const firstCreated = await fs.mkdir(dirPath, {
    recursive: true,
    ...(encrypted ? { mode: 0o700 } : {}),
  });
  if (!encrypted || process.platform === 'win32' || !firstCreated) return;
  const resolvedTarget = path.resolve(dirPath);
  const resolvedFirstCreated = path.resolve(firstCreated);
  let current = resolvedTarget;
  while (true) {
    await fs.chmod(current, 0o700);
    if (current === resolvedFirstCreated) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    const rel = path.relative(resolvedFirstCreated, parent);
    if (rel.startsWith('..') || path.isAbsolute(rel)) break;
    current = parent;
  }
}

export async function writeExportFile(
  filePath: string,
  data: string | Uint8Array,
  options?: ExportPermissionOptions
): Promise<void> {
  const encrypted = options?.encrypted === true;
  const dir = path.dirname(filePath);
  await ensureExportDir(dir, { encrypted, rootDir: options?.rootDir });
  if (encrypted && process.platform !== 'win32') {
    const temporary = path.join(dir, `.${path.basename(filePath)}.${randomUUID()}.tmp`);
    const handle = await fs.open(temporary, 'wx', 0o600);
    try {
      if (typeof data === 'string') {
        await handle.writeFile(data, 'utf8');
      } else {
        await handle.writeFile(data);
      }
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => {});
      await fs.unlink(temporary).catch(() => {});
      throw error;
    }
    await handle.close();
    try {
      await fs.rename(temporary, filePath);
    } catch (error) {
      await fs.unlink(temporary).catch(() => {});
      throw error;
    }
    return;
  }
  if (typeof data === 'string') {
    await fs.writeFile(filePath, data, { encoding: 'utf8', ...(encrypted ? { mode: 0o600 } : {}) });
  } else {
    await fs.writeFile(filePath, data, encrypted ? { mode: 0o600 } : undefined);
  }
}

export async function prepareExportOutputDir(
  outputDir: string,
  options?: Pick<ExportPermissionOptions, 'encrypted'>
): Promise<void> {
  try {
    const stats = await fs.stat(outputDir);
    if (!stats.isDirectory()) {
      throw new Error(`Output path exists and is not a directory: ${outputDir}`);
    }

    const entries = await fs.readdir(outputDir);
    const blockingEntries = entries.filter((entry) => !ALLOWED_PLACEHOLDER_ENTRIES.has(entry));
    if (blockingEntries.length > 0) {
      throw new Error(
        `Output directory is not empty: ${outputDir} (found: ${blockingEntries.join(', ')})`
      );
    }
    if (options?.encrypted && process.platform !== 'win32') {
      await fs.chmod(outputDir, 0o700);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      await ensureExportDir(outputDir, { encrypted: options?.encrypted });
      return;
    }
    throw error;
  }
}
