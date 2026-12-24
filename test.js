// Run with: node --test test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { uploadVideo, loadChannel, validate } from './youtube.js';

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
  assert.equal((await uploadVideo('t', post, () => {}, 0)).id, 'abc');
  assert.equal(seen.status.privacyStatus, 'private');
  assert.equal(Date.parse(seen.status.publishAt), post.at);
  assert.deepEqual(seen.ranges, [
    `bytes 0-${8 * MB - 1}/${total}`, `bytes ${8 * MB}-${16 * MB - 1}/${total}`, `bytes */${total}`,
    `bytes ${10 * MB}-${18 * MB - 1}/${total}`, `bytes ${18 * MB}-${total - 1}/${total}`,
  ]);
});

test('gives up instead of looping forever', async () => {
  fakeUpload([]);
  await assert.rejects(uploadVideo('t', post, () => {}, 0), /kept dropping/);
  fakeUpload(Array.from({ length: 9 }, () => new Response(null, { status: 308 })));
  await assert.rejects(uploadVideo('t', post, () => {}, 0), /kept dropping/);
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
