import { schema } from 'loro-mirror';

import type { ScheduleDefinition, ScheduleActivity } from './schedule-types';

export const scheduleDocSchema = schema({
  definition: schema.LoroMap({
    scheduleId: schema.String(),
    messageVersion: schema.Number({ required: false }),
    title: schema.String(),
    ownerId: schema.String(),
    machineId: schema.String(),
    enabled: schema.Boolean(),
    activationId: schema.String(),
    activeFrom: schema.Number(),
    trigger: schema.Any<ScheduleDefinition['trigger']>(),
    misfirePolicy: schema.Any<ScheduleDefinition['misfirePolicy']>(),
    overlapPolicy: schema.String<ScheduleDefinition['overlapPolicy']>(),
    agent: schema.Any<ScheduleDefinition['agent']>(),
    // Absent for chat-only schedules; `schema.Any` carries no value generic,
    // so the read path is what re-establishes the `ProjectRef` type.
    project: schema.Any({ required: false }),
    // Absent inherits defaults; `[]` explicitly disables external MCP servers.
    mcpServerIds: schema.Any({ required: false }),
    // Older documents predate destinations; the Zod default supplies one.
    destination: schema.Any({ required: false }),
    retryPolicy: schema.Any<ScheduleDefinition['retryPolicy']>(),
    createdAt: schema.Number(),
    updatedAt: schema.Number(),
    createdBy: schema.String(),
  }),
  prompt: schema.LoroText(),
  message: schema.LoroMap({ payload: schema.Any({ required: false }) }),
  timeline: schema.LoroList(
    schema.LoroMap({
      id: schema.String(),
      kind: schema.String<ScheduleActivity['kind']>(),
      actorId: schema.String(),
      requesterSessionId: schema.String({ required: false }),
      createdAt: schema.Number(),
    }),
    (item: { id: string }) => item.id
  ),
});
