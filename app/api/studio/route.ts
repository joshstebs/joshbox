import {keepMediaEnabled,privateMediaBackend} from '@/lib/storage';
import { desc,eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { characters,jobs } from '@/db/schema';
import { owner,fail,visibleJob } from '@/lib/server';
export const dynamic='force-dynamic';
export async function GET(){try{
  const id=await owner();const db=getDb();
  const [people,recent]=await Promise.all([
    db.select().from(characters).where(eq(characters.userId,id)).orderBy(desc(characters.createdAt)).limit(100),
    db.select().from(jobs).where(eq(jobs.userId,id)).orderBy(desc(jobs.createdAt)).limit(100),
  ]);
  return Response.json({characters:people.map(person=>({id:person.id,name:person.name,description:person.description,createdAt:person.createdAt})),jobs:recent.map(visibleJob),mediaBackend:privateMediaBackend(),mediaKeepEnabled:keepMediaEnabled()},{headers:{'Cache-Control':'no-store'}});
}catch(e){return fail(e);}}
