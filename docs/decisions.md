# Decisions

Recorded decisions for ActivityDatabase. A decision is changed
only by a new entry here with a date and reason; code must not
silently contradict this log.

## 2026-12-04 — Stack and shape

- Node ESM + Fastify + SQLite via Node's built-in
  `node:sqlite` (no native dependency), matching the
  Horizon/WorkEfficiency stack already running on the
  devservers. Node >= 22.5 required.
- API-first scaffold, no UI in v1. Queries are HTTP endpoints;
  a UI (upload, list, charts) is a follow-on epic, not a
  placeholder in this repo.
- Single service, single SQLite file, files on local disk.
  No separate time-series database in v1; samples are rows
  in `samples`, indexed by `(activity_id, seq)`.

## 2026-12-04 — Auth and "regular encryption", interpreted

- Passwords: scrypt, salted per user, never stored or logged
  in plaintext. Minimum password length 10 characters.
- Sessions: HMAC-signed cookies, 12 hours, HttpOnly,
  SameSite=Lax. No bearer tokens in v1.
- Transport encryption (HTTPS/TLS) is a deployment concern
  (reverse proxy / hosting), not code in this repo.
- No field-level encryption of activity data in v1, and no
  end-to-end encryption. If either is required, it is a
  separate decision with key-management design — do not
  assume it from the word "encryption" in the gist.

## 2026-12-04 — Files, formats, and time series

- Raw files are stored byte-for-byte under
  `data/uploads/<activityId>/<original filename>` and served
  back unchanged. Nothing ever rewrites them.
- GPX 1.1 and TCX trackpoints are parsed in `src/gpx.js`
  with a small purpose-built parser (no XML dependency):
  `trkpt`/`Trackpoint` blocks, time, elevation, heart rate,
  speed, cadence, power where present. Speed is computed
  from positions and timestamps when a point carries no
  speed. Limits are documented in `src/gpx.js`.
- FIT: v1 validates the file header only (size, `.FIT`
  signature, data size) and stores the file with
  `parse_status: "needs-parser"` and zero samples. Full FIT
  record-definition parsing is a spike: evaluate a maintained
  FIT library or implement definition-message decoding, with
  tests against real Garmin exports, before claiming FIT
  time series. Until then, FIT averages report no samples
  rather than invented values.
- Activity types are normalized: running→`run`,
  cycling/bike→`ride`, swimming→`swim`, walking→`walk`,
  hiking→`hike`, workout→`workout`, anything else→`other`.
  The original filename and format are always kept.
- Distance is haversine distance over ordered trackpoints,
  computed once at ingest and stored on the activity.
  Averages are SQL aggregates over stored samples.

## 2026-12-04 — Queries and ownership

- Every activity, series, average, and raw download is
  scoped to the logged-in user. Requesting another user's
  activity returns 404 (not 403), so existence is not
  leaked.
- List filters are `type`, `from`, `to` (ISO dates or
  timestamps, compared against `started_at`), `limit`
  (default 100, max 1000) and `offset`.
- Series `limit` defaults to 1000, max 10000. Field
  selection is a comma list of known sample fields only.

## Open (not decided)

- UI: upload/list/charts, or API-only indefinitely?
- FIT parser: library vs hand-written decoder, and which
  Garmin fields beyond heart rate/speed/cadence/power are
  required (e.g. temperature, respiration, running dynamics)?
- File retention / quotas / max activities per user.
- Whether activities can be shared with other users, and
  under what visibility model (private by default in v1).
- Deployment host, TLS termination, backups for
  `data/` (SQLite file + uploads directory must be backed
  up together), and Horizon project setup for this repo.
