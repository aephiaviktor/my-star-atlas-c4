const assert = require('node:assert/strict');
const { test } = require('node:test');
const { projectFleetActivity, currentFleetRole, projectFleetFuel, miningTravelSite } = require('../electron/c4-fleet-activity');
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

test('Cargo consumption includes only verified travel on a matching delivery within the same lifetime', () => {
  const freight = [['2', '4000']];
  const rows = transactions([
    transfer('A', freight), activity('StartSubwarp'), transfer('B', [], freight),
    transfer('B', freight), activity('WarpToCoordinate'), activity('StartMiningAsteroid'),
    transfer('C', [], freight),
    transfer('C', freight), activity('WarpToCoordinate'), activity('DisbandFleet'),
    { ...transfer('A', [], freight), creationSignature: 'second' },
    activity('WarpToCoordinate', { creationSignature: 'second' }),
  ]);
  const burns = [1, 4, 8, 11].map(index => ({
    signature: rows[index].signature, fleet: 'fleet', time, cargoId: '2', quantity: String(index),
  }));
  assert.deepEqual(projectFleetFuel(rows, burns), [{ ...burns[0], fleet: 'SF-01', system: 'B' }]);
});

test('Travel follows recent mining activity, and a matched freight delivery takes precedence', () => {
  const start = activity('StartMiningAsteroid', { accounts: { asteroid: 'belt', starSystem: 'A' } });
  const movement = activity('StartSubwarp');
  const freight = [['2', '4000']];
  const rows = transactions([start, movement, transfer('A', freight), movement, transfer('B', [], freight)]);
  const miningSite = miningTravelSite(rows.slice(0, 1), 'fleet');
  assert.deepEqual(miningSite, { planet: 'belt', system: 'A' });
  assert.equal(miningTravelSite(rows, 'fleet'), undefined);
  for (const action of ['CreateFleet', 'DisbandFleet', 'DetectSignal', 'AttackFleet']) {
    assert.equal(miningTravelSite(transactions([start, activity(action)]), 'fleet'), undefined);
  }
  const burns = [1, 3].map(index => ({
    signature: rows[index].signature, fleet: 'fleet', fleetName: 'SF-01',
    time, source: 'cargo', cargoId: '2', quantity: String(index), miningSite,
  }));
  assert.deepEqual(projectFleetFuel(rows, burns).map(row =>
    [row.signature, row.source, row.fleet, row.planet, row.system, row.quantity]), [
    ['tx-3', 'cargo', 'SF-01', undefined, 'B', '3'],
    ['tx-1', 'mining', 'SF-01', 'belt', 'A', '1'],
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
  assert.equal(report.days[0].isoDate, '2026-11-21');
  assert.equal(report.days.at(-1).value, 1);
  assert.equal(report.total, 1);
  assert.equal(report.recoveries, 0);
  const allFleets = scanningReport({ scans, checkedAt: time }, '', Date.parse(time));
  assert.equal(allFleets.total, 2);
  assert.equal(allFleets.recoveries, 1);
  assert.deepEqual(allFleets.missingLootDates, [time.slice(0, 10)]);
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

test('scan breakdowns count attempts and positive drops and keep legacy rarity unknown', () => {
  const signal = (action, sequence, scanPatternId) => activity(action, {
    accounts: { scanSignal: 'signal' }, parameters: { expectedSequence: String(sequence), scanPatternId },
  });
  const sequence = (start, pattern) => [
    signal('DetectSignal', start, pattern), signal('ResolveSignal', start + 1),
    signal('RecoverSignal', start + 2), signal('AcknowledgeScanResult', start + 3),
  ];
  const rows = transactions([
    ...sequence(20, 1), ...sequence(24, 1), ...sequence(28, 0), ...sequence(32, 0), ...sequence(36, 0),
    signal('DetectSignal', 40, 0), signal('ResolveSignal', 41), signal('AcknowledgeScanResult', 42),
    activity('Scan'),
  ]);
  rows[0].time = rows[1].time = '2026-12-02T23:59:00Z';
  const { scans, awards } = projectFleetActivity(rows);
  assert.deepEqual(awards.map(({ status, patternId }) => [status, patternId]), [
    ['recovered', 1], ['recovered', 1], ['recovered', 0], ['recovered', 0], ['recovered', 0], ['no-contact', 0],
  ]);
  const receipts = new Map([
    ['tx-2:0:outer', { cargoId: 7, quantity: '9007199254740993', rarity: 'Rare' }],
    ['tx-6:0:outer', { cargoId: 8, quantity: '3', rarity: 'Anomalous' }],
    ['tx-10:0:outer', { cargoId: 7, quantity: '27' }],
    ['tx-14:0:outer', { cargoId: 8, quantity: '0', rarity: 'Legendary' }],
  ]);
  const xpAwards = awards.map((award, i) => ({
    ...award, xpRequestedNano: i === 0 ? '20879808810' : null, xpAwarded: i === 0 ? '20' : null,
  }));
  const report = scanningReport({
    scans, receipts, xpAwards, checkedAt: time,
    resources: { 7: 'Fuel', 8: 'Electronics' }, patternNames: { 0: 'Broad Spectrum', 1: 'Focused Array' },
  }, '["fleet","first"]', Date.parse(time), 7);
  const [all, focused, broad, unknown] = report.breakdowns;
  assert.equal(report.total, 7);
  assert.deepEqual([focused.label, focused.attempts, focused.attemptShare], ['Focused Array', 2, 2 / 7]);
  assert.deepEqual([broad.label, broad.attempts, broad.attemptShare], ['Broad Spectrum', 4, 4 / 7]);
  assert.deepEqual([unknown.label, unknown.attempts], ['Unknown pattern', 1]);
  assert.deepEqual([all.recoveries, all.verifiedReceipts], [5, 4]);
  assert.deepEqual(all.rarities.filter(r => r.count).map(r => [r.label, r.count, r.share]), [
    ['Rare', 1, 0.5], ['Anomalous', 1, 0.5], ['Unknown', 1, null],
  ]);
  assert.equal(broad.rarities.find(r => r.label === 'Legendary').count, 0);
  assert.deepEqual(focused.rows.at(-1).stacks[0], {
    rarity: 'Rare', count: 1, items: [{ label: 'Fuel', quantity: '9007199254740993' }],
  });
  assert.equal(focused.rows.at(-2).requested, null);
  assert.deepEqual([focused.rows.at(-1).requested, focused.rows.at(-1).awarded], ['20.87980881', '20']);
});

test('daily loot rolls up verified quantities without merging regions or fleet lifetimes', () => {
  const recover = (id, fields = {}) => ({
    id, kind: 'recovery', time: '2026-12-03T00:01:00Z', fleetAddress: 'fleet',
    lifetimeId: 'first', label: 'SF-01', ...fields,
  });
  const scans = [
    recover('previous-day', { time: '2026-12-02T23:59:00Z' }),
    recover('large'), recover('same-day'), recover('different-region'), recover('legacy'),
    recover('recreated', { lifetimeId: 'second' }), recover('no-quantity'), recover('no-receipt'),
  ];
  const loot = (quantity, regionId) => ({ cargoId: 7, quantity, regionId });
  const receipts = new Map([
    ['previous-day', loot('5', 1)], ['large', loot('9007199254740993', 1)], ['same-day', loot('2', 1)],
    ['different-region', loot('3', 2)], ['legacy', loot('4')], ['recreated', loot('8', 1)],
    ['no-quantity', loot('0', 1)],
  ]);
  const source = { scans, receipts, checkedAt: time };
  const report = scanningReport(source, '', Date.parse(time), 7);
  assert.deepEqual(report.dailyLoot.map(row => [row.isoDate, row.lifetimeId, row.regionId, row.cargoId, row.quantity]), [
    ['2026-12-02', 'first', 1, 7, '5'],
    ['2026-12-03', 'first', 1, 7, '9007199254740995'],
    ['2026-12-03', 'first', 2, 7, '3'],
    ['2026-12-03', 'first', null, 7, '4'],
    ['2026-12-03', 'second', 1, 7, '8'],
  ]);
  assert.equal(report.loot[0].quantity, '9007199254741015');
  const filtered = scanningReport(source, '["fleet","second"]', Date.parse(time), 7);
  assert.deepEqual(filtered.dailyLoot, [report.dailyLoot.at(-1)]);
});

test('Region and pattern filter attempts, including misses, and their matching rewards', () => {
  const signal = (action, sequence, scanPatternId, scanLootProfile) => activity(action, {
    accounts: { scanSignal: 'signal', scanLootProfile },
    parameters: { expectedSequence: String(sequence), scanPatternId },
  });
  const rows = transactions([
    signal('DetectSignal', 20, 1, 'eternity'), signal('ResolveSignal', 21), signal('RecoverSignal', 22),
    signal('DetectSignal', 24, 1, 'eternity'), signal('ResolveSignal', 25), signal('AcknowledgeScanResult', 26),
    signal('DetectSignal', 30, 0, 'eternity'), signal('ResolveSignal', 31), signal('RecoverSignal', 32),
    signal('DetectSignal', 34, 1, 'arcoval'), signal('ResolveSignal', 35), signal('AcknowledgeScanResult', 36),
    activity('Scan'),
  ]);
  const { scans, awards } = projectFleetActivity(rows);
  const source = {
    scans, checkedAt: time,
    receipts: new Map([
      ['tx-2:0:outer', { cargoId: 7, quantity: '5', rarity: 'Rare' }],
      ['tx-8:0:outer', { cargoId: 8, quantity: '24', rarity: 'Common' }],
    ]),
    xpAwards: awards.map(award => ({ ...award, xpRequestedNano: '20000000000', xpAwarded: '20' })),
    regionLabels: new Map([['1', '1 - Eternity'], ['2', '2 - Arcoval']]),
    regionByLootProfile: new Map([['eternity', 1], ['arcoval', 2]]),
    patternNames: { 0: 'Broad Spectrum', 1: 'Focused Array' },
  };
  const report = scanningReport(source, '["fleet","first"]', Date.parse(time), 7, { regionFilter: '1', patternFilter: '1' });
  assert.deepEqual(report.regions.map(({ label }) => label), ['1 - Eternity', '2 - Arcoval', 'Unknown region']);
  assert.deepEqual(report.patterns.map(({ label }) => label), [
    'Broad Spectrum', 'Focused Array', 'Enhanced Signal Pattern', 'Deep Resonance Pattern', 'Spatial Anomaly Pattern',
  ]);
  for (const patternFilter of ['3', '4']) {
    const inactive = scanningReport(source, '', Date.parse(time), 7, { patternFilter });
    assert.deepEqual([inactive.selectedPattern, inactive.total, inactive.recoveries, inactive.breakdowns[0].awarded],
      [patternFilter, 0, 0, '0']);
  }
  assert.deepEqual([report.total, report.hits, report.misses, report.hitRate, report.recoveries], [2, 1, 1, 0.5, 1]);
  assert.equal(report.days.at(-1).value, 2);
  assert.equal(report.breakdowns[0].awarded, '40');
  assert.equal(report.dailyLoot[0].regionId, 1);
  assert.deepEqual(report.lootByRarity.Rare.map(({ quantity }) => quantity), ['5']);
  assert.equal(report.lootByRarity.Common, undefined);
  assert.deepEqual([report.breakdowns[1].xpPerAttempt, report.breakdowns[1].rareDropsPer100Attempts], [20, 50]);

  const unknown = scanningReport(source, '', Date.parse(time), 'launch', { regionFilter: 'unknown' });
  assert.equal(unknown.total, 1);
  assert.equal(unknown.hitRate, null);
  assert.equal(unknown.breakdowns[0].awarded, '0');
});

test('Broad filter keeps loot and XP identified by verified pattern zero', () => {
  const fleetFields = { fleetAddress: 'fleet', lifetimeId: 'first', label: 'SF-01', time };
  const source = {
    scans: [
      { ...fleetFields, kind: 'attempt', patternId: 0 },
      { ...fleetFields, kind: 'attempt', patternId: 1 },
      { ...fleetFields, kind: 'recovery', id: 'broad' },
    ],
    receipts: new Map([['broad', { cargoId: 7, quantity: '42', patternId: 0 }]]),
    xpAwards: [{ ...fleetFields, patternId: 0, xpRequestedNano: '20000000000', xpAwarded: '20' }],
  };
  const report = scanningReport(source, '', Date.parse(time), 7, { patternFilter: '0' });
  assert.deepEqual([report.selectedPattern, report.total, report.recoveries, report.breakdowns[0].awarded], ['0', 1, 1, '20']);
  assert.equal(report.breakdowns[0].rows.at(-1).stacks[0].count, 1);
  assert.equal(report.loot[0].quantity, '42');
});

test('Pattern comparison assigns verified rewards only to attempts inside the selected period', () => {
  const scan = (kind, attemptId, fields = {}) => ({
    kind, attemptId, patternId: 1, fleetAddress: 'fleet', lifetimeId: 'first', label: 'SF-01', time, ...fields,
  });
  const before = scan('attempt', 'yesterday', { time: '2026-12-02T23:59:59Z' });
  const current = scan('attempt', 'today');
  const recovery = scan('recovery', 'yesterday', { id: 'old-recovery' });
  const report = scanningReport({
    scans: [before, current, recovery],
    receipts: new Map([['old-recovery', { cargoId: 7, quantity: '9', rarity: 'Epic', regionId: 1 }]]),
    xpAwards: [
      { ...recovery, xpRequestedNano: '20000000000', xpAwarded: '20' },
      { ...current, xpRequestedNano: '6000000000', xpAwarded: '6', regionId: 1 },
    ],
  }, '', Date.parse(time), 7, { regionFilter: '1' });
  assert.deepEqual([report.total, report.recoveries, report.breakdowns[1].awarded], [2, 1, '26']);

  before.time = '2026-11-26T23:59:59Z';
  const later = scanningReport({
    scans: [before, current, recovery],
    receipts: new Map([['old-recovery', { cargoId: 7, quantity: '9', rarity: 'Epic', regionId: 1 }]]),
    xpAwards: [
      { ...recovery, xpRequestedNano: '20000000000', xpAwarded: '20' },
      { ...current, xpRequestedNano: '6000000000', xpAwarded: '6', regionId: 1 },
    ],
  }, '', Date.parse(time), 7, { regionFilter: '1' });
  assert.deepEqual([later.total, later.breakdowns[1].awarded, later.breakdowns[1].xpPerAttempt], [1, '26', 6]);
  assert.equal(later.breakdowns[1].rareDropsPer100Attempts, null);
});
