import {and,eq,inArray} from 'drizzle-orm';
import {getDb} from '@/db';
import {jobs} from '@/db/schema';
import {owner,fail,ApiError,visibleJob} from '@/lib/server';
import {isTerminal,ACTIVE_STATUSES} from '@/lib/job-state.mts';
import {videoJobProvider,videoProxy} from '@/lib/video-proxy';
import {reconcileVideoJob} from '@/lib/video-reconciliation';

export const dynamic='force-dynamic';
export const maxDuration=300;

export async function GET(request:Request,{params}:{params:Promise<{id:string}>}){
  try{return await reconcileVideoJob(await owner(),(await params).id,request);}
  catch(error){return fail(error);}
}

// Explicit user release. Marking a stuck job failed does not resubmit anything;
// it only frees the active-job lock so the account (and GPU stop control) works.
export async function POST(request:Request,{params}:{params:Promise<{id:string}>}){try{
  const userId=await owner(request),{id}=await params,db=getDb(),scope=and(eq(jobs.id,id),eq(jobs.userId,userId));
  const job=await db.select().from(jobs).where(scope).get();if(!job)throw new ApiError('Video job not found.',404);
  if(isTerminal(job.status))return Response.json(visibleJob(job),{headers:{'Cache-Control':'no-store'}});
  if(new URL(request.url).searchParams.has('cancel')){
    const provider=videoJobProvider(job.remoteId,id);
    if(job.status!=='queued'||!provider)throw new ApiError('Only a queued video can be cancelled.',409);
    const query=new URLSearchParams({owner_id:userId});
    const response=await videoProxy('api/jobs/'+id+'/cancel?'+query,{method:'POST'},false,provider);
    const receipt=await response.json() as {cancelled?:boolean};
    if(receipt.cancelled!==true)throw new ApiError('The GPU did not confirm cancellation.',502);
    const updated=await db.update(jobs).set({status:'failed',message:'You cancelled this queued generation.',updatedAt:Date.now()})
      .where(and(scope,inArray(jobs.status,['queued','running']))).returning().get();
    const current=updated??await db.select().from(jobs).where(scope).get()??job;
    return Response.json(visibleJob(current),{headers:{'Cache-Control':'no-store'}});
  }
  const message='Stopped by you. Any GPU work for this request may continue until it finishes; nothing was resubmitted.';
  const released=await db.update(jobs).set({status:'failed',message,updatedAt:Date.now()})
    .where(and(scope,inArray(jobs.status,ACTIVE_STATUSES.filter(status=>status!=='archiving')))).returning().get();
  const current=released??await db.select().from(jobs).where(scope).get()??job;
  if(current.status==='archiving')throw new ApiError('This video is being archived. Wait for the copy to finish.',409);
  return Response.json(visibleJob(current),{headers:{'Cache-Control':'no-store'}});
}catch(e){return fail(e);}}
