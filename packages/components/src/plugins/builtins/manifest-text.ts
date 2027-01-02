import type { TFunction } from 'i18next';
import {
  Blocks,
  Cpu,
  GitBranch,
  Palette,
  Paperclip,
  type LucideIcon,
} from 'lucide-react';
import type { PluginManifest } from '@lody/shared/plugins/manifest-schema';
import type { ClientCatalogInstallation } from '../client-host-provider';

/** The digest the built-in catalog gives each entry it creates. */
export const builtinDigest = (pluginId: string) => `builtin:${pluginId}:1`;

/** True when a catalog digest belongs to a compiled workspace built-in rather than a daemon installation. */
export const isBuiltinClientDigest = (digest: string | undefined): boolean =>
  Boolean(digest?.startsWith('builtin:'));

export type PluginTileTone = 'accent' | 'emerald' | 'amber';

export interface PluginTileArchetype {
  readonly tone: PluginTileTone;
  readonly Icon: LucideIcon;
}

type BuiltinManifest = ClientCatalogInstallation['dev']['manifest'];

type BuiltinManifestText = {
  readonly title?: string;
  readonly description?: string;
  readonly config?: Readonly<
    Record<
      string,
      {
        label: string;
        description?: string;
        options?: Readonly<Record<string, string>>;
      }
    >
  >;
  readonly themes?: Readonly<Record<string, string>>;
};

const BUILTIN_TILE_ARCHETYPES: Readonly<Record<string, PluginTileArchetype>> = {
  'inline-attachments': { tone: 'accent', Icon: Paperclip },
  worktrees: { tone: 'emerald', Icon: GitBranch },
};

/**
 * Resolves the tile icon and tint archetype for a plugin manifest, keeping
 * first-party extension mappings colocated with built-in manifest metadata.
 */
export function resolvePluginTileArchetype(
  manifest: Pick<PluginManifest, 'id' | 'themes' | 'machine'>
): PluginTileArchetype {
  const builtin = Object.hasOwn(BUILTIN_TILE_ARCHETYPES, manifest.id)
    ? BUILTIN_TILE_ARCHETYPES[manifest.id]
    : undefined;
  if (builtin) return builtin;
  if (manifest.themes?.length) return { tone: 'accent', Icon: Palette };
  if (manifest.machine) return { tone: 'amber', Icon: Cpu };
  return { tone: 'accent', Icon: Blocks };
}

/**
 * Built-in manifests are declared in English like any plugin's; this is their
 * text in the product language. Product names (Aqua, Pulse) stay as written.
 */
const BUILTIN_MANIFEST_TEXT: Readonly<Record<string, (t: TFunction) => BuiltinManifestText>> = {
  instabox: (t) => ({
    title: t('extensions.instabox.title', 'InstaBox sandboxes'),
    description: t(
      'extensions.instabox.cardDescription',
      'Create, wake, and manage InstaBox cloud sandboxes for running Lody Sessions.'
    ),
    config: {
      apiKey: {
        label: t('extensions.instabox.field.apiKey', 'InstaBox API key'),
        description: t(
          'extensions.instabox.field.apiKeyHelp',
          'A key (ibk_...) with the machines:read and machines:write scopes.'
        ),
      },
      registrationToken: {
        label: t('extensions.instabox.field.registrationToken', 'Machine pairing token'),
        description: t(
          'extensions.instabox.field.registrationTokenHelp',
          'Optional override. Leave empty to pair automatically with the current workspace.'
        ),
      },
      templateId: { label: t('extensions.instabox.template', 'Template') },
      autoSuspendSeconds: {
        label: t('extensions.instabox.field.autoSuspendSeconds', 'Suspend when idle (seconds)'),
      },
      deleteAfterHours: {
        label: t('extensions.instabox.field.deleteAfterHours', 'Delete the sandbox after (hours)'),
      },
      bootstrapCommand: {
        label: t('extensions.instabox.field.bootstrapCommand', 'Bootstrap command'),
        description: t(
          'extensions.instabox.field.bootstrapCommandHelp',
          'Runs once in a new sandbox. Empty installs the Lody daemon with the pairing token above.'
        ),
      },
      daemonStartCommand: {
        label: t('extensions.instabox.field.daemonStartCommand', 'Daemon start command'),
        description: t(
          'extensions.instabox.field.daemonStartCommandHelp',
          'Runs after a wake that could not preserve the paused programs. Empty starts lody daemon in the background.'
        ),
      },
    },
  }),
  worktrees: (t) => ({
    title: t('extensions.worktrees.title', 'Worktrees'),
    description: t(
      'extensions.worktrees.cardDescription',
      'Inspect and manage Git worktrees attached to visible Sessions across your projects.'
    ),
  }),
  'inline-attachments': (t) => ({
    title: t('extensions.inlineAttachments.title', 'Inline Attachments'),
    description: t(
      'extensions.inlineAttachments.description',
      'Position attached images and files inline inside composer paragraphs and interleave them at those positions for the agent.'
    ),
    config: {
      autoInsert: {
        label: t('extensions.inlineAttachments.autoInsertLabel', 'Auto-insert at cursor'),
        options: {
          all: t('extensions.inlineAttachments.autoInsert.all', 'Paste, drop, and + picker'),
          'paste-and-drop': t(
            'extensions.inlineAttachments.autoInsert.pasteAndDrop',
            'Paste and drop only'
          ),
          'non-empty-only': t(
            'extensions.inlineAttachments.autoInsert.nonEmptyOnly',
            'Only when composer already has text'
          ),
          manual: t(
            'extensions.inlineAttachments.autoInsert.manual',
            'Manual only (@ or drag from top)'
          ),
        },
      },
      chipDetail: {
        label: t('extensions.inlineAttachments.chipDetailLabel', 'Inline chip appearance'),
        options: {
          smart: t(
            'extensions.inlineAttachments.chipDetail.smart',
            'Smart (size only on duplicate names)'
          ),
          full: t('extensions.inlineAttachments.chipDetail.full', 'Full (always show file size)'),
          minimal: t(
            'extensions.inlineAttachments.chipDetail.minimal',
            'Minimal (thumbnail and name only)'
          ),
        },
      },
      atMenuMode: {
        label: t('extensions.inlineAttachments.atMenuLabel', 'Recall from @ menu'),
        options: {
          'top-flat': t(
            'extensions.inlineAttachments.atMenu.topFlat',
            'Pin draft attachments at top of @'
          ),
          'category-only': t(
            'extensions.inlineAttachments.atMenu.categoryOnly',
            'Show as Attachments category only'
          ),
        },
      },
    },
  }),
  pulse: (t) => ({
    description: t(
      'extensions.pulse.description',
      'Local execution trace waterfalls, live delegation fleet view, and weekly setup diagnostics.'
    ),
    config: {
      showSidebarEntry: {
        label: t('extensions.pulse.sidebarEntry', 'Show Pulse in sidebar'),
      },
      showSessionHeaderAction: {
        label: t('extensions.pulse.sessionHeaderAction', 'Show Trace button in session header'),
      },
      defaultRange: {
        label: t('extensions.pulse.defaultRange', 'Default recap window'),
        options: {
          '24h': t('extensions.pulse.range.24h', 'Last 24 hours'),
          '7d': t('extensions.pulse.range.7d', 'Last 7 days'),
          '30d': t('extensions.pulse.range.30d', 'Last 30 days'),
          all: t('extensions.pulse.range.all', 'All time'),
        },
      },
      sampleLimit: {
        label: t('extensions.pulse.sampleLimit', 'Auto-inspected conversations'),
      },
    },
  }),
  aqua: (t) => ({
    description: t(
      'extensions.aqua.cardDescription',
      'Classic macOS Aqua light appearance preview adapted for the current window.'
    ),
    themes: { classic: t('extensions.aqua.themeClassic', 'Aqua Classic') },
  }),
  'feedback-triage': (t) => ({
    title: t('extensions.feedbackTriage.title', 'Feedback Triage'),
    description: t(
      'extensions.feedbackTriage.cardDescription',
      'Swipeable triage deck for Agent-analyzed GitHub issues, pull requests, and user feedback, with injected MCP card tools and customizable Agent actions.'
    ),
  }),
};

/**
 * Resolves a localized card/detail description for first-party extensions
 * (including daemon halves of built-in internal extensions), falling back to
 * `manifest.description`.
 */
export function resolveLocalizedPluginDescription(
  manifest: Pick<PluginManifest, 'id' | 'description'>,
  t: TFunction
): string | undefined {
  const builtin = Object.hasOwn(BUILTIN_MANIFEST_TEXT, manifest.id)
    ? BUILTIN_MANIFEST_TEXT[manifest.id]
    : undefined;
  return builtin?.(t).description ?? manifest.description;
}

/**
 * A catalog entry's manifest with built-in text in the product language. Only
 * entries this catalog created are rewritten, so a third-party plugin that
 * reuses a built-in id keeps its own manifest.
 */
export function localizeBuiltinClientManifest(
  entry: Pick<ClientCatalogInstallation, 'digest' | 'dev'>,
  t: TFunction
): BuiltinManifest {
  const manifest = entry.dev.manifest;
  const text =
    entry.digest === builtinDigest(manifest.id) ? BUILTIN_MANIFEST_TEXT[manifest.id] : undefined;
  if (!text) return manifest;
  const { title, description, config, themes } = text(t);
  return {
    ...manifest,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(config && manifest.config
      ? {
          config: Object.fromEntries(
            Object.entries(manifest.config).map(([key, field]) => {
              const override = config[key];
              if (!override) return [key, field];
              const { options, ...rest } = override;
              return [
                key,
                {
                  ...field,
                  ...rest,
                  ...(field.type === 'select' && options
                    ? {
                        options: field.options.map((opt) =>
                          options[opt.value] ? { ...opt, label: options[opt.value]! } : opt
                        ),
                      }
                    : {}),
                },
              ];
            })
          ),
        }
      : {}),
    ...(themes && manifest.themes
      ? {
          themes: manifest.themes.map((theme) =>
            themes[theme.id] ? { ...theme, label: themes[theme.id]! } : theme
          ),
        }
      : {}),
  };
}
