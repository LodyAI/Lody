import { z } from 'zod';
import { AnyRpcSecretEnvelopeSchema } from './rpc-secret';

const id = z.string().min(1).max(200);

export const IosSimulatorDeviceControlSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('button'),
      button: z.enum([
        'home',
        'app-switcher',
        'lock',
        'volume-up',
        'volume-down',
        'action',
        'software-keyboard',
      ]),
    })
    .strict(),
  z.object({ kind: z.literal('rotate'), direction: z.enum(['left', 'right']) }).strict(),
  z.object({ kind: z.literal('shake') }).strict(),
  z.object({ kind: z.literal('text'), text: z.string().min(1).max(16000) }).strict(),
  z.object({ kind: z.literal('appearance'), appearance: z.enum(['light', 'dark']) }).strict(),
  z
    .object({
      kind: z.literal('open-url'),
      url: z
        .string()
        .min(1)
        .max(8192)
        .refine((value) => {
          if (/[\x00-\x20\x7f]/.test(value)) return false;
          try {
            return !['javascript:', 'vbscript:', 'data:', 'file:', 'blob:', 'about:'].includes(
              new URL(value).protocol
            );
          } catch {
            return false;
          }
        }),
    })
    .strict(),
]);
export type IosSimulatorDeviceControl = z.infer<typeof IosSimulatorDeviceControlSchema>;
export type IosSimulatorDeviceControlResult = {
  success: boolean;
  rotation?: 0 | 90 | 180 | 270;
  error?: 'unavailable' | 'unsupported' | 'failed' | 'busy';
};

export const IosSimulatorUdidSchema = z.string().uuid();
export const IosSimulatorCommandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z.object({ action: z.literal('exterior'), udid: IosSimulatorUdidSchema }).strict(),
  z.object({ action: z.literal('start'), udid: IosSimulatorUdidSchema }).strict(),
  z.object({ action: z.literal('status'), operationId: id.optional() }).strict(),
  z
    .object({
      action: z.literal('stop'),
      operationId: id,
      shutdownDevice: z.boolean().optional(),
    })
    .strict(),
]);
export const IosSimulatorRequestSchema = z
  .object({ sessionId: id, requestedByUserId: id, command: IosSimulatorCommandSchema })
  .strict();

export const IosSimulatorDeviceSchema = z
  .object({
    udid: IosSimulatorUdidSchema,
    name: z.string(),
    runtime: z.string(),
    deviceType: z.string(),
    state: z.string(),
    available: z.boolean(),
    unavailableReason: z.string().optional(),
    occupancy: z.enum(['available', 'this-session', 'other-session']),
  })
  .strict();

export const IosSimulatorPreviewSchema = z
  .object({
    operationId: id,
    udid: IosSimulatorUdidSchema,
    phase: z.enum(['preparing', 'booting', 'connecting', 'ready', 'closed', 'failed']),
    transport: z.enum(['local', 'remote']),
    viewerUrl: z.string().url().optional(),
    message: z.string().optional(),
  })
  .strict();

const ExteriorSize = z.number().finite().positive().max(16384);
const ExteriorPos = z.number().finite().min(0).max(16384);
export const IosSimulatorExteriorSchema = z
  .object({
    width: ExteriorSize,
    height: ExteriorSize,
    screen: z
      .object({
        x: ExteriorPos,
        y: ExteriorPos,
        width: ExteriorSize,
        height: ExteriorSize,
        radius: ExteriorPos,
      })
      .strict(),
    buttons: z
      .array(
        z
          .object({
            button: z.enum(['home', 'lock', 'volume-up', 'volume-down', 'action']),
            x: ExteriorPos,
            y: ExteriorPos,
            width: ExteriorSize,
            height: ExteriorSize,
          })
          .strict()
      )
      .max(16),
  })
  .strict()
  .refine((v) => {
    const inside = (r: { x: number; y: number; width: number; height: number }) =>
      r.x + r.width <= v.width && r.y + r.height <= v.height;
    return (
      inside(v.screen) &&
      v.buttons.every(inside) &&
      v.screen.radius <= Math.min(v.screen.width, v.screen.height) / 2
    );
  });
export type IosSimulatorExterior = z.infer<typeof IosSimulatorExteriorSchema>;
export const IOS_SIMULATOR_BEZEL_MAX_BYTES = 4 * 1024 * 1024;

export function isIosSimulatorBezelPng(bytes: Uint8Array, geometry: IosSimulatorExterior): boolean {
  if (bytes.byteLength < 24 || bytes.byteLength > IOS_SIMULATOR_BEZEL_MAX_BYTES) return false;
  if (![137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => bytes[i] === b)) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return (
    view.getUint32(12) === 0x49484452 &&
    view.getUint32(16) === geometry.width &&
    view.getUint32(20) === geometry.height &&
    geometry.width * geometry.height <= 16 * 1024 * 1024
  );
}

export const IosSimulatorExteriorAssetSchema = z
  .object({
    geometry: IosSimulatorExteriorSchema,
    pngBase64: z
      .string()
      .min(32)
      .max(350_000)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  })
  .strict();
export type IosSimulatorExteriorAsset = z.infer<typeof IosSimulatorExteriorAssetSchema>;

export const IosSimulatorResponseSchema = z
  .object({
    type: z.literal('ios-simulator/control_response'),
    sessionId: id,
    success: z.boolean(),
    devices: z.array(IosSimulatorDeviceSchema).optional(),
    exterior: IosSimulatorExteriorAssetSchema.optional(),
    preview: IosSimulatorPreviewSchema.optional(),
    error: z
      .enum(['unsupported', 'environment', 'occupied', 'unavailable', 'denied', 'failed'])
      .optional(),
    message: z.string().optional(),
  })
  .strict();

export const IosSimulatorRemoteResponseSchema = IosSimulatorResponseSchema.extend({
  preview: IosSimulatorPreviewSchema.omit({ viewerUrl: true })
    .extend({ viewerUrlEnvelope: AnyRpcSecretEnvelopeSchema.optional() })
    .strict()
    .refine((p) => p.phase !== 'ready' || p.viewerUrlEnvelope !== undefined)
    .optional(),
}).strict();

export type IosSimulatorCommand = z.infer<typeof IosSimulatorCommandSchema>;
export type IosSimulatorRequest = z.infer<typeof IosSimulatorRequestSchema>;
export type IosSimulatorDevice = z.infer<typeof IosSimulatorDeviceSchema>;
export type IosSimulatorPreview = z.infer<typeof IosSimulatorPreviewSchema>;
export type IosSimulatorResponse = z.infer<typeof IosSimulatorResponseSchema>;
export type IosSimulatorRemoteResponse = z.infer<typeof IosSimulatorRemoteResponseSchema>;
