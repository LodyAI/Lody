import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { doctorCommand } from '@/commands/doctor';
import {
  analyzeSyncLogFiles,
  assertValidSyncLogDate,
  exportSyncLogToZstd,
  formatSyncLogReport,
  resolveSyncLogInputFiles,
  type SyncLogReport,
} from './sync-log-analyzer';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const analyzeScriptPath = path.join(repoRoot, 'scripts', 'analyze-sync-log.mjs');
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

const tempDirs: string[] = [];
const originalLodyDataDir = process.env.LODY_DATA_DIR;
const originalLodyPlatform = process.env.LODY_PLATFORM;

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-sync-log-test-'));
  tempDirs.push(dir);
  return dir;
}

function writeZstLines(filePath: string, lines: readonly string[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const raw = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
  fs.writeFileSync(filePath, zlib.zstdCompressSync(raw));
}

function writeRawLines(filePath: string, lines: readonly string[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
}

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  if (originalLodyDataDir === undefined) {
    delete process.env.LODY_DATA_DIR;
  } else {
    process.env.LODY_DATA_DIR = originalLodyDataDir;
  }
  if (originalLodyPlatform === undefined) {
    delete process.env.LODY_PLATFORM;
  } else {
    process.env.LODY_PLATFORM = originalLodyPlatform;
  }
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('sync-log-analyzer', () => {
  it('reconstructs body_idle_timeout mid-stream retry byte loss from .jsonl.zst', async () => {
    const dir = createTempDir();
    const zstFile = path.join(dir, '2026-12-10.jsonl.zst');
    const baseTs = Date.UTC(2026, 11, 10, 8, 0, 0);

    writeZstLines(zstFile, [
      JSON.stringify({
        v: 1,
        ts: baseTs,
        ev: 'pull_start',
        ns: 'ws-1',
        stream: 'stream-body-idle',
        net: 'wifi',
        trig: 'catch_up',
        from: 100,
        gen: 1,
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 1500,
        ev: 'pull_abort',
        ns: 'ws-1',
        stream: 'stream-body-idle',
        net: 'wifi',
        trig: 'catch_up',
        from: 100,
        rx: 65536,
        committed: false,
        reason: 'body_idle_timeout',
        attempt: 1,
        backoff_ms: 1000,
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 2500,
        ev: 'pull_start',
        ns: 'ws-1',
        stream: 'stream-body-idle',
        net: 'wifi',
        trig: 'retry',
        from: 100,
        gen: 1,
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 4000,
        ev: 'pull_abort',
        ns: 'ws-1',
        stream: 'stream-body-idle',
        net: 'wifi',
        trig: 'retry',
        from: 100,
        rx: 65536,
        committed: false,
        reason: 'body_idle_timeout',
        attempt: 2,
        backoff_ms: 2000,
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 6000,
        ev: 'pull_start',
        ns: 'ws-1',
        stream: 'stream-body-idle',
        net: 'wifi',
        trig: 'retry',
        from: 100,
        gen: 1,
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 6500,
        ev: 'pull_ok',
        ns: 'ws-1',
        stream: 'stream-body-idle',
        net: 'wifi',
        trig: 'retry',
        from: 100,
        to: 120,
        rx: 8192,
        useful: 8192,
        dup: 0,
        vv_adv: true,
        dur_ms: 500,
        transport: 'http',
      }),
    ]);

    const report = await analyzeSyncLogFiles([zstFile]);

    expect(report.total_rx_bytes).toBe(139264);
    expect(report.useful_bytes).toBe(8192);
    expect(report.aborted_rx_bytes).toBe(131072);
    expect(report.amplification_ratio).toBe(17);
    expect(report.error_code_distribution).toEqual({ body_idle_timeout: 2 });

    const stream = report.top_streams[0];
    expect(stream?.stream_id).toBe('stream-body-idle');
    expect(stream?.diagnoses.map((d) => d.code)).toContain('body_idle_timeout_retry_loss');
    expect(
      stream?.timeline.some((entry) =>
        entry.cause?.includes('retry after body_idle_timeout from same cursor 100')
      )
    ).toBe(true);
  });

  it('detects http_410 snapshot_fallback loop and cooldown guard in .jsonl.zst', async () => {
    const dir = createTempDir();
    const zstFile = path.join(dir, '2026-12-10.jsonl.zst');
    const baseTs = Date.UTC(2026, 11, 10, 9, 0, 0);

    writeZstLines(zstFile, [
      JSON.stringify({
        v: 1,
        ts: baseTs,
        ev: 'pull_start',
        stream: 'stream-410',
        trig: 'catch_up',
        from: 10,
        gen: 2,
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 100,
        ev: 'pull_abort',
        stream: 'stream-410',
        trig: 'catch_up',
        from: 10,
        rx: 0,
        committed: false,
        reason: 'http_410',
        http_status: 410,
        attempt: 1,
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 110,
        ev: 'guard_triggered',
        stream: 'stream-410',
        kind: 'snapshot_410_cooldown',
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 150,
        ev: 'pull_start',
        stream: 'stream-410',
        trig: 'snapshot_fallback',
        from: 0,
        gen: 2,
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 450,
        ev: 'pull_ok',
        stream: 'stream-410',
        trig: 'snapshot_fallback',
        from: 0,
        to: 50,
        rx: 24576,
        useful: 4096,
        dup: 20480,
        vv_adv: true,
        dur_ms: 300,
        transport: 'http',
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 1000,
        ev: 'pull_abort',
        stream: 'stream-410',
        trig: 'catch_up',
        from: 50,
        rx: 0,
        committed: false,
        reason: 'http_410',
        http_status: 410,
        attempt: 1,
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 1020,
        ev: 'pull_start',
        stream: 'stream-410',
        trig: 'snapshot_fallback',
        from: 0,
        gen: 3,
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 1400,
        ev: 'pull_ok',
        stream: 'stream-410',
        trig: 'snapshot_fallback',
        from: 0,
        to: 55,
        rx: 24576,
        useful: 1024,
        dup: 23552,
        vv_adv: true,
        dur_ms: 380,
        transport: 'http',
      }),
    ]);

    const report = await analyzeSyncLogFiles([zstFile]);

    expect(report.error_code_distribution).toEqual({ http_410: 2 });
    expect(report.guard_triggered).toEqual({ snapshot_410_cooldown: 1 });
    const stream = report.top_streams[0];
    expect(stream?.diagnoses.map((d) => d.code)).toContain('http_410_snapshot_fallback_loop');
    expect(
      stream?.timeline.some((entry) => entry.cause === 'snapshot_fallback triggered by http_410')
    ).toBe(true);
  });

  it('detects vv_adv=false repeated pull loop without progress in .jsonl.zst', async () => {
    const dir = createTempDir();
    const zstFile = path.join(dir, '2026-12-10.jsonl.zst');
    const baseTs = Date.UTC(2026, 11, 10, 10, 0, 0);

    writeZstLines(zstFile, [
      JSON.stringify({
        v: 1,
        ts: baseTs,
        ev: 'pull_ok',
        stream: 'stream-vv-stall',
        trig: 'live',
        from: 42,
        to: 42,
        rx: 4096,
        useful: 0,
        dup: 4096,
        vv_adv: false,
        dur_ms: 25,
        transport: 'http',
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 500,
        ev: 'pull_ok',
        stream: 'stream-vv-stall',
        trig: 'live',
        from: 42,
        to: 42,
        rx: 4096,
        useful: 0,
        dup: 4096,
        vv_adv: false,
        dur_ms: 24,
        transport: 'http',
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 1000,
        ev: 'pull_ok',
        stream: 'stream-vv-stall',
        trig: 'catch_up',
        from: 42,
        to: 42,
        rx: 4096,
        useful: 0,
        dup: 4096,
        vv_adv: false,
        dur_ms: 22,
        transport: 'http',
      }),
    ]);

    const report = await analyzeSyncLogFiles([zstFile]);

    expect(report.pull_counts.vv_adv_false).toBe(3);
    expect(report.dup_bytes).toBe(12288);
    expect(report.useful_bytes).toBe(0);
    expect(report.amplification_ratio).toBe(12288);
    const stream = report.top_streams[0];
    expect(stream?.diagnoses.map((d) => d.code)).toContain('vv_adv_false_pull_loop');
  });

  it('detects live_state disconnect/restart churn and guard_triggered events in .jsonl.zst', async () => {
    const dir = createTempDir();
    const zstFile = path.join(dir, '2026-12-10.jsonl.zst');
    const baseTs = Date.UTC(2026, 11, 10, 11, 0, 0);

    writeZstLines(zstFile, [
      JSON.stringify({
        v: 1,
        ts: baseTs,
        ev: 'live_state',
        stream: 'stream-live-churn',
        net: 'cellular',
        from_mode: 'ws',
        to_mode: 'sse',
        reason: 'ws_handshake_timeout',
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 2000,
        ev: 'live_state',
        stream: 'stream-live-churn',
        net: 'cellular',
        from_mode: 'sse',
        to_mode: 'stopped',
        reason: 'stream_eof',
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 5000,
        ev: 'live_state',
        stream: 'stream-live-churn',
        net: 'wifi',
        from_mode: 'stopped',
        to_mode: 'ws',
        reason: 'network_switch',
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 6000,
        ev: 'live_state',
        stream: 'stream-live-churn',
        net: 'constrained',
        from_mode: 'ws',
        to_mode: 'long_poll',
        reason: 'ws_reset',
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 6200,
        ev: 'guard_triggered',
        stream: 'stream-live-churn',
        kind: 'retry_budget_byte',
        drop_bytes: 16384,
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 6300,
        ev: 'guard_triggered',
        stream: 'stream-live-churn',
        kind: 'auth_circuit_open',
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 6400,
        ev: 'live_summary',
        stream: 'stream-live-churn',
        window_ms: 10000,
        frames: 12,
        rx: 2048,
        useful: 512,
        dup: 1536,
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 6500,
        ev: 'push_ok',
        stream: 'stream-live-churn',
        tx: 512,
        items: 2,
        dur_ms: 45,
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 6600,
        ev: 'push_fail',
        stream: 'stream-live-churn',
        tx: 256,
        items: 1,
        dur_ms: 120,
        reason: 'http_429',
        http_status: 429,
        attempt: 1,
        backoff_ms: 1500,
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 6700,
        ev: 'lifecycle',
        kind: 'network_switch',
      }),
    ]);

    const report = await analyzeSyncLogFiles([zstFile]);

    expect(report.live_state_transitions).toBe(4);
    expect(report.live_state_downgrades).toBe(3);
    expect(report.guard_triggered).toEqual({
      retry_budget_byte: 1,
      auth_circuit_open: 1,
    });
    expect(report.guard_drop_bytes).toBe(16384);
    expect(report.total_tx_bytes).toBe(768);
    expect(report.push_counts).toEqual({ ok: 1, fail: 1, items: 3 });
    expect(report.lifecycle_counts).toEqual({ network_switch: 1 });

    const stream = report.top_streams[0];
    const codes = stream?.diagnoses.map((d) => d.code) ?? [];
    expect(codes).toContain('live_state_reconnect_churn');
    expect(codes).toContain('guard_triggered');
    expect(codes).toContain('rate_limited');
  });

  it('skips malformed lines gracefully, ranks top N streams, and filters by --stream', async () => {
    const dir = createTempDir();
    const zstFile = path.join(dir, '2026-12-10.jsonl.zst');
    const baseTs = Date.UTC(2026, 11, 10, 12, 0, 0);

    writeZstLines(zstFile, [
      '',
      '{"v":1,"ts":',
      JSON.stringify({ v: 2, ts: baseTs, ev: 'pull_ok' }),
      JSON.stringify({ v: 1, ts: baseTs, ev: 'unknown_ev' }),
      JSON.stringify({
        v: 1,
        ts: baseTs,
        ev: 'pull_ok',
        stream: 'stream-healthy',
        trig: 'live',
        from: 1,
        to: 2,
        rx: 1000,
        useful: 1000,
        dup: 0,
        vv_adv: true,
        dur_ms: 10,
        transport: 'ws',
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 100,
        ev: 'pull_ok',
        stream: 'stream-medium-waste',
        trig: 'catch_up',
        from: 1,
        to: 1,
        rx: 2000,
        useful: 0,
        dup: 2000,
        vv_adv: false,
        dur_ms: 15,
        transport: 'http',
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 200,
        ev: 'pull_abort',
        stream: 'stream-heavy-waste',
        trig: 'retry',
        from: 5,
        rx: 50000,
        committed: false,
        reason: 'body_idle_timeout',
        attempt: 1,
      }),
    ]);

    const topTwo = await analyzeSyncLogFiles([zstFile], { top: 2 });
    expect(topTwo.total_lines).toBe(6);
    expect(topTwo.parsed_events).toBe(3);
    expect(topTwo.skipped_lines).toBe(3);
    expect(topTwo.stream_count).toBe(3);
    expect(topTwo.top_streams.map((s) => s.stream_id)).toEqual([
      'stream-heavy-waste',
      'stream-medium-waste',
    ]);

    const filtered = await analyzeSyncLogFiles([zstFile], { stream: 'stream-medium-waste' });
    expect(filtered.parsed_events).toBe(1);
    expect(filtered.total_rx_bytes).toBe(2000);
    expect(filtered.top_streams.map((s) => s.stream_id)).toEqual(['stream-medium-waste']);

    const formatted = formatSyncLogReport(topTwo);
    expect(formatted).toContain('Sync Trace Analysis (sync_trace_v1)');
    expect(formatted).toContain('stream-heavy-waste');
    expect(formatted).toContain('body_idle_timeout_retry_loss');
  });

  it('rejects invalid dates and path traversal attempts', async () => {
    const dir = createTempDir();
    const syncLogsDir = path.join(dir, 'sync-logs');
    fs.mkdirSync(syncLogsDir, { recursive: true });

    for (const badDate of [
      '../2026-12-10',
      '2026-12-10/../../etc/passwd',
      '2026/12/10',
      '2026-02-30',
      '..\\2026-12-10',
      '2026-12-10\0',
      'not-a-date',
    ]) {
      expect(() => assertValidSyncLogDate(badDate)).toThrow();
      await expect(resolveSyncLogInputFiles({ syncLogsDir, date: badDate })).rejects.toThrow();
      await expect(
        exportSyncLogToZstd({
          syncLogsDir,
          date: badDate,
          dest: path.join(dir, 'out.jsonl.zst'),
        })
      ).rejects.toThrow();
    }
  });

  it('exports today .jsonl to a valid .jsonl.zst archive that analyzes identically', async () => {
    const dir = createTempDir();
    const syncLogsDir = path.join(dir, 'sync-logs');
    const date = '2026-12-11';
    const rawFile = path.join(syncLogsDir, `${date}.jsonl`);
    const destFile = path.join(dir, 'exports', `${date}-bundle.jsonl.zst`);
    const baseTs = Date.UTC(2026, 11, 11, 7, 30, 0);

    writeRawLines(rawFile, [
      JSON.stringify({
        v: 1,
        ts: baseTs,
        ev: 'pull_ok',
        stream: 'stream-export',
        trig: 'catch_up',
        from: 0,
        to: 10,
        rx: 4096,
        useful: 2048,
        dup: 2048,
        vv_adv: true,
        dur_ms: 40,
        transport: 'http',
      }),
    ]);

    const result = await exportSyncLogToZstd({
      syncLogsDir,
      date,
      dest: destFile,
    });

    expect(result.sourcePath).toBe(rawFile);
    expect(result.destPath).toBe(destFile);
    expect(result.sourceCompressed).toBe(false);
    expect(result.bytesWritten).toBeGreaterThan(0);

    const compressedBytes = fs.readFileSync(destFile);
    expect(compressedBytes.subarray(0, 4).equals(ZSTD_MAGIC)).toBe(true);

    const decompressedText = zlib.zstdDecompressSync(compressedBytes).toString('utf8');
    expect(decompressedText).toBe(fs.readFileSync(rawFile, 'utf8'));

    const report = await analyzeSyncLogFiles([destFile]);
    expect(report.parsed_events).toBe(1);
    expect(report.total_rx_bytes).toBe(4096);
    expect(report.useful_bytes).toBe(2048);
  });

  it('runs lody doctor --sync-log for analysis, export, and path-traversal rejection', async () => {
    const dataDir = createTempDir();
    process.env.LODY_DATA_DIR = dataDir;
    process.env.LODY_PLATFORM = 'local';

    const syncLogsDir = path.join(dataDir, 'native-repo', 'v1', 'sync-logs');
    const date = '2026-12-11';
    const rawFile = path.join(syncLogsDir, `${date}.jsonl`);
    const baseTs = Date.UTC(2026, 11, 11, 12, 0, 0);

    writeRawLines(rawFile, [
      JSON.stringify({
        v: 1,
        ts: baseTs,
        ev: 'pull_abort',
        stream: 'stream-cli',
        trig: 'catch_up',
        from: 1,
        rx: 10240,
        committed: false,
        reason: 'body_idle_timeout',
        attempt: 1,
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 500,
        ev: 'pull_start',
        stream: 'stream-cli',
        trig: 'retry',
        from: 1,
        gen: 1,
      }),
    ]);

    const stdoutLines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      stdoutLines.push(args.map((arg) => String(arg)).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await doctorCommand.parseAsync(['--sync-log', '--date', date, '--json'], { from: 'user' });
    expect(process.exitCode).toBe(0);
    const parsed = JSON.parse(stdoutLines[0] ?? '{}') as { ok: boolean } & SyncLogReport;
    expect(parsed.ok).toBe(true);
    expect(parsed.aborted_rx_bytes).toBe(10240);
    expect(parsed.top_streams[0]?.diagnoses.map((d) => d.code)).toContain(
      'body_idle_timeout_retry_loss'
    );

    stdoutLines.length = 0;
    const exportDest = path.join(dataDir, 'out', 'diag.jsonl.zst');
    await doctorCommand.parseAsync(
      ['--sync-log', '--date', date, '--export', exportDest, '--json'],
      { from: 'user' }
    );
    expect(process.exitCode).toBe(0);
    const exportPayload = JSON.parse(stdoutLines[0] ?? '{}') as {
      ok: boolean;
      exported: { destPath: string; bytesWritten: number };
    };
    expect(exportPayload.ok).toBe(true);
    expect(fs.readFileSync(exportDest).subarray(0, 4).equals(ZSTD_MAGIC)).toBe(true);

    stdoutLines.length = 0;
    await doctorCommand.parseAsync(['--sync-log', '--date', '../etc/passwd', '--json'], {
      from: 'user',
    });
    expect(process.exitCode).toBe(1);
    const errPayload = JSON.parse(stdoutLines[0] ?? '{}') as { ok: boolean; error: string };
    expect(errPayload.ok).toBe(false);
    expect(errPayload.error).toContain('Invalid --date');
  });

  it('executes scripts/analyze-sync-log.mjs directly against a .jsonl.zst fixture', async () => {
    const dir = createTempDir();
    const zstFile = path.join(dir, '2026-12-10.jsonl.zst');
    const baseTs = Date.UTC(2026, 11, 10, 14, 0, 0);

    writeZstLines(zstFile, [
      JSON.stringify({
        v: 1,
        ts: baseTs,
        ev: 'pull_ok',
        stream: 'stream-script',
        trig: 'live',
        from: 10,
        to: 10,
        rx: 2048,
        useful: 0,
        dup: 2048,
        vv_adv: false,
        dur_ms: 12,
        transport: 'sse',
      }),
      JSON.stringify({
        v: 1,
        ts: baseTs + 100,
        ev: 'pull_ok',
        stream: 'stream-script',
        trig: 'live',
        from: 10,
        to: 10,
        rx: 2048,
        useful: 0,
        dup: 2048,
        vv_adv: false,
        dur_ms: 11,
        transport: 'sse',
      }),
    ]);

    const { stdout } = await execFileAsync(
      process.execPath,
      [analyzeScriptPath, '--file', zstFile, '--json'],
      { cwd: repoRoot }
    );
    const report = JSON.parse(stdout) as { ok: boolean } & SyncLogReport;
    expect(report.ok).toBe(true);
    expect(report.pull_counts.vv_adv_false).toBe(2);
    expect(report.top_streams[0]?.diagnoses.map((d) => d.code)).toContain('vv_adv_false_pull_loop');
  });
});
