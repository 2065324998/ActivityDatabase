export const UNAVAILABLE_REASON = 'database_unavailable';

export function createHealthService({ db }) {
  return {
    ping() {
      const start = Date.now();
      db.prepare('SELECT 1').get();
      return { queryTimeMs: Date.now() - start };
    },
  };
}
