import {and,eq,sql} from 'drizzle-orm';
import {getDb} from '@/db';
import {jobs} from '@/db/schema';
import {owner,fail,ApiError} from '@/lib/server';
import {readPrivate,privateMediaBackend,ownsOutputKey,keepMediaEnabled,storePrivate} from '@/lib/storage';
import {MediaBudgetUnavailable} from '@/lib/media-budget.mts';
import {signMediaLink,verifyMediaLink} from '@/lib/media-links';
export const dynamic='force-dynamic';
export async function GET(request:Request,{params}:{params:Promise<{id:string;index:string}>}){
  try{
    const userId=await owner(),{id,index}=await params;
    if(!/^\d$/.test(index))throw new ApiError('Output not found.',404);
    const query=new URL(request.url).searchParams;
    if((query.has('expires')||query.has('sig'))&&!await verifyMediaLink(query,userId,id,index)){
      throw new ApiError('This download link is invalid or expired.',403);
    }
    const job=await getDb().select().from(jobs).where(and(eq(jobs.id,id),eq(jobs.userId,userId))).get();
    const media=job?JSON.parse(job.media)[Number(index)]:null;
    if(!ownsOutputKey(media?.key,userId,id))throw new ApiError('Output not found.',404);
    if((media.storage??'blob')!==privateMediaBackend())throw new ApiError('This file is stored in another Studio deployment.',409);
    const object=await readPrivate(media.key,request.headers.get('range'));
    if(!object||object.status===404)throw new ApiError('Output not found.',404);
    const headers=new Headers(object.headers);
    headers.set('Cache-Control','private, no-store');
    headers.set('X-Content-Type-Options','nosniff');
    // Unsatisfiable ranges can disclose the private object's size too. Keep
    // their responses under the same cache policy as successful playback.
    if(object.status===416)return new Response(null,{status:416,headers});
    const ext=typeof media.filename==='string'?media.filename.split('.').pop()?.replace(/[^a-z0-9]/gi,''):'mp4';
    headers.set('Content-Disposition',`${query.has('download')?'attachment':'inline'}; filename="joshbox-${id}.${ext||'mp4'}"`);
    return new Response(object.body,{status:object.status,headers});
  }catch(error){return fail(error instanceof MediaBudgetUnavailable?new ApiError(error.message,503):error);}
}

export async function POST(request:Request,{params}:{params:Promise<{id:string;index:string}>}){
  try{
    const userId=await owner(request),{id,index}=await params;
    if(new URL(request.url).searchParams.has('sign')){
      if(!/^[0-7]$/.test(index))throw new ApiError('Output not found.',404);
      const job=await getDb().select({media:jobs.media}).from(jobs)
        .where(and(eq(jobs.id,id),eq(jobs.userId,userId),eq(jobs.status,'complete'))).get();
      const media=job?JSON.parse(job.media)[Number(index)]:null;
      if(!ownsOutputKey(media?.key,userId,id)||media.storage!=='r2'||privateMediaBackend()!=='r2'){
        throw new ApiError('Output not found.',404);
      }
      const signed=await signMediaLink(userId,id,index);
      if(!signed)throw new ApiError('Signed downloads are disabled.',503);
      return Response.json(signed,{headers:{'Cache-Control':'private, no-store'}});
    }
    if(!keepMediaEnabled())throw new ApiError('Keeping videos is unavailable on this deployment.',503);
    if(!/^[0-7]$/.test(index))throw new ApiError('Output not found.',404);
    const db=getDb(),scope=and(eq(jobs.id,id),eq(jobs.userId,userId),eq(jobs.status,'complete'));
    const job=await db.select().from(jobs).where(scope).get();
    const media=job?JSON.parse(job.media)[Number(index)]:null;
    if(media?.kind!=='video'||media.storage!=='r2'||!ownsOutputKey(media.key,userId,id)){
      throw new ApiError('Output not found.',404);
    }
    const headers={'Cache-Control':'private, no-store'};
    const key='kept/'+userId+'/outputs/'+id+'/'+index+'.mp4';
    if(media.key===key)return Response.json({kept:true},{headers});
    const source=await readPrivate(media.key,null);
    if(!source?.body)throw new ApiError('This video has expired or is no longer available.',404);
    const bytes=Number(source.headers.get('content-length'));
    await storePrivate(key,source.body,'video/mp4',bytes);
    // The metered copy succeeded. Change just this entry, preserving concurrent
    // Keep operations on other outputs. Leave the original object untouched.
    const keyPath='$['+index+'].key',keepPath='$['+index+'].kept';
    const saved=await db.update(jobs).set({media:sql`json_set(${jobs.media}, ${keyPath}, ${key}, ${keepPath}, json('true'))`})
      .where(scope).returning({id:jobs.id}).get();
    if(!saved)throw new ApiError('Output not found.',404);
    return Response.json({kept:true},{headers});
  }catch(error){return fail(error instanceof MediaBudgetUnavailable?new ApiError(error.message,503):error);}
}
