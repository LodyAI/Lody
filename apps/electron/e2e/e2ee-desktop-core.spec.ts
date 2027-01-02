import { createHash } from 'node:crypto'
import { cp, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test as base, expect } from '../../../e2e/node_modules/@playwright/test'
const fixture = () => import('./e2ee-selfhost-fixture.mts')
type Desktop = Awaited<ReturnType<typeof import('./e2ee-selfhost-fixture.mts').createDesktop>>
const appServer = {
  binary:
    process.env.LODY_APP_SERVER_BIN ??
    resolve(__dirname, '../../cli-rs/target/debug/lody-app-server')
}
const test = base.extend<{ desktop: Desktop }>({
  desktop: async ({}, use, info) => {
    const rust = info.titlePath.includes('Rust engine')
    const desktop = await (await fixture()).createDesktop(rust ? appServer : undefined)
    try {
      await use(desktop)
    } finally {
      if (info.status !== info.expectedStatus) {
        await cp(join(desktop.box.dataDir, 'logs'), info.outputPath('logs'), { recursive: true })
        await desktop.page.screenshot({ path: info.outputPath('window.png') }).catch(() => {})
      }
      await desktop.dispose()
    }
  }
})
test.setTimeout(120000)
test.beforeAll(async () => {
  if (process.env.LODY_E2E_DESKTOP_PREBUILT === '1') return
  test.setTimeout(600000)
  const { buildDesktop } = await fixture()
  buildDesktop()
})
for (const engine of ['bundled engine', 'Rust engine'])
  test.describe(engine, () => {
    test('E1 cloud sign-in, native encrypted workspace, vault and Rust pairing', async ({
      desktop: d
    }) => {
      const password = await d.canary('vault')
      const workspaceId = await d.setup()
      const path = join(d.box.root, 'backup.lodyrecovery')
      await d.app.evaluate(({ dialog }, filePath) => {
        const record = (
          kind: string,
          options: Electron.SaveDialogOptions | Electron.OpenDialogOptions
        ) => {
          const list = ((globalThis as { __dialogCalls?: unknown[] }).__dialogCalls ??= [])
          list.push({
            kind,
            defaultPath: 'defaultPath' in options ? options.defaultPath : undefined,
            filters: options.filters
          })
        }
        dialog.showSaveDialog = async (...args: unknown[]) => {
          record('save', (args.length > 1 ? args[1] : args[0]) as Electron.SaveDialogOptions)
          return { canceled: false, filePath }
        }
        dialog.showOpenDialog = async (...args: unknown[]) => {
          record('open', (args.length > 1 ? args[1] : args[0]) as Electron.OpenDialogOptions)
          return { canceled: false, filePaths: [filePath] }
        }
      }, path)
      const vault = await d.invoke<{ outcome: string; vaultId: string }>(
        'e2ee.createRecoveryVault',
        {
          method: 'file'
        }
      )
      expect(vault.outcome).toBe('created')
      expect(
        await d.invoke('e2ee.setRecoveryPassword', { password, method: 'file' })
      ).toMatchObject({
        outcome: 'updated'
      })
      expect(
        await d.invoke('e2ee.setupWorkspaceRecovery', workspaceId, 'password', { password })
      ).toMatchObject({ recoverable: true })
      expect(await d.invoke('e2ee.inspectRecoveryFile')).toMatchObject({
        outcome: 'opened',
        vaultId: vault.vaultId,
        workspaces: 1
      })
      const dialogCalls = await d.app.evaluate(
        () => (globalThis as { __dialogCalls?: unknown[] }).__dialogCalls ?? []
      )
      expect(dialogCalls).toContainEqual({
        kind: 'save',
        defaultPath: 'lody-recovery.lodyrecovery',
        filters: [{ name: 'Lody recovery file', extensions: ['lodyrecovery'] }]
      })
      expect(dialogCalls).toContainEqual({
        kind: 'open',
        defaultPath: undefined,
        filters: [{ name: 'Lody recovery file', extensions: ['lodyrecovery', 'lodykey', 'json'] }]
      })
    })

    async function send(d: Desktop, text: string) {
      const editor = d.page.locator('[data-keyboard-nav="composer"]')
      await editor.fill(text, { timeout: 20000 })
      await d.page.getByRole('button', { name: /^(Send|Queue message)$/ }).click({ timeout: 15000 })
    }
    async function events(d: Desktop) {
      const log = await readFile(d.server.acpEventLogPath, 'utf8')
      return log
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { event: string; marker?: string; stop_reason?: string })
    }
    async function navigate(d: Desktop, path: string) {
      await d.page.evaluate((to) => Reflect.get(window, '__LODY_E2E_BRIDGE__').navigate(to), path)
    }

    test('E2 encrypted streaming, withdraw, stop and cold restart', async ({ desktop: d }) => {
      const prompt = await d.canary('prompt')
      const reply = await d.canary('reply')
      await d.canary('stream-start', 'Hold started.')
      const slow = await d.canary('slow')
      const withdrawn = await d.canary('withdrawn')
      const workspaceId = await d.setup()
      await d.configure()
      const barrier = join(d.box.root, 'hold')
      const first = '[MARK:' + prompt + '] [SCRIPTED:HOLD:' + barrier + ']'
      await send(d, first)
      const stop = d.page.getByRole('button', { name: 'Stop', exact: true })
      await expect(d.page.getByText('Hold started.', { exact: true })).toBeVisible({
        timeout: 30000
      })
      await expect(stop).toBeVisible()
      await expect
        .poll(() => events(d))
        .toContainEqual(expect.objectContaining({ event: 'prompt-start', marker: prompt }))
      await writeFile(join(barrier, 'release'), reply)
      await expect(d.page.getByText('Hold released: ' + reply, { exact: false })).toBeVisible({
        timeout: 20000
      })
      await expect(stop).toBeHidden()
      await expect
        .poll(() => events(d))
        .toContainEqual(
          expect.objectContaining({ event: 'prompt-end', marker: prompt, stop_reason: 'end_turn' })
        )
      const path = new URL(d.page.url()).hash.slice(1)
      const sessionId = path.split('?')[0].split('/').at(-1)!
      await d.waitForStream(workspaceId + ':s:' + sessionId)
      await send(d, '[MARK:' + slow + '] [SCRIPTED:HOLD:' + join(d.box.root, 'stop') + ']')
      await expect
        .poll(() => events(d), { timeout: 20000 })
        .toContainEqual(expect.objectContaining({ event: 'prompt-start', marker: slow }))
      await send(d, '[MARK:' + withdrawn + ']')
      const queued = d.page.locator('[data-message-queue-row]').filter({ hasText: withdrawn })
      await expect(queued).toBeVisible()
      await queued.getByRole('button', { name: 'More', exact: true }).click()
      await d.page.getByRole('menuitem', { name: 'Delete', exact: true }).click()
      await expect(queued).toBeHidden()
      await stop.click()
      await expect
        .poll(() => events(d), { timeout: 20000 })
        .toContainEqual(
          expect.objectContaining({ event: 'prompt-end', marker: slow, stop_reason: 'cancelled' })
        )
      await expect(stop).toBeHidden()
      await d.restart(workspaceId)
      await navigate(d, path)
      for (const text of [prompt, reply, slow])
        await expect(d.page.getByText(text, { exact: false }).first()).toBeVisible({
          timeout: 20000
        })
      expect((await events(d)).filter((e) => e.marker === withdrawn)).toEqual([])
    })

    // Only the Rust engine offers private chats on the desktop.
    if (engine === 'Rust engine')
      test('E4 private Roost conversation runs and survives a cold restart', async ({
        desktop: d
      }) => {
        const prompt = await d.canary('private-prompt')
        const reply = await d.canary('private-reply')
        const workspaceId = await d.setup({ roost: true })
        await d.configure()
        await d.page.getByRole('button', { name: 'Start a private chat' }).click({ timeout: 10000 })
        const barrier = join(d.box.root, 'hold')
        await send(d, '[MARK:' + prompt + '] [SCRIPTED:HOLD:' + barrier + ']')
        await expect(d.page.getByText('Hold started.', { exact: true })).toBeVisible({
          timeout: 30000
        })
        const path = new URL(d.page.url()).hash.slice(1)
        const sessionId = path.split('?')[0].split('/').at(-1)!
        expect(sessionId).toMatch(/^ps1_/)
        await writeFile(join(barrier, 'release'), reply)
        await expect(d.page.getByText('Hold released: ' + reply, { exact: false })).toBeVisible({
          timeout: 20000
        })
        await d.waitForStream(workspaceId + ':sh:' + sessionId)
        await d.restart(workspaceId)
        await navigate(d, path)
        for (const text of [prompt, reply])
          await expect(d.page.getByText(text, { exact: false }).first()).toBeVisible({
            timeout: 20000
          })
      })

    test('E3 encrypted attachment, remote file preview and Today persistence', async ({
      desktop: d
    }) => {
      const attachment = await d.canary('attachment')
      const digest = createHash('sha256').update(attachment).digest('hex')
      await d.canary('digest', digest)
      const prompt = await d.canary('inspect')
      const note = await d.canary('today')
      const content = await d.canary('project')
      const workspaceId = await d.setup()
      await d.configure()
      await writeFile(join(d.server.projectDir, 'preview.txt'), content)
      await d.page
        .locator('input[type=file][multiple]')
        .first()
        .setInputFiles(
          { name: 'example.txt', mimeType: 'text/plain', buffer: Buffer.from(attachment) },
          { timeout: 5000 }
        )
      await expect(d.page.getByText('example.txt').first()).toBeVisible()
      await send(d, '[MARK:' + prompt + '] [SCRIPTED:INSPECT_ATTACHMENTS]')
      await expect(d.page.getByText(digest, { exact: false }).first()).toBeVisible({
        timeout: 30000
      })
      expect(d.transfers.uploads).toBeGreaterThan(0)
      expect(d.transfers.downloads).toBeGreaterThan(0)
      const sessionId = new URL(d.page.url()).hash.split('?')[0].split('/').at(-1)!
      const { e2eeRpcRequestStream } =
        await import('../../../packages/loro-streams-rpc/src/e2ee-resource.ts')
      const { machineId } = await d.page.evaluate(() =>
        Reflect.get(window, '__LODY_E2E_BRIDGE__').getState()
      )
      const requestStream = e2eeRpcRequestStream(workspaceId, machineId)
      const requestStreamUrl =
        d.server.riverrunOrigin + '/ds/lody-ec/' + encodeURIComponent(requestStream)
      const streamBytes = async () => {
        const res = await fetch(requestStreamUrl + '?offset=-1')
        return res.ok ? (await res.arrayBuffer()).byteLength : 0
      }
      const beforeBytes = await streamBytes()
      const response = await d.page.evaluate(
        (id) => Reflect.get(window, '__LODY_E2E_BRIDGE__').openRemoteText(id, 'preview.txt'),
        sessionId
      )
      await expect
        .poll(streamBytes, { timeout: 20000, message: requestStream })
        .toBeGreaterThan(beforeBytes)
      expect(response).toMatchObject({
        status: 'ok',
        path: 'preview.txt',
        digest: 'sha256:' + createHash('sha256').update(content).digest('hex'),
        text: { text: content }
      })
      await navigate(d, '/desktop-core/today')
      const section = d.page.locator('[data-today-date]').first()
      await section.locator('[data-today-bullet]').first().locator('..').click({ timeout: 10000 })
      await section.getByRole('textbox').pressSequentially(note, { timeout: 10000 })
      await section.getByRole('textbox').press('Enter')
      expect(await d.invoke('nativeWorkspaceMeta.ownsTodayPages', { workspaceId })).toBe(true)
      const { getTodayDocId, parseTodayDate } =
        await import('../../../packages/shared/src/today-types.ts')
      const { desktopRoom } = await import('./e2ee-ios-interop-helper.mts')
      const date = parseTodayDate((await section.getAttribute('data-today-date')) ?? '')
      if (!date) throw new Error('Missing Today date')
      const { testAccount, workerUrl } = d.server.readyInfo
      await d.waitForStream(workspaceId + ':td:' + testAccount.userId + ':' + date)
      const room = await desktopRoom(
        d.invoke,
        workspaceId,
        getTodayDocId(testAccount.userId, date),
        workerUrl
      )
      try {
        await expect
          .poll(
            async () => {
              await room.sync()
              const texts: string[] = []
              for (const node of room.doc.getTree('outline').roots())
                texts.push(node.data.get('text')?.toString() ?? '')
              return texts
            },
            { timeout: 30000 }
          )
          .toContain(note)
        expect(room.decrypted()).toBeGreaterThan(0)
      } finally {
        await room.close()
      }
      await d.restart(workspaceId)
      await navigate(d, '/desktop-core/today')
      await expect(d.page.getByText(note, { exact: true })).toBeVisible({ timeout: 20000 })
    })
  })
