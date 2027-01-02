import { pluginProposalMetaSchema } from './plugins/proposal';
import {
  ManagedDaemonUpdateStatusSchema,
  ManagedDaemonUpgradeOptionsSchema,
} from './daemon-update';
import { EncryptedAttachmentSchema } from './encrypted-attachment';
import {
  TODAY_ASSET_ID_PATTERN,
  TODAY_IMAGE_MAX_BYTES,
  TODAY_IMAGE_MIME_TYPES,
} from './today-rich-node';
import { GitLabRepoRefSchema, RemoteRepoRefSchema } from './git-host';
import { ProjectLocalMemberProbeSchema, SessionProjectRunSchema } from './workspace-project';
import { automationOriginSchema } from './automations/contracts';
import { AgentRoleProposalMetaSchema } from './agent-role-proposal';
import { isMagpieGatewayUrl } from './magpie-import';
import { MemoryBindingSchema } from './memory-provider';
import {
  BOT_ANCHOR_ID_MAX_CHARS,
  BotLinkedSessionIdsSchema,
  BotReplyRefSchema,
} from './bot-threads';
import {
  BotProactiveCardSpecSchema,
  normalizeBotActionResolutions,
  normalizeBotProactiveCard,
} from './bot-actions';
import {
  BotChannelContextSummarySchema,
  BotConnectionDocSchema,
  BotConnectionGroupSummarySchema,
  BotConnectionPendingPairingSchema,
  BotConnectionRuntimeStatusSchema,
  ConnectorPluginIdSchema,
  ConnectorPluginManifestSchema,
} from './bot-connectors';
import {
  BotConnectorStatusSummarySchema,
  BotTriggerActionSchema,
  BotTriggerDocSchema,
} from './bot-triggers';
import {
  BOT_BLOCKER_CATEGORIES,
  BOT_BLOCKER_IMPACTS,
  BOT_BLOCKER_SEVERITIES,
} from './bot-blockers';
import { BOT_BUDGET_CYCLES, BOT_METRIC_CADENCES, BOT_METRIC_DIRECTIONS } from './bot-outcomes';
import {
  BOT_COLLAB_ACTION_ERROR_CODES,
  BOT_COLLAB_FAILURE_CODES,
  BOT_COLLAB_REQUEST_STATUSES,
  BotCollabAttachmentSchema,
} from './bot-requests';
import {
  BotInboxAttachmentSchema,
  BotInboxCardDocSchema,
  BotInboxHumanActionSchema,
} from './bot-inbox';
import { BotQuestionHumanActionSchema, BotQuestionItemSchema } from './bot-question';
import { BotExternalRefSchema } from './bot-work-items';
import { AgentRoleSnapshotSchema } from './message-author';
import {
  ForkedConversationContextSchema,
  readForkedConversationContext,
} from './forked-conversation';
import { z } from 'zod';
import { SessionHistoryContentPatchSchema } from './session-data/history-patches';
import { BugReportClientLogSchema } from './bug-report';
import { SubagentTaskPayloadSchema } from './acp/claude-subagent-task';
import {
  isLodySubagentSnapshot,
  isLodySubagentProgress,
  type LodySubagentSnapshot,
  type LodySubagentProgress,
} from 'acp-extension-core';
import {
  PI_EXTENSION_PATH_MAX_LENGTH,
  PI_EXTENSIONS_MAX_SELECTIONS,
  SESSION_FILE_MAX_COUNT,
  SESSION_FILE_MAX_SIZE_BYTES,
  SESSION_IMAGE_ALLOWED_MIME_TYPES,
  SESSION_IMAGE_MAX_COUNT,
  SESSION_IMAGE_MAX_SIZE_BYTES,
  isSessionFileSourcePath,
  isValidPiExtensionPath,
  type ACPSessionId,
  type SessionTurnInputConfig,
} from './ai';
import { SESSION_GOAL_ACTIONS } from './goal';
import type { AgentConfigId, AgentRoleId, BotId, SessionId } from './ids';
import {
  LOCAL_PROJECT_NAME_MAX_LENGTH,
  normalizeLocalProjectName,
  type ProjectRef,
} from './project';
import { MAX_MESSAGE_TEXT_SPAN_MARK_LENGTH, MESSAGE_TEXT_SPAN_KINDS } from './message-text-spans';
import { RpcSecretPublicKeyV2Schema } from './rpc-secret';
import { LodyOperationIdSchema, LodyOperationCompletionSchema } from './session-orchestration';
import { normalizeMcpServerIdSelection } from './workspace-mcp';
import {
  ACP_AUTH_FORM_FIELD_MAX_COUNT,
  ACP_AUTH_ID_MAX_LENGTH,
  ACP_AUTH_LABEL_MAX_LENGTH,
  ACP_AUTH_SELECT_OPTION_MAX_COUNT,
  ACP_AUTH_TEXT_MAX_LENGTH,
  ACP_AUTHORIZATION_URL_MAX_LENGTH,
  isAcpAuthenticationFormWithinByteLimit,
} from './acp-authentication-limits';
import { MAX_AGENT_SWITCHED_NOT_SUBMITTED_ACP_SESSION_IDS } from './session-agent-switch';

const SharedStringSchema = z.string();
const SharedOptionalStringSchema = SharedStringSchema.optional();
const SharedTrimmedNonEmptyStringSchema = SharedStringSchema.trim().min(1);
const TrimmedAgentConfigIdSchema = SharedTrimmedNonEmptyStringSchema.transform(
  (value) => value as AgentConfigId
);

export const SessionIdSchema = z.string().transform((value) => value as SessionId);
export const NonEmptySessionIdSchema = z
  .string()
  .trim()
  .min(1)
  .transform((value) => value as SessionId);
const BotIdSchema = SharedTrimmedNonEmptyStringSchema.transform((value) => value as BotId);
export const MachineIdSchema = z.string();
export const WorkspaceIdSchema = z.string();
export const AgentConfigIdSchema = z.string();
export const ACPSessionIdSchema = z.string();
export const LocalProjectIdSchema = z.string();

export const SessionPendingAcpForkSchema = z
  .object({
    sourceAcpSessionId: SharedTrimmedNonEmptyStringSchema.transform(
      (value) => value as ACPSessionId
    ),
    forkSessionTurnId: SharedTrimmedNonEmptyStringSchema,
  })
  .strict();

export const WorktreeSetupScriptConfigSchema = z
  .object({
    scripts: z
      .object({
        bash: SharedOptionalStringSchema,
        powershell: SharedOptionalStringSchema,
      })
      .strict(),
    timeoutMs: z.number().int().positive().optional(),
  })
  .strict();

export const WorktreeCleanupScriptConfigSchema = WorktreeSetupScriptConfigSchema;

export const CliTypeSchema = z.enum(['kimi', 'grok', 'claude', 'codex']);
export const AgentConfigCliTypeSchema = z.enum(['builtin', 'registry', 'custom']);

/** Launch spec for `cliType: 'custom'` agents (see `CustomAcpLaunchSpec`). */
export const CustomAcpLaunchSpecSchema = z
  .object({
    command: SharedTrimmedNonEmptyStringSchema,
    args: z.array(SharedStringSchema).optional(),
  })
  .strict();

export const BuiltinRuntimeOverridesSchema = z
  .object({
    antigravityPath: SharedOptionalStringSchema,
    codexPath: SharedOptionalStringSchema,
    claudeCodeExecutable: SharedOptionalStringSchema,
    kimiPath: SharedOptionalStringSchema,
    grokPath: SharedOptionalStringSchema,
    devinPath: SharedOptionalStringSchema,
    piPath: SharedOptionalStringSchema,
    piExtensions: z
      .array(
        z.string().trim().min(1).max(PI_EXTENSION_PATH_MAX_LENGTH).refine(isValidPiExtensionPath, {
          message:
            'Pi extension path must be an absolute path or start with ~/ without NUL bytes or leading -',
        })
      )
      .max(PI_EXTENSIONS_MAX_SELECTIONS)
      .optional(),
    antigravitySkipPermissions: z.boolean().optional(),
  })
  .strict();

export const AcpConfigOptionValueSchema = z.union([SharedStringSchema, z.boolean()]);
const AcpConfigOptionValuesSchema = z
  .record(SharedStringSchema, AcpConfigOptionValueSchema)
  .transform((values) =>
    Object.fromEntries(Object.entries(values).filter(([key]) => key !== '$cid'))
  );

export const IssuePRMentionSchema = z
  .object({
    type: z.enum(['issue', 'pr']),
    title: SharedStringSchema,
    url: SharedStringSchema,
    number: z.number(),
  })
  .strict();

const OptionalPositiveIntegerSchema = z.preprocess(
  (value) => (value === null ? undefined : value),
  z.number().int().positive().optional()
);

const OptionalStringSchema = z.preprocess(
  (value) => (value === null ? undefined : value),
  SharedOptionalStringSchema
);

export const SessionImagePayloadSchema = z
  .object({
    imageId: SharedStringSchema,
    transport: z.enum(['local', 'r2']).optional(),
    machineId: MachineIdSchema.optional(),
    localImageId: z.string().uuid().optional(),
    encryption: EncryptedAttachmentSchema.optional(),
    mimeType: z.enum(SESSION_IMAGE_ALLOWED_MIME_TYPES),
    fileName: OptionalStringSchema,
    sizeBytes: z.number().int().positive().max(SESSION_IMAGE_MAX_SIZE_BYTES),
    width: OptionalPositiveIntegerSchema,
    height: OptionalPositiveIntegerSchema,
    storageSessionId: SessionIdSchema.optional(),
  })
  .strict()
  .superRefine((image, ctx) => {
    if (
      image.transport === 'local' &&
      (!image.machineId ||
        !image.localImageId ||
        image.imageId !== image.localImageId ||
        image.encryption)
    )
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid local image reference' });
    if (image.localImageId && !image.machineId)
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Local image requires its machine' });
    const manifest = image.encryption;
    if (
      manifest &&
      (manifest.kind !== 'image' ||
        manifest.parts[0] !== image.imageId ||
        manifest.sizeBytes !== image.sizeBytes ||
        manifest.mimeType !== image.mimeType ||
        manifest.fileName !== (image.fileName ?? ''))
    ) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Encrypted image reference mismatch' });
    }
  });

const SessionImageInputBlockSchema = SessionImagePayloadSchema.safeExtend({
  type: z.literal('image'),
}).strict();

export const SessionImageGroupContentSchema = z
  .object({
    type: z.literal('image_group'),
    images: z.array(SessionImagePayloadSchema).min(1).max(SESSION_IMAGE_MAX_COUNT),
  })
  .strict();

const SessionFileBlockObjectSchema = z
  .object({
    type: z.literal('file'),
    fileId: SharedStringSchema,
    encryption: EncryptedAttachmentSchema.optional(),
    fileName: SharedStringSchema,
    mimeType: SharedStringSchema,
    sizeBytes: z.number().int().nonnegative().max(SESSION_FILE_MAX_SIZE_BYTES),
    sha256: SharedStringSchema,
    textPreview: z.boolean(),
    sourcePath: z.string().refine(isSessionFileSourcePath).optional(),
    transport: z.enum(['r2', 'local']),
    machineId: OptionalStringSchema,
    uploadedAt: z.number(),
    storageSessionId: SessionIdSchema.optional(),
  })
  .strict();

const refineSessionFileBlock = (
  block: z.infer<typeof SessionFileBlockObjectSchema>,
  ctx: z.RefinementCtx,
  basePath: PropertyKey[] = []
): void => {
  if (
    block.encryption &&
    (block.encryption.kind !== 'file' ||
      block.fileId !== block.encryption.parts[0] ||
      block.sizeBytes !== block.encryption.sizeBytes ||
      block.fileName !== block.encryption.fileName ||
      block.mimeType !== block.encryption.mimeType ||
      block.transport !== 'r2')
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: basePath,
      message: 'Encrypted attachment reference mismatch',
    });
  }
  if (block.transport === 'local' && (block.machineId === undefined || block.machineId === '')) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [...basePath, 'machineId'],
      message: "machineId is required when transport is 'local'",
    });
  }
};

export const SessionFileBlockSchema = SessionFileBlockObjectSchema.superRefine((block, ctx) =>
  refineSessionFileBlock(block, ctx)
);

const MessageTextSpanSchema = z
  .object({
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
    kind: z.enum(MESSAGE_TEXT_SPAN_KINDS),
    label: z.string().min(1),
    target: SharedOptionalStringSchema,
    quoteVersion: z.literal(1).optional(),
    mark: z.string().min(1).max(MAX_MESSAGE_TEXT_SPAN_MARK_LENGTH).optional(),
  })
  .strict();

const SessionTextInputBlockSchema = z
  .object({
    type: z.literal('text'),
    text: SharedStringSchema,
    spans: z.array(MessageTextSpanSchema).optional(),
  })
  .strict();

const CommentReferenceReplySchema = z.object({
  authorName: SharedStringSchema,
  body: SharedStringSchema,
});

const CommentReferencePayloadSchema = z.object({
  source: z.enum(['lody', 'github']),
  path: SharedStringSchema,
  lineNumber: z.number().int(),
  side: z.enum(['additions', 'deletions']),
  commentBody: SharedStringSchema,
  authorName: SharedStringSchema,
  authorImage: SharedOptionalStringSchema,
  replies: z.array(CommentReferenceReplySchema).optional(),
  turnId: SharedOptionalStringSchema,
  mode: z.enum(['conversation', 'base']).optional(),
  threadId: SharedOptionalStringSchema,
  githubThreadId: z.number().int().optional(),
});

const SessionCommentReferenceInputBlockSchema = CommentReferencePayloadSchema.extend({
  type: z.literal('comment_reference'),
});

const VisualAnnotationViewportSchema = z
  .object({
    width: z.number(),
    height: z.number(),
    scrollX: z.number(),
    scrollY: z.number(),
    devicePixelRatio: z.number(),
  })
  .strict();

const VisualAnnotationRectRatioSchema = z
  .object({
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
  })
  .strict();

const VisualAnnotationAnchorSchema = z
  .object({
    version: z.literal(1),
    page: z
      .object({
        url: SharedStringSchema,
        pathname: SharedStringSchema,
        viewport: VisualAnnotationViewportSchema,
      })
      .strict(),
    click: z
      .object({
        clientX: z.number(),
        clientY: z.number(),
        pageX: z.number(),
        pageY: z.number(),
        viewportXRatio: z.number(),
        viewportYRatio: z.number(),
      })
      .strict(),
    target: z
      .object({
        tag: SharedStringSchema,
        id: SharedOptionalStringSchema,
        role: SharedOptionalStringSchema,
        attributes: z.record(SharedStringSchema, SharedStringSchema),
        text: SharedOptionalStringSchema,
        rect: z
          .object({
            x: z.number(),
            y: z.number(),
            width: z.number(),
            height: z.number(),
          })
          .strict(),
        rectRatio: VisualAnnotationRectRatioSchema,
        selector: SharedStringSchema,
        xpath: SharedOptionalStringSchema,
      })
      .strict(),
    context: z
      .object({
        ancestors: z.array(
          z
            .object({
              tag: SharedStringSchema,
              id: SharedOptionalStringSchema,
              role: SharedOptionalStringSchema,
              selector: SharedOptionalStringSchema,
              text: SharedOptionalStringSchema,
            })
            .strict()
        ),
        nearbyText: z.array(SharedStringSchema).optional(),
      })
      .strict(),
  })
  .strict();

const VisualAnnotationReferencePayloadSchema = z
  .object({
    source: z.literal('visual_annotation'),
    commentId: SharedStringSchema,
    turnId: SharedOptionalStringSchema,
    body: SharedStringSchema,
    authorName: SharedOptionalStringSchema,
    status: z.enum(['completed', 'submitted', 'cancelled']).optional(),
    anchor: VisualAnnotationAnchorSchema,
  })
  .strict();

const SessionVisualAnnotationReferenceInputBlockSchema =
  VisualAnnotationReferencePayloadSchema.extend({
    type: z.literal('visual_annotation_reference'),
  }).strict();

export const SessionLocalAttachmentSchema = z
  .object({
    type: z.literal('local_attachment'),
    machineId: MachineIdSchema,
    path: SharedTrimmedNonEmptyStringSchema,
    kind: z.enum(['file', 'image']),
    fileName: SharedTrimmedNonEmptyStringSchema,
    mimeType: SharedTrimmedNonEmptyStringSchema,
    sizeBytes: z.number().int().nonnegative(),
  })
  .strict();

export const SessionInputBlockSchema = z.discriminatedUnion('type', [
  SessionTextInputBlockSchema,
  SessionImageInputBlockSchema,
  SessionFileBlockObjectSchema,
  SessionLocalAttachmentSchema,
  SessionCommentReferenceInputBlockSchema,
  SessionVisualAnnotationReferenceInputBlockSchema,
]);

export const SessionInputBlocksSchema = z
  .array(SessionInputBlockSchema)
  .superRefine((blocks, ctx) => {
    let imageCount = 0;
    let fileCount = 0;
    blocks.forEach((block, index) => {
      if (block.type === 'image' || (block.type === 'local_attachment' && block.kind === 'image')) {
        imageCount += 1;
      }
      if (block.type === 'local_attachment' && block.kind === 'file') fileCount += 1;
      if (block.type === 'file') {
        fileCount += 1;
        refineSessionFileBlock(block, ctx, [index]);
      }
    });

    if (imageCount > SESSION_IMAGE_MAX_COUNT) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `At most ${SESSION_IMAGE_MAX_COUNT} images are allowed per message`,
      });
    }

    if (fileCount > SESSION_FILE_MAX_COUNT) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `At most ${SESSION_FILE_MAX_COUNT} files are allowed per message`,
      });
    }
  });

export const ACPTurnConfigSchema = z
  .object({
    prompt: SharedStringSchema,
    inputBlocks: SessionInputBlocksSchema.optional(),
    agentConfigId: TrimmedAgentConfigIdSchema.optional(),
    cliType: AgentConfigCliTypeSchema,
    agentType: SharedTrimmedNonEmptyStringSchema,
    modeId: SharedOptionalStringSchema,
    modelId: SharedOptionalStringSchema,
    configOptionValues: AcpConfigOptionValuesSchema.optional(),
    memory: MemoryBindingSchema.optional(),
    mcpServerIds: z.array(SharedStringSchema).optional(),
    agentRoleId: z.string().trim().min(1).nullable().optional(),
    agentRoleRevision: z.number().int().nonnegative().optional(),
    agentRoleSnapshot: AgentRoleSnapshotSchema.optional(),
    issuePRMentions: z.array(IssuePRMentionSchema).optional(),
    replyTo: BotReplyRefSchema.optional(),
    resume: ACPSessionIdSchema.optional(),
    chainDepth: z.number().int().nonnegative().optional(),
  })
  .passthrough();

/** Provider launch fields join only the durable session config, never per-turn input. */
export const ACPSessionConfigSchema = ACPTurnConfigSchema.extend({
  customAcp: CustomAcpLaunchSpecSchema.optional(),
  runtimeOverrides: BuiltinRuntimeOverridesSchema.optional(),
  magpieGatewayUrl: z.string().refine(isMagpieGatewayUrl).optional(),
});

/** Local history provenance, not an additional ACP request option. */
export const SessionHistoryDeliveryKindSchema = z.literal('steer');
export type SessionHistoryDeliveryKind = z.infer<typeof SessionHistoryDeliveryKindSchema>;

export const SessionHistoryInputConfigSchema = ACPTurnConfigSchema.partial()
  .extend({
    _lodyDeliveryKind: SessionHistoryDeliveryKindSchema.optional(),
    _lodyAutomation: automationOriginSchema.optional(),
    _lodyStandaloneCreate: z.literal(true).optional(),
    forkContext: ForkedConversationContextSchema.optional(),
  })
  .strip();

const LooseSessionTurnInputConfigSchema = SessionHistoryInputConfigSchema.passthrough();

const trimOptionalString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
};

const maybeParseField = <T>(
  schema: z.ZodType<T>,
  value: unknown,
  normalize?: (parsed: T) => T | undefined
): T | undefined => {
  if (typeof value === 'undefined') {
    return undefined;
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }
  return normalize ? normalize(parsed.data) : parsed.data;
};

export const normalizeSessionTurnInputConfig = (
  value: unknown
): SessionTurnInputConfig | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const normalized: SessionTurnInputConfig = {};
  if (record._lodyAutomation !== undefined)
    normalized._lodyAutomation = automationOriginSchema.parse(record._lodyAutomation);

  const prompt = trimOptionalString(record.prompt);
  if (prompt) {
    normalized.prompt = prompt;
  }

  const inputBlocks = maybeParseField(SessionInputBlocksSchema, record.inputBlocks);
  if (
    !inputBlocks &&
    Array.isArray(record.inputBlocks) &&
    record.inputBlocks.some(
      (block) =>
        block?.type === 'local_attachment' ||
        (block?.type === 'image' && block?.transport === 'local')
    )
  )
    throw new Error('Invalid local attachment input');
  if (inputBlocks) {
    normalized.inputBlocks = inputBlocks;
  }

  const agentConfigId = trimOptionalString(record.agentConfigId);
  if (agentConfigId) {
    normalized.agentConfigId = agentConfigId as AgentConfigId;
  }

  const cliType = maybeParseField(AgentConfigCliTypeSchema, record.cliType);
  if (cliType) {
    normalized.cliType = cliType;
  }

  const agentType = trimOptionalString(record.agentType);
  if (agentType) {
    normalized.agentType = agentType;
  }

  const modeId = trimOptionalString(record.modeId);
  if (modeId) {
    normalized.modeId = modeId;
  }

  const modelId = trimOptionalString(record.modelId);
  if (modelId) {
    normalized.modelId = modelId;
  }

  const configOptionValues = maybeParseField(
    AcpConfigOptionValuesSchema,
    record.configOptionValues
  );
  if (configOptionValues) {
    normalized.configOptionValues = configOptionValues;
  }

  if (record.memory !== undefined) normalized.memory = MemoryBindingSchema.parse(record.memory);
  const mcpServerIds = normalizeMcpServerIdSelection(record.mcpServerIds);
  if (mcpServerIds) {
    normalized.mcpServerIds = mcpServerIds;
  }

  if (record.agentRoleId === null) {
    normalized.agentRoleId = null;
  } else {
    const agentRoleId = trimOptionalString(record.agentRoleId);
    if (agentRoleId) {
      normalized.agentRoleId = agentRoleId as AgentRoleId;
    }
  }

  const agentRoleRevision = maybeParseField(
    z.number().int().nonnegative(),
    record.agentRoleRevision
  );
  if (agentRoleRevision !== undefined) {
    normalized.agentRoleRevision = agentRoleRevision;
  }

  const roleSnapshot = maybeParseField(AgentRoleSnapshotSchema, record.agentRoleSnapshot);
  if (
    roleSnapshot &&
    roleSnapshot.id === normalized.agentRoleId &&
    roleSnapshot.revision === normalized.agentRoleRevision
  ) {
    normalized.agentRoleSnapshot = roleSnapshot;
  }

  const issuePRMentions = maybeParseField(z.array(IssuePRMentionSchema), record.issuePRMentions);
  if (issuePRMentions) {
    normalized.issuePRMentions = issuePRMentions;
  }

  const replyTo = maybeParseField(BotReplyRefSchema, record.replyTo);
  if (replyTo) {
    normalized.replyTo = replyTo;
  }

  const resume = maybeParseField(ACPSessionIdSchema, record.resume, (parsed) => {
    const trimmed = parsed.trim();
    return trimmed ? (trimmed as ACPSessionId) : undefined;
  });
  if (resume) {
    normalized.resume = resume as ACPSessionId;
  }

  const chainDepth = maybeParseField(z.number().int().nonnegative(), record.chainDepth);
  if (chainDepth !== undefined) {
    normalized.chainDepth = chainDepth;
  }

  const deliveryKind = maybeParseField(SessionHistoryDeliveryKindSchema, record._lodyDeliveryKind);
  if (deliveryKind !== undefined) {
    normalized._lodyDeliveryKind = deliveryKind;
  }

  if (record._lodyStandaloneCreate === true) {
    normalized._lodyStandaloneCreate = true;
  }

  const forkContext = readForkedConversationContext(record.forkContext);
  if (forkContext) {
    normalized.forkContext = forkContext;
  }

  const looseParsed = LooseSessionTurnInputConfigSchema.safeParse(record);
  if (!looseParsed.success && Object.keys(normalized).length === 0) {
    return undefined;
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined;
};

export { RemoteRepoRefSchema };

export const ProjectRefSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('github'),
      repoFullName: SharedStringSchema,
      branch: SharedTrimmedNonEmptyStringSchema,
      newBranch: SharedTrimmedNonEmptyStringSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('gitlab'),
      remoteRepo: GitLabRepoRefSchema,
      branch: SharedTrimmedNonEmptyStringSchema,
      newBranch: SharedTrimmedNonEmptyStringSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('local'),
      localProjectId: LocalProjectIdSchema,
      branch: z.string().trim().min(1).optional(),
      newBranch: z.string().trim().min(1).optional(),
      githubRepoFullName: z.string().trim().min(1).optional(),
      remoteRepo: RemoteRepoRefSchema.optional(),
      useWorktree: z.boolean().optional(),
    })
    .strict(),
]);

export const SessionStartMetaSchema = z
  .object({
    fromFeedbackPostId: z.string().trim().min(1).optional(),
  })
  .strict();

export const SessionCreateRequestSchema = z
  .object({
    type: z.literal('session/create'),
    sessionId: SessionIdSchema,
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    project: ProjectRefSchema.optional(),
    projectRun: SessionProjectRunSchema.optional(),
    meta: SessionStartMetaSchema.optional(),
    acpSessionConfig: ACPSessionConfigSchema,
    worktreeSetup: WorktreeSetupScriptConfigSchema.optional(),
    worktreeCleanup: WorktreeCleanupScriptConfigSchema.optional(),
    env: z.record(SharedStringSchema, SharedStringSchema).optional(),
    userTurnId: SharedOptionalStringSchema,
    userId: SharedStringSchema,
    userName: SharedStringSchema,
    userEmail: SharedStringSchema,
    parentSessionId: SessionIdSchema.optional(),
  })
  .strict();

export const SessionCreateResponseSchema = z
  .object({
    type: z.literal('session/create_response'),
    sessionId: SessionIdSchema,
    success: z.boolean(),
    error: SharedOptionalStringSchema,
  })
  .strict();

export const SessionCreateAckSchema = z
  .object({
    type: z.literal('session/create_ack'),
    sessionId: SessionIdSchema,
  })
  .strict();

export const SessionChatRequestSchema = z
  .object({
    type: z.literal('session/chat'),
    sessionId: SessionIdSchema,
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    project: ProjectRefSchema.optional(),
    acpSessionConfig: ACPSessionConfigSchema,
    userTurnId: SharedStringSchema,
    userId: SharedStringSchema,
    userName: SharedStringSchema,
    userEmail: SharedStringSchema,
  })
  .strict();

export const SessionChatResponseSchema = z
  .object({
    type: z.literal('session/chat_response'),
    sessionId: SessionIdSchema,
    userTurnId: SharedStringSchema,
    success: z.boolean(),
    error: SharedOptionalStringSchema,
  })
  .strict();

export const SessionChatAckSchema = z
  .object({
    type: z.literal('session/chat_ack'),
    sessionId: SessionIdSchema,
    userTurnId: SharedStringSchema,
  })
  .strict();

export const SessionCancelRequestSchema = z
  .object({
    type: z.literal('session/cancel'),
    sessionId: SessionIdSchema,
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    turnId: SharedStringSchema,
    cancelId: z.string().uuid().optional(),
    pauseInbox: z.boolean().optional(),
    subagentTaskId: z.string().trim().min(1).optional(),
  })
  .strict();

export const SessionCancelResponseSchema = z
  .object({
    type: z.literal('session/cancel_response'),
    sessionId: SessionIdSchema,
    success: z.boolean(),
    error: SharedOptionalStringSchema,
  })
  .strict();

export const SessionSteerRequestSchema = z
  .object({
    type: z.literal('session/steer'),
    sessionId: SessionIdSchema,
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    expectedTurnId: SharedTrimmedNonEmptyStringSchema,
    userTurnId: SharedTrimmedNonEmptyStringSchema,
    userId: SharedTrimmedNonEmptyStringSchema,
    timestamp: SharedTrimmedNonEmptyStringSchema,
    inputConfig: z.record(SharedStringSchema, z.unknown()),
  })
  .strict();

/**
 * `applied` is an execution acknowledgement: the adapter observed the queued
 * prompt's SDK activation and the CLI committed the new turn ownership. It is
 * deliberately stronger than the delivery-only `accepted` dispatch response.
 */
export const SessionSteerResponseSchema = z
  .object({
    type: z.literal('session/steer_response'),
    sessionId: SessionIdSchema,
    userTurnId: SharedTrimmedNonEmptyStringSchema,
    applied: z.boolean(),
    recoveryOwned: z.boolean().optional(),
    disposition: z.enum([
      'applied',
      'unsupported',
      'no-active-turn',
      'stale-turn',
      'busy',
      'delivery-unknown',
      'promotion-failed',
      'error',
    ]),
    error: SharedOptionalStringSchema,
  })
  .strict();

export const SessionGoalResponseSchema = z
  .object({
    type: z.literal('session/goal_response'),
    sessionId: SessionIdSchema,
    action: z.enum(SESSION_GOAL_ACTIONS),
    accepted: z.boolean(),
    disposition: z.enum(['applied', 'turn_started', 'queued', 'unsupported', 'error']),
    error: SharedOptionalStringSchema,
  })
  .strict();

export const SessionTerminateResponseSchema = z
  .object({
    type: z.literal('session/terminate_response'),
    sessionId: SessionIdSchema,
    success: z.boolean(),
    error: SharedOptionalStringSchema,
  })
  .strict();

export const SessionForkErrorCodeSchema = z.enum([
  'SOURCE_SESSION_NOT_FOUND',
  'SOURCE_SESSION_ARCHIVED',
  'SOURCE_SESSION_BUSY',
  'SOURCE_TURN_NOT_FORKABLE',
  'SOURCE_PROJECT_NOT_WORKTREE_CAPABLE',
  'SOURCE_WORKTREE_DIRTY',
  'SOURCE_HEAD_UNAVAILABLE',
  'FORK_UNAVAILABLE',
  'TARGET_SESSION_CONFLICT',
  'MACHINE_ACCESS_DENIED',
  'ACP_FORK_FAILED',
  'WORKTREE_CREATE_FAILED',
  'WORKTREE_SETUP_FAILED',
  'HISTORY_CLONE_FAILED',
  'TARGET_WRITE_FAILED',
  'INTERNAL_ERROR',
]);

export const SessionForkWarningCodeSchema = z.enum([
  'ATTACHMENT_UNAVAILABLE',
  'HISTORICAL_TURN_DIFF_UNAVAILABLE',
]);

export const SessionEditAndResendErrorCodeSchema = z.enum([
  'SESSION_NOT_FOUND',
  'SESSION_ARCHIVED',
  'UNSUPPORTED_AGENT',
  'STALE_USER_TURN',
  'USER_TURN_NOT_EDITABLE',
  'ACTIVE_AUTOMATION',
  'MACHINE_ACCESS_DENIED',
  'ACP_SESSION_UNAVAILABLE',
  'ACP_FORK_FAILED',
  'CANCEL_FAILED',
  'HISTORY_WRITE_FAILED',
  'INTERNAL_ERROR',
]);

export const SessionEditAndResendSpecSchema = z
  .object({
    sessionId: SessionIdSchema,
    expectedUserTurnId: SharedTrimmedNonEmptyStringSchema,
    replacementUserTurnId: SharedTrimmedNonEmptyStringSchema,
    requestedByUserId: SharedTrimmedNonEmptyStringSchema,
    timestamp: SharedTrimmedNonEmptyStringSchema,
    inputConfig: z.record(SharedStringSchema, z.unknown()),
  })
  .strict()
  .refine((spec) => spec.expectedUserTurnId !== spec.replacementUserTurnId, {
    message: 'replacementUserTurnId must differ from expectedUserTurnId',
    path: ['replacementUserTurnId'],
  });

export const SessionEditAndResendResponseSchema = z
  .object({
    type: z.literal('session/edit-and-resend_response'),
    sessionId: SessionIdSchema,
    replacementUserTurnId: SharedTrimmedNonEmptyStringSchema,
    success: z.boolean(),
    error: z
      .object({
        code: SessionEditAndResendErrorCodeSchema,
        message: SharedTrimmedNonEmptyStringSchema,
      })
      .strict()
      .optional(),
  })
  .strict();

export const SessionForkSpecSchema = z
  .object({
    sourceSessionId: SessionIdSchema,
    sourceTurnId: SharedTrimmedNonEmptyStringSchema,
    targetSessionId: SessionIdSchema,
    requestedByUserId: SharedTrimmedNonEmptyStringSchema,
    targetContext: z
      .discriminatedUnion('kind', [
        z.object({ kind: z.literal('shared') }).strict(),
        z.object({ kind: z.literal('new-session') }).strict(),
        z
          .object({
            kind: z.literal('new-worktree'),
            acknowledgeDirtySource: z.literal(true).optional(),
          })
          .strict(),
      ])
      .optional(),
    targetPlacement: z.literal('side-panel').optional(),
  })
  .strict()
  .refine(
    (spec) =>
      !(
        (spec.targetContext?.kind === 'new-worktree' ||
          spec.targetContext?.kind === 'new-session') &&
        spec.targetPlacement
      ),
    {
      message: 'A standalone or new-worktree fork cannot use child-session placement.',
      path: ['targetPlacement'],
    }
  );

export const SessionForkResponseSchema = z
  .object({
    type: z.literal('session/fork_response'),
    sourceSessionId: SessionIdSchema,
    targetSessionId: SessionIdSchema,
    success: z.boolean(),
    disposition: z.enum(['accepted', 'confirmation-required', 'completed', 'failed']).optional(),
    operationId: z.string().trim().min(1).optional(),
    reason: z.literal('SOURCE_WORKTREE_DIRTY').optional(),
    partial: z.boolean(),
    warnings: z.array(
      z
        .object({
          code: SessionForkWarningCodeSchema,
          message: SharedTrimmedNonEmptyStringSchema,
        })
        .strict()
    ),
    error: z
      .object({
        code: SessionForkErrorCodeSchema,
        message: SharedTrimmedNonEmptyStringSchema,
      })
      .strict()
      .optional(),
  })
  .strict();

export const SessionForkOperationSchema = z
  .object({
    id: SharedTrimmedNonEmptyStringSchema,
    sourceSessionId: SessionIdSchema,
    sourceTurnId: SharedTrimmedNonEmptyStringSchema,
    requestedByUserId: SharedTrimmedNonEmptyStringSchema,
    targetContext: z.enum(['shared', 'new-worktree']),
    capturedHeadSha: z
      .string()
      .regex(/^[0-9a-f]{40,64}$/u)
      .optional(),
    sourceWasDirty: z.boolean().optional(),
    state: z.enum(['preparing', 'failed']),
    phase: z
      .enum(['preparing-worktree', 'running-setup', 'starting-agent', 'committing'])
      .optional(),
    error: z
      .object({
        code: SessionForkErrorCodeSchema,
        message: SharedTrimmedNonEmptyStringSchema,
      })
      .strict()
      .optional(),
    createdAt: SharedTrimmedNonEmptyStringSchema,
    updatedAt: SharedTrimmedNonEmptyStringSchema,
  })
  .strict();

export type SessionForkSpec = z.infer<typeof SessionForkSpecSchema>;
export type SessionForkResponse = z.infer<typeof SessionForkResponseSchema>;
export type SessionForkErrorCode = z.infer<typeof SessionForkErrorCodeSchema>;
export type SessionForkWarningCode = z.infer<typeof SessionForkWarningCodeSchema>;
export type SessionForkOperation = z.infer<typeof SessionForkOperationSchema>;
export type SessionEditAndResendSpec = z.infer<typeof SessionEditAndResendSpecSchema>;
export type SessionEditAndResendResponse = z.infer<typeof SessionEditAndResendResponseSchema>;
export type SessionEditAndResendErrorCode = z.infer<typeof SessionEditAndResendErrorCodeSchema>;

export function sessionEditAndResendFailure(
  spec: Pick<SessionEditAndResendSpec, 'sessionId' | 'replacementUserTurnId'>,
  code: SessionEditAndResendErrorCode,
  message: string
): SessionEditAndResendResponse {
  return {
    type: 'session/edit-and-resend_response',
    sessionId: spec.sessionId,
    replacementUserTurnId: spec.replacementUserTurnId,
    success: false,
    error: { code, message },
  };
}

/**
 * Canonical failure envelope for `session/fork`. Every rejection path (CLI
 * service, CLI access check, web facade, RPC error mapper) builds its response
 * here so the shape stays in one place.
 */
export function sessionForkFailure(
  ids: Pick<SessionForkResponse, 'sourceSessionId' | 'targetSessionId'>,
  code: SessionForkErrorCode,
  message: string
): SessionForkResponse {
  return {
    type: 'session/fork_response',
    sourceSessionId: ids.sourceSessionId,
    targetSessionId: ids.targetSessionId,
    success: false,
    partial: false,
    warnings: [],
    error: { code, message },
  };
}

export const SessionGenerateTitleErrorCodeSchema = z.enum([
  'SESSION_NOT_FOUND',
  'SESSION_ARCHIVED',
  'MACHINE_ACCESS_DENIED',
  'EMPTY_HISTORY',
  'PROVIDER_UNAVAILABLE',
  'GENERATION_FAILED',
  'TIMEOUT',
  'CANCELLED',
  'UNSUPPORTED',
  'INTERNAL_ERROR',
]);

export const SessionGenerateTitleSpecSchema = z
  .object({
    sessionId: SessionIdSchema,
    requestedByUserId: SharedTrimmedNonEmptyStringSchema,
  })
  .strict();

export const SessionGenerateTitleResponseSchema = z.discriminatedUnion('success', [
  z
    .object({
      type: z.literal('session/generate-title_response'),
      sessionId: SessionIdSchema,
      success: z.literal(true),
      title: SharedTrimmedNonEmptyStringSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('session/generate-title_response'),
      sessionId: SessionIdSchema,
      success: z.literal(false),
      error: z
        .object({
          code: SessionGenerateTitleErrorCodeSchema,
          message: SharedTrimmedNonEmptyStringSchema,
        })
        .strict(),
    })
    .strict(),
]);

export type SessionGenerateTitleErrorCode = z.infer<typeof SessionGenerateTitleErrorCodeSchema>;
export type SessionGenerateTitleSpec = z.infer<typeof SessionGenerateTitleSpecSchema>;
export type SessionGenerateTitleResponse = z.infer<typeof SessionGenerateTitleResponseSchema>;

export function sessionGenerateTitleFailure(
  sessionId: SessionGenerateTitleResponse['sessionId'],
  code: SessionGenerateTitleErrorCode,
  message: string
): Extract<SessionGenerateTitleResponse, { success: false }> {
  return {
    type: 'session/generate-title_response',
    sessionId,
    success: false,
    error: { code, message },
  };
}

/** Only the local IPC transport also accepts an ID-only history handoff. */
export const SessionDispatchTurnPayloadSchema = z
  .object({
    sessionId: SessionIdSchema,
    userTurnId: SharedTrimmedNonEmptyStringSchema,
    userId: SharedTrimmedNonEmptyStringSchema,
    timestamp: SharedTrimmedNonEmptyStringSchema,
    inputOrigin: z.enum(['human', 'agent']).optional(),
    // Each transport normalizes this opaque value before offering the turn.
    inputConfig: z.record(SharedStringSchema, z.unknown()),
  })
  .strict();

export type SessionDispatchTurnInput = Omit<
  z.infer<typeof SessionDispatchTurnPayloadSchema>,
  'inputConfig'
> & { inputConfig: SessionTurnInputConfig };

/**
 * Machine RPC fast-path dispatch of a user turn (`session/dispatch-turn`).
 * `accepted` means the machine durably holds the turn payload (or already ran
 * it); it is a delivery ACK, not an authorization or execution result.
 */
export const SessionDispatchTurnResponseSchema = z
  .object({
    type: z.literal('session/dispatch-turn_response'),
    sessionId: SessionIdSchema,
    userTurnId: SharedTrimmedNonEmptyStringSchema,
    accepted: z.boolean(),
    disposition: z.enum(['accepted', 'duplicate', 'already-terminal', 'not-owned', 'error']),
    error: SharedOptionalStringSchema,
  })
  .strict();

export type SessionDispatchTurnResponse = z.infer<typeof SessionDispatchTurnResponseSchema>;

const PermissionMetaSchema = z.record(SharedStringSchema, z.unknown()).nullable();

export const PermissionOptionSchema = z.object({
  optionId: SharedStringSchema,
  name: SharedStringSchema,
  description: SharedOptionalStringSchema,
  kind: z.enum(['allow_once', 'allow_always', 'deny', 'reject_once', 'reject_always']).optional(),
  _meta: PermissionMetaSchema.optional(),
});

export const RequestPermissionRequestSchema = z.object({
  sessionId: SessionIdSchema,
  toolCall: z
    .object({
      toolCallId: SharedStringSchema,
      title: SharedOptionalStringSchema,
      status: SharedOptionalStringSchema,
      kind: SharedOptionalStringSchema,
    })
    .loose(),
  options: z.array(PermissionOptionSchema),
  _meta: PermissionMetaSchema.optional(),
});

export const PermissionOutcomeSchema = z.union([
  z.object({ outcome: z.literal('cancelled'), _meta: PermissionMetaSchema.optional() }).loose(),
  z
    .object({
      outcome: z.literal('selected'),
      optionId: SharedStringSchema,
      _meta: PermissionMetaSchema.optional(),
    })
    .loose(),
]);

export const PermissionRequestMessageSchema = z
  .object({
    type: z.literal('session/permission_request'),
    sessionId: SessionIdSchema,
    requestId: SharedStringSchema,
    request: RequestPermissionRequestSchema.loose(),
  })
  .strict();

export const PermissionResponseMessageSchema = z.object({
  type: z.literal('session/permission_response'),
  sessionId: SessionIdSchema,
  requestId: SharedStringSchema,
  outcome: PermissionOutcomeSchema,
});

export const MachineResourceInfoSchema = z
  .object({
    totalMemoryGB: z.number(),
    usedMemoryGB: z.number(),
    freeMemoryGB: z.number(),
    totalCpus: z.number(),
    cpuUsagePercent: z.number(),
  })
  .strict();

export const MachineStatusRequestSchema = z
  .object({
    type: z.literal('machine/status'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    /** Only for daemons advertising `machineDiskStatus`. */
    includeDisk: z.literal(true).optional(),
    includeDaemonUpdate: z.literal(true).optional(),
  })
  .strict();

/** Free space of the volume holding the Lody data directory. */
export const MachineDiskInfoSchema = z
  .object({
    totalGB: z.number().nonnegative(),
    freeGB: z.number().nonnegative(),
    usedPercent: z.number().min(0).max(100),
  })
  .strict();

export const MachineLifecycleLaunchModeSchema = z.enum([
  'daemon',
  'foreground',
  'electron',
  'unknown',
]);

export const MachineLifecycleUnsupportedReasonSchema = z.enum([
  'not_daemon',
  'electron',
  'unsupported_install',
]);

export const MachineLifecycleCapabilitySchema = z
  .object({
    launchMode: MachineLifecycleLaunchModeSchema,
    canRemoteRestart: z.boolean(),
    canRemoteUpgrade: z.boolean(),
    reason: MachineLifecycleUnsupportedReasonSchema.optional(),
  })
  .strict();

export const MachineStatusResponseSchema = z
  .object({
    type: z.literal('machine/status_response'),
    machineId: MachineIdSchema,
    success: z.boolean(),
    resources: MachineResourceInfoSchema.optional(),
    disk: MachineDiskInfoSchema.optional(),
    lifecycle: MachineLifecycleCapabilitySchema.optional(),
    daemonUpdate: ManagedDaemonUpdateStatusSchema.nullable().optional(),
    error: SharedOptionalStringSchema,
  })
  .strict();

export const MachinePreviewControlResponseSchema = z
  .object({
    type: z.literal('machine/preview-control_response'),
    machineId: MachineIdSchema,
    success: z.boolean(),
    runtimeNonce: z.string().uuid().optional(),
    error: SharedOptionalStringSchema,
  })
  .strict();

export const MachinePingRequestSchema = z
  .object({
    type: z.literal('machine/ping'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    requestId: SharedTrimmedNonEmptyStringSchema,
  })
  .strict();

export const MachinePingResponseSchema = z
  .object({
    type: z.literal('machine/ping_response'),
    machineId: MachineIdSchema,
    requestId: SharedTrimmedNonEmptyStringSchema,
    success: z.boolean(),
    message: z.literal('pong').optional(),
    error: SharedOptionalStringSchema,
  })
  .strict();

export const MachineLifecycleDispositionSchema = z.enum([
  'accepted',
  'already_pending',
  'unauthorized',
  'invalid_target',
  'unsupported_launch_mode',
  'unsupported_install',
  'error',
]);

export const MachineRestartRequestSchema = z
  .object({
    type: z.literal('machine/restart'),
    restoreMachineId: MachineIdSchema.optional(),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    requesterUserId: SharedTrimmedNonEmptyStringSchema,
    requestToken: SharedTrimmedNonEmptyStringSchema,
    requestId: SharedTrimmedNonEmptyStringSchema,
  })
  .strict();

export const MachineRestartResponseSchema = z
  .object({
    type: z.literal('machine/restart_response'),
    machineId: MachineIdSchema,
    requestId: SharedTrimmedNonEmptyStringSchema,
    success: z.boolean(),
    accepted: z.boolean(),
    disposition: MachineLifecycleDispositionSchema,
    error: SharedOptionalStringSchema,
  })
  .strict();

export const MachineUpgradeRequestSchema = z
  .object({
    type: z.literal('machine/upgrade'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    requesterUserId: SharedTrimmedNonEmptyStringSchema,
    requestToken: SharedTrimmedNonEmptyStringSchema,
    requestId: SharedTrimmedNonEmptyStringSchema,
    targetVersion: z.string().trim().min(1).optional(),
    upgrade: ManagedDaemonUpgradeOptionsSchema.optional(),
  })
  .strict();

export const MachineUpgradeResponseSchema = z
  .object({
    type: z.literal('machine/upgrade_response'),
    machineId: MachineIdSchema,
    requestId: SharedTrimmedNonEmptyStringSchema,
    success: z.boolean(),
    accepted: z.boolean(),
    disposition: MachineLifecycleDispositionSchema,
    currentVersion: SharedOptionalStringSchema,
    targetVersion: SharedOptionalStringSchema,
    error: SharedOptionalStringSchema,
  })
  .strict();

const AcpModeSchema = z.object({
  id: SharedStringSchema,
  name: SharedStringSchema,
  description: SharedOptionalStringSchema,
});

const AcpModelSchema = z.object({
  modelId: SharedStringSchema,
  name: SharedOptionalStringSchema,
  description: SharedOptionalStringSchema,
});

const AcpConfigOptionValueSummarySchema = z.object({
  value: SharedStringSchema,
  name: SharedStringSchema,
  description: SharedOptionalStringSchema,
  group: SharedOptionalStringSchema,
});

const AcpConfigOptionSummarySchema = z.object({
  id: SharedStringSchema,
  name: SharedStringSchema,
  description: SharedOptionalStringSchema,
  category: SharedOptionalStringSchema,
  type: z.enum(['select', 'boolean']),
  currentValue: AcpConfigOptionValueSchema,
  options: z.array(AcpConfigOptionValueSummarySchema),
});

const MachineAcpAuthMethodSummarySchema = z
  .object({
    type: z.enum(['agent', 'env_var', 'terminal']),
    id: z.string().trim().min(1).max(ACP_AUTH_ID_MAX_LENGTH).optional(),
    name: z.string().max(ACP_AUTH_LABEL_MAX_LENGTH).optional(),
    description: z.string().max(ACP_AUTH_TEXT_MAX_LENGTH).optional(),
    args: z.array(z.string().max(ACP_AUTH_LABEL_MAX_LENGTH)).max(64).optional(),
  })
  .strict();

const AcpCapabilityCacheEntrySchema = z.object({
  cliType: AgentConfigCliTypeSchema,
  agentType: SharedTrimmedNonEmptyStringSchema,
  cacheVersion: z.number().optional(),
  provenance: z.literal('runtime').optional(),
  sourceVersion: SharedOptionalStringSchema,
  modes: z.array(AcpModeSchema),
  models: z.array(AcpModelSchema),
  configOptions: z.array(AcpConfigOptionSummarySchema).optional(),
  modelReasoningEfforts: z.record(SharedStringSchema, z.array(SharedStringSchema)).optional(),
  availableCommands: z
    .array(
      z.object({
        name: SharedStringSchema,
        description: SharedOptionalStringSchema,
        kind: z.enum(['command', 'skill']).optional(),
        inputHint: SharedOptionalStringSchema,
      })
    )
    .optional(),
  authMethods: z.array(MachineAcpAuthMethodSummarySchema).optional(),
  sessionFork: z.boolean().optional(),
  acknowledgedSteer: z.boolean().optional(),
  sessionTitle: z.boolean().optional(),
  systemPrompt: z.boolean().optional(),
  rateLimits: z.object({ version: z.literal(1), query: z.literal(true).optional() }).optional(),
  goalActions: z.array(z.enum(SESSION_GOAL_ACTIONS)).optional(),
  sessionForkWorktree: z.boolean().optional(),
  fetchedAt: z.number(),
});

const MachineAcpAuthenticationFormFieldSchema = z.discriminatedUnion('type', [
  z
    .object({
      id: z.string().trim().min(1).max(ACP_AUTH_ID_MAX_LENGTH),
      type: z.literal('text'),
      label: z.string().trim().min(1).max(ACP_AUTH_LABEL_MAX_LENGTH),
      description: z.string().max(ACP_AUTH_TEXT_MAX_LENGTH).optional(),
      placeholder: z.string().max(ACP_AUTH_TEXT_MAX_LENGTH).optional(),
      required: z.boolean(),
      defaultValue: z.string().max(ACP_AUTH_TEXT_MAX_LENGTH).optional(),
    })
    .strict(),
  z
    .object({
      id: z.string().trim().min(1).max(ACP_AUTH_ID_MAX_LENGTH),
      type: z.literal('secret'),
      label: z.string().trim().min(1).max(ACP_AUTH_LABEL_MAX_LENGTH),
      description: z.string().max(ACP_AUTH_TEXT_MAX_LENGTH).optional(),
      placeholder: z.string().max(ACP_AUTH_TEXT_MAX_LENGTH).optional(),
      required: z.boolean(),
    })
    .strict(),
  z
    .object({
      id: z.string().trim().min(1).max(ACP_AUTH_ID_MAX_LENGTH),
      type: z.literal('select'),
      label: z.string().trim().min(1).max(ACP_AUTH_LABEL_MAX_LENGTH),
      description: z.string().max(ACP_AUTH_TEXT_MAX_LENGTH).optional(),
      required: z.boolean(),
      options: z
        .array(
          z
            .object({
              value: z.string().min(1).max(ACP_AUTH_TEXT_MAX_LENGTH),
              label: z.string().trim().min(1).max(ACP_AUTH_LABEL_MAX_LENGTH),
            })
            .strict()
        )
        .min(1)
        .max(ACP_AUTH_SELECT_OPTION_MAX_COUNT),
      defaultValue: z.string().max(ACP_AUTH_TEXT_MAX_LENGTH).optional(),
    })
    .strict(),
]);

const MachineAcpAuthenticationFormSchema = z
  .object({
    title: z.string().max(ACP_AUTH_LABEL_MAX_LENGTH).optional(),
    description: z.string().max(ACP_AUTH_TEXT_MAX_LENGTH).optional(),
    fields: z
      .array(MachineAcpAuthenticationFormFieldSchema)
      .min(1)
      .max(ACP_AUTH_FORM_FIELD_MAX_COUNT),
  })
  .strict()
  .superRefine((value, context) => {
    if (!isAcpAuthenticationFormWithinByteLimit(value)) {
      context.addIssue({
        code: 'custom',
        message: 'Authentication form exceeds the serialized size limit',
      });
    }
    const fieldIds = new Set<string>();
    value.fields.forEach((field, fieldIndex) => {
      if (fieldIds.has(field.id)) {
        context.addIssue({
          code: 'custom',
          path: ['fields', fieldIndex, 'id'],
          message: 'Authentication form field ids must be unique',
        });
      }
      fieldIds.add(field.id);
      if (field.type !== 'select') return;
      const optionValues = new Set<string>();
      field.options.forEach((option, optionIndex) => {
        if (optionValues.has(option.value)) {
          context.addIssue({
            code: 'custom',
            path: ['fields', fieldIndex, 'options', optionIndex, 'value'],
            message: 'Authentication select option values must be unique',
          });
        }
        optionValues.add(option.value);
      });
      if (field.defaultValue !== undefined && !optionValues.has(field.defaultValue)) {
        context.addIssue({
          code: 'custom',
          path: ['fields', fieldIndex, 'defaultValue'],
          message: 'Authentication select default must match an option',
        });
      }
    });
  });

export const MachineProviderRateLimitsRefreshRequestSchema = z
  .object({
    type: z.literal('machine/provider-rate-limits-refresh'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    configId: AgentConfigIdSchema,
  })
  .strict();
export const MachineProviderRateLimitsRefreshResponseSchema = z
  .object({
    type: z.literal('machine/provider-rate-limits-refresh_response'),
    machineId: MachineIdSchema,
    configId: AgentConfigIdSchema,
    success: z.boolean(),
  })
  .strict();

export const MachineAcpCapabilitiesRefreshRequestSchema = z
  .object({
    type: z.literal('machine/acp-capabilities-refresh'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    configId: AgentConfigIdSchema,
    force: z.boolean().optional(),
    readModelOptions: z.literal(true).optional(),
  })
  .strict();

export const MachineAcpCapabilitiesRefreshResponseSchema = z.object({
  type: z.literal('machine/acp-capabilities-refresh_response'),
  machineId: MachineIdSchema,
  configId: AgentConfigIdSchema,
  cliType: AgentConfigCliTypeSchema,
  agentType: SharedTrimmedNonEmptyStringSchema,
  success: z.boolean(),
  modes: z.array(AcpModeSchema).optional(),
  models: z.array(AcpModelSchema).optional(),
  configOptions: z
    .array(
      z.object({
        id: SharedStringSchema,
        name: SharedStringSchema,
        category: SharedOptionalStringSchema,
        optionCount: z.number(),
      })
    )
    .optional(),
  capability: AcpCapabilityCacheEntrySchema.optional(),
  availableCommands: z
    .array(
      z.object({
        name: SharedStringSchema,
        description: SharedOptionalStringSchema,
        kind: z.enum(['command', 'skill']).optional(),
        inputHint: SharedOptionalStringSchema,
      })
    )
    .optional(),
  authRequired: z.boolean().optional(),
  authMethods: z.array(MachineAcpAuthMethodSummarySchema).optional(),
  error: SharedOptionalStringSchema,
});

const MachineAcpAuthenticateRequestBaseSchema = z.object({
  type: z.literal('machine/acp-authenticate'),
  machineId: MachineIdSchema,
  workspaceId: WorkspaceIdSchema,
  requestId: z.string().trim().min(1).max(ACP_AUTH_ID_MAX_LENGTH),
});

export const MachineAcpAuthenticateRequestSchema = z.discriminatedUnion('action', [
  MachineAcpAuthenticateRequestBaseSchema.extend({
    action: z.literal('start'),
    configId: AgentConfigIdSchema,
    /** Sign-in method picked from the agent's advertised list. */
    methodId: z.string().trim().min(1).max(ACP_AUTH_ID_MAX_LENGTH).optional(),
  }).strict(),
  MachineAcpAuthenticateRequestBaseSchema.extend({
    action: z.literal('cancel'),
    authenticationRequestId: z.string().trim().min(1).max(ACP_AUTH_ID_MAX_LENGTH),
  }).strict(),
  MachineAcpAuthenticateRequestBaseSchema.extend({
    action: z.literal('submit-code'),
    authenticationRequestId: z.string().trim().min(1).max(ACP_AUTH_ID_MAX_LENGTH),
    authorizationCode: z.string().trim().min(1).max(ACP_AUTH_LABEL_MAX_LENGTH),
  }).strict(),
  MachineAcpAuthenticateRequestBaseSchema.extend({
    action: z.literal('submit-input'),
    authenticationRequestId: z.string().trim().min(1).max(ACP_AUTH_ID_MAX_LENGTH),
    interactionId: z.string().trim().min(1).max(ACP_AUTH_ID_MAX_LENGTH),
    authenticationInput: z.string().min(1).max(65536),
  }).strict(),
]);

export const MachineAcpAuthenticateResponseSchema = z
  .object({
    type: z.literal('machine/acp-authenticate_response'),
    machineId: MachineIdSchema,
    requestId: SharedTrimmedNonEmptyStringSchema,
    agentType: SharedTrimmedNonEmptyStringSchema,
    success: z.boolean(),
    disposition: z.enum([
      'authenticated',
      'cancelled',
      'not-running',
      'input-accepted',
      'method-required',
      'error',
    ]),
    capabilitiesRefreshed: z.boolean().optional(),
    authRequired: z.boolean().optional(),
    authMethods: z.array(MachineAcpAuthMethodSummarySchema).optional(),
    error: SharedOptionalStringSchema,
  })
  .strict();

export const MachineAcpAuthenticationProgressMessageSchema = z
  .object({
    type: z.literal('machine/acp-authentication-progress'),
    machineId: MachineIdSchema,
    requestId: SharedTrimmedNonEmptyStringSchema,
    agentType: SharedTrimmedNonEmptyStringSchema,
    status: z.enum([
      'starting',
      'auth-methods',
      'authorization',
      'input-required',
      'runtime-download',
      'output',
      'authenticated',
      'cancelled',
      'error',
    ]),
    authMethods: z.array(MachineAcpAuthMethodSummarySchema).optional(),
    interactionId: z.string().trim().min(1).max(ACP_AUTH_ID_MAX_LENGTH).optional(),
    message: z.string().max(ACP_AUTH_TEXT_MAX_LENGTH).optional(),
    form: MachineAcpAuthenticationFormSchema.optional(),
    authorizationUrl: z
      .string()
      .url()
      .max(ACP_AUTHORIZATION_URL_MAX_LENGTH)
      .refine((value) => {
        const protocol = new URL(value).protocol;
        return protocol === 'https:' || protocol === 'http:';
      }, 'authorizationUrl must use http or https')
      .optional(),
    userCode: z.string().trim().min(1).max(128).optional(),
    acceptsAuthorizationCode: z.boolean().optional(),
    authorizationCodePublicKey: RpcSecretPublicKeyV2Schema.optional(),
    authenticationInputPublicKey: RpcSecretPublicKeyV2Schema.optional(),
    requiresAuthorizationConsent: z.boolean().optional(),
    expiresInSeconds: z.number().int().positive().optional(),
    stream: z.enum(['stdout', 'stderr']).optional(),
    output: z.string().max(16_384).optional(),
    error: z.string().max(65_536).optional(),
    runtimeName: z.string().trim().min(1).max(ACP_AUTH_ID_MAX_LENGTH).optional(),
    runtimePhase: z
      .enum(['downloading', 'verifying', 'extracting', 'publishing', 'complete'])
      .optional(),
    runtimePercent: z.number().min(0).max(100).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.status === 'authorization' && !value.authorizationUrl) {
      context.addIssue({
        code: 'custom',
        path: ['authorizationUrl'],
        message: 'authorizationUrl is required for authorization progress',
      });
    }
    if (value.status === 'runtime-download' && (!value.runtimeName || !value.runtimePhase)) {
      context.addIssue({
        code: 'custom',
        path: ['runtimeName'],
        message: 'runtime-download progress requires a runtime name and phase',
      });
    }
    if (
      value.status === 'auth-methods' &&
      (!value.interactionId ||
        !value.authMethods?.length ||
        value.authMethods.some((method) => !method.id || method.type !== 'agent') ||
        new Set(value.authMethods.map((method) => method.id)).size !== value.authMethods.length)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['authMethods'],
        message: 'auth-methods progress requires an interaction and methods with ids',
      });
    }
    if (value.status === 'input-required' && (!value.interactionId || !value.form)) {
      context.addIssue({
        code: 'custom',
        path: ['form'],
        message: 'input-required progress requires an interaction and form',
      });
    }
    if (
      value.status === 'authorization' &&
      value.requiresAuthorizationConsent &&
      !value.interactionId
    ) {
      context.addIssue({
        code: 'custom',
        path: ['interactionId'],
        message: 'URL consent requires an interaction id',
      });
    }
  });

export const MachineAcpBinaryStatusRequestSchema = z
  .object({
    type: z.literal('machine/acp-binary-status'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    agentType: SharedTrimmedNonEmptyStringSchema,
    includeRuntimeUpdate: z.literal(true).optional(),
  })
  .strict();

export const MachineAcpBinaryStatusResponseSchema = z
  .object({
    type: z.literal('machine/acp-binary-status_response'),
    machineId: MachineIdSchema,
    agentType: SharedTrimmedNonEmptyStringSchema,
    success: z.boolean(),
    status: z.enum([
      'installed',
      'not-applicable',
      'not-installed',
      'unsupported-platform',
      'incompatible-host',
      'error',
    ]),
    command: SharedOptionalStringSchema,
    platformArch: SharedOptionalStringSchema,
    installPath: SharedOptionalStringSchema,
    version: SharedOptionalStringSchema,
    runtimeUpdate: z
      .object({
        targetVersion: SharedTrimmedNonEmptyStringSchema,
        phase: z.enum([
          'available',
          'downloading',
          'verifying',
          'extracting',
          'publishing',
          'failed',
        ]),
        percent: z.number().min(0).max(100).optional(),
      })
      .strict()
      .optional(),
    current: SharedOptionalStringSchema,
    required: SharedOptionalStringSchema,
    error: SharedOptionalStringSchema,
  })
  .strict();

export const MachineAcpBinaryInstallRequestSchema = z
  .object({
    type: z.literal('machine/acp-binary-install'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    agentType: SharedTrimmedNonEmptyStringSchema,
  })
  .strict();

export const MachineAcpBinaryInstallResponseSchema = z
  .object({
    type: z.literal('machine/acp-binary-install_response'),
    machineId: MachineIdSchema,
    agentType: SharedTrimmedNonEmptyStringSchema,
    success: z.boolean(),
    command: SharedOptionalStringSchema,
    installPath: SharedOptionalStringSchema,
    version: SharedOptionalStringSchema,
    error: SharedOptionalStringSchema,
  })
  .strict();

export const MachineAcpBinaryProgressMessageSchema = z
  .object({
    type: z.literal('machine/acp-binary-progress'),
    machineId: MachineIdSchema,
    agentType: SharedTrimmedNonEmptyStringSchema,
    status: z.enum([
      'checking',
      'not-installed',
      'downloading',
      'verifying',
      'extracting',
      'publishing',
      'installed',
      'unsupported-platform',
      'incompatible-host',
      'error',
      'reading-model-options',
    ]),
    downloadedBytes: z.number().int().nonnegative().optional(),
    totalBytes: z.number().int().nonnegative().optional(),
    percent: z.number().min(0).max(100).optional(),
    platformArch: SharedOptionalStringSchema,
    version: SharedOptionalStringSchema,
    current: SharedOptionalStringSchema,
    required: SharedOptionalStringSchema,
    command: SharedOptionalStringSchema,
    error: SharedOptionalStringSchema,
    configId: AgentConfigIdSchema.optional(),
    modelId: SharedOptionalStringSchema,
    modelName: SharedOptionalStringSchema,
    modelIndex: z.number().int().positive().optional(),
    modelCount: z.number().int().positive().optional(),
  })
  .strict();

export const MachineBugReportRequestSchema = z
  .object({
    type: z.literal('machine/bug-report'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    description: SharedTrimmedNonEmptyStringSchema,
    reporterUserId: SharedTrimmedNonEmptyStringSchema,
    requestToken: SharedTrimmedNonEmptyStringSchema,
    clientLog: BugReportClientLogSchema.optional(),
  })
  .strict();

export const MachineBugReportResponseSchema = z
  .object({
    type: z.literal('machine/bug-report_response'),
    machineId: MachineIdSchema,
    success: z.boolean(),
    bugReportId: SharedOptionalStringSchema,
    error: SharedOptionalStringSchema,
  })
  .strict();

export const SessionImageUploadRequestSchema = z
  .object({
    type: z.literal('session/image-upload'),
    machineId: MachineIdSchema,
    sessionId: SessionIdSchema,
    workspaceId: WorkspaceIdSchema.optional(),
    paths: z.array(SharedTrimmedNonEmptyStringSchema).min(1).max(SESSION_IMAGE_MAX_COUNT),
  })
  .strict();

export const SessionImageUploadResponseSchema = z
  .object({
    type: z.literal('session/image-upload_response'),
    sessionId: SessionIdSchema,
    workspaceId: WorkspaceIdSchema.optional(),
    success: z.boolean(),
    error: SharedOptionalStringSchema,
    message: SharedOptionalStringSchema,
    historyEntryId: SharedOptionalStringSchema,
    attachedTo: z.enum(['active_turn', 'new_entry']).optional(),
    content: SessionImageGroupContentSchema.optional(),
    images: z
      .array(
        SessionImagePayloadSchema.safeExtend({
          downloadUrl: z.string().url(),
        }).strict()
      )
      .min(1)
      .max(SESSION_IMAGE_MAX_COUNT)
      .optional(),
  })
  .strict();

export const SessionFileUploadRequestSchema = z
  .object({
    type: z.literal('session/file-upload'),
    machineId: MachineIdSchema,
    sessionId: SessionIdSchema,
    workspaceId: WorkspaceIdSchema.optional(),
    paths: z.array(SharedTrimmedNonEmptyStringSchema).min(1).max(SESSION_FILE_MAX_COUNT),
  })
  .strict();

export const SessionFileUploadResponseSchema = z
  .object({
    type: z.literal('session/file-upload_response'),
    sessionId: SessionIdSchema,
    workspaceId: WorkspaceIdSchema.optional(),
    success: z.boolean(),
    error: SharedOptionalStringSchema,
    message: SharedOptionalStringSchema,
    historyEntryId: SharedOptionalStringSchema,
    attachedTo: z.enum(['active_turn', 'new_entry']).optional(),
    files: z
      .array(
        SessionFileBlockObjectSchema.extend({
          downloadUrl: z.string().url(),
          transport: z.literal('r2'),
        }).strict()
      )
      .min(1)
      .max(SESSION_FILE_MAX_COUNT)
      .optional(),
  })
  .strict();

export const SessionImagePrepareLocalRequestSchema = z
  .object({
    type: z.literal('session/image-prepare-local'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    sessionId: SessionIdSchema,
    imageId: z.string().uuid(),
    source: z.union([
      z.object({ path: SharedTrimmedNonEmptyStringSchema }).strict(),
      z.object({ base64: z.string().min(1).max(27962028) }).strict(),
    ]),
    fileName: SharedTrimmedNonEmptyStringSchema,
    mimeType: z.enum(SESSION_IMAGE_ALLOWED_MIME_TYPES),
  })
  .strict();
export const SessionImagePrepareLocalResponseSchema = z
  .object({
    type: z.literal('session/image-prepare-local_response'),
    sessionId: SessionIdSchema,
    success: z.boolean(),
    error: SharedOptionalStringSchema,
    image: SessionImagePayloadSchema.optional(),
  })
  .strict();
export const SessionImageResolveLocalRequestSchema = z
  .object({
    type: z.literal('session/image-resolve-local'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    sessionId: SessionIdSchema,
    image: SessionImagePayloadSchema,
  })
  .strict();
export const SessionImageResolveLocalResponseSchema = z
  .object({
    type: z.literal('session/image-resolve-local_response'),
    sessionId: SessionIdSchema,
    success: z.boolean(),
    error: SharedOptionalStringSchema,
    path: SharedOptionalStringSchema,
  })
  .strict();

/** Local-only workspaces: the daemon keeps Today image bytes in its data dir. */
export const TodayAssetStoreLocalRequestSchema = z
  .object({
    type: z.literal('today/asset-store-local'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    assetId: z.string().regex(TODAY_ASSET_ID_PATTERN),
    mime: z.enum(TODAY_IMAGE_MIME_TYPES),
    base64: z
      .string()
      .min(1)
      .max(Math.ceil(TODAY_IMAGE_MAX_BYTES / 3) * 4),
  })
  .strict();
export const TodayAssetStoreLocalResponseSchema = z
  .object({
    type: z.literal('today/asset-store-local_response'),
    success: z.boolean(),
    error: SharedOptionalStringSchema,
  })
  .strict();
export const TodayAssetResolveLocalRequestSchema = z
  .object({
    type: z.literal('today/asset-resolve-local'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    assetId: z.string().regex(TODAY_ASSET_ID_PATTERN),
  })
  .strict();
export const TodayAssetResolveLocalResponseSchema = z
  .object({
    type: z.literal('today/asset-resolve-local_response'),
    success: z.boolean(),
    error: SharedOptionalStringSchema,
    path: SharedOptionalStringSchema,
  })
  .strict();

export const SessionAttachmentPrepareRequestSchema = z
  .object({
    type: z.literal('session/attachment-prepare'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    sessionId: SessionIdSchema,
    path: SharedTrimmedNonEmptyStringSchema,
    kind: z.enum(['file', 'image']),
    fileName: SharedTrimmedNonEmptyStringSchema,
    mimeType: SharedTrimmedNonEmptyStringSchema,
  })
  .strict();
export const SessionAttachmentPrepareResponseSchema = z
  .object({
    type: z.literal('session/attachment-prepare_response'),
    sessionId: SessionIdSchema,
    success: z.boolean(),
    error: z.string().optional(),
    attachment: SessionLocalAttachmentSchema.optional(),
  })
  .strict();

export const SessionFileSendLocalRequestSchema = z
  .object({
    type: z.literal('session/file-send-local'),
    machineId: MachineIdSchema,
    sessionId: SessionIdSchema,
    workspaceId: WorkspaceIdSchema.optional(),
    paths: z.array(SharedTrimmedNonEmptyStringSchema).min(1).max(SESSION_FILE_MAX_COUNT),
  })
  .strict();

export const SessionFileSendLocalResponseSchema = z
  .object({
    type: z.literal('session/file-send-local_response'),
    sessionId: SessionIdSchema,
    workspaceId: WorkspaceIdSchema.optional(),
    success: z.boolean(),
    error: SharedOptionalStringSchema,
    message: SharedOptionalStringSchema,
    files: z.array(SessionFileBlockSchema).min(1).max(SESSION_FILE_MAX_COUNT).optional(),
  })
  .strict();

const PreviewProtocolSchema = z.enum(['http', 'https']);

export const PreviewTargetSchema = z
  .object({
    protocol: PreviewProtocolSchema,
    host: z.string().trim().min(1).max(253),
    port: z.number().int().min(1).max(65535),
    path: z.string().trim().min(1).max(16_384).optional(),
  })
  .strict();

const PreviewCandidateSourceSchema = z
  .object({
    toolName: z.string().trim().min(1).optional(),
    devServerType: z.string().trim().min(1).optional(),
    command: z.string().trim().min(1).optional(),
    cwd: z.string().trim().min(1).optional(),
    pid: z.number().int().positive().optional(),
  })
  .strict();

const PreviewErrorCodeSchema = z.enum([
  'host_not_loopback',
  'host_prohibited',
  'target_changed',
  'user_confirmation_required',
  'invalid_port',
  'invalid_protocol',
  'session_mismatch',
  'session_not_found',
  'session_archived',
  'port_not_listening',
  'local_server_unreachable',
  'preview_already_active',
  'resource_limit_exceeded',
  'grant_denied',
  'tunnel_not_configured',
  'tunnel_creation_failed',
  'internal_error',
]);

const PreviewValidationStageSchema = z.enum(['report', 'create', 'connect', 'revoke']);

const PreviewValidationResultSchema = z
  .object({
    lastCheckedAt: z.number().int().nonnegative(),
    stage: PreviewValidationStageSchema,
    ok: z.boolean(),
    errorCode: PreviewErrorCodeSchema.optional(),
    message: SharedOptionalStringSchema,
  })
  .strict();

const PreviewCandidateSchema = z
  .object({
    status: z.enum(['none', 'reported', 'validating', 'available', 'invalid']),
    candidateId: SharedOptionalStringSchema,
    target: PreviewTargetSchema.optional(),
    source: PreviewCandidateSourceSchema.optional(),
    reportedAt: z.number().int().nonnegative().optional(),
    updatedAt: z.number().int().nonnegative().optional(),
    validation: PreviewValidationResultSchema.optional(),
  })
  .strict();

const PreviewConnectionErrorSchema = z
  .object({
    stage: PreviewValidationStageSchema,
    errorCode: PreviewErrorCodeSchema,
    message: SharedStringSchema,
    retryable: z.boolean(),
  })
  .strict();

export const PreviewConnectionSchema = z
  .object({
    status: z.enum(['creating', 'active', 'closed', 'failed']),
    endpointId: SharedOptionalStringSchema,
    publicUrl: z.string().url().optional(),
    target: PreviewTargetSchema.optional(),
    approvedByUserId: SharedOptionalStringSchema,
    createdAt: z.number().int().nonnegative().optional(),
    updatedAt: z.number().int().nonnegative().optional(),
    idleTimeoutMs: z.number().int().positive().optional(),
    closedReason: z
      .enum(['idle_timeout', 'revoked', 'session_ended', 'replaced', 'runtime_lost'])
      .optional(),
    error: PreviewConnectionErrorSchema.optional(),
  })
  .strict();

const PreviewEndpointSchema = z
  .object({
    endpointId: SharedTrimmedNonEmptyStringSchema,
    kind: z.enum(['local-proxy', 'quick-tunnel']),
    viewerUrl: z.string().url(),
    shareUrl: z.string().url().optional(),
    target: PreviewTargetSchema,
    capabilities: z
      .object({
        visualAnnotation: z.boolean(),
        shareable: z.boolean(),
      })
      .strict(),
    createdAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().nonnegative().optional(),
  })
  .strict();

export const PreviewCandidateReportRequestSchema = z
  .object({
    type: z.literal('session/preview-candidate-report'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    sessionId: SessionIdSchema,
    target: PreviewTargetSchema,
    source: PreviewCandidateSourceSchema.optional(),
  })
  .strict();

export const PreviewCandidateReportResponseSchema = z
  .object({
    type: z.literal('session/preview-candidate-report_response'),
    sessionId: SessionIdSchema,
    success: z.boolean(),
    candidate: PreviewCandidateSchema.optional(),
    error: PreviewErrorCodeSchema.optional(),
    message: SharedOptionalStringSchema,
  })
  .strict();

export const SessionPreviewCreateRequestSchema = z
  .object({
    type: z.literal('session/preview-create'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    sessionId: SessionIdSchema,
    requestedByUserId: SharedTrimmedNonEmptyStringSchema,
    target: PreviewTargetSchema,
    approval: z
      .object({
        source: z.enum(['browser_address', 'share_action']),
        targetClass: z.literal('loopback'),
        target: PreviewTargetSchema,
        confirmedByUserId: SharedTrimmedNonEmptyStringSchema,
        confirmedAt: z.number().int().nonnegative(),
      })
      .strict(),
    restart: z.boolean().optional(),
  })
  .strict();

export const SessionPreviewCreateResponseSchema = z
  .object({
    type: z.literal('session/preview-create_response'),
    sessionId: SessionIdSchema,
    success: z.boolean(),
    connection: PreviewConnectionSchema.optional(),
    error: PreviewErrorCodeSchema.optional(),
    message: SharedOptionalStringSchema,
  })
  .strict();

export const SessionPreviewStatusRequestSchema = z
  .object({
    type: z.literal('session/preview-status'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    sessionId: SessionIdSchema,
    requestedByUserId: SharedTrimmedNonEmptyStringSchema,
    renewEndpointId: z.string().trim().min(1).optional(),
  })
  .strict();

export const SessionPreviewStatusResponseSchema = z
  .object({
    type: z.literal('session/preview-status_response'),
    sessionId: SessionIdSchema,
    success: z.boolean(),
    connection: PreviewConnectionSchema.optional(),
    expiresAt: z.number().int().nonnegative().optional(),
    error: PreviewErrorCodeSchema.optional(),
    message: SharedOptionalStringSchema,
  })
  .strict();

export const SessionPreviewRevokeRequestSchema = z
  .object({
    type: z.literal('session/preview-revoke'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    sessionId: SessionIdSchema,
    requestedByUserId: SharedTrimmedNonEmptyStringSchema,
    reason: z.string().trim().min(1).optional(),
    stopProcess: z.boolean().optional(),
  })
  .strict();

export const SessionPreviewRevokeResponseSchema = z
  .object({
    type: z.literal('session/preview-revoke_response'),
    sessionId: SessionIdSchema,
    success: z.boolean(),
    connection: PreviewConnectionSchema.optional(),
    error: PreviewErrorCodeSchema.optional(),
    message: SharedOptionalStringSchema,
  })
  .strict();

export const SessionPreviewEndpointAcquireResponseSchema = z
  .object({
    type: z.literal('session/preview-endpoint-acquire_response'),
    sessionId: SessionIdSchema,
    success: z.boolean(),
    endpoint: PreviewEndpointSchema.optional(),
    error: PreviewErrorCodeSchema.optional(),
    message: SharedOptionalStringSchema,
  })
  .strict();

export const SessionPreviewEndpointReleaseResponseSchema = z
  .object({
    type: z.literal('session/preview-endpoint-release_response'),
    sessionId: SessionIdSchema,
    endpointId: z.string().trim().min(1).optional(),
    success: z.boolean(),
    error: PreviewErrorCodeSchema.optional(),
    message: SharedOptionalStringSchema,
  })
  .strict();

export const SESSION_HISTORY_READ_MAX_RANGE = 500;
export const SESSION_HISTORY_READ_MAX_PAGE = 500;
export const SESSION_HISTORY_SUBSCRIPTION_LEASE_MS = 45_000;
export const SESSION_HISTORY_SUBSCRIPTION_TIMEOUT_MS = 55_000;
export const SESSION_HISTORY_SUBSCRIPTION_MAX_DELTA_BYTES = 16 * 1024;
export const SESSION_HISTORY_SUBSCRIPTION_MAX_PUBLICATIONS = 64;

export const SessionHistoryReadQuerySchema = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('readMetadata') }).strict(),
    z.object({ kind: z.literal('readLatestGoal') }).strict(),
    z
      .object({
        kind: z.literal('readTranscript'),
        limit: z.number().int().nonnegative().optional(),
        reverse: z.boolean().optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('readQuerySnapshot'),
        from: z.number().int().nonnegative().optional(),
        to: z.number().int().nonnegative().optional(),
        transcriptVisibility: z.boolean().optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('readSelection'),
        positions: z.array(z.number().int().nonnegative()),
        token: z.string().regex(/^[a-f0-9]{64}$/),
        transcriptVisibility: z.boolean().optional(),
      })
      .strict(),
    z
      .object({ kind: z.literal('readReplayPrompt'), excludeTurnId: z.string().optional() })
      .strict(),
    z
      .object({
        kind: z.literal('readQuery'),
        from: z.number().int().nonnegative(),
        to: z.number().int().nonnegative(),
        transcriptVisibility: z.boolean().optional(),
        atCheckpoint: z.string().min(1).max(1024).optional(),
      })
      .strict(),
    z.object({ kind: z.literal('count'), withCheckpoint: z.literal(true).optional() }).strict(),
    z.object({ kind: z.literal('readAt'), position: z.number().int().nonnegative() }).strict(),
    z
      .object({
        kind: z.literal('readTurn'),
        turnId: SharedTrimmedNonEmptyStringSchema,
        atCheckpoint: z.string().min(1).max(1024).optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('readTurns'),
        turnIds: z.array(SharedTrimmedNonEmptyStringSchema).max(500),
        atCheckpoint: z.string().min(1).max(1024).optional(),
      })
      .strict(),
    z.object({ kind: z.literal('inputAcceptance'), entry: z.unknown() }).strict(),
    z
      .object({
        kind: z.literal('readRange'),
        atCheckpoint: z.string().min(1).max(1024).optional(),
        from: z.number().int().nonnegative(),
        to: z.number().int().nonnegative(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('readDirectory'),
        atCheckpoint: z.string().min(1).max(1024).optional(),
        from: z.number().int().nonnegative(),
        to: z.number().int().nonnegative(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('readLatestPage'),
        limit: z.number().int().positive().max(SESSION_HISTORY_READ_MAX_PAGE),
        withCheckpoint: z.boolean().optional(),
        cursorAddressed: z.literal(true).optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('readOlderPage'),
        cursor: z.string().min(1),
        limit: z.number().int().positive().max(SESSION_HISTORY_READ_MAX_PAGE),
        withCheckpoint: z.boolean().optional(),
        cursorAddressed: z.literal(true).optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('readOldestPage'),
        limit: z.number().int().positive().max(SESSION_HISTORY_READ_MAX_PAGE),
        withCheckpoint: z.boolean().optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('readNewerPage'),
        cursor: z.string().min(1),
        limit: z.number().int().positive().max(SESSION_HISTORY_READ_MAX_PAGE),
        withCheckpoint: z.boolean().optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('readChanges'),
        checkpoint: z.string().min(1).max(1024),
        includeBodiesFrom: z.number().int().nonnegative().optional(),
        includeBodies: z.boolean().optional(),
        latestLimit: z.number().int().positive().max(SESSION_HISTORY_READ_MAX_PAGE).optional(),
        withPatches: z.literal(true).optional(),
      })
      .strict(),
    z.object({ kind: z.literal('readAll') }).strict(),
    z
      .object({ kind: z.literal('readTurnOutput'), userTurnId: SharedTrimmedNonEmptyStringSchema })
      .strict(),
  ])
  .superRefine((value, ctx) => {
    if (value.kind === 'readQuerySnapshot') {
      if (value.from !== undefined && value.to !== undefined && value.to < value.from)
        ctx.addIssue({ code: 'custom', path: ['to'], message: 'Invalid history query range' });
      return;
    }
    if (value.kind !== 'readRange' && value.kind !== 'readDirectory' && value.kind !== 'readQuery')
      return;
    if (value.to < value.from) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['to'],
        message: 'History read range end must not precede its start',
      });
    } else if (value.to - value.from > SESSION_HISTORY_READ_MAX_RANGE) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['to'],
        message: `History read range cannot exceed ${SESSION_HISTORY_READ_MAX_RANGE} rows`,
      });
    }
  });

export const SessionHistoryReadRequestSchema = z
  .object({
    type: z.literal('session/history-read'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    sessionId: SessionIdSchema,
    query: SessionHistoryReadQuerySchema,
  })
  .strict();

/**
 * History changes name logical identities or structural positions. Read replies
 * bind the requested result and bounded page bodies to one durable revision;
 * the renderer validates logical turn fields while retaining future fields.
 */
export const SessionHistoryChangeSchema = z
  .discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('structure'),
        from: z.number().int().nonnegative().optional(),
        to: z.number().int().nonnegative().optional(),
        ids: z.array(SharedTrimmedNonEmptyStringSchema).optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('changed'),
        ids: z.array(SharedTrimmedNonEmptyStringSchema),
      })
      .strict(),
  ])
  .superRefine((value, ctx) => {
    if (value.kind !== 'structure') return;
    if ((value.from === undefined) !== (value.to === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['to'],
        message: 'Structure range bounds must be provided together',
      });
      return;
    }
    if (value.from !== undefined && value.to !== undefined && value.to < value.from) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['to'],
        message: 'Structure range end must not precede its start',
      });
    }
  });

export const SessionHistoryChangesSchema = z.discriminatedUnion('state', [
  z
    .object({
      state: z.literal('ready'),
      checkpoint: z.string().min(1).max(1024),
      from: z.number().int().nonnegative().optional(),
      structure: z.literal(true).optional(),
      ids: z.array(SharedTrimmedNonEmptyStringSchema),
      removedIds: z.array(SharedTrimmedNonEmptyStringSchema).optional(),
      patches: z
        .object({
          baseCheckpoint: z.string().min(1).max(1024),
          turns: z
            .array(
              z
                .object({
                  turnId: SharedTrimmedNonEmptyStringSchema,
                  operations: z.array(SessionHistoryContentPatchSchema).min(1).max(256),
                })
                .strict()
            )
            .max(500)
            .refine(
              (turns) => new Set(turns.map((turn) => turn.turnId)).size === turns.length,
              'Duplicate history patch turn'
            ),
        })
        .strict()
        .optional(),
      bodies: z
        .object({
          changed: z.array(z.unknown()),
          from: z.number().int().nonnegative().optional(),
          suffix: z.array(z.unknown()).optional(),
          latestPage: z.unknown().optional(),
          latestTurns: z.array(z.unknown()).optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z.object({ state: z.literal('reset'), checkpoint: z.string().min(1).max(1024) }).strict(),
]);

export const SessionHistoryReadResponseSchema = z
  .object({
    type: z.literal('session/history-read_response'),
    retryReason: z.literal('superseded').optional(),
    sessionId: SessionIdSchema,
    success: z.boolean(),
    result: z.unknown().optional(),
    historyRevision: z.number().int().nonnegative().optional(),
    historyCount: z.number().int().nonnegative().optional(),
    historyChange: SessionHistoryChangeSchema.nullable().optional(),
    pageTurns: z.array(z.unknown()).optional(),
    error: SharedOptionalStringSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.success && !Object.hasOwn(value, 'result')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['result'],
        message: 'Successful history read must include a result',
      });
    }
    if (value.success && value.historyRevision === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['historyRevision'],
        message: 'Successful history read must identify its durable revision',
      });
    }
  });

export const SessionHistorySubscriptionSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('open'),
      id: z.uuid(),
      checkpoint: z.string().min(1).max(1024).optional(),
      includeBodiesFrom: z.number().int().nonnegative().optional(),
      includeBodies: z.boolean().optional(),
      latestLimit: z.number().int().positive().max(SESSION_HISTORY_READ_MAX_PAGE).optional(),
      withPatches: z.literal(true).optional(),
    })
    .strict(),
  z.object({ action: z.literal('close'), id: z.uuid() }).strict(),
]);

export const SessionHistorySubscriptionRequestSchema = z
  .object({
    type: z.literal('session/history-subscription'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    sessionId: SessionIdSchema,
    subscription: SessionHistorySubscriptionSchema,
  })
  .strict();

const historySubscriptionResponse = z.object({
  type: z.literal('session/history-subscription_response'),
  sessionId: SessionIdSchema,
  subscriptionId: z.uuid(),
});

export const SessionHistorySubscriptionResponseSchema = z.discriminatedUnion('event', [
  historySubscriptionResponse
    .extend({
      event: z.literal('publication'),
      publication: z
        .object({
          checkpoint: z.string().min(1).max(1024),
          revision: z.number().int().nonnegative(),
          delta: z
            .object({
              baseCheckpoint: z.string().min(1).max(1024),
              includeBodiesFrom: z.number().int().nonnegative().optional(),
              includeBodies: z.boolean().optional(),
              latestLimit: z
                .number()
                .int()
                .positive()
                .max(SESSION_HISTORY_READ_MAX_PAGE)
                .optional(),
              withPatches: z.literal(true).optional(),
              response: SessionHistoryReadResponseSchema,
            })
            .strict()
            .optional(),
        })
        .strict(),
    })
    .strict(),
  historySubscriptionResponse
    .extend({
      event: z.literal('closed'),
      error: SharedOptionalStringSchema,
    })
    .strict(),
]);

export const SessionHistoryWriteOperationSchema = z.enum([
  'append',
  'accept_input',
  'accept_input_and_dispatch',
  'replace',
  'respond_permission',
  'apply_action',
  'replace_editable_tail',
  'apply_import',
  'copy_history',
]);

export const SessionHistoryWriteRequestSchema = z
  .object({
    type: z.literal('session/history-write'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    sessionId: SessionIdSchema,
    operation: SessionHistoryWriteOperationSchema,
    payload: z.unknown(),
  })
  .strict();

export const SessionHistoryWriteResponseSchema = z
  .object({
    type: z.literal('session/history-write_response'),
    sessionId: SessionIdSchema,
    operation: SessionHistoryWriteOperationSchema,
    success: z.boolean(),
    result: z.unknown().optional(),
    historyRevision: z.number().int().nonnegative().optional(),
    historyCount: z.number().int().nonnegative().optional(),
    historyChange: z.union([SessionHistoryChangeSchema, z.null()]).optional(),
    error: SharedOptionalStringSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.success &&
      (value.historyRevision === undefined || value.historyChange === undefined)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['historyRevision'],
        message: 'Successful session history writes must include a change receipt',
      });
    }
  });

export const LocalSessionControlRequestSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('machine/dsh-providers'), machineId: MachineIdSchema }).strict(),
  SessionCreateRequestSchema,
  SessionChatRequestSchema,
  SessionCancelRequestSchema,
  SessionSteerRequestSchema,
  MachineStatusRequestSchema,
  MachinePingRequestSchema,
  MachineRestartRequestSchema,
  MachineUpgradeRequestSchema,
  MachineProviderRateLimitsRefreshRequestSchema,
  MachineAcpCapabilitiesRefreshRequestSchema,
  MachineAcpAuthenticateRequestSchema,
  MachineAcpBinaryStatusRequestSchema,
  MachineAcpBinaryInstallRequestSchema,
  SessionImageUploadRequestSchema,
  SessionFileUploadRequestSchema,
  SessionFileSendLocalRequestSchema,
  SessionImagePrepareLocalRequestSchema,
  SessionImageResolveLocalRequestSchema,
  TodayAssetStoreLocalRequestSchema,
  TodayAssetResolveLocalRequestSchema,
  SessionAttachmentPrepareRequestSchema,
  SessionHistoryReadRequestSchema,
  SessionHistorySubscriptionRequestSchema,
  SessionHistoryWriteRequestSchema,
  PreviewCandidateReportRequestSchema,
  SessionPreviewCreateRequestSchema,
  SessionPreviewRevokeRequestSchema,
  SessionPreviewStatusRequestSchema,
  z
    .object({
      type: z.literal('session/bot-diagnostics'),
      machineId: MachineIdSchema,
      workspaceId: WorkspaceIdSchema,
      sessionId: SessionIdSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('session/bot-triggers'),
      machineId: MachineIdSchema,
      workspaceId: WorkspaceIdSchema,
      sessionId: SessionIdSchema,
      action: BotTriggerActionSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('session/bot-inbox'),
      machineId: MachineIdSchema,
      workspaceId: WorkspaceIdSchema,
      sessionId: SessionIdSchema,
      action: BotInboxHumanActionSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('session/bot-question'),
      machineId: MachineIdSchema,
      workspaceId: WorkspaceIdSchema,
      sessionId: SessionIdSchema,
      action: BotQuestionHumanActionSchema,
    })
    .strict(),
]);

export const SessionBotRequestsResponseSchema = z
  .object({
    type: z.literal('session/bot-requests_response'),
    sessionId: SessionIdSchema,
    ok: z.boolean(),
    error: z.string().optional(),
    code: z.enum(BOT_COLLAB_ACTION_ERROR_CODES).optional(),
    requestId: z.string().optional(),
    status: z.enum(BOT_COLLAB_REQUEST_STATUSES).optional(),
    draftReplyText: z.string().optional(),
    draftTruncated: z.boolean().optional(),
  })
  .strict();

export const SessionBotTriggersResponseSchema = z
  .object({
    type: z.literal('session/bot-triggers_response'),
    sessionId: SessionIdSchema,
    ok: z.boolean(),
    error: z.string().optional(),
    triggerId: z.string().optional(),
    connectionId: z.string().optional(),
    matchedCount: z.number().optional(),
    remoteBotName: z.string().optional(),
    remoteBotId: z.string().optional(),
    connectors: BotConnectorStatusSummarySchema.optional(),
    pluginManifests: z.array(ConnectorPluginManifestSchema).optional(),
    lastCheckAtByTriggerId: z.record(z.string(), z.number()).optional(),
    triggers: z.array(BotTriggerDocSchema).optional(),
    connections: z.array(BotConnectionDocSchema).optional(),
    connectionRuntimeById: z.record(z.string(), BotConnectionRuntimeStatusSchema).optional(),
    pendingPairings: z.array(BotConnectionPendingPairingSchema).optional(),
    channelContexts: z.array(BotChannelContextSummarySchema).optional(),
    knownGroups: z.array(BotConnectionGroupSummarySchema).optional(),
  })
  .strict();

export const LocalSessionControlResponseSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('machine/dsh-providers_response'),
      providers: z.array(z.object({ id: z.string().min(1), name: SharedStringSchema }).strict()),
    })
    .strict(),
  SessionCreateAckSchema,
  SessionCreateResponseSchema,
  SessionChatAckSchema,
  SessionChatResponseSchema,
  SessionCancelResponseSchema,
  SessionSteerResponseSchema,
  SessionGoalResponseSchema,
  MachineStatusResponseSchema,
  MachinePingResponseSchema,
  MachineRestartResponseSchema,
  MachineUpgradeResponseSchema,
  MachineProviderRateLimitsRefreshResponseSchema,
  MachineAcpCapabilitiesRefreshResponseSchema,
  MachineAcpAuthenticateResponseSchema,
  MachineAcpAuthenticationProgressMessageSchema,
  MachineAcpBinaryStatusResponseSchema,
  MachineAcpBinaryInstallResponseSchema,
  MachineAcpBinaryProgressMessageSchema,
  SessionImageUploadResponseSchema,
  SessionFileUploadResponseSchema,
  SessionFileSendLocalResponseSchema,
  SessionImagePrepareLocalResponseSchema,
  SessionImageResolveLocalResponseSchema,
  TodayAssetStoreLocalResponseSchema,
  TodayAssetResolveLocalResponseSchema,
  SessionAttachmentPrepareResponseSchema,
  SessionHistoryReadResponseSchema,
  SessionHistorySubscriptionResponseSchema,
  SessionHistoryWriteResponseSchema,
  PreviewCandidateReportResponseSchema,
  SessionPreviewCreateResponseSchema,
  SessionPreviewRevokeResponseSchema,
  SessionPreviewStatusResponseSchema,
  z
    .object({
      type: z.literal('session/bot-diagnostics_response'),
      sessionId: SessionIdSchema,
      observedAt: z.number(),
      cursors: z.array(
        z
          .object({
            targetSessionId: z.string(),
            latestUserMsgId: z.string().optional(),
            lastMessageAt: z.number(),
            statusSignature: z.string(),
            prSignature: z.string(),
            updatedAt: z.number(),
          })
          .strict()
      ),
      lastTurnDelta: z
        .object({
          userTurnId: z.string(),
          deltaText: z.string(),
          updatedAt: z.number(),
        })
        .strict()
        .optional(),
      operations: z.array(
        z
          .object({
            operationId: z.string(),
            kind: z.string(),
            state: z.enum(['active', 'finished']),
            createdAt: z.string(),
            finishedAt: z.string().optional(),
            targets: z.array(
              z
                .object({
                  sessionId: z.string().optional(),
                  status: z.string(),
                })
                .strict()
            ),
          })
          .strict()
      ),
      waits: z.array(
        z
          .object({
            id: z.string(),
            reason: z.string().optional(),
            program: z.string().optional(),
            state: z.string(),
            checks: z.number(),
            consecutiveErrors: z.number(),
            lastError: z.string().optional(),
            nextCheckAt: z.number(),
            expiresAt: z.number().optional(),
            reads: z.array(z.string()).optional(),
            continuation: z
              .object({
                state: z.string(),
                reason: z.string().optional(),
              })
              .strict()
              .optional(),
          })
          .strict()
      ),
    })
    .strict(),
  SessionBotTriggersResponseSchema,
  z
    .object({
      type: z.literal('session/bot-inbox_response'),
      sessionId: SessionIdSchema,
      ok: z.boolean(),
      error: z.string().optional(),
      cardId: z.string().optional(),
      card: BotInboxCardDocSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('session/bot-question_response'),
      sessionId: SessionIdSchema,
      ok: z.boolean(),
      error: z.string().optional(),
      questionId: z.string().optional(),
      question: z.unknown().optional(),
    })
    .strict(),
]);

const LocalProjectNameSchema = z
  .string()
  .transform((name) => normalizeLocalProjectName(name) ?? '')
  .pipe(z.string().min(1).max(LOCAL_PROJECT_NAME_MAX_LENGTH));

export const LocalProjectAddRequestSchema = z
  .object({
    type: z.literal('local-project/add'),
    machineId: MachineIdSchema,
    rootPath: SharedTrimmedNonEmptyStringSchema,
    name: LocalProjectNameSchema.optional(),
    workspace: z.string().trim().min(1).optional(),
    allWorkspaces: z.boolean().optional(),
  })
  .strict();

export const LocalProjectPrepareAddRequestSchema = z
  .object({
    type: z.literal('local-project/prepare-add'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    rootPath: SharedTrimmedNonEmptyStringSchema,
    inspect: z.boolean().optional(),
  })
  .strict();

export const LocalProjectListRootsRequestSchema = z
  .object({
    type: z.literal('local-project/list-roots'),
    machineId: MachineIdSchema,
  })
  .strict();

export const LocalProjectBrowseDirRequestSchema = z
  .object({
    type: z.literal('local-project/browse-dir'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema.optional(),
    absolutePath: z.string().trim().min(1).optional(),
    showHidden: z.boolean().optional(),
    limit: z.number().int().positive().optional(),
    cursor: z.string().trim().min(1).optional(),
  })
  .strict();

export const LocalProjectCreateDirectoryRequestSchema = z
  .object({
    type: z.literal('local-project/create-directory'),
    machineId: MachineIdSchema.refine((id) => id.trim().length > 0),
    workspaceId: WorkspaceIdSchema.refine((id) => id.trim().length > 0),
    parentPath: z.string().min(1),
    name: z.string().min(1),
  })
  .strict();

export const LocalProjectDeleteRequestSchema = z
  .object({
    type: z.literal('local-project/delete'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    localProjectId: LocalProjectIdSchema,
    requestedByUserId: z.string().trim().min(1).optional(),
  })
  .strict();

export const LocalProjectRenameRequestSchema = z
  .object({
    type: z.literal('local-project/rename'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    localProjectId: LocalProjectIdSchema,
    name: LocalProjectNameSchema,
  })
  .strict();

export const LocalProjectRemovalPreflightRequestSchema = z
  .object({
    type: z.literal('local-project/removal-preflight'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    localProjectId: LocalProjectIdSchema,
    requestedByUserId: z.string().trim().min(1).optional(),
  })
  .strict();

export const LocalProjectListRequestSchema = z
  .object({
    type: z.literal('local-project/list'),
    machineId: MachineIdSchema,
  })
  .strict();

export const LocalProjectGitStateRequestSchema = z
  .object({
    type: z.literal('local-project/git-state'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    localProjectId: LocalProjectIdSchema,
  })
  .strict();

export const LocalProjectListBranchesRequestSchema = z
  .object({
    type: z.literal('local-project/list-branches'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    localProjectId: LocalProjectIdSchema,
    query: z.string().max(256).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    cursor: z.string().trim().min(1).max(512).optional(),
    requestedByUserId: z.string().trim().min(1).optional(),
  })
  .strict();

export const LocalProjectListFilesRequestSchema = z
  .object({
    type: z.literal('local-project/list-files'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    localProjectId: LocalProjectIdSchema,
    maxFiles: z.number().int().positive().optional(),
    requestedByUserId: z.string().trim().min(1).optional(),
  })
  .strict();

export const LocalProjectSearchFilesRequestSchema = z
  .object({
    type: z.literal('local-project/search-files'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    localProjectId: LocalProjectIdSchema,
    query: SharedStringSchema,
    limit: z.number().int().positive().optional(),
    requestedByUserId: z.string().trim().min(1).optional(),
  })
  .strict();

export const LocalProjectListDirRequestSchema = z
  .object({
    type: z.literal('local-project/list-dir'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    localProjectId: LocalProjectIdSchema,
    relativePath: SharedStringSchema,
    limit: z.number().int().positive().optional(),
    requestedByUserId: z.string().trim().min(1).optional(),
  })
  .strict();

export const LocalProjectListSkillsRequestSchema = z
  .object({
    type: z.literal('local-project/list-skills'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    localProjectId: LocalProjectIdSchema,
    skillDirs: z.array(SharedTrimmedNonEmptyStringSchema),
    knownFingerprint: SharedOptionalStringSchema,
    includeDisplayNames: z.boolean().optional(),
    requestedByUserId: z.string().trim().min(1).optional(),
  })
  .strict();

export const LocalProjectListGlobalSkillsRequestSchema = z
  .object({
    type: z.literal('local-project/list-global-skills'),
    magpieGatewayUrl: z.string().refine(isMagpieGatewayUrl).optional(),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    knownFingerprint: SharedOptionalStringSchema,
    includeDisplayNames: z.boolean().optional(),
    requestedByUserId: z.string().trim().min(1).optional(),
  })
  .strict();

export const LocalProjectReadFileRequestSchema = z
  .object({
    type: z.literal('local-project/read-file'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    localProjectId: LocalProjectIdSchema,
    relativePath: SharedStringSchema,
    maxBytes: z.number().int().positive().optional(),
    requestedByUserId: z.string().trim().min(1).optional(),
  })
  .strict();

export const LocalProjectCheckoutBranchRequestSchema = z
  .object({
    type: z.literal('local-project/checkout-branch'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    localProjectId: LocalProjectIdSchema,
    branchName: SharedStringSchema,
  })
  .strict();

export const LocalProjectGetWorktreeSetupRequestSchema = z
  .object({
    type: z.literal('local-project/get-worktree-setup'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    localProjectId: LocalProjectIdSchema,
    requestedByUserId: z.string().trim().min(1).optional(),
  })
  .strict();

export const LocalProjectSetWorktreeSetupRequestSchema = z
  .object({
    type: z.literal('local-project/set-worktree-setup'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    localProjectId: LocalProjectIdSchema,
    config: WorktreeSetupScriptConfigSchema,
    requestedByUserId: z.string().trim().min(1).optional(),
  })
  .strict();

export const LocalProjectGetWorktreeCleanupRequestSchema = z
  .object({
    type: z.literal('local-project/get-worktree-cleanup'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    localProjectId: LocalProjectIdSchema,
    requestedByUserId: z.string().trim().min(1).optional(),
  })
  .strict();

export const LocalProjectSetWorktreeCleanupRequestSchema = z
  .object({
    type: z.literal('local-project/set-worktree-cleanup'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    localProjectId: LocalProjectIdSchema,
    config: WorktreeCleanupScriptConfigSchema,
    requestedByUserId: z.string().trim().min(1).optional(),
  })
  .strict();

export const LocalProjectHistoryProviderSchema = z
  .object({
    agentConfigId: AgentConfigIdSchema.refine((id) => id.trim().length > 0).optional(),
    cliType: AgentConfigCliTypeSchema,
    agentType: SharedTrimmedNonEmptyStringSchema,
  })
  .strict();

export const LocalProjectSyncHistoryRequestSchema = z
  .object({
    type: z.literal('local-project/sync-history'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    localProjectId: LocalProjectIdSchema,
    provider: LocalProjectHistoryProviderSchema,
    requestedByUserId: z.string().trim().min(1).optional(),
  })
  .strict();

export const LocalProjectImportHistoryRequestSchema = z
  .object({
    type: z.literal('local-project/import-history'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    localProjectId: LocalProjectIdSchema,
    provider: LocalProjectHistoryProviderSchema,
    acpSessionIds: z.array(ACPSessionIdSchema),
    requestedByUserId: z.string().trim().min(1).optional(),
  })
  .strict();

export const LocalProjectResolveHistoryConflictRequestSchema = z
  .object({
    type: z.literal('local-project/resolve-history-conflict'),
    machineId: MachineIdSchema,
    workspaceId: WorkspaceIdSchema,
    localProjectId: LocalProjectIdSchema,
    provider: LocalProjectHistoryProviderSchema,
    sessionId: SessionIdSchema,
    acpSessionId: ACPSessionIdSchema,
    requestedByUserId: z.string().trim().min(1).optional(),
  })
  .strict();

export const WorktreeListFilesRequestSchema = z
  .object({
    type: z.literal('worktree/list-files'),
    machineId: MachineIdSchema,
    repoFullName: SharedTrimmedNonEmptyStringSchema,
    sessionId: SessionIdSchema,
    maxFiles: z.number().int().positive().optional(),
  })
  .strict();

export const WorktreeReadFileRequestSchema = z
  .object({
    type: z.literal('worktree/read-file'),
    machineId: MachineIdSchema,
    repoFullName: SharedTrimmedNonEmptyStringSchema,
    sessionId: SessionIdSchema,
    relativePath: SharedStringSchema,
    maxBytes: z.number().int().positive().optional(),
  })
  .strict();

export const LocalProjectControlRequestSchema = z.discriminatedUnion('type', [
  LocalProjectAddRequestSchema,
  LocalProjectPrepareAddRequestSchema,
  LocalProjectListRootsRequestSchema,
  LocalProjectBrowseDirRequestSchema,
  LocalProjectCreateDirectoryRequestSchema,
  LocalProjectDeleteRequestSchema,
  LocalProjectRenameRequestSchema,
  LocalProjectRemovalPreflightRequestSchema,
  LocalProjectListRequestSchema,
  LocalProjectGitStateRequestSchema,
  LocalProjectListBranchesRequestSchema,
  LocalProjectListFilesRequestSchema,
  LocalProjectSearchFilesRequestSchema,
  LocalProjectListDirRequestSchema,
  LocalProjectListSkillsRequestSchema,
  LocalProjectListGlobalSkillsRequestSchema,
  LocalProjectReadFileRequestSchema,
  LocalProjectCheckoutBranchRequestSchema,
  LocalProjectGetWorktreeSetupRequestSchema,
  LocalProjectSetWorktreeSetupRequestSchema,
  LocalProjectGetWorktreeCleanupRequestSchema,
  LocalProjectSetWorktreeCleanupRequestSchema,
  LocalProjectSyncHistoryRequestSchema,
  LocalProjectImportHistoryRequestSchema,
  LocalProjectResolveHistoryConflictRequestSchema,
  WorktreeListFilesRequestSchema,
  WorktreeReadFileRequestSchema,
]);

const LocalProjectFileListResultSchema = z
  .object({
    paths: z.array(SharedStringSchema),
    truncated: z.boolean(),
  })
  .strict();

const LocalProjectFileReadResultSchema = z
  .object({
    path: SharedStringSchema,
    content: SharedStringSchema,
    truncated: z.boolean(),
    encoding: z.enum(['utf8', 'base64']).optional(),
  })
  .strict();

const LocalProjectDirectoryListResultSchema = z
  .object({
    entries: z.array(
      z
        .object({
          name: SharedStringSchema,
          type: z.enum(['file', 'directory']),
        })
        .strict()
    ),
    truncated: z.boolean(),
  })
  .strict();

const ProjectSkillLockfileMetaSchema = z
  .object({
    source: SharedStringSchema,
    sourceType: SharedStringSchema,
    ref: SharedOptionalStringSchema,
    commit: SharedOptionalStringSchema,
    skillPath: SharedOptionalStringSchema,
  })
  .strict();

const ProjectSkillSchema = z
  .object({
    id: SharedStringSchema,
    name: SharedStringSchema,
    displayName: SharedOptionalStringSchema,
    description: SharedOptionalStringSchema,
    version: SharedOptionalStringSchema,
    author: SharedOptionalStringSchema,
    relativePath: SharedStringSchema,
    absolutePath: SharedOptionalStringSchema,
    isSymlink: z.boolean(),
    symlinkTarget: SharedOptionalStringSchema,
    content: SharedOptionalStringSchema,
    lockfile: ProjectSkillLockfileMetaSchema.optional(),
  })
  .strict();

const ProjectSkillGroupSchema = z
  .object({
    scope: z.enum(['project', 'global', 'system']),
    dir: SharedStringSchema,
    sourceKind: z.enum(['directory', 'lockfile']).optional(),
    skills: z.array(ProjectSkillSchema),
    truncated: z.boolean(),
    skippedExternalSymlinks: z.number().int().nonnegative().optional(),
    error: SharedOptionalStringSchema,
  })
  .strict();

const ProjectSkillsResultSchema = z
  .object({
    groups: z.array(ProjectSkillGroupSchema),
    contentFingerprint: SharedOptionalStringSchema,
    unchanged: z.boolean().optional(),
  })
  .strict();

const LocalProjectBrowseRootsResultSchema = z
  .object({
    platform: z.enum(['darwin', 'linux', 'win32']),
    pathSeparator: z.enum(['/', '\\']),
    homeDir: SharedStringSchema,
    drives: z.array(SharedStringSchema).optional(),
  })
  .strict();

const LocalProjectBrowseDirectoryResultSchema = z
  .object({
    path: SharedStringSchema,
    parentPath: z.string().nullable(),
    entries: z.array(
      z
        .object({
          name: SharedStringSchema,
          absolutePath: SharedStringSchema,
          isSymlink: z.boolean(),
          hidden: z.boolean(),
          hints: z
            .object({
              git: z.boolean().optional(),
            })
            .strict()
            .optional(),
          registeredProjectId: LocalProjectIdSchema.optional(),
          error: z.literal('unreadable').optional(),
        })
        .strict()
    ),
    truncated: z.boolean(),
    nextCursor: SharedOptionalStringSchema,
  })
  .strict();

export const LocalProjectGitStateSchema = z.discriminatedUnion('git', [
  z
    .object({
      git: z.literal(true),
      branches: z.array(SharedStringSchema),
      currentBranch: z.string().nullable(),
      defaultBranch: z.string().nullable(),
      githubRepoFullName: z.string().nullable(),
      remoteRepo: RemoteRepoRefSchema.nullable().optional(),
      unmatchedRemoteHost: z.string().nullable().optional(),
      workingTree: z
        .object({
          upstream: z
            .object({
              ahead: z.number().int().nonnegative(),
              behind: z.number().int().nonnegative(),
            })
            .optional(),
          clean: z.boolean(),
          staged: z.boolean(),
          unstaged: z.boolean(),
          untracked: z.boolean(),
          conflicted: z.boolean(),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      git: z.literal(false),
    })
    .strict(),
]);

export const LocalProjectBranchListResultSchema = z.discriminatedUnion('git', [
  z
    .object({
      git: z.literal(true),
      currentBranch: z.string().nullable(),
      defaultBranch: z.string().nullable(),
      pinnedBranches: z.array(SharedStringSchema),
      branches: z.array(SharedStringSchema),
      truncated: z.boolean(),
      nextCursor: SharedOptionalStringSchema,
      totalCount: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      git: z.literal(false),
    })
    .strict(),
]);

const LocalProjectCheckoutBranchResultSchema = z.union([
  z
    .object({
      success: z.literal(true),
      currentBranch: SharedStringSchema,
    })
    .strict(),
  z
    .object({
      success: z.literal(false),
      error: SharedStringSchema,
    })
    .strict(),
]);

const LocalProjectHistorySyncSummarySchema = z
  .object({
    listed: z.number().int().nonnegative(),
    imported: z.number().int().nonnegative(),
    refreshed: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
    conflicted: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    failures: z.array(
      z
        .object({
          acpSessionId: SharedStringSchema,
          message: SharedStringSchema,
        })
        .strict()
    ),
  })
  .strict();

const LocalProjectHistoryCatalogItemSchema = z
  .object({
    acpSessionId: SharedStringSchema,
    title: SharedStringSchema,
    updatedAt: SharedOptionalStringSchema,
    importedSessionId: SharedOptionalStringSchema,
    status: z.enum(['available', 'imported', 'sync_conflict']).optional(),
  })
  .strict();

const LocalProjectHistoryCatalogResultSchema = z
  .object({
    listed: z.number().int().nonnegative(),
    lastListedAt: z.number().int().nonnegative(),
    sessions: z.array(LocalProjectHistoryCatalogItemSchema),
  })
  .strict();

const LocalProjectHistoryImportResultSchema = z
  .object({
    summary: LocalProjectHistorySyncSummarySchema,
    catalog: LocalProjectHistoryCatalogResultSchema,
  })
  .strict();

const LocalProjectHistoryConflictResolveResultSchema = z
  .object({
    sessionId: SessionIdSchema,
    acpSessionId: ACPSessionIdSchema,
    status: z.literal('resolved'),
    catalog: LocalProjectHistoryCatalogResultSchema,
  })
  .strict();

const LocalProjectWorktreeCleanupItemSchema = z
  .object({
    sessionId: SessionIdSchema,
    title: SharedStringSchema,
    path: SharedStringSchema,
  })
  .strict();

const LocalProjectWorktreeCleanupFailureSchema = LocalProjectWorktreeCleanupItemSchema.extend({
  message: SharedStringSchema,
}).strict();

const LocalProjectWorktreeCleanupPreflightResultSchema = z
  .object({
    clean: z.array(LocalProjectWorktreeCleanupItemSchema),
    dirty: z.array(LocalProjectWorktreeCleanupItemSchema),
    failed: z.array(LocalProjectWorktreeCleanupFailureSchema),
  })
  .strict();

const LocalProjectControlErrorCodeSchema = z.enum([
  'invalid_request',
  'machine_mismatch',
  'workspace_required',
  'workspace_not_found',
  'daemon_unavailable',
  'local_agent_disabled',
  'access_denied',
  'local_project_not_found',
  'path_invalid',
  'already_exists',
  'execution_failed',
  'invalid_response',
]);

const LocalProjectControlErrorResponseSchema = z
  .object({
    ok: z.literal(false),
    type: z.enum([
      'local-project/add',
      'local-project/prepare-add',
      'local-project/list-roots',
      'local-project/browse-dir',
      'local-project/create-directory',
      'local-project/delete',
      'local-project/rename',
      'local-project/removal-preflight',
      'local-project/list',
      'local-project/git-state',
      'local-project/list-branches',
      'local-project/list-files',
      'local-project/search-files',
      'local-project/list-dir',
      'local-project/list-skills',
      'local-project/list-global-skills',
      'local-project/read-file',
      'local-project/checkout-branch',
      'local-project/get-worktree-setup',
      'local-project/set-worktree-setup',
      'local-project/get-worktree-cleanup',
      'local-project/set-worktree-cleanup',
      'local-project/sync-history',
      'local-project/import-history',
      'local-project/resolve-history-conflict',
      'worktree/list-files',
      'worktree/read-file',
    ]),
    error: LocalProjectControlErrorCodeSchema,
    message: SharedStringSchema,
    data: z.unknown().optional(),
  })
  .strict();

export const LocalProjectControlResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/add'),
      result: z
        .object({
          localProjectId: LocalProjectIdSchema,
          name: SharedStringSchema,
          rootPath: SharedStringSchema,
          workspaceIds: z.array(WorkspaceIdSchema),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/prepare-add'),
      result: z
        .object({
          localProjectId: LocalProjectIdSchema,
          name: SharedStringSchema,
          rootPath: SharedStringSchema,
          alreadyRegistered: z.boolean(),
          inspection: ProjectLocalMemberProbeSchema.optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/list-roots'),
      result: LocalProjectBrowseRootsResultSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/browse-dir'),
      result: LocalProjectBrowseDirectoryResultSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/create-directory'),
      result: z.object({ path: z.string().min(1) }).strict(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/delete'),
      result: z
        .object({
          localProjectId: LocalProjectIdSchema,
          name: SharedStringSchema,
          rootPath: SharedStringSchema,
          workspaceIds: z.array(WorkspaceIdSchema),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/rename'),
      result: z
        .object({
          localProjectId: LocalProjectIdSchema,
          name: SharedStringSchema,
          rootPath: SharedStringSchema,
          workspaceIds: z.array(WorkspaceIdSchema),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/removal-preflight'),
      result: LocalProjectWorktreeCleanupPreflightResultSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/list'),
      result: z
        .object({
          workspaces: z.array(
            z
              .object({
                workspaceId: WorkspaceIdSchema,
                workspaceName: SharedStringSchema,
                projects: z.array(
                  z
                    .object({
                      localProjectId: LocalProjectIdSchema,
                      name: SharedStringSchema,
                      rootPath: SharedStringSchema,
                    })
                    .strict()
                ),
              })
              .strict()
          ),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/git-state'),
      result: LocalProjectGitStateSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/list-branches'),
      result: LocalProjectBranchListResultSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/list-files'),
      result: LocalProjectFileListResultSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/search-files'),
      result: LocalProjectFileListResultSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/list-dir'),
      result: LocalProjectDirectoryListResultSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/list-skills'),
      result: ProjectSkillsResultSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/list-global-skills'),
      result: ProjectSkillsResultSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/read-file'),
      result: LocalProjectFileReadResultSchema.nullable(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/checkout-branch'),
      result: LocalProjectCheckoutBranchResultSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/get-worktree-setup'),
      result: WorktreeSetupScriptConfigSchema.nullable(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/set-worktree-setup'),
      result: WorktreeSetupScriptConfigSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/get-worktree-cleanup'),
      result: WorktreeCleanupScriptConfigSchema.nullable(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/set-worktree-cleanup'),
      result: WorktreeCleanupScriptConfigSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/sync-history'),
      result: LocalProjectHistoryCatalogResultSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/import-history'),
      result: LocalProjectHistoryImportResultSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('local-project/resolve-history-conflict'),
      result: LocalProjectHistoryConflictResolveResultSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('worktree/list-files'),
      result: LocalProjectFileListResultSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      type: z.literal('worktree/read-file'),
      result: LocalProjectFileReadResultSchema.nullable(),
    })
    .strict(),
  LocalProjectControlErrorResponseSchema,
]);

export const ClientToServerSchema = z.discriminatedUnion('type', [
  SessionCreateRequestSchema,
  SessionChatRequestSchema,
  SessionCancelRequestSchema,
  PermissionResponseMessageSchema,
  MachineStatusRequestSchema,
  MachinePingRequestSchema,
  MachineRestartRequestSchema,
  MachineUpgradeRequestSchema,
  MachineProviderRateLimitsRefreshRequestSchema,
  MachineAcpCapabilitiesRefreshRequestSchema,
  MachineAcpAuthenticateRequestSchema,
  MachineAcpBinaryStatusRequestSchema,
  MachineAcpBinaryInstallRequestSchema,
]);

export const ServerToClientSchema = z.discriminatedUnion('type', [
  SessionCreateResponseSchema,
  SessionCreateAckSchema,
  SessionChatResponseSchema,
  SessionChatAckSchema,
  SessionCancelResponseSchema,
  PermissionRequestMessageSchema,
  MachineStatusResponseSchema,
  MachinePingResponseSchema,
  MachineRestartResponseSchema,
  MachineUpgradeResponseSchema,
  MachineProviderRateLimitsRefreshResponseSchema,
  MachineAcpCapabilitiesRefreshResponseSchema,
  MachineAcpAuthenticateResponseSchema,
  MachineAcpAuthenticationProgressMessageSchema,
  MachineAcpBinaryStatusResponseSchema,
  MachineAcpBinaryInstallResponseSchema,
  MachineAcpBinaryProgressMessageSchema,
]);

export const MachineToServerSchema = z.discriminatedUnion('type', [
  PermissionRequestMessageSchema,
  SessionCreateResponseSchema,
  SessionChatResponseSchema,
  SessionCancelResponseSchema,
  MachineStatusResponseSchema,
  MachinePingResponseSchema,
  MachineRestartResponseSchema,
  MachineUpgradeResponseSchema,
  MachineProviderRateLimitsRefreshResponseSchema,
  MachineAcpCapabilitiesRefreshResponseSchema,
  MachineAcpAuthenticateResponseSchema,
  MachineAcpAuthenticationProgressMessageSchema,
  MachineAcpBinaryStatusResponseSchema,
  MachineAcpBinaryInstallResponseSchema,
  MachineAcpBinaryProgressMessageSchema,
]);

export const ServerToMachineSchema = z.discriminatedUnion('type', [
  SessionCreateRequestSchema,
  SessionChatRequestSchema,
  SessionCancelRequestSchema,
  PermissionResponseMessageSchema,
  MachineStatusRequestSchema,
  MachinePingRequestSchema,
  MachineRestartRequestSchema,
  MachineUpgradeRequestSchema,
  MachineProviderRateLimitsRefreshRequestSchema,
  MachineAcpCapabilitiesRefreshRequestSchema,
  MachineAcpAuthenticateRequestSchema,
  MachineAcpBinaryStatusRequestSchema,
  MachineAcpBinaryInstallRequestSchema,
]);

export const ServerReceiveMessageSchema = z.discriminatedUnion('type', [
  SessionCreateRequestSchema,
  SessionChatRequestSchema,
  SessionCancelRequestSchema,
  PermissionResponseMessageSchema,
  PermissionRequestMessageSchema,
  SessionCreateResponseSchema,
  SessionChatResponseSchema,
  SessionCancelResponseSchema,
  MachineStatusRequestSchema,
  MachineStatusResponseSchema,
  MachinePingRequestSchema,
  MachinePingResponseSchema,
  MachineRestartRequestSchema,
  MachineRestartResponseSchema,
  MachineUpgradeRequestSchema,
  MachineUpgradeResponseSchema,
  MachineProviderRateLimitsRefreshRequestSchema,
  MachineAcpCapabilitiesRefreshRequestSchema,
  MachineProviderRateLimitsRefreshResponseSchema,
  MachineAcpCapabilitiesRefreshResponseSchema,
  MachineAcpAuthenticateRequestSchema,
  MachineAcpAuthenticateResponseSchema,
  MachineAcpAuthenticationProgressMessageSchema,
  MachineAcpBinaryStatusRequestSchema,
  MachineAcpBinaryStatusResponseSchema,
  MachineAcpBinaryInstallRequestSchema,
  MachineAcpBinaryInstallResponseSchema,
  MachineAcpBinaryProgressMessageSchema,
]);

export const ServerSendMessageSchema = z.discriminatedUnion('type', [
  SessionCreateResponseSchema,
  SessionCreateAckSchema,
  SessionChatResponseSchema,
  SessionChatAckSchema,
  SessionCancelResponseSchema,
  PermissionRequestMessageSchema,
  SessionCreateRequestSchema,
  SessionChatRequestSchema,
  SessionCancelRequestSchema,
  PermissionResponseMessageSchema,
  MachineStatusRequestSchema,
  MachineStatusResponseSchema,
  MachinePingRequestSchema,
  MachinePingResponseSchema,
  MachineRestartRequestSchema,
  MachineRestartResponseSchema,
  MachineUpgradeRequestSchema,
  MachineUpgradeResponseSchema,
  MachineProviderRateLimitsRefreshRequestSchema,
  MachineAcpCapabilitiesRefreshRequestSchema,
  MachineProviderRateLimitsRefreshResponseSchema,
  MachineAcpCapabilitiesRefreshResponseSchema,
  MachineAcpAuthenticateRequestSchema,
  MachineAcpAuthenticateResponseSchema,
  MachineAcpAuthenticationProgressMessageSchema,
  MachineAcpBinaryStatusRequestSchema,
  MachineAcpBinaryStatusResponseSchema,
  MachineAcpBinaryInstallRequestSchema,
  MachineAcpBinaryInstallResponseSchema,
  MachineAcpBinaryProgressMessageSchema,
]);

export const RoleSchema = z.enum(['user', 'assistant', 'system']);

export const ToolCallStatusSchema = z.enum(['pending', 'in_progress', 'completed', 'failed']);

export const ToolKindSchema = z.enum([
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'switch_mode',
  'other',
  'bash',
  'computer',
  'write',
  'mcp',
]);

export const WorktreeScriptPhaseSchema = z.enum(['setup', 'cleanup']);

export const PlanEntrySchema = z
  .object({
    id: SharedOptionalStringSchema,
    content: SharedStringSchema,
    priority: z.enum(['high', 'medium', 'low']).optional(),
    status: z.enum(['pending', 'in_progress', 'completed', 'cancelled']).optional(),
  })
  .loose();

const TerminalExitStatusSchema = z
  .object({
    exitCode: z.number().nullable().optional(),
    signal: z.string().nullable().optional(),
  })
  .loose();

const KnownStandardToolContentSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('text'),
      text: SharedStringSchema,
    })
    .loose(),
  z
    .object({
      type: z.literal('image'),
      data: SharedStringSchema,
      mimeType: SharedStringSchema,
      uri: z.string().nullable().optional(),
    })
    .loose(),
  z
    .object({
      type: z.literal('audio'),
      data: SharedStringSchema,
      mimeType: SharedStringSchema,
    })
    .loose(),
  z
    .object({
      type: z.literal('resource_link'),
      uri: SharedStringSchema,
      name: SharedStringSchema,
      title: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
      mimeType: z.string().nullable().optional(),
      size: z.number().nullable().optional(),
    })
    .loose(),
  z
    .object({
      type: z.literal('resource'),
      resource: z.record(SharedStringSchema, z.unknown()),
    })
    .loose(),
]);

const unknownProtocolBlock = (known: z.ZodUnion) => {
  const types = new Set(
    known.options.flatMap((option) =>
      option instanceof z.ZodObject && option.shape.type instanceof z.ZodLiteral
        ? [...option.shape.type.values]
        : []
    )
  );
  return z.object({ type: z.string().refine((type) => !types.has(type)) }).catchall(z.json());
};
const StandardToolContentSchema = z.union([
  KnownStandardToolContentSchema,
  unknownProtocolBlock(KnownStandardToolContentSchema),
]);

const KnownToolCallContentSchema = z.union([
  z
    .object({
      type: z.literal('input'),
      input: z.record(SharedStringSchema, z.unknown()),
    })
    .loose(),
  z
    .object({
      type: z.literal('output'),
      output: z.unknown(),
    })
    .loose(),
  z
    .object({
      type: z.literal('text'),
      text: SharedStringSchema,
    })
    .loose(),
  z
    .object({
      type: z.literal('content'),
      content: StandardToolContentSchema,
    })
    .loose(),
  z
    .object({
      type: z.literal('terminal'),
      terminalId: SharedStringSchema,
    })
    .loose(),
  z
    .object({
      type: z.literal('terminal_command'),
      command: SharedStringSchema,
      args: z.array(SharedStringSchema).optional(),
      cwd: SharedOptionalStringSchema,
      truncated: z.boolean().optional(),
    })
    .loose(),
  z
    .object({
      type: z.literal('terminal_output'),
      output: SharedStringSchema,
      stream: z.enum(['combined', 'stdout', 'stderr']).optional(),
      terminalId: SharedOptionalStringSchema,
      truncated: z.boolean().optional(),
      exitStatus: TerminalExitStatusSchema.optional(),
    })
    .loose(),
  z
    .object({
      type: z.literal('diff'),
      path: SharedStringSchema,
      oldText: z.string().nullable().optional(),
      newText: SharedStringSchema,
    })
    .loose(),
]);
export const ToolCallContentSchema = z.union([
  KnownToolCallContentSchema,
  unknownProtocolBlock(KnownToolCallContentSchema),
]);

export const ToolCallLocationSchema = z
  .object({
    path: SharedStringSchema,
    line: z.number().nullable().optional(),
    _meta: PermissionMetaSchema.optional(),
    startLine: z.number().optional(),
    endLine: z.number().optional(),
    startColumn: z.number().optional(),
    endColumn: z.number().optional(),
  })
  .catchall(z.json());

export const AvailableCommandSchema = z.object({
  name: SharedStringSchema,
  description: SharedOptionalStringSchema,
  input: z
    .object({ hint: SharedStringSchema, _meta: PermissionMetaSchema.optional() })
    .nullable()
    .optional(),
  _meta: PermissionMetaSchema.optional(),
});

export const PermissionRequestInfoSchema = z.object({
  requestId: SharedStringSchema,
  options: z.array(PermissionOptionSchema),
  _meta: PermissionMetaSchema.optional(),
  outcome: PermissionOutcomeSchema.optional(),
});

export const SystemNoticeNameSchema = z.enum([
  'resume_from_external_chat_history',
  'chat_failed',
  'agent_warning',
]);

export const ResumeFromExternalChatHistoryMetaSchema = z.object({
  truncated: z.boolean().optional(),
  terminalOmitted: z.boolean().optional(),
  thinkingOmitted: z.boolean().optional(),
});

export const AgentWarningMetaSchema = z.object({
  message: SharedStringSchema,
  source: SharedOptionalStringSchema,
  branch: SharedOptionalStringSchema,
  machineCondition: z.boolean().optional(),
});

export const MessageItemActorSchema = z.object({
  kind: z.enum(['human', 'agent']),
  agentConfigId: SharedOptionalStringSchema,
  name: SharedOptionalStringSchema,
});

export const TaskProposalMetaSchema = z.object({
  proposalId: SharedTrimmedNonEmptyStringSchema,
  title: SharedStringSchema,
  body: SharedOptionalStringSchema,
  outcome: z.enum(['created', 'dismissed']).optional(),
  taskId: SharedOptionalStringSchema,
  proposedBy: MessageItemActorSchema.optional(),
});

const proposalTimeOfDay = {
  hour: z.number().int().min(0).max(23),
  minute: z.number().int().min(0).max(59),
  timeZone: z.string().min(1).max(100).optional(),
};
/**
 * Largest "every N minutes / hours" step, shared by the editor's Custom field,
 * agent proposals, the CLI and the mobile runtimes. It is the 32-bit signed
 * maximum because Android carries `every` as a Kotlin `Int`; it also keeps
 * `every × unit` an exact JS integer whose first run, from any anchor before
 * year 29,000, stays inside the JS Date range the planner and ledger store.
 * A step that does not divide the clock is stored as an anchored interval.
 */
export const SCHEDULE_CUSTOM_STEP_MAX = 2_147_483_647;
export const SCHEDULE_CUSTOM_MINUTES_MAX = SCHEDULE_CUSTOM_STEP_MAX;
export const SCHEDULE_CUSTOM_HOURS_MAX = SCHEDULE_CUSTOM_STEP_MAX;
export const ScheduleProposalRuleSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('manual') }).strict(),
  z
    .object({
      kind: z.literal('minutes'),
      every: z.number().int().min(1).max(SCHEDULE_CUSTOM_MINUTES_MAX),
    })
    .strict(),
  z
    .object({
      kind: z.literal('hours'),
      every: z.number().int().min(1).max(SCHEDULE_CUSTOM_HOURS_MAX),
    })
    .strict(),
  z.object({ kind: z.literal('daily'), ...proposalTimeOfDay }).strict(),
  z.object({ kind: z.literal('weekdays'), ...proposalTimeOfDay }).strict(),
  z
    .object({
      kind: z.literal('weekly'),
      weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7),
      ...proposalTimeOfDay,
    })
    .strict(),
  z
    .object({
      kind: z.literal('monthly'),
      days: z.array(z.number().int().min(1).max(31)).min(1).max(31),
      ...proposalTimeOfDay,
    })
    .strict(),
  z.object({ kind: z.literal('once'), at: z.string().datetime({ offset: true }) }).strict(),
]);

export const ScheduleProposalDestinationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('new_session') }).strict(),
  z.object({ kind: z.literal('own_session') }).strict(),
  z.object({ kind: z.literal('existing_session'), sessionId: z.string().min(1) }).strict(),
]);

export const ScheduleProposalTargetSchema = z
  .object({
    agentConfigId: z.string().min(1).optional(),
    agentRoleId: z.string().min(1).optional(),
    machineId: z.string().min(1).optional(),
    project: ProjectRefSchema.transform((value) => value as ProjectRef).optional(),
  })
  .strict();

export const ScheduleProposalMetaSchema = z.object({
  proposalId: SharedTrimmedNonEmptyStringSchema,
  title: z.string().trim().min(1).max(200),
  prompt: z.string().min(1).max(32768),
  rule: ScheduleProposalRuleSchema,
  destination: ScheduleProposalDestinationSchema.optional(),
  target: ScheduleProposalTargetSchema.optional(),
  outcome: z.enum(['created', 'dismissed']).optional(),
  scheduleId: SharedOptionalStringSchema,
  proposedBy: MessageItemActorSchema.optional(),
});

/** The fields an agent may propose to change; an absent field keeps its value. */
export const ScheduleEditProposalPatchSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    prompt: z.string().min(1).max(32768).optional(),
    rule: ScheduleProposalRuleSchema.optional(),
  })
  .strict()
  .refine((patch) => Object.values(patch).some((field) => field !== undefined), 'Empty patch');

export const ScheduleEditProposalMetaSchema = z.object({
  proposalId: SharedTrimmedNonEmptyStringSchema,
  scheduleId: SharedTrimmedNonEmptyStringSchema,
  title: z.string().trim().min(1).max(200),
  patch: ScheduleEditProposalPatchSchema,
  baseActivityId: SharedStringSchema,
  outcome: z.enum(['applied', 'dismissed']).optional(),
  proposedBy: MessageItemActorSchema.optional(),
});

export const ChatFailedReasonSchema = z.enum([
  'session_archived',
  'agent_type_mismatch',
  'session_init_failed',
  'session_restore_failed',
  'session_not_found',
  'memory_pressure',
  'acp_not_ready',
  'agent_disconnected',
  'agent_no_output',
  'turn_pre_prompt_failed',
  'message_delivery_failed',
  'machine_access_denied',
  'acp_auth_required',
  'acp_internal_error',
  'acp_upstream_api_error',
  'acp_provider_overloaded',
  'acp_quota_exhausted',
  'acp_billing_exhausted',
  'acp_session_storage_incompatible',
  'acp_resource_not_found',
  'acp_request_cancelled',
  'acp_method_not_found',
  'acp_invalid_params',
  'acp_invalid_request',
  'acp_parse_error',
  'acp_unknown_error',
]);

export const ChatFailedCodeSchema = z.enum([
  'git_executable_not_found',
  'antigravity_verification_required',
]);

export const ChatFailedMetaSchema = z.object({
  reason: ChatFailedReasonSchema,
  code: ChatFailedCodeSchema.optional(),
  message: SharedOptionalStringSchema,
  resetAt: SharedOptionalStringSchema,
  resetAtEpochSeconds: z.number().int().positive().optional(),
});

/**
 * The newest `chat_failed` notice among history entries, read leniently so notices
 * written by older or newer clients still yield their reason and message.
 */
export function readChatFailureNotice(
  entries: ReadonlyArray<{ role?: string; timestamp?: string; items?: ReadonlyArray<unknown> }>
): { reason?: string; message?: string; at?: string; resetAt?: string } | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.role !== 'system' || !Array.isArray(entry.items)) continue;
    for (const item of entry.items as Array<{ type?: unknown; name?: unknown; meta?: unknown }>) {
      if (item?.type !== 'system_notice' || item.name !== 'chat_failed') continue;
      const meta = (item.meta ?? {}) as {
        reason?: unknown;
        message?: unknown;
        resetAt?: unknown;
        resetAtEpochSeconds?: unknown;
      };
      const message = typeof meta.message === 'string' ? meta.message.trim() : '';
      const explicitReset = typeof meta.resetAt === 'string' ? meta.resetAt.trim() : '';
      const resetAtEpochSeconds =
        typeof meta.resetAtEpochSeconds === 'number' &&
        Number.isFinite(meta.resetAtEpochSeconds) &&
        meta.resetAtEpochSeconds > 0
          ? meta.resetAtEpochSeconds
          : undefined;
      const resetAt =
        explicitReset ||
        (resetAtEpochSeconds !== undefined
          ? new Date(resetAtEpochSeconds * 1000).toISOString()
          : '');
      return {
        ...(typeof meta.reason === 'string' ? { reason: meta.reason } : {}),
        ...(message ? { message } : {}),
        ...(typeof entry.timestamp === 'string' ? { at: entry.timestamp } : {}),
        ...(resetAt ? { resetAt } : {}),
      };
    }
  }
  return undefined;
}

export const ToolCallMessageSchema = z.object({
  type: z.literal('tool_call'),
  _meta: PermissionMetaSchema.optional(),
  toolCallId: SharedStringSchema,
  title: z.string().nullable().optional(),
  status: ToolCallStatusSchema,
  kind: ToolKindSchema.optional(),
  content: z.array(ToolCallContentSchema).optional(),
  locations: z.array(ToolCallLocationSchema).optional(),
  rawInput: z.record(SharedStringSchema, z.unknown()).optional(),
  rawOutput: z.record(SharedStringSchema, z.unknown()).optional(),
  activityKind: z.enum(['context_compaction', 'codex_retry']).optional(),
  toolName: SharedOptionalStringSchema,
  schedulingTimeZone: SharedOptionalStringSchema,
  recordedAtMs: z.number().optional(),
  startedAtMs: z.number().optional(),
  endedAtMs: z.number().optional(),
  permissionRequest: PermissionRequestInfoSchema.optional(),
});

const SubagentItemIdentityShape = {
  nativeTurnId: SharedOptionalStringSchema,
  messageId: SharedOptionalStringSchema,
};
export const OperationCompletionContentSchema = z.object({
  type: z.literal('operation_completion'),
  deliveryId: SharedTrimmedNonEmptyStringSchema,
  operationId: LodyOperationIdSchema,
  operationKind: z.enum([
    'session_create',
    'session_create_many',
    'session_chat',
    'session_chat_many',
  ]),
  progressMessageId: z.string().trim().min(1).optional(),
  originThreadId: z.string().trim().min(1).max(BOT_ANCHOR_ID_MAX_CHARS).optional(),
  completion: LodyOperationCompletionSchema,
});

export const NonSystemNoticeMessageContentSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('text'),
    text: SharedStringSchema,
    messagePhase: z.enum(['commentary', 'final_answer']).optional(),
    spans: z.array(MessageTextSpanSchema).optional(),
  }),
  SubagentTaskPayloadSchema.extend({
    type: z.literal('subagent_task'),
    run: z
      .object({
        sessionId: z.string().min(1),
        snapshot: z.custom<LodySubagentSnapshot>(isLodySubagentSnapshot),
        progress: z.custom<LodySubagentProgress>(isLodySubagentProgress).optional(),
        items: z.array(
          z.discriminatedUnion('type', [
            z.object({
              ...SubagentItemIdentityShape,
              type: z.literal('text'),
              text: SharedStringSchema,
              messagePhase: z.enum(['commentary', 'final_answer']).optional(),
              spans: z.array(MessageTextSpanSchema).optional(),
            }),
            z.object({
              ...SubagentItemIdentityShape,
              type: z.literal('thought'),
              text: SharedStringSchema,
            }),
            z.object({
              ...SubagentItemIdentityShape,
              type: z.literal('plan'),
              entries: z.array(PlanEntrySchema),
            }),
            ToolCallMessageSchema.extend(SubagentItemIdentityShape),
          ])
        ),
      })
      .optional(),
  }),
  SessionCommentReferenceInputBlockSchema,
  SessionVisualAnnotationReferenceInputBlockSchema,
  SessionImageInputBlockSchema,
  SessionImageGroupContentSchema,
  SessionFileBlockObjectSchema,
  SessionLocalAttachmentSchema,
  z.object({
    type: z.literal('thought'),
    text: SharedStringSchema,
  }),
  z.object({
    type: z.literal('plan'),
    entries: z.array(PlanEntrySchema),
  }),
  z.object({
    type: z.literal('proposed_plan'),
    turnId: SharedStringSchema,
    markdown: SharedStringSchema,
    status: z.enum(['delta', 'completed', 'cleared']),
    isLatest: z.boolean(),
  }),
  z.object({
    type: z.literal('goal'),
    threadId: SharedStringSchema,
    turnId: z.string().nullable().optional(),
    objective: SharedStringSchema,
    status: z.enum([
      'active',
      'paused',
      'blocked',
      'usageLimited',
      'budgetLimited',
      'complete',
      'cleared',
    ]),
    tokenBudget: z.number().nullable().optional(),
    tokensUsed: z.number().optional(),
    timeUsedSeconds: z.number().optional(),
    createdAt: z.number().optional(),
    updatedAt: z.number().optional(),
  }),
  ToolCallMessageSchema,
  z.object({
    type: z.literal('available_commands'),
    commands: z.array(AvailableCommandSchema),
  }),
  z.object({
    type: z.literal('operation_completion_batch'),
    batchId: z.string().uuid(),
    memberCount: z.number().int().positive(),
    deliveryStatus: z
      .enum(['prepared', 'submitted', 'unknown', 'settled', 'not_submitted'])
      .optional(),
    members: z.array(OperationCompletionContentSchema).max(50).optional(),
  }),
  OperationCompletionContentSchema,
  z.object({
    type: z.literal('operation_progress'),
    operationId: LodyOperationIdSchema,
    operationKind: z.enum([
      'session_create',
      'session_create_many',
      'session_chat',
      'session_chat_many',
    ]),
    originThreadId: z.string().trim().min(1).max(BOT_ANCHOR_ID_MAX_CHARS).optional(),
    items: z.array(
      z
        .object({
          target: z
            .object({
              sessionId: SessionIdSchema,
              userTurnId: SharedTrimmedNonEmptyStringSchema,
            })
            .strict(),
          label: SharedOptionalStringSchema,
          status: z.enum(['created', 'running', 'succeeded', 'failed', 'cancelled']),
        })
        .strict()
    ),
  }),
  z
    .object({
      type: z.literal('bot_message'),
      id: SharedTrimmedNonEmptyStringSchema.max(128),
      body: SharedStringSchema.max(64 * 1024),
      images: z.array(SessionImagePayloadSchema).min(1).max(SESSION_FILE_MAX_COUNT).optional(),
      files: z.array(SessionFileBlockSchema).min(1).max(SESSION_FILE_MAX_COUNT).optional(),
      replyTo: BotReplyRefSchema.optional(),
      linkedSessionIds: BotLinkedSessionIdsSchema.optional(),
      inboxCardId: SharedTrimmedNonEmptyStringSchema.max(128).optional(),
      inboxItemIds: z.array(SharedTrimmedNonEmptyStringSchema.max(128)).max(16).optional(),
      replaces: z.array(SharedTrimmedNonEmptyStringSchema.max(128)).max(8).optional(),
      edited: z.boolean().optional(),
      card: z
        .unknown()
        .transform((raw) => normalizeBotProactiveCard(raw))
        .optional(),
      actionResolutions: z
        .record(z.string(), z.unknown())
        .transform((entries) => normalizeBotActionResolutions(entries))
        .optional(),
      createdAt: z.number().finite().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('bot_question'),
      id: SharedTrimmedNonEmptyStringSchema.max(128),
      body: SharedStringSchema.max(64 * 1024).optional(),
      questions: z.array(BotQuestionItemSchema).min(1).max(6),
      attachments: z.array(BotInboxAttachmentSchema).max(6).optional(),
      createdAt: z.number().finite().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('bot_question_settled'),
      questionId: SharedTrimmedNonEmptyStringSchema.max(128),
      status: z.enum(['answered', 'skipped', 'withdrawn']),
      answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
      note: z.string().max(2000).optional(),
      settledAt: z.number().finite(),
    })
    .strict(),
  z
    .object({
      type: z.literal('bot_status'),
      status: SharedStringSchema.max(240),
      updatedAt: z.number().finite().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('bot_reaction'),
      emoji: SharedTrimmedNonEmptyStringSchema.max(16),
      targetTurnId: SharedTrimmedNonEmptyStringSchema.max(128).optional(),
      createdAt: z.number().finite().optional(),
    })
    .strict(),
]);

export const SessionForkOriginMetaSchema = z.object({
  sourceSessionId: SessionIdSchema,
  sourceTurnId: SharedStringSchema,
  sourceTitle: SharedStringSchema,
});

export const MAX_SESSION_SETTLED_TARGETS = 100;

const SessionSettledTitleSchema = SharedStringSchema.trim()
  .max(500)
  .transform((value) => value || undefined)
  .optional();

export const SessionSettledTargetSchema = z.object({
  sessionId: SessionIdSchema,
  title: SessionSettledTitleSchema,
  settledAt: z.number().finite().positive(),
  deferred: z.boolean().optional(),
});

export const SessionSettledSourceSessionSchema = z.object({
  sessionId: SessionIdSchema,
  title: SessionSettledTitleSchema,
});

export const SessionSettledMetaSchema = z.object({
  targets: z.array(SessionSettledTargetSchema).min(1).max(MAX_SESSION_SETTLED_TARGETS),
  sourceSession: SessionSettledSourceSessionSchema.optional(),
  sourceTurnId: SharedTrimmedNonEmptyStringSchema.optional(),
});

export const AgentSwitchedMetaSchema = z.object({
  fromAgentConfigId: TrimmedAgentConfigIdSchema.optional(),
  fromCliType: AgentConfigCliTypeSchema.optional(),
  fromAgentType: SharedTrimmedNonEmptyStringSchema.optional(),
  fromAgentName: SharedStringSchema.trim()
    .transform((value) => value || undefined)
    .optional(),
  toAgentConfigId: TrimmedAgentConfigIdSchema.optional(),
  toCliType: AgentConfigCliTypeSchema,
  toAgentType: SharedTrimmedNonEmptyStringSchema,
  toAgentName: SharedStringSchema.trim()
    .transform((value) => value || undefined)
    .optional(),
  truncated: z.boolean().optional(),
  messagesIncluded: z.number().int().nonnegative().optional(),
  messagesOmitted: z.number().int().nonnegative().optional(),
  notSubmittedAcpSessionIds: z
    .array(SharedTrimmedNonEmptyStringSchema)
    .max(MAX_AGENT_SWITCHED_NOT_SUBMITTED_ACP_SESSION_IDS)
    .optional(),
});

export const SystemNoticeSchema = z.discriminatedUnion('name', [
  z.object({
    type: z.literal('system_notice'),
    name: z.literal('resume_from_external_chat_history'),
    meta: ResumeFromExternalChatHistoryMetaSchema.optional(),
  }),
  z.object({
    type: z.literal('system_notice'),
    name: z.literal('chat_failed'),
    meta: ChatFailedMetaSchema.optional(),
  }),
  z.object({
    type: z.literal('system_notice'),
    name: z.literal('agent_warning'),
    meta: AgentWarningMetaSchema.optional(),
  }),
  z.object({
    type: z.literal('system_notice'),
    name: z.literal('task_proposal'),
    meta: TaskProposalMetaSchema.optional(),
  }),
  z.object({
    type: z.literal('system_notice'),
    name: z.literal('plugin_proposal'),
    meta: pluginProposalMetaSchema.optional(),
  }),
  z.object({
    type: z.literal('system_notice'),
    name: z.literal('agent_role_proposal'),
    meta: AgentRoleProposalMetaSchema.optional(),
  }),
  z.object({
    type: z.literal('system_notice'),
    name: z.literal('schedule_proposal'),
    meta: ScheduleProposalMetaSchema.optional(),
  }),
  z.object({
    type: z.literal('system_notice'),
    name: z.literal('schedule_edit_proposal'),
    meta: ScheduleEditProposalMetaSchema.optional(),
  }),
  z.object({
    type: z.literal('system_notice'),
    name: z.literal('session_fork_origin'),
    meta: SessionForkOriginMetaSchema.optional(),
  }),
  z.object({
    type: z.literal('system_notice'),
    name: z.literal('agent_switched'),
    meta: AgentSwitchedMetaSchema.optional(),
  }),
  z.object({
    type: z.literal('system_notice'),
    name: z.literal('bot_chat_member_changed'),
    meta: z
      .object({
        action: z.enum(['added', 'left']),
        actorUserId: SharedTrimmedNonEmptyStringSchema,
        actorName: SharedOptionalStringSchema,
        memberUserId: SharedTrimmedNonEmptyStringSchema,
        memberName: SharedOptionalStringSchema,
      })
      .optional(),
  }),
  z.object({
    type: z.literal('system_notice'),
    name: z.literal('bot_trigger_receipt'),
    meta: z
      .object({
        receiptId: SharedTrimmedNonEmptyStringSchema,
        triggerId: SharedTrimmedNonEmptyStringSchema,
        pluginId: ConnectorPluginIdSchema,
        triggerTitle: SharedStringSchema,
        workItemId: SharedTrimmedNonEmptyStringSchema,
        contextSessionId: SessionIdSchema,
        contextTurnId: SharedOptionalStringSchema,
        outcome: z.enum(['completed', 'needs_decision', 'failed']),
        eventCount: z.number().int().nonnegative(),
        summary: SharedStringSchema,
        detailMarkdown: SharedOptionalStringSchema,
        card: BotProactiveCardSpecSchema.optional(),
        actionResolutions: z
          .record(z.string(), z.unknown())
          .transform((entries) => normalizeBotActionResolutions(entries))
          .optional(),
        externalRefs: z.array(BotExternalRefSchema).optional(),
        deliveryError: SharedOptionalStringSchema,
        createdAt: z.number(),
      })
      .strict()
      .optional(),
  }),
  z.object({
    type: z.literal('system_notice'),
    name: z.literal('bot_collab_request'),
    meta: z
      .object({
        requestId: SharedTrimmedNonEmptyStringSchema,
        kind: z.enum(['request', 'notify']).optional(),
        toBotId: BotIdSchema,
        toBotName: SharedStringSchema,
        toOwnerUserId: SharedTrimmedNonEmptyStringSchema,
        toOwnerName: SharedOptionalStringSchema,
        direction: z.enum(['outgoing', 'incoming']).optional(),
        fromUserId: SharedOptionalStringSchema,
        fromUserName: SharedOptionalStringSchema,
        prompt: SharedStringSchema,
        attachments: z.array(BotCollabAttachmentSchema).optional(),
        promptFileId: SharedOptionalStringSchema,
        status: z.enum(BOT_COLLAB_REQUEST_STATUSES).optional(),
        replyText: SharedOptionalStringSchema,
        replyFile: BotCollabAttachmentSchema.optional(),
        repliedByOwner: z.literal(true).optional(),
        rejectionReason: SharedOptionalStringSchema,
        error: SharedOptionalStringSchema,
        errorCode: z.enum(BOT_COLLAB_FAILURE_CODES).optional(),
        createdAt: z.number(),
      })
      .strict()
      .optional(),
  }),
  z.object({
    type: z.literal('system_notice'),
    name: z.literal('bot_metric_card'),
    meta: z
      .object({
        metricId: SharedTrimmedNonEmptyStringSchema,
        cardId: SharedOptionalStringSchema,
        metricName: SharedStringSchema,
        unit: SharedStringSchema,
        direction: z.enum(BOT_METRIC_DIRECTIONS),
        target: z.number(),
        cadence: z.enum(BOT_METRIC_CADENCES),
        info: SharedOptionalStringSchema,
        value: z.number().optional(),
        state: z.enum(['pending', 'tracking', 'dismissed']).optional(),
        createdAt: z.number(),
      })
      .strict()
      .optional(),
  }),
  z.object({
    type: z.literal('system_notice'),
    name: z.literal('bot_budget_proposal'),
    meta: z
      .object({
        budgetId: SharedTrimmedNonEmptyStringSchema,
        cardId: SharedOptionalStringSchema,
        revision: z.number().int().positive(),
        budgetUsd: z.number().positive().optional(),
        budgetTokens: z.number().int().positive().optional(),
        cycle: z.enum(BOT_BUDGET_CYCLES),
        reason: SharedStringSchema,
        state: z.enum(['pending', 'approved', 'declined', 'superseded']).optional(),
        supersededIds: z.array(SharedTrimmedNonEmptyStringSchema).optional(),
        createdAt: z.number(),
      })
      .strict()
      .optional(),
  }),
  z.object({
    type: z.literal('system_notice'),
    name: z.literal('bot_report_blocker'),
    meta: z
      .object({
        blockerId: SharedTrimmedNonEmptyStringSchema,
        headline: SharedStringSchema,
        category: z.enum(BOT_BLOCKER_CATEGORIES),
        impact: z.enum(BOT_BLOCKER_IMPACTS),
        severity: z.enum(BOT_BLOCKER_SEVERITIES),
        details: SharedOptionalStringSchema,
        recommendedAction: SharedOptionalStringSchema,
        tags: z.array(SharedStringSchema),
        notifyUser: z.boolean(),
        vmFailure: z.boolean(),
        createdAt: z.number(),
      })
      .strict()
      .optional(),
  }),
  z.object({
    type: z.literal('system_notice'),
    name: z.literal('bot_skill_searched'),
    meta: z
      .object({
        query: SharedStringSchema,
        resultsCount: z.number().int().nonnegative(),
        createdAt: z.number(),
      })
      .strict()
      .optional(),
  }),
  z.object({
    type: z.literal('system_notice'),
    name: z.literal('bot_skills_listed'),
    meta: z
      .object({
        count: z.number().int().nonnegative(),
        source: SharedStringSchema,
        createdAt: z.number(),
      })
      .strict()
      .optional(),
  }),
  z.object({
    type: z.literal('system_notice'),
    name: z.literal('bot_skill_activated'),
    meta: z
      .object({
        skillName: SharedTrimmedNonEmptyStringSchema,
        source: SharedStringSchema,
        skillPath: SharedOptionalStringSchema,
        createdAt: z.number(),
      })
      .strict()
      .optional(),
  }),
  z.object({
    type: z.literal('system_notice'),
    name: z.literal('session_settled'),
    meta: SessionSettledMetaSchema.optional(),
  }),
]);

export const WorktreeScriptStepSchema = z.object({
  command: SharedStringSchema,
  status: z.enum(['in_progress', 'completed', 'failed']),
  output: SharedStringSchema,
  truncated: z.boolean().optional(),
  exitStatus: TerminalExitStatusSchema.optional(),
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
});

export const WorktreeScriptContentSchema = z.object({
  type: z.literal('worktree_script'),
  phase: WorktreeScriptPhaseSchema,
  status: z.enum(['in_progress', 'completed', 'failed']),
  steps: z.array(WorktreeScriptStepSchema),
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
});

export const MessageContentSchema = z
  .union([NonSystemNoticeMessageContentSchema, SystemNoticeSchema, WorktreeScriptContentSchema])
  .superRefine((item, ctx) => {
    if (item.type === 'file') refineSessionFileBlock(item, ctx);
  });

export const MessageContentArraySchema = z.array(MessageContentSchema);

export type MessageContentValidated = z.infer<typeof MessageContentSchema>;
export type MessageContentArrayValidated = z.infer<typeof MessageContentArraySchema>;

import type {
  ClientToServer,
  MachineToServer,
  PermissionRequestMessage,
  PermissionResponseMessage,
  ServerReceiveMessage,
  ServerSendMessage,
  ServerToClient,
  ServerToMachine,
  SessionCancelRequest,
  SessionCancelResponse,
  SessionSteerRequest,
  SessionSteerResponse,
  SessionChatAck,
  SessionChatRequest,
  SessionChatResponse,
  SessionCreateAck,
  SessionCreateRequest,
  SessionCreateResponse,
  SessionImageUploadRequest,
  SessionImageUploadResponse,
  SessionFileUploadRequest,
  SessionFileUploadResponse,
  SessionFileSendLocalRequest,
  SessionFileSendLocalResponse,
  PreviewCandidateReportRequest,
  PreviewCandidateReportResponse,
  SessionPreviewCreateRequest,
  SessionPreviewCreateResponse,
  SessionPreviewRevokeRequest,
  SessionPreviewRevokeResponse,
  MachineStatusRequest,
  MachineStatusResponse,
  MachinePingRequest,
  MachinePingResponse,
  MachineRestartRequest,
  MachineRestartResponse,
  MachineUpgradeRequest,
  MachineUpgradeResponse,
  MachineAcpCapabilitiesRefreshRequest,
  MachineAcpCapabilitiesRefreshResponse,
  MachineAcpAuthenticateRequest,
  MachineAcpAuthenticateResponse,
  MachineAcpAuthenticationProgressMessage,
  MachineAcpBinaryStatusRequest,
  MachineAcpBinaryStatusResponse,
  MachineAcpBinaryInstallRequest,
  MachineAcpBinaryInstallResponse,
  MachineAcpBinaryProgressMessage,
  LocalProjectControlRequest,
  LocalProjectControlResponse,
  LocalSessionControlRequest,
  LocalSessionControlResponse,
} from './message';

export type {
  SessionCreateRequest as SessionCreateRequestValidated,
  SessionCreateResponse as SessionCreateResponseValidated,
  SessionCreateAck as SessionCreateAckValidated,
  SessionChatRequest as SessionChatRequestValidated,
  SessionChatResponse as SessionChatResponseValidated,
  SessionImageUploadRequest as SessionImageUploadRequestValidated,
  SessionImageUploadResponse as SessionImageUploadResponseValidated,
  SessionFileUploadRequest as SessionFileUploadRequestValidated,
  SessionFileUploadResponse as SessionFileUploadResponseValidated,
  SessionFileSendLocalRequest as SessionFileSendLocalRequestValidated,
  SessionFileSendLocalResponse as SessionFileSendLocalResponseValidated,
  PreviewCandidateReportRequest as PreviewCandidateReportRequestValidated,
  PreviewCandidateReportResponse as PreviewCandidateReportResponseValidated,
  SessionPreviewCreateRequest as SessionPreviewCreateRequestValidated,
  SessionPreviewCreateResponse as SessionPreviewCreateResponseValidated,
  SessionPreviewRevokeRequest as SessionPreviewRevokeRequestValidated,
  SessionPreviewRevokeResponse as SessionPreviewRevokeResponseValidated,
  SessionChatAck as SessionChatAckValidated,
  SessionCancelRequest as SessionCancelRequestValidated,
  SessionCancelResponse as SessionCancelResponseValidated,
  SessionSteerRequest as SessionSteerRequestValidated,
  SessionSteerResponse as SessionSteerResponseValidated,
  PermissionRequestMessage as PermissionRequestMessageValidated,
  PermissionResponseMessage as PermissionResponseMessageValidated,
  MachineStatusRequest as MachineStatusRequestValidated,
  MachineStatusResponse as MachineStatusResponseValidated,
  MachinePingRequest as MachinePingRequestValidated,
  MachinePingResponse as MachinePingResponseValidated,
  MachineRestartRequest as MachineRestartRequestValidated,
  MachineRestartResponse as MachineRestartResponseValidated,
  MachineUpgradeRequest as MachineUpgradeRequestValidated,
  MachineUpgradeResponse as MachineUpgradeResponseValidated,
  MachineAcpCapabilitiesRefreshRequest as MachineAcpCapabilitiesRefreshRequestValidated,
  MachineAcpCapabilitiesRefreshResponse as MachineAcpCapabilitiesRefreshResponseValidated,
  MachineAcpAuthenticateRequest as MachineAcpAuthenticateRequestValidated,
  MachineAcpAuthenticateResponse as MachineAcpAuthenticateResponseValidated,
  MachineAcpAuthenticationProgressMessage as MachineAcpAuthenticationProgressMessageValidated,
  MachineAcpBinaryStatusRequest as MachineAcpBinaryStatusRequestValidated,
  MachineAcpBinaryStatusResponse as MachineAcpBinaryStatusResponseValidated,
  MachineAcpBinaryInstallRequest as MachineAcpBinaryInstallRequestValidated,
  MachineAcpBinaryInstallResponse as MachineAcpBinaryInstallResponseValidated,
  MachineAcpBinaryProgressMessage as MachineAcpBinaryProgressMessageValidated,
};

export type ClientToServerValidated = ClientToServer;
export type MachineToServerValidated = MachineToServer;
export type ServerToClientValidated = ServerToClient;
export type ServerToMachineValidated = ServerToMachine;
export type ServerReceiveMessageValidated = ServerReceiveMessage;
export type ServerSendMessageValidated = ServerSendMessage;
export type LocalSessionControlRequestValidated = LocalSessionControlRequest;
export type LocalSessionControlResponseValidated = LocalSessionControlResponse;
export type LocalProjectControlRequestValidated = LocalProjectControlRequest;
export type LocalProjectControlResponseValidated = LocalProjectControlResponse;

type UnknownRecord = Record<string, unknown>;
const LEGACY_DEFAULT_BRANCH = 'main';
const LEGACY_BUILTIN_CLI_TYPES: ReadonlySet<string> = new Set(['claude', 'codex']);

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null;
}

function getTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function isLegacyBuiltinCliType(value: string | undefined): value is z.infer<typeof CliTypeSchema> {
  return value !== undefined && LEGACY_BUILTIN_CLI_TYPES.has(value);
}

function isAgentConfigCliTypeString(
  value: string | undefined
): value is z.infer<typeof AgentConfigCliTypeSchema> {
  return value === 'builtin' || value === 'registry' || value === 'custom';
}

/**
 * Backward compatibility normalizer for legacy ProjectRef payloads.
 *
 * Why:
 * - Current schemas are strict and reject unknown keys.
 * - Older senders may still send `project.project` as a branch alias.
 *
 * Remove it once no supported sender can still produce `project.project`.
 */
function normalizeLegacyProjectRef(value: unknown): unknown {
  if (!isRecord(value)) {
    return value;
  }

  const kind = value.kind;
  if (kind !== 'github' && kind !== 'local') {
    return value;
  }

  const normalized: UnknownRecord = { ...value };
  const legacyProject = normalized.project;

  const existingBranch = getTrimmedString(normalized.branch);
  if (existingBranch) {
    normalized.branch = existingBranch;
  } else {
    const legacyBranchFromString = getTrimmedString(legacyProject);
    const legacyBranchFromObject = isRecord(legacyProject)
      ? (getTrimmedString(legacyProject.branch) ?? getTrimmedString(legacyProject.project))
      : undefined;
    const resolvedBranch = legacyBranchFromString ?? legacyBranchFromObject;
    if (resolvedBranch) {
      normalized.branch = resolvedBranch;
    }
  }

  if (isRecord(legacyProject)) {
    if (kind === 'github' && !getTrimmedString(normalized.repoFullName)) {
      const repoFullName = getTrimmedString(legacyProject.repoFullName);
      if (repoFullName) {
        normalized.repoFullName = repoFullName;
      }
    }
    if (kind === 'local' && !getTrimmedString(normalized.localProjectId)) {
      const localProjectId = getTrimmedString(legacyProject.localProjectId);
      if (localProjectId) {
        normalized.localProjectId = localProjectId;
      }
    }
    if (kind === 'local' && !getTrimmedString(normalized.githubRepoFullName)) {
      const githubRepoFullName = getTrimmedString(legacyProject.githubRepoFullName);
      if (githubRepoFullName) {
        normalized.githubRepoFullName = githubRepoFullName;
      }
    }
    if (kind === 'local' && typeof normalized.useWorktree !== 'boolean') {
      const useWorktree = legacyProject.useWorktree;
      if (typeof useWorktree === 'boolean') {
        normalized.useWorktree = useWorktree;
      }
    }
  }

  if ('project' in normalized) {
    delete normalized.project;
  }

  return normalized;
}

/**
 * Backward compatibility normalizer for legacy session message shapes.
 *
 * Supported legacy inputs:
 * - Nested legacy branch alias: `project.project`
 * - Flat legacy fields: `repoFullName`/`localProjectId` + optional `branch`
 * - Legacy `githubRepo` (+ optional `branch`)
 * - Legacy ACP config: `acpSessionConfig.agentType=claude|codex` (without `cliType`)
 * - Mixed ACP config: `acpSessionConfig.cliType=claude|codex` (without `agentType`)
 *
 * Output:
 * - Canonical strict shape with `project: ProjectRef` and normalized `acpSessionConfig`.
 */
function normalizeLegacySessionProject(message: UnknownRecord): UnknownRecord {
  const normalized: UnknownRecord = { ...message };

  normalized.project = normalizeLegacyProjectRef(normalized.project);

  const currentProject = normalized.project;
  const projectRecord = isRecord(currentProject) ? currentProject : undefined;
  const explicitBranch =
    getTrimmedString(normalized.branch) ??
    getTrimmedString(currentProject) ??
    (projectRecord
      ? (getTrimmedString(projectRecord.branch) ?? getTrimmedString(projectRecord.project))
      : undefined);
  const repoFullName =
    (projectRecord ? getTrimmedString(projectRecord.repoFullName) : undefined) ??
    getTrimmedString(normalized.repoFullName) ??
    getTrimmedString(normalized.githubRepo);
  const localProjectId =
    (projectRecord ? getTrimmedString(projectRecord.localProjectId) : undefined) ??
    getTrimmedString(normalized.localProjectId);
  const localGitHubRepoFullName = projectRecord
    ? getTrimmedString(projectRecord.githubRepoFullName)
    : undefined;
  const localRemoteRepo = projectRecord?.remoteRepo;
  const localUseWorktree = projectRecord?.useWorktree;
  const branch = explicitBranch ?? (repoFullName ? LEGACY_DEFAULT_BRANCH : undefined);

  if (branch && repoFullName) {
    normalized.project = { kind: 'github', repoFullName, branch };
  } else if (localProjectId) {
    normalized.project = {
      kind: 'local',
      localProjectId,
      ...(branch ? { branch } : {}),
      ...(localGitHubRepoFullName ? { githubRepoFullName: localGitHubRepoFullName } : {}),
      ...(localRemoteRepo !== undefined ? { remoteRepo: localRemoteRepo } : {}),
      ...(typeof localUseWorktree === 'boolean' ? { useWorktree: localUseWorktree } : {}),
    };
  }

  if ('repoFullName' in normalized) {
    delete normalized.repoFullName;
  }
  if ('localProjectId' in normalized) {
    delete normalized.localProjectId;
  }
  if ('branch' in normalized) {
    delete normalized.branch;
  }
  if ('githubRepo' in normalized) {
    delete normalized.githubRepo;
  }

  return normalized;
}

/**
 * Backward compatibility normalizer for legacy ACP session config shape.
 *
 * Legacy inputs before #1221:
 * - `agentType: 'claude' | 'codex'` (no `cliType`)
 *
 * Transitional mixed inputs (old persisted session meta + new sender):
 * - `cliType: 'claude' | 'codex'` (no `agentType`)
 *
 * Canonical output:
 * - `cliType: 'builtin'`
 * - `agentType: 'claude' | 'codex'`
 */
export function normalizeLegacyAcpSessionConfig(value: unknown): unknown {
  if (!isRecord(value)) {
    return value;
  }

  const normalized: UnknownRecord = { ...value };
  delete normalized.chatMode;
  const cliType = getTrimmedString(normalized.cliType);
  const agentType = getTrimmedString(normalized.agentType);

  if (isAgentConfigCliTypeString(cliType) && agentType) {
    normalized.cliType = cliType;
    normalized.agentType = agentType;
    return normalized;
  }

  if (cliType && !isLegacyBuiltinCliType(cliType)) {
    return normalized;
  }

  if (!cliType && isLegacyBuiltinCliType(agentType)) {
    normalized.cliType = 'builtin';
    normalized.agentType = agentType;
    return normalized;
  }

  if (isLegacyBuiltinCliType(cliType) && !agentType) {
    normalized.cliType = 'builtin';
    normalized.agentType = cliType;
    return normalized;
  }

  if (isLegacyBuiltinCliType(cliType) && isLegacyBuiltinCliType(agentType)) {
    normalized.cliType = 'builtin';
    normalized.agentType = agentType;
    return normalized;
  }

  return normalized;
}

/**
 * Scope guard: normalize legacy shapes only for session/create + session/chat.
 * Other message types remain unchanged.
 */
function normalizeLegacySessionMessage(parsed: unknown): unknown {
  if (!isRecord(parsed)) {
    return parsed;
  }
  const messageType = parsed.type;
  if (messageType === 'session/create' || messageType === 'session/chat') {
    const normalized = normalizeLegacySessionProject(parsed);
    if (!isRecord(normalized)) {
      return normalized;
    }
    normalized.acpSessionConfig = normalizeLegacyAcpSessionConfig(normalized.acpSessionConfig);
    return normalized;
  }
  return parsed;
}

/**
 * Parse and validate a ServerToMachine message from JSON string
 * @throws {z.ZodError} if validation fails
 */
export function parseServerToMachine(data: string): ServerToMachine {
  const parsed: unknown = JSON.parse(data);
  const normalized = normalizeLegacySessionMessage(parsed);
  return ServerToMachineSchema.parse(normalized) as ServerToMachine;
}

/** Result type for safe parsing */
export type SafeParseResult<T> = { success: true; data: T } | { success: false; error: z.ZodError };

/**
 * Safely parse a ServerToMachine message, returning a result object
 */
export function safeParseServerToMachine(data: string): SafeParseResult<ServerToMachine> {
  try {
    const parsed: unknown = JSON.parse(data);
    const normalized = normalizeLegacySessionMessage(parsed);
    const result = ServerToMachineSchema.safeParse(normalized);
    if (result.success) {
      return { success: true, data: result.data as ServerToMachine };
    }
    return { success: false, error: result.error };
  } catch {
    return {
      success: false,
      error: new z.ZodError([
        {
          code: 'custom',
          message: 'Invalid JSON',
          path: [],
        },
      ]),
    };
  }
}

export function parseLocalSessionControlRequest(data: string): LocalSessionControlRequest {
  const parsed: unknown = JSON.parse(data);
  const normalized = normalizeLegacySessionMessage(parsed);
  return LocalSessionControlRequestSchema.parse(normalized) as LocalSessionControlRequest;
}

export function safeParseLocalSessionControlRequest(
  data: string
): SafeParseResult<LocalSessionControlRequest> {
  try {
    const parsed: unknown = JSON.parse(data);
    const normalized = normalizeLegacySessionMessage(parsed);
    const result = LocalSessionControlRequestSchema.safeParse(normalized);
    if (result.success) {
      return { success: true, data: result.data as LocalSessionControlRequest };
    }
    return { success: false, error: result.error };
  } catch {
    return {
      success: false,
      error: new z.ZodError([
        {
          code: 'custom',
          message: 'Invalid JSON',
          path: [],
        },
      ]),
    };
  }
}

export function parseLocalProjectControlRequest(data: string): LocalProjectControlRequest {
  const parsed: unknown = JSON.parse(data);
  return LocalProjectControlRequestSchema.parse(parsed) as LocalProjectControlRequest;
}

export function safeParseLocalProjectControlRequest(
  data: string
): SafeParseResult<LocalProjectControlRequest> {
  try {
    const parsed: unknown = JSON.parse(data);
    const result = LocalProjectControlRequestSchema.safeParse(parsed);
    if (result.success) {
      return { success: true, data: result.data as LocalProjectControlRequest };
    }
    return { success: false, error: result.error };
  } catch {
    return {
      success: false,
      error: new z.ZodError([
        {
          code: 'custom',
          message: 'Invalid JSON',
          path: [],
        },
      ]),
    };
  }
}

export function parseServerToClient(data: string): ServerToClient {
  const parsed: unknown = JSON.parse(data);
  return ServerToClientSchema.parse(parsed) as ServerToClient;
}

export function safeParseServerToClient(data: string): SafeParseResult<ServerToClient> {
  try {
    const parsed: unknown = JSON.parse(data);
    const result = ServerToClientSchema.safeParse(parsed);
    if (result.success) {
      return { success: true, data: result.data as ServerToClient };
    }
    return { success: false, error: result.error };
  } catch {
    return {
      success: false,
      error: new z.ZodError([
        {
          code: 'custom',
          message: 'Invalid JSON',
          path: [],
        },
      ]),
    };
  }
}

export function parseServerReceiveMessage(data: string): ServerReceiveMessage {
  const parsed: unknown = JSON.parse(data);
  const normalized = normalizeLegacySessionMessage(parsed);
  return ServerReceiveMessageSchema.parse(normalized) as ServerReceiveMessage;
}

export function safeParseServerReceiveMessage(data: string): SafeParseResult<ServerReceiveMessage> {
  try {
    const parsed: unknown = JSON.parse(data);
    const normalized = normalizeLegacySessionMessage(parsed);
    const result = ServerReceiveMessageSchema.safeParse(normalized);
    if (result.success) {
      return { success: true, data: result.data as ServerReceiveMessage };
    }
    return { success: false, error: result.error };
  } catch {
    return {
      success: false,
      error: new z.ZodError([
        {
          code: 'custom',
          message: 'Invalid JSON',
          path: [],
        },
      ]),
    };
  }
}

/**
 * Parse and validate MessageContent array from JSON string
 * @throws {z.ZodError} if validation fails
 */
export function parseMessageContentArray(data: string): MessageContentArrayValidated {
  const parsed: unknown = JSON.parse(data);
  return MessageContentArraySchema.parse(parsed);
}

/**
 * Safely parse MessageContent array, returning a result object
 */
export function safeParseMessageContentArray(
  data: string
): SafeParseResult<MessageContentArrayValidated> {
  try {
    const parsed: unknown = JSON.parse(data);
    const result = MessageContentArraySchema.safeParse(parsed);
    if (result.success) {
      return { success: true, data: result.data };
    }
    return { success: false, error: result.error };
  } catch {
    return {
      success: false,
      error: new z.ZodError([
        {
          code: 'custom',
          message: 'Invalid JSON',
          path: [],
        },
      ]),
    };
  }
}
