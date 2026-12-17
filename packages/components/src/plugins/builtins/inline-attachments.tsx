import { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Switch } from '@lody/ui/switch';
import { Select } from '@lody/ui/select';
import {
  defineClientPlugin,
  type ComposerInlineAttachmentAtMenuMode,
  type ComposerInlineAttachmentAutoInsertMode,
  type ComposerInlineAttachmentChipDetail,
  type ComposerInlineAttachmentsPolicy,
} from '@lody/plugin-sdk/client';
import { CompactRow, CompactSection } from '../../components/settings/compact-layout';

export const INLINE_ATTACHMENTS_PREFERENCES_STORAGE_KEY = 'lody:plugin:inline-attachments:v1';

export const DEFAULT_INLINE_ATTACHMENTS_POLICY: ComposerInlineAttachmentsPolicy = Object.freeze({
  enabled: true,
  autoInsert: 'all',
  chipDetail: 'smart',
  atMenuMode: 'top-flat',
});

const AUTO_INSERT_MODES: ReadonlySet<string> = new Set<ComposerInlineAttachmentAutoInsertMode>([
  'all',
  'paste-and-drop',
  'non-empty-only',
  'manual',
]);
const CHIP_DETAILS: ReadonlySet<string> = new Set<ComposerInlineAttachmentChipDetail>([
  'smart',
  'full',
  'minimal',
]);
const AT_MENU_MODES: ReadonlySet<string> = new Set<ComposerInlineAttachmentAtMenuMode>([
  'top-flat',
  'category-only',
]);

let cachedPolicy: ComposerInlineAttachmentsPolicy | null = null;
const listeners = new Set<() => void>();

function parseStoredPolicy(raw: string | null): ComposerInlineAttachmentsPolicy {
  if (!raw) return DEFAULT_INLINE_ATTACHMENTS_POLICY;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return DEFAULT_INLINE_ATTACHMENTS_POLICY;
    return Object.freeze({
      enabled:
        typeof parsed.enabled === 'boolean'
          ? parsed.enabled
          : DEFAULT_INLINE_ATTACHMENTS_POLICY.enabled,
      autoInsert:
        typeof parsed.autoInsert === 'string' && AUTO_INSERT_MODES.has(parsed.autoInsert)
          ? (parsed.autoInsert as ComposerInlineAttachmentAutoInsertMode)
          : DEFAULT_INLINE_ATTACHMENTS_POLICY.autoInsert,
      chipDetail:
        typeof parsed.chipDetail === 'string' && CHIP_DETAILS.has(parsed.chipDetail)
          ? (parsed.chipDetail as ComposerInlineAttachmentChipDetail)
          : DEFAULT_INLINE_ATTACHMENTS_POLICY.chipDetail,
      atMenuMode:
        typeof parsed.atMenuMode === 'string' && AT_MENU_MODES.has(parsed.atMenuMode)
          ? (parsed.atMenuMode as ComposerInlineAttachmentAtMenuMode)
          : DEFAULT_INLINE_ATTACHMENTS_POLICY.atMenuMode,
    });
  } catch {
    return DEFAULT_INLINE_ATTACHMENTS_POLICY;
  }
}

export function readInlineAttachmentsPreferences(): ComposerInlineAttachmentsPolicy {
  if (cachedPolicy) return cachedPolicy;
  try {
    const raw =
      typeof localStorage !== 'undefined'
        ? localStorage.getItem(INLINE_ATTACHMENTS_PREFERENCES_STORAGE_KEY)
        : null;
    cachedPolicy = parseStoredPolicy(raw);
  } catch {
    cachedPolicy = DEFAULT_INLINE_ATTACHMENTS_POLICY;
  }
  return cachedPolicy;
}

export function writeInlineAttachmentsPreferences(
  patch: Partial<ComposerInlineAttachmentsPolicy>
): ComposerInlineAttachmentsPolicy {
  const current = readInlineAttachmentsPreferences();
  const next: ComposerInlineAttachmentsPolicy = Object.freeze({
    enabled: patch.enabled ?? current.enabled,
    autoInsert: patch.autoInsert ?? current.autoInsert,
    chipDetail: patch.chipDetail ?? current.chipDetail,
    atMenuMode: patch.atMenuMode ?? current.atMenuMode,
  });
  cachedPolicy = next;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(INLINE_ATTACHMENTS_PREFERENCES_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // Ephemeral in-memory update still applies for the active session.
  }
  listeners.forEach((listener) => listener());
  return next;
}

export function resetInlineAttachmentsPreferencesCache(): void {
  cachedPolicy = null;
  listeners.forEach((listener) => listener());
}

function subscribeInlineAttachmentsPreferences(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function InlineAttachmentsSettingsPanel() {
  const { t } = useTranslation();
  const policy = useSyncExternalStore(
    subscribeInlineAttachmentsPreferences,
    readInlineAttachmentsPreferences,
    readInlineAttachmentsPreferences
  );

  const autoInsertItems: Array<{ value: ComposerInlineAttachmentAutoInsertMode; label: string }> = [
    {
      value: 'all',
      label: t(
        'extensions.inlineAttachments.autoInsert.all',
        'Paste, drop, and + picker'
      ),
    },
    {
      value: 'paste-and-drop',
      label: t(
        'extensions.inlineAttachments.autoInsert.pasteAndDrop',
        'Paste and drop only'
      ),
    },
    {
      value: 'non-empty-only',
      label: t(
        'extensions.inlineAttachments.autoInsert.nonEmptyOnly',
        'Only when composer already has text'
      ),
    },
    {
      value: 'manual',
      label: t(
        'extensions.inlineAttachments.autoInsert.manual',
        'Manual only (@ or drag from top)'
      ),
    },
  ];

  const chipDetailItems: Array<{ value: ComposerInlineAttachmentChipDetail; label: string }> = [
    {
      value: 'smart',
      label: t(
        'extensions.inlineAttachments.chipDetail.smart',
        'Smart (size only on duplicate names)'
      ),
    },
    {
      value: 'full',
      label: t(
        'extensions.inlineAttachments.chipDetail.full',
        'Full (always show file size)'
      ),
    },
    {
      value: 'minimal',
      label: t(
        'extensions.inlineAttachments.chipDetail.minimal',
        'Minimal (thumbnail and name only)'
      ),
    },
  ];

  const atMenuItems: Array<{ value: ComposerInlineAttachmentAtMenuMode; label: string }> = [
    {
      value: 'top-flat',
      label: t(
        'extensions.inlineAttachments.atMenu.topFlat',
        'Pin draft attachments at top of @'
      ),
    },
    {
      value: 'category-only',
      label: t(
        'extensions.inlineAttachments.atMenu.categoryOnly',
        'Show as Attachments category only'
      ),
    },
  ];

  return (
    <CompactSection
      boxed
      title={t('settings.plugins.preferencesHeading', 'Preferences')}
    >
      <CompactRow
        label={t('extensions.inlineAttachments.enable', 'Enable inline attachment chips')}
      >
        <Switch
          checked={policy.enabled}
          onCheckedChange={(enabled) => {
            writeInlineAttachmentsPreferences({ enabled });
          }}
          aria-label={t('extensions.inlineAttachments.enable', 'Enable inline attachment chips')}
        />
      </CompactRow>

      {policy.enabled ? (
        <>
          <CompactRow
            label={t('extensions.inlineAttachments.autoInsertLabel', 'Auto-insert at cursor')}
          >
            <Select.Root
              items={autoInsertItems}
              value={policy.autoInsert}
              onValueChange={(next) => {
                if (!next) return;
                writeInlineAttachmentsPreferences({
                  autoInsert: next as ComposerInlineAttachmentAutoInsertMode,
                });
              }}
            >
              <Select.Trigger
                aria-label={t(
                  'extensions.inlineAttachments.autoInsertLabel',
                  'Auto-insert at cursor'
                )}
              >
                <Select.Value />
              </Select.Trigger>
              <Select.Content>
                {autoInsertItems.map((item) => (
                  <Select.Item key={item.value} value={item.value}>
                    {item.label}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          </CompactRow>

          <CompactRow
            label={t('extensions.inlineAttachments.chipDetailLabel', 'Inline chip appearance')}
          >
            <Select.Root
              items={chipDetailItems}
              value={policy.chipDetail}
              onValueChange={(next) => {
                if (!next) return;
                writeInlineAttachmentsPreferences({
                  chipDetail: next as ComposerInlineAttachmentChipDetail,
                });
              }}
            >
              <Select.Trigger
                aria-label={t(
                  'extensions.inlineAttachments.chipDetailLabel',
                  'Inline chip appearance'
                )}
              >
                <Select.Value />
              </Select.Trigger>
              <Select.Content>
                {chipDetailItems.map((item) => (
                  <Select.Item key={item.value} value={item.value}>
                    {item.label}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          </CompactRow>

          <CompactRow
            label={t('extensions.inlineAttachments.atMenuLabel', 'Recall from @ menu')}
          >
            <Select.Root
              items={atMenuItems}
              value={policy.atMenuMode}
              onValueChange={(next) => {
                if (!next) return;
                writeInlineAttachmentsPreferences({
                  atMenuMode: next as ComposerInlineAttachmentAtMenuMode,
                });
              }}
            >
              <Select.Trigger
                aria-label={t('extensions.inlineAttachments.atMenuLabel', 'Recall from @ menu')}
              >
                <Select.Value />
              </Select.Trigger>
              <Select.Content>
                {atMenuItems.map((item) => (
                  <Select.Item key={item.value} value={item.value}>
                    {item.label}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          </CompactRow>
        </>
      ) : null}
    </CompactSection>
  );
}

export default defineClientPlugin((lody) => {
  const apply = () => {
    if (lody.signal.aborted) return;
    lody.composer.inlineAttachments.configure(readInlineAttachmentsPreferences());
  };
  apply();
  const unsubscribe = subscribeInlineAttachmentsPreferences(apply);
  lody.signal.addEventListener('abort', unsubscribe, { once: true });

  lody.settings.pages.add({
    id: 'preferences',
    title: '',
    binding: 'workspace',
    Component: InlineAttachmentsSettingsPanel,
  });
});
