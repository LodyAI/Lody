import { z } from 'zod';

/**
 * Contract between the `instabox` extension's two halves: the machine side (which
 * owns the API key and talks to InstaBox) and the client side (which draws the
 * Settings page and the status bar). Both build their descriptors from these ids,
 * so a rename has to happen here once.
 *
 * InstaBox calls a sandbox a "machine"; this contract keeps Lody's word
 * `sandbox` for it so nothing is confused with a Lody machine.
 */
export const INSTABOX_PLUGIN_ID = 'instabox';

export const INSTABOX_DESCRIPTOR_IDS = {
  templates: 'templates',
  status: 'status',
  provision: 'provision',
  ensureAwake: 'ensureAwake',
  adopt: 'adopt',
  installDaemon: 'installDaemon',
  sleep: 'sleep',
  destroy: 'destroy',
} as const;

export const InstaboxSandboxStateSchema = z.enum([
  'creating',
  'starting',
  'running',
  'stopping',
  'stopped',
  'suspending',
  'suspended',
  'resuming',
  'deleting',
  'deleted',
  'error',
]);
export type InstaboxSandboxState = z.infer<typeof InstaboxSandboxStateSchema>;

export const InstaboxTemplateSchema = z.object({
  id: z.string().min(1),
  version: z.string().optional(),
  description: z.string().optional(),
  default: z.boolean().optional(),
  creatable: z.boolean().optional(),
  hidden: z.boolean().optional(),
  vcpus: z.number().int().optional(),
  memMib: z.number().int().optional(),
});
export type InstaboxTemplate = z.infer<typeof InstaboxTemplateSchema>;

export const InstaboxTemplatesResultSchema = z.object({
  configured: z.boolean(),
  configuredTemplateId: z.string().optional(),
  templates: z.array(InstaboxTemplateSchema),
});
export type InstaboxTemplatesResult = z.infer<typeof InstaboxTemplatesResultSchema>;

export const InstaboxSandboxSchema = z.object({
  sandboxId: z.string().min(1),
  name: z.string().optional(),
  state: InstaboxSandboxStateSchema,
  ready: z.boolean().optional(),
  processesPreserved: z.boolean().optional(),
  autoSuspendSeconds: z.number().int().nullable().optional(),
  deleteAt: z.string().nullable().optional(),
});
export type InstaboxSandbox = z.infer<typeof InstaboxSandboxSchema>;

export const InstaboxStatusResultSchema = z.object({
  configured: z.boolean(),
  sandbox: InstaboxSandboxSchema.nullable(),
});
export type InstaboxStatusResult = z.infer<typeof InstaboxStatusResultSchema>;

export const InstaboxProvisionInputSchema = z.object({
  templateId: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  autoSuspendSeconds: z.number().int().min(300).max(1800).optional(),
  deleteAfterHours: z.number().int().min(1).max(24).optional(),
  /** Ephemeral one-time pairing credential issued for this boot; never stored in config. */
  registrationToken: z.string().min(1).optional(),
});
export type InstaboxProvisionInput = z.infer<typeof InstaboxProvisionInputSchema>;

export const InstaboxInstallDaemonInputSchema = z.object({
  /** Ephemeral one-time pairing credential issued for this install; never stored in config. */
  registrationToken: z.string().min(1).optional(),
  /** Only wait for / read an already-launched bootstrap without starting a new install. */
  attachOnly: z.boolean().optional(),
});
export type InstaboxInstallDaemonInput = z.infer<typeof InstaboxInstallDaemonInputSchema>;

/**
 * Claiming a sandbox that already exists keeps whatever the box already has
 * installed. Exactly one identifier names it: the id from the dashboard, or the
 * sandbox name, which is also its hostname and the Lody machine name.
 */
export const InstaboxAdoptInputSchema = z
  .object({
    sandboxId: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
  })
  .refine((input) => Boolean(input.sandboxId) !== Boolean(input.name), {
    message: 'Name either a sandbox id or a sandbox name',
  });
export type InstaboxAdoptInput = z.infer<typeof InstaboxAdoptInputSchema>;

/** Tail of the bootstrap command's output, for the Settings page to show. */
export const InstaboxInstallResultSchema = z.object({
  exitCode: z.number().int().nullable(),
  output: z.string(),
});
export type InstaboxInstallResult = z.infer<typeof InstaboxInstallResultSchema>;

export const InstaboxEmptyInputSchema = z.object({});

export const InstaboxAwakeResultSchema = z.object({
  sandbox: InstaboxSandboxSchema,
  /**
   * True when the wake had to start the Lody daemon again: a paused sandbox whose
   * programs could not be brought back boots fresh (`processesPreserved` false),
   * and a stopped one always ends its programs.
   */
  daemonRestarted: z.boolean(),
});
export type InstaboxAwakeResult = z.infer<typeof InstaboxAwakeResultSchema>;
