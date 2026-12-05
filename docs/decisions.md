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
- FIT: v2 (2026-12-05) implements full record parsing in pure Node
  `src/fit.js` hand-written decoder, no new dependency. The decoder
  reads header + dataSize, loops record headers (normal and
  compressed timestamp), tracks localNum → {arch, globalNum,
  fieldDefs} definitions, decodes base types (enum, sint8/uint8,
  sint16/uint16, sint32/uint32, float32/float64, etc.), skips unknown
  fields/messages and developer data fields without failing. Invalid
  sentinel values (0xFF, 0xFFFF, 0x7FFFFFFF, etc.) map to null, never
  throw. Only global message 20 (record) is mapped to samples:
  field 253 timestamp (FIT epoch 631065600 → ISO), 0/1 position
  semicircles *180/2^31, 2 altitude /5-500, 3 hr, 4 cadence, 6 speed
  /1000, 7 power, plus enhanced altitude 78 and enhanced speed 73 as
  fallback. Compressed timestamp accumulation handles 5-bit offset with
  32s rollover per spec, preserving elapsed_s monotonicity. File order
  preserved into samples {seq,t,elapsed_s,lat,lon,ele_m,hr_bpm,
  speed_mps,cadence,power_w}. Distance/duration reuse shared
  `computeStatsFromSamples` from `src/gpx.js` (haversine). `inspectFit`
  remains the 422 gate; trailing file CRC is best-effort (not required
  for validity). Empty data section yields parse_status `empty`.
- Unsupported remains: chained FIT files (concatenated headers), lap
  (19), session (18), file_id (0) parsing beyond skip, developer field
  content, and fields beyond those listed (temperature, running dynamics).
  Decoder approach: definition-before-data, multiple local defs, unknown
  skip, order preserved, programmatic binary builder per FIT protocol,
  no invented series, no false claim of real Garmin export.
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

## 2026-12-05 — FIT full parsing (AC-1)

- Hand-written decoder chosen over library: ~350 LOC pure Node,
  no dependency, auditable, matches guardrail. Library would add size,
  license, maintenance burden for only record 20 needed by current
  endpoints.
- Never fakes data: unsupported messages/fields skipped, sentinel
  invalid → null, corrupt file → 422 with no row/file leak. Parse
  happens before BEGIN IMMEDIATE, rollback + unlink on failure.
- Remaining unsupported: chained files, lap/session, file_id details,
  developer fields content, temperature/respiration/running dynamics.
  Documented as future extension.

## Open (not decided)

- UI: upload/list/charts, or API-only indefinitely?
- FIT extensions: which Garmin fields beyond hr/speed/cadence/power
  (temperature, respiration, running dynamics) are required next?
- File retention / quotas / max activities per user.
- Whether activities can be shared with other users, and
  under what visibility model (private by default in v1).
- Deployment host, TLS termination, backups for
  `data/` (SQLite file + uploads directory must be backed
  up together), and Horizon project setup for this repo.
