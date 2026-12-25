import assert from 'node:assert/strict'
import test from 'node:test'
import { installNativeTabBehavior } from './native-tab-behavior.ts'

class FakeElement {
  constructor(tagName, attrs = {}, parent = null) {
    this.tagName = tagName.toUpperCase()
    this.attrs = attrs
    this.parentElement = parent
  }

  matches(selectorList) {
    return selectorList
      .split(',')
      .map((s) => s.trim())
      .some((selector) => this.#matchesSingle(selector))
  }

  closest(selectorList) {
    let node = this
    while (node) {
      if (node.matches(selectorList)) return node
      node = node.parentElement
    }
    return null
  }

  #matchesSingle(selector) {
    if (selector.startsWith('[') && selector.endsWith(']')) {
      const inner = selector.slice(1, -1)
      const eqIndex = inner.indexOf('=')
      if (eqIndex === -1) {
        return Object.prototype.hasOwnProperty.call(this.attrs, inner)
      }
      const attrName = inner.slice(0, eqIndex)
      const expected = inner.slice(eqIndex + 1).replace(/^"|"$/g, '')
      return this.attrs[attrName] === expected
    }
    return this.tagName.toLowerCase() === selector.toLowerCase()
  }
}

function setupEnvironment(options = {}) {
  let keydownHandler = null
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const prevElement = globalThis.Element

  globalThis.Element = FakeElement
  globalThis.document = { activeElement: null }
  globalThis.window = {
    addEventListener(type, handler, opts) {
      if (type === 'keydown' && opts?.capture) {
        keydownHandler = handler
      }
    }
  }

  try {
    installNativeTabBehavior(options)
  } finally {
    // Keep Element installed during dispatch helpers below; restore in teardown.
  }

  const dispatchTab = (target, extra = {}) => {
    let prevented = false
    keydownHandler({
      key: 'Tab',
      target,
      defaultPrevented: Boolean(extra.defaultPrevented),
      preventDefault() {
        prevented = true
      }
    })
    return prevented
  }

  const teardown = () => {
    globalThis.window = prevWindow
    globalThis.document = prevDocument
    globalThis.Element = prevElement
  }

  return { dispatchTab, teardown }
}

void test('suppresses Tab focus traversal on general desktop app chrome', () => {
  const env = setupEnvironment()
  try {
    const root = new FakeElement('div', { class: 'app-shell' })
    const toolbarButton = new FakeElement('button', { type: 'button' }, root)
    assert.equal(env.dispatchTab(toolbarButton), true)
  } finally {
    env.teardown()
  }
})

void test('allows Tab inside [data-native-tab-scope] surfaces such as PermissionPrompt and standalone Harness', () => {
  const env = setupEnvironment()
  try {
    const promptScope = new FakeElement('div', {
      role: 'group',
      'data-native-tab-scope': ''
    })
    const stopButton = new FakeElement('button', { 'aria-label': 'Stop the agent' }, promptScope)
    const moreTrigger = new FakeElement('button', { 'aria-label': 'More answers' }, promptScope)

    assert.equal(env.dispatchTab(stopButton), false)
    assert.equal(env.dispatchTab(moreTrigger), false)
  } finally {
    env.teardown()
  }
})

void test('allows Tab inside alertdialogs, dialogs, forms, inputs, menus, and preview focus', () => {
  let previewFocused = false
  const env = setupEnvironment({ isPreviewFocused: () => previewFocused })
  try {
    const alertDialog = new FakeElement('div', { role: 'alertdialog' })
    const confirmBtn = new FakeElement('button', {}, alertDialog)
    assert.equal(env.dispatchTab(confirmBtn), false)

    const form = new FakeElement('form', {})
    const submitBtn = new FakeElement('button', { type: 'submit' }, form)
    assert.equal(env.dispatchTab(submitBtn), false)

    const input = new FakeElement('input', { type: 'text' })
    assert.equal(env.dispatchTab(input), false)

    const chromeButton = new FakeElement('button', {})
    assert.equal(env.dispatchTab(chromeButton), true)
    previewFocused = true
    assert.equal(env.dispatchTab(chromeButton), false)
  } finally {
    env.teardown()
  }
})
