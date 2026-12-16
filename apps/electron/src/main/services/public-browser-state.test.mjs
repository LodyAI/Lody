import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { observePublicBrowserInteraction } from './public-browser-interaction.ts'
import {
  mergePublicBrowserState,
  normalizePublicBrowserBounds,
  shouldAllowPublicBrowserPopup
} from './public-browser-state.ts'

void test('keeps a requested URL authoritative until Chromium commits the navigation', () => {
  const previous = {
    browserId: 'session-browser-1',
    phase: 'ready',
    url: 'https://old.example/',
    title: 'Old page',
    canGoBack: false,
    canGoForward: false
  }

  const requested = mergePublicBrowserState(
    previous,
    {
      committedUrl: 'https://old.example/',
      committedTitle: 'Old page',
      canGoBack: false,
      canGoForward: false
    },
    { phase: 'loading', url: 'https://new.example/' }
  )
  const loading = mergePublicBrowserState(requested, {
    committedUrl: 'https://old.example/',
    committedTitle: 'Old page',
    canGoBack: false,
    canGoForward: false
  })

  assert.equal(loading.url, 'https://new.example/')
  assert.equal(loading.phase, 'loading')
})

void test('native browser forwards only deliberate ownership signals and cleans up listeners', () => {
  const contents = new EventEmitter()
  const signals = []
  const dispose = observePublicBrowserInteraction(contents, (source) => signals.push(source), {
    shouldIgnoreKeyDown: (input) => input.key === 'Escape'
  })
  contents.emit('before-mouse-event', {}, { type: 'mouseMove', x: 1, y: 2 })
  contents.emit('before-mouse-event', {}, { type: 'mouseMove', x: 1, y: 2 })
  contents.emit(
    'before-mouse-event',
    {},
    { type: 'mouseMove', x: 2, y: 2, modifiers: ['leftButtonDown'] }
  )
  contents.emit('before-input-event', {}, { type: 'keyDown', key: 'w', meta: true })
  contents.emit('before-input-event', {}, { type: 'keyDown', key: 'w', control: true })
  contents.emit('before-input-event', {}, { type: 'keyDown', key: 'Escape' })
  contents.emit('before-input-event', {}, { type: 'keyDown', key: 'Shift' })
  contents.emit('before-input-event', {}, { type: 'keyUp', key: 'x' })
  contents.emit('before-input-event', {}, { type: 'keyDown', key: 'x' })
  contents.emit('before-mouse-event', {}, { type: 'mouseDown', x: 2, y: 2 })
  contents.emit('before-mouse-event', {}, { type: 'mouseWheel', deltaX: 0, deltaY: 0 })
  contents.emit(
    'before-mouse-event',
    {},
    { type: 'mouseWheel', deltaX: 0, deltaY: 20, modifiers: ['control'] }
  )
  contents.emit('before-mouse-event', {}, { type: 'mouseWheel', deltaX: 0, deltaY: 20 })
  contents.emit('before-input-event', {}, { type: 'keyDown', key: 'c', meta: true })
  contents.emit('before-mouse-event', {}, { type: 'mouseLeave' })
  assert.deepEqual(signals, [
    'pointer',
    'keyboard',
    'pointerdown',
    'wheel',
    'keyboard',
    'pointerleave'
  ])
  dispose()
  contents.emit('before-input-event', {}, { type: 'keyDown', key: 'y' })
  contents.emit('before-mouse-event', {}, { type: 'mouseMove', x: 9, y: 9 })
  assert.deepEqual(signals, [
    'pointer',
    'keyboard',
    'pointerdown',
    'wheel',
    'keyboard',
    'pointerleave'
  ])
})

void test('popup policy allows public OAuth popups while blocking loopback/non-HTTP popups and keeping ordinary blank links in-panel', () => {
  assert.equal(
    shouldAllowPublicBrowserPopup({
      url: 'https://accounts.google.com/o/oauth2/auth',
      disposition: 'new-window'
    }),
    true
  )
  assert.equal(
    shouldAllowPublicBrowserPopup({
      url: 'about:blank',
      disposition: 'foreground-tab',
      features: 'width=500,height=650'
    }),
    true
  )
  assert.equal(
    shouldAllowPublicBrowserPopup({
      url: 'https://github.com/settings',
      disposition: 'foreground-tab',
      features: ''
    }),
    false
  )
  assert.equal(
    shouldAllowPublicBrowserPopup({
      url: 'http://127.0.0.1:3000/callback',
      disposition: 'new-window'
    }),
    false
  )
  assert.equal(
    shouldAllowPublicBrowserPopup({
      url: 'javascript:alert(1)',
      disposition: 'new-window'
    }),
    false
  )
})

void test('normalizePublicBrowserBounds scales CSS pixels by zoomFactor, clamps edge overshoot, and rejects off-screen rects', () => {
  assert.deepEqual(
    normalizePublicBrowserBounds([1200, 800], { x: 600, y: 40, width: 600, height: 760 }, 1),
    { x: 600, y: 40, width: 600, height: 760 }
  )

  // Sub-pixel rounding overshoot (`x + width === contentWidth + 1`) clamps cleanly instead of failing.
  assert.deepEqual(
    normalizePublicBrowserBounds(
      [1200, 800],
      { x: 600.6, y: 40.6, width: 599.8, height: 759.9 },
      1
    ),
    { x: 601, y: 41, width: 599, height: 759 }
  )

  // Zoomed-out renderer (90%) reports CSS pixels larger than DIP content size; scaling maps back to DIPs.
  assert.deepEqual(
    normalizePublicBrowserBounds([1200, 800], { x: 667, y: 44, width: 667, height: 845 }, 0.9),
    { x: 600, y: 40, width: 600, height: 760 }
  )

  // Zoomed-in renderer (125%) scales up to DIPs.
  assert.deepEqual(
    normalizePublicBrowserBounds([1200, 800], { x: 480, y: 32, width: 480, height: 608 }, 1.25),
    { x: 600, y: 40, width: 600, height: 760 }
  )

  // Completely off-screen bounds or empty window content areas still fail explicitly.
  assert.throws(
    () => normalizePublicBrowserBounds([1200, 800], { x: 1200, y: 40, width: 400, height: 400 }, 1),
    /outside the host window content area/
  )
  assert.throws(
    () => normalizePublicBrowserBounds([0, 800], { x: 0, y: 0, width: 400, height: 400 }, 1),
    /content area is empty/
  )
})
