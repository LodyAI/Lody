import { resolveSelfhost } from '../main/e2e-selfhost.ts'
import { injectSelfhostCsp } from '../../renderer-csp.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const rendererHtml = await readFile(new URL('./index.html', import.meta.url), 'utf8')
const devbarHtml = await readFile(new URL('./devbar.html', import.meta.url), 'utf8')
const prImageHtml = await readFile(new URL('./pr-image.html', import.meta.url), 'utf8')

function getDirectiveSources(html, name) {
  const content = html.match(
    /<meta\b(?=[^>]*\bhttp-equiv="Content-Security-Policy")[^>]*\bcontent="([^"]*)"/i
  )?.[1]
  assert.ok(content, 'renderer entry must define a Content-Security-Policy meta tag')

  const directive = content
    .split(';')
    .map((value) => value.trim().split(/\s+/))
    .find(([directiveName]) => directiveName === name)
  assert.ok(directive, `renderer CSP must define ${name}`)
  return directive.slice(1)
}

void test('the isolated PR image document can run its loader without broadening the main renderer', () => {
  const script = prImageHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  const digest = createHash('sha256').update(script).digest('base64')
  assert.ok(getDirectiveSources(prImageHtml, 'script-src').includes(`'sha256-${digest}'`))
  assert.deepEqual(getDirectiveSources(prImageHtml, 'img-src'), ['https:'])
  assert.ok(!getDirectiveSources(rendererHtml, 'img-src').includes('https:'))
})

void test('renderer entries allow exactly the current inline boot shell script', async () => {
  const { createBootShellScript } =
    await import('../../../../packages/components/src/lib/boot-shell-script.ts')
  const digest = createHash('sha256').update(createBootShellScript()).digest('base64')
  for (const html of [rendererHtml, devbarHtml]) {
    assert.ok(html.includes('<!-- lody:boot-shell-head -->'))
    assert.ok(html.includes('<div id="root"><!-- lody:boot-shell --></div>'))
    assert.ok(getDirectiveSources(html, 'script-src').includes(`'sha256-${digest}'`))
  }
})

void test('renderer entries may frame direct HTML previews but never load them as code or data', () => {
  for (const html of [rendererHtml, devbarHtml]) {
    assert.ok(getDirectiveSources(html, 'frame-src').includes('lody-html-preview:'))
    for (const directive of ['default-src', 'script-src', 'connect-src', 'img-src', 'media-src']) {
      assert.ok(!getDirectiveSources(html, directive).includes('lody-html-preview:'), directive)
    }
  }
})

void test('renderer entries allow local resource and blob media without opening arbitrary remote media', () => {
  for (const html of [rendererHtml, devbarHtml]) {
    const mediaSources = getDirectiveSources(html, 'media-src')
    assert.ok(mediaSources.includes("'self'"))
    assert.ok(mediaSources.includes('lody-resource:'))
    assert.ok(mediaSources.includes('blob:'))
    assert.ok(!mediaSources.includes('https:'))
  }
})

void test('renderer entries frame Today embeds from exactly the YouTube and X players', () => {
  for (const html of [rendererHtml, devbarHtml]) {
    const frames = getDirectiveSources(html, 'frame-src')
    assert.ok(frames.includes('https://www.youtube-nocookie.com'))
    assert.ok(frames.includes('https://platform.twitter.com'))
    assert.ok(!frames.some((source) => /^https:(\/\/\*)?$/.test(source)))
    for (const directive of ['script-src', 'connect-src', 'img-src']) {
      assert.ok(!getDirectiveSources(html, directive).includes('https://platform.twitter.com'))
    }
  }
})

test('only unpackaged cloud runs accept self-host endpoints and extend product CSP', () => {
  const env = {
    LODY_E2E_SELFHOST_URL: 'https://127.0.0.1:8443',
    LODY_E2E_SELFHOST_SITE_URL: 'https://auth.lody.localhost:8444',
    LODY_E2E_SELFHOST_WORKER_URL: 'https://localhost:8445',
    LODY_E2E_CA_CERT: 'unused.pem'
  }
  assert.equal(resolveSelfhost('cloud', true, env), null)
  assert.equal(resolveSelfhost('local', false, env), null)
  assert.equal(resolveSelfhost('cloud', false, { LODY_E2E_CA_CERT: 'unused.pem' }), null)
  for (const origin of ['http://localhost:3000', 'http://127.0.0.1:4012']) {
    const endpoints = resolveSelfhost('cloud', false, { LODY_E2E_SELFHOST_URL: origin })
    assert.deepEqual([...new Set(Object.values(endpoints))], [origin])
  }
  const endpoints = resolveSelfhost('cloud', false, env)
  assert.equal(endpoints.VITE_CONVEX_DEPLOY_URL, env.LODY_E2E_SELFHOST_URL)
  assert.equal(endpoints.VITE_CONVEX_SITE_URL, env.LODY_E2E_SELFHOST_SITE_URL)
  assert.equal(endpoints.VITE_SITE_URL, env.LODY_E2E_SELFHOST_SITE_URL)
  assert.equal(endpoints.VITE_SERVER_URL, env.LODY_E2E_SELFHOST_WORKER_URL)
  assert.equal(endpoints.VITE_LORO_STREAMS_BASE_URL, env.LODY_E2E_SELFHOST_WORKER_URL)
  for (const html of [rendererHtml, devbarHtml]) {
    const next = injectSelfhostCsp(html, endpoints)
    assert.deepEqual(getDirectiveSources(next, 'connect-src'), [
      ...getDirectiveSources(html, 'connect-src'),
      env.LODY_E2E_SELFHOST_URL,
      'wss://127.0.0.1:8443',
      env.LODY_E2E_SELFHOST_SITE_URL,
      env.LODY_E2E_SELFHOST_WORKER_URL,
      'wss://localhost:8445'
    ])
    assert.deepEqual(getDirectiveSources(next, 'img-src'), [
      ...getDirectiveSources(html, 'img-src'),
      env.LODY_E2E_SELFHOST_WORKER_URL
    ])
    assert.deepEqual(
      getDirectiveSources(next, 'script-src'),
      getDirectiveSources(html, 'script-src')
    )
  }
})

test('self-host rejects non-loopback and ambiguous endpoints before connecting', () => {
  for (const value of [
    '',
    'https://example.org:443',
    'http://dev.localhost:3000',
    'http://localhost.evil:80',
    'http://user@localhost:80',
    'https://localhost:443@evil.test:443',
    'https://127.0.0.1:8080/path',
    'https://localhost:8443?q',
    'http://localhost:80#',
    'http://localhost:0',
    'http://localhost:65536',
    'https://localhost',
    'http://127.1:80',
    'http://2130706433:80',
    'http://127.0.0.2:443',
    'ws://localhost:80'
  ]) {
    for (const key of [
      'LODY_E2E_SELFHOST_URL',
      'LODY_E2E_SELFHOST_SITE_URL',
      'LODY_E2E_SELFHOST_WORKER_URL'
    ]) {
      const env = { LODY_E2E_SELFHOST_URL: 'http://localhost:1234', [key]: value }
      assert.throws(() => resolveSelfhost('cloud', false, env), /loopback/)
      assert.equal(resolveSelfhost('cloud', true, env), null)
    }
  }
})

void test('cloud CSP allows Quick Tunnel framing and health probes without broadening local HTML', async () => {
  const { cloudRendererCspHtmlPlugin } = await import('../../renderer-csp.ts')
  const plugin = cloudRendererCspHtmlPlugin({
    env: {
      VITE_CONVEX_SITE_URL: 'https://auth.example.test',
      VITE_CONVEX_DEPLOY_URL: 'https://deploy.example.test',
      VITE_SERVER_URL: 'https://server.example.test'
    }
  })
  const transform =
    typeof plugin.transformIndexHtml === 'function'
      ? plugin.transformIndexHtml
      : plugin.transformIndexHtml?.handler
  assert.equal(typeof transform, 'function')

  for (const [path, html] of [
    ['/index.html', rendererHtml],
    ['/devbar.html', devbarHtml]
  ]) {
    assert.ok(!getDirectiveSources(html, 'connect-src').includes('https://*.trycloudflare.com'))
    assert.ok(!getDirectiveSources(html, 'frame-src').includes('https://*.trycloudflare.com'))
    const transformed = transform(html, { path, filename: path })
    assert.equal(typeof transformed, 'string')
    assert.ok(getDirectiveSources(transformed, 'frame-src').includes('https://*.trycloudflare.com'))
    assert.ok(
      getDirectiveSources(transformed, 'connect-src').includes('https://*.trycloudflare.com')
    )
    assert.ok(
      !getDirectiveSources(transformed, 'script-src').includes('https://*.trycloudflare.com')
    )
  }
})

void test('renderer entries do not allow the retired codex-resets.com third-party endpoint', () => {
  for (const html of [rendererHtml, devbarHtml]) {
    assert.ok(!getDirectiveSources(html, 'connect-src').includes('https://codex-resets.com'))
  }
})

void test('only the cloud pilot permits the two additional Streams origins', async () => {
  const { cloudRendererCspHtmlPlugin } = await import('../../renderer-csp.ts')
  for (const flag of ['0', '1']) {
    const plugin = cloudRendererCspHtmlPlugin({
      env: {
        VITE_CONVEX_SITE_URL: 'https://auth.example.test',
        VITE_CONVEX_DEPLOY_URL: 'https://deploy.example.test',
        VITE_SERVER_URL: 'https://server.example.test',
        VITE_LODY_STREAMS_PILOT: flag
      }
    })
    const transform =
      typeof plugin.transformIndexHtml === 'function'
        ? plugin.transformIndexHtml
        : plugin.transformIndexHtml.handler
    const html = transform(rendererHtml, { path: '/index.html', filename: 'index.html' })
    const sources = getDirectiveSources(html, 'connect-src')
    for (const host of ['streams-api.loro.dev', 'tokyo-streams.lody.ai']) {
      for (const scheme of ['https', 'wss'])
        assert.equal(sources.includes(scheme + '://' + host), flag === '1')
    }
  }
})
