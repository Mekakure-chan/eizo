import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { changedArchives, shiftTimestamps } from './ts-changes.mjs';
import { exportTsAsMp4, prepareTsArchive } from '../extension/mp4.mjs';
import { checkMp4FileDuration } from '../extension/mp4-duration.mjs';
import { matroskaFileReader } from '../extension/matroska-size.mjs';
import { prepareGappedMp4 } from '../extension/gapped-mp4.mjs';
import { preparePair } from '../extension/paired-mp4.mjs';
import { safeName, writeMediaBlocks } from '../extension/media.mjs';
import { acquireMedia, exportMedia, exportName } from '../extension/queue-transfer.mjs';
import { reserveDestination, saveProgress } from '../extension/save-folder.mjs';
import { BlobSource, EncodedPacketSink, Input, MP4 } from '../extension/vendor/mediabunny-1.66.2.mjs';

const vendor = await readFile(new URL('../extension/vendor/mux-mp4.js',import.meta.url),'utf8');
globalThis.muxjs = runInNewContext(vendor + '\nglobalThis.muxjs;', {window:{},Uint8Array,DataView,ArrayBuffer});
// FFmpeg-generated H.264 and AAC, three half-second HLS segments.
const ts = new Uint8Array(await readFile(new URL('./fixtures/three-segments.ts',import.meta.url)));
const ends = [2632,4700,6768];
test('Matroska boundary checks span network chunks and keep complete unknown-sized containers', async () => {
  const bytes = await readFile(new URL('./fixtures/blue-frames.webm',import.meta.url));
  const live = Buffer.from(bytes);
  for (const tag of ['18538067','1f43b675']) {
    const at = live.indexOf(Buffer.from(tag,'hex')) + 4;
    assert.equal(live[at],4);
    live.fill(255,at,at+6); live[at] = 7;
  }
  for (const source of [bytes,live]) {
    for (const step of [1,7,29,512]) {
      const validate = length => {
        const reader = matroskaFileReader('WebM');
        for (let i=0; i<length; i+=step) reader.push(source.subarray(i,Math.min(i+step,length)));
        reader.finish();
      };
      validate(source.length);
      assert.throws(() => validate(source.length-67),/末尾データが不足/);
      assert.throws(() => validate(source.length-1),/末尾データが不足/);
    }
  }
});

test('long Unicode names fit the destination even with a partial marker and a duplicate number', async t => {
  const title = '🎬'.repeat(64), page = {job:{kind:'hls',sourceTitle:title}};
  const numberOfBytes = name => Buffer.byteLength(name,'utf8');
  t.mock.method(navigator.locks,'request',async (_key,_options,work) => work());
  assert.ok(numberOfBytes(safeName(title,'webm')) <= 255,'direct and capture save suggestions fit');
  for (const [output,marker] of [[{},''],[{interruption:'配信終了'},'（一部）'],[{omittedRanges:['第2区間']},'（欠損あり）']]) {
    const name = exportName(page,output,'mp4');
    const occupied = new Set([name]);
    const directory = {async getFileHandle(file,opts) {
      assert.ok(numberOfBytes(file) <= 255,'every probe and creation fits in 255 UTF-8 bytes');
      if (!occupied.has(file) && !opts?.create) throw new DOMException('missing','NotFoundError');
      if (opts?.create) { assert.ok(!occupied.has(file)); occupied.add(file); }
      return {name:file, getFile:async () => ({size:0,lastModified:1})};
    }};
    const signal = new AbortController().signal;
    assert.ok(name.endsWith(marker+'.mp4'));
    for (let n=2; n<=12; n++) {
      const copy = await reserveDestination(directory,name,signal);
      assert.ok(copy.name.endsWith(marker+' ('+n+').mp4'));
      assert.ok(/^(?:🎬)+$/u.test(copy.name.split(marker || ' (')[0]),'the title ends on a complete character');
    }
    assert.equal(occupied.size,12);
  }
  const literalName = '作品　 （一部）.mp4', seen = [];
  const directory = {async getFileHandle(name,options) {
    seen.push(name);
    if (name === literalName || options?.create) return {name, getFile:async () => ({size:0,lastModified:1})};
    throw new DOMException('missing','NotFoundError');
  }};
  assert.equal((await reserveDestination(directory,literalName,new AbortController().signal)).name,'作品　 （一部） (2).mp4');
  assert.deepEqual(seen,[literalName,'作品　 （一部） (2).mp4','作品　 （一部） (2).mp4']);
});

test('publishes a changing save percentage at most five times per second and reserves completion for the commit',()=>{
  let time=0;
  const seen=[],report=saveProgress(p=>seen.push(p),()=>time);
  for (const [t,fraction] of [[10,0],[1000,.14],[1100,.15],[1300,.185],[1700,.189],[1950,.85],[2300,.849],[2600,.9999],[2900,1]]) {
    time=t; report(fraction);
  }
  assert.deepEqual(seen,[.14,.19,.85,.99]);
});
test('a removed save folder stops the name search so the next video can obtain the write slot',async t => {
  t.mock.method(navigator.locks,'request',async (_key,_options,work) => work());
  let attempts = 0;
  const removed = {async getFileHandle(_name,options) {
    if (options?.create && ++attempts > 1) throw new Error('continued scanning an unavailable directory');
    throw new DOMException('no entry','NotFoundError');
  }};
  await assert.rejects(reserveDestination(removed,'movie.mp4',new AbortController().signal),/保存先のフォルダー/);
  assert.equal(attempts,1);
});
function fileWithChunks(bytes,chunkSize,counts) {
  return {
    size:bytes.length,
    slice(start,end) { return fileWithChunks(bytes.subarray(start,end),chunkSize,counts); },
    stream() {
      counts.opened++; let position=0;
      return new ReadableStream({pull(controller) {
        if (position === bytes.length) { controller.close(); return; }
        const chunk = bytes.subarray(position,position+chunkSize);
        controller.enqueue(chunk); position+=chunk.length;
      }});
    }
  };
}

test('TS export reads one continuous stream and flushes exactly at all HLS boundaries',async () => {
  const signal = new AbortController().signal;
  let reference;
  for (const size of [137,3200,8192]) {
    const counts = {opened:0}, parts = [], progress = [];
    await exportTsAsMp4(fileWithChunks(ts,size,counts),ends,1.5,{write:p=>parts.push(p)},signal,p=>progress.push(p));
    assert.deepEqual(progress,ends.map(end=>end/ts.length));
    const output = Buffer.concat(parts.map(p=>Buffer.from(p)));
    if (reference) assert.deepEqual(output,reference);
    reference = output;
    assert.equal(counts.opened,1,'reading a new file stream for every segment stalls long exports');
  }
  const input = new Input({formats:[MP4],source:new BlobSource(new Blob([reference]))});
  try {
    const video = await input.getPrimaryVideoTrack(), audio = await input.getPrimaryAudioTrack();
    let frames = 0, samples = 0;
    for await (const _ of new EncodedPacketSink(video).packets()) frames++;
    for await (const _ of new EncodedPacketSink(audio).packets()) samples++;
    assert.equal(frames,15); assert.ok(samples>=69 && samples<=73);
  } finally { input.dispose(); }
});

test('invalid or incomplete TS boundaries cannot produce a successful export',async () => {
  for (const boundaries of [[],[0,ts.length],[2632,2632,ts.length],[ts.length-188],[ts.length+188]]) {
    await assert.rejects(exportTsAsMp4(new Blob([ts]),boundaries,1.5,{write(){}},new AbortController().signal,()=>{}),
      {name:'Mp4MergeError',message:/区間.*(長さ|範囲|記録)/});
  }
  const controller=new AbortController(), written=[];
  await assert.rejects(exportTsAsMp4(fileWithChunks(ts,ts.length,{opened:0}),ends,1.5,{write:p=>written.push(p)},
    controller.signal,()=>controller.abort()),{name:'AbortError'});
  assert.equal(written.length,2,'only the first segment and its initialization may have been written');
});

test('TS conversion identifies the unreadable segment separately from a change of track format',async () => {
  const video = await readFile(new URL('./fixtures/video-only.ts',import.meta.url));
  const nullPacket = new Uint8Array(188).fill(0xff);
  nullPacket.set([0x47,0x1f,0xff,0x10]);
  for (const [last,reason] of [[nullPacket,/映像も音声も読み取れませんでした/],[ts.subarray(0,ends[0]),/構成|形式/]]) {
    const file = new Blob([video,last]);
    await assert.rejects(exportTsAsMp4(file,[video.length,file.size],3,{write(){}},new AbortController().signal,()=>{}),error => {
      assert.equal(error.name,'Mp4MergeError');
      assert.match(error.message,/2\/2 区間目/);
      assert.match(error.message,reason);
      return true;
    });
  }
});

for (const [kind, count] of [['video',15],['audio',72]]) {
  test('a standalone ' + kind + '-only TS keeps its only track in the saved MP4', async () => {
    // Stream copies of the existing HLS fixture, with a single track in the PMT.
    const bytes = await readFile(new URL('./fixtures/' + kind + '-only.ts',import.meta.url));
    const chunks = [];
    await exportTsAsMp4(new Blob([bytes]),[bytes.length],1.5,{write:chunk => chunks.push(chunk)},
      new AbortController().signal,() => {});
    const input = new Input({formats:[MP4],source:new BlobSource(new Blob(chunks))});
    try {
      const tracks = await input.getTracks();
      assert.deepEqual(tracks.map(track => track.type),[kind]);
      let packets = 0, last = 0;
      for await (const packet of new EncodedPacketSink(tracks[0]).packets()) {
        packets++;
        last = Math.max(last, packet.timestamp + packet.duration);
      }
      assert.equal(packets,count);
      assert.ok(last >= 1.49 && last < 1.55);
    } finally { input.dispose(); }
  });
}

test('a repeated TS clock starts a new stretch of the saved movie instead of overwriting its playback time', async () => {
  const cycles = 24;
  const file = new Blob(Array(cycles).fill(ts));
  const boundaries = Array.from({length:cycles}, (_, i) => ends.map(end => i * ts.length + end)).flat();
  const chunks = [];
  await exportTsAsMp4(file, boundaries, 36, {write:chunk => chunks.push(chunk)}, new AbortController().signal, () => {});
  const input = new Input({formats:[MP4], source:new BlobSource(new Blob(chunks))});
  try {
    for (const [track, count] of [[await input.getPrimaryVideoTrack(), 360], [await input.getPrimaryAudioTrack(), 1704]]) {
      let n = 0, previous = -Infinity, end = 0;
      for await (const packet of new EncodedPacketSink(track).packets()) {
        assert.ok(packet.timestamp > previous, 'the fixture has no reordered frames');
        previous = packet.timestamp;
        end = packet.timestamp + packet.duration;
        n++;
      }
      assert.equal(n,count);
      assert.ok(end >= 36 - .03 && end < 36.5, 'the last packet must reach the end of the movie');
    }
  } finally { input.dispose(); }
});

test('a short TS payload cannot be reported as a full length MP4 by setting its movie header', async () => {
  await assert.rejects(exportTsAsMp4(new Blob([ts]),ends,36,{write(){}},new AbortController().signal,()=>{}),
    {name:'Mp4MergeError',message:/0:36/});
});

test('overlapping but increasing TS clocks cannot conceal a substantially short output timeline', async () => {
  // The same closed GOP advances just 0.1 s per 0.5 s segment.
  const blocks = Array.from({length:24},(_,i) => shiftTimestamps(ts.subarray(0,ends[0]),i*9000));
  await assert.rejects(exportTsAsMp4(new Blob(blocks),blocks.map((_,i)=>(i+1)*ends[0]),12,
    {write(){}},new AbortController().signal,()=>{}),{name:'Mp4MergeError',message:/0:12/});
});

test('a forward TS clock jump cannot leave a two-minute pause in a 1.5-second archive', async () => {
  const file = new Blob([ts.subarray(0,ends[0]),shiftTimestamps(ts.subarray(ends[0]),120*90000)]);
  await assert.rejects(exportTsAsMp4(file,ends,1.5,{write(){}},new AbortController().signal,()=>{}),
    {name:'Mp4MergeError', message:/時刻/});
});

test('a final TS audio packet declaring two raw blocks cannot be timed as one AAC frame',async () => {
  const bytes=Buffer.from(ts), header=bytes.lastIndexOf(Buffer.from('fff14c40017ffc','hex'));
  assert.equal(header+11,bytes.length,'last AAC frame of the fixture');
  bytes[header+6]|=1;
  const file=new Blob([bytes]), signal=new AbortController().signal;
  await assert.rejects(exportTsAsMp4(file,ends,1.5,{write(){}},signal,()=>{}),
    {name:'Mp4MergeError',message:/音声フレーム/});
  let plan, writes=0;
  try {
    await assert.rejects(async()=>{
      plan=await preparePair(new Blob([ts]),file,{video:{},audio:{}},false,signal);
      await plan.writeTo({write(){writes++;}},signal,()=>{});
    },{name:'Mp4MergeError',message:/音声フレーム/});
    assert.equal(writes,0);
  } finally {plan?.dispose();}
});

test('small AAC alignment offsets across an 18-minute TS do not count as a single long pause', async () => {
  const cycles = 720;
  const file = new Blob(Array(cycles).fill(ts));
  const boundaries = Array.from({length:cycles},(_,i)=>ends.map(end=>i*ts.length+end)).flat();
  await exportTsAsMp4(file,boundaries,18*60,{write(){}},new AbortController().signal,()=>{});
});

async function indexedMovie(blocks, duration, finalPartDuration) {
  const bytes = Buffer.alloc(blocks.reduce((count, block) => count + block.length, 65536));
  let pos = 0, size = 0;
  const writer = {
    seek(offset) { pos = offset; },
    write(chunk) {
      if (chunk.type === 'write') { pos = chunk.position; chunk = chunk.data; }
      bytes.set(chunk,pos); pos += chunk.length; size = Math.max(size,pos);
    }
  };
  let end = 0;
  await exportTsAsMp4(new Blob(blocks),blocks.map(block => end += block.length),duration,writer,new AbortController().signal,()=>{},false,finalPartDuration);
  return bytes.subarray(0,size);
}

// Repeating an independently encoded half-second clip also repeats its AAC
// priming. For lossless-remux tests, give the original pictures a continuous
// soundtrack. This fixture has one 48 kHz AAC frame per TS packet on PID 257.
async function withContinuousAudio(blocks,durations) {
  const pulse = await readFile(new URL('./fixtures/overlapping-pulse.ts',import.meta.url));
  const packets = bytes => Array.from({length:bytes.length/188},(_,i)=>bytes.subarray(i*188,(i+1)*188));
  const isAudio = p => (p[1]&31)*256+p[2] === 257;
  const frames = packets(pulse).filter(isAudio);
  assert.equal(frames.length,47);
  let sample=0, end=0;
  return blocks.map((block,i) => {
    const output = packets(block).filter(p=>!isAudio(p));
    end+=durations[i]*90000;
    while (sample*1920<Math.round(end)) {
      const source=sample%frames.length;
      // The original pictures begin at 127920 ticks; the pulse fixture starts at zero.
      const packet=shiftTimestamps(frames[source],127920+(sample-source)*1920);
      packet[3]=(packet[3]&240)|(sample%16);
      output.push(packet);
      sample++;
    }
    return Buffer.concat(output);
  });
}

test('a one-frame HLS ending retains the last picture and AAC samples with their original playback time',async () => {
  // The last TS has one red H.264 frame at 10 fps and six AAC packets.
  // Align the new encoder's priming packet with the preceding audio.
  const tail = shiftTimestamps(await readFile(new URL('./fixtures/one-frame-tail.ts',import.meta.url)),135000,135000+1920);
  const bytes = await indexedMovie([ts,tail],1.6,.1);
  const input = new Input({formats:[MP4],source:new BlobSource(new Blob([bytes]))});
  try {
    for (const [kind,count] of [['video',16],['audio',77]]) {
      const track = (await input.getTracks()).find(track=>track.type === kind), packets = [];
      for await (const packet of new EncodedPacketSink(track).packets()) packets.push(packet);
      assert.equal(packets.length,count);
      if (kind === 'video') {
        assert.equal(packets.at(-1).timestamp,1.5);
        assert.equal(packets.at(-1).duration,.1);
      }
      assert.ok(Math.abs(packets.at(-1).timestamp+packets.at(-1).duration-1.6)<.03);
    }
  } finally { input.dispose(); }
  await assert.rejects(indexedMovie([ts,tail],9,7.5),/終了時刻/,'one picture cannot stand in for 7.5 missing seconds');
  await assert.rejects(indexedMovie([ts,tail,ts],3.1,.1),/2\/3 区間目/,'a faulty middle segment must not become the last frame');
});

test('segment 1773 keeps the final frame and indexes the full preceding programme',async () => {
  const prefix = ts.subarray(0,ends[0]);
  const parts = Array.from({length:1772},(_,i)=>shiftTimestamps(prefix,i*45000));
  const tail = await readFile(new URL('./fixtures/one-frame-tail.ts',import.meta.url));
  parts.push(shiftTimestamps(tail,1772*45000));
  const durations = parts.map((_,i)=>i===parts.length-1 ? .1 : .5);
  const bytes = await indexedMovie(await withContinuousAudio(parts,durations),886.1,.1);
  assert.equal(bytes.readUInt16BE(bytes.indexOf('sidx')+34),1773);
  const input = new Input({formats:[MP4],source:new BlobSource(new Blob([bytes]))});
  try {
    const sink = new EncodedPacketSink(await input.getPrimaryVideoTrack());
    let frames = 0, last;
    for await (const packet of sink.packets()) { frames++; last=packet; }
    assert.equal(frames,1772*5+1);
    assert.equal(last.timestamp,886);
    assert.equal(last.duration,.1);
  } finally { input.dispose(); }
});

test('a copied sample duration cannot establish the frame rate at a variable-rate ending',async () => {
  const previous = new Uint8Array(ts);
  const videoStarts = [];
  for (let i=0; i<previous.length; i+=188) {
    if ((previous[i+1]&64) && ((previous[i+1]&31)*256+previous[i+2]) === 256) videoStarts.push(i);
  }
  assert.equal(videoStarts.length,15);
  // DTS 1.2, 1.3, 1.35, then the final picture at 1.5. The source has only
  // one measured 0.05-second interval; mux.js repeats it in the sample table.
  const at = videoStarts.at(-1);
  previous.set(shiftTimestamps(previous.subarray(at,at+188),-4500),at);
  const frame = await mp4Fixture('one-frame-tail.ts');
  const last = shiftTimestamps(frame,135000,135000+1920), file = new Blob([previous,last]);
  await assert.rejects(indexedMovie([previous,last],1.55,.05),/終了時刻/);
  const plan = await prepareTsArchive(file,{bytes:file.size,ends:[previous.length,file.size],duration:1.55,finalPartDuration:.05},new AbortController().signal);
  assert.deepEqual(plan.ends,[previous.length]);
  // Two pictures in the previous segment still provide two independent
  // intervals when the first timestamp of the next segment confirms the second.
  const silent = await mp4Fixture('video-only.ts');
  const bytes = await indexedMovie([silent.subarray(0,1504),shiftTimestamps(silent.subarray(0,1316),18000)],.3,.1);
  const input = new Input({formats:[MP4],source:new BlobSource(new Blob([bytes]))});
  try {
    const packet = await new EncodedPacketSink(await input.getPrimaryVideoTrack()).getPacket(Infinity);
    assert.equal(packet.timestamp,.2);
    assert.equal(packet.duration,.1);
  } finally { input.dispose(); }
});

async function savedPackets(bytes) {
  const input = new Input({formats:[MP4],source:new BlobSource(new Blob([bytes]))});
  try {
    const tracks = {};
    for (const track of await input.getTracks()) {
      tracks[track.type] = [];
      for await (const p of new EncodedPacketSink(track).packets()) {
        tracks[track.type].push([p.timestamp,p.duration,p.type,Buffer.from(p.data).toString('hex')]);
      }
    }
    return tracks;
  } finally { input.dispose(); }
}

test('cutting a continuous TS between keyframes never replays earlier pictures or moves their audio',async () => {
  const reference = await savedPackets(await indexedMovie([ts],1.5));
  const split = await savedPackets(await indexedMovie([ts.subarray(0,3572),ts.subarray(3572,5640),ts.subarray(5640)],1.5));
  for (const [kind,count] of [['video',15],['audio',71]]) {
    assert.equal(split[kind].length,count,kind+' packet count');
    assert.deepEqual(split[kind],reference[kind],kind+' packet contents and playback times');
  }
});

test('a seekable TS export indexes both tracks at the same media ranges before the payload', async () => {
  const bytes = await indexedMovie([ts.subarray(0,ends[0]),ts.subarray(ends[0],ends[1]),ts.subarray(ends[1])],1.5);
  const start = bytes.indexOf('sidx') - 4;
  assert.ok(start > 0 && start < bytes.indexOf('mdat'), 'players can read the seek table in the initial range');
  assert.equal(bytes[start+8],1);
  assert.equal(bytes.readUInt32BE(start+16),90000);
  assert.equal(bytes.readBigUInt64BE(start+20),0n);
  const indexes = muxjs.probe.findBox(bytes,['sidx']);
  assert.equal(indexes.length,2,'both picture and sound need a seek index');
  const audio = indexes[1].byteOffset - bytes.byteOffset - 8;
  assert.notEqual(bytes.readUInt32BE(start+12),bytes.readUInt32BE(audio+12));
  assert.equal(bytes.readUInt32BE(audio+16),48000);
  assert.equal(bytes.readBigUInt64BE(start+28),BigInt(bytes.readUInt32BE(audio)));
  assert.equal(bytes.readBigUInt64BE(audio+28),0n);
  assert.equal(bytes.readUInt16BE(start+38),3);
  let target = audio + bytes.readUInt32BE(audio);
  for (let i=0; i<3; i++) {
    assert.equal(bytes.toString('ascii',target+4,target+8),'moof');
    const fragment = bytes.subarray(target,target+bytes.readUInt32BE(target));
    const ids = Array.from(muxjs.probe.findBox(fragment,['moof','traf','tfhd']),h => new DataView(h.buffer,h.byteOffset).getUint32(4));
    assert.deepEqual(ids,[bytes.readUInt32BE(start+12),bytes.readUInt32BE(audio+12)]);
    const entry = start+40+12*i;
    assert.equal(bytes.readUInt32BE(entry+4),45000);
    assert.equal(bytes.readUInt32BE(entry),bytes.readUInt32BE(audio+40+12*i));
    target += bytes.readUInt32BE(entry);
  }
  assert.equal(target,bytes.length);
});

test('a held video frame across an HLS cut keeps its measured duration, following pictures and both seek indexes',async () => {
  for (const boundary of [2632,3572]) { // Cuts before a keyframe and before a dependent picture.
    const held = shiftTimestamps(ts,4500);
    for (let at=0; at<ts.length; at+=188) {
      const pid = (ts[at+1]&31)*256+ts[at+2];
      if (pid !== 256 || at < boundary) held.set(ts.subarray(at,at+188),at);
    }
    const reference = await indexedMovie([held],1.55);
    const output = await indexedMovie([held.subarray(0,boundary),held.subarray(boundary)],1.55);
    assert.equal(muxjs.probe.findBox(output,['sidx']).length,2,'picture and sound are indexed');
    assert.deepEqual(await savedPackets(output),await savedPackets(reference),'all video and audio packets at cut '+boundary);
  }
});

test('a transport discontinuity or a large clock jump cannot stretch the last picture of the previous segment',async () => {
  const boundary = ends[0];
  for (const [ticks,breakCounter] of [[4500,true],[180000,false]]) {
    const cut = ts.subarray(boundary);
    const next = shiftTimestamps(cut,ticks);
    for (let at=0; at<cut.length; at+=188) {
      if (((cut[at+1]&31)*256+cut[at+2]) !== 256) next.set(cut.subarray(at,at+188),at);
      else if (breakCounter) next[at+3] = (cut[at+3]&240) | ((cut[at+3]+1)&15);
    }
    const output = await indexedMovie([ts.subarray(0,boundary),next],0);
    const {video} = await savedPackets(output);
    assert.equal(video[4][1],.1,'keep the original estimate when there is no credible next timestamp');
  }
});

test('every video seek range starts with a real keyframe when TS boundaries split a GOP',async () => {
  const bytes = await indexedMovie([ts.subarray(0,3572),ts.subarray(3572,5640),ts.subarray(5640)],1.5);
  const [index] = muxjs.probe.findBox(bytes,['sidx']);
  const sidx = Buffer.from(index.buffer,index.byteOffset,index.length);
  const count = sidx.readUInt16BE(30);
  assert.equal(count,2,'the last TS continues the preceding seek range');
  let pos = index.byteOffset-bytes.byteOffset+index.length+Number(sidx.readBigUInt64BE(20));
  const starts = [];
  for (let i=0; i<count; i++) {
    const moof = bytes.subarray(pos,pos+bytes.readUInt32BE(pos));
    const [traf] = muxjs.probe.findBox(moof,['moof','traf']);
    const [run] = muxjs.probe.findBox(traf,['trun']), [base] = muxjs.probe.findBox(traf,['tfdt']);
    assert.equal(new DataView(run.buffer,run.byteOffset).getUint32(20)&0x03010000,0x02000000);
    starts.push(Number(new DataView(base.buffer,base.byteOffset).getBigUint64(4)));
    const next = pos+sidx.readUInt32BE(32+12*i);
    assert.equal(muxjs.probe.findBox(bytes.subarray(pos,next),['moof']).length,1,
      'a seek must read every frame until the next index entry');
    pos = next;
  }
  assert.deepEqual(starts,[0,90000]);
  assert.equal(pos,bytes.length);
});

test('an AAC clock gap smaller than a packet preserves sample times and the seek indexes',async () => {
  const shifted = shiftTimestamps(ts,900);
  for (let i=0; i<ts.length; i+=188) {
    const pid = (ts[i+1]&31)*256+ts[i+2];
    if (pid !== 257 || i < 3572) shifted.set(ts.subarray(i,i+188),i);
  }
  const bytes = await indexedMovie([shifted.subarray(0,3572),shifted.subarray(3572,5640),shifted.subarray(5640)],1.5);
  assert.equal(muxjs.probe.findBox(bytes,['sidx']).length,2);
  const input = new Input({formats:[MP4],source:new BlobSource(new Blob([bytes]))});
  try {
    const times = [];
    for await (const packet of new EncodedPacketSink(await input.getPrimaryAudioTrack()).packets()) times.push(packet.timestamp);
    assert.equal(times.length,71);
    for (const [i,time] of times.entries()) {
      assert.ok(Math.abs(time-(i*1024/48000+(i < 24 ? 0 : .01))) <= 1/48000);
    }
  } finally { input.dispose(); }
});

test('a resolution switch at segment six keeps every sample and selects the correct description when the old size returns', async () => {
  const blocks = await withContinuousAudio(changedArchives.tschange.map(part => part.data),Array(7).fill(.5));
  const bytes = await indexedMovie(blocks,3.5);
  const {probe,Transmuxer} = globalThis.muxjs, find = probe.findBox;
  const source = new Transmuxer({remux:true}), samples = new Map(), saved = new Map();
  function collect(data, byTrack) {
    const headers = find(data,['moof','traf','tfhd']), payloads = find(data,['mdat']);
    assert.equal(headers.length,payloads.length);
    for (const [i,header] of headers.entries()) {
      const id = new DataView(header.buffer,header.byteOffset).getUint32(4);
      if (!byTrack.has(id)) byTrack.set(id,[]);
      byTrack.get(id).push(Buffer.from(payloads[i]));
    }
  }
  source.on('data',event => collect(event.data,samples));
  for (const block of blocks) { source.push(block); source.flush(); }
  source.dispose();
  collect(bytes,saved);
  assert.deepEqual(saved,samples);
  const video = probe.tracks(bytes).findIndex(track => track.type === 'video');
  const desc = find(bytes,['moov','trak','mdia','minf','stbl','stsd'])[video];
  const view = b => new DataView(b.buffer,b.byteOffset,b.byteLength);
  assert.equal(view(desc).getUint32(4),2);
  assert.deepEqual(Array.from(find(desc.subarray(8),['avc1']),entry => [view(entry).getUint16(24),view(entry).getUint16(26)]),[[32,32],[64,48]]);
  const id = probe.tracks(bytes)[video].id;
  assert.deepEqual([...find(bytes,['moof','traf','tfhd'])].filter(b => view(b).getUint32(4) === id).map(b => view(b).getUint32(8)),[1,1,1,1,1,2,1]);
});

test('an initially video-only programme can introduce audio at segment six without moving that audio to the beginning', async () => {
  const blocks = changedArchives.tslateaudio.map(part => part.data);
  const bytes = await indexedMovie(blocks,9);
  assert.equal(muxjs.probe.findBox(bytes,['moov','trak','edts','elst']).length,1,'the late track needs an explicit presentation offset');
  const input = new Input({formats:[MP4],source:new BlobSource(new Blob([bytes]))});
  try {
    for (const [kind,expected,start] of [['video',90,0],['audio',72,7.5]]) {
      const track = kind === 'video' ? await input.getPrimaryVideoTrack() : await input.getPrimaryAudioTrack();
      const packets = [];
      for await (const packet of new EncodedPacketSink(track).packets()) packets.push(packet);
      assert.equal(packets.length,expected);
      assert.ok(Math.abs(packets[0].timestamp - start) < .03);
      assert.ok(Math.abs(packets.at(-1).timestamp + packets.at(-1).duration - 9) < .06);
    }
  } finally { input.dispose(); }
});

test('ordinary TS keeps pictures and the AAC clock through declared video-only intervals and the outro', async () => {
  const tone = await mp4Fixture('blue-64x48.ts'), quiet = await mp4Fixture('blue-video-only.ts');
  const parts = [tone,...Array(9).fill(quiet),tone,...Array(9).fill(quiet)];
  const blocks = parts.map((part,i) => shiftTimestamps(part,i*45000));
  const {video,audio} = await savedPackets(await indexedMovie(blocks,10,.5));
  assert.equal(video.length,100);
  const silence = '00002007';
  const audible = audio.filter(p => p[3] !== silence);
  assert.ok(audible.some(p => p[0]<.4));
  assert.ok(audible.some(p => p[0]>5.2));
  assert.ok(audible.every(p => p[0]<.55 || (p[0]>=4.95 && p[0]<5.55)));
  assert.ok(Math.abs(audio.length*1024/48000-10) < .023,'decoded clock at the end');
  assert.ok(Math.abs(audio.at(-1)[0]+audio.at(-1)[1]-10) < .023,'MP4 clock at the end');
});

test('returning AAC must agree with the end of the declared silence',async () => {
  const tone = await mp4Fixture('blue-64x48.ts'), quiet = await mp4Fixture('blue-video-only.ts');
  const intro = [tone,...Array(9).fill(quiet)].map((p,i) => shiftTimestamps(p,i*45000));
  for (const delta of [-31500,31500]) {
    await assert.rejects(indexedMovie([...intro,shiftTimestamps(tone,450000,450000+delta)],5.5,.5),
      {name:'Mp4MergeError',message:/11\/11 区間目.*無音区間/});
  }
});

test('lost AAC data or a switch to an unknown stream cannot be treated as declared silence', async () => {
  const tone = await mp4Fixture('blue-64x48.ts');
  const noAudio = Buffer.concat(Array.from({length:tone.length/188},(_,i) => tone.subarray(i*188,i*188+188))
    .filter(p => ((p[1]&31)*256+p[2]) !== 257));
  const unsupported = Buffer.from(noAudio);
  const at = unsupported.indexOf(Buffer.from([0x0f,0xe1,1,0xf0,0]));
  assert.ok(at>=0);
  unsupported[at] = 0x81;
  for (const part of [noAudio,unsupported]) {
    await assert.rejects(indexedMovie([tone,shiftTimestamps(part,45000)],1,.5),
      {name:'Mp4MergeError',message:/2\/2 区間目.*音声を読み取れ/});
  }
});

test('without an AAC encoder a sample-rate switch clearly fails before publishing a wrong-pitch MP4', async () => {
  const source = await readFile(new URL('./fixtures/blue-tone-44100.ts',import.meta.url));
  const blocks = await withContinuousAudio(changedArchives.tschange.map(part => part.data),Array(7).fill(.5));
  blocks[5] = shiftTimestamps(source,5*45000);
  await assert.rejects(indexedMovie(blocks,3.5),{name:'Mp4MergeError',message:/6\/7 区間目.*48000 Hz.*44100 Hz.*変換できません/});
});

test('without an AAC encoder accumulating audio overlaps cannot silently produce a late soundtrack', async () => {
  const pulse = await readFile(new URL('./fixtures/overlapping-pulse.ts',import.meta.url));
  // Each one-second picture is accompanied by 47 AAC packets (1.002667 s).
  const blocks = Array.from({length:48},(_,i) => shiftTimestamps(pulse,i*90000));
  await assert.rejects(indexedMovie(blocks,48,1),{name:'Mp4MergeError',message:/音声.*重な/});
});

test('adding audio after five identical TS clock resets does not overlap the previous video segment', async () => {
  const silent = await readFile(new URL('./fixtures/video-only.ts',import.meta.url));
  const bytes = await indexedMovie([...Array(5).fill(silent),ts],9);
  const input = new Input({formats:[MP4],source:new BlobSource(new Blob([bytes]))});
  try {
    for (const track of await input.getTracks()) {
      const packets = [];
      for await (const packet of new EncodedPacketSink(track).packets()) packets.push(packet);
      assert.ok(Math.abs(packets.at(-1).timestamp + packets.at(-1).duration - 9) < .06);
      if (track.type === 'audio') assert.ok(Math.abs(packets[0].timestamp - 7.5) < .03);
    }
  } finally { input.dispose(); }
});

test('adding audio and changing dimensions together retains the initial video display size', async () => {
  const blue = await readFile(new URL('./fixtures/blue-64x48.ts',import.meta.url));
  const lead = changedArchives.tslateaudio.slice(0,5).map(part=>part.data);
  const bytes = await indexedMovie([...lead,shiftTimestamps(blue,5*135000)],8);
  const {tracks,findBox} = globalThis.muxjs.probe;
  const video = tracks(bytes).findIndex(track => track.type === 'video');
  const tkhd = findBox(bytes,['moov','trak','tkhd'])[video];
  const size = new DataView(tkhd.buffer,tkhd.byteOffset+tkhd.length-8,8);
  assert.deepEqual([size.getUint32(0)/65536,size.getUint32(4)/65536],[32,32]);
});

test('cancelling during the last MP4 header write still cancels the export', async () => {
  const controller = new AbortController();
  const writer = {seek(){},write(chunk) { if (chunk.type === 'write' && chunk.position === 0) controller.abort(); }};
  await assert.rejects(exportTsAsMp4(new Blob([ts]),ends,1.5,writer,controller.signal,()=>{}),{name:'AbortError'});
});

const mp4Fixture = name => readFile(new URL('./fixtures/' + name,import.meta.url));
async function acquireFragmentedArchive(t, media, duration) {
  const initEnd = media.indexOf('moof') - 4;
  assert.ok(initEnd > 0);
  const base = 'https://local.example/';
  const resources = new Map([
    [base+'list.m3u8','#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:'+duration+',\npart.m4s\n#EXT-X-ENDLIST'],
    [base+'init.mp4',media.subarray(0,initEnd)], [base+'part.m4s',media.subarray(initEnd)]
  ]);
  const chunks = [];
  const file = {createWritable:async () => ({write:async bytes=>chunks.push(bytes),close:async()=>{},abort:async()=>{}}),
    getFile:async () => new Blob(chunks)};
  const folder = {getDirectoryHandle:async()=>folder,getFileHandle:async name=>name==='video' ? file : {
    createWritable:async()=>({write:async()=>{},close:async()=>{}})}};
  Object.defineProperty(navigator,'storage',{configurable:true,value:{getDirectory:async()=>folder}});
  t.after(()=>{delete navigator.storage;});
  const signal = new AbortController().signal;
  const openPlayer = async () => ({dispose:async()=>{}, fetchResource:async url=>{
    const response = new Response(resources.get(url));
    return Object.defineProperty(response,'url',{value:url});
  }});
  return acquireMedia({run:crypto.randomUUID(),job:{kind:'hls',url:base+'list.m3u8'}},
    {openPlayer,signal,stop:signal,authorize:async()=>{},report:()=>{}});
}

test('a complete HTTP response with only a short fMP4 cannot become a ready HLS archive', async t => {
  await assert.rejects(acquireFragmentedArchive(t,await mp4Fixture('muxed-fragments.mp4'),60),{name:'Mp4MergeError',message:/1:00/});
});

test('a complete HLS video track cannot hide a substantially truncated muxed soundtrack', async t => {
  // FFmpeg fixture with ten seconds of video and about one second of AAC.
  await assert.rejects(acquireFragmentedArchive(t,await mp4Fixture('short-muxed-audio.mp4'),10),{name:'Mp4MergeError',message:/音声/});
});

test('a direct MP4 can have a deliberately short soundtrack', async () => {
  const bytes = await mp4Fixture('short-muxed-audio.mp4');
  await checkMp4FileDuration(new Blob([bytes]),10,new AbortController().signal);
});

for (const scenario of ['direct','HLS archive']) {
  test(scenario+' rejects a final MP4 sample described in the index but missing from the file',async () => {
    const bytes = await mp4Fixture('muxed-fragments.mp4'), last = bytes.lastIndexOf('mdat')-4;
    const options = {hlsArchive:scenario === 'HLS archive'}, signal = new AbortController().signal;
    await checkMp4FileDuration(new Blob([bytes]),1.5,signal,options);
    // The response and the one-byte mdat are both complete, but its sample data is missing.
    const short = new Blob([bytes.subarray(0,last),Buffer.from('000000096d64617400','hex')]);
    await assert.rejects(checkMp4FileDuration(short,1.5,signal,options),/末尾/);
    if (!options.hlsArchive) await assert.rejects(checkMp4FileDuration(short,0,signal),/末尾/);
    const cutAudio = Buffer.from(bytes.subarray(0,-1));
    cutAudio.writeUInt32BE(bytes.readUInt32BE(last)-1,last);
    await assert.rejects(checkMp4FileDuration(new Blob([cutAudio]),1.5,signal,options),/音声の末尾/);
  });
}

test('a direct MP4 of unknown length needs a real audio or video sample', async () => {
  const signal = new AbortController().signal;
  const video = await mp4Fixture('video-fragments.mp4');
  for (const data of [video,await mp4Fixture('audio-fragments.mp4')]) {
    await checkMp4FileDuration(new Blob([data]),0,signal);
  }
  const firstPayload = video.indexOf('mdat')+4;
  for (const data of [video.subarray(0,video.indexOf('moof')-4),video.subarray(0,firstPayload+3),
    '<!doctype html><title>Unavailable</title>']) {
    await assert.rejects(checkMp4FileDuration(new Blob([data]),0,signal),/MP4/);
  }
});

test('HLS duration checks skip large MP4 payloads while reading sample timings', async () => {
  const bytes = await mp4Fixture('video-fragments.mp4');
  const mdat = bytes.indexOf('mdat') - 4, end = mdat + bytes.readUInt32BE(mdat);
  const prefix = Buffer.from(bytes.subarray(0,end)), mib = 1024*1024, padding = 64*mib;
  prefix.writeUInt32BE(bytes.readUInt32BE(mdat)+padding,mdat);
  let requested = 0;
  class MeasuredBlob extends Blob {
    slice(from,to) { const part = super.slice(from,to); requested += part.size; return part; }
  }
  const zeros = new Blob([new Uint8Array(mib)]);
  const file = new MeasuredBlob([prefix,...Array(64).fill(zeros),bytes.subarray(end)]);
  await checkMp4FileDuration(file,.6,new AbortController().signal,{hlsArchive:true});
  assert.ok(requested > 0 && requested < 2*mib, 'the 64 MiB mdat must not be read through again');
});

for (const mode of ['archive','separate renditions','retained intervals']) {
  test(mode + ' cannot replace ten seconds of video with a timestamp on the last frame', async t => {
    // The video has 15 frames covering 0.6 s. Move only its last fragment forward ten seconds.
    const bytes = await mp4Fixture('video-fragments.mp4');
    const at = bytes.lastIndexOf('tfdt') + 8;
    bytes.writeBigUInt64BE(bytes.readBigUInt64BE(at) + 10n*12800n,at);
    const expected = {name:'Mp4MergeError', message:/映像/};
    if (mode === 'archive') {
      await assert.rejects(acquireFragmentedArchive(t,bytes,10.6),expected);
      return;
    }
    const video = new Blob([bytes]), signal = new AbortController().signal;
    const prepared = mode === 'separate renditions'
      ? await preparePair(video,new Blob([await mp4Fixture('audio-fragments.mp4')]),
        {video:{duration:10.6},audio:{duration:.72}},false,signal)
      : await prepareGappedMp4(video,null,{video:{initBytes:771,
        segments:[{start:0,end:10.6,byteStart:771,byteEnd:bytes.length}]}},signal);
    try { await assert.rejects(prepared.writeTo({write(){}},signal,()=>{}),expected); }
    finally { prepared.dispose(); }
  });
}

test('ready media goes to the file writer in bounded file-backed slices, with progress and cancellation',async t => {
  const bytes = new Uint8Array(17*1024*1024+53);
  for (let n=0;n<bytes.length;n+=12991) bytes[n]=(n%251)+1;
  const file = new Blob([bytes]);
  const metadata = new Blob([JSON.stringify({kind:'file',bytes:file.size})]);
  const folder = {getDirectoryHandle:async()=>folder,getFileHandle:async name=>({getFile:async()=>name==='video'?file:metadata})};
  Object.defineProperty(navigator,'storage',{configurable:true,value:{getDirectory:async()=>folder}});
  t.after(()=>{delete navigator.storage;});
  const run = '01234567-89ab-cdef-0123-456789abcdef';
  const chunks=[],progress=[];
  await exportMedia(run,'mp4',{write:chunk=>chunks.push(chunk)},new AbortController().signal,p=>progress.push(p));
  assert.equal(chunks.length,5,'17 MiB should be written in four 4 MiB blocks and one tail');
  assert.ok(chunks.every(chunk=>chunk instanceof Blob && chunk.size<=4*1024*1024));
  assert.deepEqual(new Uint8Array(await new Blob(chunks).arrayBuffer()),bytes);
  assert.equal(progress.at(-1),1); assert.ok(progress.every((p,i)=>i===0 || progress[i-1]<p));
  const controller=new AbortController(); let calls=0;
  await assert.rejects(exportMedia(run,'mp4',{write(){calls++;controller.abort();}},controller.signal,()=>{}),{name:'AbortError'});
  assert.equal(calls,1);
});

test('a large muxed segment waits for each write and reuses only its own byte range', async () => {
  const block = 4 * 1024 * 1024;
  const source = new Uint8Array(block + 137).subarray(11, block + 113);
  const chunks = [];
  let finishFirst;
  const held = new Promise(resolve => { finishFirst = resolve; });
  const copying = writeMediaBlocks(source, {write(chunk) {
    chunks.push(chunk);
    if (chunks.length === 1) return held;
  }}, new AbortController().signal);
  await Promise.resolve();
  assert.equal(chunks.length, 1, 'a slow destination must hold back the next block');
  finishFirst();
  await copying;
  assert.deepEqual(chunks.map(c => [c.byteOffset, c.byteLength]), [[11,block],[11 + block,102]]);
  assert.ok(chunks.every(c => c.buffer === source.buffer));
});

test('a direct file checks both origins through its acquisition context before reading media', async t => {
  const source = 'https://source.example/clip.mp4', final = 'https://cdn.example/clip.mp4';
  const events = [];
  const writer = {abort:async () => events.push('abort'), write:assert.fail, close:assert.fail};
  const folder = {getDirectoryHandle:async () => folder,getFileHandle:async () => ({createWritable:async () => writer})};
  Object.defineProperty(navigator,'storage',{configurable:true,value:{getDirectory:async () => folder}});
  t.after(() => {delete navigator.storage;});
  t.mock.method(globalThis,'fetch',async (url,options) => {
    assert.equal(url,source); assert.equal(options.credentials,'omit'); assert.equal(options.referrerPolicy,'no-referrer');
    events.push('fetch');
    return {ok:true,url:final,body:{cancel:async () => events.push('cancel'), getReader:assert.fail}};
  });
  for (const denied of [source,final]) {
    events.length = 0;
    const authorize = async ([url]) => {
      events.push(url);
      if (url === denied) throw new Error('permission required');
    };
    const page = {run:crypto.randomUUID(),job:{kind:'file',url:source}};
    await assert.rejects(acquireMedia(page,{signal:new AbortController().signal,authorize,report:assert.fail}),/permission required/);
    assert.deepEqual(events,denied === source ? [source,'abort'] : [source,'fetch',final,'cancel','abort']);
  }
});
