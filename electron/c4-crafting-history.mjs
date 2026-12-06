import { getCompiledTransactionMessageDecoder, getTransactionDecoder } from '@solana/kit';
import { DECODER_VERSION } from './c4-decoder.mjs';

const COMPLETE = 'CompleteCraftingProcess';
const FRESH_FOR_MS = 5 * 60_000;
const FIRST_PAGE_SIZE = 48;
const PAGE_SIZE = 240;
const CONCURRENT_BATCHES = 3;

export function craftingCollections(decoded, transaction, profile, game) {
  if (decoded.execution !== 'Success') return [];
  const collections = decoded.events.filter(event => event.action === COMPLETE &&
    event.accounts?.profileValidationProfile === profile && event.accounts.game === game);
  if (!collections.length) return [];
  if (!Number.isFinite(Date.parse(decoded.time))) throw Error('A crafting collection has no block time.');

  const wire = getTransactionDecoder().decode(Buffer.from(transaction.transaction[0], 'base64'));
  const message = getCompiledTransactionMessageDecoder().decode(wire.messageBytes);
  const loaded = transaction.meta.loadedAddresses;
  const addresses = [...message.staticAccounts, ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])];
  return collections.map(event => {
    const { craftingProcess, craftingHabInstance, recipe, system, starbasePlayer } = event.accounts;
    const index = addresses.indexOf(craftingProcess);
    const before = transaction.meta.preBalances?.[index];
    const after = transaction.meta.postBalances?.[index];
    const onlyAction = decoded.events.every(other => other === event || other.accounts?.craftingProcess !== craftingProcess);
    // A final collection closes the process. A successful partial collection leaves it funded.
    const closed = before > 0 && after != null && onlyAction ? Number(after) === 0 : null;
    return {
      id: event.id, time: decoded.time, slot: transaction.slot, recipe, system, starbasePlayer,
      process: craftingProcess, hab: craftingHabInstance ?? null, source: craftingHabInstance ? 'hab' : 'starbase', closed,
    };
  });
}

export function createCraftingHistory(store, { rpc, decodeEvidence, commitment, startSlot, game, batchSize }) {
  const pending = new Map();

  async function readPage(profile, budget, { before, until, limit }) {
    // Both crafting locations use the player's XP Budget on collection. The index
    // survives closed Processes, Habs and Starbase Player accounts.
    const page = await rpc.call('getSignaturesForAddress', [budget, { commitment, limit, ...(before ? { before } : {}) }]);
    if (!Array.isArray(page) || (before && page.some(row => row.signature === before))) {
      throw Error('z.ink returned an invalid crafting history page.');
    }
    const boundary = page.findIndex(row => row.signature === until || row.slot < startSlot);
    const next = boundary < 0 && page.length === limit ? page.at(-1).signature : null;
    if (until && !next && page[boundary]?.signature !== until) {
      throw Error('z.ink history did not reach the saved crafting cursor.');
    }
    const rows = boundary < 0 ? page : page.slice(0, boundary);
    const succeeded = rows.filter(row => row.err === null);
    const reusable = new Map(store.findScanTransactions(profile, succeeded.map(row => row.signature))
      .map(row => [row.signature, row.decoded]));
    const missing = succeeded.filter(row => {
      const cached = reusable.get(row.signature);
      return cached?.decoderVersion !== DECODER_VERSION || cached.events.some(event => event.action === COMPLETE);
    });
    const collections = [];
    for (let offset = 0; offset < missing.length; offset += CONCURRENT_BATCHES * batchSize) {
      const batches = Array.from({ length: CONCURRENT_BATCHES }, (_, index) => {
        const start = offset + index * batchSize;
        return missing.slice(start, start + batchSize);
      }).filter(batch => batch.length);
      const results = await Promise.all(batches.map(async batch => {
        const replies = await rpc.transactions(batch.map(row => row.signature));
        return (await Promise.all(batch.map(async (row, index) => {
          const response = replies[index];
          const { decoded } = await decodeEvidence(row, response);
          return craftingCollections(decoded, response.result, profile, game);
        }))).flat();
      }));
      collections.push(...results.flat());
    }
    const oldestTime = rows.findLast(row => row.blockTime != null)?.blockTime;
    return { collections, next, first: rows[0]?.signature, oldestAt: oldestTime == null ? null : Number(oldestTime) * 1000 };
  }

  function snapshot(profile, warning = null) {
    const state = store.craftingState(profile);
    return {
      collections: store.craftingCollections(profile), checkedAt: state?.checkedAt ?? null,
      oldestAt: state?.oldestAt ?? null, catchingUp: Boolean(state?.newerBefore),
      needsBackfill: !state?.launchHistory || Boolean(state.newerBefore), warning,
    };
  }

  async function advance(profile, loadBudget, { force, backfill }) {
    const saved = store.craftingState(profile);
    if (!force && !backfill && saved && !saved.newerBefore && Date.now() - Date.parse(saved.checkedAt) < FRESH_FOR_MS) {
      return snapshot(profile);
    }
    try {
      const budget = await loadBudget(profile);
      if (backfill && saved?.launchHistory && !saved.newerBefore) return snapshot(profile);
      if (backfill && saved?.olderBefore && !saved.newerBefore) {
        const page = await readPage(profile, budget, { before: saved.olderBefore, limit: PAGE_SIZE });
        store.saveCraftingPage(profile, {
          ...saved, olderBefore: page.next, launchHistory: !page.next, oldestAt: page.oldestAt ?? saved.oldestAt,
        }, page.collections);
      } else {
        const page = await readPage(profile, budget, {
          before: saved?.newerBefore, until: saved?.head, limit: saved?.head ? PAGE_SIZE : FIRST_PAGE_SIZE,
        });
        const continuing = Boolean(saved?.head && page.next);
        const newest = saved?.newest ?? page.first ?? saved?.head ?? null;
        store.saveCraftingPage(profile, {
          head: continuing ? saved.head : newest,
          newest: continuing ? newest : null,
          newerBefore: continuing ? page.next : null,
          olderBefore: saved?.head ? saved.olderBefore : page.next,
          launchHistory: saved?.head ? saved.launchHistory : !page.next,
          oldestAt: saved?.oldestAt ?? page.oldestAt,
          checkedAt: new Date().toISOString(),
        }, page.collections);
      }
      return snapshot(profile);
    } catch (error) {
      return snapshot(profile, error.message);
    }
  }

  function read(profile, loadBudget, options = {}) {
    const running = pending.get(profile);
    if (running) {
      if (options.force && running.backfill) return running.task.then(() => read(profile, loadBudget, options));
      return running.task;
    }
    const task = advance(profile, loadBudget, options).finally(() => pending.delete(profile));
    pending.set(profile, { task, backfill: options.backfill });
    return task;
  }
  return read;
}
