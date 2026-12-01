import assert from 'node:assert/strict';
import test from 'node:test';
import {phaseLabel, recoverBackgroundRun} from '../extension/queue.mjs';
import {mp4StatusText} from '../extension/mp4-merge-error.mjs';

async function recovery(t,item) {
  const id = 'a'.repeat(64), run = crypto.randomUUID();
  const status = 'download-state:'+id, download = 'export-download:'+run;
  const data = {['download-page:'+id]:{id,run,incognito:false,runner:'engine'},
    [status]:{run,phase:'saving',saveStage:'writing',backgroundSave:true,output:{extension:'mp4'}},[download]:73};
  const removed = [];
  const session = {
    get:async keys => Object.fromEntries([].concat(keys).map(key => [key,data[key]])),
    set:async patch => Object.assign(data,patch), remove:async key => { delete data[key]; }
  };
  globalThis.chrome = {runtime:{getURL:path => 'chrome-extension://fixture/'+path,getContexts:async () => []},
    extension:{inIncognitoContext:false},scripting:{unregisterContentScripts:async () => {}},storage:{session},
    downloads:{search:async ({id}) => id === 73 ? [item] : []}};
  Object.defineProperty(navigator,'storage',{configurable:true,value:{getDirectory:async () => ({
    getDirectoryHandle:async () => ({removeEntry:async name => { removed.push(name); }})
  })}});
  t.after(() => { delete globalThis.chrome; delete navigator.storage; });
  const {inlineEngine} = await import('../extension/engine-host.mjs');
  return {data,status,download,removed,run,session,recover:() => recoverBackgroundRun(id,run,false,inlineEngine)};
}

test('losing a recovered completion write retains both the browser download ID and the original file until it is recorded', async t => {
  const job = await recovery(t,{state:'complete'});
  const commit = job.session.set;
  job.session.set = async () => { throw Error('session write unavailable'); };
  await assert.rejects(job.recover(),/session write unavailable/);
  assert.equal(job.data[job.download],73);
  assert.deepEqual(job.removed,[]);
  job.session.set = commit;
  assert.equal(await job.recover(),true);
  assert.equal(job.data[job.status].phase,'saved');
  assert.equal(job.data[job.download],undefined);
  assert.deepEqual(job.removed,[job.run]);
  assert.equal(await job.recover(),false);
});

test('recovered and older history entries retain the partial live status and its reason', async t => {
  const job = await recovery(t,{state:'complete'});
  const interruption = '次のライブ区間を取得する前に配信が途切れました。';
  job.data[job.status].output.interruption = interruption;
  job.data[job.status].tsFallback = 'accepted';
  assert.equal(await job.recover(),true);
  const saved = job.data[job.status];
  assert.equal(phaseLabel(saved),'保存済み（TS・一部）');
  assert.ok(mp4StatusText(saved).includes(interruption));
  const older = {phase:'saved',text:'動画を保存しました。',output:{interruption}};
  assert.equal(phaseLabel(older),'保存済み（一部）');
  assert.ok(mp4StatusText(older).includes(interruption));
});

test('recovering a browser download distinguishes disk full and keeps the acquired file for a save retry', async t => {
  const item = {state:'in_progress'}, job = await recovery(t,item);
  assert.equal(await job.recover(),false);
  assert.equal(job.data[job.download],73);
  Object.assign(item,{state:'interrupted',error:'FILE_NO_SPACE'});
  assert.equal(await job.recover(),true);
  const ready = job.data[job.status];
  assert.equal(ready.phase,'ready');
  assert.equal(ready.spaceBlocked,true);
  assert.match(ready.text,/保存先のドライブの空き容量が足りません/);
  assert.equal(ready.output.extension,'mp4');
  assert.deepEqual(job.removed,[]);
  assert.equal(job.data[job.download],undefined);
});

test('an orphaned acquisition releases its files only after the interruption is recorded', async t => {
  const job = await recovery(t,{});
  job.data[job.status] = {run:job.run,phase:'fetching'};
  delete job.data[job.download];
  const commit = job.session.set;
  job.session.set = async () => { throw Error('state not recorded'); };
  await assert.rejects(job.recover(),/state not recorded/);
  assert.deepEqual(job.removed,[]);
  job.session.set = commit;
  await job.recover();
  assert.equal(job.data[job.status].phase,'interrupted');
  assert.deepEqual(job.removed,[job.run]);
});
