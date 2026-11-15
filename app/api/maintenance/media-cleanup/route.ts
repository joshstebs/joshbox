import {del} from '@vercel/blob';
import {and,eq,lt,or} from 'drizzle-orm';
import {getDb} from '@/db';
import {jobs} from '@/db/schema';
import {cleanupPlan,retentionDays} from '@/lib/media-retention.mts';

export const dynamic='force-dynamic';
export const maxDuration=60;

/**
 * Cron is fail-closed and disabled until specifically approved in deployment
 * settings. No deletion is possible without BOTH CRON_SECRET and the enabled
 * toggle. The job owner can preserve any output through /api/preserve/:id.
 */
export async function GET(request:Request) {
  const secret=process.env.CRON_SECRET;
  if (!secret || request.headers.get('authorization')!==`Bearer ${secret}`) {
    return Response.json({error:'Unauthorized'},{status:401});
  }
  if (process.env.JOSHBOX_MEDIA_CLEANUP_ENABLED !== 'true') {
    return Response.json({enabled:false,deleted:0},{headers:{'Cache-Control':'no-store'}});
  }
  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    return Response.json({error:'Private storage is unavailable'},{status:503});
  }
  const now=Date.now();
  const days=retentionDays(process.env.JOSHBOX_MEDIA_RETENTION_DAYS);
  const cutoff=now-days*86400000;
  const db=getDb();
  // A terminated invocation may have left an unfinished claim. Reclaim only
  // after 30 minutes; deletion is idempotent and keys are rechecked.
  await db.update(jobs).set({status:'complete'}).where(and(
    eq(jobs.status,'cleanup'),lt(jobs.updatedAt,now-30*60_000)));
  const candidates=await db.select().from(jobs)
    .where(and(eq(jobs.status,'complete'),lt(jobs.createdAt,cutoff),lt(jobs.updatedAt,cutoff)))
    .limit(25);
  let deleted=0,completedJobs=0,failedJobs=0,skipped=0;
  for (const job of candidates) {
    const plan=cleanupPlan(job,now,days);
    if (!plan) { skipped++; continue; }
    // Lock the exact state to serialize against user preservation changes.
    const claimed=await db.update(jobs).set({status:'cleanup',updatedAt:Date.now()})
      .where(and(eq(jobs.id,job.id),eq(jobs.userId,job.userId),
        eq(jobs.status,'complete'),eq(jobs.media,job.media),
        eq(jobs.updatedAt,job.updatedAt))).returning().get();
    if (!claimed) { skipped++; continue; }
    try {
      for (const key of plan.keys) { await del(key); deleted++; }
      await db.update(jobs).set({media:JSON.stringify(plan.remaining),
        status:'complete',updatedAt:Date.now()}).where(and(
        eq(jobs.id,job.id),eq(jobs.userId,job.userId),eq(jobs.status,'cleanup')));
      completedJobs++;
    } catch {
      failedJobs++;
      // Keep the remaining index and allow a later idempotent retry. If some
      // keys were already deleted, the next pass will reconcile them.
      await db.update(jobs).set({status:'complete',updatedAt:job.updatedAt})
        .where(and(eq(jobs.id,job.id),eq(jobs.userId,job.userId),eq(jobs.status,'cleanup')));
    }
  }
  console.info('[joshbox] media retention', {completedJobs,deleted,failedJobs,skipped,days});
  return Response.json({enabled:true,completedJobs,deleted,failedJobs,skipped,days},
    {headers:{'Cache-Control':'no-store'}});
}
