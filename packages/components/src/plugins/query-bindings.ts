import type { QueryClient } from '@tanstack/react-query';
import type { MutationDescriptor, ScopeTarget } from '@lody/plugin-sdk';
import type { z } from 'zod';
import { useState } from 'react';
import type {
  ClientHostBindings,
  MachinePluginScope,
  ReadonlyJsonValue,
} from '@lody/plugin-sdk/client';
import { createLodyQueryClient } from '../lib/query-client';
import {
  invalidatePluginMachineRpc,
  invalidatePluginQueriesForPlugin,
  removePluginQueriesForInstallation,
  usePluginRpcQuery,
} from '../queries/plugins';
import { canonicalJsonKey, pluginQueryTargetKey } from './identity';
import type { PluginQueryRegistry } from './query-registry';

type Target = ScopeTarget<MachinePluginScope>;

/**
 * The imperative form of {@link ClientHostBindings.useMutation}: event handlers and
 * background plugin work are not render contexts, so they cannot call a hook.
 */
export type PluginMutationCaller = <
  S extends MachinePluginScope,
  TInput extends z.ZodType,
  TOutput extends z.ZodType,
>(
  target: ScopeTarget<S>,
  mutation: MutationDescriptor<S, TInput, TOutput>,
  input: z.input<TInput>
) => Promise<z.infer<TOutput>>;

export interface PluginCallPort {
  call(
    method:
      | 'plugin/query'
      | 'plugin/mutate'
      | 'plugin/attachment-search'
      | 'plugin/attachment-resolve',
    descriptorId: string,
    target: Target,
    input: unknown,
    signal: AbortSignal
  ): Promise<unknown>;
}

function targetKey(target: Target) {
  return pluginQueryTargetKey({
    workspaceId: target.workspaceId,
    machineId: target.machineId,
    sessionId: 'sessionId' in target ? target.sessionId : undefined,
    projectId: 'projectId' in target ? target.projectId : undefined,
  });
}

export function createPluginQueryBindings(
  registry: PluginQueryRegistry,
  port: PluginCallPort,
  owner: {
    workspaceId: string;
    signal: AbortSignal;
    pluginId?: string;
    sourceKey?: string;
    originMachineId?: string;
    getQueryClient?: () => QueryClient;
  }
): Pick<ClientHostBindings, 'useQuery' | 'useMutation'> & { mutate: PluginMutationCaller } {
  const pluginId = owner.pluginId ?? 'plugin';
  const scopedMachineId =
    owner.sourceKey && owner.sourceKey !== 'workspace' ? owner.originMachineId : undefined;
  let localFallbackClient: QueryClient | null = null;

  const resolveClient = (): QueryClient => {
    if (owner.getQueryClient) return owner.getQueryClient();
    localFallbackClient ??= createLodyQueryClient({ gcTime: Infinity });
    return localFallbackClient;
  };

  registry.onInvalidate(() => {
    if (owner.signal.aborted) return;
    invalidatePluginQueriesForPlugin(
      resolveClient(),
      owner.workspaceId,
      pluginId,
      scopedMachineId
    );
  });

  owner.signal.addEventListener(
    'abort',
    () => {
      if (owner.getQueryClient) {
        removePluginQueriesForInstallation(
          owner.getQueryClient(),
          owner.workspaceId,
          pluginId,
          scopedMachineId
        );
      }
      if (localFallbackClient) {
        localFallbackClient.clear();
        localFallbackClient = null;
      }
    },
    { once: true }
  );

  function check(target: Target) {
    owner.signal.throwIfAborted();
    if (target.workspaceId !== owner.workspaceId)
      throw Object.assign(Error('Target outside plugin installation'), { code: 'forbidden' });
  }

  const mutate: PluginMutationCaller = async (target, descriptor, input) => {
    check(target);
    const data = descriptor.input.parse(input);
    try {
      const output = await port.call('plugin/mutate', descriptor.id, target, data, owner.signal);
      owner.signal.throwIfAborted();
      return descriptor.output.parse(output);
    } finally {
      if (!owner.signal.aborted) {
        invalidatePluginMachineRpc(resolveClient(), owner.workspaceId, target.machineId);
        registry.invalidateAll();
      }
    }
  };

  return {
    useQuery(target, descriptor, input) {
      const tKey = targetKey(target);
      const inputKey = canonicalJsonKey(input as ReadonlyJsonValue);
      return usePluginRpcQuery({
        fallbackQueryClient: resolveClient(),
        workspaceId: owner.workspaceId,
        pluginId,
        signal: owner.signal,
        target,
        descriptorId: descriptor.id,
        scope: descriptor.scope,
        targetKey: tKey,
        canonicalInputKey: inputKey,
        fetchFn: async (signal) => {
          check(target);
          const output = await port.call(
            'plugin/query',
            descriptor.id,
            target,
            descriptor.input.parse(input),
            signal
          );
          signal.throwIfAborted();
          return descriptor.output.parse(output);
        },
      });
    },
    useMutation(target, descriptor) {
      const [count, setCount] = useState(0);
      return {
        pending: count > 0,
        mutate: async (input) => {
          setCount((n) => n + 1);
          try {
            return await mutate(target, descriptor, input);
          } finally {
            setCount((n) => n - 1);
          }
        },
      };
    },
    mutate,
  };
}
