import { randomUUID } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  BOT_BLOCKER_CATEGORIES,
  BOT_BLOCKER_IMPACTS,
  BOT_BLOCKER_SEVERITIES,
  BOT_BLOCKER_VERSION,
  BOT_BUDGET_CYCLES,
  BOT_BUDGET_VERSION,
  BOT_METRIC_CADENCES,
  BOT_METRIC_DIRECTIONS,
  BOT_METRIC_MAX_READINGS,
  BOT_METRIC_MAX_TASKS,
  BOT_METRIC_TASK_STATUSES,
  BOT_METRIC_VERSION,
  buildMetricBudgetSubjectRef,
  buildMetricProposalSubjectRef,
  createAgentInboxCardDoc,
  evaluateBotBudgetCap,
  getServerNow,
  normalizeBotBlockerCategory,
  normalizeBotBlockerTags,
  normalizeBotOutcomeEntityId,
  readSessionBotId,
  resolveBotBudgetState,
  shouldNotifyUserForBlocker,
  type BotBlockerDoc,
  type BotBudgetDoc,
  type BotId,
  type BotMetricDoc,
  type BotMetricOpportunityTask,
  type BotMetricReading,
  type SessionId,
  type SessionMeta,
  type VerifiedWorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import {
  appendBotBlockerInRepo,
  mutateBotBudgetsInRepo,
  readBotBudgetsFromRepo,
  readBotMetricsFromRepo,
  upsertBotInboxCardInRepo,
  upsertBotMetricInRepo,
} from '@/bot/bot-catalog';
import { invokeBotSkill, listBotSkills, searchBotSkills } from '@/bot/bot-skills-service';
import {
  BOT_METRIC_TOOL_NAME,
  BOT_REPORT_BLOCKER_TOOL_NAME,
  BOT_SKILLS_TOOL_NAME,
} from '@/bot/bot-tools-policy';
import { createSessionBackend } from '@/session/session-backend';
import type { DaemonWorkspace } from '@/lib/session-command-environment';
import type { createSessionToolRegistrar } from './session-tool-router';

interface ResolvedBotContext {
  readonly daemon: DaemonWorkspace;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly meta: SessionMeta;
  readonly callerUserId: string | undefined;
  readonly callerBot: VerifiedWorkspaceBot | null;
}

export interface RegisterBotOutcomeToolsDeps {
  readonly registerSessionTool: ReturnType<typeof createSessionToolRegistrar>;
  readonly isToolAllowed: (toolName: string) => boolean;
  readonly resolveBotToolContext: (options?: {
    requireOwner?: boolean;
    requireInteractive?: boolean;
    requireBotSession?: boolean;
    allowBotChild?: boolean;
    toolName?: string;
  }) => Promise<ResolvedBotContext>;
  readonly jsonTextResult: (payload: unknown) => CallToolResult;
  readonly mcpErrorResult: (error: unknown) => CallToolResult;
}

async function emitBotSystemNotice<
  K extends
    | 'bot_metric_card'
    | 'bot_budget_proposal'
    | 'bot_report_blocker'
    | 'bot_skill_searched'
    | 'bot_skills_listed'
    | 'bot_skill_activated',
>(args: {
  readonly daemon: DaemonWorkspace;
  readonly sessionId: SessionId;
  readonly meta: SessionMeta;
  readonly turnId: string;
  readonly name: K;
  readonly metaPayload: import('@lody/shared').SystemNoticeMeta[K];
  readonly now: number;
}): Promise<void> {
  try {
    const sessionDoc = await args.daemon.manager.getOrCreateSessionDoc(args.sessionId);
    const backend = await createSessionBackend(sessionDoc, args.meta);
    await backend.applyHistoryAction({
      kind: 'upsert-turn',
      turn: {
        id: args.turnId,
        role: 'assistant',
        timestamp: new Date(args.now).toISOString(),
        fileDiff: [],
        items: [
          {
            type: 'system_notice',
            name: args.name,
            meta: args.metaPayload,
          } as import('@lody/shared').MessageContent,
        ],
      },
    });
  } catch {
    // Non-fatal timeline projection failure; Flock state remains authoritative.
  }
}

const MetricReadingInputSchema = z.object({
  id: z.string().trim().min(1).max(128).optional(),
  value: z.number().finite(),
  recordedAt: z.number().int().nonnegative().optional(),
  note: z.string().trim().max(400).optional(),
  sourcePrUrl: z.string().trim().max(2048).optional(),
});

const MetricOpportunityTaskSchema = z.object({
  title: z.string().trim().min(1).max(200),
  estimatedImpact: z.string().trim().max(200).optional(),
  estimatedCostUsd: z.number().min(0).optional(),
  status: z.enum(BOT_METRIC_TASK_STATUSES),
  ticketId: z.string().trim().min(1).max(128).optional(),
});

const BotMetricToolInputSchema = z.object({
  action: z
    .enum([
      'list',
      'track',
      'record_readings',
      'edit_readings',
      'set_tasks',
      'set_info',
      'propose_budget',
      'complete',
    ])
    .describe(
      'Outcomes & budget action: "list" returns tracked metrics and active/pending budget state; "track" proposes a measurable Outcome (starts in proposed state and opens a MetricProposalCard in chat + Needs you); "record_readings" appends timestamped readings (including baseline measurements before approval); "edit_readings" replaces/deletes existing readings by id; "set_tasks" replaces the opportunity plan; "set_info" sets the short (<10 words) tooltip; "propose_budget" asks the owner in Needs you to approve a shared USD and/or token budget cap (superseding any earlier pending proposal); "complete" marks a tracked metric completed.'
    ),
  metricId: z.string().trim().min(1).max(128).optional(),
  name: z.string().trim().min(1).max(140).optional(),
  unit: z.string().trim().max(40).optional(),
  direction: z.enum(BOT_METRIC_DIRECTIONS).optional(),
  target: z.number().finite().optional(),
  cadence: z.enum(BOT_METRIC_CADENCES).optional(),
  info: z.string().trim().max(160).optional(),
  readings: z.array(MetricReadingInputSchema).max(100).optional(),
  replace: z
    .array(
      MetricReadingInputSchema.extend({
        id: z.string().trim().min(1).max(128),
      })
    )
    .max(100)
    .optional(),
  deleteIds: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
  opportunityPlan: z.array(MetricOpportunityTaskSchema).max(BOT_METRIC_MAX_TASKS).optional(),
  budgetUsd: z.number().positive().optional(),
  budgetTokens: z.number().int().positive().optional(),
  cycle: z.enum(BOT_BUDGET_CYCLES).optional(),
  reason: z.string().trim().min(1).max(600).optional(),
});

const BotReportBlockerInputSchema = z.object({
  headline: z
    .string()
    .trim()
    .min(1)
    .max(240)
    .describe('One-line summary of the operational or environment blocker (always visible).'),
  category: z
    .enum([...BOT_BLOCKER_CATEGORIES, 'devin_runtime'])
    .describe(
      'Source of the blocker: "session_environment" (user-fixable setup/credential issue), "organization_environment" (org/workspace-wide integration or MCP failure), or "agent_runtime" (harness/sandbox/runtime failure). Never report user code bugs or expected access limits.'
    ),
  impact: z
    .enum(BOT_BLOCKER_IMPACTS)
    .optional()
    .describe(
      'How much progress is impeded (default "soft_blocked"): "friction", "soft_blocked", "hard_blocked", or "confusion".'
    ),
  severity: z
    .enum(BOT_BLOCKER_SEVERITIES)
    .optional()
    .describe('Global urgency (default "medium"): "low", "medium", or "high".'),
  details: z
    .string()
    .trim()
    .max(4000)
    .optional()
    .describe('Expandable Markdown diagnostic context without credentials.'),
  recommendedAction: z
    .string()
    .trim()
    .max(600)
    .optional()
    .describe('A verified next step that could resolve the blocker.'),
  tags: z
    .array(z.string().trim().min(1).max(64))
    .max(16)
    .optional()
    .describe(
      'Lowercase hyphen-separated tags for trend analysis; include "vm-failure" or "runtime-failure" on a hard_blocked runtime/machine failure so the UI surfaces a recovery action.'
    ),
});

const BotSkillsToolInputSchema = z.object({
  action: z
    .enum(['list', 'search', 'invoke'])
    .describe(
      'Two-stage skill discovery and activation: "list" and "search" return metadata only (names, descriptions, sources); "invoke" activates a skill by exact name and returns its full SKILL.md instructions (never grants extra tool permissions).'
    ),
  query: z
    .string()
    .trim()
    .min(1)
    .max(400)
    .optional()
    .describe('Natural-language keywords for action="search".'),
  skill: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe('Exact skill name to activate for action="invoke".'),
  path: z
    .string()
    .trim()
    .min(1)
    .max(1024)
    .optional()
    .describe('Optional local project root directory to scan for repository SKILL.md files.'),
  source: z
    .enum(['all', 'bundled', 'global', 'project'])
    .optional()
    .describe('Optional source filter for action="list" or action="search" (default "all").'),
  keywordsMode: z
    .enum(['or', 'and'])
    .optional()
    .describe('Match any ("or", default) or all ("and") query keywords in action="search".'),
  limit: z.number().int().min(1).max(50).optional(),
});

function formatBudgetCapSummary(
  budget: Pick<BotBudgetDoc, 'budgetUsd' | 'budgetTokens' | 'cycle'>
): string {
  const parts: string[] = [];
  if (budget.budgetUsd !== undefined) parts.push(`$${budget.budgetUsd}`);
  if (budget.budgetTokens !== undefined) {
    parts.push(`${budget.budgetTokens.toLocaleString()} tokens`);
  }
  return `${parts.join(' / ')} (${budget.cycle})`;
}

export function registerBotOutcomeAndDiagnosticTools(deps: RegisterBotOutcomeToolsDeps): void {
  const {
    registerSessionTool,
    isToolAllowed,
    resolveBotToolContext,
    jsonTextResult,
    mcpErrorResult,
  } = deps;

  if (isToolAllowed(BOT_METRIC_TOOL_NAME)) {
    registerSessionTool(
      BOT_METRIC_TOOL_NAME,
      {
        title: 'Bot Outcomes & Metric Budget',
        summary:
          'Track measurable Bot Outcomes, readings, opportunity plans, and shared USD/token budget caps.',
        description:
          'Manage sustained measurable Outcomes and shared USD/token budget caps for this Bot. Actions: "list", "track", "record_readings", "edit_readings", "set_tasks", "set_info", "propose_budget", "complete". Ready to call directly without lody_help.',
        inputSchema: BotMetricToolInputSchema,
      },
      async (args) => {
        try {
          const context = await resolveBotToolContext({
            requireBotSession: true,
            requireOwner: true,
            toolName: BOT_METRIC_TOOL_NAME,
          });
          const botId = (context.callerBot?.id ?? readSessionBotId(context.meta)) as
            | BotId
            | undefined;
          const userId = context.callerUserId ?? context.meta.userId;
          if (!botId || !userId) {
            throw new Error('Outcomes require an owned Bot session');
          }
          const now = getServerNow();

          if (args.action === 'list') {
            const [metricsMap, budgetsMap] = await Promise.all([
              readBotMetricsFromRepo(context.daemon.manager.repo, context.workspaceId, botId),
              readBotBudgetsFromRepo(context.daemon.manager.repo, context.workspaceId, botId),
            ]);
            const metrics = Object.values(metricsMap).sort((a, b) => b.updatedAt - a.updatedAt);
            const budgetState = resolveBotBudgetState(Object.values(budgetsMap));
            const evaluation = evaluateBotBudgetCap(budgetState.approved, now);
            return jsonTextResult({
              ok: true,
              metrics,
              budget: {
                approved: budgetState.approved,
                pending: budgetState.pending,
                evaluation,
              },
            });
          }

          if (args.action === 'track') {
            const name = args.name?.trim();
            if (!name) throw new Error('name is required for action="track"');
            if (!args.direction) throw new Error('direction is required for action="track"');
            if (args.target === undefined) throw new Error('target is required for action="track"');
            const metricId = `metric_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
            const unit = args.unit?.trim() ?? '';
            const cadence = args.cadence ?? 'daily';
            const cardId = `card_metric_${metricId}`;

            const card = createAgentInboxCardDoc({
              id: cardId,
              forUserId: userId,
              botId,
              sourceSessionId: context.sessionId,
              kind: 'decision',
              title: `Track metric: ${name}`,
              summary: `Target ${args.target}${unit ? ` ${unit}` : ''} (${cadence}). Measuring baseline…`,
              ...(args.info?.trim() ? { details: args.info.trim() } : {}),
              urgency: 'important',
              isBlocking: false,
              priority: 5,
              subjectRef: buildMetricProposalSubjectRef(metricId),
              subject: {
                kind: 'change',
                changeKind: 'metric_proposal',
                requestId: metricId,
                approvalLabel: 'Track metric',
              },
              options: [
                { id: 'track', label: 'Track metric', recommended: true },
                { id: 'dismiss', label: 'Dismiss' },
              ],
              createdAt: now,
            });
            await upsertBotInboxCardInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              userId,
              card.id,
              () => card
            );

            const metric: BotMetricDoc = {
              v: BOT_METRIC_VERSION,
              id: metricId,
              botId,
              sourceSessionId: context.sessionId,
              name,
              unit,
              direction: args.direction,
              target: args.target,
              cadence,
              ...(args.info?.trim() ? { info: args.info.trim() } : {}),
              status: 'proposed',
              readings: [],
              opportunityPlan: [],
              proposalCardId: card.id,
              createdAt: now,
              updatedAt: now,
            };
            await upsertBotMetricInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              metricId,
              () => metric
            );

            await emitBotSystemNotice({
              daemon: context.daemon,
              sessionId: context.sessionId,
              meta: context.meta,
              turnId: `bot_metric_card:${metricId}`,
              name: 'bot_metric_card',
              metaPayload: {
                metricId,
                cardId: card.id,
                metricName: metric.name,
                unit: metric.unit,
                direction: metric.direction,
                target: metric.target,
                cadence: metric.cadence,
                ...(metric.info ? { info: metric.info } : {}),
                state: 'pending',
                createdAt: now,
              },
              now,
            });

            return jsonTextResult({ ok: true, metric, cardId: card.id });
          }

          if (args.action === 'propose_budget') {
            if (args.budgetUsd === undefined && args.budgetTokens === undefined) {
              throw new Error('Provide budgetUsd and/or budgetTokens for action="propose_budget"');
            }
            const cycle = args.cycle ?? 'monthly';
            const reason = args.reason?.trim();
            if (!reason) throw new Error('reason is required for action="propose_budget"');

            const budgetId = `budget_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
            const cardId = `card_budget_${budgetId}`;
            const supersededIds: string[] = [];

            const created = await mutateBotBudgetsInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              (existing, write) => {
                const { maxRevision } = resolveBotBudgetState(Object.values(existing));
                for (const prev of Object.values(existing)) {
                  if (prev.status === 'pending') {
                    supersededIds.push(prev.id);
                    write({ ...prev, status: 'superseded', updatedAt: now });
                  }
                }
                const next: BotBudgetDoc = {
                  v: BOT_BUDGET_VERSION,
                  id: budgetId,
                  botId,
                  sourceSessionId: context.sessionId,
                  revision: maxRevision + 1,
                  status: 'pending',
                  ...(args.budgetUsd !== undefined ? { budgetUsd: args.budgetUsd } : {}),
                  ...(args.budgetTokens !== undefined
                    ? { budgetTokens: Math.floor(args.budgetTokens) }
                    : {}),
                  cycle,
                  reason,
                  spentUsd: 0,
                  spentTokens: 0,
                  proposalCardId: cardId,
                  createdAt: now,
                  updatedAt: now,
                };
                write(next);
                return next;
              }
            );

            // Mark superseded pending budget cards in Needs you as closed/superseded.
            for (const oldId of supersededIds) {
              await upsertBotInboxCardInRepo(
                context.daemon.manager.repo,
                context.workspaceId,
                userId,
                `card_budget_${oldId}`,
                (existing) => {
                  if (!existing) throw new Error('card_not_found');
                  if (existing.status !== 'active' && existing.status !== 'snoozed') {
                    return existing;
                  }
                  return {
                    ...existing,
                    status: 'closed',
                    resolution: {
                      settledBy: 'system' as const,
                      note: 'Replaced by a newer proposal',
                      resolvedAt: now,
                    },
                    updatedAt: now,
                  };
                }
              ).catch(() => {});
            }

            const capSummary = formatBudgetCapSummary(created);
            const card = createAgentInboxCardDoc({
              id: cardId,
              forUserId: userId,
              botId,
              sourceSessionId: context.sessionId,
              kind: 'approval',
              title: `Approve budget: ${capSummary}`,
              summary: reason,
              urgency: 'blocking',
              isBlocking: true,
              priority: 15,
              subjectRef: buildMetricBudgetSubjectRef(budgetId),
              subject: {
                kind: 'change',
                changeKind: 'metric_budget',
                requestId: budgetId,
                approvalLabel: 'Approve budget',
              },
              options: [
                { id: 'approve', label: 'Approve budget', recommended: true },
                { id: 'decline', label: 'Not now' },
              ],
              createdAt: now,
            });
            await upsertBotInboxCardInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              userId,
              card.id,
              () => card
            );

            await emitBotSystemNotice({
              daemon: context.daemon,
              sessionId: context.sessionId,
              meta: context.meta,
              turnId: `bot_budget_proposal:${budgetId}`,
              name: 'bot_budget_proposal',
              metaPayload: {
                budgetId,
                cardId: card.id,
                revision: created.revision,
                ...(created.budgetUsd !== undefined ? { budgetUsd: created.budgetUsd } : {}),
                ...(created.budgetTokens !== undefined
                  ? { budgetTokens: created.budgetTokens }
                  : {}),
                cycle: created.cycle,
                reason: created.reason,
                state: 'pending',
                supersededIds,
                createdAt: now,
              },
              now,
            });

            return jsonTextResult({ ok: true, budget: created, cardId: card.id, supersededIds });
          }

          // Metric-specific mutations require metricId.
          const metricId = normalizeBotOutcomeEntityId(args.metricId);
          if (!metricId) throw new Error(`metricId is required for action="${args.action}"`);

          if (args.action === 'record_readings') {
            if (!args.readings || args.readings.length === 0) {
              throw new Error('readings must be a non-empty array for action="record_readings"');
            }
            const appended: BotMetricReading[] = args.readings.map((entry) => ({
              id: entry.id ?? `rd_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
              value: entry.value,
              recordedAt: entry.recordedAt ?? now,
              ...(entry.note?.trim() ? { note: entry.note.trim() } : {}),
              ...(entry.sourcePrUrl?.trim() ? { sourcePrUrl: entry.sourcePrUrl.trim() } : {}),
            }));

            const updated = await upsertBotMetricInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              metricId,
              (existing) => {
                if (!existing) return null;
                const combined = [...existing.readings, ...appended]
                  .sort((a, b) => a.recordedAt - b.recordedAt || a.id.localeCompare(b.id))
                  .slice(-BOT_METRIC_MAX_READINGS);
                return {
                  ...existing,
                  readings: combined,
                  updatedAt: now,
                };
              }
            );
            if (!updated) throw new Error(`Metric not found: ${metricId}`);

            // Mirror baseline measurement back onto the open proposal card + inline MetricProposalCard.
            const latestValue = updated.readings.at(-1)?.value;
            if (updated.status === 'proposed' && latestValue !== undefined) {
              if (updated.proposalCardId) {
                await upsertBotInboxCardInRepo(
                  context.daemon.manager.repo,
                  context.workspaceId,
                  userId,
                  updated.proposalCardId,
                  (existing) => {
                    if (!existing) throw new Error('card_not_found');
                    if (existing.status !== 'active') return existing;
                    return {
                      ...existing,
                      summary: `Baseline ${latestValue}${updated.unit ? ` ${updated.unit}` : ''} -> Target ${updated.target}${updated.unit ? ` ${updated.unit}` : ''} (${updated.cadence}).`,
                      updatedAt: now,
                    };
                  }
                ).catch(() => {});
              }
              await emitBotSystemNotice({
                daemon: context.daemon,
                sessionId: context.sessionId,
                meta: context.meta,
                turnId: `bot_metric_card:${metricId}`,
                name: 'bot_metric_card',
                metaPayload: {
                  metricId,
                  ...(updated.proposalCardId ? { cardId: updated.proposalCardId } : {}),
                  metricName: updated.name,
                  unit: updated.unit,
                  direction: updated.direction,
                  target: updated.target,
                  cadence: updated.cadence,
                  ...(updated.info ? { info: updated.info } : {}),
                  value: latestValue,
                  state: 'pending',
                  createdAt: updated.createdAt,
                },
                now,
              });
            }

            return jsonTextResult({ ok: true, metric: updated, appendedCount: appended.length });
          }

          if (args.action === 'edit_readings') {
            const replaceMap = new Map((args.replace ?? []).map((item) => [item.id, item]));
            const deleteSet = new Set(args.deleteIds ?? []);
            const updated = await upsertBotMetricInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              metricId,
              (existing) => {
                if (!existing) return null;
                const nextReadings: BotMetricReading[] = [];
                for (const item of existing.readings) {
                  if (deleteSet.has(item.id)) continue;
                  const replacement = replaceMap.get(item.id);
                  if (replacement) {
                    nextReadings.push({
                      id: item.id,
                      value: replacement.value,
                      recordedAt: replacement.recordedAt ?? item.recordedAt,
                      ...(replacement.note !== undefined
                        ? replacement.note.trim()
                          ? { note: replacement.note.trim() }
                          : {}
                        : item.note
                          ? { note: item.note }
                          : {}),
                      ...(replacement.sourcePrUrl !== undefined
                        ? replacement.sourcePrUrl.trim()
                          ? { sourcePrUrl: replacement.sourcePrUrl.trim() }
                          : {}
                        : item.sourcePrUrl
                          ? { sourcePrUrl: item.sourcePrUrl }
                          : {}),
                    });
                  } else {
                    nextReadings.push(item);
                  }
                }
                nextReadings.sort(
                  (a, b) => a.recordedAt - b.recordedAt || a.id.localeCompare(b.id)
                );
                return {
                  ...existing,
                  readings: nextReadings,
                  updatedAt: now,
                };
              }
            );
            if (!updated) throw new Error(`Metric not found: ${metricId}`);
            return jsonTextResult({ ok: true, metric: updated });
          }

          if (args.action === 'set_tasks') {
            const nextTasks: BotMetricOpportunityTask[] = (args.opportunityPlan ?? []).map(
              (task) => ({
                title: task.title.trim(),
                estimatedImpact: task.estimatedImpact?.trim() ?? '',
                estimatedCostUsd: task.estimatedCostUsd ?? 0,
                status: task.status,
                ...(task.ticketId?.trim() ? { ticketId: task.ticketId.trim() } : {}),
              })
            );
            const updated = await upsertBotMetricInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              metricId,
              (existing) =>
                existing ? { ...existing, opportunityPlan: nextTasks, updatedAt: now } : null
            );
            if (!updated) throw new Error(`Metric not found: ${metricId}`);
            return jsonTextResult({ ok: true, metric: updated });
          }

          if (args.action === 'set_info') {
            const info = args.info?.trim() ?? '';
            const updated = await upsertBotMetricInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              metricId,
              (existing) => {
                if (!existing) return null;
                const next = { ...existing, updatedAt: now };
                if (info) return { ...next, info };
                const { info: _removed, ...rest } = next;
                return rest;
              }
            );
            if (!updated) throw new Error(`Metric not found: ${metricId}`);
            return jsonTextResult({ ok: true, metric: updated });
          }

          if (args.action === 'complete') {
            const updated = await upsertBotMetricInRepo(
              context.daemon.manager.repo,
              context.workspaceId,
              botId,
              metricId,
              (existing) => (existing ? { ...existing, status: 'completed', updatedAt: now } : null)
            );
            if (!updated) throw new Error(`Metric not found: ${metricId}`);
            return jsonTextResult({ ok: true, metric: updated });
          }

          throw new Error(`Unsupported action: ${String(args.action)}`);
        } catch (error) {
          return mcpErrorResult(error);
        }
      }
    );
  }

  if (isToolAllowed(BOT_REPORT_BLOCKER_TOOL_NAME)) {
    registerSessionTool(
      BOT_REPORT_BLOCKER_TOOL_NAME,
      {
        title: 'Report Operational Blocker',
        summary:
          'Report an operational or environment blocker into the Bot timeline and blocker log.',
        description:
          'Record an operational or environment blocker that impedes Bot or worker execution (NEVER for bugs in user code or expected access limits). Reporting does not end the turn or notify the human in real time — for hard_blocked issues, also message the user. Consolidate friction-level reports at the end of a session. Ready to call directly without lody_help.',
        inputSchema: BotReportBlockerInputSchema,
      },
      async (args) => {
        try {
          const context = await resolveBotToolContext({
            requireBotSession: true,
            allowBotChild: true,
            toolName: BOT_REPORT_BLOCKER_TOOL_NAME,
          });
          const botId = (context.callerBot?.id ??
            readSessionBotId(context.meta) ??
            context.meta.openedByBotId?.trim()) as BotId | undefined;
          if (!botId) {
            throw new Error('report_blocker requires a Bot or Bot-child session');
          }
          const category = normalizeBotBlockerCategory(args.category);
          if (!category) throw new Error(`Invalid blocker category: ${args.category}`);
          const headline = args.headline.trim().replace(/[\r\n]+/g, ' ');
          if (!headline) throw new Error('A one-line headline is required');

          const impact = args.impact ?? 'soft_blocked';
          const severity = args.severity ?? 'medium';
          const tags = normalizeBotBlockerTags(args.tags);
          const notifyUser = shouldNotifyUserForBlocker(category, impact);
          const vmFailure = tags.includes('vm-failure') || tags.includes('runtime-failure');
          const now = getServerNow();
          const blockerId = `blk_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

          const blocker: BotBlockerDoc = {
            v: BOT_BLOCKER_VERSION,
            id: blockerId,
            botId,
            sourceSessionId: context.sessionId,
            headline,
            category,
            impact,
            severity,
            ...(args.details?.trim() ? { details: args.details.trim() } : {}),
            ...(args.recommendedAction?.trim()
              ? { recommendedAction: args.recommendedAction.trim() }
              : {}),
            tags,
            notifyUser,
            vmFailure,
            createdAt: now,
          };

          await appendBotBlockerInRepo(
            context.daemon.manager.repo,
            context.workspaceId,
            botId,
            blocker
          );

          await emitBotSystemNotice({
            daemon: context.daemon,
            sessionId: context.sessionId,
            meta: context.meta,
            turnId: `bot_report_blocker:${blockerId}`,
            name: 'bot_report_blocker',
            metaPayload: {
              blockerId,
              headline: blocker.headline,
              category: blocker.category,
              impact: blocker.impact,
              severity: blocker.severity,
              ...(blocker.details ? { details: blocker.details } : {}),
              ...(blocker.recommendedAction
                ? { recommendedAction: blocker.recommendedAction }
                : {}),
              tags: [...blocker.tags],
              notifyUser: blocker.notifyUser,
              vmFailure: blocker.vmFailure,
              createdAt: now,
            },
            now,
          });

          return jsonTextResult({
            ok: true,
            blocker,
            note:
              impact === 'hard_blocked'
                ? 'Blocker recorded. Reporting alone does not notify the user in real time — send a message if you need human intervention to proceed.'
                : 'Blocker recorded.',
          });
        } catch (error) {
          return mcpErrorResult(error);
        }
      }
    );
  }

  if (isToolAllowed(BOT_SKILLS_TOOL_NAME)) {
    registerSessionTool(
      BOT_SKILLS_TOOL_NAME,
      {
        title: 'Bot Skills Search & Invoke',
        summary:
          'Two-stage discovery (metadata only) and activation (SKILL.md body) of bundled, global, and project skills.',
        description:
          'Two-stage skill discovery and activation: use action="search" or action="list" to inspect skill metadata (names and descriptions only), then call action="invoke" with an exact skill name to load its SKILL.md instructions. Ready to call directly without lody_help.',
        inputSchema: BotSkillsToolInputSchema,
      },
      async (args) => {
        try {
          const context = await resolveBotToolContext({
            requireBotSession: true,
            allowBotChild: true,
            toolName: BOT_SKILLS_TOOL_NAME,
          });
          const now = getServerNow();

          if (args.action === 'list') {
            const result = await listBotSkills({
              sessionId: context.sessionId,
              source: args.source,
              projectPath: args.path,
            });
            await emitBotSystemNotice({
              daemon: context.daemon,
              sessionId: context.sessionId,
              meta: context.meta,
              turnId: `bot_skills_listed:${now}:${randomUUID().slice(0, 8)}`,
              name: 'bot_skills_listed',
              metaPayload: {
                count: result.skills.length,
                source: args.source ?? 'all',
                createdAt: now,
              },
              now,
            });
            return jsonTextResult({ ok: true, ...result });
          }

          if (args.action === 'search') {
            const query = args.query?.trim();
            if (!query) throw new Error('query is required for action="search"');
            const result = await searchBotSkills({
              sessionId: context.sessionId,
              query,
              projectPath: args.path,
              source: args.source,
              keywordsMode: args.keywordsMode,
              limit: args.limit,
            });
            await emitBotSystemNotice({
              daemon: context.daemon,
              sessionId: context.sessionId,
              meta: context.meta,
              turnId: `bot_skill_searched:${now}:${randomUUID().slice(0, 8)}`,
              name: 'bot_skill_searched',
              metaPayload: {
                query,
                resultsCount: result.matches.length,
                createdAt: now,
              },
              now,
            });
            return jsonTextResult({ ok: true, query, ...result });
          }

          if (args.action === 'invoke') {
            const skill = args.skill?.trim();
            if (!skill) throw new Error('skill is required for action="invoke"');
            const result = await invokeBotSkill({
              sessionId: context.sessionId,
              skill,
              projectPath: args.path,
            });
            await emitBotSystemNotice({
              daemon: context.daemon,
              sessionId: context.sessionId,
              meta: context.meta,
              turnId: `bot_skill_activated:${now}:${randomUUID().slice(0, 8)}`,
              name: 'bot_skill_activated',
              metaPayload: {
                skillName: result.activeSkill.name,
                source: result.activeSkill.source,
                ...(result.activeSkill.path ? { skillPath: result.activeSkill.path } : {}),
                createdAt: now,
              },
              now,
            });
            return jsonTextResult({ ok: true, ...result });
          }

          throw new Error(`Unsupported action: ${String(args.action)}`);
        } catch (error) {
          return mcpErrorResult(error);
        }
      }
    );
  }
}
