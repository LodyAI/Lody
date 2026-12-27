// Only anonymous /readyz probes. Never issue a stream read or write.
import {
  StreamsRoutes,
  managedGatewayFor,
} from '../../packages/shared/node_modules/@loro-dev/streams-client/dist/lody-pilot.js';
const gateway = process.env.LODY_LORO_STREAMS_BASE_URL;
if (!gateway || managedGatewayFor(gateway) !== gateway)
  throw Error('Set LODY_LORO_STREAMS_BASE_URL to the managed HTTPS gateway origin');
const selector = new StreamsRoutes(undefined, (route) => console.log('selected', route));
const probe = selector.measure;
selector.measure = async (base, cancel) => {
  const result = await probe(base, cancel);
  const ms = typeof result === 'number' ? result : result.ms;
  console.log(base, 'health', Number.isFinite(ms) ? Math.round(ms) + 'ms' : 'failed');
  return result;
};
try {
  await selector.configure(gateway, undefined, Infinity, new Set(), { gateway });
} finally {
  selector.reset();
}
