import type { StreamsHost } from '@lody/shared/streams-attribution';
import { subscribeUsageSharing, usageSharingAllowed } from './usage-sharing';
import { collectClientBuildInfo } from './client-build-info';

declare const __LODY_ELECTRON_RENDERER__: boolean;

// The platform provider owns this lease. Before account and native preferences
// resolve (and in local builds), there is no permission to collect context.
let generation = 0;
let revision: number | null = null;
const listeners = new Set<(value: number | null) => void>();

function setSharing(enabled: boolean) {
  if (enabled === (revision !== null)) return;
  revision = enabled ? ++generation : null;
  for (const listener of listeners) listener(revision);
}

export function enableStreamsSharing() {
  const refresh = () => setSharing(usageSharingAllowed());
  const stop = subscribeUsageSharing(refresh);
  refresh();
  return () => {
    stop();
    setSharing(false);
  };
}

export function rendererSharingRevision() {
  return revision;
}

export function subscribeStreamsSharing(listener: (value: number | null) => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function rendererStreamsHost(worker?: StreamsHost['sharingRevision']): StreamsHost {
  const desktop =
    (typeof __LODY_ELECTRON_RENDERER__ !== 'undefined' && __LODY_ELECTRON_RENDERER__) ||
    (typeof window !== 'undefined' && window.__LODY_ELECTRON__ === true);
  return {
    runtime: worker ? 'worker' : 'renderer',
    platform: desktop ? 'electron' : 'web',
    version: collectClientBuildInfo().appVersion,
    sharingRevision: worker ?? rendererSharingRevision,
    source: () =>
      worker ? { entry: 'background', action: 'prefetch' } : { entry: 'ui', action: 'sync' },
  };
}
