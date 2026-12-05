const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
const { randomUUID } = require('node:crypto')
const net = require('node:net')
const root = process.cwd()
const { _electron, expect } = createRequire(path.join(root,'e2e','package.json'))('@playwright/test')
const rm = async (dir) => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 4 })
const mode = process.argv[2]
const packaged = process.argv[3]
const electronPackage = path.dirname(createRequire(path.join(root,'apps/electron/package.json')).resolve('electron/package.json'))
const exe = packaged ?? path.join(electronPackage, 'dist', fs.readFileSync(path.join(electronPackage, 'path.txt'), 'utf8').trim())
const temporary = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'lody-b1-prod-'))
const engine = path.join(temporary, 'data', 'native-repo', 'v1')
const preserve = process.env.LODY_B1_SMOKE_KEEP === '1'
;(async () => {
  const overlay = Object.fromEntries(['APPDATA','DBUS_SESSION_BUS_ADDRESS','DISPLAY','HOME','LOCALAPPDATA','PATH','PATHEXT','SHELL','SystemRoot','TEMP','TMP','TMPDIR','USER','USERPROFILE','WAYLAND_DISPLAY','WINDIR','XAUTHORITY','XDG_RUNTIME_DIR'].filter((key)=>process.env[key]).map((key)=>[key,process.env[key]]))
  if (process.platform === 'win32') overlay.LODY_E2E_LOCAL_CLI_HOST_PIPE = '\\\\.\\pipe\\lody-b1-' + randomUUID()
  else {
    const listener = net.createServer()
    await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve))
    overlay.LODY_E2E_LOCAL_CLI_HOST_PORT = String(listener.address().port)
    await new Promise((resolve) => listener.close(resolve))
  }
  const userData = path.join(temporary,'user-data')
  const app = await _electron.launch({
    executablePath: exe,
    args: [
      ...(packaged ? [] : [path.join(root,'apps/electron/out/main/index.js')]),
      ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
      '--lang=en-US',
      `--user-data-dir=${userData}`,
    ],
    cwd: temporary,
    env: {
      ...overlay,
      LODY_DATA_DIR: path.join(temporary, 'data'),
      LODY_ELECTRON_USER_DATA_DIR: userData,
      LODY_E2E: '1',
      NODE_ENV: 'test',
      LODY_ELECTRON_DISABLE_SHELL_ENV: '1',
      LODY_ELECTRON_DISABLE_SYSTEM_PROXY_ENV: '1',
      LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE: '1',
      ...(mode === 'on' ? {LODY_NATIVE_WORKSPACE_META: '1'} : {})
    },
    timeout: 60000,
  })
  const notes = []
  app.process().stderr?.on('data', (line) => notes.push(String(line)))
  try {
    const page = await app.firstWindow({timeout:15000})
    page.on('pageerror', (error) => notes.push(String(error)))
    page.on('console', (message) => {
      if (message.type() === 'error' || message.type() === 'warning') notes.push(message.text())
    })
    await page.waitForURL('file:**', {waitUntil:'domcontentloaded', timeout:60000})
    await expect.poll(async () => (await page.evaluate(() => window.ipc?.invoke('localPlatform.getSnapshot')))?.workspace?.workspaceId, {timeout:45000}).toMatch(/^lw_/)
    await expect.poll(async () => await page.evaluate(() => window.ipc?.invoke('cli.getState')), {timeout:60000}).toMatchObject({phase:'running',startupStage:'ready',runtimeOwnership:'owned'})
    const configuration = page.getByRole('button', {name:/^(Configure Lody|开始配置)$/u})
    const composer = page.locator('#chat-prompt')
    await expect(configuration.or(composer)).toBeVisible({timeout:60000})
    if (await configuration.isVisible()) {
      await configuration.click()
      await page.getByRole('button',{name:/^(Skip for now|稍后再配置)$/u}).click()
      await page.getByRole('button',{name:/^(Enter Lody|进入 Lody)$/u}).click()
    }
    await expect(composer).toBeEditable({timeout:60000})
    const scope = await page.evaluate(async () => ({workspaceId:(await window.ipc.invoke('localPlatform.getSnapshot')).workspace.workspaceId}))
    assert.equal(await page.evaluate(() => window.ipc.nativeWorkspaceMeta), mode === 'on')
    if (mode === 'off') {
      await assert.rejects(page.evaluate((scope) => window.ipc.invoke('nativeWorkspaceMeta.available',scope),scope),/Blocked IPC invoke/)
      assert.equal(fs.existsSync(engine), false)
    } else {
      assert.equal(await page.evaluate((scope) => window.ipc.invoke('nativeWorkspaceMeta.available',scope),scope), true)
      const receipt = await page.evaluate((scope) => window.ipc.invoke('nativeWorkspaceMeta.commit', {
        ...scope, command: {kind:'upsert-doc',docId:'synthetic-b1-doc',patch:{title:'Synthetic B1'}}
      }),scope)
      assert.equal(receipt.outcome,'committed')
      const after = await page.evaluate(({scope,observationId}) => window.ipc.invoke('nativeWorkspaceMeta.open', {...scope,observationId}), {scope, observationId:randomUUID()})
      assert.equal(after.docs.find((row) => row.docId === 'synthetic-b1-doc')?.meta.title, 'Synthetic B1')
      await page.evaluate(async (scope) => {
        const observationId = crypto.randomUUID()
        await window.ipc.invoke('nativeWorkspaceMeta.open', {...scope, observationId})
        window.ipc.on('nativeWorkspaceMeta.update', (message) => {
          if (message.observationId === observationId) window.__b1SmokeUpdate = message.update
        })
        await new Promise((resolve) => {
          window.addEventListener('hashchange', resolve, {once:true})
          location.hash = '/local/chat?b1NativeSmoke=1'
        })
        await window.ipc.invoke('nativeWorkspaceMeta.commit', {...scope,command:{kind:'upsert-doc',docId:'synthetic-b1-doc',patch:{title:'Updated after navigation'}}})
      },scope)
      await expect.poll(async () => await page.evaluate(() => window.__b1SmokeUpdate?.changes?.docs?.some((row) => row.docId==='synthetic-b1-doc' && row.meta.title==='Updated after navigation')), {timeout:6000}).toBe(true)
      assert.equal(fs.existsSync(path.join(engine,'engine.json')),true)
    }
    console.log(JSON.stringify({ platform:process.platform,arch:process.arch,packaged:!!packaged,mode,nativeHost:fs.existsSync(engine), archive:packaged ? path.basename(exe) : null }))
  } catch(error) {
    console.error('Packaged app smoke failed:', String(error))
    try {
      console.error('Main diagnostics', await app.evaluate(({app,BrowserWindow}) => ({
        isReady:app.isReady(), isPackaged:app.isPackaged, hasWindow:BrowserWindow.getAllWindows().length,
        userData:app.getPath('userData'), diagnostic:globalThis.__LODY_E2E_BOOT_DIAGNOSTIC__
      })))
    } catch {}
    try {
      for (const entry of fs.readdirSync(path.join(temporary,'data','logs'))) {
        if (!entry.endsWith('.log')) continue
        for (const line of fs.readFileSync(path.join(temporary,'data','logs',entry),'utf8').trim().split('\n').filter(line=>/module|exception|fatal|error|startup/iu.test(line)).slice(-12)) console.error(line)
      }
    } catch {}
    for (const line of notes.slice(-28)) console.error(line)
    console.error('Isolated smoke profile:', temporary)
    throw error
  } finally {
    await app.close()
    let enginePid
    try { enginePid = JSON.parse(fs.readFileSync(path.join(engine, 'engine.json'), 'utf8')).pid } catch {}
    if (enginePid) {
      try { process.kill(enginePid, 'SIGTERM') } catch (error) { if (error.code !== 'ESRCH') throw error }
      await expect.poll(() => {
        try { process.kill(enginePid,0); return true } catch (error) { if (error.code === 'ESRCH') return false; throw error }
      }, {timeout:10000}).toBe(false)
    }
    if (!preserve) await rm(temporary)
  }
})().catch((error) => { console.error(String(error)); process.exitCode=1 })
