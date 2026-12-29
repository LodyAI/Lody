import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {
  Flock,
  LoroDoc,
  appendSessionUserTurn,
  createGitFixtureRepo,
  registerMockAcpV2,
  localSessionControl,
  startDaemon,
  waitUntil,
} from './harness.mts';

class TerminalSocketClient {
  private socket: net.Socket | null = null;
  private buf = '';
  readonly events: any[] = [];
  private readonly socketPath: string;

  constructor(socketPath: string) {
    this.socketPath = socketPath;
  }

  async connect(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection(this.socketPath);
      this.socket = sock;
      sock.once('connect', () => resolve());
      sock.once('error', reject);
      sock.on('data', (chunk) => {
        this.buf += chunk.toString('utf8');
        let idx: number;
        while ((idx = this.buf.indexOf('\n')) !== -1) {
          const line = this.buf.slice(0, idx).trim();
          this.buf = this.buf.slice(idx + 1);
          if (!line) continue;
          try {
            this.events.push(JSON.parse(line));
          } catch {}
        }
      });
    });
  }

  send(msg: Record<string, unknown>): void {
    this.socket?.write(`${JSON.stringify(msg)}\n`);
  }

  close(): void {
    this.socket?.destroy();
    this.socket = null;
  }
}

test('07.1 Local Terminal PTY server supports list, open, attach, input/output, resize, and close', async () => {
  const daemon = await startDaemon();
  const dp = await daemon.connectDataPlane();
  const term = new TerminalSocketClient(daemon.terminalSocketPath);
  try {
    const mid = daemon.machineId;
    const wsId = daemon.workspaceId;
    const repoDir = createGitFixtureRepo(daemon.tmpRoot);
    const addRes = await daemon.projectControl({
      type: 'local-project/add',
      machineId: mid,
      rootPath: repoDir,
      workspace: wsId,
    });
    assert.equal(addRes.status, 200);
    const localProjectId = addRes.json.result.localProjectId as string;

    const sid = crypto.randomUUID();
    const roomId = `session-${sid}`;
    await dp.join(wsId, 'peer-term', { scope: 'meta' });
    const meta = new Flock('peer-term');
    meta.set(['e', roomId], true);
    meta.set(['m', roomId, 'id'], sid);
    meta.set(['m', roomId, 'machineId'], mid);
    meta.set(['m', roomId, 'userId'], daemon.userId);
    meta.set(['m', roomId, 'cliType'], 'custom');
    meta.set(['m', roomId, 'agentType'], 'mock-parity-v2');
    meta.set(['m', roomId, 'isArchived'], false);
    meta.set(['m', roomId, 'createdAt'], new Date().toISOString());
    meta.set(['m', roomId, 'status'], { type: 'idle' });
    meta.set(['m', roomId, 'project'], {
      type: 'local',
      id: localProjectId,
      name: 'parity-term-repo',
      path: repoDir,
    });
    dp.sendUpdate(wsId, 'peer-term', { scope: 'meta' }, { kind: 'flock-json', bundle: meta.exportJson() });

    await waitUntil(() => fs.existsSync(daemon.terminalSocketPath), 'terminal unix socket exists');
    await term.connect();

    await waitUntil(async () => {
      const reqId = `list-${crypto.randomUUID().slice(0, 8)}`;
      term.send({ type: 'list', requestId: reqId, sessionId: sid });
      const ev = await waitUntil(
        () => term.events.find((e) => e.requestId === reqId),
        'list response',
        3_000
      );
      return ev.type === 'terminals';
    }, 'terminal server recognizes session');

    const openReqId = `open-${crypto.randomUUID().slice(0, 8)}`;
    term.send({ type: 'open', requestId: openReqId, sessionId: sid, cols: 80, rows: 24 });
    const opened = await waitUntil(
      () => term.events.find((e) => e.requestId === openReqId && (e.type === 'opened' || e.type === 'error')),
      'terminal opened event'
    );
    assert.equal(opened.type, 'opened', JSON.stringify(opened));
    const terminalId = opened.terminalId as string;

    term.send({ type: 'attach', requestId: 'attach-1', terminalId, cols: 80, rows: 24 });
    await waitUntil(
      () => term.events.some((e) => e.terminalId === terminalId && (e.type === 'title' || e.type === 'data')),
      'terminal attach acknowledged'
    );

    term.send({ type: 'resize', requestId: 'resize-1', terminalId, cols: 100, rows: 30 });
    term.send({ type: 'input', requestId: 'in-1', terminalId, data: 'echo PARITY_PTY_OK_123\r' });

    await waitUntil(
      () => {
        const out = term.events
          .filter((e) => e.type === 'data' && e.terminalId === terminalId)
          .map((e) => String(e.data ?? ''))
          .join('');
        return out.includes('PARITY_PTY_OK_123');
      },
      'PTY echoes command output PARITY_PTY_OK_123',
      15_000
    );

    term.send({ type: 'close', requestId: 'close-1', terminalId });
    await waitUntil(
      () => term.events.some((e) => e.type === 'exit' && e.terminalId === terminalId),
      'PTY emits exit event on close',
      10_000
    );
  } finally {
    term.close();
    dp.close();
    await daemon.stop();
  }
});

test('07.2 Lody MCP HTTP server injected into ACP session/new exposes complete lody_* tool surface', async () => {
  const mcpDumpPath = path.join('/tmp', `parity-mcp-${crypto.randomUUID().slice(0, 8)}.json`);
  const daemon = await startDaemon({
    extraEnv: { PARITY_MCP_DUMP_PATH: mcpDumpPath },
  });
  const dp = await daemon.connectDataPlane();
  try {
    const mid = daemon.machineId;
    const wsId = daemon.workspaceId;
    const repoDir = createGitFixtureRepo(daemon.tmpRoot);

    const addRes = await daemon.projectControl({
      type: 'local-project/add',
      machineId: mid,
      rootPath: repoDir,
      workspace: wsId,
    });
    const localProjectId = addRes.json.result.localProjectId as string;

    await registerMockAcpV2(daemon, dp);

    const sid = crypto.randomUUID();
    const roomId = `session-${sid}`;
    const sessionRoom = { scope: 'doc' as const, docId: roomId };
    await dp.join(wsId, 'peer-mcp', { scope: 'meta' });
    await dp.join(wsId, 'peer-mcp', sessionRoom);

    const doc = new LoroDoc();
    appendSessionUserTurn(doc, sid, 'turn-mcp-1', 'Check MCP tools', { userId: daemon.userId });
    dp.sendUpdate(wsId, 'peer-mcp', sessionRoom, {
      kind: 'doc-update',
      dataBase64: Buffer.from(doc.export({ mode: 'snapshot' })).toString('base64'),
    });

    const meta = new Flock('peer-mcp');
    meta.set(['e', roomId], true);
    meta.set(['m', roomId, 'id'], sid);
    meta.set(['m', roomId, 'machineId'], mid);
    meta.set(['m', roomId, 'userId'], daemon.userId);
    meta.set(['m', roomId, 'cliType'], 'custom');
    meta.set(['m', roomId, 'agentType'], 'mock-parity-v2');
    meta.set(['m', roomId, 'agentConfigId'], 'cfg-parity-v2');
    meta.set(['m', roomId, 'isArchived'], false);
    meta.set(['m', roomId, 'createdAt'], new Date().toISOString());
    meta.set(['m', roomId, 'status'], { type: 'initializing' });
    meta.set(['m', roomId, 'historyBackend'], 'loro');
    meta.set(['m', roomId, 'latestUserMsgId'], 'turn-mcp-1');
    meta.set(['m', roomId, 'project'], {
      type: 'local',
      id: localProjectId,
      name: 'parity-mcp-repo',
      path: repoDir,
    });
    dp.sendUpdate(wsId, 'peer-mcp', { scope: 'meta' }, { kind: 'flock-json', bundle: meta.exportJson() });

    await waitUntil(() => fs.existsSync(mcpDumpPath), 'mock ACP received mcpServers in session/new', 20_000);
    const mcpServers = JSON.parse(fs.readFileSync(mcpDumpPath, 'utf8')) as any[];
    assert.ok(Array.isArray(mcpServers) && mcpServers.length > 0, `expected injected mcpServers, got: ${JSON.stringify(mcpServers)}`);

    const lodyHttp = mcpServers.find((s) => s.name === 'lody' && s.type === 'http' && typeof s.url === 'string');
    assert.ok(lodyHttp, `expected http lody MCP server in session/new, got: ${JSON.stringify(mcpServers)}`);

    const mcpHeaders: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (Array.isArray(lodyHttp.headers)) {
      for (const h of lodyHttp.headers) {
        if (h?.name && h?.value) mcpHeaders[h.name] = h.value;
      }
    }

    const postMcp = async (body: Record<string, unknown>, sessionHeader?: string) => {
      const headers = { ...mcpHeaders, ...(sessionHeader ? { 'mcp-session-id': sessionHeader } : {}) };
      const res = await fetch(lodyHttp.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let parsed: any = null;
      if (text.trim().startsWith('{')) {
        parsed = JSON.parse(text);
      } else {
        for (const line of text.split('\n')) {
          if (line.startsWith('data:')) {
            const payload = line.slice(5).trim();
            if (payload.startsWith('{')) parsed = JSON.parse(payload);
          }
        }
      }
      return { status: res.status, sessionId: res.headers.get('mcp-session-id') ?? undefined, json: parsed, raw: text };
    };

    const init = await postMcp({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'parity-e2e', version: '1.0.0' },
      },
    });
    assert.equal(init.status, 200, init.raw);
    assert.ok(init.json?.result?.serverInfo, JSON.stringify(init.json));

    const toolsRes = await postMcp(
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      init.sessionId
    );
    assert.equal(toolsRes.status, 200, toolsRes.raw);
    const toolNames: string[] = (toolsRes.json?.result?.tools ?? []).map((t: any) => t.name);
    for (const requiredTool of [
      'lody_help',
      'lody_catalog',
      'lody_session_list',
      'lody_session_history',
      'lody_session_create',
      'lody_session_chat',
      'lody_schedule',
      'lody_automation',
      'lody_report_preview_candidate',
    ]) {
      assert.ok(toolNames.includes(requiredTool), `missing MCP tool ${requiredTool}; got: ${toolNames.join(', ')}`);
    }

    const helpCall = await postMcp(
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'lody_help', arguments: {} } },
      init.sessionId
    );
    assert.equal(helpCall.status, 200, helpCall.raw);
    assert.ok(Array.isArray(helpCall.json?.result?.content) && helpCall.json.result.content.length > 0);

    let nextRpcId = 4;
    const callCatalog = async (args: Record<string, unknown>) => {
      const rpcId = nextRpcId++;
      const res = await postMcp(
        {
          jsonrpc: '2.0',
          id: rpcId,
          method: 'tools/call',
          params: { name: 'lody_catalog', arguments: args },
        },
        init.sessionId
      );
      assert.equal(res.status, 200, res.raw);
      if (res.json?.error) {
        return {
          isError: true,
          payload: res.json,
          rawText: res.raw,
        };
      }
      const result = res.json?.result;
      assert.ok(
        Array.isArray(result?.content) && result.content.length > 0,
        `missing content: ${res.raw}`
      );
      const text = result.content[0]?.text;
      assert.equal(typeof text, 'string', `expected text payload: ${res.raw}`);
      let payload: any = null;
      if (text.trim().startsWith('{')) {
        payload = JSON.parse(text);
      }
      return {
        isError: Boolean(result.isError),
        payload,
        rawText: text as string,
      };
    };

    const offlineMachines = await callCatalog({
      action: 'machines',
      arguments: { onlineStatus: 'offline' },
    });
    assert.equal(offlineMachines.isError, false, offlineMachines.rawText);
    assert.equal(offlineMachines.payload?.ok, true, offlineMachines.rawText);
    assert.equal(offlineMachines.payload?.workspaceId, wsId, offlineMachines.rawText);
    assert.deepEqual(offlineMachines.payload?.items, []);
    assert.equal(offlineMachines.payload?.hasMore, false, offlineMachines.rawText);

    const onlineMachines = await callCatalog({
      action: 'machines',
      arguments: { onlineStatus: 'online' },
    });
    assert.equal(onlineMachines.isError, false, onlineMachines.rawText);
    assert.equal(onlineMachines.payload?.ok, true, onlineMachines.rawText);
    assert.equal(onlineMachines.payload?.workspaceId, wsId, onlineMachines.rawText);
    assert.ok(
      Array.isArray(onlineMachines.payload?.items) &&
        onlineMachines.payload.items.some(
          (m: any) =>
            m.id === mid &&
            m.onlineStatus === 'online' &&
            m.canUse === true &&
            m.availability?.state === 'available' &&
            !('online' in m)
        ),
      onlineMachines.rawText
    );

    const noMatchProjects = await callCatalog({
      action: 'projects',
      arguments: { query: 'nonexistent-repo-xyz-999' },
    });
    assert.equal(noMatchProjects.isError, false, noMatchProjects.rawText);
    assert.equal(noMatchProjects.payload?.ok, true, noMatchProjects.rawText);
    assert.equal(noMatchProjects.payload?.workspaceId, wsId, noMatchProjects.rawText);
    assert.deepEqual(noMatchProjects.payload?.items, []);
    assert.equal(noMatchProjects.payload?.hasMore, false, noMatchProjects.rawText);

    const localProjects = await callCatalog({
      action: 'projects',
      arguments: { kind: 'local' },
    });
    assert.equal(localProjects.isError, false, localProjects.rawText);
    assert.equal(localProjects.payload?.ok, true, localProjects.rawText);
    assert.equal(localProjects.payload?.workspaceId, wsId, localProjects.rawText);
    assert.ok(
      Array.isArray(localProjects.payload?.items) &&
        localProjects.payload.items.some(
          (p: any) =>
            p.id === localProjectId &&
            p.kind === 'local' &&
            p.machineId === mid &&
            p.availability?.state === 'available'
        ),
      localProjects.rawText
    );

    const agentConfigs = await callCatalog({ action: 'agent_configs' });
    assert.equal(agentConfigs.isError, false, agentConfigs.rawText);
    assert.equal(agentConfigs.payload?.ok, true, agentConfigs.rawText);
    assert.equal(agentConfigs.payload?.workspaceId, wsId, agentConfigs.rawText);
    const seededCfg = Array.isArray(agentConfigs.payload?.items)
      ? agentConfigs.payload.items.find((c: any) => c.id === 'cfg-parity-v2')
      : undefined;
    assert.ok(
      seededCfg &&
        seededCfg.machineId === mid &&
        seededCfg.cliType === 'custom' &&
        seededCfg.agentType === 'mock-parity-v2' &&
        seededCfg.availability?.state === 'available',
      agentConfigs.rawText
    );
    assert.equal('customAcp' in seededCfg, false, agentConfigs.rawText);
    assert.equal('env' in seededCfg, false, agentConfigs.rawText);
    assert.equal(agentConfigs.rawText.includes(daemon.tmpRoot), false, agentConfigs.rawText);

    const roles = await callCatalog({
      action: 'agent_roles',
      arguments: { query: 'nonexistent-role-xyz' },
    });
    assert.equal(roles.isError, false, roles.rawText);
    assert.equal(roles.payload?.ok, true, roles.rawText);
    assert.equal(roles.payload?.workspaceId, wsId, roles.rawText);
    assert.deepEqual(roles.payload?.items, []);
    assert.equal(roles.payload?.hasMore, false, roles.rawText);

    const members = await callCatalog({ action: 'members' });
    assert.equal(members.isError, false, members.rawText);
    assert.equal(members.payload?.ok, true, members.rawText);
    assert.equal(members.payload?.workspaceId, wsId, members.rawText);
    assert.equal('items' in members.payload, false, members.rawText);
    assert.ok(
      Array.isArray(members.payload?.members) &&
        members.payload.members.some(
          (m: any) => m.userId === daemon.userId && m.isCurrentUser === true
        ),
      members.rawText
    );

    const bogus = await callCatalog({ action: 'bogus_action' });
    assert.equal(bogus.isError, true, bogus.rawText);
    if (daemon.target === 'rust') {
      assert.equal(bogus.payload?.ok, false, bogus.rawText);
      assert.equal(bogus.payload?.error?.code, 'INVALID_INPUT', bogus.rawText);
    } else {
      assert.ok(
        bogus.payload?.error?.code === 'INVALID_INPUT' ||
          bogus.payload?.error?.code === -32602 ||
          bogus.rawText.includes('-32602') ||
          bogus.rawText.includes('Invalid'),
        bogus.rawText
      );
    }
  } finally {
    fs.rmSync(mcpDumpPath, { force: true });
    dp.close();
    await daemon.stop();
  }
});

test('07.3 /schedule-control, /automation-control, /workspace-bundle & session/preview-* contracts', async () => {
  const daemon = await startDaemon();
  const dp = await daemon.connectDataPlane();
  const previewServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<h1>Parity Preview OK</h1>');
  });
  await new Promise<void>((resolve) => previewServer.listen(0, '127.0.0.1', () => resolve()));
  const previewPort = (previewServer.address() as net.AddressInfo).port;

  try {
    const mid = daemon.machineId;
    const wsId = daemon.workspaceId;

    const sid = crypto.randomUUID();
    const roomId = `session-${sid}`;
    await dp.join(wsId, 'peer-prev', { scope: 'meta' });
    const meta = new Flock('peer-prev');
    meta.set(['e', roomId], true);
    meta.set(['m', roomId, 'id'], sid);
    meta.set(['m', roomId, 'machineId'], mid);
    meta.set(['m', roomId, 'userId'], daemon.userId);
    meta.set(['m', roomId, 'cliType'], 'custom');
    meta.set(['m', roomId, 'agentType'], 'mock-parity-v2');
    meta.set(['m', roomId, 'isArchived'], false);
    meta.set(['m', roomId, 'createdAt'], new Date().toISOString());
    meta.set(['m', roomId, 'status'], { type: 'idle' });
    dp.sendUpdate(wsId, 'peer-prev', { scope: 'meta' }, { kind: 'flock-json', bundle: meta.exportJson() });
    await dp.join(wsId, 'peer-prev', { scope: 'doc', docId: roomId });

    const schedList = await daemon.controlPost('/schedule-control', {
      machineId: mid,
      workspaceId: wsId,
      command: { action: 'list' },
    });
    assert.equal(schedList.status, 200, JSON.stringify(schedList.json));
    assert.equal(schedList.json?.ok, true, JSON.stringify(schedList.json));

    const autoList = await daemon.controlPost('/automation-control', {
      machineId: mid,
      workspaceId: wsId,
      command: { type: 'list', sessionId: sid },
    });
    assert.equal(autoList.status, 200, JSON.stringify(autoList.json));
    assert.equal(autoList.json?.ok, true, JSON.stringify(autoList.json));

    const autoSettings = await daemon.controlPost('/automation-control', {
      machineId: mid,
      workspaceId: wsId,
      command: { type: 'settings', sessionId: sid },
    });
    assert.equal(autoSettings.status, 200, JSON.stringify(autoSettings.json));
    assert.equal(autoSettings.json?.ok, true, JSON.stringify(autoSettings.json));

    const bundlePath = path.join(daemon.tmpRoot, 'parity-export.lodybundle');
    const exported = await daemon.controlPost('/workspace-bundle', {
      operation: 'export',
      machineId: mid,
      workspaceId: wsId,
      out: bundlePath,
    });
    assert.equal(exported.status, 200, JSON.stringify(exported.json));
    assert.equal(exported.json?.ok, true, JSON.stringify(exported.json));
    assert.ok(fs.existsSync(bundlePath), 'exported workspace bundle file exists');
    assert.equal(
      fs.readFileSync(bundlePath).subarray(0, 4).toString('binary'),
      'PK\x03\x04',
      'exported workspace bundle is a ZIP archive'
    );

    const dryImport = await daemon.controlPost('/workspace-bundle', {
      operation: 'import',
      machineId: mid,
      workspaceId: wsId,
      file: bundlePath,
      dryRun: true,
    });
    assert.equal(dryImport.status, 200, JSON.stringify(dryImport.json));
    assert.equal(dryImport.json?.ok, true, JSON.stringify(dryImport.json));
    assert.equal(dryImport.json?.result?.plan?.sourceWorkspaceId, wsId);
    assert.equal(dryImport.json?.result?.plan?.targetWorkspaceId, wsId);
    assert.equal(dryImport.json?.result?.result, undefined);

    const rep = await daemon.sessionControl({
      type: 'session/preview-candidate-report',
      machineId: mid,
      workspaceId: wsId,
      sessionId: sid,
      target: { protocol: 'http', host: '127.0.0.1', port: previewPort, path: '/' },
      source: { devServerType: 'vite' },
    });
    assert.equal(rep.status, 200, JSON.stringify(rep.final));
    assert.equal(localSessionControl.isLocalSessionControlResponse(rep.final), true, JSON.stringify(rep.final));
    assert.equal(rep.final.type, 'session/preview-candidate-report_response');
    assert.equal(rep.final.success, true, JSON.stringify(rep.final));

    const prevStatus = await daemon.sessionControl({
      type: 'session/preview-status',
      machineId: mid,
      workspaceId: wsId,
      sessionId: sid,
      requestedByUserId: daemon.userId,
    });
    assert.equal(prevStatus.status, 200, JSON.stringify(prevStatus.final));
    assert.equal(localSessionControl.isLocalSessionControlResponse(prevStatus.final), true, JSON.stringify(prevStatus.final));
    assert.equal(prevStatus.final.type, 'session/preview-status_response');

    const prevRevoke = await daemon.sessionControl({
      type: 'session/preview-revoke',
      machineId: mid,
      workspaceId: wsId,
      sessionId: sid,
      requestedByUserId: daemon.userId,
      reason: 'parity-test',
    });
    assert.equal(prevRevoke.status, 200, JSON.stringify(prevRevoke.final));
    assert.equal(localSessionControl.isLocalSessionControlResponse(prevRevoke.final), true, JSON.stringify(prevRevoke.final));
    assert.equal(prevRevoke.final.type, 'session/preview-revoke_response');
  } finally {
    previewServer.close();
    dp.close();
    await daemon.stop();
  }
});
