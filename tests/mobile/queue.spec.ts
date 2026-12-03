import {test,expect} from '@playwright/test';

test('a running render leaves the next scene editable and queues a fresh request',async({page})=>{
  const first='11111111-1111-4111-8111-111111111111';
  const jobs=[{id:first,backend:'proxy',provider:'gcp',kind:'video',prompt:'First lake scene',status:'running',createdAt:1,media:[]}];
  const reply=(body:unknown,status=200)=>({status,contentType:'application/json',body:JSON.stringify(body)});
  await page.route('**/api/studio',r=>r.fulfill(reply({jobs,characters:[]})));
  await page.route('**/api/connection**',r=>r.fulfill(reply({connected:true,profiles:{minimax_h3:{fast:{ready:true,controls:['width','height','frames','seed'],fixed:{fps:24,steps:4}},quality:{ready:true,controls:['width','height','frames','seed'],fixed:{fps:24,steps:8}}}}})));
  await page.route('**/api/video/jobs/**',r=>r.fulfill(reply({...jobs[0],node:'Sampling',step:1,total:4})));
  await page.route('**/api/instances**',r=>r.fulfill(reply({configured:false,provider:'gcp'})));
  await page.route('**/api/gpu-quotes',r=>r.fulfill(reply({offers:[],notices:{}})));
  let queued:Record<string,unknown>|null=null;
  await page.route('**/api/generate',async r=>{
    const body=r.request().postDataBuffer()?.toString()||'';
    const match=body.match(/\{"request_id"[^\r\n]+/);
    queued=JSON.parse(match![0]);
    jobs.push({id:String(queued!.request_id),backend:'proxy',provider:'gcp',kind:'video',prompt:String(queued!.prompt),status:'queued',createdAt:2,media:[]});
    await r.fulfill(reply({id:queued!.request_id,status:'queued'},202));
  });
  await page.goto('/studio.html');
  await expect(page.locator('#generate')).toHaveText(/Add to queue/);
  await expect(page.locator('#positivePrompt')).toBeEditable();
  await page.locator('#fastMode').click();
  await page.locator('#useSample').click();
  await page.locator('#positivePrompt').fill('Second mountain lake scene with gentle ripples');
  await page.locator('#adultOnly').check();
  await page.locator('#generate').click();
  await expect(page.locator('#queueList')).toContainText('Waiting 1');
  expect(queued!.request_id).not.toBe(first);
  expect(queued!.steps).toBe(4);
  expect(jobs[0].prompt).toBe('First lake scene');
  await expect(page.locator('#positivePrompt')).toBeEditable();
  await page.reload();
  await expect(page.locator('#fastMode')).toHaveAttribute('aria-pressed','true');
  await expect(page.locator('#steps')).toHaveValue('4');
  await expect(page.locator('#queueList')).toContainText('Waiting 1');
});

test('Check status ignores an older response and advances to the next queued job',async({page})=>{
  const first='11111111-1111-4111-8111-111111111111';
  const next='22222222-2222-4222-8222-222222222222';
  const job=(id:string,status:string,createdAt:number)=>({id,backend:'proxy',provider:'default',kind:'video',prompt:'Lake scene',status,createdAt,media:[]});
  let jobs=[job(first,'running',1),job(next,'queued',2)];
  let polls=0;
  let releaseOld!:()=>void;
  const old=new Promise<void>(resolve=>{releaseOld=resolve;});
  await page.route('**/api/studio',r=>r.fulfill({json:{jobs,characters:[]}}));
  await page.route('**/api/connection**',r=>r.fulfill({json:{connected:false}}));
  await page.route('**/api/instances**',r=>r.fulfill({json:{configured:false}}));
  await page.route('**/api/gpu-quotes',r=>r.fulfill({json:{offers:[],notices:{}}}));
  await page.route('**/api/video/jobs/'+first,async r=>{
    if(++polls===1){await old;await r.fulfill({json:{...job(first,'running',1),node:'Stale node'}});return;}
    jobs=[job(first,'failed',1),job(next,'queued',2)];
    await r.fulfill({json:{...jobs[0],message:'Fixture failed'}});
  });
  await page.route('**/api/video/jobs/'+next,r=>r.fulfill({json:{...jobs[1],status:'running',node:'Second render'}}));
  await page.goto('/studio.html');
  await expect.poll(()=>polls).toBe(1);
  await page.getByRole('button',{name:'Check status'}).click();
  await expect(page.locator('#activeNode')).toHaveText('Second render');
  const oldResponse=page.waitForResponse(r=>r.url().endsWith(first));
  releaseOld();
  await oldResponse;
  await expect(page.locator('#activeNode')).toHaveText('Second render');
});
