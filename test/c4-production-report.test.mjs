import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveCraftingUnits } from '../electron/c4-crafting-output.mjs';
import production from '../electron/c4-production-report.js';

const { productionReport, summarizeProduction } = production;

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
        { ...entry, claimStake: 'stake', quantity: '10', netQuantity: '4' },
        { ...entry, claimStake: 'stake', quantity: '9', netQuantity: '0' },
      ],
    },
    crafting: { baselines },
  });
  const { items, activeDays, total } = summarizeProduction(report.rows);
  assert.equal(activeDays, 2);
  assert.equal(total, 9007199254741008n);
  assert.deepEqual(items.map(item => [item.name, item.total]), [
    ['Iron Ore', 9007199254741006n], ['Copper Ore', 2n],
  ]);
  assert.deepEqual([...items[0].days], [['2026-12-06', 9n], ['2026-12-05', 9007199254740997n]]);
  assert.deepEqual([...items[0].sources], [['scanning', 3n], ['mining', 9007199254740993n], ['extraction', 4n], ['hab', 6n]]);
  assert.deepEqual(report.rows.map(row => [row.source, row.region, row.system, row.planet, row.recipe, row.entity]), [
    ['scanning', '10', null, null, null, 'fleet:SF-01'],
    ['mining', '1', 'css', 'asteroid', null, 'fleet:MF-01'],
    ['extraction', '1', 'css', 'planet', null, 'stake:stake'],
    ['hab', '1', 'css', null, 'recipe', null],
    ['hab', '1', 'css', null, 'recipe', null],
  ]);
  assert.equal(report.labels.region['10'], '10 - Arcoval');
  assert.equal(report.labels.planet.planet, 'Planet');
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
