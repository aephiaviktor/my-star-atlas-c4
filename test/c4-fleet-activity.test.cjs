const assert = require('node:assert/strict');
const { test } = require('node:test');
const { projectFleetActivity, currentFleetRole } = require('../electron/c4-fleet-activity');
const { scanningReport } = require('../electron/c4-scanning-report');

const time = '2026-12-03T17:00:00.000Z';

function activity(action, fields = {}) {
  return {
    action, fleetAddress: 'fleet', creationSignature: 'first', label: 'SF-01',
    createdSlot: 100, instructionIndex: 0, ...fields,
  };
}

function transactions(events) {
  return events.map((event, index) => ({
    time, execution: event.execution ?? 'Success', signature: `tx-${index}`,
    slot: 101 + index, events: [event],
  }));
}

function transfer(starbase, toLoad = [], toUnload = []) {
  return activity('TransferCargoToFleet', {
    accounts: { systemAndStarbasePlayerSystem: starbase },
    parameters: { cargoHold: { __option: 'Some', value: { toLoad, toUnload } } },
  });
}

test('only successful role evidence changes the active fleet and failed attacks do not assign Combat', () => {
  const rows = transactions([
    activity('OpenScanSignal'), activity('DetectSignal'), activity('ResolveSignal'),
    activity('AcknowledgeScanResult'), activity('RecoverSignal'), activity('WarpToCoordinate'),
    activity('AttackStarbase', { execution: 'Failed' }), activity('StartMiningAsteroid'),
    activity('IdleToDocked'), activity('StartClaimStakesFleetTransfer'),
    activity('ExitClaimStakesFleetTransfer'), activity('AttackFleet'),
  ]);
  const result = projectFleetActivity(rows);
  assert.deepEqual(result.changes.map(event => [event.role, event.action]), [
    ['Scanning', 'DetectSignal'], ['Mining', 'StartMiningAsteroid'],
    ['Maintenance', 'StartClaimStakesFleetTransfer'], ['Combat', 'AttackFleet'],
  ]);
  assert.deepEqual(result.scans.map(event => event.kind), ['attempt', 'recovery']);
  assert.equal(result.roles.get('fleet').signature, 'tx-11');
});

test('confirmed actions without an imported creation record remain historically separate', () => {
  const missingCreation = { creationSignature: null, createdSlot: null };
  const rows = transactions([
    activity('DetectSignal', missingCreation),
    activity('WarpToCoordinate', missingCreation),
    activity('StartMiningAsteroid', missingCreation),
    activity('DisbandFleet', missingCreation),
    activity('DetectSignal', missingCreation),
    activity('StartMiningAsteroid', missingCreation),
  ]);
  const actionRoles = [];
  const result = projectFleetActivity(rows, {
    onRoleEvidence(tx, _event, evidence) { actionRoles.push([tx.signature, evidence.role]); },
  });
  assert.deepEqual(actionRoles, [
    ['tx-0', 'Scanning'], ['tx-2', 'Mining'], ['tx-4', 'Scanning'], ['tx-5', 'Mining'],
  ]);
  assert.equal(result.roles.get('fleet').role, 'Mining');
  assert.deepEqual(result.scans.map(event => event.creationSignature), [null, null]);
  assert.notEqual(result.scans[0].lifetimeId, result.scans[1].lifetimeId);
  const report = scanningReport({ scans: result.scans, checkedAt: time }, '', Date.parse(time));
  assert.deepEqual(report.fleets.map(fleet => fleet.label), ['SF-01 · 101', 'SF-01 · 105']);
  assert.equal(report.total, 2);
});

test('current fleet state is independent of historical roles and does not override newer transactions', () => {
  const result = projectFleetActivity(transactions([activity('DetectSignal')]));
  const scanning = result.roles.get('fleet');
  const live = { activity: 'mining', observedSlot: 102, updatedAt: time };
  const current = currentFleetRole(live, scanning);
  assert.equal(current.role, 'Mining');
  assert.equal(current.source, 'fleet-state');
  assert.equal(scanning.role, 'Scanning');
  assert.strictEqual(currentFleetRole({ ...live, observedSlot: 100 }, scanning), scanning);
  assert.equal(currentFleetRole(live, null).role, 'Mining');
  assert.equal(currentFleetRole({ activity: 'claimStakeTransfer' }, null).role, 'Maintenance');
  assert.equal(currentFleetRole({ activity: 'subwarp' }, null), null);
});

test('Cargo requires a matched cross-starbase load and delivery within an activity', () => {
  const fuel = [['2', '15']];
  const rows = transactions([
    activity('StartMiningAsteroid'),
    transfer('A', fuel), transfer('A', [], [['2', '4']]),
    transfer('B', [['2', '10']]), transfer('C', [], [['2', '21']]),
    transfer('A', fuel), activity('DetectSignal'), transfer('B', [], fuel),
    transfer('A', fuel), activity('StartSubwarp'), transfer('B', [], fuel),
  ]);
  const result = projectFleetActivity(rows);
  assert.deepEqual(result.changes.map(event => [event.role, event.signature]), [
    ['Mining', 'tx-0'], ['Scanning', 'tx-6'], ['Cargo', 'tx-10'],
  ]);
});

test('recreated fleets start unclassified and scanning filters distinguish their lifetimes', () => {
  const next = { creationSignature: 'second', createdSlot: 104 };
  const rows = transactions([
    activity('DetectSignal'), activity('RecoverSignal'), activity('DisbandFleet'),
    activity('CreateFleet', next),
  ]);
  assert.equal(projectFleetActivity(rows).roles.has('fleet'), false);
  rows.push(...transactions([
    activity('Scan', next), activity('DetectSignal', { ...next, execution: 'Failed' }),
  ]));
  const { scans, roles } = projectFleetActivity(rows);
  assert.equal(roles.get('fleet').creationSignature, 'second');
  const report = scanningReport({ scans, checkedAt: time }, '["fleet","second"]', Date.parse(time));
  assert.deepEqual(report.fleets.map(({ label }) => label), ['SF-01 · 100', 'SF-01 · 104']);
  assert.equal(report.days.length, 30);
  assert.equal(report.days.at(-1).value, 1);
  assert.equal(report.total, 1);
  assert.equal(report.recoveries, 0);
  const allFleets = scanningReport({ scans, checkedAt: time }, '', Date.parse(time));
  assert.equal(allFleets.total, 2);
  assert.equal(allFleets.recoveries, 1);
});

test('scan outcomes follow the signal sequence across role changes and report receipts on recovery day', () => {
  const signal = (action, sequence, fields = {}) => activity(action, {
    accounts: { scanSignal: 'signal' }, parameters: { expectedSequence: String(sequence) }, ...fields,
  });
  const rows = transactions([
    signal('DetectSignal', 20), signal('ResolveSignal', 21), activity('StartMiningAsteroid'),
    signal('RecoverSignal', 22), signal('AcknowledgeScanResult', 23),
    signal('DetectSignal', 24), signal('ResolveSignal', 25), signal('AcknowledgeScanResult', 26),
    signal('DetectSignal', 27), signal('ResolveSignal', 28),
    signal('DetectSignal', 30), signal('ResolveSignal', 31), signal('AbandonSignal', 32),
    signal('DetectSignal', 34, { execution: 'Failed' }), signal('DetectSignal', 34),
    signal('ForfeitScanSignalEntropy', 35),
  ]);
  rows[0].time = '2026-11-25T18:00:00Z';
  rows[3].feeRaw = '5000';
  rows[13].feeRaw = '5100';
  rows[14].feeRaw = '6000';
  rows[14].events.push(activity('WarpToCoordinate'));
  const { scans } = projectFleetActivity(rows);
  const receipts = new Map([['tx-3:0:outer', { cargoId: 7, quantity: '9007199254740993' }]]);
  const report = scanningReport({ scans, checkedAt: time, receipts, resources: { 7: 'Copper' } }, '', Date.parse(time), 7);
  assert.deepEqual(scans.filter(event => event.kind === 'attempt').map(event => event.outcome), ['hit', 'miss', null, 'hit', 'miss']);
  assert.deepEqual(scans.find(event => event.kind === 'recovery').receipt, { signal: 'signal', sequence: '23', attemptSlot: 101 });
  assert.equal(scans.find(event => event.kind === 'recovery').receiptCleared, true);
  assert.deepEqual(report.loot, [{ cargoId: 7, label: 'Copper', quantity: '9007199254740993' }]);
  assert.equal(report.days.length, 7);
  assert.equal(report.total, 4);
  assert.equal(report.completed, 4);
  assert.equal(report.verifiedReceipts, 1);
  assert.equal(report.hitRate, 1 / 3);
  assert.equal(report.failures, 1);
  assert.equal(report.feeRaw, '10100');
  assert.equal(report.feeTransactions, 2);
});
