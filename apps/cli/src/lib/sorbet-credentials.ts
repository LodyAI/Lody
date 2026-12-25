import { join } from 'node:path';
import '@/agent/sorbet-oauth-flows';
import {
  openSorbetControl,
  type PluginScanDiagnostic,
  type PluginScanResult,
  type SorbetHostSettings,
} from '@sorbetai/control';
import type { AgentConfigId, MachineId } from '@lody/shared';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import {
  SorbetPluginScanResultSchema,
  SorbetPluginsConfigSchema,
  type SorbetConfigurableProvider,
  type SorbetConfigurePluginEntryInput,
  type SorbetCustomProviderAuthMode,
  type SorbetCustomProviderEdit,
  type SorbetCustomProviderInput,
  type SorbetCustomProviderKind,
  type SorbetHostSettingsUpdate,
  type SorbetLocalGatewayProbeResult,
  type SorbetPluginScanOptions,
  type SorbetPluginsConfig,
} from '@lody/shared/local-machine-rpc';
import type { LoroDocumentManager } from '@/lib/loro/doc';

export type { SorbetHostSettings, SorbetHostSettingsUpdate };

/**
 * The wire patch's `null` means delete: control's merge has no removal
 * spelling of its own, but an explicit `undefined` key survives its schema
 * decode and erases the stored field. Omitted keys still merge untouched.
 */
function clearablePatch(
  patch: SorbetHostSettingsUpdate
): Parameters<Awaited<ReturnType<typeof openSorbetControl>>['hostSettings']['update']>[0] {
  const translated: Record<string, unknown> = { ...patch };
  for (const key of ['locale', 'defaultModel', 'approvalReviewer', 'defaultChildModel'] as const) {
    if (translated[key] === null) translated[key] = undefined;
  }
  return translated as never;
}

export interface HostSettingsReplyOptions {
  includeHarnessFeedback?: boolean;
  includeLocale?: boolean;
  includeTools?: boolean;
}

// Legacy clients strictly validate settings replies and reject new keys.
function settingsReply(
  {
    sandboxMode,
    permissionModeCeiling,
    network,
    defaultModel,
    approvalReviewer,
    defaultChildModel,
    harnessFeedback,
    locale,
    tools,
  }: SorbetHostSettings,
  options: HostSettingsReplyOptions
) {
  return {
    ...(sandboxMode !== undefined ? { sandboxMode } : {}),
    ...(permissionModeCeiling !== undefined ? { permissionModeCeiling } : {}),
    ...(network !== undefined ? { network } : {}),
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(approvalReviewer !== undefined ? { approvalReviewer } : {}),
    ...(defaultChildModel !== undefined ? { defaultChildModel } : {}),
    ...(options.includeHarnessFeedback
      ? { harnessFeedback: harnessFeedback ?? { enabled: false } }
      : {}),
    ...(options.includeLocale && locale !== undefined ? { locale } : {}),
    ...(options.includeTools && tools !== undefined ? { tools } : {}),
  };
}

function projectPluginDiagnostic(diagnostic: PluginScanDiagnostic) {
  return {
    severity: diagnostic.severity,
    code: diagnostic.code,
    message: diagnostic.message,
    ...(diagnostic.sourceId !== undefined ? { sourceId: diagnostic.sourceId } : {}),
    ...(diagnostic.entryId !== undefined ? { entryId: diagnostic.entryId } : {}),
    ...(diagnostic.path !== undefined ? { path: diagnostic.path } : {}),
  };
}

// Project Sorbet's plugin scan onto the strict wire schema. Legacy v1 clients
// do not send `includeCompatibility` and reject `'degraded'` or `compatibility`,
// so downgrade those fields unless the caller explicitly opts into v2.
function projectPluginScanResult(
  scan: PluginScanResult,
  options?: { includeCompatibility?: boolean }
) {
  const includeCompatibility = options?.includeCompatibility === true;
  return {
    dataDirectory: scan.dataDirectory,
    ...(scan.workspace !== undefined ? { workspace: scan.workspace } : {}),
    config: scan.config,
    sources: scan.sources.map((source) => ({
      id: source.id,
      kind: source.kind,
      ecosystem: source.ecosystem,
      entryPrefix: source.entryPrefix,
      path: source.path,
      canonicalPath: source.canonicalPath,
      enabled: source.enabled,
      exists: source.exists,
      ...(source.deduplicatedBy !== undefined ? { deduplicatedBy: source.deduplicatedBy } : {}),
    })),
    entries: scan.entries.map((entry) => ({
      entryId: entry.entryId,
      sourceId: entry.sourceId,
      ecosystem: entry.ecosystem,
      format: entry.format,
      name: entry.name,
      version: entry.version,
      ...(entry.description !== undefined ? { description: entry.description } : {}),
      path: entry.path,
      entrypoints: [...entry.entrypoints],
      skillDirectories: [...entry.skillDirectories],
      hasLocalNodeModules: entry.hasLocalNodeModules,
      ...(entry.configuredEnabled !== undefined
        ? { configuredEnabled: entry.configuredEnabled }
        : {}),
      effectiveEnabled: entry.effectiveEnabled,
      ...(entry.config !== undefined ? { config: entry.config } : {}),
      status: includeCompatibility
        ? entry.status
        : entry.status === 'invalid'
          ? ('invalid' as const)
          : ('ready' as const),
      ...(includeCompatibility && entry.compatibility !== undefined
        ? {
            compatibility: {
              source: entry.compatibility.source,
              degradedSurfaces: entry.compatibility.degradedSurfaces.map((surface) => ({
                namespace: surface.namespace,
                member: surface.member,
                surface: surface.surface,
                code: surface.code,
                message: surface.message,
                ...(surface.filePath !== undefined ? { filePath: surface.filePath } : {}),
              })),
              unverifiedReasons: [...entry.compatibility.unverifiedReasons],
            },
          }
        : {}),
      diagnostics: entry.diagnostics.map(projectPluginDiagnostic),
    })),
    diagnostics: scan.diagnostics.map(projectPluginDiagnostic),
  };
}

/** Resolve identity on the local machine; persisted launch fields never reach this operation. */
export function createSorbetCredentialsHandler(
  document: Pick<LoroDocumentManager, 'getAgentConfigForMachineLaunch'>,
  machineId: MachineId
) {
  async function validate(configId: AgentConfigId) {
    const config = await document.getAgentConfigForMachineLaunch(configId, machineId);
    if (
      !config ||
      config.id !== configId ||
      config.machineId !== machineId ||
      config.cliType !== 'builtin' ||
      config.agentType !== 'sorbet'
    ) {
      throw new Error('Sorbet credentials configuration unavailable');
    }
  }

  const dataDirectory = join(getLodyDataDir(), 'sorbet');

  function formatAuthenticationMethods(
    methods: Awaited<
      ReturnType<Awaited<ReturnType<typeof openSorbetControl>>['authentication']['methods']>
    >,
    customs: Awaited<
      ReturnType<Awaited<ReturnType<typeof openSorbetControl>>['providers']['listCustom']>
    >
  ) {
    const customIds = new Set(customs.map((provider) => provider.id));
    return methods.map((method) => ({
      id: `sorbet:${method.providerId}:${method.type}`,
      providerId: method.providerId,
      providerName: method.providerName,
      type: method.type,
      name: method.name,
      isCustom: customIds.has(method.providerId),
    }));
  }

  return {
    async catalog(signal?: AbortSignal) {
      const control = await openSorbetControl({ dataDirectory, signal });
      try {
        const [methods, customs] = await Promise.all([
          control.authentication.methods({ signal }),
          control.providers.listCustom({ signal }),
        ]);
        return {
          credentials: [],
          authenticationMethods: formatAuthenticationMethods(methods, customs),
        };
      } finally {
        await control.close();
      }
    },
    async listWithCatalog(configId: AgentConfigId, signal?: AbortSignal) {
      await validate(configId);
      const control = await openSorbetControl({ dataDirectory, signal });
      try {
        const [credentials, methods, customs] = await Promise.all([
          control.credentials.list({ signal }),
          control.authentication.methods({ signal }),
          control.providers.listCustom({ signal }),
        ]);
        return {
          credentials: credentials.map((credential) => ({
            providerId: credential.providerId,
            type: credential.type,
          })),
          authenticationMethods: formatAuthenticationMethods(methods, customs),
        };
      } finally {
        await control.close();
      }
    },
    async list(configId: AgentConfigId, signal?: AbortSignal) {
      await validate(configId);
      const control = await openSorbetControl({ dataDirectory, signal });
      try {
        return (await control.credentials.list({ signal })).map((credential) => ({
          providerId: credential.providerId,
          type: credential.type,
        }));
      } finally {
        await control.close();
      }
    },
    async logout(configId: AgentConfigId, providerId: string, signal?: AbortSignal) {
      await validate(configId);
      const control = await openSorbetControl({ dataDirectory, signal });
      try {
        await control.credentials.logout(providerId, { signal });
      } finally {
        await control.close();
      }
    },
    async listProviders(configId: AgentConfigId, signal?: AbortSignal) {
      await validate(configId);
      const control = await openSorbetControl({ dataDirectory, signal });
      try {
        // Sorbet persists extra provider/model metadata (e.g. modelsSource, catalogRefs,
        // contextWindow) that the strict machine RPC wire contract omits.
        return (await control.providers.listCustom({ signal })).map((provider) => {
          const extended = provider as typeof provider & {
            authMode?: SorbetCustomProviderAuthMode;
            kind?: SorbetCustomProviderKind;
            presetId?: string;
          };
          return {
            id: provider.id,
            name: provider.name,
            protocol: provider.protocol,
            baseUrl: provider.baseUrl,
            ...(extended.authMode !== undefined ? { authMode: extended.authMode } : {}),
            ...(extended.kind !== undefined ? { kind: extended.kind } : {}),
            ...(extended.presetId !== undefined ? { presetId: extended.presetId } : {}),
            models: provider.models.map((model) => ({
              id: model.id,
              ...(model.name?.trim() ? { name: model.name } : {}),
            })),
          };
        });
      } finally {
        await control.close();
      }
    },
    async createProvider(
      configId: AgentConfigId,
      provider: SorbetCustomProviderInput,
      signal?: AbortSignal
    ) {
      await validate(configId);
      const { createLocalSorbetProvider } = await import('@/agent/sorbet-provider-connection');
      return createLocalSorbetProvider(provider, signal);
    },
    /**
     * Sorbet's update replaces the whole definition, so the edit is applied over
     * the stored one: models and catalog references stay what the machine holds.
     */
    async updateProvider(
      configId: AgentConfigId,
      providerId: string,
      edit: SorbetCustomProviderEdit,
      signal?: AbortSignal
    ) {
      await validate(configId);
      const control = await openSorbetControl({ dataDirectory, signal });
      try {
        const stored = (await control.providers.listCustom({ signal })).find(
          (provider) => provider.id === providerId
        );
        if (!stored) throw new Error('Custom provider not found');
        const storedExtended = stored as typeof stored & {
          authMode?: SorbetCustomProviderAuthMode;
          kind?: SorbetCustomProviderKind;
          presetId?: string;
        };
        const { updateLocalSorbetProvider } = await import('@/agent/sorbet-provider-connection');
        return await updateLocalSorbetProvider(
          {
            providerId,
            ...(storedExtended.authMode !== undefined ? { authMode: storedExtended.authMode } : {}),
            ...(storedExtended.kind !== undefined ? { kind: storedExtended.kind } : {}),
            ...(storedExtended.presetId !== undefined ? { presetId: storedExtended.presetId } : {}),
            ...edit,
            models: stored.models,
            ...(stored.catalogRefs ? { catalogRefs: stored.catalogRefs } : {}),
          },
          signal
        );
      } finally {
        await control.close();
      }
    },
    async deleteProvider(configId: AgentConfigId, providerId: string, signal?: AbortSignal) {
      await validate(configId);
      const { deleteLocalSorbetProvider } = await import('@/agent/sorbet-provider-connection');
      await deleteLocalSorbetProvider(providerId, signal);
    },
    async refreshProviders(configId: AgentConfigId, providerId?: string, signal?: AbortSignal) {
      await validate(configId);
      const control = await openSorbetControl({ dataDirectory, signal });
      try {
        const result = await control.providers.refresh({
          ...(providerId ? { providers: [providerId] } : {}),
          signal,
        });
        signal?.throwIfAborted();
        if (providerId && result.errors.has(providerId)) {
          const cause = result.errors.get(providerId);
          const detail =
            cause instanceof Error && cause.message.trim() ? `: ${cause.message.trim()}` : '';
          throw new Error(`Custom provider model discovery failed${detail}`);
        }
      } finally {
        await control.close();
      }
    },
    async listModels(configId: AgentConfigId, providerId?: string, signal?: AbortSignal) {
      await validate(configId);
      const control = await openSorbetControl({ dataDirectory, signal });
      try {
        return (await control.providers.availableModels({ providerId, signal })).map((model) => ({
          selector: model.selector,
          providerId: model.providerId,
          modelId: model.modelId,
          displayName: model.displayName,
        }));
      } finally {
        await control.close();
      }
    },
    async listProviderEndpoints(
      configId: AgentConfigId | undefined,
      signal?: AbortSignal
    ): Promise<SorbetConfigurableProvider[]> {
      if (configId) await validate(configId);
      const control = await openSorbetControl({ dataDirectory, signal });
      try {
        const list = await control.providers.listConfigurable({ signal });
        return list.map((entry) => {
          const extended = entry as typeof entry & {
            defaultConfiguration?: { apiType: string; baseUrl: string };
            overridden?: boolean;
          };
          return {
            providerId: entry.providerId,
            supported: [...entry.supported],
            required: entry.required,
            current: entry.current ? { ...entry.current } : null,
            ...(extended.defaultConfiguration !== undefined
              ? { defaultConfiguration: { ...extended.defaultConfiguration } }
              : {}),
            ...(extended.overridden !== undefined ? { overridden: extended.overridden } : {}),
          };
        });
      } finally {
        await control.close();
      }
    },
    async setProviderEndpoint(
      configId: AgentConfigId | undefined,
      providerId: string,
      apiType: string,
      baseUrl: string,
      signal?: AbortSignal
    ) {
      if (configId) await validate(configId);
      const control = await openSorbetControl({ dataDirectory, signal });
      try {
        await control.providers.setEndpoint(providerId, { apiType, baseUrl }, { signal });
      } finally {
        await control.close();
      }
    },
    async resetProviderEndpoint(
      configId: AgentConfigId | undefined,
      providerId: string,
      signal?: AbortSignal
    ) {
      if (configId) await validate(configId);
      const control = await openSorbetControl({ dataDirectory, signal });
      try {
        const providers = control.providers as typeof control.providers & {
          resetEndpoint?: (id: string, options?: { signal?: AbortSignal }) => Promise<void>;
        };
        if (typeof providers.resetEndpoint !== 'function') {
          throw new Error(
            'Installed @sorbetai/control does not support providers.resetEndpoint; upgrade Sorbet'
          );
        }
        await providers.resetEndpoint(providerId, { signal });
      } finally {
        await control.close();
      }
    },
    async probeLocalProviders(signal?: AbortSignal): Promise<SorbetLocalGatewayProbeResult[]> {
      const control = await openSorbetControl({ dataDirectory, signal });
      try {
        const providers = control.providers as typeof control.providers & {
          probeLocal?: (options?: {
            signal?: AbortSignal;
          }) => Promise<readonly SorbetLocalGatewayProbeResult[]>;
        };
        if (typeof providers.probeLocal !== 'function') {
          throw new Error(
            'Installed @sorbetai/control does not support providers.probeLocal; upgrade Sorbet'
          );
        }
        return [...(await providers.probeLocal({ signal }))];
      } finally {
        await control.close();
      }
    },
    /**
     * Host settings live in the machine's Sorbet data directory, not on any
     * config, so they read and patch without the per-config credential check.
     */
    async getHostSettings(
      options:
        | boolean
        | { includeHarnessFeedback: boolean; includeLocale?: boolean; includeTools?: boolean },
      signal?: AbortSignal
    ) {
      const normalized =
        typeof options === 'boolean'
          ? { includeHarnessFeedback: options, includeLocale: false, includeTools: false }
          : {
              includeHarnessFeedback: options.includeHarnessFeedback,
              includeLocale: options.includeLocale === true,
              includeTools: options.includeTools === true,
            };
      const control = await openSorbetControl({ dataDirectory, signal });
      try {
        return settingsReply(await control.hostSettings.get({ signal }), normalized);
      } finally {
        await control.close();
      }
    },
    async updateHostSettings(
      patch: SorbetHostSettingsUpdate,
      signal?: AbortSignal,
      options?: { includeLocale?: boolean; includeTools?: boolean }
    ) {
      const control = await openSorbetControl({ dataDirectory, signal });
      try {
        return settingsReply(await control.hostSettings.update(clearablePatch(patch), { signal }), {
          // v4+ clients already send includeLocale/includeTools and expect harnessFeedback
          // on the updated snapshot; legacy v1 clients send none of these flags.
          includeHarnessFeedback:
            patch.harnessFeedback !== undefined ||
            options?.includeLocale === true ||
            options?.includeTools === true,
          includeLocale: options?.includeLocale === true || patch.locale !== undefined,
          includeTools: options?.includeTools === true || patch.tools !== undefined,
        });
      } finally {
        await control.close();
      }
    },
    /**
     * External & Pi plugin discovery and `plugins.json` configuration live in
     * the machine's Sorbet data directory, not on any individual config.
     */
    async scanPlugins(options?: SorbetPluginScanOptions, signal?: AbortSignal) {
      const control = await openSorbetControl({ dataDirectory, signal });
      try {
        const scanOptions: Parameters<typeof control.plugins.scan>[0] & { locale?: string } = {
          ...(options?.workspace !== undefined ? { workspace: options.workspace } : {}),
          ...(options?.skipPiPreflight !== undefined
            ? { skipPiPreflight: options.skipPiPreflight }
            : {}),
          ...(options?.locale !== undefined ? { locale: options.locale } : {}),
          signal,
        };
        return SorbetPluginScanResultSchema.parse(
          projectPluginScanResult(await control.plugins.scan(scanOptions), {
            includeCompatibility: options?.includeCompatibility === true,
          })
        );
      } finally {
        await control.close();
      }
    },
    async getPluginsConfig(signal?: AbortSignal) {
      const control = await openSorbetControl({ dataDirectory, signal });
      try {
        return SorbetPluginsConfigSchema.parse(await control.plugins.getConfig({ signal }));
      } finally {
        await control.close();
      }
    },
    async updatePluginsConfig(patch: SorbetPluginsConfig, signal?: AbortSignal) {
      const control = await openSorbetControl({ dataDirectory, signal });
      try {
        return SorbetPluginsConfigSchema.parse(
          await control.plugins.updateConfig(patch, { signal })
        );
      } finally {
        await control.close();
      }
    },
    async configurePluginEntry(input: SorbetConfigurePluginEntryInput, signal?: AbortSignal) {
      const control = await openSorbetControl({ dataDirectory, signal });
      try {
        return SorbetPluginsConfigSchema.parse(
          await control.plugins.configureEntry(input, { signal })
        );
      } finally {
        await control.close();
      }
    },
  };
}
