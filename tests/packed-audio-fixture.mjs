// ID3v2.3 PRIV containing the 33-bit MPEG timestamp of the next AAC frame.
export function timestampTag(ticks) {
  const owner = Buffer.from('com.apple.streaming.transportStreamTimestamp\0');
  const bodySize = owner.length+8, tag = Buffer.alloc(20+bodySize);
  tag.write('ID3'); tag[3] = 3; tag[9] = 10+bodySize;
  tag.write('PRIV',10); tag.writeUInt32BE(bodySize,14);
  owner.copy(tag,20); tag.writeBigUInt64BE(BigInt(Math.round(ticks)) & ((1n<<33n)-1n),20+owner.length);
  return tag;
}
