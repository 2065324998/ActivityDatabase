# raw_data

Raw files from one Garmin Connect data export (`DI_CONNECT`), sorted by what
they hold. Files keep their export names and bytes; nothing is converted.

| Folder | Contents | Source in the export |
|---|---|---|
| `workouts/tcx` | 109 TCX workouts (113 `<Activity>` elements) | `DI-Connect-Uploaded-Files/*.zip` |
| `workouts/fit` | 3,046 FIT activity files (FIT file type 4) | `DI-Connect-Uploaded-Files/*.zip` |
| `health/sleep` | 5,801 FIT sleep files (type 49) and 27 `*_sleepData.json` | uploaded-files zips, `DI-Connect-Wellness` |
| `health/daily` | 11,220 FIT daily monitoring files (type 32): heart rate, stress, steps | uploaded-files zips |
| `health/hrv` | 712 FIT HRV status files (type 68) and 5 `*_healthStatusData.json` | uploaded-files zips, `DI-Connect-Wellness` |
| `metrics` | 143 JSON files: VO2 max, training load and history, readiness, race predictions, endurance and hill scores | `DI-Connect-Metrics` |
| `summaries` | 11 `*_summarizedActivities.json`: Garmin's own summary of each activity, with sport and start time | `DI-Connect-Fitness` |
| `routes` | 9 FIT courses (type 6), 1,804 FIT segment lists (type 35) and the courses JSON | uploaded-files zips, `DI-Connect-Routing` |
| `plans` | 84 FIT planned workouts (type 5), `*_workout.json` and `*_trainingPlan.json` | uploaded-files zips, `DI-Connect-Fitness` |

Demo seed: a fresh database imports only `workouts/` (`.gpx`, `.fit`,
`.tcx`, any subfolder) — 109 TCX files become 113 activities and every
readable FIT file becomes one activity. The 4 cut-off files below are
reported with reason `fit_truncated`; the 12 trackpoint-less files import
as `empty`. Nothing else in this folder is ever imported.

Known gaps in the export itself:

- 4 files in `workouts/fit` are cut off: their headers promise 100–325 KB but
  each holds 56–63 bytes (`dado0583_20246135880.fit`, `dado0583_2699558100.fit`,
  `dado0583_2702264833.fit`, `dado0583_2707563614.fit`).
- 12 files in `workouts/fit` have no trackpoints; 8 of them have one lap with
  session totals.

Not included: account and personal data (contact, profile, social, consent,
device backups and settings) and FIT file types the public FIT profile does not
name (about 13,000 files, mostly types 44 and 41).
