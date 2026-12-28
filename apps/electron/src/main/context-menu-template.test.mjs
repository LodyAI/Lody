import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { buildContextMenuTemplate } from './context-menu-template.ts'
import {
  createEditableHistoryStore,
  parseEditableHistorySnapshot
} from './editable-history-state.ts'

const LABELS = {
  undo: 'Undo',
  redo: 'Redo',
  cut: 'Cut',
  copy: 'Copy',
  copyLink: 'Copy Link',
  paste: 'Paste',
  selectAll: 'Select All'
}

const ZH_LABELS = { ...LABELS, copy: '复制', paste: '粘贴' }

function params(overrides = {}) {
  const { editFlags = {}, ...rest } = overrides
  return {
    isEditable: false,
    selectionText: '',
    mediaType: 'none',
    linkURL: '',
    editFlags: {
      canUndo: true,
      canRedo: true,
      canCut: true,
      canCopy: true,
      canPaste: true,
      canSelectAll: true,
      ...editFlags
    },
    ...rest
  }
}

void test('offers Copy for selected read-only text', () => {
  const template = buildContextMenuTemplate(
    params({ selectionText: 'hello from the agent' }),
    LABELS
  )
  assert.deepEqual(template, [{ role: 'copy', label: 'Copy', enabled: true }])
})

void test('draws no menu when the click has nothing to act on', () => {
  assert.deepEqual(buildContextMenuTemplate(params(), LABELS), [])
  assert.deepEqual(buildContextMenuTemplate(params({ selectionText: '   \n ' }), LABELS), [])
  // Chromium can report a selection it will not let us copy; a lone disabled
  // Copy reads as broken, so that draws nothing either.
  assert.deepEqual(
    buildContextMenuTemplate(params({ selectionText: 'x', editFlags: { canCopy: false } }), LABELS),
    []
  )
})

void test('leaves images to the renderer so one click draws one menu', () => {
  assert.deepEqual(
    buildContextMenuTemplate(params({ mediaType: 'image', selectionText: 'caption' }), LABELS),
    []
  )
})

void test('gives an editable field the full edit set', () => {
  const template = buildContextMenuTemplate(params({ isEditable: true }), LABELS)
  assert.deepEqual(
    template.map((entry) => ('type' in entry ? entry.type : entry.role)),
    ['undo', 'redo', 'separator', 'cut', 'copy', 'paste', 'separator', 'selectAll']
  )
  assert.ok(template.every((entry) => 'type' in entry || entry.enabled))
})

void test('an editable field with nothing selected still offers Paste', () => {
  const template = buildContextMenuTemplate(
    params({
      isEditable: true,
      editFlags: { canCut: false, canCopy: false, canUndo: false, canRedo: false }
    }),
    LABELS
  )
  const byRole = new Map(
    template.filter((entry) => 'role' in entry).map((entry) => [entry.role, entry.enabled])
  )
  assert.equal(byRole.get('paste'), true)
  assert.equal(byRole.get('cut'), false)
  assert.equal(byRole.get('copy'), false)
  assert.equal(byRole.get('undo'), false)
  assert.equal(byRole.get('selectAll'), true)
})

void test('labels follow the product language', () => {
  const template = buildContextMenuTemplate(params({ selectionText: '你好' }), ZH_LABELS)
  assert.deepEqual(template, [{ role: 'copy', label: '复制', enabled: true }])
})

void test('offers Copy Link alone for a link with no selection', () => {
  const template = buildContextMenuTemplate(params({ linkURL: 'https://lody.ai/docs' }), LABELS)
  assert.deepEqual(template, [{ action: 'copyLink', label: 'Copy Link' }])
})

void test('offers Copy Link above Copy for a link over a selection', () => {
  const template = buildContextMenuTemplate(
    params({ linkURL: 'https://lody.ai/docs', selectionText: 'the docs' }),
    LABELS
  )
  assert.deepEqual(template, [
    { action: 'copyLink', label: 'Copy Link' },
    { type: 'separator' },
    { role: 'copy', label: 'Copy', enabled: true }
  ])
})

void test('offers Copy Link above the edit set for a link inside a field', () => {
  const template = buildContextMenuTemplate(
    params({ isEditable: true, linkURL: 'https://lody.ai/docs' }),
    LABELS
  )
  assert.deepEqual(template[0], { action: 'copyLink', label: 'Copy Link' })
  assert.deepEqual(template[1], { type: 'separator' })
  assert.deepEqual(
    template.slice(2).map((entry) => ('type' in entry ? entry.type : entry.role)),
    ['undo', 'redo', 'separator', 'cut', 'copy', 'paste', 'separator', 'selectAll']
  )
})

void test('guards non-web link targets', () => {
  for (const linkURL of [
    'javascript:alert(1)',
    'data:text/html,<b>x</b>',
    'file:///etc/passwd',
    'ftp://example.com/x',
    'not a url at all'
  ]) {
    assert.deepEqual(buildContextMenuTemplate(params({ linkURL }), LABELS), [], linkURL)
    // With a selection the guarded link adds nothing: the menu is plain Copy.
    assert.deepEqual(
      buildContextMenuTemplate(params({ linkURL, selectionText: 'txt' }), LABELS),
      [{ role: 'copy', label: 'Copy', enabled: true }],
      linkURL
    )
  }
})

void test('an image yields its menu to the renderer even on a link', () => {
  assert.deepEqual(
    buildContextMenuTemplate(
      params({ mediaType: 'image', linkURL: 'https://lody.ai/docs' }),
      LABELS
    ),
    []
  )
})

void test('routes Undo/Redo to custom editor actions when a custom history stack is active', () => {
  const template = buildContextMenuTemplate(
    params({
      isEditable: true,
      editFlags: { canUndo: false, canRedo: false }
    }),
    LABELS,
    { canUndo: true, canRedo: true }
  )
  assert.deepEqual(template.slice(0, 2), [
    { action: 'undo', label: 'Undo', enabled: true },
    { action: 'redo', label: 'Redo', enabled: true }
  ])
  // Cut/copy/paste/selectAll remain native roles.
  assert.deepEqual(
    template.slice(3).map((entry) => ('type' in entry ? entry.type : entry.role)),
    ['cut', 'copy', 'paste', 'separator', 'selectAll']
  )
})

void test('editableHistoryStore validates snapshots and clears on blur, navigation, crash, and destroy', () => {
  assert.equal(parseEditableHistorySnapshot(null), null)
  assert.equal(parseEditableHistorySnapshot({ active: true, canUndo: 'yes', canRedo: false }), null)
  const valid = parseEditableHistorySnapshot({ active: true, canUndo: true, canRedo: false })
  assert.deepEqual(valid, { active: true, canUndo: true, canRedo: false })

  const store = createEditableHistoryStore()
  const target = new EventEmitter()
  store.set(target, valid)
  assert.deepEqual(store.get(target), valid)

  // In-place and subframe navigations keep state; main-frame navigation clears it.
  target.emit('did-start-navigation', {}, 'https://app/#hash', true, true)
  target.emit('did-start-navigation', {}, 'https://sub/', false, false)
  assert.deepEqual(store.get(target), valid)
  target.emit('did-start-navigation', {}, 'https://app/next', false, true)
  assert.equal(store.get(target), undefined)

  store.set(target, valid)
  target.emit('render-process-gone')
  assert.equal(store.get(target), undefined)

  store.set(target, valid)
  store.set(target, { active: false, canUndo: false, canRedo: false })
  assert.equal(store.get(target), undefined)

  store.set(target, valid)
  target.emit('destroyed')
  assert.equal(store.get(target), undefined)
})
