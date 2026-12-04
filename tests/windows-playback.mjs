import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {openAsBlob} from 'node:fs';
import {open,readFile,stat} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {runInNewContext} from 'node:vm';
import {exportTsAsMp4} from '../extension/mp4.mjs';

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
  const file = await open(path.join(scratch,result),'wx');
  let position = 0;
  try {
    await exportTsAsMp4(input,ends,durations.reduce((a,b)=>a+b,0),{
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
    },new AbortController().signal,()=>{},false,durations.at(-1));
  } finally { await file.close(); }
  return {reference,result};
}

async function timestamps(file,track) {
  const {stdout} = await ffprobe('-v','error','-select_streams',track,'-show_packets','-show_entries','packet=pts,dts',
    '-of','csv=p=0',file);
  return stdout.trim().split(/\r?\n/).filter(line=>/^-?\d+,-?\d+/.test(line)).map(line=>line.split(',',2).map(Number));
}

async function compareClocks({reference,result}) {
  let origin;
  for (const [track,scale] of [['v:0',90000],['a:0',44100]]) {
    const original = await timestamps(reference,track), saved = await timestamps(result,track);
    assert.equal(saved.length,original.length,track+' packet count');
    assert.ok(original.length>1);
    // One origin for both tracks: normalizing each separately would hide A/V drift.
    origin ??= (saved[0][0]-original[0][0])/scale;
    let worst = 0;
    for (let i=0;i<original.length;i++) {
      for (const k of [0,1]) worst=Math.max(worst,Math.abs((saved[i][k]-original[i][k])/scale-origin));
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
}

for (const [name,seconds,rate,gop] of [['vfr-short',38,30,48],['vfr-hour',3720,10,32]]) {
  const movie = await makeMovie(name,seconds,rate,gop);
  await compareClocks(movie);
  for (const track of ['v','a']) {
    assert.equal(await decodedHash(movie.result,track),await decodedHash(movie.reference,track),name+' entire decoded '+track);
  }
  if (seconds>3600) {
    await checkColdSeeks(movie.result);
    if (lavDirectory) {
      const {stdout} = await execute('python',[fileURLToPath(new URL('./windows-lav-seek.py',import.meta.url)),
        lavDirectory,path.join(scratch,movie.result)],{windowsHide:true});
      console.log(stdout.trim());
    }
  }
  console.log(name,'playback check passed');
}
