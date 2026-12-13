const encoder = new TextEncoder();
const missing = '（欠損あり）', partial = '（一部）';

function fitName(stem, ending) {
  // Reserve room for the marker, duplicate number and extension. encodeInto
  // consumes only whole Unicode characters that fit in the remaining bytes.
  const budget = 255 - encoder.encode(ending).length;
  const {read} = encoder.encodeInto(stem,new Uint8Array(budget));
  if (read === stem.length) return stem + ending;
  return (stem.slice(0,read).replace(/[ .]+$/g,'') || '動画') + ending;
}

export function safeName(label, extension, output = {}) {
  let stem = (label || '動画').normalize('NFC').trimEnd().replace(/\.(?:m3u8|mpd|mp4|webm|ogv|mov|m4v|mkv|mpg|mpeg|avi|3gp|ts)$/i, '');
  stem = stem.replace(/[<>:"/\\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '_').trim();
  stem = [...stem].slice(0, 64).join('').replace(/^[ .]+|[ .]+$/g, '') || '動画';
  // Windows checks the first component after trimming spaces before its dot.
  if (/^(?:con|conin\$|conout\$|prn|aux|nul|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(stem)) stem = '_' + stem;
  const marker = output.omittedRanges?.length ? missing : output.interruption ? partial : '';
  return fitName(stem,marker + '.' + extension);
}

export function numberedName(filename, number) {
  const dot = filename.lastIndexOf('.');
  const stem = dot > 0 ? filename.slice(0,dot) : filename;
  const extension = dot > 0 ? filename.slice(dot) : '';
  const marker = [missing,partial].find(tag => stem.endsWith(tag)) || '';
  const ordinal = number > 1 ? ' (' + number + ')' : '';
  return fitName(stem.slice(0,stem.length-marker.length),marker + ordinal + extension);
}
