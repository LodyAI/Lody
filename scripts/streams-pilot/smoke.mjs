// Only anonymous /readyz and protocol negotiation. Never issue a stream read or write.
import {
  StreamsRoutes,
  managedGatewayFor,
} from '../../packages/shared/node_modules/@loro-dev/streams-client/dist/lody-pilot.js';
const gateway = process.env.LODY_LORO_STREAMS_BASE_URL;
if (!gateway || managedGatewayFor(gateway) !== gateway)
  throw Error('Set LODY_LORO_STREAMS_BASE_URL to the managed HTTPS gateway origin');
const selector = new StreamsRoutes(undefined, (route) => console.log('selected', route));
const probe = selector.measure;
selector.measure = async (base, ws, cancel) => {
  const ms = await probe(base, ws, cancel);
  console.log(base, ws ? 'ws' : 'health', Number.isFinite(ms) ? Math.round(ms) + 'ms' : 'failed');
  return ms;
};
try {
  await selector.configure(gateway, undefined, Infinity, new Set(), { gateway });
} finally {
  selector.reset();
}
