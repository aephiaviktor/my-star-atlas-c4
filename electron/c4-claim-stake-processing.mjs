import { sage } from '@aephia/atlas-kit/bindings';
import { ZINK_PTR_GAME_ADDRESS, ZINK_PTR_PROGRAM_ADDRESSES } from '@aephia/atlas-kit/client';
import { getBase58Decoder } from '@solana/kit';
import { createFinalizedAccountWatcher } from './c4-finalized-account-watcher.mjs';

const program = ZINK_PTR_PROGRAM_ADDRESSES.sage;
const discriminator = Buffer.from(sage.getClaimStakeInstanceDiscriminatorBytes());
const discriminator58 = getBase58Decoder().decode(discriminator);
const decoder = sage.getClaimStakeInstanceDecoder();
const computeBudget = 'ComputeBudget111111111111111111111111111111';
const signatureLimit = 32;
const fuel = 2;
const processingAssets = new Map([
  [fuel, { recipe: 'claim-stake-fuel', recipeName: 'Fuel' }],
  [1, { recipe: 'claim-stake-food', recipeName: 'Food' }],
  [0, { recipe: 'claim-stake-ammo', recipeName: 'Ammunition' }],
]);

export function decodeStakeObservation(value, slot, profile) {
  const account = value?.account;
  if (!Number.isSafeInteger(slot) || typeof value?.pubkey !== 'string' ||
      account?.owner !== program || account.executable || account.data?.[1] !== 'base64') return null;
  const bytes = Buffer.from(account.data[0], 'base64');
  if (!bytes.subarray(0, discriminator.length).equals(discriminator)) return null;
  const stake = decoder.decode(bytes);
  if (stake.owner !== profile || stake.gameId !== ZINK_PTR_GAME_ADDRESS) return null;
  const production = stake.productionCore;
  return {
    key: value.pubkey, slot, body: stake.celestialBodyId, systemSequence: String(stake.systemSeqId),
    catalog: stake.buildingDefinitionSeqId,
    tick: Number(production.lastTickTimestamp),
    built: stake.state.__kind === 'Active' && stake.constructionRemaining === 0n,
    buildings: [...stake.buildings].filter(([, quantity]) => quantity > 0).sort((a, b) => a[0] - b[0]),
    balances: Object.fromEntries([...processingAssets.keys()].map(id =>
      [id, String(production.cargoPod.amounts.get(id) ?? 0n)])),
  };
}

export function processingInterval(before, after) {
  if (!before?.built || !after.built || !Number.isSafeInteger(after.tick) ||
      after.slot <= before.slot || after.tick <= before.tick || before.body !== after.body ||
      before.systemSequence !== after.systemSequence || before.catalog !== after.catalog ||
      JSON.stringify(before.buildings) !== JSON.stringify(after.buildings)) return null;
  const increases = [];
  for (const id of processingAssets.keys()) {
    // Fuel-only snapshots can still serve as the baseline for Fuel.
    const previous = before.balances?.[id] ?? (id === fuel ? before.fuel : undefined);
    if (previous === undefined) continue;
    const quantity = BigInt(after.balances[id]) - BigInt(previous);
    if (quantity > 0n) increases.push([id, String(quantity)]);
  }
  return increases.length ? { after, previousSlot: before.slot, increases } : null;
}

export function exclusiveProcessingAssets(buildings, definitions) {
  const processed = new Set();
  const otherSources = new Set();
  for (const [id] of buildings) {
    const definition = definitions.get(id);
    if (!definition) return new Set();
    const processesInputs = definition.netResourceProduction.some(row => row.rate.raw < 0n);
    for (const row of definition.resourceExtraction) {
      if (row.rate.raw > 0n && processingAssets.has(row.cargoId)) otherSources.add(row.cargoId);
    }
    for (const row of definition.netResourceProduction) {
      if (row.rate.raw > 0n && processingAssets.has(row.cargoId)) {
        (processesInputs ? processed : otherSources).add(row.cargoId);
      }
    }
  }
  for (const id of otherSources) processed.delete(id);
  return processed;
}

async function verifyProcessingTick(rpc, decodeEvidence, { after, previousSlot }) {
  const signatures = await rpc.call('getSignaturesForAddress', [after.key, {
    commitment: 'finalized', limit: signatureLimit, minContextSlot: after.slot,
  }]);
  if (!Array.isArray(signatures)) throw Error('Claim Stake signature history unavailable');
  if (signatures.length === signatureLimit && signatures.at(-1).slot >= previousSlot) return null;
  // Multiple successful writes at the baseline slot can make its notification ambiguous.
  const baseline = signatures.filter(row => row.err === null && row.slot === previousSlot);
  if (baseline.length > 1) return null;
  const changes = signatures.filter(row => row.err === null && row.slot > previousSlot && row.slot <= after.slot);
  if (!changes.length) {
    if (signatures[0]?.slot > after.slot) return null;
    throw Error('Claim Stake transaction is not indexed yet');
  }
  if (changes.length !== 1) return null;
  const [change] = changes;
  const [reply] = await rpc.transactions([change.signature]);
  const { decoded } = await decodeEvidence(change, reply);
  const outer = decoded.events.filter(event => event.innerIndex == null && event.program !== computeBudget);
  const action = outer[0];
  if (decoded.execution !== 'Success' || !decoded.time || outer.length !== 1 ||
      action.action !== 'ClaimStakesResourceProduction' || action.accounts.claimStakeInstance !== after.key ||
      action.accounts.celestialBody !== after.body) return null;
  return {
    id: `${change.signature}:${action.instructionIndex}:outer`,
    signature: change.signature, slot: change.slot, time: decoded.time, source: 'processing',
    stake: after.key, planet: after.body, system: action.accounts.systemAndStarbasePlayerSystem,
  };
}

export async function verifyProcessingInterval(rpc, decodeEvidence, interval, { sequence, definitions }) {
  if (interval.after.catalog !== sequence) return [];
  const exclusiveOutputs = exclusiveProcessingAssets(interval.after.buildings, definitions);
  const increases = (interval.increases ?? [[fuel, interval.quantity]]).filter(([id]) => exclusiveOutputs.has(id));
  if (!increases.length) return [];
  const tick = await verifyProcessingTick(rpc, decodeEvidence, interval);
  if (!tick) return [];
  return increases.map(([id, quantity]) => ({
    ...tick,
    // Keep Fuel's existing ID so replays still deduplicate the original pilot rows.
    id: id === fuel ? tick.id : `${tick.id}:${id}`,
    cargoId: String(id), ...processingAssets.get(id), quantity,
  }));
}

export function createClaimStakeProcessing(store, { rpc, url, decodeEvidence, connect, loadCatalog: backgroundCatalog }) {
  const pending = new Map();
  let activeOwner;
  let timer;
  let disposed = false;
  const watcher = createFinalizedAccountWatcher({
    rpc, url, program, connect, description: 'Claim Stake balances',
    filtersFor: profile => [
      { memcmp: { offset: 0, bytes: discriminator58 } },
      { memcmp: { offset: 9, bytes: profile } },
      { memcmp: { offset: 41, bytes: ZINK_PTR_GAME_ADDRESS } },
    ],
    observe(value, slot, owner) {
      const after = decodeStakeObservation(value, slot, owner);
      if (!after) return;
      const before = store.claimStakeObservation(owner, after.key);
      if (before && after.slot <= before.slot) return;
      const interval = processingInterval(before, after);
      store.saveClaimStakeObservation(owner, after, interval);
      if (interval) scheduleVerification(owner);
    },
  });

  async function verify(owner, loadCatalog) {
    const intervals = store.pendingClaimStakeIntervals(owner, 24);
    let warning = null;
    if (intervals.length) {
      try {
        const catalog = await loadCatalog();
        for (let i = 0; i < intervals.length && !disposed; i += 4) {
          const results = await Promise.allSettled(intervals.slice(i, i + 4).map(async interval => {
            const outputs = await verifyProcessingInterval(rpc, decodeEvidence, interval, catalog);
            if (!disposed) store.resolveClaimStakeInterval(owner, interval.after, outputs);
          }));
          const failure = results.find(item => item.status === 'rejected');
          if (failure) warning = failure.reason?.message ?? 'Claim Stake verification paused';
        }
      } catch (error) {
        warning = error.message;
      }
    }
    if (disposed) return { remaining: false };
    return {
      remaining: store.pendingClaimStakeIntervals(owner, 1).length > 0,
      warning,
    };
  }

  function verifyPending(owner, loadCatalog) {
    if (!pending.has(owner)) pending.set(owner, verify(owner, loadCatalog).finally(() => pending.delete(owner)));
    return pending.get(owner);
  }

  function scheduleVerification(owner, delay = 4000) {
    if (!backgroundCatalog || disposed || owner !== activeOwner || timer) return;
    // Let the signature index catch up with the finalized account notification.
    timer = setTimeout(async () => {
      timer = null;
      const { remaining, warning } = await verifyPending(owner, backgroundCatalog);
      if (remaining) scheduleVerification(owner, warning ? 60_000 : 4000);
    }, delay);
    timer.unref();
  }

  return {
    watch(owner) {
      if (owner === activeOwner) return;
      clearTimeout(timer);
      timer = null;
      activeOwner = owner;
      watcher.watch(owner);
      if (owner && store.pendingClaimStakeIntervals(owner, 1).length) scheduleVerification(owner);
    },
    capture: watcher.capture,
    dispose() {
      disposed = true;
      clearTimeout(timer);
      watcher.dispose();
    },
    async read(owner, loadCatalog) {
      const { remaining, warning } = await verifyPending(owner, loadCatalog);
      return {
        rows: disposed ? [] : store.claimStakeProcessingOutputs(owner),
        pending: remaining && !warning,
        status: watcher.status(),
        warning,
      };
    },
  };
}
