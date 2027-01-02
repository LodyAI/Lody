import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { Select } from '@lody/ui/select';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import type { WorkspaceId } from '@lody/shared';
import type { DeclaredWorkflowGrant } from '@lody/shared/plugins/machine-rpc';
import { useVisibleLocalProjects } from '@/hooks/use-visible-local-projects';
import {
  useWorkspaceClientPlugins,
  type ClientCatalogInstallation,
} from '../../plugins/client-host-provider';
import { pluginSafeMode } from '../../plugins/safe-mode';
import { CompactRow, CompactSection } from './compact-layout';
import { settingsSurface } from './surface';

const styles = stylex.create({
  metaLine: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  /** A workflow grant's actions close its group; the status reads first, at the start. */
  workflowActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: space[1.5],
    paddingInline: space[4],
    paddingBlock: space[2],
  },
  workflowStatus: { marginInlineEnd: 'auto' },
});

export function WorkflowApproval({
  entry,
  machineName,
}: {
  entry: ClientCatalogInstallation;
  machineName?: string;
}) {
  const { t } = useTranslation();
  const owner = useWorkspaceClientPlugins();
  const { projects } = useVisibleLocalProjects({ workspaceId: entry.workspaceId as WorkspaceId });
  const [id, setId] = useState('');
  const [message, status] = useState('');
  const [busy, setBusy] = useState(false);
  const [role, setRole] = useState('');
  const [op, setOp] = useState<DeclaredWorkflowGrant['allowed_ops'][number]>(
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
  const locked = busy || pluginSafeMode();
  const operationItems = (
    [
      'sessions.create',
      'sessions.send',
      'sessions.respondInteraction',
      'sessions.requestStop',
      'sessions.requestArchive',
      'sessionFork',
    ] as const
  )
    .filter((candidate) =>
      entry.dev.manifest.permissions?.includes(
        candidate === 'sessions.respondInteraction' ? 'sessions.approve' : 'sessions.write'
      )
    )
    .map((candidate) => ({ value: candidate, label: candidate }));
  const manifestRoles = entry.dev.manifest.agentRoles ?? [];
  const roleItems = [
    { value: '', label: t('settings.plugins.workflowSelectRole') },
    { value: '*', label: t('settings.plugins.workflowAllRoles') },
    ...manifestRoles.map((item) => ({
      value: `plugin:${entry.pluginId}:${item.id}`,
      label: item.name,
    })),
  ];
  const projectItems = [
    { value: '', label: t('settings.plugins.workflowSelect') },
    { value: '*', label: t('settings.plugins.workflowAllProjects') },
    ...available.map(({ project }) => ({
      value: project.id,
      label: `${project.name} (${project.id})`,
    })),
  ];
  const grantable = Boolean(role) && (id === '*' || available.some((p) => p.project.id === id));
  const labelId = (part: string) => `plugin-workflow-${entry.pluginId}-${part}`;

  const activeGrantText = entry.declaredGrant
    ? t(
        'settings.plugins.workflowActiveGrant',
        'Active: {{operations}} · Projects: {{projects}} · Roles: {{roles}}',
        {
          operations: entry.declaredGrant.allowed_ops.join(', '),
          projects:
            entry.declaredGrant.allowed_project_ids === '*'
              ? t('settings.plugins.workflowAllProjects')
              : entry.declaredGrant.allowed_project_ids
                  .map(
                    (projectId) =>
                      available.find(({ project }) => project.id === projectId)?.project.name ??
                      projectId
                  )
                  .join(', '),
          roles:
            entry.declaredGrant.allowed_role_ids === '*'
              ? t('settings.plugins.workflowAllRoles')
              : entry.declaredGrant.allowed_role_ids
                  .map(
                    (roleId) =>
                      manifestRoles.find(
                        (item) =>
                          roleId === item.id || roleId === `plugin:${entry.pluginId}:${item.id}`
                      )?.name ?? roleId
                  )
                  .join(', '),
        }
      )
    : null;

  return (
    <CompactSection
      boxed
      title={t('settings.plugins.workflowTitle')}
      description={t('settings.plugins.workflowScope', {
        plugin: entry.pluginId,
        machine: machineName ?? entry.machineId,
      })}
    >
      {activeGrantText ? (
        <p {...stylex.props(settingsSurface.cardNote)}>{activeGrantText}</p>
      ) : null}
      <CompactRow label={t('settings.plugins.workflowOperation')} labelId={labelId('operation')}>
        <Select.Root
          items={operationItems}
          value={op}
          disabled={locked}
          onValueChange={(next) => {
            if (next) setOp(next as typeof op);
          }}
        >
          <Select.Trigger aria-labelledby={labelId('operation')}>
            <Select.Value />
          </Select.Trigger>
          <Select.Content>
            {operationItems.map((item) => (
              <Select.Item key={item.value} value={item.value}>
                {item.label}
              </Select.Item>
            ))}
          </Select.Content>
        </Select.Root>
      </CompactRow>
      <CompactRow label={t('settings.plugins.workflowRole')} labelId={labelId('role')}>
        <Select.Root
          items={roleItems}
          value={role}
          disabled={locked}
          onValueChange={(next) => setRole(next ?? '')}
        >
          <Select.Trigger aria-labelledby={labelId('role')}>
            <Select.Value />
          </Select.Trigger>
          <Select.Content>
            {roleItems.map((item) => (
              <Select.Item key={item.value} value={item.value}>
                {item.label}
              </Select.Item>
            ))}
          </Select.Content>
        </Select.Root>
      </CompactRow>
      <CompactRow label={t('settings.plugins.workflowProject')} labelId={labelId('project')}>
        <Select.Root
          items={projectItems}
          value={id}
          disabled={locked}
          onValueChange={(next) => {
            setId(next ?? '');
            status('');
          }}
        >
          <Select.Trigger aria-labelledby={labelId('project')}>
            <Select.Value />
          </Select.Trigger>
          <Select.Content>
            {projectItems.map((item) => (
              <Select.Item key={item.value} value={item.value}>
                {item.label}
              </Select.Item>
            ))}
          </Select.Content>
        </Select.Root>
      </CompactRow>
      <div {...stylex.props(styles.workflowActions)}>
        <p role="status" {...stylex.props(styles.metaLine, styles.workflowStatus)}>
          {message}
        </p>
        <Button
          size="small"
          variant="primary"
          disabled={locked || !grantable}
          onClick={() => void change('grant')}
        >
          {t('settings.plugins.workflowGrant')}
        </Button>
        <Button
          size="small"
          variant="secondary"
          disabled={locked || !entry.declaredGrant}
          onClick={() => void change('revoke')}
        >
          {t('settings.plugins.workflowRevoke')}
        </Button>
      </div>
    </CompactSection>
  );
}
