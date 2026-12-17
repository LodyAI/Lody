import type { Plugin } from 'vite';

// Libraries construct these URLs at runtime, so preserve the same paths in dev and production.
export function bundledAssetsPlugin(
  name: string,
  assets: { fileName: string; read: () => Promise<Buffer> }[],
  contentType: string
): Plugin {
  const byUrlPath = new Map(assets.map((asset) => [`/${asset.fileName}`, asset]));
  let isServing = false;

  return {
    name,
    configResolved(config) {
      isServing = config.command === 'serve';
    },
    async buildStart() {
      // The dev server has no bundle to emit into — it serves the same paths
      // through the middleware below — and calling `emitFile` there only logs
      // "not supported in serve mode" on every reload.
      if (isServing) return;
      await Promise.all(
        assets.map(async (asset) =>
          this.emitFile({
            type: 'asset',
            fileName: asset.fileName,
            source: await asset.read(),
          })
        )
      );
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const requestPath = request.url?.split('?')[0];
        const asset = requestPath ? byUrlPath.get(requestPath) : undefined;
        if (!asset) {
          next();
          return;
        }
        void asset.read().then(
          (contents) => {
            response.setHeader('Content-Type', contentType);
            response.end(contents);
          },
          () => next()
        );
      });
    },
  };
}
