import {z} from 'zod';
import {and,eq} from 'drizzle-orm';
import {getDb} from '@/db';
import {jobs} from '@/db/schema';
import {owner,fail,ApiError} from '@/lib/server';
import {videoProxy,videoJobRemoteId} from '@/lib/video-proxy';
import {isExpired} from '@/lib/job-state.mts';
// Vercel buffers the whole multipart body inside the function, and the platform
// rejects bodies above ~4.5 MB before our handler runs. Keep the cap below that
// so the user gets a real message instead of a platform error page.
const MAX_UPLOAD_BYTES=4_000_000;
const schema=z.object({request_id:z.string().uuid(),provider:z.enum(['default','gcp','vast']).default('default'),workflow_id:z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).default('default'),lora_id:z.string().regex(/^[a-z0-9_-]{0,64}$/).default(''),lora_strength:z.number().min(0).max(2).default(1),model:z.enum(['minimax_h3','wan22_14b','wan22_5b','ltx13b','hunyuan15']).default('minimax_h3'),prompt:z.string().trim().min(8).max(3000),negative:z.string().max(1500).default(''),mode:z.enum(['quality','fast']),width:z.number().int().min(256).max(2048),height:z.number().int().min(256).max(2048),frames:z.number().int().min(5).max(362),fps:z.number().int().min(1).max(60),steps:z.number().int().min(1).max(100),motion_bucket:z.number().int().min(0).max(255),motion_scale:z.number().min(0).max(10),seed:z.number().int().min(0).max(2147483647),extend_job_id:z.string().uuid().optional(),extend_index:z.number().int().min(0).max(7).optional()});
export async function POST(request:Request){try{
  const userId=await owner(request);
  if(Number(request.headers.get('content-length'))>MAX_UPLOAD_BYTES+400_000)throw new ApiError('Choose an image smaller than 4 MB.',413);
  const form=await request.formData();const raw=form.get('settings');if(typeof raw!=='string'||raw.length>16000)throw new ApiError('Check the generation settings.');
  const input=schema.parse(JSON.parse(raw));const image=form.get('image');if(!(image instanceof File)||image.size>MAX_UPLOAD_BYTES||image.size<12)throw new ApiError('Choose a PNG, JPG, or WebP image smaller than 4 MB.',413);
  const remoteId=videoJobRemoteId(input.provider,input.request_id);const db=getDb(),scope=and(eq(jobs.id,input.request_id),eq(jobs.userId,userId));
  if(input.extend_job_id){const parent=await db.select().from(jobs).where(and(eq(jobs.id,input.extend_job_id),eq(jobs.userId,userId))).get();if(parent?.status!=='complete'||JSON.parse(parent.media)[input.extend_index??0]?.kind!=='video')throw new ApiError('Choose a saved video from your own gallery.',404);}
  const prior=await db.select().from(jobs).where(scope).get();if(prior&&prior.remoteId!==remoteId)throw new ApiError('This request ID belongs to another job.',409);
  if(prior?.status==='complete')return Response.json({id:prior.id,status:'complete',message:'Already saved in your gallery.'},{headers:{'Cache-Control':'no-store'}});
  if(prior?.status==='failed')throw new ApiError('This request already failed. Review the settings and use a new request ID.',409);
  // A wedged submission must not block the account forever: expire it and ask
  // for a fresh request ID instead of resuming something the GPU forgot.
  if(prior&&isExpired(prior.status,prior.updatedAt)){
    await db.update(jobs).set({status:'failed',message:'The previous attempt expired before the GPU confirmed it.',updatedAt:Date.now()}).where(scope);
    throw new ApiError('The previous attempt expired. Start a new generation.',409);
  }
  // Never re-submit a known request ID: the GPU could already be rendering it.
  if(prior)return Response.json({id:prior.id,status:prior.status,message:'Existing generation resumed; no second submission.'},{status:202,headers:{'Cache-Control':'no-store'}});
  try{await db.insert(jobs).values({id:input.request_id,userId,kind:'video',prompt:input.prompt,negative:input.negative,mode:input.mode,aspect:input.width>input.height?'landscape':input.width<input.height?'portrait':'square',seed:input.seed,duration:null,parentJobId:input.extend_job_id??null,remoteId,status:'submitting',media:'[]',createdAt:Date.now(),updatedAt:Date.now()});}catch{throw new ApiError('An active generation already exists. Check its status before starting another.',409);}
  const body=new FormData();body.set('settings',JSON.stringify({...input,owner_id:userId}));body.set('image',image);
  try{
    const response=await videoProxy('api/generate',{method:'POST',body},true,input.provider);
    if(!response.headers.get('content-type')?.includes('text/event-stream'))throw new ApiError('The video proxy did not acknowledge the generation.',502);
    // The FastAPI wrapper starts a durable background task before returning the SSE headers.
    // We do not forward that long-running stream through a web serverless request.
    await db.update(jobs).set({status:'queued',updatedAt:Date.now()}).where(scope);
    void response.body?.cancel().catch(()=>{});
    return Response.json({id:input.request_id,status:'queued',provider:input.provider,message:'Generation accepted. Poll this job for progress.'},{status:202,headers:{'Cache-Control':'no-store'}});
  }
  catch(e){
    const upstream=e instanceof ApiError?e.upstreamStatus??0:0;
    // A vanished job or a busy GPU means nothing was queued for this request ID,
    // so failing it is accurate and releases the active-job lock.
    const rejected=e instanceof ApiError&&[400,401,403,404,409,410,422,503].includes(upstream);
    const message=upstream===404||upstream===410?'The GPU no longer has this job. Start a new generation.':upstream===409?'Another generation is already active on this GPU. Wait for it to finish.':rejected?'The proxy rejected this request. Check connection and workflow settings.':'Submission is unconfirmed. Refresh the existing job before retrying.';
    await db.update(jobs).set({status:rejected?'failed':'uncertain',message,updatedAt:Date.now()}).where(scope);
    throw e;
  }
}catch(e){return fail(e);}}
