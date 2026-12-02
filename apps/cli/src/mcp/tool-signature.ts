/**
 * Compact renderings of a command's JSON Schema for `lody_help`. Zod stays the only
 * source; these functions read its JSON output and never feed validation.
 */

type JsonSchemaNode = Record<string, unknown>;

/** Marks a field that help serves only on request: `section: "batch"` or `"legacy"`. */
export const HELP_SECTION_KEY = 'x-lody-help-section';
/** Replaces a field's eager structure with its type and this extra phrase. */
export const CATALOG_COLLAPSE_KEY = 'x-lody-catalog-collapse';
export type HelpSection = 'batch' | 'legacy';
const LODY_KEYS = new Set([HELP_SECTION_KEY, CATALOG_COLLAPSE_KEY]);

const isNode = (value: unknown): value is JsonSchemaNode =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const helpSectionOf = (node: unknown): HelpSection | undefined => {
  if (!isNode(node)) return undefined;
  const value = node[HELP_SECTION_KEY];
  return value === 'batch' || value === 'legacy' ? value : undefined;
};

/** Removes Lody-only keywords before a schema leaves the server. */
export function withoutLodyKeywords(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withoutLodyKeywords);
  if (!isNode(node)) return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key]) => !LODY_KEYS.has(key))
      .map(([key, value]) => [
        key,
        key === 'const' || key === 'default' || key === 'enum' ? value : withoutLodyKeywords(value),
      ])
  );
}

const properties = (node: JsonSchemaNode): Array<[string, JsonSchemaNode]> =>
  isNode(node.properties)
    ? Object.entries(node.properties).filter((entry): entry is [string, JsonSchemaNode] =>
        isNode(entry[1])
      )
    : [];

const required = (node: JsonSchemaNode): Set<string> =>
  new Set(Array.isArray(node.required) ? node.required.filter((v) => typeof v === 'string') : []);

const variants = (node: JsonSchemaNode): JsonSchemaNode[] | undefined => {
  const list = node.oneOf ?? node.anyOf;
  return Array.isArray(list) ? list.filter(isNode) : undefined;
};

/** A lone lower bound of 1 only says "non-empty", which every id and prompt already implies. */
const range = (min: unknown, max: unknown, unit = ''): string | undefined => {
  const hi = typeof max === 'number' ? max : undefined;
  const lo = typeof min === 'number' && (min !== 1 || hi !== undefined) ? min : undefined;
  if (lo === undefined && hi === undefined) return undefined;
  if (lo !== undefined && hi !== undefined) return `${lo}-${hi}${unit}`;
  return lo !== undefined ? `>=${lo}${unit}` : `<=${hi}${unit}`;
};

/** Bounds and defaults of one node, without its description. */
function constraints(node: JsonSchemaNode): string[] {
  const out: string[] = [];
  const length = range(node.minLength, node.maxLength, ' chars');
  if (length) out.push(length);
  if (typeof node.pattern === 'string' && typeof node.format !== 'string')
    out.push(`/${node.pattern}/`);
  if (typeof node.format === 'string') out.push(node.format);
  const value = range(node.minimum, node.maximum);
  if (value) out.push(value);
  if (typeof node.exclusiveMinimum === 'number') out.push(`>${node.exclusiveMinimum}`);
  if (typeof node.exclusiveMaximum === 'number') out.push(`<${node.exclusiveMaximum}`);
  const items = range(node.minItems, node.maxItems, ' items');
  if (items) out.push(items);
  if (node.default !== undefined) out.push(`default ${JSON.stringify(node.default)}`);
  if (node.type === 'array' && isNode(node.items)) out.push(...constraints(node.items));
  return out;
}

const scalar = (type: unknown): string | undefined => {
  if (type === 'integer') return 'int';
  if (typeof type === 'string' && type !== 'object' && type !== 'array') return type;
  return undefined;
};

type Renderer = { named: Map<string, string>; defs: string[] };

/** Inline TypeScript-like type; objects with fields render as an indented block. */
function typeOf(node: JsonSchemaNode, indent: string, renderer: Renderer): string {
  if (typeof node.$ref === 'string') return node.$ref.split('/').pop() ?? 'unknown';
  const title = typeof node.title === 'string' ? node.title : undefined;
  if (title) {
    const body = JSON.stringify(
      Object.fromEntries(
        Object.entries(node).filter(
          ([key]) => key !== 'title' && key !== 'description' && !LODY_KEYS.has(key)
        )
      )
    );
    const known = renderer.named.get(title);
    if (known === body) return title;
    if (known === undefined) {
      renderer.named.set(title, body);
      const { title: _title, description: _description, ...rest } = node;
      renderer.defs.push(`type ${title} = ${typeOf(rest, '', renderer)};`);
      return title;
    }
  }
  if (node.const !== undefined) return JSON.stringify(node.const);
  if (Array.isArray(node.enum)) return node.enum.map((v) => JSON.stringify(v)).join(' | ');
  const union = variants(node);
  if (union) {
    const rendered = union.map((variant) => typeOf(variant, `${indent}  `, renderer));
    return rendered.some((item) => item.includes('\n')) || rendered.join(' | ').length > 80
      ? rendered.map((item) => `\n${indent}  | ${item}`).join('')
      : rendered.join(' | ');
  }
  if (Array.isArray(node.type)) return node.type.map((type) => scalar(type) ?? type).join(' | ');
  if (node.type === 'array') {
    const item = isNode(node.items) ? typeOf(node.items, indent, renderer) : 'unknown';
    return item.includes('|') && !item.includes('\n') ? `(${item})[]` : `${item}[]`;
  }
  if (node.type === 'object' || node.properties !== undefined) {
    const fields = properties(node);
    if (fields.length > 0) return block(node, indent, renderer);
    if (isNode(node.additionalProperties) && Object.keys(node.additionalProperties).length > 0) {
      return `Record<string, ${typeOf(node.additionalProperties, indent, renderer)}>`;
    }
    return node.additionalProperties === false ? '{}' : 'object';
  }
  return scalar(node.type) ?? 'unknown';
}

const comment = (node: JsonSchemaNode): string => {
  const parts = [constraints(node).join(', ')];
  if (typeof node.description === 'string') parts.push(node.description);
  const text = parts.filter(Boolean).join('. ');
  return text ? ` // ${text}` : '';
};

function block(node: JsonSchemaNode, indent: string, renderer: Renderer): string {
  const needed = required(node);
  const lines = properties(node).map(([name, field]) => {
    const optional = needed.has(name) ? '' : '?';
    const type = typeOf(field, `${indent}  `, renderer);
    const note = comment(field);
    if (!type.includes('\n')) return `${indent}  ${name}${optional}: ${type};${note}`;
    const [first, ...rest] = type.split('\n');
    return `${indent}  ${name}${optional}: ${first}${note}\n${rest.join('\n')};`;
  });
  return `{\n${lines.join('\n')}\n${indent}}`;
}

/**
 * The whole input as a TypeScript-like signature: one line per field with bounds and its
 * description, titled schemas written once as named types. `omit` drops marked sections.
 */
export function renderSignature(schema: JsonSchemaNode, omit: readonly HelpSection[] = []): string {
  const renderer: Renderer = { named: new Map(), defs: [] };
  const kept = {
    ...schema,
    properties: Object.fromEntries(
      properties(schema).filter(([, field]) => {
        const section = helpSectionOf(field);
        return section === undefined || !omit.includes(section);
      })
    ),
  };
  const body = block(kept, '', renderer);
  return [body, ...renderer.defs].join('\n');
}

/** Only the fields of one section, for `lody_help({command, section})`. */
export function renderSectionSignature(
  schema: JsonSchemaNode,
  section: HelpSection
): string | undefined {
  const fields = properties(schema).filter(([, field]) => helpSectionOf(field) === section);
  if (fields.length === 0) return undefined;
  return renderSignature({
    ...schema,
    properties: Object.fromEntries(fields),
    required: [...required(schema)].filter((name) => fields.some(([field]) => field === name)),
  });
}

/** `name?: type (bounds)` for each top-level field, on one line, for error hints. */
export function fieldSummary(schema: JsonSchemaNode): string {
  const needed = required(schema);
  const renderer: Renderer = { named: new Map(), defs: [] };
  const fields = properties(schema).map(([name, field]) => {
    const type = typeOf({ ...field, title: undefined }, '', renderer).replace(/\s+/g, ' ');
    const bounds = constraints(field).join(', ');
    return `${name}${needed.has(name) ? '' : '?'}: ${type}${bounds ? ` (${bounds})` : ''}`;
  });
  return fields.length > 0 ? fields.join(', ') : 'no fields';
}

/** `archive{sessionId?,sessionIds?}`: names only, for the eager action phrase. */
export function fieldNames(schema: JsonSchemaNode): string {
  const needed = required(schema);
  return properties(schema)
    .map(([name]) => `${name}${needed.has(name) ? '' : '?'}`)
    .join(',');
}

/**
 * Field descriptions the eager catalog does not publish, keyed by path. Top-level
 * descriptions are already in the catalog (`depth` 1 starts below them); action
 * arguments pass `depth` 0 because the catalog publishes none of them. Duplicate
 * text is listed once, and `omit` drops marked sections.
 */
export function fieldNotes(
  schema: JsonSchemaNode,
  depth: 0 | 1,
  omit: readonly HelpSection[] = []
): Record<string, string> {
  const published = new Set(
    depth === 1
      ? properties(schema).flatMap(([, field]) =>
          typeof field.description === 'string' ? [field.description] : []
        )
      : []
  );
  const notes: Record<string, string> = {};
  const seen = new Set(published);
  const visit = (node: JsonSchemaNode, path: string, level: number) => {
    if (level > depth && typeof node.description === 'string' && !seen.has(node.description)) {
      seen.add(node.description);
      notes[path] = node.description;
    }
    for (const [name, field] of properties(node)) {
      const section = helpSectionOf(field);
      if (level === 0 && section && omit.includes(section)) continue;
      visit(field, path ? `${path}.${name}` : name, level + 1);
    }
    if (isNode(node.items)) visit(node.items, `${path}[]`, level);
    if (isNode(node.additionalProperties)) visit(node.additionalProperties, `${path}{}`, level);
    for (const variant of variants(node) ?? []) {
      const kind = properties(variant).find(([, field]) => field.const !== undefined);
      visit(variant, kind ? `${path}<${String(kind[1].const)}>` : path, level);
    }
  };
  visit(schema, '', 0);
  return notes;
}

/** Every description in a schema, for help coverage checks. */
export function allDescriptions(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(allDescriptions);
  if (!isNode(node)) return [];
  return Object.entries(node).flatMap(([key, value]) =>
    key === 'description' && typeof value === 'string'
      ? [value]
      : key === 'const' || key === 'default' || key === 'enum'
        ? []
        : allDescriptions(value)
  );
}
