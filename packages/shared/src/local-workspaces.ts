import { z } from 'zod';

/** Local daemon control for workspaces that live on this machine. Rust engine only. */
export const LOCAL_WORKSPACE_CONTROL_PATH = '/local-workspace-control';

export type LocalWorkspaceControlRequest =
  | { type: 'list' }
  | { type: 'create'; directory: string; name: string }
  | { type: 'open'; directory: string }
  | { type: 'close'; workspaceId: string }
  | { type: 'move'; workspaceId: string; targetWorkspaceId: string };

export const LocalWorkspaceControlResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
export type LocalWorkspaceControlResponse = z.infer<typeof LocalWorkspaceControlResponseSchema>;

const LocalWorkspaceMoveSchema = z.object({
  targetWorkspaceId: z.string(),
  state: z.enum(['copying', 'moved']),
  /** Why the last attempt failed; the next one starts on its own. */
  error: z.string().optional(),
  uploaded: z.number(),
});

export const LocalWorkspaceSchema = z.object({
  workspaceId: z.string(),
  name: z.string(),
  /** `null` for the workspace Lody keeps in its own data directory. */
  directory: z.string().nullish(),
  state: z.enum(['open', 'missing', 'in-use', 'error']),
  move: LocalWorkspaceMoveSchema.optional(),
});
export type LocalWorkspace = z.infer<typeof LocalWorkspaceSchema>;

export const LocalWorkspaceListingSchema = z.object({
  /** The identity all local workspaces belong to, whoever is signed in. */
  ownerUserId: z.string().nullable(),
  workspaces: z.array(LocalWorkspaceSchema),
});
export type LocalWorkspaceListing = z.infer<typeof LocalWorkspaceListingSchema>;
