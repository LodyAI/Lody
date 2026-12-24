// @vitest-environment jsdom
import {
  DEFAULT_BOT_SOUL_TONE,
  LODY_MEMORY_PROVIDER_ID,
  buildDefaultSoulMarkdown,
  type MachineId,
} from '@lody/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotAvatarPicker } from '@/components/bot/bot-form-primitives';
import { BotSettingView } from '@/components/settings/bot-setting';
import { click, mount, step, type Mounted } from '../../ui/test/dom';

vi.mock('@/hooks/use-memory-catalog', () => ({
  useMemoryRepos: () => ({ repos: [], loading: false }),
  useMemoryRepoActions: () => ({
    readFile: vi.fn(),
    writeFile: vi.fn(),
  }),
  createBotMemoryRepo: vi.fn(),
  resolveMemoryRepoTargetMachineId: vi.fn(),
}));

vi.mock('@/lib/app-platform', () => ({
  useAppCapability: () => false,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (
      key: string,
      fallback?: string | Record<string, unknown>,
      opts?: Record<string, unknown>
    ) => {
      const template = typeof fallback === 'string' ? fallback : key;
      const values = typeof fallback === 'object' ? fallback : opts;
      if (!values) return template;
      return template.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(values[k] ?? ''));
    },
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}));

let mounted: Mounted | null = null;

afterEach(async () => {
  if (mounted) {
    await mounted.unmount();
    mounted = null;
  }
  vi.clearAllMocks();
});

async function typeTextarea(textarea: HTMLTextAreaElement, value: string): Promise<void> {
  await step(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    setter?.call(textarea, value);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('BotSettingView', () => {
  it('removes the avatar reset button while keeping avatar upload and camera entry points', async () => {
    mounted = await mount(
      <BotSettingView
        hasBot
        initialName="Zelda"
        initialSoul="# Zelda\n\nCustom persona."
        initialAvatarUrl="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        initialMemoryBinding={{ providerId: LODY_MEMORY_PROVIDER_ID, memoryId: 'mem-1' }}
        memoryBinding={{ providerId: LODY_MEMORY_PROVIDER_ID, memoryId: 'mem-1' }}
        targetMachineId={'machine-1' as MachineId}
        machineName="Mac Studio"
        agentName="Pi"
        onSave={() => {}}
      />
    );

    const { container } = mounted;
    const avatarBtn = container.querySelector<HTMLButtonElement>('[data-bot-settings-avatar-btn]');
    const uploadBtn = container.querySelector<HTMLButtonElement>('[data-bot-settings-upload-btn]');
    const fileInput = container.querySelector<HTMLInputElement>('[data-bot-settings-avatar-input]');

    expect(avatarBtn).not.toBeNull();
    expect(avatarBtn?.querySelector('svg')).not.toBeNull();
    expect(uploadBtn?.textContent).toContain('Change avatar');
    expect(fileInput).not.toBeNull();
    expect(container.querySelector('[data-bot-settings-reset-avatar]')).toBeNull();

    // Only the SOUL.md reset button should exist on the page, not an avatar reset button.
    const avatarRow = avatarBtn?.closest('div')?.parentElement;
    expect(avatarRow?.textContent).not.toContain('Default');

    let filePickerClicks = 0;
    fileInput!.addEventListener('click', (event) => {
      event.preventDefault();
      filePickerClicks += 1;
    });

    await click(avatarBtn!);
    await click(uploadBtn!);
    expect(filePickerClicks).toBe(2);
  });

  it('places SOUL.md in a stacked row below its title and preserves reset and save behavior', async () => {
    const saved: Array<{ name: string; soul: string; avatarUrl: string | null }> = [];
    const initialSoul = '# Zelda\n\nCustom voice and guidelines.';
    const expectedDefaultSoul = buildDefaultSoulMarkdown({
      name: 'Zelda',
      tone: DEFAULT_BOT_SOUL_TONE,
    });

    mounted = await mount(
      <BotSettingView
        hasBot
        initialName="Zelda"
        initialSoul={initialSoul}
        initialAvatarUrl="https://example.com/avatar.png"
        initialMemoryBinding={{ providerId: LODY_MEMORY_PROVIDER_ID, memoryId: 'mem-1' }}
        memoryBinding={{ providerId: LODY_MEMORY_PROVIDER_ID, memoryId: 'mem-1' }}
        targetMachineId={'machine-1' as MachineId}
        machineName="Mac Studio"
        agentName="Pi"
        onSave={(next) => {
          saved.push(next);
        }}
      />
    );

    const { container } = mounted;
    const soulRow = container.querySelector<HTMLElement>('[data-bot-settings-soul-row]');
    const label = soulRow?.querySelector<HTMLLabelElement>('label[for="bot-settings-soul"]');
    const textarea = soulRow?.querySelector<HTMLTextAreaElement>('[data-bot-settings-soul-input]');
    const soulResetBtn = soulRow?.querySelector<HTMLButtonElement>(
      '[data-bot-settings-soul-reset]'
    );
    const saveBtn = container.querySelector<HTMLButtonElement>('[data-bot-settings-save]');

    expect(soulRow).not.toBeNull();
    expect(label?.textContent).toBe('Soul (SOUL.md)');
    expect(textarea?.id).toBe('bot-settings-soul');
    expect(textarea?.value).toBe(initialSoul);
    expect(soulResetBtn?.textContent).toContain('Reset to default');
    expect(saveBtn?.disabled).toBe(true);

    // Label appears before the textarea in DOM order within the stacked row.
    expect(
      Boolean(
        label &&
        textarea &&
        label.compareDocumentPosition(textarea) & Node.DOCUMENT_POSITION_FOLLOWING
      )
    ).toBe(true);

    // Editing SOUL.md enables Save and persists the edited text.
    const editedSoul = '# Zelda\n\nUpdated instructions.';
    await typeTextarea(textarea!, editedSoul);
    expect(saveBtn?.disabled).toBe(false);

    await click(saveBtn!);
    expect(saved).toEqual([
      {
        name: 'Zelda',
        soul: editedSoul,
        avatarUrl: 'https://example.com/avatar.png',
      },
    ]);

    // Resetting SOUL.md restores the default markdown and hides the reset button.
    await click(soulResetBtn!);
    expect(textarea?.value).toBe(expectedDefaultSoul);
    expect(container.querySelector('[data-bot-settings-soul-reset]')).toBeNull();
    expect(saveBtn?.disabled).toBe(false);

    await click(saveBtn!);
    expect(saved.at(-1)).toEqual({
      name: 'Zelda',
      soul: expectedDefaultSoul,
      avatarUrl: 'https://example.com/avatar.png',
    });
  });

  it('keeps avatar reset available in BotAvatarPicker by default for other surfaces', async () => {
    const changes: Array<string | null> = [];
    mounted = await mount(
      <BotAvatarPicker
        avatarUrl="https://example.com/avatar.png"
        alt="Bot"
        onChange={(next) => changes.push(next)}
        dataAttrs={{ reset: 'data-picker-reset' }}
      />
    );

    const resetBtn = mounted.container.querySelector<HTMLButtonElement>('[data-picker-reset]');
    expect(resetBtn).not.toBeNull();
    await click(resetBtn!);
    expect(changes).toEqual([null]);
  });
});
