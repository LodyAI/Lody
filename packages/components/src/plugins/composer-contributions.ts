import { useCallback, useSyncExternalStore } from 'react';
import { commands } from '../lib/commands/registry';
import type {
  ClientPluginRegistry,
  ComposerInlineAttachmentsPolicy,
} from '@lody/plugin-sdk/client';
import { registerComposerTransform } from './composer-before-send';
import { useWorkspaceClientPlugins } from './client-host-provider';
import { pluginCommandKey } from './identity';
import { pluginSafeMode } from './safe-mode';

type Command = Parameters<ClientPluginRegistry['commands']['register']>[0];
type Slash = Parameters<ClientPluginRegistry['composer']['slashCommands']['add']>[0];

type OwnedSlash = { signal: AbortSignal; value: Slash };
type OwnedInlineAttachments = {
  pluginId: string;
  signal: AbortSignal;
  policy: ComposerInlineAttachmentsPolicy;
};

const noSubscribe = () => () => {};

export class ComposerPluginRegistry {
  private readonly slash = new Set<OwnedSlash>();
  private readonly commandUnregisters = new Set<() => void>();
  private inlineAttachmentsEntries: readonly OwnedInlineAttachments[] = [];
  private readonly inlineAttachmentsListeners = new Set<() => void>();
  private owner: object | null = null;

  constructor(readonly workspaceId: string) {}

  bindOwner(owner: object): void {
    this.owner = owner;
  }

  hasOwner(): boolean {
    return this.owner !== null;
  }

  isEmpty(): boolean {
    return (
      this.slash.size === 0 &&
      this.commandUnregisters.size === 0 &&
      this.inlineAttachmentsEntries.length === 0 &&
      this.inlineAttachmentsListeners.size === 0
    );
  }

  private notifyInlineAttachments(): void {
    this.inlineAttachmentsListeners.forEach((fn) => fn());
  }

  subscribeInlineAttachments = (listener: () => void): (() => void) => {
    this.inlineAttachmentsListeners.add(listener);
    return () => {
      this.inlineAttachmentsListeners.delete(listener);
    };
  };

  slashContributions(): Slash[] {
    const out: Slash[] = [];
    for (const entry of this.slash) {
      if (!entry.signal.aborted) out.push(entry.value);
    }
    return out;
  }

  getInlineAttachmentsPolicy(): ComposerInlineAttachmentsPolicy | null {
    if (pluginSafeMode()) return null;
    for (let i = this.inlineAttachmentsEntries.length - 1; i >= 0; i -= 1) {
      const entry = this.inlineAttachmentsEntries[i]!;
      if (!entry.signal.aborted && entry.policy.enabled) {
        return entry.policy;
      }
    }
    return null;
  }

  contributions(pluginId: string, signal: AbortSignal, onEmpty?: () => void) {
    const removeInlineAttachments = () => {
      const next = this.inlineAttachmentsEntries.filter(
        (entry) => !(entry.pluginId === pluginId && entry.signal === signal)
      );
      if (next.length !== this.inlineAttachmentsEntries.length) {
        this.inlineAttachmentsEntries = Object.freeze(next);
        this.notifyInlineAttachments();
      }
      if (this.isEmpty()) onEmpty?.();
    };
    signal.addEventListener('abort', removeInlineAttachments, { once: true });

    return {
      commands: {
        register: (command: Command) => {
          signal.throwIfAborted();
          const id = pluginCommandKey(this.workspaceId, pluginId, command.id);
          const shortcut = command.shortcut;
          const off = commands.register({
            id,
            title: command.title,
            category: 'Workspace',
            keybindings: shortcut && !commands.findCommandBoundTo(shortcut) ? [shortcut] : [],
            when: () => !signal.aborted && (command.when?.() ?? true),
            run: () => command.run(),
          });
          const cleanup = () => {
            if (this.commandUnregisters.delete(cleanup)) {
              off();
              if (this.isEmpty()) onEmpty?.();
            }
          };
          this.commandUnregisters.add(cleanup);
          signal.addEventListener('abort', cleanup, { once: true });
        },
      },
      slashCommands: {
        add: (command: Slash) => {
          signal.throwIfAborted();
          const entry: OwnedSlash = { signal, value: command };
          this.slash.add(entry);
          signal.addEventListener(
            'abort',
            () => {
              this.slash.delete(entry);
              if (this.isEmpty()) onEmpty?.();
            },
            { once: true }
          );
        },
      },
      beforeSend: (handler: Parameters<ClientPluginRegistry['composer']['beforeSend']>[0]) =>
        registerComposerTransform(this.workspaceId, signal, handler),
      inlineAttachments: {
        configure: (policy: ComposerInlineAttachmentsPolicy | null) => {
          signal.throwIfAborted();
          if (pluginSafeMode()) return;
          const filtered = this.inlineAttachmentsEntries.filter(
            (entry) => !(entry.pluginId === pluginId && entry.signal === signal)
          );
          this.inlineAttachmentsEntries = Object.freeze(
            policy ? [...filtered, { pluginId, signal, policy }] : filtered
          );
          this.notifyInlineAttachments();
        },
      },
    };
  }

  dispose(): void {
    const hadInline = this.inlineAttachmentsEntries.length > 0;
    this.slash.clear();
    for (const cleanup of [...this.commandUnregisters]) cleanup();
    this.commandUnregisters.clear();
    this.inlineAttachmentsEntries = [];
    this.owner = null;
    if (hadInline) this.notifyInlineAttachments();
    this.inlineAttachmentsListeners.clear();
  }
}

const registries = new Map<string, ComposerPluginRegistry>();

function evictComposerIfIdle(workspaceId: string, registry: ComposerPluginRegistry): void {
  if (!registry.hasOwner() && registry.isEmpty() && registries.get(workspaceId) === registry) {
    registries.delete(workspaceId);
  }
}

export function acquireWorkspaceComposerRegistry(
  workspaceId: string,
  owner: object
): ComposerPluginRegistry {
  const existing = registries.get(workspaceId);
  if (existing && !existing.hasOwner()) {
    existing.bindOwner(owner);
    return existing;
  }
  const registry = new ComposerPluginRegistry(workspaceId);
  registry.bindOwner(owner);
  registries.set(workspaceId, registry);
  return registry;
}

export function releaseWorkspaceComposerRegistry(
  workspaceId: string,
  registry: ComposerPluginRegistry
): void {
  if (registries.get(workspaceId) === registry) {
    registries.delete(workspaceId);
  }
  registry.dispose();
}

export function getWorkspaceComposerRegistry(workspaceId: string): ComposerPluginRegistry {
  let registry = registries.get(workspaceId);
  if (!registry) {
    registry = new ComposerPluginRegistry(workspaceId);
    registries.set(workspaceId, registry);
  }
  return registry;
}

export function peekWorkspaceComposerRegistry(
  workspaceId: string
): ComposerPluginRegistry | undefined {
  return registries.get(workspaceId);
}

export function composerContributions(workspace: string, pluginId: string, signal: AbortSignal) {
  const registry = getWorkspaceComposerRegistry(workspace);
  return registry.contributions(pluginId, signal, () => evictComposerIfIdle(workspace, registry));
}

export function slashContributions(workspace: string): Slash[] {
  return peekWorkspaceComposerRegistry(workspace)?.slashContributions() ?? [];
}

export function getComposerInlineAttachmentsPolicy(
  workspace: string | null | undefined
): ComposerInlineAttachmentsPolicy | null {
  if (!workspace || pluginSafeMode()) return null;
  return peekWorkspaceComposerRegistry(workspace)?.getInlineAttachmentsPolicy() ?? null;
}

export function useComposerInlineAttachmentsPolicy(
  workspace: string | null | undefined
): ComposerInlineAttachmentsPolicy | null {
  const owner = useWorkspaceClientPlugins();
  const registry =
    owner && workspace && owner.workspaceId === workspace ? owner.store.composer : null;
  const subscribe = useCallback(
    (listener: () => void) =>
      registry ? registry.subscribeInlineAttachments(listener) : noSubscribe(),
    [registry]
  );
  const read = useCallback(
    () => (registry && !pluginSafeMode() ? registry.getInlineAttachmentsPolicy() : null),
    [registry]
  );
  return useSyncExternalStore(subscribe, read, read);
}
