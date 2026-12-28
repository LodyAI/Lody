import fs from 'node:fs';
import { z } from 'zod';

// Not `.strict()`: the run file is read across CLI/daemon version boundaries
// during upgrade windows (S6), so a newer daemon adding a forward-compatible
// field must still validate for an older reader. Only require the fields we read.
export const LocalDaemonRunFileSchema = z.object({
  pid: z.number().int().positive(),
  socketPath: z.string().min(1),
  controlSocketPath: z.string().min(1),
  version: z.string().min(1),
  startedAt: z.string().min(1),
  token: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  dataPlaneSocketPath: z.string().min(1).optional(),
  terminalSocketPath: z.string().min(1).optional(),
});

export type LocalDaemonRunFile = z.infer<typeof LocalDaemonRunFileSchema>;

export function tryReadLocalDaemonRunFile(
  runFilePath: string | undefined
): LocalDaemonRunFile | null {
  if (!runFilePath) {
    return null;
  }
  let raw: string;
  try {
    raw = fs.readFileSync(runFilePath, 'utf8');
  } catch {
    return null;
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = LocalDaemonRunFileSchema.safeParse(decoded);
  return parsed.success ? parsed.data : null;
}
