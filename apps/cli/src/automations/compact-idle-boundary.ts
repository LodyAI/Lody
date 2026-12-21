import {
  AgentConfigCliTypeSchema,
  AgentRoleSnapshotSchema,
  MemoryBindingSchema,
  normalizeMcpServerIdSelection,
  type SessionMeta,
  type SessionTurnInputConfig,
} from '@lody/shared';
import { z } from 'zod';

const compactIdleInputConfigSchema = z
  .object({
    modelId: z
      .string()
      .transform((value) => value.trim() || undefined)
      .optional(),
    modeId: z
      .string()
      .transform((value) => value.trim() || undefined)
      .optional(),
    agentRoleId: z
      .string()
      .transform((value) => value.trim() || undefined)
      .nullable()
      .optional(),
    agentRoleRevision: z.number().int().nonnegative().optional(),
    agentRoleSnapshot: AgentRoleSnapshotSchema.optional(),
    memory: MemoryBindingSchema.optional(),
    mcpServerIds: z.array(z.string()).transform(normalizeMcpServerIdSelection).optional(),
    configOptionValues: z
      .record(z.string(), z.union([z.string(), z.boolean()]))
      .transform((values) =>
        Object.fromEntries(Object.entries(values).filter(([key]) => key !== '$cid'))
      )
      .optional(),
  })
  .strict();

export const CompactIdleBoundarySchema = z
  .object({
    version: z.literal(1),
    assistantTurnId: z.string().min(1),
    inputConfig: compactIdleInputConfigSchema,
    runtime: z
      .object({
        cliType: AgentConfigCliTypeSchema,
        agentType: z.string().trim().min(1),
        agentConfigId: z.string().trim().min(1).optional(),
      })
      .strict(),
    inputPointers: z
      .object({
        latestUserMsgId: z.string().min(1).nullable(),
        lastHandledUserMsgId: z.string().min(1).nullable(),
      })
      .strict(),
  })
  .strict();

export type CompactIdleBoundary = z.infer<typeof CompactIdleBoundarySchema>;
export type CompactIdleRuntime = CompactIdleBoundary['runtime'];
export type CompactIdleInputPointers = CompactIdleBoundary['inputPointers'];
export type CompactBoundaryPointerState = 'source-current' | 'self-queued' | 'changed';

const own = (value: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

/** Freeze only execution selections needed by `/compact`; never prompt or provenance fields. */
export function projectCompactIdleInputConfig(
  source: SessionTurnInputConfig
): CompactIdleBoundary['inputConfig'] | undefined {
  const candidate: Record<string, unknown> = {};
  for (const key of [
    'modelId',
    'modeId',
    'agentRoleId',
    'agentRoleRevision',
    'agentRoleSnapshot',
    'memory',
    'mcpServerIds',
    'configOptionValues',
  ] as const) {
    if (own(source, key) && source[key] !== undefined) candidate[key] = source[key];
  }
  const parsed = compactIdleInputConfigSchema.safeParse(candidate);
  if (!parsed.success) return undefined;
  const projected = parsed.data;
  const snapshot = projected.agentRoleSnapshot;
  if (
    snapshot &&
    (projected.agentRoleId !== snapshot.id || projected.agentRoleRevision !== snapshot.revision)
  ) {
    const { agentRoleSnapshot: _inconsistent, ...withoutSnapshot } = projected;
    return withoutSnapshot;
  }
  return projected;
}

export function makeCompactIdleBoundary(args: {
  assistantTurnId: string;
  inputConfig: SessionTurnInputConfig;
  runtime: CompactIdleRuntime;
  inputPointers: CompactIdleInputPointers;
}): CompactIdleBoundary | undefined {
  const inputConfig = projectCompactIdleInputConfig(args.inputConfig);
  if (!inputConfig) return undefined;
  const parsed = CompactIdleBoundarySchema.safeParse({
    version: 1,
    assistantTurnId: args.assistantTurnId,
    inputConfig,
    runtime: args.runtime,
    inputPointers: args.inputPointers,
  });
  return parsed.success ? parsed.data : undefined;
}

export function compactBoundaryPointerState(
  boundary: CompactIdleBoundary,
  meta: Pick<SessionMeta, 'latestUserMsgId' | 'lastHandledUserMsgId'>,
  receiptTurnId: string
): CompactBoundaryPointerState {
  const latest = meta.latestUserMsgId ?? null;
  const handled = meta.lastHandledUserMsgId ?? null;
  if (
    latest === boundary.inputPointers.latestUserMsgId &&
    handled === boundary.inputPointers.lastHandledUserMsgId
  )
    return 'source-current';
  if (latest === receiptTurnId && handled === boundary.inputPointers.lastHandledUserMsgId)
    return 'self-queued';
  return 'changed';
}

export function compactBoundaryRuntimeMatches(
  boundary: CompactIdleBoundary,
  meta: Pick<SessionMeta, 'cliType' | 'agentType' | 'agentConfigId'>
): boolean {
  return (
    boundary.runtime.cliType === meta.cliType &&
    boundary.runtime.agentType === meta.agentType &&
    (boundary.runtime.agentConfigId ?? null) === (meta.agentConfigId ?? null)
  );
}
