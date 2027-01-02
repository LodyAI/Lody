import i18next from 'i18next';
import { extractPromptPreviewFromInputBlocks, type SessionInputBlock } from '@lody/shared';
import type { ClientPluginRegistry } from '@lody/plugin-sdk/client';

import { isLeadingSlashCommandPrompt } from '../lib/leading-slash-command';

type Handler = Parameters<ClientPluginRegistry['composer']['beforeSend']>[0];

export interface PluginConfirmationOptions {
  readonly title: string;
  readonly description: string;
  readonly previewCode?: string;
  readonly confirmLabel?: string;
  readonly signal: AbortSignal;
}

export type PluginConfirmHandler = (
  options: PluginConfirmationOptions
) => boolean | Promise<boolean>;

let testConfirmHandler: PluginConfirmHandler | null = null;
const hostConfirmHandlers: PluginConfirmHandler[] = [];

export function setPluginConfirmHandlerForTests(fn: PluginConfirmHandler | null): void {
  testConfirmHandler = fn;
}

export function registerPluginConfirmHostHandler(fn: PluginConfirmHandler): () => void {
  hostConfirmHandlers.push(fn);
  return () => {
    const index = hostConfirmHandlers.lastIndexOf(fn);
    if (index !== -1) hostConfirmHandlers.splice(index, 1);
  };
}

export async function requestPluginConfirmation(
  options: PluginConfirmationOptions
): Promise<boolean> {
  if (options.signal.aborted) return false;
  const handler = testConfirmHandler ?? hostConfirmHandlers[hostConfirmHandlers.length - 1];
  if (!handler) return false;
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<boolean>((resolve) => {
    onAbort = () => resolve(false);
    options.signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(() => handler(options)), abortPromise]);
  } finally {
    if (onAbort) options.signal.removeEventListener('abort', onAbort);
  }
}

export interface RegisterComposerTransformOptions {
  readonly pluginId?: string;
  readonly priority?: number;
}

type RegisteredHook = {
  readonly signal: AbortSignal;
  readonly value: Handler;
  readonly pluginId: string;
  readonly priority: number;
  readonly seq: number;
};

export class ComposerTransformRegistry {
  private readonly hooks = new Set<RegisteredHook>();
  private owner: object | null = null;
  private nextSeq = 0;

  bindOwner(owner: object): void {
    this.owner = owner;
  }

  hasOwner(): boolean {
    return this.owner !== null;
  }

  isEmpty(): boolean {
    return this.hooks.size === 0;
  }

  register(
    signal: AbortSignal,
    value: Handler,
    onEmpty?: () => void,
    options?: RegisterComposerTransformOptions
  ): void {
    signal.throwIfAborted();
    const entry: RegisteredHook = {
      signal,
      value,
      pluginId: options?.pluginId ?? '',
      priority: options?.priority ?? 0,
      seq: this.nextSeq++,
    };
    this.hooks.add(entry);
    signal.addEventListener(
      'abort',
      () => {
        this.hooks.delete(entry);
        if (this.hooks.size === 0) onEmpty?.();
      },
      { once: true }
    );
  }

  hasTransforms(): boolean {
    for (const entry of this.hooks) {
      if (!entry.signal.aborted) return true;
    }
    return false;
  }

  async transformText(text: string, cancelled: AbortSignal): Promise<string> {
    const expires = performance.now() + 3000;
    const deadline = AbortSignal.timeout(3000);
    cancelled.throwIfAborted();
    const ordered = [...this.hooks]
      .filter((entry) => !entry.signal.aborted)
      .sort(
        (a, b) =>
          b.priority - a.priority || a.pluginId.localeCompare(b.pluginId) || a.seq - b.seq
      );
    for (const owner of ordered) {
      const signal = AbortSignal.any([cancelled, owner.signal, deadline]);
      signal.throwIfAborted();
      let rejectAbort!: () => void;
      const aborted = new Promise<never>((_, reject) => {
        rejectAbort = () => reject(signal.reason);
      });
      signal.addEventListener('abort', rejectAbort, { once: true });
      try {
        const result = await Promise.race([
          Promise.resolve().then(() => {
            signal.throwIfAborted();
            return owner.value({ text, signal });
          }),
          aborted,
        ]);
        signal.throwIfAborted();
        if (performance.now() >= expires)
          throw new DOMException('Plugin transformation timed out', 'TimeoutError');
        if (result !== undefined) {
          if (typeof result !== 'string') throw Error('Invalid plugin draft transformation');
          text = result;
        }
      } finally {
        signal.removeEventListener('abort', rejectAbort);
      }
    }
    return text;
  }

  dispose(): void {
    this.hooks.clear();
    this.owner = null;
  }
}

const registries = new Map<string, ComposerTransformRegistry>();

export function acquireWorkspaceTransformRegistry(
  workspaceId: string,
  owner: object
): ComposerTransformRegistry {
  const existing = registries.get(workspaceId);
  if (existing && !existing.hasOwner()) {
    existing.bindOwner(owner);
    return existing;
  }
  const registry = new ComposerTransformRegistry();
  registry.bindOwner(owner);
  registries.set(workspaceId, registry);
  return registry;
}

export function releaseWorkspaceTransformRegistry(
  workspaceId: string,
  registry: ComposerTransformRegistry
): void {
  if (registries.get(workspaceId) === registry) {
    registries.delete(workspaceId);
  }
  registry.dispose();
}

export function getWorkspaceTransformRegistry(workspaceId: string): ComposerTransformRegistry {
  let registry = registries.get(workspaceId);
  if (!registry) {
    registry = new ComposerTransformRegistry();
    registries.set(workspaceId, registry);
  }
  return registry;
}

export function peekWorkspaceTransformRegistry(
  workspaceId: string
): ComposerTransformRegistry | undefined {
  return registries.get(workspaceId);
}

export function registerComposerTransform(
  workspace: string,
  signal: AbortSignal,
  value: Handler,
  options?: RegisterComposerTransformOptions
): void {
  const registry = getWorkspaceTransformRegistry(workspace);
  registry.register(
    signal,
    value,
    () => {
      if (!registry.hasOwner() && registry.isEmpty() && registries.get(workspace) === registry) {
        registries.delete(workspace);
      }
    },
    options
  );
}

export function hasComposerTransforms(workspace: string): boolean {
  return peekWorkspaceTransformRegistry(workspace)?.hasTransforms() ?? false;
}

async function transformComposerText(
  workspace: string,
  text: string,
  cancelled: AbortSignal
): Promise<string> {
  cancelled.throwIfAborted();
  const registry = peekWorkspaceTransformRegistry(workspace);
  if (!registry) return text;
  return registry.transformText(text, cancelled);
}

/** Run only after mention expansion and first-turn instructions have produced the execution text. */
export async function prepareComposerText(
  workspace: string,
  effective: string,
  signal: AbortSignal,
  isCurrent: () => boolean,
  confirm: (text: string, signal?: AbortSignal) => boolean | Promise<boolean>
) {
  const text = await transformComposerText(workspace, effective, signal);
  signal.throwIfAborted();
  if (!isCurrent()) return;
  if (text === effective) return { changed: false, text: effective };
  const canonical = text.trim();
  if (canonical === effective) return { changed: false, text: effective };
  const accepted = await confirm(canonical, signal);
  signal.throwIfAborted();
  if (!isCurrent()) return;
  if (accepted) return { changed: true, text: canonical };
}

export function confirmPluginPrompt(text: string, signal?: AbortSignal): Promise<boolean> {
  const title =
    (i18next.isInitialized
      ? i18next.t('plugins.confirmModifiedPrompt.title', 'Send modified message?')
      : '') || 'Send modified message?';
  const description =
    (i18next.isInitialized
      ? i18next.t(
          'plugins.confirmModifiedPrompt.description',
          'An extension modified your message before sending. Review the final text below.'
        )
      : '') || 'An extension modified your message before sending. Review the final text below.';
  const confirmLabel =
    (i18next.isInitialized ? i18next.t('plugins.confirmModifiedPrompt.confirm', 'Send') : '') ||
    'Send';
  return requestPluginConfirmation({
    title,
    description,
    previewCode: text,
    confirmLabel,
    signal: signal ?? new AbortController().signal,
  });
}

/** Escape cancels a pending transformation without cancelling the plugin installation. */
export async function prepareInteractivePrompt(
  workspace: string,
  effective: string,
  owner: AbortSignal,
  isCurrent = () => true
) {
  owner.throwIfAborted();
  if (!hasComposerTransforms(workspace)) return { text: effective, changed: false };
  const escape = new AbortController();
  const stop = (event: KeyboardEvent) => {
    if (event.key === 'Escape') escape.abort();
  };
  const eventTarget =
    typeof window !== 'undefined' && typeof window.addEventListener === 'function'
      ? window
      : undefined;
  eventTarget?.addEventListener('keydown', stop);
  try {
    return await prepareComposerText(
      workspace,
      effective,
      AbortSignal.any([owner, escape.signal]),
      isCurrent,
      confirmPluginPrompt
    );
  } catch (error) {
    if (escape.signal.aborted && !owner.aborted) return undefined;
    throw error;
  } finally {
    eventTarget?.removeEventListener('keydown', stop);
  }
}

/** The agent configuration and Role precede the task only on a new session's first turn. */
export async function prepareFirstComposerInput(options: {
  workspace: string;
  inputBlocks: SessionInputBlock[];
  configPrompt?: string;
  rolePrompt?: string;
  signal: AbortSignal;
  isCurrent: () => boolean;
}) {
  const authored = extractPromptPreviewFromInputBlocks(options.inputBlocks);
  // An authored slash command is dispatched to the agent verbatim — it must
  // keep its leading `/` for command parsing, so instructions never precede it.
  const effective = isLeadingSlashCommandPrompt(authored)
    ? authored
    : [options.configPrompt, options.rolePrompt, authored]
        .filter((part) => part?.trim())
        .join('\n\n');
  const result = await prepareInteractivePrompt(
    options.workspace,
    effective,
    options.signal,
    options.isCurrent
  );
  if (!result) return;
  if (!result.changed) return { prompt: effective, inputBlocks: options.inputBlocks };
  const blocks = options.inputBlocks.filter((b) => b.type !== 'text') as SessionInputBlock[];
  if (result.text) blocks.push({ type: 'text', text: result.text });
  return { prompt: result.text, inputBlocks: blocks };
}
