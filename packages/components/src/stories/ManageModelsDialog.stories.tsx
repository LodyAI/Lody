import type { Meta, StoryObj } from '@storybook/react';
import { useState } from 'react';
import { ManageModelsDialog } from '@/components/harness/manage-models-dialog';
import { SorbetComposerModelList } from '@/components/sessions/sorbet-composer-model-list';
import type {
  CustomProvider,
  EndpointModel,
  EndpointModelSelection,
} from '@/components/harness/store';
import { Menu } from '@/ui/menu';
import { SettingsStoryProviders } from './settings-story-shell';

const MAGPIE_DISCOVERED: EndpointModel[] = [
  { id: 'minimax-m4', name: 'minimax-m4', ownedBy: 'routing-group' },
  { id: 'glm-5.4', name: 'glm-5.4', ownedBy: 'routing-group' },
  { id: 'gpt-6.3-astra', name: 'gpt-6.3-astra', ownedBy: 'routing-group' },
  { id: 'claude-opus-5-6', name: 'claude-opus-5-6', ownedBy: 'routing-group' },
  { id: 'anthropic/claude-opus-5.5', name: 'Claude Opus 5.5', ownedBy: 'anthropic' },
  { id: 'anthropic/claude-sonnet-4-6', name: 'Claude Sonnet 4.6', ownedBy: 'anthropic' },
  { id: 'anthropic/claude-haiku-4-5', name: 'Claude Haiku 4.5', ownedBy: 'anthropic' },
  { id: 'openai/gpt-6.2-astra', name: 'GPT-6.2 Astra', ownedBy: 'openai' },
  { id: 'openai/gpt-5.4-codex', name: 'GPT-5.4 Codex', ownedBy: 'openai' },
  { id: 'openai/o4-mini', name: 'o4-mini', ownedBy: 'openai' },
  { id: 'google/gemini-4-neon', name: 'Gemini 4 Neon', ownedBy: 'google' },
  { id: 'google/gemini-3-pro', name: 'Gemini 3 Pro', ownedBy: 'google' },
  { id: 'deepseek/deepseek-v4.1-flash', ownedBy: 'deepseek' },
  { id: 'deepseek/deepseek-v4-reasoner', ownedBy: 'deepseek' },
  { id: 'deepseek/deepseek-r1', ownedBy: 'deepseek' },
  { id: 'zhipu/glm-5.3', ownedBy: 'zhipu' },
  { id: 'qwen/qwen3-coder-plus', ownedBy: 'qwen' },
  { id: 'qwen/qwen3-max', ownedBy: 'qwen' },
  { id: 'moonshot/kimi-k2.5', ownedBy: 'moonshot' },
  { id: 'xai/grok-4', ownedBy: 'xai' },
  { id: 'tencent/hy4-flash' },
  { id: 'muse-ember-1.1', ownedBy: 'custom' },
  { id: 'subq-savant-1.4', ownedBy: 'custom' },
];

function Demo({ initialMode = 'selected' }: { initialMode?: EndpointModelSelection }) {
  const [open, setOpen] = useState(true);
  const [provider, setProvider] = useState<CustomProvider>({
    id: 'local-magpie-1',
    name: 'Magpie',
    protocol: 'openai-responses',
    baseUrl: 'http://127.0.0.1:3425/v1',
    authMode: 'optional',
    kind: 'local',
    presetId: 'magpie',
    modelSelection: initialMode,
    models:
      initialMode === 'selected'
        ? [
            { id: 'claude-opus-5-6', name: 'Claude Opus 5.6', ownedBy: 'anthropic' },
            { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', ownedBy: 'openai' },
            { id: 'gemini-4-neon', name: 'Gemini 4 Neon', ownedBy: 'google' },
            { id: 'deepseek-v4.1-flash', ownedBy: 'deepseek' },
            { id: 'my-internal-preview-model' },
          ]
        : [],
    discoveredModels: MAGPIE_DISCOVERED,
  });

  return (
    <SettingsStoryProviders>
      <div style={{ padding: 24 }}>
        <button type="button" onClick={() => setOpen(true)}>
          Open Manage Models
        </button>
        <ManageModelsDialog
          open={open}
          onOpenChange={setOpen}
          custom={provider}
          fallbackDiscovered={MAGPIE_DISCOVERED}
          refreshing={false}
          onRefresh={async () => {}}
          onSave={async ({ modelSelection, models }) => {
            setProvider((prev) => ({ ...prev, modelSelection, models }));
          }}
        />
      </div>
    </SettingsStoryProviders>
  );
}

const meta = {
  title: 'Settings/ManageModelsDialog',
  component: Demo,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof Demo>;

export default meta;
type Story = StoryObj<typeof meta>;

export const MagpieSelected: Story = { args: { initialMode: 'selected' } };
export const MagpieAll: Story = { args: { initialMode: 'all' } };

const COMPOSER_SORBET_OPTIONS = [
  { value: 'anthropic/claude-opus-4-6', label: 'Claude Opus 4.6', description: 'Anthropic' },
  { value: 'anthropic/claude-sonnet-4-6', label: 'Claude Sonnet 4.6', description: 'Anthropic' },
  { value: 'local-magpie-1/minimax-m4', label: 'minimax-m4', description: 'Magpie' },
  { value: 'local-magpie-1/glm-5.4', label: 'glm-5.4', description: 'Magpie' },
  { value: 'local-magpie-1/gpt-6.3-astra', label: 'GPT-6.3 Astra', description: 'Magpie' },
  { value: 'local-magpie-1/claude-opus-5-6', label: 'Claude Opus 5.6', description: 'Magpie' },
  {
    value: 'local-magpie-1/openai%2Fgpt-6.2-astra',
    label: 'GPT-6.2 Astra',
    description: 'Magpie',
  },
  {
    value: 'local-magpie-1/google%2Fgemini-4-neon',
    label: 'Gemini 4 Neon',
    description: 'Magpie',
  },
  {
    value: 'local-magpie-1/deepseek%2Fdeepseek-v4.1-flash',
    label: 'deepseek-v4.1-flash',
    description: 'Magpie',
  },
  {
    value: 'first-gateway/qwen3-coder-plus',
    label: 'Qwen 3 Coder Plus',
    description: 'Team AI Gateway',
  },
];

function SorbetComposerPreview() {
  const [selected, setSelected] = useState('local-magpie-1/gpt-6.3-astra');
  return (
    <SettingsStoryProviders>
      <div style={{ padding: 48, display: 'flex', justifyContent: 'center' }}>
        <Menu.Root open>
          <Menu.Trigger render={<button type="button">模型</button>} />
          <Menu.Content minWidth="320px" maxWidth="368px" side="bottom" align="start">
            <SorbetComposerModelList
              options={COMPOSER_SORBET_OPTIONS}
              selectedValue={selected}
              onSelect={setSelected}
              searchPlaceholder="搜索模型"
              emptyText="没有匹配的模型"
            />
          </Menu.Content>
        </Menu.Root>
      </div>
    </SettingsStoryProviders>
  );
}

export const SorbetComposerPicker: Story = {
  render: () => <SorbetComposerPreview />,
};
