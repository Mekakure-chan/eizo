import {Mp4MergeError} from './mp4-merge-error.mjs';

const view = bytes => new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
const badFragment = () => new Mp4MergeError('MP4の映像・音声の区間索引を作成できませんでした。');
const syncSample = flags => (flags & 0x03010000) === 0x02000000;

function readTrack(traf, payload, tracks, find) {
  const [tfhd] = find(traf,['tfhd']), [time] = find(traf,['tfdt']), [run] = find(traf,['trun']);
  const track = tfhd && tracks.find(t => t.outputId === view(tfhd).getUint32(4));
  if (!track || time?.[0] !== 1 || !run || run.length < 12) throw badFragment();
  const table = view(run), video = track.type === 'video', stride = video ? 16 : 8;
  const count = table.getUint32(4), flags = table.getUint32(0);
  // mux.js supplies durations and sizes on both tracks, plus H.264 flags and composition offsets.
  if (!count || (flags & 0xffffff) !== (video ? 0xf01 : 0x301) || run.length !== 12+count*stride) throw badFragment();
  const base = Number(view(time).getBigUint64(4));
  return {track,tfhd,run,table,video,stride,count,flags,base,payload};
}

// End a non-keyframe prefix at the first independently decodable picture.
// Audio is split on the same decode clock, accounting for a late track's edit.
function splitAt(source, threshold, delay) {
  let dts = source.base, i = 0;
  for (; i<source.count; i++) {
    const at = 12+i*source.stride;
    if (source.video ? syncSample(source.table.getUint32(at+8)) : dts >= threshold-delay) break;
    dts += source.table.getUint32(at);
  }
  return {count:i,dts};
}

function sliceTrack(source, cut) {
  const {table,run,video,stride,count,payload,flags} = source;
  let dts = source.base, byte = 0;
  const ranges = [];
  for (const [from,to] of [[0,cut],[cut,count]]) {
    if (from === to) { ranges.push(null); continue; }
    const base = dts, begin = byte;
    let start = Infinity, end = -Infinity, firstKey;
    for (let i=from; i<to; i++) {
      const at = 12+i*stride, duration = table.getUint32(at);
      const pts = dts+(video ? (run[0] ? table.getInt32(at+12) : table.getUint32(at+12)) : 0);
      if (i === from && (!video || syncSample(table.getUint32(at+8)))) firstKey = pts;
      start = Math.min(start,pts); end = Math.max(end,pts+duration);
      dts += duration; byte += table.getUint32(at+4);
    }
    const rows = run.subarray(12+from*stride,12+to*stride);
    ranges.push({id:source.track.outputId,tfhd:source.tfhd,flags,base,decodeEnd:dts,count:to-from,rows,stride,
      payload:payload.subarray(begin,byte),whole:from===0 && to===count,time:{start,end,sap:firstKey === start ? 0x90000000 : 0}});
  }
  if (byte !== payload.length) throw badFragment();
  return ranges;
}

function boxHeader(data, at, size, type) {
  data.setUint32(at,size); data.setUint32(at+4,type);
}

// One moof describes both tracks. Only its small sample tables are copied.
// Each mdat payload remains a view and is written to storage once.
function multiplex(groups, sequence, accessible) {
  let headerSize = 24;
  for (const list of groups.values()) {
    headerSize += 56+list[0].tfhd.length+list.reduce((n,p) => n+p.rows.length,0);
  }
  // Include the first mdat's header in the same write as the moof.
  const head = new Uint8Array(headerSize+8), data = view(head);
  boxHeader(data,0,headerSize,0x6d6f6f66); // moof
  boxHeader(data,8,16,0x6d666864); // mfhd
  data.setUint32(20,sequence);
  const pieces = [head], times = new Map();
  let at = 24, size = headerSize;
  for (const list of groups.values()) {
    const p = list[0], count = list.reduce((n,part) => n+part.count,0);
    const rowsLength = count*p.stride;
    boxHeader(data,at,56+p.tfhd.length+rowsLength,0x74726166); at += 8; // traf
    boxHeader(data,at,8+p.tfhd.length,0x74666864); // tfhd
    head.set(p.tfhd,at+8);
    data.setUint32(at+8,data.getUint32(at+8) | 0x020000); // default-base-is-moof
    at += 8+p.tfhd.length;
    boxHeader(data,at,20,0x74666474); head[at+8] = 1; // tfdt
    data.setBigUint64(at+12,BigInt(p.base)); at += 20;
    boxHeader(data,at,20+rowsLength,0x7472756e); // trun
    data.setUint32(at+8,p.flags); data.setUint32(at+12,count);
    if (size+8 > 0x7fffffff) throw badFragment();
    data.setInt32(at+16,size+8); at += 20;
    const time = {...p.time};
    let mediaSize = 8, previous;
    for (const part of list) {
      if (previous && part.base !== previous.decodeEnd) {
        const last = at-p.stride; // Carry the measured next DTS across the joined runs.
        data.setUint32(last,data.getUint32(last)+part.base-previous.decodeEnd);
      }
      head.set(part.rows,at); at += part.rows.length;
      mediaSize += part.payload.length;
      time.end = Math.max(time.end,part.time.end);
      previous = part;
    }
    if (size === headerSize) boxHeader(data,headerSize,mediaSize,0x6d646174);
    else if (list.length === 1 && p.whole) {
      pieces.push(new Uint8Array(p.payload.buffer,p.payload.byteOffset-8,mediaSize));
      times.set(p.id,time); size += mediaSize;
      continue;
    } else {
      const mdat = new Uint8Array(8);
      boxHeader(view(mdat),0,mediaSize,0x6d646174);
      pieces.push(mdat);
    }
    for (const part of list) pieces.push(part.payload);
    size += mediaSize;
    times.set(p.id,time);
  }
  return {pieces,times,size,accessible};
}

export function seekRanges(pieces, tracks, delays, find) {
  const headers = [], media = [];
  for (const piece of pieces) {
    headers.push(...find(piece,['moof','traf']));
    media.push(...find(piece,['mdat']));
  }
  if (!headers.length || headers.length !== media.length) throw badFragment();
  const sources = headers.map((traf,i) => readTrack(traf,media[i],tracks,find));
  const video = sources.find(t => t.video);
  if (sources.length > (video ? 2 : 1) || new Set(sources.map(t => t.track.type)).size !== sources.length) throw badFragment();
  sources.sort((a,b) => Number(b.video)-Number(a.video));
  const delay = t => Number(delays.get(t.track.outputId) || 0n);
  const key = video && splitAt(video,0,0);
  const ranges = sources.map(source => {
    let cut = 0;
    if (video && key.count) {
      if (source.video) cut = key.count;
      else if (key.count === video.count) cut = source.count;
      else {
        const threshold = (key.dts+delay(video))*source.track.timescale/video.track.timescale;
        cut = splitAt(source,threshold,delay(source)).count;
      }
    }
    return sliceTrack(source,cut);
  });
  const fragments = [];
  for (const i of [0,1]) {
    const parts = ranges.map(range => range[i]).filter(Boolean);
    if (parts.length) fragments.push({parts,accessible:i===1});
  }
  return fragments;
}

// A file demuxer may jump from one sidx target directly to the next. Keep the
// leading dependent pictures of the next TS inside the preceding indexed moof.
export class PendingFragment {
  groups = new Map();
  size = 0;

  accepts(range) {
    if (!this.groups.size) return true;
    if (range.accessible || this.size+range.parts.reduce((n,p) => n+p.payload.length,0) > 32*1024*1024) return false;
    return range.parts.every(p => {
      const last = this.groups.get(p.id)?.at(-1);
      if (!last) return true; // Its own traf carries the first decode time of this track.
      if (last.flags !== p.flags || view(last.tfhd).getUint32(8) !== view(p.tfhd).getUint32(8)) return false;
      const delta = p.base-last.decodeEnd;
      const duration = view(last.rows).getUint32(last.rows.length-last.stride);
      // Independently framed AAC can leave a fraction of one packet at a boundary.
      // Account for it once, retaining both the samples and the next absolute DTS.
      return Math.abs(delta) <= (p.stride === 8 ? duration : 1) && duration+delta > 0;
    });
  }

  add(range) {
    if (!this.groups.size) this.accessible = range.accessible;
    for (const part of range.parts) {
      if (!this.groups.has(part.id)) this.groups.set(part.id,[]);
      this.groups.get(part.id).push(part);
      this.size += part.payload.length;
    }
  }

  take(sequence) {
    const fragment = multiplex(this.groups,sequence,this.accessible);
    this.groups.clear();
    this.size = 0;
    return fragment;
  }
}

export const indexCapacity = count => 2*(40+12*count); // H.264 and AAC, including a track that joins later

export function segmentIndexes(tracks, entries, capacity) {
  const bytes = new Uint8Array(capacity), data = view(bytes);
  // If a discontinuity or a very long GOP forced an extra moof, let the player
  // read all of its sample tables. An sidx that skips it can lose pictures on seek.
  function unindexed() {
    boxHeader(data,0,capacity,0x66726565); // free
    return bytes;
  }
  if (entries.some(entry => !entry.accessible)) return unindexed();
  let at = 0;
  for (const {outputId,timescale} of tracks) {
    const refs = [];
    let offset = 0;
    for (const entry of entries) {
      const time = entry.times.get(outputId);
      if (time) refs.push({...time,offset});
      offset += entry.size;
    }
    if (!refs.length) continue;
    const lengths = refs.map((r,i) => ({
      size:(refs[i+1]?.offset ?? offset)-r.offset, duration:(refs[i+1]?.start ?? r.end)-r.start
    }));
    // Leave an unrepresentable index out. Fragment sample times remain authoritative.
    if (refs[0].start < 0 || lengths.some(e => e.size <= 0 || e.size > 0x7fffffff || e.duration <= 0 || e.duration > 0xffffffff)) return unindexed();
    const size = 40+12*refs.length;
    data.setUint32(at,size); data.setUint32(at+4,0x73696478); // sidx
    bytes[at+8] = 1;
    data.setUint32(at+12,outputId); data.setUint32(at+16,timescale);
    data.setBigUint64(at+20,BigInt(refs[0].start));
    data.setBigUint64(at+28,BigInt(capacity-at-size+refs[0].offset));
    data.setUint16(at+38,refs.length);
    for (const [i,ref] of refs.entries()) {
      const pos = at+40+i*12;
      data.setUint32(pos,lengths[i].size); data.setUint32(pos+4,lengths[i].duration);
      data.setUint32(pos+8,ref.sap);
    }
    at += size;
  }
  if (at < capacity) {
    data.setUint32(at,capacity-at); data.setUint32(at+4,0x66726565); // free
  }
  return bytes;
}
