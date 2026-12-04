import { acquireRun } from './acquire-run.mjs';
import { exportMime, exportName, finishMergeFailure, openExport, settleTsFailure, tsConversionFailure } from './queue-transfer.mjs';
import { dropFiles, removeExport, runLock, spool } from './queue-files.mjs';
import { acquireSaveSlot, commitStatus, DestinationChangedError, folderLabel, getFolderSettings, selectedFolder, reserveDestination, removeEmptyReservation, saveProgress, saveWaitText, storageSaveText } from './save-folder.mjs';
import { enginePlayer, host } from './engine-player.mjs';
import { matchesFolderCheck } from './queue.mjs';
import { saveSpaceWarning } from './storage-space.mjs';
import { savedDetails } from './saved-state.mjs';
import { originalTsOutput } from './ts-output.mjs';

const tasks = new Map();
let idleTimer;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
class SaveSpaceError extends Error {}

async function browserSave(file, filename, ext, rpc, signal, onWriting) {
  const blob = URL.createObjectURL(new File([file], filename, {type:exportMime(ext)}));
  try {
    signal.throwIfAborted();
    let download;
    try { download = await rpc('download', {blob,filename}); }
    catch (error) {
      // Chrome may already have accepted this exact Blob. Never start a second download to recover its ID.
      download = await rpc('download-existing',{blob});
      if (!Number.isInteger(download)) throw error;
    }
    const status = () => rpc('download-state',{download});
    let cancelSent = false;
    for (;;) {
      if (signal.aborted && !cancelSent) {
        cancelSent = true;
        await rpc('download-cancel',{download});
      }
      const item = await status().catch(status);
      if (item.state === 'complete') return;
      if (item.state !== 'in_progress') {
        if (item.error === 'USER_CANCELED' || signal.aborted) throw new DOMException('保存をキャンセルしました。','AbortError');
        throw new Error('Chromeで保存を完了できませんでした。' + (item.error || ''));
      }
      if (onWriting && !signal.aborted) { await onWriting().catch(() => {}); onWriting = null; }
      await delay(350);
    }
  } finally {
    URL.revokeObjectURL(blob);
  }
}

async function writeDestination(page, saving, ext, folder, signal, rpc, write) {
  const filename = exportName(page,saving.output,ext);
  let writer, reserved, temporary = false;
  let target = 'unknown';
  try {
    const output = await openExport(page.run,ext);
    signal.throwIfAborted();
    let file = folder ? null : output.file;
    if (!file) {
      target = folder ? 'destination' : 'temporary';
      let tempHandle;
      if (folder) {
        reserved = await reserveDestination(folder,filename,signal);
        writer = await reserved.openWriter();
      } else {
        tempHandle = await spool(page.run,'export',true);
        temporary = true;
        writer = await tempHandle.createWritable();
      }
      const duration = await output.writeTo(writer,signal,saveProgress(progress => {
        void write({...saving,progress},'saving').catch(() => {});
      }));
      if (saving.output.omittedRanges && Number.isFinite(duration)) saving.output = {...saving.output, duration};
      signal.throwIfAborted();
      target = 'unknown';
      if (folder && !await write({...saving,...commitStatus},'saving')) throw new DOMException('保存が中断しました。','AbortError');
      signal.throwIfAborted();
      target = folder ? 'destination' : 'temporary';
      if (reserved) await reserved.commit(writer);
      else await writer.close();
      writer = null;
      if (temporary) file = await tempHandle.getFile();
    }
    if (!folder) {
      target = 'unknown';
      if (!await write({...saving,saveStage:'choosing',text:'Chromeで保存先を選んでください。',progress:null},'saving')) return;
      target = 'destination';
      await browserSave(file,filename,ext,rpc,signal,() =>
        write({...saving,saveStage:null,text:storageSaveText,progress:null},'saving'));
    }
    const savedName = reserved?.name || '動画';
    reserved = null;
    return {run:page.run,phase:'saved',text:savedName + ' を保存しました。',progress:null,...savedDetails(saving),
      ...(saving.output.omittedRanges ? {omittedRanges:saving.output.omittedRanges,
        sourceDuration:saving.output.sourceDuration,duration:saving.output.duration} : {}),
      closeViewer:folder ? page.owner : null};
  } catch (error) {
    // A different writer may still own an empty file at this name.
    if (error instanceof DestinationChangedError) reserved = null;
    const warning = saveSpaceWarning(error, target, saving.destinationName);
    if (warning) throw new SaveSpaceError(warning, {cause:error});
    throw error;
  } finally {
    if (writer) await writer.abort().catch(() => {});
    if (reserved) await removeEmptyReservation(folder,reserved).catch(() => {});
    if (temporary) await removeExport(page.run).catch(() => {});
  }
}

async function save(page, ready, raw, folderOnly, tsMode, signal, rpc, write, confirmedFolderId) {
  const sourceExtension = ready.output.extension;
  ready = {...ready,folderPermission:false,spaceBlocked:false,backgroundSave:false,saveStage:null,progressDetail:null,destinationName:null};
  if (ready.output.raw && (raw || ready.tsFallback === 'ask' || ready.output.extension === 'ts')) {
    if (raw || ready.tsFallback === 'ask') ready.tsFallback = 'accepted';
    ready.output = originalTsOutput(ready.output);
  }
  const ext = ready.output.extension;
  let folder, releaseSlot, saved, phase = 'ready';
  try {
    // Both formats belong to the same save, with one writer slot and one destination.
    const settings = await getFolderSettings(page.incognito ? 'private' : 'normal');
    const target = selectedFolder(settings);
    // A different preset may have been selected while Chrome displayed the permission prompt.
    if (confirmedFolderId !== undefined && (target?.id ?? null) !== confirmedFolderId) return;
    folder = target?.handle;
    if (!folder && folderOnly) {
      await write({...ready,text:'「保存」を押して保存先を選べます。'},phase);
      return;
    }
    const saving = {...ready,phase:'saving',backgroundSave:true,destinationName:target ? folderLabel(settings,target) : null};
    if (!await write({...saving,phase:'saveQueued',text:saveWaitText,progress:null},phase,sourceExtension)) return;
    phase = 'saveQueued';
    releaseSlot = await acquireSaveSlot(signal);
    signal.throwIfAborted();
    if (folder && await folder.queryPermission({mode:'readwrite'}) !== 'granted') {
      throw new DOMException('フォルダーへの書き込み許可が必要です。','NotAllowedError');
    }
    const writing = {...saving,saveStage:folder ? null : 'preparing',progress:0,
      text:folder ? storageSaveText : '保存先を選ぶ前に、動画ファイルを準備しています。'};
    if (!await write(writing,phase,ext)) return;
    phase = 'saving';
    async function exportToDestination(state, format) {
      try { return await writeDestination(page,state,format,folder,signal,rpc,write); }
      catch (error) {
        if (!folder || !(error instanceof DestinationChangedError)) throw error;
        signal.throwIfAborted();
        if (await write(state,'saving',format)) return writeDestination(page,state,format,folder,signal,rpc,write);
      }
    }
    try {
      saved = await exportToDestination(writing,ext);
    } catch (error) {
      const reason = tsConversionFailure(ready.output,ext,error);
      if (!reason) throw error;
      signal.throwIfAborted();
      if (tsMode !== 'auto') {
        await settleTsFailure(page.run,ready,reason,tsMode,next => write(next,phase));
        return;
      }
      ready = {...ready,tsFallback:'auto',output:originalTsOutput(ready.output)};
      const rawSave = {...writing,tsFallback:'auto',output:ready.output,text:'取得済みの動画を元のTS形式で保存しています。'};
      if (!await write(rawSave,phase,ext)) return;
      saved = await exportToDestination(rawSave,'ts');
    }
  } catch (error) {
    if (await finishMergeFailure(page.run,error,ready.output.omittedRanges,next => write(next,'saving'))) return;
    if (error.missingSpool) await write({phase:'interrupted',text:error.message,progress:null},phase);
    else {
      const folderPermission = !!folder && ['NotAllowedError','SecurityError'].includes(error.name);
      const canceled = error.name === 'AbortError' || /cancel(?:ed|led)/i.test(error.message);
      const warning = error instanceof SaveSpaceError ? error.message : saveSpaceWarning(error);
      const text = folderPermission ? '保存先「' + folder.name + '」への書き込み許可が必要です。取得済みの動画は保存待ちです。'
        : warning || (canceled ? '保存をキャンセルしました。取得済みの動画は保存待ちです。' : '保存できませんでした。' + error.message);
      await write({...ready,text,folderPermission,spaceBlocked:!!warning}, phase);
    }
    return;
  } finally {
    releaseSlot?.();
  }
  // The destination has committed. Only its queue entry can still need a retry.
  if (saved && await write(saved,'saving')) await dropFiles(page.run).catch(() => {});
}

async function publishCompletion(rpc, request) {
  const {state,expectedPhase,expectedExtension} = request;
  const acquired = state.phase === 'ready' && ['fetching','recording'].includes(expectedPhase);
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (await rpc('write',request)) return true;
      if (!lastError) return false;
    } catch (error) { lastError = error; }
    const current = await rpc('state');
    if (current.phase === state.phase && (!expectedExtension ||
        (current.output?.extension === state.output?.extension && current.backgroundSave === state.backgroundSave))) return true;
    // Only a completed acquisition can have moved on to the next save before its reply arrived.
    if (acquired && ['saveQueued','saving','saved'].includes(current.phase)) return true;
    if (current.phase !== expectedPhase || (expectedExtension && current.output?.extension !== expectedExtension)) return false;
  }
  throw lastError;
}

async function perform({page,action,raw,folderCheck,tsMode}, controller, stop) {
  const key = {id:page.id,run:page.run};
  const rpc = (op, data) => host(op,{...key,...data});
  let previousWrite = Promise.resolve();
  function write(state, expectedPhase, expectedExtension) {
    const request = {state,expectedPhase,expectedExtension};
    const completion = expectedExtension || state.phase === 'saved' || state.phase === 'mergeFailed' ||
      (state.phase === 'canceled' && expectedPhase === 'ready') ||
      (state.phase === 'ready' && ['fetching','recording','saveQueued','saving'].includes(expectedPhase));
    const pending = previousWrite.then(() => completion ? publishCompletion(rpc,request) : rpc('write',request));
    previousWrite = pending.catch(() => {});
    return pending;
  }
  const state = await rpc('state');
  if ((action === 'start' && state.phase === 'queued') ||
      (action === 'retry-update' && state.phase === 'updateRetry') ||
      (action === 'skip-gaps' && page.job.kind === 'hls' && state.phase === 'failed' && state.canSkip) ||
      (action === 'retry' && ['failed','interrupted','canceled','permission','reader','method'].includes(state.phase))) {
    await acquireRun(page,controller,stop,write,{expectedPhase:state.phase,authorize:urls => rpc('permission',{urls}),
      skipGaps:action === 'skip-gaps' || state.resumeWithGaps, previousFailure:state.skipSegment, readGapSetting:() => rpc('gap-setting'),
      openPlayer:(_job,signal,report) => enginePlayer(page,signal,report)}, () => {});
  } else if (action === 'save' || action === 'save-folder' || action === 'discard') {
    await navigator.locks.request(runLock(page.run), async () => {
      const ready = await rpc('state');
      if (!matchesFolderCheck(ready,folderCheck)) return;
      if (action === 'discard') {
        if (await write({phase:'canceled',text:'取得済みの動画を破棄しました。',progress:null},'ready',ready.output?.extension)) await dropFiles(page.run);
      } else await save(page,ready,raw,action === 'save-folder',tsMode,controller.signal,rpc,write,folderCheck?.folderId);
    });
  } else if (action === 'cancel' && ['permission','reader','method'].includes(state.phase)) {
    await write({phase:'canceled',text:'取得を中止しました。',progress:null},state.phase);
  }
  // This only releases worker bookkeeping. It cannot change the outcome of an acquisition or save.
  await rpc('finished').catch(() => rpc('finished').catch(() => {}));
}

function start(request) {
  const {page,action,folderCheck} = request;
  clearTimeout(idleTimer);
  const active = tasks.get(page.run);
  if (active) {
    const differentSave = folderCheck && active.folderCheck && (folderCheck.text !== active.folderCheck.text ||
      folderCheck.folderSavePending !== active.folderCheck.folderSavePending ||
      folderCheck.extension !== active.folderCheck.extension || folderCheck.tsDecision !== active.folderCheck.tsDecision ||
      folderCheck.folderId !== active.folderCheck.folderId);
    if (action === 'stop') active.stop.abort();
    else if (action === 'cancel') active.controller.abort();
    else if (action !== active.action || differentSave) void active.done.then(() => start(request));
    return;
  }
  const task = {action, folderCheck, controller:new AbortController(), stop:new AbortController()};
  tasks.set(page.run,task);
  // The worker can check this lock if a status reply is lost. Chrome releases it when the document closes.
  task.done = navigator.locks.request(runLock(page.run)+'/engine',() => perform(request,task.controller,task.stop)).catch(async error => {
    const fail = expectedPhase => host('write',{id:page.id,run:page.run,expectedPhase,state:{phase:'failed',progress:null,text:error.message}});
    if (action === 'retry-update') {
      if (!await fail('updateRetry')) await fail('fetching');
    } else if (['start','retry','skip-gaps'].includes(action)) {
      const state = await host('state',{id:page.id,run:page.run});
      if (['queued','fetching','recording'].includes(state.phase)) await fail(state.phase);
    }
  }).catch(() => {}).finally(() => {
    tasks.delete(page.run);
    if (!tasks.size) idleTimer = setTimeout(() => { void host('idle').catch(() => {}); }, 1200);
  });
}

chrome.runtime.onMessage.addListener((msg,sender,reply) => {
  if (msg?.destination !== 'hls-engine' || sender.id !== chrome.runtime.id || sender.tab ||
      (sender.url && sender.url !== chrome.runtime.getURL('background.mjs'))) return;
  if (msg.action === 'running?') { reply({running:tasks.has(msg.run)}); return; }
  if (msg.action === 'idle?') { reply({idle:!tasks.size}); return; }
  if (!msg.page || (msg.page.runner !== 'engine' && !['save','save-folder','discard','cancel'].includes(msg.action))) return;
  if (msg.requireRunning && !tasks.has(msg.page.run)) { reply({ok:true,handled:false}); return; }
  start(msg);
  reply(msg.action === 'retry-update' ? {ok:true,updateRetry:true} : {ok:true});
});
