import {and,eq,inArray} from 'drizzle-orm';
import {getDb} from '@/db';
import {jobs} from '@/db/schema';
import {owner,fail,json,ApiError} from '@/lib/server';
import {managedProvider,instanceAction} from '@/lib/instance-controls.mts';
import {isBlockingJobStatus,blocksProvider} from '@/lib/job-state.mts';
import {gpuStatus,gpuChange} from '@/lib/cloud-gpu';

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
    let status=await gpuStatus(provider,request);
    // Server-side maximum runtime: a started instance is stopped once its
    // window expires, unless a render that could still finish is in flight.
    if(provider==='gcp'&&status.status==='RUNNING'&&status.autoStopAt&&Date.now()>Date.parse(status.autoStopAt)){
      if((await blockingJobs(user,provider)).length===0){
        try{
          await gpuChange(provider,'stop',request);
          status=await gpuStatus(provider,request);
          return Response.json({...status,autoStopped:true,message:status.status==='TERMINATED'?'Maximum runtime reached. The instance stopped.':'Maximum runtime reached. A stop was requested.'},{headers:{'Cache-Control':'private, no-store'}});
        }catch{
          // Compute Engine's own cap may have stopped the VM between the two
          // reads. Report its real state instead of an error the Studio cannot act on.
          status=await gpuStatus(provider,request);
        }
      }
    }
    return Response.json(status,{headers:{'Cache-Control':'private, no-store'}});
  }catch(error){return fail(error);}
}

export async function POST(request:Request){
  try{
    const user=await owner(request);
    const body=await json(request) as Record<string,unknown>;
    const provider=managedProvider(body.provider),action=instanceAction(body.action);
    if(body.confirm!==provider+':'+action)throw new ApiError('Confirm the selected provider and action before continuing.',400);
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
    return Response.json(await gpuChange(provider,action,request),{headers:{'Cache-Control':'private, no-store'}});
  }catch(error){return fail(error);}
}
