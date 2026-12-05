import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {shiftTimestamps} from '../ts-changes.mjs';

export async function testAudioRate(context,base) {
  const [stereo,mono] = await Promise.all(['stereo-tones-44100.ts','blue-64x48.ts'].map(name =>
    readFile(new URL('../fixtures/'+name,import.meta.url))));
  const parts = Array.from({length:19},(_,i) => [...shiftTimestamps(Math.floor(i/3)%2 ? mono : stereo,i*45000)]);
  // Keep the single-pass control continuous, including all 23 AAC packets of each block.
  const steady = Array.from({length:3},(_,i)=>[...shiftTimestamps(stereo,i*45000,Math.round(i*23*1024*90000/44100))]);
  const page = await context.newPage();
  try {
    await page.goto(base+'/manager.html');
    const results = await page.evaluate(async ({parts,steady}) => {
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
        let blocks = (mode === 'steady' ? steady : parts).map(data => new Uint8Array(data));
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
    },{parts,steady});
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

export async function testAudioOverlap(context,base) {
  const pulse = await readFile(new URL('../fixtures/overlapping-pulse.ts',import.meta.url));
  const parts = Array.from({length:48},(_,i) => [...shiftTimestamps(pulse,i*90000)]);
  const page = await context.newPage();
  try {
    await page.goto(base+'/manager.html');
    const results = await page.evaluate(async parts => {
      const {exportTsAsMp4} = await import('./mp4.mjs');
      const {BlobSource,Input,MP4,VideoSampleSink} = await import('./vendor/mediabunny-1.66.2.mjs');
      const root = await navigator.storage.getDirectory(), blocks = parts.map(b=>Uint8Array.from(b));
      const drawing = new OffscreenCanvas(1,1).getContext('2d',{willReadFrequently:true});
      const results = [];
      for (const [count,group,forced,short] of [[1,1,false],[48,12,true],[48,1,false],[48,12,false],[48,12,true,true]]) {
        // Removing the final one-packet PES leaves a small gap instead of an overlap.
        const parts=blocks.slice(0,count).map(b=>short ? b.subarray(0,-188) : b);
        const file = new Blob(parts), ends = [];
        for (let i=group;i<=count;i+=group) ends.push(i*parts[0].length);
        const handle = await root.getFileHandle('overlap-verification.mp4',{create:true});
        const sink = await handle.createWritable();
        let restarts=0;
        try {
          await exportTsAsMp4(file,ends,count,{write:b=>sink.write(b),seek:p=>sink.seek(p),
            truncate:p=>{ restarts++; return sink.truncate(p); }},new AbortController().signal,()=>{},forced,group);
          await sink.close();
        } catch (error) { await sink.abort(); throw error; }
        const saved = await handle.getFile();
        const input = new Input({formats:[MP4],source:new BlobSource(saved)}), flashes = [];
        try {
          const video = new VideoSampleSink(await input.getPrimaryVideoTrack());
          let wasWhite = false;
          for await (const sample of video.samples()) {
            const frame = sample.toVideoFrame();
            try {
              drawing.drawImage(frame,0,0,1,1);
              const white = drawing.getImageData(0,0,1,1).data[0]>190;
              if (white && !wasWhite) flashes.push(frame.timestamp/1e6);
              wasWhite = white;
            } finally { frame.close(); sample.close(); }
          }
        } finally { input.dispose(); }
        if (flashes.length!==count || flashes.some((time,i)=>Math.abs(time-i-.25)>.001)) throw Error('Incorrect picture cues');
        const bytes = new Uint8Array(await saved.arrayBuffer());
        const {probe} = globalThis.muxjs, audio = probe.tracks(bytes).find(t=>t.type==='audio');
        const index = probe.findBox(bytes,['sidx']).map(b=>new DataView(b.buffer,b.byteOffset,b.byteLength))
          .find(v=>v.getUint32(4)===audio.id);
        let ticks = Number(index.getBigUint64(12));
        const seekOffsets = [];
        for (let i=0;i<index.getUint16(30);i++) {
          seekOffsets.push(ticks/audio.timescale-i*group);
          ticks+=index.getUint32(36+12*i);
        }
        const pcm = await new OfflineAudioContext(2,1,48000).decodeAudioData(bytes.buffer);
        const samples = pcm.getChannelData(0), cues = [];
        for (let i=0;i<count;i++) {
          const start = i*pcm.sampleRate, end = start+pcm.sampleRate;
          let at = start;
          while (at<end && Math.abs(samples[at])<.15) at++;
          if (at>=end || at>=samples.length) throw Error('Missing audible cue '+i);
          cues.push(at/pcm.sampleRate-flashes[i]);
        }
        results.push({cues,restarts,group,forced,seekOffsets});
      }
      await root.removeEntry('overlap-verification.mp4');
      return results;
    },parts);
    const reference = results.shift().cues[0];
    assert.ok(Math.abs(reference)<.05,'source sound relative to flash '+reference);
    for (const {cues,restarts,group,forced,seekOffsets} of results) {
      const error = Math.max(...cues.map(t => Math.abs(t-reference)));
      assert.ok(error<.006,'group '+group+' forced '+forced+' decoded drift '+error+' s');
      assert.equal(restarts,forced ? 0 : 1,'automatic audio correction');
      assert.equal(seekOffsets.length,cues.length/group);
      assert.ok(seekOffsets.every(d=>d<=1/48000 && d>=-1024/48000),'audio seek offsets '+seekOffsets);
    }
    console.log('Verified decoded AAC cue positions across overlapping packets inside and between HLS segments');
  } finally { await page.close(); }
}
