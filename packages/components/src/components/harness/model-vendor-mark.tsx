/*
 * Visual brand mark for a model or inferred vendor, styled identically to
 * `ProviderMark` so gateway models carry the same scannable visual identity as
 * first-party providers across Manage Models, Settings, and chat model pickers.
 */
import type { ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Sparkles, Waypoints } from 'lucide-react';
import { SiGooglegemini, SiXiaomi } from 'react-icons/si';

import { AnthropicIcon } from '@/components/icons/anthropic-icon';
import { DeepSeekIcon } from '@/components/icons/deepseek-icon';
import { GlmIcon } from '@/components/icons/glm-icon';
import { InlineSvg } from '@/components/icons/inline-svg';
import { KimiIcon } from '@/components/icons/kimi-icon';
import { MetaIcon } from '@/components/icons/meta-icon';
import { MinimaxIcon } from '@/components/icons/minimax-icon';
import { OpenAIIcon } from '@/components/icons/openai-icon';
import { REGISTRY_AGENT_ICON_SVGS } from '@/components/icons/registry-agent-icons';
import { XaiIcon } from '@/components/icons/xai-icon';

import {
  ROUTING_GROUP_VENDOR_KEY,
  canonicalizeVendorName,
  inferSelectorVendor,
} from './model-vendor';
import { parts } from './parts';

interface VendorBrandSpec {
  tint: string;
  render: (className?: string) => ReactNode;
}

function RegistryGlyph({ name, className }: { name: string; className?: string }) {
  const raw = REGISTRY_AGENT_ICON_SVGS[name];
  if (!raw) return <Sparkles className={className} />;
  return <InlineSvg fillParent raw={raw} className={className} />;
}

const VENDOR_BRANDS: Record<string, VendorBrandSpec> = {
  [ROUTING_GROUP_VENDOR_KEY]: {
    tint: '#7c3aed',
    render: (className) => <Waypoints className={className} />,
  },
  Anthropic: {
    tint: '#d97757',
    render: (className) => <AnthropicIcon className={className} />,
  },
  OpenAI: {
    tint: '#10a37f',
    render: (className) => <OpenAIIcon className={className} />,
  },
  Google: {
    tint: '#4285f4',
    render: (className) => <SiGooglegemini className={className} />,
  },
  DeepSeek: {
    tint: '#4d6bfe',
    render: (className) => <DeepSeekIcon className={className} />,
  },
  Zhipu: {
    tint: '#0ea5a4',
    render: (className) => <GlmIcon className={className} />,
  },
  Qwen: {
    tint: '#615ced',
    render: (className) => <RegistryGlyph name="qwen-code" className={className} />,
  },
  MiniMax: {
    tint: '#7c3aed',
    render: (className) => <MinimaxIcon className={className} />,
  },
  Moonshot: {
    tint: '#334155',
    render: (className) => <KimiIcon className={className} />,
  },
  xAI: {
    tint: '#27272a',
    render: (className) => <XaiIcon className={className} />,
  },
  Meta: {
    tint: '#0467df',
    render: (className) => <MetaIcon className={className} />,
  },
  Mistral: {
    tint: '#f97316',
    render: (className) => <RegistryGlyph name="mistral-vibe" className={className} />,
  },
  Xiaomi: {
    tint: '#f97316',
    render: (className) => <SiXiaomi className={className} />,
  },
};

const FALLBACK_BRAND: VendorBrandSpec = {
  tint: '#52525b',
  render: (className) => <Sparkles className={className} />,
};

export function resolveModelVendorBrand(input: {
  vendor?: string;
  modelId?: string;
  displayName?: string;
}): VendorBrandSpec | undefined {
  const canonicalVendor = canonicalizeVendorName(input.vendor);
  if (canonicalVendor && Object.hasOwn(VENDOR_BRANDS, canonicalVendor)) {
    return VENDOR_BRANDS[canonicalVendor];
  }
  const inferred = input.modelId
    ? inferSelectorVendor(input.modelId, input.displayName)
    : undefined;
  if (inferred && Object.hasOwn(VENDOR_BRANDS, inferred)) {
    return VENDOR_BRANDS[inferred];
  }
  return undefined;
}

export function ModelVendorMark({
  vendor,
  modelId,
  displayName,
  size = 16,
  hideFallback = false,
}: {
  vendor?: string;
  modelId?: string;
  displayName?: string;
  size?: number;
  /** When true, renders nothing if no brand glyph matches (useful inside compact vendor pills). */
  hideFallback?: boolean;
}) {
  const brand = resolveModelVendorBrand({ vendor, modelId, displayName });
  if (!brand && hideFallback) return null;
  const resolved = brand ?? FALLBACK_BRAND;
  const glyph = stylex.props(parts.markGlyph);

  return (
    <span
      aria-hidden="true"
      {...stylex.props(parts.mark)}
      style={{
        width: size,
        height: size,
        fontSize: size * 0.44,
        ['--tint' as string]: resolved.tint,
      }}
    >
      {resolved.render(glyph.className)}
    </span>
  );
}
