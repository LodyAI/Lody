import { randomUUID } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  BOT_ACTION_DEDUP_KEY_MAX_CHARS,
  BOT_ACTION_DESCRIPTION_MAX_CHARS,
  BOT_ACTION_ID_MAX_CHARS,
  BOT_ACTION_LABEL_MAX_CHARS,
  BOT_ACTIONS_MAX_COUNT,
  BOT_ANCHOR_ID_MAX_CHARS,
  BOT_CARD_SUMMARY_MAX_CHARS,
  BOT_CARD_TITLE_MAX_CHARS,
  BOT_CLIENT_COMMANDS,
  BOT_COLLAB_REQUEST_KINDS,
  BOT_COLLAB_REQUEST_PROMPT_MAX_CHARS,
  BOT_INBOX_CARD_VERSION,
  BOT_LINKED_SESSIONS_MAX_COUNT,
  BOT_SWEEP_DEFAULT_INSTRUCTION,
  BOT_UNPROMPTED_MSG_CAP,
  BotActionIntentSchema,
  BotActionToneSchema,
  BotCardKindSchema,
  botCardActionsToInboxOptions,
  buildSecretSubjectRef,
  createAgentInboxCardDoc,
  BotInboxAttachmentInputSchema,
  BotInboxAttachmentSchema,
  BotInboxOptionSchema,
  BotInboxSubjectSchema,
  type BotInboxAttachment,
  type BotInboxAttachmentInput,
  BotQuestionItemSchema,
  BotChannelSettingsPatchSchema,
  BotTriggerPolicyModeSchema,
  BotTriggerPreflightSchema,
  ConnectorPluginIdSchema,
  ConnectorTriggerConfigSchema,
  createBotSweepScheduleTriggerConfig,
  GitHubTriggerEventKindSchema,
  SESSION_FILE_MAX_COUNT,
  WORK_ITEM_ID_MAX_CHARS,
  canDirectChatWorkspaceBot,
  canReadWorkspaceBot,
  extractActionLinkedSessionIds,
  extractLinkedSessionIdsFromText,
  formatConnectorTriggerSummary,
  getServerNow,
  normalizeSessionTurnInputConfig,
  getSessionRoomId,
  isBotBackgroundContextSession,
  isBotSession,
  isHiddenBotSyntheticWakePrompt,
  isHumanOrLegacyMessageAuthor,
  isOwnedActivePrimaryBot,
  normalizeBotInboxCardDoc,
  normalizeBotProactiveCard,
  patchSessionBotMarker,
  readMessageAuthor,
  readSessionBotContextKind,
  readSessionBotId,
  resolveBotCollabRequestKind,
  resolveGitHubTriggerRepos,
  toRequesterVisibleCollabStatus,
  validateScheduleTrigger,
  type BotCollabRequestDoc,
  type BotId,
  type BotProactiveCardSpec,
  type BotTriggerUpsertPayload,
  type ConnectorTriggerConfig,
  type MachineId,
  type SessionFilePayload,
  type SessionId,
  type SessionImagePayload,
  type SessionMeta,
  type VerifiedWorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import { resolveSessionLinkId } from '@lody/shared/session-link';
import type { ChannelAttachment } from '@/automations/connectors/types';
import {
  deleteBotInboxCardInRepo,
  patchSessionBotMarkerFresh,
  readAllBotCollabRequestsFromRepo,
  readBotCollabRequestsFromRepo,
  readBotInboxCardsFromRepo,
  readOwnedWorkspaceBotStrict,
  readVerifiedWorkspaceBotByIdStrict,
  readVerifiedWorkspaceBotForSessionOrChildStrict,
  readVerifiedWorkspaceBotForSessionStrict,
  readVerifiedWorkspaceBotsFromRepo,
  syncBotRequestsFlock,
  upsertBotInboxCardInRepo,
  writeBotCollabRequestInRepo,
} from '@/bot/bot-catalog';
import { resolveBotOutboundReplyRef } from '@/bot/bot-reply-context';
import { BotQuestionService } from '@/bot/bot-question-service';
import { BotInboxService, type BotInboxManageRequest } from '@/bot/bot-inbox-service';
import { sharedBotRecordingService } from '@/bot/bot-recording-service';
import {
  formatBotSecretHandle,
  hasBotSecret,
  listBotSecretMetadata,
  validateBotSecretRequest,
} from '@/bot/bot-secret-store';
import {
  BOT_CONNECTOR_TOOL_NAME,
  BOT_FORWARD_MESSAGES_TOOL_NAME,
  BOT_INBOX_TOOL_NAME,
  BOT_QUESTION_TOOL_NAME,
  BOT_REACT_TOOL_NAME,
  BOT_RECORDING_TOOL_NAME,
  BOT_REQUEST_SECRET_TOOL_NAME,
  BOT_REQUEST_TOOL_NAME,
  BOT_SEND_MESSAGE_TOOL_NAME,
  BOT_SET_STATUS_TOOL_NAME,
  BOT_STOP_TOOL_NAME,
  BOT_TRIGGER_TOOL_NAME,
} from '@/bot/bot-tools-policy';
import { enqueueBotSessionTurn } from '@/bot/bot-turn-enqueue';
import { listAliveSessionMetas } from '@/lib/command-runtime';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { getAliveDocMeta } from '@/lib/loro/repo-existence';
import {
  resolveOrPrepareSessionAttachments,
  type AttachmentHistoryTurn,
} from '@/lib/session-attachment-reuse';
import type { SessionAttachmentTransfer } from '@/lib/session-attachment-transfer';
import { getDaemonWorkspace, type DaemonWorkspace } from '@/lib/session-command-environment';
import { createSessionBackend } from '@/session/session-backend';
import { getLogger } from '@/utils/logger';
import { formatWorkspaceBotForMcp, registerBotManageTool } from './bot-manage';
import { registerBotOutcomeAndDiagnosticTools } from './bot-outcome-tools';
import {
  registerBotWorkflowTools,
  type TicketDispatchChildInput,
  type TicketDispatchChildResult,
} from './bot-workflow-tools';
import type { BotToolsExposure } from './lody-mcp-http-protocol';
import type { McpSessionContext } from './lody-mcp-server';
import type { createSessionToolRegistrar } from './session-tool-router';
import { defineToolAction, type LodyToolAction } from './tool-help';

const MAX_BOT_MESSAGE_CHARS = 64 * 1024;
const MAX_BOT_STATUS_CHARS = 240;
const MAX_BOT_REACTION_CHARS = 16;
const DEFAULT_BOT_REACTION_EMOJI = '🫡';

const GitHubRepoFullNameInputSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);

const BotConnectorToolInputSchema = z
  .object({
    action: z
      .enum(['inspect', 'present_setup_step', 'update_channel_policy'])
      .describe(
        'inspect: read live non-secret connector status, setup steps, pending pairings, and discovered groups; present_setup_step: emit a plugin-owned preset GenUI setup card into the Bot chat; update_channel_policy: apply confirmed non-secret channel routing settings (DM, group @mention, thread scope, allowedGroupIds).'
      ),
    botId: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe(
        'Optional owned Bot ID on this machine (for example a newly created Specialist Bot from lody_bot_manage) to configure instead of the current Bot.'
      ),
    pluginId: ConnectorPluginIdSchema.optional().describe(
      'Connector plugin ID (for example "discord" or "feishu"). Required for present_setup_step; optional filter for inspect.'
    ),
    stepId: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .describe(
        'Preset setup step ID declared by the plugin (required for present_setup_step, discovered via action="inspect").'
      ),
    connectionId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe(
        'Existing connection ID to target when presenting a follow-up step card or updating channel policy.'
      ),
    markdown: z
      .string()
      .max(16 * 1024)
      .optional()
      .describe('Optional concise intro text displayed above the preset GenUI setup card.'),
    channel: BotChannelSettingsPatchSchema.optional().describe(
      'Non-secret channel routing updates for action="update_channel_policy". Never pass secrets here.'
    ),
    threadId: z
      .string()
      .trim()
      .min(1)
      .max(BOT_ANCHOR_ID_MAX_CHARS)
      .optional()
      .describe('Optional Bot thread root turn id when emitting a setup card in a thread.'),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.action === 'inspect') {
      if (val.stepId !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['stepId'],
          message: 'stepId is only allowed for action="present_setup_step"',
        });
      }
      if (val.channel !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['channel'],
          message: 'channel is only allowed for action="update_channel_policy"',
        });
      }
      if (val.markdown !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['markdown'],
          message: 'markdown is only allowed for action="present_setup_step"',
        });
      }
    } else if (val.action === 'present_setup_step') {
      if (!val.pluginId) {
        ctx.addIssue({
          code: 'custom',
          path: ['pluginId'],
          message: 'pluginId is required for action="present_setup_step"',
        });
      }
      if (!val.stepId) {
        ctx.addIssue({
          code: 'custom',
          path: ['stepId'],
          message: 'stepId is required for action="present_setup_step"',
        });
      }
      if (val.channel !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['channel'],
          message: 'channel is only allowed for action="update_channel_policy"',
        });
      }
    } else if (val.action === 'update_channel_policy') {
      if (!val.channel) {
        ctx.addIssue({
          code: 'custom',
          path: ['channel'],
          message: 'channel is required for action="update_channel_policy"',
        });
      }
      if (!val.connectionId && !val.pluginId) {
        ctx.addIssue({
          code: 'custom',
          path: ['connectionId'],
          message: 'Provide connectionId or pluginId for action="update_channel_policy"',
        });
      }
      if (val.stepId !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['stepId'],
          message: 'stepId is only allowed for action="present_setup_step"',
        });
      }
    }
  });

const BotRequestToolInputSchema = z
  .object({
    action: z
      .enum(['send', 'status', 'list'])
      .describe(
        'send: deliver a notification or collaboration request to a colleague Bot; status: check one item by requestId; list: list recent items.'
      ),
    kind: z
      .enum(BOT_COLLAB_REQUEST_KINDS)
      .optional()
      .describe(
        'For action="send": "notify" sends a notification directly without approval or starting the colleague’s assistant; "request" (default) waits for the colleague to allow or decline before their assistant runs.'
      ),
    targetBotId: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe('Target Bot ID (from a [Bot: ... (botId: ...)] mention or lody_catalog bots).'),
    requestId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe('Collaboration request ID (required for action="status").'),
    prompt: z
      .string()
      .trim()
      .min(1)
      .max(BOT_COLLAB_REQUEST_PROMPT_MAX_CHARS)
      .optional()
      .describe('Notification text or request prompt to deliver (required for action="send").'),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.action === 'send' && (!value.targetBotId || !value.prompt)) {
      ctx.addIssue({
        code: 'custom',
        path: !value.targetBotId ? ['targetBotId'] : ['prompt'],
        message: 'targetBotId and prompt are required for action="send"',
      });
    }
    if (value.action === 'status' && !value.requestId) {
      ctx.addIssue({
        code: 'custom',
        path: ['requestId'],
        message: 'requestId is required for action="status"',
      });
    }
  });

const BotSendMessageActionInputSchema = z
  .object({
    id: z
      .string()
      .trim()
      .min(1)
      .max(BOT_ACTION_ID_MAX_CHARS)
      .optional()
      .describe('Optional stable button identifier within this bubble.'),
    label: z
      .string()
      .trim()
      .min(1)
      .max(BOT_ACTION_LABEL_MAX_CHARS)
      .describe('Short button label in the user language.'),
    description: z
      .string()
      .trim()
      .max(BOT_ACTION_DESCRIPTION_MAX_CHARS)
      .optional()
      .describe('Optional tooltip or subtitle explaining what clicking the button does.'),
    tone: BotActionToneSchema.optional().describe(
      'Optional visual emphasis: "primary", "default", or "danger".'
    ),
    icon: z.string().trim().min(1).max(64).optional(),
    dedupKey: z
      .string()
      .trim()
      .min(1)
      .max(BOT_ACTION_DEDUP_KEY_MAX_CHARS)
      .optional()
      .describe(
        'Optional semantic key (such as "pr.merge:<sessionId>" or "pr.create:<sessionId>") to override the matching built-in rule button.'
      ),
    intent: BotActionIntentSchema.describe(
      'Execution primitive: client_command (native zero-token UI action such as task.accept, panel.open, github.pr_merge, github.pr_ready, github.pr_close), session_dispatch (send or prefill a prompt directly in a child sessionId), or bot_prompt (send or prefill a follow-up prompt to this coordinator).'
    ),
  })
  .strict();

type BotSendMessageActionInput = z.infer<typeof BotSendMessageActionInputSchema>;

const BotSendMessageCardInputSchema = z
  .object({
    kind: BotCardKindSchema.optional().describe(
      'Card category: "next_step" (predicted follow-up options after child results), "decision" (answering a child question or choosing between approaches), "review_ready" (code changes or PR ready for review/merge), or "handoff" (recommending direct collaboration in a child conversation for open-ended design, UI polish, or multi-round co-work).'
    ),
    title: z
      .string()
      .trim()
      .min(1)
      .max(BOT_CARD_TITLE_MAX_CHARS)
      .describe('Clear, self-contained card headline in the user language.'),
    summary: z
      .string()
      .trim()
      .max(BOT_CARD_SUMMARY_MAX_CHARS)
      .optional()
      .describe(
        'Concise context summary (findings, affected files, verification status, or trade-offs) so the user can decide directly on the card without opening child conversations.'
      ),
    workItemId: z
      .string()
      .trim()
      .min(1)
      .max(WORK_ITEM_ID_MAX_CHARS)
      .optional()
      .describe(
        'Optional WorkItem identifier when this card applies to a multi-session task group.'
      ),
    actions: z
      .array(BotSendMessageActionInputSchema)
      .min(1)
      .max(BOT_ACTIONS_MAX_COUNT)
      .describe(
        '1-4 predicted next-step or decision options in the user language. Put the recommended choice first with tone: "primary" and include a 1-sentence description on each option; the user can type directly in the chat input for any other instructions.'
      ),
    attachments: z
      .array(BotInboxAttachmentInputSchema)
      .max(6)
      .optional()
      .describe(
        "up to 6 screenshots, recordings, or files the user explicitly requested that show the work behind this ask. A report or write-up of findings (yours or a child's) is never an attachment unless the user asked for the file, even when it already exists: put key findings in details and leave CI on the PR status bar"
      ),
  })
  .strict();

const BotInboxManageInputSchema = z
  .object({
    action: z
      .enum(['list', 'create', 'update', 'adjust', 'snooze', 'close'])
      .describe('one of: list, create, update, adjust, snooze, close'),
    state: z
      .enum(['open', 'on_hold', 'handled', 'all'])
      .optional()
      .describe('for list: open (default), on_hold, handled, or all'),
    itemId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe('inbox item UUID for update, adjust, snooze, or close'),
    kind: z
      .enum(['approval', 'decision', 'freeform', 'fyi'])
      .optional()
      .describe('for create: approval, decision, freeform, or fyi'),
    status: z
      .enum(['active', 'snoozed'])
      .optional()
      .describe('active (default) or snoozed (requires until)'),
    priority: z
      .number()
      .finite()
      .min(-50)
      .max(50)
      .optional()
      .describe(
        'for create or adjust: sort priority from -50 to 50, including fractions (higher sorts first; default 0)'
      ),
    delta: z
      .number()
      .finite()
      .optional()
      .describe(
        'for adjust: add this amount to the current priority, keeping the result between -50 and 50'
      ),
    tickets: z
      .array(z.string().trim().min(1).max(240))
      .max(5)
      .optional()
      .describe('up to 5 ticket references; pass [] on update to clear'),
    attachments: z
      .array(BotInboxAttachmentInputSchema)
      .max(6)
      .optional()
      .describe(
        "up to 6 screenshots, recordings, or files the user explicitly requested that show the work behind this ask. A report or write-up of findings (yours or a child's) is never an attachment unless the user asked for the file, even when it already exists: put key findings in details and leave CI on the PR status bar. Pass [] on update to clear"
      ),
    connections: z
      .array(z.string().trim().min(1).max(240))
      .max(8)
      .optional()
      .describe('up to 8 related work references; pass [] on update to clear'),
    urgency: z
      .enum(['blocking', 'important', 'low'])
      .optional()
      .describe('blocking, important (default), or low (forbidden on fyi)'),
    isBlocking: z
      .boolean()
      .optional()
      .describe(
        'whether this card blocks the Bot until answered; blocking cards are protected from pacing'
      ),
    until: z
      .union([z.string(), z.number()])
      .optional()
      .describe('future ISO-8601 deadline (<= 1 year) for snooze'),
    engagedAt: z
      .union([z.string(), z.number()])
      .optional()
      .describe(
        'optional past ISO-8601 timestamp or epoch ms to backdate engagement on create or adjust (auto cards only; never overrides human engagement)'
      ),
    title: z.string().trim().min(1).max(60).optional().describe('concise card title (<= 60 chars)'),
    summary: z.string().trim().max(150).optional().describe('one-sentence summary (<= 150 chars)'),
    details: z.string().trim().max(250).optional().describe('supporting context (<= 250 chars)'),
    effort: z.enum(['quick', 'short', 'deep']).optional().describe('quick, short, or deep'),
    subject: BotInboxSubjectSchema.optional().describe('optional typed pr or doc subject'),
    options: z
      .array(BotInboxOptionSchema)
      .max(4)
      .optional()
      .describe('2..4 choices for decision cards, or 0..3 quick-reply buttons for freeform cards'),
    reason: z
      .string()
      .trim()
      .max(500)
      .optional()
      .describe('required one-line withdrawal reason for close'),
  })
  .strict();

const BotQuestionToolInputSchema = z
  .object({
    action: z
      .enum(['ask', 'cancel'])
      .describe('ask presents a question; cancel withdraws the open question'),
    questions: z
      .array(
        z
          .object({
            id: z
              .string()
              .trim()
              .min(1)
              .max(128)
              .optional()
              .describe('optional stable question id'),
            header: z
              .string()
              .trim()
              .min(1)
              .max(60)
              .describe('short header shown in the question card'),
            question: z
              .string()
              .trim()
              .min(1)
              .max(2000)
              .describe('concise question prompt shown in the composer eyebrow'),
            options: z
              .array(z.string().trim().min(1).max(120))
              .max(8)
              .optional()
              .describe('0 options for freeform reply, or 2..8 clickable choices'),
            allowMultiple: z
              .boolean()
              .optional()
              .describe('true enables multi-select checkboxes instead of single-click selection'),
            optional: z.boolean().optional().describe('true allows skipping this sub-question'),
          })
          .strict()
      )
      .min(1)
      .max(6)
      .optional()
      .describe('1 to 6 sub-questions presented in the inline question wizard'),
    body: z.string().trim().max(MAX_BOT_MESSAGE_CHARS).optional(),
    attachments: z.array(BotInboxAttachmentInputSchema).max(6).optional(),
    questionId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

const BotSendMessageInputSchema = z
  .object({
    markdown: z
      .string()
      .trim()
      .max(MAX_BOT_MESSAGE_CHARS)
      .optional()
      .describe('Markdown content to display to the user as a single chat bubble.'),
    attachments: z
      .array(z.string().trim().min(1))
      .max(SESSION_FILE_MAX_COUNT)
      .optional()
      .describe(
        'Optional images, videos, or documents to display in this bubble. Accepts zero-copy references from delegated results or this conversation ("image:<id>", "file:<id>") or file paths inside this workspace.'
      ),
    threadId: z
      .string()
      .trim()
      .min(1)
      .max(BOT_ANCHOR_ID_MAX_CHARS)
      .optional()
      .describe(
        "Optional thread root identifier (e.g. from a delegated completion item's originThreadId) when routing bubbles to distinct threads. Omitted calls automatically inherit the active turn's thread."
      ),
    card: BotSendMessageCardInputSchema.optional().describe(
      'Optional standalone interactive card rendered below the bubble when delegated results arrive or a user decision is needed, letting the user pick predicted next steps or send custom feedback without opening child conversations.'
    ),
    replyToMessageId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe(
        'Optional exact message ID. Use only when a reference to an earlier human message adds clarity or when answering a human message from an Inbox item (Needs You). Omit for ordinary replies to the latest human message and for background progress updates. Never use your own message ID or invent an ID.'
      ),
    replaces: z
      .array(z.string().trim().min(1).max(128))
      .max(8)
      .optional()
      .describe(
        'list of bot_message IDs in this turn to supersede; unknown or already-superseded IDs are rejected'
      ),
    blockOnUser: z
      .boolean()
      .optional()
      .describe(
        'true pauses the turn awaiting a human reply; false posts a non-blocking progress update while you keep working'
      ),
    userActionRequired: z
      .string()
      .trim()
      .max(60)
      .optional()
      .describe(
        'optional terse sidebar status phrase (<= 60 chars, e.g. Review PR or Pick target) ONLY when the user must make a decision or act to unblock work; omit for routine answers or wrap-ups'
      ),
    sleep: z
      .boolean()
      .optional()
      .describe('true transitions the session to sleeping after delivering the message'),
    inboxItems: z
      .array(z.string().trim().min(1).max(128))
      .max(16)
      .optional()
      .describe('IDs of existing Needs-you cards to reference'),
  })
  .strict()
  .refine(
    (value) =>
      Boolean(value.markdown?.trim()) || Boolean(value.attachments?.length) || Boolean(value.card),
    {
      message: 'Provide markdown text, at least one attachment, or a card',
    }
  );

const BotSetStatusInputSchema = z
  .object({
    status: z
      .string()
      .trim()
      .max(MAX_BOT_STATUS_CHARS)
      .describe(
        'Short single-line working status shown in the coordinator conversation while working.'
      ),
  })
  .strict();

const BotStopInputSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .max(500)
      .optional()
      .describe('Optional internal reason for stopping; never shown to the user.'),
  })
  .strict();

const BotForwardMessagesInputSchema = z
  .object({
    targetSessionId: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .describe('Child session ID opened by this Bot to receive the verbatim user messages.'),
    turnIds: z
      .array(z.string().trim().min(1).max(200))
      .min(1)
      .max(10)
      .optional()
      .describe('Optional explicit human user turn IDs from this Bot chat to forward verbatim.'),
    latestCount: z
      .number()
      .int()
      .min(1)
      .max(5)
      .optional()
      .describe(
        'When turnIds is omitted, forward the latest N visible human messages (default 1).'
      ),
    note: z
      .string()
      .trim()
      .max(1000)
      .optional()
      .describe('Optional concise routing note prepended before the verbatim user messages.'),
  })
  .strict();

const BotRequestSecretInputSchema = z
  .object({
    action: z
      .enum(['request', 'list'])
      .optional()
      .describe(
        'request (default): ask the owner in Needs you; list: list stored secret metadata without values.'
      ),
    variable: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .describe(
        'Configuration variable name in UPPER_SNAKE_CASE (e.g. DEPLOY_API_KEY or MCP_LINEAR_TOKEN; required for action="request").'
      ),
    purpose: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe(
        'Why this credential is needed and what it unlocks; shown to the human before they enter anything (required for action="request").'
      ),
    mcpServer: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe(
        'Optional MCP server name this credential binds to; when set, variable must start with MCP_.'
      ),
    scopes: z
      .array(z.string().trim().min(1).max(128))
      .max(16)
      .optional()
      .describe('Optional upstream permissions the credential needs so the owner can verify them.'),
  })
  .strict();

const BotRecordingInputSchema = z
  .object({
    action: z
      .enum(['start', 'annotate', 'stop'])
      .describe(
        'start: begin a chaptered recording; annotate: stamp a chapter/assertion; stop: finalize and attach video + chapter manifest.'
      ),
    recordingId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe('Recording ID returned by action="start" (required for annotate and stop).'),
    title: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe('Short title of the UI verification recording (required for action="start").'),
    display: z
      .string()
      .trim()
      .max(32)
      .optional()
      .describe('Optional Linux X11 display (e.g. :99) for live ffmpeg capture.'),
    captureScreen: z
      .boolean()
      .optional()
      .describe('Optional macOS live screen capture via ffmpeg avfoundation.'),
    fps: z.number().int().min(1).max(30).optional().describe('Capture frame rate (default 10).'),
    kind: z
      .enum(['setup', 'test_start', 'assertion'])
      .optional()
      .describe('Chapter kind for action="annotate".'),
    description: z
      .string()
      .trim()
      .max(400)
      .optional()
      .describe('Description for kind="setup" (or optional note for kind="test_start").'),
    test: z
      .string()
      .trim()
      .max(200)
      .optional()
      .describe('Test name for kind="test_start" or kind="assertion".'),
    assertion: z
      .string()
      .trim()
      .max(400)
      .optional()
      .describe('Assertion text for kind="assertion".'),
    testResult: z
      .enum(['passed', 'failed', 'untested'])
      .optional()
      .describe('Outcome for kind="assertion".'),
    timestampMs: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Optional explicit timestamp in ms (defaults to elapsed recording time).'),
    summary: z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .optional()
      .describe(
        'Brief summary of the verification shown in the recording (required for action="stop").'
      ),
    videoPath: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .optional()
      .describe(
        'Optional workspace path to a recorded video (.mp4/.webm/.mov) when recorded externally (e.g. Playwright or simulator).'
      ),
  })
  .strict();

const BotReactInputSchema = z
  .object({
    emoji: z
      .string()
      .trim()
      .min(1)
      .max(MAX_BOT_REACTION_CHARS)
      .optional()
      .describe(
        'Short acknowledgement emoji shown on the user message bubble (such as "🫡", "👌", or "👍"). Defaults to "🫡".'
      ),
    targetTurnId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe(
        'Optional user turn id to attach the reaction to. Omit to react to the user message that triggered this turn.'
      ),
  })
  .strict();

const BotTriggerToolInputSchema = z
  .object({
    action: z
      .enum(['list', 'propose', 'pause'])
      .describe(
        '"list" reads mounted triggers and connector status; "propose" presents an interactive confirmation card to enable or update a connector trigger; "pause" pauses an existing trigger.'
      ),
    triggerId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe(
        'Target trigger id (required for "pause", optional when updating an existing trigger in "propose").'
      ),
    title: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .optional()
      .describe(
        'Short human-readable trigger title in the user language (required for "propose").'
      ),
    config: ConnectorTriggerConfigSchema.optional().describe(
      'Plugin-specific connector config: { pluginId: "schedule", trigger } (cron/interval/once/manual) or { pluginId: "github", repoFullNames, events, ... }. When omitted, GitHub shorthand fields (repoFullName/repoFullNames + events) may be passed instead.'
    ),
    repoFullName: GitHubRepoFullNameInputSchema.optional().describe(
      'Shorthand for GitHub connector: repository "owner/repo" to monitor.'
    ),
    repoFullNames: z
      .array(GitHubRepoFullNameInputSchema)
      .min(1)
      .max(16)
      .optional()
      .describe(
        'Shorthand for GitHub connector: multiple repositories ["owner/repo", ...] to monitor in one trigger.'
      ),
    events: z
      .array(GitHubTriggerEventKindSchema)
      .min(1)
      .max(6)
      .optional()
      .describe(
        'Shorthand for GitHub connector: events to watch ("issue.opened", "issue.commented", "pr.opened", "pr.review_requested", "workflow_run.failed", "release.published").'
      ),
    labels: z
      .array(z.string().trim().min(1).max(64))
      .max(12)
      .optional()
      .describe(
        'Shorthand for GitHub connector: optional label filter (matches items carrying at least one of these labels).'
      ),
    excludeBots: z
      .boolean()
      .optional()
      .describe('Shorthand for GitHub connector: exclude bot accounts (defaults to true).'),
    pollIntervalSec: z
      .number()
      .int()
      .min(30)
      .max(3600)
      .optional()
      .describe('Shorthand for GitHub connector: polling interval in seconds (defaults to 60).'),
    instruction: z
      .string()
      .trim()
      .min(1)
      .max(8192)
      .optional()
      .describe(
        'Clear instruction for what the Bot should summarize or do when matching events arrive (required for "propose").'
      ),
    policyMode: BotTriggerPolicyModeSchema.optional().describe(
      'Recommended permission mode: default to "summarize_and_notify" (Notify Only) unless the user explicitly asked to automatically create child conversations ("auto_delegate").'
    ),
    preflight: BotTriggerPreflightSchema.optional().describe(
      'Optional zero-token local preflight script executed before spawning an LLM session.'
    ),
    preset: z
      .enum(['sweep'])
      .optional()
      .describe(
        'Optional preset for action="propose". "sweep" proposes an opt-in 4h Sweep / Heartbeat read-only schedule trigger.'
      ),
    allowedRoleIds: z
      .array(z.string().trim().min(1).max(128))
      .max(16)
      .optional()
      .describe('Optional Agent Role IDs allowed when policyMode is "auto_delegate".'),
    markdown: z
      .string()
      .trim()
      .max(MAX_BOT_MESSAGE_CHARS)
      .optional()
      .describe(
        'Optional accompanying chat bubble message shown above the trigger confirmation card.'
      ),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.action === 'pause' && !value.triggerId) {
      ctx.addIssue({
        code: 'custom',
        path: ['triggerId'],
        message: 'triggerId is required for action "pause"',
      });
    }
    if (value.action === 'propose') {
      if (!value.title || !value.instruction) {
        ctx.addIssue({
          code: 'custom',
          path: !value.title ? ['title'] : ['instruction'],
          message: 'title and instruction are required when proposing a Bot trigger',
        });
      }
      const hasGitHubShorthand =
        Boolean(value.repoFullName || value.repoFullNames?.length) && Boolean(value.events?.length);
      if (!value.config && !hasGitHubShorthand) {
        ctx.addIssue({
          code: 'custom',
          path: ['config'],
          message:
            'Provide either config ({ pluginId, ... }) or GitHub shorthand (repoFullName and events) when proposing a trigger',
        });
      }
    }
  });

const BotCatalogInputSchema = z
  .object({
    botId: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe('Optional exact Bot ID to read one accessible Bot with its configuration.'),
    query: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe('Optional case-insensitive filter over Bot name, description, or id.'),
    kind: z
      .enum(['all', 'primary', 'specialist'])
      .optional()
      .describe('Filter by Bot kind: all (default), primary, or specialist.'),
    scope: z
      .enum(['mine', 'shared', 'all'])
      .optional()
      .describe(
        'Ownership filter: mine (default, only the requester’s Bots), shared (teammates’ workspace-visible specialist Bots), or all (mine + shared).'
      ),
    includeArchived: z.boolean().optional().describe('Include archived Bots (defaults to false).'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe('Maximum Bots to return (default 50, max 100).'),
  })
  .strict();

export type BotCatalogInput = z.infer<typeof BotCatalogInputSchema>;

export interface BotToolsDeps {
  registerSessionTool: ReturnType<typeof createSessionToolRegistrar>;
  botToolsExposure: BotToolsExposure;
  isToolAllowed: (name: string) => boolean;
  getSessionContext: () => McpSessionContext;
  jsonTextResult: (value: unknown, isError?: boolean) => CallToolResult;
  mcpErrorResult: (error: unknown) => CallToolResult;
  tryCreateCommandAttachmentTransfer: (token?: string) => SessionAttachmentTransfer | undefined;
  readCallerAttachmentHistory: (
    manager: LoroDocumentManager,
    sessionId: SessionId,
    meta?: SessionMeta
  ) => Promise<AttachmentHistoryTurn[]>;
  readDelegatedAttachmentTurn: (
    manager: LoroDocumentManager,
    targetSessionId: SessionId,
    turnId: string,
    callerMachineId: MachineId
  ) => Promise<AttachmentHistoryTurn | undefined>;
  dispatchChildSession?: (input: TicketDispatchChildInput) => Promise<TicketDispatchChildResult>;
}

export interface BotCatalogContext {
  ctx: Pick<McpSessionContext, 'sessionId'>;
  requesterUserId: string;
  workspaceId: WorkspaceId;
  manager: LoroDocumentManager;
}

export interface BotCatalogDeps {
  withWorkspace: <T>(
    loggerName: string,
    fn: (input: BotCatalogContext) => Promise<T>
  ) => Promise<T>;
  mcpErrorResult: (error: unknown) => CallToolResult;
}

type SessionBackend = Awaited<ReturnType<typeof createSessionBackend>>;
type BotTurnHistoryOutput = Extract<
  Parameters<SessionBackend['applyHistoryAction']>[0],
  { kind: 'bot-output' }
>['output'];

type BotTurnOutputInput =
  | {
      kind: 'message';
      markdown?: string;
      attachments?: string[];
      threadId?: string;
      card?: z.infer<typeof BotSendMessageCardInputSchema>;
      replyToMessageId?: string;
      replaces?: string[];
      blockOnUser?: boolean;
      userActionRequired?: string;
      sleep?: boolean;
      inboxItems?: string[];
    }
  | { kind: 'status'; status: string }
  | { kind: 'reaction'; emoji?: string; targetTurnId?: string };

interface BotToolContextOptions {
  toolName?: string;
  requireBotSession?: boolean;
  allowBotChild?: boolean;
  requireInteractive?: boolean;
  requireOwner?: boolean;
  requireOwnPrimaryBot?: boolean;
  requireWorkspaceScope?: boolean;
  resolveCallerBot?: boolean;
}

interface BotToolContext<TOwnPrimary extends boolean = false, TOwner extends boolean = false> {
  ctx: McpSessionContext;
  daemon: DaemonWorkspace;
  workspaceId: WorkspaceId;
  sessionId: SessionId;
  meta: SessionMeta;
  callerUserId: TOwnPrimary extends true
    ? string
    : TOwner extends true
      ? string
      : string | undefined;
  requesterUserId: TOwnPrimary extends true
    ? string
    : TOwner extends true
      ? string
      : string | undefined;
  callerBot: TOwnPrimary extends true ? VerifiedWorkspaceBot : VerifiedWorkspaceBot | null;
  isOwnPrimaryBot: TOwnPrimary extends true ? true : boolean;
}

const collapseBoundedText = (raw: string, maxChars: number): string =>
  raw.replace(/\s+/g, ' ').trim().slice(0, maxChars);

const toAgentBotActions = (items: readonly BotSendMessageActionInput[], idPrefix: string) =>
  items.map((item, idx) => ({
    ...item,
    id: item.id?.trim() || `${idPrefix}-${idx + 1}`,
    source: 'agent' as const,
  }));

const buildTriggerEnableAction = (spec: {
  id: string;
  label: string;
  description: string;
  tone: 'primary' | 'default';
  payload: BotTriggerUpsertPayload;
}): BotSendMessageActionInput => ({
  id: spec.id,
  label: spec.label,
  description: spec.description,
  tone: spec.tone,
  intent: {
    kind: 'client_command',
    command: BOT_CLIENT_COMMANDS.triggerEnable,
    params: { payload: spec.payload },
  },
});

const formatCollabRequestSummary = (req: BotCollabRequestDoc) => ({
  requestId: req.id,
  kind: resolveBotCollabRequestKind(req),
  toBotId: req.toBotId,
  toBotName: req.toBotName,
  toOwnerUserId: req.toOwnerUserId,
  ...(req.toOwnerName ? { toOwnerName: req.toOwnerName } : {}),
  ...(req.fromUserName ? { fromUserName: req.fromUserName } : {}),
  status: toRequesterVisibleCollabStatus(req.status),
  prompt: req.prompt,
  ...(req.attachments
    ? {
        attachments: req.attachments.map((item) => ({
          fileName: item.fileName ?? item.type,
          sizeBytes: item.sizeBytes,
        })),
      }
    : {}),
  ...(req.status === 'completed' && req.replyText ? { replyText: req.replyText } : {}),
  // The full file reaches the requesting conversation with the result.
  ...(req.status === 'completed' && req.replyFile
    ? { replyTextIsExcerpt: true, fullReplyFileName: req.replyFile.fileName }
    : {}),
  ...((req.status === 'rejected' || req.status === 'cancelled') && req.rejectionReason
    ? { rejectionReason: req.rejectionReason }
    : {}),
  ...(req.status === 'failed' ? { error: req.error } : {}),
  createdAt: new Date(req.createdAt).toISOString(),
  updatedAt: new Date(req.updatedAt).toISOString(),
});

async function resolveVerifiedSessionBot(
  daemon: DaemonWorkspace,
  meta: SessionMeta,
  allowBotChild = false
): Promise<VerifiedWorkspaceBot | null> {
  const read = allowBotChild
    ? await readVerifiedWorkspaceBotForSessionOrChildStrict(
        daemon.manager.repo,
        daemon.workspaceId,
        meta
      )
    : await readVerifiedWorkspaceBotForSessionStrict(daemon.manager.repo, daemon.workspaceId, meta);
  if (read.status === 'read_error') {
    throw new Error('Unable to verify Bot ownership from the workspace catalog');
  }
  if (read.status !== 'ok') {
    throw new Error('Bot not found or ownership verification failed');
  }
  return read.bot;
}

const INBOX_IMAGE_URL_EXT = /\.(png|jpe?g|webp|gif|avif)(?:$|[?#])/i;
const INBOX_VIDEO_URL_EXT = /\.(mp4|webm|mov)(?:$|[?#])/i;
const UNSAFE_URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:(?:\/\/|[^\s]*)/;

const tryParseSafeHttpUrl = (value: string): string | null => {
  try {
    const parsed = new URL(value);
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !parsed.username &&
      !parsed.password
    ) {
      return value;
    }
  } catch {
    return null;
  }
  return null;
};

const inferInboxAttachmentKindFromUrl = (url: string): BotInboxAttachment['kind'] => {
  if (INBOX_VIDEO_URL_EXT.test(url)) return 'recording';
  if (INBOX_IMAGE_URL_EXT.test(url)) return 'image';
  return 'link';
};

const isVideoFilePayload = (mimeType?: string, fileName?: string): boolean =>
  Boolean(
    mimeType?.toLowerCase().startsWith('video/') || (fileName && INBOX_VIDEO_URL_EXT.test(fileName))
  );

/**
 * Resolves `BotInboxAttachmentInput[]` (safe http(s) URLs, `image:<id>`, `file:<id>`,
 * or workspace-contained local file paths) into persisted `BotInboxAttachment[]`
 * with raw machine paths eliminated.
 */
export async function resolveBotInboxAttachmentInputs(args: {
  attachments: readonly BotInboxAttachmentInput[] | undefined;
  cwd: string;
  workspaceId: WorkspaceId;
  sessionId: SessionId;
  machineId: MachineId;
  relay?: SessionAttachmentTransfer;
  readCallerHistory: () => Promise<readonly AttachmentHistoryTurn[]>;
  readDelegatedTurn: (
    targetSessionId: SessionId,
    delegatedTurnId: string
  ) => Promise<AttachmentHistoryTurn | undefined>;
}): Promise<BotInboxAttachment[] | undefined> {
  if (args.attachments === undefined) return undefined;
  if (args.attachments.length === 0) return [];

  const resolvedSlots = new Array<BotInboxAttachment | undefined>(args.attachments.length);
  const localIndices: number[] = [];
  const localInputs: string[] = [];

  for (const [index, entry] of args.attachments.entries()) {
    const ref = entry.ref.trim();
    const safeUrl = tryParseSafeHttpUrl(ref);
    if (safeUrl) {
      resolvedSlots[index] = BotInboxAttachmentSchema.parse({
        label: entry.label,
        ref: safeUrl,
        kind: entry.kind ?? inferInboxAttachmentKindFromUrl(safeUrl),
      });
      continue;
    }
    const isSessionRef = ref.startsWith('image:') || ref.startsWith('file:');
    if (!isSessionRef && UNSAFE_URI_SCHEME_RE.test(ref)) {
      throw new Error(`Unsupported attachment URL or scheme: ${ref}`);
    }
    localIndices.push(index);
    localInputs.push(ref);
  }

  if (localInputs.length > 0) {
    const prepared = await resolveOrPrepareSessionAttachments({
      inputs: localInputs,
      cwd: args.cwd,
      containWithin: args.cwd,
      workspaceId: args.workspaceId,
      callerSessionId: args.sessionId,
      targetSessionId: args.sessionId,
      sourceMachineId: args.machineId,
      relay: args.relay,
      readCallerHistory: args.readCallerHistory,
      readDelegatedTurn: args.readDelegatedTurn,
    });
    for (const [i, attachment] of prepared.entries()) {
      const slotIndex = localIndices[i]!;
      const source = args.attachments[slotIndex]!;
      if (attachment.type === 'image') {
        resolvedSlots[slotIndex] = BotInboxAttachmentSchema.parse({
          label: source.label,
          ref: `image:${attachment.imageId}`,
          kind: source.kind ?? 'image',
        });
      } else {
        resolvedSlots[slotIndex] = BotInboxAttachmentSchema.parse({
          label: source.label,
          ref: `file:${attachment.fileId}`,
          kind:
            source.kind ??
            (isVideoFilePayload(attachment.mimeType, attachment.fileName) ? 'recording' : 'file'),
        });
      }
    }
  }

  return resolvedSlots.filter((item): item is BotInboxAttachment => item !== undefined);
}

/** Registers coordinator/Bot MCP tools using the server's scoped session registrar. */
export function registerBotTools(deps: BotToolsDeps): void {
  const {
    registerSessionTool,
    botToolsExposure,
    isToolAllowed,
    getSessionContext,
    jsonTextResult,
    mcpErrorResult,
    tryCreateCommandAttachmentTransfer,
    readCallerAttachmentHistory,
    readDelegatedAttachmentTurn,
  } = deps;

  async function resolveBotToolContext(
    options: BotToolContextOptions & { requireOwnPrimaryBot: true }
  ): Promise<BotToolContext<true, true>>;
  async function resolveBotToolContext(
    options: BotToolContextOptions & { requireOwner: true }
  ): Promise<BotToolContext<false, true>>;
  async function resolveBotToolContext(
    options?: BotToolContextOptions
  ): Promise<BotToolContext<false, false>>;
  async function resolveBotToolContext(
    options: BotToolContextOptions = {}
  ): Promise<BotToolContext<boolean, boolean>> {
    const ctx = getSessionContext();
    const daemon = getDaemonWorkspace();
    const requireWorkspaceScope = options.requireWorkspaceScope ?? true;
    const toolLabel = options.toolName;
    if (
      !daemon ||
      (requireWorkspaceScope &&
        (ctx.workspaceId !== daemon.workspaceId || ctx.machineId !== daemon.machineId))
    ) {
      throw new Error(
        toolLabel
          ? `${toolLabel} requires the local daemon workspace`
          : 'Coordinator tools require an active daemon session'
      );
    }
    const requesterUserId = ctx.frozenInvocation?.requesterUserId?.trim() || undefined;
    if ((options.requireOwnPrimaryBot || options.requireOwner) && !requesterUserId) {
      throw new Error(`${toolLabel ?? BOT_REQUEST_TOOL_NAME} requires an authenticated Turn user`);
    }
    const sessionId = ctx.sessionId;
    const meta = await getAliveDocMeta<SessionMeta>(daemon.manager, getSessionRoomId(sessionId));
    const isBackground = meta ? isBotBackgroundContextSession(meta) : false;
    const isBotOrAllowedChild = Boolean(
      meta && (isBotSession(meta) || (options.allowBotChild && Boolean(meta.openedByBotId?.trim())))
    );
    if (
      !meta ||
      (options.requireBotSession && !isBotOrAllowedChild) ||
      ((options.requireInteractive || options.requireOwnPrimaryBot) && isBackground)
    ) {
      if (options.requireOwnPrimaryBot) {
        throw new Error(
          `${toolLabel ?? BOT_REQUEST_TOOL_NAME} is only available in your Primary Bot conversation`
        );
      }
      if (options.requireInteractive) {
        throw new Error(
          `${toolLabel ?? BOT_TRIGGER_TOOL_NAME} is only available in interactive Bot conversations`
        );
      }
      throw new Error('Coordinator tools are available only inside a coordinator conversation');
    }

    const callerUserId = requesterUserId || meta.userId;
    const callerBot =
      options.resolveCallerBot || options.requireOwner || options.requireOwnPrimaryBot
        ? await resolveVerifiedSessionBot(daemon, meta, Boolean(options.allowBotChild))
        : null;
    if (options.allowBotChild && !isBotSession(meta) && (!callerBot || callerBot.isArchived)) {
      throw new Error('Owning Bot is unavailable or archived');
    }
    if (options.requireOwner && callerBot && callerBot.ownerUserId !== requesterUserId) {
      throw new Error(
        `${toolLabel ?? BOT_TRIGGER_TOOL_NAME} is only available to the owner of this Bot`
      );
    }
    const isOwnPrimaryBot = isOwnedActivePrimaryBot(callerBot, requesterUserId);
    if (options.requireOwnPrimaryBot && !isOwnPrimaryBot) {
      throw new Error(
        `${toolLabel ?? BOT_REQUEST_TOOL_NAME} is only available in your Primary Bot conversation`
      );
    }

    return {
      ctx,
      daemon,
      workspaceId: daemon.workspaceId,
      sessionId,
      meta,
      callerUserId,
      requesterUserId,
      callerBot,
      isOwnPrimaryBot,
    };
  }

  const resolveScopedInboxAttachments = (
    attachments: readonly BotInboxAttachmentInput[] | undefined,
    context: Pick<BotToolContext, 'ctx' | 'daemon' | 'workspaceId' | 'sessionId' | 'meta'>
  ) =>
    resolveBotInboxAttachmentInputs({
      attachments,
      cwd: context.ctx.workdir,
      workspaceId: context.workspaceId,
      sessionId: context.sessionId,
      machineId: context.daemon.machineId,
      relay: tryCreateCommandAttachmentTransfer(),
      readCallerHistory: () =>
        readCallerAttachmentHistory(context.daemon.manager, context.sessionId, context.meta),
      readDelegatedTurn: (targetSessionId, delegatedTurnId) =>
        readDelegatedAttachmentTurn(
          context.daemon.manager,
          targetSessionId,
          delegatedTurnId,
          context.daemon.machineId
        ),
    });

  if (botToolsExposure !== 'none' && botToolsExposure !== 'collab_request') {
    const applyBotTurnOutput = async (output: BotTurnOutputInput): Promise<CallToolResult> => {
      const { ctx, daemon, workspaceId, sessionId, meta, callerUserId } =
        await resolveBotToolContext({
          requireBotSession: true,
        });
      const sessionDoc = await daemon.manager.getOrCreateSessionDoc(sessionId);
      const backend = await createSessionBackend(sessionDoc, meta);
      const now = getServerNow();
      const turnId = daemon.readActiveAssistantTurnId?.(sessionId);
      const commitOutput = async (payload: BotTurnHistoryOutput): Promise<void> => {
        const result = await backend.applyHistoryAction({
          kind: 'bot-output',
          ...(turnId ? { turnId } : {}),
          output: payload,
        });
        if (!result.matched) {
          throw new Error('No open assistant turn is available for coordinator output');
        }
      };

      if (output.kind === 'status') {
        const normalizedStatus = collapseBoundedText(output.status, MAX_BOT_STATUS_CHARS);
        await commitOutput({ kind: 'status', status: normalizedStatus, updatedAt: now });
        return jsonTextResult({ ok: true, status: normalizedStatus });
      }

      if (output.kind === 'reaction') {
        const normalizedEmoji = output.emoji?.trim() || DEFAULT_BOT_REACTION_EMOJI;
        const normalizedTargetTurnId = output.targetTurnId?.trim() || undefined;
        await commitOutput({
          kind: 'reaction',
          emoji: normalizedEmoji,
          ...(normalizedTargetTurnId ? { targetTurnId: normalizedTargetTurnId } : {}),
          createdAt: now,
        });
        return jsonTextResult({
          ok: true,
          emoji: normalizedEmoji,
          ...(normalizedTargetTurnId ? { targetTurnId: normalizedTargetTurnId } : {}),
        });
      }

      const messageId = randomUUID();
      if (output.sleep && output.blockOnUser) {
        throw new Error('sleep and blockOnUser cannot both be true');
      }
      const userActionLabel = output.blockOnUser ? output.userActionRequired?.trim() : undefined;
      if (output.userActionRequired?.trim() && !output.blockOnUser) {
        throw new Error('userActionRequired requires blockOnUser');
      }
      if (userActionLabel && userActionLabel.length > 60) {
        throw new Error('userActionRequired must be at most 60 characters');
      }
      if (isBotBackgroundContextSession(meta)) {
        if (!turnId) {
          throw new Error(
            'cannot verify unprompted outbound message cap without an active background turn id'
          );
        }
        const currentTurn = await backend.history.readTurn(turnId);
        if (currentTurn?.state !== 'ready') {
          throw new Error(
            'cannot verify unprompted outbound message cap while background turn history is unavailable'
          );
        }
        const turnItems = currentTurn.turn.items ?? [];
        const replacedInTurn = new Set<string>();
        for (const item of turnItems) {
          const rec = item as { type?: string; replaces?: string[] };
          if (rec.type === 'bot_message' && Array.isArray(rec.replaces)) {
            for (const target of rec.replaces) replacedInTurn.add(target);
          }
        }
        const liveMessageIds = new Set<string>();
        for (const item of turnItems) {
          const rec = item as { type?: string; id?: string };
          if (rec.type === 'bot_message' && rec.id && !replacedInTurn.has(rec.id)) {
            liveMessageIds.add(rec.id);
          }
        }
        const replacesLiveInTurn = Boolean(
          output.replaces?.some((targetId) => liveMessageIds.has(targetId.trim()))
        );
        if (!replacesLiveInTurn && liveMessageIds.size >= BOT_UNPROMPTED_MSG_CAP) {
          throw new Error(
            `unprompted outbound message cap (${BOT_UNPROMPTED_MSG_CAP}) reached for this background turn; use replaces to refresh an existing bubble, finish the turn, or raise one concise Inbox card instead`
          );
        }
      }
      const isOwnerCaller = !callerUserId || callerUserId === daemon.userId;
      let inboxItemIds = output.inboxItems?.length
        ? Array.from(new Set(output.inboxItems.map((id) => id.trim()).filter(Boolean)))
        : undefined;
      if (!inboxItemIds?.length && isOwnerCaller && turnId) {
        const cards = await readBotInboxCardsFromRepo(
          daemon.manager.repo,
          workspaceId,
          daemon.userId
        );
        const sessionBotId = readSessionBotId(meta);
        const turnLinkedIds = new Set<string>();
        for (const card of Object.values(cards)) {
          if (card.sourceTurnId === turnId && (!sessionBotId || card.botId === sessionBotId)) {
            turnLinkedIds.add(card.id);
          }
        }
        const causalUserTurnId = turnId.startsWith('assistant:')
          ? turnId.slice('assistant:'.length)
          : undefined;
        if (causalUserTurnId) {
          const causalTurn = await Promise.resolve(
            backend.history.readTurn(causalUserTurnId)
          ).catch(() => null);
          const causalConfig =
            causalTurn?.state === 'ready' && causalTurn.turn.role === 'user'
              ? normalizeSessionTurnInputConfig(causalTurn.turn.inputConfig)
              : undefined;
          if (causalConfig?.replyTo?.target.kind === 'inbox_card') {
            const inheritedId = causalConfig.replyTo.target.cardId;
            const card = cards[inheritedId];
            if (card && (!sessionBotId || card.botId === sessionBotId)) {
              turnLinkedIds.add(inheritedId);
            }
          }
        }
        if (turnLinkedIds.size > 0) {
          inboxItemIds = Array.from(turnLinkedIds);
        }
      }
      if (inboxItemIds?.length) {
        if (!isOwnerCaller) {
          throw new Error('inboxItems is only available on the Bot owner daemon');
        }
        const cards = await readBotInboxCardsFromRepo(
          daemon.manager.repo,
          workspaceId,
          daemon.userId
        );
        const sessionBotId = readSessionBotId(meta);
        for (const id of inboxItemIds) {
          const card = cards[id];
          if (!card) throw new Error(`unknown inbox item: ${id}`);
          if (sessionBotId && card.botId !== sessionBotId) {
            throw new Error(`inbox item belongs to another Bot: ${id}`);
          }
        }
      }
      let images: SessionImagePayload[] | undefined;
      let files: SessionFilePayload[] | undefined;
      if (output.attachments?.length) {
        const resolvedAttachments = await resolveOrPrepareSessionAttachments({
          inputs: output.attachments,
          cwd: ctx.workdir,
          containWithin: ctx.workdir,
          workspaceId,
          callerSessionId: sessionId,
          targetSessionId: sessionId,
          sourceMachineId: daemon.machineId,
          relay: tryCreateCommandAttachmentTransfer(),
          readCallerHistory: () => readCallerAttachmentHistory(daemon.manager, sessionId, meta),
          readDelegatedTurn: (targetSessionId, delegatedTurnId) =>
            readDelegatedAttachmentTurn(
              daemon.manager,
              targetSessionId,
              delegatedTurnId,
              daemon.machineId
            ),
        });
        const nextImages: SessionImagePayload[] = [];
        const nextFiles: SessionFilePayload[] = [];
        for (const attachment of resolvedAttachments) {
          if (attachment.type === 'image') {
            const { type: _, ...imagePayload } = attachment;
            nextImages.push(imagePayload);
          } else {
            nextFiles.push(attachment);
          }
        }
        if (nextImages.length > 0) images = nextImages;
        if (nextFiles.length > 0) files = nextFiles;
      }

      const replyTo = await resolveBotOutboundReplyRef({
        history: backend.history,
        activeAssistantTurnId: turnId,
        explicitThreadId: output.threadId,
        explicitReplyToMessageId: output.replyToMessageId,
      });
      if (output.replyToMessageId && !replyTo) {
        throw new Error(
          'replyToMessageId must identify a visible human message in this conversation'
        );
      }
      let normalizedCard: BotProactiveCardSpec | undefined = output.card
        ? normalizeBotProactiveCard({
            ...output.card,
            actions: toAgentBotActions(output.card.actions, 'card-act'),
          })
        : undefined;
      const mergedLinkedIds: SessionId[] = [];
      const seenLinkedIds = new Set<string>();
      for (const id of [
        ...(output.markdown ? extractLinkedSessionIdsFromText(output.markdown) : []),
        ...(normalizedCard?.summary ? extractLinkedSessionIdsFromText(normalizedCard.summary) : []),
        ...extractActionLinkedSessionIds(normalizedCard?.actions),
      ]) {
        if (!seenLinkedIds.has(id) && mergedLinkedIds.length < BOT_LINKED_SESSIONS_MAX_COUNT) {
          seenLinkedIds.add(id);
          mergedLinkedIds.push(id);
        }
      }
      const linkedSessionIds = mergedLinkedIds.length > 0 ? mergedLinkedIds : undefined;

      if (normalizedCard && (linkedSessionIds?.length || normalizedCard.workItemId)) {
        const snapshotTurnBySession: Record<string, string> = {};
        const targetWorkItemIds = new Set<string>();
        if (normalizedCard.workItemId) {
          targetWorkItemIds.add(normalizedCard.workItemId);
        }
        for (const sid of new Set<SessionId>(linkedSessionIds ?? [])) {
          const childMeta = await getAliveDocMeta<SessionMeta>(
            daemon.manager,
            getSessionRoomId(sid)
          ).catch(() => undefined);
          if (!childMeta) continue;
          snapshotTurnBySession[sid] = childMeta.latestUserMsgId?.trim() ?? '';
          if (childMeta.workItemId?.trim()) {
            targetWorkItemIds.add(childMeta.workItemId.trim());
          }
        }
        if (targetWorkItemIds.size > 0) {
          const aliveSessions = await listAliveSessionMetas(daemon.manager);
          for (const entry of aliveSessions) {
            const entrySid = entry.meta.id;
            if (!entrySid) continue;
            const effectiveGroupId = entry.meta.workItemId?.trim() || entrySid;
            if (!targetWorkItemIds.has(effectiveGroupId)) continue;
            snapshotTurnBySession[entrySid] = entry.meta.latestUserMsgId?.trim() ?? '';
          }
        }
        if (Object.keys(snapshotTurnBySession).length > 0) {
          normalizedCard = {
            ...normalizedCard,
            snapshotTurnBySession,
          };
        }
      }

      let inboxCardId: string | undefined;
      if (normalizedCard && isOwnerCaller) {
        const resolvedCardAttachments = output.card?.attachments?.length
          ? await resolveScopedInboxAttachments(output.card.attachments, {
              ctx,
              daemon,
              workspaceId,
              sessionId,
              meta,
            })
          : undefined;
        const metaBotId = readSessionBotId(meta) ?? (sessionId as unknown as BotId);
        const cardKind = normalizedCard.kind ?? 'next_step';
        const cardId = randomUUID();
        const inboxCard = createAgentInboxCardDoc({
          id: cardId,
          forUserId: daemon.userId,
          botId: metaBotId,
          sourceSessionId: sessionId,
          ...(turnId ? { sourceTurnId: turnId } : {}),
          sourceMessageId: messageId,
          kind: cardKind,
          title: normalizedCard.title,
          ...(normalizedCard.summary ? { summary: normalizedCard.summary } : {}),
          options: botCardActionsToInboxOptions(normalizedCard.actions, normalizedCard.kind),
          ...(resolvedCardAttachments?.length ? { attachments: resolvedCardAttachments } : {}),
          priority: 0,
          isBlocking: cardKind === 'decision' || cardKind === 'review_ready',
          urgency: 'important',
          createdAt: now,
        });
        await upsertBotInboxCardInRepo(
          daemon.manager.repo,
          daemon.workspaceId,
          daemon.userId,
          cardId,
          () => inboxCard
        );
        inboxCardId = cardId;
      }
      try {
        await commitOutput({
          kind: 'message',
          id: messageId,
          body: output.markdown ?? '',
          ...(images ? { images } : {}),
          ...(files ? { files } : {}),
          ...(replyTo ? { replyTo } : {}),
          ...(linkedSessionIds?.length ? { linkedSessionIds } : {}),
          ...(inboxCardId ? { inboxCardId } : {}),
          ...(inboxItemIds?.length ? { inboxItemIds } : {}),
          ...(output.replaces?.length ? { replaces: output.replaces } : {}),
          ...(output.replaces?.length ? { edited: true } : {}),
          ...(normalizedCard ? { card: normalizedCard } : {}),
          createdAt: now,
        });
      } catch (error) {
        if (inboxCardId) {
          await deleteBotInboxCardInRepo(
            daemon.manager.repo,
            daemon.workspaceId,
            daemon.userId,
            inboxCardId
          ).catch(() => {});
        }
        throw error;
      }
      if (meta.bot) {
        await patchSessionBotMarkerFresh(daemon.manager, sessionId, (current) => {
          if (output.sleep) {
            return { turnState: 'sleeping', userActionRequired: null };
          }
          if (output.blockOnUser) {
            return userActionLabel
              ? { turnState: 'blocked', userActionRequired: userActionLabel }
              : { turnState: 'sleeping', userActionRequired: null };
          }
          // Non-blocking progress update must never clobber a concurrent 'blocked' state.
          if (current.turnState === 'blocked') return null;
          return { turnState: 'working', userActionRequired: null };
        });
      }

      await sessionDoc.setLastMessageAt(now);
      if (readSessionBotContextKind(meta) === 'channel' && daemon.botTriggers) {
        const attachments: ChannelAttachment[] = [
          ...(images ?? []).map((payload) => ({ kind: 'image' as const, payload })),
          ...(files ?? []).map((payload) => ({ kind: 'file' as const, payload })),
        ];
        await daemon.botTriggers
          .getConnectionRuntime()
          .deliverChannelBotMessage({
            sessionId,
            ...(turnId ? { turnId } : {}),
            messageId,
            body: output.markdown ?? '',
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(normalizedCard ? { card: normalizedCard } : {}),
          })
          .catch(() => {});
      }
      const totalActionCount = normalizedCard?.actions.length ?? 0;
      const botTurnEnd = output.sleep
        ? ('sleep' as const)
        : output.blockOnUser
          ? ('blocking_message' as const)
          : undefined;
      return jsonTextResult({
        ok: true,
        messageId,
        ...(botTurnEnd ? { botTurnEnd } : { botTurnProgress: true }),
        ...(inboxCardId ? { inboxCardId } : {}),
        ...(replyTo ? { threadId: replyTo.threadRootId } : {}),
        ...(images ? { imageCount: images.length } : {}),
        ...(files ? { fileCount: files.length } : {}),
        ...(normalizedCard ? { hasCard: true } : {}),
        ...(totalActionCount > 0 ? { actionCount: totalActionCount } : {}),
      });
    };

    registerSessionTool(
      BOT_SEND_MESSAGE_TOOL_NAME,
      {
        summary:
          'Send a visible Bot message to the user, or from a child session send an update to the parent Bot.',
        title: 'Send message to user or parent Bot',
        description:
          'Send Markdown to the current chat or configured trigger destinations. Plain assistant text stays hidden and cannot end a turn. Set blockOnUser=true when handing the floor back, blockOnUser=false for a non-blocking acknowledgment or progress update while work continues (then call lody_bot_stop when nothing remains), or sleep=true to sleep after delivery. In Lody Bot chat, link Needs-you cards inline as [short action phrase](inbox:<cardId>) and pass inboxItems=[<cardId>], cite files with <ref_file path="..." lines="..." /> or <ref_snippet path="..." lines="...">...</ref_snippet>, use full PR URLs for PR chips, and lody://session/<id> for session chips. When called from a Bot-started child session, delivers a direct update message back to the parent Bot (accepts markdown and optional attachments only). Attach images, videos or documents via "image:<id>", "file:<id>" or workspace paths. Ready to call without lody_help.',
        inputSchema: BotSendMessageInputSchema,
        exemptFromHelp: true,
      },
      async (args) => {
        try {
          const probeCtx = await resolveBotToolContext({
            toolName: BOT_SEND_MESSAGE_TOOL_NAME,
            requireBotSession: true,
            allowBotChild: true,
            resolveCallerBot: true,
          });
          if (!isBotSession(probeCtx.meta)) {
            const childMarkdown = args.markdown?.trim();
            if (!childMarkdown) {
              throw new Error('markdown is required when sending an update to the parent Bot');
            }
            if (
              args.sleep ||
              args.card ||
              args.replaces?.length ||
              args.inboxItems?.length ||
              args.userActionRequired?.trim()
            ) {
              throw new Error(
                'a child-to-parent Bot message only accepts markdown, attachments, and optional blockOnUser'
              );
            }
            const parentBot = probeCtx.callerBot;
            const parentSessionId = parentBot?.activeSessionId;
            if (!parentBot || !parentSessionId || parentSessionId === probeCtx.sessionId) {
              throw new Error('Parent Bot active session is unavailable');
            }
            const parentMeta = await getAliveDocMeta<SessionMeta>(
              probeCtx.daemon.manager,
              getSessionRoomId(parentSessionId)
            );
            if (!parentMeta || !isBotSession(parentMeta)) {
              throw new Error('Parent Bot session metadata is unavailable');
            }
            const resolvedAttachments = args.attachments?.length
              ? await resolveOrPrepareSessionAttachments({
                  inputs: args.attachments,
                  cwd: probeCtx.ctx.workdir,
                  containWithin: probeCtx.ctx.workdir,
                  workspaceId: probeCtx.workspaceId,
                  callerSessionId: probeCtx.sessionId,
                  targetSessionId: parentSessionId,
                  sourceMachineId: probeCtx.daemon.machineId,
                  relay: tryCreateCommandAttachmentTransfer(),
                  readCallerHistory: () =>
                    readCallerAttachmentHistory(
                      probeCtx.daemon.manager,
                      probeCtx.sessionId,
                      probeCtx.meta
                    ),
                  readDelegatedTurn: (targetSessionId, delegatedTurnId) =>
                    readDelegatedAttachmentTurn(
                      probeCtx.daemon.manager,
                      targetSessionId,
                      delegatedTurnId,
                      probeCtx.daemon.machineId
                    ),
                })
              : undefined;
            const now = getServerNow();
            const childTitle = probeCtx.meta.title?.trim() || 'Child session';
            const wakePrompt = `[Child message: child "${childTitle}" (${probeCtx.sessionId})]\n${childMarkdown}`;
            await enqueueBotSessionTurn({
              manager: probeCtx.daemon.manager,
              workspaceId: probeCtx.workspaceId,
              bot: parentBot,
              sessionId: parentSessionId,
              machineId: probeCtx.daemon.machineId,
              meta: parentMeta,
              userId: probeCtx.daemon.userId,
              prompt: wakePrompt,
              ...(resolvedAttachments?.length ? { attachments: resolvedAttachments } : {}),
              operationId: `botChildMsg:${probeCtx.sessionId}:${now}`,
              author: { v: 1, kind: 'system' },
              now,
              enqueueSessionCheck: probeCtx.daemon.enqueueSessionCheck,
            });
            await patchSessionBotMarkerFresh(probeCtx.daemon.manager, parentSessionId, (current) =>
              current.turnState === 'sleeping' ? { turnState: 'working' } : null
            );
            return jsonTextResult({
              ok: true,
              deliveredToParentBotId: parentBot.id,
              parentSessionId,
              ...(resolvedAttachments?.length
                ? { attachmentCount: resolvedAttachments.length }
                : {}),
            });
          }

          return await applyBotTurnOutput({
            kind: 'message',
            markdown: args.markdown,
            attachments: args.attachments,
            threadId: args.threadId,
            card: args.card,
            replyToMessageId: args.replyToMessageId,
            replaces: args.replaces,
            blockOnUser: args.blockOnUser,
            userActionRequired: args.userActionRequired,
            sleep: args.sleep,
            inboxItems: args.inboxItems,
          });
        } catch (error) {
          return mcpErrorResult(error);
        }
      }
    );

    if (isToolAllowed(BOT_FORWARD_MESSAGES_TOOL_NAME)) {
      registerSessionTool(
        BOT_FORWARD_MESSAGES_TOOL_NAME,
        {
          summary: 'Forward verbatim human messages and their attachments to a child session.',
          title: 'Forward user messages to child session',
          description:
            'Forward exact verbatim human messages (and any attached images/files) from this Bot conversation to a child session opened by this Bot, so nothing is paraphrased or dropped. Pass explicit turnIds or latestCount (default 1). Ready to call directly without lody_help.',
          inputSchema: BotForwardMessagesInputSchema,
          exemptFromHelp: true,
        },
        async (args) => {
          try {
            const context = await resolveBotToolContext({
              toolName: BOT_FORWARD_MESSAGES_TOOL_NAME,
              requireBotSession: true,
              resolveCallerBot: true,
            });
            const botId = context.callerBot?.id ?? readSessionBotId(context.meta);
            const targetSessionId = args.targetSessionId.trim() as SessionId;
            if (targetSessionId === context.sessionId) {
              throw new Error(
                'targetSessionId must be a child session, not the current Bot session'
              );
            }
            const targetMeta = await getAliveDocMeta<SessionMeta>(
              context.daemon.manager,
              getSessionRoomId(targetSessionId)
            );
            if (!targetMeta) {
              throw new Error(`Target child session not found: ${targetSessionId}`);
            }
            const belongsToBot =
              (botId && targetMeta.openedByBotId?.trim() === botId) ||
              targetMeta.openedBySessionId === context.sessionId;
            if (!belongsToBot) {
              throw new Error('Target session does not belong to this Bot');
            }
            if (targetMeta.userId?.trim() && targetMeta.userId.trim() !== context.daemon.userId) {
              throw new Error('Target session belongs to another user');
            }

            const callerDoc = await context.daemon.manager.getOrCreateSessionDoc(context.sessionId);
            const callerBackend = await createSessionBackend(callerDoc, context.meta);
            const visibleHumanTurns: Array<{
              readonly id: string;
              readonly text: string;
              readonly attachmentRefs: readonly string[];
            }> = [];

            const extractTurn = (turn: {
              readonly id: string;
              readonly role: string;
              readonly author?: unknown;
              readonly items?: readonly unknown[];
            }) => {
              if (turn.role !== 'user') return null;
              if (!isHumanOrLegacyMessageAuthor(readMessageAuthor(turn.author))) return null;
              const texts: string[] = [];
              const attachmentRefs: string[] = [];
              for (const rawItem of turn.items ?? []) {
                if (!rawItem || typeof rawItem !== 'object') continue;
                const item = rawItem as Record<string, unknown>;
                if (item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
                  texts.push(item.text);
                } else if (item.type === 'image' && typeof item.imageId === 'string') {
                  attachmentRefs.push(`image:${item.imageId}`);
                } else if (item.type === 'file' && typeof item.fileId === 'string') {
                  attachmentRefs.push(`file:${item.fileId}`);
                }
              }
              const joined = texts.join('\n').trim();
              if (isHiddenBotSyntheticWakePrompt(joined)) return null;
              if (!joined && attachmentRefs.length === 0) return null;
              return { id: turn.id, text: joined, attachmentRefs };
            };

            if (args.turnIds?.length) {
              for (const rawTurnId of args.turnIds) {
                const read = await callerBackend.history.readTurn(rawTurnId);
                if (read.state !== 'ready') {
                  throw new Error(`User turn not found: ${rawTurnId}`);
                }
                const extracted = extractTurn(read.turn);
                if (!extracted) {
                  throw new Error(`Turn ${rawTurnId} is not a visible human message`);
                }
                visibleHumanTurns.push(extracted);
              }
            } else {
              const limit = args.latestCount ?? 1;
              const total = await callerBackend.history.count();
              const scanStart = Math.max(0, total - 80);
              const directory = await callerBackend.history.readDirectory(scanStart, total);
              const collected: typeof visibleHumanTurns = [];
              for (let i = directory.length - 1; i >= 0 && collected.length < limit; i -= 1) {
                const row = directory[i];
                const turnId = row?.turnId ?? row?.scalars?.id;
                if (!turnId || row?.scalars?.role !== 'user') continue;
                const read = await callerBackend.history.readTurn(turnId);
                if (read.state !== 'ready') continue;
                const extracted = extractTurn(read.turn);
                if (extracted) collected.push(extracted);
              }
              collected.reverse();
              visibleHumanTurns.push(...collected);
            }

            if (visibleHumanTurns.length === 0) {
              throw new Error('No visible human messages found to forward');
            }

            const allRefs = Array.from(
              new Set(visibleHumanTurns.flatMap((entry) => entry.attachmentRefs))
            ).slice(0, SESSION_FILE_MAX_COUNT);
            const forwardedAttachments = allRefs.length
              ? await resolveOrPrepareSessionAttachments({
                  inputs: allRefs,
                  cwd: context.ctx.workdir,
                  containWithin: context.ctx.workdir,
                  workspaceId: context.workspaceId,
                  callerSessionId: context.sessionId,
                  targetSessionId,
                  sourceMachineId: context.daemon.machineId,
                  relay: tryCreateCommandAttachmentTransfer(),
                  readCallerHistory: () =>
                    readCallerAttachmentHistory(
                      context.daemon.manager,
                      context.sessionId,
                      context.meta
                    ),
                  readDelegatedTurn: (sid, delegatedTurnId) =>
                    readDelegatedAttachmentTurn(
                      context.daemon.manager,
                      sid,
                      delegatedTurnId,
                      context.daemon.machineId
                    ),
                })
              : undefined;

            const blocks: string[] = [];
            if (args.note?.trim()) {
              blocks.push(args.note.trim());
            }
            blocks.push(
              ...visibleHumanTurns.map(
                (entry) =>
                  `<forwarded_user_message turn_id="${entry.id}">\n${entry.text || '(attachment only)'}\n</forwarded_user_message>`
              )
            );
            const now = getServerNow();
            const enqueued = await enqueueBotSessionTurn({
              manager: context.daemon.manager,
              workspaceId: context.workspaceId,
              bot: null,
              sessionId: targetSessionId,
              machineId: targetMeta.machineId ?? context.daemon.machineId,
              meta: targetMeta,
              userId: context.daemon.userId,
              prompt: blocks.join('\n\n'),
              ...(forwardedAttachments?.length ? { attachments: forwardedAttachments } : {}),
              operationId: `botForward:${targetSessionId}:${now}`,
              allowChildAgent: true,
              now,
              enqueueSessionCheck: context.daemon.enqueueSessionCheck,
            });
            return jsonTextResult({
              ok: true,
              targetSessionId,
              forwardedTurnIds: visibleHumanTurns.map((entry) => entry.id),
              forwardedAttachmentCount: forwardedAttachments?.length ?? 0,
              userTurnId: enqueued.userTurnId,
            });
          } catch (error) {
            return mcpErrorResult(error);
          }
        }
      );
    }

    if (isToolAllowed(BOT_REQUEST_SECRET_TOOL_NAME)) {
      registerSessionTool(
        BOT_REQUEST_SECRET_TOOL_NAME,
        {
          summary:
            'Request a credential from the owner in Needs you, or list stored secret metadata.',
          title: 'Request Bot secret',
          description:
            'Safely request a secret/token from the Bot owner via a Needs-you secret card without ever putting credential values in chat history, or list already-stored secret metadata (handles only, never values). Variable names must be UPPER_SNAKE_CASE (and start with MCP_ when mcpServer is set). Ready to call directly without lody_help.',
          inputSchema: BotRequestSecretInputSchema,
          exemptFromHelp: true,
        },
        async (args) => {
          try {
            const context = await resolveBotToolContext({
              toolName: BOT_REQUEST_SECRET_TOOL_NAME,
              requireBotSession: true,
              allowBotChild: true,
              resolveCallerBot: true,
            });
            if (context.callerUserId && context.callerUserId !== context.daemon.userId) {
              throw new Error('lody_bot_request_secret is only available on the Bot owner daemon');
            }
            const botId =
              context.callerBot?.id ??
              readSessionBotId(context.meta) ??
              (context.meta.openedByBotId?.trim() as BotId | undefined);
            if (!botId) {
              throw new Error(
                'lody_bot_request_secret requires an active Bot or Bot child session'
              );
            }

            if (args.action === 'list') {
              const secrets = listBotSecretMetadata({
                workspaceId: context.workspaceId,
                botId,
              });
              return jsonTextResult({ ok: true, secrets });
            }

            const validated = validateBotSecretRequest({
              variable: args.variable ?? '',
              purpose: args.purpose ?? '',
              mcpServer: args.mcpServer,
              scopes: args.scopes,
            });
            const handle = formatBotSecretHandle(botId, validated.variable);
            if (
              hasBotSecret({
                workspaceId: context.workspaceId,
                botId,
                variable: validated.variable,
              })
            ) {
              return jsonTextResult({
                ok: true,
                handle,
                variable: validated.variable,
                status: 'granted',
                note: 'Credential is already stored on this host machine.',
              });
            }

            const now = getServerNow();
            const cardId = `sec_${randomUUID().slice(0, 12)}`;
            const detailsParts: string[] = [];
            if (validated.mcpServer) detailsParts.push(`MCP server: ${validated.mcpServer}`);
            if (validated.scopes?.length) {
              detailsParts.push(`Scopes: ${validated.scopes.join(', ')}`);
            }
            const card = normalizeBotInboxCardDoc(
              {
                v: BOT_INBOX_CARD_VERSION,
                id: cardId,
                forUserId: context.daemon.userId,
                botId,
                sourceSessionId: context.sessionId,
                kind: 'secret',
                status: 'active',
                priority: 8,
                isBlocking: true,
                urgency: 'blocking',
                engagementSource: 'auto',
                engagedAt: now,
                title: `Provide ${validated.variable}`,
                summary: validated.purpose,
                ...(detailsParts.length > 0 ? { details: detailsParts.join('\n') } : {}),
                subjectRef: buildSecretSubjectRef(botId, validated.variable),
                createdAt: now,
                updatedAt: now,
              },
              cardId
            );
            if (!card) {
              throw new Error('Failed to create secret request card');
            }
            await upsertBotInboxCardInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              context.daemon.userId,
              cardId,
              () => card
            );
            return jsonTextResult({
              ok: true,
              handle,
              variable: validated.variable,
              status: 'awaiting_human',
              cardId,
              note: 'The owner received a secure secret request card in Needs you. Do not poll or ask for the secret in chat; you will be woken once granted or declined.',
            });
          } catch (error) {
            return mcpErrorResult(error);
          }
        }
      );
    }

    if (isToolAllowed(BOT_RECORDING_TOOL_NAME)) {
      registerSessionTool(
        BOT_RECORDING_TOOL_NAME,
        {
          summary:
            'Capture and annotate chaptered UI verification recordings (start / annotate / stop).',
          title: 'Chaptered verification recording',
          description:
            'Record chaptered UI verification runs with timestamped setup, test_start, and assertion chapters (passed/failed/untested). Supports live ffmpeg capture (Linux X11 display or macOS captureScreen) or attaching an externally recorded videoPath on stop (e.g. Playwright/simulator). Finalizing uploads the video and chapter manifest as session attachments ready for lody_bot_send_message or lody_bot_inbox. Ready to call directly without lody_help.',
          inputSchema: BotRecordingInputSchema,
          exemptFromHelp: true,
        },
        async (args) => {
          try {
            const context = await resolveBotToolContext({
              toolName: BOT_RECORDING_TOOL_NAME,
              requireBotSession: true,
              allowBotChild: true,
              resolveCallerBot: true,
            });
            if (args.action === 'start') {
              const started = await sharedBotRecordingService.start({
                sessionId: context.sessionId,
                title: args.title ?? '',
                display: args.display,
                captureScreen: args.captureScreen,
                fps: args.fps,
              });
              return jsonTextResult({ ok: true, ...started });
            }
            if (args.action === 'annotate') {
              if (!args.recordingId)
                throw new Error('recordingId is required for action="annotate"');
              if (!args.kind) throw new Error('kind is required for action="annotate"');
              const stamped = sharedBotRecordingService.annotate({
                sessionId: context.sessionId,
                recordingId: args.recordingId,
                kind: args.kind,
                description: args.description,
                test: args.test,
                assertion: args.assertion,
                testResult: args.testResult,
                timestampMs: args.timestampMs,
              });
              return jsonTextResult({ ok: true, ...stamped });
            }

            if (!args.recordingId) throw new Error('recordingId is required for action="stop"');
            const stopped = await sharedBotRecordingService.stop({
              sessionId: context.sessionId,
              recordingId: args.recordingId,
              summary: args.summary ?? '',
              videoPath: args.videoPath,
            });
            const attachInputs: string[] = [];
            if (stopped.videoPath) attachInputs.push(stopped.videoPath);
            attachInputs.push(stopped.manifestPath);
            let videoRef: string | undefined;
            let manifestRef: string | undefined;
            if (attachInputs.length > 0) {
              try {
                const resolved = await resolveOrPrepareSessionAttachments({
                  inputs: attachInputs,
                  cwd: context.ctx.workdir,
                  workspaceId: context.workspaceId,
                  callerSessionId: context.sessionId,
                  targetSessionId: context.sessionId,
                  sourceMachineId: context.daemon.machineId,
                  relay: tryCreateCommandAttachmentTransfer(),
                  readCallerHistory: () =>
                    readCallerAttachmentHistory(
                      context.daemon.manager,
                      context.sessionId,
                      context.meta
                    ),
                  readDelegatedTurn: (sid, delegatedTurnId) =>
                    readDelegatedAttachmentTurn(
                      context.daemon.manager,
                      sid,
                      delegatedTurnId,
                      context.daemon.machineId
                    ),
                });
                for (const item of resolved) {
                  if (item.type !== 'file') continue;
                  if (item.fileName.endsWith('.chapters.json')) {
                    manifestRef = `file:${item.fileId}`;
                  } else if (!videoRef) {
                    videoRef = `file:${item.fileId}`;
                  }
                }
              } catch {
                // Keep local paths in output even if upload fails on an offline test fixture.
              }
            }
            return jsonTextResult({
              ok: true,
              recordingId: stopped.recordingId,
              title: stopped.title,
              summary: stopped.summary,
              durationMs: stopped.durationMs,
              counts: stopped.manifest.counts,
              chapters: stopped.manifest.chapters,
              ...(videoRef ? { videoRef } : {}),
              ...(manifestRef ? { manifestRef } : {}),
              ...(stopped.videoPath ? { videoPath: stopped.videoPath } : {}),
              manifestPath: stopped.manifestPath,
            });
          } catch (error) {
            return mcpErrorResult(error);
          }
        }
      );
    }

    if (isToolAllowed(BOT_STOP_TOOL_NAME)) {
      registerSessionTool(
        BOT_STOP_TOOL_NAME,
        {
          summary: 'End the current Bot turn silently when nothing further needs to be sent.',
          title: 'End Bot turn silently',
          description:
            'Explicitly end the current Bot turn when there is nothing further to tell the user (for example after acknowledging and dispatching work with lody_bot_send_message(blockOnUser=false), reacting to a one-way note, or finishing a quiet background/trigger run). Emit no trailing text after calling this. Ready to call directly without lody_help.',
          inputSchema: BotStopInputSchema,
          exemptFromHelp: true,
        },
        async () => {
          try {
            await resolveBotToolContext({
              toolName: BOT_STOP_TOOL_NAME,
              requireBotSession: true,
            });
            return jsonTextResult({ ok: true, botTurnEnd: 'stop' });
          } catch (error) {
            return mcpErrorResult(error);
          }
        }
      );
    }

    if (isToolAllowed(BOT_SET_STATUS_TOOL_NAME) || isToolAllowed(BOT_REACT_TOOL_NAME)) {
      registerSessionTool(
        BOT_SET_STATUS_TOOL_NAME,
        {
          summary: 'Show a live working status indicator in a coordinator conversation.',
          title: 'Set coordinator working status',
          description:
            'Update the live working status shown in this coordinator conversation while you look up information, inspect tasks, or prepare and dispatch conversations. Pass a short single-line status phrase in the user language (or an empty string to clear). Replaced by newer calls and automatically hidden once your turn finishes. Ready to call directly without lody_help.',
          inputSchema: BotSetStatusInputSchema,
          exemptFromHelp: true,
        },
        async (args) => {
          try {
            return await applyBotTurnOutput({ kind: 'status', status: args.status });
          } catch (error) {
            return mcpErrorResult(error);
          }
        }
      );

      registerSessionTool(
        BOT_REACT_TOOL_NAME,
        {
          summary: 'Add a lightweight emoji reaction (e.g. 🫡 or 👌) onto the user message bubble.',
          title: 'React to user message',
          description:
            'Attach a compact Slack/Feishu-style emoji reaction (default "🫡", or e.g. "👌", "👍") onto the user message bubble in this coordinator conversation for lightweight one-way acknowledgments (such as "thanks" or "ok"). Reactions do not replace lody_bot_send_message when the user expects a reply or starts work, and do not end the turn on their own (call lody_bot_stop when nothing else is owed). Ready to call directly without lody_help.',
          inputSchema: BotReactInputSchema,
          exemptFromHelp: true,
        },
        async (args) => {
          try {
            return await applyBotTurnOutput({
              kind: 'reaction',
              emoji: args.emoji,
              targetTurnId: args.targetTurnId,
            });
          } catch (error) {
            return mcpErrorResult(error);
          }
        }
      );
    }

    if (isToolAllowed(BOT_INBOX_TOOL_NAME)) {
      registerSessionTool(
        BOT_INBOX_TOOL_NAME,
        {
          summary: 'Manage Needs-you inbox cards across the full lifecycle',
          title: 'Manage Bot Inbox cards',
          description:
            'Manage Needs-you inbox cards across the full lifecycle (actions: list, create, update, adjust, snooze, close). ' +
            'A child session started by a Bot acts on its owning Bot’s Inbox, and its writes are echoed to the parent Bot. ' +
            'Supports approval (single confirm button), decision (2 to 4 options with 1 recommended), freeform (0 to 3 quick-reply buttons), and fyi cards, typed pr/doc/change/preview subjects, auto-uploaded workspace attachments, and automatic effort escalation. File a PR card only when the human must act (lowest open PR for a stack); update an existing card rather than filing another. When mentioning a card in Lody Bot chat, reference it inline with [short action phrase](inbox:<cardId>) and pass inboxItems=[<cardId>] on lody_bot_send_message. engagedAt may be backdated on create/adjust for auto cards; human engagement is sticky and read-only.',
          inputSchema: BotInboxManageInputSchema,
          exemptFromHelp: true,
        },
        async (args) => {
          try {
            const context = await resolveBotToolContext({
              toolName: BOT_INBOX_TOOL_NAME,
              requireBotSession: true,
              allowBotChild: true,
              resolveCallerBot: true,
            });
            if (context.callerUserId && context.callerUserId !== context.daemon.userId) {
              throw new Error(
                'lody_bot_inbox is only available on the Bot owner daemon in this version'
              );
            }
            let until: number | undefined;
            if (args.until !== undefined) {
              until = typeof args.until === 'number' ? args.until : Date.parse(args.until);
              if (!Number.isFinite(until)) {
                throw new Error('until must be a future ISO-8601 deadline');
              }
            }
            let engagedAt: number | undefined;
            if (args.engagedAt !== undefined) {
              engagedAt =
                typeof args.engagedAt === 'number' ? args.engagedAt : Date.parse(args.engagedAt);
              if (!Number.isFinite(engagedAt)) {
                throw new Error('engagedAt must be a valid ISO-8601 timestamp or epoch ms');
              }
            }
            const resolvedAttachments = await resolveScopedInboxAttachments(
              args.attachments,
              context
            );
            const manageRequest: BotInboxManageRequest = {
              action: args.action,
              ...(args.state !== undefined ? { state: args.state } : {}),
              ...(args.itemId !== undefined ? { itemId: args.itemId } : {}),
              ...(args.kind !== undefined ? { kind: args.kind } : {}),
              ...(args.status !== undefined ? { status: args.status } : {}),
              ...(args.title !== undefined ? { title: args.title } : {}),
              ...(args.summary !== undefined ? { summary: args.summary } : {}),
              ...(args.details !== undefined ? { details: args.details } : {}),
              ...(args.priority !== undefined ? { priority: args.priority } : {}),
              ...(args.delta !== undefined ? { delta: args.delta } : {}),
              ...(engagedAt !== undefined ? { engagedAt } : {}),
              ...(args.urgency !== undefined ? { urgency: args.urgency } : {}),
              ...(args.isBlocking !== undefined ? { isBlocking: args.isBlocking } : {}),
              ...(args.effort !== undefined ? { effort: args.effort } : {}),
              ...(args.options !== undefined ? { options: args.options } : {}),
              ...(args.subject !== undefined ? { subject: args.subject } : {}),
              ...(resolvedAttachments !== undefined ? { attachments: resolvedAttachments } : {}),
              ...(args.tickets !== undefined ? { tickets: args.tickets } : {}),
              ...(args.connections !== undefined ? { connections: args.connections } : {}),
              ...(until !== undefined ? { until } : {}),
              ...(args.reason !== undefined ? { reason: args.reason } : {}),
            };
            const service = new BotInboxService({
              workspaceId: context.daemon.workspaceId,
              machineId: context.daemon.machineId,
              userId: context.daemon.userId,
              manager: context.daemon.manager,
              logger: getLogger('bot-inbox'),
              enqueueSessionCheck: context.daemon.enqueueSessionCheck,
            });
            const result = await service.manage(manageRequest, {
              sessionId: context.sessionId,
              meta: context.meta,
              bot: context.callerBot,
              ...(context.daemon.readActiveAssistantTurnId?.(context.sessionId)
                ? { turnId: context.daemon.readActiveAssistantTurnId(context.sessionId) }
                : {}),
            });
            const inlineLink =
              'item' in result && result.item
                ? `[${result.item.title.replace(/[\[\]]/g, '')}](inbox:${result.item.id})`
                : undefined;
            return jsonTextResult({
              ok: true,
              ...result,
              ...(inlineLink ? { inlineLink } : {}),
            });
          } catch (error) {
            return mcpErrorResult(error);
          }
        }
      );
    }

    if (isToolAllowed(BOT_QUESTION_TOOL_NAME)) {
      registerSessionTool(
        BOT_QUESTION_TOOL_NAME,
        {
          summary: 'Ask a persistent inline clickable-option question',
          title: 'Ask inline question',
          description:
            'Ask an inline interactive clickable-option question directly in the conversation composer (single-select or multi-select, with optional freeform text reply). At most one inline question may be open per session at a time; use lody_bot_question(action: "cancel") if you resolve it autonomously.',
          inputSchema: BotQuestionToolInputSchema,
          exemptFromHelp: true,
        },
        async (args) => {
          try {
            const context = await resolveBotToolContext({
              toolName: BOT_QUESTION_TOOL_NAME,
              requireBotSession: true,
            });
            if (context.callerUserId && context.callerUserId !== context.daemon.userId) {
              throw new Error(
                'lody_bot_question is only available on the Bot owner daemon in this version'
              );
            }
            const service = new BotQuestionService({
              workspaceId: context.daemon.workspaceId,
              machineId: context.daemon.machineId,
              userId: context.daemon.userId,
              manager: context.daemon.manager,
              logger: getLogger('bot-question'),
            });
            if (args.action === 'cancel') {
              const question = await service.cancel({
                sessionId: context.sessionId,
                meta: context.meta,
                ...(args.questionId ? { questionId: args.questionId } : {}),
              });
              return jsonTextResult({ ok: true, questionId: question.id, question });
            }
            if (!args.questions?.length) {
              throw new Error('questions is required for action ask');
            }
            const questions = args.questions.map((item, index) => {
              const parsed = BotQuestionItemSchema.safeParse({
                id: item.id ?? `q${index + 1}`,
                header: item.header,
                question: item.question,
                options: (item.options ?? []).map((label) => ({ label })),
                multiSelect: item.allowMultiple === true,
                allowCustomAnswer: true,
                ...(item.optional === true ? { optional: true } : {}),
              });
              if (!parsed.success) throw new Error('Invalid inline question item');
              return parsed.data;
            });
            const resolvedQuestionAttachments = args.attachments?.length
              ? await resolveScopedInboxAttachments(args.attachments, context)
              : undefined;
            const question = await service.ask({
              sessionId: context.sessionId,
              meta: context.meta,
              questions,
              ...(args.body ? { body: args.body } : {}),
              ...(resolvedQuestionAttachments?.length
                ? { attachments: resolvedQuestionAttachments }
                : {}),
              ...(context.daemon.readActiveAssistantTurnId?.(context.sessionId)
                ? { turnId: context.daemon.readActiveAssistantTurnId(context.sessionId) }
                : {}),
            });
            return jsonTextResult({
              ok: true,
              botTurnEnd: 'blocking_message',
              questionId: question.id,
              question,
            });
          } catch (error) {
            return mcpErrorResult(error);
          }
        }
      );
    }

    const resolveOwnerInteractiveBotContext = (toolName: string) =>
      resolveBotToolContext({
        toolName,
        requireBotSession: true,
        requireInteractive: true,
        requireOwner: true,
      });

    const resolveOwnerBotTriggerContext = async (toolName: string) => {
      const ctx = await resolveOwnerInteractiveBotContext(toolName);
      const triggerService = ctx.daemon.botTriggers;
      if (!triggerService) {
        throw new Error('Coordinator trigger service unavailable on this daemon');
      }
      return { ...ctx, triggerService };
    };

    registerBotManageTool({
      registerSessionTool,
      isToolAllowed,
      resolveOwnerInteractiveContext: resolveOwnerInteractiveBotContext,
      jsonTextResult,
      mcpErrorResult,
    });

    if (isToolAllowed(BOT_TRIGGER_TOOL_NAME)) {
      registerSessionTool(
        BOT_TRIGGER_TOOL_NAME,
        {
          summary:
            'List mounted Bot triggers, propose a connector trigger (Schedule or GitHub) for user confirmation, or pause a trigger.',
          title: 'Manage Bot triggers',
          description:
            'Manage standing triggers on this Bot (bound to this Bot across conversation resets and running in isolated background contexts). Actions: "list" (inspect active triggers and connector connection status), "propose" (send an interactive confirmation card to enable a Schedule or GitHub trigger via config or GitHub shorthand; nothing runs until the user confirms), and "pause" (pause an existing trigger). Ready to call directly without lody_help.',
          inputSchema: BotTriggerToolInputSchema,
          exemptFromHelp: true,
        },
        async (args) => {
          try {
            const { sessionId, callerBot, triggerService } =
              await resolveOwnerBotTriggerContext(BOT_TRIGGER_TOOL_NAME);

            if (args.action === 'list') {
              const statusRes = await triggerService.handleAction(sessionId, { kind: 'status' });
              if (!statusRes.ok) {
                throw new Error(statusRes.error ?? 'Failed to inspect triggers');
              }
              return jsonTextResult({
                ok: true,
                triggers: triggerService.listForSession(sessionId, callerBot?.id ?? null),
                connectors: statusRes.connectors,
              });
            }

            if (args.action === 'pause') {
              if (!args.triggerId) {
                throw new Error('triggerId is required for action "pause"');
              }
              const res = await triggerService.handleAction(sessionId, {
                kind: 'toggle',
                triggerId: args.triggerId,
                enabled: false,
              });
              if (!res.ok) throw new Error(res.error ?? 'Failed to pause trigger');
              return jsonTextResult({ ok: true, triggerId: args.triggerId, enabled: false });
            }

            const effectiveTitle =
              args.title?.trim() || (args.preset === 'sweep' ? 'Sweep / Heartbeat' : undefined);
            const effectiveInstruction =
              args.instruction?.trim() ||
              (args.preset === 'sweep' ? BOT_SWEEP_DEFAULT_INSTRUCTION : undefined);
            if (!effectiveTitle || !effectiveInstruction) {
              throw new Error('title and instruction are required when proposing a Bot trigger');
            }
            const shorthandRepos = [
              ...(args.repoFullNames ?? []),
              ...(args.repoFullName ? [args.repoFullName] : []),
            ];
            let config: ConnectorTriggerConfig;
            if (args.config) {
              config = args.config;
            } else if (args.preset === 'sweep') {
              config = createBotSweepScheduleTriggerConfig();
            } else if (shorthandRepos.length > 0 && args.events?.length) {
              const repos = resolveGitHubTriggerRepos({ repoFullNames: shorthandRepos });
              if (repos.length === 0) {
                throw new Error(
                  'Provide either config ({ pluginId, ... }) or GitHub shorthand (repoFullName and events) when proposing a trigger'
                );
              }
              config = {
                pluginId: 'github',
                repoFullNames: repos,
                events: args.events,
                ...(args.labels?.length ? { labels: args.labels } : {}),
                excludeBots: args.excludeBots ?? true,
                pollIntervalSec: args.pollIntervalSec ?? 60,
              };
            } else {
              throw new Error(
                'Provide either config ({ pluginId, ... }) or GitHub shorthand (repoFullName and events) when proposing a trigger'
              );
            }
            if (config.pluginId === 'schedule') {
              validateScheduleTrigger(config.trigger);
            }
            const triggerId = args.triggerId ?? `trg_${randomUUID().slice(0, 12)}`;
            const recommendedMode = args.policyMode ?? 'summarize_and_notify';
            const basePayload: BotTriggerUpsertPayload = {
              triggerId,
              title: effectiveTitle,
              enabled: true,
              config,
              instruction: effectiveInstruction,
              policy: {
                mode: 'summarize_and_notify',
                maxChildrenPerRun: 2,
                ...(args.preflight ? { preflight: args.preflight } : {}),
              },
            };
            const delegatePayload: BotTriggerUpsertPayload = {
              ...basePayload,
              policy: {
                mode: 'auto_delegate',
                ...(args.allowedRoleIds?.length ? { allowedRoleIds: args.allowedRoleIds } : {}),
                maxChildrenPerRun: 2,
                ...(args.preflight ? { preflight: args.preflight } : {}),
              },
            };
            const summaryLine = `${formatConnectorTriggerSummary(config)} · ${effectiveInstruction.slice(0, 160)}`;
            const connectorNoun =
              config.pluginId === 'schedule'
                ? 'scheduled trigger'
                : config.pluginId === 'github'
                  ? 'GitHub trigger'
                  : 'event trigger';
            const recommendDelegate = recommendedMode === 'auto_delegate';
            const notifyAction = buildTriggerEnableAction({
              id: 'enable_notify',
              label: recommendDelegate ? 'Enable as notify-only' : 'Enable trigger (notify-only)',
              description: recommendDelegate
                ? `Enable this ${connectorNoun} to send summary notifications only; confirm before starting child conversations.`
                : `Enable this ${connectorNoun} to send summary notifications when triggered, without starting child conversations automatically.`,
              tone: recommendDelegate ? 'default' : 'primary',
              payload: basePayload,
            });
            const delegateAction = buildTriggerEnableAction({
              id: 'enable_delegate',
              label: 'Enable with auto-delegation',
              description: recommendDelegate
                ? `Enable this ${connectorNoun} and allow it to start child conversations automatically when matched.`
                : `Enable this ${connectorNoun} to notify you and start child conversations directly when matched.`,
              tone: recommendDelegate ? 'primary' : 'default',
              payload: delegatePayload,
            });
            const actions = recommendDelegate
              ? [delegateAction, notifyAction]
              : [notifyAction, delegateAction];

            await applyBotTurnOutput({
              kind: 'message',
              markdown: args.markdown ?? '',
              card: {
                kind: 'decision',
                title: effectiveTitle,
                summary: summaryLine,
                actions,
              },
            });

            return jsonTextResult({
              ok: true,
              proposedTriggerId: triggerId,
              recommendedMode,
            });
          } catch (error) {
            return mcpErrorResult(error);
          }
        }
      );
    }

    if (isToolAllowed(BOT_CONNECTOR_TOOL_NAME)) {
      registerSessionTool(
        BOT_CONNECTOR_TOOL_NAME,
        {
          summary:
            'Inspect connector status and setup steps, emit a plugin-owned preset GenUI setup card, or apply confirmed non-secret channel routing settings.',
          title: 'Guide Bot connector setup',
          description:
            'Owner-only helper for guiding connector setup (such as Discord, Feishu, and GitHub) using each plugin’s bundled skill (skill://lody-connectors/SKILL.md) and preset GenUI setup cards. Actions: "inspect" (check live auth/connection state, lastError, suggestedRepos, existing triggers, pending pairings, discovered groups, and preset step IDs), "present_setup_step" (emit a plugin’s verified GenUI setup card with live non-secret context; credentials and 6-digit pairing always open Lody’s trusted native dialog via lody.openConnectorSetup), and "update_channel_policy" (apply confirmed non-secret DM/@mention/thread/allowlist settings). Never request secrets in chat. Ready to call directly without lody_help.',
          inputSchema: BotConnectorToolInputSchema,
          exemptFromHelp: true,
        },
        async (args) => {
          try {
            const { daemon, workspaceId, sessionId, requesterUserId, triggerService } =
              await resolveOwnerBotTriggerContext(BOT_CONNECTOR_TOOL_NAME);

            let targetSessionId = sessionId;
            let explicitTargetBot: VerifiedWorkspaceBot | null = null;
            if (args.botId) {
              const targetBot = await readOwnedWorkspaceBotStrict({
                repo: daemon.manager.repo,
                workspaceId,
                botId: args.botId as BotId,
                requesterUserId,
              });
              if (targetBot.machineId !== daemon.machineId) {
                throw new Error(
                  `Bot "${targetBot.name}" (${targetBot.id}) runs on machine ${targetBot.machineId}, not this machine (${daemon.machineId}). Open that Bot directly to configure its connectors.`
                );
              }
              explicitTargetBot = targetBot;
              targetSessionId = targetBot.activeSessionId;
            }
            const targetBotMeta = explicitTargetBot
              ? { botId: explicitTargetBot.id, botName: explicitTargetBot.name }
              : {};

            if (args.action === 'inspect') {
              const snapshot = await triggerService.inspectConnectorSetup(targetSessionId, {
                ...(args.pluginId ? { pluginId: args.pluginId } : {}),
              });
              return jsonTextResult({ ok: true, ...targetBotMeta, ...snapshot });
            }

            if (args.action === 'present_setup_step') {
              const { genuiFence, ctx } = await triggerService.renderConnectorSetupStep(
                targetSessionId,
                {
                  pluginId: args.pluginId!,
                  stepId: args.stepId!,
                  ...(args.connectionId ? { connectionId: args.connectionId } : {}),
                  ...(explicitTargetBot
                    ? {
                        targetBotId: explicitTargetBot.id,
                        targetBotName: explicitTargetBot.name,
                      }
                    : {}),
                }
              );
              const intro = args.markdown?.trim();
              const combinedMarkdown = intro ? `${intro}\n\n${genuiFence}` : genuiFence;

              await applyBotTurnOutput({
                kind: 'message',
                markdown: combinedMarkdown,
                threadId: args.threadId,
              });

              if (ctx.pluginKind === 'channel') {
                return jsonTextResult({
                  ok: true,
                  ...targetBotMeta,
                  pluginKind: 'channel',
                  pluginId: ctx.pluginId,
                  stepId: args.stepId!,
                  connectionId: ctx.connectionId,
                  state: ctx.state,
                  boundIdentityCount: ctx.boundIdentityCount,
                  pendingPairingsCount: ctx.pendingPairingsCount,
                });
              }
              return jsonTextResult({
                ok: true,
                ...targetBotMeta,
                pluginKind: 'trigger',
                pluginId: ctx.pluginId,
                stepId: args.stepId!,
                authStatus: ctx.authStatus,
                authSource: ctx.authSource,
                suggestedReposCount: ctx.suggestedRepos.length,
              });
            }

            const updated = await triggerService.updateChannelPolicy(targetSessionId, {
              ...(args.connectionId ? { connectionId: args.connectionId } : {}),
              ...(args.pluginId ? { pluginId: args.pluginId } : {}),
              patch: args.channel!,
            });
            return jsonTextResult({ ok: true, ...targetBotMeta, ...updated });
          } catch (error) {
            return mcpErrorResult(error);
          }
        }
      );
    }
  }

  if (isToolAllowed(BOT_REQUEST_TOOL_NAME)) {
    registerSessionTool(
      BOT_REQUEST_TOOL_NAME,
      {
        summary:
          'Send a notification or approval-gated request to a colleague Bot, or inspect sent status/replies.',
        title: 'Message colleague Bot',
        description:
          'Send a notification (kind="notify") or single-use collaboration request (kind="request", default) to another workspace member’s Bot (from a [Bot: <name> (botId: <id>)] mention or lody_catalog action:"bots"), or inspect status/replies. Use kind="notify" for FYI messages that should not require approval or start their assistant. Use kind="request" when their assistant needs to run after the owner allows it. Actions: "send" (requires targetBotId and prompt), "status" (requires requestId), "list" (optional targetBotId filter). Ready to call directly without lody_help.',
        inputSchema: BotRequestToolInputSchema,
        exemptFromHelp: true,
      },
      async (args) => {
        try {
          const { ctx, daemon, workspaceId, sessionId, meta, requesterUserId, callerBot } =
            await resolveBotToolContext({
              toolName: BOT_REQUEST_TOOL_NAME,
              requireOwnPrimaryBot: true,
            });

          if (args.action === 'send') {
            if (!args.targetBotId || !args.prompt) {
              throw new Error('targetBotId and prompt are required for action="send"');
            }
            const targetRead = await readVerifiedWorkspaceBotByIdStrict(
              daemon.manager.repo,
              workspaceId,
              args.targetBotId as BotId
            );
            if (targetRead.status === 'read_error') {
              throw new Error('Unable to verify target Bot from the workspace catalog');
            }
            if (targetRead.status === 'unverified') {
              throw new Error(`Target Bot ownership verification failed: ${args.targetBotId}`);
            }
            if (
              targetRead.status !== 'ok' ||
              targetRead.bot.isArchived ||
              !canReadWorkspaceBot(targetRead.bot, requesterUserId)
            ) {
              throw new Error(`Target Bot not found or not accessible: ${args.targetBotId}`);
            }
            const targetBot = targetRead.bot;
            if (targetBot.ownerUserId === requesterUserId) {
              throw new Error(
                'Target Bot belongs to the current user; use lody_session_chat with its sessionId instead.'
              );
            }

            const now = getServerNow();
            const requestId = `req_${randomUUID()}`;
            const fromBotId = callerBot.id;

            let sessionBackend: SessionBackend | undefined;
            let fromUserName: string | undefined;
            try {
              const sessionDoc = await daemon.manager.getOrCreateSessionDoc(sessionId);
              sessionBackend = await createSessionBackend(sessionDoc, meta);
              const sourceTurnId = ctx.frozenInvocation?.sourceTurnId?.trim();
              if (sourceTurnId) {
                const sourceTurn = await sessionBackend.history.readTurn(sourceTurnId);
                if (sourceTurn.state === 'ready' && sourceTurn.turn.role === 'user') {
                  const author = readMessageAuthor(sourceTurn.turn.author);
                  if (
                    author?.kind === 'human' &&
                    author.userId === requesterUserId &&
                    author.name?.trim()
                  ) {
                    fromUserName = author.name.trim();
                  }
                }
              }
            } catch {}
            const [resolvedFromName, resolvedToOwnerName] = await Promise.all([
              fromUserName
                ? Promise.resolve(fromUserName)
                : daemon.resolveUserDisplayName
                  ? daemon.resolveUserDisplayName(requesterUserId).catch(() => undefined)
                  : Promise.resolve(undefined),
              daemon.resolveUserDisplayName
                ? daemon.resolveUserDisplayName(targetBot.ownerUserId).catch(() => undefined)
                : Promise.resolve(undefined),
            ]);
            fromUserName = resolvedFromName?.trim() || undefined;
            const toOwnerName = resolvedToOwnerName?.trim() || undefined;

            const requestKind = args.kind === 'notify' ? 'notify' : 'request';
            const requestDoc: BotCollabRequestDoc = {
              v: 1,
              id: requestId,
              ...(requestKind === 'notify' ? { kind: 'notify' as const } : {}),
              toBotId: targetBot.id,
              toOwnerUserId: targetBot.ownerUserId,
              toBotName: targetBot.name,
              ...(toOwnerName ? { toOwnerName } : {}),
              fromUserId: requesterUserId,
              ...(fromUserName ? { fromUserName } : {}),
              fromSessionId: sessionId,
              ...(fromBotId ? { fromBotId } : {}),
              prompt: args.prompt,
              status: 'pending',
              ...(requestKind === 'request' ? { wakeOnSettle: true } : {}),
              createdAt: now,
              updatedAt: now,
            };

            await writeBotCollabRequestInRepo(
              daemon.manager.repo,
              workspaceId,
              targetBot.id,
              requestDoc
            );

            try {
              const backend =
                sessionBackend ??
                (await createSessionBackend(
                  await daemon.manager.getOrCreateSessionDoc(sessionId),
                  meta
                ));
              await backend.applyHistoryAction({
                kind: 'upsert-turn',
                turn: {
                  id: `bot_collab_request:${requestId}`,
                  role: 'assistant',
                  timestamp: new Date(now).toISOString(),
                  fileDiff: [],
                  items: [
                    {
                      type: 'system_notice',
                      name: 'bot_collab_request',
                      meta: {
                        requestId,
                        ...(requestKind === 'notify' ? { kind: 'notify' as const } : {}),
                        toBotId: targetBot.id,
                        toBotName: targetBot.name,
                        toOwnerUserId: targetBot.ownerUserId,
                        ...(toOwnerName ? { toOwnerName } : {}),
                        prompt: args.prompt,
                        createdAt: now,
                      },
                    },
                  ],
                },
              });
            } catch {}

            return jsonTextResult({
              ok: true,
              requestId,
              kind: requestKind,
              status: 'pending',
              targetBotId: targetBot.id,
              targetBotName: targetBot.name,
              toOwnerUserId: targetBot.ownerUserId,
              ...(toOwnerName ? { toOwnerName } : {}),
              note:
                requestKind === 'notify'
                  ? 'Notification sent. No assistant session was started on the colleague’s side.'
                  : 'Request sent. Waiting for the owner to allow or decline before any execution occurs.',
            });
          }

          const readCandidates = async (): Promise<BotCollabRequestDoc[]> => {
            if (args.targetBotId) {
              const targetRead = await readVerifiedWorkspaceBotByIdStrict(
                daemon.manager.repo,
                workspaceId,
                args.targetBotId as BotId
              );
              if (targetRead.status === 'read_error') {
                throw new Error('Unable to verify target Bot from the workspace catalog');
              }
              if (
                targetRead.status !== 'ok' ||
                !canReadWorkspaceBot(targetRead.bot, requesterUserId)
              ) {
                return [];
              }
              return Object.values(
                await readBotCollabRequestsFromRepo(
                  daemon.manager.repo,
                  workspaceId,
                  targetRead.bot.id
                )
              );
            }
            const [allBots, allRequests] = await Promise.all([
              readVerifiedWorkspaceBotsFromRepo(daemon.manager.repo, workspaceId),
              readAllBotCollabRequestsFromRepo(daemon.manager.repo, workspaceId),
            ]);
            const readableBotIds = new Set(
              allBots
                .filter((bot) => canReadWorkspaceBot(bot, requesterUserId))
                .map((bot) => bot.id)
            );
            return allRequests.filter((req) => readableBotIds.has(req.toBotId));
          };
          const filterAndSort = (candidates: readonly BotCollabRequestDoc[]) =>
            candidates
              .filter(
                (req) => req.fromUserId === requesterUserId || req.toOwnerUserId === requesterUserId
              )
              .sort((a, b) => b.updatedAt - a.updatedAt);

          if (args.action === 'list') {
            await syncBotRequestsFlock(daemon.manager, workspaceId, 'mcp-bot-request-list').catch(
              () => undefined
            );
          }

          let matching = filterAndSort(await readCandidates());

          if (args.action === 'status') {
            if (!args.requestId) {
              throw new Error('requestId is required for action="status"');
            }
            let found = matching.find((item) => item.id === args.requestId);
            if (!found) {
              await syncBotRequestsFlock(
                daemon.manager,
                workspaceId,
                'mcp-bot-request-status'
              ).catch(() => undefined);
              matching = filterAndSort(await readCandidates());
              found = matching.find((item) => item.id === args.requestId);
            }
            if (!found) {
              throw new Error(`Collaboration request not found: ${args.requestId}`);
            }
            return jsonTextResult({
              ok: true,
              request: formatCollabRequestSummary(found),
            });
          }

          return jsonTextResult({
            ok: true,
            requests: matching.slice(0, 20).map(formatCollabRequestSummary),
          });
        } catch (error) {
          return mcpErrorResult(error);
        }
      }
    );
  }

  registerBotWorkflowTools({
    registerSessionTool,
    isToolAllowed,
    resolveBotToolContext,
    ...(deps.dispatchChildSession ? { dispatchChildSession: deps.dispatchChildSession } : {}),
    jsonTextResult,
    mcpErrorResult,
  });

  registerBotOutcomeAndDiagnosticTools({
    registerSessionTool,
    isToolAllowed,
    resolveBotToolContext,
    jsonTextResult,
    mcpErrorResult,
  });
}

export async function handleCatalogBots(
  deps: BotCatalogDeps,
  args: BotCatalogInput
): Promise<CallToolResult> {
  return deps.withWorkspace(
    'mcp-bots-catalog',
    async ({ ctx, requesterUserId, workspaceId, manager }) => {
      try {
        const targetBotId = args.botId?.trim() as BotId | undefined;
        let allBots: VerifiedWorkspaceBot[];
        if (targetBotId) {
          const read = await readVerifiedWorkspaceBotByIdStrict(
            manager.repo,
            workspaceId,
            targetBotId
          );
          if (read.status === 'read_error') {
            throw new Error('Unable to read Bot from workspace catalog');
          }
          allBots = read.status === 'ok' ? [read.bot] : [];
        } else {
          allBots = await readVerifiedWorkspaceBotsFromRepo(manager.repo, workspaceId);
        }
        const queryLower = args.query?.toLowerCase();
        const kindFilter = args.kind ?? 'all';
        const scope = args.scope ?? (targetBotId ? 'all' : 'mine');
        const includeArchived = args.includeArchived ?? false;
        const limit = args.limit ?? 50;

        const matching = allBots
          .filter((bot) => {
            const isOwn = bot.ownerUserId === requesterUserId;
            if (scope === 'mine' && !isOwn) return false;
            if (scope === 'shared') {
              if (isOwn || !canReadWorkspaceBot(bot, requesterUserId)) {
                return false;
              }
            } else if (scope === 'all' && !isOwn) {
              if (!canReadWorkspaceBot(bot, requesterUserId)) {
                return false;
              }
            }
            if (!includeArchived && bot.isArchived) return false;
            if (kindFilter !== 'all' && bot.kind !== kindFilter) return false;
            if (queryLower) {
              const canDirectChat = canDirectChatWorkspaceBot(bot, requesterUserId);
              const haystack = [
                bot.name,
                bot.description ?? '',
                bot.id,
                canDirectChat ? (bot.activeSessionId ?? '') : '',
              ]
                .join('\n')
                .toLowerCase();
              if (!haystack.includes(queryLower)) return false;
            }
            return true;
          })
          .sort((a, b) => {
            const aOwn = a.ownerUserId === requesterUserId ? 0 : 1;
            const bOwn = b.ownerUserId === requesterUserId ? 0 : 1;
            if (aOwn !== bOwn) return aOwn - bOwn;
            if (a.kind !== b.kind) return a.kind === 'primary' ? -1 : 1;
            return a.createdAt - b.createdAt;
          });

        const items = matching.slice(0, limit).map((bot) =>
          formatWorkspaceBotForMcp(bot, {
            requesterUserId,
            currentSessionId: ctx.sessionId,
            includeCatalogFlags: true,
          })
        );

        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({ ok: true, total: matching.length, items }),
            },
          ],
        };
      } catch (error) {
        return deps.mcpErrorResult(error);
      }
    }
  );
}

/** The read-only `bots` action of `lody_catalog`. */
export function botCatalogAction(deps: BotCatalogDeps): LodyToolAction {
  return defineToolAction({
    summary:
      'List Bots owned by the current user (primary and specialist Bots) with sessionId, responsibility, visibility, and machine.',
    description:
      'List primary and specialist Bots owned by the current user in this workspace. Each item includes sessionId (pass to lody_session_chat to dispatch work), botId, botKind, name, description, visibility, and machineId. Read-only.',
    inputSchema: BotCatalogInputSchema,
    run: (args) => handleCatalogBots(deps, args),
  });
}
