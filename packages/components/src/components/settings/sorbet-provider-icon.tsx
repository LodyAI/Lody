import type { ReactNode } from 'react';
import { SiGithubcopilot, SiGooglegemini, SiOllama, SiXiaomi } from 'react-icons/si';
import { AnthropicIcon } from '@/components/icons/anthropic-icon';
import { DeepSeekIcon } from '@/components/icons/deepseek-icon';
import { GlmIcon } from '@/components/icons/glm-icon';
import { KimiIcon } from '@/components/icons/kimi-icon';
import { LiteLlmIcon } from '@/components/icons/litellm-icon';
import { LlamaCppIcon } from '@/components/icons/llama-cpp-icon';
import { LmStudioIcon } from '@/components/icons/lm-studio-icon';
import { MagpieIcon } from '@/components/icons/magpie-icon';
import { MetaIcon } from '@/components/icons/meta-icon';
import { MinimaxIcon } from '@/components/icons/minimax-icon';
import { OpenAIIcon } from '@/components/icons/openai-icon';
import { OpenRouterIcon } from '@/components/icons/openrouter-icon';
import { VllmIcon } from '@/components/icons/vllm-icon';
import { XaiIcon } from '@/components/icons/xai-icon';

const icons: Record<string, (props: { className?: string }) => ReactNode> = {
  anthropic: AnthropicIcon,
  openai: OpenAIIcon,
  'openai-codex': OpenAIIcon,
  xiaomi: SiXiaomi,
  'xiaomi-token-plan': SiXiaomi,
  'xiaomi-token-plan-cn': SiXiaomi,
  'xiaomi-token-plan-ams': SiXiaomi,
  'xiaomi-token-plan-sgp': SiXiaomi,
  'minimax-cn': MinimaxIcon,
  'zai-coding-cn': GlmIcon,
  google: SiGooglegemini,
  'google-gemini-cli': SiGooglegemini,
  'github-copilot': SiGithubcopilot,
  deepseek: DeepSeekIcon,
  minimax: MinimaxIcon,
  zai: GlmIcon,
  'kimi-coding': KimiIcon,
  meta: MetaIcon,
  openrouter: OpenRouterIcon,
  xai: XaiIcon,
  ollama: SiOllama,
  'lm-studio': LmStudioIcon,
  'llama-cpp': LlamaCppIcon,
  vllm: VllmIcon,
  magpie: MagpieIcon,
  litellm: LiteLlmIcon,
};

const tints: Record<string, string> = {
  anthropic: '#d97757',
  openai: '#10a37f',
  'openai-codex': '#10a37f',
  deepseek: '#4d6bfe',
  xiaomi: '#f97316',
  'xiaomi-token-plan': '#f97316',
  'xiaomi-token-plan-cn': '#f97316',
  'xiaomi-token-plan-ams': '#f97316',
  'xiaomi-token-plan-sgp': '#f97316',
  minimax: '#7c3aed',
  'minimax-cn': '#7c3aed',
  zai: '#0ea5a4',
  'zai-coding-cn': '#0ea5a4',
  ollama: '#18181b',
  'lm-studio': '#4f46e5',
  'llama-cpp': '#0f766e',
  vllm: '#2563eb',
  magpie: '#7c3aed',
  cliproxy: '#0284c7',
  litellm: '#d97706',
  google: '#4285f4',
  'google-gemini-cli': '#4285f4',
  'github-copilot': '#24292f',
  'kimi-coding': '#0f172a',
  meta: '#0467df',
  openrouter: '#475569',
  xai: '#0f172a',
};

const DERIVED_SORBET_PROVIDER_RE =
  /^([a-z0-9-]+)--[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Extracts the official base provider ID from a derived `<baseProviderId>--<uuid>` account ID. */
export function sorbetBaseProviderId(providerId: string): string {
  const trimmed = providerId.trim();
  const match = DERIVED_SORBET_PROVIDER_RE.exec(trimmed);
  return match?.[1] ? match[1].toLowerCase() : trimmed;
}

/** Whether `providerId` is a derived official provider account instance (`<baseProviderId>--<uuid>`). */
export function isDerivedSorbetProviderId(providerId: string): boolean {
  return DERIVED_SORBET_PROVIDER_RE.test(providerId.trim());
}

/** Brand colour only; this lookup never selects or rewrites a provider identity. */
export function sorbetProviderTint(providerId: string): string | undefined {
  const key = sorbetBaseProviderId(providerId).toLowerCase();
  return Object.hasOwn(tints, key) ? tints[key] : undefined;
}

/** Provider ids are identities; compatible endpoint protocols are not brands. */
export function SorbetProviderIcon({
  providerId,
  className,
  fallback,
}: {
  providerId: string;
  className?: string;
  fallback: ReactNode;
}) {
  const key = sorbetBaseProviderId(providerId).toLowerCase();
  const Icon = Object.hasOwn(icons, key) ? icons[key] : undefined;
  return Icon ? <Icon className={className} /> : fallback;
}

/** Authentication method ids are advertised as `sorbet:<providerId>:<method>`. */
export function sorbetAuthProviderId(methodId: string): string | null {
  const match = /^sorbet:(.+):(oauth|api_key)$/.exec(methodId);
  return match?.[1] ?? null;
}
