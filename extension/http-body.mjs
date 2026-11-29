// Fetch returns decoded bytes. A CORS-filtered response can expose Content-Length
// while hiding Content-Encoding, so its wire length alone cannot validate the body.
export function canCheckBodyLength(response) {
  const encoding = response.headers.get('content-encoding');
  if (encoding !== null) return encoding.toLowerCase() === 'identity';
  return response.type ? response.type !== 'cors' : !response.fromPlayer;
}
