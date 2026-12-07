const { buildScanBreakdowns } = require('./c4-scanning-breakdowns');
const DAY_MS = 86_400_000;
const PTR_LAUNCH_DAY = Date.UTC(2026, 10, 21);

function scanningReport({ scans, checkedAt, receipts = new Map(), resources = {}, xpAwards = [], patternNames = {} },
  requestedFleet = '', now = Date.now(), period = 30) {
  const range = period === 'launch' ? period : [7, 14, 30].includes(Number(period)) ? Number(period) : 30;
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const cutoff = range === 'launch' ? PTR_LAUNCH_DAY : today - (range - 1) * DAY_MS;
  const dateLabel = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const days = new Map();
  const fleets = new Map();
  const events = [];

  for (const event of scans) {
    const time = Date.parse(event.time);
    if (!Number.isFinite(time) || time < Math.min(cutoff, today - 29 * DAY_MS) || time > now) continue;
    const value = JSON.stringify([event.fleetAddress, event.lifetimeId]);
    if (!fleets.has(value)) {
      fleets.set(value, {
        value, label: event.label, instanceSlot: event.createdSlot ?? event.observedFromSlot, total: 0,
      });
    }
    if (event.kind === 'attempt') fleets.get(value).total += 1;
    if (time >= cutoff) events.push({ event, value, day: Math.floor(time / DAY_MS) * DAY_MS });
  }

  let selectedFleet = fleets.has(requestedFleet) ? requestedFleet : '';
  if (!selectedFleet && requestedFleet) {
    // Older pages can reveal a creation transaction and replace the observed lifetime ID.
    try {
      const [address, lifetime] = JSON.parse(requestedFleet);
      const matches = [...fleets.keys()].filter(value => JSON.parse(value)[0] === address);
      if (lifetime?.startsWith('observed:') && matches.length === 1) [selectedFleet] = matches;
    } catch { /* A missing or malformed filter falls back to all fleets. */ }
  }
  const labels = new Map();
  for (const { label } of fleets.values()) labels.set(label, (labels.get(label) ?? 0) + 1);

  let total = 0, completed = 0, hits = 0, misses = 0, recoveries = 0, failures = 0, verifiedReceipts = 0;
  let feeRaw = 0n, feeTransactions = 0;
  const loot = new Map();
  const dailyLoot = new Map();
  const dailyFees = new Map();
  const selectedEvents = selectedFleet ? events.filter(({ value }) => value === selectedFleet) : events;
  for (const { event, value, day } of selectedEvents) {
    if (!days.has(day)) days.set(day, { attempts: 0, feeRaw: 0n });
    const daily = days.get(day);
    switch (event.kind) {
      case 'attempt':
        total += 1;
        daily.attempts += 1;
        if (event.completed) completed += 1;
        if (event.outcome === 'hit') hits += 1;
        if (event.outcome === 'miss') misses += 1;
        break;
      case 'recovery': {
        recoveries += 1;
        const receipt = receipts.get(event.id);
        if (!receipt) break;
        verifiedReceipts += 1;
        const { cargoId, regionId = null } = receipt;
        const quantity = BigInt(receipt.quantity);
        if (quantity <= 0n) break;
        loot.set(cargoId, (loot.get(cargoId) ?? 0n) + quantity);
        const key = JSON.stringify([day, event.fleetAddress, event.lifetimeId, regionId, cargoId]);
        const dailyItem = dailyLoot.get(key);
        if (dailyItem) dailyItem.quantity += quantity;
        else dailyLoot.set(key, {
          isoDate: new Date(day).toISOString().slice(0, 10), cargoId, quantity,
          fleetAddress: event.fleetAddress, lifetimeId: event.lifetimeId, fleetName: event.label, regionId,
        });
        break;
      }
      case 'failure':
        failures += 1;
        break;
      case 'fee': {
        const amount = BigInt(event.quantity);
        feeRaw += amount;
        feeTransactions += 1;
        daily.feeRaw += amount;
        if (amount > 0n) {
          const key = JSON.stringify([day, value]);
          const row = dailyFees.get(key) ?? {
            isoDate: new Date(day).toISOString().slice(0, 10), fleetName: event.label || event.fleetAddress,
            quantity: 0n,
          };
          row.quantity += amount;
          dailyFees.set(key, row);
        }
        break;
      }
    }
  }

  const dailyRows = [];
  if (days.size || xpAwards.length) {
    for (let day = cutoff; day <= today; day += DAY_MS) {
      const row = days.get(day);
      dailyRows.push({
        isoDate: new Date(day).toISOString().slice(0, 10),
        label: dateLabel.format(day), value: row?.attempts ?? 0, feeRaw: String(row?.feeRaw ?? 0n),
      });
    }
  }
  const selectedAwards = xpAwards.filter(award => {
    const time = Date.parse(award.time);
    return time >= cutoff && time <= now &&
      (!selectedFleet || selectedFleet === JSON.stringify([award.fleetAddress, award.lifetimeId]));
  });
  return {
    ok: true, scanActivity: true, checkedAt, period: range, periodLabel: range === 'launch' ? 'Since PTR 3.2 launch' : `Last ${range} days`,
    cutoff, days: dailyRows, selectedFleet,
    total, completed, hits, misses, recoveries, failures, verifiedReceipts,
    hitRate: hits + misses ? hits / (hits + misses) : null,
    feeRaw: feeRaw.toString(), feeTransactions,
    dailyFees: [...dailyFees.values()].map(row => ({ ...row, quantity: row.quantity.toString() })),
    breakdowns: buildScanBreakdowns({ events: selectedEvents, xpAwards: selectedAwards, days: dailyRows, receipts, resources, patternNames }),
    dailyLoot: [...dailyLoot.values()].map(row => ({ ...row, quantity: String(row.quantity) })),
    loot: [...loot].map(([cargoId, quantity]) => ({
      cargoId, label: resources[cargoId] || `Cargo #${cargoId}`, quantity: quantity.toString(),
    })).sort((a, b) => a.label.localeCompare(b.label)),
    fleets: [...fleets.values()].map(({ value, label, total, instanceSlot }) => ({
      value, label: labels.get(label) > 1 ? `${label} · ${instanceSlot}` : label, total,
    })).sort((a, b) => a.label.localeCompare(b.label)),
  };
}

module.exports = { scanningReport };
