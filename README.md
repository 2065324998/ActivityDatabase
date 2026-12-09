# ActivityDatabase

Users sign up with email/password, upload Garmin activity files
(`.gpx`, `.fit`, `.tcx`), and query them by user, date, and
activity type. Raw files are stored byte-for-byte. GPX/TCX files
are parsed into time-series samples (time, position, elevation,
heart rate, speed, cadence, power where present). FIT record
messages are parsed the same way (timestamp, position, altitude,
heart rate, cadence, speed, power where present) — see
`docs/decisions.md` and `src/fit.js`. In the bundled export
3,030 of the 3,046 `raw_data/workouts/fit` files carry
trackpoints; 12 have none and import as `empty`, and 4 truncated
files fail header validation and are reported as `fit_truncated`.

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

## Demo account (fresh installs)

When the app starts on a database with no users, it creates a
demo account and imports every workout file (`.gpx`, `.fit`,
`.tcx`) under the repo's `raw_data/workouts/` folder through the
same ingest path an upload uses, so `/activities` lists them with
their series and averages straight after logging in. The server
starts accepting traffic first and the import continues in the
background; a restart resumes an unfinished import without
importing any file twice.

- Login with email `demo@example.com` and password
  `demo-password`. These defaults are dummy data for local
  exploration, not secrets. Override them with `DEMO_EMAIL`
  and `DEMO_PASSWORD`.
- It runs once per file: never on a database that already has a
  non-demo user, and never twice for the same file. Set
  `ACTIVITY_SEED=0` to turn it off.
- To add demo data, drop files into `raw_data/workouts/` before
  first boot (any subfolder works). Seed files are only read,
  never moved, changed or deleted. An unparseable file is skipped
  with a warning naming it and its reason while the other files
  still import. Files under `raw_data/health`, `metrics`,
  `summaries`, `routes` and `plans` are never imported.

## Test

```sh
npm test
```

## Smoke test

`npm run smoke` checks a running instance by its content, not just
status codes. It registers (or signs in to) a dedicated smoke account,
uploads the committed `smoke/fixture.gpx`, verifies the stored activity,
its series and its averages against the hand-checked
`smoke/expected.json`, verifies the `GET /activities` list page shows
the activity's name, then deletes what it created. It prints one `SMOKE`
summary line and exits non-zero as `SMOKE FAIL check=<name>` naming the
first failing check, so a timer can run it periodically and act on a
failure.

```sh
SMOKE_BASE_URL=http://127.0.0.1:3001 SMOKE_EMAIL=smoke@example.com \
  SMOKE_PASSWORD='<long-random-value>' npm run smoke
```

With no `SMOKE_BASE_URL` it boots a fresh server on temp dirs instead.
Credentials come only from `SMOKE_EMAIL` / `SMOKE_PASSWORD` and are never
logged. Only the smoke account's own activities are touched. Run timers
serially on one account: the full zero-activities `empty` check runs only
in fresh-boot mode, while target-URL mode only verifies its own created
id is gone. Syntax gate: `node --check scripts/smoke.mjs`.

```sh
# periodic example (cron, every 10 minutes)
*/10 * * * * SMOKE_BASE_URL=http://127.0.0.1:3001 SMOKE_EMAIL=... SMOKE_PASSWORD=... /usr/bin/npm run smoke --prefix /opt/activity-database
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
- A missing or blocked source is never faked: a file with no
  decodable trackpoints imports with `parse_status: "empty"` (or
  `"summary"` when its TCX laps carry totals) so the gap stays
  visible, and an unreadable file is skipped with its reason
  instead of inventing data.
- This repo is public. Never commit user data, uploaded
  files, databases, or `.env` files to it.
