import { EventEmitter } from 'node:events';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureGitHubGitTransport } from './github-git-transport';
let directory: string;
let extraDirectories: string[] = [];
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-native-git-'));
  extraDirectories = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
  for (const extra of extraDirectories) {
    fs.rmSync(extra, { recursive: true, force: true });
  }
});
const createExecPath = () => {
  const execPath = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-native-git-exec-'));
  extraDirectories.push(execPath);
  return execPath;
};
function harness(
  options: {
    owner?: boolean;
    personal?: boolean;
    offline?: boolean;
    command?: string;
    inheritedOperation?: string;
    helper?: string;
    readOnly?: boolean;
    denyPersonal?: boolean;
    rejectPersonal401?: boolean;
    rejectOffline?: boolean;
  } = {}
) {
  ensureGitHubGitTransport(directory, '/workspace/broker', 'git');
  const wrapper = fs.readFileSync(path.join(directory, 'git'), 'utf8');
  const throughWrapper = (command: string, env: Record<string, string>) => {
    let forwarded = env;
    vm.runInNewContext(wrapper, {
      __dirname: directory,
      require: (name: string) =>
        name === 'path'
          ? path
          : {
              spawn: (_git: string, _args: string[], init: { env: Record<string, string> }) => {
                forwarded = init.env;
                return new EventEmitter();
              },
            },
      process: { argv: ['node', 'git', command], env },
    });
    return forwarded;
  };
  const env = throughWrapper(
    options.helper ?? 'remote-https',
    throughWrapper(options.command ?? 'clone', {
      PATH: '/synthetic/bin',
      LODY_GIT_CRED_CONTEXT_TOKEN: 'frozen',
      ...(options.inheritedOperation === undefined
        ? {}
        : { LODY_GIT_OPERATION: options.inheritedOperation }),
    })
  );
  const source = fs
    .readFileSync(path.join(directory, 'git-remote-https'), 'utf8')
    .replace(/main\(\)\.catch[\s\S]*$/, 'globalThis.run = main;');
  const delegates: Array<{ args: string[]; env: Record<string, string> }> = [];
  const attempts: string[] = [];
  const brokerCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const sync = vi.fn(
    (_git: string, args: string[], init: { env: Record<string, string>; input?: string }) => {
      if (args[0] === 'credential')
        return { status: 0, stdout: 'username=owner\npassword=local-token\n' };
      if (args[0] === 'remote-https') {
        if (options.readOnly && init.input === 'list for-push\n\n') {
          return { status: 128, stderr: 'HTTP 403' };
        }
        const headers = init.env.GIT_CONFIG_PARAMETERS || '';
        attempts.push(headers);
        if (
          options.denyPersonal &&
          headers.includes(Buffer.from('x-access-token:personal-token').toString('base64'))
        )
          return { status: 128, stderr: 'HTTP 403' };
        if (
          options.rejectPersonal401 &&
          headers.includes(Buffer.from('x-access-token:personal-token').toString('base64'))
        )
          return {
            status: 128,
            stderr:
              "fatal: unable to access 'https://github.com/org/repo.git/': The requested URL returned error: 401",
          };
      }
      return { status: 0, stdout: '' };
    }
  );
  const context = vm.createContext({
    require: (name: string) =>
      name === 'path'
        ? path
        : name === 'child_process'
          ? {
              spawnSync: sync,
              spawn: (
                _git: string,
                args: string[],
                init: { env: Record<string, string>; input?: string }
              ) => {
                delegates.push({ args, env: init.env });
                return new EventEmitter();
              },
            }
          : {
              readFileSync: (file: string) =>
                JSON.stringify(
                  file.includes('.contexts/')
                    ? { version: 1, contextToken: 'frozen', allowLocalAuth: options.owner ?? true }
                    : { url: 'http://broker', token: 'fixture' }
                ),
            },
    process: {
      argv: ['node', 'adapter', 'origin', 'https://github.com/org/repo.git'],
      env,
    },
    fetch: async (url: string, init: { body: string }) => {
      if (options.offline) throw Object.assign(new Error('SECRET'), { code: 'ECONNREFUSED' });
      const pathname = new URL(url).pathname;
      const body = JSON.parse(init.body);
      brokerCalls.push({ path: pathname, body });
      if (pathname === '/github-token/reject') {
        if (options.rejectOffline)
          throw Object.assign(new Error('SECRET'), { code: 'ECONNREFUSED' });
        return Response.json({ ok: true });
      }
      const { source: identity } = body;
      return Response.json(
        identity === 'personal' && !options.personal
          ? { available: false }
          : { token: identity + '-token', tokenSource: identity }
      );
    },
    console: { error: () => {} },
    URL,
    AbortSignal,
    Buffer,
  });
  vm.runInContext(source, context);
  return {
    run: () => (context.run as () => Promise<void>)(),
    delegates,
    attempts,
    sync,
    brokerCalls,
  };
}
describe('native Git credential adapter', () => {
  it.each(['clone', 'fetch', 'pull', 'ls-remote', 'submodule'])(
    '%s keeps read-only credentials through helper redispatch',
    async (command) => {
      const h = harness({ command, personal: true, readOnly: true });
      await h.run();
      expect(h.delegates[0].env.GIT_CONFIG_PARAMETERS).toContain(
        Buffer.from('x-access-token:personal-token').toString('base64')
      );
    }
  );
  it('preserves read context through the HTTP helper', async () => {
    const h = harness({ helper: 'remote-http', personal: true, readOnly: true });
    await h.run();
    expect(h.delegates[0].env.GIT_CONFIG_PARAMETERS).toContain(
      Buffer.from('x-access-token:personal-token').toString('base64')
    );
  });
  it('classifies a new read independently of inherited write context', async () => {
    const h = harness({ inheritedOperation: 'write', personal: true, readOnly: true });
    await h.run();
    expect(h.delegates[0].env.GIT_CONFIG_PARAMETERS).toContain(
      Buffer.from('x-access-token:personal-token').toString('base64')
    );
  });
  it.each([
    ['push', 'read'],
    ['unknown-command', 'read'],
    ['remote-https', undefined],
    ['remote-http', 'invalid'],
    ['remote-https', 'write'],
  ])(
    'rejects read-only credentials for %s with inherited %s',
    async (command, inheritedOperation) => {
      const h = harness({ command, inheritedOperation, personal: true, readOnly: true });
      await expect(h.run()).rejects.toMatchObject({ code: 'credentials_exhausted' });
      expect(h.delegates).toEqual([]);
    }
  );
  it('falls through a denied native advertisement to machine identity before executing a write', async () => {
    const h = harness({ personal: true, denyPersonal: true, command: 'push' });
    await h.run();
    expect(h.attempts).toHaveLength(2);
    expect(h.delegates).toHaveLength(1);
    expect(h.delegates[0].env.GIT_CONFIG_PARAMETERS).toContain(
      Buffer.from('x-access-token:local-token').toString('base64')
    );
    expect(
      h.sync.mock.calls
        .filter(([, args]) => args[0] === 'remote-https')
        .every(([, , init]) => init.input === 'list for-push\n\n')
    ).toBe(true);
    expect(h.brokerCalls.filter((call) => call.path === '/github-token/reject')).toEqual([]);
  });
  it('evicts a personal token rejected by a 401 advertisement before falling through', async () => {
    const h = harness({ personal: true, rejectPersonal401: true, command: 'push' });
    await h.run();
    expect(h.attempts).toHaveLength(2);
    expect(h.delegates).toHaveLength(1);
    expect(h.delegates[0].env.GIT_CONFIG_PARAMETERS).toContain(
      Buffer.from('x-access-token:local-token').toString('base64')
    );
    expect(h.brokerCalls.filter((call) => call.path === '/github-token/reject')).toEqual([
      {
        path: '/github-token/reject',
        body: {
          repoFullName: 'org/repo',
          contextToken: 'frozen',
          invalidatedToken: 'personal-token',
        },
      },
    ]);
  });
  it('still falls through when the reject call for a 401 advertisement fails', async () => {
    const h = harness({
      personal: true,
      rejectPersonal401: true,
      rejectOffline: true,
      command: 'push',
    });
    await h.run();
    expect(h.delegates).toHaveLength(1);
    expect(h.delegates[0].env.GIT_CONFIG_PARAMETERS).toContain(
      Buffer.from('x-access-token:local-token').toString('base64')
    );
    expect(h.brokerCalls.filter((call) => call.path === '/github-token/reject')).toHaveLength(1);
  });
  it('uses isolated anonymous reads after a cloud outage without borrowing nonowner credentials', async () => {
    const h = harness({ owner: false, offline: true });
    await h.run();
    expect(h.delegates[0].env.GIT_CONFIG_PARAMETERS).toContain('.extraHeader=Authorization:');
    expect(h.delegates[0].env.GIT_CONFIG_PARAMETERS).toContain('http.cookieFile=');
    expect(h.sync.mock.calls.some(([, args]) => args[0] === 'credential')).toBe(false);
  });
  it('does not execute an anonymous write when providers fail', async () => {
    const h = harness({ owner: false, offline: true, command: 'push' });
    await expect(h.run()).rejects.toMatchObject({ code: 'credentials_exhausted' });
    expect(h.delegates).toEqual([]);
  });
  it('clones recursive native SSH submodules while cloud credentials fail', async () => {
    // Pre-push hooks and editors export Git/SSH state. None of it belongs to
    // these synthetic repositories or their native credential probes.
    vi.stubEnv('GIT_DIR', path.join(directory, 'not-a-repository'));
    vi.stubEnv('GIT_WORK_TREE', path.join(directory, 'unrelated-worktree'));
    vi.stubEnv('GIT_ASKPASS', path.join(directory, 'unrelated-askpass'));
    vi.stubEnv('SSH_ASKPASS', path.join(directory, 'unrelated-ssh-askpass'));
    vi.stubEnv('GIT_SSH_VARIANT', 'plink');
    const fixtureEnv = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !/^(GIT_|SSH_|LODY_GIT_)/.test(key))
      ),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.test',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.test',
    };
    // A surrounding Lody session may put its credential wrapper on PATH.
    // Probe native Git without inheriting that session's helper/context selection.
    const realGit = path.join(
      execFileSync('git', ['--exec-path'], {
        encoding: 'utf8',
        env: { ...fixtureEnv, LODY_GIT_NATIVE: '1' },
      }).trim(),
      process.platform === 'win32' ? 'git.exe' : 'git'
    );
    vi.stubEnv('GIT_EXEC_PATH', path.dirname(realGit));
    const git = (args: string[]) =>
      execFileSync(realGit, args, { cwd: directory, env: fixtureEnv, stdio: 'ignore' });
    const dependency = path.join(directory, 'dependency');
    const project = path.join(directory, 'project');
    git(['init', dependency]);
    git(['-C', dependency, 'commit', '--allow-empty', '-m', 'dependency']);
    git(['init', project]);
    git([
      '-C',
      project,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      dependency,
      'dependency',
    ]);
    git([
      '-C',
      project,
      'config',
      '-f',
      '.gitmodules',
      'submodule.dependency.url',
      'git@github.com:org/dependency.git',
    ]);
    git(['-C', project, 'add', '.gitmodules']);
    git(['-C', project, 'commit', '-m', 'project']);
    const ssh = path.join(directory, 'ssh.cjs');
    const log = path.join(directory, 'ssh.log');
    fs.writeFileSync(
      ssh,
      `const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2).join(' ');
if (process.argv.includes('-G')) process.exit(0);
const match = args.match(/(git-upload-pack|git-receive-pack).*?org\\/(project|dependency)\\.git/);
if (!match) process.exit(1);
// A read-only identity can advertise and fetch, but cannot receive pushes.
if (match[1] === 'git-receive-pack') process.exit(1);
fs.appendFileSync(${JSON.stringify(log)}, match[2] + '\\n');
const roots = ${JSON.stringify({ project, dependency })};
const child = spawnSync(${JSON.stringify(realGit)}, [match[1].replace('git-', ''), roots[match[2]]], { stdio: 'inherit' });
process.exit(child.status ?? 1);
`
    );
    const state = path.join(directory, 'broker.json');
    const server = createServer((_req, res) => {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'upstream_unavailable' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing broker port');
      fs.writeFileSync(
        state,
        JSON.stringify({ url: `http://127.0.0.1:${address.port}`, token: 'fixture' })
      );
      fs.mkdirSync(state + '.contexts');
      fs.writeFileSync(
        state + '.contexts/requester.json',
        JSON.stringify({ version: 1, contextToken: 'requester', allowLocalAuth: true })
      );
      const bin = path.join(directory, 'bin');
      fs.mkdirSync(bin);
      ensureGitHubGitTransport(bin, state, realGit);
      const checkout = path.join(directory, 'checkout');
      await promisify(execFile)(
        path.join(bin, 'git'),
        ['clone', '--recurse-submodules', 'git@github.com:org/project.git', checkout],
        {
          // Credential probes must not discover the checkout running this test.
          cwd: directory,
          env: {
            ...fixtureEnv,
            PATH: `${bin}:${process.env.PATH}`,
            GIT_SSH_COMMAND: `${JSON.stringify(process.execPath)} ${JSON.stringify(ssh)}`,
            GIT_SSH_VARIANT: 'ssh',
            LODY_GIT_CRED_CONTEXT_TOKEN: 'requester',
            LODY_GIT_LOCAL_CONFIG: '{}',
            GIT_CONFIG_COUNT: '2',
            GIT_CONFIG_KEY_0: 'url.https://github.com/.insteadOf',
            GIT_CONFIG_VALUE_0: 'git@github.com:',
            GIT_CONFIG_KEY_1: 'protocol.ext.allow',
            GIT_CONFIG_VALUE_1: 'always',
          },
          timeout: 20_000,
        }
      );
      expect(fs.readFileSync(log, 'utf8').split('\n')).toEqual(
        expect.arrayContaining(['project', 'dependency'])
      );
      expect(
        execFileSync(realGit, ['-C', path.join(checkout, 'dependency'), 'rev-parse', 'HEAD'], {
          env: fixtureEnv,
          encoding: 'utf8',
        }).trim()
      ).toBe(
        execFileSync(realGit, ['-C', dependency, 'rev-parse', 'HEAD'], {
          env: fixtureEnv,
          encoding: 'utf8',
        }).trim()
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });

  it.skipIf(process.platform === 'win32')(
    'repairs broken cached Git helper links without replacing existing helpers',
    () => {
      const execPath = createExecPath();
      for (const name of ['git-stale-helper', 'git-valid-helper', 'git-regular-helper']) {
        fs.writeFileSync(path.join(execPath, name), `current ${name}\n`);
      }

      const stale = path.join(directory, 'git-stale-helper');
      const valid = path.join(directory, 'git-valid-helper');
      const regular = path.join(directory, 'git-regular-helper');
      const retained = path.join(directory, 'retained-helper');
      fs.writeFileSync(retained, 'retained link target\n');
      fs.symlinkSync(path.join(directory, 'removed-git', 'git-stale-helper'), stale);
      fs.symlinkSync(retained, valid);
      fs.writeFileSync(regular, 'retained regular file\n');

      ensureGitHubGitTransport(directory, '/workspace/broker', process.execPath, {
        probeExecPathOnce: () => execPath,
      });

      expect(fs.readFileSync(stale, 'utf8')).toBe('current git-stale-helper\n');
      expect(fs.realpathSync(stale)).toBe(fs.realpathSync(path.join(execPath, 'git-stale-helper')));
      expect(fs.readlinkSync(valid)).toBe(retained);
      expect(fs.readFileSync(regular, 'utf8')).toBe('retained regular file\n');
      expect(fs.lstatSync(path.join(directory, 'git')).isFile()).toBe(true);
      expect(fs.lstatSync(path.join(directory, 'git-remote-https')).isFile()).toBe(true);

      ensureGitHubGitTransport(directory, '/workspace/broker', process.execPath, {
        probeExecPathOnce: () => {
          throw new Error('A valid marker must be reused');
        },
      });
      expect(fs.readFileSync(stale, 'utf8')).toBe('current git-stale-helper\n');
    }
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'preserves a helper link when its target cannot be inspected',
    () => {
      const execPath = createExecPath();
      const blocked = path.join(directory, 'inaccessible');
      const target = path.join(directory, 'git-restricted-helper');
      fs.mkdirSync(blocked);
      fs.writeFileSync(path.join(execPath, 'git-restricted-helper'), 'current helper\n');
      fs.writeFileSync(path.join(blocked, 'helper'), 'existing helper\n');
      fs.symlinkSync(path.join(blocked, 'helper'), target);
      fs.chmodSync(blocked, 0o000);

      try {
        expect(() =>
          ensureGitHubGitTransport(directory, '/workspace/broker', process.execPath, {
            probeExecPathOnce: () => execPath,
          })
        ).toThrowError(expect.objectContaining({ code: 'EACCES' }));
        expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
      } finally {
        fs.chmodSync(blocked, 0o700);
      }
      expect(fs.readFileSync(target, 'utf8')).toBe('existing helper\n');
    }
  );

  it.skipIf(process.platform === 'win32')(
    'probes git --exec-path without an inherited GIT_EXEC_PATH',
    () => {
      const logPath = path.join(directory, 'probe.json');
      const nativeExecPath = createExecPath();
      const nativeGit = path.join(nativeExecPath, 'git');
      fs.writeFileSync(nativeGit, 'native git\n', { mode: 0o755 });
      const fakeGit = path.join(createExecPath(), 'git');
      fs.writeFileSync(
        fakeGit,
        `#!/usr/bin/env node
require('node:fs').writeFileSync(
  ${JSON.stringify(logPath)},
  JSON.stringify({
    GIT_EXEC_PATH: process.env.GIT_EXEC_PATH ?? null,
    LODY_GIT_NATIVE: process.env.LODY_GIT_NATIVE ?? null,
  })
);
process.stdout.write(${JSON.stringify(nativeExecPath)});
`,
        { mode: 0o755 }
      );
      vi.stubEnv('GIT_EXEC_PATH', directory);
      try {
        ensureGitHubGitTransport(directory, '/workspace/broker', fakeGit);
      } finally {
        vi.unstubAllEnvs();
      }
      expect(JSON.parse(fs.readFileSync(logPath, 'utf8'))).toEqual({
        GIT_EXEC_PATH: null,
        LODY_GIT_NATIVE: '1',
      });
      const marker = JSON.parse(
        fs.readFileSync(path.join(directory, 'lody-git-transport.json'), 'utf8')
      );
      expect(marker.execPath).toBe(nativeExecPath);
      expect(marker.nativeGit).toBe(nativeGit);
    }
  );

  it('does not generate a self-referential wrapper when probing resolves inside the wrapper directory', () => {
    const wrapperGit = path.join(directory, 'git');
    fs.writeFileSync(wrapperGit, 'existing wrapper\n', { mode: 0o755 });
    const realGitDir = createExecPath();
    const realGit = path.join(realGitDir, process.platform === 'win32' ? 'git.exe' : 'git');
    fs.writeFileSync(realGit, 'real git\n', { mode: 0o755 });

    ensureGitHubGitTransport(directory, '/workspace/broker', realGit, {
      probeExecPathOnce: () => directory,
    });

    const marker = JSON.parse(
      fs.readFileSync(path.join(directory, 'lody-git-transport.json'), 'utf8')
    );
    expect(marker.execPath).toBe(realGitDir);
    expect(marker.nativeGit).toBe(realGit);
    expect(fs.readFileSync(wrapperGit, 'utf8')).toContain(`spawn(${JSON.stringify(realGit)}, args`);
  });

  it('discards a self-referential marker and probes again even on an exact match', () => {
    const wrapperGit = path.join(directory, 'git');
    fs.writeFileSync(wrapperGit, 'stale wrapper\n', { mode: 0o755 });
    const realGitDir = createExecPath();
    const realGit = path.join(realGitDir, process.platform === 'win32' ? 'git.exe' : 'git');
    fs.writeFileSync(realGit, 'real git\n', { mode: 0o755 });
    fs.writeFileSync(
      path.join(directory, 'lody-git-transport.json'),
      JSON.stringify({
        version: 1,
        realGit,
        statePath: '/workspace/broker',
        execPath: directory,
        nativeGit: wrapperGit,
      })
    );
    const execPath = createExecPath();
    const nativeGit = path.join(execPath, 'git');
    fs.writeFileSync(nativeGit, 'native git\n', { mode: 0o755 });
    const probe = vi.fn(() => execPath);

    ensureGitHubGitTransport(directory, '/workspace/broker', realGit, {
      probeExecPathOnce: probe,
    });

    expect(probe).toHaveBeenCalledTimes(1);
    const marker = JSON.parse(
      fs.readFileSync(path.join(directory, 'lody-git-transport.json'), 'utf8')
    );
    expect(marker.execPath).toBe(execPath);
    expect(marker.nativeGit).toBe(nativeGit);
  });

  it('reuses an exact valid marker while GIT_EXEC_PATH points at the wrapper directory', () => {
    const execPath = createExecPath();
    const nativeGit = path.join(execPath, 'git');
    fs.writeFileSync(nativeGit, 'native git\n', { mode: 0o755 });
    fs.writeFileSync(
      path.join(directory, 'lody-git-transport.json'),
      JSON.stringify({
        version: 1,
        realGit: '/opt/native/git',
        statePath: '/workspace/broker',
        execPath,
        nativeGit,
      })
    );
    vi.stubEnv('GIT_EXEC_PATH', directory);
    try {
      ensureGitHubGitTransport(directory, '/workspace/broker', '/opt/native/git', {
        probeExecPathOnce: () => {
          throw new Error('A valid marker must be reused');
        },
      });
    } finally {
      vi.unstubAllEnvs();
    }
    const marker = JSON.parse(
      fs.readFileSync(path.join(directory, 'lody-git-transport.json'), 'utf8')
    );
    expect(marker.execPath).toBe(execPath);
    expect(marker.nativeGit).toBe(nativeGit);
  });

  it('does not reuse a self-referential marker when the probe fails', () => {
    const wrapperGit = path.join(directory, 'git');
    fs.writeFileSync(wrapperGit, 'stale wrapper\n', { mode: 0o755 });
    const realGitDir = createExecPath();
    const realGit = path.join(realGitDir, process.platform === 'win32' ? 'git.exe' : 'git');
    fs.writeFileSync(realGit, 'real git\n', { mode: 0o755 });
    fs.writeFileSync(
      path.join(directory, 'lody-git-transport.json'),
      JSON.stringify({
        version: 1,
        realGit,
        statePath: '/workspace/broker',
        execPath: directory,
        nativeGit: wrapperGit,
      })
    );
    expect(() =>
      ensureGitHubGitTransport(directory, '/workspace/broker', realGit, {
        probeExecPathOnce: () => {
          throw Object.assign(new Error('probe busy'), { code: 'EAGAIN' });
        },
      })
    ).toThrow('probe busy');
  });

  it('reuses a valid mismatched marker on transient probe failure', () => {
    const execPath = createExecPath();
    const nativeGit = path.join(execPath, 'git');
    fs.writeFileSync(nativeGit, 'native git\n', { mode: 0o755 });
    fs.writeFileSync(
      path.join(directory, 'lody-git-transport.json'),
      JSON.stringify({
        version: 1,
        realGit: '/previous/git',
        statePath: '/previous/broker',
        execPath,
        nativeGit,
      })
    );
    const warnings: unknown[] = [];
    ensureGitHubGitTransport(directory, '/workspace/broker', '/opt/native/git', {
      logger: { warn: (...args: unknown[]) => warnings.push(args) },
      probeExecPathOnce: () => {
        throw Object.assign(new Error('probe busy'), { code: 'EAGAIN' });
      },
    });
    expect(warnings).toHaveLength(1);
    const marker = JSON.parse(
      fs.readFileSync(path.join(directory, 'lody-git-transport.json'), 'utf8')
    );
    expect(marker.execPath).toBe(execPath);
    expect(marker.nativeGit).toBe(nativeGit);
  });

  it('sets scoped ELECTRON_RUN_AS_NODE=1 and escapes cmd paths in Windows git.cmd only when backed by Electron', () => {
    const seaContextKey = Symbol.for('lody.sea.context');
    const hash = 'b'.repeat(64);
    const execPath = createExecPath();
    fs.writeFileSync(path.join(execPath, 'git.exe'), '');

    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.spyOn(process, 'execPath', 'get').mockReturnValue('C:\\Users\\100%dev\\Lody\\lody.exe');
    vi.stubEnv('ELECTRON_RUN_AS_NODE', '1');
    Reflect.deleteProperty(globalThis, seaContextKey);

    try {
      ensureGitHubGitTransport(directory, '/workspace/broker', 'git', {
        probeExecPathOnce: () => execPath,
      });
      const launcherPath = path.join(directory, 'git.cmd');
      expect(fs.readFileSync(launcherPath, 'utf8')).toBe(
        '@echo off\r\nsetlocal\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"C:\\Users\\100%%dev\\Lody\\lody.exe" "%~dp0git" %*\r\n'
      );

      Reflect.set(globalThis, seaContextKey, {
        metadata: {
          format: 1,
          product: 'lody-oss',
          distribution: 'lody-oss',
          version: '0.1.0',
          channel: 'stable',
          platform: 'win32-x64',
          serviceProtocol: 1,
          payloadSha256: hash,
          node: { sha256: hash, size: 1, version: '26.13.0' },
        },
        nodePath: 'C:\\Lody\\node.exe',
        releaseDir: 'C:\\Lody\\release',
        capsulePath: 'C:\\Lody\\lody.exe',
      });
      ensureGitHubGitTransport(directory, '/workspace/broker', 'git', {
        probeExecPathOnce: () => {
          throw new Error('Marker should be reused when overwriting git.cmd');
        },
      });
      expect(fs.readFileSync(launcherPath, 'utf8')).toBe(
        '@echo off\r\n"C:\\Lody\\node.exe" "%~dp0git" %*\r\n'
      );

      Reflect.deleteProperty(globalThis, seaContextKey);
      vi.stubEnv('ELECTRON_RUN_AS_NODE', '');
      ensureGitHubGitTransport(directory, '/workspace/broker', 'git', {
        probeExecPathOnce: () => {
          throw new Error('Marker should be reused for plain Node git.cmd');
        },
      });
      expect(fs.readFileSync(launcherPath, 'utf8')).toBe(
        '@echo off\r\n"C:\\Users\\100%%dev\\Lody\\lody.exe" "%~dp0git" %*\r\n'
      );
    } finally {
      Reflect.deleteProperty(globalThis, seaContextKey);
    }
  });

  it('strips ELECTRON_RUN_AS_NODE in the git wrapper before spawning native git', () => {
    ensureGitHubGitTransport(directory, '/workspace/broker', 'git');
    const wrapper = fs.readFileSync(path.join(directory, 'git'), 'utf8');
    const runWrapper = (env: Record<string, string>) => {
      let forwarded: Record<string, string> | undefined;
      vm.runInNewContext(wrapper, {
        __dirname: directory,
        require: (name: string) =>
          name === 'path'
            ? path
            : {
                spawn: (_git: string, _args: string[], init: { env: Record<string, string> }) => {
                  forwarded = init.env;
                  return new EventEmitter();
                },
              },
        process: { argv: ['node', 'git', '--version'], env },
      });
      return forwarded;
    };

    const managed = runWrapper({
      PATH: '/synthetic/bin',
      ELECTRON_RUN_AS_NODE: '1',
      electron_run_as_node: '1',
    });
    expect(managed?.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(managed?.electron_run_as_node).toBeUndefined();

    const native = runWrapper({
      PATH: '/synthetic/bin',
      LODY_GIT_NATIVE: '1',
      ELECTRON_RUN_AS_NODE: '1',
      electron_run_as_node: '1',
    });
    expect(native?.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(native?.electron_run_as_node).toBeUndefined();
  });
});
