'use strict';

function createSessionCache(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS account_list_snapshot (
      key TEXT PRIMARY KEY, value TEXT NOT NULL
    ) WITHOUT ROWID
  `);
  const read = database.prepare('SELECT value FROM account_list_snapshot WHERE key = ?');
  const write = database.prepare('INSERT OR REPLACE INTO account_list_snapshot VALUES (?, ?)');
  const entries = new Map();
  const pending = new Map();

  return {
    get(key, loader, force = false) {
      if (!entries.has(key)) {
        const row = read.get(key);
        if (row) {
          try { entries.set(key, JSON.parse(row.value)); }
          catch { /* Refresh an unreadable snapshot from chain. */ }
        }
      }
      const cached = entries.get(key);
      if (!force && cached) return Promise.resolve(cached);
      if (pending.has(key)) return pending.get(key);
      const task = Promise.resolve().then(loader).then(value => {
        if (!value?.ok) throw Error(value?.error || 'Data unavailable');
        write.run(key, JSON.stringify(value));
        entries.set(key, value);
        return value;
      }).catch(error => cached
        ? { ...cached, cacheWarning: 'Refresh failed. Showing the saved snapshot.' }
        : { ok: false, error: error.message || 'Refresh failed' }
      ).finally(() => pending.delete(key));
      pending.set(key, task);
      return task;
    },
  };
}

module.exports = { createSessionCache };
