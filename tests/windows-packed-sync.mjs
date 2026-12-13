import assert from 'node:assert/strict';
import path from 'node:path';
import { openAsBlob } from 'node:fs';
import { readFile,writeFile } from 'node:fs/promises';
import { preparePair } from '../extension/paired-mp4.mjs';
import { prepareGappedMp4 } from '../extension/gapped-mp4.mjs';
import { timestampTag } from './packed-audio-fixture.mjs';
import { shiftTimestamps } from './ts-changes.mjs';

// Measure visible flashes and audible pulses after decoding. A PCM renderer
// that consumes 1024 samples per AAC frame must also stay in sync for an hour.
export async function verifyPackedPulses(ffmpeg,scratch,writeJoin,writeTs) {
  const blocks=372, seconds=blocks*10, video='flash-source.mp4', sound='pulse-source.aac';
  await ffmpeg('-f','lavfi','-i','color=c=black:size=32x32:rate=4','-t',String(seconds),
    '-vf',"drawbox=x=0:y=0:w=iw:h=ih:c=white:t=fill:enable='between(mod(t,10),0.5,0.74)'",
    '-c:v','libx264','-preset','ultrafast','-threads:v','1','-g','16','-bf','0',video);
  await ffmpeg('-f','lavfi','-i',"aevalsrc='if(between(t,0.48,0.60),0.65*sin(2*PI*880*t),0)':s=48000",
    '-t','10','-c:a','aac','-b:a','32k','-f','adts',sound);
  const encoded=await readFile(path.join(scratch,sound));
  let offset=0;
  for (let i=0;i<468;i++) {
    assert.equal(encoded[offset],255);
    offset+=((encoded[offset+3]&3)<<11) | (encoded[offset+4]<<3) | (encoded[offset+5]>>5);
  }
  const block=encoded.subarray(0,offset); // 9.984 s of real audio in each 10 s segment.
  await writeFile(path.join(scratch,'pulse-block.aac'),block);
  await ffmpeg('-f','aac','-i','pulse-block.aac','-c:a','copy','-muxdelay','0','-f','mpegts','pulse-block.ts');
  const ts=await readFile(path.join(scratch,'pulse-block.ts')), packed=[], transport=[];
  for (let i=0;i<blocks;i++) {
    packed.push(timestampTag(i*900000),block);
    transport.push(shiftTimestamps(ts,i*900000));
  }
  await writeFile(path.join(scratch,'pulse-clock.ts'),Buffer.concat(transport));
  await ffmpeg('-copyts','-i','pulse-clock.ts','-map','0:a','-c:a','copy','-bsf:a','aac_adtstoasc',
    '-movflags','+delay_moov+default_base_moof','-frag_duration','1000000','pulse-clock.m4a');
  const pulseFilter='asetpts=N/SR/TB,silencedetect=noise=-30dB:d=0.2,ametadata=print:key=lavfi.silence_end';
  const pulseTimes=log=>[...log.matchAll(/lavfi\.silence_end=([\d.]+)/g)].map(m=>Number(m[1]));
  async function pulses(file) {
    const {stderr}=await ffmpeg('-v','info','-nostats','-i',file,'-map','0:a:0','-af',pulseFilter,'-f','null','-');
    // Only a decoded non-silent frame has this metadata. The final EOF
    // silencedetect log also reports a silence_end when no pulse followed.
    return pulseTimes(stderr);
  }
  const [reference]=await pulses(sound);
  assert.ok(reference>.45 && reference<.55,'reference pulse');
  const results=[];
  for (const [name,file] of [['packed',new Blob(packed)],['ts',await openAsBlob(path.join(scratch,'pulse-clock.ts'))],
    ['fmp4',await openAsBlob(path.join(scratch,'pulse-clock.m4a'))]]) {
    const result='flash-pulse-'+name+'.mp4', signal=new AbortController().signal;
    const prepared=await preparePair(await openAsBlob(path.join(scratch,video)),file,
      {video:{duration:seconds,programTime:0},audio:{duration:seconds,programTime:0}},false,signal);
    await writeJoin(result,prepared);
    await verifyMovie(result);
    results.push(result);
  }
  await ffmpeg('-i',video,'-i','pulse-block.ts','-t','10','-map','0:v:0','-map','1:a:0',
    '-c','copy','-muxdelay','0','-f','mpegts','pulse-with-video.ts');
  const muxed=await readFile(path.join(scratch,'pulse-with-video.ts')), parts=[], ends=[];
  for (let i=0;i<blocks;i++) {
    parts.push(shiftTimestamps(muxed,i*900000));
    ends.push((i+1)*muxed.length);
  }
  const combined='flash-pulse-combined.mp4';
  await writeTs(combined,new Blob(parts),ends,seconds,10);
  await verifyMovie(combined);
  // Alternate A/V with explicitly video-only parts. Check the decoded PCM
  // clock across repeated returns, including the first pulse after an hour.
  await ffmpeg('-i',video,'-t','10','-an','-c:v','copy','-muxdelay','0','-f','mpegts','flash-only.ts');
  const silent=await readFile(path.join(scratch,'flash-only.ts'));
  const audible=i=>i%2===0 || i===blocks-1;
  const alternating=parts.map((part,i)=>audible(i) ? part : shiftTimestamps(silent,i*900000));
  const interludes='flash-pulse-interludes.mp4';
  let size=0;
  await writeTs(interludes,new Blob(alternating),alternating.map(p=>size+=p.length),seconds,10);
  await verifyMovie(interludes,audible);
  // Omit one full segment in the middle. Both adjacent pulses must keep
  // their positions, and small gaps in the retained segments still add up.
  const cutAt=Math.floor(blocks/2), kept=[], segments=[];
  let byteEnd=0;
  for (let i=0;i<=blocks;i++) {
    const byteStart=byteEnd;
    if (i!==cutAt) {
      kept.push(shiftTimestamps(muxed,i*900000));
      byteEnd+=muxed.length;
    }
    segments.push({start:10*i,end:10*(i+1),byteStart,byteEnd});
  }
  const cut='flash-pulse-cut.mp4';
  await writeJoin(cut,await prepareGappedMp4(new Blob(kept),null,{video:{segments}},new AbortController().signal));
  await verifyMovie(cut);
  return [...results,combined,interludes,cut];

  async function verifyMovie(result,hasPulse=()=>true) {
    const audio=await pulses(result);
    const {stderr}=await ffmpeg('-v','info','-nostats','-i',result,'-map','0:v:0','-vf','blackdetect=d=0.1','-f','null','-');
    const flashes=[...stderr.matchAll(/black_end:([\d.]+)/g)].map(m=>Number(m[1])).filter(t=>t<seconds-1);
    assert.equal(flashes.length,blocks,'decoded flashes');
    flashes.forEach((t,i)=>assert.equal(t,10*i+.5,'picture cue '+i));
    const cues=flashes.filter((_,i)=>hasPulse(i));
    assert.equal(audio.length,cues.length,'decoded pulses');
    const errors=audio.map((time,i)=>(time-cues[i])-(reference-.5));
    const worst=Math.max(...errors.map(Math.abs));
    console.log(result,'decoded 62-minute flash/pulse sync:',cues.length,'cues, largest error',(1000*worst).toFixed(3),'ms, final error',(1000*errors.at(-1)).toFixed(3),'ms');
    assert.ok(worst<.011,'decoded audio drift '+(1000*worst).toFixed(3)+' ms');
    for (const start of [600,3600,3710]) {
      const {stderr}=await ffmpeg('-v','info','-nostats','-ss',String(start),'-i',result,'-t','2','-vf','blackdetect=d=0.1',
        '-af',pulseFilter,'-f','null','-');
      const flash=Number(/black_end:([\d.]+)/.exec(stderr)?.[1]), sounds=pulseTimes(stderr);
      assert.equal(flash,.5,'first flash after seek to '+start);
      assert.equal(sounds.length,1,'one pulse after seek to '+start);
      assert.ok(Math.abs((sounds[0]-flash)-(reference-.5))<.011,'pulse after seek to '+start);
    }
  }
}
