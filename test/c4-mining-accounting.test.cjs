const assert = require('node:assert/strict');
const { test } = require('node:test');
const { accountMining } = require('../electron/c4-mining-accounting');
const { miningReport } = require('../electron/c4-mining-report');
const { miningPeriod, dailyMiningMaterials } = require('../electron/c4-mining-charts');

test('only attributes confirmed mining unloads and separates reused fleet addresses', () => {
  const time = '2026-11-24T20:00:00.000Z';
  const first = 'first-creation';
  const second = 'second-creation';
  const accounts = { starSystem: 'system', asteroid: 'asteroid', systemAndStarbasePlayerSystem: 'system' };
  const action = (creationSignature, action, parameters = {}) => ({
    action, creationSignature, fleetAddress: 'fleet', label: 'MF-01', createdSlot: 70000000,
    parameters, accounts, instructionIndex: 0,
  });
  const transfer = (instance, toLoad, toUnload) => action(instance, 'TransferCargoToFleet', {
    cargoHold: { __option: 'Some', value: { toLoad, toUnload } },
  });
  const start = instance => action(instance, 'StartMiningAsteroid', { resources: ['311'] });
  const stop = instance => action(instance, 'StopMiningAsteroid');
  const events = [
    transfer(first, [['1', '4'], ['311', '2']], []),
    start(first), stop(first),
    transfer(first, [], [['311', '8']]),
    action(first, 'DisbandFleet'),
    transfer(second, [], [['311', '7']]),
    transfer(second, [['1', '12']], []),
    start(second),
    transfer(second, [], [['311', '6']]),
    stop(second),
    transfer(second, [], [['311', '9'], ['1', '2']]),
  ];
  const transactions = events.map((event, i) => ({ time, execution: 'Success', signature: 'sig-' + i, events: [event] }));
  transactions.splice(8, 0, { time, execution: 'Failed', signature: 'failed-stop', events: [stop(second)] });
  const result = accountMining(transactions);
  assert.deepEqual(result.entries.map(({ fleetInstance, kind, resource, quantity }) =>
    [fleetInstance, kind, resource, quantity]), [
    ['fleet:first-creation', 'consumption', '1', '4'],
    ['fleet:second-creation', 'consumption', '1', '12'],
    ['fleet:second-creation', 'production', '311', '9'],
    ['fleet:second-creation', 'consumption', '1', '-2'],
  ]);
  assert.equal(result.issues.length, 1);
});

test('mining history retains unloads since PTR launch and charts the selected UTC days', async () => {
  const checkedAt = '2027-01-03T11:00:00Z';
  const accounts = { starSystem: 'system', asteroid: 'asteroid', systemAndStarbasePlayerSystem: 'system' };
  const action = (signature, time, name, parameters) => ({
    signature, time, execution: 'Success',
    events: [{ action: name, instructionIndex: 0, creationSignature: 'creation',
      fleetAddress: 'fleet', label: 'Miner', accounts, parameters }],
  });
  const unload = (signature, time, quantity) => action(signature, time, 'TransferCargoToFleet', {
    cargoHold: { __option: 'Some', value: { toUnload: [['311', quantity]] } },
  });
  const report = await miningReport({ transactions: [
    action('start', '2026-11-21T20:41:00Z', 'StartMiningAsteroid', { resources: ['311'] }),
    action('stop', '2026-11-21T20:42:00Z', 'StopMiningAsteroid'),
    unload('pre-launch', '2026-11-21T20:42:59Z', '50'),
    unload('launch', '2026-11-21T20:43:01Z', '7'),
    unload('eight-days-ago', '2026-12-27T23:59:59Z', '3'),
    unload('this-week', '2026-12-28T00:00:00Z', '2'),
    unload('future', '2027-01-03T12:00:00Z', '9'),
  ] }, 'production', { load: async () => ({
    resources: { 311: 'Iron' },
    geography: {
      regions: [{ id: '1' }], systems: [{ id: 'system', region: '1' }],
      planets: [{ id: 'asteroid', system: 'system' }],
    },
  }) }, { now: Date.parse(checkedAt) });
  assert.deepEqual(report.entries.map(entry => entry.signature), ['launch', 'eight-days-ago', 'this-week']);
  const week = miningPeriod(report.checkedAt, '7');
  const [iron] = dailyMiningMaterials(report.entries, report.geography, {}, week);
  assert.equal(iron.total, '2');
  assert.equal(iron.days.length, 7);
  assert.deepEqual(iron.days[0], { label: '2026-12-28 UTC', value: '2' });
  const [all] = dailyMiningMaterials(report.entries, report.geography, {}, miningPeriod(report.checkedAt, 'launch'));
  assert.equal(all.total, '12');
  assert.deepEqual(all.days[0], { label: '2026-11-21 UTC', value: '7' });
});
