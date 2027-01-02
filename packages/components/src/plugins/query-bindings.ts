import type { MutationDescriptor, ScopeTarget } from '@lody/plugin-sdk';
import type { z } from 'zod';
import { useSyncExternalStore, useState } from 'react';
import type {
  ClientHostBindings,
  MachinePluginScope,
  ReadonlyJsonValue,
} from '@lody/plugin-sdk/client';
import type { PluginQueryRegistry } from './query-registry';
import { pluginQueryTargetKey } from './identity';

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
  owner: { workspaceId: string; signal: AbortSignal }
): Pick<ClientHostBindings, 'useQuery' | 'useMutation'> & { mutate: PluginMutationCaller } {
  function check(target: Target) {
    owner.signal.throwIfAborted();
    if (target.workspaceId !== owner.workspaceId)
      throw Object.assign(Error('Target outside plugin installation'), { code: 'forbidden' });
  }
  const mutate: PluginMutationCaller = async (target, descriptor, input) => {
    check(target);
    const data = descriptor.input.parse(input);
    const output = await port.call('plugin/mutate', descriptor.id, target, data, owner.signal);
    owner.signal.throwIfAborted();
    return descriptor.output.parse(output);
  };
  return {
    useQuery(target, descriptor, input) {
      const entry = registry.query(
        descriptor.id,
        descriptor.scope,
        targetKey(target),
        input as ReadonlyJsonValue,
        async (signal) => {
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
        }
      );
      return useSyncExternalStore(entry.subscribe, entry.getSnapshot, entry.getSnapshot);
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
