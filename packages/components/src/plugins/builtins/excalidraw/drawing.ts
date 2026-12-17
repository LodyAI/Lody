import { lazy } from 'react';

export const Drawing = lazy(() => {
  // Excalidraw resolves font URLs when its module loads.
  Object.assign(window, {
    EXCALIDRAW_ASSET_PATH: new URL(`${import.meta.env.BASE_URL}excalidraw/`, document.baseURI).href,
  });
  return import('./editor');
});
