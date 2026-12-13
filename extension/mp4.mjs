import { timeLabel, writeMediaBlocks } from './media.mjs';
import { TrackTime } from './mp4-track-time.mjs';
import { Mp4MergeError } from './mp4-merge-error.mjs';
import { TsDescriptions } from './mp4-descriptions.mjs';
import { indexCapacity, PendingFragment, seekRanges, segmentIndexes } from './mp4-index.mjs';
import {precedingCadence, repairFinalFrame, setBoundaryDuration} from './ts-tail.mjs';
import {silentAacData} from './aac-silence.mjs';

// Keep the public names used by already shipped queues.
export { Mp4MergeError, classifyMergeError } from './mp4-merge-error.mjs';

const boundaryError = () => new Mp4MergeError('取得したTSの長さと区間の記録が一致しません。');
class InvalidSegmentDuration extends Mp4MergeError {}

function setDuration(box, offset, scale, seconds) {
  // The bundled mux.js generator emits version-zero movie and track headers.
  const value = Math.round(seconds * scale);
  new DataView(box.buffer, box.byteOffset, box.byteLength).setUint32(offset, value < 0xffffffff ? value : 0);
}

function finalizeHeader(bytes, seconds, find, delays) {
  const view = box => new DataView(box.buffer, box.byteOffset, box.byteLength);
  const [movie] = find(bytes, ['moov', 'mvhd']);
  const timescale = view(movie).getUint32(12);
  setDuration(movie, 16, timescale, seconds);
  for (const track of find(bytes, ['moov', 'trak'])) {
    const [header] = find(track,['tkhd']), [media] = find(track,['mdia','mdhd']);
    const scale = view(media).getUint32(12);
    const delay = Number(delays.get(view(header).getUint32(12)) || 0n)/scale;
    setDuration(header,20,timescale,seconds);
    setDuration(media,16,scale,Math.max(0,seconds-delay));
  }
}

// mux.js reports both clocks in 90 kHz ticks, even when the AAC track uses a different timescale.
function tsTimeline(muxer) {
  const tracks = new Map();
  let current = new Map();
  let offset = 0, elapsed = 0, origin;
  for (const kind of ['video', 'audio']) {
    muxer.on(kind + 'SegmentTimingInfo', value => current.set(kind, value));
  }
  return {
    get video() { return current.get('video'); },
    collect() {
      const timing = current;
      current = new Map();
      return timing;
    },
    repairTail(timing, events, cadence, seconds) {
      const video = timing.get('video'), previous = tracks.get('video');
      if (!video || !previous || !cadence?.ticks) return;
      // A short preceding segment can still be corroborated across its boundary.
      if (!cadence.measuredTwice && Math.abs(video.start.dts+offset-previous.end) > 1) return;
      repairFinalFrame(video,events,cadence.ticks,seconds);
    },
    advance(timing, part, audio) {
      if (!timing.size) throw new Mp4MergeError(part + 'の再生時刻を読み取れませんでした。');
      const sound = timing.get('audio');
      if (sound && audio?.varies) {
        const ticks = Math.round(audio.frames.reduce((seconds,frame) => seconds + 1024/(frame.samplerate || audio.rate),0)*90000);
        sound.end = {...sound.end, dts:sound.start.dts+ticks, pts:sound.start.pts+ticks};
      }
      const continuing = [...timing].filter(([kind]) => tracks.has(kind));
      const joining = continuing.length > 0 && continuing.length < timing.size;
      const earliest = Math.min(...[...timing.values()].map(t => t.start.dts));
      if (joining) {
        const prior = continuing[0][1];
        for (const [kind,t] of timing) {
          if (!tracks.has(kind) && (t.start.dts < prior.start.dts-180000 || t.start.dts > prior.end.dts+180000)) {
            throw new Mp4MergeError(part + 'で加わった映像・音声の開始時刻がほかのトラックと一致しません。');
          }
        }
      }
      const rewinds = [];
      for (const [kind, {start, end, prependedContentDuration}] of timing) {
        if (!(end.dts > start.dts)) throw new InvalidSegmentDuration(part + 'の終了時刻が開始時刻より後になっていません。');
        const last = tracks.get(kind);
        // At a reset, a new AAC track can precede the first video frame by one audio packet.
        if (last && joining && earliest <= last.start && start.dts + offset < last.end) {
          rewinds.push(last.end - earliest);
        } else if (last && start.dts + (prependedContentDuration || 0) <= last.start) {
          rewinds.push(last.end - start.dts);
        }
      }
      if (rewinds.length) {
        if (rewinds.length !== continuing.length) throw new Mp4MergeError(part + 'で映像と音声の時刻が別々に巻き戻ったため、同期を確認できません。');
        // Move both tracks together, preserving their relative start and every compressed sample.
        offset = Math.max(...rewinds);
      }
      const primary = timing.get('video') || timing.get('audio');
      origin ??= (primary.start.dts + offset) / 90000;
      for (const [kind, {start, end}] of timing) {
        const at = (start.dts + offset) / 90000;
        // Credit a late track only for the verified media before its first sample.
        const track = tracks.get(kind) ?? {time:new TrackTime(), lead:Math.min(elapsed,Math.max(0,at-origin))};
        track.time.add(at, (end.dts - start.dts) / 90000);
        track.start = start.dts;
        track.end = end.dts + offset;
        tracks.set(kind,track);
      }
      elapsed += (primary.end.dts - primary.start.dts) / 90000;
      return {offset, audioStart:sound && sound.start.dts + offset, audioEnd:sound && sound.end.dts + offset};
    },
    verify(duration) {
      for (const [kind, track] of tracks) {
        track.time.verify(kind === 'video' ? '映像' : '音声', duration - track.lead);
      }
    }
  };
}

function updateFragments(data, tracks, ticks, find, part, delays) {
  for (const traf of find(data, ['moof', 'traf'])) {
    const [header] = find(traf, ['tfhd']), [time] = find(traf, ['tfdt']);
    const tfhd = new DataView(header.buffer, header.byteOffset, header.byteLength);
    const track = tracks.find(track => track.id === tfhd.getUint32(4));
    // The bundled muxer supplies an explicit sample description index and no base-data-offset.
    if (!track || tfhd.getUint32(0) !== 0x3a) throw new Mp4MergeError(part + 'の映像・音声の形式を指定できませんでした。');
    tfhd.setUint32(4,track.outputId);
    tfhd.setUint32(8,track.description);
    if (!ticks && !delays.has(track.outputId)) continue;
    // The bundled mux.js writes 64-bit tfdt values.
    if (!time || time[0] !== 1 || time.length < 12) throw new Mp4MergeError(part + 'の再生時刻を補正できませんでした。');
    const view = new DataView(time.buffer, time.byteOffset, time.byteLength);
    const base = view.getBigUint64(4) + BigInt(Math.round(ticks * track.timescale / 90000));
    if (delays.get(track.outputId) === null) delays.set(track.outputId,base);
    const relative = base - (delays.get(track.outputId) || 0n);
    if (base < 0n || relative < 0n) throw new Mp4MergeError(part + 'の再生時刻を補正できませんでした。');
    view.setBigUint64(4,relative);
  }
}

class AudioConversionNeeded extends Mp4MergeError {}

// mux.js writes 1024 decoded samples per AAC packet, regardless of the source
// DTS. Carry the fractional remainder across HLS segments before writing mdat.
function tsAudioClock(duration,signal) {
  let origin, previous, previousStart, count=0, format;
  return (frames,track,audio) => {
    const {rate,channels,profile}=audio, step=90000*1024/rate;
    const layout=rate+'/'+channels+'/'+profile;
    if (audio.varies || !(step>0) || profile!==2) { origin=undefined; return; }
    const start=frames[0].dts;
    // An advancing segment can still overlap the last packet of its predecessor.
    if (origin===undefined || layout!==format || start<=previousStart) {
      origin=frames[0].dts;
      previous=origin-step;
      count=0;
      format=layout;
    }
    previousStart=start;
    let padded, silence;
    for (let i=0;i<frames.length;i++) {
      const frame=frames[i], gap=frame.dts-previous-step;
      const balance=frame.dts-origin-count*step;
      if (balance < -step-1) {
        const span=duration>0 ? '（予定 '+timeLabel(duration)+'）' : '';
        throw new AudioConversionNeeded('音声の再生時刻が重なっています'+span+'。');
      }
      const missing=Math.round((balance+1)/step);
      if (gap>1 && missing>0) {
        const tolerance=Math.max(2,Math.min(10,duration*.01))*90000;
        if (gap>tolerance && (!(duration>0) || frame.dts-origin>duration*90000+tolerance)) {
          throw new Mp4MergeError('音声の再生時刻が途中で大きく飛んでいるため、映像と同期できません。');
        }
        silence??=silentAacData(channels);
        if (!silence) {
          throw new Mp4MergeError('途中の無音区間に続く音声を、この形式では同じ時刻に保存できません。');
        }
        padded??=frames.slice(0,i);
        if (!i) track.baseMediaDecodeTime=Math.max(0,track.baseMediaDecodeTime-missing*1024);
        for (let j=0;j<missing;j++) {
          signal.throwIfAborted();
          const dts=frame.dts-(missing-j)*step;
          padded.push({...frame,data:silence,dts,pts:dts});
        }
        count+=missing;
      }
      padded?.push(frame);
      previous=frame.dts;
      count++;
    }
    if (padded) {
      frames.length=0;
      for (const frame of padded) frames.push(frame);
    }
  };
}

// Keep the previous AAC layout only for an explicit video-only programme.
// Count whole packets from the last decoded sample to the new picture end,
// carrying the remainder across parts instead of rounding each duration.
const silenceEdgeTolerance = 90000 / 4; // allow for priming and picture reordering
function* videoOnlyAudio(track, video, previous, signal, part) {
  const last = previous?.audio?.frames.at(-1), prior = previous?.timing.get('video');
  if (!last || !prior || !video || !(video.end.dts > video.start.dts)) return;
  const {audioobjecttype,channelcount,samplerate,samplingfrequencyindex,samplesize} = track;
  const data = audioobjecttype === 2 && silentAacData(channelcount);
  if (!data) throw new Mp4MergeError(part+'の音声形式では映像だけの区間に無音を追加できません。');
  const step = 90000*1024/samplerate;
  const start = track.timelineStartInfo.dts+video.start.dts;
  const from = video.start.dts <= prior.start.dts ? start : last.dts+step;
  const count = Math.floor((track.timelineStartInfo.dts+video.end.dts-from+1)/step);
  if (Math.abs(from-start) > silenceEdgeTolerance || !(count > 0 && count <= 65535)) {
    throw new Mp4MergeError(part+'で無音区間の長さと音声の再生時刻が一致しません。');
  }
  for (let i=0;i<count;i++) {
    signal.throwIfAborted();
    const dts = from+i*step;
    yield {data,dts,pts:dts,audioobjecttype,channelcount,samplerate,samplingfrequencyindex,samplesize,sampleCount:1024,archiveSilence:true};
  }
}

async function* tsSegments(file, ends, duration, signal, {audioOnly=false,finalPartDuration=0,checkPrefix=false,padAudio=false} = {}) {
  const {Transmuxer} = globalThis.muxjs;
  let events = [], audio, emitted = false, pending, part;
  const alignAudio=padAudio && tsAudioClock(duration,signal);
  const muxer = new Transmuxer({remux:true,keepOriginalTimestamps:false,continuousArchive:true,onArchiveVideoDuration(estimated, measured) {
    const video = pending?.timing.get('video');
    if (!video || (pending.events.length && !setBoundaryDuration(pending.events,estimated,measured))) return;
    video.end = {...video.end,dts:video.end.dts+measured-estimated,pts:video.end.pts+measured-estimated};
  },onArchiveVideoOnly(track) {
    return videoOnlyAudio(track,timeline.video,pending,signal,part);
  },onAudioFrames(frames,track) {
    // Check the first real packet before either padding or re-encoding could
    // turn a contradictory timestamp into apparently continuous sound.
    if (pending?.audio?.frames[0].archiveSilence && !frames[0].archiveSilence && timeline.video &&
        Math.abs(frames[0].dts-track.timelineStartInfo.dts-timeline.video.start.dts) > silenceEdgeTolerance) {
      throw new Mp4MergeError(part+'で無音区間の終了時刻と音声の再開時刻が一致しません。');
    }
    const first = frames.find(frame => frame.samplerate) || track;
    const rate = first.samplerate, channels = first.channelcount, profile = first.audioobjecttype;
    let different;
    for (const frame of frames) {
      if (frame.sampleCount !== undefined && frame.sampleCount !== 1024) {
        throw new Mp4MergeError('TSの音声フレームの長さを確認できず、映像と同期できません。');
      }
      if (frame.samplerate && (frame.samplerate !== rate || frame.channelcount !== channels || frame.audioobjecttype !== profile)) {
        different ??= frame;
      }
    }
    audio = {frames,rate,channels,profile,index:first.samplingfrequencyindex,varies:!!different,
      changedRate:different?.samplerate,changedChannels:different?.channelcount};
    if (alignAudio) alignAudio(frames,track,audio);
  }});
  const timeline = tsTimeline(muxer);
  let consumed = 0, segment = 0, cadence;
  function finish(previous,nextTiming) {
    const {segment,part,timing,events,audio} = previous;
    const final = segment === ends.length-1;
    if (final && cadence) timeline.repairTail(timing,events,cadence,finalPartDuration);
    try {
      const clock=timeline.advance(timing,part,audio);
      const nextStart=nextTiming?.get('audio')?.start.dts;
      if (nextStart>timing.get('audio')?.start.dts) clock.nextAudioStart=nextStart+clock.offset;
      return {segment,part,events,audio,clock};
    } catch (error) {
      if (final && error instanceof InvalidSegmentDuration) {
        if (checkPrefix) timeline.verify(duration-finalPartDuration);
        error.finalSegment = true;
      }
      throw error;
    }
  }
  muxer.on('data',event => {
    if (event.data?.length) emitted = true;
    if (!audioOnly || (finalPartDuration > 0 && segment >= ends.length-2)) events.push(event);
  });
  const reader = file.stream().getReader();
  try {
    for (;;) {
      signal.throwIfAborted();
      const {done,value} = await reader.read();
      if (done) break;
      let offset = 0;
      while (offset < value.byteLength) {
        signal.throwIfAborted();
        if (segment >= ends.length) throw boundaryError();
        const count = Math.min(value.byteLength-offset,ends[segment]-consumed);
        muxer.push(value.subarray(offset,offset+count));
        consumed += count;
        offset += count;
        if (consumed !== ends[segment]) continue;
        part = (segment+1)+'/'+ends.length+' 区間目';
        muxer.flush();
        const timing=timeline.collect();
        if (!emitted) {
          const missing = timing.has('video') ? '音声を' : timing.has('audio') ? '映像を' : '映像も音声も';
          throw new Mp4MergeError(part+'から'+missing+'読み取れませんでした。');
        }
        // Wait one boundary for the next actual DTS before writing this segment.
        if (pending) yield finish(pending,timing);
        if (finalPartDuration > 0 && segment === ends.length-2) {
          cadence = precedingCadence(events);
        }
        pending = {segment,part,timing,events,audio};
        events = [];
        emitted = false;
        audio = undefined;
        segment++;
      }
    }
    signal.throwIfAborted();
    if (segment !== ends.length) throw boundaryError();
    if (pending) yield finish(pending);
    timeline.verify(duration);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    muxer.dispose();
  }
}

export async function prepareTsArchive(file, result, signal) {
  const {ends,duration,finalPartDuration} = result;
  if (ends.length < 2 || ends.at(-1) !== file.size || !(finalPartDuration > 0 && duration > finalPartDuration) || !Number.isFinite(duration)) return result;
  async function check(input, bounds, checkPrefix) {
    try {
      for await (const _ of tsSegments(input,bounds,checkPrefix ? duration : 0,signal,{audioOnly:true,finalPartDuration,checkPrefix})) {
        // Only timestamps are needed. The converter writes the destination once.
      }
      return 'valid';
    } catch (error) {
      signal.throwIfAborted();
      // A decoder that cannot read this probe must still reach the normal
      // export path, including the user's existing raw-TS fallback setting.
      return error instanceof InvalidSegmentDuration && error.finalSegment ? 'invalid-tail' : 'unknown';
    }
  }
  const from = ends.at(-3) || 0;
  if (from && await check(file.slice(from),ends.slice(-2).map(end=>end-from),false) === 'valid') return result;
  // A fragment viewed in isolation can lack decoder state from earlier parts.
  // Confirm the error in the original stream and validate the retained tracks.
  if (await check(file,ends,true) !== 'invalid-tail') return result;
  return {...result,ends:ends.slice(0,-1),count:ends.length-1,bytes:ends.at(-2),storedBytes:file.size,
    duration:duration-finalPartDuration,sourceDuration:duration,finalPartDuration:0,
    omittedRanges:['末尾 '+ends.length+'/'+ends.length+' 区間目（配信上 '+Number(finalPartDuration.toFixed(3))+' 秒）']};
}

async function writeTsMovie(file, ends, duration, writer, signal, progress, normalizer, finalPartDuration) {
  const {probe} = globalThis.muxjs;
  let outputPosition = 0, indexPosition, groupLength, groupEnd = 0, sequence = 1, indexTrack, firstAudio;
  const indexed = typeof writer.seek === 'function', entries = [];
  const delays = new Map(), descriptions = new TsDescriptions(probe,indexed,ends.length,delays);
  const pending = new PendingFragment();
  async function flushFragment() {
    const fragment = pending.take(sequence++);
    for (const piece of fragment.pieces) await writeMediaBlocks(piece,writer,signal);
    outputPosition += fragment.size;
    entries.push({size:fragment.size,times:fragment.times,accessible:fragment.accessible});
  }
  for await (const {segment,part,events,audio,clock} of tsSegments(file,ends,duration,signal,{finalPartDuration,padAudio:!normalizer})) {
    if (audio && !normalizer) {
      firstAudio ??= {rate:audio.rate,channels:audio.channels,profile:audio.profile};
      if (audio.varies || audio.rate !== firstAudio.rate || audio.channels !== firstAudio.channels || audio.profile !== firstAudio.profile) {
        const describe = (rate,channels) => rate + ' Hz・' + channels + ' ch';
        throw new AudioConversionNeeded(part + 'で音声の設定が切り替わりました（' + describe(firstAudio.rate,firstAudio.channels) +
          ' → ' + describe(audio.changedRate ?? audio.rate,audio.changedChannels ?? audio.channels) + '）。');
      }
    }
    const media = [];
    let tracks;
    for (const event of events) {
      let normalizedAudio = [];
      if (!['combined', 'video', 'audio'].includes(event.type) || !event.data?.length) throw new Mp4MergeError(part + 'のトラックをMP4に書き出せませんでした。');
      let pieces = [event.data];
      if (normalizer && audio) {
        const normalized = await normalizer.replace(event,clock,segment === ends.length-1,part);
        pieces = normalized.video;
        event.initSegment = normalized.init;
        normalizedAudio = normalized.audio;
      }
      tracks = descriptions.read(event.initSegment,part);
      if (!outputPosition) {
        outputPosition = descriptions.capacity;
        indexTrack = (tracks.find(track => track.type === 'video') || tracks[0]).outputId;
        if (!indexed) {
          const header = descriptions.header();
          finalizeHeader(header,duration,probe.findBox,delays);
          await writeMediaBlocks(header,writer,signal);
        }
      }
      if (clock.offset || delays.size || tracks.some(track => track.description !== 1 || track.outputId !== track.id)) {
        for (const piece of pieces) updateFragments(piece, tracks, clock.offset, probe.findBox, part,delays);
        if (normalizedAudio.length) updateFragments(normalizedAudio[0],tracks,0,probe.findBox,part,delays);
      }
      media.push(...pieces,...normalizedAudio);
    }
    signal.throwIfAborted();
    if (indexed) {
      if (segment === groupEnd) {
        groupLength = Math.min(0xffff,ends.length-segment);
        groupEnd = segment+groupLength;
        indexPosition = outputPosition;
        outputPosition += indexCapacity(groupLength);
        await writer.seek(outputPosition);
      }
      for (const range of seekRanges(media,tracks,delays,probe.findBox)) {
        if (!pending.accepts(range)) await flushFragment();
        pending.add(range);
      }
      if (segment+1 === groupEnd) {
        await flushFragment();
        const ordered = [...tracks].sort((a,b) => Number(b.outputId === indexTrack)-Number(a.outputId === indexTrack));
        await writer.write({type:'write',position:indexPosition,data:segmentIndexes(ordered,entries,indexCapacity(groupLength))});
        await writer.seek(outputPosition);
        entries.length = 0;
      }
    } else {
      for (const piece of media) await writeMediaBlocks(piece,writer,signal);
    }
    progress(ends[segment]/file.size);
  }
  signal.throwIfAborted();
  if (normalizer && !normalizer.complete) throw new Mp4MergeError('変換した音声を末尾までMP4に記録できませんでした。');
  if (indexed) {
    // Fill the reserved prefix once. The compressed media stays at its original file offsets.
    const header = descriptions.header(), prefix = new Uint8Array(descriptions.capacity);
    finalizeHeader(header,duration,probe.findBox,delays);
    prefix.set(header);
    if (prefix.length > header.length) {
      new DataView(prefix.buffer).setUint32(header.length,prefix.length-header.length);
      prefix.set([0x66,0x72,0x65,0x65],header.length+4); // free
    }
    await writer.write({type:'write',position:0,data:prefix});
    signal.throwIfAborted();
    await writer.seek(outputPosition);
    // Some players apply an EOF-spanning sidx duration to *every* track. Keep
    // the video index scoped to the media so a late track's edit is counted once.
    if ([...delays.values()].some(base => base > 0n)) await writer.write(Uint8Array.of(0,0,0,8,0x66,0x72,0x65,0x65));
    signal.throwIfAborted();
  }
}

export async function exportTsAsMp4(file, ends, duration, writer, signal, progress, mixedAudio = false, finalPartDuration = 0) {
  signal.throwIfAborted();
  if (!Array.isArray(ends) || !ends.length || ends.at(-1) !== file.size ||
      ends.some((end,i) => !Number.isSafeInteger(end) || end <= (i ? ends[i-1] : 0))) throw boundaryError();
  let reason = '', initialProgress = 0;
  if (!mixedAudio) {
    try { return await writeTsMovie(file,ends,duration,writer,signal,value => { initialProgress = value; progress(value); },null,finalPartDuration); }
    catch (error) {
      if (!(error instanceof AudioConversionNeeded)) throw error;
      reason = error.message;
    }
  }
  if (typeof AudioEncoder !== 'function' || typeof OfflineAudioContext !== 'function') {
    throw new Mp4MergeError(reason + 'この環境ではAAC音声を変換できません。');
  }
  const {NormalizedAac} = await import('./ts-audio.mjs?v=2');
  const normalizer = new NormalizedAac(tsSegments(file,ends,duration,signal,{audioOnly:true,finalPartDuration}),signal);
  try {
    if (!mixedAudio) {
      // Old waiting jobs have no acquisition hint. Restart from their local TS without another network request.
      if (typeof writer.truncate !== 'function' || typeof writer.seek !== 'function') throw new Mp4MergeError(reason + '保存先にMP4を作り直せません。');
      await writer.truncate(0);
      await writer.seek(0);
    }
    return await writeTsMovie(file,ends,duration,writer,signal,value => progress(initialProgress+(1-initialProgress)*value),normalizer,finalPartDuration);
  } finally { await normalizer.close(); }
}
