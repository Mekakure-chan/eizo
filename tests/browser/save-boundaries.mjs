import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { openLegacyFile } from './list-actions.mjs';

export const lostReplyCases = ['finishready','finishsaved','readyack','savedack','readyunsent','savedunsent',
  'savedrace','downloadack','downloadpoll','folderunsent'];

// The real offscreen document writes the files. Interrupt one message either
// before delivery or after the worker has committed its result.
export function loseFinishedReply() {
  const send = chrome.runtime.sendMessage.bind(chrome.runtime);
  let delayed;
  chrome.runtime.sendMessage = async (...args) => {
    const msg = args[0], key = msg?.op === 'write' ? msg.state.phase : msg?.op;
    if (msg?.destination === 'hls-host' && key === 'fetching' && msg.expectedPhase === 'queued' &&
        localStorage.getItem('fixture-pause-claim') === msg.id) {
      await navigator.locks.request('fixture-claim/'+msg.id,() => {});
    }
    if (delayed && msg?.id === delayed[0].id && msg.op === 'state') {
      const snapshot = await send(...args);
      const original = delayed;
      delayed = null;
      await send(...original);
      return snapshot;
    }
    const format = localStorage.getItem('fixture-finish-format');
    if (msg?.destination === 'hls-host' && localStorage.getItem('fixture-lost-finish') === msg.id+'|'+key &&
        (!format || msg.state?.output?.extension === format)) {
      localStorage.removeItem('fixture-lost-finish');
      const delivery = localStorage.getItem('fixture-finish-delivery');
      if (delivery === 'delayed') delayed = args;
      else if (delivery !== 'unsent') await send(...args);
      localStorage.setItem('fixture-finish-dropped',msg.run);
      throw Error('Test: completion response lost');
    }
    return send(...args);
  };
}

export async function testFinishedReply({mode,context,base,top,startFromToolbar,worker,until,lastNative,bytes}) {
  const source = await context.newPage(), list = await context.newPage();
  try {
    await source.goto(top+'/file-watch?case='+mode);
    await list.goto(base+'/manager.html');
    const {id,tabId} = await list.evaluate(async url => ({
      id:await (await import('./queue.mjs')).pageId(url),tabId:(await chrome.tabs.query({url}))[0].id
    }),source.url());
    const duringAcquisition = ['finishready','readyack','readyunsent'].includes(mode);
    const automatic = mode === 'folderunsent';
    const key = mode === 'downloadack' ? 'download' : mode === 'downloadpoll' ? 'download-state'
      : mode.startsWith('finish') ? 'finished' : duringAcquisition ? 'ready' : 'saved';
    const arm = () => list.evaluate(({id,key,delivery}) => {
      localStorage.setItem('fixture-lost-finish',id+'|'+key);
      localStorage.setItem('fixture-finish-delivery',delivery);
    },{id,key,delivery:mode === 'savedrace' ? 'delayed' : mode.endsWith('unsent') ? 'unsent' : 'delivered'});
    const entry = () => list.evaluate(async id => (await import('./queue.mjs')).readEntry(id),id);
    async function settled(run) {
      await until(() => list.evaluate(run => localStorage.getItem('fixture-finish-dropped') === run,run),'lost cleanup response');
      await until(() => worker.evaluate(async run => {
        const activity = await chrome.runtime.sendMessage({destination:'hls-engine',action:'running?',run}).catch(() => null);
        return !activity?.running;
      },run),'offscreen operation to leave the active set');
    }
    const downloads = () => worker.evaluate(async () => (await chrome.downloads.search({})).length);
    const before = await downloads();
    if (duringAcquisition || automatic) await arm();
    await startFromToolbar(source,tabId);
    await until(async () => !!(await entry()).page,'new queue');
    const {page} = await entry(), row = list.locator('#list li[data-id="'+id+'"]');
    if (duringAcquisition) {
      await settled(page.run);
      assert.equal((await entry()).state.phase,'ready','a lost cleanup response must preserve the acquired video');
    }
    if (!automatic) {
      await row.locator('.phase[data-state="ready"]').waitFor();
      if (!duringAcquisition) await arm();
      await row.getByRole('button',{name:'保存',exact:true}).click();
    }
    if (!duringAcquisition) {
      await settled(page.run);
      assert.equal((await entry()).state.phase,'saved','a committed file must stay saved after the final reply is lost');
    }
    await row.locator('.phase[data-state="saved"]').waitFor();
    if (automatic) {
      assert.equal(await downloads(),before);
      const files = await list.evaluate(async () => {
        const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('完了通知テスト');
        const files = [];
        for await (const handle of dir.values()) files.push([...new Uint8Array(await (await handle.getFile()).arrayBuffer())]);
        return files;
      });
      assert.deepEqual(files,[[...bytes]]);
    } else {
      assert.equal(await downloads(),before+1);
      assert.deepEqual(await lastNative(),bytes);
    }
    await until(() => list.evaluate(async run => {
      const {spool} = await import('./queue-files.mjs');
      try { await spool(run,'video'); return false; }
      catch (error) { if (error.name === 'NotFoundError') return true; throw error; }
    },page.run),'committed file to release its temporary data',2500);
    console.log(mode,'kept the committed state and saved exactly one complete file');
  } finally {
    await list.evaluate(() => {
      for (const key of ['fixture-lost-finish','fixture-finish-dropped','fixture-finish-delivery']) localStorage.removeItem(key);
    });
    await Promise.all([list.close(),source.close()]);
  }
}

const webm = await readFile(new URL('../fixtures/blue-frames.webm',import.meta.url));
const mkv = await readFile(new URL('../fixtures/blue-frames.mkv',import.meta.url));
const mov = await readFile(new URL('../fixtures/direct-video.mov',import.meta.url));
const threeGp = await readFile(new URL('../fixtures/direct-video.3gp',import.meta.url));

export async function testStaleCaptureActions({context,base,top,nextQueue}) {
  const list = await context.newPage();
  try {
    await list.goto(base+'/manager.html');
    for (const action of ['cancel','retry','grant']) {
      const sourceUrl = top+'/stale-capture/'+action, opening = nextQueue();
      const id = await list.evaluate(async url => {
        await (await import('./jobs.mjs')).openTransfer({kind:'record',id:'1',label:'capture',url,sourceUrl:url});
        return (await import('./queue.mjs')).pageId(url);
      },sourceUrl);
      const owner = await opening;
      try {
        await owner.locator('#phase[data-state="setup"]').waitFor();
        const name = 'embedded-video-queue/'+id;
        await list.evaluate(async ({id,name,action,bytes}) => {
          const key = 'download-state:'+id, {run} = (await chrome.storage.session.get(key))[key];
          if (action === 'retry') await chrome.storage.session.set({[key]:{run,phase:'failed',text:'test',progress:null}});
          if (action === 'grant') await chrome.storage.session.set({[key]:{run,phase:'permission',text:'test',permission:{origins:['http://127.0.0.1/*']}}});
          const {spool,putResult} = await import('./queue-files.mjs');
          const writer = await (await spool(run,'video',true)).createWritable();
          await writer.write(new Uint8Array(bytes)); await writer.close();
          const output = {extension:'webm',bytes:bytes.length}; await putResult(run,output);
          // Another queue owns the lock and will publish the completed recording before the old click is processed.
          await new Promise(locked => {
            window.otherQueue = navigator.locks.request(name,async () => {
              await new Promise(release => {window.publishRecording=release; locked();});
              await chrome.storage.session.set({[key]:{run,phase:'ready',output,text:'test',progress:null}});
            });
          });
        },{id,name,action,bytes:[...webm]});
        if (action === 'grant') await owner.evaluate(() => {
          chrome.permissions.request = () => new Promise(resolve => { window.answerGrant = () => resolve(true); });
          const button = document.querySelector('#grant'), handle = button.onclick;
          button.onclick = event => { window.grantHandled = handle.call(button,event); };
        });
        await owner.locator('#'+action).click();
        if (action === 'grant') {
          await list.evaluate(async () => { publishRecording(); await otherQueue; });
          await owner.locator('#phase[data-state="ready"]').waitFor();
          await owner.evaluate(async () => { window.answerGrant(); await window.grantHandled; });
        } else await list.waitForFunction(async name => (await navigator.locks.query()).pending.some(lock => lock.name === name),name);
        const state = await list.evaluate(async ({id,name}) => {
          publishRecording(); await otherQueue; await navigator.locks.request(name,() => {});
          return (await chrome.storage.session.get('download-state:'+id))['download-state:'+id];
        },{id,name});
        assert.equal(state.phase,'ready','a stale '+action+' must not replace a completed acquisition');
        await owner.locator('#phase[data-state="ready"]').waitFor();
        await owner.evaluate(name => {window.showSaveFilePicker=async () => (await navigator.storage.getDirectory()).getFileHandle(name,{create:true});},action+'.webm');
        await owner.locator('#save').click(); await owner.locator('#phase[data-state="saved"]').waitFor();
        const bytes = await owner.evaluate(async name => {
          const file = await (await (await navigator.storage.getDirectory()).getFileHandle(name)).getFile();
          return [...new Uint8Array(await file.arrayBuffer())];
        },action+'.webm');
        assert.deepEqual(Buffer.from(bytes),webm);
      } finally { await list.evaluate(() => window.publishRecording?.()); await owner.close(); }
    }
    console.log('stale cancel and retry clicks preserved a completed recording and the exact saved bytes');
  } finally { await list.close(); }
}

function shortMovie(input) {
  const bytes = Buffer.from(input), duration = bytes.indexOf(Buffer.from('448988','hex'));
  assert.ok(duration > 0);
  bytes.writeDoubleBE(60000,duration+3); // The container still announces 60 seconds; the frames end after one.
  return bytes;
}

function liveWebm(input) {
  const bytes = Buffer.from(input);
  // These fixtures use six-byte sizes for both the Segment and the Cluster.
  for (const id of ['18538067','1f43b675']) {
    const offset = bytes.indexOf(Buffer.from(id,'hex')) + 4;
    assert.equal(bytes[offset],4);
    bytes.fill(255,offset,offset+6); bytes[offset] = 7;
  }
  return bytes;
}

export function serveDirectBody(res, path, video) {
  const mode = path.split('/')[2];
  const samples = {
    problem:['application/problem+json','{"title":"Could not serve media"}'],
    wrongBody:['video/mp4','<!doctype html><title>Media unavailable</title>'],
    onlyInit:['application/octet-stream',video.init],
    cutPayload:['video/mp4',Buffer.concat([video.init,video.media.subarray(0,video.media.lastIndexOf('mdat')+7)])],
    good:['application/octet-stream',Buffer.concat([video.init,video.media])],
    shortMp4:['video/mp4',Buffer.concat([video.init,video.media])],
    wrongSuffix:['video/mp4',Buffer.concat([video.init,video.media])],
    webmHtml:['video/webm','<!doctype html><title>Video unavailable</title>'],
    mkvJson:['application/octet-stream','{"error":"Video unavailable"}'],
    webmNoFrames:['video/webm',webm.subarray(0,webm.indexOf(Buffer.from('1f43b675','hex')))],
    goodWebm:['video/webm',webm],
    goodMkv:['application/octet-stream',mkv],
    shortWebm:['video/webm',shortMovie(webm)],
    shortMkv:['video/x-matroska',shortMovie(mkv)],
    cutWebm:['video/webm',webm.subarray(0,webm.length-67)],
    cutMkv:['video/x-matroska',mkv.subarray(0,mkv.length-67)],
    cutLiveWebm:['video/webm',liveWebm(webm).subarray(0,webm.length-67)],
    liveWebm:['video/webm',liveWebm(webm)],
    webmAsMkv:['video/x-matroska',webm],
    mkvAsWebm:['video/webm',mkv],
    goodMov:['video/quicktime',mov],goodM4v:['video/x-m4v',Buffer.concat([video.init,video.media])],good3gp:['video/3gpp',threeGp],
    shortMov:['video/quicktime',mov],shortM4v:['application/octet-stream',Buffer.concat([video.init,video.media])],short3gp:['video/3gpp',threeGp],
    cutMov:['video/quicktime',mov.subarray(0,mov.length-3)],m4vHtml:['video/x-m4v','<!doctype html><title>Missing</title>']
  };
  const [type,content] = samples[mode];
  res.writeHead(200,{'Content-Type':type,'Content-Length':Buffer.byteLength(content)}).end(content);
}

export async function testDirectBodies({context,base,top,until,bytes}) {
  const list = await context.newPage();
  try {
    await list.goto(base+'/manager.html');
    const phases = {};
    const extensions = {problem:'webm',wrongBody:'mp4',onlyInit:'mp4',cutPayload:'mp4',good:'mp4',shortMp4:'mp4',wrongSuffix:'webm',
      webmHtml:'webm',mkvJson:'mkv',webmNoFrames:'webm',goodWebm:'webm',goodMkv:'mkv',shortWebm:'webm',shortMkv:'mkv',webmAsMkv:'mkv',mkvAsWebm:'webm',
      cutWebm:'webm',cutMkv:'mkv',cutLiveWebm:'webm',liveWebm:'webm',
      goodMov:'mov',goodM4v:'m4v',good3gp:'3gp',shortMov:'mov',shortM4v:'m4v',short3gp:'3gp',cutMov:'mov',m4vHtml:'m4v'};
    for (const [mode,ext] of Object.entries(extensions)) {
      const url = top+'/direct-body/'+mode+'/sample.'+ext;
      const id = await list.evaluate(async ({mode,ext,url}) => {
        const {openTransfer} = await import('./jobs.mjs');
        const duration = mode.startsWith('short') ? 60 : mode.startsWith('good') ? 1 : undefined;
        await openTransfer({kind:'file',label:mode,extension:ext,url,sourceUrl:url,duration});
        return (await import('./queue.mjs')).pageId(url);
      },{mode,ext,url});
      await until(async () => {
        const state = await list.evaluate(async id => (await (await import('./queue.mjs')).readEntry(id)).state,id);
        return ['failed','mergeFailed','saved'].includes(phases[mode] = state?.phase);
      },'final state for '+mode);
      if (mode.startsWith('short') || ['webmHtml','mkvJson','webmNoFrames','cutWebm','cutMkv','cutLiveWebm','cutMov','m4vHtml'].includes(mode)) {
        assert.equal(phases[mode],'failed',mode+' must not be saved');
        const failure = await list.evaluate(async id => {
          const {state} = await (await import('./queue.mjs')).readEntry(id);
          const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('download-queue-v1');
          try { await root.getDirectoryHandle(state.run); return {temporary:true,text:state.text}; }
          catch (error) { if (error.name !== 'NotFoundError') throw error; return {temporary:false,text:state.text}; }
        },id);
        const message = mode === 'cutMov' ? /MOV/ : mode === 'm4vHtml' ? /M4V/ :
          mode.startsWith('short') ? /映像の長さが足りません.*1:00/ : /取得した.*(?:読み取れませんでした|データがありません|末尾データが不足)/;
        assert.match(failure.text,message);
        assert.equal(failure.temporary,false,'release the unusable response before reporting failure');
      }
    }
    const files = await list.evaluate(async () => {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('内容検査');
      const entries = {};
      for await (const file of dir.values()) entries[file.name] = [...new Uint8Array(await (await file.getFile()).arrayBuffer())];
      return entries;
    });
    assert.deepEqual(phases,{problem:'failed',wrongBody:'failed',onlyInit:'failed',cutPayload:'failed',good:'saved',shortMp4:'failed',wrongSuffix:'saved',
      webmHtml:'failed',mkvJson:'failed',webmNoFrames:'failed',goodWebm:'saved',goodMkv:'saved',shortWebm:'failed',shortMkv:'failed',webmAsMkv:'saved',mkvAsWebm:'saved',
      cutWebm:'failed',cutMkv:'failed',cutLiveWebm:'failed',liveWebm:'saved',
      goodMov:'saved',goodM4v:'saved',good3gp:'saved',shortMov:'failed',shortM4v:'failed',short3gp:'failed',cutMov:'failed',m4vHtml:'failed'});
    assert.deepEqual(files,{'good.mp4':[...bytes],'wrongSuffix.mp4':[...bytes],
      'goodWebm.webm':[...webm],'goodMkv.mkv':[...mkv],'webmAsMkv.webm':[...webm],'mkvAsWebm.mkv':[...mkv],
      'liveWebm.webm':[...liveWebm(webm)],
      'goodMov.mov':[...mov],'goodM4v.m4v':[...bytes],'good3gp.3gp':[...threeGp]});
    const title = '🎬'.repeat(64);
    for (const copy of [1,2]) {
      const url = top+'/direct-body/good/sample.mp4?copy='+copy;
      const id = await list.evaluate(async ({url,title}) => {
        await (await import('./jobs.mjs')).openTransfer({kind:'file',label:title,extension:'mp4',url,sourceUrl:url});
        return (await import('./queue.mjs')).pageId(url);
      },{url,title});
      await list.locator('#list li[data-id="'+id+'"] .phase[data-state="saved"]').waitFor();
    }
    const copies = await list.evaluate(async () => {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('内容検査'), files = {};
      for await (const file of dir.values()) {
        if (file.name.startsWith('🎬')) files[file.name] = [...new Uint8Array(await (await file.getFile()).arrayBuffer())];
      }
      return files;
    });
    assert.deepEqual(copies,{['🎬'.repeat(62)+'.mp4']:[...bytes],['🎬'.repeat(61)+' (2).mp4']:[...bytes]});
    console.log('rejected non-video and incomplete HTTP 200 responses and saved complete direct files under the reported video format');
  } finally { await list.close(); }
}

export async function testPickerCancel({context,base,top,worker,nextQueue,bytes}) {
  const source = await context.newPage(), list = await context.newPage();
  let owner;
  try {
    await source.goto(top+'/file-watch?case=picker-abort');
    await list.goto(base+'/manager.html');
    const tabId = await worker.evaluate(async url => (await chrome.tabs.query({url}))[0].id,source.url());
    owner = await openLegacyFile(list,source,tabId,nextQueue);
    await owner.locator('#phase[data-state="ready"]').waitFor();
    await owner.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const existing = await root.getFileHandle('user-existing.mp4',{create:true});
      const writer = await existing.createWritable(); await writer.write('original data'); await writer.close();
      window.pickerCalls = 0;
      window.showSaveFilePicker = async () => {
        if (++pickerCalls === 1) return new Promise(resolve => { window.latePicker = () => resolve(existing); });
        if (pickerCalls === 2) return existing;
        return root.getFileHandle('new-choice.mp4',{create:true});
      };
      const create = FileSystemFileHandle.prototype.createWritable;
      FileSystemFileHandle.prototype.createWritable = async function(...args) {
        const sink = await create.apply(this,args);
        if (this.name === existing.name) sink.close = async () => { throw Error('fixture commit failure'); };
        return sink;
      };
      // Simulate a second press while the first activation is opening the dialog.
      const save = document.querySelector('#save');
      save.addEventListener('click',() => queueMicrotask(() => save.click()),{once:true});
    });
    const id = new URL(owner.url()).searchParams.get('q'), row = list.locator('#list li[data-id="'+id+'"]');
    await owner.locator('#save').click();
    await row.locator('.phase[data-state="saveQueued"]').waitFor();
    assert.equal(await owner.evaluate(() => pickerCalls),1);
    await row.getByRole('button',{name:'保存を中止',exact:true}).click();
    await row.locator('.phase[data-state="ready"]').waitFor({timeout:2500});
    await owner.locator('#save').click();
    await owner.locator('#status').filter({hasText:'fixture commit failure'}).waitFor();
    const contents = name => owner.evaluate(async name => {
      const root = await navigator.storage.getDirectory();
      return [...new Uint8Array(await (await (await root.getFileHandle(name)).getFile()).arrayBuffer())];
    },name);
    assert.equal(Buffer.from(await contents('user-existing.mp4')).toString(),'original data');
    await owner.locator('#save').click();
    await row.locator('.phase[data-state="saved"]').waitFor();
    await owner.evaluate(() => latePicker());
    assert.equal(await owner.locator('#phase').getAttribute('data-state'),'saved');
    assert.equal(Buffer.from(await contents('user-existing.mp4')).toString(),'original data');
    assert.deepEqual(Buffer.from(await contents('new-choice.mp4')),bytes);
    console.log('canceling a pending picker, a failed overwrite and its late reply preserved the original file and the successful retry');
  } finally {
    if (owner && !owner.isClosed()) {
      await owner.evaluate(() => window.latePicker?.()).catch(() => {});
      await owner.close();
    }
    await Promise.all([list.close(),source.close()]);
  }
}
