const { startDetachedProcessLegacy } = await import(process.argv[2]);
startDetachedProcessLegacy({
  command: process.execPath,
  args: [new URL('./detached-sleeper.mjs', import.meta.url).pathname, process.argv[3]],
  env: process.env,
});
process.stdout.write('launched\n');
