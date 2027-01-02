import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { stat, rm, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { systemMachineConfigVault, type MachineConfigVault } from './plugin-machine-config';

const SETTINGS_DIR = 'settings-v2';
const LEGACY_SETTINGS_DIR = 'settings';
const wrappingKey = (root: string) => JSON.stringify(['encrypted-plugin-config', root]);

async function dirExists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    (error) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  );
}

/** Delete the exact credential before its on-disk ownership marker; a storage error is retryable. */
export async function eraseIdentityPluginCustody(
  root: string,
  vault: Pick<typeof systemMachineConfigVault, 'remove'> = systemMachineConfigVault
) {
  const used =
    (await dirExists(join(root, SETTINGS_DIR))) ||
    (await dirExists(join(root, LEGACY_SETTINGS_DIR)));
  if (used) await vault.remove(wrappingKey(root));
  await rm(root, { recursive: true, force: true });
}
/** Only the wrapping key lives in the local private vault; revoking this identity erases its ciphertext. */
export function identityPluginVault(
  root: string,
  vault: MachineConfigVault = systemMachineConfigVault
): MachineConfigVault {
  const directory = join(root, SETTINGS_DIR);
  const namespace = wrappingKey(root);
  const file = (key: string) => join(directory, createHash('sha256').update(key).digest('hex'));
  let cachedKey: Buffer | undefined;
  let creatingKey: Promise<Buffer> | undefined;
  let writeChain: Promise<unknown> = Promise.resolve();
  const enqueueWrite = <T>(work: () => Promise<T>): Promise<T> => {
    const next = writeChain.then(work, work);
    writeChain = next.catch(() => undefined);
    return next;
  };
  const ensureKey = () =>
    cachedKey
      ? Promise.resolve(cachedKey)
      : (creatingKey ??= (async () => {
          const retained = await vault.read(namespace);
          if (retained) {
            cachedKey = Buffer.from(retained, 'base64');
            return cachedKey;
          }
          const bytes = randomBytes(32);
          await vault.write(namespace, bytes.toString('base64'));
          cachedKey = bytes;
          return bytes;
        })().finally(() => {
          creatingKey = undefined;
        }));
  return {
    async read(key) {
      const data = await readFile(file(key)).catch((err) => {
        if (err.code === 'ENOENT') return undefined;
        throw err;
      });
      if (!data || data.length < 28) return undefined;
      let keyBytes = cachedKey;
      if (!keyBytes) {
        if (creatingKey) {
          keyBytes = await creatingKey;
        } else {
          const retained = await vault.read(namespace);
          if (!retained) return undefined;
          keyBytes = Buffer.from(retained, 'base64');
          cachedKey ??= keyBytes;
        }
      }
      try {
        const cipher = createDecipheriv('aes-256-gcm', keyBytes, data.subarray(0, 12));
        cipher.setAAD(Buffer.from(key));
        cipher.setAuthTag(data.subarray(12, 28));
        return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString();
      } catch {
        return undefined;
      }
    },
    write(key, value) {
      return enqueueWrite(async () => {
        // Persist ownership before creating the key, including on an interrupted first write.
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const nonce = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', await ensureKey(), nonce);
        cipher.setAAD(Buffer.from(key));
        const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
        const tmp = join(directory, randomUUID());
        await writeFile(tmp, Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]), {
          mode: 0o600,
        });
        await rename(tmp, file(key));
      });
    },
    remove(key) {
      return enqueueWrite(async () => {
        const target = file(key);
        const existed = await dirExists(target);
        await rm(target, { force: true });
        return existed;
      });
    },
  };
}
