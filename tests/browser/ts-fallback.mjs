import assert from 'node:assert/strict';
import { seedFolderSetting } from './folder-presets.mjs';
import { checkChangedPlayback } from './mp4-playback.mjs';
import { changedArchives } from '../ts-changes.mjs';
import { tailArchives, testTail } from './ts-tail.mjs';

const spaceCases = ['spacefolder','spacetemporary'];
export const tsCases = ['tsstop','tsmanual','tsaskyes','tsaskno','tsauto','tsnative','tshealthy','shortplaylist','shortpacket','packetsync',...spaceCases,...Object.keys(changedArchives),...Object.keys(tailArchives)];
const segmentReads = new Map();
let partialPlaylistReads = 0;
export const tsSegmentReads = mode => segmentReads.get(mode) || 0;
const archiveFor = mode => ['shortplaylist','shortpacket','packetsync'].includes(mode) ? 'tschange' : mode;

export function serveTsFixture(res, pathname, video) {
  const leaf = pathname.split('/').at(-1);
  const mode = pathname.split('/').at(-2), archive = tailArchives[mode] || changedArchives[archiveFor(mode)];
  if (leaf === 'playlist.m3u8') {
    const extra = mode === 'tshealthy' || spaceCases.includes(mode) ? '' : '#EXTINF:1,\nempty.ts\n';
    const segments = archive ? archive.map((part,i) => '#EXTINF:'+part.duration+',\n'+i+'.ts\n').join('') : '#EXTINF:1.5,\nfirst.ts\n'+extra;
    const playlist = '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:2\n'+segments+'#EXT-X-ENDLIST\n';
    // The page observes the first response, then the extension receives the same partial manifest.
    if (mode === 'shortplaylist' && ++partialPlaylistReads <= 2) {
      const prefix = playlist.slice(0,playlist.indexOf('0.ts\n')+5);
      res.writeHead(206,{'Content-Type':'application/vnd.apple.mpegurl','Cache-Control':'no-store',
        'Content-Range':`bytes 0-${prefix.length-1}/${playlist.length}`}).end(prefix);
    } else res.writeHead(200,{'Content-Type':'application/vnd.apple.mpegurl'}).end(playlist);
    return;
  }
  segmentReads.set(mode,tsSegmentReads(mode)+1);
  const packet = Buffer.alloc(188,0xff);
  packet.set([0x47,0x1f,0xff,0x10]);
  const bytes = archive ? archive[parseInt(leaf,10)].data : leaf === 'first.ts' ? video : packet;
  if (mode === 'packetsync' && leaf === '5.ts' && tsSegmentReads(mode) === 6) {
    const damaged = Buffer.from(bytes);
    assert.ok(damaged.length > 2*188);
    damaged[2*188] = 0;
    res.writeHead(200,{'Content-Type':'video/mp2t','Cache-Control':'public, max-age=3600'}).end(damaged);
    return;
  }
  if (mode === 'shortpacket' && leaf === '5.ts' && tsSegmentReads(mode) === 6) {
    res.writeHead(200,{'Content-Type':'video/mp2t','Cache-Control':'public, max-age=3600'}).end(bytes.subarray(0,53));
    return;
  }
  const headers = {'Content-Type':'video/mp2t','Content-Length':bytes.length};
  if (mode === 'shortplaylist') headers['Content-Range'] = `bytes 0-${bytes.length-1}/${bytes.length}`;
  res.writeHead(mode === 'shortplaylist' ? 206 : 200,headers).end(bytes);
}

export async function testTsFallback({mode,context,base,top,worker,until,startFromToolbar,panelView,clickPanel,nextQueue,bytes,useChromeFilename,lastNative,downloadCount}) {
  if (tailArchives[mode]) return testTail({mode,context,base,top,worker,until,startFromToolbar,reads:tsSegmentReads});
  const index = await context.newPage(), src = await context.newPage();
  const media = top+'/ts-fallback/'+mode+'/playlist.m3u8';
  const native = mode === 'tsnative', manual = mode === 'tsmanual' || native;
  const space = spaceCases.includes(mode), temporary = mode === 'spacetemporary';
  const archiveCase = archiveFor(mode);
  const changed = !!changedArchives[archiveCase], healthy = mode === 'tshealthy' || changed || space, folder = 'TS-'+mode;
  const policy = space || ['tsauto','tsnative','tshealthy'].includes(mode) ? 'auto' : mode.startsWith('tsask') ? 'ask' : 'stop';
  const downloaded = await downloadCount();
  const packet = Buffer.alloc(188,0xff); packet.set([0x47,0x1f,0xff,0x10]);
  const expected = Buffer.concat([bytes,packet]);
  let queue;
  try {
    if (!manual && !temporary) await worker.evaluate(seedFolderSetting,{name:folder});
    await index.goto(base+'/manager.html');
    if (space) await index.evaluate(name => localStorage.setItem('fixture-no-space',name),temporary ? 'export' : '.mp4');
    if (policy !== 'stop') {
      await index.locator('#ts-fallback').selectOption(policy);
      await index.reload();
      await until(async () => (await index.locator('#ts-fallback').inputValue()) === policy,'fallback preference to survive reloading the list');
    }
    let tabId;
    if (manual) {
      if (native) {
        await useChromeFilename(true);
        await worker.evaluate(() => {
          const download = chrome.downloads.download;
          chrome.downloads.download = async options => {
            const response = await fetch(options.url);
            globalThis.tsDownloadMime = response.headers.get('content-type');
            await response.body?.cancel();
            return download(options);
          };
        });
      }
      const opened = nextQueue();
      await index.evaluate(async ({url,label}) => (await import('./jobs.mjs')).openTransfer({kind:'hls',label,url}),{url:media,label:mode});
      queue = await opened;
      await queue.locator('#phase[data-state="ready"]').waitFor();
      await queue.evaluate(() => { window.showSaveFilePicker = () => { window.unexpectedPicker = true; throw Error('Premature MP4 filename prompt'); }; });
      await queue.locator('#save').click();
    } else {
      await src.goto(top+'/watch?case='+mode);
      await src.evaluate(async ({url,name}) => {document.title = name; await (await fetch(url)).text();},{url:media,name:mode});
      tabId = await worker.evaluate(async url => (await chrome.tabs.query({url}))[0].id,src.url());
      await startFromToolbar(src,tabId);
    }
    const row = index.locator('#list li').filter({hasText:mode});
    if (space) {
      if (temporary) {
        await row.getByRole('button',{name:'保存',exact:true}).waitFor();
        await clickPanel(src,tabId,'保存');
      }
      const warning = row.locator('[data-state="ready"][data-space]');
      await warning.waitFor();
      assert.equal(await warning.innerText(),'空き容量不足で保存できません');
      const reason = temporary ? 'Chromeの一時保存領域' : '保存先「'+folder+'」';
      assert.ok((await row.innerText()).includes(reason));
      await until(async () => (await panelView(tabId))?.buttons.includes('保存を再試行'),'source panel retry');
      const panel = await panelView(tabId);
      assert.equal(panel.label,await warning.innerText());
      assert.ok(panel.hint.includes(reason) && panel.hint.includes('取得済みの動画は残っています'));
      assert.doesNotMatch(panel.hint,/quota|FILE_NO_SPACE/i);
      // A failed destination write must keep the complete input. Retry on a good drive.
      const retry = row.getByRole('button',{name:'保存を再試行',exact:true});
      await retry.waitFor();
      if (temporary) {
        await worker.evaluate(seedFolderSetting,{name:folder});
        await retry.click();
      } else {
        const opened = nextQueue();
        await clickPanel(src,tabId,'キューを開く');
        queue = await opened;
        await queue.locator('#phase[data-space]').waitFor();
        assert.equal(await queue.locator('#phase').innerText(),panel.label);
        assert.ok((await queue.locator('#status').innerText()).includes(reason));
        await clickPanel(src,tabId,'保存を再試行');
      }
    } else if (policy === 'stop' && !healthy) {
      await row.getByText(/映像も音声も読み取れませんでした|このTSの映像・音声/).first().waitFor();
      assert.match(await row.innerText(),/保存に失敗しました/);
      assert.match(await row.innerText(),/2\/2 区間目から映像も音声も読み取れませんでした/);
      assert.equal(await row.getByRole('button',{name:/^(保存|TSで保存|元のTSを保存|再取得)$/}).count(),0);
      if (!manual) assert.equal((await panelView(tabId)).label,'保存に失敗しました');
    } else if (policy === 'ask') {
      await row.getByRole('button',{name:'TSで保存',exact:true}).waitFor();
      assert.match(await row.innerText(),/2\/2 区間目/);
      await index.evaluate(() => chrome.runtime.sendMessage({op:'save-ready-to-folder'}));
      const stale = await index.evaluate(async url => {
        const {page} = (await (await import('./queue.mjs')).allEntries(false)).find(entry => entry.page.job.url === url);
        return Promise.all(['save','discard'].map(action => chrome.runtime.sendMessage({op:'list-action',id:page.id,run:page.run,phase:'ready',action})));
      },media);
      assert.ok(stale.every(reply => reply.value === false),'a delayed original action cannot answer a new TS prompt');
      const name = mode === 'tsaskno' ? '保存しない' : 'TSで保存';
      assert.ok((await panelView(tabId)).buttons.includes(name));
      if (mode === 'tsaskno') { await clickPanel(src,tabId,name); await row.locator('[data-state="canceled"]').waitFor(); }
      else { await src.close(); await row.getByRole('button',{name,exact:true}).click(); }
    }
    const saved = healthy || policy === 'auto' || mode === 'tsaskyes';
    if (saved) {
      const badge = row.locator('[data-state="saved"]');
      if (healthy) {
        await row.locator('[data-state="saved"],[data-state="mergeFailed"],[data-state="failed"]').first().waitFor();
        assert.ok(await badge.count(),await row.innerText());
      }
      await badge.waitFor();
      assert.equal(await badge.innerText(),healthy ? '保存済み' : '保存済み（TS）');
      if (space) assert.equal(tsSegmentReads(mode),1,'disk-space retry must reuse the downloaded segment');
    }
    if (manual) assert.equal(await queue.evaluate(() => !!window.unexpectedPicker),false);
    assert.equal(await downloadCount(),downloaded+(native ? 1 : 0));
    if (native) {
      assert.equal(await worker.evaluate(() => globalThis.tsDownloadMime),'video/mp2t');
      assert.deepEqual(await lastNative(mode+'.ts','ts'),expected);
    }
    if (!manual) {
      const files = await index.evaluate(async name => {
        const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(name), found = [];
        for await (const handle of dir.values()) found.push([handle.name,[...new Uint8Array(await (await handle.getFile()).arrayBuffer())]]);
        return found;
      },folder);
      assert.deepEqual(files.map(f=>f[0]),saved ? [mode+(healthy ? '.mp4' : '.ts')] : []);
      if (healthy) assert.equal(Buffer.from(files[0][1]).subarray(4,8).toString(),'ftyp');
      else if (saved) assert.deepEqual(Buffer.from(files[0][1]),expected);
      if (changed) {
        assert.equal(tsSegmentReads(mode),changedArchives[archiveCase].length + (['shortpacket','packetsync'].includes(mode) ? 1 : 0),'only the damaged response is retried');
        await checkChangedPlayback(index,archiveCase,files[0][1]);
      }
    }
    const run = await index.evaluate(async media => (await (await import('./queue.mjs')).allEntries(false)).find(e=>e.page.job.url===media).page.run,media);
    await until(() => index.evaluate(async run => {
      try { await (await import('./queue-files.mjs')).getResult(run); return false; }
      catch (error) { return error.missingSpool; }
    },run),'completed or declined TS to release its temporary file');
    console.log(mode,healthy ? 'verified saved MP4 and cleanup' : 'verified TS conversion failure, disposition and cleanup');
  } finally {
    if (native) await useChromeFilename(false);
    if (space && !index.isClosed()) await index.evaluate(() => localStorage.removeItem('fixture-no-space'));
    await worker.evaluate(() => chrome.storage.local.remove('hls-ts-fallback:normal'));
    if (queue && !queue.isClosed()) await queue.close();
    if (!src.isClosed()) await src.close();
    await index.close();
  }
}
