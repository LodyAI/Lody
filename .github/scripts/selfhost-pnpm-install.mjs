#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIPPED_SELFHOST_POSTINSTALL_PACKAGES = new Set(['@posthog/cli']);

function parseSemver(raw) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/u.exec(String(raw ?? '').trim());
  if (!match) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
  };
}

export function isCatalogVersionCompatible(privateVersion, ossVersion) {
  const priv = String(privateVersion ?? '').trim();
  const oss = String(ossVersion ?? '').trim();
  if (priv === oss) {
    return true;
  }
  if (!oss.startsWith('^')) {
    return false;
  }
  const ossBase = parseSemver(oss.slice(1));
  const privBase = parseSemver(priv.startsWith('^') ? priv.slice(1) : priv);
  if (!ossBase || !privBase || ossBase.prerelease || privBase.prerelease) {
    return false;
  }
  if (ossBase.major === 0) {
    return (
      privBase.major === 0 && privBase.minor === ossBase.minor && privBase.patch >= ossBase.patch
    );
  }
  if (privBase.major !== ossBase.major) {
    return false;
  }
  if (privBase.minor !== ossBase.minor) {
    return privBase.minor > ossBase.minor;
  }
  return privBase.patch >= ossBase.patch;
}

function parseYamlSectionMap(yamlText, sectionKey) {
  const lines = String(yamlText ?? '').split(/\r?\n/u);
  const header = new RegExp(`^${sectionKey}:\\s*(?:#.*)?$`, 'u');
  const entries = new Map();
  let inSection = false;
  for (const line of lines) {
    if (header.test(line)) {
      inSection = true;
      continue;
    }
    if (!inSection) {
      continue;
    }
    if (line.trim() === '' || /^\s*#/u.test(line)) {
      continue;
    }
    if (!/^\s/u.test(line)) {
      break;
    }
    const match = /^\s+((?:'([^']+)'|"([^"]+)"|([^:#\s]+)))\s*:\s*([^#\n]+?)\s*(?:#.*)?$/u.exec(
      line
    );
    if (!match) {
      continue;
    }
    const rawKey = match[1];
    const key = match[2] ?? match[3] ?? match[4];
    const value = match[5].trim();
    if (key && value) {
      entries.set(key, { rawKey, value });
    }
  }
  return entries;
}

export function mergePatchedDependenciesFromOss(privateYaml, ossYaml, ossPrefix = 'lody-oss') {
  const ossPatches = parseYamlSectionMap(ossYaml, 'patchedDependencies');
  if (ossPatches.size === 0) {
    return { changed: false, content: privateYaml };
  }
  const newline = privateYaml.includes('\r\n') ? '\r\n' : '\n';
  const lines = privateYaml.split(/\r?\n/u);
  let inSection = false;
  let sectionHeaderIndex = -1;
  let lastEntryIndex = -1;
  const seenKeys = new Set();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^patchedDependencies:\s*(?:#.*)?$/u.test(line)) {
      inSection = true;
      sectionHeaderIndex = i;
      lastEntryIndex = i;
      continue;
    }
    if (!inSection) {
      continue;
    }
    if (line.trim() === '' || /^\s*#/u.test(line)) {
      continue;
    }
    if (!/^\s/u.test(line)) {
      inSection = false;
      continue;
    }
    lastEntryIndex = i;
    const match = /^\s+((?:'([^']+)'|"([^"]+)"|([^:#\s]+)))\s*:/u.exec(line);
    const key = match?.[2] ?? match?.[3] ?? match?.[4];
    if (key) {
      seenKeys.add(key);
    }
  }

  const normalizedPrefix = ossPrefix.replace(/\/+$/u, '');
  const missingLines = [];
  for (const [key, { rawKey, value }] of ossPatches) {
    if (seenKeys.has(key)) {
      continue;
    }
    const unquoted = value.replace(/^['"]|['"]$/gu, '');
    const mappedPath =
      unquoted.startsWith('/') || unquoted.startsWith(`${normalizedPrefix}/`)
        ? unquoted
        : `${normalizedPrefix}/${unquoted}`;
    missingLines.push(`  ${rawKey}: ${mappedPath}`);
  }

  if (missingLines.length === 0) {
    return { changed: false, content: privateYaml };
  }

  if (sectionHeaderIndex === -1) {
    if (lines.length > 0 && lines[lines.length - 1] !== '') {
      lines.push('');
    }
    lines.push('patchedDependencies:', ...missingLines, '');
  } else {
    lines.splice(lastEntryIndex + 1, 0, ...missingLines);
  }

  return { changed: true, content: lines.join(newline) };
}

export function mergeCatalogFromOss(privateYaml, ossYaml) {
  const ossCatalog = parseYamlSectionMap(ossYaml, 'catalog');
  if (ossCatalog.size === 0) {
    return { changed: false, content: privateYaml };
  }
  const newline = privateYaml.includes('\r\n') ? '\r\n' : '\n';
  const lines = privateYaml.split(/\r?\n/u);
  let inCatalog = false;
  let catalogHeaderIndex = -1;
  let lastCatalogEntryIndex = -1;
  let changed = false;
  const seenKeys = new Set();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^catalog:\s*(?:#.*)?$/u.test(line)) {
      inCatalog = true;
      catalogHeaderIndex = i;
      lastCatalogEntryIndex = i;
      continue;
    }
    if (!inCatalog) {
      continue;
    }
    if (line.trim() === '' || /^\s*#/u.test(line)) {
      continue;
    }
    if (!/^\s/u.test(line)) {
      inCatalog = false;
      continue;
    }
    lastCatalogEntryIndex = i;
    const match = /^(\s+)((?:'([^']+)'|"([^"]+)"|([^:#\s]+)))\s*:\s*([^#\n]+?)\s*(#.*)?$/u.exec(
      line
    );
    if (!match) {
      continue;
    }
    const indent = match[1];
    const rawKey = match[2];
    const key = match[3] ?? match[4] ?? match[5];
    const currentValue = match[6].trim();
    const comment = match[7] ? ` ${match[7]}` : '';
    seenKeys.add(key);

    const ossEntry = ossCatalog.get(key);
    if (ossEntry && !isCatalogVersionCompatible(currentValue, ossEntry.value)) {
      lines[i] = `${indent}${rawKey}: ${ossEntry.value}${comment}`;
      changed = true;
    }
  }

  if (catalogHeaderIndex === -1) {
    return { changed: false, content: privateYaml };
  }

  const missingLines = [];
  for (const [key, { rawKey, value }] of ossCatalog) {
    if (!seenKeys.has(key)) {
      missingLines.push(`  ${rawKey}: ${value}`);
    }
  }
  if (missingLines.length > 0) {
    lines.splice(lastCatalogEntryIndex + 1, 0, ...missingLines);
    changed = true;
  }

  return { changed, content: lines.join(newline) };
}

function parseExcludeEntry(entry) {
  const trimmed = String(entry ?? '').trim();
  const atIdx = trimmed.lastIndexOf('@');
  if (atIdx <= 0) {
    return { pkg: trimmed, bare: true, versions: [] };
  }
  const pkg = trimmed.slice(0, atIdx);
  const versions = trimmed
    .slice(atIdx + 1)
    .split('||')
    .map((part) => part.trim())
    .filter(Boolean);
  return { pkg, bare: false, versions };
}

function extractYamlList(yamlText, sectionKey) {
  const lines = String(yamlText ?? '').split(/\r?\n/u);
  const header = new RegExp(`^${sectionKey}:\\s*(?:#.*)?$`, 'u');
  let inSection = false;
  const items = [];
  for (const line of lines) {
    if (header.test(line)) {
      inSection = true;
      continue;
    }
    if (!inSection) {
      continue;
    }
    if (line.trim() === '' || /^\s*#/u.test(line)) {
      continue;
    }
    if (!/^\s/u.test(line)) {
      break;
    }
    const match = /^\s*-\s*(?:'([^']+)'|"([^"]+)"|([^#\s]+))\s*(?:#.*)?$/u.exec(line);
    const value = match?.[1] ?? match?.[2] ?? match?.[3];
    if (value) {
      items.push(value);
    }
  }
  return items;
}

export function mergeMinimumReleaseAgeExcludeFromOss(privateYaml, ossYaml) {
  const ossItems = extractYamlList(ossYaml, 'minimumReleaseAgeExclude');
  if (ossItems.length === 0) {
    return { changed: false, content: privateYaml };
  }
  const newline = privateYaml.includes('\r\n') ? '\r\n' : '\n';
  const lines = privateYaml.split(/\r?\n/u);
  let inSection = false;
  let sectionHeaderIndex = -1;
  let lastEntryIndex = -1;
  const firstRuleByPkg = new Map();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^minimumReleaseAgeExclude:\s*(?:#.*)?$/u.test(line)) {
      inSection = true;
      sectionHeaderIndex = i;
      lastEntryIndex = i;
      continue;
    }
    if (!inSection) {
      continue;
    }
    if (line.trim() === '' || /^\s*#/u.test(line)) {
      continue;
    }
    if (!/^\s/u.test(line)) {
      inSection = false;
      continue;
    }
    lastEntryIndex = i;
    const match = /^(\s*)-\s*(?:'([^']+)'|"([^"]+)"|([^#\s]+))\s*(?:#.*)?$/u.exec(line);
    const value = match?.[2] ?? match?.[3] ?? match?.[4];
    if (!value) {
      continue;
    }
    const parsed = parseExcludeEntry(value);
    if (!firstRuleByPkg.has(parsed.pkg)) {
      firstRuleByPkg.set(parsed.pkg, { index: i, indent: match[1], ...parsed });
    }
  }

  if (sectionHeaderIndex === -1) {
    return { changed: false, content: privateYaml };
  }

  let changed = false;
  const appended = [];

  for (const item of ossItems) {
    const ossRule = parseExcludeEntry(item);
    const existing = firstRuleByPkg.get(ossRule.pkg);
    if (!existing) {
      const formatted = `  - '${item}'`;
      appended.push(formatted);
      firstRuleByPkg.set(ossRule.pkg, { index: -1, indent: '  ', ...ossRule });
      changed = true;
      continue;
    }
    if (existing.bare) {
      continue;
    }
    if (ossRule.bare) {
      existing.bare = true;
      existing.versions = [];
      if (existing.index >= 0) {
        lines[existing.index] = `${existing.indent}- '${ossRule.pkg}'`;
      }
      changed = true;
      continue;
    }
    const missingVersions = ossRule.versions.filter((v) => !existing.versions.includes(v));
    if (missingVersions.length > 0) {
      existing.versions.push(...missingVersions);
      if (existing.index >= 0) {
        lines[existing.index] =
          `${existing.indent}- '${existing.pkg}@${existing.versions.join(' || ')}'`;
      }
      changed = true;
    }
  }

  if (appended.length > 0) {
    lines.splice(lastEntryIndex + 1, 0, ...appended);
  }

  return { changed, content: lines.join(newline) };
}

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
  const ossWorkspaceYamlPath = join(workspaceDir, 'lody-oss', 'pnpm-workspace.yaml');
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

    if (existsSync(ossWorkspaceYamlPath)) {
      const ossYaml = readFileSync(ossWorkspaceYamlPath, 'utf8');
      const catalogMerged = mergeCatalogFromOss(nextContent, ossYaml);
      if (catalogMerged.changed) {
        nextContent = catalogMerged.content;
        changed = true;
      }
      const excludeMerged = mergeMinimumReleaseAgeExcludeFromOss(nextContent, ossYaml);
      if (excludeMerged.changed) {
        nextContent = excludeMerged.content;
        changed = true;
      }
      const patchedMerged = mergePatchedDependenciesFromOss(nextContent, ossYaml);
      if (patchedMerged.changed) {
        nextContent = patchedMerged.content;
        changed = true;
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
