import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildRegistryIconArtifacts,
  buildRegistryJsonPayload,
  normalizeRegistryAgents,
  renderRegistryTsWrapper,
  validateRegistryIconSvg,
  verifyAcpLaunchSingleSourceOfTruth,
} from './generate-acp-registry.mjs';

const SAFE_SVG = `<svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg">
  <path fill="currentColor" d="M0 0h16v16H0z"/>
</svg>`;

void describe('ACP registry icon generation', () => {
  void it('downloads each unique icon once and maps aliases to the bundled asset', async () => {
    const requestedUrls = [];
    const fetchImpl = async (url) => {
      requestedUrls.push(url);
      return new Response(SAFE_SVG, {
        status: 200,
        headers: { 'content-type': 'image/svg+xml' },
      });
    };

    const artifacts = await buildRegistryIconArtifacts(
      [
        { id: 'antigravity-acp', icon: 'https://cdn.example.test/antigravity.svg' },
        { id: 'kimi', icon: 'https://cdn.example.test/kimi.svg' },
        { id: 'kimi-code', icon: 'https://cdn.example.test/kimi.svg' },
      ],
      fetchImpl
    );

    assert.deepEqual(requestedUrls, [
      'https://cdn.example.test/antigravity.svg',
      'https://cdn.example.test/kimi.svg',
    ]);
    assert.deepEqual([...artifacts.assets.keys()], ['antigravity-acp', 'kimi']);
    assert.match(artifacts.moduleContent, /'antigravity-acp': antigravityAcpSvg/);
    assert.match(artifacts.moduleContent, /'kimi-code': kimiSvg/);
    assert.doesNotMatch(artifacts.moduleContent, /kimi-code\.svg\?raw/);
  });

  void it('rejects active SVG content before it can be bundled', () => {
    assert.throws(
      () =>
        validateRegistryIconSvg(
          '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
          'unsafe-agent'
        ),
      /unsafe active or external content/
    );
    assert.throws(
      () =>
        validateRegistryIconSvg(
          '<svg xmlns="http://www.w3.org/2000/svg"><path fill="#fff" d="M0 0"/></svg>',
          'fixed-color-agent'
        ),
      /must use currentColor/
    );
  });

  void it('bundles SVG 1.1 registry icons without their external DTD declaration', () => {
    const doctype =
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">';
    const prolog = '<?xml version="1.0" standalone="no"?>';
    assert.equal(validateRegistryIconSvg(prolog + doctype + SAFE_SVG, 'qoder'), SAFE_SVG + '\n');
    assert.throws(() => validateRegistryIconSvg(doctype.replace('>', ' []>') + SAFE_SVG, 'custom'));
    assert.throws(() => validateRegistryIconSvg(doctype.replace('svg11.dtd', 'other.dtd') + SAFE_SVG, 'custom'));
  });

  void it('strips a benign XML declaration from registry SVGs', () => {
    assert.equal(
      validateRegistryIconSvg(`<?xml version="1.0" standalone="no" ?>\n${SAFE_SVG}`, 'xml-agent'),
      `${SAFE_SVG}\n`
    );
  });
});

void it('excludes builtin duplicates without reintroducing local Kimi fallbacks', () => {
  const agents = [
    'antigravity-acp',
    'devin',
    'dimcode',
    'kimi',
    'kimi-code',
    'minimax-code',
    'omp',
    'third-party',
  ].map((id) => ({
    id,
    name: id,
    version: '1.0.0',
    distribution: { npx: { package: `${id}@1.0.0` } },
  }));
  const ids = normalizeRegistryAgents(agents).map(({ id }) => id);
  assert.ok(ids.includes('third-party'));
  for (const id of ['antigravity-acp', 'devin', 'dimcode', 'kimi', 'kimi-code', 'minimax-code', 'omp'])
    assert.ok(!ids.includes(id));
  const fallbackIds = normalizeRegistryAgents([]).map(({ id }) => id);
  assert.ok(!fallbackIds.includes('kimi'));
  assert.ok(!fallbackIds.includes('kimi-code'));
});

void describe('ACP launch single source of truth (--check)', () => {
  void it('verifies repo registry-generated.json, registry-generated.ts, and builtin-acp-launch.json', async () => {
    await verifyAcpLaunchSingleSourceOfTruth();
    const registryRaw = JSON.parse(
      await readFile('packages/shared/src/acp/registry-generated.json', 'utf8')
    );
    assert.equal(registryRaw.hardcodedAgents.length, 1);
    assert.equal(registryRaw.remoteAgents.length, 38);
    assert.equal(registryRaw.compatAgents.length, 6);
    const builtinRaw = JSON.parse(
      await readFile('packages/shared/src/acp/builtin-acp-launch.json', 'utf8')
    );
    assert.equal(builtinRaw.builtins.length, 13);
  });

  void it('detects drift when registry-generated.ts or builtin-acp-launch.json diverges', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'lody-acp-check-'));
    try {
      const regJson = path.join(dir, 'registry-generated.json');
      const regTs = path.join(dir, 'registry-generated.ts');
      const builtinJson = path.join(dir, 'builtin-acp-launch.json');

      const payload = buildRegistryJsonPayload({
        generatedAt: '2026-12-10T12:29:18.186Z',
        remoteAgents: [
          {
            id: 'goose',
            name: 'Goose',
            version: 'local',
            distribution: { local: { command: 'goose', args: ['--acp=true'], versionArgs: ['--version'] } },
          },
        ],
      });
      await writeFile(regJson, JSON.stringify(payload, null, 2));
      await writeFile(regTs, renderRegistryTsWrapper());
      await writeFile(
        builtinJson,
        await readFile('packages/shared/src/acp/builtin-acp-launch.json', 'utf8')
      );

      const verify = () =>
        verifyAcpLaunchSingleSourceOfTruth({
          registryJsonPath: regJson,
          registryTsPath: regTs,
          builtinPath: builtinJson,
        });
      await verify();

      await writeFile(regTs, '// drifted\n');
      await assert.rejects(verify, /drifted/);

      await writeFile(regTs, renderRegistryTsWrapper());
      const catalog = JSON.parse(await readFile(builtinJson, 'utf8'));
      catalog.builtins = catalog.builtins.filter((entry) => entry.agentType !== 'omp');
      await writeFile(builtinJson, JSON.stringify(catalog));
      await assert.rejects(verify, /missing required builtin 'omp'/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
