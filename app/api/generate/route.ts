import {checkPrivateMediaWritable} from '@/lib/storage';
import {MediaBudgetUnavailable} from '@/lib/media-budget.mts';
import {z} from 'zod';
import videoProfiles from '@/public/video-profiles.json';
import {and,eq} from 'drizzle-orm';
import {getDb} from '@/db';
import {jobs} from '@/db/schema';
import {owner,fail,ApiError} from '@/lib/server';
import {videoProxy,videoJobRemoteId,remoteProvider} from '@/lib/video-proxy';
import {claimGpuSession} from '@/lib/gpu-session';
import {decidePriorJob,type PriorJobDecision} from '@/lib/job-state.mts';
import {queryDataService} from '@/lib/data-client.mts';
import {reserveVideoSql} from '@/lib/video-queue.mts';
import {finishAfterDisconnect} from '@/lib/worker-lifetime';
// Vercel buffers the whole multipart body inside the function, and the platform
// rejects bodies above ~4.5 MB before our handler runs. Keep the cap below that
// so the user gets a real message instead of a platform error page.
const MAX_UPLOAD_BYTES=4_000_000;
const schema=z.object({request_id:z.string().uuid(),provider:z.enum(['default','gcp','vast']).default('default'),workflow_id:z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).default('default'),lora_id:z.string().regex(/^[a-z0-9_-]{0,64}$/).default(''),lora_strength:z.number().min(0).max(2).default(1),model:z.string().refine(value=>videoProfiles.some(profile=>profile.model===value)).default('minimax_h3'),prompt:z.string().trim().min(8).max(3000),negative:z.string().max(1500).default(''),mode:z.enum(['quality','fast']),width:z.number().int().min(256).max(2048),height:z.number().int().min(256).max(2048),frames:z.number().int().min(5).max(362),fps:z.number().int().min(1).max(60),steps:z.number().int().min(1).max(100),motion_bucket:z.number().int().min(0).max(255),motion_scale:z.number().min(0).max(10),seed:z.number().int().min(0).max(2147483647),extend_job_id:z.string().uuid().optional(),extend_index:z.number().int().min(0).max(7).optional(),auto_session_id:z.string().uuid().optional()});
const PROVIDER_LABELS:Record<string,string>={gcp:'Google Cloud',vast:'Vast.ai',default:'the default GPU'};
type ConflictDetails={decision:PriorJobDecision;provider:string;hasExtend:boolean;hasImage:boolean;priorStatus:string|null;priorProvider:string|null};
// Sanitized diagnostics only: provider, whether the upload/extend is present,
// and the prior job's state. No request id, prompt, owner or token.
function conflict(message:string,details:ConflictDetails):ApiError{
  console.warn('[joshbox] generate conflict',JSON.stringify({status:409,message,...details}));
  return new ApiError(message,409);
}
export async function POST(request:Request){try{
  const userId=await owner(request);
  if(Number(request.headers.get('content-length'))>MAX_UPLOAD_BYTES+400_000)throw new ApiError('Choose an image smaller than 4 MB.',413);
  const form=await request.formData();const raw=form.get('settings');if(typeof raw!=='string'||raw.length>16000)throw new ApiError('Check the generation settings.');
  const input=schema.parse(JSON.parse(raw));const image=form.get('image');if(!(image instanceof File)||image.size>MAX_UPLOAD_BYTES||image.size<12)throw new ApiError('Choose a PNG, JPG, or WebP image smaller than 4 MB.',413);
  const ending=form.get('end_image');
  if(ending!==null&&(!(ending instanceof File)||ending.size<12||image.size+ending.size>MAX_UPLOAD_BYTES)){
    throw new ApiError('Starting and ending images must total 4 MB or less.',413);
  }
  return await finishAfterDisconnect(submitVideo(request,userId,input,image,ending));
}catch(e){return fail(e instanceof MediaBudgetUnavailable?new ApiError(e.message,503):e);}}

async function submitVideo(request:Request,userId:string,input:z.infer<typeof schema>,image:File,ending:FormDataEntryValue|null){
  const remoteId=videoJobRemoteId(input.provider,input.request_id);const db=getDb(),scope=and(eq(jobs.id,input.request_id),eq(jobs.userId,userId));
  if(input.extend_job_id){const parent=await db.select().from(jobs).where(and(eq(jobs.id,input.extend_job_id),eq(jobs.userId,userId))).get();if(parent?.status!=='complete'||JSON.parse(parent.media)[input.extend_index??0]?.kind!=='video')throw new ApiError('Choose a saved video from your own gallery.',404);}
  const prior=await db.select().from(jobs).where(scope).get();
  // A request id is an idempotency key scoped to this user, not a provider id.
  // Switching GPU providers changes only remoteId; it must not read as another job.
  const decision=decidePriorJob(prior,remoteId);
  const priorProvider=remoteProvider(prior?.remoteId??null);
  const diagnostics:ConflictDetails={decision,provider:input.provider,hasExtend:!!input.extend_job_id,hasImage:true,priorStatus:prior?.status??null,priorProvider};
  if(decision==='complete'&&prior)return Response.json({id:prior.id,status:'complete',message:'Already saved in your gallery.'},{headers:{'Cache-Control':'no-store'}});
  // A wedged submission must not block the account forever: expire it and ask
  // for a fresh request ID instead of resuming something the GPU forgot.
  if(decision==='expired'&&prior){
    await db.update(jobs).set({status:'failed',message:'The previous attempt expired before the GPU confirmed it.',updatedAt:Date.now()}).where(and(scope,eq(jobs.status,prior.status),eq(jobs.updatedAt,prior.updatedAt)));
    throw conflict('The previous attempt expired. Start a new generation.',diagnostics);
  }
  // An unfinished render on another GPU still owns this request ID.
  if(decision==='conflict-provider')throw conflict('A generation for this request ID is still active on '+(PROVIDER_LABELS[priorProvider??'']??'another GPU')+'. Wait for it to finish, or start a new generation.',diagnostics);
  if(decision==='conflict-failed')throw conflict('This request already failed. Review the settings and use a new request ID.',diagnostics);
  if(decision==='conflict-other')throw conflict('This request ID belongs to another job.',diagnostics);
  // Never re-submit a known request ID: the GPU could already be rendering it.
  if(decision==='resume'&&prior)return Response.json({id:prior.id,status:prior.status,message:'Existing generation resumed; no second submission.'},{status:202,headers:{'Cache-Control':'no-store'}});
  await checkPrivateMediaWritable();
  const attempt={prompt:input.prompt,negative:input.negative,mode:input.mode,aspect:input.width>input.height?'landscape':input.width<input.height?'portrait':'square',seed:input.seed,duration:null,parentJobId:input.extend_job_id??null,remoteId,status:'submitting',message:null,updatedAt:Date.now()};
  try{
    // A failed or expired attempt from another provider is reclaimed for this
    // GPU: same owned row, same id, fresh submission. Existing media is kept.
    const fields=[attempt.prompt,attempt.negative,attempt.mode,attempt.aspect,attempt.seed,attempt.duration,attempt.parentJobId,attempt.remoteId,attempt.status,attempt.message,attempt.updatedAt];
    const params=decision==='reclaim'&&prior?[...fields,input.request_id,userId,prior.remoteId,prior.status,prior.updatedAt,userId]:[input.request_id,userId,'video','[]',Date.now(),...fields,userId];
    const reserved=await queryDataService(reserveVideoSql(decision==='reclaim'),params,'all');
    if(!reserved.rows.length){
      const current=await db.select().from(jobs).where(scope).get();
      const state=decidePriorJob(current,remoteId);
      if(current&&(state==='complete'||state==='resume')){
        return Response.json({id:current.id,status:current.status,message:'Existing generation resumed; no second submission.'},
          {status:state==='complete'?200:202,headers:{'Cache-Control':'no-store'}});
      }
      if(current&&state!=='reclaim')throw new ApiError('This request changed. Refresh before retrying.',409);
      throw new ApiError('The request could not enter the queue. Check for other active jobs or retry with a fresh request.',409);
    }
  }catch(e){if(e instanceof ApiError)throw e;throw new ApiError('The queue could not reserve this request. Refresh before retrying.',409);}
  const submitting=and(scope,eq(jobs.status,'submitting'));
  try {
    await claimGpuSession(userId,input.provider,input.auto_session_id,input.request_id,request);
  } catch(error) {
    await db.update(jobs).set({status:'failed',message:'The GPU session could not be claimed.',updatedAt:Date.now()}).where(submitting);
    throw error;
  }
  const upstreamSettings={...input,auto_session_id:undefined,owner_id:userId};
  const body=new FormData();body.set('settings',JSON.stringify(upstreamSettings));body.set('image',image);
  if(ending instanceof File)body.set('end_image',ending);
  try{
    const response=await videoProxy('api/generate',{method:'POST',body},true,input.provider);
    if(!response.headers.get('content-type')?.includes('text/event-stream'))throw new ApiError('The video proxy did not acknowledge the generation.',502);
    // The FastAPI wrapper starts a durable background task before returning the SSE headers.
    // We do not forward that long-running stream through a web serverless request.
    await db.update(jobs).set({status:'queued',updatedAt:Date.now()}).where(submitting);
    void response.body?.cancel().catch(()=>{});
    return Response.json({id:input.request_id,status:'queued',provider:input.provider,message:'Generation accepted. Poll this job for progress.'},{status:202,headers:{'Cache-Control':'no-store'}});
  }
  catch(e){
    const upstream=e instanceof ApiError?e.upstreamStatus??0:0;
    // A vanished job or a busy GPU means nothing was queued for this request ID,
    // so failing it is accurate and releases the active-job lock.
    const rejected=e instanceof ApiError&&[400,401,403,404,409,410,422,503].includes(upstream);
    const message=upstream===404||upstream===410?'The GPU no longer has this job. Start a new generation.':upstream===409?'Another generation is already active on this GPU. Wait for it to finish.':rejected?'The proxy rejected this request. Check connection and workflow settings.':'Submission is unconfirmed. Refresh the existing job before retrying.';
    await db.update(jobs).set({status:rejected?'failed':'uncertain',message,updatedAt:Date.now()}).where(submitting);
    throw e;
  }
}
