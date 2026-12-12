export {
  APP_PROTOCOL_NAME,
  APP_PROTOCOL_VERSION,
  APP_SERVER_TRANSPORT_RAW_PIPE_V1,
} from '@lody/shared/app-server-wire';
export {
  APP_SERVER_ENDPOINT_ENV,
  APP_SERVER_INVOCATION_TOKEN_ENV,
  APP_SERVER_METADATA_FILENAME,
  APP_SERVER_RUNNER_TOKEN_ENV,
  APP_SERVER_SOCKET_ENV,
  AppServerDiscoveryError,
  AppServerUpgradeRequiredError,
  USE_APP_SERVER_ENV,
  getAppServerMetadataPath,
  hasLegacyDaemonSockets,
  isExplicitAppServerEnabled,
  parseAppServerEndpoint,
  readAppServerMetadata,
  resolveAppServerDataDir,
  resolveRunnerCredentials,
  type AppServerDiscoveryErrorCode,
  type AppServerDiscoveryResult,
  type AppServerEndpointMetadata,
  type DiscoverAppServerOptions,
  type ParsedAppServerEndpoint,
} from '@lody/shared/node/app-server-discovery';
import {
  detectAppServerUpgradeWhenLegacyMissing as sharedDetectUpgrade,
  discoverAppServer as sharedDiscover,
  formatAppServerUpgradePrompt as sharedFormatPrompt,
  type AppServerDiscoveryResult,
  type AppServerEndpointMetadata,
  type AppServerUpgradeReason,
  type AppServerUpgradeRequiredError,
  type DiscoverAppServerOptions,
} from '@lody/shared/node/app-server-discovery';
import { version as cliVersion } from '@/pkg';

/** Build an actionable upgrade prompt for protocol, transport, or D2-A socket removal mismatches. */
export function formatAppServerUpgradePrompt(args: {
  reason: AppServerUpgradeReason;
  metadata: AppServerEndpointMetadata;
  metadataPath: string;
  currentCliVersion?: string;
}): string {
  return sharedFormatPrompt({ ...args, currentCliVersion: args.currentCliVersion ?? cliVersion });
}

/** Discover `app-server` endpoint from explicit env overrides or `<data_dir>/run/app-server.json`. */
export function discoverAppServer(
  options: DiscoverAppServerOptions = {}
): AppServerDiscoveryResult {
  return sharedDiscover({ ...options, clientVersion: options.clientVersion ?? cliVersion });
}

/**
 * Inspect whether a legacy socket failure happened because `lody-app-server` is running
 * without legacy `p.sock`/`c.sock`/`dp.sock` shims (D2-A), returning an actionable upgrade error.
 */
export function detectAppServerUpgradeWhenLegacyMissing(
  options: DiscoverAppServerOptions = {}
): AppServerUpgradeRequiredError | null {
  return sharedDetectUpgrade({ ...options, clientVersion: options.clientVersion ?? cliVersion });
}
