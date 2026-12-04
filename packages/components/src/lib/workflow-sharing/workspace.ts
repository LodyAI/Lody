import { z } from 'zod';
import {
  getServerNow,
  normalizeAgentRole,
  serializeAgentRoleRow,
  isSensitiveAgentRoleConfigOptionKey,
  deleteWorkspaceAgentRoleFromFlock,
  workspaceFlockKeys,
  getWorkspaceFlockDocId,
  readWorkspaceFlockRowsFromFlock,
  listWorkspaceAgentRoles,
  canManageAgentRole,
  validateScheduleTrigger,
  ScheduleDefinitionSchema,
  normalizeAgentRoleRunConfig,
  type AgentRole,
  type AgentRoleId,
} from '@lody/shared';
import {
  ScheduleRepository,
  ScheduleChangedError,
  type ScheduleDraft,
} from '@lody/shared/schedule-repository';
import type { PromptShortcutRuntime } from '@lody/shared/prompt-shortcuts';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import { uploadWorkspaceCatalog } from '@/lib/workspace-catalog-write';
import { canonical, digest, type Recipe, type Resource } from './portable';

const rowSchema = z.object({
  path: z.string(),
  id: z.string(),
  kind: z.enum(['role', 'prompt', 'schedule']),
  baseline: z.string().optional(),
  rolePath: z.string().optional(),
  state: z.enum(['pending', 'created', 'removed', 'preserved']),
});
const receiptSchema = z.object({
  id: z.string(),
  title: z.string(),
  source: z.string(),
  fingerprint: z.string(),
  machineId: z.string(),
  agentConfigId: z.string(),
  timeZone: z.string(),
  applyRecommendations: z.boolean().default(false),
  rows: z.array(rowSchema),
});
export type Receipt = z.infer<typeof receiptSchema>;
export type Bindings = {
  machineId: string;
  agentConfigId: string;
  timeZone: string;
  applyRecommendations?: boolean;
};
export class WorkflowSharing {
  private readonly key: string;
  private readonly schedules: ScheduleRepository;
  constructor(
    private readonly runtime: WorkspaceRuntime,
    private readonly userId: string,
    private readonly shortcuts: PromptShortcutRuntime,
    private readonly isCurrent: () => boolean = () => true,
    private readonly agentName: (id: string) => string | undefined = () => undefined
  ) {
    this.key = `lody:workflow-sharing:${encodeURIComponent(runtime.workspaceId)}:${encodeURIComponent(userId)}`;
    this.schedules = new ScheduleRepository(runtime.repo, runtime.workspaceId, {
      protectedContent: runtime.contentMode === 'e2ee',
      signDeclaration: runtime.signScheduleDeclaration,
    });
  }
  private assertCurrent() {
    if (!this.isCurrent()) throw Error('Workspace or account changed; operation stopped');
  }
  list(): Receipt[] {
    return z.array(receiptSchema).parse(JSON.parse(localStorage.getItem(this.key) ?? '[]'));
  }
  private save(receipt: Receipt) {
    this.assertCurrent();
    const rows = this.list().filter((r) => r.id !== receipt.id);
    rows.push(receipt);
    localStorage.setItem(this.key, JSON.stringify(rows));
  }
  private async roles() {
    const handle = await this.runtime.repo.openFlockDoc(
      getWorkspaceFlockDocId(this.runtime.workspaceId)
    );
    return listWorkspaceAgentRoles(readWorkspaceFlockRowsFromFlock(handle.flock));
  }
  private async read(row: Receipt['rows'][number]): Promise<unknown | undefined> {
    if (row.kind === 'role') return (await this.roles()).find((r) => r.id === row.id);
    if (row.kind === 'prompt') {
      const entry = this.shortcuts.getSnapshot().entries.find((r) => r.id === row.id);
      return entry ? this.shortcuts.read(entry) : undefined;
    }
    if (
      row.state !== 'pending' &&
      !(await this.schedules.list()).some((entry) => entry.scheduleId === row.id)
    )
      return undefined;
    return this.runtime.withScheduleStore(
      row.id,
      async () => {
        const doc = await this.schedules.read(row.id);
        return doc ? { definition: doc.definition, prompt: doc.prompt } : undefined;
      },
      { create: row.state === 'pending' }
    );
  }
  async install(recipe: Recipe, binding: Bindings): Promise<Receipt> {
    return navigator.locks.request(this.key, async () => {
      this.assertCurrent();
      for (const r of recipe.resources) {
        if (
          'recommended' in r.definition &&
          Object.keys(r.definition.recommended?.runConfig?.configOptionValues ?? {}).some(
            isSensitiveAgentRoleConfigOptionKey
          )
        )
          throw Error('Recipe recommendations cannot contain credential options');
      }
      for (const r of recipe.resources)
        if (r.definition.kind === 'schedule')
          validateScheduleTrigger(
            r.definition.trigger.kind === 'cron'
              ? {
                  ...r.definition.trigger,
                  timeZone: r.definition.trigger.timeZone ?? binding.timeZone,
                }
              : { ...r.definition.trigger, anchorAt: new Date().toISOString() }
          );
      let receipt = this.list().find(
        (r) =>
          r.fingerprint === recipe.fingerprint &&
          r.machineId === binding.machineId &&
          r.agentConfigId === binding.agentConfigId &&
          r.timeZone === binding.timeZone &&
          r.applyRecommendations === Boolean(binding.applyRecommendations)
      );
      for (const resource of recipe.resources) {
        const definition = resource.definition;
        if (definition.kind !== 'prompt') continue;
        const prior = receipt?.rows.find(
          (row) => row.path === resource.path && row.state !== 'removed'
        );
        if (
          this.shortcuts
            .getSnapshot()
            .entries.some((entry) => entry.slug === definition.slug && entry.id !== prior?.id)
        )
          throw Error('Prompt slug already exists; existing resources are not overwritten');
      }
      if (!receipt) {
        receipt = {
          id: crypto.randomUUID(),
          title: recipe.title,
          source: recipe.source,
          fingerprint: recipe.fingerprint,
          ...binding,
          applyRecommendations: Boolean(binding.applyRecommendations),
          rows: recipe.resources.map((r) => ({
            path: r.path,
            kind: r.definition.kind,
            id: crypto.randomUUID(),
            rolePath: r.rolePath,
            state: 'pending',
          })),
        };
        this.save(receipt);
      }
      for (const row of [...receipt.rows].sort(
        (a, b) => Number(a.kind === 'schedule') - Number(b.kind === 'schedule')
      )) {
        if (row.state === 'removed') {
          row.id = crypto.randomUUID();
          row.state = 'pending';
          delete row.baseline;
          this.save(receipt);
        }
        if (row.state !== 'pending') continue;
        const existing = await this.read(row);
        this.assertCurrent();
        if (existing) {
          row.state =
            row.baseline && (await digest(existing)) === row.baseline ? 'created' : 'preserved';
          if (row.state === 'created' && row.kind === 'schedule') {
            const value = existing as {
              definition: import('@lody/shared').ScheduleDefinition;
              prompt: string;
            };
            const {
              title,
              machineId,
              trigger,
              agent,
              project,
              destination,
              misfirePolicy,
              overlapPolicy,
              retryPolicy,
            } = value.definition;
            await this.runtime.withScheduleStore(
              row.id,
              () =>
                this.schedules.save({
                  scheduleId: row.id,
                  actorId: this.userId,
                  now: value.definition.createdAt,
                  activationId: row.id,
                  activityId: row.id,
                  create: true,
                  initialEnabled: false,
                  assertCurrent: () => this.assertCurrent(),
                  draft: {
                    title,
                    machineId,
                    trigger,
                    agent,
                    project,
                    destination,
                    misfirePolicy,
                    overlapPolicy,
                    retryPolicy,
                    prompt: value.prompt,
                  },
                }),
              { create: true }
            );
          }
          this.save(receipt);
          continue;
        }
        const resource = recipe.resources.find((r) => r.path === row.path);
        if (!resource) throw Error('Missing recipe resource');
        const now = getServerNow();
        let created: unknown;
        if (resource.definition.kind === 'role') {
          const role = normalizeAgentRole({
            v: 1,
            id: row.id,
            ownerUserId: this.userId,
            visibility: 'private',
            name: resource.definition.name,
            description: resource.definition.description,
            machineId: binding.machineId,
            agentConfigId: binding.agentConfigId,
            runConfig: binding.applyRecommendations
              ? normalizeAgentRoleRunConfig(resource.definition.recommended?.runConfig)
              : {},
            promptPrefix: resource.prompt,
            revision: 1,
            createdAt: now,
            updatedAt: now,
          });
          if (!role) throw Error('Invalid Role');
          row.baseline = await digest(role);
          this.save(receipt);
          this.assertCurrent();
          await this.runtime.writer.flockRowUpdate(
            getWorkspaceFlockDocId(this.runtime.workspaceId),
            workspaceFlockKeys.agentRole(role.id),
            (current) => {
              this.assertCurrent();
              if (current !== undefined) throw Error('Role already exists; preserved');
              return serializeAgentRoleRow(role);
            }
          );
          void uploadWorkspaceCatalog(this.runtime);
          created = role;
        } else if (resource.definition.kind === 'prompt') {
          const value = {
            v: 1,
            id: row.id,
            workspaceId: this.runtime.workspaceId,
            ownerUserId: this.userId,
            name: resource.definition.name,
            description: resource.definition.description,
            slug: resource.definition.slug,
            prompt: resource.prompt,
            mentions: [],
            scope: {},
            revision: crypto.randomUUID(),
            createdAt: now,
            updatedAt: now,
          } as const;
          row.baseline = await digest(value);
          this.save(receipt);
          this.assertCurrent();
          await this.shortcuts.save({
            base: null,
            bodyDocId: row.id,
            value: { ...value, mentions: [], scope: {} },
          });
          created = value;
        } else {
          const role = resource.rolePath
            ? recipe.resources.find((r) => r.path === resource.rolePath)
            : undefined;
          const draft: ScheduleDraft = {
            title: resource.definition.name,
            prompt: [role?.prompt, resource.prompt].filter(Boolean).join('\n\n'),
            machineId: binding.machineId,
            agent: {
              agentConfigId: binding.agentConfigId,
              ...(binding.applyRecommendations
                ? normalizeAgentRoleRunConfig(
                    (role?.definition.kind === 'role'
                      ? role.definition.recommended
                      : resource.definition.kind === 'schedule'
                        ? resource.definition.recommended
                        : undefined
                    )?.runConfig
                  )
                : {}),
            },
            trigger:
              resource.definition.kind === 'schedule' && resource.definition.trigger.kind === 'cron'
                ? {
                    ...resource.definition.trigger,
                    timeZone: resource.definition.trigger.timeZone ?? binding.timeZone,
                  }
                : {
                    kind: 'interval',
                    everyMs:
                      resource.definition.kind === 'schedule' &&
                      resource.definition.trigger.kind === 'interval'
                        ? resource.definition.trigger.everyMs
                        : 60000,
                    anchorAt: new Date(now).toISOString(),
                  },
            misfirePolicy: { kind: 'skip' },
            overlapPolicy: 'skip',
            retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86400000 },
          };
          const { prompt, ...fields } = draft;
          const expected = {
            prompt,
            definition: ScheduleDefinitionSchema.parse({
              ...fields,
              scheduleId: row.id,
              ownerId: this.userId,
              enabled: false,
              activationId: row.id,
              activeFrom: now,
              createdAt: now,
              updatedAt: now,
              createdBy: this.userId,
            }),
          };
          row.baseline = await digest(expected);
          this.save(receipt);
          const saved = await this.runtime.withScheduleStore(
            row.id,
            () =>
              this.schedules.save({
                scheduleId: row.id,
                actorId: this.userId,
                now,
                activationId: row.id,
                activityId: row.id,
                create: true,
                initialEnabled: false,
                assertCurrent: () => this.assertCurrent(),
                draft,
              }),
            { create: true }
          );
          created = { definition: saved.definition, prompt: saved.prompt };
        }
        row.baseline = await digest(created);
        row.state = 'created';
        this.save(receipt);
      }
      return receipt;
    });
  }
  async remove(id: string): Promise<void> {
    await navigator.locks.request(this.key, async () => {
      this.assertCurrent();
      const receipt = this.list().find((r) => r.id === id);
      if (!receipt) throw Error('Installation not found');
      for (const row of [...receipt.rows].sort(
        (a, b) => Number(b.kind === 'schedule') - Number(a.kind === 'schedule')
      )) {
        if (row.state !== 'created') continue;
        const current = await this.read(row);
        if (!current) row.state = 'removed';
        else if (
          (await digest(current)) !== row.baseline ||
          (row.kind === 'role' &&
            receipt.rows.some((r) => r.rolePath === row.path && r.state === 'preserved'))
        )
          row.state = 'preserved';
        else {
          if (row.kind === 'role') {
            const handle = await this.runtime.repo.openFlockDoc(
              getWorkspaceFlockDocId(this.runtime.workspaceId)
            );
            const removed = handle.flock.txn(() => {
              this.assertCurrent();
              const role = normalizeAgentRole(
                handle.flock.get(workspaceFlockKeys.agentRole(row.id as AgentRoleId))
              );
              if (
                !role ||
                !canManageAgentRole(role, this.userId) ||
                canonical(role) !== canonical(current)
              )
                return false;
              return deleteWorkspaceAgentRoleFromFlock(handle.flock, row.id as AgentRoleId);
            });
            if (!removed) {
              row.state = 'preserved';
              this.save(receipt);
              continue;
            }
            void uploadWorkspaceCatalog(this.runtime);
          } else if (row.kind === 'prompt') {
            const entry = this.shortcuts.getSnapshot().entries.find((r) => r.id === row.id);
            if (!entry || entry.ownerUserId !== this.userId)
              throw Error('Prompt is not owned by this account');
            if (entry.revision !== (current as { revision: string }).revision) {
              row.state = 'preserved';
              this.save(receipt);
              continue;
            }
            this.assertCurrent();
            await this.shortcuts.remove(entry);
          } else {
            try {
              await this.runtime.withScheduleStore(row.id, () =>
                this.schedules.delete(row.id, this.userId, getServerNow(), {
                  expected: current as Pick<
                    import('@lody/shared').ScheduleDocument,
                    'definition' | 'prompt'
                  >,
                  assertCurrent: () => this.assertCurrent(),
                })
              );
            } catch (error) {
              if (!(error instanceof ScheduleChangedError)) throw error;
              row.state = 'preserved';
              this.save(receipt);
              continue;
            }
          }
          row.state = 'removed';
        }
        this.save(receipt);
      }
    });
  }
  async export(id: string): Promise<Resource[]> {
    this.assertCurrent();
    const receipt = this.list().find((r) => r.id === id);
    if (!receipt) throw Error('Installation not found');
    const portableRunConfig = (value: unknown) => {
      const { modelId, modeId, configOptionValues } = normalizeAgentRoleRunConfig(value);
      return { modelId, modeId, configOptionValues };
    };
    const resources: Resource[] = [];
    for (const row of receipt.rows) {
      const current = await this.read(row);
      if (!current) continue;
      if (row.kind === 'role') {
        const role = current as AgentRole;
        resources.push({
          path: row.path,
          definition: {
            schemaVersion: 1,
            kind: 'role',
            ...(this.agentName(role.agentConfigId)
              ? {
                  recommended: {
                    agent: this.agentName(role.agentConfigId) ?? '',
                    runConfig: portableRunConfig(role.runConfig),
                  },
                }
              : {}),
            name: role.name,
            description: role.description,
            promptFile: 'prompt.md',
          },
          prompt: role.promptPrefix ?? '',
        });
      } else if (row.kind === 'prompt') {
        const value = current as import('@lody/shared/prompt-shortcuts').PromptShortcut;
        if (value.mentions.length)
          throw Error('Prompt mentions cannot be exported as plain text references');
        resources.push({
          path: row.path,
          definition: {
            schemaVersion: 1,
            kind: 'prompt',
            name: value.name,
            description: value.description,
            slug: value.slug,
            promptFile: 'prompt.md',
          },
          prompt: value.prompt,
        });
      } else {
        const value = current as {
          definition: import('@lody/shared').ScheduleDefinition;
          prompt: string;
        };
        const trigger = value.definition.trigger;
        if (trigger.kind !== 'cron' && trigger.kind !== 'interval')
          throw Error('Only recurring schedules can be exported in sharing v1');
        resources.push({
          path: row.path,
          definition: {
            schemaVersion: 1,
            kind: 'schedule',
            ...(this.agentName(value.definition.agent.agentConfigId)
              ? {
                  recommended: {
                    agent: this.agentName(value.definition.agent.agentConfigId) ?? '',
                    runConfig: portableRunConfig(value.definition.agent),
                  },
                }
              : {}),
            name: value.definition.title,
            promptFile: 'prompt.md',
            trigger:
              trigger.kind === 'cron' ? trigger : { kind: 'interval', everyMs: trigger.everyMs },
          },
          prompt: value.prompt,
        });
      }
    }
    this.assertCurrent();
    return resources;
  }
}
