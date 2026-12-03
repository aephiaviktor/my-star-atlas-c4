const assert = require('node:assert/strict');
const { test } = require('node:test');
const { projectFleetActivity } = require('../electron/c4-fleet-activity');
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
    ['Scanning', 'OpenScanSignal'], ['Mining', 'StartMiningAsteroid'],
    ['Maintenance', 'ExitClaimStakesFleetTransfer'], ['Combat', 'AttackFleet'],
  ]);
  assert.deepEqual(result.scans.map(event => event.kind), ['attempt', 'recovery']);
  assert.equal(result.roles.get('fleet').signature, 'tx-11');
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
