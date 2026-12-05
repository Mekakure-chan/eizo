import { ADTS, BlobSource, EncodedPacket, Input } from './vendor/mediabunny-1.66.2.mjs';
import { Mp4MergeError } from './mp4-merge-compat.mjs';
import { packedAudioReader } from './hls-packets.mjs?v=2';
import { adtsFormat } from './ts-audio-hint.mjs';
import { silentAacData } from './aac-silence.mjs';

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

// A container can stretch a packet's duration to the next timestamp, but an
// ordinary AAC-LC frame still decodes to 1024 samples. Only use that clock for
// known 1024-sample layouts, including FFmpeg's explicit "SBR absent" suffix.
function aacLayout(audio) {
  const {codec,sampleRate,description} = audio.decoderConfig;
  if (codec !== 'mp4a.40.2' || !Number.isFinite(sampleRate) || sampleRate <= 0) return null;
  if (description) {
    const asc = new Uint8Array(description.buffer ?? description,description.byteOffset ?? 0,description.byteLength);
    const simple = asc.length === 2 || (asc.length === 5 && asc[2] === 0x56 && asc[3] === 0xe5 && asc[4] === 0);
    const index = ((asc[0] & 7) << 1) | (asc[1] >> 7);
    const rates = [96000,88200,64000,48000,44100,32000,24000,22050,16000,12000,11025,8000,7350];
    if (!simple || (asc[0] >> 3) !== 2 || (asc[1] & 7) || rates[index] !== sampleRate) return null;
    return (asc[1] >> 3) & 15;
  }
  const header = audio.first.data;
  if (adtsFormat(header) === undefined || (header[2] >> 6) !== 1 || (header[6] & 3)) return null;
  return ((header[2] & 1) << 2) | (header[3] >> 6);
}

export function aacFrameDuration(audio) {
  return aacLayout(audio) === null ? 0 : 1024/audio.decoderConfig.sampleRate;
}

export function silentAac(audio) {
  const {description,numberOfChannels,sampleRate} = audio.decoderConfig;
  const layout = aacLayout(audio);
  const raw = layout === numberOfChannels && silentAacData(layout);
  if (!raw) {
    throw new Mp4MergeError('途中の無音区間に続く音声を、この形式では同じ時刻に保存できません。');
  }
  const duration = 1024/sampleRate;
  if (description) return new EncodedPacket(raw,'key',0,duration);
  const header = audio.first.data;
  const size = 7 + raw.length;
  const bytes = new Uint8Array([255,241,header[2] & 0xfc,(layout & 3) << 6,size >> 3,((size & 7) << 5) | 31,252,...raw]);
  return new EncodedPacket(bytes,'key',0,duration);
}

// Compressed AAC always decodes to whole sample frames. Count silence against
// the common playback clock, so rounding a fraction of a frame at every segment
// cannot accumulate in players that render consecutive PCM samples.
export async function* fillPackedSilence(audio, packets, signal, expectedSpan) {
  const step = aacFrameDuration(audio) || (audio.format === ADTS ? audio.first.duration : 0);
  if (!step) { yield* packets; return; }
  const tolerance = Math.max(2, Math.min(10,expectedSpan*.01));
  let first, previousEnd, frames = 0, silence;
  for await (const packet of packets) {
    signal.throwIfAborted();
    first ??= packet.timestamp;
    previousEnd ??= packet.timestamp;
    const gap = packet.timestamp - previousEnd;
    const balance = packet.timestamp-first-frames*step;
    const missing = Math.floor((balance + tick)/step + .5);
    // An inserted frame cannot be taken back. A small timestamp correction
    // can leave it less than one decoded frame early or late.
    if (balance < -step-tick || gap < -step-tick ||
        (gap > tolerance && packet.timestamp-first > expectedSpan+tolerance)) throw clockError();
    if (missing > 0 && gap > tick) {
      silence ??= silentAac(audio);
      for (let n=0;n<missing;n++) {
        signal.throwIfAborted();
        yield silence.clone({timestamp:previousEnd+gap*n/missing});
      }
      frames += missing;
    }
    yield packet;
    previousEnd = packet.timestamp+step;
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

// Check even frames the demuxer skips on a format change. Their absence must
// never be mistaken for silence in a saved movie.
export async function scanPackedAudio(file, signal, onTag) {
  let format;
  const scanner = packedAudioReader(onTag,header => {
    const current = adtsFormat(header);
    format ??= current;
    if (current !== format || (header[6] & 3)) {
      throw new Mp4MergeError('途中で音声の形式が変わったか、音声フレームの長さを確認できません。');
    }
  });
  const reader = file.stream().getReader();
  try {
    for (;;) {
      signal.throwIfAborted();
      const {value,done}=await reader.read();
      if (done) break;
      scanner.push(value);
    }
    return scanner.finish();
  } catch (error) {
    signal.throwIfAborted();
    if (error?.invalidMedia) throw new Mp4MergeError('保存元の音声区間の形式または長さが不正です。',{cause:error});
    throw error;
  } finally { await reader.cancel().catch(()=>{}); reader.releaseLock(); }
}

// Old saved queues also contain all the original ID3 tags in their local AAC
// file. Read their positions without copying media or requiring network access.
export async function applyPackedClock(file, audio, expectedSpan, signal) {
  const tags = [];
  const frames = await scanPackedAudio(file,signal,(at,end,frame) => {
    if (tags.at(-1)?.frame === frame) tags.at(-1).end = end;
    else tags.push({at,end,frame});
  });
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
  function remember(packet) {
    if (!packet) return null;
    const result=corrected(packet);
    starts.set(result,packet);
    return result;
  }
  audio.sink = {
    async getPacket(time) {
      const i=preceding(anchors,time,'time'), next=anchors[i+1];
      const local=next ? Math.min(time-anchors[i].shift,next.local-step) : time-anchors[i].shift;
      return remember(await original.getPacket(local));
    },
    async getNextPacket(packet) {
      return remember(await original.getNextPacket(starts.get(packet) || packet));
    },
    async *packets(start,end,options) {
      for await (const p of original.packets(starts.get(start) || start,end,options)) yield corrected(p);
    }
  };
}
