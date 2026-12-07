# ActivityDatabase

Users sign up with email/password, upload Garmin activity files
(`.gpx`, `.fit`, `.tcx`), and query them by user, date, and
activity type. Raw files are stored byte-for-byte. GPX/TCX files
are parsed into time-series samples (time, position, elevation,
heart rate, speed, cadence, power where present). FIT files are
stored and header-checked in v1; full FIT record parsing is a
tracked spike, not faked — see `docs/decisions.md` and
`src/fit.js`.

## What is implemented (v1 scaffold)

- Auth: register/login/logout/me. Passwords are hashed with
  scrypt (salted, no plaintext ever stored). Sessions are
  signed cookies (12 hours). A user can only ever see their
  own activities; another user's id returns 404.
- Upload: `POST /api/activities/upload?filename=<name>&type=<type>&startedAt=<ISO>`
  with the raw file as the request body
  (`Content-Type: application/octet-stream`, max 50 MB).
  The file is validated and parsed before anything is stored:
  a bad file returns 422 and stores nothing.
- Time series: `GET /api/activities/:id/series` (fields,
  time window, limit/offset).
- Averages: `GET /api/activities/:id/averages` (sample count,
  duration, distance, average/max heart rate and speed,
  average cadence/power). Distance is computed from track
  positions with the haversine formula at ingest and stored
  on the activity.
- Raw download: `GET /api/activities/:id/raw` streams the
  original file byte-for-byte.
- List/query: `GET /api/activities?type=&from=&to=&limit=&offset=`
  (`from`/`to` are ISO dates or timestamps compared against
  `started_at`).
- Database stats: `GET /api/stats/db` (authenticated) returns
  per-operation `{count,total,min,max,p50,p95,errors}` timing over a
  rolling in-memory window (last 512 samples per operation, no table).
  Values are service time, not pure database time: `activity-insert`
  covers parse plus file write plus inserts, and `raw` only joins paths
  so it stays near zero.

## Run it

```sh
cp .env.example .env   # fill in SESSION_SECRET; never commit .env
npm install
npm run dev            # API on http://127.0.0.1:3001
```

Environment variables: `PORT` (default 3001), `HOST`
(default `127.0.0.1`), `SESSION_SECRET` (signs session
cookies; if unset, an ephemeral secret is generated at
startup and sessions do not survive a restart),
`ACTIVITY_DB` (default `./data/activity.db`),
`ACTIVITY_UPLOADS` (default `./data/uploads`).

## Test

```sh
npm test
```

## Example (curl)

```sh
# register, saving the session cookie
curl -s -c cookies.txt -H 'Content-Type: application/json' \
  -d '{"email":"runner@example.com","password":"a-long-password-123"}' \
  http://127.0.0.1:3001/api/auth/register
# upload a GPX file
curl -s -b cookies.txt --data-binary @ride.gpx \
  "http://127.0.0.1:3001/api/activities/upload?filename=ride.gpx&type=ride&startedAt=2026-11-20T07:00:00Z"
# averages and series for the returned activity id
curl -s -b cookies.txt http://127.0.0.1:3001/api/activities/1/averages
curl -s -b cookies.txt "http://127.0.0.1:3001/api/activities/1/series?limit=10"
```

## Data rules

- Raw files are never modified, re-encoded, or deleted by
  queries. Only the original uploaded bytes are ever served
  back.
- No passwords, tokens, or session secrets are stored in
  the repo, logs, or issue bodies. Sessions are cookies only.
- A missing or blocked source is never faked: FIT time
  series are empty until the parser spike lands, and the
  activity records `parse_status: "needs-parser"` so the
  gap stays visible.
- This repo is public. Never commit user data, uploaded
  files, databases, or `.env` files to it.
