# LowFrame AI

LowFrame AI is a static browser app for GitHub Pages.

It runs from:

- `index.html`
- `main.js`
- `style.css`

No Python server is required for the static version.

## What Works On GitHub Pages

- Black and white chat UI.
- Basic Markdown rendering with code blocks.
- Code generation templates for Java, Python, JavaScript, and C++.
- Browser-side math calculation.
- Public lookup through 40+ no-key public endpoints, including Wikipedia, Wikidata, DuckDuckGo Instant Answer, ESPN sports team data, Minecraft Wiki, Fandom wikis, Stack Exchange, Simple Wikipedia, Wiktionary, Wikiquote, Wikibooks, Wikiversity, Wikivoyage, Wikinews, Wikimedia Commons, Wikisource, MDN, Hacker News, Crossref, OpenAlex, Semantic Scholar, arXiv, PubMed, TVMaze, Jikan, PokeAPI, OpenStreetMap, MusicBrainz, iTunes Search, Open Food Facts, GBIF, iNaturalist, CoinGecko, World Bank, Universities, crates.io, RubyGems, Packagist, Maven Central, NuGet, Docker Hub, Homebrew, Mojang's Minecraft manifest, Minecraft server ping, Open-Meteo weather, Open Library, Free Dictionary API, GitHub, npm, and PyPI.
- Temporary browser memory through `localStorage` for follow-up corrections and troubleshooting context.
- Accounts through the `lowframe-auth` Cloudflare Worker, including email/password, GitHub login, logout, and recovery-code password reset.
- Fetch mode for public internet images from Wikipedia, Wikimedia Commons, and Openverse.
- Image upload metadata inspection.
- Optional hosted image generation and image upload storage through `lowframe-media-worker`.

## What Was Removed

- Permanent memory.
- Training.
- Repo-root file writing.
- Python backend requirement.

Static GitHub Pages cannot write to repo files and cannot safely store private API keys for all users.

## Deploy

Upload these files to a GitHub repo:

```text
index.html
main.js
style.css
```

Then enable GitHub Pages for the repo.

For hosted image generation/uploads, deploy the Worker in `lowframe-media-worker` too:

```bash
cd lowframe-media-worker
npm install
npx wrangler login
npx wrangler r2 bucket create lowframe-images
npx wrangler deploy
```

If your upload Worker URL is different, update `MEDIA_API_URL` near the top of `main.js`.

For accounts, deploy the Worker in `lowframe-auth-worker` or paste `lowframe-auth-worker/src/worker.js` into the Cloudflare dashboard Worker named `lowframe-auth`. Run `lowframe-auth-worker/schema.sql` in the D1 database console first.

## Local Preview

You can still preview locally with any static server:

```bash
python3 -m http.server 8080
```

Then open:

```text
http://127.0.0.1:8080
```
