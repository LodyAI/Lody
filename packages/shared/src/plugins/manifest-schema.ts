import { z } from 'zod';

const text = z.string().min(1);
const opt = z.string().optional();
export const pluginIdSchema = text.max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const descriptorIdSchema = text.max(96).regex(/^[a-zA-Z0-9]+(?:[._-][a-zA-Z0-9]+)*$/);
const relativePath = text
  .transform((p) => (p.startsWith('./') ? p.slice(2) : p))
  .refine(
    (p) =>
      !/[\\:\x00-\x1f]/.test(p) && p.split('/').every((s) => s !== '' && s !== '.' && s !== '..')
  );
const paths = relativePath.array().optional();
const keys = text.array().optional();
const obj = z.strictObject;
const meta = { label: text, description: opt, required: z.boolean().optional() };
const field = { ...meta, scope: z.enum(['client', 'machine', 'project', 'both']).optional() };
const num = z.number().optional();
const configField = z.discriminatedUnion('type', [
  obj({ ...field, type: z.literal('string'), default: opt, placeholder: opt }),
  obj({
    ...meta,
    type: z.literal('secret'),
    scope: z.literal('machine').optional(),
    placeholder: opt,
  }),
  obj({ ...field, type: z.literal('number'), default: num, min: num, max: num, step: num }),
  obj({ ...field, type: z.literal('boolean'), default: z.boolean().optional() }),
  obj({
    ...field,
    type: z.literal('select'),
    options: obj({ value: text, label: text, description: opt }).array().min(1),
    default: opt,
  }),
]);
const contribution = {
  id: descriptorIdSchema,
  title: text,
  description: opt,
  entry: relativePath,
  envKeys: keys,
};
const theme = {
  id: descriptorIdSchema,
  label: text,
  appearance: z.enum(['dark', 'light']),
  tokens: obj({
    fontSans: opt,
    fontMono: opt,
    geometry: obj({
      buttonRadiusMini: opt,
      buttonRadiusSmall: opt,
      buttonRadiusMedium: opt,
    }).optional(),
    paint: obj({
      buttonPrimaryBackground: opt,
      buttonPrimaryLabel: opt,
      buttonPrimaryEdge: opt,
      buttonPrimarySheen: opt,
      buttonPrimarySheenActive: opt,
      buttonPrimaryBackgroundDisabled: opt,
      buttonPrimaryLabelDisabled: opt,
      buttonPrimaryEdgeDisabled: opt,
      buttonPrimarySheenDisabled: opt,
      buttonSecondaryBackground: opt,
      buttonSecondaryLabel: opt,
      buttonSecondaryShadow: opt,
      buttonSecondarySheen: opt,
      buttonSecondarySheenActive: opt,
      buttonSecondaryBackgroundDisabled: opt,
      buttonSecondaryLabelDisabled: opt,
      buttonSecondaryShadowDisabled: opt,
      buttonSecondarySheenDisabled: opt,
      buttonSolidSheen: opt,
      buttonSolidSheenActive: opt,
      buttonSolidEdge: opt,
      buttonSolidSheenDisabled: opt,
      buttonDestructiveBackground: opt,
      buttonDestructiveLabel: opt,
      buttonDestructiveEdge: opt,
      buttonDestructiveSheen: opt,
      buttonDestructiveSheenActive: opt,
      buttonDestructiveBackgroundDisabled: opt,
      buttonDestructiveLabelDisabled: opt,
      buttonDestructiveEdgeDisabled: opt,
      buttonDestructiveSheenDisabled: opt,
      buttonHoverFilter: opt,
      buttonActiveFilter: opt,
      fieldFillImage: opt,
      fieldCheckedFill: opt,
      fieldCheckedSheen: opt,
      fieldCheckedEdge: opt,
      fieldThumb: opt,
      fieldThumbSheen: opt,
      fieldThumbShadow: opt,
      cardFillImage: opt,
      dialogFillImage: opt,
      popupFillImage: opt,
      popupShadow: opt,
      popupHighlightImage: opt,
      popupDestructiveHighlightImage: opt,
      sidebarInnerImage: opt,
      sidebarSelectedImage: opt,
      sidebarSelectedInk: opt,
      sidebarHeaderImage: opt,
    }).optional(),
  }).optional(),
};
export const pluginAuthorSchema = z.union([
  text.max(80),
  obj({
    name: text.max(80),
    url: z.string().url().max(512).optional(),
    official: z.boolean().optional(),
  }),
]);
export type PluginAuthor = z.infer<typeof pluginAuthorSchema>;

export const pluginStageSchema = z.enum(['experimental', 'beta', 'internal', 'stable']);
export type PluginStage = z.infer<typeof pluginStageSchema>;

export interface NormalizedPluginAuthor {
  name: string;
  url?: string;
  official: boolean;
}

export function normalizePluginAuthor(
  author: PluginAuthor | undefined
): NormalizedPluginAuthor | null {
  if (!author) return null;
  if (typeof author === 'string') {
    const trimmed = author.trim();
    if (!trimmed) return null;
    return {
      name: trimmed,
      official: trimmed.toLowerCase() === 'lody' || trimmed.toLowerCase() === 'lodyai',
    };
  }
  return {
    name: author.name.trim(),
    ...(author.url ? { url: author.url } : {}),
    official: Boolean(author.official),
  };
}

export const pluginManifestSchema = obj({
  id: pluginIdSchema,
  version: z
    .string()
    .regex(
      /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|[\da-zA-Z-]*[a-zA-Z-][\da-zA-Z-]*)(?:\.(?:0|[1-9]\d*|[\da-zA-Z-]*[a-zA-Z-][\da-zA-Z-]*))*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/
    ),
  permissions: z
    .array(
      z.enum(['workflow.autonomous', 'sessions.write', 'sessions.approve', 'unstable.rawState'])
    )
    .optional(),
  sdk: text.max(512).optional(),
  title: text,
  description: opt,
  author: pluginAuthorSchema.optional(),
  stage: pluginStageSchema.optional(),
  client: relativePath.optional(),
  machine: relativePath.optional(),
  config: z.record(text, configField).optional(),
  onboarding: obj({ title: text, summary: opt, fields: text.array() }).optional(),
  skills: descriptorIdSchema.array().optional(),
  agentRoles: obj({
    id: descriptorIdSchema,
    name: text,
    description: opt,
    emoji: opt,
    promptPath: relativePath,
    skills: keys,
    mcpServers: keys,
    defaultProvider: opt,
  })
    .array()
    .optional(),
  mcpServers: obj({ ...contribution, transport: z.enum(['stdio', 'http']), args: keys })
    .array()
    .optional(),
  acpProviders: obj({
    id: descriptorIdSchema,
    title: text,
    description: opt,
    managedAgent: z.enum(['pi', 'kimi', 'devin', 'grok', 'codex', 'claude', 'antigravity']),
  })
    .array()
    .optional(),
  themes: z
    .union([
      obj({ ...theme, path: relativePath }),
      obj({
        ...theme,
        seed: obj({
          bg: text,
          fg: text,
          accent: text,
          surface: opt,
          border: opt,
          muted: opt,
          success: opt,
          warning: opt,
          danger: opt,
        }),
      }),
    ])
    .array()
    .optional(),
  styles: paths,
  assets: paths,
})
  .refine(
    (m) =>
      Boolean(
        m.client ||
        m.machine ||
        [m.skills, m.agentRoles, m.mcpServers, m.acpProviders, m.themes, m.styles].some(
          (a) => a?.length
        )
      ),
    'Expected a plugin contribution'
  )
  .refine(
    (m) => m.onboarding?.fields.every((k) => Object.hasOwn(m.config ?? {}, k)) ?? true,
    'Unknown onboarding field'
  )
  .refine(
    (m) =>
      (m.mcpServers ?? []).every((c) =>
        (c.envKeys ?? []).every((k) => {
          const f = m.config?.[k];
          return (
            f?.type === 'secret' ||
            (f?.type === 'string' && f.scope !== 'project' && f.scope !== 'client')
          );
        })
      ),
    'Environment keys must reference string or secret configuration fields'
  );
export type PluginManifest = z.infer<typeof pluginManifestSchema>;
