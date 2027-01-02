import { existsSync } from 'node:fs'
import { channel } from 'node:diagnostics_channel'
import { appendFile, cp, mkdir, realpath, rename, stat, writeFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { test, expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const fixture = () => import('./e2ee-selfhost-fixture.mts')
const binary =
  process.env.LODY_APP_SERVER_BIN ?? resolve(__dirname, '../../cli-rs/target/debug/lody-app-server')
test.setTimeout(240000)

const bridge = <T>(page: Page, method: string, ...args: unknown[]): Promise<T> =>
  page.evaluate(({ method, args }) => Reflect.get(window, '__LODY_E2E_BRIDGE__')[method](...args), {
    method,
    args
  }) as Promise<T>

const route = (page: Page): string[] =>
  new URL(page.url()).hash.slice(1).split('?')[0].split('/').slice(1)

test('local workspaces: start without an account, use folders, then move to an encrypted one', async () => {
  const { createDesktop } = await fixture()
  const d = await createDesktop({ binary })
  const { email, password } = d.server.readyInfo.testAccount
  const { port } = new URL(d.server.readyInfo.convexUrl)
  const serverRequests: string[] = []
  const requests = channel('http.server.request.start')
  const count = (event: unknown) => {
    const { request } = event as { request: IncomingMessage }
    if (request.socket.localPort === Number(port)) serverRequests.push(request.url ?? '')
  }
  requests.subscribe(count)

  const launch = async () => {
    await d.launch()
    const log = join(d.box.root, 'console.log')
    d.app.context().on('console', (m) => void appendFile(log, `[${m.type()}] ${m.text()}\n`))
  }
  /** The next folder dialog answers with this path. */
  const answerFolderDialog = (path: string) =>
    d.app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, path)
  const ready = async (matches: (id: string) => boolean): Promise<string> => {
    let id = ''
    await expect
      .poll(
        async () => {
          const state = await bridge<{ workspaceId?: string; runtimeReady?: boolean } | undefined>(
            d.page,
            'getState'
          ).catch(() => undefined)
          id = state?.workspaceId ?? ''
          return state?.runtimeReady === true && matches(id) && route(d.page).length > 1
        },
        { timeout: 40000 }
      )
      .toBe(true)
    return id
  }
  const menu = async (item: string) => {
    await d.page.locator('[data-workspace-switcher-trigger]').click()
    await d.page.getByRole('menuitem', { name: item }).click()
  }
  const pick = async (name: string) => {
    await d.page.locator('[data-workspace-switcher-trigger]').click()
    await d.page.getByRole('menuitemradio', { name }).click()
  }
  const chat = async (): Promise<{ text: string; path: string }> => {
    const text = 'prompt-' + randomUUID()
    const reply = 'reply-' + randomUUID()
    const barrier = join(d.box.root, 'hold-' + randomUUID())
    await d.page
      .locator('[data-keyboard-nav="composer"]')
      .fill(`[MARK:${text}] [SCRIPTED:HOLD:${barrier}]`, { timeout: 20000 })
    await d.page.getByRole('button', { name: 'Send', exact: true }).click({ timeout: 15000 })
    await expect.poll(() => existsSync(barrier), { timeout: 30000 }).toBe(true)
    await writeFile(join(barrier, 'release'), reply)
    await expect(d.page.getByText(`Hold released: ${reply}`, { exact: false })).toBeVisible({
      timeout: 20000
    })
    return { text, path: '/' + route(d.page).slice(1).join('/') }
  }
  const sees = async (text: string) =>
    await expect(d.page.getByText(text, { exact: false }).first()).toBeVisible({ timeout: 30000 })

  try {
    // Without an account: the default workspace works, and the server hears nothing.
    await launch()
    await d.presetPage()
    const isLocal = (id: string) => id.startsWith('lw_')
    const first = await ready(isLocal)
    await d.configure()
    await chat()
    await expect(d.page.getByText('Offline', { exact: true })).toHaveCount(0)
    const phoneCard = d.page.getByTestId('local-workspace-phone-card')
    await expect(phoneCard).toBeVisible()
    await phoneCard.getByRole('button', { name: 'Close' }).click()
    await expect(phoneCard).toHaveCount(0)

    // A workspace in a folder of the user's choice.
    const parent = join(d.box.root, 'my folders')
    await mkdir(parent)
    await menu('New local workspace…')
    const dialog = d.page.getByTestId('local-workspace-create')
    await dialog.getByLabel('Workspace Name').fill('Notes')
    await answerFolderDialog(parent)
    await dialog.getByRole('button', { name: 'Choose…' }).click()
    await expect(dialog.getByTestId('local-workspace-parent')).toHaveText(parent)
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    const notes = await ready((id) => isLocal(id) && id !== first)
    const folder = join(parent, 'Notes')
    expect((await stat(folder)).isDirectory()).toBe(true)
    await expect(phoneCard).toHaveCount(0)
    await d.configure()
    const kept = await chat()

    await pick('Lody')
    await ready((id) => id === first)
    await pick('Notes')
    await ready((id) => id === notes)

    // The folder moves while Lody is closed.
    await d.close()
    const moved = join(parent, 'Notes elsewhere')
    await rename(folder, moved)
    await launch()
    const unavailable = d.page.getByTestId('local-workspace-unavailable')
    await expect(unavailable).toContainText('was not found', { timeout: 30000 })
    await answerFolderDialog(moved)
    await unavailable.getByRole('button', { name: 'Locate folder…' }).click()
    await ready((id) => id === notes)
    await bridge(d.page, 'navigate', `/${notes}${kept.path}`)
    await sees(kept.text)
    await shot('local')
    expect(serverRequests).toEqual([])

    // Asking for the cloud leads through sign-in and back, and the move creates an
    // encrypted workspace.
    await menu('Sync with phone and cloud…')
    await expect.poll(() => d.page.url(), { timeout: 20000 }).toContain('/login')
    await expect(d.page.getByRole('button', { name: 'Use without an account' })).toBeVisible()
    await shot('login')
    await d.invoke('auth.signInWithDevEmailPassword', { email, password, rememberMe: true })
    await d.page.reload()
    const create = d.page.getByTestId('create-workspace-page')
    await expect(create).toContainText('Move this workspace to the cloud', { timeout: 20000 })
    await expect(create.locator('#workspace-name')).toHaveValue('Notes')
    await expect(create.getByTestId('e2ee-workspace-create')).toHaveAttribute(
      'aria-checked',
      'true'
    )
    await shot('move')
    await create.getByRole('button', { name: 'Create Notes', exact: true }).click()
    // Recovery is offered before the workspace opens, and can wait.
    await d.page.getByTestId('e2ee-recovery-setup-skip').click({ timeout: 40000 })
    // The question comes by itself; the daemon can only encrypt after the answer.
    const allow = d.page.getByRole('alertdialog')
    await expect(allow).toContainText('Let agents run on this computer', { timeout: 40000 })
    await expect(d.page.getByTestId('local-workspace-moving')).toContainText('to start the move')
    await shot('allow')
    await allow.getByRole('button', { name: 'Turn on', exact: true }).click()
    const cloud = await ready((id) => id !== '' && !isLocal(id))
    await expect(d.page.getByTestId('local-workspace-moved')).toContainText(await realpath(moved), {
      timeout: 60000
    })
    await shot('moved')
    const cloudSlug = route(d.page)[0]
    await bridge(d.page, 'navigate', `/${cloudSlug}${kept.path}`)
    await sees(kept.text)
    await d.waitForStream(cloud + ':meta')

    // The moved agent settings work: the conversation goes on, and a new one starts.
    await chat()
    await bridge(d.page, 'navigate', `/${cloudSlug}/chat`)
    await chat()
    await shot('continued')

    await d.page.locator('[data-workspace-switcher-trigger]').click()
    await expect(d.page.getByRole('menuitemradio', { name: 'This computer' })).toHaveCount(1)
  } catch (error) {
    await shot('failure')
    await cp(join(d.box.dataDir, 'logs'), test.info().outputPath('logs'), { recursive: true })
    await cp(join(d.box.root, 'console.log'), test.info().outputPath('console.log'))
    console.log(d.page.url(), serverRequests.slice(0, 20))
    throw error
  } finally {
    requests.unsubscribe(count)
    await d.dispose()
  }

  async function shot(name: string) {
    await d.page
      .screenshot({ path: test.info().outputPath(`${name}.png`), timeout: 5000 })
      .catch((error: unknown) => console.log('no screenshot', name, String(error)))
  }
})
