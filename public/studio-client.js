import {consumeSSE,renderStatusLabel} from './sse.js';
import {extractLastFrame} from './last-frame.js';
import {suggestedPrompts,appendSuggestion} from './prompt-suggestions.js';
import {buildVideoPrompt,formatH3Prompt} from './prompt-builder.js';
import {presets,dimensionsFor,stepsForMode,workflowProfile,workflowSetupHint} from './video-presets.js';
import {estimateGeneration,freshQuote,knownHourly,quoteMaxAgeMs} from './generation-cost.js';
import {readPreferences,savePreferences,readSelection} from './studio-preferences.js';
import {pollDelay,MAX_POLL_FAILURES,canPoll,MAX_AUTOMATIC_POLLS} from './job-state.js';

const $=id=>document.getElementById(id);
const providerLabels={default:'GPU',gcp:'Google Cloud',vast:'Vast.ai'};
function rememberedProvider(){try{const value=localStorage.getItem('joshbox-provider');return Object.hasOwn(providerLabels,value)?value:'default';}catch{return 'default';}}
const state={preset:presets[0],provider:rememberedProvider(),mode:'quality',workflowId:'default',loraId:'',instanceBusy:false,instanceStatus:null,quotes:null,capabilities:null,busy:false,submitting:false,unresolved:false,file:null,imageUrl:null,extension:null,current:null,jobs:[],requestId:null,pollTimer:null,pollAttempt:0,pollFailures:0,pollGeneration:0,pollCount:0,pollJob:null,uncertainPolls:0,logs:[]};
$('provider').value=state.provider;
function notice(text,error=false){const box=$(error?'error':'notice');box.textContent=text;box.hidden=!text;}
function log(message){state.logs.push('['+new Date().toLocaleTimeString()+'] '+message);state.logs=state.logs.slice(-150);$('executionLog').textContent=state.logs.join('\n');}
async function api(url,options={}){const response=await fetch(url,{...options,cache:'no-store',signal:options.signal||AbortSignal.timeout(30000)});let value;try{value=await response.json();}catch{throw new Error('Sign in again or check your connection.');}if(!response.ok)throw Object.assign(new Error(value.error||value.detail||'The request failed.'),{status:response.status});return value;}
function selectedWorkflow(mode=state.mode){return state.capabilities?.workflows?.find(w=>w.id===state.workflowId&&w.model===state.preset.model&&w.mode===mode);}
function readyWorkflows(model,mode){return (state.capabilities?.workflows||[]).filter(w=>w.model===model&&w.mode===mode&&w.ready===true);}
function profile(mode=state.mode){const chosen=workflowProfile(state.capabilities,state.preset.model,mode,mode===state.mode?state.workflowId:'default');return chosen||readyWorkflows(state.preset.model,mode)[0]||state.capabilities?.profiles?.[state.preset.model]?.[mode];}
function renderCreativeOptions(){
  const options=(state.capabilities?.workflows||[]).filter(w=>w.model===state.preset.model&&w.mode===state.mode).sort((a,b)=>Number(b.ready===true)-Number(a.ready===true));
  if(!options.some(w=>w.id===state.workflowId)){state.workflowId=options.find(w=>w.ready)?.id??options[0]?.id??'default';state.loraId='';}
  const selector=$('workflowPicker');selector.replaceChildren();
  for(const w of options){const option=document.createElement('option');option.value=w.id;option.textContent=w.name+(w.ready?'':' · Setup needed');selector.append(option);}
  if(!options.length){const option=document.createElement('option');option.value='default';option.textContent='No workflow configured';selector.append(option);}
  selector.value=state.workflowId;selector.disabled=state.submitting||!state.capabilities?.connected||options.length<2;
  const selected=options.find(w=>w.id===state.workflowId),loras=selected?.loras||[];
  if(!loras.some(l=>l.id===state.loraId))state.loraId='';
  $('loraPicker').replaceChildren();
  const blank=document.createElement('option');blank.value='';blank.textContent=loras.length?'Choose compatible LoRA':'No LoRA override';$('loraPicker').append(blank);
  for(const item of loras){const option=document.createElement('option');option.value=item.id;option.textContent=item.name;$('loraPicker').append(option);}
  $('loraPicker').value=state.loraId;$('loraPicker').disabled=state.submitting||!loras.length;
  $('loraStrength').disabled=state.submitting||!state.loraId;
  $('workflowHint').textContent=!state.capabilities?.connected?'Connect a GPU to discover installed workflows and LoRAs.':!selected?.ready?workflowSetupHint(selected):loras.length?'Pick a registered LoRA and adjust its strength. The workflow must include a supported loader slot.':'This workflow has no adjustable LoRA slot; its built-in LoRAs remain unchanged.';
}
function applyCapabilities(){
  renderCreativeOptions();
  const info=profile(),controls=info?.controls||[];
  const selected=selectedWorkflow();
  const loraRequired=(selected?.requiresLora??!!selected?.loras?.length)&&!state.loraId;
  const session=state.instanceStatus?.session;
  const waiting=!!session&&session.state!=='ended'&&!session.ready;
  for(const key of ['fps','steps'])if(Number.isFinite(info?.fixed?.[key])){$(key).value=info.fixed[key];$(key+'Slider').value=info.fixed[key];}
  const connected=!!state.capabilities?.connected;
  const stepRange=info?.stepRange||[1,100,1];
  for(const el of [$('steps'),$('stepsSlider')]){el.min=stepRange[0];el.max=stepRange[1];el.step=stepRange[2];}
  $('stepsSlider').value=$('steps').value;
  $('provider').disabled=state.busy||state.submitting||state.unresolved;
  $('generate').disabled=state.submitting||state.unresolved||unfinishedJobs().length>=3||unfinishedJobs().some(j=>j.status==='uncertain')||!connected||!info?.ready||loraRequired||waiting;
  $('fastMode').disabled=state.submitting||(connected&&!profile('fast')?.ready);
  $('qualityMode').disabled=state.submitting||(connected&&!profile('quality')?.ready);
  $('boost').disabled=state.submitting||!connected||!profile('fast')?.ready;
  $('boost').closest('label').hidden=!connected||!profile('fast')?.ready||!profile('quality')?.ready;
  $('boostHint').textContent=profile('fast')?.ready?'Use this model’s configured Fast workflow.':'Requires a configured Fast workflow. No model is installed by this switch.';
  for(const [id,token] of [['frames','frames'],['fps','fps'],['steps','steps'],['motionBucket','motion_bucket'],['motionScale','motion_scale']]){
    const enabled=(!connected&&!id.startsWith('motion'))||controls.includes(token);
    const fixedH3=state.preset.model==='minimax_h3'&&id==='fps';
    $(id).disabled=state.submitting||!enabled||fixedH3;$(id+'Slider').disabled=$(id).disabled;
  }
  $('aspectRatio').onchange=()=>{updateDuration();renderImageFit();};
  $('aspectRatio').disabled=state.submitting||(connected&&(!controls.includes('width')||!controls.includes('height')));
  for(const option of $('aspectRatio').options){const size=dimensionsFor(state.preset.model,option.value,state.mode);const label={landscape:'Landscape',portrait:'Portrait',square:'Square'}[option.value];option.textContent=label+' · '+size[0]+' × '+size[1];}
  $('negativePrompt').disabled=state.submitting||(connected&&!controls.includes('negative'));
  $('negativePrompt').closest('details').hidden=connected&&!controls.includes('negative');
  $('seed').disabled=state.submitting||$('randomSeed').checked||(connected&&!controls.includes('seed'));
  $('endingFrameField').hidden=!info?.ready||!info.endFrame;
  $('endingFrame').disabled=state.submitting||$('endingFrameField').hidden;
  $('sourceImage').disabled=state.submitting;$('positivePrompt').disabled=state.submitting;
  updateBuilder();
  $('randomSeed').disabled=state.submitting||(connected&&!controls.includes('seed'));$('adultOnly').disabled=state.submitting;
  $('generateLabel').textContent=state.submitting?'Sending…':state.unresolved?'Check existing generation':state.busy?'Add to queue':'Generate Video';
  $('renderSpinner').hidden=!state.submitting;$('abandon').hidden=!state.requestId||state.submitting;
  $('checkRender').hidden=!state.requestId||state.submitting;
  $('generationHint').textContent=loraRequired?'Select an installed LoRA for this workflow.':state.unresolved?'Use Check status to recover the existing job.':waiting?'Check the managed GPU session in Cloud GPU control.':!connected?'Connect the GPU proxy to see installed workflows.':!info?.ready?'This setup needs an exported workflow on your GPU.':session?.ready?'JoshBox will request shutdown after this video is saved.':'Keep the GPU running until your video is saved to the gallery.';
  $('selectedModel').textContent=state.preset.name.replace(/^[ϟ✦] /,'');
  $('qualityMode').classList.toggle('selected',state.mode==='quality');$('qualityMode').setAttribute('aria-pressed',String(state.mode==='quality'));
  $('fastMode').classList.toggle('selected',state.mode==='fast');$('fastMode').setAttribute('aria-pressed',String(state.mode==='fast'));
  $('frames').step=String(state.preset.frameStep);
  $('frames').min=String(state.preset.frameBase+Math.ceil((5-state.preset.frameBase)/state.preset.frameStep)*state.preset.frameStep);
  $('framesSlider').step=$('frames').step;$('framesSlider').min=$('frames').min;$('framesSlider').value=$('frames').value;
  const profileDefaults=state.preset.profiles[state.mode];
  const notes=[profileDefaults?.draft?'Fast draft.':'',profileDefaults?.steps?profileDefaults.steps+' default steps.':'',state.preset.frameStep+'k+'+state.preset.frameBase+' frame grid.'];
  if(info?.stepRange)notes.push('Use an even step count from 20 to 30.');
  $('controlHint').textContent=notes.filter(Boolean).join(' ');
  renderPicks();updateDuration();renderImageFit();
  for(const button of document.querySelectorAll('[data-seconds]'))button.disabled=state.submitting||(connected&&!controls.includes('frames'));
}
function presetMode(p){
  const modes=[p.mode,p.mode==='fast'?'quality':'fast'];
  return modes.find(mode=>readyWorkflows(p.model,mode).length||state.capabilities?.profiles?.[p.model]?.[mode]?.ready);
}
function unfinishedJobs(){return state.jobs.filter(j=>j.backend==='proxy'&&!['complete','failed'].includes(j.status)).sort((a,b)=>a.createdAt-b.createdAt);}
function renderQueue(){
  const list=$('queueList');list.replaceChildren();
  const pending=unfinishedJobs();
  if(!pending.length){list.textContent='Queue empty. You can have up to three unfinished videos.';return;}
  for(const [index,job] of pending.entries()){
    const row=document.createElement('p');row.className='hint';row.textContent=(index===0?'Current':'Waiting '+index)+' · '+job.status+' · '+job.prompt.slice(0,100);
    if(job.status==='queued'&&state.capabilities?.queueCancellation&&job.provider===state.provider){
      const cancel=document.createElement('button');cancel.type='button';cancel.className='button subtle';
      cancel.textContent='Cancel queued video';
      cancel.onclick=async()=>{
        cancel.disabled=true;
        try{
          await api('/api/video/jobs/'+job.id+'?cancel',{method:'POST'});
          if(state.requestId===job.id)settle();
          await refreshGallery();applyCapabilities();void checkInstance();
          notice('Queued video cancelled.');
        }catch(error){cancel.disabled=false;notice(error.message,true);}
      };
      row.append(cancel);
    }
    list.append(row);
  }
}
function saveCurrentPreferences(){
  savePreferences(localStorage,state.preset.model,{mode:state.mode,aspect:$('aspectRatio').value,frames:Number($('frames').value),fps:Number($('fps').value),steps:Number($('steps').value),seed:Number($('seed').value),randomize:$('randomSeed').checked});
}
function restorePreferences(){
  const saved=readPreferences(localStorage,state.preset.model,state.mode);if(!saved)return;
  if(saved.aspect)$('aspectRatio').value=saved.aspect;
  for(const id of ['frames','fps','steps','seed'])if(saved[id]!==undefined){
    if(id==='frames'&&(saved[id]-state.preset.frameBase)%state.preset.frameStep!==0)continue;
    $(id).value=String(saved[id]);if($(id+'Slider'))$(id+'Slider').value=String(saved[id]);
  }
  if(saved.randomize!==undefined)$('randomSeed').checked=saved.randomize;
}
async function enqueueGeneration(settings,dimensions){
  state.submitting=true;applyCapabilities();
  try{
    const form=new FormData();form.append('settings',JSON.stringify(settings));form.append('image',await imageForRender(state.file,...dimensions));
    const ending=$('endingFrameField').hidden?null:$('endingFrame').files[0];if(ending)form.append('end_image',ending);
    const receipt=await api('/api/generate',{method:'POST',body:form,signal:AbortSignal.timeout(180000)});
    if(receipt.id!==settings.request_id)throw new Error('The GPU returned an unexpected queue receipt.');
    log('Queued another video. The GPU renders one at a time.');notice('Video queued on the GPU. You can keep editing the next scene.');
  }catch(e){notice(e.message,true);log(e.message);}
  finally{state.submitting=false;await refreshGallery(false);applyCapabilities();updateSuggestions();}
}
function selectPreset(p,mode){
  if(state.preset.model!==p.model)$('endingFrame').value='';
  state.preset=p;state.mode=mode;state.workflowId='default';state.loraId='';$('boost').checked=false;
  for(const id of ['frames','fps','steps']){
    $(id).value=id==='steps'?stepsForMode(p,mode):p[id];
    $(id+'Slider').value=$(id).value;
  }
  restorePreferences();
}
function renderPicks(){
  const ready=presets.filter(p=>presetMode(p));
  if(!ready.length){
    const text=document.createElement('p');text.className='hint';
    text.textContent=state.capabilities?.connected?'No installed, verified video workflows on this GPU.':'Connect a GPU to see its verified presets.';
    $('quickPicks').replaceChildren(text);
    return;
  }
  $('quickPicks').replaceChildren(...ready.map(p=>{
    const button=document.createElement('button');
    button.type='button';button.className='quick-pick'+(state.preset.id===p.id?' selected':'');
    button.setAttribute('aria-pressed',String(state.preset.id===p.id));button.disabled=state.submitting;
    const title=document.createElement('strong');title.textContent=p.name;
    const detail=document.createElement('small');detail.textContent=p.detail;
    button.append(title,detail);
    button.onclick=()=>{selectPreset(p,presetMode(p));applyCapabilities();saveCurrentPreferences();};
    return button;
  }));
}
function updateSuggestions(){const prompt=$('positivePrompt').value;$('promptCount').textContent=prompt.length+' / 3000';const choices=prompt?suggestedPrompts(prompt,'video'):['Slow camera push','Gentle natural movement','Pan across the scene'];$('suggestions').replaceChildren(...choices.map(text=>{const button=document.createElement('button');button.type='button';button.textContent=text;button.disabled=state.submitting||appendSuggestion(prompt,text).length>3000;button.onclick=()=>{$('positivePrompt').value=appendSuggestion($('positivePrompt').value,text);updateSuggestions();};return button;}));}
const builderFields=['Subject','Action','Setting','Camera','Lighting','Style','Pace','Details','Soundscape','Music'];
let promptPreviewFromText=false;
const promptHints={
  h3:'Describe the shots in order. Include visible actions, camera movement and exact dialogue in each shot. Add ambient sound and score separately.',
  wan:'Describe one action from the starting image, one camera movement and what stays still. Add an ending pose if it matters.',
  ltx:'Describe the shot as a short paragraph. Give actions in sequence and say how the camera moves.',
  i2v:'Describe the subject’s motion and which parts of the starting frame should stay steady.',
};
function builderValues(){return {...Object.fromEntries(builderFields.map(key=>[key.toLowerCase(),$('builder'+key).value])),
  continuity:$('builderContinuity').checked,format:state.preset.prompt};}
function updateBuilder(){
  const values=builderValues(), h3=values.format==='h3';
  $('modelPromptHint').textContent=promptHints[values.format];
  $('h3AudioFields').hidden=!h3;$('formatCurrentPrompt').hidden=!h3;
  $('formatCurrentPrompt').disabled=!$('positivePrompt').value.trim()||state.submitting;
  const prompt=h3&&promptPreviewFromText?formatH3Prompt($('positivePrompt').value,values.soundscape,values.music):buildVideoPrompt(values);
  $('builderPreview').textContent=prompt||'Add a subject and an action to start.';
  $('builderCount').textContent=prompt.length+' / 3000'+(prompt.length>3000?' · Shorten to use':'');
  $('builderCopy').disabled=!prompt;$('builderApply').disabled=!prompt||prompt.length>3000||state.submitting;
  return prompt;
}
for(const key of builderFields)$('builder'+key).addEventListener('input',()=>{if(!['Soundscape','Music'].includes(key))promptPreviewFromText=false;updateBuilder();});
$('builderContinuity').onchange=()=>{promptPreviewFromText=false;updateBuilder();};
$('formatCurrentPrompt').onclick=()=>{promptPreviewFromText=true;updateBuilder();};
$('builderClear').onclick=()=>{for(const key of builderFields)$('builder'+key).value='';$('builderContinuity').checked=false;promptPreviewFromText=false;updateBuilder();};
$('builderApply').onclick=()=>{const prompt=updateBuilder();if(!prompt||prompt.length>3000||state.submitting)return;$('positivePrompt').value=prompt;promptPreviewFromText=false;updateSuggestions();$('positivePrompt').focus();notice('Prompt added. Review it before generating.');};
$('builderCopy').onclick=async()=>{const prompt=updateBuilder();if(!prompt)return;try{await navigator.clipboard.writeText(prompt);notice('Prompt copied.');}catch{notice('Clipboard permission unavailable. Select the preview text to copy it.',true);}};
$('imagePreview').onload=renderImageFit;
function setImage(file,extension=null){if(!file||!['image/png','image/jpeg','image/webp'].includes(file.type)||file.size>4_000_000)throw new Error('Use PNG, JPG, or WebP under 4 MB.');$('cropStart').checked=false;if(state.imageUrl)URL.revokeObjectURL(state.imageUrl);state.file=file;state.extension=extension;state.imageUrl=URL.createObjectURL(file);$('imagePreview').src=state.imageUrl;$('imagePreview').hidden=false;$('uploadCopy').hidden=true;$('removeImage').hidden=false;$('extensionNote').hidden=!extension;$('extensionNote').textContent=extension?'Starting from the previous video’s last frame. Describe the next scene.':'';}
let connectionRequest=0;
async function checkConnection(){
  const current=++connectionRequest;
  const provider=state.provider,label=providerLabels[provider];
  try{
    const capabilities=await api('/api/connection?provider='+encodeURIComponent(provider));
    if(provider!==state.provider||current!==connectionRequest)return;
    if(!capabilities.connected)throw new Error(capabilities.error||'The selected GPU is not responding.');
    state.capabilities=capabilities;renderQueue();
    if(!state.busy&&!state.unresolved&&!profile()?.ready){
      const preferred=presetMode(state.preset)?state.preset:presets.find(p=>presetMode(p));
      if(preferred)selectPreset(preferred,presetMode(preferred));
    }
    $('connectionBadge').classList.add('connected');
    $('connectionBadge').lastChild.textContent=' '+label+' online';
    notice(label+' is responding. Workflow configuration and a successful render are separate checks.');
  }catch(e){
    if(provider!==state.provider||current!==connectionRequest)return;
    state.capabilities=null;
    $('connectionBadge').classList.remove('connected');
    $('connectionBadge').lastChild.textContent=' '+label+' offline';
    notice(e.message);
  }finally{applyCapabilities();}
}
function progress(data,archived=false){
  const tracked=state.jobs.find(j=>j.id===data.id);if(tracked&&data.status){tracked.status=data.status;renderQueue();}
  $('renderState').textContent=renderStatusLabel(data.status,archived);
  if(data.node)$('activeNode').textContent=data.node;
  const total=Number(data.total),step=Number(data.step);
  if(Number.isFinite(total)&&total>0&&Number.isFinite(step)){
    const percent=Math.max(0,Math.min(100,step/total*100));$('progressBar').style.width=percent+'%';$('progressBar').setAttribute('aria-valuenow',String(Math.round(percent)));$('progressTrack').classList.remove('indeterminate');$('stepLabel').textContent='Step '+step+' / '+total;
  }else{$('stepLabel').textContent='Step — / —';$('progressTrack').classList.toggle('indeterminate',!['complete','failed','uncertain'].includes(data.status));$('progressBar').style.width='0%';$('progressBar').removeAttribute('aria-valuenow');}
  if(data.message&&state.logs.at(-1)?.split('] ').slice(1).join('] ')!==data.message)log(data.message);
}
function savedMediaUrl(job,index){return '/api/media/'+job.id+'/'+index;}
function playSavedVideo(player,url){
  if(player.getAttribute('src')!==url)player.src=url;
  return player.play().catch(()=>notice('Use the player controls to start playback.'));
}
function mountVideo(job,index=0){
  state.current={job,index};
  const player=$('videoPlayer');
  if(player.hasAttribute('src')){player.removeAttribute('src');player.load();}
  player.hidden=true;
  $('playVideo').hidden=false;
  $('emptyPreview').hidden=true;
  $('download').href=savedMediaUrl(job,index)+'?download';
  $('download').hidden=false;
  $('download').download='joshbox-'+job.id+'.mp4';
  $('fullscreen').disabled=true;
  $('extend').disabled=false;
  $('previewTag').textContent='SAVED TO PRIVATE GALLERY';
}
$('playVideo').onclick=()=>{
  const {job,index}=state.current;
  const player=$('videoPlayer');
  player.hidden=false;
  $('playVideo').hidden=true;
  $('fullscreen').disabled=false;
  void playSavedVideo(player,savedMediaUrl(job,index));
};
async function finishJob(id){const saved=await api('/api/video/jobs/'+id);progress(saved,saved.status==='complete');if(saved.status==='complete'){settle();mountVideo(saved);notice('Video saved to your private gallery. You can download or extend it.');void checkInstance();applyCapabilities();return true;}return false;}
const MAX_UNCERTAIN_POLLS=20;
function resetPollBudget(){state.pollAttempt=0;state.pollFailures=0;state.pollCount=0;state.uncertainPolls=0;}
function settle(){clearTimeout(state.pollTimer);state.pollGeneration++;state.busy=false;state.unresolved=false;state.requestId=null;state.pollJob=null;resetPollBudget();}
function retryMonitoring(){
  if(!state.requestId||state.submitting)return;
  resetPollBudget();
  void monitor(state.requestId);
}
async function monitor(id){
  if(state.requestId!==id)return;
  clearTimeout(state.pollTimer);
  if(state.pollJob!==id){state.pollJob=id;resetPollBudget();}
  if(!canPoll(state.pollCount,document.hidden)){
    if(state.pollCount>=MAX_AUTOMATIC_POLLS){state.busy=false;state.unresolved=true;notice('Automatic checks reached their limit. Use Check status to resume monitoring.',true);applyCapabilities();}
    return;
  }
  state.pollCount+=1;
  const generation=++state.pollGeneration;
  try{const job=await api('/api/video/jobs/'+id);if(generation!==state.pollGeneration)return;
    state.pollFailures=0;progress(job,job.status==='complete');
    if(job.status==='complete'){settle();mountVideo(job);notice('',true);notice('Video saved to your private gallery.');await refreshGallery();applyCapabilities();void checkInstance();return;}
    if(job.status==='failed'){settle();notice(job.message||'Generation failed. Check the workflow.',true);await refreshGallery();applyCapabilities();void checkInstance();return;}
    const queued=state.jobs.findIndex(item=>item.id===id);
    if(queued>=0&&state.jobs[queued].status!==job.status){state.jobs[queued]=job;renderQueue();}
    if(job.status==='uncertain'){
      state.busy=false;state.unresolved=true;state.uncertainPolls+=1;
      if(state.uncertainPolls>=MAX_UNCERTAIN_POLLS){notice('This submission is still unconfirmed. Use Check status to resume monitoring.',true);applyCapabilities();return;}
      notice(job.message||'Waiting to confirm the existing submission.',true);
    }else{state.busy=true;state.unresolved=false;state.uncertainPolls=0;notice('',true);}
    applyCapabilities();
    state.pollAttempt+=1;
    state.pollTimer=setTimeout(()=>void monitor(id),pollDelay(state.pollAttempt));
    return;
  }catch(e){
    if(generation!==state.pollGeneration)return;
    state.pollFailures+=1;
    if(state.pollFailures>=MAX_POLL_FAILURES){state.busy=false;state.unresolved=true;notice(e.message+' Use Check status to resume monitoring.',true);applyCapabilities();return;}
  }
  state.pollAttempt+=1;
  state.pollTimer=setTimeout(()=>void monitor(id),pollDelay(state.pollAttempt));
}
async function abandonJob(){
  const id=state.requestId;
  if(!id)return;
  if(!window.confirm('Stop tracking this generation? Nothing is resubmitted and any work already on the GPU continues.'))return;
  clearTimeout(state.pollTimer);state.pollGeneration++;
  try{
    const job=await api('/api/video/jobs/'+id,{method:'POST'});
    settle();
    notice(job.message||'Generation closed.');
    void checkInstance();
    await refreshGallery(false);
  }catch(e){
    if(e.status===404){
      settle();
      notice('Stopped checking for this request. Check the gallery for any late result.');
      await refreshGallery();
    }else{
      state.busy=false;
      state.unresolved=true;
      notice(e.message,true);
    }
  }finally{applyCapabilities();}
}
async function generate(event){
  event.preventDefault();notice('',true);notice('');
  if(state.submitting||state.unresolved||unfinishedJobs().some(j=>j.status==='uncertain'))return;
  const enqueue=state.busy;
  if(!state.file){notice('Choose a starting image.',true);return;}
  if($('positivePrompt').value.trim().length<8){notice('Describe the scene in at least 8 characters.',true);$('positivePrompt').focus();return;}
  if(!$('adultOnly').checked){notice('Confirm that any people are fictional adults.',true);return;}
  const dimensions=dimensionsFor(state.preset.model,$('aspectRatio').value,state.mode);
  const seed=$('randomSeed').checked?crypto.getRandomValues(new Uint32Array(1))[0]%2147483648:Number($('seed').value);$('seed').value=String(seed);
  const settings={request_id:enqueue?crypto.randomUUID():(state.requestId||crypto.randomUUID()),provider:state.provider,auto_session_id:state.instanceStatus?.session?.id,workflow_id:state.workflowId,lora_id:state.loraId,lora_strength:Number($('loraStrength').value),model:state.preset.model,mode:state.mode,prompt:$('positivePrompt').value.trim(),negative:$('negativePrompt').disabled?'':$('negativePrompt').value,width:dimensions[0],height:dimensions[1],frames:Number($('frames').value),fps:Number($('fps').value),steps:Number($('steps').value),motion_bucket:Number($('motionBucket').value),motion_scale:Number($('motionScale').value),seed,extend_job_id:state.extension?.job.id,extend_index:state.extension?.index};
  for(const [id,min,max] of [['frames',1,362],['fps',1,60],['steps',1,100],['motion_bucket',0,255],['motion_scale',0,10],['seed',0,2147483647]])if(!Number.isFinite(settings[id])||settings[id]<min||settings[id]>max||(id!=='motion_scale'&&!Number.isInteger(settings[id]))){notice('Check the '+id.replace('_',' ')+' value.',true);return;}
  if(!$('steps').disabled&&!$('steps').checkValidity()){notice('Choose a step count supported by this workflow.',true);return;}
  if(!$('frames').checkValidity()){notice('Choose a frame count on the model’s frame grid.',true);return;}
  saveCurrentPreferences();
  if(enqueue){await enqueueGeneration(settings,dimensions);return;}
  state.submitting=true;
  state.requestId=settings.request_id;state.busy=true;if(innerWidth<1024)document.querySelector('.monitor').scrollIntoView({behavior:'smooth',block:'start'});applyCapabilities();updateSuggestions();log('Sending the image and settings to your GPU proxy.');$('activeNode').textContent='Preparing the workflow';$('progressTrack').classList.add('indeterminate');
  let completed=false;
  let sent=false;
  try{
    const source=await imageForRender(state.file,...dimensions);
    const form=new FormData();form.append('settings',JSON.stringify(settings));form.append('image',source);
    const ending=$('endingFrameField').hidden?null:$('endingFrame').files[0];
    if(ending){
      if(!['image/png','image/jpeg','image/webp'].includes(ending.type)||source.size+ending.size>4_000_000){
        throw new Error('Use PNG, JPG or WebP images totaling 4 MB or less.');
      }
      form.append('end_image',ending);
    }
    sent=true;
    const response=await fetch('/api/generate',{method:'POST',body:form,signal:AbortSignal.timeout(180000)});if(!response.ok){const value=await response.json();if([400,401,403,409,413,422,503].includes(response.status))state.requestId=null;throw new Error(value.error||'Generation request failed.');}
    const contentType=response.headers.get('content-type')||'';
    if(contentType.includes('application/json')){
      const receipt=await response.json();
      if(receipt.id!==settings.request_id)throw new Error('The GPU returned an unexpected generation receipt.');
      if(receipt.status==='complete'){completed=await finishJob(receipt.id);}
      if(!completed){log('Generation accepted. You can reopen the Studio to check its progress.');void monitor(receipt.id);}
    }else if(contentType.includes('text/event-stream')){
      // Compatibility for older JoshBox deployments while the backend is being upgraded.
      await consumeSSE(response,async(type,data)=>{progress(data);if(type==='completed'||data.status==='complete'){completed=await finishJob(settings.request_id);}else if(type==='error'){throw new Error(data.message||'Generation needs attention.');}});
      if(!completed){state.unresolved=true;state.busy=false;void monitor(settings.request_id);}
    }else throw new Error('The generation endpoint returned an unsupported response type.');
  }catch(e){
    state.busy=false;notice(e.message,true);log(e.message);
    if(sent&&state.requestId===settings.request_id){state.unresolved=true;void monitor(settings.request_id);}
    else settle();
  }
  finally{state.submitting=false;void refreshGallery(!state.requestId);applyCapabilities();updateSuggestions();}
}
async function extendCurrent(){if(!state.current||state.busy)return;const previous=state.current;$('extend').disabled=true;notice('Preparing the last frame…');try{const frame=await extractLastFrame('/api/media/'+previous.job.id+'/'+previous.index);setImage(frame,previous);$('positivePrompt').value='';updateSuggestions();notice('Last frame selected. Write the next action to generate a new clip.');$('positivePrompt').scrollIntoView({behavior:'smooth',block:'center'});$('positivePrompt').focus({preventScroll:true});}catch(e){notice(e.message,true);}finally{$('extend').disabled=false;}}
async function applyImage(job,index){const response=await fetch('/api/media/'+job.id+'/'+index);if(!response.ok)throw new Error('Saved image could not be loaded.');const blob=await response.blob();setImage(new File([blob],'gallery-image',{type:blob.type}));$('imagePicker').close();$('positivePrompt').scrollIntoView({behavior:'smooth',block:'center'});}
let galleryRequest=0;
async function refreshGallery(resume=true){const version=++galleryRequest;try{const result=await api('/api/studio');if(version!==galleryRequest)return;state.jobs=result.jobs;const outputs=result.jobs.filter(j=>j.status==='complete').flatMap(job=>job.media.map((media,index)=>({job,media,index})));$('gallery').replaceChildren();$('pickerImages').replaceChildren();let imageCount=0;
  const isAvailable=media=>!result.mediaBackend||(media.storage??'blob')===result.mediaBackend;
  for(const {job,media,index} of outputs){
    const item=document.createElement('article');
    item.className='gallery-item';
    if(!isAvailable(media)){
      const prompt=document.createElement('p');
      prompt.textContent=job.prompt;
      const location=document.createElement('p');
      location.className='hint';
      location.textContent='Saved in the previous Studio storage.';
      item.append(prompt,location);
      $('gallery').append(item);
      continue;
    }
    const url=savedMediaUrl(job,index);
    let preview;
    if(media.kind==='video'){
      const play=document.createElement('button');
      play.type='button';
      play.className='button subtle';
      play.textContent='Play video';
      play.onclick=()=>{
        const player=document.createElement('video');
        player.controls=true;
        player.playsInline=true;
        play.replaceWith(player);
        void playSavedVideo(player,url);
      };
      preview=play;
    }else{
      const image=document.createElement('img');
      image.alt=job.prompt.slice(0,120);
      image.loading='lazy';
      image.src=url;
      preview=image;
    }
    const prompt=document.createElement('p');prompt.textContent=job.prompt;const actions=document.createElement('div');actions.className='actions';const download=document.createElement('a');download.className='button subtle';download.textContent='↓ Download';download.href=url+'?download';download.download='';const action=document.createElement('button');action.type='button';action.className='button primary';action.textContent=media.kind==='video'?'+ Extend Video':'Use image';action.onclick=()=>{if(media.kind==='video'){state.current={job,index};void extendCurrent();}else void applyImage(job,index).catch(e=>notice(e.message,true));};actions.append(download,action);
    if(result.mediaKeepEnabled&&media.kind==='video'&&media.storage==='r2'){
      const keep=document.createElement('button');keep.type='button';keep.className='button subtle';
      keep.textContent=media.kept?'Kept':'Keep';keep.disabled=media.kept;
      keep.onclick=async()=>{
        keep.disabled=true;
        try{await api(url,{method:'POST'});keep.textContent='Kept';notice('Video kept in your private gallery.');}
        catch(error){keep.disabled=false;notice(error.message,true);}
      };
      actions.append(keep);
    }
    item.append(preview,prompt,actions);$('gallery').append(item);
    if(media.kind==='image'){imageCount++;const button=document.createElement('button');button.type='button';button.setAttribute('aria-label','Use image: '+job.prompt.slice(0,60));const thumbnail=document.createElement('img');thumbnail.loading='lazy';thumbnail.src=url;thumbnail.alt=job.prompt.slice(0,120);button.append(thumbnail);button.onclick=()=>void applyImage(job,index).catch(e=>notice(e.message,true));$('pickerImages').append(button);}}
  if(!outputs.length){const text=document.createElement('p');text.className='hint';text.textContent='No creations saved yet. Finished videos will be archived here before they become downloadable.';$('gallery').append(text);}
  $('pickerEmpty').hidden=imageCount>0;
  renderQueue();const pending=unfinishedJobs()[0];if(resume&&pending&&!state.requestId&&!state.submitting){
    const provider=Object.hasOwn(providerLabels,pending.provider)?pending.provider:'default';
    if(provider!==state.provider){state.provider=provider;$('provider').value=provider;void checkConnection();}
    state.requestId=pending.id;state.busy=true;applyCapabilities();void monitor(pending.id);
  }
  const latest=outputs.find(x=>x.media.kind==='video'&&isAvailable(x.media));if(latest&&!state.current)mountVideo(latest.job,latest.index);
}catch(e){if(version===galleryRequest)notice(e.message,true);}}

function renderImageFit(){
  const image=$('imagePreview'), [width,height]=dimensionsFor(state.preset.model,$('aspectRatio').value,state.mode);
  const different=!!state.file&&!!image.naturalWidth&&Math.abs((image.naturalWidth/image.naturalHeight)/(width/height)-1)>0.025;
  $('sourceAspectNote').hidden=!different;$('cropStartOption').hidden=!different;
  if(different)$('sourceAspectNote').textContent='Starting image '+image.naturalWidth+' × '+image.naturalHeight+' · Output '+width+' × '+height+'.';
}
async function imageForRender(file,width,height){
  if(!$('cropStart').checked||$('cropStartOption').hidden)return file;
  const image=$('imagePreview');
  await image.decode();
  const scale=Math.max(width/image.naturalWidth,height/image.naturalHeight);
  const sourceWidth=width/scale,sourceHeight=height/scale;
  const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;
  const context=canvas.getContext('2d');
  if(!context)throw new Error('This browser could not crop the image.');
  context.drawImage(image,(image.naturalWidth-sourceWidth)/2,(image.naturalHeight-sourceHeight)/2,
    sourceWidth,sourceHeight,0,0,width,height);
  const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/webp',0.93));
  if(!blob||blob.size>4_000_000)throw new Error('The cropped image needs to be smaller than 4 MB.');
  return new File([blob],'starting-frame.'+(blob.type==='image/webp'?'webp':'png'),{type:blob.type});
}
function updateDuration(){$('durationReadout').textContent='~'+(Number($('frames').value)/Number($('fps').value)).toFixed(1)+' seconds · '+$('frames').value+' frames at '+$('fps').value+' FPS';renderGenerationCost();}
for(const button of document.querySelectorAll('[data-seconds]'))button.onclick=()=>{const grid=Number($('frames').step),min=Number($('frames').min),frames=Math.min(min+Math.floor((362-min)/grid)*grid,min+Math.ceil((Number(button.dataset.seconds)*Number($('fps').value)-min)/grid)*grid);$('frames').value=String(frames);$('framesSlider').value=String(frames);updateDuration();};
for(const id of ['frames','fps','steps','motionBucket','motionScale']){for(const suffix of ['', 'Slider'])$(id+suffix).addEventListener('input',()=>{$(id+(suffix?'':'Slider')).value=$(id+suffix).value;updateDuration();});}
$('frames').addEventListener('change',()=>{const grid=Number($('frames').step),min=Number($('frames').min),value=Number($('frames').value);$('frames').value=String(Math.min(min+Math.floor((362-min)/grid)*grid,Math.max(min,min+Math.ceil((value-min)/grid)*grid)));$('framesSlider').value=$('frames').value;});
$('positivePrompt').addEventListener('input',()=>{updateSuggestions();updateBuilder();});
$('sourceImage').addEventListener('change',()=>{try{if($('sourceImage').files[0])setImage($('sourceImage').files[0]);}catch(e){notice(e.message,true);}});
$('removeImage').onclick=()=>{if(state.imageUrl)URL.revokeObjectURL(state.imageUrl);state.file=null;state.extension=null;state.imageUrl=null;$('imagePreview').hidden=true;$('uploadCopy').hidden=false;$('removeImage').hidden=true;$('extensionNote').hidden=true;$('sourceImage').value='';renderImageFit();};
for(const type of ['dragenter','dragover'])$('uploadZone').addEventListener(type,e=>{e.preventDefault();if(!state.submitting)$('uploadZone').classList.add('dragging');});
for(const type of ['dragleave','drop'])$('uploadZone').addEventListener(type,e=>{e.preventDefault();$('uploadZone').classList.remove('dragging');if(type==='drop'&&!state.submitting)try{setImage(e.dataTransfer.files[0]);}catch(error){notice(error.message,true);}});
$('qualityMode').onclick=()=>{state.workflowId='default';state.loraId='';state.mode='quality';$('boost').checked=false;$('steps').value=stepsForMode(state.preset,state.mode);$('stepsSlider').value=$('steps').value;applyCapabilities();saveCurrentPreferences();};
$('fastMode').onclick=()=>{state.workflowId='default';state.loraId='';state.mode='fast';$('boost').checked=false;$('steps').value=state.preset.fastSteps;$('stepsSlider').value=$('steps').value;applyCapabilities();saveCurrentPreferences();};
$('boost').onchange=()=>{state.workflowId='default';state.loraId='';state.mode=$('boost').checked?'fast':profile('quality')?.ready?'quality':'fast';$('steps').value=stepsForMode(state.preset,state.mode);$('stepsSlider').value=$('steps').value;applyCapabilities();saveCurrentPreferences();};
$('randomSeed').onchange=applyCapabilities;$('generationForm').addEventListener('submit',generate);
$('generationForm').addEventListener('change',saveCurrentPreferences);
$('loopVideo').onchange=()=>{$('videoPlayer').loop=$('loopVideo').checked;};
$('fullscreen').onclick=()=>{$('videoPlayer').requestFullscreen?.().catch(()=>notice('Fullscreen is unavailable on this device. Use the player controls.'));};
$('extend').onclick=()=>void extendCurrent();$('checkConnection').onclick=()=>void checkConnection();$('refreshGallery').onclick=()=>void refreshGallery();$('abandon').onclick=()=>void abandonJob();
$('checkRender').onclick=retryMonitoring;
$('provider').addEventListener('change',()=>{
  if(state.busy||state.unresolved){$('provider').value=state.provider;return;}
  state.provider=$('provider').value;state.workflowId='default';state.loraId='';state.instanceStatus=null;$('endingFrame').value='';
  try{localStorage.setItem('joshbox-provider',state.provider);}catch{}
  state.capabilities=null;applyCapabilities();void checkConnection();void checkInstance();
});
window.addEventListener('online',()=>{if(!document.hidden){void checkConnection();if(state.requestId)retryMonitoring();else void refreshGallery();}});
window.addEventListener('offline',()=>notice('Your phone is offline. Existing jobs are not resubmitted. Reconnect to check their status.',true));
$('useSample').onclick=async()=>{try{const response=await fetch('/sample-landscape.png');if(!response.ok)throw new Error('The sample image could not be loaded.');const blob=await response.blob();setImage(new File([blob],'sample-landscape.png',{type:'image/png'}));notice('Sample landscape selected. Describe its motion, then generate.');}catch(e){notice(e.message,true);}};
$('chooseGallery').onclick=()=>{$('imagePicker').showModal();};$('closePicker').onclick=()=>{$('imagePicker').close();};
$('workflowPicker').addEventListener('change',()=>{state.workflowId=$('workflowPicker').value;state.loraId='';applyCapabilities();});
$('loraPicker').addEventListener('change',()=>{state.loraId=$('loraPicker').value;applyCapabilities();});
$('loraStrength').addEventListener('input',()=>{$('loraStrengthLabel').textContent=Number($('loraStrength').value).toFixed(2);});
let instanceRequest=0;
let bootTimer, bootChecks=0;
let quoteRequest=0, quoteTimer;
function moneyRate(amount){return '$'+amount.toFixed(4)+'/hr';}
function money(amount){return amount<0.01&&amount>0?'< $0.01':'$'+amount.toFixed(2);}
function scheduleBootCheck(){
  clearTimeout(bootTimer);
  if(document.hidden||bootChecks>=12)return;
  bootChecks++;
  bootTimer=setTimeout(()=>{if(state.provider==='gcp')void checkInstance();},8000);
}
function estimateFor(quote,warm=false){
  const [width,height]=dimensionsFor(state.preset.model,$('aspectRatio').value,state.mode);
  return estimateGeneration({quote,model:state.preset.model,mode:state.mode,width,height,
    frames:Number($('frames').value),steps:Number($('steps').value),warm});
}
function renderGenerationCost(){
  const result=state.quotes;
  const market=result?.offers?.find(offer=>offer.target&&offer.provider==='gcp');
  const existing=result?.currentVast;
  const quote=state.provider==='gcp'?market:state.provider==='vast'&&existing?{...existing,provider:'vast',name:'Existing Vast.ai instance'}:null;
  for(const item of $('gpuOffers').querySelectorAll('[data-quote-id]')){
    const offer=result?.offers?.find(entry=>entry.id===item.dataset.quoteId);
    const estimate=estimateFor(offer);
    item.textContent=estimate?'One cold run · '+estimate.cost.map(money).join(' – ')+' USD'+(estimate.partial?' in known charges':''):'One-run estimate unavailable';
  }
  const estimate=estimateFor(quote,state.instanceStatus?.status?.toLowerCase()==='running'||!!quote?.running);
  $('generationCost').textContent=estimate?(estimate.partial?'Known charges estimate ':'Estimated generation cost ')+estimate.cost.map(money).join(' – ')+' USD':'Generation estimate unavailable';
  if(!estimate){
    $('generationCostDetails').textContent=state.provider==='default'?'Select Google Cloud or Vast.ai to see its price.':'A current quote for the configured instance is needed. Refresh prices to try again.';
    return;
  }
  const duration=estimate.renderMinutes.map(n=>Math.max(1,Math.round(n))).join('–');
  const parts=[moneyRate(knownHourly(quote))+' USD',
    duration+' min rendering ('+(estimate.benchmark?'scaled from one H3 Fast L4 run':'planning assumption')+')',
    estimate.warmupMinutes+' min warmup', '1 min saving'];
  if(estimate.disk)parts.push(estimate.disk.map(money).join(' – ')+' disk share included');
  else parts.push(quote.hourlyUsd==null?'disk price unavailable':'disk share unavailable');
  if(quote.provider==='gcp'&&quote.hourlyUsd==null)parts.push('other hourly charges unavailable');
  parts.push(estimate.network===null?'transfer excluded':money(estimate.network)+' transfer for 4 MB in and 20 MB out');
  parts.push('Disk charges can continue after shutdown.');
  $('generationCostDetails').textContent=parts.join(' · ');
}
async function selectReadyGpu(){
  const button=$('findReadyGpu'), feedback=$('readyGpuResult');
  if(state.busy||state.unresolved||state.submitting||button.disabled)return;
  const selection=()=>[state.preset.model,state.mode,state.workflowId,state.loraId].join('/');
  const current=selection();
  const estimate=state.quotes?.offers?.find(offer=>offer.target&&offer.provider==='gcp');
  const minutes=Math.ceil((estimate?estimateFor(estimate,true)?.renderMinutes?.[1]??45:45)+1);
  const query=new URLSearchParams({model:state.preset.model,mode:state.mode,workflow:state.workflowId,minutes:String(Math.min(120,minutes))});
  if(state.loraId)query.set('lora',state.loraId);
  button.disabled=true;feedback.textContent='Checking configured providers and workflow…';
  try{
    const result=await api('/api/gpu-orchestration?'+query);
    if(current!==selection()||state.busy||state.unresolved||state.submitting){feedback.textContent='Selection changed. Check again for the current workflow.';return;}
    const selected=result.candidates.find(item=>item.provider===result.recommended);
    if(!selected){feedback.textContent=result.candidates.map(item=>providerLabels[item.provider]+': '+item.blocker).join(' ');return;}
    if(state.provider!==selected.provider){
      state.provider=selected.provider;$('provider').value=selected.provider;state.instanceStatus=null;
      try{localStorage.setItem('joshbox-provider',state.provider);}catch{}
      // Preserve the model, workflow and LoRA the server just checked while reconnecting.
      void checkConnection();void checkInstance();
    }
    feedback.textContent=providerLabels[selected.provider]+' selected. '+money(selected.estimatedUsd)+' USD estimated for '+minutes+' min.';
  }catch(error){feedback.textContent=error.message;}
  finally{button.disabled=false;}
}
async function refreshGpuQuotes(){
  const current=++quoteRequest;
  $('refreshGpuQuotes').disabled=true;
  $('gpuQuoteStatus').textContent='Checking provider quotes…';
  try{
    const result=await api('/api/gpu-quotes');
    if(current!==quoteRequest)return;
    state.quotes=result;
    clearTimeout(quoteTimer);
    quoteTimer=setTimeout(()=>{
      $('gpuQuoteStatus').textContent='Quotes have expired. Refresh prices for a new comparison.';
      instanceControls(state.instanceStatus);renderGenerationCost();
    },quoteMaxAgeMs);
    const list=(result.offers||[]).map(offer=>{
      const item=document.createElement('article'), title=document.createElement('strong');
      item.className='gpu-offer';
      title.textContent=providerLabels[offer.provider]+' · '+offer.name;
      const specs=document.createElement('small');
      specs.textContent=offer.location+' · '+Math.round(offer.vramGiB)+' GiB VRAM · '+Math.round(offer.ramGiB)+' GiB RAM · '+offer.vcpus+' vCPUs';
      const rate=document.createElement('p');
      rate.textContent=moneyRate(knownHourly(offer))+' USD'+(offer.hourlyUsd==null?' known charges':'')+
        ' · compute '+moneyRate(offer.computeUsd)+(offer.diskUsd==null?' · disk unpriced':' · '+offer.diskSize+' GB disk '+moneyRate(offer.diskUsd))+
        (offer.extraUsd==null?'':' · other '+moneyRate(offer.extraUsd));
      const availability=document.createElement('small');
      availability.textContent=offer.availability+' '+offer.reliability;
      const source=document.createElement('small');
      source.textContent=offer.source+(offer.target?' · Configured VM':'')+' · '+new Date(offer.checkedAt).toLocaleTimeString();
      const cost=document.createElement('small');cost.dataset.quoteId=offer.id;
      item.append(title,specs,rate,cost,availability,source);
      if(offer.provider==='vast'){
        if(offer.marketSample){
          const sample=document.createElement('small');
          sample.textContent='Lower median in this search · '+moneyRate(offer.marketSample.lowerMedianUsd)+
            ' USD · '+offer.marketSample.hosts+' hosts with this GPU and VRAM';
          item.append(sample);
        }
        const network=document.createElement('small');
        network.textContent=offer.downloadUsd==null||offer.uploadUsd==null?'Transfer rates unavailable.':
          'Transfer USD/GB · '+money(offer.downloadUsd)+' in · '+money(offer.uploadUsd)+' out';
        item.append(network);
      }
      return item;
    });
    $('gpuOffers').replaceChildren(...list);
    $('gpuQuoteStatus').textContent=Object.values(result.notices||{}).filter(Boolean).join(' ')||'Live quotes in USD. Availability may change.';
  }catch(e){
    if(current!==quoteRequest)return;
    clearTimeout(quoteTimer);state.quotes=null;$('gpuOffers').replaceChildren();$('gpuQuoteStatus').textContent=e.message;
  }finally{
    if(current===quoteRequest){
      $('refreshGpuQuotes').disabled=false;instanceControls(state.instanceStatus);renderGenerationCost();
    }
  }
}
function instanceControls(status=null){
  const manage=state.provider==='gcp'||state.provider==='vast';
  $('refreshInstance').disabled=state.instanceBusy||!manage;
  // The server decides what is legal; the browser no longer hardcodes states.
  const quote=state.quotes?.offers?.find(offer=>offer.target&&offer.provider==='gcp');
  const guardedQuote=freshQuote(quote)&&quote.hourlyUsd!=null&&quote.hourlyUsd<=status?.autoPower?.hourlyUsd&&quote.quota==='pass';
  $('startInstance').textContent=status?.autoPower?'Start managed session':'▶ Start instance';
  $('startInstance').disabled=state.instanceBusy||state.busy||state.unresolved||!manage||!status?.configured||status?.canStart!==true||(!!status.autoPower&&!guardedQuote);
  $('stopInstance').disabled=state.instanceBusy||state.busy||state.unresolved||!manage||status?.canStop!==true;
}
async function checkInstance(){
  const request=++instanceRequest;
  const provider=state.provider;
  if(state.instanceStatus?.provider!==provider)state.instanceStatus=null;
  $('instanceCost').textContent='';
  if(provider==='default'){$('instanceStatus').textContent='Select a managed GPU';$('instanceDescription').textContent='Select Google Cloud or Vast.ai to manage an existing instance.';state.instanceStatus=null;instanceControls();return;}
  $('instanceStatus').textContent='Checking '+providerLabels[provider]+'…';instanceControls();
  try{
    const result=await api('/api/instances?provider='+encodeURIComponent(provider));
    if(request!==instanceRequest||provider!==state.provider)return;
    state.instanceStatus=result;
    if(result.session?.state==='starting'||(result.session?.ready&&!state.capabilities?.connected))scheduleBootCheck();
    if(result.session?.ready&&!state.capabilities?.connected)void checkConnection();
    $('instanceStatus').textContent=result.configured?result.status:'Not configured';
    $('instanceDescription').textContent=result.configured?result.name+' · '+providerLabels[provider]:'Add this instance’s ID and private API credentials in the JoshBox server configuration.';
    const facts=[];
    if(result.estimatedHourlyUsd!=null)facts.push('≈$'+result.estimatedHourlyUsd.toFixed(2)+'/hr'+(provider==='gcp'?' configured reference':''));
    if(result.autoPower?.minutes)facts.push('Up to three unfinished videos · '+result.autoPower.minutes+' min maximum · '+money(result.autoPower.maxSessionUsd??0)+' shared session ceiling');
    if(result.session?.state)facts.push(result.session.message||'Managed session '+result.session.state);
    if(result.elapsedMinutes>0)facts.push(result.elapsedMinutes+' min running');
    if(result.estimatedCostUsd>0)facts.push('≈$'+result.estimatedCostUsd.toFixed(2)+' estimated compute');
    if(provider==='gcp'&&result.status==='RUNNING'){
      if(result.runtimeGuard?.deadline)facts.push('Google Cloud shutdown '+new Date(result.runtimeGuard.deadline).toLocaleTimeString());
      else facts.push('Google Cloud shutdown deadline unavailable');
    }
    if(['terminated','stopped'].includes(result.status.toLowerCase())){
      facts.push(result.startBlockedReason||'If dedicated NAT was removed, restore it during the GPU session using the GCP runbook');
    }
    $('instanceCost').textContent=(result.autoStopped?result.message+' ':'')+(facts.length?facts.join(' · ')+'. ':'')+'Storage charges may continue while stopped.';
    instanceControls(result);applyCapabilities();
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
  const auto=action==='start'&&provider==='gcp'&&status.autoPower;
  const quote=auto&&state.quotes?.offers?.find(offer=>offer.target&&offer.provider==='gcp');
  if(auto&&(!freshQuote(quote)||quote.hourlyUsd==null))return;
  const terms=auto?'Session limit '+money(auto.maxSessionUsd??0)+' USD. Current quote '+moneyRate(quote.hourlyUsd)+'. Google Cloud stops the VM within '+auto.minutes+' minutes. Disk charges can continue after shutdown.':action==='start'?'GPU usage charges may begin.':'Only do this after your video is safely archived. Storage charges may continue.';
  if(!window.confirm((action==='start'?'Start ':'Stop ')+label+' instance “'+target+'”? '+terms))return;
  state.instanceBusy=true;instanceControls();
  try{
    const result=await api('/api/instances',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({provider,action,confirm:provider+':'+action,...(auto?{sessionId:crypto.randomUUID(),acceptedHourly:auto.hourlyUsd}:{})})});
    if(auto)bootChecks=0;
    notice(result.message);await checkInstance();
  }catch(e){notice(e.message,true);}
  finally{state.instanceBusy=false;instanceControls(state.instanceStatus);}
}
$('refreshGpuQuotes').onclick=()=>void refreshGpuQuotes();
$('findReadyGpu').onclick=()=>void selectReadyGpu();
$('refreshInstance').onclick=()=>{bootChecks=0;void checkInstance();};
$('startInstance').onclick=()=>void changeInstance('start');
$('stopInstance').onclick=()=>void changeInstance('stop');
document.addEventListener('visibilitychange',()=>{if(document.hidden){clearTimeout(state.pollTimer);state.pollGeneration++;clearTimeout(bootTimer);return;}void checkInstance();if(state.requestId)void monitor(state.requestId);});

const lastSelection=readSelection(localStorage);const lastPreset=presets.find(p=>p.model===lastSelection?.model);if(lastPreset&&lastPreset.profiles[lastSelection.mode])selectPreset(lastPreset,lastSelection.mode);
restorePreferences();updateSuggestions();applyCapabilities();void checkConnection();void checkInstance();void refreshGallery();void refreshGpuQuotes();
