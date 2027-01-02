import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { defineMutation, defineQuery, defineTool } from '@lody/plugin-sdk';
import { defineMachinePlugin } from '@lody/plugin-sdk/machine';
import {
  FEEDBACK_TRIAGE_DESCRIPTOR_IDS,
  FEEDBACK_TRIAGE_TOOL_IDS,
  TriageApplyActionInputSchema,
  TriageApplyActionOutputSchema,
  TriageDeleteCardInputSchema,
  TriageDeleteCardOutputSchema,
  TriageEmptyInputSchema,
  TriageGetDeckInputSchema,
  TriageGetDeckOutputSchema,
  TriageListCardsToolInputSchema,
  TriageListCardsToolOutputSchema,
  TriageSettingsSchema,
  TriageUpdateCardToolInputSchema,
  TriageUpdateCardToolOutputSchema,
  TriageUpsertCardInputSchema,
  TriageUpsertCardOutputSchema,
} from '@lody/shared/plugins/feedback-triage';
import { FeedbackTriageStore } from './store';

/**
 * Machine half of the `feedback-triage` extension: owns the local SQLite deck
 * store (`ctx.dataDir/triage.sqlite`) and injects `lody-plugin-tools` MCP tools
 * (`upsert_card`, `list_cards`, `update_card`) so Agents can generate deduplicated
 * analysis cards directly into the review deck.
 */

const getDeckDescriptor = defineQuery('machine', FEEDBACK_TRIAGE_DESCRIPTOR_IDS.getDeck, {
  input: TriageGetDeckInputSchema,
  output: TriageGetDeckOutputSchema,
});

const getSettingsDescriptor = defineQuery('machine', FEEDBACK_TRIAGE_DESCRIPTOR_IDS.getSettings, {
  input: TriageEmptyInputSchema,
  output: TriageSettingsSchema,
});

const saveSettingsDescriptor = defineMutation(
  'machine',
  FEEDBACK_TRIAGE_DESCRIPTOR_IDS.saveSettings,
  {
    input: TriageSettingsSchema,
    output: TriageSettingsSchema,
  }
);

const upsertCardMutationDescriptor = defineMutation(
  'machine',
  FEEDBACK_TRIAGE_DESCRIPTOR_IDS.upsertCard,
  {
    input: TriageUpsertCardInputSchema,
    output: TriageUpsertCardOutputSchema,
  }
);

const applyCardActionDescriptor = defineMutation(
  'machine',
  FEEDBACK_TRIAGE_DESCRIPTOR_IDS.applyCardAction,
  {
    input: TriageApplyActionInputSchema,
    output: TriageApplyActionOutputSchema,
  }
);

const deleteCardDescriptor = defineMutation('machine', FEEDBACK_TRIAGE_DESCRIPTOR_IDS.deleteCard, {
  input: TriageDeleteCardInputSchema,
  output: TriageDeleteCardOutputSchema,
});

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
    'Update the status, assignee, analysis fields, or append a note to an existing triage card identified by sourceKey.',
  input: TriageUpdateCardToolInputSchema,
  output: TriageUpdateCardToolOutputSchema,
});

export const feedbackTriageMachine = defineMachinePlugin((machine) => {
  const stores = new Map<string, FeedbackTriageStore>();
  const storeFor = (dataDir: string): FeedbackTriageStore => {
    let store = stores.get(dataDir);
    if (!store) {
      store = new FeedbackTriageStore(dataDir);
      stores.set(dataDir, store);
    }
    return store;
  };

  machine.query(getDeckDescriptor, (ctx, input) => storeFor(ctx.dataDir).getDeck(input));

  machine.query(getSettingsDescriptor, (ctx) => storeFor(ctx.dataDir).getSettings());

  machine.mutation(saveSettingsDescriptor, (ctx, input) => {
    const saved = storeFor(ctx.dataDir).saveSettings(input);
    ctx.invalidate(getDeckDescriptor);
    ctx.invalidate(getSettingsDescriptor);
    return saved;
  });

  machine.mutation(upsertCardMutationDescriptor, (ctx, input) => {
    const result = storeFor(ctx.dataDir).upsertCard(input);
    ctx.invalidate(getDeckDescriptor);
    return result;
  });

  machine.mutation(applyCardActionDescriptor, (ctx, input) => {
    const card = storeFor(ctx.dataDir).applyAction(input);
    ctx.invalidate(getDeckDescriptor);
    return { card };
  });

  machine.mutation(deleteCardDescriptor, (ctx, input) => {
    const deleted = storeFor(ctx.dataDir).deleteCard(input.sourceKey);
    if (deleted) ctx.invalidate(getDeckDescriptor);
    return { deleted };
  });

  machine.tool(upsertCardToolDescriptor, (ctx, input) => {
    const result = storeFor(ctx.dataDir).upsertCard(input, {
      createdBySessionId: ctx.session.sessionId,
    });
    if (!result.deduplicated) ctx.invalidate(getDeckDescriptor);
    return result;
  });

  machine.tool(listCardsToolDescriptor, (ctx, input) =>
    storeFor(ctx.dataDir).listCardsForTool(input)
  );

  machine.tool(updateCardToolDescriptor, (ctx, input) => {
    const result = storeFor(ctx.dataDir).updateCardForTool(input, {
      sessionId: ctx.session.sessionId,
    });
    if (result.updated) ctx.invalidate(getDeckDescriptor);
    return result;
  });

  machine.onUninstall(async (ctx) => {
    const store = stores.get(ctx.dataDir);
    if (store) {
      store.close();
      stores.delete(ctx.dataDir);
    }
    await Promise.all([
      rm(join(ctx.dataDir, 'triage.sqlite'), { force: true }),
      rm(join(ctx.dataDir, 'triage.sqlite-wal'), { force: true }),
      rm(join(ctx.dataDir, 'triage.sqlite-shm'), { force: true }),
    ]);
  });

  return () => {
    for (const store of stores.values()) store.close();
    stores.clear();
  };
});

export const FEEDBACK_TRIAGE_SKILL_MARKDOWN = `# Feedback Triage Card Tools

When \`feedback-triage\` is enabled on this machine, the \`lody-plugin-tools\` MCP server exposes:

- \`plugin__feedback-triage__list_cards\`: returns \`sourceKeys\` and card summaries currently in the deck.
- \`plugin__feedback-triage__upsert_card\`: inserts an analyzed card deduplicated by \`(sourceKind, sourceId, repo)\`.
  - \`sourceKind\`: \`github_issue\` | \`github_pr\` | \`lody_feedback\` (user feedback from any channel) | \`custom\`
  - \`sourceId\`: issue/PR number (e.g. \`5565\`) or feedback ID
  - \`title\`, \`summary\`, \`background\` (Markdown), \`nextSteps\` (Markdown), plus optional \`repo\`, \`url\`, \`author\`, \`labels\`, \`priority\` (\`p0\`–\`p3\`), \`sourceCreatedAt\` (ISO timestamp), \`suggestedAction\` (\`left\` | \`right\` | \`skip\`), \`suggestedReason\`, \`rawExcerpt\`.
- \`plugin__feedback-triage__update_card\`: updates \`status\`, \`assigneeUserId\`, \`note\`, or analysis fields by \`sourceKey\`.
`;
