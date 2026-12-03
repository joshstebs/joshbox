import {endpoint} from './engine.mts';
import {bindings,ApiError,accessHeaders} from './server';
import {videoProviders,parseVideoProviderValue,type VideoProvider} from './video-provider.mts';
import {ARCHIVE_BUDGET_MS} from './job-state.mts';
import type {ManagedProvider} from './instance-controls.mts';
export {videoProviders,videoJobRemoteId,videoJobProvider,remoteProvider} from './video-provider.mts';
export type {VideoProvider};

// Control calls are short. A media copy gets the archive budget, which is
// deliberately shorter than the serverless function ceiling so the handler can
// record a retryable state instead of being killed mid-transfer.
const CONTROL_TIMEOUT_MS=25000;

export function parseVideoProvider(value:unknown):VideoProvider{
  try{return parseVideoProviderValue(value);}
  catch{throw new ApiError('Choose a supported GPU provider.',400);}
}

function providerConfig(provider:VideoProvider){
  const c=bindings();
  if(provider==='gcp')return {url:c.VIDEO_PROXY_GCP_URL,token:c.VIDEO_PROXY_GCP_TOKEN};
  if(provider==='vast')return {url:c.VIDEO_PROXY_VAST_URL,token:c.VIDEO_PROXY_VAST_TOKEN};
  return {url:c.VIDEO_PROXY_URL||process.env.VIDEO_PROXY_UPSTREAM_URL,token:c.VIDEO_PROXY_TOKEN};
}

export function configuredVideoProviders():Record<VideoProvider,boolean>{
  return Object.fromEntries(videoProviders.map(provider=>{
    const config=providerConfig(provider);
    return [provider,!!(config.url&&config.token)];
  })) as Record<VideoProvider,boolean>;
}

export function expectedWrapperIdentity(provider:ManagedProvider){
  const value=provider==='gcp'?process.env.JOSHBOX_GCP_WRAPPER_ID:process.env.JOSHBOX_VAST_WRAPPER_ID;
  return value&&/^[a-z0-9_-]{1,64}$/.test(value)?value:null;
}

// The wrapper explains refusals in {"detail": "..."} (frame grid, fixed steps,
// missing loader). Surfacing it is the difference between "try again" and an
// actionable message, so read it instead of flattening every failure to 502.
async function upstreamDetail(response:Response):Promise<string>{
  try{const text=(await response.text()).slice(0,4000);if(!text)return '';
    try{const body=JSON.parse(text) as {detail?:unknown;error?:unknown};const value=body.detail??body.error;if(typeof value==='string')return value.trim().slice(0,280);return '';}catch{return text.trim().slice(0,280);}
  }catch{return '';}
}

function defaultMessage(status:number){
  if(status===401||status===403)return 'The video proxy rejected its access token.';
  if(status===404||status===410)return 'The GPU no longer has this job. Start a new generation.';
  if(status===409)return 'A generation already exists on this GPU.';
  if(status===422)return 'The workflow does not support these settings. Check its verified input mapping.';
  if(status===503)return 'The video workflow is not configured on the proxy.';
  return 'The video proxy returned an error.';
}

// Provider IDs are fixed. Browser input cannot specify an arbitrary upstream URL.
export async function videoProxy(path:string,init:RequestInit={},stream=false,provider:VideoProvider='default'){
  const c=providerConfig(provider);
  if(!c.url||!c.token)throw new ApiError('This GPU profile is not connected. Configure its private HTTPS endpoint and token.',503);
  let url:URL;try{url=endpoint(c.url,path);}catch{throw new ApiError('Configure a trusted HTTPS video proxy address.',503);}
  const headers=new Headers(init.headers);headers.set('Authorization','Bearer '+c.token);accessHeaders(headers,url);
  let response:Response;try{response=await fetch(url,{...init,headers,redirect:'manual',signal:init.signal??AbortSignal.timeout(stream?ARCHIVE_BUDGET_MS:CONTROL_TIMEOUT_MS)});}
  catch(e){
    const timeout=e instanceof Error&&(e.name==='TimeoutError'||e.name==='AbortError');
    const message=timeout?(stream?'The video copy did not finish within the archive budget. It will retry on the next status check.':'The video proxy did not respond in time. Check the instance status.'):'The video proxy did not respond. Check the instance status and connection.';
    throw new ApiError(message,timeout?504:502);
  }
  // Workers reject redirect:'error'; a 3xx here means Cloudflare Access did not
  // accept the request (missing or rejected service token).
  if(response.status>=300&&response.status<400)throw new ApiError('Cloudflare Access blocked the GPU connection. Check the Access service token.',502,response.status);
  if(!response.ok){
    const detail=await upstreamDetail(response);
    // 409 and 422 are caller-fixable; everything else is an upstream failure.
    // upstreamStatus is preserved so callers can tell a vanished job (404/410)
    // from a transient outage.
    const status=response.status===409?409:response.status===422?422:502;
    throw new ApiError(detail||defaultMessage(response.status),status,response.status);
  }
  return response;
}
