import { z } from 'zod';
import type { InternalMachineInput } from '@lody/shared/plugins/internal-machine-contract';
import { internalExtensions } from './internal';
import type { MachineHostCall } from './machine-host-port';
export function makeInternalMachineRuntime(
  pluginId: string,
  workspaceId: string,
  machineId: string,
  config: Record<string, unknown>,
  dataDir: string,
  execute: (
    contextId: string,
    op: MachineHostCall['op'],
    payload: MachineHostCall['payload'],
    signal: AbortSignal
  ) => Promise<unknown>,
  invalidate: () => void
) {
  const definition = internalExtensions.get(pluginId);
  if (!definition) throw new Error('Unknown internal extension');
  type Kind = Extract<InternalMachineInput, { type: 'invoke' }>['kind'];
  type Descriptor = {
    id: string;
    description?: string;
    scope?: 'project' | 'session' | 'machine';
    metadataSchema?: z.ZodType;
    input?: z.ZodType;
    output?: z.ZodType;
  };
  type Handler = (context: unknown, input: unknown) => unknown;
  const handlers = new Map<string, { descriptor: Descriptor; kind: Kind; handler: Handler }>();
  const resumeEvents = new Set<string>();
  const events = new Map<string, Handler[]>();
  let service: Handler | undefined, upgrade: Handler | undefined, uninstall: Handler | undefined;
  let start: Handler | undefined, cleanup: (() => unknown) | undefined;
  const life = new AbortController();
  const machineTarget = z.strictObject({
    workspaceId: z.literal(workspaceId),
    machineId: z.literal(machineId),
  });
  const targetSchemas = {
    machine: machineTarget,
    project: machineTarget.extend({ projectId: z.string().min(1) }),
    session: machineTarget.extend({
      sessionId: z.string().min(1),
      projectId: z.string().min(1).optional(),
    }),
  };
  class ValidationFailure extends Error {}
  function parse(schema: z.ZodType, data: unknown) {
    const result = schema.safeParse(data);
    if (!result.success) throw new ValidationFailure();
    return result.data;
  }
  const register = (kind: Kind) => (descriptor: Descriptor, handler: Handler) => {
    const key = `${kind}:${descriptor.id}`;
    if (
      typeof descriptor.input?.safeParse !== 'function' ||
      typeof descriptor.output?.safeParse !== 'function'
    )
      throw new Error('Missing plugin handler schema');
    if (handlers.has(key)) throw new Error('Duplicate plugin handler');
    handlers.set(key, { kind, descriptor, handler });
  };
  const registry = {
    query: register('query'),
    mutation: register('mutation'),
    tool: register('tool'),
    service(handler: Handler) {
      service = handler;
    },
    onUpgrade(handler: Handler) {
      upgrade = handler;
    },
    onUninstall(handler: Handler) {
      uninstall = handler;
    },
    onStart(handler: Handler) {
      start = handler;
    },
    events: {
      on(type: string, handler: Handler, options?: { resumeFromCursor?: boolean }) {
        if (events.has(type) && resumeEvents.has(type) !== !!options?.resumeFromCursor)
          throw Error('Conflicting event resume policy');
        if (options?.resumeFromCursor) resumeEvents.add(type);
        const listeners = events.get(type) ?? [];
        listeners.push(handler);
        events.set(type, listeners);
      },
    },
    attachmentSource(d: Descriptor, h: { search: Handler; resolve: Handler }) {
      register('attachment-search')(
        {
          ...d,
          input: z.string(),
          output: z.array(
            z.strictObject({
              id: z.string(),
              title: z.string(),
              subtitle: z.string().optional(),
              url: z.string().optional(),
            })
          ),
        },
        h.search
      );
      register('attachment-resolve')(
        {
          ...d,
          input: z.string(),
          output: z.strictObject({
            title: z.string(),
            markdown: z.string(),
            url: z.string().optional(),
            metadata: (d.metadataSchema ?? z.json()).optional(),
          }),
        },
        h.resolve
      );
    },
  };
  function freezeSnapshot(value: unknown): unknown {
    if (value !== null && typeof value === 'object') {
      for (const child of Object.values(value)) freezeSnapshot(child);
      Object.freeze(value);
    }
    return value;
  }
  const context = (contextId: string, signal: AbortSignal) => {
    const call = (
      op: MachineHostCall['op'],
      target: unknown,
      input?: unknown,
      descriptorId?: string
    ) =>
      execute(
        contextId,
        op,
        {
          target: z.json().parse(target),
          ...(input !== undefined ? { input: z.json().parse(input) } : {}),
          ...(descriptorId ? { descriptorId } : {}),
        },
        signal
      );
    return {
      workspace: { workspaceId },
      machine: { workspaceId, machineId },
      config,
      dataDir,
      storage: {
        get: async (key: string) => ((await call('storage.get', key)) as { value?: unknown }).value,
        set: async (key: string, value: unknown) => {
          await call('storage.set', key, { value });
        },
        delete: async (key: string) => {
          await call('storage.delete', key);
        },
        update: (key: string, expected: unknown, value: unknown) =>
          call('storage.update', key, {
            ...(expected !== undefined ? { expected } : {}),
            ...(value !== undefined ? { value } : {}),
          }),
      },
      signal,
      lody: {
        read: (target: unknown, d: { id: string }, input?: unknown) =>
          call('lody.read', target, input, d.id),
        execute: (target: unknown, d: { id: string }, input?: unknown) =>
          call('lody.execute', target, input, d.id),
        unstable: {
          readSnapshot: (target: unknown) =>
            call('lody.unstable.readSnapshot', target).then(freezeSnapshot),
        },
        sessions: {
          create: (t: unknown, i: unknown) => call('lody.execute', t, i, 'sessionCreate'),
          send: (t: unknown, i: unknown) => call('lody.execute', t, i, 'sessionSend'),
          respondInteraction: (t: unknown, i: unknown) =>
            call('lody.execute', t, i, 'sessionRespondInteraction'),
          requestStop: (t: unknown) => call('lody.execute', t, undefined, 'sessionStop'),
          requestArchive: (t: unknown) => call('lody.execute', t, undefined, 'sessionArchive'),
        },
      },
      invalidate(d: Descriptor, target: unknown) {
        invalidate();
      },
    };
  };
  cleanup =
    definition.machine.register(
      registry as unknown as Parameters<typeof definition.machine.register>[0]
    ) || undefined;
  return {
    abort: () => life.abort(),
    registrations: [...handlers.values()]
      .map(({ kind, descriptor }) => `${kind}: ${descriptor.id}`)
      .concat([...events.keys()].map((type) => `event: ${type}`)),
    subscriptions: [...events.keys()],
    resumeEvents: [...resumeEvents],
    tools: [...handlers.values()]
      .filter((h) => h.kind === 'tool')
      .map((h) => ({
        name: `plugin__${pluginId}__${h.descriptor.id}`,
        description: h.descriptor.description ?? h.descriptor.id,
        inputSchema: z.toJSONSchema(h.descriptor.input!, { io: 'input', unrepresentable: 'any' }),
      })),
    async start(id: string, previousVersion?: string) {
      const ctx = context(id, life.signal);
      if (previousVersion)
        await upgrade?.(ctx, {
          fromVersion: previousVersion,
          toVersion: definition.manifest.version,
        });
      await start?.(ctx, undefined);
    },
    service: service
      ? (id: string) => Promise.resolve(service!(context(id, life.signal), undefined))
      : undefined,
    async close(id?: string) {
      life.abort();
      if (id && uninstall) {
        await uninstall(context(id, AbortSignal.timeout(10000)), undefined);
        uninstall = undefined;
      }
      await cleanup?.();
      cleanup = undefined;
    },
    async event(
      id: string,
      frame: Extract<InternalMachineInput, { type: 'event' }>,
      signal: AbortSignal
    ) {
      await Promise.all(
        (events.get(frame.eventType) ?? []).map((handler) =>
          handler(
            {
              ...context(id, signal),
              eventType: frame.eventType,
              ...(frame.payload &&
              typeof frame.payload === 'object' &&
              !Array.isArray(frame.payload)
                ? { session: frame.payload.session, project: frame.payload.project }
                : {}),
            },
            frame.payload
          )
        )
      );
    },
    async invoke(
      id: string,
      frame: Extract<InternalMachineInput, { type: 'invoke' }>,
      signal: AbortSignal
    ) {
      const h = handlers.get(`${frame.kind}:${frame.descriptorId}`);
      if (!h || (h.descriptor.scope ?? 'session') !== frame.scope) throw new ValidationFailure();
      parse(targetSchemas[frame.scope], frame.target);
      const result = await h.handler(
        {
          ...context(id, signal),
          config: { ...config, ...frame.projectConfig },
          target: frame.target,
          session: frame.scope === 'session' ? frame.target : undefined,
          toolCallId: id,
        },
        parse(h.descriptor.input!, frame.input)
      );
      return parse(z.json(), parse(h.descriptor.output!, result) ?? null);
    },
  };
}
