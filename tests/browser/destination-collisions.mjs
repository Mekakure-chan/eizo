import assert from 'node:assert/strict';
import {openLegacyFile} from './list-actions.mjs';
import {seedFolderSetting} from './folder-presets.mjs';

// Let a second tab use real filesystem handles at specific points of a save.
export function pauseDestination() {
  const get = FileSystemDirectoryHandle.prototype.getFileHandle;
  FileSystemDirectoryHandle.prototype.getFileHandle = async function(name, options) {
    const hold = this.name === 'reservation-test' && ['race-folderracefile.mp4','race-folderracedir.mp4'].includes(name);
    if (options?.create && (hold || (this.name === 'reservation-removed' && name === 'race-folderremoved.mp4'))) {
      await navigator.locks.request('fixture-reserve/'+name,() => {});
    }
    return get.call(this,name,options);
  };
  const create = FileSystemFileHandle.prototype.createWritable;
  FileSystemFileHandle.prototype.createWritable = async function(...args) {
    const name = this.name;
    if (name === 'race-folderbusyfile.mp4') await navigator.locks.request('fixture-reserve/'+name,() => {});
    if (name !== 'race-folderlatechange.mp4') return create.apply(this,args);
    // On browsers without exclusive writers, a second writer can commit while
    // our export is still staged. Ignore the optional mode only for this file.
    const writer = await create.call(this);
    const write = writer.write.bind(writer);
    writer.write = async chunk => {
      await write(chunk);
      await navigator.locks.request('fixture-reserve/'+name,() => {});
    };
    return writer;
  };
}

export async function testFolderCollision({mode,context,base,top,worker,until,bytes}) {
  const folder = mode === 'folderremoved' ? 'reservation-removed' : 'reservation-test';
  await worker.evaluate(seedFolderSetting,{name:folder});
  const list = await context.newPage();
  const label = 'race-'+mode, name = label+'.mp4', other = 'another completed file';
  try {
    await list.goto(base+'/manager.html');
    const id = await list.evaluate(async ({top,label,name}) => {
      await new Promise(held => {
        void navigator.locks.request('fixture-reserve/'+name,() => new Promise(release => { window.freeName=release; held(); }));
      });
      const url=top+'/collisions/'+label;
      await (await import('./jobs.mjs')).openTransfer({kind:'file',label,extension:'mp4',url:top+'/clip.mp4',sourceUrl:url});
      return (await import('./queue.mjs')).pageId(url);
    },{top,label,name});
    await until(() => list.evaluate(async name => (await navigator.locks.query()).pending.some(lock=>lock.name==='fixture-reserve/'+name),name),'save reached the requested collision point');
    await list.evaluate(async ({mode,name,other,folder}) => {
      const root = await navigator.storage.getDirectory(), dir = await root.getDirectoryHandle(folder);
      if (mode === 'folderremoved') await root.removeEntry(folder);
      else if (mode === 'folderracedir') await dir.getDirectoryHandle(name,{create:true});
      else {
        const writer = await (await dir.getFileHandle(name,{create:true})).createWritable();
        await writer.write(other);
        if (mode === 'folderbusyfile') window.finishOther = () => writer.close();
        else await writer.close();
      }
      freeName();
    },{mode,name,other,folder});
    // Automatic saving passes through ready once before writing. Wait for the
    // actual save outcome, not a stale pre-save row in the manager.
    await until(() => list.evaluate(async id => {
      const {state} = await (await import('./queue.mjs')).readEntry(id);
      return state?.phase === 'saved' || (state?.phase === 'ready' && state.text.includes('保存できませんでした'));
    },id),'save result after the competing entry was created');
    if (mode === 'folderremoved') {
      const state = await list.evaluate(async id => (await (await import('./queue.mjs')).readEntry(id)).state,id);
      assert.equal(state.phase,'ready');
      assert.match(state.text,/保存先のフォルダー/);
      await worker.evaluate(seedFolderSetting,{name:'reservation-restored'});
      await list.reload();
      const row = list.locator('#list li[data-id="'+id+'"]');
      await row.getByRole('button',{name:'保存',exact:true}).click();
      await row.locator('.phase[data-state="saved"]').waitFor();
      const saved = await list.evaluate(async name => {
        const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('reservation-restored');
        const h = await dir.getFileHandle(name);
        return [...new Uint8Array(await (await h.getFile()).arrayBuffer())];
      },name);
      assert.deepEqual(saved,[...bytes]);
      console.log('released the write slot after the folder disappeared and saved the retained video to a new folder');
      return;
    }
    await list.evaluate(() => window.finishOther?.());
    const result = await list.evaluate(async ({name,label}) => {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('reservation-test');
      const found = {};
      for await (const e of dir.values()) {
        if (!e.name.startsWith(label)) continue;
        if (e.kind === 'directory') found[e.name] = 'directory';
        else if (e.name === name) found[e.name] = await (await e.getFile()).text();
        else found[e.name] = [...new Uint8Array(await (await e.getFile()).arrayBuffer())];
      }
      return found;
    },{name,label});
    assert.ok(result[name] === (mode === 'folderracedir' ? 'directory' : other),'the competing entry must survive');
    const state = await list.evaluate(async id => (await (await import('./queue.mjs')).readEntry(id)).state,id);
    assert.equal(state.phase,'saved','continue automatically with the next name: '+state.text);
    assert.deepEqual(result[label+' (2).mp4'],[...bytes]);
    console.log(mode,'kept the competing entry and saved the complete numbered video');
  } finally { await list.evaluate(()=>window.freeName?.()).catch(()=>{}); await list.close(); }
}

export async function testChangedPickedFile({context,base,top,worker,nextQueue,until,bytes}) {
  const list = await context.newPage(), source = await context.newPage();
  let owner;
  try {
    await list.goto(base+'/manager.html');
    await source.goto(top+'/file-watch?case=changed-picker');
    const tabId = await worker.evaluate(async url => (await chrome.tabs.query({url}))[0].id,source.url());
    owner = await openLegacyFile(list,source,tabId,nextQueue);
    await owner.locator('#phase[data-state="ready"]').waitFor();
    await list.evaluate(async () => {
      const h = await (await navigator.storage.getDirectory()).getFileHandle('chosen-existing.mp4',{create:true});
      const w = await h.createWritable(); await w.write('older completed video'); await w.close();
      await new Promise(held => {
        void navigator.locks.request('embedded-video-saver/export/0',() => new Promise(release => {window.freeSlot=release;held();}));
      });
    });
    await owner.evaluate(() => {
      window.showSaveFilePicker = async () => (await navigator.storage.getDirectory()).getFileHandle('chosen-existing.mp4');
    });
    await owner.locator('#save').click();
    await until(() => list.evaluate(async () => (await navigator.locks.query()).pending.some(lock=>lock.name==='embedded-video-saver/export/0')),'selected file is queued');
    await list.evaluate(async () => {
      const h = await (await navigator.storage.getDirectory()).getFileHandle('chosen-existing.mp4');
      const w = await h.createWritable(); await w.write('other completed video'); await w.close(); freeSlot();
    });
    await owner.locator('#phase:is([data-state="ready"],[data-state="saved"])').waitFor();
    const contents = name => list.evaluate(async name => {
      const file = await (await (await navigator.storage.getDirectory()).getFileHandle(name)).getFile();
      return [...new Uint8Array(await file.arrayBuffer())];
    },name);
    assert.ok(Buffer.from(await contents('chosen-existing.mp4')).toString() === 'other completed video','a queued save must not overwrite a newer file');
    assert.equal(await owner.locator('#phase').getAttribute('data-state'),'ready');
    // Explicitly choosing an unchanged existing file on retry may replace it.
    await list.evaluate(async () => {
      const h = await (await navigator.storage.getDirectory()).getFileHandle('chosen-retry.mp4',{create:true});
      const w = await h.createWritable(); await w.write('replace this file'); await w.close();
    });
    await owner.evaluate(() => {
      window.showSaveFilePicker = async () => (await navigator.storage.getDirectory()).getFileHandle('chosen-retry.mp4',{create:true});
    });
    await owner.locator('#save').click();
    await owner.locator('#phase[data-state="saved"]').waitFor();
    assert.deepEqual(Buffer.from(await contents('chosen-retry.mp4')),bytes);
    console.log('retained a file changed after choosing it and saved the acquired video on retry');
  } finally {
    await list.evaluate(()=>window.freeSlot?.()).catch(()=>{});
    if (owner && !owner.isClosed()) await owner.close();
    await list.close(); await source.close();
  }
}
