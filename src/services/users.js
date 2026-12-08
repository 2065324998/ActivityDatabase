import { hashPassword, verifyPassword } from '../auth.js';
import { timed } from './dbStats.js';

export function createUserService({ db }) {
  return {
    register({ email, password }) {
      return timed('user-create', () => {
        const normalized = String(email).toLowerCase();
        const hash = hashPassword(password);
        try {
          const info = db.prepare('INSERT INTO users (email, password_hash) VALUES (?, ?)').run(normalized, hash);
          const id = Number(info.lastInsertRowid);
          return { id, email: normalized };
        } catch (err) {
          const e = new Error('email_taken');
          e.code = 'email_taken';
          // Preserve original error for debugging, but map to known code
          e.cause = err;
          throw e;
        }
      });
    },

    login({ email, password }) {
      return timed('user-lookup', () => {
        const normalized = String(email || '').toLowerCase();
        const row = db.prepare('SELECT id, email, password_hash FROM users WHERE email = ?').get(normalized);
        if (!row) return null;
        if (!verifyPassword(String(password || ''), row.password_hash)) return null;
        return { id: row.id, email: row.email };
      });
    },

    getById(id) {
      return timed('user-lookup', () => {
        const row = db.prepare('SELECT id, email FROM users WHERE id = ?').get(id);
        return row ?? null;
      });
    },

    getByEmail(email) {
      return timed('user-lookup', () => {
        const row = db
          .prepare('SELECT id, email FROM users WHERE email = ?')
          .get(String(email || '').toLowerCase());
        return row ?? null;
      });
    },

    hasAny() {
      return timed('user-lookup', () => {
        const row = db.prepare('SELECT COUNT(*) AS n FROM users').get();
        return Number(row?.n ?? 0) > 0;
      });
    },
  };
}
