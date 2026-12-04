// The bundled mux.js writes each H.264 trun with a data offset and explicit
// duration, size, flags and composition offset per sample, in 90 kHz ticks.
function videoSampleTable(events) {
  const {findBox,tracks} = globalThis.muxjs.probe;
  let table;
  for (const event of events) {
    const video = tracks(event.initSegment).find(t => t.type === 'video' && t.timescale === 90000);
    if (!video) continue;
    for (const traf of findBox(event.data,['moof','traf'])) {
      const [header] = findBox(traf,['tfhd']);
      if (!header || header.length < 8 || new DataView(header.buffer,header.byteOffset,header.byteLength).getUint32(4) !== video.id) continue;
      const runs = findBox(traf,['trun']);
      if (table || runs.length !== 1 || runs[0].length < 28) return;
      const run = runs[0];
      table = new DataView(run.buffer,run.byteOffset,run.byteLength);
      if ((table.getUint32(0) & 0xffffff) !== 0xf01 || table.byteLength !== 12+16*table.getUint32(4)) return;
    }
  }
  return table;
}

export function precedingCadence(events) {
  const table = videoSampleTable(events);
  if (!table || table.getUint32(4) < 2) return;
  const durationAt = n => table.getUint32(table.byteLength-n*16);
  const ticks = durationAt(2);
  // mux.js may fill the final sample with the preceding duration. Only
  // differences between separate frame timestamps are independent evidence.
  if (!ticks || Math.abs(durationAt(1)-ticks) > 1) return;
  const measuredTwice = table.getUint32(4) >= 3 && Math.abs(durationAt(3)-ticks) <= 1;
  return {ticks,measuredTwice};
}

// mux.js has to estimate the final video sample before the next TS is read.
// Replace that estimate while its sample table is still in memory.
export function setBoundaryDuration(events, estimated, measured) {
  const table = videoSampleTable(events);
  if (!table || table.getUint32(table.byteLength-16) !== estimated) return false;
  table.setUint32(table.byteLength-16,measured);
  return true;
}

// Queues opened in 1.6.31 request just the independently confirmed duration.
export function precedingFrameDuration(events) {
  const cadence = precedingCadence(events);
  return cadence?.measuredTwice ? cadence.ticks : 0;
}

export function repairFinalFrame(timing, events, previousTicks, advertisedSeconds) {
  if (!timing || !Number.isFinite(timing.start.dts) || !Number.isFinite(timing.start.pts) ||
      timing.start.dts !== timing.end.dts || timing.start.pts !== timing.end.pts) return;
  const ticks = Math.round(advertisedSeconds*90000);
  // HLS playlists often round to the nearest millisecond. Never stretch a
  // single picture across a missing segment just because the playlist says so.
  if (!(previousTicks > 0 && ticks > 0 && ticks <= 0xffffffff && Math.abs(ticks-previousTicks) <= 90)) return;
  const table = videoSampleTable(events);
  if (table?.getUint32(4) !== 1 || table.getUint32(12) !== 0 || !table.getUint32(16)) return;
  table.setUint32(12,ticks);
  timing.end = {...timing.end,dts:timing.start.dts+ticks,pts:timing.start.pts+ticks};
}
