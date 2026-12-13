import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {shiftTimestamps} from '../ts-changes.mjs';
import {BlobSource, EncodedPacketSink, Input, MP4} from '../../extension/vendor/mediabunny-1.66.2.mjs';

export async function testSilentIntervalPlayback(context,base,channels,ordinary = false) {
  // blue-video-only.ts is the video stream of blue-64x48.ts copied with its source timestamps.
  const toneName = channels === 2 ? 'stereo-tones-44100.ts' : 'blue-64x48.ts';
  const [tone,silent] = await Promise.all([toneName,'blue-video-only.ts'].map(name =>
    readFile(new URL('../fixtures/'+name,import.meta.url))));
  // Also exercise the ordinary TS exporter, with and without a rate change on return.
  const last = ordinary && channels === 1 ? await readFile(new URL('../fixtures/blue-tone-44100.ts',import.meta.url)) : tone;
  const parts = [...(ordinary ? [] : [null]),tone,...Array(9).fill(silent),last].map((p,i) => p && [...shiftTimestamps(p,i*45000)]);
  const page = await context.newPage();
  try {
    await page.goto(base+'/manager.html');
    const result = await page.evaluate(async ({parts,channels,ordinary}) => {
      const {prepareGappedMp4} = await import('./gapped-mp4.mjs');
      const chunks = [], segments = [];
      let bytes = 0;
      for (const [i,part] of parts.entries()) {
        const byteStart = bytes;
        if (part) { chunks.push(new Uint8Array(part)); bytes += part.length; }
        segments.push({start:i*.5,end:(i+1)*.5,byteStart,byteEnd:bytes});
      }
      const root = await navigator.storage.getDirectory(), name = 'silent-interlude.mp4';
      const dest = await root.getFileHandle(name,{create:true});
      const video = document.createElement('video'), audio = new AudioContext();
      const splitter = audio.createChannelSplitter(channels), muted = audio.createGain();
      muted.gain.value = 0;
      audio.createMediaElementSource(video).connect(splitter);
      muted.connect(audio.destination);
      const meters = Array.from({length:channels},(_,i) => {
        const meter = audio.createAnalyser();
        splitter.connect(meter,i).connect(muted);
        return meter;
      });
      let url;
      try {
        const file = new Blob(chunks);
        const cut = ordinary ? null : await prepareGappedMp4(file,null,{video:{segments}});
        try {
          const writer = await dest.createWritable();
          try {
            if (cut) await cut.writeTo(writer);
            else {
              const {exportTsAsMp4} = await import('./mp4.mjs');
              await exportTsAsMp4(file,segments.map(s=>s.byteEnd),5.5,writer,new AbortController().signal,()=>{},false,.5);
            }
            await writer.close();
          }
          catch (e) { await writer.abort().catch(()=>{}); throw e; }
        } finally { cut?.dispose(); }
        url = URL.createObjectURL(await dest.getFile());
        video.src = url;
        document.body.append(video);
        await audio.resume();
        await video.play();
        const peakAt = target => new Promise((resolve,reject) => {
          const timer = setTimeout(()=>reject(Error('Playback stopped before '+target+' seconds')),6500);
          function observe(_,frame) {
            if (frame.mediaTime < target) { video.requestVideoFrameCallback(observe); return; }
            clearTimeout(timer);
            resolve(meters.map(meter => {
              const samples = new Float32Array(meter.fftSize);
              meter.getFloatTimeDomainData(samples);
              return Math.max(...samples.map(Math.abs));
            }));
          }
          video.requestVideoFrameCallback(observe);
        });
        return {peaks:[await peakAt(.22),await peakAt(2),await peakAt(5.2)],duration:video.duration};
      } finally {
        video.pause(); video.removeAttribute('src'); video.load(); video.remove();
        if (url) URL.revokeObjectURL(url);
        await audio.close(); await root.removeEntry(name);
      }
    },{parts,channels,ordinary});
    assert.ok(Math.abs(result.duration-5.5)<.1);
    const [before,during,after] = result.peaks;
    for (let i=0;i<channels;i++) {
      assert.ok(before[i]>.04 && during[i]<.001 && after[i]>.04,'rendered sound, silence, sound on channel '+i+': '+result.peaks);
    }
    console.log(ordinary ? 'Ordinary TS' : 'Gapped TS','played through a 4.5 s video-only interlude and measured returning sound on',channels,'channel(s)');
  } finally { await page.close(); }
}

export async function checkSavedPair(bytes, sources) {
  const open = parts => new Input({source:new BlobSource(new Blob(parts)), formats:[MP4]});
  const packets = async (input, kind) => {
    const track = kind === 'video' ? await input.getPrimaryVideoTrack() : await input.getPrimaryAudioTrack();
    assert.ok(track, 'missing ' + kind + ' track');
    const result = [];
    for await (const packet of new EncodedPacketSink(track).packets()) result.push(packet);
    return result;
  };
  const saved = open([bytes]);
  let shift;
  try {
    for (const kind of ['video','audio']) {
      const original = open([sources[kind].init,sources[kind].media]);
      try {
        const before = await packets(original,kind), after = await packets(saved,kind);
        assert.ok(before.length > 0);
        assert.equal(after.length,before.length);
        shift ??= after[0].timestamp - before[0].timestamp;
        for (const [i, packet] of after.entries()) {
          assert.deepEqual(packet.data,before[i].data);
          assert.ok(Math.abs(packet.timestamp - before[i].timestamp - shift) < .001);
          assert.ok(Math.abs(packet.duration - before[i].duration) < .001);
        }
      } finally { original.dispose(); }
    }
  } finally { saved.dispose(); }
}

export async function testSavedPlayback(context, base) {
  const fixtures = await Promise.all(['three-segments.ts','video-fragments.mp4','audio-fragments.mp4','video-only.ts']
    .map(async name => [...await readFile(new URL('../fixtures/' + name, import.meta.url))]));
  const page = await context.newPage();
  try {
    await page.goto(base + '/manager.html');
    const results = await page.evaluate(async ([tsBytes, v, a, silent]) => {
      const {exportTsAsMp4} = await import('./mp4.mjs');
      const {preparePair} = await import('./paired-mp4.mjs');
      const root = await navigator.storage.getDirectory(), signal = new AbortController().signal;
      const ts = new Uint8Array(tsBytes), asBlob = bytes => new Blob([new Uint8Array(bytes)]);
      const results = [];
      for (const [type, seekTo, tailFrom] of [['ts',35.6,35.8],['pair',.44,.50],['video-only',1.1,1.3]]) {
        const handle = await root.getFileHandle(type + '-playback.mp4',{create:true});
        const writer = await handle.createWritable();
        if (type === 'ts') {
          const bounds = Array.from({length:24},(_,i)=>[2632,4700,ts.length].map(end=>i*ts.length+end)).flat();
          await exportTsAsMp4(new Blob(Array(24).fill(ts)),bounds,36,writer,signal,()=>{});
        } else if (type === 'video-only') {
          await exportTsAsMp4(asBlob(silent),[silent.length],1.5,writer,signal,()=>{});
        } else {
          const pair = await preparePair(asBlob(v),asBlob(a),{video:{},audio:{}},false,signal);
          try { await pair.writeTo(writer,signal,()=>{}); } finally { pair.dispose(); }
        }
        await writer.close();
        const file = await handle.getFile(), video = document.createElement('video');
        video.muted = true;
        document.body.append(video);
        const url = URL.createObjectURL(file);
        try {
          const timeout = AbortSignal.timeout(10000);
          const failed = new Promise((_,reject) => {
            timeout.addEventListener('abort',()=>reject(new Error(type + ' playback timed out')),{once:true});
            video.onerror = () => reject(new Error(type + ': ' + video.error.message));
          });
          const frame = () => Promise.race([failed,new Promise(resolve=>
            video.requestVideoFrameCallback((_,meta)=>resolve(meta.mediaTime)))]);
          const started = performance.now(), first = frame();
          video.src = url;
          await Promise.race([failed,video.play()]);
          const firstTime = await first, startupMs = Math.round(performance.now()-started);
          video.pause();
          const sought = new Promise(resolve => video.addEventListener('seeked', resolve, {once:true}));
          video.currentTime = seekTo;
          await Promise.race([failed,sought]);
          const tail = (async () => {
            let time;
            do { time = await frame(); } while (time < tailFrom);
            return time;
          })();
          await Promise.race([failed,video.play()]);
          const lastTime = await tail;
          results.push({type,firstTime,lastTime,tailFrom,duration:video.duration,startupMs});
        } finally {
          video.pause(); video.removeAttribute('src'); video.load(); video.remove(); URL.revokeObjectURL(url);
        }
      }
      return results;
    }, fixtures);
    for (const result of results) {
      assert.ok(result.firstTime < .2);
      assert.ok(result.lastTime >= result.tailFrom, JSON.stringify(result));
      console.log('Saved MP4 playback',JSON.stringify(result));
    }
  } finally { await page.close(); }
}

export async function decodeFrames(page,bytes,points,expectedDuration) {
  await page.bringToFront();
  return page.evaluate(async ({bytes,points,expectedDuration}) => {
    const video = document.createElement('video');
    video.muted = true;
    document.body.append(video);
    let stage = 'metadata';
    const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)],{type:'video/mp4'}));
    const failed = new Promise((_,reject) => {
      video.onerror = () => reject(new Error(video.error.message));
      AbortSignal.timeout(12000).addEventListener('abort',() => reject(new Error('saved video at '+stage+' / '+video.currentTime+' ready '+video.readyState)));
    });
    const event = name => Promise.race([failed,new Promise(resolve => video.addEventListener(name,resolve,{once:true}))]);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const drawing = canvas.getContext('2d',{willReadFrequently:true});
    try {
      const loaded = event('loadeddata');
      video.src = url;
      await loaded;
      if (Math.abs(video.duration-expectedDuration) > .1) {
        throw new Error('saved duration '+video.duration+' differs from the programme duration '+expectedDuration);
      }
      video.playbackRate = .5;
      const result = [];
      for (const time of points) {
        stage = 'seek '+time;
        const sought = event('seeked');
        video.currentTime = Math.max(0,time-.15);
        await sought;
        // The first callback after a seek may describe the frame from before it.
        // Read both dimensions and pixels as a frame in the target scene is actually presented.
        const presented = new Promise(resolve => {
          function observe(_,frame) {
            stage = 'frame '+frame.mediaTime+' for '+time;
            if (frame.mediaTime >= time-.001 && frame.mediaTime <= time+.15) {
              drawing.drawImage(video,0,0,1,1);
              resolve([frame.width,frame.height,...drawing.getImageData(0,0,1,1).data]);
            } else video.requestVideoFrameCallback(observe);
          }
          video.requestVideoFrameCallback(observe);
        });
        await Promise.race([failed,video.play()]);
        result.push(await Promise.race([failed,presented]));
        video.pause();
      }
      return result;
    } finally { video.removeAttribute('src'); video.load(); video.remove(); URL.revokeObjectURL(url); }
  },{bytes,points,expectedDuration});
}

export async function checkChangedPlayback(page,mode,bytes) {
  const lateSound = mode.startsWith('tslate');
  const blueFrame = mode === 'tslaterate' ? 2 : lateSound ? -1 : 1;
  const points = mode === 'tslaterate' ? [.2,7.8,9.2] : lateSound ? [.2,7.8,8.7] : [.2,2.7,3.2];
  const frames = await decodeFrames(page,bytes,points,mode === 'tslaterate' ? 9.5 : lateSound ? 9 : 3.5);
  assert.deepEqual(frames.map(f=>f.slice(0,2)),points.map((_,i)=>i===blueFrame ? [64,48] : [32,32]));
  frames.forEach(([, ,r,g,b,a],i) => {
    const blue = i === blueFrame;
    assert.ok((blue ? r < 12 && g < 12 && b > 240 : r > 40 && g > 80 && b > 195) && a === 255,'decoded pixels at '+points[i]+': '+frames[i]);
  });
  console.log(mode,'decoded saved MP4 frames',JSON.stringify(frames));
  if (mode === 'tsrate') {
    const {rate,channels,duration,tones,audible} = await page.evaluate(async bytes => {
      const file = new Uint8Array(bytes);
      const audio = muxjs.probe.tracks(file).find(track => track.type === 'audio');
      const offline = new OfflineAudioContext(2,1,48000);
      const decoded = await offline.decodeAudioData(file.buffer);
      const tones = [];
      const audible = [];
      for (let channel=0; channel<decoded.numberOfChannels; channel++) {
        const pcm = decoded.getChannelData(channel);
        const frequency = (from,to) => {
          let crossings = 0, peak = 0;
          for (let i=Math.round(from*48000); i<Math.round(to*48000); i++) {
            peak = Math.max(peak,Math.abs(pcm[i]));
            if (pcm[i]<=0 && pcm[i+1]>0) crossings++;
          }
          return peak < .01 ? 0 : crossings/(to-from);
        };
        tones.push([frequency(.2,.4),frequency(2.65,2.85),frequency(3.25,3.45)]);
        const first = pcm.findIndex(value=>Math.abs(value)>.035);
        const last = pcm.findLastIndex(value=>Math.abs(value)>.035);
        audible.push([first/48000,last/48000]);
      }
      return {rate:audio.timescale,channels:decoded.numberOfChannels,duration:decoded.duration,tones,audible};
    },bytes);
    assert.equal(rate,48000);
    assert.equal(channels,2);
    assert.ok(Math.abs(duration-3.5)<.09);
    tones.forEach(([lead,pitch,tail],i) => {
      assert.equal(lead,0);
      assert.ok(Math.abs(pitch-[660,990][i]) < 10,JSON.stringify(tones));
      assert.equal(tail,0);
      assert.ok(Math.abs(audible[i][0]-2.5)<.085 && Math.abs(audible[i][1]-3)<.085,'sound boundaries '+audible[i]);
    });
  }
  if (mode === 'tschange') {
    const frequency = await page.evaluate(async bytes => {
      const audio = new AudioContext({sampleRate:48000});
      try {
        const pcm = (await audio.decodeAudioData(new Uint8Array(bytes).buffer)).getChannelData(0);
        // Count positive crossings in the centre of the 880 Hz tone.
        const from = Math.round(2.6*48000), to = Math.round(2.9*48000);
        let crossings = 0;
        for (let i=from;i<to;i++) if (pcm[i] <= 0 && pcm[i+1] > 0) crossings++;
        return crossings*48000/(to-from);
      } finally { await audio.close(); }
    },bytes);
    assert.ok(Math.abs(frequency-880) < 8,'decoded audio frequency '+frequency);
  }
}
