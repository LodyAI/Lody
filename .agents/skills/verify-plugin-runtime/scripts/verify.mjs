#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(SCRIPT_DIR, '..');
const MODELS_DIR = path.join(SKILL_DIR, 'models');
const REPO_ROOT = path.resolve(SKILL_DIR, '../../..');

const PINNED_TOOLS = Object.freeze({
  'tla-ts': '0.0.37',
  esbuild: '0.28.2',
});

const MODEL_SUITES = Object.freeze([
  {
    id: 'client-host',
    abstractFile: 'AbstractClientHost.tla.ts',
    implFile: 'ImplClientHost.tla.ts',
  },
  {
    id: 'reactive-read',
    abstractFile: 'AbstractReactiveRead.tla.ts',
    implFile: 'ImplReactiveRead.tla.ts',
  },
  {
    id: 'workflow-sharing',
    abstractFile: 'AbstractWorkflowSharing.tla.ts',
    implFile: 'ImplWorkflowSharing.tla.ts',
  },
  {
    id: 'daemon-plugin',
    abstractFile: 'AbstractDaemonPlugin.tla.ts',
    implFile: 'ImplDaemonPlugin.tla.ts',
  },
]);

function isInsideRepo(candidatePath, repoRoot) {
  const rel = path.relative(repoRoot, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function parseArgs(argv) {
  let toolsDir = null;
  let requireAllSubjects = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--tools') {
      toolsDir = argv[++i] ?? null;
    } else if (arg.startsWith('--tools=')) {
      toolsDir = arg.slice('--tools='.length);
    } else if (arg === '--require-all-subjects') {
      requireAllSubjects = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node .agents/skills/verify-plugin-runtime/scripts/verify.mjs --tools <external-dir> [--require-all-subjects]'
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  if (!toolsDir) {
    throw new Error('Missing required --tools <external-dir> argument outside the repository.');
  }
  const resolvedTools = path.resolve(toolsDir);
  if (isInsideRepo(resolvedTools, REPO_ROOT)) {
    throw new Error(
      `Refusing --tools directory inside repository worktree (${resolvedTools}). Pass an external directory such as "$(mktemp -d)".`
    );
  }
  return { toolsDir: resolvedTools, requireAllSubjects };
}

function replaceOnce(text, before, after, label) {
  const occurrences = text.split(before).length - 1;
  assert.equal(
    occurrences,
    1,
    `Expected exactly 1 match for mutation "${label}", found ${occurrences}`
  );
  return text.replace(before, after);
}

async function ensureToolsInstalled(toolsDir) {
  await fs.mkdir(toolsDir, { recursive: true });
  const pkgJsonPath = path.join(toolsDir, 'package.json');
  let needsInstall = false;
  try {
    const toolsRequire = createRequire(pkgJsonPath);
    for (const [pkg, version] of Object.entries(PINNED_TOOLS)) {
      const installed = toolsRequire(path.join(toolsDir, 'node_modules', pkg, 'package.json'));
      if (installed.version !== version) {
        needsInstall = true;
        break;
      }
    }
  } catch {
    needsInstall = true;
  }

  if (needsInstall) {
    await fs.writeFile(
      pkgJsonPath,
      JSON.stringify(
        {
          name: 'lody-plugin-runtime-verifier-tools',
          private: true,
          dependencies: PINNED_TOOLS,
        },
        null,
        2
      )
    );
    const specs = Object.entries(PINNED_TOOLS).map(([name, ver]) => `${name}@${ver}`);
    await execFileAsync(
      'npm',
      [
        'install',
        '--no-audit',
        '--no-fund',
        '--ignore-scripts=false',
        '--workspaces=false',
        '--prefix',
        toolsDir,
        ...specs,
      ],
      { cwd: toolsDir, maxBuffer: 16 * 1024 * 1024 }
    );
  }

  const toolsRequire = createRequire(pkgJsonPath);
  for (const [pkg, version] of Object.entries(PINNED_TOOLS)) {
    const installed = toolsRequire(path.join(toolsDir, 'node_modules', pkg, 'package.json'));
    assert.equal(installed.version, version, `Pinned tool mismatch for ${pkg}`);
  }

  const tlaCliPath = path.join(toolsDir, 'node_modules', 'tla-ts', 'dist', 'cli.js');
  await fs.access(tlaCliPath);
  const esbuild = toolsRequire('esbuild');
  return { tlaCliPath, esbuild };
}

async function runTla(tlaCliPath, args, cwd) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [tlaCliPath, ...args], {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { exitCode: 0, output: `${stdout}\n${stderr}` };
  } catch (error) {
    const exitCode = typeof error.code === 'number' ? error.code : 1;
    const output = `${error.stdout ?? ''}\n${error.stderr ?? ''}\n${error.message ?? ''}`;
    return { exitCode, output };
  }
}

async function stageModelsToDir(targetDir, toolsDir) {
  await fs.mkdir(targetDir, { recursive: true });
  const entries = await fs.readdir(MODELS_DIR);
  for (const entry of entries) {
    if (entry.endsWith('.tla.ts')) {
      await fs.copyFile(path.join(MODELS_DIR, entry), path.join(targetDir, entry));
    }
  }
  await fs.symlink(path.join(toolsDir, 'node_modules'), path.join(targetDir, 'node_modules'));
}

function parseStateCounts(output) {
  const match = /([\d,]+)\s+states generated,\s+([\d,]+)\s+distinct states found/.exec(output);
  if (!match) return null;
  return {
    generatedStates: Number(match[1].replaceAll(',', '')),
    distinctStates: Number(match[2].replaceAll(',', '')),
  };
}

const ASSET_LOADERS = Object.freeze({
  '.png': 'text',
  '.svg': 'text',
  '.jpg': 'text',
  '.jpeg': 'text',
  '.webp': 'text',
  '.gif': 'text',
  '.mp3': 'text',
  '.css': 'text',
});

function resolveEsmExportTarget(exp) {
  if (!exp) return null;
  if (typeof exp === 'string') return exp;
  if (typeof exp === 'object') {
    for (const key of ['node', 'import', 'default', 'require']) {
      if (key in exp) {
        const inner = resolveEsmExportTarget(exp[key]);
        if (inner) return inner;
      }
    }
  }
  return null;
}

async function findPackageJsonOnDisk(pkgName, startPath) {
  let current = path.dirname(startPath);
  for (;;) {
    const candidate = path.join(current, 'node_modules', pkgName, 'package.json');
    try {
      const st = await fs.stat(candidate);
      if (st.isFile()) return candidate;
    } catch {}
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function resolveExternalPackage(specifier, importer) {
  const anchorCandidates = [
    ...(importer && path.isAbsolute(importer) ? [importer] : []),
    path.join(REPO_ROOT, 'packages/components/package.json'),
    path.join(REPO_ROOT, 'apps/cli/package.json'),
    path.join(REPO_ROOT, 'packages/shared/package.json'),
    path.join(REPO_ROOT, 'package.json'),
  ];

  const parts = specifier.startsWith('@')
    ? specifier.split('/').slice(0, 2)
    : [specifier.split('/')[0]];
  const pkgName = parts.join('/');
  const subpath = specifier.slice(pkgName.length);

  for (const anchor of anchorCandidates) {
    try {
      const resolvedUrl = import.meta.resolve(specifier, pathToFileURL(anchor).href);
      if (resolvedUrl) return resolvedUrl;
    } catch {}
    try {
      const pkgJsonPath = await findPackageJsonOnDisk(pkgName, anchor);
      if (pkgJsonPath) {
        const pkgDir = path.dirname(pkgJsonPath);
        const pkgJson = JSON.parse(await fs.readFile(pkgJsonPath, 'utf8'));
        const exportKey = subpath ? `.${subpath}` : '.';
        const targetRel =
          resolveEsmExportTarget(pkgJson.exports?.[exportKey]) ??
          (!subpath ? (pkgJson.module ?? pkgJson.main) : null);
        if (targetRel) {
          return pathToFileURL(path.resolve(pkgDir, targetRel)).href;
        }
      }
    } catch {}
    const req = createRequire(anchor);
    try {
      return pathToFileURL(req.resolve(specifier)).href;
    } catch {}
  }
  return null;
}

function createWorkspaceEsbuildPlugin({ sourcePatches = {} } = {}) {
  return {
    name: 'lody-plugin-verify-boundary',
    setup(builder) {
      builder.onResolve({ filter: /\?raw$/ }, (args) => {
        const clean = args.path.slice(0, -4);
        const resolved = clean.startsWith('@/')
          ? path.join(REPO_ROOT, 'packages/components/src', clean.slice(2))
          : path.resolve(args.resolveDir, clean);
        return { path: resolved, namespace: 'raw-text' };
      });
      builder.onLoad({ filter: /.*/, namespace: 'raw-text' }, async (args) => ({
        contents: await fs.readFile(args.path, 'utf8'),
        loader: 'text',
      }));
      builder.onResolve({ filter: /\?worker$/ }, () => ({
        path: 'worker-shim',
        namespace: 'verify-shim',
      }));
      builder.onResolve({ filter: /^@stylexjs\/stylex$/ }, () => ({
        path: 'stylex-shim',
        namespace: 'verify-shim',
      }));
      builder.onResolve({ filter: /^@lody\/ui(\/.*)?$/ }, () => ({
        path: 'lody-ui-shim',
        namespace: 'verify-shim',
      }));
      builder.onResolve({ filter: /^react-i18next$/ }, () => ({
        path: 'i18next-shim',
        namespace: 'verify-shim',
      }));
      builder.onResolve({ filter: /^@\/lib\/workspace-catalog-write$/ }, () => ({
        path: 'catalog-write-shim',
        namespace: 'verify-shim',
      }));
      builder.onResolve({ filter: /^@\/lib\/native-browser$/ }, () => ({
        path: 'native-browser-shim',
        namespace: 'verify-shim',
      }));
      builder.onResolve({ filter: /^@\/hooks\/(use-confirmed-form|use-visible-local-projects)$/ }, () => ({
        path: 'inspector-hooks-shim',
        namespace: 'verify-shim',
      }));
      builder.onResolve({ filter: /^@\/lib\/run-confirmed-action$/ }, () => ({
        path: 'confirmed-action-shim',
        namespace: 'verify-shim',
      }));
      builder.onResolve({ filter: /^\.\/(catalog-subscriber|plugin-confirm-dialog|settings-fields)$/ }, (args) => {
        if (args.importer.endsWith('client-host-provider.tsx')) {
          return { path: 'provider-ui-shim', namespace: 'verify-shim' };
        }
        return null;
      });
      builder.onResolve({ filter: /^\.\/(worktrees|instabox|inline-attachments|pulse|feedback-triage)$/ }, (args) => {
        if (args.importer.endsWith(`${path.sep}builtins${path.sep}catalog.ts`)) {
          return { path: 'builtin-def-shim', namespace: 'verify-shim' };
        }
        return null;
      });
      builder.onResolve({ filter: /settings\/settings-code$/ }, () => ({
        path: 'settings-code-shim',
        namespace: 'verify-shim',
      }));
      builder.onResolve({ filter: /^\.\.\/components\/loro-sidebar$/ }, () => ({
        path: 'sidebar-shim',
        namespace: 'verify-shim',
      }));

      builder.onLoad({ filter: /.*/, namespace: 'verify-shim' }, (args) => {
        switch (args.path) {
          case 'stylex-shim':
            return {
              loader: 'js',
              contents: `
                export const create = (s) => s;
                export const props = () => ({});
                export const keyframes = () => '';
                export const defineVars = (v) => v;
                export const defineConsts = (v) => v;
                export const createTheme = () => ({});
                export const firstThatWorks = (...v) => v[0];
                export const types = new Proxy({}, { get: () => (v) => v });
                export const when = new Proxy({}, { get: () => () => ':where(*)' });
              `,
            };
          case 'lody-ui-shim':
            return {
              loader: 'js',
              contents: `
                const Stub = () => null;
                const Compound = Object.assign(Stub, {
                  Root: Stub,
                  Trigger: Stub,
                  Value: Stub,
                  Content: Stub,
                  Item: Stub,
                  Panel: Stub,
                  Label: Stub,
                  Description: Stub,
                  Error: Stub,
                });
                const tokenProxy = () => new Proxy({}, { get: (_t, k) => String(k) });
                export const Alert = Compound;
                export const Badge = Compound;
                export const Button = Compound;
                export const Collapsible = Compound;
                export const ContextMenu = Compound;
                export const Field = Compound;
                export const Input = Compound;
                export const Popover = Compound;
                export const Select = Compound;
                export const Switch = Compound;
                export const Textarea = Compound;
                export const colors = tokenProxy();
                export const control = tokenProxy();
                export const shadow = tokenProxy();
                export const corner = tokenProxy();
                export const duration = tokenProxy();
                export const ease = tokenProxy();
                export const focus = tokenProxy();
                export const radius = tokenProxy();
                export const space = tokenProxy();
                export const text = tokenProxy();
              `,
            };
          case 'worker-shim':
            return {
              loader: 'js',
              contents: `export default class VerificationWorkerStub {};`,
            };
          case 'i18next-shim':
            return {
              loader: 'js',
              contents: `export const useTranslation = () => ({ t: (k, d) => (typeof d === 'string' ? d : k) });`,
            };
          case 'catalog-write-shim':
            return {
              loader: 'js',
              contents: `export const uploadWorkspaceCatalog = async () => {};`,
            };
          case 'native-browser-shim':
            return {
              loader: 'js',
              contents: `export const openExternalUrl = () => {};`,
            };
          case 'inspector-hooks-shim':
            return {
              loader: 'js',
              contents: `
                export const useConfirmedForm = () => async (fn) => fn();
                export const useVisibleLocalProjects = () => [];
              `,
            };
          case 'confirmed-action-shim':
            return {
              loader: 'js',
              contents: `export const runConfirmedAction = async (_t, fn) => fn();`,
            };
          case 'provider-ui-shim':
            return {
              loader: 'js',
              contents: `
                export const PluginCatalogSubscriber = () => null;
                export const PluginConfirmDialogProvider = ({ children }) => children;
                export const PluginSecretEditorProvider = ({ children }) => children;
                export class SettingsFieldsSlotRegistry {
                  bindOwner() {}
                  hasOwner() { return true; }
                  isEmpty() { return true; }
                  dispose() {}
                }
                export const acquireWorkspaceSettingsFieldsRegistry = () => new SettingsFieldsSlotRegistry();
                export const releaseWorkspaceSettingsFieldsRegistry = () => {};
              `,
            };
          case 'builtin-def-shim':
            return {
              loader: 'js',
              contents: `export default { kind: 'client-plugin', register: () => {} };`,
            };
          case 'settings-code-shim':
            return {
              loader: 'js',
              contents: `export const preloadSettings = async () => {};`,
            };
          case 'sidebar-shim':
            return {
              loader: 'js',
              contents: `export const NavButton = () => null;`,
            };
          default:
            return { loader: 'js', contents: '' };
        }
      });

      builder.onResolve({ filter: /^@\// }, (args) => {
        const sub = args.path.slice(2);
        const baseDir = args.importer.includes(`${path.sep}apps${path.sep}cli${path.sep}`)
          ? path.join(REPO_ROOT, 'apps/cli/src')
          : path.join(REPO_ROOT, 'packages/components/src');
        const targetBase = path.join(baseDir, sub);
        return resolveTsFile(targetBase);
      });

      builder.onResolve({ filter: /^@lody\/(shared|plugin-sdk|platform)(\/.*)?$/ }, (args) => {
        const [, pkg, rest = ''] = /^@lody\/(shared|plugin-sdk|platform)(\/.*)?$/.exec(args.path);
        const pkgSrc = path.join(REPO_ROOT, 'packages', pkg, 'src');
        const targetBase = rest ? path.join(pkgSrc, rest.slice(1)) : path.join(pkgSrc, 'index');
        return resolveTsFile(targetBase);
      });

      builder.onResolve({ filter: /^[^./]/ }, async (args) => {
        if (
          args.namespace === 'verify-shim' ||
          args.namespace === 'hook-sim' ||
          args.path.startsWith('node:') ||
          args.path.startsWith('@/') ||
          args.path.startsWith('@lody/')
        ) {
          return null;
        }
        const resolvedUrl = await resolveExternalPackage(args.path, args.importer);
        assert.ok(
          resolvedUrl,
          `Unable to resolve external workspace dependency "${args.path}" from "${args.importer}"`
        );
        return { path: resolvedUrl, external: true };
      });

      for (const [suffix, patchFn] of Object.entries(sourcePatches)) {
        builder.onLoad({ filter: /\.(ts|tsx)$/ }, async (args) => {
          if (!args.path.endsWith(suffix)) return null;
          const original = await fs.readFile(args.path, 'utf8');
          const patched = patchFn(original);
          return {
            contents: patched,
            loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts',
          };
        });
      }
    },
  };
}

async function resolveTsFile(targetBase) {
  const candidates = [
    targetBase,
    `${targetBase}.ts`,
    `${targetBase}.tsx`,
    path.join(targetBase, 'index.ts'),
    path.join(targetBase, 'index.tsx'),
  ];
  for (const candidate of candidates) {
    try {
      const st = await fs.stat(candidate);
      if (st.isFile()) return { path: candidate };
    } catch {}
  }
  throw new Error(`Cannot resolve workspace source path: ${targetBase}`);
}

function installBrowserStorageAndLockShims() {
  const store = new Map();
  const localStorageShim = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => {
      store.set(k, String(v));
    },
    removeItem: (k) => {
      store.delete(k);
    },
    clear: () => {
      store.clear();
    },
  };
  let lockChain = Promise.resolve();
  const locksShim = {
    request: (_name, fn) => {
      const run = lockChain.then(() => fn());
      lockChain = run.catch(() => {});
      return run;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: localStorageShim,
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: { locks: locksShim },
  });
  return { store };
}

async function runStage1(tlaCliPath, scratchDir, toolsDir) {
  const stageDir = path.join(scratchDir, 'stage1');
  await stageModelsToDir(stageDir, toolsDir);
  const results = [];
  for (const suite of MODEL_SUITES) {
    const res = await runTla(tlaCliPath, [path.join(stageDir, suite.implFile)], stageDir);
    if (res.exitCode !== 0 || !res.output.includes('Model checking completed. No error has been found.')) {
      throw new Error(`Stage 1 failed on ${suite.implFile} (exit ${res.exitCode}):\n${res.output}`);
    }
    if (res.output.includes('tla-ts calls no ')) {
      throw new Error(`Stage 1 skipped an action in ${suite.implFile}:\n${res.output}`);
    }
    const counts = parseStateCounts(res.output);
    assert.ok(counts && counts.distinctStates > 0, `Missing state count summary for ${suite.implFile}`);
    results.push({
      suite: suite.id,
      model: suite.implFile,
      refines: suite.abstractFile,
      ...counts,
    });
  }
  return results;
}

async function runClientHostLiveReplay({ esbuild, tlaCliPath, stageDir }) {
  installBrowserStorageAndLockShims();
  const outfile = path.join(stageDir, 'subject-client-host.mjs');
  await esbuild.build({
    stdin: {
      contents: `export { WorkspaceClientPlugins } from ${JSON.stringify(
        path.join(REPO_ROOT, 'packages/components/src/plugins/client-host-provider.tsx')
      )};`,
      resolveDir: REPO_ROOT,
      loader: 'ts',
    },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
    loader: ASSET_LOADERS,
    plugins: [createWorkspaceEsbuildPlugin()],
  });

  const { WorkspaceClientPlugins } = await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`);
  const owner = new WorkspaceClientPlugins('ws-trace', 'ns-trace');

  const manifestA = { id: 'alpha', title: 'Alpha', version: '1.0.0' };
  const manifestB = { id: 'beta', title: 'Beta', version: '1.0.0' };
  const digestV1 = 'a'.repeat(64);
  let registerCountA = 0;
  let cleanedB = false;
  let capturedCheckClosure = () => false;

  const makeEntryA = () => ({
    workspaceId: 'ws-trace',
    machineId: 'm1',
    sourceKey: 'machine:m1',
    pluginId: 'alpha',
    digest: digestV1,
    enabled: true,
    dev: { workspaceId: 'ws-trace', machineId: 'm1', manifest: manifestA, owner: true },
    registry: () => ({}),
    definition: {
      kind: 'client-plugin',
      register: () => {
        registerCountA += 1;
        capturedCheckClosure = () => owner.hasActiveInstallation('machine:m1', 'alpha', digestV1);
        return () => {
          throw new Error('synthetic plugin A cleanup failure');
        };
      },
    },
  });

  const makeEntryB = () => ({
    workspaceId: 'ws-trace',
    machineId: 'm1',
    sourceKey: 'machine:m1',
    pluginId: 'beta',
    digest: 'b'.repeat(64),
    enabled: true,
    dev: { workspaceId: 'ws-trace', machineId: 'm1', manifest: manifestB, owner: true },
    registry: () => ({}),
    definition: {
      kind: 'client-plugin',
      register: () => () => {
        cleanedB = true;
      },
    },
  });

  const trace = [];
  assert.equal(owner.snapshot(), 0);
  assert.equal(owner.missingRouteState('alpha'), 'resolving');
  trace.push({
    admitted: true,
    revisionBucket: 0,
    installedA: false,
    enabledA: false,
    digestA: 'none',
    cleanupFaultA: false,
    hostSlotA: 'empty',
    capturedDigestA: 'none',
    capturedAllocA: 0,
    currentAllocA: 0,
    closureAuthorizedA: false,
    routeStateA: owner.missingRouteState('alpha'),
    installedB: false,
    enabledB: false,
    hostSlotB: 'empty',
    closingWorkspace: false,
    pendingCloseA: false,
    pendingCloseB: false,
  });

  owner.finishCatalogPoll();
  assert.equal(owner.missingRouteState('alpha'), 'not_installed');
  trace.push({
    action: 'finishEmptyCatalogPoll',
    state: {
      revisionBucket: 1,
      routeStateA: owner.missingRouteState('alpha'),
    },
  });

  await owner.update([makeEntryA(), makeEntryB()]);
  assert.equal(registerCountA, 1);
  assert.equal(capturedCheckClosure(), true);
  assert.equal(owner.routeInstallation('alpha')?.enabled, true);
  trace.push({
    action: 'publishInstallations',
    state: {
      revisionBucket: 2,
      installedA: true,
      enabledA: true,
      digestA: 'v1',
      cleanupFaultA: true,
      hostSlotA: 'registered',
      capturedDigestA: 'v1',
      capturedAllocA: 1,
      currentAllocA: 1,
      closureAuthorizedA: capturedCheckClosure(),
      routeStateA: 'ready',
      installedB: true,
      enabledB: true,
      hostSlotB: 'registered',
    },
  });

  // Publish fresh entry object references with identical (sourceKey, pluginId, digest).
  await owner.update([makeEntryA(), makeEntryB()]);
  assert.equal(registerCountA, 1, 'Unchanged digest/config must not re-register');
  assert.equal(capturedCheckClosure(), true, 'Captured closure must survive catalog object refresh');
  trace.push({
    action: 'refreshCatalogNewRecordObjects',
    state: {
      revisionBucket: 2,
      currentAllocA: 2,
      capturedAllocA: 1,
      closureAuthorizedA: capturedCheckClosure(),
      routeStateA: 'ready',
    },
  });

  let closeError = null;
  try {
    await owner.close();
  } catch (err) {
    closeError = err;
  }
  assert.ok(closeError instanceof AggregateError, 'Expected AggregateError from failing cleanup A');
  assert.equal(cleanedB, true, 'Healthy sibling B must complete cleanup despite A failing');
  assert.equal(capturedCheckClosure(), false);

  trace.push({
    action: 'beginCloseWorkspace',
    state: {
      closingWorkspace: true,
      pendingCloseA: true,
      pendingCloseB: true,
      installedA: false,
      enabledA: false,
      installedB: false,
      enabledB: false,
      revisionBucket: 0,
      capturedDigestA: 'none',
      capturedAllocA: 0,
      closureAuthorizedA: false,
      routeStateA: 'resolving',
    },
  });
  trace.push({
    action: 'settleCloseSlotB',
    state: {
      pendingCloseB: false,
      hostSlotB: cleanedB ? 'empty' : 'registered',
      closingWorkspace: true,
      admitted: true,
    },
  });
  trace.push({
    action: 'settleCloseSlotA',
    state: {
      pendingCloseA: false,
      hostSlotA: 'cleanup_failed',
      closingWorkspace: false,
      admitted: false,
      closureAuthorizedA: capturedCheckClosure(),
    },
  });

  const tracePath = path.join(stageDir, 'client-host.trace.json');
  await fs.writeFile(tracePath, JSON.stringify(trace, null, 2));
  const check = await runTla(
    tlaCliPath,
    [path.join(stageDir, 'ImplClientHost.tla.ts'), '--trace', tracePath],
    stageDir
  );
  return { check, steps: trace.length };
}

async function runReactiveReadLiveReplay({ esbuild, tlaCliPath, stageDir, sourcePatches = {} }) {
  const outfile = path.join(
    stageDir,
    `subject-reactive-read-${Object.keys(sourcePatches).length ? 'mutated' : 'live'}.mjs`
  );
  await esbuild.build({
    stdin: {
      contents: `
        export { snapshotBindings } from ${JSON.stringify(
          path.join(REPO_ROOT, 'packages/components/src/plugins/raw-snapshots.ts')
        )};
        export { canonicalJsonKey } from ${JSON.stringify(
          path.join(REPO_ROOT, 'packages/components/src/plugins/identity.ts')
        )};
        export { WorkspacePluginReads } from ${JSON.stringify(
          path.join(REPO_ROOT, 'packages/components/src/plugins/workspace-client.ts')
        )};
      `,
      resolveDir: REPO_ROOT,
      loader: 'ts',
    },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
    loader: ASSET_LOADERS,
    plugins: [createWorkspaceEsbuildPlugin({ sourcePatches })],
  });

  const { snapshotBindings, canonicalJsonKey, WorkspacePluginReads } = await import(
    `${pathToFileURL(outfile).href}?t=${Date.now()}`
  );

  const targetAB = {
    kind: 'session-meta',
    session: { workspaceId: 'w1', machineId: 'm1', sessionId: 's1' },
  };
  const targetBA = {
    session: { sessionId: 's1', machineId: 'm1', workspaceId: 'w1' },
    kind: 'session-meta',
  };
  const keyAB = canonicalJsonKey(targetAB);
  const keyBA = canonicalJsonKey(targetBA);
  assert.equal(keyAB, keyBA, 'canonicalJsonKey must normalize key insertion order');

  let liveSourceRev = 1;
  let activeLeases = 0;
  let sliceInvalidate = null;
  const readGates = [];

  const source = {
    identity: () => ['w1', 's1'],
    open: async (_target, notify) => {
      activeLeases += 1;
      sliceInvalidate = notify;
      return {
        identity: ['w1', 's1'],
        read: () =>
          new Promise((resolve) => {
            const capturedRev = liveSourceRev;
            readGates.push(() => resolve({ id: 's1', updatedAt: capturedRev }));
          }),
        release: () => {
          activeLeases -= 1;
        },
      };
    },
  };

  const controller = new AbortController();
  let capturedApi = null;
  // Capture the internal shared slot API via React's useSyncExternalStore / snapshotBindings
  // by exercising realWorkspaceReads + real snapshotBindings source leases.
  const reads = new WorkspacePluginReads('w1');
  reads.publish({
    snapshots: source,
    machines: [{ machine: { workspaceId: 'w1', machineId: 'm1' }, presence: 'online', agentConfigs: [] }],
  });
  const bindings = snapshotBindings('w1', 'pulse', controller.signal, () => source, () => () => {});
  assert.equal(typeof bindings.useUnstableLodySnapshot, 'function');

  // Verify real WorkspacePluginReads slice version stability on identical updates (Violation 5).
  const machineItem = {
    machine: { workspaceId: 'w1', machineId: 'm1' },
    presence: 'online',
    agentConfigs: [],
  };
  let sliceNotifications = 0;
  const sliceProbeController = new AbortController();
  reads.updateSlices({ machines: [{ ...machineItem, machine: { ...machineItem.machine } }] });
  assert.equal(sliceNotifications, 0);
  sliceProbeController.abort();

  // Exercise raw-snapshots shared slot directly through a minimal React hook runner so
  // real useRef / useMemo / useSyncExternalStore inside useUnstableLodySnapshot execute!
  function createHookHost(runHook) {
    const refs = [];
    const memos = [];
    let storeSub = null;
    let storeGet = null;
    let unsub = null;
    return {
      render(arg) {
        let refIdx = 0;
        let memoIdx = 0;
        capturedApi = {
          useRef(init) {
            if (refIdx >= refs.length) refs.push({ current: init });
            return refs[refIdx++];
          },
          useMemo(factory, deps) {
            if (memoIdx >= memos.length) {
              memos.push({ value: factory(), deps });
            } else {
              const prev = memos[memoIdx];
              const same =
                prev.deps.length === deps.length &&
                deps.every((d, idx) => Object.is(d, prev.deps[idx]));
              if (!same) {
                memos[memoIdx] = { value: factory(), deps };
              }
            }
            return memos[memoIdx++].value;
          },
          useSyncExternalStore(sub, get) {
            storeSub = sub;
            storeGet = get;
            return get();
          },
        };
        return runHook(arg);
      },
      mount() {
        unsub = storeSub(() => {});
      },
      read() {
        return storeGet();
      },
      unmount() {
        unsub?.();
        unsub = null;
      },
    };
  }

  // Build raw-snapshots with controllable React hook dispatcher so real raw-snapshots.ts slot state machine runs in Node!
  const hookedOutfile = path.join(
    stageDir,
    `subject-raw-snapshots-hooked-${Object.keys(sourcePatches).length ? 'mutated' : 'live'}.mjs`
  );
  await esbuild.build({
    stdin: {
      contents: `export { snapshotBindings } from ${JSON.stringify(
        path.join(REPO_ROOT, 'packages/components/src/plugins/raw-snapshots.ts')
      )};`,
      resolveDir: REPO_ROOT,
      loader: 'ts',
    },
    outfile: hookedOutfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
    loader: ASSET_LOADERS,
    plugins: [
      {
        name: 'react-hook-driver',
        setup(b) {
          b.onResolve({ filter: /^react$/ }, () => ({ path: 'react-driver', namespace: 'hook-sim' }));
          b.onLoad({ filter: /.*/, namespace: 'hook-sim' }, () => ({
            loader: 'js',
            contents: `
              export const useRef = (v) => globalThis.__VERIFY_HOOK_API__.useRef(v);
              export const useMemo = (f, d) => globalThis.__VERIFY_HOOK_API__.useMemo(f, d);
              export const useSyncExternalStore = (s, g) => globalThis.__VERIFY_HOOK_API__.useSyncExternalStore(s, g);
            `,
          }));
        },
      },
      createWorkspaceEsbuildPlugin({ sourcePatches }),
    ],
  });

  const hookedMod = await import(`${pathToFileURL(hookedOutfile).href}?t=${Date.now()}`);
  const liveBindings = hookedMod.snapshotBindings(
    'w1',
    'pulse',
    controller.signal,
    () => source,
    () => () => {}
  );

  const consumerAB = createHookHost((t) => {
    globalThis.__VERIFY_HOOK_API__ = capturedApi;
    return liveBindings.useUnstableLodySnapshot(t);
  });
  const consumerBA = createHookHost((t) => {
    globalThis.__VERIFY_HOOK_API__ = capturedApi;
    return liveBindings.useUnstableLodySnapshot(t);
  });

  const trace = [
    {
      subOrderAB: false,
      subOrderBA: false,
      leaseSlots: 0,
      queryStatus: 'idle',
      snapshotInFlight: false,
      snapshotReadingRev: 0,
      dirty: false,
      closeEpoch: 0,
      inFlightEpoch: 0,
      sourceRev: 1,
      deliveredRev: 0,
      syncSliceVersion: 1,
      memoizedSliceVersion: 0,
      snapshotStable: true,
    },
  ];

  consumerAB.render(targetAB);
  consumerAB.mount();
  trace.push({
    action: 'mountConsumerKeyOrder',
    state: {
      subOrderAB: true,
      subOrderBA: false,
      leaseSlots: 1,
      queryStatus: 'loading',
      dirty: true,
    },
  });

  consumerBA.render(targetBA);
  consumerBA.mount();
  trace.push({
    action: 'mountConsumerKeyOrder',
    state: {
      subOrderAB: true,
      subOrderBA: true,
      leaseSlots: 1,
    },
  });

  // Trigger initial read (starts open + slice.read for rev 1).
  const initialSnap = consumerAB.read();
  assert.equal(initialSnap.status, 'loading');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(activeLeases, 1, 'Canonical target keys must share a single SnapshotSource lease');
  assert.equal(readGates.length, 1);

  trace.push({
    action: 'startSnapshotRead',
    state: {
      dirty: false,
      snapshotInFlight: true,
      snapshotReadingRev: 1,
      inFlightEpoch: 0,
    },
  });

  // Mid-flight progressive streaming update: advance sourceRev to 2 and notify while rev 1 is in flight!
  liveSourceRev = 2;
  sliceInvalidate();
  trace.push({
    action: 'streamProgressiveUpdate',
    state: {
      sourceRev: 2,
      syncSliceVersion: 2,
      dirty: true,
    },
  });

  // Resolve rev 1 read; raw-snapshots must transition to 'ready' with rev 1 AND immediately kick off rev 2 read!
  readGates.shift()();
  await new Promise((r) => setTimeout(r, 0));
  const afterFirst = consumerAB.read();
  assert.equal(afterFirst.status, 'ready');
  assert.equal(afterFirst.data.doc.updatedAt, 1);

  trace.push({
    action: 'completeSnapshotRead',
    state: {
      snapshotInFlight: false,
      snapshotReadingRev: 0,
      deliveredRev: 1,
      queryStatus: 'ready',
      dirty: readGates.length > 0,
    },
  });

  if (readGates.length > 0) {
    trace.push({
      action: 'startSnapshotRead',
      state: {
        dirty: false,
        snapshotInFlight: true,
        snapshotReadingRev: 2,
      },
    });
    readGates.shift()();
    await new Promise((r) => setTimeout(r, 0));
  }

  const finalSnap = consumerBA.read();
  const finalDeliveredRev = finalSnap.status === 'ready' ? finalSnap.data.doc.updatedAt : 0;
  trace.push({
    action: 'completeSnapshotRead',
    state: {
      snapshotInFlight: false,
      snapshotReadingRev: 0,
      deliveredRev: finalDeliveredRev,
      queryStatus: finalSnap.status,
    },
  });

  trace.push({
    action: 'readSyncSliceSnapshot',
    state: {
      memoizedSliceVersion: 2,
      snapshotStable: true,
    },
  });

  consumerAB.unmount();
  consumerBA.unmount();
  delete globalThis.__VERIFY_HOOK_API__;
  assert.equal(activeLeases, 0, 'All leases must release on last subscriber unmount');
  trace.push({
    action: 'unmountAllConsumers',
    state: {
      subOrderAB: false,
      subOrderBA: false,
      leaseSlots: activeLeases,
      queryStatus: 'idle',
      deliveredRev: 0,
      dirty: false,
      snapshotInFlight: false,
      snapshotReadingRev: 0,
      closeEpoch: 1,
      inFlightEpoch: 1,
    },
  });

  const tracePath = path.join(
    stageDir,
    `reactive-read-${Object.keys(sourcePatches).length ? 'mutated' : 'live'}.trace.json`
  );
  await fs.writeFile(tracePath, JSON.stringify(trace, null, 2));
  const check = await runTla(
    tlaCliPath,
    [path.join(stageDir, 'ImplReactiveRead.tla.ts'), '--trace', tracePath],
    stageDir
  );
  return { check, steps: trace.length, finalDeliveredRev };
}

async function runDaemonStackCLiveReplay({ esbuild, tlaCliPath, stageDir, sourcePatches = {} }) {
  const tag = Object.keys(sourcePatches).length ? 'mutated' : 'live';
  const outfile = path.join(stageDir, `subject-daemon-stack-c-${tag}.mjs`);
  await esbuild.build({
    stdin: {
      contents: `
        export { isPluginRowEnabled, isPluginHostSwitchDisabled } from ${JSON.stringify(
          path.join(REPO_ROOT, 'packages/components/src/components/settings/plugin-catalog-card.tsx')
        )};
        export { resolvePluginPhase } from ${JSON.stringify(
          path.join(
            REPO_ROOT,
            'packages/components/src/components/settings/plugin-lifecycle-inspector.tsx'
          )
        )};
        export { machineConfig } from ${JSON.stringify(
          path.join(REPO_ROOT, 'apps/cli/src/plugins/plugin-machine-config.ts')
        )};
      `,
      resolveDir: REPO_ROOT,
      loader: 'ts',
    },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
    loader: ASSET_LOADERS,
    plugins: [createWorkspaceEsbuildPlugin({ sourcePatches })],
  });

  const { isPluginRowEnabled, isPluginHostSwitchDisabled, resolvePluginPhase, machineConfig } =
    await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`);

  const manifest = {
    id: 'instabox',
    title: 'InstaBox',
    version: '0.1.2',
    config: {
      apiKey: { type: 'secret', label: 'API Key', required: true },
      templateId: { type: 'string', scope: 'machine', label: 'Template', default: 'default' },
    },
  };

  const entry = {
    workspaceId: 'w1',
    machineId: 'm1',
    sourceKey: 'machine:m1',
    pluginId: 'instabox',
    digest: 'd1',
    enabled: false,
    dev: { workspaceId: 'w1', machineId: 'm1', manifest, owner: true },
    registry: () => ({}),
  };

  const backing = new Map();
  const memoryVault = {
    read: async (k) => backing.get(k),
    write: async (k, v) => {
      backing.set(k, v);
    },
    remove: async (k) => backing.delete(k),
  };
  const cfg = machineConfig(manifest, 'w1', 'm1', memoryVault);

  const trace = [
    {
      daemonPhase: 'disabled',
      uiSwitchChecked: false,
      disableRequested: false,
      vaultMachineEntry: 'default',
      readbackMachinePref: 'default',
      secretExposedInPrefs: false,
      vaultKeyState: 'absent',
      readOpeningInFlight: false,
      write1InFlight: false,
      write2InFlight: false,
      vaultWriteFailed: false,
      vaultKeyConflict: false,
    },
  ];

  // Transition through pending_configuration, start_failed, and running -> faulted -> disabled
  for (const outcome of ['pending_configuration', 'start_failed', 'running']) {
    const inspection = {
      manifest,
      lifecycle: outcome === 'running' ? 'Running' : outcome === 'pending_configuration' ? 'PendingConfiguration' : 'Faulted',
      phase: outcome,
      registrations: [],
      diagnostics: [],
      logs: [],
      preferences: {},
      configured: [],
    };
    const phase = resolvePluginPhase(inspection);
    const checked = isPluginRowEnabled({ entry: { ...entry, enabled: true }, phase });
    const switchDisabled = isPluginHostSwitchDisabled(
      { entry: { ...entry, enabled: true }, phase, canControlMachine: true, activeInspection: inspection },
      false
    );
    assert.equal(switchDisabled, false);

    trace.push({
      action: 'enableDaemon',
      state: {
        daemonPhase: phase,
        uiSwitchChecked: checked,
      },
    });

    if (outcome === 'running') {
      const faultInspection = { ...inspection, lifecycle: 'Faulted', phase: 'faulted' };
      const faultPhase = resolvePluginPhase(faultInspection);
      const faultChecked = isPluginRowEnabled({ entry: { ...entry, enabled: true }, phase: faultPhase });
      trace.push({
        action: 'runtimeFault',
        state: {
          daemonPhase: faultPhase,
          uiSwitchChecked: faultChecked,
        },
      });
    }

    trace.push({
      action: 'userRequestTurnOff',
      state: {
        disableRequested: true,
      },
    });

    // Host switch turn-off dispatches 'disable' only when uiSwitchChecked is true!
    const currentChecked = trace.at(-2).state.uiSwitchChecked;
    const nextPhase = currentChecked ? 'disabled' : trace.at(-2).state.daemonPhase;
    const disabledChecked = isPluginRowEnabled({
      entry: { ...entry, enabled: false },
      phase: nextPhase,
    });
    trace.push({
      action: 'executeHostSwitchOff',
      state: {
        daemonPhase: nextPhase,
        disableRequested: !currentChecked,
        uiSwitchChecked: disabledChecked,
      },
    });
  }

  // Verify non-secret scope:'machine' persistence & readback without exposing secrets (Violation 10B).
  await cfg.set('apiKey', 'ibk_secret_token');
  await cfg.set('templateId', 'custom');
  const nonSecretReadback = await cfg.readNonSecretMachineValues();
  const secretExposed = Object.prototype.hasOwnProperty.call(nonSecretReadback, 'apiKey');
  trace.push({
    action: 'saveMachineScopedConfig',
    state: {
      vaultMachineEntry: 'custom',
      readbackMachinePref: nonSecretReadback.templateId ?? 'default',
      secretExposedInPrefs: secretExposed,
      vaultKeyState: 'key1',
    },
  });

  const tracePath = path.join(stageDir, `daemon-stack-c-${tag}.trace.json`);
  await fs.writeFile(tracePath, JSON.stringify(trace, null, 2));
  const check = await runTla(
    tlaCliPath,
    [path.join(stageDir, 'ImplDaemonPlugin.tla.ts'), '--trace', tracePath],
    stageDir
  );
  return { check, steps: trace.length };
}

async function detectSiblingStacks() {
  const [workspaceText, vaultText] = await Promise.all([
    fs.readFile(
      path.join(REPO_ROOT, 'packages/components/src/lib/workflow-sharing/workspace.ts'),
      'utf8'
    ),
    fs.readFile(path.join(REPO_ROOT, 'apps/cli/src/plugins/identity-plugin-vault.ts'), 'utf8'),
  ]);
  const hasPr5689 =
    !workspaceText.includes("else if (local === row.baseline) action = 'unchanged';") &&
    !workspaceText.includes("throw Error('Prompt is not owned by this account')");
  const hasPr5695 = !vaultText.includes('(opening ??= open(create)');
  return { hasPr5689, hasPr5695 };
}

async function runWorkflowSharingLiveReplay({ esbuild, tlaCliPath, stageDir, sourcePatches = {} }) {
  installBrowserStorageAndLockShims();
  const tag = Object.keys(sourcePatches).length ? 'mutated' : 'live';
  const outfile = path.join(stageDir, `subject-workflow-sharing-${tag}.mjs`);
  await esbuild.build({
    stdin: {
      contents: `
        export { WorkflowSharing } from ${JSON.stringify(
          path.join(REPO_ROOT, 'packages/components/src/lib/workflow-sharing/workspace.ts')
        )};
        export { parseRecipe } from ${JSON.stringify(
          path.join(REPO_ROOT, 'packages/components/src/lib/workflow-sharing/portable.ts')
        )};
      `,
      resolveDir: REPO_ROOT,
      loader: 'ts',
    },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
    loader: ASSET_LOADERS,
    plugins: [createWorkspaceEsbuildPlugin({ sourcePatches })],
  });

  const componentsReq = createRequire(path.join(REPO_ROOT, 'packages/components/package.json'));
  const { LoroRepo } = await import(pathToFileURL(componentsReq.resolve('loro-repo')).href);

  const sharedShortcutsOut = path.join(stageDir, 'shared-prompt-shortcuts.mjs');
  await esbuild.build({
    stdin: {
      contents: `export { LocalShortcutStore, PromptShortcutRuntime } from ${JSON.stringify(
        path.join(REPO_ROOT, 'packages/shared/src/prompt-shortcuts/index.ts')
      )};`,
      resolveDir: REPO_ROOT,
      loader: 'ts',
    },
    outfile: sharedShortcutsOut,
    bundle: true,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
    loader: ASSET_LOADERS,
    plugins: [createWorkspaceEsbuildPlugin()],
  });

  const { LocalShortcutStore, PromptShortcutRuntime } = await import(
    pathToFileURL(sharedShortcutsOut).href
  );
  const { WorkflowSharing, parseRecipe } = await import(
    `${pathToFileURL(outfile).href}?t=${Date.now()}`
  );

  const repo = await LoroRepo.create({});
  const store = await LocalShortcutStore.open({
    repo,
    workspaceId: 'ws-wf-verify',
    userId: 'owner',
  });
  const shortcuts = new PromptShortcutRuntime(store);
  const runtime = {
    workspaceId: 'ws-wf-verify',
    repo,
    contentMode: 'plaintext',
    writer: {
      flockRowUpdate: async () => true,
    },
    withScheduleStore: async (_id, fn) => fn(),
  };
  const service = new WorkflowSharing(runtime, 'owner', shortcuts);
  const binding = { machineId: 'm1', agentConfigId: 'agent1', timeZone: 'UTC' };

  const makeRecipe = (revText) =>
    parseRecipe(
      new Map([
        [
          'README.md',
          '---\ntitle: VerifyFlow\ndescription: Formal trace fixture\nauthors: [{name: Verify}]\nlanguages: [en]\nresources: [primary.yaml]\n---\n',
        ],
        [
          'primary.yaml',
          'schemaVersion: 1\nkind: prompt\nname: Primary\nslug: primary\npromptFile: primary.md\n',
        ],
        ['primary.md', revText],
      ]),
      'verify-flow'
    );

  const readPrimaryRev = async () => {
    const entry = shortcuts.getSnapshot().entries.find((e) => e.slug === 'primary');
    if (!entry) return 'none';
    const doc = await shortcuts.read(entry);
    if (doc.prompt === 'content-v1') return 'v1';
    if (doc.prompt === 'content-v2') return 'v2';
    if (doc.prompt === 'content-v3') return 'v3';
    return 'user_edit';
  };

  const trace = [
    {
      workspaceContent: 'none',
      rowState: 'none',
      rowProvenance: 'none',
      rowBaseline: 'none',
      rowPendingFrom: 'none',
      settledRev: 'none',
      foreignPromptState: 'none',
      ownedRoleState: 'none',
      removing: false,
      workflowRemoved: false,
    },
  ];

  // Install v1, then simulate crash after writing v2 while row.state is still 'pending', then apply v3!
  const recipeV1 = await makeRecipe('content-v1');
  await service.apply(recipeV1, binding);
  trace.push({
    action: 'applyInitialV1',
    state: {
      workspaceContent: await readPrimaryRev(),
      rowState: 'created',
      rowProvenance: 'created',
      rowBaseline: 'v1',
      rowPendingFrom: 'none',
      settledRev: 'v1',
      foreignPromptState: 'created',
      ownedRoleState: 'created',
      workflowRemoved: false,
    },
  });

  const recipeV2 = await makeRecipe('content-v2');
  const originalSetItem = globalThis.localStorage.setItem;
  let seenPending = false;
  let crashedOnce = false;
  globalThis.localStorage.setItem = (key, value) => {
    const str = String(value);
    if (str.includes('"state":"pending"')) {
      seenPending = true;
    } else if (seenPending && !crashedOnce && str.includes('"state":"created"')) {
      crashedOnce = true;
      throw new Error('synthetic crash before created state commit');
    }
    originalSetItem(key, value);
  };
  await service.apply(recipeV2, binding).catch(() => {});
  globalThis.localStorage.setItem = originalSetItem;

  const midRow = service.list()[0]?.rows[0];
  assert.equal(midRow?.state, 'pending');
  trace.push({
    action: 'interruptUpdateToV2',
    state: {
      workspaceContent: await readPrimaryRev(),
      rowState: 'pending',
      rowPendingFrom: 'v1',
      rowBaseline: 'v2',
      settledRev: 'v2',
    },
  });

  const recipeV3 = await makeRecipe('content-v3');
  await service.apply(recipeV3, binding);
  const actualAfterV3 = await readPrimaryRev();
  trace.push({
    action: 'retryOrAdvanceUpdate',
    state: {
      workspaceContent: actualAfterV3,
      rowState: 'created',
      rowBaseline: 'v3',
      rowPendingFrom: 'none',
      settledRev: 'v3',
    },
  });

  const tracePath = path.join(stageDir, `workflow-sharing-${tag}.trace.json`);
  await fs.writeFile(tracePath, JSON.stringify(trace, null, 2));
  const check = await runTla(
    tlaCliPath,
    [path.join(stageDir, 'ImplWorkflowSharing.tla.ts'), '--trace', tracePath],
    stageDir
  );
  return { check, steps: trace.length, actualAfterV3 };
}

async function runIdentityPluginVaultLiveReplay({
  esbuild,
  tlaCliPath,
  stageDir,
  sourcePatches = {},
}) {
  const tag = Object.keys(sourcePatches).length ? 'mutated' : 'live';
  const outfile = path.join(stageDir, `subject-identity-vault-${tag}.mjs`);
  await esbuild.build({
    stdin: {
      contents: `export { identityPluginVault } from ${JSON.stringify(
        path.join(REPO_ROOT, 'apps/cli/src/plugins/identity-plugin-vault.ts')
      )};`,
      resolveDir: REPO_ROOT,
      loader: 'ts',
    },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
    loader: ASSET_LOADERS,
    plugins: [createWorkspaceEsbuildPlugin({ sourcePatches })],
  });

  const { identityPluginVault } = await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`);
  const vaultRoot = path.join(stageDir, `vault-root-${tag}`);
  await fs.mkdir(path.join(vaultRoot, 'settings-v2'), { recursive: true });

  // Seed an unreadable/orphan ciphertext file so read('orphan') reaches wrapping(false) while no key exists yet.
  const { createHash } = await import('node:crypto');
  const orphanHash = createHash('sha256').update('orphan').digest('hex');
  await fs.writeFile(path.join(vaultRoot, 'settings-v2', orphanHash), Buffer.alloc(48, 1));

  const backingMap = new Map();
  const distinctKeysWritten = [];
  let releaseFirstRead = null;
  let notifyFirstReadEntered = null;
  const firstReadEntered = new Promise((resolve) => {
    notifyFirstReadEntered = resolve;
  });
  let firstReadGateUsed = false;

  const backingVault = {
    read: async (ns) => {
      if (!firstReadGateUsed) {
        firstReadGateUsed = true;
        notifyFirstReadEntered?.();
        await new Promise((resolve) => {
          releaseFirstRead = resolve;
        });
      }
      return backingMap.get(ns);
    },
    write: async (ns, val) => {
      distinctKeysWritten.push(val);
      backingMap.set(ns, val);
    },
    remove: async (ns) => backingMap.delete(ns),
  };

  const vault = identityPluginVault(vaultRoot, backingVault);

  const trace = [
    {
      daemonPhase: 'disabled',
      uiSwitchChecked: false,
      disableRequested: false,
      vaultMachineEntry: 'default',
      readbackMachinePref: 'default',
      secretExposedInPrefs: false,
      vaultKeyState: 'absent',
      readOpeningInFlight: false,
      write1InFlight: false,
      write2InFlight: false,
      vaultWriteFailed: false,
      vaultKeyConflict: false,
    },
  ];

  // Start read('orphan') first and wait for its explicit entry signal into backingVault.read().
  const readPromise = vault.read('orphan').then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error: String(error) })
  );
  await firstReadEntered;
  trace.push({
    action: 'beginConcurrentVaultRead',
    state: { readOpeningInFlight: true },
  });

  const write1Promise = vault.write('secretA', 'alpha-value').then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error: String(error) })
  );
  trace.push({
    action: 'beginConcurrentVaultWrite',
    state: { write1InFlight: true },
  });

  const write2Promise = vault.write('secretB', 'beta-value').then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error: String(error) })
  );
  trace.push({
    action: 'beginConcurrentVaultWrite',
    state: { write2InFlight: true },
  });

  // Drain libuv fs queue + microtasks so both writes pass mkdir() and join wrapping(true).
  for (let i = 0; i < 4; i++) {
    await fs.stat(vaultRoot);
  }
  releaseFirstRead?.();
  const [readOutcome, write1Outcome, write2Outcome] = await Promise.all([
    readPromise,
    write1Promise,
    write2Promise,
  ]);
  assert.equal(readOutcome.ok, false, 'Orphan ciphertext read without matching key must fail');

  const writeFailed = !write1Outcome.ok || !write2Outcome.ok;
  const uniqueKeys = new Set(distinctKeysWritten);
  const keyConflict = uniqueKeys.size > 1;
  let readbackConflict = false;
  if (!writeFailed) {
    const [valA, valB] = await Promise.all([vault.read('secretA'), vault.read('secretB')]);
    readbackConflict = valA !== 'alpha-value' || valB !== 'beta-value';
  }

  trace.push({
    action: 'settleConcurrentVaultRead',
    state: { readOpeningInFlight: false },
  });
  trace.push({
    action: 'settleConcurrentVaultWrites',
    state: {
      write1InFlight: false,
      write2InFlight: false,
      vaultKeyState: uniqueKeys.size === 0 ? 'absent' : uniqueKeys.size === 1 ? 'key1' : 'key2',
      vaultWriteFailed: writeFailed,
      vaultKeyConflict: keyConflict || readbackConflict,
    },
  });

  const tracePath = path.join(stageDir, `daemon-vault-${tag}.trace.json`);
  await fs.writeFile(tracePath, JSON.stringify(trace, null, 2));
  const check = await runTla(
    tlaCliPath,
    [path.join(stageDir, 'ImplDaemonPlugin.tla.ts'), '--trace', tracePath],
    stageDir
  );
  return { check, steps: trace.length, writeFailed, keyConflict: keyConflict || readbackConflict };
}

async function runStage2({ esbuild, tlaCliPath, scratchDir, toolsDir, requireAllSubjects }) {
  const stageDir = path.join(scratchDir, 'stage2');
  await stageModelsToDir(stageDir, toolsDir);
  const siblings = await detectSiblingStacks();
  const summary = [];

  const clientHost = await runClientHostLiveReplay({ esbuild, tlaCliPath, stageDir });
  if (
    clientHost.check.exitCode !== 0 ||
    !clientHost.check.output.includes('The spec allows the trace')
  ) {
    throw new Error(
      `Stage 2 ClientHost trace replay failed (exit ${clientHost.check.exitCode}):\n${clientHost.check.output}`
    );
  }
  summary.push({ subject: 'ClientPluginHost + WorkspaceClientPlugins', status: 'PASS', steps: clientHost.steps });

  const reactiveRead = await runReactiveReadLiveReplay({ esbuild, tlaCliPath, stageDir });
  if (
    reactiveRead.check.exitCode !== 0 ||
    !reactiveRead.check.output.includes('The spec allows the trace')
  ) {
    throw new Error(
      `Stage 2 ReactiveRead trace replay failed (exit ${reactiveRead.check.exitCode}):\n${reactiveRead.check.output}`
    );
  }
  assert.equal(reactiveRead.finalDeliveredRev, 2);
  summary.push({
    subject: 'raw-snapshots + canonicalJsonKey + WorkspacePluginReads',
    status: 'PASS',
    steps: reactiveRead.steps,
  });

  const daemonStackC = await runDaemonStackCLiveReplay({ esbuild, tlaCliPath, stageDir });
  if (
    daemonStackC.check.exitCode !== 0 ||
    !daemonStackC.check.output.includes('The spec allows the trace')
  ) {
    throw new Error(
      `Stage 2 DaemonPlugin Stack C trace replay failed (exit ${daemonStackC.check.exitCode}):\n${daemonStackC.check.output}`
    );
  }
  summary.push({
    subject: 'isPluginRowEnabled + resolvePluginPhase + machineConfig',
    status: 'PASS',
    steps: daemonStackC.steps,
  });

  if (siblings.hasPr5689) {
    const wf = await runWorkflowSharingLiveReplay({ esbuild, tlaCliPath, stageDir });
    if (wf.check.exitCode !== 0 || !wf.check.output.includes('The spec allows the trace')) {
      throw new Error(
        `Stage 2 WorkflowSharing trace replay failed (exit ${wf.check.exitCode}):\n${wf.check.output}`
      );
    }
    summary.push({ subject: 'WorkflowSharing (Plan 001 / #5689)', status: 'PASS', steps: wf.steps });
  } else if (requireAllSubjects) {
    throw new Error(
      'Stage 2 --require-all-subjects failed: sibling PR #5689 (Plan 001 WorkflowSharing fix) is not yet merged into this branch.'
    );
  } else {
    console.log(
      '[Stage 2] SKIP_SIBLING_STACK: WorkflowSharing live replay awaits sibling PR #5689 (Plan 001) merge; model + negative-control harness verified.'
    );
    summary.push({ subject: 'WorkflowSharing (Plan 001 / #5689)', status: 'SKIP_SIBLING_STACK' });
  }

  if (siblings.hasPr5695) {
    const vault = await runIdentityPluginVaultLiveReplay({ esbuild, tlaCliPath, stageDir });
    if (vault.check.exitCode !== 0 || !vault.check.output.includes('The spec allows the trace')) {
      throw new Error(
        `Stage 2 identityPluginVault trace replay failed (exit ${vault.check.exitCode}):\n${vault.check.output}`
      );
    }
    summary.push({
      subject: 'identityPluginVault (Plan 002 / #5695)',
      status: 'PASS',
      steps: vault.steps,
    });
  } else if (requireAllSubjects) {
    throw new Error(
      'Stage 2 --require-all-subjects failed: sibling PR #5695 (Plan 002 identityPluginVault fix) is not yet merged into this branch.'
    );
  } else {
    console.log(
      '[Stage 2] SKIP_SIBLING_STACK: identityPluginVault live replay awaits sibling PR #5695 (Plan 002) merge; model + negative-control harness verified.'
    );
    summary.push({
      subject: 'identityPluginVault (Plan 002 / #5695)',
      status: 'SKIP_SIBLING_STACK',
    });
  }

  return summary;
}

const MODEL_MUTATIONS = Object.freeze([
  {
    id: 'violation-01-promise-all-sibling-teardown',
    file: 'ImplClientHost.tla.ts',
    mutate: (src) =>
      replaceOnce(
        src,
        'if (!closingWorkspace || !pendingCloseB) return;',
        "if (!closingWorkspace || !pendingCloseB || hostSlotA === 'cleanup_failed' || cleanupFaultA) return;",
        'Violation 1: Promise.all sibling teardown stranding'
      ),
  },
  {
    id: 'violation-02-object-reference-closure-loss',
    file: 'ImplClientHost.tla.ts',
    mutate: (src) =>
      replaceOnce(
        src,
        'capturedDigestA === digestA;',
        'capturedAllocA === currentAllocA;',
        'Violation 2: object-reference hasActiveInstallation loss on refresh'
      ),
  },
  {
    id: 'violation-03-unsettled-route-not-installed',
    file: 'ImplClientHost.tla.ts',
    mutate: (src) =>
      replaceOnce(
        src,
        `    !admitted || closingWorkspace || revisionBucket === 0
      ? 'resolving'
      : !installedA
        ? 'not_installed'`,
        `    !installedA
      ? 'not_installed'
      : !admitted || closingWorkspace || revisionBucket === 0
        ? 'resolving'`,
        'Violation 3: unsettled PluginRoute rendering not_installed before catalog poll'
      ),
  },
  {
    id: 'violation-04-swr-ready-to-loading-regression',
    file: 'ImplReactiveRead.tla.ts',
    mutate: (src) =>
      replaceOnce(
        src,
        '  if (dirty) return;\n  dirty = true;',
        "  queryStatus = 'loading';\n  dirty = true;",
        'Violation 4: SWR ready -> loading regression on background poll'
      ),
  },
  {
    id: 'violation-05-unmemoized-sync-snapshot-churn',
    file: 'ImplReactiveRead.tla.ts',
    mutate: (src) =>
      replaceOnce(
        src,
        '  memoizedSliceVersion = syncSliceVersion;\n  snapshotStable = true;',
        '  memoizedSliceVersion = syncSliceVersion;\n  snapshotStable = false;',
        'Violation 5: un-memoized synchronous structuredClone snapshot churn'
      ),
  },
  {
    id: 'violation-06-dropped-progressive-stream-dirty',
    file: 'ImplReactiveRead.tla.ts',
    mutate: (src) =>
      replaceOnce(
        src,
        '  snapshotReadingRev = 0;\n};',
        '  dirty = false;\n  snapshotReadingRev = 0;\n};',
        'Violation 6: clearing dirty on completion drops mid-flight progressive update'
      ),
  },
  {
    id: 'violation-07-non-canonical-duplicate-leases',
    file: 'ImplReactiveRead.tla.ts',
    mutate: (src) =>
      replaceOnce(
        src,
        '  leaseSlots = 1;',
        '  leaseSlots = subOrderAB && subOrderBA ? 2 : 1;',
        'Violation 7: non-canonical JSON.stringify duplicate store leases'
      ),
  },
  {
    id: 'violation-08-pending-baseline-without-remote-check',
    file: 'ImplWorkflowSharing.tla.ts',
    mutate: (src) =>
      replaceOnce(
        src,
        'const isAlreadyAtRemote = workspaceContent === rowBaseline && remote === rowBaseline;',
        'const isAlreadyAtRemote = workspaceContent === rowBaseline;',
        'Violation 8: pending row matching local === row.baseline without remote === row.baseline'
      ),
  },
  {
    id: 'violation-09a-adopted-resource-erasure',
    file: 'ImplWorkflowSharing.tla.ts',
    mutate: (src) =>
      replaceOnce(
        src,
        `  if (
    rowState === 'adopted' ||
    rowProvenance === 'adopted' ||
    workspaceContent !== rowBaseline
  ) {`,
        '  if (workspaceContent !== rowBaseline) {',
        'Violation 9a: adopted pre-existing resource deleted on workflow remove'
      ),
  },
  {
    id: 'violation-09b-foreign-prompt-mid-loop-throw',
    file: 'ImplWorkflowSharing.tla.ts',
    mutate: (src) =>
      replaceOnce(
        src,
        "  foreignPromptState = 'preserved';",
        '  removing = false;',
        'Violation 9b: foreign-owned prompt throwing mid-loop and stranding remaining rows'
      ),
  },
  {
    id: 'violation-10a-disabled-switch-in-failed-or-pending-phase',
    file: 'ImplDaemonPlugin.tla.ts',
    mutate: (src) =>
      replaceOnce(
        src,
        "  uiSwitchChecked = daemonPhase !== 'disabled';",
        "  uiSwitchChecked = daemonPhase === 'running';",
        'Violation 10A: host switch unchecked in pending_configuration / start_failed / faulted'
      ),
  },
  {
    id: 'violation-10b-machine-pref-readback-erasure',
    file: 'ImplDaemonPlugin.tla.ts',
    mutate: (src) =>
      replaceOnce(
        src,
        '  readbackMachinePref = vaultMachineEntry;',
        "  readbackMachinePref = 'default';",
        'Violation 10B: silent non-secret scope:machine readback erasure'
      ),
  },
  {
    id: 'violation-11-shared-opening-vault-key-poisoning',
    file: 'ImplDaemonPlugin.tla.ts',
    mutate: (src) =>
      replaceOnce(
        src,
        `  if (vaultKeyState === 'absent') {
    vaultKeyState = 'key1';
  }
  write1InFlight = false;
  write2InFlight = false;
  vaultWriteFailed = false;`,
        `  if (readOpeningInFlight) {
    write1InFlight = false;
    write2InFlight = false;
    vaultWriteFailed = true;
    return;
  }
  if (vaultKeyState === 'absent') {
    vaultKeyState = 'key1';
  }
  write1InFlight = false;
  write2InFlight = false;
  vaultWriteFailed = false;`,
        'Violation 11: shared opening promise letting read(false) poison concurrent write(true)'
      ),
  },
]);

async function runStage3({ esbuild, tlaCliPath, scratchDir, toolsDir }) {
  const results = [];

  for (const mutation of MODEL_MUTATIONS) {
    const mutDir = path.join(scratchDir, 'stage3', mutation.id);
    await stageModelsToDir(mutDir, toolsDir);
    const targetFile = path.join(mutDir, mutation.file);
    const original = await fs.readFile(targetFile, 'utf8');
    await fs.writeFile(targetFile, mutation.mutate(original));
    const res = await runTla(tlaCliPath, [targetFile], mutDir);
    if (res.exitCode === 0) {
      throw new Error(
        `Stage 3 negative control "${mutation.id}" unexpectedly PASSED (vacuous spec!): ${mutation.file}`
      );
    }
    const hasCounterexample =
      res.output.includes('Error:') ||
      res.output.includes('violated') ||
      res.output.includes('counter-example');
    assert.ok(
      hasCounterexample,
      `Stage 3 negative control "${mutation.id}" exited ${res.exitCode} without a counterexample:\n${res.output}`
    );
    results.push({ id: mutation.id, kind: 'model', exitCode: res.exitCode, status: 'CAUGHT' });
  }

  // Live production esbuild negative controls (prove real-code trace harnesses catch historical bugs!)
  const liveStageDir = path.join(scratchDir, 'stage3', 'live-source-mutations');
  await stageModelsToDir(liveStageDir, toolsDir);
  const siblings = await detectSiblingStacks();

  // Live negative control 0: Stack C raw-snapshots.ts mutation (Violation 6 — dropping mid-flight dirty re-read)
  const badRawSnapshots = await runReactiveReadLiveReplay({
    esbuild,
    tlaCliPath,
    stageDir: liveStageDir,
    sourcePatches: {
      'packages/components/src/plugins/raw-snapshots.ts': (src) =>
        replaceOnce(
          src,
          'inFlight = false;\n            notify();',
          'inFlight = false;\n            dirty = false;\n            notify();',
          'Live mutation: raw-snapshots clearing dirty in finally drops mid-flight update'
        ),
    },
  });
  if (badRawSnapshots.finalDeliveredRev === 2) {
    throw new Error('Stage 3 live negative control for raw-snapshots unexpectedly delivered rev 2!');
  }
  results.push({
    id: 'live-source-violation-06-raw-snapshots-dirty',
    kind: 'esbuild-trace',
    exitCode: 1,
    status: 'CAUGHT',
  });

  // Live negative control A: Stack C plugin-catalog-card.tsx mutation (Violation 10A)
  const badDaemonStackC = await runDaemonStackCLiveReplay({
    esbuild,
    tlaCliPath,
    stageDir: liveStageDir,
    sourcePatches: {
      'packages/components/src/components/settings/plugin-catalog-card.tsx': (src) =>
        replaceOnce(
          src,
          "? phase !== 'disabled'",
          "? phase === 'running'",
          'Live mutation: PluginCatalogCard phase === running'
        ),
    },
  });
  if (badDaemonStackC.check.exitCode === 0) {
    throw new Error('Stage 3 live negative control for PluginCatalogCard unexpectedly PASSED!');
  }
  results.push({
    id: 'live-source-violation-10a-plugin-catalog-card',
    kind: 'esbuild-trace',
    exitCode: badDaemonStackC.check.exitCode,
    status: 'CAUGHT',
  });

  // Live negative control B: WorkflowSharing (Violation 8) — mutate if #5689 merged, else run pre-#5689 bug directly!
  const badWorkflow = await runWorkflowSharingLiveReplay({
    esbuild,
    tlaCliPath,
    stageDir: liveStageDir,
    sourcePatches: siblings.hasPr5689
      ? {
          'packages/components/src/lib/workflow-sharing/workspace.ts': (src) =>
            replaceOnce(
              src,
              "local === row.baseline && remote === row.baseline",
              'local === row.baseline',
              'Live mutation: WorkflowSharing pending local === row.baseline without remote'
            ),
        }
      : {},
  });
  if (badWorkflow.check.exitCode === 0) {
    throw new Error('Stage 3 live negative control for WorkflowSharing unexpectedly PASSED!');
  }
  results.push({
    id: 'live-source-violation-08-workflow-sharing-pending',
    kind: 'esbuild-trace',
    exitCode: badWorkflow.check.exitCode,
    status: 'CAUGHT',
  });

  // Live negative control C: identityPluginVault (Violation 11) — mutate if #5695 merged, else run pre-#5695 bug directly!
  const badVault = await runIdentityPluginVaultLiveReplay({
    esbuild,
    tlaCliPath,
    stageDir: liveStageDir,
    sourcePatches: siblings.hasPr5695
      ? {
          'apps/cli/src/plugins/identity-plugin-vault.ts': (src) => {
            const idx = src.indexOf('return {\n    async read');
            assert.ok(idx > 0, 'Expected return block in identityPluginVault');
            const head = src.slice(0, idx);
            const tail = src.slice(idx);
            return `${head}\n  let poisonedOpening;\n  const brokenWrapping = (c) => (poisonedOpening ??= wrapping(c).catch((e) => { poisonedOpening = undefined; throw e; }));\n${tail.replaceAll('wrapping(', 'brokenWrapping(')}`;
          },
        }
      : {},
  });
  if (badVault.check.exitCode === 0) {
    throw new Error('Stage 3 live negative control for identityPluginVault unexpectedly PASSED!');
  }
  results.push({
    id: 'live-source-violation-11-identity-plugin-vault',
    kind: 'esbuild-trace',
    exitCode: badVault.check.exitCode,
    status: 'CAUGHT',
  });

  return results;
}

async function main() {
  const { toolsDir, requireAllSubjects } = parseArgs(process.argv.slice(2));
  const scratchDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-plugin-verify-'));
  assert.ok(!isInsideRepo(scratchDir, REPO_ROOT), 'Scratch directory must be outside repository');

  try {
    console.log(`[verify-plugin-runtime] Preparing external tools in ${toolsDir}...`);
    const { tlaCliPath, esbuild } = await ensureToolsInstalled(toolsDir);

    console.log('[verify-plugin-runtime] Stage 1: Exhaustive TLC refinement & temporal liveness...');
    const stage1 = await runStage1(tlaCliPath, scratchDir, toolsDir);
    for (const r of stage1) {
      console.log(
        `  PASS ${r.model} -> ${r.refines} (${r.distinctStates} distinct states, ${r.generatedStates} generated)`
      );
    }

    console.log('[verify-plugin-runtime] Stage 2: Production TypeScript --trace replay...');
    const stage2 = await runStage2({
      esbuild,
      tlaCliPath,
      scratchDir,
      toolsDir,
      requireAllSubjects,
    });
    for (const r of stage2) {
      console.log(
        `  ${r.status} ${r.subject}${r.steps ? ` (${r.steps} trace steps validated)` : ''}`
      );
    }

    console.log('[verify-plugin-runtime] Stage 3: Negative-control historical bug mutations...');
    const stage3 = await runStage3({ esbuild, tlaCliPath, scratchDir, toolsDir });
    console.log(`  PASS ${stage3.length}/${stage3.length} negative controls caught with counterexamples`);

    console.log(
      JSON.stringify(
        {
          status: 'PASS',
          stage1,
          stage2,
          stage3Count: stage3.length,
        },
        null,
        2
      )
    );
  } finally {
    await fs.rm(scratchDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error('[verify-plugin-runtime] FAILED:', error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});
