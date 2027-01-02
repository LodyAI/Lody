import {
  defineClientPlugin,
  PluginConfigForm,
  type ComposerInlineAttachmentAtMenuMode,
  type ComposerInlineAttachmentAutoInsertMode,
  type ComposerInlineAttachmentChipDetail,
  type ComposerInlineAttachmentsPolicy,
  type MachineSettingsProps,
} from '@lody/plugin-sdk/client';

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

function InlineAttachmentsSettingsPanel({
  workspace,
}: Omit<MachineSettingsProps, 'machine'>) {
  return <PluginConfigForm scope="workspace" target={workspace} />;
}

export default defineClientPlugin((lody) => {
  const values = lody.config.get<{
    autoInsert?: string;
    chipDetail?: string;
    atMenuMode?: string;
  }>();
  const autoInsert =
    typeof values.autoInsert === 'string' && AUTO_INSERT_MODES.has(values.autoInsert)
      ? (values.autoInsert as ComposerInlineAttachmentAutoInsertMode)
      : DEFAULT_INLINE_ATTACHMENTS_POLICY.autoInsert;
  const chipDetail =
    typeof values.chipDetail === 'string' && CHIP_DETAILS.has(values.chipDetail)
      ? (values.chipDetail as ComposerInlineAttachmentChipDetail)
      : DEFAULT_INLINE_ATTACHMENTS_POLICY.chipDetail;
  const atMenuMode =
    typeof values.atMenuMode === 'string' && AT_MENU_MODES.has(values.atMenuMode)
      ? (values.atMenuMode as ComposerInlineAttachmentAtMenuMode)
      : DEFAULT_INLINE_ATTACHMENTS_POLICY.atMenuMode;

  lody.composer.inlineAttachments.configure(
    Object.freeze({
      enabled: true,
      autoInsert,
      chipDetail,
      atMenuMode,
    })
  );

  lody.settings.pages.add({
    id: 'preferences',
    title: '',
    binding: 'workspace',
    Component: InlineAttachmentsSettingsPanel,
  });
});
