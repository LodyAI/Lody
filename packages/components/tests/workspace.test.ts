import { describe, expect, it } from 'vitest';
import {
  generateWorkspaceSlug,
  getPreferredWorkspaceSlug,
  getWorkspaceSlugRuleError,
  isNavigableWorkspaceSlug,
  isUsableWorkspaceSlug,
} from '../src/lib/workspace';

it('suggests usable, repeatable handles even when the name cannot be used directly', () => {
  for (const name of ['设计团队', '团队A', 'workspace', 'docs', `${'a'.repeat(39)} team`]) {
    expect(isUsableWorkspaceSlug(generateWorkspaceSlug(name))).toBe(true);
  }
  // A saved creation is found by this exact handle, also after an update.
  expect(generateWorkspaceSlug(' 设计团队 ')).toBe('workspace-ba406eda');
  expect(generateWorkspaceSlug('工程团队')).toBe('workspace-4a2c8bf6');
  expect(generateWorkspaceSlug('한국'.normalize('NFD'))).toBe(generateWorkspaceSlug('한국'));
  expect(generateWorkspaceSlug('Studio Café')).toBe('studio-cafe');
  expect(generateWorkspaceSlug('A')).toBe('a');
  expect(generateWorkspaceSlug('  ')).toBe('');
});

describe('getPreferredWorkspaceSlug', () => {
  it('prefers active workspace over remembered workspace', () => {
    const organizations = [{ slug: 'alpha' }, { slug: 'beta' }];
    const activeOrganization = { slug: 'alpha' };

    expect(getPreferredWorkspaceSlug(activeOrganization, organizations, 'beta')).toBe('alpha');
  });

  it('falls back to remembered workspace when active workspace is missing', () => {
    const organizations = [{ slug: 'alpha' }, { slug: 'beta' }];

    expect(getPreferredWorkspaceSlug(null, organizations, 'beta')).toBe('beta');
  });

  it('falls back to first available workspace when remembered workspace is not accessible', () => {
    const organizations = [{ slug: 'alpha' }, { slug: 'beta' }];

    expect(getPreferredWorkspaceSlug(null, organizations, 'gamma')).toBe('alpha');
  });

  it('allows reserved workspace slugs when choosing existing workspaces', () => {
    const organizations = [{ slug: 'blog' }, { slug: 'beta' }];
    const activeOrganization = { slug: 'blog' };

    expect(getPreferredWorkspaceSlug(activeOrganization, organizations, 'docs')).toBe('blog');
  });

  it('allows short existing workspace slugs when choosing a workspace', () => {
    const organizations = [{ slug: 'zh' }, { slug: 'beta' }];

    expect(getPreferredWorkspaceSlug(null, organizations, 'zh')).toBe('zh');
  });
});

describe('workspace slug validation', () => {
  it('treats reserved workspace slugs as unavailable', () => {
    expect(getWorkspaceSlugRuleError('blog')).toBe('unavailable');
    expect(getWorkspaceSlugRuleError('Changelog')).toBe('unavailable');
    expect(getWorkspaceSlugRuleError('download')).toBe('unavailable');
    expect(getWorkspaceSlugRuleError('zh')).toBe('unavailable');
  });

  it('separates navigable existing workspace slugs from creatable workspace slugs', () => {
    expect(isNavigableWorkspaceSlug('zh')).toBe(true);
    expect(isUsableWorkspaceSlug('zh')).toBe(false);
  });
});
