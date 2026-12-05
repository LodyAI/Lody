import { useTranslation } from 'react-i18next';
import { useState, useRef, type FormEvent } from 'react';
import { Button } from '@lody/ui/button';
import { Dialog } from '@/ui/dialog';
import { pluginCapabilities } from '@lody/shared/plugins/capabilities';
import {
  activatePluginTheme,
  deactivatePluginTheme,
  isPluginThemeActive,
  subscribePluginPalette,
} from '../../plugins/appearance';
import { pluginSafeMode } from '../../plugins/safe-mode';
import type { ClientCatalogInstallation } from '../../plugins/client-host-provider';
import { useVisibleLocalProjects } from '@/hooks/use-visible-local-projects';
import type { WorkspaceId } from '@lody/shared';
import { WorkflowSharingSetting } from './workflow-sharing-setting';
import type { PluginManifest } from '@lody/shared/plugins/manifest-schema';
import { useSyncExternalStore } from 'react';
import { useWorkspaceClientPlugins } from '../../plugins/client-host-provider';
import { PluginInstallationSettings } from '../../plugins/shell-surfaces';
type Value = string | number | boolean;
export interface PluginInspection {
  manifest: PluginManifest;
  lifecycle: string;
  pid?: number;
  clientDigest?: string;
  registrations: readonly string[];
  diagnostics: readonly string[];
  logs: readonly string[];
  /** Never include machine secrets; configured contains their names only. */
  preferences: Readonly<Record<string, Value>>;
  projectValues?: Readonly<Record<string, Readonly<Record<string, Value>>>>;
  configured: readonly string[];
}
export type InspectorAction = 'enable' | 'configure' | 'disable' | 'reload';
export function PluginInspector({
  inspection: p,
  projects,
  canControl,
  clientConfig,
  perform,
}: {
  inspection: PluginInspection;
  projects?: readonly { id: string; name: string }[];
  canControl: boolean;
  clientConfig?: boolean;
  perform: (
    action: InspectorAction,
    changes?: Record<string, Value>,
    projectId?: string
  ) => Promise<void>;
}) {
  return (
    <Inspection
      key={JSON.stringify([p.manifest.id, p.clientDigest])}
      projects={projects}
      inspection={p}
      clientConfig={clientConfig}
      canControl={canControl}
      perform={perform}
    />
  );
}
function Inspection({
  inspection: p,
  projects,
  canControl,
  clientConfig,
  perform,
}: Parameters<typeof PluginInspector>[0]) {
  const { t } = useTranslation();
  const dirty = useRef(new Set<string>());
  const [form, setForm] = useState<'enable' | 'configure'>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [projectId, setProjectId] = useState('');
  const activeProject = form === 'configure' ? projectId : '';
  const preferences = activeProject ? (p.projectValues?.[activeProject] ?? {}) : p.preferences;
  const configured = activeProject ? Object.keys(preferences) : p.configured;
  const fields = Object.entries(p.manifest.config ?? {}).filter(
    ([, f]) =>
      (canControl || (clientConfig && f.scope === 'client') || f.scope === 'project') &&
      (f.scope === 'project') === Boolean(activeProject)
  );
  const shown = fields.filter(
    ([k, f]) =>
      form !== 'enable' ||
      p.manifest.onboarding?.fields.includes(k) ||
      (f.required && !configured.includes(k))
  );
  async function run(action: InspectorAction, changes?: Record<string, Value>) {
    setBusy(true);
    setError('');
    try {
      await perform(
        action,
        changes,
        action === 'configure' ? activeProject || undefined : undefined
      );
      setForm(undefined);
      dirty.current.clear();
    } catch (e) {
      setError(e instanceof Error ? e.message : t('settings.plugins.failed'));
    } finally {
      setBusy(false);
    }
  }
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!form) return;
    const data = new FormData(e.currentTarget);
    const changes: Record<string, Value> = Object.create(null);
    for (const [k, f] of shown) {
      if (configured.includes(k) && !dirty.current.has(k)) continue;
      const v = data.get(k);
      if (f.type === 'boolean') changes[k] = v === 'on';
      else if (typeof v === 'string' && v !== '') changes[k] = f.type === 'number' ? Number(v) : v;
    }
    void run(form, changes);
  }
  return (
    <section aria-label={t('settings.plugins.inspector')}>
      <h2>{p.manifest.title}</h2>
      <p>
        {p.lifecycle}
        {p.pid !== undefined && ` · PID ${p.pid}`}
      </p>
      <p>
        {t('settings.plugins.caps')}{' '}
        {pluginCapabilities(p.manifest)
          .map((cap) => {
            const label = (
              {
                client: 'client',
                machine: 'machine',
                mcpServers: 'mcp',
                acpProviders: 'acp',
                secrets: 'secrets',
              } as Record<string, string>
            )[cap];
            return label ? t(`settings.plugins.${label}`) : cap;
          })
          .join(', ') || t('settings.plugins.declarative')}
      </p>
      <fieldset disabled={busy || pluginSafeMode()}>
        {canControl ? (
          <>
            <Button
              variant="secondary"
              onClick={() =>
                p.manifest.onboarding ||
                fields.some(([k, f]) => f.required && !configured.includes(k))
                  ? setForm('enable')
                  : void run('enable')
              }
            >
              {t('settings.plugins.enable')}
            </Button>
            <Button variant="secondary" onClick={() => setForm('configure')}>
              {t('settings.plugins.configure')}
            </Button>
            <Button variant="secondary" onClick={() => void run('reload')}>
              {t('settings.plugins.reload')}
            </Button>
            <Button variant="secondary" onClick={() => void run('disable')}>
              {t('settings.plugins.disable')}
            </Button>
          </>
        ) : (
          <>
            <p>{t('settings.plugins.localControl')}</p>
            <dl>
              {fields.flatMap(([key, field]) =>
                field.type === 'secret' || field.scope === 'machine'
                  ? []
                  : [
                      <div key={key}>
                        <dt>{field.label}</dt>
                        <dd>{String(p.preferences[key] ?? field.default ?? '—')}</dd>
                      </div>,
                    ]
              )}
            </dl>
          </>
        )}
        {!canControl && ((clientConfig && fields.length > 0) || !!projects?.length) && (
          <Button variant="secondary" onClick={() => setForm('configure')}>
            {t('settings.plugins.configure')}
          </Button>
        )}
        {(canControl || clientConfig || !!projects?.length) && form && (
          <Dialog.Root
            open
            onOpenChange={(open) => {
              if (!open && !busy) {
                dirty.current.clear();
                setForm(undefined);
              }
            }}
          >
            <Dialog.Content>
              <form
                key={JSON.stringify([form, activeProject])}
                onChange={(e) => {
                  const target = e.target;
                  if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement)
                    dirty.current.add(target.name);
                }}
                onSubmit={submit}
              >
                <Dialog.Title>
                  {form === 'enable'
                    ? (p.manifest.onboarding?.title ?? t('settings.plugins.setup'))
                    : t('settings.plugins.configuration')}
                </Dialog.Title>
                {form === 'enable' && <p>{p.manifest.onboarding?.summary}</p>}
                {form === 'configure' &&
                projects?.length &&
                Object.values(p.manifest.config ?? {}).some((f) => f.scope === 'project') ? (
                  <select
                    aria-label={t('settings.plugins.configuration')}
                    value={activeProject}
                    onChange={(e) => {
                      dirty.current.clear();
                      setProjectId(e.target.value);
                    }}
                  >
                    <option value="">{p.manifest.title}</option>
                    {projects.map((project) => (
                      <option key={project.id} value={project.id}>
                        {project.name}
                      </option>
                    ))}
                  </select>
                ) : null}
                {shown.map(([k, f]) => {
                  const value = f.type === 'secret' ? undefined : (preferences[k] ?? f.default);
                  const required = f.required && !configured.includes(k);
                  return (
                    <label key={k}>
                      {f.label}
                      {f.type === 'boolean' ? (
                        <input type="checkbox" name={k} defaultChecked={value === true} />
                      ) : f.type === 'select' ? (
                        <select name={k} required={required} defaultValue={String(value ?? '')}>
                          <option value="" />
                          {f.options.map((o) => (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          name={k}
                          type={
                            f.type === 'secret'
                              ? 'password'
                              : f.type === 'number'
                                ? 'number'
                                : 'text'
                          }
                          autoComplete={f.type === 'secret' ? 'new-password' : undefined}
                          defaultValue={String(value ?? '')}
                          required={required}
                          {...(f.type === 'number'
                            ? { min: f.min, max: f.max, step: f.step ?? 'any' }
                            : { placeholder: f.placeholder })}
                        />
                      )}{' '}
                      {f.description}
                    </label>
                  );
                })}
                {error && <p role="alert">{error}</p>}
                <Button variant="secondary" type="submit" disabled={busy}>
                  {form === 'enable'
                    ? t('settings.plugins.saveEnable')
                    : t('settings.plugins.save')}
                </Button>
                <Button
                  variant="secondary"
                  type="button"
                  onClick={() => {
                    dirty.current.clear();
                    setForm(undefined);
                  }}
                >
                  {t('settings.plugins.cancel')}
                </Button>
              </form>
            </Dialog.Content>
          </Dialog.Root>
        )}
      </fieldset>
      {error && !form && <p role="alert">{error}</p>}
      {Object.entries({
        [t('settings.plugins.registrations')]: p.registrations,
        [t('settings.plugins.diagnostics')]: p.diagnostics,
        [t('settings.plugins.logs')]: p.logs.slice(-500),
      }).map(([title, lines]) => (
        <details key={title}>
          <summary>{title}</summary>
          <pre>{lines.join('\n')}</pre>
        </details>
      ))}
    </section>
  );
}

export function WorkflowApproval({ entry }: { entry: ClientCatalogInstallation }) {
  const { t } = useTranslation();
  const owner = useWorkspaceClientPlugins();
  const { projects } = useVisibleLocalProjects({ workspaceId: entry.workspaceId as WorkspaceId });
  const [id, setId] = useState(''),
    [message, status] = useState(''),
    [busy, setBusy] = useState(false);
  const [role, setRole] = useState(''),
    [op, setOp] = useState<
      import('@lody/shared/plugins/machine-rpc').DeclaredWorkflowGrant['allowed_ops'][number]
    >(
      entry.dev.manifest.permissions?.includes('sessions.write')
        ? 'sessions.create'
        : 'sessions.respondInteraction'
    );
  const available = [...projects.values()].filter((p) => p.machine.id === entry.machineId);
  const change = async (action: 'grant' | 'revoke') => {
    if (
      !entry.workflowApproval ||
      !entry.workflowBinding ||
      !owner
        ?.installations()
        .some((i) => i.workflowApproval && i.workflowBinding === entry.workflowBinding) ||
      (action === 'grant' &&
        (!role || (id !== '*' && !available.some((p) => p.project.id === id)))) ||
      pluginSafeMode()
    )
      return;
    setBusy(true);
    try {
      await entry.workflowApproval(id, action, role === '*' || !role ? '*' : [role], [op]);
      status(
        action === 'grant'
          ? t('settings.plugins.workflowGranted')
          : t('settings.plugins.workflowRevoked')
      );
    } catch {
      status(t('settings.plugins.workflowFailed'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <fieldset disabled={busy || pluginSafeMode()}>
      <legend>{t('settings.plugins.workflowTitle')}</legend>
      {entry.declaredGrant && (
        <p>
          Active: {entry.declaredGrant.allowed_ops.join(', ')} · Projects:{' '}
          {JSON.stringify(entry.declaredGrant.allowed_project_ids)} · Roles:{' '}
          {JSON.stringify(entry.declaredGrant.allowed_role_ids)}
        </p>
      )}
      <label>
        {t('settings.plugins.workflowOperation')}{' '}
        <select value={op} onChange={(e) => setOp(e.target.value as typeof op)}>
          {(
            [
              'sessions.create',
              'sessions.send',
              'sessions.respondInteraction',
              'sessions.requestStop',
              'sessions.requestArchive',
              'sessionFork',
            ] as const
          )
            .filter((o) =>
              entry.dev.manifest.permissions?.includes(
                o === 'sessions.respondInteraction' ? 'sessions.approve' : 'sessions.write'
              )
            )
            .map((o) => (
              <option key={o}>{o}</option>
            ))}
        </select>
      </label>
      <label>
        {t('settings.plugins.workflowRole')}{' '}
        <select value={role} onChange={(e) => setRole(e.target.value)}>
          <option value="">{t('settings.plugins.workflowSelectRole')}</option>
          <option value="*">{t('settings.plugins.workflowAllRoles')}</option>
          {entry.dev.manifest.agentRoles?.map((r) => (
            <option key={r.id} value={`plugin:${entry.pluginId}:${r.id}`}>
              {r.name}
            </option>
          ))}
        </select>
      </label>
      <p>
        {t('settings.plugins.workflowScope', { plugin: entry.pluginId, machine: entry.machineId })}
      </p>
      <label>
        {t('settings.plugins.workflowProject')}{' '}
        <select
          value={id}
          onChange={(e) => {
            setId(e.target.value);
            status('');
          }}
        >
          <option value="">{t('settings.plugins.workflowSelect')}</option>
          <option value="*">{t('settings.plugins.workflowAllProjects')}</option>
          {available.map(({ project }) => (
            <option key={project.id} value={project.id}>
              {project.name} ({project.id})
            </option>
          ))}
        </select>
      </label>
      <Button
        disabled={!role || (id !== '*' && !available.some((p) => p.project.id === id))}
        onClick={() => void change('grant')}
      >
        {t('settings.plugins.workflowGrant')}
      </Button>
      <Button
        disabled={!entry.declaredGrant}
        variant="secondary"
        onClick={() => void change('revoke')}
      >
        {t('settings.plugins.workflowRevoke')}
      </Button>
      <p role="status">{message}</p>
    </fieldset>
  );
}
function ExtensionThemeToggle({
  entry,
  theme,
}: {
  entry: ClientCatalogInstallation;
  theme: NonNullable<PluginManifest['themes']>[number];
}) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  const active = useSyncExternalStore(
    subscribePluginPalette,
    () => isPluginThemeActive(entry, theme.id),
    () => false
  );
  return (
    <>
      <Button
        variant={active ? 'primary' : 'secondary'}
        aria-pressed={active}
        disabled={pluginSafeMode()}
        onClick={() => {
          try {
            if (active) deactivatePluginTheme(entry, theme.id);
            else activatePluginTheme(entry, theme.id);
            setFailed(false);
          } catch {
            setFailed(true);
          }
        }}
      >
        {theme.label}
      </Button>
      {failed && <span role="alert">{t('settings.plugins.themeUnavailable')}</span>}
    </>
  );
}

type PluginsSettingsProps = { pluginId?: string; page?: string; machineId?: string };
export function PluginsSettings(props: PluginsSettingsProps = {}) {
  const owner = useWorkspaceClientPlugins();
  if (!owner) return null;
  return <WorkspacePluginsSettings {...props} owner={owner} />;
}
function WorkspacePluginsSettings({
  pluginId,
  page,
  machineId,
  owner,
}: PluginsSettingsProps & { owner: NonNullable<ReturnType<typeof useWorkspaceClientPlugins>> }) {
  const { projects } = useVisibleLocalProjects();
  useSyncExternalStore(owner.subscribe, owner.snapshot, owner.snapshot);
  return (
    <>
      {!pluginId && !machineId && <WorkflowSharingSetting />}
      {owner
        .installations()
        .filter(
          (entry) =>
            (!pluginId || entry.pluginId === pluginId) &&
            (!machineId || entry.machineId === machineId)
        )
        .map((entry) => (
          <section key={JSON.stringify([entry.sourceKey, entry.pluginId])}>
            {entry.inspection ? (
              <PluginInspector
                inspection={{ ...entry.inspection, manifest: entry.dev.manifest }}
                projects={[...projects.values()]
                  .filter((project) => project.machineId === entry.machineId)
                  .map(({ project }) => ({ id: project.id, name: project.name }))}
                canControl={!!entry.control && entry.dev.owner}
                perform={async (action, changes, projectId) => {
                  if (!entry.control || !owner.installations().includes(entry) || !entry.dev.owner)
                    throw Error('Extension control unavailable');
                  await entry.control(action, changes, projectId);
                }}
              />
            ) : (
              <h2>{entry.dev.manifest.title}</h2>
            )}
            {entry.enabled &&
              entry.sourceKey === 'workspace' &&
              entry.dev.manifest.themes?.map((theme) => (
                <ExtensionThemeToggle key={theme.id} entry={entry} theme={theme} />
              ))}
            {entry.workflowApproval && <WorkflowApproval entry={entry} />}
            <PluginInstallationSettings entry={entry} page={page} />
          </section>
        ))}
    </>
  );
}
export function MachinePluginSettings({ machineId }: { machineId: string }) {
  return <PluginsSettings machineId={machineId} />;
}
