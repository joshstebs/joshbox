import {storePrivate,privateMediaBackend} from '@/lib/storage';
import {MediaBudgetUnavailable} from '@/lib/media-budget.mts';
import {and,eq,or,lt,inArray,asc,ne,like} from 'drizzle-orm';
import {getDb} from '@/db';
import {jobs} from '@/db/schema';
import {stopSavedGpuSession} from '@/lib/gpu-session';
import {ApiError,visibleJob} from '@/lib/server';
import {videoProxy,videoJobProvider} from '@/lib/video-proxy';
import {isExpired,statusFromRemote,isTerminal,STOP_GUARD_MS,ACTIVE_STATUSES} from '@/lib/job-state.mts';
type Remote={status:string;node?:string;step?:number;total?:number;message?:string;logs?:{time:number;message:string}[];media?:{kind:string;filename:string;index:number}[]};
const GONE='The GPU no longer has this job. Start a new generation.';
export async function reconcileVideoJob(userId: string, id: string, request: Request) {
  const db=getDb(),scope=and(eq(jobs.id,id),eq(jobs.userId,userId));
  let job=await db.select().from(jobs).where(scope).get();
  if(!job)throw new ApiError('Video job not found.',404);
  const provider=videoJobProvider(job.remoteId,id);
  if(!provider)throw new ApiError('Video job not found.',404);
  const snapshot=and(scope,eq(jobs.status,job.status),eq(jobs.updatedAt,job.updatedAt));
  if(isTerminal(job.status)){
    if(job.status==='complete'&&provider==='gcp')await stopSavedGpuSession(userId,job.createdAt,request).catch(()=>false);
    return Response.json(visibleJob(job),{headers:{'Cache-Control':'no-store'}});
  }
  // A job whose wrapper receipts are gone can never resolve. Fail it so the
  // queue slot becomes available again.
  if(isExpired(job.status,job.updatedAt)||isExpired(job.status,job.createdAt,Date.now(),STOP_GUARD_MS)){
    const message=job.status==='uncertain'?'This submission could not be confirmed and expired. Start a new generation.':'This generation expired before it finished. Start a new generation.';
    await db.update(jobs).set({status:'failed',message,updatedAt:Date.now()}).where(snapshot);
    return Response.json({...visibleJob({...job,status:'failed',message}),message},{headers:{'Cache-Control':'no-store'}});
  }
  const upstream=videoProxy('api/jobs/'+encodeURIComponent(id)+'?'+new URLSearchParams({owner_id:userId}),{},false,provider);
  let remote:Remote;
  try{remote=await(await upstream).json() as Remote;}
  catch(e){
    if(e instanceof ApiError&&(e.upstreamStatus===404||e.upstreamStatus===410)){
      if(job.status==='submitting' && Date.now()-job.updatedAt<60_000){
        return Response.json(visibleJob(job),{headers:{'Cache-Control':'no-store'}});
      }
      await db.update(jobs).set({status:'failed',message:GONE,updatedAt:Date.now()}).where(snapshot);
      return Response.json({...visibleJob({...job,status:'failed',message:GONE}),message:GONE},{headers:{'Cache-Control':'no-store'}});
    }
    throw e;
  }
  if(remote.status==='complete'){
    const claim=await db.update(jobs).set({status:'archiving',updatedAt:Date.now()}).where(and(scope,or(eq(jobs.status,'submitting'),eq(jobs.status,'queued'),eq(jobs.status,'running'),eq(jobs.status,'uncertain'),and(eq(jobs.status,'archiving'),lt(jobs.updatedAt,Date.now()-180000))))).returning().get();
    if(!claim){
      const current=await db.select().from(jobs).where(scope).get();
      return Response.json(visibleJob(current??job),{headers:{'Cache-Control':'no-store'}});
    }
    const archive=and(scope,eq(jobs.status,'archiving'),eq(jobs.updatedAt,claim.updatedAt));
    try {
      const media = [];
      for (const output of (remote.media ?? []).slice(0, 8)) {
        if (output.kind !== 'video' || !Number.isInteger(output.index) || output.index < 0 ||
            output.index > 7 || typeof output.filename !== 'string' || !output.filename.endsWith('.mp4')) continue;
        const query = new URLSearchParams({owner_id:userId});
        const response = await videoProxy('api/media/'+id+'/'+output.index+'?'+query,{},true,provider);
        const length = Number(response.headers.get('content-length'));
        const backend = privateMediaBackend();
        if (!response.body || !Number.isInteger(length) || length < 12 || length > (backend==='r2'?96:512)*1024**2) {
          await response.body?.cancel().catch(()=>{});
          throw new MediaBudgetUnavailable();
        }
        const key = (backend==='r2'?'temporary/':'')+userId+'/outputs/'+id+'/'+output.index+'.mp4';
        await storePrivate(key,response.body,'video/mp4',length,true);
        media.push({...output,key,storage:backend});
      }
      if (!media.length) throw new Error('Missing video');
      const saved = await db.update(jobs).set({status:'complete',media:JSON.stringify(media),message:null,updatedAt:Date.now()})
        .where(archive).returning().get();
      job=saved??await db.select().from(jobs).where(scope).get()??job;
    } catch (error) {
      if (error instanceof MediaBudgetUnavailable) {
        const message='The video is on the GPU, but the private media budget is closed. Archiving has stopped.';
        const current=await db.update(jobs).set({status:'failed',message,updatedAt:Date.now()}).where(archive).returning().get();
        return Response.json(visibleJob(current??job),{headers:{'Cache-Control':'no-store'}});
      }
      const message='Your video is ready on the GPU but could not be copied to the private gallery. Check storage and leave the GPU running to retry.';
      await db.update(jobs).set({status:'running',message,updatedAt:Date.now()}).where(archive);
      throw new ApiError('Saving the video failed. Check storage and leave the GPU running to retry.',502);
    }
  }else{
    // A delayed provider status must never release another reconciliation's copy.
    const status=statusFromRemote(remote.status);
    if(job.status!=='archiving' || Date.now()-job.updatedAt>=180_000){
      const current=await db.update(jobs).set({status,message:remote.message??null,updatedAt:Date.now()}).where(snapshot).returning().get();
      job=current??await db.select().from(jobs).where(scope).get()??job;
    }
  }
  if(job.status==='complete'&&provider==='gcp')await stopSavedGpuSession(userId,job.createdAt,request).catch(()=>false);
  return Response.json({...visibleJob(job),node:remote.node,step:remote.step,total:remote.total,logs:remote.logs},{headers:{'Cache-Control':'no-store'}});
}

// The scheduled Worker runs against the same durable queue, without a user's
// browser or Access session. Cloud bindings gate the only call to this sweep.
export async function reconcilePendingVideos() {
  const pending=await getDb().select({id:jobs.id,user:jobs.userId}).from(jobs).where(and(
    inArray(jobs.status,[...ACTIVE_STATUSES]),
    like(jobs.remoteId,'proxy:%'),
    // Skip fresh reservations while the upload is still being accepted.
    or(ne(jobs.status,'submitting'),lt(jobs.updatedAt,Date.now()-60_000)),
  )).orderBy(asc(jobs.createdAt)).limit(3);
  const internalRequest=new Request('https://scheduled.joshbox.invalid');
  for(const job of pending){
    try{await reconcileVideoJob(job.user,job.id,internalRequest);}
    catch{console.warn('[joshbox] Scheduled video reconciliation will retry.');}
  }
}
