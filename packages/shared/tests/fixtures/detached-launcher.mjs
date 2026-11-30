// Starts a long-lived sleeper through startDetachedProcessLegacy and exits. The
// sleeper must not keep any handle this launcher inherited (see process.test.ts).
const { startDetachedProcessLegacy } = await import(process.argv[2]);
startDetachedProcessLegacy({
  command: process.execPath,
  args: [new URL('./detached-sleeper.mjs', import.meta.url).pathname, process.argv[3]],
  env: process.env,
});
process.stdout.write('launched\n');
