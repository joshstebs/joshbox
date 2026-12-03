import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {readFile,mkdir} from 'node:fs/promises';
import {chromium,expect} from '@playwright/test';
import {createLocalStage} from '../../scripts/local-gpu-stage.mjs';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jS4sAAAAASUVORK5CYII=','base64');
const digest=value=>createHash('sha256').update(value).digest('hex');

test('real built Worker and mobile studio with zero GPU/cloud costs', {timeout:180000}, async t=>{
  const stage=await createLocalStage({keepMedia:true});
  t.after(()=>stage.close());
  await mkdir('test-results',{recursive:true});
  const token=await stage.sign();
  const headers={'cf-access-jwt-assertion':token,Origin:stage.url};
  const call=(path,init={})=>fetch(stage.url+path,{...init,headers:{...headers,...init.headers}});
  const poll=id=>call('/api/video/jobs/'+id);
  const settings=(id,overrides={})=>({request_id:id,provider:'default',model:'minimax_h3',workflow_id:'default',
    prompt:'A colourful test scene moves slowly.',negative:'',mode:'fast',width:768,height:768,frames:124,fps:24,
    steps:4,motion_bucket:127,motion_scale:1,seed:42,...overrides});
  const submit=(id,overrides={},init={})=>{
    const form=new FormData();form.set('settings',JSON.stringify(settings(id,overrides)));
    form.set('image',new File([png],'input.png',{type:'image/png'}));
    return call('/api/generate',{method:'POST',body:form,...init});
  };
  const clear=async()=>{
    await stage.db.prepare('DELETE FROM jobs').run();stage.gpu.jobs.clear();
    Object.assign(stage.gpu.state,{online:true,reject:0,failCopy:false,lostReceipt:false,malformedReceipt:false,mediaLengthOffset:0,remoteStatus:'running',power:'running'});
    await stage.budget.prepare('UPDATE joshbox_media_budget SET enabled=1').run();
  };

  await t.test('signed authentication, owner checks and same-origin writes',async()=>{
    assert.equal((await fetch(stage.url+'/api/studio')).status,401);
    for(const bad of [token.slice(0,-8)+'invalid!',await stage.sign({email:'intruder@joshbox.test'}),
      await stage.sign({}, {audience:'wrong-stage'}),await stage.sign({}, {expires:1})]) {
      assert.equal((await call('/api/studio',{headers:{'cf-access-jwt-assertion':bad}})).status,401);
    }
    assert.equal((await fetch(stage.url+'/api/studio',{headers:{'cf-access-authenticated-user-email':'owner@joshbox.test'}})).status,401);
    assert.equal((await submit(randomUUID(),{},{headers:{Origin:'https://attacker.test'}})).status,403);
    assert.equal(stage.gpu.state.submissions,0);
    assert.equal((await call('/api/connection?provider=default')).status,200);
  });

  await t.test('upload, receipt, idempotency, polling, private archive and offline playback',async()=>{
    const id=randomUUID(),before=stage.gpu.state.submissions;
    const receipts=await Promise.all([submit(id),submit(id)]);
    for(const accepted of receipts){
      assert.equal(accepted.status,202,await accepted.clone().text());
      assert.equal((await accepted.json()).id,id);
    }
    assert.equal(stage.gpu.state.submissions,before+1);
    assert.equal(stage.gpu.jobs.get(id).imageBytes,png.length);
    assert.equal((await (await poll(id)).json()).status,'running');
    const queued=[randomUUID(),randomUUID()];
    assert.deepEqual(await Promise.all(queued.map(async id=>(await submit(id)).status)),[202,202]);
    assert.equal((await submit(randomUUID())).status,409);
    assert.equal(stage.gpu.state.submissions,before+3);
    const otherToken=await stage.sign({}, {subject:'another-owner'});
    for(const path of ['/api/video/jobs/'+id,'/api/media/'+id+'/0'])assert.equal((await call(path,{headers:{'cf-access-jwt-assertion':otherToken}})).status,404);
    stage.gpu.state.remoteStatus='complete';
    const saved=await (await poll(id)).json();assert.equal(saved.status,'complete');
    assert.equal(saved.media[0].storage,'r2');assert.equal(saved.media[0].key,undefined);
    const object=await stage.bucket.get('temporary/access:owner/outputs/'+id+'/0.mp4');
    assert.equal(digest(Buffer.from(await object.arrayBuffer())),digest(stage.gpu.video));
    stage.gpu.state.online=false;
    const capabilityReads=stage.gpu.state.capabilityReads;
    const gallery=await (await call('/api/studio')).json();assert.ok(gallery.jobs.some(job=>job.id===id&&job.status==='complete'));
    assert.equal(stage.gpu.state.capabilityReads,capabilityReads);
    assert.equal((await (await poll(id)).json()).status,'complete');
    const media='/api/media/'+id+'/0';
    const range=await call(media,{headers:{Range:'bytes=100-299'}});
    assert.equal(range.status,206);assert.equal(range.headers.get('content-range'),'bytes 100-299/'+stage.gpu.video.length);
    assert.deepEqual(Buffer.from(await range.arrayBuffer()),stage.gpu.video.subarray(100,300));
    const suffix=await call(media,{headers:{Range:'bytes=-12'}});assert.equal(suffix.status,206);
    assert.deepEqual(Buffer.from(await suffix.arrayBuffer()),stage.gpu.video.subarray(-12));
    for(const value of ['bytes=999999999-','bytes=50-20','bytes=0-3,8-10','bytes=-0']){
      const invalid=await call(media,{headers:{Range:value}});assert.equal(invalid.status,416);
      assert.equal(invalid.headers.get('cache-control'),'private, no-store');
    }
    const download=await call(media+'?download');assert.equal(download.status,200);
    assert.match(download.headers.get('content-disposition'),/^attachment;/);
    assert.match(download.headers.get('cache-control'),/private, no-store/);
    assert.equal(digest(Buffer.from(await download.arrayBuffer())),digest(stage.gpu.video));
    const signed=await (await call(media+'?sign',{method:'POST'})).json();
    assert.match(signed.url,/download=1&expires=\d+&sig=[a-f0-9]{64}$/);
    assert.equal((await call(signed.url,{headers:{Range:'bytes=0-11'}})).status,206);
    assert.equal((await fetch(stage.url+signed.url)).status,401);
    assert.equal((await call(signed.url,{headers:{'cf-access-jwt-assertion':otherToken}})).status,403);
    assert.equal((await call(signed.url.replace(/sig=./,'sig=z'))).status,403);
    assert.equal((await call(signed.url.replace(/expires=\d+/,'expires=0'))).status,403);
    assert.equal((await fetch(stage.url+media)).status,401);
    assert.equal((await call(media,{headers:{'cf-access-jwt-assertion':otherToken}})).status,404);
    assert.equal((await call(media,{method:'POST',headers:{'cf-access-jwt-assertion':otherToken}})).status,404);
    assert.equal((await call(media,{method:'POST',headers:{Origin:'https://other.example'}})).status,403);
    assert.deepEqual(await (await call(media,{method:'POST'})).json(),{kept:true});
    assert.deepEqual(await (await call(media,{method:'POST'})).json(),{kept:true});
    assert.ok(await stage.bucket.get('temporary/access:owner/outputs/'+id+'/0.mp4'));
    assert.ok(await stage.bucket.get('kept/access:owner/outputs/'+id+'/0.mp4'));
    assert.equal((await (await call('/api/studio')).json()).jobs.find(job=>job.id===id).media[0].kept,true);
    assert.equal(digest(Buffer.from(await (await call(media)).arrayBuffer())),digest(stage.gpu.video));
  });

  await t.test('failed archive retries without a second generation',async()=>{
    await clear();const id=randomUUID(),before=stage.gpu.state.submissions;
    assert.equal((await submit(id)).status,202);
    Object.assign(stage.gpu.state,{remoteStatus:'complete',failCopy:true});
    assert.equal((await poll(id)).status,502);
    assert.equal((await stage.db.prepare('SELECT status FROM jobs WHERE id=?').bind(id).first()).status,'saving');
    stage.gpu.state.failCopy=false;
    assert.equal((await (await poll(id)).json()).status,'complete');
    assert.equal(stage.gpu.state.submissions,before+1);
  });

  await t.test('lost receipt recovery, vanished job and explicit release',async()=>{
    await clear();let id=randomUUID();stage.gpu.state.lostReceipt=true;
    assert.equal((await submit(id)).status,502);
    assert.equal((await stage.db.prepare('SELECT status FROM jobs WHERE id=?').bind(id).first()).status,'uncertain');
    const before=stage.gpu.state.submissions;
    assert.equal((await submit(id)).status,202);assert.equal(stage.gpu.state.submissions,before);
    stage.gpu.state.remoteStatus='complete';assert.equal((await (await poll(id)).json()).status,'complete');
    await clear();id=randomUUID();assert.equal((await submit(id)).status,202);
    stage.gpu.jobs.delete(id);assert.equal((await (await poll(id)).json()).status,'failed');
    id=randomUUID();assert.equal((await submit(id)).status,202);
    assert.equal((await (await call('/api/video/jobs/'+id,{method:'POST'})).json()).status,'failed');
    assert.equal((await submit(randomUUID())).status,202);
  });

  await t.test('a missing GPU receipt during submission and after a lost reply does not fail the job',async()=>{
    await clear();
    const id=randomUUID();
    let accept;
    stage.gpu.state.waitBeforeAcceptance=new Promise(resolve=>{accept=resolve;});
    stage.gpu.state.lostReceipt=true;
    const receipt=submit(id);
    try {
      await expect.poll(async()=>(await stage.db.prepare('SELECT status FROM jobs WHERE id=?').bind(id).first())?.status).toBe('submitting');
      await stage.db.prepare('UPDATE jobs SET updated_at=? WHERE id=?').bind(Date.now()-61_000,id).run();
      assert.equal((await (await poll(id)).json()).status,'submitting');
    } finally {
      accept();
      stage.gpu.state.waitBeforeAcceptance=null;
    }
    assert.equal((await receipt).status,502);
    const remote=stage.gpu.jobs.get(id);
    stage.gpu.jobs.delete(id);
    assert.equal((await (await poll(id)).json()).status,'uncertain');
    stage.gpu.jobs.set(id,remote);
    stage.gpu.state.remoteStatus='complete';
    assert.equal((await (await poll(id)).json()).status,'complete');
  });

  await t.test('queued cancellation is owner scoped and leaves a running job untouched',async()=>{
    await clear();
    const active=randomUUID(),waiting=randomUUID();
    assert.equal((await submit(active)).status,202);
    assert.equal((await poll(active)).status,200);
    assert.equal((await submit(waiting)).status,202);
    const cancel=id=>'/api/video/jobs/'+id+'?cancel';
    assert.equal((await call(cancel(active),{method:'POST'})).status,409);
    assert.equal((await call(cancel(waiting),{method:'POST'})).status,409);
    stage.gpu.state.remoteStatus='queued';
    const otherToken=await stage.sign({}, {subject:'another-owner'});
    assert.equal((await call(cancel(waiting),{method:'POST',headers:{'cf-access-jwt-assertion':otherToken}})).status,404);
    const cancelled=await call(cancel(waiting),{method:'POST'});
    assert.equal(cancelled.status,200,await cancelled.clone().text());
    assert.equal((await cancelled.json()).status,'failed');
    assert.equal(stage.gpu.jobs.get(waiting).cancelled,true);
    assert.equal(stage.gpu.jobs.get(active).cancelled,undefined);
  });

  await t.test('malformed receipt remains recoverable and concurrent polls archive once',async()=>{
    await clear();const id=randomUUID();stage.gpu.state.malformedReceipt=true;
    assert.equal((await submit(id)).status,502);
    assert.equal((await stage.db.prepare('SELECT status FROM jobs WHERE id=?').bind(id).first()).status,'uncertain');
    stage.gpu.state.remoteStatus='complete';const before=stage.gpu.state.mediaReads;
    const results=await Promise.all([poll(id),poll(id),poll(id)]);
    assert.ok((await Promise.all(results.map(r=>r.json()))).some(j=>j.status==='complete'));
    assert.equal((await (await poll(id)).json()).status,'complete');
    assert.equal(stage.gpu.state.mediaReads,before+1);
  });

  await t.test('short transfer cannot become a saved video; next copy recovers',async()=>{
    await clear();const id=randomUUID();assert.equal((await submit(id)).status,202);
    Object.assign(stage.gpu.state,{remoteStatus:'complete',mediaLengthOffset:12});
    assert.equal((await poll(id)).status,502);
    assert.equal((await stage.db.prepare('SELECT status FROM jobs WHERE id=?').bind(id).first()).status,'saving');
    stage.gpu.state.mediaLengthOffset=0;
    assert.equal((await (await poll(id)).json()).status,'complete');
  });

  await t.test('checksum failure is retryable and a completed private copy survives a lost D1 commit',async()=>{
    await clear();
    const id=randomUUID(), key='temporary/access:owner/outputs/'+id+'/0.mp4';
    assert.equal((await submit(id)).status,202);
    Object.assign(stage.gpu.state,{remoteStatus:'complete',corruptMedia:true});
    try { assert.equal((await poll(id)).status,502); }
    finally { stage.gpu.state.corruptMedia=false; }
    assert.equal(await stage.bucket.head(key),null);
    const saved=await (await poll(id)).json();
    assert.equal(saved.status,'complete');
    // Recreate the D1 state if the commit after R2 had been interrupted.
    await stage.db.prepare("UPDATE jobs SET status='archiving',updated_at=? WHERE id=?")
      .bind(Date.now()-181000,id).run();
    const before=stage.gpu.state.mediaReads;
    stage.gpu.state.online=false;
    assert.equal((await (await poll(id)).json()).status,'complete');
    assert.equal(stage.gpu.state.mediaReads,before);
  });

  await t.test('refusals, Fast-only LoRA, expiry, failed render and closed storage budget',async()=>{
    for(const reject of [401,409,422,503]){
      await clear();stage.gpu.state.reject=reject;const id=randomUUID();
      assert.ok([409,422,502].includes((await submit(id)).status));
      assert.equal((await stage.db.prepare('SELECT status FROM jobs WHERE id=?').bind(id).first()).status,'failed');
    }
    await clear();assert.equal((await submit(randomUUID(),{lora_id:'m3_v1',mode:'quality'})).status,422);
    await clear();let id=randomUUID();assert.equal((await submit(id)).status,202);
    stage.gpu.state.remoteStatus='failed';assert.equal((await (await poll(id)).json()).status,'failed');
    await clear();id=randomUUID();assert.equal((await submit(id)).status,202);
    await stage.db.prepare('UPDATE jobs SET updated_at=0,created_at=0 WHERE id=?').bind(id).run();
    assert.equal((await (await poll(id)).json()).status,'failed');
    await clear();await stage.budget.prepare('UPDATE joshbox_media_budget SET enabled=0').run();
    const before=stage.gpu.state.submissions;assert.equal((await submit(randomUUID())).status,503);
    assert.equal(stage.gpu.state.submissions,before);
  });

  await t.test('Vast routes refuse an unfunded start and preserve the unfinished-job stop guard',async()=>{
    await clear();stage.gpu.state.power='stopped';
    const change=action=>call('/api/instances',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({provider:'vast',action,confirm:'vast:'+action})});
    assert.equal((await change('start')).status,409);
    assert.equal(stage.gpu.state.power,'stopped');
    stage.gpu.state.power='running';
    const id=randomUUID();assert.equal((await submit(id,{provider:'vast'})).status,202);
    assert.equal((await change('stop')).status,409);
    await call('/api/video/jobs/'+id,{method:'POST'});
    assert.equal((await change('stop')).status,200);assert.equal(stage.gpu.state.power,'stopped');
    assert.equal((await call('/api/connection?provider=vast')).status,502);
    assert.equal((await change('start')).status,409);
    assert.deepEqual(stage.gpu.state.powerCalls,['stopped']);
  });

  await t.test('GCP signed control requests refuse unfunded starts and status reads never stop an instance',async()=>{
    await clear();const change=action=>call('/api/instances',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({provider:'gcp',action,confirm:'gcp:'+action})});
    stage.gcp.seconds=7200;assert.equal((await change('start')).status,409);assert.equal(stage.gcp.calls.length,0);
    stage.gcp.seconds=5400;assert.equal((await change('start')).status,409);assert.equal(stage.gcp.status,'TERMINATED');
    assert.equal((await change('start')).status,409);
    stage.gcp.status='RUNNING';stage.gcp.startedAt=new Date().toISOString();
    const id=randomUUID();assert.equal((await submit(id,{provider:'gcp'})).status,202);
    assert.equal((await change('stop')).status,409);
    // Stale work cannot keep the spend ceiling open forever.
    await stage.db.prepare('UPDATE jobs SET updated_at=0,created_at=0 WHERE id=?').bind(id).run();
    assert.equal((await change('stop')).status,200);
    stage.gcp.status='RUNNING';stage.gcp.startedAt=new Date(Date.now()-3*3600000).toISOString();
    const auto=await (await call('/api/instances?provider=gcp')).json();
    assert.equal(auto.status,'RUNNING');assert.equal(stage.gcp.status,'RUNNING');
    stage.gcp.reject=true;assert.equal((await call('/api/instances?provider=gcp')).status,502);stage.gcp.reject=false;
    assert.deepEqual(stage.gcp.calls,['stop']);
  });

  await t.test('existing-provider selection matches workflow, memory and complete rates without making changes',async()=>{
    await clear();
    stage.gcp.status='RUNNING';
    const url='/api/gpu-orchestration?model=minimax_h3&mode=fast&minutes=20&minVramGiB=24';
    const result=await (await call(url)).json();
    assert.equal(result.recommended,'gcp');
    assert.ok(result.candidates.find(item=>item.provider==='gcp').estimatedUsd < result.candidates.find(item=>item.provider==='vast').estimatedUsd);
    assert.equal((await (await call(url.replace('=24','=48'))).json()).recommended,null);
    assert.equal((await (await call(url+'&lora=m3_v1')).json()).recommended,null);
    assert.equal((await fetch(stage.url+url)).status,401);
    assert.deepEqual(stage.gcp.calls,['stop']);
  });

  await t.test('HMCC read token exposes owned queue telemetry and cannot control the GPU or access Studio',async()=>{
    await clear();
    const id=randomUUID();
    assert.equal((await submit(id,{provider:'vast'})).status,202);
    await poll(id);
    const url=stage.url+'/api/ops/v1/status';
    assert.equal((await fetch(url)).status,401);
    const creds={Authorization:'Bearer '+stage.opsToken};
    assert.equal((await fetch(stage.url+'/api/studio',{headers:creds})).status,401);
    assert.equal((await fetch(stage.url+'/api/instances',{method:'POST',headers:creds})).status,401);
    const report=await (await fetch(url,{headers:creds})).json();
    assert.equal(report.version,1);
    assert.equal(report.queue[0].id,id);
    assert.deepEqual(report.queue[0].progress,{step:1,total:4});
    assert.ok(report.providers.every(provider=>provider.actualUsd===null));
    assert.equal(report.storage.basis,'cumulative-reservations');
    assert.equal(JSON.stringify(report).includes('A colourful test scene'),false);
  });

  const browser=await chromium.launch({headless:true});t.after(()=>browser.close());
  for(const viewport of [{width:320,height:568},{width:360,height:740},{width:390,height:844},{width:412,height:915},{width:740,height:360}]) {
    await t.test(`mobile ${viewport.width}x${viewport.height}: real upload → reload → archive → seek → offline download`,async()=>{
      await clear();const before=stage.gpu.state.submissions;
      const context=await browser.newContext({viewport,isMobile:true,hasTouch:true,acceptDownloads:true});
      await context.addCookies([{name:'CF_Authorization',value:token,url:stage.url,httpOnly:true,sameSite:'Lax'}]);
      const page=await context.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
      try {
        await page.goto(stage.url+'/studio.html');
        await page.locator('#fastMode').click();
        await page.locator('#positivePrompt').fill('A colourful scene moves slowly in the breeze.');
        await page.locator('#sourceImage').setInputFiles({name:'input.png',mimeType:'image/png',buffer:png});
        await page.locator('#adultOnly').check();
        await expect(page.locator('#generate')).toBeEnabled();
        const [receipt]=await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname==='/api/generate'),page.locator('#generate').click()]);
        assert.equal(receipt.status(),202);const {id}=await receipt.json();
        await page.reload();
        assert.equal((await stage.db.prepare('SELECT id FROM jobs WHERE id=?').bind(id).first()).id,id);
        assert.equal(stage.gpu.state.submissions,before+1);
        stage.gpu.state.remoteStatus='complete';
        await expect(page.locator('#previewTag')).toHaveText('SAVED TO PRIVATE GALLERY',{timeout:20000});
        stage.gpu.state.online=false;
        await page.reload();
        await expect(page.locator('#previewTag')).toHaveText('SAVED TO PRIVATE GALLERY');
        await page.locator('#playVideo').click();
        await expect.poll(()=>page.locator('#videoPlayer').evaluate(v=>v.duration)).toBe(3);
        await page.locator('#videoPlayer').evaluate(async v=>{v.pause();v.currentTime=2;await new Promise(done=>v.addEventListener('seeked',done,{once:true}));});
        assert.ok(await page.locator('#videoPlayer').evaluate(v=>v.currentTime>=1.9));
        const [download]=await Promise.all([page.waitForEvent('download'),page.locator('#download').click()]);
        assert.equal(digest(await readFile(await download.path())),digest(stage.gpu.video));
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
        assert.deepEqual(errors,[]);assert.equal(stage.gpu.state.submissions,before+1);
        await page.screenshot({path:resolveScreenshot(viewport.width),fullPage:true});
      } finally {await context.close();}
    });
  }
});

function resolveScreenshot(width){return 'test-results/zero-gpu-'+width+'.png';}

test('managed GCP Stop recovers after releasing a job on the same VM boot', {timeout:30000}, async t=>{
  const stage=await createLocalStage({managedGcp:true});
  t.after(()=>stage.close());
  const token=await stage.sign();
  const headers={'cf-access-jwt-assertion':token,Origin:stage.url};
  const id=randomUUID();
  const sessionId=randomUUID();
  const now=Date.now();
  const bootAt=new Date(now).toISOString();
  Object.assign(stage.gcp,{status:'RUNNING',seconds:1800,startedAt:bootAt});

  await stage.db.prepare(
    'INSERT INTO jobs (id,user_id,kind,prompt,negative,mode,aspect,seed,status,remote_id,media,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).bind(id,'access:owner','video','A synthetic test prompt','','fast','portrait',42,'running','proxy:gcp:'+id,'[]',now,now).run();
  await stage.db.prepare(
    'INSERT INTO joshbox_gpu_sessions (id,user_id,target,instance_id,requested_at,expires_at,boot_at,job_id) VALUES (?,?,?,?,?,?,?,?)'
  ).bind(sessionId,'access:owner','joshbox-local-test/us-central1-a/local-vm','1',now,now+1800000,bootAt,id).run();

  const instances=stage.url+'/api/instances?provider=gcp';
  const canStop=async()=> (await (await fetch(instances,{headers})).json()).canStop;
  const stop=()=>fetch(stage.url+'/api/instances',{
    method:'POST',headers:{...headers,'Content-Type':'application/json'},
    body:JSON.stringify({provider:'gcp',action:'stop',confirm:'gcp:stop'}),
  });

  assert.equal(await canStop(),false);
  assert.equal((await stop()).status,409);
  const released=await fetch(stage.url+'/api/video/jobs/'+id,{method:'POST',headers});
  assert.equal(released.status,200);
  assert.equal((await released.json()).status,'failed');
  assert.equal(await canStop(),true);

  stage.gcp.startedAt=new Date(now+1000).toISOString();
  assert.equal(await canStop(),false);
  assert.equal((await stop()).status,409);
  assert.deepEqual(stage.gcp.calls,[]);

  stage.gcp.startedAt=bootAt;
  stage.gcp.rejectStop=true;
  assert.equal((await stop()).status,502);
  assert.deepEqual(stage.gcp.calls,[]);
  stage.gcp.rejectStop=false;
  assert.equal(await canStop(),true);
  assert.equal((await stop()).status,200);
  assert.deepEqual(stage.gcp.calls,['stop']);
  assert.equal(stage.gcp.status,'TERMINATED');
  assert.equal((await (await fetch(instances,{headers})).json()).session.state,'ended');
});

test('scheduled Worker archives all queued renders without a browser and stops the same managed GCP boot', {timeout:30000}, async t=>{
  const stage=await createLocalStage({managedGcp:true,backgroundArchive:true});
  t.after(()=>stage.close());
  const token=await stage.sign();
  const sessionId=randomUUID(),now=Date.now(),bootAt=new Date(now-1000).toISOString();
  Object.assign(stage.gcp,{status:'RUNNING',seconds:1800,startedAt:bootAt});
  await stage.db.prepare(
    'INSERT INTO joshbox_gpu_sessions (id,user_id,target,instance_id,requested_at,expires_at,boot_at) VALUES (?,?,?,?,?,?,?)'
  ).bind(sessionId,'access:owner','joshbox-local-test/us-central1-a/local-vm','1',now-1000,now+1800000,bootAt).run();
  const headers={'cf-access-jwt-assertion':token,Origin:stage.url};
  const ids=[randomUUID(),randomUUID(),randomUUID()];
  for(const id of ids){
    const form=new FormData();
    form.set('settings',JSON.stringify({request_id:id,provider:'gcp',auto_session_id:sessionId,model:'minimax_h3',
      workflow_id:'default',prompt:'A colourful test scene moves slowly.',mode:'fast',width:768,height:768,frames:124,
      fps:24,steps:4,motion_bucket:127,motion_scale:1,seed:42}));
    form.set('image',new File([png],'input.png',{type:'image/png'}));
    const response=await fetch(stage.url+'/api/generate',{method:'POST',headers,body:form});
    assert.equal(response.status,202,await response.text());
  }
  assert.deepEqual(stage.gcp.calls,[]);
  const sweep=()=>stage.mf.dispatchFetch('http://localhost/cdn-cgi/handler/scheduled?cron=*%2F2+*+*+*+*');
  stage.gpu.state.remoteStatus='complete';
  stage.gpu.state.failCopy=true;
  const first=await sweep();
  assert.equal(first.status,200,await first.text());
  assert.equal((await stage.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status='complete'").first()).n,0);
  assert.deepEqual(stage.gcp.calls,[]);
  stage.gpu.state.failCopy=false;
  const second=await sweep();
  assert.equal(second.status,200,await second.text());
  assert.equal((await stage.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status='complete'").first()).n,3);
  assert.deepEqual(stage.gcp.calls,['stop']);
  stage.gpu.state.online=false;
  for(const id of ids){
    const saved=await fetch(stage.url+'/api/media/'+id+'/0',{headers:{...headers,Range:'bytes=0-31'}});
    assert.equal(saved.status,206);
    assert.deepEqual(Buffer.from(await saved.arrayBuffer()),stage.gpu.video.subarray(0,32));
  }
  assert.deepEqual(stage.blockedEgress,[]);
});

test('browser disconnects before receipt, cron archives, and reconciles a temporary stop failure', {timeout:30000},async t=>{
  const stage=await createLocalStage({managedGcp:true,backgroundArchive:true,autoCompleteAfterMs:100});
  t.after(()=>stage.close());
  const browser=await chromium.launch({headless:true});t.after(()=>browser.close());
  const page=await browser.newPage();
  const token=await stage.sign();
  const id=randomUUID(),sessionId=randomUUID(),now=Date.now(),boot=new Date(now-1000).toISOString();
  Object.assign(stage.gcp,{status:'RUNNING',startedAt:boot,seconds:1800,loseStopReceipt:true});
  await stage.db.prepare('INSERT INTO joshbox_gpu_sessions (id,user_id,target,instance_id,requested_at,expires_at,boot_at) VALUES (?,?,?,?,?,?,?)')
    .bind(sessionId,'access:owner','joshbox-local-test/us-central1-a/local-vm','1',now-1000,now+1800000,boot).run();
  let accepted;
  stage.gpu.state.waitForReceipt=new Promise(done=>{accepted=done;});
  t.after(()=>accepted());
  await page.context().addCookies([{name:'CF_Authorization',value:token,url:stage.url,httpOnly:true,sameSite:'Lax'}]);
  await page.goto(stage.url+'/studio.html');
  await page.evaluate(({id,sessionId,image})=>{
    const form=new FormData();
    form.set('settings',JSON.stringify({request_id:id,provider:'gcp',auto_session_id:sessionId,model:'minimax_h3',
      workflow_id:'default',prompt:'Synthetic test motion plot.',mode:'fast',width:768,height:768,frames:124,
      fps:24,steps:4,motion_bucket:127,motion_scale:1,seed:42}));
    form.set('image',new File([Uint8Array.from(image)],'test.png',{type:'image/png'}));
    void fetch('/api/generate',{method:'POST',body:form});
  },{id,sessionId,image:Array.from(png)});
  await expect.poll(()=>stage.gpu.jobs.has(id)).toBe(true);
  await page.close();
  accepted();
  const state=async()=> (await stage.db.prepare('SELECT status FROM jobs WHERE id=?').bind(id).first())?.status;
  await expect.poll(state).toBe('queued');
  const sweep=()=>stage.mf.dispatchFetch('http://localhost/cdn-cgi/handler/scheduled');
  assert.equal((await sweep()).status,200);
  assert.equal(await state(),'complete');
  assert.deepEqual(stage.gcp.calls,['stop']);
  assert.equal(stage.gcp.status,'RUNNING');
  await sweep();
  assert.deepEqual(stage.gcp.calls,['stop']);

  await stage.db.prepare('UPDATE joshbox_gpu_sessions SET stop_requested_at=? WHERE id=?')
    .bind(Date.now()-121000,sessionId).run();
  stage.gcp.loseStopReceipt=false;
  stage.gcp.startedAt=new Date(now).toISOString();
  await sweep();
  assert.deepEqual(stage.gcp.calls,['stop'],'a replacement boot must be left alone');
  stage.gcp.startedAt=boot;
  await sweep();
  assert.deepEqual(stage.gcp.calls,['stop','stop']);
  assert.match(stage.gcp.stopIds[0],/^[0-9a-f-]{36}$/);
  assert.equal(stage.gcp.stopIds[0],stage.gcp.stopIds[1]);
  assert.equal(stage.gcp.status,'TERMINATED');
  await sweep();
  assert.ok((await stage.db.prepare('SELECT closed_at FROM joshbox_gpu_sessions WHERE id=?').bind(sessionId).first()).closed_at);
  assert.deepEqual(stage.blockedEgress,[]);
});

test('cron confirms an unused managed boot and stops it without a browser status check', {timeout:30000},async t=>{
  const stage=await createLocalStage({managedGcp:true,backgroundArchive:true});
  t.after(()=>stage.close());
  const now=Date.now(), id=randomUUID(), boot=new Date(now-360_000).toISOString();
  Object.assign(stage.gcp,{status:'RUNNING',startedAt:boot,seconds:1800});
  await stage.db.prepare(
    'INSERT INTO joshbox_gpu_sessions (id,user_id,target,instance_id,requested_at,expires_at,operation) VALUES (?,?,?,?,?,?,?)'
  ).bind(id,'access:owner','joshbox-local-test/us-central1-a/local-vm','1',now-361000,now+1200000,'local-operation').run();
  const response=await stage.mf.dispatchFetch('http://localhost/cdn-cgi/handler/scheduled');
  assert.equal(response.status,200,await response.text());
  assert.equal((await stage.db.prepare('SELECT boot_at FROM joshbox_gpu_sessions WHERE id=?').bind(id).first()).boot_at,boot);
  assert.deepEqual(stage.gcp.calls,['stop']);
  assert.equal(stage.gcp.status,'TERMINATED');
  assert.deepEqual(stage.blockedEgress,[]);
});

test('funded GCP start reserves one durable worst-case cost and reconciles a lost provider receipt', {timeout:45000},async t=>{
  const stage=await createLocalStage({managedGcp:true,backgroundArchive:true,funding:{credit:0.2,max:0.2,fixed:0.075}});
  t.after(()=>stage.close());
  stage.gcp.seconds=1800;
  const token=await stage.sign();
  const headers={'cf-access-jwt-assertion':token,Origin:stage.url,'Content-Type':'application/json'};
  const start=id=>fetch(stage.url+'/api/instances',{method:'POST',headers,body:JSON.stringify({
    provider:'gcp',action:'start',confirm:'gcp:start',sessionId:id,acceptedHourly:0.35,
  })});
  assert.equal((await start(randomUUID())).status,409,'a running Vast instance blocks a second managed GPU');
  stage.gpu.state.power='stopped';
  stage.gcp.seconds=3600;
  assert.equal((await start(randomUUID())).status,409,'native provider cutoff is required');
  stage.gcp.seconds=1800;
  stage.gcp.loseStartReceipt=true;
  const id=randomUUID(),other=randomUUID();
  const first=await start(id);
  assert.equal(first.status,502,await first.clone().text());
  const held=await stage.db.prepare('SELECT reserved_micros,quote_hourly_micros,operation,closed_at FROM joshbox_gpu_sessions WHERE id=?').bind(id).first();
  assert.equal(held.operation,null);
  assert.equal(held.closed_at,null);
  assert.ok(held.reserved_micros>100000&&held.reserved_micros<200000);
  assert.equal((await start(other)).status,409);
  assert.deepEqual(stage.gcp.calls,['start']);
  await stage.db.prepare('UPDATE joshbox_gpu_sessions SET expires_at=? WHERE id=?').bind(Date.now()-1,id).run();
  assert.equal((await stage.mf.dispatchFetch('http://localhost/cdn-cgi/handler/scheduled')).status,200);
  assert.ok((await stage.db.prepare('SELECT closed_at FROM joshbox_gpu_sessions WHERE id=?').bind(id).first()).closed_at);
  assert.equal((await start(other)).status,409,'an ambiguous reservation stays charged against the funding envelope');
  assert.deepEqual(stage.gcp.calls,['start']);
  assert.deepEqual(stage.blockedEgress,[]);
});

test('one of two concurrent funded starts is accepted and the provider receipt is durable', {timeout:30000},async t=>{
  const stage=await createLocalStage({managedGcp:true,backgroundArchive:true,funding:{credit:1,max:0.25,fixed:0.075}});
  t.after(()=>stage.close());
  stage.gpu.state.power='stopped';
  stage.gcp.seconds=1800;
  const headers={'cf-access-jwt-assertion':await stage.sign(),Origin:stage.url,'Content-Type':'application/json'};
  const ids=[randomUUID(),randomUUID()];
  const responses=await Promise.all(ids.map(sessionId=>fetch(stage.url+'/api/instances',{method:'POST',headers,body:JSON.stringify({
    provider:'gcp',action:'start',confirm:'gcp:start',sessionId,acceptedHourly:0.35,
  })})));
  assert.deepEqual(responses.map(response=>response.status).sort(),[200,409]);
  const id=ids[responses.findIndex(response=>response.status===200)];
  const stored=await stage.db.prepare('SELECT operation,reserved_micros FROM joshbox_gpu_sessions WHERE id=?').bind(id).first();
  assert.equal(stored.operation,'local-operation');
  assert.ok(stored.reserved_micros>0);
  assert.deepEqual(stage.gcp.calls,['start']);
  assert.equal(stage.gcp.status,'STAGING');
  Object.assign(stage.gcp,{status:'RUNNING',startedAt:new Date().toISOString()});
  const observed=await (await fetch(stage.url+'/api/instances?provider=gcp',{headers})).json();
  assert.equal(observed.session.id,id);
  assert.equal(observed.session.ready,true);
});
