import { internalExtensions } from '../internal';
import type { DispatchMachineHostCall } from '../machine-host-port';
import {
  declaredGrantSignature,
  declaredWorkflowGrant,
  type DeclaredGrantSignature,
  pluginInspectionSchema,
  type PluginMachineRequest,
  type PluginMachineResult,
} from '@lody/shared/plugins/machine-rpc';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { Layer, Effect, Context, Deferred, Semaphore, Cause } from 'effect';
import { pluginManifestSchema, pluginIdSchema } from '@lody/shared/plugins/manifest-schema';
import { makePluginWorkflowHarness, readWorkflowContributions } from './plugin-workflow-harness';
import { PluginHost } from './plugin-host';

import {
  machineConfig,
  resolveProjectConfig,
  MissingPluginConfiguration,
  valueFor,
} from '../plugin-machine-config';
const build = z.object({
  manifest: pluginManifestSchema,
  directory: z.string(),
  provenance: z.object({ kind: z.literal('builtin') }),
  machineEntry: z.string().optional(),
  machineDigest: z.string().optional(),
  clientDigest: z.string().optional(),
});
const installation = z.object({
  current: build,
  enabled: z.boolean(),
  declaredGrant: declaredWorkflowGrant.optional().catch(undefined),
  usedGrantIds: z.array(z.string().uuid()).optional(),
  pendingConfiguration: z.boolean().optional(),
  preferences: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
});
const request = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({
    action: z.literal('remove'),
    pluginId: pluginIdSchema,
    purgeData: z.literal(true).optional(),
  }),
  z.strictObject({
    action: z.enum(['disable', 'reload', 'logs', 'inspect']),
    pluginId: pluginIdSchema,
  }),
  z.strictObject({
    action: z.enum(['enable', 'configure-many']),
    projectId: z.string().min(1).max(256).optional(),
    pluginId: pluginIdSchema,
    changes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  }),
  z.strictObject({
    action: z.literal('configure'),
    pluginId: pluginIdSchema,
    key: z.string(),
    value: z.union([z.string(), z.number(), z.boolean()]),
  }),
]);
type Item = z.infer<typeof installation>;
type Request = z.infer<typeof request>;
const io = <T>(fn: () => Promise<T>) => Effect.tryPromise({ try: fn, catch: (e) => e });
export interface VerifiedPluginGrant {
  targetDevice?: string;
  declaredGrantSignature?: DeclaredGrantSignature;
  checkProjectWrite?: () => void;
  workflowCurrent?: () => boolean;
  executeHostCall?: DispatchMachineHostCall;
  createSession?: () => Promise<Extract<PluginMachineResult, { type: 'plugin/session-create' }>>;
  userId: string;
  machineOwner: boolean;
  projectId?: string;
  sessionId?: string;
}
export interface PluginToolTurn {
  sessionId: string;
  projectId?: string;
  userId: string;
  isCurrent(): boolean;
  onDispatch?: (id: string) => void;
  executeHostCall: DispatchMachineHostCall;
}
export class Registry extends Context.Service<
  Registry,
  {
    sessionTools: () => readonly {
      name: string;
      description: string;
      inputSchema: Record<string, unknown>;
    }[];
    invokeSessionTool: (
      name: string,
      input: z.infer<ReturnType<typeof z.json>>,
      turn: PluginToolTurn
    ) => Effect.Effect<unknown, unknown>;
    workflowLease: (
      id: string,
      instance?: number
    ) =>
      | {
          signature: DeclaredGrantSignature;
          installationId: string;
          machineDigest: string;
          isCurrent: () => boolean;
        }
      | undefined;
    workflow: Effect.Success<ReturnType<typeof makePluginWorkflowHarness>>;
    start: Effect.Effect<void, unknown>;
    machineRpc: (
      request: PluginMachineRequest,
      actor: VerifiedPluginGrant
    ) => Effect.Effect<PluginMachineResult, unknown>;
    dispatch: (raw: unknown) => Effect.Effect<Record<string, unknown>, unknown>;
  }
>()('lody/plugins/Registry') {}
export function registryLayer(
  root: string,
  workspaceId: string,
  machineId: string,
  warn: (m: string) => void,
  vault?: import('../plugin-machine-config').MachineConfigVault,
  state?: Pick<import('../plugin-state-store').PluginStateStore, 'purge'>,
  projectStore?: ReturnType<typeof import('../project-config-store').projectConfigStore>
) {
  return Layer.effect(
    Registry,
    Effect.gen(function* () {
      const host = yield* PluginHost;
      const workflow = yield* makePluginWorkflowHarness();
      const disable = (id: string) => workflow.remove(id).pipe(Effect.andThen(host.disable(id)));
      const generations = join(root, 'generations'),
        catalog = join(root, 'catalog.json');
      const items = new Map<string, Item>(),
        diagnostics = new Map<string, string>();
      const turns = new Map<string, Deferred.Deferred<void>>();
      const catalogLock = yield* Semaphore.make(1);
      const serialize = <T, E>(id: string, work: Effect.Effect<T, E>) =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            const next = yield* Deferred.make<void>(),
              prev = turns.get(id);
            turns.set(id, next);
            return yield* Effect.gen(function* () {
              if (prev) yield* Deferred.await(prev);
              return yield* work;
            }).pipe(
              Effect.ensuring(
                Effect.gen(function* () {
                  if (turns.get(id) === next) turns.delete(id);
                  yield* Deferred.succeed(next, undefined);
                })
              )
            );
          })
        );
      const commit = (id: string, item: Item | undefined, admit?: () => void) =>
        catalogLock.withPermits(1)(
          io(async () => {
            const next = new Map(items);
            if (item) next.set(id, item);
            else next.delete(id);
            const tmp = join(root, randomUUID());
            await mkdir(root, { recursive: true, mode: 0o700 });
            try {
              await writeFile(tmp, JSON.stringify([...next.values()]), { mode: 0o600, flag: 'wx' });
              admit?.();
              await rename(tmp, catalog);
            } finally {
              await rm(tmp, { force: true });
            }
            if (item) items.set(id, item);
            else items.delete(id);
          }).pipe(
            Effect.tapError(() =>
              Effect.sync(() => {
                diagnostics.set(id, 'Catalog persistence failed');
                warn(`Plugin ${id} catalog persistence failed`);
              })
            )
          )
        );
      const launch = Effect.fnUntraced(function* (item: Item, previousVersion?: string) {
        const b = item.current,
          pluginId = b.manifest.id,
          dataDir = join(root, 'data', pluginId);
        for (const [key, field] of Object.entries(b.manifest.config ?? {})) {
          if (
            field.scope === 'client' &&
            field.required &&
            field.default === undefined &&
            !Object.hasOwn(item.preferences ?? {}, key)
          )
            return yield* Effect.fail(
              new MissingPluginConfiguration(`Missing required configuration: ${key}`)
            );
        }
        const config = yield* io(() =>
          machineConfig(b.manifest, workspaceId, machineId, vault).resolve(item.preferences)
        );
        yield* io(() => mkdir(dataDir, { recursive: true, mode: 0o700 }));
        const definition = internalExtensions.get(pluginId);
        if (!definition) return yield* Effect.fail(new Error('Unknown internal extension'));
        const qualify = (id: string) => `plugin:${pluginId}:${id}`;
        const rows: Awaited<ReturnType<typeof readWorkflowContributions>> = {
          root: b.directory,
          pluginId,
          skills: new Map(
            Object.entries(definition.skills).map(([name, markdown]) => [
              qualify(name),
              { id: qualify(name), name, markdown },
            ])
          ),
          roles: new Map(
            (definition.manifest.agentRoles ?? []).map((role) => [
              qualify(role.id),
              {
                ...role,
                id: qualify(role.id),
                skills: (role.skills ?? []).map(qualify),
                mcpServers: [],
                prompt: z.string().parse(definition.roles[role.id]),
              },
            ])
          ),
          mcpServers: new Map(),
          acpProviders: new Map(
            (definition.manifest.acpProviders ?? []).map((provider) => [
              qualify(provider.id),
              { ...provider, id: qualify(provider.id) },
            ])
          ),
        };
        const replaced = yield* workflow.install(pluginId, rows, config);
        yield* host
          .reload({
            ...b,
            previousVersion,
            installationId: basename(b.directory),
            pluginId,
            dataDir,
            workspaceId,
            machineId,
            config,
          })
          .pipe(
            Effect.onError(() =>
              replaced ? workflow.remove(pluginId).pipe(Effect.orDie) : Effect.void
            )
          );
      });
      function change(
        r: Exclude<Request, { action: 'list' }>,
        id: string,
        checkProjectWrite?: () => void
      ): Effect.Effect<Record<string, unknown>, unknown> {
        return Effect.gen(function* () {
          const old = items.get(id);
          if (!old) return yield* Effect.fail(new Error('Plugin not installed'));
          if (r.action === 'inspect') {
            const item = old!,
              manifest = item.current.manifest;
            const status = host.inspect(id);
            const preferences = Object.fromEntries(
              Object.entries(item.preferences ?? {}).filter(([k]) => {
                const f = manifest.config?.[k];
                return f && f.type !== 'secret' && f.scope !== 'machine';
              })
            );
            return {
              ...status,
              lifecycle: !item.enabled
                ? 'Disabled'
                : item.pendingConfiguration
                  ? 'PendingConfiguration'
                  : status.lifecycle,
              manifest,
              clientDigest: item.current.clientDigest,
              preferences,
              configured: yield* io(() =>
                machineConfig(manifest, workspaceId, machineId, vault).configured(preferences)
              ),
              logs: (yield* host.logs(id)).slice(-500),
              diagnostics: diagnostics.has(id) ? [diagnostics.get(id)!] : [],
            };
          }
          if (r.action === 'remove') {
            yield* host.remove(id);
            yield* workflow.remove(id);
            if (r.purgeData) {
              if (!state) return yield* Effect.fail(new Error('Plugin state store unavailable'));
              yield* io(async () => {
                state.purge(id);
                await rm(join(root, 'data', id), { recursive: true, force: true });
              });
            }
            yield* commit(id, undefined);
            diagnostics.delete(id);
            return { pluginId: id, removed: true };
          }
          if (r.action === 'logs')
            return {
              logs: [
                ...(yield* host.logs(id)),
                ...(diagnostics.has(id) ? [diagnostics.get(id)!] : []),
              ],
            };
          let item: Item;
          if (r.action === 'disable') {
            yield* disable(id);
            item = {
              ...old!,
              declaredGrant: undefined,
              enabled: false,
              pendingConfiguration: false,
            };
          } else if (
            r.action === 'configure' ||
            r.action === 'configure-many' ||
            r.action === 'enable'
          ) {
            item = { ...old!, enabled: r.action === 'enable' || old!.enabled };
            const manifest = item.current.manifest;
            const updates =
              r.action === 'configure' ? [[r.key, r.value] as const] : Object.entries(r.changes);
            const validated = yield* Effect.try({
              catch: (error) => error,
              try: () =>
                updates.map(([key, value]) => {
                  const field = Object.entries(manifest.config ?? {}).find(([k]) => k === key)?.[1];
                  if (!field) throw new Error('Unknown config field');
                  const projectId = 'projectId' in r ? r.projectId : undefined;
                  if (
                    (field.scope === 'project') !== Boolean(projectId) ||
                    (projectId && r.action !== 'configure-many')
                  )
                    throw Error('Configuration target mismatch');
                  return { key, field, value: valueFor(field, value) };
                }),
            });
            for (const { key, field, value } of validated) {
              if (field.type === 'secret' || field.scope === 'machine')
                yield* io(() =>
                  machineConfig(manifest, workspaceId, machineId, vault).set(key, value)
                );
              else if (field.scope === 'project') continue;
              else item.preferences = { ...item.preferences, [key]: value };
            }
            if ('projectId' in r && r.projectId) {
              if (!projectStore)
                return yield* Effect.fail(Error('Project configuration unavailable'));
              const project = r.projectId;
              yield* io(() =>
                projectStore(
                  manifest,
                  project,
                  Object.fromEntries(validated.map((x) => [x.key, x.value])),
                  checkProjectWrite
                )
              );
              return { pluginId: id };
            }
            if (!item.enabled || (r.action === 'configure' && !item.pendingConfiguration)) {
              yield* commit(id, item);
              return { pluginId: id };
            }
          } else {
            if (r.action !== 'reload')
              return yield* Effect.fail(new Error('Unsupported internal extension operation'));
            item = { ...old!, enabled: old!.enabled };
          }
          const restoreCommitted = Effect.gen(function* () {
            if (old?.enabled && !old.pendingConfiguration) yield* launch(old);
            else yield* disable(id);
          }).pipe(
            Effect.catchCause(() =>
              Effect.sync(() => warn(`Plugin ${id} runtime restoration failed`))
            )
          );
          if (item.enabled) {
            yield* launch(item, old?.current.manifest.version).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  item.pendingConfiguration = false;
                })
              ),
              Effect.catch((e) => {
                if (e instanceof MissingPluginConfiguration) {
                  item.pendingConfiguration = true;
                  return old?.enabled && !old.pendingConfiguration ? disable(id) : Effect.void;
                }
                diagnostics.set(id, 'Generation failed to start');
                if (!old)
                  return commit(id, { ...item, enabled: false }).pipe(
                    Effect.andThen(Effect.fail(e))
                  );
                return restoreCommitted.pipe(Effect.andThen(Effect.fail(e)));
              })
            );
          }
          yield* commit(id, item).pipe(Effect.tapError(() => restoreCommitted));
          diagnostics.delete(id);
          return {
            pluginId: id,
            enabled: item.enabled,
            pendingConfiguration: item.pendingConfiguration,
            clientDigest: item.current.clientDigest,
          };
        });
      }
      const start = yield* Effect.cached(
        Effect.gen(function* () {
          const raw = yield* io(() => readFile(catalog, 'utf8')).pipe(
            Effect.catch((e) =>
              (e as NodeJS.ErrnoException).code === 'ENOENT' ? Effect.succeed('[]') : Effect.fail(e)
            )
          );
          for (const definition of internalExtensions.values()) {
            const saved = z
              .array(z.unknown())
              .parse(JSON.parse(raw))
              .flatMap((row) => {
                const parsed = installation.safeParse(row);
                return parsed.success && parsed.data.current.manifest.id === definition.manifest.id
                  ? [parsed.data]
                  : [];
              })[0];
            items.set(definition.manifest.id, {
              enabled: saved?.enabled ?? false,
              preferences: saved?.preferences,
              declaredGrant: saved?.declaredGrant,
              usedGrantIds: saved?.usedGrantIds,
              current: {
                manifest: definition.manifest,
                directory: `internal/${definition.manifest.id}`,
                machineEntry: `internal:${definition.manifest.id}`,
                machineDigest: createHash('sha256')
                  .update(JSON.stringify(definition.manifest))
                  .digest('hex'),
                provenance: { kind: 'builtin' },
              },
            });
          }
          yield* Effect.forEach(
            items,
            ([id, item]) =>
              serialize(
                id,
                Effect.gen(function* () {
                  if (!item.enabled) return;
                  yield* launch(item);
                  item.pendingConfiguration = false;
                })
              ).pipe(
                Effect.catchCause((c) =>
                  Effect.sync(() => {
                    if (Cause.squash(c) instanceof MissingPluginConfiguration)
                      item.pendingConfiguration = true;
                    diagnostics.set(id, 'Generation failed to start');
                    warn(`Plugin ${id} failed to start`);
                  })
                )
              ),
            { concurrency: 'unbounded', discard: true }
          );
        })
      );
      const availableTools = () =>
        [...items].flatMap(([pluginId, item]) =>
          item.enabled &&
          !item.pendingConfiguration &&
          host.inspect(pluginId).lifecycle === 'Running'
            ? host.tools(pluginId).map((tool) => ({ pluginId, item, tool }))
            : []
        );
      return Registry.of({
        sessionTools: () => availableTools().map((entry) => entry.tool),
        invokeSessionTool: Effect.fnUntraced(function* (name, input, turn) {
          const matches = availableTools().filter((entry) => entry.tool.name === name);
          const entry = matches[0];
          if (!entry || matches.length !== 1 || !turn.isCurrent())
            return yield* Effect.fail(new Error('Session plugin tool unavailable'));
          const { pluginId, item } = entry;
          const projectId = turn.projectId;
          const target = {
            workspaceId,
            machineId,
            sessionId: turn.sessionId,
            ...(projectId ? { projectId } : {}),
          };
          return yield* host.invoke(
            pluginId,
            {
              kind: 'tool',
              scope: 'session',
              descriptorId: name.slice(`plugin__${pluginId}__`.length),
              input,
              target,
              actorUserId: turn.userId,
              ...(projectId
                ? {
                    projectConfig: resolveProjectConfig(
                      item.current.manifest,
                      projectStore
                        ? yield* io(() => projectStore(item.current.manifest, projectId))
                        : undefined
                    ),
                  }
                : {}),
            },
            (...args) => {
              if (items.get(pluginId) !== item || !turn.isCurrent())
                return Promise.reject(new Error('Plugin tool invocation ended'));
              return turn.executeHostCall(...args);
            },
            turn.onDispatch
          );
        }),
        workflowLease: (id, instance = host.inspect(id).instanceId) => {
          if (!instance) return undefined;
          const item = items.get(id);
          if (!item?.enabled || !item.declaredGrant || !item.current.machineDigest)
            return undefined;
          const live = () => {
            const running = host.inspect(id);
            return (
              items.get(id) === item &&
              running.instanceId === instance &&
              running.machineDigest === item.current.machineDigest &&
              running.installationId === basename(item.current.directory)
            );
          };
          return live()
            ? {
                signature: item.declaredGrant.signature,
                installationId: basename(item.current.directory),
                machineDigest: item.current.machineDigest,
                isCurrent: live,
              }
            : undefined;
        },
        workflow,
        start,
        machineRpc: Effect.fnUntraced(function* (r, actor): Effect.fn.Return<
          PluginMachineResult,
          unknown
        > {
          if (!actor.userId || r.workspaceId !== workspaceId || r.machineId !== machineId)
            return yield* Effect.fail(new Error('Invalid plugin target'));
          yield* start;
          if (r.method === 'plugin/catalog') {
            const installations = [];
            for (const [id, item] of items) {
              const inspection = actor.machineOwner
                ? yield* change({ action: 'inspect', pluginId: id }, id).pipe(
                    Effect.map((value) => pluginInspectionSchema.parse(value)),
                    Effect.catch(() => Effect.succeed(undefined))
                  )
                : undefined;
              const contributions = actor.machineOwner
                ? workflow.catalog().find((g) => g.pluginId === id)
                : undefined;
              installations.push({
                source: item.current.provenance,
                workflowPrompts: contributions
                  ? Object.fromEntries(
                      [...contributions.roles.values()].map((role) => [
                        role.id.split(':')[2]!,
                        [
                          role.prompt,
                          ...role.skills.map((s) => contributions.skills.get(s)!.markdown),
                        ].join('\n\n'),
                      ])
                    )
                  : undefined,
                workflowInstallation:
                  actor.machineOwner && actor.targetDevice && item.current.machineDigest
                    ? {
                        installationId: basename(item.current.directory),
                        machineDigest: item.current.machineDigest,
                        targetDevice: actor.targetDevice,
                        issuer: actor.userId,
                        activeGrant: item.declaredGrant
                          ? declaredWorkflowGrant
                              .omit({ signature: true })
                              .parse(
                                Object.fromEntries(
                                  Object.entries(item.declaredGrant).filter(
                                    ([k]) => k !== 'signature'
                                  )
                                )
                              )
                          : undefined,
                      }
                    : undefined,
                manifest: item.current.manifest,
                enabled: item.enabled && !item.pendingConfiguration,
                clientDigest: item.current.clientDigest,
                invalidations: host.inspect(id).invalidations,
                inspection,
              });
            }
            return { type: r.method, installations };
          }
          const grant =
            r.method === 'plugin/control' && r.params.action === 'manage-workflow-grant'
              ? r.params.grant
              : undefined;
          const id = grant ? grant.plugin_id : 'pluginId' in r.params ? r.params.pluginId : '';
          const item = items.get(id);
          if (!item) return yield* Effect.fail(new Error('Plugin unavailable'));
          if (grant)
            return yield* serialize(
              id,
              Effect.gen(function* () {
                const current = items.get(id),
                  a = grant;
                if (
                  !actor.machineOwner ||
                  !actor.declaredGrantSignature ||
                  !actor.workflowCurrent?.() ||
                  !current?.enabled ||
                  current.pendingConfiguration ||
                  current.current.machineDigest !== a.machineDigest ||
                  a.workspace_id !== workspaceId ||
                  a.machine_id !== machineId ||
                  a.issued_by_user_id !== actor.userId ||
                  (a.action === 'grant' &&
                    (!current.current.manifest.permissions?.includes('workflow.autonomous') ||
                      a.allowed_ops.some(
                        (op) =>
                          !current.current.manifest.permissions?.includes(
                            op === 'sessions.respondInteraction'
                              ? 'sessions.approve'
                              : 'sessions.write'
                          )
                      ))) ||
                  actor.targetDevice !== a.targetDevice
                )
                  throw Error('Workflow approval forbidden');
                if (a.action === 'grant' && current.usedGrantIds?.includes(a.grant_id))
                  throw Error('Grant already used');
                if (a.action === 'revoke' && current.declaredGrant?.grant_id !== a.grant_id)
                  return {
                    type: 'plugin/control' as const,
                    action: 'manage-workflow-grant' as const,
                    active: false,
                  };
                yield* commit(
                  id,
                  {
                    ...current,
                    usedGrantIds:
                      a.action === 'grant'
                        ? [...(current.usedGrantIds ?? []), a.grant_id]
                        : current.usedGrantIds,
                    declaredGrant:
                      a.action === 'grant'
                        ? declaredWorkflowGrant.parse({
                            ...Object.fromEntries(
                              Object.entries(a).filter(([key]) => key !== 'action')
                            ),
                            signature: actor.declaredGrantSignature,
                          })
                        : undefined,
                  },
                  () => {
                    if (!actor.workflowCurrent?.()) throw Error('Workflow approval withdrawn');
                  }
                );
                return {
                  type: 'plugin/control' as const,
                  action: 'manage-workflow-grant' as const,
                  active: a.action === 'grant',
                };
              })
            );
          if (r.method === 'plugin/control') {
            const t = r.params;
            if (!actor.machineOwner) return yield* Effect.fail(new Error('Owner required'));
            if (!('pluginId' in t)) throw Error('Invalid lifecycle request');
            return yield* serialize(
              id,
              Effect.gen(function* () {
                if (items.get(id)?.current.clientDigest !== t.clientDigest)
                  return yield* Effect.fail(new Error('Plugin generation changed'));
                if (t.action !== 'inspect') {
                  if (
                    t.action === 'set-secret' &&
                    items.get(id)?.current.manifest.config?.[t.fieldKey]?.type !== 'secret'
                  )
                    return yield* Effect.fail(Error('Not a secret field'));
                  const cmd =
                    t.action === 'set-secret'
                      ? {
                          action: 'configure' as const,
                          pluginId: id,
                          key: t.fieldKey,
                          value: t.value,
                        }
                      : t.action === 'enable' || t.action === 'configure-many'
                        ? {
                            action: t.action,
                            pluginId: id,
                            changes: t.changes ?? {},
                            projectId: t.projectId,
                          }
                        : { action: t.action, pluginId: id };
                  yield* change(cmd, id, actor.checkProjectWrite);
                }
                return {
                  type: 'plugin/control' as const,
                  inspection: pluginInspectionSchema.parse(
                    yield* change({ action: 'inspect', pluginId: id }, id)
                  ),
                };
              })
            );
          }
          if (!item.enabled || item.pendingConfiguration)
            return yield* Effect.fail(new Error('Plugin disabled'));
          if (r.method === 'plugin/session-create') {
            const { scope, target, clientDigest } = r.params;
            if (
              !item.current.manifest.permissions?.includes('sessions.write') ||
              !actor.createSession ||
              clientDigest !== item.current.clientDigest ||
              target.workspaceId !== workspaceId ||
              target.machineId !== machineId ||
              target.sessionId ||
              (scope === 'machine'
                ? !actor.machineOwner || target.projectId !== undefined
                : !actor.projectId || actor.projectId !== target.projectId)
            )
              return yield* Effect.fail(new Error('Plugin create forbidden'));
            return yield* io(actor.createSession);
          }
          const { descriptorId, scope, target, input, clientDigest } = r.params;
          if (clientDigest && clientDigest !== item.current.clientDigest)
            return yield* Effect.fail(new Error('Stale plugin generation'));
          if (
            target.workspaceId !== workspaceId ||
            target.machineId !== machineId ||
            (scope === 'machine' &&
              (!actor.machineOwner || target.projectId || target.sessionId)) ||
            (scope === 'project' &&
              (!actor.projectId || target.projectId !== actor.projectId || target.sessionId)) ||
            (scope === 'session' &&
              (!actor.sessionId ||
                target.sessionId !== actor.sessionId ||
                target.projectId !== actor.projectId))
          )
            return yield* Effect.fail(new Error('Plugin scope forbidden'));
          const kind =
            r.method === 'plugin/query'
              ? 'query'
              : r.method === 'plugin/mutate'
                ? 'mutation'
                : r.method === 'plugin/attachment-search'
                  ? 'attachment-search'
                  : 'attachment-resolve';
          if (!host.inspect(id).registrations.includes(`${kind}: ${descriptorId}`))
            return yield* Effect.fail(new Error('Plugin handler unavailable'));
          const boundTarget = Object.freeze({ ...target });
          const data = yield* host.invoke(
            id,
            {
              kind,
              descriptorId,
              scope,
              target: boundTarget,
              ...(target.projectId
                ? {
                    projectConfig: yield* io(async () =>
                      resolveProjectConfig(
                        item.current.manifest,
                        await projectStore?.(item.current.manifest, target.projectId!)
                      )
                    ),
                  }
                : {}),
              input,
              actorUserId: actor.userId,
            },
            actor.executeHostCall
          );
          return { type: r.method, data: z.json().parse(data) };
        }),
        dispatch: Effect.fnUntraced(function* (raw: unknown) {
          const r = request.parse(raw);
          yield* start;
          if (r.action === 'list')
            return {
              plugins: [...items].map(([pluginId, i]) => ({
                pluginId,
                enabled: i.enabled,
                pendingConfiguration: i.pendingConfiguration ?? false,
                clientDigest: i.current.clientDigest,
              })),
            };
          return yield* serialize(r.pluginId, change(r, r.pluginId));
        }),
      });
    })
  );
}
