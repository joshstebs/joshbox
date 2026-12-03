import {matchesPrivateMedia,storePrivate,privateMediaBackend} from '@/lib/storage';
import {MediaBudgetUnavailable} from '@/lib/media-budget.mts';
import {and,eq,or,lt,inArray,asc,ne,like} from 'drizzle-orm';
import {getDb} from '@/db';
import {jobs} from '@/db/schema';
import {reconcileManagedGpuSessions,stopSavedGpuSession} from '@/lib/gpu-session';
import {ApiError,visibleJob} from '@/lib/server';
import {videoProxy,videoJobProvider} from '@/lib/video-proxy';
import {isExpired,statusFromRemote,isTerminal,STOP_GUARD_MS,ACTIVE_STATUSES} from '@/lib/job-state.mts';
type Output={kind:string;filename:string;index:number;bytes?:number;sha256?:string};
type Remote={status:string;node?:string;step?:number;total?:number;message?:string;logs?:{time:number;message:string}[];media?:Output[]};
type VerifiedOutput=Output&{bytes:number;sha256:string};
const archiveLockMs=180_000;
function verifiedOutput(output:Output):output is VerifiedOutput {
  return Number.isSafeInteger(output.bytes) && output.bytes!>=12 && output.bytes!<=96*1024**2 &&
    typeof output.sha256==='string' && /^[0-9a-f]{64}$/.test(output.sha256);
}
function outputList(outputs:Output[]|undefined) {
  return (outputs??[]).slice(0,8).filter(output=>output?.kind==='video' && Number.isInteger(output.index) &&
    output.index>=0 && output.index<=7 && typeof output.filename==='string' && output.filename.endsWith('.mp4'));
}
const GONE='The GPU no longer has this job. Start a new generation.';
export async function reconcileVideoJob(userId: string, id: string, request: Request) {
  const db=getDb(),scope=and(eq(jobs.id,id),eq(jobs.userId,userId));
  let job=await db.select().from(jobs).where(scope).get();
  if(!job)throw new ApiError('Video job not found.',404);
  const provider=videoJobProvider(job.remoteId,id);
  if(!provider)throw new ApiError('Video job not found.',404);
  const snapshot=and(scope,eq(jobs.status,job.status),eq(jobs.updatedAt,job.updatedAt));
  async function failCurrent(message:string){
    const updated=await db.update(jobs).set({status:'failed',message,updatedAt:Date.now()}).where(snapshot).returning().get();
    const current=updated??await db.select().from(jobs).where(scope).get();
    if(!current)throw new ApiError('Video job not found.',404);
    return Response.json(visibleJob(current),{headers:{'Cache-Control':'no-store'}});
  }
  if(isTerminal(job.status)){
    if(job.status==='complete'&&provider==='gcp')await stopSavedGpuSession(userId,job.createdAt,request).catch(()=>false);
    return Response.json(visibleJob(job),{headers:{'Cache-Control':'no-store'}});
  }
  // A job whose wrapper receipts are gone can never resolve. Fail it so the
  // queue slot becomes available again.
  const backend=privateMediaBackend();
  let plan:VerifiedOutput[]=[];
  if(backend==='r2' && ['archiving','saving'].includes(job.status)){
    try {
      const stored=JSON.parse(job.media) as Output[];
      if(Array.isArray(stored) && stored.every(verifiedOutput))plan=outputList(stored).filter(verifiedOutput);
    } catch {
      // An older or damaged receipt can still be reconciled from the wrapper.
    }
  }
  if(job.status==='archiving' && Date.now()-job.updatedAt<archiveLockMs){
    return Response.json(visibleJob(job),{headers:{'Cache-Control':'no-store'}});
  }
  if(!plan.length&&(isExpired(job.status,job.updatedAt)||isExpired(job.status,job.createdAt,Date.now(),STOP_GUARD_MS))){
    const message=job.status==='uncertain'?'This submission could not be confirmed and expired. Start a new generation.':'This generation expired before it finished. Start a new generation.';
    return failCurrent(message);
  }
  let remote:Remote;
  try{
    remote=plan.length ? {status:'complete',media:plan} : await(await videoProxy(
      'api/jobs/'+encodeURIComponent(id)+'?'+new URLSearchParams({owner_id:userId}),{},false,provider)).json() as Remote;
  }
  catch(e){
    if(e instanceof ApiError&&(e.upstreamStatus===404||e.upstreamStatus===410)){
      if(job.status==='submitting'||job.status==='uncertain'){
        // The accepted upload can arrive after a status request has already
        // reached the wrapper. Only the absolute expiry can release this slot.
        const current=await db.select().from(jobs).where(scope).get();
        if(!current)throw new ApiError('Video job not found.',404);
        return Response.json(visibleJob(current),{headers:{'Cache-Control':'no-store'}});
      }
      return failCurrent(GONE);
    }
    throw e;
  }
  if(remote.status==='complete'){
    const outputs=outputList(remote.media);
    if(backend==='r2' && outputs.some(output=>typeof output.bytes==='number' && output.bytes>96*1024**2)){
      const current=await db.update(jobs).set({status:'failed',updatedAt:Date.now(),
        message:'The output exceeds the private archive size limit. Keep the GPU running to recover the file.'})
        .where(snapshot).returning().get();
      return Response.json(visibleJob(current??job),{headers:{'Cache-Control':'no-store'}});
    }
    const recoverable=backend==='r2' && outputs.length>0 && outputs.every(verifiedOutput);
    const claim=await db.update(jobs).set({status:'archiving',
      ...(recoverable ? {media:JSON.stringify(outputs)} : {}),updatedAt:Date.now()}).where(snapshot).returning().get();
    if(!claim){
      const current=await db.select().from(jobs).where(scope).get();
      return Response.json(visibleJob(current??job),{headers:{'Cache-Control':'no-store'}});
    }
    let archive=and(scope,eq(jobs.status,'archiving'),eq(jobs.updatedAt,claim.updatedAt));
    try {
      const media = [];
      for (const output of outputs) {
        const key = (backend==='r2'?'temporary/':'')+userId+'/outputs/'+id+'/'+output.index+'.mp4';
        const verified=backend==='r2' && verifiedOutput(output);
        if(!verified || !await matchesPrivateMedia(key,output.bytes,output.sha256)){
          const query = new URLSearchParams({owner_id:userId});
          const response = await videoProxy('api/media/'+id+'/'+output.index+'?'+query,{},true,provider);
          const length = Number(response.headers.get('content-length'));
          if (!response.body || !Number.isInteger(length) || length < 12 ||
              length > (backend==='r2'?96:512)*1024**2 || (verified && length!==output.bytes)) {
            await response.body?.cancel().catch(()=>{});
            throw new ApiError('The GPU returned an invalid or oversized video.',502);
          }
          await storePrivate(key,response.body,'video/mp4',length,true,verified?output.sha256:undefined);
        }
        media.push({...output,key,storage:backend});
        const renewed=await db.update(jobs).set({updatedAt:Date.now()}).where(archive).returning().get();
        if(!renewed)throw new ApiError('The archive claim changed. JoshBox will reconcile the saved bytes.',502);
        archive=and(scope,eq(jobs.status,'archiving'),eq(jobs.updatedAt,renewed.updatedAt));
      }
      if (!media.length) throw new Error('Missing video');
      const saved = await db.update(jobs).set({status:'complete',media:JSON.stringify(media),message:null,updatedAt:Date.now()})
        .where(archive).returning().get();
      job=saved??await db.select().from(jobs).where(scope).get()??job;
    } catch (error) {
      if (error instanceof MediaBudgetUnavailable) {
        const message='The private media budget is closed. JoshBox will retry saving when storage is available.';
        const current=await db.update(jobs).set({status:'saving',message,updatedAt:Date.now()}).where(archive).returning().get();
        return Response.json(visibleJob(current??job),{headers:{'Cache-Control':'no-store'}});
      }
      const message='Your video is ready on the GPU but could not be copied to the private gallery. Check storage and leave the GPU running to retry.';
      await db.update(jobs).set({status:'saving',message,updatedAt:Date.now()}).where(archive);
      throw new ApiError('Saving the video failed. Check storage and leave the GPU running to retry.',502);
    }
  }else{
    // A delayed provider status must never release another reconciliation's copy.
    const status=remote.status==='saving'?'running':statusFromRemote(remote.status);
    if(job.status!=='archiving' || Date.now()-job.updatedAt>=archiveLockMs){
      const current=await db.update(jobs).set({status,message:remote.message??null,updatedAt:Date.now()}).where(snapshot).returning().get();
      if(!current){
        const latest=await db.select().from(jobs).where(scope).get();
        if(!latest)throw new ApiError('Video job not found.',404);
        return Response.json(visibleJob(latest),{headers:{'Cache-Control':'no-store'}});
      }
      job=current;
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
  await reconcileManagedGpuSessions(internalRequest);
}
