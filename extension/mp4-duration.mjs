import { Mp4MergeError } from './mp4-merge-error.mjs';
import { checkTrackDuration, TrackTime } from './mp4-track-time.mjs';

// Queues opened with 1.6.17 can still import this name during an unpacked update.
export { checkTrackDuration };

async function checkTrackEnd(sink, kind, container, signal, optional = false) {
  signal.throwIfAborted();
  let packet = await sink.getPacket(Infinity);
  if (optional && !packet && !await sink.getPacket(Infinity,{metadataOnly:true})) return;
  // The sample table may describe bytes past EOF. B-frames can also follow
  // the last presentation timestamp in decode order.
  for (;;) {
    signal.throwIfAborted();
    if (!packet?.data.byteLength) throw new Mp4MergeError(container + 'の' + kind + 'の末尾データが不足しています。');
    if (!await sink.getNextPacket(packet,{metadataOnly:true})) return;
    packet = await sink.getNextPacket(packet);
  }
}

async function checkArchiveTrack(sink, kind, expected, signal) {
  const time = new TrackTime();
  for await (const packet of sink.packets(undefined, undefined, {metadataOnly:true})) {
    signal.throwIfAborted();
    time.add(packet.timestamp, packet.duration);
  }
  time.verify(kind, expected);
  await checkTrackEnd(sink,kind,'MP4',signal);
}

// Check before opening the destination. Scan archive timing as metadata and
// read the tail samples; a direct file also needs a readable first sample.
export async function checkMp4FileDuration(file, expected, signal, {hlsArchive = false, container = 'mp4'} = {}) {
  const knownDuration = expected > 0 && Number.isFinite(expected);
  signal.throwIfAborted();
  const { Input, MP4, QTFF, BlobSource, EncodedPacketSink } = await import('./vendor/mediabunny-1.66.2.mjs');
  const label = container.toUpperCase();
  const input = new Input({formats:hlsArchive ? [MP4] : [MP4,QTFF], source:new BlobSource(file, {useStreamReader:false})});
  const dispose = () => input.dispose();
  signal.addEventListener('abort', dispose, {once:true});
  try {
    signal.throwIfAborted();
    if (!hlsArchive && !await input.canRead()) throw new Error('取得したデータを' + label + 'として読み取れませんでした。');
    const video = await input.getPrimaryVideoTrack();
    const audio = await input.getPrimaryAudioTrack();
    if (!hlsArchive) {
      // A direct file's displayed duration can include an intentionally silent outro.
      const track = video || audio;
      const sink = track && new EncodedPacketSink(track);
      const first = sink && await sink.getFirstPacket();
      if (!first?.data.byteLength) throw new Error('取得した' + label + 'に映像・音声のデータがありません。');
      await checkTrackEnd(sink,video ? '映像' : '音声',label,signal);
      if (video && audio) await checkTrackEnd(new EncodedPacketSink(audio),'音声',label,signal,true);
      if (!knownDuration) return;
      const end = await track.computeDurationOrNull();
      checkTrackDuration(video ? '映像' : 'メディア', expected, end == null ? 0 : end - await track.getFirstTimestamp());
      return;
    }
    const tracks = [video, audio].filter(Boolean);
    if (!tracks.length) throw new Mp4MergeError('取得したMP4に映像・音声トラックがありません。');
    await Promise.all(tracks.map(track => {
      const sink = new EncodedPacketSink(track), kind = track.type === 'video' ? '映像' : '音声';
      return knownDuration ? checkArchiveTrack(sink,kind,expected,signal) : checkTrackEnd(sink,kind,label,signal);
    }));
  } finally {
    signal.removeEventListener('abort', dispose);
    dispose();
    signal.throwIfAborted();
  }
}
