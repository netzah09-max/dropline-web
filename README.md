# Dropline

A small website that schedules videos on YouTube and TikTok.

- **YouTube:** the video goes straight from your browser to YouTube, which publishes it on time.
- **TikTok:** the video goes through `worker.js`, a small Cloudflare Worker, to Buffer, which posts it on time. TikTok does not approve apps made for one person, and Buffer blocks direct calls from other websites. Only one Buffer account can connect.
- **Waiting videos:** `queue.js` keeps them in the browser and `index.html` uploads them one by one, as YouTube's daily limit and Buffer's 10 free TikTok spots allow. The page has to be open for that.

Tests: `node --test test.js`

Update the Worker: `npx wrangler deploy`. Its variables `BUFFER_CLIENT_ID` and `ACCOUNT_ID` stay on Cloudflare.
