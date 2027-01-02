import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { replayTools } from './replay-tools.mjs';
import {pathToFileURL} from 'node:url';
const root=path.resolve(process.argv[2]);const tools=path.resolve(process.argv[3]??'/tmp/lody-inbox-verification-tools');
const { build, select } = replayTools(root, tools);
const variant = process.argv[4] ?? 'current';
let logic = await select('apps/cli/src/session/session-dispatch-logic.ts', [
  'findLastHistoryEntry', 'isActivationAwaitingHistory', 'getImportedAcpSourceAcpSessionId',
  'isImportedAcpReplayUserTurn', 'resolveSessionCancelAction', 'findNextDispatchableUserTurn',
]);
if (variant === 'unsafe-cancel') {
  const guard = 'getSessionCancelRequestMarker(cancelRequest.id) !== lastCanceledTurn';
  assert.equal(logic.split(guard).length, 2);
  logic = logic.replace(guard, 'false');
}
let watcher = await select('apps/cli/src/session/session-dispatch-watcher.ts',
  ['markMissingUserTurnRecovery', 'peekStashedRpcTurn'], 'SessionDispatchWatcher');
if (variant === 'unsafe-negative-ack') {
  const start = watcher.indexOf('recoveryPatch.missingHistoryUserMsgIds = {');
  const end = watcher.indexOf('      };', start);
  assert.ok(start >= 0 && end > start);
  watcher = watcher.slice(0, start) + watcher.slice(end + '      };'.length);
}
const contents = [
  await select('packages/shared/src/schema.ts', [
    'resolveSessionHistoryStatus', 'isSessionHistoryStatusAwaitingStart', 'EMPTY_FENCE', 'getImportFence', 'isMissingHistoryUserTurn',
    'hasOwnedInputMarker', 'getPendingUserTurnActivationId', 'hasPendingUserTurnActivation',
  ]),
  await select('packages/shared/src/loro-streams-routing.ts', ['SESSION_DOC_PREFIX', 'getSessionRoomId']),
  await select('packages/shared/src/project.ts', ['getLocalProjectHistoryProviderKey']),
  "import {getSessionCancelRequestMarker, isSessionCancelRequestMarker} from './packages/shared/src/session-cancel-request.ts';",
  "import {isLoroRepoDocDeleted} from './packages/shared/src/repo-doc-meta.ts';",
  "import {SessionStatusFactory} from './packages/shared/src/session-status-machine.ts';",
  "import {formatErrorMessage} from './apps/cli/src/utils/format-error.ts';",
  logic,
  'export class RecoverySubject { constructor(deps){this.deps=deps;this.watchedSessions=new Map();this.rpcTurnStash=new Map();this.turnSourceHints=new Map();}',
  watcher, '}',
  'export class LocalDispatchSubject {',
  await select('apps/cli/src/lib/message-handler.ts', ['readLocalDispatchInput'], 'MessageHandler'),
  '}',
].join('\n');
const scratch=await fs.mkdtemp(path.join(os.tmpdir(),'lody-inbox-decisions-'));const outfile=path.join(scratch,'subject.mjs');
await build({stdin:{contents,resolveDir:root,loader:'ts'},outfile,bundle:true,format:'esm',platform:'node',packages:'external',logLevel:'silent'});
const m=await import(pathToFileURL(outfile).href);
const meta={id:'s',machineId:'machine',status:{type:'idle'}};
// Both replicas may deliver the metadata marker and control request in either
// order. Mismatched request identities must not cancel the currently running turn.
let cancelCases=0;
for(const marker of [undefined,'cancel-request:c1','cancel-request:c2','legacy-turn'])
 for(const request of [undefined,{id:'c1',turnId:'A'},{id:'c2',turnId:'B',pauseInbox:false}])
  for(const seen of [undefined,marker]){
   const action=m.resolveSessionCancelAction({...meta,lastCanceledTurn:marker},seen,'machine',request);
   const matching=marker&&marker!==seen&&(marker==='legacy-turn'||marker===`cancel-request:${request?.id}`);
   assert.equal(action.type,matching?'cancel':'noop','CancelRequestIdentity: mismatched control payload must not cancel');
   if (action.type === 'cancel') {
     assert.equal(action.turnId, marker === 'legacy-turn' ? marker : request.turnId);
     assert.equal(action.policy, marker !== 'legacy-turn' && request.pauseInbox === false ? 'interrupt' : 'stop');
   }
   cancelCases++;
  }
// Three independent documents/channels: metadata, user payload, receipt. We
// check only pure dispatch eligibility here, not the external signer/lease gate.
let payloadOrders=0;
function* permutations(items){if(!items.length){yield [];return;}for(const item of items)for(const tail of permutations(items.filter(x=>x!==item)))yield[item,...tail];}
for(const status of ['prepared','pending','handled','canceled','delivery_unknown'])
 for(const order of permutations(['activation','payload','receipt'])){
  let current={...meta},history=[];
  for(const event of order){
   if(event==='activation')current.latestUserMsgId='A';
   if(event==='payload')history=[{id:'A',role:'user',status,items:[]}];
   const candidate=m.findNextDispatchableUserTurn(history,current);
   // Only the candidate is observed. Receipt arrival alone must not alter it.
   const eligible = history.length > 0 &&
     (status === 'pending' || (status === 'prepared' && current.latestUserMsgId === 'A'));
   assert.equal(candidate?.id, eligible ? 'A' : undefined, 'Candidate eligibility: ' + status + ' after ' + event);
  }
  payloadOrders++;
 }
// Replay both missing-history timeout writes through the actual recovery
// method, using synthetic workspace/document ports. No handwritten recovery
// transition or dispatch predicate is used.
let stored={...meta,latestUserMsgId:'A'};const failed=[];
const subject=new m.RecoverySubject({machineId:'machine',logger:{debug(){},warn(){},info(){}},workspaceDocument:{repo:{getDocMeta:async()=>({meta:{...stored}}),upsertDocMeta:async(_id,patch)=>{stored={...stored,...patch};}},cleanSessionDoc:async()=>{}},executionService:{acknowledgeSteerTurn:async()=>{}},recordChatFailure:async()=>{failed.push(stored.lastMissingHistoryUserMsgId);}});
await subject.markMissingUserTurnRecovery('s',{},stored);
assert.equal(stored.lastMissingHistoryUserMsgId,'A');
const late={id:'A',role:'user',status:'pending',items:[]};
assert.equal(m.findNextDispatchableUserTurn([late],stored),null);
stored={...stored,latestUserMsgId:'B'};
await subject.markMissingUserTurnRecovery('s',{},stored);
assert.deepEqual(failed,['A','B']);assert.equal(stored.lastMissingHistoryUserMsgId,'B');
const revived=m.findNextDispatchableUserTurn([late],stored);
subject.rpcTurnStash.set('s',new Map([['A',{entry:late,expiresAtMs:Number.POSITIVE_INFINITY}]]));
const revivedRpc=subject.peekStashedRpcTurn('s',stored,[],{});
assert.equal(revived,null,'NoFailedReplay: late history must remain retired');
assert.equal(revivedRpc,null,'NoFailedReplay: late RPC must remain retired');
stored={...stored,lastMissingHistoryUserMsgId:undefined,latestUserMsgId:'fresh'};
assert.equal(m.findNextDispatchableUserTurn([late],stored),null,'NoFailedReplay: clearing a legacy scalar must not clear per-ID acknowledgement');
assert.equal(m.getPendingUserTurnActivationId({...stored,latestUserMsgId:'A'}),undefined);
const fresh={...late,id:'fresh'};assert.equal(m.findNextDispatchableUserTurn([late,fresh],stored)?.id,'fresh');
// A fresh payload in the RPC stash remains eligible unless a revision owns it.
const offers = new Map([['fresh', { entry: fresh, expiresAtMs: Number.POSITIVE_INFINITY }]]);
subject.rpcTurnStash.set('s', offers);
assert.equal(subject.peekStashedRpcTurn('s', stored, [], {})?.id, 'fresh');
assert.equal(subject.peekStashedRpcTurn('s', stored, [], { hasOwnedInput: id => id === 'fresh' }), null);
assert.equal(subject.peekStashedRpcTurn('s', stored, [], {}), null, 'A retired offer must stay retired');

const prepared = { ...fresh, status: 'prepared' };
assert.equal(m.findNextDispatchableUserTurn([prepared], { ...stored, latestUserMsgId: 'other' }), null);
assert.equal(m.findNextDispatchableUserTurn([prepared], { ...stored, processingOwnedInputId: 'fresh' }), null);
const imported = { ...stored, importFence: { workspaceId: 'here', turnIds: ['fresh'] } };
assert.equal(m.findNextDispatchableUserTurn([fresh], imported, 'here'), null);
assert.equal(m.findNextDispatchableUserTurn([fresh], imported, 'elsewhere')?.id, 'fresh');
// A requireHistory notification supplies an ID only. Exercise the real
// MessageHandler lookup through its last await and the live ownership fence.
const local = new m.LocalDispatchSubject();
const localTurn = { ...fresh, timestamp: 42, inputConfig: { prompt: 'fixture' } };
let historyTurn, receipt, owned = false;
const doc = {
  getDocState: async () => ({ humanInputReceipts: { fresh: receipt } }),
  hasOwnedInput: id => owned && id === 'fresh',
};
local.userId = 'user';
local.machineId = 'machine';
local.workspaceDocument = {
  getAliveDocMeta: async () => meta,
  getOrCreateSessionDoc: async () => doc,
  recoverPersistedUserTurn: async (_doc, id) => id === 'fresh' ? historyTurn : undefined,
};
const recover = () => local.readLocalDispatchInput('s', 'fresh');
assert.equal(await recover(), undefined);
historyTurn = localTurn;
assert.equal(await recover(), undefined);
receipt = { userId: 'other' };
assert.equal(await recover(), undefined);
receipt = { userId: 'user' };
for (const status of ['pending', 'seen']) {
  historyTurn = { ...localTurn, status };
  assert.deepEqual(await recover(), {
    userId: 'user', timestamp: 42, inputOrigin: 'human', inputConfig: localTurn.inputConfig,
  });
}
historyTurn = { ...localTurn, status: 'prepared' };
assert.equal(await recover(), undefined);
historyTurn = { ...localTurn, queueRevisionId: 'revision' };
assert.equal(await recover(), undefined);
historyTurn = localTurn;
owned = true;
assert.equal(await recover(), undefined, 'A host-owned revision must not enter ordinary dispatch');

const staleSnapshot={...stored,latestUserMsgId:'old-wait'};
stored={...stored,latestUserMsgId:'new-arrival'};
const beforeFailureCount=failed.length;
await subject.markMissingUserTurnRecovery('s',{},staleSnapshot);
assert.equal(failed.length,beforeFailureCount,'Stale timeout must not accuse a newer activation');
assert.equal(stored.missingHistoryUserMsgIds?.['new-arrival'],undefined);
const result={localHistoryOffer:{result:'PASS',boundary:'ID-only lookup before RPC submission'},cancelDecisions:{result:'PASS',cases:cancelCases},payloadArrivalOrders:{result:'PASS',cases:payloadOrders},negativeAck:{result:revived?'FAIL':'PASS',property:'NoFailedReplay',boundary:'actual recovery and candidate selection; fresh-ID continuation and legacy-marker removal',failedInputs:failed,lateCandidate:revived?.id??null,lateRpcCandidate:revivedRpc?.id??null,executionProven:false},limits:'Named production declarations and methods are compiled with actual helper bodies. Synthetic workspace and session ports replace document I/O. Full watcher lifecycle, authorization, durable Inbox acceptance, actual Agent execution and UI are not executed. This checks recovery/selection and later fresh input, not full Agent execution or device acceptance.'};
console.log(JSON.stringify(result,null,2));process.exitCode=revived?1:0;
