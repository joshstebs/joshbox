import {z} from 'zod';
import {owner,fail} from '@/lib/server';
import {recommendProvider} from '@/lib/gpu-orchestration';

export const dynamic='force-dynamic';
const id=z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
const query=z.object({
  model:id,mode:z.enum(['fast','quality']),workflow:id.default('default'),lora:id.optional(),
  minVramGiB:z.coerce.number().finite().min(0).max(192).default(0),
  minutes:z.coerce.number().finite().min(1).max(120),
  inputGiB:z.coerce.number().finite().min(0).max(1).default(.004),
  outputGiB:z.coerce.number().finite().min(0).max(10).default(.02),
});

export async function GET(request:Request){
  try{
    await owner();
    const requirements=query.parse(Object.fromEntries(new URL(request.url).searchParams));
    return Response.json(await recommendProvider(request,requirements),{headers:{'Cache-Control':'private, no-store'}});
  }catch(error){return fail(error);}
}
