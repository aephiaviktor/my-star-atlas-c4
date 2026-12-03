import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  getBase58Decoder, getCompiledTransactionMessageEncoder, getTransactionEncoder,
} from '@solana/kit';
import { sage } from '@aephia/atlas-kit/bindings';
import { ZINK_PTR_PROGRAM_ADDRESSES } from '@aephia/atlas-kit/client';
import { PtrStore } from '../electron/c4-ptr-store.js';
import { createPtrSync, PTR_START_SLOT } from '../electron/c4-ptr-sync.mjs';
import { createRecentFleetRoles, mostRecentFleetRole } from '../electron/c4-recent-fleet-roles.mjs';

const base58 = getBase58Decoder();
const key = n => base58.decode(new Uint8Array(32).fill(n));
const [payer, profile, fleet] = [1, 2, 3].map(key);
const sageProgram = ZINK_PTR_PROGRAM_ADDRESSES.sage;

function evidence(number, slot, action, err = null) {
  const creation = action === 'CreateFleet';
  const fields = { keyIndex: 0, ...(creation ? { fleetLabel: 'MF-01' } : {}) };
  const data = sage[`get${action}InstructionDataEncoder`]().encode(fields);
  const messageBytes = getCompiledTransactionMessageEncoder().encode({
    version: 'legacy', lifetimeToken: key(6), staticAccounts: [payer, profile, fleet, sageProgram],
    header: { numSignerAccounts: 1, numReadonlySignerAccounts: 0, numReadonlyNonSignerAccounts: 1 },
    instructions: [{
      programAddressIndex: 3, data,
      accountIndices: creation ? [0, 1, 3, 3, 1, 1, 1, 2, 1, 1, 3] : [0, 1, 3, 3, 1, 2, 1, 1, 1, 3, 3],
    }],
  });
  const signatureBytes = new Uint8Array(64).fill(number);
  const wire = getTransactionEncoder().encode({ messageBytes, signatures: { [payer]: signatureBytes } });
  return {
    signature: base58.decode(signatureBytes), slot, err,
    reply: {
      result: {
        slot, blockTime: 1795530000 + number, meta: { err, fee: 5000 },
        transaction: [Buffer.from(wire).toString('base64'), 'base64'],
      },
    },
  };
}

test('PTR sync excludes older phases, resumes safely and orders reused fleet addresses', async t => {
  const store = new PtrStore(':memory:');
  t.after(() => store.close());
  const old = evidence(1, PTR_START_SLOT - 1, 'CreateFleet');
  const first = evidence(2, PTR_START_SLOT, 'CreateFleet');
  const closed = evidence(3, PTR_START_SLOT + 1, 'DisbandFleet');
  const recreated = evidence(4, PTR_START_SLOT + 1, 'CreateFleet');
  const failedClose = evidence(5, PTR_START_SLOT + 2, 'DisbandFleet', { InstructionError: [0, 'Custom'] });
  // The address history has the two same-slot signatures in a different order from the block.
  let history = [closed, recreated, first, old];
  const fetched = [];
  let failFetch = false;
  const rpc = {
    async call(method, params) {
      if (method === 'getProgramAccounts') {
        assert.deepEqual(params[1].dataSlice, { offset: 141, length: 64 });
        const label = Buffer.alloc(64);
        label.write('MF-01');
        return [{ pubkey: fleet, account: { data: [label.toString('base64'), 'base64'] } }];
      }
      if (method === 'getSignaturesForAddress') return history;
      assert.equal(method, 'getBlock');
      return { signatures: [closed.signature, recreated.signature] };
    },
    async transactions(signatures) {
      fetched.push(...signatures);
      if (failFetch) throw Error('Archive unavailable');
      return signatures.map(signature => history.find(row => row.signature === signature).reply);
    },
  };
  const sync = createPtrSync(store, { rpc });
  assert.equal(await sync.sync(profile), 3);
  assert.ok(!fetched.includes(old.signature));
  assert.equal(store.fleets(profile)[0].label, 'MF-01');
  const firstActivity = await sync.readActivity(profile);
  assert.equal(firstActivity.roles.size, 0);
  assert.strictEqual(await sync.readActivity(profile), firstActivity);
  const initial = sync.read(profile);
  assert.deepEqual(initial.instances.map(instance => [
    instance.label, instance.creationSignature, instance.closedSignature,
  ]), [['MF-01', first.signature, closed.signature], ['MF-01', recreated.signature, null]]);
  assert.deepEqual(initial.recent.map(row => row.signature), [recreated.signature, closed.signature, first.signature]);

  history = [failedClose, closed, recreated, first, old];
  failFetch = true;
  await assert.rejects(sync.sync(profile), /Archive unavailable/);
  assert.equal(sync.read(profile).transactionCount, 3);
  failFetch = false;
  fetched.length = 0;
  assert.equal(await sync.sync(profile), 1);
  assert.deepEqual(fetched, [failedClose.signature]);
  assert.notStrictEqual(await sync.readActivity(profile), firstActivity);
  const final = sync.read(profile);
  assert.equal(final.failed, 1);
  assert.equal(final.instances[1].closedSignature, null);
  assert.equal(final.recent[0].events[0].creationSignature, recreated.signature);
  assert.equal(await sync.sync(profile), 0);
  assert.deepEqual(fetched, [failedClose.signature]);
});

test('recent roles refresh despite a stale archive and retain evidence when another fleet fails', async t => {
  const store = new PtrStore(':memory:');
  t.after(() => store.close());
  const other = key(8);
  const fleetList = [{ key: fleet, label: 'SF-01' }, { key: other, label: 'CF-01' }];
  const oldSync = '2026-12-02T23:09:00.000Z';
  const start = PTR_START_SLOT;
  const archived = { role: 'Mining', slot: start };
  store.rememberFleets(profile, [{ address: fleet, label: 'SF-01' }]);
  store.finish(profile, new Map([[fleet, 'unreachable-archive-cursor']]), oldSync);
  const scan = { signature: 'scan', slot: start + 2, err: null };
  const recreated = { signature: 'recreated', slot: start + 3, err: null };
  let head = [scan];
  const requested = [];
  const rpc = {
    async call(method, [account, params]) {
      assert.equal(method, 'getSignaturesForAddress');
      assert.equal(params.limit, 80);
      assert.equal(params.before, undefined);
      if (account === other) throw Error('RPC unavailable for this fleet');
      return head;
    },
    async transactions(signatures) {
      requested.push(...signatures);
      return signatures;
    },
  };
  const service = createRecentFleetRoles(store, {
    rpc, commitment: 'finalized', startSlot: start, batchSize: 10,
    async decodeEvidence(row) {
      const action = row.signature === 'recreated' ? 'CreateFleet' : 'DetectSignal';
      return { ...row, decoded: {
        execution: 'Success',
        events: [{ action, fleetAddress: fleet, instructionIndex: 0 }],
      } };
    },
  });
  const archivedRoles = new Map([[fleet, archived]]);
  const first = await service.refresh(profile, fleetList, archivedRoles, false);
  assert.equal(first.failed[0].fleet, 'CF-01');
  assert.equal(mostRecentFleetRole(first.snapshots.get(fleet), archived).role, 'Scanning');
  assert.equal(store.checkedAt(profile), oldSync);
  assert.equal(store.fleets(profile)[0].cursor, 'unreachable-archive-cursor');
  assert.deepEqual(store.history(profile), []);
  await service.refresh(profile, [fleetList[0]], archivedRoles, false);
  assert.deepEqual(requested, ['scan']);

  head = [recreated, scan];
  const second = await service.refresh(profile, [fleetList[0]], archivedRoles, true);
  assert.equal(mostRecentFleetRole(second.snapshots.get(fleet), archived), null);
  assert.deepEqual(requested, ['scan','recreated']);
  assert.equal(store.checkedAt(profile), oldSync);
});

test('verified scan loot survives a cleared on-chain receipt and rejects reused signal sequences', async () => {
  const { createScanReceiptReader, decodeScanReceipt } = await import('../electron/c4-scanning-receipts.mjs');
  const { sage } = await import('@aephia/atlas-kit/bindings');
  const { ZINK_PTR_GAME_ADDRESS, ZINK_PTR_PROGRAM_ADDRESSES } = await import('@aephia/atlas-kit/client');
  const owner = '11111111111111111111111111111111';
  const empty = sage.getScanSignalDecoder().decode(Buffer.alloc(544));
  const recovery = {
    kind: 'recovery', id: 'recovery:1:outer', slot: 110, time: new Date().toISOString(),
    fleetAddress: owner, receipt: { signal: 'signal', sequence: '22', attemptSlot: 108 },
  };
  const makeAccount = fields => ({
    owner: ZINK_PTR_PROGRAM_ADDRESSES.sage,
    data: [Buffer.from(sage.getScanSignalEncoder().encode({
      ...empty, gameId: ZINK_PTR_GAME_ADDRESS, ownerProfile: owner, fleet: owner,
      sequence: 22n, commitSlot: 108n, status: 4, acceptedQuantity: 123n, cargoId: 7, ...fields,
    })).toString('base64'), 'base64'],
  });
  assert.equal(decodeScanReceipt(makeAccount({ commitSlot: 109n }), owner, recovery), null);
  assert.equal(decodeScanReceipt(makeAccount({ status: 0 }), owner, recovery), null);
  const store = new PtrStore(':memory:');
  try {
    let calls = 0;
    const read = createScanReceiptReader(store, { async call(method, [addresses, options]) {
      calls += 1;
      assert.equal(method, 'getMultipleAccounts');
      assert.deepEqual(addresses, ['signal']);
      assert.equal(options.minContextSlot, 110);
      return { value: [makeAccount({})] };
    } });
    assert.deepEqual((await read(owner, [recovery])).get(recovery.id), { cargoId: 7, quantity: '123' });
    assert.deepEqual((await read(owner, [{ ...recovery, receiptCleared: true }])).get(recovery.id), { cargoId: 7, quantity: '123' });
    assert.equal(calls, 1);
    assert.equal(store.scanReceipts('other-profile').size, 0);
  } finally {
    store.close();
  }
});
