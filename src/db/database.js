import fs from 'node:fs/promises';
import path from 'node:path';
import Database from 'better-sqlite3';

/**
 * Open a SQLite database connection with WAL mode and schema migration support.
 */
export function createDatabase({
  dbPath = path.resolve(process.cwd(), 'activity_tracker.db'),
  schemaUrl = new URL('./schema.sql', import.meta.url),
} = {}) {
  const resolvedPath = path.resolve(dbPath);
  const db = new Database(resolvedPath);
  db.pragma('journal_mode = WAL');

  return {
    path: resolvedPath,
    async migrate() {
      const schema = await fs.readFile(schemaUrl, 'utf8');
      db.exec(schema);
    },
    execute: async (sql, params = []) => {
      // If it's a read query (SELECT or WITH CTE) being called via execute, fallback to .all()
      const upper = sql.trim().toUpperCase();
      if (upper.startsWith('SELECT') || upper.startsWith('WITH')) {
        const rows = db.prepare(sql).all(params);
        return [rows];
      }
      const info = db.prepare(sql).run(params);
      return [{ insertId: info.lastInsertRowid, affectedRows: info.changes }];
    },
    query: async (sql, params = []) => {
      const rows = db.prepare(sql).all(params);
      return [rows];
    },
    close: async () => db.close(),
  };
}
