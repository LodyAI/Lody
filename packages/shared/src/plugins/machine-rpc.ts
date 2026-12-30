import { AgentRoleSnapshotSchema } from '../message-author';
import { MemoryBindingSchema } from '../memory-provider';
import { z } from 'zod';
import { descriptorIdSchema, pluginIdSchema, pluginManifestSchema } from './manifest-schema';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const configValues = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));
const lifecycleControlParams = z.strictObject({
  pluginId: pluginIdSchema,
  action: z.enum(['inspect', 'configure-many', 'enable', 'disable', 'reload']),
  changes: configValues.optional(),
  projectId: z.string().min(1).max(256).optional(),
  clientDigest: digest.optional(),
});
export const pluginLifecyclePhaseSchema = z.enum([
  'disabled',
  'pending_configuration',
  'starting',
  'running',
  'draining',
  'closing',
  'start_failed',
  'cleanup_failed',
  'faulted',
]);
export type PluginLifecyclePhase = z.infer<typeof pluginLifecyclePhaseSchema>;

export const pluginErrorStageSchema = z.enum([
  'configuration',
  'workflow',
  'start',
  'service',
  'event',
  'invoke',
  'cleanup',
  'catalog',
]);
export type PluginErrorStage = z.infer<typeof pluginErrorStageSchema>;

export const pluginLastErrorSchema = z.strictObject({
  stage: pluginErrorStageSchema,
  message: z.string().max(1024),
  code: z.string().max(128).optional(),
  at: z.string().max(64),
});
export type PluginLastError = z.infer<typeof pluginLastErrorSchema>;

export const pluginRestartBlockerCodeSchema = z.enum([
  'missing_configuration',
  'pending_work',
  'closing',
  'cleanup_failed',
  'retired_cleanup_failed',
]);
export type PluginRestartBlockerCode = z.infer<typeof pluginRestartBlockerCodeSchema>;

export const pluginRestartBlockerSchema = z.strictObject({
  code: pluginRestartBlockerCodeSchema,
  missingFields: z.array(z.string()).max(64).optional(),
});
export type PluginRestartBlocker = z.infer<typeof pluginRestartBlockerSchema>;

export const pluginRecoveryActionSchema = z.enum([
  'enable',
  'configure',
  'reload',
  'disable',
  'wait_pending_work',
  'wait_cleanup',
  'restart_daemon',
]);
export type PluginRecoveryAction = z.infer<typeof pluginRecoveryActionSchema>;

export const pluginInspectionSchema = z.object({
  lifecycle: z.string(),
  phase: pluginLifecyclePhaseSchema.optional(),
  pid: z.number().optional(),
  registrations: z.array(z.string()),
  pendingWork: z.array(z.string()).max(64).optional(),
  lastError: pluginLastErrorSchema.optional(),
  restartBlocker: pluginRestartBlockerSchema.optional(),
  recoveryActions: z.array(pluginRecoveryActionSchema).max(16).optional(),
  diagnostics: z.array(z.string()),
  logs: z.array(z.string()).max(500),
  preferences: configValues,
  configured: z.array(z.string()),
});
const grantScope = z.union([z.literal('*'), z.array(z.string().min(1)).min(1).max(256)]);
export const workflowGrantRequest = z.strictObject({
  plugin_id: pluginIdSchema,
  machineDigest: digest,
  targetDevice: digest,
  grant_id: z.string().uuid(),
  workspace_id: z.string().min(1),
  machine_id: z.string().min(1),
  issued_by_user_id: z.string().min(1),
  issued_at_ms: z.number().int().positive(),
  allowed_ops: z
    .array(
      z.enum([
        'sessions.create',
        'sessions.send',
        'sessions.respondInteraction',
        'sessions.requestStop',
        'sessions.requestArchive',
        'sessionFork',
      ])
    )
    .min(1)
    .max(6),
  allowed_project_ids: grantScope,
  allowed_role_ids: grantScope,
  action: z.enum(['grant', 'revoke']),
});
export const pluginControlParams = z.discriminatedUnion('action', [
  lifecycleControlParams,
  z.strictObject({
    action: z.literal('set-secret'),
    pluginId: pluginIdSchema,
    clientDigest: digest.optional(),
    fieldKey: z.string().min(1),
    value: z.string(),
  }),
  z.strictObject({ action: z.literal('manage-workflow-grant'), grant: workflowGrantRequest }),
]);
export type WorkflowGrantRequest = z.infer<typeof workflowGrantRequest>;
export const declaredGrantSignature = z
  .string()
  .max(524288)
  .regex(/^(?:[0-9a-f]{2})+$/);
export type DeclaredGrantSignature = z.infer<typeof declaredGrantSignature>;
export const declaredWorkflowGrant = workflowGrantRequest
  .omit({ action: true })
  .extend({ signature: declaredGrantSignature });
export type DeclaredWorkflowGrant = z.infer<typeof declaredWorkflowGrant>;
export const pluginCatalogParams = z.strictObject({});
export const pluginInvocationParams = z.strictObject({
  pluginId: pluginIdSchema,
  descriptorId: descriptorIdSchema,
  clientDigest: digest.optional(),
  scope: z.enum(['machine', 'project', 'session']),
  target: z.strictObject({
    workspaceId: z.string().min(1),
    machineId: z.string().min(1),
    projectId: z.string().min(1).optional(),
    sessionId: z.string().min(1).optional(),
  }),
  input: z.json(),
});
const createSessionRef = pluginInvocationParams.shape.target.extend({
  sessionId: z.string().min(1),
});
export const pluginInitialRole = z.strictObject({
  snapshot: AgentRoleSnapshotSchema,
  mcpServerIds: z.array(z.string()).optional(),
  prefix: z.string().optional(),
  modeId: z.string().optional(),
  modelId: z.string().optional(),
  memory: MemoryBindingSchema.optional(),
  configOptionValues: z.record(z.string(), z.union([z.boolean(), z.string()])).optional(),
});
export const pluginSessionCreateParams = z.strictObject({
  pluginId: pluginIdSchema,
  clientDigest: digest.optional(),
  scope: z.enum(['machine', 'project']),
  target: pluginInvocationParams.shape.target,
  input: z.strictObject({
    requestId: z.string().min(1).max(256),
    businessKey: z.string().min(1).max(512).optional(),
    prompt: z.string().trim().min(1),
    providerId: z.string().min(1).optional(),
    roleId: z.string().min(1).optional(),
    parentSession: createSessionRef.optional(),
    originTurn: z
      .strictObject({ session: createSessionRef, userTurnId: z.string().min(1) })
      .optional(),
    skillIds: z.array(z.string().min(1)).max(128).optional(),
    pullRequestUrl: z.string().max(4096).optional(),
  }),
});
export const pluginRpcResultSchema = z.union([
  z.strictObject({
    type: z.literal('plugin/session-create'),
    sessionId: z.string().uuid(),
    userId: z.string().min(1),
    createdAt: z.string(),
    archived: z.boolean(),
    role: pluginInitialRole.optional(),
    skillPrompt: z.string().optional(),
    cliType: z.enum(['builtin', 'custom', 'registry']),
    agentType: z.string(),
  }),
  z.strictObject({
    type: z.literal('plugin/control'),
    action: z.literal('manage-workflow-grant'),
    active: z.boolean(),
  }),
  z.strictObject({ type: z.literal('plugin/control'), inspection: pluginInspectionSchema }),
  z.strictObject({
    type: z.literal('plugin/catalog'),
    installations: z.array(
      z.strictObject({
        source: z.strictObject({ kind: z.literal('builtin') }),
        manifest: pluginManifestSchema,
        enabled: z.boolean(),
        inspection: pluginInspectionSchema.optional(),
        workflowPrompts: z.record(descriptorIdSchema, z.string()).optional(),
        workflowInstallation: z
          .strictObject({
            installationId: z.string().uuid(),
            machineDigest: digest,
            targetDevice: digest,
            issuer: z.string().min(1),
            activeGrant: workflowGrantRequest.omit({ action: true }).optional(),
          })
          .optional(),
        clientDigest: digest.optional(),
        invalidations: z.number().int().nonnegative().optional(),
      })
    ),
  }),
  z.strictObject({
    type: z.enum([
      'plugin/query',
      'plugin/mutate',
      'plugin/attachment-search',
      'plugin/attachment-resolve',
    ]),
    data: z.json(),
  }),
]);

export type PluginMachineRequest = Extract<
  import('../local-machine-rpc').LocalMachineRpcRequest,
  { method: `plugin/${string}` }
>;
export function isPluginMachineRequest(
  request: import('../local-machine-rpc').LocalMachineRpcRequest
): request is PluginMachineRequest {
  return pluginMethods.has(request.method);
}
export const pluginMethods: ReadonlySet<string> = new Set([
  'plugin/control',
  'plugin/catalog',
  'plugin/session-create',
  'plugin/query',
  'plugin/mutate',
  'plugin/attachment-search',
  'plugin/attachment-resolve',
]);
export type PluginMachineResult = z.infer<typeof pluginRpcResultSchema>;
export type PluginSessionCreateReceipt = Extract<
  PluginMachineResult,
  { type: 'plugin/session-create' }
>;
