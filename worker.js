// Cloudflare Worker: lets the website reach Buffer, which blocks direct calls from other sites.
// Needs a KV binding SESSIONS, and variables BUFFER_CLIENT_ID and ACCOUNT_ID (the only Buffer account allowed in).
const SITE = 'https://netzah09-max.github.io/dropline-web/';
const ORIGIN = new URL(SITE).origin;
const UPLOADS = 'https://uploads.buffer.com/uploads';
const TUS = { 'Tus-Resumable': '1.0.0' };
const CORS = {
  'Access-Control-Allow-Origin': ORIGIN,
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400',
};

class Problem extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const base64 = (bytes) => btoa(String.fromCharCode(...bytes));
const base64url = (bytes) => base64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

async function buffer(token, query, variables) {
  const res = await fetch('https://api.buffer.com', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) throw new Problem(401, 'Your TikTok connection ended. Connect TikTok again.');
  if (!res.ok || body.errors) throw new Problem(502, `Buffer said: ${body.errors?.[0]?.message || res.status}`);
  return body.data;
}

async function requestTokens(env, fields) {
  const res = await fetch('https://auth.buffer.com/token', {
    method: 'POST',
    body: new URLSearchParams({ client_id: env.BUFFER_CLIENT_ID, ...fields }),
  });
  if (res.status >= 500 || res.status === 429) throw new Problem(502, 'Buffer is not answering. Try again in a minute.');
  if (!res.ok) throw new Problem(401, 'Your TikTok connection ended. Connect TikTok again.');
  const tokens = await res.json();
  return { access: tokens.access_token, refresh: tokens.refresh_token, expires: Date.now() + tokens.expires_in * 1000 };
}

async function connect(url, env) {
  const nonce = url.searchParams.get('nonce') || '';
  if (!/^[\w-]{20,60}$/.test(nonce)) throw new Problem(400, 'Start from the Connect TikTok button in Dropline.');
  const state = random();
  const verifier = random();
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const target = new URL('https://auth.buffer.com/auth');
  target.search = new URLSearchParams({
    client_id: env.BUFFER_CLIENT_ID,
    redirect_uri: `${url.origin}/callback`,
    response_type: 'code',
    scope: 'account:read posts:read posts:write assets:write offline_access',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'consent',
  });
  return new Response(null, { status: 302, headers: {
    Location: target.href,
    'Set-Cookie': `login=${state}.${verifier}.${nonce}; Path=/callback; Max-Age=600; HttpOnly; Secure; SameSite=Lax`,
  } });
}

async function callback(request, url, env) {
  const [state, verifier, nonce] = (request.headers.get('Cookie')?.match(/(?:^|; )login=([^;]+)/)?.[1] || '').split('.');
  const back = (result) => new Response(null, { status: 302, headers: {
    Location: `${SITE}#${new URLSearchParams({ nonce, ...result })}`,
    'Set-Cookie': 'login=; Path=/callback; Max-Age=0; HttpOnly; Secure; SameSite=Lax',
  } });
  if (!state || state !== url.searchParams.get('state')) throw new Problem(403, 'This sign-in expired. Go back to Dropline and press Connect TikTok again.');
  if (!url.searchParams.get('code')) return back({ error: 'TikTok was not connected.' });
  try {
    const tokens = await requestTokens(env, {
      grant_type: 'authorization_code',
      code: url.searchParams.get('code'),
      redirect_uri: `${url.origin}/callback`,
      code_verifier: verifier,
    });
    const { account } = await buffer(tokens.access, '{ account { id organizations { id } } }');
    if (!env.ACCOUNT_ID || account.id !== env.ACCOUNT_ID) throw new Problem(403, 'This Dropline belongs to a different Buffer account.');
    for (const { id: organization } of account.organizations) {
      const { channels } = await buffer(tokens.access, 'query ($input: ChannelsInput!) { channels(input: $input) { id name service } }', { input: { organizationId: organization } });
      const channel = channels.find(({ service }) => service === 'tiktok');
      if (!channel) continue;
      const session = random();
      await env.SESSIONS.put(session, JSON.stringify({ ...tokens, organization, channel: channel.id, name: channel.name }));
      return back({ session });
    }
    throw new Problem(404, 'Your Buffer account has no TikTok channel. Add TikTok in Buffer, then connect again.');
  } catch (err) {
    if (!(err instanceof Problem)) throw err;
    return back({ error: err.message });
  }
}

// shortcut: two requests refreshing at the same moment would end the connection, use a Durable Object if more than one person or device needs it
async function loadSession(key, env) {
  const session = key && await env.SESSIONS.get(key, 'json');
  if (!session) throw new Problem(401, 'Your TikTok connection ended. Connect TikTok again.');
  if (session.expires > Date.now() + 120_000) return session;
  const fresh = { ...session, ...await requestTokens(env, { grant_type: 'refresh_token', refresh_token: session.refresh }) };
  await env.SESSIONS.put(key, JSON.stringify(fresh));
  return fresh;
}

async function uploadError(res) {
  const text = (await res.text()).slice(0, 300);
  return new Problem(res.status, `Buffer said: ${text || res.status}`);
}

async function api(request, url, env) {
  const key = request.headers.get('Authorization')?.replace('Bearer ', '');
  const route = `${request.method} ${url.pathname}`;
  if (route === 'DELETE /session') {
    if (key) await env.SESSIONS.delete(key);
    return new Response(null, { status: 204 });
  }
  const session = await loadSession(key, env);
  const auth = { ...TUS, Authorization: `Bearer ${session.access}` };

  if (route === 'GET /channel') {
    const { posts } = await buffer(session.access, 'query ($input: PostsInput!) { posts(input: $input, first: 50) { edges { node { id text dueAt } } } }', {
      input: { organizationId: session.organization, filter: { channelIds: [session.channel], status: ['scheduled'] }, sort: [{ field: 'dueAt', direction: 'asc' }] },
    });
    return Response.json({ name: session.name, queue: posts.edges.map(({ node }) => ({ id: node.id, title: node.text, at: Date.parse(node.dueAt) })) });
  }

  if (route === 'POST /uploads') {
    const { name, size } = await request.json();
    const metadata = Object.entries({ filename: String(name), organizationId: session.organization })
      .map(([field, value]) => `${field} ${base64(new TextEncoder().encode(value))}`).join(',');
    const res = await fetch(UPLOADS, { method: 'POST', headers: { ...auth, 'Upload-Length': String(size), 'Upload-Metadata': metadata } });
    if (!res.ok) throw await uploadError(res);
    return Response.json({ upload: new URL(res.headers.get('Location'), UPLOADS).href });
  }

  if (url.pathname === '/upload') {
    // The Buffer token goes with this request, so only ever send it to Buffer.
    const upload = new URL(url.searchParams.get('to') || '', UPLOADS);
    if (!upload.href.startsWith(`${UPLOADS}/`)) throw new Problem(400, 'Unknown upload.');
    if (request.method === 'GET') {
      const res = await fetch(upload, { method: 'HEAD', headers: auth });
      if (!res.ok) throw new Problem(res.status, 'Buffer lost the upload. Try again.');
      return Response.json({ offset: Number(res.headers.get('Upload-Offset')) });
    }
    if (request.method === 'PATCH') {
      const res = await fetch(upload, {
        method: 'PATCH',
        headers: { ...auth, 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(Number(url.searchParams.get('offset'))) },
        body: request.body,
      });
      if (!res.ok) throw await uploadError(res);
      return Response.json({ asset: res.status === 200 ? (await res.json()).id : null });
    }
  }

  if (route === 'POST /posts') {
    const { asset, text, at } = await request.json();
    if (!(at > Date.now())) throw new Problem(400, 'That time has passed. Choose a later one.');
    const { createPost } = await buffer(session.access, 'mutation ($input: CreatePostInput!) { createPost(input: $input) { ... on PostActionSuccess { post { id } } ... on MutationError { message } } }', {
      input: { channelId: session.channel, text, schedulingType: 'automatic', mode: 'customScheduled', dueAt: new Date(at).toISOString(), assets: [{ video: { id: asset } }] },
    });
    if (!createPost.post) throw new Problem(422, `Buffer said: ${createPost.message}`);
    return Response.json({ id: createPost.post.id });
  }
  throw new Problem(404, 'Not found.');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const page = url.pathname === '/connect' || url.pathname === '/callback';
    let res;
    try {
      if (url.pathname === '/connect') return await connect(url, env);
      if (url.pathname === '/callback') return await callback(request, url, env);
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
      res = await api(request, url, env);
    } catch (err) {
      if (!(err instanceof Problem)) console.error(err);
      const message = err instanceof Problem ? err.message : 'Something went wrong. Try again.';
      const status = err.status || 500;
      if (page) return new Response(message, { status });
      res = Response.json({ error: message }, { status });
    }
    for (const [name, value] of Object.entries(CORS)) res.headers.set(name, value);
    return res;
  },
};
