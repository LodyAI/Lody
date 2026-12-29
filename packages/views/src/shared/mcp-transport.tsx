import { Globe, SquareTerminal } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { withClassName } from '../lib/stylex';

export type McpTransport = 'stdio' | 'http';

const styles = stylex.create({
  icon: { width: '14px', height: '14px' },
});

export const MCP_TRANSPORTS: readonly McpTransport[] = ['stdio', 'http'];

export const MCP_TRANSPORT_LABELS: Record<McpTransport, string> = {
  stdio: 'stdio',
  http: 'Streamable HTTP',
};

export const MCP_TRANSPORT_SHORT_LABELS: Record<McpTransport, string> = {
  stdio: 'stdio',
  http: 'HTTP',
};

export function McpTransportIcon({
  transport,
  className,
}: {
  transport: McpTransport;
  className?: string;
}) {
  const Icon = transport === 'http' ? Globe : SquareTerminal;
  return <Icon {...withClassName(stylex.props(styles.icon), className)} aria-hidden="true" />;
}
