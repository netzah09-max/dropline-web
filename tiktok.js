// Talks to worker.js, which passes the video to Buffer. Buffer posts it to TikTok on time.
const CHUNK = 8 * 1024 * 1024;
const RETRIES = 5;

const send = (worker, session, path, method = 'GET', body) =>
  fetch(worker + path, { method, body, headers: { Authorization: `Bearer ${session}` } });

async function check(res) {
  const body = await res.json().catch(() => ({}));
  if (res.ok) return body;
  throw Object.assign(new Error(body.error || `TikTok scheduling failed (${res.status}).`), {
    status: res.status,
    limit: res.status === 429 || (res.status === 422 && /limit/i.test(body.error)),
  });
}

export function validateTikTok({ file, title, caption, at }) {
  if (!file?.size) return 'Choose a video.';
  if (!/\.(mp4|mov|m4v|avi|webm)$/i.test(file.name)) return 'TikTok needs an MP4, MOV, M4V, AVI or WebM video.';
  if (file.size > 1024 ** 3) return 'The video is over 1 GB, which is too big for TikTok here.';
  if ((caption || title).length > 2200) return 'The caption is too long for TikTok. The limit is 2,200 characters.';
  if (!(at > Date.now())) return 'Choose a time in the future.';
}

export const loadTikTok = async (worker, session) => check(await send(worker, session, '/channel'));

export const disconnectTikTok = async (worker, session) => {
  const res = await send(worker, session, '/session', 'DELETE');
  if (!res.ok) await check(res);
};

export async function uploadTikTok(worker, session, { file, title, caption, at }, onProgress, wait = 1000) {
  const { upload } = await check(await send(worker, session, '/uploads', 'POST', JSON.stringify({ name: file.name, size: file.size })));
  const to = encodeURIComponent(upload);
  let offset = 0;
  let failures = 0;
  let asset;
  while (!asset) {
    const chunk = file.slice(offset, offset + CHUNK);
    const res = await send(worker, session, `/upload?to=${to}&offset=${offset}`, 'PATCH', chunk).catch(() => null);
    if (res?.ok) {
      asset = (await res.json()).asset;
      offset += chunk.size;
      failures = 0;
      onProgress(offset / file.size);
      if (!asset && offset >= file.size) throw new Error('Buffer did not accept the video. Nothing was scheduled on TikTok.');
      continue;
    }
    // 409 means our position is out of step, so it is worth asking for it again.
    if (res && res.status < 500 && res.status !== 409) await check(res);
    if (++failures > RETRIES) throw new Error('The connection kept dropping. Nothing was scheduled on TikTok, so you can try again.');
    await new Promise((done) => setTimeout(done, wait * 2 ** failures));
    const position = await send(worker, session, `/upload?to=${to}`).catch(() => null);
    if (position?.ok) offset = (await position.json()).offset;
  }
  const res = await send(worker, session, '/posts', 'POST', JSON.stringify({ asset, text: caption || title, at })).catch(() => {
    throw new Error('The connection dropped at the last step. Check the queue before you try TikTok again.');
  });
  return check(res);
}
