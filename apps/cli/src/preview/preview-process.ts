import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import { endianness } from 'node:os';
import { Effect } from 'effect';
import { isLoopbackPreviewHost, type PreviewTarget } from '@lody/shared';
import { NodeProcess, pidTree, runCommand, terminateTree } from '@lody/shared/node/process';
import { platformLayer } from '@/platform/process-options';
import type { Logger } from '@/utils/logger';

const ALLOWED = /^(127\.0\.0\.1|::1|\[::1\]|localhost|\*|0\.0\.0\.0|::|\[::\])$/;
const POLICY = { graceMs: 3_000, killWaitMs: 2_000 } as const;
const isAddr = (addr: string, port: number) => {
  const s = addr.trim().toLowerCase();
  const i = s.lastIndexOf(':');
  return i > 0 && Number(s.slice(i + 1)) === port && ALLOWED.test(s.slice(0, i));
};
export function parseLsofListeningPids(out: string, o: { port: number; uid?: number }): number[] {
  const pids = new Set<number>();
  let pid: number | null = null;
  let uid: number | null = null;
  for (const raw of out.split(/\r?\n/)) {
    const s = raw.trim();
    const v = s.slice(1);
    const n = Number(v);
    if (s[0] === 'p') ((pid = Number.isSafeInteger(n) && n > 1 ? n : null), (uid = null));
    else if (s[0] === 'u') uid = Number.isSafeInteger(n) && n >= 0 ? n : null;
    else if (
      s[0] === 'n' &&
      pid &&
      (o.uid === undefined || uid === o.uid) &&
      !v.includes('->') &&
      isAddr(v, o.port)
    )
      pids.add(pid);
  }
  return [...pids];
}
export function parseSsListeningPids(out: string, port: number): number[] {
  const pids = new Set<number>();
  for (const raw of out.split(/\r?\n/)) {
    const s = raw.trim();
    if (!isAddr(s.split(/\s+/)[3] ?? '', port)) continue;
    for (const m of s.matchAll(/\bpid=(\d+)\b/g)) if (Number(m[1]) > 1) pids.add(Number(m[1]));
  }
  return [...pids];
}
export const parseWindowsListeningPids = (out: string): number[] => {
  const pids = new Set<number>();
  for (const s of out.split(/\r?\n/))
    if (/^\d+$/.test(s.trim()) && Number(s) > 4) pids.add(Number(s));
  return [...pids];
};
function isAllowedProcNetAddr(hexIp: string, ipv6: boolean, le: boolean): boolean {
  const ip = hexIp.toUpperCase();
  if (!ipv6) {
    if (ip.length !== 8 || !/^[0-9A-F]{8}$/.test(ip)) return false;
    if (ip === '00000000') return true;
    const firstOctet = parseInt(le ? ip.slice(6, 8) : ip.slice(0, 2), 16);
    return firstOctet === 127;
  }
  if (ip.length !== 32 || !/^[0-9A-F]{32}$/.test(ip)) return false;
  if (ip === '00000000000000000000000000000000') return true;
  const loopback6 = le ? '00000000000000000000000001000000' : '00000000000000000000000000000001';
  if (ip === loopback6) return true;
  const v4MappedPrefix = le ? '0000000000000000FFFF0000' : '00000000000000000000FFFF';
  return ip.startsWith(v4MappedPrefix) && isAllowedProcNetAddr(ip.slice(24), false, le);
}
export function parseProcNetTcpInodes(
  out: string,
  o: { port: number; uid?: number; ipv6?: boolean; littleEndian?: boolean }
): Set<string> {
  const inodes = new Set<string>();
  const le = o.littleEndian ?? endianness() === 'LE';
  for (const raw of out.split(/\r?\n/)) {
    const cols = raw.trim().split(/\s+/);
    if (cols.length < 10 || cols[3] !== '0A') continue;
    const local = cols[1] ?? '';
    const colon = local.lastIndexOf(':');
    if (colon <= 0) continue;
    const parsedPort = Number.parseInt(local.slice(colon + 1), 16);
    if (parsedPort !== o.port) continue;
    if (!isAllowedProcNetAddr(local.slice(0, colon), Boolean(o.ipv6), le)) continue;
    if (o.uid !== undefined && Number(cols[7]) !== o.uid) continue;
    const inode = cols[9];
    if (inode && /^\d+$/.test(inode) && inode !== '0') inodes.add(inode);
  }
  return inodes;
}
async function findListeningPidsFromProc(
  port: number,
  uid: number | undefined,
  signal?: AbortSignal
): Promise<number[]> {
  if (process.platform !== 'linux') return [];
  const [tcp4, tcp6] = await Promise.all([
    readFile('/proc/net/tcp', 'utf8').catch(() => ''),
    readFile('/proc/net/tcp6', 'utf8').catch(() => ''),
  ]);
  const inodes = new Set<string>([
    ...parseProcNetTcpInodes(tcp4, { port, uid, ipv6: false }),
    ...parseProcNetTcpInodes(tcp6, { port, uid, ipv6: true }),
  ]);
  if (inodes.size === 0) return [];
  const entries = await readdir('/proc').catch(() => [] as string[]);
  const pids: number[] = [];
  for (const name of entries) {
    if (signal?.aborted) break;
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (!Number.isSafeInteger(pid) || pid <= 1) continue;
    if (uid !== undefined) {
      const st = await lstat(`/proc/${pid}`).catch(() => null);
      if (!st || st.uid !== uid) continue;
    }
    const fds = await readdir(`/proc/${pid}/fd`).catch(() => [] as string[]);
    for (const fd of fds) {
      const link = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => '');
      const m = /^socket:\[(\d+)\]$/.exec(link);
      if (m?.[1] && inodes.has(m[1])) {
        pids.push(pid);
        break;
      }
    }
  }
  return pids;
}
async function readLinuxProcParentPid(pid: number): Promise<number | null> {
  const status = await readFile(`/proc/${pid}/status`, 'utf8').catch(() => '');
  const m = /^PPid:\s*(\d+)/m.exec(status);
  const next = m?.[1] ? Number(m[1]) : NaN;
  return Number.isSafeInteger(next) && next > 1 ? next : null;
}
const runFx = <A, E, R>(fx: Effect.Effect<A, E, R>, signal?: AbortSignal) =>
  Effect.runPromise(Effect.provide(fx, platformLayer({}) as never) as Effect.Effect<A, E>, {
    signal,
  });
const execText = (command: string, args: string[], signal?: AbortSignal, timeout = 5_000) =>
  runFx(runCommand({ command, args, timeout, maxOutputBytes: 1024 * 1024 }), signal).then(
    (r) => ({ code: r.code, stdout: r.stdout.toString('utf8') }),
    () => null
  );
async function collectProtectedPids(signal?: AbortSignal) {
  const pids = new Set<number>(process.ppid > 1 ? [process.pid, process.ppid] : [process.pid]);
  if (process.platform === 'win32') return pids;
  for (let i = 0, cur = process.ppid; i < 16 && cur > 1; i += 1) {
    const next = await readParentPid(cur, signal);
    if (!next || next <= 1 || pids.has(next)) break;
    pids.add((cur = next));
  }
  return pids;
}
async function findListeningPids(port: number, signal?: AbortSignal) {
  if (process.platform === 'win32') {
    const ps = `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess`;
    const r = await execText(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', ps],
      signal
    );
    return r?.code === 0 ? parseWindowsListeningPids(r.stdout) : [];
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const args = ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'pun'];
  const lsof =
    (await execText('lsof', args, signal)) ??
    (process.platform === 'darwin' ? await execText('/usr/sbin/lsof', args, signal) : null);
  if (lsof) return lsof.code === 0 ? parseLsofListeningPids(lsof.stdout, { port, uid }) : [];
  const ss = process.platform === 'linux' ? await execText('ss', ['-H', '-ltnp'], signal) : null;
  if (ss?.code === 0) {
    const pids = parseSsListeningPids(ss.stdout, port);
    if (uid === undefined) return pids;
    const owned: number[] = [];
    for (const pid of pids) {
      const txt = await readFile(`/proc/${pid}/status`, 'utf8').catch(() => '');
      const m = /^Uid:\s+(\d+)/m.exec(txt);
      if (m && Number(m[1]) === uid) owned.push(pid);
    }
    return owned;
  }
  if (process.platform === 'linux') return await findListeningPidsFromProc(port, uid, signal);
  return [];
}
async function readParentPid(pid: number, signal?: AbortSignal): Promise<number | null> {
  if (process.platform === 'win32') {
    const ps = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ParentProcessId`;
    const res = await execText(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', ps],
      signal,
      2_000
    );
    const next = res?.code === 0 ? Number(res.stdout.trim()) : NaN;
    return Number.isSafeInteger(next) && next > 1 ? next : null;
  }
  if (process.platform === 'linux') {
    const procParent = await readLinuxProcParentPid(pid);
    if (procParent !== null) return procParent;
  }
  const res = await execText('ps', ['-o', 'ppid=', '-p', String(pid)], signal, 2_000);
  const next = res?.code === 0 ? Number(res.stdout.trim()) : NaN;
  return Number.isSafeInteger(next) && next > 1 ? next : null;
}

async function isProvablyOwnedPid(
  pid: number,
  ownedRoots: ReadonlySet<number>,
  protectedPids: ReadonlySet<number>,
  signal?: AbortSignal
): Promise<boolean> {
  if (protectedPids.has(pid) || ownedRoots.size === 0) return false;
  if (ownedRoots.has(pid)) return true;
  const visited = new Set<number>([pid]);
  let cur = pid;
  for (let i = 0; i < 16; i += 1) {
    const parent = await readParentPid(cur, signal);
    if (!parent || visited.has(parent) || protectedPids.has(parent)) return false;
    if (ownedRoots.has(parent)) return true;
    visited.add(parent);
    cur = parent;
  }
  return false;
}

async function terminateListeningPids(
  port: number,
  pids: readonly number[],
  logger?: Logger,
  signal?: AbortSignal
): Promise<{ stoppedPids: number[] }> {
  const stoppedPids: number[] = [];
  let failures = 0;
  for (const pid of pids) {
    try {
      const fx = Effect.flatMap(NodeProcess, (np) => terminateTree(pidTree(np, pid), POLICY));
      await runFx(fx, signal);
      stoppedPids.push(pid);
    } catch (e) {
      failures += 1;
      const msg = e instanceof Error ? e.message : String(e);
      logger?.warn(`Failed to stop preview server process ${pid} on port ${port}: ${msg}`);
    }
  }
  if (failures > 0 && !stoppedPids.length)
    throw new Error(`Unable to stop the server process listening on port ${port}.`);
  return { stoppedPids };
}

/** Stop user-owned loopback server process(es) on an approved target port. Never signals Lody or ancestors. */
export async function stopPreviewTargetProcess(
  target: PreviewTarget,
  o?: { logger?: Logger; signal?: AbortSignal }
): Promise<{ stoppedPids: number[] }> {
  const okPort = Number.isInteger(target.port) && target.port >= 1 && target.port <= 65535;
  if (!isLoopbackPreviewHost(target.host) || !okPort)
    throw new Error('Refusing to stop process for non-loopback or invalid preview target.');
  const [list, prot] = await Promise.all([
    findListeningPids(target.port, o?.signal),
    collectProtectedPids(o?.signal),
  ]);
  return terminateListeningPids(
    target.port,
    list.filter((p) => !prot.has(p)),
    o?.logger,
    o?.signal
  );
}

/**
 * Stop only loopback listener(s) whose ancestry traces to a provably session-owned PID.
 * When ownership cannot be confirmed, returns `{ stoppedPids: [] }` so caller revokes the link only.
 */
export async function stopProvablyOwnedPreviewTargetProcess(
  target: PreviewTarget,
  o: { ownedRootPids: readonly number[]; logger?: Logger; signal?: AbortSignal }
): Promise<{ stoppedPids: number[] }> {
  const okPort = Number.isInteger(target.port) && target.port >= 1 && target.port <= 65535;
  if (!isLoopbackPreviewHost(target.host) || !okPort)
    throw new Error('Refusing to stop process for non-loopback or invalid preview target.');
  const prot = await collectProtectedPids(o.signal);
  const ownedRoots = new Set(
    o.ownedRootPids.filter((p) => Number.isSafeInteger(p) && p > 1 && !prot.has(p))
  );
  if (ownedRoots.size === 0) return { stoppedPids: [] };
  const list = await findListeningPids(target.port, o.signal);
  const ownedListeners: number[] = [];
  for (const pid of list) {
    if (await isProvablyOwnedPid(pid, ownedRoots, prot, o.signal)) ownedListeners.push(pid);
  }
  if (ownedListeners.length === 0) return { stoppedPids: [] };
  return terminateListeningPids(target.port, ownedListeners, o.logger, o.signal);
}
