import { cliStreamsHost } from '@/utils/streams-attribution';
import { createStreamsAttribution } from '@lody/shared/streams-attribution';
import { Cause, Effect, Layer } from 'effect';
import { v4 as uuid } from 'uuid';
import { EphemeralStoreAdaptor } from '@loro-dev/streams-crdt/loro';
import {
  EphemeralAuth,
  EphemeralDiagnostics,
  EphemeralReleaseFailure,
  makeEphemeralStream,
} from '@loro-dev/streams-crdt/effect';
import {
  createLoroStreamUrl,
  isLoroStreamsWebSocketEnabled,
  loroStreamsWebSocketOptions,
  getLoroMetaStreamId,
  getLoroStreamsPresenceBaseUrl,
  getServerTimeOffset,
  LORO_STREAMS_BUCKET_ID,
  toLodyPresenceStreamUrl,
  type LodyPresenceInstanceId,
} from '@lody/shared';
import {
  PresenceHost,
  PresenceTransport,
  PresenceUnavailable,
} from '@/lib/loro/workspace-presence';
import { MachinePresenceResourceSampler } from '@/monitor/machine-presence-resources';
import { getCliHttpFetch } from '@/utils/http-transport';
import type { Logger } from '@/utils/logger';
import { createPresenceWebSocketAuthLegacy } from '@/lib/loro/presence-legacy';
import { formatSafeLogFields } from './logger';

declare const __LODY_LORO_STREAMS_WS_DEFAULT__: boolean | undefined;

export const resolveCliLoroStreamsWebSocketEnabled = (
  explicit: boolean | undefined,
  environment: string | undefined,
  buildDefault: boolean = typeof __LODY_LORO_STREAMS_WS_DEFAULT__ === 'boolean'
    ? __LODY_LORO_STREAMS_WS_DEFAULT__
    : false
): boolean =>
  isLoroStreamsWebSocketEnabled(explicit, environment ?? (buildDefault ? '1' : undefined));

/** Published SDK owns all network tasks; this layer only supplies capabilities and safe local logs. */
export const presencePlatformLayer = (logger: Logger, fetchImpl = getCliHttpFetch({ logger })) => {
  const resourceSampler = new MachinePresenceResourceSampler();
  return Layer.merge(
    Layer.succeed(PresenceHost, {
      instanceId: () => uuid() as LodyPresenceInstanceId,
      serverOffsetMs: getServerTimeOffset,
      machineResources: () => resourceSampler.read(),
      report: (workspaceId, event) => {
        const level =
          event.stage === 'heartbeat' || event.stage === 'barrier'
            ? 'trace'
            : event.stage === 'stall' ||
                event.stage === 'retry' ||
                event.stage === 'duplicate-machine'
              ? 'warn'
              : 'debug';
        logger[level](
          `[${workspaceId}] Loro presence${formatSafeLogFields({
            stage: event.stage,
            generation: event.generation,
            attempt: event.attempt,
            ageMs: event.ageMs,
            code: event.code,
            room: event.stats?.status,
            pendingLocalCount: event.stats?.pendingLocalCount,
            physicalEntries: event.stats?.physicalEntries,
            queuedBytes: event.stats?.queuedBytes,
            releasePending: event.stats?.releasePending,
          })}`
        );
      },
    }),
    Layer.succeed(PresenceTransport, {
      isReleaseFailure: (cause) =>
        cause.reasons.some(
          (reason) =>
            (Cause.isFailReason(reason) && reason.error instanceof EphemeralReleaseFailure) ||
            (Cause.isDieReason(reason) && reason.defect instanceof EphemeralReleaseFailure)
        ),
      create: (workspaceId, store, options, generation) => {
        if (
          options.requireExplicitBucketId &&
          (!options.bucketId ||
            options.bucketId === LORO_STREAMS_BUCKET_ID ||
            options.bucketId === 'default')
        ) {
          return Effect.fail(new PresenceUnavailable({ stage: 'configuration' }));
        }
        const presenceUrl = getLoroStreamsPresenceBaseUrl(
          options.streamsBaseUrl,
          undefined,
          options.shardHostSuffix
        );
        return makeEphemeralStream({
          streamUrl: toLodyPresenceStreamUrl(
            createLoroStreamUrl({
              bucketId: options.bucketId ?? LORO_STREAMS_BUCKET_ID,
              streamId: getLoroMetaStreamId(workspaceId),
              baseUrl: presenceUrl,
            })
          ),
          ...loroStreamsWebSocketOptions(
            resolveCliLoroStreamsWebSocketEnabled(
              options.webSocketEnabled,
              process.env.LODY_LORO_STREAMS_WS_ENABLED
            ),
            options.streamsBaseUrl,
            workspaceId,
            options.webSocketAuth ?? createPresenceWebSocketAuthLegacy(options.auth)
          ),
          adaptor: EphemeralStoreAdaptor(store),
          fetch: createStreamsAttribution(cliStreamsHost, {
            target: presenceUrl,
            wsTarget: options.streamsBaseUrl,
            fetch: fetchImpl,
          }).fetch,
        }).pipe(
          Effect.provideService(EphemeralAuth, { getToken: (context) => options.auth(context) }),
          Effect.provideService(EphemeralDiagnostics, {
            emit: (event) =>
              Effect.sync(() => {
                const level = event.code ? 'debug' : 'trace';
                logger[level](
                  `[${workspaceId}] Loro presence SDK${formatSafeLogFields({
                    generation,
                    stage: event.stage,
                    room: event.status,
                    code: event.code,
                    pendingLocalCount: event.pendingLocalCount,
                    physicalEntries: event.physicalEntries,
                    queuedBytes: event.queuedBytes,
                  })}`
                );
              }),
          })
        );
      },
    })
  );
};
