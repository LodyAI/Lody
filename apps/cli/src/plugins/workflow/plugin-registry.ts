import { internalExtensions } from '../internal';
import type { DispatchMachineHostCall } from '../machine-host-port';
import {
  declaredGrantSignature,
  declaredWorkflowGrant,
  type DeclaredGrantSignature,
  pluginInspectionSchema,
  type PluginErrorStage,
  type PluginLastError,
  type PluginLifecyclePhase,
  type PluginMachineRequest,
  type PluginMachineResult,
  type PluginRecoveryAction,
  type PluginRestartBlocker,
} from '@lody/shared/plugins/machine-rpc';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { Layer, Effect, Context, Deferred, Semaphore, Cause, Exit } from 'effect';
import { pluginManifestSchema, pluginIdSchema } from '@lody/shared/plugins/manifest-schema';
import { makePluginWorkflowHarness, type WorkflowContributions } from './plugin-workflow-harness';
import { PluginHost, sanitizePluginDiagnosticText, summarizePendingWork } from './plugin-host';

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
    changes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  }),
  z.strictObject({
    action: z.literal('configure'),
    pluginId: pluginIdSchema,
    key: z.string(),
    value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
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
      type RegistryIssue = {
        phase?: 'start_failed' | 'cleanup_failed';
        lastError: PluginLastError;
      };
      const catalog = join(root, 'catalog.json');
      const items = new Map<string, Item>(),
        registryIssues = new Map<string, RegistryIssue>();
      const makeLastError = (stage: PluginErrorStage, error: unknown): PluginLastError => ({
        stage,
        message: sanitizePluginDiagnosticText(error),
        at: new Date().toISOString(),
      });
      const recordIssue = (
        id: string,
        stage: PluginErrorStage,
        error: unknown,
        phase?: RegistryIssue['phase']
      ): PluginLastError => {
        const lastError = makeLastError(stage, error);
        registryIssues.set(id, { ...(phase ? { phase } : {}), lastError });
        host.recordLog(id, stage, lastError.message);
        return lastError;
      };
      const isFenced = (id: string) => {
        const status = host.inspect(id);
        const wf = workflow.inspect(id);
        return (
          status.phase === 'draining' ||
          status.phase === 'closing' ||
          status.phase === 'cleanup_failed' ||
          wf.closing ||
          wf.unreleasedProcesses > 0
        );
      };
      const disable = (id: string) =>
        Effect.gen(function* () {
          const [wfExit, hostExit] = yield* Effect.all([
            Effect.exit(workflow.remove(id)),
            Effect.exit(host.disable(id)),
          ]);
          if (Exit.isFailure(wfExit)) {
            const reason = Cause.squash(wfExit.cause);
            const unreleased = workflow.inspect(id).unreleasedProcesses > 0;
            recordIssue(
              id,
              unreleased ? 'cleanup' : 'workflow',
              reason,
              unreleased ? 'cleanup_failed' : undefined
            );
          }
          if (Exit.isFailure(hostExit)) return yield* Effect.failCause(hostExit.cause);
          if (Exit.isFailure(wfExit)) return yield* Effect.failCause(wfExit.cause);
        });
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
                recordIssue(id, 'catalog', 'Catalog persistence failed');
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
        ).pipe(
          Effect.tapError((e) =>
            Effect.sync(() => {
              if (!(e instanceof MissingPluginConfiguration))
                recordIssue(pluginId, 'configuration', e, 'start_failed');
            })
          )
        );
        yield* io(() => mkdir(dataDir, { recursive: true, mode: 0o700 }));
        const definition = internalExtensions.get(pluginId);
        if (!definition) {
          const err = new Error('Unknown internal extension');
          recordIssue(pluginId, 'start', err, 'start_failed');
          return yield* Effect.fail(err);
        }
        const qualify = (id: string) => `plugin:${pluginId}:${id}`;
        const rows: WorkflowContributions = {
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
        const replaced = yield* workflow.install(pluginId, rows, config).pipe(
          Effect.tapError((e) =>
            Effect.sync(() => {
              const unreleased = workflow.inspect(pluginId).unreleasedProcesses > 0;
              recordIssue(
                pluginId,
                unreleased ? 'cleanup' : 'workflow',
                e,
                unreleased ? 'cleanup_failed' : 'start_failed'
              );
            })
          )
        );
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
      const buildInspection = Effect.fnUntraced(function* (id: string, item: Item) {
        const manifest = item.current.manifest;
        const status = host.inspect(id);
        const wf = workflow.inspect(id);
        const regIssue = registryIssues.get(id);
        const clientPreferences = Object.fromEntries(
          Object.entries(item.preferences ?? {}).filter(([k]) => {
            const f = manifest.config?.[k];
            return f && f.type !== 'secret' && f.scope !== 'machine';
          })
        );
        const cfg = machineConfig(manifest, workspaceId, machineId, vault);
        const machinePreferences = yield* io(() => cfg.readNonSecretMachineValues());
        const preferences = { ...clientPreferences, ...machinePreferences };
        const configured = yield* io(() => cfg.configured(clientPreferences));
        const missingFields = Object.entries(manifest.config ?? {})
          .filter(([, f]) => f.scope !== 'project' && f.required)
          .map(([k]) => k)
          .filter((k) => !configured.includes(k));
        const hasConfig = Object.keys(manifest.config ?? {}).length > 0;
        const pendingWork = summarizePendingWork([
          ...status.pendingWork,
          ...(wf.closing && wf.activeSessions > 0 ? [`acp-session (${wf.activeSessions})`] : []),
          ...(wf.unreleasedProcesses > 0 ? [`mcp-subprocess (${wf.unreleasedProcesses})`] : []),
        ]);
        let phase: PluginLifecyclePhase;
        let lifecycle: string;
        if (
          status.phase === 'draining' ||
          status.phase === 'closing' ||
          status.phase === 'cleanup_failed'
        ) {
          phase = status.phase;
          lifecycle = status.lifecycle;
        } else if (wf.unreleasedProcesses > 0) {
          phase = 'cleanup_failed';
          lifecycle = 'Faulted';
        } else if (wf.closing) {
          phase = 'closing';
          lifecycle = 'Stopping';
        } else if (
          status.phase === 'starting' ||
          status.phase === 'running' ||
          status.phase === 'faulted'
        ) {
          phase = status.phase;
          lifecycle = status.lifecycle;
        } else if (item.pendingConfiguration || (item.enabled && missingFields.length > 0)) {
          phase = 'pending_configuration';
          lifecycle = 'PendingConfiguration';
        } else if (status.phase === 'start_failed' || regIssue?.phase === 'start_failed') {
          phase = 'start_failed';
          lifecycle = 'Faulted';
        } else if (!item.enabled) {
          phase = 'disabled';
          lifecycle = 'Disabled';
        } else {
          phase = 'faulted';
          lifecycle = 'Faulted';
        }
        const lastError = status.lastError ?? regIssue?.lastError;
        const restartBlocker: PluginRestartBlocker | undefined =
          status.restartBlocker ??
          (wf.unreleasedProcesses > 0
            ? { code: 'cleanup_failed' }
            : wf.closing
              ? { code: 'closing' }
              : phase === 'pending_configuration' ||
                  (missingFields.length > 0 && (item.enabled || phase === 'start_failed'))
                ? {
                    code: 'missing_configuration',
                    ...(missingFields.length > 0 ? { missingFields } : {}),
                  }
                : undefined);
        const retryStart: PluginRecoveryAction = item.enabled ? 'reload' : 'enable';
        let recoveryActions: PluginRecoveryAction[];
        if (restartBlocker?.code === 'retired_cleanup_failed') {
          recoveryActions = ['restart_daemon'];
        } else if (restartBlocker?.code === 'cleanup_failed') {
          recoveryActions = item.enabled
            ? ['reload', 'disable', 'restart_daemon']
            : ['disable', 'enable', 'restart_daemon'];
        } else if (restartBlocker?.code === 'pending_work') {
          recoveryActions = ['wait_pending_work', 'restart_daemon'];
        } else if (restartBlocker?.code === 'closing') {
          recoveryActions = ['wait_cleanup', 'restart_daemon'];
        } else if (restartBlocker?.code === 'missing_configuration') {
          recoveryActions = item.enabled ? ['configure', 'disable'] : ['configure'];
        } else if (phase === 'start_failed' || phase === 'faulted') {
          recoveryActions = [...(hasConfig ? (['configure'] as const) : []), retryStart, 'disable'];
        } else if (phase === 'running' && lastError) {
          recoveryActions = [...(hasConfig ? (['configure'] as const) : []), 'reload'];
        } else {
          recoveryActions = [];
        }
        const diagnosticsList: string[] = [];
        if (phase === 'draining') {
          diagnosticsList.push(
            `Draining unfinished work (${pendingWork.join(', ') || 'in-flight callbacks'}); authority is revoked and replacement waits for completion.`
          );
        } else if (phase === 'closing') {
          diagnosticsList.push(
            `Cleanup in progress (${pendingWork.join(', ') || 'cleanup'}); replacement waits for cleanup to finish.`
          );
        } else if (phase === 'cleanup_failed') {
          diagnosticsList.push(
            restartBlocker?.code === 'retired_cleanup_failed'
              ? 'Cleanup failed in a retired host; generation remains fenced until daemon restart.'
              : 'Cleanup failed; generation remains fenced until cleanup retry succeeds.'
          );
        }
        if (restartBlocker?.code === 'missing_configuration') {
          diagnosticsList.push(
            missingFields.length > 0
              ? `Missing required configuration: ${missingFields.join(', ')}.`
              : 'Missing required configuration.'
          );
        }
        if (lastError) {
          diagnosticsList.push(
            `[${lastError.stage}] ${lastError.message}${lastError.code ? ` (${lastError.code})` : ''}`
          );
        }
        const logs = (yield* host.logs(id)).slice(-500);
        return {
          ...status,
          lifecycle,
          phase,
          manifest,
          clientDigest: item.current.clientDigest,
          preferences,
          configured,
          pendingWork,
          lastError,
          restartBlocker,
          recoveryActions,
          logs,
          diagnostics: [...new Set(diagnosticsList)],
        };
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
            return yield* buildInspection(id, old);
          }
          if (r.action === 'remove') {
            const [hostExit, wfExit] = yield* Effect.all([
              Effect.exit(host.remove(id)),
              Effect.exit(workflow.remove(id)),
            ]);
            if (Exit.isFailure(hostExit)) return yield* Effect.failCause(hostExit.cause);
            if (Exit.isFailure(wfExit)) return yield* Effect.failCause(wfExit.cause);
            if (r.purgeData) {
              if (!state) return yield* Effect.fail(new Error('Plugin state store unavailable'));
              yield* io(async () => {
                state.purge(id);
                await rm(join(root, 'data', id), { recursive: true, force: true });
              });
            }
            yield* commit(id, undefined);
            registryIssues.delete(id);
            return { pluginId: id, removed: true };
          }
          if (r.action === 'logs') {
            const inspected = yield* buildInspection(id, old);
            return {
              logs: [
                ...inspected.logs,
                ...inspected.diagnostics.filter(
                  (line) => !inspected.logs.some((logLine) => logLine.includes(line))
                ),
              ],
            };
          }
          let item: Item;
          if (r.action === 'disable') {
            item = {
              ...old,
              declaredGrant: undefined,
              enabled: false,
              pendingConfiguration: false,
            };
            yield* commit(id, item);
            yield* disable(id);
            registryIssues.delete(id);
            host.clearDiagnostics(id);
            host.recordLog(id, 'stop', 'Extension disabled');
            return {
              pluginId: id,
              enabled: false,
              pendingConfiguration: false,
              clientDigest: item.current.clientDigest,
            };
          } else if (
            r.action === 'configure' ||
            r.action === 'configure-many' ||
            r.action === 'enable'
          ) {
            item = { ...old, enabled: r.action === 'enable' || old.enabled };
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
                  const isOptionalEmptyClear =
                    value === '' &&
                    !field.required &&
                    (field.type === 'secret' || field.type === 'string' || field.type === 'number');
                  if (value === null || isOptionalEmptyClear) {
                    const hasDefault = 'default' in field && field.default !== undefined;
                    if (!projectId && item.enabled && field.required && !hasDefault) {
                      throw new Error(`Cannot clear required configuration: ${key}`);
                    }
                    return { key, field, clear: true as const, value: null };
                  }
                  return { key, field, clear: false as const, value: valueFor(field, value) };
                }),
            });
            for (const entry of validated) {
              const { key, field } = entry;
              if (field.type === 'secret' || field.scope === 'machine') {
                if (entry.clear) {
                  yield* io(() =>
                    machineConfig(manifest, workspaceId, machineId, vault).remove(key, {
                      enabled: item.enabled,
                    })
                  );
                } else {
                  yield* io(() =>
                    machineConfig(manifest, workspaceId, machineId, vault).set(key, entry.value)
                  );
                }
              } else if (field.scope === 'project') {
                continue;
              } else if (entry.clear) {
                if (item.preferences && Object.hasOwn(item.preferences, key)) {
                  const nextPreferences = { ...item.preferences };
                  delete nextPreferences[key];
                  item.preferences =
                    Object.keys(nextPreferences).length > 0 ? nextPreferences : undefined;
                }
              } else {
                item.preferences = { ...item.preferences, [key]: entry.value };
              }
            }
            if ('projectId' in r && r.projectId) {
              if (!projectStore)
                return yield* Effect.fail(Error('Project configuration unavailable'));
              const project = r.projectId;
              yield* io(() =>
                projectStore(
                  manifest,
                  project,
                  Object.fromEntries(validated.map((x) => [x.key, x.clear ? null : x.value])),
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
            item = { ...old, enabled: old.enabled };
          }
          const restoreCommitted = Effect.gen(function* () {
            if (isFenced(id)) return;
            if (old.enabled && !old.pendingConfiguration) {
              if (r.action !== 'reload') yield* launch(old);
            } else {
              yield* disable(id);
            }
          }).pipe(
            Effect.catchCause(() =>
              Effect.sync(() => warn(`Plugin ${id} runtime restoration failed`))
            )
          );
          if (item.enabled) {
            yield* launch(item, old.current.manifest.version).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  item.pendingConfiguration = false;
                })
              ),
              Effect.catch((e) => {
                if (e instanceof MissingPluginConfiguration) {
                  item.pendingConfiguration = true;
                  registryIssues.delete(id);
                  host.clearDiagnostics(id);
                  host.recordLog(id, 'configuration', sanitizePluginDiagnosticText(e));
                  return old.enabled && !old.pendingConfiguration ? disable(id) : Effect.void;
                }
                const captured =
                  host.inspect(id).lastError ??
                  registryIssues.get(id)?.lastError ??
                  makeLastError('start', e);
                const persistPreferences =
                  old.pendingConfiguration || (!old.enabled && item.preferences !== old.preferences)
                    ? commit(id, {
                        ...old,
                        preferences: item.preferences,
                        pendingConfiguration: false,
                      }).pipe(Effect.catch(() => Effect.void))
                    : Effect.void;
                return persistPreferences.pipe(
                  Effect.andThen(restoreCommitted),
                  Effect.tap(() =>
                    Effect.sync(() => {
                      const post = host.inspect(id);
                      if (!post.lastError) {
                        registryIssues.set(id, {
                          ...(post.phase === 'running' || isFenced(id)
                            ? {}
                            : { phase: 'start_failed' }),
                          lastError: captured,
                        });
                      }
                    })
                  ),
                  Effect.andThen(Effect.fail(e))
                );
              })
            );
          }
          yield* commit(id, item).pipe(Effect.tapError(() => restoreCommitted));
          if (!item.pendingConfiguration) registryIssues.delete(id);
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
            const clientDigest =
              'clientDigest' in definition && typeof definition.clientDigest === 'string'
                ? definition.clientDigest
                : undefined;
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
                ...(clientDigest !== undefined ? { clientDigest } : {}),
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
                    const err = Cause.squash(c);
                    if (err instanceof MissingPluginConfiguration) {
                      item.pendingConfiguration = true;
                      host.recordLog(id, 'configuration', sanitizePluginDiagnosticText(err));
                    } else {
                      if (!host.inspect(id).lastError && !registryIssues.has(id)) {
                        recordIssue(id, 'start', err, 'start_failed');
                      }
                      warn(`Plugin ${id} failed to start`);
                    }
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
          if (clientDigest !== item.current.clientDigest)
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
