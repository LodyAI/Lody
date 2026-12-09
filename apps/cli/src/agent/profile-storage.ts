import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

declare const canonicalProfileHomeBrand: unique symbol;

/** Verified canonical non-symlink `profileDir/home` path with no trailing separator. */
export type CanonicalProfileHome = string & { readonly [canonicalProfileHomeBrand]: true };

export type ProfileOwner = {
  workspaceId: string;
  machineId: string;
  configId: string;
};

export function ownerIdentity(owner: ProfileOwner): string {
  return createHash('sha256')
    .update(JSON.stringify([owner.workspaceId, owner.machineId, owner.configId]))
    .digest('hex');
}

export class KeyedOperationLock {
  private readonly operations = new Map<string, Promise<unknown>>();

  exclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.operations.get(key) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(task);
    this.operations.set(key, current);
    void current
      .finally(() => {
        if (this.operations.get(key) === current) this.operations.delete(key);
      })
      .catch(() => {});
    return current;
  }
}

export async function pathExists(targetPath: string): Promise<boolean> {
  return await lstat(targetPath).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  );
}

export async function ensurePrivateRoot(dirPath: string, errorMessage: string): Promise<string> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  if ((await lstat(dirPath)).isSymbolicLink()) {
    throw new Error(errorMessage);
  }
  return await realpath(dirPath);
}

export async function ensurePrivateChildDir(
  canonicalParent: string,
  childName: string,
  errorMessage: string
): Promise<string> {
  const dirPath = path.join(canonicalParent, childName);
  await mkdir(dirPath, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  if ((await lstat(dirPath)).isSymbolicLink() || (await realpath(dirPath)) !== dirPath) {
    throw new Error(errorMessage);
  }
  return dirPath;
}

export async function ensurePrivateHome(
  profileDir: string,
  errorMessage: string
): Promise<CanonicalProfileHome> {
  return (await ensurePrivateChildDir(profileDir, 'home', errorMessage)) as CanonicalProfileHome;
}

export function profileHomePath(canonicalProfileDir: string): CanonicalProfileHome {
  return path.resolve(path.join(canonicalProfileDir, 'home')) as CanonicalProfileHome;
}

export async function readJsonRecord<T>(
  filePath: string,
  schema: z.ZodType<T>,
  invalidMessage: string
): Promise<T | undefined> {
  try {
    if ((await lstat(filePath)).isSymbolicLink()) throw new Error(invalidMessage);
    return schema.parse(JSON.parse(await readFile(filePath, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    // Raw JSON parser diagnostics may echo untrusted file contents.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(invalidMessage);
  }
}

export async function writeJsonAtomic(
  directory: string,
  fileName: string,
  payload: unknown
): Promise<void> {
  const temporary = path.join(directory, `${fileName}-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(payload), { flag: 'wx', mode: 0o600 });
    await rename(temporary, path.join(directory, fileName));
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function claimOrVerifyBinding<T>(options: {
  rootDir: string;
  owner: ProfileOwner;
  expected: T;
  schema: z.ZodType<T>;
  matches: (stored: T, expected: T) => boolean;
  invalidMessage: string;
  mismatchMessage: string;
}): Promise<void> {
  const bindingPath = path.join(options.rootDir, `binding-${ownerIdentity(options.owner)}.json`);
  try {
    await writeFile(bindingPath, JSON.stringify(options.expected), {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  if ((await lstat(bindingPath)).isSymbolicLink()) {
    throw new Error(options.invalidMessage);
  }
  const stored = options.schema.parse(JSON.parse(await readFile(bindingPath, 'utf8')));
  if (!options.matches(stored, options.expected)) {
    throw new Error(options.mismatchMessage);
  }
}

export async function hasBindingMarker(rootDir: string, owner: ProfileOwner): Promise<boolean> {
  try {
    await lstat(path.join(rootDir, `binding-${ownerIdentity(owner)}.json`));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function scanUuidDirectories(dirPath: string): Promise<string[]> {
  const entries = await readdir(dirPath, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  );
  return entries
    .filter((entry) => entry.isDirectory() && z.uuid().safeParse(entry.name).success)
    .map((entry) => entry.name);
}
