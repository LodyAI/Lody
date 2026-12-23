import { MemoryBindingSchema } from './memory-provider';
import { z } from 'zod';

import {
  AcpConfigOptionValueSchema,
  ProjectRefSchema,
  SessionInputBlocksSchema,
  ACPTurnConfigSchema,
} from './message-schemas';
import { AgentRoleSnapshotSchema } from './message-author';
import type { McpServerId } from './ids';
import type { ProjectRef } from './project';
import { classifyPermissionModeFace, type AcpConfigOptionSummary } from './ai';
import { isSensitiveAcpConfigOptionId } from './acp-config-option-sensitivity';
import { isAcpFastModeConfigId } from './acp-run-config';
import { normalizeMcpServerIdSelection } from './workspace-mcp';

export const SCHEDULE_PROMPT_MAX_BYTES = 32 * 1024;
export { SCHEDULES_PROTOCOL_VERSION as SCHEDULE_PROTOCOL_VERSION } from './machine-protocol-capabilities';
export const SCHEDULE_DISPATCH_MAX_ATTEMPTS = 5;
export const SCHEDULE_DISPATCH_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/**
 * Completed one-time messages keep their definition and Registry row for a
 * quiet period, then the owner purges the document. The tombstone remains to
 * reject stale offline writes.
 */
export const SCHEDULED_MESSAGE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const SCHEDULE_MISFIRE_GRACE_MS = 2 * 60 * 1000;
export const SCHEDULE_RETRY_DELAYS_MS = [30_000, 120_000, 600_000, 1_800_000] as const;

const instant = z
  .string()
  .datetime({ offset: true })
  .transform((value) => new Date(value).toISOString());
const identifier = z
  .string()
  .min(1)
  .max(50)
  .regex(/^[a-zA-Z0-9_-]+$/);
const timestamp = z.number().int().nonnegative().max(8_640_000_000_000_000);

export const ScheduleTriggerSchema = z.discriminatedUnion('kind', [
  /** Never planned by the clock; only "Run now" creates a run. */
  z.object({ kind: z.literal('manual') }).strict(),
  z.object({ kind: z.literal('once'), at: instant }).strict(),
  z
    .object({
      kind: z.literal('interval'),
      everyMs: z.number().int().min(60_000),
      anchorAt: instant,
    })
    .strict(),
  z
    .object({
      kind: z.literal('cron'),
      expression: z.string().trim().min(1).max(256),
      timeZone: z.string().min(1).max(100),
    })
    .strict(),
]);
export type ScheduleTrigger = z.infer<typeof ScheduleTriggerSchema>;

/**
 * Where each run's prompt goes.
 *
 * - `new_session`: a fresh chat per run (the original behaviour).
 * - `own_session`: one chat that belongs to this schedule, created on the first
 *   run and reused afterwards. Its id is derived from the schedule id and an
 *   `epoch`, so "start a new chat" is just `epoch + 1` — no id to store, and a
 *   retry can never create a second chat.
 * - `existing_session`: a chat the person picked. The schedule's agent must be
 *   that chat's agent; the chat's workspace is used, so the schedule has no
 *   project of its own.
 */
export const ScheduleDestinationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('new_session') }).strict(),
  z.object({ kind: z.literal('own_session'), epoch: z.number().int().nonnegative() }).strict(),
  z.object({ kind: z.literal('existing_session'), sessionId: z.string().min(1) }).strict(),
]);
export type ScheduleDestination = z.infer<typeof ScheduleDestinationSchema>;
export const DEFAULT_SCHEDULE_DESTINATION: ScheduleDestination = { kind: 'new_session' };

export const ScheduleAgentRoleSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    revision: z.number().int().nonnegative().optional(),
    snapshot: AgentRoleSnapshotSchema.optional(),
    promptPrefix: z.string().max(32768).optional(),
  })
  .strict()
  .refine(
    (role) => role.snapshot === undefined || role.snapshot.id === role.id,
    'Agent Role snapshot id must match agentRole.id'
  )
  .refine(
    (role) =>
      role.snapshot === undefined ||
      role.revision === undefined ||
      role.snapshot.revision === role.revision,
    'Agent Role snapshot revision must match agentRole.revision'
  );
export type ScheduleAgentRole = z.infer<typeof ScheduleAgentRoleSchema>;

export const ScheduleAgentSchema = z
  .object({
    memory: MemoryBindingSchema.optional(),
    agentRole: ScheduleAgentRoleSchema.optional(),
    agentConfigId: z.string().min(1),
    modeId: z.string().min(1).optional(),
    modelId: z.string().min(1).optional(),
    configOptionValues: z
      .record(
        z
          .string()
          .min(1)
          .max(100)
          .refine(
            (key) => !isSensitiveAcpConfigOptionId(key),
            'Credentials belong in the Agent configuration'
          ),
        AcpConfigOptionValueSchema.refine(
          (value) => typeof value !== 'string' || value.length <= 1024,
          'Config option value must be at most 1024 characters'
        )
      )
      .refine((value) => Object.keys(value).length <= 50, 'Too many config options')
      .optional(),
  })
  .strict();

export type ScheduleAgentRunConfig = Pick<
  z.infer<typeof ScheduleAgentSchema>,
  'memory' | 'modeId' | 'modelId' | 'configOptionValues'
>;

/** Extract only ACP/runtime dispatch fields, never Role provenance or agentConfigId. */
export function extractScheduleAgentRunConfig(
  agent: Pick<
    z.infer<typeof ScheduleAgentSchema>,
    'memory' | 'modeId' | 'modelId' | 'configOptionValues'
  >
): ScheduleAgentRunConfig {
  return {
    ...(agent.memory ? { memory: agent.memory } : {}),
    ...(agent.modeId ? { modeId: agent.modeId } : {}),
    ...(agent.modelId ? { modelId: agent.modelId } : {}),
    ...(agent.configOptionValues ? { configOptionValues: agent.configOptionValues } : {}),
  };
}

/**
 * Resolve the effective frozen Role binding for a Schedule document or run.
 * Scheduled messages own their Role binding inside `message`; prompt-only
 * schedules own it inside `definition.agent.agentRole`.
 */
export function resolveScheduleRoleBinding(doc: {
  definition: { agent: Pick<z.infer<typeof ScheduleAgentSchema>, 'agentRole'> };
  message?: Pick<
    ScheduledMessage,
    'agentRoleId' | 'agentRoleRevision' | 'agentRoleSnapshot' | 'rolePromptPrefix'
  >;
}): ScheduleAgentRole | undefined {
  if (doc.message) {
    const id = doc.message.agentRoleId?.trim();
    if (!id || id.length > 128) return undefined;
    const snapshot =
      doc.message.agentRoleSnapshot && doc.message.agentRoleSnapshot.id === id
        ? doc.message.agentRoleSnapshot
        : undefined;
    return {
      id,
      ...(doc.message.agentRoleRevision !== undefined
        ? { revision: doc.message.agentRoleRevision }
        : {}),
      ...(snapshot ? { snapshot } : {}),
      ...(doc.message.rolePromptPrefix !== undefined
        ? { promptPrefix: doc.message.rolePromptPrefix }
        : {}),
    };
  }
  return doc.definition.agent.agentRole;
}

/**
 * Older Schedule writers stringified ACP booleans. Interpret exact boolean
 * literals for declared booleans and for absent semantic Fast ids; explicit
 * selects and all other strings retain their type.
 * This is an execution/display projection, never a persisted-definition migration:
 * the Registry fingerprint and frozen run definition must remain unchanged.
 */
export function normalizeLegacyScheduleAgent(
  agent: z.infer<typeof ScheduleAgentSchema>,
  options: readonly Pick<AcpConfigOptionSummary, 'id' | 'type'>[] = []
): z.infer<typeof ScheduleAgentSchema> {
  if (!agent.configOptionValues) return agent;
  const optionsById = new Map(options.map((option) => [option.id, option]));
  return {
    ...agent,
    configOptionValues: Object.fromEntries(
      Object.entries(agent.configOptionValues).map(([id, value]) => {
        const option = optionsById.get(id);
        const isBoolean =
          option?.type === 'boolean' || (option === undefined && isAcpFastModeConfigId(id));
        return [
          id,
          isBoolean && (value === 'true' || value === 'false') ? value === 'true' : value,
        ];
      })
    ),
  };
}

export const ScheduleDefinitionSchema = z
  .object({
    scheduleId: identifier,
    messageVersion: z.literal(1).optional(),
    title: z.string().trim().min(1).max(200),
    ownerId: z.string().min(1),
    // Pin execution to the machine that the human authorized. Moving an Agent
    // config must not silently migrate schedules to another local ledger.
    machineId: z.string().min(1),
    enabled: z.boolean(),
    activationId: identifier,
    activeFrom: timestamp,
    trigger: ScheduleTriggerSchema,
    misfirePolicy: z.object({ kind: z.enum(['skip', 'run_once']) }).strict(),
    overlapPolicy: z.enum(['skip', 'queue_one']),
    agent: ScheduleAgentSchema,
    // Optional: a schedule may be a plain chat with an Agent, with no
    // repository or working directory attached at all.
    project: ProjectRefSchema.transform((value) => value as ProjectRef).optional(),
    // Absent inherits defaults (project/workspace default for new chats, or
    // existing chat selection for chat destinations); `[]` disables all external MCPs.
    mcpServerIds: z
      .array(z.string().trim().min(1).max(128))
      .max(100)
      .transform((ids) => (normalizeMcpServerIdSelection(ids) ?? []) as McpServerId[])
      .optional(),
    destination: ScheduleDestinationSchema.default(DEFAULT_SCHEDULE_DESTINATION),
    retryPolicy: z
      .object({
        dispatchMaxAttempts: z.number().int().min(1).max(SCHEDULE_DISPATCH_MAX_ATTEMPTS),
        dispatchMaxAgeMs: z.number().int().min(1).max(SCHEDULE_DISPATCH_MAX_AGE_MS),
      })
      .strict(),
    createdAt: timestamp,
    updatedAt: timestamp,
    createdBy: z.string().min(1),
  })
  .strict();
export type ScheduleDefinition = z.infer<typeof ScheduleDefinitionSchema>;

export const ScheduleActivitySchema = z
  .object({
    id: identifier,
    kind: z.enum(['created', 'edited', 'paused', 'resumed', 'deleted', 'manual_run']),
    requesterSessionId: identifier.optional(),
    actorId: z.string().min(1),
    createdAt: timestamp,
  })
  .strict();
export type ScheduleActivity = z.infer<typeof ScheduleActivitySchema>;

/** Frozen human-authored message; absent on legacy prompt-only tasks. */
export const ScheduledMessageSchema = ACPTurnConfigSchema.pick({
  mcpServerIds: true,
  agentRoleId: true,
  agentRoleRevision: true,
  agentRoleSnapshot: true,
})
  .extend({
    inputBlocks: SessionInputBlocksSchema.min(1).refine(
      (blocks) => blocks.some((block) => block.type !== 'text' || block.text.trim().length > 0),
      'Message must contain content'
    ),
    rolePromptPrefix: z.string().max(32768).optional(),
  })
  .strict();
export type ScheduledMessage = z.infer<typeof ScheduledMessageSchema>;

/** The prompt projection of a complete message; writers and readers must agree byte for byte. */
export function scheduledMessagePrompt(message: Pick<ScheduledMessage, 'inputBlocks'>): string {
  return message.inputBlocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

export type ScheduleDocument = {
  definition: ScheduleDefinition;
  prompt: string;
  message?: ScheduledMessage;
  timeline: ScheduleActivity[];
};

export const ScheduleRegistryRowSchema = ScheduleDefinitionSchema.pick({
  scheduleId: true,
  title: true,
  ownerId: true,
  machineId: true,
  enabled: true,
  activationId: true,
  activeFrom: true,
  trigger: true,
  destination: true,
  createdAt: true,
  updatedAt: true,
}).extend({
  elevatedPermissions: z.boolean().default(false),
  scheduledMessage: z.literal(true).optional(),
  definitionFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  agentConfigId: z.string().min(1),
  agentRoleId: z.string().trim().min(1).max(128).optional(),
  agentRoleSnapshot: AgentRoleSnapshotSchema.optional(),
  projectKind: z.enum(['local', 'github', 'gitlab']).optional(),
  projectKey: z.string().min(1).optional(),
});
export type ScheduleRegistryRow = z.infer<typeof ScheduleRegistryRowSchema>;

export const ScheduleRuntimeRowSchema = z.object({
  scheduleId: identifier,
  machineId: z.string().min(1),
  activationId: identifier,
  observedDefinitionFingerprint: z.string(),
  nextScheduledAt: timestamp.optional(),
  queueState: z.enum(['due', 'waiting_for_agent', 'retrying', 'blocked']).optional(),
  blockedCode: z.string().max(100).optional(),
  messageState: z.enum(['pending', 'sent', 'cancelled', 'failed']).optional(),
  lastDispatch: z
    .object({ scheduledFor: timestamp, dispatchedAt: timestamp, sessionId: z.string() })
    .optional(),
  updatedAt: timestamp,
});
export type ScheduleRuntimeRow = z.infer<typeof ScheduleRuntimeRowSchema>;

export const ScheduleTombstoneSchema = z.object({
  deletedAt: timestamp,
  actorId: z.string().min(1),
});

export const SCHEDULE_RUN_STATES = [
  'pending',
  'claimed',
  'session_prepared',
  'retry_wait',
  'dispatched',
  'finished',
  'failed',
  'skipped',
] as const;
export type ScheduleRunState = (typeof SCHEDULE_RUN_STATES)[number];

export function validateSchedulePrompt(prompt: string): void {
  if (!prompt.trim() || new TextEncoder().encode(prompt).length > SCHEDULE_PROMPT_MAX_BYTES) {
    throw new Error('Schedule prompt must contain text and be at most 32 KiB');
  }
}

export function isWorkspaceServicePrincipalForWorkspace(
  userId: string,
  workspaceId: string
): boolean {
  return workspaceId.length > 0 && userId === `svc_ws_${workspaceId}`;
}

export function scheduleUsesElevatedPermissions(
  agent: z.infer<typeof ScheduleAgentSchema>
): boolean {
  return [agent.modeId, ...Object.values(agent.configOptionValues ?? {})].some((value) => {
    if (typeof value !== 'string') return false;
    const face = classifyPermissionModeFace(value);
    return face.kind !== 'hidden' && face.tone === 'warning';
  });
}
