import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { loadWorkspace, matchesAnyGlob } from './select-ci-scope.mjs';

const NATIVE_TEST_INPUTS = [
  '.github/workflows/ci.yml',
  '.github/scripts/select-ci-scope.mjs',
  '.github/scripts/select-iroh-native.mjs',
  '.github/actions/setup-workspace/**',
  '.gitmodules',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'patches/**',
  // CLI tests import renderer dispatch and Electron pairing by relative path.
  'apps/electron/src/main/services/**',
  'packages/components/src/providers/**',
  'packages/components/src/lib/**',
  'scripts/vitest-*.mjs',
  'tsconfig*.json',
];

export function selectIrohNative(before, { cwd = process.cwd() } = {}) {
  if (!/^[0-9a-f]{40}$/.test(before) || /^0+$/.test(before)) return true;
  try {
    const changed = execFileSync(
      'git',
      ['diff', '--name-only', '--no-renames', '-z', before, 'HEAD'],
      {
        cwd,
        encoding: 'utf8',
      }
    )
      .split('\0')
      .filter(Boolean);
    if (changed.some((file) => matchesAnyGlob(file, NATIVE_TEST_INPUTS))) return true;

    // These suites run with the real module through the CLI and its workspace dependencies.
    const { byName } = loadWorkspace(cwd);
    const dirs = new Set();
    const pending = ['lody', '@lody/iroh-native'];
    while (pending.length) {
      const pkg = byName.get(pending.pop());
      if (!pkg) return true;
      if (dirs.has(pkg.dir)) continue;
      dirs.add(pkg.dir);
      pending.push(...pkg.workspaceDeps);
    }
    return changed.some((file) =>
      [...dirs].some((dir) => file === dir || file.startsWith(`${dir}/`))
    );
  } catch {
    return true;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(`run=${selectIrohNative(process.argv[2] ?? '')}`);
}
