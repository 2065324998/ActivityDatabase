import { join } from 'node:path';
import { timed } from './dbStats.js';

export function createSampleService({ db, uploadsRoot }) {
  return {
    getSeriesForActivity(activityRow, { fields, limit, offset, start, end } = {}) {
      return timed('series-query', () => {
        const l = limit != null ? limit : 1000;
        const o = offset != null ? offset : 0;
        const selected = Array.isArray(fields) && fields.length ? fields : null;
        // fields are validated by caller against SAMPLE_FIELDS; default handled there
        const cols = selected ? selected.map((f) => `"${f}"`).join(', ') : null;

        const clauses = ['activity_id = ?'];
        const params = [activityRow.id];
        if (start) {
          clauses.push('t >= ?');
          params.push(String(start));
        }
        if (end) {
          clauses.push('t <= ?');
          params.push(String(end));
        }

        // If caller did not provide selected, we need to return all default fields but query is built by caller?
        // For safety, if cols is null we select all known columns via *
        // But the service expects fields to be already filtered to allowed list, matching app.js behavior.
        const selectCols = cols || '"seq", "t", "elapsed_s", "lat", "lon", "ele_m", "hr_bpm", "speed_mps", "cadence", "power_w", "distance_m"';
        const rows = db
          .prepare(`SELECT ${selectCols} FROM samples WHERE ${clauses.join(' AND ')} ORDER BY seq LIMIT ? OFFSET ?`)
          .all(...params, l, o);
        const total = db.prepare(`SELECT COUNT(*) AS n FROM samples WHERE ${clauses.join(' AND ')}`).get(...params).n;
        return { rows, total, fields: selected };
      });
    },

    getAveragesForActivity(activityRow, { start, end } = {}) {
      return timed('averages-query', () => {
        const clauses = ['activity_id = ?'];
        const params = [activityRow.id];
        if (start) {
          clauses.push('t >= ?');
          params.push(String(start));
        }
        if (end) {
          clauses.push('t <= ?');
          params.push(String(end));
        }
        const agg = db
          .prepare(
            `SELECT COUNT(*) AS sample_count, AVG(hr_bpm) AS avg_hr, MAX(hr_bpm) AS max_hr,
                  AVG(speed_mps) AS avg_speed, MAX(speed_mps) AS max_speed,
                  AVG(cadence) AS avg_cadence, AVG(power_w) AS avg_power,
                  COUNT(hr_bpm) AS hr_count, COUNT(cadence) AS cadence_count,
                  COUNT(power_w) AS power_count, COUNT(ele_m) AS ele_count,
                  COUNT(speed_mps) AS speed_count, COUNT(distance_m) AS distance_count,
                  MIN(t) AS first_t, MAX(t) AS last_t
             FROM samples WHERE ${clauses.join(' AND ')}`,
          )
          .get(...params);
        return agg;
      });
    },

    // Service-time stat: this only joins paths, so durations stay near zero by design.
    getRawFilePath(activityRow) {
      return timed('raw', () => join(uploadsRoot, activityRow.file_path));
    },
  };
}
