# Audit code comments

The [scanner](scan-comments.mjs) reports ranges and counts for manual review.
Run it from the repository root. Counts help select a sample and impose no quota.
For a review-only request, report candidates and leave the code unchanged.

## Census

1. `node scripts/scan-comments.mjs --report` for per-scope counts.
2. `node scripts/scan-comments.mjs --dump <dir>` to list comments with
   file and line ranges. Include a trailing slash, as in `apps/cli/src/`, to
   avoid matching similarly named directories.
3. Weighted sample: the heaviest files per scope plus a spread across file
   kinds (source, tests, UI, libs).

## Classify, then act

- **Tautology** (restates the next line: "Increment counter", section labels,
  decorative banners): delete.
- **Stale** (describes removed behavior or expired compat windows): delete;
  if the dead _code_ also remains, report it, don't silently remove it.
- **Excuse** (excuses a hack, or a TODO/FIXME with no owner): delete; record
  the underlying follow-up in the PR body or a note. Only file an issue when
  the user explicitly asks.
- **Decision Record** (non-obvious why: lifecycle, compat, containment): check
  for an existing durable home first — scoped `AGENTS.md`, `.agents/docs/`,
  linked notes. Preserve unique rationale in its [owning document](../.agents/README.md#where-content-goes)
  before removing duplication.

## Exempt, never delete by policy

JSDoc `/** */`, tool directives (`@ts-*`, oxlint/eslint/biome/prettier,
istanbul/c8, cspell, `#region`, `@generated`, `sourceMappingURL`, PURE
annotations, triple-slash, `@dec:`). The scanner marks these exempt.

## Deletion safety

- Delete comments with the scanner's ranges (see `scanComments` export) or by
  hand from the dump; never a line-level `//` regex — comments inside template
  literals (GLSL shaders, embedded docs) are false positives.
- After each file, syntax-check: `git diff` review plus a parse of the file.
