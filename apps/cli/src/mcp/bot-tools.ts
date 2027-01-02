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
  BOT_LINKED_SESSIONS_MAX_COUNT,
  BOT_SWEEP_DEFAULT_INSTRUCTION,
  BOT_UNPROMPTED_MSG_CAP,
  BOT_WORK_ITEMS_MAX_COUNT,
  BotActionIntentSchema,
  BotActionToneSchema,
  BotCardKindSchema,
  botCardActionsToInboxOptions,
  createAgentInboxCardDoc,
  BotInboxAttachmentInputSchema,
  BotInboxAttachmentSchema,
  BotInboxOptionSchema,
  BotInboxSubjectSchema,
  type BotInboxAttachment,
  type BotInboxAttachmentInput,
  BotQuestionItemSchema,
  BotChannelSettingsPatchSchema,
  BotCollaborationModeSchema,
  BotExternalRefSchema,
  BotTriggerPolicyModeSchema,
  BotTriggerPreflightSchema,
  BotWorkItemStageSchema,
  ConnectorPluginIdSchema,
  ConnectorTriggerConfigSchema,
  createBotSweepScheduleTriggerConfig,
  GitHubTriggerEventKindSchema,
  SESSION_FILE_MAX_COUNT,
  WORK_ITEM_EXTERNAL_REFS_MAX_COUNT,
  WORK_ITEM_ID_MAX_CHARS,
  WORK_ITEM_MEMBERS_MAX_COUNT,
  WORK_ITEM_PENDING_ACTION_MAX_CHARS,
  WORK_ITEM_PROGRESS_NOTE_MAX_CHARS,
  WORK_ITEM_ROLE_MAX_CHARS,
  WORK_ITEM_SUMMARY_MAX_CHARS,
  WORK_ITEM_TITLE_MAX_CHARS,
  canDirectChatWorkspaceBot,
  canReadWorkspaceBot,
  extractActionLinkedSessionIds,
  extractLinkedSessionIdsFromText,
  formatConnectorTriggerSummary,
  getServerNow,
  getSessionRoomId,
  isBotBackgroundContextSession,
  isBotSession,
  isOwnedActivePrimaryBot,
  isSessionOwnedByBotWorkItems,
  isSharedTeamBotThread,
  normalizeBotExternalRefs,
  normalizeBotProactiveCard,
  normalizeWorkItemId,
  normalizeWorkItemRole,
  patchSessionBotMarker,
  readMessageAuthor,
  readSessionBotContextKind,
  readSessionBotId,
  resolveBotCollabRequestKind,
  resolveBotWorkItemsFlockBotId,
  resolveGitHubTriggerRepos,
  toRequesterVisibleCollabStatus,
  validateScheduleTrigger,
  type BotCollabRequestDoc,
  type BotId,
  type BotProactiveCardSpec,
  type BotTriggerUpsertPayload,
  type BotWorkItemDoc,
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
  readBotWorkItemsFromRepo,
  readOwnedWorkspaceBotStrict,
  readVerifiedWorkspaceBotByIdStrict,
  readVerifiedWorkspaceBotForSessionStrict,
  readVerifiedWorkspaceBotsFromRepo,
  syncBotRequestsFlock,
  upsertBotInboxCardInRepo,
  upsertBotWorkItemInRepo,
  writeBotCollabRequestInRepo,
} from '@/bot/bot-catalog';
import { resolveBotOutboundReplyRef } from '@/bot/bot-reply-context';
import { BotQuestionService } from '@/bot/bot-question-service';
import { BotInboxService, type BotInboxManageRequest } from '@/bot/bot-inbox-service';
import {
  BOT_CONNECTOR_TOOL_NAME,
  BOT_INBOX_TOOL_NAME,
  BOT_QUESTION_TOOL_NAME,
  BOT_REACT_TOOL_NAME,
  BOT_REQUEST_TOOL_NAME,
  BOT_SEND_MESSAGE_TOOL_NAME,
  BOT_SET_STATUS_TOOL_NAME,
  BOT_TRIGGER_TOOL_NAME,
  BOT_WORK_ITEM_TOOL_NAME,
} from '@/bot/bot-tools-policy';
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
        'terse sidebar status phrase (<= 60 chars, e.g. Review PR or Pick target) shown while blockOnUser is true'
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

const BotWorkItemMemberInputSchema = z
  .object({
    sessionId: z
      .string()
      .trim()
      .min(1)
      .max(240)
      .describe(
        'Child conversation sessionId or lody://session/<id> URI to include in this WorkItem.'
      ),
    role: z
      .string()
      .trim()
      .max(WORK_ITEM_ROLE_MAX_CHARS)
      .optional()
      .describe(
        'Optional short role label of this conversation inside the group (for example "implement", "review", or "submodule:pi").'
      ),
  })
  .strict();

const BotWorkItemInputSchema = z
  .object({
    workItemId: z
      .string()
      .trim()
      .min(1)
      .max(WORK_ITEM_ID_MAX_CHARS)
      .optional()
      .describe(
        'Existing WorkItem id (or an existing lead child sessionId so the WorkItem identity stays unchanged) to update. Omit to create or derive from the first member.'
      ),
    title: z
      .string()
      .trim()
      .max(WORK_ITEM_TITLE_MAX_CHARS)
      .optional()
      .describe('Shared task-card title in the user language.'),
    stage: BotWorkItemStageSchema.optional().describe(
      'Task card stage: "proposed" (awaiting user confirmation before spawning child conversations), "working", "blocked" (needs user decision/input), "review" (ready for review/acceptance), or "done".'
    ),
    summary: z
      .string()
      .trim()
      .max(WORK_ITEM_SUMMARY_MAX_CHARS)
      .optional()
      .describe('Concise goal or scope summary displayed on the Task Card (pass "" to clear).'),
    progressNote: z
      .string()
      .trim()
      .max(WORK_ITEM_PROGRESS_NOTE_MAX_CHARS)
      .optional()
      .describe(
        'Latest 1-sentence milestone progress or conclusion displayed directly on the Task Card (update only at meaningful milestones, not every token; pass "" to clear).'
      ),
    pendingAction: z
      .string()
      .trim()
      .max(WORK_ITEM_PENDING_ACTION_MAX_CHARS)
      .optional()
      .describe(
        'Concise confirmation or decision prompt highlighted on the Task Card when stage is "proposed" or "blocked" (pass "" to clear).'
      ),
    mode: BotCollaborationModeSchema.optional().describe(
      'Collaboration mode: "delegated" (coordinator relays outcomes) or "direct" (user works directly in child conversation while coordinator watches milestones).'
    ),
    externalRefs: z
      .array(BotExternalRefSchema)
      .max(WORK_ITEM_EXTERNAL_REFS_MAX_COUNT)
      .optional()
      .describe(
        'Optional external resource links associated with this WorkItem (for example { kind: "github_issue", uri: "...", label: "#3300" } or Linear/preview links).'
      ),
    members: z
      .array(BotWorkItemMemberInputSchema)
      .max(WORK_ITEM_MEMBERS_MAX_COUNT)
      .optional()
      .describe(
        'Child conversations that collaborate on this WorkItem (for example an implementer conversation and a reviewer conversation, or conversations across repositories). May be omitted for standalone "proposed" or coordinator-resolved task cards.'
      ),
  })
  .strict()
  .refine(
    (val) =>
      Boolean(val.workItemId?.trim()) ||
      Boolean(val.title?.trim()) ||
      Boolean(val.stage) ||
      val.summary !== undefined ||
      val.progressNote !== undefined ||
      val.pendingAction !== undefined ||
      Boolean(val.mode) ||
      Boolean(val.externalRefs) ||
      Boolean(val.members?.length),
    {
      message: 'Provide at least one of workItemId, title, mode, externalRefs, or members',
    }
  );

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
  meta: SessionMeta
): Promise<VerifiedWorkspaceBot | null> {
  const read = await readVerifiedWorkspaceBotForSessionStrict(
    daemon.manager.repo,
    daemon.workspaceId,
    meta
  );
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
    if (
      !meta ||
      (options.requireBotSession && !isBotSession(meta)) ||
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
        ? await resolveVerifiedSessionBot(daemon, meta)
        : null;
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
      const inboxItemIds = output.inboxItems?.length
        ? Array.from(new Set(output.inboxItems.map((id) => id.trim()).filter(Boolean)))
        : undefined;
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
            return {
              turnState: 'blocked',
              userActionRequired: userActionLabel ?? 'Waiting for response',
            };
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
      return jsonTextResult({
        ok: true,
        messageId,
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
        summary: 'Send a visible Bot message with optional attachments or an interactive card.',
        title: 'Send message to user',
        description:
          'Send Markdown to the current chat or configured trigger destinations. Ordinary assistant text stays hidden. Attach images, videos or documents via "image:<id>", "file:<id>" or workspace paths. A card offers actions for a decision or handoff. Ready to call without lody_help.',
        inputSchema: BotSendMessageInputSchema,
        exemptFromHelp: true,
      },
      async (args) => {
        try {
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
            'Attach a compact Slack/Feishu-style emoji reaction (default "🫡", or e.g. "👌", "👍") onto the user message bubble in this coordinator conversation. Use this for lightweight acknowledgements instead of sending a redundant confirmation chat bubble. Ready to call directly without lody_help.',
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

    registerSessionTool(
      BOT_WORK_ITEM_TOOL_NAME,
      {
        summary:
          'Create or update a multi-session task group (WorkItem) and bind collaborating child conversations, collaboration mode, or external links.',
        title: 'Manage coordinator work item',
        description:
          'Create or update a coordinator WorkItem (task group) in this project. Use this when multiple child conversations collaborate on one goal (such as an implementer conversation plus a reviewer conversation, or conversations across multiple repositories/submodules), when setting `mode: "direct"` vs `"delegated"`, or when attaching external issue/preview links. Pass an existing lead child `sessionId` as `workItemId` when promoting an existing single-conversation task into a group so its WorkItem identity stays unchanged. Ready to call directly without lody_help.',
        inputSchema: BotWorkItemInputSchema,
        exemptFromHelp: true,
      },
      async (args) => {
        try {
          const { daemon, workspaceId, sessionId, meta, callerUserId, callerBot } =
            await resolveBotToolContext({
              requireBotSession: true,
              resolveCallerBot: true,
            });

          const sharedTeamThread = isSharedTeamBotThread(callerBot, meta);

          const resolvedMembers: Array<{
            sessionId: SessionId;
            role?: string;
            createdAtMs: number;
          }> = [];
          const seenMemberIds = new Set<string>();
          for (const member of args.members ?? []) {
            const extracted =
              extractLinkedSessionIdsFromText(member.sessionId)[0] ??
              (resolveSessionLinkId(member.sessionId, workspaceId) as SessionId | null) ??
              (member.sessionId.trim() as SessionId);
            if (!extracted || seenMemberIds.has(extracted)) continue;
            if (extracted === sessionId) {
              throw new Error(
                'Cannot add the coordinator conversation itself as a WorkItem member'
              );
            }
            const memberMeta = await getAliveDocMeta<SessionMeta>(
              daemon.manager,
              getSessionRoomId(extracted)
            );
            if (!memberMeta) {
              throw new Error(`Target conversation not found: ${extracted}`);
            }
            const ownedByCallerOrCoordinator =
              !memberMeta.userId ||
              (callerUserId ? memberMeta.userId === callerUserId : false) ||
              (meta.userId ? memberMeta.userId === meta.userId : false);
            const openedByThisSharedBot =
              sharedTeamThread &&
              isSessionOwnedByBotWorkItems(memberMeta, sessionId, null, callerBot?.id);
            if (!ownedByCallerOrCoordinator && !openedByThisSharedBot) {
              throw new Error(`Cannot group a conversation owned by another user: ${extracted}`);
            }
            seenMemberIds.add(extracted);
            resolvedMembers.push({
              sessionId: extracted,
              role: normalizeWorkItemRole(member.role),
              createdAtMs: Date.parse(memberMeta.createdAt) || getServerNow(),
            });
          }

          const workItemId =
            normalizeWorkItemId(args.workItemId) ??
            resolvedMembers[0]?.sessionId ??
            `wi-${randomUUID().slice(0, 12)}`;

          const botId = resolveBotWorkItemsFlockBotId(callerBot, meta);
          const workItemStore = await (async () => {
            if (botId) {
              return {
                readAll: () => readBotWorkItemsFromRepo(daemon.manager.repo, workspaceId, botId),
                upsert: (updater: (existing: BotWorkItemDoc | undefined) => BotWorkItemDoc) =>
                  upsertBotWorkItemInRepo(
                    daemon.manager.repo,
                    workspaceId,
                    botId,
                    workItemId,
                    updater
                  ),
              };
            }
            const sessionDoc = await daemon.manager.getOrCreateSessionDoc(sessionId);
            return {
              readAll: async () => (await sessionDoc.getDocState())?.workItems ?? {},
              upsert: async (updater: (existing: BotWorkItemDoc | undefined) => BotWorkItemDoc) =>
                sessionDoc.upsertBotWorkItem(workItemId, updater),
            };
          })();

          const currentMap = await workItemStore.readAll();
          if (
            !currentMap[workItemId] &&
            Object.keys(currentMap).length >= BOT_WORK_ITEMS_MAX_COUNT
          ) {
            throw new Error(`Coordinator WorkItem limit (${BOT_WORK_ITEMS_MAX_COUNT}) reached`);
          }

          const now = getServerNow();
          const earliestMemberCreatedAt =
            resolvedMembers.length > 0
              ? Math.min(...resolvedMembers.map((m) => m.createdAtMs))
              : now;
          const normalizedTitle =
            args.title !== undefined
              ? collapseBoundedText(args.title, WORK_ITEM_TITLE_MAX_CHARS) || undefined
              : undefined;
          const normalizedSummary =
            args.summary !== undefined
              ? collapseBoundedText(args.summary, WORK_ITEM_SUMMARY_MAX_CHARS)
              : undefined;
          const normalizedProgressNote =
            args.progressNote !== undefined
              ? collapseBoundedText(args.progressNote, WORK_ITEM_PROGRESS_NOTE_MAX_CHARS)
              : undefined;
          const normalizedPendingAction =
            args.pendingAction !== undefined
              ? collapseBoundedText(args.pendingAction, WORK_ITEM_PENDING_ACTION_MAX_CHARS)
              : undefined;
          const normalizedRefs =
            args.externalRefs !== undefined
              ? normalizeBotExternalRefs(args.externalRefs)
              : undefined;

          const updatedWorkItem = await workItemStore.upsert((existing) => {
            const nextStage = args.stage ?? existing?.stage;
            const nextSummary =
              normalizedSummary !== undefined ? normalizedSummary : existing?.summary;
            const nextProgressNote =
              normalizedProgressNote !== undefined
                ? normalizedProgressNote
                : existing?.progressNote;
            const nextPendingAction =
              normalizedPendingAction !== undefined
                ? normalizedPendingAction
                : nextStage === 'working' || nextStage === 'review' || nextStage === 'done'
                  ? ''
                  : existing?.pendingAction;
            const nextAcceptedAt =
              nextStage === 'done'
                ? (existing?.acceptedAt ?? now)
                : args.stage && args.stage !== 'done'
                  ? undefined
                  : existing?.acceptedAt;
            return {
              id: workItemId,
              ...(normalizedTitle !== undefined
                ? { title: normalizedTitle }
                : existing?.title
                  ? { title: existing.title }
                  : {}),
              ...(nextStage ? { stage: nextStage } : {}),
              ...(nextSummary ? { summary: nextSummary } : {}),
              ...(nextProgressNote ? { progressNote: nextProgressNote } : {}),
              ...(nextPendingAction ? { pendingAction: nextPendingAction } : {}),
              ...(args.mode !== undefined
                ? { mode: args.mode }
                : existing?.mode
                  ? { mode: existing.mode }
                  : {}),
              ...(normalizedRefs !== undefined
                ? normalizedRefs.length > 0
                  ? { externalRefs: normalizedRefs }
                  : {}
                : existing?.externalRefs?.length
                  ? { externalRefs: existing.externalRefs }
                  : {}),
              ...(nextAcceptedAt !== undefined ? { acceptedAt: nextAcceptedAt } : {}),
              createdAt: existing?.createdAt
                ? Math.min(existing.createdAt, earliestMemberCreatedAt)
                : earliestMemberCreatedAt,
              updatedAt: now,
            };
          });

          for (const member of resolvedMembers) {
            await daemon.manager.repo.upsertDocMeta(getSessionRoomId(member.sessionId), {
              workItemId,
              ...(member.role !== undefined ? { workItemRole: member.role } : {}),
              ...(botId ? { openedByBotId: botId } : {}),
            });
          }

          return jsonTextResult({
            ok: true,
            workItem: updatedWorkItem,
            memberSessionIds: resolvedMembers.map((m) => m.sessionId),
          });
        } catch (error) {
          return mcpErrorResult(error);
        }
      }
    );

    if (isToolAllowed(BOT_INBOX_TOOL_NAME)) {
      registerSessionTool(
        BOT_INBOX_TOOL_NAME,
        {
          summary: 'Manage Needs-you inbox cards across the full lifecycle',
          title: 'Manage Bot Inbox cards',
          description:
            'Manage Needs-you inbox cards across the full lifecycle (actions: list, create, update, adjust, snooze, close). ' +
            'Supports approval (single confirm button), decision (2 to 4 options with 1 recommended), freeform (0 to 3 quick-reply buttons), and fyi cards, typed pr/doc/change/preview subjects, auto-uploaded workspace attachments, and automatic effort escalation. File a PR card only when the human must act (lowest open PR for a stack); update an existing card rather than filing another. engagedAt may be backdated on create/adjust for auto cards; human engagement is sticky and read-only.',
          inputSchema: BotInboxManageInputSchema,
          exemptFromHelp: true,
        },
        async (args) => {
          try {
            const context = await resolveBotToolContext({
              toolName: BOT_INBOX_TOOL_NAME,
              requireBotSession: true,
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
            });
            const result = await service.manage(manageRequest, {
              sessionId: context.sessionId,
              meta: context.meta,
              bot: context.callerBot,
              ...(context.daemon.readActiveAssistantTurnId?.(context.sessionId)
                ? { turnId: context.daemon.readActiveAssistantTurnId(context.sessionId) }
                : {}),
            });
            return jsonTextResult({ ok: true, ...result });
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
            return jsonTextResult({ ok: true, questionId: question.id, question });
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
