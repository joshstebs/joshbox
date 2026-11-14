// Fixed-target instance controls. Only server env may choose an account, VM, or instance ID.
export type ManagedProvider='gcp'|'vast';
export type InstanceAction='start'|'stop';

export function managedProvider(value:unknown):ManagedProvider{
  if(value==='gcp'||value==='vast')return value;
  throw new RangeError('Select Google Cloud or Vast.ai.');
}
export function instanceAction(value:unknown):InstanceAction{
  if(value==='start'||value==='stop')return value;
  throw new RangeError('Only start and stop are supported.');
}
export function gcpInstanceUrl(project:string,zone:string,name:string):string{
  if(!/^[a-z][a-z0-9-]{3,61}[a-z0-9]$/.test(project)||!/^[a-z]+-[a-z]+[0-9]-[a-z]$/.test(zone)||!/^[a-z]([-a-z0-9]*[a-z0-9])?$/.test(name))throw new RangeError('GCP instance configuration is invalid.');
  return 'https://compute.googleapis.com/compute/v1/projects/'+project+'/zones/'+zone+'/instances/'+name;
}
export function vastInstanceUrl(id:string):string{
  if(!/^[1-9][0-9]{0,15}$/.test(id))throw new RangeError('Vast instance ID is invalid.');
  return 'https://cloud.vast.ai/api/v0/instances/'+id+'/';
}
export function actionAllowed(provider:ManagedProvider,action:InstanceAction,status:string):boolean{
  const s=status.toLowerCase();
  return provider==='gcp'
    ? action==='start'?s==='terminated':s==='running'
    : action==='start'?s==='stopped':s==='running';
}
export function isActiveJobStatus(status:string):boolean{
  return ['submitting','queued','running','archiving','saving','uncertain'].includes(status);
}

/** Runtime accounting for an instance that is (or was) billable. */
export function runtimeState(startedAt:string|null|undefined,now:number,maxRuntimeMinutes:number){
  const start=startedAt?Date.parse(startedAt):NaN;
  if(!Number.isFinite(start)||!(maxRuntimeMinutes>0))return {startedAt:null,autoStopAt:null,overdue:false,elapsedMinutes:0};
  const autoStopAt=start+maxRuntimeMinutes*60_000;
  return {
    startedAt:new Date(start).toISOString(),
    autoStopAt:new Date(autoStopAt).toISOString(),
    overdue:now>autoStopAt,
    elapsedMinutes:Math.max(0,Math.round((now-start)/60_000)),
  };
}

/** Money spent since the instance started, at the provider's hourly rate. */
export function estimatedCostUsd(startedAt:string|null|undefined,now:number,hourlyUsd:number):number{
  const start=startedAt?Date.parse(startedAt):NaN;
  if(!Number.isFinite(start)||!Number.isFinite(hourlyUsd)||hourlyUsd<0)return 0;
  // The epsilon keeps binary-float artefacts from rounding 0.575 down to 0.57.
  return Math.round(((now-start)/3_600_000)*hourlyUsd*100+1e-9)/100;
}

/** Accept a recurring Compute Engine stop policy within the Studio budget. */
export function gcpRuntimeGuard(instance:Record<string,unknown>, maxMinutes:number){
  const scheduling=instance.scheduling as {instanceTerminationAction?:unknown;maxRunDuration?:{seconds?:unknown;nanos?:unknown}}|undefined;
  const raw=scheduling?.maxRunDuration?.seconds;
  const seconds=typeof raw==='number'||(typeof raw==='string'&&/^\d+$/.test(raw))?Number(raw):NaN;
  const nanos=scheduling?.maxRunDuration?.nanos??0;
  const configured=scheduling?.instanceTerminationAction==='STOP'&&Number.isSafeInteger(seconds)&&seconds>=30&&
    typeof nanos==='number'&&Number.isInteger(nanos)&&nanos>=0&&nanos<1e9&&seconds+nanos/1e9<=maxMinutes*60;
  const resource=instance.resourceStatus as {terminationTimestamp?:unknown}|undefined;
  const rawDeadline=resource?.terminationTimestamp;
  const deadline=typeof rawDeadline==='string'?Date.parse(rawDeadline):NaN;
  return {configured,deadline:instance.status==='RUNNING'&&Number.isFinite(deadline)?new Date(deadline).toISOString():null};
}
