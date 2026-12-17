import type { StreamsHost } from '@lody/shared/streams-attribution';
import { collectClientBuildInfo } from './client-build-info';

declare const __LODY_ELECTRON_RENDERER__: boolean;

export function rendererStreamsHost(worker = false): StreamsHost {
  const desktop =
    (typeof __LODY_ELECTRON_RENDERER__ !== 'undefined' && __LODY_ELECTRON_RENDERER__) ||
    (typeof window !== 'undefined' && window.__LODY_ELECTRON__ === true);
  return {
    runtime: worker ? 'worker' : 'renderer',
    platform: desktop ? 'electron' : 'web',
    version: collectClientBuildInfo().appVersion,
    source: () =>
      worker ? { entry: 'background', action: 'prefetch' } : { entry: 'ui', action: 'sync' },
  };
}
