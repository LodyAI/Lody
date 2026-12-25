import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findSessionTabTransitionViolations } from './check-session-tab-transitions.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CHECKED_FILES = [
  'packages/components/src/components/shared/tab-pill-strip.tsx',
  'packages/components/src/components/sessions/session-tab-bar.tsx',
  'packages/components/src/components/sessions/adaptive-tab-strip.tsx',
  'packages/components/src/components/sessions/session-side-panel-tab-bar.tsx',
  'packages/components/src/components/sessions/session-detail.tsx',
  'packages/components/src/components/bot/bot-detail.tsx',
];

function createFixtureRoot(mutate) {
  const dir = mkdtempSync(path.join(tmpdir(), 'lody-tab-transition-check-'));
  for (const rel of CHECKED_FILES) {
    const dest = path.join(dir, rel);
    cpSync(path.join(repoRoot, rel), dest, { recursive: true });
  }
  mutate(dir);
  return dir;
}

describe('check-session-tab-transitions', () => {
  it('passes on the current repository', () => {
    assert.deepEqual(findSessionTabTransitionViolations(repoRoot), []);
  });

  it('rejects reintroducing a CSS transition on session tab surfaces', () => {
    const dir = createFixtureRoot((root) => {
      const target = path.join(
        root,
        'packages/components/src/components/sessions/session-tab-bar.tsx'
      );
      const source = readFileSync(target, 'utf8').replace(
        "cursor: 'default',\n  },",
        "cursor: 'default',\n    transitionProperty: 'background-color, box-shadow',\n    transitionDuration: '150ms',\n  },"
      );
      writeFileSync(target, source);
    });
    try {
      const violations = findSessionTabTransitionViolations(dir);
      assert.ok(
        violations.some((v) => v.includes('styles.tab') && v.includes('transitionProperty')),
        `expected styles.tab transitionProperty violation, got: ${violations.join('\n')}`
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects dropping transitionProperty: none from tabPillStyles.solo', () => {
    const dir = createFixtureRoot((root) => {
      const target = path.join(
        root,
        'packages/components/src/components/shared/tab-pill-strip.tsx'
      );
      const source = readFileSync(target, 'utf8').replace(
        "  solo: {\n    backgroundColor: 'transparent',\n    backgroundImage: 'none',\n    borderWidth: 0,\n    boxShadow: 'none',\n    color: themeColors.tabActiveForeground,\n    transitionProperty: 'none',\n  },",
        "  solo: {\n    backgroundColor: 'transparent',\n    backgroundImage: 'none',\n    borderWidth: 0,\n    boxShadow: 'none',\n    color: themeColors.tabActiveForeground,\n  },"
      );
      writeFileSync(target, source);
    });
    try {
      const violations = findSessionTabTransitionViolations(dir);
      assert.ok(
        violations.some(
          (v) => v.includes('tabPillStyles.solo') && v.includes("transitionProperty: 'none'")
        ),
        `expected tabPillStyles.solo violation, got: ${violations.join('\n')}`
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a static literal scopeKey or unkeyed parent tab item', () => {
    const dir = createFixtureRoot((root) => {
      const tabBarPath = path.join(
        root,
        'packages/components/src/components/sessions/session-tab-bar.tsx'
      );
      const detailPath = path.join(
        root,
        'packages/components/src/components/sessions/session-detail.tsx'
      );
      writeFileSync(
        tabBarPath,
        readFileSync(tabBarPath, 'utf8')
          .replace('scopeKey={parentSession.id}', 'scopeKey="static"')
          .replace(
            '<AdaptiveTabStripItem key={parentSession.id} itemId={parentSession.id}>',
            '<AdaptiveTabStripItem itemId={parentSession.id}>'
          )
      );
      writeFileSync(
        detailPath,
        readFileSync(detailPath, 'utf8').replace(
          'scopeKey={activeSession.id}',
          'scopeKey="constant"'
        )
      );
    });
    try {
      const violations = findSessionTabTransitionViolations(dir);
      assert.ok(
        violations.some((v) => v.includes('<AdaptiveTabStrip>') && v.includes('static literal')),
        `expected AdaptiveTabStrip static scopeKey violation, got: ${violations.join('\n')}`
      );
      assert.ok(
        violations.some((v) => v.includes('<AdaptiveTabStripItem>') && v.includes('dynamic key')),
        `expected unkeyed AdaptiveTabStripItem violation, got: ${violations.join('\n')}`
      );
      assert.ok(
        violations.some(
          (v) => v.includes('<SessionSidePanelTabBar>') && v.includes('static literal')
        ),
        `expected SessionSidePanelTabBar static scopeKey violation, got: ${violations.join('\n')}`
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
