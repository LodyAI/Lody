# site-docs/content

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Root `AGENTS.md` and `site-docs/AGENTS.md` also apply.

- This tree is the content SSOT for docs, blog, changelog, and legal pages. Edit
  these MDX files directly; the site renders them through Fumadocs MDX.
- Public documentation under `content/docs/` must only cover generally available
  features that users can reach without enabling Developer mode or Beta opt-ins.
  Never document Developer mode switches, hidden unlock gestures, or Beta /
  developer-gated features (such as Lody Agent, Cloud Machines, End-to-End
  Encrypted workspace creation, or internal extensions / `lody plugin`) in
  published docs pages, sidebar `meta.json` files, or `components/docs-replica/`
  previews; keep `site-docs/scripts/site-paths.test.mjs` enforcing this boundary.
- Docs under `content/docs/{en,zh,zh-hant,ja,ko,es,fr,ru}` use matching Fumadocs folder groups such as
  `(getting-started)/`, `(core-concepts)/`, `(guides)/`, `(workspace-tools)/`, and `(reference)/`.
  Keep all locale trees and every folder's `meta.json` in sync. Parenthesized group names are intentional:
  they provide physical/sidebar hierarchy without changing established docs URLs. Retired/consolidated slugs
  must be added to `RETIRED_DOC_SLUG_REDIRECTS` in `site-docs/scripts/finalize-prerender-html.mjs`, except slugs
  that collide with web-app routes (for example `/docs/today`, which matches `/:workspaceName/today` and therefore
  uses `today-notes` without a `/docs/today` redirect).
- `content/docs/{en,zh,zh-hant,ja,ko,es,fr,ru}/compare/` is crawler-only SEO: real `/docs/compare/…`
  URLs, omitted from the root and Features `meta.json` `pages` arrays so the
  folder does not appear in the docs sidebar. Do not add `compare` to those
  arrays.
- Reference public document images as URLs, `<img src="/_docs-assets/name.png" />`.
  Do not use Markdown image syntax here; Vite will treat it as a JS import from
  `public/`.
- Prefer the registered rich MDX components over long unbroken prose: `Callout`
  (`info`/`warn`/`error`/`success`/`idea`), `Cards`/`Card`, `Accordions`/`Accordion`,
  `Steps`/`Step`, `Files`/`Folder`/`File`, `Tabs`/`Tab`, and `InlineToc`. They are
  wired in `components/mdx.tsx`; content needs no import for them.
- When a surface has a registered docs preview in `components/docs-replica/`,
  render that component instead of a screenshot so old UI cannot ship and the
  preview follows the reader's light/dark theme. The Feature List / reference
  previews (`SessionListPreview`, `DiffViewerPreview`, `MentionPreview`,
  `NotificationPreview`, and the other exports wired in `components/mdx.tsx`)
  are the current examples; pass the page `locale` and keep their mock data
  synthetic. Surfaces without a preview keep the `<img>` rule above.
- MDX links are resolved by the site's client router, so a link to a path this
  site does not own renders the 404 page. Web-app paths such as `/login` work only
  because `lib/site-url.mjs` lists them in `APP_OWNED_PATHS`; add
  a path there before linking it from content.
- `scripts/generate-llms.mjs` validates docs title/description frontmatter, so every
  docs page needs both.
- A docs page with an MDX `## FAQ` / `## 常见问题` section emits FAQPage JSON-LD
  automatically. Do not duplicate that FAQ copy in a second catalog.
- Top-level team posts feed RSS. Keep tutorials in the separate Guides tab.
  Use `blog/<locale>/guides/` for new articles and `(guides)/` to move a published
  article without changing its URL. Preserve both in the sitemap and English
  `llms.txt`. Both collections exclude drafts.
