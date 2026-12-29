#!/usr/bin/env node
// Offline asset maintenance, like capture-workflow.mjs. Builds and clients don't run cwebp.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const content = path.join(root, 'content');
const sources = new Set();
for (const file of readdirSync(content, { recursive: true })) {
  if (!file.endsWith('.mdx')) continue;
  const mdx = readFileSync(path.join(content, file), 'utf8');
  for (const [, src] of mdx.matchAll(
    /<img\s[^>]*?\bsrc=["'](\/_docs-assets\/[\w./-]+\.png)["']/gu
  )) {
    if (src.split('/').includes('..')) throw new Error('Invalid asset path ' + src);
    sources.add(src);
  }
}

const publicDir = path.join(root, 'public');
function encode(file, width, quality) {
  return execFileSync(
    'cwebp',
    [
      '-quiet',
      '-q',
      String(quality),
      '-sharp_yuv',
      '-m',
      '6',
      '-resize',
      String(width),
      '0',
      '-o',
      '-',
      '--',
      file,
    ],
    { maxBuffer: 8 * 1024 * 1024 }
  );
}

// A cover can also be the original sharing image. Leave that URL intact.
const covers = JSON.parse(readFileSync(path.join(root, 'scripts/blog-covers.json'), 'utf8'));
for (const src of Object.keys(covers)) {
  const file = path.join(publicDir, src);
  for (const width of [720, 1280]) {
    const output = file.slice(0, -path.extname(file).length) + '-' + width + '.webp';
    writeFileSync(output, encode(file, width, 84));
  }
}

const images = {};
for (const src of [...sources].sort()) {
  const file = path.join(publicDir, src);
  const png = readFileSync(file);
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const attrs = { width, height };
  images[src] = attrs;
  if (png.length < 100_000) continue;
  const output = src.replace(/\.png$/u, '.webp');
  const data = encode(file, Math.min(width, 1440), 88);
  if (data.length > png.length * 0.85) continue;
  writeFileSync(path.join(publicDir, output), data);
  attrs.src = output;
}
writeFileSync(
  path.join(root, 'scripts/article-images.json'),
  JSON.stringify(images, null, 2) + '\n'
);
