import { describe, expect, it } from 'vitest';
import {
  getChangelogUrl,
  getDownloadPageUrl,
  getNightlyDownloadPageUrl,
  getSiteLocalizedUrl,
  getWebsiteUrl,
} from '../src/lib/lody-urls';

describe('lody-urls canonical public site links', () => {
  it('emits trailing-slash directory URLs across locales so client links avoid 308 redirects', () => {
    expect(getSiteLocalizedUrl('/terms', 'en', 'https://lody.ai')).toBe('https://lody.ai/terms/');
    expect(getSiteLocalizedUrl('/privacy', 'zh-CN', 'https://lody.ai')).toBe(
      'https://lody.ai/zh/privacy/'
    );
    expect(getSiteLocalizedUrl('/docs/worktrees#env', 'ja', 'https://lody.ai')).toBe(
      'https://lody.ai/ja/docs/worktrees/#env'
    );
    expect(getSiteLocalizedUrl('/price?plan=pro', 'ko', 'https://lody.ai')).toBe(
      'https://lody.ai/ko/price/?plan=pro'
    );
    expect(getDownloadPageUrl('en')).toBe('https://lody.ai/download/');
    expect(getDownloadPageUrl('zh-Hant')).toBe('https://lody.ai/zh-hant/download/');
    expect(getNightlyDownloadPageUrl('en')).toBe('https://lody.ai/download/nightly/');
    expect(getNightlyDownloadPageUrl('fr')).toBe('https://lody.ai/fr/download/nightly/');
    expect(getChangelogUrl('en')).toBe('https://lody.ai/changelog/');
    expect(getChangelogUrl('ru')).toBe('https://lody.ai/ru/changelog/');
    expect(getWebsiteUrl('en')).toBe('https://lody.ai/home/');
    expect(getWebsiteUrl('es')).toBe('https://lody.ai/es/');
  });

  it('preserves file extensions without appending trailing slashes', () => {
    expect(getSiteLocalizedUrl('/rss.xml', 'en', 'https://lody.ai')).toBe(
      'https://lody.ai/rss.xml'
    );
  });
});
