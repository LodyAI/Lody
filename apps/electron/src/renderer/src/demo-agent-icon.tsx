// Only pnpm demo aliases the icon module. Keep the custom ACP transport so
// recording a branded agent never starts the real provider or asks for login.
import {
  AgentIcon as ProductAgentIcon,
  type AgentIconSlug
} from '@lody/components/components/icons/agent-icon'

export * from '@lody/components/components/icons/agent-icon'

const icons = new Map<string, AgentIconSlug>([
  ['custom-demo-claude', { kind: 'builtin', agentType: 'claude' }],
  ['custom-demo-codex', { kind: 'builtin', agentType: 'codex' }],
  ['custom-demo-antigravity', { kind: 'builtin', agentType: 'antigravity' }],
  ['custom-demo-gemini', { kind: 'registry', agentType: 'gemini' }],
  ['custom-demo-kimi', { kind: 'builtin', agentType: 'kimi' }],
  ['custom-demo-devin', { kind: 'builtin', agentType: 'devin' }]
])

export function AgentIcon(props: Parameters<typeof ProductAgentIcon>[0]) {
  const icon = props.cliType === 'custom' && icons.get(props.agentType)
  return icon ? (
    <ProductAgentIcon {...props} cliType={icon.kind} agentType={icon.agentType} />
  ) : (
    <ProductAgentIcon {...props} />
  )
}
