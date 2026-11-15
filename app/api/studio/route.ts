import { desc,eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { characters,jobs } from '@/db/schema';
import { owner,fail,visibleJob } from '@/lib/server';
import { videoProxy,configuredVideoProviders,parseVideoProvider } from '@/lib/video-proxy';
export const dynamic='force-dynamic';
type Mode={ready?:boolean;h3?:boolean};
type Capabilities={connected?:boolean;profiles?:Record<string,Record<string,Mode>>};
// The studio defaults to MiniMax H3; readiness must describe a model that can
// actually render, not one hardcoded profile.
const PREFERRED=['minimax_h3','wan22_14b','wan22_5b','ltx13b','hunyuan15'];
export async function GET(request:Request){try{
  const query=new URL(request.url).searchParams;
  const rawOffset=Number(query.get('offset')??0);
  const offset=Number.isSafeInteger(rawOffset)&&rawOffset>=0&&rawOffset<=5000?rawOffset:0;
  const limit=24;
  const id=await owner();const db=getDb();
  const provider=parseVideoProvider(Object.entries(configuredVideoProviders()).find(([,configured])=>configured)?.[0]);
  const [people,recent,capabilities]=await Promise.all([
    db.select().from(characters).where(eq(characters.userId,id)).orderBy(desc(characters.createdAt)).limit(100),
    db.select().from(jobs).where(eq(jobs.userId,id)).orderBy(desc(jobs.createdAt)).limit(limit+1).offset(offset),
    videoProxy('api/capabilities',{},false,provider).then(response=>response.json() as Promise<Capabilities>).catch(()=>null),
  ]);
  const connected=capabilities?.connected===true;
  const profiles=capabilities?.profiles??{};
  const isReady=(model:string)=>profiles[model]?.quality?.ready===true||profiles[model]?.fast?.ready===true;
  const model=PREFERRED.find(isReady)??null;
  const quality=model?profiles[model]?.quality?.ready===true:false;
  const fast=model?profiles[model]?.fast?.ready===true:false;
  const h3=profiles.minimax_h3?.quality?.h3===true||profiles.minimax_h3?.fast?.h3===true;
  const video={ready:model!==null,model,duration:false,aspect:true,fast,quality,h3};
  return Response.json({characters:people.map(person=>({id:person.id,name:person.name,description:person.description,createdAt:person.createdAt})),jobs:recent.slice(0,limit).map(visibleJob),hasMore:recent.length>limit,connection:{configured:connected,imageReady:false,videoReady:connected&&video.ready,video}},{headers:{'Cache-Control':'no-store'}});
}catch(e){return fail(e);}}
