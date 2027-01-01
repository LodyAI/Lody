import { describe, expect, it } from 'vitest';

import type { McpServerId } from '../src/ids';
import {
  OFFICIAL_MCP_LOCALES,
  OFFICIAL_MCP_TEMPLATES,
  createMcpServerFromOfficialTemplate,
  describeMcpServer,
  findOfficialMcpTemplate,
  getOfficialMcpTemplate,
  getOfficialMcpTemplates,
} from '../src/official-mcp-catalog';
import { assertPublicMcpServer } from '../src/mcp-authentication';
import {
  getEffectiveDefaultMcpIds,
  getProjectMcpKey,
  toggleMcpDefaultId,
  normalizeMcpServerIdSelection,
  resolveSessionMcpServers,
  type WorkspaceMcpServerMeta,
} from '../src/workspace-mcp';

const serverId = (value: string): McpServerId => value as McpServerId;

const stdioServer = (
  id: string,
  overrides: Partial<WorkspaceMcpServerMeta> = {}
): WorkspaceMcpServerMeta => ({
  id: serverId(id),
  name: id,
  transport: 'stdio',
  connection: { transport: 'stdio', command: 'node' },
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

describe('workspace MCP resolution', () => {
  it('resolves stdio values and daemon environment passthrough', () => {
    const entry = stdioServer('stdio', {
      name: 'filesystem',
      connection: {
        transport: 'stdio',
        command: '${BIN}',
        args: ['--root', '${ROOT}'],
        env: { TOKEN: '${TOKEN}' },
        envPassthrough: ['HOME'],
      },
    });

    expect(
      resolveSessionMcpServers({
        catalog: { [entry.id]: entry },
        selectedIds: [entry.id],
        agentCapabilities: undefined,
        env: { BIN: 'node', ROOT: '/repo', TOKEN: 'secret', HOME: '/home/dev' },
      })
    ).toEqual({
      servers: [
        {
          name: 'filesystem',
          command: 'node',
          args: ['--root', '/repo'],
          env: [
            { name: 'TOKEN', value: 'secret' },
            { name: 'HOME', value: '/home/dev' },
          ],
        },
      ],
      problems: [],
    });
  });

  it('reports missing passthrough variables and skips the whole server', () => {
    const entry = stdioServer('stdio', {
      connection: { transport: 'stdio', command: 'node', envPassthrough: ['TOKEN'] },
    });
    const result = resolveSessionMcpServers({
      catalog: { [entry.id]: entry },
      selectedIds: [entry.id],
      agentCapabilities: undefined,
      env: {},
    });

    expect(result.servers).toEqual([]);
    expect(result.problems).toEqual([
      {
        kind: 'unresolved_env_var',
        mcpServerId: entry.id,
        name: entry.name,
        field: 'TOKEN',
        variable: 'TOKEN',
      },
    ]);
  });

  it('resolves HTTP bearer authorization and stable sorted headers', () => {
    const id = serverId('remote');
    const entry: WorkspaceMcpServerMeta = {
      id,
      name: 'remote',
      transport: 'http',
      connection: {
        transport: 'http',
        url: 'https://${HOST}/mcp',
        bearerToken: '${TOKEN}',
        headers: { Zebra: 'last', Alpha: '${ALPHA}' },
      },
      createdAt: 1,
      updatedAt: 1,
    };

    expect(
      resolveSessionMcpServers({
        catalog: { [id]: entry },
        selectedIds: [id],
        agentCapabilities: { http: true },
        env: { HOST: 'example.test', TOKEN: 'secret', ALPHA: 'first' },
      }).servers
    ).toEqual([
      {
        type: 'http',
        name: 'remote',
        url: 'https://example.test/mcp',
        headers: [
          { name: 'Authorization', value: 'Bearer secret' },
          { name: 'Alpha', value: 'first' },
          { name: 'Zebra', value: 'last' },
        ],
      },
    ]);
  });

  it('reports every resolver problem kind at its decision boundary', () => {
    const missing = stdioServer('missing', { connection: undefined });
    const invalid = stdioServer('invalid', {
      connection: { transport: 'stdio', command: '   ' },
    });
    const httpId = serverId('http');
    const http: WorkspaceMcpServerMeta = {
      id: httpId,
      name: 'http',
      transport: 'http',
      connection: { transport: 'http', url: 'https://example.test' },
      createdAt: 1,
      updatedAt: 1,
    };
    const unresolved = stdioServer('unresolved', {
      connection: { transport: 'stdio', command: '${BIN}' },
    });

    const result = resolveSessionMcpServers({
      catalog: { missing, invalid, http, unresolved },
      selectedIds: ['unknown', missing.id, http.id, invalid.id, unresolved.id],
      agentCapabilities: { http: false },
      env: {},
    });

    expect(result.problems.map(({ kind }) => kind)).toEqual([
      'unknown_server',
      'missing_connection',
      'unsupported_transport',
      'invalid_connection',
      'unresolved_env_var',
    ]);
  });

  it('deduplicates ids and lets a valid sibling survive a failure', () => {
    const good = stdioServer('good');
    const bad = stdioServer('bad', {
      connection: { transport: 'stdio', command: '${MISSING}' },
    });
    const result = resolveSessionMcpServers({
      catalog: { good, bad },
      selectedIds: [bad.id, good.id, good.id],
      agentCapabilities: undefined,
      env: {},
    });

    expect(result.servers.map(({ name }) => name)).toEqual(['good']);
    expect(result.problems).toHaveLength(1);
  });
});

describe('workspace MCP guards and normalization', () => {
  it('keeps explicit empty selections distinct from absent selections', () => {
    expect(normalizeMcpServerIdSelection([])).toEqual([]);
    expect(normalizeMcpServerIdSelection(undefined)).toBeUndefined();
    expect(normalizeMcpServerIdSelection([' one ', '', 'one', 42, 'two'])).toEqual(['one', 'two']);
  });
});

describe('project default selection', () => {
  it('inherits only absent preferences and filters deleted ids without re-enabling defaults', () => {
    const catalog = [stdioServer('a', { enabledByDefault: true }), stdioServer('b')];
    expect(getEffectiveDefaultMcpIds(catalog)).toEqual(['a']);
    expect(getEffectiveDefaultMcpIds(catalog, { project: { ids: [] } })).toEqual([]);
    expect(
      getEffectiveDefaultMcpIds(catalog, {
        project: { ids: [serverId('b'), serverId('gone'), serverId('b')] },
      })
    ).toEqual(['b']);
    expect(
      getEffectiveDefaultMcpIds([...catalog, stdioServer('new', { enabledByDefault: true })], {
        project: { ids: [serverId('b')] },
      })
    ).toEqual(['b']);
  });

  it('prefers project defaults over machine defaults, and machine defaults over workspace defaults', () => {
    const catalog = [
      stdioServer('workspace', { enabledByDefault: true }),
      stdioServer('mac'),
      stdioServer('win'),
      stdioServer('project'),
    ];
    expect(getEffectiveDefaultMcpIds(catalog, { machine: { ids: [serverId('mac')] } })).toEqual([
      'mac',
    ]);
    expect(getEffectiveDefaultMcpIds(catalog, { machine: { ids: [] } })).toEqual([]);
    expect(
      getEffectiveDefaultMcpIds(catalog, {
        project: { ids: [serverId('project')] },
        machine: { ids: [serverId('mac')] },
      })
    ).toEqual(['project']);
    expect(
      getEffectiveDefaultMcpIds(catalog, {
        project: { ids: [] },
        machine: { ids: [serverId('mac')] },
      })
    ).toEqual([]);
    expect(toggleMcpDefaultId([serverId('mac')], serverId('win'), true)).toEqual(['mac', 'win']);
    expect(toggleMcpDefaultId([serverId('mac'), serverId('win')], serverId('mac'), false)).toEqual([
      'win',
    ]);
  });

  it('shares project defaults across branches but isolates project kinds and machines', () => {
    const local = {
      kind: 'local' as const,
      localProjectId: 'project' as import('../src/project').LocalProjectId,
      githubRepoFullName: 'Example/Repo',
    };
    expect(getProjectMcpKey(local, 'a')).toBe(
      getProjectMcpKey({ ...local, branch: 'feature', useWorktree: true }, 'a')
    );
    expect(getProjectMcpKey(local, 'a')).not.toBe(getProjectMcpKey(local, 'b'));
    expect(getProjectMcpKey(local)).toBeUndefined();
    const github = { kind: 'github' as const, repoFullName: 'Example/Repo', branch: 'main' };
    expect(getProjectMcpKey(github)).toBe(
      getProjectMcpKey({ ...github, repoFullName: 'example/repo', branch: 'feature' })
    );
    expect(getProjectMcpKey(github)).not.toBe(getProjectMcpKey(local, 'a'));
  });
});

describe('official MCP catalog', () => {
  it('produces entries every shared writer accepts and recognises them again', () => {
    for (const template of OFFICIAL_MCP_TEMPLATES) {
      const entry = createMcpServerFromOfficialTemplate(template, {
        id: serverId(`official-${template.id}`),
        now: 1,
      });
      expect(() => assertPublicMcpServer(entry)).not.toThrow();
      expect(entry.enabledByDefault).toBe(false);
      expect(findOfficialMcpTemplate(entry.connection)?.id).toBe(template.id);
      // Only OAuth templates need this machine's sign-in before they can start.
      expect(entry.connection?.authentication === 'local').toBe(
        template.authentication === 'oauth'
      );
    }
  });

  it('keeps every entry complete on its own: unique id, every language, a usable logo', () => {
    const ids = OFFICIAL_MCP_TEMPLATES.map((template) => template.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const template of OFFICIAL_MCP_TEMPLATES) {
      for (const locale of OFFICIAL_MCP_LOCALES)
        expect(template.description[locale]?.trim(), `${template.id} ${locale}`).toBeTruthy();
      if (!template.logo) continue;
      expect(template.logo.viewBox).toMatch(/^[\d.]+ [\d.]+ [\d.]+ [\d.]+$/);
      expect(template.logo.shapes.length).toBeGreaterThan(0);
      for (const shape of template.logo.shapes)
        expect(shape.fill).toMatch(/^(#[0-9A-Fa-f]{3,8}|currentColor|white)$/);
    }
  });

  it('hides beta templates by default while still resolving them when enabled or already added', () => {
    const defaultIds = getOfficialMcpTemplates().map((template) => template.id);
    const allIds = getOfficialMcpTemplates({ includeBeta: true }).map((template) => template.id);
    expect(defaultIds).not.toContain('google-analytics');
    expect(allIds).toContain('google-analytics');
    expect(allIds).toEqual(OFFICIAL_MCP_TEMPLATES.map((template) => template.id));
    expect(getOfficialMcpTemplate('google-analytics')?.beta).toBe(true);
    expect(
      findOfficialMcpTemplate({ transport: 'http', url: 'https://ga-mcp.lody.ai/mcp' })?.id
    ).toBe('google-analytics');
  });

  it('recognises edited endpoints by host, path and package, not by exact text', () => {
    expect(
      findOfficialMcpTemplate({ transport: 'http', url: 'https://MCP.LINEAR.APP/mcp/' })?.id
    ).toBe('linear');
    expect(
      findOfficialMcpTemplate({ transport: 'http', url: 'https://ga-mcp.lody.ai/mcp' })?.id
    ).toBe('google-analytics');
    expect(
      findOfficialMcpTemplate({ transport: 'http', url: 'https://GA-MCP.LODY.AI/mcp/' })?.id
    ).toBe('google-analytics');
    expect(
      findOfficialMcpTemplate({ transport: 'http', url: 'http://ga-mcp.lody.ai/mcp' })
    ).toBe(undefined);
    expect(
      findOfficialMcpTemplate({
        transport: 'http',
        url: 'https://api.githubcopilot.com/mcp',
        bearerToken: '${GITHUB_PERSONAL_ACCESS_TOKEN}',
      })?.id
    ).toBe('github');
    expect(
      findOfficialMcpTemplate({
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@playwright/mcp@0.0.40', '--headless'],
      })?.id
    ).toBe('playwright');
    expect(findOfficialMcpTemplate({ transport: 'http', url: 'http://mcp.linear.app/mcp' })).toBe(
      undefined
    );
    // Desktop apps serve plain HTTP on each machine's loopback; nothing else may be plain HTTP.
    expect(
      findOfficialMcpTemplate({ transport: 'http', url: 'http://127.0.0.1:3845/mcp/' })?.id
    ).toBe('figma-desktop');
    expect(findOfficialMcpTemplate({ transport: 'http', url: 'http://192.168.1.5:3845/mcp' })).toBe(
      undefined
    );
    expect(
      findOfficialMcpTemplate({ transport: 'http', url: 'https://mcp.linear.app/other' })
    ).toBe(undefined);
  });

  it('describes official entries in the reader language and keeps authored descriptions', () => {
    const linear = OFFICIAL_MCP_TEMPLATES.find((template) => template.id === 'linear')!;
    const entry = createMcpServerFromOfficialTemplate(linear, { id: serverId('l'), now: 1 });
    expect(entry.description).toBeUndefined();
    expect(describeMcpServer(entry, 'zh_CN')).toBe(linear.description.zh_CN);
    expect(describeMcpServer(entry, 'xx')).toBe(linear.description.en);
    expect(describeMcpServer({ ...entry, description: ' Team tracker ' }, 'zh_CN')).toBe(
      'Team tracker'
    );
    expect(describeMcpServer(stdioServer('custom'), 'zh_CN')).toBeUndefined();
  });
});
