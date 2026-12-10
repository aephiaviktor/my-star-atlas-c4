import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveCraftingUnits } from '../electron/c4-crafting-output.mjs';
import production from '../electron/c4-production-report.js';
import scanning from '../electron/c4-scanning-report.js';
import charts from '../electron/c4-report-charts.js';
import { createStarbaseInventory, inventoryReport } from '../electron/c4-starbase-inventory.js';
import { DatabaseSync } from 'node:sqlite';

const { productionReport, consumptionReport, summarizeProduction, assetOptions, sources, feeAsset } = production;
const { claimStakeRateReport, summarizeClaimStakeRates, claimStakeUnitsPerHour } = production;

test('historical chart groups sum daily quantities and use every selected UTC date', () => {
  const rows = [
    { date: '2026-12-01', entity: 'fleet:MF-03', quantity: '55' },
    { date: '2026-12-01', entity: 'fleet:MF-03', quantity: '45' },
    { date: '2026-12-04', entity: 'fleet:MF-03', quantity: '600' },
    { date: '2026-12-07', entity: 'stake:one', quantity: '300', partial: true },
    { date: '2026-12-02', entity: 'stake:one', quantity: null },
  ];
  const dates = charts.datesInPeriod({ start: Date.parse('2026-12-01T04:30:00Z'), end: Date.parse('2026-12-07T06:00:00Z') });
  const groups = charts.groupRows(rows, 'entity', new Map([['stake:one', 'Pranum Claim Stake']]), 'Unknown source');
  assert.equal(dates.length, 7);
  assert.deepEqual(groups.map(group => Number(group.total) / dates.length), [100, 300 / 7]);
  assert.deepEqual([...groups[0].days.values()], [100n, 600n]);
  assert.equal(groups[1].label, 'Pranum Claim Stake');
  assert.equal(groups[1].partial, true);
  assert.deepEqual([...groups[1].missing], ['2026-12-02']);
  assert.equal(groups[1].days.has('2026-12-02'), false);
});

const starbase = (id, food) => ({
  id, label: id.toUpperCase(), items: food === 0 ? [] : [{ id: 1, label: 'Food', quantity: String(food) }],
});

test('Inventory periods preserve complete snapshots, true zeros, and missing days', () => {
  const history = [
    { checkedAt: '2026-11-24T11:00:00Z', starbases: [starbase('a', 5), starbase('b', 8)] },
    { checkedAt: '2026-12-05T11:00:00Z', starbases: [starbase('a', 10), starbase('b', 3)] },
    { checkedAt: '2026-12-07T11:00:00Z', starbases: [starbase('a', 0), starbase('b', 4)] },
  ];
  const selection = { faction: 'USTUR', checkedAt: '2026-12-07T12:00:00Z', period: '7' };
  const aggregate = inventoryReport(history, selection);
  const foodDays = report => report.assets.find(asset => asset.label === 'Food').days;
  assert.equal(foodDays(aggregate).length, 7);
  assert.deepEqual(foodDays(aggregate).slice(-3).map(day => day.value), [13, null, 4]);
  assert.deepEqual(aggregate.assets.find(asset => asset.label === 'Ammunition').days.slice(-3).map(day => day.value), [0, null, 0]);
  const single = inventoryReport(history, { ...selection, starbase: 'a', period: 'launch' });
  assert.equal(foodDays(single).find(day => day.isoDate === '2026-11-24').value, 5);
  assert.deepEqual(foodDays(single).slice(-3).map(day => day.value), [10, null, 0]);
});

test('Inventory refreshes share a snapshot and saved history is scoped to the profile', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const firstReader = createStarbaseInventory(db);
  let captures = 0;
  const load = async () => { captures += 1; return [starbase('a', 5)]; };
  const selection = { faction: 'USTUR', period: '7' };
  const [first, concurrent] = await Promise.all([
    firstReader.read('profile-a', load, selection),
    firstReader.read('profile-a', load, { ...selection, capture: false }),
  ]);
  assert.deepEqual(first, concurrent);
  const reopened = createStarbaseInventory(db);
  assert.deepEqual(await reopened.read('profile-a', load, { ...selection, capture: false }), first);
  const absent = await reopened.read('profile-b', load, { ...selection, capture: false });
  assert.deepEqual(absent.starbases, []);
  const offline = await reopened.read('profile-a', async () => { throw Error('offline'); }, { ...selection, force: true });
  assert.deepEqual(offline.assets, first.assets);
  assert.match(offline.warning, /saved inventory/);
  assert.equal(captures, 1);
});

test('Inventory captures a new UTC day without a view and keeps downtime gaps blank', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-08T23:59:30Z') });
  const inventory = createStarbaseInventory(db);
  const capture = { maxAgeMs: 60 * 60_000 };
  let captures = 0;
  const load = async () => [starbase('a', ++captures * 10)];
  await inventory.capture('profile', load, capture);
  await inventory.capture('profile', load, capture);
  assert.equal(captures, 1);

  t.mock.timers.setTime(Date.parse('2026-12-09T00:00:00Z'));
  await assert.rejects(inventory.capture('profile', async () => { throw Error('offline'); }, capture), /offline/);
  t.mock.timers.tick(5 * 60_000);
  await inventory.capture('profile', load, capture);
  assert.equal(captures, 2);

  t.mock.timers.setTime(Date.parse('2026-12-11T00:00:00Z'));
  await inventory.capture('profile', load, capture);
  const report = await inventory.read('profile', load, { faction: 'USTUR', period: '7', capture: false });
  const days = report.assets.find(asset => asset.label === 'Food').days.slice(-4);
  assert.deepEqual(days.map(({ value }) => value), [10, 20, null, 30]);
  assert.equal(captures, 3);
});

test('daily Production combines matching cargo IDs and retains each source and proven location', () => {
  const baselines = resolveCraftingUnits([{
    id: 'job', time: '2026-12-06T00:01:00Z', source: 'hab', system: 'css', recipe: 'recipe', batches: '2',
  }], new Map([['recipe', {
    name: 'Recipe', outputs: [
      { id: 311, name: 'Iron Ore', quantityRaw: 3n },
      { id: 312, name: 'Copper Ore', quantityRaw: 1n },
    ],
  }]]), { includeItems: true });
  const miningGeography = {
    regions: [{ id: '1', label: '1 - Eternity' }],
    systems: [{ id: 'css', label: 'Central System', region: '1' }],
    planets: [{ id: 'asteroid', label: 'Asteroid', system: 'css' }],
  };
  const entry = {
    time: '2026-12-05T23:59:59Z', resource: '311', resourceName: 'Iron Ore', quantity: '9007199254740993',
    fleetName: 'MF-01', system: 'css', planet: 'asteroid',
  };
  const report = productionReport({
    regionLabels: new Map([['10', '10 - Arcoval']]),
    scanning: {
      dailyLoot: [{ isoDate: '2026-12-06', cargoId: 311, quantity: '3', regionId: 10, fleetName: 'SF-01' }],
      loot: [{ cargoId: 311, label: 'Iron Ore' }],
    },
    mining: {
      geography: miningGeography,
      entries: [entry],
      claimStakes: { stakes: [{ key: 'stake', name: 'Stake', systemId: 'css', planetId: 'planet', planet: 'Planet' }] },
      claimStakeDeliveries: [
        { ...entry, claimStake: 'stake', quantity: '10', netQuantity: '7' },
      ],
    },
    crafting: { baselines },
    stakeProduction: {
      resources: { 311: 'Iron Ore' },
      geography: { planets: [{ id: 'sila', label: 'Sila' }] },
      rows: [
        { time: entry.time, cargoId: '311', quantity: '4', source: 'extraction', system: 'css', planet: 'planet', stake: 'stake' },
        { time: '2026-12-06T04:30:00Z', cargoId: '2', quantity: '48', source: 'processing', system: 'css', planet: 'sila',
          stake: 'historic-stake', recipe: 'claim-stake-fuel', recipeName: 'Fuel' },
      ],
    },
  });
  const { items, activeDays, total } = summarizeProduction(report.rows);
  assert.equal(activeDays, 2);
  assert.equal(total, 9007199254741056n);
  assert.deepEqual(items.map(item => [item.name, item.total]), [
    ['Iron Ore', 9007199254741006n], ['Fuel', 48n], ['Copper Ore', 2n],
  ]);
  assert.deepEqual([...items[0].days], [['2026-12-06', 9n], ['2026-12-05', 9007199254740997n]]);
  assert.deepEqual([...items[0].sources], [['scanning', 3n], ['mining', 9007199254740993n], ['hab', 6n], ['extraction', 4n]]);
  assert.deepEqual(report.rows.map(row => [row.source, row.region, row.system, row.planet, row.recipe, row.entity]), [
    ['scanning', '10', null, null, null, 'fleet:SF-01'],
    ['mining', '1', 'css', 'asteroid', null, 'fleet:MF-01'],
    ['hab', '1', 'css', null, 'recipe', null],
    ['hab', '1', 'css', null, 'recipe', null],
    ['extraction', '1', 'css', 'planet', null, 'stake:stake'],
    ['processing', '1', 'css', 'sila', 'claim-stake-fuel', 'stake:historic-stake'],
  ]);
  assert.equal(report.labels.region['10'], '10 - Arcoval');
  assert.equal(report.labels.planet.planet, 'Planet');
  assert.equal(report.labels.planet.sila, 'Sila');
  assert.deepEqual(sources.map(source => source.label),
    ['Scanning', 'Mining', 'Claim Stake Extraction', 'Starbase Crafting', 'Crafting Habs', 'Claim Stake Processing']);
});

test('one unavailable source does not erase output from the others', () => {
  const report = productionReport({
    scanning: { error: 'Unavailable' },
    mining: { error: 'Unavailable' },
    crafting: { baselines: [{
      time: '2026-12-06T00:00:00Z', source: 'starbase', system: 'unknown',
      items: [{ cargoId: 312, name: 'Copper Ore', quantity: '5' }],
    }] },
  });
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].quantity, '5');
  assert.equal(report.rows[0].region, null);
});

test('Food and Fuel each offer one output filter across crafting and processing', () => {
  const time = '2026-12-07T04:30:00Z';
  const report = productionReport({
    crafting: { baselines: [
      { time, source: 'starbase', recipe: 'starbase-food', items: [{ cargoId: 1, name: 'Food', quantity: '70' }] },
      { time, source: 'hab', recipe: 'hab-fuel', items: [{ cargoId: 2, name: 'Fuel', quantity: '90' }] },
    ] },
    stakeProduction: { rows: [
      { time, source: 'processing', recipe: 'claim-stake-food', recipeName: 'Food', cargoId: '1', quantity: '9' },
      { time, source: 'processing', recipe: 'claim-stake-fuel', recipeName: 'Fuel', cargoId: '2', quantity: '10' },
    ] },
  });
  assert.deepEqual(assetOptions(report.rows), [{ id: '1', label: 'Food' }, { id: '2', label: 'Fuel' }]);
  const { items, total } = summarizeProduction(report.rows.filter(row => row.cargoId === '2'));
  assert.equal(total, 100n);
  assert.deepEqual([...items[0].sources], [['hab', 90n], ['processing', 10n]]);
});

test('Consumption combines net Claim Stake usage, mining Food returns and scanning fees by source', () => {
  const time = '2026-12-07T04:30:00Z';
  const scanEvents = [
    { time, kind: 'fee', fleetAddress: 'scanner-a', lifetimeId: 'one', label: 'Scanner A', quantity: '300' },
    { time, kind: 'fee', fleetAddress: 'scanner-a', lifetimeId: 'one', label: 'Scanner A', quantity: '200' },
    { time, kind: 'fee', fleetAddress: 'scanner-b', lifetimeId: 'one', label: 'Scanner B', quantity: '200' },
  ];
  const scanReport = scanning.scanningReport({ scans: scanEvents }, '', Date.parse(time), 'launch');
  const load = { time, resource: '1', resourceName: 'Food', quantity: '90', system: 'css', planet: 'asteroid', fleetName: 'Miner A' };
  const report = consumptionReport({
    scanning: scanReport,
    mining: { entries: [load, { ...load, quantity: '-10' }] },
    stakeConsumption: {
      resources: { 2: 'Fuel', 306: 'Biomass' },
      geography: { systems: [{ id: 'css', label: 'Central System', region: '1' }], planets: [{ id: 'imos', label: 'Imos' }] },
      rows: [
        { time, cargoId: '2', quantity: '3', source: 'stake-operations', system: 'css', planet: 'imos', stake: 'stake' },
        { time, cargoId: '306', quantity: '92', source: 'processing', system: 'css', planet: 'imos', stake: 'stake' },
      ],
    },
  });
  assert.deepEqual(report.rows.map(row => [row.cargoId, row.source, row.quantity, row.system, row.entity]), [
    ['1', 'mining', '80', 'css', 'fleet:Miner A'],
    ['2', 'claim-stakes', '3', 'css', 'stake:stake'],
    ['306', 'claim-stakes', '92', 'css', 'stake:stake'],
    [feeAsset, 'scanning', '500', null, 'fleet:Scanner A'],
    [feeAsset, 'scanning', '200', null, 'fleet:Scanner B'],
  ]);
  assert.equal(report.rows.find(row => row.cargoId === '306').region, '1');
  assert.equal(report.labels.planet.imos, 'Imos');
  const { items, total } = summarizeProduction(report.rows.filter(row => row.cargoId !== feeAsset));
  assert.equal(total, 175n);
  assert.deepEqual([...items.find(item => item.name === 'Food').sources], [['mining', 80n]]);
});

test('Claim Stake costs allocate verified Fuel per stake and UTC day without duplicating consumption', () => {
  const day = '2026-12-07T04:30:00Z';
  const nextDay = '2026-12-08T00:01:00Z';
  const fuel = (stake, quantity, time = day) => ({ stake, quantity, time, cargoId: '2', source: 'stake-operations' });
  const output = (stake, source, quantity, time = day) => ({ stake, source, quantity, time });
  const report = consumptionReport({ stakeConsumption: {
    rows: [
      fuel('mixed', '2000'),
      fuel('mixed', '1000', '2026-12-07T23:59:00Z'),
      { stake: 'mixed', time: day, cargoId: '306', quantity: '17', source: 'processing' },
      { stake: 'mixed', time: day, cargoId: '20', quantity: '13', source: 'stake-operations' },
      fuel('mixed', '6', nextDay),
      fuel('extraction-only', '3'),
      fuel('processing-only', '9007199254740993'),
      fuel('rounded', '1'),
      fuel('no-output', '5'),
    ],
    productionRows: [
      output('mixed', 'extraction', '2000000'),
      output('mixed', 'processing', '1000000'),
      output('extraction-only', 'extraction', '1'),
      output('processing-only', 'processing', '9999'),
      output('rounded', 'extraction', '1'),
      output('rounded', 'processing', '2'),
      output('no-output', 'processing', '0'),
    ],
  } });
  assert.deepEqual(new Set(report.rows.map(row => row.source)), new Set(['claim-stakes']));
  assert.equal(report.rows.find(row => row.entity === 'stake:mixed' && row.cargoId === '2').quantity, '3000');
  assert.deepEqual(report.claimStakeCosts.map(cost =>
    [cost.stake, cost.cargoId, cost.attribution, cost.extraction, cost.processing, cost.unallocated]), [
    ['mixed', '2', 'shared-fuel', '2000', '1000', '0'],
    ['mixed', '306', 'processor-input', '0', '17', '0'],
    ['mixed', '20', 'unattributed', '0', '0', '13'],
    ['mixed', '2', 'shared-fuel', '0', '0', '6'],
    ['extraction-only', '2', 'shared-fuel', '3', '0', '0'],
    ['processing-only', '2', 'shared-fuel', '0', '9007199254740993', '0'],
    ['rounded', '2', 'shared-fuel', '0', '1', '0'],
    ['no-output', '2', 'shared-fuel', '0', '0', '5'],
  ]);
  assert.deepEqual(report.claimStakeCosts.slice(0, 4).map(cost => cost.basis),
    ['fuel-allocated-by-output', 'direct-processor-input', 'unallocated', 'unallocated']);
  const recorded = summarizeProduction(report.rows).total;
  assert.equal(recorded, report.claimStakeCosts.reduce((sum, cost) =>
    sum + BigInt(cost.extraction) + BigInt(cost.processing) + BigInt(cost.unallocated), 0n));
  assert.equal(production.consumptionSources.some(source => ['extraction', 'processing', 'stake-operations'].includes(source.id)), false);
  assert.equal(sources.filter(source => ['extraction', 'processing'].includes(source.id)).length, 2);
});

test('Claim Stake hourly production and consumption preserve both sides of the same resource', () => {
  const fuel = { cargoId: '2', name: 'Fuel', production: '4096', extraction: '0', consumption: '512', fuelDraw: '256' };
  const hydrogen = { cargoId: '38', name: 'Hydrogen', production: '0', extraction: '2048', consumption: '1024', fuelDraw: '0' };
  const stake = {
    key: 'first', name: 'Stake', status: 'Active', region: '1', regionLabel: '1 - Eternity',
    systemId: 'css', system: 'Eternity', planetId: 'sila', planet: 'Sila',
    grossRates: { matchesStoredRates: true, resources: [fuel, hydrogen] },
  };
  const snapshot = {
    checkedAt: '2026-12-08T07:00:00Z',
    stakes: [
      stake,
      { ...stake, key: 'second', grossRates: {
        matchesStoredRates: false, resources: [{ ...fuel, production: '0', consumption: '0' }],
      } },
      { ...stake, key: 'missing', grossRates: { error: 'Planet unavailable' } },
      { ...stake, key: 'building', status: 'Under construction' },
    ],
  };
  const output = claimStakeRateReport(snapshot, false);
  const input = claimStakeRateReport(snapshot, true);
  const hourlyRows = report => summarizeClaimStakeRates(report.rows).map(row =>
    [row.name, ...[row.buildingRate, row.planetRate, row.total].map(claimStakeUnitsPerHour)]);
  assert.deepEqual(hourlyRows(output), [['Fuel', 14400, 0, 14400], ['Hydrogen', 0, 7200, 7200]]);
  assert.deepEqual(hourlyRows(input), [['Fuel', 1800, 1800, 3600], ['Hydrogen', 3600, 0, 3600]]);
  assert.deepEqual(input.rows.map(row => [row.cargoId, row.entity]), [
    ['2', 'stake:first'], ['38', 'stake:first'], ['2', 'stake:second'],
  ]);
  assert.deepEqual(output.labels, { region: { 1: '1 - Eternity' }, system: { css: 'Eternity' }, planet: { sila: 'Sila' } });
  assert.equal(output.activeStakes, 3);
  assert.equal(output.mismatches, 1);
  assert.deepEqual(output.failures, ['Planet unavailable']);
  assert.equal(output.checkedAt, snapshot.checkedAt);
});

test('Mining Fuel uses exit charges in place of supply transfers, alongside Cargo and Upgrading', () => {
  const time = '2026-12-07T04:30:00Z';
  const report = consumptionReport({
    mining: { entries: [
      { time, resource: '2', resourceName: 'Fuel', quantity: '100' },
      { time, resource: '2', resourceName: 'Fuel', quantity: '-50' },
    ] },
    activityConsumption: {
      resources: { 2: 'Fuel', 300: 'Framework' },
      geography: { systems: [{ id: 'css', label: 'Central System', region: '1' }] },
      rows: [
        { time: '2026-12-08T00:01:00Z', cargoId: '2', source: 'mining', quantity: '12', fleet: 'MF-01', system: 'css', planet: 'asteroid' },
        { time, cargoId: '2', source: 'cargo', quantity: '52', fleet: 'CF-01', system: 'css' },
        { time, cargoId: '300', source: 'upgrading', quantity: '72', system: 'css' },
      ],
    },
  });
  assert.deepEqual(assetOptions(report.rows), [{ id: '2', label: 'Fuel' }, { id: '300', label: 'Framework' }]);
  assert.deepEqual(report.rows.map(row => [row.date, row.source, row.region, row.system, row.planet, row.entity]), [
    ['2026-12-08', 'mining', '1', 'css', 'asteroid', 'fleet:MF-01'],
    ['2026-12-07', 'cargo', '1', 'css', null, 'fleet:CF-01'],
    ['2026-12-07', 'upgrading', '1', 'css', null, null],
  ]);
  const { items, total } = summarizeProduction(report.rows);
  assert.equal(total, 136n);
  assert.deepEqual([...items.find(item => item.name === 'Fuel').sources], [['mining', 12n], ['cargo', 52n]]);
});
