import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');
const OUTPUT_TS = resolve(
  REPO_ROOT,
  'packages/components/src/lib/open-source-attributions.generated.ts'
);
const OUTPUT_MD = resolve(REPO_ROOT, 'THIRD_PARTY_NOTICES.md');

const NO_ATTRIBUTION_LICENSE_TOKENS = new Set(['0BSD', 'CC0-1.0', 'UNLICENSE', 'WTFPL']);

const VENDORED_ATTRIBUTIONS = [
  {
    id: 'vendored-vscode-fuzzy-scorer',
    kind: 'vendored',
    scope: 'vendored-source',
    name: 'Visual Studio Code fuzzy scorer',
    license: 'MIT',
    homepage:
      'https://github.com/microsoft/vscode/blob/a92c2f9316d5454e35bb4c2958fdc0f23bc87d5d/src/vs/base/common/fuzzyScorer.ts',
    author: 'Microsoft Corporation',
    description: 'Vendored fuzzy scoring algorithm used for mention candidate matching.',
    assets: ['Fuzzy scorer'],
    noticePath: 'packages/components/src/components/mentions/vscode-fuzzy-score.LICENSE.txt',
  },
  {
    id: 'vendored-virtua',
    kind: 'vendored',
    scope: 'vendored-source',
    name: 'Virtua',
    license: 'MIT',
    homepage: 'https://github.com/inokawa/virtua/tree/0.52.7',
    author: 'inokawa',
    description:
      'Keyed list layout from Virtua, adapted for the conversation scroll engine (packages/components/src/lib/conversation-scroll/keyed-layout).',
    assets: ['Virtua list layout and size cache'],
    noticePath: 'packages/components/src/lib/conversation-scroll/keyed-layout/LICENSE',
  },
  {
    id: 'bundled-theme-vscode-defaults',
    kind: 'vendored',
    scope: 'bundled-theme',
    name: 'VSCode Default Color Themes',
    license: 'MIT',
    homepage: 'https://github.com/microsoft/vscode',
    author: 'Microsoft',
    description: 'Bundled VSCode workbench themes used by Lody for theme adaptation.',
    assets: [
      'Dark 2026',
      'Light 2026',
      'Dark Modern',
      'Light Modern',
      'Dark+',
      'Light+',
      'Dark (Visual Studio)',
      'Light (Visual Studio)',
    ],
    noticePath:
      'packages/components/src/lib/vscode-theme/bundled/themes/vscode-defaults/LICENSE.txt',
  },
  {
    id: 'bundled-theme-vesper',
    kind: 'vendored',
    scope: 'bundled-theme',
    name: 'Vesper',
    license: 'MIT',
    homepage: 'https://github.com/raunofreiberg/vesper',
    author: 'Rauno Freiberg',
    description: 'Bundled VSCode color theme.',
    assets: ['Vesper'],
    noticePath: 'packages/components/src/lib/vscode-theme/bundled/themes/vesper/LICENSE.md',
  },
  {
    id: 'bundled-theme-github',
    kind: 'vendored',
    scope: 'bundled-theme',
    name: 'GitHub Theme',
    license: 'MIT',
    homepage: 'https://github.com/primer/github-vscode-theme',
    author: 'GitHub',
    description: 'Bundled VSCode color themes.',
    assets: ['GitHub Light Default', 'GitHub Dark Default'],
    noticePath: 'packages/components/src/lib/vscode-theme/bundled/themes/github/LICENSE',
  },
  {
    id: 'bundled-theme-catppuccin',
    kind: 'vendored',
    scope: 'bundled-theme',
    name: 'Catppuccin for VSCode',
    license: 'MIT',
    homepage: 'https://github.com/catppuccin/vscode',
    author: 'Catppuccin',
    description: 'Bundled VSCode color themes.',
    assets: ['Catppuccin Mocha', 'Catppuccin Macchiato', 'Catppuccin Frappé', 'Catppuccin Latte'],
    noticePath: 'packages/components/src/lib/vscode-theme/bundled/themes/catppuccin/LICENSE',
  },
  {
    id: 'bundled-theme-tokyo-night',
    kind: 'vendored',
    scope: 'bundled-theme',
    name: 'Tokyo Night',
    license: 'MIT',
    homepage: 'https://github.com/enkia/tokyo-night-vscode-theme',
    author: 'Enkia',
    description: 'Bundled VSCode color themes.',
    assets: ['Tokyo Night', 'Tokyo Night Storm', 'Tokyo Night Light'],
    noticePath: 'packages/components/src/lib/vscode-theme/bundled/themes/tokyo-night/LICENSE.txt',
  },
  {
    id: 'bundled-theme-rose-pine',
    kind: 'vendored',
    scope: 'bundled-theme',
    name: 'Rosé Pine',
    license: 'MIT',
    homepage: 'https://github.com/rose-pine/vscode',
    author: 'Rosé Pine',
    description: 'Bundled VSCode color themes.',
    assets: [
      'Rosé Pine',
      'Rosé Pine (no italics)',
      'Rosé Pine Moon',
      'Rosé Pine Moon (no italics)',
      'Rosé Pine Dawn',
      'Rosé Pine Dawn (no italics)',
    ],
    noticePath: 'packages/components/src/lib/vscode-theme/bundled/themes/rose-pine/LICENSE',
  },
  {
    id: 'bundled-theme-vitesse',
    kind: 'vendored',
    scope: 'bundled-theme',
    name: 'Vitesse Theme',
    license: 'MIT',
    homepage: 'https://github.com/antfu/vscode-theme-vitesse',
    author: 'Anthony Fu',
    description: 'Bundled VSCode color themes.',
    assets: [
      'Vitesse Light',
      'Vitesse Dark',
      'Vitesse Black',
      'Vitesse Light Soft',
      'Vitesse Dark Soft',
    ],
    noticePath: 'packages/components/src/lib/vscode-theme/bundled/themes/vitesse/LICENSE.md',
  },
  {
    id: 'bundled-theme-night-owl',
    kind: 'vendored',
    scope: 'bundled-theme',
    name: 'Night Owl',
    license: 'MIT',
    homepage: 'https://github.com/sdras/night-owl-vscode-theme',
    author: 'Sarah Drasner',
    description: 'Bundled VSCode color themes.',
    assets: [
      'Night Owl',
      'Night Owl (No Italics)',
      'Night Owl Light',
      'Night Owl Light (No Italics)',
    ],
    noticePath: 'packages/components/src/lib/vscode-theme/bundled/themes/night-owl/LICENSE.md',
  },
  {
    id: 'bundled-theme-dracula',
    kind: 'vendored',
    scope: 'bundled-theme',
    name: 'Dracula Theme Official',
    license: 'MIT',
    homepage: 'https://github.com/dracula/visual-studio-code',
    author: 'Dracula',
    description: 'Bundled VSCode color theme.',
    assets: ['Dracula Theme'],
    noticePath: 'packages/components/src/lib/vscode-theme/bundled/themes/dracula/LICENSE',
  },
  {
    id: 'bundled-theme-one-dark-pro',
    kind: 'vendored',
    scope: 'bundled-theme',
    name: 'One Dark Pro',
    license: 'MIT',
    homepage: 'https://github.com/Binaryify/OneDark-Pro',
    author: 'Binaryify',
    description: 'Bundled VSCode color theme.',
    assets: ['One Dark Pro'],
    noticePath: 'packages/components/src/lib/vscode-theme/bundled/themes/one-dark-pro/LICENSE.txt',
  },
  {
    id: 'bundled-theme-ayu',
    kind: 'vendored',
    scope: 'bundled-theme',
    name: 'Ayu',
    license: 'MIT',
    homepage: 'https://github.com/ayu-theme/vscode-ayu',
    author: 'Ayu Theme',
    description: 'Bundled VSCode color themes.',
    assets: ['Ayu Light', 'Ayu Mirage', 'Ayu Dark'],
    noticePath: 'packages/components/src/lib/vscode-theme/bundled/themes/ayu/LICENSE',
  },
  {
    id: 'vendored-mcp-marks-simple-icons',
    kind: 'vendored',
    scope: 'vendored-icon-set',
    name: 'Simple Icons',
    license: 'CC0-1.0',
    homepage: 'https://github.com/simple-icons/simple-icons',
    author: 'Simple Icons Collaborators',
    description:
      'Official MCP catalog logos, inlined in packages/shared/src/official-mcp-catalog.ts.',
    assets: ['Official MCP catalog logos'],
    noticePath: 'packages/shared/src/official-mcp-logo-licenses/simple-icons-LICENSE.md',
  },
  {
    id: 'vendored-mcp-marks-lobe-icons',
    kind: 'vendored',
    scope: 'vendored-icon-set',
    name: 'Lobe Icons',
    license: 'MIT',
    homepage: 'https://github.com/lobehub/lobe-icons',
    author: 'LobeHub',
    description:
      'Official MCP catalog logos, inlined in packages/shared/src/official-mcp-catalog.ts.',
    assets: ['Official MCP catalog logos'],
    noticePath: 'packages/shared/src/official-mcp-logo-licenses/lobe-icons-LICENSE',
  },
  {
    id: 'vendored-mcp-marks-context7',
    kind: 'vendored',
    scope: 'vendored-icon-set',
    name: 'Context7',
    license: 'MIT',
    homepage: 'https://github.com/upstash/context7',
    author: 'Upstash, Inc.',
    description:
      'Official MCP catalog logos, inlined in packages/shared/src/official-mcp-catalog.ts.',
    assets: ['Official MCP catalog logos'],
    noticePath: 'packages/shared/src/official-mcp-logo-licenses/context7-LICENSE',
  },
  {
    id: 'vendored-mcp-marks-playwright',
    kind: 'vendored',
    scope: 'vendored-icon-set',
    name: 'Playwright logo (playwright.dev)',
    license: 'CC-BY-4.0',
    homepage: 'https://github.com/microsoft/playwright.dev',
    author: 'Microsoft Corporation',
    description:
      'Official MCP catalog logos, inlined in packages/shared/src/official-mcp-catalog.ts.',
    assets: ['Official MCP catalog logos'],
    noticePath: 'packages/shared/src/official-mcp-logo-licenses/playwright-dev-LICENSE',
  },
  {
    id: 'vendored-icons-vscode-symbols',
    kind: 'vendored',
    scope: 'vendored-icon-set',
    name: 'vscode-symbols',
    license: 'MIT',
    homepage: 'https://github.com/miguelsolorio/vscode-symbols',
    author: 'Miguel Solorio',
    description: 'Vendored file and folder icons used across Lody file views.',
    assets: ['File icons', 'Folder icons'],
    noticePath: 'packages/components/src/components/icons/file-icons/LICENSE',
  },
  {
    id: 'compiled-xwing-dalek',
    kind: 'vendored',
    scope: 'compiled-webassembly',
    name: 'curve25519-dalek, x25519-dalek and subtle (X-Wing HPKE)',
    license: 'BSD-3-Clause',
    homepage: 'https://github.com/dalek-cryptography/curve25519-dalek',
    author: 'Isis Lovecruft, Henry de Valence, DebugSteven and dalek-cryptography contributors',
    description: 'Compiled into the X-Wing HPKE WebAssembly module of @lody/e2ee-core.',
    assets: ['curve25519-dalek 5.1.0', 'x25519-dalek 3.0.0', 'subtle 2.6.1'],
    noticePath: 'packages/e2ee-core/wasm/xwing-hpke/licenses/BSD-3-Clause.txt',
  },
  {
    id: 'compiled-xwing-hpke-rustcrypto',
    kind: 'vendored',
    scope: 'compiled-webassembly',
    name: 'rust-hpke, RustCrypto X-Wing / ML-KEM and support crates',
    license: 'MIT',
    homepage: 'https://github.com/rozbb/rust-hpke',
    author: 'Michael Rosenberg, RustCrypto Developers and crate authors',
    description: 'Compiled into the X-Wing HPKE WebAssembly module of @lody/e2ee-core.',
    assets: [
      'hpke 0.15.2',
      'x-wing 0.1.1',
      'ml-kem 0.3.4',
      'module-lattice 0.2.4',
      'kem 0.3.0',
      'aead 0.6.1',
      'chacha20poly1305 0.11.0',
      'chacha20 0.10.2',
      'poly1305 0.9.1',
      'universal-hash 0.6.1',
      'cipher 0.5.2',
      'hkdf 0.13.0',
      'hmac 0.13.0',
      'sha2 0.11.3',
      'sha3 0.12.0',
      'shake 0.1.0',
      'turboshake 0.7.1',
      'keccak 0.2.2',
      'sponge-cursor 0.1.0',
      'digest 0.11.3',
      'block-buffer 0.12.1',
      'crypto-common 0.2.2',
      'hybrid-array 0.4.15',
      'inout 0.2.6',
      'cmov 0.5.4',
      'ctutils 0.4.8',
      'zeroize 1.9.2',
      'rand_core 0.10.1',
      'typenum 1.20.1',
      'num-traits 0.2.19',
      'cfg-if 1.0.5',
    ],
    noticePath: 'packages/e2ee-core/wasm/xwing-hpke/licenses/MIT.txt',
  },
  {
    id: 'compiled-pq-signature-dalek',
    kind: 'vendored',
    scope: 'compiled-webassembly',
    name: 'curve25519-dalek, ed25519-dalek and subtle (PQ signature)',
    license: 'BSD-3-Clause',
    homepage: 'https://github.com/dalek-cryptography/curve25519-dalek',
    author: 'Isis Lovecruft, Henry de Valence and dalek-cryptography contributors',
    description: 'Compiled into the post-quantum signature WebAssembly module of @lody/e2ee-core.',
    assets: ['curve25519-dalek 5.1.0', 'ed25519-dalek 3.0.0', 'subtle 2.6.1'],
    noticePath: 'packages/e2ee-core/wasm/pq-signature/licenses/BSD-3-Clause.txt',
  },
  {
    id: 'compiled-pq-signature-rustcrypto',
    kind: 'vendored',
    scope: 'compiled-webassembly',
    name: 'RustCrypto ML-DSA, P-384 and support crates (PQ signature)',
    license: 'MIT',
    homepage: 'https://github.com/RustCrypto/signatures',
    author: 'RustCrypto Developers and crate authors',
    description: 'Compiled into the post-quantum signature WebAssembly module of @lody/e2ee-core.',
    assets: [
      'base16ct 1.0.0',
      'block-buffer 0.12.1',
      'cfg-if 1.0.5',
      'cmov 0.5.4',
      'const-oid 0.10.3',
      'cpubits 0.1.1',
      'crypto-bigint 0.7.11',
      'crypto-common 0.2.2',
      'ctutils 0.4.8',
      'der 0.8.3',
      'digest 0.11.3',
      'ed25519 3.0.0',
      'elliptic-curve 0.14.3',
      'ff 0.14.0',
      'group 0.14.0',
      'hkdf 0.13.0',
      'hmac 0.13.0',
      'hybrid-array 0.4.15',
      'keccak 0.2.2',
      'ml-dsa 0.1.2',
      'module-lattice 0.2.4',
      'num-traits 0.2.19',
      'p384 0.14.0',
      'primefield 0.14.0',
      'primeorder 0.14.0',
      'rand_core 0.10.1',
      'sec1 0.8.1',
      'sha2 0.11.3',
      'shake 0.1.0',
      'signature 3.0.0',
      'sponge-cursor 0.1.0',
      'typenum 1.20.1',
      'wnaf 0.14.1',
      'zeroize 1.9.2',
    ],
    noticePath: 'packages/e2ee-core/wasm/pq-signature/licenses/MIT.txt',
  },
];

function main() {
  const dependencyEntries = resolvePackageAttributions();
  const vendoredEntries = VENDORED_ATTRIBUTIONS.toSorted((a, b) => a.name.localeCompare(b.name));
  const entries = [...vendoredEntries, ...dependencyEntries];
  const bundle = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    entries,
  };

  writeGeneratedTypeScript(bundle);
  writeGeneratedMarkdown(bundle);
}

function resolvePackageAttributions() {
  const raw = execFileSync('pnpm', ['licenses', 'list', '--json', '--prod'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024 * 64,
  });
  const byLicense = JSON.parse(raw);
  const aggregates = new Map();

  for (const [license, packages] of Object.entries(byLicense)) {
    if (!licenseRequiresAttribution(license)) {
      continue;
    }

    for (const pkg of packages) {
      if (!pkg || typeof pkg !== 'object' || typeof pkg.name !== 'string') {
        continue;
      }
      if (pkg.name.startsWith('@lody/') || pkg.name === 'lody-agent') {
        continue;
      }

      const key = `${pkg.name}::${license}`;
      const existing = aggregates.get(key);
      if (existing) {
        for (const version of toSortedStrings(pkg.versions)) {
          existing.versions.add(version);
        }
        continue;
      }

      const homepage = normalizeString(pkg.homepage) ?? `https://www.npmjs.com/package/${pkg.name}`;
      aggregates.set(key, {
        id: `pkg-${slugify(pkg.name)}-${slugify(license)}`,
        kind: 'package',
        scope: 'production-dependency',
        name: pkg.name,
        license,
        homepage,
        author: normalizeString(pkg.author),
        description: normalizeString(pkg.description),
        versions: new Set(toSortedStrings(pkg.versions)),
      });
    }
  }

  return [...aggregates.values()]
    .map((entry) => ({
      ...entry,
      versions: [...entry.versions].sort(compareLooseVersions),
    }))
    .toSorted((a, b) => a.name.localeCompare(b.name));
}

function licenseRequiresAttribution(licenseExpression) {
  const tokens = licenseExpression
    .replace(/[()]/g, ' ')
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token && token !== 'AND' && token !== 'OR' && token !== 'WITH');

  return tokens.some((token) => !NO_ATTRIBUTION_LICENSE_TOKENS.has(token.toUpperCase()));
}

function normalizeString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function toSortedStrings(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => item.trim())
    .sort(compareLooseVersions);
}

function compareLooseVersions(left, right) {
  return left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });
}

function slugify(value) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function writeGeneratedTypeScript(bundle) {
  mkdirSync(dirname(OUTPUT_TS), { recursive: true });
  const contents = `import type { OpenSourceAttributionBundle } from './open-source-attributions';

// This file is generated by scripts/generate-open-source-attributions.mjs.
// Do not edit manually.
export const OPEN_SOURCE_ATTRIBUTION_BUNDLE: OpenSourceAttributionBundle = ${JSON.stringify(bundle, null, 2)};
`;
  writeFileSync(OUTPUT_TS, contents);
}

function writeGeneratedMarkdown(bundle) {
  mkdirSync(dirname(OUTPUT_MD), { recursive: true });
  const vendored = bundle.entries.filter((entry) => entry.kind === 'vendored');
  const dependencies = bundle.entries.filter((entry) => entry.kind === 'package');
  const dependenciesByLicense = groupBy(dependencies, (entry) => entry.license);
  const markdown = [
    '# Open Source Attributions',
    '',
    'This file is generated by `node scripts/generate-open-source-attributions.mjs`.',
    '',
    `Generated at: \`${bundle.generatedAt}\``,
    '',
    'This list covers shipped production dependencies plus vendored third-party assets bundled in the repository.',
    '',
    '## Summary',
    '',
    `- Bundled assets: ${vendored.length}`,
    `- Production dependencies: ${dependencies.length}`,
    `- Unique license expressions: ${Object.keys(dependenciesByLicense).length}`,
    '',
    '## Bundled Assets',
    '',
    ...vendored.flatMap((entry) => renderVendoredMarkdown(entry)),
    '## Production Dependencies',
    '',
    ...Object.entries(dependenciesByLicense)
      .sort(([left], [right]) => left.localeCompare(right))
      .flatMap(([license, entries]) => renderDependencyLicenseGroupMarkdown(license, entries)),
  ].join('\n');

  writeFileSync(OUTPUT_MD, markdown);
}

function renderVendoredMarkdown(entry) {
  return [
    `### ${entry.name}`,
    '',
    `- License: ${entry.license}`,
    entry.author ? `- Author: ${entry.author}` : null,
    entry.homepage ? `- Source: ${entry.homepage}` : null,
    entry.assets?.length ? `- Assets: ${entry.assets.join(', ')}` : null,
    entry.noticePath ? `- Notice file: \`${entry.noticePath}\`` : null,
    entry.description ? `- Notes: ${entry.description}` : null,
    '',
  ].filter(Boolean);
}

function renderDependencyLicenseGroupMarkdown(license, entries) {
  const lines = [`### ${license} (${entries.length})`, ''];

  for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
    const versionText = entry.versions?.length ? ` @ ${entry.versions.join(', ')}` : '';
    const linkText = entry.homepage ? ` — ${entry.homepage}` : '';
    lines.push(`- \`${entry.name}${versionText}\`${linkText}`);
    if (entry.author) {
      lines.push(`  - Author: ${entry.author}`);
    }
    if (entry.description) {
      lines.push(`  - Description: ${entry.description}`);
    }
  }

  lines.push('');
  return lines;
}

function groupBy(items, getKey) {
  const groups = {};
  for (const item of items) {
    const key = getKey(item);
    groups[key] ??= [];
    groups[key].push(item);
  }
  return groups;
}

main();
