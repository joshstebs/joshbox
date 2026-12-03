import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {reserveVideoSql} from '../lib/video-queue.mts';
import {readPreferences,savePreferences,readSelection} from '../public/studio-preferences.js';

test('queue bounds unfinished work, preserves idempotency and isolates owners',()=>{
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE jobs (id TEXT PRIMARY KEY,user_id TEXT,kind TEXT,media TEXT,created_at INTEGER,prompt TEXT,negative TEXT,mode TEXT,aspect TEXT,seed INTEGER,duration INTEGER,parent_job_id TEXT,remote_id TEXT,status TEXT,message TEXT,updated_at INTEGER)');
  const put=(id,owner)=>db.prepare(reserveVideoSql()).all(id,owner,'video','[]',1,'lake','','fast','landscape',1,null,null,'proxy:gcp:'+id,'queued',null,1,owner);
  for(const id of ['a','b','c'])assert.equal(put(id,'one').length,1);
  assert.equal(put('d','one').length,0);
  assert.equal(put('a','two').length,0);
  assert.equal(put('other','two').length,1);
  db.prepare('UPDATE jobs SET status=? WHERE id=?').run('complete','a');
  assert.equal(put('d','one').length,1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n,5);
  db.prepare('UPDATE jobs SET status=? WHERE id=?').run('failed','b');
  const reclaim=db.prepare(reserveVideoSql(true));
  const args=['lake','','fast','landscape',1,null,null,'proxy:vast:b','submitting',null,2,'b','one','proxy:gcp:b','failed',1,'one'];
  assert.equal(reclaim.all(...args).length,1);
  assert.equal(reclaim.all(...args).length,0);
  db.close();
});

test('saved settings survive reload and reject corrupt values',()=>{
  const data=new Map(),storage={getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v)};
  assert.equal(savePreferences(storage,'minimax_h3',{mode:'fast',aspect:'landscape',frames:124,fps:24,steps:4,seed:42,randomize:true}),true);
  assert.deepEqual(readSelection(storage),{model:'minimax_h3',mode:'fast'});
  assert.equal(readPreferences(storage,'minimax_h3','fast').steps,4);
  assert.equal(readPreferences(storage,'minimax_h3','quality'),null);
  savePreferences(storage,'wan22_14b',{mode:'fast',frames:-1,steps:Infinity,prompt:'not restored',aspect:'invalid'});
  assert.deepEqual(readPreferences(storage,'wan22_14b','fast'),{});
  storage.setItem('joshbox-settings-v1','broken');assert.equal(readPreferences(storage,'minimax_h3','fast'),null);
});
