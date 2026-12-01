// Runs in the isolated world of the selected video document.
(() => {
  if (globalThis.embeddedVideoSaverRecorder) return;
  globalThis.embeddedVideoSaverRecorder = true;
  const busy = new WeakSet();
  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'embedded-video-record' || port.sender?.id !== chrome.runtime.id) return;
    let video, selectedSource, stream, recorder, mimeType, ack, queue = Promise.resolve();
    let closed = false, starting = false, ownsVideo = false, buffered = 0, bytes = 0;
    let finishing = false, pausedByPlayer = false, interruption = '';
    const sourceTrackIds = new Set();
    const events = new AbortController();
    const on = (target, event, listener) => target.addEventListener(event, listener, { signal: events.signal });

    function cleanup() {
      if (closed) return;
      closed = true;
      events.abort();
      ack?.();
      if (recorder && recorder.state !== 'inactive') recorder.stop();
      for (const track of selectedSource?.getTracks?.() || []) sourceTrackIds.add(track.id);
      for (const track of stream?.getTracks() || []) {
        if (!sourceTrackIds.has(track.id)) track.stop();
      }
      if (ownsVideo) busy.delete(video);
    }
    function fail(reason) {
      if (closed) return;
      port.postMessage({ type: 'error', text: reason });
      cleanup();
    }
    function asBase64(blob) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });
    }
    async function sendBlob(blob) {
      for (let i = 0; i < blob.size && !closed; i += 256 * 1024) {
        const b64 = await asBase64(blob.slice(i, i + 256 * 1024));
        if (closed) return;
        const written = new Promise(resolve => { ack = resolve; });
        port.postMessage({ type: 'data', b64 });
        await written;
        ack = null;
      }
      bytes += blob.size;
      buffered -= blob.size;
    }
    function finish() {
      if (!recorder) { fail('録画開始前に停止しました。'); return; }
      if (!checkRecordingSource()) return;
      finishing = true;
      if (recorder.state !== 'inactive') recorder.stop();
    }
    function sameSource() {
      if (!video?.isConnected) return false;
      const source = video.srcObject || video.currentSrc;
      // Chrome can expose another wrapper for the same MediaStream across events.
      return source === selectedSource || (source?.id && source.id === selectedSource?.id);
    }
    const sourceChanged = () => fail('動画が切り替わりました。動画ページで再検出してください。');
    function checkRecordingSource() {
      if (closed) return false;
      if (finishing || sameSource()) return true;
      if (!pausedByPlayer) { sourceChanged(); return false; }
      // A paused recorder has not captured the replacement. Flush its original footage.
      interruption = '一時停止中に元の動画が切り替わったため、切り替わる前までを取得しました。';
      finishing = true;
      if (recorder.state !== 'inactive') recorder.stop();
      return true;
    }
    function start() {
      if (closed || recorder) return;
      if (!sameSource()) { sourceChanged(); return; }
      try {
        if (video.mediaKeys) throw new Error('DRMで保護された動画は録画できません。');
        // For a MediaStream player Chrome can lend captureStream() the page's original tracks.
        for (const track of selectedSource?.getTracks?.() || []) sourceTrackIds.add(track.id);
        stream = video.captureStream();
        if (!stream.getVideoTracks().length) throw new Error('映像を取得できません。動画を再生してから再検出してください。');
        if (!mimeType || !MediaRecorder.isTypeSupported(mimeType)) throw new Error('この録画形式を利用できません。保存画面で別の形式を選んでください。');
        recorder = new MediaRecorder(stream, { mimeType });
        on(recorder, 'dataavailable', ({ data }) => {
          if (!checkRecordingSource() || !data.size) return;
          buffered += data.size;
          if (buffered > 32 * 1024 * 1024) { fail('ディスクへの書き込みが録画に追いつかず、中止しました。'); return; }
          queue = queue.then(() => sendBlob(data)).catch(() => fail('録画データを転送できませんでした。'));
        });
        on(recorder, 'error', () => fail('ブラウザーがこの動画の録画を終了しました。'));
        on(recorder, 'stop', async () => {
          if (!checkRecordingSource()) return;
          finishing = true;
          await queue;
          if (closed) return;
          if (!bytes) { fail('録画できる映像がありませんでした。'); return; }
          port.postMessage({ type: 'end', interruption });
          cleanup();
        });
        on(video, 'pause', () => {
          if (checkRecordingSource() && !finishing && !video.ended && recorder.state === 'recording') {
            recorder.pause();
            pausedByPlayer = true;
            port.postMessage({ type: 'state', text: '一時停止中です。動画の再生を再開すると録画も続きます。' });
          }
        });
        on(video, 'playing', () => {
          if (checkRecordingSource() && !finishing && recorder.state === 'paused') {
            recorder.resume();
            pausedByPlayer = false;
            port.postMessage({ type: 'state', text: '録画中です。動画の終了時、または手動で停止した時点まで録画します。' });
          }
        });
        on(video, 'ended', finish);
        on(video, 'loadedmetadata', checkRecordingSource);
        on(video, 'emptied', finish);
        recorder.start(1000);
        port.postMessage({ type: 'state', text: '録画中です。動画の終了時、または手動で停止した時点まで録画します。' });
      } catch (error) {
        fail(error.name === 'SecurityError' ? 'この配信元の映像はブラウザーの保護により録画できません。' : error.message);
      }
    }
    function select(id) {
      const targets = globalThis.embeddedVideoSaverTargets;
      video = targets?.elements.get(id);
      const target = video && targets.ids?.get(video);
      selectedSource = target?.source ?? (video?.srcObject || video?.currentSrc);
      if (!sameSource()) { sourceChanged(); return; }
      if (busy.has(video)) { fail('この動画は別の保存画面で録画中です。'); return; }
      if (video.mediaKeys) { fail('DRMで保護された動画は録画できません。'); return; }
      busy.add(video);
      ownsVideo = true;
      on(video, 'error', () => fail('元の動画で再生エラーが発生したため録画を中止しました。'));
      on(video, 'encrypted', () => fail('暗号化された映像を検出したため録画を中止しました。'));
      on(video, 'waitingforkey', () => fail('保護された映像を検出したため録画を中止しました。'));
      if (video.paused || video.ended || video.readyState < 2) {
        on(video, 'loadedmetadata', () => { if (!recorder && !sameSource()) sourceChanged(); });
        on(video, 'playing', start);
        port.postMessage({ type: 'state', text: '動画のタブで再生を開始してください。再生と同時に録画が始まります。' });
      } else start();
    }
    port.onMessage.addListener(msg => {
      if (closed) return;
      if (msg.type === 'ack') ack?.();
      else if (msg.type === 'stop') finish();
      else if (msg.type === 'start' && !starting) { starting = true; mimeType = msg.mimeType || 'video/webm'; select(msg.id); }
    });
    port.onDisconnect.addListener(cleanup);
  });
})()
