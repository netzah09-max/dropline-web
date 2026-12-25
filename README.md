# Dropline

A small website that schedules videos on YouTube and TikTok.

- **YouTube:** the video goes straight from your browser to YouTube, which publishes it on time.
- **TikTok:** the video goes through `worker.js`, a small Cloudflare Worker, to Buffer, which posts it on time. TikTok does not approve apps made for one person, and Buffer blocks direct calls from other websites. Only one Buffer account can connect.

Tests: `node --test test.js`

Update the Worker: `npx wrangler deploy`. Its variables `BUFFER_CLIENT_ID` and `ACCOUNT_ID` stay on Cloudflare.
