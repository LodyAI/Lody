import path from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import fs from 'node:fs';
import { Command } from 'commander';
import type { CliRuntimeState } from '@lody/shared';
import { fetchCliRuntimeState } from '@lody/cli-supervisor';
import { nativeRepoDataDir } from '@lody/shared/node/native-repo';
import { startProcessLegacy } from '@lody/shared/node/process';
import { getCliPlatformKind } from '@/lib/cli-platform';
import { printJson, runOneShotCommand, type CommonCommandOptions } from '@/lib/command-runtime';
import {
  analyzeSyncLogFiles,
  exportSyncLogToZstd,
  formatSyncLogReport,
  resolveSyncLogInputFiles,
  SYNC_LOGS_DIR_NAME,
} from '@/lib/sync-log-analyzer';

type DoctorCommandOptions = Pick<CommonCommandOptions, 'json' | 'debug'> & {
  daemon?: boolean;
  syncLog?: boolean;
  date?: string;
  file?: string;
  dir?: string;
  stream?: string;
  top?: number;
  export?: string;
};

function parsePositiveIntOption(value: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0 || String(parsed) !== value.trim()) {
    throw new Error(`Invalid positive integer: ${value}`);
  }
  return parsed;
}

function getDefaultSyncLogsDir(): string {
  return path.join(nativeRepoDataDir(getCliPlatformKind()), SYNC_LOGS_DIR_NAME);
}

function createZstdDecompressProcessFallback(filePath: string): Readable {
  const output = new PassThrough();
  const handle = startProcessLegacy({
    command: 'zstd',
    args: ['-dc', filePath],
    processGroup: false,
    options: { stdio: ['ignore', 'pipe', 'pipe'] },
  });
  const stderrChunks: Buffer[] = [];
  handle.child.stderr?.on('data', (chunk: Buffer) => {
    stderrChunks.push(chunk);
  });
  handle.child.stdout?.pipe(output, { end: false });
  void handle.exited
    .then((exit) => {
      if (exit.code !== 0) {
        const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
        output.destroy(
          new Error(
            `zstd -dc exited with code ${String(exit.code)}${stderrText ? `: ${stderrText}` : ''}`
          )
        );
        return;
      }
      output.end();
    })
    .catch((error: unknown) => {
      output.destroy(error instanceof Error ? error : new Error(String(error)));
    });
  return output;
}

async function compressToZstdWithProcessFallback(
  source: Readable,
  destPath: string
): Promise<void> {
  const handle = startProcessLegacy({
    command: 'zstd',
    args: ['-q', '-c', '-'],
    processGroup: false,
    options: { stdio: ['pipe', 'pipe', 'pipe'] },
  });
  const stderrChunks: Buffer[] = [];
  handle.child.stderr?.on('data', (chunk: Buffer) => {
    stderrChunks.push(chunk);
  });
  const stdin = handle.child.stdin;
  const stdout = handle.child.stdout;
  if (!stdin || !stdout) {
    throw new Error('Failed to open stdio pipes for zstd process fallback.');
  }
  await Promise.all([
    pipeline(source, stdin),
    pipeline(stdout, fs.createWriteStream(destPath)),
    handle.exited.then((exit) => {
      if (exit.code !== 0) {
        const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
        throw new Error(
          `zstd compression exited with code ${String(exit.code)}${stderrText ? `: ${stderrText}` : ''}`
        );
      }
    }),
  ]);
}

export function formatDaemonDoctorReport(state: CliRuntimeState | null): string {
  if (!state) return 'Lody is not running.';
  return [
    `Lody is running (PID ${state.pid}, phase ${state.phase}).`,
    ...(state.machineId ? [`Machine ID: ${state.machineId}`] : []),
    ...(state.issues.length === 0
      ? ['No issues.']
      : ['Issues:', ...state.issues.map((issue) => `  - [${issue.severity}] ${issue.message}`)]),
  ].join('\n');
}

export const doctorCommand = new Command('doctor')
  .description('Diagnose local Lody sync logs and runtime health')
  .option('--daemon', 'Show the running daemon and its current issues')
  .option('--sync-log', 'Analyze or export sync_trace_v1 logs')
  .option('--date <YYYY-MM-DD>', 'Target UTC/local log date (YYYY-MM-DD)')
  .option('--file <path>', 'Analyze or export a specific .jsonl or .jsonl.zst file')
  .option('--dir <path>', 'Override the sync-logs directory')
  .option('--stream <stream_id>', 'Filter analysis and timeline to a single stream_id')
  .option('--top <n>', 'Show top N streams by amplification/waste', parsePositiveIntOption, 10)
  .option('--export <dest.jsonl.zst>', 'Export the selected sync log as .jsonl.zst')
  .option('--json', 'Print machine-readable JSON output')
  .option('-d, --debug', 'Enable debug output')
  .action(async (options: DoctorCommandOptions, command: Command) => {
    if (options.daemon) {
      await runOneShotCommand(
        'doctor',
        options,
        async () => {
          const state = await fetchCliRuntimeState();
          if (options.json) {
            printJson({ ok: true, running: state !== null, state });
            return;
          }
          console.log(formatDaemonDoctorReport(state));
        },
        { localOnly: true }
      );
      return;
    }
    if (!options.syncLog) {
      if (options.json) {
        await runOneShotCommand(
          'doctor',
          options,
          () => {
            throw new Error(
              'Pass --daemon to inspect the running daemon, or --sync-log to inspect or export sync trace logs.'
            );
          },
          { localOnly: true }
        );
        return;
      }
      command.outputHelp();
      return;
    }

    await runOneShotCommand(
      'doctor',
      options,
      async () => {
        const syncLogsDir = options.dir ? path.resolve(options.dir) : getDefaultSyncLogsDir();

        if (options.export !== undefined) {
          const exported = await exportSyncLogToZstd({
            syncLogsDir,
            dest: options.export,
            date: options.date,
            file: options.file,
            zstdCompressFallback: compressToZstdWithProcessFallback,
          });
          if (options.json) {
            printJson({ ok: true, exported });
            return;
          }
          console.log(
            `Exported ${exported.sourcePath} -> ${exported.destPath} (${exported.bytesWritten} bytes)`
          );
          return;
        }

        const resolved = await resolveSyncLogInputFiles({
          syncLogsDir,
          date: options.date,
          file: options.file,
        });
        const report = await analyzeSyncLogFiles(resolved.files, {
          stream: options.stream,
          top: options.top ?? 10,
          zstdDecompressFallback: createZstdDecompressProcessFallback,
        });

        if (options.json) {
          printJson({ ok: true, ...report });
          return;
        }
        console.log(formatSyncLogReport(report));
      },
      { localOnly: true }
    );
  });
