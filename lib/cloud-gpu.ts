import {decimal} from './gpu-quotes.mts';
import {bindings,ApiError} from './server';
import {gcpInstanceUrl,vastInstanceUrl,actionAllowed,gcpRuntimeGuard,runtimeState,estimatedCostUsd,type ManagedProvider,type InstanceAction} from './instance-controls.mts';
import {wifConfig,wifStsBody,requestOidcToken,type WifConfig} from './wif.mts';

type GpuStatus={
  provider:ManagedProvider;configured:boolean;name:string;status:string;hourlyUsd:number|null;
  zone?:string;machineType?:string;message?:string;
  diskUsd?:number|null;diskSize?:number|null;uploadUsd?:number|null;downloadUsd?:number|null;
  startedAt?:string|null;autoStopAt?:string|null;maxRuntimeMinutes?:number;elapsedMinutes?:number;
  runtimeGuard?:ReturnType<typeof gcpRuntimeGuard>;startBlockedReason?:string;
  estimatedHourlyUsd?:number|null;estimatedCostUsd?:number;canStart?:boolean;canStop?:boolean;
};

function runtimeLimits(){
  const maxRuntimeMinutes=Number(process.env.GCP_MAX_RUNTIME_MINUTES||'90');
  const hourly=Number(process.env.GCP_HOURLY_USD||'1.15');
  return {
    maxRuntimeMinutes:Number.isFinite(maxRuntimeMinutes)&&maxRuntimeMinutes>0?maxRuntimeMinutes:90,
    hourly:Number.isFinite(hourly)&&hourly>=0?hourly:1.15,
  };
}
const b64url=(bytes:Uint8Array)=>btoa(String.fromCharCode(...bytes)).replace(/=/g,'').replaceAll('+','-').replaceAll('/','_');
function gcpEnv(){
  const env=bindings();
  if(!env.GCP_INSTANCE_PROJECT||!env.GCP_INSTANCE_ZONE||!env.GCP_INSTANCE_NAME)return null;
  return {project:env.GCP_INSTANCE_PROJECT,zone:env.GCP_INSTANCE_ZONE,name:env.GCP_INSTANCE_NAME,json:env.GCP_SERVICE_ACCOUNT_JSON||null};
}

type OidcRequest={headers:{get(name:string):string|null}};
function wifFromRequest(request?:OidcRequest|null){
  const env=bindings();
  return wifConfig({
    GCP_WIF_PROVIDER:env.GCP_WIF_PROVIDER,
    GCP_WIF_SERVICE_ACCOUNT:env.GCP_WIF_SERVICE_ACCOUNT,
    VERCEL_OIDC_TOKEN:requestOidcToken(request,env.VERCEL_OIDC_TOKEN),
  });
}
function hasGcpAuth(request?:OidcRequest|null){
  const env=bindings();
  return !!env.GCP_SERVICE_ACCOUNT_JSON||!!wifFromRequest(request);
}

async function federatedToken(wif:NonNullable<WifConfig>):Promise<string>{
  let sts:Response;
  try{
    sts=await fetch('https://sts.googleapis.com/v1/token',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(wifStsBody(wif)),signal:AbortSignal.timeout(15000)});
  }catch{throw new ApiError('Google Cloud token exchange did not respond.',502);}
  const federated=await sts.json().catch(()=>({})) as {access_token?:string};
  if(!sts.ok||!federated.access_token)throw new ApiError('Google Cloud rejected the Vercel identity. Check the workload identity provider audience.',502,sts.status);
  let generated:Response;
  try{
    generated=await fetch('https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/'+wif.account+':generateAccessToken',{
      method:'POST',headers:{Authorization:'Bearer '+federated.access_token,'Content-Type':'application/json'},
      body:JSON.stringify({scope:['https://www.googleapis.com/auth/compute'],lifetime:'900s'}),signal:AbortSignal.timeout(15000),
    });
  }catch{throw new ApiError('Google Cloud credential service did not respond.',502);}
  const result=await generated.json().catch(()=>({})) as {accessToken?:string};
  if(!generated.ok||!result.accessToken)throw new ApiError('Google Cloud refused the instance-control service account. Check its Workload Identity binding.',502,generated.status);
  return result.accessToken;
}
function vastEnv(){
  const env=bindings();
  if(!env.VAST_API_KEY||!env.VAST_INSTANCE_ID)return null;
  return {key:env.VAST_API_KEY,id:env.VAST_INSTANCE_ID};
}
export function gpuConfigured(provider:ManagedProvider,request?:OidcRequest|null){return provider==='gcp'?!!gcpEnv()&&hasGcpAuth(request):!!vastEnv();}
async function gcpToken(json:string|null,request?:OidcRequest|null):Promise<string>{
  if(!json){
    const wif=wifFromRequest(request);
    if(!wif)throw new ApiError('Google Cloud instance control needs a service account key or Vercel OIDC federation.',503);
    return federatedToken(wif);
  }
  let account:{client_email?:string;private_key?:string;type?:string;project_id?:string};
  try{account=JSON.parse(json);}catch{throw new ApiError('Google Cloud service account secret is invalid.',503);}
  if(account.type!=='service_account'||!account.client_email||!account.private_key)throw new ApiError('Google Cloud needs a service account credential.',503);
  const configured=gcpEnv();
  // A pasted key for the wrong project would silently target another account's
  // billable VM. Refuse before signing anything.
  if(account.project_id&&configured&&account.project_id!==configured.project)throw new ApiError('This service account belongs to a different Google Cloud project than the configured instance.',503);
  const now=Math.floor(Date.now()/1000),enc=new TextEncoder();
  const header=b64url(enc.encode(JSON.stringify({alg:'RS256',typ:'JWT'})));
  const payload=b64url(enc.encode(JSON.stringify({iss:account.client_email,scope:'https://www.googleapis.com/auth/compute',aud:'https://oauth2.googleapis.com/token',iat:now,exp:now+900})));
  const raw=account.private_key.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g,'');
  let bytes:Uint8Array;
  try{bytes=Uint8Array.from(Array.from(atob(raw),ch=>ch.charCodeAt(0)));}catch{throw new ApiError('Google Cloud signing key is invalid.',503);}
  try{
    const privateKeyBytes=new ArrayBuffer(bytes.byteLength);new Uint8Array(privateKeyBytes).set(bytes);
    const key=await crypto.subtle.importKey('pkcs8',privateKeyBytes,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['sign']);
    const signature=new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5',key,enc.encode(header+'.'+payload)));
    const assertion=header+'.'+payload+'.'+b64url(signature);
    const response=await fetch('https://oauth2.googleapis.com/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion}),redirect:'manual',signal:AbortSignal.timeout(15000)});
    if(!response.ok)throw new Error('Google Cloud OAuth refused the service account.');
    const result=await response.json() as {access_token?:string};
    if(!result.access_token)throw new Error('Google Cloud returned no access token.');
    return result.access_token;
  }catch(e){
    if(e instanceof ApiError)throw e;
    throw new ApiError('Google Cloud authorization failed. Check the service account permissions.',502);
  }
}
async function checkedJson(response:Response,provider:ManagedProvider):Promise<Record<string,unknown>>{
  if(!response.ok){
    const hint=response.status===403?'The service account lacks instance permissions.':response.status===401?'The service account credential was rejected.':response.status===404?'The configured instance or zone was not found.':'Check VM state and credentials.';
    const label=provider==='vast'?'Vast.ai API':'Google Cloud API';
    throw new ApiError(`${label} returned HTTP ${response.status}. ${hint}`,502,response.status);
  }
  try{return await response.json() as Record<string,unknown>;}catch{throw new ApiError('Provider returned an unreadable response.',502);}
}
// A provider timeout must read as a timeout, not as a JoshBox crash.
async function providerFetch(url:string,init:RequestInit,provider:ManagedProvider):Promise<Response>{
  try{return await fetch(url,{...init,redirect:'manual',signal:AbortSignal.timeout(15000)});}
  catch(e){
    const timeout=e instanceof Error&&(e.name==='TimeoutError'||e.name==='AbortError');
    const label=provider==='vast'?'Vast.ai':'Google Cloud';
    throw new ApiError(`${label} did not respond in time. Try again in a moment.`,timeout?504:502);
  }
}
export async function gcpReadContext(request: OidcRequest) {
  const config = gcpEnv();
  if (!config || !hasGcpAuth(request)) return null;
  gcpInstanceUrl(config.project, config.zone, config.name);
  const token = await gcpToken(config.json, request);
  const base = 'https://compute.googleapis.com/compute/v1/projects/' + config.project;
  return {
    zone: config.zone,
    name: config.name,
    target: config.project + '/' + config.zone + '/' + config.name,
    async read<T>(path: string): Promise<T> {
      const response = await fetch(base + (path ? '/' + path : ''), {
        headers: {Authorization: 'Bearer ' + token}, redirect:'manual', cache: 'no-store',
        signal: AbortSignal.timeout(6500),
      });
      if (!response.ok) throw new ApiError('Compute Engine could not verify the configured resource.',502,response.status);
      return await response.json() as T;
    },
  };
}

export async function gcpRequest(action?:InstanceAction,request?:OidcRequest|null,requestId?:string):Promise<Record<string,unknown>>{
  const c=gcpEnv();if(!c)throw new ApiError('Google Cloud instance control is not configured.',503);
  let base:string;try{base=gcpInstanceUrl(c.project,c.zone,c.name);}catch{throw new ApiError('Google Cloud instance target is invalid.',503);}
  const token=await gcpToken(c.json,request);
  const response=await providerFetch(base+(action?'/'+action:'')+(requestId?'?'+new URLSearchParams({requestId}):''),{method:action?'POST':'GET',headers:{Authorization:'Bearer '+token}},'gcp');
  return checkedJson(response,'gcp');
}
async function vastRequest(action?:InstanceAction):Promise<Record<string,unknown>>{
  const c=vastEnv();if(!c)throw new ApiError('Vast.ai instance control is not configured.',503);
  let url:string;try{url=vastInstanceUrl(c.id);}catch{throw new ApiError('Vast.ai instance target is invalid.',503);}
  const response=await providerFetch(url,{method:action?'PUT':'GET',headers:{Authorization:'Bearer '+c.key,...(action?{'Content-Type':'application/json'}:{})},...(action?{body:JSON.stringify({state:action==='start'?'running':'stopped'})}:{})},'vast');
  const result=await checkedJson(response,'vast');
  if(action&&result.success===false)throw new ApiError('Vast.ai refused the operation. Check available capacity and your account.',409);
  return result;
}
export async function gpuStatus(provider:ManagedProvider,request?:OidcRequest|null):Promise<GpuStatus>{
  if(!gpuConfigured(provider,request))return {provider,configured:false,name:provider==='gcp'?'Google Cloud':'Vast.ai',status:'unconfigured',hourlyUsd:null};
  const limits=runtimeLimits();
  if(provider==='gcp'){
    const env=gcpEnv();
    const result=await gcpRequest(undefined,request);
    const machine=String(result.machineType||'');
    const status=String(result.status||'unknown');
    const startedAt=typeof result.lastStartTimestamp==='string'?result.lastStartTimestamp:null;
    const runtime=runtimeState(startedAt,Date.now(),limits.maxRuntimeMinutes);
    const runtimeGuard=gcpRuntimeGuard(result,limits.maxRuntimeMinutes);
    return {
      runtimeGuard,
      ...(!runtimeGuard.configured?{startBlockedReason:'Set a recurring Compute Engine STOP limit of '+limits.maxRuntimeMinutes+' minutes or less before starting from Studio.'}:{}),
      provider,configured:true,name:String(result.name||'Google Cloud VM'),status,hourlyUsd:null,
      zone:env?.zone,machineType:machine?machine.split('/').pop():undefined,
      startedAt:runtime.startedAt,autoStopAt:runtime.autoStopAt,maxRuntimeMinutes:limits.maxRuntimeMinutes,
      elapsedMinutes:status==='RUNNING'?runtime.elapsedMinutes:0,
      estimatedHourlyUsd:limits.hourly,
      estimatedCostUsd:status==='RUNNING'?estimatedCostUsd(runtime.startedAt,Date.now(),limits.hourly):0,
      canStart:runtimeGuard.configured&&actionAllowed('gcp','start',status),canStop:actionAllowed('gcp','stop',status),
    };
  }
  const response=await vastRequest();
  const data=response.instances??response.instance??response;
  const instance=Array.isArray(data)?data[0]:data as Record<string,unknown>;
  if(!instance||typeof instance!=='object')throw new ApiError('Vast.ai returned no instance details.',502);
  const rawRate=instance.dph_total;
  const rate=(typeof rawRate==='number'||(typeof rawRate==='string'&&rawRate.trim().length>0))?Number(rawRate):NaN;
  const hourlyUsd=Number.isFinite(rate)&&rate>=0?rate:null;
  const status=String(instance.actual_status||instance.status||'unknown');
  const rawStart=Number(instance.start_date);
  const startedAt=Number.isFinite(rawStart)&&rawStart>0?new Date(rawStart*1000).toISOString():null;
  const runtime=runtimeState(startedAt,Date.now(),limits.maxRuntimeMinutes);
  return {
    provider,configured:true,name:String(instance.label||'Vast.ai GPU'),status,hourlyUsd,
    startedAt:runtime.startedAt,autoStopAt:runtime.autoStopAt,maxRuntimeMinutes:limits.maxRuntimeMinutes,
    elapsedMinutes:status.toLowerCase()==='running'?runtime.elapsedMinutes:0,
    diskUsd:decimal(instance.storage_total_cost),diskSize:decimal(instance.disk_space),
    uploadUsd:decimal(instance.inet_up_cost),downloadUsd:decimal(instance.inet_down_cost),
    estimatedHourlyUsd:hourlyUsd,
    estimatedCostUsd:hourlyUsd!==null&&status.toLowerCase()==='running'?estimatedCostUsd(runtime.startedAt,Date.now(),hourlyUsd):0,
    canStart:actionAllowed('vast','start',status),canStop:actionAllowed('vast','stop',status),
  };
}
export async function gpuChange(provider:ManagedProvider,action:InstanceAction,request?:OidcRequest|null){
  const status=await gpuStatus(provider,request);
  if(!status.configured)throw new ApiError('Instance controls are not configured.',503);
  if(provider==='gcp'&&action==='start'&&status.startBlockedReason)throw new ApiError(status.startBlockedReason,409);
  if(!actionAllowed(provider,action,status.status))throw new ApiError('The instance is '+status.status+'. Refresh its status before trying this action.',409);
  if(provider==='gcp')await gcpRequest(action,request);
  else await vastRequest(action);
  return {provider,action,accepted:true,message:action==='start'?(provider==='gcp'?'Start requested. If dedicated NAT was removed, restore it from the GCP runbook and recheck the Studio connection.':'Start requested. The GPU and JoshBox workflow may need time to initialize.'):'Stop requested. Storage charges may continue.'};
}
