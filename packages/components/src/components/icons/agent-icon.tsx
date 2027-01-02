import type { ReactNode } from 'react';
import { Bot, SquareTerminal } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { cn } from '@lody/views/lib/cn';
import {
  REGISTRY_ACP_AGENTS,
  getBuiltinAgentByAgentType,
  resolveAgentBrandId,
  type AgentBrandId,
  type AgentConfigCliType,
  type BuiltinAgentType,
} from '@lody/shared';
import { SiXiaomi } from 'react-icons/si';
import type { IconType } from 'react-icons';
import { AnthropicIcon } from './anthropic-icon';
import { DeepSeekIcon } from './deepseek-icon';
import { GlmIcon } from './glm-icon';
import { MinimaxIcon } from './minimax-icon';
import { OpenAIIcon } from './openai-icon';
import { InlineSvg } from './inline-svg';
import { REGISTRY_AGENT_ICON_SVGS } from './registry-agent-icons';
import { ICON_GLYPH_BOX_CLASS, iconSurface } from './surface';
import bubSvg from '@/assets/bub.svg?raw';
import dimcodeSvg from '@/assets/dimcode.svg?raw';
import ompSvg from '@/assets/omp.svg?raw';
import mcodeLogoSvg from '@/assets/mcode-logo.svg?raw';
import lodyAgentMarkSvg from '@/assets/lody-agent.svg?raw';

const lodyAgentSvg = lodyAgentMarkSvg.replaceAll('fill="#E2E8F0"', 'fill="currentColor"');

let registryNameMap: Map<string, string> | undefined;
const getRegistryNameMap = (): Map<string, string> => {
  registryNameMap ??= new Map(REGISTRY_ACP_AGENTS.map((a) => [a.id, a.name] as const));
  return registryNameMap;
};

export function getAgentDisplayName(
  cliType: AgentConfigCliType | null | undefined,
  agentType: string | null | undefined
): string | null {
  if (!cliType || !agentType) return null;
  if (cliType === 'builtin') {
    return getBuiltinAgentByAgentType(agentType)?.displayName ?? agentType;
  }
  // Custom agentTypes are per-config uuid slugs; the config's `name` is the
  // real display name, which callers with access to the config should prefer.
  if (cliType === 'custom') return 'Custom Agent';
  return getRegistryNameMap().get(agentType) ?? agentType;
}

type BrandIconComponent = (props: { className?: string }) => ReactNode;

function ReactBrandIcon({ icon: Icon, className }: { icon: IconType; className?: string }) {
  return (
    <span className={className} aria-hidden="true">
      <Icon size="1em" />
    </span>
  );
}

/**
 * Single source of truth mapping a provider brand to its icon. The preset
 * definitions in `agent-config-dialog.tsx` consume this too, so the dialog and
 * every avatar render the same glyph.
 */
export const AGENT_BRAND_ICONS: Record<AgentBrandId, BrandIconComponent> = {
  deepseek: DeepSeekIcon,
  mimo: ({ className }) => <ReactBrandIcon icon={SiXiaomi} className={className} />,
  minimax: MinimaxIcon,
  glm: GlmIcon,
};

export type AgentIconSlug =
  | { kind: 'builtin'; agentType: BuiltinAgentType }
  | { kind: 'registry'; agentType: string };

const DEMO_CUSTOM_AGENT_ICONS: ReadonlyMap<string, AgentIconSlug> = new Map([
  ['custom-demo-claude', { kind: 'builtin', agentType: 'claude' }],
  ['custom-demo-codex', { kind: 'builtin', agentType: 'codex' }],
  ['custom-demo-antigravity', { kind: 'builtin', agentType: 'antigravity' }],
  ['custom-demo-gemini', { kind: 'registry', agentType: 'gemini' }],
  ['custom-demo-kimi', { kind: 'builtin', agentType: 'kimi' }],
  ['custom-demo-devin', { kind: 'builtin', agentType: 'devin' }],
  ['custom-demo-pi', { kind: 'builtin', agentType: 'pi' }],
]);

export function AgentIcon({
  cliType,
  agentType,
  brandId,
  env,
  className,
  fallback,
}: {
  cliType: AgentConfigCliType;
  agentType: string;
  /** Override the generic icon when the provider cannot be identified. */
  fallback?: ReactNode;
  /** Provider brand persisted on the agent config (preset-created agents). */
  brandId?: AgentBrandId;
  /** Agent/session env; used to infer the brand for configs created before `brandId` existed. */
  env?: Record<string, string>;
  className?: string;
}) {
  const demoIcon = cliType === 'custom' ? DEMO_CUSTOM_AGENT_ICONS.get(agentType) : undefined;
  const resolvedCliType = demoIcon ? demoIcon.kind : cliType;
  const resolvedAgentType = demoIcon ? demoIcon.agentType : agentType;
  const cls = className ?? ICON_GLYPH_BOX_CLASS;
  const fill = stylex.props(iconSurface.glyphFill);
  /** The wrapper the raw registry markup is painted into. */
  const inlineGlyphClass = cn(fill.className, cls);
  if (resolvedCliType === 'custom') {
    return <SquareTerminal className={cls} />;
  }
  if (resolvedCliType === 'builtin') {
    // Preset-created agents run as builtin/claude but should show their provider
    // brand. Resolve brand first (env is the retroactive fallback); registry
    // agents are left untouched and keep their own icon.
    const brand = resolveAgentBrandId({ brandId, env });
    if (brand) {
      const BrandIcon = AGENT_BRAND_ICONS[brand];
      return <BrandIcon className={cls} />;
    }
    if (resolvedAgentType === 'claude') return <AnthropicIcon className={cls} />;
    if (resolvedAgentType === 'codex') return <OpenAIIcon className={cls} />;
    if (resolvedAgentType === 'deepseek') return <DeepSeekIcon className={cls} />;
    if (
      resolvedAgentType === 'bub' ||
      resolvedAgentType === 'dimcode' ||
      resolvedAgentType === 'minimax' ||
      resolvedAgentType === 'sorbet'
    ) {
      return (
        <InlineSvg
          fillParent
          raw={
            resolvedAgentType === 'sorbet'
              ? lodyAgentSvg
              : resolvedAgentType === 'dimcode'
                ? dimcodeSvg
                : resolvedAgentType === 'minimax'
                  ? mcodeLogoSvg
                  : bubSvg
          }
          className={inlineGlyphClass}
        />
      );
    }
    if (resolvedAgentType === 'omp') {
      return <InlineSvg fillParent raw={ompSvg} className={inlineGlyphClass} />;
    }
    if (resolvedAgentType === 'grok') {
      const grokRaw = REGISTRY_AGENT_ICON_SVGS['grok-build'];
      if (grokRaw) {
        return <InlineSvg fillParent raw={grokRaw} className={inlineGlyphClass} />;
      }
    }
  }
  if (resolvedCliType === 'registry' && resolvedAgentType === 'claude-p') {
    return <AnthropicIcon className={cls} />;
  }
  const raw =
    REGISTRY_AGENT_ICON_SVGS[
      resolvedCliType === 'builtin' && resolvedAgentType === 'antigravity'
        ? 'antigravity-acp'
        : resolvedCliType === 'builtin' && resolvedAgentType === 'pi'
          ? 'pi-acp'
          : resolvedAgentType
    ];
  if (raw) {
    return <InlineSvg fillParent raw={raw} className={inlineGlyphClass} />;
  }
  return fallback !== undefined ? fallback : <Bot className={cls} />;
}

export { DeepSeekIcon };
