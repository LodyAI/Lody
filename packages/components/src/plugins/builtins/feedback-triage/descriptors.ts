import { defineMutation, defineQuery, type MachineRef } from '@lody/plugin-sdk';
import {
  FEEDBACK_TRIAGE_DESCRIPTOR_IDS,
  FEEDBACK_TRIAGE_PLUGIN_ID,
  TriageApplyActionInputSchema,
  TriageApplyActionOutputSchema,
  TriageDeleteCardInputSchema,
  TriageDeleteCardOutputSchema,
  TriageEmptyInputSchema,
  TriageGetDeckInputSchema,
  TriageGetDeckOutputSchema,
  TriageSettingsSchema,
  TriageUpsertCardInputSchema,
  TriageUpsertCardOutputSchema,
} from '@lody/shared/plugins/feedback-triage';

export const getDeckDescriptor = defineQuery('machine', FEEDBACK_TRIAGE_DESCRIPTOR_IDS.getDeck, {
  input: TriageGetDeckInputSchema,
  output: TriageGetDeckOutputSchema,
});

export const getSettingsDescriptor = defineQuery(
  'machine',
  FEEDBACK_TRIAGE_DESCRIPTOR_IDS.getSettings,
  {
    input: TriageEmptyInputSchema,
    output: TriageSettingsSchema,
  }
);

export const saveSettingsDescriptor = defineMutation(
  'machine',
  FEEDBACK_TRIAGE_DESCRIPTOR_IDS.saveSettings,
  {
    input: TriageSettingsSchema,
    output: TriageSettingsSchema,
  }
);

export const upsertCardDescriptor = defineMutation(
  'machine',
  FEEDBACK_TRIAGE_DESCRIPTOR_IDS.upsertCard,
  {
    input: TriageUpsertCardInputSchema,
    output: TriageUpsertCardOutputSchema,
  }
);

export const applyCardActionDescriptor = defineMutation(
  'machine',
  FEEDBACK_TRIAGE_DESCRIPTOR_IDS.applyCardAction,
  {
    input: TriageApplyActionInputSchema,
    output: TriageApplyActionOutputSchema,
  }
);

export const deleteCardDescriptor = defineMutation(
  'machine',
  FEEDBACK_TRIAGE_DESCRIPTOR_IDS.deleteCard,
  {
    input: TriageDeleteCardInputSchema,
    output: TriageDeleteCardOutputSchema,
  }
);

export function triageMachineInstallations(
  items: ReadonlyArray<{
    pluginId: string;
    enabled: boolean;
    clientDigest?: string;
    machine?: MachineRef;
  }>
): { installed: Set<string>; enabled: Map<string, MachineRef> } {
  const installed = new Set<string>();
  const enabled = new Map<string, MachineRef>();
  for (const item of items) {
    if (
      item.pluginId !== FEEDBACK_TRIAGE_PLUGIN_ID ||
      !item.machine ||
      item.clientDigest?.startsWith('builtin:')
    ) {
      continue;
    }
    installed.add(item.machine.machineId);
    if (item.enabled) enabled.set(item.machine.machineId, item.machine);
  }
  return { installed, enabled };
}
