import { writeMediaBlocks } from './media.mjs';
import { TrackTime } from './mp4-track-time.mjs';
import { Mp4MergeError } from './mp4-merge-error.mjs';
import { TsDescriptions } from './mp4-descriptions.mjs';

// Keep the public names used by already shipped queues.
export { Mp4MergeError, classifyMergeError } from './mp4-merge-error.mjs';

const boundaryError = () => new Mp4MergeError('取得したTSの長さと区間の記録が一致しません。');

function setDuration(box, offset, scale, seconds) {
  // The bundled mux.js generator emits version-zero movie and track headers.
  const value = Math.round(seconds * scale);
  new DataView(box.buffer, box.byteOffset, box.byteLength).setUint32(offset, value < 0xffffffff ? value : 0);
}

function finalizeHeader(bytes, seconds, find) {
  const view = box => new DataView(box.buffer, box.byteOffset, box.byteLength);
  const [movie] = find(bytes, ['moov', 'mvhd']);
  const timescale = view(movie).getUint32(12);
  setDuration(movie, 16, timescale, seconds);
  for (const track of find(bytes, ['moov', 'trak', 'tkhd'])) setDuration(track, 20, timescale, seconds);
  for (const media of find(bytes, ['moov', 'trak', 'mdia', 'mdhd'])) setDuration(media, 16, view(media).getUint32(12), seconds);
}

// mux.js reports both clocks in 90 kHz ticks, even when the AAC track uses a different timescale.
function tsTimeline(muxer) {
  const timing = new Map(), tracks = new Map();
  let offset = 0, elapsed = 0, origin;
  for (const kind of ['video', 'audio']) {
    muxer.on(kind + 'SegmentTimingInfo', value => timing.set(kind, value));
  }
  return {
    advance(part) {
      if (!timing.size) throw new Mp4MergeError(part + 'の再生時刻を読み取れませんでした。');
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
        if (!(end.dts > start.dts)) throw new Mp4MergeError(part + 'の終了時刻が開始時刻より後になっていません。');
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
      const start = Math.round(primary.start.pts + offset);
      timing.clear();
      return {offset, start, end:start + Math.round(primary.end.dts - primary.start.dts)};
    },
    verify(duration) {
      for (const [kind, track] of tracks) {
        track.time.verify(kind === 'video' ? '映像' : '音声', duration - track.lead);
      }
    }
  };
}

// One ISO segment-index entry per HLS segment. Reserve only its header on disk;
// the compressed payload is written once, even for a multi-gigabyte movie.
function segmentIndex(trackId, entries) {
  const data = new Uint8Array(40 + 12 * entries.length), view = new DataView(data.buffer);
  view.setUint32(0, data.length);
  data.set([0x73,0x69,0x64,0x78,1],4); // sidx, version 1
  view.setUint32(12,trackId);
  view.setUint32(16,90000);
  view.setUint16(38,entries.length);
  for (const [i, entry] of entries.entries()) {
    const duration = (entries[i+1]?.start ?? entry.end) - entry.start;
    if (entry.start < 0 || duration <= 0 || duration > 0xffffffff || entry.size > 0x7fffffff) {
      // Unrepresentable ranges may still be valid MP4 fragments. Never publish a misleading index.
      data.set([0x66,0x72,0x65,0x65],4); // free
      return data;
    }
    const at = 40 + 12 * i;
    view.setUint32(at,entry.size);
    view.setUint32(at+4,duration);
    // Leave SAP type unspecified: not every input GOP is independently decodable.
  }
  view.setBigUint64(20,BigInt(entries[0].start));
  return data;
}

function updateFragments(data, tracks, ticks, find, part) {
  for (const traf of find(data, ['moof', 'traf'])) {
    const [header] = find(traf, ['tfhd']), [time] = find(traf, ['tfdt']);
    const tfhd = new DataView(header.buffer, header.byteOffset, header.byteLength);
    const track = tracks.find(track => track.id === tfhd.getUint32(4));
    // The bundled muxer supplies an explicit sample description index and no base-data-offset.
    if (!track || tfhd.getUint32(0) !== 0x3a) throw new Mp4MergeError(part + 'の映像・音声の形式を指定できませんでした。');
    tfhd.setUint32(4,track.outputId);
    tfhd.setUint32(8,track.description);
    if (!ticks) continue;
    // The bundled mux.js writes 64-bit tfdt values.
    if (!time || time[0] !== 1 || time.length < 12) throw new Mp4MergeError(part + 'の再生時刻を補正できませんでした。');
    const view = new DataView(time.buffer, time.byteOffset, time.byteLength);
    const base = view.getBigUint64(4);
    view.setBigUint64(4,base + BigInt(Math.round(ticks * track.timescale / 90000)));
  }
}

export async function exportTsAsMp4(file, ends, duration, writer, signal, progress) {
  signal.throwIfAborted();
  if (!Array.isArray(ends) || !ends.length || ends.at(-1) !== file.size ||
      ends.some((end,i) => !Number.isSafeInteger(end) || end <= (i ? ends[i-1] : 0))) throw boundaryError();
  const { Transmuxer, probe } = globalThis.muxjs;
  const muxer = new Transmuxer({ remux: true, keepOriginalTimestamps: false });
  const timeline = tsTimeline(muxer);
  let events = [], outputPosition = 0, indexPosition, groupLength, indexTrack;
  const indexed = typeof writer.seek === 'function', entries = [];
  const descriptions = new TsDescriptions(probe,indexed,ends.length);
  muxer.on('data', segment => events.push(segment));

  async function finishSegment(end) {
    const part = (segment + 1) + '/' + ends.length + ' 区間目';
    muxer.flush();
    if (!events.some(event => event.data?.length)) throw new Mp4MergeError(part + 'から映像も音声も読み取れませんでした。');
    const clock = timeline.advance(part);
    let segmentSize = 0;
    for (const event of events) {
      if (!['combined', 'video', 'audio'].includes(event.type) || !event.data?.length) throw new Mp4MergeError(part + 'のトラックをMP4に書き出せませんでした。');
      const tracks = descriptions.read(event.initSegment,part);
      if (!outputPosition) {
        outputPosition = descriptions.capacity;
        indexTrack = (tracks.find(track => track.type === 'video') || tracks[0]).outputId;
        if (!indexed) {
          const header = descriptions.header();
          finalizeHeader(header,duration,probe.findBox);
          await writeMediaBlocks(header,writer,signal);
        }
      }
      if (indexed && !entries.length && !segmentSize) {
        groupLength = Math.min(0xffff, ends.length - segment);
        indexPosition = outputPosition;
        outputPosition += 40 + 12 * groupLength;
        await writer.seek(outputPosition);
      }
      if (clock.offset || tracks.some(track => track.description !== 1 || track.outputId !== track.id)) {
        updateFragments(event.data, tracks, clock.offset, probe.findBox, part);
      }
      signal.throwIfAborted();
      await writeMediaBlocks(event.data, writer, signal);
      segmentSize += event.data.length;
    }
    outputPosition += segmentSize;
    if (indexed) {
      entries.push({size:segmentSize, start:clock.start, end:clock.end});
      if (entries.length === groupLength) {
        await writer.write({type:'write',position:indexPosition,data:segmentIndex(indexTrack, entries)});
        await writer.seek(outputPosition);
        entries.length = 0;
      }
    }
    events = [];
    progress(end / file.size);
  }

  // The disk stream can read ahead across segments. The transmuxer still flushes at the recorded HLS boundaries.
  const reader = file.stream().getReader();
  let consumed = 0, segment = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      let offset = 0;
      while (offset < value.byteLength) {
        signal.throwIfAborted();
        if (segment >= ends.length) throw boundaryError();
        const count = Math.min(value.byteLength - offset, ends[segment] - consumed);
        muxer.push(value.subarray(offset, offset + count));
        consumed += count;
        offset += count;
        if (consumed === ends[segment]) {
          await finishSegment(consumed);
          segment++;
        }
      }
    }
    signal.throwIfAborted();
    if (!outputPosition || segment !== ends.length) throw boundaryError();
    timeline.verify(duration);
    if (indexed) {
      // Fill the reserved prefix once. The compressed media stays at its original file offsets.
      const header = descriptions.header(), prefix = new Uint8Array(descriptions.capacity);
      finalizeHeader(header,duration,probe.findBox);
      prefix.set(header);
      if (prefix.length > header.length) {
        new DataView(prefix.buffer).setUint32(header.length,prefix.length-header.length);
        prefix.set([0x66,0x72,0x65,0x65],header.length+4); // free
      }
      await writer.write({type:'write',position:0,data:prefix});
      signal.throwIfAborted();
      await writer.seek(outputPosition);
      signal.throwIfAborted();
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    muxer.dispose();
  }
}
