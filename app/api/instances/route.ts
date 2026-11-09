import {and,eq,inArray} from 'drizzle-orm';
import {getDb} from '@/db';
import {jobs} from '@/db/schema';
import {owner,fail,json,ApiError} from '@/lib/server';
import {managedProvider,instanceAction} from '@/lib/instance-controls.mts';
import {isBlockingJobStatus} from '@/lib/job-state.mts';
import {gpuStatus,gpuChange} from '@/lib/cloud-gpu';

export const dynamic='force-dynamic';
export async function GET(request:Request){
  try{
    await owner();
    const provider=managedProvider(new URL(request.url).searchParams.get('provider'));
    return Response.json(await gpuStatus(provider),{headers:{'Cache-Control':'private, no-store'}});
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
      const now=Date.now();
      const existing=await getDb().select({id:jobs.id,status:jobs.status,updatedAt:jobs.updatedAt}).from(jobs).where(and(eq(jobs.userId,user),inArray(jobs.status,['submitting','queued','running','archiving','saving','uncertain'])));
      if(existing.some(row=>isBlockingJobStatus(row.status,row.updatedAt,now)))throw new ApiError('JoshBox has an unfinished video. Wait for it to finish and save before stopping the GPU.',409);
    }
    return Response.json(await gpuChange(provider,action),{headers:{'Cache-Control':'private, no-store'}});
  }catch(error){return fail(error);}
}
