/**
 * Test support for the process layer (`./process`): an in-memory OS process
 * table. Import it only from tests.
 */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess, SpawnOptions } from 'node:child_process';

import {
  spawnIpcChild,
  type NodeProcessApi,
  type WindowsJobHandle,
  type WindowsJobOwner,
} from './process';

type FakeProcess = {
  pid: number;
  pgid: number;
  alive: boolean;
  /** Exited but not yet reaped by its parent. */
  zombie?: boolean;
  ignores: Set<NodeJS.Signals>;
  child?: FakeChildProcess;
};

export type DeliveredSignal = { target: number; signal: NodeJS.Signals };

/** One fake kill-on-close Job Object attached to a Windows root. */
export type FakeWindowsJobRecord = {
  readonly rootPid: number;
  terminated: boolean;
  closed: boolean;
  activeQueries: number;
};

/**
 * A spawned child as the process layer sees it: lifecycle events, stdio, and
 * the exit fields Node sets before emitting `exit`.
 */
export class FakeChildProcess extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();

  readonly pid: number | undefined;
  private readonly table: FakeProcessTable;

  // Plain fields, not parameter properties: Electron's `node --test` runs this
  // file with type stripping, which rejects parameter properties.
  constructor(pid: number | undefined, table: FakeProcessTable) {
    super();
    this.pid = pid;
    this.table = table;
  }

  connected = false;
  disconnect() {
    if (!this.connected) return;
    this.connected = false;
    this.emit('disconnect');
  }

  readonly sent: unknown[] = [];
  send(message: unknown, done: (error: Error | null) => void) {
    if (!this.connected || this.exitCode !== null || this.signalCode !== null)
      return done(new Error('IPC closed'));
    this.sent.push(message);
    done(null);
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.pid === undefined) return false;
    try {
      this.table.kill(this.pid, signal);
      return true;
    } catch {
      return false;
    }
  }

  asChildProcess(): ChildProcess {
    return this as unknown as ChildProcess;
  }
}

const missingProcess = (): Error & { code: string } =>
  Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });

const notPermitted = (): Error & { code: string } =>
  Object.assign(new Error('kill EPERM'), { code: 'EPERM' });

/**
 * An in-memory OS process table with POSIX process-group semantics. Signals
 * reach every live member of a group, members may ignore SIGTERM, and a group
 * outlives its leader for as long as any member lives, which is exactly the
 * orphaned-descendant case the process layer must handle.
 */
export class FakeProcessTable {
  readonly delivered: DeliveredSignal[] = [];
  /** Signals the table refused with EPERM. */
  readonly refused: DeliveredSignal[] = [];
  readonly spawned: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> = [];
  private readonly processes = new Map<number, FakeProcess>();
  private nextPid = 1000;
  private readonly spawnQueue: Array<{ ignores?: NodeJS.Signals[]; failWith?: Error }> = [];

  readonly api: NodeProcessApi;

  readonly platform: NodeJS.Platform;

  /** Fake kill-on-close jobs attached through `api.windowsJob`. */
  readonly windowsJobs: FakeWindowsJobRecord[] = [];
  /** When set, the next (and every) job attach throws this error. */
  windowsJobAttachError: Error | undefined;
  /** When set, every job termination throws this error. */
  windowsJobTerminateError: Error | undefined;
  /** When set, every job active-count query throws this error. */
  windowsJobActiveError: Error | undefined;

  private readonly windowsJobOwner: WindowsJobOwner = {
    attach: (pid) => this.attachWindowsJob(pid),
  };

  constructor(platform: NodeJS.Platform = 'linux', options: { windowsJob?: boolean } = {}) {
    this.platform = platform;
    this.api = {
      platform,
      spawnIpcChild,
      spawn: (command, args, options) => this.spawn(command, args, options),
      spawnSync: () => {
        throw new Error('FakeProcessTable does not model synchronous spawns');
      },
      kill: (target, signal) => this.kill(target, signal),
      listProcessGroup: (pgid) =>
        this.processGroupsListable
          ? Array.from(this.processes.values())
              .filter((p) => p.pgid === pgid && (p.alive || p.zombie === true))
              .map((p) => ({ pid: p.pid, zombie: !p.alive }))
          : null,
      ...(options.windowsJob === true ? { windowsJob: this.windowsJobOwner } : {}),
    };
  }

  private attachWindowsJob(pid: number): WindowsJobHandle | undefined {
    if (this.windowsJobAttachError) throw this.windowsJobAttachError;
    const root = this.processes.get(pid);
    if (!root?.alive) return undefined;
    const record: FakeWindowsJobRecord = {
      rootPid: pid,
      terminated: false,
      closed: false,
      activeQueries: 0,
    };
    this.windowsJobs.push(record);
    return {
      activeProcesses: () => {
        if (this.windowsJobActiveError) throw this.windowsJobActiveError;
        record.activeQueries += 1;
        return Array.from(this.processes.values()).filter((p) => p.alive && p.pgid === pid)
          .length;
      },
      terminate: () => {
        record.terminated = true;
        if (this.windowsJobTerminateError) throw this.windowsJobTerminateError;
        for (const member of Array.from(this.processes.values())) {
          if (member.alive && member.pgid === pid) this.terminate(member, 'SIGKILL', null);
        }
      },
      close: () => {
        record.closed = true;
      },
    };
  }

  /** When false, the host cannot enumerate a group's members (no `/proc`, no `ps`). */
  processGroupsListable = true;

  private spawn(command: string, args: readonly string[], options: SpawnOptions): ChildProcess {
    this.spawned.push({ command, args, options });
    if (command === 'taskkill') {
      return this.runTaskkill(args);
    }
    const shape = this.spawnQueue.shift() ?? {};
    if (shape.failWith) {
      const child = new FakeChildProcess(undefined, this);
      const error = shape.failWith;
      queueMicrotask(() => child.emit('error', error));
      return child.asChildProcess();
    }
    const pid = this.nextPid++;
    const child = new FakeChildProcess(pid, this);
    child.connected = Array.isArray(options.stdio) && options.stdio.includes('ipc');
    this.processes.set(pid, {
      pid,
      // A Windows tree is rooted at its first process whether or not it is detached.
      pgid: options.detached || this.platform === 'win32' ? pid : 1,
      alive: true,
      ignores: new Set(shape.ignores ?? []),
      child,
    });
    return child.asChildProcess();
  }

  /** When set, `taskkill` never finishes, like a wedged Windows service call. */
  taskkillHangs = false;

  /**
   * `taskkill /PID <root> /T [/F]` over the tree rooted at `<root>`. Without
   * `/F` a member that ignores SIGTERM survives (a windowless process that can
   * only be terminated forcefully). Two graceful statuses were measured on
   * Windows 11: 255 for a refusing root with no live descendant, and 128, the
   * same as for an unknown root, when a descendant refuses, which also leaves
   * the root running ("one or more child processes of this process were still
   * running"). A refusing root whose descendants complied is modelled as 255.
   */
  private runTaskkill(args: readonly string[]): ChildProcess {
    const child = new FakeChildProcess(this.nextPid++, this);
    if (this.taskkillHangs) return child.asChildProcess();
    const root = Number(args[args.indexOf('/PID') + 1]);
    const force = args.includes('/F');
    const members = Array.from(this.processes.values()).filter((p) => p.alive && p.pgid === root);
    let code = 0;
    if (members.length === 0) {
      code = 128;
    } else {
      const signal: NodeJS.Signals = force ? 'SIGKILL' : 'SIGTERM';
      this.delivered.push({ target: root, signal });
      const descendantSurvives = members.some((m) => m.pid !== root && m.ignores.has(signal));
      for (const member of members) {
        if (member.ignores.has(signal)) code = descendantSurvives ? 128 : 255;
        else if (member.pid === root && descendantSurvives) code = 128;
        else this.terminate(member, signal, null);
      }
    }
    queueMicrotask(() => child.emit('close', code, null));
    return child.asChildProcess();
  }

  /** Shape the next `spawn`: a leader that ignores signals, or an async spawn error. */
  queueSpawn(options: { ignores?: NodeJS.Signals[]; failWith?: Error }): void {
    this.spawnQueue.push(options);
  }

  /** A descendant in the leader's group, like a tool process under an ACP agent. */
  addDescendant(leaderPid: number, options: { ignores?: NodeJS.Signals[] } = {}): number {
    const leader = this.processes.get(leaderPid);
    if (!leader) throw new Error(`No process ${leaderPid}`);
    const pid = this.nextPid++;
    this.processes.set(pid, {
      pid,
      pgid: leader.pgid,
      alive: true,
      ignores: new Set(options.ignores ?? []),
    });
    return pid;
  }

  /** The leader exits on its own, leaving the rest of its group running. */
  exitOnItsOwn(pid: number, code = 0): void {
    const process = this.processes.get(pid);
    if (!process?.alive) return;
    this.terminate(process, null, code);
  }

  /**
   * The process exits but its parent has not reaped it yet. Like macOS,
   * signalling a group whose only member is such a zombie fails with EPERM
   * until `reap`. A descendant left here models an orphan nobody reaps.
   */
  exitUnreaped(pid: number): void {
    const process = this.processes.get(pid);
    if (!process?.alive) return;
    process.alive = false;
    process.zombie = true;
  }

  /** Node reaps an `exitUnreaped` child: it leaves the table and reports its exit. */
  reap(pid: number, code = 0): void {
    const process = this.processes.get(pid);
    if (!process?.zombie) return;
    process.zombie = false;
    this.terminate(process, null, code);
  }

  childOf(pid: number): FakeChildProcess | undefined {
    return this.processes.get(pid)?.child;
  }

  isAlive(pid: number): boolean {
    return this.processes.get(pid)?.alive === true;
  }

  kill(target: number, signal: NodeJS.Signals | 0): void {
    const members =
      target < 0
        ? Array.from(this.processes.values()).filter((p) => p.alive && p.pgid === -target)
        : [this.processes.get(target)].filter((p): p is FakeProcess => p?.alive === true);
    if (members.length === 0) {
      const zombie = Array.from(this.processes.values()).some(
        (p) => p.zombie === true && (target < 0 ? p.pgid === -target : p.pid === target)
      );
      if (zombie && target < 0) {
        if (signal !== 0) this.refused.push({ target, signal });
        throw notPermitted();
      }
      if (zombie) return;
      throw missingProcess();
    }
    if (signal === 0) return;
    this.delivered.push({ target, signal });
    for (const member of members) {
      if (!member.ignores.has(signal)) {
        this.terminate(member, signal, null);
      }
    }
  }

  private terminate(process: FakeProcess, signal: NodeJS.Signals | null, code: number | null) {
    process.alive = false;
    const child = process.child;
    if (!child) return;
    child.exitCode = code;
    child.signalCode = signal;
    queueMicrotask(() => {
      child.disconnect();
      child.stdout.end();
      child.stderr.end();
      child.emit('exit', code, signal);
      child.emit('close', code, signal);
    });
  }
}
