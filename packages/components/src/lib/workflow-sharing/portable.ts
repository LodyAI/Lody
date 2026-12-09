import { parseDocument, stringify } from 'yaml';
import { z } from 'zod';
import { zipSync, strToU8 } from 'fflate';
import { digest, originKey, type RecipeOrigin } from './model';
const text = z.string().trim().min(1);
const recommended = z
  .object({
    agent: text,
    runConfig: z
      .object({
        modelId: text.optional(),
        modeId: text.optional(),
        configOptionValues: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
const common = {
  schemaVersion: z.literal(1),
  name: text,
  description: text.optional(),
  promptFile: text,
};
export const resourceSchema = z.discriminatedUnion('kind', [
  z
    .object({
      ...common,
      kind: z.literal('role'),
      name: text.max(60),
      description: text.max(140).optional(),
      recommended: recommended.optional(),
    })
    .strict(),
  z
    .object({
      ...common,
      kind: z.literal('prompt'),
      name: text.max(60),
      description: text.max(240).optional(),
      slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
    })
    .strict(),
  z
    .object({
      ...common,
      kind: z.literal('schedule'),
      name: text.max(200),
      description: text.max(1000).optional(),
      roleFile: text.optional(),
      recommended: recommended.optional(),
      trigger: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('cron'), expression: text, timeZone: text.optional() }).strict(),
        z.object({ kind: z.literal('interval'), everyMs: z.number().int().min(60000) }).strict(),
      ]),
    })
    .strict(),
]);
export type Resource = {
  path: string;
  definition: z.infer<typeof resourceSchema>;
  prompt: string;
  rolePath?: string;
};
export type Recipe = {
  title: string;
  /** The selected folder. Display only: it is not an identity. */
  source: string;
  /** What makes this the same shared workflow across revisions. */
  origin: RecipeOrigin;
  originKey: string;
  description: string;
  authors: string[];
  /** Fingerprint of the exact resource set below. */
  revision: string;
  resources: Resource[];
};

/** Strip what a download URL varies by (case, trailing slash) and nothing else. */
function normalizeSourceUrl(value: string): string {
  const url = new URL(value);
  return `${url.origin.toLowerCase()}${url.pathname.replace(/\/+$/, '')}`;
}
function resolve(base: string, relative: string): string {
  if (/^(\/|[a-z]+:)/i.test(relative) || relative.includes('\\'))
    throw Error('Invalid recipe path');
  const parts = base.split('/').slice(0, -1);
  for (const part of relative.split('/')) {
    if (part === '..') {
      if (!parts.length) throw Error('Recipe path escapes selected directory');
      parts.pop();
    } else if (part && part !== '.') parts.push(part);
  }
  return parts.join('/');
}
function yaml(source: string): unknown {
  const doc = parseDocument(source, { uniqueKeys: true });
  if (doc.errors.length) throw Error('Invalid recipe YAML');
  return doc.toJS({ maxAliasCount: 0 });
}
function validatePrompt(
  prompt: string | undefined,
  kind: Resource['definition']['kind']
): asserts prompt is string {
  if (!prompt?.trim() || /^---\r?\n/.test(prompt)) throw Error('Invalid prompt Markdown');
  if (strToU8(prompt).length > (kind === 'schedule' ? 32768 : 262144))
    throw Error('Prompt exceeds format limit');
}
export async function parseRecipe(
  files: ReadonlyMap<string, string>,
  source: string
): Promise<Recipe> {
  const readme = files.get('README.md');
  const frontmatter = readme && /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(readme);
  if (!frontmatter) throw Error('Select a recipe directory containing README.md');
  const httpUrl = text.refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  });
  const unique = (values: string[]) => new Set(values).size === values.length;
  const metaSchema = z
    .object({
      title: text,
      description: text,
      authors: z.array(z.object({ name: text, url: httpUrl.optional() }).strict()).min(1),
      languages: z
        .array(
          text.refine((value) => {
            try {
              return Intl.getCanonicalLocales(value).length === 1;
            } catch {
              return false;
            }
          })
        )
        .min(1)
        .refine(unique),
      tags: z.array(text).refine(unique).optional(),
      source: httpUrl.optional(),
      license: text.optional(),
      resources: z.array(text).min(1).refine(unique).optional(),
    })
    .strict();
  let meta: z.infer<typeof metaSchema>;
  try {
    meta = metaSchema.parse(yaml(frontmatter[1] ?? ''));
  } catch (error) {
    // A field-by-field reason, not a serialized Zod issue tree.
    const issue = error instanceof z.ZodError ? error.issues[0] : undefined;
    throw Error(
      issue
        ? `Invalid recipe README: ${issue.path.join('.') || 'metadata'} ${issue.message}`
        : 'Invalid recipe README'
    );
  }
  if (!meta.resources) throw Error('This instructional recipe has no importable resources');
  const resources: Resource[] = [];
  const promptSlugs = new Set<string>();
  for (const entry of meta.resources) {
    const name = resolve('', entry);
    if (!/\.ya?ml$/.test(name))
      throw Error('Skills and external resources are not supported; no resources were imported');
    const raw = files.get(name);
    if (!raw) throw Error('Recipe resource is missing');
    if (resources.some((r) => r.path === name)) throw Error('Duplicate recipe resource');
    const definition = resourceSchema.parse(yaml(raw));
    if (definition.kind === 'prompt') {
      if (promptSlugs.has(definition.slug)) throw Error('Duplicate recipe prompt slug');
      promptSlugs.add(definition.slug);
    }
    const prompt = files.get(resolve(name, definition.promptFile));
    validatePrompt(prompt, definition.kind);
    if (definition.kind === 'schedule' && definition.roleFile && definition.recommended)
      throw Error('Schedule cannot combine roleFile and recommended');
    resources.push({
      path: name,
      definition,
      prompt,
      ...(definition.kind === 'schedule' && definition.roleFile
        ? { rolePath: resolve(name, definition.roleFile) }
        : {}),
    });
  }
  for (const r of resources)
    if (
      r.rolePath &&
      !resources.some((other) => other.path === r.rolePath && other.definition.kind === 'role')
    )
      throw Error('Schedule Role must be included in recipe');
  const origin: RecipeOrigin = meta.source
    ? { kind: 'declared-source', url: normalizeSourceUrl(meta.source) }
    : {
        // A folder holds exactly one entry, so the person's own folder name is
        // the part they can recognize; the title and authors separate two
        // workflows that happen to sit in same-named folders.
        kind: 'folder-entry',
        folder: source,
        title: meta.title,
        authors: meta.authors.map((author) => author.name).sort((a, b) => a.localeCompare(b)),
      };
  return {
    title: meta.title,
    source,
    description: meta.description,
    authors: meta.authors.map((author) => author.name),
    origin,
    originKey: await originKey(origin),
    resources,
    revision: await digest(resources),
  };
}
export function recipeZip(title: string, author: string, resources: Resource[]): Uint8Array {
  if (!title.trim() || !author.trim() || resources.length === 0)
    throw Error('Export requires a title, author and at least one current resource');
  const files: Record<string, Uint8Array> = {};
  const names = new Map(resources.map((r, i) => [r.path, `${r.definition.kind}s/${i + 1}.yaml`]));
  for (const [i, resource] of resources.entries()) {
    const definition = { ...resource.definition, promptFile: `../texts/${i + 1}.md` };
    if (definition.kind === 'schedule' && resource.rolePath) {
      const target = names.get(resource.rolePath);
      if (!target) throw Error('Missing exported Role');
      definition.roleFile = `../${target}`;
    }
    resourceSchema.parse(definition);
    validatePrompt(resource.prompt, definition.kind);
    files[names.get(resource.path) ?? ''] = strToU8(stringify(definition));
    files[`texts/${i + 1}.md`] = strToU8(resource.prompt);
  }
  files['README.md'] = strToU8(
    `---\n${stringify({ title, description: title, authors: [{ name: author }], languages: ['en'], resources: [...names.values()] })}---\n`
  );
  return zipSync(files);
}
