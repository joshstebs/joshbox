import test from 'node:test';
import assert from 'node:assert/strict';
import {managedProvider,instanceAction,gcpInstanceUrl,vastInstanceUrl,actionAllowed,gcpRuntimeGuard,isActiveJobStatus,runtimeState,estimatedCostUsd} from '../lib/instance-controls.mts';

test('only preconfigured provider types and start/stop actions are accepted',()=>{
  assert.equal(managedProvider('gcp'),'gcp');
  assert.equal(managedProvider('vast'),'vast');
  assert.equal(instanceAction('start'),'start');
  assert.equal(instanceAction('stop'),'stop');
  for(const value of ['default','aws','https://evil.example',{},null])assert.throws(()=>managedProvider(value),RangeError);
  for(const value of ['destroy','reboot','create',null])assert.throws(()=>instanceAction(value),RangeError);
});
test('fixed cloud targets cannot be replaced with arbitrary URLs',()=>{
  assert.equal(gcpInstanceUrl('project-1234','us-central1-c','joshbox-gcp'),'https://compute.googleapis.com/compute/v1/projects/project-1234/zones/us-central1-c/instances/joshbox-gcp');
  assert.equal(vastInstanceUrl('123456'),'https://cloud.vast.ai/api/v0/instances/123456/');
  assert.throws(()=>gcpInstanceUrl('evil/path','us-central1-c','vm'));
  assert.throws(()=>vastInstanceUrl('123/path'));
});
test('transitional states fail closed; active jobs block stop',()=>{
  assert.equal(actionAllowed('gcp','start','TERMINATED'),true);
  assert.equal(actionAllowed('gcp','stop','RUNNING'),true);
  assert.equal(actionAllowed('gcp','stop','STOPPING'),false);
  assert.equal(actionAllowed('vast','start','stopped'),true);
  assert.equal(actionAllowed('vast','stop','running'),true);
  assert.equal(actionAllowed('vast','start','scheduling'),false);
  assert.equal(actionAllowed('vast','stop','offline'),false);
  for(const status of ['submitting','queued','running','archiving','saving','uncertain'])assert.equal(isActiveJobStatus(status),true);
  assert.equal(isActiveJobStatus('complete'),false);
  assert.equal(isActiveJobStatus('failed'),false);
});
test('maximum runtime produces an auto-stop deadline and overdue flag',()=>{
  const start='2026-11-09T20:00:00.000Z';
  const at=(minutes)=>Date.parse(start)+minutes*60_000;
  const early=runtimeState(start,at(30),90);
  assert.equal(early.overdue,false);
  assert.equal(early.elapsedMinutes,30);
  assert.equal(early.autoStopAt,'2026-11-09T21:30:00.000Z');
  const late=runtimeState(start,at(91),90);
  assert.equal(late.overdue,true);
  // A missing or invalid timestamp must not invent a deadline.
  for(const value of [null,undefined,'not-a-date','']){
    const state=runtimeState(value,at(10),90);
    assert.equal(state.overdue,false);
    assert.equal(state.autoStopAt,null);
  }
});
test('cost estimate follows elapsed time at the hourly rate',()=>{
  const start='2026-11-09T20:00:00.000Z';
  const at=(minutes)=>Date.parse(start)+minutes*60_000;
  assert.equal(estimatedCostUsd(start,at(60),1.15),1.15);
  assert.equal(estimatedCostUsd(start,at(30),1.15),0.58);
  assert.equal(estimatedCostUsd(start,at(30),0),0);
  assert.equal(estimatedCostUsd(null,at(30),1.15),0);
});

test('GCP Studio start requires a recurring STOP policy within its runtime budget',()=>{
  const schedule={instanceTerminationAction:'STOP',maxRunDuration:{seconds:'5400'}};
  assert.deepEqual(gcpRuntimeGuard({status:'TERMINATED',scheduling:schedule},90),{configured:true,deadline:null});
  for(const scheduling of [undefined,{...schedule,instanceTerminationAction:'DELETE'},
    // A one-shot absolute deadline without a recurring max-run-duration is not a cap.
    {instanceTerminationAction:'STOP',terminationTime:'2026-11-14T08:00:00Z'},
    {...schedule,maxRunDuration:{seconds:'5400',nanos:1}},
    {...schedule,maxRunDuration:{seconds:'NaN'}}]){
    assert.equal(gcpRuntimeGuard({status:'TERMINATED',scheduling},90).configured,false);
  }
  const result=gcpRuntimeGuard({status:'RUNNING',scheduling:schedule,resourceStatus:{terminationTimestamp:'2026-11-14T08:00:00Z'}},90);
  assert.equal(result.deadline,'2026-11-14T08:00:00.000Z');
});
