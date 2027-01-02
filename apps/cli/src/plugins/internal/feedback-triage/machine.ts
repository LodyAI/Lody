import { defineTool } from '@lody/plugin-sdk';
import { defineMachinePlugin } from '@lody/plugin-sdk/machine';
import {
  FEEDBACK_TRIAGE_DESCRIPTORS,
  FEEDBACK_TRIAGE_TOOL_IDS,
  TriageListCardsToolInputSchema,
  TriageListCardsToolOutputSchema,
  TriageUpdateCardToolInputSchema,
  TriageUpdateCardToolOutputSchema,
  TriageUpsertCardInputSchema,
  TriageUpsertCardOutputSchema,
} from '@lody/shared/plugins/feedback-triage';
import { FeedbackTriageStore } from './store';

/**
 * Machine half of the `feedback-triage` extension: owns one generation-scoped
 * SQLite store (`ctx.dataDir/triage.sqlite`) and exposes `lody-plugin-tools`
 * MCP tools (`upsert_card`, `list_cards`, `update_card`).
 */

export const upsertCardToolDescriptor = defineTool(FEEDBACK_TRIAGE_TOOL_IDS.upsertCard, {
  title: 'Create or update a feedback triage card',
  description:
    'Insert an analyzed triage card into the Feedback Triage deck. Deduplicates by canonical sourceKey derived from (sourceKind, sourceId, repo): github_issue -> github:issue:<repo>#<num>, github_pr -> github:pr:<repo>#<num>, lody_feedback (user feedback from any channel) -> lody:feedback:<id>. When overwrite is omitted/false, returns existing card with deduplicated=true.',
  input: TriageUpsertCardInputSchema,
  output: TriageUpsertCardOutputSchema,
});

export const listCardsToolDescriptor = defineTool(FEEDBACK_TRIAGE_TOOL_IDS.listCards, {
  title: 'List existing feedback triage cards',
  description:
    'Return existing triage card summaries and the complete list of stored sourceKeys so callers can deduplicate before creating new cards.',
  input: TriageListCardsToolInputSchema,
  output: TriageListCardsToolOutputSchema,
});

export const updateCardToolDescriptor = defineTool(FEEDBACK_TRIAGE_TOOL_IDS.updateCard, {
  title: 'Update an existing feedback triage card',
  description:
    'Update the status (pending, skipped, archived), assignee, analysis fields, or append a note to an existing triage card identified by sourceKey.',
  input: TriageUpdateCardToolInputSchema,
  output: TriageUpdateCardToolOutputSchema,
});

export const feedbackTriageMachine = defineMachinePlugin((machine) => {
  let boundDir: string | undefined;
  let store: FeedbackTriageStore | undefined;

  const storeFor = (dataDir: string): FeedbackTriageStore => {
    if (!store) {
      boundDir = dataDir;
      store = new FeedbackTriageStore(dataDir);
    } else if (boundDir !== dataDir) {
      throw new Error(`Unexpected dataDir change for feedback-triage: ${dataDir}`);
    }
    return store;
  };

  machine.query(FEEDBACK_TRIAGE_DESCRIPTORS.getDeck, (ctx, input) =>
    storeFor(ctx.dataDir).getDeck(input)
  );

  machine.query(FEEDBACK_TRIAGE_DESCRIPTORS.getSettings, (ctx) =>
    storeFor(ctx.dataDir).getSettings()
  );

  machine.mutation(FEEDBACK_TRIAGE_DESCRIPTORS.saveSettings, (ctx, input) => {
    const saved = storeFor(ctx.dataDir).saveSettings(input);
    ctx.invalidate(FEEDBACK_TRIAGE_DESCRIPTORS.getDeck);
    ctx.invalidate(FEEDBACK_TRIAGE_DESCRIPTORS.getSettings);
    return saved;
  });

  machine.mutation(FEEDBACK_TRIAGE_DESCRIPTORS.applyCardAction, (ctx, input) => {
    const card = storeFor(ctx.dataDir).applyAction(input);
    ctx.invalidate(FEEDBACK_TRIAGE_DESCRIPTORS.getDeck);
    return { card };
  });

  machine.mutation(FEEDBACK_TRIAGE_DESCRIPTORS.deleteCard, (ctx, input) => {
    const deleted = storeFor(ctx.dataDir).deleteCard(input.sourceKey);
    if (deleted) ctx.invalidate(FEEDBACK_TRIAGE_DESCRIPTORS.getDeck);
    return { deleted };
  });

  machine.tool(upsertCardToolDescriptor, (ctx, input) => {
    const result = storeFor(ctx.dataDir).upsertCard(input, {
      createdBySessionId: ctx.session.sessionId,
    });
    if (!result.deduplicated) ctx.invalidate(FEEDBACK_TRIAGE_DESCRIPTORS.getDeck);
    return result;
  });

  machine.tool(listCardsToolDescriptor, (ctx, input) =>
    storeFor(ctx.dataDir).listCardsForTool(input)
  );

  machine.tool(updateCardToolDescriptor, (ctx, input) => {
    const result = storeFor(ctx.dataDir).updateCardForTool(input, {
      sessionId: ctx.session.sessionId,
    });
    if (result.updated) ctx.invalidate(FEEDBACK_TRIAGE_DESCRIPTORS.getDeck);
    return result;
  });

  // `plugin-registry.ts` owns `ctx.dataDir` removal on `purgeData: true`;
  // cleanup only closes handles so non-purge remove preserves stored cards
  // and failed closes stay retryable by PluginHost.
  return () => {
    if (!store) return;
    store.close();
    store = undefined;
    boundDir = undefined;
  };
});

export const FEEDBACK_TRIAGE_SKILL_MARKDOWN = `# Feedback Triage Card Tools

When \`feedback-triage\` is enabled on this machine, the \`lody-plugin-tools\` MCP server exposes:

- \`plugin__feedback-triage__list_cards\`: returns all stored \`sourceKeys\` (unfiltered) and card summaries currently in the deck.
- \`plugin__feedback-triage__upsert_card\`: inserts an analyzed card deduplicated by \`(sourceKind, sourceId, repo)\`.
  - \`sourceKind\`: \`github_issue\` | \`github_pr\` | \`lody_feedback\` (user feedback from any channel) | \`custom\`
  - \`sourceId\`: issue/PR number (e.g. \`5565\`) or feedback ID
  - \`title\`, \`summary\`, \`background\` (Markdown), \`nextSteps\` (Markdown), plus optional \`repo\`, \`url\`, \`author\`, \`labels\`, \`priority\` (\`p0\`–\`p3\`), \`sourceCreatedAt\` (ISO timestamp), \`suggestedAction\` (\`left\` | \`right\` | \`skip\`), \`suggestedReason\`, \`rawExcerpt\`.
- \`plugin__feedback-triage__update_card\`: updates \`status\` (\`pending\` | \`skipped\` | \`archived\`), \`assigneeUserId\`/\`assigneeName\`, \`note\`, or analysis fields by \`sourceKey\`.
`;
