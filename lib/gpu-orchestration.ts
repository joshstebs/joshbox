import {gpuConfigured,gpuStatus} from './cloud-gpu';
import {googleQuotes} from './gpu-markets';
import type {ManagedProvider} from './instance-controls.mts';
import {configuredVideoProviders,expectedWrapperIdentity,videoProxy} from './video-proxy';

export const managedProviders = ['gcp','vast'] as const;
const numberOrNull = (value:unknown) => typeof value==='number' && Number.isFinite(value) && value>=0 ? value : null;

type Workflow = {id?:string;model?:string;mode?:string;ready?:boolean;loras?:{id?:string}[]};
type Requirements = {model:string;mode:string;workflow:string;lora?:string;minVramGiB:number;minutes:number;inputGiB:number;outputGiB:number};

async function observe(provider:ManagedProvider,request:Request) {
  const powerConfigured=gpuConfigured(provider,request);
  const proxyConfigured=configuredVideoProviders()[provider];
  const [power,capabilities]=await Promise.all([
    powerConfigured?gpuStatus(provider,request).catch(()=>null):null,
    proxyConfigured?videoProxy('api/capabilities',{signal:AbortSignal.timeout(5000)},false,provider)
      .then(response=>response.json() as Promise<{connected?:boolean;workflows?:Workflow[];vramGiB?:number;deployment?:string}>).catch(()=>null):null,
  ]);
  const running=power?.status?.toLowerCase()==='running';
  return {provider,powerConfigured,proxyConfigured,power,capabilities,running};
}

export async function observeProviders(request:Request) {
  return Promise.all(managedProviders.map(provider=>observe(provider,request)));
}

export async function recommendProvider(request:Request,requires:Requirements) {
  const [observed,google]=await Promise.all([
    observeProviders(request),
    googleQuotes(request,true).then(result=>result.offers.find(offer=>offer.target)).catch(()=>null),
  ]);
  const candidates=observed.map(({provider,running,power,capabilities,powerConfigured,proxyConfigured})=>{
    const workflow=capabilities?.workflows?.find(item=>item.id===requires.workflow&&item.model===requires.model&&item.mode===requires.mode);
    const vramGiB=numberOrNull(capabilities?.vramGiB);
    const identity=expectedWrapperIdentity(provider);
    const verified=!!identity&&capabilities?.deployment===identity;
    const compatible=verified&&workflow?.ready===true&&(!requires.lora||workflow.loras?.some(item=>item.id===requires.lora)===true)&&
      (requires.minVramGiB===0||(vramGiB!==null&&vramGiB>=requires.minVramGiB));
    const hourly=provider==='gcp'?google?.hourlyUsd:power?.hourlyUsd;
    const upload=provider==='gcp'?google?.uploadUsd:power?.uploadUsd;
    const download=provider==='gcp'?google?.downloadUsd:power?.downloadUsd;
    const rate=numberOrNull(hourly);
    const up=numberOrNull(upload);
    const down=numberOrNull(download);
    const estimatedUsd=rate===null||up===null||down===null?null:
      Math.ceil((rate*requires.minutes/60+up*requires.outputGiB+down*requires.inputGiB)*1e6)/1e6;
    const blocker=!powerConfigured?'Provider read access is unavailable.':!power?'Provider state could not be verified.':
      !running?'Instance is not running.':!proxyConfigured||capabilities?.connected!==true?'The authenticated ComfyUI wrapper is unavailable.':
      !verified?'The wrapper identity is unverified.':!compatible?'The workflow, LoRA or memory requirement is unverified.':
      estimatedUsd===null?'A complete price is unavailable.':null;
    return {provider,state:power?.status??'unknown',workflowReady:compatible,vramGiB,
      hourlyUsd:rate,estimatedUsd,actualUsd:null,blocker};
  });
  const ready=candidates.filter(candidate=>!candidate.blocker&&candidate.estimatedUsd!==null)
    .sort((a,b)=>a.estimatedUsd!-b.estimatedUsd!);
  return {checkedAt:new Date().toISOString(),candidates,recommended:ready[0]?.provider??null};
}
