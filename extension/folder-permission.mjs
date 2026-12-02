import { pagePrefix, readEntry, statusPrefix } from './queue.mjs';
import { folderLabel, getFolderSettings, selectedFolder } from './save-folder.mjs';

const params = new URLSearchParams(location.search);
const id = params.get('id'), run = params.get('run'), folderId = params.get('folder');
const tab = await chrome.tabs.getCurrent(), scope = tab.incognito ? 'private' : 'normal';
const button = document.querySelector('#grant'), status = document.querySelector('#status');
let target;
const settingsChanges = new BroadcastChannel('embedded-video-save-folder-' + scope);
settingsChanges.onmessage = async () => {
  const folder = selectedFolder(await getFolderSettings(scope));
  if (folder?.id !== folderId) window.close();
};

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id === chrome.runtime.id && msg?.op === 'locate-manager' && msg.url === location.href && msg.incognito === tab.incognito)
    reply({tabId:tab.id});
});

function waiting(state) {
  return state?.run === run && state.phase === 'ready' && state.folderPermission && state.tsFallback !== 'ask';
}

async function resume() {
  const reply = await chrome.runtime.sendMessage({op:'folder-granted', id, run, folderId});
  if (!reply?.value) throw new Error(reply?.error || 'この動画の保存状況が変わりました。元タブで確認してください。');
  window.close();
}

function notice(error) {
  status.textContent = error.message;
  button.disabled = false;
}

button.onclick = async () => {
  if (!target || button.disabled) return;
  button.disabled = true;
  try {
    // Request in the extension's top-level window, during the user's click.
    if (await target.handle.requestPermission({mode:'readwrite'}) !== 'granted') {
      throw new Error('書き込みは許可されませんでした。取得済みの動画は保存待ちです。');
    }
    await resume();
  } catch (error) {
    notice(['NotAllowedError','AbortError'].includes(error.name)
      ? new Error('書き込みは許可されませんでした。取得済みの動画は保存待ちです。') : error);
  }
};

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session') return;
  if ((changes[pagePrefix + id] && changes[pagePrefix + id].newValue?.run !== run) ||
      (changes[statusPrefix + id] && !waiting(changes[statusPrefix + id].newValue))) window.close();
});

async function load() {
  const [{page,state},settings] = await Promise.all([readEntry(id),getFolderSettings(scope)]);
  if (page?.run !== run || page.incognito !== tab.incognito || !waiting(state)) throw new Error('この動画の保存先の許可待ちは終了しました。');
  const folder = selectedFolder(settings);
  if (!folder || folder.id !== folderId) throw new Error('保存先が変更されました。元タブで現在の保存状況を確認してください。');
  document.querySelector('#video').textContent = page.title;
  status.textContent = '「' + folderLabel(settings,folder) + '」への書き込みを許可すると、この動画の保存を再開します。';
  target = folder;
  button.hidden = false;
  if (await folder.handle.queryPermission({mode:'readwrite'}) === 'granted') await resume();
  else button.focus();
}
await load().catch(notice);
