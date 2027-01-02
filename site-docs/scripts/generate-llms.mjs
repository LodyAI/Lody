import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { isBlogGuideSource } from '../lib/site-url.mjs';
import { LLMS_ANSWERS } from './llms-answers.mjs';
import { absoluteSiteUrl, listMdxFiles, SITE_LOCALES, slugFromMdxFile } from './site-paths.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(packageRoot, 'public');
const docsRoot = path.join(packageRoot, 'content', 'docs');
const blogRoot = path.join(packageRoot, 'content', 'blog', 'en');

const PRODUCT_DESCRIPTION =
  'Lody is a unified workspace and harness for running AI coding agents—including Claude Code, Codex, Antigravity, and any ACP-compatible CLI—in parallel with isolated Git worktrees, mid-session agent switching, MCP orchestration, live diff review, GitHub integration, and mobile access.';

function parseMdxFile(file) {
  const source = readFileSync(file, 'utf8');
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(source);
  if (!match) {
    throw new Error(`Missing YAML frontmatter: ${path.relative(packageRoot, file)}`);
  }

  const frontmatter = parseYaml(match[1]);
  if (!frontmatter || typeof frontmatter !== 'object') {
    throw new Error(`Invalid YAML frontmatter: ${path.relative(packageRoot, file)}`);
  }

  return {
    frontmatter,
    body: source.slice(match[0].length).trim(),
  };
}

function requireString(value, field, file) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Missing ${field} in ${path.relative(packageRoot, file)}`);
  }
  return value.trim();
}

function orderedDocsFiles(dir) {
  const metaPath = path.join(dir, 'meta.json');
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  if (!Array.isArray(meta.pages)) {
    throw new Error(`${path.relative(packageRoot, metaPath)} must contain a pages array`);
  }

  return meta.pages.flatMap((item) => {
    if (typeof item !== 'string' || item.startsWith('---')) return [];

    const itemPath = path.join(dir, item);
    if (statSync(itemPath, { throwIfNoEntry: false })?.isDirectory()) {
      return orderedDocsFiles(itemPath);
    }

    const file = `${itemPath}.mdx`;
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Missing docs page or folder: ${path.relative(packageRoot, itemPath)}`);
    }

    return [file];
  });
}

function validateDocsMetadata() {
  for (const locale of SITE_LOCALES) {
    const localeRoot = path.join(docsRoot, locale);
    if (!statSync(localeRoot, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const file of listMdxFiles(localeRoot)) {
      const { frontmatter } = parseMdxFile(file);
      requireString(frontmatter.title, 'title', file);
      requireString(frontmatter.description, 'description', file);
    }
  }
}

function docsFilesForLlms(localeRoot) {
  const ordered = orderedDocsFiles(localeRoot);
  const seen = new Set(ordered.map((file) => path.resolve(file)));
  const extras = listMdxFiles(localeRoot).filter((file) => !seen.has(path.resolve(file)));
  return [...ordered, ...extras];
}

const LOCALIZED_LLMS_LOCALES = [
  { locale: 'zh', label: '简体中文', prefix: '/zh' },
  { locale: 'ja', label: '日本語', prefix: '/ja' },
  { locale: 'ko', label: '한국어', prefix: '/ko' },
];

function docsEntriesForLocale(locale) {
  const localeRoot = path.join(docsRoot, locale);
  if (!statSync(localeRoot, { throwIfNoEntry: false })?.isDirectory()) return [];
  const prefix = locale === 'en' ? '' : `/${locale}`;
  return docsFilesForLlms(localeRoot).map((file) => {
    const { frontmatter, body } = parseMdxFile(file);
    const title = requireString(frontmatter.title, 'title', file);
    const description = requireString(frontmatter.description, 'description', file);
    const slug = slugFromMdxFile(file, localeRoot);
    const sitePath = slug.length === 0 ? `${prefix}/docs` : `${prefix}/docs/${slug}`;
    return { title, description, sitePath, slug, body };
  });
}

function docsEntries() {
  return docsEntriesForLocale('en');
}

function blogEntriesForLocale(locale) {
  const localeBlogRoot = path.join(packageRoot, 'content', 'blog', locale);
  if (!statSync(localeBlogRoot, { throwIfNoEntry: false })?.isDirectory()) return [];
  const prefix = locale === 'en' ? '' : `/${locale}`;
  return listMdxFiles(localeBlogRoot)
    .map((file) => {
      const { frontmatter, body } = parseMdxFile(file);
      if (frontmatter.draft === true) return null;
      const slug = slugFromMdxFile(file, localeBlogRoot);
      return {
        title: requireString(frontmatter.title, 'title', file),
        description: requireString(frontmatter.description, 'description', file),
        sitePath: `${prefix}/blog/${slug}`,
        slug,
        guide: isBlogGuideSource(path.relative(localeBlogRoot, file).split(path.sep).join('/')),
        body,
      };
    })
    .filter(Boolean);
}

function blogEntries() {
  return blogEntriesForLocale('en');
}

function stripMdxJsx(markdown) {
  // Split around fenced code blocks so we never mutate code examples.
  const segments = markdown.split(/(^```[\s\S]*?^```|^~~~[\s\S]*?^~~~)/gmu);
  return segments
    .map((segment, index) => {
      // Odd indexes are fenced code blocks — leave them untouched.
      if (index % 2 === 1) return segment;

      return (
        segment
          // Strip MDX import statements outside code fences.
          .replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];?\s*$/gmu, '')
          // Convert <Card title="..." href="...">...</Card> into clean Markdown links.
          .replace(/<Card\b([^>]*)>([\s\S]*?)<\/Card>/gu, (_match, attrs, inner) => {
            const titleMatch = /\btitle=(?:"([^"]*)"|'([^']*)')/u.exec(attrs);
            const hrefMatch = /\bhref=(?:"([^"]*)"|'([^']*)')/u.exec(attrs);
            const title = (titleMatch?.[1] ?? titleMatch?.[2] ?? '').trim();
            const href = (hrefMatch?.[1] ?? hrefMatch?.[2] ?? '').trim();
            const text = inner.replace(/\s+/gu, ' ').trim();
            if (title && href) {
              const target = href.startsWith('/') ? absoluteSiteUrl(href) : href;
              return text ? `- [${title}](${target}) - ${text}` : `- [${title}](${target})`;
            }
            if (title) return text ? `- **${title}** - ${text}` : `- **${title}**`;
            return text;
          })
          // Preserve Accordion/Tab titles as bold headings when unwrapping.
          .replace(
            /<(?:Accordion|Tab)\b[^>]*\b(?:title|value)=(?:"([^"]*)"|'([^']*)')[^>]*>/gu,
            (_match, t1, t2) => `\n**${(t1 ?? t2 ?? '').trim()}**\n\n`
          )
          // Preserve Callout titles when present.
          .replace(
            /<Callout\b[^>]*\btitle=(?:"([^"]*)"|'([^']*)')[^>]*>\s*/gu,
            (_match, t1, t2) => `**${(t1 ?? t2 ?? '').trim()}**\n\n`
          )
          // Strip remaining PascalCase MDX/JSX opening, closing, and self-closing tags.
          .replace(/<\/?[A-Z][A-Za-z0-9]*(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?\s*\/?>/gu, '')
          // Collapse excessive blank lines left by removed tags.
          .replace(/\n{3,}/gu, '\n\n')
      );
    })
    .join('');
}

function normalizeMdx(body) {
  const cleaned = stripMdxJsx(body);
  return cleaned
    .replace(/^# .+\r?\n+/u, '')
    .replace(/^(#{2,5})(?=\s)/gmu, '#$1')
    .replace(/\]\((\/[^)\s]+)\)/gu, (_match, href) => `](${absoluteSiteUrl(href)})`)
    .replace(
      /(src|poster)="(\/[^"]+)"/gu,
      (_match, attr, href) => `${attr}="${absoluteSiteUrl(href)}"`
    )
    .replace(/https:\/\/lody\.ai\/[A-Za-z0-9%_./#-]*/gu, (href) => {
      const url = new URL(href);
      return absoluteSiteUrl(`${url.pathname}${url.search}${url.hash}`);
    })
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

function markdownTwinPath(entry) {
  if (entry.sitePath === '/docs') return '/docs/index.md';
  return `${entry.sitePath}.md`;
}

function renderLink(entry, includeMarkdown = false) {
  const canonical = absoluteSiteUrl(entry.sitePath);
  if (!includeMarkdown) {
    return `- [${entry.title}](${canonical}) - ${entry.description}`;
  }
  const mdUrl = absoluteSiteUrl(markdownTwinPath(entry));
  return `- [${entry.title}](${canonical}) ([Markdown](${mdUrl})) - ${entry.description}`;
}

function renderAnswer(block) {
  const links = block.links
    .map((link) => `- [${link.title}](${absoluteSiteUrl(link.sitePath)})`)
    .join('\n');
  return `### ${block.question}

${block.answer}

${links}`;
}

function assertAnswerLinksExist(docs) {
  const known = new Set(docs.map((entry) => entry.sitePath));
  for (const block of LLMS_ANSWERS) {
    for (const link of block.links) {
      if (!known.has(link.sitePath)) {
        throw new Error(
          `llms answer link is not a current English docs path: ${link.sitePath} (from “${block.question}”)`
        );
      }
    }
  }
}

validateDocsMetadata();
const docs = docsEntries();
const blog = blogEntries();
const guides = blog.filter((entry) => entry.guide);
const teamPosts = blog.filter((entry) => !entry.guide);
assertAnswerLinksExist(docs);

const llms = `# Lody

> ${PRODUCT_DESCRIPTION}

Lody keeps coding-agent sessions, file changes, live diffs, previews, pull requests, CI state, notifications, and team context synchronized across desktop, web, and mobile.

For the complete English documentation in one file, read [llms-full.txt](${absoluteSiteUrl('/llms-full.txt')}).

## Product

- [Home](${absoluteSiteUrl('/')}) - Product overview and supported workflows.
- [Download](${absoluteSiteUrl('/download')}) - Desktop, mobile, and browser clients.
- [Pricing](${absoluteSiteUrl('/price')}) - Free, Plus, and Enterprise plans.
- [Changelog](${absoluteSiteUrl('/changelog')}) - Product updates and fixes.
- [Blog](${absoluteSiteUrl('/blog')}) - Product announcements and engineering posts.
- [Guides](${absoluteSiteUrl('/blog/guides')}) - Practical workflows for switching, orchestrating, and sharing coding agents.
- [Support](${absoluteSiteUrl('/support')}) - Documentation and contact options.

## When to use Lody

- **Switch coding agents mid-task:** Move from Claude Code to Codex or Antigravity in the same conversation (for example, after hitting a 5-hour usage limit or trying a new model) while keeping uncommitted files and bounded thread context.
- **Orchestrate multiple agents in parallel:** Spawn and steer sibling agent sessions in isolated Git worktrees using Lody's built-in MCP tools and reusable Agent Roles.
- **Monitor and steer from your phone:** Check running sessions on your Mac, Linux, or Windows machines from iOS or Android, review live diffs, approve permissions, and send follow-up instructions.
- **Hand off live sessions to teammates:** Share an active coding-agent session with its conversation, diffs, and worktree instead of pasting screenshots or static transcripts.
- **Keep existing subscriptions:** Connect your own Claude Code, Codex, Antigravity, or API provider accounts with $0 token markup.

## Verified product facts & boundaries

- **Bring your own subscriptions (no token markup):** Lody connects to your existing Claude Code, Codex, and Antigravity subscriptions, Claude-compatible endpoints (including DeepSeek, Kimi, GLM, MiniMax, and Qwen), and any ACP-compatible CLI. Lody does not resell or mark up model tokens.
- **Mid-session agent switching:** Switching agents inside an existing thread starts a fresh native runtime on the target agent in the same workspace/folder while preserving the conversation thread with bounded context replay.
- **Isolated Git worktrees:** Each coding-agent session can run in its own isolated Git worktree so multiple agents work in parallel without colliding in the same checkout.
- **Local-first & real-time sync:** State and conversation sync across desktop, web, and mobile use [Loro](https://loro.dev) CRDTs. Agents run on your own connected machines (macOS, Windows, Linux).
- **Agent orchestration limits:** Lody exposes 23 public built-in MCP tools for cross-session discovery, creation, messaging, and status tracking, with a 16-hop delegation chain limit per delegated workflow (warnings begin at hop 8).
- **End-to-end encryption (E2EE) status:** As listed on [Pricing](${absoluteSiteUrl('/price')}), end-to-end encryption is **coming soon** for Plus workspaces — do not claim E2EE is generally available today.

## Current pricing (USD)

Authoritative pricing lives at [https://lody.ai/price/](${absoluteSiteUrl('/price')}). Standard list prices:

- **Free ($0 forever):** 2 workspaces, 200 sessions per workspace, unlimited turns per session, up to 3 team members, mobile access, 40+ agent support (BYOK), and multi-device management.
- **Plus ($8 / seat / month billed yearly, or $10 / seat / month billed monthly):** Unlimited conversations, unlimited team members, seat billing for accepted members in the workspace, and end-to-end encryption (coming soon).
- **Enterprise (Custom):** Custom contracts and invoicing, security and procurement support, SSO and access controls, deployment and rollout guidance, and a dedicated support channel.

## Documentation

${docs.map((entry) => renderLink(entry, true)).join('\n')}

## Answers

${LLMS_ANSWERS.map(renderAnswer).join('\n\n')}

## Blog Posts

${teamPosts.map((entry) => renderLink(entry, true)).join('\n')}
${guides.length ? `\n## Guides\n\n${guides.map((entry) => renderLink(entry, true)).join('\n')}\n` : ''}

## Localized Documentation

${LOCALIZED_LLMS_LOCALES.map(
  ({ label, prefix }) =>
    `- [${label} (${prefix}/llms.txt)](${absoluteSiteUrl(`${prefix}/llms.txt`)}) - Localized documentation and guides index.`
).join('\n')}

## External Links

- [GitHub](https://github.com/LodyAI/Lody) - Open-source CLI and local desktop.
- [Discord](https://discord.com/invite/E8mZtMu38s) - Community and support.
- [X](https://x.com/lody_ai) - Product updates.
- [Loro](https://loro.dev) - Local-first technology used by Lody.
- [ACP Registry](https://agentclientprotocol.com/get-started/registry) - Compatible coding-agent runtimes.
`;

const fullSections = [...docs, ...blog]
  .map(
    (entry) => `## ${entry.title}

Source: ${absoluteSiteUrl(entry.sitePath)}

${normalizeMdx(entry.body)}`
  )
  .join('\n\n');

const llmsFull = `# Lody Full Context

> ${PRODUCT_DESCRIPTION}

This file is generated from the current English Lody documentation and public blog content. Use [llms.txt](${absoluteSiteUrl('/llms.txt')}) for the shorter index.

${fullSections}
`;

mkdirSync(publicDir, { recursive: true });
writeFileSync(path.join(publicDir, 'llms.txt'), llms, 'utf8');
writeFileSync(path.join(publicDir, 'llms-full.txt'), llmsFull, 'utf8');

let markdownCount = 0;
for (const entry of [...docs, ...blog]) {
  const relPath = markdownTwinPath(entry).replace(/^\//u, '');
  const outFile = path.join(publicDir, relPath);
  mkdirSync(path.dirname(outFile), { recursive: true });
  const content = `# ${entry.title}

> ${entry.description}

Source: ${absoluteSiteUrl(entry.sitePath)}

${normalizeMdx(entry.body)}
`;
  writeFileSync(outFile, content, 'utf8');
  markdownCount += 1;
}

for (const { locale, label, prefix } of LOCALIZED_LLMS_LOCALES) {
  const locDocs = docsEntriesForLocale(locale);
  const locBlog = blogEntriesForLocale(locale);
  const locGuides = locBlog.filter((entry) => entry.guide);
  const locTeam = locBlog.filter((entry) => !entry.guide);
  const locLlms = `# Lody (${label})

> ${PRODUCT_DESCRIPTION}

For the English index and full context, see [llms.txt](${absoluteSiteUrl('/llms.txt')}) and [llms-full.txt](${absoluteSiteUrl('/llms-full.txt')}).

## Product

- [Home](${absoluteSiteUrl(prefix)})
- [Download](${absoluteSiteUrl(`${prefix}/download`)})
- [Pricing](${absoluteSiteUrl(`${prefix}/price`)})
- [Guides](${absoluteSiteUrl(`${prefix}/blog/guides`)})

## Documentation

${locDocs.map((entry) => renderLink(entry)).join('\n')}
${locGuides.length ? `\n## Guides\n\n${locGuides.map((entry) => renderLink(entry)).join('\n')}\n` : ''}${locTeam.length ? `\n## Blog\n\n${locTeam.map((entry) => renderLink(entry)).join('\n')}\n` : ''}`;
  const locFile = path.join(publicDir, locale, 'llms.txt');
  mkdirSync(path.dirname(locFile), { recursive: true });
  writeFileSync(locFile, locLlms, 'utf8');
}

process.stdout.write(
  `Generated public/llms.txt, public/llms-full.txt, ${LOCALIZED_LLMS_LOCALES.length} localized llms.txt files, and ${markdownCount} Markdown pages from ${docs.length} docs and ${blog.length} blog posts\n`
);
