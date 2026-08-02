# LowFrame Media Worker

Cloudflare Worker for LowFrame AI image features.

It provides:

- `POST /` or `POST /generate` for image generation through Cloudflare Workers AI.
- `POST /upload` for user image uploads into Cloudflare R2.
- `POST /vision` for asking what an uploaded image shows through `@cf/meta/llama-3.2-11b-vision-instruct`.
- `GET /file/<key>` for serving uploaded images back from R2.

## Why This

Cloudflare Workers do not sleep like Supabase free projects. R2 gives persistent object storage with a free tier, and Workers AI can use `@cf/black-forest-labs/flux-2-klein-4b`, which is smarter than the older lightweight image APIs while still being small and fast.

## Setup

```bash
cd lowframe-media-worker
npm install
npx wrangler login
npx wrangler r2 bucket create lowframe-images
npx wrangler deploy
```

The first time you use image understanding, Cloudflare requires accepting Meta's model license. Read the license prompt Cloudflare returns, then submit the one-time agreement with:

```bash
curl -X POST http://127.0.0.1:8787/vision/agree
```

For the deployed Worker, use:

```bash
curl -X POST https://lowframe-media.897mmo0216.workers.dev/vision/agree
```

After deploy, set `MEDIA_API_URL` in `main.js` to your Worker URL if it is different from:

```js
https://lowframe-media.897mmo0216.workers.dev/
```

## Optional

If you attach a custom domain, set `PUBLIC_BASE_URL` in `wrangler.toml` to that domain. Otherwise the Worker serves uploads from `/file/<key>`.
