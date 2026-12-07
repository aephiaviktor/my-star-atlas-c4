const assert = require('node:assert/strict');
const { test } = require('node:test');
const { accountMining } = require('../electron/c4-mining-accounting');
const { accountClaimStakeDeliveries } = require('../electron/c4-claim-stake-deliveries');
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

test('Claim Stake charts total recorded extraction and leave unmeasured days blank', () => {
  const geography = {
    regions: [{ id: '1' }],
    systems: [{ id: 'system', region: '1' }],
    planets: [{ id: 'planet', system: 'system' }],
  };
  const fields = { resource: '326', resourceName: 'Hydrogen', system: 'system', planet: 'planet' };
  const entries = [
    { ...fields, time: '2026-12-05T05:30:00Z', quantity: '9007199254740993' },
    { ...fields, time: '2026-12-07T08:01:54Z', quantity: '1221' },
  ];
  const period = miningPeriod('2026-12-07T17:00:00Z', '7');
  const [hydrogen] = dailyMiningMaterials(entries, geography, {}, period, { partialCoverage: true });
  assert.equal(hydrogen.total, '9007199254742214');
  assert.deepEqual(hydrogen.days.slice(-3), [
    { label: '2026-12-05 UTC', value: '9007199254740993', incomplete: true },
    { label: '2026-12-06 UTC', value: null, incomplete: true },
    { label: '2026-12-07 UTC', value: '1221', incomplete: true },
  ]);
});

test('Claim Stake deliveries require unload evidence and exclude other possible cargo sources', async () => {
  const pickupAt = '2026-12-05T23:59:30Z';
  const unloadedAt = '2026-12-06T00:01:00Z';
  const events = [];
  function record(action, { stake, parameters, execution = 'Success', time = pickupAt, instance = 'creation' } = {}) {
    events.push({ signature: 'tx-' + events.length, execution, time, events: [{
      action, instructionIndex: 0, creationSignature: instance, fleetAddress: 'fleet',
      label: 'Cargo', accounts: { claimStakeInstance: stake }, parameters,
    }] });
  }
  const start = (stake, toLoad) => record('StartClaimStakesFleetTransfer', { stake, parameters: { toLoad } });
  const exit = stake => record('ExitClaimStakesFleetTransfer', { stake });
  const transfer = (toLoad, toUnload, time) => record('TransferCargoToFleet', {
    time, parameters: { cargoHold: { __option: 'Some', value: { toLoad, toUnload } } },
  });
  record('CreateFleet');
  transfer([['311', '25']], []);
  start('a', [['311', '100'], ['352', '20'], ['327', '12']]);
  record('ExitClaimStakesFleetTransfer', { stake: 'a', execution: 'Failed' });
  exit('a');
  exit('a'); // A later exit must not count the same queue again.
  start('b', [['352', '20'], ['326', '10']]);
  record('RecoverClaimStakesFleetTransfer', { stake: 'b' });
  start('b', [['352', '20']]);
  exit('b');
  start('a', [['330', '50']]);
  exit('a'); // A successful exit without an observed unload is not a delivery.
  transfer([], [['311', '100'], ['352', '15'], ['327', '12']], unloadedAt);
  events.push(events.at(-1)); // A replayed observation cannot count twice.
  transfer([], [['311', '25']], unloadedAt);
  record('DisbandFleet');
  record('CreateFleet', { instance: 'recreated' });
  transfer([], [['330', '50']], unloadedAt);
  const deliveries = accountClaimStakeDeliveries(events);
  assert.deepEqual(deliveries.map(({ claimStake, resource, quantity, time }) =>
    [claimStake, resource, quantity, time]), [
    ['a', '311', '75', unloadedAt],
    ['a', '327', '12', unloadedAt],
  ]);
  const claimStakes = { ok: true, stakes: [{ key: 'a', systemId: 'system', planetId: 'planet' }] };
  const report = await miningReport({ transactions: events, checkedAt: unloadedAt },
    'production', {
      load: async () => ({ resources: {}, geography: { regions: [], systems: [], planets: [] } }),
      loadResources: async () => ({ 311: 'Iron Ore', 327: 'Coal' }),
    }, { now: Date.parse(unloadedAt), claimStakes });
  assert.deepEqual(report.entries, []);
  assert.deepEqual(report.claimStakeDeliveries.map(({ resourceName, system, planet }) =>
    [resourceName, system, planet]), [['Iron Ore', 'system', 'planet'], ['Coal', 'system', 'planet']]);
});

test('Production excludes possible Claim Stake returns and mining unloads with mixed cargo', () => {
  const accounts = { starSystem: 'system', asteroid: 'asteroid', claimStakeInstance: 'stake' };
  const time = '2026-12-06T11:00:00Z';
  const actions = [
    ['CreateFleet'],
    ['StartClaimStakesFleetTransfer', { toUnload: [['311', '5']] }],
    ['ExitClaimStakesFleetTransfer'],
    ['StartClaimStakesFleetTransfer', { toLoad: [['311', '20']] }],
    ['ExitClaimStakesFleetTransfer'],
    ['TransferCargoToFleet', { cargoHold: { __option: 'Some', value: { toUnload: [['311', '13']] } } }],
    ['TransferCargoToFleet', { cargoHold: { __option: 'Some', value: { toUnload: [['311', '7']] } } }],
    ['StartMiningAsteroid', { resources: ['311', '312'] }],
    ['StopMiningAsteroid'],
    ['TransferCargoToFleet', { cargoHold: { __option: 'Some', value: { toUnload: [['311', '11'], ['312', '2']] } } }],
    ['RecoverSignal'],
    ['TransferCargoToFleet', { cargoHold: { __option: 'Some', value: { toUnload: [['312', '2']] } } }],
  ];
  const transactions = actions.map(([action, parameters], index) => ({
    execution: 'Success', time, signature: 'sig-' + index,
    events: [{ action, parameters, accounts, instructionIndex: 0, creationSignature: 'creation', fleetAddress: 'fleet' }],
  }));
  assert.deepEqual(accountClaimStakeDeliveries(transactions).map(row => [row.quantity, row.netQuantity]), [
    ['13', '8'], ['7', '7'],
  ]);
  assert.deepEqual(accountMining(transactions).entries.map(row => [row.resource, row.quantity]), [['312', '2']]);
});
