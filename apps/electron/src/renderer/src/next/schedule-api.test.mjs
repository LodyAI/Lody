import assert from 'node:assert/strict'
import test from 'node:test'
import {
  editableSchedule,
  newScheduleDraft,
  reapplyScheduleChanges,
  reviewSchedule,
  scheduleApi,
  scheduleChanges,
  validateScheduleDraft
} from './schedule-api.ts'

const draft = {
  ...newScheduleDraft('m_local'),
  title: 'Daily check',
  agent: { agentConfigId: 'agent_1' },
  prompt: 'Summarize the day'
}

function snapshot(source, lastContentActivityId = 'created') {
  const record = {
    contentRevision: 9,
    activationId: 'a1',
    definitionFingerprint: 'fp',
    scheduleId: 'sched_1',
    machineId: 'm_local',
    title: source.title,
    rule: source.trigger,
    destination: source.destination,
    promptText: source.prompt
  }
  return {
    op: 'get',
    editable: true,
    schedule: record,
    draft: source,
    version: {
      contentRevision: 9,
      activationId: 'a1',
      definitionFingerprint: 'fp',
      lastContentActivityId
    }
  }
}

void test('local schedules include dispatch limits and require matching write receipts', async () => {
  const api = scheduleApi(async (action, data) => {
    assert.equal(action, 'nextSchedule')
    const { op, scheduleId, requestId } = data
    if (op === 'create') {
      assert.deepEqual(data.draft.retryPolicy, {
        dispatchMaxAttempts: 5,
        dispatchMaxAgeMs: 86_400_000
      })
      return { op, scheduleId, requestId, status: 'saved' }
    }
    if (op === 'run') return { op, scheduleId, requestId: 'other', status: 'requested' }
    assert.deepEqual(data, { op: 'delete', scheduleId: 'sched_1' })
    return { op, scheduleId, status: 'deleted' }
  })
  assert.equal((await api.create('sched_1', 'req_1', draft)).status, 'saved')
  await assert.rejects(api.run('sched_1', 'req_2'), /unconfirmed/)
  assert.equal((await api.delete('sched_1')).status, 'deleted')
})

void test('only an editable matching definition can carry an edit, preserving hidden fields', async () => {
  const original = {
    ...draft,
    agent: {
      ...draft.agent,
      modelId: 'model-1',
      modeId: 'mode',
      configOptionValues: { effort: 'high' },
      memory: { providerId: 'test', memoryId: 'memory' }
    },
    destination: { kind: 'existing_session', sessionId: 'other-session' },
    retryPolicy: { dispatchMaxAttempts: 1, dispatchMaxAgeMs: 4567 },
    mcpServerIds: ['s1']
  }
  const detail = snapshot(original)
  const { version } = detail
  const api = scheduleApi(async (_action, data) => {
    assert.deepEqual(data, {
      op: 'edit',
      scheduleId: 'sched_1',
      requestId: 'req_1',
      expectedVersion: version,
      draft: { ...original, title: 'Renamed' }
    })
    return { op: 'edit', requestId: 'req_1', scheduleId: 'sched_1', status: 'saved' }
  })
  assert.equal(editableSchedule(detail, 'foreign'), null)
  for (const unsafe of [
    { ...detail, editable: false },
    { ...detail, draft: undefined },
    { ...detail, draft: { ...original, trigger: { kind: 'manual', hidden: true } } },
    { ...detail, editUnavailableReason: 'messageScheduleReadOnly' },
    { ...detail, version: { ...version, lastContentActivityId: '' } },
    { ...detail, version: { ...version, contentRevision: 8 } }
  ]) {
    assert.throws(() => api.edit(unsafe, 'req_1', { title: 'Renamed' }), /unsupported/)
  }
  assert.throws(() => api.edit(detail, 'req_1', { agent: draft.agent }), /invalidRequest/)
  assert.throws(
    () => api.edit(detail, 'req_1', scheduleChanges(original, original)),
    /invalidRequest/
  )
  const result = await api.edit(detail, 'req_1', { title: 'Renamed' })
  assert.equal(result.status, 'saved')
})

void test('a stale editor keeps its text and applies only the chosen fields to a reviewed version', async () => {
  const base = {
    ...draft,
    project: { kind: 'local', localProjectId: 'example' },
    trigger: { kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC' }
  }
  const local = {
    ...base,
    prompt: 'Edited locally',
    trigger: { ...base.trigger, expression: '0 7 * * *' }
  }
  const saved = {
    ...base,
    title: 'Edited elsewhere',
    trigger: { ...base.trigger, timeZone: 'Asia/Shanghai' }
  }
  const old = snapshot(base)
  const current = snapshot(saved, 'other_request')
  const api = scheduleApi(async (_action, data) => {
    if (data.op === 'get') return current
    if (data.expectedVersion.lastContentActivityId !== 'other_request') throw new Error('stale')
    assert.deepEqual(data.draft, {
      ...saved,
      prompt: local.prompt,
      trigger: { ...saved.trigger, expression: local.trigger.expression }
    })
    return { op: 'edit', requestId: 'reviewed', scheduleId: 'sched_1', status: 'saved' }
  })
  await assert.rejects(api.edit(old, 'mine', scheduleChanges(base, local)), /stale/)
  assert.equal(local.prompt, 'Edited locally')
  const latest = await api.get('sched_1')
  assert.equal(reviewSchedule(old, latest, 'mine', local), 'review')
  const rebased = reapplyScheduleChanges(base, local, latest.draft)
  const result = await api.edit(latest, 'reviewed', scheduleChanges(latest.draft, rebased))
  assert.equal(result.status, 'saved')
  const moved = snapshot({ ...saved, project: { kind: 'local', localProjectId: 'other' } }, 'moved')
  assert.equal(reviewSchedule(old, moved, 'mine', local), 'changed')
  assert.equal(reviewSchedule(old, { ...latest, editable: false }, 'mine', local), 'readonly')
})

void test('a lost reply requires checking activity identity even when the saved text matches', async () => {
  const old = snapshot(draft)
  const local = { ...draft, title: 'Edited' }
  const api = scheduleApi(async (_action, data) => {
    if (data.op === 'get') return snapshot(local, 'mine')
    throw new Error('Bridge RPC timed out')
  })
  await assert.rejects(api.edit(old, 'mine', { title: local.title }), /unconfirmed/)
  assert.equal(reviewSchedule(old, old, 'mine', local), 'unchanged')
  assert.equal(reviewSchedule(old, snapshot(local, 'other'), 'mine', local), 'review')
  const latest = await api.get('sched_1')
  assert.equal(reviewSchedule(old, latest, 'mine', local), 'recorded')
  assert.equal(reviewSchedule(undefined, latest, 'mine', local), 'recorded')
  assert.equal(reviewSchedule(undefined, latest, 'someone_else', local), 'changed')
})

void test('draft bounds, page bounds and ambiguous manual-run outcomes fail closed', async () => {
  assert.equal(validateScheduleDraft(draft, 'm_local'), null)
  assert.equal(validateScheduleDraft(draft, 'm_other'), 'unauthorized')
  assert.equal(
    validateScheduleDraft({ ...draft, retryPolicy: undefined }, 'm_local'),
    'invalidRequest'
  )
  assert.equal(
    validateScheduleDraft(
      {
        ...draft,
        destination: { kind: 'existing_session', sessionId: 's1' },
        project: {}
      },
      'm_local'
    ),
    'invalidDestination'
  )
  assert.equal(
    validateScheduleDraft({ ...draft, prompt: 'a'.repeat(32 * 1024 + 1) }, 'm_local'),
    'invalidPrompt'
  )
  const requests = []
  const api = scheduleApi(async (_action, data) => {
    requests.push(data)
    throw new Error('unconfirmed')
  })
  await assert.rejects(api.run('sched_1', 'req_9'), /unconfirmed/)
  assert.throws(() => api.delete('bad/id'), /invalidRequest/)
  assert.throws(() => api.list({ limit: 51 }), /invalidRequest/)
  assert.deepEqual(requests, [{ op: 'run', scheduleId: 'sched_1', requestId: 'req_9' }])
})
