/** Local-only full application stage. No Wrangler login, deployment or cloud resources.
 * Build first with pnpm build:cloudflare. All Worker egress is intercepted and
 * unknown destinations fail closed; no application auth/storage/GPU code is replaced. */
import {createRequire} from 'node:module';
import {createHash,randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {readFile, readdir, stat} from 'node:fs/promises';
import {resolve, extname, sep} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {generateKeyPair, exportJWK, exportPKCS8, SignJWT} from 'jose';
import {mockGpu} from '../tests/fixtures/zero-gpu/mock-gpu.mjs';

const require = createRequire(import.meta.url);
// Reuse the exact Miniflare already locked by Wrangler; no global tools.
const {Miniflare, Response:MFResponse} = require(require.resolve('miniflare', {paths:[require.resolve('wrangler')]}));
const root = fileURLToPath(new URL('../', import.meta.url));
const issuer = 'https://joshbox-local-stage.cloudflareaccess.com';
const ownerEmail = 'owner@joshbox.test';
const dataToken = 'local-only-data-token-000000000000000000';
const gpuToken = 'local-only-gpu-token-0000000000000000000';

export async function createLocalStage({port=0,autoCompleteAfterMs=0,managedGcp=false,backgroundArchive=false,keepMedia=false,funding=null}={}) {
  const {privateKey,publicKey}=await generateKeyPair('RS256',{extractable:true});
  const jwk={...await exportJWK(publicKey),kid:'local-stage',alg:'RS256',use:'sig'};
  const sign = (claims={}, options={}) => new SignJWT({email:ownerEmail,...claims}).setProtectedHeader({alg:'RS256',kid:jwk.kid})
    .setIssuer(issuer).setAudience(options.audience??'joshbox-local-stage').setSubject(options.subject??'owner')
    .setIssuedAt().setExpirationTime(options.expires??'1h').sign(privateKey);
  const gpu=mockGpu(gpuToken,{autoCompleteAfterMs}), blockedEgress=[];
  const opsToken=randomBytes(32).toString('base64url');
  const gcp={status:'TERMINATED',seconds:5400,startedAt:null,calls:[],stopIds:[],reject:false,rejectStop:false,loseStopReceipt:false};
  const gcpPath='/compute/v1/projects/joshbox-local-test/zones/us-central1-a/instances/local-vm';
  let db;
  const generated=JSON.parse(await readFile(resolve(root,'dist/server/wrangler.json'),'utf8'));
  const moduleRoot=resolve(root,'dist/server');
  const files=(await readdir(moduleRoot,{recursive:true})).filter(name=>name.endsWith('.js') && name!==generated.main);
  const modules=[generated.main,...files].map(name=>({type:'ESModule',path:resolve(moduleRoot,name)}));
  const mf=new Miniflare({
    name:'joshbox-local-zero-gpu', modules, modulesRoot:moduleRoot,
    compatibilityDate:generated.compatibility_date,
    compatibilityFlags:[...generated.compatibility_flags,'nodejs_compat_populate_process_env'],
    host:'127.0.0.1',port:0,unsafeTriggerHandlers:true,
    d1Databases:{MEDIA_BUDGET:'local-budget',STAGE_DATA:'local-stage-data'},
    r2Buckets:{MEDIA_BUCKET:'local-stage-private'},
    bindings:{JOSHBOX_RUNTIME_MODE:'metered',JOSHBOX_BACKGROUND_ARCHIVE:String(backgroundArchive),JOSHBOX_KEEP_MEDIA:String(keepMedia),CF_ACCESS_TEAM_DOMAIN:issuer,CF_ACCESS_AUD:'joshbox-local-stage',
      JOSHBOX_OWNER_EMAIL:ownerEmail,DATA_SERVICE_URL:'https://data.joshbox.test',DATA_SERVICE_TOKEN:dataToken,
      VIDEO_PROXY_URL:'https://gpu.joshbox.test',VIDEO_PROXY_TOKEN:gpuToken,
      VIDEO_PROXY_VAST_URL:'https://vast.gpu.joshbox.test',VIDEO_PROXY_VAST_TOKEN:gpuToken,JOSHBOX_VAST_WRAPPER_ID:'mock-vast',
      VIDEO_PROXY_GCP_URL:'https://gcp.gpu.joshbox.test',VIDEO_PROXY_GCP_TOKEN:gpuToken,JOSHBOX_GCP_WRAPPER_ID:'mock-gcp',
      GCP_INSTANCE_PROJECT:'joshbox-local-test',GCP_INSTANCE_ZONE:'us-central1-a',GCP_INSTANCE_NAME:'local-vm',
      GCP_SERVICE_ACCOUNT_JSON:JSON.stringify({type:'service_account',project_id:'joshbox-local-test',
        client_email:'synthetic@joshbox-local-test.iam.gserviceaccount.com',private_key:await exportPKCS8(privateKey)}),
      VAST_INSTANCE_ID:'99999999',VAST_API_KEY:'local-only-vast-token',JOSHBOX_GCP_AUTO_POWER:String(managedGcp),
      JOSHBOX_GCP_MAX_HOURLY_USD:'0.35',GCP_MAX_RUNTIME_MINUTES:managedGcp?'30':'90',
      JOSHBOX_HMCC_OWNER_ID:'access:owner',JOSHBOX_HMCC_READ_TOKEN_SHA256:createHash('sha256').update(opsToken).digest('hex'),
      JOSHBOX_MEDIA_LINK_KEY:randomBytes(32).toString('hex'),
      GCP_BILLING_API_KEY:'local-only-price-key',GCP_OTHER_HOURLY_USD:'0.02',GCP_QUOTE_EGRESS_USD_PER_GB:'0.1',
      GCP_DISK_PRICE_SKUS:JSON.stringify({'us-central1/pd-balanced':'0000-0000-0000'}),
      ...(funding?{JOSHBOX_GCP_START_AUTHORIZED_UNTIL:new Date(Date.now()+3600000).toISOString(),
        JOSHBOX_GCP_VERIFIED_CREDIT_USD:String(funding.credit),JOSHBOX_GCP_MAX_SESSION_USD:String(funding.max),
        JOSHBOX_GCP_MAX_FIXED_SESSION_USD:String(funding.fixed)}:{})},
    outboundService:async request=>{
      const url=new URL(request.url);
      if(url.origin===issuer && url.pathname==='/cdn-cgi/access/certs') return MFResponse.json({keys:[jwk]});
      if(url.origin==='https://data.joshbox.test' && url.pathname==='/query') {
        if(request.headers.get('authorization')!=='Bearer '+dataToken) return new MFResponse(null,{status:401});
        const {sql,params,method}=await request.json();
        const statement=db.prepare(sql).bind(...params);
        const rows=method==='run'?(await statement.run(),[]):await statement.raw();
        return MFResponse.json({rows});
      }
      if(['https://gpu.joshbox.test','https://gcp.gpu.joshbox.test','https://vast.gpu.joshbox.test'].includes(url.origin)) {
        const result=await gpu.fetch(new Request(request.url,{method:request.method,headers:request.headers,
          ...(request.body?{body:await request.arrayBuffer()}: {})}));
        return new MFResponse(await result.arrayBuffer(),{status:result.status,headers:result.headers});
      }
      if(url.origin==='https://oauth2.googleapis.com' && url.pathname==='/token')return MFResponse.json({access_token:'local-compute-token'});
      if(url.origin==='https://cloudbilling.googleapis.com'&&url.pathname.endsWith('/price')){
        const [id]=url.pathname.split('/').slice(-2);
        const [unit,nanos]=id==='0000-0000-0000'?['GiBy.h','100000']:
          id==='BF80-650A-78E6'?['GiBy.h','1000000']:['h',id==='AEC2-3D5C-61BF'?'100000000':'1000000'];
        return MFResponse.json({currencyCode:'USD',valueType:'rate',rate:{unitInfo:{unit,unitQuantity:{value:'1'}},tiers:[{startAmount:{value:'0'},listPrice:{currencyCode:'USD',nanos}}]}});
      }
      const projectPrefix='/compute/v1/projects/joshbox-local-test';
      const fixtureMachine=/\/zones\/(?:us-central1-a|northamerica-northeast2-a)\/machineTypes\/(g2-standard-(?:12|16))$/.exec(url.pathname);
      if(url.origin==='https://compute.googleapis.com'&&url.pathname.startsWith(projectPrefix+'/')&&fixtureMachine)
        return MFResponse.json({name:fixtureMachine[1],guestCpus:16,memoryMb:32768,accelerators:[{guestAcceleratorCount:1,guestAcceleratorType:'nvidia-l4'}]});
      if(url.origin==='https://compute.googleapis.com'&&[projectPrefix,projectPrefix+'/regions/us-central1',projectPrefix+'/regions/northamerica-northeast2'].includes(url.pathname))
        return MFResponse.json({quotas:['PREEMPTIBLE_CPUS','PREEMPTIBLE_NVIDIA_L4_GPUS','GPUS_ALL_REGIONS'].map(metric=>({metric,limit:100,usage:0}))});
      if(url.origin==='https://compute.googleapis.com'&&url.pathname===projectPrefix+'/zones/us-central1-a/disks/local-disk')
        return MFResponse.json({sizeGb:'200',type:'pd-balanced'});
      if(url.origin==='https://compute.googleapis.com' &&
          url.pathname===gcpPath.replace(/\/instances\/[^/]+$/,'/operations/local-operation')){
        return MFResponse.json({name:'local-operation',status:'DONE',targetId:'1'});
      }
      if(url.origin==='https://compute.googleapis.com' && [gcpPath,gcpPath+'/start',gcpPath+'/stop'].includes(url.pathname)) {
        if(gcp.reject || (gcp.rejectStop && request.method==='POST' && url.pathname.endsWith('/stop')) || request.headers.get('authorization')!=='Bearer local-compute-token')return MFResponse.json({error:'Injected provider refusal'},{status:403});
        if(request.method==='POST') {
          const action=url.pathname.split('/').pop();gcp.calls.push(action);
          if(action==='start'&&gcp.loseStartReceipt)return MFResponse.json({error:'Injected uncertain start'},{status:503});
          if(action==='stop'){
            gcp.stopIds.push(url.searchParams.get('requestId'));
            if(gcp.loseStopReceipt)return MFResponse.json({error:'Injected uncertain stop'},{status:503});
          }
          gcp.status=action==='start'?'STAGING':'TERMINATED';
          return MFResponse.json({name:'local-operation',status:'DONE',targetId:'1'});
        }
        return MFResponse.json({id:'1',name:'local-vm',status:gcp.status,machineType:'g2-standard-16',
          disks:[{source:projectPrefix+'/zones/us-central1-a/disks/local-disk',diskSizeGb:'200',type:'PERSISTENT'}],
          labels:{'joshbox-auto-power':'enabled'},
          scheduling:{instanceTerminationAction:'STOP',maxRunDuration:{seconds:gcp.seconds},
            provisioningModel:'SPOT',automaticRestart:false},
          lastStartTimestamp:gcp.startedAt,
          resourceStatus:{terminationTimestamp:new Date((managedGcp&&gcp.startedAt?Date.parse(gcp.startedAt):Date.now())+gcp.seconds*1000).toISOString()}});
      }
      // Exercise the real fixed-target provider handler with an in-memory VM.
      if(url.origin==='https://cloud.vast.ai' && url.pathname==='/api/v0/instances/99999999/') {
        if(request.headers.get('authorization')!=='Bearer local-only-vast-token') return new MFResponse(null,{status:401});
        if(request.method==='PUT') {const {state}=await request.json();gpu.state.powerCalls.push(state);gpu.state.power=state;return MFResponse.json({success:true});}
        return MFResponse.json({instances:{id:99999999,actual_status:gpu.state.power,label:'LOCAL TEST ONLY',dph_total:0.5,inet_up_cost:0,inet_down_cost:0}});
      }
      blockedEgress.push(url.origin+url.pathname);
      throw new Error('Zero-cost stage blocked unexpected external destination');
    },
  });
  try {
    await mf.ready;
    db=await mf.getD1Database('STAGE_DATA');
    for(const name of ['drizzle/0000_eminent_overlord.sql','drizzle/0001_confused_ultimatum.sql','drizzle/0002_bounded_video_queue.sql','storage/gpu-sessions.sql','storage/gpu-finance.sql']) {
      for(const sql of (await readFile(resolve(root,name),'utf8')).split(';').map(x=>x.replaceAll('--> statement-breakpoint','').trim()).filter(Boolean)) await db.prepare(sql).run();
    }
    const budget=await mf.getD1Database('MEDIA_BUDGET');
    // D1 exec accepts each newline as an individual statement. Keep the trigger intact.
    await budget.exec((await readFile(resolve(root,'storage/media-budget.sql'),'utf8')).replace(/^--.*$/gm,'').replace(/\s+/g,' '));
    await budget.prepare('UPDATE joshbox_media_budget SET enabled=1,max_bytes=10000000,max_puts=100,max_reads=10000,max_daily_ops=10000').run();
    const bucket=await mf.getR2Bucket('MEDIA_BUCKET');
    const types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon','.webmanifest':'application/manifest+json'};
    const server=createServer(async(req,res)=>{
      try {
        const url=new URL(req.url,'http://127.0.0.1');
        if(url.pathname==='/__stage/signin') {
          // Synthetic identity for manual LOCAL testing only. This HTTP server
          // binds loopback and is not part of the deployed application's build.
          res.writeHead(302,{'Set-Cookie':'CF_Authorization='+await sign()+'; HttpOnly; SameSite=Lax; Path=/',Location:'/studio.html','Cache-Control':'no-store'}).end();return;
        }
        if(!url.pathname.startsWith('/api/') && url.pathname!=='/') {
          const publicRoot=resolve(root,'public');
          const file=resolve(publicRoot,'.'+decodeURIComponent(url.pathname));
          if(!file.startsWith(publicRoot+sep)) {res.writeHead(404).end();return;}
          if((await stat(file).catch(()=>null))?.isFile()) {
            let body=await readFile(file);
            if(url.pathname==='/studio.html')body=Buffer.from(body.toString().replace(/(<body[^>]*>)/,'$1<div role="status" style="padding:12px;text-align:center;background:#713f12;color:white">LOCAL STAGING · Synthetic test clip · No AI inference or cloud access</div>'));
            res.writeHead(200,{'Content-Type':types[extname(file)]??'application/octet-stream','Cache-Control':'no-store'}).end(body);return;
          }
        }
        const chunks=[];for await(const chunk of req)chunks.push(chunk);
        // Model the Access edge's cookie-to-assertion forwarding. The application's
        // unchanged RS256 verifier still checks this untrusted cookie's contents.
        const forwarded={...req.headers};
        const accessCookie=req.headers.cookie?.split(';').map(x=>x.trim()).find(x=>x.startsWith('CF_Authorization='))?.slice(17);
        if(accessCookie && !forwarded['cf-access-jwt-assertion'])forwarded['cf-access-jwt-assertion']=accessCookie;
        const response=await mf.dispatchFetch('http://127.0.0.1:'+server.address().port+req.url,{
          method:req.method,headers:forwarded,...(chunks.length?{body:Buffer.concat(chunks)}:{})});
        res.writeHead(response.status,Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
      } catch(error) {console.error(error);res.writeHead(500).end('Local staging error');}
    });
    await new Promise(done=>server.listen(port,'127.0.0.1',done));
    return {url:'http://127.0.0.1:'+server.address().port,mf,db,budget,bucket,gpu,gcp,sign,opsToken,blockedEgress,
      close:async()=>{await new Promise(done=>server.close(done));await mf.dispose();}};
  } catch(error) {await mf.dispose();throw error;}
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const stage=await createLocalStage({port:Number(process.env.JOSHBOX_STAGE_PORT||4180),autoCompleteAfterMs:5000});
  console.log('Local zero-GPU stage: '+stage.url+'/__stage/signin (synthetic local identity; no cloud network access)');
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,async()=>{await stage.close();process.exit(0);});
}
