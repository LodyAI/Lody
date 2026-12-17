#!/usr/bin/env node

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  analyzeSyncLogFiles,
  exportSyncLogToZstd,
  formatSyncLogReport,
  resolveSyncLogInputFiles,
  SYNC_LOGS_DIR_NAME,
} from '../apps/cli/src/lib/sync-log-analyzer.ts';

function resolveDefaultSyncLogsDir(env = process.env) {
  const override = env.LODY_DATA_DIR?.trim();
  const platform = env.LODY_PLATFORM?.trim() === 'cloud' ? 'cloud' : 'local';
  const dataDir = override
    ? path.resolve(override)
    : path.join(os.homedir(), platform === 'cloud' ? '.lody' : '.lody-oss');
  return path.join(dataDir, 'native-repo', 'v1', SYNC_LOGS_DIR_NAME);
}

function createZstdDecompressChildFallback(filePath) {
  const output = new PassThrough();
  const child = spawn('zstd', ['-dc', filePath], { stdio: ['ignore', 'pipe', 'pipe'] });
  const stderrChunks = [];
  child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
  child.on('error', (error) => output.destroy(error));
  child.stdout.pipe(output, { end: false });
  child.on('close', (code) => {
    if (code !== 0) {
      const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
      output.destroy(
        new Error(`zstd -dc exited with code ${String(code)}${stderrText ? `: ${stderrText}` : ''}`)
      );
      return;
    }
    output.end();
  });
  return output;
}

async function compressToZstdChildFallback(source, destPath) {
  const child = spawn('zstd', ['-q', '-c', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const stderrChunks = [];
  child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
  const exitPromise = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
        reject(
          new Error(
            `zstd compression exited with code ${String(code)}${stderrText ? `: ${stderrText}` : ''}`
          )
        );
        return;
      }
      resolve();
    });
  });
  await Promise.all([
    pipeline(source, child.stdin),
    pipeline(child.stdout, fs.createWriteStream(destPath)),
    exitPromise,
  ]);
}

function printUsage() {
  console.log(`Usage: node scripts/analyze-sync-log.mjs [file] [options]

Options:
  --file <path>            Analyze or export a specific .jsonl or .jsonl.zst file
  --dir <path>             Override <engine_cache_dir>/sync-logs directory
  --date <YYYY-MM-DD>      Target log date (YYYY-MM-DD)
  --stream <stream_id>     Filter analysis and causal timeline to one stream_id
  --top <n>                Show top N streams (default: 10)
  --export <dest.jsonl.zst> Export selected log as .jsonl.zst
  --json                   Emit machine-readable JSON output
  -h, --help               Show this help`);
}

function readFlagValue(argv, index, flag) {
  const arg = argv[index];
  const eqIndex = arg.indexOf('=');
  if (eqIndex !== -1) {
    return { value: arg.slice(eqIndex + 1), nextIndex: index };
  }
  if (index + 1 >= argv.length) {
    throw new Error(`Missing value for ${flag}`);
  }
  return { value: argv[index + 1], nextIndex: index + 1 };
}

function parseArgs(argv) {
  const options = {
    json: false,
    help: false,
    top: 10,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      options.help = true;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--file' || arg.startsWith('--file=')) {
      const parsed = readFlagValue(argv, i, '--file');
      options.file = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--dir' || arg.startsWith('--dir=')) {
      const parsed = readFlagValue(argv, i, '--dir');
      options.dir = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--date' || arg.startsWith('--date=')) {
      const parsed = readFlagValue(argv, i, '--date');
      options.date = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--stream' || arg.startsWith('--stream=')) {
      const parsed = readFlagValue(argv, i, '--stream');
      options.stream = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--export' || arg.startsWith('--export=')) {
      const parsed = readFlagValue(argv, i, '--export');
      options.export = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--top' || arg.startsWith('--top=')) {
      const parsed = readFlagValue(argv, i, '--top');
      const count = Number.parseInt(parsed.value, 10);
      if (!Number.isFinite(count) || count <= 0 || String(count) !== parsed.value.trim()) {
        throw new Error(`Invalid --top value: ${parsed.value}`);
      }
      options.top = count;
      i = parsed.nextIndex;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    }
    if (options.file) {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
    options.file = arg;
  }
  return options;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    process.exitCode = 1;
    return;
  }

  if (options.help) {
    printUsage();
    return;
  }

  try {
    const syncLogsDir = options.dir ? path.resolve(options.dir) : resolveDefaultSyncLogsDir();
    if (options.export !== undefined) {
      const exported = await exportSyncLogToZstd({
        syncLogsDir,
        dest: options.export,
        date: options.date,
        file: options.file,
        zstdCompressFallback: compressToZstdChildFallback,
      });
      if (options.json) {
        console.log(JSON.stringify({ ok: true, exported }, null, 2));
      } else {
        console.log(
          `Exported ${exported.sourcePath} -> ${exported.destPath} (${exported.bytesWritten} bytes)`
        );
      }
      return;
    }

    const resolved = await resolveSyncLogInputFiles({
      syncLogsDir,
      date: options.date,
      file: options.file,
    });
    const report = await analyzeSyncLogFiles(resolved.files, {
      stream: options.stream,
      top: options.top,
      zstdDecompressFallback: createZstdDecompressChildFallback,
    });
    if (options.json) {
      console.log(JSON.stringify({ ok: true, ...report }, null, 2));
    } else {
      console.log(formatSyncLogReport(report));
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (options.json) {
      console.log(JSON.stringify({ ok: false, error: message }));
    } else {
      console.error(message);
    }
    process.exitCode = 1;
  }
}

await main();
