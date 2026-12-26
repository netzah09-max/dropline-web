// Run with: node --test test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { uploadVideo, loadChannel, validate } from './youtube.js';
import { uploadTikTok, loadTikTok, validateTikTok } from './tiktok.js';
import worker from './worker.js';

const MB = 1024 * 1024;
const post = { file: new Blob([new Uint8Array(20 * MB)], { type: 'video/mp4' }), title: 'שלום', caption: '', at: Date.now() + 1e6, madeForKids: false };
const more = (bytes) => new Response(null, { status: 308, headers: { range: `bytes=0-${bytes - 1}` } });

function fakeUpload(answers) {
  const seen = { ranges: [] };
  globalThis.fetch = async (url, options) => {
    if (options.method === 'POST') {
      seen.status = JSON.parse(options.body).status;
      return new Response(null, { headers: { location: 'https://session' } });
    }
    seen.ranges.push(options.headers['Content-Range']);
    const answer = answers.shift();
    if (!answer) throw new TypeError('offline');
    return answer;
  };
  return seen;
}

test('uploads as a private scheduled video and resumes after a drop', async () => {
  const total = 20 * MB;
  const seen = fakeUpload([more(8 * MB), new Response(null, { status: 503 }), more(10 * MB), more(18 * MB), Response.json({ id: 'abc' })]);
  assert.equal((await uploadVideo('t', post, () => {}, () => {}, 0)).id, 'abc');
  assert.equal(seen.status.privacyStatus, 'private');
  assert.equal(Date.parse(seen.status.publishAt), post.at);
  assert.deepEqual(seen.ranges, [
    `bytes 0-${8 * MB - 1}/${total}`, `bytes ${8 * MB}-${16 * MB - 1}/${total}`, `bytes */${total}`,
    `bytes ${10 * MB}-${18 * MB - 1}/${total}`, `bytes ${18 * MB}-${total - 1}/${total}`,
  ]);
});

test('gives up instead of looping forever', async () => {
  fakeUpload([]);
  await assert.rejects(uploadVideo('t', post, () => {}, () => {}, 0), /kept dropping/);
  fakeUpload(Array.from({ length: 9 }, () => new Response(null, { status: 308 })));
  await assert.rejects(uploadVideo('t', post, () => {}, () => {}, 0), /kept dropping/);
});

test('an upload that a reload stopped continues instead of starting twice', async () => {
  const seen = fakeUpload([more(8 * MB), Response.json({ id: 'abc' })]);
  await uploadVideo('t', { ...post, session: 'https://session' }, () => {}, () => {}, 0);
  assert.equal(seen.status, undefined);
  assert.deepEqual(seen.ranges, [`bytes */${20 * MB}`, `bytes ${8 * MB}-${16 * MB - 1}/${20 * MB}`]);
});

test('knows a full YouTube day from other errors', async () => {
  for (const [reason, limit] of [['uploadLimitExceeded', true], ['invalidTitle', false]]) {
    globalThis.fetch = async () => Response.json({ error: { message: 'no', errors: [{ reason }] } }, { status: 400 });
    await assert.rejects(uploadVideo('t', post, () => {}, () => {}, 0), { limit });
  }
  // The real daily limit came back without a reason from the list.
  globalThis.fetch = async () => Response.json({ error: { message: 'The user has exceeded the number of videos they may upload.' } }, { status: 400 });
  await assert.rejects(uploadVideo('t', post, () => {}, () => {}, 0), { limit: true });
});

test('queue reads every page of uploads', async () => {
  globalThis.fetch = async (url) => Response.json(
    url.includes('/channels') ? { items: [{ snippet: { title: 'Me' }, contentDetails: { relatedPlaylists: { uploads: 'U' } } }] }
    : url.includes('/playlistItems') ? (url.endsWith('pageToken=') ? { items: [{ contentDetails: { videoId: 'a' } }], nextPageToken: 'two' } : { items: [{ contentDetails: { videoId: 'b' } }] })
    : { items: [{ id: url.at(-1), snippet: { title: 'x' }, status: { publishAt: '2999-01-01T00:00:00Z' } }] });
  assert.deepEqual((await loadChannel('t')).queue.map((v) => v.id), ['a', 'b']);
});

test('queue shows only videos still waiting, soonest first', async () => {
  const video = (id, publishAt) => ({ id, snippet: { title: id }, status: { publishAt } });
  globalThis.fetch = async (url) => Response.json({ items:
    url.includes('/channels') ? [{ snippet: { title: 'Me' }, contentDetails: { relatedPlaylists: { uploads: 'U' } } }]
    : url.includes('/playlistItems') ? [{ contentDetails: { videoId: 'a' } }]
    : [video('late', '2999-01-02T00:00:00Z'), video('old', '2020-01-01T00:00:00Z'), video('plain'), video('soon', '2999-01-01T00:00:00Z')] });
  const { name, queue } = await loadChannel('t');
  assert.equal(name, 'Me');
  assert.deepEqual(queue.map((v) => v.id), ['soon', 'late']);
});

test('bad posts are refused', () => {
  assert.equal(validate(post), undefined);
  for (const bad of [{ file: null }, { title: ' ' }, { title: 'x'.repeat(101) }, { caption: '<' }, { at: NaN }, { at: 1 }]) assert.ok(validate({ ...post, ...bad }));
});

// TikTok: the page's code talks to the real worker, and only Buffer itself is faked.
const SITE_ENV = () => {
  const store = new Map();
  return { BUFFER_CLIENT_ID: 'client', ACCOUNT_ID: 'me', store, SESSIONS: {
    get: async (key) => JSON.parse(store.get(key) ?? 'null'),
    put: async (key, value) => void store.set(key, value),
    delete: async (key) => void store.delete(key),
  } };
};
const SESSION = { access: 'A', refresh: 'R', expires: Date.now() + 1e7, organization: 'org', channel: 'ch', name: 'zelo' };

function fakeBuffer(env, { account = 'me', drop = [] } = {}) {
  const seen = { offsets: [], tokens: [], size: 0, received: 0 };
  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    if (url.startsWith('https://worker')) return worker.fetch(new Request(url, options.body ? { ...options, duplex: 'half' } : options), env);
    if (url.endsWith('/token')) {
      seen.tokens.push(Object.fromEntries(options.body));
      return Response.json({ access_token: 'A2', refresh_token: 'R2', expires_in: 3600 });
    }
    if (url === 'https://uploads.buffer.com/uploads') {
      seen.size = Number(options.headers['Upload-Length']);
      return new Response(null, { status: 201, headers: { Location: '/uploads/u1' } });
    }
    if (url === 'https://uploads.buffer.com/uploads/u1') {
      if (options.method === 'HEAD') return new Response(null, { headers: { 'Upload-Offset': String(seen.received) } });
      seen.offsets.push(Number(options.headers['Upload-Offset']));
      if (drop.shift()) return new Response('busy', { status: 503 });
      seen.received += (await new Response(options.body).arrayBuffer()).byteLength;
      return seen.received === seen.size ? Response.json({ id: 'asset1' }) : new Response(null, { status: 204 });
    }
    assert.equal(url, 'https://api.buffer.com');
    const { query, variables } = JSON.parse(options.body);
    if (query.includes('createPost')) { seen.post = variables.input; return Response.json({ data: { createPost: { post: { id: 'p1' } } } }); }
    if (query.includes('account')) return Response.json({ data: { account: { id: account, organizations: [{ id: 'org' }] } } });
    if (query.includes('channels')) return Response.json({ data: { channels: [{ id: 'yt', service: 'youtube' }, { id: 'ch', name: 'zelo', service: 'tiktok' }] } });
    return Response.json({ data: { posts: { edges: [{ node: { id: 'p1', text: 'hi', dueAt: '2999-01-01T00:00:00Z' } }] } } });
  };
  return seen;
}
const clip = { ...post, file: new File([new Uint8Array(20 * MB)], 'סרטון.mp4') };

test('TikTok: uploads in parts, resumes after a drop, then schedules once', async () => {
  const env = SITE_ENV();
  env.store.set('s', JSON.stringify(SESSION));
  const seen = fakeBuffer(env, { drop: [false, true] });
  assert.equal((await uploadTikTok('https://worker', 's', clip, () => {}, 0)).id, 'p1');
  assert.deepEqual(seen.offsets, [0, 8 * MB, 8 * MB, 16 * MB]);
  assert.equal(seen.received, 20 * MB);
  assert.deepEqual(seen.post, { channelId: 'ch', text: clip.title, schedulingType: 'automatic', mode: 'customScheduled', dueAt: new Date(clip.at).toISOString(), assets: [{ video: { id: 'asset1' } }] });
});

test('TikTok: an old token is renewed once and saved', async () => {
  const env = SITE_ENV();
  env.store.set('s', JSON.stringify({ ...SESSION, expires: 0 }));
  const seen = fakeBuffer(env);
  assert.equal((await loadTikTok('https://worker', 's')).name, 'zelo');
  await loadTikTok('https://worker', 's');
  assert.deepEqual(seen.tokens, [{ client_id: 'client', grant_type: 'refresh_token', refresh_token: 'R' }]);
  assert.equal(JSON.parse(env.store.get('s')).refresh, 'R2');
});

test('TikTok: strangers and other upload addresses are refused', async () => {
  const env = SITE_ENV();
  fakeBuffer(env);
  await assert.rejects(loadTikTok('https://worker', 'guess'), { status: 401 });
  env.store.set('s', JSON.stringify(SESSION));
  for (const to of ['https://evil.example/uploads/', 'https://uploads.buffer.com.evil.example/uploads/x', '/uploads/../other']) {
    const res = await fetch(`https://worker/upload?to=${encodeURIComponent(to)}&offset=0`, { method: 'PATCH', body: 'x', headers: { Authorization: 'Bearer s' } });
    assert.equal(res.status, 400);
  }
});

test('TikTok: connecting works for the owner only, in the browser that started it', async () => {
  const nonce = 'n'.repeat(36);
  const signIn = async (account, tamper) => {
    const env = SITE_ENV();
    const seen = fakeBuffer(env, { account });
    const start = await worker.fetch(new Request(`https://worker/connect?nonce=${nonce}`), env);
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const cookie = start.headers.get('set-cookie').split(';')[0];
    const end = await worker.fetch(new Request(`https://worker/callback?code=c&state=${tamper || state}`, { headers: { Cookie: cookie } }), env);
    return { env, seen, end, result: new URLSearchParams(end.headers.get('location')?.split('#')[1]) };
  };
  const owner = await signIn('me');
  assert.equal(owner.result.get('nonce'), nonce);
  assert.equal(JSON.parse(owner.env.store.get(owner.result.get('session'))).channel, 'ch');
  const stranger = await signIn('other');
  assert.equal(stranger.result.get('session'), null);
  assert.equal(stranger.env.store.size, 0);
  assert.equal((await signIn('me', 'wrong')).end.status, 403);
});

test('TikTok: bad posts are refused', () => {
  assert.equal(validateTikTok(clip), undefined);
  for (const bad of [{ file: null }, { file: new File(['x'], 'a.mkv') }, { caption: 'x'.repeat(2201) }, { at: 1 }]) assert.ok(validateTikTok({ ...clip, ...bad }));
});
