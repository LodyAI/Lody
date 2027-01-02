import type {
  AcpCapabilitiesOption,
  AcpPermissionModeOption,
  AcpTurnStep,
  AcpTurnStepContext,
  AcpTurnStepHistoryEntry,
  ScriptedAcpServerOptions,
} from './scripted-acp-server.js';

export type BotSessionRole = 'coordinator' | 'trigger' | 'group_chat' | 'child_worker';

export type ParsedGroupChatEnvelope = {
  channel?: string;
  chatId?: string;
  botOwner?: string;
  members: string[];
  joinedSinceLastTurn: string[];
  leftSinceLastTurn: string[];
  sender?: string;
};

export type ParsedHandoverEnvelope = {
  sessionId?: string;
  title?: string;
  workItemId?: string;
  raw: string;
};

export type ParsedTriggerPreflightItem = {
  id?: string;
  version?: string;
  summary?: string;
  raw: string;
};

export type ObservedMcpError = {
  sessionId: string;
  turnIndex: number;
  toolName: string;
  errorText: string;
};

export type SimulatorSessionMemory = {
  sessionId: string;
  role: BotSessionRole;
  turns: number;
  lastModeId: string | null;
  knownIds: {
    lastMessageId?: string;
    lastCardId?: string;
    lastQuestionId?: string;
    lastBoardId?: string;
    lastTicketIds: Record<string, string>;
    lastChildSessionId?: string;
    lastPromiseId?: string;
  };
  custom: Record<string, unknown>;
};

export type SimulatorStepContext = AcpTurnStepContext & {
  role: BotSessionRole;
  lodyTools: ReadonlySet<string>;
  session: SimulatorSessionMemory;
  groupChat: ParsedGroupChatEnvelope | null;
  handover: ParsedHandoverEnvelope | null;
  preflightItems: ParsedTriggerPreflightItem[];
  lastStep: AcpTurnStepHistoryEntry | null;
  toolResults: ReadonlyArray<Extract<AcpTurnStepHistoryEntry, { op: 'tool_call' }>>;
  permissionResults: ReadonlyArray<Extract<AcpTurnStepHistoryEntry, { op: 'permission' }>>;
  hasTool: (name: string) => boolean;
};

export type SimulatorTurnHandler = (
  ctx: SimulatorStepContext
) => AcpTurnStep | null | undefined | Promise<AcpTurnStep | null | undefined>;

export type BotLlmSimulatorOptions = {
  agentName?: string;
  /** Advertised ACP permission modes so Child Bypass vs Ask policy runs on real ACP negotiation. */
  permissionModes?: AcpPermissionModeOption[];
  defaultModeId?: string;
  /** Additional ACP capabilities merged with systemPrompt/httpMcp/connectMcp. */
  capabilities?: Omit<AcpCapabilitiesOption, 'permissionModes' | 'defaultModeId'>;
  /**
   * Ordered scenario-specific turn handlers evaluated before the built-in realistic fallbacks.
   * Return `null`/`undefined` to defer to the next handler or the default realistic agent logic.
   */
  handlers?: SimulatorTurnHandler[];
  /**
   * Default behavior for child worker sessions when no custom handler claims the turn:
   * - In `bypass-permissions` mode: writes a verified artifact (if requested) and finishes directly.
   * - In `ask` (non-bypass) mode: requests real ACP permission before writing; aborts cleanly on reject.
   */
  childWorkerPolicy?: {
    requestPermissionWhenNotBypass?: boolean;
    permissionTitle?: string;
    writeArtifactOnSuccess?: { relativePath: string; content: string };
  };
};

export const DEFAULT_BOT_SIMULATOR_MODES: AcpPermissionModeOption[] = [
  {
    id: 'ask',
    name: 'Ask before edits',
    description: 'Prompt for permission before executing sensitive workspace changes.',
  },
  {
    id: 'bypass-permissions',
    name: 'Bypass permissions',
    description: 'Execute workspace changes autonomously without interactive permission prompts.',
  },
];

function extractTagBlock(text: string, tagName: string): string | null {
  const regex = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'u');
  const match = regex.exec(text);
  return match ? match[1]! : null;
}

function parseEnvelopeField(block: string, field: string): string | undefined {
  const regex = new RegExp(`^\\s*${field}\\s*:\\s*(.+)$`, 'imu');
  const match = regex.exec(block);
  return match?.[1]?.trim() || undefined;
}

function parseCsvList(value: string | undefined): string[] {
  if (!value || value === 'none' || value === '[]') return [];
  return value
    .replace(/^\[|\]$/gu, '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && entry !== 'none');
}

export function parseGroupChatEnvelope(promptText: string): ParsedGroupChatEnvelope | null {
  const block = extractTagBlock(promptText, 'group_chat_members');
  if (!block) return null;
  return {
    channel: parseEnvelopeField(block, 'channel'),
    chatId: parseEnvelopeField(block, 'chat_id'),
    botOwner: parseEnvelopeField(block, 'bot_owner'),
    members: parseCsvList(parseEnvelopeField(block, 'members')),
    joinedSinceLastTurn: parseCsvList(parseEnvelopeField(block, 'joined_since_last_turn')),
    leftSinceLastTurn: parseCsvList(parseEnvelopeField(block, 'left_since_last_turn')),
    sender: parseEnvelopeField(block, 'sender'),
  };
}

export function parseHandoverEnvelope(promptText: string): ParsedHandoverEnvelope | null {
  const block = extractTagBlock(promptText, 'bot_handover');
  if (!block) return null;
  return {
    sessionId: parseEnvelopeField(block, 'session_id') ?? parseEnvelopeField(block, 'sessionId'),
    title: parseEnvelopeField(block, 'title'),
    workItemId:
      parseEnvelopeField(block, 'work_item_id') ?? parseEnvelopeField(block, 'workItemId'),
    raw: block.trim(),
  };
}

export function parsePreflightItems(promptText: string): ParsedTriggerPreflightItem[] {
  const items: ParsedTriggerPreflightItem[] = [];
  const regex = /preflight\.item\b[^\n]*([\s\S]*?)(?=\npreflight\.item\b|\n<\/|$)/gu;
  for (const match of promptText.matchAll(regex)) {
    const raw = match[0].trim();
    const idMatch = /"id"\s*:\s*"([^"]+)"/u.exec(raw);
    const versionMatch = /"version"\s*:\s*"([^"]+)"/u.exec(raw);
    const titleMatch = /"title"\s*:\s*"([^"]+)"/u.exec(raw);
    const summaryMatch = /"summary"\s*:\s*"([^"]+)"/u.exec(raw);
    items.push({
      id: idMatch?.[1],
      version: versionMatch?.[1],
      summary: titleMatch?.[1] ?? summaryMatch?.[1],
      raw,
    });
  }
  return items;
}

export function inferSessionRole(
  lodyTools: ReadonlySet<string>,
  promptText: string
): BotSessionRole {
  if (parseGroupChatEnvelope(promptText) !== null) return 'group_chat';
  const hasSendMessage = lodyTools.has('lody_bot_send_message');
  const hasBoardOrQuestion =
    lodyTools.has('lody_bot_board') ||
    lodyTools.has('lody_bot_ticket') ||
    lodyTools.has('lody_bot_question') ||
    lodyTools.has('lody_bot_set_status');
  if (hasSendMessage && hasBoardOrQuestion) return 'coordinator';
  if (hasSendMessage && !hasBoardOrQuestion) return 'trigger';
  return 'child_worker';
}

function recordIdsFromToolResult(
  session: SimulatorSessionMemory,
  entry: Extract<AcpTurnStepHistoryEntry, { op: 'tool_call' }>
): void {
  if (entry.isError || !entry.parsedJson || typeof entry.parsedJson !== 'object') return;
  const data = entry.parsedJson as Record<string, unknown>;
  if (typeof data.messageId === 'string') session.knownIds.lastMessageId = data.messageId;
  if (typeof data.cardId === 'string') session.knownIds.lastCardId = data.cardId;
  if (typeof data.questionId === 'string') session.knownIds.lastQuestionId = data.questionId;
  if (typeof data.sessionId === 'string') session.knownIds.lastChildSessionId = data.sessionId;
  if (typeof data.promiseId === 'string') session.knownIds.lastPromiseId = data.promiseId;
  if (typeof data.boardId === 'string') session.knownIds.lastBoardId = data.boardId;
  const board = data.board as Record<string, unknown> | undefined;
  if (board && typeof board.id === 'string') session.knownIds.lastBoardId = board.id;
  const ticket = data.ticket as Record<string, unknown> | undefined;
  if (ticket && typeof ticket.id === 'string') {
    const key = typeof ticket.title === 'string' ? ticket.title : ticket.id;
    session.knownIds.lastTicketIds[key] = ticket.id;
    session.knownIds.lastTicketIds[ticket.id] = ticket.id;
  }
  const card = data.card as Record<string, unknown> | undefined;
  if (card && typeof card.id === 'string') session.knownIds.lastCardId = card.id;
  const item = data.item as Record<string, unknown> | undefined;
  if (item && typeof item.id === 'string') session.knownIds.lastCardId = item.id;
}

/**
 * Stateful, non-idealized, non-destructive ACP/MCP LLM simulator for LodyBot E2E journeys.
 *
 * Unlike static one-shot scripts, every turn executes a genuine multi-step tool loop:
 * - Reads real discovered MCP tools, ACP permission mode, and Lody protocol envelopes.
 * - Chains real IDs returned by the CLI daemon (`messageId`, `cardId`, `boardId`, `ticketId`,
 *   `sessionId`, `questionId`).
 * - Observes real MCP `isError` rejections and ACP permission outcomes instead of pretending success.
 */
export class BotLlmSimulator {
  private readonly options: BotLlmSimulatorOptions;
  private readonly sessions = new Map<string, SimulatorSessionMemory>();
  readonly observedErrors: ObservedMcpError[] = [];

  constructor(options: BotLlmSimulatorOptions = {}) {
    this.options = options;
  }

  getSession(sessionId: string): SimulatorSessionMemory | undefined {
    return this.sessions.get(sessionId);
  }

  allSessions(): SimulatorSessionMemory[] {
    return [...this.sessions.values()];
  }

  toServerOptions(): ScriptedAcpServerOptions {
    const permissionModes = this.options.permissionModes ?? DEFAULT_BOT_SIMULATOR_MODES;
    const defaultModeId = this.options.defaultModeId ?? permissionModes[0]?.id;
    return {
      agentName: this.options.agentName ?? 'Lody Realistic Bot LLM Simulator',
      capabilities: {
        systemPrompt: true,
        httpMcp: true,
        connectMcp: true,
        ...this.options.capabilities,
        permissionModes,
        defaultModeId,
      },
      onTurnStep: (ctx) => this.handleStep(ctx),
    };
  }

  private getOrCreateSession(
    ctx: AcpTurnStepContext,
    lodyTools: ReadonlySet<string>
  ): SimulatorSessionMemory {
    let mem = this.sessions.get(ctx.sessionId);
    const inferredRole = inferSessionRole(lodyTools, ctx.promptText);
    if (!mem) {
      mem = {
        sessionId: ctx.sessionId,
        role: inferredRole,
        turns: 0,
        lastModeId: ctx.currentModeId,
        knownIds: { lastTicketIds: {} },
        custom: {},
      };
      this.sessions.set(ctx.sessionId, mem);
    } else if (inferredRole === 'group_chat') {
      mem.role = 'group_chat';
    }
    if (ctx.stepIndex === 0) mem.turns = ctx.turnIndex;
    mem.lastModeId = ctx.currentModeId;
    return mem;
  }

  private async handleStep(ctx: AcpTurnStepContext): Promise<AcpTurnStep> {
    const lodyTools = new Set(ctx.mcpTools.lody ?? []);
    const session = this.getOrCreateSession(ctx, lodyTools);
    const lastStep = ctx.history.length > 0 ? ctx.history[ctx.history.length - 1]! : null;

    if (lastStep?.op === 'tool_call') {
      recordIdsFromToolResult(session, lastStep);
      const structuredError =
        !lastStep.isError &&
        lastStep.parsedJson &&
        typeof lastStep.parsedJson === 'object' &&
        (lastStep.parsedJson as { ok?: unknown }).ok === false
          ? String((lastStep.parsedJson as { error?: unknown }).error ?? lastStep.text)
          : null;
      if (lastStep.isError || structuredError) {
        this.observedErrors.push({
          sessionId: ctx.sessionId,
          turnIndex: ctx.turnIndex,
          toolName: lastStep.name,
          errorText: structuredError ?? lastStep.text,
        });
      }
    }

    const toolResults = ctx.history.filter(
      (entry): entry is Extract<AcpTurnStepHistoryEntry, { op: 'tool_call' }> =>
        entry.op === 'tool_call'
    );
    const permissionResults = ctx.history.filter(
      (entry): entry is Extract<AcpTurnStepHistoryEntry, { op: 'permission' }> =>
        entry.op === 'permission'
    );

    const stepCtx: SimulatorStepContext = {
      ...ctx,
      role: session.role,
      lodyTools,
      session,
      groupChat: parseGroupChatEnvelope(ctx.promptText),
      handover: parseHandoverEnvelope(ctx.promptText),
      preflightItems: parsePreflightItems(ctx.promptText),
      lastStep,
      toolResults,
      permissionResults,
      hasTool: (name: string) => lodyTools.has(name),
    };

    for (const handler of this.options.handlers ?? []) {
      const decision = await handler(stepCtx);
      if (decision) return decision;
    }

    return this.defaultRealisticBehavior(stepCtx);
  }

  private defaultRealisticBehavior(ctx: SimulatorStepContext): AcpTurnStep {
    // 1. Handover wake to coordinator: acknowledge cleanly via lody_bot_send_message.
    if (ctx.handover && ctx.hasTool('lody_bot_send_message')) {
      if (ctx.stepIndex === 0) {
        const label = ctx.handover.title ?? ctx.handover.sessionId ?? 'your session';
        return {
          op: 'tool_call',
          name: 'lody_bot_send_message',
          arguments: {
            markdown: `Picked up handover for ${label} and monitoring progress.`,
          },
        };
      }
      return { op: 'finish', stopReason: 'end_turn' };
    }

    // 2. Group chat turn: acknowledge real <group_chat_members> context & delta.
    if (ctx.groupChat && ctx.hasTool('lody_bot_send_message')) {
      if (ctx.stepIndex === 0) {
        const deltaNote =
          ctx.groupChat.joinedSinceLastTurn.length > 0
            ? ` Welcoming newly joined member(s): ${ctx.groupChat.joinedSinceLastTurn.join(', ')}.`
            : '';
        return {
          op: 'tool_call',
          name: 'lody_bot_send_message',
          arguments: {
            markdown: `Group chat ${ctx.groupChat.chatId ?? 'room'} acknowledged (${ctx.groupChat.members.length} members).${deltaNote}`,
          },
        };
      }
      return { op: 'finish', stopReason: 'end_turn' };
    }

    // 3. Trigger session: summarize preflight items or routine check.
    if (ctx.role === 'trigger' && ctx.hasTool('lody_bot_send_message')) {
      if (ctx.stepIndex === 0) {
        const summary =
          ctx.preflightItems.length > 0
            ? `Processed ${ctx.preflightItems.length} preflight item(s): ${ctx.preflightItems
                .map((item) => item.summary ?? item.id ?? 'item')
                .join(', ')}.`
            : 'Routine trigger check completed with no blockers.';
        return {
          op: 'tool_call',
          name: 'lody_bot_send_message',
          arguments: { markdown: summary },
        };
      }
      return { op: 'finish', stopReason: 'end_turn' };
    }

    // 4. Child worker session: respects real ACP permission mode (Bypass vs Ask).
    if (ctx.role === 'child_worker') {
      const policy = this.options.childWorkerPolicy;
      const isBypass = ctx.currentModeId === 'bypass-permissions';
      const needsPermission = Boolean(policy?.requestPermissionWhenNotBypass) && !isBypass;

      if (needsPermission && ctx.permissionResults.length === 0) {
        return {
          op: 'permission',
          title: policy?.permissionTitle ?? 'Apply verified workspace update',
          kind: 'edit',
        };
      }

      if (needsPermission && ctx.permissionResults.length > 0) {
        const outcome = ctx.permissionResults[ctx.permissionResults.length - 1]!;
        if (!outcome.allowed) {
          if (ctx.history.some((step) => step.op === 'text')) {
            return { op: 'finish', stopReason: 'end_turn' };
          }
          return {
            op: 'text',
            text: `Permission was ${outcome.outcome}; aborted workspace edit safely.`,
          };
        }
      }

      const artifact = policy?.writeArtifactOnSuccess;
      if (artifact && !ctx.history.some((step) => step.op === 'write_file')) {
        return {
          op: 'write_file',
          relativePath: artifact.relativePath,
          content: artifact.content,
        };
      }

      if (!ctx.history.some((step) => step.op === 'text')) {
        return {
          op: 'text',
          text: isBypass
            ? 'Child task completed autonomously under bypass policy.'
            : 'Child task completed after permission approval.',
        };
      }
      return { op: 'finish', stopReason: 'end_turn' };
    }

    // 5. Coordinator fallback: reply cleanly through lody_bot_send_message (never raw text leak).
    if (ctx.hasTool('lody_bot_send_message')) {
      if (ctx.stepIndex === 0) {
        return {
          op: 'tool_call',
          name: 'lody_bot_send_message',
          arguments: { markdown: 'Acknowledged.' },
        };
      }
      return { op: 'finish', stopReason: 'end_turn' };
    }

    if (ctx.stepIndex === 0) {
      return { op: 'text', text: 'Acknowledged.' };
    }
    return { op: 'finish', stopReason: 'end_turn' };
  }
}
