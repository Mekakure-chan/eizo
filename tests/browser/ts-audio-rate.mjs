import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {shiftTimestamps} from '../ts-changes.mjs';

export async function testAudioRate(context,base) {
  const [stereo,mono] = await Promise.all(['stereo-tones-44100.ts','blue-64x48.ts'].map(name =>
    readFile(new URL('../fixtures/'+name,import.meta.url))));
  const parts = Array.from({length:19},(_,i) => [...shiftTimestamps(Math.floor(i/3)%2 ? mono : stereo,i*45000)]);
  const page = await context.newPage();
  try {
    await page.goto(base+'/manager.html');
    const results = await page.evaluate(async parts => {
      const {exportTsAsMp4} = await import('./mp4.mjs');
      const {probe,Transmuxer} = globalThis.muxjs, root = await navigator.storage.getDirectory();
      function videoPayloads(bytes,id) {
        const result = [];
        for (const moof of probe.findBox(bytes,['moof'])) {
          const tfhd = probe.findBox(moof,['traf','tfhd'])[0];
          if (new DataView(tfhd.buffer,tfhd.byteOffset).getUint32(4)!==id) continue;
          const at = moof.byteOffset+moof.length;
          const size = new DataView(bytes.buffer,at).getUint32(0);
          result.push(new Uint8Array(bytes.buffer,at+8,size-8));
        }
        return result;
      }
      const digest = async parts => [...new Uint8Array(await crypto.subtle.digest('SHA-256',await new Blob(parts).arrayBuffer()))].join('.');
      const results = {};
      for (const mode of ['surveyed','older','within','longsegments','stop','steady']) {
        let blocks = parts.map(data => new Uint8Array(data));
        if (mode === 'steady') blocks = blocks.slice(0,3);
        const duration = blocks.length*.5;
        if (mode === 'within') {
          // Hide the first settings change inside one HLS segment.
          const joined = new Uint8Array(await new Blob(blocks.slice(2,4)).arrayBuffer());
          blocks.splice(2,2,joined);
        }
        if (mode === 'longsegments') {
          const joined = [];
          for (let i=0;i<blocks.length;i+=3) joined.push(new Uint8Array(await new Blob(blocks.slice(i,i+3)).arrayBuffer()));
          blocks = joined; // More than 64 AAC frames per segment, exercising resampler preroll.
        }
        const original = [], mux = new Transmuxer({remux:true,keepOriginalTimestamps:false});
        mux.on('data',event => original.push(...videoPayloads(event.data,probe.tracks(event.initSegment).find(t => t.type==='video').id)));
        for (const block of blocks) { mux.push(block); mux.flush(); }
        mux.dispose();
        const movie = new Blob(blocks), marks = [], ctl = new AbortController();
        let reads=0, truncations=0, at=0;
        const handle = await root.getFileHandle('rate-verification.mp4',{create:true});
        const sink = await handle.createWritable();
        const target = {write:block=>sink.write(block),seek:p=>sink.seek(p),truncate:p=>{truncations++; return sink.truncate(p);}};
        const source = {size:movie.size,stream:()=>{reads++; return movie.stream();}};
        try {
          await exportTsAsMp4(source,blocks.map(b => at+=b.length),duration,target,ctl.signal,p => {
            marks.push(p);
            if (mode==='stop') ctl.abort();
          },['surveyed','longsegments','stop'].includes(mode));
          await sink.close();
        } catch (error) {
          await sink.abort();
          if (mode==='stop' && error.name==='AbortError') { results.stop = error.name; continue; }
          throw error;
        }
        const bytes = new Uint8Array(await (await handle.getFile()).arrayBuffer());
        const tracks = probe.tracks(bytes);
        const video = videoPayloads(bytes,tracks.find(t=>t.type==='video').id);
        const audio = tracks.find(t=>t.type==='audio');
        // decodeAudioData transfers the source buffer. Hash the compressed video first.
        const sameVideo = (await digest(video)) === (await digest(original));
        const pcm = await new OfflineAudioContext(2,1,48000).decodeAudioData(bytes.buffer);
        const tones = [];
        for (let time=.18;time<duration;time+=.5) {
          tones.push(Array.from({length:pcm.numberOfChannels},(_,channel) => {
            const samples = pcm.getChannelData(channel), start=Math.round(time*48000);
            let n=0;
            for (let i=start;i<start+9600;i++) if (samples[i]<=0 && samples[i+1]>0) n++;
            return n*5;
          }));
        }
        results[mode] = {reads,truncations,monotonic:marks.every((p,i)=>!i||p>=marks[i-1]) && marks.at(-1)===1,
          sameVideo,fragments:video.length,sourceFragments:original.length,
          rate:audio.timescale,length:pcm.duration,tones};
      }
      await root.removeEntry('rate-verification.mp4');
      return results;
    },parts);
    assert.equal(results.stop,'AbortError');
    for (const mode of ['surveyed','older','within','longsegments','steady']) {
      const result = results[mode], steady = mode==='steady', restarts = mode==='older' || mode==='within' ? 1 : 0;
      assert.equal(result.truncations,restarts,mode);
      assert.equal(result.reads,steady ? 1 : 2+restarts,mode);
      assert.ok(result.monotonic,mode+' progress');
      assert.ok(result.sameVideo && result.fragments>0,mode+' video '+result.fragments+'/'+result.sourceFragments);
      assert.equal(result.rate,steady ? 44100 : 48000,mode);
      assert.ok(Math.abs(result.length-(steady ? 1.5 : 9.5))<.09,mode+' duration '+result.length);
      result.tones.forEach((tones,i) => {
        const expected = Math.floor(i/3)%2 ? [880,880] : [660,990];
        assert.ok(tones.length===2 && tones.every((hz,c)=>Math.abs(hz-expected[c])<=10),mode+' '+i+' '+tones);
      });
    }
    console.log('Verified mixed AAC pitch, duration, unchanged video payloads, local retry and cancellation');
  } finally { await page.close(); }
}
