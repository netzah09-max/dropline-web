const API = 'https://www.googleapis.com/youtube/v3';
const CHUNK = 8 * 1024 * 1024; // YouTube needs a multiple of 256 KB
const RETRIES = 5;

async function check(res) {
  if (res.ok) return res;
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) throw new Error('Your YouTube sign-in expired. Connect YouTube again.');
  throw new Error(`YouTube said: ${body.error?.message || res.status}`);
}

export function validate({ file, title, caption, at }) {
  if (!file?.size) return 'Choose a video.';
  if (!title.trim() || title.length > 100) return 'Add a title of 1 to 100 characters.';
  if (/[<>]/.test(title + caption)) return 'YouTube does not allow < or > in the title or caption.';
  if (new TextEncoder().encode(caption).length > 5000) return 'The caption is too long for YouTube.';
  // YouTube publishes at once when the time has passed, so never send one.
  if (!(at > Date.now())) return 'Choose a time in the future.';
}

export async function uploadVideo(token, { file, title, caption, at, madeForKids }, onProgress, wait = 1000) {
  const start = await check(await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Length': file.size,
      'X-Upload-Content-Type': file.type || 'application/octet-stream',
    },
    body: JSON.stringify({
      snippet: { title: title.trim(), description: caption },
      status: { privacyStatus: 'private', publishAt: new Date(at).toISOString(), selfDeclaredMadeForKids: madeForKids },
    }),
  }));
  const session = start.headers.get('location');

  let offset = 0;
  let failures = 0;
  let askPosition = false;
  while (true) {
    const chunk = askPosition ? null : file.slice(offset, offset + CHUNK);
    const res = await fetch(session, {
      method: 'PUT',
      headers: { 'Content-Range': chunk ? `bytes ${offset}-${offset + chunk.size - 1}/${file.size}` : `bytes */${file.size}` },
      body: chunk,
    }).catch(() => null);
    if (res?.ok) return res.json();
    if (res && res.status !== 308 && res.status < 500) await check(res);

    const range = res?.status === 308 && res.headers.get('range');
    const next = range ? Number(range.split('-')[1]) + 1 : 0;
    askPosition = res?.status !== 308;
    if (!askPosition && next > offset) {
      failures = 0;
    } else {
      if (++failures > RETRIES) throw new Error('The connection to YouTube kept dropping. Check YouTube Studio before you try again.');
      await new Promise((done) => setTimeout(done, wait * 2 ** failures));
    }
    if (!askPosition) offset = next;
    onProgress(offset / file.size);
  }
}

// shortcut: looks at the 50 newest uploads only, add paging if more are ever scheduled at once
export async function loadChannel(token) {
  const get = async (path) => (await check(await fetch(`${API}/${path}`, { headers: { Authorization: `Bearer ${token}` } }))).json();
  const channel = (await get('channels?mine=true&part=snippet,contentDetails')).items?.[0];
  if (!channel) throw new Error('This Google account has no YouTube channel. Connect the account that owns your channel.');
  const uploads = channel.contentDetails.relatedPlaylists.uploads;
  // A channel with no uploads yet has no uploads playlist.
  const list = await fetch(`${API}/playlistItems?part=contentDetails&maxResults=50&playlistId=${uploads}`, { headers: { Authorization: `Bearer ${token}` } });
  const items = list.status === 404 ? [] : (await (await check(list)).json()).items;
  const ids = items.map((item) => item.contentDetails.videoId).join(',');
  const videos = ids ? (await get(`videos?part=snippet,status&id=${ids}`)).items : [];
  return {
    name: channel.snippet.title,
    queue: videos
      .filter((video) => Date.parse(video.status.publishAt) > Date.now())
      .map((video) => ({ id: video.id, title: video.snippet.title, at: Date.parse(video.status.publishAt) }))
      .sort((a, b) => a.at - b.at),
  };
}
