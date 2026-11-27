
import test from 'node:test';
import assert from 'node:assert/strict';
import {skuRate, spotQuota, vastQuote} from '../lib/gpu-quotes.mts';
import {estimateGeneration} from '../public/generation-cost.js';

test('catalog accepts one current USD unit price and rejects incompatible terms', () => {
  const price = {currencyCode:'USD', valueType:'rate', rate:{unitInfo:{unit:'GiBy.h',unitQuantity:{value:'1'}},
    tiers:[{startAmount:{value:'0'},listPrice:{currencyCode:'USD',units:'0',nanos:1350000}}]}};
  assert.equal(skuRate(price,'GiBy.h'),0.00135);
  assert.equal(skuRate(price,'h'),null);
  assert.equal(skuRate({...price,currencyCode:'CAD'},'GiBy.h'),null);
  price.rate.tiers.push(price.rate.tiers[0]);
  assert.equal(skuRate(price,'GiBy.h'),null);
});

test('positive Spot quotas never imply actual capacity', () => {
  const metric = (name, limit, usage) => ({metric:name,limit,usage});
  const regional = [metric('PREEMPTIBLE_CPUS',32,0),metric('PREEMPTIBLE_NVIDIA_L4_GPUS',1,0)];
  const all = [metric('GPUS_ALL_REGIONS',4,1)];
  assert.equal(spotQuota(regional,all,16,1),'pass');
  assert.equal(spotQuota(regional,[metric('GPUS_ALL_REGIONS',4,4)],16,1),'blocked');
  assert.equal(spotQuota([regional[0],metric('PREEMPTIBLE_NVIDIA_L4_GPUS',1,1)],all,16,1),'blocked');
  assert.equal(spotQuota([regional[0],metric('PREEMPTIBLE_NVIDIA_L4_GPUS',0,0)],all,16,1),'unknown');
  assert.equal(spotQuota(regional,[],16,1),'unknown');
});

test('Vast comparison uses published storage-inclusive prices and filters unrentable offers', () => {
  const offer = {id:7, gpu_name:'L4', verification:'verified', rentable:true, rented:false, num_gpus:1,
    cpu_cores_effective:8, gpu_ram:24576, cpu_ram:65536, disk_space:220, dph_total:0.62,
    storage_total_cost:0.12, reliability:0.994, inet_down_cost:0.002, inet_up_cost:0.02};
  const quote = vastQuote(offer,160,'2026-11-27T20:00:00Z');
  assert.equal(quote.hourlyUsd,0.62);
  assert.equal(quote.computeUsd,0.50);
  assert.equal(quote.diskUsd,0.12);
  assert.equal(quote.vramGiB,24);
  assert.match(quote.reliability,/99.4% host/);
  assert.equal(vastQuote({...offer,rented:true},160,quote.checkedAt),null);
  assert.equal(vastQuote({...offer,cpu_ram:20000},160,quote.checkedAt),null);
});

test('estimated per-video cost includes warmup, saving, disk share and separately priced traffic', () => {
  const checkedAt = '2026-11-27T20:00:00Z';
  const now = Date.parse(checkedAt)+100;
  const quote = {checkedAt,provider:'gcp',name:'NVIDIA L4',hourlyUsd:0.75, computeUsd:0.60,
    diskUsd:0.10,extraUsd:0.05, downloadUsd:0,uploadUsd:0.10};
  const scene = {quote,mode:'fast',model:'minimax_h3',width:1024,height:576,frames:124,steps:4,now};
  const cold = estimateGeneration(scene);
  const warm = estimateGeneration({...scene,warm:true});
  assert.equal(cold.benchmark,true);
  assert.equal(cold.warmupMinutes,3);
  assert.equal(cold.network,0.002);
  assert.ok(Math.abs(cold.cost[0]-warm.cost[0]-3*0.75/60)<1e-9);
  assert.equal(cold.partial,false);
  assert.equal(estimateGeneration({...scene,now:now+300000}),null);
  assert.deepEqual(estimateGeneration({...scene,mode:'quality'}).renderMinutes,[15,45]);
});
