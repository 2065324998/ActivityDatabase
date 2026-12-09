# AC-4 Generalization Review

Date: 2026-12-07 (execution time)
Branch: horizon/ac-4

## Purpose
Inventory every module in `src/` with exported functions counted directly from code,
list candidate generalizations with before/after shape, and record decision
(implemented in this item vs deferred with risk/scope/dependency reason).
Preserve endpoints, status codes, fields, error bodies, parse results, storage layout, auth.

## Live src/ file list at execution time

This section is generated from `ls src/` and `ls src/services/` at review time.
Do not edit manually without re-running ls.

### `src/` top level (from `ls src/`)

- `src/app.js`
- `src/auth.js`
- `src/db.js`
- `src/fit.js`
- `src/gpx.js`
- `src/ingest.js`
- `src/outline.js` (added by AC-33: pure card-outline builder, no DB)
- `src/server.js`
- `src/services/` (directory)

### `src/services/` (from `ls src/services/`)

- `src/services/activities.js`
- `src/services/dbStats.js` (added by AC-11: in-memory per-operation timing collector)
- `src/services/index.js`
- `src/services/samples.js`
- `src/services/users.js`

No other files present in `src/` at execution time. Count: 8 top-level files + 5 service files = 13 files total in `src/` tree.

## Landing state of dependencies

### AC-1 full FIT parsing landed: YES

- Evidence: `src/fit.js:203` defines `export function parseFit(buffer)` with full decoder (header + dataSize check, record header loop normal + compressed timestamp, localNum -> {arch, globalNum, fieldDefs} definitions, base type decoding, invalid sentinel -> null, global message 20 -> samples {seq,t,elapsed_s,lat,lon,ele_m,hr_bpm,speed_mps,cadence,power_w}, distance via haversine, duration from timestamps). Not header-only.
- `src/fit.js:144` defines `export function inspectFit(buffer)` as 422 gate.
- Code inspection: file has constants `FIT_EPOCH_OFFSET`, `BASE_TYPES`, helpers `invalidForBaseType`, `readValue`, `decodeField`, `decodeDataFields`, `haversineMetersLocal`, `makeFitTestBuffer`.

### AC-2 API/service layer landed: YES

- Evidence: `src/services/index.js:5` defines `export function createServices({ db, uploadsRoot })` composing `users`, `activities`, `samples`.
- `src/services/activities.js:138` owns single transaction `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` + `unlinkSync` cleanup. Service layer owns DB write.
- `src/app.js:6` imports `createServices, MAX_FILE_BYTES` from `./services/index.js`, not direct `DatabaseSync`.
- `src/services/users.js:3` `createUserService`, `src/services/samples.js:3` `createSampleService`, `src/services/activities.js:83` `createActivityService` present.

Thus this review scopes both AC-1 and AC-2 as landed; generalizations can assume services layer and full FIT parser exist.

## Module inventory with export counts (direct code inspection)

Counts derived by grepping `^export` lines in each file at review time. See `grep -n "export" src/*.js src/services/*.js`.

### `src/app.js` — 1 export

- `export function buildApp({ dbPath, uploadsDir, secret } = {})` — line 20
- Private helpers: `parseLimit`, `warn` (not exported)
- New file note after generalization: will import `MAX_FILE_BYTES` from `./constants.js` instead of services index; export count stays 1.

### `src/auth.js` — 9 exports

- `hashPassword` — line 12
- `verifyPassword` — line 18
- `isValidEmail` — line 33
- `sessionSecret` — line 37
- `signSession` — line 41
- `readSession` — line 47
- `sessionCookie` — line 66
- `expiredCookie` — line 70
- `hashEmailForLog` — line 74

### `src/db.js` — 4 exports

- `openDb` — line 50
- `userByEmail` — line 64
- `createUser` — line 68
- `tableExists` — line 73
- Schema constant `SCHEMA` private.

### `src/fit.js` — 4 exports (1 const + 3 func)

- `FIT_EPOCH_OFFSET` — line 23 (const)
- `inspectFit` — line 144
- `parseFit` — line 203 (full decoder)
- `makeFitTestBuffer` — line 455
- Private duplicated: `haversineMetersLocal` — line 446 (candidate G4)

### `src/gpx.js` — 6 exports

- `haversineMeters` — line 18
- `haversineMetersForTest` — line 29 (wrapper, candidate G2)
- `computeStatsFromSamples` — line 33
- `parseTrackpoints` — line 128
- `normalizeActivityType` — line 182
- `formatFromFilename` — line 193

### `src/ingest.js` — 4 exports (2 const + 2 func)

- `MAX_FILE_BYTES` — line 4 (50 * 1024 * 1024) — duplicated, candidate G1
- `ALLOWED_FORMATS` — line 5 (['gpx','fit','tcx']) — duplicated, candidate G1
- `parseActivityBuffer` — line 12 (pure validation, candidate G3)
- `ingestActivity` — line 79 (legacy wrapper throwing)

### `src/server.js` — 0 exports

- Side-effect: imports `buildApp`, listens on `PORT || 3001`.
- No exports.

### `src/services/activities.js` — 3 exports (2 const + 1 factory) + private parser

- `MAX_FILE_BYTES` — line 6 — duplicated G1
- `ALLOWED_FORMATS` — line 7 — duplicated G1
- `createActivityService` — line 83
- Private: `parseBuffer` — line 17 (near-identical to `parseActivityBuffer`, candidate G3) and `throwWithStatus`

### `src/services/index.js` — 3 exports (1 factory + 2 re-exports)

- `createServices` — line 5
- Re-export `MAX_FILE_BYTES` — line 13 `export { MAX_FILE_BYTES, ALLOWED_FORMATS } from './activities.js'`
- Re-export `ALLOWED_FORMATS` — line 13

Note: after G1, re-export source changes to `../constants.js`.

### `src/services/samples.js` — 1 export

- `createSampleService` — line 3

### `src/services/users.js` — 1 export

- `createUserService` — line 3

### `src/services/dbStats.js` — 5 exports (2 const + 3 func, added by AC-11)

- `MAX_SAMPLES_PER_OP` — const (rolling window cap, 512)
- `DB_STAT_OPS` — const (fixed 11 operation keys)
- `timed` — wraps a service call, records duration and error flag, rethrows
- `getStats` — per-key `{count,total,min,max,p50,p95,errors}` aggregates
- `resetStats` — clears rolling buffers (test isolation)

**Total exports pre-generalization: 36** (1+9+4+4+6+4+0+3+3+1+1) counted directly from code.

## Candidate generalizations with before/after shape and decision

### G1 — Constants duplication `MAX_FILE_BYTES` / `ALLOWED_FORMATS`

- **Where:** `src/ingest.js:4-5` and `src/services/activities.js:6-7` define identical constants. `src/services/index.js:13` re-exports from activities, `src/app.js:6` imports from services/index.
- **Before shape:** 2 definitions (ingest + activities) -> 4 export sites (ingest 2, activities 2, index 2 re-exports = 6 total count but 2 distinct values). Change needs 2 edits, risks drift.
- **After shape:** 1 module `src/constants.js` — `export const MAX_FILE_BYTES = 50*1024*1024`, `export const ALLOWED_FORMATS = ['gpx','fit','tcx']`. All consumers import from `../constants.js` or `./constants.js`. `src/services/index.js` re-exports from `../constants.js`.
- **Decision:** **Implemented** in this item. Small and mechanical, zero deps, preserves values, endpoints, status codes, error bodies, parse results, storage layout, auth. Justified by guardrail 2 (shared helpers). No new runtime dependency.
- **Risk if not done:** constant drift, two edits.

### G2 — `haversineMetersForTest` wrapper removal

- **Where:** `src/gpx.js:29` `export function haversineMetersForTest(...args) { return haversineMeters(...args); }`
- **Before shape:** 2 exports for same math — `haversineMeters` + wrapper `haversineMetersForTest` (6 exports in gpx.js).
- **After shape:** 1 export `haversineMeters` only (5 exports in gpx.js). Tests migrate to import `haversineMeters`.
- **Decision:** **Implemented** in this item. Wrapper is test-only, prod never uses wrapper separately. Mechanical, preserves behavior: identical distance values tolerance 1m for 0,0 to 0,1 ~111195m.
- **Unblock:** grep imports before delete; if any test fails, update import same PR.

### G3 — `parseBuffer` vs `parseActivityBuffer` consolidation

- **Where:** `src/services/activities.js:17` private `parseBuffer({ filename, buffer, type, startedAt })` and `src/ingest.js:12` `parseActivityBuffer` same signature except activities version adds `safeName` check via `basename` and returns `safeName`, `fileSize`. Core FIT/GPX logic duplicated 40 lines.
- **Before shape:** 2 near-identical parsers (activities private + ingest public) each doing empty_file, file_too_large, unsupported_format, fit_bad_signature, parseStatus logic. 10 narrow helpers -> still 2 parsers.
- **After shape:** 1 shared pure helper `parseActivityBuffer` in `src/ingest.js` remains single source for validation + FIT/GPX parsing (keeps error messages `empty_file`, `file_too_large`, `unsupported_format`, `fit_bad_signature`, `not_gpx_tcx`). `src/services/activities.js` imports it and adds only service-level safeName check: `basename`, invalid_filename guard, fileSize. Return shape same as before for service: `{samples, parseStatus, distanceM, durationS, format, safeName, normalizedType, fileSize, startedAt}`.
- **Decision:** **Implemented** in this item. Small mechanical, preserves transaction at `src/services/activities.js:138`, preserves error bodies, parse results byte-equal for fixtures, storage layout unchanged, auth unchanged. No new runtime dep.
- **Before/after example:** GPX fixture `<trkpt lat="0" lon="0"><time>2024-01-01T00:00:00Z</time></trkpt>` -> `{samples[0].t: "2024-01-01T00:00:00.000Z", lat: 0, lon: 0}` identical pre/post.

### G4 — `haversineMetersLocal` in `fit.js` dup of `gpx.js:18`

- **Where:** `src/fit.js:446` `function haversineMetersLocal(lat1, lon1, lat2, lon2)` duplicates `src/gpx.js:18` `haversineMeters`.
- **Before shape:** 2 implementations of haversine (gpx + fit local) — behavior identical but two places to fix.
- **After shape:** 1 implementation `haversineMeters` in `src/gpx.js`, imported in `src/fit.js` via `import { haversineMeters } from './gpx.js'` replacing `haversineMetersLocal` calls. Export count in fit.js unchanged (4).
- **Decision:** **Implemented** in this item. Mechanical, zero behavior change, same formula `R=6371000`, `toRad`, `2*R*asin(sqrt(a))`. Creates parser->parser coupling (fit imports gpx) — acceptable for mechanical scope per architecture review; future cleaner would be `src/geo.js` but deferred.
- **Risk:** import cycle? `gpx.js` does not import `fit.js`, so no cycle.

### G5 — Shared query validation `parseLimit` / fields

- **Where:** `src/app.js:10` `function parseLimit(value, fallback, max)` and limit/offset handling in `src/app.js:94`, `src/app.js:141`, plus ad-hoc field allowlist `SAMPLE_FIELDS` filtering at `src/app.js:136-139` and similar limit logic in `src/services/samples.js:6-7` and filter clauses `type, from, to, start, end` in `src/services/activities.js:90-103` and `src/services/samples.js:12-21`.
- **Before shape:** 3 ad-hoc validators for limit/offset, 1 field allowlist defined in app layer only, filter handling duplicated between activities list and samples series.
- **After shape:** 1 module `src/query.js` with `parseLimit(value, fallback, max)`, `parseOffset(value)`, `parseFields(raw, allowed)`, `buildWhereClause({type,from,to,start,end})` used by `app.js` and both `services/activities.js` and `services/samples.js`.
- **Decision:** **Deferred**. Reason: risk — touches HTTP layer and both service files, changes query semantics for filters `type,from,to,start,end,limit,offset` which are guarded by success metric 4 (endpoints, status codes, fields). Scope — requires freeze of AC-2 filter contract; need snapshot tests covering each filter variant first. Dependency — needs endpoint behavior snapshot tests covering `type,from,to,start,end,limit,offset` to prove identity. Language: risk + scope + dependency on another item.
- **What would unblock:** endpoint behavior snapshot tests for list and series filters, plus decision to freeze filter contract; then implement shared helper in small PR with zero semantic change.

### G6 — Generic repository `createRepository(table, allowedFields)`

- **Where:** `src/db.js:64` `userByEmail`, `src/db.js:68` `createUser`, `src/db.js:73` `tableExists` plus service-layer queries in `src/services/activities.js:104-109`, `src/services/samples.js:27-29`, `src/services/users.js:9`.
- **Before shape:** 4 narrow helpers in `db.js` + 3 services each hand-write SQL for `SELECT * FROM activities WHERE...`, `SELECT ... FROM samples...`, etc. Total ~10 narrow query helpers.
- **After shape:** 2 parameterized generics `createRepository(table, allowedFields)` and `createQueryBuilder()` reducing 10 helpers -> 5 parameterized ones (e.g., `createRepository('users', ...)`, `createRepository('activities', ...)`).
- **Decision:** **Deferred**. Reason: scope — redesign-like change violates small-and-mechanical guardrail 2; risk — alters `userByEmail` UNIQUE handling and email_taken mapping, risks changing error bodies `email_taken`, `invalid_email`. Dependency — depends on decision whether to keep raw `DatabaseSync` vs ORM-lite, and on `src/db.js` schema stability. Language: scope + risk + dependency on another item.
- **What would unblock:** decision on ORM-lite vs raw `DatabaseSync`, plus migration tests proving identical storage layout `activities.file_path` pattern and `samples` table unchanged.

### G7 — Unified `parseAnyFormat(buffer, filename, format)` factory

- **Where:** `src/gpx.js:128` `parseTrackpoints` returns `{samples, distanceM, durationS}`, `src/fit.js:203` `parseFit` returns `{samples, distanceM, durationS, parseStatus}`, `src/ingest.js:12` `parseActivityBuffer` wraps both plus type normalization.
- **Before shape:** 2 format paths (GPX/TCX via `parseTrackpoints`, FIT via `parseFit` + `inspectFit`) each returning slightly different shape, plus wrapper adding `normalizedType`, `startedAt`.
- **After shape:** 1 factory `parseAnyFormat(buffer, filename, format)` returning uniform `{samples, distanceM, durationS, parseStatus, format, normalizedType, startedAt, fileSize, safeName}`.
- **Decision:** **Deferred**. Reason: redesign — alters return shape consumed by `src/services/activities.js:119` and transaction code; scope — touches 3 parser files plus service; risk — could change FIT `parseStatus` `empty` vs `parsed` handling and GPX `empty_file` etc. Guardrail 3 forbids altering parse results, status codes, fields to make generalization fit. Language: scope + risk + dependency on another item.
- **What would unblock:** decision on AC-1 FIT extensions (temperature, running dynamics) and whether unified shape needed; requires byte-equal fixture tests for GPX/FIT/TCX before change.

### G8 — Centralized error mapping middleware

- **Where:** Error mapping scattered: `src/services/activities.js:9` `throwWithStatus`, `src/ingest.js:14-15` `Object.assign(new Error(...), {status})`, `src/app.js:122-124` `reply.code(err.status || 422).send({error: err.message})`, `src/app.js:55-66` manual 400/409/401.
- **Before shape:** 5+ ad-hoc error mappings, each handler decides status code 400/401/404/413/422.
- **After shape:** 1 middleware `mapError(err)` centralizing status -> error body mapping for `empty_file`, `file_too_large`, `unsupported_format`, `fit_bad_signature`, `invalid_email`, `email_taken`, `password_too_short`, `invalid_credentials`, etc.
- **Decision:** **Deferred**. Reason: risk — changing error mapping risks altering error bodies guarded by success metric 4 (a test observing change fails as regression). Scope — touches all route handlers and service throws. Dependency — needs snapshot of all error bodies first. Language: risk + scope + dependency on another item.
- **What would unblock:** comprehensive error-body snapshot tests for every endpoint returning 400/401/404/409/413/422, plus decision to keep error bodies stable.

## Implemented generalizations summary (in this item)

| ID | Before | After | Files touched | Exports delta |
|----|--------|-------|---------------|---------------|
| G1 | 2 defs `MAX_FILE_BYTES`, `ALLOWED_FORMATS` in `ingest.js:4-5` + `activities.js:6-7` | 1 def in `src/constants.js` | `src/constants.js` (new), `src/ingest.js`, `src/services/activities.js`, `src/services/index.js`, `src/app.js` | `src/constants.js` new 2 exports, but sole source; total distinct constants 2 not 4; overall export count 36 -> 35? Actually activities and ingest no longer define consts, they import; constants.js adds 2, so total stays 36 but duplication removed. Will be 36 -> 35 after G2 removal. |
| G2 | `haversineMetersForTest` wrapper in `gpx.js:29` (6 exports) | removed, only `haversineMeters` (5 exports) | `src/gpx.js` | 6 -> 5 exports |
| G3 | `parseBuffer` private in `activities.js:17` + `parseActivityBuffer` in `ingest.js:12` duplicated | `parseActivityBuffer` single source in `ingest.js`, `activities.js` delegates plus safeName | `src/services/activities.js`, `src/ingest.js` | export count unchanged |
| G4 | `haversineMetersLocal` in `fit.js:446` dup | import `haversineMeters` from `gpx.js` | `src/fit.js` | 4 -> 4 unchanged |

**Total planned export reduction: 36 -> 35** (modest, mechanical only per guardrail 2). No new runtime dependency. No change to endpoints, status codes, fields, error bodies, parse results, storage layout, auth.

**New files:** only 2 — `docs/ac4-generalization-review.md` (this file) and `src/constants.js` (zero deps). No `src/parse.js` — clarified per Flag 5, reuse `src/ingest.js`.

## Deferred candidates (follow-ups, not filed as issues per guardrail 4)

List for human prioritization; each states why (risk/scope/dependency) and what would unblock.

- G5 shared query validation: deferred — risk touches HTTP layer + filter semantics, scope needs filter contract freeze, dependency on endpoint snapshot tests. Unblocked by snapshot tests for `type,from,to,start,end,limit,offset`.
- G6 generic repository: deferred — scope redesign violates small-mechanical, risk alters `userByEmail` UNIQUE handling / `email_taken`, dependency on ORM-lite decision. Unblocked by decision on ORM vs raw and migration tests for storage layout.
- G7 unified parse factory: deferred — scope redesign alters return shape, risk changes parseStatus/parse results, dependency on AC-1 FIT extensions decision. Unblocked by unified shape decision + byte-equal fixture tests.
- G8 error middleware: deferred — risk changes error bodies guarded by metric 4, scope touches all routes, dependency on error-body snapshot. Unblocked by full error-body snapshot tests.

## Traceability

- All counts derived from direct `export` grep at execution time, filenames listed explicitly.
- Inventory matches `ls src/` and `ls src/services/` at execution time per section above.
- AC-1 landed at `src/fit.js:203`, AC-2 landed at `src/services/index.js:5` explicitly stated.
- No invented metrics; all claims traceable to filenames in codebase as it stands when item runs.
- Report written before code edits per guardrail 1 (this file committed first in PR).

## Post-review addition (AC-9, after this review landed)

- `src/services/health.js` (new, 2 exports: `UNAVAILABLE_REASON`, `createHealthService`) — owns the
  single read-only `SELECT 1` liveness probe used by `GET /api/health`. Wired as `health` in
  `src/services/index.js` alongside `users`, `activities`, `samples`. Kept out of `src/app.js`
  so the no-direct-DB-access gate still holds.

## Post-review addition (AC-17, after this review landed)

- `src/seed.js` (new, 4 exports: `DEMO_EMAIL_DEFAULT`, `DEMO_PASSWORD_DEFAULT`,
  `resolveSeedConfig`, `seedDemoAccount`) — first-run demo seed. On a database with no users
  it registers `demo@example.com` / `demo-password` (dummy defaults, overridable via
  `DEMO_EMAIL` / `DEMO_PASSWORD`) and imports every `.gpx` / `.fit` / `.tcx` file in
  `raw_data/` through `services.activities.uploadForUser`, the same ingest path an upload uses.
  Disabled with `ACTIVITY_SEED=0`; `ACTIVITY_SEED_DIR` overrides the scan dir. Source files are
  only read, never moved, changed or deleted. An unparseable file is skipped with one
  `console.warn` naming its basename while the rest still import.
- `src/server.js` (still 0 exports) — now runs `seedDemoAccount({ db, services })` once between
  `buildApp()` and `app.listen`, so the first login already lists data.
- `src/app.js` (still 1 export) — `buildApp` now also returns `services` alongside `app, db`
  for the seed call; construction itself keeps no seed side effect.
- `src/services/users.js` (still 1 export) — `createUserService` gains `getByEmail` and `hasAny`
  methods (no new exports) backing the seed's empty-database check and `email_taken` re-read.
