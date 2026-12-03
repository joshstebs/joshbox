import {and,eq,inArray,desc} from 'drizzle-orm';
import {getDb} from '@/db';
import {jobs} from '@/db/schema';
import {gpuStatus} from '@/lib/cloud-gpu';
import {gpuStartPolicy} from '@/lib/gpu-session';
import {ACTIVE_STATUSES,jobProvider} from '@/lib/job-state.mts';
import {managedProviders} from '@/lib/gpu-orchestration';
import {videoProxy} from '@/lib/video-proxy';
import {privateMediaUsage} from '@/lib/storage';

export const dynamic='force-dynamic';
const headers={'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'};

async function authorized(request:Request) {
  const hash=process.env.JOSHBOX_HMCC_READ_TOKEN_SHA256;
  const token=request.headers.get('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43,128})$/)?.[1];
  if(!hash||!token||!/^[a-f0-9]{64}$/.test(hash))return false;
  const expected=hash.match(/../g)!.map(pair=>parseInt(pair,16));
  const actual=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token)));
  return actual.reduce((diff,byte,index)=>diff|(byte^expected[index]),0)===0;
}

export async function GET(request:Request){
  const owner=process.env.JOSHBOX_HMCC_OWNER_ID;
  if(!owner||!process.env.JOSHBOX_HMCC_READ_TOKEN_SHA256)return Response.json({error:'Status integration disabled.'},{status:404,headers});
  if(!await authorized(request))return Response.json({error:'Unauthorized.'},{status:401,headers});
  try{
    const [rows,storage,...providers]=await Promise.all([
      getDb().select({id:jobs.id,remoteId:jobs.remoteId,status:jobs.status,updatedAt:jobs.updatedAt}).from(jobs)
        .where(and(eq(jobs.userId,owner),inArray(jobs.status,[...ACTIVE_STATUSES]))).orderBy(desc(jobs.updatedAt)).limit(3),
      privateMediaUsage().catch(()=>null),
      ...managedProviders.map(async provider=>{
        const observed=await gpuStatus(provider,request).catch(()=>null);
        const observedAt=observed?.configured?new Date().toISOString():null;
        return {provider,state:observed?.status??'unknown',observedAt,shutdownAt:observed?.runtimeGuard?.deadline??null,
          nativeStopGuard:observed?.runtimeGuard?.configured??null,
          estimateUsd:observed?.startedAt?observed.estimatedCostUsd??null:null,actualUsd:null,
          operatorStop: observed?.configured===true?'provider-console':'unverified'};
      }),
    ]);
    const queue=await Promise.all(rows.map(async row=>{
      const provider=jobProvider(row.remoteId);
      const remote=provider&&row.status==='running'?await videoProxy('api/jobs/'+encodeURIComponent(row.id)+'?'+
        new URLSearchParams({owner_id:owner,observe:'true'}),{signal:AbortSignal.timeout(3500)},false,provider)
        .then(response=>response.json() as Promise<{status?:string;step?:unknown;total?:unknown}>).catch(()=>null):null;
      const step=remote?.step,total=remote?.total;
      const progress=remote?.status==='running'&&typeof step==='number'&&Number.isInteger(step)&&typeof total==='number'&&
        Number.isInteger(total)&&step>=0&&total>0&&step<=total?{step,total}:null;
      return {id:row.id,provider,phase:row.status,updatedAt:new Date(row.updatedAt).toISOString(),progress};
    }));
    const blockers=providers.filter(provider=>!provider.observedAt).map(provider=>provider.provider+'-state-unverified');
    if(!gpuStartPolicy())blockers.push('managed-start-not-authorized');
    if(!storage?.enabled)blockers.push('private-media-budget-unavailable');
    return Response.json({version:1,service:'joshbox',health:'ok',observedAt:new Date().toISOString(),
      currency:'USD',providers,queue,storage,blockers},{headers});
  }catch{
    return Response.json({version:1,service:'joshbox',health:'degraded',blockers:['job-store-unavailable']},{status:503,headers});
  }
}
