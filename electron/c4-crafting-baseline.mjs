import { craftingCollections } from './c4-crafting-history.mjs';

const JOBS_PER_PASS = 8;
const PROCESS_PAGE_SIZE = 24;
const START = 'StartCraftingProcess';
const CANCEL = 'CancelCraftingProcess';
const COMPLETE = 'CompleteCraftingProcess';
const signatureOf = row => row.id.split(':', 1)[0];

export function createCraftingBaseline(store, { rpc, decodeEvidence, commitment, startSlot, game }) {
  const running = new Map();

  async function restoreCollection(row, profile) {
    if (row.process && Number.isSafeInteger(row.slot)) return row;
    const signature = signatureOf(row);
    const [response] = await rpc.transactions([signature]);
    const evidence = await decodeEvidence({ signature, slot: response?.result?.slot, err: null }, response);
    return craftingCollections(evidence.decoded, response.result, profile, game)
      .find(collection => collection.id === row.id && collection.closed === true);
  }

  async function findStart(row, profile) {
    const closure = await restoreCollection(row, profile);
    if (!closure?.process) return null;
    let before = signatureOf(closure);
    // On-chain starts can precede a partial collection by several pages.
    for (;;) {
      const page = await rpc.call('getSignaturesForAddress', [
        closure.process, { before, limit: PROCESS_PAGE_SIZE, commitment },
      ]);
      if (!Array.isArray(page) || page.some(item => item.signature === before || item.slot > closure.slot)) {
        throw Error('z.ink returned an invalid crafting process history page.');
      }
      const eligible = page.filter(item => item.slot >= startSlot && item.err === null);
      const older = eligible.length ? await rpc.transactions(eligible.map(item => item.signature)) : [];
      for (let index = 0; index < eligible.length; index += 1) {
        const response = older[index];
        const { decoded } = await decodeEvidence(eligible[index], response);
        const events = decoded.events.filter(event => event.accounts?.craftingProcess === closure.process);
        for (const event of events.reverse()) {
          if (event.action === CANCEL) return null;
          if (event.action === COMPLETE) {
            const receipt = craftingCollections(decoded, response.result, profile, game)
              .find(item => item.id === event.id);
            if (receipt?.closed !== false) return null;
          }
          if (event.action === START) {
            const a = event.accounts;
            const quantity = String(event.parameters?.quantity ?? '');
            return a.profileValidationProfile === profile && a.game === game && a.recipe === closure.recipe &&
              a.system === closure.system && a.starbasePlayer === closure.starbasePlayer &&
              (a.craftingHabInstance ?? null) === closure.hab && /^[1-9]\d*$/.test(quantity)
              ? quantity : null;
          }
        }
      }
      if (page.length < PROCESS_PAGE_SIZE || page.at(-1).slot < startSlot) return null;
      before = page.at(-1).signature;
    }
  }

  async function advance(profile, collections) {
    const cached = store.craftingBaseline(profile);
    const closures = collections.filter(row => row.closed === true);
    const pending = closures.filter(row => !cached.has(row.id));
    const page = pending.slice(0, JOBS_PER_PASS);
    const results = await Promise.allSettled(page.map(row => findStart(row, profile)));
    const records = [];
    let warning = null;
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') {
        warning ??= result.reason.message;
      } else {
        const id = page[index].id;
        records.push({ id, quantity: result.value });
        cached.set(id, result.value);
      }
    }
    if (records.length) store.saveCraftingBaseline(profile, records);
    return {
      requested: closures.flatMap(row => {
        const batches = cached.get(row.id);
        return batches ? [{ ...row, batches }] : [];
      }),
      baselinePending: pending.length > records.length,
      baselineWarning: warning,
    };
  }

  return (profile, collections) => {
    if (!running.has(profile)) {
      running.set(profile, advance(profile, collections).finally(() => running.delete(profile)));
    }
    return running.get(profile);
  };
}
