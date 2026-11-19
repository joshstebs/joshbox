import { MediaBudgetUnavailable } from '../../../lib/media-budget.mts';
import { readMeteredMedia, writeMeteredMedia, type MediaBindings } from '../../../lib/storage-r2.mts';

export default {
  async fetch(request: Request, env: {MEDIA_BUDGET: MediaBindings['budget']; MEDIA_BUCKET: MediaBindings['bucket']}) {
    const key = 'owner/outputs/fixture.mp4';
    const bindings = {budget: env.MEDIA_BUDGET, bucket: env.MEDIA_BUCKET};
    try {
      if (request.method === 'PUT' && request.body) {
        await writeMeteredMedia(bindings, key, request.body, 'video/mp4', Number(request.headers.get('content-length')));
        return new Response(null, {status: 204});
      }
      if (request.method === 'GET') {
        return await readMeteredMedia(bindings, key, request.headers.get('range')) ?? new Response(null, {status: 404});
      }
      return new Response(null, {status: 405});
    } catch (error) {
      if (error instanceof MediaBudgetUnavailable) return new Response(error.message, {status: 503});
      throw error;
    }
  },
};
