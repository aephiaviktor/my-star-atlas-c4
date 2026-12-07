const { accountMining } = require('./c4-mining-accounting');
const { accountClaimStakeDeliveries } = require('./c4-claim-stake-deliveries');
const { miningPeriod } = require('./c4-mining-charts');

async function miningReport(history, kind, references, {
  now = Date.now(), findFleetComposition = () => null, claimStakes, includeClaimStakeDeliveries = true,
} = {}) {
  const ledger = accountMining(history.transactions);
  const checkedAt = new Date(now).toISOString();
  const { start } = miningPeriod(checkedAt, 'launch');
  const inPeriod = entry => Date.parse(entry.time) >= start && Date.parse(entry.time) <= now;
  const available = ledger.entries.filter(entry => entry.kind === kind && inPeriod(entry));
  const stakes = new Map((claimStakes?.stakes ?? []).map(stake => [stake.key, stake]));
  const deliveries = [];
  if (kind === 'production' && includeClaimStakeDeliveries && stakes.size) {
    for (const entry of accountClaimStakeDeliveries(history.transactions)) {
      const stake = stakes.get(entry.claimStake);
      if (stake && inPeriod(entry)) deliveries.push({
        ...entry, system: stake.systemId ?? '__unknown_claim_stake_system__', planet: stake.planetId,
      });
    }
  }
  const { resources, geography } = await references.load(available);
  const deliveryResources = deliveries.length ? await references.loadResources() : {};
  const labels = { 0: 'Ammunition', 1: 'Food', 2: 'Fuel', ...resources, ...deliveryResources };
  const totals = new Map();
  for (const entry of available) {
    totals.set(entry.resource, (totals.get(entry.resource) ?? 0n) + BigInt(entry.quantity));
  }
  const compositions = new Map();
  const labelEntry = entry => {
    const key = JSON.stringify([entry.fleetInstance, entry.slot]);
    if (!compositions.has(key)) compositions.set(key, findFleetComposition(entry));
    return {
      ...entry, resourceName: labels[entry.resource] ?? `Resource #${entry.resource}`,
      fleetComposition: compositions.get(key),
    };
  };
  const entries = available.map(labelEntry);
  const starbases = [...new Set(entries.map(e => e.starbase))].sort().map(value => ({ value, label: value }));
  const fleets = [...new Set(entries.map(entry => entry.fleetName))]
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map(name => ({ value: name, label: name }));
  const basis = kind === 'consumption'
    ? 'Mining-associated supply loads minus attributable returns'
    : 'Unloads linked to completed mining runs';
  const warning = history.checkedAt
    ? (kind === 'consumption'
      ? 'Supplies are attributed when the next mining start is in the loading system. Net transfers are an allocation estimate.'
      : 'Production is recorded at successful unloads following a recorded mining start and stop. Ambiguous cargo is excluded.')
      + ` Transactions synced ${history.checkedAt.slice(0, 16).replace('T', ' ')} UTC.`
    : 'Open Transactions and select Refresh data to import your PTR 3.2 history.';
  return {
    ok: true, accounting: true, kind, entries,
    totals: [...totals].map(([resource, quantity]) => ({
      resource, label: labels[resource] ?? `Resource #${resource}`, quantity: quantity.toString(),
    })),
    issues: ledger.issues, starbases, fleets, geography, checkedAt, basis, warning,
    claimStakes, claimStakeDeliveries: deliveries.map(labelEntry), historyCheckedAt: history.checkedAt,
  };
}

module.exports = { miningReport };
