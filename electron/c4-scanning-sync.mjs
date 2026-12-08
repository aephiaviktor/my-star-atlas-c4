import { getBase58Decoder } from '@solana/kit';
import { ZINK_PTR_PROGRAM_ADDRESSES } from '@aephia/atlas-kit/client';
import { SCAN_ACTIONS } from './c4-fleet-activity.js';
import { scanSignalFilters } from './c4-scanning-receipts.mjs';

const PAGE_SIZE = 48;
const BACKFILL_PAGE_SIZE = 150;
const CONCURRENT_SIGNALS = 3;
const FRESH_FOR_MS = 5 * 60_000;
const base58 = getBase58Decoder();

async function discoverSignals(rpc, profile, commitment) {
  // ScanSignal stores the Game, owner Profile, and Fleet at offsets 12, 44 and 108.
  const accounts = await rpc.call('getProgramAccounts', [ZINK_PTR_PROGRAM_ADDRESSES.sage, {
    commitment, encoding: 'base64', dataSlice: { offset: 108, length: 32 },
    filters: scanSignalFilters(profile),
  }]);
  return new Map(accounts.map(({ pubkey, account }) => {
    const data = account?.data;
    if (data?.[1] !== 'base64') throw Error('Invalid z.ink scan signal account');
    const bytes = Buffer.from(data[0], 'base64');
    if (bytes.length !== 32) throw Error('Invalid z.ink scan signal fleet');
    return [pubkey, base58.decode(bytes)];
  }));
}

export function createScanningSync(store, { rpc, decodeEvidence, discoverFleets, startSlot, commitment, batchSize }) {
  const pending = new Map();
  const checked = new Map();

  async function readPage(profile, signal, fleet, { before, until, limit = PAGE_SIZE }) {
    const page = await rpc.call('getSignaturesForAddress', [signal, {
      commitment, limit, ...(before ? { before } : {}),
    }]);
    if (!Array.isArray(page) || (before && page.some(row => row.signature === before))) {
      throw Error('z.ink returned an invalid scan history page');
    }
    const end = page.findIndex(row => row.signature === until || row.slot < startSlot);
    const next = end === -1 && page.length >= limit ? page.at(-1).signature : null;
    if (until && !next && page[end]?.signature !== until) {
      throw Error('z.ink history did not reach the saved scan cursor');
    }
    const rows = end === -1 ? page : page.slice(0, end);
    const known = new Map(store.findScanTransactions(profile, rows.map(row => row.signature))
      .map(row => [row.signature, row]));
    const missing = rows.filter(row => !known.has(row.signature));
    for (let offset = 0; offset < missing.length; offset += 2 * batchSize) {
      await Promise.all([offset, offset + batchSize].filter(start => start < missing.length).map(async start => {
        const batch = missing.slice(start, start + batchSize);
        const results = await rpc.transactions(batch.map(row => row.signature));
        for (const [index, row] of batch.entries()) {
          const record = await decodeEvidence(row, results[index]);
          known.set(record.signature, record);
        }
      }));
    }
    const records = rows.map(row => known.get(row.signature)).filter(record => record.decoded.events.some(event =>
      event.fleetAddress === fleet && event.accounts?.scanSignal === signal && SCAN_ACTIONS.has(event.action)));
    const oldestTime = rows.findLast(row => row.blockTime != null)?.blockTime;
    return {
      records, first: rows[0]?.signature, oldestAt: oldestTime == null ? null : Number(oldestTime) * 1000,
      before: next,
    };
  }

  async function backfillSignal(profile, signal, state) {
    const before = state.olderBefore ?? (!state.launchHistory ? state.head : null);
    if (!before) return;
    const older = await readPage(profile, signal, state.fleet, { before, limit: BACKFILL_PAGE_SIZE });
    store.saveScanPage(profile, signal, {
      ...state, launchHistory: older.before === null, olderBefore: older.before,
      oldestAt: older.oldestAt ?? state.oldestAt,
    }, older.records);
  }

  async function syncSignal(profile, signal, fleet, prior, backfill) {
    if (backfill && prior && !prior.newerBefore) {
      return backfillSignal(profile, signal, prior);
    }
    const head = await readPage(profile, signal, fleet, {
      before: prior?.newerBefore, until: prior?.head, limit: backfill ? BACKFILL_PAGE_SIZE : PAGE_SIZE,
    });
    const newest = prior?.newest ?? head.first;
    const state = {
      fleet,
      head: prior && head.before ? prior.head : newest ?? prior?.head ?? null,
      newest: prior && head.before ? newest : null,
      newerBefore: prior ? head.before : null,
      olderBefore: prior ? prior.olderBefore : head.before,
      launchHistory: prior ? prior.launchHistory ?? !prior.head : head.before === null,
      oldestAt: prior ? prior.oldestAt : head.oldestAt,
      checkedAt: new Date().toISOString(),
    };
    store.saveScanPage(profile, signal, state, head.records);
    if (prior && !state.newerBefore && !backfill) await backfillSignal(profile, signal, state);
  }

  async function refresh(profile, now, backfill) {
    const states = store.scanSyncStates(profile);
    const signals = new Map([...states].map(([signal, state]) => [signal, state.fleet]));
    const previous = checked.get(profile);
    const reuseDiscovery = backfill && previous?.found.status === 'fulfilled' && now - previous.discoveredAt < FRESH_FOR_MS;
    const [found, fleets] = reuseDiscovery ? [previous.found, null] : await Promise.allSettled([
      discoverSignals(rpc, profile, commitment), discoverFleets(rpc, profile),
    ]);
    if (found.status === 'fulfilled') for (const [signal, fleet] of found.value) signals.set(signal, fleet);
    if (fleets?.status === 'fulfilled') store.rememberFleets(profile, fleets.value);
    const known = new Set(store.fleets(profile).map(fleet => fleet.address));
    store.rememberFleets(profile, [...new Set(signals.values())].filter(address => !known.has(address)).map(address => ({ address })));
    const entries = [...signals];
    let failures = Number(found.status === 'rejected');
    for (let offset = 0; offset < entries.length; offset += CONCURRENT_SIGNALS) {
      const batch = entries.slice(offset, offset + CONCURRENT_SIGNALS);
      const results = await Promise.allSettled(batch.map(([signal, fleet]) =>
        syncSignal(profile, signal, fleet, states.get(signal), backfill && reuseDiscovery)));
      failures += results.filter(result => result.status === 'rejected').length;
    }
    const result = {
      failures, states: store.scanSyncStates(profile),
      checkedAt: found.status === 'fulfilled' && !entries.length ? new Date().toISOString() : null,
    };
    checked.set(profile, { now, result, found, discoveredAt: reuseDiscovery ? previous.discoveredAt : now });
    return result;
  }

  return (profile, { force = false, backfill = false } = {}) => {
    const now = Date.now();
    const cached = checked.get(profile);
    if (pending.has(profile)) return pending.get(profile);
    if (!force && !backfill && cached && now - cached.now < FRESH_FOR_MS) return Promise.resolve(cached.result);
    pending.set(profile, refresh(profile, now, backfill && !force).finally(() => pending.delete(profile)));
    return pending.get(profile);
  };
}
