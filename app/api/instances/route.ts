import {and,eq,inArray} from 'drizzle-orm';
import {getDb} from '@/db';
import {jobs} from '@/db/schema';
import {owner,fail,json,ApiError} from '@/lib/server';
import {managedProvider,instanceAction} from '@/lib/instance-controls.mts';
import {isBlockingJobStatus,blocksProvider} from '@/lib/job-state.mts';
import {gpuStatus,gpuChange} from '@/lib/cloud-gpu';
import {autoPowerEnabled,gpuStartPolicy,gpuSessionStatus,startGpuSession,stopManagedGpuSession} from '@/lib/gpu-session';
import {decimal} from '@/lib/gpu-quotes.mts';
import {z} from 'zod';

export const dynamic='force-dynamic';
const ACTIVE=['submitting','queued','running','archiving','saving','uncertain'] as const;

// Only work that could still finish on THIS provider's instance may hold it
// open. A Vast render must never disable the GCP spend ceiling.
async function blockingJobs(user:string,provider:'gcp'|'vast',now=Date.now()){
  const rows=await getDb().select({status:jobs.status,updatedAt:jobs.updatedAt,remoteId:jobs.remoteId}).from(jobs)
    .where(and(eq(jobs.userId,user),inArray(jobs.status,[...ACTIVE])));
  return rows.filter(row=>isBlockingJobStatus(row.status,row.updatedAt,now)&&blocksProvider(row.remoteId,provider));
}

export async function GET(request:Request){
  try{
    const user=await owner();
    const provider=managedProvider(new URL(request.url).searchParams.get('provider'));
    const status=await gpuStatus(provider,request);
    if(provider==='gcp' && autoPowerEnabled()){
      const session=await gpuSessionStatus(user,request);
      const autoPower=gpuStartPolicy();
      return Response.json({...status,autoPower: autoPower??{disabled:true},session,
        canStart:!!autoPower&&status.canStart&&!session?.ready&&(!session||session.state==='ended'),
        ...(autoPower?{}:{startBlockedReason:'Verified funding and a current start authorization are required.'}),
        canStop:status.canStop&&(!session||((session.ready||('canStop' in session && session.canStop)) &&
          (await blockingJobs(user,provider)).length===0))},
      {headers:{'Cache-Control':'private, no-store'}});
    }
    const startBlockedReason=provider==='vast'?'Vast.ai start requires an independent provider cutoff and owner authorization.':
      'Enable a verified, funded Google Cloud managed session before starting.';
    return Response.json({...status,canStart:false,startBlockedReason},{headers:{'Cache-Control':'private, no-store'}});
  }catch(error){return fail(error);}
}

export async function POST(request:Request){
  try{
    const user=await owner(request);
    const body=await json(request) as Record<string,unknown>;
    const provider=managedProvider(body.provider),action=instanceAction(body.action);
    if(body.confirm!==provider+':'+action)throw new ApiError('Confirm the selected provider and action before continuing.',400);
    if(action==='start'){
      if(provider!=='gcp'||!autoPowerEnabled())throw new ApiError('Start is unavailable without verified funding and an independent runtime limit.',409);
      const id=z.string().uuid().parse(body.sessionId);
      const acceptedHourly=decimal(body.acceptedHourly);
      if(!acceptedHourly || acceptedHourly>1)throw new ApiError('Confirm the displayed hourly ceiling before starting.',400);
      return await startGpuSession(user,request,id,acceptedHourly);
    }
    // No force-stop endpoint. Keep the GPU running only for work that could
    // still finish; a job stale for hours must never make stop impossible,
    // because stop is the control that ends hourly billing.
    if(action==='stop'){
      const blocking=await blockingJobs(user,provider);
      if(blocking.length){
        const oldest=Math.min(...blocking.map(row=>row.updatedAt));
        const minutes=Math.max(1,Math.round((Date.now()-oldest)/60_000));
        throw new ApiError(`A video render is still unfinished (started ${minutes} min ago). Wait for it to save, or use Stop monitoring in the Studio once it is stale.`,409);
      }
    }
    if(provider==='gcp'&&action==='stop'&&await stopManagedGpuSession(user,request)){
      return Response.json({provider,action,accepted:true,message:'Stop requested. Storage charges may continue.'},{headers:{'Cache-Control':'private, no-store'}});
    }
    return Response.json(await gpuChange(provider,action,request),{headers:{'Cache-Control':'private, no-store'}});
  }catch(error){return fail(error);}
}
