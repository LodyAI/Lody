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
    cpSync(path.join(repoRoot, rel), path.join(dir, rel), { recursive: true });
  }
  mutate(dir);
  return dir;
}

describe('check-session-tab-transitions', () => {
  it('passes on the current repository', () => {
    assert.deepEqual(findSessionTabTransitionViolations(repoRoot), []);
  });

  it('rejects StyleX surface transitions, spreads, Tailwind transition classes, and groupActive transitions', () => {
    const dir = createFixtureRoot((root) => {
      const tabBarPath = path.join(
        root,
        'packages/components/src/components/sessions/session-tab-bar.tsx'
      );
      const sideBarPath = path.join(
        root,
        'packages/components/src/components/sessions/session-side-panel-tab-bar.tsx'
      );
      writeFileSync(
        tabBarPath,
        readFileSync(tabBarPath, 'utf8')
          .replace("cursor: 'default',\n  },", "cursor: 'default',\n    ...fade,\n  },")
          .replace(
            '!solo && WINDOW_DRAG_EXEMPT_CLASS',
            "'transition-colors duration-150', !solo && WINDOW_DRAG_EXEMPT_CLASS"
          )
      );
      writeFileSync(
        sideBarPath,
        readFileSync(sideBarPath, 'utf8').replace(
          'groupActive: {\n    backgroundColor: colors.trayBackground,\n  },',
          "groupActive: {\n    backgroundColor: colors.trayBackground,\n    transitionDuration: '150ms',\n  },"
        )
      );
    });
    try {
      const violations = findSessionTabTransitionViolations(dir);
      assert.ok(
        violations.some((v) => v.includes('styles.tab') && v.includes('spread')),
        `expected spread violation, got: ${violations.join('\n')}`
      );
      assert.ok(
        violations.some((v) => v.includes('[role="tab"] className')),
        `expected className transition violation, got: ${violations.join('\n')}`
      );
      assert.ok(
        violations.some(
          (v) => v.includes('styles.groupActive') && v.includes('transitionDuration')
        ),
        `expected groupActive transitionDuration violation, got: ${violations.join('\n')}`
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('allows an explicit opacity-only transition on a busy state while rejecting surface transitions', () => {
    const dir = createFixtureRoot((root) => {
      const sideBarPath = path.join(
        root,
        'packages/components/src/components/sessions/session-side-panel-tab-bar.tsx'
      );
      writeFileSync(
        sideBarPath,
        readFileSync(sideBarPath, 'utf8').replace(
          "tabBusy: {\n    cursor: 'wait',\n    opacity: 0.7,\n  },",
          "tabBusy: {\n    cursor: 'wait',\n    opacity: 0.7,\n    transitionProperty: 'opacity',\n    transitionDuration: '150ms',\n  },"
        )
      );
    });
    try {
      assert.deepEqual(findSessionTabTransitionViolations(dir), []);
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

  it('rejects inline and const-aliased static scopeKeys in any production caller', () => {
    const dir = createFixtureRoot((root) => {
      const tabBarPath = path.join(
        root,
        'packages/components/src/components/sessions/session-tab-bar.tsx'
      );
      const newCallerPath = path.join(
        root,
        'packages/components/src/components/sessions/new-caller.tsx'
      );
      writeFileSync(
        tabBarPath,
        readFileSync(tabBarPath, 'utf8').replace('scopeKey={parentSession.id}', 'scopeKey="static"')
      );
      writeFileSync(
        newCallerPath,
        `const STATIC_KEY = 'constant';\nexport const X = () => <SessionSidePanelTabBar scopeKey={STATIC_KEY} tabs={[]} activeTabId={null} onTabSelect={() => {}} onTabClose={() => {}} closeTabLabel={(l) => l} />;\n`
      );
    });
    try {
      const violations = findSessionTabTransitionViolations(dir);
      assert.ok(
        violations.some((v) => v.includes('<AdaptiveTabStrip>') && v.includes('static string')),
        `expected AdaptiveTabStrip static scopeKey violation, got: ${violations.join('\n')}`
      );
      assert.ok(
        violations.some(
          (v) => v.includes('new-caller.tsx') && v.includes('<SessionSidePanelTabBar>')
        ),
        `expected new-caller.tsx const STATIC_KEY violation, got: ${violations.join('\n')}`
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
