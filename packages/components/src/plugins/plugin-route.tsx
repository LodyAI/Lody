import { useAtomValue } from 'jotai';
import { internalExtensionsFeatureEnabledAtom } from '../atoms/settings';
import { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from '@tanstack/react-router';
import { useWorkspaceClientPlugins } from './client-host-provider';
import { pluginSafeMode } from './safe-mode';
import { RoutedSurface } from './shell-surfaces';
const idle = () => () => {};
const zero = () => 0;
type PluginRouteProps = {
  workspaceName: string;
  pluginId: string;
  id: string;
  kind: string;
  machineId?: string;
  projectId?: string;
  params: Record<string, string>;
  target?: object;
};
export function PluginRoute(p: PluginRouteProps) {
  const enabled = useAtomValue(internalExtensionsFeatureEnabledAtom);
  return enabled ? <EnabledPluginRoute {...p} /> : null;
}
function EnabledPluginRoute(p: PluginRouteProps) {
  const owner = useWorkspaceClientPlugins();
  const { t } = useTranslation();
  const revision = useSyncExternalStore(owner?.subscribe ?? idle, owner?.snapshot ?? zero, zero);
  const entry = owner?.routeInstallation(p.pluginId, p.machineId);
  const state = pluginSafeMode()
    ? 'safe_mode'
    : !owner || !revision
      ? 'resolving'
      : !entry
        ? owner.missingRouteState(p.pluginId, p.machineId)
        : !entry.enabled
          ? 'disabled'
          : entry.sourceKey !== 'workspace' && !owner.machineOnline(entry.dev.machineId)
            ? 'source_offline'
            : 'ready';
  const renderFallback = (
    status: 'safe_mode' | 'resolving' | 'not_installed' | 'disabled' | 'source_offline'
  ) => (
    <section role="status">
      {t(
        (
          {
            safe_mode: 'plugins.route.safeMode',
            resolving: 'plugins.route.resolving',
            not_installed: 'plugins.route.notInstalled',
            disabled: 'plugins.route.disabled',
            source_offline: 'plugins.route.sourceOffline',
          } as const
        )[status]
      )}
      {(status === 'disabled' || status === 'not_installed') && (
        <Link to="/$workspaceName/settings/plugins" params={{ workspaceName: p.workspaceName }}>
          {t('settings.plugins.title', 'Plugins')}
        </Link>
      )}
    </section>
  );
  if (!owner || state !== 'ready') return renderFallback(state === 'ready' ? 'resolving' : state);
  return (
    <RoutedSurface
      {...p}
      workspaceId={owner.workspaceId}
      target={
        p.target ??
        (p.projectId
          ? {
              project: {
                workspaceId: owner.workspaceId,
                machineId: p.machineId,
                projectId: p.projectId,
              },
            }
          : {})
      }
      fallback={renderFallback('not_installed')}
    />
  );
}
