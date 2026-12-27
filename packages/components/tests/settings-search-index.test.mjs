import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildHighlightSegments,
  buildSettingsSearchEntries,
  searchSettingsEntries,
  SETTINGS_SEARCH_ITEMS,
} from '../src/components/settings/settings-search-index.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const en = JSON.parse(fs.readFileSync(path.join(repoRoot, 'locales/en.json'), 'utf8'));
const zh = JSON.parse(fs.readFileSync(path.join(repoRoot, 'locales/zh_CN.json'), 'utf8'));

const ALL_TABS = [
  {
    id: 'account',
    labelKey: 'settings.tabs.account',
    descriptionKey: 'settings.categories.account.description',
  },
  {
    id: 'preferences',
    labelKey: 'settings.tabs.preferences',
    descriptionKey: 'settings.categories.preferences.description',
  },
  {
    id: 'keyboard-shortcuts',
    labelKey: 'settings.subpages.keyboardShortcuts',
    descriptionKey: 'settings.categories.keyboardShortcuts.description',
    parent: 'preferences',
    desktopOnly: true,
  },
  {
    id: 'workspace',
    labelKey: 'settings.tabs.workspaceGeneral',
    descriptionKey: 'settings.categories.workspace.description',
  },
  {
    id: 'people',
    labelKey: 'settings.tabs.people',
    descriptionKey: 'settings.categories.people.description',
  },
  {
    id: 'encryption',
    labelKey: 'settings.tabs.encryption',
    descriptionKey: 'settings.categories.encryption.description',
  },
  {
    id: 'machines',
    labelKey: 'settings.tabs.machines',
    descriptionKey: 'settings.categories.machines.description',
  },
  {
    id: 'projects',
    labelKey: 'settings.tabs.projects',
    descriptionKey: 'settings.categories.projects.description',
  },
  {
    id: 'github',
    labelKey: 'settings.subpages.gitIntegrations',
    descriptionKey: 'settings.categories.gitIntegrations.description',
  },
  {
    id: 'agents',
    labelKey: 'settings.tabs.aiProviders',
    descriptionKey: 'settings.categories.agents.description',
  },
  {
    id: 'mcp',
    labelKey: 'settings.tabs.mcp',
    descriptionKey: 'settings.categories.mcp.description',
  },
  {
    id: 'agent-roles',
    labelKey: 'settings.tabs.roles',
    descriptionKey: 'settings.categories.agentRoles.description',
  },
  {
    id: 'prompt-shortcuts',
    labelKey: 'settings.tabs.promptShortcuts',
    descriptionKey: 'settings.categories.promptShortcuts.description',
  },
  {
    id: 'memory',
    labelKey: 'settings.tabs.memory',
    descriptionKey: 'settings.memory.description',
  },
  {
    id: 'ai-usage',
    labelKey: 'settings.tabs.aiUsage',
    descriptionKey: 'settings.categories.aiUsage.description',
  },
  {
    id: 'billing',
    labelKey: 'settings.tabs.billing',
    descriptionKey: 'settings.categories.billing.description',
  },
  {
    id: 'feedback',
    labelKey: 'settings.tabs.feedback',
    descriptionKey: 'settings.categories.feedback.description',
  },
  {
    id: 'about',
    labelKey: 'settings.tabs.about',
    descriptionKey: 'settings.categories.about.description',
  },
];

function makeTranslator(dict) {
  return (key, defaultValue) => dict[key] ?? defaultValue ?? key;
}

function makeContext(overrides = {}) {
  return {
    isElectron: true,
    isMobile: false,
    isNative: false,
    isNativeIOS: false,
    developerModeEnabled: false,
    botModeEnabled: false,
    schedulesAllowed: true,
    conversationSearchAvailable: true,
    queuedMessageBehavior: 'queue',
    e2eeWorkspacesAvailable: true,
    hasCapability: () => true,
    ...overrides,
  };
}

test('all SETTINGS_SEARCH_ITEMS i18n keys exist in en.json and zh_CN.json', () => {
  for (const item of SETTINGS_SEARCH_ITEMS) {
    assert.ok(item.labelKey in en, `en.json missing ${item.labelKey}`);
    assert.ok(item.labelKey in zh, `zh_CN.json missing ${item.labelKey}`);
    if (item.descriptionKey) {
      assert.ok(item.descriptionKey in en, `en.json missing ${item.descriptionKey}`);
      assert.ok(item.descriptionKey in zh, `zh_CN.json missing ${item.descriptionKey}`);
    }
    if (item.sectionKey) {
      assert.ok(item.sectionKey in en, `en.json missing ${item.sectionKey}`);
      assert.ok(item.sectionKey in zh, `zh_CN.json missing ${item.sectionKey}`);
    }
  }
});

test('ranks exact and multi-term English and Chinese queries accurately', () => {
  const enEntries = buildSettingsSearchEntries(ALL_TABS, makeContext(), makeTranslator(en));
  const themeResults = searchSettingsEntries(enEntries, 'theme');
  assert.equal(themeResults[0]?.entry.id, 'pref-theme');
  assert.equal(themeResults[0]?.entry.tabId, 'preferences');

  const terminalFont = searchSettingsEntries(enEntries, 'terminal font');
  assert.ok(terminalFont.length >= 2);
  assert.ok(terminalFont.some((r) => r.entry.id === 'pref-terminal-font'));
  assert.ok(terminalFont.some((r) => r.entry.id === 'pref-terminal-font-size'));
  assert.equal(terminalFont[0]?.entry.requiresAdvanced, true);

  const latex = searchSettingsEntries(enEntries, 'latex');
  assert.equal(latex[0]?.entry.id, 'pref-inline-math');
  assert.equal(latex[0]?.entry.requiresAdvanced, true);

  const zhEntries = buildSettingsSearchEntries(ALL_TABS, makeContext(), makeTranslator(zh));
  const zhCache = searchSettingsEntries(zhEntries, '缓存');
  assert.ok(zhCache.some((r) => r.entry.id === 'pref-clear-cache'));
  assert.equal(
    zhCache.find((r) => r.entry.id === 'pref-clear-cache')?.entry.requiresAdvanced,
    true
  );

  const zhBilling = searchSettingsEntries(zhEntries, '账单');
  assert.equal(zhBilling[0]?.entry.tabId, 'billing');
});

test('enforces developer-mode, Electron, capability, and mobile visibility gates', () => {
  const defaultEntries = buildSettingsSearchEntries(ALL_TABS, makeContext(), makeTranslator(en));
  assert.equal(searchSettingsEntries(defaultEntries, 'Roost').length, 0);
  assert.equal(searchSettingsEntries(defaultEntries, 'Developer mode').length, 0);

  const devEntries = buildSettingsSearchEntries(
    ALL_TABS,
    makeContext({ developerModeEnabled: true }),
    makeTranslator(en)
  );
  assert.ok(searchSettingsEntries(devEntries, 'Roost').some((r) => r.entry.id === 'beta-roost-history'));
  assert.ok(
    searchSettingsEntries(devEntries, 'Developer mode').some(
      (r) => r.entry.id === 'about-developer-mode'
    )
  );

  const localBrowserEntries = buildSettingsSearchEntries(
    ALL_TABS.filter((tab) => !['account', 'workspace', 'people', 'encryption', 'ai-usage', 'billing', 'feedback'].includes(tab.id)),
    makeContext({
      isElectron: false,
      hasCapability: () => false,
    }),
    makeTranslator(en)
  );
  assert.equal(searchSettingsEntries(localBrowserEntries, 'Prevent sleep').length, 0);
  assert.equal(searchSettingsEntries(localBrowserEntries, 'CLI Token').length, 0);
  assert.equal(searchSettingsEntries(localBrowserEntries, 'Share app usage').length, 0);
  assert.ok(searchSettingsEntries(localBrowserEntries, 'Clear local cache').length > 0);

  const mobileEntries = buildSettingsSearchEntries(
    ALL_TABS,
    makeContext({ isElectron: false, isMobile: true, isNative: true, isNativeIOS: true }),
    makeTranslator(en)
  );
  assert.equal(searchSettingsEntries(mobileEntries, 'Keyboard shortcuts').length, 0);
  assert.ok(
    searchSettingsEntries(mobileEntries, 'Dynamic Island').some(
      (r) => r.entry.id === 'pref-ios-live-activities'
    )
  );
});

test('buildHighlightSegments merges overlapping token matches cleanly', () => {
  assert.deepEqual(buildHighlightSegments('Font ligatures', 'font lig'), [
    { text: 'Font', match: true },
    { text: ' ', match: false },
    { text: 'lig', match: true },
    { text: 'atures', match: false },
  ]);
  assert.deepEqual(buildHighlightSegments('Theme', ''), [{ text: 'Theme', match: false }]);
});
