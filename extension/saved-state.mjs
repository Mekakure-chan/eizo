// The spool can be removed after the destination commits. Keep what the history needs.
export function savedDetails({output, tsFallback, destinationName}) {
  return {
    ...(tsFallback ? {tsFallback} : {}),
    ...(destinationName ? {destinationName} : {}),
    ...(output?.interruption ? {interruption:output.interruption} : {})};
}

export function savedInterruption(state) {
  if (state.phase !== 'saved') return '';
  return state.interruption || state.output?.interruption || '';
}
