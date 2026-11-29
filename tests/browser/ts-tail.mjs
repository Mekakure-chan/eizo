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
export const tailArchives = {
  tailframe:[...lead,frame],
  tailomit:[...lead,ambiguous],
  tailstrict:[...lead,ambiguous],
  tailmiddle:[...lead,ambiguous,{duration:1.5,data:shiftTimestamps(intro,382500)}],
  tailshortprefix:[{...lead[0],duration:60},lead[1],ambiguous]
};

export async function testTail({mode,context,base,top,worker,until,startFromToolbar,reads}) {
  const list = await context.newPage(), source = await context.newPage(), folder = 'TS-'+mode;
  const url = top+'/ts-fallback/'+mode+'/playlist.m3u8';
  try {
    await worker.evaluate(seedFolderSetting,{name:folder});
    await list.goto(base+'/manager.html');
    await list.waitForFunction(()=>!document.querySelector('#allow-gaps').disabled);
    await list.locator('#allow-gaps').setChecked(mode !== 'tailstrict');
    await source.goto(top+'/watch?case='+mode);
    await source.evaluate(async ({mode,url})=>{document.title=mode;await (await fetch(url)).text();},{mode,url});
    const id = await worker.evaluate(async url=>(await chrome.tabs.query({url}))[0].id,source.url());
    await startFromToolbar(source,id);
    const row = list.locator('#list li').filter({hasText:mode});
    await row.locator('[data-state="saved"],[data-state="mergeFailed"],[data-state="failed"]').first().waitFor();
    const saved = mode === 'tailframe' || mode === 'tailomit';
    const omitted = mode === 'tailomit';
    assert.equal(await row.locator('[data-state="saved"]').count(),Number(saved),await row.innerText());
    const files = await list.evaluate(async folder=>{
      const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle(folder);
      const data={};
      for await (const f of dir.values()) data[f.name]=[...new Uint8Array(await (await f.getFile()).arrayBuffer())];
      return data;
    },folder);
    const name = mode+(omitted?'（欠損あり）':'')+'.mp4';
    assert.deepEqual(Object.keys(files),saved?[name]:[]);
    if (saved) {
      assert.equal(await row.locator('[data-state="saved"]').innerText(),omitted?'保存済み（欠損あり）':'保存済み');
      const input = new Input({formats:[MP4],source:new BlobSource(new Blob([Uint8Array.from(files[name])]))});
      try {
        // The reference transmux produces 71, 72 and 6 AAC packets respectively.
        for (const [kind,count] of [['video',omitted?30:31],['audio',omitted?143:149]]) {
          const track=(await input.getTracks()).find(t=>t.type===kind);
          const packets=[];
          for await (const packet of new EncodedPacketSink(track).packets()) packets.push(packet);
          assert.equal(packets.length,count);
          assert.ok(Math.abs(packets.at(-1).timestamp+packets.at(-1).duration-(omitted?3:3.1))<.05);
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
    await worker.evaluate(()=>chrome.storage.local.remove('hls-auto-skip-gaps:normal'));
    await Promise.all([source.close(),list.close()]);
  }
}
