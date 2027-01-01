#!/usr/bin/env python3
"""Check the delivery, output, shared writer and turn settlement slices of the single Session Inbox verification skill."""
from pathlib import Path
import argparse,hashlib,json,os,re,subprocess,sys,tempfile
import check as base
PROFILES=[('BusyScan','busy-scan'),('Delivery','delivery-safety'),('Delivery','delivery-progress'),('Delivery','delivery-partition'),('OutputGate','gate-current'),('OutputGate','gate-completing'),('TurnSettlement','turn-settlement'),('TurnHandoff','turn-handoff'),('TurnRecovery','turn-recovery')]

def check_turn_mutations(java,jar,skill,out,results,module='TurnSettlement'):
 source=(skill/(module+'.tla')).read_text().replace('MODULE '+module,'MODULE Model',1)
 config=(skill/(dict(PROFILES)[module]+'.cfg')).read_text()
 variants={'TurnHandoff':[('SplitBinding','StopEffective',12),('LoseEdge','UniqueSuccessor',12),
           ('RecheckReply','StopEffective',12),('ForgetDelivery','DeliveryRetained',12),
           ('ReadLedger','FinalAnswer',12),('SignalLatest','StopEffective',12),
           ('EarlyRelease','NoEarlyRelease',12),('IndexForDrain','ExitProgress',13)],
           'TurnSettlement':[
                          ('RequireIndexForStop','StopSettles',13),
                          ('RequireIndexForRepair','DecisionSettles',13),
                          ('ReplaceOutcome','FirstOutcomeWins',12),
                          ('OverwriteTerminal','PreserveTerminal',12),
                          ('ClearNewer','PreserveSuccessor',12),
                          ('SkipRetirement','NoOrphanClaim',12),
                          ('IgnoreRetained','CorrectPointer',12),
                          ('SplitIdle','IdleOnRetire',12),
                          ('DropSteer','SteerSettled',12),
                          ('EarlyAck','EvidenceRetained',12)],
           'TurnRecovery':[('TrustStash','AckOwnsDelivery',12),('TrustOldCut','CurrentBoundary',12),
            ('SkipFlush','CompleteOutput',12),('IgnoreRejection','CompleteOutput',12),
            ('LoseTail','RestartSettles',13),('ReplaySteer','NoReplay',12),
            ('IgnoreIntent','UserWins',12),('SkipSealed','SteerOutcome',12),
            ('TrustPlan','AdmissionCurrent',12),('SkipSavedStop','UserWins',12),
            ('SkipStartCheck','UserWins',12),('LoseInheritedStop','UserWins',12),
            ('ForgetCause','UserWins',12),('DropLateInput','UserWins',12),
            ('RewriteSaved','NoReplay',12),('DropLink','FirstWriteLinked',12),
            ('KeepOrphan','AnswerLinked',12),('RetireFirst','UserWins',12),
            ('SplitRetirement','OrdinaryClosed',12)]}[module]
 for switch,prop,code in variants:
  broken=config.replace(switch+' = FALSE',switch+' = TRUE')
  if switch=='SplitBinding':
   # Require the actual second-handoff counterexample, not just a transient unbound owner.
   broken=re.sub(r'(?m)^INVARIANTS .+$','INVARIANT StopEffective',broken)
  if code==13:
   # Check the named temporal counterexample even when the mutant deadlocks.
   broken=re.sub(r'(?m)^PROPERTIES .+$','PROPERTY '+prop+'\nCHECK_DEADLOCK FALSE',broken)
  key='turn-mutant-'+switch
  result=base.run_tlc(java,jar,source,broken,out/key)
  failure='Temporal properties were violated' if code==13 else f'Invariant {prop} is violated'
  base.require(result['exit']==code and failure in result['output'],'Turn mutation missed '+prop)
  results[key]={'result':'CAUGHT','property':prop,'exit':code,'distinctStates':result['distinctStates']}

def native_recovery(root,out,required):
 # Portable model/source runs work without a pnpm checkout. A requested
 # native run must never pass on a missing runner, skipped test or empty filter.
 cli=root/'apps/cli';runner=cli/'node_modules/vitest/vitest.mjs';report=out/'native-recovery.json'
 if not runner.is_file():
  return {'result':'BLOCKED' if required else 'NOT RUN','reason':'Install workspace dependencies for native Roost witnesses'}
 extra={'orders a process continuation':5,'repairs a local ACP reply':1,
        'does not infer applied steer success':4}
 with tempfile.TemporaryDirectory() as home:
  run=subprocess.run(['node',str(runner),'run','--no-cache','--maxWorkers=1','--reporter=json',
     '--outputFile='+str(report),'tests/roost-session-backend-contract-queries-part-2.test.ts',
     'src/orchestration/inbox/inbox.test.ts','-t','|'.join(['Native turn recovery',*extra])],
     cwd=cli,env={**os.environ,'HOME':home},capture_output=True,text=True,timeout=180)
 (out/'native-recovery.log').write_text(run.stdout+run.stderr)
 if not report.exists():return {'result':'BLOCKED','reason':'Missing Vitest report'}
 tests=[t for suite in json.loads(report.read_text())['testResults'] for t in suite['assertionResults']
        if 'Native turn recovery' in t['ancestorTitles'] or t['title'].startswith(tuple(extra))]
 # Reject skipped cases and a filter that silently stopped selecting one of the paths.
 expected={'requires the last ACP batch':6,'recovers a published Steer':6,
           'retires a Steer interrupted':3,'preserves the exact chain':1,'keeps a post-Stop RPC':2,
           'continues an ordinary interrupted input':6,'retains the input link':4,
           'rejects a continuation':8,'preserves interrupted handoff intent':7,**extra}
 titles={t['title'] for t in tests}
 missing=[title for title,n in expected.items() if sum(t.startswith(title) for t in titles)<n]
 ok=run.returncode==0 and not missing and all(t['status']=='passed' for t in tests)
 return {'result':'PASS' if ok else 'FAIL','cases':len(tests),'missing':missing,'report':report.name}

def main():
 parser=argparse.ArgumentParser(description=__doc__)
 parser.add_argument('--root',type=Path,default=Path(__file__).resolve().parents[3])
 parser.add_argument('--tools',type=Path,default=base.default_tools())
 parser.add_argument('--out',type=Path)
 parser.add_argument('--native',action='store_true',help='Require the integrated CLI, browser sender and native Roost witnesses.')
 parser.add_argument('--source-only',action='store_true',help='Run real-source witnesses only; do not claim model verification.')
 parser.add_argument('--safety-only',action='store_true',help='Use TLC DFID at maximum depth 100, omit temporal properties, and report liveness as NOT RUN. Avoids TLC BFS local RMI.')
 args=parser.parse_args();root=args.root.resolve();here=Path(__file__).resolve().parent
 skill=root/'.agents/skills/verify-session-execution'
 coverage=base.checked_coverage(root,'expanded-coverage.json')
 out=args.out.resolve() if args.out else Path(tempfile.mkdtemp(prefix='lody-inbox-expanded-'))
 base.require(not out.is_relative_to(root),'Keep raw verification output outside repository')
 if args.out:out.mkdir(parents=True,exist_ok=False)
 print('Artifacts:',out,flush=True);results={};blocked=[]
 if not args.source_only:
  java,jar=base.tlc_tools()
  for module,name in PROFILES:
   if args.safety_only and name=='delivery-progress':continue
   config=(skill/(name+'.cfg')).read_text();folder=out/name;source=(skill/(module+'.tla')).read_text().replace('---- MODULE '+module+' ----','---- MODULE Model ----',1)
   if args.safety_only:
    # Explicitly omit liveness. A finite depth limit alone is not a proof: require
    # TLC's completion message, or a concrete invariant/deadlock counterexample.
    config='\n'.join(line for line in config.splitlines() if not line.startswith(('PROPERTY ','PROPERTIES ','CHECK_DEADLOCK '))).replace('SPECIFICATION FairSpec','SPECIFICATION Spec')+'\n'
    folder.mkdir();(folder/'Model.tla').write_text(source);(folder/'Model.cfg').write_text(config)
    run=subprocess.run([java,'-Xmx512m','-XX:+UseParallelGC','-cp',str(jar),'tlc2.TLC','-dfid','100','-workers','1','-fp','0','-config','Model.cfg','Model.tla'],cwd=folder,capture_output=True,text=True,timeout=60)
    output=run.stdout+run.stderr;(folder/'tlc.out').write_text(output)
    counts=re.findall(r'(\d+) states generated, (\d+) distinct states found',output)
    result={'exit':run.returncode,'distinctStates':int(counts[-1][1]) if counts else None,'output':output}
    if run.returncode==0 and 'Model checking completed. No error has been found.' not in output:result['exit']=255
   else:result=base.run_tlc(java,jar,source,config,folder)
   code=result['exit'];violations=re.findall(r'Error: (Invariant [^\n]+|Deadlock reached\.|Temporal properties were violated\.)',result['output'])
   status='PASS' if code==0 else 'FAIL' if code in (11,12,13) and violations else 'BLOCKED'
   results[name]={'result':status,'distinctStates':result['distinctStates'],'exit':code,'violations':violations,'toolFailure':result['output'][-1600:] if status=='BLOCKED' else None,'temporalRequested':not args.safety_only and ('PROPERTY ' in config or 'PROPERTIES ' in config),'temporalChecked':not args.safety_only and code in (0,13) and status!='BLOCKED' and ('PROPERTY ' in config or 'PROPERTIES ' in config)}
   if status=='BLOCKED':blocked.append(name)
   print(name,{k:results[name][k] for k in ('result','distinctStates','exit','temporalChecked')},flush=True)
 if not args.source_only and not args.safety_only:
  for module,name,violation in [
   ('Delivery','delivery-legacy-negative-ack','NoFailedReplay'),
   ('OutputGate','gate-legacy','NoDeadlock'),
   ('OutputGate','gate-late-write-mutant','NoLateWrites'),
   ('OutputGate','gate-timeout-abort-mutant','LiveCallbackKeepsMetadata'),
   ('BusyScan','busy-scan-mutant','NativeBusyWaitBound')]:
   exit_code=11 if violation=='NoDeadlock' else 12
   expected='Deadlock reached.' if exit_code==11 else f'Invariant {violation} is violated'
   source=(skill/(module+'.tla')).read_text().replace('---- MODULE '+module+' ----','---- MODULE Model ----',1)
   result=base.run_tlc(java,jar,source,(skill/(name+'.cfg')).read_text(),out/name)
   base.require(result['exit']==exit_code and expected in result['output'],'Broken model behavior was not caught: '+name)
   results[name]={'result':'CAUGHT','exit':result['exit'],'distinctStates':result['distinctStates']}
  for module,name in PROFILES:
   if module.startswith('Turn'):check_turn_mutations(java,jar,skill,out,results,module)
 for file in ('sync-replay.mjs','decision-replay.mjs','turn-replay.mjs'):
  variant='current'
  run=subprocess.run(['node',str(here/file),str(root),str(args.tools),variant],capture_output=True,text=True,timeout=60)
  key=file.removesuffix('.mjs')+'-'+variant;(out/(key+'.out')).write_text(run.stdout+run.stderr)
  if run.returncode not in (0,1) or not run.stdout.strip().startswith('{'):
   results[key]={'result':'BLOCKED'};blocked.append(key);continue
  data=json.loads(run.stdout);results[key]=data
  if file=='sync-replay.mjs':
   base.require(data['sqliteTimelines']['result']=='PASS' and data['sqliteTimelines']['timelines']==336,'SQL timeline regression')
  elif file=='decision-replay.mjs':
   base.require(data['cancelDecisions']=={'result':'PASS','cases':140} and data['payloadArrivalOrders']=={'result':'PASS','cases':30},'Delivery decision regression')
  else:
   base.require(data['turnSettlement']=={'result':'PASS','cases':108},'Missing turn settlement schedules')
   base.require(data['handoffs']=={'result':'PASS','cases':5},'Missing handoff Stop or restart witnesses')
  if run.returncode: results[key]['result']='FAIL'
  print(key,'FAIL' if run.returncode else 'PASS',flush=True)
 mutations=[]
 for file,variant,property_name in [
  ('decision-replay.mjs','unsafe-cancel','CancelRequestIdentity'),
  ('decision-replay.mjs','unsafe-ack','CancelAcknowledgement'),
  ('decision-replay.mjs','unsafe-negative-ack','NoFailedReplay'),
  ('turn-replay.mjs','index-stop','ProjectionIndependent'),
  ('turn-replay.mjs','index-repair','ProjectionIndependent'),
  ('turn-replay.mjs','drop-busy','RetryBusyLease'),
  ('turn-replay.mjs','replace-outcome','FirstOutcomeWins'),
  ('turn-replay.mjs','overwrite-terminal','PreserveTerminal'),
  ('turn-replay.mjs','recheck-reply','VisibleStop'),
  ('turn-replay.mjs','lose-interrupt','VisibleStop'),
  ('turn-replay.mjs','no-binding','DurableTransfer'),
  ('turn-replay.mjs','no-edge','DurableTransfer'),
  ('turn-replay.mjs','lose-tail','InterruptedHandoff'),
  ('turn-replay.mjs','ack-failure','EvidenceRetained'),
  ('turn-replay.mjs','ack-absent-reply','MissingReply'),
  ('turn-replay.mjs','ignore-retained','PointerFollowsPrimary'),
  ('turn-replay.mjs','clear-successor','PreserveSuccessor')]:
  mutation=subprocess.run(['node',str(here/file),str(root),str(args.tools),variant],capture_output=True,text=True,timeout=60)
  (out/(variant+'.out')).write_text(mutation.stdout+mutation.stderr)
  base.require(mutation.returncode==1 and 'AssertionError' in mutation.stderr and property_name+':' in mutation.stderr,'Source mutation did not fail behaviorally: '+variant)
  mutations.append({'variant':variant,'property':property_name,'result':'CAUGHT'})
 for variant,property_name,assertion in [('unsafe-gate','DisposeUnblocks/DeadlineUnblocks',None),('unsafe-late-write','NoLateWrites','NoLateWrites:'),('unsafe-timeout-abort','LiveCallbackKeepsMetadata','TimeoutMetadata:')]:
  mutation=subprocess.run(['node',str(here/'sync-replay.mjs'),str(root),str(args.tools),variant],capture_output=True,text=True,timeout=60)
  (out/(variant+'.out')).write_text(mutation.stdout+mutation.stderr)
  caught=('AssertionError' in mutation.stderr and assertion in mutation.stderr) if assertion else json.loads(mutation.stdout)['outputGate']['result']=='FAIL'
  base.require(mutation.returncode==1 and caught,'Source mutation did not fail behaviorally: '+variant)
  mutations.append({'variant':variant,'property':property_name,'result':'CAUGHT'})
 results['sourceMutations']=mutations
 native=results['native-recovery']=native_recovery(root,out,args.native)
 if native['result']=='BLOCKED':blocked.append('native-recovery')
 print('native-recovery',native,flush=True)
 failures=[]
 if results.get('sync-replay-current',{}).get('outputGate',{}).get('result')=='FAIL':failures.append('OUTPUT_GATE_DISPOSE_DOES_NOT_RELEASE')
 if results.get('decision-replay-current',{}).get('negativeAck',{}).get('result')=='FAIL':failures.append('MISSING_HISTORY_ACK_REPLACED')
 any_fail=bool(failures) or any(isinstance(r,dict) and r.get('result')=='FAIL' for r in results.values())
 summary={'sourceCommit':coverage['syncCommit'],'system':coverage['system'],'result':'FAIL' if any_fail else 'BLOCKED' if blocked else 'PASS','proofScope':'source-only' if args.source_only else 'safety-only; temporal properties NOT RUN' if args.safety_only else 'finite safety and weak-fairness temporal profiles','blocked':blocked,'findings':failures,'profiles':results,'limits':coverage['limits']}
 (out/'summary.json').write_text(json.dumps(summary,indent=2)+'\n');print('Result:',summary['result'],flush=True)
 return 2 if blocked else 1 if any_fail else 0
if __name__=='__main__':
 try:sys.exit(main())
 except (OSError,ValueError,RuntimeError,KeyError,subprocess.SubprocessError) as error:
  print('Expanded verification could not complete:',str(error),file=sys.stderr);sys.exit(2)
