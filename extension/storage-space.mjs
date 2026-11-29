// Older waiting jobs only retained Chrome's message. Match its specific errors
// so a denied folder or damaged video keeps its own explanation.
export function isStorageFull(error) {
  const message = typeof error === 'string' ? error : error?.message;
  return error?.name === 'QuotaExceededError' || /\bQuotaExceededError\b|would cause the application to exceed its storage quota\b|(?:^|。)FILE_NO_SPACE$/i.test(message || '');
}

export function hasSaveSpaceWarning(state) {
  return state?.phase === 'ready' && (state.spaceBlocked === true || isStorageFull(state.text));
}

export function saveSpaceWarning(error, target = 'unknown', name = '') {
  if (!isStorageFull(error)) return '';
  if (target === 'temporary') {
    return 'Chromeの一時保存領域に動画を準備する空きがありません。取得済みの動画は残っています。一覧で空きのあるドライブのフォルダーを保存先に指定すると、そこに直接保存できます。';
  }
  if (target === 'destination') {
    const folder = name ? '保存先「' + name + '」' : '保存先のドライブ';
    return folder + 'の空き容量が足りません。取得済みの動画は残っています。空きを増やしてから、もう一度保存してください。';
  }
  return '保存先のドライブ、またはChromeの一時保存領域の空き容量が足りません。取得済みの動画は残っています。空きを確保してから、もう一度保存してください。';
}
