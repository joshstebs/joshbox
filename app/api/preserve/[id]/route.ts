import { and, eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { jobs } from '@/db/schema';
import { owner, fail, ApiError } from '@/lib/server';
export const dynamic = 'force-dynamic';

/** Explicit opt-in to indefinite retention for individual gallery outputs. */
export async function POST(request: Request, {params}: {params: Promise<{id:string}>}) {
  try {
    const userId = await owner(request), {id} = await params;
    const input = await request.json() as {index?:unknown;keep?:unknown};
    if (!Number.isInteger(input.index) || Number(input.index)<0 || Number(input.index)>7 || typeof input.keep !== 'boolean') {
      throw new ApiError('Choose a valid saved output.',400);
    }
    const db=getDb(), scope=and(eq(jobs.id,id),eq(jobs.userId,userId),eq(jobs.status,'complete'));
    const job=await db.select().from(jobs).where(scope).get();
    if (!job) throw new ApiError('Saved output not found.',404);
    const media=JSON.parse(job.media) as {key?:string;keep?:boolean}[];
    const index=Number(input.index);
    if (!Array.isArray(media)||!media[index]?.key||!media[index].key?.startsWith(userId+'/outputs/'+id+'/')) {
      throw new ApiError('Saved output not found.',404);
    }
    media[index]={...media[index],keep:input.keep};
    // Optimistic compare prevents accidental overwrite of concurrent changes.
    const changed=await db.update(jobs).set({media:JSON.stringify(media),updatedAt:Date.now()})
      .where(and(scope,eq(jobs.media,job.media))).returning().get();
    if (!changed) throw new ApiError('The gallery changed. Refresh and try again.',409);
    return Response.json({kept:input.keep},{headers:{'Cache-Control':'no-store'}});
  } catch(e) { return fail(e); }
}
