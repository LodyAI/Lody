import { cp, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '../../..');
const sourceDir = path.join(repoRoot, 'skills/skills/lody');
const targetDir = path.join(repoRoot, 'apps/cli/src/mcp/skills/lody');

async function collectFiles(rootDir, prefix = '') {
  const entries = await readdir(path.join(rootDir, prefix), { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(rootDir, rel)));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files.sort();
}

const checkOnly = process.argv.includes('--check');

let sourceFiles;
try {
  sourceFiles = await collectFiles(sourceDir);
} catch (error) {
  console.error(
    `Unable to read ${path.relative(repoRoot, sourceDir)}. Initialize the skills submodule first:\n` +
      `  git submodule update --init -- skills`
  );
  throw error;
}

if (checkOnly) {
  const targetFiles = await collectFiles(targetDir);
  const differences = [];
  if (JSON.stringify(sourceFiles) !== JSON.stringify(targetFiles)) {
    differences.push(
      `File list mismatch:\n  source: ${sourceFiles.join(', ')}\n  target: ${targetFiles.join(', ')}`
    );
  }
  for (const rel of sourceFiles) {
    if (!targetFiles.includes(rel)) continue;
    const [srcBuf, dstBuf] = await Promise.all([
      readFile(path.join(sourceDir, rel)),
      readFile(path.join(targetDir, rel)),
    ]);
    if (!srcBuf.equals(dstBuf)) {
      differences.push(`Content mismatch: ${rel}`);
    }
  }
  if (differences.length > 0) {
    console.error(
      `Bundled lody MCP skill is out of sync with skills/skills/lody/:\n${differences.join('\n')}\n` +
        `Run: pnpm --filter lody run sync:lody-skill`
    );
    process.exit(1);
  }
  console.log(`Bundled lody MCP skill matches skills/skills/lody/ (${sourceFiles.length} files).`);
} else {
  await rm(targetDir, { recursive: true, force: true });
  await mkdir(targetDir, { recursive: true });
  await cp(sourceDir, targetDir, { recursive: true });
  console.log(
    `Synced ${sourceFiles.length} files from skills/skills/lody/ to apps/cli/src/mcp/skills/lody/.`
  );
}
