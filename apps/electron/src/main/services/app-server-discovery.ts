import {
  APP_SERVER_HOST_SECRET_FILENAME,
  APP_SERVER_METADATA_FILENAME,
  discoverAppServerForDesktop as sharedDiscoverAppServerForDesktop,
  getAppServerMetadataPath,
  removeStaleAppServerMetadata,
  tryParseAppServerEndpoint,
  type AppServerDesktopDiscoveryResult,
  type AppServerEndpointMetadata
} from '@lody/shared/node/app-server-discovery'
import { APP_SERVER_TRANSPORT_RAW_PIPE_V1 } from '@lody/shared/app-server-wire'
import { mainPlatformKind } from '../platform'

export {
  APP_SERVER_HOST_SECRET_FILENAME,
  APP_SERVER_METADATA_FILENAME,
  APP_SERVER_TRANSPORT_RAW_PIPE_V1,
  getAppServerMetadataPath,
  removeStaleAppServerMetadata
}

export type DiscoveredAppServerMetadata = AppServerEndpointMetadata
export type { AppServerDesktopDiscoveryResult }

export function parseAppServerIpcPath(
  rawEndpoint: string,
  options: { allowBarePath?: boolean } = {}
): { endpoint: string; ipcPath: string } | null {
  const parsed = tryParseAppServerEndpoint(rawEndpoint, options)
  return parsed ? { endpoint: parsed.endpoint, ipcPath: parsed.ipcPath } : null
}

export interface DiscoverAppServerForDesktopOptions {
  readonly dataDir?: string
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
}

/**
 * Discovers `lody-app-server` endpoint and credentials for Electron Main from
 * explicit environment overrides or `<data_dir>/run/app-server.json`, delegating
 * validation and path parsing to `@lody/shared/node/app-server-discovery`.
 */
export function discoverAppServerForDesktop(
  options: DiscoverAppServerForDesktopOptions = {}
): AppServerDesktopDiscoveryResult {
  return sharedDiscoverAppServerForDesktop({
    ...options,
    platformKind: mainPlatformKind
  })
}
