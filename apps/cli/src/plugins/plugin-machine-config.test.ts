import { identityPluginVault, eraseIdentityPluginCustody } from './identity-plugin-vault';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import {
  buildWindowsOwnerAclScript,
  PrivateSecretStore,
  PrivateSecretStoreError,
} from '@/lib/private-secret-store';
import {
  createFileMachineConfigVault,
  resolveProjectConfig,
  machineConfig,
} from './plugin-machine-config';
import type { PluginManifest } from '@lody/shared/plugins/manifest-schema';
it('hydrates private values only from the workspace-specific credential entry', async () => {
  const store = new Map<string, string>();
  const vault = {
    read: async (k: string) => store.get(k),
    write: async (k: string, v: string) => {
      store.set(k, v);
    },
  };
  const manifest: PluginManifest = {
    id: 'demo',
    title: 'Demo',
    version: '1.0.0',
    sdk: '^1.0.0',
    config: {
      credential: { type: 'secret', label: 'Credential', required: true },
      theme: { type: 'string', scope: 'client', label: 'Theme' },
    },
  };
  const config = machineConfig(manifest, 'a', 'm', vault);
  await expect(config.resolve({ credential: 'spoofed' })).rejects.toThrow('Missing required');
  expect(await config.configured({ credential: 'spoofed' })).toEqual([]);
  await config.set('credential', 'test-value');
  expect(await config.configured({ theme: 'dark' })).toEqual(['credential', 'theme']);
  expect(await config.resolve({ theme: 'dark' })).toEqual({ credential: 'test-value' });
  await expect(machineConfig(manifest, 'b', 'm', vault).resolve()).rejects.toThrow(
    'Missing required'
  );
});

it('keeps encrypted configuration in identity custody, not an unscoped plugin credential', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-config-identity-'));
  const keys = new Map<string, string>();
  const os = {
    remove: async (key: string) => keys.delete(key),
    read: async (k: string) => keys.get(k),
    write: async (k: string, v: string) => {
      keys.set(k, v);
    },
  };
  try {
    const roots = ['ledger-a/device-a', 'ledger-b/device-a', 'ledger-a/device-b'].map((p) =>
      join(dir, p, 'plugins')
    );
    for (const [index, root] of roots.entries())
      await identityPluginVault(root, os).write(
        'same workspace and plugin',
        `synthetic-secret-${index}`
      );
    for (const [index, root] of roots.entries()) {
      expect(await identityPluginVault(root, os).read('same workspace and plugin')).toBe(
        `synthetic-secret-${index}`
      );
      const files = await readdir(join(root, 'settings-v2'));
      expect(
        (await readFile(join(root, 'settings-v2', files[0]!))).includes(
          Buffer.from('synthetic-secret')
        )
      ).toBe(false);
    }
    const legacyKey = JSON.stringify(['workspace', 'machine', 'plugin', 'credential']);
    keys.set(legacyKey, 'synthetic-plaintext');
    const originalKeys = new Set(keys.keys());
    await expect(
      eraseIdentityPluginCustody(roots[0]!, {
        remove: async () => {
          throw Error('vault locked');
        },
      })
    ).rejects.toThrow('vault locked');
    expect(await identityPluginVault(roots[0]!, os).read('same workspace and plugin')).toBe(
      'synthetic-secret-0'
    );
    await eraseIdentityPluginCustody(roots[0]!, os);
    await eraseIdentityPluginCustody(roots[0]!, os);
    originalKeys.delete(JSON.stringify(['encrypted-plugin-config', roots[0]]));
    expect(new Set(keys.keys())).toEqual(originalKeys);
    expect(keys.get(legacyKey)).toBe('synthetic-plaintext');
    expect(
      await identityPluginVault(roots[0]!, os).read('same workspace and plugin')
    ).toBeUndefined();
    expect(await identityPluginVault(roots[2]!, os).read('same workspace and plugin')).toBe(
      'synthetic-secret-2'
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('does not hydrate project values into the process-wide context', async () => {
  const manifest: PluginManifest = {
    id: 'sample',
    sdk: '1.x',
    version: '1.0.0',
    title: 'Sample',
    config: { name: { type: 'string', label: 'Name', scope: 'project', required: true } },
  };
  expect(await machineConfig(manifest, 'w', 'm').resolve({ name: 'workspace' })).toEqual({});
  expect(() => resolveProjectConfig(manifest, undefined)).toThrow('required project');
  expect(resolveProjectConfig(manifest, { name: 'project', token: 'wrong' })).toEqual({
    name: 'project',
  });
});

it('persists machine config and encrypted identity plugin custody in owner-only private files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-config-file-vault-'));
  try {
    const vaultDir = join(dir, 'plugin-config');
    const vault = createFileMachineConfigVault(vaultDir);
    const identityRoot = join(dir, 'identity', 'plugins');

    await identityPluginVault(identityRoot, vault).write('plugin-a', 'synthetic-token');
    expect(await identityPluginVault(identityRoot, vault).read('plugin-a')).toBe('synthetic-token');

    const entries = await readdir(vaultDir);
    expect(entries).toHaveLength(1);
    const keyFile = join(vaultDir, entries[0]!);
    if (process.platform !== 'win32') {
      expect((await stat(vaultDir)).mode & 0o777).toBe(0o700);
      expect((await stat(keyFile)).mode & 0o777).toBe(0o600);
    }

    await eraseIdentityPluginCustody(identityRoot, vault);
    expect(await readdir(vaultDir)).toEqual([]);
    expect(await identityPluginVault(identityRoot, vault).read('plugin-a')).toBeUndefined();

    // Symlink target is rejected instead of being followed.
    const decoy = join(dir, 'decoy');
    await writeFile(decoy, 'decoy', { mode: 0o600 });
    await symlink(decoy, keyFile);
    await expect(
      vault.read(JSON.stringify(['encrypted-plugin-config', identityRoot]))
    ).rejects.toThrow('symlink');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('treats legacy OS-vault settings/ as unconfigured and allows clean re-entry in settings-v2/', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-config-legacy-upgrade-'));
  try {
    const vaultDir = join(dir, 'plugin-config');
    const vault = createFileMachineConfigVault(vaultDir);
    const identityRoot = join(dir, 'identity', 'plugins');
    const manifest: PluginManifest = {
      id: 'demo',
      title: 'Demo',
      version: '1.0.0',
      sdk: '^1.0.0',
      config: {
        apiKey: { type: 'secret', label: 'API Key', required: true },
        webhookSecret: { type: 'secret', label: 'Webhook Secret' },
      },
    };

    // Simulate legacy OS-vault ciphertexts left behind in settings/ with no file-backed wrapping key.
    await mkdir(join(identityRoot, 'settings'), { recursive: true, mode: 0o700 });
    const legacyCfg = machineConfig(manifest, 'ws-1', 'machine-1', {
      read: async () => undefined,
      write: async (key, value) => {
        const { createHash } = await import('node:crypto');
        await writeFile(
          join(identityRoot, 'settings', createHash('sha256').update(key).digest('hex')),
          Buffer.from(`legacy-os-ciphertext:${value}`),
          { mode: 0o600 }
        );
      },
    });
    await legacyCfg.set('apiKey', 'old-api-key');
    await legacyCfg.set('webhookSecret', 'old-webhook-secret');

    const config = machineConfig(
      manifest,
      'ws-1',
      'machine-1',
      identityPluginVault(identityRoot, vault)
    );
    // Legacy settings/ must be ignored rather than throwing "wrapping key unavailable".
    expect(await config.configured()).toEqual([]);

    // Partial re-entry writes into settings-v2/ without failing when reading untouched legacy fields.
    await config.set('apiKey', 'new-api-key');
    expect(await config.configured()).toEqual(['apiKey']);
    expect(await config.resolve()).toEqual({ apiKey: 'new-api-key' });

    // Erasure cleans up both legacy settings/ and new settings-v2/ plus the wrapping key.
    await eraseIdentityPluginCustody(identityRoot, vault);
    await expect(stat(identityRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(vaultDir)).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('initializes Windows directory ACLs on new or empty dirs and verifies non-empty dirs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'private-secret-acl-'));
  try {
    const calls: Array<{ directory: string; initialize: boolean }> = [];
    const aclHook = async (directory: string, initialize: boolean) => {
      calls.push({ directory, initialize });
    };

    const freshDir = join(dir, 'fresh');
    const freshStore = new PrivateSecretStore(freshDir, undefined, { directoryAcl: aclHook });
    // Missing directory: read/remove skip ACL check.
    expect(await freshStore.read('k1')).toBeUndefined();
    expect(await freshStore.remove('k1')).toBe(false);
    expect(calls).toEqual([]);

    // First write creates directory -> initialize = true.
    await freshStore.write('k1', 'v1');
    expect(calls).toEqual([{ directory: freshDir, initialize: true }]);

    // Subsequent write/read/remove on non-empty directory -> initialize = false (verify only).
    calls.length = 0;
    await freshStore.write('k2', 'v2');
    await freshStore.read('k1');
    await freshStore.remove('k2');
    expect(calls).toEqual([
      { directory: freshDir, initialize: false },
      { directory: freshDir, initialize: false },
      { directory: freshDir, initialize: false },
    ]);

    // Pre-existing empty directory -> write initializes ACL (initialize = true).
    const emptyDir = join(dir, 'preexisting-empty');
    await mkdir(emptyDir, { mode: 0o700 });
    calls.length = 0;
    const emptyStore = new PrivateSecretStore(emptyDir, undefined, { directoryAcl: aclHook });
    await emptyStore.write('k1', 'v1');
    expect(calls).toEqual([{ directory: emptyDir, initialize: true }]);

    // Failing ACL verification blocks read/write/remove cleanly.
    const blockedStore = new PrivateSecretStore(emptyDir, undefined, {
      directoryAcl: async () => {
        throw new PrivateSecretStoreError('permissions', 'ACL verification failed');
      },
    });
    await expect(blockedStore.read('k1')).rejects.toThrow('ACL verification failed');
    await expect(blockedStore.write('k1', 'v2')).rejects.toThrow('ACL verification failed');
    await expect(blockedStore.remove('k1')).rejects.toThrow('ACL verification failed');

    // Script contract: Set-Acl only when initialize === true; verification always present.
    const initScript = buildWindowsOwnerAclScript('C:\\Users\\alice\\.lody\\plugin-config', true);
    expect(initScript).toContain('Set-Acl -LiteralPath $p -AclObject $a');
    expect(initScript).toContain('SetAccessRuleProtection($true, $false)');
    expect(initScript).toContain('ReparsePoint');
    expect(initScript).toContain('GetOwner([Security.Principal.SecurityIdentifier])');

    const verifyScript = buildWindowsOwnerAclScript(
      'C:\\Users\\alice\\.lody\\plugin-config',
      false
    );
    expect(verifyScript).not.toContain('Set-Acl');
    expect(verifyScript).toContain('ReparsePoint');
    expect(verifyScript).toContain('GetOwner([Security.Principal.SecurityIdentifier])');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('does not let an overlapping unconfigured read reject a concurrent first-time write', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-config-concurrent-init-'));
  try {
    const identityRoot = join(dir, 'identity', 'plugins');
    const seedKeys = new Map<string, string>();
    await identityPluginVault(identityRoot, {
      read: async (k) => seedKeys.get(k),
      write: async (k, v) => {
        seedKeys.set(k, v);
      },
    }).write('k1', '"stale"');

    const keys = new Map<string, string>();
    let keyWrites = 0;
    let firstReadStarted!: () => void;
    const enteredFirstRead = new Promise<void>((resolve) => {
      firstReadStarted = resolve;
    });
    let releaseReads!: () => void;
    const readGate = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    let readCalls = 0;

    const delayedVault = {
      read: async (k: string) => {
        readCalls += 1;
        if (readCalls === 1) firstReadStarted();
        await readGate;
        return keys.get(k);
      },
      write: async (k: string, v: string) => {
        keyWrites += 1;
        keys.set(k, v);
      },
    };

    const vault = identityPluginVault(identityRoot, delayedVault);
    const pendingRead = vault.read('k1');
    await enteredFirstRead;
    const pendingWrite = vault.write('k2', '"secret"');
    releaseReads();

    const [, readResult] = await Promise.all([pendingWrite, pendingRead]);
    expect(readResult).toBeUndefined();
    expect(keyWrites).toBe(1);
    expect(await vault.read('k2')).toBe('"secret"');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('treats undecryptable settings-v2 ciphertext after wrapping-key loss as unconfigured and recovers on write', async () => {
  const { createHash } = await import('node:crypto');
  const dir = await mkdtemp(join(tmpdir(), 'plugin-config-key-loss-'));
  try {
    const identityRoot = join(dir, 'identity', 'plugins');
    const keys = new Map<string, string>();
    const backing = {
      read: async (k: string) => keys.get(k),
      write: async (k: string, v: string) => {
        keys.set(k, v);
      },
    };

    const initial = identityPluginVault(identityRoot, backing);
    await initial.write('k1', '"old-1"');
    await initial.write('k2', '"old-2"');
    await writeFile(
      join(identityRoot, 'settings-v2', createHash('sha256').update('k3').digest('hex')),
      Buffer.alloc(10, 0xaa),
      { mode: 0o600 }
    );
    expect(await initial.read('k1')).toBe('"old-1"');

    // Simulate backing keychain reset while settings-v2/ ciphertexts remain on disk.
    keys.clear();

    const recovered = identityPluginVault(identityRoot, backing);
    expect(await recovered.read('k1')).toBeUndefined();
    expect(await recovered.read('k3')).toBeUndefined();
    await recovered.write('k1', '"new"');
    expect(await recovered.read('k1')).toBe('"new"');
    // Stale sibling ciphertext under the lost key and truncated files degrade to unconfigured.
    expect(await recovered.read('k2')).toBeUndefined();
    expect(await recovered.read('k3')).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('reads non-secret machine values separately from secrets and supports removing optional fields', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-config-machine-readback-'));
  try {
    const vault = createFileMachineConfigVault(join(dir, 'plugin-config'));
    const identityVault = identityPluginVault(join(dir, 'identity', 'plugins'), vault);
    const manifest: PluginManifest = {
      id: 'instabox',
      title: 'InstaBox',
      version: '1.0.0',
      sdk: '^1.0.0',
      config: {
        apiKey: { type: 'secret', label: 'API Key', required: true },
        registrationToken: { type: 'secret', label: 'Pairing Token' },
        templateId: {
          type: 'string',
          scope: 'machine',
          label: 'Template',
          default: 'agent-browser',
        },
        bootstrapCommand: {
          type: 'string',
          scope: 'machine',
          label: 'Bootstrap command',
        },
      },
    };
    const config = machineConfig(manifest, 'ws-1', 'machine-1', identityVault);
    await config.set('apiKey', 'ibk_secret');
    await config.set('registrationToken', 'pair_optional');
    await config.set('templateId', 'custom-template');
    await config.set('bootstrapCommand', 'echo boot');

    expect(await config.readNonSecretMachineValues()).toEqual({
      templateId: 'custom-template',
      bootstrapCommand: 'echo boot',
    });
    expect(await config.configured()).toEqual([
      'apiKey',
      'registrationToken',
      'templateId',
      'bootstrapCommand',
    ]);

    // Clearing optional machine string and optional secret removes them from vault & configured.
    expect(await config.remove('bootstrapCommand', { enabled: true })).toBe(true);
    expect(await config.remove('registrationToken', { enabled: true })).toBe(true);
    expect(await config.remove('registrationToken', { enabled: true })).toBe(false);
    expect(await config.readNonSecretMachineValues()).toEqual({
      templateId: 'custom-template',
    });
    expect(await config.configured()).toEqual(['apiKey', 'templateId']);
    expect(await config.resolve()).toEqual({
      apiKey: 'ibk_secret',
      templateId: 'custom-template',
    });

    // Required field without default cannot be removed while plugin is enabled,
    // while a field with a default reverts to its manifest default.
    await expect(config.remove('apiKey', { enabled: true })).rejects.toThrow(
      'Cannot clear required configuration: apiKey'
    );
    expect(await config.remove('templateId', { enabled: true })).toBe(true);
    expect(await config.readNonSecretMachineValues()).toEqual({});
    expect(await config.resolve()).toEqual({
      apiKey: 'ibk_secret',
      templateId: 'agent-browser',
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
