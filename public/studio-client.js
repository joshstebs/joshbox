import {consumeSSE,renderStatusLabel} from './sse.js';
import {extractLastFrame} from './last-frame.js';
import {suggestedPrompts,appendSuggestion} from './prompt-suggestions.js';
import {buildVideoPrompt} from './prompt-builder.js';
import {presets,dimensionsFor,stepsForMode} from './video-presets.js';
import {pollDelay,MAX_POLL_FAILURES} from './job-state.js';

const $=id=>document.getElementById(id);
const providerLabels={default:'GPU',gcp:'Google Cloud',vast:'Vast.ai'};
function rememberedProvider(){try{const value=localStorage.getItem('joshbox-provider');return Object.hasOwn(providerLabels,value)?value:'default';}catch{return 'default';}}
function rememberedBandwidthSaver(){try{return localStorage.getItem('joshbox-bandwidth-saver')!=='false';}catch{return true;}}
const state={preset:presets[0],provider:rememberedProvider(),bandwidthSaver:rememberedBandwidthSaver(),mode:'quality',workflowId:'default',loraId:'',instanceBusy:false,instanceStatus:null,capabilities:null,busy:false,unresolved:false,file:null,imageUrl:null,extension:null,current:null,jobs:[],requestId:null,galleryMore:false,pollTimer:null,pollAttempt:0,pollFailures:0,pollGeneration:0,uncertainPolls:0,logs:[]};
$('provider').value=state.provider;
function notice(text,error=false){const box=$(error?'error':'notice');box.textContent=text;box.hidden=!text;}
function log(message){state.logs.push('['+new Date().toLocaleTimeString()+'] '+message);state.logs=state.logs.slice(-150);$('executionLog').textContent=state.logs.join('\n');}
async function api(url,options={}){const response=await fetch(url,{...options,cache:'no-store',signal:options.signal||AbortSignal.timeout(30000)});let value;try{value=await response.json();}catch{throw new Error('Sign in again or check your connection.');}if(!response.ok)throw new Error(value.error||value.detail||'The request failed.');return value;}
function selectedWorkflow(mode=state.mode){return state.capabilities?.workflows?.find(w=>w.id===state.workflowId&&w.model===state.preset.model&&w.mode===mode);}
function profile(mode=state.mode){return (mode===state.mode?selectedWorkflow(mode):null)||state.capabilities?.profiles?.[state.preset.model]?.[mode];}
function renderCreativeOptions(){
  const options=(state.capabilities?.workflows||[]).filter(w=>w.model===state.preset.model&&w.mode===state.mode);
  if(!options.some(w=>w.id===state.workflowId)){state.workflowId='default';state.loraId='';}
  const selector=$('workflowPicker');selector.replaceChildren();
  for(const w of options){const option=document.createElement('option');option.value=w.id;option.textContent=w.name+(w.ready?'':' · Setup needed');selector.append(option);}
  if(!options.length){const option=document.createElement('option');option.value='default';option.textContent='Default workflow';selector.append(option);}
  selector.value=state.workflowId;selector.disabled=state.busy||!state.capabilities?.connected||options.length<2;
  const selected=options.find(w=>w.id===state.workflowId),loras=selected?.loras||[];
  if(!loras.some(l=>l.id===state.loraId))state.loraId='';
  $('loraPicker').replaceChildren();
  const blank=document.createElement('option');blank.value='';blank.textContent=loras.length?'Choose compatible LoRA':'No LoRA override';$('loraPicker').append(blank);
  for(const item of loras){const option=document.createElement('option');option.value=item.id;option.textContent=item.name;$('loraPicker').append(option);}
  $('loraPicker').value=state.loraId;$('loraPicker').disabled=state.busy||!loras.length;
  $('loraStrength').disabled=state.busy||!state.loraId;
  $('workflowHint').textContent=!state.capabilities?.connected?'Connect a GPU to discover installed workflows and LoRAs.':!selected?.ready?'This workflow needs setup or installed model files.':loras.length?'Pick a registered LoRA and adjust its strength. The workflow must include a supported loader slot.':'This workflow has no adjustable LoRA slot; its built-in LoRAs remain unchanged.';
}
function applyCapabilities(){
  renderCreativeOptions();
  const info=profile(),controls=info?.controls||[];
  const loraRequired=!!selectedWorkflow()?.loras?.length&&!state.loraId;
  for(const key of ['fps','steps'])if(Number.isFinite(info?.fixed?.[key])){$(key).value=info.fixed[key];$(key+'Slider').value=info.fixed[key];}
  const connected=!!state.capabilities?.connected;
  $('provider').disabled=state.busy||state.unresolved;
  $('generate').disabled=state.busy||state.unresolved||!connected||!info?.ready||loraRequired;
  $('fastMode').disabled=state.busy||(connected&&!profile('fast')?.ready);
  $('qualityMode').disabled=state.busy||(connected&&!profile('quality')?.ready);
  $('boost').disabled=state.busy||!connected||!profile('fast')?.ready;
  $('boost').closest('label').hidden=!connected||!profile('fast')?.ready||!profile('quality')?.ready;
  $('boostHint').textContent=profile('fast')?.ready?'Use this model’s configured Fast workflow.':'Requires a configured Fast workflow. No model is installed by this switch.';
  for(const [id,token] of [['frames','frames'],['fps','fps'],['steps','steps'],['motionBucket','motion_bucket'],['motionScale','motion_scale']]){
    const enabled=(!connected&&!id.startsWith('motion'))||controls.includes(token);
    const fixedH3=state.preset.model==='minimax_h3'&&id==='fps';
    $(id).disabled=state.busy||!enabled||fixedH3;$(id+'Slider').disabled=$(id).disabled;
  }
  $('aspectRatio').disabled=state.busy||(connected&&(!controls.includes('width')||!controls.includes('height')));
  for(const option of $('aspectRatio').options){const size=dimensionsFor(state.preset.model,option.value);const label={landscape:'16:9 · Landscape',portrait:'9:16 · Portrait',square:'1:1 · Square'}[option.value];option.textContent=label+' · '+size[0]+' × '+size[1];}
  $('negativePrompt').disabled=state.busy||(connected&&!controls.includes('negative'));
  $('seed').disabled=state.busy||$('randomSeed').checked||(connected&&!controls.includes('seed'));
  $('sourceImage').disabled=state.busy;$('positivePrompt').disabled=state.busy;
  $('builderApply').disabled=state.busy||!buildVideoPrompt(builderValues());
  $('randomSeed').disabled=state.busy||(connected&&!controls.includes('seed'));$('adultOnly').disabled=state.busy;
  $('generateLabel').textContent=state.busy?'Rendering…':state.unresolved?'Check existing generation':'Generate Video';
  $('renderSpinner').hidden=!state.busy;$('abandon').hidden=!state.busy&&!state.unresolved;
  $('generationHint').textContent=loraRequired?'Select an installed LoRA for this workflow.':state.unresolved?'Refresh the existing job before generating again.':!connected?'Connect the GPU proxy to generate. No instance is started by this app.':!info?.ready?'This setup needs an exported workflow on your GPU.':'Keep the GPU running until your video is saved to the gallery.';
  $('selectedModel').textContent=state.preset.name.replace(/^[ϟ✦] /,'');
  $('qualityMode').classList.toggle('selected',state.mode==='quality');$('qualityMode').setAttribute('aria-pressed',String(state.mode==='quality'));
  $('fastMode').classList.toggle('selected',state.mode==='fast');$('fastMode').setAttribute('aria-pressed',String(state.mode==='fast'));
  $('frames').step=state.preset.model==='minimax_h3'?'17':state.preset.model==='ltx13b'?'8':'4';
  $('frames').min=state.preset.model==='minimax_h3'?'5':'1';
  $('framesSlider').step=$('frames').step;$('framesSlider').min=$('frames').min;$('framesSlider').value=$('frames').value;
  $('controlHint').textContent=state.preset.model==='minimax_h3'?'Native H3: 24 FPS, 17k+5 frame grid. Motion controls need an explicit workflow mapping.':'These are draft presets. The installed workflow determines supported controls; motion controls stay disabled unless mapped.';
  renderPicks();updateDuration();
  for(const button of document.querySelectorAll('[data-seconds]'))button.disabled=state.busy||(connected&&!controls.includes('frames'));
}
function renderPicks(){
  $('quickPicks').replaceChildren(...presets.map(p=>{const button=document.createElement('button');button.type='button';button.className='quick-pick'+(state.preset.id===p.id?' selected':'');button.setAttribute('aria-pressed',String(state.preset.id===p.id));button.disabled=state.busy;const title=document.createElement('strong');title.textContent=p.name;const detail=document.createElement('small');detail.textContent=p.detail;const badge=document.createElement('span');const available=state.capabilities?.profiles?.[p.model]?.[p.mode]?.ready;badge.className='preset-state'+(available?' available':'');badge.textContent=available?'WORKFLOW CONFIGURED':'SETUP NEEDED';button.append(title,detail,badge);button.addEventListener('click',()=>{state.preset=p;state.mode=p.mode;state.workflowId='default';state.loraId='';$('boost').checked=false;for(const id of ['frames','fps','steps']){$(id).value=p[id];$(id+'Slider').value=p[id];}applyCapabilities();notice(available?'Preset loaded. Review your image and prompt.':'Draft preset loaded. This model is not connected; no installation or generation was started.');});return button;}));
}
function updateSuggestions(){const prompt=$('positivePrompt').value;$('promptCount').textContent=prompt.length+' / 3000';const choices=prompt?suggestedPrompts(prompt,'video'):['Slow camera push','Gentle natural movement','Pan across the scene'];$('suggestions').replaceChildren(...choices.map(text=>{const button=document.createElement('button');button.type='button';button.textContent=text;button.disabled=state.busy||appendSuggestion(prompt,text).length>3000;button.onclick=()=>{$('positivePrompt').value=appendSuggestion($('positivePrompt').value,text);updateSuggestions();};return button;}));}
const builderFields=['Subject','Action','Setting','Camera','Lighting','Style','Pace','Details'];
function builderValues(){return Object.fromEntries(builderFields.map(key=>[key.toLowerCase(),$('builder'+key).value]));}
function updateBuilder(){const prompt=buildVideoPrompt(builderValues());$('builderPreview').textContent=prompt||'Add a subject and an action to start.';$('builderCount').textContent=prompt.length+' / 3000';$('builderCopy').disabled=!prompt;$('builderApply').disabled=!prompt||state.busy;return prompt;}
for(const key of builderFields)$('builder'+key).addEventListener('input',updateBuilder);
$('builderClear').onclick=()=>{for(const key of builderFields)$('builder'+key).value='';updateBuilder();};
$('builderApply').onclick=()=>{const prompt=updateBuilder();if(!prompt||state.busy)return;$('positivePrompt').value=prompt;updateSuggestions();$('positivePrompt').focus();notice('Prompt added. Review it before generating.');};
$('builderCopy').onclick=async()=>{const prompt=updateBuilder();if(!prompt)return;try{await navigator.clipboard.writeText(prompt);notice('Prompt copied.');}catch{notice('Clipboard permission unavailable. Select the preview text to copy it.',true);}};
function setImage(file,extension=null){if(!file||!['image/png','image/jpeg','image/webp'].includes(file.type)||file.size>4_000_000)throw new Error('Use PNG, JPG, or WebP under 4 MB.');if(state.imageUrl)URL.revokeObjectURL(state.imageUrl);state.file=file;state.extension=extension;state.imageUrl=URL.createObjectURL(file);$('imagePreview').src=state.imageUrl;$('imagePreview').hidden=false;$('uploadCopy').hidden=true;$('removeImage').hidden=false;$('extensionNote').hidden=!extension;$('extensionNote').textContent=extension?'Starting from the previous video’s last frame. Describe the next scene.':'';}
async function checkConnection(){
  const provider=state.provider,label=providerLabels[provider];
  try{
    const capabilities=await api('/api/connection?provider='+encodeURIComponent(provider));
    if(provider!==state.provider)return;
    if(!capabilities.connected)throw new Error(capabilities.error||'The selected GPU is not responding.');
    state.capabilities=capabilities;
    $('connectionBadge').classList.add('connected');
    $('connectionBadge').lastChild.textContent=' '+label+' online';
    notice(label+' is responding. Workflow configuration and a successful render are separate checks.');
  }catch(e){
    if(provider!==state.provider)return;
    state.capabilities=null;
    $('connectionBadge').classList.remove('connected');
    $('connectionBadge').lastChild.textContent=' '+label+' offline';
    notice(e.message);
  }finally{applyCapabilities();}
}
function progress(data,archived=false){
  $('renderState').textContent=renderStatusLabel(data.status,archived);
  if(data.node)$('activeNode').textContent=data.node;
  const total=Number(data.total),step=Number(data.step);
  if(Number.isFinite(total)&&total>0&&Number.isFinite(step)){
    const percent=Math.max(0,Math.min(100,step/total*100));$('progressBar').style.width=percent+'%';$('progressBar').setAttribute('aria-valuenow',String(Math.round(percent)));$('progressTrack').classList.remove('indeterminate');$('stepLabel').textContent='Step '+step+' / '+total;
  }else{$('stepLabel').textContent='Step — / —';$('progressTrack').classList.toggle('indeterminate',!['complete','failed','uncertain'].includes(data.status));$('progressBar').style.width='0%';$('progressBar').removeAttribute('aria-valuenow');}
  if(data.message&&state.logs.at(-1)?.split('] ').slice(1).join('] ')!==data.message)log(data.message);
}
function mountVideo(job,index=0){state.current={job,index};$('videoPlayer').src='/api/media/'+job.id+'/'+index;$('videoPlayer').hidden=false;$('emptyPreview').hidden=true;$('download').href=$('videoPlayer').src+'?download';$('download').hidden=false;$('download').download='joshbox-'+job.id+'.mp4';$('fullscreen').disabled=false;$('extend').disabled=false;$('previewTag').textContent='SAVED TO PRIVATE GALLERY';}
async function finishJob(id){const saved=await api('/api/video/jobs/'+id);progress(saved,saved.status==='complete');if(saved.status==='complete'){state.busy=false;state.unresolved=false;state.requestId=null;clearTimeout(state.pollTimer);mountVideo(saved);await refreshGallery(false);notice('Video saved to your private gallery. You can download or extend it.');applyCapabilities();return true;}return false;}
const MAX_UNCERTAIN_POLLS=20;
function settle(){state.busy=false;state.unresolved=false;state.requestId=null;state.pollAttempt=0;state.pollFailures=0;state.uncertainPolls=0;}
async function monitor(id){
  clearTimeout(state.pollTimer);
  // A hidden tab should not keep invoking serverless status endpoints.
  if(document.hidden)return;
  const generation=++state.pollGeneration;
  try{const job=await api('/api/video/jobs/'+id);if(generation!==state.pollGeneration)return;
    state.pollFailures=0;progress(job,job.status==='complete');
    if(job.status==='complete'){settle();mountVideo(job);await refreshGallery(false);applyCapabilities();notice('Video saved to your private gallery.');return;}
    if(job.status==='failed'){settle();notice(job.message||'Generation failed. Check the workflow.',true);applyCapabilities();return;}
    if(job.status==='uncertain'){
      state.busy=false;state.unresolved=true;state.uncertainPolls+=1;
      if(state.uncertainPolls>=MAX_UNCERTAIN_POLLS){notice('This submission is still unconfirmed. Status checks stopped; use Stop monitoring to release it, then start again.',true);applyCapabilities();return;}
      notice(job.message||'This submission could not be confirmed. Use Stop monitoring to release it, then start again.',true);applyCapabilities();
    }
    state.pollAttempt+=1;
    state.pollTimer=setTimeout(()=>void monitor(id),pollDelay(state.pollAttempt));
    return;
  }catch(e){
    if(generation!==state.pollGeneration)return;
    state.pollFailures+=1;
    if(state.pollFailures>=MAX_POLL_FAILURES){state.busy=false;notice(e.message+'. Status checks stopped; refresh to try again, or use Stop monitoring.',true);applyCapabilities();return;}
  }
  state.pollAttempt+=1;
  state.pollTimer=setTimeout(()=>void monitor(id),pollDelay(state.pollAttempt));
}
async function abandonJob(){
  const id=state.requestId;
  if(!id)return;
  if(!window.confirm('Stop tracking this generation? Nothing is resubmitted and any work already on the GPU continues.'))return;
  clearTimeout(state.pollTimer);state.pollGeneration++;
  try{const job=await api('/api/video/jobs/'+id,{method:'POST'});notice(job.message||'Generation closed.');}
  catch(e){notice(e.message,true);}
  finally{settle();applyCapabilities();await refreshGallery(false);}
}
async function generate(event){
  event.preventDefault();notice('',true);notice('');
  if(state.busy||state.unresolved)return;
  if(!state.file){notice('Choose a starting image.',true);return;}
  if($('positivePrompt').value.trim().length<8){notice('Describe the scene in at least 8 characters.',true);$('positivePrompt').focus();return;}
  if(!$('adultOnly').checked){notice('Confirm that any people are fictional adults.',true);return;}
  const dimensions=dimensionsFor(state.preset.model,$('aspectRatio').value);
  const seed=$('randomSeed').checked?crypto.getRandomValues(new Uint32Array(1))[0]%2147483648:Number($('seed').value);$('seed').value=String(seed);
  const settings={request_id:state.requestId||crypto.randomUUID(),provider:state.provider,workflow_id:state.workflowId,lora_id:state.loraId,lora_strength:Number($('loraStrength').value),model:state.preset.model,mode:state.mode,prompt:$('positivePrompt').value.trim(),negative:$('negativePrompt').value,width:dimensions[0],height:dimensions[1],frames:Number($('frames').value),fps:Number($('fps').value),steps:Number($('steps').value),motion_bucket:Number($('motionBucket').value),motion_scale:Number($('motionScale').value),seed,extend_job_id:state.extension?.job.id,extend_index:state.extension?.index};
  for(const [id,min,max] of [['frames',1,362],['fps',1,60],['steps',1,100],['motion_bucket',0,255],['motion_scale',0,10],['seed',0,2147483647]])if(!Number.isFinite(settings[id])||settings[id]<min||settings[id]>max||(id!=='motion_scale'&&!Number.isInteger(settings[id]))){notice('Check the '+id.replace('_',' ')+' value.',true);return;}
  state.requestId=settings.request_id;state.busy=true;if(innerWidth<1024)document.querySelector('.monitor').scrollIntoView({behavior:'smooth',block:'start'});applyCapabilities();updateSuggestions();log('Sending the image and settings to your GPU proxy.');$('activeNode').textContent='Preparing the workflow';$('progressTrack').classList.add('indeterminate');
  const form=new FormData();form.append('settings',JSON.stringify(settings));form.append('image',state.file);
  let completed=false;
  try{const response=await fetch('/api/generate',{method:'POST',body:form,signal:AbortSignal.timeout(180000)});if(!response.ok){const value=await response.json();if([400,403,409,413,422,503].includes(response.status))state.requestId=null;throw new Error(value.error||'Generation request failed.');}
    const contentType=response.headers.get('content-type')||'';
    if(contentType.includes('application/json')){
      const receipt=await response.json();
      if(receipt.id!==settings.request_id)throw new Error('The GPU returned an unexpected generation receipt.');
      if(receipt.status==='complete'){completed=await finishJob(receipt.id);}
      else{log('Generation accepted. JoshBox is checking its status independently of this browser tab.');void monitor(receipt.id);}
    }else if(contentType.includes('text/event-stream')){
      // Compatibility for older JoshBox deployments while the backend is being upgraded.
      await consumeSSE(response,async(type,data)=>{progress(data);if(type==='completed'||data.status==='complete'){completed=await finishJob(settings.request_id);}else if(type==='error'){throw new Error(data.message||'Generation needs attention.');}});
      if(!completed){state.unresolved=true;state.busy=false;void monitor(settings.request_id);}
    }else throw new Error('The generation endpoint returned an unsupported response type.');
  }catch(e){state.busy=false;notice(e.message,true);log(e.message);await refreshGallery();const receipt=state.jobs.find(j=>j.id===settings.request_id);if(receipt&&!['complete','failed'].includes(receipt.status)){state.unresolved=true;void monitor(receipt.id);}else if(receipt?.status==='failed'){state.requestId=null;state.unresolved=false;}}
  finally{if(completed)state.busy=false;applyCapabilities();updateSuggestions();}
}
async function extendCurrent(){if(!state.current||state.busy)return;const previous=state.current;$('extend').disabled=true;notice('Preparing the last frame…');try{const frame=await extractLastFrame('/api/media/'+previous.job.id+'/'+previous.index);setImage(frame,previous);$('positivePrompt').value='';updateSuggestions();notice('Last frame selected. Write the next action to generate a new clip.');$('positivePrompt').scrollIntoView({behavior:'smooth',block:'center'});$('positivePrompt').focus({preventScroll:true});}catch(e){notice(e.message,true);}finally{$('extend').disabled=false;}}
async function applyImage(job,index){const response=await fetch('/api/media/'+job.id+'/'+index);if(!response.ok)throw new Error('Saved image could not be loaded.');const blob=await response.blob();setImage(new File([blob],'gallery-image',{type:blob.type}));$('imagePicker').close();$('positivePrompt').scrollIntoView({behavior:'smooth',block:'center'});}
async function refreshGallery(resume=true,append=false){try{
  const result=await api('/api/studio?offset='+(append?state.jobs.length:0));
  state.jobs=append?[...state.jobs,...result.jobs]:result.jobs;
  state.galleryMore=result.hasMore===true;
  const outputs=state.jobs.filter(j=>j.status==='complete').flatMap(job=>job.media.map((media,index)=>({job,media,index})));
  $('gallery').replaceChildren();$('pickerImages').replaceChildren();
  let imageCount=0;
  for(const {job,media,index} of outputs){
    const item=document.createElement('article');item.className='gallery-item';
    // Do not attach full-size media or video metadata requests to every card.
    const preview=document.createElement('button');preview.type='button';preview.className='gallery-poster';
    preview.textContent=media.kind==='video'?'▶ Play video':'▧ Use image';
    preview.setAttribute('aria-label',(media.kind==='video'?'Play video: ':'Use image: ')+job.prompt.slice(0,80));
    preview.onclick=()=>{if(media.kind==='video'){mountVideo(job,index);$('videoPlayer').scrollIntoView({behavior:'smooth',block:'center'});void $('videoPlayer').play().catch(()=>{});}else void applyImage(job,index).catch(e=>notice(e.message,true));};
    const prompt=document.createElement('p');prompt.textContent=job.prompt;
    const actions=document.createElement('div');actions.className='actions';
    const download=document.createElement('a');download.className='button subtle';download.textContent='↓ Download';
    download.href='/api/media/'+job.id+'/'+index+'?download';download.download='';
    const action=document.createElement('button');action.type='button';action.className='button primary';action.textContent=media.kind==='video'?'+ Extend Video':'Use image';
    action.onclick=()=>{if(media.kind==='video'){state.current={job,index};void extendCurrent();}else void applyImage(job,index).catch(e=>notice(e.message,true));};
    const preserve=document.createElement('button');preserve.type='button';preserve.className='button subtle';
    preserve.textContent=media.keep?'★ Kept':'☆ Keep';
    preserve.setAttribute('aria-label',media.keep?'Remove permanent retention':'Keep this creation permanently');
    preserve.onclick=async()=>{
      preserve.disabled=true;
      try{
        await api('/api/preserve/'+job.id,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({index,keep:!media.keep})});
        await refreshGallery(false);
        notice(!media.keep?'Saved permanently: automatic cleanup will skip this output.':'Automatic cleanup will apply after the retention period.');
      }catch(e){notice(e.message,true);}finally{preserve.disabled=false;}
    };
    actions.append(download,action,preserve);item.append(preview,prompt,actions);$('gallery').append(item);
    if(media.kind==='image'){
      imageCount++;const button=document.createElement('button');button.type='button';
      button.textContent='▧ '+job.prompt.slice(0,60);
      button.setAttribute('aria-label','Use image: '+job.prompt.slice(0,60));
      button.onclick=()=>void applyImage(job,index).catch(e=>notice(e.message,true));
      $('pickerImages').append(button);
    }
  }
  if(!outputs.length&&!append){const text=document.createElement('p');text.className='hint';text.textContent='No creations saved yet. Finished videos will be archived here before they become downloadable.';$('gallery').append(text);}
  if(state.galleryMore){const more=document.createElement('button');more.type='button';more.className='button subtle';more.textContent='Load older creations';more.onclick=()=>void refreshGallery(false,true);$('gallery').append(more);}
  $('pickerEmpty').hidden=imageCount>0;
  const pending=state.jobs.find(j=>j.backend==='proxy'&&!['complete','failed'].includes(j.status));
  if(resume&&pending&&!state.busy){
    const provider=Object.hasOwn(providerLabels,pending.provider)?pending.provider:'default';
    if(provider!==state.provider){state.provider=provider;$('provider').value=provider;void checkConnection();}
    state.requestId=pending.id;state.busy=true;applyCapabilities();void monitor(pending.id);
  }
  const latest=outputs.find(x=>x.media.kind==='video');if(latest&&!state.current&&!state.bandwidthSaver)mountVideo(latest.job,latest.index);
}catch(e){notice(e.message,true);}}

function updateDuration(){$('durationReadout').textContent='~'+(Number($('frames').value)/Number($('fps').value)).toFixed(1)+' seconds · '+$('frames').value+' frames at '+$('fps').value+' FPS';}
for(const button of document.querySelectorAll('[data-seconds]'))button.onclick=()=>{const grid=Number($('frames').step),min=Number($('frames').min),frames=Math.min(min+Math.floor((362-min)/grid)*grid,min+Math.ceil((Number(button.dataset.seconds)*Number($('fps').value)-min)/grid)*grid);$('frames').value=String(frames);$('framesSlider').value=String(frames);updateDuration();};
for(const id of ['frames','fps','steps','motionBucket','motionScale']){for(const suffix of ['', 'Slider'])$(id+suffix).addEventListener('input',()=>{$(id+(suffix?'':'Slider')).value=$(id+suffix).value;updateDuration();});}
$('frames').addEventListener('change',()=>{const grid=Number($('frames').step),min=Number($('frames').min),value=Number($('frames').value);$('frames').value=String(Math.min(min+Math.floor((362-min)/grid)*grid,Math.max(min,min+Math.ceil((value-min)/grid)*grid)));$('framesSlider').value=$('frames').value;});
$('positivePrompt').addEventListener('input',updateSuggestions);
$('sourceImage').addEventListener('change',()=>{try{if($('sourceImage').files[0])setImage($('sourceImage').files[0]);}catch(e){notice(e.message,true);}});
$('removeImage').onclick=()=>{if(state.imageUrl)URL.revokeObjectURL(state.imageUrl);state.file=null;state.extension=null;state.imageUrl=null;$('imagePreview').hidden=true;$('uploadCopy').hidden=false;$('removeImage').hidden=true;$('extensionNote').hidden=true;$('sourceImage').value='';};
for(const type of ['dragenter','dragover'])$('uploadZone').addEventListener(type,e=>{e.preventDefault();if(!state.busy)$('uploadZone').classList.add('dragging');});
for(const type of ['dragleave','drop'])$('uploadZone').addEventListener(type,e=>{e.preventDefault();$('uploadZone').classList.remove('dragging');if(type==='drop'&&!state.busy)try{setImage(e.dataTransfer.files[0]);}catch(error){notice(error.message,true);}});
$('qualityMode').onclick=()=>{state.workflowId='default';state.loraId='';state.mode='quality';$('boost').checked=false;$('steps').value=stepsForMode(state.preset,state.mode);$('stepsSlider').value=$('steps').value;applyCapabilities();};
$('fastMode').onclick=()=>{state.workflowId='default';state.loraId='';state.mode='fast';$('boost').checked=false;$('steps').value=state.preset.fastSteps;$('stepsSlider').value=$('steps').value;applyCapabilities();};
$('boost').onchange=()=>{state.workflowId='default';state.loraId='';state.mode=$('boost').checked?'fast':profile('quality')?.ready?'quality':'fast';$('steps').value=stepsForMode(state.preset,state.mode);$('stepsSlider').value=$('steps').value;applyCapabilities();};
$('randomSeed').onchange=applyCapabilities;$('generationForm').addEventListener('submit',generate);
$('loopVideo').onchange=()=>{$('videoPlayer').loop=$('loopVideo').checked;};
$('fullscreen').onclick=()=>{$('videoPlayer').requestFullscreen?.().catch(()=>notice('Fullscreen is unavailable on this device. Use the player controls.'));};
$('extend').onclick=()=>void extendCurrent();$('checkConnection').onclick=()=>void checkConnection();$('refreshGallery').onclick=()=>void refreshGallery();
$('bandwidthSaver').checked=state.bandwidthSaver;
$('bandwidthSaver').onchange=()=>{state.bandwidthSaver=$('bandwidthSaver').checked;try{localStorage.setItem('joshbox-bandwidth-saver',String(state.bandwidthSaver));}catch{}notice(state.bandwidthSaver?'Bandwidth saver enabled: the gallery loads no full-size previews until you choose one.':'Bandwidth saver disabled.');};$('abandon').onclick=()=>void abandonJob();
$('provider').addEventListener('change',()=>{
  if(state.busy||state.unresolved){$('provider').value=state.provider;return;}
  state.provider=$('provider').value;state.workflowId='default';state.loraId='';state.instanceStatus=null;
  try{localStorage.setItem('joshbox-provider',state.provider);}catch{}
  state.capabilities=null;applyCapabilities();void checkConnection();void checkInstance();
});
window.addEventListener('online',()=>{if(!document.hidden){void checkConnection();if(state.requestId)void monitor(state.requestId);}});
window.addEventListener('offline',()=>notice('Your phone is offline. Existing jobs are not resubmitted. Reconnect to check their status.',true));
$('chooseGallery').onclick=()=>{$('imagePicker').showModal();};$('closePicker').onclick=()=>{$('imagePicker').close();};
$('workflowPicker').addEventListener('change',()=>{state.workflowId=$('workflowPicker').value;state.loraId='';applyCapabilities();});
$('loraPicker').addEventListener('change',()=>{state.loraId=$('loraPicker').value;applyCapabilities();});
$('loraStrength').addEventListener('input',()=>{$('loraStrengthLabel').textContent=Number($('loraStrength').value).toFixed(2);});
let instanceRequest=0;
function instanceControls(status=null){
  const manage=state.provider==='gcp'||state.provider==='vast';
  $('refreshInstance').disabled=state.instanceBusy||!manage;
  // The server decides what is legal; the browser no longer hardcodes states.
  $('startInstance').disabled=state.instanceBusy||!manage||!status?.configured||status?.canStart!==true;
  $('stopInstance').disabled=state.instanceBusy||!manage||status?.canStop!==true;
}
async function checkInstance(){
  const request=++instanceRequest;
  const provider=state.provider;
  state.instanceStatus=null;
  $('instanceCost').textContent='';
  if(provider==='default'){$('instanceStatus').textContent='Select a managed GPU';$('instanceDescription').textContent='Select Google Cloud or Vast.ai to manage an existing instance.';state.instanceStatus=null;instanceControls();return;}
  $('instanceStatus').textContent='Checking '+providerLabels[provider]+'…';instanceControls();
  try{
    const result=await api('/api/instances?provider='+encodeURIComponent(provider));
    if(request!==instanceRequest||provider!==state.provider)return;
    state.instanceStatus=result;
    $('instanceStatus').textContent=result.configured?result.status:'Not configured';
    $('instanceDescription').textContent=result.configured?result.name+' · '+providerLabels[provider]:'Add this instance’s ID and private API credentials in the JoshBox server configuration.';
    const facts=[];
    if(result.estimatedHourlyUsd!=null)facts.push('≈$'+result.estimatedHourlyUsd.toFixed(2)+'/hr');
    if(result.elapsedMinutes>0)facts.push(result.elapsedMinutes+' min running');
    if(result.estimatedCostUsd>0)facts.push('≈$'+result.estimatedCostUsd.toFixed(2)+' spent');
    if(provider==='gcp'&&result.status==='RUNNING'){
      if(result.runtimeGuard?.deadline)facts.push('Google Cloud shutdown '+new Date(result.runtimeGuard.deadline).toLocaleTimeString());
      else facts.push('Google Cloud shutdown deadline unavailable');
      if(result.autoStopAt)facts.push('Studio checks for overdue idle VM after '+new Date(result.autoStopAt).toLocaleTimeString());
    }
    if(provider==='gcp'&&result.status==='TERMINATED'){
      facts.push(result.startBlockedReason||'If dedicated NAT was removed, restore it during the GPU session using the GCP runbook');
    }
    $('instanceCost').textContent=(result.autoStopped?result.message+' ':'')+(facts.length?facts.join(' · ')+'. ':'')+'Storage charges may continue while stopped.';
    instanceControls(result);
  }catch(e){
    if(request!==instanceRequest||provider!==state.provider)return;
    $('instanceStatus').textContent='Status unavailable';$('instanceDescription').textContent=e.message;state.instanceStatus=null;instanceControls();
  }
}
async function changeInstance(action){
  const provider=state.provider,status=state.instanceStatus;
  if(state.instanceBusy||!status?.configured)return;
  const label=providerLabels[provider];
  const target=[status.name,status.machineType,status.zone].filter(Boolean).join(' · ');
  if(!window.confirm((action==='start'?'Start ':'Stop ')+label+' instance “'+target+'”? '+(action==='start'?'GPU usage charges may begin.':'Only do this after your video is safely archived. Storage charges may continue.')))return;
  state.instanceBusy=true;instanceControls();
  try{
    const result=await api('/api/instances',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({provider,action,confirm:provider+':'+action})});
    notice(result.message);await checkInstance();
  }catch(e){notice(e.message,true);}
  finally{state.instanceBusy=false;instanceControls(state.instanceStatus);}
}
$('refreshInstance').onclick=()=>void checkInstance();
$('startInstance').onclick=()=>void changeInstance('start');
$('stopInstance').onclick=()=>void changeInstance('stop');
document.addEventListener('visibilitychange',()=>{if(!document.hidden){void checkInstance();if(state.requestId)void monitor(state.requestId);}});

updateSuggestions();applyCapabilities();void checkConnection();void checkInstance();void refreshGallery();
