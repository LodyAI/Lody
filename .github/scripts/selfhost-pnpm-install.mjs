#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIPPED_SELFHOST_POSTINSTALL_PACKAGES = new Set(['@posthog/cli']);

export function stripSkippedPostinstallPackages(workspaceYaml) {
  const lines = workspaceYaml.split(/\r?\n/u);
  const newline = workspaceYaml.includes('\r\n') ? '\r\n' : '\n';
  let inOnlyBuiltDependencies = false;
  let changed = false;
  const output = [];

  for (const line of lines) {
    if (/^onlyBuiltDependencies:\s*(?:#.*)?$/u.test(line)) {
      inOnlyBuiltDependencies = true;
      output.push(line);
      continue;
    }

    if (inOnlyBuiltDependencies) {
      if (line.trim() === '' || /^\s*#/u.test(line)) {
        output.push(line);
        continue;
      }
      if (!/^\s/u.test(line)) {
        inOnlyBuiltDependencies = false;
      } else {
        const match = /^\s*-\s*(?:'([^']+)'|"([^"]+)"|([^#\s]+))\s*(?:#.*)?$/u.exec(line);
        const pkgName = match?.[1] ?? match?.[2] ?? match?.[3];
        if (pkgName && SKIPPED_SELFHOST_POSTINSTALL_PACKAGES.has(pkgName)) {
          changed = true;
          continue;
        }
        output.push(line);
        continue;
      }
    }

    output.push(line);
  }

  return {
    changed,
    content: output.join(newline),
  };
}

export function extractYamlStringList(workspaceYaml, key) {
  const lines = String(workspaceYaml ?? '').split(/\r?\n/u);
  const pattern = new RegExp(`^${key}:\\s*(?:#.*)?$`, 'u');
  let inSection = false;
  const items = [];

  for (const line of lines) {
    if (pattern.test(line)) {
      inSection = true;
      continue;
    }
    if (!inSection) continue;
    if (line.trim() === '' || /^\s*#/u.test(line)) continue;
    if (!/^\s/u.test(line)) {
      inSection = false;
      continue;
    }
    const match = /^\s*-\s*(?:'([^']+)'|"([^"]+)"|([^#\s]+))\s*(?:#.*)?$/u.exec(line);
    const value = match?.[1] ?? match?.[2] ?? match?.[3];
    if (value) items.push(value);
  }
  return items;
}

export function mergeMinimumReleaseAgeExcludes(targetWorkspaceYaml, sourceWorkspaceYaml) {
  const sourceItems = extractYamlStringList(sourceWorkspaceYaml, 'minimumReleaseAgeExclude');
  if (sourceItems.length === 0) {
    return { changed: false, content: targetWorkspaceYaml, added: [] };
  }
  const existing = new Set(extractYamlStringList(targetWorkspaceYaml, 'minimumReleaseAgeExclude'));
  const added = sourceItems.filter((item) => !existing.has(item));
  if (added.length === 0) {
    return { changed: false, content: targetWorkspaceYaml, added: [] };
  }

  const lines = targetWorkspaceYaml.split(/\r?\n/u);
  const newline = targetWorkspaceYaml.includes('\r\n') ? '\r\n' : '\n';
  const formatted = added.map((item) => `  - '${item.replace(/'/gu, "''")}'`);
  const sectionIdx = lines.findIndex((line) => /^minimumReleaseAgeExclude:\s*(?:#.*)?$/u.test(line));

  if (sectionIdx === -1) {
    const trimmed = targetWorkspaceYaml.endsWith(newline)
      ? targetWorkspaceYaml
      : `${targetWorkspaceYaml}${newline}`;
    return {
      changed: true,
      content: `${trimmed}minimumReleaseAgeExclude:${newline}${formatted.join(newline)}${newline}`,
      added,
    };
  }

  let insertIdx = sectionIdx + 1;
  while (insertIdx < lines.length) {
    const line = lines[insertIdx];
    if (line.trim() === '' || /^\s*#/u.test(line) || /^\s/u.test(line)) {
      insertIdx += 1;
      continue;
    }
    break;
  }
  while (insertIdx > sectionIdx + 1 && lines[insertIdx - 1].trim() === '') {
    insertIdx -= 1;
  }

  const output = [...lines.slice(0, insertIdx), ...formatted, ...lines.slice(insertIdx)];
  return {
    changed: true,
    content: output.join(newline),
    added,
  };
}

export function isOutdatedLockfileError(output) {
  return /\b(?:ERR_PNPM_OUTDATED_LOCKFILE|ERR_PNPM_LOCKFILE_CONFIG_MISMATCH)\b/u.test(
    String(output ?? '')
  );
}

export function isTransientPnpmInstallError(output) {
  const text = String(output ?? '');
  return (
    /Error fetching release:/i.test(text) ||
    /\bHTTP\s+(?:429|5\d\d|618)\b/i.test(text) ||
    /\bstatus(?:\s+code)?\s+(?:429|5\d\d|618)\b/i.test(text) ||
    /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|ECONNREFUSED|ERR_PNPM_FETCH_(?:429|5\d\d|618)|ERR_PNPM_META_FETCH_FAIL|ERR_PNPM_TARBALL_EXTRACT)\b/u.test(
      text
    ) ||
    /socket hang up|TLS connection|network timeout/i.test(text)
  );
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

export async function installSelfhostWorkspace({
  dir,
  pnpmPrefixArgs = [],
  maxRetries = 2,
  baseDelayMs = 5_000,
  env = process.env,
  runCommand = runStreamingCapture,
  sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)),
  logPrefix = '[selfhost-pnpm-install]',
} = {}) {
  if (!dir) {
    throw new Error('Target selfhost workspace directory is required');
  }
  const workspaceDir = resolve(dir);
  const workspaceYamlPath = join(workspaceDir, 'pnpm-workspace.yaml');
  let originalWorkspaceYaml = null;

  if (existsSync(workspaceYamlPath)) {
    const rawBytes = readFileSync(workspaceYamlPath);
    let nextContent = rawBytes.toString('utf8');
    let changed = false;

    const stripped = stripSkippedPostinstallPackages(nextContent);
    if (stripped.changed) {
      nextContent = stripped.content;
      changed = true;
    }

    const ossWorkspaceYamlPath = join(workspaceDir, 'lody-oss', 'pnpm-workspace.yaml');
    if (existsSync(ossWorkspaceYamlPath)) {
      const merged = mergeMinimumReleaseAgeExcludes(
        nextContent,
        readFileSync(ossWorkspaceYamlPath, 'utf8')
      );
      if (merged.changed) {
        nextContent = merged.content;
        changed = true;
        console.warn(
          `${logPrefix} Temporarily merged ${merged.added.length} minimumReleaseAgeExclude entry(ies) from lody-oss/pnpm-workspace.yaml`
        );
      }
    }

    if (changed) {
      originalWorkspaceYaml = rawBytes;
      writeFileSync(workspaceYamlPath, nextContent, 'utf8');
    }
  }

  try {
    let attempt = 0;
    let frozenLockfile = true;
    while (true) {
      const lockfileFlag = frozenLockfile ? '--frozen-lockfile' : '--no-frozen-lockfile';
      const result = await runCommand(
        'corepack',
        ['pnpm', ...pnpmPrefixArgs, 'install', lockfileFlag, '--prefer-offline'],
        { cwd: workspaceDir, env }
      );
      if (!result.error && result.status === 0) {
        return result;
      }

      const combinedOutput = [result.output, result.error?.message].filter(Boolean).join('\n');
      if (frozenLockfile && isOutdatedLockfileError(combinedOutput)) {
        frozenLockfile = false;
        console.warn(
          `${logPrefix} Lockfile mismatch between candidate lody-oss and selfhost harness; retrying with --no-frozen-lockfile...`
        );
        continue;
      }
      if (attempt < maxRetries && isTransientPnpmInstallError(combinedOutput)) {
        attempt += 1;
        const delayMs = baseDelayMs * attempt;
        console.warn(
          `${logPrefix} Transient download error during pnpm install; retrying (${attempt}/${maxRetries}) in ${delayMs}ms...`
        );
        await sleep(delayMs);
        continue;
      }

      if (result.error) {
        throw result.error;
      }
      throw new Error(result.errorMessage || `pnpm install exited with status ${result.status}`);
    }
  } finally {
    if (originalWorkspaceYaml !== null) {
      writeFileSync(workspaceYamlPath, originalWorkspaceYaml);
    }
  }
}

export function parseSelfhostPnpmInstallArgs(argv) {
  const separatorIndex = argv.indexOf('--');
  const positional = separatorIndex === -1 ? argv : argv.slice(0, separatorIndex);
  const pnpmPrefixArgs = separatorIndex === -1 ? [] : argv.slice(separatorIndex + 1);
  return {
    dir: positional[0] || process.cwd(),
    pnpmPrefixArgs,
  };
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const options = parseSelfhostPnpmInstallArgs(process.argv.slice(2));
  installSelfhostWorkspace(options).catch((error) => {
    console.error(
      `[selfhost-pnpm-install] FAIL: ${error instanceof Error ? error.stack || error.message : String(error)}`
    );
    process.exit(1);
  });
}
