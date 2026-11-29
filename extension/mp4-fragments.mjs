import { Mp4MergeError } from './mp4-merge-error.mjs';

// mux.js emits one moof/mdat pair per track. Views let the writer order the
// pairs without copying the compressed audio or video.
export function trackFragments(bytes, find) {
  const result = [], sizes = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  let at = 0;
  for (const moof of find(bytes,['moof'])) {
    const media = moof.byteOffset - bytes.byteOffset + moof.length;
    const [header] = find(moof,['traf','tfhd']);
    if (!header || header.length < 8 || moof.byteOffset-bytes.byteOffset-8 !== at ||
        media+8 > bytes.length || sizes.getUint32(media+4) !== 0x6d646174) {
      throw new Mp4MergeError('映像・音声の区間境界を確認できません。');
    }
    const end = media + sizes.getUint32(media);
    if (end <= media+8 || end > bytes.length) throw new Mp4MergeError('映像・音声の区間の長さが不正です。');
    const id = new DataView(header.buffer,header.byteOffset,header.byteLength).getUint32(4);
    result.push({id,bytes:bytes.subarray(at,end)});
    at = end;
  }
  if (at !== bytes.length) throw new Mp4MergeError('映像・音声の区間境界を確認できません。');
  return result;
}
