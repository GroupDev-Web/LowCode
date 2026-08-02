# LowFrame Auth Worker

Cloudflare Worker auth API for LowFrame AI.

## Dashboard Setup

Worker name:

```text
lowframe-auth
```

D1 database:

```text
lowframe-auth-db
```

D1 binding:

```text
DB
```

Variables:

```text
GITHUB_CLIENT_ID = Ov23liPCtr3KanEkigN5
SITE_URL = https://ai.lowframe.site
```

Secret:

```text
GITHUB_CLIENT_SECRET
```

GitHub OAuth callback:

```text
https://lowframe-auth.897mmo0216.workers.dev/callback/github
```

## D1 Schema

Run `schema.sql` in the D1 console for `lowframe-auth-db`.

## Endpoints

- `POST /signup`
- `POST /login`
- `POST /logout`
- `GET /me`
- `GET /login/github`
- `GET /callback/github`
- `POST /recover-password`
