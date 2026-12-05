import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

export type SyntheticGitRepo = {
  rootPath: string;
  name: string;
  dispose: () => void;
};

export function createSyntheticGitRepo(
  options: {
    prefix?: string;
    repoName?: string;
    files?: Record<string, string>;
  } = {}
): SyntheticGitRepo {
  const baseDir = mkdtempSync(join(tmpdir(), options.prefix ?? 'lody-e2e-git-'));
  const rootPath = join(baseDir, options.repoName ?? `repo-${randomUUID().slice(0, 8)}`);
  mkdirSync(rootPath, { recursive: true });

  const files = options.files ?? {
    'README.md': '# Synthetic E2E Repository\n',
    'src/index.ts': 'export const synthetic = true;\n',
  };
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(rootPath, relPath);
    mkdirSync(join(fullPath, '..'), { recursive: true });
    writeFileSync(fullPath, content, 'utf8');
  }

  const git = (args: string[]) =>
    execFileSync('git', args, {
      cwd: rootPath,
      stdio: 'ignore',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Lody E2E',
        GIT_AUTHOR_EMAIL: 'e2e@lody.invalid',
        GIT_COMMITTER_NAME: 'Lody E2E',
        GIT_COMMITTER_EMAIL: 'e2e@lody.invalid',
      },
    });

  git(['init', '-b', 'main']);
  git(['add', '.']);
  git([
    '-c',
    'commit.gpgsign=false',
    '-c',
    'core.hooksPath=',
    'commit',
    '-m',
    'Initial synthetic commit',
  ]);

  return {
    rootPath,
    name: basename(rootPath),
    dispose: () => rmSync(baseDir, { recursive: true, force: true }),
  };
}
