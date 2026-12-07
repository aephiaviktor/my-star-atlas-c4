import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getBase58Decoder } from '@solana/kit';
import { sage } from '@aephia/atlas-kit/bindings';
import { ZINK_PTR_GAME_ADDRESS as game, ZINK_PTR_PROGRAM_ADDRESSES } from '@aephia/atlas-kit/client';
import { createClaimStakeProcessing, backfillClaimStakeExtraction, claimStakeOutputSources, processingInterval, verifyProcessingInterval } from '../electron/c4-claim-stake-processing.mjs';
import { PtrStore } from '../electron/c4-ptr-store.js';
import production from '../electron/c4-production-report.js';

const base58 = getBase58Decoder();
const key = number => base58.decode(new Uint8Array(32).fill(number));
const [profile, stake, body, system, other] = [1, 2, 3, 4, 5].map(key);
const sageProgram = ZINK_PTR_PROGRAM_ADDRESSES.sage;
const rate = (cargoId, raw) => ({ cargoId, rate: { raw } });
const definitions = new Map([
  [10, { resourceExtraction: [], netResourceProduction: [rate(2, 2048n), rate(326, -3000n)] }],
  [20, { resourceExtraction: [rate(326, 6000n)], netResourceProduction: [] }],
  [30, { resourceExtraction: [rate(2, 2048n)], netResourceProduction: [] }],
  [40, { resourceExtraction: [], netResourceProduction: [rate(1, 200n), rate(10, -300n)] }],
  [50, { resourceExtraction: [], netResourceProduction: [rate(0, 100n), rate(11, -150n)] }],
  [60, { resourceExtraction: [], netResourceProduction: [rate(500, 300n), rate(11, -150n)] }],
]);
const blockTime = 1796626950;
const startSlot = 73_048_900;

test('Historical Claim Stake extraction uses net deliveries before measured output for the same stake and resource', () => {
  const delivery = { claimStake: stake, resource: '326', resourceName: 'Hydrogen',
    quantity: '640', netQuantity: '600', system, planet: body };
  const measured = { stake, cargoId: '326', quantity: '300', time: '2026-12-07T10:00:00Z',
    system, planet: body, source: 'extraction' };
  const history = backfillClaimStakeExtraction([measured], [
    { ...delivery, time: '2026-12-06T15:00:00Z' },
    { ...delivery, time: '2026-12-07T09:00:00Z' },
    { ...delivery, time: '2026-12-07T11:00:00Z' },
    { ...delivery, time: '2026-12-06T10:00:00Z', resource: '2' },
    { ...delivery, time: '2026-12-06T19:00:00Z', netQuantity: '0' },
    { ...delivery, time: '2026-12-07T09:00:00Z', claimStake: other },
  ], definitions);
  const report = production.productionReport({ stakeProduction: { rows: [...history, measured], resources: { 326: 'Hydrogen' } } });
  assert.deepEqual(report.rows.map(({ date, entity, source, quantity, basis }) => [date, entity, source, quantity, basis]), [
    ['2026-12-06', 'stake:' + stake, 'extraction', '600', 'historical-deliveries'],
    ['2026-12-07', 'stake:' + other, 'extraction', '600', 'historical-deliveries'],
    ['2026-12-07', 'stake:' + stake, 'extraction', '300', undefined],
  ]);
});

function observation(amounts, tick) {
  const bytes = sage.getClaimStakeInstanceEncoder().encode({
    version: 1, owner: profile, gameId: game, celestialBodyId: body,
    claimStakeDefinitionId: 1, claimStakeDefinitionSeqId: 1, buildingDefinitionSeqId: 35, systemSeqId: 1n,
    lastRentClockTimestamp: tick, constructionRemaining: 0n,
    operationalXp: { through: tick, nanoSixthsPerSecond: 0n, work: 0n },
    constructionProgressTimestamp: tick, rentBalance: 1n, neededCrew: 1,
    buildings: new Map([[10, 2], [20, 1], [40, 1], [50, 1], [60, 1]]), state: { __kind: 'Active' },
    productionCore: {
      lastTickTimestamp: tick, resourceStorage: 5000n, netResourceProduction: new Map([[10, -1], [11, -1], [2, 1]]),
      cargoPod: { seqId: 0, storageCost: amounts.reduce((sum, [, amount]) => sum + amount, 0n), amounts: new Map(amounts) },
    },
  });
  return { pubkey: stake, account: { owner: sageProgram, data: [Buffer.from(bytes).toString('base64'), 'base64'] } };
}

test('one verified tick records net extraction and supported processing separately', async t => {
  const store = new PtrStore(':memory:');
  const before = observation([[2, 121n], [1, 20n], [10, 100n], [11, 40n]], BigInt(blockTime - 300));
  const settled = observation([[2, 844n], [1, 96n], [0, 55n], [326, 600n], [500, 5n], [10, 30n]], BigInt(blockTime));
  const withdrawn = observation([], BigInt(blockTime + 10));
  const mixed = observation([[2, 400n], [1, 30n]], BigInt(blockTime + 30));
  const socket = new EventTarget();
  socket.send = data => {
    const { method, params } = JSON.parse(data);
    assert.equal(method, 'programSubscribe');
    assert.equal(params[1].commitment, 'finalized');
    assert.deepEqual(params[1].filters[1], { memcmp: { offset: 9, bytes: profile } });
    assert.deepEqual(params[1].filters[2], { memcmp: { offset: 41, bytes: game } });
  };
  socket.close = () => {};

  const tick = { signature: 'settlement', slot: startSlot + 1, err: null };
  const fetched = [];
  let archiveDown = true;
  const rpc = {
    async call(method, params) {
      if (method === 'getProgramAccounts') return { context: { slot: startSlot }, value: [before] };
      assert.equal(method, 'getSignaturesForAddress');
      assert.equal(params[0], stake);
      return [
        { signature: 'deposit', slot: startSlot + 4, err: null },
        { signature: 'settlement-and-cargo', slot: startSlot + 3, err: null },
        { signature: 'withdrawal', slot: startSlot + 2, err: null },
        tick,
      ];
    },
    async transactions(signatures) {
      if (archiveDown && signatures.includes(tick.signature)) throw Error('Archive unavailable');
      fetched.push(...signatures);
      return signatures;
    },
  };
  const decodeEvidence = async ({ signature }) => ({ decoded: { execution: 'Success', time: new Date(blockTime * 1000).toISOString(),
    events: [{ program: sageProgram, action: signature === tick.signature ? 'ClaimStakesResourceProduction' : 'StartClaimStakesFleetTransfer', instructionIndex: 1, innerIndex: null,
      accounts: { claimStakeInstance: stake, celestialBody: body, systemAndStarbasePlayerSystem: system } }],
  } });
  const watcher = createClaimStakeProcessing(store, { rpc, decodeEvidence, url: 'wss://test.invalid', connect: () => socket });
  t.after(() => { watcher.dispose(); store.close(); });
  watcher.watch(profile);
  socket.dispatchEvent(new Event('open'));
  socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: 1, result: 88 }) }));
  await watcher.capture(profile);
  for (const [slot, value] of [[startSlot + 1, settled], [startSlot + 1, settled],
    [startSlot + 2, withdrawn], [startSlot + 4, mixed]]) {
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
      method: 'programNotification', params: { subscription: 88, result: { context: { slot }, value } },
    }) }));
  }
  assert.equal(store.pendingClaimStakeIntervals(profile, 5).length, 3);
  assert.equal(store.claimStakeObservation(profile, stake).balances[2], '400');
  const loadCatalog = async () => ({ sequence: 35, definitions });
  assert.equal((await watcher.read(profile, loadCatalog)).warning, 'Archive unavailable');
  assert.equal(store.pendingClaimStakeIntervals(profile, 5).length, 1);

  archiveDown = false;
  const freshReader = createClaimStakeProcessing(store, { rpc, decodeEvidence, url: 'wss://test.invalid' });
  assert.equal((await freshReader.read(other, loadCatalog)).rows.length, 0);
  const report = await freshReader.read(profile, loadCatalog);
  assert.equal(report.warning, null);
  assert.deepEqual(new Set(report.rows.map(row => [row.id, row.planet, row.system, row.source, row.cargoId, row.recipeName, row.quantity])), new Set([
    ['settlement:1:outer', body, system, 'processing', '2', 'Fuel', '723'],
    ['settlement:1:outer:1', body, system, 'processing', '1', 'Food', '76'],
    ['settlement:1:outer:0', body, system, 'processing', '0', 'Ammunition', '55'],
    ['settlement:1:outer:extraction:326', body, system, 'extraction', '326', undefined, '600'],
  ]));
  const consumption = await freshReader.read(profile, loadCatalog, 'consumption');
  assert.deepEqual(consumption.rows.map(row => [row.id, row.source, row.cargoId, row.kind, row.quantity]), [
    ['settlement:1:outer:consumption:10', 'processing', '10', 'consumption', '70'],
    ['settlement:1:outer:consumption:11', 'processing', '11', 'consumption', '40'],
  ]);
  assert.deepEqual(fetched, ['withdrawal', 'deposit', 'settlement-and-cargo', 'settlement']);
  assert.equal(store.pendingClaimStakeIntervals(profile, 5).length, 0);
  assert.deepEqual((await freshReader.read(profile, loadCatalog)).rows, report.rows);
});

test('a production batch records Fuel for the matching Claim Stake only', async () => {
  const interval = {
    previousSlot: startSlot,
    after: { key: stake, body, slot: startSlot + 1, catalog: 35, buildings: [[10, 2]] },
    increases: [[2, '48']],
  };
  const change = { signature: 'batch', slot: startSlot + 1, err: null };
  const rpc = {
    async call() { return [change]; },
    async transactions() { return [change]; },
  };
  const production = (account, instructionIndex) => ({
    program: sageProgram,
    action: 'ClaimStakesResourceProduction',
    instructionIndex,
    innerIndex: null,
    accounts: { claimStakeInstance: account, celestialBody: body, systemAndStarbasePlayerSystem: system },
  });
  const batch = [production(other, 1), production(key(6), 2), production(stake, 3), production(key(7), 4)];
  const verify = events => verifyProcessingInterval(rpc, async () => ({
    decoded: { execution: 'Success', time: new Date(blockTime * 1000).toISOString(), events },
  }), interval, { sequence: 35, definitions });

  const rows = await verify(batch);
  assert.deepEqual(rows.map(row => [row.id, row.stake, row.recipeName, row.quantity]), [
    ['batch:3:outer', stake, 'Fuel', '48'],
  ]);
  assert.deepEqual(await verify([...batch, { ...production(stake, 5), action: 'StartClaimStakesFleetTransfer' }]), []);
  assert.deepEqual(await verify([...batch, production(stake, 5)]), []);
});

test('a balance interval can cover several verified settlements on the same UTC day', async () => {
  const interval = {
    previousSlot: startSlot,
    after: { key: stake, body, slot: startSlot + 4, catalog: 35, buildings: [[40, 6]] },
    increases: [[1, '1200']],
  };
  const signatures = [3, 1].map(offset => ({ signature: `tick-${offset}`, slot: startSlot + offset, err: null }));
  const rpc = {
    async call() { return signatures; },
    async transactions(requested) {
      assert.deepEqual(requested, signatures.map(row => row.signature));
      return signatures;
    },
  };
  const verify = (earlierTime, earlierAction = 'ClaimStakesResourceProduction') =>
    verifyProcessingInterval(rpc, async ({ signature }) => ({
      decoded: {
        execution: 'Success', time: signature === 'tick-3' ? '2026-12-07T00:05:00Z' : earlierTime,
        events: [{
          program: sageProgram, action: signature === 'tick-3' ? 'ClaimStakesResourceProduction' : earlierAction,
          instructionIndex: 1, innerIndex: null,
          accounts: { claimStakeInstance: stake, celestialBody: body, systemAndStarbasePlayerSystem: system },
        }],
      },
    }), interval, { sequence: 35, definitions });

  const rows = await verify('2026-12-07T00:02:00Z');
  assert.deepEqual(rows.map(row => [row.id, row.recipeName, row.quantity]), [['tick-3:1:outer:1', 'Food', '1200']]);
  assert.deepEqual(await verify('2026-12-06T23:59:00Z'), []);
  assert.deepEqual(await verify('2026-12-07T00:02:00Z', 'ExitClaimStakesFleetTransfer'), []);
});

test('Fuel is recorded as stake operations only when the net rate and settlement evidence agree', async () => {
  const before = { key: stake, slot: startSlot, tick: 100, body, systemSequence: '1', catalog: 35, built: true,
    buildings: [[40, 6]], fullBalances: true, balances: { 2: '31', 10: '200', 20: '4' },
    netRates: { 2: '-10', 10: '-300', 20: '40' } };
  const after = { ...before, slot: startSlot + 1, tick: 120, balances: { 2: '29', 10: '200' } };
  const interval = processingInterval(before, after);
  assert.deepEqual(interval.decreases, [[2, '2']]);
  assert.equal(processingInterval({ ...before, netRates: undefined }, after), null);
  assert.equal(processingInterval(before, { ...after, netRates: { ...after.netRates, 2: '-20' } }), null);

  const change = { signature: 'fuel-settlement', slot: after.slot, err: null };
  const rpc = { async call() { return [change]; }, async transactions() { return [change]; } };
  const verify = action => verifyProcessingInterval(rpc, async () => ({ decoded: {
    execution: 'Success', time: '2026-12-07T04:30:00Z',
    events: [{ program: sageProgram, action, instructionIndex: 1, innerIndex: null,
      accounts: { claimStakeInstance: stake, celestialBody: body, systemAndStarbasePlayerSystem: system } }],
  } }), interval, { sequence: 35, definitions });
  const rows = await verify('ClaimStakesResourceProduction');
  assert.deepEqual(rows.map(row => [row.source, row.cargoId, row.quantity, row.planet]), [
    ['stake-operations', '2', '2', body],
  ]);
  assert.deepEqual(await verify('ExitClaimStakesFleetTransfer'), []);
});

test('attribution excludes competing sources and treats missing legacy balances as unknown', () => {
  assert.deepEqual(claimStakeOutputSources([[10, 2], [20, 1], [40, 1], [50, 1]], definitions),
    new Map([[326, 'extraction'], [2, 'processing'], [1, 'processing'], [0, 'processing']]));
  assert.deepEqual(claimStakeOutputSources([[10, 2], [30, 1], [40, 1], [50, 1]], definitions),
    new Map([[1, 'processing'], [0, 'processing']]));
  assert.deepEqual(claimStakeOutputSources([[10, 2], [99, 1]], definitions), new Map());
  const before = { built: true, slot: 1, tick: 100, body, systemSequence: '1', catalog: 35, buildings: [[10, 2]],
    balances: { 0: '25', 1: '4', 2: '10' } };
  const after = { ...before, slot: 2, tick: 110, balances: { 0: '0', 1: '30', 2: '20', 326: '600' } };
  assert.deepEqual(processingInterval(before, after).increases, [[1, '26'], [2, '10']]);
  assert.deepEqual(processingInterval({ ...before, fullBalances: true }, after).increases, [[1, '26'], [2, '10'], [326, '600']]);
  assert.deepEqual(processingInterval({ ...before, balances: undefined, fuel: '10' }, after).increases, [[2, '10']]);
  assert.equal(processingInterval(before, { ...after, built: false }), null);
  assert.equal(processingInterval(before, { ...after, catalog: 36 }), null);
  assert.equal(processingInterval(before, { ...after, buildings: [[10, 1]] }), null);
});
