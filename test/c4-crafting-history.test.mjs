import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getBase58Decoder, getCompiledTransactionMessageEncoder, getTransactionEncoder } from '@solana/kit';
import { sage } from '@aephia/atlas-kit/bindings';
import { ZINK_PTR_GAME_ADDRESS as game, ZINK_PTR_PROGRAM_ADDRESSES } from '@aephia/atlas-kit/client';
import { decodeRecord, DECODER_VERSION } from '../electron/c4-decoder.mjs';
import { createPtrSync, PTR_START_SLOT } from '../electron/c4-ptr-sync.mjs';
import { PtrStore } from '../electron/c4-ptr-store.js';

const base58 = getBase58Decoder();
const key = number => base58.decode(new Uint8Array(32).fill(number));
const [payer, profile, process, recipe, system, hab, budget, other] = [1, 2, 3, 4, 5, 6, 7, 8].map(key);
const sageProgram = ZINK_PTR_PROGRAM_ADDRESSES.sage;

function receipt(number, slot, { atHab = false, closed = true, failed = false, owner = profile } = {}) {
  const blockTime = 1795530000 + number;
  const messageBytes = getCompiledTransactionMessageEncoder().encode({
    version: 'legacy', lifetimeToken: key(10),
    staticAccounts: [payer, owner, process, recipe, system, hab, budget, game, sageProgram],
    header: { numSignerAccounts: 1, numReadonlySignerAccounts: 0, numReadonlyNonSignerAccounts: 1 },
    instructions: [{
      programAddressIndex: 8,
      data: sage.getCompleteCraftingProcessInstructionDataEncoder().encode({ keyIndex: 0 }),
      accountIndices: [0, 1, 8, 8, 1, 7, 4, 1, 3, atHab ? 5 : 8, 2, 1, 8, 6, 8, 8, 1, 8, 8, 1, 8, 8, 8],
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
