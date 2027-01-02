import {
  getServerNow,
  normalizeAgentRole,
  serializeAgentRoleRow,
  isSensitiveAgentRoleConfigOptionKey,
  deleteWorkspaceAgentRoleFromFlock,
  workspaceFlockKeys,
  getWorkspaceFlockDocId,
  readWorkspaceAgentRolesFromFlock,
  canManageAgentRole,
  validateScheduleTrigger,
  ScheduleDefinitionSchema,
  normalizeAgentRoleRunConfig,
  type AgentRole,
  type AgentRoleId,
  type ScheduleDefinition,
} from '@lody/shared';
import {
  ScheduleRepository,
  ScheduleChangedError,
  type ScheduleDraft,
} from '@lody/shared/schedule-repository';
import type { PromptShortcut, PromptShortcutRuntime } from '@lody/shared/prompt-shortcuts';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import { uploadWorkspaceCatalog } from '@/lib/workspace-catalog-write';
import {
  canonical,
  classify,
  digest,
  migrateReceipt,
  promptContent,
  roleContent,
  rowContent,
  scheduleContent,
  type Decisions,
  type InspectedRow,
  type InstallPlan,
  type PlanRow,
  type Receipt,
  type ReceiptRow,
  type RowAction,
  type RowKind,
} from './model';
import type { Recipe, Resource } from './portable';

export type { InspectedRow, InstallPlan, PlanRow, Receipt, ReceiptRow, ResolvedRow } from './model';

/** Where a workflow is installed; the time zone and recommendation switch are settings. */
export type Bindings = {
  machineId: string;
  agentConfigId: string;
  timeZone: string;
  applyRecommendations?: boolean;
};

type Projection =
  | { kind: 'role'; content: unknown; role: AgentRole; previous: AgentRole | undefined }
  | {
      kind: 'prompt';
      content: unknown;
      value: PromptShortcut;
      previous: PromptShortcut | undefined;
    }
  | {
      kind: 'schedule';
      content: unknown;
      draft: ScheduleDraft;
      /** Deterministic per target, so a retried update replays instead of editing twice. */
      activityId: string;
      previous: { definition: ScheduleDefinition; prompt: string } | undefined;
    };

const LOCK = 'lody:workflow-sharing';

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
    this.key = `${LOCK}:${encodeURIComponent(runtime.workspaceId)}:${encodeURIComponent(userId)}`;
    this.schedules = new ScheduleRepository(runtime.repo, runtime.workspaceId, {
      protectedContent: runtime.contentMode === 'e2ee',
      signDeclaration: runtime.signScheduleDeclaration,
    });
  }

  private assertCurrent() {
    if (!this.isCurrent()) throw Error('Workspace or account changed; operation stopped');
  }

  list(): Receipt[] {
    const stored: unknown = JSON.parse(localStorage.getItem(this.key) ?? '[]');
    if (!Array.isArray(stored)) throw Error('Installation records are not readable');
    return stored.map((value) => migrateReceipt(value));
  }

  private save(receipt: Receipt) {
    this.assertCurrent();
    const rows = this.list().filter((row) => row.id !== receipt.id);
    rows.push(receipt);
    localStorage.setItem(this.key, JSON.stringify(rows));
  }

  private async roles() {
    const handle = await this.runtime.repo.openFlockDoc(
      getWorkspaceFlockDocId(this.runtime.workspaceId)
    );
    return readWorkspaceAgentRolesFromFlock(handle.flock);
  }

  private async readRow(row: ReceiptRow): Promise<unknown | undefined> {
    if (row.kind === 'role') return (await this.roles()).find((entry) => entry.id === row.id);
    if (row.kind === 'prompt') {
      const entry = this.shortcuts.getSnapshot().entries.find((value) => value.id === row.id);
      return entry ? await this.shortcuts.read(entry) : undefined;
    }
    if (
      row.state !== 'pending' &&
      !(await this.schedules.list()).some((entry) => entry.scheduleId === row.id)
    )
      return undefined;
    return this.runtime.withScheduleStore(
      row.id,
      async () => (await this.schedules.read(row.id)) ?? undefined,
      { create: row.state === 'pending' }
    );
  }

  private async digestOf(kind: RowKind, value: unknown): Promise<string> {
    return digest(rowContent(kind, value));
  }

  /**
   * The object this resource would become on this receipt, and the content hash
   * that decides whether it changed. Writes and comparisons share this one
   * projection, so "what an update would write" can never drift from "what an
   * install wrote".
   */
  private async project(args: {
    recipe: Recipe;
    resource: Resource;
    receipt: Receipt;
    id: string;
    slug?: string;
    current?: unknown;
    now: number;
  }): Promise<Projection> {
    const definition = args.resource.definition;
    if (definition.kind === 'role') {
      const previous = args.current as AgentRole | undefined;
      const role = normalizeAgentRole({
        v: 1,
        id: args.id,
        ownerUserId: previous?.ownerUserId ?? this.userId,
        visibility: previous?.visibility ?? 'private',
        name: definition.name,
        description: definition.description,
        machineId: args.receipt.machineId,
        agentConfigId: args.receipt.agentConfigId,
        runConfig: args.receipt.settings.applyRecommendations
          ? normalizeAgentRoleRunConfig(definition.recommended?.runConfig)
          : {},
        promptPrefix: args.resource.prompt,
        revision: previous ? previous.revision + 1 : 1,
        createdAt: previous?.createdAt ?? args.now,
        updatedAt: args.now,
      });
      if (!role) throw Error('Invalid Role');
      return { kind: 'role', content: roleContent(role), role, previous };
    }
    if (definition.kind === 'prompt') {
      const previous = args.current as PromptShortcut | undefined;
      const value = {
        v: 1,
        id: args.id,
        workspaceId: this.runtime.workspaceId,
        ownerUserId: previous?.ownerUserId ?? this.userId,
        name: definition.name,
        description: definition.description,
        slug: args.slug ?? definition.slug,
        prompt: args.resource.prompt,
        mentions: previous?.mentions ?? [],
        scope: previous?.scope ?? {},
        revision: crypto.randomUUID(),
        createdAt: previous?.createdAt ?? args.now,
        updatedAt: args.now,
      } as PromptShortcut;
      return { kind: 'prompt', content: promptContent(value), value, previous };
    }
    const previous = args.current as { definition: ScheduleDefinition; prompt: string } | undefined;
    const roleResource = args.resource.rolePath
      ? args.recipe.resources.find((entry) => entry.path === args.resource.rolePath)
      : undefined;
    const recommended =
      roleResource?.definition.kind === 'role'
        ? roleResource.definition.recommended
        : definition.recommended;
    const prompt = [roleResource?.prompt, args.resource.prompt].filter(Boolean).join('\n\n');
    const trigger =
      definition.trigger.kind === 'cron'
        ? {
            kind: 'cron' as const,
            expression: definition.trigger.expression,
            timeZone: definition.trigger.timeZone ?? args.receipt.settings.timeZone,
          }
        : {
            kind: 'interval' as const,
            everyMs: definition.trigger.everyMs,
            anchorAt:
              previous?.definition.trigger.kind === 'interval'
                ? previous.definition.trigger.anchorAt
                : new Date(args.now).toISOString(),
          };
    const draft: ScheduleDraft = {
      title: definition.name,
      prompt,
      machineId: args.receipt.machineId,
      agent: {
        agentConfigId: args.receipt.agentConfigId,
        ...(args.receipt.settings.applyRecommendations
          ? normalizeAgentRoleRunConfig(recommended?.runConfig)
          : {}),
      },
      trigger,
      misfirePolicy: { kind: 'skip' },
      overlapPolicy: 'skip',
      retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86400000 },
    };
    const { prompt: _prompt, ...fields } = draft;
    const definitionValue = ScheduleDefinitionSchema.parse({
      ...fields,
      scheduleId: args.id,
      ownerId: previous?.definition.ownerId ?? this.userId,
      enabled: previous?.definition.enabled ?? false,
      activationId: args.id,
      activeFrom: previous?.definition.activeFrom ?? args.now,
      createdAt: previous?.definition.createdAt ?? args.now,
      updatedAt: args.now,
      createdBy: previous?.definition.createdBy ?? this.userId,
    });
    const content = scheduleContent({ definition: definitionValue, prompt });
    return {
      kind: 'schedule',
      content,
      draft,
      activityId: `${args.id}-${(await digest(content)).slice(0, 12)}`,
      previous,
    };
  }

  private async writeProjection(row: ReceiptRow, projection: Projection, now: number) {
    this.assertCurrent();
    if (projection.kind === 'role') {
      const changed = await this.runtime.writer.flockRowUpdate(
        getWorkspaceFlockDocId(this.runtime.workspaceId),
        workspaceFlockKeys.agentRole(projection.role.id as AgentRoleId),
        (stored) => {
          this.assertCurrent();
          if (!projection.previous)
            return stored === undefined ? serializeAgentRoleRow(projection.role) : undefined;
          const current = normalizeAgentRole(stored);
          if (
            !current ||
            current.revision !== projection.previous.revision ||
            canonical(current) !== canonical(projection.previous)
          )
            return undefined;
          return serializeAgentRoleRow(projection.role);
        }
      );
      if (!changed) throw Error('This Role changed while updating; nothing was overwritten');
      void uploadWorkspaceCatalog(this.runtime);
      return;
    }
    if (projection.kind === 'prompt') {
      const entry = this.shortcuts
        .getSnapshot()
        .entries.find((value) => value.id === projection.value.id);
      await this.shortcuts.save({
        base: entry ?? null,
        bodyDocId: projection.value.id,
        value: projection.value,
      });
      return;
    }
    await this.runtime.withScheduleStore(
      row.id,
      () =>
        this.schedules.save({
          scheduleId: row.id,
          actorId: this.userId,
          now,
          activationId: row.id,
          activityId: projection.activityId,
          create: !projection.previous,
          ...(projection.previous ? {} : { initialEnabled: false }),
          assertCurrent: () => this.assertCurrent(),
          draft: projection.draft,
        }),
      { create: !projection.previous }
    );
  }

  /** The object a new resource would clash with, keyed the way people see it. */
  private async lookup(resource: Resource) {
    const definition = resource.definition;
    if (definition.kind === 'prompt') {
      const slug = definition.slug;
      const entry = this.shortcuts.getSnapshot().entries.find((value) => value.slug === slug);
      if (!entry) return undefined;
      const value = await this.shortcuts.read(entry);
      return {
        id: entry.id,
        content: await this.digestOf('prompt', value),
      };
    }
    if (definition.kind === 'role') {
      const role = (await this.roles()).find((entry) => entry.name === definition.name);
      if (!role) return undefined;
      return { id: role.id, content: await this.digestOf('role', role) };
    }
    if (definition.kind === 'schedule') {
      const title = definition.name;
      const row = (await this.schedules.list()).find((entry) => entry.title === title);
      if (!row) return undefined;
      const value = await this.runtime.withScheduleStore(
        row.scheduleId,
        async () => {
          const document = await this.schedules.read(row.scheduleId);
          return document
            ? { definition: document.definition, prompt: document.prompt }
            : undefined;
        },
        { create: false }
      );
      if (!value) return undefined;
      return { id: row.scheduleId, content: await this.digestOf('schedule', value) };
    }
    return undefined;
  }

  private async planRows(
    recipe: Recipe,
    receipt: Receipt,
    now: number,
    sameRevision: boolean
  ): Promise<PlanRow[]> {
    const rows: PlanRow[] = [];
    for (const resource of recipe.resources) {
      const row = receipt.rows.find((entry) => entry.path === resource.path);
      const current = row ? await this.readRow(row) : undefined;
      const id = row?.id ?? crypto.randomUUID();
      const projection = await this.project({
        recipe,
        resource,
        receipt,
        id,
        slug: row?.slug,
        current,
        now,
      });
      const remote = await digest(projection.content);
      const local = current === undefined ? undefined : await this.digestOf(row!.kind, current);
      const name = resource.definition.name;

      let action: RowAction;
      if (row && row.state === 'pending') {
        if (current === undefined) action = 'restore';
        else if (local === row.baseline) action = remote === row.baseline ? 'unchanged' : 'update';
        else if (local === row.pendingFrom) action = 'update';
        else action = 'conflict';
      } else if (row?.state === 'removed') {
        action = sameRevision ? 'restore' : 'unchanged';
      } else {
        action = classify({ exists: Boolean(row), baseline: row?.baseline, local, remote });
      }

      if (action === 'add' || action === 'restore') {
        const clash = await this.lookup(resource);
        if (clash?.content === remote) {
          rows.push({
            path: resource.path,
            kind: resource.definition.kind,
            name,
            action: 'adopt',
            id: clash.id,
            remote,
          });
          continue;
        }
        if (clash) {
          rows.push({
            path: resource.path,
            kind: resource.definition.kind,
            name,
            action: resource.definition.kind === 'prompt' ? 'slug-taken' : 'name-taken',
            id: clash.id,
            remote,
          });
          continue;
        }
      }
      rows.push({
        path: resource.path,
        kind: resource.definition.kind,
        name,
        action,
        id: row?.id,
        slug: row?.slug,
        remote,
      });
    }
    for (const row of receipt.rows) {
      if (recipe.resources.some((entry) => entry.path === row.path)) continue;
      if (row.state === 'removed' || row.state === 'pending') continue;
      rows.push({
        path: row.path,
        kind: row.kind,
        name: row.path.split('/').pop() ?? row.path,
        action: 'upstream-removed',
        id: row.id,
        remote: '',
      });
    }
    return rows;
  }

  /**
   * Installations this folder is, or might be, a new revision of. The sharing
   * format carries no entry id, so a folder that was renamed or re-titled is
   * offered to the person rather than guessed.
   */
  matching(recipe: Recipe): { installed: Receipt[]; candidates: Receipt[] } {
    const receipts = this.list();
    const title = recipe.title.trim().toLowerCase();
    return {
      installed: receipts.filter((entry) => entry.originKey === recipe.originKey),
      candidates: receipts.filter(
        (entry) =>
          entry.originKey !== recipe.originKey &&
          (entry.title.trim().toLowerCase() === title || entry.source === recipe.source)
      ),
    };
  }

  async preview(
    recipe: Recipe,
    binding: Bindings,
    options: { receiptId?: string } = {}
  ): Promise<InstallPlan> {
    this.assertCurrent();
    const receipts = this.list();
    const receipt = options.receiptId
      ? receipts.find((entry) => entry.id === options.receiptId)
      : receipts.find(
          (entry) =>
            entry.originKey === recipe.originKey &&
            entry.machineId === binding.machineId &&
            entry.agentConfigId === binding.agentConfigId
        );
    const now = getServerNow();
    if (!receipt) {
      const candidates = receipts.filter(
        (entry) =>
          entry.title.trim().toLowerCase() === recipe.title.trim().toLowerCase() ||
          entry.source === recipe.source
      );
      const rows = await this.planRows(
        recipe,
        {
          v: 2,
          id: '',
          title: recipe.title,
          source: recipe.source,
          originKey: recipe.originKey,
          origin: recipe.origin,
          machineId: binding.machineId,
          agentConfigId: binding.agentConfigId,
          settings: {
            timeZone: binding.timeZone,
            applyRecommendations: Boolean(binding.applyRecommendations),
          },
          revision: '',
          history: [],
          rows: [],
        },
        now,
        false
      );
      return {
        mode: 'install',
        title: recipe.title,
        originKey: recipe.originKey,
        rows,
        candidates,
      };
    }
    const rows = await this.planRows(recipe, receipt, now, receipt.revision === recipe.revision);
    const mode =
      receipt.revision === recipe.revision &&
      rows.every((row) => row.action === 'unchanged' || row.action === 'keep')
        ? 'current'
        : 'update';
    return {
      mode,
      title: recipe.title,
      originKey: recipe.originKey,
      receiptId: receipt.id,
      rows,
      candidates: [],
    };
  }

  /**
   * Install or update one workflow. Rows are written one at a time and the
   * receipt is saved before each write, so an interruption leaves a retryable
   * record rather than a half-claimed installation.
   */
  async apply(
    recipe: Recipe,
    binding: Bindings,
    options: { decisions?: Decisions; receiptId?: string } = {}
  ): Promise<Receipt> {
    const decisions = options.decisions ?? {};
    return navigator.locks.request(this.key, async () => {
      this.assertCurrent();
      for (const resource of recipe.resources) {
        const recommended =
          'recommended' in resource.definition ? resource.definition.recommended : undefined;
        if (
          recommended &&
          Object.keys(recommended.runConfig?.configOptionValues ?? {}).some(
            isSensitiveAgentRoleConfigOptionKey
          )
        )
          throw Error('Recipe recommendations cannot contain credential options');
      }
      for (const resource of recipe.resources)
        if (resource.definition.kind === 'schedule')
          validateScheduleTrigger(
            resource.definition.trigger.kind === 'cron'
              ? {
                  ...resource.definition.trigger,
                  timeZone: resource.definition.trigger.timeZone ?? binding.timeZone,
                }
              : { ...resource.definition.trigger, anchorAt: new Date().toISOString() }
          );
      const plan = await this.preview(recipe, binding, { receiptId: options.receiptId });
      let receipt = plan.receiptId
        ? this.list().find((entry) => entry.id === plan.receiptId)
        : undefined;
      if (!receipt) {
        receipt = {
          v: 2,
          id: crypto.randomUUID(),
          title: recipe.title,
          source: recipe.source,
          originKey: recipe.originKey,
          origin: recipe.origin,
          machineId: binding.machineId,
          agentConfigId: binding.agentConfigId,
          settings: {
            timeZone: binding.timeZone,
            applyRecommendations: Boolean(binding.applyRecommendations),
          },
          revision: recipe.revision,
          history: [{ revision: recipe.revision, at: getServerNow() }],
          rows: [],
        };
      } else {
        receipt.settings = {
          timeZone: binding.timeZone,
          applyRecommendations: Boolean(binding.applyRecommendations),
        };
        receipt.originKey = recipe.originKey;
        receipt.origin = recipe.origin;
        receipt.title = recipe.title;
        receipt.source = recipe.source;
      }
      this.save(receipt);
      const now = getServerNow();
      for (const planned of [...plan.rows].sort(
        (a, b) => Number(a.kind === 'schedule') - Number(b.kind === 'schedule')
      )) {
        const resource = recipe.resources.find((entry) => entry.path === planned.path);
        const decision = decisions[planned.path] ?? {};
        let row = receipt.rows.find((entry) => entry.path === planned.path);
        const writeWith = async (target: ReceiptRow, current: unknown, action: RowAction) => {
          if (!resource) throw Error('Missing recipe resource');
          if (
            target.state === 'pending' &&
            target.kind === 'schedule' &&
            current !== undefined &&
            !(await this.schedules.list()).some((entry) => entry.scheduleId === target.id)
          ) {
            await this.finishInterruptedWrite(target);
          }
          const wasAdopted =
            action === 'adopt' ||
            (action !== 'add' && (target.state === 'adopted' || Boolean(target.adopted)));
          if (wasAdopted) target.adopted = true;
          if (!receipt.rows.includes(target)) receipt.rows.push(target);
          const projection = await this.project({
            recipe,
            resource,
            receipt: receipt!,
            id: target.id,
            slug: target.slug,
            current,
            now,
          });
          target.state = 'pending';
          target.baseline = planned.remote;
          target.pendingFrom =
            current === undefined ? undefined : await this.digestOf(target.kind, current);
          this.save(receipt!);
          await this.writeProjection(target, projection, now);
          const stored = await this.readRow(target);
          if (!stored) throw Error('Written resource could not be read back');
          target.baseline = await this.digestOf(target.kind, stored);
          delete target.pendingFrom;
          target.state = wasAdopted ? 'adopted' : 'created';
          this.save(receipt!);
        };

        switch (planned.action) {
          case 'add':
            if (decision.install === false) break;
            await writeWith(
              {
                path: planned.path,
                id: planned.id ?? crypto.randomUUID(),
                kind: planned.kind,
                rolePath: resource?.rolePath,
                state: 'pending',
                slug: decision.slug,
              },
              undefined,
              'add'
            );
            break;
          case 'restore':
            if (decision.install === false) break;
            {
              const target = row ?? {
                path: planned.path,
                id: crypto.randomUUID(),
                kind: planned.kind,
                rolePath: resource?.rolePath,
                state: 'pending' as const,
              };
              target.id = crypto.randomUUID();
              delete target.adopted;
              delete target.baseline;
              delete target.pendingFrom;
              target.state = 'pending';
              if (!receipt.rows.includes(target)) receipt.rows.push(target);
              await writeWith(target, undefined, 'add');
            }
            break;
          case 'adopt':
            if (decision.install === false) break;
            if (row) {
              row.id = planned.id ?? row.id;
              row.baseline = planned.remote;
              row.adopted = true;
              row.state = 'adopted';
            } else {
              row = {
                path: planned.path,
                id: planned.id ?? crypto.randomUUID(),
                kind: planned.kind,
                rolePath: resource?.rolePath,
                baseline: planned.remote,
                adopted: true,
                state: 'adopted',
              };
              receipt.rows.push(row);
            }
            this.save(receipt);
            break;
          case 'slug-taken':
            if (!decision.slug) break;
            await writeWith(
              {
                path: planned.path,
                id: crypto.randomUUID(),
                kind: planned.kind,
                rolePath: resource?.rolePath,
                slug: decision.slug,
                state: 'pending',
              },
              undefined,
              'add'
            );
            break;
          case 'name-taken':
            if (decision.takeUpstream && planned.id) {
              const target = row ?? {
                path: planned.path,
                id: planned.id,
                kind: planned.kind,
                rolePath: resource?.rolePath,
                state: 'pending' as const,
              };
              await writeWith(target, await this.readRow(target), 'update');
              if (!receipt.rows.some((entry) => entry.path === target.path))
                receipt.rows.push(target);
              break;
            }
            if (!decision.createNew) break;
            await writeWith(
              {
                path: planned.path,
                id: crypto.randomUUID(),
                kind: planned.kind,
                rolePath: resource?.rolePath,
                state: 'pending',
              },
              undefined,
              'add'
            );
            break;
          case 'update':
            if (row) await writeWith(row, await this.readRow(row), 'update');
            break;
          case 'conflict':
            if (decision.takeUpstream && row)
              await writeWith(row, await this.readRow(row), 'update');
            break;
          case 'unchanged':
            if (!row) break;
            if (row.state === 'pending') {
              await this.finishInterruptedWrite(row);
              row.state = row.adopted ? 'adopted' : 'created';
              delete row.pendingFrom;
              row.baseline = planned.remote;
              this.save(receipt);
            } else if (planned.remote && row.baseline !== planned.remote) {
              row.baseline = planned.remote;
              this.save(receipt);
            }
            break;
          case 'keep':
            break;
          case 'upstream-removed':
            if (!row) break;
            if (decision.remove) await this.deleteRow(receipt, row);
            else {
              row.state = 'upstream-removed';
              this.save(receipt);
            }
            break;
        }
      }
      receipt.revision = recipe.revision;
      const history = receipt.history.filter((entry) => entry.revision !== recipe.revision);
      history.push({ revision: recipe.revision, at: getServerNow() });
      receipt.history = history.slice(-20);
      this.save(receipt);
      return receipt;
    });
  }

  /**
   * A Schedule write lands in two places: the document and the registry row the
   * daemon schedules from. An interruption between them leaves a document no
   * clock can see, so a retry replays the same activity instead of trusting the
   * content comparison alone.
   */
  private async finishInterruptedWrite(row: ReceiptRow) {
    if (row.kind !== 'schedule') {
      if (row.kind === 'role') void uploadWorkspaceCatalog(this.runtime);
      return;
    }
    const document = await this.readRow(row);
    if (!document) return;
    const value = document as import('@lody/shared').ScheduleDocument;
    const { definition } = value;
    const created = value.timeline.find((entry) => entry.kind === 'created');
    if (!created) return;
    await this.runtime.withScheduleStore(
      row.id,
      () =>
        this.schedules.save({
          scheduleId: row.id,
          actorId: this.userId,
          now: definition.updatedAt,
          activationId: row.id,
          activityId: created.id,
          create: true,
          initialEnabled: false,
          assertCurrent: () => this.assertCurrent(),
          draft: {
            title: definition.title,
            machineId: definition.machineId,
            trigger: definition.trigger,
            agent: definition.agent,
            project: definition.project,
            destination: definition.destination,
            misfirePolicy: definition.misfirePolicy,
            overlapPolicy: definition.overlapPolicy,
            retryPolicy: definition.retryPolicy,
            prompt: value.prompt,
          },
        }),
      { create: true }
    );
  }

  /** One row of the installed list: did this one change since it was installed? */
  async inspect(id: string): Promise<InspectedRow[]> {
    this.assertCurrent();
    const receipt = this.list().find((entry) => entry.id === id);
    if (!receipt) throw Error('Installation not found');
    const rows: InspectedRow[] = [];
    for (const row of receipt.rows) {
      const current = await this.readRow(row);
      const name = currentName(row.kind, current) ?? row.path.split('/').pop() ?? row.path;
      const state =
        current === undefined
          ? 'missing'
          : row.baseline === undefined || (await this.digestOf(row.kind, current)) === row.baseline
            ? 'unchanged'
            : 'edited';
      rows.push({ path: row.path, kind: row.kind, name, state });
    }
    return rows;
  }

  private async deleteRow(receipt: Receipt, row: ReceiptRow) {
    const current = await this.readRow(row);
    if (!current) {
      row.state = 'removed';
      this.save(receipt);
      return;
    }
    if (row.state === 'adopted' || row.adopted) {
      row.state = 'preserved';
      this.save(receipt);
      return;
    }
    if (
      (await this.digestOf(row.kind, current)) !== row.baseline ||
      (row.kind === 'role' &&
        receipt.rows.some((entry) => entry.rolePath === row.path && entry.state === 'preserved'))
    ) {
      row.state = 'preserved';
      this.save(receipt);
      return;
    }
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
        return;
      }
      void uploadWorkspaceCatalog(this.runtime);
    } else if (row.kind === 'prompt') {
      const entry = this.shortcuts.getSnapshot().entries.find((value) => value.id === row.id);
      if (!entry) {
        row.state = 'removed';
        this.save(receipt);
        return;
      }
      if (entry.ownerUserId !== this.userId) {
        row.state = 'preserved';
        this.save(receipt);
        return;
      }
      if (entry.revision !== (current as { revision: string }).revision) {
        row.state = 'preserved';
        this.save(receipt);
        return;
      }
      this.assertCurrent();
      await this.shortcuts.remove(entry);
    } else {
      try {
        await this.runtime.withScheduleStore(row.id, () =>
          this.schedules.delete(row.id, this.userId, getServerNow(), {
            expected: {
              definition: (current as import('@lody/shared').ScheduleDocument).definition,
              prompt: (current as import('@lody/shared').ScheduleDocument).prompt,
            },
            assertCurrent: () => this.assertCurrent(),
          })
        );
      } catch (error) {
        if (error instanceof Error && error.message === 'Schedule not found') {
          row.state = 'removed';
          this.save(receipt);
          return;
        }
        if (
          error instanceof ScheduleChangedError ||
          (error instanceof Error &&
            (error.message === 'Only the Schedule owner can delete it' ||
              error.message === 'Only the Schedule owner can change it'))
        ) {
          row.state = 'preserved';
          this.save(receipt);
          return;
        }
        throw error;
      }
    }
    row.state = 'removed';
    this.save(receipt);
  }

  async remove(id: string): Promise<void> {
    await navigator.locks.request(this.key, async () => {
      this.assertCurrent();
      const receipt = this.list().find((entry) => entry.id === id);
      if (!receipt) throw Error('Installation not found');
      for (const row of [...receipt.rows].sort(
        (a, b) => Number(b.kind === 'schedule') - Number(a.kind === 'schedule')
      )) {
        if (row.state === 'removed' || row.state === 'pending') continue;
        await this.deleteRow(receipt, row);
      }
    });
  }

  async export(id: string): Promise<Resource[]> {
    this.assertCurrent();
    const receipt = this.list().find((entry) => entry.id === id);
    if (!receipt) throw Error('Installation not found');
    const portableRunConfig = (value: unknown) => {
      const { modelId, modeId, configOptionValues } = normalizeAgentRoleRunConfig(value);
      return { modelId, modeId, configOptionValues };
    };
    const resources: Resource[] = [];
    for (const row of receipt.rows) {
      if (row.state === 'removed') continue;
      const current = await this.readRow(row);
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
        const value = current as PromptShortcut;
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
        const value = current as { definition: ScheduleDefinition; prompt: string };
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

function currentName(kind: RowKind, value: unknown): string | undefined {
  if (!value) return undefined;
  if (kind === 'role') return (value as AgentRole).name;
  if (kind === 'prompt') return (value as PromptShortcut).name;
  return (value as { definition: ScheduleDefinition }).definition.title;
}
