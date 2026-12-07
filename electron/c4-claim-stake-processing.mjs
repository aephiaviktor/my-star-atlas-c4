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
    balances: Object.fromEntries([...production.cargoPod.amounts].map(([id, quantity]) => [id, String(quantity)])),
    netRates: Object.fromEntries([...production.netResourceProduction].map(([id, rate]) => [id, String(rate.raw)])),
    fullBalances: true,
  };
}

// TODO(next AtlasKit upgrade): Check whether Claim Stake settlements expose
// gross output or actual on-site consumption. Keep historical balance deltas
// labeled as net unless the corresponding settlements can be verified as gross.
export function processingInterval(before, after) {
  if (!before?.built || !after.built || !Number.isSafeInteger(after.tick) ||
      after.slot <= before.slot || after.tick <= before.tick || before.body !== after.body ||
      before.systemSequence !== after.systemSequence || before.catalog !== after.catalog ||
      JSON.stringify(before.buildings) !== JSON.stringify(after.buildings)) return null;
  const increases = [];
  for (const [id, amount] of Object.entries(after.balances)) {
    // Older snapshots only observed processing assets.
    const previous = before.balances?.[id] ?? (id === String(fuel) ? before.fuel : undefined)
      ?? (before.fullBalances ? '0' : undefined);
    if (previous === undefined) continue;
    const quantity = BigInt(amount) - BigInt(previous);
    if (quantity > 0n) increases.push([Number(id), String(quantity)]);
  }
  const decreases = [];
  for (const [id, rate] of Object.entries(after.netRates ?? {})) {
    if (BigInt(rate) >= 0n || before.netRates?.[id] !== rate) continue;
    const previous = before.balances?.[id];
    const current = after.balances[id] ?? (after.fullBalances ? '0' : undefined);
    if (previous === undefined || current === undefined) continue;
    const consumed = BigInt(previous) - BigInt(current);
    if (consumed > 0n) decreases.push([Number(id), String(consumed)]);
  }
  return increases.length || decreases.length ? { after, previousSlot: before.slot, increases, decreases } : null;
}

export function claimStakeOutputSources(buildings, definitions) {
  const extracted = new Set();
  const processed = new Set();
  const otherSources = new Set();
  for (const [id] of buildings) {
    const definition = definitions.get(id);
    if (!definition) return new Map();
    const processesInputs = definition.netResourceProduction.some(row => row.rate.raw < 0n);
    for (const row of definition.resourceExtraction) {
      if (row.rate.raw > 0n) extracted.add(row.cargoId);
    }
    for (const row of definition.netResourceProduction) {
      if (row.rate.raw > 0n) (processesInputs ? processed : otherSources).add(row.cargoId);
    }
  }
  const sources = new Map();
  for (const id of extracted) {
    if (!processed.has(id) && !otherSources.has(id)) sources.set(id, 'extraction');
  }
  for (const id of processed) {
    if (processingAssets.has(id) && !extracted.has(id) && !otherSources.has(id)) sources.set(id, 'processing');
  }
  return sources;
}

export function backfillClaimStakeExtraction(observedRows, deliveries, definitions) {
  // Only use materials unique to extraction across the building catalog.
  const sources = claimStakeOutputSources([...definitions.keys()].map(id => [id]), definitions);
  const firstObservedDay = new Map();
  for (const row of observedRows) {
    if (row.source !== 'extraction') continue;
    const key = JSON.stringify([row.stake, String(row.cargoId)]);
    const day = row.time.slice(0, 10);
    if (!firstObservedDay.has(key) || day < firstObservedDay.get(key)) firstObservedDay.set(key, day);
  }
  return deliveries.flatMap(delivery => {
    const { claimStake: stake, resource, resourceName: name, netQuantity, time, planet, system } = delivery;
    if (BigInt(netQuantity) <= 0n || sources.get(Number(resource)) !== 'extraction') return [];
    const cutover = firstObservedDay.get(JSON.stringify([stake, String(resource)]));
    // A later unload can include extraction already counted in the balance history.
    if (cutover && time.slice(0, 10) >= cutover) return [];
    return [{ time, stake, cargoId: String(resource), name, quantity: netQuantity, planet, system,
      source: 'extraction', basis: 'historical-deliveries' }];
  });
}

function claimStakeProcessingInputs(buildings, definitions) {
  const inputs = new Set();
  // Fuel also powers the stake itself, so a net Fuel decrease cannot be split by use.
  const shared = new Set([fuel]);
  for (const [id] of buildings) {
    const definition = definitions.get(id);
    if (!definition) return new Set();
    const producesOutput = definition.netResourceProduction.some(row => row.rate.raw > 0n);
    for (const row of definition.netResourceProduction) {
      if (row.rate.raw < 0n) (producesOutput ? inputs : shared).add(row.cargoId);
    }
  }
  for (const id of shared) inputs.delete(id);
  return inputs;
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
  const replies = await rpc.transactions(changes.map(row => row.signature));
  const ticks = [];
  for (const [index, change] of changes.entries()) {
    const { decoded } = await decodeEvidence(change, replies[index]);
    const tick = processingTransaction(change, decoded, after);
    if (!tick) return null;
    ticks.push(tick);
  }
  // The balance change has no per-transaction split. Keep it only when the
  // entire interval can be attributed to one UTC day and location.
  const [latest] = ticks;
  const day = latest.time.slice(0, 10);
  return ticks.every(tick => tick.time.slice(0, 10) === day && tick.system === latest.system) ? latest : null;
}

function processingTransaction(change, decoded, after) {
  const outer = decoded.events.filter(event => event.innerIndex == null && event.program !== computeBudget);
  // A production-only transaction can settle several distinct Claim Stakes.
  if (decoded.execution !== 'Success' || !decoded.time ||
      outer.some(event => event.program !== program || event.action !== 'ClaimStakesResourceProduction' ||
        !event.accounts?.claimStakeInstance)) return null;
  const [action, duplicate] = outer.filter(event => event.accounts.claimStakeInstance === after.key);
  if (!action || duplicate || action.accounts.celestialBody !== after.body) return null;
  return {
    id: `${change.signature}:${action.instructionIndex}:outer`,
    signature: change.signature, slot: change.slot, time: decoded.time,
    stake: after.key, planet: after.body, system: action.accounts.systemAndStarbasePlayerSystem,
  };
}

export async function verifyProcessingInterval(rpc, decodeEvidence, interval, { sequence, definitions }) {
  const hasCatalog = interval.after.catalog === sequence;
  const exclusiveOutputs = hasCatalog ? claimStakeOutputSources(interval.after.buildings, definitions) : new Map();
  const increases = (interval.increases ?? [[fuel, interval.quantity]]).filter(([id]) => exclusiveOutputs.has(id));
  const decreases = interval.decreases ?? [];
  if (!increases.length && !decreases.length) return [];
  const tick = await verifyProcessingTick(rpc, decodeEvidence, interval);
  if (!tick) return [];
  const outputs = increases.map(([id, quantity]) => {
    const source = exclusiveOutputs.get(id);
    return {
      ...tick,
      // Keep existing processing IDs to deduplicate older Fuel, Food and Ammunition rows.
      id: source === 'extraction' ? `${tick.id}:extraction:${id}` : id === fuel ? tick.id : `${tick.id}:${id}`,
      source, cargoId: String(id), ...(source === 'processing' && processingAssets.get(id)), quantity,
    };
  });
  if (!decreases.length) return outputs;
  const processingInputs = hasCatalog ? claimStakeProcessingInputs(interval.after.buildings, definitions) : new Set();
  return outputs.concat(decreases.map(([id, quantity]) => ({
    ...tick,
    id: `${tick.id}:consumption:${id}`,
    kind: 'consumption',
    source: processingInputs.has(id) ? 'processing' : 'stake-operations',
    cargoId: String(id),
    quantity,
  })));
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
    async read(owner, loadCatalog, kind = 'production') {
      const { remaining, warning } = await verifyPending(owner, loadCatalog);
      return {
        rows: disposed ? [] : store.claimStakeResources(owner, kind),
        pending: remaining && !warning,
        status: watcher.status(),
        warning,
      };
    },
  };
}
