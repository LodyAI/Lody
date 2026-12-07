import { z } from 'zod';
import {
  AndroidAvdNameSchema,
  AndroidEmulatorCommandSchema,
  AndroidEmulatorResponseSchema,
  IosSimulatorCommandSchema,
  IosSimulatorResponseSchema,
  IosSimulatorUdidSchema,
  type AndroidEmulatorCommand,
  type IosSimulatorCommand,
} from '@lody/shared';
import type { LodyToolServer } from './tool-help';

export const SIMULATOR_PREVIEW_TOOL_NAME = 'lody_simulator_preview';
export type SimulatorPreviewPlatform = 'ios' | 'android';
export const simulatorPreviewPlatforms = (
  host: NodeJS.Platform = process.platform
): [SimulatorPreviewPlatform, ...SimulatorPreviewPlatform[]] =>
  host === 'darwin' ? ['ios', 'android'] : ['android'];

const CFG = {
  ios: {
    panel: 'iOS Simulator',
    cmd: IosSimulatorCommandSchema,
    res: IosSimulatorResponseSchema,
    err: 'Unable to control iOS Simulator. Check the current session’s Mac, active turn, Xcode and Lody version, then retry.',
  },
  android: {
    panel: 'Android Emulator',
    cmd: AndroidEmulatorCommandSchema,
    res: AndroidEmulatorResponseSchema,
    err: 'Unable to control Android Emulator. Check the current session’s machine, active turn, Android SDK and Lody version, then retry.',
  },
} as const;

export function registerSimulatorPreviewTool(
  server: LodyToolServer,
  requests: {
    ios: (c: IosSimulatorCommand) => Promise<unknown>;
    android: (c: AndroidEmulatorCommand) => Promise<unknown>;
  },
  platforms: [SimulatorPreviewPlatform, ...SimulatorPreviewPlatform[]] = simulatorPreviewPlatforms()
) {
  const inputSchema = z
    .strictObject({
      platform: z.enum(platforms),
      action: z.enum(['list', 'start', 'status', 'stop']),
      udid: IosSimulatorUdidSchema.optional().describe('iOS start: a UDID returned by list.'),
      id: AndroidAvdNameSchema.optional().describe('Android start: an AVD name returned by list.'),
      operationId: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe('Required for stop; optional for status. Returned by start or status.'),
    })
    .superRefine(({ platform, ...cmd }, ctx) => {
      const p = CFG[platform].cmd.safeParse(cmd);
      if (!p.success)
        for (const i of p.error.issues)
          ctx.addIssue({ code: 'custom', path: i.path, message: i.message });
    });
  const devices = platforms.map((p) => CFG[p].panel).join(' or ');
  const hasIos = platforms.includes('ios');
  const description = [
    `Preview a native ${hasIos ? 'iOS or Android' : 'Android'} app in an ${devices} inside Lody’s dedicated simulator panel. Use this tool when developing, debugging, or demonstrating a native app and the user needs to see or interact with the simulator. Supports listing simulators, starting a preview, checking status, and stopping a preview on the current session’s machine. Listing does not boot a device. Starting boots the selected simulator if needed; preparation is asynchronous and the stream connects when the user opens the matching simulator panel. Each simulator can be controlled by only one session; occupied devices cannot be taken over. Stopping the preview leaves the simulator running. This tool does not build or install apps. For web pages or web apps, use lody_report_preview_candidate.`,
    hasIos
      ? 'platform=ios selects a device by udid and needs this macOS machine’s Xcode; platform=android selects an AVD by id.'
      : 'platform=android selects an AVD by id. iOS Simulators are unavailable because this machine is not macOS.',
  ].join('\n\n');
  server.registerTool(
    SIMULATOR_PREVIEW_TOOL_NAME,
    {
      summary: `Preview ${devices} devices in Lody: list/start/status/stop, without building or installing apps.`,
      title: 'Simulator Preview',
      description,
      inputSchema,
    },
    async ({ platform, ...args }) => {
      const cfg = CFG[platform];
      const out = (text: string, isError: boolean) => ({
        content: [{ type: 'text' as const, text }],
        ...(isError ? { isError: true } : {}),
      });
      try {
        const raw = await (platform === 'ios'
          ? requests.ios(args as IosSimulatorCommand)
          : requests.android(args as AndroidEmulatorCommand));
        const r = cfg.res.parse(raw);
        const p = r.preview;
        const preview =
          p &&
          ('udid' in p
            ? { operationId: p.operationId, udid: p.udid, phase: p.phase }
            : { operationId: p.operationId, id: p.id, phase: p.phase });
        const note = `Open the ${cfg.panel} panel in this session to view the device, or use Refresh in its device picker if it is already open. Start is asynchronous; use status to check progress. Stop requires the exact operationId and never shuts down the device.`;
        return out(
          JSON.stringify({ success: r.success, devices: r.devices, preview, error: r.error, note }),
          !r.success
        );
      } catch {
        return out(cfg.err, true);
      }
    }
  );
}
