import {storePrivate,privateMediaBackend} from '@/lib/storage';
import {MediaBudgetUnavailable} from '@/lib/media-budget.mts';
import {and,eq,or,lt} from 'drizzle-orm';
import {getDb} from '@/db';
import {jobs} from '@/db/schema';
import {stopSavedGpuSession} from '@/lib/gpu-session';
import {owner,fail,ApiError,visibleJob} from '@/lib/server';
import {videoProxy,videoJobProvider} from '@/lib/video-proxy';
import {isExpired,statusFromRemote,isTerminal,STOP_GUARD_MS} from '@/lib/job-state.mts';
export const dynamic='force-dynamic';
// Archiving copies a finished MP4 into private storage. That is a transfer, not
// a control call: give it the platform's full window instead of the 10s default.
export const maxDuration=300;
type Remote={status:string;node?:string;step?:number;total?:number;message?:string;logs?:{time:number;message:string}[];media?:{kind:string;filename:string;index:number}[]};
const GONE='The GPU no longer has this job. Start a new generation.';
export async function GET(httpRequest:Request,{params}:{params:Promise<{id:string}>}){try{
  const userId=await owner(),{id}=await params,db=getDb(),scope=and(eq(jobs.id,id),eq(jobs.userId,userId));let job=await db.select().from(jobs).where(scope).get();if(!job)throw new ApiError('Video job not found.',404);const provider=videoJobProvider(job.remoteId,id);if(!provider)throw new ApiError('Video job not found.',404);
  if(isTerminal(job.status)){
    if(job.status==='complete'&&provider==='gcp')await stopSavedGpuSession(userId,id,httpRequest).catch(()=>false);
    return Response.json(visibleJob(job),{headers:{'Cache-Control':'no-store'}});
  }
  // A job whose wrapper receipts are gone can never resolve. Fail it so the
  // unique active-job index releases instead of locking the account.
  if(isExpired(job.status,job.updatedAt)||isExpired(job.status,job.createdAt,Date.now(),STOP_GUARD_MS)){
    const message=job.status==='uncertain'?'This submission could not be confirmed and expired. Start a new generation.':'This generation expired before it finished. Start a new generation.';
    await db.update(jobs).set({status:'failed',message,updatedAt:Date.now()}).where(scope);
    return Response.json({...visibleJob({...job,status:'failed',message}),message},{headers:{'Cache-Control':'no-store'}});
  }
  const request=videoProxy('api/jobs/'+encodeURIComponent(id)+'?'+new URLSearchParams({owner_id:userId}),{},false,provider);
  let remote:Remote;
  try{remote=await(await request).json() as Remote;}
  catch(e){
    if(e instanceof ApiError&&(e.upstreamStatus===404||e.upstreamStatus===410)){
      await db.update(jobs).set({status:'failed',message:GONE,updatedAt:Date.now()}).where(scope);
      return Response.json({...visibleJob({...job,status:'failed',message:GONE}),message:GONE},{headers:{'Cache-Control':'no-store'}});
    }
    throw e;
  }
  if(remote.status==='complete'){
    const claim=await db.update(jobs).set({status:'archiving',updatedAt:Date.now()}).where(and(scope,or(eq(jobs.status,'submitting'),eq(jobs.status,'queued'),eq(jobs.status,'running'),eq(jobs.status,'uncertain'),and(eq(jobs.status,'archiving'),lt(jobs.updatedAt,Date.now()-180000))))).returning().get();
    if(!claim)return Response.json({...visibleJob(job),status:'archiving'});
    try{const media=[];for(const m of (remote.media??[]).slice(0,8)){if(m.kind!=='video'||!Number.isInteger(m.index)||m.index<0||m.index>7||!m.filename.endsWith('.mp4'))continue;const response=await videoProxy('api/media/'+id+'/'+m.index+'?'+new URLSearchParams({owner_id:userId}),{},true,provider);const length=Number(response.headers.get('content-length'));if(!response.body||!Number.isInteger(length)||length<12||length>(privateMediaBackend()==='r2'?96:512)*1024**2){await response.body?.cancel().catch(()=>{});throw new MediaBudgetUnavailable();}const key=userId+'/outputs/'+id+'/'+m.index+'.mp4';await storePrivate(key,response.body,'video/mp4',length,true);
        media.push({...m,key,storage:privateMediaBackend()});}if(!media.length)throw new Error('Missing video');job={...job,status:'complete',media:JSON.stringify(media),message:null};await db.update(jobs).set({status:'complete',media:job.media,message:null,updatedAt:Date.now()}).where(scope);}
    catch(error){if(error instanceof MediaBudgetUnavailable){
      const message='The video is on the GPU, but the private media budget is closed. Archiving has stopped.';
      await db.update(jobs).set({status:'failed',message,updatedAt:Date.now()}).where(scope);
      return Response.json(visibleJob({...job,status:'failed',message}),{headers:{'Cache-Control':'no-store'}});
    }
    await db.update(jobs).set({status:'running',message:'Your video is ready on the GPU but could not be copied to the private gallery. Keep it running and refresh to retry saving.',updatedAt:Date.now()}).where(scope);throw new ApiError('Saving the video failed. Keep the GPU running and refresh to retry.',502);}
  }else{const status=statusFromRemote(remote.status);job={...job,status,message:remote.message??null};await db.update(jobs).set({status,message:job.message,updatedAt:Date.now()}).where(scope);}
  if(job.status==='complete'&&provider==='gcp')await stopSavedGpuSession(userId,id,httpRequest).catch(()=>false);
  return Response.json({...visibleJob(job),node:remote.node,step:remote.step,total:remote.total,logs:remote.logs},{headers:{'Cache-Control':'no-store'}});
}catch(e){return fail(e);}}

// Explicit user release. Marking a stuck job failed does not resubmit anything;
// it only frees the active-job lock so the account (and GPU stop control) works.
export async function POST(request:Request,{params}:{params:Promise<{id:string}>}){try{
  const userId=await owner(request),{id}=await params,db=getDb(),scope=and(eq(jobs.id,id),eq(jobs.userId,userId));
  const job=await db.select().from(jobs).where(scope).get();if(!job)throw new ApiError('Video job not found.',404);
  if(isTerminal(job.status))return Response.json(visibleJob(job),{headers:{'Cache-Control':'no-store'}});
  const message='Stopped by you. Any GPU work for this request may continue until it finishes; nothing was resubmitted.';
  await db.update(jobs).set({status:'failed',message,updatedAt:Date.now()}).where(scope);
  return Response.json({...visibleJob({...job,status:'failed',message}),message},{headers:{'Cache-Control':'no-store'}});
}catch(e){return fail(e);}}
