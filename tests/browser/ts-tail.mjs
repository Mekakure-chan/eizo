import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {shiftTimestamps} from '../ts-changes.mjs';
import {seedFolderSetting} from './folder-presets.mjs';
import {decodeFrames} from './mp4-playback.mjs';
import {BlobSource, EncodedPacketSink, Input, MP4} from '../../extension/vendor/mediabunny-1.66.2.mjs';

const intro = await readFile(new URL('../fixtures/three-segments.ts',import.meta.url));
const last = await readFile(new URL('../fixtures/one-frame-tail.ts',import.meta.url));
const lead = [{duration:1.5,data:intro},{duration:1.5,data:shiftTimestamps(intro,135000)}];
const frame = {duration:.1,data:shiftTimestamps(last,270000)};
const ambiguous = {...frame,duration:1.25};
const surround = await readFile(new URL('../fixtures/surround-tail-test.ts',import.meta.url));
// A switch to six-channel AAC cannot be normalized to the existing mono
// soundtrack. The original TS remains savable even with an ambiguous ending.
const fallback = [lead[0],{duration:.5,data:shiftTimestamps(surround,135000)},
  {duration:1.25,data:shiftTimestamps(last,180000)}];
export const tailArchives = {
  tailframe:[...lead,frame],
  tailomit:[...lead,ambiguous],
  tailraw:[...lead,ambiguous],
  tailrawauto:fallback,
  tailrawask:fallback,
  taillegacy:[...lead,ambiguous],
  tailstrict:[...lead,ambiguous],
  tailmiddle:[...lead,ambiguous,{duration:1.5,data:shiftTimestamps(intro,382500)}],
  tailshortprefix:[{...lead[0],duration:60},lead[1],ambiguous]
};

async function testLegacyRaw({context,base,top,worker,until,reads}) {
  const page = await context.newPage(), label = 'taillegacy', url = top+'/ts-fallback/'+label+'/playlist.m3u8';
  try {
    const key = await worker.evaluate(async job => {
      const key = 'job-'+crypto.randomUUID();
      await chrome.storage.session.set({[key]:job}); return key;
    },{kind:'hls',url,label});
    await page.goto(base+'/stream.html#'+key);
    await page.locator('#status').filter({hasText:'最後の1区間を除いて'}).waitFor();
    await page.evaluate(()=>{window.showSaveFilePicker = async ({suggestedName}) =>
      (await navigator.storage.getDirectory()).getFileHandle(suggestedName,{create:true});});
    await page.locator('#alternatives summary').click();
    await page.locator('#raw').click();
    await page.locator('#status').filter({hasText:'保存しました。 taillegacy.ts'}).waitFor();
    const bytes = await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const file = await (await root.getFileHandle('taillegacy.ts')).getFile();
      return [...new Uint8Array(await file.arrayBuffer())];
    });
    assert.deepEqual(Buffer.from(bytes),Buffer.concat(tailArchives.taillegacy.map(part=>part.data)));
    assert.equal(reads(label),3);
    await until(()=>page.evaluate(async()=>{
      const root=await navigator.storage.getDirectory(), stage=await root.getDirectoryHandle('stream-recorder-v1');
      return (await stage.keys().next()).done;
    }),'remove the legacy temporary media');
    console.log(label,'saved the original final fragment and released the temporary file');
  } finally { await page.close(); }
}

export async function testTail({mode,context,base,top,worker,until,startFromToolbar,reads}) {
  if (mode === 'taillegacy') return testLegacyRaw({context,base,top,worker,until,reads});
  const list = await context.newPage(), source = await context.newPage(), folder = 'TS-'+mode;
  const url = top+'/ts-fallback/'+mode+'/playlist.m3u8';
  try {
    const manual = mode === 'tailraw', raw = mode.startsWith('tailraw');
    await worker.evaluate(seedFolderSetting,{name:manual ? null : folder});
    await list.goto(base+'/manager.html');
    await list.waitForFunction(()=>!document.querySelector('#allow-gaps').disabled);
    await list.locator('#allow-gaps').setChecked(mode !== 'tailstrict');
    if (raw && !manual) await list.locator('#ts-fallback').selectOption(mode === 'tailrawask' ? 'ask' : 'auto');
    await source.goto(top+'/watch?case='+mode);
    await source.evaluate(async ({mode,url})=>{document.title=mode;await (await fetch(url)).text();},{mode,url});
    const id = await worker.evaluate(async url=>(await chrome.tabs.query({url}))[0].id,source.url());
    await startFromToolbar(source,id);
    const row = list.locator('#list li').filter({hasText:mode});
    if (manual) {
      await row.getByText('保存待ち（欠損あり）',{exact:true}).waitFor();
      // 1.6.31 ready entries do not include storedBytes in their UI snapshot.
      await list.evaluate(async url=>{
        const {allEntries,statusPrefix} = await import('./queue.mjs');
        const {page,state} = (await allEntries(false)).find(e=>e.page.job.url===url);
        delete state.output.storedBytes;
        await chrome.storage.session.set({[statusPrefix+page.id]:state});
      },url);
      await worker.evaluate(seedFolderSetting,{name:folder});
      await row.getByRole('button',{name:'元のTSを保存',exact:true}).click();
    } else if (mode === 'tailrawask') {
      const accept = row.getByRole('button',{name:'TSで保存',exact:true});
      await accept.waitFor();
      assert.doesNotMatch(await row.innerText(),/末尾 3\/3|保存予定の長さ/);
      await accept.click();
    }
    await row.locator('[data-state="saved"],[data-state="mergeFailed"],[data-state="failed"]').first().waitFor();
    const saved = mode === 'tailframe' || mode === 'tailomit' || raw;
    const omitted = mode === 'tailomit';
    assert.equal(await row.locator('[data-state="saved"]').count(),Number(saved),await row.innerText());
    const files = await list.evaluate(async folder=>{
      const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle(folder);
      const data={};
      for await (const f of dir.values()) data[f.name]=[...new Uint8Array(await (await f.getFile()).arrayBuffer())];
      return data;
    },folder);
    const name = mode+(omitted?'（欠損あり）':'')+(raw?'.ts':'.mp4');
    if (raw) {
      const original = Buffer.concat(tailArchives[mode].map(part=>part.data));
      const actual = Buffer.from(Object.values(files)[0] || []);
      assert.equal(actual.length,original.length,'original TS includes the terminal fragment stored on disk');
      assert.deepEqual(actual,original);
      assert.equal(await row.locator('[data-state="saved"]').innerText(),'保存済み（TS）');
      assert.doesNotMatch(await row.innerText(),/末尾 3\/3|保存した長さ/);
    }
    assert.deepEqual(Object.keys(files),saved?[name]:[]);
    if (saved && !raw) {
      assert.equal(await row.locator('[data-state="saved"]').innerText(),omitted?'保存済み（欠損あり）':'保存済み');
      const input = new Input({formats:[MP4],source:new BlobSource(new Blob([Uint8Array.from(files[name])]))});
      try {
        // Each independently encoded TS repeats 1920 ticks of AAC priming.
        // Use the final source timestamp plus its decoded samples, counting the overlap once.
        const lastAudioStart=((omitted ? 135000 : 270000)-1920)/90000;
        const samples=Math.round(lastAudioStart*48000)+(omitted ? 72 : 6)*1024;
        for (const [kind,count] of [['video',omitted?30:31],['audio',Math.ceil(samples/1024)]]) {
          const track=(await input.getTracks()).find(t=>t.type===kind);
          const packets=[];
          for await (const packet of new EncodedPacketSink(track).packets()) packets.push(packet);
          assert.equal(packets.length,count);
          const end=packets.at(-1).timestamp+packets.at(-1).duration;
          if (kind==='audio') assert.ok(Math.abs(end-samples/48000)<=1/48000,'audio end '+end);
          else assert.ok(Math.abs(end-(omitted?3:3.1))<.001);
        }
      } finally { input.dispose(); }
      if (omitted) assert.match(await row.innerText(),/3\/3 区間目/);
      const [[,,r,g,b]] = await decodeFrames(list,files[name],[omitted?2.8:3],omitted?3:3.1);
      assert.ok(omitted ? b>195 && r<120 : r>220 && b<32 && g<32,'decoded last scene '+[r,g,b].join(','));
    }
    assert.equal(reads(mode),tailArchives[mode].length,'the tail check must not download media again');
    const run=await list.evaluate(async url=>(await (await import('./queue.mjs')).allEntries(false)).find(x=>x.page.job.url===url).page.run,url);
    await until(()=>list.evaluate(async run=>{try {await (await import('./queue-files.mjs')).getResult(run);return false;} catch(e){return e.missingSpool;}},run),'release the terminal job');
    console.log(mode,'verified resulting file, queue status and cleanup');
  } finally {
    await worker.evaluate(()=>chrome.storage.local.remove(['hls-auto-skip-gaps:normal','hls-ts-fallback:normal']));
    await Promise.all([source.close(),list.close()]);
  }
}
