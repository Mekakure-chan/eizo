import assert from 'node:assert/strict';
import { tsSegmentReads } from './ts-fallback.mjs';

const automaticMessages = {
  tsqueueack: ['saveQueued','delivered','mp4'],
  tswriteunsent: ['saving','unsent','mp4'],
  tsautounsent: ['saving','unsent','ts'],
  tsautoack: ['saving','delivered','ts'],
  tsautorace: ['saving','delayed','ts']
};
export const tsRecoveryCases = ['tsaskunsent','tsdeclineunsent','tsdeclineack','tsrawretry','tsautoio','tsioerrorunsent','tsstalediscard','tsstalelist',...Object.keys(automaticMessages)];

async function arm(list,id,phase,delivery,format = '') {
  await list.evaluate(({id,phase,delivery,format}) => {
    localStorage.setItem('fixture-lost-finish',id+'|'+phase);
    localStorage.setItem('fixture-finish-delivery',delivery);
    localStorage.setItem('fixture-finish-format',format);
  },{id,phase,delivery,format});
}

async function waitForLostMessage(list,worker,until,run) {
  await until(() => list.evaluate(run => localStorage.getItem('fixture-finish-dropped') === run,run),'injected message loss');
  await until(() => worker.evaluate(async run => {
    const activity = await chrome.runtime.sendMessage({destination:'hls-engine',action:'running?',run}).catch(() => null);
    return !activity?.running;
  },run),'TS operation to finish');
}

async function hasSpool(list,run) {
  return list.evaluate(async run => {
    try {
      const root = await navigator.storage.getDirectory();
      await (await root.getDirectoryHandle('download-queue-v1')).getDirectoryHandle(run);
      return true;
    } catch (error) { if (error.name === 'NotFoundError') return false; throw error; }
  },run);
}

async function destination(list, folder) {
  return list.evaluate(async folder => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(folder);
    const result = {};
    for await (const h of dir.values()) if (h.name.startsWith('parallel-export-ts')) {
      result[h.name] = [...new Uint8Array(await (await h.getFile()).arrayBuffer())];
    }
    return result;
  },folder);
}

async function delayDiscard(list, queue, id, run, until, fromList) {
  const name = await list.evaluate(async run => {
    const name = (await import('./queue-files.mjs')).runLock(run);
    await new Promise(held => {
      void navigator.locks.request(name, () => new Promise(release => {
        window.releaseDiscard = release; held();
      }));
    });
    return name;
  },run);
  try {
    const tab = fromList ? list : queue;
    tab.once('dialog',dialog => dialog.accept());
    const button = fromList ? list.locator('#list li[data-id="'+id+'"] [data-action="discard"]') : queue.locator('#discard');
    await button.click();
    await until(() => list.evaluate(async name => (await navigator.locks.query()).pending.some(lock => lock.name === name),name),'discard waiting for the previous export');
    await list.evaluate(async ({id,run}) => {
      const {readEntry,writeState} = await import('./queue.mjs');
      const {settleTsFailure} = await import('./queue-transfer.mjs');
      const {state} = await readEntry(id);
      if (!await writeState(id,run,{...state,phase:'saving'},'ready')) throw Error('export did not start');
      await settleTsFailure(run,state,'テスト用の変換エラー。','ask',next => writeState(id,run,next,'saving'));
    },{id,run});
  } finally {
    await list.evaluate(async name => { window.releaseDiscard(); await navigator.locks.request(name,() => {}); },name);
  }
  const state = await list.evaluate(async id => (await (await import('./queue.mjs')).readEntry(id)).state,id);
  assert.equal(state.phase,'ready','an earlier discard must not delete bytes offered for TS recovery');
  assert.equal(state.tsFallback,'ask');
  assert.ok(await hasSpool(list,run));
}

export async function testTsSaveRecovery({mode,context,base,top,worker,nextQueue,until,allowSave,bytes}) {
  const list = await context.newPage(), title = 'parallel-export-'+mode, folder = 'TS-recovery-'+mode;
  const url = top+'/ts-fallback/'+mode+'/playlist.m3u8';
  const explicit = mode === 'tsrawretry', diskError = mode === 'tsautoio' || mode === 'tsioerrorunsent';
  const autoHandoff = automaticMessages[mode];
  const decline = mode.startsWith('tsdecline');
  let queue;
  try {
    await list.goto(base+'/manager.html');
    await list.locator('#ts-fallback').selectOption(explicit ? 'stop' : diskError || autoHandoff ? 'auto' : 'ask');
    const opening = nextQueue();
    await list.evaluate(async ({url,title}) => (await import('./jobs.mjs')).openTransfer({kind:'hls',url,label:title}),{url,title});
    queue = await opening;
    await queue.locator('#phase[data-state="ready"]').waitFor();
    const id = new URL(queue.url()).searchParams.get('q');
    const state = () => list.evaluate(async id => (await (await import('./queue.mjs')).readEntry(id)).state,id);
    const {run} = await state(), reads = tsSegmentReads(mode);
    assert.ok(reads >= 2);
    if (mode.startsWith('tsstale')) {
      await until(async () => !(await state()).folderSavePending,'initial folder lookup to finish');
      await delayDiscard(list,queue,id,run,until,mode === 'tsstalelist');
    }
    if (decline || mode === 'tsaskunsent') {
      if (!decline) await arm(list,id,'ready','unsent');
      await queue.locator('#save').click();
      if (decline) {
        await queue.getByRole('button',{name:'保存しない',exact:true}).waitFor();
        await arm(list,id,'canceled',mode.endsWith('ack') ? 'delivered' : 'unsent');
        await queue.locator('#discard').click();
      }
      await waitForLostMessage(list,worker,until,run);
      const result = await state();
      assert.equal(result.phase,decline ? 'canceled' : 'ready','the recorded state must match the decision');
      assert.equal(await hasSpool(list,run),!decline,'retain only unconfirmed TS data');
      if (decline) return;
      assert.equal(result.tsFallback,'ask');
      await queue.close();
    }
    if (explicit) {
      await allowSave(false);
      await queue.locator('#raw').click();
      await until(async () => { const s = await state(); return s.phase === 'ready' && /キャンセル|保存できません/.test(s.text); },'canceled TS save');
      assert.ok(await hasSpool(list,run));
      await allowSave(true);
    }
    const filename = title+'.ts', copy = title+' (2).ts';
    const sentinel = [17,24,83];
    await list.evaluate(async ({folder,filename,sentinel,fail}) => {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(folder,{create:true});
      const writer = await (await dir.getFileHandle(filename,{create:true})).createWritable();
      await writer.write(new Uint8Array(sentinel)); await writer.close();
      if (fail) localStorage.setItem('fixture-failed-export',fail);
      sessionStorage.setItem('fixture-folder',folder);
    },{folder,filename,sentinel,fail:diskError ? copy : null});
    if (autoHandoff) await arm(list,id,...autoHandoff);
    if (mode === 'tsioerrorunsent') await arm(list,id,'ready','unsent','ts');
    await list.locator('#choose-folder').click();
    await list.locator('#folder-name').filter({hasText:folder}).waitFor();
    const row = list.locator('#list li[data-id="'+id+'"]');
    if (autoHandoff || mode === 'tsioerrorunsent') {
      await waitForLostMessage(list,worker,until,run);
      assert.equal((await state()).phase,diskError ? 'ready' : 'saved','the TS handoff and a real disk error must each keep their intended outcome');
    }
    if (diskError) {
      await until(async () => { const s = await state(); return s.phase === 'ready' && s.text.includes('テスト用の保存失敗'); },'failed disk commit to retain TS');
      assert.ok(await hasSpool(list,run));
      assert.deepEqual(await destination(list,folder),{[filename]:sentinel});
    }
    if (!explicit && !autoHandoff) await row.getByRole('button',{name:'TSで保存',exact:true}).click();
    await until(async () => ['saved','mergeFailed'].includes((await state()).phase),'final TS save disposition');
    assert.equal((await state()).phase,'saved','the retry must save the originally selected TS');
    const padding = Buffer.alloc(188,0xff); padding.set([0x47,0x1f,0xff,0x10]);
    assert.deepEqual(await destination(list,folder),{[filename]:sentinel,[copy]:[...bytes,...padding]});
    await until(async () => !await hasSpool(list,run),'committed TS to release the temporary file');
    assert.equal(tsSegmentReads(mode),reads,'a saved or retried TS must use the already acquired bytes');
  } finally {
    if (explicit) await allowSave(true);
    await list.evaluate(() => {
      for (const key of ['fixture-lost-finish','fixture-finish-delivery','fixture-finish-format','fixture-finish-dropped','fixture-failed-export']) localStorage.removeItem(key);
      return chrome.storage.local.remove('hls-ts-fallback:normal');
    });
    if (queue && !queue.isClosed()) await queue.close();
    await list.close();
  }
}
