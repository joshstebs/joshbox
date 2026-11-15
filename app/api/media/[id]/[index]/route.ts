import {and,eq} from 'drizzle-orm';
import {getDb} from '@/db';
import {jobs} from '@/db/schema';
import {owner,fail,ApiError} from '@/lib/server';
import {signedPrivateMediaUrl} from '@/lib/storage-vercel';
export const dynamic='force-dynamic';

/** Authorization remains on the app; video bytes are fetched from Blob CDN. */
export async function GET(request:Request,{params}:{params:Promise<{id:string;index:string}>}){
  try{
    const userId=await owner(),{id,index}=await params;
    if(!/^\\d$/.test(index))throw new ApiError('Output not found.',404);
    const job=await getDb().select().from(jobs).where(and(eq(jobs.id,id),eq(jobs.userId,userId))).get();
    const media=job?JSON.parse(job.media)[Number(index)]:null;
    if(!media?.key||typeof media.key!=='string'||!media.key.startsWith(userId+'/outputs/'+id+'/'))throw new ApiError('Output not found.',404);
    // The signed link is a 10-minute bearer capability. Never expose raw
    // write credentials or an unauthenticated permanent Blob address.
    const link=await signedPrivateMediaUrl(media.key,new URL(request.url).searchParams.has('download'));
    return new Response(null,{status:302,headers:{
      Location:link,
      'Cache-Control':'private, no-store',
      'Referrer-Policy':'no-referrer',
      'X-Content-Type-Options':'nosniff',
    }});
  }catch(error){return fail(error);}
}
