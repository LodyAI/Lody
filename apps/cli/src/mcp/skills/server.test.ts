import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { automationCommandSchema } from '@lody/shared/automations';
import { evaluateAutomationProgram as evaluate } from '../../automations/programs/codemode';
import { registerAutomationTools } from '../automation-tools';
import { skillEntrySchema } from './catalog';
import { LODY_SKILL_INSTRUCTIONS, registerLodySkills } from './server';

const evaluateAutomationProgram = (
  program: string,
  context: import('@lody/shared/automations').AutomationProgramContext,
  read: (
    input: import('@lody/shared/automations').AutomationReadRequest
  ) => Promise<import('@lody/shared/automations').AutomationReadResponse>
) => Effect.runPromise(evaluate(program, context, (input) => Effect.tryPromise(() => read(input))));

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

async function fixture() {
  const server = new McpServer(
    { name: 'lody', version: 'test' },
    {
      instructions: LODY_SKILL_INSTRUCTIONS,
    }
  );
  registerLodySkills(server);
  const registrations: string[] = [];
  registerAutomationTools(server, async (command) => {
    if (command.type !== 'register') throw new Error('Expected registration');
    registrations.push(command.program);
    return { id: 'wait-1', sessionId: 'session', state: 'waiting' };
  });
  const client = new Client({ name: 'skill-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  cleanup.push(() => Promise.all([client.close(), server.close()]));
  return { client, registrations };
}

const listingSchema = z.object({
  resultType: z.literal('complete').optional(),
  ttlMs: z.number(),
  cacheScope: z.literal('public'),
  skills: z.array(skillEntrySchema),
});

function textContent(value: unknown): string {
  return z
    .object({ content: z.array(z.object({ type: z.literal('text'), text: z.string() })) })
    .parse(value)
    .content.map((block) => block.text)
    .join('\n');
}

async function readText(client: Client, uri: string): Promise<string> {
  const result = await client.readResource({ uri });
  return z.object({ text: z.string() }).parse(result.contents[0]).text;
}

const EXTERNAL_LINK_SCHEMES = new Set(['http:', 'https:', 'lody:']);

async function collectRelativeFiles(rootDir: string, prefix = ''): Promise<string[]> {
  const entries = await readdir(path.join(rootDir, prefix), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await collectRelativeFiles(rootDir, rel)));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files.sort();
}

describe('Lody Skills MCP server contract', () => {
  it('discovers complete manifests without loading bodies and serves the exact advertised bytes', async () => {
    const { client } = await fixture();
    expect(client.getServerCapabilities()?.extensions?.['io.modelcontextprotocol/skills']).toEqual(
      {}
    );
    expect(client.getServerCapabilities()?.resources).toBeDefined();
    expect(client.getInstructions()).toContain('skill://lody/SKILL.md');
    const listed = await client.request({ method: 'skills/list', params: {} }, listingSchema);
    expect(listed.skills.map((skill) => skill.uri)).toEqual([
      'skill://lody-automations/SKILL.md',
      'skill://lody-connectors/SKILL.md',
      'skill://genui/SKILL.md',
      'skill://lody/SKILL.md',
    ]);
    const resourceUris = new Set((await client.listResources()).resources.map((file) => file.uri));
    for (const rawEntry of listed.skills) {
      const entry = skillEntrySchema.parse(rawEntry);
      const fetched = await client.request(
        { method: 'skills/get', params: { uri: entry.uri } },
        z.object({ skill: skillEntrySchema })
      );
      expect(fetched.skill).toEqual(entry);
      for (const file of entry.resources) {
        expect(resourceUris.has(file.uri)).toBe(true);
        const result = await client.readResource({ uri: file.uri });
        const content = z.object({ uri: z.string(), text: z.string() }).parse(result.contents[0]);
        expect(content.uri).toBe(file.uri);
        expect(Buffer.byteLength(content.text)).toBe(file.size);
        expect(`sha256:${createHash('sha256').update(content.text).digest('hex')}`).toBe(
          file.digest
        );
        if (file.uri.endsWith('.md')) {
          for (const link of content.text.matchAll(/\]\(([^)]+)\)/g)) {
            const rawTarget = z.string().parse(link[1]);
            const resolved = new URL(rawTarget, file.uri);
            if (EXTERNAL_LINK_SCHEMES.has(resolved.protocol)) continue;
            expect(resolved.protocol, `Unexpected link scheme in ${file.uri}: ${rawTarget}`).toBe(
              'skill:'
            );
            resolved.hash = '';
            const target = resolved.href;
            expect(resourceUris.has(target), `Unreachable skill link: ${target}`).toBe(true);
            expect((await client.readResource({ uri: target })).contents.length).toBeGreaterThan(0);
          }
        }
      }
    }
    const connectorsEntry = listed.skills.find(
      (skill) => skill.frontmatter.name === 'lody-connectors'
    );
    expect(connectorsEntry?.resources.map((file) => file.uri)).toEqual(
      expect.arrayContaining([
        'skill://lody-connectors/SKILL.md',
        'skill://lody-connectors/references/catalog.json',
        'skill://lody-connectors/references/discord/skill.md',
        'skill://lody-connectors/references/feishu/skill.md',
        'skill://lody-connectors/references/github/skill.md',
      ])
    );
    const connectorsCatalog = JSON.parse(
      await readText(client, 'skill://lody-connectors/references/catalog.json')
    ) as { connectors: Array<{ pluginId: string; steps: Array<{ id: string }> }> };
    expect(
      connectorsCatalog.connectors.find((item) => item.pluginId === 'discord')?.steps.map((s) => s.id)
    ).toEqual(['portal', 'invite', 'policy']);
    expect(
      connectorsCatalog.connectors.find((item) => item.pluginId === 'feishu')?.steps.map((s) => s.id)
    ).toEqual(['portal', 'pairing', 'policy']);
    expect(
      connectorsCatalog.connectors.find((item) => item.pluginId === 'github')?.steps.map((s) => s.id)
    ).toEqual(['auth', 'trigger']);

    const lodyEntry = listed.skills.find((skill) => skill.frontmatter.name === 'lody');
    expect(lodyEntry?.resources.map((file) => file.uri)).toEqual([
      'skill://lody/SKILL.md',
      'skill://lody/references/agents-roles-and-mcp.md',
      'skill://lody/references/best-practices.md',
      'skill://lody/references/mental-model.md',
      'skill://lody/references/orchestration-schedules-and-team.md',
      'skill://lody/references/sessions-ui-and-collab.md',
      'skill://lody/references/source-and-troubleshooting.md',
    ]);
  });

  it('keeps the bundled lody skill in sync with the skills submodule when checked out', async () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
    const submoduleLodyDir = path.join(repoRoot, 'skills/skills/lody');
    if (!existsSync(path.join(submoduleLodyDir, 'SKILL.md'))) return;

    const { client } = await fixture();
    const { skill } = await client.request(
      { method: 'skills/get', params: { uri: 'skill://lody/SKILL.md' } },
      z.object({ skill: skillEntrySchema })
    );
    const submoduleFiles = await collectRelativeFiles(submoduleLodyDir);
    const bundledFiles = skill.resources
      .map((file) => file.uri.replace(/^skill:\/\/lody\//, ''))
      .sort();
    expect(bundledFiles).toEqual(submoduleFiles);

    for (const rel of submoduleFiles) {
      const expected = await readFile(path.join(submoduleLodyDir, rel), 'utf8');
      const actual = await readText(client, `skill://lody/${rel}`);
      expect(actual, `Bundled lody skill drifted from skills/skills/lody/${rel}`).toBe(expected);
    }
  });

  it('registers the resource-served example through MCP and evaluates its condition', async () => {
    const { client, registrations } = await fixture();
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['lody_automation']);
    const { skills } = await client.request({ method: 'skills/list', params: {} }, listingSchema);
    const entry = skills[0];
    if (!entry) throw new Error('Missing Automation skill');
    const guide = await readText(client, entry.uri);
    const example = /```json\n([\s\S]*?)\n```/.exec(guide)?.[1];
    if (!example) throw new Error('Missing registration example');
    const args = z.object({ command: automationCommandSchema }).parse(JSON.parse(example));
    for (const block of guide.matchAll(/```json\n([\s\S]*?)\n```/g))
      z.object({ command: automationCommandSchema }).parse(JSON.parse(z.string().parse(block[1])));
    const registered = await client.callTool({ name: 'lody_automation', arguments: args });
    expect(JSON.parse(textContent(registered))).toEqual({
      id: 'wait-1',
      sessionId: 'session',
      state: 'waiting',
    });
    const program = z.string().parse(registrations[0]);

    const context = { sessionId: 'session', workspaceId: 'workspace', now: 100 };
    for (const value of ['unknown', 'no', 'yes']) {
      const result = await evaluateAutomationProgram(program, context, async (input) => {
        expect(input).toEqual({ resource: 'session.group', parameters: {} });
        return { observedAt: 100, value: { value, reason: 'synthetic' } };
      });
      if (value === 'yes')
        expect(result).toEqual({
          resumeText: 'Related work is complete. Continue summarizing the results.',
        });
      else expect(result).toBe(false);
    }
  });

  it('runs the served CI example against unavailable, passing and failing source observations', async () => {
    const { client } = await fixture();
    const program = await readText(client, 'skill://lody-automations/examples/wait-for-ci.js');

    const context = { sessionId: 'session', workspaceId: 'workspace', now: 100 };
    const failed = { runId: 123, status: 'completed', conclusion: 'failure' };
    const observations: import('@lody/shared/automations').AutomationReadResponse['value'][] = [
      { status: 'unknown', reason: 'no_linked_pull_request' },
      { status: 'observed', pullRequests: [{ runs: [{ ...failed, conclusion: 'success' }] }] },
      { status: 'observed', pullRequests: [{ runs: [failed] }] },
    ];
    const results = [];
    for (const value of observations)
      results.push(
        await evaluateAutomationProgram(program, context, async () => ({
          observedAt: 100,
          value,
        }))
      );
    expect(results).toEqual([
      false,
      false,
      {
        resumeText: 'CI failed. Inspect these runs and continue fixing the current task.',
        payload: [failed],
      },
    ]);
  });

  it('rejects unknown skill identities, cursors and file escapes', async () => {
    const { client } = await fixture();
    for (const uri of [
      'skill://missing/SKILL.md',
      'file:///etc/passwd',
      'skill://lody-automations/../../AGENTS.md',
      'skill://lody-automations/%2e%2e/AGENTS.md',
      'skill://lody/../../AGENTS.md',
    ]) {
      await expect(
        client.request({ method: 'skills/get', params: { uri } }, z.object({}))
      ).rejects.toMatchObject({ code: -32602 });
      await expect(client.readResource({ uri })).rejects.toBeDefined();
    }
    await expect(
      client.request({ method: 'skills/list', params: { cursor: 'unknown' } }, listingSchema)
    ).rejects.toMatchObject({ code: -32602 });
  });
});
