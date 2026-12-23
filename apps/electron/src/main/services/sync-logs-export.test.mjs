import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createSyncLogsExporter, parseStrictSyncLogDate } from './sync-logs-export.ts'

void test('parseStrictSyncLogDate strictly validates YYYY-MM-DD and blocks path traversal', () => {
  assert.equal(parseStrictSyncLogDate('2026-12-11'), '2026-12-11')
  assert.equal(parseStrictSyncLogDate('2024-02-29'), '2024-02-29')
  for (const bad of [
    '',
    '2026-12-1',
    '2026-13-01',
    '2026-02-30',
    '../2026-12-11',
    '2026-12-11/..',
    '2026-12-11\\foo',
    '2026-12-11.jsonl',
    '2026-12-11\0',
    null,
    123
  ]) {
    assert.equal(parseStrictSyncLogDate(bad), null)
  }
})

void test('createSyncLogsExporter lists last 7 days, prefers .jsonl.zst, ignores symlinks, and exports safely', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lody-sync-logs-'))
  const syncLogsDir = join(root, 'sync-logs')
  const exportDir = join(root, 'exports')
  mkdirSync(syncLogsDir)
  mkdirSync(exportDir)

  const nowMs = Date.UTC(2026, 11, 11, 12, 0, 0)
  const payloadZst = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x01, 0x02, 0x03])

  try {
    writeFileSync(join(syncLogsDir, '2026-12-11.jsonl.zst'), payloadZst)
    writeFileSync(join(syncLogsDir, '2026-12-11.jsonl'), '{"ev":"pull_ok"}\n')
    writeFileSync(join(syncLogsDir, '2026-12-05.jsonl'), '{"ev":"push_ok"}\n')
    writeFileSync(join(syncLogsDir, '2026-12-04.jsonl.zst'), payloadZst)
    writeFileSync(join(syncLogsDir, 'not-a-date.jsonl'), 'skip\n')
    writeFileSync(join(root, 'outside.jsonl.zst'), Buffer.from('secret'))

    if (process.platform !== 'win32') {
      symlinkSync(join(root, 'outside.jsonl.zst'), join(syncLogsDir, '2026-12-10.jsonl.zst'))
    }

    let chosenPath = null
    const exporter = createSyncLogsExporter({
      syncLogsDir,
      now: () => nowMs,
      chooseSavePath: async () => chosenPath
    })

    const recent = await exporter.listRecent()
    assert.deepEqual(
      recent.map((item) => ({
        date: item.date,
        fileName: item.fileName,
        compressed: item.compressed
      })),
      [
        { date: '2026-12-11', fileName: '2026-12-11.jsonl.zst', compressed: true },
        { date: '2026-12-05', fileName: '2026-12-05.jsonl', compressed: false }
      ]
    )

    assert.deepEqual(await exporter.exportLog('../2026-12-11'), {
      ok: false,
      canceled: false,
      reason: 'invalid_date'
    })
    if (process.platform !== 'win32') {
      assert.deepEqual(await exporter.exportLog('2026-12-10'), {
        ok: false,
        canceled: false,
        reason: 'not_found'
      })
    }
    assert.deepEqual(await exporter.exportLog('2026-12-09'), {
      ok: false,
      canceled: false,
      reason: 'not_found'
    })

    chosenPath = null
    assert.deepEqual(await exporter.exportLog('2026-12-11'), {
      ok: false,
      canceled: true,
      date: '2026-12-11'
    })

    chosenPath = join(exportDir, 'saved-2026-12-11.jsonl.zst')
    const exported = await exporter.exportLog('2026-12-11')
    assert.deepEqual(exported, {
      ok: true,
      canceled: false,
      date: '2026-12-11',
      fileName: '2026-12-11.jsonl.zst',
      bytesWritten: payloadZst.byteLength
    })
    assert.deepEqual(readFileSync(chosenPath), payloadZst)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
