import { z } from 'zod';

const scheduleInstant = z
  .string()
  .datetime({ offset: true })
  .transform((value) => new Date(value).toISOString());

export const ScheduleTriggerSchema = z.discriminatedUnion('kind', [
  /** Never planned by the clock; only "Run now" creates a run. */
  z.object({ kind: z.literal('manual') }).strict(),
  z.object({ kind: z.literal('once'), at: scheduleInstant }).strict(),
  z
    .object({
      kind: z.literal('interval'),
      everyMs: z.number().int().min(60_000),
      anchorAt: scheduleInstant,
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
