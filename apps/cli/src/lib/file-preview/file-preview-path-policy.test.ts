import fs from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  RESTRICTED_PREVIEW_PATH_MESSAGE,
  resolveExistingPathIgnoringCaseAndNormalization,
  resolveFilePreviewPath,
  resolveLexicalPreviewPath,
  type FilePreviewDirectoryReader,
} from './file-preview-path-policy';

const ROOT = path.resolve('/ws');

/**
 * An in-memory tree, so the folding rule is exercised on every machine.
 *
 * Against the real filesystem this code is unreachable on a case-insensitive
 * volume — `exists` answers true for the requested spelling and the fold branch
 * never runs — which is most development machines, and this repository gates
 * changes on a local check rather than CI.
 */
function reader(tree: Record<string, readonly string[]>): FilePreviewDirectoryReader {
  const entriesOf = (directoryPath: string): readonly string[] | null =>
    tree[directoryPath] ?? null;
  return {
    exists: (candidatePath) => {
      if (tree[candidatePath] !== undefined) return true;
      const entries = entriesOf(path.dirname(candidatePath));
      return entries !== null && entries.includes(path.basename(candidatePath));
    },
    readNames: entriesOf,
  };
}

const walk = (relativePath: string, tree: Record<string, readonly string[]>) =>
  resolveExistingPathIgnoringCaseAndNormalization(ROOT, relativePath, reader(tree));

describe('resolveExistingPathIgnoringCaseAndNormalization', () => {
  it('returns the on-disk spelling when only Unicode normalization differs', () => {
    const decomposed = 'café.md'.normalize('NFD');
    const docs = path.join(ROOT, 'docs');
    expect(
      walk(path.join('docs', 'café.md'.normalize('NFC')), {
        [ROOT]: ['docs'],
        [docs]: [decomposed],
      })
    ).toBe(path.join(docs, decomposed));
  });

  it('folds a directory segment as well as the file name', () => {
    const src = path.join(ROOT, 'Src');
    expect(walk(path.join('src', 'app.ts'), { [ROOT]: ['Src'], [src]: ['app.ts'] })).toBe(
      path.join(src, 'app.ts')
    );
  });

  it('prefers the byte-identical name over a folded sibling', () => {
    expect(walk('readme.md', { [ROOT]: ['README.md', 'readme.md'] })).toBe(
      path.join(ROOT, 'readme.md')
    );
  });

  it('declines when two entries answer to the same folded spelling', () => {
    expect(walk('readme.md', { [ROOT]: ['README.md', 'ReadMe.md'] })).toBeNull();
  });

  it('takes the byte-identical name when normalization twins both exist', () => {
    const composed = 'café.md'.normalize('NFC');
    expect(walk(composed, { [ROOT]: [composed, 'café.md'.normalize('NFD')] })).toBe(
      path.join(ROOT, composed)
    );
  });

  it('declines when normalization twins collide and neither is the requested spelling', () => {
    expect(
      walk('café.md'.normalize('NFC'), {
        [ROOT]: ['café.md'.normalize('NFD'), 'CAFÉ.md'.normalize('NFD')],
      })
    ).toBeNull();
  });
});

describe('resolveFilePreviewPath against a real filesystem', () => {
  const created: string[] = [];
  afterEach(async () => {
    await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });
  const makeDir = async (prefix: string) => {
    const dir = await mkdtemp(path.join(tmpdir(), prefix));
    created.push(dir);
    return dir;
  };

  it('resolves absolute and home-rooted local paths without a workspace, but never guesses a relative base', async () => {
    const homeDir = await makeDir('preview-home-');
    const file = path.join(homeDir, 'notes.md');
    await writeFile(file, '# Synthetic note');
    const absolutePath = fs.realpathSync(file);
    for (const requestedPath of [file, '~/notes.md']) {
      expect(
        resolveFilePreviewPath({
          workspaceRoot: null,
          requestedPath,
          options: { allowArbitraryPaths: true, homeDir },
        })
      ).toMatchObject({
        ok: true,
        resolved: { absolutePath, reportedPath: absolutePath, external: true },
      });
      expect(resolveFilePreviewPath({ workspaceRoot: null, requestedPath })).toMatchObject({
        ok: false,
        rejection: { code: 'workspace_root_unavailable' },
      });
    }
    for (const requestedPath of ['notes.md', '../notes.md']) {
      expect(
        resolveFilePreviewPath({
          workspaceRoot: null,
          requestedPath,
          options: { allowArbitraryPaths: true, homeDir },
        })
      ).toMatchObject({ ok: false, rejection: { code: 'workspace_root_unavailable' } });
    }
    expect(
      resolveFilePreviewPath({
        workspaceRoot: null,
        requestedPath: '~/missing.md',
        options: { allowArbitraryPaths: true, homeDir },
      })
    ).toMatchObject({ ok: false, rejection: { code: 'file_not_found' } });
    expect(
      resolveFilePreviewPath({
        workspaceRoot: null,
        requestedPath: homeDir,
        options: { allowArbitraryPaths: true, homeDir },
      })
    ).toMatchObject({ ok: false, rejection: { code: 'not_a_file' } });
  });

  it('allows non-sensitive external paths remotely while blocking global key, credential, and Lody secret paths', async () => {
    const homeDir = await makeDir('preview-home-');
    const workspaceRoot = await makeDir('preview-ws-');
    const tempDir = await makeDir('preview-tmp-');
    const customAwsCreds = path.join(tempDir, 'custom-aws-creds');
    const customAwsTarget = path.join(tempDir, 'vault-aws-secret');
    await writeFile(customAwsTarget, 'aws_secret_access_key = synthetic');
    await symlink(customAwsTarget, customAwsCreds);
    const customKubeConfig = path.join(tempDir, 'custom-kubeconfig');
    const customPiDir = path.join(tempDir, 'custom-pi-agent');
    const customMinimaxDir = path.join(tempDir, 'custom-minimax-data');
    const env: NodeJS.ProcessEnv = {
      LODY_DATA_DIR: path.join(homeDir, '.lody'),
      AWS_SHARED_CREDENTIALS_FILE: customAwsCreds,
      KUBECONFIG: customKubeConfig,
      PI_CODING_AGENT_DIR: customPiDir,
      MINIMAX_DATA_DIR: customMinimaxDir,
    };

    const allowedRelativeToHome = [
      ['Documents', 'spec.md'],
      ['.claude', 'plans', 'migration-plan.md'],
      ['.cargo', 'registry', 'src', 'lib.rs'],
      ['.m2', 'repository', 'org', 'pom.xml'],
      ['.lody', 'chats', 'session-1', 'artifact.txt'],
      ['.lody', 'repos', 'org---repo', 'worktrees', 'wt-1', 'README.md'],
      ['.lody', 'session-files', 'blob-1.txt'],
    ];
    for (const segments of allowedRelativeToHome) {
      const target = path.join(homeDir, ...segments);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, 'synthetic public artifact');
      expect(
        resolveFilePreviewPath({
          workspaceRoot,
          requestedPath: target,
          options: { homeDir, env },
        })
      ).toMatchObject({
        ok: true,
        resolved: { external: true },
      });
    }

    const tmpArtifact = path.join(tempDir, 'agent-plot.svg');
    await writeFile(tmpArtifact, '<svg/>');
    expect(
      resolveFilePreviewPath({
        workspaceRoot,
        requestedPath: tmpArtifact,
        options: { homeDir, env },
      })
    ).toMatchObject({
      ok: true,
      resolved: { external: true },
    });

    const deniedPaths = [
      path.join(homeDir, '.ssh', 'id_ed25519'),
      path.join(homeDir, '.gnupg', 'private-keys-v1.d', 'key.key'),
      path.join(homeDir, '.aws', 'credentials'),
      path.join(homeDir, '.config', 'gcloud', 'application_default_credentials.json'),
      path.join(homeDir, '.azure', 'msal_token_cache.json'),
      path.join(homeDir, '.kube', 'config'),
      path.join(homeDir, '.docker', 'config.json'),
      path.join(homeDir, '.netrc'),
      path.join(homeDir, '.git-credentials'),
      path.join(homeDir, '.npmrc'),
      path.join(homeDir, '.pypirc'),
      path.join(homeDir, '.cargo', 'credentials.toml'),
      path.join(homeDir, '.m2', 'settings.xml'),
      path.join(homeDir, '.pgpass'),
      path.join(homeDir, '.zsh_history'),
      path.join(homeDir, '.env'),
      path.join(homeDir, '.claude', '.credentials.json'),
      path.join(homeDir, '.claude.json'),
      path.join(homeDir, '.codex', 'auth.json'),
      path.join(homeDir, '.gemini', 'oauth_creds.json'),
      path.join(homeDir, '.kimi-code', 'credentials', 'kimi-code.json'),
      path.join(homeDir, '.grok', 'auth.json'),
      path.join(homeDir, '.grok', 'config.toml'),
      path.join(homeDir, '.pi', 'agent', 'auth.json'),
      path.join(homeDir, '.pi', 'agent', 'models.json'),
      path.join(homeDir, '.sorbet', 'credentials.json'),
      path.join(customPiDir, 'auth.json'),
      path.join(customPiDir, 'models.json'),
      path.join(homeDir, '.minimax', 'auth', 'auth-state.json'),
      path.join(homeDir, '.minimax', 'config.yaml'),
      path.join(customMinimaxDir, 'auth', 'prod', 'cn', 'mcode-public', 'auth-state.json'),
      path.join(customMinimaxDir, 'config.yaml'),
      path.join(homeDir, 'Library', 'Keychains', 'login.keychain-db'),
      path.join(
        homeDir,
        'Library',
        'Application Support',
        'Google',
        'Chrome',
        'Default',
        'Cookies'
      ),
      path.join(homeDir, 'Library', 'Application Support', 'Lody', 'config.json'),
      path.join(homeDir, 'AppData', 'Roaming', 'Microsoft', 'Protect', 'masterkey'),
      path.join(homeDir, '.lody', 'credentials.json'),
      path.join(homeDir, '.lody', 'broker.json'),
      path.join(homeDir, '.lody', 'broker-ws.json'),
      path.join(homeDir, '.lody', 'broker-ws.json.contexts', 'ctx.json'),
      path.join(homeDir, '.lody', 'run', 'daemon.json'),
      path.join(homeDir, '.lody', 'sorbet', 'auth.json'),
      path.join(homeDir, '.lody', 'codex-profiles', 'default', 'auth.json'),
      path.join(homeDir, '.lody', 'codex-profiles', 'credentials', 'abc.secret'),
      path.join(homeDir, '.lody', 'agent-profiles', 'claude', 'default', '.credentials.json'),
      path.join(homeDir, '.lody', 'mcp-auth', 'abc.secret'),
      path.join(homeDir, '.lody', 'plugin-config', 'abc.secret'),
      path.join(homeDir, '.lody', 'bot-connectors', 'abc.secret'),
      path.join(homeDir, '.lody', 'e2ee', 'custody', 'key'),
      path.join(homeDir, '.lody', 'memories', 'primary', 'SOUL.md'),
      path.join(homeDir, '.lody', 'logs', 'daemon.log'),
      path.join(homeDir, '.lody-oss', 'local-identity.json'),
      customAwsCreds,
      customAwsTarget,
      customKubeConfig,
      ...(path.sep === '/'
        ? [
            '/etc/ssh/ssh_host_ed25519_key',
            '/etc/shadow',
            '/proc/self/environ',
            '/run/secrets/db_password',
            '/var/run/secrets/kubernetes.io/serviceaccount/token',
          ]
        : []),
    ];

    for (const secretPath of deniedPaths) {
      // Missing secret paths must also report `path_not_allowed`, never `file_not_found`.
      expect(
        resolveFilePreviewPath({
          workspaceRoot,
          requestedPath: secretPath,
          options: { homeDir, env },
        })
      ).toEqual({
        ok: false,
        rejection: { code: 'path_not_allowed', message: RESTRICTED_PREVIEW_PATH_MESSAGE },
      });
    }

    // Existing secret files, symlinked dotfile vaults, differently-cased spellings, and workspace symlinks to secrets stay blocked.
    const externalGnupgVault = path.join(tempDir, 'dotfiles-gnupg');
    await mkdir(externalGnupgVault, { recursive: true });
    const vaultGpgKey = path.join(externalGnupgVault, 'secring.gpg');
    await writeFile(vaultGpgKey, 'SYNTHETIC GPG KEY');
    await symlink(externalGnupgVault, path.join(homeDir, '.gnupg'));

    const sshKey = path.join(homeDir, '.ssh', 'id_ed25519');
    await mkdir(path.dirname(sshKey), { recursive: true });
    await writeFile(sshKey, 'SYNTHETIC PRIVATE KEY');
    const lodyCreds = path.join(homeDir, '.lody', 'credentials.json');
    await mkdir(path.dirname(lodyCreds), { recursive: true });
    await writeFile(lodyCreds, '{"token":"synthetic"}');
    const workspaceLinkToSsh = path.join(workspaceRoot, 'ssh-dir');
    await symlink(path.dirname(sshKey), workspaceLinkToSsh);

    for (const candidate of [
      sshKey,
      vaultGpgKey,
      path.join(externalGnupgVault, 'nonexistent.gpg'),
      '~/.SSH/ID_ED25519',
      '~/.SSH/nonexistent_key',
      lodyCreds,
      path.join(workspaceLinkToSsh, 'id_ed25519'),
      path.join(workspaceLinkToSsh, 'nonexistent_key'),
    ]) {
      expect(
        resolveFilePreviewPath({
          workspaceRoot,
          requestedPath: candidate,
          options: { homeDir, env },
        })
      ).toEqual({
        ok: false,
        rejection: { code: 'path_not_allowed', message: RESTRICTED_PREVIEW_PATH_MESSAGE },
      });
    }

    // Same-machine local Electron preview retains explicit arbitrary-path read access.
    expect(
      resolveFilePreviewPath({
        workspaceRoot,
        requestedPath: sshKey,
        options: { allowArbitraryPaths: true, homeDir, env },
      })
    ).toMatchObject({ ok: true, resolved: { external: true } });

    // Even when a session workspace root is explicitly set inside Lody's private secret
    // directories (including custom LODY_DATA_DIR), remote preview unconditionally refuses them.
    const customDataDir = path.join(tempDir, 'custom-lody-data');
    for (const secretDir of ['mcp-auth', 'plugin-config', 'bot-connectors']) {
      const secretRoot = path.join(customDataDir, secretDir);
      const secretFile = path.join(secretRoot, 'deadbeef.secret');
      await mkdir(secretRoot, { recursive: true });
      await writeFile(secretFile, 'synthetic-secret');
      expect(
        resolveFilePreviewPath({
          workspaceRoot: secretRoot,
          requestedPath: secretFile,
          options: {
            homeDir,
            env: { ...env, LODY_DATA_DIR: customDataDir },
          },
        })
      ).toEqual({
        ok: false,
        rejection: { code: 'path_not_allowed', message: RESTRICTED_PREVIEW_PATH_MESSAGE },
      });
    }
  });
});

describe('filesystem error classification', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['EACCES', 'permission_denied'],
    ['EPERM', 'permission_denied'],
    ['EIO', 'transient_io'],
    ['ELOOP', 'transient_io'],
    ['ENOENT', 'file_not_found'],
    ['ENOTDIR', 'file_not_found'],
  ])('preserves %s instead of guessing absence', async (code, expected) => {
    const root = await mkdtemp(path.join(tmpdir(), 'preview-error-'));
    const homeDir = await mkdtemp(path.join(tmpdir(), 'preview-home-'));
    try {
      const target = path.join(root, 'present.md');
      await writeFile(target, 'synthetic content');
      expect(fs.existsSync(target)).toBe(true);
      const fail = () => {
        throw Object.assign(new Error('synthetic filesystem failure'), { code });
      };
      vi.spyOn(fs.realpathSync, 'native').mockImplementation(fail);
      vi.spyOn(fs, 'realpathSync').mockImplementation(fail);
      const failures: unknown[] = [];
      expect(
        resolveFilePreviewPath({
          workspaceRoot: root,
          requestedPath: target,
          options: {
            allowArbitraryPaths: true,
            homeDir,
            onIoError: (event) => failures.push(event),
          },
        })
      ).toMatchObject({ ok: false, rejection: { code: expected } });
      expect(failures).toContainEqual({ operation: 'realpath', path: target, code });
      // Error classification must not leak filesystem errors for restricted sensitive paths.
      expect(
        resolveFilePreviewPath({
          workspaceRoot: root,
          requestedPath: path.join(homeDir, '.ssh', 'id_rsa'),
          options: { allowArbitraryPaths: false, homeDir },
        })
      ).toMatchObject({ ok: false, rejection: { code: 'path_not_allowed' } });
    } finally {
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
      await rm(homeDir, { recursive: true, force: true });
    }
  });
});

describe('Windows leading-slash drive path normalization', () => {
  it('resolves leading-slash Windows drive paths onto the real drive root while preserving UNC and POSIX paths', () => {
    expect(
      resolveLexicalPreviewPath(
        '/D:/work/models/scene.blend',
        'D:\\work',
        'C:\\Users\\dev',
        'win32'
      )
    ).toBe('D:\\work\\models\\scene.blend');
    expect(
      resolveLexicalPreviewPath(
        '\\D:\\work\\models\\scene.blend',
        'D:\\work',
        'C:\\Users\\dev',
        'win32'
      )
    ).toBe('D:\\work\\models\\scene.blend');
    expect(
      resolveLexicalPreviewPath('models/scene.blend', '/D:/work', 'C:\\Users\\dev', 'win32')
    ).toBe('D:\\work\\models\\scene.blend');
    expect(
      resolveLexicalPreviewPath(
        '/C:/Users/dev/.ssh/id_ed25519',
        'D:\\work',
        'C:\\Users\\dev',
        'win32'
      )
    ).toBe('C:\\Users\\dev\\.ssh\\id_ed25519');
    expect(
      resolveLexicalPreviewPath(
        '//D:/work/models/scene.blend',
        'D:\\work',
        'C:\\Users\\dev',
        'win32'
      )
    ).toBe('\\\\D:\\work\\models\\scene.blend');
    expect(
      resolveLexicalPreviewPath(
        '\\\\server\\share\\scene.blend',
        'D:\\work',
        'C:\\Users\\dev',
        'win32'
      )
    ).toBe('\\\\server\\share\\scene.blend');
    expect(
      resolveLexicalPreviewPath('/D:/work/models/scene.blend', '/ws', '/home/dev', 'linux')
    ).toBe('/D:/work/models/scene.blend');
  });
});
