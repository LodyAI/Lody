import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { copyFileSync, writeFileSync } from 'node:fs'
import {
  StreamsCrdt,
  createLoroDocAdapter,
  type PayloadProtectionProvider
} from '../../cli/node_modules/@loro-dev/streams-crdt/dist/loro.js'
import { createFlockAdapter } from '../../cli/node_modules/@loro-dev/streams-crdt/dist/flock.js'
import { encodeStreamsRoomAdditionalData } from '../../cli/node_modules/loro-repo/dist/transport/streams.js'
import {
  createLoroStreamUrl,
  getLoroStreamIdForDocId,
  getLoroMetaStreamId
} from '../../../packages/shared/src/loro-streams-routing.ts'
import { getTodayDocId, type TodayDate } from '../../../packages/shared/src/today-types.ts'
import type { WorkspaceId } from '../../../packages/shared/src/ids.ts'
import {
  Flock,
  LoroDoc,
  LoroText,
  appendSessionUserTurn
} from '../../cli-rs/parity-e2e/harness.mts'
import { journeyDeps, assistantText } from '../../cli-rs/parity-e2e/e2ee-rig.mts'
import {
  repoRoot,
  superviseChild,
  type readDaemonInfo,
  type E2eeSandbox
} from '../../cli-rs/parity-e2e/e2ee-e2e-lib.mts'
import type { MobileSelfhostReadyInfo } from '../../cli-rs/parity-e2e/mobile-selfhost-server.mts'

export * from '../../cli-rs/parity-e2e/e2ee-e2e-lib.mts'
export {
  startMobileSelfhostServer,
  ensureDevTlsCerts
} from '../../cli-rs/parity-e2e/mobile-selfhost-server.mts'
export { assistantText }

const driver = String.raw`
use lody_mobile_uniffi::*;
use serde_json::{Value, json};
use std::io::{self, BufRead};

struct Auth(String);
impl MobileAuthBridge for Auth {
    fn current_auth_token(&self, _: String) -> Result<Option<String>, MobileClientError> {
        Ok(Some(self.0.clone()))
    }
}
struct Keychain;
impl MobileKekCustodyBridge for Keychain {
    fn wrap_kek(&self, _: String, _: String, key: Vec<u8>) -> Result<Vec<u8>, MobileClientError> { Ok(key) }
    fn unwrap_kek(&self, _: String, _: String, key: Vec<u8>) -> Result<Vec<u8>, MobileClientError> { Ok(key) }
    fn delete_kek(&self, _: String, _: String) -> Result<(), MobileClientError> { Ok(()) }
}
struct Listener;
impl MobileEventListener for Listener {
    fn on_client_event(&self, e: MobileClientEvent) {
        if let MobileClientEventKind::Runtime { event_json } = e.kind {
            let event: Value = serde_json::from_str(&event_json).unwrap();
            if event["method"] == "catalogDelta" && event["payload"]["table"] == "projects" {
                println!("{}", json!({"event": event}));
            }
        }
    }
}
fn main() {
    let mut lines = io::stdin().lock().lines().map(|s| serde_json::from_str::<Value>(&s.unwrap()).unwrap());
    let cfg = lines.next().unwrap();
    let field = |k: &str| cfg[k].as_str().unwrap().to_owned();
    let client = open_mobile_lody_client_with_ca(MobileProductionConfig {
        server_id: String::new(), base_data_dir: field("dir"), initial_workspace_id: None,
        read_only_offline: false, instance_id: field("instanceId"),
        control_api_url: field("convexUrl"), auth_issuer_url: field("siteUrl"),
        streams_sync_url: Some(field("workerUrl")), user_id: Some(field("userId")),
    }, Some(field("caCertPath").into())).unwrap();
    client.start(Box::new(Auth(field("token"))), Some(Box::new(Keychain)), None, Box::new(Listener)).unwrap();
    client.set_active(true).unwrap();
    println!("{}", json!({"result":"started"}));
    for req in lines {
        let method = req["method"].as_str().unwrap();
        let p = &req["params"];
        let result = match method {
            "today" => client.today_open_page(p["workspaceId"].as_str().unwrap().into(),
                field("userId"), p["date"].as_str().unwrap().into(), None)
                .map(|page| json!({"live":page.sync_state == MobileTodaySyncState::Live,
                    "rows":page.visible.iter().map(|r| &r.text).collect::<Vec<_>>()})),
            _ => client.runtime_call(method.into(), p.to_string()).map(|raw| serde_json::from_str(&raw).unwrap()),
        };
        match result {
            Ok(v) => println!("{}", json!({"result":v})),
            Err(e) => println!("{}", json!({"error":format!("{method}: {e:?}")})),
        }
    }
    client.stop().unwrap();
}
`
/** Builds an offline stdio host for the production iOS engine. Requires the
 * lody-mobile-uniffi dependencies in the Cargo cache and a writable target. */
export function compileMobile(root: string) {
  const rust = join(repoRoot, 'apps/cli-rs')
  writeFileSync(join(root, 'main.rs'), driver)
  copyFileSync(join(rust, 'Cargo.lock'), join(root, 'Cargo.lock'))
  writeFileSync(
    join(root, 'Cargo.toml'),
    `
[package]
name = "lody-interop-driver"
edition = "2024"
version = "0.0.0"
[[bin]]
name = "lody-interop-driver"
path = "main.rs"
[dependencies]
lody-mobile-uniffi = { path = ${JSON.stringify(join(rust, 'crates/lody-mobile-uniffi'))} }
serde_json = "1"
`
  )
  const target = process.env.CARGO_TARGET_DIR || join(rust, 'target')
  execFileSync(
    'cargo',
    ['build', '--offline', '--manifest-path', join(root, 'Cargo.toml'), '--target-dir', target],
    { cwd: rust, stdio: 'inherit', timeout: 480000 }
  )
  return join(target, 'debug/lody-interop-driver')
}

/** Starts a separate MobileLodyClient with shell auth and test KEK callbacks.
 * Calls are sequential. The sandbox owns shutdown and the device store. */
export async function mobileEngine(
  bin: string,
  sandbox: E2eeSandbox,
  info: MobileSelfhostReadyInfo
) {
  const {
    siteUrl,
    convexUrl,
    workerUrl,
    caCertPath,
    testAccount: { email, password, userId }
  } = info
  const discovery = await (await fetch(siteUrl + '/.well-known/lody-configuration')).json()
  assert.equal(discovery.authIssuerUrl, siteUrl)
  assert.equal(discovery.controlApiUrl, convexUrl)
  assert.equal(discovery.streamsSyncUrl, workerUrl)
  const signed = await (
    await fetch(siteUrl + '/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password })
    })
  ).json()
  assert.equal(signed.user.id, userId)
  assert.ok(signed.token && caCertPath)
  const proc = superviseChild(
    spawn(bin, [], {
      env: { ...sandbox.env({ SSL_CERT_FILE: caCertPath }), NO_PROXY: '127.0.0.1,localhost' },
      stdio: ['pipe', 'pipe', 'inherit']
    })
  )
  const lines = createInterface({ input: proc.child.stdout! })[Symbol.asyncIterator]()
  sandbox.own(async () => {
    proc.child.stdin!.end()
    try {
      assert.equal(
        (
          await Promise.race([
            proc.exited,
            new Promise<never>(
              (_, reject) =>
                (AbortSignal.timeout(10000).onabort = () =>
                  reject(new Error('mobile stop timeout')))
            )
          ])
        ).code,
        0
      )
    } finally {
      await proc.stop()
    }
  })
  const projects = new Set<string>()
  async function request(value: unknown) {
    proc.child.stdin!.write(JSON.stringify(value) + '\n')
    for (;;) {
      const line = await lines.next()
      assert.ok(!line.done, 'mobile engine exited')
      const reply = JSON.parse(line.value)
      if (reply.event) {
        for (const run of reply.event.payload.runs) {
          for (const row of run.rows ?? []) projects.add(JSON.parse(row).id)
        }
        continue
      }
      if (reply.error) throw new Error(reply.error)
      return reply.result
    }
  }
  assert.equal(
    await request({
      dir: join(sandbox.root, 'mobile'),
      caCertPath,
      siteUrl,
      convexUrl,
      workerUrl,
      instanceId: discovery.instanceId,
      userId,
      token: signed.token
    }),
    'started'
  )
  return {
    call: (method: string, params: unknown) => request({ method, params }),
    projects,
    pid: proc.pid!
  }
}

export async function machineProject(
  sandbox: E2eeSandbox,
  run: Awaited<ReturnType<typeof readDaemonInfo>>,
  workspaceId: string,
  machineId: string,
  acpBin: string
) {
  return journeyDeps.setupMachineProjectAndScriptedAcp({
    rig: {
      workspaceId,
      sandbox,
      acpBin,
      rng: { hex: (n: number) => randomBytes(n).toString('hex') }
    },
    run,
    machineId
  })
}

type Invoke = (method: string, ...args: unknown[]) => Promise<any>
/** Joins an encrypted-only room using the Electron main process for key access
 * via preload IPC. The caller owns close() and can sync again for live turns. */
export async function desktopRoom(ipc: Invoke, id: string, docId: string | null, worker: string) {
  const ws = id as WorkspaceId
  const { token, gatewayBaseUrl } = await ipc('e2ee.contentStreamsToken', ws)
  assert.equal(new URL(gatewayBaseUrl).origin, worker)
  const { epoch, genesisHash } = await ipc('e2ee.status', ws)
  const room = docId ? { kind: 'doc' as const, docId } : { kind: 'meta' as const }
  const streamId = docId ? getLoroStreamIdForDocId(ws, docId) : getLoroMetaStreamId(ws)
  const streamUrl = createLoroStreamUrl({ baseUrl: gatewayBaseUrl, bucketId: 'lody-ec', streamId })
  const created = await fetch(streamUrl, {
    method: 'PUT',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/octet-stream' }
  })
  assert.ok(created.ok || created.status === 409, 'PUT stream ' + created.status)
  const bind = (bytes: Uint8Array) =>
    encodeStreamsRoomAdditionalData('lody-e2ee:' + genesisHash, room, bytes)
  let decrypted = 0
  const provider: PayloadProtectionProvider = {
    maxSealOverheadBytes: 4096,
    seal: ({ context, plaintext, additionalData }) =>
      ipc('e2ee.seal', ws, {
        epoch,
        room,
        context,
        plaintext,
        additionalData: bind(additionalData(Uint8Array.of(context.kind === 'snapshot' ? 4 : 3)))
      }),
    open: async (req) => {
      const result = await ipc('e2ee.openContent', ws, {
        room,
        ...req,
        additionalData: bind(req.additionalData)
      })
      decrypted++
      return result
    }
  }
  const doc = docId ? new LoroDoc() : new Flock(randomUUID())
  const stream = new StreamsCrdt({
    streamUrl,
    auth: token,
    adapter: docId ? createLoroDocAdapter(doc) : createFlockAdapter(doc),
    e2ee: { provider, readPolicy: 'encrypted-only', writePolicy: 'encrypt' }
  })
  const joined = await stream.join()
  assert.ok(joined.ok, JSON.stringify(joined))
  return {
    doc,
    close: () => stream.close(),
    decrypted: () => decrypted,
    async sync() {
      doc.commit()
      const result = await stream.sync()
      assert.ok(result.ok, JSON.stringify(result))
    }
  }
}
export async function today(
  ipc: Invoke,
  id: string,
  user: string,
  date: string,
  text: string,
  worker: string
) {
  const room = await desktopRoom(ipc, id, getTodayDocId(user, date as TodayDate), worker)
  try {
    const node = room.doc.getTree('outline').createNode()
    node.data.setContainer('text', new LoroText()).insert(0, text)
    await room.sync()
  } finally {
    await room.close()
  }
}
export async function sendDesktop(
  ipc: Invoke,
  ws: string,
  worker: string,
  session: Awaited<ReturnType<typeof desktopRoom>>,
  sid: string,
  userId: string,
  machineId: string,
  prompt: string,
  project?: Awaited<ReturnType<typeof machineProject>>
) {
  const turnId = randomUUID()
  const inputConfig = {
    prompt,
    cliType: 'custom',
    agentType: 'scripted-acp',
    modelId: 'v2-pro',
    modeId: 'agent'
  }
  const prepared = await ipc('e2ee.prepareDispatch', ws, machineId, {
    sessionId: sid,
    userTurnId: turnId,
    userId,
    timestamp: new Date().toISOString(),
    inputConfig
  })
  assert.ok(prepared?.e2eeIntent, 'missing e2eeIntent from e2ee.prepareDispatch')
  appendSessionUserTurn(session.doc, sid, turnId, prompt, {
    userId,
    agentType: 'scripted-acp',
    modelId: 'v2-pro',
    modeId: 'agent',
    e2eeIntent: prepared.e2eeIntent
  })
  await session.sync()
  const meta = await desktopRoom(ipc, ws, null, worker)
  try {
    const key = 'session-' + sid
    if (project) {
      meta.doc.set(['e', key], true)
      for (const [field, value] of Object.entries({
        id: sid,
        machineId,
        userId,
        cliType: 'custom',
        agentType: 'scripted-acp',
        agentConfigId: project.cfgId,
        isArchived: false,
        createdAt: new Date().toISOString(),
        status: { type: 'initializing' },
        historyBackend: 'loro',
        project: {
          type: 'local',
          id: project.localProjectId,
          name: 'Interop',
          path: project.repoDir
        }
      }))
        meta.doc.set(['m', key, field], value)
    }
    meta.doc.set(['m', key, 'latestUserMsgId'], turnId)
    await meta.sync()
  } finally {
    await meta.close()
  }
}
