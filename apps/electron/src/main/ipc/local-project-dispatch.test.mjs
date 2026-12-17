import assert from 'node:assert/strict'
import test from 'node:test'
import { setIpcServiceDeps } from './ipc-service-deps.ts'
import { sendLocalProjectControl } from './local-project-dispatch.ts'

function useCliService({ autoStartEnabled, machineIds }) {
  const sent = []
  const ids = [...machineIds]
  setIpcServiceDeps({
    cliService: {
      getCliAutoStartEnabled: () => autoStartEnabled,
      getLocalMachineId: async () => ids.shift() ?? null,
      sendLocalProjectControl: async (request) => {
        sent.push(request)
        return { ok: true, type: request.type, result: { roots: [] } }
      }
    }
  })
  return sent
}

void test('local project control names a disabled local agent with its own error code', async () => {
  const sent = useCliService({ autoStartEnabled: false, machineIds: [null] })
  const response = await sendLocalProjectControl({ type: 'local-project/list-roots' })
  assert.equal(response.ok, false)
  assert.equal(response.error, 'local_agent_disabled')
  assert.equal(sent.length, 0)
})

void test('local project control reports a still-starting local agent as unavailable', async () => {
  const sent = useCliService({ autoStartEnabled: true, machineIds: [null] })
  const response = await sendLocalProjectControl({ type: 'local-project/list-roots' })
  assert.equal(response.ok, false)
  assert.equal(response.error, 'daemon_unavailable')
  assert.equal(sent.length, 0)
})
