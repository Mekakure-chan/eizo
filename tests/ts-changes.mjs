import {readFile} from 'node:fs/promises';

// Shift only the 90 kHz PTS/DTS in PES headers, preserving the original samples.
export function shiftTimestamps(bytes, delta, audioDelta = delta) {
  const block = new Uint8Array(bytes);
  for (let at=0; at<block.length; at+=188) {
    if (!(block[at+1] & 64) || !(block[at+3] & 16)) continue;
    const pes = at + 4 + ((block[at+3] & 32) ? block[at+4]+1 : 0);
    if (block[pes] || block[pes+1] || block[pes+2] !== 1 || !(block[pes+7] & 128)) continue;
    const stamps = (block[pes+7] & 64) ? 2 : 1;
    for (let j=0; j<stamps; j++) {
      const p = pes + 9 + 5*j;
      const time = (block[p] & 14)*2**29 + block[p+1]*2**22 + (block[p+2] >> 1)*2**15 +
        block[p+3]*128 + (block[p+4] >> 1) + ((block[pes+3] & 0xe0) === 0xc0 ? audioDelta : delta);
      block[p] = (block[p]&0xf1) | ((Math.floor(time/2**30)&7)<<1);
      block[p+1] = Math.floor(time/2**22)&255;
      block[p+2] = ((Math.floor(time/2**15)&127)<<1)|1;
      block[p+3] = Math.floor(time/128)&255;
      block[p+4] = ((time&127)<<1)|1;
    }
  }
  return block;
}

const fixture = name => readFile(new URL('./fixtures/' + name,import.meta.url));
const [both,blue,silent,stereo] = await Promise.all(['three-segments.ts','blue-64x48.ts','video-only.ts','stereo-tones-44100.ts'].map(fixture));
const first = both.subarray(0,2632);
export const changedArchives = {
  tschange: [first,first,first,first,first,blue,first].map((bytes,i) => ({duration:.5, data:shiftTimestamps(bytes,i*45000)})),
  tsrate: [first,first,first,first,first,stereo,first].map((bytes,i) => ({duration:.5, data:shiftTimestamps(bytes,i*45000)})),
  tslateaudio: [...Array(5).fill(silent),both].map((bytes,i) => ({duration:1.5, data:shiftTimestamps(bytes,i*135000)})),
  tslaterate: [...Array(5).fill(silent),both,stereo].map((bytes,i) => ({duration:i===6?.5:1.5, data:shiftTimestamps(bytes,i*135000)}))
};
