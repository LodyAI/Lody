import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ACP_CAPABILITIES_REFRESH_CLIENT_BACKSTOP_MS,
  ACP_INIT_TIMEOUT_MS,
  ACP_NEW_SESSION_TIMEOUT_MS,
  ACP_NPX_STARTUP_MAX_ATTEMPTS,
} from '@lody/shared';
import { AcpTimeoutError } from './agent-client';
import {
  COLD_NPX_INIT_TIMEOUT_MS,
  DEFAULT_NPX_STARTUP_MAX_ATTEMPTS,
  isLikelyTransientNpxNetworkError,
  runNpxStartupWithRecovery,
  type NpxRuntimeProgressEvent,
  type NpxStartupAttemptInput,
} from './acp-npx-startup-policy';
import {
  getLodyNpmCacheDir,
  inspectNpxInstallState,
  isLodyNpmCacheDir,
  isLikelyBrokenNpxInstall,
  isLikelyNpmCacheCorruption,
  type NpxCacheIo,
  purgeBrokenNpxCache,
  purgeBrokenNpxInstall,
  purgeLodyNpmCache,
  withLodyNpmCacheForNpx,
} from './npx-cache';

const originalPlatform = process.env.LODY_PLATFORM;
const originalDataDir = process.env.LODY_DATA_DIR;

beforeEach(() => {
  process.env.LODY_PLATFORM = 'local';
  delete process.env.LODY_DATA_DIR;
});

afterEach(() => {
  if (originalPlatform === undefined) delete process.env.LODY_PLATFORM;
  else process.env.LODY_PLATFORM = originalPlatform;
  if (originalDataDir === undefined) delete process.env.LODY_DATA_DIR;
  else process.env.LODY_DATA_DIR = originalDataDir;
});

function makeIo(setup: {
  files?: Record<string, string>;
  dirs?: Record<string, string[]>;
  rmThrows?: string[];
}): NpxCacheIo & { removed: string[] } {
  const files = new Map(Object.entries(setup.files ?? {}));
  const dirs = new Map(
    Object.entries(setup.dirs ?? {}).map(([key, value]) => [key, new Set(value)])
  );
  const rmThrows = new Set(setup.rmThrows ?? []);
  const removed: string[] = [];
  return {
    removed,
    existsSync: (path) => files.has(path) || dirs.has(path),
    readFileSync: (path) => {
      const content = files.get(path);
      if (content === undefined) {
        throw new Error(`ENOENT: ${path}`);
      }
      return content;
    },
    readdirSync: (path) => {
      const entries = dirs.get(path);
      if (!entries) {
        throw new Error(`ENOTDIR: ${path}`);
      }
      return [...entries];
    },
    rmSync: (path) => {
      if (rmThrows.has(path)) {
        throw new Error(`EPERM: ${path}`);
      }
      removed.push(path);
      for (const file of [...files.keys()]) {
        if (file === path || file.startsWith(`${path}/`)) {
          files.delete(file);
        }
      }
      for (const dir of [...dirs.keys()]) {
        if (dir === path || dir.startsWith(`${path}/`)) {
          dirs.delete(dir);
        }
      }
      dirs.get(dirname(path))?.delete(basename(path));
    },
  };
}

const logger = {
  debug: () => {},
  warn: () => {},
};

function npxArgs(spec = 'acp-extension-claude@0.50.0'): string[] {
  return ['--prefer-offline', '-y', spec];
}

function healthyInstall(root: string, hash: string, pkg: string, version: string) {
  const hashDir = join(root, hash);
  const packageDir = join(hashDir, 'node_modules', pkg);
  const binPath = join(packageDir, 'dist/index.js');
  return {
    dirs: { [root]: [hash], [hashDir]: [] },
    files: {
      [join(hashDir, 'package.json')]: JSON.stringify({
        dependencies: { [pkg]: `^${version}` },
        _npx: { packages: [`${pkg}@${version}`] },
      }),
      [join(packageDir, 'package.json')]: JSON.stringify({
        name: pkg,
        version,
        bin: { [pkg]: 'dist/index.js' },
      }),
      [binPath]: '',
    },
  };
}

describe('isLikelyBrokenNpxInstall', () => {
  it('matches module-resolution / missing-binary signatures', () => {
    expect(
      isLikelyBrokenNpxInstall(
        "Cannot find package 'acp-extension-codex-darwin-arm64' imported from /x/_npx/abc/y.js"
      )
    ).toBe(true);
    expect(isLikelyBrokenNpxInstall('Error [ERR_MODULE_NOT_FOUND]: ...')).toBe(true);
    expect(
      isLikelyBrokenNpxInstall('Failed to locate acp-extension-codex-darwin-arm64 binary.')
    ).toBe(true);
    expect(
      isLikelyBrokenNpxInstall(
        'reasonix: no prebuilt binary for linux-x64. Install the matching optional package (@reasonix/cli-linux-x64).'
      )
    ).toBe(true);
    expect(isLikelyBrokenNpxInstall('npm error could not determine executable to run')).toBe(true);
  });

  it('matches ESM subpath/dir resolution failures (e.g. the claude zod/v4 case)', () => {
    expect(
      isLikelyBrokenNpxInstall(
        "Error [ERR_UNSUPPORTED_DIR_IMPORT]: Directory import '/Users/f/.npm/_npx/495e3ff36615a20b/node_modules/zod/v4' " +
          'is not supported resolving ES modules imported from ' +
          '/Users/f/.npm/_npx/495e3ff36615a20b/node_modules/@agentclientprotocol/sdk/dist/acp.js'
      )
    ).toBe(true);
    expect(isLikelyBrokenNpxInstall('ERR_PACKAGE_PATH_NOT_EXPORTED')).toBe(true);
    expect(isLikelyBrokenNpxInstall('ERR_INVALID_PACKAGE_TARGET')).toBe(true);
  });

  it('matches npm exec ENOENT for a missing _npx root package.json', () => {
    expect(
      isLikelyBrokenNpxInstall(
        "npm error enoent Could not read package.json: Error: ENOENT: no such file or directory, open '/Users/u/.lody/npm-cache/_npx/9b260da1c9d6d698/package.json'"
      )
    ).toBe(true);
  });

  it('does not match legitimate agent runtime errors', () => {
    expect(isLikelyBrokenNpxInstall('401 Unauthorized: please log in to Codex')).toBe(false);
    expect(isLikelyBrokenNpxInstall('model overloaded, try again')).toBe(false);
    expect(isLikelyBrokenNpxInstall(null)).toBe(false);
    expect(isLikelyBrokenNpxInstall(undefined)).toBe(false);
  });
});

describe('inspectNpxInstallState', () => {
  const root = '/home/u/.npm/_npx';
  const hashDir = join(root, 'aa11');
  const pkg = 'acp-extension-claude';
  const version = '0.50.0';
  const rootPackageJson = join(hashDir, 'package.json');
  const packageDir = join(hashDir, 'node_modules', pkg);
  const packageJson = join(packageDir, 'package.json');
  const binPath = join(packageDir, 'dist/index.js');

  const healthyFiles = {
    [rootPackageJson]: JSON.stringify({
      dependencies: { [pkg]: '^0.50.0' },
      _npx: { packages: [`${pkg}@${version}`] },
    }),
    [packageJson]: JSON.stringify({
      name: pkg,
      version,
      bin: { [pkg]: 'dist/index.js' },
    }),
    [binPath]: '',
  };

  it('returns ready only when root package, package metadata, and bin target are present', () => {
    const io = makeIo({
      dirs: { [root]: ['aa11'], [hashDir]: [] },
      files: healthyFiles,
    });

    const state = inspectNpxInstallState(pkg, version, { io, roots: [root] });

    expect(state.kind).toBe('ready');
    if (state.kind === 'ready') {
      expect(state.dirs).toEqual([hashDir]);
      expect(state.resolvedVersion).toBe(version);
    }
  });

  it('reports the installed version of a tagged install', () => {
    const tagged = healthyInstall(root, 'aa11', pkg, '0.50.0');
    tagged.files[rootPackageJson] = JSON.stringify({ _npx: { packages: [`${pkg}@alpha`] } });

    const state = inspectNpxInstallState(pkg, 'alpha', { io: makeIo(tagged), roots: [root] });

    expect(state.kind).toBe('ready');
    if (state.kind === 'ready') expect(state.resolvedVersion).toBe('0.50.0');
  });

  it('refuses to name a build when two ready dirs disagree', () => {
    const first = healthyInstall(root, 'aa11', pkg, '0.50.0');
    const second = healthyInstall(root, 'bb22', pkg, '0.52.0');
    const taggedRoot = JSON.stringify({ _npx: { packages: [`${pkg}@alpha`] } });
    const io = makeIo({
      dirs: { [root]: ['aa11', 'bb22'], [join(root, 'aa11')]: [], [join(root, 'bb22')]: [] },
      files: {
        ...first.files,
        ...second.files,
        [join(root, 'aa11', 'package.json')]: taggedRoot,
        [join(root, 'bb22', 'package.json')]: taggedRoot,
      },
    });

    const state = inspectNpxInstallState(pkg, 'alpha', { io, roots: [root] });

    expect(state.kind).toBe('ready');
    if (state.kind === 'ready') {
      expect(state.dirs).toEqual([join(root, 'aa11'), join(root, 'bb22')]);
      expect(state.resolvedVersion).toBeUndefined();
    }
  });

  it('preserves a healthy tag install whose installed version differs from the tag', async () => {
    const tagged = healthyInstall(root, 'aa11', pkg, '0.50.0');
    tagged.files[rootPackageJson] = JSON.stringify({ _npx: { packages: [`${pkg}@alpha`] } });
    const io = makeIo(tagged);
    expect(inspectNpxInstallState(pkg, 'alpha', { io, roots: [root] }).kind).toBe('ready');
    await runNpxStartupWithRecovery({
      command: 'npx',
      args: ['-y', `${pkg}@alpha`],
      env: { npm_config_cache: '/home/u/.npm' },
      logger,
      logPrefix: '[test]',
      npxCacheIo: io,
      npxCacheRoots: [root],
      getStderrTail: () => '',
      attempt: async () => 'ok',
    });
    expect(io.removed).toEqual([]);
  });

  it('skips same-package installs for other versions', () => {
    const io = makeIo({
      dirs: { [root]: ['aa11'], [hashDir]: [] },
      files: {
        [rootPackageJson]: JSON.stringify({
          dependencies: { [pkg]: '^0.49.0' },
          _npx: { packages: [`${pkg}@0.49.0`] },
        }),
        [packageJson]: JSON.stringify({
          name: pkg,
          version: '0.49.0',
          bin: { [pkg]: 'dist/index.js' },
        }),
        [binPath]: '',
      },
    });

    expect(inspectNpxInstallState(pkg, version, { io, roots: [root] }).kind).toBe('missing');
  });

  it('skips older same-package installs even when their root package is missing', () => {
    const io = makeIo({
      dirs: { [root]: ['aa11'], [hashDir]: [] },
      files: {
        [packageJson]: JSON.stringify({
          name: pkg,
          version: '0.49.0',
          bin: { [pkg]: 'dist/index.js' },
        }),
        [binPath]: '',
      },
    });

    expect(inspectNpxInstallState(pkg, version, { io, roots: [root] }).kind).toBe('missing');
  });

  it('returns branded broken when npm left node_modules without the root package.json', () => {
    const io = makeIo({
      dirs: { [root]: ['aa11'], [hashDir]: [] },
      files: {
        [packageJson]: JSON.stringify({
          name: pkg,
          version,
          bin: { [pkg]: 'dist/index.js' },
        }),
        [binPath]: '',
      },
    });

    const state = inspectNpxInstallState(pkg, version, { io, roots: [root] });

    expect(state.kind).toBe('broken');
    if (state.kind === 'broken') {
      expect(state.dirs).toEqual([hashDir]);
      expect(state.problems.map((problem) => problem.reason)).toContain(
        'root-package-json-missing'
      );
      expect(purgeBrokenNpxInstall(state, { io, allowedRoots: [root] })).toEqual([hashDir]);
    }
  });

  it('returns broken when the package bin target is missing', () => {
    const io = makeIo({
      dirs: { [root]: ['aa11'], [hashDir]: [] },
      files: {
        [rootPackageJson]: healthyFiles[rootPackageJson],
        [packageJson]: healthyFiles[packageJson],
      },
    });

    const state = inspectNpxInstallState(pkg, version, { io, roots: [root] });

    expect(state.kind).toBe('broken');
    if (state.kind === 'broken') {
      expect(state.problems.map((problem) => problem.reason)).toContain(
        'package-bin-target-missing'
      );
    }
  });
});

describe('runNpxStartupWithRecovery', () => {
  it('retries a ready tagged install offline after a registry network failure', async () => {
    const root = '/cache/_npx';
    const pkg = '@sorbetai/acp';
    const tagged = healthyInstall(root, 'aa11', pkg, '0.1.0-alpha.6');
    tagged.files[join(root, 'aa11', 'package.json')] = JSON.stringify({
      _npx: { packages: [`${pkg}@alpha`] },
    });
    const io = makeIo(tagged);
    const attempts: NpxStartupAttemptInput[] = [];
    let cleaned = false;
    const result = await runNpxStartupWithRecovery({
      command: 'npx',
      args: ['-y', `${pkg}@alpha`],
      env: { npm_config_cache: '/cache' },
      logger,
      logPrefix: '[test]',
      npxCacheIo: io,
      npxCacheRoots: [root],
      getStderrTail: () => 'npm error code ENOTFOUND',
      cleanupFailedAttempt: async () => {
        cleaned = true;
      },
      attempt: async (input) => {
        attempts.push(input);
        if (attempts.length === 1) throw new Error('ACP connection closed');
        expect(cleaned).toBe(true);
        return 'cached';
      },
    });
    expect(result).toBe('cached');
    expect(attempts[1]?.args).toEqual(['--offline', '-y', `${pkg}@alpha`]);
    expect(io.removed).toEqual([]);
  });

  it('does not retry an offline fallback when cleanup rejects', async () => {
    const root = '/cache/_npx';
    const tagged = healthyInstall(root, 'aa11', '@sorbetai/acp', '0.1.0');
    tagged.files[join(root, 'aa11', 'package.json')] = JSON.stringify({
      _npx: { packages: ['@sorbetai/acp@alpha'] },
    });
    const io = makeIo(tagged);
    const attempts: string[][] = [];
    await expect(
      runNpxStartupWithRecovery({
        command: 'npx',
        args: ['-y', '@sorbetai/acp@alpha'],
        env: { npm_config_cache: '/cache' },
        logger,
        logPrefix: '[test]',
        npxCacheIo: io,
        npxCacheRoots: [root],
        maxAttempts: 1,
        canRetryOfflineAfterFailure: () => true,
        getStderrTail: () => 'npm error code ENOTFOUND',
        cleanupFailedAttempt: async () => {
          throw new Error('cleanup unconfirmed');
        },
        attempt: async ({ args }) => {
          attempts.push([...args]);
          throw new Error('startup failed');
        },
      })
    ).rejects.toThrow('cleanup unconfirmed');
    expect(attempts).toEqual([['-y', '@sorbetai/acp@alpha']]);
    expect(io.removed).toEqual([]);
  });

  it('purges a preflight broken install before starting with cold timeout', async () => {
    const attempts: NpxStartupAttemptInput[] = [];
    const root = '/cache/_npx';
    const hashDir = join(root, 'aa11');
    const pkg = 'acp-extension-claude';
    const packageDir = join(hashDir, 'node_modules', pkg);
    const io = makeIo({
      dirs: { [root]: ['aa11'], [hashDir]: [] },
      files: {
        [join(packageDir, 'package.json')]: JSON.stringify({
          name: pkg,
          version: '0.50.0',
          bin: { [pkg]: 'dist/index.js' },
        }),
        [join(packageDir, 'dist/index.js')]: '',
      },
    });

    await runNpxStartupWithRecovery({
      command: 'npx',
      args: npxArgs(),
      env: { npm_config_cache: '/cache' },
      logger,
      logPrefix: '[test]',
      npxCacheIo: io,
      npxCacheRoots: [root],
      getStderrTail: () => '',
      attempt: async (input) => {
        attempts.push(input);
        return 'ok';
      },
    });

    expect(io.removed).toEqual([hashDir]);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.startupTimeouts?.initTimeoutMs).toBe(COLD_NPX_INIT_TIMEOUT_MS);
  });

  it('does not purge the default user npx cache without a configured cache root', async () => {
    const attempts: NpxStartupAttemptInput[] = [];
    const root = join(homedir(), '.npm', '_npx');
    const hashDir = join(root, 'aa11');
    const pkg = 'acp-extension-claude';
    const packageDir = join(hashDir, 'node_modules', pkg);
    const io = makeIo({
      dirs: { [root]: ['aa11'], [hashDir]: [] },
      files: {
        [join(packageDir, 'package.json')]: JSON.stringify({
          name: pkg,
          version: '0.50.0',
          bin: { [pkg]: 'dist/index.js' },
        }),
        [join(packageDir, 'dist/index.js')]: '',
      },
    });

    await runNpxStartupWithRecovery({
      command: 'npx',
      args: npxArgs(),
      env: {},
      logger,
      logPrefix: '[test]',
      npxCacheIo: io,
      getStderrTail: () => '',
      attempt: async (input) => {
        attempts.push(input);
        return 'ok';
      },
    });

    expect(io.removed).toEqual([]);
    expect(attempts[0]?.startupTimeouts?.initTimeoutMs).toBe(COLD_NPX_INIT_TIMEOUT_MS);
  });

  it.each([
    { cause: 'a cold connection.initialize timeout', purge: false },
    { cause: 'npm cache corruption', purge: true },
  ])('retries after $cause and purges shared cache only for corruption', async ({ purge }) => {
    const attempts: NpxStartupAttemptInput[] = [];
    const cache = getLodyNpmCacheDir();
    const npxRoot = join(cache, '_npx');
    const cacache = join(cache, '_cacache');
    const tarball = join(cacache, 'downloaded-tarball');
    const otherInstall = join(npxRoot, 'other-agent');
    const io = makeIo({
      dirs: { [npxRoot]: ['other-agent'], [otherInstall]: [], [cacache]: [] },
      files: { [tarball]: 'downloaded bytes' },
    });
    let cleanedUp = false;

    const result = await runNpxStartupWithRecovery({
      command: 'npx',
      args: npxArgs(),
      env: { npm_config_cache: cache },
      logger,
      logPrefix: '[test]',
      npxCacheIo: io,
      npxCacheRoots: [npxRoot],
      getStderrTail: () => (purge ? 'npm error code EINTEGRITY' : ''),
      cleanupFailedAttempt: async () => {
        cleanedUp = true;
      },
      attempt: async (input) => {
        attempts.push(input);
        if (attempts.length === 1) {
          if (purge) throw new Error('ACP connection closed');
          throw new AcpTimeoutError('connection.initialize', COLD_NPX_INIT_TIMEOUT_MS, 'session-1');
        }
        expect(cleanedUp).toBe(true);
        expect(io.existsSync(tarball)).toBe(!purge);
        expect(io.existsSync(otherInstall)).toBe(!purge);
        return 'ok';
      },
    });

    expect(result).toBe('ok');
    expect(attempts).toHaveLength(2);
    expect(io.existsSync(cacache)).toBe(!purge);
    expect(new Set(io.removed)).toEqual(new Set(purge ? [npxRoot, cacache] : []));
  });

  it('keeps a whole cold-timeout retry run inside the client backstop', async () => {
    // The client budget is derived from this loop, so the loop is what has to
    // prove the budget: every attempt it is allowed to make, at the timeouts it
    // hands each attempt, must still fit under the backstop. Otherwise the
    // client reports a timeout while the machine is mid-recovery.
    const attempts: NpxStartupAttemptInput[] = [];
    const cache = getLodyNpmCacheDir();
    const npxRoot = join(cache, '_npx');
    const io = makeIo({ dirs: { [npxRoot]: [], [join(cache, '_cacache')]: [] } });

    await expect(
      runNpxStartupWithRecovery({
        command: 'npx',
        args: npxArgs(),
        env: { npm_config_cache: cache },
        logger,
        logPrefix: '[test]',
        npxCacheIo: io,
        npxCacheRoots: [npxRoot],
        getStderrTail: () => '',
        attempt: async (input) => {
          attempts.push(input);
          throw new AcpTimeoutError(
            'connection.initialize',
            input.startupTimeouts?.initTimeoutMs ?? ACP_INIT_TIMEOUT_MS,
            `session-${input.attempt}`
          );
        },
      })
    ).rejects.toBeInstanceOf(AcpTimeoutError);

    expect(DEFAULT_NPX_STARTUP_MAX_ATTEMPTS).toBe(ACP_NPX_STARTUP_MAX_ATTEMPTS);
    expect(attempts).toHaveLength(ACP_NPX_STARTUP_MAX_ATTEMPTS);
    const worstCaseMs = attempts.reduce(
      (total, input) =>
        total +
        (input.startupTimeouts?.initTimeoutMs ?? ACP_INIT_TIMEOUT_MS) +
        (input.startupTimeouts?.newSessionTimeoutMs ?? ACP_NEW_SESSION_TIMEOUT_MS),
      0
    );
    expect(worstCaseMs).toBeLessThan(ACP_CAPABILITIES_REFRESH_CLIENT_BACKSTOP_MS);
  });

  it('refreshes stale npm metadata online once for a missing exact version', async () => {
    const attempts: NpxStartupAttemptInput[] = [];
    const io = makeIo({});
    let stderrTail = '';

    const result = await runNpxStartupWithRecovery({
      command: 'npx',
      args: npxArgs('@xai-official/grok@0.2.112'),
      env: { npm_config_cache: '/cache' },
      logger,
      logPrefix: '[test]',
      npxCacheIo: io,
      npxCacheRoots: ['/cache/_npx'],
      getStderrTail: () => stderrTail,
      attempt: async (input) => {
        attempts.push(input);
        if (attempts.length === 1) {
          stderrTail =
            'npm error code ETARGET\n' +
            'npm error notarget No matching version found for @xai-official/grok@0.2.112.';
          throw new Error('ACP connection closed');
        }
        return 'ok';
      },
    });

    expect(result).toBe('ok');
    expect(attempts).toHaveLength(2);
    expect(attempts[0]?.args).toEqual(['--prefer-offline', '-y', '@xai-official/grok@0.2.112']);
    expect(attempts[1]?.args).toEqual(['--prefer-online', '-y', '@xai-official/grok@0.2.112']);
    expect(io.removed).toEqual([]);
  });

  it('does not refresh npm metadata for a dist-tag', async () => {
    const attempts: NpxStartupAttemptInput[] = [];
    const io = makeIo({});

    await expect(
      runNpxStartupWithRecovery({
        command: 'npx',
        args: npxArgs('@xai-official/grok@latest'),
        env: { npm_config_cache: '/cache' },
        logger,
        logPrefix: '[test]',
        npxCacheIo: io,
        npxCacheRoots: ['/cache/_npx'],
        getStderrTail: () =>
          'npm error code ETARGET\nnpm error notarget No matching version found.',
        attempt: async (input) => {
          attempts.push(input);
          throw new Error('ACP connection closed');
        },
      })
    ).rejects.toThrow('ACP connection closed');

    expect(attempts).toHaveLength(1);
  });

  it('stops after one online metadata refresh when the exact version is still missing', async () => {
    const attempts: NpxStartupAttemptInput[] = [];
    const io = makeIo({});

    await expect(
      runNpxStartupWithRecovery({
        command: 'npx',
        args: npxArgs('@xai-official/grok@0.2.112'),
        env: { npm_config_cache: '/cache' },
        logger,
        logPrefix: '[test]',
        npxCacheIo: io,
        npxCacheRoots: ['/cache/_npx'],
        getStderrTail: () =>
          'npm error code E404\nnpm error 404 No match found for version 0.2.112',
        attempt: async (input) => {
          attempts.push(input);
          throw new Error('ACP connection closed');
        },
      })
    ).rejects.toThrow('ACP connection closed');

    expect(attempts.map((attempt) => attempt.args[0])).toEqual([
      '--prefer-offline',
      '--prefer-online',
    ]);
  });

  it('does not purge cache for a ready install initialize timeout', async () => {
    const root = '/cache/_npx';
    const io = makeIo(healthyInstall(root, 'aa11', 'acp-extension-claude', '0.50.0'));

    await expect(
      runNpxStartupWithRecovery({
        command: 'npx',
        args: npxArgs(),
        env: { npm_config_cache: '/cache' },
        logger,
        logPrefix: '[test]',
        npxCacheIo: io,
        npxCacheRoots: [root],
        getStderrTail: () => '',
        attempt: async () => {
          throw new AcpTimeoutError('connection.initialize', 120_000, 'session-1');
        },
      })
    ).rejects.toThrow('[ACP_TIMEOUT]');

    expect(io.removed).toEqual([]);
  });

  it.each([
    'npm error code ECONNRESET\nnpm error network read ECONNRESET',
    'npm error code ETIMEDOUT\nnpm error network request timed out',
    'npm ERR! network socket hang up',
    'npm error code E503\nnpm error 503 Service Unavailable',
  ])(
    'retries a cold multi-package npx install after transient network failure while preserving _cacache: %#',
    async (stderrText) => {
      expect(isLikelyTransientNpxNetworkError(stderrText)).toBe(true);
      const cache = getLodyNpmCacheDir();
      const npxRoot = join(cache, '_npx');
      const cacache = join(cache, '_cacache');
      const partialDir = join(npxRoot, 'dsh1234');
      const tarball = join(cacache, 'dsh-tarball');
      const io = makeIo({
        dirs: { [npxRoot]: [], [cacache]: [] },
        files: { [tarball]: 'already downloaded bytes' },
      });
      const progress: NpxRuntimeProgressEvent[] = [];
      const attempts: NpxStartupAttemptInput[] = [];
      let cleanedUp = false;
      const dshArgs = [
        '--prefer-offline',
        '-y',
        '--package',
        '@deepseek-ai/dsh@0.3.0-rc.4',
        '--package',
        '@deepseek-ai/cordis@4.0.0',
        'node',
        '-e',
        'void 0',
      ];

      const result = await runNpxStartupWithRecovery({
        command: 'npx',
        args: dshArgs,
        env: { npm_config_cache: cache },
        logger,
        logPrefix: '[test]',
        npxCacheIo: io,
        npxCacheRoots: [npxRoot],
        onRuntimeProgress: (event) => progress.push(event),
        getStderrTail: () => (attempts.length === 1 ? `${stderrText}\n${partialDir}` : ''),
        cleanupFailedAttempt: async () => {
          cleanedUp = true;
        },
        attempt: async (input) => {
          attempts.push(input);
          if (attempts.length === 1) {
            throw new Error('ACP connection closed');
          }
          expect(cleanedUp).toBe(true);
          expect(io.existsSync(tarball)).toBe(true);
          return 'ok';
        },
      });

      expect(result).toBe('ok');
      expect(attempts).toHaveLength(2);
      expect(attempts[0]?.installWasCold).toBe(true);
      expect(attempts[0]?.startupTimeouts?.initTimeoutMs).toBe(COLD_NPX_INIT_TIMEOUT_MS);
      expect(attempts[0]?.packageSpec).toEqual({
        name: '@deepseek-ai/dsh',
        version: '0.3.0-rc.4',
      });
      expect(io.existsSync(cacache)).toBe(true);
      expect(progress).toEqual([
        {
          phase: 'downloading',
          packageName: '@deepseek-ai/dsh',
          version: '0.3.0-rc.4',
          attempt: 1,
          maxAttempts: DEFAULT_NPX_STARTUP_MAX_ATTEMPTS,
        },
        {
          phase: 'downloading',
          packageName: '@deepseek-ai/dsh',
          version: '0.3.0-rc.4',
          attempt: 2,
          maxAttempts: DEFAULT_NPX_STARTUP_MAX_ATTEMPTS,
        },
      ]);
    }
  );

  it('does not retry a cold npx install on offline ENOTFOUND or auth errors', async () => {
    const io = makeIo({});
    for (const stderrText of ['npm error code ENOTFOUND', '401 Unauthorized']) {
      expect(isLikelyTransientNpxNetworkError(stderrText)).toBe(false);
      let calls = 0;
      await expect(
        runNpxStartupWithRecovery({
          command: 'npx',
          args: npxArgs('@deepseek-ai/dsh@0.3.0-rc.4'),
          env: { npm_config_cache: '/cache' },
          logger,
          logPrefix: '[test]',
          npxCacheIo: io,
          npxCacheRoots: ['/cache/_npx'],
          getStderrTail: () => stderrText,
          attempt: async () => {
            calls += 1;
            throw new Error('startup failed');
          },
        })
      ).rejects.toThrow('startup failed');
      expect(calls).toBe(1);
    }
  });

  it('reports installed progress immediately when the npx package is already cached', async () => {
    const root = '/cache/_npx';
    const io = makeIo(healthyInstall(root, 'aa11', '@deepseek-ai/dsh', '0.3.0-rc.4'));
    const progress: NpxRuntimeProgressEvent[] = [];

    const result = await runNpxStartupWithRecovery({
      command: 'npx',
      args: [
        '--prefer-offline',
        '-y',
        '--package',
        '@deepseek-ai/dsh@0.3.0-rc.4',
        'node',
        '-e',
        '',
      ],
      env: { npm_config_cache: '/cache' },
      logger,
      logPrefix: '[test]',
      npxCacheIo: io,
      npxCacheRoots: [root],
      onRuntimeProgress: (event) => progress.push(event),
      getStderrTail: () => '',
      attempt: async (input) => {
        expect(input.installWasCold).toBe(false);
        return 'warm';
      },
    });

    expect(result).toBe('warm');
    expect(progress).toEqual([
      {
        phase: 'installed',
        packageName: '@deepseek-ai/dsh',
        version: '0.3.0-rc.4',
      },
    ]);
  });

  it('does not purge or retry a healthy cold npx install when an upstream API ECONNRESET happens after initialize', async () => {
    const cache = getLodyNpmCacheDir();
    const npxRoot = join(cache, '_npx');
    const hashDir = join(npxRoot, 'dsh9999');
    const packageDir = join(hashDir, 'node_modules', '@deepseek-ai/dsh');
    const io = makeIo({
      dirs: { [npxRoot]: [] },
    });
    const progress: NpxRuntimeProgressEvent[] = [];
    let attempts = 0;

    await expect(
      runNpxStartupWithRecovery({
        command: 'npx',
        args: [
          '--prefer-offline',
          '-y',
          '--package',
          '@deepseek-ai/dsh@0.3.0-rc.4',
          'node',
          '-e',
          '',
        ],
        env: { npm_config_cache: cache },
        logger,
        logPrefix: '[test]',
        npxCacheIo: io,
        npxCacheRoots: [npxRoot],
        onRuntimeProgress: (event) => progress.push(event),
        getStderrTail: () => 'upstream API failed: read ECONNRESET',
        attempt: async ({ markRuntimeReady }) => {
          attempts += 1;
          // Simulate npx finishing installation and the ACP agent completing initialize.
          markRuntimeReady();
          throw new Error(`session/new failed: read ECONNRESET (in ${packageDir})`);
        },
      })
    ).rejects.toThrow('read ECONNRESET');

    expect(attempts).toBe(1);
    expect(io.removed).toEqual([]);
    expect(progress).toEqual([
      {
        phase: 'downloading',
        packageName: '@deepseek-ai/dsh',
        version: '0.3.0-rc.4',
        attempt: 1,
        maxAttempts: DEFAULT_NPX_STARTUP_MAX_ATTEMPTS,
      },
      {
        phase: 'installed',
        packageName: '@deepseek-ai/dsh',
        version: '0.3.0-rc.4',
      },
    ]);
  });

  it('bails out immediately without purging or retrying on AbortError even when stderr contains ECONNRESET', async () => {
    const cache = getLodyNpmCacheDir();
    const npxRoot = join(cache, '_npx');
    const partialDir = join(npxRoot, 'dsh1234');
    const io = makeIo({
      dirs: { [npxRoot]: ['dsh1234'], [partialDir]: [] },
    });
    const controller = new AbortController();
    let attempts = 0;

    await expect(
      runNpxStartupWithRecovery({
        command: 'npx',
        args: [
          '--prefer-offline',
          '-y',
          '--package',
          '@deepseek-ai/dsh@0.3.0-rc.4',
          'node',
          '-e',
          '',
        ],
        env: { npm_config_cache: cache },
        logger,
        logPrefix: '[test]',
        signal: controller.signal,
        npxCacheIo: io,
        npxCacheRoots: [npxRoot],
        getStderrTail: () => `npm error code ECONNRESET\n${partialDir}`,
        attempt: async () => {
          attempts += 1;
          controller.abort();
          throw new DOMException('ACP startup was cancelled', 'AbortError');
        },
      })
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(attempts).toBe(1);
    expect(io.removed).toEqual([]);
  });

  it('does not treat a local child write EPIPE crash as a transient npm network error', async () => {
    expect(isLikelyTransientNpxNetworkError('Error: write EPIPE')).toBe(false);
    expect(isLikelyTransientNpxNetworkError('npm error code EPIPE')).toBe(true);

    const cache = getLodyNpmCacheDir();
    const npxRoot = join(cache, '_npx');
    const io = makeIo({ dirs: { [npxRoot]: [] } });
    let attempts = 0;

    await expect(
      runNpxStartupWithRecovery({
        command: 'npx',
        args: [
          '--prefer-offline',
          '-y',
          '--package',
          '@deepseek-ai/dsh@0.3.0-rc.4',
          'node',
          '-e',
          '',
        ],
        env: { npm_config_cache: cache },
        logger,
        logPrefix: '[test]',
        npxCacheIo: io,
        npxCacheRoots: [npxRoot],
        getStderrTail: () => 'invalid flag --bad',
        attempt: async () => {
          attempts += 1;
          throw new Error('write EPIPE');
        },
      })
    ).rejects.toThrow('write EPIPE');

    expect(attempts).toBe(1);
    expect(io.removed).toEqual([]);
  });
});

describe('withLodyNpmCacheForNpx', () => {
  it('isolates npx-launched ACP agents onto the Lody npm cache', () => {
    const env = {
      PATH: '/usr/bin',
      npm_config_cache: '/Users/u/.npm',
      NPM_CONFIG_CACHE: '/Users/u/.npm-uppercase',
    };
    const next = withLodyNpmCacheForNpx('npx', env, { home: '/Users/u' });
    const expectedCache = getLodyNpmCacheDir('/Users/u');

    expect(next).toEqual({
      PATH: '/usr/bin',
      npm_config_cache: expectedCache,
      NPM_CONFIG_CACHE: expectedCache,
    });
    expect(env.npm_config_cache).toBe('/Users/u/.npm');
  });
});

describe('npm cache isolation helpers', () => {
  it('recognizes only the Lody npm cache path', () => {
    expect(isLodyNpmCacheDir('/Users/u/.lody-oss/npm-cache', '/Users/u')).toBe(true);
    expect(isLodyNpmCacheDir('/Users/u/.lody-oss/npm-cache/', '/Users/u')).toBe(true);
    expect(isLodyNpmCacheDir('/Users/u/.lody/npm-cache', '/Users/u')).toBe(false);
    expect(isLodyNpmCacheDir('/Users/u/.npm', '/Users/u')).toBe(false);
    expect(isLodyNpmCacheDir(undefined, '/Users/u')).toBe(false);
  });

  it('recognizes the cloud installation cache only in cloud mode', () => {
    process.env.LODY_PLATFORM = 'cloud';
    expect(isLodyNpmCacheDir('/Users/u/.lody/npm-cache', '/Users/u')).toBe(true);
    expect(isLodyNpmCacheDir('/Users/u/.lody-oss/npm-cache', '/Users/u')).toBe(false);
  });
});

describe('isLikelyNpmCacheCorruption', () => {
  it('matches npm _cacache rename/permission failures from npx startup', () => {
    const text =
      'npm error code EEXIST\n' +
      'npm error syscall rename\n' +
      'npm error path /Users/akira/.npm/_cacache/tmp/2440e4b6\n' +
      "npm error EACCES: permission denied, rename '/Users/akira/.npm/_cacache/tmp/2440e4b6' -> " +
      "'/Users/akira/.npm/_cacache/content-v2/sha512/4f/65/hash'\n" +
      'npm error File exists: /Users/akira/.npm/_cacache/content-v2/sha512/4f/65/hash';

    expect(isLikelyNpmCacheCorruption(text)).toBe(true);
  });

  it('matches integrity and tarball corruption errors', () => {
    expect(isLikelyNpmCacheCorruption('npm ERR! code EINTEGRITY')).toBe(true);
    expect(isLikelyNpmCacheCorruption('npm WARN tarball data seems to be corrupted')).toBe(true);
    expect(isLikelyNpmCacheCorruption('zlib: unexpected end of file')).toBe(true);
  });

  it('recognizes the isolated OSS installation cache path', () => {
    expect(
      isLikelyNpmCacheCorruption(
        'npm ERR! EACCES: permission denied, rename /Users/u/.lody-oss/npm-cache/_cacache/tmp'
      )
    ).toBe(true);
  });

  it('does not match ordinary runtime errors', () => {
    expect(isLikelyNpmCacheCorruption('401 Unauthorized: please log in to Claude')).toBe(false);
    expect(isLikelyNpmCacheCorruption('model overloaded, try again')).toBe(false);
    expect(isLikelyNpmCacheCorruption(null)).toBe(false);
  });
});

describe('purgeBrokenNpxCache', () => {
  it('does not purge extracted dirs outside allowed roots', () => {
    const allowedRoot = '/Users/u/.lody/npm-cache/_npx';
    const allowed = join(allowedRoot, 'aa11');
    const blocked = '/Users/u/.npm/_npx/bb22';
    const io = makeIo({
      dirs: { [allowed]: [], [blocked]: [] },
    });

    const purged = purgeBrokenNpxCache({
      hintText: `${allowed} ${blocked}`,
      allowedRoots: [allowedRoot],
      io,
    });

    expect(purged).toEqual([allowed]);
    expect(io.removed).toEqual([allowed]);
  });
});

describe('purgeLodyNpmCache', () => {
  it('purges only Lody-owned _npx and _cacache dirs', () => {
    const cache = '/Users/u/.lody-oss/npm-cache';
    const npx = join(cache, '_npx');
    const cacache = join(cache, '_cacache');
    const userNpm = '/Users/u/.npm';
    const io = makeIo({
      dirs: { [npx]: [], [cacache]: [], [join(userNpm, '_cacache')]: [] },
    });

    const purged = purgeLodyNpmCache({
      env: { npm_config_cache: cache },
      home: '/Users/u',
      io,
    });

    expect(new Set(purged)).toEqual(new Set([npx, cacache]));
    expect(new Set(io.removed)).toEqual(new Set([npx, cacache]));
  });

  it('refuses to purge user npm cache even when env points there', () => {
    const userNpm = '/Users/u/.npm';
    const io = makeIo({
      dirs: { [join(userNpm, '_npx')]: [], [join(userNpm, '_cacache')]: [] },
    });

    expect(
      purgeLodyNpmCache({
        env: { npm_config_cache: userNpm },
        home: '/Users/u',
        io,
      })
    ).toEqual([]);
    expect(io.removed).toEqual([]);
  });
});
