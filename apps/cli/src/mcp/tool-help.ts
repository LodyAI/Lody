import type {
  McpServer,
  CallToolResult,
  InputRequiredResult,
  RegisteredTool,
  StandardSchemaWithJSON,
  ToolAnnotations,
  ToolCallback,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  CATALOG_COLLAPSE_KEY,
  fieldNames,
  fieldNotes,
  fieldSummary,
  helpSectionOf,
  renderSectionSignature,
  renderSignature,
  withoutLodyKeywords,
  type HelpSection,
} from './tool-signature';

/** Commands whose rules an agent reads before first use; other commands read help on demand. */
export const LODY_HELP_FIRST_COMMANDS = ['lody_session_create', 'lody_automation'] as const;

const commandList = (names: readonly string[]): string =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`;

/**
 * Approved owner guidance (2026-12-01), one sentence in the server instructions and in
 * each ACP session's first-turn reminder. Failures still append `commandHelpReminder`.
 */
export const LODY_HELP_INSTRUCTIONS = `Before first using ${commandList(LODY_HELP_FIRST_COMMANDS)} in this conversation, read its lody_help({command}); for other Lody commands, read help when their rules are unclear or a call fails, and add detail:"full" for the complete signature.`;

/**
 * Approved owner guidance (2027-01-01), one sentence in each ACP session's first-turn
 * reminder so runtimes that neither call `skills/list` at startup nor surface MCP server
 * instructions still discover the `skill://genui/SKILL.md` resource URI.
 */
export const LODY_GENUI_INSTRUCTIONS =
  'For in-chat answers where interactive controls or visuals materially improve understanding or comparison, read the lody MCP resource skill://genui/SKILL.md (edit workspace files for requested project UI changes).';

/**
 * Approved owner guidance (2026-11-21; first-turn placement 2026-12-01), one sentence per ACP
 * session and only when its working directory has git. With the managed `gh` shim, `gh pr create` links its PR, so only other
 * paths need the action; without the shim (native credentials) every PR needs it.
 */
export const LODY_PR_LINK_GUIDANCE =
  'A pull or merge request this Session opened without gh pr create is linked to it with lody_session_manage action pr_link.';
export const LODY_PR_LINK_GUIDANCE_WITHOUT_GH_SHIM =
  'A pull or merge request this Session opens is linked to it with lody_session_manage action pr_link.';

export const commandHelpReminder = (name: string, action?: string): string =>
  `Before using this command, read lody_help({command:"${name}"${action ? `,action:"${action}"` : ''}}) and follow its parameter and retry rules.`;

/** The action of an action-tool call, when it names a known one. */
export const actionOfCall = (
  actions: Record<string, unknown> | undefined,
  args: unknown
): string | undefined => {
  const action =
    typeof args === 'object' && args !== null && 'action' in args ? args.action : undefined;
  return actions && typeof action === 'string' && Object.hasOwn(actions, action)
    ? action
    : undefined;
};

type JsonSchemaNode = Record<string, unknown>;

const isJsonSchemaNode = (value: unknown): value is JsonSchemaNode =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Keywords whose value maps names (not keywords) to subschemas. */
const SCHEMA_MAP_KEYWORDS = new Set([
  'properties',
  'patternProperties',
  'dependentSchemas',
  '$defs',
  'definitions',
]);
/** Keywords whose value is instance data; copied verbatim, never walked. */
const DATA_KEYWORDS = new Set(['const', 'default', 'enum', 'examples']);

function withoutDescriptions(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withoutDescriptions);
  if (!isJsonSchemaNode(node)) return node;
  const copy: JsonSchemaNode = {};
  for (const [key, value] of Object.entries(node)) {
    if ((key === 'description' || key === 'title') && typeof value === 'string') continue;
    if (key === 'pattern' && typeof node.format === 'string') continue;
    if (key === 'const' && typeof value === 'boolean') {
      if (node.type === undefined) copy.type = 'boolean';
      continue;
    }
    if (
      key === 'type' &&
      Array.isArray(value) &&
      value.every((entry): entry is string => typeof entry === 'string') &&
      value.filter((entry) => entry !== 'null').length > 1 &&
      !('anyOf' in node)
    ) {
      copy.anyOf = value.map((type) => ({ type }));
      continue;
    }
    if (DATA_KEYWORDS.has(key)) copy[key] = value;
    else if (SCHEMA_MAP_KEYWORDS.has(key) && isJsonSchemaNode(value))
      copy[key] = Object.fromEntries(
        Object.entries(value).map(([name, schema]) => [name, withoutDescriptions(schema)])
      );
    else copy[key] = withoutDescriptions(value);
  }
  return copy;
}

/** A collapsed field keeps its type, bounds and phrase, plus the extra phrase it names. */
const collapsedProperty = (property: JsonSchemaNode, phrase: string): JsonSchemaNode => ({
  description: [property.description, phrase].filter((part) => typeof part === 'string').join(' '),
  ...(property.type === 'array'
    ? {
        type: 'array',
        ...(typeof property.maxItems === 'number' ? { maxItems: property.maxItems } : {}),
        items: { type: 'object' },
      }
    : { type: 'object' }),
});

/**
 * The eager `tools/list` copy of an input schema. It keeps every type, enum, bound and
 * required list, plus the short phrase on each top-level argument; prose on nested fields
 * (batch items, work contexts, unions) is served only by `lody_help`. Legacy fields are not
 * published, and a field marked for collapse publishes only its type and phrase. Validation
 * never reads this copy. `$schema` is omitted because MCP defaults input schemas to draft
 * 2020-12, and a generated `pattern` is omitted where a `format` (date-time, uuid, ...)
 * already names it.
 */
export function eagerInputJsonSchema(schema: JsonSchemaNode): JsonSchemaNode {
  const fields = isJsonSchemaNode(schema.properties) ? schema.properties : {};
  const legacy = new Set(
    Object.entries(fields).flatMap(([name, property]) =>
      helpSectionOf(property) === 'legacy' ? [name] : []
    )
  );
  const eager: JsonSchemaNode = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === '$schema' || (key === 'description' && typeof value === 'string')) continue;
    if (key === 'pattern' && typeof schema.format === 'string') continue;
    if (key === 'properties' && isJsonSchemaNode(value)) {
      eager[key] = Object.fromEntries(
        Object.entries(value).flatMap(([name, property]) => {
          if (legacy.has(name)) return [];
          if (!isJsonSchemaNode(property)) return [[name, property]];
          const collapse = property[CATALOG_COLLAPSE_KEY];
          if (typeof collapse === 'string') return [[name, collapsedProperty(property, collapse)]];
          const slim = withoutDescriptions(withoutLodyKeywords(property));
          return [
            [
              name,
              typeof property.description === 'string' && isJsonSchemaNode(slim)
                ? { description: property.description, ...slim }
                : slim,
            ],
          ];
        })
      );
    } else if (key === 'required' && Array.isArray(value)) {
      eager[key] = value.filter((name) => typeof name !== 'string' || !legacy.has(name));
    } else eager[key] = withoutDescriptions(withoutLodyKeywords(value));
  }
  if (eager.type === 'object' && !Array.isArray(eager.required)) {
    eager.required = [];
  }
  return eager;
}

const schemaAllowsNull = (node: unknown): boolean => {
  if (!isJsonSchemaNode(node)) return false;
  if (node.type === 'null' || (Array.isArray(node.type) && node.type.includes('null'))) return true;
  if (node.const === null || (Array.isArray(node.enum) && node.enum.includes(null))) return true;
  return (
    (Array.isArray(node.anyOf) && node.anyOf.some(schemaAllowsNull)) ||
    (Array.isArray(node.oneOf) && node.oneOf.some(schemaAllowsNull))
  );
};

const matchingUnionBranch = (
  node: JsonSchemaNode,
  value: JsonSchemaNode
): JsonSchemaNode | undefined => {
  const branches = Array.isArray(node.oneOf)
    ? node.oneOf
    : Array.isArray(node.anyOf)
      ? node.anyOf
      : undefined;
  if (!branches) return undefined;
  const matched = branches.filter((branch): branch is JsonSchemaNode => {
    if (!isJsonSchemaNode(branch) || !isJsonSchemaNode(branch.properties)) return false;
    const constFields = Object.entries(branch.properties).filter(
      ([, prop]) => isJsonSchemaNode(prop) && prop.const !== undefined
    );
    return (
      constFields.length > 0 &&
      constFields.every(([key, prop]) => value[key] === (prop as JsonSchemaNode).const)
    );
  });
  return matched.length === 1 ? matched[0] : undefined;
};

function stripNullsBySchema(schema: unknown, value: unknown): unknown {
  if (Array.isArray(value)) {
    if (!isJsonSchemaNode(schema) || !isJsonSchemaNode(schema.items)) return value;
    return value.map((item) => stripNullsBySchema(schema.items, item));
  }
  if (!isJsonSchemaNode(value) || !isJsonSchemaNode(schema)) return value;
  const branch = matchingUnionBranch(schema, value);
  if (branch) return stripNullsBySchema(branch, value);
  if (!isJsonSchemaNode(schema.properties)) return value;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const normalized: JsonSchemaNode = {};
  for (const [key, entry] of Object.entries(value)) {
    const property = Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined;
    if (property === undefined) {
      normalized[key] = entry;
      continue;
    }
    if (entry === null && !required.has(key) && !schemaAllowsNull(property)) continue;
    normalized[key] = stripNullsBySchema(property, entry);
  }
  return normalized;
}

const cachedInputJsonSchemas = new WeakMap<z.ZodObject, JsonSchemaNode>();
const inputJsonSchemaOf = (schema: z.ZodObject): JsonSchemaNode => {
  let cached = cachedInputJsonSchemas.get(schema);
  if (!cached) {
    cached = z.toJSONSchema(schema, { io: 'input' }) as JsonSchemaNode;
    cachedInputJsonSchemas.set(schema, cached);
  }
  return cached;
};

/**
 * Strip explicit `null` values from declared optional, non-nullable fields so clients
 * that emit every schema property (e.g. strict-mode tool adapters) still succeed without
 * relaxing unknown-key, required-field, or explicitly nullable (`cursor`, `displayWidth`,
 * `parentConversationId`) validation.
 */
export function normalizeToolInput(
  schema: z.ZodObject,
  value: unknown,
  actions?: Record<string, LodyToolAction>
): unknown {
  const stripped = stripNullsBySchema(inputJsonSchemaOf(schema), value);
  if (!actions || !isJsonSchemaNode(stripped)) return stripped;
  const actionName = actionOfCall(actions, stripped);
  if (!actionName || !isJsonSchemaNode(stripped.arguments)) return stripped;
  const actionEntry = actions[actionName];
  if (!actionEntry) return stripped;
  return {
    ...stripped,
    arguments: stripNullsBySchema(inputJsonSchemaOf(actionEntry.inputSchema), stripped.arguments),
  };
}

/** The SDK validates before callbacks; preserve the validator and append a recovery hint to issues. */
function inputWithHelp<T extends z.ZodObject>(
  schema: T,
  name: string,
  actions: Record<string, LodyToolAction> | undefined,
  options?: { exemptFromHelp?: boolean; includeHelpReminder?: boolean }
): StandardSchemaWithJSON<
  StandardSchemaWithJSON.InferInput<T>,
  StandardSchemaWithJSON.InferOutput<T>
> {
  const exemptFromHelp = options?.exemptFromHelp ?? false;
  const includeHelpReminder = !exemptFromHelp && (options?.includeHelpReminder ?? true);
  const standard = schema['~standard'];
  return {
    '~standard': {
      ...standard,
      jsonSchema: {
        input: (jsonOptions) =>
          exemptFromHelp
            ? standard.jsonSchema.input(jsonOptions)
            : eagerInputJsonSchema(standard.jsonSchema.input(jsonOptions)),
        output: (jsonOptions) => standard.jsonSchema.output(jsonOptions),
      },
      validate: async (value, validateOptions) => {
        const normalized = normalizeToolInput(schema, value, actions);
        const result = await standard.validate(normalized, validateOptions);
        return result.issues && includeHelpReminder
          ? {
              issues: [
                ...result.issues,
                { message: commandHelpReminder(name, actionOfCall(actions, normalized)) },
              ],
            }
          : result;
      },
    },
  };
}

function isFailedToolResult(
  result: CallToolResult | InputRequiredResult
): result is CallToolResult {
  return result.isError === true && Array.isArray(result.content);
}

/** The MCP request context a tool callback receives (abort signal, session). */
export type LodyToolExtra = Parameters<ToolCallback<z.ZodObject>>[1];

/**
 * One action of an action tool. `inputSchema` validates the action's `arguments`
 * and is published only through `lody_help`; `run` receives the parsed arguments.
 */
export type LodyToolAction = {
  summary: string;
  description: string;
  inputSchema: z.ZodObject;
  run: (raw: unknown, extra?: LodyToolExtra) => Promise<CallToolResult>;
};

export function defineToolAction<S extends z.ZodObject>(action: {
  summary: string;
  description: string;
  inputSchema: S;
  run: (args: z.output<S>, extra?: LodyToolExtra) => Promise<CallToolResult>;
}): LodyToolAction {
  return { ...action, run: (raw, extra) => action.run(action.inputSchema.parse(raw), extra) };
}

const argumentsJsonSchema = (entry: LodyToolAction): JsonSchemaNode =>
  z.toJSONSchema(entry.inputSchema, { io: 'input' }) as JsonSchemaNode;

/**
 * The eager schema of an action tool is thin: an `action` enum and an `arguments`
 * object. The action phrase lists every action and, for the frequent ones named in
 * `catalogFields`, their field names. Validation is not thin: each action's real
 * schema checks `arguments`, its issues keep their paths below `arguments`, and a
 * failure adds that action's one-line field summary.
 */
export function actionToolInputSchema<K extends string>(
  actions: Record<K, LodyToolAction>,
  catalogFields: readonly NoInfer<K>[] = []
) {
  const names = Object.keys(actions) as [K, ...K[]];
  const phrase = names
    .map((name) =>
      catalogFields.includes(name)
        ? `${name}{${fieldNames(argumentsJsonSchema(actions[name]))}}`
        : name
    )
    .join(' | ');
  return z
    .object({
      action: z.enum(names).describe(phrase),
      arguments: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('Fields of the chosen action; lody_help({command, action}) lists them.'),
    })
    .strict()
    .superRefine((value, ctx) => {
      const entry = actions[value.action];
      const result = entry.inputSchema.safeParse(value.arguments ?? {});
      if (result.success) return;
      for (const issue of result.error.issues)
        ctx.addIssue({
          code: 'custom',
          path: ['arguments', ...issue.path],
          message: `${value.action}: ${issue.message}`,
        });
      ctx.addIssue({
        code: 'custom',
        path: ['arguments'],
        message: `${value.action} fields: ${fieldSummary(argumentsJsonSchema(entry))}`,
      });
    });
}

export const runToolAction = <K extends string>(
  actions: Record<K, LodyToolAction>,
  input: { action: K; arguments?: Record<string, unknown> },
  extra?: LodyToolExtra
): Promise<CallToolResult> => actions[input.action].run(input.arguments ?? {}, extra);

export type LodyToolConfig<T extends z.ZodObject> = {
  summary: string;
  title?: string;
  description?: string;
  inputSchema: T;
  annotations?: ToolAnnotations;
  /** Action tools: per-action documentation served by `lody_help({command, action})`. */
  actions?: Record<string, LodyToolAction>;
  /** Simple coordinator UI tools include complete documentation inline without a help preflight. */
  exemptFromHelp?: boolean;
  /**
   * Guidance served only by `lody_help({command, section})`, beside the fields marked
   * with that section; the default help and the full signature omit legacy.
   */
  sections?: Partial<Record<HelpSection, string>>;
};

export type LodyToolServer = {
  registerTool<T extends z.ZodObject>(
    name: string,
    config: LodyToolConfig<T>,
    callback: ToolCallback<T>
  ): RegisteredTool;
};

type HelpDetail = 'default' | 'full';

const nonEmpty = (notes: Record<string, string>) =>
  Object.keys(notes).length > 0 ? { fields: notes } : {};

const actionHelp = (action: string, entry: LodyToolAction, detail: HelpDetail) => {
  const schema = argumentsJsonSchema(entry);
  return {
    action,
    summary: entry.summary,
    description: entry.description,
    ...(detail === 'full'
      ? { signature: renderSignature(schema) }
      : { arguments: fieldSummary(schema), ...nonEmpty(fieldNotes(schema, 0)) }),
  };
};

type HelpEntry = {
  summary: string;
  title?: string;
  description: string;
  schema: () => JsonSchemaNode;
  annotations?: ToolAnnotations;
  actions?: Record<string, LodyToolAction>;
  sections: Partial<Record<HelpSection, string>>;
};

const HELP_SECTIONS: readonly HelpSection[] = ['batch', 'legacy'];

const sectionNames = (entry: HelpEntry): HelpSection[] => {
  const schema = entry.schema();
  const fields = isJsonSchemaNode(schema.properties) ? Object.values(schema.properties) : [];
  return HELP_SECTIONS.filter(
    (section) =>
      entry.sections[section] !== undefined ||
      fields.some((field) => helpSectionOf(field) === section)
  );
};

/**
 * Default help is the command's semantics: its description, the nested field notes the
 * catalog omits, and the names of its sections. `full` adds the complete signature.
 */
const commandHelp = (name: string, entry: HelpEntry, detail: HelpDetail) => {
  const schema = entry.schema();
  const sections = sectionNames(entry);
  const actions = entry.actions
    ? Object.entries(entry.actions).map(([action, item]) => actionHelp(action, item, detail))
    : undefined;
  return {
    command: name,
    summary: entry.summary,
    ...(detail === 'full' && entry.title ? { title: entry.title } : {}),
    description: entry.description,
    ...(actions
      ? { actions }
      : detail === 'full'
        ? { signature: renderSignature(schema, ['legacy']) }
        : nonEmpty(fieldNotes(schema, 1, HELP_SECTIONS))),
    ...(detail === 'full' && entry.annotations ? { annotations: entry.annotations } : {}),
    ...(sections.length > 0 ? { sections } : {}),
  };
};

const sectionHelp = (name: string, entry: HelpEntry, section: HelpSection) => {
  const signature = renderSectionSignature(entry.schema(), section);
  const description = entry.sections[section];
  if (signature === undefined && description === undefined) return undefined;
  return {
    command: name,
    section,
    ...(description !== undefined ? { description } : {}),
    ...(signature !== undefined ? { signature } : {}),
  };
};

const helpError = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] });
const helpText = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
});

const registrations = new WeakMap<McpServer, Map<string, HelpEntry>>();

/**
 * The complete input schema of each command and action registered on `server`, for
 * checks that every field description stays reachable through the catalog or help.
 */
export function registeredCommandSchemas(
  server: McpServer
): Array<{ command: string; schema: JsonSchemaNode; actions: Record<string, JsonSchemaNode> }> {
  return [...(registrations.get(server) ?? [])].map(([command, entry]) => ({
    command,
    schema: entry.schema(),
    actions: Object.fromEntries(
      Object.entries(entry.actions ?? {}).map(([name, action]) => [
        name,
        argumentsJsonSchema(action),
      ])
    ),
  }));
}

/** Keep discovery small; serve the executing registration's documentation on demand. */
export function createToolHelpServer(server: McpServer): LodyToolServer {
  const commands = new Map<string, HelpEntry>();
  registrations.set(server, commands);

  const helpInputSchema = z
    .object({
      command: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .optional()
        .describe('Command name; omit for the command index.'),
      action: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .optional()
        .describe('One action of an action tool.'),
      detail: z.enum(['full']).optional(),
      section: z.enum(HELP_SECTIONS).optional(),
    })
    .strict();

  server.registerTool(
    'lody_help',
    {
      title: 'Read Lody command help',
      description:
        'Command semantics on demand; detail:"full" adds the complete signature; section:"batch"/"legacy" read those parts.',
      inputSchema: inputWithHelp(helpInputSchema, 'lody_help', undefined, {
        includeHelpReminder: false,
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ command, action, detail, section }) => {
      if (command === undefined) {
        return action !== undefined || detail !== undefined || section !== undefined
          ? helpError('Unknown command. Call lody_help({}) for command names.')
          : helpText({
              commands: [...commands].map(([name, { summary }]) => ({ name, summary })),
            });
      }
      const entry = commands.get(command);
      if (!entry) return helpError('Unknown command. Call lody_help({}) for command names.');
      if (detail !== undefined && section !== undefined)
        return helpError('Pass detail or section, not both.');
      const level: HelpDetail = detail === 'full' ? 'full' : 'default';
      if (action !== undefined) {
        const actionEntry = entry.actions?.[action];
        if (!actionEntry)
          return helpError(
            entry.actions
              ? `Unknown action. ${command} actions: ${Object.keys(entry.actions).join(', ')}.`
              : `${command} has no actions; call lody_help({command:"${command}"}).`
          );
        return helpText({ command, ...actionHelp(action, actionEntry, level) });
      }
      if (section !== undefined) {
        const reply = sectionHelp(command, entry, section);
        return reply ? helpText(reply) : helpError(`${command} has no ${section} section.`);
      }
      return helpText(commandHelp(command, entry, level));
    }
  );

  return {
    registerTool(name, { summary, actions, sections, exemptFromHelp, ...config }, callback) {
      const inputSchema = inputWithHelp(config.inputSchema, name, actions, { exemptFromHelp });
      const execute: ToolCallback<typeof inputSchema> = async (args, context) => {
        const result = await callback(args, context);
        return !exemptFromHelp && isFailedToolResult(result)
          ? {
              ...result,
              content: [
                ...result.content,
                { type: 'text', text: commandHelpReminder(name, actionOfCall(actions, args)) },
              ],
            }
          : result;
      };
      // Select the Standard Schema overload while keeping the underlying Zod validation/JSON schema.
      const registered = server.registerTool<StandardSchemaWithJSON, typeof inputSchema>(
        name,
        {
          ...config,
          inputSchema,
          // The help rule lives once in the server instructions and the first-turn Lody prompt,
          // and every failure appends commandHelpReminder; repeating it per tool cost ~4 KB.
          description: exemptFromHelp ? (config.description ?? summary) : summary,
        },
        execute
      );
      let schema: JsonSchemaNode | undefined;
      commands.set(name, {
        summary,
        title: config.title,
        description: config.description ?? '',
        schema: () =>
          (schema ??= z.toJSONSchema(config.inputSchema, { io: 'input' }) as JsonSchemaNode),
        annotations: config.annotations,
        actions,
        sections: sections ?? {},
      });
      return registered;
    },
  };
}
