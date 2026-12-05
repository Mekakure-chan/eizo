import { Mp4MergeError } from './mp4-merge-error.mjs';
import { trackFragments } from './mp4-fragments.mjs';

const rate = 48000, channels = 2, framesPerPacket = 1024;
const outputFormat = {codec:'mp4a.40.2',sampleRate:rate,numberOfChannels:channels,bitrate:192000,aac:{format:'aac'}};
const outputTrack = {type:'audio',samplerate:rate,samplesize:16,samplingfrequencyindex:3,channelcount:channels,audioobjecttype:2};
const view = bytes => new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);

// decodeAudioData resamples to the offline context's rate. Supply each original
// AAC configuration separately, with enough ADTS headers for format detection.
function adts(frames, profile, index, channelCount) {
  const bytes = new Uint8Array(frames.reduce((n,f) => n+7+f.data.length,0));
  let at = 0;
  for (const frame of frames) {
    const size = 7 + frame.data.length;
    if (size > 8191 || (frame.sampleCount && frame.sampleCount !== framesPerPacket)) {
      throw new Mp4MergeError('AAC音声のフレーム長に対応していません。');
    }
    bytes.set([0xff,0xf1,((profile-1)<<6)|(index<<2)|(channelCount>>2),
      ((channelCount&3)<<6)|(size>>11),(size>>3)&255,((size&7)<<5)|31,0xfc],at);
    bytes.set(frame.data,at+7);
    at += size;
  }
  return bytes.buffer;
}

export class NormalizedAac {
  constructor(segments, signal) {
    this.segments = segments;
    this.signal = signal;
    this.pending = [];
    this.preroll = [];
    this.sequence = 0;
    this.packets = this.encode();
    this.abort = () => {
      if (this.encoder && this.encoder.state !== 'closed') this.encoder.close();
      this.wake?.();
    };
    signal.addEventListener('abort',this.abort,{once:true});
  }

  check() {
    this.signal.throwIfAborted();
    if (this.failure) throw new Mp4MergeError('AAC音声を変換できませんでした。',{cause:this.failure});
  }

  async submit(samples, length) {
    let packet;
    try {
      packet = new AudioData({format:'f32-planar',sampleRate:rate,numberOfChannels:channels,
        numberOfFrames:length,timestamp:Math.round((this.cursor-this.base)*1e6/rate),data:samples});
      this.encoder.encode(packet);
    } catch (cause) {
      this.check();
      throw new Mp4MergeError('AAC音声を変換できませんでした。',{cause});
    } finally { packet?.close(); }
    this.cursor += length;
    while (this.encoder.encodeQueueSize > 3) {
      this.check();
      await new Promise(resolve => { this.wake = resolve; });
      this.wake = undefined;
    }
    this.check();
  }

  async group(frames, format, start, end, part) {
    const {sampleRate,channelCount,profile,index} = format;
    if (profile !== 2 || ![1,2].includes(channelCount)) {
      throw new Mp4MergeError(part+'の音声変換はAAC-LCのモノラル・ステレオに対応しています。');
    }
    const key = sampleRate+'/'+channelCount;
    const previous = this.key === key ? this.preroll : [];
    const input = [...previous,...frames], realLength = input.length;
    this.key = key;
    this.preroll = input.slice(-3);
    while (input.length < 3) input.push(input.at(-1));
    let pcm;
    try { pcm = await this.context.decodeAudioData(adts(input,profile,index,channelCount)); }
    catch (error) { this.check(); throw new Mp4MergeError(part+'のAAC音声を読み取れませんでした。',{cause:error}); }
    this.check();
    const ratio = framesPerPacket * rate / sampleRate;
    if (pcm.sampleRate !== rate || pcm.numberOfChannels !== channelCount || Math.abs(pcm.length-input.length*ratio) > 3) {
      throw new Mp4MergeError(part+'で変換前後の音声の長さ・チャンネル数が一致しません。');
    }
    this.base ??= start;
    this.cursor ??= start;
    const gap = start-this.cursor;
    if (Math.abs(gap) > 2*rate) throw new Mp4MergeError(part+'で音声の再生時刻が大きく飛んでいます。');
    if (gap > 0) await this.submit(new Float32Array(gap*channels),gap);
    const length = end-this.cursor;
    if (length <= 0) return; // Adjacent source segments can overlap by an AAC packet.
    const from = Math.round(previous.length*ratio) + (this.cursor-start);
    const pcmEnd = Math.min(pcm.length,Math.round(realLength*ratio));
    const count = Math.min(length,pcmEnd-from);
    if (count < 1 || length-count > 2) throw new Mp4MergeError(part+'で変換後の音声サンプルが不足しています。');
    const samples = new Float32Array(length*channels);
    for (let c=0;c<channels;c++) {
      const plane = pcm.getChannelData(Math.min(c,channelCount-1));
      samples.set(plane.subarray(from,from+count),c*length);
      samples.fill(plane[from+count-1],c*length+count,(c+1)*length);
    }
    await this.submit(samples,length);
  }

  async openEncoder() {
    if (!(await AudioEncoder.isConfigSupported(outputFormat)).supported) throw new Mp4MergeError('この環境では48 kHzのAAC音声を作成できません。');
    this.context = new OfflineAudioContext(channels,1,rate);
    this.encoder = new AudioEncoder({
      output:(chunk,meta) => {
        const config = meta?.decoderConfig;
        if (config && (config.sampleRate !== rate || config.numberOfChannels !== channels || config.codec !== outputFormat.codec)) {
          this.failure = new Error('Unexpected AAC encoder format');
        }
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        this.pending.push({at:this.base+Math.round(chunk.timestamp*rate/1e6),data});
      },
      error:error => { this.failure = error; this.wake?.(); }
    });
    this.encoder.ondequeue = () => this.wake?.();
    this.encoder.configure(outputFormat);
  }

  async *encode() {
    this.check();
    try { await this.openEncoder(); }
    catch (cause) {
      this.check();
      if (cause instanceof Mp4MergeError) throw cause;
      throw new Mp4MergeError('この環境では48 kHzのAAC音声を作成できません。',{cause});
    }
    for await (const {audio,clock,part} of this.segments) {
      if (!audio) continue;
      let seconds = clock.audioStart/90000;
      const sourceStart = audio.frames[0].dts;
      // Only the first frame of each PES has an independent timestamp. Older
      // muxers also provide reliable inferred times when the rate is constant.
      const sourceTime = frame => (frame.pesStart || (frame.pesStart === undefined && !audio.varies)) && Number.isFinite(frame.dts)
        ? (clock.audioStart+(frame.dts-sourceStart))/90000 : undefined;
      for (let i=0;i<audio.frames.length;) {
        this.check();
        const first = audio.frames[i];
        seconds = sourceTime(first) ?? seconds;
        const format = {sampleRate:first.samplerate || audio.rate,channelCount:first.channelcount || audio.channels,
          profile:first.audioobjecttype || audio.profile,index:first.samplingfrequencyindex ?? audio.index};
        let end = i+1;
        while (end<audio.frames.length && end-i<64) {
          const next = audio.frames[end];
          if (next.samplerate && (next.samplerate !== format.sampleRate || next.channelcount !== format.channelCount ||
              next.audioobjecttype !== format.profile)) break;
          const anchor = sourceTime(next);
          if (anchor !== undefined && Math.abs(anchor-(seconds+(end-i)*framesPerPacket/format.sampleRate)) > 1.01/90000) break;
          end++;
        }
        const nextSeconds = seconds+(end-i)*framesPerPacket/format.sampleRate;
        await this.group(audio.frames.slice(i,end),format,Math.round(seconds*rate),Math.round(nextSeconds*rate),part);
        yield* this.pending.splice(0);
        seconds = nextSeconds;
        i = end;
      }
    }
    try { await this.encoder.flush(); }
    catch (cause) { this.check(); throw new Mp4MergeError('AAC音声の変換を完了できませんでした。',{cause}); }
    this.check();
    this.flushed = true;
    yield* this.pending.splice(0);
  }

  async replace(event,clock,final,part) {
    const {probe,generator} = globalThis.muxjs;
    const tracks = probe.tracks(event.initSegment), i = tracks.findIndex(track => track.type === 'audio');
    if (i < 0 || !Number.isFinite(clock.audioEnd)) throw new Mp4MergeError(part+'の音声トラックの時刻を確認できません。');
    const id = tracks[i].id, track = {...outputTrack,id};
    const trak = probe.findBox(event.initSegment,['moov','trak'])[i];
    const path = ['mdia','minf','stbl','stsd'];
    this.table ??= probe.findBox(generator.initSegment([track]),['moov','trak',...path])[0];
    const table = probe.findBox(trak,path)[0];
    if (table.length !== this.table.length) throw new Mp4MergeError(part+'の音声設定をMP4に記録できません。');
    table.set(this.table);
    view(probe.findBox(trak,['mdia','mdhd'])[0]).setUint32(12,rate);
    const video = trackFragments(event.data,probe.findBox).filter(fragment => fragment.id !== id).map(fragment => fragment.bytes);
    const packets = [], until = Math.round(clock.audioEnd*rate/90000);
    // Put the AAC packet covering the next source boundary in that fragment.
    // Otherwise a seek to its keyframe can select the preceding moof for audio.
    const nextStart = clock.nextAudioStart === undefined ? Infinity : Math.round(clock.nextAudioStart*rate/90000);
    for (;;) {
      this.check();
      this.next ??= await this.packets.next();
      if (this.next.done) break;
      if (!final && (this.next.value.at >= until || this.next.value.at+framesPerPacket > nextStart)) break;
      const packet = this.next.value;
      this.next = null;
      // Some encoders expose whole priming packets before the input timestamp.
      if (packet.at < this.base && packet.at+framesPerPacket <= this.base+1) continue;
      if (this.flushed && packet.at >= this.cursor) continue; // Encoder padding past the input.
      const expected = this.writtenEnd ?? this.base;
      if (expected < 0 || Math.abs(packet.at-expected)>1) throw new Mp4MergeError(part+'で変換後のAAC音声が連続していません。');
      packet.at = expected;
      this.writtenEnd = expected+framesPerPacket;
      packets.push(packet);
    }
    if (this.next.done) {
      const tail = this.writtenEnd-this.cursor;
      if (!Number.isFinite(tail) || tail < -1 || tail >= framesPerPacket) {
        throw new Mp4MergeError(part+'で変換した音声が末尾までそろいませんでした。');
      }
      this.complete = true;
    }
    const audio = [];
    if (packets.length) {
      track.baseMediaDecodeTime = packets[0].at;
      track.samples = packets.map(p => ({size:p.data.length,duration:framesPerPacket}));
      if (this.complete) track.samples.at(-1).duration = Math.max(1,Math.min(framesPerPacket,this.cursor-packets.at(-1).at));
      const data = new Uint8Array(packets.reduce((sum,p) => sum+p.data.length,0));
      let at = 0;
      for (const packet of packets) { data.set(packet.data,at); at += packet.data.length; }
      audio.push(generator.moof(this.sequence++,[track]),generator.mdat(data));
    }
    return {init:event.initSegment,video,audio};
  }

  async close() {
    this.signal.removeEventListener('abort',this.abort);
    this.abort();
    await this.packets.return();
    this.preroll.length = this.pending.length = 0;
  }
}
