import { sage } from '@aephia/atlas-kit/bindings';
import { ZINK_PTR_PROGRAM_ADDRESSES } from '@aephia/atlas-kit/client';
import { getBase58Decoder } from '@solana/kit';

const program = ZINK_PTR_PROGRAM_ADDRESSES.sage;
const discriminator = Buffer.from(sage.getCraftingProcessDiscriminatorBytes());
const decoder = sage.getCraftingProcessDecoder();
const systemProgram = '11111111111111111111111111111111';
const base58 = getBase58Decoder();
const CAPTURE_INTERVAL_MS = 30_000;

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
  for (const { id, time, source, system, recipe, batches } of rows) {
    const definition = definitions.get(recipe);
    if (!definition) continue;
    const unitsPerBatch = definition.outputs.reduce((sum, item) => sum + item.quantityRaw, 0n);
    if (unitsPerBatch <= 0n) continue;
    const batchCount = BigInt(batches);
    output.push({
      id, time, source, system, recipe, recipeName: definition.name,
      quantity: (batchCount * unitsPerBatch).toString(),
      ...(includeItems && {
        items: definition.outputs.map(item => ({
          cargoId: String(item.id), name: item.name, quantity: (batchCount * item.quantityRaw).toString(),
        })),
      }),
    });
  }
  return output;
}

export function createCraftingProcessWatcher(store, { rpc, url, connect = endpoint => new WebSocket(endpoint) }) {
  let profile, socket, retry, handshake;
  let status = 'inactive';
  let disposed = false;
  const captures = new Map();

  function disconnect() {
    clearTimeout(retry);
    clearTimeout(handshake);
    const previous = socket;
    socket = null;
    previous?.close();
  }

  function reconnect() {
    disconnect();
    status = 'reconnecting';
    retry = setTimeout(open, 15_000);
    retry.unref();
  }

  function save(value, context, owner) {
    if (disposed) return;
    try {
      const observation = decodeCraftingProcessObservation(value, context?.slot, owner);
      if (observation) store.saveCraftingProcessObservation(owner, observation);
    } catch (error) {
      console.warn('Unable to capture crafting process:', error.message);
    }
  }

  function capture(owner, { force = false } = {}) {
    if (disposed || !owner) return Promise.resolve();
    const previous = captures.get(owner);
    if (previous?.pending || (!force && previous && Date.now() - previous.startedAt < CAPTURE_INTERVAL_MS)) {
      return previous.task;
    }
    const current = { startedAt: Date.now(), pending: true };
    current.task = rpc.call('getProgramAccounts', [program, {
      commitment: 'finalized', encoding: 'base64', withContext: true, filters: craftingProcessFilters(owner),
    }]).then(result => {
      for (const value of result.value) save(value, result.context, owner);
    }).catch(error => {
      console.warn('Unable to capture active crafting processes:', error.message);
    }).finally(() => { current.pending = false; });
    captures.set(owner, current);
    return current.task;
  }

  function open() {
    status = 'connecting';
    const owner = profile;
    const filters = craftingProcessFilters(owner);
    void capture(owner);
    let active;
    try { active = socket = connect(url); }
    catch { reconnect(); return; }
    let subscription;
    handshake = setTimeout(() => { if (socket === active) reconnect(); }, 15_000);
    handshake.unref();
    active.addEventListener('open', () => {
      if (socket !== active) return;
      active.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'programSubscribe',
        params: [program, { commitment: 'finalized', encoding: 'base64', filters }] }));
    });
    active.addEventListener('message', event => {
      if (socket !== active) return;
      try {
        const message = JSON.parse(event.data);
        if (message.id === 1) {
          if (!Number.isSafeInteger(message.result)) { reconnect(); return; }
          subscription = message.result;
          clearTimeout(handshake);
          status = 'watching';
          // Cover activity during the gap between the initial read and subscription.
          void capture(owner, { force: true });
          return;
        }
        if (message.method !== 'programNotification' || subscription == null || message.params?.subscription !== subscription) return;
        const { value, context } = message.params.result;
        save(value, context, owner);
      } catch (error) {
        console.warn('Unable to read crafting process notification:', error.message);
      }
    });
    const onDisconnect = () => { if (socket === active) reconnect(); };
    active.addEventListener('error', onDisconnect);
    active.addEventListener('close', onDisconnect);
  }

  return {
    capture,
    watch(owner) {
      if (owner === profile) return;
      disconnect();
      profile = owner;
      if (owner) open();
      else status = 'inactive';
    },
    status: () => status,
    dispose() { disposed = true; this.watch(null); },
  };
}
