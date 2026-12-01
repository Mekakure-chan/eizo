// EBML element IDs and sizes start with a width marker (RFC 8794, sections 4–6).
// Skip finite payloads in the incoming stream. An unknown-sized container has
// no end offset, so continue checking the individual elements inside it.
export function matroskaFileReader(label) {
  const header = new Uint8Array(12);
  let first = true, used = 0, idWidth = 0, sizeWidth = 0, remaining = 0;
  const invalid = () => new Error('取得したデータを' + label + 'として読み取れませんでした。');
  return {
    push(bytes) {
      let offset = 0;
      while (offset < bytes.length) {
        if (remaining) {
          const count = Math.min(remaining,bytes.length - offset);
          remaining -= count; offset += count;
          continue;
        }
        const byte = bytes[offset++];
        header[used++] = byte;
        if (used === 1) {
          idWidth = Math.clz32(byte) - 23; // Leading zero bits in this octet, plus the marker.
          if (idWidth > 4) throw invalid();
        }
        if (used <= idWidth) {
          if (first && used === idWidth) {
            if (idWidth !== 4 || new DataView(header.buffer).getUint32(0) !== 0x1a45dfa3) throw invalid();
            first = false;
          }
          continue;
        }
        if (used === idWidth + 1) {
          sizeWidth = Math.clz32(byte) - 23;
          if (sizeWidth > 8) throw invalid();
        }
        if (used < idWidth + sizeWidth) continue;
        const mask = 255 >>> sizeWidth;
        let size = header[idWidth] & mask, unknown = size === mask;
        for (let i = idWidth + 1; i < used; i++) {
          size = size * 256 + header[i];
          unknown = unknown && header[i] === 255;
        }
        remaining = unknown ? 0 : size;
        used = 0;
      }
    },
    finish() {
      if (used || remaining) throw new Error('取得した' + label + 'の末尾データが不足しています。');
    }
  };
}
