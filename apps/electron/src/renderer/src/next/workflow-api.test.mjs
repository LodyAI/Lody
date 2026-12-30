import assert from 'node:assert/strict'
import test from 'node:test'
import {
  WORKFLOW_MAX_LIMIT,
  buildResourcesRequest,
  sanitizeResourcesResponse,
  workflowApi
} from './workflow-api.ts'

void test('buildResourcesRequest omits optional keys and enforces cursor kind separation', () => {
  assert.deepEqual(buildResourcesRequest({ kind: 'role' }), {
    op: 'resources',
    kind: 'role',
    limit: 20
  })
  assert.equal('after' in buildResourcesRequest({ kind: 'role' }), false)
  assert.equal('offset' in buildResourcesRequest({ kind: 'schedule' }), false)
  assert.deepEqual(buildResourcesRequest({ kind: 'prompt', after: 'cur-1', limit: 10 }), {
    op: 'resources',
    kind: 'prompt',
    limit: 10,
    after: 'cur-1'
  })
  assert.deepEqual(buildResourcesRequest({ kind: 'schedule', offset: 20, limit: 5 }), {
    op: 'resources',
    kind: 'schedule',
    limit: 5,
    offset: 20
  })

  assert.throws(() => buildResourcesRequest({ kind: 'role', offset: 0 }), /invalidRequest/)
  assert.throws(() => buildResourcesRequest({ kind: 'schedule', after: 'cur' }), /invalidRequest/)
  assert.throws(() => buildResourcesRequest({ kind: 'role', limit: 0 }), /invalidRequest/)
  assert.throws(
    () => buildResourcesRequest({ kind: 'role', limit: WORKFLOW_MAX_LIMIT + 1 }),
    /invalidRequest/
  )
  assert.throws(() => buildResourcesRequest({ kind: 'role', after: ' bad' }), /invalidRequest/)
  assert.throws(() => buildResourcesRequest({ kind: 'schedule', offset: -1 }), /invalidRequest/)
})

void test('sanitizeResourcesResponse enforces readOnly, dedupes, and drops sensitive fields', async () => {
  const res = sanitizeResourcesResponse(
    {
      op: 'resources',
      kind: 'prompt',
      readOnly: true,
      page: {
        items: [
          {
            id: 'p1',
            name: 'Review',
            slug: 'review',
            command: 'rm -rf /',
            env: { TOKEN: 'secret' }
          },
          { id: 'p1', name: 'Duplicate Review' }
        ],
        nextCursor: 'p1'
      }
    },
    'prompt'
  )
  assert.equal(res.items.length, 1)
  assert.equal(res.nextCursor, 'p1')
  assert.equal('command' in res.items[0], false)
  assert.equal('env' in res.items[0], false)

  const sched = sanitizeResourcesResponse(
    {
      op: 'resources',
      kind: 'schedule',
      readOnly: true,
      page: {
        items: [{ scheduleId: 's1', title: 'Daily', enabled: false, trigger: { kind: 'cron' } }],
        hasMore: true,
        offset: 0
      }
    },
    'schedule'
  )
  assert.equal(sched.items[0].id, 's1')
  assert.equal(sched.items[0].enabled, false)
  assert.equal(sched.items[0].triggerKind, 'cron')
  assert.equal(sched.nextOffset, 1)

  assert.throws(
    () =>
      sanitizeResourcesResponse(
        { op: 'resources', kind: 'role', readOnly: false, page: { items: [] } },
        'role'
      ),
    /unconfirmed/
  )

  const calls = []
  const api = workflowApi(async (data) => {
    calls.push(data)
    return {
      op: 'resources',
      kind: 'role',
      readOnly: true,
      page: { items: [{ id: 'r1', name: 'Reviewer' }], next: 'r1' }
    }
  })
  assert.equal('preview' in api, false)
  const page = await api.resources({ kind: 'role', limit: 1 })
  assert.equal(page.nextCursor, 'r1')
  assert.deepEqual(calls, [{ op: 'resources', kind: 'role', limit: 1 }])
})
