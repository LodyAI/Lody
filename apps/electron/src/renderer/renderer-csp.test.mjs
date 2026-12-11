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
