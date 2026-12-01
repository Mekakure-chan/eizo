// A timing error may exclude a segment from the MP4 while all original TS
// bytes are still on disk. Its playback length is unknown in the raw file.
export function originalTsOutput(output) {
  if (!output.omittedRanges?.length) return {...output,extension:'ts'};
  const {omittedRanges,sourceDuration,...original} = output;
  return {...original,extension:'ts',bytes:output.storedBytes,duration:0};
}

export function mediaForExport(stored, result, extension) {
  return extension === 'mp4' && result.storedBytes !== undefined ? stored.slice(0,result.bytes) : stored;
}
