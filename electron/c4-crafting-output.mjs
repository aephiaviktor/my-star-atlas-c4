import { sage } from '@aephia/atlas-kit/bindings';
import { ZINK_PTR_PROGRAM_ADDRESSES } from '@aephia/atlas-kit/client';
import { getBase58Decoder } from '@solana/kit';
import { createFinalizedAccountWatcher } from './c4-finalized-account-watcher.mjs';

const program = ZINK_PTR_PROGRAM_ADDRESSES.sage;
const discriminator = Buffer.from(sage.getCraftingProcessDiscriminatorBytes());
const decoder = sage.getCraftingProcessDecoder();
const systemProgram = '11111111111111111111111111111111';
const base58 = getBase58Decoder();

export function craftingProcessFilters(profile) {
  return [
    { memcmp: { offset: 0, bytes: base58.decode(discriminator) } },
    // discriminator(8), version(1), recipe(32), profile(32)
    { memcmp: { offset: 41, bytes: profile } },
  ];
}

export function decodeCraftingProcessObservation(value, slot, profile) {
  const account = value?.account;
  if (!Number.isSafeInteger(slot) || typeof value?.pubkey !== 'string' ||
      account?.owner !== program || account.executable || account.data?.[1] !== 'base64') return null;
  const bytes = Buffer.from(account.data[0], 'base64');
  if (!bytes.subarray(0, discriminator.length).equals(discriminator) || ![1, 2, 3].includes(bytes[8])) return null;
  const job = decoder.decode(bytes);
  const startedAt = Number(job.startTime);
  const endsAt = Number(job.endTime);
  if (job.profile !== profile || job.quantity <= 0n ||
      !Number.isSafeInteger(startedAt) || !Number.isSafeInteger(endsAt) || endsAt < startedAt) return null;
  return {
    process: value.pubkey, slot, startedAt, endsAt, recipe: job.recipe, system: job.system,
    starbasePlayer: job.starbasePlayer, hab: job.craftingHab === systemProgram ? null : job.craftingHab,
    // This is the on-chain quantity after any efficiency modifier has been applied.
    quantity: job.quantity.toString(),
  };
}

export function completedCraftingOutput(collections, observations) {
  const byProcess = new Map();
  for (const observation of observations) {
    const lifetimes = byProcess.get(observation.process) ?? [];
    lifetimes.push(observation);
    byProcess.set(observation.process, lifetimes);
  }
  for (const lifetimes of byProcess.values()) lifetimes.sort((a, b) => b.slot - a.slot);

  const finalized = collections.filter(row => row.closed === true).sort((a, b) => a.slot - b.slot);
  const used = new Set();
  const batches = [];
  for (const row of finalized) {
    const job = byProcess.get(row.process)?.find(candidate => candidate.slot < row.slot);
    const completeAt = Date.parse(row.time) / 1000;
    if (!job || !(job.endsAt <= completeAt) || job.recipe !== row.recipe || job.system !== row.system ||
        job.starbasePlayer !== row.starbasePlayer || job.hab !== row.hab) continue;
    const lifetime = JSON.stringify([job.process, job.startedAt]);
    if (used.has(lifetime)) continue;
    used.add(lifetime);
    batches.push({ ...row, batches: job.quantity });
  }
  return batches;
}

export async function readCraftingOutput(store, profile, collections, loadRecipes) {
  const saved = store.craftingOutputs(profile);
  const known = new Set(saved.map(output => output.id));
  const pending = completedCraftingOutput(collections, store.craftingProcessObservations(profile))
    .filter(row => !known.has(row.id));
  const definitions = pending.length
    ? await loadRecipes([...new Set(pending.map(row => row.recipe))])
    : new Map();
  const added = resolveCraftingUnits(pending, definitions);
  for (const output of added) known.add(output.id);
  if (added.length) store.saveCraftingOutputs(profile, added);
  const unavailable = collections.filter(row => row.closed !== false && !known.has(row.id))
    .map(({ time, source, system, recipe }) => ({ time, source, system, recipe }));
  return { outputs: [...saved, ...added], unavailable };
}

export function resolveCraftingUnits(rows, definitions, { includeItems = false } = {}) {
  const output = [];
  for (const { id, time, source, system, recipe, batches, basis } of rows) {
    const definition = definitions.get(recipe);
    if (!definition) continue;
    const unitsPerBatch = definition.outputs.reduce((sum, item) => sum + item.quantityRaw, 0n);
    if (unitsPerBatch <= 0n) continue;
    const batchCount = BigInt(batches);
    output.push({
      id, time, source, system, recipe, recipeName: definition.name,
      quantity: (batchCount * unitsPerBatch).toString(),
      ...(basis && { basis }),
      ...(includeItems && {
        items: definition.outputs.map(item => ({
          cargoId: String(item.id), name: item.name, quantity: (batchCount * item.quantityRaw).toString(),
        })),
      }),
    });
  }
  return output;
}

export function resolveCraftingInputs(rows, definitions) {
  const inputs = [];
  for (const { id, startedAt, source, system, recipe, submittedBatches } of rows) {
    const definition = definitions.get(recipe);
    if (!startedAt || !submittedBatches || !definition?.ingredients) continue;
    const batches = BigInt(submittedBatches);
    inputs.push({
      id, time: startedAt, source, system, recipe, recipeName: definition.name,
      basis: 'submitted-recipe-input',
      items: definition.ingredients.map(item => ({
        cargoId: String(item.id), name: item.name, quantity: (batches * item.quantityRaw).toString(),
      })),
    });
  }
  return inputs;
}

export function createCraftingProcessWatcher(store, options) {
  return createFinalizedAccountWatcher({
    ...options, program, filtersFor: craftingProcessFilters, description: 'Crafting Processes',
    observe(value, slot, owner) {
      const observation = decodeCraftingProcessObservation(value, slot, owner);
      if (observation) store.saveCraftingProcessObservation(owner, observation);
    },
  });
}
