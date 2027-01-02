/**
 * The process layer shared by the CLI, the desktop main process and the CLI
 * supervisor: the one place that starts, awaits and signals OS processes.
 *
 * Kept as a single module with no relative imports so Node's own ESM loader
 * (`node --test --experimental-strip-types` in apps/electron) can load it.
 * Rules: apps/cli/src/platform/AGENTS.md; guard: scripts/check-cli-process-boundary.mjs.
 */
import {
  spawn as nodeSpawn,
  spawnSync as nodeSpawnSync,
  type ChildProcess,
  type SpawnOptions,
  type SpawnSyncOptions,
  type SpawnSyncReturns,
} from 'node:child_process';
import { accessSync, constants, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import spawn from 'cross-spawn';
import * as NodeStream from '@effect/platform-node-shared/NodeStream';
import * as NodeSink from '@effect/platform-node-shared/NodeSink';
import { ChildProcess as Command, ChildProcessSpawner } from 'effect/process';
import {
  Cause,
  Clock,
  Context,
  Data,
  Deferred,
  Duration,
  Effect,
  Result,
  Exit,
  Fiber,
  Layer,
  Queue,
  References,
  Ref,
  Option,
  Scope,
  Sink,
  Stream,
  PlatformError,
} from 'effect';

const formatErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// ---- node-process ---------------------------------------------

/**
 * A kill-on-close Windows Job Object owned by one spawned tree. Calls are
 * synchronous because they run inside the synchronous spawn/exit boundary.
 */
export interface WindowsJobHandle {
  /** Live processes the OS still accounts to the job. 0 proves it is empty. */
  readonly activeProcesses: () => number;
  /** Force every process in the job to exit. */
  readonly terminate: () => void;
  /** Release the job handle after the tree is proven gone. */
  readonly close: () => void;
}

/**
 * Creates kill-on-close Job Objects for Windows process trees. `attach`
 * assigns a freshly spawned root; it returns `undefined` when that root has
 * already exited, and throws when the OS refuses ownership while it is live.
 */
export interface WindowsJobOwner {
  readonly attach: (pid: number) => WindowsJobHandle | undefined;
}

/**
 * The only door from the process layer to the operating system.
 *
 * Everything above it describes process work as Effects; this service performs
 * it. Tests replace it with an in-memory process table, so no test needs a real
 * child, a real signal, or the host platform.
 */
export interface NodeProcessApi {
  readonly spawnIpcChild: typeof spawnIpcChild;
  readonly platform: NodeJS.Platform;
  /** Application-owned observation; never grants signal authority by itself. */
  readonly observeTree?: (tree: ProcessTree) => void;
  /** Synchronous like `child_process.spawn`: async failures arrive as `error`. */
  readonly spawn: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  /**
   * Blocks the event loop until the child exits. Only for callers that are
   * synchronous by contract and bounded by a timeout.
   */
  readonly spawnSync: (
    command: string,
    args: readonly string[],
    options: SpawnSyncOptions
  ) => SpawnSyncReturns<Buffer>;
  /** `process.kill` semantics: throws `ESRCH` when no process matches. */
  readonly kill: (pid: number, signal: NodeJS.Signals | 0) => void;
  /**
   * Every member of POSIX process group `pgid`, or `null` when the host cannot
   * enumerate them. Scans the whole process table, so it is for the rare
   * check after a bounded wait, never for a polling loop.
   */
  readonly listProcessGroup?: (
    pgid: number,
    signal?: AbortSignal
  ) => readonly ProcessGroupMember[] | null | Promise<readonly ProcessGroupMember[] | null>;
  /** Optional `/proc` reader override for deterministic Linux process-table tests. */
  readonly readProcFile?: (filePath: string) => string | null;
  /**
   * Windows only: kill-on-close Job Object ownership for spawned trees. The
   * CLI composes it from the native binding; absent means the bounded
   * `taskkill` tree remains the only termination path.
   */
  readonly windowsJob?: WindowsJobOwner;
}

export interface ProcessGroupMember {
  readonly pid: number;
  /** Exited and waiting to be reaped: it holds no resources and no signal ends it. */
  readonly zombie: boolean;
}

export class NodeProcess extends Context.Service<NodeProcess, NodeProcessApi>()(
  'lody/NodeProcess'
) {}

const WINDOWS_DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

/** Windows environment keys are case-insensitive; a plain `env` object is not. */
const windowsEnvValue = (env: NodeJS.ProcessEnv, key: string): string | undefined =>
  Object.entries(env).find(([name]) => name.toUpperCase() === key)?.[1];

/**
 * Where Windows would run `command` from, never from the working directory.
 *
 * `cross-spawn` alone searches the working directory first and accepts every
 * PATHEXT extension there, so a git call inside a cloned repository would run
 * a `git.cmd` committed to it. A bare name resolves through the absolute PATH
 * entries only; a path resolves against `cwd`. `null`: nothing matched.
 */
export const resolveWindowsCommand = (
  command: string,
  options: { readonly cwd?: string; readonly env: NodeJS.ProcessEnv },
  isFile: (filePath: string) => boolean
): string | null => {
  const extensions = (windowsEnvValue(options.env, 'PATHEXT') ?? WINDOWS_DEFAULT_PATHEXT)
    .split(';')
    .filter(Boolean);
  const candidates = (base: string) => [
    // Only a name that already carries an extension may match as written.
    ...(path.win32.extname(base) === '' ? [] : [base]),
    ...extensions.map((extension) => `${base}${extension}`),
  ];
  if (/[\\/]/u.test(command)) {
    const base = path.win32.resolve(options.cwd ?? process.cwd(), command);
    return candidates(base).find(isFile) ?? null;
  }
  for (const entry of (windowsEnvValue(options.env, 'PATH') ?? '').split(';')) {
    const directory = entry.trim().replace(/^"(.*)"$/u, '$1');
    if (!path.win32.isAbsolute(directory)) continue;
    const found = candidates(path.win32.join(directory, command)).find(isFile);
    if (found) return found;
  }
  return null;
};

const isFile = (filePath: string): boolean => {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
};

const isPosixExecutableFile = (filePath: string): boolean => {
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * Resolves a bare command name (no path separators) to an absolute executable
 * path through absolute `PATH` entries only, never searching the working
 * directory or relative `PATH` entries.
 */
export const resolveCommandFromPath = (
  command: string,
  options?: {
    readonly env?: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
    /** Optional executable check override for deterministic tests. */
    readonly isExecutable?: (filePath: string) => boolean;
  }
): string | null => {
  const trimmed = command.trim();
  if (!trimmed || trimmed.includes('\0') || /[\\/]/u.test(trimmed)) return null;
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  if (platform === 'win32') {
    return resolveWindowsCommand(trimmed, { env }, options?.isExecutable ?? isFile);
  }
  const checkExecutable = options?.isExecutable ?? isPosixExecutableFile;
  for (const entry of (env.PATH ?? '').split(':')) {
    const directory = entry.trim();
    if (!directory || !path.posix.isAbsolute(directory)) continue;
    const candidate = path.posix.join(directory, trimmed);
    if (checkExecutable(candidate)) return candidate;
  }
  return null;
};

/**
 * The command `cross-spawn` should run on Windows, or `null` when Node's own
 * spawn should report it missing. A shell spawn is a command line, not a path.
 */
const windowsSpawnTarget = (
  command: string,
  options: {
    readonly cwd?: string | URL;
    readonly env?: NodeJS.ProcessEnv;
    readonly shell?: unknown;
  }
): string | null => {
  if (options.shell) return command;
  const cwd = options.cwd instanceof URL ? fileURLToPath(options.cwd) : options.cwd;
  return resolveWindowsCommand(command, { cwd, env: options.env ?? process.env }, isFile);
};

/** Linux: `/proc/<pid>/stat` is `pid (comm) state ppid pgrp ...`; comm may contain spaces. */
const listLinuxProcessGroup = (pgid: number): readonly ProcessGroupMember[] | null => {
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return null;
  }
  const members: ProcessGroupMember[] = [];
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
    } catch {
      // Exited and reaped since the directory was listed.
      continue;
    }
    const [state, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (Number(group) !== pgid) continue;
    members.push({ pid: Number(entry), zombie: state === 'Z' || state === 'X' });
  }
  return members;
};

const PS_PROCESS_GROUP_TIMEOUT_MS = 2_000;
const PS_PROCESS_GROUP_MAX_STDOUT_BYTES = 4 * 1024 * 1024;

/** Other POSIX hosts (macOS): one async bounded `ps` over every process without blocking the event loop. */
const listPsProcessGroup = (
  pgid: number,
  signal?: AbortSignal
): Promise<readonly ProcessGroupMember[] | null> => {
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    let child: ChildProcess;
    try {
      child = spawn('ps', ['-axo', 'pid=,pgid=,stat='], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      resolve(null);
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;

    const killChild = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already exited or inaccessible.
      }
    };

    const finish = (value: readonly ProcessGroupMember[] | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };

    const onAbort = () => {
      killChild();
      finish(null);
    };

    const timer = setTimeout(() => {
      killChild();
      finish(null);
    }, PS_PROCESS_GROUP_TIMEOUT_MS);
    timer.unref?.();

    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > PS_PROCESS_GROUP_MAX_STDOUT_BYTES) {
        killChild();
        finish(null);
        return;
      }
      chunks.push(chunk);
    });

    child.once('error', () => {
      finish(null);
    });

    child.once('close', (code, exitSignal) => {
      if (settled) return;
      if (code !== 0 || exitSignal !== null) {
        finish(null);
        return;
      }
      const stdout = Buffer.concat(chunks).toString('utf8');
      const members: ProcessGroupMember[] = [];
      for (const line of stdout.split('\n')) {
        const [pid, group, state] = line.trim().split(/\s+/u);
        if (!pid || !state || Number(group) !== pgid) continue;
        members.push({ pid: Number(pid), zombie: state.startsWith('Z') });
      }
      finish(members);
    });
  });
};

export const nodeProcessLive: NodeProcessApi = {
  spawnIpcChild: (spec) => spawnIpcChild(spec),
  platform: process.platform,
  spawn: (command, args, options) => {
    if (process.platform !== 'win32') return spawn(command, [...args], options);
    const target = windowsSpawnTarget(command, options);
    // Unresolvable: Node reports ENOENT, which callers classify; cross-spawn
    // would start cmd.exe for it and report a plain exit 1 instead.
    return target === null
      ? nodeSpawn(command, [...args], options)
      : spawn(target, [...args], options);
  },
  spawnSync: (command, args, options) => {
    const syncOptions = { ...options, encoding: 'buffer' as const };
    if (process.platform !== 'win32') return spawn.sync(command, [...args], syncOptions);
    const target = windowsSpawnTarget(command, options);
    return target === null
      ? nodeSpawnSync(command, [...args], syncOptions)
      : spawn.sync(target, [...args], syncOptions);
  },
  kill: (pid, signal) => {
    process.kill(pid, signal);
  },
  listProcessGroup: (pgid, signal) => {
    if (process.platform === 'win32') return null;
    return process.platform === 'linux'
      ? listLinuxProcessGroup(pgid)
      : listPsProcessGroup(pgid, signal);
  },
};

export const NodeProcessLive = Layer.succeed(NodeProcess, nodeProcessLive);

// ---- windows-job -----------------------------------------------

type KoffiCall = (...args: readonly unknown[]) => unknown;

interface KoffiLibrary {
  func(definition: string): KoffiCall;
}

interface KoffiTypeObject {
  readonly size: number;
}

interface KoffiModule {
  readonly load: (library: string) => KoffiLibrary;
  readonly struct: (name: string, fields: Record<string, unknown>) => KoffiTypeObject;
  readonly pointer: (name: string, ref: unknown) => unknown;
  readonly opaque: () => unknown;
}

const parseKoffi = (loaded: unknown): KoffiModule => {
  if (!loaded || typeof loaded !== 'object') throw new Error('koffi module is unavailable');
  const candidate = loaded as Record<string, unknown>;
  if (
    typeof candidate.load !== 'function' ||
    typeof candidate.struct !== 'function' ||
    typeof candidate.pointer !== 'function' ||
    typeof candidate.opaque !== 'function'
  ) {
    throw new Error('koffi module is missing expected FFI helpers');
  }
  return candidate as unknown as KoffiModule;
};

const defaultLoadKoffi = (): unknown => {
  const loadModule = createRequire(import.meta.url) as (id: string) => unknown;
  return loadModule('koffi');
};

const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION = 1;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;
const SYNCHRONIZE = 0x00100000;
const WAIT_OBJECT_0 = 0;
const WAIT_TIMEOUT = 0x102;

const succeeded = (value: unknown): boolean =>
  typeof value === 'number' ? value !== 0 : value === true;

const jobHandleValue = (value: unknown): bigint | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw new Error('Windows Job Object call returned an invalid handle');
};

interface Kernel32JobApi {
  readonly extendedLimitSize: number;
  readonly createJobObject: () => bigint | null;
  readonly setKillOnClose: (job: bigint) => boolean;
  readonly openProcess: (pid: number) => bigint | null;
  readonly processExited: (process: bigint) => boolean;
  readonly assignProcess: (job: bigint, process: bigint) => boolean;
  readonly terminateJob: (job: bigint) => boolean;
  readonly activeProcesses: (job: bigint) => number;
  readonly closeHandle: (handle: bigint) => boolean;
}

const createKernel32JobApi = (koffi: KoffiModule): Kernel32JobApi => {
  koffi.pointer('LODY_JOB_HANDLE', koffi.opaque());
  const basicLimits = koffi.struct('LODY_JOBOBJECT_BASIC_LIMIT_INFORMATION', {
    PerProcessUserTimeLimit: 'int64',
    PerJobUserTimeLimit: 'int64',
    LimitFlags: 'uint32',
    MinimumWorkingSetSize: 'uintptr',
    MaximumWorkingSetSize: 'uintptr',
    ActiveProcessLimit: 'uint32',
    Affinity: 'uintptr',
    PriorityClass: 'uint32',
    SchedulingClass: 'uint32',
  });
  const ioCounters = koffi.struct('LODY_IO_COUNTERS', {
    ReadOperationCount: 'uint64',
    WriteOperationCount: 'uint64',
    OtherOperationCount: 'uint64',
    ReadTransferCount: 'uint64',
    WriteTransferCount: 'uint64',
    OtherTransferCount: 'uint64',
  });
  const extendedLimits = koffi.struct('LODY_JOBOBJECT_EXTENDED_LIMIT_INFORMATION', {
    BasicLimitInformation: basicLimits,
    IoInfo: ioCounters,
    ProcessMemoryLimit: 'uintptr',
    JobMemoryLimit: 'uintptr',
    PeakProcessMemoryUsed: 'uintptr',
    PeakJobMemoryUsed: 'uintptr',
  });
  const accounting = koffi.struct('LODY_JOBOBJECT_BASIC_ACCOUNTING_INFORMATION', {
    TotalUserTime: 'int64',
    TotalKernelTime: 'int64',
    ThisPeriodTotalUserTime: 'int64',
    ThisPeriodTotalKernelTime: 'int64',
    TotalPageFaultCount: 'uint32',
    TotalProcesses: 'uint32',
    ActiveProcesses: 'uint32',
    TotalTerminatedProcesses: 'uint32',
  });

  const library = koffi.load('kernel32.dll');
  const CreateJobObjectW = library.func(
    'LODY_JOB_HANDLE __stdcall CreateJobObjectW(void *lpJobAttributes, void *lpName)'
  );
  const SetInformationJobObject = library.func(
    'int __stdcall SetInformationJobObject(LODY_JOB_HANDLE hJob, int infoClass, const LODY_JOBOBJECT_EXTENDED_LIMIT_INFORMATION *info, uint32_t length)'
  );
  const OpenProcess = library.func(
    'LODY_JOB_HANDLE __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)'
  );
  const AssignProcessToJobObject = library.func(
    'int __stdcall AssignProcessToJobObject(LODY_JOB_HANDLE job, LODY_JOB_HANDLE process)'
  );
  const TerminateJobObject = library.func(
    'int __stdcall TerminateJobObject(LODY_JOB_HANDLE job, uint32_t exitCode)'
  );
  const QueryInformationJobObject = library.func(
    'int __stdcall QueryInformationJobObject(LODY_JOB_HANDLE job, int infoClass, _Out_ LODY_JOBOBJECT_BASIC_ACCOUNTING_INFORMATION *info, uint32_t length, void *returnLength)'
  );
  const WaitForSingleObject = library.func(
    'uint32_t __stdcall WaitForSingleObject(LODY_JOB_HANDLE handle, uint32_t milliseconds)'
  );
  const CloseHandle = library.func('int __stdcall CloseHandle(LODY_JOB_HANDLE handle)');

  const limitInfo = () => ({
    BasicLimitInformation: {
      PerProcessUserTimeLimit: 0,
      PerJobUserTimeLimit: 0,
      LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
      MinimumWorkingSetSize: 0,
      MaximumWorkingSetSize: 0,
      ActiveProcessLimit: 0,
      Affinity: 0,
      PriorityClass: 0,
      SchedulingClass: 0,
    },
    IoInfo: {
      ReadOperationCount: 0,
      WriteOperationCount: 0,
      OtherOperationCount: 0,
      ReadTransferCount: 0,
      WriteTransferCount: 0,
      OtherTransferCount: 0,
    },
    ProcessMemoryLimit: 0,
    JobMemoryLimit: 0,
    PeakProcessMemoryUsed: 0,
    PeakJobMemoryUsed: 0,
  });

  return {
    extendedLimitSize: extendedLimits.size,
    createJobObject: () => jobHandleValue(CreateJobObjectW(null, null)),
    setKillOnClose: (job) =>
      succeeded(
        SetInformationJobObject(
          job,
          JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
          limitInfo(),
          extendedLimits.size
        )
      ),
    openProcess: (pid) =>
      jobHandleValue(OpenProcess(PROCESS_TERMINATE | PROCESS_SET_QUOTA | SYNCHRONIZE, 0, pid)),
    processExited: (process) => {
      const result = WaitForSingleObject(process, 0);
      if (result === WAIT_OBJECT_0) return true;
      if (result === WAIT_TIMEOUT) return false;
      throw new Error(`Windows WaitForSingleObject failed with status ${String(result)}`);
    },
    assignProcess: (job, process) => succeeded(AssignProcessToJobObject(job, process)),
    terminateJob: (job) => succeeded(TerminateJobObject(job, 1)),
    activeProcesses: (job) => {
      const info: Record<string, unknown> = {};
      if (
        !succeeded(
          QueryInformationJobObject(
            job,
            JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION,
            info,
            accounting.size,
            null
          )
        )
      ) {
        throw new Error('Windows QueryInformationJobObject failed');
      }
      const active = info.ActiveProcesses;
      if (typeof active !== 'number' || !Number.isInteger(active) || active < 0) {
        throw new Error('Windows QueryInformationJobObject returned an invalid active count');
      }
      return active;
    },
    closeHandle: (handle) => succeeded(CloseHandle(handle)),
  };
};

const createWindowsJobHandle = (api: Kernel32JobApi, job: bigint): WindowsJobHandle => {
  let closed = false;
  return {
    activeProcesses: () => {
      if (closed) throw new Error('Windows Job Object handle is closed');
      return api.activeProcesses(job);
    },
    terminate: () => {
      if (closed) throw new Error('Windows Job Object handle is closed');
      if (!api.terminateJob(job)) throw new Error('Windows TerminateJobObject failed');
    },
    close: () => {
      if (closed) return;
      closed = true;
      if (!api.closeHandle(job)) throw new Error('Windows CloseHandle failed for Job Object');
    },
  };
};

/**
 * A kill-on-close Windows Job Object owner backed by `kernel32.dll` through
 * koffi. The binding loads lazily on the first attach and is cached for this
 * owner; `loadKoffi` is the test seam, so no test needs the native module.
 */
export const createWindowsJobOwner = (
  loadKoffi: () => unknown = defaultLoadKoffi
): WindowsJobOwner => {
  let api: Kernel32JobApi | undefined;
  const kernel32 = (): Kernel32JobApi => (api ??= createKernel32JobApi(parseKoffi(loadKoffi())));
  return {
    attach: (pid) => {
      if (!Number.isSafeInteger(pid) || pid <= 0) {
        throw new Error(`Invalid Windows process id ${String(pid)}`);
      }
      const kernel = kernel32();
      const job = kernel.createJobObject();
      if (job === null) throw new Error('Windows CreateJobObjectW failed');
      let owned = false;
      try {
        if (!kernel.setKillOnClose(job)) throw new Error('Windows SetInformationJobObject failed');
        const process = kernel.openProcess(pid);
        if (process === null) throw new Error('Windows OpenProcess failed');
        try {
          if (kernel.processExited(process)) return undefined;
          if (!kernel.assignProcess(job, process)) {
            throw new Error('Windows AssignProcessToJobObject failed');
          }
          if (!kernel.closeHandle(process)) {
            throw new Error('Windows CloseHandle failed for process handle');
          }
          owned = true;
          return createWindowsJobHandle(kernel, job);
        } finally {
          if (!owned) {
            try {
              kernel.closeHandle(process);
            } catch {
              // The original attach failure stays the visible one.
            }
          }
        }
      } finally {
        if (!owned) {
          try {
            kernel.closeHandle(job);
          } catch {
            // Closing a rejected job handle cannot change the attach outcome.
          }
        }
      }
    },
  };
};

/** Process-wide owner the CLI injects on Windows; loads koffi only on first use. */
export const windowsJobOwner: WindowsJobOwner = createWindowsJobOwner();

export const errnoCode = (error: unknown): string | undefined => {
  if (!error || typeof error !== 'object' || !('code' in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
};

// ---- errors ---------------------------------------------------

/** The OS refused to start a process (for example ENOENT or EACCES). */
export class SpawnFailed extends Data.TaggedError('SpawnFailed')<{
  readonly command: string;
  readonly message: string;
  readonly cause: unknown;
}> {}

/**
 * A process tree could not be proven gone within the termination policy.
 *
 * `still-alive`: every signal was delivered but the tree outlived the bounded
 * wait. `signal-failed`: the final signal could not be delivered at all.
 * Callers must not treat either as success: the tree may still hold resources
 * (an ACP prompt, a port, a file lock) that a successor would contend with.
 */
export class TerminationFailed extends Data.TaggedError('TerminationFailed')<{
  readonly target: string;
  readonly reason: 'still-alive' | 'signal-failed';
  readonly message: string;
  readonly cause?: unknown;
}> {}

// ---- process-tree ---------------------------------------------

export type TreeSignal = NodeJS.Signals;

/** `gone`: nothing was left to signal, which is as good as a completed kill. */
export type SignalOutcome = 'delivered' | 'gone';

/**
 * A set of OS processes that live and die together: a POSIX process group, a
 * Windows process tree rooted at one pid, a cgroup, or a lone child.
 *
 * `isAlive` must answer for the whole set, not just its root. That is what lets
 * termination keep going after the root exits while its descendants run on.
 */
export interface ProcessTree {
  readonly description: string;
  readonly isAlive: Effect.Effect<boolean, TerminationFailed>;
  readonly signal: (signal: TreeSignal) => Effect.Effect<SignalOutcome, TerminationFailed>;
  /**
   * An exact, slow membership check consulted once the bounded wait after
   * SIGKILL has run out. `false` proves only zombies remain: an orphan nobody
   * reaps (a daemon running as a container's PID 1) keeps the group signalable
   * forever while holding nothing. Absent: `isAlive` alone decides.
   */
  readonly hasRunningMembers?: Effect.Effect<boolean, TerminationFailed>;
}

/**
 * `graceMs` is the SIGTERM window; 0 sends SIGKILL immediately. `killWaitMs`
 * bounds the wait after SIGKILL: every wait is bounded, so a tree that cannot
 * be killed surfaces as `TerminationFailed` instead of hanging its caller.
 */
export interface TerminationPolicy {
  readonly gracefulSignal?: NodeJS.Signals;
  readonly graceMs: number;
  readonly killWaitMs: number;
}

export const TREE_POLL_INTERVAL = Duration.millis(20);
/**
 * How long a signalled tree may linger before its members are scanned. A
 * healthy tree is gone well before this, so the scan only costs the rare
 * survivor, while a group holding only zombies no longer waits out the policy.
 */
export const MEMBER_SCAN_DELAY = Duration.millis(250);
export const TASKKILL_DEADLINE = Duration.seconds(10);
const TREE_POLL_INTERVAL_MS = Duration.toMillis(TREE_POLL_INTERVAL);
/**
 * taskkill exit status when no process matched the pid. A graceful `/T` also
 * exits with 128 when it leaves the root alive because "one or more child
 * processes of this process were still running", so the status alone does not
 * prove the tree is gone.
 */
const TASKKILL_NOT_FOUND = 128;
/**
 * How long a root that taskkill did not find may take to show up as exited. The
 * exit reaches Node through its event loop, moments after the process ended.
 */
export const EXIT_RECORD_WAIT = Duration.millis(250);

export const hasExited = (child: ChildProcess): boolean =>
  (child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null;

const hasPid = (child: ChildProcess): child is ChildProcess & { pid: number } =>
  typeof child.pid === 'number' && child.pid > 0;

const signalFailed = (target: string, signal: TreeSignal | 0, cause: unknown) =>
  new TerminationFailed({
    target,
    reason: 'signal-failed',
    message: `Failed to send ${signal === 0 ? 'liveness probe' : signal} to ${target}: ${formatErrorMessage(cause)}`,
    cause,
  });

/**
 * Every member of the group started by a `detached` spawn. The group outlives
 * its leader, so this is how orphaned grandchildren (an MCP server under an
 * exited npx wrapper) stay reachable.
 */
export const posixGroupTree = (np: NodeProcessApi, pgid: number): ProcessTree => {
  const description = `process group ${pgid}`;
  const kill = (signal: TreeSignal | 0) =>
    Effect.try({
      try: () => np.kill(-pgid, signal),
      catch: (cause) => cause,
    });
  const isAlive = kill(0).pipe(
    Effect.as(true),
    Effect.catch((cause) => {
      const code = errnoCode(cause);
      if (code === 'ESRCH') return Effect.succeed(false);
      // EPERM: the group exists but is not ours to signal; it is still alive.
      if (code === 'EPERM') return Effect.succeed(true);
      return Effect.fail(signalFailed(description, 0, cause));
    })
  );
  const listMembers = np.listProcessGroup;
  return {
    description,
    isAlive,
    ...(listMembers
      ? {
          hasRunningMembers: Effect.gen(function* () {
            const members = yield* Effect.tryPromise({
              try: (signal) => Promise.resolve(listMembers(pgid, signal)),
              catch: () => null,
            }).pipe(Effect.catch(() => Effect.succeed(null)));
            if (members === null || members.some((member) => !member.zombie)) {
              return true;
            }
            // Nothing visible: the group emptied after the wait, or a member is
            // hidden from this user (`hidepid`). Only the kernel can tell.
            return members.length > 0 ? false : yield* isAlive;
          }),
        }
      : {}),
    signal: (signal) =>
      kill(signal).pipe(
        Effect.as<SignalOutcome>('delivered'),
        Effect.catch((cause) => {
          const code = errnoCode(cause);
          if (code === 'ESRCH') return Effect.succeed<SignalOutcome>('gone');
          // EPERM: nothing in the group accepted the signal. On macOS that is
          // also a group whose only member is an exited leader Node has not
          // reaped yet, so let the bounded wait decide instead of failing now.
          if (code === 'EPERM') return Effect.succeed<SignalOutcome>('delivered');
          return Effect.fail(signalFailed(description, signal, cause));
        })
      ),
  };
};

/**
 * A process with no group of its own; only the root can be reached. A child
 * without a pid never started, so there is nothing to signal: until Node
 * reports that failure, `child.kill()` would reach pid 0, which is the
 * caller's own process group.
 */
export const childTree = (child: ChildProcess): ProcessTree => {
  const description = `process ${child.pid ?? '(not started)'}`;
  return {
    description,
    isAlive: Effect.sync(() => hasPid(child) && !hasExited(child)),
    signal: (signal) =>
      Effect.try({
        try: () => hasPid(child) && child.kill(signal),
        catch: (cause) => cause,
      }).pipe(
        Effect.map((delivered): SignalOutcome => (delivered ? 'delivered' : 'gone')),
        Effect.catch((cause) =>
          errnoCode(cause) === 'ESRCH'
            ? Effect.succeed<SignalOutcome>('gone')
            : Effect.fail(signalFailed(description, signal, cause))
        )
      ),
  };
};

/**
 * A process known only by its pid, without a handle we spawned: a Host whose
 * owner explicitly agreed to end it. POSIX reaches that process only, never its
 * group; Windows `taskkill /T` walks its tree. The caller owns the authority for
 * this pid, which can be reused once the process exits. A pid of 1 or less
 * (init, our own group, every process) is never signalled.
 *
 * A taskkill status of 128 always reads as gone here, unlike in `windowsTree`:
 * a bare pid has no identity, so a probe after a real "not found" could see a
 * process that reused the pid, and escalating would force-kill it. A root that
 * a graceful `/T` left running behind a child therefore still reads as gone.
 */
export const pidTree = (np: NodeProcessApi, pid: number): ProcessTree => {
  const description = `process ${pid}`;
  const valid = Number.isSafeInteger(pid) && pid > 1;
  const refused = (signal: TreeSignal | 0) =>
    Effect.fail(signalFailed(description, signal, new Error(`Refusing to signal pid ${pid}`)));
  const probe = Effect.try({
    try: () => {
      np.kill(pid, 0);
      return true;
    },
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((cause) => {
      const code = errnoCode(cause);
      if (code === 'ESRCH') return Effect.succeed(false);
      if (code === 'EPERM') return Effect.succeed(true);
      return Effect.fail(signalFailed(description, 0, cause));
    })
  );
  const isAlive = valid ? probe : refused(0);
  if (np.platform === 'win32') {
    return {
      description,
      isAlive,
      signal: (signal) =>
        Effect.gen(function* () {
          if (!valid) return yield* refused(signal);
          if (!(yield* isAlive)) return 'gone' as const;
          const code = yield* runTaskkill(np, [
            '/PID',
            String(pid),
            '/T',
            ...(signal === 'SIGKILL' ? ['/F'] : []),
          ]).pipe(Effect.mapError((cause) => signalFailed(description, signal, cause)));
          if (code === 0) return 'delivered' as const;
          if (code === TASKKILL_NOT_FOUND) return 'gone' as const;
          return yield* Effect.fail(
            signalFailed(description, signal, new Error(`taskkill exited with status ${code}`))
          );
        }),
    };
  }
  return {
    description,
    isAlive,
    signal: (signal) =>
      valid
        ? Effect.try({ try: () => np.kill(pid, signal), catch: (cause) => cause }).pipe(
            Effect.as<SignalOutcome>('delivered'),
            Effect.catch((cause) =>
              errnoCode(cause) === 'ESRCH'
                ? Effect.succeed<SignalOutcome>('gone')
                : Effect.fail(signalFailed(description, signal, cause))
            )
          )
        : refused(signal),
  };
};

/**
 * Poll `check` until it yields a value or `within` has passed on the clock.
 *
 * Bounded by the clock rather than by interrupting a wait: termination usually
 * runs in a scope finalizer, where interruption is disabled, and a timeout
 * there would wait for the interrupted poll forever.
 */
const pollWithin = <A, E>(
  check: Effect.Effect<Option.Option<A>, E>,
  within: Duration.Input
): Effect.Effect<Option.Option<A>, E> =>
  Effect.flatMap(Clock.currentTimeMillis, (start) => {
    const deadline = start + Duration.toMillis(Duration.fromInputUnsafe(within));
    const poll: Effect.Effect<Option.Option<A>, E> = Effect.flatMap(check, (result) =>
      Option.isSome(result)
        ? Effect.succeed(result)
        : Effect.flatMap(Clock.currentTimeMillis, (now) =>
            now >= deadline
              ? Effect.succeed(Option.none())
              : Effect.andThen(
                  Effect.sleep(Duration.millis(Math.min(TREE_POLL_INTERVAL_MS, deadline - now))),
                  Effect.suspend(() => poll)
                )
          )
    );
    return poll;
  });

/**
 * Run taskkill to completion within TASKKILL_DEADLINE. It is spawned and
 * subscribed in one synchronous step: attaching after a fiber yield could miss
 * the `close` of a taskkill that finished first. The deadline completes the
 * same Deferred instead of interrupting the wait, so it also holds inside a
 * finalizer; a taskkill still running afterwards is killed.
 */
const runTaskkill = Effect.fnUntraced(function* (np: NodeProcessApi, args: readonly string[]) {
  const done = yield* Deferred.make<number | null, unknown>();
  const taskkill = yield* Effect.try({
    try: () => {
      const spawned = np.spawn('taskkill', args, { stdio: 'ignore', windowsHide: true });
      spawned.once('close', (code: number | null) =>
        Deferred.doneUnsafe(done, Effect.succeed(code))
      );
      spawned.once('error', (error: Error) => Deferred.doneUnsafe(done, Effect.fail(error)));
      return spawned;
    },
    catch: (cause) => cause,
  });
  const deadline = yield* Effect.forkDetach(
    Effect.interruptible(
      Effect.andThen(
        Effect.sleep(TASKKILL_DEADLINE),
        Deferred.fail(
          done,
          new Error(`taskkill did not finish within ${Duration.format(TASKKILL_DEADLINE)}`)
        )
      )
    )
  );
  return yield* Deferred.await(done).pipe(
    Effect.ensuring(
      Effect.andThen(
        Fiber.interrupt(deadline),
        Effect.sync(() => {
          if (!hasExited(taskkill)) taskkill.kill();
        })
      )
    )
  );
});

/**
 * `taskkill /T` walks the tree from the root at call time. A descendant whose
 * parent already exited is no longer reachable from it; only a Job Object
 * could contain that case, and this tree does not claim to.
 *
 * A taskkill status of 128 reads as gone only once Node has recorded the
 * root's exit. A root that taskkill really did not find has exited, but Node
 * may not have recorded it yet; failing at once would escalate to `/F` on a pid
 * that Node is about to release for reuse, so the signal waits up to
 * `EXIT_RECORD_WAIT` for the record. A root still unrecorded afterwards is
 * taken to be running, and the signal fails.
 */
export const windowsTree = (
  np: NodeProcessApi,
  root: ChildProcess & { pid: number }
): ProcessTree => {
  const description = `process tree ${root.pid}`;
  return {
    description,
    isAlive: Effect.sync(() => !hasExited(root)),
    signal: (signal) =>
      Effect.gen(function* () {
        // Once the root has exited its pid may already name an unrelated
        // process, and `taskkill /T` would end that process's tree.
        if (hasExited(root)) return 'gone' as const;
        const force = signal === 'SIGKILL';
        const code = yield* runTaskkill(np, [
          '/PID',
          String(root.pid),
          '/T',
          ...(force ? ['/F'] : []),
        ]).pipe(Effect.mapError((cause) => signalFailed(description, signal, cause)));
        if (code === 0) return 'delivered' as const;
        if (code === TASKKILL_NOT_FOUND) {
          const recorded = yield* pollWithin(
            Effect.sync(() => (hasExited(root) ? Option.some(true) : Option.none())),
            EXIT_RECORD_WAIT
          );
          if (Option.isSome(recorded)) return 'gone' as const;
        }
        return yield* Effect.fail(
          signalFailed(description, signal, new Error(`taskkill exited with status ${code}`))
        );
      }),
  };
};

interface WindowsJobTree extends ProcessTree {
  readonly handleRootExit: () => void;
}

/**
 * Some legacy callers keep only the raw `ChildProcess` and terminate by
 * `terminateChildTreeLegacy`. Carrying the job tree on that child keeps the
 * path on the same job instead of rebuilding a pid-only windowsTree that
 * cannot see the job.
 */
const WINDOWS_JOB_TREE = Symbol('lody/windowsJobTree');
type WindowsJobOwnedChild = ChildProcess & { [WINDOWS_JOB_TREE]?: WindowsJobTree };
const attachWindowsJobTree = (child: ChildProcess, tree: WindowsJobTree): void => {
  (child as WindowsJobOwnedChild)[WINDOWS_JOB_TREE] = tree;
};
const ownedWindowsJobTree = (child: ChildProcess): WindowsJobTree | undefined =>
  (child as WindowsJobOwnedChild)[WINDOWS_JOB_TREE];

/**
 * A Windows tree owned by a kill-on-close Job Object.
 *
 * `activeProcesses` remains the source of truth after the root exits: a
 * `taskkill /T` rooted at an exited pid is refused, while the job still
 * accounts for the descendants it owns. SIGKILL terminates the job (including
 * descendants of an exited root) and keeps the bounded taskkill `/F` as the
 * live-root fallback; SIGTERM stays the graceful `taskkill /T`.
 */
const windowsJobTree = (
  np: NodeProcessApi,
  root: ChildProcess & { readonly pid: number },
  job: WindowsJobHandle
): WindowsJobTree => {
  const description = `process tree ${root.pid}`;
  let closed = false;
  let rootExitFailure: unknown;
  let reportedRootExitFailure = false;

  const closeJob = (): Effect.Effect<void, TerminationFailed> =>
    Effect.try({
      try: () => {
        if (closed) return;
        closed = true;
        job.close();
      },
      catch: (cause) => signalFailed(description, 0, cause),
    });
  const closeQuietly = (): Effect.Effect<void> =>
    closeJob().pipe(Effect.catch((error) => Effect.logWarning(error.message)));
  const readActive = (): Effect.Effect<number, TerminationFailed> =>
    Effect.try({
      try: () => (closed ? 0 : job.activeProcesses()),
      catch: (cause) => signalFailed(description, 0, cause),
    });
  const reportRootExitFailure = (): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (rootExitFailure === undefined || reportedRootExitFailure) return Effect.void;
      reportedRootExitFailure = true;
      return Effect.logWarning(
        `Windows job termination after root exit failed for ${description}: ${formatErrorMessage(rootExitFailure)}`
      );
    });

  const isAlive: ProcessTree['isAlive'] = Effect.gen(function* () {
    yield* reportRootExitFailure();
    const active = yield* readActive();
    if (active > 0) return true;
    yield* closeQuietly();
    return false;
  });

  const signal = (treeSignal: TreeSignal): Effect.Effect<SignalOutcome, TerminationFailed> =>
    Effect.gen(function* () {
      yield* reportRootExitFailure();
      const active = yield* readActive();
      if (active === 0) {
        yield* closeQuietly();
        return 'gone' as const;
      }
      if (treeSignal !== 'SIGKILL') {
        if (hasExited(root)) {
          return yield* Effect.fail(
            signalFailed(
              description,
              treeSignal,
              new Error(
                `root process ${root.pid} already exited; only force termination reaches its job`
              )
            )
          );
        }
        const outcome = yield* windowsTree(np, root).signal(treeSignal);
        if (outcome === 'gone') {
          const remaining = yield* readActive();
          if (remaining > 0) {
            return yield* Effect.fail(
              signalFailed(
                description,
                treeSignal,
                new Error(
                  `root process ${root.pid} exited before its job descendants could be signalled`
                )
              )
            );
          }
          yield* closeQuietly();
        }
        return outcome;
      }

      // Terminate every process in the job first: this reaches descendants of
      // an exited root and is immune to pid reuse. The live-root taskkill /F
      // stays as the fallback for any descendant outside the job.
      const jobTermination = yield* Effect.result(
        Effect.try({
          try: () => job.terminate(),
          catch: (cause) => signalFailed(description, 'SIGKILL', cause),
        })
      );
      const taskkill = yield* Effect.result(
        hasExited(root)
          ? Effect.succeed<SignalOutcome>('gone')
          : windowsTree(np, root).signal('SIGKILL')
      );
      if (Result.isFailure(jobTermination)) {
        if (Result.isFailure(taskkill)) {
          yield* Effect.logDebug(
            `taskkill fallback also failed for ${description}: ${taskkill.failure.message}`
          );
        }
        return yield* Effect.fail(jobTermination.failure);
      }
      if (Result.isFailure(taskkill)) {
        yield* Effect.logDebug(
          `taskkill could not reach an out-of-job process for ${description}: ${taskkill.failure.message}`
        );
      }
      return 'delivered' as const;
    });

  const handleRootExit = (): void => {
    if (closed) return;
    try {
      if (job.activeProcesses() > 0) job.terminate();
    } catch (cause) {
      rootExitFailure = cause;
    }
  };

  return { description, isAlive, signal, handleRootExit };
};
/**
 * The tree a spawned child heads. `processGroup` must match how the child was
 * spawned: only a `detached` POSIX spawn leads its own group.
 */
export const childProcessTree = (
  child: ChildProcess,
  options: { readonly processGroup: boolean; readonly singleProcessOnly?: boolean }
): Effect.Effect<ProcessTree, never, NodeProcess> =>
  Effect.map(NodeProcess, (np) => {
    const jobTree = ownedWindowsJobTree(child);
    if (jobTree) return jobTree;
    if (!hasPid(child) || options.singleProcessOnly === true) return childTree(child);
    if (np.platform === 'win32') return windowsTree(np, child);
    return options.processGroup ? posixGroupTree(np, child.pid) : childTree(child);
  });

/**
 * Poll until the whole tree is gone. `false` means it outlived `within`. Safe
 * inside a finalizer: the bound holds without interruption.
 */
export const waitUntilGone = (
  tree: ProcessTree,
  within: Duration.Input
): Effect.Effect<boolean, TerminationFailed> =>
  pollWithin(
    Effect.map(tree.isAlive, (alive) => (alive ? Option.none() : Option.some(true))),
    within
  ).pipe(Effect.map(Option.isSome));

/**
 * Wait up to `within` for a signalled tree to go. A tree that can tell zombies
 * from running members is scanned once after `MEMBER_SCAN_DELAY` and once at
 * the end: zombies are already dead, and nothing but their parent removes them.
 */
const settleWithin = Effect.fnUntraced(function* (
  tree: ProcessTree,
  within: Duration.Duration,
  after: string
): Effect.fn.Return<boolean, TerminationFailed> {
  const hasRunningMembers = tree.hasRunningMembers;
  if (!hasRunningMembers) return yield* waitUntilGone(tree, within);
  const early = Duration.min(within, MEMBER_SCAN_DELAY);
  if (yield* waitUntilGone(tree, early)) return true;
  const onlyZombies = Effect.gen(function* () {
    if (yield* hasRunningMembers) return false;
    yield* Effect.logDebug(`${tree.description} retains only zombies after ${after}; it is gone`);
    return true;
  });
  if (yield* onlyZombies) return true;
  const rest = Duration.subtract(within, early);
  if (Duration.isGreaterThan(rest, Duration.zero) && (yield* waitUntilGone(tree, rest))) {
    return true;
  }
  return yield* onlyZombies;
});

/**
 * SIGTERM, bounded grace, SIGKILL, bounded wait. Succeeds only once the whole
 * tree is proven gone; otherwise fails with `TerminationFailed`.
 */
export const terminateTree = Effect.fnUntraced(function* (
  tree: ProcessTree,
  policy: TerminationPolicy
): Effect.fn.Return<void, TerminationFailed> {
  if (!(yield* tree.isAlive)) return;

  if (policy.graceMs > 0) {
    const graceful = yield* Effect.result(tree.signal(policy.gracefulSignal ?? 'SIGTERM'));
    if (Result.isSuccess(graceful)) {
      if (graceful.success === 'gone') return;
      if (yield* settleWithin(tree, Duration.millis(policy.graceMs), 'SIGTERM')) return;
      yield* Effect.logDebug(
        `${tree.description} still running ${policy.graceMs}ms after SIGTERM; escalating to SIGKILL`
      );
    } else {
      // A tree that cannot take SIGTERM (a Windows console app refusing a
      // graceful taskkill) gains nothing from waiting out the grace period.
      yield* Effect.logDebug(
        `SIGTERM was not delivered to ${tree.description}; escalating to SIGKILL: ${graceful.failure.message}`
      );
    }
  }

  // A failed delivery is not proof of survival: `taskkill /T /F` reports a
  // failure when one descendant refuses, after it already ended the root.
  const killed = yield* Effect.result(tree.signal('SIGKILL'));
  if (Result.isSuccess(killed) && killed.success === 'gone') return;
  if (yield* settleWithin(tree, Duration.millis(policy.killWaitMs), 'SIGKILL')) return;
  yield* Effect.fail(
    Result.isFailure(killed)
      ? killed.failure
      : new TerminationFailed({
          target: tree.description,
          reason: 'still-alive',
          message: `${tree.description} was still running ${policy.killWaitMs}ms after SIGKILL`,
        })
  );
});

// ---- managed-process ------------------------------------------

export interface ProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface SpawnSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: SpawnOptions;
  /**
   * Start the child as the leader of its own POSIX process group so the whole
   * subtree can be signalled. Ignored on Windows, where the tree is walked
   * from the root pid instead.
   */
  readonly processGroup: boolean;
  /**
   * Terminate only the spawned root PID (never `taskkill /T` or a POSIX process
   * group) and deliver stdin EOF before signalling. Used for thin connector
   * proxies that may cold-start a shared detached service on Windows.
   */
  readonly singleProcessOnly?: boolean;
  /**
   * Windows only: start the child `detached`, with its own hidden console, so
   * it outlives the console that launched it (a daemon started from a
   * terminal). POSIX detachment always follows `processGroup`; the Windows
   * tree is walked from the root pid either way.
   */
  readonly windowsDetached?: boolean;
  /**
   * A successful root exit deliberately leaves children behind (for example a
   * git fsmonitor). Such a tree is not placed in a kill-on-close Windows Job
   * Object because the caller never owned that leftover tree.
   */
  readonly preserveDescendantsOnSuccess?: boolean;
  /**
   * Runs synchronously right after the OS call, before any asynchronous
   * post-spawn step. Anything that must observe the child's first stdio or
   * lifecycle event (output capture, event replay) attaches here.
   */
  readonly onSpawned?: (child: ChildProcess) => void;
}

export interface ManagedProcess {
  readonly child: ChildProcess;
  readonly tree: ProcessTree;
  /** An owner hook failed after spawn; the scoped acquisition must release before failing. */
  readonly setupFailure?: SpawnFailed;
  /** The root's pid once the OS confirms the start, or the spawn error. */
  readonly started: Effect.Effect<number, SpawnFailed>;
  /** The root's exit. A child that never started completes with nulls. */
  readonly exited: Effect.Effect<ProcessExit>;
  /** Exit plus drained stdio (`close`): the point where captured output is complete. */
  readonly closed: Effect.Effect<ProcessExit>;
  /**
   * Terminate the whole tree under `policy`. Concurrent calls each converge
   * on "gone": a forced call during a graceful one escalates at once instead
   * of waiting out the grace period, and a call after a successful one
   * returns immediately because nothing is left alive.
   */
  readonly terminate: (policy: TerminationPolicy) => Effect.Effect<void, TerminationFailed>;
}

/** A failed Scope transfers its unresolved tree to this explicit recovery lease. */
export class ProcessReleaseFailed extends Data.TaggedError('ProcessReleaseFailed')<{
  readonly target: string;
  readonly message: string;
  readonly cause: TerminationFailed;
}> {
  readonly #resource: ManagedProcess;
  readonly #policy: TerminationPolicy;
  readonly #released = Ref.makeUnsafe(false);
  constructor(resource: ManagedProcess, policy: TerminationPolicy, cause: TerminationFailed) {
    super({ target: resource.tree.description, message: cause.message, cause });
    this.#resource = resource;
    this.#policy = policy;
  }
  /** A gone generation is never signalled again, even if its numeric pid is reused. */
  get isAlive(): Effect.Effect<boolean, TerminationFailed> {
    return Effect.uninterruptibleMask((restore) =>
      Ref.get(this.#released).pipe(
        Effect.flatMap((released) =>
          released
            ? Effect.succeed(false)
            : restore(this.#resource.tree.isAlive).pipe(
                Effect.tap((alive) => (alive ? Effect.void : Ref.set(this.#released, true)))
              )
        )
      )
    );
  }
  /** Retry the original bounded backend; force may converge with a graceful retry. */
  retryTermination(
    policy: TerminationPolicy = this.#policy
  ): Effect.Effect<void, TerminationFailed> {
    const hasRunningMembers = this.#resource.tree.hasRunningMembers;
    const tree: ProcessTree = {
      description: this.#resource.tree.description,
      isAlive: this.isAlive,
      signal: (signal) =>
        Ref.get(this.#released).pipe(
          Effect.flatMap((released) =>
            released ? Effect.succeed<SignalOutcome>('gone') : this.#resource.tree.signal(signal)
          )
        ),
      ...(hasRunningMembers ? { hasRunningMembers } : {}),
    };
    return Effect.uninterruptibleMask((restore) =>
      Ref.get(this.#released).pipe(
        Effect.flatMap((released) =>
          released
            ? Effect.void
            : restore(terminateTree(tree, policy)).pipe(
                Effect.andThen(Ref.set(this.#released, true))
              )
        )
      )
    );
  }
}
/** Legacy boundaries preserve every recovery lease instead of squashing it away. */
export class ProcessCleanupFailed extends Data.TaggedError('ProcessCleanupFailed')<{
  readonly message: string;
  readonly cause: unknown;
}> {
  readonly #releases: readonly ProcessReleaseFailed[];
  constructor(cause: unknown, releases: readonly ProcessReleaseFailed[]) {
    super({ message: `${formatErrorMessage(cause)}; process tree cleanup failed`, cause });
    this.#releases = Object.freeze([...releases]);
  }
  get releases(): readonly ProcessReleaseFailed[] {
    return this.#releases;
  }
}
/** Pure failure projection; release failure takes priority over the body's error. */
export const squashProcessFailure = <E>(cause: Cause.Cause<E>): unknown => {
  const primary = Cause.squash(cause);
  const releases = cause.reasons.flatMap((reason) =>
    Cause.isDieReason(reason) && reason.defect instanceof ProcessReleaseFailed
      ? [reason.defect]
      : []
  );
  return releases.length === 0 || (releases.length === 1 && primary === releases[0])
    ? primary
    : new ProcessCleanupFailed(primary, releases);
};

/** Report a live-root Job Object setup failure and its bounded fallback. */
const warnWindowsJobFallback = (child: ChildProcess, failure: unknown): Effect.Effect<void> => {
  const reason = formatErrorMessage(failure);
  const message = `Windows Job Object ownership is unavailable for process ${String(child.pid ?? '(not started)')} (${reason}); using the bounded taskkill tree instead`;
  return hasExited(child) ? Effect.logDebug(message) : Effect.logWarning(message);
};

/**
 * Acquire the raw process for the scoped service and legacy manually owned entry point.
 */
const acquireProcess = Effect.fnUntraced(function* (
  spec: SpawnSpec
): Effect.fn.Return<ManagedProcess, SpawnFailed, NodeProcess> {
  const np = yield* NodeProcess;
  const processGroup = spec.processGroup && np.platform !== 'win32';
  const exited = yield* Deferred.make<ProcessExit>();
  const closed = yield* Deferred.make<ProcessExit>();
  const started = yield* Deferred.make<number, SpawnFailed>();
  const spawnFailed = (cause: unknown) =>
    new SpawnFailed({
      command: spec.command,
      message: `Failed to spawn ${spec.command}: ${formatErrorMessage(cause)}`,
      cause,
    });
  let setupFailure: SpawnFailed | undefined;
  let jobTree: WindowsJobTree | undefined;
  let jobFailure: unknown;
  const child = yield* Effect.try({
    try: () => {
      const spawned = np.spawn(spec.command, spec.args, {
        // The daemon runs without a console on Windows; without
        // CREATE_NO_WINDOW every console child pops a window and steals focus.
        windowsHide: true,
        ...spec.options,
        detached: np.platform === 'win32' ? spec.windowsDetached === true : processGroup,
      });
      // Subscribe before anything can yield: Node reports a failed spawn on
      // the next tick, and a listener attached later would never hear it.
      if (typeof spawned.pid === 'number' && spawned.pid > 0) {
        Deferred.doneUnsafe(started, Effect.succeed(spawned.pid));
      }
      spawned.once('spawn', () => {
        if (typeof spawned.pid === 'number' && spawned.pid > 0) {
          Deferred.doneUnsafe(started, Effect.succeed(spawned.pid));
        }
      });
      spawned.once('exit', (code, signal) => {
        Deferred.doneUnsafe(exited, Effect.succeed({ code, signal }));
      });
      spawned.once('close', (code, signal) => {
        Deferred.doneUnsafe(closed, Effect.succeed({ code, signal }));
      });
      spawned.once('error', (error) => {
        // A spawn failure has no exit event; release anyone awaiting one.
        if (typeof spawned.pid !== 'number') {
          Deferred.doneUnsafe(started, Effect.fail(spawnFailed(error)));
          Deferred.doneUnsafe(exited, Effect.succeed({ code: null, signal: null }));
          Deferred.doneUnsafe(closed, Effect.succeed({ code: null, signal: null }));
        }
      });
      if (
        np.platform === 'win32' &&
        np.windowsJob !== undefined &&
        typeof spawned.pid === 'number' &&
        spawned.pid > 0 &&
        spec.singleProcessOnly !== true &&
        spec.windowsDetached !== true &&
        spec.preserveDescendantsOnSuccess !== true
      ) {
        try {
          const job = np.windowsJob.attach(spawned.pid);
          if (job) {
            const owned = windowsJobTree(
              np,
              spawned as ChildProcess & { readonly pid: number },
              job
            );
            jobTree = owned;
            attachWindowsJobTree(spawned, owned);
            // The root exiting is the failure mode taskkill /T cannot close:
            // kill the job's remaining descendants while the handle is live.
            spawned.once('exit', () => owned.handleRootExit());
          }
        } catch (cause) {
          jobFailure = cause;
        }
      }
      try {
        spec.onSpawned?.(spawned);
      } catch (cause) {
        setupFailure = spawnFailed(cause);
      }
      return spawned;
    },
    catch: spawnFailed,
  });
  if (jobFailure !== undefined) {
    yield* warnWindowsJobFallback(child, jobFailure);
  }
  const tree =
    jobTree ??
    (yield* childProcessTree(child, {
      processGroup,
      singleProcessOnly: spec.singleProcessOnly,
    }));
  try {
    np.observeTree?.(tree);
  } catch (cause) {
    setupFailure ??= spawnFailed(cause);
  }
  return {
    child,
    tree,
    setupFailure,
    started: Deferred.await(started),
    exited: Deferred.await(exited),
    closed: Deferred.await(closed),
    terminate: (policy) =>
      spec.singleProcessOnly
        ? Effect.gen(function* () {
            try {
              const stdin = child.stdin;
              if (stdin && !stdin.destroyed && !stdin.writableEnded && stdin.writable) {
                stdin.end();
              }
            } catch {
              // Best-effort EOF before signalling the owned connector PID.
            }
            if (
              policy.graceMs > 0 &&
              (yield* waitUntilGone(tree, Math.min(policy.graceMs, 3000)))
            ) {
              return;
            }
            yield* terminateTree(tree, policy);
          })
        : terminateTree(tree, policy),
  } satisfies ManagedProcess;
});

// The official service owns the scoped API and derives string/lines/stream helpers.
// Lody's backend retains bounded tree termination, raw handles for ACP/IPC, and
// PATH-only resolution on Windows. The default Node backend cannot provide those
// guarantees (notably its final exit wait and Windows taskkill are unbounded).
const processDetails = Symbol('lody/process-details');
const spawnDetails = Symbol('lody/spawn-details');
type ProcessCommand = Command.StandardCommand & {
  readonly [spawnDetails]?: {
    readonly spec: SpawnSpec;
    readonly releasePolicy: TerminationPolicy;
    readonly preserveOnSuccess: boolean;
  };
};
type ProcessHandleWithDetails = ChildProcessSpawner.ChildProcessHandle & {
  readonly [processDetails]: ManagedProcess;
};

const platformFailure = (method: string, cause: unknown) =>
  PlatformError.systemError({
    _tag: errnoCode(cause) === 'ENOENT' ? 'NotFound' : 'Unknown',
    module: 'ChildProcess',
    method,
    description: formatErrorMessage(cause),
    cause,
  });

const makeSpawner = (np: NodeProcessApi): ChildProcessSpawner.ChildProcessSpawner['Service'] => {
  const spawnInScope = Effect.fnUntraced(function* (
    command: Command.Command
  ): Effect.fn.Return<
    ChildProcessSpawner.ChildProcessHandle,
    PlatformError.PlatformError,
    Scope.Scope
  > {
    if (command._tag === 'PipedCommand') {
      const left = yield* spawnCommand(command.left);
      const source =
        command.options.from === 'stderr'
          ? left.stderr
          : command.options.from === 'all'
            ? left.all
            : left.stdout;
      if (
        (command.options.to && command.options.to !== 'stdin') ||
        command.options.from?.startsWith('fd')
      ) {
        return yield* Effect.fail(
          PlatformError.badArgument({
            module: 'ChildProcess',
            method: 'pipe',
            description:
              'Additional file descriptor pipelines are not supported by the Lody backend',
          })
        );
      }
      if (command.right._tag !== 'StandardCommand') {
        return yield* Effect.fail(
          PlatformError.badArgument({
            module: 'ChildProcess',
            method: 'pipe',
            description: 'Use a left-associated pipeline',
          })
        );
      }
      return yield* spawnCommand(
        Command.make(command.right.command, command.right.args, {
          ...command.right.options,
          stdin: source,
        })
      );
    }
    const details = (command as ProcessCommand)[spawnDetails];
    const options = command.options;
    if (options.additionalFds && Object.keys(options.additionalFds).length > 0)
      return yield* Effect.fail(
        PlatformError.badArgument({
          module: 'ChildProcess',
          method: 'spawn',
          description: 'Additional file descriptors require the raw IPC compatibility entry point',
        })
      );
    const stdinConfig: Command.StdinConfig =
      typeof options.stdin === 'object' && !Stream.isStream(options.stdin)
        ? options.stdin
        : { stream: options.stdin ?? 'pipe' };
    const stdin = stdinConfig.stream;
    const stdout =
      typeof options.stdout === 'object' && !Sink.isSink(options.stdout)
        ? options.stdout.stream
        : options.stdout;
    const stderr =
      typeof options.stderr === 'object' && !Sink.isSink(options.stderr)
        ? options.stderr.stream
        : options.stderr;
    const policy = details?.releasePolicy ?? {
      gracefulSignal: options.killSignal as NodeJS.Signals | undefined,
      graceMs:
        options.killSignal === 'SIGKILL'
          ? 0
          : Duration.toMillis(Duration.fromInputUnsafe(options.forceKillAfter ?? '2 seconds')),
      killWaitMs: 2_000,
    };
    const spec = details?.spec ?? {
      command: command.command,
      args: command.args,
      options: {
        cwd: options.cwd,
        env: options.extendEnv ? { ...process.env, ...options.env } : options.env,
        shell: options.shell,
        windowsHide: options.windowsHide,
        stdio: [
          Stream.isStream(stdin) ? 'pipe' : (stdin ?? 'pipe'),
          Sink.isSink(stdout) ? 'pipe' : (stdout ?? 'pipe'),
          Sink.isSink(stderr) ? 'pipe' : (stderr ?? 'pipe'),
        ],
      },
      processGroup: options.detached !== false,
      windowsDetached: np.platform === 'win32' && options.detached === true,
    };
    let referenced = true;
    const managed = yield* Effect.acquireRelease(
      acquireProcess(spec).pipe(
        Effect.provideService(NodeProcess, np),
        Effect.mapError((error) => platformFailure('spawn', error))
      ),
      (resource, exit) =>
        !referenced || (details?.preserveOnSuccess && Exit.isSuccess(exit))
          ? Effect.void
          : resource
              .terminate(policy)
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning(
                    `Scope release could not terminate ${error.target}: ${error.message}`
                  ).pipe(
                    Effect.ensuring(Effect.die(new ProcessReleaseFailed(resource, policy, error)))
                  )
                )
              )
    );
    // A start failure must release the acquired process before the caller sees it.
    if (managed.setupFailure)
      return yield* Effect.fail(platformFailure('spawn', managed.setupFailure));
    const pid = yield* managed.started.pipe(
      Effect.mapError((error) => platformFailure('spawn', error))
    );
    const read = (stream: NodeJS.ReadableStream | null) =>
      stream
        ? NodeStream.fromReadable<Uint8Array, PlatformError.PlatformError>({
            evaluate: () => stream,
            closeOnDone: false,
            onError: (error) => platformFailure('read', error),
          })
        : Stream.empty;
    const input = managed.child.stdin
      ? NodeSink.fromWritable<PlatformError.PlatformError, Uint8Array>({
          evaluate: () => managed.child.stdin!,
          onError: (error) => platformFailure('write', error),
          endOnDone: stdinConfig.endOnDone,
          encoding: stdinConfig.encoding,
        })
      : Sink.drain;
    const rawOut = read(managed.child.stdout);
    const rawErr = read(managed.child.stderr);
    const out = Sink.isSink(stdout) ? Stream.transduce(rawOut, stdout) : rawOut;
    const err = Sink.isSink(stderr) ? Stream.transduce(rawErr, stderr) : rawErr;
    const handle = ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(pid),
      stdin: input,
      stdout: out,
      stderr: err,
      all: Stream.merge(out, err),
      exitCode: Effect.flatMap(managed.exited, (exit) =>
        exit.code !== null
          ? Effect.succeed(ChildProcessSpawner.ExitCode(exit.code))
          : Effect.fail(
              platformFailure('exitCode', new Error(`Process exited with ${exit.signal}`))
            )
      ),
      isRunning: managed.tree.isAlive.pipe(
        Effect.mapError((error) => platformFailure('isRunning', error))
      ),
      kill: (killOptions) =>
        managed
          .terminate({
            gracefulSignal: killOptions?.killSignal as NodeJS.Signals | undefined,
            graceMs:
              killOptions?.killSignal === 'SIGKILL'
                ? 0
                : Duration.toMillis(
                    Duration.fromInputUnsafe(killOptions?.forceKillAfter ?? '2 seconds')
                  ),
            killWaitMs: 2_000,
          })
          .pipe(Effect.mapError((error) => platformFailure('kill', error))),
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.sync(() => {
        managed.child.unref();
        referenced = false;
        return Effect.sync(() => {
          managed.child.ref();
          referenced = true;
        });
      }),
    });
    if (Stream.isStream(stdin)) {
      yield* Stream.run(stdin, input).pipe(
        Effect.catch(() => Effect.void),
        Effect.forkScoped
      );
    }
    return Object.assign(handle, { [processDetails]: managed });
  });
  const spawnCommand = (command: Command.Command) =>
    Effect.acquireUseRelease(
      Effect.flatMap(Effect.scope, Scope.fork),
      (acquisitionScope) => Scope.provide(spawnInScope(command), acquisitionScope),
      (acquisitionScope, exit) =>
        Exit.isFailure(exit) ? Scope.close(acquisitionScope, exit) : Effect.void
    );
  return ChildProcessSpawner.make(spawnCommand);
};

/** Official process service with Lody's bounded process-tree backend. */
export const ProcessSpawnerLive = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.map(NodeProcess, makeSpawner)
);

const processCommand = (
  spec: SpawnSpec,
  releasePolicy: TerminationPolicy,
  preserveOnSuccess = false
): Command.Command => {
  const jobSpec: SpawnSpec = preserveOnSuccess
    ? { ...spec, preserveDescendantsOnSuccess: true }
    : spec;
  const stdio = Array.isArray(jobSpec.options.stdio)
    ? jobSpec.options.stdio
    : [jobSpec.options.stdio, jobSpec.options.stdio, jobSpec.options.stdio];
  const io = (value: unknown): 'ignore' | 'pipe' | 'inherit' | undefined =>
    value === 'ignore' || value === 'pipe' || value === 'inherit' ? value : undefined;
  const options: Command.CommandOptions = {
    cwd:
      typeof jobSpec.options.cwd === 'string' || jobSpec.options.cwd === undefined
        ? jobSpec.options.cwd
        : fileURLToPath(jobSpec.options.cwd),
    env: jobSpec.options.env,
    extendEnv: false,
    shell: jobSpec.options.shell,
    windowsHide: jobSpec.options.windowsHide,
    detached:
      process.platform === 'win32' ? jobSpec.windowsDetached === true : jobSpec.processGroup,
    stdin: io(stdio[0]),
    stdout: io(stdio[1]),
    stderr: io(stdio[2]),
    forceKillAfter: releasePolicy.graceMs,
    killSignal:
      releasePolicy.graceMs === 0
        ? 'SIGKILL'
        : (releasePolicy.gracefulSignal as Command.Signal | undefined),
  };
  return Object.assign(Command.make(jobSpec.command, jobSpec.args, options), {
    [spawnDetails]: { spec: jobSpec, releasePolicy, preserveOnSuccess },
  });
};

/** A process always belongs to the caller's Scope; acquisition and release are atomic. */
export const spawnProcess = Effect.fnUntraced(function* (
  spec: SpawnSpec,
  releasePolicy: TerminationPolicy = { graceMs: 2_000, killWaitMs: 2_000 }
): Effect.fn.Return<
  ManagedProcess,
  SpawnFailed,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const handle = yield* spawner.spawn(processCommand(spec, releasePolicy)).pipe(
    Effect.catchCause((cause) =>
      Effect.failCause(
        Cause.map(cause, (error) =>
          error.cause instanceof SpawnFailed
            ? error.cause
            : new SpawnFailed({
                command: spec.command,
                message: error.message,
                cause: error.cause,
              })
        )
      )
    )
  );
  if (!(processDetails in handle))
    return yield* Effect.fail(
      new SpawnFailed({
        command: spec.command,
        message: 'Raw process handles require the Lody process backend',
        cause: null,
      })
    );
  return (handle as ProcessHandleWithDetails)[processDetails];
});

export class ProcessIpcError extends Data.TaggedError('ProcessIpcError')<{ cause: unknown }> {}

export const spawnIpcChild = Effect.fnUntraced(function* (spec: {
  command: string;
  args: readonly string[];
  options?: Pick<SpawnOptions, 'cwd' | 'env' | 'windowsHide'>;
}) {
  const inbox = yield* Queue.bounded<unknown, ProcessIpcError | Cause.Done>(256);
  const lines: string[] = [];
  let bytes = 0;
  const capture = (source: NodeJS.ReadableStream | null) => {
    let pending = Buffer.alloc(0);
    const flush = () => {
      let line = pending.toString('utf8');
      if (Buffer.byteLength(line) > 16384) {
        const encoded = Buffer.from(line);
        let end = 16384;
        while ((encoded.readUInt8(end) & 0xc0) === 0x80) end--;
        line = encoded.toString('utf8', 0, end);
      }
      pending = Buffer.alloc(0);
      lines.push(line);
      bytes += Buffer.byteLength(line);
      while (lines.length > 500 || bytes > 262144) bytes -= Buffer.byteLength(lines.shift()!);
    };
    source
      ?.on('data', (chunk: Buffer) => {
        let start = 0;
        while (start < chunk.length) {
          const end = chunk.indexOf(10, start);
          const limit = Math.min(end < 0 ? chunk.length : end, start + 16384 - pending.length);
          if (limit > start) pending = Buffer.concat([pending, chunk.subarray(start, limit)]);
          if (end < 0) break;
          flush();
          start = end + 1;
        }
      })
      .once('end', () => {
        if (pending.length) flush();
      });
  };
  const managed = yield* spawnProcess({
    ...spec,
    processGroup: true,
    options: { ...spec.options, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
    onSpawned(child) {
      capture(child.stdout);
      capture(child.stderr);
      child.on('message', (message) => {
        if (!Queue.offerUnsafe(inbox, message))
          Queue.failCauseUnsafe(
            inbox,
            Cause.fail(new ProcessIpcError({ cause: new Error('IPC receive backlog exceeded') }))
          );
      });
      child.once('error', (cause) =>
        Queue.failCauseUnsafe(inbox, Cause.fail(new ProcessIpcError({ cause })))
      );
      child.once('disconnect', () => Queue.endUnsafe(inbox));
      child.once('close', () => Queue.endUnsafe(inbox));
    },
  });
  return {
    pid: yield* managed.started,
    messages: Stream.fromQueue(inbox),
    exit: managed.closed,
    ringBuffer: Effect.sync((): readonly string[] => lines.slice()),
    send: (message: Parameters<ChildProcess['send']>[0]) =>
      Effect.callback<void, ProcessIpcError>((resume) => {
        try {
          managed.child.send(message, (error) =>
            resume(error ? Effect.fail(new ProcessIpcError({ cause: error })) : Effect.void)
          );
        } catch (cause) {
          resume(Effect.fail(new ProcessIpcError({ cause })));
        }
      }),
  };
});

// ---- command --------------------------------------------------

/** Node's `execFile` default, so migrated callers keep their output ceiling. */
export const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;

/**
 * How a command is ended when its caller stops waiting (timeout, interrupt,
 * output limit). The SIGTERM grace is what lets git remove its `index.lock`
 * (and hooks clean up) instead of leaving the repository locked.
 */
const ABANDONED_COMMAND_POLICY: TerminationPolicy = { graceMs: 2_000, killWaitMs: 2_000 };

/**
 * For a read-only probe with a tight budget (memory pressure, process table,
 * login shell): it holds no lock worth a grace period, and its caller should
 * not wait seconds past its own timeout for one.
 */
export const READ_ONLY_ABANDON_POLICY: TerminationPolicy = { graceMs: 0, killWaitMs: 1_000 };

export interface CommandSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Written to stdin, which is then closed. Without it stdin is ignored. */
  readonly input?: string | Buffer;
  /** Ends the whole process tree and fails with `CommandTimedOut` when exceeded. */
  readonly timeout?: Duration.Input;
  /** Combined ceiling per stream; exceeding it fails with `CommandOutputTooLarge`. */
  readonly maxOutputBytes?: number;
  /** Completes early with exit 0 when stdout matches; Scope still terminates the tree under `abandonPolicy`. */
  readonly completeWhenStdout?: (stdout: Buffer) => boolean;
  /** Runs right after the OS call, for a caller that must record the pid. */
  readonly onSpawned?: (child: ChildProcess) => void;
  /**
   * How the tree ends when the caller stops waiting. The default gives SIGTERM
   * a grace period (git removes its index.lock); a read-only probe may pass
   * `READ_ONLY_ABANDON_POLICY` so its timeout is not stretched by seconds.
   */
  readonly abandonPolicy?: TerminationPolicy;
}

export interface CommandOutput extends ProcessExit {
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

export class CommandTimedOut extends Data.TaggedError('CommandTimedOut')<{
  readonly command: string;
  readonly message: string;
}> {}

export class CommandOutputTooLarge extends Data.TaggedError('CommandOutputTooLarge')<{
  readonly command: string;
  readonly message: string;
}> {}

/**
 * A command that exited unsuccessfully. Carries what `execFile` rejected with,
 * so callers that classify git or gh failures by stderr keep working.
 */
export class CommandFailed extends Data.TaggedError('CommandFailed')<{
  readonly command: string;
  readonly args: readonly string[];
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly message: string;
}> {}

export class CommandIoFailed extends Data.TaggedError('CommandIoFailed')<{
  readonly command: string;
  readonly message: string;
  readonly cause: unknown;
}> {}

export type RunCommandError =
  | SpawnFailed
  | CommandTimedOut
  | CommandOutputTooLarge
  | CommandIoFailed;

const describe = (spec: Pick<CommandSpec, 'command' | 'args'>) =>
  [spec.command, ...spec.args].join(' ');

/**
 * Run a command to completion and collect its output, whatever its exit status.
 * The command leads its own process tree. A caller that stops waiting (timeout,
 * interruption, output over the limit) ends that whole tree; a command that
 * exits on its own keeps whatever it deliberately left running, as `execFile`
 * did (daemons such as an fsmonitor or an agent socket).
 */
export const runCommand = (
  spec: CommandSpec
): Effect.Effect<CommandOutput, RunCommandError, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const maxBytes = spec.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
      const command = processCommand(
        {
          command: spec.command,
          args: spec.args,
          options: {
            cwd: spec.cwd,
            env: spec.env,
            stdio: [spec.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
          },
          processGroup: true,
          onSpawned: spec.onSpawned,
        },
        spec.abandonPolicy ?? ABANDONED_COMMAND_POLICY,
        spec.completeWhenStdout === undefined
      );
      const handle = yield* spawner.spawn(command).pipe(
        Effect.catchCause((cause) =>
          Effect.failCause(
            Cause.map(cause, (error) =>
              error.cause instanceof SpawnFailed
                ? error.cause
                : new SpawnFailed({
                    command: spec.command,
                    message: error.message,
                    cause: error.cause,
                  })
            )
          )
        )
      );
      const early = spec.completeWhenStdout ? yield* Deferred.make<CommandOutput>() : undefined;
      const collect = Effect.fnUntraced(function* (
        stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
        onSnapshot?: (stdout: Buffer) => boolean
      ) {
        let bytes = 0;
        const chunks: Buffer[] = [];
        yield* Stream.runForEach(stream, (chunk) =>
          Effect.suspend(() => {
            bytes += chunk.byteLength;
            if (bytes > maxBytes)
              return Effect.fail(
                new CommandOutputTooLarge({
                  command: spec.command,
                  message: `${describe(spec)} wrote more than ${maxBytes} bytes to one stream`,
                })
              );
            chunks.push(Buffer.from(chunk));
            if (onSnapshot && early) {
              const snapshot = Buffer.concat(chunks);
              if (onSnapshot(snapshot)) {
                Deferred.doneUnsafe(
                  early,
                  Effect.succeed({
                    code: 0,
                    signal: null,
                    stdout: snapshot,
                    stderr: Buffer.alloc(0),
                  })
                );
              }
            }
            return Effect.void;
          })
        ).pipe(
          Effect.mapError((error) =>
            error instanceof CommandOutputTooLarge
              ? error
              : new CommandIoFailed({
                  command: spec.command,
                  message: error.message,
                  cause: error,
                })
          )
        );
        return Buffer.concat(chunks);
      });
      if (spec.input !== undefined) {
        yield* Stream.run(
          Stream.make(Buffer.isBuffer(spec.input) ? spec.input : Buffer.from(spec.input)),
          handle.stdin
        ).pipe(
          Effect.catch(() => Effect.void),
          Effect.forkScoped
        );
      }
      const wait = Effect.gen(function* () {
        const [stdout, stderr] = yield* Effect.all(
          [collect(handle.stdout, spec.completeWhenStdout), collect(handle.stderr)],
          { concurrency: 'unbounded' }
        );
        const exit = yield* processDetails in handle
          ? (handle as ProcessHandleWithDetails)[processDetails].closed
          : handle.exitCode.pipe(
              Effect.map((code) => ({ code: code as number, signal: null })),
              Effect.mapError(
                (error) =>
                  new CommandIoFailed({
                    command: spec.command,
                    message: error.message,
                    cause: error,
                  })
              )
            );
        return { ...exit, stdout, stderr };
      });
      const outcome = early ? Effect.raceFirst(wait, Deferred.await(early)) : wait;
      return yield* spec.timeout
        ? outcome.pipe(
            Effect.timeoutOrElse({
              duration: spec.timeout,
              orElse: () =>
                Effect.fail(
                  new CommandTimedOut({
                    command: spec.command,
                    message: `${describe(spec)} did not finish within ${Duration.format(Duration.fromInputUnsafe(spec.timeout!))}`,
                  })
                ),
            })
          )
        : outcome;
    })
  );

const toCommandFailed = (spec: CommandSpec, output: CommandOutput) =>
  new CommandFailed({
    command: spec.command,
    args: spec.args,
    code: output.code,
    signal: output.signal,
    stdout: output.stdout.toString('utf8'),
    stderr: output.stderr.toString('utf8'),
    message: `${describe(spec)} failed (${output.signal ?? `exit ${output.code}`}): ${output.stderr.toString('utf8').trim()}`,
  });

/** `runCommand`, failing with `CommandFailed` unless the command exits 0. */
export const runCommandOk = (
  spec: CommandSpec
): Effect.Effect<
  CommandOutput,
  RunCommandError | CommandFailed,
  ChildProcessSpawner.ChildProcessSpawner
> =>
  Effect.flatMap(runCommand(spec), (output) =>
    output.code === 0 && output.signal === null
      ? Effect.succeed(output)
      : Effect.fail(toCommandFailed(spec, output))
  );

/**
 * Blocking variant for callers that are synchronous by contract. It stalls the
 * daemon's event loop for the command's whole run, so it requires a timeout;
 * prefer `runCommand` wherever the caller can await.
 */
export const runCommandSync = Effect.fnUntraced(function* (
  spec: CommandSpec & { readonly timeout: Duration.Input }
): Effect.fn.Return<CommandOutput, RunCommandError, NodeProcess> {
  const np = yield* NodeProcess;
  const timeoutMs = Duration.toMillis(Duration.fromInputUnsafe(spec.timeout));
  const result = np.spawnSync(spec.command, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    input: spec.input,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    maxBuffer: spec.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
    windowsHide: true,
    stdio: [spec.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  const errorCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
  if (errorCode === 'ETIMEDOUT') {
    return yield* Effect.fail(
      new CommandTimedOut({
        command: spec.command,
        message: `${describe(spec)} did not finish within ${timeoutMs}ms`,
      })
    );
  }
  if (errorCode === 'ENOBUFS') {
    return yield* Effect.fail(
      new CommandOutputTooLarge({
        command: spec.command,
        message: `${describe(spec)} wrote more than its output limit`,
      })
    );
  }
  if (result.error) {
    return yield* Effect.fail(
      new SpawnFailed({
        command: spec.command,
        message: `Failed to spawn ${spec.command}: ${formatErrorMessage(result.error)}`,
        cause: result.error,
      })
    );
  }
  return {
    code: result.status,
    signal: result.signal,
    stdout: result.stdout ?? Buffer.alloc(0),
    stderr: result.stderr ?? Buffer.alloc(0),
  };
});

/** `runCommandSync`, failing with `CommandFailed` unless the command exits 0. */
export const runCommandSyncOk = (
  spec: CommandSpec & { readonly timeout: Duration.Input }
): Effect.Effect<CommandOutput, RunCommandError | CommandFailed, NodeProcess> =>
  Effect.flatMap(runCommandSync(spec), (output) =>
    output.code === 0 && output.signal === null
      ? Effect.succeed(output)
      : Effect.fail(toCommandFailed(spec, output))
  );

/**
 * What `kill(pid, 0)` says about a pid: `ours` (a live process we may signal),
 * `foreign` (a live process owned by another user: EPERM), or `missing`.
 */
export type PidState = 'ours' | 'foreign' | 'missing';

export const probePid = (pid: number): Effect.Effect<PidState, never, NodeProcess> =>
  Effect.map(NodeProcess, (np) => {
    try {
      np.kill(pid, 0);
      return 'ours';
    } catch (error) {
      return (error as NodeJS.ErrnoException | undefined)?.code === 'EPERM' ? 'foreign' : 'missing';
    }
  });

/** Whether any process has this pid, including one owned by another user. */
export const isPidAlive = (pid: number): Effect.Effect<boolean, never, NodeProcess> =>
  Effect.map(probePid(pid), (state) => state !== 'missing');

/** Extract field 22 (`starttime`) from `/proc/<pid>/stat`, parsing past the last `)`. */
export const parseLinuxProcStatStarttime = (stat: string): string | null => {
  const rparen = stat.lastIndexOf(')');
  if (rparen < 0) return null;
  const rest = stat.slice(rparen + 1).trim();
  if (!rest) return null;
  const starttime = rest.split(/\s+/u)[19];
  return starttime && /^\d+$/u.test(starttime) ? starttime : null;
};

const formatLinuxProcStartIdentity = (stat: string, bootId: string): string | null => {
  const starttime = parseLinuxProcStatStarttime(stat);
  const trimmedBootId = bootId.trim();
  return starttime && trimmedBootId ? `${trimmedBootId}:${starttime}` : null;
};

const PROCESS_START_IDENTITY_TIMEOUT = Duration.seconds(2);

/**
 * Stable per-process start identity for PID-reuse detection, or `null` when
 * unavailable on the current platform or the process does not exist.
 */
export const readProcessStartIdentity = Effect.fnUntraced(function* (
  pid: number
): Effect.fn.Return<string | null, never, NodeProcess | ChildProcessSpawner.ChildProcessSpawner> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const np = yield* NodeProcess;
  if (np.platform === 'linux') {
    const readProc = (filePath: string): string | null => {
      try {
        return np.readProcFile ? np.readProcFile(filePath) : readFileSync(filePath, 'utf8');
      } catch {
        return null;
      }
    };
    const stat = readProc(`/proc/${pid}/stat`);
    const bootId = readProc('/proc/sys/kernel/random/boot_id');
    return stat !== null && bootId !== null ? formatLinuxProcStartIdentity(stat, bootId) : null;
  }
  if (np.platform === 'darwin') {
    const result = yield* Effect.result(
      runCommand({
        command: 'ps',
        args: ['-o', 'lstart=', '-p', String(pid)],
        timeout: PROCESS_START_IDENTITY_TIMEOUT,
        maxOutputBytes: 4096,
        abandonPolicy: READ_ONLY_ABANDON_POLICY,
      })
    );
    if (Result.isFailure(result)) return null;
    const { code, signal, stdout } = result.success;
    if (code !== 0 || signal !== null) return null;
    const lstart = stdout.toString('utf8').trim();
    return lstart && !lstart.includes('\n') ? lstart : null;
  }
  return null;
});

// ---- promise facades ----------------------------------------------------

/*
 * TEMPORARY doors for Promise code that has not become an Effect yet. Each
 * caller is deleted from this list when its own layer migrates; see
 * `.agents/docs/cli-effect-ts.md#temporary-promise-facades`. Failures reject
 * with the typed error itself (`Cause.squash`), and a spawn failure with the
 * raw OS error (`code: 'ENOENT'`), as the callers' old `child_process` code did.
 */

export interface ProcessFacadeOptions {
  /**
   * Where `Effect.log*` from the process layer goes. When omitted, warnings
   * (a tree that could not be terminated) go to the console, never nowhere.
   */
  readonly loggerLayer?: Layer.Layer<never>;
  readonly nodeProcess?: NodeProcessApi;
  /** Cancellation from a legacy Promise entry point; Effect callers use the service directly. */
  readonly signal?: AbortSignal;
}

/** @deprecated The temporary legacy execution contract; native Effect callers use the core API. */
export type ProcessRunnerLegacy = <A, E>(
  effect: Effect.Effect<A, E, NodeProcess | ChildProcessSpawner.ChildProcessSpawner>
) => Promise<A>;

export const processLayer = (
  options: ProcessFacadeOptions
): Layer.Layer<NodeProcess | ChildProcessSpawner.ChildProcessSpawner> =>
  Layer.provideMerge(
    ProcessSpawnerLive,
    Layer.merge(
      Layer.succeed(NodeProcess, options.nodeProcess ?? nodeProcessLive),
      options.loggerLayer ?? Layer.succeed(References.MinimumLogLevel, 'Warn')
    )
  );

/**
 * @deprecated Only for unmigrated Promise callers. New Effect workflows compose
 * core Effects and leave execution to their owning application entry point.
 */
export const runPromiseSquashedLegacy = <A, E>(
  effect: Effect.Effect<A, E>,
  options?: Effect.RunOptions
): Promise<A> =>
  Effect.runPromiseExit(effect, options).then((exit) => {
    if (Exit.isSuccess(exit)) return exit.value;
    throw squashProcessFailure(exit.cause);
  });

const runSyncSquashed = <A, E>(effect: Effect.Effect<A, E>): A => {
  const exit = Effect.runSyncExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
};

/** The raw OS error behind a `SpawnFailed` (ENOENT, EACCES), which callers classify. */
export const unwrapSpawnFailure = (error: unknown): unknown =>
  error instanceof SpawnFailed && error.cause instanceof Error ? error.cause : error;

/**
 * @deprecated Only for unmigrated Promise callers. New Effect workflows compose
 * core process APIs and leave execution to their owning application entry point.
 */
export const makeProcessRunnerLegacy = (options: ProcessFacadeOptions): ProcessRunnerLegacy => {
  const layer = processLayer(options);
  return (effect) =>
    runPromiseSquashedLegacy(Effect.provide(effect, layer), { signal: options.signal });
};

export interface CommandText {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

const toText = (output: CommandOutput): CommandText => ({
  code: output.code,
  signal: output.signal,
  stdout: output.stdout.toString('utf8'),
  stderr: output.stderr.toString('utf8'),
});

/**
 * `runCommand` / `runCommandOk` for Promise callers. `check: 'exit-0'` rejects
 * with `CommandFailed` on a non-zero exit, like `execFile`; `check: 'none'`
 * resolves with any exit status.
 * @deprecated Only for unmigrated Promise callers. Compose runCommand/runCommandOk
 * in new Effect workflows and execute once at the owning application entry point.
 */
export const runCommandTextLegacy = async (
  spec: CommandSpec & { readonly check: 'exit-0' | 'none' },
  options: ProcessFacadeOptions = {}
): Promise<CommandText> => {
  const run = makeProcessRunnerLegacy(options);
  try {
    return toText(await run(spec.check === 'exit-0' ? runCommandOk(spec) : runCommand(spec)));
  } catch (error) {
    throw unwrapSpawnFailure(error);
  }
};

/**
 * `runCommandSync` for synchronous callers; blocks the event loop.
 * @deprecated Only for unmigrated synchronous callers. Compose runCommandSync
 * or runCommandSyncOk in new Effect workflows; execution belongs at the entry point.
 */
export const runCommandTextSyncLegacy = (
  spec: CommandSpec & {
    readonly timeout: Duration.Input;
    readonly check: 'exit-0' | 'none';
  },
  options: ProcessFacadeOptions = {}
): CommandText => {
  const effect = spec.check === 'exit-0' ? runCommandSyncOk(spec) : runCommandSync(spec);
  try {
    return toText(runSyncSquashed(Effect.provide(effect, processLayer(options))));
  } catch (error) {
    throw unwrapSpawnFailure(error);
  }
};

/** @deprecated The temporary legacy execution contract; native Effect callers use the core API. */
export interface ProcessHandleLegacy {
  readonly child: ChildProcess;
  /** Resolves with the root's exit; never rejects. */
  readonly exited: Promise<ProcessExit>;
  /** Terminate the whole tree; rejects with `TerminationFailed` if it survives. */
  terminate(policy: TerminationPolicy): Promise<void>;
}

/**
 * `spawnProcess` for long-lived children owned by Promise code. Synchronous
 * like `spawn`: an asynchronous start failure arrives on `child`'s `error`
 * event, and `exited` then resolves with nulls.
 * @deprecated Only for unmigrated callers that manually own raw Node handles.
 * New Effect workflows acquire spawnProcess in Scope and run at their entry point.
 */
export const startProcessLegacy = (
  spec: SpawnSpec,
  options: ProcessFacadeOptions = {}
): ProcessHandleLegacy => {
  options.signal?.throwIfAborted();
  let managed: ManagedProcess;
  try {
    managed = runSyncSquashed(Effect.provide(acquireProcess(spec), processLayer(options)));
  } catch (error) {
    throw unwrapSpawnFailure(error);
  }
  // Cleanup must still run after the caller's cancellation signal is aborted.
  const run = makeProcessRunnerLegacy({ ...options, signal: undefined });
  const abort = () => {
    void run(managed.terminate(READ_ONLY_ABANDON_POLICY)).catch((error) =>
      run(
        Effect.logWarning(
          `Cancelled legacy process could not be terminated: ${formatErrorMessage(error)}`
        )
      )
    );
  };
  if (managed.setupFailure) {
    signalChildTreeNowLegacy(
      managed.child,
      'SIGKILL',
      { processGroup: spec.processGroup },
      options
    );
    throw unwrapSpawnFailure(managed.setupFailure);
  }
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  return {
    child: managed.child,
    exited: runPromiseSquashedLegacy(managed.exited),
    terminate: (policy) =>
      run(managed.terminate(policy)).then(() => {
        options.signal?.removeEventListener('abort', abort);
      }),
  };
};

/**
 * End an existing child's whole tree (its group when it was started detached).
 * @deprecated Only for unmigrated Promise callers. Compose childProcessTree and
 * terminateTree in new Effect workflows and execute at the owning entry point.
 */
export const terminateChildTreeLegacy = (
  child: ChildProcess,
  policy: TerminationPolicy & { readonly processGroup: boolean },
  options: ProcessFacadeOptions = {}
): Promise<void> =>
  makeProcessRunnerLegacy(options)(
    Effect.flatMap(childProcessTree(child, { processGroup: policy.processGroup }), (tree) =>
      terminateTree(tree, policy)
    )
  );

/**
 * Send one signal to a child's tree without waiting, for `process.on('exit')`
 * handlers that cannot await. The signal (and a Windows `taskkill`) starts
 * before this returns; nothing confirms the tree is gone, so prefer
 * `terminateChildTreeLegacy` wherever the caller can wait.
 * @deprecated Only for existing synchronous exit hooks that cannot await.
 * New Effect workflows compose tree termination under their owning Scope.
 */
export const signalChildTreeNowLegacy = (
  child: ChildProcess,
  signal: TreeSignal,
  target: { readonly processGroup: boolean },
  options: ProcessFacadeOptions = {}
): void => {
  // Run synchronously: a forked fiber would send nothing before the process
  // exits. A Windows `taskkill` is spawned inside the synchronous step and runs
  // to completion on its own, so the async remainder may be abandoned here.
  Effect.runSyncExit(
    Effect.provide(
      Effect.flatMap(childProcessTree(child, target), (tree) => tree.signal(signal)).pipe(
        Effect.catch((error) => Effect.logWarning(error.message))
      ),
      processLayer(options)
    )
  );
};

/**
 * End a process known only by pid (see `pidTree`) under `policy`.
 * @deprecated Only for unmigrated Promise callers. Compose pidTree and
 * terminateTree in new Effect workflows and execute at the owning entry point.
 */
export const terminatePidLegacy = (
  pid: number,
  policy: TerminationPolicy,
  options: ProcessFacadeOptions = {}
): Promise<void> =>
  makeProcessRunnerLegacy(options)(
    Effect.flatMap(NodeProcess, (np) => terminateTree(pidTree(np, pid), policy))
  );

/**
 * @deprecated Only for unmigrated synchronous callers. Compose isPidAlive in
 * new Effect workflows and execute at the owning application entry point.
 */
export const isPidAliveSyncLegacy = (pid: number, options: ProcessFacadeOptions = {}): boolean =>
  runSyncSquashed(Effect.provide(isPidAlive(pid), processLayer(options)));

/**
 * @deprecated Only for unmigrated synchronous callers. Compose probePid in
 * new Effect workflows and execute at the owning application entry point.
 */
export const probePidSyncLegacy = (pid: number, options: ProcessFacadeOptions = {}): PidState =>
  runSyncSquashed(Effect.provide(probePid(pid), processLayer(options)));

/**
 * @deprecated Only for unmigrated Promise callers. Compose
 * readProcessStartIdentity in new Effect workflows and execute at the owning
 * application entry point.
 */
export const readProcessStartIdentityLegacy = (
  pid: number,
  options: ProcessFacadeOptions = {}
): Promise<string | null> => makeProcessRunnerLegacy(options)(readProcessStartIdentity(pid));
