import { ADTS, BlobSource, EncodedPacket, Input } from './vendor/mediabunny-1.66.2.mjs';
import { Mp4MergeError } from './mp4-merge-compat.mjs';
import { packedAudioReader } from './hls-packets.mjs';
import { adtsFormat } from './ts-audio-hint.mjs';

export const wrapPeriod = 2 ** 33 / 90000;
const tick = 1/90000;
export function checkPackedStart(time, previousEnd, step, last) {
  if (time < previousEnd-step/2-tick || time > last+2) throw clockError();
}

function clockError() {
  return new Mp4MergeError('音声区間の再生時刻が重なるか大きく飛んでいるため、映像と同期できません。');
}

export async function packedStart(input) {
  const value = (await input.getMetadataTags()).raw?.PRIV;
  const owner = 'com.apple.streaming.transportStreamTimestamp';
  for (const frame of Array.isArray(value) ? value : [value]) {
    if (!(frame instanceof Uint8Array) || frame.length !== owner.length + 9 || frame[owner.length] !== 0) continue;
    if (new TextDecoder().decode(frame.subarray(0, owner.length)) !== owner) continue;
    const ticks = new DataView(frame.buffer, frame.byteOffset + owner.length + 1, 8).getBigUint64(0);
    if (ticks < 2n ** 33n) return Number(ticks) / 90000;
  }
  return null;
}

export function unwrapNear(timestamp, expected) {
  return timestamp + Math.round((expected-timestamp)/wrapPeriod)*wrapPeriod;
}

export function silentAac(audio) {
  const {codec,sampleRate,numberOfChannels} = audio.decoderConfig;
  const header = audio.first.data;
  const layout = ((header[2] & 1) << 2) | (header[3] >> 6);
  if (codec !== 'mp4a.40.2' || adtsFormat(header) === undefined || (header[2] >> 6) !== 1 ||
      (header[6] & 3) !== 0 || layout !== numberOfChannels || (layout !== 1 && layout !== 2) ||
      !Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Mp4MergeError('途中の無音区間に続く音声を、この形式では同じ時刻に保存できません。');
  }
  // A 1024-sample AAC-LC frame of digital silence with no coded spectral data.
  const raw = layout === 1 ? [0,0,32,7] : [33,16,0,0,0,28];
  const size = 7 + raw.length;
  const bytes = new Uint8Array([255,241,header[2] & 0xfc,(layout & 3) << 6,size >> 3,((size & 7) << 5) | 31,252,...raw]);
  return new EncodedPacket(bytes,'key',0,1024/sampleRate);
}

// Compressed AAC always decodes to whole sample frames. Count silence against
// the common playback clock, so rounding a fraction of a frame at every segment
// cannot accumulate in players that render consecutive PCM samples.
export async function* fillPackedSilence(audio, packets, signal) {
  const step = audio.first.duration;
  let first, previousEnd, frames = 0, silence;
  for await (const packet of packets) {
    signal.throwIfAborted();
    first ??= packet.timestamp;
    previousEnd ??= packet.timestamp;
    const gap = packet.timestamp - previousEnd;
    const missing = Math.floor((packet.timestamp-first)/step - frames + .5 + tick/step);
    if (missing < 0 || gap < -step-tick) throw clockError();
    if (missing > 0 && gap > tick) {
      silence ??= silentAac(audio);
      for (let n=0;n<missing;n++) {
        signal.throwIfAborted();
        yield silence.clone({timestamp:previousEnd+gap*n/missing});
      }
      frames += missing;
    }
    yield packet;
    previousEnd = packet.timestamp+packet.duration;
    frames++;
  }
}

function preceding(anchors,value,key) {
  let low=0, high=anchors.length-1;
  while (low<high) {
    const mid=Math.ceil((low+high)/2);
    if (anchors[mid][key] <= value) low=mid;
    else high=mid-1;
  }
  return low;
}

// Old saved queues also contain all the original ID3 tags in their local AAC
// file. Read their positions without copying media or requiring network access.
export async function applyPackedClock(file, audio, expectedSpan, signal) {
  const tags = [];
  const scanner = packedAudioReader((at,end,frame) => {
    if (tags.at(-1)?.frame === frame) tags.at(-1).end = end;
    else tags.push({at,end,frame});
  });
  const reader = file.stream().getReader();
  let frames;
  try {
    for (;;) {
      signal.throwIfAborted();
      const {value,done}=await reader.read();
      if (done) break;
      scanner.push(value);
    }
    frames = scanner.finish();
  } finally { await reader.cancel().catch(()=>{}); reader.releaseLock(); }
  const step = audio.first.duration;
  // A decoder that stopped at a format change must not turn its readable prefix
  // into a shorter, apparently successful movie.
  if (Math.abs(audio.end-audio.first.timestamp-frames*step)>step/2) {
    throw new Mp4MergeError('途中で音声の形式または長さが変わり、全区間の再生時刻を確認できません。');
  }
  const anchors = [{frame:0,local:audio.first.timestamp,time:audio.first.timestamp,shift:0}];
  let reference;
  for (const [i,tag] of tags.entries()) {
    signal.throwIfAborted();
    if (tag.frame === frames) break;
    // Reading ID3 metadata only needs the initial tags and up to two ADTS
    // frames for format detection. The frame length is a 13-bit field.
    const end = Math.min(tags[i+1]?.at ?? file.size,tag.end+2*8191);
    const part = new Input({formats:[ADTS],source:new BlobSource(file.slice(tag.at,end))});
    let stamp;
    try { stamp=await packedStart(part); } finally { part.dispose(); }
    if (stamp === null) continue;
    const local = audio.first.timestamp+tag.frame*step;
    reference ??= stamp-local;
    const last = anchors.at(-1);
    const time = unwrapNear(stamp,reference+local+last.shift)-reference;
    const shift = time-local;
    if (Math.abs(shift-last.shift) <= tick+1e-8) continue;
    checkPackedStart(time,local+last.shift,step,expectedSpan+audio.first.timestamp);
    anchors.push({frame:tag.frame,local,time,shift});
  }
  if (anchors.length === 1) return;
  const original = audio.sink, starts = new WeakMap();
  function corrected(packet) {
    const {shift} = anchors[preceding(anchors,packet.sequenceNumber,'frame')];
    return shift ? packet.clone({timestamp:packet.timestamp+shift}) : packet;
  }
  audio.end += anchors.at(-1).shift;
  audio.packedClock = true;
  audio.sink = {
    async getPacket(time) {
      const i=preceding(anchors,time,'time'), next=anchors[i+1];
      const local=next ? Math.min(time-anchors[i].shift,next.local-step) : time-anchors[i].shift;
      const p=await original.getPacket(local);
      if (!p) return null;
      const result=corrected(p); starts.set(result,p); return result;
    },
    async *packets(start,end,options) {
      for await (const p of original.packets(starts.get(start) || start,end,options)) yield corrected(p);
    }
  };
}
