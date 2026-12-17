import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Reporter, TestCase, TestResult } from '@playwright/test/reporter';

const STABLE_ID_PATTERN = /^@LODY-[A-Z0-9-]+-\d{3}$/u;

function resolveArtifactsRoot(): string {
  const acceptanceRound = process.env.LODY_ACCEPTANCE_ROUND_ID?.trim();
  return acceptanceRound
    ? join(process.cwd(), 'artifacts', 'acceptance', acceptanceRound)
    : join(process.cwd(), 'artifacts');
}

function extractStableId(test: TestCase): string | null {
  for (const tag of test.tags) {
    if (STABLE_ID_PATTERN.test(tag)) return tag.slice(1);
  }
  const match = /@(LODY-[A-Z0-9-]+-\d{3})\b/u.exec(test.title);
  return match ? match[1]! : null;
}

/**
 * Writes `e2e/artifacts/failure-index.json` deterministically from the single
 * Playwright coordinator process, eliminating parallel worker write races while
 * keeping full compatibility with `render-failure-videos.mjs` and CI reconcilers.
 */
export default class FailureIndexReporter implements Reporter {
  private readonly failedIds = new Set<string>();
  private readonly passedIds = new Set<string>();

  onBegin(): void {
    const root = resolveArtifactsRoot();
    mkdirSync(root, { recursive: true });
    rmSync(join(root, 'failure-index.json'), { force: true });
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    const stableId = extractStableId(test);
    if (!stableId) return;
    if (result.status === 'passed') {
      this.passedIds.add(stableId);
      this.failedIds.delete(stableId);
    } else if (result.status !== 'skipped') {
      this.failedIds.add(stableId);
    }
  }

  onEnd(): void {
    if (this.failedIds.size === 0) return;
    const root = resolveArtifactsRoot();
    mkdirSync(root, { recursive: true });
    const entries = [...this.failedIds].sort().map((stableId) => ({
      stableId,
      path: `scenarios/${stableId.toLowerCase()}`,
    }));
    writeFileSync(
      join(root, 'failure-index.json'),
      `${JSON.stringify(entries, null, 2)}\n`,
      'utf8'
    );
  }
}
