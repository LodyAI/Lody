import type { McpConnectionSpec, McpTransport, WorkspaceMcpServerMeta } from './workspace-mcp';
import type { McpServerId } from './ids';

/**
 * Lody's maintained catalog of MCP services. A template is a credential-free
 * starting point for an ordinary workspace entry: adding one writes a normal
 * `WorkspaceMcpServerMeta` row, so sessions, defaults and authentication need no
 * template awareness. Rows carry no template id; `findOfficialMcpTemplate`
 * recognises an entry by its endpoint.
 */
export const OFFICIAL_MCP_TEMPLATE_IDS = [
  'context7',
  'deepwiki',
  'microsoft-learn',
  'cloudflare-docs',
  'linear',
  'sentry',
  'notion',
  'supabase',
  'github',
  'playwright',
] as const;
export type OfficialMcpTemplateId = (typeof OFFICIAL_MCP_TEMPLATE_IDS)[number];

/**
 * - `none`: works anonymously.
 * - `oauth`: the service's own sign-in; each machine authorizes in its local vault.
 * - `token`: a personal token stored in the machine's vault or read from `${VAR}`.
 */
export type OfficialMcpAuthentication = 'none' | 'oauth' | 'token';

export type OfficialMcpTemplate = {
  id: OfficialMcpTemplateId;
  name: string;
  publisher: string;
  /** English fallback; product surfaces translate by template id. */
  description: string;
  category: 'documentation' | 'productivity' | 'development' | 'browser';
  transport: McpTransport;
  authentication: OfficialMcpAuthentication;
  /**
   * The shared connection an added entry starts from. OAuth templates are
   * already marked `authentication: 'local'`; token templates are not, because
   * a `${VAR}` reference is a complete shared connection while a literal token
   * marks the entry local when the editor separates it.
   */
  connection: McpConnectionSpec;
  /** Credential the service reads; values are never part of a template. */
  credential?: {
    kind: 'bearer' | 'header';
    /** Header name for `kind: 'header'`. */
    header?: string;
    environmentVariable: string;
    required: boolean;
  };
  /** The provider's public documentation page. Never fetched by Lody. */
  documentationUrl: string;
  /** stdio templates are recognised by package, so a pinned version still matches. */
  packageName?: string;
};

export const OFFICIAL_MCP_TEMPLATES: readonly OfficialMcpTemplate[] = [
  {
    id: 'context7',
    name: 'Context7',
    publisher: 'Upstash',
    description: 'Up-to-date library documentation and code examples.',
    category: 'documentation',
    transport: 'http',
    authentication: 'none',
    connection: { transport: 'http', url: 'https://mcp.context7.com/mcp' },
    credential: {
      kind: 'header',
      header: 'CONTEXT7_API_KEY',
      environmentVariable: 'CONTEXT7_API_KEY',
      required: false,
    },
    documentationUrl: 'https://github.com/upstash/context7',
  },
  {
    id: 'deepwiki',
    name: 'DeepWiki',
    publisher: 'Cognition',
    description: 'Ask questions about public GitHub repositories.',
    category: 'documentation',
    transport: 'http',
    authentication: 'none',
    connection: { transport: 'http', url: 'https://mcp.deepwiki.com/mcp' },
    documentationUrl: 'https://docs.devin.ai/work-with-devin/deepwiki-mcp',
  },
  {
    id: 'microsoft-learn',
    name: 'Microsoft Learn',
    publisher: 'Microsoft',
    description: 'Search official Microsoft and Azure documentation.',
    category: 'documentation',
    transport: 'http',
    authentication: 'none',
    connection: { transport: 'http', url: 'https://learn.microsoft.com/api/mcp' },
    documentationUrl: 'https://learn.microsoft.com/training/support/mcp',
  },
  {
    id: 'cloudflare-docs',
    name: 'Cloudflare Docs',
    publisher: 'Cloudflare',
    description: 'Search Cloudflare developer documentation.',
    category: 'documentation',
    transport: 'http',
    authentication: 'none',
    connection: { transport: 'http', url: 'https://docs.mcp.cloudflare.com/mcp' },
    documentationUrl: 'https://developers.cloudflare.com/agents/model-context-protocol/',
  },
  {
    id: 'linear',
    name: 'Linear',
    publisher: 'Linear',
    description: 'Find, create and update Linear issues and projects.',
    category: 'productivity',
    transport: 'http',
    authentication: 'oauth',
    connection: { transport: 'http', url: 'https://mcp.linear.app/mcp', authentication: 'local' },
    documentationUrl: 'https://linear.app/docs/mcp',
  },
  {
    id: 'sentry',
    name: 'Sentry',
    publisher: 'Sentry',
    description: 'Investigate Sentry issues, errors and releases.',
    category: 'development',
    transport: 'http',
    authentication: 'oauth',
    connection: { transport: 'http', url: 'https://mcp.sentry.dev/mcp', authentication: 'local' },
    documentationUrl: 'https://docs.sentry.io/product/sentry-mcp/',
  },
  {
    id: 'notion',
    name: 'Notion',
    publisher: 'Notion',
    description: 'Search and edit pages and databases in Notion.',
    category: 'productivity',
    transport: 'http',
    authentication: 'oauth',
    connection: { transport: 'http', url: 'https://mcp.notion.com/mcp', authentication: 'local' },
    documentationUrl: 'https://developers.notion.com/docs/mcp',
  },
  {
    id: 'supabase',
    name: 'Supabase',
    publisher: 'Supabase',
    description: 'Manage Supabase projects, databases and edge functions.',
    category: 'development',
    transport: 'http',
    authentication: 'oauth',
    connection: {
      transport: 'http',
      url: 'https://mcp.supabase.com/mcp',
      authentication: 'local',
    },
    documentationUrl: 'https://supabase.com/docs/guides/getting-started/mcp',
  },
  {
    id: 'github',
    name: 'GitHub',
    publisher: 'GitHub',
    description: 'Work with repositories, issues and pull requests on GitHub.',
    category: 'development',
    transport: 'http',
    authentication: 'token',
    connection: { transport: 'http', url: 'https://api.githubcopilot.com/mcp/' },
    credential: {
      kind: 'bearer',
      environmentVariable: 'GITHUB_PERSONAL_ACCESS_TOKEN',
      required: true,
    },
    documentationUrl: 'https://github.com/github/github-mcp-server',
  },
  {
    id: 'playwright',
    name: 'Playwright',
    publisher: 'Microsoft',
    description: 'Drive a local browser for testing and web automation.',
    category: 'browser',
    transport: 'stdio',
    authentication: 'none',
    connection: { transport: 'stdio', command: 'npx', args: ['-y', '@playwright/mcp@latest'] },
    documentationUrl: 'https://github.com/microsoft/playwright-mcp',
    packageName: '@playwright/mcp',
  },
];

export const isOfficialMcpTemplateId = (value: unknown): value is OfficialMcpTemplateId =>
  typeof value === 'string' && (OFFICIAL_MCP_TEMPLATE_IDS as readonly string[]).includes(value);

export const getOfficialMcpTemplate = (
  id: OfficialMcpTemplateId
): OfficialMcpTemplate | undefined => OFFICIAL_MCP_TEMPLATES.find((template) => template.id === id);

const endpointKey = (value: string): string | undefined => {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:') return undefined;
    return `${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return undefined;
  }
};

/** Package name of an npm spec (`@scope/name@1.2.3` → `@scope/name`). */
const packageOf = (spec: string): string => {
  const at = spec.indexOf('@', spec.startsWith('@') ? 1 : 0);
  return at > 0 ? spec.slice(0, at) : spec;
};

/**
 * The template an entry was made from, recognised by its endpoint: the HTTPS
 * host and path (ignoring a trailing slash), or the stdio package it runs.
 */
export function findOfficialMcpTemplate(
  connection: McpConnectionSpec | undefined
): OfficialMcpTemplate | undefined {
  if (!connection) return undefined;
  if (connection.transport === 'http') {
    const key = endpointKey(connection.url);
    if (!key) return undefined;
    return OFFICIAL_MCP_TEMPLATES.find(
      (template) =>
        template.connection.transport === 'http' && endpointKey(template.connection.url) === key
    );
  }
  const packages = (connection.args ?? []).map(packageOf);
  return OFFICIAL_MCP_TEMPLATES.find(
    (template) =>
      template.connection.transport === 'stdio' &&
      template.packageName !== undefined &&
      template.connection.command === connection.command.trim() &&
      packages.includes(template.packageName)
  );
}

/** Workspace entries made from each template, in catalog order. */
export function groupWorkspaceMcpServersByOfficialTemplate(
  servers: readonly WorkspaceMcpServerMeta[]
): Map<OfficialMcpTemplateId, WorkspaceMcpServerMeta[]> {
  const groups = new Map<OfficialMcpTemplateId, WorkspaceMcpServerMeta[]>();
  for (const server of servers) {
    const template = findOfficialMcpTemplate(server.connection);
    if (!template) continue;
    const group = groups.get(template.id) ?? [];
    group.push(server);
    groups.set(template.id, group);
  }
  return groups;
}

/** A new workspace entry from a template; the caller writes it like any other entry. */
export function createMcpServerFromOfficialTemplate(
  template: OfficialMcpTemplate,
  options: {
    id: McpServerId;
    now: number;
    name?: string;
    enabledByDefault?: boolean;
    createdBy?: string;
  }
): WorkspaceMcpServerMeta {
  const connection = structuredClone(template.connection);
  return {
    id: options.id,
    name: options.name?.trim() || template.name,
    transport: template.transport,
    description: template.description,
    connection,
    enabledByDefault: options.enabledByDefault === true,
    createdAt: options.now,
    updatedAt: options.now,
    ...(options.createdBy ? { createdBy: options.createdBy } : {}),
  };
}
