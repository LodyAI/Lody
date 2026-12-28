import { useCallback, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import {
  getReadableAcpCapabilityCacheEntryForRuntimeOverrides,
  hasEmptyModelSelectOption,
  type AgentConfigMeta,
  type MachineAcpBinaryProgressMessage,
  type MachineAcpCapabilitiesRefreshResponse,
  type MachineViewMeta,
} from '@lody/shared';
import { toast } from '@/lib/toast';
import { formatLocalizedRelativeTime } from '@/lib/format-relative-time';
import type { AcpModelOptionsRefreshProgress } from '@/hooks/use-refresh-machine-acp-capabilities';

/** Refreshes one Provider; callbacks report runtime preparation and per-model option reads. */
export type ProviderRefreshHandler = (
  config: AgentConfigMeta,
  options?: {
    onModelOptionsProgress?: (progress: AcpModelOptionsRefreshProgress) => void;
    onBinaryProgress?: (progress: MachineAcpBinaryProgressMessage) => void;
  }
) => Promise<
  Pick<MachineAcpCapabilitiesRefreshResponse, 'success' | 'authRequired' | 'error' | 'capability'>
>;

// Rust 0.121.0's ordinary workspace RPC flattens provider errors to this text.
// Only a custom target makes the built-in-only limitation unambiguous.
export function customProbeLimitation(
  cliType: AgentConfigMeta['cliType'],
  error: string | null,
  t: TFunction
) {
  if (
    cliType !== 'custom' ||
    error !==
      'request_failed: Could not run the built-in provider. Check the saved configuration, runtime and sign-in method.'
  )
    return null;
  return t(
    'settings.agent.provider.customProbeUnsupported',
    'This machine only supports remote checks for built-in agents. To test a custom command, switch this machine to the TypeScript CLI.'
  );
}

/** When this machine last read a usable model list for the Provider, if it has one. */
export function previousModelListTime(
  machine: MachineViewMeta | null | undefined,
  config: AgentConfigMeta
) {
  if (!machine || machine.id !== config.machineId) return;
  const cached = getReadableAcpCapabilityCacheEntryForRuntimeOverrides(
    machine.acpCapabilities?.[config.id],
    config.runtimeOverrides
  );
  if (
    !cached ||
    cached.cliType !== config.cliType ||
    cached.agentType !== config.agentType ||
    !Number.isFinite(cached.fetchedAt) ||
    cached.fetchedAt <= 0 ||
    hasEmptyModelSelectOption(cached.configOptions)
  )
    return;
  // Registry and custom providers expose their models through config options.
  // Builtin picker defaults can also exist without a cached model list.
  if (
    cached.models.length ||
    cached.configOptions?.some(
      (option) =>
        option.type === 'select' && option.category === 'model' && option.options.length > 0
    )
  )
    return cached.fetchedAt;
}

const providerKey = (config: Pick<AgentConfigMeta, 'id' | 'machineId'>) =>
  `${config.machineId}\u0000${config.id}`;

/**
 * One Provider's "refresh models and modes" action with its feedback, shared by
 * the Settings Provider row and the composer's Agent list. Busy state and model
 * progress belong to the Provider that started them, so switching the selection
 * mid-refresh never shows another Provider as refreshing.
 */
export function useProviderRefresh({
  config,
  machine,
  onRefresh,
}: {
  config: AgentConfigMeta | null | undefined;
  machine: MachineViewMeta | null | undefined;
  onRefresh: ProviderRefreshHandler | undefined;
}) {
  const { t } = useTranslation();
  const [running, setRunning] = useState<{
    key: string;
    progress: AcpModelOptionsRefreshProgress | null;
    runtimeProgress: MachineAcpBinaryProgressMessage | null;
  } | null>(null);
  const inFlight = useRef(new Set<string>());
  const key = config ? providerKey(config) : null;
  const refreshing = key !== null && running?.key === key;

  const refresh = useCallback(async () => {
    if (!onRefresh || !config) return;
    const target = providerKey(config);
    if (inFlight.current.has(target)) return;
    inFlight.current.add(target);
    setRunning({ key: target, progress: null, runtimeProgress: null });
    try {
      const result = await onRefresh(config, {
        onModelOptionsProgress: (progress) =>
          setRunning((current) => (current?.key === target ? { ...current, progress } : current)),
        onBinaryProgress: (runtimeProgress) =>
          setRunning((current) =>
            current?.key === target ? { ...current, runtimeProgress } : current
          ),
      });
      if (result.authRequired) {
        throw new Error(
          t(
            'settings.agent.provider.refreshSignIn',
            'Sign in to this provider on the selected machine, then refresh again.'
          )
        );
      }
      if (!result.success) {
        throw new Error(result.error || t('agents.acpCapabilities.refreshError', 'Refresh failed'));
      }
      if (hasEmptyModelSelectOption(result.capability?.configOptions)) {
        throw new Error(
          t(
            'settings.agent.provider.refreshEmptyCatalog',
            'The provider returned no usable models. Try again.'
          )
        );
      }
      toast.success(
        t('settings.agent.provider.refreshSuccess', 'Refreshed {{name}}', { name: config.name })
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const reason = customProbeLimitation(config.cliType, message, t) ?? message;
      const previousTime = previousModelListTime(machine, config);
      const previous =
        previousTime === undefined
          ? null
          : t('settings.agent.provider.previousModelList', 'Previous model list cached {{ago}}.', {
              ago: formatLocalizedRelativeTime(previousTime, t),
            });
      toast.error(
        t('settings.agent.provider.refreshFailed', 'Failed to refresh {{agent}}', {
          agent: config.name,
        }),
        {
          description: previous ? (
            <>
              {reason}
              <br />
              {previous}
            </>
          ) : (
            reason
          ),
        }
      );
    } finally {
      inFlight.current.delete(target);
      setRunning((current) => (current?.key === target ? null : current));
    }
  }, [config, machine, onRefresh, t]);

  return {
    refreshing,
    modelProgress: refreshing ? (running?.progress ?? null) : null,
    runtimeProgress: refreshing ? (running?.runtimeProgress ?? null) : null,
    refresh,
  };
}
