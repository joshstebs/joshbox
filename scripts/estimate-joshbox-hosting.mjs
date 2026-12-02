/** JoshBox Cloudflare R2 illustrative cost model (USD). No network calls. */
export const R2_FREE_STORAGE_GB_MONTH=10;
export const R2_FREE_CLASS_A=1_000_000;
export const R2_FREE_CLASS_B=10_000_000;
export const R2_GB_MONTH_USD=0.015;
export const R2_CLASS_A_MILLION_USD=4.50;
export const R2_CLASS_B_MILLION_USD=0.36;
export const WORKERS_PAID_BASE_USD=5;

/**
 * Steady-state estimate for short-lived completed videos only.
 * The expiry scanner may retain expired objects up to ~24 h longer; the
 * result includes a conservative 1-day deletion buffer.
 */
export function estimateTemporaryVideos({videosPerDay,mbPerVideo=10,retentionHours=72}){
  for(const [k,v] of Object.entries({videosPerDay,mbPerVideo,retentionHours})){
    if(!Number.isFinite(v)||v<0)throw new Error(k+' must be non-negative');
  }
  if(!Number.isSafeInteger(videosPerDay)||retentionHours<24||retentionHours>168)throw new Error('Use whole videos/day and a 1–7 day retention period');
  const liveVideos=videosPerDay*retentionHours/24;
  const gbAtExpiry=liveVideos*mbPerVideo/1000;
  const gbWithCleanupBuffer=(liveVideos+videosPerDay)*mbPerVideo/1000;
  return {liveVideos,gbAtExpiry,gbWithCleanupBuffer,storageFreeTierGb:10,
    fitsR2FreeStorage:gbWithCleanupBuffer<=10,
    caveat:'Assumes uniform daily production, decimal MB/GB; excludes non-video objects and other account storage.'};
}

/** Average GB stored for the entire month, not monthly download GB. */
export function estimateLightUse({
  averageStoredGbMonth,
  r2ClassAOps=100,
  r2ClassBOps=1_000,
  workersPlan='free',
}){
  for(const [name,value] of Object.entries({averageStoredGbMonth,r2ClassAOps,r2ClassBOps})){
    if(typeof value!=='number'||!Number.isFinite(value)||value<0)throw new Error(name+' must be non-negative');
  }
  if(!Number.isSafeInteger(r2ClassAOps)||!Number.isSafeInteger(r2ClassBOps))throw new Error('Operations must be whole numbers');
  if(workersPlan!=='free'&&workersPlan!=='paid')throw new Error('Workers plan must be free or paid');
  // Conservative whole-billing-unit estimate. Invoice/other services may differ.
  const billedStorageGb=Math.max(0,Math.ceil(averageStoredGbMonth)-R2_FREE_STORAGE_GB_MONTH);
  const billedClassAMillion=Math.max(0,Math.ceil((r2ClassAOps-R2_FREE_CLASS_A)/1_000_000));
  const billedClassBMillion=Math.max(0,Math.ceil((r2ClassBOps-R2_FREE_CLASS_B)/1_000_000));
  const storageUsd=Math.round(billedStorageGb*R2_GB_MONTH_USD*1000)/1000;
  const operationsUsd=billedClassAMillion*R2_CLASS_A_MILLION_USD+billedClassBMillion*R2_CLASS_B_MILLION_USD;
  const workersBaseUsd=workersPlan==='paid'?WORKERS_PAID_BASE_USD:0;
  return {storageUsd,operationsUsd,workersBaseUsd,estimatedMonthlyUsd:Math.round((storageUsd+operationsUsd+workersBaseUsd)*1000)/1000,
    note:'Illustrative estimate, not an invoice. Assumes R2 Standard, no Workers request/CPU overages, no other account storage, no paid GPU/Oracle resources, no extras.'};
}
if(process.argv[1]?.endsWith('estimate-joshbox-hosting.mjs')){
  const gigabytes=Number(process.argv[2]);
  const workersPlan=process.argv.includes('--paid')?'paid':'free';
  try{
    if(process.argv.length<3)throw new Error('Provide average stored GB-month, e.g. 20');
    console.log(JSON.stringify(estimateLightUse({averageStoredGbMonth:gigabytes,workersPlan}),null,2));
  }catch(e){console.error(e.message);process.exitCode=1;}
}
