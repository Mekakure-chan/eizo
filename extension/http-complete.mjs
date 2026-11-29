import {canCheckBodyLength} from './http-body.mjs';

// Existing extension documents may have already loaded the original http-body module.
// A 206 for a whole resource must cover every wire byte, even when fetch decodes its body.
export function wholeBodyLength(response, incomplete) {
  let length = response.headers?.get('content-length') ?? null;
  if (response.status === 206) {
    const match = /^bytes 0-(\d+)\/(\d+)$/i.exec(response.headers?.get('content-range') || '');
    const total = match && Number(match[2]);
    if (!Number.isSafeInteger(total) || total < 1 || Number(match[1]) !== total - 1 ||
        (length !== null && Number(length) !== total)) throw incomplete();
    length = total;
  }
  return length !== null && canCheckBodyLength(response) ? Number(length) : null;
}
