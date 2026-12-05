// One raw AAC-LC access unit encoding 1024 samples of digital silence.
export function silentAacData(channels) {
  if (channels === 1) return Uint8Array.of(0,0,32,7);
  if (channels === 2) return Uint8Array.of(33,16,0,0,0,28);
  return null;
}
