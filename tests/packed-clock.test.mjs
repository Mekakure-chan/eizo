import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { preparePair } from '../extension/paired-mp4.mjs';
import { prepareGappedMp4 } from '../extension/gapped-mp4.mjs';
import { loadPlan } from '../extension/hls.mjs';
import { capturePair } from '../extension/renditions.mjs';
import { BlobSource, BufferTarget, EncodedAudioPacketSource, EncodedPacketSink, Input, MP4, MPEG_TS,
  Mp4OutputFormat, Output } from '../extension/vendor/mediabunny-1.66.2.mjs';
import { shiftTimestamps } from './ts-changes.mjs';
import { timestampTag } from './packed-audio-fixture.mjs';

const ts = await readFile(new URL('./fixtures/three-segments.ts',import.meta.url));
const signal = new AbortController().signal;
const step = 1920; // One 48 kHz AAC frame on the 90 kHz transport clock.

async function packets(file,kind,format) {
  const input = new Input({source:new BlobSource(file),formats:[format]});
  try {
    const track = kind === 'audio' ? await input.getPrimaryAudioTrack() : await input.getPrimaryVideoTrack();
    const result = [];
    for await (const p of new EncodedPacketSink(track).packets()) result.push(p);
    return result;
  } finally { input.dispose(); }
}

async function save(prepared) {
  let file = Buffer.alloc(0);
  try {
    await prepared.writeTo({write({position,data}) {
      if (position+data.length>file.length) {
        const next=Buffer.alloc(position+data.length); file.copy(next); file=next;
      }
      file.set(data,position);
    }},signal,()=>{});
    return new Blob([file]);
  } finally { prepared.dispose(); }
}

// These tones have distinct compressed frames; inserted silence must never be
// mistaken for a retained packet when comparing their clocks and contents.
const tones = await readFile(new URL('./fixtures/blue-64x48.ts',import.meta.url));
const frames = await packets(new Blob([tones]),'audio',MPEG_TS);
const video = new Blob(Array.from({length:12},(_,i)=>shiftTimestamps(ts,135000*i)));
const videoStart = (await packets(video,'video',MPEG_TS))[0].timestamp;
const count = 40, blocks = 12;
function soundtrack(first, interval, omitted = -1, samplesPerBlock = count) {
  const parts = [], segments = [], expected = [];
  let bytes = 0;
  for (let i=0;i<blocks;i++) {
    const start=i*interval/90000, byteStart=bytes;
    if (i!==omitted) {
      const tag=timestampTag(first+i*interval);
      parts.push(tag); bytes+=tag.length;
      for (let j=0;j<samplesPerBlock;j++) {
        const packet=frames[(i*samplesPerBlock+j)%frames.length];
        parts.push(packet.data); bytes+=packet.data.length;
        expected.push({time:start+j*step/90000,data:packet.data.subarray(7)});
      }
    }
    // EXTINF is commonly rounded. Embedded timestamps still identify the first sample.
    const listed=samplesPerBlock*step/90000;
    segments.push({start:i*listed,end:(i+1)*listed,byteStart,byteEnd:bytes});
  }
  return {file:new Blob(parts),segments,expected};
}

async function acquire(input) {
  const list=entries=>['#EXTM3U','#EXT-X-TARGETDURATION:18',...entries,'#EXT-X-ENDLIST'].join('\n');
  const files=new Map([
    ['/master.m3u8','#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="g",DEFAULT=YES,URI="audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=100000,AUDIO="g"\nvideo.m3u8'],
    ['/video.m3u8',list(['#EXTINF:18,\nvideo.ts'])],['/video.ts',video]
  ]);
  files.set('/audio.m3u8',list(input.segments.map((seg,i)=>{
    files.set('/'+i+'.aac',input.file.slice(seg.byteStart,seg.byteEnd));
    return '#EXTINF:'+(seg.end-seg.start)+',\n'+i+'.aac';
  })));
  const allow=async()=>{}, fetchResource=async url=>{
    const data=files.get(new URL(url).pathname);
    assert.ok(data,url);
    return Object.defineProperty(new Response(data),'url',{value:url});
  };
  const plan=await loadPlan('https://example.test/master.m3u8',allow,signal,undefined,fetchResource);
  const audio=[], image=[];
  const writers={video:{write:bytes=>image.push(bytes)},audio:{write:bytes=>audio.push(bytes)}};
  const capture=await capturePair(plan,writers,signal,signal,allow,()=>{},fetchResource);
  assert.equal(capture.audio.count,input.segments.length);
  return preparePair(new Blob(image),new Blob(audio),capture,false,signal);
}

for (const [name,extra] of [['continuous',0],['fractional holes',2880]]) {
  test('separate packed AAC keeps every source timestamp with '+name,async () => {
    const lead=.08, input=soundtrack(Math.round((videoStart+lead)*90000),count*step+extra);
    const out=await save(await acquire(input));
    const saved=await packets(out,'audio',MP4), image=await packets(out,'video',MP4);
    let cursor=0;
    for (const [i,f] of input.expected.entries()) {
      while (cursor<saved.length && !Buffer.from(saved[cursor].data).equals(f.data)) cursor++;
      assert.ok(cursor<saved.length,'source audio packet '+i);
      const error=saved[cursor++].timestamp-image[0].timestamp-lead-f.time;
      assert.ok(Math.abs(error)<.0001,'source audio packet '+i+' clock error '+(1000*error).toFixed(3)+' ms');
    }
  });
}

test('a backward packed AAC clock cannot produce a successful but desynchronized movie',async () => {
  const input=soundtrack(130000,count*step-3*step);
  await assert.rejects(async()=>save(await preparePair(video,input.file,{video:{},audio:{}},false,signal)),/音声.*時刻/);
});

test('packed audio uses the embedded clock even in the retained part of an incomplete archive',async () => {
  const input=soundtrack(Math.round(videoStart*90000),count*step+2880,blocks-1);
  const tracks={video:{segments:[{start:0,end:18,byteStart:0,byteEnd:video.size}]},audio:{segments:input.segments}};
  const out=await save(await prepareGappedMp4(video,input.file,tracks,signal));
  const saved=await packets(out,'audio',MP4), image=await packets(out,'video',MP4);
  let cursor=0;
  for (const [i,f] of input.expected.slice(0,count*7).entries()) {
    while (cursor<saved.length && !Buffer.from(saved[cursor].data).equals(f.data)) cursor++;
    assert.ok(cursor<saved.length,'retained audio packet '+i);
    const error=saved[cursor++].timestamp-image[0].timestamp-f.time;
    assert.ok(Math.abs(error)<.0001,'retained audio packet '+i+' clock error '+(1000*error).toFixed(3)+' ms');
  }
});

test('packed AAC stays synchronized through 33-bit clock rollover and a 44.1 kHz stereo track',async () => {
  const tone=await readFile(new URL('./fixtures/stereo-tones-44100.ts',import.meta.url));
  const stereo=await packets(new Blob([tone]),'audio',MPEG_TS), first=2**33-4000, lead=.08;
  const parts=[], times=[];
  for (let i=0;i<8;i++) {
    const start=i*(stereo.length*1024/44100+.018);
    parts.push(timestampTag(first+start*90000),...stereo.map(p=>p.data));
    times.push(start);
  }
  const capture={video:{programTime:100},audio:{programTime:100+lead}};
  const output=await save(await preparePair(video,new Blob(parts),capture,false,signal));
  const image=await packets(output,'video',MP4), saved=await packets(output,'audio',MP4);
  for (const time of times) {
    const wanted=image[0].timestamp+lead+time;
    const packet=saved.find(p=>Math.abs(p.timestamp-wanted)<.0001 && Buffer.from(p.data).equals(stereo[0].data.subarray(7)));
    assert.ok(packet,'timestamp after clock rollover '+time);
  }
});

test('a missing middle segment cuts the same time from the picture and all subsequent packed audio',async () => {
  const missing=4, span=1.5;
  const input=soundtrack(Math.round(videoStart*90000),135000,missing,69);
  const segments=input.segments.map((seg,i)=>({...seg,start:i*span,end:(i+1)*span}));
  const capture={video:{segments:[{start:0,end:blocks*span,byteStart:0,byteEnd:video.size}]},audio:{segments}};
  const output=await save(await prepareGappedMp4(video,input.file,capture,signal));
  const sourceVideo=await packets(video,'video',MPEG_TS), savedVideo=await packets(output,'video',MP4);
  const kept=sourceVideo.filter(p=>p.timestamp-videoStart<missing*span-.00001 || p.timestamp-videoStart>=(missing+1)*span-.00001);
  assert.equal(savedVideo.length,kept.length);
  function afterCut(time) { return time-(time>=(missing+1)*span-.00001 ? span : 0); }
  for (const [i,p] of kept.entries()) {
    assert.ok(Math.abs(savedVideo[i].timestamp-savedVideo[0].timestamp-afterCut(p.timestamp-videoStart))<.0001,'kept picture '+i);
  }
  const audio=await packets(output,'audio',MP4);
  let cursor=0;
  for (const [i,f] of input.expected.entries()) {
    while (cursor<audio.length && !Buffer.from(audio[cursor].data).equals(f.data)) cursor++;
    assert.ok(cursor<audio.length,'retained audio packet '+i);
    assert.ok(Math.abs(audio[cursor++].timestamp-savedVideo[0].timestamp-afterCut(f.time))<.0001,'kept sound '+i);
  }
});

test('joining a partial live window starts from the AAC frame on the corrected clock',async () => {
  const input=soundtrack(90000,count*step+2880);
  const start=4.3, capture={video:{programTime:start},audio:{programTime:0},partial:true};
  const prepared=await preparePair(video,input.file,capture,true,signal);
  const saved=await save(prepared), image=await packets(saved,'video',MP4), audio=await packets(saved,'audio',MP4);
  const from=input.expected.findLastIndex(p=>p.time<=start);
  const sources=input.expected.slice(from);
  const actual=audio.filter(p=>sources.some(s=>Buffer.from(p.data).equals(s.data)));
  assert.equal(actual.length,sources.length,'every real frame inside the live window');
  for (const [i,p] of actual.entries()) {
    assert.deepEqual(Buffer.from(p.data),Buffer.from(sources[i].data));
    assert.ok(Math.abs(p.timestamp-image[0].timestamp-(sources[i].time-start))<.0001,'live audio frame '+i);
  }
});

test('a format change in separate packed audio cannot save a readable prefix as the full track',async () => {
  const file=await readFile(new URL('./fixtures/stereo-tones-44100.ts',import.meta.url));
  const later=await packets(new Blob([file]),'audio',MPEG_TS);
  const audio=new Blob([timestampTag(90000),...frames.map(p=>p.data),
    timestampTag(90000+frames.length*step),...later.map(p=>p.data)]);
  const capture={video:{programTime:0},audio:{programTime:0}};
  await assert.rejects(async()=>save(await preparePair(video,audio,capture,false,signal)),/音声.*形式/);
});

test('an ADTS frame with two raw audio blocks cannot be counted as 1024 samples',async () => {
  const first=frames[0].data, second=frames[1].data;
  const joined=Buffer.concat([first,second.subarray(7)]);
  joined[3]=(joined[3]&0xfc) | (joined.length>>11);
  joined[4]=(joined.length>>3)&255;
  joined[5]=((joined.length&7)<<5) | (joined[5]&31);
  joined[6]=(joined[6]&0xfc) | 1;
  const audio=new Blob([timestampTag(90000),joined,...frames.slice(2).map(p=>p.data)]);
  const capture={video:{programTime:0},audio:{programTime:0}};
  await assert.rejects(async()=>save(await preparePair(video,audio,capture,false,signal)),/音声.*形式/);
});

test('a clock jump outside the archive cannot silently discard retained audio after a gap',async () => {
  const input=soundtrack(Math.round(videoStart*90000),count*step,blocks-1);
  const segment=input.segments[blocks-3], bad=timestampTag(Math.round((videoStart+150)*90000));
  const audio=new Blob([input.file.slice(0,segment.byteStart),bad,input.file.slice(segment.byteStart+bad.length)]);
  const capture={video:{segments:[{start:0,end:18,byteStart:0,byteEnd:video.size}]},audio:{segments:input.segments}};
  await assert.rejects(async()=>save(await prepareGappedMp4(video,audio,capture,signal)),/音声.*時刻/);
});

async function fragmentedSound(span) {
  const target=new BufferTarget(), sound=new EncodedAudioPacketSource('aac');
  const output=new Output({format:new Mp4OutputFormat({fastStart:'fragmented',minimumFragmentDuration:.2}),target});
  output.addAudioTrack(sound);
  await output.start();
  for(let i=0;i<blocks;i++) {
    for(const [j,p] of frames.entries()) {
      await sound.add(p.clone({timestamp:(span*i+step*j)/90000}),
        {decoderConfig:{codec:'mp4a.40.2',sampleRate:48000,numberOfChannels:1}});
    }
  }
  sound.close();
  await output.finalize();
  return new Blob([target.buffer]);
}

for (const container of ['TS','fragmented MP4']) test('separate '+container+' audio with short gaps keeps the decoded sample clock on the source clock',async () => {
  const span=frames.length*step+1440;
  const source=container==='TS' ? new Blob(Array.from({length:blocks},(_,i)=>shiftTimestamps(tones,i*span))) : await fragmentedSound(span);
  const capture={video:{programTime:0},audio:{programTime:0}};
  const output=await save(await preparePair(video,source,capture,false,signal));
  const saved=await packets(output,'audio',MP4);
  const errors=[];
  for(let i=0;i<blocks;i++) {
    const time=i*span/90000;
    const at=saved.findIndex(p=>Math.abs(p.timestamp-time)<.0001 && Buffer.from(p.data).equals(frames[0].data.subarray(7)));
    assert.ok(at>=0,'source AAC at '+time);
    errors.push(Math.abs(at*1024/48000-time));
  }
  assert.ok(Math.max(...errors)<.011,'decoded audio clock error '+Math.round(Math.max(...errors)*1000)+' ms');
});

test('live capture starting inside an audio gap excludes sound from before the picture',async () => {
  const first=frames.slice(0,20).map(p=>p.data), later=frames.slice(2).map(p=>p.data);
  const audio=new Blob([timestampTag(90000),...first,timestampTag(90000+6*90000),...later]);
  const capture={video:{programTime:100+4},audio:{programTime:100},partial:true};
  const output=await save(await preparePair(video,audio,capture,true,signal));
  const picture=await packets(output,'video',MP4), saved=await packets(output,'audio',MP4);
  assert.ok(Math.abs(picture[0].timestamp)<.001,'first picture starts at '+picture[0].timestamp+' s');
  assert.ok(saved.every(p=>!Buffer.from(p.data).equals(first.at(-1).subarray(7)) || p.timestamp>=2));
  const resumed=saved.find(p=>Buffer.from(p.data).equals(later[0].subarray(7)));
  assert.ok(resumed && Math.abs(resumed.timestamp-2)<.0001,'sound resumes two seconds into the picture');
});

test('small timestamp jitter after inserted silence keeps real AAC within one decoded frame',async () => {
  const data=frames.map(p=>p.data), offsets=[0,.012,.008,.012,.008,0];
  const parts=offsets.flatMap((off,i)=>[timestampTag(Math.round(videoStart*90000)+i*frames.length*step+off*90000),...data]);
  const output=await save(await preparePair(video,new Blob(parts),{video:{},audio:{}},false,signal));
  const sound=await packets(output,'audio',MP4);
  for(const [i,off] of offsets.entries()) {
    const time=i*data.length*1024/48000+off;
    const at=sound.findIndex(p=>Math.abs(p.timestamp-time)<.0001 && Buffer.from(p.data).equals(data[0].subarray(7)));
    assert.ok(at>=0,'original frame '+i);
    assert.ok(Math.abs(at*1024/48000-time)<=1024/48000+.00002,'no accumulating jitter');
  }
});

test('a rate change inside a retained packed segment cannot be replaced with silence',async () => {
  const changed=await packets(new Blob([await readFile(new URL('./fixtures/stereo-tones-44100.ts',import.meta.url))]),'audio',MPEG_TS);
  const source=soundtrack(Math.round(videoStart*90000),count*step,blocks-1);
  const parts=[],segments=[];
  let length=0;
  for (const [i,segment] of source.segments.entries()) {
    const part=i===2 ? new Blob([timestampTag(Math.round(videoStart*90000)+i*count*step),
      ...frames.slice(0,20).map(p=>p.data),...changed.slice(0,20).map(p=>p.data)]) : source.file.slice(segment.byteStart,segment.byteEnd);
    segments.push({...segment,byteStart:length,byteEnd:length+part.size});
    parts.push(part);length+=part.size;
  }
  const tracks={video:{segments:[{start:0,end:18,byteStart:0,byteEnd:video.size}]},audio:{segments}};
  let writes=0, prepared;
  try {
    await assert.rejects(async()=>{
      prepared=await prepareGappedMp4(video,new Blob(parts),tracks,signal);
      await prepared.writeTo({write(){writes++;}},signal,()=>{});
    },{name:'Mp4MergeError',message:/音声.*形式/});
    assert.equal(writes,0);
  } finally {prepared?.dispose();}
});

test('an isolated TS timestamp far beyond both playlists cannot extend a short movie with invented silence',async () => {
  const source=new Blob([tones,shiftTimestamps(tones,120*90000)]);
  const capture={video:{duration:18,programTime:0},audio:{duration:1.1,programTime:0}};
  let writes=0, plan;
  try {
    await assert.rejects(async()=>{
      plan=await preparePair(video,source,capture,false,signal);
      await plan.writeTo({write(){writes++;}},signal,()=>{});
    },{name:'Mp4MergeError',message:/時刻/});
    assert.equal(writes,0);
  } finally {plan?.dispose();}
});
