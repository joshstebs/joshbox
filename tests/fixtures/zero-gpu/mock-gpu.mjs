/** Test-only implementation of vast/app.py's authenticated HTTP contract.
 * This module is never imported by the application or a deployed Worker. */
import {createHash} from 'node:crypto';
import { readFileSync } from 'node:fs';

export function mockGpu(token, {autoCompleteAfterMs=0}={}) {
  const video = readFileSync(new URL('./sample.mp4', import.meta.url));
  const sha256=createHash('sha256').update(video).digest('hex');
  const jobs = new Map();
  const state = { online: true, submissions: 0, capabilityReads: 0, mediaReads: 0, failCopy: false, reject: 0,
    lostReceipt: false, malformedReceipt: false, mediaLengthOffset: 0, remoteStatus: 'running', power: 'running', powerCalls: [] };
  const workflow = { id: 'default', name: 'Staging test clip (no inference)', model: 'minimax_h3',
    mode: 'fast', ready: true, controls: ['width','height','frames','steps','seed'], fixed: {fps:24} };
  async function fetch(request) {
    if (request.headers.get('authorization') !== 'Bearer ' + token) return Response.json({detail:'Unauthorized'}, {status:401});
    const url = new URL(request.url);
    if (url.pathname === '/api/capabilities') state.capabilityReads++;
    if (!state.online || state.power !== 'running') return Response.json({detail:'Mock GPU offline'}, {status:503});
    const deployment=url.hostname.startsWith('gcp.')?'mock-gcp':url.hostname.startsWith('vast.')?'mock-vast':'mock-default';
    if (url.pathname === '/healthz') return Response.json({deployment});
    if (url.pathname === '/api/capabilities') return Response.json({connected:true, staging:true,queueCancellation:true,vramGiB:24,
      deployment,profiles:{minimax_h3:{fast:{ready:true,h3:true},quality:{ready:false}}}, workflows:[workflow], loras:[]});
    if (url.pathname === '/api/generate' && request.method === 'POST') {
      if (state.reject) return Response.json({detail:'Injected upstream refusal'}, {status:state.reject});
      const form = await request.formData();
      const input = JSON.parse(form.get('settings'));
      const image = form.get('image');
      if (!input.owner_id || !input.request_id || !image || image.size < 12) return Response.json({detail:'Missing owner or image'}, {status:422});
      // M3_V1 is Fast-only, including in this surrogate. No Quality graph is advertised.
      if (input.lora_id && (input.mode !== 'fast' || input.lora_id !== 'm3_v1')) return Response.json({detail:'LoRA unavailable for this mode'}, {status:422});
      if (state.waitBeforeAcceptance) await state.waitBeforeAcceptance;
      const existing = jobs.get(input.request_id);
      if (existing && existing.owner !== input.owner_id) return Response.json({detail:'Not found'}, {status:404});
      if (!existing) { state.submissions++; jobs.set(input.request_id, {owner:input.owner_id, input, imageBytes:image.size,acceptedAt:Date.now()}); }
      if (state.waitForReceipt) await state.waitForReceipt;
      if (state.lostReceipt) return Response.json({detail:'Receipt lost after acceptance'}, {status:500});
      if (state.malformedReceipt) return Response.json({status:'accepted'});
      return new Response('event: status\ndata: {"status":"queued"}\n\n', {headers:{'Content-Type':'text/event-stream'}});
    }
    const cancel = /^\/api\/jobs\/([^/]+)\/cancel$/.exec(url.pathname);
    if (cancel && request.method==='POST') {
      const job=jobs.get(cancel[1]);
      if(!job || job.owner!==url.searchParams.get('owner_id'))return Response.json({detail:'Not found'},{status:404});
      if(state.remoteStatus!=='queued')return Response.json({detail:'The job has started'},{status:409});
      job.cancelled=true;
      return Response.json({cancelled:true});
    }
    const match = /^\/api\/(jobs|media)\/([^/]+)(?:\/(\d+))?$/.exec(url.pathname);
    const job = match && jobs.get(match[2]);
    if (!job || job.owner !== url.searchParams.get('owner_id')) return Response.json({detail:'Not found'}, {status:404});
    const status=job.cancelled?'failed':state.remoteStatus==='running' && autoCompleteAfterMs>0 && Date.now()-job.acceptedAt>=autoCompleteAfterMs?'complete':state.remoteStatus;
    if (match[1] === 'jobs') return Response.json({status, step:1,total:4,
      message:state.remoteStatus==='failed'?'Injected render failure':undefined,
      media:status==='complete'?[{kind:'video',filename:'staging-sample.mp4',index:0,bytes:video.length,sha256}]:[]});
    state.mediaReads++;
    if (state.failCopy) return Response.json({detail:'Injected copy outage'}, {status:500});
    return new Response(state.corruptMedia?Buffer.alloc(video.length):video, {headers:{'Content-Type':'video/mp4','Content-Length':String(video.length+state.mediaLengthOffset)}});
  }
  return {state,jobs,video,fetch};
}
