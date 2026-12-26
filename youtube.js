const API = 'https://www.googleapis.com/youtube/v3';
const CHUNK = 8 * 1024 * 1024; // YouTube needs a multiple of 256 KB
const RETRIES = 5;
const LIMITS = ['uploadLimitExceeded', 'quotaExceeded', 'dailyLimitExceeded', 'rateLimitExceeded', 'userRateLimitExceeded'];

async function check(res) {
  if (res.ok) return res;
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) throw Object.assign(new Error('Your YouTube sign-in expired. Connect YouTube again.'), { status: 401 });
  throw Object.assign(new Error(`YouTube said: ${body.error?.message || res.status}`), {
    // YouTube's daily limit can come without a reason from LIMITS, so its message counts too.
    limit: LIMITS.includes(body.error?.errors?.[0]?.reason) || /exceeded the number of videos/i.test(body.error?.message),
  });
}

export function validate({ file, title, caption, at }) {
  if (!file?.size) return 'Choose a video.';
  if (!title.trim() || title.length > 100) return 'Add a title of 1 to 100 characters.';
  if (/[<>]/.test(title + caption)) return 'YouTube does not allow < or > in the title or caption.';
  if (new TextEncoder().encode(caption).length > 5000) return 'The caption is too long for YouTube.';
  // YouTube publishes at once when the time has passed, so never send one.
  if (!(at > Date.now())) return 'Choose a time in the future.';
}

export async function uploadVideo(token, { file, title, caption, at, madeForKids, session }, onProgress, onSession, wait = 1000) {
  // A saved session continues an upload that a reload stopped, so the video never goes up twice.
  let askPosition = !!session;
  if (!session) {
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
    session = start.headers.get('location');
    await onSession(session);
  }

  let offset = 0;
  let failures = 0;
  while (true) {
    const chunk = askPosition ? null : file.slice(offset, offset + CHUNK);
    const res = await fetch(session, {
      method: 'PUT',
      headers: { 'Content-Range': chunk ? `bytes ${offset}-${offset + chunk.size - 1}/${file.size}` : `bytes */${file.size}` },
      body: chunk,
    }).catch(() => null);
    if (res?.ok) return res.json();
    if (res && res.status !== 308 && res.status < 500) {
      await onSession(undefined); // YouTube refused this upload, so a retry has to start over
      await check(res);
    }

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

export async function loadChannel(token) {
  const headers = { Authorization: `Bearer ${token}` };
  const get = async (path) => (await check(await fetch(`${API}/${path}`, { headers }))).json();
  const channel = (await get('channels?mine=true&part=snippet,contentDetails')).items?.[0];
  if (!channel) throw new Error('This Google account has no YouTube channel. Connect the account that owns your channel.');
  const uploads = channel.contentDetails.relatedPlaylists.uploads;
  const videos = [];
  let page = '';
  do {
    const list = await fetch(`${API}/playlistItems?part=contentDetails&maxResults=50&playlistId=${uploads}&pageToken=${page}`, { headers });
    if (list.status === 404) break; // a channel with no uploads yet has no uploads playlist
    const { items, nextPageToken } = await (await check(list)).json();
    const ids = items.map((item) => item.contentDetails.videoId).join(',');
    if (ids) videos.push(...(await get(`videos?part=snippet,status&id=${ids}`)).items);
    page = nextPageToken;
  } while (page);
  return {
    name: channel.snippet.title,
    queue: videos
      .filter((video) => Date.parse(video.status.publishAt) > Date.now())
      .map((video) => ({ id: video.id, title: video.snippet.title, at: Date.parse(video.status.publishAt) }))
      .sort((a, b) => a.at - b.at),
  };
}
