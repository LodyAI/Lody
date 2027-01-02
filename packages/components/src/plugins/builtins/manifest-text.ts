import type { TFunction } from 'i18next';
import type { ClientCatalogInstallation } from '../client-host-provider';

/** The digest the built-in catalog gives each entry it creates. */
export const builtinDigest = (pluginId: string) => `builtin:${pluginId}:1`;

/** True when a catalog digest belongs to a compiled workspace built-in rather than a daemon installation. */
export const isBuiltinClientDigest = (digest: string | undefined): boolean =>
  Boolean(digest?.startsWith('builtin:'));

type BuiltinManifest = ClientCatalogInstallation['dev']['manifest'];

type BuiltinManifestText = {
  readonly title?: string;
  readonly config?: Readonly<Record<string, { label: string; description?: string }>>;
  readonly themes?: Readonly<Record<string, string>>;
};

/**
 * Built-in manifests are declared in English like any plugin's; this is their
 * text in the product language. Product names (Aqua, Pulse) stay as written.
 */
const BUILTIN_MANIFEST_TEXT: Readonly<Record<string, (t: TFunction) => BuiltinManifestText>> = {
  instabox: (t) => ({
    title: t('extensions.instabox.title', 'InstaBox sandboxes'),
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
  worktrees: (t) => ({ title: t('extensions.worktrees.title', 'Worktrees') }),
  'inline-attachments': (t) => ({
    title: t('extensions.inlineAttachments.title', 'Inline Attachments'),
  }),
  aqua: (t) => ({ themes: { classic: t('extensions.aqua.themeClassic', 'Aqua Classic') } }),
  'feedback-triage': (t) => ({
    title: t('extensions.feedbackTriage.title', 'Feedback Triage'),
  }),
};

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
  const { title, config, themes } = text(t);
  return {
    ...manifest,
    ...(title ? { title } : {}),
    ...(config && manifest.config
      ? {
          config: Object.fromEntries(
            Object.entries(manifest.config).map(([key, field]) => [
              key,
              config[key] ? { ...field, ...config[key] } : field,
            ])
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
