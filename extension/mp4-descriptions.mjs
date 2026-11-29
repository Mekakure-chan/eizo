import { Mp4MergeError } from './mp4-merge-error.mjs';

const view = bytes => new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
function equal(a,b) {
  if (!a || a.length !== b.length) return false;
  for (let i=0; i<a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const editSize = 64;
function delayEdit(base, trackScale, movieScale) {
  const bytes = new Uint8Array(editSize), data = view(bytes);
  data.setUint32(0,bytes.length);
  data.setUint32(4,0x65647473); // edts
  data.setUint32(8,bytes.length-8);
  data.setUint32(12,0x656c7374); // elst
  bytes[16] = 1; // 64-bit durations, including programmes longer than 13 hours at 90 kHz.
  data.setUint32(20,2);
  const scale = BigInt(trackScale);
  data.setBigUint64(24,(base*BigInt(movieScale)+scale/2n)/scale);
  data.setBigInt64(32,-1n); // Empty edit until the first sample is due.
  data.setUint32(40,0x10000);
  data.setUint32(60,0x10000); // Open-ended edit from media time zero, at the original rate.
  return bytes;
}

// mux.js emits one stsd entry per track per HLS segment. A saved movie has one
// moov for the entire programme, and each fragment selects an entry from it.
export class TsDescriptions {
  constructor(probe, seekable, segments, delays = new Map()) {
    this.probe = probe;
    this.seekable = seekable;
    this.reserve = segments === 1 ? 0 : Math.min(65536,2048 + 256 * segments);
    this.outputs = new Map();
    this.delays = delays;
  }

  read(init, part) {
    if (equal(this.previous,init)) return this.tracks;
    const tracks = this.probe.tracks(init);
    const tables = this.probe.findBox(init,['moov','trak','mdia','minf','stbl','stsd']);
    const kinds = new Set(tracks.map(track => track.type));
    if (!tracks.length || tables.length !== tracks.length || kinds.size !== tracks.length ||
        new Set(tracks.map(track => track.id)).size !== tracks.length ||
        [...this.outputs.keys()].some(kind => !kinds.has(kind))) {
      throw new Mp4MergeError(part + 'の映像・音声の構成を引き継げませんでした。');
    }
    this.tracks = tracks.map((track,i) => {
      const table = tables[i], entry = table.subarray(8);
      const codec = track.type === 'video' ? 'avc1' : 'mp4a';
      if (!['audio','video'].includes(track.type) || !track.timescale || !track.id ||
          table.length < 16 || view(table).getUint32(4) !== 1 || view(entry).getUint32(0) !== entry.length ||
          this.probe.parseType(entry.subarray(4,8)) !== codec) {
        throw new Mp4MergeError(part + 'の映像・音声の形式を読み取れませんでした。');
      }
      let output = this.outputs.get(track.type);
      if (!output) {
        const used = new Set([...this.outputs.values()].map(t => t.id));
        let id = track.id;
        while (used.has(id)) id++;
        const tkhd = this.probe.findBox(init,['moov','trak','tkhd'])[i];
        output = {id,timescale:track.timescale,header:tkhd,entries:[],entryBytes:0};
        this.outputs.set(track.type,output);
        if (this.template) { this.changed = true; this.delays.set(id,null); }
      }
      if (track.type === 'audio' && track.timescale !== output.timescale) {
        throw new Mp4MergeError(part + 'で音声のサンプリング周波数が ' + output.timescale + ' Hz から ' +
          track.timescale + ' Hz に変わり、元の音程を保って結合できませんでした。');
      }
      if (track.timescale !== output.timescale) {
        throw new Mp4MergeError(part + 'で映像の時間単位が切り替わり、同期を保って結合できませんでした。');
      }
      let index = output.entries.findIndex(previous => equal(previous,entry));
      if (index < 0) {
        index = output.entries.length;
        if (index && track.type === 'audio') {
          throw new Mp4MergeError(part + 'で音声の形式が変わり、そのまま再生できるMP4に結合できませんでした。');
        }
        if (index) this.changed = true;
        output.entries.push(entry.slice());
        output.entryBytes += entry.length;
      }
      return {...track, outputId:output.id, description:index+1};
    });
    if (this.changed && !this.seekable) throw new Mp4MergeError(part + 'で映像・音声の構成または形式が変わりました。');
    this.capacity ??= init.length + (this.seekable ? this.reserve : 0);
    if (!this.template || this.trackCount < tracks.length) {
      this.template = init;
      this.trackCount = tracks.length;
    }
    if (this.changed) {
      const extra = tracks.reduce((size,track,i) => size + this.outputs.get(track.type).entryBytes - (tables[i].length-8),0);
      if (init.length + extra + this.delays.size*editSize > this.capacity-8) throw new Mp4MergeError(part + 'でMP4に記録できる形式情報の容量を超えました。');
    }
    this.previous = init;
    return this.tracks;
  }

  header() {
    const init = new Uint8Array(this.template);
    if (!this.changed) return init;
    const {findBox,tracks} = this.probe;
    const [movie] = findBox(init,['moov']), defaults = findBox(movie,['mvex','trex']);
    const movieScale = view(findBox(movie,['mvhd'])[0]).getUint32(12);
    const descriptions = tracks(init), replacements = [], sizeDelta = new Map(), trackDefaults = [];
    for (const [i,trak] of findBox(movie,['trak']).entries()) {
      const track = descriptions[i], output = this.outputs.get(track.type);
      const [tkhd] = findBox(trak,['tkhd']);
      const trex = defaults.find(b => view(b).getUint32(4) === track.id);
      // The bundled generator emits version-zero tkhd and exactly one trex per track.
      tkhd.set(output.header);
      view(tkhd).setUint32(12,output.id);
      trackDefaults.push({trex,id:output.id});
      const delay = this.delays.get(output.id);
      if (delay > 0n) {
        const edit = delayEdit(delay,output.timescale,movieScale);
        replacements.push({start:tkhd.byteOffset+tkhd.length,length:0,entries:[edit]});
        for (const parent of [movie,trak]) {
          const at = parent.byteOffset-8;
          sizeDelta.set(at,(sizeDelta.get(at) || 0)+edit.length);
        }
      }
      let box = trak;
      const ancestors = [movie,trak];
      for (const name of ['mdia','minf','stbl','stsd']) {
        [box] = findBox(box,[name]);
        ancestors.push(box);
      }
      const length = box.length - 8, delta = output.entryBytes - length;
      for (const ancestor of ancestors) {
        const at = ancestor.byteOffset - 8;
        sizeDelta.set(at,(sizeDelta.get(at) || 0) + delta);
      }
      view(box).setUint32(4,output.entries.length);
      replacements.push({start:box.byteOffset+8,length,entries:output.entries});
    }
    // Inspect all the original box boundaries before moving any bytes or changing box sizes.
    const data = view(init);
    for (const [at,delta] of sizeDelta) data.setUint32(at,data.getUint32(at)+delta);
    const result = new Uint8Array(init.length + sizeDelta.get(movie.byteOffset-8));
    let from = 0, to = 0;
    for (const {trex,id} of trackDefaults) view(trex).setUint32(4,id);
    for (const {start,length,entries} of replacements) {
      result.set(init.subarray(from,start),to);
      to += start-from;
      for (const entry of entries) { result.set(entry,to); to += entry.length; }
      from = start+length;
    }
    result.set(init.subarray(from),to);
    return result;
  }
}
