import assert from 'node:assert/strict';
import { seedFolderSetting } from './folder-presets.mjs';

const panelSelector = '[data-embedded-video-download]';

export async function testSourceFolderPermission({context,base,top,worker,startFromToolbar,panelView,clickPanel,expectTabIcon,until,bytes}) {
  const folder = '許可範囲テスト', control = await context.newPage();
  const sources = [await context.newPage(),await context.newPage()], ids = [];
  const permissionPages = () => context.pages().filter(p => p.url().startsWith(base+'/folder-permission.html?'));
  const opened = new Set();
  const watch = page => page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) opened.add(frame.url().split('?')[0]);
  });
  context.on('page',watch);
  try {
    await control.goto(base+'/transfer.html');
    await worker.evaluate(seedFolderSetting,{name:folder});
    await control.evaluate(() => {
      localStorage.setItem('fixture-folder-prompt','1');
      return new Promise(held => { void navigator.locks.request('embedded-video-saver/export/0',
        () => new Promise(release => { window.releaseSourceWriter = release; held(); })); });
    });
    await worker.evaluate(async name => {
      const native = FileSystemDirectoryHandle.prototype.queryPermission;
      globalThis.restoreSourceGrant = () => { FileSystemDirectoryHandle.prototype.queryPermission = native; };
      await chrome.storage.session.set({fixtureSourcePrompt:true});
      FileSystemDirectoryHandle.prototype.queryPermission = async function(options) {
        if (this.name === name && (await chrome.storage.session.get('fixtureSourcePrompt')).fixtureSourcePrompt) return 'prompt';
        return native.call(this,options);
      };
    },folder);
    for (const [i,page] of sources.entries()) {
      await page.goto(top+'/file-watch?case=source-folder-'+i);
      ids[i] = await worker.evaluate(async url => (await chrome.tabs.query({url}))[0].id,page.url());
      await startFromToolbar(page,ids[i]);
      await page.waitForFunction(() => document.title.startsWith('自動保存の順番待ち'));
      await expectTabIcon(ids[i],'queued');
    }
    await control.evaluate(() => releaseSourceWriter());
    for (const [i,page] of sources.entries()) {
      await page.waitForFunction(() => document.title.startsWith('保存先の許可待ち'));
      await expectTabIcon(ids[i],'folderPermission');
      assert.ok((await panelView(ids[i],'保存先を許可')).point);
    }
    await panelView(ids[0],'保存先を許可',true);
    assert.equal(permissionPages().length,0,'a synthetic source click cannot request filesystem permission');
    const open = async () => {
      await clickPanel(sources[0],ids[0],'保存先を許可');
      await until(() => permissionPages().length === 1,'one permission window for this video');
      const grant = permissionPages()[0];
      await grant.locator('#grant').waitFor();
      return grant;
    };
    let grant = await open();
    assert.equal(await grant.evaluate(async () => (await chrome.windows.getCurrent()).type),'popup');
    assert.ok((await grant.locator('#status').textContent()).includes(folder));
    await clickPanel(sources[0],ids[0],'保存先を許可');
    await grant.waitForFunction(() => document.hasFocus());
    assert.deepEqual(permissionPages(),[grant],'repeat clicks focus the same permission window');
    await grant.evaluate(() => {
      FileSystemDirectoryHandle.prototype.requestPermission = async () => 'denied';
    });
    await grant.locator('#grant').click();
    await grant.locator('#status').filter({hasText:'保存待ち'}).waitFor();
    await grant.close();
    assert.ok((await panelView(ids[0],'保存先を許可')).point);

    // Simulate a preset change while Chrome's permission prompt is open, before
    // the worker receives the folder-settings notification. The old click cannot save to either folder.
    grant = await open();
    await grant.evaluate(() => {
      FileSystemDirectoryHandle.prototype.requestPermission = () => new Promise(resolve => { window.finishPrompt = resolve; });
    });
    await grant.locator('#grant').click();
    await grant.waitForFunction(() => typeof window.finishPrompt === 'function');
    await control.evaluate(async () => {
      const {getFolderSettings,registerSaveFolder,selectSaveFolder} = await import('./save-folder.mjs');
      const second = await (await navigator.storage.getDirectory()).getDirectoryHandle('変更先',{create:true});
      await registerSaveFolder('normal',second);
      const settings = await getFolderSettings('normal');
      await selectSaveFolder('normal',settings.slots.find(slot => slot?.handle.name === '変更先').id);
    });
    await grant.evaluate(() => finishPrompt('granted'));
    await grant.locator('#status').filter({hasText:'設定が変わりました'}).waitFor();
    await expectTabIcon(ids[0],'folderPermission');
    assert.equal(await control.evaluate(async () => {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('変更先');
      return (await Array.fromAsync(dir.keys())).length;
    }),0);
    await grant.close();
    await control.evaluate(async () => (await import('./save-folder.mjs')).selectSaveFolder('normal','legacy'));

    // Grant the real test directory in a trusted click. Closing the helper or granting
    // one job must leave the staged video in another source tab intact.
    grant = await open();
    const url = new URL(grant.url());
    const message = {op:'folder-granted',id:url.searchParams.get('id'),run:url.searchParams.get('run'),folderId:url.searchParams.get('folder')};
    assert.equal((await control.evaluate(msg => chrome.runtime.sendMessage(msg),message)).value,false,'another extension page cannot confirm this grant');
    await grant.evaluate(() => {
      const native = FileSystemDirectoryHandle.prototype.requestPermission;
      FileSystemDirectoryHandle.prototype.requestPermission = async function(options) {
        if (!navigator.userActivation.isActive || options.mode !== 'readwrite') throw Error('Expected a readwrite permission click');
        const result = await native.call(this,options);
        if (result === 'granted') {
          localStorage.removeItem('fixture-folder-prompt');
          await chrome.storage.session.remove('fixtureSourcePrompt');
        }
        return result;
      };
    });
    await grant.locator('#grant').click();
    await sources[0].waitForFunction(() => document.title.startsWith('保存済み'));
    await until(() => permissionPages().length === 0,'the grant window to close');
    await expectTabIcon(ids[0],'saved');
    await expectTabIcon(ids[1],'folderPermission');
    await clickPanel(sources[1],ids[1],'保存先を許可');
    await sources[1].waitForFunction(() => document.title.startsWith('保存済み'));
    assert.equal(await control.evaluate(async name => {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(name);
      return (await Array.fromAsync(dir.keys())).filter(name => name.startsWith('clip')).length;
    },folder),2,'one file per source');
    for (const filename of ['clip.mp4','clip (2).mp4']) {
      const data = await control.evaluate(async ({folder,filename}) => {
        const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(folder);
        return [...new Uint8Array(await (await (await dir.getFileHandle(filename)).getFile()).arrayBuffer())];
      },{folder,filename});
      assert.deepEqual(Buffer.from(data),bytes);
    }
    assert.ok(!opened.has(base+'/manager.html'),'granting from the original tab never opens the list or queue');
    console.log('source tabs show separate queue and permission icons; deny, refocus, grant and already-granted paths preserve both videos');
  } finally {
    context.off('page',watch);
    await control.evaluate(() => { window.releaseSourceWriter?.(); localStorage.removeItem('fixture-folder-prompt'); }).catch(() => {});
    await worker.evaluate(async () => { globalThis.restoreSourceGrant?.(); delete globalThis.restoreSourceGrant; await chrome.storage.session.remove('fixtureSourcePrompt'); });
    await Promise.all([...permissionPages(),...sources,control].map(page => page.close()));
  }
}

async function readyPanel(page, name, {context,top,worker,startFromToolbar,panelView,until}) {
  await page.goto(top+'/file-watch?case='+name);
  const loaded = await page.evaluate(() => {
    const icon = document.createElement('link');
    icon.rel = 'icon'; icon.id = 'publisher-icon'; icon.media = 'screen'; icon.href = '/site-icons/player.svg';
    document.head.append(icon);
    return performance.timeOrigin;
  });
  const errors = [];
  const session = await context.newCDPSession(page);
  session.on('Runtime.exceptionThrown', ({exceptionDetails}) => errors.push(exceptionDetails.exception?.description || exceptionDetails.text));
  await session.send('Runtime.enable');
  const tabId = await worker.evaluate(async url => (await chrome.tabs.query({url}))[0].id,page.url());
  await startFromToolbar(page,tabId);
  let view;
  await until(async () => {
    view = await panelView(tabId,'キューを開く');
    return view?.label === '保存待ち' && view.point;
  },'ready source panel');
  await page.waitForFunction(() => document.querySelector('#publisher-icon').media === 'not all');
  return {tabId,loaded,view,errors};
}

async function assertReleased(page, {loaded,errors}, until) {
  await until(async () => errors.length || !(await page.locator(panelSelector).count()),'expired panel to release its controls');
  assert.deepEqual(errors,[],'an expired panel must not raise an uncaught error');
  assert.equal(await page.title(),'Local file');
  assert.equal(await page.locator('#publisher-icon').getAttribute('media'),'screen');
  assert.equal(await page.evaluate(() => performance.timeOrigin),loaded,'keep the video document open');
}

export async function testSourcePanelConnection(fixture) {
  const {context,worker,panelView,until} = fixture;
  const page = await context.newPage();
  try {
    const ready = await readyPanel(page,'panelconnection',fixture);
    const {tabId,view} = ready;
    // A transport failure while the extension is still installed leaves the action available.
    await worker.evaluate(tabId => chrome.scripting.executeScript({target:{tabId},func:() => {
      chrome.runtime.sendMessage = () => Promise.reject(Error('fixture delivery failed'));
    }}),tabId);
    await page.mouse.click(view.point.x,view.point.y);
    await until(async () => (await panelView(tabId))?.hint !== view.hint,'delivery failure to be shown');
    assert.ok((await panelView(tabId,'キューを開く'))?.point);
    // Some Chrome versions remove the runtime binding altogether from an obsolete world.
    await worker.evaluate(tabId => chrome.scripting.executeScript({target:{tabId},func:() => { globalThis.chrome = {}; }}),tabId);
    await page.mouse.click(view.point.x,view.point.y);
    await assertReleased(page,ready,until);
    console.log('the source panel kept controls on a delivery failure and retired them when the runtime disappeared');
  } finally { await page.close(); }
}

export async function testSourcePanelReload(fixture) {
  const {context,base,worker,until,bytes} = fixture;
  const folderName = '更新テスト-'+crypto.randomUUID();
  const clicked = await context.newPage(), untouched = await context.newPage(), management = await context.newPage();
  const probe = await context.newPage();
  try {
    const first = await readyPanel(clicked,'panelreload',fixture);
    const second = await readyPanel(untouched,'panelreattach',fixture);
    const extensionId = new URL(worker.url()).host;
    await management.goto('chrome://extensions/?id='+extensionId);
    await management.evaluate(() => chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode:true}));
    await management.waitForFunction(async () => (await chrome.developerPrivate.getProfileConfiguration()).inDeveloperMode);
    await clicked.bringToFront();
    const {point} = await fixture.panelView(first.tabId,'キューを開く');
    await worker.evaluate(() => chrome.storage.session.set({fixtureBeforeReload:true}));
    await management.evaluate(id => new Promise((resolve,reject) => chrome.developerPrivate.reload(id,{failQuietly:true},() => {
      const error = chrome.runtime.lastError;
      if (error) reject(Error(error.message)); else resolve();
    })),extensionId);
    await until(async () => {
      try { await probe.goto(base+'/transfer.html'); }
      catch (error) { if (error.message.includes('ERR_BLOCKED_BY_CLIENT')) return false; throw error; }
      return await probe.evaluate(async () => !(await chrome.storage.session.get('fixtureBeforeReload')).fixtureBeforeReload);
    },'the new extension session to accept requests');
    await clicked.mouse.click(point.x,point.y);
    await assertReleased(clicked,first,until);

    // Run a real scan while the other source tab remains in the background.
    await probe.goto(base+'/popup.html?tab='+second.tabId);
    const acquire = probe.locator('#files button');
    await acquire.waitFor();
    await assertReleased(untouched,second,until);
    await probe.evaluate(seedFolderSetting,{name:folderName});
    await acquire.click();
    await untouched.waitForFunction(() => document.title === '保存済み · Local file');
    const saved = await probe.evaluate(async name => {
      const root = await navigator.storage.getDirectory(), dir = await root.getDirectoryHandle(name);
      const names = [];
      for await (const name of dir.keys()) names.push(name);
      const file = await (await dir.getFileHandle('clip.mp4')).getFile();
      return {names,data:[...new Uint8Array(await file.arrayBuffer())]};
    },folderName);
    assert.deepEqual(saved.names,['clip.mp4']);
    assert.deepEqual(Buffer.from(saved.data),bytes);
    assert.deepEqual(second.errors,[]);
    assert.equal(await untouched.evaluate(() => performance.timeOrigin),second.loaded);
    console.log('after a real extension reload both old panels released their title and icon, and the unchanged source tab saved the complete MP4 once');
  } finally { await Promise.all([clicked.close(),untouched.close(),management.close(),probe.close()]); }
}
