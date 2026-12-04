import assert from 'node:assert/strict';
import path from 'node:path';
import { openAsBlob } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { preparePair } from '../extension/paired-mp4.mjs';
import { timestampTag } from './packed-audio-fixture.mjs';

// Measure visible flashes and audible pulses after decoding. A PCM renderer
// that consumes 1024 samples per AAC frame must also stay in sync for an hour.
export async function verifyPackedPulses(ffmpeg,scratch,writeJoin) {
  const blocks=372, seconds=blocks*10, video='flash-source.mp4', sound='pulse-source.aac', result='flash-pulse.mp4';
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
  const parts=[];
  for (let i=0;i<blocks;i++) parts.push(timestampTag(i*900000),block);
  const signal=new AbortController().signal;
  const prepared=await preparePair(await openAsBlob(path.join(scratch,video)),new Blob(parts),
    {video:{duration:seconds},audio:{duration:seconds}},false,signal);
  await writeJoin(result,prepared);
  const pulseFilter='asetpts=N/SR/TB,silencedetect=noise=-30dB:d=0.2,ametadata=print:key=lavfi.silence_end';
  const pulseTimes=log=>[...log.matchAll(/lavfi\.silence_end=([\d.]+)/g)].map(m=>Number(m[1]));
  async function pulses(file) {
    const {stderr}=await ffmpeg('-v','info','-nostats','-i',file,'-map','0:a:0','-af',pulseFilter,'-f','null','-');
    // Only a decoded non-silent frame has this metadata. The final EOF
    // silencedetect log also reports a silence_end when no pulse followed.
    return pulseTimes(stderr);
  }
  const [reference]=await pulses(sound), audio=await pulses(result);
  assert.ok(reference>.45 && reference<.55,'reference pulse');
  const {stderr}=await ffmpeg('-v','info','-nostats','-i',result,'-map','0:v:0','-vf','blackdetect=d=0.1','-f','null','-');
  const flashes=[...stderr.matchAll(/black_end:([\d.]+)/g)].map(m=>Number(m[1])).filter(t=>t<seconds-1);
  assert.equal(flashes.length,blocks,'decoded flashes');
  assert.equal(audio.length,blocks,'decoded pulses');
  const errors=audio.map((time,i)=>{
    assert.equal(flashes[i],10*i+.5,'picture cue '+i);
    return (time-flashes[i])-(reference-.5);
  });
  const worst=Math.max(...errors.map(Math.abs));
  console.log('Decoded 62-minute flash/pulse sync:',blocks,'cues, largest error',(1000*worst).toFixed(3),'ms, final error',(1000*errors.at(-1)).toFixed(3),'ms');
  assert.ok(worst<.011,'decoded audio drift '+(1000*worst).toFixed(3)+' ms');
  for (const start of [600,3600,3710]) {
    const {stderr}=await ffmpeg('-v','info','-nostats','-ss',String(start),'-i',result,'-t','2','-vf','blackdetect=d=0.1',
      '-af',pulseFilter,'-f','null','-');
    const flash=Number(/black_end:([\d.]+)/.exec(stderr)?.[1]), sounds=pulseTimes(stderr);
    assert.equal(flash,.5,'first flash after seek to '+start);
    assert.equal(sounds.length,1,'one pulse after seek to '+start);
    assert.ok(Math.abs((sounds[0]-flash)-(reference-.5))<.011,'pulse after seek to '+start);
  }
  return result;
}
