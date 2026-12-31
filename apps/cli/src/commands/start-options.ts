import { DEFAULT_BUILTIN_AGENT_TYPES, type DefaultBuiltinAgentType } from '@lody/shared';

export type CliAvailability = Record<DefaultBuiltinAgentType, string | false>;

export type ResolveCliTypesSelectionParams = {
  requestedCliTypes?: DefaultBuiltinAgentType[];
  availability: CliAvailability;
};

export function resolveCliTypesSelection(params: ResolveCliTypesSelectionParams): {
  configuredCliTypes: DefaultBuiltinAgentType[];
  cliTypes: DefaultBuiltinAgentType[];
  missing: DefaultBuiltinAgentType[];
  invalid: string[];
  isDefaultSelection: boolean;
} {
  const hasRequestedCliTypes = !!params.requestedCliTypes && params.requestedCliTypes.length > 0;
  const requestedCliTypes = [...(params.requestedCliTypes ?? [])] as string[];
  const invalid = hasRequestedCliTypes
    ? requestedCliTypes.filter((type) => !isSupportedCliType(type))
    : [];
  const configuredCliTypes: DefaultBuiltinAgentType[] = hasRequestedCliTypes
    ? requestedCliTypes.filter(isSupportedCliType)
    : getDefaultCliTypes(params.availability);
  const missing = configuredCliTypes.filter((type) => !params.availability[type]);
  const cliTypes = configuredCliTypes.filter((type) => !!params.availability[type]);
  return {
    configuredCliTypes,
    cliTypes,
    missing,
    invalid,
    isDefaultSelection: !hasRequestedCliTypes,
  };
}

function getDefaultCliTypes(availability: CliAvailability): DefaultBuiltinAgentType[] {
  const installedCliTypes = DEFAULT_BUILTIN_AGENT_TYPES.filter((type) => !!availability[type]);
  return installedCliTypes;
}

function isSupportedCliType(value: string): value is DefaultBuiltinAgentType {
  return (DEFAULT_BUILTIN_AGENT_TYPES as readonly string[]).includes(value);
}
