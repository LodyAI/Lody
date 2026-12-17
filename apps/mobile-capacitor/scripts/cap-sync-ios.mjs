#!/usr/bin/env node
/**
 * Runs Capacitor iOS sync/update with bounded retries on transient CocoaPods /
 * GitHub Releases CDN download failures (such as curl exit 56 / HTTP 618).
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isTransientCocoaPodsError, runWithTransientRetry } from './native-startup-smoke-lib.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_APP_DIR = resolve(SCRIPT_DIR, '..');
const PODFILE_REL_PATHS = ['ios/App/Podfile', 'ios/App/Podfile.lock'];

export function isFileCleanInGit(repoDir, relPath) {
  const res = spawnSync('git', ['status', '--porcelain', '--', relPath], {
    cwd: repoDir,
    encoding: 'utf8',
  });
  return res.status === 0 && res.stdout.trim().length === 0;
}

export function captureCleanPodfileSnapshots(appDir) {
  const snapshots = [];
  for (const rel of PODFILE_REL_PATHS) {
    const abs = join(appDir, rel);
    if (existsSync(abs) && isFileCleanInGit(appDir, rel)) {
      snapshots.push({ abs, content: readFileSync(abs) });
    }
  }
  return snapshots;
}

export function restorePodfileSnapshots(snapshots) {
  for (const snapshot of snapshots) {
    writeFileSync(snapshot.abs, snapshot.content);
  }
}

export function runStreamingCapture(command, args, options = {}) {
  return new Promise((resolvePromise) => {
    const chunks = [];
    const child = spawn(command, args, {
      stdio: ['inherit', 'pipe', 'pipe'],
      ...options,
    });
    child.stdout?.on('data', (chunk) => {
      process.stdout.write(chunk);
      chunks.push(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      process.stderr.write(chunk);
      chunks.push(chunk);
    });
    child.once('error', (error) => {
      resolvePromise({ status: null, output: Buffer.concat(chunks).toString('utf8'), error });
    });
    child.once('close', (status, signal) => {
      resolvePromise({
        status,
        output: Buffer.concat(chunks).toString('utf8'),
        error: null,
        errorMessage: `${command} ${args.join(' ')} exited with ${status === null ? `signal ${signal}` : `code ${status}`}`,
      });
    });
  });
}

export function parseCapSyncIosArgs(argv) {
  const envMaxRetries = process.env.LODY_CAP_SYNC_IOS_MAX_RETRIES;
  const options = {
    command: 'sync',
    restorePodfiles: false,
    maxRetries: envMaxRetries !== undefined ? Number(envMaxRetries) : 2,
    baseDelayMs: 3_000,
    extraArgs: [],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--update-only') {
      options.command = 'update';
    } else if (arg === '--restore-podfiles') {
      options.restorePodfiles = true;
    } else if (arg === '--max-retries') {
      options.maxRetries = Number(argv[++i]);
    } else if (arg === '--base-delay-ms') {
      options.baseDelayMs = Number(argv[++i]);
    } else {
      options.extraArgs.push(arg);
    }
  }

  if (!Number.isInteger(options.maxRetries) || options.maxRetries < 0) {
    throw new Error(`Invalid --max-retries value: ${options.maxRetries}`);
  }
  if (!Number.isFinite(options.baseDelayMs) || options.baseDelayMs < 0) {
    throw new Error(`Invalid --base-delay-ms value: ${options.baseDelayMs}`);
  }

  return options;
}

export async function syncCapacitorIos({
  appDir = DEFAULT_APP_DIR,
  command = 'sync',
  extraArgs = [],
  env = process.env,
  maxRetries = 2,
  baseDelayMs = 3_000,
  restorePodfiles = false,
  podfileSnapshots = null,
  logPrefix = '[cap-sync-ios]',
  runCommand = runStreamingCapture,
  sleep,
} = {}) {
  const snapshots = podfileSnapshots ?? captureCleanPodfileSnapshots(appDir);
  const capacitorBin = './node_modules/@capacitor/cli/bin/capacitor';
  const args = [capacitorBin, command, 'ios', ...extraArgs];
  const iosPublicDir = join(appDir, 'ios', 'App', 'App', 'public');
  const iosCapConfigPath = join(appDir, 'ios', 'App', 'App', 'capacitor.config.json');
  let createdPlaceholderPublicDir = false;
  let createdPlaceholderCapConfig = false;

  if (command === 'update') {
    if (!existsSync(iosPublicDir)) {
      mkdirSync(iosPublicDir, { recursive: true });
      createdPlaceholderPublicDir = true;
    }
    if (!existsSync(iosCapConfigPath)) {
      mkdirSync(dirname(iosCapConfigPath), { recursive: true });
      const rootCapConfigPath = join(appDir, 'capacitor.config.json');
      writeFileSync(
        iosCapConfigPath,
        existsSync(rootCapConfigPath) ? readFileSync(rootCapConfigPath) : '{}\n'
      );
      createdPlaceholderCapConfig = true;
    }
  }

  try {
    return await runWithTransientRetry(
      () => runCommand(process.execPath, args, { cwd: appDir, env }),
      {
        maxRetries,
        baseDelayMs,
        isRetryable: isTransientCocoaPodsError,
        ...(sleep ? { sleep } : {}),
        onRetry: ({ attempt, maxRetries: limit, delayMs }) => {
          restorePodfileSnapshots(snapshots);
          console.warn(
            `${logPrefix} Transient CocoaPods/network error during cap ${command} ios; retrying (${attempt}/${limit}) in ${delayMs}ms...`
          );
        },
      }
    );
  } finally {
    if (createdPlaceholderPublicDir) {
      rmSync(iosPublicDir, { recursive: true, force: true });
    }
    if (createdPlaceholderCapConfig) {
      rmSync(iosCapConfigPath, { force: true });
    }
    if (restorePodfiles) {
      restorePodfileSnapshots(snapshots);
    }
  }
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const options = parseCapSyncIosArgs(process.argv.slice(2));
  syncCapacitorIos(options).catch((error) => {
    console.error(
      `[cap-sync-ios] FAIL: ${error instanceof Error ? error.stack || error.message : String(error)}`
    );
    process.exit(1);
  });
}
