import assert from 'node:assert/strict';
import test from 'node:test';
import { hostPattern, safeName, timeLabel, videosFrom, providerHints } from '../extension/media.mjs';
import { canCheckBodyLength } from '../extension/http-body.mjs';
import { parsePlaylist } from '../extension/hls.mjs';

const base = 'https://cdn.example/a/master.m3u8?token=demo';
const parse = text => parsePlaylist('#EXTM3U\n' + text, base);

test('byte-length checks distinguish decoded responses from a filtered or older player response', () => {
  const check = (type, headers, fromPlayer) => canCheckBodyLength({type,headers:new Headers(headers),fromPlayer});
  assert.equal(check('basic',{}), true);
  assert.equal(check('basic',{'Content-Encoding':'gzip'}), false);
  assert.equal(check('cors',{'Content-Length':'100'}), false);
  assert.equal(check('cors',{'Content-Encoding':'identity'}), true);
  assert.equal(check(undefined,{},true), false);
});

test('multiple comments between a video variant and its URI keep the selected audio group', () => {
  const tags = '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",DEFAULT=YES,URI="audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=100,AUDIO="a"\n';
  const {variant} = parse(tags + '# label\n\n# another label\nvideo.m3u8');
  assert.equal(variant.url,new URL('video.m3u8',base).href);
  assert.equal(variant.audio.url,new URL('audio.m3u8',base).href);
  assert.throws(() => parse(tags + '# no URI\n#EXT-X-STREAM-INF:BANDWIDTH=50\nother.m3u8'),/配信URL/);
});

test('HTML video sources retain signed URLs and deduplicate across reports', () => {
  const url = 'https://cdn.example/clip?key=a%2Fb';
  const { videos, dash } = videosFrom([
    { url, source: 'video', label: 'テスト', width: 1280, height: 720 },
    { url, source: 'video', type: 'video/webm; codecs=vp8' },
    { url: 'https://cdn.example/clip.mpd', source: 'resource' },
    { url: 'https://cdn.example/manifest', source: 'video' },
    { url: 'https://cdn.example/manifest', source: 'resource', type: 'application/dash+xml' },
    { url: 'https://cdn.example/001.m4s', source: 'video' },
    { url: 'https://cdn.example/player', source: 'meta' }
  ]);
  assert.equal(videos.length, 1);
  assert.deepEqual([videos[0].url, videos[0].label, videos[0].extension, videos[0].width, dash], [url, 'テスト', 'webm', 1280, true]);
});

test('duplicate metadata and player reports keep the duration and resolution of the loaded video', () => {
  const url = 'https://example.test/clip.webm';
  const reports = [{url,source:'meta'},{url,source:'video',duration:60,width:1280,height:720}];
  for (const items of [reports,[...reports].reverse()]) {
    const {videos} = videosFrom(items,'clip');
    assert.equal(videos.length,1);
    assert.deepEqual([videos[0].duration,videos[0].width,videos[0].height],[60,1280,720]);
  }
});

test('media fragments and live reload directives do not split candidates or change the remaining query bytes', () => {
  const base = 'https://example.test/view.m3u8?sig=a%2Bb&x=1&x=2';
  const file = 'https://example.test/clip.mp4?id=1';
  const {videos} = videosFrom([{url:base+'&_HLS_msn=17#t=0',source:'resource'},
    {url:base+'#player?lang=en',source:'video',width:1280,height:720},
    {url:file+'#t=15',source:'video',duration:60},{url:file,source:'meta'},
    {url:file.replace('id=1','id=2'),source:'video'}]);
  assert.deepEqual(videos.map(v=>v.url),[base,file,'https://example.test/clip.mp4?id=2']);
  assert.equal(videos[0].width,1280);
  assert.equal(videos[1].duration,60);
});

test('download filenames are valid on Windows and retain Japanese', () => {
  assert.equal(safeName('..CON.mp4', 'mp4'), '_CON.mp4');
  assert.equal(safeName('動画/第一話?.m3u8', 'ts'), '動画_第一話_.ts');
  assert.equal(timeLabel(3672.3), '1:01:12');
  assert.equal(hostPattern('http://localhost:8080/foo'), 'http://localhost/*');
  assert.throws(() => hostPattern('file:///secret'));
  assert.equal(providerHints(['https://notyoutube.com', 'https://player.vimeo.com/video/1']).length, 1);
});

test('safe filenames preserve Japanese titles, remove a padded extension and escape numbered Windows devices', () => {
  assert.equal(safeName('  星空の記録.MP4　','mp4'),'星空の記録.mp4');
  for (const digit of ['¹','²','³']) {
    assert.equal(safeName('COM'+digit+'.予告.mp4','mp4'),'_COM'+digit+'.予告.mp4');
    assert.equal(safeName('lpt'+digit,'mp4'),'_lpt'+digit+'.mp4');
  }
  assert.equal(safeName('COM²の記録','mp4'),'COM²の記録.mp4');
});

test('Windows device names remain reserved with spaces before the first dot or another suffix', () => {
  for (const stem of ['CON .trailer','nul  .part','LPT1 .予告','aux  ...foo','CONIN$.part','conout$']) {
    assert.equal(safeName(stem+'.mp4','mp4'),'_'+stem+'.mp4');
  }
  assert.equal(safeName('... CON.mp4','mp4'),'_CON.mp4');
  assert.equal(safeName('COM2 番組.予告.mp4','mp4'),'COM2 番組.予告.mp4');
  assert.equal(safeName('CONIN 予告.mp4','mp4'),'CONIN 予告.mp4');
});

test('HLS master selects the highest video variant and the default audio from its group', () => {
  const master = parse('#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="other",DEFAULT=YES,URI="wrong.m3u8"\n' +
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",AUTOSELECT=YES,URI="en.m3u8"\n' +
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="日本語",DEFAULT=YES,URI="ja.m3u8?sig=a%2Fb"\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=9000,RESOLUTION=1920x1080,AUDIO="audio"\nvideo.m3u8\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=10,CODECS="mp4a.40.2"\naudio-only.m3u8\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=50,RESOLUTION=640x360\nlow.m3u8\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=90,RESOLUTION=1280x720\nhigh.m3u8?sig=a%2Fb');
  assert.equal(master.variant.url, 'https://cdn.example/a/video.m3u8');
  assert.equal(master.variant.resolution, '1920x1080');
  assert.equal(master.variant.audio.url, 'https://cdn.example/a/ja.m3u8?sig=a%2Fb');
  assert.equal(master.variant.audio.name, '日本語');
  assert.ok(master.members.has('https://cdn.example/a/en.m3u8'));
  const mixed = parse('#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="g",URI="alt.m3u8"\n' +
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="g",DEFAULT=YES,NAME="Main"\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=10,AUDIO="g"\nmuxed.m3u8');
  assert.equal(mixed.variant.audio, undefined);
});

test('fragmented MP4 keeps the init section and consecutive byte ranges', () => {
  const plan = parse('#EXT-X-MAP:URI="movie.mp4",BYTERANGE="100@0"\n#EXTINF:1,\n#EXT-X-BYTERANGE:20@100\nmovie.mp4\n#EXTINF:2,\n#EXT-X-BYTERANGE:21\nmovie.mp4\n#EXT-X-ENDLIST');
  assert.deepEqual([plan.init.start, plan.init.end, plan.parts[1].start, plan.parts[1].end, plan.duration, plan.extension], [0, 99, 120, 140, 3, 'mp4']);
});

test('incomplete, encrypted, unresolved and discontinuous playlists stop explicitly', () => {
  const vod = '#EXTINF:1,\nv.ts\n#EXT-X-ENDLIST';
  for (const text of [
    '#EXTINF:1,\nv.ts', '#EXT-X-KEY:METHOD=AES-128,URI="key"\n' + vod,
    '#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="key"\n' + vod,
    '#EXTINF:1,\na.ts\n#EXT-X-DISCONTINUITY\n' + vod, '#EXT-X-GAP\n' + vod,
    '#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="missing"\nv.m3u8',
    '#EXTINF:1,\n#EXT-X-BYTERANGE:10\nv.mp4\n#EXT-X-ENDLIST', '#EXTINF:1,\n#EXT-X-ENDLIST',
    '#EXTINF:1,\nfile:///outside.ts\n#EXT-X-ENDLIST'
  ]) assert.throws(() => parse(text), text);
  assert.equal(parse('#EXT-X-KEY:METHOD=NONE\n' + vod).extension, 'ts');
});
