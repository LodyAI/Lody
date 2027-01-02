import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { structure } from 'fumadocs-core/mdx-plugins';
import {
  collectSitePaths,
  isSitemapPath,
  localePrefix,
  SITE_LOCALES,
  slugFromMdxFile,
} from './site-paths.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function collectSidebarEntries(dir) {
  const metaPath = path.join(dir, 'meta.json');
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  if (!Array.isArray(meta.pages)) {
    throw new Error(`${metaPath} must contain a pages array`);
  }
  if (meta.pages.includes('...') || meta.pages.includes('z...a')) {
    throw new Error(
      `${metaPath} uses a rest placeholder; unlisted folders would enter the sidebar`
    );
  }

  return meta.pages.flatMap((item) => {
    if (typeof item !== 'string' || item.startsWith('---')) return [];
    const itemPath = path.join(dir, item);
    if (existsSync(itemPath) && statSync(itemPath).isDirectory()) {
      return collectSidebarEntries(itemPath);
    }
    return [item];
  });
}

await test('prerender paths include static and 404 documents for all 8 locales', () => {
  const paths = collectSitePaths(packageRoot);
  for (const locale of SITE_LOCALES) {
    const prefix = localePrefix(locale);
    assert.ok(paths.includes(prefix || '/'), `Missing root for ${locale}`);
    assert.ok(paths.includes(`${prefix}/docs`), `Missing docs root for ${locale}`);
    assert.ok(paths.includes(`${prefix}/download/nightly`), `Missing nightly for ${locale}`);
    assert.ok(paths.includes(`${prefix}/404`), `Missing 404 for ${locale}`);
    assert.ok(paths.includes(`${prefix}/home`), `Missing home for ${locale}`);
  }
});

await test('compare docs are prerendered even when omitted from sidebar meta', () => {
  const paths = collectSitePaths(packageRoot);
  assert.ok(paths.includes('/docs/compare/share-link-vs-live-handoff'));
  assert.ok(paths.includes('/zh/docs/compare/share-link-vs-live-handoff'));
  assert.equal(paths.includes('/docs/share-link-vs-live-handoff'), false);

  const docsEn = path.join(packageRoot, 'content/docs/en');
  const rootMeta = JSON.parse(readFileSync(path.join(docsEn, 'meta.json'), 'utf8'));
  const guidesMeta = JSON.parse(readFileSync(path.join(docsEn, '(guides)/meta.json'), 'utf8'));
  const sidebar = collectSidebarEntries(docsEn);
  assert.equal(rootMeta.pages.includes('compare'), false);
  assert.equal(guidesMeta.pages.includes('share-link-vs-live-handoff'), false);
  assert.equal(sidebar.includes('compare'), false);
  assert.equal(sidebar.includes('share-link-vs-live-handoff'), false);
});

await test('sitemap omits compatibility homes, 404s, nightly downloads, and changelog detail pages for all 8 locales', () => {
  for (const locale of SITE_LOCALES) {
    const prefix = localePrefix(locale);
    assert.equal(isSitemapPath(prefix || '/'), true);
    assert.equal(isSitemapPath(`${prefix}/docs`), true);
    assert.equal(isSitemapPath(`${prefix}/download`), true);
    assert.equal(isSitemapPath(`${prefix}/changelog`), true);
    assert.equal(isSitemapPath(`${prefix}/home`), false);
    assert.equal(isSitemapPath(`${prefix}/404`), false);
    assert.equal(isSitemapPath(`${prefix}/download/nightly`), false);
    assert.equal(isSitemapPath(`${prefix}/changelog/20260929-0.102.0`), false);
  }
});

await test('site links preserve query, fragment, files and off-site/app destinations', async () => {
  const { siteHref, absoluteSiteUrl, absolutePageUrl } = await import('../lib/site-url.mjs');
  for (const [input, expected] of [
    ['/docs', '/docs/'],
    ['/docs/cli#daemon-mode', '/docs/cli/#daemon-mode'],
    ['/zh/docs/cli?from=docs#daemon-模式', '/zh/docs/cli/?from=docs#daemon-模式'],
    ['/zh', '/zh/'],
    ['/zh-hant', '/zh-hant/'],
    ['/zh-hant/docs/quickstart', '/zh-hant/docs/quickstart/'],
    ['/ja', '/ja/'],
    ['/ja/docs/quickstart', '/ja/docs/quickstart/'],
    ['/ko/price', '/ko/price/'],
    ['/es/download/nightly', '/es/download/nightly/'],
    ['/fr/blog/introducing-lody', '/fr/blog/introducing-lody/'],
    ['/ru/privacy', '/ru/privacy/'],
    ['/zh/docs/quickstart/', '/zh/docs/quickstart/'],
    ['/changelog/20260929-0.102.0', '/changelog/20260929-0.102.0/'],
    [
      '/zh/changelog/20260905-0.91.1?from=docs#fixes',
      '/zh/changelog/20260905-0.91.1/?from=docs#fixes',
    ],
    ['/docs/guide?next=a%2Fb&x=1#one?two', '/docs/guide/?next=a%2Fb&x=1#one?two'],
    ['https://lody.ai/blog/introducing-lody#intro', 'https://lody.ai/blog/introducing-lody/#intro'],
  ]) {
    assert.equal(siteHref(input), expected);
    assert.equal(siteHref(expected), expected);
    assert.equal(absoluteSiteUrl(input), new URL(expected, 'https://lody.ai').toString());
  }
  for (const href of [
    '/og-image.png',
    '/docs/guide.pdf?download=1#page=2',
    '/rss.xml',
    '/rss-ja.xml',
    '/llms-full.txt',
    '/_docs-assets/extensionless-image',
    '/assets/runtime.js',
    '/login?next=/docs',
    '/app',
    '/zha',
    '/japan',
    '#section',
    '?query=1',
    '../guide',
    '//example.com/docs',
    'mailto:hello@example.com',
    'https://example.com/docs',
    'https://updates.lody.ai/Lody-latest.dmg',
  ])
    assert.equal(siteHref(href), href);
  // Callers that know a URL is a page do not guess from extensions at all.
  assert.equal(absolutePageUrl('/docs/package.json'), 'https://lody.ai/docs/package.json/');
});

await test('Guides keep their published links in the guide index and stay out of team subscriptions', async () => {
  const { execFileSync } = await import('node:child_process');
  for (const generator of ['generate-rss.mjs', 'generate-llms.mjs']) {
    execFileSync(process.execPath, [path.join(packageRoot, 'scripts', generator)]);
  }
  const published = collectSitePaths(packageRoot);
  const index = readFileSync(path.join(packageRoot, 'public', 'llms.txt'), 'utf8');
  const [posts, guides] = index.split('## Guides');
  for (const slug of [
    'handoff-claude-code-session',
    'guides/switch-claude-code-codex-antigravity',
  ]) {
    const href = `https://lody.ai/blog/${slug}/`;
    assert.ok(guides.includes(href), href);
    assert.ok(!posts.includes(href), href);
  }

  for (const locale of SITE_LOCALES) {
    const prefix = `${localePrefix(locale)}/blog/`;
    const feed = locale === 'en' ? 'rss.xml' : `rss-${locale}.xml`;
    const xml = readFileSync(path.join(packageRoot, 'public', feed), 'utf8');
    const urls = [...xml.matchAll(/<guid isPermaLink="true">([^<]+)<\/guid>/gu)].map(
      ([, href]) => href
    );
    const handoff = `${prefix}handoff-claude-code-session`;
    assert.ok(published.includes(`${prefix}guides`));
    assert.ok(published.includes(`${prefix}guides/switch-claude-code-codex-antigravity`));
    assert.ok(published.includes(handoff), 'Existing session-sharing links must remain valid');
    assert.ok(!published.includes(`${prefix}guides/handoff-claude-code-session`));
    const team = published
      .filter(
        (route) =>
          route.startsWith(prefix) && route !== handoff && !route.startsWith(`${prefix}guides`)
      )
      .map((route) => `https://lody.ai${route}/`);
    assert.deepEqual(urls.sort(), team.sort(), feed);
  }
});

await test('generated sitemap index and 8 locale sitemaps use canonical directory URLs with real lastmod', async () => {
  const { execFileSync } = await import('node:child_process');
  const { detectPathLocale } = await import('./site-paths.mjs');
  const { sitemapFilenameForLocale } = await import('./generate-sitemap.mjs');

  execFileSync(process.execPath, [path.join(packageRoot, 'scripts/generate-sitemap.mjs')]);
  const indexXml = readFileSync(path.join(packageRoot, 'public/sitemap.xml'), 'utf8');
  assert.match(indexXml, /<sitemapindex\b/u);
  assert.doesNotMatch(indexXml, /<urlset\b/u);

  const indexEntries = [
    ...indexXml.matchAll(
      /<sitemap><loc>(.*?)<\/loc>(?:<lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod>)?<\/sitemap>/gu
    ),
  ].map((match) => ({ loc: match[1], lastmod: match[2] }));

  assert.deepEqual(
    indexEntries.map((entry) => entry.loc),
    SITE_LOCALES.map((locale) => `https://lody.ai/${sitemapFilenameForLocale(locale)}`)
  );

  const allPaths = collectSitePaths(packageRoot).filter(isSitemapPath);
  const seenUrls = new Set();

  for (const [index, locale] of SITE_LOCALES.entries()) {
    const filename = sitemapFilenameForLocale(locale);
    const localeXml = readFileSync(path.join(packageRoot, 'public', filename), 'utf8');
    assert.match(localeXml, /<urlset\b/u);

    const urlEntries = [
      ...localeXml.matchAll(
        /<url><loc>(.*?)<\/loc>(?:<lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod>)?<\/url>/gu
      ),
    ].map((match) => ({ loc: match[1], lastmod: match[2] }));

    const expectedPaths = allPaths.filter((p) => detectPathLocale(p) === locale);
    assert.deepEqual(
      urlEntries.map((entry) => entry.loc),
      expectedPaths.map((p) => `https://lody.ai${p === '/' ? p : `${p}/`}`)
    );

    let maxLocaleLastmod;
    for (const entry of urlEntries) {
      assert.equal(seenUrls.has(entry.loc), false, `Duplicate URL across sitemaps: ${entry.loc}`);
      seenUrls.add(entry.loc);
      const pathname = new URL(entry.loc).pathname;
      const isDatedCollectionPost =
        /^\/(?:(?:zh-hant|zh|ja|ko|es|fr|ru)\/)?(?:blog|changelog)\/.+\/$/u.test(pathname);
      if (isDatedCollectionPost) {
        assert.ok(entry.lastmod, `Dated MDX entry must retain frontmatter lastmod: ${entry.loc}`);
      }
      if (entry.lastmod && (!maxLocaleLastmod || entry.lastmod > maxLocaleLastmod)) {
        maxLocaleLastmod = entry.lastmod;
      }
    }
    assert.equal(indexEntries[index].lastmod, maxLocaleLastmod);
  }

  assert.equal(seenUrls.size, allPaths.length);

  // New guides can launch in English first. The guide index remains available in every locale.
  const { stripLocalePrefix } = await import('./site-paths.mjs');
  const basePathsByLocale = new Map(SITE_LOCALES.map((locale) => [locale, new Set()]));
  for (const sitePath of allPaths) {
    const { locale, basePath } = stripLocalePrefix(sitePath);
    if (basePath.startsWith('/blog/guides/')) continue;
    basePathsByLocale.get(locale).add(basePath);
  }
  const enBasePaths = [...basePathsByLocale.get('en')].sort();
  for (const locale of SITE_LOCALES.slice(1)) {
    assert.deepEqual(
      [...basePathsByLocale.get(locale)].sort(),
      enBasePaths,
      `Locale "${locale}" sitemap routes outside individual guides must match English`
    );
  }

  // Changelog detail pages and nightly downloads stay prerendered for users, but are excluded from sitemaps.
  const prerenderedPaths = collectSitePaths(packageRoot);
  const dottedReleases = prerenderedPaths.filter((p) => /^\/(?:zh\/)?changelog\/.*\./u.test(p));
  assert.ok(dottedReleases.length > 0);
  for (const release of dottedReleases) {
    assert.equal(seenUrls.has(`https://lody.ai${release}/`), false);
  }
  for (const locale of SITE_LOCALES) {
    const prefix = localePrefix(locale);
    assert.equal(seenUrls.has(`https://lody.ai${prefix}/changelog/`), true);
    assert.equal(seenUrls.has(`https://lody.ai${prefix}/download/`), true);
    assert.equal(seenUrls.has(`https://lody.ai${prefix}/download/nightly/`), false);
  }
});

await test('Each locale search index contains all its canonical documentation URLs and no other languages', async () => {
  const { execFileSync } = await import('node:child_process');
  const { pageHref } = await import('../lib/site-url.mjs');

  execFileSync(process.execPath, [path.join(packageRoot, 'scripts/generate-docs-search.mjs')]);
  const entries = JSON.parse(
    readFileSync(path.join(packageRoot, 'public/docs-search.json'), 'utf8')
  );
  assert.ok(Array.isArray(entries) && entries.length > 0);

  for (const locale of SITE_LOCALES) {
    const localized = JSON.parse(
      readFileSync(path.join(packageRoot, 'public', 'docs-search-' + locale + '.json'), 'utf8')
    );
    assert.deepEqual(
      localized,
      entries.filter((entry) => entry.locale === locale)
    );
  }
  const localesSeen = new Set();
  for (const entry of entries) {
    localesSeen.add(entry.locale);
    assert.equal(
      entry.url,
      pageHref(entry.url),
      `Search entry URL must use canonical trailing slash: ${entry.url}`
    );
    assert.ok(entry.url.endsWith('/'), `Search entry URL must end with /: ${entry.url}`);
  }
  assert.deepEqual([...localesSeen].sort(), [...SITE_LOCALES].sort());
});

await test('sitemap lastmod derives from content changes and omits fabricated dates on shallow clones', async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const os = await import('node:os');
  const { generateSitemaps } = await import('./generate-sitemap.mjs');

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'lody-sitemap-test-'));
  try {
    mkdirSync(path.join(tmpDir, 'content/docs/en'), { recursive: true });
    mkdirSync(path.join(tmpDir, 'content/docs/ja'), { recursive: true });
    mkdirSync(path.join(tmpDir, 'content/blog/en'), { recursive: true });
    mkdirSync(path.join(tmpDir, 'content/pages/en'), { recursive: true });

    writeFileSync(
      path.join(tmpDir, 'content/docs/en/index.mdx'),
      '---\ntitle: Intro\ndescription: Docs\n---\n# Intro\n'
    );
    writeFileSync(
      path.join(tmpDir, 'content/docs/ja/index.mdx'),
      '---\ntitle: はじめに\ndescription: Docs\n---\n# Intro\n'
    );
    writeFileSync(
      path.join(tmpDir, 'content/blog/en/launch.mdx'),
      '---\ntitle: Launch\ndate: 2026-09-04\ndescription: Launch post\n---\nBody\n'
    );
    writeFileSync(
      path.join(tmpDir, 'content/pages/en/privacy.mdx'),
      '---\ntitle: Privacy\ndescription: Privacy\n---\nBody\n'
    );

    const gitDates = new Map([
      ['lib/landing-seo.ts', '2026-10-15'],
      ['content/docs/en/index.mdx', '2026-09-20'],
      ['content/docs/ja/index.mdx', '2026-11-02'],
      ['content/blog/en/launch.mdx', '2026-09-01'],
      ['content/pages/en/privacy.mdx', '2026-08-12'],
    ]);

    generateSitemaps(tmpDir, { gitLastmodByFile: gitDates });

    const enXml = readFileSync(path.join(tmpDir, 'public/sitemap-en.xml'), 'utf8');
    const jaXml = readFileSync(path.join(tmpDir, 'public/sitemap-ja.xml'), 'utf8');
    const indexXml = readFileSync(path.join(tmpDir, 'public/sitemap.xml'), 'utf8');

    assert.match(
      enXml,
      /<url><loc>https:\/\/lody\.ai\/<\/loc><lastmod>2026-10-15<\/lastmod><\/url>/u
    );
    assert.match(
      enXml,
      /<url><loc>https:\/\/lody\.ai\/docs\/<\/loc><lastmod>2026-09-20<\/lastmod><\/url>/u
    );
    assert.match(
      enXml,
      /<url><loc>https:\/\/lody\.ai\/blog\/launch\/<\/loc><lastmod>2026-09-04<\/lastmod><\/url>/u
    );
    assert.match(
      enXml,
      /<url><loc>https:\/\/lody\.ai\/blog\/<\/loc><lastmod>2026-09-04<\/lastmod><\/url>/u
    );
    assert.match(
      enXml,
      /<url><loc>https:\/\/lody\.ai\/privacy\/<\/loc><lastmod>2026-08-12<\/lastmod><\/url>/u
    );
    assert.match(
      jaXml,
      /<url><loc>https:\/\/lody\.ai\/ja\/docs\/<\/loc><lastmod>2026-11-02<\/lastmod><\/url>/u
    );
    assert.match(
      indexXml,
      /<sitemap><loc>https:\/\/lody\.ai\/sitemap-en\.xml<\/loc><lastmod>2026-10-15<\/lastmod><\/sitemap>/u
    );
    assert.match(
      indexXml,
      /<sitemap><loc>https:\/\/lody\.ai\/sitemap-ja\.xml<\/loc><lastmod>2026-11-02<\/lastmod><\/sitemap>/u
    );

    // Without git history (e.g. shallow depth=1 clone), frontmatter dates survive
    // while undated pages omit <lastmod> instead of fabricating today's build date.
    generateSitemaps(tmpDir, { gitLastmodByFile: new Map() });
    const shallowEnXml = readFileSync(path.join(tmpDir, 'public/sitemap-en.xml'), 'utf8');
    assert.match(
      shallowEnXml,
      /<url><loc>https:\/\/lody\.ai\/blog\/launch\/<\/loc><lastmod>2026-09-04<\/lastmod><\/url>/u
    );
    assert.match(shallowEnXml, /<url><loc>https:\/\/lody\.ai\/<\/loc><\/url>/u);
    assert.match(shallowEnXml, /<url><loc>https:\/\/lody\.ai\/docs\/<\/loc><\/url>/u);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test('git shallow clones (depth=1 and depth=2) skip boundary commits instead of fabricating lastmod', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const os = await import('node:os');
  const { pathToFileURL } = await import('node:url');
  const { generateSitemaps } = await import('./generate-sitemap.mjs');

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'lody-sitemap-git-'));
  const originRepo = path.join(tmpRoot, 'origin');
  const depth1Repo = path.join(tmpRoot, 'depth1');
  const depth2Repo = path.join(tmpRoot, 'depth2');

  const git = (cwd, args, dateIso) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
        ...(dateIso ? { GIT_AUTHOR_DATE: dateIso, GIT_COMMITTER_DATE: dateIso } : {}),
      },
    });

  try {
    mkdirSync(path.join(originRepo, 'site-docs/content/docs/en'), { recursive: true });
    mkdirSync(path.join(originRepo, 'site-docs/content/blog/en'), { recursive: true });
    git(originRepo, ['init', '-b', 'main']);

    // Commit 1 (2026-01-01): initial docs/index, docs/other, and dated blog post.
    writeFileSync(
      path.join(originRepo, 'site-docs/content/docs/en/index.mdx'),
      '---\ntitle: Intro\ndescription: Docs\n---\n# Intro\n'
    );
    writeFileSync(
      path.join(originRepo, 'site-docs/content/docs/en/other.mdx'),
      '---\ntitle: Other\ndescription: Other\n---\n# Other\n'
    );
    writeFileSync(
      path.join(originRepo, 'site-docs/content/blog/en/launch.mdx'),
      '---\ntitle: Launch\ndate: 2026-01-01\ndescription: Launch\n---\nBody\n'
    );
    git(originRepo, ['add', '.']);
    git(originRepo, ['commit', '-m', 'init'], '2026-01-01T12:00:00Z');

    // Commit 2 (2026-01-02): touches only an unrelated README file.
    writeFileSync(path.join(originRepo, 'README.md'), 'touch 2\n');
    git(originRepo, ['add', '.']);
    git(originRepo, ['commit', '-m', 'touch readme'], '2026-01-02T12:00:00Z');

    // Commit 3 (2026-01-03): edits only docs/other.mdx.
    writeFileSync(
      path.join(originRepo, 'site-docs/content/docs/en/other.mdx'),
      '---\ntitle: Other\ndescription: Updated\n---\n# Other v2\n'
    );
    git(originRepo, ['add', '.']);
    git(originRepo, ['commit', '-m', 'update other'], '2026-01-03T12:00:00Z');

    // Full history: distinct per-file dates.
    generateSitemaps(path.join(originRepo, 'site-docs'));
    const fullXml = readFileSync(path.join(originRepo, 'site-docs/public/sitemap-en.xml'), 'utf8');
    assert.match(
      fullXml,
      /<url><loc>https:\/\/lody\.ai\/docs\/<\/loc><lastmod>2026-01-01<\/lastmod><\/url>/u
    );
    assert.match(
      fullXml,
      /<url><loc>https:\/\/lody\.ai\/docs\/other\/<\/loc><lastmod>2026-01-03<\/lastmod><\/url>/u
    );

    const originUrl = pathToFileURL(originRepo).href;

    // Shallow --depth=2: Commit 2 (2026-01-02) is the boundary commit.
    // Untouched docs/index.mdx must NOT be falsely stamped 2026-01-02;
    // docs/other.mdx (edited in Commit 3 after the boundary) keeps 2026-01-03;
    // blog/launch.mdx keeps its frontmatter date 2026-01-01.
    git(tmpRoot, ['clone', '--depth=2', originUrl, depth2Repo]);
    generateSitemaps(path.join(depth2Repo, 'site-docs'));
    const depth2Xml = readFileSync(
      path.join(depth2Repo, 'site-docs/public/sitemap-en.xml'),
      'utf8'
    );
    assert.match(depth2Xml, /<url><loc>https:\/\/lody\.ai\/docs\/<\/loc><\/url>/u);
    assert.match(
      depth2Xml,
      /<url><loc>https:\/\/lody\.ai\/docs\/other\/<\/loc><lastmod>2026-01-03<\/lastmod><\/url>/u
    );
    assert.match(
      depth2Xml,
      /<url><loc>https:\/\/lody\.ai\/blog\/launch\/<\/loc><lastmod>2026-01-01<\/lastmod><\/url>/u
    );

    // Shallow --depth=1: Commit 3 (HEAD) is itself a boundary commit.
    // Undated pages omit <lastmod>; dated blog post keeps frontmatter 2026-01-01.
    git(tmpRoot, ['clone', '--depth=1', originUrl, depth1Repo]);
    generateSitemaps(path.join(depth1Repo, 'site-docs'));
    const depth1Xml = readFileSync(
      path.join(depth1Repo, 'site-docs/public/sitemap-en.xml'),
      'utf8'
    );
    assert.match(depth1Xml, /<url><loc>https:\/\/lody\.ai\/docs\/<\/loc><\/url>/u);
    assert.match(depth1Xml, /<url><loc>https:\/\/lody\.ai\/docs\/other\/<\/loc><\/url>/u);
    assert.match(
      depth1Xml,
      /<url><loc>https:\/\/lody\.ai\/blog\/launch\/<\/loc><lastmod>2026-01-01<\/lastmod><\/url>/u
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

await test('robots.txt allows search and AI crawlers on public routes without blocking static pages', () => {
  const raw = readFileSync(path.join(packageRoot, 'public/robots.txt'), 'utf8');
  const groups = new Map();
  const sitemaps = [];
  let currentAgents = [];
  let ruleEnded = false;

  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.replace(/#.*$/u, '').trim();
    if (!trimmed) {
      currentAgents = [];
      ruleEnded = false;
      continue;
    }
    const sep = trimmed.indexOf(':');
    assert.ok(sep > 0, `Malformed robots.txt line: ${line}`);
    const field = trimmed.slice(0, sep).trim().toLowerCase();
    const value = trimmed.slice(sep + 1).trim();
    if (field === 'user-agent') {
      if (ruleEnded) {
        currentAgents = [];
        ruleEnded = false;
      }
      currentAgents.push(value);
      assert.equal(groups.has(value), false, `Duplicate User-agent group: ${value}`);
      groups.set(value, []);
    } else if (field === 'sitemap') {
      sitemaps.push(value);
    } else {
      assert.ok(currentAgents.length > 0, `Directive before User-agent: ${line}`);
      ruleEnded = true;
      for (const agent of currentAgents) {
        groups.get(agent).push({ field, value });
      }
    }
  }

  assert.equal(
    groups.has('Google-Other'),
    false,
    'Use official GoogleOther token, not Google-Other'
  );

  const expectedOpenAgents = [
    '*',
    'OAI-SearchBot',
    'ChatGPT-User',
    'GPTBot',
    'Claude-SearchBot',
    'Claude-User',
    'ClaudeBot',
    'anthropic-ai',
    'PerplexityBot',
    'Perplexity-User',
    'GoogleOther',
    'Google-Extended',
    'Applebot-Extended',
    'CCBot',
    'Meta-ExternalAgent',
    'Bytespider',
  ];

  const publicRoutes = collectSitePaths(packageRoot);

  for (const agent of expectedOpenAgents) {
    const directives = groups.get(agent);
    assert.ok(directives, `Missing User-agent group: ${agent}`);
    assert.ok(
      directives.some(
        (d) => d.field === 'content-signal' && d.value === 'search=yes, ai-input=yes, ai-train=yes'
      ),
      `${agent} must declare Content-signal allowing search, ai-input, and ai-train`
    );
    assert.ok(
      directives.some(
        (d) => d.field === 'content-usage' && d.value === 'search=y, ai-use=y, train-ai=y'
      ),
      `${agent} must declare Content-Usage allowing search, ai-use, and train-ai`
    );
    assert.ok(
      directives.some((d) => d.field === 'allow' && d.value === '/'),
      `${agent} must allow public root /`
    );
    assert.equal(
      directives.some((d) => d.field === 'disallow' && d.value === '/'),
      false,
      `${agent} must not disallow public root /`
    );
    assert.ok(
      directives.some((d) => d.field === 'disallow' && d.value === '/_app/'),
      `${agent} must exclude private /_app/ shell`
    );

    const disallows = directives.filter((d) => d.field === 'disallow').map((d) => d.value);
    for (const route of publicRoutes) {
      for (const prefix of disallows) {
        assert.equal(
          route.startsWith(prefix),
          false,
          `robots.txt Disallow ${prefix} for ${agent} must not block public route ${route}`
        );
      }
    }
  }

  assert.deepEqual(sitemaps, ['https://lody.ai/sitemap.xml']);
});

function walkMdx(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMdx(full, out);
    else if (entry.name.endsWith('.mdx')) out.push(full);
  }
  return out;
}

function stripFencedCode(body) {
  return body.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gmu, '');
}

await test('all MDX internal routes, locale prefixes, and #fragment anchors resolve across 8 locales', () => {
  const validRoutes = new Set(
    collectSitePaths(packageRoot).filter(
      (p) => !/^\/(?:(?:zh-hant|zh|ja|ko|es|fr|ru)\/)?404$/u.test(p)
    )
  );
  const idsByRoute = new Map();
  const mdxRecords = [];

  for (const locale of SITE_LOCALES) {
    const prefix = localePrefix(locale);
    const collections = [
      [
        'docs',
        (rel) => {
          const slug = rel
            .replace(/\.mdx$/u, '')
            .split('/')
            .filter((seg) => !(seg.startsWith('(') && seg.endsWith(')')))
            .filter((seg) => seg !== 'index')
            .join('/');
          return slug ? `${prefix}/docs/${slug}` : `${prefix}/docs`;
        },
      ],
      ['blog', (rel) => `${prefix}/blog/${slugFromMdxFile(rel, '.')}`],
      ['changelog', (rel) => `${prefix}/changelog/${rel.replace(/\.mdx$/u, '')}`],
      ['pages', (rel) => `${prefix}/${rel.replace(/\.mdx$/u, '')}`],
    ];

    for (const [kind, toRoute] of collections) {
      const baseDir = path.join(packageRoot, 'content', kind, locale);
      for (const file of walkMdx(baseDir)) {
        const rel = path.relative(baseDir, file).replace(/\\/gu, '/');
        const route = toRoute(rel);
        const raw = readFileSync(file, 'utf8');
        const fmMatch = raw.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n([\s\S]*)$/u);
        const body = fmMatch ? fmMatch[1] : raw;
        const ids = new Set(structure(body).headings.map((h) => h.id));
        const stripped = stripFencedCode(body);
        for (const m of stripped.matchAll(/\bid="([^"]+)"/gu)) {
          ids.add(m[1]);
          ids.add(decodeURIComponent(m[1]));
        }
        idsByRoute.set(route, ids);
        mdxRecords.push({
          file: path.relative(packageRoot, file),
          locale,
          prefix,
          route,
          stripped,
        });
      }
    }
  }

  const violations = [];
  for (const { file, locale, prefix, route, stripped } of mdxRecords) {
    const hrefs = [
      ...[...stripped.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/gu)].map((m) => m[1]),
      ...[...stripped.matchAll(/\bhref="([^"]+)"/gu)].map((m) => m[1]),
    ];

    for (const href of hrefs) {
      if (
        href.startsWith('mailto:') ||
        href.startsWith('tel:') ||
        (href.startsWith('http') && !href.startsWith('https://lody.ai'))
      ) {
        continue;
      }
      const parsed = new URL(href, `https://lody.ai${route === '/' ? '/' : `${route}/`}`);
      const cleanPath = parsed.pathname.replace(/\/+$/u, '') || '/';

      if (
        cleanPath === '/login' ||
        cleanPath.startsWith('/_docs-assets/') ||
        cleanPath.startsWith('/assets/') ||
        existsSync(path.join(packageRoot, 'public', cleanPath))
      ) {
        continue;
      }

      if (/^(?:\/(?:zh-hant|zh|ja|ko|es|fr|ru))?\/home$/u.test(cleanPath)) {
        violations.push(`${file}: links to noindex compatibility route ${href}`);
        continue;
      }

      if (!validRoutes.has(cleanPath)) {
        violations.push(`${file}: broken internal route ${href} -> ${cleanPath}`);
        continue;
      }

      if (
        locale !== 'en' &&
        !href.startsWith('#') &&
        cleanPath !== prefix &&
        !cleanPath.startsWith(`${prefix}/`)
      ) {
        violations.push(`${file}: unlocalized internal link ${href} (expected ${prefix} prefix)`);
      }

      if (parsed.hash.length > 1) {
        const targetIds = idsByRoute.get(cleanPath);
        const decodedHash = decodeURIComponent(parsed.hash.slice(1));
        if (targetIds && !targetIds.has(decodedHash) && !targetIds.has(parsed.hash.slice(1))) {
          violations.push(
            `${file}: broken #fragment ${href} (missing #${decodedHash} on ${cleanPath})`
          );
        }
      }
    }
  }

  assert.deepEqual(violations, []);
});

await test('public docs exclude Developer mode and Beta-gated features across all 8 locales', () => {
  const forbiddenPatterns = [
    {
      label: 'Developer mode',
      regex:
        /\bDeveloper mode\b|开发者模式|開發者模式|開発者モード|개발자 모드|modo desarrollador|mode développeur|режим разработчика/iu,
    },
    { label: 'Beta features switch', regex: /\bBeta features\b|Beta 功能|ベータ機能|베타 기능/iu },
    {
      label: 'Gated Lody Agent docs/references',
      regex: /\/docs\/lody-agent\b|\bLody Agent\b/u,
    },
    {
      label: 'Gated Cloud Machine docs/references',
      regex:
        /\/docs\/cloud-machine\b|\bCloud Machines?\b|\/cloud-machine\b|cloud-keepalive|云端机器|雲端機器|雲端主機|クラウドマシン|클라우드 머신|máquinas? en la nube|облачн(?:ая|ые|ой|ую) машин/iu,
    },
    {
      label: 'Gated Encrypted Workspaces docs/references',
      regex:
        /\/docs\/encrypted-workspaces(?:-ledger)?\b|--e2ee-offer\b|lody machine pair --offer|encrypted workspace|端到端加密|加密工作区|端對端加密|加密工作區|暗号化ワークスペース|エンドツーエンド暗号化|암호화(?:된)? 워크스페이스|종단 간 암호화|espacios?(?: de trabajo)? cifrados?|cifrado de extremo a extremo|espaces?(?: de travail)? chiffrés?|chiffrement de bout en bout|зашифрованн(?:ое|ые|ых|ом) рабоч|сквозн(?:ое|ым|ого) шифрован/iu,
    },
    {
      label: 'Gated Internal extensions / lody plugin',
      regex:
        /\blody plugin\b|\bInternal extensions\b|内部扩展|內部擴充|内部拡張|내부 확장|extensiones internas|extensions internes|внутренн(?:ие|их) расширен/iu,
    },
  ];

  const violations = [];
  for (const locale of SITE_LOCALES) {
    const docsDir = path.join(packageRoot, 'content', 'docs', locale);
    for (const file of walkMdx(docsDir)) {
      const rel = path.relative(packageRoot, file);
      const raw = readFileSync(file, 'utf8');
      for (const { label, regex } of forbiddenPatterns) {
        const match = raw.match(regex);
        if (match) {
          violations.push(`${rel}: forbidden ${label} (${match[0]})`);
        }
      }
    }
  }

  assert.deepEqual(violations, []);
});

await test('Today docs use /docs/today-notes across all 8 locales without emitting colliding /docs/today routes or redirects', async () => {
  const { legacyPageRedirects, retiredDocRedirects } =
    await import('./finalize-prerender-html.mjs');
  const paths = collectSitePaths(packageRoot);
  const redirects = `${legacyPageRedirects(paths)}${retiredDocRedirects()}`;

  for (const locale of SITE_LOCALES) {
    const prefix = localePrefix(locale);
    assert.ok(paths.includes(`${prefix}/docs/today-notes`), `Missing ${prefix}/docs/today-notes`);
    assert.equal(
      paths.includes(`${prefix}/docs/today`),
      false,
      `Forbidden colliding route ${prefix}/docs/today`
    );
    const guidesMeta = JSON.parse(
      readFileSync(path.join(packageRoot, 'content/docs', locale, '(guides)/meta.json'), 'utf8')
    );
    assert.ok(
      guidesMeta.pages.includes('today-notes'),
      `${locale} guides meta missing today-notes`
    );
    assert.equal(
      guidesMeta.pages.includes('today'),
      false,
      `${locale} guides meta must not include today`
    );
  }

  assert.doesNotMatch(redirects, /^\/(?:[a-z-]+\/)?docs\/today(?:\.html)?\s/mu);
});

await test('robots.txt keeps user-facing private routes crawlable so search engines can read noindex headers', () => {
  const robots = readFileSync(path.join(packageRoot, 'public', 'robots.txt'), 'utf8');
  const disallows = [...robots.matchAll(/^Disallow:\s*(\S+)\s*$/gmu)].map((m) => m[1]);
  assert.ok(disallows.includes('/_app/'), 'robots.txt must keep Disallow: /_app/');

  const toRobotsRegex = (rule) => {
    const anchoredEnd = rule.endsWith('$');
    const body = anchoredEnd ? rule.slice(0, -1) : rule;
    const pattern = body.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replaceAll('*', '.*');
    return new RegExp(`^${pattern}${anchoredEnd ? '$' : ''}`);
  };
  const compiled = disallows.map((rule) => ({ rule, re: toRobotsRegex(rule) }));

  for (const sample of [
    '/login',
    '/onboarding',
    '/recovery',
    '/app/',
    '/workspace/create',
    '/settings/github',
    '/invite/token',
    '/leynos/sessions',
    '/leynos/sessions/e52c07e4-3d4b-403e-b22d-312a85bb5dfd',
    '/leynos/settings',
    '/leynos/settings/billing',
    '/leynos/chat',
    '/leynos/prs',
    '/leynos/today',
  ]) {
    const blockedBy = compiled.find(({ re }) => re.test(sample));
    assert.equal(
      blockedBy,
      undefined,
      `private route ${sample} must remain crawlable so Google can read X-Robots-Tag: noindex (blocked by ${blockedBy?.rule})`
    );
  }
});

await test('sitemap date generator derives deterministic published and updatedAt dates without fabricating on shallow clones', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const os = await import('node:os');
  const { pathToFileURL } = await import('node:url');
  const { generateSitemaps, readMdxFrontmatterLastmod } = await import('./generate-sitemap.mjs');

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'lody-dates-test-'));
  const originRepo = path.join(tmpRoot, 'origin');
  const shallowRepo = path.join(tmpRoot, 'shallow');
  const git = (cwd, args, dateIso) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
        ...(dateIso ? { GIT_AUTHOR_DATE: dateIso, GIT_COMMITTER_DATE: dateIso } : {}),
      },
    });

  try {
    mkdirSync(path.join(originRepo, 'site-docs/content/docs/en'), { recursive: true });
    mkdirSync(path.join(originRepo, 'site-docs/content/blog/en'), { recursive: true });
    git(originRepo, ['init', '-b', 'main']);

    const guideFile = path.join(originRepo, 'site-docs/content/blog/en/post.mdx');
    const docFile = path.join(originRepo, 'site-docs/content/docs/en/index.mdx');
    writeFileSync(docFile, '---\ntitle: Docs\ndescription: Docs\n---\n# Docs\n');
    writeFileSync(
      guideFile,
      '---\ntitle: Post\ndate: 2026-02-01\nupdatedAt: 2026-02-15\ndescription: Post\n---\nBody\n'
    );
    git(originRepo, ['add', '.']);
    git(originRepo, ['commit', '-m', 'init'], '2026-02-01T10:00:00Z');

    writeFileSync(docFile, '---\ntitle: Docs\ndescription: Docs v2\n---\n# Docs v2\n');
    git(originRepo, ['add', '.']);
    git(originRepo, ['commit', '-m', 'update docs'], '2026-02-20T10:00:00Z');

    assert.equal(readMdxFrontmatterLastmod(guideFile), '2026-02-15');

    generateSitemaps(path.join(originRepo, 'site-docs'));
    const fullGenerated = readFileSync(
      path.join(originRepo, 'site-docs/lib/page-lastmod.generated.ts'),
      'utf8'
    );
    assert.match(fullGenerated, /"\/docs": "2026-02-20"/u);
    assert.match(fullGenerated, /pagePublished[\s\S]*"\/docs": "2026-02-01"/u);
    assert.match(fullGenerated, /"\/blog\/post": "2026-02-15"/u);
    assert.match(fullGenerated, /pagePublished[\s\S]*"\/blog\/post": "2026-02-01"/u);

    git(tmpRoot, ['clone', '--depth=1', pathToFileURL(originRepo).href, shallowRepo]);
    generateSitemaps(path.join(shallowRepo, 'site-docs'));
    const shallowGenerated = readFileSync(
      path.join(shallowRepo, 'site-docs/lib/page-lastmod.generated.ts'),
      'utf8'
    );
    assert.doesNotMatch(shallowGenerated, /pagePublished[\s\S]*"\/docs":/u);
    assert.match(shallowGenerated, /pagePublished[\s\S]*"\/blog\/post": "2026-02-01"/u);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

await test('IndexNow submission helper discovers the committed verification key, collects sitemap URLs, and validates format', async () => {
  const { buildIndexNowPayloads, collectSitemapUrls, resolveIndexNowKey } =
    await import('./submit-indexnow.mjs');
  const publicDir = path.join(packageRoot, 'public');
  const discovered = resolveIndexNowKey(publicDir);
  assert.ok(discovered, 'public/ must contain a committed IndexNow verification key file');
  assert.match(discovered.key, /^[0-9a-f]{32}$/u);
  assert.equal(readFileSync(discovered.keyFile, 'utf8').trim(), discovered.key);

  const tmpDir = mkdtempSync(path.join(tmpdir(), 'lody-indexnow-key-'));
  try {
    writeFileSync(path.join(tmpDir, '0123456789abcdef0123456789abcdef.txt'), 'wrong-key\n');
    assert.throws(() => resolveIndexNowKey(tmpDir), /must match its filename key/u);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  const urls = collectSitemapUrls(publicDir);
  assert.ok(urls.length > 0);
  assert.ok(urls.every((url) => url.startsWith('https://lody.ai/')));

  const payloads = buildIndexNowPayloads({
    host: 'lody.ai',
    key: discovered.key,
    keyLocation: `https://lody.ai/${discovered.key}.txt`,
    urls,
  });
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].urlList.length, urls.length);
  assert.throws(() =>
    buildIndexNowPayloads({
      host: 'lody.ai',
      key: 'bad key!',
      keyLocation: 'https://lody.ai/bad.txt',
      urls,
    })
  );
});
