import { incompletePart } from './mp4-boxes.mjs';

// Packed audio can contain timestamp tags as well as AAC frames. Keep just the
// current header, even when a tag or frame spans several network reads.
export function packedAudioReader(onTag,onFrame) {
  const header = new Uint8Array(10);
  let used = 0, remaining = 0, frames = 0, position = 0;
  return {
    push(bytes) {
      let offset = 0;
      while (offset < bytes.length) {
        if (remaining) {
          const count = Math.min(remaining, bytes.length - offset);
          remaining -= count;
          offset += count;
          continue;
        }
        if (!used) header[used++] = bytes[offset++];
        const tag = header[0] === 0x49;
        if (!tag && header[0] !== 0xff) throw incompletePart();
        const headerSize = tag ? 10 : 7;
        const count = Math.min(headerSize - used, bytes.length - offset);
        header.set(bytes.subarray(offset, offset + count), used);
        used += count;
        offset += count;
        if (used < headerSize) continue;
        if (tag) {
          if (header[1] !== 0x44 || header[2] !== 0x33 || header.subarray(6,10).some(n => n >= 128)) throw incompletePart();
          remaining = (header[6] << 21) | (header[7] << 14) | (header[8] << 7) | header[9];
          if (header[3] === 4 && (header[5] & 0x10)) remaining += 10; // ID3v2.4 footer
          onTag?.(position+offset-headerSize,position+offset+remaining,frames);
        } else {
          const frameSize = ((header[3] & 3) << 11) | (header[4] << 3) | (header[5] >> 5);
          const minimum = (header[1] & 1) ? 7 : 9; // Includes the optional CRC.
          if ((header[1] & 0xf6) !== 0xf0 || frameSize < minimum) throw incompletePart();
          remaining = frameSize - headerSize;
          if (frameSize > minimum) {
            onFrame?.(header);
            frames++;
          }
        }
        used = 0;
      }
      position += bytes.length;
    },
    finish() { if (!frames || used || remaining) throw incompletePart(); return frames; }
  };
}

export function mpegSegmentReader(allowPackedAudio) {
  let total = 0, audio;
  return {
    push(bytes) {
      if (!bytes.length) return;
      if (!total && bytes[0] !== 0x47) {
        if (!allowPackedAudio || (bytes[0] !== 0xff && bytes[0] !== 0x49)) {
          throw Object.assign(new Error('受信データが想定する動画形式と一致しません。保存を中止しました。'),{invalidMedia:true});
        }
        audio = packedAudioReader();
      }
      if (audio) audio.push(bytes);
      else {
        const firstSync = (188 - total % 188) % 188;
        for (let i = firstSync; i < bytes.length; i += 188) {
          if (bytes[i] !== 0x47) throw incompletePart();
        }
      }
      total += bytes.length;
    },
    finish() {
      if (audio) audio.finish();
      else if (!total || total % 188) throw incompletePart();
    }
  };
}
