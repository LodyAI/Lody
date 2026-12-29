import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import { ConvexError } from 'convex/values';
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  describeDaemonAutostart,
  registerDaemonAutostart,
  unregisterDaemonAutostart,
} from '@/commands/daemon-autostart';
import { DEFAULT_RUNTIME_ARTIFACTS_BASE_URL } from '@lody/platform';
import { commandShimLocation, installCommandShim, removeCommandShim } from './command-shim';
import {
  readDaemonServiceMode,
  recordPairedWorkspaceService,
} from '@/commands/daemon-service-mode';
import {
  COMMAND_SHIM_RECEIPT,
  UninstallStoppedError,
  uninstallLody,
  type DeregistrationResult,
  type UninstallHost,
  type UninstallPorts,
  type WorktreeState,
} from './managed-uninstall';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

const exists = (target: string) =>
  fs.access(target).then(
    () => true,
    () => false
  );

type Fixture = Awaited<ReturnType<typeof fixture>>;

/**
 * A disposable HOME with a complete managed installation. Every path a port touches is
 * checked against the fixture root before any disk I/O.
 */
async function fixture(
  options: {
    platform?: NodeJS.Platform;
    interactive?: boolean;
    answers?: Array<boolean | string>;
    host?: UninstallHost | null;
    deregister?: () => Promise<DeregistrationResult>;
    worktrees?: Record<string, WorktreeState>;
    product?: 'cloud' | 'local';
    signIn?: { token: string; userId: string };
  } = {}
) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lody-uninstall-')));
  roots.push(root);
  const inside = (target: string) => {
    const relative = path.relative(root, path.resolve(target));
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative))
      throw new Error(`Test touched a path outside its disposable HOME: ${target}`);
    return target;
  };
  const platform = options.platform ?? 'linux';
  const home = path.join(root, 'home');
  const dataDir = path.join(home, '.lody');
  const program = path.join(dataDir, 'daemon-managed');
  const service = path.join(program, 'service');
  const systemdDirectory = path.join(home, '.config', 'systemd', 'user');
  const env = { PATH: '/usr/bin', HOME: home, SHELL: '/bin/bash' };
  await fs.mkdir(path.join(program, 'nodes', 'a'.repeat(64)), { recursive: true });
  await fs.writeFile(service, '#!/bin/sh\n', { mode: 0o700 });
  await fs.writeFile(path.join(program, 'nodes', 'a'.repeat(64), 'node'), 'node');
  await fs.writeFile(path.join(home, '.profile'), '# mine\n');
  await fs.writeFile(
    path.join(dataDir, 'credentials.json'),
    JSON.stringify({
      version: 3,
      token: options.signIn?.token ?? 'lody_cli_machine-token',
      user: { id: options.signIn?.userId ?? 'user-1', email: 'owner@example.test' },
      machine: { machineId: 'machine-1', machineName: 'build-box' },
    })
  );
  await fs.writeFile(path.join(dataDir, 'broker.json'), '{}');
  await fs.writeFile(path.join(dataDir, 'broker-ws%201.json'), '{}');
  await fs.mkdir(path.join(dataDir, 'broker-ws%201.json.contexts'));
  await fs.writeFile(path.join(dataDir, 'broker-ws%201.json.contexts', 'session-token.json'), '{}');
  await fs.mkdir(path.join(dataDir, 'logs'), { recursive: true });
  await fs.writeFile(path.join(dataDir, 'logs', 'daemon.log'), 'log');
  recordPairedWorkspaceService(
    'acct/ws-encrypted',
    inside(path.join(dataDir, 'daemon-service.json'))
  );
  await fs.mkdir(path.join(dataDir, 'e2ee', 'f'.repeat(64), 'ws-encrypted', 'custody'), {
    recursive: true,
  });
  await fs.mkdir(path.join(dataDir, 'loro-repo', 'ws-1'), { recursive: true });
  const worktree = path.join(dataDir, 'repos', 'repo-a', 'worktrees', 'session-1');
  await fs.mkdir(worktree, { recursive: true });
  await fs.writeFile(path.join(worktree, '.git'), 'gitdir: elsewhere');
  const clean = path.join(dataDir, 'repos', 'repo-a', 'worktrees', 'session-2');
  await fs.mkdir(clean, { recursive: true });
  await fs.writeFile(path.join(clean, '.git'), 'gitdir: elsewhere');

  const commands: string[] = [];
  const run = async (command: string, args: readonly string[]) => {
    commands.push([command, ...args].join(' '));
  };
  const autostartTarget = {
    service,
    dataDir,
    platform,
    home,
    systemdDirectory,
    run,
    runText: async (command: string, args: readonly string[]) => {
      commands.push([command, ...args.slice(0, 2)].join(' '));
      return 'removed';
    },
  };
  if (platform !== 'win32') await registerDaemonAutostart(autostartTarget);
  if (platform !== 'win32') await installCommandShim(service, { env, home, platform });
  await fs.writeFile(
    path.join(program, COMMAND_SHIM_RECEIPT),
    JSON.stringify({ format: 1, pathModified: true })
  );
  commands.length = 0;

  const printed: string[] = [];
  const questions: string[] = [];
  const answers = [...(options.answers ?? [])];
  const events: string[] = [];
  let host =
    options.host === undefined ? { pid: 4242, mode: 'daemon', instanceId: 'i' } : options.host;
  const windowsPathRemovals: string[] = [];
  const ports: UninstallPorts = {
    platform,
    home,
    dataDir,
    product: options.product ?? 'cloud',
    interactive: options.interactive ?? true,
    print: (text) => printed.push(text),
    confirm: async (question) => {
      questions.push(question);
      const answer = answers.shift();
      if (typeof answer !== 'boolean') throw new Error(`Unexpected question: ${question}`);
      return answer;
    },
    ask: async (question) => {
      questions.push(question);
      const answer = answers.shift();
      if (typeof answer !== 'string') throw new Error(`Unexpected prompt: ${question}`);
      return answer;
    },
    inspectHost: async () => host,
    ownsDaemon: (candidate) => candidate.mode === 'daemon',
    stopDaemon: async () => {
      events.push('stop');
      host = null;
    },
    describeAutostart: () => describeDaemonAutostart(autostartTarget),
    removeAutostart: async () => {
      inside(systemdDirectory);
      return unregisterDaemonAutostart(autostartTarget);
    },
    removeShim: async (windowsPathAdded) => {
      if (platform === 'win32') {
        if (windowsPathAdded) windowsPathRemovals.push(path.join(home, '.local', 'bin'));
        return {
          shim: { path: 'lody.cmd', status: 'absent' },
          pathRemoved: windowsPathAdded ? ['user PATH'] : [],
          pathKept: null,
        };
      }
      inside(commandShimLocation({ env, home }).path);
      return removeCommandShim(
        {
          env,
          home: inside(home),
          platform,
          service,
          dataDir,
          defaultDataDir: true,
          windowsPathAdded,
        },
        { removeWindowsPath: async () => false }
      );
    },
    persistMachineId: (machineId) => {
      events.push(`persist:${machineId}`);
      writeFileSync(inside(path.join(dataDir, 'machine-id')), machineId);
    },
    deregister: async (credential) => {
      events.push(
        `deregister:${credential.machineId}:${credential.token}:credentials-present=${await exists(path.join(dataDir, 'credentials.json'))}`
      );
      return options.deregister
        ? options.deregister()
        : { status: 'removed', detail: 'removed from your Lody account' };
    },
    inspectWorktree: async (directory) =>
      options.worktrees?.[path.basename(inside(directory))] ?? { dirty: false, unpushedCommits: 0 },
    removeProgram: async (directory) => {
      await fs.rm(inside(directory), { recursive: true, force: true });
      return platform === 'win32' ? 'after-exit' : 'removed';
    },
  };
  return {
    root,
    home,
    dataDir,
    program,
    systemdDirectory,
    ports,
    printed,
    questions,
    commands,
    events,
    windowsPathRemovals,
    output: () => printed.join('\n'),
  };
}

async function untouched(f: Fixture) {
  expect(await exists(f.program)).toBe(true);
  expect(await exists(path.join(f.dataDir, 'credentials.json'))).toBe(true);
  expect(await exists(path.join(f.home, '.local', 'bin', 'lody'))).toBe(true);
  expect(f.events).toEqual([]);
  expect(f.commands).toEqual([]);
}

it('default uninstall stops the daemon, removes the program, systemd unit, command, PATH lines and credentials, and keeps data', async () => {
  const f = await fixture({ answers: [true, false] });
  const unit = path.join(f.systemdDirectory, (await fs.readdir(f.systemdDirectory))[0] ?? '');

  const report = await uninstallLody({}, f.ports);

  expect(f.questions).toEqual([
    'Uninstall Lody from this machine?',
    'Also remove “build-box” from your Lody account (revoke its credentials and remove it from the machine list)? This contacts Lody.',
  ]);
  expect(f.events).toEqual(['stop', 'persist:machine-1']);
  expect(f.commands).toEqual([
    `systemctl --user disable --now ${path.basename(unit)}`,
    'systemctl --user daemon-reload',
  ]);
  expect(await exists(unit)).toBe(false);
  expect(await exists(f.program)).toBe(false);
  expect(await exists(path.join(f.home, '.local', 'bin', 'lody'))).toBe(false);
  expect(await fs.readFile(path.join(f.home, '.profile'), 'utf8')).toBe('# mine\n');
  for (const file of [
    'credentials.json',
    'broker.json',
    'broker-ws%201.json',
    'broker-ws%201.json.contexts',
  ])
    expect(await exists(path.join(f.dataDir, file))).toBe(false);
  for (const kept of [
    'logs/daemon.log',
    'e2ee',
    'loro-repo/ws-1',
    'repos/repo-a/worktrees/session-1',
  ])
    expect(await exists(path.join(f.dataDir, kept))).toBe(true);
  expect(await fs.readFile(path.join(f.dataDir, 'machine-id'), 'utf8')).toBe('machine-1');
  expect(readDaemonServiceMode(path.join(f.dataDir, 'daemon-service.json'))).toEqual({
    version: 1,
    pairedWorkspaces: ['acct/ws-encrypted'],
  });
  expect(report).toMatchObject({ account: 'not-requested', purged: false });
  const output = f.output();
  expect(output).toContain(`Program: ${f.program}`);
  expect(output).toContain(`Credentials: ${path.join(f.dataDir, 'credentials.json')}`);
  expect(output).toContain(`logs: ${path.join(f.dataDir, 'logs')}`);
  expect(output).toContain(
    `the paired encrypted workspace a reinstall resumes serving (delete it to run the account daemon instead): ${path.join(f.dataDir, 'daemon-service.json')}`
  );
  expect(output).toContain(`Git repositories and Lody worktrees: ${path.join(f.dataDir, 'repos')}`);
  expect(output).toContain(
    `curl -fsSL '${DEFAULT_RUNTIME_ARTIFACTS_BASE_URL}/install.sh' | sh -s -- --uninstall --purge`
  );
});

it('removes a launchd agent it registered but preserves a changed plist', async () => {
  const f = await fixture({ platform: 'darwin', answers: [true, false] });
  const agents = path.join(f.home, 'Library', 'LaunchAgents');
  const plist = path.join(agents, (await fs.readdir(agents))[0] ?? '');

  await uninstallLody({}, f.ports);
  expect(await exists(plist)).toBe(false);
  expect(f.commands[0]).toMatch(/^launchctl bootout gui\/\d+\/ai\.lody\.lody-daemon-[0-9a-f]{12}$/);

  const g = await fixture({ platform: 'darwin', answers: [true, false] });
  const changed = path.join(
    g.home,
    'Library',
    'LaunchAgents',
    (await fs.readdir(path.join(g.home, 'Library', 'LaunchAgents')))[0] ?? ''
  );
  await fs.appendFile(changed, '<!-- edited -->\n');
  await uninstallLody({}, g.ports);
  expect(await exists(changed)).toBe(true);
  expect(g.commands).toEqual([]);
  expect(g.output()).toContain('left in place: it was changed after installation');
});

it('removes the Windows scheduled task and the user PATH entry the installer recorded', async () => {
  const f = await fixture({ platform: 'win32', answers: [true, false] });

  await uninstallLody({}, f.ports);

  expect(f.commands).toHaveLength(1);
  expect(f.commands[0]).toMatch(/powershell\.exe -NoProfile -NonInteractive$/);
  expect(f.output()).toContain('Autostart: Windows scheduled task lody-daemon-');
  expect(f.output()).toContain('(deleted when this command exits)');
  expect(f.windowsPathRemovals).toEqual([path.join(f.home, '.local', 'bin')]);
  expect(f.output()).toContain('PATH lines added by the installer: user PATH');
});

it('removes the machine from the account only with consent, before its credential is deleted', async () => {
  const f = await fixture({ answers: [true, true] });

  const report = await uninstallLody({}, f.ports);

  expect(report.account).toBe('removed');
  expect(f.events).toEqual([
    'stop',
    'deregister:machine-1:lody_cli_machine-token:credentials-present=true',
    'persist:machine-1',
  ]);
  expect(f.output()).toContain('Account: removed from your Lody account');
  expect(await exists(path.join(f.dataDir, 'credentials.json'))).toBe(false);
});

it('a failed account removal still uninstalls locally and explains the failure', async () => {
  const cases: Array<[unknown, string]> = [
    [
      new Error('fetch failed: ENOTFOUND'),
      'Account: Could not reach Lody (fetch failed: ENOTFOUND); this machine is still listed in your Lody account. Remove it in the Lody app: Settings → Machines',
    ],
    [
      new Error('[CONVEX M(machines:deregisterMachineFromCliToken)] [Request ID: 1] Server Error'),
      "Account: Lody no longer accepts this machine's credentials (already revoked in the app?). Remove it in Settings → Machines if it is still listed.",
    ],
    [
      new ConvexError({ code: 'rate_limited', retryAfterSeconds: 41.2 }),
      'Account: Lody is limiting machine removals right now; try again in 42 s.',
    ],
  ];
  for (const [error, expected] of cases) {
    const f = await fixture({ answers: [true, true], deregister: () => Promise.reject(error) });

    const report = await uninstallLody({}, f.ports);

    expect(report.account).toBe('failed');
    expect(f.events).toEqual([
      'stop',
      'deregister:machine-1:lody_cli_machine-token:credentials-present=true',
      'persist:machine-1',
    ]);
    expect(await exists(f.program)).toBe(false);
    expect(await exists(path.join(f.dataDir, 'credentials.json'))).toBe(false);
    expect(f.output()).toContain(expected);
  }
});

it('never offers account removal for a sign-in key the backend always refuses', async () => {
  for (const [signIn, kind] of [
    [{ token: 'lody_token_manual', userId: 'user-1' }, 'a manually created API key'],
    [{ token: 'lody_svc_workspace', userId: 'user-1' }, 'a workspace service key'],
    [{ token: 'lody_cli_cloud', userId: 'svc_ws_ws-1' }, 'a Cloud Machine key'],
  ] as const) {
    const asked = await fixture({ answers: [true], signIn });
    expect((await uninstallLody({}, asked.ports)).account).toBe('unsupported');
    expect(asked.questions).toEqual(['Uninstall Lody from this machine?']);
    expect(asked.output()).toContain(
      `Account: this machine signs in with ${kind}, which cannot remove the machine from your account. Remove it in the Lody app: Settings → Machines`
    );

    const scripted = await fixture({ interactive: false, signIn });
    await uninstallLody({ yes: true, removeFromAccount: true }, scripted.ports);
    expect(scripted.events.some((event) => event.startsWith('deregister'))).toBe(false);
    expect(await exists(path.join(scripted.dataDir, 'credentials.json'))).toBe(false);
  }
});

it('without a terminal: requires --yes, never asks, and deregisters only with --remove-from-account', async () => {
  const refused = await fixture({ interactive: false });
  await expect(uninstallLody({}, refused.ports)).rejects.toThrow(
    'Rerun with --yes to uninstall without a terminal. Nothing was changed.'
  );
  await untouched(refused);

  const quiet = await fixture({ interactive: false });
  expect((await uninstallLody({ yes: true }, quiet.ports)).account).toBe('not-requested');
  expect(quiet.questions).toEqual([]);
  expect(quiet.events.some((event) => event.startsWith('deregister'))).toBe(false);

  const explicit = await fixture({ interactive: false });
  expect(
    (await uninstallLody({ yes: true, removeFromAccount: true }, explicit.ports)).account
  ).toBe('removed');
  expect(explicit.questions).toEqual([]);
});

it('--purge is refused without a terminal, even with --yes', async () => {
  const f = await fixture({ interactive: false });
  await expect(uninstallLody({ purge: true, yes: true }, f.ports)).rejects.toThrow(
    '--purge deletes data and needs confirmation in an interactive terminal. Nothing was changed.'
  );
  await untouched(f);
  expect(await exists(path.join(f.dataDir, 'logs', 'daemon.log'))).toBe(true);
});

it('--purge lists what will be lost and needs every confirmation, including typing delete', async () => {
  const worktrees = { 'session-1': { dirty: true, unpushedCommits: 2 } };
  const cancelled = await fixture({ answers: [true, true, 'yes'], worktrees });
  await expect(uninstallLody({ purge: true, keepAccount: true }, cancelled.ports)).rejects.toThrow(
    'Cancelled. Nothing was changed.'
  );
  await untouched(cancelled);
  const listing = cancelled.output();
  expect(listing).toContain(
    `${path.join(cancelled.dataDir, 'repos', 'repo-a', 'worktrees', 'session-1')} (uncommitted changes, 2 unpushed commits)`
  );
  expect(listing).not.toContain('session-2 (');
  expect(listing).toContain(
    'This machine’s end-to-end-encryption keys for 1 encrypted workspace(s) (ws-encrypted). It will no longer be able to decrypt them and must be paired again.'
  );
  expect(cancelled.questions).toEqual([
    `Permanently delete ${cancelled.dataDir}? This cannot be undone.`,
    '1 worktree(s) listed above contain work that is not saved anywhere else. Delete them anyway?',
    'Type "delete" to permanently delete all Lody data on this machine: ',
  ]);

  const declined = await fixture({ answers: [true, false], worktrees });
  await expect(uninstallLody({ purge: true, keepAccount: true }, declined.ports)).rejects.toThrow(
    'Cancelled. Nothing was changed.'
  );
  await untouched(declined);

  const confirmed = await fixture({ answers: [true, true, 'delete'], worktrees });
  const report = await uninstallLody({ purge: true, keepAccount: true }, confirmed.ports);
  expect(report.purged).toBe(true);
  expect(await exists(confirmed.dataDir)).toBe(false);
  expect(await exists(path.join(confirmed.home, '.profile'))).toBe(true);
});

it('refuses while another Lody Host uses this machine’s credentials, and never purges home', async () => {
  const f = await fixture({ host: { pid: 99, mode: 'electron', instanceId: 'x' } });
  await expect(uninstallLody({}, f.ports)).rejects.toThrow(
    'The Lody desktop app is running (PID 99) and uses this machine’s credentials. Quit it, then rerun uninstall. Nothing was changed.'
  );
  await untouched(f);

  const g = await fixture();
  await expect(
    uninstallLody({ purge: true }, { ...g.ports, dataDir: g.home })
  ).rejects.toBeInstanceOf(UninstallStoppedError);
  await untouched(g);
});

it('a failure part-way keeps the lody command so uninstall can be retried', async () => {
  const f = await fixture({ answers: [true, false, true, false] });
  const failing = {
    ...f.ports,
    removeProgram: () => Promise.reject(new Error('EBUSY: resource busy')),
  };
  await expect(uninstallLody({}, failing)).rejects.toThrow('EBUSY');
  expect(await exists(path.join(f.home, '.local', 'bin', 'lody'))).toBe(true);
  expect(await exists(path.join(f.dataDir, 'credentials.json'))).toBe(false);
  expect(await exists(path.join(f.dataDir, 'broker-ws%201.json.contexts'))).toBe(false);

  await uninstallLody({}, f.ports);
  expect(await exists(path.join(f.home, '.local', 'bin', 'lody'))).toBe(false);
  expect(await exists(f.program)).toBe(false);
});

it.skipIf(process.platform === 'win32')(
  'leaves a symlinked credential entry and its target alone',
  async () => {
    const f = await fixture({ answers: [true, false] });
    const target = path.join(f.root, 'elsewhere');
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, 'keep.json'), '{}');
    await fs.symlink(target, path.join(f.dataDir, 'broker-linked.json.contexts'));

    await uninstallLody({}, f.ports);

    expect(await exists(path.join(target, 'keep.json'))).toBe(true);
    expect(await exists(path.join(f.dataDir, 'broker-linked.json.contexts'))).toBe(true);
    expect(f.output()).toContain('broker-linked.json.contexts (not a regular file; left in place)');
  }
);
