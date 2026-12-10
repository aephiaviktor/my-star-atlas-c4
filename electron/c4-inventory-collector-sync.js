const INVENTORY_PAGE_SIZE = 30;
const MAX_PAGE_BYTES = 16 * 1024 * 1024;
const DAY_MS = 86_400_000;

function isUtcDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function inventoryCollectorUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw Error('Enter a valid Inventory collector URL.'); }
  const loopback = ['127.0.0.1', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (loopback && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash) {
    throw Error('Use an HTTPS Inventory collector URL without credentials or query parameters.');
  }
  return url;
}

function isSnapshotTime(value, now) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && time <= now + 5 * 60_000 && new Date(time).toISOString() === value;
}

function validStarbases(starbases) {
  return Array.isArray(starbases) && new Set(starbases.map(base => base?.id)).size === starbases.length &&
    starbases.every(base => typeof base?.id === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(base.id) &&
      typeof base.label === 'string' && Array.isArray(base.items) &&
      new Set(base.items.map(item => item?.id)).size === base.items.length &&
      base.items.every(item => Number.isSafeInteger(item?.id) && item.id >= 0 &&
        typeof item.label === 'string' && typeof item.quantity === 'string' && /^\d{1,40}$/.test(item.quantity)));
}

async function readPage(response) {
  if (!response.ok) throw Error(`Inventory collector returned HTTP ${response.status}.`);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > MAX_PAGE_BYTES) throw Error('Inventory collector response is too large.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function createInventoryCollectorSync(inventory, { fetchImpl = fetch } = {}) {
  const byKey = new Map();
  let disposed = false;

  async function importHistory(key, profile, connection, state) {
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    let after = state.after;
    let completeThrough = after;
    let page;
    do {
      const url = inventoryCollectorUrl(connection.url);
      url.searchParams.set('profile', profile);
      if (after) url.searchParams.set('after', after);
      const response = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${connection.token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      page = await readPage(response);
      if (page?.version !== 1 || page.profile !== profile || !isUtcDate(page.startedOn) ||
          !Number.isSafeInteger(page.missedDays) || page.missedDays < 0 ||
          (page.latestAt !== null && !isSnapshotTime(page.latestAt, now)) ||
          !Array.isArray(page.snapshots) || page.snapshots.length > INVENTORY_PAGE_SIZE ||
          typeof page.more !== 'boolean' || (page.more && page.snapshots.length !== INVENTORY_PAGE_SIZE)) {
        throw Error('Invalid Inventory collector response.');
      }
      for (const snapshot of page.snapshots) {
        if (!isSnapshotTime(snapshot?.checkedAt, now) || !validStarbases(snapshot.starbases)) {
          throw Error('Invalid Inventory snapshot from collector.');
        }
        const day = snapshot.checkedAt.slice(0, 10);
        if (day <= after || day < page.startedOn || snapshot.checkedAt > (page.latestAt ?? '')) {
          throw Error('Inventory collector returned inconsistent dates.');
        }
        after = day;
        if (day < today) completeThrough = day;
      }
      if (disposed || byKey.get(key) !== state) return null;
      inventory.merge(key, page.snapshots);
    } while (page.more);
    state.after = completeThrough;
    return { latestAt: page.latestAt, missedDays: page.missedDays };
  }

  return {
    sync(key, profile, connection, { force = false } = {}) {
      if (disposed || !connection) {
        byKey.delete(key);
        return null;
      }
      let state = byKey.get(key);
      if (state?.url !== connection.url || state?.token !== connection.token) {
        state = { ...connection, after: '', nextCheck: 0 };
        byKey.set(key, state);
      }
      if (state.pending) return state.pending;
      if (!force && Date.now() < state.nextCheck) return state.status;
      state.pending = importHistory(key, profile, connection, state).then(status => {
        state.nextCheck = Date.now() + 5 * 60_000;
        return (state.status = status);
      }).catch(() => {
        state.nextCheck = Date.now() + 60_000;
        return (state.status = { ...state.status, warning: 'Inventory collector sync unavailable.' });
      }).finally(() => { state.pending = null; });
      return state.pending;
    },
    dispose() { disposed = true; byKey.clear(); },
  };
}

module.exports = { INVENTORY_PAGE_SIZE, DAY_MS, createInventoryCollectorSync, inventoryCollectorUrl, isUtcDate };
