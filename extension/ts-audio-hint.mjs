// Profile, sampling-frequency index and channel configuration in an ADTS header.
export function adtsFormat(bytes, at = 0, end = bytes.length) {
  if (at + 7 > end || bytes[at] !== 255 || (bytes[at+1] & 0xf6) !== 0xf0) return undefined;
  return (bytes[at+2] & 0xfd) * 4 + (bytes[at+3] >> 6);
}

// Inspect only packet and ADTS headers while the network bytes are already in memory.
// Missed or split PES headers are harmless: the exporter also checks every retained AAC frame.
export class TsAudioHint {
  constructor(hint) {
    this.first = hint.first;
    this.pid = hint.pid;
    this.tail = new Uint8Array(188);
    this.used = 0;
    this.mixed = !!hint.mixed;
    this.multiple = false;
  }

  packet(bytes,at) {
    if (bytes[at] !== 0x47 || !(bytes[at+1]&64) || !(bytes[at+3]&16)) return;
    const end = at+188;
    const pes = at+4+((bytes[at+3]&32) ? bytes[at+4]+1 : 0);
    if (pes+9>end || bytes[pes] || bytes[pes+1] || bytes[pes+2] !== 1 ||
        (bytes[pes+3]&0xe0) !== 0xc0) return;
    const a = pes+9+bytes[pes+8];
    const format = adtsFormat(bytes,a,end);
    if (format === undefined) return;
    const pid = ((bytes[at+1]&31)<<8) | bytes[at+2];
    this.pid ??= pid;
    // Different programs or languages can each have a constant rate. Let the
    // exporter inspect the AAC track actually selected by the PMT in this case.
    if (pid !== this.pid) { this.multiple = true; this.mixed = false; return; }
    this.first ??= format;
    if (format !== this.first) this.mixed = true;
  }

  push(bytes) {
    if (this.multiple) return;
    let at = 0;
    if (this.used) {
      const size = Math.min(188-this.used,bytes.length);
      this.tail.set(bytes.subarray(0,size),this.used);
      this.used += size;
      if (this.used < 188) return;
      this.packet(this.tail,0);
      this.used = 0;
      at = size;
    }
    for (; at+188<=bytes.length && !this.multiple; at+=188) this.packet(bytes,at);
    if (!this.multiple && at<bytes.length) {
      this.tail.set(bytes.subarray(at));
      this.used = bytes.length-at;
    }
  }
}
