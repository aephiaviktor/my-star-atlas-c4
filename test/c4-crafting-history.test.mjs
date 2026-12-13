import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getBase58Decoder, getCompiledTransactionMessageEncoder, getTransactionEncoder } from '@solana/kit';
import { sage } from '@aephia/atlas-kit/bindings';
import { ZINK_PTR_GAME_ADDRESS as game, ZINK_PTR_PROGRAM_ADDRESSES } from '@aephia/atlas-kit/client';
import { decodeRecord, DECODER_VERSION } from '../electron/c4-decoder.mjs';
import { createPtrSync, PTR_START_SLOT } from '../electron/c4-ptr-sync.mjs';
import { PtrStore } from '../electron/c4-ptr-store.js';
import { createCraftingProcessWatcher, readCraftingOutput, resolveCraftingInputs, resolveCraftingUnits } from '../electron/c4-crafting-output.mjs';

const base58 = getBase58Decoder();
const key = number => base58.decode(new Uint8Array(32).fill(number));
const [payer, profile, process, recipe, system, hab, budget, other] = [1, 2, 3, 4, 5, 6, 7, 8].map(key);
const sageProgram = ZINK_PTR_PROGRAM_ADDRESSES.sage;

function receipt(number, slot, { atHab = false, closed = true, failed = false, owner = profile, startQuantity } = {}) {
  const blockTime = 1795530000 + number;
  const messageBytes = getCompiledTransactionMessageEncoder().encode({
    version: 'legacy', lifetimeToken: key(10),
    staticAccounts: [payer, owner, process, recipe, system, hab, budget, game, sageProgram],
    header: { numSignerAccounts: 1, numReadonlySignerAccounts: 0, numReadonlyNonSignerAccounts: 1 },
    instructions: [{
      programAddressIndex: 8,
      data: startQuantity === undefined
        ? sage.getCompleteCraftingProcessInstructionDataEncoder().encode({ keyIndex: 0 })
        : sage.getStartCraftingProcessInstructionDataEncoder().encode({ keyIndex: 0, quantity: startQuantity, numCrew: 1 }),
      accountIndices: startQuantity === undefined
        ? [0, 1, 8, 8, 1, 7, 4, 1, 3, atHab ? 5 : 8, 2, 1, 8, 6, 8, 8, 1, 8, 8, 1, 8, 8, 8]
        : [0, 1, 8, 8, 1, 7, 4, 1, 3, 2, 8, atHab ? 5 : 8, 1, 8, 8, 8, 1, 8, 8, 1],
    }],
  });
  const sig = new Uint8Array(64).fill(number);
  const signature = base58.decode(sig);
  const wire = getTransactionEncoder().encode({ messageBytes, signatures: { [payer]: sig } });
  const err = failed ? { InstructionError: [0, 'Custom'] } : null;
  return { signature, slot, err, blockTime, reply: { result: {
    slot, blockTime, transaction: [Buffer.from(wire).toString('base64'), 'base64'],
    meta: { err, preBalances: [1000, 0, 200], postBalances: [900, 0, closed ? 0 : 200] },
  } } };
}

test('crafting backfill resumes at its saved page and counts withdrawals separately from verified job closures', async t => {
  const store = new PtrStore(':memory:');
  t.after(() => store.close());
  const base = receipt(2, PTR_START_SLOT);
  const partial = receipt(3, PTR_START_SLOT + 1, { atHab: true, closed: false });
  const habFinal = receipt(4, PTR_START_SLOT + 2, { atHab: true });
  const failed = receipt(5, PTR_START_SLOT + 3, { failed: true });
  const wrongOwner = receipt(6, PTR_START_SLOT + 4, { owner: other });
  const preLaunch = receipt(1, PTR_START_SLOT - 1);
  const reusable = { signature: 'cached-unrelated', slot: PTR_START_SLOT + 5, err: null };
  store.saveTransactions(profile, [{
    ...reusable, responseText: '{}', decoded: { decoderVersion: DECODER_VERSION, events: [{ action: 'WarpToCoordinate' }] },
  }]);
  const padding = Array.from({ length: 44 }, (_, index) => ({
    signature: `failed-${index}`, slot: PTR_START_SLOT + 10 + index, err: { InstructionError: [0, 'Custom'] },
  })).reverse();
  const head = [...padding, reusable, wrongOwner, failed, habFinal];
  let all = [...head, partial, base, preLaunch];
  let failFetch = false;
  const fetched = [];
  const rpc = {
    async call(method, [account, { before, limit }]) {
      assert.equal(method, 'getSignaturesForAddress');
      assert.equal(account, budget);
      const start = before ? all.findIndex(row => row.signature === before) + 1 : 0;
      return all.slice(start, start + limit);
    },
    async transactions(signatures) {
      if (failFetch) throw Error('RPC unavailable');
      fetched.push(...signatures);
      return signatures.map(signature => all.find(row => row.signature === signature).reply);
    },
  };
  const initial = createPtrSync(store, { rpc });
  const loadBudget = async () => budget;
  const recent = await initial.readCraftingActivity(profile, loadBudget);
  assert.equal(recent.needsBackfill, true);
  assert.deepEqual(recent.collections.map(row => [row.source, row.closed]), [['hab', true]]);
  assert.deepEqual(fetched, [wrongOwner.signature, habFinal.signature]);

  failFetch = true;
  const restarted = createPtrSync(store, { rpc });
  const interrupted = await restarted.readCraftingActivity(profile, loadBudget, { backfill: true });
  assert.equal(interrupted.warning, 'RPC unavailable');
  assert.equal(interrupted.collections.length, 1);
  failFetch = false;
  const full = await restarted.readCraftingActivity(profile, loadBudget, { backfill: true });
  assert.equal(full.needsBackfill, false);
  assert.deepEqual(new Set(full.collections.map(row => `${row.source}:${row.closed}`)),
    new Set(['hab:true', 'hab:false', 'starbase:true']));
  assert.deepEqual(fetched.slice(-2), [partial.signature, base.signature]);
  const newest = receipt(7, PTR_START_SLOT + 80);
  all = [newest, ...all];
  const next = await restarted.readCraftingActivity(profile, loadBudget, { force: true });
  assert.equal(next.collections.length, 4);
  assert.equal(fetched.at(-1), newest.signature);
  assert.equal(store.craftingCollections(other).length, 0);
  assert.equal(store.history(profile).length, 0);
  assert.deepEqual((await restarted.readCraftingActivity(profile, loadBudget)).collections, next.collections);
  assert.equal(fetched.length, 5);
});

test('the pinned binding decodes a Starbase collection without a Hab placeholder', async () => {
  const row = receipt(8, PTR_START_SLOT);
  const decoded = await decodeRecord({
    submission: { id: row.signature, signature: row.signature, wire: row.reply.result.transaction[0] },
    responses: [{ response_text: JSON.stringify(row.reply) }],
  });
  const [event] = decoded.events;
  assert.equal(event.action, 'CompleteCraftingProcess');
  assert.equal(event.accounts.craftingHabInstance, undefined);
});

test('crafting reports actual recipe output units once after finalized completion', async t => {
  const store = new PtrStore(':memory:');
  t.after(() => store.close());
  const slot = PTR_START_SLOT + 4;
  const completed = receipt(13, slot + 3, { atHab: true });
  const partial = receipt(12, slot + 2, { atHab: true, closed: false });
  const archived = receipt(11, slot - 1);
  const bytes = sage.getCraftingProcessEncoder().encode({
    version: 2, profile, recipe, system, starbasePlayer: profile, starbaseSeqId: 1, craftingHab: hab,
    quantity: 120n, numCrew: 1, startTime: partial.blockTime - 100, endTime: completed.blockTime,
    feeEscrow: 0n, feeRecipient: 0, feeGovernance: key(9),
    feeSnapshot: { craftingFeeBps: 0, localMarketFeeBps: 0, localTreasuryShareBps: 0 },
    inputs: { seqId: 1, storageCost: 0, amounts: new Map() },
    completion: { fundedQuantity: 100n, collectedQuantity: 20n, fundedFee: 0n },
  });
  const value = { pubkey: process, account: {
    owner: sageProgram, data: [Buffer.from(bytes).toString('base64'), 'base64'],
  } };
  const socket = new EventTarget();
  socket.send = data => {
    const { method, params } = JSON.parse(data);
    assert.equal(method, 'programSubscribe');
    assert.equal(params[1].commitment, 'finalized');
    assert.deepEqual(params[1].filters[1], { memcmp: { offset: 41, bytes: profile } });
  };
  socket.close = () => {};
  let reads = 0;
  const watcher = createCraftingProcessWatcher(store, {
    url: 'wss://test.invalid', connect: () => socket,
    rpc: { async call(method, params) {
      reads += 1;
      assert.equal(method, 'getProgramAccounts');
      assert.equal(params[1].withContext, true);
      return { context: { slot }, value: [value] };
    } },
  });
  t.after(() => watcher.dispose());
  watcher.watch(profile);
  // Active jobs must be captured even if the WebSocket never connects.
  await watcher.capture(profile);
  assert.equal(reads, 1);
  assert.equal(store.craftingProcessObservations(profile)[0].quantity, '120');
  socket.dispatchEvent(new Event('open'));
  socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: 1, result: 2 }) }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(watcher.status(), 'watching');
  assert.equal(reads, 2);
  assert.equal(store.craftingProcessObservations(profile).length, 1);
  assert.equal(store.craftingProcessObservations(other).length, 0);

  const all = [completed, partial, archived];
  const sync = createPtrSync(store, { rpc: {
    call: async () => all,
    transactions: async signatures => signatures.map(signature => all.find(row => row.signature === signature).reply),
  } });
  const { collections } = await sync.readCraftingActivity(profile, async () => budget);
  const loadRecipes = async ids => {
    assert.deepEqual(ids, [recipe]);
    return new Map([[recipe, { name: 'Fuel', outputs: [{ quantityRaw: 2n }, { quantityRaw: 3n }] }]]);
  };
  assert.deepEqual((await readCraftingOutput(store, profile, collections.filter(row => row.closed === false), loadRecipes)).outputs, []);
  const report = await readCraftingOutput(store, profile, collections, loadRecipes);
  assert.deepEqual(report.outputs.map(row => [row.recipeName, row.quantity, row.source]), [['Fuel', '600', 'hab']]);
  assert.equal(report.unavailable.length, 1);
  assert.equal(report.unavailable[0].source, 'starbase');
  assert.deepEqual(await readCraftingOutput(store, profile, collections, () => assert.fail('cached unit totals should survive refresh')), report);
});

test('backfill pairs finalized closures to submitted batches, resumes from saved results, and keeps base output separate', async t => {
  const store = new PtrStore(':memory:');
  t.after(() => store.close());
  const slot = PTR_START_SLOT;
  const older = receipt(51, slot);
  const started = receipt(52, slot + 1, { atHab: true, startQuantity: 100n });
  const partial = receipt(53, slot + 2, { atHab: true, closed: false });
  const completed = receipt(54, slot + 3, { atHab: true });
  const wrongStart = receipt(55, slot + 4, { atHab: true, startQuantity: 200n, owner: other });
  const wrongClosure = receipt(56, slot + 5, { atHab: true });
  const all = [wrongClosure, wrongStart, completed, partial, started, older];
  let fail = true;
  let processReads = 0;
  const rpc = {
    async call(method, [account, { before }]) {
      assert.equal(method, 'getSignaturesForAddress');
      if (account === budget) return [wrongClosure, completed, partial, older];
      assert.equal(account, process);
      processReads += 1;
      if (fail && before === completed.signature) throw Error('Temporary RPC error');
      return all.slice(all.findIndex(row => row.signature === before) + 1);
    },
    async transactions(signatures) {
      return signatures.map(signature => all.find(row => row.signature === signature).reply);
    },
  };
  const sync = createPtrSync(store, { rpc });
  const { collections } = await sync.readCraftingActivity(profile, async () => budget);
  // Versions before v0.2.25 stored collections without the process or slot.
  const legacyRows = collections.map(({ id, time, source, system, recipe, closed }) => ({
    id, time, source, system, recipe, closed,
  }));
  const interrupted = await sync.readCraftingBaseline(profile, legacyRows);
  assert.equal(interrupted.baselineWarning, 'Temporary RPC error');
  assert.equal(interrupted.baselinePending, true);
  assert.deepEqual(interrupted.requested, []);

  fail = false;
  const resumed = await createPtrSync(store, { rpc }).readCraftingBaseline(profile, legacyRows);
  assert.equal(resumed.baselineWarning, null);
  assert.equal(resumed.baselinePending, false);
  assert.deepEqual(resumed.requested.map(row => [row.id, row.batches]), [[completed.signature + ':0:outer', '100']]);
  assert.equal(processReads, 4);
  const definitions = new Map([[recipe, { name: 'Fuel', outputs: [{ quantityRaw: 2n }, { quantityRaw: 3n }] }]]);
  const rows = resolveCraftingUnits(resumed.requested, definitions);
  assert.deepEqual(rows.map(row => [row.recipeName, row.quantity, row.source]), [['Fuel', '500', 'hab']]);
  assert.deepEqual(store.craftingOutputs(profile), []);
  assert.equal(store.craftingBaseline(other).size, 0);
  assert.deepEqual(await sync.readCraftingBaseline(profile, legacyRows), resumed);
  assert.equal(processReads, 4);

  const observation = {
    process, slot: partial.slot, startedAt: started.blockTime, endsAt: completed.blockTime,
    recipe, system, starbasePlayer: profile, hab, quantity: '120',
  };
  store.saveCraftingProcessObservation(profile, {
    ...observation, slot: older.slot, startedAt: older.blockTime - 100, quantity: '777',
  });
  store.saveCraftingProcessObservation(profile, observation);
  // An installed database can have a previously cached request without its start slot.
  store.saveCraftingBaseline(profile, [{ id: resumed.requested[0].id, quantity: '100', startedSlot: null }]);
  const updated = await sync.readCraftingBaseline(profile, collections);
  assert.deepEqual(updated.requested.map(row => [row.batches, row.basis]), [['120', 'observed']]);
  assert.equal(resolveCraftingUnits(updated.requested, definitions)[0].quantity, '600');
  definitions.get(recipe).ingredients = [{ id: 8, name: 'Hydrogen', quantityRaw: 2n }];
  const [inputs] = resolveCraftingInputs(updated.requested, definitions);
  assert.equal(inputs.time, new Date(started.blockTime * 1000).toISOString());
  assert.deepEqual(inputs.items, [{ cargoId: '8', name: 'Hydrogen', quantity: '200' }]);
  assert.equal(processReads, 5);
  assert.deepEqual(await sync.readCraftingBaseline(profile, collections), updated);
  assert.equal(processReads, 5);

  // v0.2.54 already cached the verified slot, but didn't save the transaction time.
  store.saveCraftingBaseline(profile, [{ id: updated.requested[0].id, quantity: '100', startedSlot: started.slot }]);
  assert.deepEqual(await sync.readCraftingBaseline(profile, collections), updated);
  assert.deepEqual(await sync.readCraftingBaseline(profile, collections), updated);
  assert.equal(processReads, 6);

  // The store retains the earliest observation, including the notification from the
  // creation slot. A repeat read must use the actual job size with no extra RPC.
  store.saveCraftingProcessObservation(profile, { ...observation, slot: started.slot });
  store.saveCraftingProcessObservation(profile, {
    ...observation, slot: started.slot, startedAt: older.blockTime, quantity: '777',
  });
  assert.deepEqual(await sync.readCraftingBaseline(profile, collections), updated);
  assert.equal(processReads, 6);

  const oldClosure = legacyRows.find(row => row.id === updated.requested[0].id);
  store.updateCraftingCollection(profile, oldClosure);
  const repaired = await sync.readCraftingBaseline(profile, store.craftingCollections(profile));
  assert.equal(repaired.requested[0].batches, '120');
  assert.equal(store.craftingCollections(profile).find(row => row.id === oldClosure.id).process, process);
  assert.equal(processReads, 6);
});
