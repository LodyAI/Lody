import { DEFAULT_RUNTIME_ARTIFACTS_BASE_URL } from '@lody/platform';
import { collectClientBuildInfo } from './client-build-info';

const shQuote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const psQuote = (value: string) => "'" + value.replaceAll("'", "''") + "'";

/** Credentials are shell arguments, never part of a public installer URL. */
export function buildDaemonInstallCommands(
  options: {
    auth?: string;
    /** The encoded encrypted-workspace pairing command; excludes `auth`. */
    e2eeOffer?: string;
    channel?: string;
    baseUrl?: string;
    /**
     * Install the experimental Rust daemon. It is published on nightly only, so the shell command
     * selects nightly whatever this build's channel is; the Windows command is unchanged because
     * the Rust daemon does not support Windows yet. It never signs in interactively, so it applies
     * only to a command that carries `auth` or `e2eeOffer`; any other command stays standard.
     */
    rustDaemon?: boolean;
  } = {}
): { command: string; windowsCommand: string } {
  const selected = options.channel ?? collectClientBuildInfo().releaseChannel;
  const channel =
    selected === 'nightly'
      ? 'nightly'
      : selected === 'staging' || selected === 'next'
        ? 'next'
        : 'stable';
  const base = options.baseUrl ?? DEFAULT_RUNTIME_ARTIFACTS_BASE_URL;
  const shellUrl = new URL('/install.sh', base).href;
  const psUrl = new URL('/install.ps1', base).href;
  if (options.auth !== undefined && (!options.auth || /[\x00-\x1f\x7f]/.test(options.auth)))
    throw new Error('Invalid machine pairing credential');
  if (
    options.e2eeOffer !== undefined &&
    (options.auth !== undefined || !/^[A-Za-z0-9_-]{1,32768}$/.test(options.e2eeOffer))
  )
    throw new Error('Invalid encrypted machine pairing command');
  const shellAuth = options.auth
    ? ` --auth ${shQuote(options.auth)}`
    : options.e2eeOffer
      ? ` --e2ee-offer ${shQuote(options.e2eeOffer)}`
      : '';
  const psAuth = options.auth
    ? ` -Auth ${psQuote(options.auth)}`
    : options.e2eeOffer
      ? ` -E2eeOffer ${psQuote(options.e2eeOffer)}`
      : '';
  const shellRuntime =
    options.rustDaemon && (options.auth || options.e2eeOffer)
      ? ` --channel ${shQuote('nightly')} --runtime ${shQuote('rust')}`
      : ` --channel ${shQuote(channel)}`;
  return {
    command: `curl -fsSL ${shQuote(shellUrl)} | sh -s --${shellRuntime}${shellAuth}`,
    windowsCommand: `& ([scriptblock]::Create((irm ${psQuote(psUrl)}))) -Channel ${psQuote(channel)}${psAuth}`,
  };
}
