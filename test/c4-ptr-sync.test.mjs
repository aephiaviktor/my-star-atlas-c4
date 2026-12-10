import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  getBase58Decoder, getCompiledTransactionMessageEncoder, getTransactionEncoder,
} from '@solana/kit';
import { sage } from '@aephia/atlas-kit/bindings';
import { ZINK_PTR_GAME_ADDRESS, ZINK_PTR_PROGRAM_ADDRESSES } from '@aephia/atlas-kit/client';
import { PtrStore } from '../electron/c4-ptr-store.js';
import { createPtrSync, PTR_START_SLOT } from '../electron/c4-ptr-sync.mjs';
import { createRecentFleetRoles, fleetRoleCheckDue, mostRecentFleetRole } from '../electron/c4-recent-fleet-roles.mjs';
import { activityConsumptionEvidence, activityInterval, createActivityConsumption, installedUpgradeResources } from '../electron/c4-activity-consumption.mjs';
import { projectFleetFuel } from '../electron/c4-fleet-activity.js';
import production from '../electron/c4-production-report.js';

const base58 = getBase58Decoder();
const key = n => base58.decode(new Uint8Array(32).fill(n));
const [payer, profile, fleet] = [1, 2, 3].map(key);
const sageProgram = ZINK_PTR_PROGRAM_ADDRESSES.sage;

test('Fuel tank decreases require a successful travel transaction without a competing tank write', () => {
  const accounts = { fleet, game: ZINK_PTR_GAME_ADDRESS };
  const move = { action: 'StopSubwarp', program: sageProgram, accounts, fleetAddress: fleet };
  const time = '2026-12-07T10:12:34Z';
  const decoded = { execution: 'Success', time, events: [move] };
  const interval = { after: { source: 'cargo', key: fleet }, previousState: 'MoveSubwarp', quantity: '52' };
  const row = { signature: 'stop', slot: PTR_START_SLOT + 1 };
  assert.deepEqual(activityConsumptionEvidence(decoded, interval, profile, row), {
    ...row, time, source: 'cargo', fleet, cargoId: '2', quantity: '52',
  });
  const transfer = { ...move, action: 'TransferCargoToFleet' };
  assert.equal(activityConsumptionEvidence({ ...decoded, events: [transfer, move] }, interval, profile, row), null);
  assert.equal(activityConsumptionEvidence({ ...decoded, execution: 'Failed' }, interval, profile, row), null);
});

test('A finalized mining stop records only the observed Fuel debit, once, on the stop date', t => {
  const store = new PtrStore(':memory:');
  t.after(() => store.close());
  const asteroid = key(7);
  const before = { source: 'cargo', key: fleet, slot: PTR_START_SLOT, fuel: '500', state: 'MiningSession', asteroid };
  const after = { source: 'cargo', key: fleet, slot: before.slot + 2, fuel: '480', state: 'Idle', fleetName: 'MF-01' };
  const interval = activityInterval(before, after);
  assert.equal(interval.quantity, '20');
  const legacy = { ...before, state: 'MineAsteroid' };
  assert.deepEqual(activityInterval(legacy, after), interval);
  assert.equal(activityInterval(legacy, { ...after, state: 'MiningSession' }), null);
  const unchangedTank = activityInterval(before, { ...after, fuel: before.fuel });
  assert.equal(unchangedTank.quantity, '0');
  assert.equal(activityInterval(before, { ...after, state: before.state }), null);

  const row = { signature: 'mining-stop', slot: before.slot + 1 };
  const time = '2026-12-08T00:01:00Z';
  const accounts = { fleet, game: ZINK_PTR_GAME_ADDRESS, asteroid, profileValidationProfile: profile };
  const stop = { program: sageProgram, accounts, action: 'StopMiningAsteroid', fleetAddress: fleet };
  const rentRefund = { ...stop, kind: 'balance-effect' };
  const decoded = { execution: 'Success', time, events: [stop, rentRefund] };
  const record = activityConsumptionEvidence(decoded, interval, profile, row);
  assert.deepEqual(record, { ...row, time, source: 'mining', fleet: 'MF-01', planet: asteroid, cargoId: '2', quantity: '20' });
  assert.equal(activityConsumptionEvidence(decoded, unchangedTank, profile, row), null);

  const cargoTransfer = { ...stop, action: 'TransferCargoToFleet', parameters: { fuelTank: { __option: 'None' } } };
  assert.deepEqual(activityConsumptionEvidence({ ...decoded, events: [stop, cargoTransfer] }, interval, profile, row), record);
  const fuelTransfer = { ...cargoTransfer, parameters: { fuelTank: { __option: 'Some', value: '40' } } };
  const exitAndWarp = { ...decoded, events: [stop, { ...stop, action: 'WarpToCoordinate' }] };
  assert.deepEqual(activityConsumptionEvidence(exitAndWarp, interval, profile, row), record);
  assert.deepEqual(activityConsumptionEvidence({ ...decoded, events: [stop, fuelTransfer] }, interval, profile, row),
    { ...record, quantity: '60' });
  assert.equal(activityConsumptionEvidence({ ...decoded, events: [stop, stop] }, interval, profile, row), null);
  assert.equal(activityConsumptionEvidence(decoded, { ...interval, asteroid: key(8) }, profile, row), null);
  store.saveConsumptionObservation(profile, after, interval);
  store.finishConsumptionInterval(profile, after, record);
  store.finishConsumptionInterval(profile, after, record);
  assert.deepEqual(store.consumptionEvidence(profile), [record]);
});

test('Cargo consumption includes arrival bundled with a freight unload that leaves the Fuel tank alone', () => {
  const time = '2026-12-07T20:11:22Z';
  const event = { program: sageProgram, fleetAddress: fleet, label: 'CF-01', creationSignature: 'creation' };
  const transfer = (system, toLoad, toUnload, fuelTank = { __option: 'None' }) => ({
    ...event, action: 'TransferCargoToFleet',
    accounts: { fleet, game: ZINK_PTR_GAME_ADDRESS, systemAndStarbasePlayerSystem: system },
    parameters: { fuelTank, cargoHold: { __option: 'Some', value: { toLoad, toUnload } } },
  });
  const accounts = { fleet, game: ZINK_PTR_GAME_ADDRESS };
  const settlement = { ...event, action: 'TheOneFleetStateHandler', accounts };
  const dock = { ...event, action: 'IdleToDocked', accounts };
  const freight = [[301, '30000']];
  const unload = transfer('destination', [], freight);
  const row = { signature: 'arrival', slot: PTR_START_SLOT + 2 };
  const decoded = { ...row, execution: 'Success', time, events: [settlement, dock, unload] };
  const interval = { after: { source: 'cargo', key: fleet }, previousState: 'MoveSubwarp', quantity: '52' };
  const evidence = activityConsumptionEvidence(decoded, interval, profile, row);
  assert.equal(evidence?.quantity, '52');
  const load = { signature: 'load', execution: 'Success', time, events: [transfer('origin', freight, [])] };
  assert.deepEqual(projectFleetFuel([load, decoded], [evidence]), [
    { ...evidence, fleet: 'CF-01', system: 'destination' },
  ]);
  for (const [value, quantity] of [['50', '102'], ['-50', '2']]) {
    const withTankTransfer = { ...decoded, events: [settlement, dock,
      transfer('destination', [], freight, { __option: 'Some', value })] };
    assert.equal(activityConsumptionEvidence(withTankTransfer, interval, profile, row).quantity, quantity);
  }
  assert.equal(activityConsumptionEvidence({ ...decoded, events: [unload] }, interval, profile, row), null);
});

test('A Fuel transfer can mask travel burn even when the tank balance increases', () => {
  const accounts = { fleet, game: ZINK_PTR_GAME_ADDRESS };
  const settlement = { action: 'TheOneFleetStateHandler', program: sageProgram, accounts, fleetAddress: fleet };
  const refill = { ...settlement, action: 'TransferCargoToFleet', parameters: { fuelTank: { __option: 'Some', value: '3000' } } };
  const before = { source: 'cargo', key: fleet, slot: PTR_START_SLOT, fuel: '40621', state: 'MoveSubwarp' };
  const after = { ...before, slot: before.slot + 1, fuel: '42494', state: 'Docked' };
  const time = '2026-12-08T12:10:14Z';
  const interval = activityInterval(before, after);
  assert.equal(interval.quantity, '-1873');
  const tx = { execution: 'Success', time, events: [settlement, refill] };
  const row = { signature: 'refill-arrival', slot: after.slot };
  assert.equal(activityConsumptionEvidence(tx, interval, profile, row).quantity, '1127');
  assert.equal(activityConsumptionEvidence({ ...tx, events: [refill] }, interval, profile, row), null);
});

test('FF fleets record attack ammunition and repair kits independently from resupply', t => {
  const store = new PtrStore(':memory:');
  t.after(() => store.close());
  const accounts = { fleet, game: ZINK_PTR_GAME_ADDRESS, starSystem: key(8) };
  const action = (action, parameters = {}) => ({ action, parameters, accounts, program: sageProgram, fleetAddress: fleet });
  const before = { source: 'cargo', key: fleet, fleetName: 'FF-01', slot: PTR_START_SLOT, fuel: '400',
    state: 'Idle', ammo: '90', repairKits: '15' };
  const after = { ...before, slot: before.slot + 1, ammo: '94', repairKits: '9' };
  const interval = activityInterval(before, after);
  const row = { signature: 'combat-and-repair', slot: after.slot };
  const time = '2026-12-08T13:02:00Z';
  const resupply = action('TransferCargoToFleet', {
    fuelTank: { __option: 'None' },
    ammoBank: { __option: 'Some', value: '10' },
    cargoHold: { __option: 'Some', value: { toLoad: [], toUnload: [[3, '2']] } },
  });
  const attack = action('AttackFleet');
  const repair = action('RepairIdleFleet');
  const tx = { execution: 'Success', time, events: [attack, repair, resupply] };
  const records = activityConsumptionEvidence(tx, interval, profile, row);
  assert.deepEqual(records.map(({ source, fleet, cargoId, quantity }) => [source, fleet, cargoId, quantity]), [
    ['combat', 'FF-01', '0', '6'], ['combat', 'FF-01', '3', '4'],
  ]);
  assert.equal(activityConsumptionEvidence({ ...tx, events: [resupply] }, interval, profile, row), null);
  assert.equal(activityConsumptionEvidence({ ...tx, events: [...tx.events, action('RetrieveLoot')] }, interval, profile, row), null);
  assert.equal(activityConsumptionEvidence(tx, { ...interval, after: { ...after, state: 'Destroyed' } }, profile, row), null);
  const enemy = { ...attack, fleetAddress: key(7), accounts: { ...accounts, fleet: key(7), defendingFleet: fleet } };
  const defense = activityConsumptionEvidence({ ...tx, events: [enemy] }, { ...interval, ammo: '5' }, profile, row);
  assert.equal(defense.quantity, '5');
  store.saveConsumptionObservation(profile, after, interval);
  store.finishConsumptionInterval(profile, after, records);
  store.finishConsumptionInterval(profile, after, records);
  assert.deepEqual(store.consumptionEvidence(profile), records);
});

test('Verified Fuel burn includes FF and both maintenance fleet prefixes without a freight delivery', () => {
  const accounts = { fleet, game: ZINK_PTR_GAME_ADDRESS };
  const action = action => ({ action, accounts, program: sageProgram, fleetAddress: fleet });
  const time = '2026-12-08T13:05:00Z';
  const row = { signature: 'supply-trip', slot: PTR_START_SLOT + 1 };
  for (const [fleetName, source] of [['FF-02', 'combat'], ['CFMF-01', 'maintenance'], ['CSMF-01', 'maintenance']]) {
    const before = { source: 'cargo', key: fleet, fleetName, slot: PTR_START_SLOT, fuel: '500', state: 'Idle' };
    const after = { ...before, slot: row.slot, fuel: '420', state: 'Idle' };
    const events = [action('WarpToCoordinate')];
    if (source === 'maintenance') events.push(action('StartClaimStakesFleetTransfer'));
    const decoded = { execution: 'Success', time, events };
    assert.deepEqual(activityConsumptionEvidence(decoded, activityInterval(before, after), profile, row), {
      ...row, time, source, fleet: fleetName, cargoId: '2', quantity: '80',
    });
  }
});

test('Combat reports docked repair inventory debits and idle fleet roster entries', async t => {
  const store = new PtrStore(':memory:');
  t.after(() => store.close());
  const starbase = key(8), system = key(9);
  const before = { source: 'upgrading', key: starbase, system, slot: PTR_START_SLOT, sequence: '1', crew: 0, cargo: { 3: '20' } };
  const after = { ...before, slot: before.slot + 1, cargo: { 3: '13' } };
  const accounts = { fleet, game: ZINK_PTR_GAME_ADDRESS, profileValidationProfile: profile,
    systemAndStarbasePlayerStarbasePlayer: starbase, systemAndStarbasePlayerSystem: system };
  const repair = { action: 'RepairDockedFleet', accounts, program: sageProgram, fleetAddress: fleet,
    parameters: { amount: { __option: 'Some', value: 10 } } };
  const time = '2026-12-08T13:06:00Z';
  const decoded = { execution: 'Success', time, events: [repair] };
  const row = { signature: 'dock-repair', slot: after.slot };
  const interval = activityInterval(before, after);
  assert.equal(activityConsumptionEvidence({ ...decoded, events: [repair, repair] }, interval, profile, row), null);
  store.saveConsumptionObservation(profile, after, interval);
  store.finishConsumptionInterval(profile, after, activityConsumptionEvidence(decoded, interval, profile, row));
  store.finishConsumptionInterval(profile, { ...after, source: 'cargo', key: fleet }, {
    signature: 'legacy-fuel', slot: PTR_START_SLOT, time, fleet, source: 'cargo', cargoId: '2', quantity: '23',
  });
  const service = createActivityConsumption(store, {});
  t.after(() => service.dispose());
  const { rows, fleets } = await service.read(profile, [{ key: fleet, label: 'FF-03' }, { key: key(10), label: 'CSMF-03' }]);
  assert.deepEqual(rows.map(({ fleet, source, cargoId, quantity }) => [fleet, source, cargoId, quantity]), [
    ['FF-03', 'combat', '2', '23'], ['FF-03', 'combat', '3', '7'],
  ]);
  const report = production.consumptionReport({ activityConsumption: { rows, fleets } });
  assert.deepEqual(report.fleets, [{ label: 'FF-03', source: 'combat' }, { label: 'CSMF-03', source: 'maintenance' }]);
  assert.deepEqual(report.rows.map(({ entity, source, cargoId, quantity }) => [entity, source, cargoId, quantity]), [
    ['fleet:FF-03', 'combat', '2', '23'], ['fleet:FF-03', 'combat', '3', '7'],
  ]);
});

test('Mining travel is recorded across a refill without importing transaction history', async t => {
  const store = new PtrStore(':memory:');
  t.after(() => store.close());
  const asteroid = key(7);
  const accounts = { fleet, game: ZINK_PTR_GAME_ADDRESS, profileValidationProfile: profile };
  const data = [
    ['StopMiningAsteroid', '2026-12-07T23:57:00Z', { asteroid }],
    ['WarpToCoordinate', '2026-12-07T23:59:00Z', {}],
    ['TransferCargoToFleet', '2026-12-08T00:01:00Z', { systemAndStarbasePlayerSystem: key(8) }],
    ['StartSubwarp', '2026-12-08T00:02:00Z', {}],
    ['DetectSignal', '2026-12-08T00:05:00Z', {}],
    ['WarpToCoordinate', '2026-12-08T00:06:00Z', {}],
  ];
  const transactions = data.map(([action, time, location], index) => {
    const row = { signature: `travel-${index}`, slot: PTR_START_SLOT + index, err: null };
    const decoded = { execution: 'Success', time, events: [{
      action, program: sageProgram, accounts: { ...accounts, ...location }, fleetAddress: fleet, instructionIndex: 0,
    }] };
    return { row, decoded };
  });
  const service = createActivityConsumption(store, {
    startSlot: PTR_START_SLOT,
    rpc: {
      async call(method) {
        assert.equal(method, 'getSignaturesForAddress');
        return transactions.map(({ row }) => row).reverse();
      },
      async transactions(signatures) {
        return signatures.map(signature => transactions.find(item => item.row.signature === signature));
      },
    },
    async decodeEvidence(row, reply) {
      assert.deepEqual(row, reply.row);
      return reply;
    },
    async readHistory() { assert.fail('Travel capture does not need an imported archive'); },
  });
  t.after(() => service.dispose());
  const stop = { source: 'cargo', key: fleet, fleetName: 'MF-01', slot: PTR_START_SLOT, fuel: '100', state: 'Idle' };
  store.saveConsumptionObservation(profile, stop, {
    after: stop, previousSlot: PTR_START_SLOT - 1, quantity: '5', asteroid,
  });
  for (const [index, quantity, state] of [[1, '12', 'MoveWarp'], [3, '8', 'MoveSubwarp'], [5, '4', 'MoveWarp']]) {
    const { slot } = transactions[index].row;
    const after = { source: 'cargo', key: fleet, fleetName: 'MF-01', slot, fuel: '88', state };
    store.saveConsumptionObservation(profile, after, { after, previousSlot: slot - 1, quantity, previousState: 'Idle' });
  }
  const result = await service.read(profile);
  assert.equal(result.warning, undefined);
  assert.equal(result.pending, false);
  assert.deepEqual(result.rows.map(({ signature, time, source, fleet, planet, quantity }) =>
    [signature, time, source, fleet, planet, quantity]), [
    ['travel-0', '2026-12-07T23:57:00Z', 'mining', 'MF-01', asteroid, '5'],
    ['travel-1', '2026-12-07T23:59:00Z', 'mining', 'MF-01', asteroid, '12'],
    ['travel-3', '2026-12-08T00:02:00Z', 'mining', 'MF-01', asteroid, '8'],
  ]);
  const { rows } = production.consumptionReport({ activityConsumption: result });
  assert.deepEqual(rows.map(({ date, source, quantity }) => [date, source, quantity]), [
    ['2026-12-07', 'mining', '17'], ['2026-12-08', 'mining', '8'],
  ]);
  assert.deepEqual((await service.read(profile)).rows, result.rows);
});

test('Upgrading stores verified escrow and counts only material installed after refunds', t => {
  const store = new PtrStore(':memory:');
  t.after(() => store.close());
  const starbasePlayer = key(7), starSystem = key(8), upgradeProcess = key(9);
  const time = '2026-12-07T10:12:34Z';
  const accounts = { profileValidationProfile: profile, game: ZINK_PTR_GAME_ADDRESS, starbasePlayer, starSystem, upgradeProcess };
  const after = { source: 'upgrading', key: starbasePlayer, slot: PTR_START_SLOT + 1, system: starSystem };
  const evidence = (action, changes, crewDelta, slot, signature, otherActions = []) => activityConsumptionEvidence({
    execution: 'Success', time, events: [
      { program: sageProgram, accounts, action, parameters: { resourceId: 300, quantity: '100', crew: 4 } }, ...otherActions,
    ],
  }, { after, changes, crewDelta }, profile, { signature, slot });
  const contribution = evidence('ContributeToStarbaseUpgrade', [['300', '-90']], 4, after.slot, 'escrow');
  assert.equal(contribution.quantity, '90');
  store.saveConsumptionObservation(profile, after, { after });
  assert.equal(store.pendingConsumptionIntervals(profile, 1).length, 1);
  store.finishConsumptionInterval(profile, after, contribution);
  store.finishConsumptionInterval(profile, after, contribution);
  assert.equal(store.pendingConsumptionIntervals(profile, 1).length, 0);
  const [stored] = store.consumptionEvidence(profile);
  assert.deepEqual(stored, contribution);
  const installation = {
    ...evidence('InstallStarbaseUpgradeResource', [['300', '18']], -4, after.slot + 5, 'install'),
    creationSignature: 'escrow',
  };
  assert.deepEqual(installedUpgradeResources([stored, installation]), [{ ...installation, quantity: '72' }]);
  assert.deepEqual(installedUpgradeResources([stored, { ...installation, creationSignature: 'other' }]), []);
  assert.deepEqual(installedUpgradeResources([stored]), []);
  assert.equal(evidence('CancelStarbaseUpgradeContribution', [['300', '90']], -4, after.slot + 4, 'cancel'), null);
  assert.equal(evidence('InstallStarbaseUpgradeResource', [['300', '18']], -4, after.slot + 5, 'install', [
    { program: sageProgram, action: 'TransferCargoToFleet', accounts: { starbasePlayer } },
  ]), null);
});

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

test('automatic fleet sync shares fresh history and retries an interrupted import', async t => {
  const store = new PtrStore(':memory:');
  t.after(() => store.close());
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-10T12:00:00Z') });
  let requests = 0;
  let offline = false;
  const sync = createPtrSync(store, { rpc: { async call(method) {
    assert.equal(method, 'getProgramAccounts');
    requests++;
    if (offline) throw Error('Archive unavailable');
    return [];
  } } });
  assert.deepEqual(await Promise.all([sync.sync(profile, { force: false }), sync.sync(profile, { force: false })]), [0, 0]);
  assert.equal(await sync.sync(profile, { force: false }), null);
  assert.equal(requests, 1);
  t.mock.timers.tick(5 * 60_000);
  offline = true;
  await assert.rejects(sync.sync(profile, { force: false }), /Archive unavailable/);
  await assert.rejects(sync.sync(profile, { force: false }), /Archive unavailable/);
  assert.equal(requests, 2);
  offline = false;
  t.mock.timers.tick(60_000);
  assert.equal(await sync.sync(profile, { force: false }), 0);
  assert.equal(requests, 3);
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

test('fleet roles stay fresh for 30 minutes and a manual check uses the latest fleet list', async t => {
  const store = new PtrStore(':memory:');
  t.after(() => store.close());
  const checkedAt = '2026-12-06T12:00:00.000Z';
  assert.equal(fleetRoleCheckDue({ checkedAt }, Date.parse('2026-12-06T12:29:59.000Z')), false);
  assert.equal(fleetRoleCheckDue({ checkedAt }, Date.parse('2026-12-06T12:30:00.000Z')), true);
  const first = Promise.withResolvers();
  const requested = [];
  const service = createRecentFleetRoles(store, {
    rpc: { call(_method, [account]) {
      requested.push(account);
      return requested.length === 1 ? first.promise : [];
    } },
    commitment: 'finalized', startSlot: PTR_START_SLOT, batchSize: 10,
  });
  const other = key(8);
  const automatic = service.refresh(profile, [{ key: fleet }], new Map(), false);
  const manual = service.refresh(profile, [{ key: other }], new Map(), true);
  assert.deepEqual(requested, [fleet]);
  first.resolve([]);
  await Promise.all([automatic, manual]);
  assert.deepEqual(requested, [fleet, other]);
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
      return { context: { slot: 110 }, value: [makeAccount({ rarity: sage.ScanRarity.Rare, scanPatternId: 1 })] };
    } });
    const expected = { cargoId: 7, quantity: '123', rarity: 'Rare', patternId: 1 };
    assert.deepEqual((await read(owner, [recovery])).get(recovery.id), expected);
    assert.deepEqual((await read(owner, [{ ...recovery, receiptCleared: true }])).get(recovery.id), expected);
    assert.equal(calls, 1);
    assert.equal(store.scanReceipts('other-profile').size, 0);
  } finally {
    store.close();
  }
});

test('scan history discovers scanner accounts and backfills without advancing the Transactions archive', async t => {
  const { createScanningSync } = await import('../electron/c4-scanning-sync.mjs');
  const store = new PtrStore(':memory:');
  t.after(() => store.close());
  const scanner = key(8);
  const offlineScanner = key(9);
  const signal = key(10);
  const offlineSignal = key(11);
  const cutoff = Math.floor(Date.now() / 1000);
  const archiveTime = new Date(cutoff * 1000 - 86_400_000).toISOString();
  store.rememberFleets(profile, [{ address: fleet, label: 'MF-01' }]);
  store.finish(profile, new Map([[fleet, 'unreachable-cursor']]), archiveTime);

  const history = Array.from({ length: 60 }, (_, i) => ({
    signature: 'scan-' + i, slot: PTR_START_SLOT + 100 - i, blockTime: cutoff - i * 60, err: null,
  }));
  history.push({ signature: 'previous-ptr', slot: PTR_START_SLOT - 1, blockTime: cutoff - 61 * 60, err: null });
  const addresses = [scanner, offlineScanner];
  const requested = [];
  const rpc = {
    async call(method, [account, params]) {
      if (method === 'getProgramAccounts') return [signal, offlineSignal].map((pubkey, i) => ({
        pubkey, account: { data: [Buffer.alloc(32, i + 8).toString('base64'), 'base64'] },
      }));
      assert.equal(method, 'getSignaturesForAddress');
      if (account === offlineSignal) throw Error('A different scanner is unavailable');
      assert.equal(account, signal);
      requested.push(params);
      const start = params.before ? history.findIndex(row => row.signature === params.before) + 1 : 0;
      return history.slice(start, start + params.limit);
    },
    async transactions(signatures) { return signatures; },
  };
  const makeSync = () => createScanningSync(store, {
    rpc, commitment: 'finalized', startSlot: PTR_START_SLOT, batchSize: 10,
    async discoverFleets() { return addresses.map((address, i) => ({ address, label: 'SF-0' + (i + 1) })); },
    async decodeEvidence(row) {
      return { ...row, decoded: { execution: 'Success', events: [{
        action: 'DetectSignal', fleetAddress: scanner, accounts: { scanSignal: signal }, instructionIndex: 0,
      }] } };
    },
  });
  const first = await makeSync()(profile);
  const pageSize = requested[0].limit;
  assert.equal(first.failures, 1);
  assert.equal(store.scanHistory(profile).length, pageSize);
  assert.equal(first.states.get(signal).olderBefore, history[pageSize - 1].signature);
  assert.equal(store.fleets(profile).find(row => row.address === scanner).label, 'SF-01');

  history.unshift({ signature: 'new-scan', slot: PTR_START_SLOT + 101, blockTime: cutoff, err: null });
  const second = await makeSync()(profile, { force: true });
  assert.equal(second.failures, 1);
  assert.equal(second.states.get(signal).head, 'new-scan');
  assert.equal(second.states.get(signal).olderBefore, null);
  assert.equal(second.states.get(signal).launchHistory, true);
  assert.equal(store.scanHistory(profile).length, history.length - 1);
  assert.deepEqual(store.history(profile), []);
  assert.equal(store.checkedAt(profile), archiveTime);
  assert.equal(store.fleets(profile).find(row => row.address === fleet).cursor, 'unreachable-cursor');

  const newScan = { signature: 'newest-scan', slot: PTR_START_SLOT + 102, blockTime: cutoff, err: null };
  const fullHistory = [...history];
  history.splice(0, history.length, newScan, fullHistory.at(-1));
  const truncated = await makeSync()(profile, { force: true });
  assert.equal(truncated.failures, 2);
  assert.equal(truncated.states.get(signal).head, 'new-scan');
  assert.equal(store.scanHistory(profile).length, fullHistory.length - 1);
  history.splice(0, history.length, newScan, ...fullHistory);
  const recovered = await makeSync()(profile, { force: true });
  assert.equal(recovered.failures, 1);
  assert.equal(recovered.states.get(signal).head, 'newest-scan');
  assert.equal(store.scanHistory(profile).length, fullHistory.length);
});

test('WebSocket saves the region, rarity and both XP amounts for matching finalized scan receipts', async t => {
  const { attachScanXp, createScanReceiptReader, createScanReceiptWatcher, scanReceiptWitness } = await import('../electron/c4-scanning-receipts.mjs');
  const { ZINK_PTR_GAME_ADDRESS } = await import('@aephia/atlas-kit/client');
  const store = new PtrStore(':memory:');
  const socket = new EventTarget();
  const subscriptions = [];
  socket.send = data => { subscriptions.push(JSON.parse(data)); };
  socket.close = () => {};
  const watcher = createScanReceiptWatcher(store, 'wss://example.test', { connect: () => socket });
  t.after(() => { watcher.dispose(); store.close(); });
  const signal = key(8);
  const event = data => socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }));
  watcher.watch(profile);
  socket.dispatchEvent(new Event('open'));
  assert.equal(subscriptions.length, 2);
  assert.ok(subscriptions.every(sub => sub.method === 'programSubscribe' && sub.params[1].commitment === 'finalized'));
  event({ id: 1, result: 41 });
  event({ id: 2, result: 42 });
  assert.equal(watcher.status(), 'watching');
  const empty = sage.getScanSignalDecoder().decode(Buffer.alloc(544));
  const account = (status, sequence, rewardXp, xpAwarded) => ({
    owner: sageProgram,
    data: [Buffer.from(sage.getScanSignalEncoder().encode({
      ...empty, gameId: ZINK_PTR_GAME_ADDRESS, ownerProfile: profile, fleet, status, sequence,
      commitSlot: BigInt(PTR_START_SLOT + 12), cargoId: 7, acceptedQuantity: 42n,
      rewardXp, xpAwarded, rarity: sage.ScanRarity.Legendary, scanPatternId: 0, regionId: 1,
    })).toString('base64'), 'base64'],
  });
  const publish = (subscription, account) => event({
    method: 'programNotification', params: { subscription, result: {
      context: { slot: PTR_START_SLOT + 17 }, value: { pubkey: signal, account },
    } },
  });
  const receipt = { signal, sequence: '25', attemptSlot: PTR_START_SLOT + 12 };
  store.saveScanReceiptObservation(profile, scanReceiptWitness(signal, receipt), { fleet, cargoId: 7, quantity: '42', slot: PTR_START_SLOT + 17 });
  publish(41, account(4, 25n, 20879808810n, 20n));
  publish(41, account(4, 25n, 20879808810n, 20n));
  publish(42, account(3, 26n, 7232977941n, 0n));
  assert.equal(watcher.revision(profile), 2);
  assert.equal(store.scanReceiptObservations(profile).size, 2);
  const recovery = { id: 'real', kind: 'recovery', slot: PTR_START_SLOT + 17, fleetAddress: fleet, receipt, receiptCleared: true };
  store.saveScanReceipts(profile, new Map([[recovery.id, { cargoId: 7, quantity: '42' }]]));
  const wrong = { ...recovery, id: 'wrong', receipt: { ...receipt, attemptSlot: PTR_START_SLOT + 13 } };
  const tooLate = { ...recovery, id: 'later', slot: recovery.slot + 1 };
  let rereads = 0;
  const read = createScanReceiptReader(store, { async call() { rereads += 1; } });
  assert.deepEqual([...await read(profile, [recovery, wrong, tooLate])], [['real', {
    cargoId: 7, quantity: '42', rarity: 'Legendary', patternId: 0, regionId: 1,
  }]]);
  assert.deepEqual(store.scanReceipts(profile).get(recovery.id), {
    cargoId: 7, quantity: '42', regionId: 1, patternId: 0, rarity: 'Legendary',
  });
  const awards = attachScanXp([
    { ...recovery, status: 'recovered' },
    { ...tooLate, status: 'recovered' },
    { ...recovery, status: 'no-contact', receipt: { ...receipt, sequence: '26' } },
    { ...recovery, status: 'no-contact' },
  ], store.scanReceiptObservations(profile));
  assert.deepEqual(awards.map(({ xpRequestedNano, xpAwarded }) => [xpRequestedNano, xpAwarded]), [
    ['20879808810', '20'], [null, null], ['7232977941', '0'], [null, null],
  ]);
  assert.deepEqual(awards.map(({ patternId }) => patternId), [0, undefined, 0, undefined]);
  assert.equal(rereads, 0);
  assert.equal(store.scanReceiptObservations(key(12)).size, 0);
});
