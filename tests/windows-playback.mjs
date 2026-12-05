import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {openAsBlob} from 'node:fs';
import {open,readFile,stat} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {runInNewContext} from 'node:vm';
import {exportTsAsMp4} from '../extension/mp4.mjs';
import {preparePair} from '../extension/paired-mp4.mjs';
import {prepareGappedMp4} from '../extension/gapped-mp4.mjs';
import {verifyPackedPulses} from './windows-packed-sync.mjs';

// Invoked by windows-media.ps1 in its own empty temporary directory.
const [toolsDirectory, scratch, lavDirectory] = process.argv.slice(2);
const execute = promisify(execFile);
const ffmpeg = (...args) => execute(path.join(toolsDirectory,'ffmpeg.exe'),['-nostdin','-v','error',...args],
  {cwd:scratch,windowsHide:true,maxBuffer:16*1024*1024});
const ffprobe = (...args) => execute(path.join(toolsDirectory,'ffprobe.exe'),args,
  {cwd:scratch,windowsHide:true,maxBuffer:16*1024*1024});
const vendor = await readFile(new URL('../extension/vendor/mux-mp4.js',import.meta.url),'utf8');
globalThis.muxjs = runInNewContext(vendor+'\nglobalThis.muxjs;', {window:{},Uint8Array,DataView,ArrayBuffer});

async function makeMovie(name,seconds,rate,gop) {
  // B pictures, a held frame at varying positions, 44.1 kHz audio, cuts inside GOPs.
  await ffmpeg('-f','lavfi','-i','testsrc2=size=64x48:rate='+rate,'-f','lavfi','-i','sine=frequency=723:sample_rate=44100',
    '-t',String(seconds),'-vf','select=not(eq(mod(n\\,7)\\,3))','-fps_mode:v','vfr','-c:v','libx264','-preset','veryfast',
    '-threads:v','2','-g',String(gop),'-keyint_min',String(gop),'-sc_threshold','0','-bf','3','-c:a','aac','-b:a','48k',
    '-f','hls','-hls_time',seconds > 60 ? '5.3' : '2.35','-hls_list_size','0','-hls_flags','split_by_time+single_file',
    '-hls_segment_filename',name+'.ts',name+'.m3u8');
  const reference = name+'-reference.mp4', result = name+'-saved.mp4';
  await ffmpeg('-i',name+'.m3u8','-c','copy','-movflags','+faststart',reference);
  const list = await readFile(path.join(scratch,name+'.m3u8'),'utf8');
  const durations = [...list.matchAll(/^#EXTINF:([\d.]+)/gm)].map(m=>Number(m[1]));
  const ends = [...list.matchAll(/^#EXT-X-BYTERANGE:(\d+)@(\d+)/gm)].map(m=>Number(m[1])+Number(m[2]));
  const input = await openAsBlob(path.join(scratch,name+'.ts'));
  assert.equal(ends.at(-1),input.size);
  assert.equal(durations.length,ends.length);
  await writeTs(result,input,ends,durations.reduce((a,b)=>a+b,0),durations.at(-1));
  return {reference,result};
}

async function writeTs(result,input,ends,duration,lastDuration) {
  const file = await open(path.join(scratch,result),'wx');
  let position = 0;
  try {
    await exportTsAsMp4(input,ends,duration,{
      seek(at) { position=at; },
      async write(bytes) {
        if (bytes.type === 'write') { position=bytes.position; bytes=bytes.data; }
        let at=0;
        while (at<bytes.byteLength) {
          const {bytesWritten} = await file.write(bytes,at,bytes.byteLength-at,position);
          assert.ok(bytesWritten>0);
          position+=bytesWritten; at+=bytesWritten;
        }
      }
    },new AbortController().signal,()=>{},false,lastDuration);
  } finally { await file.close(); }
}

async function timestamps(file,track) {
  const {stdout} = await ffprobe('-v','error','-select_streams',track,'-show_packets','-show_entries','packet=pts_time,dts_time',
    '-of','csv=p=0',file);
  return stdout.trim().split(/\r?\n/).filter(line=>/^-?[\d.]+,-?[\d.]+/.test(line)).map(line=>line.split(',',2).map(Number));
}

async function compareClocks({reference,result}, audioReference = reference) {
  let origin;
  for (const track of ['v:0','a:0']) {
    const source = track === 'v:0' ? reference : audioReference;
    const original = await timestamps(source,track), saved = await timestamps(result,track);
    assert.equal(saved.length,original.length,track+' packet count');
    assert.ok(original.length>1);
    // One origin for both tracks: normalizing each separately would hide A/V drift.
    origin ??= saved[0][0]-original[0][0];
    let worst = 0;
    // A new muxer may choose different decode times for pictures in a reordered GOP.
    // In the separate-track case, compare all presentation times and independently decode all frames.
    const columns = reference === audioReference || track === 'a:0' ? [0,1] : [0];
    for (let i=0;i<original.length;i++) {
      for (const k of columns) worst=Math.max(worst,Math.abs(saved[i][k]-original[i][k]-origin));
    }
    assert.ok(worst <= .001,track+' largest timestamp error: '+worst+' s');
    console.log(track,saved.length,'packets; largest clock difference',(worst*1000).toFixed(3),'ms');
  }
}

async function decodedHash(file,track) {
  const args = ['-i',file,'-map','0:'+track];
  if (track==='v') args.push('-fps_mode','passthrough');
  return (await ffmpeg(...args,'-f','hash','-hash','sha256','-')).stdout.trim();
}

async function decodedFrames(file) {
  const {stdout}=await ffmpeg('-copyts','-i',file,'-map','0:v:0','-fps_mode','passthrough','-enc_time_base','demux',
    '-f','framehash','-hash','sha256','-');
  const [,num,den]=stdout.match(/#tb 0: (\d+)\/(\d+)/);
  return stdout.split(/\r?\n/).filter(line=>/^0,/.test(line)).map(line=>{
    const fields=line.split(',');
    return {time:Number(fields[2])*Number(num)/Number(den),hash:fields.at(-1).trim()};
  });
}

async function audioPackets(file) {
  const {stdout}=await ffprobe('-v','error','-select_streams','a:0','-show_packets','-show_data_hash','md5',
    '-show_entries','packet=pts_time,data_hash','-of','compact=p=0',file);
  return [...stdout.matchAll(/pts_time=([-\d.]+)[^\n]*?data_hash=MD5:([a-f0-9]+)/g)].map(m=>({time:Number(m[1]),hash:m[2]}));
}

// The mono 44.1 kHz sine fixture has no packets containing only digital
// silence. Verify each added packet covers a real gap, then compare every
// original AAC packet with the reference, including both sides of every cut.
function originalAudio(source,saved) {
  const silence='834b2c4507f466b042fb9d9add4f86f2', step=1024/44100, kept=[];
  assert.ok(source.every(p=>p.hash!==silence));
  let padding=0, previousTime=-Infinity;
  for (const packet of saved) {
    assert.ok(packet.time>previousTime,'saved AAC packet order');
    previousTime=packet.time;
    if (packet.hash===silence) {
      assert.ok(kept.length && packet.time>=kept.at(-1).time+step-.001,'silence overlaps source audio');
      padding++;
      continue;
    }
    if (padding) {
      const gap=packet.time-kept.at(-1).time-step;
      assert.ok(gap>0 && Math.abs(gap-padding*step)<step+.001,'silence must agree with the source gap');
      padding=0;
    }
    kept.push(packet);
  }
  assert.equal(padding,0,'no invented audio after the last source sample');
  return kept;
}

function verifyOneCut(source,saved,kind) {
  let before=0;
  while (before<saved.length && source[before].hash===saved[before].hash) before++;
  assert.ok(before>0 && before<saved.length);
  const missing=source.length-saved.length;
  assert.ok(missing>0);
  const shiftBefore=saved[0].time-source[0].time;
  const shiftAfter=saved.at(-1).time-source.at(-1).time;
  for (let i=0;i<saved.length;i++) {
    const original=source[i+(i<before ? 0 : missing)];
    assert.equal(saved[i].hash,original.hash,kind+' content across the cut, sample '+i);
    assert.ok(Math.abs(saved[i].time-original.time-(i<before ? shiftBefore : shiftAfter))<.001,kind+' retained clock');
  }
  return {shiftBefore,shiftAfter};
}

async function verifyCut(reference,result) {
  const image=verifyOneCut(await decodedFrames(reference),await decodedFrames(result),'video');
  const audio=await audioPackets(reference);
  const sound=verifyOneCut(audio,originalAudio(audio,await audioPackets(result)),'audio');
  assert.ok(Math.abs(image.shiftBefore-sound.shiftBefore)<.001 && Math.abs(image.shiftAfter-sound.shiftAfter)<.001,
    'audio and video must lose the same amount of time');
}

async function writeJoin(name, prepared) {
  const file = await open(path.join(scratch,name),'wx');
  try {
    await prepared.writeTo({async write({position,data}) {
      let at=0;
      while (at<data.length) {
        const {bytesWritten} = await file.write(data,at,data.length-at,position+at);
        assert.ok(bytesWritten>0);
        at+=bytesWritten;
      }
    }},new AbortController().signal,()=>{});
  } finally { await file.close(); prepared.dispose(); }
}

async function saveWithGap(name, missing, suffix = 'gap') {
  const list = await readFile(path.join(scratch,name+'.m3u8'),'utf8');
  const lengths = [...list.matchAll(/^#EXTINF:([\d.]+)/gm)].map(m=>Number(m[1]));
  const ranges = [...list.matchAll(/^#EXT-X-BYTERANGE:(\d+)@(\d+)/gm)];
  const skipped = new Set(missing ? missing(ranges.length) : [Math.floor(ranges.length*.45)]);
  const input = await openAsBlob(path.join(scratch,name+'.ts')), slices=[], segments=[];
  let time=0, bytes=0;
  for (const [i,range] of ranges.entries()) {
    const start=time, byteStart=bytes;
    time+=lengths[i];
    if (!skipped.has(i)) {
      const offset=Number(range[2]), length=Number(range[1]);
      slices.push(input.slice(offset,offset+length)); bytes+=length;
    }
    segments.push({start,end:time,byteStart,byteEnd:bytes});
  }
  const prepared=await prepareGappedMp4(new Blob(slices),null,{video:{initBytes:0,segments}});
  const result=name+'-'+suffix+'.mp4';
  await writeJoin(result,prepared);
  return result;
}

// Look up every saved picture or audio packet in the intact reference, in order.
// A missing reference picture can change the decoded pixels even when decoding succeeds.
function retainedRuns(source, saved) {
  const runs = [];
  let next = 0;
  for (const [i,sample] of saved.entries()) {
    let at = next;
    while (at < source.length && source[at].hash !== sample.hash) at++;
    assert.ok(at < source.length,'saved sample '+i+' is absent from the original');
    const shift = sample.time - source[at].time;
    if (!runs.length || at !== next) runs.push({first:at,shift});
    const run = runs.at(-1);
    assert.ok(Math.abs(shift-run.shift) < .001,'timestamps changed inside an intact run');
    run.last = at;
    next = at+1;
  }
  return runs;
}

async function verifyEdgeCuts(name, reference) {
  const video = await decodedFrames(reference), audio = await audioPackets(reference);
  for (const [label,missing,count,leading,trailing] of [
    ['first',() => [0],1,true,false],
    ['last',n => [n-1],1,false,true],
    ['ends',n => [0,n-1],1,true,true],
    ['consecutive',() => [4,5,6],2,false,false],
    ['separate-gaps',() => [2,7,12],4,false,false],
    ['combined',n => [0,3,8,9,n-1],3,true,true]
  ]) {
    const file = await saveWithGap(name,missing,label);
    const vr = retainedRuns(video,await decodedFrames(file));
    const ar = retainedRuns(audio,originalAudio(audio,await audioPackets(file)));
    assert.equal(vr.length,count,label+' video runs');
    assert.equal(ar.length,count,label+' audio runs');
    for (const [runs,source] of [[vr,video],[ar,audio]]) {
      assert.equal(runs[0].first>0,leading,label+' start');
      assert.equal(runs.at(-1).last<source.length-1,trailing,label+' end');
    }
    for (let i=0;i<count;i++) assert.ok(Math.abs(vr[i].shift-ar[i].shift)<.001,label+' A/V clock');
    console.log(label,'verified every retained picture, AAC packet and A/V clock');
  }
}

async function saveSeparate(name,reference) {
  const video=name+'-video.mp4', audio=name+'-audio.mp4';
  await ffmpeg('-i',reference,'-map','0:v:0','-c','copy','-movflags','+frag_keyframe+empty_moov+default_base_moof',video,
    '-map','0:a:0','-c','copy','-movflags','+frag_keyframe+empty_moov+default_base_moof','-frag_duration','4000000',audio);
  const joined=await preparePair(await openAsBlob(path.join(scratch,video)),await openAsBlob(path.join(scratch,audio)),
    {video:{},audio:{}},false,new AbortController().signal);
  const result=name+'-joined.mp4';
  await writeJoin(result,joined);
  await compareClocks({reference:video,result},audio);
  return result;
}

async function checkColdSeeks(file) {
  const {size} = await stat(path.join(scratch,file));
  for (const seconds of [3600,600,3554,1800,3700]) {
    // A new demuxer per jump also catches indexes which only work after a full first scan.
    const {stdout,stderr} = await ffprobe('-v','debug','-read_intervals',seconds+'%+#600','-show_packets',
      '-show_entries','packet=stream_index,pts_time,flags','-of','json',file);
    const {packets} = JSON.parse(stdout);
    for (const id of [0,1]) {
      const first = packets.find(p=>p.stream_index===id);
      // Indexes start at a real keyframe. One 5.3 s TS plus one 32-picture
      // GOP at 60/7 fps is the maximum expected preroll for this input.
      assert.ok(first && Math.abs(Number(first.pts_time)-seconds)<5.3+32/(60/7)+.2,
        'track '+id+' at '+seconds+' s: '+first?.pts_time);
      if (id===0) assert.match(first.flags,/K/);
    }
    const match = /Statistics:\s*(\d+) bytes read/.exec(stderr);
    assert.ok(match && Number(match[1])<size/8,'cold seek scanned too much of the '+size+' byte movie at '+seconds+' s');
    console.log('cold seek',seconds,'s:',match[1],'bytes read');
  }
  await checkLavSeeks(file);
}

async function checkLavSeeks(file) {
  if (!lavDirectory) return;
  const streams=await ffprobe('-v','error','-show_entries','stream=time_base','-of','json',file);
  const timescales=JSON.parse(streams.stdout).streams.map(stream=>stream.time_base);
  const {stdout}=await execute('python',[fileURLToPath(new URL('./windows-lav-seek.py',import.meta.url)),
    lavDirectory,path.join(scratch,file),...timescales],{windowsHide:true});
  console.log(file,stdout.trim());
}

for (const [name,seconds,rate,gop] of [['vfr-short',38,30,48],['vfr-hour',3720,10,32]]) {
  const movie = await makeMovie(name,seconds,rate,gop);
  await compareClocks(movie);
  for (const track of ['v','a']) {
    assert.equal(await decodedHash(movie.result,track),await decodedHash(movie.reference,track),name+' entire decoded '+track);
  }
  if (seconds>3600) {
    await checkColdSeeks(movie.result);
    const separate=await saveSeparate(name,movie.reference);
    await checkColdSeeks(separate);
    for (const track of ['v','a']) assert.equal(await decodedHash(separate,track),await decodedHash(movie.reference,track));
  }
  const cut=await saveWithGap(name);
  await verifyCut(movie.reference,cut);
  if (seconds>3600) await checkColdSeeks(cut);
  await ffmpeg('-xerror','-i',cut,'-map','0:v:0','-map','0:a:0','-f','null','-');
  if (seconds < 60) await verifyEdgeCuts(name,movie.reference);
  console.log(name,'playback check passed');
}
for (const file of await verifyPackedPulses(ffmpeg,scratch,writeJoin,writeTs)) await checkLavSeeks(file);
