/*
 * The wire protocols, auth modes and local runtime/gateway presets a user-defined
 * endpoint can speak. Model discovery belongs to Sorbet on the machine —
 * `sorbet/providers-create` and `sorbet/local-providers-probe` report what the
 * endpoint serves — so nothing here talks to the endpoint directly.
 */
import type { TFunction } from 'i18next';
import type { EndpointAuthMode, EndpointProtocol } from './store';

export const ENDPOINT_PROTOCOLS: EndpointProtocol[] = [
  'anthropic-messages',
  'openai-responses',
  'openai-completions',
];

export const PROTOCOL_LABEL: Record<EndpointProtocol, string> = {
  'anthropic-messages': 'Anthropic',
  'openai-responses': 'OpenAI · Responses',
  'openai-completions': 'OpenAI · Completions',
};

export const PROTOCOL_LABEL_KEY: Record<EndpointProtocol, string> = {
  'anthropic-messages': 'lodyAgentConnections.protocol.anthropicMessages',
  'openai-responses': 'lodyAgentConnections.protocol.openaiResponses',
  'openai-completions': 'lodyAgentConnections.protocol.openaiCompletions',
};

export function formatEndpointProtocol(protocol: EndpointProtocol, t: TFunction): string {
  return t(PROTOCOL_LABEL_KEY[protocol], PROTOCOL_LABEL[protocol]);
}

export const ENDPOINT_AUTH_MODES: EndpointAuthMode[] = ['api_key', 'optional', 'none'];

export interface LocalGatewayPresetOption {
  readonly presetId: string;
  readonly name: string;
  readonly category: 'runtime' | 'gateway';
  readonly defaultProtocol: EndpointProtocol;
  readonly defaultBaseUrl: string;
  readonly protocolOptions: readonly { protocol: EndpointProtocol; baseUrl: string }[];
  readonly defaultAuthMode: EndpointAuthMode;
}

export const LOCAL_GATEWAY_UI_PRESETS: readonly LocalGatewayPresetOption[] = [
  {
    presetId: 'ollama',
    name: 'Ollama',
    category: 'runtime',
    defaultProtocol: 'openai-completions',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    protocolOptions: [
      { protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:11434/v1' },
      { protocol: 'anthropic-messages', baseUrl: 'http://127.0.0.1:11434' },
    ],
    defaultAuthMode: 'none',
  },
  {
    presetId: 'lm-studio',
    name: 'LM Studio',
    category: 'runtime',
    defaultProtocol: 'openai-completions',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    protocolOptions: [
      { protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:1234/v1' },
      { protocol: 'openai-responses', baseUrl: 'http://127.0.0.1:1234/v1' },
    ],
    defaultAuthMode: 'none',
  },
  {
    presetId: 'llama-cpp',
    name: 'llama.cpp',
    category: 'runtime',
    defaultProtocol: 'openai-completions',
    defaultBaseUrl: 'http://127.0.0.1:8080/v1',
    protocolOptions: [{ protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:8080/v1' }],
    defaultAuthMode: 'optional',
  },
  {
    presetId: 'vllm',
    name: 'vLLM',
    category: 'runtime',
    defaultProtocol: 'openai-completions',
    defaultBaseUrl: 'http://127.0.0.1:8000/v1',
    protocolOptions: [
      { protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:8000/v1' },
      { protocol: 'openai-responses', baseUrl: 'http://127.0.0.1:8000/v1' },
    ],
    defaultAuthMode: 'optional',
  },
  {
    presetId: 'magpie',
    name: 'Magpie',
    category: 'gateway',
    defaultProtocol: 'openai-responses',
    defaultBaseUrl: 'http://127.0.0.1:3425/v1',
    protocolOptions: [
      { protocol: 'openai-responses', baseUrl: 'http://127.0.0.1:3425/v1' },
      { protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:3425/v1' },
      { protocol: 'anthropic-messages', baseUrl: 'http://127.0.0.1:3425' },
    ],
    defaultAuthMode: 'optional',
  },
  {
    presetId: 'astrlink',
    name: 'AstrLink',
    category: 'gateway',
    defaultProtocol: 'openai-responses',
    defaultBaseUrl: 'http://127.0.0.1:18317/v1',
    protocolOptions: [
      { protocol: 'openai-responses', baseUrl: 'http://127.0.0.1:18317/v1' },
      { protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:18317/v1' },
      { protocol: 'anthropic-messages', baseUrl: 'http://127.0.0.1:18317' },
    ],
    defaultAuthMode: 'api_key',
  },
  {
    presetId: 'cliproxy',
    name: 'CLIProxyAPI',
    category: 'gateway',
    defaultProtocol: 'openai-responses',
    defaultBaseUrl: 'http://127.0.0.1:8317/v1',
    protocolOptions: [
      { protocol: 'openai-responses', baseUrl: 'http://127.0.0.1:8317/v1' },
      { protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:8317/v1' },
      { protocol: 'anthropic-messages', baseUrl: 'http://127.0.0.1:8317' },
    ],
    defaultAuthMode: 'optional',
  },
  {
    presetId: 'litellm',
    name: 'LiteLLM Proxy',
    category: 'gateway',
    defaultProtocol: 'openai-completions',
    defaultBaseUrl: 'http://127.0.0.1:4000/v1',
    protocolOptions: [
      { protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:4000/v1' },
      { protocol: 'openai-responses', baseUrl: 'http://127.0.0.1:4000/v1' },
      { protocol: 'anthropic-messages', baseUrl: 'http://127.0.0.1:4000' },
    ],
    defaultAuthMode: 'optional',
  },
];
