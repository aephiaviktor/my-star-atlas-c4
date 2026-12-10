const { miningPeriod } = require('./c4-mining-charts');

const DAY_MS = 86_400_000;
const REFRESH_INTERVAL_MS = 60_000;
const ALL_STARBASES = '__all__';

function inventoryReport(snapshots, { faction, starbase, period, checkedAt }) {
  const { start, end } = miningPeriod(checkedAt, period);
  const starbases = new Map();
  for (const snapshot of snapshots) {
    for (const { id, label } of snapshot.starbases) starbases.set(id, label);
  }
  const selected = starbases.has(starbase) ? starbase : ALL_STARBASES;
  const assets = new Map();
  const balances = new Map();
  for (const snapshot of snapshots) {
    const time = Date.parse(snapshot.checkedAt);
    if (time < start || time > end) continue;
    const locations = selected === ALL_STARBASES ? snapshot.starbases
      : snapshot.starbases.filter(row => row.id === selected);
    if (!locations.length && selected !== ALL_STARBASES) continue;
    const totals = new Map();
    for (const location of locations) {
      for (const { id, label, quantity } of location.items) {
        assets.set(id, label);
        totals.set(id, (totals.get(id) ?? 0n) + BigInt(quantity));
      }
    }
    balances.set(snapshot.checkedAt.slice(0, 10), totals);
  }
  if (balances.size) {
    for (const [id, label] of [[0, 'Ammunition'], [1, 'Food'], [2, 'Fuel']]) {
      if (!assets.has(id)) assets.set(id, label);
    }
  }
  const days = [];
  for (let time = Math.floor(start / DAY_MS) * DAY_MS; time <= end; time += DAY_MS) {
    const isoDate = new Date(time).toISOString().slice(0, 10);
    days.push({ isoDate, label: isoDate.slice(5) });
  }
  return {
    ok: true, faction,
    isAggregate: selected === ALL_STARBASES, starbase: selected, starbaseLabel: starbases.get(selected),
    starbases: [...starbases].map(([id, label]) => ({ id, label })).sort((a, b) => a.label.localeCompare(b.label)),
    firstObservation: snapshots[0]?.checkedAt,
    assets: [...assets].map(([id, label]) => ({
      label,
      days: days.map(day => ({
        ...day,
        value: balances.has(day.isoDate) ? Number(balances.get(day.isoDate).get(id) ?? 0n) : null,
      })),
    })).sort((a, b) => a.label.localeCompare(b.label)),
  };
}

function createStarbaseInventory(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS starbase_inventory_day (
      profile_key TEXT NOT NULL, day TEXT NOT NULL, snapshot TEXT NOT NULL,
      PRIMARY KEY (profile_key, day)
    ) WITHOUT ROWID
  `);
  const read = database.prepare('SELECT snapshot FROM starbase_inventory_day WHERE profile_key = ? AND day > ? ORDER BY day LIMIT ?');
  const readDays = database.prepare('SELECT day FROM starbase_inventory_day WHERE profile_key = ? ORDER BY day');
  const latest = database.prepare('SELECT day, snapshot FROM starbase_inventory_day WHERE profile_key = ? ORDER BY day DESC LIMIT 1');
  const write = database.prepare(`
    INSERT INTO starbase_inventory_day VALUES (?, ?, ?)
    ON CONFLICT (profile_key, day) DO UPDATE SET snapshot = excluded.snapshot
    WHERE json_extract(excluded.snapshot, '$.checkedAt') > json_extract(starbase_inventory_day.snapshot, '$.checkedAt')
  `);
  const list = (key, after = '', limit = -1) => read.all(key, after, limit).map(row => JSON.parse(row.snapshot));
  const save = (key, snapshot) => write.run(key, snapshot.checkedAt.slice(0, 10), JSON.stringify(snapshot));
  const pending = new Map();
  let disposed = false;

  function captureSnapshot(key, load, { force = false, maxAgeMs = REFRESH_INTERVAL_MS } = {}) {
    if (disposed || pending.has(key)) return pending.get(key);
    const now = new Date();
    const previous = latest.get(key);
    if (!force && previous?.day === now.toISOString().slice(0, 10) &&
        now - Date.parse(JSON.parse(previous.snapshot).checkedAt) < maxAgeMs) return;
    const task = Promise.resolve().then(load).then(starbases => {
      if (disposed) return;
      const checkedAt = new Date().toISOString();
      save(key, { checkedAt, starbases });
    }).finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }

  return {
    capture: captureSnapshot,
    list,
    dates: key => readDays.all(key).map(row => row.day),
    latest: key => JSON.parse(latest.get(key)?.snapshot ?? 'null'),
    merge(key, records) {
      if (disposed || !records.length) return;
      database.exec('BEGIN');
      try {
        for (const snapshot of records) save(key, snapshot);
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
    dispose() { disposed = true; },
    async read(key, load, { faction, starbase, period, capture = true, force = false }) {
      let history = list(key);
      let warning;
      const task = capture ? captureSnapshot(key, load, { force }) : pending.get(key);
      if (task) {
        try {
          await task;
          history = list(key);
        } catch (error) {
          history = list(key);
          if (!history.length) return { ok: false, error: 'Could not load starbase inventory. ' + error.message };
          warning = 'Refresh failed. Showing saved inventory.';
        }
      }
      return { ...inventoryReport(history, { faction, starbase, period, checkedAt: new Date().toISOString() }), warning };
    },
  };
}

module.exports = { createStarbaseInventory, inventoryReport };
