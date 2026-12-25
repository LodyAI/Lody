import { EventEmitter } from 'node:events';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ensureGhShimScript,
  getGhShimHostBinDir,
  getGhShimHostPath,
} from '../src/lib/gh-shim-script';

let directory: string;
let statePath: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-gh-policy-'));
  vi.spyOn(os, 'homedir').mockReturnValue(directory);
  vi.stubEnv('LODY_DATA_DIR', directory);
  statePath = path.join(directory, 'workspace-broker.json');
  ensureGhShimScript(statePath);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

function harness(
  options: {
    owner?: boolean;
    personal?: boolean;
    env?: Record<string, string>;
    localToken?: string;
    remote?: string;
    status?: number;
    permissions?: { push?: boolean; admin?: boolean };
    executions?: Array<{ code: number; stderr?: string; stdout?: string }>;
    prFailure?: 'rejected' | 'lost-response' | 'invalid-response' | 'metadata';
    bodyFiles?: Record<string, string>;
    publishedTip?: string;
    mergeBase?: string;
    report?: 'linked' | 'refused' | 'throw';
    rejectThrows?: boolean;
    realpaths?: Record<string, string>;
    miseWhich?: string;
    platform?: NodeJS.Platform;
  } = {}
) {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const actual: Array<string[]> = [];
  const identities: string[] = [];
  const pullRequests: Array<{
    payload: Record<string, unknown>;
    token: string;
    metadata: string[];
  }> = [];
  const launches: Array<{ command: string; args: string[]; env: Record<string, string> }> = [];
  const spawn = vi.fn((command: string, args: string[], init: { env: Record<string, string> }) => {
    launches.push({ command, args, env: init.env });
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(),
    });
    queueMicrotask(() => {
      let status = 0;
      if (args[0] === 'remote')
        child.stdout.emit('data', options.remote ?? 'git@github.com:cwd/project.git');
      else if (args[0] === 'symbolic-ref') child.stdout.emit('data', 'feature');
      else if (args[0] === 'which') {
        if (options.miseWhich) child.stdout.emit('data', options.miseWhich);
        else status = 1;
      } else if (args[0] === 'rev-parse') child.stdout.emit('data', 'abc123');
      else if (args[0] === 'config') {
        if (options.mergeBase) child.stdout.emit('data', options.mergeBase);
        else status = 1;
      } else if (args[0] === 'auth' && args[1] === 'token') {
        if (options.localToken) child.stdout.emit('data', options.localToken);
        else status = 1;
      } else {
        const result = options.executions?.[actual.length];
        actual.push(args);
        identities.push(init.env.GH_TOKEN);
        if (result) {
          status = result.code;
          if (result.stderr) child.stderr.emit('data', result.stderr);
          if (result.stdout) child.stdout.emit('data', result.stdout);
        } else if (args[0] === 'api' && args.some((arg) => /^repos\/.+\/pulls$/.test(arg))) {
          if (options.prFailure === 'rejected') {
            status = 1;
            child.stderr.emit('data', 'HTTP 403: Forbidden');
          } else {
            const payload: Record<string, unknown> = {};
            for (let i = 0; i < args.length; i++) {
              if (args[i] !== '-f' && args[i] !== '-F') continue;
              const typed = args[i] === '-F';
              const field = args[++i] ?? '';
              const equals = field.indexOf('=');
              payload[field.slice(0, equals)] = typed
                ? JSON.parse(field.slice(equals + 1))
                : field.slice(equals + 1);
            }
            pullRequests.push({ payload, token: init.env.GH_TOKEN ?? '', metadata: [] });
            const repo = args.find((arg) => /^repos\/.+\/pulls$/.test(arg))?.slice(6, -6);
            if (options.prFailure === 'lost-response') {
              status = 1;
              child.stderr.emit('data', 'connection reset');
            } else {
              child.stdout.emit(
                'data',
                options.prFailure === 'invalid-response'
                  ? '{}'
                  : JSON.stringify({ number: 42, html_url: `https://github.com/${repo}/pull/42` })
              );
            }
          }
        } else if (args[0] === 'api' && args.includes('.object.sha')) {
          child.stdout.emit('data', options.publishedTip ?? 'abc123');
        } else if (args[0] === 'api' && args.includes('.default_branch')) {
          child.stdout.emit('data', 'main');
        } else if (args[0] === 'pr' && args[1] === 'edit' && pullRequests[0]) {
          if (options.prFailure === 'metadata') {
            status = 1;
            child.stderr.emit('data', 'HTTP 403: Forbidden');
          } else pullRequests[0].metadata = args.slice(5);
        }
      }
      child.emit('close', status);
    });
    return child;
  });
  const fetch = vi.fn(async (url: string, init: { body?: string }) => {
    if (url.startsWith('https://api.github.com/'))
      return {
        ok: (options.status ?? 200) === 200,
        status: options.status ?? 200,
        json: async () => ({ permissions: options.permissions ?? { push: false } }),
      };
    const endpoint = new URL(url).pathname;
    const body = JSON.parse(init.body ?? '{}');
    calls.push({ path: endpoint, body });
    if (endpoint === '/pull-request/report') {
      if (options.report === 'throw')
        throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
      return {
        ok: options.report !== 'refused',
        status: options.report === 'refused' ? 403 : 200,
        json: async () =>
          options.report === 'refused'
            ? { linked: false, reason: 'invalid_context' }
            : { linked: true },
      };
    }
    if (endpoint === '/github-token/reject') {
      if (options.rejectThrows) throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
      return { ok: true, json: async () => ({ ok: true }) };
    }
    if (body.source === 'personal' && !options.personal)
      return { ok: true, json: async () => ({ available: false }) };
    return {
      ok: true,
      json: async () => ({
        token: body.source + ':' + body.repoFullName,
        tokenSource: body.source,
        available: true,
      }),
    };
  });
  const source = fs
    .readFileSync(getGhShimHostPath(statePath), 'utf8')
    .replace(
      /main\(\)\.catch\([\s\S]*$/,
      'globalThis.build = async (...args) => (await ghEnvironments(...args).next()).value; globalThis.execute = main;'
    )
    .replace(/const REAL_GH_PATH = '.*';/, "const REAL_GH_PATH = '/native/bin/gh';");
  const context = vm.createContext({
    require: (name: string) => {
      if (name === 'child_process') return { spawn };
      if (name === 'fs')
        return {
          ...fs,
          accessSync: () => {},
          statSync: () => ({ isFile: () => true }),
          realpathSync: { native: (p: string) => options.realpaths?.[p] ?? p },
          readFileSync: (p: string | number) => {
            if (options.bodyFiles && String(p) in options.bodyFiles)
              return options.bodyFiles[String(p)];
            if (p === statePath + '.contexts/context.json')
              return JSON.stringify({
                version: 1,
                contextToken: 'context',
                allowLocalAuth: options.owner ?? true,
              });
            if (p !== statePath) throw new Error('Wrong workspace broker');
            return JSON.stringify({ url: 'http://broker.test', token: 'bearer' });
          },
        };
      return { path, crypto, os }[name as 'path' | 'crypto' | 'os'];
    },
    __filename: getGhShimHostPath(statePath),
    process: {
      env: {
        PATH: '/native/bin',
        LODY_GIT_CRED_CONTEXT_TOKEN: 'context',
        LODY_GITHUB_REPO_FULL_NAME: 'startup/repo',
        ...options.env,
      },
      argv: ['node', '/shim/gh'],
      stdout: { write: vi.fn() },
      stderr: { write: vi.fn() },
      platform: options.platform ?? 'linux',
      on: vi.fn(),
    },
    console: { error: vi.fn() },
    fetch,
    URL,
    AbortSignal,
    AbortController,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(source, context);
  return {
    calls,
    actual,
    identities,
    launches,
    pullRequests,
    stdout: context.process.stdout.write,
    stderr: context.console.error,
    execute: async (args: string[]) => {
      context.process.argv = ['node', '/shim/gh', ...args];
      await (context.execute as () => Promise<void>)();
      return context.process.exitCode ?? 0;
    },
    spawn,
    build: (args: string[]) =>
      (
        context.build as (
          command: string,
          args: string[]
        ) => Promise<{ env: Record<string, string> }>
      )('/native/bin/gh', args),
  };
}

describe('gh pr create reports the created PR to its Session', () => {
  const createArgs = [
    'pr',
    'create',
    '-R',
    'owner/repo',
    '--title',
    'T',
    '--body',
    '',
    '--base',
    'main',
    '--head',
    'feature',
  ];
  const reports = (h: ReturnType<typeof harness>) =>
    h.calls.filter((call) => call.path === '/pull-request/report').map((call) => call.body);

  it('reports a REST-created PR with the host-authored context and keeps stdout and exit code', async () => {
    const h = harness({ personal: true });
    expect(await h.execute(createArgs)).toBe(0);
    expect(reports(h)).toEqual([
      { contextToken: 'context', url: 'https://github.com/owner/repo/pull/42' },
    ]);
    expect(h.stdout.mock.calls).toEqual([['https://github.com/owner/repo/pull/42\n']]);
    expect(h.stderr).toHaveBeenCalledWith(
      '[Lody] Linked https://github.com/owner/repo/pull/42 to this Session.'
    );
  });

  it('reports the URL native gh printed from any directory or branch', async () => {
    const h = harness({
      localToken: 'native-token',
      executions: [
        {
          code: 0,
          stdout:
            'Creating pull request for agy-remote-login\nhttps://github.com/owner/repo/pull/3019\n',
        },
      ],
    });
    expect(await h.execute(['pr', 'create', '--fill'])).toBe(0);
    expect(reports(h)).toEqual([
      { contextToken: 'context', url: 'https://github.com/owner/repo/pull/3019' },
    ]);
  });

  it.each(['throw', 'refused'] as const)(
    'never changes the outcome when the report %s',
    async (report) => {
      const h = harness({ personal: true, report });
      expect(await h.execute(createArgs)).toBe(0);
      expect(h.stdout.mock.calls).toEqual([['https://github.com/owner/repo/pull/42\n']]);
      expect(h.stderr).toHaveBeenCalledWith(
        '[Lody] https://github.com/owner/repo/pull/42 was not linked to this Session. It can be linked with lody_session_manage action pr_link.'
      );
    }
  );

  it('still reports a created PR whose metadata update failed, keeping the failure exit code', async () => {
    const h = harness({ personal: true, prFailure: 'metadata' });
    expect(await h.execute([...createArgs, '--label', 'bug'])).toBe(1);
    expect(reports(h)).toHaveLength(1);
  });

  it('reports nothing for a failed or non-create command', async () => {
    const failed = harness({ personal: true, prFailure: 'rejected' });
    await failed.execute(createArgs);
    expect(reports(failed)).toEqual([]);
    const view = harness({
      localToken: 'native-token',
      executions: [{ code: 0, stdout: 'https://github.com/owner/repo/pull/7\n' }],
    });
    expect(await view.execute(['pr', 'view', '7', '-R', 'owner/repo'])).toBe(0);
    expect(reports(view)).toEqual([]);
  });
});

describe('generated gh command boundary', () => {
  const createArgs = [
    'pr',
    'create',
    '-R',
    'owner/repo',
    '--title',
    'A title',
    '--body',
    '',
    '--base',
    'main',
    '--head',
    'feature',
  ];
  it('creates a user-attributed REST PR and applies metadata with the same credential', async () => {
    const h = harness({ personal: true, localToken: 'native-token' });
    expect(
      await h.execute([
        ...createArgs,
        '--body',
        '@literal\n{owner}/{repo}',
        '--draft',
        '--no-maintainer-edit',
        '-lbug,cli',
        '--label=security',
        '-r',
        'reviewer',
      ])
    ).toBe(0);
    expect(h.pullRequests).toEqual([
      {
        payload: {
          title: 'A title',
          body: '@literal\n{owner}/{repo}',
          base: 'main',
          head: 'feature',
          draft: true,
          maintainer_can_modify: false,
        },
        token: 'personal:owner/repo',
        metadata: [
          '--add-label',
          'bug,cli',
          '--add-label',
          'security',
          '--add-reviewer',
          'reviewer',
        ],
      },
    ]);
    expect(h.identities).toEqual(['personal:owner/repo', 'personal:owner/repo']);
    expect(h.stdout).toHaveBeenCalledWith('https://github.com/owner/repo/pull/42\n');
  });
  it.each(['body.md', '-'])(
    'reads --body-file %s before writing and supports inherited repo flags and new alias',
    async (file) => {
      const h = harness({
        personal: true,
        bodyFiles: { [file === '-' ? '0' : file]: 'Multiline\nbody' },
      });
      expect(
        await h.execute([
          '--repo=owner/repo',
          'pr',
          'new',
          '-tTitle',
          '-F',
          file,
          '-Bmain',
          '-Hfeature',
          '--draft=false',
        ])
      ).toBe(0);
      expect(h.pullRequests[0]?.payload).toEqual({
        title: 'Title',
        body: 'Multiline\nbody',
        base: 'main',
        head: 'feature',
        draft: false,
        maintainer_can_modify: true,
      });
    }
  );
  it('supports App credentials without changing native machine-authenticated creation', async () => {
    const app = harness({ owner: false });
    expect(await app.execute(createArgs)).toBe(0);
    expect(app.pullRequests[0]?.token).toBe('app:owner/repo');
    const local = harness({ localToken: 'native-token' });
    expect(await local.execute(createArgs)).toBe(0);
    expect(local.pullRequests).toEqual([]);
    expect(local.actual).toEqual([createArgs]);
  });
  it.each(['rejected', 'lost-response', 'invalid-response', 'metadata'] as const)(
    'does not recreate or change identity after %s',
    async (prFailure) => {
      const h = harness({ personal: true, localToken: 'native-token', prFailure });
      expect(await h.execute([...createArgs, '--label', 'bug'])).toBe(1);
      expect(h.pullRequests).toHaveLength(prFailure === 'rejected' ? 0 : 1);
      expect(h.identities.every((token) => token === 'personal:owner/repo')).toBe(true);
      expect(h.actual.filter((args) => args[0] === 'api')).toHaveLength(1);
      if (prFailure === 'metadata') {
        expect(h.stdout).toHaveBeenCalledWith('https://github.com/owner/repo/pull/42\n');
        expect(h.stderr).toHaveBeenCalledWith(
          expect.stringContaining('PR was created, but metadata update failed')
        );
      }
    }
  );
  it.each([
    ['pr', 'create', '--fill'],
    [...createArgs, '--web'],
    [...createArgs, '--attach', 'image.png'],
    [...createArgs, '--body-file', 'body.md'],
  ])('preserves native behavior with an attribution warning for %j', async (...args) => {
    const h = harness({ personal: true });
    expect(await h.execute(args)).toBe(0);
    expect(h.actual).toEqual([args]);
    expect(h.pullRequests).toEqual([]);
    expect(h.stderr).toHaveBeenCalledWith(
      expect.stringContaining('GitHub may omit App attribution')
    );
  });
  it('does not write when an explicit body file is unreadable', async () => {
    const h = harness({ personal: true });
    expect(
      await h.execute([
        'pr',
        'create',
        '-t',
        'Title',
        '-F',
        'missing.md',
        '-B',
        'main',
        '-H',
        'feature',
      ])
    ).toBe(1);
    expect(h.actual).toEqual([]);
  });
  it.each([undefined, 'release'])(
    'infers a published current branch and base (%s)',
    async (mergeBase) => {
      const h = harness({ personal: true, mergeBase });
      expect(
        await h.execute(['pr', 'create', '-R', 'owner/repo', '-t', 'Title', '-b', 'Body'])
      ).toBe(0);
      expect(h.pullRequests[0]?.payload).toMatchObject({
        head: 'feature',
        base: mergeBase ?? 'main',
      });
    }
  );
  it('leaves native gh to push or select a fork when the inferred head is not published in the target', async () => {
    const h = harness({ personal: true, publishedTip: 'older-sha' });
    const args = ['pr', 'create', '-R', 'owner/repo', '-t', 'Title', '-b', 'Body'];
    expect(await h.execute(args)).toBe(0);
    expect(h.pullRequests).toEqual([]);
    expect(h.actual.at(-1)).toEqual(args);
  });
  it('prints a dry-run plan without writes and preserves credential-free help', async () => {
    const h = harness({ personal: true });
    expect(await h.execute([...createArgs, '--dry-run'])).toBe(0);
    expect(h.actual).toEqual([]);
    expect(h.stdout).toHaveBeenCalledWith(expect.stringContaining('"repository":"owner/repo"'));
    const help = harness();
    expect(await help.execute(['pr', 'create', '--help'])).toBe(0);
    expect(help.calls).toEqual([]);
    expect(help.pullRequests).toEqual([]);
  });
  it('advances a definitively rejected single REST write to local without retrying personal', async () => {
    const h = harness({
      personal: true,
      localToken: 'native-token',
      executions: [
        { code: 1, stderr: 'HTTP 403: Forbidden' },
        { code: 0, stdout: 'created' },
      ],
    });
    expect(await h.execute(['api', 'repos/owner/repo/issues', '-X', 'POST'])).toBe(0);
    expect(h.identities).toEqual(['personal:owner/repo', 'native-token']);
  });
  it('advances a failed read-only repository command without replaying a source', async () => {
    const h = harness({
      personal: true,
      localToken: 'native-token',
      executions: [
        { code: 1, stderr: 'HTTP 403: Forbidden' },
        { code: 0, stdout: 'pull request' },
      ],
    });
    expect(await h.execute(['pr', 'view', '1', '-R', 'owner/repo'])).toBe(0);
    expect(h.identities).toEqual(['personal:owner/repo', 'native-token']);
  });
  it.each([
    'Unknown JSON field: "isInMergeQueue"\n',
    'no pull requests found for branch "feature"\n',
    'error connecting to api.github.com\n',
  ])(
    'a read that fails for a reason another identity cannot fix (%s) returns gh’s own error instead of credentials_exhausted',
    async (stderr) => {
      const h = harness({
        personal: true,
        localToken: 'native-token',
        executions: [
          { code: 1, stderr },
          { code: 1, stderr },
          { code: 1, stderr },
        ],
      });
      expect(await h.execute(['pr', 'view', '1', '-R', 'owner/repo', '--json', 'state'])).toBe(1);
      expect(h.identities).toEqual(['personal:owner/repo']);
      const diagnostics = h.stderr.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
      expect(diagnostics).not.toContain('credentials_exhausted');
    }
  );
  it('a read denied by every identity keeps gh’s exit status and does not report credentials_exhausted', async () => {
    const h = harness({
      personal: true,
      localToken: 'native-token',
      executions: [
        { code: 4, stderr: 'HTTP 404: Not Found' },
        { code: 4, stderr: 'HTTP 404: Not Found' },
        { code: 4, stderr: 'HTTP 404: Not Found' },
      ],
    });
    expect(await h.execute(['pr', 'view', '1', '-R', 'owner/repo'])).toBe(4);
    expect(h.identities).toEqual(['personal:owner/repo', 'native-token', 'app:owner/repo']);
    const diagnostics = h.stderr.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
    expect(diagnostics).not.toContain('credentials_exhausted');
    expect(diagnostics).toContain('personal, local, app');
  });
  it.each(['HTTP 403: Forbidden', 'connection reset'])(
    'never replays a compound write after %s',
    async (stderr) => {
      const h = harness({
        personal: true,
        localToken: 'native-token',
        executions: [{ code: 1, stderr }],
      });
      expect(await h.execute(['pr', 'merge', '1', '-R', 'owner/repo'])).toBe(1);
      expect(h.identities).toEqual(['personal:owner/repo']);
    }
  );
  it('does not replay a REST request after partial output', async () => {
    const h = harness({
      personal: true,
      executions: [{ code: 1, stdout: 'partial', stderr: 'HTTP 403: Forbidden' }],
    });
    expect(await h.execute(['api', 'repos/owner/repo'])).toBe(1);
    expect(h.identities).toEqual(['personal:owner/repo']);
  });
  it('selects personal without querying cloud policy or executing the write', async () => {
    const h = harness({ personal: true, localToken: 'owner-token' });
    expect((await h.build(['pr', 'merge', '1', '-R', 'other/repo'])).env.GH_TOKEN).toBe(
      'personal:other/repo'
    );
    expect(h.actual).toEqual([]);
    expect(h.calls.map((call) => call.path)).toEqual(['/github-token']);
  });
  it.skipIf(process.platform === 'win32')(
    'runs managed Git, HTTP adapters and gh without node on PATH',
    () => {
      const runtime = path.join(directory, "Lody's $Desktop");
      fs.writeFileSync(
        runtime,
        `#!/bin/sh
[ "$ELECTRON_RUN_AS_NODE" = 1 ] || exit 42
exec "${process.execPath}" "$@"
`,
        { mode: 0o755 }
      );
      fs.writeFileSync(
        path.join(directory, 'gh'),
        `#!/bin/sh
[ -z "$ELECTRON_RUN_AS_NODE" ] || exit 43
echo "native gh $1"
`,
        { mode: 0o755 }
      );
      vi.spyOn(process, 'execPath', 'get').mockReturnValue(runtime);
      vi.stubEnv('ELECTRON_RUN_AS_NODE', '1');
      vi.stubEnv('PATH', directory + path.delimiter + process.env.PATH);
      ensureGhShimScript(statePath);
      const bin = getGhShimHostBinDir(statePath);
      const options = {
        cwd: directory,
        env: { PATH: bin, HOME: directory, GIT_CONFIG_NOSYSTEM: '1' },
        encoding: 'utf8',
      } as const;
      expect(execFileSync('gh', ['--version'], options)).toBe('native gh --version\n');
      expect(execFileSync('git', ['--version'], options)).toMatch(/^git version /);
      // Native Git must redispatch through the adapter and reject missing context offline.
      const result = spawnSync('git', ['ls-remote', 'https://github.com/org/repo.git'], options);
      expect(result.stderr).toContain('context_missing');
      expect(result.status).not.toBe(0);
    }
  );
  it.each([
    { args: ['pr', 'view', '1', '-R', 'other/repo'], repo: 'other/repo' },
    { args: ['pr', 'view', 'https://github.com/url/repo/pull/1'], repo: 'url/repo' },
    { args: ['pr', 'view', '1'], repo: 'cwd/project' },
    { args: ['api', 'repos/api/repo/pulls'], repo: 'api/repo' },
    { args: ['repo', 'clone', 'clone/repo'], repo: 'clone/repo' },
  ])('uses actual target $repo rather than startup repo', async ({ args, repo }) => {
    const h = harness({ owner: false });
    expect((await h.build(args)).env.GH_TOKEN).toBe('app:' + repo);
    expect(
      h.calls.filter((c) => c.path === '/github-token').map((c) => c.body.repoFullName)
    ).toEqual([repo, repo]);
  });
  it('honors GH_REPO ahead of current directory', async () => {
    const h = harness({ owner: false, env: { GH_REPO: 'env/repo' } });
    expect((await h.build(['pr', 'list'])).env.GH_TOKEN).toBe('app:env/repo');
  });
  it('owner uses local before App', async () => {
    const h = harness({ localToken: 'local' });
    expect((await h.build(['pr', 'list'])).env.GH_TOKEN).toBe('local');
    expect(h.calls.map((c) => c.path)).toEqual(['/github-token']);
  });
  it('does not preflight permissions before a write', async () => {
    const h = harness({ localToken: 'read-only', permissions: { push: false } });
    expect((await h.build(['pr', 'merge', '1'])).env.GH_TOKEN).toBe('read-only');
    expect(h.actual).toEqual([]);
    expect(h.calls.map((call) => call.path)).toEqual(['/github-token']);
  });
  it('does not reinterpret a comment body as a write command', async () => {
    const h = harness({ localToken: 'reader' });
    expect(
      (await h.build(['pr', '--repo', 'other/repo', 'comment', '1', '--body', 'merge'])).env
        .GH_TOKEN
    ).toBe('reader');
  });
  it('explicit user GH_TOKEN overrides personal for an eligible machine owner without calling the broker', async () => {
    const h = harness({ personal: true, localToken: 'local', env: { GH_TOKEN: 'explicit-user' } });
    expect((await h.build(['pr', 'comment', '1'])).env.GH_TOKEN).toBe('explicit-user');
    expect(h.calls).toEqual([]);
    expect(h.spawn.mock.calls.some((call) => call[1][0] === 'auth')).toBe(false);
  });
  it('personal overrides local keyring login even without push permission', async () => {
    const h = harness({ personal: true, localToken: 'local' });
    expect((await h.build(['pr', 'comment', '1'])).env.GH_TOKEN).toBe('personal:cwd/project');
    expect(h.spawn.mock.calls.some((call) => call[1][0] === 'auth')).toBe(false);
  });
  it('LODY_GITHUB_AUTH=local bypasses managed tokens for an eligible owner and still links created PRs', async () => {
    const h = harness({
      personal: true,
      localToken: 'native-token',
      env: { LODY_GITHUB_AUTH: 'local' },
      executions: [{ code: 0, stdout: 'https://github.com/owner/repo/pull/77\n' }],
    });
    expect(
      await h.execute([
        'pr',
        'create',
        '-R',
        'owner/repo',
        '--title',
        'Local PR',
        '--body',
        'Body',
        '--base',
        'main',
        '--head',
        'feature',
      ])
    ).toBe(0);
    expect(h.calls.filter((call) => call.path === '/github-token')).toEqual([]);
    expect(h.calls.filter((call) => call.path === '/pull-request/report')).toEqual([
      {
        path: '/pull-request/report',
        body: { contextToken: 'context', url: 'https://github.com/owner/repo/pull/77' },
      },
    ]);
    expect(h.identities).toEqual([undefined]);
  });
  it('LODY_GITHUB_AUTH=local fails closed for a non-owner and invalid auth mode fails closed', async () => {
    const nonOwner = harness({
      owner: false,
      localToken: 'owner-secret',
      env: { LODY_GITHUB_AUTH: 'local' },
    });
    await expect(nonOwner.build(['issue', 'create', '-R', 'owner/repo'])).rejects.toThrow(
      'machine_identity_not_allowed'
    );
    expect(nonOwner.actual).toEqual([]);

    const invalid = harness({ env: { LODY_GITHUB_AUTH: 'bogus' } });
    await expect(invalid.build(['pr', 'list'])).rejects.toThrow('invalid_auth_mode');
  });
  it('advances single-mutation gh issue create from personal to local on GraphQL Resource not accessible by integration', async () => {
    const h = harness({
      personal: true,
      localToken: 'native-token',
      executions: [
        { code: 1, stderr: 'GraphQL: Resource not accessible by integration (createIssue)\n' },
        { code: 0, stdout: 'https://github.com/lightxlab/lightology/issues/210\n' },
      ],
    });
    expect(
      await h.execute([
        'issue',
        'create',
        '-R',
        'lightxlab/lightology',
        '--title',
        'Title',
        '--label',
        'enhancement',
      ])
    ).toBe(0);
    expect(h.identities).toEqual(['personal:lightxlab/lightology', 'native-token']);
  });
  it('never advances personal integration permission rejection to app bot when local login is missing', async () => {
    const h = harness({
      personal: true,
      executions: [
        { code: 1, stderr: 'GraphQL: Resource not accessible by integration (createIssue)\n' },
      ],
    });
    expect(
      await h.execute(['issue', 'create', '-R', 'lightxlab/lightology', '--title', 'Title'])
    ).toBe(1);
    expect(h.identities).toEqual(['personal:lightxlab/lightology']);
    const diagnostics = h.stderr.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(diagnostics).toContain('Lody-managed personal GitHub App token');
    expect(diagnostics).toContain('LODY_GITHUB_AUTH=local gh');
  });
  it('never advances personal integration permission rejection or prints local hint for a non-owner', async () => {
    const h = harness({
      owner: false,
      personal: true,
      localToken: 'owner-secret',
      executions: [
        { code: 1, stderr: 'GraphQL: Resource not accessible by integration (createIssue)\n' },
      ],
    });
    expect(
      await h.execute(['issue', 'create', '-R', 'lightxlab/lightology', '--title', 'Title'])
    ).toBe(1);
    expect(h.identities).toEqual(['personal:lightxlab/lightology']);
    const diagnostics = h.stderr.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(diagnostics).toContain('Lody-managed personal GitHub App token');
    expect(diagnostics).not.toContain('LODY_GITHUB_AUTH=local');
  });
  it('preserves non-zero exit status for failing read commands under LODY_GITHUB_AUTH=local and explicit GH_TOKEN', async () => {
    const localMode = harness({
      personal: true,
      env: { LODY_GITHUB_AUTH: 'local' },
      executions: [{ code: 1, stderr: 'no pull requests found\n' }],
    });
    expect(await localMode.execute(['pr', 'view', '999', '-R', 'owner/repo'])).toBe(1);

    const explicitToken = harness({
      personal: true,
      env: { GH_TOKEN: 'explicit-user' },
      executions: [{ code: 1, stderr: 'no pull requests found\n' }],
    });
    expect(await explicitToken.execute(['pr', 'view', '999', '-R', 'owner/repo'])).toBe(1);
  });
  it('honors lowercase lody_github_auth and gh_token environment keys on Windows', async () => {
    const winLocal = harness({
      platform: 'win32',
      personal: true,
      env: { lody_github_auth: 'local' },
    });
    expect((await winLocal.build(['pr', 'list'])).env.GH_TOKEN).toBeUndefined();
    expect(winLocal.calls).toEqual([]);

    const winToken = harness({
      platform: 'win32',
      personal: true,
      env: { gh_token: 'win-explicit' },
    });
    expect((await winToken.build(['pr', 'comment', '1'])).env.gh_token).toBe('win-explicit');
    expect(winToken.calls).toEqual([]);
  });
  it('never replays multi-step commands like pr close --comment or issue create --project on integration 403', async () => {
    const prClose = harness({
      personal: true,
      localToken: 'native-token',
      executions: [
        { code: 1, stderr: 'GraphQL: Resource not accessible by integration (closePullRequest)\n' },
      ],
    });
    expect(
      await prClose.execute(['pr', 'close', '1', '--comment', 'done', '-R', 'owner/repo'])
    ).toBe(1);
    expect(prClose.identities).toEqual(['personal:owner/repo']);
    expect(prClose.stderr.mock.calls.map((args) => args.join(' ')).join('\n')).toContain(
      'LODY_GITHUB_AUTH=local gh'
    );

    const issueWithProject = harness({
      personal: true,
      localToken: 'native-token',
      executions: [
        {
          code: 1,
          stderr: 'GraphQL: Resource not accessible by integration (addProjectV2ItemById)\n',
        },
      ],
    });
    expect(
      await issueWithProject.execute([
        'issue',
        'create',
        '-R',
        'owner/repo',
        '--title',
        'T',
        '--project',
        'Roadmap',
      ])
    ).toBe(1);
    expect(issueWithProject.identities).toEqual(['personal:owner/repo']);
  });
  it('advances REST pr create to local on real gh api 403 JSON stdout and skips fallback when stdin was consumed', async () => {
    const h = harness({
      personal: true,
      localToken: 'native-token',
      executions: [
        {
          code: 1,
          stdout:
            '{"message":"Resource not accessible by integration","documentation_url":"https://docs.github.com/rest/pulls/pulls#create-a-pull-request"}\n',
          stderr: 'gh: Resource not accessible by integration (HTTP 403)\n',
        },
        { code: 0, stdout: 'https://github.com/owner/repo/pull/88\n' },
      ],
    });
    expect(
      await h.execute([
        'pr',
        'create',
        '-R',
        'owner/repo',
        '--title',
        'T',
        '--body',
        'B',
        '--base',
        'main',
        '--head',
        'feature',
      ])
    ).toBe(0);
    expect(h.identities).toEqual(['personal:owner/repo', 'native-token']);
    expect(h.calls.filter((call) => call.path === '/pull-request/report')).toEqual([
      {
        path: '/pull-request/report',
        body: { contextToken: 'context', url: 'https://github.com/owner/repo/pull/88' },
      },
    ]);

    const stdinBody = harness({
      personal: true,
      localToken: 'native-token',
      bodyFiles: { '0': 'Body from stdin' },
      executions: [
        {
          code: 1,
          stdout: '{"message":"Resource not accessible by integration"}\n',
          stderr: 'gh: Resource not accessible by integration (HTTP 403)\n',
        },
      ],
    });
    expect(
      await stdinBody.execute([
        'pr',
        'create',
        '-R',
        'owner/repo',
        '--title',
        'T',
        '--body-file',
        '-',
        '--base',
        'main',
        '--head',
        'feature',
      ])
    ).toBe(1);
    expect(stdinBody.identities).toEqual(['personal:owner/repo']);
  });
  it('prints managed source and LODY_GITHUB_AUTH=local hint on non-replayable 403 failure for owners', async () => {
    const h = harness({
      personal: true,
      localToken: 'native-token',
      executions: [{ code: 1, stderr: 'HTTP 403: Forbidden' }],
    });
    expect(await h.execute(['pr', 'merge', '1', '-R', 'owner/repo'])).toBe(1);
    expect(h.identities).toEqual(['personal:owner/repo']);
    const diagnostics = h.stderr.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(diagnostics).toContain('Lody-managed personal GitHub App token for owner/repo');
    expect(diagnostics).toContain('LODY_GITHUB_AUTH=local gh');
  });
  it.each([
    'non-200 OK status code: 401 Unauthorized body: {"message":"Bad credentials","documentation_url":"https://docs.github.com/rest"}',
    'HTTP 401: Bad credentials (https://api.github.com/graphql)',
  ])(
    'rejects a cached personal token on 401 and prints local fallback guidance without replay: %s',
    async (stderr) => {
      const h = harness({
        personal: true,
        localToken: 'native-token',
        executions: [{ code: 1, stderr }],
      });
      expect(await h.execute(['pr', 'merge', '1', '-R', 'owner/repo'])).toBe(1);
      expect(h.identities).toEqual(['personal:owner/repo']);
      expect(h.calls.filter((call) => call.path === '/github-token/reject')).toEqual([
        {
          path: '/github-token/reject',
          body: {
            repoFullName: 'owner/repo',
            contextToken: 'context',
            invalidatedToken: 'personal:owner/repo',
          },
        },
      ]);
      const diagnostics = h.stderr.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
      expect(diagnostics).toContain('Lody-managed personal GitHub App token for owner/repo');
      expect(diagnostics).toContain('LODY_GITHUB_AUTH=local gh');
      expect(diagnostics).not.toContain('personal:owner/repo');
    }
  );
  it('rejects a personal token on a read 401 and continues with the next identity', async () => {
    const h = harness({
      personal: true,
      localToken: 'native-token',
      executions: [
        { code: 1, stderr: 'HTTP 401: Bad credentials (https://api.github.com/graphql)' },
        { code: 0, stdout: 'pull request' },
      ],
    });
    expect(await h.execute(['pr', 'view', '1', '-R', 'owner/repo'])).toBe(0);
    expect(h.identities).toEqual(['personal:owner/repo', 'native-token']);
    expect(h.calls.filter((call) => call.path === '/github-token/reject')).toHaveLength(1);
  });
  it('keeps gh exit status and stderr guidance when the reject call fails', async () => {
    const h = harness({
      personal: true,
      localToken: 'native-token',
      rejectThrows: true,
      executions: [{ code: 1, stderr: 'non-200 OK status code: 401 Unauthorized' }],
    });
    expect(await h.execute(['pr', 'merge', '1', '-R', 'owner/repo'])).toBe(1);
    expect(h.identities).toEqual(['personal:owner/repo']);
    expect(h.calls.filter((call) => call.path === '/github-token/reject')).toHaveLength(1);
    const diagnostics = h.stderr.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
    expect(diagnostics).toContain('LODY_GITHUB_AUTH=local gh');
  });
  it('nonowner never reads local credentials', async () => {
    const h = harness({ owner: false, localToken: 'local', env: { GH_TOKEN: 'owner-secret' } });
    expect((await h.build(['pr', 'list'])).env.GH_TOKEN).toBe('app:cwd/project');
    expect(h.spawn.mock.calls.some((call) => call[1][0] === 'auth')).toBe(false);
  });
  it('does not send App credentials to an enterprise host', async () => {
    const h = harness({ owner: false });
    await expect(
      h.build(['pr', 'view', 'https://github.example.com/o/r/pull/1'])
    ).rejects.toThrow();
    expect(h.calls.filter((c) => c.path === '/github-token')).toEqual([]);
  });
  it('lets the eligible machine handle unsupported targets without borrowing an App token', async () => {
    const h = harness({ personal: true, localToken: 'local' });
    expect((await h.build(['some-extension', 'write'])).env.GH_TOKEN).toBeUndefined();
    expect(h.calls).toEqual([]);
  });
});

describe('version-manager gh shims', () => {
  const shim = '/native/bin/gh';
  const mise = '/home/u/.local/bin/mise';
  const native = '/home/u/.local/share/mise/installs/gh/2.106.0/bin/gh';
  const userEnv = { XDG_DATA_HOME: '/home/u/.local/share', MISE_SHIMS_DIR: '/home/u/shims' };
  const miseShim = { realpaths: { [shim]: mise }, miseWhich: native + '\n', env: userEnv };
  const ghLaunches = (h: ReturnType<typeof harness>) =>
    h.launches.filter((launch) => launch.command !== mise);

  it('runs managed-credential gh through the binary mise resolves in the user environment', async () => {
    const h = harness({ personal: true, ...miseShim });
    expect(await h.execute(['pr', 'list', '-R', 'owner/repo'])).toBe(0);
    const [resolution] = h.launches.filter((launch) => launch.command === mise);
    expect(resolution).toMatchObject({ args: ['which', 'gh'], env: userEnv });
    expect(resolution?.env.GH_TOKEN).toBeUndefined();
    expect(ghLaunches(h)).toEqual([
      expect.objectContaining({ command: native, args: ['pr', 'list', '-R', 'owner/repo'] }),
    ]);
    expect(ghLaunches(h)[0]?.env.XDG_DATA_HOME).not.toBe(userEnv.XDG_DATA_HOME);

    const help = harness(miseShim);
    expect(await help.execute(['pr', 'create', '--help'])).toBe(0);
    expect(ghLaunches(help).map((launch) => launch.command)).toEqual([native]);
  });

  it('keeps local credentials on the shim and its unmodified environment', async () => {
    const h = harness({ localToken: 'local', ...miseShim });
    expect(await h.execute(['pr', 'list'])).toBe(0);
    expect(h.launches.some((launch) => launch.command === mise)).toBe(false);
    expect(h.launches.at(-1)).toMatchObject({ command: shim, args: ['pr', 'list'] });
    expect(h.launches.at(-1)?.env.XDG_DATA_HOME).toBe(userEnv.XDG_DATA_HOME);
  });

  it('never runs the shim under the isolated environment when mise cannot resolve gh', async () => {
    const h = harness({ personal: true, ...miseShim, miseWhich: undefined });
    await expect(h.execute(['pr', 'list', '-R', 'owner/repo'])).rejects.toThrow(
      'gh_shim_unresolved'
    );
    expect(ghLaunches(h)).toEqual([]);
  });
});

describe('Windows Electron gh shim launcher and env isolation', () => {
  const seaContextKey = Symbol.for('lody.sea.context');
  const hash = 'a'.repeat(64);

  it('sets scoped ELECTRON_RUN_AS_NODE=1 and escapes cmd paths in gh.cmd only when backed by Electron', () => {
    const winStatePath = path.join(directory, 'win-broker.json');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.spyOn(process, 'execPath', 'get').mockReturnValue(
      'C:\\Users\\100%dev\\Lody "Dev"\\lody.exe'
    );
    vi.stubEnv('PATH', '');
    vi.stubEnv('ELECTRON_RUN_AS_NODE', '1');
    Reflect.deleteProperty(globalThis, seaContextKey);

    try {
      ensureGhShimScript(winStatePath);
      const launcherPath = getGhShimHostPath(winStatePath);
      expect(path.basename(launcherPath)).toBe('gh.cmd');
      expect(fs.readFileSync(launcherPath, 'utf8')).toBe(
        '@echo off\r\nsetlocal\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"C:\\Users\\100%%dev\\Lody ""Dev""\\lody.exe" "%~dp0gh" %*\r\n'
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
      ensureGhShimScript(winStatePath);
      expect(fs.readFileSync(launcherPath, 'utf8')).toBe(
        '@echo off\r\n"C:\\Lody\\node.exe" "%~dp0gh" %*\r\n'
      );

      Reflect.deleteProperty(globalThis, seaContextKey);
      vi.stubEnv('ELECTRON_RUN_AS_NODE', '');
      const versionsSpy = vi
        .spyOn(process, 'versions', 'get')
        .mockReturnValue({ ...process.versions, electron: '39.5.1' });
      ensureGhShimScript(winStatePath);
      expect(fs.readFileSync(launcherPath, 'utf8')).toBe(
        '@echo off\r\nsetlocal\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"C:\\Users\\100%%dev\\Lody ""Dev""\\lody.exe" "%~dp0gh" %*\r\n'
      );

      versionsSpy.mockRestore();
      ensureGhShimScript(winStatePath);
      expect(fs.readFileSync(launcherPath, 'utf8')).toBe(
        '@echo off\r\n"C:\\Users\\100%%dev\\Lody ""Dev""\\lody.exe" "%~dp0gh" %*\r\n'
      );
    } finally {
      Reflect.deleteProperty(globalThis, seaContextKey);
    }
  });

  it('strips ELECTRON_RUN_AS_NODE before spawning native gh in managed and local modes', async () => {
    const managed = harness({
      platform: 'win32',
      personal: true,
      env: { ELECTRON_RUN_AS_NODE: '1', electron_run_as_node: '1' },
    });
    expect(await managed.execute(['pr', 'list', '-R', 'owner/repo'])).toBe(0);
    expect(managed.launches.length).toBeGreaterThan(0);
    for (const launch of managed.launches) {
      expect(launch.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
      expect(launch.env.electron_run_as_node).toBeUndefined();
    }

    const local = harness({
      platform: 'win32',
      personal: true,
      env: { LODY_GITHUB_AUTH: 'local', ELECTRON_RUN_AS_NODE: '1', electron_run_as_node: '1' },
    });
    expect(await local.execute(['pr', 'list', '-R', 'owner/repo'])).toBe(0);
    expect(local.launches.length).toBeGreaterThan(0);
    for (const launch of local.launches) {
      expect(launch.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
      expect(launch.env.electron_run_as_node).toBeUndefined();
    }
  });
});
