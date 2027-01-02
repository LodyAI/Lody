import {
  MAGPIE_TARGETS,
  machineSupportsProtocolCapability,
  normalizeMagpieGateway,
  parseMagpieImportLink,
  type MachineMeta,
  type MagpieImport,
  type MagpieTarget,
} from '@lody/shared';

export function resolveMagpieImport(options: {
  gateway?: string;
  link?: string;
  targets?: string;
}): MagpieImport {
  if (options.link !== undefined && options.gateway !== undefined)
    throw new Error('Use either --link or --gateway.');
  const request =
    options.link !== undefined
      ? parseMagpieImportLink(options.link)
      : {
          gatewayUrl: normalizeMagpieGateway(options.gateway ?? 'http://127.0.0.1:3425'),
          targets: [...MAGPIE_TARGETS],
        };
  const targets =
    options.targets === undefined
      ? request.targets
      : options.targets.split(',').map((t) => t.trim());
  if (
    !targets.length ||
    new Set(targets).size !== targets.length ||
    targets.some((t) => !request.targets.includes(t as MagpieTarget))
  ) {
    throw new Error(`Invalid --targets; choose from ${request.targets.join(',')}.`);
  }
  return { gatewayUrl: request.gatewayUrl, targets: targets as MagpieTarget[] };
}

/** Validate the entire selection before writing any provider. CLI execution itself is consent. */
export function assertMagpieImportMachine(machine: MachineMeta, request: MagpieImport): void {
  if (
    !machineSupportsProtocolCapability(machine, 'magpieImport') ||
    !machineSupportsProtocolCapability(machine, 'providerSetup')
  ) {
    throw new Error('Update and start this machine’s Lody daemon to import Magpie providers.');
  }
  if (request.targets.includes('pi') && !machineSupportsProtocolCapability(machine, 'builtinPi')) {
    throw new Error(
      'This machine does not support builtin Pi; update it or select --targets without pi.'
    );
  }
  if (
    request.targets.includes('sorbet') &&
    !machineSupportsProtocolCapability(machine, 'sorbetProviders', 5)
  ) {
    throw new Error(
      'Update and restart this machine’s Lody daemon to import Magpie into Lody Agent (sorbet), or select --targets without sorbet.'
    );
  }
}
