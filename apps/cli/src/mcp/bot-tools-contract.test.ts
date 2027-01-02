import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isToolAllowedForBotExposure } from '@/bot/bot-tools-policy';
import type { BotToolsExposure } from './lody-mcp-http-protocol';
import { BotManageToolInputSchema } from './bot-manage';
import {
  BotReactInputSchema,
  BotSendMessageInputSchema,
  BotSetStatusInputSchema,
  BotTriggerToolInputSchema,
} from './bot-tools';

const fixturePath = path.resolve(__dirname, '__fixtures__/bot-mcp-tool-samples.json');
const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as {
  batch1ToolNames: string[];
  exposureMatrix: Array<{
    exposure: BotToolsExposure;
    allowed: string[];
    denied: string[];
  }>;
  toolInputSamples: Record<
    string,
    Array<{ name: string; valid: boolean; input: Record<string, unknown> }>
  >;
};

const SCHEMAS = {
  lody_bot_send_message: BotSendMessageInputSchema,
  lody_bot_set_status: BotSetStatusInputSchema,
  lody_bot_react: BotReactInputSchema,
  lody_bot_manage: BotManageToolInputSchema,
  lody_bot_trigger: BotTriggerToolInputSchema,
} as const;

describe('Shared TS/Rust Bot MCP tool contract fixtures', () => {
  it('matches the authoritative exposure matrix', () => {
    for (const row of fixture.exposureMatrix) {
      for (const tool of row.allowed) {
        expect(
          isToolAllowedForBotExposure(row.exposure, tool),
          `${row.exposure} should allow ${tool}`
        ).toBe(true);
      }
      for (const tool of row.denied) {
        expect(
          isToolAllowedForBotExposure(row.exposure, tool),
          `${row.exposure} should deny ${tool}`
        ).toBe(false);
      }
    }
  });

  it('validates every shared Batch 1 tool input sample consistently', () => {
    for (const toolName of fixture.batch1ToolNames) {
      const schema = SCHEMAS[toolName as keyof typeof SCHEMAS];
      expect(schema, `missing schema for ${toolName}`).toBeDefined();
      const cases = fixture.toolInputSamples[toolName] ?? [];
      expect(cases.length, `expected samples for ${toolName}`).toBeGreaterThan(0);
      for (const sample of cases) {
        const res = schema.safeParse(sample.input);
        expect(
          res.success,
          `${toolName}/${sample.name} expected valid=${sample.valid}, got ${res.success}`
        ).toBe(sample.valid);
      }
    }
  });
});
