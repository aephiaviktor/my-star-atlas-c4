const DAY_MS = 86_400_000;

function scanningReport({ scans, checkedAt, receipts = new Map(), resources = {} }, requestedFleet = '', now = Date.now(), period = 30) {
  const range = [7, 14, 30].includes(Number(period)) ? Number(period) : 30;
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const cutoff = today - (range - 1) * DAY_MS;
  const dateLabel = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const days = new Map();
  const fleets = new Map();
  const events = [];

  for (const event of scans) {
    const time = Date.parse(event.time);
    if (!Number.isFinite(time) || time < today - 29 * DAY_MS || time > now) continue;
    const value = JSON.stringify([event.fleetAddress, event.lifetimeId]);
    if (!fleets.has(value)) {
      fleets.set(value, {
        value, label: event.label, instanceSlot: event.createdSlot ?? event.observedFromSlot, total: 0,
      });
    }
    if (event.kind === 'attempt') fleets.get(value).total += 1;
    if (time >= cutoff) events.push({ event, value, day: Math.floor(time / DAY_MS) * DAY_MS });
  }

  const selectedFleet = fleets.has(requestedFleet) ? requestedFleet : '';
  const labels = new Map();
  for (const { label } of fleets.values()) labels.set(label, (labels.get(label) ?? 0) + 1);

  let total = 0, completed = 0, hits = 0, misses = 0, recoveries = 0, failures = 0, verifiedReceipts = 0;
  let feeRaw = 0n, feeTransactions = 0;
  const loot = new Map();
  for (const { event, value, day } of events) {
    if (selectedFleet && selectedFleet !== value) continue;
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
        const quantity = BigInt(receipt.quantity);
        if (quantity > 0n) loot.set(receipt.cargoId, (loot.get(receipt.cargoId) ?? 0n) + quantity);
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
        break;
      }
    }
  }

  const dailyRows = [];
  if (days.size) {
    for (let day = cutoff; day <= today; day += DAY_MS) {
      const row = days.get(day);
      dailyRows.push({
        isoDate: new Date(day).toISOString().slice(0, 10),
        label: dateLabel.format(day), value: row?.attempts ?? 0, feeRaw: String(row?.feeRaw ?? 0n),
      });
    }
  }
  return {
    ok: true, scanActivity: true, checkedAt, period: range, days: dailyRows, selectedFleet,
    total, completed, hits, misses, recoveries, failures, verifiedReceipts,
    hitRate: hits + misses ? hits / (hits + misses) : null,
    feeRaw: feeRaw.toString(), feeTransactions,
    loot: [...loot].map(([cargoId, quantity]) => ({
      cargoId, label: resources[cargoId] || `Cargo #${cargoId}`, quantity: quantity.toString(),
    })).sort((a, b) => a.label.localeCompare(b.label)),
    fleets: [...fleets.values()].map(({ value, label, total, instanceSlot }) => ({
      value, label: labels.get(label) > 1 ? `${label} · ${instanceSlot}` : label, total,
    })).sort((a, b) => a.label.localeCompare(b.label)),
  };
}

module.exports = { scanningReport };
