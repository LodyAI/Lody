import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { AndroidEmulatorCommand, IosSimulatorCommand } from '@lody/shared';
import {
  registerSimulatorPreviewTool,
  simulatorPreviewPlatforms,
  SIMULATOR_PREVIEW_TOOL_NAME,
  type SimulatorPreviewPlatform,
} from './simulator-preview-tool';
import { createToolHelpServer } from './tool-help';

const udid = '5519CB11-71C9-46D9-AEFF-73C96F1104E0';
const base = { type: 'ios-simulator/control_response', sessionId: 's', success: true };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => void (await Promise.all(cleanup.splice(0).map((c) => c()))));

async function fixture(
  ios: (c: IosSimulatorCommand) => Promise<unknown>,
  android: (c: AndroidEmulatorCommand) => Promise<unknown> = async () => {
    throw Error('unexpected');
  },
  platforms: [SimulatorPreviewPlatform, ...SimulatorPreviewPlatform[]] = ['ios', 'android']
) {
  const server = new McpServer({ name: 't', version: '1' });
  const client = new Client({ name: 't', version: '1' });
  registerSimulatorPreviewTool(createToolHelpServer(server), { ios, android }, platforms);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  cleanup.push(() => Promise.all([client.close(), server.close()]).then(() => {}));
  return {
    client,
    call: (args: Record<string, unknown>, platform: SimulatorPreviewPlatform = 'ios') =>
      client.callTool({ name: SIMULATOR_PREVIEW_TOOL_NAME, arguments: { platform, ...args } }),
  };
}

describe('Simulator Preview MCP tool', () => {
  it('validates commands, strips capabilities/secrets, preserves domain errors, and gates iOS to macOS', async () => {
    const cmds: IosSimulatorCommand[] = [];
    const { client, call } = await fixture(async (c) => (cmds.push(c), base));
    const tool = (await client.listTools()).tools.find(
      (t) => t.name === SIMULATOR_PREVIEW_TOOL_NAME
    );
    expect(tool?.title).toBe('Simulator Preview');
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual([
      'action',
      'id',
      'operationId',
      'platform',
      'udid',
    ]);
    const valid = [
      { action: 'list' },
      { action: 'start', udid },
      { action: 'status' },
      { action: 'stop', operationId: 'op' },
    ];
    for (const cmd of valid) expect((await call(cmd)).isError).not.toBe(true);
    for (const bad of [
      { action: 'start' },
      { action: 'stop' },
      { action: 'list', udid },
      { action: 'start', udid: '../../bad' },
      { action: 'list', requestedByUserId: 'owner' },
      { action: 'list', sessionId: 'other' },
      { action: 'start', id: 'Pixel_A' },
    ])
      expect((await call(bad)).isError).toBe(true);
    expect(cmds).toEqual(valid);

    const devices = [
      {
        udid,
        name: 'Phone',
        runtime: 'iOS 26',
        deviceType: 'iPhone',
        state: 'Booted',
        available: true,
        occupancy: 'this-session',
      },
    ];
    const ok = await fixture(async () => ({
      ...base,
      devices,
      message: 'secret top',
      preview: {
        operationId: 'op',
        udid,
        phase: 'ready',
        transport: 'remote',
        viewerUrl: 'https://v.test/?t=secret',
        message: 'secret',
      },
    }));
    const r = await ok.call({ action: 'status' });
    expect(JSON.stringify(r)).not.toMatch(/secret|viewerUrl/);
    expect(JSON.parse((r.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      devices,
      preview: { operationId: 'op', udid, phase: 'ready' },
    });

    const denied = await fixture(async () => ({
      ...base,
      success: false,
      error: 'denied',
      message: 'secret',
    }));
    const rd = await denied.call({ action: 'list' });
    expect(rd.isError).toBe(true);
    expect(JSON.stringify(rd)).toContain('denied');
    expect(JSON.stringify(rd)).not.toContain('secret');

    const broken = await fixture(async () => {
      throw Error('https://v.test/?t=secret');
    });
    const rb = await broken.call({ action: 'status' });
    expect(rb.isError).toBe(true);
    expect(JSON.stringify(rb)).not.toContain('secret');

    expect([
      simulatorPreviewPlatforms('darwin'),
      simulatorPreviewPlatforms('linux'),
      simulatorPreviewPlatforms('win32'),
    ]).toEqual([['ios', 'android'], ['android'], ['android']]);
    const iosCalls: IosSimulatorCommand[] = [];
    const andr = await fixture(
      async (c) => (iosCalls.push(c), base),
      async (cmd) => ({
        type: 'android-emulator/control_response',
        sessionId: 's',
        success: true,
        preview: {
          operationId: 'op',
          id: cmd.action === 'start' ? cmd.id : 'Pixel_A',
          phase: 'ready',
          transport: 'local',
          viewerUrl: 'http://127.0.0.1:1/?t=secret',
        },
      }),
      ['android']
    );
    const aTool = (await andr.client.listTools()).tools.find(
      (t) => t.name === SIMULATOR_PREVIEW_TOOL_NAME
    );
    expect(aTool?.inputSchema.properties?.platform).toEqual({ type: 'string', enum: ['android'] });
    expect(aTool?.description).not.toContain('iOS');
    expect((await andr.call({ action: 'list' }, 'ios')).isError).toBe(true);
    expect(iosCalls).toEqual([]);
    const res = await andr.call({ action: 'start', id: 'Pixel_A' }, 'android');
    expect(res.isError).not.toBe(true);
    expect(JSON.stringify(res)).toContain('Pixel_A');
    expect(JSON.stringify(res)).not.toMatch(/secret|viewerUrl/);
    expect((await andr.call({ action: 'start', id: '../../escape' }, 'android')).isError).toBe(
      true
    );
    expect((await andr.call({ action: 'start', udid }, 'android')).isError).toBe(true);
  });
});
