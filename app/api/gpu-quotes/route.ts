
import {gpuComparison} from '@/lib/gpu-markets';
import {fail, owner} from '@/lib/server';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    await owner();
    return Response.json(await gpuComparison(request), {headers: {'Cache-Control': 'private, no-store'}});
  } catch (error) {
    return fail(error);
  }
}
