import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  computeDetachedBounds,
  createCompanionPreparationStore
} from './companion-window-policy.ts'

describe('companion-window-policy', () => {
  it('clamps detached window bounds and min dimensions inside display workArea', () => {
    const bounds = computeDetachedBounds(
      { x: 100, y: 100, width: 1200, height: 800 },
      { x: 0, y: 25, width: 640, height: 480 },
      { width: 960, height: 720, minWidth: 800, minHeight: 600, screenX: 630, screenY: 10 }
    )
    assert.deepEqual(bounds, {
      x: 0,
      y: 25,
      width: 640,
      height: 480,
      minWidth: 640,
      minHeight: 480
    })
  })

  it('enforces single-use, owner-bound, TTL-bounded preparations and active+pending caps', () => {
    let clock = 1_000
    let seq = 0
    const ownerA = { alive: true, active: 0 }
    const ownerB = { alive: true, active: 0 }
    const store = createCompanionPreparationStore({
      prefix: 'lody-detached-panel-',
      ttlMs: 5_000,
      maxPerOwner: 2,
      now: () => clock,
      isOwnerAlive: (owner) => owner.alive,
      countActiveForOwner: (owner) => owner.active,
      generateId: () => String(++seq)
    })

    const first = store.prepare(ownerA, { width: 400, height: 500 })
    const second = store.prepare(ownerA, { width: 400, height: 500 })
    assert.equal(first, 'lody-detached-panel-1')
    assert.equal(second, 'lody-detached-panel-2')
    assert.equal(store.prepare(ownerA, { width: 400, height: 500 }), null)

    assert.equal(store.consume(ownerB, first), null)
    assert.equal(store.consume(ownerA, first)?.name, first)
    ownerA.active += 1
    assert.equal(store.consume(ownerA, first), null)
    assert.equal(store.prepare(ownerA, { width: 400, height: 500 }), null)

    clock += 5_001
    assert.equal(store.consume(ownerA, second), null)
    const third = store.prepare(ownerA, { width: 400, height: 500 })
    assert.equal(third, 'lody-detached-panel-3')
    ownerA.active = 2
    assert.equal(store.consume(ownerA, third), null)
    ownerA.active = 0
    const fourth = store.prepare(ownerA, { width: 400, height: 500 })
    assert.equal(fourth, 'lody-detached-panel-4')
    store.clearOwner(ownerA)
    assert.equal(store.consume(ownerA, fourth), null)
  })
})
