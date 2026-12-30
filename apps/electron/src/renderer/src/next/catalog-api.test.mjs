import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildMcpUpdateFields,
  buildRoleUpdateFields,
  buildShortcutUpdateFields,
  catalogApi,
  normalizeCatalogError,
  validateCatalogId,
  validateCatalogLimit,
  validateCatalogVersion,
  validateRoleId
} from './catalog-api.ts'

const V1 = 'a'.repeat(64)
const V2 = 'b'.repeat(64)

const mcpItem = (overrides = {}) => ({
  id: 'mcp-1',
  version: V1,
  editable: true,
  deletable: true,
  name: 'Docs MCP',
  description: 'Docs',
  transport: 'stdio',
  enabledByDefault: false,
  hasCommand: true,
  ...overrides
})

const roleItem = (overrides = {}) => ({
  id: 'role-1',
  version: V1,
  editable: true,
  deletable: true,
  name: 'Reviewer',
  description: 'Code review',
  promptPrefix: 'Be concise.',
  visibility: 'private',
  ownerUserId: 'local:u1',
  revision: 1,
  emoji: '🔍',
  ...overrides
})

const shortcutItem = (overrides = {}) => ({
  id: 'sc-1',
  version: V1,
  editable: true,
  deletable: true,
  name: 'Ship Check',
  slug: 'ship-check',
  scope: 'workspace',
  revision: 'rev-1',
  bodyEditable: false,
  description: 'Checklist',
  emoji: '✅',
  ...overrides
})

void test('validators and error normalization match Rust catalog constraints', () => {
  assert.equal(validateCatalogId('  ok-id  '), 'ok-id')
  assert.throws(() => validateCatalogId('   '), /invalidRequest/)
  assert.throws(() => validateCatalogId('bad\nid'), /invalidRequest/)
  assert.throws(() => validateRoleId('bad id'), /invalidRequest/)
  assert.throws(() => validateRoleId('role@alias'), /invalidRequest/)
  assert.equal(validateCatalogVersion(V1), V1)
  assert.throws(() => validateCatalogVersion('A'.repeat(64)), /invalidRequest/)
  assert.equal(validateCatalogLimit(20), 20)
  assert.throws(() => validateCatalogLimit(0), /invalidRequest/)
  assert.throws(() => validateCatalogLimit(51), /invalidRequest/)

  assert.equal(normalizeCatalogError(new Error('Stale')), 'stale')
  assert.equal(normalizeCatalogError(new Error('InvalidRequest')), 'invalidRequest')
  assert.equal(normalizeCatalogError(new Error('unauthorized')), 'unauthorized')
  assert.equal(normalizeCatalogError(new Error('other')), null)
})

void test('diff builders send only changed fields and null out cleared nullable fields', () => {
  assert.equal(
    buildMcpUpdateFields(mcpItem(), {
      name: 'Docs MCP',
      description: 'Docs',
      enabledByDefault: false
    }),
    null
  )
  assert.deepEqual(
    buildMcpUpdateFields(mcpItem(), { name: 'Docs MCP', description: '', enabledByDefault: true }),
    { description: null, enabledByDefault: true }
  )

  assert.equal(
    buildRoleUpdateFields(roleItem(), {
      name: 'Reviewer',
      description: 'Code review',
      promptPrefix: 'Be concise.',
      visibility: 'private',
      emoji: '🔍'
    }),
    null
  )
  assert.deepEqual(
    buildRoleUpdateFields(roleItem(), {
      name: 'Strict',
      description: 'Code review',
      promptPrefix: 'Be concise.',
      visibility: 'workspace',
      emoji: ''
    }),
    { name: 'Strict', visibility: 'workspace', emoji: null }
  )

  assert.deepEqual(
    buildShortcutUpdateFields(shortcutItem(), {
      name: 'Ship Check',
      description: '',
      emoji: '',
      scope: 'private'
    }),
    { description: null, emoji: null, scope: 'private' }
  )
})

void test('catalogApi validates wire replies and forwards exact CAS payloads', async () => {
  const seen = []
  const api = catalogApi(async (data) => {
    seen.push(data)
    if (data.action === 'list') {
      return {
        kind: 'mcp',
        items: [mcpItem()],
        next: null,
        total: 1,
        capabilities: { canCreate: false, canEdit: true, canDelete: true }
      }
    }
    if (data.action === 'update') {
      return { kind: 'mcp', item: mcpItem({ version: V2, name: data.fields.name }) }
    }
    if (data.action === 'delete') {
      return { kind: 'mcp', id: data.id, deleted: true }
    }
    throw new Error('unexpected')
  })

  const page = await api.list('mcp', undefined, 20)
  assert.equal(page.items.length, 1)
  const updated = await api.update('mcp', 'mcp-1', V1, { name: 'Docs v2' })
  assert.equal(updated.item.version, V2)
  const removed = await api.delete('mcp', 'mcp-1', V2)
  assert.equal(removed.deleted, true)
  assert.deepEqual(seen[1], {
    action: 'update',
    kind: 'mcp',
    id: 'mcp-1',
    expectedVersion: V1,
    fields: { name: 'Docs v2' }
  })

  await assert.rejects(() => api.update('mcp', 'mcp-1', V1, {}), /invalidRequest/)

  const badApi = catalogApi(async (data) => {
    if (data.action === 'detail')
      return { kind: 'shortcut', item: { ...shortcutItem(), bodyEditable: true } }
    return { kind: 'mcp', id: 'other-id', deleted: true }
  })
  await assert.rejects(() => badApi.detail('shortcut', 'sc-1'), /unconfirmed/)
  await assert.rejects(() => badApi.delete('mcp', 'mcp-1', V1), /unconfirmed/)
})
