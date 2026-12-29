import { useSyncExternalStore } from 'react';
import { useAtomValue } from 'jotai';
import { internalExtensionsFeatureEnabledAtom } from '../atoms/settings';
import { commands } from '../lib/commands/registry';
import type {
  ClientPluginRegistry,
  ComposerInlineAttachmentsPolicy,
} from '@lody/plugin-sdk/client';
import { pluginSafeMode } from './safe-mode';

type Command = Parameters<ClientPluginRegistry['commands']['register']>[0];
type Slash = Parameters<ClientPluginRegistry['composer']['slashCommands']['add']>[0];
import { registerComposerTransform } from './composer-before-send';
type Owned<T> = { workspace: string; signal: AbortSignal; value: T };
const slash = new Set<Owned<Slash>>();

type OwnedInlineAttachments = {
  workspace: string;
  pluginId: string;
  signal: AbortSignal;
  policy: ComposerInlineAttachmentsPolicy;
};
let inlineAttachmentsEntries: OwnedInlineAttachments[] = [];
const inlineAttachmentsListeners = new Set<() => void>();
const notifyInlineAttachments = () => inlineAttachmentsListeners.forEach((fn) => fn());
const subscribeInlineAttachments = (fn: () => void) => {
  inlineAttachmentsListeners.add(fn);
  return () => {
    inlineAttachmentsListeners.delete(fn);
  };
};
const getInlineAttachmentsSnapshot = () => inlineAttachmentsEntries;

export function composerContributions(workspace: string, pluginId: string, signal: AbortSignal) {
  function add<T>(set: Set<Owned<T>>, value: T) {
    signal.throwIfAborted();
    const entry = { workspace, signal, value };
    set.add(entry);
    signal.addEventListener('abort', () => set.delete(entry), { once: true });
  }
  const removeInlineAttachments = () => {
    const next = inlineAttachmentsEntries.filter(
      (entry) =>
        !(entry.workspace === workspace && entry.pluginId === pluginId && entry.signal === signal)
    );
    if (next.length !== inlineAttachmentsEntries.length) {
      inlineAttachmentsEntries = next;
      notifyInlineAttachments();
    }
  };
  signal.addEventListener('abort', removeInlineAttachments, { once: true });

  return {
    commands: {
      register(command: Command) {
        signal.throwIfAborted();
        const id = `plugin:${JSON.stringify([workspace, pluginId, command.id])}`;
        const shortcut = command.shortcut;
        const off = commands.register({
          id,
          title: command.title,
          category: 'Workspace',
          keybindings: shortcut && !commands.findCommandBoundTo(shortcut) ? [shortcut] : [],
          when: () => !signal.aborted && (command.when?.() ?? true),
          run: () => command.run(),
        });
        signal.addEventListener('abort', off, { once: true });
      },
    },
    slashCommands: { add: (command: Slash) => add(slash, command) },
    beforeSend: (handler: Parameters<ClientPluginRegistry['composer']['beforeSend']>[0]) =>
      registerComposerTransform(workspace, signal, handler),
    inlineAttachments: {
      configure(policy: ComposerInlineAttachmentsPolicy | null) {
        signal.throwIfAborted();
        if (pluginSafeMode()) return;
        const filtered = inlineAttachmentsEntries.filter(
          (entry) =>
            !(
              entry.workspace === workspace &&
              entry.pluginId === pluginId &&
              entry.signal === signal
            )
        );
        inlineAttachmentsEntries = policy
          ? [...filtered, { workspace, pluginId, signal, policy }]
          : filtered;
        notifyInlineAttachments();
      },
    },
  };
}
export function slashContributions(workspace: string) {
  return [...slash].filter((e) => e.workspace === workspace).map((e) => e.value);
}

export function getComposerInlineAttachmentsPolicy(
  workspace: string | null | undefined
): ComposerInlineAttachmentsPolicy | null {
  if (!workspace || pluginSafeMode()) return null;
  for (let i = inlineAttachmentsEntries.length - 1; i >= 0; i -= 1) {
    const entry = inlineAttachmentsEntries[i]!;
    if (entry.workspace === workspace && !entry.signal.aborted && entry.policy.enabled) {
      return entry.policy;
    }
  }
  return null;
}

export function useComposerInlineAttachmentsPolicy(
  workspace: string | null | undefined
): ComposerInlineAttachmentsPolicy | null {
  const internalExtensionsEnabled = useAtomValue(internalExtensionsFeatureEnabledAtom);
  const entries = useSyncExternalStore(
    subscribeInlineAttachments,
    getInlineAttachmentsSnapshot,
    getInlineAttachmentsSnapshot
  );
  if (!internalExtensionsEnabled || !workspace || pluginSafeMode()) return null;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (entry.workspace === workspace && !entry.signal.aborted && entry.policy.enabled) {
      return entry.policy;
    }
  }
  return null;
}
